import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Sessions } from "../src/sessions.ts";
import { bridgeFixture, bridgeId, environmentSession, line, tick } from "./bridge-fixture.ts";
import type { SessionEvent } from "../src/protocol.ts";

const answer = (id: string) => line({ type: "assistant", uuid: id, message: { model: "test", content: [{ type: "text", text: id }] } });
async function until(predicate: () => boolean): Promise<void> {
  const deadline = performance.now() + 1500;
  while (!predicate()) { assert.ok(performance.now() < deadline, "notification arrived before the 3 s poll"); await delay(10); }
}

// A phone's post to a bridge only runs for a session Ripple created itself in a Remote Control environment: the
// CLI of an app session the person opened drops it (#177), and its messages go through the mod. So the sends
// below are to that kind of session.
test("accepted bridge send pushes running immediately and masks cached/eventually consistent idle", async t => {
  const f = bridgeFixture(t);
  f.sessions.log(bridgeId);
  environmentSession(f);
  await f.sessions.pollDesktop();
  assert.equal(f.sessions.summaryOf(bridgeId)?.state, "idle");
  const calls = f.onSessions(), reads = f.stateReads();
  await f.sessions.send(bridgeId, "latency", "hello");
  assert.equal(f.sessions.summaryOf(bridgeId)?.state, "running");
  assert.equal(f.stateReads(), reads, "no poll needed to show running");
  assert.ok(f.onSessions() > calls);
  f.advance();
  await f.sessions.pollDesktop();
  assert.equal(f.sessions.summaryOf(bridgeId)?.state, "running", "fresh but not yet consistent idle is masked too");
  f.advance();
  f.status("running");
  await f.sessions.pollDesktop();
  f.advance();
  f.status("idle");
  await f.sessions.pollDesktop();
  assert.equal(f.sessions.summaryOf(bridgeId)?.state, "idle", "confirmed turn can finish normally");
});

test("an idle read started before the send cannot revert accepted running", async t => {
  let resolve!: (response: Response) => void;
  const f = bridgeFixture(t, { stateResponse: () => new Promise(r => { resolve = r; }) });
  f.sessions.log(bridgeId);
  environmentSession(f);
  const poll = f.sessions.pollDesktop();
  await tick();
  await f.sessions.send(bridgeId, "inflight", "hello");
  resolve(Response.json({ worker_status: "idle" }));
  await poll;
  assert.equal(f.sessions.summaryOf(bridgeId)?.state, "running");
  f.setNow(f.now() + 9001);
  assert.equal(f.sessions.summaryOf(bridgeId)?.state, "idle", "optimism is bounded");
});

test("another accepted bridge send never synthesizes idle or loses optimism on stream reconnect", async t => {
  let bodyless = false;
  const events: SessionEvent[] = [];
  const f = bridgeFixture(t, { streamBodyless: () => bodyless, onEvent: (_id, event) => events.push(event) });
  f.sessions.log(bridgeId);
  environmentSession(f);
  await f.sessions.pollDesktop();
  await f.sessions.send(bridgeId, "first", "hello");
  await tick();
  f.closeStream();
  // A terminal stream error marks the connection failed, so the next send reconnects it.
  bodyless = true;
  // Closing a healthy SSE stream itself reconnects internally; a bodyless reconnect is terminal.
  await delay(1050);
  f.advance();
  await f.sessions.pollDesktop();
  assert.equal(f.sessions.summaryOf(bridgeId)?.state, "running", "permission-stream reconnect preserves accepted running");
  events.length = 0;
  await f.sessions.send(bridgeId, "second", "hello again");
  await tick();
  assert.equal(f.sessions.summaryOf(bridgeId)?.state, "running");
  assert.equal(events.some(e => e.kind === "state" && e.state === "idle"), false);
});

test("failed bridge send leaves no optimistic running", async t => {
  const f = bridgeFixture(t, { failSend: true });
  f.sessions.log(bridgeId);
  environmentSession(f);
  await f.sessions.pollDesktop();
  await assert.rejects(async () => f.sessions.send(bridgeId, "failed", "hello"), /전송 결과를 확인할 수 없음/);
  assert.equal(f.posts.length, 1, "the post was really attempted (not refused before it)");
  assert.equal(f.sessions.summaryOf(bridgeId)?.state, "idle");
});

