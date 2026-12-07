// The host side of the relay's dead-man switch. While Claude is working on this computer, the host
// renews a `watch` on its own room every WATCH_RENEW_MS with the phone's Expo tokens and language;
// the room answers with a Durable Object alarm, and if the renewals stop (the computer slept, lost
// its network, or the process died) the room pushes "the PC disconnected" to the phone. Two minutes
// without work sends `unwatch`, so an idle computer that sleeps is silent.
//
// The host also owns the two online notices: the recovery push after the room says it fired (its
// outage length is `now - firedAt`), and one push the first time the "Claude login expired" problem
// meets active work in each occurrence while this computer holds it. Both use ExpoNotifier's send
// path and fixed copy from OUTAGE_COPY.
import { execFileSync } from "node:child_process";
import { hidIdleMs } from "./away.ts";
import { readJson, writeFileAtomic } from "./fsutil.ts";
import { WATCH_RENEW_MS, WATCH_RENEW_SLOW_MS, WATCH_SETTLE_MS, WATCH_SLEEP_SKEW_MS, WATCH_TICK_MS, WATCH_TOKENS_MAX, WATCH_WAKE_GAP_MS, outageMinutes } from "./protocol.ts";
import type { HostControlMsg } from "./protocol.ts";

/** How long a sleep announcement waits for the `unwatch` to leave: inside the tray's 1.5 s request timeout. */
export const WATCH_SLEEP_FLUSH_MS = 1_000;

export interface WatchDeps {
  /** Whether Claude is working here now (Sessions.workActive). */
  active: () => boolean;
  /** Native devices and their language (ExpoNotifier.targets). */
  targets: () => { token: string; lang: "ko" | "en" }[];
  /** The identity the phone paired with, sent with every push (the host key). */
  host: string;
  /** One control frame on the relay's control socket; false while it is not open (retried). */
  send: (msg: HostControlMsg) => boolean;
  /** Everything `send` queued has left this process within `ms` (RelayHost.flushed). Left out, a
   * frame `send` accepted counts as delivered. */
  flushed?: (ms: number) => Promise<boolean>;
  /** The room alerted while we were away: push one notice for `minutes`. */
  recover: (minutes: number) => Promise<void> | void;
  /** Where the last reported `firedAt` is kept, so a host restart cannot send the same notice twice. */
  stateFile?: string;
  now?: () => number;
  /**
   * A clock that stops while the computer sleeps (Linux's CLOCK_MONOTONIC, which `performance.now()`
   * reads there): wall time running ahead of it by WATCH_SLEEP_SKEW_MS between two readings is a
   * sleep. Left out, only the other two tests apply. On macOS Node's clocks keep counting through
   * sleep (measured 2026-12-08: `process.hrtime` matched wall time since boot across 48 h of sleep),
   * so there this test sees nothing and `lastWake` does the work. Ignored on any reading where
   * `lastWake` answers: a forward wall-clock step (an NTP correction) would otherwise read as a sleep.
   */
  monotonic?: () => number;
  /** The kernel's record of the last sleep/wake (macOS `kern.sleeptime`/`kern.waketime`, macLastWake),
   * or null when unreadable. Only a change matters: every sleep, dark wakes included, writes a new value. */
  lastWake?: () => number | null;
  /**
   * Milliseconds since the last keyboard, trackpad or mouse input (macOS `HIDIdleTime`, macUserIdle),
   * or null when unreadable. Input after a wake was seen means a person opened the computer: a real
   * wake, trusted with the watch at once. A closed lid's dark wakes have no input, so they keep the
   * WATCH_SETTLE_MS hold. Left out (Linux, Windows), every wake waits WATCH_SETTLE_MS.
   */
  userIdle?: () => number | null;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
  log?: (line: string) => void;
}

export class RelayWatch {
  private deps: WatchDeps;
  private now: () => number;
  private setTimer: (fn: () => void, ms: number) => unknown;
  private clearTimer: (id: unknown) => void;
  private timer: unknown = null;
  private stopped = true;
  /** The last `firedAt` already reported (persisted), never reported again. */
  private reportedAt: number | null = null;
  private lastWatchAt: number | null = null;
  /** The room currently holds a watch for us. */
  private watching = false;
  /** The relay has answered at least one control frame this process; before that, clear a stale watch. */
  private primed = false;
  /** The last tick or hello; a gap of WATCH_WAKE_GAP_MS since then means the computer slept. */
  private lastClockAt: number | null = null;
  /** `monotonic()` at lastClockAt. */
  private lastMonoAt: number | null = null;
  /** The last `lastWake()` reading; a different one means the computer slept and woke since. */
  private wakeMark: number | null = null;
  /** When the computer last came back from sleep; null when it has not slept in this process. */
  private wokeAt: number | null = null;
  /** An outage the room told us about while the computer had not settled: reported once it has. */
  private pendingFiredAt: number | null = null;
  /** The relay of the current control socket judges a ping-marked watch by the host's pings (its hello said so). */
  private pingWatch = false;
  /** The devices the last `watch` carried, so a change goes out at once even on the slow renewal. */
  private sentTokensKey = "";

