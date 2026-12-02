// agy owns authentication and the model session. Each Messages request supplies its
// full history, so concurrent requests never share an agent, workspace or tool bridge.
import type http from "node:http";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import { clampEffort } from "../../compat.ts";
import { estimateTokens, toolNameRestoreMap, type AnthropicRequest } from "../chatgpt/translate.ts";
import { mayPing } from "../stream-writer.ts";
import { openToolBridge } from "./acp-tools.ts";
import { withSession, selector, errorDetail, isAcpAuthError, type Bridge } from "./acp-session.ts";
import type { GoogleOutcome } from "./index.ts";
import { formatSse, GoogleStreamMapper, type AnthropicEvent, type GeminiRequest } from "./translate.ts";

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

export async function handleAcp(res: http.ServerResponse, json: AnthropicRequest, request: GeminiRequest, model: string, effort?: string): Promise<GoogleOutcome> {
  const disconnected = new AbortController();
  const cancel = () => disconnected.abort(new Error("Client disconnected"));
  res.once("close", cancel);
  if (res.destroyed) cancel();
  const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(10 * 60_000)]);
  const mapper = new GoogleStreamMapper(model, estimateTokens(json), toolNameRestoreMap(json));
  let bytes = 0;
  let ping: NodeJS.Timeout | undefined;
  let bridge: Bridge | undefined;
  let activeSession: string | undefined;
  function send(events: AnthropicEvent[]) {
    if (!json.stream || res.destroyed || res.writableEnded) return;
    for (const event of events) {
      const frame = formatSse(event);
      bytes += Buffer.byteLength(frame);
      res.write(frame);
    }
  }
  try {
    const config = request.toolConfig?.functionCallingConfig;
    const tools = config?.mode === "NONE" ? [] : (request.tools?.[0]?.functionDeclarations ?? []).filter(t => !config?.allowedFunctionNames || config.allowedFunctionNames.includes(t.name));
    if (tools.length) bridge = await openToolBridge(tools);
    const instructions = request.systemInstruction?.parts.map(p => p.text).join("\n") ?? "";
    await withSession(instructions, signal, bridge, ({ sessionId, update }) => {
      if (sessionId !== activeSession) return;
      if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
        send(mapper.feed({ candidates: [{ content: { parts: [{ text: update.content.text }] } }] }));
      }
    }, async (agent, session) => {
      const models = selector(session.configOptions, "model");
      if (!models?.values.some(v => v.value === model)) throw new Error(`Antigravity ACP does not offer model ${model}. Check the provider's model list.`);
      const sessionId = session.sessionId;
      let options = session.configOptions;
      if (models.current !== model) {
        const changed = await agent.request("session/set_config_option", { sessionId, configId: models.id, value: model });
        options = changed.configOptions;
      }
      const levels = selector(options, "thought_level");
      if (effort && levels?.values.length) {
        const value = clampEffort(effort, levels.values.map(v => v.value));
        if (value !== levels.current) await agent.request("session/set_config_option", { sessionId, configId: levels.id, value });
      }
      const prompt = promptBlocks(request);
      if (config?.mode === "ANY" && tools.length) prompt.push({ type: "text", text: "The client requires a tool call for this turn." });
      activeSession = sessionId;
      if (json.stream) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        send(mapper.start());
        ping = setInterval(() => { if (mayPing(res)) send([{ event: "ping", data: { type: "ping" } }]); }, 15_000);
      }
      const answer = agent.request("session/prompt", { sessionId, prompt });
      const result = await (bridge ? Promise.race([bridge.call, answer]) : answer);
      activeSession = undefined;
      if ("args" in result) {
        send(mapper.feed({ candidates: [{ content: { parts: [{ functionCall: result }] } }] }));
      } else {
        if (result.stopReason !== "end_turn" && result.stopReason !== "max_tokens") throw new Error(`Antigravity stopped the turn: ${result.stopReason}`);
        if (!mapper.content.length || (tools.length && config?.mode === "ANY")) throw new Error("Antigravity ACP ended without the requested content or tool call.");
        // agy includes disjoint input/cache counts alongside the v1 stop reason.
        const usage = (result as { usage?: Record<string, number> }).usage;
        if (usage) {
          const count = (key: string) => Math.max(0, Number(usage[key]) || 0);
          mapper.usage = { input_tokens: count("inputTokens"), output_tokens: count("outputTokens"), cache_read_input_tokens: count("cachedReadTokens"), cache_creation_input_tokens: count("cachedWriteTokens") };
        }
        if (result.stopReason === "max_tokens") mapper.feed({ candidates: [{ finishReason: "MAX_TOKENS" }] });
      }
    });
    send(mapper.finish());
    if (json.stream) res.end();
    else {
      const body = JSON.stringify(mapper.message());
      bytes = Buffer.byteLength(body);
      res.writeHead(200, { "content-type": "application/json" }).end(body);
    }
    const usage = mapper.usage;
    return { status: 200, bytes, stopReason: mapper.stopReason, messageId: mapper.messageId, usage: { input: usage.input_tokens, cached: usage.cache_read_input_tokens, output: usage.output_tokens, cacheWrite: usage.cache_creation_input_tokens } };
  } catch (error) {
    const message = errorDetail(error);
    const status = isAcpAuthError(error) ? 401 : 502;
    if (res.destroyed) return { status: 0, bytes, note: "ACP client disconnected" };
    if (res.headersSent) { send(mapper.fail(message, "UNAVAILABLE")); res.end(); }
    else {
      const body = JSON.stringify({ type: "error", error: { type: status === 401 ? "authentication_error" : "api_error", message } });
      bytes = Buffer.byteLength(body);
      res.writeHead(status, { "content-type": "application/json" }).end(body);
    }
    return { status, bytes, note: message };
  } finally {
    clearInterval(ping);
    bridge?.close();
    res.off("close", cancel);
  }
}