test("real fs.watch tails a bridge transcript without polling", async t => {
  const events: SessionEvent[] = [];
  const f = bridgeFixture(t, { onEvent: (_id, event) => events.push(event) });
  f.sessions.log(bridgeId);
  f.sessions.watchAttached(new Set([bridgeId]));
  // macOS's FSEvents starts a watch asynchronously and drops what changes before it is running: a
  // line appended in the same tick as `fs.watch` never arrived on macOS CI (2026-11-11, -12, -13).
  // A real transcript is watched for its whole life, and the poll catches a line that came earlier.
  await delay(250);
  const reads = f.stateReads();
  fs.appendFileSync(f.file, answer("watched"));
  await until(() => events.some(e => e.kind === "assistant" && e.msg === "watched"));
  assert.equal(f.stateReads(), reads);
  assert.equal(events.filter(e => e.kind === "assistant" && e.msg === "watched").length, 1);
});

test("detach closes watcher and cancels pending tail; polling still recovers missed lines", async t => {
  let changed = () => {}, closed = 0;
  const events: SessionEvent[] = [];
  const f = bridgeFixture(t, { watchTranscript: (_id, notify) => { changed = notify; return () => { closed++; }; }, onEvent: (_id, e) => events.push(e) });
  f.sessions.log(bridgeId);
  f.sessions.watchAttached(new Set([bridgeId]));
  fs.appendFileSync(f.file, answer("detached"));
  changed();
  f.sessions.watchAttached(new Set());
  assert.equal(closed, 1);
  changed();
  await delay(120);
  assert.equal(events.some(e => e.kind === "assistant" && e.msg === "detached"), false);
  await f.sessions.pollDesktop();
  assert.equal(events.some(e => e.kind === "assistant" && e.msg === "detached"), true);
});

test("watch failures fall back to polling; shutdown closes active watchers", async t => {
  let failed = (_error: unknown) => {}, closed = 0;
  const f = bridgeFixture(t, { watchTranscript: (_id, _notify, onError) => { failed = onError; return () => { closed++; }; } });
  f.sessions.log(bridgeId);
  f.sessions.watchAttached(new Set([bridgeId]));
  failed(new Error("unsupported watcher"));
  assert.equal(closed, 1);
  fs.appendFileSync(f.file, answer("fallback"));
  await f.sessions.pollDesktop();
  assert.ok(f.sessions.log(bridgeId).tail().events.some(e => e.kind === "assistant" && e.msg === "fallback"));
  f.sessions.shutdown();
  assert.equal(closed, 2, "poll retried a watcher and shutdown closed it");
});

test("a terminated bridge process closes its transcript watcher", async t => {
  let closed = 0;
  const f = bridgeFixture(t, { watchTranscript: () => () => { closed++; } });
  f.sessions.log(bridgeId);
  f.registry.clear();
  await f.sessions.pollDesktop();
  assert.equal(closed, 1);
  f.sessions.shutdown();
  assert.equal(closed, 1, "shutdown does not retain or close a terminated watch twice");
});

test("attached read-only desktop snapshots notify without polling and detach closes watcher", async t => {
  const events: SessionEvent[] = [];
  let changed = () => {}, closed = 0;
  const f = bridgeFixture(t, { registry: () => new Map(), watchTranscript: (_id, notify) => { changed = notify; return () => { closed++; }; }, onEvent: (_id, e) => events.push(e) });
  const before = f.sessions.log(bridgeId).epoch;
  f.sessions.watchAttached(new Set([bridgeId]));
  fs.appendFileSync(f.file, answer("tail-only"));
  changed();
  await until(() => events.some(e => e.kind === "assistant" && e.msg === "tail-only"));
  assert.equal(f.sessions.log(bridgeId).epoch, before, "an appended line extends the snapshot, it does not replace it");
  f.sessions.watchAttached(new Set());
  assert.equal(closed, 1);
});

