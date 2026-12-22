/**
 * What the mod is asked to do. `prompt` (the default, and the only kind before 2026-11) submits
 * `text` as the next turn. `clear` runs the CLI's own /clear in place and reports the new session id
 * (`itemId` is the queued message's id). `abort` stops the session's running turn (`itemId` is random).
 * `command` runs the slash command `command` (its name, no slash) with `text` as its arguments; a mod
 * that predates it would submit the arguments as a prompt, so it is shown only to a mod that said it
 * knows the kind (`listen`'s capabilities, MOD_CAPS). `done` marks the mod's own Claude app session completed in the app's
 * sidebar (the person's "mark done" on the phone); offered only to a mod that announced it.
 */
export type ModKind = "prompt" | "clear" | "abort" | "command" | "done";
export interface ModOffer { sessionId: string; itemId: string; text: string; offeredAt: number; kind?: ModKind; command?: string; /** A prompt the person sent while a turn ran: it enters that turn (`steer` cap). */ steer?: true; /**
   * When the host received the person's request, on this computer's clock. With `steer`: the mod steers the
   * prompt only into a turn that started no later; a turn started after it (the one the person meant ended
   * first) gets an ordinary submit. With `abort`: the mod stops only a turn that started no later; a turn
   * started after the Stop was pressed is not the one the person meant, and the mod reports `no-turn`.
   */ sentAt?: number; /**
   * Set by the inbox on each offer: a later offer of the same item (a Send Now that replaced the queue's own) has a
   * higher one. A mod names it in its claim, so a claim made from an earlier read is refused and the mod reads again.
   */ rev?: number }
/** A permission mode as a mod reads it from its engine (`default`, `bypassPermissions`) and reports it with its inbox read. */
export const MOD_MODE = /^[A-Za-z]{1,30}$/;
/**
 * The items a mod says it still holds, with its inbox read: claimed and not yet answered (in its engine, running, or a
 * result it could not deliver and sends again). Empty when it holds none; a mod that predates it sends no `holding`.
 */
export const MOD_HOLDING = /^(?:[\w-]{1,100}(?:,[\w-]{1,100}){0,19})?$/;
/**
 * A mod that reported its engine's mode this recently is one that reports it: a mode change waits for a read that names
 * it, and a single read without a mode (its engine read failed) does not turn the bridge's answer back into proof.
 */
export const MOD_MODE_RECENT_MS = 30_000;
/** What a mod may say it can do when it reads its inbox. Anything else is ignored. */
/** `applaunch`: it can start a Claude app session for a phone create (desktop-create.ts LAUNCH_CAP); its inbox read then
 * carries `launches`. An older mod's `launch` is ignored like any unknown word: it is offered none. */
export const MOD_CAPS: readonly string[] = ["command", "steer", "applaunch", "done"];
/**
 * Not a capability: the mod adds it to a read it makes only for a Stop, beside an inbox run that is still busy
 * (a steer waiting for the turn's next step, a slow submit hook). Such a read keeps the Stop's route alive but
 * says nothing about whether the mod would take a message now: it takes only an abort.
 */
export const STOPS_ONLY = "stops";
/** `unknown` is the host's own: a command's result window ran out, so nobody knows whether it ran. The mod only reports the other two. */
export type ModOutcome = "submitted" | "failed" | "unknown";
/**
 * Why a mod result failed, as a class (never the engine's words, which may quote the message).
 * `drop:stopped`: the engine refused the submit because a Stop stands in the session and nobody has typed
 * since (a definite non-delivery). `drop:other`: any other refusal (a hook's, a host limit). `threw`: the
 * submit threw, so whether it entered is unknown. `late`: the claim answered too late to submit. `no-turn`:
 * an abort found no running turn. `timeout` is the host's own: no result came in its window. A mod that
 * predates reasons sends none.
 */
export type ModReason = "drop:stopped" | "drop:other" | "threw" | "late" | "no-turn" | "timeout";
export const MOD_REASONS: readonly string[] = ["drop:stopped", "drop:other", "threw", "late", "no-turn"];

