/**
 * Desktop-first create (phase-2 design §A, owner decisions 2026-12-08): a phone `create` of a text-first session,
 * while a Claude app session's mod answers here, starts a real Claude app session through that mod
 * (`mcp__ccd_session__start_session`, measured in experiment 2, commit 9c120592) instead of an SDK session handed to
 * the app later. One writer from the start: the host never also sends the first prompt; start_session carries it.
 *
 * This file is the wire and the in-memory arbitration of the launch offer. What the create waits for, the record it
 * keeps and how the child is bound to its row are in sessions.ts (`createNew`, `launchResult`, `adoptLaunches`).
 *
 *   intent → offered → claimed → started (child app id known) → bound (child CLI id known, one row)
 *                    ↘ declined (the mod said no before any call: today's create path runs instead)
 *            claimed ↘ refused (the app answered that it did not start one) | unknown (nobody can tell)
 *
 * Only an offer that was never claimed, or one the mod declined before claiming, may fall back to today's path: a
 * claimed launch may have started a session, and a second writer for the same message is never traded for that doubt.
 */

/**
 * What a mod announces on its inbox read when it can start a Claude app session for the phone (ModInbox caps). Not
 * `launch`: a mod built before the folder, image and second-settings checks announced that, and one still running after
 * a host-only update must not be offered a launch. Letters only (the router's caps pattern).
 */
export const LAUNCH_CAP = "applaunch";
export const LAUNCH_ID = /^[\w-]{1,100}$/;
/** A Claude app session id as start_session reports it (`session_id: local_…`). */
export const CHILD_APP_ID = /^local_[\w-]{1,94}$/;
/** How long an offer waits for its parent's mod (it reads every 1.5 s) before today's create path runs instead. */
export const LAUNCH_OFFER_MS = 6_000;
/** How long a claimed launch waits for the mod's result before the create is answered as unknown. */
export const LAUNCH_RESULT_MS = 30_000;
/** A first message longer than this goes the existing way: the offer travels in an inbox read. */
export const LAUNCH_PROMPT_MAX = 32_000;
/** How long a started child may take to show its CLI and its first message before the create is said unknown. */
export const LAUNCH_ADOPTION_MS = 60_000;
/** How long the host keeps looking for a started child after that, to follow one that turns up late. */
export const LAUNCH_ADOPTION_GIVE_UP_MS = 10 * 60_000;
/** After the app refused a launch from this parent, its next creates go the existing way for this long. */
export const LAUNCH_REFUSED_COOLDOWN_MS = 10 * 60_000;
/** start_session's title limit ("Under 60 chars"). */
export const LAUNCH_TITLE_MAX = 59;

/**
 * start_session's `background` for a fresh session (it requires at least 80 characters). Neutral product context
 * only: never the parent's conversation. Shown in the Claude app above the person's own words.
 * FIRST DRAFT, not yet through the Korean copy review.
 */
export const LAUNCH_BACKGROUND = "이 세션은 휴대폰의 리플 리모트에서 시작되었습니다. 아래 작업은 사용자가 휴대폰에서 보낸 첫 메시지이며, 대화는 휴대폰과 컴퓨터의 Claude 앱 양쪽에서 이어집니다.";

/** Reviewed copy (2026-12-08, 문구검수_ClaudeRipple_폰새세션). */
export const LAUNCH_REFUSED = "Claude 앱에서 새 세션을 시작하지 못했습니다. 다시 시도해 주세요.";
export const LAUNCH_UNKNOWN = "새 세션이 시작되었는지 알 수 없습니다. Claude 앱에서 새 세션이 생겼는지 확인해 주세요.";
export const LAUNCH_RESTARTED = "새 세션을 시작하기 전에 호스트가 다시 시작되어 세션이 만들어지지 않았습니다. 첫 메시지를 다시 보내 주세요.";
export const DESKTOP_STARTING = "새 세션이 아직 시작되는 중입니다. 잠시 후 다시 시도해 주세요.";
export const LAUNCH_SETTINGS_DIFFER ="새 세션이 요청한 것과 다른 모델이나 추론 강도로 시작되었습니다. Claude 앱에서 확인해 주세요.";

/** Why a mod declined an offer before claiming it (nothing was called). `cwd`: the parent does not run, or did not
 * start, in the folder asked for. `images`: the parent's latest person input carried an image, which the app would
 * hand to the child. */
export const LAUNCH_DECLINES = ["model", "mode", "tool", "session", "invalid", "cwd", "images"] as const;
export type LaunchDecline = typeof LAUNCH_DECLINES[number];
/** `refused`: the app answered that it did not start a session (a deny or a tool error), or the parent's mode or model
 * changed between the claim and the call so the mod called nothing (`changed`). `unknown`: the call threw, or answered with no session id. */
