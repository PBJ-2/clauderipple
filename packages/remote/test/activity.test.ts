// Live activity (activityV1): the wire validator, the host's reducer, the host routes and frames, old-client
// compatibility, the shared timeline merge, and a latency harness for mod push → host → client frame.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { loadConfig, saveConfig } from "../src/config.ts";
import { LocalControl, localSecret } from "../src/local-control.ts";
import { HostServer } from "../src/server.ts";
import { ActivityStore, CAPTION_CHARS, type ActivityChange } from "../src/activity-projection.ts";
import { validActivityPush, ACTIVITY_TOOLS_MAX, type ActivityPush, type ActivityToolPush } from "../src/desktop-observation.ts";
import { Sessions, summarize } from "../src/sessions.ts";
import { clientSessions } from "../src/client-compat.ts";
import { activityLine, activitySummary, liveToolMeta } from "../src/tool-details.ts";
import { redactCredentials } from "../src/tool-labels.ts";
import { applyActivityFrame, liveElapsedMs, reduce, timelineItems, withToolActivity, workerConversationItems, workerScope, type LiveActivity } from "../web/timeline.ts";
import type { ActivityFrame, SessionEvent, SessionSummary, ToolActivity } from "../src/protocol.ts";
import { phoneRequest } from "../../router/src/phone.ts";

const push = (over: Partial<ActivityPush> = {}): ActivityPush => ({ v: 1, session: "cli-1", producer: "p-one", generation: 0, seq: 1, sentAt: 1_000, cwd: "/work", ...over });
/** A row; a key given as undefined is left out (as the mod leaves it out). */
const tool = (over: { [K in keyof ActivityToolPush]?: ActivityToolPush[K] | undefined } = {}): ActivityToolPush => {
  const row: Record<string, unknown> = { id: "toolu_1", name: "Read", scope: "main", turnId: "turn-1", state: "running", startedAt: 1_000, input: { file_path: "/work/notes.md" }, ...over };
  for (const key of Object.keys(row)) if (row[key] === undefined) delete row[key];
  return row as unknown as ActivityToolPush;
};

function store(now = { t: 10_000 }) {
  const changes: { session: string; change: ActivityChange }[] = [];
  const s = new ActivityStore({ now: () => now.t, summarize, onChange: (session, change) => changes.push({ session, change }) });
  return { s, changes, now };
}

// ---- wire ------------------------------------------------------------------------------------------------------------

test("the push validator takes the mod's body and refuses anything else", () => {
  assert.equal(validActivityPush(push({ status: { turnId: "turn-1", phase: "tool", startedAt: 1, phaseAt: 2, tool: { id: "toolu_1", name: "Read", input: { file_path: "/a" } }, caption: "Reading a" }, tools: [tool()] })), true);
  assert.equal(validActivityPush(push({ status: null })), true);
  assert.equal(validActivityPush({ ...push(), extra: 1 }), false);
  assert.equal(validActivityPush(push({ v: 2 as never })), false);
  assert.equal(validActivityPush(push({ producer: "bad producer" })), false);
  assert.equal(validActivityPush(push({ tools: [tool({ state: "maybe" as never })] })), false);
  assert.equal(validActivityPush(push({ tools: [tool({ input: { content: "x".repeat(401) } })] })), false);
  assert.equal(validActivityPush(push({ tools: [tool({ input: { nested: { a: 1 } as never } })] })), false);
  assert.equal(validActivityPush(push({ tools: Array.from({ length: ACTIVITY_TOOLS_MAX + 1 }, (_, i) => tool({ id: `t${i}` })) })), false);
  assert.equal(validActivityPush(push({ status: { turnId: "t", phase: "sleeping" as never, startedAt: 1, phaseAt: 1 } })), false);
});

// ---- reducer ---------------------------------------------------------------------------------------------------------

test("live fragments are bounded, accepted at most once and timed without logging words", () => {
  const live = [{ turnId: "turn-1", step: 0, index: 1, offset: 0, kind: "text" as const, text: "private", startedAt: 999 }];
  const body = push({ live });
  assert.equal(validActivityPush(body), true);
  for (const bad of [{ offset: -1 }, { kind: "tool" }, { text: "x".repeat(8193) }, { input: "x" }]) {
    assert.equal(validActivityPush({ ...body, live: [{ ...live[0], ...bad }] }), false);
  }
  const logs: string[] = [];
  let now = 1005;
  const s = new ActivityStore({ summarize, now: () => now, log: line => logs.push(line), onChange() {} });
  assert.equal(s.push("cli-1", body).ok, true);
  assert.equal(s.push("cli-1", body).ok, false);
  s.sweep();
  assert.deepEqual(logs, []);
  now += 60_000; s.sweep(); now += 60_000; s.sweep();
  assert.deepEqual(logs, ["[activity] push n=1 p50=5ms p90=5ms max=5ms"]);
});

test("a call runs, ends with its measured duration, and a late `running` never reopens it", () => {
  const { s, changes } = store();
  s.push("cli-1", push({ seq: 1, tools: [tool()] }));
  s.push("cli-1", push({ seq: 2, tools: [tool({ state: "done", endedAt: 1_750, input: undefined })] }));
  s.push("cli-1", push({ seq: 3, tools: [tool({ state: "running" })] }));
  const rows = s.snapshot("cli-1").tools;
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], { id: "toolu_1", name: "Read", scope: "main", turnId: "turn-1", state: "done", summary: "notes.md", meta: "notes.md", startedAt: 1_000, endedAt: 1_750, durationMs: 750 });
  // The third push changed nothing: no change is announced for it.
  assert.equal(changes.length, 2);
});

test("an error is refined into an interruption, never the other way round; a refusal keeps its reason", () => {
  const { s } = store();
  s.push("cli-1", push({ seq: 1, tools: [tool({ state: "error", endedAt: 1_200 })] }));
  s.push("cli-1", push({ seq: 2, tools: [tool({ state: "interrupted", endedAt: 1_300 })] }));
  s.push("cli-1", push({ seq: 3, tools: [tool({ state: "error" })] }));
  assert.equal(s.snapshot("cli-1").tools[0]!.state, "interrupted");
  s.push("cli-1", push({ seq: 4, tools: [tool({ id: "toolu_2", name: "Write", state: "error", reason: "denied", startedAt: undefined, endedAt: 1_400, input: { file_path: "/work/b.ts" } })] }));
  assert.deepEqual(s.snapshot("cli-1").tools[1], { id: "toolu_2", name: "Write", scope: "main", turnId: "turn-1", state: "error", reason: "denied", summary: "b.ts", meta: "b.ts", endedAt: 1_400 });
});

test("parallel calls and the same id in another scope keep rows of their own", () => {
  const { s } = store();
  s.push("cli-1", push({ tools: [tool(), tool({ id: "toolu_2", name: "Bash", input: { command: "npm test", description: "Run the tests" } }), tool({ scope: "agent-7", turnId: undefined })] }));
  s.push("cli-1", push({ seq: 2, tools: [tool({ id: "toolu_2", name: "Bash", state: "done", endedAt: 4_000, input: undefined })] }));
  const rows = s.snapshot("cli-1").tools;
  assert.deepEqual(rows.map(row => [row.scope, row.id, row.state]), [["main", "toolu_1", "running"], ["main", "toolu_2", "done"], ["agent-7", "toolu_1", "running"]]);
  assert.equal(rows[1]!.meta, "Run the tests");
  assert.equal(rows[1]!.durationMs, 3_000);
});

