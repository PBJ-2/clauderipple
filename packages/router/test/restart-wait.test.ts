// A graceful restart waits for Antigravity agent turns before it drains (restart-wait.ts,
// ARCHITECTURE §4d-iii "Restarts"): two live agy turns were cut by a restart's 90 s drain on 2026-12-09.
import { test } from "node:test";
import assert from "node:assert/strict";
import { describeTurns, RestartWait, type AgyTurnInfo } from "../src/restart-wait.ts";

function recorder(): { info: (m: string) => void; warn: (m: string) => void; lines: string[] } {
  const lines: string[] = [];
  return { info: (m) => lines.push(`info ${m}`), warn: (m) => lines.push(`warn ${m}`), lines };
}

const turn = (kind: AgyTurnInfo["kind"], since: number, session?: string): AgyTurnInfo => ({ kind, provider: "agy", since, ...(session ? { session } : {}) });

test("a restart waits while agy turns run, says what it waits for, and drains once the last one ends", async () => {
  const log = recorder();
  const t0 = Date.now();
  const turns = [turn("main", t0 - 192_000, "a1b2c3d4-0000"), turn("worker", t0 - 40_000, "a1b2c3d4-0000")];
  const wait = new RestartWait({ turns: () => turns, capMs: 60_000, pollMs: 20, log });
  const ended = wait.run("SIGTERM");
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(wait.state() && { agyTurns: wait.state()!.agyTurns, cap: wait.state()!.until - wait.state()!.since }, { agyTurns: 2, cap: 60_000 });
  assert.match(log.lines[0]!, /^info SIGTERM: waiting for 2 Antigravity agent turn\(s\) before draining .*main a1b2c3d4 3m12s, worker a1b2c3d4 40s$/);
  turns.pop();
  await new Promise((r) => setTimeout(r, 60));
  assert.match(log.lines[1]!, /waiting for 1 Antigravity agent turn/);
  turns.pop();
  assert.equal(await ended, "done");
  assert.match(log.lines.at(-1)!, /^info SIGTERM: the Antigravity agent turns finished after \d+s; draining$/);
  assert.equal(wait.state(), undefined);
});

test("the wait ends at its cap with turns still running, and at once when forced", async () => {
  const log = recorder();
  const running = [turn("main", Date.now())];
  const capped = await new RestartWait({ turns: () => running, capMs: 80, pollMs: 20, log }).run("shutdown requested");
  assert.equal(capped, "cap");
  assert.match(log.lines.at(-1)!, /^warn shutdown requested: 1 Antigravity agent turn\(s\) still running after 0s; draining now, which cuts them/);
  const forced = new RestartWait({ turns: () => running, capMs: 60_000, pollMs: 60_000, log });
  const t0 = Date.now();
  const ended = forced.run("SIGTERM");
  await new Promise((r) => setTimeout(r, 20));
  forced.force("SIGTERM again");
  assert.equal(await ended, "forced");
  assert.ok(Date.now() - t0 < 1_000, "not left to the poll");
  assert.match(log.lines.at(-1)!, /^warn SIGTERM: SIGTERM again; draining now, cutting 1 Antigravity agent turn\(s\)/);
});

test("no turn, no wait", async () => {
  const log = recorder();
  assert.equal(await new RestartWait({ turns: () => [], capMs: 60_000, log }).run("SIGTERM"), "done");
  assert.deepEqual(log.lines, []);
  assert.equal(describeTurns([turn("compaction", 0)], 5_000), "compaction 5s");
});