export type LaunchOutcome = "started" | "refused" | "unknown";
export const LAUNCH_REASONS = ["deny", "tool-error", "changed", "threw", "malformed", "late"] as const;
export type LaunchReason = typeof LAUNCH_REASONS[number];

export type LaunchPhase = "offered" | "claimed" | "started" | "bound" | "declined" | "refused" | "unknown";

/** The durable part, kept on the session record (sessions.json) so it survives a host restart. */
export interface LaunchState {
  launchId: string;
  /** The Claude app session (CLI id) whose mod was offered the launch: the parent the app nests the child under. */
  parent: string;
  phase: LaunchPhase;
  at: number;
  /** The person's first message, kept until the child's first user line is matched to it (then dropped). */
  prompt?: string;
  childAppId?: string;
  /** Whether the child was moved to top level (detach_session); false: it stays nested under the parent. Absent: not reported yet. */
  detached?: boolean;
  /** The child's settings as the app reported them right after the start, never the requested ones. */
  actual?: { model?: string; effort?: string; permissionMode?: string };
  reason?: string;
  /** The child's first user line (its start_session prompt) has been shown as the person's message. */
  echoed?: true;
  /** The bound child has been seen running in the app (its process registered): from then on it is any app session. */
  live?: true;
}

/** What the mod reads: everything it needs to make the one call, nothing it must decide on its own. */
export interface LaunchOffer {
  launchId: string;
  /** Raised on each offer; the claim names it, so a claim from a stale read is refused. */
  rev: number;
  /** The parent session the offer is for (its mod's `$.session.id()`). */
  sessionId: string;
  cwd: string;
  title: string;
  prompt: string;
  background: string;
  /** The parent's model (as the app's record spells it) and mode: the mod names both in start_session, and declines when its engine says otherwise. */
  expect: { model?: string; mode?: string };
}

export interface LaunchResultBody { launchId: string; outcome: LaunchOutcome; childId?: string; reason?: LaunchReason; detached?: boolean; model?: string; effort?: string; permissionMode?: string }

const isObject = (raw: unknown): raw is Record<string, unknown> => !!raw && typeof raw === "object" && !Array.isArray(raw);
const setting = (value: unknown): boolean => value === undefined || typeof value === "string" && /^[\w.\-\[\]@:]{1,100}$/.test(value);

/** A mod's claim (or its decline, which claims nothing), as the router and the host's local API both accept it. */
export function validLaunchClaim(raw: unknown): raw is { launchId: string; rev?: number; decline?: LaunchDecline } {
  if (!isObject(raw) || typeof raw.launchId !== "string" || !LAUNCH_ID.test(raw.launchId)) return false;
  if (!Object.keys(raw).every(key => key === "launchId" || key === "rev" || key === "decline")) return false;
  if (raw.rev !== undefined && !(Number.isSafeInteger(raw.rev) && (raw.rev as number) > 0)) return false;
  return raw.decline === undefined || typeof raw.decline === "string" && (LAUNCH_DECLINES as readonly string[]).includes(raw.decline);
}

/** A mod's result for a claimed launch. It may come more than once (sent again, then with the child's settings). */
export function validLaunchResult(raw: unknown): raw is LaunchResultBody {
  if (!isObject(raw) || typeof raw.launchId !== "string" || !LAUNCH_ID.test(raw.launchId)) return false;
  const keys = ["launchId", "outcome", "childId", "reason", "detached", "model", "effort", "permissionMode"];
  if (!Object.keys(raw).every(key => keys.includes(key))) return false;
  if (raw.outcome !== "started" && raw.outcome !== "refused" && raw.outcome !== "unknown") return false;
  if (raw.outcome === "started" ? typeof raw.childId !== "string" || !CHILD_APP_ID.test(raw.childId) : raw.childId !== undefined) return false;
  if (raw.reason !== undefined && !(typeof raw.reason === "string" && (LAUNCH_REASONS as readonly string[]).includes(raw.reason))) return false;
  if (raw.detached !== undefined && typeof raw.detached !== "boolean") return false;
  return setting(raw.model) && setting(raw.effort) && setting(raw.permissionMode);
}

/** A launch that will never have a child here: the app refused it, nobody can tell, or a restart ended it before any offer was claimed. */
export function launchEnded(launch: LaunchState): boolean {
  return launch.phase === "refused" || launch.phase === "unknown" || (launch.phase === "offered" || launch.phase === "declined") && launch.reason === "restarted";
}

