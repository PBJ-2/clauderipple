// The live agy processes of one Antigravity agent provider, one per conversation, and the per-
// conversation lock (ARCHITECTURE §4d-iii). A conversation's process stays warm between turns for
// ten minutes, at most eight idle at once; past that its session is closed (still resumable) and the
// next turn reopens it from the binding. A process whose `agy` binary was replaced (agy updated itself)
// is closed as soon as it is idle and never handed another turn (`checkBinaries`, `take`, `done`); so is
// one signed in to an account agy is no longer signed in to (login.ts, `AgyLogin`).

import type { AgySession } from "./session.ts";
import { AgyLogin } from "./login.ts";
import type { BindingStore } from "./bindings.ts";
import type { AgyTurnInfo } from "../../restart-wait.ts";

/** `binaryCheckMs`: how often the live processes are checked for an `agy` replaced under them (default 30 s; 0 never). */
export type PoolTimings = { idleMs: number; maxIdle: number; binaryCheckMs?: number };

/** How often, by default, the pool looks whether agy updated itself under its live processes. */
export const BINARY_CHECK_MS = 30_000;

/** The longest a reopen waits for the conversation's previous process to exit (`AgyPool.exited`): a close's SIGKILL comes within 3 s. */
export const EXIT_WAIT_MS = 5_000;

/** The longest a turn waits for a sign-in change to be told apart from a token refresh (`AgyPool.loginSettled`): the probe takes about 3.5 s. */
export const LOGIN_WAIT_MS = 6_000;

export type Lock = { release(): void };

/**
 * The conversation's previous turn still holds it after the wait: its agy may still be working, so
 * no second run of the conversation is started beside it (two side-effecting runs in one folder).
 */
export class AgyBusy extends Error {}

/**
 * A turn suspended on one of the router's cards, its conversation still locked: agy's question waiting
 * for the person's answer in Claude Code's question card, or agy's task list waiting for Claude Code to
 * run its task card (the adapter's `PendingQuestion`). `toolUseId` is the card's last call, `ids` all
 * of them. `abandon` withdraws the card and settles the turn: the person moved on, its deadline passed,
 * or the router stops.
 */
export type QuestionWait = {
  readonly toolUseId: string;
  readonly ids: readonly string[];
  /**
   * A turn whose client left while the person had a message queued (§4d-iii "Steering"): agy keeps
   * working for a short grace, waiting for Claude Code's "send now" resend, and no card is out.
   */
  readonly held?: true;
  /** A steer point (§4d-iii "Steering"): the mod's do-nothing tool, which no person answers; a Stop withdraws it at once. */
  readonly steerPoint?: true;
  /**
   * A task card (agy's task list as Claude Code's or the app's task tools), which runs without the
   * person and whose result agy never waits on; `listOnly` when it is the app's `update_plan`, progress
   * only (§4d-iii "Task list").
   */
  readonly task?: true;
  readonly listOnly?: true;
  /** The app's `SendUserFile` with the images of agy's finished answer: no one answers it, and agy's prompt is over. */
  readonly images?: true;
  /** agy's workers as Claude Code's own `Agent` calls (workers.ts `launchRequest`): Claude Code answers them at once. */
  readonly launch?: true;
  /** Pause this automatic card's wait while Claude Code summarizes instead of sending its result. */
  pauseForSummary?(): () => void;
  /**
   * The summary Claude Code was given while this card was out (written in a throwaway session), by what it
   * summarised (`key`, a hash of the exact summary prompt): the same compaction again during the same card gets it again, agy not run, so one
   * card-held period makes one summary and leaves agy one owed `/compact` (2026-12-15/16, TabRipple).
   */
  summary?: { key: string; text: string };
  /** The mod's id of the Claude Code turn the card went out in, when the mod reported one (`AgentRequest.turnId`). */
  readonly turnId?: string;
  abandon(reason: string, acknowledge: boolean): Promise<void>;
};