test("a background worker that finishes while the parent transcript is unchanged reaches an attached phone under the same epoch", async t => {
  const events: SessionEvent[] = [];
  let changed = () => {};
  const f = bridgeFixture(t, { registry: () => new Map(), watchTranscript: (_id, notify) => { changed = notify; return () => {}; }, onEvent: (_id, e) => events.push(e) });
  const workers = path.join(path.dirname(f.file), bridgeId, "subagents");
  fs.mkdirSync(workers, { recursive: true });
  fs.writeFileSync(path.join(workers, "agent-bg.meta.json"), JSON.stringify({ toolUseId: "toolu_bg", model: "sol", description: "background worker" }));
  const worker = path.join(workers, "agent-bg.jsonl");
  fs.writeFileSync(worker, line({ isSidechain: true, type: "assistant", message: { model: "sol", stop_reason: "tool_use", content: [{ type: "tool_use", id: "t", name: "Read", input: {} }] } }));
  fs.appendFileSync(f.file, line({ type: "assistant", uuid: "launch", message: { model: "test", content: [{ type: "tool_use", id: "toolu_bg", name: "Agent", input: { description: "background worker", prompt: "go" } }] } }));
  const log = f.sessions.log(bridgeId);
  const epoch = log.epoch;
  const subagentStatus = () => log.tail(1 << 20).events.filter(e => e.kind === "subagent").at(-1);
  assert.equal(subagentStatus()?.kind === "subagent" && subagentStatus()!.status, "running");
  f.sessions.watchAttached(new Set([bridgeId]));
  // Something read the snapshot already (the session list does), so the poll below finds nothing new in the parent file.
  await f.sessions.pollDesktop();
  events.length = 0;
  fs.appendFileSync(worker, line({ isSidechain: true, type: "assistant", message: { model: "sol", stop_reason: "end_turn", content: [{ type: "text", text: "finished" }] } }));
  changed();
  await until(() => events.some(e => e.kind === "subagent" && e.status === "done"));
  assert.equal(f.sessions.log(bridgeId).epoch, epoch, "the snapshot was extended, not replaced");
});

test("a tail advance goes to cursors.json, not through the whole registry; a restart resumes from it unless the registry says otherwise", async t => {
  const f = bridgeFixture(t, { watchTranscript: () => null });
  await f.sessions.pollDesktop();
  f.sessions.log(bridgeId); // the phone opening the session makes it a bridged record
  f.sessions.watchAttached(new Set([bridgeId]));
  const host = path.join(f.root, "host");
  const registry = path.join(host, "sessions.json");
  const offsetOf = (dir: string, file = "sessions.json") => (JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as { transcriptOffset?: number }[])[0]?.transcriptOffset;
  // The first advance may change the session's state, which is a registry write of its own; later ones only move the cursor.
  fs.appendFileSync(f.file, answer("cursor-warm"));
  f.sessions.tailUnwatched();
  const started = offsetOf(host);
  assert.equal(typeof started, "number");
  fs.appendFileSync(f.file, answer("cursor-a"));
  f.sessions.tailUnwatched();
  fs.appendFileSync(f.file, answer("cursor-b"));
  f.sessions.tailUnwatched();
  const size = fs.statSync(f.file).size;
  const mem = () => (f.sessions as unknown as { records: Map<string, { transcriptOffset?: number }> }).records.get(bridgeId)!.transcriptOffset;
  assert.equal(mem(), size, "the tail read both lines");
  assert.equal(offsetOf(host), started, "the registry file was not rewritten for a tail advance");
  // Shutdown writes what is pending; a new host over the same folder resumes from there.
  f.sessions.shutdown();
  const cursors = JSON.parse(fs.readFileSync(path.join(host, "cursors.json"), "utf8")) as Record<string, { base: number; offset: number; session: string; ino: number }>;
  assert.deepEqual(cursors[bridgeId], { base: started, offset: size, session: bridgeId, ino: fs.statSync(f.file).ino }, "the cursor names the transcript it was read from");
  const reopen = () => new Sessions({ dir: host, desktopProjects: path.join(f.root, "projects"), router: { status: async () => ({ ok: true, proxyEnv: {} }), figures: async () => { throw new Error("unused"); } }, permissions: f.permissions, queryFn: () => { throw new Error("unused"); }, onEvent() {}, onSessions() {} });
  const resumed = reopen();
  assert.equal((resumed as unknown as { records: Map<string, { transcriptOffset?: number }> }).records.get(bridgeId)?.transcriptOffset, size);
  resumed.shutdown();
  // A registry that was rewritten or edited since the cursor began (a different offset) outranks it.
  const records = JSON.parse(fs.readFileSync(registry, "utf8")) as { transcriptOffset?: number }[];
  records[0]!.transcriptOffset = 1;
  fs.writeFileSync(registry, JSON.stringify(records));
  const edited = reopen();
  assert.equal((edited as unknown as { records: Map<string, { transcriptOffset?: number }> }).records.get(bridgeId)?.transcriptOffset, 1);
  edited.shutdown();
});