/**
 * The phone-facing state of a desktop-first create (SessionSummary.desktopCreate). `starting`: offered or claimed, no
 * child yet. `started`: the app started the child, its first message not yet seen in its transcript. `ready`: the row
 * is the child's and shows that first message. `failed`: the
 * app refused. `unknown`: nobody can tell whether the app started one. `nested`: the child stays under its parent.
 */
export function launchSummary(launch: LaunchState): { phase: "starting" | "started" | "ready" | "failed" | "unknown"; nested?: true } {
  // Bound but its first message not seen in the child's transcript yet: still `started`, never `ready` on the binding alone.
  const phase = launch.phase === "bound" ? launch.echoed ? "ready" : "started" : launch.phase === "started" ? "started" : launch.phase === "unknown" ? "unknown"
    : launch.phase === "refused" || launch.reason === "restarted" ? "failed" : "starting";
  return { phase, ...(launch.detached === false ? { nested: true as const } : {}) };
}

type OfferState ={ offer: LaunchOffer; claimed: boolean; resolve: (state: "claimed" | "declined" | "expired" | "withdrawn") => void; timer: ReturnType<typeof setTimeout> };

/**
 * In-memory arbitration of launch offers, one parent each. The claim callback must make the claim durable before the
 * mod is told it may call (a claim that cannot be saved is refused, and the offer ends as withdrawn: nothing was called).
 */
export class LaunchOffers {
  private offers = new Map<string, OfferState>();
  private revSeq = 0;
  private persist: (offer: LaunchOffer) => boolean;
  private log: (line: string) => void;
  constructor(persist: (offer: LaunchOffer) => boolean, log: (line: string) => void = () => {}) { this.persist = persist; this.log = log; }

  private note(offer: LaunchOffer, what: string): void {
    try { this.log(`[desktop create] ${what} parent=${offer.sessionId.slice(0, 8)} launch=${offer.launchId}`); } catch { /* a log line never fails the offer */ }
  }

  /** Offers a launch to its parent's mod; resolves once it is claimed, declined, withdrawn or `waitMs` passed unclaimed. */
  offer(offer0: Omit<LaunchOffer, "rev">, waitMs: number): Promise<"claimed" | "declined" | "expired" | "withdrawn"> {
    if (this.offers.has(offer0.launchId)) return Promise.resolve("withdrawn");
    const offer: LaunchOffer = { ...offer0, rev: ++this.revSeq };
    this.note(offer, "offer");
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        const state = this.offers.get(offer.launchId);
        if (!state || state.claimed) return;
        this.offers.delete(offer.launchId);
        this.note(offer, "expired");
        resolve("expired");
      }, waitMs);
      timer.unref?.();
      this.offers.set(offer.launchId, { offer, claimed: false, resolve, timer });
    });
  }

  /** The unclaimed offers for this parent session. */
  pending(sessionId: string): LaunchOffer[] {
    return [...this.offers.values()].filter(state => !state.claimed && state.offer.sessionId === sessionId).map(state => ({ ...state.offer, expect: { ...state.offer.expect } }));
  }

  /** The mod takes the offer: true only once, for the offer as last offered, and only once the claim is durable. */
  claim(launchId: string, rev?: number): boolean {
    const state = this.offers.get(launchId);
    if (!state || state.claimed) return false;
    if (rev !== undefined && state.offer.rev !== rev) { this.note(state.offer, `claim superseded rev=${rev}`); return false; }
    clearTimeout(state.timer);
    state.claimed = true;
    let saved = false;
    try { saved = this.persist(state.offer); }
    catch (error) {
      // It may have reached the disk before failing: the mod is told no, so it calls nothing, and the create waits
      // for a result that will not come (unknown), never a second writer.
      this.offers.delete(launchId);
      this.note(state.offer, "claim persist-failed");
      state.resolve("claimed");
      throw error;
    }
    this.offers.delete(launchId);
    if (!saved) { this.note(state.offer, "claim refused"); state.resolve("withdrawn"); return false; }
    this.note(state.offer, "claim ok");
    state.resolve("claimed");
    return true;
  }

  /** The mod said no before claiming: nothing was called, so the create may go the existing way. */
  decline(launchId: string, reason: LaunchDecline, rev?: number): boolean {
    const state = this.offers.get(launchId);
    if (!state || state.claimed || rev !== undefined && state.offer.rev !== rev) return false;
    clearTimeout(state.timer);
    this.offers.delete(launchId);
    this.note(state.offer, `declined reason=${reason}`);
    state.resolve("declined");
    return true;
  }

  close(): void {
    for (const [id, state] of this.offers) {
      clearTimeout(state.timer);
      if (!state.claimed) state.resolve("withdrawn");
      this.offers.delete(id);
    }
  }
}
