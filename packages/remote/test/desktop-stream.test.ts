// A Claude app turn's words as Remote Control streams them (sessions.ts DesktopStream, desktop.ts
// MessageKeys). Measured 2026-12-01: the bridge sends `stream_event` text deltas about every 420 ms,
// and a durable `assistant` event per block as it closes, while the transcript gets a message's lines
// only when the whole message has ended.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { approval, bridgeFixture, bridgeId, line, tick } from "./bridge-fixture.ts";
import { clientEvents, clientFeatures } from "../src/client-compat.ts";
import { reduce, timelineItems } from "../web/timeline.ts";
import { signatureOf } from "./narration-signature.ts";
import { ActivityStore } from "../src/activity-projection.ts";
import type { ActivityPush } from "../src/desktop-observation.ts";
import type { SessionEvent } from "../src/protocol.ts";

function reporter(f: ReturnType<typeof bridgeFixture>) {
  const store = new ActivityStore({ now: f.now, summarize: () => "", onChange() {} });
  let seq = 0;
  return (phase: "requesting" | "responding" | "idle" | null, extra: Partial<ActivityPush> = {}) => f.sessions.receiveActivity(store, {
    v: 1, session: bridgeId, producer: "mod", generation: 0, seq: ++seq, sentAt: f.now(),
    ...(phase ? { status: { turnId: "turn", phase, startedAt: f.now(), phaseAt: f.now() } } : {}), ...extra,
  });
}

