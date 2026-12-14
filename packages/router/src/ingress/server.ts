// Local OpenAI-compatible ingress for Codex CLI and other OpenAI clients.
// Binds loopback only. Client Authorization is accepted only as a local-presence check and is
// intentionally never copied to the Anthropic-compatible upstream.

import http from "node:http";
import https from "node:https";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import type { Config, AnthropicCompatibleProvider, AnthropicProvider } from "../config.ts";
import { providerFor } from "../config.ts";
import type { Logger } from "../log.ts";
import type { HoldGate } from "../hold.ts";
import { resolve } from "../routing.ts";
import { ingressOnly, qualifiedModel } from "../targets.ts";
import { PRESETS } from "../presets.ts";
import { resolveCompatibleCaps, sanitizeForCompatible } from "../compat.ts";
import { SseParser } from "../providers/chatgpt/sse.ts";
import { ingressModels } from "./models.ts";
import { requestId, type RequestLog, type RequestRecord, type RequestUsage } from "../requestlog.ts";
import { credentialHeaderValues, redactErrorText } from "../redact.ts";
import { CLAUDE_CODE_IDENTITY, nativeAnthropicHeaders, type ClaudeCodeCredentialReaders } from "../providers/anthropic.ts";
import { ToolTranslation, ToolTranslationError } from "./tools.ts";
import { ClaudeAccountAuthPool } from "../providers/anthropic-account-pool.ts";
import { ObservedClaudeCodeAuth } from "../providers/anthropic-observed.ts";
import { DRAIN_FLUSH_MS, flushWithin } from "../append-writer.ts";
import { LoginEmailWatch, PendingRowWrites } from "../providers/anthropic-identity.ts";
import type { ChatGptAdapter } from "../providers/chatgpt/index.ts";
import type { Credential } from "../pool.ts";
import { undatedClaudeId, type ClaudeModel } from "../providers/anthropic-models.ts";
import {
  CLAUDE_FALLBACK_MAX_TOKENS,
  ResponsesEventMapper,
  chatToAnthropic,
  formatDataSse,
  formatSse,
  hasCompactionTrigger,
  requestedMaxTokens,
  responsesEventsToChatChunks,
  responsesToAnthropic,
  responsesToChatCompletion,
  type Json,
} from "./translate.ts";

const MAX_BODY = 64 * 1024 * 1024;
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "host", "content-length", "authorization"]);

type IngressDeps = {
  config: () => Config;
  log: Logger;
  requests: RequestLog;
  /** Shared process-memory OAuth observation; never persisted or exposed by ingress. */
  observedClaudeCodeAuth?: ObservedClaudeCodeAuth;
  /** Test seam for Claude Code's keychain and credential-file readers. */
  claudeCodeCredentialReaders?: ClaudeCodeCredentialReaders;
  home?: string;
  /** Test seams; production uses the local account projection and api.anthropic.com. */
  claudeAccounts?: ClaudeAccountAuthPool;
  nativeUpstream?: string;
  /**
   * The ChatGPT accounts Codex's own GPT traffic goes out on: the chatgpt provider `name` names,
   * or the first one configured (null name), or — with none configured — Codex's own login alone.
   */
  chatgpt?: (name: string | null) => ChatGptAdapter;
  /**
   * The identity of the login whose auth headers answered a request, snapshotted into its row (`accountEmail`).
   * Called with the headers of the credential that answered, so the email is that token's.
   */
  claudeIdentity?: (headers: Record<string, string>) => Promise<{ email: string } | null>;
  /** The Claude model list as last loaded (the catalog the admin page reads): a pure read that starts no refresh; null before it loads. */
  claudeModels?: () => ClaudeModel[] | null;
  /** While engaged (a network switch, tether.ts), new model calls wait here instead of starting. */
  hold?: HoldGate;
};

/** What the request has been answered on so far, so a row written by any exit names it. */
type Served = { account?: string; borrowedLabel?: string | undefined; watch?: LoginEmailWatch | undefined };

/**
 * The request body as JSON text. Codex signed in to ChatGPT compresses what it sends with zstd
 * (`content-encoding: zstd`, measured 2026-09-24 with the Codex CLI through `openai_base_url`), so
 * reading it raw fails before the model is even known. Throws on an encoding we cannot read.
 */
export function decodeRequestBody(raw: Buffer, encoding: string | string[] | undefined): Buffer {
  const name = (Array.isArray(encoding) ? encoding.join(",") : encoding ?? "").trim().toLowerCase();
  if (!name || name === "identity") return raw;
  if (name === "zstd") return zlib.zstdDecompressSync(raw);
  if (name === "gzip" || name === "x-gzip") return zlib.gunzipSync(raw);
  if (name === "deflate") return zlib.inflateSync(raw);
  if (name === "br") return zlib.brotliDecompressSync(raw);
  throw new Error(`unsupported content-encoding ${name}`);
}