/**
 * The mod's word that the person sent a message while the conversation's agy turn runs (Claude Code
 * queues it until a tool result): `at`, when the last came; `count`, how many came this turn (each
 * signal's number); `covered`, how many of them a delivered steer answered; `listener`, the running
 * prompt's, which opens a steer point for a signal not yet covered; `turnId`, the Claude Code turn the
 * last signal named. Kept until the turn ends or the person stops it.
 */
type SteerSignal = { at: number; count: number; covered: number; turnId?: string; listener?: ((count: number) => void) | undefined };

/**
 * A conversation's Claude Code task list as the router last set it with TaskCreate / TaskUpdate: agy's
 * entries by their key (the title; a repeated title's later entries are `title` `\0` `n`, made once and
 * never renumbered; cards.ts `matchEntries`), the id Claude Code gave each, and the status last set.
 */
export type TaskBook = Map<string, { id?: string; status: "pending" | "in_progress" | "completed" }>;

/**
 * What became of a question card's answer once agy took it (the adapter's turn records it): still
 * running, answered by another card (`next`), done with the reply it got, or cut. A retry of the
 * request that brought the answer is answered from this, never handed to agy again.
 */
export type AnsweredCard = (
  | { kind: "running"; changed: Promise<void> }
  | { kind: "asked"; next: string }
  /** `handback`: a worker turn's report, which went out as its `SubagentHandback` call and goes out so again. */
  | { kind: "done"; text: string; usage: { input: number; output: number; cached: number }; handback?: string }
  | { kind: "cut"; reason: string }
  /**
   * The turn failed on the router's side (agy silent past the watchdog, agy's process lost) after agy took
   * it in and started work: Claude Code's resend of the same request continues the same agy session, told
   * what already ran (`Binding.resend`), instead of a 409 (2026-12-15, TabRipple: the owner had to write again).
   */
  | { kind: "resumable"; reason: string }
) & {
  /** When agy took it in, or (settled) when its turn ended: a request resent long after is no retry (`retryWindowMs`). */
  at?: number;
};

export class AgyPool {
  readonly store: BindingStore;
  private readonly timings: PoolTimings;
  private readonly warn: (message: string) => void;
  /** Conversation key → its live session, idle or serving a turn. */
  private readonly lives = new Map<string, AgySession>();
  /** Idle sessions' expiry timers, in the order they went idle (the eviction order). */
  private readonly idle = new Map<string, NodeJS.Timeout>();
  /** Sessions serving a turn: never closed from under it. */
  private readonly busy = new Set<AgySession>();
  /** Sessions of no conversation (a compaction, a turn without identity): closed with the pool. */
  private readonly loose = new Set<AgySession>();
  private readonly locks = new Map<string, Promise<void>>();
  private closed = false;
  /** The turns running now, from their lock to their end: what a graceful restart waits for (restart-wait.ts). */
  readonly turns = new Set<AgyTurnInfo>();
  /** Turns waiting for the person's answer to agy's question, by conversation key. */
  readonly questions = new Map<string, QuestionWait>();
  /** The question cards agy took an answer for in each conversation's current or last turn, by conversation key, then card id. */
  readonly answered = new Map<string, Map<string, AnsweredCard>>();
  /** Each conversation's Claude Code task list as TaskCreate / TaskUpdate set it, by conversation key (kept while the router runs). */
  readonly taskBooks = new Map<string, TaskBook>();
  /**
   * Conversations whose desktop-app task list (`update_plan`) the app has taken once, by conversation
   * key (kept while the router runs): their next list's `scope` is `continuation`, not `first_task`.
   */
  readonly planShown = new Set<string>();
  /**
   * The images each conversation's answers handed to the app (`SendUserFile`), by path, with the size and
   * time they had then (kept while the router runs): one is handed again only once it changed.
   */
  readonly filesShown = new Map<string, Map<string, string>>();
  /**
   * Conversations Claude Code compacted while their agy turn held the session (a task card out), so the
   * summary was written in a throwaway session and agy's own context was not compacted, by conversation
   * key (kept while the router runs). Until agy's own `/compact` runs in that session (at the end of the
   * turn that continues it), Claude Code is told the size of what it sent, not agy's (§4d-iii "Compaction").
   */
  readonly compactOwed = new Set<string>();
  /** The mod's steer signals for conversations whose turn runs, by conversation key. */
  private readonly steers = new Map<string, SteerSignal>();
  /** The Claude Code turn each conversation's running main turn belongs to (`steerTurn`), by conversation key. */
  private readonly turnIds = new Map<string, string>();