for (const rc of [true, false]) test(`mod completion releases the queue before Stop hooks, RC=${rc}`, async t => {
  const f = bridgeFixture(t);
  const process = f.registry.get(bridgeId)!;
  if (!rc) delete process.bridgeSessionId;
  process.status = "busy"; process.statusAt = f.now() - 100;
  f.status("running");
  f.sessions.log(bridgeId);
  const report = reporter(f);
  report("requesting");
  f.sessions.modInbox.listen(bridgeId, f.now());
  f.sessions.enqueue(bridgeId, "queued", "after this turn");
  await tick();
  assert.equal(f.sessions.list()[0]?.state, "running");
  assert.equal(f.sessions.modInbox.pending(bridgeId).length, 0);
  const start = performance.now();
  report("idle");
  assert.equal(f.sessions.list()[0]?.state, "idle");
  assert.equal(f.sessions.list()[0]?.attention?.reason, "finished");
  await tick(); await tick();
  assert.equal(f.sessions.modInbox.pending(bridgeId)[0]?.itemId, "queued");
  t.diagnostic(`activity→queued offer ${ (performance.now() - start).toFixed(2) }ms`);
  assert.equal(report("responding", { seq: 1 }).ok, false);
  report("responding"); // even with a new sequence, the ended turn cannot reopen
  fs.appendFileSync(f.file, line({ type: "assistant", uuid: "wrap", message: { id: "mw", stop_reason: "tool_use", content: [
    { type: "tool_use", id: "wrap", name: "mcp__ccd_turn__wrap_up", input: { recap: "All done." } },
  ] } }) + line({ type: "system", subtype: "stop_hook_summary", preventedContinuation: false }));
  f.advance(); await f.sessions.pollDesktop();
  assert.equal(f.sessions.list()[0]?.state, "idle");
  assert.equal(f.sessions.list()[0]?.status, "All done.");
  report("requesting", { status: { turnId: "next", phase: "requesting", startedAt: f.now(), phaseAt: f.now() } });
  assert.equal(f.sessions.list()[0]?.state, "running");
});

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const stream = (event: Record<string, unknown>, parent: string | null = null) => ({ type: "stream_event", uuid: `s-${Math.random()}`, session_id: bridgeId, parent_tool_use_id: parent, event });
const start = (id: string, model = "agy-gemini-4-neon") => stream({ type: "message_start", message: { id, model } });
const textBlock = (index: number) => stream({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
const toolBlock = (index: number) => stream({ type: "content_block_start", index, content_block: { type: "tool_use", id: `toolu_${index}`, name: "Bash", input: {} } });
const words = (index: number, text: string, parent: string | null = null) => stream({ type: "content_block_delta", index, delta: { type: "text_delta", text } }, parent);
const stop = (index: number) => stream({ type: "content_block_stop", index });
const durable = (uuid: string, id: string, content: unknown[]) => ({ type: "assistant", uuid, session_id: bridgeId, parent_tool_use_id: null, message: { id, model: "claude-opus-5-5", content } });
const transcript = (uuid: string, id: string, block: Record<string, unknown>) => line({ type: "assistant", uuid, sessionId: bridgeId, message: { id, model: "claude-opus-5-5", role: "assistant", content: [block] } });

async function opened(t: import("node:test").TestContext, attached = true) {
  const appended: SessionEvent[] = [];
  const f = bridgeFixture(t, { onEvent: (_id, event) => { if (event) appended.push(event); } });
  f.sessions.log(bridgeId);
  if (attached) f.sessions.watchAttached(new Set([bridgeId]));
  await tick(); await tick();
  return { f, appended };
}
const deltas = (events: SessionEvent[]) => events.flatMap(e => e.kind === "delta" ? [`${e.msg}=${e.text}`] : []);

test("mod completion does not dismiss an open approval or deliver past it", async t => {
  const { f } = await opened(t);
  const report = reporter(f);
  report("requesting");
  f.sessions.modInbox.listen(bridgeId, f.now());
  f.emit(approval("card"));
  await tick(); await tick();
  assert.equal(f.permissions.pending(bridgeId).length, 1);
  f.sessions.enqueue(bridgeId, "queued", "after approval");
  report("idle");
  await tick(); await tick();
  assert.equal(f.sessions.list()[0]?.state, "waiting");
  assert.equal(f.sessions.modInbox.pending(bridgeId).length, 0);
  f.emit({ type: "control_cancel_request", request_id: "card" });
  await tick(); await f.sessions.pollDesktop(); await tick();
  assert.equal(f.sessions.modInbox.pending(bridgeId)[0]?.itemId, "queued");
});

for (const source of ["mod", "rc", "offline", "transcript"]) test(`mod text, RC and final line share a row (${source} first)`, async t => {
  const received: SessionEvent[] = [];
  const f = bridgeFixture(t, { onEvent: (_, event) => { if (event) received.push(event); } });
  if (source === "offline") delete f.registry.get(bridgeId)!.bridgeSessionId;
  const log = f.sessions.log(bridgeId);
  f.sessions.watchAttached(new Set([bridgeId]));
  await tick(); await tick();
  const report = reporter(f);
  report("requesting");
  const push = (offset: number, text: string) => report("responding", { live: [{ turnId: "turn", step: 0, index: 0, offset, text, kind: "text", startedAt: f.now() }] });
  const rc = async () => {
    f.emitEphemeral(start("msg")); f.emitEphemeral(textBlock(0)); f.emitEphemeral(words(0, "one"));
    await wait(70);
  };
  const finish = async () => {
    fs.appendFileSync(f.file, transcript("final", "msg", { type: "text", text: "one two" }));
    await f.sessions.pollDesktop();
  };
  if (source === "rc") await rc();
  if (source === "transcript") await finish();
  const startAt = performance.now();
  push(0, "one");
  if (source === "mod") {
    assert.equal(log.tail().events.at(-1)?.kind, "delta");
    t.diagnostic(`activity→delta ${(performance.now() - startAt).toFixed(2)}ms`);
    await rc();
  }
  push(0, "one"); push(3, " two");
  if (source === "mod" || source === "rc") {
    f.emitEphemeral(words(0, " two"));
    f.emit(durable("final", "msg", [{ type: "text", text: "one two" }]));
    await wait(70);
  }
  if (source !== "transcript") await finish();
  push(7, " late");
  const events = f.sessions.log(bridgeId).tail().events;
  assert.equal(received.map(e => e.kind === "delta" ? e.text : "").join(""), source === "transcript" ? "" : "one two");
  const rows = timelineItems(reduce(received)).filter(item => item.type === "assistant");
  assert.equal(timelineItems(reduce(events)).filter(item => item.type === "assistant").length, 1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.text, "one two");
  assert.equal(rows[0]!.streaming, false);
});

test("RC fills a missing suffix but replay and a subsequent answer with the same prefix stay distinct", async t => {
  const { f, appended } = await opened(t);
  const report = reporter(f);
  const block = { kind: "text" as const, turnId: "turn", step: 0, index: 0, startedAt: f.now() };
  report("responding", { live: [{ ...block, offset: 0, text: "Yes" }] });
  report(null, { live: [{ ...block, offset: 6, text: "gap" }] });
  const speak = async (id: string) => {
    f.emitEphemeral(start(id)); f.emitEphemeral(textBlock(0)); f.emitEphemeral(words(0, "Yes!")); f.emitEphemeral(stop(0));
    await tick(); await tick();
  };
  await speak("first");
  report(null, { live: [{ ...block, offset: 3, text: "!" }] });
  fs.appendFileSync(f.file, transcript("row", "first", { type: "text", text: "Yes!" }));
  await f.sessions.pollDesktop();
  await speak("first");
  await speak("second");
  assert.deepEqual(deltas(appended), ["mod:mod:0:turn:0:0=Yes", "mod:mod:0:turn:0:0=!", "second:0=Yes!"]);
  assert.equal(timelineItems(reduce(appended)).filter(item => item.type === "assistant").length, 2);
});

test("without RC, main thinking and text keep separate rows through completion and late transcript", async t => {
  const events: SessionEvent[] = [];
  const f = bridgeFixture(t, { onEvent: (_, e) => { if (e) events.push(e); } });
  delete f.registry.get(bridgeId)!.bridgeSessionId;
  f.sessions.log(bridgeId);
  f.sessions.watchAttached(new Set([bridgeId]));
  const report = reporter(f);
  const block = { turnId: "turn", step: 0, offset: 0, startedAt: f.now() };
  report("responding", { live: [{ ...block, kind: "thinking", index: 0, text: "Plan" }] });
  report("idle", { live: [{ ...block, kind: "text", index: 1, text: "Answer" }] });
  assert.deepEqual(events.filter(e => e.kind === "thinking" || e.kind === "delta").map(e => e.text), ["Plan", "Answer"]);
  fs.appendFileSync(f.file, transcript("thought", "m", { type: "thinking", thinking: "Plan" }) + transcript("reply", "m", { type: "text", text: "Answer" }));
  await f.sessions.pollDesktop();
  for (const source of [events, f.sessions.log(bridgeId).tail().events]) {
    const view = reduce(source);
    const rows = view.items.filter(item => item.type === "assistant" || item.type === "thinking");
    assert.deepEqual(rows.map(item => [item.text, item.streaming]), [["Plan", false], ["Answer", false]]);
    assert.deepEqual(timelineItems(view).filter(item => item.type === "assistant").map(item => item.text), ["Answer"]);
  }
});

test("a Claude app turn's words reach the log as they are written, and the transcript line replaces that row in place", async t => {
  const { f, appended } = await opened(t);
  f.emitEphemeral(start("msg_1"));
  f.emitEphemeral(textBlock(0));
  f.emitEphemeral(words(0, "안녕"));
  await wait(80);
  f.emitEphemeral(words(0, "하세요"));
  await wait(80);
  assert.deepEqual(deltas(appended), ["msg_1:0=안녕", "msg_1:0=하세요"], "each frame's words go out under the block's stream key");
  f.emit(durable("line-1", "msg_1", [{ type: "text", text: "안녕하세요" }]));
  f.emitEphemeral(stop(0));
  await tick();
  fs.appendFileSync(f.file, transcript("line-1", "msg_1", { type: "text", text: "안녕하세요" }));
  await f.sessions.pollDesktop();
  const final = appended.filter(e => e.kind === "assistant");
  assert.equal(final.length, 1);
  assert.equal(final[0]!.kind === "assistant" && final[0]!.msg, "msg_1:0", "the line takes the key its words streamed under");
  // A frame that comes after the line is not drawn twice.
  f.emitEphemeral(words(0, " 또"));
  await wait(80);
  assert.equal(deltas(appended).length, 2, "no delta follows the block's transcript line");
  const rows = timelineItems(reduce(appended)).filter(item => item.type === "assistant");
  assert.equal(rows.length, 1, "one row for the streamed words and their line");
  assert.equal(rows[0]!.type === "assistant" && rows[0]!.text, "안녕하세요");
  assert.equal(rows[0]!.type === "assistant" && rows[0]!.streaming, false);
});

test("a message's words wait for the lines of the message before them, so they never stand above its work", async t => {
  const { f, appended } = await opened(t);
  // Message 1 ends on a tool call: Remote Control names its line at once, the transcript writes it later.
  f.emitEphemeral(start("msg_1"));
  f.emitEphemeral(toolBlock(0));
  f.emit(durable("tool-line", "msg_1", [{ type: "tool_use", id: "toolu_a", name: "Bash", input: { command: "ls" } }]));
  f.emitEphemeral(stop(0));
  f.emitEphemeral(start("msg_2"));
  f.emitEphemeral(textBlock(0));
  f.emitEphemeral(words(0, "다음 답"));
  await wait(150);
  assert.deepEqual(deltas(appended), [], "the words wait while the earlier line is missing");
  fs.appendFileSync(f.file, transcript("tool-line", "msg_1", { type: "tool_use", id: "toolu_a", name: "Bash", input: { command: "ls" } }));
  await wait(200);
  const kinds = appended.filter(e => e.kind === "assistant" || e.kind === "delta").map(e => e.kind === "delta" ? `delta:${e.msg}` : `assistant:${e.kind === "assistant" ? e.tools.map(tool => tool.id).join() : ""}`);
  assert.deepEqual(kinds, ["assistant:toolu_a", "delta:msg_2:0"], "the earlier work is in the log before the words that follow it");
  const shown = timelineItems(reduce(appended)).map(item => item.type).filter(type => type === "toolGroup" || type === "assistant");
  assert.deepEqual(shown, ["toolGroup", "assistant"]);
});

test("words do not wait for good on a line that never comes", async t => {
  const { f, appended } = await opened(t);
  f.emitEphemeral(start("msg_1"));
  f.emit(durable("lost-line", "msg_1", [{ type: "tool_use", id: "toolu_b", name: "Bash", input: {} }]));
  f.emitEphemeral(start("msg_2"));
  f.emitEphemeral(textBlock(0));
  f.emitEphemeral(words(0, "기다림"));
  await wait(150);
  assert.deepEqual(deltas(appended), []);
  f.setNow(f.now() + 3_000);
  await wait(200);
  assert.deepEqual(deltas(appended), ["msg_2:0=기다림"]);
});

test("no words go out while no phone views the session; a phone that opens mid-answer gets the words so far", async t => {
  const { f, appended } = await opened(t, false);
  f.emitEphemeral(start("msg_1"));
  f.emitEphemeral(textBlock(0));
  f.emitEphemeral(words(0, "앞부분 "));
  await wait(80);
  assert.deepEqual(deltas(appended), []);
  f.sessions.watchAttached(new Set([bridgeId]));
  await tick();
  assert.deepEqual(deltas(appended), ["msg_1:0=앞부분 "]);
  f.emitEphemeral(words(0, "뒷부분"));
  await wait(80);
  assert.deepEqual(deltas(appended), ["msg_1:0=앞부분 ", "msg_1:0=뒷부분"]);
});

test("a worker's own stream and a thinking block are not drawn as the turn's words", async t => {
  const { f, appended } = await opened(t);
  f.emitEphemeral(start("msg_1"));
  f.emitEphemeral(stream({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }));
  f.emitEphemeral(stream({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "속생각" } }));
  f.emitEphemeral(words(1, "일꾼의 말", "toolu_worker"));
  await wait(80);
  assert.deepEqual(deltas(appended), [], "thinking is not a text delta, and a worker's words are left out");
  assert.deepEqual(thinking(appended), ["msg_1:0/0=속생각"], "the thinking goes out as thinking");
});

const thinkingBlock = (index: number) => stream({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "" } });
const thought = (index: number, text: string) => stream({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: text } });
const thinking = (events: SessionEvent[]) => events.flatMap(e => e.kind === "thinking" && e.delta ? [`${e.msg}/${e.block}=${typeof e.text === "string" ? e.text : e.text.preview}`] : []);

