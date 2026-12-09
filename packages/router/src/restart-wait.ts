// What a graceful restart waits for: the Antigravity agent's turns (ARCHITECTURE §4d-iii "Restarts").
//
// The drain gives in-flight model calls 90 s and then destroys their sockets and closes the agy pool.
// An agy turn runs for minutes, often tens of minutes: two live turns were cut that way on 2026-12-09.
// The router itself never waits for them on a shutdown request: installers stop it on a deadline of
// their own (launchd's ExitTimeOut, the Windows installer's hard stop), and a router still serving
// when that deadline hits is killed without any drain. So `clauderipple restart` waits, before it
// asks for the drain, polling `GET /api/restart`, which reports these turns.

/** One agy turn in progress: who it serves and since when. */
export type AgyTurnInfo = { kind: "main" | "worker" | "compaction"; session?: string; provider: string; since: number };

function age(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

/** The turns as one log phrase: "main a1b2c3d4 3m12s, worker a1b2c3d4 40s". */
export function describeTurns(turns: readonly AgyTurnInfo[], now: number): string {
  return turns.map((turn) => `${turn.kind}${turn.session ? ` ${turn.session.slice(0, 8)}` : ""} ${age(now - turn.since)}`).join(", ");
}
