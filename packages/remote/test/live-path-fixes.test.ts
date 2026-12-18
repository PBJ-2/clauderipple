// Red team round 1 on the live path (H2, H4, M6, M7, M8): mod activity against Remote Control, the queue
// drain after a mod-completed turn, and the live-text keys and ordering of an answer.
import test from "node:test";
import assert from "node:assert/strict";
import { bridgeFixture, bridgeId, tick } from "./bridge-fixture.ts";
import { ActivityStore } from "../src/activity-projection.ts";
import type { ActivityPush } from "../src/desktop-observation.ts";

function reporter(f: ReturnType<typeof bridgeFixture>) {
  const store = new ActivityStore({ now: f.now, summarize: () => "", onChange() {} });
  let seq = 0;
  return (phase: "requesting" | "responding" | "idle" | null, extra: Partial<ActivityPush> = {}) => f.sessions.receiveActivity(store, {
    v: 1, session: bridgeId, producer: "mod", generation: 0, seq: ++seq, sentAt: f.now(),
    ...(phase ? { status: { turnId: "turn", phase, startedAt: f.now(), phaseAt: f.now() } } : {}), ...extra,
  });
}

test("H2: a Remote Control approval wait is not hidden by the mod's running activity on a session nobody opened", async t => {
  const f = bridgeFixture(t);
  const process = f.registry.get(bridgeId)!;
  process.status = "busy"; process.statusAt = f.now() - 100;
  f.status("requires_action");
  await f.sessions.pollDesktop();
  assert.equal(f.sessions.list()[0]?.state, "waiting");
  reporter(f)("requesting");
  assert.equal(f.sessions.list()[0]?.state, "waiting", "the mod keeps reporting activity while the approval is open");
  await f.sessions.pollDesktop();
  assert.equal(f.sessions.list()[0]?.state, "waiting");
  assert.equal(f.sessions.list()[0]?.attention?.reason, "permission");
});

test("H2: a queued message is not released while Remote Control still reports an approval wait the host has no card for yet", async t => {
  const f = bridgeFixture(t);
  const process = f.registry.get(bridgeId)!;
  process.status = "busy"; process.statusAt = f.now() - 100;
  f.status("running");
  f.sessions.log(bridgeId);
  await tick(); await tick();
  const report = reporter(f);
  report("requesting");
  f.sessions.modInbox.listen(bridgeId, f.now());
  f.status("requires_action");
  f.advance();
  await f.sessions.pollDesktop();
  f.sessions.enqueue(bridgeId, "queued", "after this turn");
  report("idle");
  await tick(); await tick();
  assert.equal(f.sessions.list()[0]?.state, "waiting");
  assert.equal(f.sessions.modInbox.pending(bridgeId).length, 0, "the message waits while the approval is unresolved");
  f.status("idle"); f.advance();
  f.sessions.modInbox.listen(bridgeId, f.now());
  await f.sessions.pollDesktop(); await tick();
  assert.equal(f.sessions.modInbox.pending(bridgeId)[0]?.itemId, "queued");
});

for (const rc of [true, false]) test(`H4: after a mod-completed turn releases message 1, message 2 waits for that turn to start and end, RC=${rc}`, async t => {
  const f = bridgeFixture(t);
  const process = f.registry.get(bridgeId)!;
  if (!rc) delete process.bridgeSessionId;
  process.status = "busy"; process.statusAt = f.now() - 100;
  f.status("running");
  f.sessions.log(bridgeId);
  await tick(); await tick();
  const report = reporter(f);
  report("requesting");
  f.sessions.modInbox.listen(bridgeId, f.now());
  f.sessions.enqueue(bridgeId, "q1", "first");
  f.sessions.enqueue(bridgeId, "q2", "second");
  await tick();
  assert.equal(f.sessions.modInbox.pending(bridgeId).length, 0, "nothing is offered while the turn runs");
  // The registry reads idle by the time the turn ends, as it does for a session with no background work.
  process.status = "idle"; process.statusAt = f.now(); f.status("idle");
  report("idle");
  await tick(); await tick();
  assert.deepEqual(f.sessions.modInbox.pending(bridgeId).map(offer => offer.itemId), ["q1"]);
  f.advance();
  assert.equal(f.sessions.modInbox.claim("q1"), true);
  assert.equal(f.sessions.modInbox.result("q1", "submitted"), true);
  await tick(); await tick(); await tick();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(f.sessions.modInbox.pending(bridgeId).map(offer => offer.itemId), [], "message 2 is not offered before message 1's turn has started and ended");
  // Message 1's turn runs and ends: the mod reports both.
  f.advance();
  f.sessions.modInbox.listen(bridgeId, f.now());
  report("requesting", { status: { turnId: "next", phase: "requesting", startedAt: f.now(), phaseAt: f.now() } });
  f.advance();
  f.sessions.modInbox.listen(bridgeId, f.now());
  report("idle", { status: { turnId: "next", phase: "idle", startedAt: f.now(), phaseAt: f.now() } });
  await tick(); await tick();
  assert.deepEqual(f.sessions.modInbox.pending(bridgeId).map(offer => offer.itemId), ["q2"]);
});