test("a desktop progress stream is per connection, even across a model change", async t => {
  const { f, appended } = await opened(t);
  const modern = clientFeatures(["liveThinkingV1"]), old = clientFeatures(["appStateV1"]);
  for (const [i, model] of ["claude-opus-5-5", "agy-gemini-4-neon", "gpt-6.3-astra", "another-model"].entries()) {
    const from = appended.length;
    f.emitEphemeral(start("msg_" + i, model));
    f.emitEphemeral(thinkingBlock(0));
    f.emitEphemeral(thought(0, "progress"));
    f.emitEphemeral(stream({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "never-send" } }));
    f.emitEphemeral(textBlock(1));
    f.emitEphemeral(words(1, "answer"));
    f.emitEphemeral(stop(1));
    await tick();
    const current = clientEvents(appended.slice(from), modern);
    const legacy = clientEvents(appended.slice(from), old);
    assert.deepEqual(thinking(current), ["msg_" + i + ":0/0=progress"]);
    assert.deepEqual(thinking(legacy), model.startsWith("agy-") ? thinking(current) : []);
    assert.deepEqual(deltas(legacy), ["msg_" + i + ":1=answer"]);
    assert.deepEqual(deltas(current), deltas(legacy));
    assert.doesNotMatch(JSON.stringify(current), /desktopLive|never-send/);
  }
});