/** A mod's claim or result body, as the router and the host's local API both accept it. */
export function validInboxAction(raw: unknown, result: boolean): raw is { itemId: string; rev?: number; claim?: number; outcome?: "submitted" | "failed"; reason?: ModReason } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const body = raw as Record<string, unknown>;
  if (typeof body.itemId !== "string" || !/^[\w-]{1,100}$/.test(body.itemId)) return false;
  // A claim may name the offer's revision (a mod that predates it names none).
  if (!result) return Object.keys(body).every(key => key === "itemId" || key === "rev") && (body.rev === undefined || Number.isSafeInteger(body.rev) && (body.rev as number) > 0);
  // A result may name the claim it answers (the number the host gave in its claim answer): a result for a claim since replaced is refused.
  if (!Object.keys(body).every(key => key === "itemId" || key === "outcome" || key === "reason" || key === "claim")) return false;
  if (body.claim !== undefined && !(Number.isSafeInteger(body.claim) && (body.claim as number) > 0)) return false;
  if (body.outcome !== "submitted" && body.outcome !== "failed") return false;
  return body.reason === undefined || typeof body.reason === "string" && MOD_REASONS.includes(body.reason);
}
/** A slash command may run for minutes (/compact), so its result is waited for longer than a prompt's submit. */
export const COMMAND_RESULT_MS = 15 * 60_000;
/** The mod polls its inbox every 1.5 s; a session it has not polled for this long has no mod. */
export const MOD_CONNECTED_MS = 6_000;
/** Failed messages in a row (a Stop's refusal aside) after which a session's mod is not trusted with the next one. */
export const MOD_UNHEALTHY_AFTER = 3;

type OfferState = { offer: ModOffer; claimed: boolean; /** The number this claim was given (`claimToken`); set once claimed. */ claim?: number; resolve: (state: "claimed" | "withdrawn" | "expired") => void; timer: ReturnType<typeof setTimeout> };

/** In-memory arbitration; the claim callback must persist before the winner is told. */
export class ModInbox {
  private offers = new Map<string, OfferState>();
  private readers = new Set<(offer?: ModOffer) => void>();

