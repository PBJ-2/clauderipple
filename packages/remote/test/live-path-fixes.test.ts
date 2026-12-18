// Red team round 1 on the live path (H2, H4, M6, M7, M8): mod activity against Remote Control, the queue
// drain after a mod-completed turn, and the live-text keys and ordering of an answer.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { approval, bridgeFixture, bridgeId, line, tick } from "./bridge-fixture.ts";
import { reduce, timelineItems } from "../web/timeline.ts";
import type { SessionEvent } from "../src/protocol.ts";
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

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const stream = (event: Record<string, unknown>, parent: string | null = null) => ({ type: "stream_event", uuid: `s-${Math.random()}`, session_id: bridgeId, parent_tool_use_id: parent, event });
const start = (id: string, model = "claude-opus-5-5") => stream({ type: "message_start", message: { id, model } });
const textBlock = (index: number) => stream({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
const words = (index: number, text: string) => stream({ type: "content_block_delta", index, delta: { type: "text_delta", text } });
const durable = (uuid: string, id: string, content: unknown[]) => ({ type: "assistant", uuid, session_id: bridgeId, parent_tool_use_id: null, message: { id, model: "claude-opus-5-5", content } });
const transcript = (uuid: string, id: string, block: Record<string, unknown>) => line({ type: "assistant", uuid, sessionId: bridgeId, message: { id, model: "claude-opus-5-5", role: "assistant", content: [block] } });
const shownText = (events: SessionEvent[]) => timelineItems(reduce(events)).flatMap(item => item.type === "assistant" && typeof item.text === "string" && item.text.trim() ? [item.text] : []);

async function opened(t: import("node:test").TestContext) {
  const appended: SessionEvent[] = [];
  const f = bridgeFixture(t, { onEvent: (_id, event) => { if (event) appended.push(event); } });
  f.sessions.log(bridgeId);
  f.sessions.watchAttached(new Set([bridgeId]));
  await tick(); await tick();
  return { f, appended };
}

test("M6: words of a failed request that the mod published first leave no row above the retry's answer", async t => {
  const { f, appended } = await opened(t);
  const report = reporter(f);
  // An earlier message shows Remote Control names lines in this session.
  f.emitEphemeral(start("msg_0"));
  f.emit(durable("tool-line", "msg_0", [{ type: "tool_use", id: "toolu_a", name: "Bash", input: {} }]));
  fs.appendFileSync(f.file, transcript("tool-line", "msg_0", { type: "tool_use", id: "toolu_a", name: "Bash", input: {} }));
  await f.sessions.pollDesktop();
  report("requesting");
  // The mod publishes the answer's words first; Remote Control then streams the same block and joins the mod's row.
  report("responding", { live: [{ turnId: "turn", step: 0, index: 0, offset: 0, text: "끊긴", kind: "text", startedAt: f.now() }] });
  f.emitEphemeral(start("msg_1"));
  f.emitEphemeral(textBlock(0));
  f.emitEphemeral(words(0, "끊긴 답"));
  await wait(80);
  assert.deepEqual(shownText(appended), ["끊긴 답"]);
  // The request failed: no line for msg_1, and the retry streams as a new message.
  f.emitEphemeral(start("msg_2"));
  f.emitEphemeral(textBlock(0));
  f.emitEphemeral(words(0, "다시 쓴 답"));
  await wait(80);
  assert.deepEqual(shownText(appended), ["다시 쓴 답"], "the abandoned words are gone, the retry's words stay");
});

const toolStep = async (f: Awaited<ReturnType<typeof opened>>["f"]) => {
  // Step 0 ended on a tool call: Remote Control names its line at once, the transcript writes it later.
  f.emitEphemeral(start("msg_1"));
  f.emitEphemeral(stream({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_a", name: "Bash", input: {} } }));
  f.emit(durable("tool-line", "msg_1", [{ type: "tool_use", id: "toolu_a", name: "Bash", input: { command: "ls" } }]));
  f.emitEphemeral(stream({ type: "content_block_stop", index: 0 }));
  f.emitEphemeral(stream({ type: "message_stop" }));
  await wait(80);
};
const kinds = (events: SessionEvent[]) => events.flatMap(e => e.kind === "delta" ? [`delta:${e.text}`] : e.kind === "assistant" && e.tools.length ? [`tool:${e.tools.map(tool => tool.id).join()}`] : []);

test("M7: the mod's next-step answer waits for the tool line Remote Control announced, so the line does not land below it", async t => {
  const { f, appended } = await opened(t);
  await toolStep(f);
  const report = reporter(f);
  report("requesting");
  report("responding", { live: [{ turnId: "turn", step: 1, index: 0, offset: 0, text: "답변", kind: "text", startedAt: f.now() }] });
  assert.deepEqual(kinds(appended), [], "the answer is held while the earlier line is missing");
  report("responding", { live: [{ turnId: "turn", step: 1, index: 0, offset: 2, text: "입니다", kind: "text", startedAt: f.now() }] });
  fs.appendFileSync(f.file, transcript("tool-line", "msg_1", { type: "tool_use", id: "toolu_a", name: "Bash", input: { command: "ls" } }));
  await wait(250);
  assert.deepEqual(kinds(appended), ["tool:toolu_a", "delta:답변", "delta:입니다"], "the line, then the answer's words in order and whole");
});

test("M7: the mod's answer is held for a bounded time only when the line never comes", async t => {
  const { f, appended } = await opened(t);
  await toolStep(f);
  const report = reporter(f);
  report("requesting");
  report("responding", { live: [{ turnId: "turn", step: 1, index: 0, offset: 0, text: "답변", kind: "text", startedAt: f.now() }] });
  assert.deepEqual(kinds(appended), []);
  f.setNow(f.now() + 3_000);
  await wait(250);
  assert.deepEqual(kinds(appended), ["delta:답변"]);
});

test("M8: live words of the new conversation reach the record that followed a /clear in place, whose own id is also in moved", async t => {
  const { f, appended } = await opened(t);
  const next = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
  // The app cleared the session in place: the record keeps its id and follows the new CLI conversation.
  (f.sessions as unknown as { repoint(from: string, to: string): void }).repoint(bridgeId, next);
  appended.length = 0;
  const store = new ActivityStore({ now: f.now, summarize: () => "", onChange() {} });
  let seq = 0;
  const report = (session: string, text: string, offset = 0) => f.sessions.receiveActivity(store, {
    v: 1, session, producer: "mod", generation: 0, seq: ++seq, sentAt: f.now(),
    status: { turnId: "turn", phase: "responding", startedAt: f.now(), phaseAt: f.now() },
    live: [{ turnId: "turn", step: 0, index: 0, offset, text, kind: "text", startedAt: f.now() }],
  });
  report(next, "새 대화");
  assert.deepEqual(appended.flatMap(e => e.kind === "delta" ? [e.text] : []), ["새 대화"], "the new conversation's words are drawn");
  report(bridgeId, "옛 대화", 0);
  assert.deepEqual(appended.flatMap(e => e.kind === "delta" ? [e.text] : []), ["새 대화"], "the conversation the app left is not");
});

// ---- Red team round 2 (2026-12-18) -------------------------------------------------------------------------------

test("R2 H2: a queued message is not released after the mod's idle marker has expired while Remote Control still reports an approval wait", async t => {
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
  assert.equal(f.sessions.modInbox.pending(bridgeId).length, 0, "held while the idle marker is fresh");
  // An approval wait longer than a minute: the mod's marker is gone, the registry reads idle, Remote Control still says requires_action.
  f.setNow(f.now() + 61_000);
  process.status = "idle"; process.statusAt = f.now();
  f.sessions.modInbox.listen(bridgeId, f.now());
  await f.sessions.pollDesktop();
  f.sessions.pollQueued();
  await tick(); await tick();
  assert.equal(f.sessions.list()[0]?.state, "waiting");
  assert.equal(f.sessions.modInbox.pending(bridgeId).length, 0, "an ordinary queued message waits for the approval, whatever the idle markers say");
  f.status("idle"); f.advance();
  await f.sessions.pollDesktop(); f.sessions.pollQueued(); await tick(); await tick();
  assert.equal(f.sessions.modInbox.pending(bridgeId)[0]?.itemId, "queued", "and goes once the wait is over");
});

// H4 round 2: the turn message 1 starts is told apart from the one that ended before it by a start observed after the
// submission, not by a timestamp (a registry-idle update the preceding turn wrote late, or an idle marker stamped in
// the same millisecond as the submission, both read as "later" by clock).
for (const rc of [true, false]) for (const sameMillisecond of [false, true]) test(`R2 H4: message 2 is not offered on the preceding turn's late idle before message 1's turn started, RC=${rc}, same millisecond=${sameMillisecond}`, async t => {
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
  process.status = "idle"; process.statusAt = f.now(); f.status("idle");
  if (!sameMillisecond) f.advance();
  report("idle");
  await tick(); await tick();
  assert.deepEqual(f.sessions.modInbox.pending(bridgeId).map(offer => offer.itemId), ["q1"]);
  assert.equal(f.sessions.modInbox.claim("q1"), true);
  assert.equal(f.sessions.modInbox.result("q1", "submitted"), true);
  await tick(); await tick();
  // The registry's idle of the preceding turn reaches the host only now, stamped after the submission.
  f.advance();
  process.status = "idle"; process.statusAt = f.now();
  f.sessions.pollQueued();
  await tick(); await tick();
  await wait(30);
  assert.deepEqual(f.sessions.modInbox.pending(bridgeId).map(offer => offer.itemId), [], "no turn of message 1 has started yet");
  // Message 1's turn starts (the mod reports it, and the registry reads busy) and ends.
  f.advance();
  f.sessions.modInbox.listen(bridgeId, f.now());
  report("requesting", { status: { turnId: "next", phase: "requesting", startedAt: f.now(), phaseAt: f.now() } });
  f.advance();
  f.sessions.modInbox.listen(bridgeId, f.now());
  report("idle", { status: { turnId: "next", phase: "idle", startedAt: f.now(), phaseAt: f.now() } });
  await tick(); await tick();
  assert.deepEqual(f.sessions.modInbox.pending(bridgeId).map(offer => offer.itemId), ["q2"]);
});

test("R2 M7: a missing earlier line's timeout expires only the lines that are overdue, not the ones announced since", async t => {
  const { f, appended } = await opened(t);
  const t0 = f.now();
  await toolStep(f);
  const report = reporter(f);
  report("requesting");
  report("responding", { live: [{ turnId: "turn", step: 1, index: 0, offset: 0, text: "답변", kind: "text", startedAt: f.now() }] });
  assert.deepEqual(kinds(appended), [], "held behind the first line");
  // A later step announces its own line, 2 s on; the first line never came.
  f.setNow(t0 + 2_000);
  f.emitEphemeral(start("msg_2"));
  f.emitEphemeral(stream({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_b", name: "Bash", input: {} } }));
  f.emit(durable("tool-line-2", "msg_2", [{ type: "tool_use", id: "toolu_b", name: "Bash", input: { command: "pwd" } }]));
  f.emitEphemeral(stream({ type: "content_block_stop", index: 0 }));
  f.emitEphemeral(stream({ type: "message_stop" }));
  await wait(80);
  // The first line is overdue now (3 s), the second is not (1 s): the words still wait for the second.
  f.setNow(t0 + 3_000);
  await wait(250);
  assert.deepEqual(kinds(appended), [], "the line announced a second ago is still awaited");
  fs.appendFileSync(f.file, transcript("tool-line-2", "msg_2", { type: "tool_use", id: "toolu_b", name: "Bash", input: { command: "pwd" } }));
  await wait(250);
  assert.deepEqual(kinds(appended), ["tool:toolu_b", "delta:답변"], "the second line, then the words");
});

async function withEarlierLine(t: import("node:test").TestContext) {
  const o = await opened(t);
  // An earlier message shows Remote Control names lines in this session.
  o.f.emitEphemeral(start("msg_0"));
  o.f.emit(durable("tool-line", "msg_0", [{ type: "tool_use", id: "toolu_a", name: "Bash", input: {} }]));
  fs.appendFileSync(o.f.file, transcript("tool-line", "msg_0", { type: "tool_use", id: "toolu_a", name: "Bash", input: {} }));
  await o.f.sessions.pollDesktop();
  return o;
}

test("R2 M6: a retry that starts inside the batching window still clears the failed answer's buffered words", async t => {
  const { f, appended } = await withEarlierLine(t);
  f.emitEphemeral(start("msg_1"));
  f.emitEphemeral(textBlock(0));
  f.emitEphemeral(words(0, "끊긴 답"));
  // The request failed before the 40 ms window closed: the words are still buffered when the retry's message starts.
  f.emitEphemeral(start("msg_2"));
  f.emitEphemeral(textBlock(0));
  f.emitEphemeral(words(0, "다시 쓴 답"));
  await wait(120);
  assert.deepEqual(shownText(appended), ["다시 쓴 답"], "the abandoned words are gone, the retry's words stay");
});

test("R2 H1: an answer the transcript confirmed under the mod's row stays when the next message starts, though Remote Control's own line frame was missed", async t => {
  const { f, appended } = await withEarlierLine(t);
  const report = reporter(f);
  report("requesting");
  report("responding", { live: [{ turnId: "turn", step: 0, index: 0, offset: 0, text: "끝난 답", kind: "text", startedAt: f.now() }] });
  f.emitEphemeral(start("msg_1"));
  f.emitEphemeral(textBlock(0));
  f.emitEphemeral(words(0, "끝난 답"));
  await wait(80);
  assert.deepEqual(shownText(appended), ["끝난 답"]);
  // The transcript writes the answer; Remote Control's durable frame for it never arrived (a gap in the stream).
  fs.appendFileSync(f.file, transcript("line-1", "msg_1", { type: "text", text: "끝난 답" }));
  await f.sessions.pollDesktop();
  assert.deepEqual(shownText(appended), ["끝난 답"], "confirmed once");
  f.emitEphemeral(start("msg_2"));
  f.emitEphemeral(textBlock(0));
  f.emitEphemeral(words(0, "다음 답"));
  await wait(120);
  assert.deepEqual(shownText(appended), ["끝난 답", "다음 답"], "the confirmed answer is not emptied by the next message");
});

test("R2 H2: fragments held for a conversation the app cleared in place never enter the conversation that replaces it", async t => {
  const { f, appended } = await opened(t);
  const next = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
  await toolStep(f);
  const report = reporter(f);
  report("requesting");
  report("responding", { live: [{ turnId: "turn", step: 1, index: 0, offset: 0, text: "옛 대화의 말", kind: "text", startedAt: f.now() }] });
  assert.deepEqual(kinds(appended), [], "held behind the line the old conversation's transcript never wrote");
  // The app cleared the session in place: the record follows the new CLI conversation, its log starts over.
  (f.sessions as unknown as { repoint(from: string, to: string): void }).repoint(bridgeId, next);
  appended.length = 0;
  f.setNow(f.now() + 3_000);
  await wait(300);
  assert.deepEqual(kinds(appended), [], "the old conversation's words are not published into the new one's epoch");
  // The new conversation's own words are drawn as usual.
  const store = new ActivityStore({ now: f.now, summarize: () => "", onChange() {} });
  f.sessions.receiveActivity(store, { v: 1, session: next, producer: "mod", generation: 0, seq: 1, sentAt: f.now(), status: { turnId: "t2", phase: "responding", startedAt: f.now(), phaseAt: f.now() },
    live: [{ turnId: "t2", step: 0, index: 0, offset: 0, text: "새 대화", kind: "text", startedAt: f.now() }] });
  assert.deepEqual(kinds(appended), ["delta:새 대화"]);
});