test("a phone joining a paused stream gets the prefix without needing another frame", async t => {
  const { f, appended } = await opened(t, false);
  f.emitEphemeral(start("m", "gpt-6.3-astra"));
  f.emitEphemeral(thinkingBlock(0));
  f.emitEphemeral(thought(0, "first"));
  await wait(80);
  assert.deepEqual(thinking(appended), []);
  f.sessions.watchAttached(new Set([bridgeId]));
  await tick();
  assert.deepEqual(thinking(appended), ["m:0/0=first"]);
  f.sessions.watchAttached(new Set());
  f.emitEphemeral(thought(0, "next"));
  await wait(80); // Let the bridge consume the frame while there is no viewer.
  assert.deepEqual(thinking(appended), ["m:0/0=first"]);
  f.sessions.watchAttached(new Set([bridgeId]));
  await tick();
  assert.deepEqual(thinking(appended), ["m:0/0=first", "m:0/0=next"]);
});

test("thinking streams live to a phone watching a Claude app turn, and its transcript line replaces that row instead of repeating it", async t => {
  const { f, appended } = await opened(t);
  // An agy turn: progress lines arrive as thinking, then the answer.
  f.emitEphemeral(start("msg_1"));
  f.emitEphemeral(thinkingBlock(0));
  f.emitEphemeral(thought(0, "▶ Run ls\n"));
  await wait(80);
  f.emitEphemeral(thought(0, "📖 Read a.ts\n"));
  await wait(80);
  const live = appended.filter(e => e.kind === "thinking");
  assert.deepEqual(live.map(e => e.kind === "thinking" && [e.msg, e.block, e.delta]), [["msg_1:0", 0, true], ["msg_1:0", 0, true]], "each frame's progress goes out under the block's stream key");
  assert.deepEqual(reduce(appended).items.flatMap(item => item.type === "thinking" ? [item.text] : []), ["▶ Run ls\n📖 Read a.ts\n"], "the phone has one thinking row, growing");
  f.emit(durable("think-line", "msg_1", [{ type: "thinking", thinking: "▶ Run ls\n📖 Read a.ts\n", signature: "" }]));
  f.emitEphemeral(stop(0));
  await tick();
  fs.appendFileSync(f.file, line({ type: "assistant", uuid: "think-line", sessionId: bridgeId, message: { id: "msg_1", model: "m", content: [{ type: "thinking", thinking: "▶ Run ls\n📖 Read a.ts\n", signature: "" }] } }));
  await f.sessions.pollDesktop();
  const finals = appended.filter(e => e.kind === "thinking" && !e.delta);
  assert.deepEqual(finals.map(e => e.kind === "thinking" && [e.msg, e.block]), [["msg_1:0", 0]], "the transcript line takes the streamed key");
  // A frame after the line is not drawn again.
  f.emitEphemeral(thought(0, "late"));
  await wait(80);
  assert.equal(appended.filter(e => e.kind === "thinking" && e.delta).length, 2, "no thinking delta follows the block's transcript line");
  const thoughts = reduce(appended).items.flatMap(item => item.type === "thinking" ? [[item.text, item.streaming]] : []);
  assert.deepEqual(thoughts, [["▶ Run ls\n📖 Read a.ts\n", false]], "one thinking row for the streamed progress and its line, no longer live");
  assert.equal(appended.filter(e => e.kind === "thinking" && !e.delta).length, 1, "the line was written once");
});

