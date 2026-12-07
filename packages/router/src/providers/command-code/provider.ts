// Official Command Code Provider API transport (`https://api.commandcode.ai/provider/v1/...`),
// authenticated exclusively with a Studio API key (`cfg.apiKey` or `COMMAND_CODE_API_KEY`).
// Never reads `~/.commandcode/auth.json`.

import type http from "node:http";
import type { CommandCodeProvider, OpenAiCompatibleProvider, ProviderModel } from "../../config.ts";
import { clampEffort, sanitizeForCompatible } from "../../compat.ts";
import { exhaustionHeaders, modelDeprecation, providerExhaustion, type ProviderExhaustion } from "../../health.ts";
import { applyIdentityToAnthropicBody, promptAdditions } from "../../identity.ts";
import type { Logger } from "../../log.ts";
import { retryAfterMs } from "../../pool.ts";
import { effortOf, type RequestKind } from "../../routing.ts";
import { dropForeignThinking } from "../../thinking.ts";
import { estimateTokens, type AnthropicRequest } from "../chatgpt/translate.ts";
import { mapHttpError, OpenAiCompatibleAdapter, type OpenAiOutcome } from "../openai/index.ts";
import { fetchWithRetry } from "../retry.ts";
import { COMMAND_CODE_API, readCommandCodeCatalog } from "./catalog.ts";
import { commandCodeEffort } from "./api.ts";
import { failureStatus, normalizeStopSequences, redactorFor, resolveProviderKey, StopSequenceFilter, validateCommandCodeKey, zeroDataRetention } from "./shared.ts";

const PROBE_TIMEOUT_MS = 8_000;
const ANTHROPIC_VERSION = "2023-06-01";
const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const HEADER_PROBLEM_DETAIL = (problem: string) => `Command Code API key cannot be sent as an HTTP header (${problem}).`;

export type CommandCodeProbeDeps = {
  home?: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
};

export type CommandCodeProbeResult = {
  ok: boolean;
  auth: "ok" | "missing" | "bad-key" | "not-entitled" | "unreachable" | "unknown";
  errorCode?: string;
  models: ProviderModel[];
  error?: string;
};

function defaultProbeFetch(url: string, init: RequestInit): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
}

function normalizedBase(url?: string): string {
  return (url ?? COMMAND_CODE_API).replace(/\/+$/, "");
}

function wireFromEndpoints(id: string, endpoints: readonly string[]): "anthropic" | "chat" | "responses" {
  const hasMessages = endpoints.some((e) => e.endsWith("/messages"));
  const hasChat = endpoints.some((e) => e.endsWith("/chat/completions"));
  const hasResponses = endpoints.some((e) => e.endsWith("/responses"));
  if (hasMessages && (!hasChat && !hasResponses || /^claude-/i.test(id))) return "anthropic";
  if (hasResponses && !hasChat) return "responses";
  return "chat";
}

function safeBetaHeader(raw: string | string[] | undefined): string | undefined {
  const joined = Array.isArray(raw) ? raw.join(",") : raw;
  if (!joined) return undefined;
  const kept = joined.split(",").map((s) => s.trim()).filter((s) => s && !/^oauth-/i.test(s));
  return kept.length ? kept.join(",") : undefined;
}