for (const change of ["session", "file"] as const) test(`a saved tail cursor is not used for another transcript (${change === "session" ? "the session /cleared in place to a new transcript" : "the transcript file was replaced"})`, async t => {
  const f = bridgeFixture(t, { watchTranscript: () => null });
  await f.sessions.pollDesktop();
  f.sessions.log(bridgeId);
  f.sessions.watchAttached(new Set([bridgeId]));
  const host = path.join(f.root, "host");
  const registry = path.join(host, "sessions.json");
  fs.appendFileSync(f.file, answer("cursor-warm"));
  f.sessions.tailUnwatched();
  fs.appendFileSync(f.file, answer("cursor-a"));
  f.sessions.tailUnwatched();
  const size = fs.statSync(f.file).size;
  f.sessions.shutdown();
  const records = JSON.parse(fs.readFileSync(registry, "utf8")) as { transcriptOffset?: number; sdkSessionId?: string }[];
  const cursor = (JSON.parse(fs.readFileSync(path.join(host, "cursors.json"), "utf8")) as Record<string, { base: number; offset: number }>)[bridgeId]!;
  assert.ok(cursor.offset > cursor.base && cursor.offset === size, "a cursor ahead of the registry was saved");
  // Two /clears in place leave the registry at offset 0 again, the base an earlier cursor of the first new transcript also had.
  if (change === "session") {
    records[0]!.sdkSessionId = "99999999-9999-4999-8999-999999999999";
    fs.writeFileSync(registry, JSON.stringify(records));
  } else {
    const copy = `${f.file}.copy`;
    fs.writeFileSync(copy, fs.readFileSync(f.file));
    fs.renameSync(copy, f.file);
  }
  const reopened = new Sessions({ dir: host, desktopProjects: path.join(f.root, "projects"), router: { status: async () => ({ ok: true, proxyEnv: {} }), figures: async () => { throw new Error("unused"); } }, permissions: f.permissions, queryFn: () => { throw new Error("unused"); }, onEvent() {}, onSessions() {} });
  t.after(() => reopened.shutdown());
  assert.equal((reopened as unknown as { records: Map<string, { transcriptOffset?: number }> }).records.get(bridgeId)?.transcriptOffset, cursor.base, "the registry's offset stands: the cursor was taken from another transcript");
});

test("an attached bridged session stays watched while its registry names no bridge; unattached ones wait for one", async t => {
  const events: SessionEvent[] = [];
  let armed = 0, closed = 0, changed = () => {};
  const f = bridgeFixture(t, { watchTranscript: (_id, notify) => { armed++; changed = notify; return () => { closed++; }; }, onEvent: (_id, e) => events.push(e) });
  // The phone opening the Desktop session makes it a bridged record; the bridge id then arms its watch.
  await f.sessions.pollDesktop();
  f.sessions.log(bridgeId);
  await f.sessions.pollDesktop();
  assert.equal(armed, 1, "the bridge id arms the watch as before");
  // The same Desktop process, with its registry entry no longer naming a bridge.
  f.registry.set(bridgeId, { sessionId: bridgeId, pid: 42, status: "idle" });
  await f.sessions.pollDesktop();
  assert.equal(closed, 1, "losing the bridge closes an unattached session's watch, as before");
  await f.sessions.pollDesktop();
  assert.equal(armed, 1, "an unattached session without a bridge id is not watched");
  f.sessions.watchAttached(new Set([bridgeId]));
  assert.equal(armed, 2, "an attached session is watched without a bridge id");
  await f.sessions.pollDesktop();
  assert.equal(armed, 2, "the poll keeps the watch it already has");
  fs.appendFileSync(f.file, answer("no-bridge"));
  changed();
  await until(() => events.some(e => e.kind === "assistant" && e.msg === "no-bridge"));
  f.sessions.watchAttached(new Set());
  assert.equal(closed, 2, "detach closes the watch again");
});

test("an attached bridged session whose watch cannot arm is tailed on the 1 s tick, and that time is counted", async t => {
  const events: SessionEvent[] = [];
  const f = bridgeFixture(t, { watchTranscript: () => null, onEvent: (_id, e) => events.push(e) });
  await f.sessions.pollDesktop();
  f.sessions.log(bridgeId); // the phone opening the session makes it a bridged record
  f.sessions.watchAttached(new Set([bridgeId]));
  assert.equal(f.sessions.unarmedWatchMs(), 0);
  fs.appendFileSync(f.file, answer("unarmed"));
  f.sessions.tailUnwatched();
  assert.ok(events.some(e => e.kind === "assistant" && e.msg === "unarmed"), "one tick tails the line without the 3 s poll");
  assert.equal(f.sessions.unarmedWatchMs(), 1000);
  fs.appendFileSync(f.file, answer("unarmed-again"));
  f.sessions.tailUnwatched();
  assert.ok(events.some(e => e.kind === "assistant" && e.msg === "unarmed-again"));
  assert.equal(f.sessions.unarmedWatchMs(), 2000);
  f.sessions.watchAttached(new Set());
  f.sessions.tailUnwatched();
  assert.equal(f.sessions.unarmedWatchMs(), 2000, "a detached session is not counted");
});
