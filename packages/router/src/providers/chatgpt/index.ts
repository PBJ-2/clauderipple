// ChatGPT subscription adapter: serves an Anthropic Messages request by calling the
// Codex backend (OpenAI Responses over SSE) and streaming the translated answer back.

import crypto from "node:crypto";
import http from "node:http";
import type { ChatGptProvider, ProviderModel } from "../../config.ts";
import type { Logger } from "../../log.ts";
import { CredentialPool, pinnedCredential, retryAfterMs } from "../../pool.ts";
import { CODEX_LOGIN_ID, ChatGptAccountPool, type ChatGptAccountSummary, type ChatGptCredential, type FetchLike } from "./accounts.ts";
import { SseParser } from "./sse.ts";
import { fetchWithRetry } from "../retry.ts";
import { StartInputs } from "../start-input.ts";
import { looksLikeAuth } from "../openai/index.ts";
import { StreamMapper, conversationId, conversationKey, estimateTokens, formatSse, serverToolNames, toResponsesRequest, toolNameRestoreMap, type AnthropicRequest, type ResponsesRequest, type TranslateOptions } from "./translate.ts";
import { refusesReplayedReasoning } from "../../reasoning.ts";
import type { RequestUsage } from "../../requestlog.ts";
import { exhaustionHeaders, providerExhaustion, type ProviderExhaustion } from "../../health.ts";
import type { SearchBackend, SearchHit, SearchOutcome, WebSearchQuery } from "../../websearch.ts";
import { credentialHeaderValues, redactErrorText } from "../../redact.ts";
import { codexClientVersion, latestCodexVersion, parseCodexCatalog, parseCodexServiceTiers } from "./catalog.ts";
import { ULTRAFAST_TIER, chooseServiceTier, refusesServiceTier, tierNote, type WireTier } from "./tiers.ts";
import { noteChatgptModelWindows } from "./windows.ts";
import fs from "node:fs";
import path from "node:path";
import { homeDir, fastSwitches, ultrafastSwitches } from "../../config.ts";
import { promptAdditions } from "../../identity.ts";
import type { RequestKind } from "../../routing.ts";

export const DEFAULT_BASE = "https://chatgpt.com/backend-api";
const PING_MS = 15_000;
/** How long a stream may hold its headers waiting for upstream's first item (see `handle`). Tests shorten it. */
export const streamHold = { ms: 5_000 };
/** Active quota lookup. Measured 2026-09-20: GET {base}/wham/usage → 200 JSON. The binary also
 * carries `/api/codex/usage`, but that path answers 403 here; `wham` is the one that works. */
const USAGE_PATH = "/wham/usage";
const USAGE_TIMEOUT_MS = 10_000;
/** Model catalogue. Measured 2026-09-23: the backend filters this list by `client_version`, and an
 * hour's cache is short enough that a model announced this morning shows up the same day. */
const MODELS_PATH = "/codex/models";
const MODELS_TIMEOUT_MS = 15_000;
const MODELS_CACHE_MS = 60 * 60 * 1000;

/** One image took about 30 s at low quality (2026-09-29); high quality and references take longer. */
const IMAGE_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * The shape, asked for in words. The subscription backend accepts the tool's `size` and `quality`
 * and ignores them — even "999x1" and "bogus" came back 200 as a 1536x1024 image (2026-09-29) —
 * while the prompt steers it: "square composition" gave 1254x1254. So the shape is a prompt hint,
 * and quality is the backend's to choose.
 */
export const IMAGE_ASPECTS = ["square", "landscape", "portrait"] as const;
export const IMAGE_FORMATS = ["png", "jpeg", "webp"] as const;
export const IMAGE_BACKGROUNDS = ["auto", "transparent", "opaque"] as const;

export type ImageRequest = {
  prompt: string;
  aspect?: (typeof IMAGE_ASPECTS)[number];
  /** Honoured by the backend, as is `background` (measured 2026-09-29). */
  format?: (typeof IMAGE_FORMATS)[number];
  background?: (typeof IMAGE_BACKGROUNDS)[number];
  /** Reference images, sent beside the prompt as `input_image`s. */
  images?: { mediaType: string; data: string }[];
};

export type ImageResult = { data: Buffer; format: string; account?: string; borrowedLabel?: string; size?: string; quality?: string; revisedPrompt?: string; usage?: RequestUsage };

export type ChatGptOutcome ={ status: number; bytes: number; account?: string; borrowedLabel?: string; note?: string; usage?: RequestUsage; stopReason?: string; messageId?: string; requestedTier?: string; servedTier?: string; upstreamCalled?: false; refusal?: "no-account"; exhaustion?: ProviderExhaustion | undefined };

/**
 * The name a row keeps for the borrowed Codex login when it is the account that answered. Its owner id is
 * always `codex`, but the login behind that id changes with the Codex CLI's sign-in, so the name is taken
 * from the credential that answered and written into the row (RequestRecord.borrowedLabel).
 */
function borrowedLabelOf(credential: { ownerId: string; label?: string }): { borrowedLabel: string } | undefined {
  return credential.ownerId === CODEX_LOGIN_ID && credential.label ? { borrowedLabel: credential.label } : undefined;
}

function anthropicError(status: number, type: string, message: string): { status: number; body: string } {
  return { status, body: JSON.stringify({ type: "error", error: { type, message } }) };
}

function mapHttpError(status: number, text: string): { status: number; body: string } {
  let msg = text.slice(0, 500);
  try {
    const j = JSON.parse(text) as { error?: { message?: string; code?: string }; detail?: string };
    msg = j.error?.message ?? j.detail ?? msg;
  } catch {
    /* keep raw */
  }
  if (status === 401) return anthropicError(401, "authentication_error", `ChatGPT: ${msg}`);
  // Same reasoning as the openai-compatible adapter: a 403 is often about what the account may do,
  // not about the credential, and naming it an auth error sends the user to check the wrong thing.
  if (status === 403) {
    return looksLikeAuth(text)
      ? anthropicError(401, "authentication_error", `ChatGPT: ${msg}`)
      : anthropicError(403, "permission_error", `ChatGPT: ${msg}`);
  }
  if (status === 429) return anthropicError(429, "rate_limit_error", `ChatGPT: ${msg}`);
  if (status >= 500) return anthropicError(529, "overloaded_error", `ChatGPT: ${msg}`);
  return anthropicError(400, "invalid_request_error", `ChatGPT: ${msg}`);
}

/**
 * Quota snapshot from the backend's `x-codex-*` response headers (measured 2026-09-13: the
 * backend reports limits there on every response; the `codex.rate_limits` SSE event is not
 * always sent). Same shape as the event so the GUI reads either.
 */
export function rateLimitsFromHeaders(h: Headers): Record<string, unknown> | null {
  const num = (k: string): number | undefined => {
    const v = h.get(k);
    if (v === null || v === "") return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const window = (p: string): Record<string, number> | null => {
    const used = num(`x-codex-${p}-used-percent`);
    if (used === undefined) return null;
    const w: Record<string, number> = { used_percent: used };
    const wm = num(`x-codex-${p}-window-minutes`);
    const ra = num(`x-codex-${p}-reset-after-seconds`);
    const rt = num(`x-codex-${p}-reset-at`);
    if (wm !== undefined) w.window_minutes = wm;
    if (ra !== undefined) w.reset_after_seconds = ra;
    if (rt !== undefined) w.reset_at = rt;
    return w;
  };
  const primary = window("primary");
  if (!primary) return null;
  const secondary = window("secondary");
  const flag = (k: string): boolean | undefined => {
    const v = h.get(k)?.toLowerCase();
    return v === "true" ? true : v === "false" ? false : undefined;
  };
  const credits = creditsSnapshot(flag("x-codex-credits-has-credits"), flag("x-codex-credits-unlimited"), h.get("x-codex-credits-balance"), undefined);
  return {
    type: "codex.rate_limits",
    plan_type: h.get("x-codex-plan-type") ?? undefined,
    rate_limits: { primary, secondary: secondary && secondary.window_minutes ? secondary : null },
    ...(credits ? { credits } : {}),
    at: Date.now(),
  };
}

/**
 * The account's purchased credits, which the backend draws on once a plan window is used up — the
 * account keeps answering at 100%. Measured 2026-10-06: response headers carry
 * `x-codex-credits-has-credits: False` / `-unlimited: False` / `-balance: 0` (Python-style
 * booleans), and `/wham/usage` carries `credits: {has_credits, unlimited, overage_limit_reached,
 * balance}`. Null when the backend said nothing about credits.
 */
function creditsSnapshot(hasCredits: unknown, unlimited: unknown, balance: unknown, overageReached: unknown): Record<string, unknown> | null {
  if (typeof hasCredits !== "boolean" && typeof unlimited !== "boolean") return null;
  return {
    has_credits: hasCredits === true,
    unlimited: unlimited === true,
    ...(typeof balance === "string" || typeof balance === "number" ? { balance: String(balance) } : {}),
    ...(typeof overageReached === "boolean" ? { overage_limit_reached: overageReached } : {}),
  };
}

/**
 * Map the `/wham/usage` JSON body onto the same shape as `rateLimitsFromHeaders`, so `/api/status`
 * and the GUI read one thing whether the snapshot came from response headers or the active call.
 * Shape measured 2026-09-20: `{plan_type, rate_limit: {primary_window:{used_percent,
 * limit_window_seconds, reset_after_seconds, reset_at}, secondary_window}}`; window minutes are
 * derived (the body reports seconds), and as with the headers a secondary window only counts when
 * it has a real length.
 */
export function rateLimitsFromUsage(body: unknown): Record<string, unknown> | null {
  const b = body as {
    plan_type?: unknown;
    rate_limit?: {
      primary_window?: { used_percent?: unknown; limit_window_seconds?: unknown; reset_after_seconds?: unknown; reset_at?: unknown } | null;
      secondary_window?: { used_percent?: unknown; limit_window_seconds?: unknown; reset_after_seconds?: unknown; reset_at?: unknown } | null;
    } | null;
    credits?: { has_credits?: unknown; unlimited?: unknown; balance?: unknown; overage_limit_reached?: unknown } | null;
  } | null;
  const win = (w: { used_percent?: unknown; limit_window_seconds?: unknown; reset_after_seconds?: unknown; reset_at?: unknown } | null | undefined): Record<string, number> | null => {
    const used = typeof w?.used_percent === "number" ? w.used_percent : undefined;
    if (used === undefined) return null;
    const out: Record<string, number> = { used_percent: used };
    if (typeof w!.limit_window_seconds === "number") out.window_minutes = Math.round(w!.limit_window_seconds / 60);
    if (typeof w!.reset_after_seconds === "number") out.reset_after_seconds = w!.reset_after_seconds;
    if (typeof w!.reset_at === "number") out.reset_at = w!.reset_at;
    return out;
  };
  const primary = win(b?.rate_limit?.primary_window);
  if (!primary) return null;
  const secondary = win(b?.rate_limit?.secondary_window);
  const c = b?.credits;
  const credits = c ? creditsSnapshot(c.has_credits, c.unlimited, c.balance, c.overage_limit_reached) : null;
  return {
    type: "codex.rate_limits",
    plan_type: typeof b?.plan_type === "string" ? b.plan_type : undefined,
    rate_limits: { primary, secondary: secondary && secondary.window_minutes ? secondary : null },
    ...(credits ? { credits } : {}),
    at: Date.now(),
  };
}

/**
 * The request headers of Codex's that the backend reads, and nothing else: its protocol and
 * session metadata. The caller's credential is not among them — the account decides that.
 */
const CODEX_FORWARD_HEADERS = [
  "content-type", "content-encoding", "accept", "openai-beta", "originator", "version", "user-agent",
  "session_id", "session-id", "thread-id", "x-client-request-id",
  "x-codex-beta-features", "x-codex-installation-id", "x-codex-parent-thread-id", "x-codex-turn-metadata",
  "x-codex-turn-state", "x-codex-window-id", "x-oai-attestation", "x-openai-subagent", "x-responsesapi-include-timing-metrics",
];

export function codexForwardHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of CODEX_FORWARD_HEADERS) {
    const v = headers[name];
    if (typeof v === "string") out[name] = v;
    else if (Array.isArray(v)) out[name] = v.join(", ");
  }
  out.originator ??= "codex_cli_rs";
  return out;
}