  constructor(deps: WatchDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((id) => clearTimeout(id as ReturnType<typeof setTimeout>));
    if (deps.stateFile) {
      try {
        const stored = readJson<{ reportedAt?: unknown }>(deps.stateFile);
        if (typeof stored?.reportedAt === "number" && Number.isFinite(stored.reportedAt)) this.reportedAt = stored.reportedAt;
      } catch (error) {
        this.log(`watch: state unreadable; one recovery notice may repeat: ${message(error)}`);
      }
    }
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) { this.clearTimer(this.timer); this.timer = null; }
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = this.setTimer(() => {
      this.timer = null;
      try { this.tick(); } finally { this.schedule(); }
    }, WATCH_TICK_MS);
  }

  /** One decision point; the timer calls it every WATCH_TICK_MS and tests call it directly. */
  tick(): void {
    const now = this.now();
    this.clock(now);
    const settled = this.settled(now);
    // The clear goes first and only on an open socket: a computer that settles while offline keeps
    // the notice pending, and the room's next `fired` (on reconnect) delivers it.
    if (settled && this.pendingFiredAt !== null && this.deps.send({ t: "cleared", firedAt: this.pendingFiredAt })) {
      this.report(this.pendingFiredAt, true);
    }
    // `active` already carries the idle tail: Sessions.workActive stays true for WATCH_IDLE_MS after
    // the last observation of a running turn, so its first false means the work has been idle long
    // enough and the watch must go. A computer that has just woken is not trusted with a watch yet:
    // a dark wake renews it and sleeps again a minute later, which the room would report as a new outage.
    if (!this.deps.active() || !settled) {
      // The first control frame of a process also clears a watch a previous process may have left.
      if ((this.watching || !this.primed) && this.sendUnwatch()) this.primed = true;
      return;
    }
    if (!this.primed) {
      if (this.sendWatch(now)) this.primed = true;
      return;
    }
    // Against a relay that judges by pings, a renewal only carries a change of devices and a
    // resync; the room's own alarm follows the control socket's pings. An older relay keeps the
    // minute: its alarm fires 180 s after the last renewal.
    const every = this.pingWatch ? WATCH_RENEW_SLOW_MS : WATCH_RENEW_MS;
    if (this.lastWatchAt === null || now - this.lastWatchAt >= every || (this.pingWatch && this.tokensKey() !== this.sentTokensKey)) this.sendWatch(now);
  }

  /**
   * The relay's hello (`undefined`) or its `fired` frame (`firedAt`): answer on this socket.
   * `relay` is given with a hello only: what that relay says it understands (an older one says
   * nothing, so it is judged by renewals as before).
   */
  hello(firedAt?: number, relay?: { watchPing: boolean }): void {
    if (relay) this.pingWatch = relay.watchPing;
    const now = this.now();
    this.clock(now);
    const settled = this.settled(now);
    if (typeof firedAt === "number" && Number.isFinite(firedAt) && firedAt > 0) {
      // A computer that has just woken may be back for under a minute. The room keeps `firedAt`
      // (and raises no new alert) until `cleared`, so holding both the notice and the clear until
      // the computer stays awake turns a night of dark wakes into one "connected again" push.
      if (firedAt === this.reportedAt || settled) this.report(firedAt);
      else {
        if (this.pendingFiredAt !== firedAt) {
          this.pendingFiredAt = firedAt;
          this.log("watch: the computer has just woken; the recovery notice waits until it stays awake");
        }
        // Nothing to state while the outage stands: the room raises no alert until `cleared`, and
        // it answers every watch or unwatch with `fired` again, so a frame here would echo forever.
        return;
      }
    }
    // A new control socket may face a room that still holds whatever the previous one left — an
    // unwatch whose frame died with the old socket looks sent here. So this hello states the
    // current state outright, never "what we believe the room last heard": active renews the
    // watch, idle (or a computer that has only just woken) takes it away, and clears a stale one
    // from a previous process.
    const sent = this.deps.active() && settled ? this.sendWatch(now) : this.sendUnwatch();
    if (sent) this.primed = true;
  }

  /**
   * The computer is about to sleep on purpose (the tray heard the OS say so: a closed lid, the Sleep
   * menu, an idle timer). An asleep host cannot send `unwatch`, so a watch armed by work — or by the
   * two idle minutes after it — made the room push "disconnected" for every closed lid (8 of the 25
   * false pushes, 2026-12-03..07). Take the watch away while the socket still works, and count the
   * computer as just woken so nothing re-arms it before it has been awake WATCH_SETTLE_MS; a sleep
   * that is called off re-arms after that. Best effort: false when the socket was not open, or
   * when the frame was only queued — it had not left this process within WATCH_SLEEP_FLUSH_MS
   * (`flushed`), so the network may stop before the relay hears it.
   * A Mac that stays awake with its lid closed (clamshell with a display, a sleep hold) never
   * says this, so it keeps its alerts.
   */
  async sleeping(): Promise<boolean> {
    const now = this.now();
    this.wokeAt = now;
    const sent = this.sendUnwatch();
    if (!sent) {
      this.log("watch: the computer is going to sleep; the relay was not reachable to take the watch away");
      return false;
    }
    let flushed = true;
    if (this.deps.flushed) {
      try { flushed = await this.deps.flushed(WATCH_SLEEP_FLUSH_MS); } catch { flushed = false; }
    }
    this.log(flushed ? "watch: the computer is going to sleep; the watch is taken away" : "watch: the computer is going to sleep; the unwatch was queued but had not left before the deadline");
    return flushed;
  }

  /** Push the recovery notice once per outage, then tell the room it may forget `firedAt`. */
  private report(firedAt: number, cleared = false): void {
    this.pendingFiredAt = null;
    if (firedAt !== this.reportedAt) {
      const minutes = outageMinutes(this.now() - firedAt);
      this.reportedAt = firedAt;
      this.saveReported();
      try { void Promise.resolve(this.deps.recover(minutes)).catch((error) => this.log(`watch: recovery push failed: ${message(error)}`)); }
      catch (error) { this.log(`watch: recovery push failed: ${message(error)}`); }
    }
    // Said even for an already reported outage: the room keeps telling until it hears this.
    if (!cleared) this.deps.send({ t: "cleared", firedAt });
  }

  /**
   * Notice every sleep, however short. A closed lid sleeps in a chain of dark wakes ~45 s long with
   * sleeps of 5-15 s between them (pmset, 2026-12-04): no tick gap reaches WATCH_WAKE_GAP_MS, so the
   * gap test alone left `wokeAt` at the first wake, the host "settled" inside the chain, said
   * `cleared` (a "connected again" push), re-armed, slept, and the room pushed "disconnected" again
   * — 17 false pairs in five days. And a timer whose deadline passes during a short sleep fires on
   * time on a clock that counts sleep, so lateness proves nothing either way; a stalled event loop
   * is late without sleeping. So three tests, any one enough: the kernel's wake record changed
   * (macOS), wall time ran ahead of a clock that stops in sleep (Linux, only without the kernel
   * record), or the old long gap.
   */
  private clock(now: number): void {
    const mono = this.deps.monotonic?.() ?? null;
    let wake: number | null = null;
    try { wake = this.deps.lastWake?.() ?? null; } catch { /* unreadable: the other tests remain */ }
    if (this.lastClockAt !== null) {
      const gap = now - this.lastClockAt;
      // Where the kernel keeps a sleep record its change is the test: a forward wall-clock step
      // (an NTP correction) also runs ahead of the monotonic clock, and must not read as a sleep.
      const skew = wake === null && mono !== null && this.lastMonoAt !== null ? gap - (mono - this.lastMonoAt) : 0;
      const woke = wake !== null && this.wakeMark !== null && wake !== this.wakeMark;
      if (gap >= WATCH_WAKE_GAP_MS || skew >= WATCH_SLEEP_SKEW_MS || woke) this.wokeAt = now;
    }
    this.lastClockAt = now;
    this.lastMonoAt = mono;
    if (wake !== null) this.wakeMark = wake;
  }

  /**
   * The computer has not slept in this process, has stayed awake WATCH_SETTLE_MS since it woke, or
   * someone has used its keyboard or pointer since the wake was seen. Without the last test a lid
   * closed for 20 s during a long turn left the watch off for two minutes after it was opened, and
   * a network lost then went unreported while work ran. Only input after `wokeAt` counts: both
   * readings are taken awake, so it holds whether or not the idle counter ran during the sleep.
   */
  private settled(now: number): boolean {
    if (this.wokeAt === null || now - this.wokeAt >= WATCH_SETTLE_MS) return true;
    if (!this.deps.userIdle || now <= this.wokeAt) return false;
    let idle: number | null = null;
    try { idle = this.deps.userIdle(); } catch { /* unreadable: wait as before */ }
    if (idle === null || !Number.isFinite(idle) || idle >= now - this.wokeAt) return false;
    this.log("watch: someone is using the computer since it woke; it counts as settled");
    this.wokeAt = null;
    return true;
  }

  private tokensKey(): string {
    return JSON.stringify(this.deps.targets().slice(0, WATCH_TOKENS_MAX));
  }

  private sendWatch(now: number): boolean {
    const tokens = this.deps.targets().slice(0, WATCH_TOKENS_MAX);
    // No native device: nothing the relay could tell, so leave no watch behind. The interval still
    // moves, so an empty list does not make this ask every tick.
    if (!tokens.length) {
      // The first frame of a process still clears a stale watch a previous process may have left.
      if (this.watching || !this.primed) this.sendUnwatch();
      this.lastWatchAt = now;
      this.sentTokensKey = JSON.stringify(tokens);
      return true;
    }
    const ok = this.deps.send({ t: "watch", tokens, host: this.deps.host, ...(this.pingWatch ? { ping: true as const } : {}) });
    if (ok) { this.lastWatchAt = now; this.watching = true; this.sentTokensKey = JSON.stringify(tokens); }
    return ok;
  }

  private sendUnwatch(): boolean {
    const ok = this.deps.send({ t: "unwatch" });
    if (ok) { this.watching = false; this.lastWatchAt = null; }
    return ok;
  }

  private saveReported(): void {
    if (!this.deps.stateFile) return;
    try { writeFileAtomic(this.deps.stateFile, JSON.stringify({ reportedAt: this.reportedAt }, null, 1)); }
    catch (error) { this.log(`watch: state not saved: ${message(error)}`); }
  }

  private log(line: string): void { this.deps.log?.(line); }
}

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