test("an older producer's or an earlier push is refused; a new generation starts with no status", () => {
  const { s } = store();
  const status = { turnId: "turn-1", phase: "thinking" as const, startedAt: 1_000, phaseAt: 1_100 };
  assert.deepEqual(s.push("cli-1", push({ seq: 5, sentAt: 2_000, status })), { ok: true, reset: true, running: 0 });
  assert.deepEqual(s.push("cli-1", push({ seq: 5, sentAt: 2_000 })), { ok: false, reason: "stale" });
  assert.deepEqual(s.push("cli-1", push({ seq: 4, sentAt: 2_100 })), { ok: false, reason: "stale" });
  // Another process (a restarted CLI) takes over only with a newer clock; the old one is then refused.
  assert.deepEqual(s.push("cli-1", push({ producer: "p-two", seq: 1, sentAt: 1_900 })), { ok: false, reason: "stale" });
  assert.deepEqual(s.push("cli-1", push({ producer: "p-two", seq: 1, sentAt: 2_500, status: { ...status, turnId: "turn-9" } })), { ok: true, running: 0 });
  assert.deepEqual(s.push("cli-1", push({ producer: "p-one", seq: 6, sentAt: 2_400, status })), { ok: false, reason: "stale" });
  assert.equal(s.activity("cli-1")!.turnId, "turn-9");
  assert.deepEqual(s.push("cli-1", push({ producer: "p-two", seq: 2, generation: 1, sentAt: 2_600 })), { ok: true, running: 0 });
  assert.equal(s.activity("cli-1"), undefined);
  assert.deepEqual(s.push("cli-1", push({ producer: "p-two", seq: 3, generation: 0, sentAt: 2_700 })), { ok: false, reason: "stale" });
});

test("a session whose id moves on to another conversation drops the old one's line and rows, and takes in the new one's", () => {
  const { s, changes } = store();
  const status = { turnId: "turn-1", phase: "tool" as const, startedAt: 1_000, phaseAt: 1_000, tool: { id: "toolu_1", name: "Read", input: { file_path: "/work/notes.md" } } };
  s.push("phone-id", push({ seq: 1, status, tools: [tool()] }));
  const before = changes.length;
  // A /clear in place: nothing heard yet under the new CLI id.
  s.restart("phone-id", "cli-2");
  assert.deepEqual(s.snapshot("phone-id"), { activity: null, tools: [] });
  assert.deepEqual(changes.slice(before), [{ session: "phone-id", change: { summary: true, tools: [], reset: true } }]);
  // The same producer's next push (its new generation) folds in as before.
  assert.equal(s.push("phone-id", push({ seq: 2, generation: 1, tools: [tool({ id: "toolu_9" })] })).ok, true);
  assert.deepEqual(s.snapshot("phone-id").tools.map(row => row.id), ["toolu_9"]);
  // The new conversation was already heard under its own id (its push came before the move): it moves in.
  s.push("cli-3", push({ producer: "p-three", seq: 1, status: { ...status, turnId: "turn-3" }, tools: [tool({ id: "toolu_3" })] }));
  const revision = s.activity("phone-id") ? s.activity("phone-id")!.revision : 0;
  s.restart("phone-id", "cli-3");
  assert.deepEqual(s.snapshot("phone-id").tools.map(row => row.id), ["toolu_3"]);
  assert.equal(s.activity("phone-id")!.turnId, "turn-3");
  assert.ok(s.activity("phone-id")!.revision > revision);
  assert.deepEqual(s.snapshot("cli-3"), { activity: null, tools: [] });
  assert.deepEqual(changes.at(-1), { session: "phone-id", change: { summary: true, tools: [], reset: true } });
  // Nothing held: nothing to tell.
  const quiet = changes.length;
  s.restart("other", "cli-4");
  assert.equal(changes.length, quiet);
});

test("a turn that ended is not revived by a status that arrives after its end", () => {
  const { s } = store();
  s.push("cli-1", push({ seq: 1, status: { turnId: "turn-1", phase: "tool", startedAt: 1_000, phaseAt: 1_200, tool: { id: "toolu_1", name: "Read", input: { file_path: "/work/notes.md" } } } }));
  assert.equal(s.activity("cli-1")!.phase, "tool");
  s.push("cli-1", push({ seq: 2, status: { turnId: "turn-1", phase: "idle", startedAt: 3_000, phaseAt: 3_000 } }));
  assert.equal(s.activity("cli-1"), undefined);
  s.push("cli-1", push({ seq: 3, status: { turnId: "turn-1", phase: "responding", startedAt: 1_000, phaseAt: 2_000 } }));
  assert.equal(s.activity("cli-1"), undefined);
  s.push("cli-1", push({ seq: 4, status: { turnId: "turn-2", phase: "requesting", startedAt: 4_000, phaseAt: 4_000 } }));
  assert.equal(s.activity("cli-1")!.turnId, "turn-2");
});

test("the status line names its call with the call's own start, a redacted summary, and the desktop's words only as given", () => {
  const { s } = store();
  s.push("cli-1", push({ seq: 1, tools: [tool({ id: "toolu_b", name: "Bash", startedAt: 1_500, input: { command: "curl -H 'Authorization: Bearer sk-live-abcdef0123456789abcdef' https://api.example.com" } })], status: { turnId: "turn-1", phase: "tool", startedAt: 1_000, phaseAt: 1_500, tool: { id: "toolu_b", name: "Bash", input: { command: "curl -H 'Authorization: Bearer sk-live-abcdef0123456789abcdef' https://api.example.com" } }, caption: "Running curl" } }));
  const activity = s.activity("cli-1")!;
  assert.equal(activity.tool!.startedAt, 1_500);
  assert.doesNotMatch(activity.tool!.summary, /sk-live-abcdef/);
  assert.doesNotMatch(JSON.stringify(s.snapshot("cli-1")), /sk-live-abcdef/);
  assert.deepEqual(activity.caption, { text: "Running curl", source: "desktopRender" });
});

test("a status the mod stops renewing turns stale, then goes; a push brings it back fresh", () => {
  const { s, changes, now } = store();
  s.push("cli-1", push({ seq: 1, status: { turnId: "turn-1", phase: "thinking", startedAt: 1_000, phaseAt: 1_000 } }));
  now.t += 14_000; s.sweep();
  assert.equal(s.activity("cli-1")!.stale, undefined);
  now.t += 2_000; s.sweep();
  assert.equal(s.activity("cli-1")!.stale, true);
  s.push("cli-1", push({ seq: 2, status: { turnId: "turn-1", phase: "thinking", startedAt: 1_000, phaseAt: 1_000 } }));
  assert.equal(s.activity("cli-1")!.stale, undefined);
  now.t += 121_000; s.sweep();
  assert.equal(s.activity("cli-1"), undefined);
  assert.ok(changes.filter(c => c.change.summary).length >= 4);
});

// ---- presentation ----------------------------------------------------------------------------------------------------