function writeJson(res: http.ServerResponse, status: number, body: string, extraHeaders: Record<string, string> = {}): number {
  const bytes = Buffer.byteLength(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": String(bytes), ...extraHeaders }).end(body);
  return bytes;
}

/**
 * Fetches `/provider/v1/models` and enriches models with endpoint routing (`wire`) and reasoning
 * ladders (`effortLevels`) from the optional local Command Code CLI catalog when present.
 */
export async function discoverProviderModels(
  baseUrl?: string,
  apiKey?: string,
  deps: CommandCodeProbeDeps = {},
): Promise<{ models: ProviderModel[]; authStatus?: number; detail?: string; fetchError?: string }> {
  const base = normalizedBase(baseUrl);
  const fetcher = deps.fetch ?? defaultProbeFetch;
  const validKey = apiKey && !validateCommandCodeKey(apiKey) ? apiKey : undefined;
  const redact = redactorFor(validKey ? [validKey] : []);
  const headers: Record<string, string> = {
    accept: "application/json",
    ...(validKey ? { authorization: `Bearer ${validKey}` } : {}),
  };

  let response: Response;
  try {
    response = await fetcher(`${base}/provider/v1/models`, { headers });
  } catch (error) {
    return { models: [], fetchError: redact(error instanceof Error ? error.message : String(error)) };
  }
  if (response.status === 401 || response.status === 403) {
    const detail = redact(await response.text().catch(() => ""));
    return { models: [], authStatus: response.status, detail };
  }
  if (!response.ok) {
    return { models: [], fetchError: `models endpoint returned ${response.status}` };
  }

  const payload = await response.json().catch(() => null) as { data?: unknown } | null;
  const rows = Array.isArray(payload?.data) ? payload.data : [];
  const { efforts, names } = await readCommandCodeCatalog(deps.home);

  const models: ProviderModel[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const item = row as {
      id?: unknown;
      name?: unknown;
      context_length?: unknown;
      supported_endpoints?: unknown;
      supported_parameters?: unknown;
    };
    if (typeof item.id !== "string" || !item.id.trim()) continue;
    const id = item.id.trim();
    const endpoints = Array.isArray(item.supported_endpoints)
      ? item.supported_endpoints.filter((e): e is string => typeof e === "string")
      : [];
    const params = Array.isArray(item.supported_parameters)
      ? item.supported_parameters.filter((p): p is string => typeof p === "string")
      : undefined;
    const wire = endpoints.length ? wireFromEndpoints(id, endpoints) : (/^claude-/i.test(id) ? "anthropic" : "chat");
    const catName = names.get(id.toLowerCase());
    const catEfforts = efforts.get(id.toLowerCase());
    const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : catName;
    const contextWindow = typeof item.context_length === "number" && Number.isFinite(item.context_length) && item.context_length > 0
      ? Math.floor(item.context_length)
      : undefined;
    const effortLevels = catEfforts
      ? [...catEfforts]
      : wire === "anthropic" && /^claude-/i.test(id)
        ? [...CLAUDE_EFFORTS]
        : params
          ? (params.includes("reasoning_effort") ? ["low", "medium", "high"] : [])
          : undefined;
    models.push({
      id,
      ...(name ? { name } : {}),
      wire,
      ...(effortLevels !== undefined ? { effortLevels } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    });
  }
  return { models };
}

/** Tests Command Code Provider API reachability, model discovery, and Studio API key entitlement. */
export async function probeCommandCodeProvider(
  opts: { url?: string; apiKey?: string; probeModel?: string; home?: string },
  deps: CommandCodeProbeDeps = {},
): Promise<CommandCodeProbeResult> {
  const base = normalizedBase(opts.url);
  const fetcher = deps.fetch ?? defaultProbeFetch;
  const key = resolveProviderKey(opts.apiKey !== undefined ? { apiKey: opts.apiKey } : {});
  const keyProblem = key ? validateCommandCodeKey(key) : null;
  if (key && keyProblem) {
    return {
      ok: false,
      auth: "bad-key",
      errorCode: "invalid_api_key",
      models: [],
      error: HEADER_PROBLEM_DETAIL(keyProblem),
    };
  }

  const discovered = await discoverProviderModels(base, key, deps);
  if (discovered.authStatus === 401 || discovered.authStatus === 403) {
    return {
      ok: false,
      auth: "bad-key",
      errorCode: "invalid_api_key",
      models: [],
      error: `models endpoint returned ${discovered.authStatus}${discovered.detail ? `: ${discovered.detail.slice(0, 200)}` : ""}`,
    };
  }
  const models = discovered.models;
  if (!key) {
    return {
      ok: false,
      auth: "missing",
      errorCode: "missing_api_key",
      models,
      error: "Command Code Studio API key is required (or set COMMAND_CODE_API_KEY).",
    };
  }

  const redact = redactorFor([key]);
  const chosen = opts.probeModel ? models.find((m) => m.id === opts.probeModel) : undefined;
  const target = chosen ?? models.find((m) => (m.wire ?? "chat") === "chat") ?? models[0];
  const probeModel = target?.id ?? opts.probeModel ?? "gpt-5.4";
  const wire = target?.wire ?? (/^claude-/i.test(probeModel) ? "anthropic" : "chat");
  const endpointUrl = wire === "anthropic"
    ? `${base}/provider/v1/messages`
    : wire === "responses"
      ? `${base}/provider/v1/responses`
      : `${base}/provider/v1/chat/completions`;
  const checkBody = wire === "anthropic"
    ? { model: probeModel, max_tokens: 16, stream: true, messages: [{ role: "user", content: "hi" }] }
    : wire === "responses"
      ? { model: probeModel, max_output_tokens: 16, stream: true, store: false, input: "hi" }
      : { model: probeModel, max_tokens: 16, stream: true, messages: [{ role: "user", content: "hi" }] };

  try {
    const response = await fetcher(endpointUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key}`,
        ...(wire === "anthropic" ? { "anthropic-version": ANTHROPIC_VERSION } : {}),
      },
      body: JSON.stringify(checkBody),
    });
    if (response.status === 401) {
      const detail = redact(await response.text().catch(() => "")).slice(0, 200);
      return { ok: false, auth: "bad-key", errorCode: "invalid_api_key", models, error: `HTTP 401${detail ? `: ${detail}` : ""}` };
    }
    if (response.status === 403) {
      const raw = await response.text().catch(() => "");
      const detail = redact(raw).slice(0, 200);
      const planBlocked = /upgrade_required|plan|subscription|tier|pro\b|max\b|goat\b|entitle|not[_ -]?allowed/i.test(raw);
      return {
        ok: false,
        auth: planBlocked ? "not-entitled" : "bad-key",
        errorCode: planBlocked ? "provider_api_plan_required" : "invalid_api_key",
        models,
        error: `HTTP 403${detail ? `: ${detail}` : ""}`,
      };
    }
    if (response.ok) {
      await response.body?.cancel().catch(() => {});
      return { ok: true, auth: "ok", models, ...(discovered.fetchError ? { error: discovered.fetchError } : {}) };
    }
    const detail = redact(await response.text().catch(() => "")).slice(0, 200);
    if ((response.status === 400 || response.status === 404) && /model.{0,80}(not.?found|invalid|unsupported|does not exist)|unknown.{0,20}model/i.test(detail)) {
      return { ok: true, auth: "ok", models, ...(discovered.fetchError ? { error: discovered.fetchError } : {}) };
    }
    if (response.status === 402 || /insufficient|balance|credit|quota|billing/i.test(detail)) {
      return { ok: true, auth: "ok", errorCode: "no_credits", models, error: `no-credits: ${response.status} ${detail}` };
    }
    return {
      ok: false,
      auth: response.status >= 500 ? "unreachable" : "unknown",
      errorCode: response.status >= 500 ? "unreachable" : "probe_failed",
      models,
      error: `HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
    };
  } catch (error) {
    const message = redact(error instanceof Error ? error.message : String(error));
    return {
      ok: false,
      auth: "unreachable",
      errorCode: "unreachable",
      models,
      error: discovered.fetchError ? `${discovered.fetchError}; ${message}` : message,
    };
  }
}

type MessagesUsage = {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
};

async function handleAnthropicProvider(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  json: AnthropicRequest,
  model: string,
  provider: string,
  cfg: CommandCodeProvider,
  key: string,
  zdr: boolean,
  log: Logger,
  kind: RequestKind,
): Promise<OpenAiOutcome & { upstreamCalled?: false }> {
  const base = normalizedBase(cfg.url);
  const redact = redactorFor([key]);
  const modelEntry = cfg.models?.find((m) => m.id === model);
  const effortLevels = modelEntry?.effortLevels ?? (/^claude-/i.test(model) ? CLAUDE_EFFORTS : []);
  const requestedEffort = effortOf(json as unknown as Record<string, unknown>);
  const clampedEffort = requestedEffort && effortLevels.length ? clampEffort(requestedEffort, effortLevels) : undefined;

  const copy = structuredClone(json) as unknown as Record<string, unknown>;
  dropForeignThinking(copy);
  const sanitized = sanitizeForCompatible(copy, {
    effortLevels,
    thinking: "adaptive",
    betas: true,
    cacheControl: true,
    serverTools: false,
  });
  if (sanitized.changes.length) {
    log.info(`command-code ${provider}: sanitized ${model} (${sanitized.changes.join(", ")})`);
  }
  const outgoing = sanitized.json;
  outgoing.model = model;
  applyIdentityToAnthropicBody(outgoing, {
    model,
    effort: clampedEffort,
    ...promptAdditions(kind, cfg),
  });
  const wantStream = outgoing.stream === true;

  const beta = safeBetaHeader(req.headers["anthropic-beta"]);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "anthropic-version": ANTHROPIC_VERSION,
    authorization: `Bearer ${key}`,
    ...(beta ? { "anthropic-beta": beta } : {}),
    ...(zdr ? { "x-cmd-zdr": "1" } : {}),
  };

  const controller = new AbortController();
  let clientClosed = false;
  const onClose = (): void => {
    clientClosed = true;
    controller.abort();
  };
  res.once("close", onClose);

  let bytes = 0;
  let sawStop = false;
  let streamFailure: { type: string; message: string; exhaustion?: ProviderExhaustion } | undefined;
  let messageId: string | undefined;
  let stopReason: string | undefined;
  const usage: MessagesUsage = { input: 0, cached: 0, cacheWrite: 0, output: 0 };

  try {
    let upstream: Response;
    try {
      upstream = await fetchWithRetry(
        `${base}/provider/v1/messages`,
        { method: "POST", headers, body: JSON.stringify(outgoing), signal: controller.signal },
        { log: (line) => log.info(`command-code ${provider}: ${redact(line)}`) },
      );
    } catch (error) {
      if (clientClosed || res.destroyed) return { status: 0, bytes: 0, note: "client closed", upstreamCalled: false };
      const message = `Command Code could not be reached: ${redact((error as Error).message)}`;
      return {
        status: 502,
        bytes: writeJson(res, 502, JSON.stringify({ type: "error", error: { type: "api_error", message } })),
        note: "connect failed",
        upstreamCalled: false,
      };
    }

    if (!upstream.ok) {
      const text = await upstream.text().catch(() => "");
      const retryMs = retryAfterMs(Object.fromEntries(upstream.headers));
      const out = mapHttpError(upstream.status, text, "Command Code", "check your Command Code Studio API key", redact);
      if (clientClosed || res.destroyed) return { status: 0, bytes: 0, note: "client closed" };
      const exhaustion = providerExhaustion(upstream.status, text, retryMs);
      const modelUnavailable = modelDeprecation(upstream.status, text);
      const outBytes = writeJson(res, out.status, out.body, exhaustion ? exhaustionHeaders(exhaustion) : {});
      return {
        upstreamStatus: upstream.status,
        retryAfterMs: retryMs,
        errorBody: redact(text),
        status: out.status,
        bytes: outBytes,
        note: `upstream ${upstream.status}`,
        exhaustion,
        modelUnavailable,
      };
    }

    if (!wantStream) {
      const text = await upstream.text();
      if (clientClosed || res.destroyed) return { status: 0, bytes: 0, note: "client closed" };
      let parsed: Record<string, unknown> | null = null;
      try { parsed = JSON.parse(text) as Record<string, unknown>; } catch { /* handled below */ }
      if (!parsed || parsed.type === "error" || (typeof parsed.type !== "string" && !Array.isArray(parsed.content))) {
        const msg = parsed?.error && typeof parsed.error === "object" && typeof (parsed.error as { message?: unknown }).message === "string"
          ? redact((parsed.error as { message: string }).message)
          : "Command Code returned an invalid response body.";
        const outBytes = writeJson(res, 502, JSON.stringify({ type: "error", error: { type: "api_error", message: msg } }));
        return { status: 502, bytes: outBytes, note: msg };
      }
      const u = parsed.usage as Record<string, unknown> | undefined;
      if (u) {
        if (typeof u.input_tokens === "number") usage.input = u.input_tokens;
        if (typeof u.cache_read_input_tokens === "number") usage.cached = u.cache_read_input_tokens;
        if (typeof u.cache_creation_input_tokens === "number") usage.cacheWrite = u.cache_creation_input_tokens;
        if (typeof u.output_tokens === "number") usage.output = u.output_tokens;
      }
      if (typeof parsed.id === "string") messageId = parsed.id;
      if (typeof parsed.stop_reason === "string") stopReason = parsed.stop_reason;
      const outBytes = writeJson(res, 200, text);
      return {
        status: 200,
        bytes: outBytes,
        ...(messageId ? { messageId } : {}),
        ...(stopReason ? { stopReason } : {}),
        usage: {
          input: usage.input,
          cached: usage.cached,
          ...(usage.cacheWrite > 0 ? { cacheWrite: usage.cacheWrite } : {}),
          output: usage.output,
        },
      };
    }

    if (!upstream.body) throw new Error("Command Code returned an empty stream.");
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });

    const decoder = new TextDecoder();
    let buf = "";
    const inspectAndForward = (rawFrame: string): void => {
      if (!rawFrame.trim() || res.destroyed) return;
      const dataText = rawFrame
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).replace(/^ /, ""))
        .join("\n");
      let ev: Record<string, unknown> | null = null;
      if (dataText && dataText !== "[DONE]") {
        try { ev = JSON.parse(dataText) as Record<string, unknown>; } catch { /* pass frame verbatim */ }
      }
      if (ev) {
        if (ev.type === "message_start" && ev.message && typeof ev.message === "object") {
          const msg = ev.message as { id?: unknown; usage?: Record<string, unknown> };
          if (typeof msg.id === "string") messageId = msg.id;
          if (msg.usage) {
            if (typeof msg.usage.input_tokens === "number") usage.input = msg.usage.input_tokens;
            if (typeof msg.usage.cache_read_input_tokens === "number") usage.cached = msg.usage.cache_read_input_tokens;
            if (typeof msg.usage.cache_creation_input_tokens === "number") usage.cacheWrite = msg.usage.cache_creation_input_tokens;
            if (typeof msg.usage.output_tokens === "number") usage.output = msg.usage.output_tokens;
          }
        } else if (ev.type === "message_delta") {
          const delta = ev.delta as { stop_reason?: unknown } | undefined;
          if (typeof delta?.stop_reason === "string") stopReason = delta.stop_reason;
          const u = ev.usage as Record<string, unknown> | undefined;
          if (u) {
            if (typeof u.output_tokens === "number") usage.output = u.output_tokens;
            if (typeof u.input_tokens === "number") usage.input = u.input_tokens;
            if (typeof u.cache_read_input_tokens === "number") usage.cached = u.cache_read_input_tokens;
            if (typeof u.cache_creation_input_tokens === "number") usage.cacheWrite = u.cache_creation_input_tokens;
          }
        } else if (ev.type === "message_stop") {
          sawStop = true;
        } else if (ev.type === "error") {
          const errObj = ev.error && typeof ev.error === "object" ? ev.error as { type?: unknown; message?: unknown } : undefined;
          const errType = typeof errObj?.type === "string" ? errObj.type : "api_error";
          const errMsg = redact(typeof errObj?.message === "string" ? errObj.message : "Command Code stream error");
          const exhaustion = errType === "rate_limit_error" ? providerExhaustion(429, errMsg) : undefined;
          streamFailure = {
            type: errType,
            message: errMsg,
            ...(exhaustion ? { exhaustion } : {}),
          };
          const cleanFrame = `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: errType, message: errMsg } })}\n\n`;
          res.write(cleanFrame);
          bytes += Buffer.byteLength(cleanFrame);
          return;
        }
      }
      const outFrame = `${rawFrame}\n\n`;
      res.write(outFrame);
      bytes += Buffer.byteLength(outFrame);
    };

    for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
      buf += decoder.decode(chunk, { stream: true });
      let match: RegExpExecArray | null;
      while ((match = /\r?\n\r?\n/.exec(buf)) !== null) {
        const frame = buf.slice(0, match.index);
        buf = buf.slice(match.index + match[0].length);
        inspectAndForward(frame);
        if (sawStop || streamFailure) break;
      }
      if (sawStop || streamFailure) break;
    }
    buf += decoder.decode();
    if (!sawStop && !streamFailure && buf.trim()) inspectAndForward(buf);

    if (clientClosed || res.destroyed) return { status: 0, bytes: 0, note: "client closed" };
    if (!sawStop && !streamFailure) {
      const msg = "Command Code stream ended before the answer finished.";
      streamFailure = { type: "overloaded_error", message: msg };
      const errFrame = `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message: msg } })}\n\n`;
      res.write(errFrame);
      bytes += Buffer.byteLength(errFrame);
    }
    if (!res.writableEnded) res.end();

    const usageOut = {
      input: usage.input,
      cached: usage.cached,
      ...(usage.cacheWrite > 0 ? { cacheWrite: usage.cacheWrite } : {}),
      output: usage.output,
    };
    if (streamFailure) {
      return {
        status: failureStatus(streamFailure),
        ...(streamFailure.exhaustion ? { exhaustion: streamFailure.exhaustion } : {}),
        bytes,
        note: streamFailure.message,
        usage: usageOut,
      };
    }
    return {
      status: 200,
      bytes,
      ...(messageId ? { messageId } : {}),
      ...(stopReason ? { stopReason } : {}),
      usage: usageOut,
    };
  } catch (error) {
    if (clientClosed || res.destroyed) return { status: 0, bytes: 0, note: "client closed" };
    const usageOut = {
      input: usage.input,
      cached: usage.cached,
      ...(usage.cacheWrite > 0 ? { cacheWrite: usage.cacheWrite } : {}),
      output: usage.output,
    };
    if (sawStop && !streamFailure) {
      if (!res.writableEnded) res.end();
      return {
        status: 200,
        bytes,
        ...(messageId ? { messageId } : {}),
        ...(stopReason ? { stopReason } : {}),
        usage: usageOut,
      };
    }
    const note = redact((error as Error).message || "Command Code request failed.");
    if (res.headersSent) {
      const errFrame = `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message: note } })}\n\n`;
      if (!res.destroyed) res.write(errFrame);
      bytes += Buffer.byteLength(errFrame);
      if (!res.writableEnded) res.end();
      return { status: 529, bytes, note, usage: usageOut };
    }
    bytes = writeJson(res, 502, JSON.stringify({ type: "error", error: { type: "api_error", message: note } }));
    return { status: 502, bytes, note, usage: usageOut };
  } finally {
    res.off("close", onClose);
  }
}

