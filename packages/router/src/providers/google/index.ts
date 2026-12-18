// Google Gemini adapter. The two HTTP backends share a translation:
//
//   auth "api-key"     AI Studio: Anthropic Messages in, Gemini `generateContent` (or its SSE stream)
//                      out, translated back. Key on `x-goog-api-key`.
//   auth "antigravity" Cloud Code Assist / Antigravity: a Google subscription OAuth token, the same
//                      Gemini body wrapped in the CCA envelope, several accounts rotating.
//
// A third mode, "antigravity-acp", launches the local CLI as an ACP agent (acp.ts).
// The HTTP transport lives in transport.ts, the translation in translate.ts, the account store in
// accounts.ts, the sign-in in login.ts, and the CCA wire facts in antigravity.ts.
//
// The same reliability rules the other translated adapters follow apply here: the turn is retried
// with `fetchWithRetry` before any byte reaches the client, a stream that closes without Gemini
// saying it finished is an `overloaded_error` (§5 muse), and usage is reported only from what the
// vendor sent. The antigravity path picks the account the conversation is sticky to and moves to the
// next one only on a refusal that has not reached the client (§4 Credential pools).

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { GoogleProvider, ProviderModel } from "../../config.ts";
import type { Logger } from "../../log.ts";
import type { RequestUsage } from "../../requestlog.ts";
import { exhaustionHeaders, modelDeprecation, providerExhaustion, type ModelUnavailable, type ProviderExhaustion } from "../../health.ts";
import { CredentialPool, pinnedCredential, retryAfterMs } from "../../pool.ts";
import { credentialHeaderValues, redactErrorText } from "../../redact.ts";
import { SseParser } from "../chatgpt/sse.ts";
import { fetchWithRetry } from "../retry.ts";
import { FINGERPRINT_BLOCK_HINT, isCloudflareFingerprintBlock } from "../openai/index.ts";
import { StartInputs } from "../start-input.ts";
import { estimateTokens, formatSse, GoogleStreamMapper, toGeminiRequest, type GeminiRequest } from "./translate.ts";
import { antigravityBaseUrl, createTransport, credentialParts, googleBaseUrl, resolveApiKey, type GoogleTransport } from "./transport.ts";
import { ThoughtSignatureStore, type ThoughtSignatureSink } from "./thoughtSignatures.ts";
import { AcpConversations } from "./acp-conversations.ts";
import { conversationKey, serverToolNames, toolNameRestoreMap, type AnthropicRequest } from "../chatgpt/translate.ts";
import { GoogleAccountPool, type GoogleAccountSummary, type GoogleCredential, type FetchLike } from "./accounts.ts";
import { fetchAvailableModels, LearnedCatalogue, mergeHostCatalogues, resolveAntigravityWireModel, staticAntigravityModels, GOOGLE_OAUTH, type HostMap, type MergedCatalogue, type ParsedHostCatalogue } from "./antigravity.ts";
import { writeJsonAtomic } from "../../locked-file.ts";
import { antigravityQuotaScope, GoogleUsage, type QuotaGroup } from "./usage.ts";
import { ANTIGRAVITY_PROMPT_REFUSAL_MESSAGE, isAntigravityPromptRefusal } from "./prompt-refusal.ts";
import { promptAdditions } from "../../identity.ts";
import type { RequestKind } from "../../routing.ts";
import { drained, mayPing } from "../stream-writer.ts";

const PING_MS = 15_000;
/** How long the CCA model list is reused before asking again. */
const MODELS_CACHE_MS = 60 * 60 * 1000;

// `requestSpecific`: the failure is this request's content, not the account's (agy's give-up notice,
// a 429 Google answers to Claude Code's system prompt): the proxy rests neither the credential nor the provider.
export type GoogleOutcome = { account?: string; upstreamStatus?: number; retryAfterMs?: number | undefined; errorBody?: string; status: number; bytes: number; note?: string; usage?: RequestUsage; stopReason?: string; messageId?: string; upstreamCalled?: false; refusal?: "no-account" | "prompt-incompatible"; exhaustion?: ProviderExhaustion | undefined; modelUnavailable?: ModelUnavailable | undefined; requestSpecific?: true } & (
  | { kind?: "response" }
  // No status or bytes have reached the client; the proxy may try one route fallback.
  | { kind: "prompt-incompatible"; status: 400; bytes: 0; errorBody: string }
  // Google has no capacity for the model (see `isModelCapacityExhausted`). Unwritten as above.
  | { kind: "model-capacity"; status: 529; bytes: 0; errorBody: string }
  // The local ACP agent hit a rate or quota limit before anything was written. Unwritten as above;
  // `headers` carry its retry-after and exhaustion evidence when no fallback takes the turn.
  | { kind: "rate-limited"; status: 429; bytes: 0; errorBody: string; headers: Record<string, string> }
);

/**
 * The credential this turn goes out on (`Credential.headers` from the provider's pool), and how to
 * ask for the next one when the upstream refuses this one. The same handoff the OpenAI-compatible
 * adapter takes: the proxy owns the pool, and nothing has reached the client here yet, so another
 * key can still answer the first ask (#112).
 */
export type GoogleCredentialHandoff = {
  headers: Record<string, string>;
  next?: (status: number, retryAfterMs: number | undefined, body: string) => Record<string, string> | null;
};

/**
 * How often a turn asks again when Google says it has no capacity for the model, and how long it
 * waits first. A few slower asks rather than the ten-in-a-row ladder: each refusal took seconds to
 * arrive (41–103 s for ten on 2026-10-20), and capacity does not come back in 250 ms. Mutable only so
 * tests can shorten the waits.
 */
export const capacityRetry = { delaysMs: [3_000, 6_000] as number[] };

/**
 * Cloud Code Assist saying the **model** has no capacity on its servers — not the account, not its
 * quota. Measured 2026-10-20 on the daily host for `gemini-3.8-flash-high`: HTTP 503,
 * `{"error":{"code":503,"status":"UNAVAILABLE","message":"No capacity available for model … on the
 * server","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":
 * "MODEL_CAPACITY_EXHAUSTED","domain":"cloudcode-pa.googleapis.com","metadata":{"model":…,
 * "OVERLOADED_TOO_MANY_RETRIES_PER_REQUEST":"true",…}}]}}`. Recognised by the ErrorInfo reason alone;
 * any other 503 keeps the ordinary transient handling.
 */
export function isModelCapacityExhausted(status: number, text: string): boolean {
  if (status !== 503) return false;
  try {
    const details = (JSON.parse(text) as { error?: { details?: unknown } } | null)?.error?.details;
    return Array.isArray(details) && details.some((d) => typeof d === "object" && d !== null && (d as { reason?: unknown }).reason === "MODEL_CAPACITY_EXHAUSTED");
  } catch {
    return false;
  }
}

/** Include escaped/folded spellings that a transport exception may echo. */
function redactGoogleError(text: string, secrets: readonly string[]): string {
  return redactErrorText(text, secrets.flatMap(secret => [
    secret, secret.replace(/\s+/g, " ").trim(), JSON.stringify(secret).slice(1, -1),
  ]), 2000);
}

function anthropicError(status: number, type: string, message: string): { status: number; body: string } {
  return { status, body: JSON.stringify({ type: "error", error: { type, message } }) };
}

/** The HTTP status Anthropic uses for each error type a mapper can report. */
function failureStatus(failure: { type: string } | undefined): number {
  return failure?.type === "overloaded_error" ? 529 : failure?.type === "rate_limit_error" ? 429 : failure?.type === "authentication_error" ? 401 : 502;
}

function vendorMessage(text: string): string {
  try {
    const json = JSON.parse(text) as { error?: { message?: unknown; status?: unknown }; message?: unknown };
    const message = json.error?.message ?? json.message;
    const status = json.error?.status;
    const detail = typeof message === "string" ? message : "";
    const suffix = typeof status === "string" ? ` (${status})` : "";
    if (detail || suffix) return `${detail}${suffix}`.slice(0, 500) || "upstream request failed";
  } catch { /* retain the response text */ }
  return text.replace(/\s+/g, " ").trim().slice(0, 500) || "upstream request failed";
}

/**
 * Google reports a bad key two ways: a 401/403, and a **400 whose body carries
 * `status: "API_KEY_INVALID"`** (the Generative Language API's own shape, and what the probe meets
 * for a wrong AI Studio key). Reading the 400 as a generic invalid request would send the user to
 * check their request body for a key that was never the problem. Cloud Code Assist answers a refused
 * OAuth token with `UNAUTHENTICATED`/`PERMISSION_DENIED` in the same shape.
 */
export function googleLooksLikeAuth(status: number, text: string): boolean {
  if (status === 401) return true;
  if (/\b(API_KEY_INVALID|PERMISSION_DENIED|UNAUTHENTICATED|API key not valid|invalid api key)\b/i.test(text)) return true;
  return false;
}

/**
 * Stricter than `googleLooksLikeAuth`, for walking an api-key pool on HTTP 400/403 only: the
 * structured error must name an auth reason, so a prompt that merely quotes one never rotates keys.
 */
