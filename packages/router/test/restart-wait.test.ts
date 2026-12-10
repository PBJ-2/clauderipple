// What a graceful restart waits for (restart-wait.ts, ARCHITECTURE §4d-iii "Restarts"): the router
// names its Antigravity agent turns; `clauderipple restart` waits for them before asking for the drain.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AGY_TURN_ENV, describeTurns, restartReport, type AgyTurnInfo } from "../src/restart-wait.ts";

const turn = (kind: AgyTurnInfo["kind"], since: number, session?: string): AgyTurnInfo => ({ kind, provider: "agy", since, ...(session ? { session } : {}) });

test("the agy turns in progress read as one phrase: kind, session prefix, age", () => {
  const t0 = 1_000_000;
  assert.equal(describeTurns([turn("main", t0 - 192_000, "a1b2c3d4-0000"), turn("worker", t0 - 40_000, "a1b2c3d4-0000")], t0), "main a1b2c3d4 3m12s, worker a1b2c3d4 40s");
  assert.equal(describeTurns([turn("compaction", 0)], 5_000), "compaction 5s");
  assert.equal(describeTurns([], 5_000), "");
});

test("a restart run inside an agy turn leaves that turn out of the report and says it did", () => {
  const own = { ...turn("main", 0, "a1b2c3d4-0000"), id: "turn-own" };
  const other = { ...turn("worker", 1_000, "e5f6a7b8-0000"), id: "turn-other" };
  assert.deepEqual(restartReport([own, other], 7, 5_000), { agyTurns: 2, pid: 7, turns: "main a1b2c3d4 5s, worker e5f6a7b8 4s" }, "no exclude: no `excluded` key");
  assert.deepEqual(restartReport([own, other], 7, 5_000, "turn-own"), { agyTurns: 1, pid: 7, turns: "worker e5f6a7b8 4s", excluded: 1 });
  assert.deepEqual(restartReport([other], 7, 5_000, "turn-own"), { agyTurns: 1, pid: 7, turns: "worker e5f6a7b8 4s", excluded: 0 }, "its turn already ended");
  assert.equal(AGY_TURN_ENV, "CLAUDERIPPLE_AGY_TURN");
});

test("a turn waiting for the person's answer to agy's question is not waited for, only counted as a question", () => {
  const asking = { ...turn("main", 0, "a1b2c3d4-0000"), id: "turn-ask", waiting: true };
  const busy = { ...turn("worker", 1_000, "e5f6a7b8-0000"), id: "turn-busy" };
  assert.deepEqual(restartReport([asking, busy], 7, 5_000), { agyTurns: 1, pid: 7, turns: "worker e5f6a7b8 4s", questions: 1 });
  assert.deepEqual(restartReport([asking], 7, 5_000, "turn-ask"), { agyTurns: 0, pid: 7, turns: "", excluded: 1 }, "an excluded turn is not also a question");
  // The drain's log names it as waiting.
  assert.equal(describeTurns([asking], 5_000), "main a1b2c3d4 5s (waiting for the person's answer)");
});