function sendOpenAiError(res: http.ServerResponse, status: number, type: string, message: string, note: string, resetsInSeconds?: number, extraHeaders: Record<string, string> = {}): ChatGptOutcome {
  const body = JSON.stringify({ error: { type, message, ...(resetsInSeconds ? { resets_in_seconds: resetsInSeconds } : {}) } });
  if (!res.headersSent) res.writeHead(status, { "content-type": "application/json", ...(resetsInSeconds ? { "retry-after": String(resetsInSeconds) } : {}), ...extraHeaders }).end(body);
  return { status, bytes: Buffer.byteLength(body), note };
}

type Window = { used_percent?: number; window_minutes?: number; reset_after_seconds?: number; reset_at?: number };

/** When a window is back, in ms from now: its own countdown, else its reset time (epoch seconds). */
function windowResetMs(w: Window, now: number): number | undefined {
  if (typeof w.reset_after_seconds === "number" && w.reset_after_seconds >= 0) return w.reset_after_seconds * 1000;
  if (typeof w.reset_at === "number") {
    // Epoch seconds as measured; a value already in milliseconds would otherwise park the account
    // for decades (bounded to hours by the pool, still hours for nothing).
    const at = w.reset_at > 1e12 ? w.reset_at : w.reset_at * 1000;
    if (at > now) return at - now;
  }
  return undefined;
}

/**
 * How long an account is out, from a rate-limit snapshot: the latest reset among the windows it
 * has used up, since it is usable only once every full window has reset. Undefined when no window
 * is full — the account is not out, whatever else the snapshot says — and undefined when the
 * account has credits to spend past the window: the backend keeps serving it, and when the credits
 * run out it says so with a 429, which rests the account the ordinary way.
 *
 * With a `cap` (the account's own usage cap, a whole percent below 100) a window counts as used up
 * at `used_percent >= cap`, and credits never keep the account usable: the cap is the owner saying
 * "stop here", and credits only start being spent past 100%.
 */
export function exhaustedForMs(snapshot: Record<string, unknown> | null | undefined, now = Date.now(), creditsCount = true, cap?: number): number | undefined {
  const capped = cap !== undefined && cap < 100;
  const credits = snapshot?.credits as { has_credits?: unknown; unlimited?: unknown; overage_limit_reached?: unknown } | undefined;
  if (creditsCount && !capped && credits && (credits.has_credits === true || credits.unlimited === true) && credits.overage_limit_reached !== true) return undefined;
  if (!capped) return windowsAtLeast(snapshot, 100, now)[0]?.resetMs;
  // Under a cap the snapshot may be old (the dashboard reads the last one it kept): its countdown
  // runs from when it was taken, and a window whose reset has passed is not over the cap any more.
  const takenAt = typeof snapshot?.at === "number" && snapshot.at <= now ? snapshot.at : now;
  const spent = windowsAtLeast(snapshot, cap, takenAt, now, true)[0];
  return spent ? takenAt + spent.resetMs - now : undefined;
}

/** A plan window at or over a percent, named the way the dashboard's meters name it. */
export type SpentWindow = { name: string; windowMinutes?: number; used: number; resetMs: number };

/**
 * A window's name from its length, as the quota meter on the dashboard names it. Only a reading with
 * no length falls back to the slot, where the 5-hour window is `primary` and the weekly one `secondary`;
 * a plan with a weekly window alone reports it in `primary`, so the slot alone would mislabel it.
 */
export function windowName(minutes: unknown, slot: "primary" | "secondary"): string {
  if (typeof minutes !== "number" || !(minutes > 0)) return slot === "primary" ? "5-hour" : "weekly";
  if (minutes >= 28 * 24 * 60) return "monthly";
  if (minutes >= 7 * 24 * 60) return "weekly";
  if (minutes === 300) return "5-hour";
  return `${Math.round(minutes / 60)}-hour`;
}

/**
 * The windows whose `used_percent` is at least `threshold`, the one that frees last first. `readAt` is
 * when the snapshot was taken, which its countdowns (`resetMs`, from that moment) run from; a window
 * whose reset has already passed by `now` (default: the moment of the reading) is left out. For a usage
 * cap (`forCap`) a window whose stated reset time is already behind the reading is left out too, where
 * a full window with that reading (the uncapped rule, as it always was) still rests a minute.
 */
export function windowsAtLeast(snapshot: Record<string, unknown> | null | undefined, threshold: number, readAt = Date.now(), now = readAt, forCap = false): SpentWindow[] {
  const limits = (snapshot?.rate_limits ?? null) as { primary?: Window | null; secondary?: Window | null } | null;
  const out: SpentWindow[] = [];
  for (const [slot, w] of [["primary", limits?.primary], ["secondary", limits?.secondary]] as const) {
    if (!w || typeof w.used_percent !== "number" || w.used_percent < threshold) continue;
    const known = windowResetMs(w, readAt);
    if (forCap && known === undefined && typeof w.reset_at === "number") continue;
    const resetMs = known ?? 60_000;
    if (now > readAt && readAt + resetMs <= now) continue;
    out.push({ name: windowName(w.window_minutes, slot), ...(typeof w.window_minutes === "number" ? { windowMinutes: w.window_minutes } : {}), used: w.used_percent, resetMs });
  }
  return out.sort((a, b) => b.resetMs - a.resetMs);
}

/** How a send across the accounts ended. Each caller speaks its own client's wire for the failures. */
export type SendResult =
  | { kind: "ok"; upstream: Response; credential: ChatGptCredential }
  /** The last account's refusal (or the first one that was the request's fault), body redacted. */
  | { kind: "refused"; status: number; text: string; headers: Headers; account: string; borrowedLabel?: string; retryAfterSeconds?: number }
  /** `capped`: "all" when every resting account is held by the owner's usage cap, "some" when a cap holds one of them and the backend's own limit the rest. */
  | { kind: "all-resting"; backMs?: number; capped?: "all" | "some" }
  | { kind: "no-account" }
  | { kind: "unreachable"; error: Error }
  | { kind: "aborted" };

/** One account as the dashboard shows it: who, whether it is in rotation, and its last known quota. */
export type ChatGptAccountStatus = ChatGptAccountSummary & {
  state: "ready" | "cooling" | "quarantined" | "paused" | "needs-login";
  cooldownSeconds?: number;
  /** Seconds the backend's own refusal still rests the account; absent when only a usage cap holds it (nothing for "use now" to end). */
  restSeconds?: number;
  quota: Record<string, unknown> | null;
  /** Set while the account rests because a window reached its usage cap (not because the backend refused it). */
  capRest?: { window: string; windowMinutes?: number; used: number; cap: number };
  active: boolean;
  inUse: boolean;
};

const readingsByPool = new WeakMap<CredentialPool, Map<string, { snapshot: Record<string, unknown>; at: number }>>();

function readingsOf(pool: CredentialPool): Map<string, { snapshot: Record<string, unknown>; at: number }> {
  let readings = readingsByPool.get(pool);
  if (!readings) readingsByPool.set(pool, readings = new Map());
  return readings;
}

/** When a window is back, as the message to the user says it: the time today, the date and time otherwise. */
function backAtText(at: Date, now: Date): string {
  const time = at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return at.toDateString() === now.toDateString() ? `at ${time}` : `on ${at.toLocaleDateString([], { month: "short", day: "numeric" })} at ${time}`;
}

export class ChatGptAdapter {
  readonly name: string;
  private readonly cfg: ChatGptProvider;
  private readonly accounts: ChatGptAccountPool;
  /** Cooldowns and conversation stickiness, shared with the proxy's other credential pools. */
  private readonly pool: CredentialPool;
  private readonly log: Logger;
  /** What this adapter last noted per account (owner id), from response headers or `/wham/usage`; readers use `quotaOf`, which takes the pool's newest reading for an account with a usage cap. */
  private readonly rateLimitsByAccount = new Map<string, Record<string, unknown>>();
  /** The account that answered last: the one whose quota the single-number readers see. */
  private activeOwner: string | null = null;
  /**
   * Each account's newest quota reading from any provider on this pool, with when it was taken: the
   * evidence a usage cap is judged on. Shared like the holds it produces, so two providers on the same
   * accounts judge one account on its newest reading, and a rebuilt adapter still has it.
   */
  private readonly readings: Map<string, { snapshot: Record<string, unknown>; at: number }>;
  private readonly now: () => number;