/**
 * `sysctl -n kern.sleeptime kern.waketime` → two `{ sec = 1796648171, usec = 393168 } Mon Dec  7 …`
 * lines; the later of them in ms, null when neither is usable.
 */
export function parseWakeTime(text: string): number | null {
  let latest: number | null = null;
  for (const match of text.matchAll(/sec\s*=\s*(\d+),\s*usec\s*=\s*(\d+)/g)) {
    const at = Number(match[1]) * 1000 + Math.floor(Number(match[2]) / 1000);
    if (latest === null || at > latest) latest = at;
  }
  return latest;
}

/**
 * The kernel's sleep/wake record on macOS. The kernel stamps the moment it goes to sleep and the
 * moment it wakes, dark wakes included; both are read before the calendar is resynced, so on this
 * Mac they sit a fraction of a second apart near the start of the sleep (2026-12-07: sleeptime
 * 21:56:11.26, waketime 21:56:11.39 for a 6 s sleep), never at the real wake — only a change is
 * used. The sleep stamp is read too, so a dark wake is seen even if the wake stamp were full-wake
 * only. One short process per tick (the away check already runs `ioreg` as often).
 */
export function macLastWake(): number | null {
  try { return parseWakeTime(execFileSync("/usr/sbin/sysctl", ["-n", "kern.sleeptime", "kern.waketime"], { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] })); }
  catch { return null; }
}