test("thinking and the answer after it each keep their own row and key", async t => {
  const { f, appended } = await opened(t);
  f.emitEphemeral(start("msg_1"));
  f.emitEphemeral(thinkingBlock(0));
  f.emitEphemeral(thought(0, "working"));
  f.emitEphemeral(textBlock(1));
  f.emitEphemeral(words(1, "done"));
  await wait(80);
  assert.deepEqual(thinking(appended), ["msg_1:0/0=working"]);
  assert.deepEqual(deltas(appended), ["msg_1:1=done"]);
  f.emit(durable("think-line", "msg_1", [{ type: "thinking", thinking: "working", signature: "" }]));
  f.emit(durable("text-line", "msg_1", [{ type: "text", text: "done" }]));
  await tick();
  fs.appendFileSync(f.file, line({ type: "assistant", uuid: "think-line", sessionId: bridgeId, message: { id: "msg_1", model: "m", content: [{ type: "thinking", thinking: "working", signature: "" }] } }) + transcript("text-line", "msg_1", { type: "text", text: "done" }));
  await f.sessions.pollDesktop();
  const answer = appended.find(e => e.kind === "assistant");
  assert.equal(answer?.kind === "assistant" && answer.msg, "msg_1:1", "the text line did not take the thinking block's key");
  assert.deepEqual(appended.filter(e => e.kind === "thinking" && !e.delta).map(e => e.kind === "thinking" && e.msg), ["msg_1:0"]);
});