  /**
   * The person sent a message while the conversation's turn runs (the mod's `POST /api/agy-steer`): the
   * running prompt opens a steer point for it now, or as soon as it listens. Nothing when no turn of
   * the conversation runs: Claude Code then sends the message as a turn of its own.
   */
  steerSignal(key: string, turnId?: string): boolean {
    if (!this.locks.has(key)) return false;
    // A signal naming another Claude Code turn than the one running is late: the mod posts it without
    // waiting, so one sent at the end of the last turn may arrive once the next has begun, and would open
    // a steer point there for a message that turn never queued (red-team round 2, 2026-12-11). A signal
    // or a turn whose id is unknown (an older mod) counts as before.
    const running = this.turnIds.get(key);
    if (turnId !== undefined && running !== undefined && running !== turnId) return false;
    const signal = this.steers.get(key) ?? { at: 0, count: 0, covered: 0 };
    signal.at = Date.now();
    signal.count++;
    if (turnId !== undefined) signal.turnId = turnId;
    this.steers.set(key, signal);
    signal.listener?.(signal.count);
    return true;
  }

  /**
   * The running prompt listens for steer signals: `listener` is called with each one's number (and at
   * once for the newest, when some are not yet covered). Returns how to stop listening.
   */
  steerListen(key: string, listener: (count: number) => void): () => void {
    const signal = this.steers.get(key) ?? { at: 0, count: 0, covered: 0 };
    this.steers.set(key, signal);
    signal.listener = listener;
    if (signal.count > signal.covered) listener(signal.count);
    return () => { if (signal.listener === listener) signal.listener = undefined; };
  }

  /** How many signals came during the conversation's running turn. */
  steerCount(key: string): number {
    return this.steers.get(key)?.count ?? 0;
  }

  /** How many of them a delivered steer answered: a signal numbered above this still opens a steer point. */
  steerCovered(key: string): number {
    return this.steers.get(key)?.covered ?? 0;
  }

  /**
   * A steer was delivered from a request whose response ended when `upTo` signals had come: Claude Code
   * handed over every message queued by then. A later one may not be in it and still opens a point.
   */
  steerCover(key: string, upTo: number): void {
    const signal = this.steers.get(key);
    if (signal) signal.covered = Math.max(signal.covered, upTo);
  }

  /** Whether the person queued a message during the conversation's running turn (a "send now" may follow). */
  steered(key: string): boolean {
    return this.steers.has(key) && this.steers.get(key)!.at > 0;
  }

  /** The Claude Code turn the conversation's running main turn belongs to, as the mod named it (`AgentRequest.turnId`). */
  steerTurn(key: string, turnId: string | undefined): void {
    if (turnId === undefined) this.turnIds.delete(key);
    else this.turnIds.set(key, turnId);
  }

  /** The turn ended: its signals go with it. */
  steerClear(key: string): void {
    this.steers.delete(key);
    this.turnIds.delete(key);
  }