/**
 * Milliseconds since the last keyboard, trackpad or mouse input on macOS (`HIDIdleTime`, readable
 * without privileges), null when unreadable. Asked only while the computer has just woken, at
 * most once a tick; the narrowed query takes ~20 ms.
 */
export function macUserIdle(): number | null {
  try { return hidIdleMs(execFileSync("/usr/sbin/ioreg", ["-r", "-c", "IOHIDSystem", "-k", "HIDIdleTime", "-d", "1"], { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] })); }
  catch { return null; }
}

/**
 * The "Claude login expired" problem is a host state (HostInfo.desktopProblem). One push goes out
 * the first time "problem and work active" holds in an occurrence; a message that changes without
 * clearing is the same occurrence, and a state that clears and starts again is a new one. A problem
 * that appears while nothing is running notifies when work starts while it persists.
 */
export class DesktopProblemAlert {
  private current: string | null;
  /** This occurrence's notice already went out; a later active check must not repeat it. */
  private notified: boolean;
  private readonly active: () => boolean;
  private readonly send: () => Promise<void> | void;
  private readonly log: (line: string) => void;

  constructor(active: () => boolean, send: () => Promise<void> | void, log: (line: string) => void = () => {}) {
    this.active = active;
    this.send = send;
    this.log = log;
    this.current = null;
    this.notified = false;
  }

  /**
   * Returns true when this call sent the notice. Called on every change of either half of the
   * condition (the problem or the work state), so a problem first seen while nothing was running
   * still notifies when work starts while it persists. A clear ends the occurrence.
   */
  update(problem: string | null): boolean {
    if (!problem) {
      this.current = null;
      this.notified = false;
      return false;
    }
    // A message that changes without clearing is still the same occurrence.
    if (this.current === null) this.notified = false;
    this.current = problem;
    if (this.notified || !this.active()) return false;
    this.notified = true;
    try { void Promise.resolve(this.send()).catch((error) => this.log(`login notice failed: ${message(error)}`)); }
    catch (error) { this.log(`login notice failed: ${message(error)}`); }
    return true;
  }
}
