// What a graceful restart waits for (restart-wait.ts, ARCHITECTURE §4d-iii "Restarts"): the router
// names its Antigravity agent turns; `clauderipple restart` waits for them before asking for the drain.
import { test } from "node:test";
import assert from "node:assert/strict";
import { describeTurns, type AgyTurnInfo } from "../src/restart-wait.ts";

const turn = (kind: AgyTurnInfo["kind"], since: number, session?: string): AgyTurnInfo => ({ kind, provider: "agy", since, ...(session ? { session } : {}) });

test("the agy turns in progress read as one phrase: kind, session prefix, age", () => {
  const t0 = 1_000_000;
  assert.equal(describeTurns([turn("main", t0 - 192_000, "a1b2c3d4-0000"), turn("worker", t0 - 40_000, "a1b2c3d4-0000")], t0), "main a1b2c3d4 3m12s, worker a1b2c3d4 40s");
  assert.equal(describeTurns([turn("compaction", 0)], 5_000), "compaction 5s");
  assert.equal(describeTurns([], 5_000), "");
});
