// The proxy itself.
//
//   client ──CONNECT host:port──▶ net server
//       host == upstream  → TLS terminated here (leaf cert), requests handled by an http.Server
//       anything else     → blind tunnel
//
//   per request on the terminated connection:
//       model resolves to a provider → body rewritten, sent to provider (http/https)
//       otherwise                    → forwarded to https://<upstream> with headers preserved
//
// Reliability rules (see docs/ARCHITECTURE.md §5):
//   - every request is tracked from arrival to completion and logged exactly once
//   - client abort destroys the upstream request; upstream errors answer 502 if possible
//   - connect-level upstream failures feed UpstreamHealth

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import zlib from "node:zlib";
import type { Duplex } from "node:stream";
import type { Config, ProviderModel, WebSearchBackend } from "./config.ts";
import type { Logger } from "./log.ts";
import { exhaustionHeaders, ModelHealth, modelDeprecation, ProviderHealth, providerExhaustion, UpstreamHealth } from "./health.ts";
import type { HoldGate } from "./hold.ts";
import { BOOTSTRAP_PATH, injectBootstrap } from "./bootstrap.ts";
import { readWorkerLadder, type WorkerLadderRoute } from "../../mod/hooks/ladder.ts";
import { routingSettings } from "../../mod/hooks/modes.ts";
import { candidateKey, isAllowed } from "../../mod/hooks/settings.ts";
import { readCompactModel, readModRoutingSettings } from "./mod-settings.ts";
import { CompactPicks, THREAD_UNSUPPORTED, continuesTranslatedTurn, decide, effortOf, isSmallFastSideRequest, requestKind, resolve, rewriteBody, stripThreadFields, threadDecision, type RequestKind, type Resolved } from "./routing.ts";
import { defaultAgentDir, imageLine, withAgentAliases } from "./agents.ts";
import { DRAIN_FLUSH_MS, flushWithin } from "./append-writer.ts";
import { fingerprint } from "./fingerprint.ts";
import { forwardCompatibleHeader, resolveCompatibleCaps, sanitizeForCompatible } from "./compat.ts";
import { requestedSafeguards, resultsOf, reviewToolUses, SafeguardError, stampResponse } from "./safeguards.ts";
import { applyIdentityToAnthropicBody, promptAdditions } from "./identity.ts";
import { anthropicServerToolBackend, webPluginBackend, webSearchBlocks, webSearchErrorBlocks, webSearchMessage, webSearchQuery, webSearchSse, type WebSearchQuery } from "./websearch.ts";
import { classify, CredentialPool, pinnedCredential, retryAfterMs, ThreadAffinity, type Credential } from "./pool.ts";
import { PRESETS, presetUserAgent, withDefaultUserAgent } from "./presets.ts";
import { ChatGptAdapter, type ChatGptAccountStatus, type ImageRequest, type ImageResult } from "./providers/chatgpt/index.ts";
import { OpenAiCompatibleAdapter } from "./providers/openai/index.ts";
import { GoogleAdapter, googleKeyRejected, type GoogleAccountStatus } from "./providers/google/index.ts";
import { expireAcpSessions, pruneAcpSessions, removeAcpSessions } from "./providers/google/acp-conversations.ts";
import type { QuotaGroup } from "./providers/google/usage.ts";
import { OpenCodeUsage, isOpenCodeGo, type OpenCodeWindow } from "./providers/opencode-usage.ts";
import { MiniMaxUsage, isMiniMaxPlan, type MiniMaxWindow } from "./providers/minimax-usage.ts";
import { handleCommandCode } from "./providers/command-code/index.ts";
import { commandCodeEffort } from "./providers/command-code/api.ts";
import { commandCodeHome } from "./providers/command-code/shared.ts";
import { CommandCodeUsage } from "./providers/command-code/usage.ts";
import type { UsageWindow } from "./providers/usage-cache.ts";
import { GrokAdapter } from "./providers/grok/index.ts";
import type { GrokWindow } from "./providers/grok/usage.ts";
import { AGENT_TIMINGS, AgentProgress, AgyPool, AntigravityAgentAdapter, isTitleRequest, sweepAttachments, WorkerBridge, workersFile, type AgentTimings, type AgyCall, type AgyOutcome } from "./providers/antigravity-cli/index.ts";
import { workerNoticeOf } from "./providers/antigravity-cli/transcript.ts";
import { callRecord } from "./providers/antigravity-cli/generations.ts";
import type { AgyTurnInfo } from "./restart-wait.ts";
import { BindingStore, bindingsFile, conversationKey as agyConversationKey } from "./providers/antigravity-cli/bindings.ts";
import { guardDir } from "./providers/antigravity-cli/guard.ts";
import { AgyUsage, type AgyUsageReading } from "./providers/antigravity-cli/usage.ts";
import { cardReplies, transcriptCwd, workingDirectory } from "./providers/antigravity-cli/transcript.ts";
import { conversationKey, estimateInputTokens, type AnthropicRequest } from "./providers/chatgpt/translate.ts";
import { adminPort, outboundProxy, providerFor, searchProviderFor, terminateHosts, webSearchBackend, webSearchNative } from "./config.ts";
import { agentOptions, dialedProxy, isLoopbackHost, proxiedAgent, proxyAuthorization, proxyKey, redactUrlCredentials, type UpstreamProxyEnv } from "./upstream-proxy.ts";
import type { CertStore } from "./certs.ts";
import { chatPickerModels, injectPickerModels, isBootstrapPath, targetModelWindow } from "./picker.ts";
import { effortLevelsForModel } from "./admin.ts";
import { CLAUDE_SMALL_MODEL, claudeLastResortProviders, effortLevels, isTargetProvider, runsServerTools } from "./targets.ts";
import { attachModPhotos, hintModPhotos, modPhotosFolder, modPhotosRoot, PhotoBlocklist, REQUEST_LIMIT } from "./photo-blocks.ts";
import { requestConversationKey, ResponseUsageTap, requestId, type ObservedResponse, type RequestLog, type RequestRecord, type RequestUsage } from "./requestlog.ts";
import { credentialHeaderValues, redactErrorText, redactHeaders } from "./redact.ts";
import type { ObservedClaudeCodeAuth } from "./providers/anthropic-observed.ts";
import { CLAUDE_CODE_IDENTITY, nativeAnthropicHeaders, type ClaudeCodeCredentialReaders } from "./providers/anthropic.ts";
import { ClaudeAccountAuthPool } from "./providers/anthropic-account-pool.ts";
import { ClaudeModelCatalog } from "./providers/anthropic-models.ts";
import { ClaudeUsage, claudeLimitResetMs, claudeModelFamily } from "./providers/anthropic-usage.ts";
import { ClaudeCurrentIdentity, LoginEmailWatch, PendingRowWrites } from "./providers/anthropic-identity.ts";
import { dropForeignThinking, ThinkingOrigins } from "./thinking.ts";

const MAX_BODY = 64 * 1024 * 1024;/** A pass-through request body at least this large (or of unknown length) is piped, not collected. */
const STREAM_BODY_MIN = 256 * 1024;

/** The request's estimated input tokens (undefined when it has no JSON body). Memoised by its owner, asked only when a fallback is judged. */
type RequestTokens = () => number | undefined;

/** The headers a client sent that identify its login, for the profile lookup that names it. */
function loginHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ["authorization", "anthropic-version", "anthropic-beta"]) {
    const value = headers[name];
    if (typeof value === "string") out[name] = value;
  }
  return out;
}
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "host", "content-length"]);
// The caller's own Anthropic credentials. A routed request authenticates as the provider, so these
// are dropped rather than forwarded: the provider header replaces only the one it happens to share
// a name with, and the other would otherwise travel to an endpoint that is not Anthropic.
const CLIENT_AUTH = new Set(["authorization", "x-api-key"]);
/** How much of an upstream error body is kept for the log. */
const ERROR_HEAD_MAX = 4096;
/** Methods safe to send twice (RFC 9110 §9.2.2), and so the only ones resent after a stale socket. */
const IDEMPOTENT = new Set(["GET", "HEAD", "OPTIONS"]);
/**
 * How long an attempt through the outbound proxy may take to have its tunnel: the connection to the
 * proxy and its answer to CONNECT. A proxy that takes the connection and never answers held a real
 * turn until the client gave up. Past this Node fails the attempt with ERR_PROXY_TUNNEL, a failure
 * of the proxy's that never counts toward the upstream's health (`dialedProxy`). After the tunnel
 * stands the same value is only Node's idle event on the request, which nothing here acts on, so a
 * long silence from the model is not cut.
 */
const PROXY_TUNNEL_TIMEOUT_MS = 20_000;

/**
 * What an adapter is keyed by: a fingerprint of the provider's settings. It used to be the settings'
 * whole JSON, built again for every request (a provider's model list is the bulk of it); the walk
 * behind this allocates nothing, and an adapter is still rebuilt exactly when the settings differ.
 */
function providerKey(cfg: object): string {
  return fingerprint(cfg);
}

/** How long Claude Code's title request waits for agy to name a session whose first turn is running. */
const AGY_TITLE_WAIT_MS = 3_000;
/**
 * How long the mod's newest permission-mode report counts (`Proxy.bypassReported`): the mod reports before
 * every agy request, and at least every 5 minutes on a model linked to agy (`modeReportDue`), so a newer
 * report replaces it well within this; one older came before a report that never arrived.
 */
const MODE_REPORT_MS = 6 * 60_000;

/** One text answer the router writes itself, streamed or buffered; the bytes written. */
function writeLocalAnswer(res: http.ServerResponse, model: unknown, text: string, stream: boolean, stopReason = "end_turn"): number {
  const id = `msg_${crypto.randomUUID().replace(/-/g, "")}`;
  const output = Math.max(1, Math.ceil(text.length / 4));
  const usage = { input_tokens: 1, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const message = { id, type: "message", role: "assistant", model, content: [{ type: "text", text }], stop_reason: stopReason, stop_sequence: null, usage };
  let out: string;
  if (stream) {
    const ev = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    out = ev("message_start", { type: "message_start", message: { ...message, content: [], stop_reason: null } })
      + ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })
      + ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })
      + ev("content_block_stop", { type: "content_block_stop", index: 0 })
      + ev("message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: output } })
      + ev("message_stop", { type: "message_stop" });
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" }).end(out);
  } else {
    out = JSON.stringify(message);
    res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(out)) }).end(out);
  }
  return Buffer.byteLength(out);
}

/** What a native answer went out as, so a `continue` of its thread can go out the same way. */
type ThreadEffort = {
  asked: string; provider: string; model: string;
  /** The effort on the wire, after the clamp. */
  effort: string | undefined;
  /** The client's own `output_config.effort`, before any rewrite. */
  clientEffort: string | undefined;
  /** A `[[ripple: …@effort]]` marker set it (or the thread it continues), so a delta cannot repeat it. */
  marked: boolean;
};

export type AbsoluteProxyRequest = { host: string; port: number; path: string; head: Buffer; tls: boolean };

/**
 * Claude Code's Remote Control registration uses HTTPS absolute-form proxy requests instead of
 * CONNECT (`POST https://api.anthropic.com/v1/environments/bridge HTTP/1.1`). Convert that legal
 * forward-proxy form to the origin form expected inside a TLS connection. Credentials and the
 * request body remain byte-for-byte client data; proxy-only headers never reach the destination.
 * Plain `http:` takes the same form and is relayed over TCP: Claude Code 2.1.288 sends its http
 * requests through HTTPS_PROXY too, loopback included (a mod reading the admin API got our 405).
 */
export function absoluteProxyRequest(header: Buffer): AbsoluteProxyRequest | null {
  const lines = header.toString("latin1").split("\r\n");
  const first = lines.shift() ?? "";
  const match = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+)\s+(\S+)\s+(HTTP\/1\.[01])$/.exec(first);
  if (!match) return null;
  let url: URL;
  try {
    url = new URL(match[2]!);
  } catch {
    return null;
  }
  const secure = url.protocol === "https:";
  if ((!secure && url.protocol !== "http:") || url.username || url.password || url.hash || !url.hostname) return null;
  const port = url.port ? Number(url.port) : secure ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  // URL.hostname keeps brackets around IPv6 literals; net/tls expect the bare address while the
  // HTTP Host field requires brackets. Keep those two representations separate.
  const host = url.hostname.startsWith("[") && url.hostname.endsWith("]") ? url.hostname.slice(1, -1) : url.hostname;
  const headers = lines.filter((line) =>
    !/^proxy-(?:authorization|connection)\s*:/i.test(line) &&
    !/^host\s*:/i.test(line) &&
    !/^connection\s*:/i.test(line),
  );
  const authority = url.port ? `${url.hostname}:${url.port}` : url.hostname;
  const path = `${url.pathname || "/"}${url.search}`;
  // One upstream connection serves one absolute-form request. Reusing it would send the next proxy-form
  // request target directly to the origin, so explicitly ask both peers to close after the response.
  const rewritten = [`${match[1]} ${path} ${match[3]}`, `Host: ${authority}`, "Connection: close", ...headers].join("\r\n") + "\r\n\r\n";
  return { host, port, path, head: Buffer.from(rewritten, "latin1"), tls: secure };
}

/**
 * The same header list with one credential swapped for another. Names carried by either credential
 * are removed first: an observed Claude session can have fingerprint headers that a stored login
 * does not, and leaving those behind would combine two distinct client identities on the retry.
 */
export function withCredential(
  headers: readonly string[],
  credential: Record<string, string>,
  previous: Record<string, string> = {},
): string[] {
  const replaced = new Set([...Object.keys(previous), ...Object.keys(credential)].map((k) => k.toLowerCase()));
  const out: string[] = [];
  for (let i = 0; i < headers.length; i += 2) {
    if (replaced.has(headers[i]!.toLowerCase())) continue;
    out.push(headers[i]!, headers[i + 1]!);
  }
  for (const [k, v] of Object.entries(credential)) out.push(k, v);
  return out;
}

/**
 * A Claude account's headers for one turn, with the client's beta flags kept. The account supplies
 * identity; the flags belong to the request, because they switch on body fields the client sent
 * (`cache_control.scope`, `context_management`, …) and the API refuses those fields without their
 * flag — `Extra inputs are not permitted` (issue #15). The account's own OAuth flags are added to
 * the client's, never used in their place. Only for native Claude accounts: a compatible vendor's
 * beta filtering happens elsewhere and must not be undone here.
 */
/**
 * A Messages request that brings its own Anthropic API key and is not Claude Code: a script or SDK
 * run from a session's shell, which inherits the session's HTTPS_PROXY. It goes out on its own key.
 * Routing it put it on the subscription accounts instead (2026-11-05: another project's haiku and
 * sonnet tests were answered 429 by the subscription, both accounts cooled for a minute, and the
 * mod fell back from named Claude workers). Claude Code keeps its own path even on an API key: it
 * says so in `x-app: cli` and its `claude-cli/` user agent, and a request carrying a login is never a
 * caller key.
 */