  /**
   * The person stopped the turn (Esc, the phone's Stop): no "send now" is coming, so a turn held for one
   * is let go at once (its agy cancelled), and the signals are forgotten. So is a turn whose steer point
   * is out, waiting for a result Claude Code no longer sends: agy is cancelled now, not at the point's
   * deadline, and the conversation as Claude Code holds it continues the session (as at that deadline).
   * Any other card agy's turn waits behind (its task list, a question, a plan, a permission, a relayed
   * call) is withdrawn the same way: with Claude, a stop ends the turn whatever is on screen, so agy's
   * prompt and its workers are cancelled now, not left working behind the card until its deadline.
   *
   * `turnId`: the Claude Code turn the person stopped, as the mod names it. A card that went out in
   * another turn is left alone, and so are the signals: the mod sends the stop without waiting, so it
   * may arrive after the next turn has begun and put out a card of its own (red-team 2026-12-11). A
   * stop naming no turn (an older mod), or a card whose turn is unknown, is handled as before.
   */
  steerStop(key: string, turnId?: string): Promise<void> | undefined {
    const open = this.questions.get(key);
    const running = open?.turnId ?? this.turnIds.get(key) ?? this.steers.get(key)?.turnId;
    if (turnId !== undefined && running !== undefined && running !== turnId) return undefined;
    this.steers.delete(key);
    if (open?.held) return open.abandon("the person stopped the turn", false);
    if (open) return open.abandon("the person stopped the turn", true);
    return undefined;
  }

  /**
   * Withdraw the open question card `toolUseId`, whose answer went to another model (the person
   * switched models while it was open): its turn settles at once instead of at the card's deadline, and
   * the record stays interrupted. Undefined when no turn of this pool waits on that card.
   */
  withdrawQuestion(toolUseId: string, reason: string): Promise<void> | undefined {
    for (const question of this.questions.values()) if (question.ids.includes(toolUseId)) return question.abandon(reason, false);
    return undefined;
  }

  /** Watches agy's sign-in while the pool holds a process (login.ts); null: never. */
  private readonly login: AgyLogin | null;

  constructor(store: BindingStore, timings: PoolTimings, warn: (message: string) => void = () => {}, login: AgyLogin | null = new AgyLogin()) {
    this.store = store;
    this.timings = timings;
    this.warn = warn;
    this.login = login;
  }

  /**
   * Why `session` must not serve another turn: its agy binary was replaced (`AgySession.outdated`), or
   * agy is signed in to another account than the one it started with (`AgyLogin.stale`, a confirmed
   * switch only). `login` says which. The adapter rechecks it after `configure` (the process may have
   * been set up across a switch or a replacement).
   */
  stale(session: AgySession): { reason: string; login: boolean } | undefined {
    const binary = session.outdated();
    if (binary) return { reason: binary, login: false };
    const login = this.login?.stale(session);
    return login ? { reason: login, login: true } : undefined;
  }

  /**
   * Wait (at most `maxMs`) for a sign-in change that is being told apart from a token refresh, before a
   * turn is handed a warm process (`take`): no wait when nothing is pending, and a timeout hands the turn
   * on as it is. Nothing is retired for a pending check, so a refresh never costs a process.
   */
  loginSettled(maxMs = LOGIN_WAIT_MS): Promise<void> {
    return this.login ? this.login.whenChecked(maxMs) : Promise.resolve();
  }

  /** A process is live: watch agy's sign-in (event-driven, login.ts). */
  private watchLogin(session: AgySession): void {
    if (this.closed || !this.login || !session.cli) return;
    this.login.arm({ cli: session.cli, env: session.env }, () => { if (!this.closed) this.checkBinaries(); });
  }

  /** No process left: nothing to retire, so agy's sign-in is no longer watched. */
  private quiet(): void {
    if (!this.lives.size && !this.loose.size && !this.busy.size) this.login?.disarm();
  }

