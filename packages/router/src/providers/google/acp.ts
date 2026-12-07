import type http from "node:http";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import { clampEffort } from "../../compat.ts";
import { estimateTokens, toolNameRestoreMap, type AnthropicRequest, type AnthropicBlock } from "../chatgpt/translate.ts";
import { mayPing } from "../stream-writer.ts";
import { exhaustionHeaders, providerExhaustion } from "../../health.ts";
import { AcpTextOutput } from "./acp-output.ts";
import type { ClientToolResult } from "./acp-tools.ts";
import { AcpConversations, digest, historyKey, type AcpConversation } from "./acp-conversations.ts";
import { selector, errorDetail, isAcpAuthError, rateLimitEvidence, SessionUnavailable } from "./acp-session.ts";
import { googleRetryDelayMs, type GoogleOutcome } from "./index.ts";
import { formatSse, GoogleStreamMapper, toGeminiRequest, type AnthropicEvent, type GeminiRequest } from "./translate.ts";

function promptBlocks(request: GeminiRequest): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  const text = (value: string) => blocks.push({ type: "text", text: value });
  for (const turn of request.contents) {
    text(turn.role === "model" ? "Previous assistant:" : "User:");
    for (const part of turn.parts) {
      if (part.inlineData) {
        const { mimeType, data } = part.inlineData;
        if (mimeType.startsWith("image/")) blocks.push({ type: "image", mimeType, data });
        else blocks.push({ type: "resource", resource: { uri: "file:///attachment", mimeType, blob: data } });
      } else if (part.text) text(part.text);
      else if (part.functionCall || part.functionResponse) text(JSON.stringify(part.functionCall ? { toolCall: part.functionCall } : { toolResult: part.functionResponse }));
    }
  }
  return blocks;
}

/**
 * A streamed reply is not committed (status and first bytes) until the model says something: a
 * quota refusal agy reports after a long silence must still reach the proxy as a 429 it can hand to
 * the configured fallback, as other translated providers' pre-output failures do. Past `holdMs` of
 * silence the stream opens with message_start and pings keep it alive; the bound stays well under
 * the 300 s that common HTTP clients wait for response headers by default. Mutable for tests.
 */
export const acpStreamTiming = { holdMs: 120_000, pingMs: 15_000 };

class AcpRequestError extends Error {}

function acpFailure(error: unknown) {
  if (isAcpAuthError(error)) return { status: 401, type: "authentication_error" };
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  if (error instanceof AcpRequestError || code === -32602) return { status: 400, type: "invalid_request_error" };
  const evidence = rateLimitEvidence(error);
  if (evidence) {
    const retryAfterMs = googleRetryDelayMs(evidence);
    return { status: 429, type: "rate_limit_error", retryAfterMs, exhaustion: providerExhaustion(429, evidence, retryAfterMs) };
  }
  return { status: 502, type: "overloaded_error" };
}