  constructor(name: string, cfg: ChatGptProvider, home: string, log: Logger, pool = new CredentialPool(), fetchImpl?: FetchLike, now: () => number = Date.now) {
    this.name = name;
    this.cfg = cfg;
    this.log = log;
    this.pool = pool;
    this.now = now;
    this.readings = readingsOf(pool);
    this.accounts = new ChatGptAccountPool({ home, mode: cfg.auth ?? "auto", log, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
  }

  /**
   * The quota of the account in use, in the shape it always had. Readers that want one number
   * (the tray, the health line, other tools reading `/api/status`) keep getting one; the
   * per-account view is `accountStatus()`.
   */
  get lastRateLimits(): Record<string, unknown> | null {
    const credentials = this.accounts.peekCredentials();
    const active = credentials.find((c) => c.ownerId === this.activeOwner);
    if (active && this.pool.hasUsable(this.name, [active]) && this.quotaOf(active.ownerId)) return this.quotaOf(active.ownerId)!;
    // Otherwise the account the next turn would go to: a spent account's 100% is not what is left.
    const next = credentials.find((c) => this.pool.hasUsable(this.name, [c]) && this.quotaOf(c.ownerId))
      ?? credentials.find((c) => this.quotaOf(c.ownerId));
    return next ? this.quotaOf(next.ownerId)! : null;
  }

  /**
   * An account's quota as the meter shows it. An account with a stored usage cap shows its newest reading
   * from any provider on this pool: the hold and the cap notice are judged on that one, and with a reading
   * of this provider's own beside another's newer one the meter would say 40% next to a notice that the
   * account reached 80%. Every other account (no cap, or the borrowed Codex login, whose one shared key
   * would carry a previous login's reading over to a new one) shows what this provider itself last saw,
   * exactly as before the cap existed.
   */
  private quotaOf(ownerId: string): Record<string, unknown> | null {
    const own = this.rateLimitsByAccount.get(ownerId) ?? null;
    if (!this.currentCap(ownerId)?.cap) return own;
    return this.readings.get(ownerId)?.snapshot ?? own;
  }

  /** Record a snapshot for an account; a full window takes it out of rotation until that window resets. */
  private noteRateLimits(credential: ChatGptCredential, snapshot: Record<string, unknown> | null): void {
    if (!snapshot) return;
    this.rateLimitsByAccount.set(credential.ownerId, snapshot);
    const at = this.now();
    // Another provider may have read the same account a moment later; the newest reading is the evidence.
    if (at >= (this.readings.get(credential.ownerId)?.at ?? 0)) this.readings.set(credential.ownerId, { snapshot, at });
    const outMs = exhaustedForMs(snapshot);
    if (outMs !== undefined) this.pool.penalise(this.name, credential.id, 429, outMs);
    this.applyUsageCap(credential.ownerId);
  }

  /**
   * The account's usage cap as stored now, not as it was when a turn began: a turn can outlive the owner's
   * change. `null` when this adapter cannot read the account's record at all (a provider on the borrowed
   * Codex login keeps no store, and an account may have been removed): that is not "no cap", only "not
   * my business", so such an adapter neither sets nor releases a hold.
   */
  private currentCap(ownerId: string): { cap: number | undefined } | null {
    const stored = this.accounts.ownAccounts().find((account) => account.id === ownerId);
    return stored ? { cap: stored.usageCap } : null;
  }

  /**
   * Judge an account's newest reading against its stored usage cap. At or over the cap, the account is
   * held out, for every provider, until the window that is over frees (not clamped to the pool's six
   * hours, so a weekly window days away does not bring the account back every six hours to spend one
   * more real request); under it, or with no cap, any hold is lifted. One log line when a hold starts,
   * never one per reading. A genuine 429 rest is the pool's own and is not touched here.
   */
  private applyUsageCap(ownerId: string): void {
    const stored = this.currentCap(ownerId);
    if (!stored) return;
    const cap = stored.cap;
    const reading = this.readings.get(ownerId);
    const now = this.now();
    const spent = cap && reading ? windowsAtLeast(reading.snapshot, cap, reading.at, now, true)[0] : undefined;
    const until = spent ? reading!.at + spent.resetMs : 0;
    const held = this.pool.heldAccount(ownerId);
    if (!cap || !spent || until <= now) {
      if (held) this.pool.releaseHold(ownerId);
      return;
    }
    this.pool.hold(ownerId, until, { window: spent.name, ...(spent.windowMinutes !== undefined ? { windowMinutes: spent.windowMinutes } : {}), used: spent.used, cap });
    if (held) return;
    this.log.info(`chatgpt ${this.name}: account ${ownerId.slice(0, 8)} at ${Math.round(spent.used)}% of ${spent.name} (cap ${cap}%); resting until ${new Date(until).toISOString()}, next account`);
  }

  /**
   * The dashboard changed (or cleared) an account's usage cap: judge the reading we already hold
   * against the new cap now, rather than at the next response. Reads the cap from the store, since
   * a paused account is not among the credentials a turn sees.
   */
  usageCapChanged(ownerId: string): void {
    this.applyUsageCap(ownerId);
  }

  describeAuth(): string {
    const all = this.accounts.summaries();
    const usable = this.accounts.peekCredentials().filter((c) => this.pool.hasUsable(this.name, [c])).length;
    return `accounts=${all.length} usable=${usable} mode=${this.cfg.auth ?? "auto"}`;
  }

  /** Whether any account could answer now, for the proxy's choice between this provider and a fallback. */
  hasUsable(): boolean {
    return this.pool.hasUsable(this.name, this.accounts.peekCredentials());
  }

  signedIn(): boolean {
    return this.accounts.signedIn();
  }

  /** Every account with its rotation state and last known quota. Metadata only — no token leaves. */
  accountStatus(): ChatGptAccountStatus[] {
    const credentials = this.accounts.peekCredentials();
    const reports = new Map(this.pool.report(this.name, credentials).map((r) => [r.id, r]));
    return this.accounts.summaries().map((summary) => {
      const credential = credentials.find((c) => c.ownerId === summary.id);
      const report = credential ? reports.get(credential.id) : undefined;
      const state: ChatGptAccountStatus["state"] = summary.paused ? "paused" : !credential ? "needs-login" : report?.state ?? "ready";
      const held = summary.usageCap ? this.pool.heldAccount(summary.id)?.detail as { window: string; windowMinutes?: number; used: number; cap: number } | undefined : undefined;
      const capRest = held ? { window: held.window, ...(held.windowMinutes !== undefined ? { windowMinutes: held.windowMinutes } : {}), used: held.used, cap: held.cap } : undefined;
      return {
        ...summary,
        state,
        ...(capRest ? { capRest } : {}),
        ...(report?.cooldownSeconds ? { cooldownSeconds: report.cooldownSeconds } : {}),
        ...(report?.restSeconds ? { restSeconds: report.restSeconds } : {}),
        quota: this.quotaOf(summary.id),
        active: summary.id === this.activeOwner,
        inUse: report?.inUse === true,
      };
    });
  }

  /**
   * Put an account the backend refused back into rotation now (dashboard action). A hold for the
   * owner's usage cap stays: it ends when the cap is changed or cleared, or when its window resets.
   */
  clearCooldown(ownerId: string): void {
    this.pool.clear(this.name, ownerId);
  }

  /**
   * An account for one turn: the pinned one while it is present and usable, else the conversation's
   * own while it is healthy, else the first usable one. "none" when nothing is signed in; null when
   * every account is cooling or already tried.
   */
  private async pick(conversation: string | undefined, tried: ReadonlySet<string> = new Set(), pin?: string): Promise<ChatGptCredential | "none" | null> {
    const all = await this.accounts.credentials();
    if (all.length === 0) return "none";
    const rest = all.filter((c) => !tried.has(c.ownerId));
    const pinned = pinnedCredential(this.name, rest, pin, this.pool);
    if (pinned) {
      if (pin && tried.size === 0) this.log.info(`chatgpt ${this.name}: account-pin ${pinned.ownerId.slice(0, 8)}`);
      return pinned;
    }
    const next = this.pool.pick(this.name, rest, conversation) as ChatGptCredential | null;
    // Once per turn: a retry after the pinned account's own refusal is the normal order, not a pin
    // that could not be honoured.
    if (pin && tried.size === 0) this.log.info(`chatgpt ${this.name}: account-pin fallback ${pin} → ${next ? next.ownerId.slice(0, 8) : "none"}`);
    return next;
  }

  /**
   * For side calls (search, catalogue, quota, image) with no conversation: a usable account, else any.
   * A call that spends plan usage (`spends`: a web search, an image) never falls back to an account
   * the owner's usage cap holds: the cap is the owner saying stop, and a resting account the backend
   * refused is the only kind this fallback may still try.
   */
  private async anyCredential(spends = false): Promise<ChatGptCredential | Error> {
    const all = await this.accounts.credentials();
    if (all.length === 0) return new Error("no ChatGPT credentials: run `clauderipple login`, or sign in to the Codex CLI once");
    const usable = this.pool.pick(this.name, all) as ChatGptCredential | null;
    if (usable) return usable;
    if (!spends) return all[0]!;
    const open = all.find((c) => !this.pool.heldAccount(c.ownerId));
    return open ?? new Error("ChatGPT: every signed-in account has reached the usage cap set for it");
  }

  /** The soonest any account is back, and whether the owner's usage caps are part of why, for the message when all of them are out. */
  private restingNow(): { backMs?: number; capped?: "all" | "some" } {
    const reports = this.pool.report(this.name, this.accounts.peekCredentials());
    const cooling = reports.filter((r) => r.state === "cooling" && r.cooldownSeconds);
    const held = cooling.filter((r) => r.holdSeconds);
    return {
      ...(cooling.length ? { backMs: Math.min(...cooling.map((r) => r.cooldownSeconds! * 1000)) } : {}),
      ...(held.length ? { capped: held.length === cooling.length ? "all" as const : "some" as const } : {}),
    };
  }

  /**
   * Hosted web search through the same Codex backend and credential as ordinary ChatGPT turns.
   * Wire measured 2026-09-20 against the live backend: a `web_search` Responses tool emits one
   * `web_search_call`, URL citation annotations on the final output text, and
   * `response.completed.response.tool_usage.web_search.num_requests`.
   */
  webSearch(model: string, maxResults?: number): SearchBackend {
    return {
      name: this.name,
      search: (query, signal) => this.searchWeb(model, query, maxResults, signal),
    };
  }

  private async searchWeb(model: string, query: WebSearchQuery, maxResults = 10, signal?: AbortSignal): Promise<SearchOutcome> {
    // The Responses tool exposes an allowed-domain filter but no exclusion filter. Ignoring a block
    // would violate the caller's request; fail visibly so the proxy can choose another backend.
    if (query.blockedDomains?.length) throw new Error("ChatGPT web search does not support blocked_domains");
    const tokens = await this.anyCredential(true);
    if (tokens instanceof Error) throw tokens;
    const id = crypto.randomUUID();
    const filters = query.allowedDomains?.length ? { allowed_domains: query.allowedDomains } : undefined;
    const tool = {
      type: "web_search",
      search_context_size: "low",
      external_web_access: true,
      ...(filters ? { filters } : {}),
    };
    const body = {
      model,
      instructions: "Perform the requested web search. Answer briefly and cite every source used.",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: query.query }] }],
      tools: [tool],
      tool_choice: "required",
      reasoning: { effort: "low", summary: "auto" },
      text: { verbosity: "low" },
      store: false,
      stream: true,
      prompt_cache_key: id,
      client_metadata: { session_id: id, thread_id: id, turn_id: crypto.randomUUID(), "x-codex-window-id": `${id}:0` },
    };
    const timeout = AbortSignal.timeout(60_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const res = await fetch(`${(this.cfg.url ?? DEFAULT_BASE).replace(/\/$/, "")}/codex/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        authorization: `Bearer ${tokens.accessToken}`,
        "chatgpt-account-id": tokens.accountId,
        "OpenAI-Beta": "responses=experimental",
        originator: "codex_cli_rs",
        "session-id": id,
        "thread-id": id,
        "x-client-request-id": id,
        "x-codex-window-id": `${id}:0`,
      },
      body: JSON.stringify(body),
      signal: requestSignal,
    });
    this.noteRateLimits(tokens, rateLimitsFromHeaders(res.headers));
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => "");
      if (res.status === 401) void this.accounts.forceRefresh(tokens.ownerId);
      throw new Error(`ChatGPT web search: HTTP ${res.status}${text ? ` ${redactErrorText(text, [tokens.accessToken], 200)}` : ""}`);
    }

    const parser = new SseParser();
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const hits: SearchHit[] = [];
    let text = "";
    let searches = 0;
    let usage: RequestUsage | undefined;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const event of parser.feed(decoder.decode(value, { stream: true }))) {
          if (event.type === "response.output_text.delta") text += String(event.delta ?? "");
          if (event.type === "response.output_text.annotation.added") {
            const a = event.annotation as { type?: unknown; title?: unknown; url?: unknown } | undefined;
            if (a?.type === "url_citation" && typeof a.url === "string") hits.push({ title: typeof a.title === "string" && a.title ? a.title : a.url, url: a.url });
          }
          if (event.type === "response.completed") {
            const completed = event.response as { tool_usage?: { web_search?: { num_requests?: unknown } }; usage?: { input_tokens?: number; input_tokens_details?: { cached_tokens?: number }; output_tokens?: number } } | undefined;
            searches = typeof completed?.tool_usage?.web_search?.num_requests === "number" ? completed.tool_usage.web_search.num_requests : searches;
            // The search spends the account's real quota, so the log records its tokens like any
            // other turn's: `input_tokens` is what the prompt read, `cached_tokens` the cached part.
            const u = completed?.usage;
            if (u) {
              const cached = u.input_tokens_details?.cached_tokens ?? 0;
              usage = { input: (u.input_tokens ?? 0) - cached, cached, output: u.output_tokens ?? 0 };
            }
          }
          if (event.type === "error") throw new Error(`ChatGPT web search: ${String((event.error as { message?: unknown } | undefined)?.message ?? "backend error")}`);
        }
      }
    } finally {
      try { await reader.cancel(); } catch { /* already closed */ }
    }
    const unique = new Map<string, SearchHit>();
    for (const hit of hits) if (!unique.has(hit.url)) unique.set(hit.url, hit);
    const selected = [...unique.values()].slice(0, maxResults);
    if (searches < 1 || selected.length === 0) throw new Error(`ChatGPT web search: no cited results returned (searches=${searches})`);
    const prose = text.trim();
    return {
      hits: selected,
      account: tokens.ownerId,
      ...(borrowedLabelOf(tokens) ?? {}),
      ...(prose ? { text: prose } : {}),
      ...(usage ? { usage } : {}),
    };
  }

  /**
   * Hosted image generation, the same way `searchWeb` runs a hosted search: one Responses turn with
   * the `image_generation` tool required. Wire measured 2026-09-29 against the live backend with a
   * ChatGPT subscription: an `image_generation_call` output item whose `result` is the base64 image,
   * beside the `size`, `quality` and `output_format` it chose and a `revised_prompt`; about 30 s.
   */
  async generateImage(model: string, req: ImageRequest, signal?: AbortSignal): Promise<ImageResult> {
    const tokens = await this.anyCredential(true);
    if (tokens instanceof Error) throw tokens;
    return this.imageOn(tokens, model, req, signal).catch((error: unknown) => {
      // The image was sent on this account, so a failure still names it in the request log.
      if (error instanceof Error) Object.assign(error, { account: tokens.ownerId, ...(borrowedLabelOf(tokens) ?? {}) });
      throw error;
    });
  }

  private async imageOn(tokens: ChatGptCredential, model: string, req: ImageRequest, signal?: AbortSignal): Promise<ImageResult> {
    const id = crypto.randomUUID();
    const tool = {
      type: "image_generation",
      output_format: req.format ?? "png",
      ...(req.background ? { background: req.background } : {}),
    };
    const prompt = req.aspect ? `${req.prompt}\n\nCompose it as a ${req.aspect} image.` : req.prompt;
    const content: Record<string, unknown>[] = [{ type: "input_text", text: prompt }];
    for (const image of req.images ?? []) content.push({ type: "input_image", image_url: `data:${image.mediaType};base64,${image.data}` });
    const body = {
      model,
      instructions: "Generate the requested image. Use any attached images as references.",
      input: [{ type: "message", role: "user", content }],
      tools: [tool],
      tool_choice: "required",
      // No `reasoning` here (issue #129). Since 2026-11-04 the image tool reads the outer
      // `reasoning.effort` as its planning `complexity` — openai-python 0152e3a, ImageGeneration.complexity:
      // "inherits a supported outer reasoning effort" — and the default image model takes no
      // complexity at all: "Complexity 'low' is not supported for this image model", 'medium' alike.
      // Codex itself sends images without reasoning (codex-rs/ext/image-generation, Images API).
      store: false,
      stream: true,
      prompt_cache_key: id,
      client_metadata: { session_id: id, thread_id: id, turn_id: crypto.randomUUID(), "x-codex-window-id": `${id}:0` },
    };
    const timeout = AbortSignal.timeout(IMAGE_TIMEOUT_MS);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const res = await fetch(`${(this.cfg.url ?? DEFAULT_BASE).replace(/\/$/, "")}/codex/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        authorization: `Bearer ${tokens.accessToken}`,
        "chatgpt-account-id": tokens.accountId,
        "OpenAI-Beta": "responses=experimental",
        originator: "codex_cli_rs",
        "session-id": id,
        "thread-id": id,
        "x-client-request-id": id,
        "x-codex-window-id": `${id}:0`,
      },
      body: JSON.stringify(body),
      signal: requestSignal,
    });
    this.noteRateLimits(tokens, rateLimitsFromHeaders(res.headers));
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => "");
      if (res.status === 401) void this.accounts.forceRefresh(tokens.ownerId);
      throw new Error(`ChatGPT image generation: HTTP ${res.status}${text ? ` ${redactErrorText(text, [tokens.accessToken], 200)}` : ""}`);
    }

    const parser = new SseParser();
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let image: Record<string, unknown> | undefined;
    let text = "";
    let usage: RequestUsage | undefined;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const event of parser.feed(decoder.decode(value, { stream: true }))) {
          if (event.type === "response.output_text.delta") text += String(event.delta ?? "");
          if (event.type === "response.output_item.done") {
            const item = event.item as Record<string, unknown> | undefined;
            if (item?.type === "image_generation_call" && typeof item.result === "string" && item.result) image = item;
          }
          if (event.type === "response.completed") {
            // The same conversion the translated turns use: `input_tokens` is what the prompt read,
            // `cached_tokens` the part the backend served from its cache.
            const u = (event.response as { usage?: { input_tokens?: number; input_tokens_details?: { cached_tokens?: number }; output_tokens?: number } } | undefined)?.usage;
            if (u) {
              const cached = u.input_tokens_details?.cached_tokens ?? 0;
              usage = { input: (u.input_tokens ?? 0) - cached, cached, output: u.output_tokens ?? 0 };
            }
          }
          if (event.type === "error" || event.type === "response.failed") {
            const error = (event.error ?? (event.response as { error?: unknown } | undefined)?.error) as { message?: unknown } | undefined;
            throw new Error(`ChatGPT image generation: ${String(error?.message ?? "backend error")}`);
          }
        }
      }
    } finally {
      try { await reader.cancel(); } catch { /* already closed */ }
    }
    // A refusal comes back as prose and no image; that prose is the only explanation there is.
    if (!image) throw new Error(`ChatGPT image generation: no image returned${text.trim() ? `: ${text.trim().slice(0, 300)}` : ""}`);
    const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
    return {
      data: Buffer.from(image.result as string, "base64"),
      account: tokens.ownerId,
      ...(borrowedLabelOf(tokens) ?? {}),
      format: str(image.output_format) ?? req.format ?? "png",
      ...(str(image.size) ? { size: str(image.size)! } : {}),
      ...(str(image.quality) ? { quality: str(image.quality)! } : {}),
      ...(str(image.revised_prompt) ? { revisedPrompt: str(image.revised_prompt)! } : {}),
      ...(usage ? { usage } : {}),
    };
  }

  /** One in-flight lookup shared by every caller (the status route and the startup refresh). */
  private rateLimitsInFlight: Promise<Record<string, unknown> | null> | null = null;

  /**
   * Ask the backend for the current quota instead of waiting for a request to carry it in the
   * response headers. Without this, `/api/status` shows the last time GPT traffic flowed — 11
   * hours stale in one measurement (2026-09-20) — and the product's GPT budget read is wrong.
   * Every account is asked, so the dashboard can show each one and an account that is already
   * spent leaves rotation before a turn finds out the hard way. Never throws and never clears a
   * good snapshot; returns the active account's new one, or null when none could be read.
   */
  fetchRateLimits(): Promise<Record<string, unknown> | null> {
    if (this.rateLimitsInFlight) return this.rateLimitsInFlight;
    this.rateLimitsInFlight = this.fetchAllRateLimits().finally(() => {
      this.rateLimitsInFlight = null;
    });
    return this.rateLimitsInFlight;
  }

  private async fetchAllRateLimits(): Promise<Record<string, unknown> | null> {
    const all = await this.accounts.credentials();
    if (all.length === 0) {
      this.log.warn(`chatgpt ${this.name}: rate-limit fetch skipped: no ChatGPT credentials`);
      return null;
    }
    const results = await Promise.all(all.map((c) => this.fetchRateLimitsOnce(c)));
    return results.some(Boolean) ? this.lastRateLimits : null;
  }

  private async fetchRateLimitsOnce(tokens: ChatGptCredential, replayed = false): Promise<Record<string, unknown> | null> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), USAGE_TIMEOUT_MS);
    let res: Response;
    let body: unknown;
    try {
      res = await fetch(`${(this.cfg.url ?? DEFAULT_BASE).replace(/\/$/, "")}${USAGE_PATH}`, {
        method: "GET",
        headers: {
          authorization: `Bearer ${tokens.accessToken}`,
          "chatgpt-account-id": tokens.accountId,
          originator: "codex_cli_rs",
          accept: "application/json",
        },
        signal: ac.signal,
      });
      // Headers do not finish the lookup: the same deadline must bound the JSON body too.
      if (res.ok) body = await res.json().catch(() => null);
    } catch (e) {
      this.log.warn(`chatgpt ${this.name}: rate-limit fetch failed: ${(e as Error).message}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      // A bare 401 here is usually a token that went stale early: one refresh and one replay, and
      // no more — asking again and again with a dead grant is the loop to avoid.
      if (res.status === 401 && !replayed && await this.accounts.forceRefresh(tokens.ownerId)) {
        const fresh = this.accounts.peekCredentials().find((c) => c.ownerId === tokens.ownerId);
        if (fresh) return this.fetchRateLimitsOnce(fresh, true);
      }
      this.log.warn(`chatgpt ${this.name}: rate-limit fetch HTTP ${res.status} (account ${tokens.ownerId.slice(0, 8)})`);
      return null;
    }
    const parsed = rateLimitsFromUsage(body);
    if (!parsed) {
      this.log.warn(`chatgpt ${this.name}: rate-limit fetch returned no primary window`);
      return null;
    }
    this.noteRateLimits(tokens, parsed);
    // The backend's own answer that every window has room ends a usage-limit cooldown early: the
    // limit was reset or the plan topped up, and the account stayed refused until the old reset time
    // otherwise (2026-10-14: credits added at 15:50, still "cooling" until 21:42). Only this asked-for
    // figure does it, never the headers of the 429 that started the cooldown.
    // Under a usage cap "room" means room under the cap, so an account the owner capped stays out.
    if (exhaustedForMs(parsed, this.now(), true, this.currentCap(tokens.ownerId)?.cap) === undefined && this.accounts.peekCredentials().some((c) => c.id === tokens.id && !this.pool.hasUsable(this.name, [c]))) {
      this.pool.clear(this.name, tokens.id);
      this.log.info(`chatgpt ${this.name}: account ${tokens.ownerId.slice(0, 8)} has room again; back in rotation`);
    }
    return parsed;
  }

  /** One in-flight catalogue lookup shared by every caller, and the last good list for an hour. */
  private modelsInFlight: Promise<ProviderModel[] | null> | null = null;
  private modelsCache: { at: number; models: ProviderModel[] } | null = null;
  /**
   * The service tiers each account's own catalogue advertises, per model (catalog.ts): account →
   * when it was read, and slug → tier ids. It is the one thing that says whether Ultrafast can be
   * asked for, and the answer differs by plan and by model: on one provider, a Pro $500 account is
   * served `ultrafast` for GPT-6.2 Astra and a Pro $200 account is not. So a turn's tier is decided
   * with the entry of the account it is actually sent with (`accountTier`), as the Codex CLI decides
   * with the account it is signed in to. A failed read keeps the account's last entry.
   */
  private readonly tiersByAccount = new Map<string, { at: number; byModel: Map<string, string[]> }>();
  /** The one tier read in flight per account. */
  private readonly tiersInFlight = new Map<string, Promise<void>>();
  /** When a turn last started a tier read per account, so a read that keeps failing is not asked for on every turn. */
  private readonly tiersWarmAt = new Map<string, number>();
  /** Account and model pairs already reported as not advertising Ultrafast, since that account's last read: the line is written once. */
  private readonly ultrafastUnadvertised = new Set<string>();
  /** Conversations the backend refused the Ultrafast tier to; they stop asking for it (see `handle`). */
  private readonly ultrafastRefusedByKey = new Set<string>();

  /**
   * Take the tiers the adapter this one replaces read from the catalogue. Saving any setting of
   * the provider rebuilds its adapter (proxy.ts), and without this the first turn after a save
   * went out on Fast while the new adapter's own read was on its way (measured 2026-11-24). The
   * tiers are taken as read long ago, so this adapter still reads each account's catalogue on that
   * account's next turn; and only for the same backend and the same login mode, which are what the
   * answer depends on.
   */
  inheritTiers(previous: ChatGptAdapter): void {
    if (previous.cfg.url !== this.cfg.url || previous.cfg.auth !== this.cfg.auth) return;
    for (const [owner, tiers] of previous.tiersByAccount) this.tiersByAccount.set(owner, { at: 0, byModel: tiers.byModel });
  }

  private rememberUltrafastRefusal(conversation: string): void {
    this.ultrafastRefusedByKey.add(conversation);
    if (this.ultrafastRefusedByKey.size > 500) this.ultrafastRefusedByKey.delete(this.ultrafastRefusedByKey.values().next().value!);
  }

  /**
   * The models this subscription can actually reach, from the backend's own catalogue. Without it
   * a model OpenAI ships is invisible here until a router release names it (gpt-6-sol and gpt-6-luna,
   * 2026-09-23). Never throws; null on any failure, and null
   * rather than [] when parsing yields nothing, so the caller falls back instead of showing nothing.
   */
  fetchModels(): Promise<ProviderModel[] | null> {
    if (this.modelsCache && Date.now() - this.modelsCache.at < MODELS_CACHE_MS) return Promise.resolve(this.modelsCache.models);
    if (this.modelsInFlight) return this.modelsInFlight;
    // A failed refresh keeps the last list it read: an expired catalogue is still closer to the
    // backend than the fallback written into this repo.
    this.modelsInFlight = this.fetchModelsOnce().then((models) => models ?? this.modelsCache?.models ?? null).finally(() => {
      this.modelsInFlight = null;
    });
    return this.modelsInFlight;
  }

  private async fetchModelsOnce(): Promise<ProviderModel[] | null> {
    const tokens = await this.anyCredential();
    if (tokens instanceof Error) {
      this.log.warn(`chatgpt ${this.name}: model-catalog fetch skipped: ${tokens.message}`);
      return null;
    }
    const read = await this.readCatalogue(tokens);
    if (!read) return null;
    const models = parseCodexCatalog(read.body);
    if (models.length === 0) {
      this.log.warn(`chatgpt ${this.name}: model catalog returned no listed models`);
      return null;
    }
    this.modelsCache = { at: Date.now(), models };
    this.noteTiers(tokens.ownerId, read.body);
    // The tiers are each account's own. With Ultrafast on, the other signed-in accounts' catalogues
    // are read too, so a worker pinned to one of them is right from its first turn (`accountTier`).
    if (this.ultrafastOn()) {
      for (const credential of await this.accounts.credentials()) if (credential.ownerId !== tokens.ownerId) this.readTiers(credential);
    }
    // The windows ClaudeRipple reports to Claude Code follow the catalogue from here (windows.ts).
    noteChatgptModelWindows(models);
    return models;
  }

  /** One GET of the catalogue with this account's credential: its body (null when unreadable), or null when it could not be fetched. */
  private async readCatalogue(tokens: ChatGptCredential): Promise<{ body: unknown } | null> {
    const version = codexClientVersion(undefined, await latestCodexVersion());
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), MODELS_TIMEOUT_MS);
    let res: Response;
    let body: unknown;
    try {
      res = await fetch(`${(this.cfg.url ?? DEFAULT_BASE).replace(/\/$/, "")}${MODELS_PATH}?client_version=${encodeURIComponent(version)}`, {
        method: "GET",
        headers: {
          authorization: `Bearer ${tokens.accessToken}`,
          "chatgpt-account-id": tokens.accountId,
          originator: "codex_cli_rs",
          accept: "application/json",
        },
        signal: ac.signal,
      });
      // Keep the original request deadline until the body has finished, not just its headers.
      if (res.ok) body = await res.json().catch(() => null);
    } catch (e) {
      this.log.warn(`chatgpt ${this.name}: model-catalog fetch failed: ${(e as Error).message}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      // The status only: the body can echo the request, and the token rides on it.
      if (res.status === 401) void this.accounts.forceRefresh(tokens.ownerId);
      this.log.warn(`chatgpt ${this.name}: model-catalog fetch HTTP ${res.status}`);
      return null;
    }
    return { body };
  }

  private ultrafastOn(): boolean {
    const ultrafast = ultrafastSwitches(this.cfg);
    return ultrafast.main || ultrafast.subagent;
  }

  /** Keep what one account's catalogue advertises, and say so in the log. */
  private noteTiers(owner: string, body: unknown): void {
    const byModel = parseCodexServiceTiers(body);
    this.tiersByAccount.set(owner, { at: Date.now(), byModel });
    for (const key of this.ultrafastUnadvertised) if (key.startsWith(`${owner}\0`)) this.ultrafastUnadvertised.delete(key);
    const ultrafastModels = [...byModel].filter(([, tiers]) => tiers.includes(ULTRAFAST_TIER)).map(([slug]) => slug);
    // Every tier id seen is named too: with no Ultrafast model, that is what tells a plan without
    // the tier (`priority` alone) from a catalogue whose shape changed (none).
    const tiersSeen = [...new Set([...byModel.values()].flat())];
    this.log.info(`chatgpt ${this.name}: account ${owner.slice(0, 8)}'s catalogue advertises ultrafast for ${ultrafastModels.length > 0 ? ultrafastModels.join(", ") : "no model"} (tiers seen: ${tiersSeen.length > 0 ? tiersSeen.join(", ") : "none"})`);
  }

  /** Read one account's catalogue for its tiers, in the background, one read at a time per account. Never throws. */
  private readTiers(credential: ChatGptCredential): void {
    const owner = credential.ownerId;
    if (this.tiersInFlight.has(owner)) return;
    const read = this.readCatalogue(credential).then((got) => {
      if (!got) return;
      // Judged as the shared read judges it: a catalogue that lists no model is not an answer.
      if (parseCodexCatalog(got.body).length > 0) this.noteTiers(owner, got.body);
      else this.log.warn(`chatgpt ${this.name}: account ${owner.slice(0, 8)}'s model catalog returned no listed models`);
    }).catch(() => undefined).finally(() => this.tiersInFlight.delete(owner));
    this.tiersInFlight.set(owner, read);
  }

  /**
   * The net for an account a turn is about to use: its catalogue is read in the background when it
   * never has been, or not for an hour, at most once a minute. The turn does not wait on it, and
   * goes out on what is known.
   */
  private warmTiers(credential: ChatGptCredential): void {
    const owner = credential.ownerId;
    const known = this.tiersByAccount.get(owner);
    if (known && Date.now() - known.at < MODELS_CACHE_MS) return;
    if (Date.now() - (this.tiersWarmAt.get(owner) ?? 0) < 60_000) return;
    this.tiersWarmAt.set(owner, Date.now());
    this.readTiers(credential);
  }

  /**
   * The tier one turn goes out on with this account: Ultrafast where the account's own catalogue
   * lists it for the model, else the Fast rule (tiers.ts). `noUltrafast` is a conversation the
   * backend already refused the tier to; `ultrafastForce` (config.ts) stands in for a catalogue
   * that does not list it.
   */
  private accountTier(owner: string, model: string, json: AnthropicRequest, subagent: boolean, noUltrafast: boolean): WireTier | undefined {
    const modelTiers = noUltrafast ? [] : this.cfg.ultrafastForce === true ? [ULTRAFAST_TIER] : this.tiersByAccount.get(owner)?.byModel.get(model);
    return chooseServiceTier({ speedFast: json.speed === "fast", subagent, fast: fastSwitches(this.cfg), ultrafast: ultrafastSwitches(this.cfg), modelTiers });
  }

  /** Last measured input per conversation, for the next message_start estimate (start-input.ts). */
  private readonly startInputs = new StartInputs();

  /**
   * The backend's `x-codex-turn-state` per conversation. Every response carries this opaque
   * token and the Codex CLI sends it back on the conversation's next turn (it sits in the
   * binary's request-header list beside `x-codex-installation-id`). Without it the backend
   * answered `cached_tokens: 0` on every turn of a conversation whose prompt_cache_key,
   * instructions, tools and input prefix were byte-identical 3–6s apart (measured 2026-09-20,
   * five turns, GPT-6 Astra) — the same adapter read 93% on 2026-09-13, so the backend began
   * keying cache affinity on this token in between. Keyed on the cache key, which is what a
   * conversation is to us.
   */
  private readonly turnStateByKey = new Map<string, string>();

  /** Troubleshooting aid (provider.debugDump): the failing exchange, secrets excluded (the request carries none). */
  private dump(status: number, anthropic: AnthropicRequest, upstreamReq: unknown, upstreamText: string): void {
    try {
      const dir = path.join(homeDir(), "debug");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `upstream-${new Date().toISOString().replace(/[:.]/g, "-")}-${status}.json`);
      fs.writeFileSync(file, JSON.stringify({ status, upstream: upstreamText, request: upstreamReq, anthropic }, null, 1), { mode: 0o600 });
      const files = fs.readdirSync(dir).filter((f) => f.startsWith("upstream-")).sort();
      for (const f of files.slice(0, Math.max(0, files.length - 60))) fs.rmSync(path.join(dir, f), { force: true });
    } catch (e) {
      this.log.warn(`chatgpt ${this.name}: debug dump failed: ${(e as Error).message}`);
    }
  }

  /**
   * Send one turn, moving to the next account while nothing has reached the client:
   *
   * - 401, or a 403 that reads as a credential refusal: one refresh of that account and a replay;
   *   refused again, the account is quarantined (and marked for sign-in when it is ours).
   * - 429 and 402: the account rests until its window resets, from `retry-after` or the
   *   `x-codex-*` reset the backend reports, and the next account takes the turn.
   * - Any other 403, 5xx, or no connection at all: a short rest, and the next account.
   * - Anything else is the request's fault; another account would refuse it the same way.
   *
   * Each account is tried at most once per turn (a refreshed token is the same account). The
   * caller supplies everything but the credential, and turns a failure into its client's wire.
   */
  async sendToAnAccount(spec: {
    /** Keeps the conversation on its account (the prompt cache lives there). */
    conversation: string | undefined;
    /** The stored account a pinned worker runs on; absent for ordinary turns. */
    accountPin?: string;
    /** Backend path under the base, e.g. `/codex/responses`. */
    path: string;
    method?: string;
    /** The body, or the body for one account: a turn's service tier is that account's (`accountTier`). */
    body?: string | Buffer | ((credential: ChatGptCredential) => string | Buffer);
    signal: AbortSignal;
    /** The request's own headers for this account; the account's credential is laid over them. */
    headers: (credential: ChatGptCredential) => Record<string, string>;
    /**
     * Says a refusal is the request's own doing (a service tier the backend will not serve), not
     * the account's: it is handed back at once, and the account is neither rested nor passed over.
     */
    requestFault?: (status: number, text: string, credential: ChatGptCredential) => boolean;
  }): Promise<SendResult> {
    const tried = new Set<string>();
    const replayed = new Set<string>();
    const refreshed = new Set<string>();
    let last: Extract<SendResult, { kind: "refused" }> | null = null;
    let lastThrown: Error | null = null;
    for (;;) {
      const credential = await this.pick(spec.conversation, tried, spec.accountPin);
      if (credential === "none") return { kind: "no-account" };
      if (credential === null) {
        if (last) return last;
        if (lastThrown) return { kind: "unreachable", error: lastThrown };
        // Every account was already resting when the turn arrived.
        return { kind: "all-resting", ...this.restingNow() };
      }

      const upstreamHeaders = { ...spec.headers(credential), ...credential.headers };
      const body = typeof spec.body === "function" ? spec.body(credential) : spec.body;
      let upstream: Response;
      try {
        // Retried here on the same account, before any status or byte reaches the client, so a
        // relay's hiccup is absorbed inside the turn instead of arriving as an error to retry by hand.
        upstream = await fetchWithRetry(`${(this.cfg.url ?? DEFAULT_BASE).replace(/\/$/, "")}${spec.path}`, {
          method: spec.method ?? "POST",
          headers: upstreamHeaders,
          ...(body !== undefined ? { body } : {}),
          signal: spec.signal,
        }, { log: (line) => this.log.info(`chatgpt ${this.name}: ${line}`) });
      } catch (e) {
        if (spec.signal.aborted) return { kind: "aborted" };
        this.pool.penalise(this.name, credential.id, 0);
        tried.add(credential.ownerId);
        lastThrown = e as Error;
        this.log.info(`chatgpt ${this.name}: account ${credential.ownerId.slice(0, 8)} unreachable (${(e as Error).message}); trying another`);
        continue;
      }

      this.noteRateLimits(credential, rateLimitsFromHeaders(upstream.headers));

      if (upstream.ok && upstream.body) {
        this.pool.succeed(this.name, credential.id);
        this.activeOwner = credential.ownerId;
        return { kind: "ok", upstream, credential };
      }

      const text = await upstream.text().catch(() => "");
      // The workspace id is masked too: the dashboard never shows it, and an echoing error body must not either.
      const safeText = redactErrorText(text, [...credentialHeaderValues(Object.entries(upstreamHeaders)), credential.accountId]);
      const status = upstream.status;
      this.log.warn(`chatgpt ${this.name}: account ${credential.ownerId.slice(0, 8)} answered ${status}: ${safeText.slice(0, 400)}`);
      if (spec.requestFault?.(status, text, credential)) return { kind: "refused", status, text: safeText, headers: upstream.headers, account: credential.ownerId, ...(borrowedLabelOf(credential) ?? {}) };
      const credentialRefused = status === 401 || (status === 403 && looksLikeAuth(text));

      if (credentialRefused) {
        if (!replayed.has(credential.ownerId)) {
          replayed.add(credential.ownerId);
          if (await this.accounts.forceRefresh(credential.ownerId)) {
            refreshed.add(credential.ownerId);
            this.log.info(`chatgpt ${this.name}: account ${credential.ownerId.slice(0, 8)} refreshed after ${status}; replaying`);
            continue;
          }
        } else if (refreshed.has(credential.ownerId) && status === 401) {
          // A token minted a moment ago and refused with a 401 anyway: the account itself is refused.
          // Only a 401 says that — a 403 that merely mentions a token is often about the request, and
          // would otherwise sign every account out in one turn. A refresh that failed to reach
          // OpenAI proves nothing either way and leaves the account alone.
          this.accounts.reject(credential);
        }
      }

      const headerRecord = Object.fromEntries(upstream.headers.entries());
      const snapshot = rateLimitsFromHeaders(upstream.headers);
      const retryHeader = headerRecord["retry-after"] ? retryAfterMs({ "retry-after": headerRecord["retry-after"] }) : undefined;
      // The account was refused, so whatever credits the headers report did not carry it past the window.
      const waitMs = retryHeader ?? exhaustedForMs(snapshot, Date.now(), false) ?? retryAfterMs(headerRecord);
      // A refusal here is a rest, never a pool quarantine: "sign in again" is the store's to say
      // (needsReauth, above), and a quarantine would outlive the new token a sign-in brings.
      const verdict = this.pool.penalise(this.name, credential.id, credentialRefused ? 403 : status, waitMs, text);
      last = { kind: "refused", status, text: safeText, headers: upstream.headers, account: credential.ownerId, ...(borrowedLabelOf(credential) ?? {}), ...(status === 429 && waitMs ? { retryAfterSeconds: Math.ceil(waitMs / 1000) } : {}) };
      if (!verdict.retryable) return last;
      tried.add(credential.ownerId);
    }
  }

  /** Which account issued each turn-state token Codex echoes back, so a moved conversation drops a foreign one. */
  private readonly turnStateIssuer = new Map<string, string>();

  /**
   * Codex's own ChatGPT traffic, passed through unchanged except for the account: Codex already
   * speaks the backend's wire (Responses, `store: false`, its session headers), so the body and its
   * protocol headers go as they are and only `authorization` / `chatgpt-account-id` are chosen here.
   * That is what lets Codex keep working on account 2 when account 1 runs out, without signing out.
   *
   * With no account of ours signed in, or every one of them resting, the caller's own login — the
   * one Codex sent — is used as it is, so pointing Codex here never leaves it worse off.
   */
  async passthrough(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    subPath: string,
    body: Buffer | undefined,
    conversation: string | undefined,
    /**
     * `onCompleted` fires at `response.completed`: Codex hangs up right after it, and that is a finished turn.
     * `onAccount` fires as soon as an account answers, so a turn the client drops mid-stream still names it,
     * and with the borrowed Codex login's name when that is the account (see borrowedLabelOf).
     */
    opts: { bodyEncoded?: boolean; onCompleted?: (outcome: ChatGptOutcome) => void; onAccount?: (ownerId: string, borrowedLabel?: string) => void } = {},
  ): Promise<ChatGptOutcome> {
    const ac = new AbortController();
    const onClose = (): void => ac.abort();
    res.on("close", onClose);
    const forwarded = codexForwardHeaders(req.headers);
    // Codex's body goes out as it came, compressed; a rewritten one does not carry the old encoding.
    if (!opts.bodyEncoded || !body) delete forwarded["content-encoding"];
    const clientTurnState = forwarded["x-codex-turn-state"];
    const method = req.method ?? "POST";
    const sent = await this.sendToAnAccount({
      conversation,
      path: `/codex${subPath}`,
      method,
      ...(body ? { body } : {}),
      signal: ac.signal,
      headers: (credential) => {
        const out = { ...forwarded };
        // A token another account issued means nothing to this one (a conversation that moved).
        const issuer = clientTurnState ? this.turnStateIssuer.get(clientTurnState) : undefined;
        if (clientTurnState && issuer && issuer !== credential.ownerId) delete out["x-codex-turn-state"];
        return out;
      },
    });

    let upstream: Response;
    let owner: string | null = null;
    let ownerBorrowed: { borrowedLabel: string } | undefined;
    if (sent.kind === "ok") {
      upstream = sent.upstream;
      owner = sent.credential.ownerId;
      ownerBorrowed = borrowedLabelOf(sent.credential);
      opts.onAccount?.(owner, ownerBorrowed?.borrowedLabel);
    } else if (sent.kind === "aborted") {
      res.off("close", onClose);
      return { status: 0, bytes: 0, note: "client closed" };
    } else {
      const callerAuth = typeof req.headers.authorization === "string" && typeof req.headers["chatgpt-account-id"] === "string";
      // Out of accounts — none signed in, all resting, or the last one just ran out on this turn.
      const outOfAccounts = sent.kind === "no-account" || sent.kind === "all-resting" || (sent.kind === "refused" && (sent.status === 429 || sent.status === 402));
      if (outOfAccounts && callerAuth) {
        // Codex's own login, exactly as it sent it. Not refreshed or stored: it is Codex's. A turn
        // token one of our accounts issued means nothing to it.
        const callerHeaders = { ...forwarded };
        if (clientTurnState && this.turnStateIssuer.has(clientTurnState)) delete callerHeaders["x-codex-turn-state"];
        try {
          upstream = await fetch(`${(this.cfg.url ?? DEFAULT_BASE).replace(/\/$/, "")}/codex${subPath}`, {
            method,
            headers: { ...callerHeaders, authorization: String(req.headers.authorization), "chatgpt-account-id": String(req.headers["chatgpt-account-id"]) },
            ...(body ? { body } : {}),
            signal: ac.signal,
          });
        } catch (e) {
          res.off("close", onClose);
          if (ac.signal.aborted) return { status: 0, bytes: 0, note: "client closed" };
          return sendOpenAiError(res, 502, "api_error", `ChatGPT backend unreachable: ${(e as Error).message}`, "caller login unreachable");
        }
      } else {
        res.off("close", onClose);
        if (sent.kind === "unreachable") return sendOpenAiError(res, 502, "api_error", `ChatGPT backend unreachable: ${sent.error.message}`, "unreachable");
        if (sent.kind === "no-account") return sendOpenAiError(res, 401, "invalid_request_error", "no ChatGPT account: run `clauderipple login`", "no credentials");
        if (sent.kind === "all-resting") {
          // The shape the backend itself uses, so Codex shows its own "usage limit" message and wait.
          const seconds = sent.backMs ? Math.ceil(sent.backMs / 1000) : undefined;
          if (sent.capped) {
            const when = sent.backMs ? ` The first is usable again ${backAtText(new Date(this.now() + sent.backMs), new Date(this.now()))}.` : "";
            const message = sent.capped === "all"
              ? `Every ChatGPT account signed in to ClaudeRipple has reached the usage cap set for it.${when}`
              : `Every ChatGPT account signed in to ClaudeRipple has reached its usage limit or the usage cap set for it.${when}`;
            // Only when every account waits on a cap is waiting pointless; with one on a short backend
            // rest the client keeps main's headers and retries when that account is back.
            return sendOpenAiError(res, 429, "usage_limit_reached", message, "all accounts at usage cap", seconds, sent.capped === "all" ? { "x-should-retry": "false" } : {});
          }
          return sendOpenAiError(res, 429, "usage_limit_reached", "Every ChatGPT account signed in to ClaudeRipple has reached its usage limit.", "all accounts resting", seconds);
        }
        // The backend's own refusal, as Codex would have seen it without us (secrets masked).
        const text = sent.text || JSON.stringify({ error: { message: `HTTP ${sent.status}` } });
        // A used-up quota (`usage_limit_reached` and its kin) is definite: the client is told so.
        const exhaustion = providerExhaustion(sent.status, sent.text, sent.retryAfterSeconds === undefined ? undefined : sent.retryAfterSeconds * 1000);
        res.writeHead(sent.status, { "content-type": sent.headers.get("content-type") ?? "application/json", ...(sent.retryAfterSeconds ? { "retry-after": String(sent.retryAfterSeconds) } : {}), ...(exhaustion ? exhaustionHeaders(exhaustion) : {}) }).end(text);
        return { status: sent.status, bytes: Buffer.byteLength(text), account: sent.account, ...(sent.borrowedLabel ? { borrowedLabel: sent.borrowedLabel } : {}), note: `upstream ${sent.status}`, exhaustion };
      }
    }

    const issued = upstream.headers.get("x-codex-turn-state");
    if (issued && owner) {
      this.turnStateIssuer.set(issued, owner);
      if (this.turnStateIssuer.size > 1000) this.turnStateIssuer.delete(this.turnStateIssuer.keys().next().value!);
    }
    // Relay status, the protocol headers Codex reads (rate limits, turn state, request ids) and the
    // body byte for byte. The body is read alongside for the request log's token counts.
    const outHeaders: Record<string, string> = {};
    for (const [k, v] of upstream.headers) {
      if (k === "content-type" || k === "cache-control" || k === "retry-after" || k.startsWith("x-codex-") || k.startsWith("openai-") || k === "x-request-id" || k === "x-oai-request-id") outHeaders[k] = v;
    }
    res.writeHead(upstream.status, outHeaders);
    const parser = new SseParser();
    const decoder = new TextDecoder();
    let bytes = 0;
    let usage: RequestUsage | undefined;
    // The backend answers Codex's streaming turns with no content-type at all (measured 2026-09-24),
    // so anything not declared JSON is read as the event stream it is.
    const isSse = !/json/i.test(upstream.headers.get("content-type") ?? "");
    try {
      if (upstream.body) {
        const reader = upstream.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.length;
          if (!res.writableEnded && !res.destroyed) res.write(value);
          if (isSse) {
            for (const ev of parser.feed(decoder.decode(value, { stream: true }))) {
              if (ev.type !== "response.completed") continue;
              const u = (ev.response as { usage?: { input_tokens?: number; input_tokens_details?: { cached_tokens?: number }; output_tokens?: number } } | undefined)?.usage;
              if (u) {
                const cached = u.input_tokens_details?.cached_tokens ?? 0;
                usage = { input: (u.input_tokens ?? 0) - cached, cached, output: u.output_tokens ?? 0 };
              }
              opts.onCompleted?.({ status: upstream.status, bytes, ...(usage ? { usage } : {}), ...(owner ? { account: owner } : {}), ...(ownerBorrowed ?? {}), note: `codex passthrough account=${owner ? owner.slice(0, 8) : "caller"}` });
            }
          }
        }
      }
    } catch (e) {
      if (!ac.signal.aborted) this.log.warn(`chatgpt ${this.name}: codex passthrough interrupted: ${(e as Error).message}`);
      res.destroy();
      return { status: upstream.status, bytes, ...(owner ? { account: owner } : {}), ...(ownerBorrowed ?? {}), note: "stream interrupted" };
    } finally {
      res.off("close", onClose);
    }
    if (!res.writableEnded) res.end();
    return { status: upstream.status, bytes, ...(usage ? { usage } : {}), ...(owner ? { account: owner } : {}), ...(ownerBorrowed ?? {}), note: `codex passthrough account=${owner ? owner.slice(0, 8) : "caller"}` };
  }

  /**
   * The options one turn is translated with. The conversation is the storage (reasoning.ts), so what
   * to replay is read out of the request itself; `carried` is filled in as the input is built and the
   * outcome lands in the request log. `replay: false` is the retry after the backend refused that
   * carrier, and it puts back exactly the request this adapter sent before any of this existed.
   *
   * `subagent` is the one bit about the caller the tier needs: Claude Code names the agent in the
   * `x-claude-code-agent-id` header, and only a subagent's request carries it.
   */
  private responsesOptions(carried: { replayed: number; undecodable: number }, model: string, effort: string | undefined, replay = true, options?: { subagent?: boolean; imageHint?: string; kind?: RequestKind }): TranslateOptions {
    return {
      model,
      effort: effort ?? this.cfg.defaultEffort ?? "high",
      ...promptAdditions(options?.kind ?? "turn", this.cfg, options?.imageHint),
      replay,
      // The envelope names this provider and this model, and the request builder refuses anything
      // else: reasoning outlives the turn that made it, and a conversation moved to another model
      // must not carry the old one's sealed state with it (reasoning.ts).
      env: { p: this.name, m: model },
      // The Fast switches are the provider's own, so the tier is the same however the turn arrived.
      // Ultrafast is not decided here: it depends on the account the turn is sent with (`accountTier`).
      fast: fastSwitches(this.cfg),
      subagent: options?.subagent === true,
      carried,
      log: (line) => this.log.info(`chatgpt ${this.name}: ${line} (${model})`),
    };
  }

  /**
   * Handle a fully-read Messages request. `model`/`effort` already resolved by routing.
   *
   * `options.subagent` says the turn was made inside a subagent, which is what the provider's
   * `fast.subagent` switch is about. `options.imageHint` is how the session makes an image (translate.ts).
   */
  async handle(req: http.IncomingMessage, res: http.ServerResponse, path: string, json: AnthropicRequest, model: string, effort: string | undefined, options?: { subagent?: boolean; imageHint?: string; kind?: RequestKind; accountPin?: string }): Promise<ChatGptOutcome> {
    if (path.startsWith("/v1/messages/count_tokens")) {
      const body = JSON.stringify({ input_tokens: estimateTokens(json) });
      res.writeHead(200, { "content-type": "application/json", "content-length": String(body.length) }).end(body);
      return { status: 200, bytes: body.length, note: "estimated" };
    }

    // Dropping a tool the model was meant to have is worth a line: the alternative to this drop is
    // an empty answer with nothing logged anywhere, which is what made it expensive to find.
    const serverTools = serverToolNames(json.tools);
    if (serverTools.size > 0) this.log.warn(`chatgpt ${this.name}: dropped server tools for ${model}: ${[...serverTools].join(", ")} (Anthropic runs these; this provider cannot)`);

    // A conversation the backend refused the tier to stops asking: it stays on its account, so the
    // answer would be the same on every turn.
    let noUltrafast = this.ultrafastRefusedByKey.has(conversationId(json));
    const subagent = options?.subagent === true;
    const ultrafast = ultrafastSwitches(this.cfg);

    const carried = { replayed: 0, undecodable: 0 };
    // Everything but the tier, which is the account's: see `sendWith`.
    let upstreamReq = toResponsesRequest(json, this.responsesOptions(carried, model, effort, true, options));
    const cacheKey = upstreamReq.prompt_cache_key;
    // What each account was sent this turn. The tier is decided once the account is known, from that
    // account's own catalogue: a worker pinned to another account than the preferred one, and a turn
    // that moves to the next account, each go out on their own account's tier.
    const sentTo = new Map<string, ResponsesRequest>();
    const sendWith = (credential: ChatGptCredential): string => {
      const owner = credential.ownerId;
      if (ultrafast.main || ultrafast.subagent) this.warmTiers(credential);
      const tier = this.accountTier(owner, model, json, subagent, noUltrafast);
      const { service_tier: _tier, ...request } = upstreamReq;
      const sending: ResponsesRequest = tier ? { ...request, service_tier: tier } : request;
      sentTo.set(owner, sending);
      const unadvertised = `${owner}\0${model}`;
      if ((subagent ? ultrafast.subagent : ultrafast.main) && tier !== ULTRAFAST_TIER && !noUltrafast && !this.ultrafastUnadvertised.has(unadvertised)) {
        this.ultrafastUnadvertised.add(unadvertised);
        this.log.info(`chatgpt ${this.name}: ultrafast is on but ${this.tiersByAccount.has(owner) ? `account ${owner.slice(0, 8)}'s catalogue does not advertise it for ${model}` : `account ${owner.slice(0, 8)}'s catalogue has not been read yet`}; sent ${tier ? "fast" : "standard"}`);
      }
      return JSON.stringify(sending);
    };
    /** The request the account that answered (or refused) was sent. */
    const sentFor = (result: SendResult): ResponsesRequest => (result.kind === "ok" ? sentTo.get(result.credential.ownerId) : result.kind === "refused" ? sentTo.get(result.account) : undefined) ?? upstreamReq;
    const startInput = this.startInputs.start(cacheKey, estimateTokens(json));
    const ac = new AbortController();
    const onClose = (): void => ac.abort();
    res.on("close", onClose);

    // One account answers the turn. Which one is decided here, and a refusal before any byte has
    // reached the client moves the same turn to the next account, so the client is answered on its
    // first ask. The conversation stays on the account that answered: moving it costs the cache.
    const ask = (): Promise<SendResult> => this.sendToAnAccount({
      conversation: cacheKey,
      ...(options?.accountPin ? { accountPin: options.accountPin } : {}),
      path: "/codex/responses",
      body: sendWith,
      signal: ac.signal,
      // A refusal of the tier is the request's doing: the account is left alone and the turn is asked again below.
      requestFault: (status, text, credential) => sentTo.get(credential.ownerId)?.service_tier === ULTRAFAST_TIER && refusesServiceTier(status, text),
      headers: (credential) => {
        // Turn state is issued per account; another account's would be meaningless to the backend.
        const turnState = this.turnStateByKey.get(`${credential.ownerId}\0${cacheKey}`);
        return {
          "content-type": "application/json",
          accept: "text/event-stream",
          "OpenAI-Beta": "responses=experimental",
          originator: "codex_cli_rs",
          // The conversation's identity, as the Codex CLI states it. This is what the backend keys
          // the prompt cache on since mid-September 2026 (see `conversationId` in translate.ts).
          "session-id": cacheKey,
          "thread-id": cacheKey,
          "x-client-request-id": cacheKey,
          "x-codex-window-id": `${cacheKey}:0`,
          ...(turnState ? { "x-codex-turn-state": turnState } : {}),
        };
      },
    });
    let sent = await ask();
    // A 4xx that names the service tier is the backend refusing Ultrafast: the account's catalogue
    // changed since it was read, or `ultrafastForce` asked without it. The tier is an optimisation
    // and must never be the reason a turn fails, so the turn is asked once more without it (Fast if
    // that switch is on), and this conversation stops asking. Checked again after the reasoning
    // retry, since the first refusal names only one of the two.
    const withoutUltrafast = async (): Promise<void> => {
      if (sentFor(sent).service_tier !== ULTRAFAST_TIER || sent.kind !== "refused" || !refusesServiceTier(sent.status, sent.text)) return;
      this.log.warn(`chatgpt ${this.name}: upstream ${sent.status} refused the ultrafast tier for ${model}; asking again without it: ${sent.text.slice(0, 200)}`);
      this.rememberUltrafastRefusal(cacheKey);
      noUltrafast = true;
      sent = await ask();
    };
    await withoutUltrafast();
    // A 4xx that names reasoning is the backend refusing the sealed reasoning we replayed — the blob
    // was minted by the model that is no longer answering, or by another account. The summary is
    // worth nothing without it, so the turn is asked once without: replaying is an optimisation and
    // must never be the reason a user's turn fails (reasoning.ts).
    if (carried.replayed > 0 && sent.kind === "refused" && refusesReplayedReasoning(sent.status, sent.text)) {
      this.log.warn(`chatgpt ${this.name}: upstream ${sent.status} refused ${carried.replayed} replayed reasoning item(s) for ${model}; asking again without them: ${sent.text.slice(0, 200)}`);
      upstreamReq = toResponsesRequest(json, this.responsesOptions({ replayed: 0, undecodable: 0 }, model, effort, false, options));
      carried.replayed = 0;
      sent = await ask();
      await withoutUltrafast();
    }
    if (sent.kind !== "ok") {
      res.off("close", onClose);
      if (sent.kind === "aborted") return { status: 0, bytes: 0, note: "client closed" };
      if (sent.kind === "unreachable") {
        const err = anthropicError(502, "api_error", `ChatGPT backend unreachable: ${sent.error.message}`);
        if (!res.headersSent) res.writeHead(err.status, { "content-type": "application/json" }).end(err.body);
        throw sent.error; // let the proxy feed health with the connect error
      }
      let err: { status: number; body: string };
      let retryAfterSeconds: number | undefined;
      let note: string;
      let shouldRetry = true;
      if (sent.kind === "no-account") {
        err = anthropicError(401, "authentication_error", "no ChatGPT credentials: run `clauderipple login`, or sign in to the Codex CLI once");
        note = "no credentials";
      } else if (sent.kind === "all-resting") {
        if (sent.capped) {
          // An owner's usage cap is not a limit that clears on its own within the hour, so the answer
          // says so, gives the date when it is not today, and (when every account is held) tells the client not to retry.
          const when = sent.backMs ? ` The first is usable again ${backAtText(new Date(this.now() + sent.backMs), new Date(this.now()))}.` : "";
          err = anthropicError(429, "rate_limit_error", sent.capped === "all"
            ? `ChatGPT: every signed-in account has reached the usage cap set for it.${when}`
            : `ChatGPT: every signed-in account has reached its usage limit or the usage cap set for it.${when}`);
          // Only when every account waits on a cap; a mixed wait ends with the short backend rest.
          shouldRetry = sent.capped !== "all";
          note = "all accounts at usage cap";
        } else {
          const when = sent.backMs ? ` The first is usable again at ${new Date(Date.now() + sent.backMs).toLocaleTimeString()}.` : "";
          err = anthropicError(429, "rate_limit_error", `ChatGPT: every signed-in account is at its usage limit.${when}`);
          note = "all accounts resting";
        }
        if (sent.backMs) retryAfterSeconds = Math.ceil(sent.backMs / 1000);
      } else {
        err = mapHttpError(sent.status, sent.text);
        retryAfterSeconds = sent.retryAfterSeconds;
        note = `upstream ${sent.status}`;
        if (this.cfg.debugDump) this.dump(sent.status, json, sentFor(sent), sent.text);
      }
      const exhaustion = sent.kind === "refused"
        ? providerExhaustion(sent.status, sent.text, sent.retryAfterSeconds === undefined ? undefined : sent.retryAfterSeconds * 1000)
        : undefined;
      res.writeHead(err.status, { "content-type": "application/json", ...(retryAfterSeconds ? { "retry-after": String(retryAfterSeconds) } : {}), ...(shouldRetry ? {} : { "x-should-retry": "false" }), ...(exhaustion ? exhaustionHeaders(exhaustion) : {}) }).end(err.body);
      return { status: err.status, bytes: err.body.length, note,
        ...(sent.kind === "no-account" ? { upstreamCalled: false as const, refusal: "no-account" as const } : {}),
        ...(sent.kind === "refused" ? { account: sent.account } : {}),
        ...(sent.kind === "refused" && sent.borrowedLabel ? { borrowedLabel: sent.borrowedLabel } : {}),
        ...(sent.kind === "refused" && sentFor(sent).service_tier !== undefined ? { requestedTier: sentFor(sent).service_tier } : {}),
        ...(exhaustion ? { exhaustion } : {}),
      };
    }
    const { upstream, credential } = sent;
    const answered = sentFor(sent);
    const nextTurnState = upstream.headers.get("x-codex-turn-state");
    if (nextTurnState) {
      this.turnStateByKey.set(`${credential.ownerId}\0${cacheKey}`, nextTurnState);
      if (this.turnStateByKey.size > 500) this.turnStateByKey.delete(this.turnStateByKey.keys().next().value!);
    }

    if (this.cfg.debugDump === "all") this.dump(upstream.status, json, answered, "");
    const wantStream = json.stream === true;
    const mapper = new StreamMapper(model, startInput, toolNameRestoreMap(json), this.name);
    const parser = new SseParser();
    let bytes = 0;
    let ping: NodeJS.Timeout | null = null;

    // Keep early rejection as an HTTP error until an actual content block arrives.
    // A 200 followed by an error loses the status Claude uses for overflow recovery.
    let messageSent = false;
    const pendingEvents: ReturnType<StreamMapper["start"]> = [];
    const openStream = (): void => {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    };
    const sendEvents = (events: ReturnType<StreamMapper["start"]>): void => {
      if (!wantStream) return;
      pendingEvents.push(...events);
      if (!res.headersSent) {
        if (mapper.failure?.type === "invalid_request_error") return;
        if (!pendingEvents.some((e) => e.event !== "message_start")) return;
        openStream();
      }
      for (const ev of pendingEvents.splice(0)) {
        const written = write(res, formatSse(ev));
        bytes += written;
        if (ev.event === "message_start" && written > 0) messageSent = true;
      }
    };
    // The hold waits for upstream's first item, which normally follows the request within a second
    // — and an overflow rejection comes before it. Should it not come, the client must still hear
    // something: past this deadline the stream opens with message_start and the pings keep it alive,
    // as they did before the hold.
    let holdDeadline: NodeJS.Timeout | null = null;
    if (wantStream) {
      holdDeadline = setTimeout(() => {
        if (res.headersSent || res.writableEnded || mapper.failure) return;
        openStream();
        for (const ev of [...pendingEvents.splice(0), ...mapper.start()]) {
          const written = write(res, formatSse(ev));
          bytes += written;
          if (ev.event === "message_start" && written > 0) messageSent = true;
        }
      }, streamHold.ms);
      ping = setInterval(() => {
        if (res.headersSent && !res.writableEnded) bytes += write(res, formatSse({ event: "ping", data: { type: "ping" } }));
      }, PING_MS);
    }

    const reader = upstream.body!.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const ev of parser.feed(decoder.decode(value, { stream: true }))) {
          const outEvents = mapper.feed(ev);
          if (mapper.rateLimits && mapper.rateLimits !== this.rateLimitsByAccount.get(credential.ownerId)) this.noteRateLimits(credential, mapper.rateLimits);
          this.startInputs.note(cacheKey, mapper.usage);
          sendEvents(outEvents);
          if (mapper.isFinished) break;
        }
        if (mapper.isFinished) break;
      }
      if (!mapper.isFinished) {
        // Upstream ended without response.completed. This used to be finished as done-with-what-we-
        // have, which gave the client an empty or cut-off turn it accepted as final (gpt-6-astra,
        // 12 empty turns at a median 105s, 2026-09). Overloaded is what Claude Code retries.
        const tail = parser.sawDone
          ? mapper.finish()
          : mapper.fail(`${model}: upstream stream ended before the response completed`, "server_is_overloaded");
        sendEvents(tail);
      }
    } catch (e) {
      if (!ac.signal.aborted) {
        const tail = mapper.fail(`stream interrupted: ${(e as Error).message}`, "server_is_overloaded");
        sendEvents(tail);
      }
    } finally {
      if (ping) clearInterval(ping);
      if (holdDeadline) clearTimeout(holdDeadline);
      res.off("close", onClose);
      try {
        await reader.cancel();
      } catch {
        /* already closed */
      }
    }

    const failure = mapper.failure;
    const failedStatus = failure?.type === "invalid_request_error" ? 400 : failure?.type === "overloaded_error" ? 529 : failure?.type === "rate_limit_error" ? 429 : 502;
    const exhaustion = failure ? providerExhaustion(429, `${failure.code ?? ""} ${failure.message}`, retryAfterMs(Object.fromEntries(upstream.headers))) : undefined;
    if (!wantStream || (failure && !res.headersSent)) {
      // A failed turn is an error here too, not a 200 carrying whatever arrived before it failed.
      const msg = failure ? anthropicError(failedStatus, failure.type, failure.message).body : JSON.stringify(mapper.message());
      res.writeHead(failure ? failedStatus : 200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(msg)), ...(exhaustion && failedStatus === 429 ? exhaustionHeaders(exhaustion) : {}) }).end(msg);
      bytes = msg.length;
    } else if (!res.writableEnded) {
      res.end();
    }
    const u = mapper.usage;
    return {
      // A stream has already sent 200; the record still says the turn failed.
      status: failure ? failedStatus : 200,
      account: credential.ownerId,
      ...(borrowedLabelOf(credential) ?? {}),
      exhaustion,
      bytes,
      note: failure
        ? `${wantStream ? "mid-stream " : ""}${failure.type}: ${failure.message} (in=${u.input_tokens} cached=${u.cache_read_input_tokens} out=${u.output_tokens} replayed=${carried.replayed} reasoning=${mapper.reasoningCount})`
        : `in=${u.input_tokens} cached=${u.cache_read_input_tokens} out=${u.output_tokens} stop=${mapper.stopReason} replayed=${carried.replayed} reasoning=${mapper.reasoningCount}${tierNote(answered.service_tier)}`,
      usage: {
        input: u.input_tokens,
        cached: u.cache_read_input_tokens,
        ...(u.cache_creation_input_tokens > 0 ? { cacheWrite: u.cache_creation_input_tokens } : {}),
        output: u.output_tokens,
      },
      stopReason: mapper.stopReason,
      ...((!wantStream && !failure) || messageSent ? { messageId: mapper.messageId } : {}),
      ...(answered.service_tier !== undefined ? { requestedTier: answered.service_tier } : {}),
      ...(mapper.servedTier !== undefined ? { servedTier: mapper.servedTier } : {}),
    };
  }
}

function write(res: http.ServerResponse, s: string): number {
  if (res.writableEnded || res.destroyed) return 0;
  res.write(s);
  return s.length;
}