export function googleKeyRejected(status: number, text: string): boolean {
  if (status !== 400 && status !== 403) return false;
  try {
    const error = (JSON.parse(text) as { error?: { status?: unknown; details?: { reason?: unknown }[] } } | null)?.error;
    const authReasons = new Set(["API_KEY_INVALID", "PERMISSION_DENIED", "UNAUTHENTICATED"]);
    return typeof error?.status === "string" && authReasons.has(error.status) ||
      Array.isArray(error?.details) && error.details.some(detail => typeof detail?.reason === "string" && authReasons.has(detail.reason));
  } catch {
    return false;
  }
}

/**
 * The wait a Google 429 asks for. Google APIs state it in the error body rather than a header — a
 * `google.rpc.RetryInfo` detail with `retryDelay: "<seconds>s"`
 * (https://cloud.google.com/apis/design/errors#error_details) — so an account would otherwise rest
 * for the pool's default whether the limit lifts in seconds or in hours.
 */
export function googleRetryDelayMs(text: string): number | undefined {
  const match = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(text);
  return match ? Math.ceil(Number(match[1]) * 1000) : undefined;
}

/**
 * Whether a 429 says one quota group of the account is spent, not the account: an ErrorInfo with
 * `reason: "QUOTA_EXHAUSTED"` naming a `metadata.model` in the same group as the turn's model.
 * Measured 2026-10-23 for claude-opus-5-5-low ("Individual quota reached … Resets in 4h51m35s",
 * `quotaResetDelay` beside it), while the account's Gemini group read 0.3% used. A 429 without that
 * proof (a per-minute limit, the generic RESOURCE_EXHAUSTED, a detail naming no model) is still read
 * as the whole account's. `learned` is the provider's own catalogue knowledge, so a refusal naming
 * a tier of a learned family is read as that family's.
 */
export function isGroupQuotaExhausted(status: number, text: string, scope: string, learned?: LearnedCatalogue): boolean {
  if (status !== 429) return false;
  try {
    const details = (JSON.parse(text) as { error?: { details?: unknown } } | null)?.error?.details;
    if (!Array.isArray(details)) return false;
    return details.some((d) => {
      const detail = d as { reason?: unknown; metadata?: { model?: unknown } } | null;
      const model = detail?.metadata?.model;
      return detail?.reason === "QUOTA_EXHAUSTED" && typeof model === "string" && antigravityQuotaScope(model, learned) === scope;
    });
  } catch {
    return false;
  }
}

/**
 * The pool scope (pool.ts) a quota group rests in: the group on one Cloud Code Assist host, as
 * `3p@daily-cloudcode-pa.googleapis.com`. Each host counts its own quota (usage.ts reads them apart),
 * so a group spent on one host still answers on the other.
 */
export function antigravityScopeKey(group: string, host: string): string {
  return `${group}@${new URL(host).host}`;
}

/** The group's name in a refusal: what is spent, and what still answers. */
const GROUP_NAMES: Record<string, { spent: string; other: string }> = {
  "3p": { spent: "Claude/GPT", other: "Gemini" },
  gemini: { spent: "Gemini", other: "Claude/GPT" },
  argon: { spent: "Gemini 4 Argon", other: "other Gemini and Claude/GPT" },
  hydrogen: { spent: "Gemini 4 Hydrogen", other: "other Gemini and Claude/GPT" },
};

/** A learned model's scope is its family's id (`LearnedCatalogue.cliScope`), so the refusal names the model. */
function groupNames(group: string): { spent: string; other: string } {
  return Object.hasOwn(GROUP_NAMES, group) ? GROUP_NAMES[group]! : { spent: group, other: "the other" };
}

/**
 * Where what each provider's catalogue listed outside the tables is kept, so a start that cannot
 * read the catalogue still knows it: `{ version, providers: { <provider name>: LearnedSnapshot } }`.
 * Per provider, because two providers may pin different hosts and each keeps only the hosts it asks.
 */
export const LEARNED_MODELS_FILE = "antigravity-models.json";
const LEARNED_MODELS_VERSION = 2;

/**
 * The lists another stored provider kept for the hosts in `asked`: the first provider that asks
 * exactly those hosts (the same pin, or the same unpinned pair), which is the one the admin probe
 * shows an unsaved provider. Only when none does, for each host the first stored provider that
 * has that host.
 */
function listsOfOthers(stored: Record<string, unknown>, asked: readonly string[]): Record<string, unknown> {
  const entries = Object.values(stored).filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object" && !Array.isArray(entry));
  const same = entries.find((entry) => {
    const keys = Object.keys(entry);
    return keys.length === asked.length && asked.every((host) => Object.hasOwn(entry, host));
  });
  if (same) return { ...same };
  const lists: Record<string, unknown> = {};
  for (const host of asked) {
    const entry = entries.find((e) => Object.hasOwn(e, host));
    if (entry) lists[host] = entry[host];
  }
  return lists;
}

/**
 * Every provider's stored lists in `home`; none when the file is absent, unreadable or of another
 * version. `newer` says a later build wrote it, whose format is not this one's to overwrite.
 */
function readLearnedFile(home: string): { providers: Record<string, unknown>; newer: boolean } {
  try {
    const stored = JSON.parse(fs.readFileSync(path.join(home, LEARNED_MODELS_FILE), "utf8")) as { version?: unknown; providers?: unknown } | null;
    const version = stored?.version;
    if (typeof version === "number" && version > LEARNED_MODELS_VERSION) return { providers: {}, newer: true };
    const providers = version === LEARNED_MODELS_VERSION ? stored?.providers : undefined;
    return { providers: providers && typeof providers === "object" && !Array.isArray(providers) ? { ...(providers as Record<string, unknown>) } : {}, newer: false };
  } catch {
    return { providers: {}, newer: false };
  }
}

/**
 * How long a catalogue read that missed a host or a client family stands before it is asked again.
 * It doubles, up to the hour, while the same asks keep failing, so an ask that never answers for
 * this account is not repeated every five minutes for good.
 */
const PARTIAL_MODELS_CACHE_MS = 5 * 60 * 1000;

/**
 * The page Google sends an account to when it wants the person behind it checked before Cloud
 * Code Assist will answer: a 403 `PERMISSION_DENIED` whose ErrorInfo reason is
 * `VALIDATION_REQUIRED`, with the page in `metadata.validation_url` (measured 2026-10-02 on a newly
 * signed-in account). A fresh token does not help — only the person finishing that page does — so
 * this is not read as a credential refusal. Only a Google accounts URL is passed on, because the
 * dashboard turns it into a link.
 */