export async function handleAcp(sessions: AcpConversations, owner: string | undefined, res: http.ServerResponse, json: AnthropicRequest, request: GeminiRequest, model: string, effort?: string): Promise<GoogleOutcome> {
  const disconnected = new AbortController();
  const cancel = () => disconnected.abort(new Error("Client disconnected"));
  res.once("close", cancel);
  if (res.destroyed) cancel();
  const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(10 * 60_000)]);
  const mapper = new GoogleStreamMapper(model, estimateTokens(json), toolNameRestoreMap(json));
  const output = new AcpTextOutput(request.generationConfig?.stopSequences, request.generationConfig?.maxOutputTokens);
  const tools = request.tools?.[0]?.functionDeclarations ?? [];
  const config = request.toolConfig?.functionCallingConfig;
  const offered = tools.filter(t => config?.mode !== "NONE" && (!config?.allowedFunctionNames || config.allowedFunctionNames.includes(t.name))).map(t => t.name);
  const instructions = request.systemInstruction?.parts.map(p => p.text).join("\n") ?? "";
  const scope = digest([owner, json.metadata?.user_id, model, effort, instructions]);
  const lastAssistant = json.messages.findLastIndex(m => m.role === "assistant");
  const suffix = json.messages.slice(lastAssistant + 1);
  const suffixBlocks = suffix.flatMap(m => typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content);
  const toolResults = suffixBlocks.filter(block => block.type === "tool_result");
  const result = toolResults.length === 1 ? toolResults[0] as ClientToolResult : undefined;
  // A text transcript alone cannot distinguish two anonymous clients. A
  // router-issued tool id in the verified prefix can also identify its owner.
  const identified = owner || json.metadata?.user_id || json.messages.some(m => m.role === "assistant" && Array.isArray(m.content) &&
    m.content.some(b => b.type === "tool_use" && typeof b.id === "string" && /^toolu_[0-9a-f]{24}$/.test(b.id)));
  let session = identified && lastAssistant >= 0 && suffix.length && suffix.every(m => m.role === "user")
    ? sessions.take(historyKey(scope, json.messages.slice(0, lastAssistant + 1)), instructions, tools, result?.tool_use_id) : undefined;
  let bytes = 0;
  let ping: NodeJS.Timeout | undefined;
  let received = false;
  let keep = false;
  let recoveryTimer: NodeJS.Timeout | undefined;
  const abort = () => { if (session) void session.disconnect(); };
  signal.addEventListener("abort", abort, { once: true });
  function send(events: AnthropicEvent[]) {
    if (!json.stream || res.destroyed || res.writableEnded || !events.length) return;
    if (!res.headersSent) res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    for (const event of events) {
      const frame = formatSse(event);
      bytes += Buffer.byteLength(frame);
      res.write(frame);
    }
  }
  function acceptText(chunk: string, final = false) {
    const text = output.push(chunk, final);
    if (text) send(mapper.feed({ candidates: [{ content: { parts: [{ text }] } }] }));
  }

  async function run(current: AcpConversation, replay: boolean) {
    const allowed = await current.configureTools(tools, offered);
    const before = current.connection;
    const active = AbortSignal.any([signal, current.lifetime.signal]);
    const restoring = current.sessionId !== undefined;
    const conn = await current.connect(active);
    const { agent, session: setup } = conn;
    const sessionId = setup.sessionId;
    if (conn !== before && (!restoring || setup.configOptions?.length)) {
      const models = selector(setup.configOptions, "model");
      if (!models?.values.some(v => v.value === model)) throw new AcpRequestError(`Antigravity ACP does not offer model ${model}. Check the provider's model list.`);
      let options = setup.configOptions;
      if (models.current !== model) {
        const changed = await agent.request("session/set_config_option", { sessionId, configId: models.id, value: model });
        options = changed.configOptions;
      }
      const levels = selector(options, "thought_level");
      if (effort && levels?.values.length) {
        const value = clampEffort(effort, levels.values.map(v => v.value));
        if (value !== levels.current) await agent.request("session/set_config_option", { sessionId, configId: levels.id, value });
      }
    }
    active.throwIfAborted();
    current.bridge?.allow(allowed);
    const continuingTool = !!current.waiting;
    if (current.waiting) {
      if (!result || !current.waiting.call.reply(result)) throw new SessionUnavailable("The original MCP request closed");
      current.waiting = undefined;
      // Additional user instructions travel as a user prompt, never inside the
      // tool's MCP result. Deliver them once the suspended agent turn completes.
      const extra = suffixBlocks.filter(block => block.type !== "tool_result");
      if (extra.length) current.queuedUser.push(...promptBlocks(toGeminiRequest({ ...json, messages: [{ role: "user", content: extra }] }, { model })));
    } else {
      const prompt = promptBlocks(replay ? request : toGeminiRequest({ ...json, messages: suffix }, { model }));
      if (config?.mode === "ANY" && allowed.length) prompt.push({ type: "text", text: "The client requires a tool call for this turn." });
      const turn = current.prompt(prompt);
      if (restoring && conn !== before) {
        // Some CLI versions acknowledge a resume but never start the first
        // prompt. Replay only while nothing has been handed to the client.
        recoveryTimer = setTimeout(() => turn.push({ error: new SessionUnavailable("Restored ACP worker did not respond") }), 60_000);
      }
    }

    for (;;) {
      const event = await current.turn!.next();
      clearTimeout(recoveryTimer);
      active.throwIfAborted();
      if ("error" in event) {
        if (!received && (conn.signal.aborted || (event.error as { code?: number } | null)?.code === -32002)) throw new SessionUnavailable("ACP session lost", { cause: event.error });
        throw event.error;
      }
      if ("text" in event) {
        received = true;
        acceptText(event.text);
        if (!output.stop) continue;
      } else if ("call" in event) {
        const unavailable = !allowed.includes(event.call.name) ? "The client no longer offers this tool."
          : !sessions.canWaitForTool() ? "The router is already waiting on 32 client tools. Try again later." : undefined;
        if (unavailable) {
          event.call.reply({ type: "tool_result", tool_use_id: "", is_error: true, content: unavailable });
          continue;
        }
        acceptText("", true);
        if (!output.stop) {
          send(mapper.feed({ candidates: [{ content: { parts: [{ functionCall: event.call }] } }] }));
          const block = mapper.content.at(-1);
          if (block?.type !== "tool_use") throw new Error("Could not encode ACP tool call");
          current.waiting = { id: block.id, call: event.call };
          keep = true;
        }
      } else {
        const answer = event.answer;
        current.turn = undefined;
        if (answer.stopReason === "refusal") throw new AcpRequestError("Antigravity declined this prompt.");
        if (answer.stopReason !== "end_turn" && answer.stopReason !== "max_tokens") throw new Error(`Antigravity stopped the turn: ${answer.stopReason}`);
        const usage = (answer as { usage?: Record<string, number> }).usage;
        if (usage) {
          const count = (key: string) => Math.max(0, Number(usage[key]) || 0);
          mapper.usage.input_tokens += count("inputTokens");
          mapper.usage.output_tokens += count("outputTokens");
          mapper.usage.cache_read_input_tokens += count("cachedReadTokens");
          mapper.usage.cache_creation_input_tokens += count("cachedWriteTokens");
        }
        // A suspended prompt that ran out of output budget still owes the user's correction its turn.
        if (current.queuedUser.length) {
          current.prompt(current.queuedUser.splice(0));
          continue;
        }
        acceptText("", true);
        if (!output.stop && answer.stopReason === "end_turn" && (!mapper.content.length || (!continuingTool && allowed.length && config?.mode === "ANY"))) throw new Error("Antigravity ACP ended without the requested content or tool call.");
        if (answer.stopReason === "max_tokens") send(mapper.feed({ candidates: [{ finishReason: "MAX_TOKENS" }] }));
        keep = !!identified && !output.stop && !current.queuedUser.length;
      }
      if (output.stop === "max_tokens") send(mapper.feed({ candidates: [{ finishReason: "MAX_TOKENS" }] }));
      return;
    }
  }
  try {
    signal.throwIfAborted();
    if (json.stream) {
      const holdUntil = Date.now() + acpStreamTiming.holdMs;
      ping = setInterval(() => {
        if ((res.headersSent || Date.now() >= holdUntil) && mayPing(res)) send([...mapper.start(), { event: "ping", data: { type: "ping" } }]);
      }, acpStreamTiming.pingMs);
    }
    if (session) {
      try { await run(session, false); }
      catch (error) {
        if (!(error instanceof SessionUnavailable) || received || signal.aborted || session.lifetime.signal.aborted) throw error;
        await sessions.drop(session);
        session = undefined;
      }
    }
    if (!session) {
      session = sessions.create(instructions, tools);
      await run(session, true);
    }
    send(mapper.finish(output.sequence));
    if (keep) {
      const content = mapper.message().content as AnthropicBlock[];
      sessions.park(session, historyKey(scope, [...json.messages, { role: "assistant", content }]));
    }
    if (json.stream) res.end();
    else {
      const body = JSON.stringify(mapper.message());
      bytes = Buffer.byteLength(body);
      res.writeHead(200, { "content-type": "application/json" }).end(body);
    }
    const usage = mapper.usage;
    return { status: 200, bytes, stopReason: mapper.stopReason, messageId: mapper.messageId, usage: { input: usage.input_tokens, cached: usage.cache_read_input_tokens, output: usage.output_tokens, cacheWrite: usage.cache_creation_input_tokens } };
  } catch (error) {
    keep = false;
    const message = errorDetail(error);
    const { status, type, retryAfterMs, exhaustion } = acpFailure(error);
    if (res.destroyed) return { status: 0, bytes, note: "ACP client disconnected" };
    const failure = mapper.failWithType(message, type);
    if (res.headersSent) { send(failure); res.end(); }
    else {
      const body = JSON.stringify({ type: "error", error: mapper.failure });
      const headers = {
        ...(retryAfterMs ? { "retry-after": String(Math.ceil(retryAfterMs / 1000)) } : {}),
        ...(exhaustion ? exhaustionHeaders(exhaustion) : {}),
      };
      // Nothing has reached the client: the proxy can hand the turn to a configured fallback.
      if (status === 429) return { kind: "rate-limited", status, bytes: 0, errorBody: body, headers, note: message, retryAfterMs, exhaustion };
      bytes = Buffer.byteLength(body);
      res.writeHead(status, { "content-type": "application/json", ...headers }).end(body);
    }
    return { status, bytes, note: message, retryAfterMs, exhaustion };
  } finally {
    clearTimeout(recoveryTimer);
    clearInterval(ping);
    signal.removeEventListener("abort", abort);
    if (session && !keep) await sessions.drop(session);
    res.off("close", cancel);
  }
}