/** A model Codex means for OpenAI: in the chatgpt provider's list, or named the way OpenAI names them. */
export function isChatGptModel(model: string, cfg: Config): boolean {
  // A `provider:model` that did not resolve names a provider that is gone, whatever its key looks
  // like (`codex-team:claude-opus-5-5`); it is refused below, not sent to ChatGPT.
  if (model.includes(":")) return false;
  if (/^(gpt-|codex-|chatgpt-|o\d)/i.test(model)) return true;
  return Object.values(cfg.providers).some((p) => p.type === "chatgpt" && (p.models ?? []).some((m) => m.id === model));
}

/** The conversation a Codex request belongs to, as Codex names it: its session header, else the cache key. */
function codexConversation(req: http.IncomingMessage, body: Json | null): string | undefined {
  const header = req.headers.session_id ?? req.headers["session-id"] ?? req.headers["thread-id"];
  if (typeof header === "string" && header) return header;
  return body && typeof body.prompt_cache_key === "string" ? body.prompt_cache_key : undefined;
}

export type IngressStats = {
  inFlight: number;
  messagesInFlight: number;
  started: number;
  completed: number;
  failed: number;
  /** Epoch ms of the last model call that started / finished here (see proxy.ts `Stats`). */
  lastMessageStartedAt?: number;
  lastMessageEndedAt?: number;
};

type Outcome = { status: number; bytes: number; account?: string; borrowedLabel?: string; usage?: RequestUsage; stopReason?: string; note?: string };

function openAiError(message: string, type = "invalid_request_error", code: string | null = null): Json {
  return { error: { message, type, param: null, code } };
}

function sendJson(res: http.ServerResponse, status: number, body: Json): number {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": String(Buffer.byteLength(text)) });
  res.end(text);
  return Buffer.byteLength(text);
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolveP, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY) {
        req.destroy();
        reject(new Error("request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolveP(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function contentType(headers: Headers): string | undefined {
  const value = headers.get("content-type");
  return value ?? undefined;
}

function httpStatusError(status: number, body: string): { status: number; error: Json } {
  let message = body.replace(/\s+/g, " ").slice(0, 500) || `Anthropic-compatible provider returned HTTP ${status}`;
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown }; message?: unknown };
    if (typeof parsed.error?.message === "string") message = parsed.error.message;
    else if (typeof parsed.message === "string") message = parsed.message;
  } catch {
    // Preserve the compact text fallback.
  }
  const mapped = status === 401 || status === 403 ? 401 : status === 429 ? 429 : status >= 500 ? 502 : 400;
  const type = mapped === 401 ? "authentication_error" : mapped === 429 ? "rate_limit_error" : mapped === 502 ? "api_error" : "invalid_request_error";
  return { status: mapped, error: openAiError(message, type) };
}

function usage(mapper: ResponsesEventMapper): RequestUsage {
  return { input: mapper.usage.input_tokens - mapper.usage.input_tokens_details.cached_tokens, cached: mapper.usage.input_tokens_details.cached_tokens, output: mapper.usage.output_tokens };
}

/** The HTTP status an upstream error of this Anthropic error type is answered with (as `httpStatusError` maps a real status). */
function upstreamErrorStatus(type: string): number {
  return type === "authentication_error" || type === "permission_error" ? 401 : type === "rate_limit_error" ? 429 : type === "invalid_request_error" || type === "not_found_error" || type === "request_too_large" ? 400 : 502;
}

function anthropicJsonEvents(value: Json): Json[] {
  // An error envelope on a 200 (`{"type":"error","error":{...}}`) is a failure, not an empty message.
  if (value.type === "error" || (value.type === undefined && value.error && typeof value.error === "object" && !Array.isArray(value.content))) {
    return [{ type: "error", error: value.error && typeof value.error === "object" ? value.error : { type: "api_error", message: "Upstream returned an error with HTTP 200" } }];
  }
  const out: Json[] = [{ type: "message_start", message: { usage: value.usage ?? {} } }];
  const content = Array.isArray(value.content) ? value.content : [];
  // A JSON answer gives a cut tool call's input already parsed, so it cannot show the cut. Anthropic
  // states that a max_tokens stop whose last block is tool_use means that call is incomplete
  // (platform.claude.com, "Handling stop reasons"); its input is left out so the mapper holds it as cut.
  const cut = value.stop_reason === "max_tokens" || value.stop_reason === "model_context_window_exceeded";
  for (let index = 0; index < content.length; index++) {
    const raw = content[index];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const block = raw as Json;
    out.push({ type: "content_block_start", index, content_block: block });
    if (block.type === "text" && typeof block.text === "string") out.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
    if (block.type === "tool_use" && !(cut && index === content.length - 1)) out.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input ?? {}) } });
    out.push({ type: "content_block_stop", index });
  }
  out.push({ type: "message_delta", delta: { stop_reason: value.stop_reason ?? "end_turn" }, usage: value.usage ?? {} });
  out.push({ type: "message_stop" });
  return out;
}