/** Handles one Messages request via the documented Command Code Provider API (`/provider/v1/...`). */
export async function handleCommandCodeProvider(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  json: AnthropicRequest,
  model: string,
  provider: string,
  cfg: CommandCodeProvider,
  log: Logger,
  kind: RequestKind,
  deps: CommandCodeProbeDeps = {},
): Promise<OpenAiOutcome & { upstreamCalled?: false }> {
  if (pathname.startsWith("/v1/messages/count_tokens")) {
    return { status: 200, bytes: writeJson(res, 200, JSON.stringify({ input_tokens: estimateTokens(json) })), note: "estimated", upstreamCalled: false };
  }
  if (res.destroyed) return { status: 0, bytes: 0, note: "client closed", upstreamCalled: false };

  const key = resolveProviderKey(cfg);
  if (!key) {
    const message = "Command Code Studio API key is not configured. Add an API key in provider settings or set COMMAND_CODE_API_KEY.";
    return {
      status: 401,
      bytes: writeJson(res, 401, JSON.stringify({ type: "error", error: { type: "authentication_error", message } })),
      note: "no Command Code Studio key",
      upstreamCalled: false,
    };
  }
  const keyProblem = validateCommandCodeKey(key);
  if (keyProblem) {
    const message = HEADER_PROBLEM_DETAIL(keyProblem);
    return {
      status: 401,
      bytes: writeJson(res, 401, JSON.stringify({ type: "error", error: { type: "authentication_error", message } })),
      note: "invalid Command Code Studio key",
      upstreamCalled: false,
    };
  }

  const zdr = await zeroDataRetention(deps.home);
  const modelEntry = cfg.models?.find((m) => m.id === model);
  const wire = modelEntry?.wire ?? (/^claude-/i.test(model) ? "anthropic" : "chat");

  if (wire === "anthropic") {
    return await handleAnthropicProvider(req, res, json, model, provider, cfg, key, zdr, log, kind);
  }

  const base = normalizedBase(cfg.url);
  const adapted: OpenAiCompatibleProvider = {
    type: "openai-compatible",
    url: `${base}/provider/v1`,
    wire: wire === "responses" ? "responses" : "chat",
    ...(cfg.identity !== undefined ? { identity: cfg.identity } : {}),
    ...(cfg.instructionsAppend !== undefined ? { instructionsAppend: cfg.instructionsAppend } : {}),
    ...(cfg.models ? { models: cfg.models } : {}),
    caps: modelEntry?.effortLevels?.length
      ? { reasoning: "effort", effortLevels: modelEntry.effortLevels }
      : { reasoning: "none", effortLevels: [] },
  };
  const routeEffort = commandCodeEffort(effortOf(json as unknown as Record<string, unknown>), cfg, model);
  const headers: Record<string, string> = {
    authorization: `Bearer ${key}`,
    ...(zdr ? { "x-cmd-zdr": "1" } : {}),
  };
  const adapter = new OpenAiCompatibleAdapter(provider, adapted, log, {
    label: "Command Code",
    logTag: "command-code",
    authHint: "set a Command Code Studio API key (COMMAND_CODE_API_KEY) in provider settings",
    // A Responses-only model never sees `stop_sequences`; Claude Code's classifier stops on `</block>`.
    responsesStopFilter: (request) => {
      const stops = normalizeStopSequences(request.stop_sequences);
      return stops.length ? new StopSequenceFilter(stops) : undefined;
    },
  });
  return await adapter.handle(req, res, pathname, json, model, routeEffort, { headers }, { kind });
}