test("a text line the stream did not name keeps its place in its message as its key, as the stream counts blocks", async t => {
  const { f, appended } = await opened(t);
  // Every line holds one block, in the message's block order: thinking is block 0, the words block 1.
  fs.appendFileSync(f.file, line({ type: "assistant", uuid: "think-line", sessionId: bridgeId, message: { id: "msg_9", model: "m", content: [{ type: "thinking", thinking: "", signature: "" }] } })
    + transcript("text-line", "msg_9", { type: "text", text: "답" }));
  await f.sessions.pollDesktop();
  const answer = appended.find(e => e.kind === "assistant");
  assert.equal(answer?.kind === "assistant" && answer.msg, "msg_9:1");
});

test("words of a request the CLI gave up and retried leave no row above the retry's answer", async t => {
  const { f, appended } = await opened(t);
  // An earlier message shows Remote Control names lines in this session.
  f.emitEphemeral(start("msg_0"));
  f.emit(durable("tool-line", "msg_0", [{ type: "tool_use", id: "toolu_a", name: "Bash", input: {} }]));
  fs.appendFileSync(f.file, transcript("tool-line", "msg_0", { type: "tool_use", id: "toolu_a", name: "Bash", input: {} }));
  await f.sessions.pollDesktop();
  f.emitEphemeral(start("msg_1"));
  f.emitEphemeral(textBlock(0));
  f.emitEphemeral(words(0, "끊긴 답"));
  await wait(80);
  assert.deepEqual(deltas(appended), ["msg_1:0=끊긴 답"]);
  // The request failed: no line for msg_1, and the retry streams as a new message.
  f.emitEphemeral(start("msg_2"));
  f.emitEphemeral(textBlock(0));
  f.emitEphemeral(words(0, "다시 쓴 답"));
  // Waited for, not a fixed 80 ms: the timer above starts before the frames are handled, and the abandonment reads the
  // transcript first (tailBridge). Where that read is slow (Windows CI, 2026-12-18) the words' 40 ms window closed after
  // a fixed wait did, and the check saw no row yet.
  for (const deadline = performance.now() + 2000; !deltas(appended).includes("msg_2:0=다시 쓴 답") && performance.now() < deadline;) await wait(10);
  const shown = timelineItems(reduce(appended)).flatMap(item => item.type === "assistant" && typeof item.text === "string" && item.text.trim() ? [item.text] : []);
  assert.deepEqual(shown, ["다시 쓴 답"], "the abandoned words are gone, the retry's words stay");
});

test("a CLI that never names lines keeps its streamed words until the transcript brings them", async t => {
  const { f, appended } = await opened(t);
  f.emitEphemeral(start("msg_1"));
  f.emitEphemeral(textBlock(0));
  f.emitEphemeral(words(0, "첫 답"));
  await wait(80);
  f.emitEphemeral(start("msg_2"));
  await wait(20);
  assert.equal(appended.some(e => e.kind === "assistant"), false, "no row is emptied without evidence the line will not come");
});

