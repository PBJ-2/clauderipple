// A graceful restart waits for the Antigravity agent's turns (ARCHITECTURE §4d-iii "Restarts").
//
// The drain gives in-flight model calls 90 s and then destroys their sockets and closes the agy pool.
// An agy turn runs for minutes, often tens of minutes: two live turns were cut that way on 2026-12-09.
// So before the drain begins, a restart that finds agy turns in progress waits for them while the
// router keeps serving everything as usual (no 503s: a refused request would only come back, and a
// person typing in another session would see errors for half an hour), up to a cap. New turns that
// start meanwhile are served too and waited for; the cap bounds the whole wait. Then the ordinary
// drain runs. A second shutdown request during the wait ends it at once (the forced restart).

/** One agy turn in progress: who it serves and since when. */
export type AgyTurnInfo = { kind: "main" | "worker" | "compaction"; session?: string; provider: string; since: number };

/** What `/api/restart` reports while the wait runs. */
export type RestartWaitState = { since: number; until: number; agyTurns: number };

export type RestartWaitOptions = {
  turns: () => AgyTurnInfo[];
  capMs: number;
  pollMs?: number;
  log: { info(message: string): void; warn(message: string): void };
  now?: () => number;
};

/** "done": no agy turn left; "cap": the cap passed with turns still running; "forced": a second request. */
export type RestartWaitEnd = "done" | "cap" | "forced";

function age(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

/** The turns as one log phrase: "main a1b2c3d4 3m12s, worker a1b2c3d4 40s". */
export function describeTurns(turns: readonly AgyTurnInfo[], now: number): string {
  return turns.map((turn) => `${turn.kind}${turn.session ? ` ${turn.session.slice(0, 8)}` : ""} ${age(now - turn.since)}`).join(", ");
}

export class RestartWait {
  private readonly opts: RestartWaitOptions;
  private readonly now: () => number;
  private started = 0;
  private wake: (() => void) | undefined;
  private forcedBy: string | undefined;
  private running = false;

  constructor(opts: RestartWaitOptions) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
  }

  /** While waiting: since when, until when at most, and how many agy turns are still running. */
  state(): RestartWaitState | undefined {
    if (!this.running) return undefined;
    return { since: this.started, until: this.started + this.opts.capMs, agyTurns: this.opts.turns().length };
  }

  /** End the wait now: the drain then cuts whatever agy turns are left. */
  force(why: string): void {
    if (!this.running || this.forcedBy) return;
    this.forcedBy = why;
    this.wake?.();
  }

  /** Wait until no agy turn is in progress, the cap passes, or `force` is called. Logs what it waits for. */
  async run(reason: string): Promise<RestartWaitEnd> {
    this.running = true;
    this.started = this.now();
    const pollMs = this.opts.pollMs ?? 1_000;
    let last = -1;
    try {
      for (;;) {
        const turns = this.opts.turns();
        const now = this.now();
        if (this.forcedBy) {
          this.opts.log.warn(`${reason}: ${this.forcedBy}; draining now${turns.length ? `, cutting ${turns.length} Antigravity agent turn(s): ${describeTurns(turns, now)}` : ""}`);
          return "forced";
        }
        if (!turns.length) {
          if (last > 0) this.opts.log.info(`${reason}: the Antigravity agent turns finished after ${age(now - this.started)}; draining`);
          return "done";
        }
        if (now - this.started >= this.opts.capMs) {
          this.opts.log.warn(`${reason}: ${turns.length} Antigravity agent turn(s) still running after ${age(this.opts.capMs)}; draining now, which cuts them: ${describeTurns(turns, now)}`);
          return "cap";
        }
        if (turns.length !== last) {
          this.opts.log.info(`${reason}: waiting for ${turns.length} Antigravity agent turn(s) before draining (up to ${age(this.started + this.opts.capMs - now)} more; the router keeps serving; a second request, or \`clauderipple restart --force\`, drains now): ${describeTurns(turns, now)}`);
          last = turns.length;
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Math.min(pollMs, Math.max(1, this.started + this.opts.capMs - now)));
          this.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        this.wake = undefined;
      }
    } finally {
      this.running = false;
    }
  }
}