test("the live line is the desktop's own words when given, else the Claude app's tool verbs, else thinking / working", () => {
  assert.deepEqual(activityLine({ phase: "tool", tool: { name: "Read", meta: "notes.md" }, caption: { text: "Reading notes.md" } }, "en"), { text: "Reading notes.md", exact: true });
  assert.deepEqual(activityLine({ phase: "tool", tool: { name: "Read", meta: "notes.md" } }, "en"), { text: "Reading notes.md", exact: false });
  assert.deepEqual(activityLine({ phase: "tool", tool: { name: "Read", meta: "notes.md" } }, "ko"), { text: "읽는 중 notes.md", exact: false });
  assert.deepEqual(activityLine({ phase: "tool", tool: { name: "Bash", meta: "Run the tests" } }, "en"), { text: "Running Run the tests", exact: false });
  assert.deepEqual(activityLine({ phase: "tool", tool: { name: "mcp__plugin_easel_easel__draw_shapes", meta: "" } }, "en"), { text: "Using easel: draw shapes", exact: false });
  assert.deepEqual(activityLine({ phase: "tool", tool: { name: "SendMessage", meta: "" } }, "en"), { text: "Using send message", exact: false });
  assert.deepEqual(activityLine({ phase: "thinking" }, "ko"), { text: "생각 중", exact: false });
  assert.deepEqual(activityLine({ phase: "responding" }, "en"), { text: "Working", exact: false });
  assert.equal(liveToolMeta("Grep", { pattern: "needle" }, "needle"), "needle");
  assert.equal(liveToolMeta("WebFetch", { url: "https://example.com/a/b" }, ""), "example.com");
});

const ev = (seq: number, body: Record<string, unknown>): SessionEvent => ({ seq, at: seq * 100, ...body }) as SessionEvent;
const frame = (over: Partial<ActivityFrame>): ActivityFrame => ({ t: "activity", session: "s", activity: null, tools: [], at: 5_000, ...over });
const activity = (turnId = "turn-1") => ({ turnId, phase: "tool" as const, startedAt: 1_000, phaseAt: 1_000, revision: 1, at: 5_000 });
/** A host row; a key given as undefined is left out (as the host leaves it out). */
const row = (over: { [K in keyof ToolActivity]?: ToolActivity[K] | undefined } = {}): ToolActivity => {
  const out: Record<string, unknown> = { id: "toolu_1", name: "Read", scope: "main", turnId: "turn-1", state: "running", summary: "notes.md", meta: "notes.md", startedAt: 1_000, ...over };
  for (const key of Object.keys(out)) if (out[key] === undefined) delete out[key];
  return out as unknown as ToolActivity;
};

test("a live call is drawn before the transcript has it, keeps its row key when it does, and shows how it ended before its result", () => {
  let live: LiveActivity | undefined = applyActivityFrame(undefined, frame({ activity: activity(), tools: [row()], reset: true }), 10_000);
  const events = [ev(1, { kind: "user", text: "Read notes.md", clientMsgId: "m1" }), ev(2, { kind: "state", state: "running" })];
  const early = timelineItems(withToolActivity(reduce(events), live));
  const group = early.at(-1)!;
  assert.equal(group.type, "toolGroup");
  assert.equal(group.key, "gtoolu_1");
  assert.equal(group.type === "toolGroup" && group.rows[0]!.type === "tool" ? group.rows[0]!.tool.live?.state : null, "running");
  // The transcript catches up: same key, now the transcript's row with the live state merged in.
  const withCall = [...events, ev(3, { kind: "assistant", msg: "msg_1", model: "m", text: "", tools: [{ id: "toolu_1", name: "Read", summary: "notes.md", input: "{\"file_path\":\"/work/notes.md\"}" }] })];
  live = applyActivityFrame(live, frame({ activity: activity(), tools: [row({ state: "done", endedAt: 1_400, durationMs: 400 })] }), 10_100);
  const later = timelineItems(withToolActivity(reduce(withCall), live));
  const same = later.at(-1)!;
  assert.equal(same.key, "gtoolu_1");
  const call = same.type === "toolGroup" && same.rows[0]!.type === "tool" ? same.rows[0]!.tool : null;
  assert.deepEqual(call?.live, { state: "done", startedAt: 1_000, endedAt: 1_400, durationMs: 400 });
  assert.equal(call?.result, undefined);
  assert.equal(call?.input, "{\"file_path\":\"/work/notes.md\"}");
  // The result row then arrives as before: the transcript's text, the live duration beside it.
  const done = timelineItems(withToolActivity(reduce([...withCall, ev(4, { kind: "tool_result", toolUseId: "toolu_1", ok: true, text: "contents" })]), live)).at(-1)!;
  const settled = done.type === "toolGroup" && done.rows[0]!.type === "tool" ? done.rows[0]!.tool : null;
  assert.equal(settled?.result?.text, "contents");
  assert.equal(settled?.live?.durationMs, 400);
});

test("no clock runs on a call whose turn is over, and a late `running` frame does not reopen an ended call", () => {
  let live = applyActivityFrame(undefined, frame({ activity: activity(), tools: [row({ state: "done", endedAt: 1_500, durationMs: 500 })], reset: true }), 1);
  live = applyActivityFrame(live, frame({ activity: activity(), tools: [row()] }), 2);
  assert.equal([...live.tools.values()][0]!.state, "done");
  live = applyActivityFrame(live, frame({ activity: activity(), tools: [row({ id: "toolu_2" })] }), 3);
  const events = [ev(1, { kind: "assistant", msg: "a", model: "m", text: "", tools: [{ id: "toolu_2", name: "Read", summary: "x" }] })];
  assert.equal(withToolActivity(reduce(events), live).items.flatMap(i => i.type === "assistant" ? i.tools : [])[0]!.live?.state, "running");
  // The turn is over (the list says no turn runs): the open call shows no live state, and no row is invented.
  live = applyActivityFrame(live, frame({ activity: null }), 4);
  const view = withToolActivity(reduce(events), live);
  assert.equal(view.items.flatMap(i => i.type === "assistant" ? i.tools : [])[0]!.live, undefined);
  assert.equal(view.items.filter(i => i.key.startsWith("L")).length, 0);
  // An attach replaces everything held.
  live = applyActivityFrame(live, frame({ activity: null, tools: [], reset: true }), 5);
  assert.equal(live.tools.size, 0);
});

test("elapsed time is the host's own measure plus the time since the frame arrived, whatever the phone's clock says", () => {
  // Host: started at 1 000, frame built at 5 000 → 4 s; the phone received it at its own 900 000 and it is now 902 500.
  assert.equal(liveElapsedMs(1_000, { at: 5_000, receivedAt: 900_000 }, 902_500), 6_500);
  assert.equal(liveElapsedMs(1_000, { at: 5_000, receivedAt: 900_000 }, 899_000), 4_000);
});

test("a client that did not announce activityV1 gets the summary it always had", () => {
  const summary = { id: "s", activity: { ...activity(), revision: 1 } } as unknown as SessionSummary;
  assert.equal(clientSessions([summary], new Set()).at(0)!.activity, undefined);
  assert.equal(clientSessions([summary], new Set(["activityV1", "queueSending"])).at(0)!.activity?.turnId, "turn-1");
});

// ---- host: routes, frames, compatibility, latency --------------------------------------------------------------------