export function googleValidationUrl(text: string): string | undefined {
  try {
    const details = (JSON.parse(text) as { error?: { details?: { reason?: string; metadata?: { validation_url?: unknown } }[] } }).error?.details ?? [];
    const url = details.find((d) => d.reason === "VALIDATION_REQUIRED")?.metadata?.validation_url;
    return typeof url === "string" && url.startsWith("https://accounts.google.com/") ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Google's own ban on the account: a 403 `PERMISSION_DENIED` whose ErrorInfo reason is
 * `TOS_VIOLATION` (measured 2026-11-06, router.log.1: "This service has been disabled in this
 * account for violation of Terms of Service. Please submit an appeal…"). Only the person appealing
 * can clear it, so it is a dead credential: refreshing the token and replaying the turn changed
 * nothing and kept the account in rotation (73 such 403s and 39 replays on one account in one night).
 */
export function googleTosViolation(status: number, text: string): boolean {
  if (status !== 403) return false;
  try {
    const error = (JSON.parse(text) as { error?: { details?: { reason?: unknown }[] } } | null)?.error;
    return Array.isArray(error?.details) && error.details.some((detail) => detail?.reason === "TOS_VIOLATION");
  } catch {
    return false;
  }
}

export function mapHttpError(status: number, text: string): { status: number; body: string } {
  const message = `Google provider: ${vendorMessage(text)}`;
  if (status === 403 && isCloudflareFingerprintBlock(text)) return anthropicError(403, "permission_error", `Google provider: ${FINGERPRINT_BLOCK_HINT}`);
  if (status === 429) return anthropicError(429, "rate_limit_error", message);
  if (googleLooksLikeAuth(status, text)) return anthropicError(401, "authentication_error", message);
  if (status === 403) return anthropicError(403, "permission_error", message);
  if (status >= 500) return anthropicError(529, "api_error", message);
  return anthropicError(400, "invalid_request_error", message);
}

function write(res: http.ServerResponse, value: string): number {
  if (res.writableEnded || res.destroyed) return 0;
  res.write(value);
  return Buffer.byteLength(value);
}

/** One account as the dashboard shows it: who, whether it is in rotation, and why it is not. */
export type GoogleAccountStatus = GoogleAccountSummary & {
  state: "ready" | "cooling" | "quarantined" | "paused" | "needs-login" | "needs-verification";
  cooldownSeconds?: number;
  /**
   * Seconds until each resting quota group is usable again, keyed by group and host
   * (`antigravityScopeKey`, e.g. `3p@daily-cloudcode-pa.googleapis.com`), while the account itself
   * stays in rotation for the others. Absent when no group rests.
   */
  quotaCooldowns?: Record<string, number>;
  /** Google's page for finishing the check, while the account is `needs-verification`. */
  verifyUrl?: string;
  active: boolean;
  inUse: boolean;
};

/** How a send across the accounts ended. */
type SendResult =
  | { kind: "ok"; upstream: Response; credential: GoogleCredential }
  | { kind: "prompt-refused"; account: string }
  | { kind: "no-capacity"; text: string; asks: number; account: string }
  | { kind: "refused"; status: number; text: string; account: string; retryAfterSeconds?: number; verify?: { url: string; account: string }; group?: string }
  /** `group`: only that quota group rests everywhere; the accounts still answer the other one. */
  | { kind: "all-resting"; backMs?: number; group?: string }
  | { kind: "no-account" }
  | { kind: "unreachable"; error: Error }
  | { kind: "aborted" };

export class GoogleAdapter {
  private readonly acpSessions: AcpConversations;
  close() { return this.acpSessions.close(); }
  /** Retire this adapter's ACP workers once their requests end; `purge` when the provider was removed. */
  closeWhenIdle(purge = false) { this.acpSessions.closeWhenIdle(purge); }
  /** The ACP workers a replacing ACP adapter carries on, so a settings save cuts no reply. */
  acpConversations(): AcpConversations | undefined { return this.cfg.auth === "antigravity-acp" ? this.acpSessions : undefined; }
  readonly name: string;
  private readonly cfg: GoogleProvider;
  private readonly log: Logger;
  private readonly accounts: GoogleAccountPool;
  /** Per-account quota, for the status bar's limits row (`GET /api/limits`). */
  private readonly usage: GoogleUsage;
  /** Cooldowns and conversation stickiness, shared with the proxy's other credential pools. */
  private readonly pool: CredentialPool;
  private readonly startInputs = new StartInputs();
  /** Thought signatures keyed by the tool_use id we minted; survives across turns of one process. */
  private readonly thoughtSignatures = new ThoughtSignatureStore();
  /** The account that answered last, for the dashboard's "active" mark. */
  private activeOwner: string | null = null;
  /** Accounts Google wants checked, with its page for it; cleared when the account next answers. */
  private readonly verifyUrls = new Map<string, string>();
  private modelsCache: { at: number; models: ProviderModel[]; hosts: HostMap; /** How long this read stands: the hour, or less when a host or a CLI ask did not answer. */ ttlMs: number } | null = null;
  /**
   * Each host's catalogue as last read whole. An ask that did not answer says nothing, so a host
   * that fails, or whose CLI ask fails, at a later read keeps what it showed before: a single
   * failed ask at the hourly re-read used to drop the host from the map and move every conversation
   * to the other host and back (new prompt cache, other quota, thought signatures lost).
   */
  private hostCatalogues = new Map<string, ParsedHostCatalogue>();
  /** Which asks the last read missed, and for how many reads running. */
  private partialShape = "";
  private partialStreak = 0;
  private modelsInFlight: Promise<ProviderModel[] | null> | null = null;
  /** When the last listing attempt failed, so a turn does not retry an unreadable catalogue every time. */
  private modelsFailedAt = Number.NEGATIVE_INFINITY;
  /** The fetch the adapter's side calls use (model listing, and the account store); injectable for tests. */
  private readonly fetchImpl: FetchLike | undefined;
  private readonly home: string;
  /**
   * What this provider's catalogue listed outside the tables (`LearnedCatalogue`): its own, read
   * from `home` at start and taken from every readable catalogue after. Empty for the api-key mode.
   */
  private readonly learned: LearnedCatalogue;
  /** When saving the learned lists last failed; it is tried again when they change or the hour is up. */
  private learnedSaveFailedAt = Number.NEGATIVE_INFINITY;

  /**
   * `inherit` is the learned lists of the adapter this one replaces (the same provider, rebuilt
   * because its configuration changed): what that one read is still true, and the stored file is
   * only a best-effort copy of it. `acpSessions` are the ACP workers of the adapter this one
   * replaces, when both are ACP: replies in flight on them finish, and warm ones stay warm.
   */
  constructor(name: string, cfg: GoogleProvider, home: string, log: Logger, pool = new CredentialPool(), fetchImpl?: FetchLike, inherit?: unknown, acpSessions?: AcpConversations) {
    this.name = name;
    this.acpSessions = acpSessions ?? new AcpConversations(home, name, message => log.warn(message));
    this.cfg = cfg;
    this.log = log;
    this.pool = pool;
    this.fetchImpl = fetchImpl;
    this.home = home;
    // What the last readable catalogue listed outside the tables, before any turn. Only the hosts
    // this provider asks are kept: a pinned `url` never borrows a tier another host listed.
    //
    // A provider with no lists of its own yet (just saved, or renamed) starts from what another
    // provider of this home stored for the same hosts (the one that asks exactly the hosts this one
    // does, as the form's probe shows; else per host the first that has it). The accounts are the
    // home's, not the provider's, so a host answers both alike; and the provider form shows a provider that is not
    // saved yet the catalogue of one that asks its hosts. Without this the saved provider would
    // offer a model it knows nothing of until its own list is read, and send it as an unknown id
    // under the IDE User-Agent.
    if (cfg.auth === "antigravity") {
      const asked = cfg.url ? [antigravityBaseUrl(cfg.url)] : GOOGLE_OAUTH.hosts;
      const stored = readLearnedFile(home).providers;
      const handed = inherit && typeof inherit === "object" && Object.keys(inherit).length > 0 ? inherit : undefined;
      this.learned = new LearnedCatalogue(handed ?? (Object.hasOwn(stored, name) ? stored[name] : listsOfOthers(stored, asked)), asked);
    } else this.learned = new LearnedCatalogue();
    this.accounts = new GoogleAccountPool({ home, log, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
    // Quota: each Cloud Code Assist host counts its own, so the limits row reads every host a
    // selected model lives on (resolved lazily from the cached model catalogue below).
    this.usage = new GoogleUsage(this.accounts, {
      baseUrl: antigravityBaseUrl(cfg.url),
      hosts: () => this.quotaHosts(),
      learned: this.learned,
      warn: (message) => log.warn(message),
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    });
  }

  /**
   * The hosts whose quota the limits row must read: one per host that offers a model this provider
   * routes (the configured model list, or the discovered catalogue when it lists none). A pinned
   * `url` is the only host, because generation never leaves it.
   */
  private quotaHosts(): string[] {
    if (this.cfg.url) return [antigravityBaseUrl(this.cfg.url)];
    const models = this.cfg.models ?? [];
    // No configured model list means the provider routes whatever the client asks for; both hosts
    // are then in use in principle, so both quotas are read. Without a catalogue we cannot tell
    // that either is: the default one only, rather than showing an unused host's numbers.
    // With no catalogue this run, a model can be sent to a host the stored lists name, and a model
    // the tables route (an ordinary `gemini-` id) goes to the default host, so both are read.
    if (models.length === 0) {
      if (this.modelsCache) return [...GOOGLE_OAUTH.hosts];
      const base = antigravityBaseUrl(this.cfg.url);
      return [base, ...this.learned.knownHosts().filter((host) => host !== base)];
    }
    // With no catalogue this run, `hostFor` still names the host a learned model's stored lists send
    // it to (and the default for the rest), so the numbers shown are the ones its turns spend.
    const used: string[] = [];
    for (const entry of models) {
      // The host the model is actually sent to, not every host that lists it: a shared model goes
      // to the preferred (daily) host, so only that host's quota is spent by this provider. The
      // default effort stands in for the configured model because the config carries no per-turn
      // effort; its tier's host is the representative one.
      const host = this.hostFor(entry.id, this.cfg.defaultEffort);
      if (!used.includes(host)) used.push(host);
    }
    return used.length ? used : [GOOGLE_OAUTH.dailyApi];
  }

  describeAuth(): string {
    const all = this.accounts.summaries();
    const usable = this.accounts.peekCredentials().filter((c) => this.pool.hasUsable(this.name, [c])).length;
    return `accounts=${all.length} usable=${usable}`;
  }

  /**
   * Whether any account could answer now, for the proxy's choice between this provider and a fallback.
   * With a model, that model's quota group must have room on the account, on the host it goes to.
   */
  hasUsable(model?: string, effort?: string): boolean {
    return this.pool.hasUsable(this.name, this.accounts.peekCredentials(), model ? this.quotaScopeOf(model, effort) : undefined);
  }

  /**
   * The pool scope a turn for `model` rests in: its quota group on the host it would be sent to
   * (`antigravityScopeKey`). A `model@effort` id takes its effort from the suffix. Undefined for a
   * model outside the two groups.
   */
  quotaScopeOf(model: string, effort?: string): string | undefined {
    const at = model.lastIndexOf("@");
    const base = at > 0 ? model.slice(0, at) : model;
    const group = antigravityQuotaScope(base, this.learned);
    if (!group) return undefined;
    return antigravityScopeKey(group, this.hostFor(base, (at > 0 ? model.slice(at + 1) : effort) ?? this.cfg.defaultEffort));
  }

  signedIn(): boolean {
    return this.accounts.signedIn();
  }

  /** Every account with its rotation state. Metadata only — no token leaves. */
  accountStatus(): GoogleAccountStatus[] {
    const credentials = this.accounts.peekCredentials();
    const reports = new Map(this.pool.report(this.name, credentials).map((r) => [r.id, r]));
    return this.accounts.summaries().map((summary) => {
      const credential = credentials.find((c) => c.ownerId === summary.id);
      const report = credential ? reports.get(credential.id) : undefined;
      const verifyUrl = this.verifyUrls.get(summary.id);
      const state: GoogleAccountStatus["state"] = summary.paused ? "paused" : !credential ? "needs-login" : verifyUrl ? "needs-verification" : report?.state ?? "ready";
      const quotaCooldowns = credential ? this.pool.scopeCooldowns(this.name, credential.id) : {};
      return {
        ...summary,
        state,
        ...(state === "needs-verification" && verifyUrl ? { verifyUrl } : {}),
        ...(report?.cooldownSeconds ? { cooldownSeconds: report.cooldownSeconds } : {}),
        ...(Object.keys(quotaCooldowns).length ? { quotaCooldowns } : {}),
        active: summary.id === this.activeOwner,
        inUse: report?.inUse === true,
      };
    });
  }

  /**
   * Each account's quota groups by owner id, for the status bar's limits row. Never a token; a
   * failed lookup keeps that account's last good groups.
   */
  usageSnapshot(): Promise<Record<string, QuotaGroup[]>> {
    // Knowing which hosts hold the selected models needs the catalogue; a cold cache would read
    // daily only and show the wrong host's numbers. The listing is cached for an hour.
    return this.ensureHostMap().then(() => this.usage.snapshot());
  }

  /**
   * Ask Google again whether an account still needs its verification page (dashboard action). The
   * mark otherwise clears only when the account next answers a turn, so a person who had just
   * finished the page kept seeing "verification needed" until they sent something (2026-10-02).
   * One small turn on the provider's first model; only the status is read.
   */
  async recheckVerification(ownerId: string): Promise<"verified" | "still-required" | "unknown"> {
    const credential = (await this.accounts.credentials()).find((c) => c.ownerId === ownerId);
    if (!credential || !this.verifyUrls.has(ownerId)) return "unknown";
    const model = this.cfg.models?.[0]?.id ?? staticAntigravityModels()[0]!.id;
    const transport = createTransport("antigravity", { ...(this.cfg.url ? { url: this.cfg.url } : {}), learned: this.learned });
    const built = transport.build(
      { contents: [{ role: "user", parts: [{ text: "ping" }] }], generationConfig: { maxOutputTokens: 16 } },
      { model, stream: false, antigravity: { accessToken: credential.accessToken, projectId: credential.projectId, conversationKey: `recheck:${ownerId}` }, antigravityBaseUrl: this.hostFor(model, undefined) },
    );
    try {
      const upstream = await fetch(built.url, { method: "POST", headers: built.headers, body: built.body, signal: AbortSignal.timeout(30_000) });
      const text = await upstream.text().catch(() => "");
      if (upstream.ok) {
        this.verifyUrls.delete(ownerId);
        return "verified";
      }
      const verifyUrl = upstream.status === 403 ? googleValidationUrl(text) : undefined;
      if (verifyUrl) {
        this.verifyUrls.set(ownerId, verifyUrl);
        return "still-required";
      }
      // Any other answer is not about verification; the next real turn sorts it out.
      this.log.info(`google ${this.name}: verification recheck of ${ownerId.slice(0, 8)} answered ${upstream.status}`);
      return "unknown";
    } catch {
      return "unknown";
    }
  }

  /** Put a cooling account back into rotation now (dashboard action). */
  clearCooldown(ownerId: string): void {
    this.pool.clear(this.name, ownerId);
  }

  /**
   * The models a signed-in Antigravity account can reach, from CCA's own `:fetchAvailableModels`,
   * falling back to the static list. Null when nothing is signed in. Never throws.
   */
  fetchModels(): Promise<ProviderModel[] | null> {
    if (this.modelsCache && this.cacheFresh()) return Promise.resolve(this.modelsCache.models);
    if (this.modelsInFlight) return this.modelsInFlight;
    this.modelsInFlight = this.fetchModelsOnce().then((models) => models ?? this.modelsCache?.models ?? null).finally(() => {
      this.modelsInFlight = null;
    });
    return this.modelsInFlight;
  }

  /** A whole read stands for the hour; one that missed a host or a CLI ask, for less. */
  private cacheFresh(): boolean {
    const cache = this.modelsCache;
    return !!cache && Date.now() - cache.at < cache.ttlMs;
  }

  /** What this provider's catalogue listed outside the tables, for the adapter that replaces this one. */
  learnedLists(): unknown {
    return this.learned.snapshot();
  }

  /** The list of a catalogue that cannot be read: the tables' models, and the ones learned earlier. */
  private fallbackModels(): ProviderModel[] {
    const rows = staticAntigravityModels();
    return [...rows, ...this.learned.rows().filter((row) => !rows.some((r) => r.id === row.id))];
  }

  private async fetchModelsOnce(): Promise<ProviderModel[] | null> {
    const credential = await this.anyCredential();
    // No account is not a failed listing: a sign-in must take effect at once, not an hour later.
    if (credential instanceof Error) return null;
    // Both Cloud Code Assist hosts are asked; one host failing must not hide the other's models.
    const hosts = this.cfg.url ? [antigravityBaseUrl(this.cfg.url)] : GOOGLE_OAUTH.hosts;
    const cliReasons = new Map<string, string>();
    const before = this.learned.rows();
    let catalogue: MergedCatalogue | null = null;
    try {
      catalogue = await fetchAvailableModels(credential.accessToken, credential.projectId, {
        hosts,
        learned: this.learned,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        cliFailed: (host, reason) => cliReasons.set(host, reason),
      });
    } catch (error) {
      // An answer is untrusted input. Whatever it does to the parse, it is an unreadable catalogue
      // and never a failed turn (`fetchModels` does not throw, and a turn awaits it).
      this.log.warn(`google ${this.name}: the model catalogue could not be processed (${(error as Error).name}); treated as unreadable`);
    }
    if (!catalogue) {
      this.log.warn(`google ${this.name}: fetchAvailableModels returned nothing; falling back to the static list and the models learned earlier`);
      // A cold host is not asked again on every turn while it is unreadable.
      this.modelsFailedAt = Date.now();
      return this.fallbackModels();
    }
    this.saveLearned(catalogue.learnedChanged, before);
    // An ask that did not answer says nothing: a host keeps what it last showed whole.
    const whole = (c: ParsedHostCatalogue | undefined): boolean => c?.clients?.cli !== undefined;
    const kept = new Map<string, ParsedHostCatalogue>();
    const missed: string[] = [];
    const problems: string[] = [];
    for (const host of hosts) {
      const now = catalogue.byHost.get(host);
      const was = this.hostCatalogues.get(host);
      const use = now && (whole(now) || !whole(was)) ? now : (was ?? now);
      if (use) kept.set(host, use);
      if (!now) {
        missed.push(host);
        problems.push(`fetchAvailableModels on ${new URL(host).host} failed; ${was ? "what it listed last time is kept" : "its models are hidden"}`);
      } else if (!whole(now)) {
        missed.push(`${host} cli`);
        // The IDE list still answers, so without this line the models of the CLI family just go missing.
        problems.push(`CLI model list on ${host} failed (${cliReasons.get(host) ?? "no answer"}); ${whole(was) ? "what it listed last time is kept" : "models served only to the CLI client, such as Gemini 4 Argon and Hydrogen, are left out of the list"}`);
      }
    }
    this.hostCatalogues = kept;
    const merged = mergeHostCatalogues(kept);
    // The same asks failing again are not news, and are asked again less and less often.
    const shape = missed.join(", ");
    if (shape !== this.partialShape) for (const problem of problems) this.log.warn(`google ${this.name}: ${problem}`);
    this.partialStreak = shape ? (shape === this.partialShape ? this.partialStreak + 1 : 1) : 0;
    this.partialShape = shape;
    const ttlMs = shape ? Math.min(PARTIAL_MODELS_CACHE_MS * 2 ** (this.partialStreak - 1), MODELS_CACHE_MS) : MODELS_CACHE_MS;
    this.modelsCache = { at: Date.now(), models: merged.models, hosts: merged.hosts, ttlMs };
    return merged.models;
  }

  /**
   * After a read was taken into `learned`: say which models outside the tables are new, and keep the
   * lists in `home` under this provider's name for a start that finds the catalogue unreadable. The
   * file is compared with the lists at every read, not a flag: another adapter of this name (a config
   * reload whose old adapter finished its read late) may have written older lists over these.
   */
  private saveLearned(changed: boolean, before: readonly ProviderModel[]): void {
    if (changed) {
      const fresh = this.learned.rows().filter((row) => !before.some((b) => b.id === row.id && b.effortLevels?.join() === row.effortLevels?.join()));
      if (fresh.length) this.log.info(`google ${this.name}: learned from the catalogue: ${fresh.map((m) => `${m.id}${m.effortLevels ? ` (${m.effortLevels.join("/")})` : ""}${this.learned.cliOnly(m.id) ? " [CLI client only]" : ""}`).join(", ")}`);
      this.learnedSaveFailedAt = Number.NEGATIVE_INFINITY;
    }
    // A save that cannot replace the file holds the event loop while the rename is retried
    // (locked-file.ts, two seconds on Windows), so after a failure it waits for a change or the hour.
    if (Date.now() - this.learnedSaveFailedAt < MODELS_CACHE_MS) return;
    const stored = readLearnedFile(this.home);
    if (stored.newer) return;
    const mine = this.learned.snapshot();
    const theirs = Object.hasOwn(stored.providers, this.name) ? stored.providers[this.name] : undefined;
    if (theirs === undefined ? Object.keys(mine).length === 0 : JSON.stringify(theirs) === JSON.stringify(mine)) return;
    try {
      // The file was read just now, so another provider's lists of this home are written back as they are.
      writeJsonAtomic(path.join(this.home, LEARNED_MODELS_FILE), { version: LEARNED_MODELS_VERSION, providers: { ...stored.providers, [this.name]: mine } });
    } catch (error) {
      this.learnedSaveFailedAt = Date.now();
      this.log.warn(`google ${this.name}: could not save the learned models (${(error as NodeJS.ErrnoException).code ?? (error as Error).name}); trying again when they change, or in an hour`);
    }
  }

  /**
   * Make sure the host map is loaded before a turn. Nothing cached: the catalogue is
   * read, unless a read just failed (the default host is used meanwhile, and it is not retried on
   * every turn). A cached read past its time (an hour; less when it missed a host or a CLI ask)
   * is asked again without holding the turn, and what such a re-read misses keeps what was cached. A provider that pins `url` needs no host map and its
   * turns ask nothing, as before: it learns when its model list is read (`fetchModels`: the
   * provider form, the picker), and from its stored lists at start.
   */
  private async ensureHostMap(): Promise<void> {
    if (this.cfg.url || !this.accounts.signedIn()) return;
    if (!this.modelsCache) {
      if (Date.now() - this.modelsFailedAt < MODELS_CACHE_MS) return;
      await this.fetchModels();
      return;
    }
    if (!this.cacheFresh() && Date.now() - this.modelsFailedAt >= PARTIAL_MODELS_CACHE_MS) void this.fetchModels().catch(() => undefined);
  }

  /**
   * The host a turn for `model` must go to, preferring daily when both would do.
   *
   * A wire id outside the tables is placed by the provider's lists (`LearnedCatalogue.hostOf`), the
   * same lists that choose its User-Agent: a host whose IDE answer lists it, else, for an id served
   * to the CLI family alone, one whose CLI answer does. The host map cannot stand in for them. It
   * is built per host, and after a read in which one host did not answer it still carries that
   * host's earlier catalogue, so it could name a host that lists the id for the CLI family while
   * the other host's new IDE listing has already moved the id to the IDE User-Agent (a 400). The
   * lists also hold across a restart, so a first read that misses the preferred host does not move
   * the model, its quota scope and its prompt cache to the other one.
   *
   * A table id is not in those lists and takes the host map's host for its wire id; then the host
   * that offers the base id; then the provider's default, exactly as before the second host
   * existed.
   */
  private hostFor(model: string, effort: string | undefined, learned: LearnedCatalogue = this.learned): string {
    const fallback = antigravityBaseUrl(this.cfg.url);
    if (this.cfg.url) return fallback;
    const wire = resolveAntigravityWireModel(model, effort, learned).wire;
    const hosts = this.modelsCache?.hosts;
    return learned.hostOf(wire) ?? hosts?.get(wire)?.[0] ?? hosts?.get(model)?.[0] ?? fallback;
  }

  /** For side calls (models, project refresh) with no conversation: a usable account, else any. */
  private async anyCredential(): Promise<GoogleCredential | Error> {
    const all = await this.accounts.credentials();
    if (all.length === 0) return new Error("no Google account: run `clauderipple google-login`");
    return (this.pool.pick(this.name, all) as GoogleCredential | null) ?? all[0]!;
  }

  /** Handle a fully-read Messages request. Model/effort have already been resolved by routing. */
  async handle(req: http.IncomingMessage, res: http.ServerResponse, path: string, json: AnthropicRequest, model: string, effort: string | undefined, credential?: GoogleCredentialHandoff, options?: { kind?: RequestKind; accountPin?: string; conversation?: string }): Promise<GoogleOutcome> {
    if (path.startsWith("/v1/messages/count_tokens")) {
      const body = JSON.stringify({ input_tokens: estimateTokens(json) });
      res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) }).end(body);
      return { status: 200, bytes: Buffer.byteLength(body), note: "estimated" };
    }

    // Dropping a tool the model was meant to have is worth a line: the alternative to this drop is an
    // empty answer with nothing logged anywhere.
    const serverTools = serverToolNames(json.tools);
    if (serverTools.size > 0) this.log.warn(`google ${this.name}: dropped server tools for ${model}: ${[...serverTools].join(", ")} (Anthropic runs these; this provider cannot)`);

    const effortLevels = this.cfg.models?.find((entry) => entry.id === model)?.effortLevels;
    const caps = effortLevels ? { effortLevels } : {};
    // A request that names no effort gets the provider's configured one, as the ChatGPT one does.
    const useEffort = effort ?? this.cfg.defaultEffort;
    // A model that only one CCA host offers must be sent there. The catalogue is the only source of
    // that routing, so a cold cache (first turn after a restart) is filled before the turn is built.
    // It is a no-op within the hour after that, and a failure silently keeps the default host.
    if (this.cfg.auth === "antigravity") await this.ensureHostMap();
    // One view of the learned lists for the whole turn: its wire id, host, User-Agent and quota
    // scope, and the reading of Google's refusal, must agree even if a catalogue read lands meanwhile.
    const learned = this.learned.view();
    const host = this.cfg.auth === "antigravity" ? this.hostFor(model, useEffort, learned) : undefined;
    // Thought signatures are per host: CCA runs its state separately on each, and replaying one
    // host's signature to the other is refused (see thoughtSignatures.ts). The API-key path keeps
    // the unscoped store.
    const signatures: ThoughtSignatureSink = host ? this.thoughtSignatures.scope(host) : this.thoughtSignatures;
    const upstreamRequest: GeminiRequest = toGeminiRequest(json, {
      model,
      ...(useEffort ? { effort: useEffort } : {}),
      caps,
      ...promptAdditions(options?.kind ?? "turn", this.cfg),
      thoughtSignatures: signatures,
      // The CCA path never adds the sentinel: the signature goes back on the exact functionCall the
      // model signed (or nothing at all), rather than a fabricated validator bypass.
      signatureSentinel: this.cfg.auth === "api-key",
    });

    const wantStream = json.stream === true;
    // The same input floor behavior as the other translated adapters: the CLI snapshots message_start
    // before usage arrives, so announce an estimate and correct it in message_delta.
    const key = conversationKey(json);
    const startInput = this.startInputs.start(key, estimateTokens(json));

    if (this.cfg.auth === "antigravity-acp") {
      const { handleAcp } = await import("./acp.ts");
      const label = `ACP ${this.name} ${model}:`;
      return handleAcp(this.acpSessions, options?.conversation, res, json, upstreamRequest, model, useEffort, {
        info: message => this.log.info(`${label} ${message}`),
        warn: message => this.log.warn(`${label} ${message}`),
      });
    }
    const transport = createTransport(this.cfg.auth, {
      ...(this.cfg.apiKey ? { apiKey: this.cfg.apiKey } : {}),
      ...(this.cfg.url ? { url: this.cfg.url } : {}),
      ...(this.cfg.sessionHeader ? { sessionHeader: this.cfg.sessionHeader } : {}),
      ...(this.cfg.headers ? { headers: this.cfg.headers } : {}),
      ...(this.cfg.auth === "antigravity" ? { learned } : {}),
    });

    if (this.cfg.auth === "antigravity") {
      return this.handleAntigravity(res, json, upstreamRequest, transport, model, useEffort, wantStream, key, startInput, host!, signatures, learned, options?.accountPin);
    }

    // The key this attempt goes out on: the pool's own when the proxy chose one, else the provider's
    // (`apiKey`, or the environment). A single-key provider declares no key on its credential, so this
    // is exactly the key it always sent.
    let credentialHeaders = credential?.headers;
    const pooled = !!this.cfg.credentials?.length || Object.keys(credentialHeaders ?? {}).length > 0;
    const providerApiKey = resolveApiKey(this.cfg.apiKey);
    const firstKey = credentialParts(credentialHeaders).apiKey ?? providerApiKey;
    if (!firstKey) {
      const out = anthropicError(401, "authentication_error", "Google provider: no API key; set apiKey or GEMINI_API_KEY");
      res.writeHead(out.status, { "content-type": "application/json", "content-length": String(Buffer.byteLength(out.body)) }).end(out.body);
      return { status: out.status, bytes: Buffer.byteLength(out.body), note: "no api key", upstreamCalled: false, refusal: "no-account" };
    }

    // One attempt's wire, rebuilt per credential because moving to another key moves the key header
    // with it. Never throws for a missing key: `firstKey` above proves `apiKey` answers if this
    // credential states none.
    const attempt = (headers: Record<string, string> | undefined): { built: { url: string; headers: Record<string, string>; body: string }; secrets: string[] } => {
      const parts = credentialParts(headers);
      const apiKey = parts.apiKey ?? providerApiKey;
      const wire = createTransport("api-key", {
        pooled,
        ...(apiKey ? { apiKey } : {}),
        ...(this.cfg.url ? { url: this.cfg.url } : {}),
        ...(this.cfg.sessionHeader ? { sessionHeader: this.cfg.sessionHeader } : {}),
        // Only explicit pool credentials replace base authentication. The implicit single-key
        // path keeps the provider's headers byte-for-byte, including its auth conventions.
        headers: pooled
          ? Object.fromEntries([
              ...Object.entries(this.cfg.headers ?? {}).filter(([name]) => !/^(authorization|x-api-key|x-goog-api-key)$/i.test(name)),
              ...Object.entries(parts.headers),
            ].map(([name, value]) => [name.toLowerCase(), value]))
          : this.cfg.headers ?? {},
      });
      const built = wire.build(upstreamRequest, { model, stream: wantStream, conversationKey: key });
      return { built, secrets: [...(apiKey ? [apiKey] : []), ...credentialHeaderValues(Object.entries(built.headers))] };
    };

    // Every credential sent on any attempt: after a retry the vendor's error may still echo the
    // first one.
    const upstreamSecrets = [
      ...(providerApiKey ? [providerApiKey] : []),
      ...credentialHeaderValues(Object.entries(this.cfg.headers ?? {})),
      ...Object.entries(this.cfg.headers ?? {}).filter(([name]) => /^x-goog-api-key$/i.test(name)).map(([, value]) => value),
    ];
    // Header-parser exceptions may quote escaped bytes or fold whitespace before echoing a key.
    // Supply those spellings to the shared redactor rather than maintaining another redactor here.
    const redact = (text: string): string => redactGoogleError(text, upstreamSecrets);
    const controller = new AbortController();
    const onClose = (): void => controller.abort();
    res.on("close", onClose);

    let upstream: Response;
    try {
      for (;;) {
        const { built, secrets } = attempt(credentialHeaders);
        for (const secret of secrets) if (!upstreamSecrets.includes(secret)) upstreamSecrets.push(secret);
        upstream = await fetchWithRetry(built.url, {
          method: "POST",
          headers: built.headers,
          body: built.body,
          signal: controller.signal,
        }, { log: (line) => this.log.info(`google ${this.name}: ${redact(line)}`) });
        // Nothing has been written to the client, so a refusal another key could answer is asked
        // again here rather than handed to the user as a 429 they would have to retry by hand. The
        // proxy decides which key is next and charges the refusal to the one that answered (§4
        // Credential pools); an answer that is the request's own fault is never retried.
        if (upstream.ok || !upstream.body || res.headersSent || controller.signal.aborted || !credential?.next) break;
        const text = await upstream.clone().text().catch(() => "");
        const next = credential.next(upstream.status, retryAfterMs(Object.fromEntries(upstream.headers)) ?? googleRetryDelayMs(text), text);
        if (!next) break;
        await upstream.body.cancel().catch(() => { /* already closed */ });
        credentialHeaders = next;
      }
    } catch (error) {
      res.off("close", onClose);
      if (controller.signal.aborted) return { status: 0, bytes: 0, note: "client closed" };
      (error as Error).message = redact((error as Error).message);
      const out = anthropicError(502, "api_error", `Google provider unreachable: ${(error as Error).message}`);
      if (!res.headersSent) res.writeHead(out.status, { "content-type": "application/json" }).end(out.body);
      throw error;
    }

    if (!upstream.ok || !upstream.body) {
      const text = await upstream.text().catch(() => "");
      const safeText = redact(text);
      const out = mapHttpError(upstream.status, safeText);
      this.log.warn(`google ${this.name}: upstream ${upstream.status} for ${model}: ${safeText.slice(0, 400)}`);
      res.off("close", onClose);
      // A spending cap or a used-up quota: the client is told not to retry, in the same answer.
      const exhaustion = providerExhaustion(upstream.status, text, retryAfterMs(Object.fromEntries(upstream.headers)) ?? googleRetryDelayMs(text));
      res.writeHead(out.status, { "content-type": "application/json", "content-length": String(Buffer.byteLength(out.body)), ...(exhaustion ? exhaustionHeaders(exhaustion) : {}) }).end(out.body);
      return { upstreamStatus: upstream.status, retryAfterMs: retryAfterMs(Object.fromEntries(upstream.headers)) ?? googleRetryDelayMs(text), errorBody: text,
        status: out.status, bytes: Buffer.byteLength(out.body), note: `upstream ${upstream.status}`, exhaustion, modelUnavailable: modelDeprecation(upstream.status, text) };
    }

    return this.streamBack(res, upstream, transport, json, model, wantStream, key, startInput, controller, onClose, this.thoughtSignatures, redact);
  }

  /**
   * One Antigravity turn: pick the conversation's account, send, and — before any byte reaches the
   * client — let a refusal the account caused move the turn to the next account. The account choice
   * and its failure handling mirror the ChatGPT pool (accounts.ts), because the cache cost of moving
   * a conversation off its account is the same (§4).
   */
  private async handleAntigravity(res: http.ServerResponse, json: AnthropicRequest, upstreamRequest: GeminiRequest, transport: GoogleTransport, model: string, effort: string | undefined, wantStream: boolean, key: string, startInput: number, host: string, signatures: ThoughtSignatureSink, learned: LearnedCatalogue, accountPin?: string): Promise<GoogleOutcome> {
    const controller = new AbortController();
    const onClose = (): void => controller.abort();
    res.on("close", onClose);

    const upstreamSecrets = new Set<string>();
    const redact = (text: string): string => redactGoogleError(text, [...upstreamSecrets]);
    const sent = await this.sendToAnAccount({
      conversation: key,
      ...(accountPin ? { accountPin } : {}),
      redact,
      signal: controller.signal,
      system: upstreamRequest.systemInstruction,
      model,
      host,
      learned,
      build: (credential) => {
        const built = transport.build(upstreamRequest, {
          model,
          stream: wantStream,
          ...(effort ? { effort } : {}),
          antigravity: { accessToken: credential.accessToken, projectId: credential.projectId, conversationKey: key },
          antigravityBaseUrl: host,
        });
        const secrets = [credential.accessToken, ...credentialHeaderValues(Object.entries(built.headers))];
        for (const secret of secrets) upstreamSecrets.add(secret);
        return { built };
      },
    });

    if (sent.kind !== "ok") {
      res.off("close", onClose);
      if (sent.kind === "aborted") return { status: 0, bytes: 0, note: "client closed" };
      if (sent.kind === "prompt-refused") {
        const err = anthropicError(400, "invalid_request_error", ANTIGRAVITY_PROMPT_REFUSAL_MESSAGE);
        return { kind: "prompt-incompatible", status: 400, bytes: 0, errorBody: err.body, account: sent.account,
          note: "upstream 429: suspected Antigravity SDK prompt refusal with remaining quota", refusal: "prompt-incompatible" };
      }
      if (sent.kind === "no-capacity") {
        // Overloaded, so Claude Code asks again on its own when no fallback takes the turn.
        const err = anthropicError(529, "overloaded_error", `Google provider: ${vendorMessage(sent.text)} — Google is out of capacity for this model (MODEL_CAPACITY_EXHAUSTED), asked ${sent.asks} times. This is Google's server capacity, not your account or its quota; try again shortly, or give the route a fallback.`);
        return { kind: "model-capacity", status: 529, bytes: 0, errorBody: err.body, account: sent.account,
          note: `upstream 503 MODEL_CAPACITY_EXHAUSTED after ${sent.asks} asks; account not rested` };
      }
      if (sent.kind === "unreachable") {
        const err = anthropicError(502, "api_error", `Google provider unreachable: ${sent.error.message}`);
        if (!res.headersSent) res.writeHead(err.status, { "content-type": "application/json" }).end(err.body);
        throw sent.error; // let the proxy feed health with the connect error
      }
      let err: { status: number; body: string };
      let retryAfterSeconds: number | undefined;
      let note: string;
      if (sent.kind === "no-account") {
        err = anthropicError(401, "authentication_error", "no Google account: run `clauderipple google-login`");
        note = "no credentials";
      } else if (sent.kind === "all-resting") {
        const when = sent.backMs ? ` The first is usable again at ${new Date(Date.now() + sent.backMs).toLocaleTimeString()}.` : "";
        const names = sent.group ? groupNames(sent.group) : undefined;
        err = anthropicError(429, "rate_limit_error", names
          ? `Google Antigravity: the ${names.spent} quota is spent on every signed-in account; ${names.other} models still answer.${when}`
          : `Google Antigravity: every signed-in account is at its limit.${when}`);
        if (sent.backMs) retryAfterSeconds = Math.ceil(sent.backMs / 1000);
        note = "all accounts resting";
      } else if (sent.verify) {
        // Said plainly, with the page: the vendor's own line ("Verify your account to continue.")
        // names neither the account nor where to go, and the URL sat past the cut of its body.
        err = anthropicError(403, "permission_error", `Google wants the account ${sent.verify.account} verified before Antigravity will answer for it. Open this page in a browser signed in to that account, finish Google's check, then try again: ${sent.verify.url}`);
        note = "upstream 403 verification required";
      } else {
        // A bare 403 here is a permission/region/policy problem, not a bad token (mapHttpError reads it).
        err = mapHttpError(sent.status, sent.text);
        retryAfterSeconds = sent.retryAfterSeconds;
        note = `upstream ${sent.status}`;
      }
      // A spent quota group is not the provider's exhaustion: the pool rests that group on the account
      // and the mod reads it from there (admin.ts), so the provider's other models stay in the ladder.
      const exhaustion = sent.kind === "refused" && !sent.group
        ? providerExhaustion(sent.status, sent.text, sent.retryAfterSeconds === undefined ? undefined : sent.retryAfterSeconds * 1000)
        : undefined;
      res.writeHead(err.status, { "content-type": "application/json", ...(retryAfterSeconds ? { "retry-after": String(retryAfterSeconds) } : {}), ...(exhaustion ? exhaustionHeaders(exhaustion) : {}) }).end(err.body);
      return { status: err.status, bytes: Buffer.byteLength(err.body), note,
        ...(sent.kind === "no-account" ? { upstreamCalled: false as const, refusal: "no-account" as const } : {}),
        ...(exhaustion ? { exhaustion } : {}),
        ...(sent.kind === "refused" ? { account: sent.account, modelUnavailable: modelDeprecation(sent.status, sent.text) } : {}),
      };
    }

    const outcome = await this.streamBack(res, sent.upstream, transport, json, model, wantStream, key, startInput, controller, onClose, signatures, redact);
    return { ...outcome, account: sent.credential.ownerId };
  }

  /** Stream (or buffer) an already-ok upstream response back to the client as Anthropic SSE. */
  private async streamBack(res: http.ServerResponse, upstream: Response, transport: GoogleTransport, json: AnthropicRequest, model: string, wantStream: boolean, key: string, startInput: number, controller: AbortController, onClose: () => void, signatures: ThoughtSignatureSink, redact: (text: string) => string): Promise<GoogleOutcome> {
    const mapper = new GoogleStreamMapper(model, startInput, toolNameRestoreMap(json), (info) => {
      if (info.signature) signatures.set(info.id, info.signature);
    });
    mapper.redactError = redact;
    const parser = new SseParser();
    const reader = upstream.body!.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let ping: NodeJS.Timeout | undefined;

    if (wantStream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      for (const event of mapper.start()) bytes += write(res, formatSse(event));
      ping = setInterval(() => {
        if (mayPing(res)) bytes += write(res, formatSse({ event: "ping", data: { type: "ping" } }));
      }, PING_MS);
    }

    try {
      if (wantStream) {
        for (;;) {
          // A client that is not reading holds the upstream where it is (the native relay's contract).
          await drained(res);
          const { done, value } = await reader.read();
          if (done) break;
          for (const raw of parser.feed(decoder.decode(value, { stream: true }))) {
            const output = mapper.feed(transport.unwrap(raw) as never);
            this.startInputs.note(key, mapper.usage);
            for (const anthropic of output) bytes += write(res, formatSse(anthropic));
            if (mapper.isFinished) break;
          }
          // A transport marker ends the read, but cannot substitute for Gemini's finishReason.
          if (mapper.isFinished || parser.sawDone) break;
        }
      } else {
        // A non-streaming `generateContent` is one JSON object, so the body is gathered whole before
        // it is parsed — a `DecoderStream` of a JSON document is not a stream of documents.
        let whole = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          whole += decoder.decode(value, { stream: true });
        }
        whole += decoder.decode();
        for (const raw of parseWholeBody(whole, transport)) {
          mapper.feed(raw as never);
          this.startInputs.note(key, mapper.usage);
        }
      }
      if (!mapper.isFinished && !controller.signal.aborted) {
        // Only a vendor that said it was done is finished. A body that ends without a `finishReason`
        // is reported as overloaded so the client asks again, instead of taking a half answer as the
        // model's final one. Non-streaming writes no SSE here; the failure becomes the HTTP status below.
        const tail = mapper.completed
          ? mapper.finish()
          : mapper.fail(`${model}: upstream ended before the response completed`, "UNAVAILABLE");
        if (wantStream) for (const event of tail) bytes += write(res, formatSse(event));
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        const tail = mapper.fail(`stream interrupted: ${(error as Error).message}`, "UNAVAILABLE");
        if (wantStream) for (const event of tail) bytes += write(res, formatSse(event));
      }
    } finally {
      if (ping) clearInterval(ping);
      res.off("close", onClose);
      try { await reader.cancel(); } catch { /* already closed */ }
    }

    if (controller.signal.aborted && !mapper.isFinished) {
      const u = mapper.usage;
      return { status: 0, bytes, note: "client closed", usage: { input: u.input_tokens, cached: u.cache_read_input_tokens, output: u.output_tokens },
        ...(wantStream ? { messageId: mapper.messageId } : {}) };
    }
    const failure = mapper.failure;
    const failedStatus = failureStatus(failure);
    const exhaustion = failure ? providerExhaustion(429, failure.message, retryAfterMs(Object.fromEntries(upstream.headers))) : undefined;
    if (!wantStream) {
      const body = failure ? anthropicError(failedStatus, failure.type, failure.message).body : JSON.stringify(mapper.message());
      bytes = Buffer.byteLength(body);
      res.writeHead(failure ? failedStatus : 200, { "content-type": "application/json", "content-length": String(bytes), ...(exhaustion && failedStatus === 429 ? exhaustionHeaders(exhaustion) : {}) }).end(body);
    } else if (!res.writableEnded) {
      res.end();
    }
    const usage = mapper.usage;
    return {
      status: failure ? failedStatus : 200,
      exhaustion,
      bytes,
      note: failure
        ? `${wantStream ? "mid-stream " : ""}${failure.type}: ${failure.message} (in=${usage.input_tokens} cached=${usage.cache_read_input_tokens} out=${usage.output_tokens})`
        : `in=${usage.input_tokens} cached=${usage.cache_read_input_tokens} out=${usage.output_tokens} stop=${mapper.stopReason}`,
      usage: { input: usage.input_tokens, cached: usage.cache_read_input_tokens, output: usage.output_tokens },
      stopReason: mapper.stopReason,
      ...(wantStream || !failure ? { messageId: mapper.messageId } : {}),
    };
  }

  /**
   * Send one Antigravity turn, moving to the next account while nothing has reached the client:
   *
   * - 401, or a 403 that reads as a credential refusal: one refresh of that account and a replay;
   *   refused again with a 401, the account is marked for sign-in.
   * - 429 and 402: the account rests until its stated reset (or a default), and the next takes over.
   *   A 429 that proves one quota group spent (`isGroupQuotaExhausted`) rests only that group of the
   *   account: Google counts Gemini and Claude/GPT models separately, and a spent Claude group used to
   *   refuse Gemini turns with "all accounts resting" for hours while Gemini's quota sat unused.
   * - A 503 `MODEL_CAPACITY_EXHAUSTED`: no rest and no other account — the model is out of capacity
   *   on Google's side, not this account. The same account is asked again after `capacityRetry`'s
   *   waits, then the turn ends unwritten so the proxy can try a route fallback (§5, 2026-10-20).
   * - Any other 403, 5xx, or no connection: a short rest, and the next account.
   * - Anything else is the request's fault; another account would refuse it the same way.
   *
   * Each account is tried at most once per turn (a refreshed token is the same account).
   */
  private async sendToAnAccount(spec: {
    conversation: string | undefined;
    /** The stored account a pinned worker runs on; absent for ordinary turns. */
    accountPin?: string;
    redact: (text: string) => string;
    signal: AbortSignal;
    system: GeminiRequest["systemInstruction"];
    model: string;
    /** The CCA host this turn goes to; quota evidence is read from the same host. */
    host: string;
    /** The turn's view of the learned lists (`LearnedCatalogue.view`). */
    learned: LearnedCatalogue;
    build: (credential: GoogleCredential) => { built: { url: string; headers: Record<string, string>; body: string } };
  }): Promise<SendResult> {
    const tried = new Set<string>();
    const replayed = new Set<string>();
    const refreshed = new Set<string>();
    let last: Extract<SendResult, { kind: "refused" }> | null = null;
    let lastThrown: Error | null = null;
    let capacityAsks = 0;
    // The model's quota group on the host this turn goes to: each host counts its own quota.
    // A base id and each wire id it resolves to share one group (`antigravityQuotaScope`), so the
    // turn's model names the group whichever tier this turn runs on.
    const group = antigravityQuotaScope(spec.model, spec.learned);
    const scope = group ? antigravityScopeKey(group, spec.host) : undefined;
    for (;;) {
      const credential = await this.pickAccount(spec.conversation, tried, scope, spec.accountPin);
      if (credential === "none") return { kind: "no-account" };
      if (credential === null) {
        if (last) return last;
        if (lastThrown) return { kind: "unreachable", error: lastThrown };
        const backMs = this.soonestBackMs(scope);
        const resting = group && this.pool.hasUsable(this.name, this.accounts.peekCredentials()) ? group : undefined;
        return { kind: "all-resting", ...(backMs ? { backMs } : {}), ...(resting ? { group: resting } : {}) };
      }

      const { built } = spec.build(credential);
      let upstream: Response;
      try {
        // Retried on the same account, before any status or byte reaches the client, so a relay's
        // hiccup is absorbed inside the turn instead of arriving as an error to retry by hand.
        upstream = await fetchWithRetry(built.url, {
          method: "POST",
          headers: built.headers,
          body: built.body,
          signal: spec.signal,
        }, { log: (line) => this.log.info(`google ${this.name}: ${spec.redact(line)}`), stopOn: isModelCapacityExhausted });
      } catch (e) {
        if (spec.signal.aborted) return { kind: "aborted" };
        this.pool.penalise(this.name, credential.id, 0);
        tried.add(credential.ownerId);
        lastThrown = e as Error;
        lastThrown.message = spec.redact(lastThrown.message);
        this.log.info(`google ${this.name}: account ${credential.ownerId.slice(0, 8)} unreachable (${lastThrown.message}); trying another`);
        continue;
      }

      if (upstream.ok && upstream.body) {
        this.pool.succeed(this.name, credential.id, scope);
        this.verifyUrls.delete(credential.ownerId);
        this.activeOwner = credential.ownerId;
        return { kind: "ok", upstream, credential };
      }

      const text = await upstream.text().catch(() => "");
      const safeText = spec.redact(text);
      const status = upstream.status;
      // A Terms of Service ban is not a token problem: no refresh, replay or wait changes it, and
      // the account must leave rotation instead of answering 403 every night (2026-11-06). Park it
      // like a dead credential, with the one line that says which account and why.
      if (googleTosViolation(status, text)) {
        this.pool.penalise(this.name, credential.id, 401);
        this.log.warn(`google ${this.name}: account ${credential.ownerId.slice(0, 8)} parked: 403 TOS_VIOLATION (Google disabled this account for violating its Terms of Service); no refresh or replay`);
        last = { kind: "refused", status, text: safeText, account: credential.ownerId };
        tried.add(credential.ownerId);
        continue;
      }
      this.log.warn(`google ${this.name}: account ${credential.ownerId.slice(0, 8)} answered ${status}: ${safeText.slice(0, 400)}`);
      // The model, not the account, is out of capacity: resting the account refused every other turn
      // with "all accounts resting" for its ten seconds (10 times in 3 minutes, 2026-10-20), and
      // another account would meet the same model on the same host. So nothing is charged to it.
      if (isModelCapacityExhausted(status, text)) {
        capacityAsks++;
        const delay = capacityRetry.delaysMs[capacityAsks - 1];
        if (delay === undefined) return { kind: "no-capacity", text: safeText, asks: capacityAsks, account: credential.ownerId };
        this.log.info(`google ${this.name}: ${spec.model} out of capacity (ask ${capacityAsks}); asking again in ${delay}ms without resting the account`);
        try {
          await sleep(delay, undefined, { signal: spec.signal });
        } catch {
          return { kind: "aborted" };
        }
        continue;
      }
      // The generic 429 is also real exhaustion. Only fresh quota evidence for this
      // account/model permits a request-specific refusal; otherwise keep ordinary
      // cooldown and account rotation. The proxy can still try a route fallback.
      if (isAntigravityPromptRefusal(spec.system, status, text, upstream.headers.get("retry-after"))) {
        // Headless installs never poll /api/limits, so the evidence is never fresh on its own
        // (issue #170). When the shape matches and evidence is missing or stale, refresh the shared
        // snapshot once (TTL-cached with one in-flight lookup, so at most one lookup per TTL) and ask again.
        if (!this.usage.hasRemainingQuota(credential, spec.model, spec.host, spec.learned)) {
          await this.usageSnapshot().catch(() => undefined);
          if (spec.signal.aborted) return { kind: "aborted" };
        }
        if (this.usage.hasRemainingQuota(credential, spec.model, spec.host, spec.learned)) {
          return { kind: "prompt-refused", account: credential.ownerId };
        }
      }
      // Not a rest and not a refresh: the account works again the moment its person finishes
      // Google's page, so it stays in rotation and the next turn finds out.
      const verifyUrl = status === 403 ? googleValidationUrl(text) : undefined;
      if (verifyUrl) {
        this.verifyUrls.set(credential.ownerId, verifyUrl);
        const summary = this.accounts.summaries().find((s) => s.id === credential.ownerId);
        last = { kind: "refused", status, text: safeText, account: credential.ownerId, verify: { url: verifyUrl, account: summary?.email ?? summary?.label ?? credential.ownerId.slice(0, 8) } };
        tried.add(credential.ownerId);
        continue;
      }
      const credentialRefused = status === 401 || (status === 403 && googleLooksLikeAuth(status, text));

      if (credentialRefused) {
        if (!replayed.has(credential.ownerId)) {
          replayed.add(credential.ownerId);
          if (await this.accounts.forceRefresh(credential.ownerId)) {
            refreshed.add(credential.ownerId);
            this.log.info(`google ${this.name}: account ${credential.ownerId.slice(0, 8)} refreshed after ${status}; replaying`);
            continue;
          }
        } else if (refreshed.has(credential.ownerId) && status === 401) {
          // A token minted a moment ago and refused with a 401 anyway: the account itself is refused.
          this.accounts.reject(credential);
        }
      }

      const retryHeader = upstream.headers.get("retry-after");
      const waitMs = retryHeader ? retryAfterMs({ "retry-after": retryHeader }) : googleRetryDelayMs(text);
      const spent = group && isGroupQuotaExhausted(status, text, group, spec.learned) ? group : undefined;
      const verdict = this.pool.penalise(this.name, credential.id, credentialRefused ? 403 : status, waitMs, text, spent ? scope : undefined);
      last = { kind: "refused", status, text: safeText, account: credential.ownerId, ...(status === 429 && waitMs ? { retryAfterSeconds: Math.ceil(waitMs / 1000) } : {}), ...(spent ? { group: spent } : {}) };
      if (!verdict.retryable) return last;
      tried.add(credential.ownerId);
    }
  }

  /**
   * An account for one turn: the pinned one while it is present and usable, else the conversation's
   * own while it is healthy, else the first usable one. With a quota scope, an account whose quota
   * for that group rests is passed over too.
   */
  private async pickAccount(conversation: string | undefined, tried: ReadonlySet<string> = new Set(), scope?: string, pin?: string): Promise<GoogleCredential | "none" | null> {
    const all = await this.accounts.credentials();
    if (all.length === 0) return "none";
    const rest = all.filter((c) => !tried.has(c.ownerId));
    const pinned = pinnedCredential(this.name, rest, pin, this.pool, scope);
    if (pinned) {
      if (pin && tried.size === 0) this.log.info(`google ${this.name}: account-pin ${pinned.ownerId.slice(0, 8)}`);
      return pinned;
    }
    const next = this.pool.pick(this.name, rest, conversation, scope) as GoogleCredential | null;
    // Once per turn: a retry after the pinned account's own refusal is the normal order, not a pin
    // that could not be honoured.
    if (pin && tried.size === 0) this.log.info(`google ${this.name}: account-pin fallback ${pin} → ${next ? next.ownerId.slice(0, 8) : "none"}`);
    return next;
  }

  /** When the first account can take a turn in `scope` again: the later of its own rest and the scope's. */
  private soonestBackMs(scope?: string): number | undefined {
    const credentials = this.accounts.peekCredentials();
    const reports = new Map(this.pool.report(this.name, credentials).map((r) => [r.id, r]));
    const waits = credentials.flatMap((c) => {
      const report = reports.get(c.id);
      if (report?.state === "quarantined") return [];
      const own = report?.state === "cooling" ? report.cooldownSeconds ?? 0 : 0;
      const scoped = scope ? this.pool.scopeCooldowns(this.name, c.id)[scope] ?? 0 : 0;
      const seconds = Math.max(own, scoped);
      return seconds > 0 ? [seconds * 1000] : [];
    });
    return waits.length ? Math.min(...waits) : undefined;
  }

  /** Convenience for tests and diagnostics. */
  get signatureCount(): number { return this.thoughtSignatures.size; }
}

/** The whole JSON body of a non-streaming response, as the one chunk the mapper reads. */
function parseWholeBody(text: string, transport: GoogleTransport): Record<string, unknown>[] {
  if (!text.trim()) return [];
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    return [transport.unwrap(parsed)];
  } catch {
    return [];
  }
}

export { googleBaseUrl };