/** The stop reason Anthropic gave (`max_tokens` included); the tool-call check only when it gave none. */
function stopReasonOf(mapper: ResponsesEventMapper): string {
  return mapper.stopReason ?? (mapper.output.some((item) => item.type === "function_call" || item.type === "custom_tool_call") ? "tool_use" : "end_turn");
}

export function openaiPort(cfg: Config): number {
  return cfg.listen.openaiPort ?? cfg.listen.port + 2;
}

export class OpenAiIngress {
  readonly stats: IngressStats = { inFlight: 0, messagesInFlight: 0, started: 0, completed: 0, failed: 0 };
  private readonly server: http.Server;
  private readonly agents = new Map<string, http.Agent | https.Agent>();
  private readonly sockets = new Set<Socket>();
  private readonly claudeAccounts: ClaudeAccountAuthPool;
  private readonly deps: IngressDeps;
  private draining = false;
  /** Model calls waiting at the hold gate (not yet in `stats`): drain() waits for them too. */
  private held = 0;
  /** Rows still waiting for their login's email; drain() waits for them, so an exit cannot lose one. */
  readonly rows = new PendingRowWrites();

  constructor(deps: IngressDeps) {
    this.deps = deps;
    this.claudeAccounts = deps.claudeAccounts ?? new ClaudeAccountAuthPool({
      home: deps.home ?? (process.env.CLAUDERIPPLE_HOME?.trim() || path.join(os.homedir(), ".clauderipple")),
      ...(deps.observedClaudeCodeAuth ? { observed: deps.observedClaudeCodeAuth } : {}),
      ...(deps.claudeCodeCredentialReaders ? { credentialReaders: deps.claudeCodeCredentialReaders } : {}),
      log: deps.log,
    });
    this.server = http.createServer({ maxHeaderSize: 64 * 1024 }, (req, res) => void this.handle(req, res));
    this.server.keepAliveTimeout = 65_000;
    // Codex tries a WebSocket for Responses first when its OpenAI provider points here. Answering
    // 426 is what makes it fall back to SSE over HTTP; an unanswered upgrade leaves it hanging.
    this.server.on("upgrade", (_req, socket) => {
      socket.end("HTTP/1.1 426 Upgrade Required\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
    });
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
    });
    this.server.on("clientError", (_error, socket) => socket.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n"));
  }

