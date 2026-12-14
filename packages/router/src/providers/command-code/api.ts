// Command Code over HTTP: Anthropic Messages in, Command Code's `/alpha/generate` stream out, mapped
// back to Anthropic Messages. The credential is the API key `commandcode login` saved in
// ~/.commandcode/auth.json, read-only and never refreshed (it is a long-lived key, not an OAuth
// grant). Wire shape measured against api.commandcode.ai with CLI 1.93.5 (ARCHITECTURE §4f).

import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type http from "node:http";
import type { CommandCodeProvider } from "../../config.ts";
import { clampEffort } from "../../compat.ts";
import { exhaustionHeaders, modelDeprecation, providerExhaustion } from "../../health.ts";
import { promptAdditions } from "../../identity.ts";
import type { Logger } from "../../log.ts";
import { retryAfterMs } from "../../pool.ts";
import { envelopeFor } from "../../reasoning.ts";
import { effortOf, type RequestKind } from "../../routing.ts";
import { conversationKey, declaredTools, documentText, estimateTokens, isServerTool, normalizeSchema, serverToolNames, toolNameForResponses, type AnthropicBlock, type AnthropicRequest } from "../chatgpt/translate.ts";
import { mapHttpError, STOP_USAGE_GRACE, type OpenAiOutcome } from "../openai/index.ts";
import { formatSse, OpenAiStreamMapper, toChatMessages } from "../openai/translate.ts";
import { fetchWithRetry } from "../retry.ts";
import { COMMAND_CODE_API, wireModelId } from "./catalog.ts";
import {
  chatFinish,
  COMMAND_CODE_AUTH_HINT,
  failureStatus,
  normalizeStopSequences,
  readCommandCodeKey,
  redactorFor,
  StopSequenceFilter,
  validateCommandCodeKey,
  zeroDataRetention,
} from "./shared.ts";

export { COMMAND_CODE_API } from "./catalog.ts";
export { readCommandCodeKey } from "./shared.ts";
const GENERATE = "/alpha/generate";
/** Sent when the installed CLI's version cannot be read. The server checks the header is present. */
const FALLBACK_CLI_VERSION = "1.93.5";
const DEFAULT_MAX_TOKENS = 64_000;
const PING_MS = 10_000;

let versionCache: { executable: string; version: string } | undefined;

/** The installed CLI's own version, so the header tracks what `commandcode update` installed. */
export async function cliVersion(executable: string | undefined): Promise<string> {
  if (!executable) return FALLBACK_CLI_VERSION;
  if (versionCache?.executable === executable) return versionCache.version;
  let version = FALLBACK_CLI_VERSION;
  const dirs = new Set<string>([path.dirname(executable)]);
  try { dirs.add(path.dirname(await realpath(executable))); } catch { /* broken/unresolvable path uses the raw dir */ }
  const candidates: string[] = [];
  for (const dir of dirs) {
    candidates.push(
      path.join(dir, "..", "package.json"),
      path.join(dir, "node_modules", "command-code", "package.json"),
      path.join(dir, "..", "node_modules", "command-code", "package.json"),
      path.join(dir, "..", "lib", "node_modules", "command-code", "package.json"),
    );
  }
  for (const candidate of candidates) {
    try {
      const pkg = JSON.parse(await readFile(candidate, "utf8")) as { name?: unknown; version?: unknown };
      if (pkg.name === "command-code" && typeof pkg.version === "string" && /^\d+\.\d+\.\d+/.test(pkg.version)) {
        version = pkg.version;
        break;
      }
    } catch { /* try next candidate layout */ }
  }
  versionCache = { executable, version };
  return version;
}

