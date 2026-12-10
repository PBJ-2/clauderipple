// What a graceful restart waits for: the Antigravity agent's turns (ARCHITECTURE §4d-iii "Restarts").
//
// The drain gives in-flight model calls 90 s and then destroys their sockets and closes the agy pool.
// An agy turn runs for minutes, often tens of minutes: two live turns were cut that way on 2026-12-09.
// The router itself never waits for them on a shutdown request: installers stop it on a deadline of
// their own (launchd's ExitTimeOut, the Windows installer's hard stop), and a router still serving
// when that deadline hits is killed without any drain. So `clauderipple restart` waits, before it
// asks for the drain, polling `GET /api/restart`, which reports these turns.

/**
 * The variable every `agy acp` process the router starts carries, naming the turn it runs (one
 * process runs one turn at a time): what agy runs inherits it, so a `clauderipple restart` agy runs
 * for the person can tell the router which turn is its own (`GET /api/restart?exclude=<id>`) instead
 * of waiting for itself until the 30-minute cap (2026-12-10).
 */
export const AGY_TURN_ENV = "CLAUDERIPPLE_AGY_TURN";

/**
 * One agy turn in progress: who it serves and since when; `id`, the `AGY_TURN_ENV` value of the
 * process running it, once it has one.
 */
export type AgyTurnInfo = {
  kind: "main" | "worker" | "compaction"; session?: string; provider: string; since: number; id?: string;
  /**
   * Set while the turn waits for the person to answer agy's question, plan or permission card in Claude
   * Code (2026-12-10): agy is not working, and nobody may answer for up to 30 minutes. Never set for a
   * call of agy's to the Claude app's tools: Claude Code is running it and agy's turn goes on after it.
   * Nor for the app's task list card whose result did not come while agy still works (a long build):
   * only once agy's prompt is over, or its question or permission request waits behind that card
   * (red-team round 2, 2026-12-10).
   */
  waiting?: boolean;
};

/**
 * What `GET /api/restart` reports. With `exclude`, the turn whose id it is is left out of the count
 * and the phrase, and `excluded` says how many were (0 when that turn no longer runs): its own
 * restart cuts it, so the restart must not wait for it. A router that does not know `exclude` never
 * sends `excluded`, which is how the CLI tells it apart.
 *
 * A turn waiting for the person's answer (`waiting`) is not counted either: a restart would otherwise
 * wait on a person who may be away, and nothing of it is lost — the answer the person gives after the
 * restart reaches agy as the next message of the same agy session. `questions` says how many such
 * turns the restart cuts.
 */
export type RestartReport = { agyTurns: number; pid: number | null; turns: string; excluded?: number; questions?: number };

export function restartReport(turns: readonly AgyTurnInfo[], pid: number | null, now: number, exclude?: string): RestartReport {
  const present = exclude ? turns.filter((turn) => turn.id !== exclude) : [...turns];
  const counted = present.filter((turn) => !turn.waiting);
  const questions = present.length - counted.length;
  return { agyTurns: counted.length, pid, turns: describeTurns(counted, now), ...(exclude ? { excluded: turns.length - present.length } : {}), ...(questions ? { questions } : {}) };
}

function age(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

/** The turns as one log phrase: "main a1b2c3d4 3m12s, worker a1b2c3d4 40s". */
export function describeTurns(turns: readonly AgyTurnInfo[], now: number): string {
  return turns.map((turn) => `${turn.kind}${turn.session ? ` ${turn.session.slice(0, 8)}` : ""} ${age(now - turn.since)}${turn.waiting ? " (waiting for the person's answer)" : ""}`).join(", ");
}