/** The one log every session reads in the fixture: a test may give it events to send. */
interface FixtureLog { epoch: string; lastSeq: number; tail: () => { events: SessionEvent[]; hasOlder: boolean }; readAfter: (seq: number) => { events: SessionEvent[]; more: boolean } }
interface Fixture { base: string; port: number; token: string; secret: string; dir: string; store: ActivityStore; host: HostServer; log: FixtureLog }
/** `listed`: the ids the phones' list holds, read at every list (a test may change it). */
async function fixture(t: import("node:test").TestContext, opts: { listed?: string[] } = {}): Promise<Fixture> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ripple-activity-"));
  const cfg = loadConfig(dir);
  saveConfig(cfg, dir);
  let host: HostServer | null = null;
  const activityStore = new ActivityStore({ summarize, onChange: (session, change) => host?.onActivity(session, change) });
  const summary = (id: string): SessionSummary => ({ id, title: id, cwd: "/work", model: "m", effort: null, state: "running", pending: 0, createdAt: 1, updatedAt: 1, lastSeq: 0, epoch: "e1" });
  const log: FixtureLog = { epoch: "e1", lastSeq: 0, tail: () => ({ events: [], hasOlder: false }), readAfter: () => ({ events: [], more: false }) };
  const sessions = {
    list: () => (opts.listed ?? ["cli-1", "cli-2"]).map(summary), groups: () => undefined, has: (id: string) => id === "cli-1" || id === "cli-2", log: () => log,
    syncBridge: async () => {}, repairFiles: () => {}, summaryOf: (id: string) => summary(id), successor: () => undefined,
    pollDesktop: async () => {}, pollQueued: () => {}, tailUnwatched: () => {}, watchAttached: () => {},
  };
  const local = new LocalControl({ dir, config: cfg, version: "test", hostPublicKey: "k", phones: () => [], rotate: () => {}, activity: body => activityStore.push(body.session, body) });
  host = new HostServer({
    listen: "127.0.0.1", port: 0, token: cfg.token, webDir: fileURLToPath(new URL("../web", import.meta.url)),
    sessions: sessions as never, router: { status: async () => ({ ok: true, proxyEnv: {} }), models: async () => [] },
    hostName: "test", version: "test", recentCli: async () => [], local, activity: activityStore,
  });
  await host.listen();
  t.after(async () => { await host!.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const port = host.address().port;
  return { base: `http://127.0.0.1:${port}`, port, token: cfg.token, secret: localSecret(dir), dir, store: activityStore, host, log };
}

/** A phone socket: every frame it receives, with the time it arrived. */
async function phone(t: import("node:test").TestContext, f: Fixture, features: string[], id: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${f.port}/ws`);
  ws.on("error", () => {});
  t.after(() => ws.terminate());
  const frames: { at: number; msg: Record<string, unknown> }[] = [];
  const waiters: (() => void)[] = [];
  ws.on("message", data => { frames.push({ at: performance.now(), msg: JSON.parse(String(data)) }); for (const w of waiters.splice(0)) w(); });
  await once(ws, "open");
  ws.send(JSON.stringify({ t: "hello", token: f.token, clientId: id, features }));
  const next = async (match: (m: Record<string, unknown>) => boolean, from = 0, ms = 2_000): Promise<{ at: number; msg: Record<string, unknown> }> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const found = frames.slice(from).find(fr => match(fr.msg));
      if (found) return found;
      if (Date.now() > deadline) throw new Error("no matching frame");
      await new Promise<void>(resolve => { waiters.push(resolve); setTimeout(resolve, 50); });
    }
  };
  await next(m => m.t === "ready");
  return { ws, frames, next, send: (m: unknown) => ws.send(JSON.stringify(m)) };
}

const post = (f: Fixture, body: unknown) => fetch(`${f.base}/local/activity`, { method: "POST", headers: { "x-ripple-local": f.secret }, body: JSON.stringify(body) });

test("the host takes a valid push (and refuses a stale or malformed one); new clients get the line, old ones nothing new", async t => {
  const f = await fixture(t);
  const fresh = await phone(t, f, ["activityV1"], "new-phone");
  const old = await phone(t, f, [], "old-phone");
  assert.equal((await post(f, { ...push(), extra: true })).status, 400);
  assert.equal((await post(f, push({ seq: 1, status: { turnId: "turn-1", phase: "thinking", startedAt: 1, phaseAt: 2 } }))).status, 200);
  assert.equal((await post(f, push({ seq: 1 }))).status, 409);
  // The new phone hears the line with nobody attached; the old phone hears nothing of it.
  const line = await fresh.next(m => m.t === "activity");
  assert.deepEqual((line.msg.activity as { phase: string }).phase, "thinking");
  assert.deepEqual(line.msg.tools, []);
  // Tool rows go only to a phone attached to the session.
  const before = fresh.frames.length;
  assert.equal((await post(f, push({ seq: 2, tools: [tool()] }))).status, 200);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(fresh.frames.slice(before).some(fr => fr.msg.t === "activity" && (fr.msg.tools as unknown[]).length > 0), false);
  // Attaching sends the whole set (reset), then each change.
  fresh.send({ t: "attach", session: "cli-1" });
  const snapshot = await fresh.next(m => m.t === "activity" && m.reset === true);
  assert.deepEqual((snapshot.msg.tools as { id: string; state: string }[]).map(r => [r.id, r.state]), [["toolu_1", "running"]]);
  const mark = fresh.frames.length;
  assert.equal((await post(f, push({ seq: 3, tools: [tool({ state: "done", endedAt: 1_300 })] }))).status, 200);
  const done = await fresh.next(m => m.t === "activity" && (m.tools as unknown[]).length > 0, mark);
  assert.equal((done.msg.tools as { durationMs: number }[])[0]!.durationMs, 300);
  // The list the new phone reads carries the line; the old phone's does not, and it never got an activity frame.
  fresh.send({ t: "ping", n: 1 });
  old.send({ t: "attach", session: "cli-1" });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(old.frames.some(fr => fr.msg.t === "activity"), false);
  const oldReady = old.frames.find(fr => fr.msg.t === "ready")!.msg as { sessions: SessionSummary[] };
  assert.equal(oldReady.sessions.some(s => "activity" in s), false);
  f.host.onSessions();
  const list = await fresh.next(m => m.t === "sessions");
  assert.equal((list.msg.sessions as SessionSummary[]).find(s => s.id === "cli-1")!.activity?.phase, "thinking");
});

test("a reconnecting phone gets the current snapshot: the host's newest state, not a replay of every transition", async t => {
  const f = await fixture(t);
  for (let seq = 1; seq <= 5; seq++) assert.equal((await post(f, push({ seq, tools: [tool({ id: `toolu_${seq}` }), ...(seq > 1 ? [tool({ id: `toolu_${seq - 1}`, state: "done", endedAt: 1_000 + seq * 100 })] : [])] }))).status, 200);
  const again = await phone(t, f, ["activityV1"], "phone");
  again.send({ t: "attach", session: "cli-1" });
  const snapshot = await again.next(m => m.t === "activity" && m.reset === true);
  assert.deepEqual((snapshot.msg.tools as { id: string; state: string }[]).map(r => `${r.id}:${r.state}`), ["toolu_1:done", "toolu_2:done", "toolu_3:done", "toolu_4:done", "toolu_5:running"]);
});

function percentile(sorted: number[], p: number): number { return sorted[Math.min(sorted.length - 1, Math.ceil(p / 100 * sorted.length) - 1)]!; }

test("latency harness: mod push → router hop → host → phone frame (+ timeline fold), p95 under 1 s on the direct socket", async t => {
  const f = await fixture(t);
  // The router's own forwarding (phone.ts): it reads the host's port and secret from the host's folder.
  fs.writeFileSync(path.join(f.dir, "host.json"), JSON.stringify({ port: f.port }));
  const viewer = await phone(t, f, ["activityV1"], "watcher");
  const lister = await phone(t, f, ["activityV1"], "lister");
  viewer.send({ t: "attach", session: "cli-1" });
  await viewer.next(m => m.t === "activity" && m.reset === true);
  const hop: number[] = [], toRows: number[] = [], toList: number[] = [], fold: number[] = [];
  const events = Array.from({ length: 400 }, (_, i) => ev(i + 1, i % 2 ? { kind: "assistant", msg: `m${i}`, model: "x", text: "", tools: [{ id: `old${i}`, name: "Read", summary: "a" }] } : { kind: "user", text: "go", clientMsgId: `c${i}` }));
  let live: LiveActivity | undefined;
  const N = 120;
  for (let i = 1; i <= N; i++) {
    const rowsFrom = viewer.frames.length, listFrom = lister.frames.length;
    const id = `toolu_lat${i}`;
    const body = JSON.stringify(push({ seq: i, sentAt: Date.now(), status: { turnId: "turn-1", phase: i % 2 ? "tool" : "requesting", startedAt: 1_000, phaseAt: i, ...(i % 2 ? { tool: { id, name: "Read", input: { file_path: "/work/notes.md" } } } : {}) }, tools: [tool({ id, state: i % 3 ? "running" : "done", endedAt: i % 3 ? undefined : 2_000 })] }));
    const sent = performance.now();
    const answer = await phoneRequest("activity", "POST", body, { home: f.dir });
    hop.push(performance.now() - sent);
    assert.equal(answer.status, 200);
    const rows = await viewer.next(m => m.t === "activity" && (m.tools as { id: string }[]).some(r => r.id === id), rowsFrom);
    toRows.push(rows.at - sent);
    const listed = await lister.next(m => m.t === "activity", listFrom);
    toList.push(listed.at - sent);
    const start = performance.now();
    live = applyActivityFrame(live, rows.msg as unknown as ActivityFrame, Date.now());
    timelineItems(withToolActivity(reduce(events), live));
    fold.push(performance.now() - start);
    // The list line is capped at one per 100 ms per session: space the transitions as a working turn does.
    await new Promise(resolve => setTimeout(resolve, 105));
  }
  const report = (name: string, samples: number[]) => {
    const sorted = [...samples].sort((a, b) => a - b);
    const over = samples.filter(ms => ms > 1_000);
    t.diagnostic(`${name}: n=${samples.length} p50=${percentile(sorted, 50).toFixed(1)}ms p95=${percentile(sorted, 95).toFixed(1)}ms max=${sorted.at(-1)!.toFixed(1)}ms over1s=${over.length}`);
    return { p95: percentile(sorted, 95), over };
  };
  report("router→host hop (POST answered)", hop);
  const rows = report("push → attached phone tool-row frame", toRows);
  const listed = report("push → list watcher status frame", toList);
  report("phone timeline fold (applyActivityFrame + withToolActivity + timelineItems, 400 events)", fold);
  assert.ok(rows.p95 < 1_000, `tool rows p95 ${rows.p95}`);
  assert.ok(listed.p95 < 1_000, `status line p95 ${listed.p95}`);
  assert.deepEqual(rows.over, []);
});

// ---- round-1 review fixes ----------------------------------------------------------------------------------------------

test("the desktop's spinner words are redacted and cut like any call's words before any watcher gets them", () => {
  const { s } = store();
  const secret = "curl -H 'Authorization: Bearer sk-live-abcdef0123456789abcdef' https://api.example.com";
  s.push("cli-1", push({ seq: 1, status: { turnId: "turn-1", phase: "tool", startedAt: 1_000, phaseAt: 1_000, caption: `Running ${secret}` } }));
  const caption = s.activity("cli-1")!.caption!.text;
  assert.doesNotMatch(caption, /sk-live-abcdef/);
  assert.match(caption, /^Running curl/);
  s.push("cli-1", push({ seq: 2, status: { turnId: "turn-1", phase: "tool", startedAt: 1_000, phaseAt: 1_000, caption: `Reading ${"word ".repeat(39)}` } }));
  assert.ok(Array.from(s.activity("cli-1")!.caption!.text).length <= CAPTION_CHARS);
});

test("once a newer producer has the session, the one it replaced is refused even with a later clock", () => {
  const { s } = store();
  assert.deepEqual(s.push("cli-1", push({ producer: "p-old", seq: 4, sentAt: 2_000, status: { turnId: "turn-1", phase: "thinking", startedAt: 1_000, phaseAt: 1_000 } })).ok, true);
  assert.equal(s.push("cli-1", push({ producer: "p-new", seq: 1, sentAt: 2_100, status: { turnId: "turn-9", phase: "thinking", startedAt: 2_100, phaseAt: 2_100 } })).ok, true);
  // The outgoing process flushes late, stamped after its replacement's push: it does not take the session back.
  assert.deepEqual(s.push("cli-1", push({ producer: "p-old", seq: 5, sentAt: 2_500, status: { turnId: "turn-1", phase: "tool", startedAt: 1_000, phaseAt: 2_400 } })), { ok: false, reason: "stale" });
  assert.equal(s.activity("cli-1")!.turnId, "turn-9");
});

test("an end of any turn ends the turn shown: A shown, then A ends and B starts and ends before the next push", () => {
  const { s } = store();
  s.push("cli-1", push({ seq: 1, status: { turnId: "turn-A", phase: "tool", startedAt: 1_000, phaseAt: 1_000 } }));
  s.push("cli-1", push({ seq: 2, status: { turnId: "turn-B", phase: "idle", startedAt: 3_000, phaseAt: 3_000 } }));
  assert.equal(s.activity("cli-1"), undefined);
  // Neither turn comes back on a delayed status of its own.
  s.push("cli-1", push({ seq: 3, status: { turnId: "turn-A", phase: "responding", startedAt: 1_000, phaseAt: 2_000 } }));
  assert.equal(s.activity("cli-1"), undefined);
});

test("a host that holds nothing earlier of a producer says so (reset), over the local route too; an oversized push is 413", async t => {
  const { s } = store();
  assert.deepEqual(s.push("cli-1", push({ producer: "p-a", seq: 1 })), { ok: true, running: 0 });
  assert.deepEqual(s.push("cli-1", push({ producer: "p-a", seq: 2 })), { ok: true, running: 0 });
  // A restarted host: a producer heard first at seq 7 has sent rows this host never got.
  assert.deepEqual(s.push("cli-2", push({ session: "cli-2", producer: "p-a", seq: 7 })), { ok: true, reset: true, running: 0 });
  const f = await fixture(t);
  const first = await post(f, push({ seq: 9 }));
  assert.deepEqual(await first.json(), { ok: true, reset: true, running: 0 });
  assert.deepEqual(await (await post(f, push({ seq: 10 }))).json(), { ok: true, running: 0 });
  assert.equal((await post(f, { ...push({ seq: 11 }), cwd: "x".repeat(70_000) })).status, 413);
});

test("a call held by a permission ask has no clock while it waits; its time is its run once answered; a refusal has none", () => {
  const { s } = store();
  const status = { turnId: "turn-1", phase: "tool" as const, startedAt: 1_000, phaseAt: 1_000, tool: { id: "toolu_1", name: "Read", input: { file_path: "/work/notes.md" } } };
  s.push("cli-1", push({ seq: 1, status, tools: [tool({ startedAt: 1_000 })] }));
  assert.equal(s.activity("cli-1")!.tool!.startedAt, 1_000);
  s.push("cli-1", push({ seq: 2, tools: [tool({ startedAt: undefined, untimed: true })] }));
  assert.equal(s.snapshot("cli-1").tools[0]!.startedAt, undefined);
  assert.equal(s.activity("cli-1")!.tool!.startedAt, undefined);
  s.push("cli-1", push({ seq: 3, tools: [tool({ startedAt: 3_000 })] }));
  s.push("cli-1", push({ seq: 4, tools: [tool({ startedAt: 3_000, state: "done", endedAt: 4_000 })] }));
  assert.equal(s.snapshot("cli-1").tools[0]!.durationMs, 1_000);
  s.push("cli-1", push({ seq: 5, tools: [tool({ id: "toolu_2", startedAt: 5_000 })] }));
  s.push("cli-1", push({ seq: 6, tools: [tool({ id: "toolu_2", startedAt: undefined, state: "error", reason: "denied", untimed: true, endedAt: 7_000 })] }));
  const refused = s.snapshot("cli-1").tools.find(row => row.id === "toolu_2")!;
  assert.equal(refused.startedAt, undefined);
  assert.equal(refused.durationMs, undefined);
});

test("a session the phone's list leaves out (a hidden section) sends neither its line nor its rows", async t => {
  const f = await fixture(t, { listed: ["cli-1"] });
  const watcher = await phone(t, f, ["activityV1"], "watcher");
  watcher.send({ t: "attach", session: "cli-2" });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal((await post(f, push({ session: "cli-2", seq: 1, status: { turnId: "turn-1", phase: "thinking", startedAt: 1, phaseAt: 2 }, tools: [tool()] }))).status, 200);
  assert.equal((await post(f, push({ seq: 1, status: { turnId: "turn-1", phase: "thinking", startedAt: 1, phaseAt: 2 } }))).status, 200);
  await watcher.next(m => m.t === "activity" && m.session === "cli-1");
  assert.equal(watcher.frames.some(fr => fr.msg.t === "activity" && fr.msg.session === "cli-2"), false);
});

/** A connection the host writes to, with its send buffer under the test's control. */
function socket(f: Fixture, features: string[], clientId = "slow") {
  const handlers = new Map<string, ((data?: unknown) => void)[]>();
  const sent: Record<string, unknown>[] = [];
  const peer = { readyState: 1, OPEN: 1, bufferedAmount: 0, send: (text: string) => { sent.push(JSON.parse(text)); }, close: () => {}, terminate: () => { for (const fn of handlers.get("close") ?? []) fn(); }, on: (event: string, fn: (data?: unknown) => void) => { handlers.set(event, [...handlers.get(event) ?? [], fn]); } };
  f.host.connected(peer);
  const say = (msg: unknown) => { for (const fn of handlers.get("message") ?? []) fn(JSON.stringify(msg)); };
  say({ t: "hello", token: f.token, clientId, features });
  return { peer, sent, say };
}

test("live activity waits behind a backed-up socket and then goes once, as the newest state of each row", async t => {
  const f = await fixture(t);
  const slow = socket(f, ["activityV1"]);
  slow.say({ t: "attach", session: "cli-1" });
  await new Promise(resolve => setTimeout(resolve, 50));
  const from = slow.sent.length;
  slow.peer.bufferedAmount = 2 * 1024 * 1024;
  f.store.push("cli-1", push({ seq: 1, status: { turnId: "turn-1", phase: "tool", startedAt: 1, phaseAt: 2 }, tools: [tool()] }));
  f.store.push("cli-1", push({ seq: 2, tools: [tool({ state: "done", endedAt: 1_300 })] }));
  f.store.push("cli-1", push({ seq: 3, tools: [tool({ id: "toolu_2" })] }));
  await new Promise(resolve => setTimeout(resolve, 450));
  assert.equal(slow.sent.slice(from).some(m => m.t === "activity"), false);
  slow.peer.bufferedAmount = 0;
  await new Promise(resolve => setTimeout(resolve, 300));
  const frames = slow.sent.slice(from).filter(m => m.t === "activity");
  assert.equal(frames.length, 1);
  assert.deepEqual((frames[0]!.tools as { id: string; state: string }[]).map(r => `${r.id}:${r.state}`), ["toolu_1:done", "toolu_2:running"]);
  assert.equal((frames[0]!.activity as { phase: string }).phase, "tool");
});

test("each change reaches a client once: an attached one's rows frame carries the line, and a line is sent only when it changed", async t => {
  const f = await fixture(t);
  const attached = socket(f, ["activityV1"], "attached");
  const watcher = socket(f, ["activityV1"], "watcher");
  attached.say({ t: "attach", session: "cli-1" });
  await new Promise(resolve => setTimeout(resolve, 50));
  const frames = (s: ReturnType<typeof socket>, from: number) => s.sent.slice(from).filter(m => m.t === "activity" && m.session === "cli-1") as unknown as { activity: { phase: string; revision: number } | null; tools: { id: string; state: string }[] }[];
  const step = async (body: ActivityPush) => {
    const a = attached.sent.length, w = watcher.sent.length;
    f.store.push("cli-1", body);
    await new Promise(resolve => setTimeout(resolve, 200));
    return { attached: frames(attached, a), watcher: frames(watcher, w) };
  };
  // A call starts: the line and a row change together. The attached phone gets one frame with both.
  let got = await step(push({ seq: 1, status: { turnId: "turn-1", phase: "tool", startedAt: 1, phaseAt: 2 }, tools: [tool()] }));
  assert.deepEqual(got.attached.map(m => [m.activity?.phase, m.tools.map(r => r.state)]), [["tool", ["running"]]]);
  assert.deepEqual(got.watcher.map(m => [m.activity?.phase, m.tools.length]), [["tool", 0]]);
  // It ends and the turn asks again: still one frame each.
  got = await step(push({ seq: 2, status: { turnId: "turn-1", phase: "requesting", startedAt: 1, phaseAt: 3 }, tools: [tool({ state: "done", endedAt: 1_300 })] }));
  assert.deepEqual(got.attached.map(m => [m.activity?.phase, m.tools.map(r => r.state)]), [["requesting", ["done"]]]);
  assert.deepEqual(got.watcher.map(m => m.activity?.phase), ["requesting"]);
  // A row alone: the attached phone gets it; the line did not change, so the watcher gets nothing.
  got = await step(push({ seq: 3, tools: [tool({ id: "toolu_2" })] }));
  assert.deepEqual(got.attached.map(m => m.tools.map(r => r.id)), [["toolu_2"]]);
  assert.deepEqual(got.watcher, []);
  // The line alone: one status frame each.
  got = await step(push({ seq: 4, status: { turnId: "turn-1", phase: "thinking", startedAt: 1, phaseAt: 4 } }));
  assert.deepEqual(got.attached.map(m => [m.activity?.phase, m.tools.length]), [["thinking", 0]]);
  assert.deepEqual(got.watcher.map(m => m.activity?.phase), ["thinking"]);
});

test("a worker's view folds in its own live rows, scoped by the Agent call that started it", () => {
  const worker = { toolUseId: "toolu_agent", sub: "sub-toolu_agent", status: "running" };
  const live = applyActivityFrame(undefined, frame({ activity: activity(), tools: [row({ id: "toolu_w1", scope: "toolu_agent", turnId: undefined, state: "error", endedAt: 1_200, durationMs: 200 }), row({ id: "toolu_w2", scope: "toolu_agent", turnId: undefined }), row({ id: "toolu_main" })], reset: true }), 1);
  const events = [ev(1, { kind: "assistant", msg: "w", model: "m", text: "", tools: [{ id: "toolu_w1", name: "Read", summary: "a" }] })];
  const items = workerConversationItems(events, "", live, workerScope(worker));
  const calls = items.flatMap(item => item.type === "toolGroup" ? item.rows.flatMap(r => r.type === "tool" ? [r.tool] : []) : item.type === "assistant" ? item.tools : []);
  assert.deepEqual(calls.map(call => `${call.id}:${call.live?.state}`), ["toolu_w1:error", "toolu_w2:running"]);
  // The worker ended: its open call shows no live state and no row is invented for it.
  const ended = workerConversationItems(events, "", live, workerScope({ ...worker, status: "done" }));
  const after = ended.flatMap(item => item.type === "toolGroup" ? item.rows.flatMap(r => r.type === "tool" ? [r.tool] : []) : []);
  assert.deepEqual(after.map(call => `${call.id}:${call.live?.state}`), ["toolu_w1:error"]);
});

test("a folded group whose call ended (refused, failed) before its result arrived no longer reads as running", () => {
  const rows = [{ type: "tool" as const, tool: { id: "toolu_1", name: "Bash", summary: "rm -rf build", input: "{\"command\":\"rm -rf build\"}", live: { state: "error" as const } } }];
  const ended = activitySummary(rows, true, "en");
  assert.doesNotMatch(ended.text, /^Running/);
  assert.equal(ended.failed, true);
  const open = activitySummary([{ type: "tool", tool: { ...rows[0]!.tool, live: { state: "running" as const } } }], true, "en");
  assert.match(open.text, /^Running/);
});

// ---- round-2 review fixes ----------------------------------------------------------------------------------------------

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const thinking = { turnId: "turn-1", phase: "thinking" as const, startedAt: 1, phaseAt: 2 };

test("a push is filed under exactly the conversation it names, never the id a /clear in place moved it to", () => {
  // `followed` would forward the old conversation's id to the new one's: activity does not use it.
  const proto = Sessions.prototype as unknown as Record<"recordForCli" | "outranks" | "pinned" | "followsApp", unknown>;
  const self = { records: new Map([["rec-1", { id: "rec-1", sdkSessionId: "cli-rec" }]]), followed: () => "cli-B", sidebar: null,
    recordForCli: proto.recordForCli, outranks: proto.outranks, pinned: proto.pinned, followsApp: proto.followsApp };
  const target = (id: string): string => Sessions.prototype.activityTarget.call(self as never, id);
  assert.equal(target("cli-A"), "cli-A");
  assert.equal(target("cli-B"), "cli-B");
  assert.equal(target("cli-rec"), "rec-1");
});

test("a new conversation (or process) of a session starts from no rows, and its watchers replace theirs", () => {
  const { s, changes } = store();
  s.push("cli-1", push({ seq: 1, generation: 0, status: { ...thinking, phase: "tool" }, tools: [tool()] }));
  s.push("cli-1", push({ seq: 2, generation: 1, tools: [tool({ id: "toolu_b", turnId: "turn-2" })] }));
  assert.deepEqual(s.snapshot("cli-1").tools.map(row => row.id), ["toolu_b"]);
  assert.equal(s.activity("cli-1"), undefined);
  assert.equal(changes.at(-1)!.change.reset, true);
  // The conversation before cannot put its rows back.
  assert.equal(s.push("cli-1", push({ seq: 3, generation: 0, tools: [tool({ id: "toolu_late" })] })).ok, false);
  // Another process takes the session: what the one before held is dropped too (its calls would run on forever).
  s.push("cli-1", push({ producer: "p-two", seq: 1, sentAt: 5_000, generation: 0, tools: [tool({ id: "toolu_c" })] }));
  assert.deepEqual(s.snapshot("cli-1").tools.map(row => row.id), ["toolu_c"]);
  assert.equal(changes.at(-1)!.change.reset, true);
});

test("an attached phone is sent the new conversation's set (reset) when the session's conversation changes", async t => {
  const f = await fixture(t);
  const p = await phone(t, f, ["activityV1"], "phone");
  p.send({ t: "attach", session: "cli-1" });
  await p.next(m => m.t === "activity" && m.reset === true);
  assert.equal((await post(f, push({ seq: 1, tools: [tool()] }))).status, 200);
  await p.next(m => m.t === "activity" && (m.tools as unknown[]).length === 1);
  const mark = p.frames.length;
  assert.equal((await post(f, push({ seq: 2, generation: 1, tools: [tool({ id: "toolu_b" })] }))).status, 200);
  const reset = await p.next(m => m.t === "activity" && m.reset === true, mark);
  assert.deepEqual((reset.msg.tools as { id: string }[]).map(row => row.id), ["toolu_b"]);
});

test("held activity is checked again when it goes: a session hidden meanwhile sends nothing, one detached sends no rows", async t => {
  const listed = ["cli-1", "cli-2"];
  const f = await fixture(t, { listed });
  const slow = socket(f, ["activityV1"]);
  slow.say({ t: "attach", session: "cli-1" });
  slow.say({ t: "attach", session: "cli-2" });
  await pause(50);
  const from = slow.sent.length;
  slow.peer.bufferedAmount = 2 * 1024 * 1024;
  f.store.push("cli-1", push({ seq: 1, status: thinking, tools: [tool()] }));
  f.store.push("cli-2", push({ session: "cli-2", producer: "p-two", seq: 1, status: thinking, tools: [tool()] }));
  await pause(250);
  listed.splice(1, 1);
  f.host.onSessions();
  slow.say({ t: "detach", session: "cli-1" });
  slow.peer.bufferedAmount = 0;
  await pause(300);
  const frames = slow.sent.slice(from).filter(m => m.t === "activity");
  assert.equal(frames.some(m => m.session === "cli-2"), false);
  const left = frames.filter(m => m.session === "cli-1");
  assert.equal(left.length, 1);
  assert.deepEqual(left[0]!.tools, []);
  assert.equal(left[0]!.reset, undefined);
  assert.equal((left[0]!.activity as { phase: string }).phase, "thinking");
});

test("a session hidden from the list stops sending at once (the list change refreshes what is published)", async t => {
  const listed = ["cli-1", "cli-2"];
  const f = await fixture(t, { listed });
  const p = await phone(t, f, ["activityV1"], "phone");
  assert.equal((await post(f, push({ session: "cli-2", seq: 1, status: thinking }))).status, 200);
  await p.next(m => m.t === "activity" && m.session === "cli-2");
  listed.splice(1, 1);
  f.host.onSessions();
  const mark = p.frames.length;
  assert.equal((await post(f, push({ session: "cli-2", seq: 2, status: { ...thinking, phase: "responding", phaseAt: 3 } }))).status, 200);
  await pause(250);
  assert.equal(p.frames.slice(mark).some(fr => fr.msg.t === "activity" && fr.msg.session === "cli-2"), false);
});

test("a session listed again after its activity went unsent gives an attached phone the whole set, never a delta on stale rows", async t => {
  const listed = ["cli-1", "cli-2"];
  const f = await fixture(t, { listed });
  const p = await phone(t, f, ["activityV1"], "phone");
  p.send({ t: "attach", session: "cli-2" });
  assert.equal((await post(f, push({ session: "cli-2", seq: 1, tools: [tool()] }))).status, 200);
  await p.next(m => m.t === "activity" && m.session === "cli-2" && (m.tools as unknown[]).length > 0);
  listed.splice(1, 1);
  f.host.onSessions();
  // Hidden: a new conversation drops the row held (a reset) and a new call starts; neither is sent.
  assert.equal((await post(f, push({ session: "cli-2", seq: 2, generation: 1, tools: [tool({ id: "toolu_2" })] }))).status, 200);
  await pause(250);
  const mark = p.frames.length;
  listed.push("cli-2");
  f.host.onSessions();
  const resync = await p.next(m => m.t === "activity" && m.session === "cli-2" && m.reset === true, mark);
  assert.deepEqual((resync.msg.tools as { id: string }[]).map(row => row.id), ["toolu_2"]);
  // Shown once: a later list change sends no second reset.
  f.host.onSessions();
  await pause(250);
  assert.equal(p.frames.slice(mark).filter(fr => fr.msg.t === "activity" && fr.msg.reset === true).length, 1);
});

test("live activity never overtakes transcript events still in their window: it follows them out", async t => {
  const f = await fixture(t);
  const slow = socket(f, ["activityV1"]);
  slow.say({ t: "attach", session: "cli-1" });
  await pause(50);
  const from = slow.sent.length;
  const event = ev(1, { kind: "assistant", msg: "m", model: "m", text: "Reading", tools: [{ id: "toolu_1", name: "Read", summary: "notes.md" }] });
  f.log.lastSeq = 1;
  f.log.readAfter = seq => ({ events: seq < 1 ? [event] : [], more: false });
  f.host.onEvent("cli-1", event);
  f.store.push("cli-1", push({ seq: 1, tools: [tool()] }));
  assert.equal(slow.sent.slice(from).some(m => m.t === "activity"), false);
  await pause(150);
  const order = slow.sent.slice(from).map(m => m.t).filter(kind => kind === "events" || kind === "activity");
  assert.deepEqual(order, ["events", "activity"]);
});

test("a credential written as a key and its value is hidden however it is quoted, in the caption and a call's words", () => {
  const leaks = [
    `Posting {"password":"hunter2"}`, `{"password": "hunter2"}`, `password: hunter2`, `PASSWORD=hunter2 npm start`,
    `'api_key' => 'hunter2'`, `curl -d '{\\"token\\":\\"hunter2\\"}'`, `secret=hunter2&x=1`, `{"client_secret":"hunter2","user":"bob"}`,
    `Cookie: session=hunter2`, `x-api-key: hunter2`, `"db_passwd":'hunter2'`, `authorization="hunter2"`,
  ];
  for (const text of leaks) assert.doesNotMatch(redactCredentials(text), /hunter2/, text);
  assert.equal(redactCredentials(`{"client_secret":"hunter2","user":"bob"}`), `{"client_secret":"***","user":"bob"}`);
  // A quote escaped inside the value does not end it, in every quoting.
  const escaped: Array<[string, string]> = [
    [`{"password":"ab\\"hunter2"}`, `{"password":"***"}`],
    [`{"password":"ab\\\\"}, "user":"bob"`, `{"password":"***"}, "user":"bob"`],
    [`'secret' => 'ab\\'hunter2'`, `'secret' => '***'`],
    [`curl -d '{\\"token\\":\\"ab\\\\\\"hunter2\\"}' x`, `curl -d '{\\"token\\":\\"***\\"}' x`],
    [`"{\\"token\\":\\"ab\\\\\\\\\\",\\"user\\":\\"bob\\"}"`, `"{\\"token\\":\\"***\\",\\"user\\":\\"bob\\"}"`],
    [`{"password":"ab\\"hunter2`, `{"password":"***"`],
    [`{"token":"a\\"b","api_key":"c\\"hunter2"}`, `{"token":"***","api_key":"***"}`],
  ];
  for (const [text, want] of escaped) assert.equal(redactCredentials(text), want, text);
  // Words that only look like a key are left alone.
  for (const text of ["Counting tokens: 500", "author: kim", "OAuth: on", "Reading src/auth/token.ts"]) assert.equal(redactCredentials(text), text);
  const { s } = store();
  s.push("cli-1", push({ seq: 1, status: { turnId: "turn-1", phase: "tool", startedAt: 1, phaseAt: 1, caption: `Posting {"password":"hunter2"}` }, tools: [tool({ name: "Bash", input: { command: `curl -d '{"password":"hunter2"}' https://example.com` } })] }));
  assert.doesNotMatch(JSON.stringify([s.activity("cli-1"), s.snapshot("cli-1")]), /hunter2/);
});