  listen(): Promise<number> {
    const cfg = this.deps.config();
    const port = openaiPort(cfg);
    return new Promise((resolveP, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, "127.0.0.1", () => {
        this.server.off("error", reject);
        const address = this.server.address();
        resolveP(address && typeof address === "object" ? address.port : port);
      });
    });
  }

  /** Stop new connections, reject new model work on keep-alive sockets, then close after model calls drain. */
  async drain(maxMs: number, onProgress?: (n: number) => void, flushMs = DRAIN_FLUSH_MS): Promise<void> {
    this.draining = true;
    // As in the proxy: a call held for a network switch goes on now, meets the 503, and is waited for.
    const released = this.deps.hold?.close() ?? 0;
    if (released) this.deps.log.info(`OPENAI drain: released ${released} model call(s) held for a network switch`);
    this.server.close();
    const start = Date.now();
    while ((this.stats.messagesInFlight > 0 || this.held > 0) && Date.now() - start < maxMs) {
      onProgress?.(this.stats.messagesInFlight);
      await new Promise((resolveP) => setTimeout(resolveP, 250));
    }
    // A finished call's row may still wait for its login's email (at most FINAL_WAIT_MS): it is written first.
    await this.rows.settled();
    // Queued is not persisted: the request history is written off the loop, and the process may go as
    // soon as this returns, so the rows just handed over are waited for until they are in the file.
    // Bounded; the exit hook writes what a stalled disk left queued.
    if (!await flushWithin(flushMs, this.deps.requests)) this.deps.log.warn(`OPENAI drain: the request history was not on disk after ${flushMs}ms; the exit writes what is queued`);
    for (const socket of this.sockets) socket.destroy();
  }

  private agentFor(key: string, protocol: "http:" | "https:"): http.Agent | https.Agent {
    const existing = this.agents.get(key);
    if (existing) return existing;
    const agent = protocol === "https:" ? new https.Agent({ keepAlive: true, maxSockets: 64 }) : new http.Agent({ keepAlive: true, maxSockets: 64 });
    this.agents.set(key, agent);
    return agent;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    const method = req.method ?? "GET";
    const isCall = method === "POST" && (path === "/v1/responses" || path === "/v1/responses/compact" || path === "/v1/chat/completions");
    // The client leaving is noted before the first await and carried to the upstream dispatch: a
    // `close` that fires while the body is read or a login is picked would otherwise be missed by
    // a listener added only when the request is sent, and the billable turn would start anyway.
    const left = new AbortController();
    res.once("close", () => left.abort());
    // As in the proxy (hold.ts): during a network switch a new model call waits here, unread and
    // uncounted, then goes ahead. Draining refuses below instead.
    const hold = this.deps.hold;
    if (isCall && hold?.engaged && !this.draining) {
      this.held++;
      const held = await hold.wait().finally(() => this.held--);
      this.deps.log.info(`OPENAI HOLD ${method} ${path} waited ${(held.ms / 1000).toFixed(1)}s${held.timedOut ? " (longest hold reached; going ahead)" : ""}`);
      if (req.socket?.destroyed) {
        this.deps.log.warn(`OPENAI HOLD ${method} ${path}: the client left while held`);
        return;
      }
    }
    this.stats.started++;
    this.stats.inFlight++;
    const started = Date.now();
    if (isCall) {
      this.stats.messagesInFlight++;
      this.stats.lastMessageStartedAt = started;
    }
    let record: Omit<RequestRecord, "id" | "at" | "ms" | "status" | "ok" | "usage" | "stopReason" | "note"> = { kind: "messages", source: "-", target: "-", provider: "-", stream: false };
    let completed = false;
    const served: Served = {};
    const finish = (status: number, bytes: number, extra: Omit<Outcome, "status" | "bytes"> = {}): void => {
      if (completed) return;
      completed = true;
      this.stats.inFlight--;
      if (isCall) {
        this.stats.messagesInFlight--;
        this.stats.lastMessageEndedAt = Date.now();
      }
      if (status >= 200 && status < 400) this.stats.completed++;
      else this.stats.failed++;
      const ms = Date.now() - started;
      const tagged = `${method} ${path} -> ${status} ${bytes}B ${(ms / 1000).toFixed(1)}s${extra.note ? ` ${extra.note}` : ""}`;
      this.deps.log.info(`OPENAI ${tagged}`);
      if (isCall) {
        const entry: RequestRecord = { ...record, id: requestId(), at: new Date(started).toISOString(), ms, status, ok: status >= 200 && status < 400 };
        // An exit that carries no account (a client that left mid-stream, say) still names the one that answered.
        const account = extra.account ?? served.account;
        if (account) entry.account = account;
        // The borrowed Codex login's name, as it was when it answered; only for the account that answered.
        const borrowedLabel = extra.borrowedLabel ?? (account === served.account ? served.borrowedLabel : undefined);
        if (borrowedLabel) entry.borrowedLabel = borrowedLabel;
        if (extra.usage) entry.usage = extra.usage;
        if (extra.stopReason) entry.stopReason = extra.stopReason;
        if (extra.note) entry.note = extra.note;
        this.rows.write((row) => this.deps.requests.add(row), entry, account === served.account ? served.watch : undefined);
      }
    };
    // Codex closes the socket the moment it reads `response.completed`, often before Anthropic's
    // stream has ended on our side; that is a finished request, not an abort.
    let terminal: Outcome | null = null;
    res.once("close", () => {
      if (completed || res.writableEnded) return;
      if (terminal) finish(terminal.status, terminal.bytes, { ...(terminal.account ? { account: terminal.account } : {}), ...(terminal.borrowedLabel ? { borrowedLabel: terminal.borrowedLabel } : {}), ...(terminal.usage ? { usage: terminal.usage } : {}), ...(terminal.stopReason ? { stopReason: terminal.stopReason } : {}), note: `${terminal.note ?? ""}; client closed after completion`.replace(/^; /, "") });
      else finish(499, 0, { note: "client closed" });
    });

    try {
      const query = (req.url ?? "").includes("?") ? (req.url ?? "").slice((req.url ?? "").indexOf("?")) : "";
      // Codex signed in to ChatGPT refreshes its model catalogue with `?client_version=`: that is the
      // backend's list, so it comes from the backend, on one of the accounts.
      if (path === "/v1/models" && method === "GET" && /[?&]client_version=/.test(query) && this.deps.chatgpt) {
        req.resume();
        const outcome = await this.deps.chatgpt(null).passthrough(req, res, `/models${query}`, undefined, undefined);
        finish(outcome.status, outcome.bytes, { note: "codex models passthrough" });
        return;
      }
      if (path === "/v1/models" && method === "GET") {
        const data: Json[] = ingressModels(this.deps.config()).map((m) => ({ id: m.id, object: "model", created: 0, owned_by: m.provider }));
        const bytes = sendJson(res, 200, { object: "list", data });
        finish(200, bytes);
        return;
      }
      if (!isCall) {
        const bytes = sendJson(res, 404, openAiError("not found", "invalid_request_error"));
        finish(404, bytes);
        return;
      }
      if (this.draining) {
        req.resume();
        const bytes = sendJson(res, 503, openAiError("ClaudeRipple is restarting; retry", "server_error"));
        finish(503, bytes, { note: "refused during drain" });
        return;
      }
      // Loopback-only listener: a client may omit Authorization (the Codex desktop app has no shell
      // env to carry a placeholder key). When present it must at least look like a bearer token.
      const authorization = req.headers.authorization;
      if (authorization !== undefined && (typeof authorization !== "string" || !/^Bearer\s+\S+$/i.test(authorization))) {
        const bytes = sendJson(res, 401, openAiError("Malformed Authorization header; use Bearer <token> or omit it", "authentication_error"));
        finish(401, bytes);
        return;
      }
      let body: Json;
      let raw: Buffer;
      try {
        raw = await readBody(req);
        body = JSON.parse(decodeRequestBody(raw, req.headers["content-encoding"]).toString("utf8")) as Json;
      } catch (error) {
        const bytes = sendJson(res, 400, openAiError(`Invalid JSON request: ${(error as Error).message}`));
        finish(400, bytes);
        return;
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        const bytes = sendJson(res, 400, openAiError("Request body must be a JSON object"));
        finish(400, bytes);
        return;
      }
      if (path === "/v1/responses" && body.previous_response_id != null) {
        const bytes = sendJson(res, 400, openAiError("previous_response_id unsupported; ClaudeRipple OpenAI ingress is stateless", "invalid_request_error", "previous_response_id_unsupported"));
        finish(400, bytes);
        return;
      }
      const requested = typeof body.model === "string" ? body.model : "";
      const cfg = this.deps.config();
      // `resolve` leaves out a provider that only serves this ingress (a native login), yet the picker
      // lists `provider:model` for it when two providers declare the id; that spelling names the provider.
      const named = qualifiedModel(requested, cfg);
      const explicit = resolve(requested, {}, cfg) ?? (named && !named.accountPin && ingressOnly(cfg, named.provider)
        ? { provider: named.provider, model: named.model, effort: requested.split("@")[1] || undefined, tag: `${requested}->${named.model}`, kind: "turn" as const, asked: requested }
        : null);
      const explicitProvider = explicit ? cfg.providers[explicit.provider] : undefined;
      // Codex's own GPT traffic (its OpenAI provider pointed here): passed through to the ChatGPT
      // backend on one of the signed-in accounts. A GPT model routed elsewhere on purpose is not.
      const toChatGpt = path.startsWith("/v1/responses") && this.deps.chatgpt
        && (explicitProvider ? explicitProvider.type === "chatgpt" : isChatGptModel(requested, cfg));
      if (toChatGpt) {
        const adapter = this.deps.chatgpt!(explicitProvider ? explicit!.provider : null);
        // As sent, compressed or not; only a mapping to another model name means rewriting it (and
        // then it goes out uncompressed).
        const renamed = explicit && explicit.model !== requested;
        const payload = renamed ? Buffer.from(JSON.stringify({ ...body, model: explicit.model })) : raw;
        record = { kind: "messages", source: requested, target: explicit?.model ?? requested, provider: adapter.name, stream: body.stream === true };
        const outcome = await adapter.passthrough(req, res, path.slice("/v1".length), payload, codexConversation(req, body), {
          bodyEncoded: !renamed,
          onAccount: (ownerId, borrowedLabel) => { served.account = ownerId; served.borrowedLabel = borrowedLabel; },
          onCompleted: (done) => { terminal = { status: done.status, bytes: done.bytes, ...(done.account ? { account: done.account } : {}), ...(done.borrowedLabel ? { borrowedLabel: done.borrowedLabel } : {}), ...(done.usage ? { usage: done.usage } : {}), ...(done.note ? { note: done.note } : {}) }; },
        });
        finish(outcome.status, outcome.bytes, { ...(outcome.account ? { account: outcome.account } : {}), ...(outcome.borrowedLabel ? { borrowedLabel: outcome.borrowedLabel } : {}), ...(outcome.usage ? { usage: outcome.usage } : {}), ...(outcome.note ? { note: outcome.note } : {}) });
        return;
      }
      if (path === "/v1/responses/compact") {
        const bytes = sendJson(res, 400, openAiError("Remote compaction is only available for ChatGPT models", "invalid_request_error", "unsupported_endpoint"));
        finish(400, bytes);
        return;
      }
      // Unmapped models default to the native `anthropic` provider when one is configured, so a
      // Codex user can name any Claude model directly (`-m claude-sonnet-5`) without a mapping.
      const fallback = Object.entries(cfg.providers).find(([, p]) => p.type === "anthropic");
      // A `provider:model` that no longer resolves (that provider was removed while Codex kept the
      // selection) is refused, not sent to whichever native login comes first: the user chose an API.
      const route = explicit ?? (fallback && requested && !requested.includes(":") ? { provider: fallback[0], model: requested, effort: undefined, tag: `${requested}->${requested}`, kind: "turn" as const, asked: requested } : null);
      if (!route) {
        const bytes = sendJson(res, 400, openAiError(`No ClaudeRipple route for model ${requested || "(missing)"}`, "invalid_request_error", "model_not_found"));
        finish(400, bytes);
        return;
      }
      const configured = cfg.providers[route.provider];
      if (!configured) {
        const bytes = sendJson(res, 500, openAiError(`Configured provider ${route.provider} is missing`, "server_error"));
        finish(500, bytes);
        return;
      }
      // A model that speaks Anthropic Messages is servable here even when the rest of its provider
      // is an OpenAI wire, which the refusal below would otherwise turn away on the provider's type
      // alone. One subscription is one provider, so the model decides.
      const provider = providerFor(configured, route.model);
      if (provider.type === "chatgpt" || provider.type === "openai-compatible" || provider.type === "google" || provider.type === "grok" || provider.type === "command-code" || provider.type === "antigravity-cli") {
        const label = provider.type === "chatgpt" ? "ChatGPT" : provider.type === "google" ? "Google" : provider.type === "grok" ? "Grok" : provider.type === "command-code" ? "Command Code" : provider.type === "antigravity-cli" ? "Antigravity agent" : "OpenAI-compatible";
        const bytes = sendJson(res, 400, openAiError(`${label} provider is not available through OpenAI ingress`, "invalid_request_error", "unsupported_provider"));
        finish(400, bytes, { note: `model ${requested} -> ${provider.type} provider unsupported` });
        return;
      }
      const native = provider.type === "anthropic";
      const prefix = native && provider.auth === "claude-code" ? CLAUDE_CODE_IDENTITY : undefined;
      const compaction = path === "/v1/responses" && hasCompactionTrigger(body);
      const translation = new ToolTranslation(body, !!prefix, (diagnostic) => {
        this.deps.log.warn(`OPENAI ingress tool omitted: ${JSON.stringify(diagnostic)}`);
      });
      // A caller that left the ceiling out gets the Claude model's own maximum (issue #191), not 16k:
      // the routed provider's own model entry (its API-key probe stored it), else the login's list as
      // last loaded (a pure read: nothing is fetched or waited for here), else the fallback.
      let defaultMaxTokens: number | undefined;
      if (native && requestedMaxTokens(body, path !== "/v1/responses") === undefined) {
        const wanted = undatedClaudeId(route.model);
        // The exact id first: a provider can hold both a dated entry and its alias, and only one may carry the limit.
        const entries = "models" in configured && configured.models ? configured.models : [];
        const own = (entries.find((entry) => entry.id === route.model) ?? entries.find((entry) => undatedClaudeId(entry.id) === wanted))?.maxOutputTokens;
        let models: ClaudeModel[] | null = null;
        try { models = this.deps.claudeModels?.() ?? null; } catch { /* the fallback below */ }
        defaultMaxTokens = own ?? models?.find((entry) => undatedClaudeId(entry.id) === wanted)?.maxOutputTokens ?? CLAUDE_FALLBACK_MAX_TOKENS;
      }
      const anthropic = path === "/v1/responses" ? responsesToAnthropic(body, route.model, prefix, () => {
        this.deps.log.warn("OPENAI ingress: ignored foreign compaction item; encrypted_content is not a ClaudeRipple summary");
      }, translation, native, defaultMaxTokens) : chatToAnthropic(body, route.model, prefix, translation, defaultMaxTokens);
      const wire: Json = native ? anthropic : sanitizeForCompatible(anthropic, resolveCompatibleCaps(
        provider.preset ? (() => { const preset = PRESETS.find((entry) => entry.id === provider.preset); return preset ? { effortLevels: preset.effortLevels, thinking: preset.thinking } : undefined; })() : undefined,
        provider.caps,
      )).json;
      const stream = body.stream === true;
      wire.stream = stream;
      // The effort recorded is the one that goes on the wire (`output_config.effort`, which only the
      // models that take it get, and which a compatible provider's caps may strip), not the route's
      // `@effort`, which this translation never sends.
      const sentEffort = (wire.output_config as { effort?: unknown } | undefined)?.effort;
      record = { kind: "messages", source: requested, target: route.model, provider: route.provider, ...(typeof sentEffort === "string" && sentEffort ? { effort: sentEffort } : {}), stream };
      const kindNote = `openai-ingress ${path === "/v1/responses" ? "responses" : "chat"}`;
      const outcome = await this.forward(res, left.signal, provider, wire, route.model, path === "/v1/chat/completions", stream, compaction, translation, served, (done) => { terminal = { ...done, note: kindNote }; });
      finish(outcome.status, outcome.bytes, { ...(outcome.account ? { account: outcome.account } : {}), ...(outcome.usage ? { usage: outcome.usage } : {}), ...(outcome.stopReason ? { stopReason: outcome.stopReason } : {}), note: `${kindNote}${outcome.note ? `; ${outcome.note}` : ""}` });
    } catch (error) {
      if (completed) return; // already recorded (e.g. client closed after the terminal event)
      this.deps.log.warn(`OPENAI ingress error: ${(error as Error).message}`);
      if (error instanceof ToolTranslationError && !res.headersSent) {
        const bytes = sendJson(res, 400, openAiError(error.message));
        finish(400, bytes);
        return;
      }
      if (!res.headersSent) {
        const bytes = sendJson(res, 502, openAiError(`Anthropic-compatible upstream unreachable: ${(error as Error).message}`, "api_error"));
        finish(502, bytes);
      } else {
        res.destroy();
        finish(502, 0, { note: "response interrupted" });
      }
    }
  }

  private async forward(res: http.ServerResponse, left: AbortSignal, provider: AnthropicCompatibleProvider | AnthropicProvider, wire: Json, model: string, chat: boolean, stream: boolean, compaction: boolean, translation: ToolTranslation, served: Served, onTerminal?: (outcome: Outcome) => void): Promise<Outcome> {
    const native = provider.type === "anthropic";
    const gone: Outcome = { status: 499, bytes: 0, note: "client closed before dispatch" };
    if (left.aborted) return gone;
    const upstream = new URL(native ? (this.deps.nativeUpstream ?? "https://api.anthropic.com") : provider.url);
    const protocol = upstream.protocol === "https:" ? "https:" : "http:";
    const body = Buffer.from(JSON.stringify(wire));
    let authentication: Record<string, string>;
    let poolCredential: Credential | undefined;
    if (native && provider.auth === "claude-code") {
      // Codex ingress deliberately uses one credential per request and does not fail over. The shared
      // projection preserves source precedence and keeps ClaudeRipple's added accounts as the fallback
      // that the old single OAuth file provided before multi-account storage.
      const credential = (await this.claudeAccounts.credentials())[0];
      if (left.aborted) return gone;
      if (!credential) return { status: 401, bytes: sendJson(res, 401, openAiError("Claude login unavailable — connect a Claude subscription", "authentication_error")), note: "Claude OAuth unavailable" };
      poolCredential = credential;
      authentication = credential.headers;
      if (credential.ownerId) {
        served.account = credential.ownerId;
        // Picked, not awaited: the row takes the login's email when it is written.
        const identity = this.deps.claudeIdentity;
        served.watch = credential.ownerId === "current" && identity ? new LoginEmailWatch(() => identity(credential.headers)) : undefined;
      }
    } else if (native) {
      try {
        authentication = nativeAnthropicHeaders(provider);
      } catch (error) {
        return { status: 401, bytes: sendJson(res, 401, openAiError((error as Error).message, "authentication_error")), note: "Anthropic API key unavailable" };
      }
    } else authentication = provider.headers ?? {};
    // The credential read above can take a while (the Keychain). A client that left meanwhile has already
    // had its close handled, and the close listener below would be installed after it fired: nothing
    // would stop this turn, so it does not start an upstream call.
    if (res.destroyed || res.socket?.destroyed) return { status: 499, bytes: 0, note: "client closed", ...(poolCredential?.ownerId ? { account: poolCredential.ownerId } : {}) };
    const headers: Record<string, string> = { "content-type": "application/json", accept: stream ? "text/event-stream" : "application/json", "content-length": String(body.length), ...authentication };
    const lib = protocol === "https:" ? https : http;
    if (left.aborted) return gone;
    const response = await new Promise<http.IncomingMessage>((resolveP, reject) => {
      // `signal` destroys the request (and the response body) when the client leaves at any point after dispatch.
      const request = lib.request({ protocol, hostname: upstream.hostname, port: Number(upstream.port) || (protocol === "https:" ? 443 : 80), method: "POST", path: `${upstream.pathname.replace(/\/+$/, "")}/v1/messages`, headers, agent: this.agentFor(upstream.origin, protocol), signal: left, ...(protocol === "https:" ? { servername: upstream.hostname } : {}) }, resolveP);
      request.once("error", reject);
      request.end(body);
    });
    // An answer on the pool's credential is what keeps a login used only by the ingress current;
    // a 401 on it drops the observed copy (issue #123, 2026-11-05).
    if (poolCredential) this.claudeAccounts.noteAnswer(poolCredential.id, response.statusCode ?? 0);
    if ((response.statusCode ?? 0) < 200 || (response.statusCode ?? 0) >= 300) {
      const text = await new Promise<string>((resolveP) => {
        let output = "";
        response.on("data", (chunk: Buffer) => { output = (output + chunk.toString("utf8")).slice(0, 1024); });
        response.on("end", () => resolveP(output));
        response.on("error", () => resolveP(output));
      });
      const safeText = redactErrorText(text, credentialHeaderValues(Object.entries(headers)));
      this.deps.log.warn(`OPENAI ingress upstream ${response.statusCode ?? 0} (${model}): ${safeText.slice(0, 400)}`);
      const mapped = httpStatusError(response.statusCode ?? 502, safeText);
      return { status: mapped.status, bytes: sendJson(res, mapped.status, mapped.error), ...(poolCredential?.ownerId ? { account: poolCredential.ownerId } : {}), note: `upstream ${response.statusCode ?? 0}` };
    }
    const mapper = new ResponsesEventMapper(model, translation, compaction, (text) => redactErrorText(text, credentialHeaderValues(Object.entries(headers))));
    const account = poolCredential?.ownerId ? { account: poolCredential.ownerId } : {};
    let bytes = 0;
    // Each event is formatted once; a write the socket could not take at once pauses the upstream
    // body until it drains, so a slow client holds the upstream back instead of buffering it here.
    const send = (text: string): void => {
      bytes += Buffer.byteLength(text);
      if (!res.write(text) && !response.isPaused()) {
        response.pause();
        res.once("drain", () => response.resume());
      }
    };
    const write = (events: Json[]): void => {
      if (chat) for (const chunk of responsesEventsToChatChunks(events, mapper)) send(formatDataSse(chunk));
      else for (const event of events) send(formatSse(event));
    };
    const openStream = (): void => {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      if (!chat) write(mapper.start());
    };
    /** An upstream failure, stated rather than ended as an empty success: the client gets the error and the row the status. */
    const failed = (): Outcome => {
      const failure = mapper.failure!;
      const message = failure.message; // already redacted by the mapper, so the stream, the JSON error and the log agree
      const status = upstreamErrorStatus(failure.type);
      this.deps.log.warn(`OPENAI ingress upstream error (${model}): ${failure.type}: ${message.slice(0, 400)}`);
      const note = `upstream error ${failure.type}`;
      if (res.headersSent) {
        // The stream is open: the encoder has already sent the error event/chunk; end it here.
        res.end();
        return { status, bytes, ...account, note };
      }
      return { status, bytes: sendJson(res, status, openAiError(message, status === 429 ? "rate_limit_error" : status === 401 ? "authentication_error" : status === 400 ? "invalid_request_error" : "api_error")), ...account, note };
    };
    if (/^text\/event-stream\b/i.test(contentType(new Headers(response.headers as Record<string, string>)) ?? "")) {
      if (stream) openStream();
      const parser = new SseParser();
      const decoder = new TextDecoder();
      await new Promise<void>((resolveP, reject) => {
        response.on("data", (chunk: Buffer) => {
          try {
            for (const event of parser.feed(decoder.decode(chunk, { stream: true }))) {
              const mapped = mapper.feed(event);
              if (stream) write(mapped);
              if (mapper.failure) {
                response.destroy();
                resolveP();
                return;
              }
              if (stream && mapped.some((e) => e.type === "response.completed" || e.type === "response.incomplete")) {
                if (chat) send("data: [DONE]\n\n");
                onTerminal?.({ status: 200, bytes, ...account, usage: usage(mapper), stopReason: stopReasonOf(mapper) });
              }
            }
          } catch (error) {
            response.destroy();
            reject(error);
          }
        });
        response.on("end", resolveP);
        response.on("error", reject);
      });
      if (mapper.failure) return failed();
    } else {
      const raw = await new Promise<Buffer>((resolveP, reject) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => resolveP(Buffer.concat(chunks)));
        response.on("error", reject);
      });
      const parsed = JSON.parse(raw.toString("utf8")) as Json;
      // Nothing has been written yet, so an error envelope can still be answered as an error.
      const events = anthropicJsonEvents(parsed).flatMap((event) => mapper.feed(event));
      if (mapper.failure) return failed();
      if (stream) {
        openStream();
        write(events);
      }
    }
    const tail = mapper.finish();
    if (stream) {
      write(tail);
      if (chat && tail.length) send("data: [DONE]\n\n");
      res.end();
    } else {
      const result = chat ? responsesToChatCompletion(mapper) : mapper.response("completed");
      bytes = sendJson(res, 200, result);
    }
    return { status: 200, bytes, ...account, usage: usage(mapper), stopReason: stopReasonOf(mapper) };
  }
}