/** A stable UUID per conversation. Command Code routes a session to one upstream, which keeps its cache. */
function sessionId(req: AnthropicRequest): string {
  const h = createHash("sha256").update(`clauderipple-command-code\n${conversationKey(req)}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

type WirePart =
  | { type: "text"; text: string }
  | { type: "image"; image: string; mimeType: string }
  | { type: "reasoning"; text: string }
  | { type: "tool-call"; toolCallId: string; toolName: string; input: unknown }
  | { type: "tool-result"; toolCallId: string; toolName: string; output: WireToolOutput };
type WireToolOutput =
  | { type: "text" | "error-text"; value: string }
  | { type: "content"; value: ({ type: "text"; text: string } | { type: "media"; data: string; mediaType: string })[] };
type WireMessage = { role: "user" | "assistant" | "tool"; content: WirePart[] };
type WireTool = { name: string; description: string; input_schema: Record<string, unknown> };

export type GenerateParams = {
  model: string;
  messages: WireMessage[];
  tools: WireTool[];
  system: { type: "text"; text: string; cache_control?: { type: "ephemeral" } }[];
  max_tokens: number;
  stream: true;
  tool_choice?: { type: "auto" | "any" | "tool"; name?: string; disable_parallel_tool_use?: true };
  reasoning_effort?: string;
};

/**
 * The effort to send, as OpenCode's adapter decides it: only for a model whose saved `effortLevels`
 * list some, clamped to the nearest one it lists (`off/high/max` turns `low` into `high`). A model
 * without saved levels, or with none, is sent no effort and answers at its default.
 */
export function commandCodeEffort(effort: string | undefined, cfg: CommandCodeProvider, model: string): string | undefined {
  const levels = cfg.models?.find((entry) => entry.id === model)?.effortLevels;
  if (!effort || !levels?.length) return undefined;
  return clampEffort(effort, levels);
}

function imagePart(block: AnthropicBlock): WirePart | undefined {
  const source = (block as Extract<AnthropicBlock, { type: "image" }>).source;
  if (source?.type === "base64") return { type: "image", image: `data:${source.media_type};base64,${source.data}`, mimeType: source.media_type };
  return undefined;
}

function toolOutput(result: Extract<AnthropicBlock, { type: "tool_result" }>): WireToolOutput {
  const blocks = typeof result.content === "string" ? [{ type: "text", text: result.content } as AnthropicBlock] : result.content ?? [];
  const parts: ({ type: "text"; text: string } | { type: "media"; data: string; mediaType: string })[] = [];
  for (const block of blocks) {
    if (block.type === "text") parts.push({ type: "text", text: (block as { text: string }).text });
    else if (block.type === "document") parts.push({ type: "text", text: documentText(block) });
    else if (block.type === "image") {
      const source = (block as Extract<AnthropicBlock, { type: "image" }>).source;
      if (source?.type === "base64") parts.push({ type: "media", data: source.data, mediaType: source.media_type });
    }
  }
  const text = parts.filter((part) => part.type === "text").map((part) => (part as { text: string }).text).join("\n");
  if (result.is_error) return { type: "error-text", value: text };
  return parts.some((part) => part.type === "media") ? { type: "content", value: parts } : { type: "text", value: text };
}

/**
 * Claude Code's request as Command Code's body `params`. Tool names are sanitised the same way as for
 * the other translated providers and restored by the stream mapper; `aliases` maps them back.
 */
export function toGenerateParams(
  req: AnthropicRequest,
  env: { p: string; m: string },
  kind: RequestKind,
  effort?: string,
  cfg: Pick<CommandCodeProvider, "identity" | "instructionsAppend"> = {},
): { params: GenerateParams; aliases: Map<string, string> } {
  const choice = req.tool_choice;
  const aliases = new Map<string, string>();
  const tools = choice?.type === "none" ? [] : declaredTools(req).filter((tool) => !isServerTool(tool)).map((tool) => {
    const name = toolNameForResponses(tool.name);
    aliases.set(name, tool.name);
    return { name, description: tool.description ?? "", input_schema: normalizeSchema(tool.input_schema ?? { type: "object", properties: {} }) };
  });
  const system = toChatMessages({ ...req, messages: [] }, { model: env.m, wire: "chat", ...(effort ? { effort, caps: { reasoning: "effort" as const, effortLevels: [effort] } } : {}), ...promptAdditions(kind, cfg) })[0]?.content;
  const systemText = typeof system === "string" ? system : "";

  const messages: WireMessage[] = [];
  const callNames = new Map<string, string>();
  const push = (role: WireMessage["role"], parts: WirePart[]): void => {
    if (!parts.length) return;
    const last = messages.at(-1);
    // Claude Code sends reminders as separate user messages; consecutive same-role turns are one turn.
    if (last && last.role === role && role !== "tool") last.content.push(...parts);
    else messages.push({ role, content: parts });
  };
  for (const message of req.messages) {
    const blocks: AnthropicBlock[] = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
    if (message.role === "assistant") {
      const parts: WirePart[] = [];
      for (const block of blocks) {
        if (block.type === "text") {
          const text = (block as { text: string }).text;
          if (text) parts.push({ type: "text", text });
        } else if (block.type === "thinking") {
          // Only reasoning this provider and model produced goes back; another model's would mislead it.
          if (envelopeFor(block, "chat", env, () => {})) {
            const thinking = (block as Extract<AnthropicBlock, { type: "thinking" }>).thinking ?? "";
            if (thinking) parts.push({ type: "reasoning", text: thinking });
          }
        } else if (block.type === "tool_use") {
          const call = block as Extract<AnthropicBlock, { type: "tool_use" }>;
          const name = toolNameForResponses(call.name);
          callNames.set(call.id, name);
          parts.push({ type: "tool-call", toolCallId: call.id, toolName: name, input: call.input && typeof call.input === "object" ? call.input : {} });
        }
      }
      push("assistant", parts);
      continue;
    }
    const results: WirePart[] = [];
    const user: WirePart[] = [];
    for (const block of blocks) {
      if (block.type === "tool_result") {
        const result = block as Extract<AnthropicBlock, { type: "tool_result" }>;
        results.push({ type: "tool-result", toolCallId: result.tool_use_id, toolName: callNames.get(result.tool_use_id) ?? "unknown", output: toolOutput(result) });
      } else if (block.type === "text") {
        const text = (block as { text: string }).text;
        if (text) user.push({ type: "text", text });
      } else if (block.type === "image") {
        const part = imagePart(block);
        if (part) user.push(part);
      } else if (block.type === "document") {
        user.push({ type: "text", text: documentText(block) });
      }
    }
    // Tool results answer the assistant turn before them, so they come before the user's own text.
    push("tool", results);
    push("user", user);
  }

  const toolChoice: GenerateParams["tool_choice"] = !tools.length || !choice || choice.type === "none" ? undefined
    : choice.type === "tool" && choice.name ? { type: "tool", name: toolNameForResponses(choice.name), ...(choice.disable_parallel_tool_use ? { disable_parallel_tool_use: true } : {}) }
    : choice.type === "any" || choice.type === "auto" ? { type: choice.type, ...(choice.disable_parallel_tool_use ? { disable_parallel_tool_use: true } : {}) }
    : undefined;
  return {
    aliases,
    params: {
      model: env.m,
      messages,
      tools,
      // One cache breakpoint on the system prompt: it and the tools are the prefix every turn shares.
      system: systemText ? [{ type: "text", text: systemText, cache_control: { type: "ephemeral" } }] : [],
      max_tokens: typeof req.max_tokens === "number" && req.max_tokens > 0 ? req.max_tokens : DEFAULT_MAX_TOKENS,
      stream: true,
      // `stop_sequences` are enforced here, not sent: an upstream that honoured `stop` would strip the
      // delimiter and finish as a plain "stop", leaving no way to answer `stop_sequence` with the match.
      ...(toolChoice ? { tool_choice: toolChoice } : {}),
      ...(effort ? { reasoning_effort: effort } : {}),
    },
  };
}

/** What Command Code's server builds its own context from. ClaudeRipple has no working tree to describe. */
function serverConfig(): Record<string, unknown> {
  return {
    workingDir: os.tmpdir(), date: new Date().toISOString().slice(0, 10), environment: process.platform,
    structure: [], isGitRepo: false, currentBranch: "", mainBranch: "", gitStatus: "", recentCommits: [],
  };
}

type StreamEvent = {
  type?: string;
  text?: string;
  toolCallId?: string;
  toolName?: string;
  input?: unknown;
  providerExecuted?: boolean;
  finishReason?: string;
  rawFinishReason?: string;
  cacheWriteTokens?: number;
  totalUsage?: { inputTokens?: number; outputTokens?: number; inputTokenDetails?: { cacheReadTokens?: number; cacheWriteTokens?: number } };
  error?: string | { message?: string; statusCode?: number; isRetryable?: boolean };
};

function jsonResponse(res: http.ServerResponse, status: number, body: string, extraHeaders: Record<string, string> = {}): number {
  const bytes = Buffer.byteLength(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": String(bytes), ...extraHeaders }).end(body);
  return bytes;
}

/** A mid-stream error as the mapper's codes, so Claude Code retries what is worth retrying. */
function streamErrorCode(event: StreamEvent): string | undefined {
  const error = typeof event.error === "object" ? event.error : undefined;
  if (error?.statusCode === 429) return "rate_limit_exceeded";
  if (error?.isRetryable === true || (error?.statusCode ?? 0) >= 500) return "server_is_overloaded";
  return undefined;
}

export type CommandCodeApiDeps = {
  /** The CLI executable, for its version. Optional: the API works without the CLI installed. */
  executable?: string | undefined;
  /** Where auth.json lives. Tests point it at a fixture. */
  home?: string;
};

export async function handleCommandCodeApi(
  res: http.ServerResponse, pathname: string, req: AnthropicRequest, model: string, provider: string,
  cfg: CommandCodeProvider, log: Logger, kind: RequestKind, deps: CommandCodeApiDeps = {},
): Promise<OpenAiOutcome & { upstreamCalled?: false }> {
  if (pathname.startsWith("/v1/messages/count_tokens")) {
    return { status: 200, bytes: jsonResponse(res, 200, JSON.stringify({ input_tokens: estimateTokens(req) })), note: "estimated", upstreamCalled: false };
  }
  if (res.destroyed) return { status: 0, bytes: 0, note: "client closed", upstreamCalled: false };

  const key = await readCommandCodeKey(deps.home);
  if (!key) {
    const message = `Command Code is not signed in: ${COMMAND_CODE_AUTH_HINT}.`;
    return { status: 401, bytes: jsonResponse(res, 401, JSON.stringify({ type: "error", error: { type: "authentication_error", message } })), note: "no Command Code key", upstreamCalled: false };
  }
  const keyProblem = validateCommandCodeKey(key);
  if (keyProblem) {
    const message = `Command Code API key cannot be sent as an HTTP header (${keyProblem}).`;
    return { status: 401, bytes: jsonResponse(res, 401, JSON.stringify({ type: "error", error: { type: "authentication_error", message } })), note: "invalid Command Code key", upstreamCalled: false };
  }
  const redact = redactorFor([key]);
  const env = { p: provider, m: model };
  const { params, aliases } = toGenerateParams(req, env, kind, commandCodeEffort(effortOf(req as unknown as Record<string, unknown>), cfg, model), cfg);
  // The API matches ids case-sensitively; the configured id is the CLI listing's lower-cased one.
  params.model = await wireModelId(model, deps.home);
  const serverTools = serverToolNames(req.tools);
  if (serverTools.size) log.warn(`command-code ${provider}: dropped server tools: ${[...serverTools].join(", ")}`);

  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": "cli",
    "x-command-code-version": await cliVersion(deps.executable),
    "x-cli-environment": "production",
    "x-project-slug": "clauderipple",
    "x-taste-learning": "false",
    "x-session-id": sessionId(req),
    authorization: `Bearer ${key}`,
    ...(await zeroDataRetention(deps.home) ? { "x-cmd-zdr": "1" } : {}),
  };
  const payload = (p: GenerateParams): string => JSON.stringify({ config: serverConfig(), memory: null, taste: null, skills: null, permissionMode: "standard", params: p });

  const controller = new AbortController();
  let clientClosed = false;
  const onClose = (): void => {
    clientClosed = true;
    controller.abort();
  };
  res.once("close", onClose);
  const mapper = new OpenAiStreamMapper(model, 0, aliases, env);
  mapper.redactError = redact;
  let bytes = 0;
  let ping: NodeJS.Timeout | undefined;
  const emit = (events: ReturnType<OpenAiStreamMapper["start"]>): void => {
    if (req.stream !== true || res.destroyed) return;
    for (const event of events) {
      const frame = formatSse(event);
      res.write(frame);
      bytes += Buffer.byteLength(frame);
    }
  };
  const feed = (data: Record<string, unknown>): void => emit(mapper.feed(data, "chat"));
  const stopFilter = new StopSequenceFilter(normalizeStopSequences(req.stop_sequences));
  let stopMatched: string | undefined;
  let graceTimer: NodeJS.Timeout | undefined;
  let cacheWriteTokens = 0;
  const currentUsage = () => ({
    input: mapper.usage.input_tokens,
    output: mapper.usage.output_tokens,
    cached: mapper.usage.cache_read_input_tokens,
    ...(mapper.usage.cache_creation_input_tokens > 0 ? { cacheWrite: mapper.usage.cache_creation_input_tokens } : {}),
  });

  try {
    const url = `${(cfg.url ?? COMMAND_CODE_API).replace(/\/+$/, "")}${GENERATE}`;
    const ask = (requestParams: GenerateParams): Promise<Response> => fetchWithRetry(
      url,
      { method: "POST", headers, body: payload(requestParams), signal: controller.signal },
      { log: (line) => log.info(`command-code ${provider}: ${redact(line)}`) },
    );
    let upstream: Response;
    try {
      upstream = await ask(params);
    } catch (error) {
      if (clientClosed || res.destroyed) return { status: 0, bytes: 0, note: "client closed", upstreamCalled: false };
      const message = `Command Code could not be reached: ${redact((error as Error).message)}`;
      return { status: 502, bytes: jsonResponse(res, 502, JSON.stringify({ type: "error", error: { type: "api_error", message } })), note: "connect failed", upstreamCalled: false };
    }
    if (!upstream.ok) {
      const text = await upstream.text().catch(() => "");
      const retryMs = retryAfterMs(Object.fromEntries(upstream.headers));
      const out = mapHttpError(upstream.status, text, "Command Code", COMMAND_CODE_AUTH_HINT, redact);
      if (clientClosed || res.destroyed) return { status: 0, bytes: 0, note: "client closed" };
      const exhaustion = providerExhaustion(upstream.status, text, retryMs);
      const modelUnavailable = modelDeprecation(upstream.status, text);
      const outBytes = jsonResponse(res, out.status, out.body, exhaustion ? exhaustionHeaders(exhaustion) : {});
      return {
        upstreamStatus: upstream.status, retryAfterMs: retryMs, errorBody: redact(text), status: out.status, bytes: outBytes,
        note: `upstream ${upstream.status}`, exhaustion, modelUnavailable,
      };
    }
    if (!upstream.body) throw new Error("Command Code returned an empty stream.");

    if (req.stream === true) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      emit(mapper.start());
      ping = setInterval(() => emit([{ event: "ping", data: { type: "ping" } }]), PING_MS);
    }
    const toolIndex = new Map<string, number>();
    let finished = false;
    let pending = "";
    const decoder = new TextDecoder();
    const flushBufferedText = (): void => {
      if (stopMatched !== undefined || mapper.isFinished) return;
      const rest = stopFilter.flush();
      if (rest) feed({ choices: [{ delta: { content: rest } }] });
    };
    const handle = (line: string): void => {
      if (!line.trim() || mapper.isFinished) return;
      let event: StreamEvent;
      try { event = JSON.parse(line) as StreamEvent; } catch { return; }
      // Past a matched stop sequence nothing more is put out; the stream is read on for the `finish`
      // record's usage, and the turn ends there (or on an error, which cannot undo the whole answer).
      if (stopMatched !== undefined && event.type !== "finish" && event.type !== "cache-write-tokens") {
        if (event.type === "error") emit(mapper.finish(stopMatched));
        return;
      }
      switch (event.type) {
        case "text-delta":
          if (event.text) {
            const { emit: chunkText, matched } = stopFilter.push(event.text);
            if (chunkText) feed({ choices: [{ delta: { content: chunkText } }] });
            if (matched !== undefined) {
              stopMatched = matched;
              // The `finish` record's usage is waited for only this long; then the read is cut and the
              // turn ends below as a stop with the usage so far.
              graceTimer = setTimeout(() => controller.abort(), STOP_USAGE_GRACE.ms);
            }
          }
          break;
        case "reasoning-delta":
          if (event.text) {
            flushBufferedText();
            feed({ choices: [{ delta: { reasoning_content: event.text } }] });
          }
          break;
        case "tool-call": {
          // Calls the server ran itself (its web tools) are not Claude Code's to run.
          if (event.providerExecuted || !event.toolCallId || !event.toolName) break;
          flushBufferedText();
          const index = toolIndex.size;
          toolIndex.set(event.toolCallId, index);
          const input = typeof event.input === "string" ? event.input : JSON.stringify(event.input && typeof event.input === "object" ? event.input : {});
          feed({ choices: [{ delta: { tool_calls: [{ index, id: event.toolCallId, function: { name: event.toolName, arguments: input } }] } }] });
          break;
        }
        case "cache-write-tokens":
          if (typeof event.cacheWriteTokens === "number" && Number.isFinite(event.cacheWriteTokens) && event.cacheWriteTokens > 0) {
            cacheWriteTokens += event.cacheWriteTokens;
          }
          break;
        case "finish": {
          finished = true;
          const mapped = chatFinish(event.finishReason, event.rawFinishReason);
          const usage = event.totalUsage;
          const writeTokens = typeof usage?.inputTokenDetails?.cacheWriteTokens === "number" ? usage.inputTokenDetails.cacheWriteTokens : cacheWriteTokens;
          const totals = {
            prompt_tokens: usage?.inputTokens ?? 0,
            completion_tokens: usage?.outputTokens ?? 0,
            prompt_tokens_details: {
              cached_tokens: usage?.inputTokenDetails?.cacheReadTokens ?? 0,
              cache_write_tokens: writeTokens,
            },
          };
          if (stopMatched !== undefined) {
            mapper.setUsage(totals);
            emit(mapper.finish(stopMatched));
            break;
          }
          if ("error" in mapped) {
            flushBufferedText();
            emit(mapper.fail(mapped.error, mapped.code));
            break;
          }
          flushBufferedText();
          feed({ choices: [{ delta: {}, finish_reason: mapped.finishReason }], usage: totals });
          emit(mapper.finish());
          break;
        }
        case "error": {
          flushBufferedText();
          const message = typeof event.error === "string" ? event.error : event.error?.message ?? "Command Code stream error";
          emit(mapper.fail(`Command Code: ${message}`, streamErrorCode(event)));
          break;
        }
      }
    };
    for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
      pending += decoder.decode(chunk, { stream: true });
      let newline: number;
      while ((newline = pending.indexOf("\n")) >= 0) {
        handle(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        if (mapper.isFinished) break;
      }
      if (mapper.isFinished) break;
    }
    if (!mapper.isFinished) handle(pending + decoder.decode());
    if (!mapper.isFinished) {
      // A stream that ended after a matched stop sequence ends the turn there, with what usage it gave.
      if (stopMatched !== undefined) emit(mapper.finish(stopMatched));
      else if (finished) {
        flushBufferedText();
        emit(mapper.finish());
      } else {
        // No finish event: the answer was cut off. Finishing it as end_turn would hand Claude Code half
        // an answer it accepts as final (§5), so it is an error Claude Code retries.
        emit(mapper.fail("Command Code stream ended before the answer finished.", "server_is_overloaded"));
      }
    }
    if (clientClosed || res.destroyed) return { status: 0, bytes: 0, note: "client closed" };
    const usage = currentUsage();
    if (mapper.failure) {
      const status = failureStatus(mapper.failure);
      const exhaustion = mapper.failure.type === "rate_limit_error" ? providerExhaustion(429, mapper.failure.message) : undefined;
      if (req.stream === true) res.end();
      else {
        bytes = jsonResponse(
          res,
          status,
          JSON.stringify({ type: "error", error: { type: mapper.failure.type, message: mapper.failure.message } }),
          exhaustion && status === 429 ? exhaustionHeaders(exhaustion) : {},
        );
      }
      return { status, ...(exhaustion ? { exhaustion } : {}), bytes, note: mapper.failure.message, usage };
    }
    if (req.stream === true) res.end();
    else bytes = jsonResponse(res, 200, JSON.stringify(mapper.message()));
    return { status: 200, bytes, messageId: mapper.messageId, stopReason: mapper.stopReason, usage };
  } catch (error) {
    if (clientClosed || res.destroyed) return { status: 0, bytes: 0, note: "client closed" };
    // The answer up to a matched stop sequence is whole; a stream that breaks while it is read on for
    // the usage still ends the turn there.
    if (stopMatched !== undefined) emit(mapper.finish(stopMatched));
    // If a complete `finish` record (or matched stop sequence) already finished and sent `message_stop`,
    // a subsequent socket reset / abort error must not invalidate the completed response.
    if (mapper.isFinished && !mapper.failure) {
      if (req.stream === true) { if (!res.writableEnded) res.end(); }
      else bytes = jsonResponse(res, 200, JSON.stringify(mapper.message()));
      return { status: 200, bytes, messageId: mapper.messageId, stopReason: mapper.stopReason, usage: currentUsage() };
    }
    const note = redact((error as Error).message || "Command Code request failed.");
    const usage = currentUsage();
    if (res.headersSent) {
      emit(mapper.fail(note, "server_is_overloaded"));
      if (!res.writableEnded) res.end();
      return { status: 529, bytes, note, usage };
    }
    bytes = jsonResponse(res, 502, JSON.stringify({ type: "error", error: { type: "api_error", message: note } }));
    return { status: 502, bytes, note, usage };
  } finally {
    if (ping) clearInterval(ping);
    if (graceTimer) clearTimeout(graceTimer);
    res.off("close", onClose);
  }
}