test("a pause and a restart that reach the host in one push time the call from the restart, and the line follows", () => {
  const { s, changes } = store();
  const status = { turnId: "turn-1", phase: "tool" as const, startedAt: 1_000, phaseAt: 1_000, tool: { id: "toolu_1", name: "Read", input: { file_path: "/work/notes.md" } } };
  s.push("cli-1", push({ seq: 1, status, tools: [tool({ startedAt: 1_000 })] }));
  const before = changes.length;
  s.push("cli-1", push({ seq: 2, tools: [tool({ startedAt: 3_000 })] }));
  assert.equal(s.snapshot("cli-1").tools[0]!.startedAt, 3_000);
  assert.equal(s.activity("cli-1")!.tool!.startedAt, 3_000);
  assert.equal(changes.slice(before).some(c => c.change.summary), true);
  s.push("cli-1", push({ seq: 3, tools: [tool({ startedAt: 3_000, state: "done", endedAt: 4_000 })] }));
  assert.equal(s.snapshot("cli-1").tools[0]!.durationMs, 1_000);
});

test("every answer counts the rows the host holds as running, so a mod can tell it lost some", async t => {
  const { s } = store();
  assert.deepEqual(s.push("cli-1", push({ seq: 1, tools: [tool(), tool({ id: "toolu_2" })] })), { ok: true, running: 2 });
  assert.deepEqual(s.push("cli-1", push({ seq: 2, tools: [tool({ state: "done", endedAt: 1_500 })] })), { ok: true, running: 1 });
  const f = await fixture(t);
  assert.deepEqual(await (await post(f, push({ seq: 1, tools: [tool()] }))).json(), { ok: true, running: 1 });
});