  /** A held read is only a wake-up: the caller reads pending again; a withdrawal or revision still wins.
   * Renew at the old heartbeat interval (mode, holding, launches), within the router's 5 s timeout. */
  wait(session: string, stops: boolean, signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      const wake = (offer?: ModOffer): void => {
        if (offer && (offer.sessionId !== session || stops && offer.kind !== "abort")) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        this.readers.delete(wake);
        resolve();
      };
      const cancel = () => wake();
      const timer = setTimeout(cancel, 1500);
      this.readers.add(wake);
      if (signal.aborted) cancel(); else signal.addEventListener("abort", cancel, { once: true });
    });
  }
  /** Session → when its mod's inbox run last read this session's inbox: it takes messages (`listening`). */
  private heard = new Map<string, number>();
  /** Session → when its mod last read the inbox for a Stop alone (STOPS_ONLY), its inbox run busy: it takes a stop only. */
  private stopHeard = new Map<string, number>();
  /** Session → what its mod announced on its last read (an older mod announces nothing). */
  private caps = new Map<string, Set<string>>();
  /**
   * Session → messages (prompts and commands) its mod failed in a row, for any reason but a Stop's refusal
   * (which says nothing about the mod). A delivery clears it, and so does the mod coming back after a gap.
   */
  private failures = new Map<string, number>();
  /**
   * Session → when its mod last did anything here: read the inbox, claimed an offer or reported a result.
   * A mod is back after a gap only when all of that stopped: a submit that took longer than MOD_CONNECTED_MS
   * and then failed, with a poll right after, is the same mod still failing (red team 2026-12-08).
   */
  private active = new Map<string, number>();
  private persist: (offer: ModOffer) => boolean;
  private finish: (offer: ModOffer, outcome: ModOutcome, reason?: ModReason) => void;
  private resultMs: number;
  private commandResultMs: number;
  private onError: (error: unknown) => void;
  private log: (line: string) => void;
  /**
   * Session → the permission mode its mod last read from its engine, numbered in the order reports came (`modeSeq`), so
   * a check can tell a report that came after a change from one that came before it, whatever the clocks say.
   */
  private modes = new Map<string, { mode: string; seq: number; at: number }>();
  private modeSeq = 0;
  /** The last revision given to an offer (ModOffer.rev). */
  private revSeq = 0;
  /**
   * Claimed prompts whose result window ran out (`timeout`), by item id: the mod may still report on them. A steer
   * the engine held past the window enters once the turn ends, and its result must settle the item (`late`).
   */
  private lapsed = new Map<string, { offer: ModOffer; claim?: number }>();
  /** The last number given to a claim: each claim of an item has its own, so a result can say which claim it answers. */
  private claimSeq = 0;
  /**
   * Session → the items its mod said on its last read it still holds (MOD_HOLDING). Absent: the mod (or the router
   * between) predates the report, and a held steer is waited for by the session's turn alone, as before.
   */
  private holding = new Map<string, Set<string>>();
  /**
   * Whether a claimed offer whose result window ran out is still worth waiting for (a steer the engine holds while
   * the session's mod is there and its turn runs): its window starts again rather than ending it. Set by the owner.
   */
  keepWaiting: (offer: ModOffer) => boolean = () => false;
  /** The mod's result for a claimed prompt whose window had already run out (`lapsed`). Set by the owner. */
  late: (offer: ModOffer, outcome: ModOutcome, reason?: ModReason) => void = () => {};
  /** A session's mod reported another permission mode than before (or its first). Set by the owner. */
  modeChanged: (sessionId: string) => void = () => {};
  private modeWaiters = new Set<(sessionId: string) => void>();
  /** Items whose last offer expired unclaimed: their next offers are not logged again until something happens to them. */
  private quiet = new Set<string>();
  /** Two minutes: a slow submit hook reported failed while it still runs would invite a resend (2026-10-27). */
  /** The clock `listen`'s `now` comes from: a claim or a result is dated by it. */
  private clock: () => number;
  constructor(persist: (offer: ModOffer) => boolean, finish: (offer: ModOffer, outcome: ModOutcome, reason?: ModReason) => void, resultMs = 120_000, onError: (error: unknown) => void = console.error, commandResultMs = COMMAND_RESULT_MS, log: (line: string) => void = () => {}, clock: () => number = Date.now) {
    this.persist = persist; this.finish = finish; this.resultMs = resultMs; this.onError = onError; this.commandResultMs = commandResultMs; this.log = log; this.clock = clock;
  }

  /**
   * One line in the host's log per offer, claim and result: the session's id prefix, the item, what
   * happened and why. Never the message: the offer's text and command stay out.
   */
  private note(offer: ModOffer, what: string): void {
    try { this.log(`[mod inbox] ${what} s=${offer.sessionId.slice(0, 8)} item=${offer.itemId} kind=${offer.kind ?? "prompt"}${offer.steer ? " steer=1" : ""}`); } catch { /* a log line never fails the inbox */ }
  }

  /** Sets the timer that ends a claimed offer nobody reported on: a prompt failed, a command unknown (it may still be running). */
  private giveUp(itemId: string, offer: ModOffer): ReturnType<typeof setTimeout> {
    const command = offer.kind === "command";
    return setTimeout(() => {
      try {
        const state = this.offers.get(itemId);
        // A steer the engine still holds behind a running turn is not given up on: that turn may run for an hour, and
        // an item given up on is the person's to send again, which ran it twice once the held one went in (red team 2026-12-08).
        if (state?.claimed && state.offer === offer && offer.steer && this.keepWaiting(offer)) { state.timer = this.giveUp(itemId, offer); return; }
        if ((offer.kind === undefined || offer.kind === "prompt") && state?.claimed) {
          this.lapsed.set(itemId, { offer: state.offer, ...(state.claim !== undefined ? { claim: state.claim } : {}) });
          while (this.lapsed.size > 200) this.lapsed.delete(this.lapsed.keys().next().value!);
        }
        this.result(itemId, command ? "unknown" : "failed", "timeout");
      } catch (error) { this.onError(error); }
    }, command ? this.commandResultMs : this.resultMs);
  }

  offer(offer0: ModOffer, waitMs: number): Promise<"claimed" | "withdrawn" | "expired"> | null {
    if (this.offers.has(offer0.itemId)) return null;
    const offer: ModOffer = { ...offer0, rev: ++this.revSeq };
    if (!this.quiet.has(offer.itemId)) this.note(offer, "offer");
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.offers.delete(offer.itemId);
        // Offered again and again to a mod that does not take it: the first expiry is logged, the repeats are not.
        if (!this.quiet.has(offer.itemId)) {
          this.note(offer, "expired");
          this.quiet.add(offer.itemId);
          while (this.quiet.size > 200) this.quiet.delete(this.quiet.values().next().value!);
        }
        resolve("expired");
      }, waitMs);
      this.offers.set(offer.itemId, { offer, claimed: false, resolve, timer });
      for (const wake of this.readers) wake(offer);
    });
  }

  /** Offers a mod can act on: a kind added after the first mods shipped goes only to one that announced it. */
  pending(sessionId: string): ModOffer[] {
    const caps = this.caps.get(sessionId);
    return [...this.offers.values()]
      .filter(state => !state.claimed && state.offer.sessionId === sessionId && (state.offer.kind !== "command" && state.offer.kind !== "done" || caps?.has(state.offer.kind) === true))
      .map(state => ({ ...state.offer }));
  }

  /** Whether the mod has claimed this offer and not yet reported its result. */
  claimed(itemId: string): boolean {
    return this.offers.get(itemId)?.claimed === true;
  }

  /**
   * The mod read this session's inbox: it is connected to the Claude app session for now. A read marked
   * STOPS_ONLY (its inbox run is busy) keeps it reachable for a stop alone: it does not make the mod one that
   * takes a message now, and does not change what it announced.
   */
  listen(sessionId: string, now: number, caps: readonly string[] = [], mode?: string, holding?: readonly string[]): void {
    const before = this.active.get(sessionId);
    // A read without a mode (its engine served none this once, or an older mod took over) leaves the last report: a mod
    // that reported one within MOD_MODE_RECENT_MS still has a change checked by a read that names it (reportsMode).
    if (mode !== undefined && MOD_MODE.test(mode)) {
      const changed = this.modes.get(sessionId)?.mode !== mode;
      this.modes.set(sessionId, { mode, seq: ++this.modeSeq, at: now });
      for (const heard of [...this.modeWaiters]) heard(sessionId);
      if (changed) this.modeChanged(sessionId);
    }
    if (holding === undefined) this.holding.delete(sessionId);
    else this.holding.set(sessionId, new Set(holding));
    // A mod back after a gap in everything it does here (its CLI or the mod restarted) starts with a clean record.
    if (before !== undefined && now - before > MOD_CONNECTED_MS) this.failures.delete(sessionId);
    this.active.set(sessionId, Math.max(before ?? now, now));
    if (caps.includes(STOPS_ONLY)) this.stopHeard.set(sessionId, now);
    else {
      this.heard.set(sessionId, now);
      this.caps.set(sessionId, new Set(caps.filter(cap => MOD_CAPS.includes(cap))));
    }
    while (this.active.size > 200) {
      const oldest = this.active.keys().next().value!;
      this.heard.delete(oldest); this.stopHeard.delete(oldest); this.caps.delete(oldest); this.failures.delete(oldest); this.modes.delete(oldest); this.holding.delete(oldest); this.active.delete(oldest);
    }
  }

  /**
   * Whether the session's mod said on its last read that it still holds `itemId` (claimed, not yet answered). Undefined
   * when it does not report what it holds (it, or the router between, predates the report).
   */
  holds(sessionId: string, itemId: string): boolean | undefined {
    return this.holding.get(sessionId)?.has(itemId);
  }

  /** The mod claimed or reported on one of this session's offers: it is still there, whether or not it polled meanwhile. */
  private touch(sessionId: string): void {
    if (this.active.has(sessionId)) this.active.set(sessionId, Math.max(this.active.get(sessionId) ?? 0, this.clock()));
  }

  /** The sessions whose mod's inbox run read its inbox within MOD_CONNECTED_MS (`listening`), oldest read first. */
  listeners(now: number): string[] {
    return [...this.heard].filter(([, at]) => now - at <= MOD_CONNECTED_MS).map(([session]) => session);
  }

  /** Whether the session's mod's inbox run has read its inbox within MOD_CONNECTED_MS, healthy or not: it takes a message now. */
  listening(sessionId: string, now: number): boolean {
    const at = this.heard.get(sessionId);
    return at !== undefined && now - at <= MOD_CONNECTED_MS;
  }

  /** Whether the session's mod is there at all: its inbox run, or a read for a Stop beside a busy run, within MOD_CONNECTED_MS. It can take a stop. */
  present(sessionId: string, now: number): boolean {
    const at = this.stopHeard.get(sessionId);
    return this.listening(sessionId, now) || at !== undefined && now - at <= MOD_CONNECTED_MS;
  }

  /**
   * The session's mod is there but its inbox run is busy (only its reads for a Stop come): a message offered
   * now would not be claimed until that run is free, so it waits rather than expiring into a failure.
   */
  busy(sessionId: string, now: number): boolean {
    return this.present(sessionId, now) && !this.listening(sessionId, now);
  }

  /**
   * Whether the session's mod reports its engine's permission mode: a read carried one within MOD_MODE_RECENT_MS, so a
   * mode change waits for one that names it. A mod that predates the report, or one silent about it that long, reports none.
   */
  reportsMode(sessionId: string, now: number): boolean {
    const report = this.modes.get(sessionId);
    return report !== undefined && now - report.at <= MOD_MODE_RECENT_MS;
  }

  /** The permission mode the session's mod last reported, whenever that was. */
  lastMode(sessionId: string): string | undefined {
    return this.modes.get(sessionId)?.mode;
  }

  /** The session's last mode report and when it came, to be weighed against what else says the mode (Sessions.modeInForce). */
  modeReport(sessionId: string): { mode: string; at: number } | undefined {
    const report = this.modes.get(sessionId);
    return report && { mode: report.mode, at: report.at };
  }

  /** Where mode reports stand now: a report numbered past this one came after this moment. */
  modeMark(): number {
    return this.modeSeq;
  }

  /**
   * The session's permission mode as its mod reports it after `mark`: `want` as soon as a report says so, otherwise
   * the last report that came within `ms` (a report in flight as the change landed may still name the old mode), or
   * undefined when none came.
   */
  readMode(sessionId: string, mark: number, want: string, ms: number): Promise<string | undefined> {
    return new Promise(resolve => {
      let latest: string | undefined;
      const done = (mode: string | undefined): void => { clearTimeout(timer); this.modeWaiters.delete(heard); resolve(mode); };
      const heard = (session: string): void => {
        const report = this.modes.get(session);
        if (session !== sessionId || !report || report.seq <= mark) return;
        latest = report.mode;
        if (latest === want) done(latest);
      };
      const timer = setTimeout(() => done(latest), ms);
      this.modeWaiters.add(heard);
      heard(sessionId);
    });
  }

  /** The session's mod failed MOD_UNHEALTHY_AFTER messages in a row: nothing more is handed to it on its own. */
  unhealthy(sessionId: string): boolean {
    return (this.failures.get(sessionId) ?? 0) >= MOD_UNHEALTHY_AFTER;
  }

  /** Whether the session's mod answers now and is not failing every message: a polling mod that drops them all is no connection. */
  connected(sessionId: string, now: number): boolean {
    return this.listening(sessionId, now) && !this.unhealthy(sessionId);
  }

  /** Whether the session's mod is there (healthy or not, its inbox run free or busy) and announced `cap` on its last inbox read. */
  supports(sessionId: string, cap: string, now: number): boolean {
    return this.present(sessionId, now) && this.caps.get(sessionId)?.has(cap) === true;
  }

  /** A message's result counts toward the session's mod health; a stop, a clear and a Stop's refusal do not. */
  private count(offer: ModOffer, outcome: ModOutcome, reason?: ModReason): void {
    if (offer.kind === "abort" || offer.kind === "clear" || offer.kind === "done" || reason === "drop:stopped") return;
    if (outcome === "submitted") { this.failures.delete(offer.sessionId); return; }
    const failed = (this.failures.get(offer.sessionId) ?? 0) + 1;
    this.failures.set(offer.sessionId, failed);
    if (failed === MOD_UNHEALTHY_AFTER) this.note(offer, `unhealthy after ${failed} failures in a row`);
  }

  /**
   * The mod takes an offer. With `rev` it names the offer it read: a claim for an offer since replaced (a Send Now
   * offered the item again, dated and marked anew) is refused, and the mod's next read finds the new one.
   */
  claim(itemId: string, rev?: number): boolean {
    const state = this.offers.get(itemId);
    if (!state || state.claimed) return false;
    if (rev !== undefined && state.offer.rev !== rev) { this.note(state.offer, `claim superseded rev=${rev}`); return false; }
    state.claimed = true;
    state.claim = ++this.claimSeq;
    clearTimeout(state.timer);
    this.quiet.delete(itemId);
    this.touch(state.offer.sessionId);
    try {
      if (!this.persist(state.offer)) {
        state.claimed = false;
        delete state.claim;
        this.offers.delete(itemId);
        this.note(state.offer, "claim refused");
        state.resolve("withdrawn");
        return false;
      }
    } catch (error) {
      this.note(state.offer, "claim persist-failed");
      // Persistence may have reached disk before failing: never fall back to a second writer.
      state.timer = this.giveUp(itemId, state.offer);
      state.resolve("claimed");
      throw error;
    }
    state.timer = this.giveUp(itemId, state.offer);
    this.note(state.offer, "claim ok");
    state.resolve("claimed");
    return true;
  }

  /**
   * The number the item's current claim was given, told to the mod in the claim's answer. Its result may echo it: a
   * result for an earlier claim of the same item (the mod sends an unsent result again, and the item was offered and
   * claimed anew meanwhile) is then refused rather than settling the new claim. Undefined when the item is not claimed.
   */
  claimToken(itemId: string): number | undefined {
    const state = this.offers.get(itemId);
    return state?.claimed ? state.claim : undefined;
  }

  withdraw(itemId: string): boolean {
    const state = this.offers.get(itemId);
    if (!state || state.claimed) return false;
    clearTimeout(state.timer);
    this.offers.delete(itemId);
    this.quiet.delete(itemId);
    state.resolve("withdrawn");
    return true;
  }

  /**
   * The claimed offer's outcome; `reason` says why a failure failed (a mod that predates reasons gives none). With
   * `claim` the result answers that claim alone: one for a claim since replaced changes nothing (a mod that predates
   * claim numbers names none, and its result answers the item's current claim, as before).
   */
  result(itemId: string, outcome: ModOutcome, reason?: ModReason, claim?: number): boolean {
    const state = this.offers.get(itemId);
    if (claim !== undefined && !(state?.claimed && state.claim === claim)) {
      // Not the current claim: only the claim given up on (`lapsed`) may still be answered, by that claim's own number.
      if (this.lapsed.get(itemId)?.claim === claim) return this.lateResult(itemId, outcome, reason);
      if (state?.claimed) this.note(state.offer, `result for an earlier claim ignored claim=${claim}`);
      return false;
    }
    if (!state?.claimed) return reason === "timeout" ? false : this.lateResult(itemId, outcome, reason);
    if (reason !== "timeout") this.lapsed.delete(itemId);
    // `timeout` is the host's own (giveUp): no word from the mod.
    if (reason !== "timeout") this.touch(state.offer.sessionId);
    // A message's result comes from the mod's inbox run as it moves on to the next read (a command's, from beside a
    // run that kept polling): the run is free again, so what came in behind a long steer is offered at once.
    if (reason !== "timeout" && state.offer.kind !== "abort" && this.heard.has(state.offer.sessionId)) this.heard.set(state.offer.sessionId, Math.max(this.heard.get(state.offer.sessionId)!, this.clock()));
    this.note(state.offer, `result outcome=${outcome}${reason ? ` reason=${reason}` : outcome === "submitted" ? "" : " reason=unreported"}`);
    this.count(state.offer, outcome, reason);
    this.finish(state.offer, outcome, reason);
    clearTimeout(state.timer);
    this.offers.delete(itemId);
    return true;
  }

  /** The mod's result for a prompt given up on (`lapsed`): it still settles the item, once. */
  private lateResult(itemId: string, outcome: ModOutcome, reason?: ModReason): boolean {
    const lapsed = this.lapsed.get(itemId);
    if (!lapsed) return false;
    this.lapsed.delete(itemId);
    this.touch(lapsed.offer.sessionId);
    this.note(lapsed.offer, `late result outcome=${outcome}${reason ? ` reason=${reason}` : outcome === "submitted" ? "" : " reason=unreported"}`);
    // Its timeout already counted it as a failure: a late failure is the same delivery, never a second one (a false
    // mod_unhealthy). A late delivery still clears the record, as any delivery does.
    if (outcome === "submitted") this.count(lapsed.offer, outcome, reason);
    this.late(lapsed.offer, outcome, reason);
    return true;
  }

  close(): void {
    for (const wake of this.readers) wake();
    for (const [id, state] of this.offers) {
      clearTimeout(state.timer);
      if (!state.claimed) state.resolve("withdrawn");
      this.offers.delete(id);
    }
  }
}