export function callerOwnsKey(headers: http.IncomingHttpHeaders): boolean {
  const key = headers["x-api-key"];
  if (typeof key !== "string" || !key.trim()) return false;
  // A login beside the key keeps the old path: a client with a real Bearer and a placeholder key is
  // common, and sending that pair out unchanged would fail on the placeholder.
  if (typeof headers.authorization === "string" && headers.authorization.trim()) return false;
  if (headers["x-app"] === "cli") return false;
  const agent = headers["user-agent"];
  return !(typeof agent === "string" && /^claude-cli\//i.test(agent));
}

export function withClientBetas(credential: Record<string, string>, clientBeta: string | string[] | undefined): Record<string, string> {
  if (clientBeta === undefined) return credential;
  const name = Object.keys(credential).find((key) => key.toLowerCase() === "anthropic-beta") ?? "anthropic-beta";
  const flags = (raw: string) => raw.split(",").map((flag) => flag.trim()).filter(Boolean);
  const merged = [...new Set([...flags(([] as string[]).concat(clientBeta).join(",")), ...flags(credential[name] ?? "")])];
  return { ...credential, [name]: merged.join(",") };
}

/**
 * The client's betas less the two that belong to a Claude Code sign-in and not to an API key; none
 * left is none sent. `oauth-*` names the sign-in. `claude-code-*` marks the turn as Claude Code's, and
 * a key paid from a subscription's monthly API credit answers it with `billing_error` 400, while the
 * same request without that one flag passes (user report 2026-11-10: Fable and Haiku alike; other
 * betas were fine). A key on ordinary API billing never needed it either.
 */
export function apiKeyBetas(clientBeta: string | string[] | undefined): string | undefined {
  if (clientBeta === undefined) return undefined;
  const kept = ([] as string[]).concat(clientBeta).join(",").split(",").map((flag) => flag.trim()).filter((flag) => flag && !/^(oauth|claude-code)-/.test(flag));
  return kept.length ? kept.join(",") : undefined;
}

/**
 * A body decoded for reading, as text. Bytes that cannot be decoded are read as they arrived.
 *
 * Text and not bytes, deliberately. What every caller wants from a compressed body is what it
 * says, and handing the bytes back is a one-way door: invalid UTF-8 sequences become U+FFFD and
 * never come back, while `content-encoding` still stands in the response — which is
 * `ERR_CONTENT_DECODING_FAILED` in the client (2026-09-22). Returning text leaves nothing here
 * that a later caller could mistake for something a client may be given.
 *
 * A body read to a cap stops mid-stream, and a strict decode of that throws (`Z_BUF_ERROR`,
 * measured Node 24), so these decode with a flush: it yields whatever completed, which is the head
 * of the message and the whole reason the body is read. An intact stream decodes identically.
 */
export function decodeBodyToText(body: Buffer, encoding: string | string[] | undefined): string {
  const enc = String(encoding ?? "").toLowerCase();
  const zstd = (zlib as unknown as { zstdDecompressSync?: (b: Buffer, o?: unknown) => Buffer }).zstdDecompressSync;
  const decode: ((b: Buffer) => Buffer) | undefined =
    enc === "gzip" || enc === "x-gzip" ? (b) => zlib.gunzipSync(b, { finishFlush: zlib.constants.Z_SYNC_FLUSH })
      : enc === "deflate" ? (b) => zlib.inflateSync(b, { finishFlush: zlib.constants.Z_SYNC_FLUSH })
        : enc === "br" ? (b) => zlib.brotliDecompressSync(b, { finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH })
          // Chromium 152 asks for zstd, so anything the app talks to may answer with it.
          : enc === "zstd" && typeof zstd === "function" ? (b) => zstd(b, { finishFlush: zlib.constants.ZSTD_e_flush })
            : undefined;
  if (!decode) return body.toString("utf8");
  try {
    const out = decode(body);
    // A truncated zstd frame yields nothing at all and does not throw doing it, unlike the others
    // (measured 2026-09-22). Describe that instead of returning an empty body, which would read as
    // a provider that refused without saying anything.
    if (out.length === 0 && body.length > 0) return `(${body.length}B of ${enc} that stops mid-stream and cannot be decoded)`;
    return out.toString("utf8");
  } catch {
    // Nothing decodable even with a flush; fall through to what is readable in the bytes.
    return body.toString("utf8");
  }
}

/**
 * A bounded, decoded upstream error excerpt with credentials completely masked. Providers may
 * echo the key they rejected, including an opaque vendor-specific key format.
 */
export function errorSnippet(head: Buffer, encoding: string | string[] | undefined, secrets: readonly string[] = [], contentType?: string | string[]): string {
  // An HTML error page is never an API answer: the provider URL points at a website (a bare
  // vendor domain) or a login wall. Say that instead of quoting markup (measured 2026-09-13 with
  // OpenRouter answering 200 HTML when the /api prefix was lost).
  if (/text\/html/i.test(String(contentType ?? ""))) return `HTML page (${head.length}B) — the provider URL points at a website or a login page, not an API`;
  const masked = redactErrorText(decodeBodyToText(head, encoding), secrets, 300);
  return masked || "(empty body)";
}

export type ProxyDeps = {
  config: () => Config;
  log: Logger;
  /** Leaf certificates per terminated host (api.anthropic.com always; claude.ai in picker mode). */
  certs: CertStore;
  health: UpstreamHealth;
  /** ClaudeRipple home (credentials for the chatgpt provider live here). */
  home: string;
  /** Bounded structured history for the local admin Logs page. */
  requests: RequestLog;
  /** Process-memory only; captures a real passthrough Claude Code OAuth header set. */
  observedClaudeCodeAuth?: ObservedClaudeCodeAuth;
  /** Test seam for Claude Code's keychain and credential-file readers. */
  claudeCodeCredentialReaders?: ClaudeCodeCredentialReaders;
  /** Test seam for the current login's profile lookup (`/api/oauth/profile`), which names its email. */
  claudeProfileFetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** Test seam for the durable key of the local Claude login (`ClaudeAccountAuthPool`), read from `~/.claude.json` by default. */
  claudeLoginKey?: () => string | undefined;
  /** Where agent definitions are read from. Defaults to `~/.claude/agents`; tests inject a tmp dir. */
  agentDir?: string;
  /** The home whose `.claude/projects` transcripts name a session's folder (`transcriptCwd`). Defaults to the user's; tests inject a tmp dir. */
  claudeHome?: string;
  /** TLS dialer for absolute-form proxy requests. Production uses node:tls; integration tests inject a local CA. */
  tlsConnect?: (options: tls.ConnectionOptions) => tls.TLSSocket;
  /** Native Anthropic upstream seams for integration tests; production always uses port 443 and the default agent. */
  upstreamAgent?: https.Agent;
  upstreamPort?: number;
  /** Test seam for PROXY_TUNNEL_TIMEOUT_MS. */
  proxyTunnelTimeoutMs?: number;
  /** While engaged (a network switch, tether.ts), new model calls wait here instead of starting. */
  hold?: HoldGate;
  /** The folder the remote host keeps phone photos for app sessions in (`<host dir>/mod-photos`); tests inject a tmp dir. */
  modPhotosRoot?: string;
  /** Test seam for the Antigravity agent's hold, ping, settle, watchdog and idle timings. */
  antigravityAgent?: Partial<AgentTimings>;
  /** Where agy keeps its conversation databases (each turn's model calls are read there); tests inject a tmp dir. */
  agyConversations?: string;
  /** Claude Code's config folder, where the person's skills are read from for the Antigravity agent (default `CLAUDE_CONFIG_DIR`, else `~/.claude`); tests inject a tmp dir. */
  claudeDir?: string;
};

export type Stats = {
  inFlight: number;
  /** Subset of inFlight that are model calls (/v1/messages). Long-poll worker streams are excluded. */
  messagesInFlight: number;
  started: number;
  completed: number;
  failed: number;
  /** Epoch ms of the last model call that started / finished here; the awake and tether logic read them. */
  lastMessageStartedAt?: number;
  lastMessageEndedAt?: number;
};

/** The longest one stage of the Auto mode review waits; past it the call is `unavailable`. */
const SAFEGUARD_TIMEOUT_MS = 20_000;

export class Proxy {
  readonly stats: Stats = { inFlight: 0, messagesInFlight: 0, started: 0, completed: 0, failed: 0 };
  private readonly inFlightSockets = new Set<Duplex>();
  /** Stamped response tails still being written (safeguards.ts): finished requests a drain must still wait for. */
  private stampsInFlight = 0;
  /** Set by drain(): new model calls are refused with a retryable 503 so the count can only fall. */
  private draining = false;
  /** Model calls waiting at the hold gate (not yet in `stats`): drain() waits for them too. */
  private held = 0;
  /** Rows still waiting for their login's email; drain() waits for them, so an exit cannot lose one. */
  readonly rows = new PendingRowWrites();
  /** Images being generated (`/api/image`): not on this server's sockets, but drain() waits for them. */
  private imagesInFlight = 0;
  private readonly server: net.Server;
  private readonly httpServer: http.Server;
  private upstreamAgentFor?: { key: string; agent: https.Agent };
  /** The agent for the upstream; rebuilt when the proxy settings it was made under change. */
  private get upstreamAgent(): https.Agent {
    const proxy = this.outboundProxy();
    const key = proxyKey(proxy);
    if (!this.upstreamAgentFor || this.upstreamAgentFor.key !== key) this.upstreamAgentFor = { key, agent: proxiedAgent(new https.Agent(agentOptions(proxy)), proxy) };
    return this.upstreamAgentFor.agent;
  }
  /** The proxy this router's own outbound connections go through now (see upstream-proxy.ts). */
  private outboundProxy(): UpstreamProxyEnv | undefined {
    return outboundProxy(this.deps.config());
  }
  private readonly providerAgents = new Map<string, http.Agent | https.Agent>();
  private readonly chatgptAdapters = new Map<string, { key: string; adapter: ChatGptAdapter }>();
  private readonly openaiAdapters = new Map<string, { key: string; adapter: OpenAiCompatibleAdapter }>();
  private readonly googleAdapters = new Map<string, { key: string; adapter: GoogleAdapter }>();
  private readonly grokAdapters = new Map<string, { key: string; adapter: GrokAdapter }>();
  private readonly agyAdapters = new Map<string, { key: string; adapter: AntigravityAgentAdapter }>();
  /** Per Antigravity agent provider: its live agy sessions and conversation locks, kept across adapter rebuilds. */
  private readonly agyPools = new Map<string, AgyPool>();
  /** Which agy session holds which conversation, for every Antigravity agent provider (one file). */
  private agyBindings: BindingStore | undefined;
  /** Claude Code session id → the working directory its main-session requests name (for its subagents' agy turns). */
  private readonly sessionDirs = new Map<string, string>();
  /**
   * Claude Code session id → the person's permission mode as the ClaudeRipple mod last reported it,
   * just before each Antigravity agent request (§4d-iii "Permission prompts"); memory only.
   */
  private readonly permissionModes = new Map<string, { mode: string; at: number }>();
  /** Claude Code session id → the turn the mod said its next Antigravity agent request belongs to (`AgentRequest.turnId`); memory only. */
  private readonly modTurns = new Map<string, { turnId: string; at: number }>();
  /** Claude Code session id → the mod's newest permission-mode report (`bypassReported`); memory only. */
  private readonly modeReports = new Map<string, { mode: string | undefined; turnId: string | undefined; at: number }>();
  private readonly claudeAccounts: ClaudeAccountAuthPool;
  /** Each Claude subscription account's usage, for the admin status (never a token). */
  readonly claudeUsage: ClaudeUsage;
  /** The Claude models the signed-in account can use, from Anthropic's own list. */
  readonly claudeModels: ClaudeModelCatalog;
  /** Who the current Claude login is (never a token), so admin can spot a stored copy of it. */
  readonly claudeIdentity: ClaudeCurrentIdentity;
  /** Each OpenCode Go provider's usage windows, for the status bar's limits row (never a key). */
  private readonly opencodeUsage: OpenCodeUsage;
  private readonly agyUsage: AgyUsage;
  /** Each MiniMax plan provider's usage windows, for the status bar's limits row (never a key). */
  private readonly minimaxUsage: MiniMaxUsage;
  /** Each Command Code provider's plan windows, for the status bar's limits row (never a key). */
  private readonly commandCodeUsage: CommandCodeUsage;
  private readonly deps: ProxyDeps;
  /**
   * Cooldowns, quarantines and conversation stickiness for provider credentials. In memory: a
   * cooldown that outlived a restart would make restarting worse, and a rejected credential earns
   * its quarantine again on the first request.
   */
  private readonly pool = new CredentialPool();
  /** Last configured implicit headers, not model-folded headers: changing wire must not reset health. */
  private readonly implicitCredentialHeaders = new Map<string, string>();
  /** Recent non-Anthropic answers whose vendor ids cannot identify the route by their shape. */
  private readonly routedMessageIds = new Set<string>();
  /** Which conversation each native pool answer belonged to, for a later `continue` of that thread. */
  private readonly threadAffinity = new ThreadAffinity();
  /** The effort each native answer went out with, which a `continue` of its thread must repeat. */
  private readonly threadEffort = new ThreadAffinity<ThreadEffort>();
  private readonly thinkingOrigins = new ThinkingOrigins();
  readonly providerHealth = new ProviderHealth();
  readonly modelHealth = new ModelHealth();
  readonly compactPicks = new CompactPicks();
  /** The Antigravity agent's current step in each session's main turn, for the mod's band (`/api/requests?session=`). */
  readonly agentProgress = new AgentProgress();
  /** Bridges Antigravity main-session worker delegation to the live ClaudeRipple mod. */
  readonly workerBridge: WorkerBridge;
  /** Phone photos an upstream refused as images (a small file of the data dir): they stay text from then on. */
  private photoBlocked: PhotoBlocklist | undefined;
  /** The fingerprint of each provider's settings as last reconciled (see reconcileConfig). */
  private readonly reconciledProviders = new Map<string, string>();
  /** The ACP providers as last reconciled (see reconcileAcp); unset before the first. */
  private acpProviders: { key: string; names: string[] } | undefined;
  /** Expires configured ACP providers' checkpoints while the router runs (see reconcileAcp). */
  private acpExpiry: NodeJS.Timeout | undefined;
  private readonly healthConfig = new Map<string, { config: string; credentials: string; keys: Record<string, string> }>();
  /** Agent/session-scoped spawn snapshots survive compaction, never shared by model id. */
  private readonly workerLadders = new Map<string, WorkerLadderRoute>();
  /**
   * Where a ladder worker went when its primary could not serve it, by the same session:agentId key.
   * The worker stays there while that target is still on its current ladder and usable, even after the
   * primary recovers: going back every cooldown would discard the prompt cache each time (#164).
   */
  private readonly ladderSticky = new Map<string, { provider: string; model: string; effort?: string | undefined }>();

  /** Latest rate-limit snapshot reported by any chatgpt provider (for the admin GUI). */
  get chatgptRateLimits(): Record<string, Record<string, unknown> | null> {
    const out: Record<string, Record<string, unknown> | null> = {};
    for (const [name, a] of this.chatgptAdapters) out[name] = a.adapter.lastRateLimits;
    return out;
  }

  /**
   * Ask one chatgpt provider for its quota now. Adapters are created on first use, so a provider
   * nobody has called yet is instantiated from config here — otherwise the admin status would
   * report "no quota" until the first GPT turn of the day.
   */
  chatgptFetchRateLimits(name: string): Promise<Record<string, unknown> | null> {
    const cfg = this.deps.config().providers[name];
    if (!cfg || cfg.type !== "chatgpt") return Promise.resolve(null);
    return this.chatgpt(name, cfg).fetchRateLimits();
  }

  /**
   * The models that provider can reach, from the Codex backend's own catalogue, so a model OpenAI
   * ships appears in the GUI and the picker without a release here. Null when the catalogue cannot
   * be read; the caller falls back to a measured list.
   */
  chatgptFetchModels(name: string): Promise<ProviderModel[] | null> {
    const cfg = this.deps.config().providers[name];
    if (!cfg || cfg.type !== "chatgpt") return Promise.resolve(null);
    return this.chatgpt(name, cfg).fetchModels();
  }

  /** Startup refresh: every configured chatgpt provider, in the background, never awaited. */
  chatgptRefreshAll(): void {
    for (const [name, p] of Object.entries(this.deps.config().providers)) {
      if (p.type === "chatgpt") void this.chatgptFetchRateLimits(name);
    }
  }

  /**
   * Read every configured chatgpt provider's model catalogue now, in the background. Nothing else
   * asks for it unless the dashboard is open, yet it is where a model's real window comes from
   * (6.1 Sol: 500000 × 95% = 475000, ARCHITECTURE §4). The adapter keeps its own hour-long cache,
   * so a caller may ask as often as it likes; the startup call and the periodic one in index.ts
   * share that cache. Never throws.
   */
  chatgptRefreshCatalog(): void {
    for (const [name, p] of Object.entries(this.deps.config().providers)) {
      if (p.type === "chatgpt") void this.chatgptFetchModels(name).catch(() => {});
    }
  }

  chatgptAuthStatus(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [name, a] of this.chatgptAdapters) out[name] = a.adapter.describeAuth();
    return out;
  }

  /** Every configured chatgpt provider's accounts: rotation state and last known quota, no tokens. */
  chatgptAccounts(): Record<string, ChatGptAccountStatus[]> {
    const out: Record<string, ChatGptAccountStatus[]> = {};
    for (const [name, p] of Object.entries(this.deps.config().providers)) {
      if (p.type === "chatgpt") out[name] = this.chatgpt(name, p).accountStatus();
    }
    return out;
  }

  /**
   * The accounts Codex's own GPT traffic goes out on: the named chatgpt provider, else the first
   * one configured, else Codex's own login alone — so pointing Codex here works before anyone has
   * set a ChatGPT provider up, and shares the pool (cooldowns included) once someone has.
   */
  chatgptForCodex(name: string | null): ChatGptAdapter {
    const providers = this.deps.config().providers;
    const named = name ? providers[name] : undefined;
    if (named?.type === "chatgpt") return this.chatgpt(name!, named);
    const first = Object.entries(providers).find(([, p]) => p.type === "chatgpt");
    if (first && first[1].type === "chatgpt") return this.chatgpt(first[0], first[1]);
    return this.chatgpt("codex-login", { type: "chatgpt", auth: "borrow-codex" });
  }

  /**
   * One image for `/api/image`, on the first chatgpt provider and the first model it declares. The
   * model only runs the tool call — the image comes from the backend's own image model — so which
   * one it is barely matters. The call is recorded like a proxied request, success or failure, so
   * the dashboard's usage and request list show the subscription's image traffic.
   */
  async generateImage(req: ImageRequest, signal?: AbortSignal, meta?: { session?: string }): Promise<ImageResult> {
    // Counted for drain(): the image's row is written when its answer arrives, so the exit waits for it.
    this.imagesInFlight++;
    try {
      return await this.recordedImage(req, signal, meta);
    } finally {
      this.imagesInFlight--;
    }
  }

  private async recordedImage(req: ImageRequest, signal?: AbortSignal, meta?: { session?: string }): Promise<ImageResult> {
    const first = Object.entries(this.deps.config().providers).find(([, p]) => p.type === "chatgpt");
    if (!first || first[1].type !== "chatgpt") throw new Error("image generation needs a ChatGPT provider; add one in the dashboard");
    const model = first[1].models?.[0]?.id;
    if (!model) throw new Error(`provider ${first[0]} declares no models`);
    const at = new Date().toISOString();
    const started = Date.now();
    try {
      const image = await this.chatgpt(first[0], first[1]).generateImage(model, req, signal);
      const record: RequestRecord = {
        kind: "image",
        source: model,
        target: "image",
        provider: first[0],
        stream: false,
        id: requestId(),
        at,
        ms: Date.now() - started,
        ok: true,
        status: 200,
        ...(image.usage ? { usage: image.usage } : {}),
        ...(image.account ? { account: image.account } : {}),
        ...(image.borrowedLabel ? { borrowedLabel: image.borrowedLabel } : {}),
        note: `${image.size ?? "?"} ${image.quality ?? "?"} ${image.format}, ${req.images?.length ?? 0} reference(s)`,
        ...(meta?.session ? { session: meta.session } : {}),
      };
      this.deps.requests.add(record);
      return image;
    } catch (e) {
      // Set by the adapter once an account was tried, so a failed image still names it.
      const failedOn = (e as { account?: unknown } | null)?.account;
      const failedLabel = (e as { borrowedLabel?: unknown } | null)?.borrowedLabel;
      const record: RequestRecord = {
        kind: "image",
        source: model,
        target: "image",
        provider: first[0],
        stream: false,
        id: requestId(),
        at,
        ms: Date.now() - started,
        ok: false,
        status: signal?.aborted ? "aborted" : 502,
        note: (e as Error).message.slice(0, 300),
        ...(typeof failedOn === "string" ? { account: failedOn } : {}),
        ...(typeof failedLabel === "string" ? { borrowedLabel: failedLabel } : {}),
        ...(meta?.session ? { session: meta.session } : {}),
      };
      this.deps.requests.add(record);
      throw e;
    }
  }

  /** Dashboard action: put one resting ChatGPT account back into rotation now. */
  chatgptClearCooldown(ownerId: string): void {
    for (const [name, p] of Object.entries(this.deps.config().providers)) {
      if (p.type === "chatgpt") this.chatgpt(name, p).clearCooldown(ownerId);
    }
  }

  /** Dashboard action: a ChatGPT account's usage cap changed; every chatgpt provider re-judges its last reading of it now. */
  chatgptUsageCapChanged(ownerId: string): void {
    for (const [name, p] of Object.entries(this.deps.config().providers)) {
      if (p.type === "chatgpt") this.chatgpt(name, p).usageCapChanged(ownerId);
    }
  }

  private chatgpt(name: string, cfg: Extract<Config["providers"][string], { type: "chatgpt" }>): ChatGptAdapter {
    const key = providerKey(cfg);
    const cur = this.chatgptAdapters.get(name);
    if (cur && cur.key === key) return cur.adapter;
    const adapter = new ChatGptAdapter(name, cfg, this.deps.home, this.deps.log, this.pool);
    this.chatgptAdapters.set(name, { key, adapter });
    return adapter;
  }

  private openai(name: string, cfg: Extract<Config["providers"][string], { type: "openai-compatible" }>): OpenAiCompatibleAdapter {
    const key = providerKey(cfg);
    const cur = this.openaiAdapters.get(name);
    if (cur && cur.key === key) return cur.adapter;
    const adapter = new OpenAiCompatibleAdapter(name, cfg, this.deps.log);
    this.openaiAdapters.set(name, { key, adapter });
    return adapter;
  }

  private grok(name: string, cfg: Extract<Config["providers"][string], { type: "grok" }>): GrokAdapter {
    const key = providerKey(cfg);
    const cur = this.grokAdapters.get(name);
    if (cur && cur.key === key) return cur.adapter;
    const adapter = new GrokAdapter(name, cfg, this.deps.log);
    this.grokAdapters.set(name, { key, adapter });
    return adapter;
  }

  private antigravityAgent(name: string, cfg: Extract<Config["providers"][string], { type: "antigravity-cli" }>): AntigravityAgentAdapter {
    const key = providerKey(cfg);
    const cur = this.agyAdapters.get(name);
    if (cur && cur.key === key) return cur.adapter;
    const timings = { ...AGENT_TIMINGS, ...(this.deps.antigravityAgent ?? {}) };
    const warn = (message: string): void => this.deps.log.warn(message);
    this.agyBindings ??= new BindingStore(bindingsFile(this.deps.home), warn);
    let pool = this.agyPools.get(name);
    if (!pool) this.agyPools.set(name, pool = new AgyPool(this.agyBindings, { idleMs: timings.idleMs, maxIdle: timings.maxIdle }, warn));
    const adapter = new AntigravityAgentAdapter(name, cfg, this.deps.log, pool, { routerPort: this.deps.config().listen.port, timings, progress: this.agentProgress, workers: this.workerBridge, guard: guardDir(this.deps.home), skills: { root: path.join(this.deps.home, "antigravity-agent", "skills"), claudeDir: this.deps.claudeDir ?? (process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude")) }, claudeHome: this.deps.claudeHome ?? os.homedir(), ...(this.deps.agyConversations ? { conversations: this.deps.agyConversations } : {}) });
    this.agyAdapters.set(name, { key, adapter });
    return adapter;
  }

  /**
   * A main request carrying the mod's notification of `jobs`: its reports are read once the answer's first
   * header goes out with a success status, i.e. the provider that answers has taken the request (an upstream's
   * 200, a translator's first event). An error answer, an Esc or a failed route before that writes no such
   * header and leaves them offerable. Not when the answering route (`answering`, read at that moment, after
   * any fallback) is the Antigravity agent: its header precedes agy taking the prompt, which the adapter marks.
   */
  private readNoticeOnAnswer(res: http.ServerResponse, session: string, jobs: readonly string[], answering: () => { provider: string; model: string } | undefined): void {
    const own = Object.prototype.hasOwnProperty.call(res, "writeHead") ? res.writeHead : undefined;
    const writeHead = res.writeHead;
    // Node's implicit header (`write` before `writeHead`) calls `this.writeHead` too, so every first header passes here.
    res.writeHead = ((...args: Parameters<typeof res.writeHead>) => {
      if (own) res.writeHead = own;
      else delete (res as { writeHead?: unknown }).writeHead;
      const status = typeof args[0] === "number" ? args[0] : res.statusCode;
      const route = answering();
      const configured = route ? this.deps.config().providers[route.provider] : undefined;
      const agy = !!configured && providerFor(configured, route!.model).type === "antigravity-cli";
      if (status >= 200 && status < 300 && !agy) this.workerBridge.submitted(session, jobs);
      return Reflect.apply(writeHead, res, args) as http.ServerResponse;
    }) as typeof res.writeHead;
  }

  private google(name: string, cfg: Extract<Config["providers"][string], { type: "google" }>): GoogleAdapter {
    const key = providerKey(cfg);
    const cur = this.googleAdapters.get(name);
    if (cur && cur.key === key) return cur.adapter;
    // A rebuilt adapter keeps what the one it replaces learned from the catalogue: the provider form
    // has just shown those models, and saving the form is what rebuilds the adapter.
    // An ACP reply streaming while the form is saved must finish: an ACP adapter carries the old
    // one's workers on, and any other replacement retires them only once their requests end.
    const acp = cfg.auth === "antigravity-acp" ? cur?.adapter.acpConversations() : undefined;
    const adapter = new GoogleAdapter(name, cfg, this.deps.home, this.deps.log, this.pool, undefined, cur?.adapter.learnedLists(), acp);
    if (cur && !acp) cur.adapter.closeWhenIdle();
    this.googleAdapters.set(name, { key, adapter });
    return adapter;
  }

  /**
   * Every configured google provider's Antigravity accounts: rotation state only, never a token.
   * Empty for api-key providers and for an adapter that has not been created yet.
   */
  googleAccounts(): Record<string, GoogleAccountStatus[]> {
    const out: Record<string, GoogleAccountStatus[]> = {};
    for (const [name, p] of Object.entries(this.deps.config().providers)) {
      if (p.type === "google" && p.auth === "antigravity") out[name] = this.google(name, p).accountStatus();
    }
    return out;
  }

  /** The models a google provider can reach now, from Cloud Code Assist's own catalogue. */
  googleFetchModels(name: string): Promise<ProviderModel[] | null> {
    const cfg = this.deps.config().providers[name];
    if (!cfg || cfg.type !== "google" || cfg.auth !== "antigravity") return Promise.resolve(null);
    return this.google(name, cfg).fetchModels();
  }

  /** Each google provider account's quota groups by owner id, for the status bar's limits row. */
  googleUsage(name: string): Promise<Record<string, QuotaGroup[]>> {
    const cfg = this.deps.config().providers[name];
    if (!cfg || cfg.type !== "google" || cfg.auth !== "antigravity") return Promise.resolve({});
    return this.google(name, cfg).usageSnapshot();
  }

  /** A Grok provider's usage pool, for the status bar's limits row. Empty otherwise. */
  grokLimits(name: string): Promise<GrokWindow[]> {
    const cfg = this.deps.config().providers[name];
    if (!cfg || cfg.type !== "grok") return Promise.resolve([]);
    return this.grok(name, cfg).usage();
  }

  /** Withdraw the agy cards (questions, task lists) whose results `json` carries to a model other than the Antigravity agent. */
  private withdrawAgyCards(json: Record<string, unknown>): void {
    const ids = cardReplies(json.messages).map((reply) => reply.toolUseId);
    if (!ids.length) return;
    for (const pool of this.agyPools.values()) {
      for (const id of ids) void pool.withdrawQuestion(id, "its answer went to another model");
    }
  }

  /** The mod's word on a session's permission mode (`POST /api/agy-permission-mode`). The newest 500 sessions are kept. */
  notePermissionMode(session: string, mode: string | undefined, turnId?: string): void {
    const remember = <T>(map: Map<string, T>, value: T): void => {
      map.delete(session);
      map.set(session, value);
      while (map.size > 500) map.delete(map.keys().next().value!);
    };
    if (mode !== undefined) remember(this.permissionModes, { mode, at: Date.now() });
    if (turnId !== undefined) remember(this.modTurns, { turnId, at: Date.now() });
    // Every report replaces the one waiting, a report that could not read the mode included: only the
    // report just made can say the session is in bypass for the request it precedes (`bypassReported`).
    remember(this.modeReports, { mode, turnId, at: Date.now() });
  }

  /**
   * Whether the mod's newest report says `bypassPermissions`, names a turn, and is under `MODE_REPORT_MS`
   * old. The only evidence that lets an agy turn run without its terminal sandbox (§4d-iii "Terminal
   * sandbox", 2026-12-16): the remembered mode (`permissionModeOf`) may come from a report that could not
   * read the mode, which the newest report then replaces. Not used up by a request: a side request
   * (token count, title) or a step the mod does not report again (Model Links) must not turn a bypass
   * turn's later requests sandboxed and restart agy (review round 2, owner's ruling 2026-12-16).
   */
  private bypassReported(session: string): boolean {
    const report = this.modeReports.get(session);
    return !!report && report.mode === "bypassPermissions" && report.turnId !== undefined && Date.now() - report.at < MODE_REPORT_MS;
  }

  /** The turn the mod reported for a session's request, in the last 10 minutes (it reports just before every request). */
  private modTurnOf(session: string): string | undefined {
    const seen = this.modTurns.get(session);
    return seen && Date.now() - seen.at < 10 * 60_000 ? seen.turnId : undefined;
  }

  /**
   * The mod's word that the person sent a message while the session's Antigravity agent turn runs, or
   * (`stop`) stopped that turn (`POST /api/agy-steer`, §4d-iii "Steering"); `turnId`, the Claude Code
   * turn it concerns. Whether a turn of the session's main conversation was running to hear it.
   */
  noteAgySteer(session: string, stop: boolean, turnId?: string): boolean {
    let heard = false;
    for (const [name, pool] of this.agyPools) {
      const key = agyConversationKey(name, `main\0${session}`);
      if (stop) heard = pool.steerStop(key, turnId) !== undefined || heard;
      else heard = pool.steerSignal(key, turnId) || heard;
    }
    return heard;
  }

  /** A session's permission mode, when the mod reported it in the last 10 minutes (it reports before every request). */
  private permissionModeOf(session: string): string | undefined {
    const seen = this.permissionModes.get(session);
    return seen && Date.now() - seen.at < 10 * 60_000 ? seen.mode : undefined;
  }

  /** Every Antigravity agent turn in progress, main and worker alike: what a graceful restart waits for. */
  agyTurns(): AgyTurnInfo[] {
    return [...this.agyPools.values()].flatMap((pool) => [...pool.turns]);
  }

  /** An Antigravity agent provider's Gemini quota (`agy usage`), for the limits rows. Empty otherwise. */
  agyLimits(name: string): Promise<AgyUsageReading> {
    const cfg = this.deps.config().providers[name];
    if (!cfg || cfg.type !== "antigravity-cli") return Promise.resolve({ windows: [], stale: false });
    return this.agyUsage.read(name, cfg.cli);
  }

  /** An OpenCode Go provider's usage windows, for the status bar's limits row. Empty otherwise. */
  opencodeLimits(name: string, credentialId?: string): Promise<OpenCodeWindow[]> {
    const cfg = this.deps.config().providers[name];
    if (!cfg || cfg.type !== "openai-compatible" || !isOpenCodeGo(cfg)) return Promise.resolve([]);
    const credential = credentialId === undefined ? undefined : cfg.credentials?.find((c) => c.id === credentialId);
    if (credentialId !== undefined && !credential) return Promise.resolve([]);
    return this.opencodeUsage.windows(credential ? `${name}/${credential.id}` : name, cfg.url, credential?.headers ?? cfg.headers ?? {});
  }

  /** A MiniMax plan provider's usage windows, for the status bar's limits row. Empty otherwise. */
  minimaxLimits(name: string, credentialId?: string): Promise<MiniMaxWindow[]> {
    const cfg = this.deps.config().providers[name];
    if (!cfg || cfg.type !== "anthropic-compatible" || !isMiniMaxPlan(cfg)) return Promise.resolve([]);
    const credential = credentialId === undefined ? undefined : cfg.credentials?.find((c) => c.id === credentialId);
    if (credentialId !== undefined && !credential) return Promise.resolve([]);
    return this.minimaxUsage.windows(credential ? `${name}/${credential.id}` : name, cfg.url, credential?.headers ?? cfg.headers ?? {});
  }

  /** A Command Code provider's plan windows (five-hour, weekly, monthly). Empty when opted out, in Provider API mode, or without a CLI key. */
  commandCodeLimits(name: string): Promise<UsageWindow[]> {
    const cfg = this.deps.config().providers[name];
    if (!cfg || cfg.type !== "command-code" || cfg.limits === false) return Promise.resolve([]);
    return this.commandCodeUsage.windows(name, cfg);
  }

  /** Dashboard action: put one resting Google account back into rotation now.
  /** The pool scope a turn for `model` rests in on one antigravity provider (its quota group on its host). */
  googleQuotaScope(name: string, model: string): string | undefined {
    const p = this.deps.config().providers[name];
    return p?.type === "google" && p.auth === "antigravity" ? this.google(name, p).quotaScopeOf(model) : undefined;
  }

  googleClearCooldown(ownerId: string): void {
    for (const [name, p] of Object.entries(this.deps.config().providers)) {
      if (p.type === "google" && p.auth === "antigravity") this.google(name, p).clearCooldown(ownerId);
    }
  }

  /** Ask again whether an account still needs Google's verification page; the first provider that knows answers. */
  async googleRecheckVerification(ownerId: string): Promise<"verified" | "still-required" | "unknown"> {
    for (const [name, p] of Object.entries(this.deps.config().providers)) {
      if (p.type !== "google" || p.auth !== "antigravity") continue;
      const result = await this.google(name, p).recheckVerification(ownerId);
      if (result !== "unknown") return result;
    }
    return "unknown";
  }

  /**
   * An ACP provider's workspaces hold its conversations' system instructions: when the provider is
   * removed (or leaves ACP) they are deleted, after any reply still streaming on them. At start,
   * what providers removed while the router was down left behind goes too.
   */
  private reconcileAcp(cfg: Config): void {
    const names = Object.entries(cfg.providers).filter(([, p]) => p.type === "google" && p.auth === "antigravity-acp").map(([name]) => name);
    const key = names.join("\0");
    if (this.acpProviders?.key === key) return;
    const warn = (e: unknown) => this.deps.log.warn(`ACP session cleanup failed: ${(e as Error)?.message ?? e}`);
    if (!this.acpProviders) {
      void pruneAcpSessions(this.deps.home, names).catch(warn);
      // A configured provider nobody uses never reads its store, so its expiry runs here too:
      // now and every hour, never opening a session.
      const expire = () => void expireAcpSessions(this.deps.home, this.acpProviders?.names ?? []).catch(warn);
      void expireAcpSessions(this.deps.home, names).catch(warn);
      this.acpExpiry = setInterval(expire, 60 * 60_000).unref();
    } else for (const name of this.acpProviders.names) {
      if (names.includes(name)) continue;
      const cur = this.googleAdapters.get(name);
      if (cur) {
        this.googleAdapters.delete(name);
        cur.adapter.closeWhenIdle(true);
      } else void removeAcpSessions(this.deps.home, name).catch(warn);
    }
    this.acpProviders = { key, names };
  }

  /** ConfigStore calls this on reload; requests also reconcile injected/mutable configs. */
  reconcileConfig(cfg: Config): void {
    const digest = (value: unknown): string => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
    for (const [name, provider] of Object.entries(cfg.providers)) {
      // Settings that fingerprint as they did when last judged need no new digests: those stringify
      // and hash the whole provider, models included, and this runs on every request. The fingerprint
      // is read from the settings themselves, so a config edited in place is seen like a reloaded one.
      const seen = fingerprint(provider);
      if (this.reconciledProviders.get(name) === seen) continue;
      this.reconciledProviders.set(name, seen);
      const authentication = Object.entries(provider).filter(([field]) =>
        ["type", "auth", "headers", "credentials", "apiKey", "accountPool", "home", "transport", "cli"].includes(field));
      const credentials = digest(authentication);
      const config = digest([...authentication, ...Object.entries(provider).filter(([field]) =>
        ["url", "models", "wire"].includes(field))]);
      const declared = "credentials" in provider ? provider.credentials : undefined;
      const keys = declared?.length ? Object.fromEntries(declared.map(key => [key.id, digest(key.headers)])) : { default: credentials };
      const previous = this.healthConfig.get(name);
      if (previous && previous.config !== config) this.modelHealth.clear(name);
      if (previous && previous.credentials !== credentials) {
        this.providerHealth.clear(name);
        // Preserve unchanged spent keys when a new one is added; only replaced generations revive.
        for (const [id, generation] of Object.entries(previous.keys)) {
          if (keys[id] !== generation) this.pool.clear(name, id);
        }
      }
      this.healthConfig.set(name, { config, credentials, keys });
    }
    this.reconcileAcp(cfg);
    for (const name of this.healthConfig.keys()) {
      if (cfg.providers[name]) continue;
      this.healthConfig.delete(name);
      this.reconciledProviders.delete(name);
      this.modelHealth.clear(name);
      this.providerHealth.clear(name);
      this.pool.clear(name);
    }
  }

  constructor(deps: ProxyDeps) {
    this.deps = deps;
    // Kept in the router home: a restart loses neither a running worker nor a report agy has not had.
    this.workerBridge = new WorkerBridge({ file: workersFile(deps.home) });
    // Documents staged for agy by sessions no request has used for a week go now.
    const swept = sweepAttachments();
    if (swept) deps.log.info(`agy: removed ${swept} session folder(s) of staged attachments unused for a week`);
    this.reconcileConfig(deps.config());
    this.claudeAccounts = new ClaudeAccountAuthPool({
      home: deps.home,
      log: deps.log,
      ...(deps.observedClaudeCodeAuth ? { observed: deps.observedClaudeCodeAuth } : {}),
      ...(deps.claudeCodeCredentialReaders ? { credentialReaders: deps.claudeCodeCredentialReaders } : {}),
      ...(deps.claudeLoginKey ? { loginKey: deps.claudeLoginKey } : {}),
    });
    this.claudeUsage = new ClaudeUsage(this.claudeAccounts, {
      upstream: () => this.deps.config().upstream,
      warn: (message) => deps.log.warn(message),
      // Called only once an answer arrives, by when the identity lookup below exists.
      loginOf: (key) => this.claudeIdentity.cachedFor(key)?.subjectHash ?? null,
    });
    this.claudeModels = new ClaudeModelCatalog(this.claudeAccounts, {
      upstream: () => this.deps.config().upstream,
      warn: (message) => deps.log.warn(message),
    });
    this.claudeIdentity = new ClaudeCurrentIdentity(this.claudeAccounts, {
      upstream: () => this.deps.config().upstream,
      ...(deps.claudeProfileFetch ? { fetch: deps.claudeProfileFetch } : {}),
      warn: (message) => deps.log.warn(message),
    });
    this.agyUsage = new AgyUsage({ routerPort: () => this.deps.config().listen.port, warn: (message) => deps.log.warn(message) });
    this.opencodeUsage = new OpenCodeUsage({ warn: (message) => deps.log.warn(message) });
    this.minimaxUsage = new MiniMaxUsage({ warn: (message) => deps.log.warn(message) });
    this.commandCodeUsage = new CommandCodeUsage({ warn: (message) => deps.log.warn(message) });
    this.httpServer = http.createServer({ maxHeaderSize: 64 * 1024 }, (req, res) => {
      void this.handle(req, res);
    });
    this.httpServer.keepAliveTimeout = 65_000;
    this.httpServer.on("clientError", (err, socket) => {
      if ((err as { code?: string }).code !== "ECONNRESET" && socket.writable) {
        socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      }
      socket.destroy();
    });
    this.httpServer.on("upgrade", (req, socket, head) => this.upgrade(req, socket as net.Socket, head));
    this.server = net.createServer((sock) => this.onConnect(sock));
  }

  /** Surfaces + model ids seen in the last injected bootstrap (admin GUI / debugging). */
  lastPickerInjection: { at: string; injected: number; surfaces: { id: string; models: string[]; entries: { id: string; name: string }[]; injected: string[] }[] } | null = null;

  listen(): Promise<void> {
    const { host, port } = this.deps.config().listen;
    return new Promise((resolveP, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, () => {
        this.server.off("error", reject);
        resolveP();
      });
    });
  }

  async close(): Promise<void> {
    clearInterval(this.acpExpiry);
    this.server.close();
    this.httpServer.close();
    for (const s of this.inFlightSockets) s.destroy();
    // Cleanup that fails (a locked workspace on Windows) is logged; it must not stop the others or
    // keep a draining router from exiting.
    const closed = await Promise.allSettled([...this.googleAdapters.entries()].map(async ([name, { adapter }]) => {
      try { await adapter.close(); }
      catch (e) { throw new Error(`${name}: ${(e as Error)?.message ?? e}`); }
    }));
    for (const c of closed) if (c.status === "rejected") this.deps.log.warn(`close: Google adapter cleanup failed: ${(c.reason as Error).message}`);
    // The Antigravity agent's processes go with the router; their sessions stay resumable.
    this.workerBridge.close();
    await Promise.allSettled([...this.agyPools.values()].map((pool) => pool.close()));
  }

  /**
   * Graceful shutdown: stop accepting new connections, let in-flight model calls finish
   * (up to `maxMs`), then drop everything else. Long-poll worker streams are not waited
   * for: the CLI reconnects those on its own, while a cut /v1/messages stream surfaces as
   * "Connection lost mid-response" to the user (observed 2026-09-11, in-flight=5).
   */
  async drain(maxMs: number, onProgress?: (n: number) => void, flushMs = DRAIN_FLUSH_MS): Promise<void> {
    // server.close() only stops new TCP connections; the CLI keeps sending new requests down
    // its existing tunnels (measured 2026-09-13: in-flight went 2→1→2 and the budget ran out).
    this.draining = true;
    // A call held for a network switch (hold.ts) goes on now and meets the 503 below; until it has,
    // it is counted in `held`, so it is not cut by close(). A closed gate never holds again.
    const released = this.deps.hold?.close() ?? 0;
    if (released) this.deps.log.info(`drain: released ${released} model call(s) held for a network switch`);
    this.server.close();
    const t0 = Date.now();
    while ((this.stats.messagesInFlight > 0 || this.held > 0 || this.imagesInFlight > 0 || this.stampsInFlight > 0) && Date.now() - t0 < maxMs) {
      onProgress?.(this.stats.messagesInFlight);
      await new Promise((r) => setTimeout(r, 250));
    }
    // A finished call's row may still wait for its login's email (at most FINAL_WAIT_MS): it is written first.
    await this.rows.settled();
    // The log and the request history are written off the loop (append-writer.ts): the drain is what
    // makes them whole before the process goes, so wait for what is queued to reach the files.
    // Bounded: this runs after the call budget, and a stalled disk must not carry the restart past the
    // time `clauderipple restart` waits; the exit hook then writes whatever is still queued.
    if (!await flushWithin(flushMs, this.deps.requests, this.deps.log)) this.deps.log.warn(`drain: the log and request history were not on disk after ${flushMs}ms; the exit writes what is queued`);
    await this.close();
  }

  // ---- CONNECT handling -------------------------------------------------------------

  private onConnect(sock: net.Socket): void {
    const log = this.deps.log;
    let head = Buffer.alloc(0);
    sock.setNoDelay(true);
    this.inFlightSockets.add(sock);
    sock.once("close", () => this.inFlightSockets.delete(sock));
    sock.on("error", (e) => log.warn(`client socket error ${(e as Error).message}`));

    const onData = (chunk: Buffer): void => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) {
        if (head.length > 64 * 1024) sock.destroy();
        return;
      }
      sock.off("data", onData);
      sock.pause(); // flowing mode with no listener would silently drop the client's next bytes (TLS ClientHello)
      const rest = head.subarray(end + 4);
      const line = head.subarray(0, end).toString("latin1").split("\r\n")[0] ?? "";
      const [method, target] = line.split(" ");
      if (method !== "CONNECT" || !target) {
        const absolute = absoluteProxyRequest(head.subarray(0, end));
        if (absolute) {
          log.info(`ABSOLUTE ${method ?? "?"} ${absolute.tls ? "https" : "http"}://${absolute.host}:${absolute.port}${absolute.path}`);
          this.forwardAbsolute(sock, absolute, rest);
          return;
        }
        sock.end("HTTP/1.1 405 Method Not Allowed\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
        return;
      }
      const colon = target.lastIndexOf(":");
      const host = colon > 0 ? target.slice(0, colon) : target;
      const port = colon > 0 ? Number(target.slice(colon + 1)) : 443;
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        sock.end("HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
        return;
      }
      sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (rest.length > 0) sock.unshift(rest);
      if (terminateHosts(this.deps.config()).includes(host)) {
        this.terminate(sock, host);
      } else {
        this.tunnel(sock, host, port);
      }
    };
    sock.on("data", onData);
  }

  /** Forward an HTTPS absolute-form request without terminating it through the routing layer. */
  private forwardAbsolute(sock: net.Socket, request: AbsoluteProxyRequest, rest: Buffer): void {
    const servername = net.isIP(request.host) ? undefined : request.host;
    const up = request.tls
      ? (this.deps.tlsConnect ?? tls.connect)({ host: request.host, port: request.port, ...(servername ? { servername } : {}), ALPNProtocols: ["http/1.1"] })
      : net.connect({ host: request.host, port: request.port });
    const kill = (): void => {
      sock.destroy();
      up.destroy();
    };
    up.on("error", (e) => {
      this.deps.log.warn(`absolute upstream error ${request.host}:${request.port}: ${(e as Error).message}`);
      if (sock.writable) sock.end("HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
      up.destroy();
    });
    sock.on("error", kill);
    up.once(request.tls ? "secureConnect" : "connect", () => {
      up.write(request.head);
      if (rest.length) up.write(rest);
      sock.pipe(up);
      up.pipe(sock);
      sock.resume();
    });
    up.on("close", () => sock.destroy());
    sock.on("close", () => up.destroy());
  }

  private terminate(sock: net.Socket, host: string): void {
    let ctx: tls.SecureContext;
    try {
      ctx = this.deps.certs.contextFor(host);
    } catch (e) {
      this.deps.log.error(`no certificate for ${host}: ${(e as Error).message}; tunnelling instead`);
      this.tunnel(sock, host, 443);
      return;
    }
    const tlsSock = new tls.TLSSocket(sock, {
      isServer: true,
      secureContext: ctx,
      ALPNProtocols: ["http/1.1"],
      // Chromium (picker mode) sends SNI; serve whichever terminated host it names.
      SNICallback: (servername, cb) => {
        try {
          cb(null, terminateHosts(this.deps.config()).includes(servername) ? this.deps.certs.contextFor(servername) : ctx);
        } catch (e) {
          cb(e as Error);
        }
      },
    });
    tlsSock.on("error", (e) => {
      const msg = (e as Error).message;
      if (!/ECONNRESET|ended by the other party/.test(msg)) this.deps.log.warn(`tls error ${msg}`);
    });
    this.httpServer.emit("connection", tlsSock);
    sock.resume();
  }

  /** WebSocket / other upgrades on a terminated host: re-open TLS upstream and splice the sockets. */
  private upgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer): void {
    const cfg = this.deps.config();
    const host = (req.headers.host ?? cfg.upstream).split(":")[0]!;
    const up = tls.connect({ host, port: 443, servername: host, ALPNProtocols: ["http/1.1"] });
    const kill = (): void => {
      socket.destroy();
      up.destroy();
    };
    up.on("error", (e) => {
      this.deps.log.warn(`upgrade upstream error ${host}: ${(e as Error).message}`);
      kill();
    });
    socket.on("error", kill);
    up.once("secureConnect", () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      up.write(lines.join("\r\n") + "\r\n\r\n");
      if (head.length) up.write(head);
      socket.pipe(up);
      up.pipe(socket);
      this.deps.log.info(`UPGRADE ${host}${req.url}`);
    });
    up.on("close", () => socket.destroy());
    socket.on("close", () => up.destroy());
  }

  private tunnel(sock: net.Socket, host: string, port: number): void {
    const up = net.connect({ host, port });
    const kill = (): void => {
      sock.destroy();
      up.destroy();
    };
    up.on("error", kill);
    sock.on("error", kill);
    up.once("connect", () => {
      sock.pipe(up);
      up.pipe(sock);
    });
    up.on("close", () => sock.destroy());
    sock.on("close", () => up.destroy());
  }

  // ---- per-request handling ----------------------------------------------------------

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const log = this.deps.log;
    // A network switch is making a gap (hold.ts): a new model call waits here, before its body is
    // read or it is counted, so the switch only waits for calls that were already running. Nothing
    // is written and nothing refused; it goes ahead on release or after the longest hold. A draining
    // router refuses below instead, so it never holds.
    const hold = this.deps.hold;
    if (hold?.engaged && !this.draining && (req.url ?? "/").startsWith("/v1/messages")) {
      this.held++;
      const held = await hold.wait().finally(() => this.held--);
      log.info(`HOLD ${req.method ?? "?"} ${req.url ?? "/"} waited ${(held.ms / 1000).toFixed(1)}s${held.timedOut ? " (longest hold reached; going ahead)" : ""}`);
      if (req.socket?.destroyed) {
        log.warn(`HOLD ${req.method ?? "?"} ${req.url ?? "/"}: the client left while held`);
        return;
      }
    }
    // The agent files' derived aliases join the config's own, so a marker naming a worker resolves
    // the same way here as it does everywhere else. Explicit aliases win; the agent files are read
    // into a snapshot (agents.ts), and only a request that routes a model, or answers with the model
    // list built from the same aliases, asks for it — a web page or an event post has no use for it.
    const t0 = Date.now();
    const method = req.method ?? "?";
    const path = req.url ?? "/";
    const baseConfig = this.deps.config();
    const cfg = path.startsWith("/v1/messages") || path.startsWith(BOOTSTRAP_PATH) || isBootstrapPath(path)
      ? withAgentAliases(baseConfig, this.deps.agentDir ?? defaultAgentDir(), log)
      : baseConfig;
    this.reconcileConfig(cfg);
    this.stats.started++;
    this.stats.inFlight++;
    const isMessages = path.startsWith("/v1/messages");
    // The CLI sends `/v1/messages?beta=true`: compare the pathname, not the raw path.
    const pathname = path.split("?")[0] ?? path;
    // A count_tokens request never touches the credential pool, whatever its outcome (issue #207,
    // 2026-12-18): Anthropic rate-limits token counting apart from message creation, and one counting
    // request that failed to connect rested a one-account pool for 10 s, so the next real turn
    // failed over to a fallback too small for the session. Every pool charge and credit a request
    // makes goes through these three, which are no-ops for it. `providerHealth.observe` skips it too.
    const countingTokens = pathname.startsWith("/v1/messages/count_tokens");
    const chargeCredential = (...args: Parameters<CredentialPool["penalise"]>): void => { if (!countingTokens) this.pool.penalise(...args); };
    const creditCredential = (...args: Parameters<CredentialPool["succeed"]>): void => { if (!countingTokens) this.pool.succeed(...args); };
    const noteOutcome = (provider: string, status: number): void => { if (!countingTokens) this.recordOutcome(provider, status); };
    const isLoggedRequest = pathname === "/v1/messages" || pathname === "/v1/messages/count_tokens";
    if (isMessages) {
      this.stats.messagesInFlight++;
      this.stats.lastMessageStartedAt = t0;
    }
    let tag = "PASS";
    let finished = false;
    let clientClosed = false;
    res.once("close", () => { clientClosed = !res.writableEnded; });
    // The background lookup of the current login's email, when the login answers this request. Nothing
    // waits on it; the row takes the email when it is written (writeLoginRow).
    let loginWatch: LoginEmailWatch | undefined;
    /** The pool credential (its id) the watch above was started for; undefined when it was not for one. */
    let loginWatchFor: string | undefined;
    let record: Omit<RequestRecord, "at" | "id" | "ms" | "status" | "ok" | "usage" | "stopReason" | "note"> = {
      kind: pathname === "/v1/messages/count_tokens" ? "count_tokens" : pathname === "/v1/messages" ? "messages" : "other",
      source: "-",
      target: "-",
      provider: "anthropic",
      stream: false,
    };
    const session = req.headers["x-claude-code-session-id"];
    if (typeof session === "string" && /^[\w-]{1,128}$/.test(session)) record.session = session;
    // Claude Code names the agent a request was made inside, and only a subagent's request carries
    // the name (CLI 2.1.304: `...Y?.agentId&&{"x-claude-code-agent-id":…}`). This one bit is what
    // tells the main session from a subagent's turns, so it is recorded for every provider and read
    // by the ChatGPT adapter to choose its tier.
    const agentId = req.headers["x-claude-code-agent-id"];
    const subagent = typeof agentId === "string" && agentId.length > 0;
    if (subagent) record.subagent = true;
    // The CLI's own name for the request (`main`, `subagent`, `compaction`, …), sent with its gateway
    // hint headers (CLI 2.1.309); requestKind trusts it over the prompt text.
    const classHeader = req.headers["x-claude-code-request-class"];
    const requestClass = typeof classHeader === "string" && classHeader ? classHeader : undefined;
    let observedUsage: RequestUsage | undefined;
    let observedStopReason: string | undefined;
    // Set once a Google turn came back unwritten (a prompt refusal or no model capacity), which allows
    // one route fallback per request.
    let unwrittenFallbackNote: string | undefined;
    let unwrittenSeen = false;
    /** A side request the Antigravity agent declined has gone to the small/fast slot (once per request). */
    let slotTaken = false;
    // Every route that came back unwritten in this request, so a walk down the ladder never returns
    // to one: a delegate's decline is free (see below), and without this it could bounce between rungs.
    const unwrittenTried = new Set<string>();
    const triedKey = (r: Pick<Resolved, "provider" | "model">): string => `${r.provider}\0${r.model}`;
    // `failed` counts requests that did not get a proper response (vanished, upstream error,
    // provider error). A note alone is not a failure: adapters attach usage notes on success.
    const finish = (status: string, bytes: number, note?: string, failed: boolean = note !== undefined, extra?: { usage?: RequestUsage; stopReason?: string; resent?: boolean; account?: string; borrowedLabel?: string; messageId?: string; requestedTier?: string; servedTier?: string; upstreamCalled?: false | undefined; refusal?: RequestRecord["refusal"]; agentCalls?: RequestRecord["agentCalls"]; context?: number }): void => {
      if (finished) return;
      finished = true;
      // A translated adapter may have sent 200 before the client left. That is not a
      // completed turn; reuse the request log's existing string-status contract.
      const cancelled = clientClosed || (res.destroyed && !res.writableEnded);
      if (cancelled) {
        status = "aborted";
        failed = true;
        note = "client closed";
      }
      if (unwrittenFallbackNote) note = [unwrittenFallbackNote, note].filter(Boolean).join("; ");
      this.stats.inFlight--;
      if (isMessages) {
        this.stats.messagesInFlight--;
        this.stats.lastMessageEndedAt = Date.now();
      }
      if (failed) this.stats.failed++;
      else this.stats.completed++;
      const ms = Date.now() - t0;
      log.info(`${record.purpose === "compaction" ? "COMPACTION " : ""}${tag} ${method} ${path} -> ${status} ${bytes}B ${(ms / 1000).toFixed(1)}s${record.credential ? ` credential=${record.credential}` : ""}${note ? " " + note : ""}`);
      if (isLoggedRequest) {
        const numericStatus = Number(status);
        const usage = extra?.usage ?? observedUsage;
        const stopReason = extra?.stopReason ?? observedStopReason;
        const completed: RequestRecord = {
          ...record,
          id: crypto.randomUUID(),
          at: new Date(t0).toISOString(),
          ms,
          status: Number.isFinite(numericStatus) ? numericStatus : status,
          ok: !failed && Number.isFinite(numericStatus) && numericStatus >= 200 && numericStatus < 400,
        };
        if (usage) completed.usage = usage;
        if (stopReason && !cancelled) completed.stopReason = stopReason;
        if (note) completed.note = note;
        if (extra?.resent && !completed.ok) completed.resent = true;
        if (extra?.account !== undefined) completed.account = extra.account;
        if (extra?.borrowedLabel !== undefined) completed.borrowedLabel = extra.borrowedLabel;
        if (extra?.messageId !== undefined) completed.messageId = extra.messageId;
        if (extra?.requestedTier !== undefined) completed.requestedTier = extra.requestedTier;
        if (extra?.servedTier !== undefined) completed.servedTier = extra.servedTier;
        if (extra?.upstreamCalled === false && !unwrittenSeen) completed.upstreamCalled = false;
        if (extra?.refusal !== undefined) completed.refusal = extra.refusal;
        if (extra?.agentCalls !== undefined) completed.agentCalls = extra.agentCalls;
        if (extra?.context !== undefined) completed.context = extra.context;
        const provider = cfg.providers[completed.provider];
        if (completed.ok && completed.kind === "messages" && completed.messageId && provider && provider.type !== "anthropic") {
          this.routedMessageIds.delete(completed.messageId);
          this.routedMessageIds.add(completed.messageId);
          // In memory only, bounded independently of the persistent request log.
          if (this.routedMessageIds.size > 10_000) {
            const oldest = this.routedMessageIds.values().next().value;
            if (oldest !== undefined) this.routedMessageIds.delete(oldest);
          }
        }
        // A caller's own key answering says nothing about the pool's accounts or models.
        if (completed.ok && completed.kind === "messages" && numericStatus >= 200 && numericStatus < 300 && extra?.upstreamCalled !== false && !ownKey) {
          this.modelHealth.success(completed.provider, completed.target);
        }
        this.rows.write((row) => this.deps.requests.add(row), completed, loginWatch);
      }
    };

    if (this.draining && isMessages) {
      // Refuse before reading the body: the client (Anthropic SDK) retries 5xx with backoff and
      // honors retry-after; connection: close makes it reconnect, to the relaunched router.
      tag = "DRAIN";
      const msg = JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "ClaudeRipple is restarting; retry" } });
      res.writeHead(503, { "content-type": "application/json", "retry-after": "3", connection: "close", "content-length": String(Buffer.byteLength(msg)) }).end(msg);
      req.resume();
      finish("503", msg.length, "refused during drain (client retries)", false, { resent: true, upstreamCalled: false, refusal: "drain" });
      return;
    }

    // Which terminated host is this request for? Only the Anthropic API host is routed;
    // anything else (claude.ai in picker mode) is passed through, with bootstrap injection.
    const reqHost = (req.headers.host ?? cfg.upstream).split(":")[0]!;
    const isApiHost = reqHost === cfg.upstream;
    const ownKey = isApiHost && isMessages && callerOwnsKey(req.headers);

    // A body nothing here reads or rewrites — an upload or a large post to anything but /v1/messages — is
    // piped to the upstream as it arrives instead of being collected whole first. Only what is large or
    // of unknown length goes this way; the sent-twice paths (a stale socket, a refused credential, a
    // photo resent as text) all need the bytes again, and none of them applies to it: a stale-socket
    // resend is for GET/HEAD/OPTIONS only (§5: a POST is never resent), and the others belong to a
    // routed /v1/messages turn, which is always collected.
    const declaredLength = Number(req.headers["content-length"]);
    // A body that says up front it is over the cap is refused before a byte of it is read or sent, as it
    // was when the whole body was collected first (a 64 MiB+ upload never reached the upstream).
    if (declaredLength > MAX_BODY) {
      finish("-", 0, "body read failed: body too large");
      if (!res.headersSent) res.writeHead(400, { connection: "close" }).end();
      return;
    }
    const streamedBody = !(isApiHost && isMessages) && (method === "POST" || method === "PUT" || method === "PATCH") &&
      (req.headers["transfer-encoding"] !== undefined || declaredLength > STREAM_BODY_MIN);
    let body: Buffer = Buffer.alloc(0);
    if (!streamedBody) {
      try {
        body = await readBody(req);
      } catch (e) {
        finish("-", 0, `body read failed: ${(e as Error).message}`);
        if (!res.headersSent) res.writeHead(400).end();
        return;
      }
    }

    // Route decision: only Messages requests carry a model.
    let json: Record<string, unknown> | null = null;
    let model: unknown;
    if (isApiHost && path.startsWith("/v1/messages")) {
      try {
        json = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
        model = json.model;
      } catch {
        json = null;
      }
    }
    // A request on its own API key is not this router's to route: with no body to read it takes the
    // un-routed path, on its own headers, byte for byte. The model is kept for the log line only.
    if (ownKey) {
      if (typeof model === "string") record.source = model;
      record.stream = json?.stream === true;
      json = null;
    }
    // A phone photo for a Claude app session is named by a line of the person's message. Every such path holds
    // the folder's name, so a request without it costs one scan. Here every target is told, in words, to open
    // the file; a target that takes images is given the picture itself once it is routed (below).
    const photosRoot = this.deps.modPhotosRoot ?? modPhotosRoot();
    const hasPhotoLines = !!json && body.includes(modPhotosFolder(photosRoot));
    if (json && hasPhotoLines && hintModPhotos(json, photosRoot)) body = Buffer.from(JSON.stringify(json));
    const kind: RequestKind = json && isApiHost && path.startsWith("/v1/messages") ? requestKind(json, pathname, method, requestClass) : "turn";
    // A WebSearch arrives as its own request aimed at ANTHROPIC_SMALL_FAST_MODEL, recognised by the
    // forced `web_search` server tool rather than by its model id. Recognise it whether or not a
    // backend is configured: `cfg.webSearch` decides who answers it, but knowing that this is a
    // search is what lets the guard below refuse a provider that cannot run one. Tying the two
    // together meant an unconfigured router could not tell a search from any other turn.
    // `webSearch: "native"` names no backend, so nothing is intercepted for it: `searchBackend` is
    // the object form only, and the native form is read where a refusal would otherwise be written.
    const searchBackend = webSearchBackend(cfg);
    if (json) {
      record.source = record.target = typeof model === "string" ? model : "-";
      record.stream = json.stream === true;
      if (pathname === "/v1/messages") {
        const conversation = requestConversationKey(json, record.session, typeof agentId === "string" ? agentId : undefined);
        if (conversation) record.conversation = conversation;
        // The mod's notification of finished workers has become a turn: this request carries it to the session's
        // model, whichever answers. Its reports are read (workers.ts `submitted`) only once that model took the
        // request: the answer's first success header, whichever provider writes it. The engine accepting the
        // submit was not that (red-team round 2), nor was the request reaching the router (round 3, 2026-12-11:
        // an Esc or a failed upstream before any model had it suppressed the reports for good). An agy route's
        // header goes out before agy has the prompt, so there the adapter marks them, once agy took it in.
        if (!subagent && record.session) {
          const notice = workerNoticeOf(json.messages);
          if (notice) this.readNoticeOnAnswer(res, record.session, notice.jobs, () => record.provider ? { provider: record.provider, model: record.target } : undefined);
        }
        // The Antigravity agent runs in the session's folder. A request names its own (Claude Code
        // 2.1.339's subagents included); for one that names none and says nothing of a worktree, the
        // folder a session's main request names is kept, once per session, whatever model answers it.
        if (!subagent && record.session && !this.sessionDirs.has(record.session) && Object.values(cfg.providers).some((p) => p.type === "antigravity-cli")) {
          const dir = workingDirectory(json.system, json.messages);
          if (dir) {
            this.sessionDirs.set(record.session, dir);
            if (this.sessionDirs.size > 2_000) this.sessionDirs.delete(this.sessionDirs.keys().next().value!);
          }
        }
      }
      if (kind === "auto-mode-classifier") record.purpose = "auto-mode-classifier";
      if (searchBackend && kind === "web-fetch") record.purpose = "web-fetch";
    }
    // Pool affinity must distinguish workers whose injected first 4000 characters are identical.
    // Capture before routing/sanitizing rewrites the prompt; retries use exactly this same identity.
    // Metadata-less side requests retain their shared cache-class key, never a per-request id.
    const cacheRequest = json && Array.isArray(json.messages) ? json as AnthropicRequest : null;
    const sideRequest = cacheRequest && !subagent && !cacheRequest.metadata?.user_id && cacheRequest.messages.length <= 1;
    // A `continue` carries only the new messages, so its own first user message is not the
    // conversation's. Ask the answer it continues which conversation produced it, so the pool
    // stays on the account that holds the server-side thread; an unknown id keeps the old key.
    const continued = cacheRequest ? this.continuedConversation(json!) : undefined;
    const affinity = cacheRequest ? (continued ?? (!sideRequest ? requestConversationKey(json!, record.session, subagent ? agentId : undefined) : undefined)) ?? conversationKey(cacheRequest) : undefined;
    /** Names the account that answers. The current login's email is not set here: the row takes it when written. */
    const setRecordAccount = (ownerId: string): void => {
      record.account = ownerId;
      delete record.accountEmail;
      delete record.borrowedLabel;
    };
    /**
     * The model family a native Claude pool turn is picked and charged under (`fable`, `opus`, …), so
     * one family's spent weekly window rests that family on the account and not the account itself.
     * Set only on the account-pool path; every other provider keeps the whole-credential behaviour.
     */
    let poolScope: string | undefined;
    const recordCredential = (name: string, using: Credential, credentials: readonly Credential[], retry = false, pinned = false): void => {
      // count_tokens is answered locally by the translated adapters: no key was actually sent.
      const type = cfg.providers[name]?.type;
      if (pathname === "/v1/messages/count_tokens" && (type === "openai-compatible" || type === "google" || type === "command-code")) return;
      const label = this.credentialLabel(name, using, credentials);
      // The label of the credential that answered is kept as a snapshot, so the dashboard shows it after
      // the keys are renamed or removed. A lone unnamed key would read `#1` on every row, so it is not kept.
      const named = cfg.providers[name];
      const keyed = !!named && "credentials" in named && (named.credentials?.length ?? 0) > 0;
      if (keyed || credentials.length > 1) record.credential = label;
      else delete record.credential;
      if (using.ownerId) setRecordAccount(using.ownerId);
      // Picked, not awaited: the lookup runs while the turn goes upstream.
      // The email is looked up for the credential that answers, the one whose token this is. A retry onto
      // another credential replaces the watch its refused predecessor started, and a credential that is not
      // the login drops it, so the row names the login that finally answered.
      if (using.ownerId !== "current") {
        loginWatch = undefined;
        loginWatchFor = undefined;
      } else if (loginWatchFor !== using.id) {
        loginWatch = new LoginEmailWatch(() => this.claudeIdentity.identifyWith(using.headers));
        loginWatchFor = using.id;
      }
      const first = this.pool.pick(name, credentials, undefined, poolScope);
      const reason = pinned ? "account-pin" : retry ? "retry" : !first ? "all-unavailable" : first.id !== using.id ? "affinity" : "configured-order";
      // A resting model scope reads beside the state (`ready[fable 3600s]`): the account answers
      // other models, and the log must not say it is cooling.
      const states = this.pool.report(name, credentials).map((row, i) => {
        const resting = poolScope ? Object.entries(this.pool.scopeCooldowns(name, credentials[i]!.id)).map(([scope, seconds]) => `${scope} ${seconds}s`).join(" ") : "";
        return `${this.credentialLabel(name, credentials[i]!, credentials)}:${row.paused ? "paused" : row.state}${resting ? `[${resting}]` : ""}`;
      }).join(", ");
      log.info(`KEY ${name} credential=${label} conversation=${affinity ?? "-"} reason=${reason} candidates=[${states}]`);
    };
    const search = kind === "web-search" ? webSearchQuery(json!) : null;
    let searchAttempted = false;
    const markSearchAttempted = (): void => { searchAttempted = true; };
    /** Why the configured search backend did not answer, for the note a Claude fallback leaves. */
    let searchBackendWhy: string | undefined;
    if (search && searchBackend) {
      // A backend whose provider is already spent (a weekly quota, every key cooling) is not asked:
      // the call would fail the same way, and the next option is what answers the search.
      if (!this.targetUsable(searchBackend, cfg)) {
        searchBackendWhy = `${searchBackend.provider} unusable`;
        log.warn(`web search via ${searchBackend.provider}: provider unusable; not asked`);
      } else {
        const served = await this.serveWebSearch(res, json!, search, searchBackend, record, finish, markSearchAttempted);
        if (served) return;
        searchBackendWhy = `${searchBackend.provider} failed`;
        // Fall through on failure: the ordinary path still answers, and a search that quietly
        // returns nothing is worse than one that costs what it always cost.
      }
    }

    const webFetch = !!searchBackend && kind === "web-fetch";
    let fetchRoute: Resolved | null = null;
    if (webFetch && searchBackend) {
      const settings = searchBackend;
      if (this.targetUsable(settings, cfg)) {
        const ladder = effortLevels(cfg).providers[settings.provider];
        const levels = ladder?.models?.[settings.model] ?? ladder?.default ?? [];
        fetchRoute = {
          ...settings,
          effort: levels.includes("low") ? "low" : undefined,
          tag: `${String(model)}->${settings.model} (web fetch)`,
          kind: "web-fetch",
          asked: String(model),
        };
      } else {
        // The configured reader is spent. Claude answers the page question when it can, rather than
        // the request going back to the slot's own route, which is often that same spent provider.
        const claude = this.claudeLastResort(cfg);
        if (claude) {
          fetchRoute = {
            provider: claude.provider,
            model: claude.model,
            effort: undefined,
            tag: `${String(model)}->${claude.model} (web fetch, Claude last resort)`,
            kind: "web-fetch",
            asked: String(model),
          };
          unwrittenFallbackNote = `fallback to Claude (${settings.provider} unusable)`;
          log.warn(`web fetch via ${settings.provider}: provider unusable; falling back to Claude (${claude.provider}/${claude.model})`);
        } else {
          unwrittenFallbackNote = `web fetch via ${settings.provider} unavailable; original destination fallback`;
          log.warn(`web fetch via ${settings.provider}: provider unusable; leaving the request alone`);
        }
      }
    }
    let compactModel: string | undefined;
    if (kind === "compaction" && method === "POST") {
      record.purpose = "compaction";
      try {
        compactModel = this.compactPicks.take(record.session, subagent, () => readCompactModel(this.deps.home));
      } catch (error) {
        log.warn(`compaction: saved settings unavailable; keeping session model (${(error as Error).message})`);
      }
    }
    type Override = { route: Resolved | null; model: string; label: string; purpose: "web-fetch" | "compaction"; refusal?: string | null };
    const compactDecision = compactModel ? decide(compactModel, {}, cfg, "compaction", true) : null;
    const override: Override | null = compactModel && compactDecision
      ? { ...compactDecision, model: compactModel, label: `compact→${compactModel}`, purpose: "compaction" }
      : fetchRoute ? { route: fetchRoute, model: fetchRoute.model, label: `web fetch via ${fetchRoute.provider}`, purpose: "web-fetch" } : null;
    const safeguardAsk = cfg.autoModeSafeguards === true ? requestedSafeguards(json) : null;
    const safeguardMessages = safeguardAsk ? json?.messages : undefined;
    const originalBody = body;
    const originalJson = override ? structuredClone(json) : null;
    const originalRecord = { ...record };
    const response = res;
    const complete = finish;
    // Both overrides use ordinary adapters and may retry only before a response is committed.
    const run = async (override: Override | null): Promise<void> => {
      const fetchTarget = override?.route ?? null;
      let attemptDone = false;
      const outer = override ? deferErrorResponse(response, () => attemptDone) : response;
      // Auto mode's server-side review, answered here when a routed model produced the turn. `route` is
      // read when the response starts, after every fallback has settled.
      const routedByUs = (): boolean => {
        // Only a configured provider that is not Anthropic's own: a turn that went to Anthropic carries
        // the server's real review, and an unrouted one has no provider to name.
        const provider = record.provider ? cfg.providers[record.provider] : undefined;
        return !!safeguardAsk && !!provider && provider.type !== "anthropic";
      };
      // The client closing before the held tail is written: nobody will read the verdicts.
      const clientGone = new AbortController();
      if (safeguardAsk) response.once("close", () => { if (!response.writableFinished) clientGone.abort(); });
      const res = safeguardAsk
        ? stampResponse(outer, {
          active: routedByUs,
          streaming: json?.stream === true,
          warn: (message) => log.warn(message),
          track: () => {
            this.stampsInFlight++;
            let released = false;
            return () => { if (!released) { released = true; this.stampsInFlight--; } };
          },
          review: async (uses) => {
            const started = Date.now();
            const verdicts = await reviewToolUses(uses, { context: safeguardAsk.context, messages: safeguardMessages, signal: clientGone.signal, warn: (message) => log.warn(message), call: async (stage, system, user, signal) => {
              try {
                return await this.safeguardCall(stage, system, user, signal);
              } catch (error) {
                // The verdict only carries a reason; the cause is here, for "why am I still asked".
                log.warn(`SAFEGUARDS stage ${stage} ${error instanceof SafeguardError ? error.reason : "error"}: ${(error as Error).message}`);
                throw error;
              }
            } });
            const values = Object.values(verdicts);
            const why = new Map<string, number>();
            for (const v of values) if (v.type === "unavailable") why.set(v.reason, (why.get(v.reason) ?? 0) + 1);
            const unavailable = why.size ? ` (${[...why].map(([reason, n]) => `${reason}:${n}`).join(",")})` : "";
            log.info(`SAFEGUARDS ${record.provider ?? "-"}/${record.target ?? "-"} calls=${uses.length} flagged=${values.filter((v) => v.type === "evaluated" && v.outcome === "flagged").length} unavailable=${[...why.values()].reduce((a, b) => a + b, 0)}${unavailable} ${Date.now() - started}ms`);
            return resultsOf(verdicts);
          },
        })
        : outer;
      const finish: typeof complete = (status, bytes, note, failed, extra) => {
        if (attemptDone) return;
        if (override && !response.headersSent && !response.destroyed && !req.aborted && (Number(status) < 200 || Number(status) >= 300 || !Number.isFinite(Number(status)))) {
          attemptDone = true;
          // A later local refusal must not claim that no upstream was called on this request.
          searchAttempted ||= extra?.upstreamCalled !== false;
          const failure = `${override.label}: ${note ?? status}`;
          log.warn(`${failure}; falling back to original destination`);
          if (override.purpose === "compaction") {
            // The failed attempt's own row: written like every row, so a login that answered it keeps its email.
            this.rows.write((row) => this.deps.requests.add(row), { ...record, id: crypto.randomUUID(), at: new Date(t0).toISOString(), ms: Date.now() - t0,
              status: Number.isFinite(Number(status)) ? Number(status) : status, ok: false, note: `${failure}; fallback` }, loginWatch);
          }
          body = originalBody;
          json = structuredClone(originalJson);
          record = { ...originalRecord, purpose: override.purpose };
          observedUsage = undefined;
          observedStopReason = undefined;
          unwrittenFallbackNote = `${failure}; original destination fallback`;
          void run(null).catch((error: Error) => {
            complete("502", 0, `${override.label} fallback error: ${error.message}`);
            if (!response.headersSent) response.writeHead(502).end();
            else response.destroy();
          });
          return;
        }
        if (!override) { complete(status, bytes, note, failed, extra); return; }
        complete(status, bytes, [override.label, note].filter(Boolean).join("; "), failed ?? (!!note || Number(status) >= 400), extra);
      };
      try {
      if (override?.purpose === "compaction" && json && !fetchTarget && !override.refusal) {
        // A native Claude id has no outbound provider: retain the caller's authentication and prompt.
        const [targetModel, effort] = override.model.split("@");
        json.model = targetModel;
        if (effort) json.output_config = { ...(json.output_config as Record<string, unknown> | undefined), effort };
        body = Buffer.from(JSON.stringify(json));
        record.target = targetModel!;
      }
      if (override && json) {
        record.purpose = override.purpose;
      }
      if (override?.purpose === "web-fetch" && json) {
        const output = { ...(json.output_config as Record<string, unknown> | undefined) };
        delete output.effort;
        json.output_config = output;
      }
      // The pool takes an unlisted Claude id (routing.ts `pooled`) only for a model turn on
      // /v1/messages itself, the request that spends a window and must rotate. Not the continue of a
      // turn a vendor answered: that has no marker to route by and the pool has no such thread, so it
      // stays un-routed for the refusal below that makes the CLI resend the turn whole. Not a native
      // web search, which keeps the app's own login (`webSearch: "native"`), and not count_tokens,
      // which spends nothing and must not be refused when every account is paused.
      const poolUnlisted = pathname === "/v1/messages" && kind !== "web-search" && !!json && !continuesTranslatedTurn(json, this.routedMessageIds);
      const decision = override
        ? { route: fetchTarget, refusal: override.refusal ?? null }
        : json ? decide(model, json, cfg, kind, poolUnlisted) : { route: null, refusal: null };
      let resolved = decision.route;
      const ladderKey = subagent && record.session ? `${record.session}:${agentId}` : undefined;
      if (!fetchTarget && subagent && resolved && json) {
        resolved = this.workerFallbacks(resolved, json, cfg, typeof model === "string" ? model : "", ladderKey);
      }

      // A non-Claude model this router cannot route is refused here, by name, instead of being
      // forwarded to Anthropic. `PASS` on such a request answers 404 from Anthropic and looks like
      // "the model vanished" (2026-09-20: an agent file named `deepseek` resolved, through a missing
      // alias, to a model no provider declared — thirty of them came back 404). A native `claude-*`
      // id is deliberately unrouted and must keep passing through (§5).
      if (!resolved && isApiHost && isMessages && json) {
        const reason = decision.refusal;
        if (reason) {
          const payload = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: `ClaudeRipple: ${reason}` } });
          res.writeHead(400, { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) }).end(payload);
          tag = `REFUSE ${String(model)}`;
          record = { ...record, provider: "refused" };
          finish("400", payload.length, `ClaudeRipple: ${reason}`, true, { ...(!searchAttempted ? { upstreamCalled: false as const } : {}), refusal: "unroutable" });
          return;
        }
      }
      // A continue of a turn a translated provider answered carries no marker to route by and would
      // pass through to Anthropic, which has no such thread (404). Refused the way a translated route
      // refuses it, so the CLI resends the whole conversation, marker included, and stays stateless.
      if (!resolved && isApiHost && isMessages && json && continuesTranslatedTurn(json, this.routedMessageIds)) {
        const out = JSON.stringify(THREAD_UNSUPPORTED);
        res.writeHead(400, { "content-type": "application/json", "content-length": String(Buffer.byteLength(out)) }).end(out);
        finish("400", out.length, "continue of a translated turn refused → CLI resends stateless", false, { resent: true, ...(!searchAttempted ? { upstreamCalled: false as const } : {}), refusal: "thread-continue" });
        return;
      }
      // A slot with fallbacks picks its provider before anything is sent, so a primary that is rate
      // limited for the next hour is skipped rather than rediscovered once per request. A distinct
      // prompt refusal can also select one fallback below, but only before any response is written.
      // Claude is the last resort for Claude Code's own small side requests: a request for the
      // `smallFast` slot's model (title, classifier, search, page read) that would go to a spent
      // non-Claude provider is given the native Claude providers as a final fallback. Subagents,
      // main-session turns and a route's own ladder are not touched.
      // Only chooseTarget sees the extra fallbacks: a Google turn handed back unwritten still falls
      // back along the route's own list (`unwrittenFallback`), never to Claude.
      let placed = resolved;
      let claudeLast = false;
      if (resolved && !override && cfg.providers[resolved.provider]?.type !== "anthropic" &&
          isSmallFastSideRequest(cfg, model, json, kind, requestClass, subagent)) {
        const known = new Set((resolved.fallbacks ?? []).map(f => `${f.provider}/${f.model}`));
        const added = claudeLastResortProviders(cfg).filter(provider => !known.has(`${provider}/${CLAUDE_SMALL_MODEL}`))
          .map(provider => ({ provider, model: CLAUDE_SMALL_MODEL }));
        if (added.length) {
          placed = { ...resolved, fallbacks: [...(resolved.fallbacks ?? []), ...added] };
          claudeLast = true;
        }
      }
      const why: { reason?: string } = {};
      // count_tokens on the retired Google ACP route is still answered locally (an estimate) as it
      // always was: the retirement's skip to a fallback would send its body upstream instead.
      const retiredPrimary = placed && cfg.providers[placed.provider] ? providerFor(cfg.providers[placed.provider]!, placed.model) : undefined;
      const countsOnRetired = pathname.startsWith("/v1/messages/count_tokens") && retiredPrimary?.type === "google" && retiredPrimary.auth === "antigravity-acp";
      // What a fallback's window is judged against (issue #207): the request as it arrived, estimated
      // once and only if a fallback with a known window is considered, so a route without fallbacks
      // never serialises its body for it. An unwritten-fallback retry reuses the same figure.
      let tokenEstimate: number | undefined;
      const requestTokens: RequestTokens = () => {
        if (tokenEstimate === undefined && json) tokenEstimate = estimateInputTokens(json as unknown as AnthropicRequest);
        return tokenEstimate;
      };
      let route = placed ? (countsOnRetired ? placed : this.chooseTarget(placed, cfg, log, ladderKey, why, requestTokens)) : null;
      if (resolved?.ladderPick && route && (route.provider !== resolved.provider || route.model !== resolved.model)) {
        unwrittenFallbackNote = `ladder pick=${resolved.ladderPick} fallback ${resolved.provider}/${resolved.model} → ${route.provider}/${route.model}: ${why.reason ?? this.unavailableReason(resolved) ?? "provider_unusable"}`;
      }
      if (claudeLast && resolved && route && route.model === CLAUDE_SMALL_MODEL && route.provider !== resolved.provider &&
          cfg.providers[route.provider]?.type === "anthropic") {
        // The route carried the primary's effort, a word Claude's small model may not know.
        route = { ...route, effort: undefined };
        unwrittenFallbackNote = `fallback to Claude (${resolved.provider} unusable)`;
        log.warn(`${kind}: ${resolved.provider}/${resolved.model} unusable; falling back to Claude (${route.provider}/${route.model})`);
      }
      // The answer to an Antigravity agent's question card going to another model (the person switched
      // models while the card was open): the card's agy turn is withdrawn now, not left waiting for its
      // 30-minute deadline with the conversation locked (§4d-iii "Questions"). Only a real turn does:
      // Claude Code's compaction (it may compact with the card open, the result in its transcript) and
      // its side requests go to their own slots without any model switch.
      const realTurn = kind === "turn" && requestClass !== "auxiliary" && requestClass !== "side_reply";
      if (pathname === "/v1/messages" && json && realTurn && !(route && cfg.providers[route.provider] && providerFor(cfg.providers[route.provider]!, route.model).type === "antigravity-cli")) {
        this.withdrawAgyCards(json);
      }
      /** The request before any target rewrote it, kept only when a Google target may hand the turn back. */
      let pristine: typeof json | undefined;
      const source = typeof model === "string" ? model : "-";
      record = {
        ...record,
        source,
        target: override?.purpose === "compaction" && !fetchTarget ? String(json?.model ?? source) : source,
        // A caller-key request has no body left to read; its flag was taken before it was dropped.
        stream: ownKey ? record.stream : json?.stream === true,
      };
      const requestedEffort = effortOf(json ?? {});
      if (requestedEffort) record.effort = requestedEffort;

      // Only a real Claude Code Messages request may refresh this RAM-only source. A routed one
      // carries the same app login as an un-routed one, and the router answers it with a pool
      // account instead of that login; ignoring it left the login forgotten after 12 h of nothing
      // but routed traffic while it was being used through the pool (issue #123, 2026-11-05). The
      // observation also follows a token refresh or an account switch on the app's next request.
      // Do not inspect it elsewhere: it must never enter logs, RequestLog, picker diagnostics, or admin data.
      if (isApiHost && pathname === "/v1/messages") this.deps.observedClaudeCodeAuth?.observe(req.rawHeaders);

      // A `WebSearch` side request routed to a provider that cannot run the server tool must not be
      // sent. The tool is dropped on every translated path, which leaves "you are an assistant for
      // performing a web search tool use / perform a web search for the query: …" with no tool
      // attached — and a model told to search with nothing to search with narrates a tool call
      // instead. OpenCode Go's DeepSeek answered exactly that, in its own markup, as HTTP 200
      // (measured 2026-09-18), and the session reported the search tool as unresponsive.
      //
      // Say so in the shape the CLI prints. A search that fails visibly can be retried by a human;
      // one that returns prose shaped like an answer cannot.
      if (search && route && json && !runsServerTools(cfg, route.provider)) {
        // A ChatGPT provider has a search of its own — the backend `webSearch` names — so a search
        // routed there is served by it, not refused. Requiring `webSearch` as well refused every
        // search of a `smallFast` slot pointed at Luna while the Clients screen called that provider
        // searchable (2026-10-07: 41 searches failed with nothing on screen to say why). A configured
        // backend on this same provider has already had its try above.
        // The same holds for a plan that searches on another of its endpoints (`anthropicSearch`).
        const own = (cfg.providers[route.provider]?.type === "chatgpt" || searchProviderFor(cfg.providers[route.provider], route.model) !== undefined) &&
          searchBackend?.provider !== route.provider;
        let ownWhy: string | undefined;
        if (own) {
          // A route whose provider is spent is not asked either; the call would fail the same way.
          if (!this.targetUsable(route, cfg)) ownWhy = `${route.provider} unusable`;
          else if (await this.serveWebSearch(res, json, search, { provider: route.provider, model: route.model }, record, finish, markSearchAttempted)) return;
          else ownWhy = `${route.provider} failed`;
        }
        // Nothing of the configured providers could search. Claude runs Anthropic's own `web_search`
        // server tool on its small model, so it is the last resort before refusing: the request keeps
        // its tool and body, only the model changes. Refused as before only when no Claude is usable.
        //
        // `webSearch: "native"` is asked for before that: the user said searches belong to Anthropic,
        // on the app's own login and the model Claude Code asked for, so the request goes on as
        // sent and only the route is dropped — the slot's other requests keep theirs. A model that
        // is not a Claude id would 404 there, so it falls through to the paths below as before.
        const native = webSearchNative(cfg) && typeof json.model === "string" && json.model.startsWith("claude-");
        const claude = native ? null : this.claudeLastResort(cfg);
        if (native) {
          unwrittenFallbackNote = "web search passed to Anthropic (webSearch: native)";
          log.info(`web search passed to Anthropic (webSearch: native): ${route.provider} runs no server tools; ${String(json.model)} sent unchanged`);
          route = null;
          record = { ...record, purpose: "web-search" };
        } else if (claude) {
          const why = [searchBackendWhy, ownWhy ?? (searchBackend?.provider === route.provider ? undefined : `${route.provider} runs no server tools`)]
            .filter(Boolean).join(", ");
          unwrittenFallbackNote = `fallback to Claude (${why})`;
          log.warn(`web search: ${why}; falling back to Claude (${claude.provider}/${claude.model})`);
          route = { provider: claude.provider, model: claude.model, effort: undefined, tag: `${route.asked}->${claude.model} (web search, Claude last resort)`, kind: route.kind, asked: route.asked };
          record = { ...record, purpose: "web-search" };
        } else {
        const blocks = webSearchErrorBlocks(search, "unavailable");
        const model = typeof json.model === "string" ? json.model : "unknown";
        const wantStream = json.stream === true;
        const payload = wantStream ? webSearchSse(model, blocks, 0) : JSON.stringify(webSearchMessage(model, blocks, 0));
        res.writeHead(200, wantStream
          ? { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" }
          : { "content-type": "application/json" }).end(payload);
        log.warn(`web search: ${route.provider} cannot run server tools and no webSearch backend is configured; refused rather than answered with invented results`);
        record = { ...record, target: route.model, provider: route.provider, purpose: "web-search" };
        finish("200", Buffer.byteLength(payload), `web search refused: ${route.provider} runs no server tools`, false, { ...(!searchAttempted ? { upstreamCalled: false as const } : {}), refusal: "web-search-unsupported" });
        return;
        }
      }

      let compatCaps: ReturnType<typeof resolveCompatibleCaps> | undefined;
      let compatChanges: string[] = [];
      /** The credential this attempt is using, and so the one a failure is charged to. */
      let chosen: Credential | null = null;
      let credentialCandidates: readonly Credential[] = [];
      let penalised: { provider: string; id: string } | null = null;
      /** This attempt goes out on the app's own Claude login rather than a pool credential. */
      let ownLogin = false;
      /** This attempt goes out on a native Claude account-pool credential, so its answer names a thread. */
      let poolAnswer = false;
      /** The route this attempt's native answer is remembered under, for a later `continue` of its thread. */
      let threadRoute: ThreadEffort | undefined;
      let target: { protocol: "http:" | "https:"; host: string; port: number; agent: http.Agent | https.Agent; extraHeaders: Record<string, string>; basePath?: string; dropClientAuth?: boolean; dropHeaders?: Set<string>; dropHeaderPrefixes?: string[] };
      // Re-enter only for the one unwritten Google turn (prompt refusal or no model capacity). Each target sees the original
      // request, not the primary's rewritten effort, stripped thread, or translated body.
      for (;;) {
        if (pristine) json = structuredClone(pristine);
        if (route && json) {
          record = { ...record, target: route.model, provider: route.provider };
          delete record.effort;
          delete record.credential;
          delete record.account;
          delete record.accountEmail;
          delete record.borrowedLabel;
          // The email watch belongs to the attempt that answers: a new route starts without the last one's.
          loginWatch = undefined;
          loginWatchFor = undefined;
          const configured = cfg.providers[route.provider];
          if (!configured) {
            finish("500", 0, `unknown provider ${route.provider}`, true, { ...(!searchAttempted ? { upstreamCalled: false as const } : {}), refusal: "unknown-provider" });
            res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: { type: "clauderipple_config", message: `unknown provider ${route.provider}` } }));
            return;
          }
          // A model may speak another wire than the rest of its provider: one subscription serving
          // several protocols is one provider, and this is where the model's own shape is folded in so
          // the branches below pick the adapter it actually needs.
          const provider = providerFor(configured, route.model);
          // Translators scope reasoning themselves. A native/compatible fallback cannot validate
          // the original provider's opaque signatures, whether selected by a ladder or a route.
          if (provider.type === "anthropic-compatible" || provider.type === "anthropic") {
            const targetProvider = route.provider;
            if (resolved && (targetProvider !== resolved.provider || route.model !== resolved.model)) {
              dropForeignThinking(json, targetProvider !== resolved.provider
                ? block => this.thinkingOrigins.owns(targetProvider, block) : undefined);
            } else {
              this.thinkingOrigins.dropKnownForeign(json, targetProvider);
            }
          }
          // Only the Google adapter and the Antigravity agent can return a turn unwritten, so only they pay for the copy.
          if (!pristine && (provider.type === "google" || provider.type === "antigravity-cli")) pristine = structuredClone(json);
          // Anthropic stores a thread's `output_config` and refuses a `continue` whose own differs
          // (400 "differing field(s): output_config"). A continue carries only its delta, so a
          // `[[ripple: x@xhigh]]` marker in the task prompt is not there to be read and the model
          // id's own `@high` decided instead: every turn of such a worker was refused and replayed
          // whole (579 times, 2026-11-13..19, Workflow agents on claude-opus-5-5). A continue of a
          // thread whose effort a marker set repeats the effort its previous answer was sent with.
          // Only the marker's: an effort the configuration decided follows the configuration, so a
          // changed setting still reaches the thread as it would without the router.
          threadRoute = undefined;
          const threaded = provider.type === "anthropic" && !override;
          const clientEffort = threaded ? effortOf(json) : undefined;
          rewriteBody(json, route, cfg.effortClamp);
          if (threaded) {
            const kept = this.continuedEffort(json, route, clientEffort, log);
            threadRoute = {
              asked: route.asked, provider: route.provider, model: route.model,
              // After the clamp: the value on the wire is what the thread stores and must see again.
              effort: effortOf(json),
              clientEffort,
              // Routing says whether the marker chose the effort; equal values do not (a slot ignores
              // a marker that happens to name its own effort).
              marked: kept !== undefined || route.effortFromMarker === true,
            };
          }
          if (provider.type === "chatgpt") {
            const td = threadDecision(json);
            if (td === "refuse") {
              const out = JSON.stringify(THREAD_UNSUPPORTED);
              res.writeHead(400, { "content-type": "application/json", "content-length": String(Buffer.byteLength(out)) }).end(out);
              finish("400", out.length, "thread continue refused → CLI resends stateless", false, { resent: true, ...(!searchAttempted ? { upstreamCalled: false as const } : {}), refusal: "thread-continue" });
              return;
            }
            if (td === "strip") stripThreadFields(json);
            const routeEffort = effortOf(json);
            if (routeEffort) record.effort = routeEffort;
            tag = `CHATGPT ${route.tag} effort=${routeEffort ?? "-"}`;
            try {
              // The adapter reports each account's outcome to the shared pool itself, so a slot pointing
              // here fails over once every account is out (chooseTarget asks the adapter).
              const o = await this.chatgpt(route.provider, provider).handle(req, res, path, json as unknown as AnthropicRequest, route.model, effortOf(json), { subagent, imageHint: imageLine(adminPort(cfg)), kind: route.kind, ...(route.accountPin ? { accountPin: route.accountPin } : {}) });
              if (!path.startsWith("/v1/messages/count_tokens")) this.providerHealth.observe(route.provider, o.status, o.exhaustion);
              finish(String(o.status), o.bytes, o.note, o.status >= 400, { ...o, ...(searchAttempted ? { upstreamCalled: undefined } : {}) });
            } catch (e) {
              finish("-", 0, `chatgpt error ${(e as NodeJS.ErrnoException).code ?? ""} ${(e as Error).message}`);
              if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "api_error", message: (e as Error).message } }));
              else res.destroy();
            }
            return;
          }
          if (provider.type === "openai-compatible") {
            const td = threadDecision(json);
            if (td === "refuse") {
              const out = JSON.stringify(THREAD_UNSUPPORTED);
              res.writeHead(400, { "content-type": "application/json", "content-length": String(Buffer.byteLength(out)) }).end(out);
              finish("400", out.length, "thread continue refused → CLI resends stateless", false, { resent: true, ...(!searchAttempted ? { upstreamCalled: false as const } : {}), refusal: "thread-continue" });
              return;
            }
            if (td === "strip") stripThreadFields(json);
            const routeEffort = effortOf(json);
            if (routeEffort) record.effort = routeEffort;
            tag = `OPENAI ${route.tag} wire=${provider.wire ?? "chat"} effort=${routeEffort ?? "-"}`;
            const credentials = this.credentialsOf(route.provider, provider);
            if (credentials.length === 0) {
              const out = JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "모든 API 키가 일시 중지되어 있습니다." } });
              res.writeHead(503, { "content-type": "application/json" }).end(out);
              finish("503", out.length, "all credentials paused", false, { upstreamCalled: false });
              return;
            }
            let using = this.pool.pick(route.provider, credentials, affinity) ?? credentials[0]!;
            recordCredential(route.provider, using, credentials);
            const tried = new Set([using.id]);
            const poolName = route.provider;
            const next = credentials.length > 1 ? (status: number, retryAfter: number | undefined, body: string): Record<string, string> | null => {
              if (!classify(status, undefined, body).retryable) return null;
              const candidate = this.pool.pick(poolName, credentials.filter((c) => !tried.has(c.id)), affinity);
              if (!candidate) return null;
              chargeCredential(poolName, using.id, status, retryAfter, body);
              log.info(`RETRY ${poolName}: ${this.credentialLabel(poolName, using, credentials)} answered ${status}, trying ${this.credentialLabel(poolName, candidate, credentials)}`);
              using = candidate;
              recordCredential(poolName, using, credentials, true);
              tried.add(using.id);
              return using.headers;
            } : undefined;
            try {
              const o = await this.openai(route.provider, provider).handle(req, res, path, json as unknown as AnthropicRequest, route.model, routeEffort, { headers: using.headers, ...(next ? { next } : {}) }, { kind: route.kind });
              if (o.status >= 400) chargeCredential(poolName, using.id, o.upstreamStatus ?? o.status, o.retryAfterMs, o.errorBody);
              else if (o.status > 0) creditCredential(poolName, using.id);
              if (!path.startsWith("/v1/messages/count_tokens")) {
                this.providerHealth.observe(route.provider, o.status, o.exhaustion);
                this.modelHealth.observe(route.provider, route.model, o.modelUnavailable);
              }
              finish(String(o.status), o.bytes, o.note, o.status >= 400, { ...o, ...(searchAttempted ? { upstreamCalled: undefined } : {}) });
            } catch (e) {
              if (!res.destroyed && !req.aborted) chargeCredential(poolName, using.id, 0);
              finish("-", 0, `openai error ${(e as NodeJS.ErrnoException).code ?? ""} ${(e as Error).message}`);
              if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "api_error", message: (e as Error).message } }));
              else res.destroy();
            }
            return;
          }
          if (provider.type === "google" && provider.auth === "antigravity-acp" && !path.startsWith("/v1/messages/count_tokens")) {
            // Retired (ARCHITECTURE §4d-iv): Google refuses Claude Code's system prompt in agy's system
            // position, so this route sends nothing to agy. Every turn is declined unwritten, at no cost
            // to the request's one fallback, so a slot's fallback or a ladder's next rung takes it.
            const message = "Antigravity CLI (ACP) is retired: Google refuses Claude Code's prompt there. Use the Antigravity agent connection.";
            const out = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } });
            tag = `ACP-RETIRED ${route.tag}`;
            unwrittenTried.add(triedKey(route));
            const fallback = resolved && !res.headersSent && !res.destroyed ? this.unwrittenFallback(resolved, route, cfg, "capacity", unwrittenTried, { log, tokens: requestTokens }) : null;
            if (fallback) {
              unwrittenFallbackNote = `ACP retired; fallback ${route.provider}/${route.model} → ${fallback.provider}/${fallback.model}`;
              log.info(`FAILOVER ${unwrittenFallbackNote}`);
              route = fallback;
              continue;
            }
            res.writeHead(400, { "content-type": "application/json", "content-length": String(Buffer.byteLength(out)) }).end(out);
            finish("400", Buffer.byteLength(out), message, true, { ...(!searchAttempted ? { upstreamCalled: false as const } : {}), refusal: "unroutable" });
            return;
          }
          if (provider.type === "google") {
            // Google holds no server-side thread either, so a `continue` is refused as it is for the
            // other translated providers; the CLI resends the turn with the full history.
            const td = threadDecision(json);
            if (td === "refuse") {
              const out = JSON.stringify(THREAD_UNSUPPORTED);
              res.writeHead(400, { "content-type": "application/json", "content-length": String(Buffer.byteLength(out)) }).end(out);
              finish("400", out.length, "thread continue refused → CLI resends stateless", false, { resent: true, ...(!searchAttempted ? { upstreamCalled: false as const } : {}), refusal: "thread-continue" });
              return;
            }
            if (td === "strip") stripThreadFields(json);
            const routeEffort = effortOf(json);
            if (routeEffort) record.effort = routeEffort;
            tag = `GOOGLE ${route.tag} effort=${routeEffort ?? "-"}`;
            // The api-key wire takes its key from the provider's pool like every other translated
            // wire: folding a relay's Gemini model into a `google` provider used to leave only its
            // first key, so a spent key answered 429 to every turn, with no failover and no
            // `credential` in the log (#112). The antigravity accounts are the adapter's own pool
            // and rotate inside it, exactly as before.
            const credentials = provider.auth === "api-key" ? this.credentialsOf(route.provider, provider) : [];
            if (provider.auth === "api-key" && credentials.length === 0) {
              const out = JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "모든 API 키가 일시 중지되어 있습니다." } });
              res.writeHead(503, { "content-type": "application/json" }).end(out);
              finish("503", out.length, "all credentials paused", false, { upstreamCalled: false });
              return;
            }
            const poolName = route.provider;
            let using = provider.auth === "api-key" ? this.pool.pick(poolName, credentials, affinity) ?? credentials[0]! : null;
            if (using) recordCredential(poolName, using, credentials);
            const tried = new Set(using ? [using.id] : []);
            // Nothing has reached the client here yet, so a refusal another key could answer is asked
            // again inside the turn instead of being handed to the user to retry by hand.
            // Google can reject a key with HTTP 400. Only structured auth evidence makes that
            // a credential refusal; an ordinary invalid request must never walk the pool.
            const poolStatus = (status: number, body: string): number => status === 400 && googleKeyRejected(status, body) ? 401 : status;
            const next = using && credentials.length > 1 ? (status: number, retryAfter: number | undefined, body: string): Record<string, string> | null => {
              const judgedStatus = poolStatus(status, body);
              if (!classify(judgedStatus, undefined, body).retryable) return null;
              const current = using!;
              const candidate = this.pool.pick(poolName, credentials.filter((c) => !tried.has(c.id)), affinity);
              if (!candidate) return null;
              chargeCredential(poolName, current.id, judgedStatus, retryAfter, body);
              log.info(`RETRY ${poolName}: ${this.credentialLabel(poolName, current, credentials)} answered ${status}, trying ${this.credentialLabel(poolName, candidate, credentials)}`);
              using = candidate;
              recordCredential(poolName, candidate, credentials, true);
              tried.add(candidate.id);
              return candidate.headers;
            } : undefined;
            try {
              const o = await this.google(route.provider, provider).handle(req, res, path, json as unknown as AnthropicRequest, route.model, routeEffort, using ? { headers: provider.credentials?.length ? using.headers : {}, ...(next ? { next } : {}) } : undefined, { kind: route.kind, ...(record.conversation ? { conversation: record.conversation } : {}), ...(route.accountPin ? { accountPin: route.accountPin } : {}) });
              if (o.kind === "rate-limited") {
                // The local ACP agent's limit is the provider's: charge it as any answer is, so later
                // turns start on the fallback, and let this turn take that fallback too while nothing
                // has been written.
                // Not when the refusal is this request's content (agy's give-up notice): that rests
                // nothing, or a sibling model of this provider on the ladder is skipped untried.
                if (!o.requestSpecific) {
                  chargeCredential(poolName, "default", o.status, o.retryAfterMs);
                  this.providerHealth.observe(route.provider, o.status, o.exhaustion);
                }
                const alreadyRetried = unwrittenSeen;
                unwrittenSeen = true;
                unwrittenTried.add(triedKey(route));
                if (res.destroyed || res.writableEnded || res.headersSent) {
                  finish("0", 0, "client closed before quota fallback", true);
                  if (!res.destroyed && !res.writableEnded) res.destroy();
                  return;
                }
                const fallback = !alreadyRetried && resolved ? this.unwrittenFallback(resolved, route, cfg, "quota", unwrittenTried, { log, tokens: requestTokens }) : null;
                if (fallback) {
                  unwrittenFallbackNote = `${o.note}; fallback ${route.provider}/${route.model} → ${fallback.provider}/${fallback.model}`;
                  log.info(`FAILOVER ${unwrittenFallbackNote}`);
                  route = fallback;
                  continue;
                }
                res.writeHead(o.status, { "content-type": "application/json", ...o.headers }).end(o.errorBody);
                finish(String(o.status), Buffer.byteLength(o.errorBody), o.note, true);
                return;
              }
              if (o.kind === "prompt-incompatible" || o.kind === "model-capacity") {
                const why = o.kind === "prompt-incompatible" ? "prompt" : "capacity";
                const alreadyRetried = unwrittenSeen;
                unwrittenSeen = true;
                unwrittenTried.add(triedKey(route));
                if (res.destroyed || res.writableEnded || res.headersSent) {
                  finish("0", 0, `client closed before ${why} fallback`, true);
                  if (!res.destroyed && !res.writableEnded) res.destroy();
                  return;
                }
                const fallback = !alreadyRetried && resolved
                  ? this.unwrittenFallback(resolved, route, cfg, why, unwrittenTried, { log, tokens: requestTokens }) : null;
                if (fallback) {
                  unwrittenFallbackNote = `${o.note}; fallback ${route.provider}/${route.model} → ${fallback.provider}/${fallback.model}`;
                  log.info(`FAILOVER ${unwrittenFallbackNote}`);
                  route = fallback;
                  continue;
                }
                // Neither is about the account or the provider (a refusal is request-specific, missing
                // capacity is the model's on Google's side): neither cool nor mark success.
                res.writeHead(o.status, { "content-type": "application/json" }).end(o.errorBody);
                finish(String(o.status), Buffer.byteLength(o.errorBody), o.note, true, { ...(o.account ? { account: o.account } : {}), ...(o.kind === "prompt-incompatible" ? { refusal: "prompt-incompatible" as const } : {}) });
                return;
              }
              // The answer is charged to the key that actually produced it, which after a retry is a
              // later one than the turn started on.
              if (using) {
                if (o.status >= 400) chargeCredential(poolName, using.id, poolStatus(o.upstreamStatus ?? o.status, o.errorBody ?? ""), o.retryAfterMs, o.errorBody);
                else if (o.status > 0) creditCredential(poolName, using.id);
              } else if (provider.auth === "antigravity-acp") {
                // agy owns its login. A fresh external sign-in can recover without a config edit.
                if (o.status >= 400) { if (!o.requestSpecific) chargeCredential(poolName, "default", o.status === 401 ? 403 : o.status, o.retryAfterMs); }
                else if (o.status > 0) creditCredential(poolName, "default");
              } else if (o.status !== 0 || !res.destroyed) {
                // A caller cancelling its stream is not a connection failure on the provider.
                noteOutcome(route.provider, o.status);
              }
              if (!path.startsWith("/v1/messages/count_tokens")) {
                this.providerHealth.observe(route.provider, o.status, o.exhaustion);
                this.modelHealth.observe(route.provider, route.model, o.modelUnavailable);
              }
              finish(String(o.status), o.bytes, o.note, o.status >= 400, { ...o, ...(searchAttempted ? { upstreamCalled: undefined } : {}) });
            } catch (e) {
              if (using) chargeCredential(poolName, using.id, 0);
              else noteOutcome(route.provider, 0);
              finish("-", 0, `google error ${(e as NodeJS.ErrnoException).code ?? ""} ${(e as Error).message}`);
              if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "api_error", message: (e as Error).message } }));
              else res.destroy();
            }
            return;
          }
          if (provider.type === "antigravity-cli") {
            // The Antigravity agent (ARCHITECTURE §4d-iii): the main session's and a subagent's turns
            // alike become one user message to the unmodified agy agent over ACP, answered as streamed
            // text. Claude Code's side requests are not turns of an agent and are declined unwritten,
            // so the slot's fallback or the ladder's next rung takes them, else the small/fast slot.
            const counting = path.startsWith("/v1/messages/count_tokens");
            // Claude Code checks a model before a session switches to it: `max_tokens: 1`, one short
            // message, no tools (querySource `model_validation`, CLI 2.1.335; the quota check has the same
            // shape). Declined as a side request it failed the switch with this 400 (2026-12-09, an
            // existing session could not change to Gemini 4 Neon). Starting agy for one token would take
            // seconds and spend quota for nothing, so the router answers it: one token, `max_tokens`.
            if (!counting && json.max_tokens === 1 && !(Array.isArray(json.tools) && json.tools.length > 0) && Array.isArray(json.messages) && json.messages.length <= 1) {
              const id = `msg_${crypto.randomUUID().replace(/-/g, "")}`;
              const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
              const message = { id, type: "message", role: "assistant", model, content: [{ type: "text", text: "." }], stop_reason: "max_tokens", stop_sequence: null, usage };
              let out: string;
              if (json.stream === true) {
                const ev = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
                out = ev("message_start", { type: "message_start", message: { ...message, content: [], stop_reason: null } })
                  + ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })
                  + ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "." } })
                  + ev("content_block_stop", { type: "content_block_stop", index: 0 })
                  + ev("message_delta", { type: "message_delta", delta: { stop_reason: "max_tokens", stop_sequence: null }, usage: { output_tokens: 1 } })
                  + ev("message_stop", { type: "message_stop" });
                res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" }).end(out);
              } else {
                out = JSON.stringify(message);
                res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(out)) }).end(out);
              }
              tag = `AGY ${route.tag} effort=-`;
              finish("200", Buffer.byteLength(out), "model check answered by the router; agy not started", false, { upstreamCalled: false as const });
              return;
            }
            const side = !counting && route.kind === "turn" &&
              (requestClass === "auxiliary" || requestClass === "side_reply" || isSmallFastSideRequest(cfg, model, json, kind, requestClass, subagent));
            // Claude Code's title request for a main session agy has already named (agy sends its own
            // title about a second into the first prompt): answered with that title, as the JSON the
            // request asks for, instead of a side model naming the session from its transcript. With no
            // title from agy (yet), it goes on as any side request.
            if (side && !subagent && record.session && isTitleRequest(json)) {
              const title = await this.antigravityAgent(route.provider, provider).titleFor(record.session, AGY_TITLE_WAIT_MS);
              if (title && !res.headersSent && !res.destroyed) {
                const bytes = writeLocalAnswer(res, model, JSON.stringify({ title }), json.stream === true);
                tag = `AGY ${route.tag} effort=-`;
                finish("200", bytes, "session title answered with Antigravity's own title; agy not asked", false, { upstreamCalled: false as const });
                return;
              }
            }
            const refusal = counting ? undefined
              : route.kind !== "turn" && route.kind !== "compaction" ? `ClaudeRipple: ${route.provider} (Antigravity agent) is an agent, not a completion model, and does not answer Claude Code's ${route.kind} requests. Point that slot at another model.`
              : side ? `ClaudeRipple: ${route.provider} (Antigravity agent) is an agent, not a completion model, and does not answer Claude Code's side requests (titles, summaries, suggestions). Point the small/fast slot at another model.`
              : undefined;
            // agy keeps the conversation itself; Claude Code's own thread is not ours, so a `continue`
            // is refused as on the translated providers and the CLI resends the turn whole.
            const td = refusal ? "none" : threadDecision(json);
            if (td === "refuse") {
              const out = JSON.stringify(THREAD_UNSUPPORTED);
              res.writeHead(400, { "content-type": "application/json", "content-length": String(Buffer.byteLength(out)) }).end(out);
              finish("400", out.length, "thread continue refused → CLI resends stateless", false, { resent: true, ...(!searchAttempted ? { upstreamCalled: false as const } : {}), refusal: "thread-continue" });
              return;
            }
            if (td === "strip") stripThreadFields(json);
            const routeEffort = effortOf(json);
            if (routeEffort) record.effort = routeEffort;
            tag = `${refusal ? "AGY-REFUSE" : "AGY"} ${route.tag} effort=${routeEffort ?? "-"}`;
            const agyProvider = route.provider;
            try {
              const declined = (message: string): AgyOutcome => {
                const body = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } });
                return { status: 400, bytes: 0, note: message, declined: true, unwritten: { status: 400, body, headers: { "content-type": "application/json" } } };
              };
              const o: AgyOutcome = refusal ? declined(refusal) : await this.antigravityAgent(route.provider, provider).handle(res, path, json, route.model, routeEffort, {
                ...(record.session ? { session: record.session } : {}),
                ...(subagent ? { agentId: agentId as string } : {}),
                ...(record.conversation ? { conversation: record.conversation } : {}),
                ...(route.kind === "compaction" ? { compaction: true } : {}),
                ...(record.session && !subagent && this.permissionModeOf(record.session) ? { permissionMode: this.permissionModeOf(record.session)! } : {}),
                // Bypass counts only on the report made for this very request (never a worker's).
                ...(record.session && !subagent && this.bypassReported(record.session) ? { bypassReported: true as const } : {}),
                ...(record.session && !subagent && this.modTurnOf(record.session) ? { turnId: this.modTurnOf(record.session)! } : {}),
                ...(record.session ? (() => {
                  // A session whose requests no longer carry the environment block (rewound to its start)
                  // and that the router has not seen since it restarted: its own transcript names its folder.
                  let dir = this.sessionDirs.get(record.session);
                  if (!dir && !subagent) {
                    dir = transcriptCwd(record.session, this.deps.claudeHome);
                    if (dir) this.sessionDirs.set(record.session, dir);
                  }
                  return dir ? { sessionCwd: dir } : {};
                })() : {}),
                // Each model call agy finishes is a row of its own as it happens, like a Claude or GPT
                // session's requests; the turn's row (written by `finish`) then carries no tokens of them.
                ...(isLoggedRequest ? { onCall: (call: AgyCall) => this.deps.requests.add(callRecord(record, call, crypto.randomUUID())) } : {}),
              });
              // 400 is a request this provider cannot take (no task text, no working directory): not
              // the provider's health; nor is agy's give-up notice, which is this request's content.
              if (!counting && o.modelUnavailable) {
                // One model's quota is spent ("on this model"): that model rests, and the connection's
                // other models — Claude beside Gemini — keep answering. Neither the provider-wide
                // exhaustion nor the pool's cooldown hears it, since both rest every model.
                this.modelHealth.observe(route.provider, route.model, o.modelUnavailable);
              } else if (!counting && o.status > 0 && o.status !== 400 && !o.requestSpecific) {
                this.providerHealth.observe(route.provider, o.status, o.exhaustion);
                noteOutcome(route.provider, o.status);
              }
              if (o.unwritten) {
                // Not signed in, quota spent, agy missing: nothing ran and nothing was written, so the
                // route's own fallbacks (a worker ladder's next rung) may take the turn, once. A decline
                // (a tool loop, no task text, a side request: agy never ran) says nothing about any
                // provider and costs that one fallback nothing, so a ladder walks on past it.
                unwrittenTried.add(triedKey(route));
                const fallback = (o.declined || !unwrittenSeen) && resolved && !res.headersSent && !res.destroyed
                  ? this.unwrittenFallback(resolved, route, cfg, "capacity", unwrittenTried, { log, tokens: requestTokens }) : null;
                if (!o.declined) unwrittenSeen = true;
                if (fallback) {
                  unwrittenFallbackNote = `${o.note}; fallback ${route.provider}/${route.model} → ${fallback.provider}/${fallback.model}`;
                  log.info(`FAILOVER ${unwrittenFallbackNote}`);
                  route = fallback;
                  continue;
                }
                // A side request the agent declined, for a Claude model a link (Model Links) sent here:
                // its title, summary or classifier goes where that Claude model goes without the link
                // (the Claude pool, or the app's own login) rather than failing with this 400.
                const claudeOwn = refusal && !override && json && !res.headersSent && !res.destroyed
                  ? this.claudeWithoutLink(model, pristine ?? json, cfg, kind, poolUnlisted) : undefined;
                if (claudeOwn) {
                  unwrittenFallbackNote = `${o.note}; ${String(model)} answered as Claude without its link (${claudeOwn.route ? `${claudeOwn.route.provider}/${claudeOwn.route.model}` : "passthrough"})`;
                  log.info(`FAILOVER ${unwrittenFallbackNote}`);
                  route = claudeOwn.route;
                  if (!route) record = { ...record, target: String(model), provider: "anthropic" };
                  continue;
                }
                // Any other side request the agent declined (the titles, suggestions and summaries
                // Claude Code asks of the session's own model after each turn) goes to the small/fast
                // slot's model, the model the user chose for exactly these. Failing it turned the mod
                // band red after every turn of an agent session (2026-12-09). Once per request; a slot
                // that is itself an Antigravity agent model, or one already tried, keeps the 400.
                const slot = side && !slotTaken && !override && json && resolved && !res.headersSent && !res.destroyed
                  ? this.sideRequestSlot(cfg, log, unwrittenTried, poolUnlisted) : undefined;
                if (slot && resolved) {
                  slotTaken = true;
                  unwrittenFallbackNote = `side request declined by the Antigravity agent; small/fast slot ${slot.route ? `${slot.route.provider}/${slot.route.model}` : `${slot.model} (passthrough)`}`;
                  log.info(`FAILOVER ${unwrittenFallbackNote}`);
                  // The slot's own fallbacks join the route's list, so a slot target that hands the
                  // request back unwritten still has the rest of its slot to go to.
                  if (slot.fallbacks.length) resolved = { ...resolved, fallbacks: [...(resolved.fallbacks ?? []), ...slot.fallbacks] };
                  // The request names the slot's model from here on; a passthrough sends these bytes.
                  if (pristine) pristine.model = slot.model;
                  route = slot.route;
                  if (!route) {
                    body = Buffer.from(JSON.stringify(pristine ?? { ...json, model: slot.model }));
                    record = { ...record, target: slot.model, provider: "anthropic" };
                  }
                  continue;
                }
                if (!res.headersSent && !res.destroyed) {
                  res.writeHead(o.unwritten.status, { ...o.unwritten.headers, "content-length": String(Buffer.byteLength(o.unwritten.body)) }).end(o.unwritten.body);
                }
                finish(String(o.status), Buffer.byteLength(o.unwritten.body), o.note, true, refusal ? { ...(!searchAttempted ? { upstreamCalled: false as const } : {}), refusal: "unroutable" } : undefined);
                return;
              }
              finish(String(o.status), o.bytes, o.note, o.status >= 400 || o.status === 0, { ...(o.usage ? { usage: o.usage } : {}), ...(o.stopReason ? { stopReason: o.stopReason } : {}), ...(o.messageId ? { messageId: o.messageId } : {}), ...(o.calls ? { agentCalls: o.calls } : {}), ...(o.context !== undefined ? { context: o.context } : {}) });
            } catch (e) {
              noteOutcome(agyProvider, 0);
              finish("-", 0, `agy error ${(e as NodeJS.ErrnoException).code ?? ""} ${(e as Error).message}`);
              if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "api_error", message: (e as Error).message } }));
              else res.destroy();
            }
            return;
          }
          if (provider.type === "command-code") {
            const td = threadDecision(json);
            if (td === "refuse") {
              const out = JSON.stringify(THREAD_UNSUPPORTED);
              res.writeHead(400, { "content-type": "application/json", "content-length": String(Buffer.byteLength(out)) }).end(out);
              finish("400", out.length, "thread continue refused → CLI resends stateless", false, { resent: true, ...(!searchAttempted ? { upstreamCalled: false as const } : {}), refusal: "thread-continue" });
              return;
            }
            if (td === "strip") stripThreadFields(json);
            record = { ...record, target: route.model, provider: route.provider };
            // The effort either transport sends: the route's, clamped to this model's saved ladder.
            const routeEffort = commandCodeEffort(effortOf(json), provider, route.model);
            if (routeEffort) record.effort = routeEffort;
            else delete record.effort;
            const mode = provider.transport === "cli" ? "cli" : provider.transport === "api" ? "api" : "provider";
            tag = `COMMAND CODE ${route.tag} mode=${mode} effort=${routeEffort ?? "-"}`;
            try {
              const o = await handleCommandCode(req, res, path, json as unknown as AnthropicRequest, route.model, route.provider, provider, log, route.kind);
              if (o.status >= 400) {
                chargeCredential(route.provider, "default", o.upstreamStatus ?? o.status, o.retryAfterMs, o.errorBody);
              } else if (o.status > 0) {
                creditCredential(route.provider, "default");
              }
              if (!path.startsWith("/v1/messages/count_tokens")) {
                this.providerHealth.observe(route.provider, o.status, o.exhaustion);
                this.modelHealth.observe(route.provider, route.model, o.modelUnavailable);
              }
              finish(String(o.status), o.bytes, o.note, o.status >= 400, { ...o, ...(searchAttempted ? { upstreamCalled: undefined } : {}) });
            } catch (error) {
              if (!res.destroyed && !req.aborted) noteOutcome(route.provider, 0);
              const out = JSON.stringify({ type: "error", error: { type: "api_error", message: "ClaudeRipple could not prepare the Command Code request." } });
              if (!res.headersSent && !res.destroyed) res.writeHead(502, { "content-type": "application/json" }).end(out);
              else if (!res.destroyed) res.destroy();
              finish("502", out.length, `command-code request: ${(error as Error).name}`, true, { upstreamCalled: false });
            }
            return;
          }
          if (provider.type === "grok") {
            // The chat proxy keeps no server-side thread, so a `continue` is refused like on the other
            // translated providers and the CLI resends the turn with the full history.
            const td = threadDecision(json);
            if (td === "refuse") {
              const out = JSON.stringify(THREAD_UNSUPPORTED);
              res.writeHead(400, { "content-type": "application/json", "content-length": String(Buffer.byteLength(out)) }).end(out);
              finish("400", out.length, "thread continue refused → CLI resends stateless", false, { resent: true });
              return;
            }
            if (td === "strip") stripThreadFields(json);
            record = { ...record, target: route.model, provider: route.provider };
            const routeEffort = effortOf(json);
            if (routeEffort) record.effort = routeEffort;
            tag = `GROK ${route.tag} effort=${routeEffort ?? "-"}`;
            try {
              const o = await this.grok(route.provider, provider).handle(req, res, path, json as unknown as AnthropicRequest, route.model, routeEffort, { kind: route.kind });
              noteOutcome(route.provider, o.status);
              finish(String(o.status), o.bytes, o.note, o.status >= 400, { ...(o.usage ? { usage: o.usage } : {}), ...(o.stopReason ? { stopReason: o.stopReason } : {}) });
            } catch (e) {
              noteOutcome(route.provider, 0);
              finish("-", 0, `grok error ${(e as NodeJS.ErrnoException).code ?? ""} ${(e as Error).message}`);
              if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "api_error", message: (e as Error).message } }));
              else res.destroy();
            }
            return;
          }
          if (provider.type === "anthropic") {
            if (!isTargetProvider(provider)) {
              finish("400", 0, "native Anthropic provider is available through OpenAI ingress only", false);
              res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { type: "invalid_request_error", message: "native Anthropic provider is available through OpenAI ingress only" } }));
              return;
            }
            // Native Messages need no translation. Only authentication changes, so server-side threads,
            // prompt caching, beta features and the client's exact tool contract remain first-party.
            if (provider.auth === "api-key") {
              // Only ever reached by name (targets.ts `bareOwners`): a worker, slot or rule chose the key.
              let headers: Record<string, string>;
              try { headers = nativeAnthropicHeaders(provider); }
              catch (e) {
                const out = JSON.stringify({ type: "error", error: { type: "authentication_error", message: `ClaudeRipple: ${(e as Error).message}` } });
                res.writeHead(401, { "content-type": "application/json", "content-length": String(Buffer.byteLength(out)) }).end(out);
                finish("401", out.length, "no Anthropic API key", true, { ...(!searchAttempted ? { upstreamCalled: false as const } : {}), refusal: "no-account" });
                return;
              }
              dropForeignThinking(json);
              body = Buffer.from(JSON.stringify(json));
              target = {
                protocol: "https:",
                host: cfg.upstream,
                port: this.deps.upstreamPort ?? 443,
                agent: this.deps.upstreamAgent ?? this.agentFor(route.provider, "https:"),
                // The app's sign-in asks for the OAuth beta, which an API key is not.
                extraHeaders: withClientBetas(headers, apiKeyBetas(req.headers["anthropic-beta"])),
                dropClientAuth: true,
                dropHeaders: new Set(["anthropic-beta"]),
              };
              const routeEffort = effortOf(json);
              if (routeEffort) record.effort = routeEffort;
              tag = `CLAUDE ${route.tag} account=api-key`;
              break;
            }
            const credentials = await this.claudeAccounts.credentials();
            // With no account of the pool usable, the app's own sign-in still is: the turn goes out on
            // it, as it did before the provider was added. A pool whose only stored account lost its
            // grant refused every main-chat turn with this 401 until the provider was deleted, the
            // current login having aged out of the observed source unseen (#88, 2026-10-24).
            // An explicit pause rules out that login on the client's Bearer as well.
            const clientAuth = req.headers.authorization;
            const ownSignIn = credentials.length === 0 && !this.claudeAccounts.currentPaused() && typeof clientAuth === "string" && /^Bearer\s+\S+$/i.test(clientAuth);
            if (credentials.length === 0 && !ownSignIn) {
              const out = JSON.stringify({ type: "error", error: { type: "authentication_error", message: "ClaudeRipple: no usable Claude account; sign in or reauthenticate an account" } });
              res.writeHead(401, { "content-type": "application/json", "content-length": String(Buffer.byteLength(out)) }).end(out);
              finish("401", out.length, "no usable Claude account", true, { ...(!searchAttempted ? { upstreamCalled: false as const } : {}), refusal: "no-account" });
              return;
            }
            dropForeignThinking(json);
            body = Buffer.from(JSON.stringify(json));
            if (ownSignIn) {
              target = { protocol: "https:", host: cfg.upstream, port: this.deps.upstreamPort ?? 443, agent: this.deps.upstreamAgent ?? this.agentFor(route.provider, "https:"), extraHeaders: {} };
              ownLogin = true;
              setRecordAccount("current");
              loginWatch = new LoginEmailWatch(() => this.claudeIdentity.identifyWith(loginHeaders(req.headers)));
              loginWatchFor = undefined;
              const routeEffort = effortOf(json);
              if (routeEffort) record.effort = routeEffort;
              tag = `CLAUDE ${route.tag} account=app (no usable pool account)`;
              if (route.accountPin) log.info(`account-pin fallback ${route.accountPin} → app`);
              break;
            }
            // A pinned worker names the stored account it runs on. Use it while it can answer; a
            // paused, cooling, quarantined or removed account falls back to the ordinary pool order,
            // and the turn is never refused because of the pin (zero vanished requests). Choosing it
            // directly leaves the conversation's sticky claim and the provider's preference untouched.
            // The model's family decides which weekly window this turn spends. An account whose latest
            // usage reading already shows that window spent is rested for the family before it is tried.
            poolScope = claudeModelFamily(route.model);
            this.restSpentScopes(route.provider, credentials, poolScope);
            const pinned = pinnedCredential(route.provider, credentials, route.accountPin, this.pool, poolScope);
            const pinnedUsable = pinned !== undefined;
            if (pinnedUsable) {
              chosen = pinned;
            } else {
              chosen = this.pool.pick(route.provider, credentials, affinity, poolScope);
              if (route.accountPin) log.info(`account-pin fallback ${route.accountPin} → ${chosen?.ownerId?.slice(0, 8) ?? "configured-order"}`);
            }
            const using = chosen ?? credentials[0]!;
            chosen = using;
            credentialCandidates = credentials;
            recordCredential(route.provider, using, credentials, false, pinnedUsable);
            penalised = { provider: route.provider, id: using.id };
            poolAnswer = true;
            target = {
              protocol: "https:",
              host: cfg.upstream,
              port: this.deps.upstreamPort ?? 443,
              agent: this.deps.upstreamAgent ?? this.agentFor(route.provider, "https:"),
              extraHeaders: withClientBetas(using.headers, req.headers["anthropic-beta"]),
              dropClientAuth: true,
              dropHeaders: new Set(credentials.flatMap((credential) => Object.keys(credential.headers).map((name) => name.toLowerCase()))),
              dropHeaderPrefixes: ["anthropic-client-", "x-stainless-"],
            };
            const routeEffort = effortOf(json);
            if (routeEffort) record.effort = routeEffort;
            tag = `CLAUDE ${route.tag} account=${using.ownerId?.slice(0, 8) ?? "current"}`;
          } else {
          // An Anthropic-shaped endpoint keeps no server-side thread either, so a `continue` is refused
          // here as it is for the translated providers. sanitizeForCompatible used to strip the field
          // and forward the rest, which is only the delta: DeepSeek (via Bailian) received two orphan
          // tool_results with no task and answered that none had been given (measured 2026-09-24, CLI
          // 2.1.280). Refused, the CLI resends the turn with the full history.
          if (threadDecision(json) === "refuse") {
            const out = JSON.stringify(THREAD_UNSUPPORTED);
            res.writeHead(400, { "content-type": "application/json", "content-length": String(Buffer.byteLength(out)) }).end(out);
            finish("400", out.length, "thread continue refused → CLI resends stateless", false, { resent: true, ...(!searchAttempted ? { upstreamCalled: false as const } : {}), refusal: "thread-continue" });
            return;
          }
          const preset = provider.preset ? PRESETS.find((entry) => entry.id === provider.preset) : undefined;
          const routeModel = route.model;
          const modelEffortLevels = provider.models?.find((entry) => entry.id === routeModel)?.effortLevels;
          compatCaps = resolveCompatibleCaps(
            preset ? { effortLevels: preset.effortLevels, thinking: preset.thinking, ...(preset.serverTools ? { serverTools: true } : {}) } : undefined,
            modelEffortLevels === undefined ? provider.caps : { ...provider.caps, effortLevels: modelEffortLevels },
          );
          const sanitized = sanitizeForCompatible(json, compatCaps);
          json = sanitized.json;
          compatChanges = sanitized.changes;
          // The upstream would otherwise read Claude Code's own system prompt and answer that it is
          // Claude. After sanitizing, so the effort named is the one the provider actually receives.
          applyIdentityToAnthropicBody(json, {
            model: route.model,
            effort: effortOf(json),
            ...promptAdditions(route.kind, provider),
          });
          body = Buffer.from(JSON.stringify(json));
          const u = new URL(provider.url);
          const protocol = u.protocol === "https:" ? "https:" : "http:";
          // Which credential answers this turn. The conversation keeps the one it is on while that one
          // is healthy, because moving it moves the prompt cache with it. Every credential cooling or
          // quarantined leaves `chosen` null, and the request goes out on the configured headers so the
          // provider — not us — gets to say no.
          const credentials = this.credentialsOf(route.provider, provider);
          if (credentials.length === 0) {
            const out = JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "모든 API 키가 일시 중지되어 있습니다." } });
            res.writeHead(503, { "content-type": "application/json" }).end(out);
            finish("503", out.length, "all credentials paused", false, { upstreamCalled: false });
            return;
          }
          // Use the original conversation/agent identity, not the truncated provider cache key.
          chosen = this.pool.pick(route.provider, credentials, affinity);
          // Nothing usable means every credential is cooling, and the turn still has to go somewhere:
          // the first one, so the request carries real credentials rather than none, and so the answer
          // is charged to the credential that actually produced it.
          const using = chosen ?? credentials[0]!;
          chosen = using;
          credentialCandidates = credentials;
          recordCredential(route.provider, using, credentials);
          penalised = { provider: route.provider, id: using.id };
          // The credential wins over the session header: they are different names in practice, but a
          // vendor that reused one would mean the request going out unauthenticated.
          const keyedHeaders = provider.sessionHeader
            ? { [provider.sessionHeader]: conversationKey(json as AnthropicRequest), ...using.headers }
            : using.headers;
          target = {
            protocol,
            host: u.hostname,
            port: Number(u.port) || (protocol === "https:" ? 443 : 80),
            agent: this.agentFor(route.provider, protocol, u.hostname),
            // The caller's own User-Agent is forwarded as it is. Only a caller that sends none gets the
            // preset's default (issue #132); a User-Agent the provider's headers set wins over both.
            extraHeaders: req.headers["user-agent"] === undefined ? withDefaultUserAgent(keyedHeaders, presetUserAgent(provider.preset)) : keyedHeaders,
            dropClientAuth: true,
            // Providers mount their Anthropic-compatible API under a path (DeepSeek /anthropic, OpenRouter /api,
            // Qwen /apps/anthropic): the CLI's /v1/messages is appended to it. Dropping it sent requests to the
            // vendor's website, which answered 200 with HTML (measured 2026-09-13 with OpenRouter).
            basePath: u.pathname.replace(/\/+$/, ""),
          };
          const routeEffort = effortOf(json);
          if (routeEffort) record.effort = routeEffort;
          tag = `${route.provider.toUpperCase()} ${route.tag} effort=${routeEffort ?? "-"}`;
          }
        } else if (isApiHost) {
          target = { protocol: "https:", host: cfg.upstream, port: this.deps.upstreamPort ?? 443, agent: this.deps.upstreamAgent ?? this.upstreamAgent, extraHeaders: {} };
          tag = `PASS ${ownKey ? "caller-key " : ""}${typeof model === "string" ? model : "-"}`;
          // An un-routed native Messages turn goes out on the app's own sign-in, and its answer is the
          // only statement of that login's unified limits when the usage endpoint refuses (2026-11-05).
          ownLogin = isMessages && typeof req.headers.authorization === "string";
          if (ownLogin) {
            setRecordAccount("current");
            loginWatch = new LoginEmailWatch(() => this.claudeIdentity.identifyWith(loginHeaders(req.headers)));
            loginWatchFor = undefined;
          }
          // Passthrough stays byte-exact unless another model's thinking would get the turn refused.
          if (json) {
            const removed = this.thinkingOrigins.dropKnownForeign(json, "anthropic");
            if (dropForeignThinking(json) + removed > 0) body = Buffer.from(JSON.stringify(json));
          }
        } else {
          target = { protocol: "https:", host: reqHost, port: 443, agent: this.agentFor(`host:${reqHost}`, "https:"), extraHeaders: {} };
          tag = `WEB ${reqHost}`;
        }
        break;
      }

      // A phone photo goes as an image only where the request is a native Claude Messages call: the route
      // is Anthropic's own (or none, the app's login) and the model is a Claude id. Another provider, an
      // Anthropic-shaped relay or a text-only model is left the line, which tells it to open the file. The
      // photo must be this session's own. If the API still refuses an image, the turn is sent again below
      // with the lines only, and those files stay text.
      let photoRetry: { plain: Buffer; files: string[] } | undefined;
      // The files of a turn sent again without its images: they become text for good only once that turn is
      // answered 2xx, which proves the images were what the API refused.
      let photoUnconfirmed: string[] | undefined;
      if (json && hasPhotoLines && isApiHost && path.startsWith("/v1/messages") && !ownKey) {
        const asked = route ? route.model : model;
        const native = typeof asked === "string" && asked.startsWith("claude-") &&
          (!route || (cfg.providers[route.provider] && providerFor(cfg.providers[route.provider]!, route.model).type === "anthropic"));
        if (native) {
          const blocked = (this.photoBlocked ??= new PhotoBlocklist(this.deps.home));
          const plain = body;
          const files = await attachModPhotos(json, photosRoot, { session: record.session, blocked, room: REQUEST_LIMIT - body.length });
          // The client may have left during the disk reads. The close event came before the abort handler
          // below exists, so nothing would stop this turn: end it here, as for a client gone before the call.
          if (clientClosed || res.destroyed) {
            finish("-", 0, "client closed", true, { upstreamCalled: false });
            return;
          }
          if (files.length > 0) {
            body = Buffer.from(JSON.stringify(json));
            photoRetry = { plain, files };
          }
        }
      }

      if (json && typeof json.service_tier === "string") record.requestedTier = json.service_tier;

      // Two kinds of response editing: the CLI bootstrap (api host) and the claude.ai bootstrap (picker mode).
      const isCliBootstrap = isApiHost && !route && path.startsWith(BOOTSTRAP_PATH);
      const isPickerBootstrap = !isApiHost && !!cfg.picker?.enabled && method === "GET" && isBootstrapPath(path);
      const isBootstrap = isCliBootstrap || isPickerBootstrap;
      const headers: string[] = [];
      const raw = req.rawHeaders;
      // A User-Agent the target sets under any spelling replaces the caller's; `in` below matches only the exact spelling.
      const targetSetsUserAgent = Object.keys(target.extraHeaders).some((name) => name.toLowerCase() === "user-agent");
      for (let i = 0; i < raw.length; i += 2) {
        const k = raw[i]!;
        const lk = k.toLowerCase();
        if (HOP_BY_HOP.has(lk)) continue;
        // Bootstrap responses are edited: keep the client's accept-encoding as-is (some edges misbehave without it)
        // and decompress whatever comes back before editing.
        if (lk in target.extraHeaders || (lk === "user-agent" && targetSetsUserAgent) || target.dropHeaders?.has(lk) || target.dropHeaderPrefixes?.some((prefix) => lk.startsWith(prefix))) continue;
        if (target.dropClientAuth && CLIENT_AUTH.has(lk)) continue;
        // A response the router stamps has to be readable: ask the provider for it uncompressed.
        if (lk === "accept-encoding" && safeguardAsk && route && cfg.providers[route.provider]?.type !== "anthropic") continue;
        // Anthropic beta flags opt into features most compatible providers have not implemented.
        if (compatCaps && !forwardCompatibleHeader(lk, compatCaps)) {
          compatChanges.push("anthropic-beta");
          continue;
        }
        // Picker bootstrap: never let the renderer revalidate against a cached (unedited) copy.
        if (isPickerBootstrap && (lk === "if-none-match" || lk === "if-modified-since")) continue;
        headers.push(k, raw[i + 1]!);
      }
      for (const [k, v] of Object.entries(target.extraHeaders)) headers.push(k, v);
      if (route && compatChanges.length > 0) log.info(`COMPAT ${route.provider}: ${compatChanges.join(", ")}`);
      headers.push("host", target.protocol === "https:" && target.port === 443 ? target.host : `${target.host}:${target.port}`);
      // No content-length on body-less GET/HEAD: some edges reject it; Chromium never sends it.
      // A piped body keeps the client's own framing: its length when it stated one, chunked otherwise.
      if (streamedBody) {
        if (Number.isFinite(declaredLength)) headers.push("content-length", String(declaredLength));
      } else if (body.length > 0 || (method !== "GET" && method !== "HEAD")) headers.push("content-length", String(body.length));
      if (isPickerBootstrap) {
        const shown: string[] = [];
        for (const [rawName, value] of Array.from({ length: headers.length / 2 }, (_, i) => [headers[i * 2]!, headers[i * 2 + 1]!] as [string, string])) {
          const safe = redactHeaders({ [rawName]: value })[rawName];
          shown.push(safe === "[REDACTED]" ? `${rawName.toLowerCase()}=<${value.length}B>` : `${rawName.toLowerCase()}=${value}`);
        }
        log.info(`PICKER request ${method} ${path.slice(0, 80)} headers: ${shown.join(" | ")}`);
      }
      // Keep every credential this turn sends. A retry can use an opaque token that does not match a
      // known token shape; retaining its actual value is what keeps a reflected refusal out of logs.
      const errorSecrets = new Set(credentialHeaderValues(Array.from({ length: headers.length / 2 }, (_, i) => [headers[i * 2]!, headers[i * 2 + 1]!] as [string, string])));
      // Every retry is rebuilt from the first attempt's header list. Keep the union of identity header
      // names already used so a current-session fingerprint cannot reappear on a third account.
      let usedCredentialHeaders = { ...(chosen?.headers ?? {}) };

      const lib = target.protocol === "https:" ? https : http;
      /** The proxy this turn's attempts go through, from the agent they are made on; undefined when direct. */
      const viaProxy = dialedProxy(target.agent, target.protocol, target.host, target.port);
      const tunnelTimeout = viaProxy && target.protocol === "https:" ? this.deps.proxyTunnelTimeoutMs ?? PROXY_TUNNEL_TIMEOUT_MS : undefined;
      // A plain-http request through the proxy names its target in the request line. Node writes that
      // line from the Host it reads off object headers; given the raw header list used here it read
      // none and named "localhost", and the Proxy-Authorization it adds never reached the wire either
      // (measured, Node 24.15). Both are spelled out for it.
      const plainProxied = viaProxy !== undefined && target.protocol === "http:";
      const proxyAuth = plainProxied ? proxyAuthorization(viaProxy) : undefined;
      const targetPath = target.basePath ? target.basePath + path : path;
      /** The attempt's headers with the proxy's credentials, where the proxy wants them, in place of any other. */
      const withProxyAuth = (list: string[]): string[] => {
        if (!proxyAuth) return list;
        const out: string[] = [];
        for (let i = 0; i < list.length; i += 2) if (list[i]!.toLowerCase() !== "proxy-authorization") out.push(list[i]!, list[i + 1]!);
        return [...out, "proxy-authorization", proxyAuth];
      };
      /**
       * The attempt in flight. A routed turn may make more than one: when a credential is refused and
       * nothing has reached the client yet, the next credential takes over inside the same turn, so
       * the client is answered on its first ask instead of having to retry. `send` below replaces
       * this; everything that reaches for the upstream reaches for it through here.
       */
      let upReq!: http.ClientRequest;
      /** Credentials already spent on this turn, so a retry cannot pick one of them again. */
      const tried = new Set<string>(penalised ? [penalised.id] : []);
      /** The headers of the attempt in flight, so a stale-socket resend repeats exactly that attempt. */
      let lastAttemptHeaders: string[] = headers;
      let staleRetries = 0;
      /** A piped body went past the size cap: our own limit, not the upstream's doing. */
      let bodyTooLarge = false;
      const send = (attemptHeaders: string[]): void => {
        // Buffered refusal bytes and truncation belong only to the response of this attempt.
        headFilled = false;
        errRaw = Buffer.alloc(0);
        errTruncated = false;
        lastAttemptHeaders = attemptHeaders;
        upReq = lib.request({
          protocol: target.protocol,
          host: target.host,
          port: target.port,
          method,
          path: plainProxied ? `http://${target.port === 80 ? target.host : `${target.host}:${target.port}`}${targetPath}` : targetPath,
          headers: withProxyAuth(attemptHeaders),
          agent: target.agent,
          ...(target.protocol === "https:" ? { servername: target.host } : {}),
          ...(tunnelTimeout ? { timeout: tunnelTimeout } : {}),
        });
        upReq.on("error", onUpstreamError);
        upReq.on("response", onUpstreamResponse);
        if (!streamedBody) {
          upReq.end(body);
          return;
        }
        // Piped once: nothing here sends it twice. The cap that readBody enforces holds here too; a body
        // that crosses it is the local limit (onUpstreamError says so), not a failure of the upstream.
        let received = 0;
        const attempt = upReq;
        req.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received > MAX_BODY && !bodyTooLarge) {
            bodyTooLarge = true;
            if (!attempt.destroyed) attempt.destroy(new Error("body too large"));
          }
        });
        req.pipe(attempt);
      };

      /**
       * The next credential to try inside this turn, or null to answer with what the provider said.
       * Only for a routed request whose provider has one we have not already spent — a failure that
       * is the request's own fault is not retried at all (see `classify`).
       */
      const nextCredential = (status: number, body = ""): Credential | null => {
        if (!route || !penalised || res.headersSent) return null;
        if (!classify(status, undefined, body).retryable) return null;
        const owner = cfg.providers[route.provider];
        if (!owner) return null;
        // The model's own shape again: its credential pool is the provider's, but an auth convention
        // this model overrides has to be the one the retry actually sends.
        const provider = providerFor(owner, route.model);
        const native = provider.type === "anthropic" && provider.accountPool;
        const available = native ? this.claudeAccounts.peekCredentials() : this.credentialsOf(route.provider, provider);
        const rest = available.filter((c) => !tried.has(c.id));
        if (rest.length === 0) return null;
        // A retry keeps honouring the pin first; once that account was spent, it falls back to the
        // same pool order the first attempt would have used.
        const scope = native ? poolScope : undefined;
        if (native) this.restSpentScopes(route.provider, rest, scope);
        const pinned = native ? pinnedCredential(route.provider, rest, route.accountPin, this.pool, scope) : undefined;
        const next = pinned ?? this.pool.pick(route.provider, rest, affinity, scope);
        return next && native ? { ...next, headers: withClientBetas(next.headers, req.headers["anthropic-beta"]) } : next;
      };

      // Destroying the upstream makes it emit ECONNRESET (measured, Node 24.15), which is
      // indistinguishable from the provider dropping us unless we remember that we did it. Without
      // this flag every cancelled turn charged the credential a failure and moved the conversation
      // off it, which costs the prompt cache — for a turn the user cancelled on purpose.
      let clientAborted = false;
      // Set when a 403 body was read ahead of the forward, so the forward knows to write that body
      // instead of the stream it came from.
      let headFilled = false;
      // The 403 body exactly as it arrived. It is what the client is given: the judgement below
      // reads a decoded copy, but a compressed body cannot survive a round trip through a UTF-8
      // string — invalid sequences become U+FFFD and never come back. Returning that while
      // `content-encoding` still stands is `ERR_CONTENT_DECODING_FAILED` in the app (2026-09-22).
      let errRaw: Buffer = Buffer.alloc(0);
      // Set when the body was longer than the read cap, so its bytes are no longer a whole
      // compressed stream and only the decoded head can be forwarded.
      let errTruncated = false;
      const abortUpstream = (): void => {
        clientAborted = true;
        if (upReq && !upReq.destroyed) upReq.destroy();
      };
      req.on("aborted", abortUpstream);
      res.on("close", () => {
        if (!finished) {
          abortUpstream();
          finish("-", 0, "client closed");
        }
      });

      const onUpstreamError = (e: Error): void => {
        // Our own cut-off of an over-long piped body: reported as the local limit with the status a
        // collected body got, and it counts against neither the upstream's health nor a credential.
        if (bodyTooLarge) {
          finish("-", 0, "body read failed: body too large");
          if (!res.headersSent) res.writeHead(400, { connection: "close" }).end();
          else res.destroy();
          return;
        }
        // A kept-alive socket the upstream had already closed: the reset arrives before any response,
        // so the request never reached it. claude.ai did this 259 times in four days of picker mode
        // (2026-10-03..06), each one a 502 on an app request such as `current_user_access`. Send an
        // idempotent request again on a fresh attempt instead of failing it; a POST is never resent,
        // since a reset cannot prove the upstream did not act on it.
        const code = (e as NodeJS.ErrnoException).code;
        if (upReq.reusedSocket && (code === "ECONNRESET" || code === "EPIPE") && IDEMPOTENT.has(method) && !clientAborted && !res.headersSent && staleRetries < 2) {
          staleRetries++;
          log.info(`STALE ${reqHost}: kept-alive socket was closed (${code}); resending ${method} ${path.slice(0, 60)}`);
          send(lastAttemptHeaders);
          return;
        }
        // Our own abort is neither a stuck router nor a failed credential. The close
        // handler records it; do not count the ECONNRESET that destroy() caused.
        if (clientAborted) return;
        // A dead proxy is not a stuck upstream: the connectivity check goes round the proxy, finds the
        // network fine, and would take the whole router down for it. Whether this attempt went through
        // one is the agent's own answer for this host, not the proxy setting as it reads now.
        if (target.host === cfg.upstream && !viaProxy) this.deps.health.failure(e);
        // Nothing reached the provider, so this says nothing about the credential — but it does say
        // the route is unusable for a moment, and a pool with somewhere else to go should use it.
        if (penalised) chargeCredential(penalised.provider, penalised.id, 0);
        // A tunnel failure names the proxy by its whole URL, password included.
        const message = redactUrlCredentials((e as Error).message);
        finish("-", 0, `upstream error ${(e as NodeJS.ErrnoException).code ?? ""} ${message}`);
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "application/json", connection: "close" });
          res.end(JSON.stringify({ error: { type: "clauderipple_upstream", message: `${target.host}: ${message}` } }));
        } else {
          res.destroy();
        }
      };

      const onUpstreamResponse = (upRes: http.IncomingMessage): void => {
        if (target.host === cfg.upstream) this.deps.health.success();
        const status = upRes.statusCode ?? 0;
        // The turn without its images was answered: the images were what the API refused, so those files
        // stay text. A failure of the resend too proves nothing about them, and nothing is recorded.
        if (photoUnconfirmed && status >= 200 && status < 300) {
          this.photoBlocked?.add(photoUnconfirmed);
          photoUnconfirmed = undefined;
        }
        // Read body-dependent refusals before committing headers. A relay 403 can report its own
        // broken upstream, while the narrowly classified workspace-region 400 (#101) rests this key
        // and can be answered by another. Other 400s remain request errors and never walk the pool.
        // 402 and 429 are read ahead as well: a definite billing/quota exhaustion must be answered
        // with `x-should-retry: false` before the headers go out, and only its body says whether a
        // 429 is exhausted or an ordinary rate limit (#89). A bootstrap response is never a model
        // turn and is forwarded as it arrives.
        if (override?.purpose === "compaction" && (status < 200 || status >= 300) || status === 403 || (!isBootstrap && (status === 400 || status === 402 || status === 429))) {
          bufferBody(upRes, ERROR_HEAD_MAX).then((whole) => onUpstreamJudged(upRes, status, whole)).catch((e: Error) => {
            log.warn(`upstream ${status}: could not read the body: ${e.message}`);
            finish(String(status), 0, `upstream ${status}: body read failed`);
            res.destroy();
          });
          return;
        }
        onUpstreamJudged(upRes, status, "");
      };

      /**
       * The whole of a small body, read before anything is decided or written.
       *
       * A 403's meaning is in its body and cannot be judged before it arrives, so the bytes are read
       * and handed back as the head: `unshift` after a stream has ended throws, and reading a head and
       * forwarding the rest mid-flow is where a body can be lost to a pause nothing resumes. A 403 is
       * a refusal, so its body is small. A 402/429 is read the same way, because the headers that tell
       * the client to stop retrying must be decided before they go out (#89).
       *
       * What is returned is the body **decoded for reading**, because the judgement is about what the
       * body says. The bytes themselves are kept in `errRaw` for the client: a compressed body is
       * arbitrary binary, and text is a one-way door for it.
       *
       * Past `max` there is nothing worth identifying, so the rest is dropped — but the stream is
       * never destroyed. Tearing the connection down over a body size would turn a refusal the user
       * can read into a socket error, which is a worse bug than the one this handles; an unbounded
       * relay answer instead reaches the forward above the cap and is reported there.
       */
      const bufferBody = (stream: http.IncomingMessage, max: number): Promise<string> => new Promise((resolveBody) => {
        const chunks: Buffer[] = [];
        let size = 0;
        stream.on("data", (c: Buffer) => {
          const room = max - size;
          if (room <= 0) { errTruncated = true; stream.resume(); return; }
          if (c.length > room) errTruncated = true;
          chunks.push(c.subarray(0, room));
          size += Math.min(c.length, room);
        });
        const handOver = (): void => {
          errRaw = Buffer.concat(chunks, size);
          headFilled = true;
          resolveBody(decodeBodyToText(errRaw, stream.headers["content-encoding"]));
        };
        stream.once("end", handOver);
        // A dropped or failed stream still hands over what arrived; the caller's own upstream error
        // path is already attached, and duplicating it here would race it for the same response.
        stream.once("error", handOver);
      });

      const onUpstreamJudged = (upRes: http.IncomingMessage, status: number, errBody: string): void => {
        // A Claude subscription limit states its window in the unified headers rather than in
        // `retry-after`. Reading that as an ordinary 429 rested the account for a minute, so a spent
        // 5h/7d window was retried every minute until it reset (2026-11-06/07). A short `retry-after`
        // beside a rejected window is the limiter's next refresh, not the end of the window, so the
        // account rests until the later of the two. The same value is what the caller gets if no
        // account can take the turn.
        const statedRetryMs = retryAfterMs(upRes.headers);
        const claudeLimitMs = status === 429 && isApiHost && (!route || cfg.providers[route.provider]?.type === "anthropic")
          ? claudeLimitResetMs(upRes.headers) : undefined;
        // A pool 429 that is not the account's 5h/7d window being spent (`claudeLimitMs` undefined) is
        // the model family's own limit — Fable has a weekly window of its own — so it rests that
        // family on this account and leaves the account's other models, and the conversations
        // sticky to it, where they are. The family's real reset comes from the account's latest usage
        // reading when that says the window is spent; otherwise the stated `retry-after`, else the
        // pool's default. The refresh is asked at most once per usage interval, so the next request
        // after a reading-less rest finds the real reset.
        const scope = status === 429 && poolScope && claudeLimitMs === undefined && penalised ? poolScope : undefined;
        let scopedResetMs: number | undefined;
        if (scope && penalised) {
          scopedResetMs = chosen ? this.claudeUsage.spentScopeResetMs(chosen, scope) : undefined;
          if (scopedResetMs === undefined) void this.claudeUsage.snapshot().catch(() => undefined);
        }
        const restMs = claudeLimitMs !== undefined ? Math.max(statedRetryMs ?? 0, claudeLimitMs)
          : scopedResetMs !== undefined ? Math.max(statedRetryMs ?? 0, scopedResetMs) : statedRetryMs;
        const limitMs = claudeLimitMs ?? scopedResetMs;
        // Charge the answer to the credential that produced it. A rate limit parks this one until its
        // stated reset so the next request takes another; an answer clears whatever it was carrying.
        // A 400 is our own request and is charged to nobody (see `classify`).
        if (penalised) {
          if (status >= 400) {
            chargeCredential(penalised.provider, penalised.id, status, restMs, errBody, scope);
            if (status === 401 && cfg.providers[penalised.provider]?.type === "anthropic") this.claudeAccounts.reject(penalised.id);
          } else creditCredential(penalised.provider, penalised.id, poolScope);
          if (cfg.providers[penalised.provider]?.type === "anthropic") {
            // An answer on the app's own login is what keeps it in the pool; a 401 drops it
            // (issue #123, 2026-11-05). A message answer also states its window usage in the
            // unified limit headers, the only reading available while the usage endpoint refuses.
            this.claudeAccounts.noteAnswer(penalised.id, status);
            // The headers it went out with say which login the reading is (the limits' `sameAs`, 2026-11-20).
            this.claudeUsage.observeAnswer(penalised.id.split(":", 1)[0]!, upRes.headers, chosen?.headers);
          }
        } else if (ownLogin) {
          // No pool credential answered: the app's own login did. Its unified limit headers are the
          // only fresh reading of that account while GET /api/oauth/usage refuses; without them the
          // current login's card kept an old number through the whole backoff (2026-11-05).
          this.claudeUsage.observeAnswer("current", upRes.headers, loginHeaders(req.headers));
        }

        // The API refused an image (too big, unreadable, wrong type) in a turn that carried the phone's
        // photos. Nothing has reached the client, so the turn is sent once more with the lines only, and the
        // files are remembered as text so every later replay of the history is the same request.
        if (status === 400 && photoRetry && !res.headersSent && /image/i.test(errBody)) {
          const { plain, files } = photoRetry;
          photoRetry = undefined;
          photoUnconfirmed = files;
          log.warn(`PHOTO ${files.length} photo(s) refused as image (${redactErrorText(errBody, [...errorSecrets], 200)}); sent again as text`);
          body = plain;
          const sized = (list: string[]): string[] => {
            const out = [...list];
            for (let i = 0; i < out.length; i += 2) if (out[i]!.toLowerCase() === "content-length") out[i + 1] = String(body.length);
            return out;
          };
          sized(headers).forEach((value, i) => { headers[i] = value; });
          upRes.resume();
          upRes.destroy();
          send(sized(lastAttemptHeaders));
          return;
        }
        // Nothing has been written to the client yet, so a refused credential can still be replaced
        // and the client answered on its first ask. Only here: once the answer starts flowing the
        // turn is committed, because replacing a half-sent stream splices two answers together.
        if (override?.purpose === "compaction" && (status < 200 || status >= 300)) {
          finish(String(status), 0, `upstream ${status}: ${redactErrorText(errBody, [...errorSecrets], 300)}`, true);
          return;
        }
        const retry = status >= 400 ? nextCredential(status, errBody) : null;
        if (retry) {
          const credentials = credentialCandidates;
          log.info(`RETRY ${route!.provider}: ${this.credentialLabel(route!.provider, chosen!, credentials)} answered ${status}${scope ? ` (${scope})` : ""}, trying ${this.credentialLabel(route!.provider, retry, credentials)}`);
          recordCredential(route!.provider, retry, credentials, true);
          tried.add(retry.id);
          usedCredentialHeaders = { ...usedCredentialHeaders, ...(chosen?.headers ?? {}), ...retry.headers };
          chosen = retry;
          // The completion line names the account that finally answered, not the one the turn
          // started on (2026-11-07: after an in-turn retry it kept saying the first account).
          if (route && tag.startsWith("CLAUDE ")) tag = `CLAUDE ${route.tag} account=${retry.ownerId?.slice(0, 8) ?? "current"}`;
          penalised = { provider: route!.provider, id: retry.id };
          for (const secret of credentialHeaderValues(Object.entries(retry.headers))) errorSecrets.add(secret);
          upRes.resume();
          upRes.destroy();
          // Remove every identity header used by any earlier attempt. The baseline is the first request,
          // so removing only the immediately previous account would resurrect first-attempt fingerprints.
          send(withCredential(headers, retry.headers, usedCredentialHeaders));
          return;
        }

        const native = isApiHost && (!route || cfg.providers[route.provider]?.type === "anthropic");
        if (native && typeof upRes.headers["request-id"] === "string") record.upstreamRequestId = upRes.headers["request-id"];
        const outHeaders: string[] = [];
        const r = upRes.rawHeaders;
        for (let i = 0; i < r.length; i += 2) {
          const lk = r[i]!.toLowerCase();
          if (lk === "connection" || lk === "keep-alive" || lk === "transfer-encoding") continue;
          if (isBootstrap && (lk === "content-length" || lk === "content-encoding")) continue;
          if (isPickerBootstrap && (lk === "etag" || lk === "last-modified")) continue;
          // A truncated 403 is forwarded decoded (its bytes are no longer a whole compressed
          // stream), so neither the upstream's encoding nor its length describes what is sent.
          if (errTruncated && (lk === "content-length" || lk === "content-encoding")) continue;
          outHeaders.push(r[i]!, r[i + 1]!);
        }
        let bytes = 0;
        if (isBootstrap) {
          const chunks: Buffer[] = [];
          const onBootstrapEnd = (): void => {
            let out: Buffer = Buffer.concat(chunks);
            const enc = String(upRes.headers["content-encoding"] ?? "").toLowerCase();
            try {
              if (enc === "gzip" || enc === "x-gzip") out = zlib.gunzipSync(out);
              else if (enc === "deflate") out = zlib.inflateSync(out);
              else if (enc === "br") out = zlib.brotliDecompressSync(out);
              else if (enc === "zstd" && typeof (zlib as unknown as { zstdDecompressSync?: unknown }).zstdDecompressSync === "function")
                out = (zlib as unknown as { zstdDecompressSync: (b: Buffer) => Buffer }).zstdDecompressSync(out);
            } catch (e) {
              log.warn(`bootstrap decode (${enc}) failed: ${(e as Error).message}`);
            }
            if (status === 200 && isCliBootstrap) {
              try {
                out = injectBootstrap(out, cfg);
              } catch (e) {
                log.warn(`bootstrap inject failed: ${(e as Error).message}`);
              }
            } else if (isPickerBootstrap && status !== 200 && status !== 304) {
              log.warn(`PICKER bootstrap upstream ${status}; headers: ${JSON.stringify(redactHeaders(upRes.headers))}; body: ${redactErrorText(out.toString("utf8"), [...errorSecrets], 300)}`);
            } else if (status === 200 && isPickerBootstrap) {
              try {
                const j = JSON.parse(out.toString("utf8")) as Record<string, unknown>;
                const r = injectPickerModels(j, chatPickerModels(cfg), cfg.cli.autoCompactWindow, (model) => effortLevelsForModel(cfg, model));
                if (r.surfaces.length > 0) {
                  this.lastPickerInjection = { at: new Date().toISOString(), ...r };
                  out = Buffer.from(JSON.stringify(j));
                  log.info(`PICKER injected ${r.injected} model(s); surfaces: ${r.surfaces.map((s) => `${s.id}[${s.models.length}]`).join(" ")}`);
                } else {
                  log.info(`PICKER bootstrap had no model_selector_config (${path.slice(0, 60)})`);
                }
              } catch (e) {
                log.warn(`picker inject failed: ${(e as Error).message}`);
              }
            }
            outHeaders.push("content-length", String(out.length));
            res.writeHead(status, outHeaders);
            res.end(out);
            finish(String(status), out.length);
          };
          if (headFilled) {
            // A 403 was read ahead of the forward: its stream has already ended, so waiting for "end"
            // would never answer the client (the probe and the picker switch timed out on it).
            chunks.push(errRaw);
            onBootstrapEnd();
            return;
          }
          upRes.on("data", (c: Buffer) => chunks.push(c));
          upRes.on("end", onBootstrapEnd);
          upRes.on("error", (e) => {
            finish(String(status), bytes, `upstream stream error ${(e as Error).message}`);
            res.destroy();
          });
          return;
        }
        // A definite exhaustion (a spending cap, a used-up quota) is not worth asking again in the
        // same minute, and a worker that does retries the plain 429 for about two and a half minutes
        // before failing (#89, 2026-10-24). Its body was read ahead for 402/429, so the answer is
        // known before the headers go out; a bare rate limit is left exactly as it was. A Claude
        // subscription window that the unified headers say is spent gets the same rule: the caller
        // must not spend its own retry ladder until a reset hours away (2026-11-07).
        if (headFilled) {
          const exhaustion = providerExhaustion(status, errBody, statedRetryMs);
          if (exhaustion || limitMs !== undefined) {
            for (let i = outHeaders.length - 2; i >= 0; i -= 2) {
              const name = outHeaders[i]!.toLowerCase();
              if (name === "retry-after" || name === "x-should-retry") outHeaders.splice(i, 2);
            }
            if (exhaustion) {
              for (const [name, value] of Object.entries(exhaustionHeaders(exhaustion))) outHeaders.push(name, value);
            } else if (limitMs !== undefined && restMs !== undefined) {
              // The stated reset itself. The pool clamps its own rest to 6 h and asks again then;
              // the caller, told not to retry, is told the real reset (a weekly window can be days).
              outHeaders.push("x-should-retry", "false", "retry-after", String(Math.max(1, Math.ceil(restMs / 1000))));
            }
          }
          // The stream forward below cannot reach its own end handler when the body is already here.
          if (route && path.startsWith("/v1/messages") && !path.startsWith("/v1/messages/count_tokens")) {
            this.providerHealth.observe(route.provider, status, exhaustion);
          }
        }
        res.writeHead(status, outHeaders);
        // This observer is deliberately side-band: it sees the exact chunks after they are written
        // to the client, retains only a 64 KiB line/object fragment, and never changes backpressure.
        // Only a model request's answer has anything to observe (usage, stop reason, message id, thinking
        // origin, thread effort — all consumed in finish() for logged requests); a web page or an event
        // post that passes through is not parsed, nor inflated, for nothing.
        const tap = isLoggedRequest ? new ResponseUsageTap(
          typeof upRes.headers["content-type"] === "string" ? upRes.headers["content-type"] : undefined,
          typeof upRes.headers["content-encoding"] === "string" ? upRes.headers["content-encoding"] : undefined,
          status >= 200 && status < 300 && pathname === "/v1/messages"
            ? block => this.thinkingOrigins.remember(route?.provider ?? "anthropic", block) : undefined,
          // The thread's effort is remembered as soon as the answer is whole: the client can send
          // its `continue` before the upstream closes the stream. The end below covers the rest.
          threadRoute && status >= 200 && status < 300
            ? messageId => { if (threadRoute) this.threadEffort.remember(messageId, threadRoute); } : undefined,
        ) : undefined;
        // An error body is the only thing that says why the provider refused; keep its head for the
        // log and the Logs page. A DeepSeek 401 went unexplained for a day because only the status
        // code was recorded (2026-09-15).
        const errorHead: Buffer[] = [];
        let errorHeadBytes = 0;
        // A buffered body (a 403, or a 402/429 read for its verdict) is written here instead of read
        // again from a stream that has already ended. The bytes go back exactly as they arrived, so a
        // compressed body still matches the `content-encoding` and `content-length` the upstream
        // stated; only a truncated one is sent decoded, and both headers were dropped above for it.
        if (headFilled) {
          const body = errTruncated ? Buffer.from(errBody, "utf8") : errRaw;
          bytes = body.length;
          res.end(body);
          finish(String(status), bytes, `upstream ${status}: ${redactErrorText(errBody, [...errorSecrets], 300)}`);
          return;
        }
        upRes.on("data", (c: Buffer) => {
          bytes += c.length;
          const writable = res.write(c);
          tap?.feed(c);
          if (status >= 400 && errorHeadBytes < ERROR_HEAD_MAX) {
            const remaining = ERROR_HEAD_MAX - errorHeadBytes;
            errorHead.push(c.subarray(0, remaining));
            errorHeadBytes += Math.min(c.length, remaining);
          }
          if (!writable) upRes.pause();
        });
        res.on("drain", () => upRes.resume());
        const complete = (observed: ObservedResponse): void => {
          observedUsage = observed.usage;
          observedStopReason = observed.stopReason;
          if (!native && observed.messageId !== undefined) record.messageId = observed.messageId;
          if (observed.servedTier !== undefined) record.servedTier = observed.servedTier;
          // A native pool answer's id is what a later `continue` names. Remember the conversation
          // that produced it (not in the request log, which keeps its existing shape) so that turn,
          // carrying only its delta, finds the account whose server-side thread holds it.
          if (poolAnswer && affinity !== undefined && observed.messageId !== undefined && status >= 200 && status < 300) {
            this.threadAffinity.remember(observed.messageId, affinity);
          }
          if (threadRoute && observed.messageId !== undefined && status >= 200 && status < 300) {
            this.threadEffort.remember(observed.messageId, threadRoute);
          }
          res.end();
          const errorBody = status >= 400 ? decodeBodyToText(Buffer.concat(errorHead), upRes.headers["content-encoding"]) : "";
          if (route && path.startsWith("/v1/messages") && !path.startsWith("/v1/messages/count_tokens")) {
            this.providerHealth.observe(route.provider, status, providerExhaustion(status, errorBody, retryAfterMs(upRes.headers)));
            this.modelHealth.observe(route.provider, route.model, modelDeprecation(status, errorBody));
          }
          const note = status >= 400 ? `upstream ${status}: ${errorSnippet(Buffer.concat(errorHead), upRes.headers["content-encoding"], [...errorSecrets], upRes.headers["content-type"])}` : undefined;
          // Anthropic forgets a conversation's server-side thread after a few idle minutes, and the CLI
          // answers the 404 by replaying the whole conversation, which hits the prompt cache. From CLI
          // 2.1.288 this is about half the turns after five idle minutes (2026-10-07: 105 of 217, none
          // of 69 before), so it is recorded as resent rather than failed.
          if (status === 404 && note && /thread_not_found|No thread state was found/.test(note)) {
            finish(String(status), bytes, note, false, { resent: true });
            return;
          }
          finish(String(status), bytes, note);
        };
        // A compressed answer is decoded here, in one step with recording what it names (thread, effort,
        // pool account), before the client's response is ended: a `continue` sent the moment the client
        // has the whole answer finds all of it recorded.
        upRes.on("end", () => complete(tap?.finish() ?? {}));
        upRes.on("error", (e) => {
          finish(String(status), bytes, `upstream stream error ${(e as Error).message}`);
          res.destroy();
        });
      };

      // A client that left while this turn waited (the Keychain's first read, a photo's disk read) has
      // already fired its close: the abort handler above was installed after it and never runs, so
      // nothing would stop the turn. It does not start an upstream call.
      if (clientClosed || res.destroyed) {
        finish("-", 0, "client closed", true, { upstreamCalled: false });
        return;
      }
      send(headers);
      } catch (error) {
        finish("502", 0, `request dispatch error: ${(error as Error).message}`);
        if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "api_error", message: "request dispatch failed" } }));
        else res.destroy();
      }
    };
    await run(override);
  }

  /**
   * Where one stage of the Auto mode review goes. A side the settings name goes there. A side left on
   * "Claude Code default" goes where the CLI's own classifier request would: Sonnet 5 through ordinary
   * routing, or the Claude account pool when nothing routes it elsewhere. The first stage follows the
   * second's target when only that one is set, as the classifier requests themselves do.
   */
  private safeguardTarget(cfg: Config, stage: 1 | 2): { provider: string; model: string; effort?: string } | null {
    const settings = cfg.autoModeClassifier;
    const rest = settings && settings.provider !== undefined && settings.model !== undefined
      ? { provider: settings.provider, model: settings.model, ...(settings.effort !== undefined ? { effort: settings.effort } : {}) } : undefined;
    const first = settings?.stage1;
    const own = stage === 1
      ? (first === undefined ? rest : first === "native" ? undefined : first)
      : rest;
    if (own) return { provider: own.provider, model: own.model, ...(own.effort !== undefined ? { effort: own.effort } : {}) };
    const model = "claude-sonnet-5";
    const decision = decide(model, {}, cfg, "turn", true);
    if (decision.route) return { provider: decision.route.provider, model: decision.route.model, ...(decision.route.effort ? { effort: decision.route.effort } : {}) };
    const pool = Object.entries(cfg.providers).find(([, provider]) => provider.type === "anthropic" && provider.accountPool === true);
    return pool ? { provider: pool[0], model } : null;
  }

  /** One non-streaming Messages call for the Auto mode review. Resolves to the reply text. */
  private async safeguardCall(stage: 1 | 2, system: string, user: string, signal?: AbortSignal): Promise<string> {
    const cfg = this.deps.config();
    const target = this.safeguardTarget(cfg, stage);
    const configured = target ? cfg.providers[target.provider] : undefined;
    if (!target || !configured) throw new SafeguardError("error", "no review target: add a Claude account-pool provider or name a classifier");
    const provider = providerFor(configured, target.model);
    let host: string;
    let port: number;
    let basePath = "";
    let protocol: "http:" | "https:" = "https:";
    let headers: Record<string, string>;
    let agent: http.Agent | https.Agent;
    let pooled: Credential | undefined;
    let poolName: string | undefined;
    let claudePooled = false;
    let poolScope: string | undefined;
    let identity = false;
    if (provider.type === "anthropic") {
      if (provider.accountPool) {
        const credentials = await this.claudeAccounts.credentials();
        if (credentials.length === 0) throw new SafeguardError("error", "no usable Claude account");
        poolScope = claudeModelFamily(target.model);
        this.restSpentScopes(target.provider, credentials, poolScope);
        // Same choice the ordinary path makes: a healthy account ahead of a cooling or spent one.
        const credential = this.pool.pick(target.provider, credentials, undefined, poolScope) ?? credentials[0]!;
        headers = credential.headers;
        pooled = credential;
        poolName = target.provider;
        claudePooled = true;
        // The subscription's sign-in is for Claude Code: its requests open with that identity.
        identity = true;
      } else {
        headers = nativeAnthropicHeaders(provider);
      }
      host = cfg.upstream;
      port = this.deps.upstreamPort ?? 443;
      agent = this.deps.upstreamAgent ?? this.agentFor(target.provider, "https:");
    } else if (provider.type === "anthropic-compatible") {
      const url = new URL(provider.url);
      protocol = url.protocol === "https:" ? "https:" : "http:";
      host = url.hostname;
      port = Number(url.port) || (protocol === "https:" ? 443 : 80);
      basePath = url.pathname.replace(/\/+$/, "");
      const credentials = this.credentialsOf(target.provider, provider);
      if (credentials.length === 0) throw new SafeguardError("error", `no usable credentials for ${target.provider}`);
      const credential = this.pool.pick(target.provider, credentials) ?? credentials[0]!;
      headers = credential.headers;
      pooled = credential;
      poolName = target.provider;
      agent = this.agentFor(target.provider, protocol, url.hostname);
    } else {
      throw new SafeguardError("error", `${target.provider} is a ${provider.type} provider; the review needs a Claude or Anthropic-compatible target`);
    }
    const body = Buffer.from(JSON.stringify({
      model: target.model,
      max_tokens: stage === 1 ? 1024 : 4096,
      stream: false,
      system: identity ? [{ type: "text", text: CLAUDE_CODE_IDENTITY }, { type: "text", text: system }] : system,
      messages: [{ role: "user", content: user }],
      ...(target.effort ? { output_config: { effort: target.effort } } : {}),
    }));
    const lib = protocol === "https:" ? https : http;
    const reply = await new Promise<{ status: number; text: string; headers: http.IncomingHttpHeaders }>((resolveP, reject) => {
      const request = lib.request({
        protocol, hostname: host, port, method: "POST", path: `${basePath}/v1/messages`, agent,
        signal: signal ? AbortSignal.any([AbortSignal.timeout(SAFEGUARD_TIMEOUT_MS), signal]) : AbortSignal.timeout(SAFEGUARD_TIMEOUT_MS),
        headers: { "anthropic-version": "2023-06-01", ...headers, "content-type": "application/json", accept: "application/json", "content-length": String(body.length), "accept-encoding": "identity" },
        ...(protocol === "https:" ? { servername: host } : {}),
      }, (res) => {
        const parts: Buffer[] = [];
        res.on("data", (chunk: Buffer) => parts.push(chunk));
        res.on("end", () => resolveP({ status: res.statusCode ?? 0, text: Buffer.concat(parts).toString("utf8"), headers: res.headers }));
        res.on("error", reject);
      });
      request.once("error", reject);
      request.end(body);
    }).catch((error: Error) => {
      // A client that went away says nothing about the credential; any other failure before an
      // answer is a connect failure, charged as one (status 0).
      if (pooled && poolName && !signal?.aborted) this.pool.penalise(poolName, pooled.id, 0);
      throw new SafeguardError(error.name === "TimeoutError" || error.name === "AbortError" ? "timeout" : "error", error.message);
    });
    // Charge the answer the way the ordinary path does, so a rate-limited or rejected review
    // credential rests and the next review picks a healthy one instead of failing on the first.
    if (pooled && poolName) {
      const retryMs = retryAfterMs(reply.headers);
      if (claudePooled) {
        const claudeLimitMs = reply.status === 429 ? claudeLimitResetMs(reply.headers) : undefined;
        const scope = reply.status === 429 && claudeLimitMs === undefined ? poolScope : undefined;
        const restMs = claudeLimitMs !== undefined ? Math.max(retryMs ?? 0, claudeLimitMs) : retryMs;
        if (reply.status >= 400) {
          this.pool.penalise(poolName, pooled.id, reply.status, restMs, reply.text, scope);
          if (reply.status === 401) this.claudeAccounts.reject(pooled.id);
        } else if (reply.status > 0) {
          this.pool.succeed(poolName, pooled.id, poolScope);
        }
        this.claudeAccounts.noteAnswer(pooled.id, reply.status);
        this.claudeUsage.observeAnswer(pooled.id.split(":", 1)[0]!, reply.headers, pooled.headers);
      } else if (reply.status >= 400) {
        this.pool.penalise(poolName, pooled.id, reply.status, retryMs, reply.text);
      } else if (reply.status > 0) {
        this.pool.succeed(poolName, pooled.id);
      }
    }
    if (reply.status < 200 || reply.status >= 300) {
      // Only a 400/413 can mean the review prompt was too long. A 429 body ("rate limit exceeded")
      // contains "exceed" too; reading it as input_too_long hides the real cause in the log.
      const tooLong = (reply.status === 400 || reply.status === 413) && /too long|context|prompt is too|exceed/i.test(reply.text);
      throw new SafeguardError(tooLong ? "input_too_long" : "error", `${target.provider} answered ${reply.status}`);
    }
    let message: { content?: unknown; stop_reason?: unknown };
    try {
      message = JSON.parse(reply.text) as typeof message;
    } catch {
      throw new SafeguardError("error", "unreadable reply");
    }
    if (message.stop_reason === "refusal") throw new SafeguardError("refused", `${target.model} declined to review`);
    const blocks = Array.isArray(message.content) ? message.content : [];
    return blocks.map((block: { type?: string; text?: string }) => (block?.type === "text" && typeof block.text === "string" ? block.text : "")).join("");
  }

  /**
   * Answer a WebSearch side request from a provider's hosted search instead of letting it reach a
   * model. Returns false when it could not be served, and the caller falls back to the normal path:
   * an empty search result is the one outcome worth avoiding, because nothing anywhere reports it.
   */
  private async serveWebSearch(
    res: http.ServerResponse,
    json: Record<string, unknown>,
    query: WebSearchQuery,
    settings: WebSearchBackend,
    record: { source?: string; target?: string; provider?: string; account?: string; borrowedLabel?: string; purpose?: RequestRecord["purpose"] },
    finish: (status: string, bytes: number, note?: string, failed?: boolean, extra?: { usage?: RequestUsage }) => void,
    markAttempted: () => void,
  ): Promise<boolean> {
    const configured = this.deps.config().providers[settings.provider];
    if (!configured) {
      this.deps.log.warn(`web search: unknown provider ${settings.provider}; leaving the request alone`);
      return false;
    }
    // Which backend is chosen below depends on the wire the search model speaks, which may not be
    // the provider's own — or on the endpoint its plan searches on, which may not be the model's.
    const searchVia = searchProviderFor(configured, settings.model);
    const provider = searchVia ?? providerFor(configured, settings.model);
    const url = "url" in provider && typeof provider.url === "string" ? provider.url : undefined;
    if (!url && provider.type !== "chatgpt") {
      this.deps.log.warn(`web search: provider ${settings.provider} has no url; leaving the request alone`);
      return false;
    }
    // Which backend depends on how the provider is spoken to, not on the vendor. An
    // anthropic-compatible one is asked in Anthropic's own shape and hands back the blocks the CLI
    // already parses; an openai-compatible one is asked through its chat web plugin.
    // OpenCode Go refuses a request without its session header outright (400 MissingSessionID).
    const sessionHeader = "sessionHeader" in provider ? provider.sessionHeader : undefined;
    const common = {
      name: settings.provider,
      url: url ?? "",
      headers: { ...(("headers" in provider && provider.headers) || {}), ...(sessionHeader ? { [sessionHeader]: crypto.randomUUID() } : {}) },
      model: settings.model,
      ...(settings.maxResults ? { maxResults: settings.maxResults } : {}),
    };
    let backend;
    if (provider.type === "anthropic-compatible") {
      // Refuse before sending rather than after. A provider that cannot run the server tool is sent
      // "perform a web search" with no tool attached, and a model told to search with nothing to
      // search with narrates a tool call instead — an answer shaped like success, holding nothing.
      if (!searchVia && !runsServerTools(this.deps.config(), settings.provider)) {
        this.deps.log.warn(`web search: provider ${settings.provider} does not run server tools; leaving the request alone`);
        return false;
      }
      backend = anthropicServerToolBackend(common);
    } else if (provider.type === "openai-compatible") {
      backend = webPluginBackend(common);
    } else if (provider.type === "chatgpt") {
      backend = this.chatgpt(settings.provider, provider).webSearch(settings.model, settings.maxResults);
    } else {
      this.deps.log.warn(`web search: provider ${settings.provider} is a ${provider.type} provider, which has no search backend; leaving the request alone`);
      return false;
    }

    const model = typeof json.model === "string" ? json.model : "unknown";
    let blocks;
    let usage: RequestUsage | undefined;
    try {
      markAttempted();
      const outcome = await backend.search(query);
      blocks = webSearchBlocks(query, outcome).blocks;
      usage = outcome.usage;
      if (outcome.account) record.account = outcome.account;
      if (outcome.borrowedLabel !== undefined) record.borrowedLabel = outcome.borrowedLabel;
    } catch (e) {
      this.deps.log.warn(`web search via ${settings.provider}: ${(e as Error).message}`);
      return false;
    }

    // The row is the model that searched, not the provider that billed for it: `target` is the id
    // the search ran on, and `purpose` keeps it out of that model's own turns on the model table
    // (a provider-named target read as a model of its own, 2026-10-26).
    record.target = settings.model;
    record.provider = settings.provider;
    record.purpose = "web-search";
    const wantStream = json.stream === true;
    const payload = wantStream ? webSearchSse(model, blocks, 1) : JSON.stringify(webSearchMessage(model, blocks, 1));
    const headers = wantStream
      ? { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" }
      : { "content-type": "application/json" };
    res.writeHead(200, headers).end(payload);
    finish("200", Buffer.byteLength(payload), `web search via ${settings.provider}`, false, usage ? { usage } : undefined);
    return true;
  }

  /** Bind the task's spawn snapshot to its agent, not to x@effort (several tiers can use it). */
  private workerFallbacks(resolved: Resolved, json: Record<string, unknown>, cfg: Config, model: string, key?: string): Resolved {
    let snapshot = key ? this.workerLadders.get(key) : undefined;
    if (!snapshot && Array.isArray(json.messages)) {
      // register.tsx prepends this line to the spawn prompt, not to later history or blocks.
      // Only leading engine reminders may precede it; removing reminders elsewhere can expose prose.
      // Claude Code 2.1.321 sends each reminder as its own leading text block (#164), so blocks whose
      // whole text is reminders are skipped and the first other block is the one that is read.
      const content: unknown = json.messages.find(message => message?.role === "user")?.content;
      const blockText = (block: unknown): string | undefined => block && typeof block === "object" &&
        "type" in block && block.type === "text" && "text" in block && typeof block.text === "string" ? block.text : undefined;
      let text = "";
      if (typeof content === "string") text = content;
      else if (Array.isArray(content)) {
        const first = content.find(block => {
          const t = blockText(block);
          return t === undefined || !onlyReminders(t);
        });
        text = blockText(first) ?? "";
      }
      snapshot = readWorkerLadder(text.replace(/^(?:\s*<system-reminder>[\s\S]*?<\/system-reminder>)+\s*/, ""));
    }
    // Never override an explicit marker/rule that resolved somewhere other than the spawn's model.
    if (!snapshot || snapshot.model !== model) return resolved;
    const picked = resolve(snapshot.model, {}, cfg);
    if (!picked || picked.provider !== resolved.provider || picked.model !== resolved.model || picked.effort !== resolved.effort) return resolved;
    if (key && !this.workerLadders.has(key)) {
      this.workerLadders.set(key, snapshot);
      if (this.workerLadders.size > 10_000) this.workerLadders.delete(this.workerLadders.keys().next().value!);
    }
    const allowed = this.savedLadderTargets(cfg);
    const fallbacks = snapshot.fallbacks.flatMap(id => {
      const target = resolve(id, {}, cfg);
      return target && allowed.some(step => step.provider === target.provider && step.model === target.model && step.effort === target.effort)
        ? [{ provider: target.provider, model: target.model, ...(target.effort ? { effort: target.effort } : {}), ...(target.accountPin ? { accountPin: target.accountPin } : {}) }] : [];
    });
    return { ...resolved, fallbacks, ladderPick: snapshot.pick };
  }

  /** Task text is not authority: even a bound snapshot must remain on the current saved worker set. */
  private savedLadderTargets(cfg: Config): Resolved[] {
    try {
      const saved = readModRoutingSettings(this.deps.home);
      if (!saved.stored) return [];
      const settings = routingSettings(saved.settings);
      const rules = [settings.rules.general, ...Object.values(settings.domainRules ?? {})];
      return rules.flatMap(rule => Object.values(rule.rungs).flatMap(steps => (steps ?? []).flatMap(step => {
        const model = step.target.agent === "general-purpose" ? step.target.model : cfg.aliases[step.target.agent];
        if (!model) return [];
        const target = resolve(`${model.replace(/@[^@]*$/, "")}@${step.effort}`, {}, cfg);
        return target && settings.providers[target.provider] !== false &&
          isAllowed(candidateKey(step.target), target.provider, settings.allow, settings.allowKnown) ? [target] : [];
      })));
    } catch (error) {
      this.deps.log.warn(`worker ladder: saved settings unavailable; not rerouting (${(error as Error).message})`);
      return [];
    }
  }

  private unavailableReason(target: Pick<Resolved, "provider" | "model">): string | undefined {
    const retired = this.modelHealth.get(target.provider, target.model)?.reason;
    if (retired) return retired;
    const exhaustion = this.providerHealth.snapshot()[target.provider];
    if (!exhaustion) return undefined;
    const configured = this.deps.config().providers[target.provider];
    const provider = configured && providerFor(configured, target.model);
    // An explicit key pool knows more than a provider-wide advisory from one spent key.
    if (provider && "credentials" in provider && provider.credentials?.length &&
        this.pool.hasUsable(target.provider, this.credentialsOf(target.provider, provider))) return undefined;
    return exhaustion.reason;
  }

  /**
   * The provider this turn actually goes to. The primary unless every one of its credentials is
   * cooling or quarantined, in which case the first fallback that has something usable takes it.
   *
   * When nothing anywhere is usable the primary is kept: the provider gets to refuse the request
   * rather than the router inventing a refusal, and the answer it gives is what updates the pool.
   */
  private chooseTarget(resolved: Resolved, cfg: Config, log: Logger, ladderKey?: string, why?: { reason?: string }, tokens?: RequestTokens): Resolved {
    if (!resolved.fallbacks?.length) {
      // The turn runs on the primary, so a remembered fallback is over: re-ticking it later must not
      // pull this worker off a primary that is usable. Only the worker's own ladder turn says so: a
      // side request on the same key (WebFetch's reader) carries no ladder and must not end it.
      if (resolved.ladderPick && ladderKey) this.ladderSticky.delete(ladderKey);
      return resolved;
    }
    // A ladder worker with a key keeps the fallback it already moved to (#164). The fallback must
    // still be on the CURRENT ladder (`fallbacks` was filtered against it) and usable; otherwise the
    // normal selection below runs again and its outcome replaces the remembered one.
    const sticky = resolved.ladderPick && ladderKey ? this.ladderSticky.get(ladderKey) : undefined;
    if (sticky) {
      const f = resolved.fallbacks.find(x => x.provider === sticky.provider && x.model === sticky.model &&
        (x.effort ?? resolved.effort) === sticky.effort && !(x.provider === resolved.provider && x.model === resolved.model));
      // A remembered fallback the request no longer fits (the session grew past its window) is not
      // kept; the skip is logged once, by the selection below.
      if (f && this.targetUsable({ ...f, effort: f.effort ?? resolved.effort }, cfg) && this.fallbackFits(f, cfg, undefined, tokens)) {
        log.info(`LADDER pick=${resolved.ladderPick} ${resolved.provider}/${resolved.model} → ${f.provider}/${f.model} reason=sticky`);
        if (why) why.reason = "sticky";
        return this.fallbackRoute(resolved, f);
      }
    }
    const route = this.selectTarget(resolved, cfg, log, why, tokens);
    if (resolved.ladderPick && ladderKey) {
      this.ladderSticky.delete(ladderKey);
      if (route !== resolved) {
        this.ladderSticky.set(ladderKey, { provider: route.provider, model: route.model, effort: route.effort });
        if (this.ladderSticky.size > 10_000) this.ladderSticky.delete(this.ladderSticky.keys().next().value!);
      }
    }
    return route;
  }

  private selectTarget(resolved: Resolved, cfg: Config, log: Logger, why?: { reason?: string }, tokens?: RequestTokens): Resolved {
    const reason = this.unavailableReason(resolved);
    // A ladder worker is not held on a primary just because nothing has been declared exhausted: an
    // API key that every credential of is cooling after a 429 would stall it. `targetUsable` below
    // keeps a primary with any usable credential, and moves one with none to the first usable fallback.
    if (this.targetUsable(resolved, cfg)) return resolved;
    for (const f of resolved.fallbacks ?? []) {
      if (f.provider === resolved.provider && f.model === resolved.model) continue;
      if (!this.targetUsable({ ...f, effort: f.effort ?? resolved.effort }, cfg)) continue;
      if (!this.fallbackFits(f, cfg, log, tokens)) continue;
      log.info(`${resolved.ladderPick ? `LADDER pick=${resolved.ladderPick}` : "FAILOVER"} ${resolved.provider}/${resolved.model} → ${f.provider}/${f.model} reason=${reason ?? "provider_unusable"}`);
      if (why) why.reason = reason ?? "provider_unusable";
      return this.fallbackRoute(resolved, f);
    }
    return resolved;
  }

  /**
   * Whether a fallback can take this request: false only when the window of that provider's model
   * is known and the request's estimated input is larger (issue #207, 2026-12-18: a 65536-token
   * gateway model took a ~200k-token session and answered 413). An unknown window, or a request
   * that cannot be estimated, fits. The estimate is asked only after a window is known, so a route
   * without a known window pays nothing. One line per skip when `log` is given.
   */
  private fallbackFits(f: { provider: string; model: string }, cfg: Config, log: Logger | undefined, tokens: RequestTokens | undefined): boolean {
    if (!tokens) return true;
    const window = targetModelWindow(cfg, f.provider, f.model);
    if (window === undefined) return true;
    const estimate = tokens();
    if (estimate === undefined || estimate <= window) return true;
    log?.info(`FAILOVER skip ${f.provider}/${f.model}: request ~${estimate} tokens > window ${window}`);
    return false;
  }

  private fallbackRoute(resolved: Resolved, f: NonNullable<Resolved["fallbacks"]>[number]): Resolved {
    // The tag names the model that answers, not the one that could not: a log line saying `->m1`
    // for a turn that ran on m2 is the kind of thing that costs an hour to disbelieve.
    return {
      provider: f.provider,
      model: f.model,
      effort: f.effort ?? resolved.effort,
      // An effort it takes from the primary is still the marker's, when the marker chose it.
      ...(f.effort === undefined && resolved.effortFromMarker ? { effortFromMarker: true as const } : {}),
      // A fallback to a pinned worker goes out on that worker's account, as a direct pick would.
      ...(f.accountPin ? { accountPin: f.accountPin } : {}),
      tag: `${resolved.asked}->${f.model} (failover from ${resolved.provider})`,
      kind: resolved.kind,
      asked: resolved.asked,
    };
  }

  /** Only configured route fallbacks, not another account or an invented provider. */
  private unwrittenFallback(resolved: Resolved, attempted: Resolved, cfg: Config, why: "prompt" | "capacity" | "quota", tried?: ReadonlySet<string>, fit?: { log: Logger; tokens: RequestTokens }): Resolved | null {
    for (const f of resolved.fallbacks ?? []) {
      if (f.provider === attempted.provider && f.model === attempted.model) continue;
      if (tried?.has(`${f.provider}\0${f.model}`)) continue;
      if (!this.targetUsable({ ...f, effort: f.effort ?? resolved.effort }, cfg)) continue;
      if (fit && !this.fallbackFits(f, cfg, fit.log, fit.tokens)) continue;
      return {
        provider: f.provider, model: f.model, effort: f.effort ?? resolved.effort,
        ...(f.accountPin ? { accountPin: f.accountPin } : {}),
        tag: `${resolved.asked}->${f.model} (${why} fallback from ${attempted.provider})`,
        kind: resolved.kind, asked: resolved.asked,
      };
    }
    return null;
  }

  /**
   * A native Claude provider that can answer now, with Claude Code's small model: the last resort
   * for the side requests Claude Code makes for itself. Null when no signed-in Claude pool is usable.
   */
  private claudeLastResort(cfg: Config): { provider: string; model: string } | null {
    for (const provider of claudeLastResortProviders(cfg)) {
      if (this.targetUsable({ provider, model: CLAUDE_SMALL_MODEL }, cfg)) return { provider, model: CLAUDE_SMALL_MODEL };
    }
    return null;
  }

  /**
   * Where a request for a Claude model goes when its Model Link to the Antigravity agent is set
   * aside: the routing a bare Claude id gets — the Claude pool, or `route: null` for the app's own
   * login. Undefined when `model` is no Claude id, when its link does not point straight at an
   * Antigravity agent model (a link to another provider whose fallback was the agent keeps its own
   * refusal), or when that routing would not reach Claude itself.
   */
  private claudeWithoutLink(model: unknown, json: Record<string, unknown>, cfg: Config, kind: RequestKind, claudePool: boolean): { route: Resolved | null } | undefined {
    if (typeof model !== "string") return undefined;
    const base = model.split("@")[0]!;
    if (!base.startsWith("claude-")) return undefined;
    const link = cfg.routes[base] ?? cfg.routes[base.replace(/-\d{8}$/, "")];
    if (!link || cfg.providers[link.provider]?.type !== "antigravity-cli") return undefined;
    const routes = { ...cfg.routes };
    delete routes[base];
    delete routes[base.replace(/-\d{8}$/, "")];
    const decision = decide(model, json, { ...cfg, routes }, kind, claudePool);
    if (decision.refusal) return undefined;
    if (decision.route && cfg.providers[decision.route.provider]?.type !== "anthropic") return undefined;
    return { route: decision.route };
  }

  /**
   * Where a side request the Antigravity agent declined goes when its route has nothing left: the
   * `smallFast` slot's model (`cli.models.smallFast`), placed the way any requested model is — alias,
   * route and its fallbacks, the provider that declares it, the Claude pool — and `route: null` for a
   * Claude id nothing routes (the app's own login). Undefined with no slot, a slot nothing can place,
   * a slot that is an Antigravity agent model itself (it declines these too), one already tried, or
   * one whose provider cannot answer now (a Claude pool with no eligible, not-cooling, not-paused account).
   */
  private sideRequestSlot(cfg: Config, log: Logger, tried: ReadonlySet<string>, claudePool: boolean): { route: Resolved | null; model: string; fallbacks: NonNullable<Resolved["fallbacks"]> } | undefined {
    const slot = cfg.cli.models?.smallFast?.trim();
    if (!slot) return undefined;
    const model = slot.split("@")[0]!;
    // An empty body: the declined request's own marker line (a worker's) must not pick the slot's target.
    const decision = decide(slot, {}, cfg, "turn", claudePool);
    if (decision.refusal) return undefined;
    if (!decision.route) return model.startsWith("claude-") ? { route: null, model, fallbacks: [] } : undefined;
    const placed = decision.route;
    const route = this.chooseTarget(placed, cfg, log);
    const configured = cfg.providers[route.provider];
    if (!configured) return undefined;
    const type = providerFor(configured, route.model).type;
    if (type === "antigravity-cli" || tried.has(`${route.provider}\0${route.model}`)) return undefined;
    // Usable now, a Claude pool included: with every account cooling or paused the slot would send on
    // a cooling credential or answer 401, where the agent's own 400 is the honest answer.
    if (!this.targetUsable(route, cfg)) return undefined;
    const fallbacks = (placed.fallbacks ?? [])
      .filter((f) => !(f.provider === route.provider && f.model === route.model))
      .map((f) => {
        const effort = f.effort ?? placed.effort;
        return effort === undefined ? f : { ...f, effort };
      });
    return { route: { ...route, kind: "turn" }, model: route.model, fallbacks };
  }

  private targetUsable(target: Pick<Resolved, "provider" | "model"> & { effort?: string | undefined }, cfg: Config): boolean {
    const configured = cfg.providers[target.provider];
    if (!configured || this.unavailableReason(target)) return false;
    const provider = providerFor(configured, target.model);
    if (provider.type === "anthropic") {
      if (!isTargetProvider(provider)) return false;
      if (provider.auth === "api-key") {
        try { nativeAnthropicHeaders(provider); return true; }
        catch { return false; }
      }
      const accounts = this.claudeAccounts.peekCredentials();
      // A pool whose accounts have all spent this model's own weekly window cannot answer it, though
      // each can answer other models: the ladder must see that, or a Fable slot never falls over.
      const family = claudeModelFamily(target.model);
      this.restSpentScopes(target.provider, accounts, family);
      return accounts.length > 0 && this.pool.hasUsable(target.provider, accounts, family);
    }
    if (provider.type === "chatgpt") return this.chatgpt(target.provider, provider).hasUsable();
    if (provider.type === "google" && provider.auth === "antigravity") return this.google(target.provider, provider).hasUsable(target.model, target.effort);
    // Retired (§4d-iv): it answers nothing, so a slot, a ladder and the side-request Claude last
    // resort pick past it before anything is sent.
    if (provider.type === "google" && provider.auth === "antigravity-acp") return false;
    return this.pool.hasUsable(target.provider, this.credentialsOf(target.provider, provider));
  }

  /**
   * Tell the pool how a translated provider's turn went. These adapters hold their own credential —
   * an OAuth grant, or configured headers — so there is one of it, but the pool still has to hear
   * about the result or `hasUsable` says yes forever and a slot can never fail over away.
   *
   * A status of 0 means the attempt threw before an answer, which is a connect failure.
   */
  private recordOutcome(provider: string, status: number): void {
    const id = "default";
    if (status >= 400 || status === 0) this.pool.penalise(provider, id, status);
    else if (status > 0) this.pool.succeed(provider, id);
  }

  /**
   * A provider's credentials as a pool. A provider that declares none has exactly the one it always
   * had, under a fixed id so its health survives config edits that do not touch it.
   */
  private credentialsOf(name: string, provider: Config["providers"][string], includePaused = false): Credential[] {
    const declared = (provider as { credentials?: Credential[] }).credentials;
    if (declared && declared.length > 0) return includePaused ? declared : declared.filter((credential) => !credential.paused);
    const headers = ("headers" in provider && provider.headers) || {};
    const configured = this.deps.config().providers[name] ?? provider;
    const configuredHeaders = ("headers" in configured && configured.headers) || {};
    const fingerprint = crypto.createHash("sha256").update(JSON.stringify({
      headers: Object.entries(configuredHeaders).map(([key, value]): [string, string] => [key.toLowerCase(), value]).sort(([a], [b]) => a.localeCompare(b)),
      ...(configured.type === "command-code" ? {
        transport: configured.transport ?? "provider",
        apiKey: configured.apiKey ?? "",
        cli: configured.cli ?? "",
        envKey: configured.transport === "cli" ? "" : (process.env.COMMAND_CODE_API_KEY ?? ""),
        authMtime: configured.transport === "api" ? (() => {
          try { return String(fs.statSync(path.join(commandCodeHome(), "auth.json")).mtimeMs); }
          catch { return ""; }
        })() : "",
      } : {}),
    })).digest("hex");
    const previous = this.implicitCredentialHeaders.get(name);
    if (previous !== undefined && previous !== fingerprint) {
      this.pool.clear(name, "default");
      if (configured.type === "command-code") this.providerHealth.clear(name);
    }
    this.implicitCredentialHeaders.set(name, fingerprint);
    return [{ id: "default", headers }];
  }

  /** Only explicit labels or configured ordinals are public; runtime ids may be secrets. */
  private credentialLabel(name: string, credential: Credential, available: readonly Credential[]): string {
    const provider = this.deps.config().providers[name];
    const configured = provider && "credentials" in provider ? provider.credentials : undefined;
    const credentials = configured?.length ? configured : available;
    const index = credentials.findIndex((candidate) => candidate.id === credential.id);
    // A token refresh between the turn's first pick and its in-turn retry gives the same account a
    // new runtime id, which the first pick's list does not contain. Match the durable owner so the
    // log and requests.jsonl name the account that answered instead of `#0` (2026-11-07).
    const owner = credential.ownerId;
    const ordinal = index >= 0 ? index
      : owner ? credentials.findIndex((candidate) => "ownerId" in candidate && candidate.ownerId === owner) : -1;
    const secrets = credentialHeaderValues(credentials.flatMap((candidate) => Object.entries(candidate.headers)));
    // OAuth labels are derived from account emails, not operator-supplied key labels.
    const label = !credential.ownerId && credential.label ? redactErrorText(credential.label, secrets, 80) : "";
    return label || (ordinal >= 0 ? `#${ordinal + 1}` : owner?.slice(0, 8) ?? "-");
  }

  /** The conversation that produced the answer a `continue` names, when this router remembers it. */
  private continuedConversation(json: Record<string, unknown>): string | undefined {
    const thread = json.thread as { type?: unknown; previous_message_id?: unknown } | undefined;
    if (!thread || typeof thread !== "object" || thread.type !== "continue") return undefined;
    return typeof thread.previous_message_id === "string" ? this.threadAffinity.lookup(thread.previous_message_id) : undefined;
  }

  /**
   * Put back, on a native `continue` already rewritten for its route, the effort its thread's
   * previous answer was sent with — only when the missing marker is all that explains the
   * difference: a marker set that effort, the continue's own marker chose none, and the continue
   * was asked for under the same model id, with the same client effort, for the same provider and
   * model. Returns the entry applied. Anything else — an unknown id, an effort the configuration
   * decided, a newly honoured marker, a changed `@effort` in the model id or a changed explicit
   * `output_config.effort`, another target — leaves the body as resolved, so a real change still
   * reaches Anthropic (which refuses it once and the CLI starts over, as without the router).
   */
  private continuedEffort(json: Record<string, unknown>, route: Resolved, clientEffort: string | undefined, log: Logger): ThreadEffort | undefined {
    const thread = json.thread as { type?: unknown; previous_message_id?: unknown } | undefined;
    if (!thread || typeof thread !== "object" || thread.type !== "continue" || typeof thread.previous_message_id !== "string") return undefined;
    if (route.effortFromMarker) return undefined;
    const kept = this.threadEffort.lookup(thread.previous_message_id);
    if (!kept?.marked || kept.asked !== route.asked || kept.provider !== route.provider || kept.model !== route.model) return undefined;
    if (kept.clientEffort !== clientEffort) return undefined;
    const now = effortOf(json);
    if (kept.effort === now) return kept;
    // Written after the clamp, as it was sent: clamping it again could move it a second step.
    const output = { ...(json.output_config as Record<string, unknown> | undefined) };
    if (kept.effort === undefined) delete output.effort;
    else output.effort = kept.effort;
    if (Object.keys(output).length > 0) json.output_config = output;
    else delete json.output_config;
    log.info(`thread continue keeps effort ${kept.effort ?? "-"} (resolved ${now ?? "-"}) for ${route.asked}`);
    return kept;
  }

  clearCredentialCooldown(provider: string, id: string): void {
    this.pool.clear(provider, id);
  }

  claudeClearCooldown(ownerId: string): void {
    const owners = this.claudeAccounts.cooldownOwners(ownerId);
    for (const [name, provider] of Object.entries(this.deps.config().providers)) {
      if (provider.type !== "anthropic" || provider.auth !== "claude-code") continue;
      for (const owner of owners) this.pool.clearOwner(name, owner);
    }
  }

  /**
   * Rest a model family on every account whose latest usage reading already shows that family's weekly
   * window spent with its reset ahead, so the account is skipped for that family before a request is
   * spent on it. Reads the cached readings only; nothing is fetched. A family the pool has no scope for
   * (undefined) rests nothing.
   */
  private restSpentScopes(provider: string, credentials: readonly Credential[], family: string | undefined): void {
    if (!family) return;
    for (const credential of credentials) {
      const wait = this.claudeUsage.spentScopeResetMs(credential, family);
      if (wait !== undefined) this.pool.restScope(provider, credential, family, wait);
    }
  }

  /** Health of every credential the config declares, for the dashboard. */
  credentialHealth(): Record<string, ReturnType<CredentialPool["report"]>> {
    const cfg = this.deps.config();
    const out: Record<string, ReturnType<CredentialPool["report"]>> = {};
    for (const [name, provider] of Object.entries(cfg.providers)) {
      const creds = provider.type === "anthropic" && provider.accountPool
        ? this.claudeAccounts.peekCredentials()
        : this.credentialsOf(name, provider, true);
      const localAcp = provider.type === "google" && provider.auth === "antigravity-acp";
      if (!localAcp && !(provider.type === "anthropic" && provider.accountPool) && !("credentials" in provider && provider.credentials?.length)) continue;
      const claudePool = provider.type === "anthropic" && provider.accountPool === true;
      out[name] = this.pool.report(name, creds).map((base) => {
        const credential = creds.find((candidate) => candidate.id === base.id);
        // A Claude account whose one model family is resting is still ready for the rest; the resting
        // family is shown beside it rather than by cooling the whole account.
        const scopes = claudePool ? this.pool.scopeCooldowns(name, base.id) : {};
        const report = Object.keys(scopes).length > 0 ? { ...base, scopes } : base;
        return credential?.ownerId ? { ...report, id: credential.ownerId } : report;
      });
    }
    return out;
  }

  private agentFor(provider: string, protocol: "http:" | "https:", host?: string): http.Agent | https.Agent {
    // This machine is never reached through a proxy; NO_PROXY cannot spell out all of 127/8.
    const proxy = host && isLoopbackHost(host) ? undefined : this.outboundProxy();
    const key = `${provider}|${protocol}|${proxyKey(proxy)}`;
    let a = this.providerAgents.get(key);
    if (!a) {
      a = proxiedAgent(protocol === "https:" ? new https.Agent(agentOptions(proxy)) : new http.Agent(agentOptions(proxy)), proxy);
      this.providerAgents.set(key, a);
    }
    return a;
  }
}