test("a narration that streamed as thinking stands where it was written, above the answer that streamed after it", async t => {
  const { f, appended } = await opened(t);
  const narration = { type: "thinking", thinking: "Reading the file", signature: signatureOf("narration") };
  f.emitEphemeral(start("msg_1"));
  f.emitEphemeral(thinkingBlock(0));
  f.emitEphemeral(thought(0, "Reading the file"));
  f.emitEphemeral(textBlock(1));
  f.emitEphemeral(words(1, "Here is the answer"));
  await wait(80);
  f.emit(durable("narration-line", "msg_1", [narration]));
  f.emit(durable("text-line", "msg_1", [{ type: "text", text: "Here is the answer" }]));
  await tick();
  fs.appendFileSync(f.file, line({ type: "assistant", uuid: "narration-line", sessionId: bridgeId, message: { id: "msg_1", model: "m", content: [narration] } }) + transcript("text-line", "msg_1", { type: "text", text: "Here is the answer" }));
  await f.sessions.pollDesktop();
  const rows = timelineItems(reduce(appended)).flatMap(item => item.type === "assistant" ? [item.text] : []);
  assert.deepEqual(rows, ["Reading the file", "Here is the answer"], "the narration row is above the answer");
  assert.equal(reduce(appended).items.filter(item => item.type === "thinking").length, 0, "the streamed thinking row became the narration row");
});

test("a delayed answer leaves the next progress live on screen and on a fresh replay", async t => {
  const { f } = await opened(t);
  const log = f.sessions.log(bridgeId);
  const live = [
    log.append({ kind: "state", state: "running" }),
    log.append({ kind: "delta", msg: "m:1", text: "Answer" }),
    log.append({ kind: "thinking", msg: "n:0", delta: true, desktopLive: true, text: "Next", block: 0 }),
    log.append({ kind: "assistant", msg: "m:1", model: "test", text: "Answer", tools: [] }),
  ];
  const replay = log.readAfter(live[0]!.seq - 1).events;
  assert.ok(!replay.some(e => e.kind === "delta"));
  for (const events of [live, replay]) {
    const shown = timelineItems(reduce(clientEvents(events, clientFeatures(["liveThinkingV1"]))));
    assert.deepEqual(shown.flatMap(i => i.type === "assistant" || i.type === "thinking" ? [[i.text, i.streaming]] : []), [["Answer", false], ["Next", true]]);
  }
  const next = log.append({ kind: "assistant", msg: "n:1", model: "test", text: "Done", tools: [] });
  assert.equal(timelineItems(reduce([...replay, next])).some(i => i.type === "thinking"), false);
});

test("a transcript line that comes late does not hide or end the next message's live thinking", async t => {
  const { f, appended } = await opened(t);
  f.emitEphemeral(start("msg_1"));
  f.emitEphemeral(thinkingBlock(0));
  f.emitEphemeral(thought(0, "first"));
  await wait(80);
  f.emit(durable("think-1", "msg_1", [{ type: "thinking", thinking: "first", signature: "" }]));
  f.emitEphemeral(stop(0));
  f.emitEphemeral(start("msg_2"));
  f.emitEphemeral(thinkingBlock(0));
  f.emitEphemeral(thought(0, "second"));
  await wait(150);
  assert.deepEqual(thinking(appended), ["msg_1:0/0=first"], "the second message waits for the first one's line");
  f.setNow(f.now() + 3_000);
  await wait(200);
  assert.deepEqual(thinking(appended), ["msg_1:0/0=first", "msg_2:0/0=second"], "the wait ended");
  f.emitEphemeral(thought(0, " more"));
  await wait(80);
  // The first message's line arrives after that, with no delta of the second message after it.
  fs.appendFileSync(f.file, line({ type: "assistant", uuid: "think-1", sessionId: bridgeId, message: { id: "msg_1", model: "m", content: [{ type: "thinking", thinking: "first", signature: "" }] } }));
  await f.sessions.pollDesktop();
  // The turn is still running (the idle the fixture's poll reports is left out).
  const view = reduce([...appended.filter(e => e.kind !== "state"), { kind: "state", state: "running", seq: Math.max(...appended.map(e => e.seq)) + 1, at: 0 }]);
  assert.deepEqual(view.items.flatMap(item => item.type === "thinking" ? [[item.key, item.text, item.streaming]] : []), [["hmsg_1:0:0", "first", false], ["hmsg_2:0:0", "second more", true]], "only the first row is finished");
  const tail = timelineItems(view).at(-1);
  assert.ok(tail?.type === "thinking" && tail.streaming && tail.text === "second more", "the live thinking is still the tail row, shown");
});