  /**
   * One turn at a time per conversation. A second request waits for the first (a client's retry
   * after a disconnect, while the first settles); after `waitMs` it fails with `AgyBusy`. It used to
   * go ahead in a fresh session with replay, which ran the conversation twice at once while the
   * first agy was still working (2026-12-09 review).
   */
  async lock(key: string, signal: AbortSignal, waitMs: number): Promise<Lock> {
    const started = Date.now();
    for (;;) {
      const held = this.locks.get(key);
      if (!held) break;
      const remaining = waitMs - (Date.now() - started);
      if (remaining <= 0) throw new AgyBusy(`The previous turn of this conversation is still running on Antigravity after ${Math.round(waitMs / 1000)} s.`);
      let timer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;
      try {
        await Promise.race([
          held,
          new Promise<void>((resolve) => { timer = setTimeout(resolve, remaining); }),
          new Promise<void>((_, reject) => {
            onAbort = () => reject(signal.reason ?? new Error("aborted"));
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
          }),
        ]);
      } finally {
        clearTimeout(timer);
        if (onAbort) signal.removeEventListener("abort", onAbort);
      }
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    this.locks.set(key, promise);
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        if (this.locks.get(key) === promise) this.locks.delete(key);
        resolve();
      },
    };
  }

  /** Whether a turn of the conversation holds its lock now. */
  locked(key: string): boolean {
    return this.locks.has(key);
  }

  /**
   * The conversation's live session for a turn, when it has one that is still running. One whose `agy`
   * was replaced since it started (`AgySession.outdated`) is never handed a turn: it is stopped here,
   * and the caller reopens the conversation's agy session in a new process on the new binary.
   */
  take(key: string): AgySession | undefined {
    const session = this.lives.get(key);
    if (!session) return undefined;
    clearTimeout(this.idle.get(key));
    this.idle.delete(key);
    if (!session.alive) {
      this.lives.delete(key);
      this.quiet();
      return undefined;
    }
    const outdated = this.stale(session);
    if (outdated) {
      this.lives.delete(key);
      this.retiring.delete(session);
      this.retired(session, outdated, "before its next turn");
      this.going(key, session);
      session.kill();
      this.quiet();
      return undefined;
    }
    this.busy.add(session);
    return session;
  }

  /** The conversation's processes retired or killed and not yet exited: a reopen waits for them (`exited`). */
  private readonly exiting = new Map<string, Promise<void>>();

  private going(key: string, session: AgySession): void {
    const gone: Promise<void> = Promise.all([this.exiting.get(key), session.exit]).then(() => {
      if (this.exiting.get(key) === gone) this.exiting.delete(key);
    });
    this.exiting.set(key, gone);
  }

  /**
   * Wait until the conversation's retired or killed processes have exited, before its agy session is
   * reopened in a new one: an outdated process still running when the new one starts is the hazard its
   * retirement removes (§4d-iii "agy updated under a running process"). Bounded by `EXIT_WAIT_MS` (a
   * close escalates to SIGKILL well within it), so no turn hangs; past it the turn goes on, logged.
   */
  async exited(key: string): Promise<void> {
    const gone = this.exiting.get(key);
    if (!gone) return;
    let timer: NodeJS.Timeout | undefined;
    const late = await Promise.race([gone.then(() => false), new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), EXIT_WAIT_MS); })]);
    clearTimeout(timer);
    if (late) this.warn(`Antigravity agent: the conversation's previous agy process had not exited after ${EXIT_WAIT_MS / 1000} s; its agy session is reopened anyway`);
  }

  /** One log line per process retired because agy was replaced under it, or signed in to another account. */
  private retired(session: AgySession, stale: { reason: string; login: boolean }, when: string): void {
    const background = session.backgroundUntil > Date.now() ? "; the commands it left running in the background end with it" : "";
    const what = stale.login ? "it runs on an agy sign-in that is no longer current" : "it runs an agy binary that is no longer installed";
    const next = stale.login ? "in a new process signed in as agy is now" : "on the new binary";
    this.warn(`Antigravity agent: closed agy process ${session.child.pid ?? "?"} (session ${session.sessionId ?? "none"}) ${when}: ${what} — ${stale.reason}${background}. The conversation keeps its binding; its next turn reopens the same agy session ${next}.`);
  }

  /** The line for a stale process serving a turn: it is closed when the turn ends (`done`). */
  private flagged(session: AgySession, stale: { reason: string; login: boolean }): void {
    const what = stale.login ? "runs on an agy sign-in that is no longer current" : "runs an agy binary that is no longer installed";
    this.warn(`Antigravity agent: agy process ${session.child.pid ?? "?"}${session.sessionId ? ` (session ${session.sessionId})` : ""} ${what} (${stale.reason}); it is closed when its turn ends`);
  }

  /** Live processes found outdated while serving a turn, closed when it ends (`done`). */
  private readonly retiring = new Set<AgySession>();
  private checker: NodeJS.Timeout | undefined;

  /** Start the periodic check (`checkBinaries`) once the pool has a process. */
  private watchBinaries(): void {
    const every = this.timings.binaryCheckMs ?? BINARY_CHECK_MS;
    if (this.checker || this.closed || every <= 0) return;
    this.checker = setInterval(() => this.checkBinaries(), every).unref();
  }

  /**
   * Look whether agy was replaced under the live processes (a few `stat` calls). An idle one is closed
   * at once — background commands included: a process on a deleted binary is what poisoned macOS's
   * privacy verdict for every agy under the router (2026-12-16), which outweighs a dev server the next
   * turn can start again. One serving a turn is closed right after the turn (`done`); none is handed a
   * new turn (`take`). Returns how many were closed now.
   */
  checkBinaries(): number {
    let closed = 0;
    for (const [key, session] of [...this.lives]) {
      if (!session.alive) continue;
      const outdated = this.stale(session);
      if (!outdated) continue;
      if (this.busy.has(session)) {
        if (!this.retiring.has(session)) {
          this.retiring.add(session);
          this.flagged(session, outdated);
        }
        continue;
      }
      clearTimeout(this.idle.get(key));
      this.idle.delete(key);
      this.lives.delete(key);
      this.retired(session, outdated, "while idle");
      this.going(key, session);
      this.release(session);
      closed++;
    }
    for (const session of this.loose) {
      const outdated = session.alive ? this.stale(session) : undefined;
      if (outdated && !this.retiring.has(session)) {
        this.retiring.add(session);
        this.flagged(session, outdated);
      }
    }
    return closed;
  }

  /** `session` now holds the conversation; the one it replaces is closed unless it is serving a turn. */
  adopt(key: string, session: AgySession): void {
    this.watchBinaries();
    this.watchLogin(session);
    const old = this.lives.get(key);
    this.lives.set(key, session);
    this.busy.add(session);
    if (old && old !== session) {
      clearTimeout(this.idle.get(key));
      this.idle.delete(key);
      if (!this.busy.has(old)) this.release(old);
    }
  }

  /** A session not kept for any conversation; it is closed when the turn ends (`done`). */
  hold(session: AgySession): void {
    this.watchLogin(session);
    this.loose.add(session);
    this.busy.add(session);
  }

  /**
   * The turn on `session` ended: keep it warm for its conversation, or close it if nothing holds it.
   * One whose agy was replaced since it started is closed now rather than kept (`checkBinaries`).
   */
  done(key: string | undefined, session: AgySession): void {
    this.busy.delete(session);
    const flagged = this.retiring.delete(session);
    if (this.loose.delete(session) || !key || this.lives.get(key) !== session || !session.alive || this.closed) {
      if (key && this.lives.get(key) === session) this.lives.delete(key);
      this.release(session);
      return;
    }
    const outdated = this.stale(session);
    if (outdated) {
      this.lives.delete(key);
      clearTimeout(this.idle.get(key));
      this.idle.delete(key);
      this.retired(session, outdated, flagged ? "as its turn ended" : "at the end of its turn");
      this.going(key, session);
      this.release(session);
      return;
    }
    clearTimeout(this.idle.get(key));
    this.idle.delete(key);
    // A process whose agy left commands running in the background (a dev server) is kept until its
    // bound (`backgroundUntil`) rather than the idle window: closing it ends them.
    const delay = Math.max(this.timings.idleMs, session.backgroundUntil - Date.now());
    this.idle.set(key, setTimeout(() => this.expire(key, session), delay).unref());
    while (this.idle.size > this.timings.maxIdle) this.expire(this.evictable());
  }

  /** The idle conversation to close first: the oldest without background commands, else the oldest. */
  private evictable(): string {
    const now = Date.now();
    for (const key of this.idle.keys()) {
      if ((this.lives.get(key)?.backgroundUntil ?? 0) <= now) return key;
    }
    return this.idle.keys().next().value!;
  }

  /** Stop `session` now (a stuck turn): the conversation keeps its binding, not its process. */
  kill(key: string | undefined, session: AgySession): void {
    this.busy.delete(session);
    this.loose.delete(session);
    this.retiring.delete(session);
    if (key && this.lives.get(key) === session) {
      this.lives.delete(key);
      clearTimeout(this.idle.get(key));
      this.idle.delete(key);
    }
    if (key) this.going(key, session);
    session.kill();
    this.quiet();
  }

  /**
   * The conversation's warm process goes to the conversation that took over its agy session (a fork):
   * the process is the same agy, so the commands it left running in the background (a dev server, kept
   * until `backgroundUntil`) and its workers go on, and the fork's turn finds it warm. Undefined, and
   * nothing changed, when there is none to hand over: no live process, one serving a turn, or one the
   * target conversation already has.
   */
  rekey(from: string, to: string): AgySession | undefined {
    const session = this.lives.get(from);
    // A process on a replaced agy is not handed over: the caller closes it (`retire`), and the fork's turn reopens the session.
    if (!session || from === to || this.lives.has(to) || this.busy.has(session) || !session.alive || this.closed || this.stale(session)) return undefined;
    clearTimeout(this.idle.get(from));
    this.idle.delete(from);
    this.lives.delete(from);
    this.lives.set(to, session);
    const delay = Math.max(this.timings.idleMs, session.backgroundUntil - Date.now());
    this.idle.set(to, setTimeout(() => this.expire(to, session), delay).unref());
    while (this.idle.size > this.timings.maxIdle) this.expire(this.evictable());
    return session;
  }

  /**
   * The conversation's warm process leaves it and is closed (its agy session stays resumable): its
   * record moved to another conversation (a fork) and `rekey` could not hand the process over (one
   * still serving a turn). Closed when that turn ends.
   */
  async retire(key: string): Promise<void> {
    const session = this.lives.get(key);
    clearTimeout(this.idle.get(key));
    this.idle.delete(key);
    if (!session) return;
    this.lives.delete(key);
    if (this.busy.has(session)) return;
    this.quiet();
    await session.close().catch((error: Error) => this.warn(`Antigravity agent: closing a session failed: ${error.message}`));
  }

  private expire(key: string, expected?: AgySession): void {
    const session = this.lives.get(key);
    clearTimeout(this.idle.get(key));
    this.idle.delete(key);
    if (!session || (expected && session !== expected) || this.busy.has(session)) return;
    this.lives.delete(key);
    this.release(session);
  }

  private release(session: AgySession): void {
    this.quiet();
    void session.close().catch((error: Error) => this.warn(`Antigravity agent: closing a session failed: ${error.message}`));
  }

  /** Idle sessions, for tests and the log. */
  idleCount(): number {
    return this.idle.size;
  }

  /** At shutdown: every process goes, a running turn's included. */
  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.checker);
    this.checker = undefined;
    this.retiring.clear();
    // A question nobody can answer now: its turn settles (its process goes below with the rest).
    for (const question of [...this.questions.values()]) void question.abandon("the router is stopping", false);
    for (const timer of this.idle.values()) clearTimeout(timer);
    this.idle.clear();
    const all = new Set([...this.lives.values(), ...this.loose, ...this.busy]);
    this.lives.clear();
    this.loose.clear();
    this.busy.clear();
    this.login?.disarm();
    await Promise.allSettled([...all].map((session) => session.close()));
  }
}