/** True when the text is one or more `<system-reminder>…</system-reminder>` elements and whitespace, nothing else. */
function onlyReminders(text: string): boolean {
  let at = 0;
  let found = false;
  for (;;) {
    while (at < text.length && /\s/.test(text[at]!)) at++;
    if (at >= text.length) return found;
    if (!text.startsWith("<system-reminder>", at)) return false;
    const end = text.indexOf("</system-reminder>", at);
    if (end < 0) return false;
    at = end + "</system-reminder>".length;
    found = true;
  }
}

/**
 * Let the ordinary adapters prepare their usual errors without committing one to the client.
 * Successful responses stream directly, with real backpressure; no body is buffered. Once a
 * success header is sent this becomes a transparent response, including mid-stream failures.
 */
function deferErrorResponse(response: http.ServerResponse, discarded: () => boolean): http.ServerResponse {
  let error = false;
  const guarded = new globalThis.Proxy(response, {
    get(target, key) {
      if (key === "writeHead") return (...args: unknown[]) => {
        if (discarded()) return guarded;
        error = typeof args[0] === "number" && (args[0] < 200 || args[0] >= 300) && !target.headersSent;
        return error ? guarded : Reflect.apply(target.writeHead, target, args);
      };
      if (key === "write" || key === "end" || key === "flushHeaders" || key === "destroy") return (...args: unknown[]) => {
        if (discarded() || error || (key === "destroy" && !target.headersSent)) return guarded;
        return Reflect.apply(target[key], target, args);
      };
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return guarded;
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolveP, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    req.on("data", (c: Buffer) => {
      n += c.length;
      if (n > MAX_BODY) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolveP(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
