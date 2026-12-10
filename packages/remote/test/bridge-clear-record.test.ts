// A Claude app session the host keeps a record for (the phone opened it, so its log lives on the host) and a
// /clear run in place in it, from the phone through the mod or typed in the Code tab. The phone's view must
// start over with the new conversation, under the same id, without the session ever leaving the list
// (2026-12-01: the phone showed "세션을 찾을 수 없습니다" for a moment, then the old turns with the new ones under them).
import test from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setImmediate as nextTick } from "node:timers/promises";
import { Sessions } from "../src/sessions.ts";
import { BridgeClient } from "../src/bridge-client.ts";
import { PermissionQueue } from "../src/permissions.ts";
import { MessageReceipts } from "../src/receipts.ts";
import type { DesktopProcess } from "../src/desktop.ts";
import type { SessionEvent, SessionSummary } from "../src/protocol.ts";
import { reduce } from "../web/timeline.ts";
import { claudeAppData } from "./app-data.ts";
import { HostServer } from "../src/server.ts";

const APP = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";
const NEXT = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const line = (value: unknown) => JSON.stringify(value) + "\n";

async function waitFor(predicate: () => boolean): Promise<void> {
  const end = Date.now() + 10_000;
  while (!predicate()) {
    if (Date.now() > end) throw new Error("condition not met");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

/** A Remote Control app session whose mod answers, with the app's sidebar row and a host record for it. */
function recordFixture(t: TestContext, record = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-clear-record-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const app = claudeAppData(t, APP);
  const projects = path.join(root, "projects");
  const cwd = path.join(root, "work");
  fs.mkdirSync(path.join(projects, "project"), { recursive: true });
  fs.mkdirSync(cwd);
  const file = (id: string) => path.join(projects, "project", `${id}.jsonl`);
  fs.writeFileSync(file(APP), line({ type: "user", uuid: "old-1", cwd, message: { content: "The old question" } }) +
    line({ type: "assistant", uuid: "old-2", message: { model: "test", content: [{ type: "text", text: "The old answer" }] } }));
  const registry = new Map<string, DesktopProcess>([[APP, { sessionId: APP, pid: 42, status: "idle", bridgeSessionId: "session_rc" }]]);
  const bridgeClient = new BridgeClient({ auth: () => ({ accessToken: "fake", organizationUuid: "org", expiresAt: Date.now() + 60_000 }), fetch: async (url, options) => {
    if (String(url).includes("/stream")) return new Response(new ReadableStream({ start(controller) { options?.signal?.addEventListener("abort", () => controller.close(), { once: true }); } }));
    if (options?.method === "POST") return Response.json({});
    return Response.json({ data: [], worker_status: "idle" });
  } });
  bridgeClient.control = async () => {};
  let now = 5_000_000;
  const lists: SessionSummary[][] = [];
  const conversations: [string, string][] = [];
  const hooks: { retired?: (from: string) => void; status?: () => Promise<{ ok: boolean; proxyEnv: Record<string, string> }> } = {};
  const logs: string[] = [];
  /** SDK queries the host started: none of these tests may start one (an app session is the app's to run). */
  const queries: unknown[] = [];
  const open = (): Sessions => {
    const sessions: Sessions = new Sessions({ dir: path.join(root, "host"), permissions: PermissionQueue.open(path.join(root, "permissions.json")),
      router: { status: async () => hooks.status ? hooks.status() : { ok: true, proxyEnv: {} }, figures: async () => { throw new Error("unused"); } },
      queryFn: (args: unknown) => { queries.push(args); throw new Error("must not start a host session"); }, desktopProjects: projects, desktopRegistry: () => registry,
      desktopProcesses: () => "", desktopSidebar: { root: app.root }, bridgeClient, modOfferMs: 500, modResultMs: 500, now: () => now, log: (line: string) => { logs.push(line); },
      onEvent() {}, onSessions: () => { lists.push(sessions.list()); }, onConversation: (id, cli) => { conversations.push([id, cli]); },
      onRetired: from => hooks.retired?.(from) });
    t.after(async () => { sessions.shutdown(); await nextTick(); });
    return sessions;
  };
  const f = { sessions: open(), open, registry, app, file, cwd, lists, conversations, root, hooks, logs, queries, clock: { advance: (ms: number) => { now += ms; }, now: () => now },
    events: (): SessionEvent[] => f.sessions.log(APP).readAfter(0).events,
    texts: () => reduce(f.events()).items.flatMap(item => item.type === "user" || item.type === "assistant" ? [typeof item.text === "string" ? item.text : ""] : []),
    /** A host restart: the running host stops, and a new one reads what it saved. */
    reopen: async () => { f.sessions.shutdown(); await nextTick(); f.sessions = open(); f.sessions.recover(); },
  };
  // The phone opened it: the host keeps a record (and its own log) for the app's conversation.
  if (record) f.sessions.log(APP);
  return f;
}

/** The app moved its conversation on to NEXT: the registry and the transcript follow, as the app writes them. */
function appMoved(f: ReturnType<typeof recordFixture>, transcript = true, rc = true): void {
  f.registry.delete(APP);
  f.registry.set(NEXT, { sessionId: NEXT, pid: 42, status: "idle", ...(rc ? { bridgeSessionId: "session_rc" } : {}) });
  if (transcript) fs.writeFileSync(f.file(NEXT), line({ type: "user", uuid: "clear-cmd", cwd: f.cwd, message: { content: "<command-name>/clear</command-name>" } }));
}

test("a /clear from the phone in a recorded app session starts the phone's view over, and the session never leaves the list", async t => {
  const f = recordFixture(t);
  assert.ok(f.sessions.list().some(s => s.id === APP && s.origin === "host"), "the record is listed under the app's id");
  assert.deepEqual(f.texts(), ["The old question", "The old answer"]);
  const epoch = f.sessions.log(APP).epoch;
  f.sessions.modInbox.listen(APP, f.clock.now());
  // A message the app ran before the clear: its receipt must still answer a resend afterwards.
  assert.equal(await f.sessions.send(APP, "ran-1", "Ran once"), APP);
  await waitFor(() => f.sessions.modInbox.pending(APP).some(offer => offer.itemId === "ran-1"));
  assert.equal(f.sessions.modInbox.claim("ran-1"), true);
  assert.equal(f.sessions.modInbox.result("ran-1", "submitted"), true);
  const attention = f.sessions.markUnread(APP);
  assert.equal(await f.sessions.send(APP, "clear-1", "/clear"), APP);
  await waitFor(() => f.sessions.modInbox.pending(APP).some(offer => offer.itemId === "clear-1"));
  assert.equal(f.sessions.modInbox.claim("clear-1"), true);
  // Sent while the clear runs: it waits behind it, under the id the phone has.
  assert.equal(await f.sessions.send(APP, "after-clear", "Next words"), APP);
  // The app reports the move before its sidebar row (read at most every 3 s) and before the new transcript exists.
  appMoved(f, false);
  f.lists.length = 0;
  assert.equal(f.sessions.reportMoved("clear-1", APP, NEXT), true);
  assert.ok(f.lists.length > 0 && f.lists.every(list => list.some(s => s.id === APP)), "every list published around the move still holds the session");
  assert.ok(f.sessions.list().some(s => s.id === APP), "listed while the sidebar still names the old CLI id");
  assert.equal(f.sessions.list().some(s => s.id === NEXT), false, "the new transcript is the record's, not a second row");
  assert.notEqual(f.sessions.log(APP).epoch, epoch, "a new epoch: phones replace their copy");
  assert.deepEqual(f.texts(), [], "the old turns are gone from the phone's view");
  assert.deepEqual(f.conversations, [[APP, NEXT]], "the live activity held under the id is told the conversation changed");
  assert.ok(f.events().some(e => e.kind === "user" && e.clientMsgId === "clear-1" && !e.text), "the /clear's own id is in the new log, drawn as nothing");
  // The sidebar's cache runs out with the row still on the old id, then the app re-keys its row.
  f.clock.advance(3_001);
  assert.ok(f.sessions.list().some(s => s.id === APP), "listed after the sidebar is read again");
  f.app.row(2_000_000, NEXT, [APP]);
  f.clock.advance(3_001);
  assert.ok(f.sessions.list().some(s => s.id === APP), "listed once the sidebar names the new id");
  assert.equal(f.sessions.list().find(s => s.id === APP)?.supersedes?.includes(APP) ?? false, false, "a record never names itself as taken over");
  // The new conversation arrives by the tail, from its start.
  fs.writeFileSync(f.file(NEXT), line({ type: "user", uuid: "fresh-1", cwd: f.cwd, message: { content: "A fresh question" } }));
  f.clock.advance(31_000);
  await f.sessions.pollDesktop();
  fs.appendFileSync(f.file(NEXT), line({ type: "assistant", uuid: "fresh-2", message: { model: "test", content: [{ type: "text", text: "A fresh answer" }] } }));
  await f.sessions.pollDesktop();
  assert.deepEqual(f.texts(), ["A fresh question", "A fresh answer"], "only the new conversation, once");
  assert.ok(f.sessions.list().some(s => s.id === APP));
  // What the host holds for the session stayed with it.
  assert.deepEqual(f.sessions.summaryOf(APP)?.attention, attention, "the attention stays");
  assert.deepEqual(f.sessions.summaryOf(APP)?.queue?.map(item => item.id), ["clear-1", "after-clear"], "the queue stays, behind the clear");
  assert.equal(f.sessions.modInbox.result("clear-1", "submitted"), true);
  assert.deepEqual(f.sessions.summaryOf(APP)?.ran, ["clear-1"], "the list names the /clear as run, so a phone drops its bubble");
  // The mod now reads for the session's new CLI id.
  f.sessions.modInbox.listen(NEXT, f.clock.now());
  f.sessions.pollQueued();
  await waitFor(() => f.sessions.modInbox.pending(NEXT).some(offer => offer.itemId === "after-clear"));
  assert.equal(await f.sessions.send(APP, "ran-1", "Ran once"), APP, "a resend of a message run before the clear is answered");
  assert.equal(f.sessions.modInbox.pending(NEXT).some(offer => offer.itemId === "ran-1"), false, "and not run again");
  assert.equal(MessageReceipts.open(path.join(f.root, "host", "receipts.json")).status(`send:${APP}:ran-1`), "completed");
});

test("a /clear typed in the Code tab of a recorded app session moves the record to the new transcript", async t => {
  const f = recordFixture(t);
  const epoch = f.sessions.log(APP).epoch;
  const attention = f.sessions.markUnread(APP);
  appMoved(f);
  f.app.row(2_000_000, NEXT, [APP]);
  f.clock.advance(3_001);
  f.lists.length = 0;
  assert.ok(f.sessions.list().some(s => s.id === APP), "the record stays listed when the app's row names the new id");
  assert.equal(f.sessions.list().some(s => s.id === NEXT), false, "and the new transcript is not listed beside it");
  assert.notEqual(f.sessions.log(APP).epoch, epoch, "a new epoch: phones replace their copy");
  assert.deepEqual(f.texts(), []);
  await f.sessions.pollDesktop();
  assert.ok(f.lists.length > 0, "phones are told");
  fs.appendFileSync(f.file(NEXT), line({ type: "user", uuid: "typed-1", cwd: f.cwd, message: { content: "Typed after the clear" } }));
  await f.sessions.pollDesktop();
  assert.deepEqual(f.texts(), ["Typed after the clear"]);
  assert.deepEqual(f.sessions.summaryOf(APP)?.attention, attention);
});

test("a slash command the mod runs in an app session without a record is named as run, since no line in the conversation matches it", async t => {
  const f = recordFixture(t, false);
  const other = APP;
  delete f.registry.get(APP)!.bridgeSessionId;
  f.sessions.modInbox.listen(other, f.clock.now(), ["command"]);
  assert.ok(f.sessions.list().some(s => s.id === other && s.origin === "desktop"));
  assert.equal(await f.sessions.send(other, "help-1", "/help"), other);
  await waitFor(() => f.sessions.modInbox.pending(other).some(offer => offer.itemId === "help-1"));
  assert.equal(f.sessions.modInbox.claim("help-1"), true);
  assert.equal(f.sessions.modInbox.result("help-1", "submitted"), true);
  assert.deepEqual(f.sessions.summaryOf(other)?.ran, ["help-1"]);
  assert.equal(f.sessions.summaryOf(other)?.origin, "desktop", "still a session without a record");
  f.clock.advance(10 * 60_000 + 1);
  assert.equal(f.sessions.summaryOf(other)?.ran, undefined, "kept only as long as a phone keeps a bubble");
});

// A Remote Control session gets a record as soon as the phone reads it (sessions.log), so this one is the app's own.
test("a /clear in an app session without a record: the new id is listed at once, naming the old one, and names the /clear as run", async t => {
  const f = recordFixture(t, false);
  delete f.registry.get(APP)!.bridgeSessionId;
  f.sessions.modInbox.listen(APP, f.clock.now());
  assert.equal(await f.sessions.send(APP, "clear-r", "/clear"), APP);
  await waitFor(() => f.sessions.modInbox.pending(APP).some(offer => offer.itemId === "clear-r"));
  assert.equal(f.sessions.modInbox.claim("clear-r"), true);
  appMoved(f, true, false);
  f.lists.length = 0;
  assert.equal(f.sessions.reportMoved("clear-r", APP, NEXT), true);
  // The sidebar still names the old CLI id: the new one is listed in its place, so the phone follows at once.
  for (const list of [...f.lists, f.sessions.list()]) {
    assert.deepEqual(list.find(s => s.id === NEXT)?.supersedes, [APP], "the new id is listed and names the one it took over");
    assert.equal(list.some(s => s.id === APP), false);
  }
  assert.equal(f.sessions.modInbox.result("clear-r", "submitted"), true);
  assert.deepEqual(f.sessions.summaryOf(NEXT)?.ran, ["clear-r"]);
});

// A /clear typed in the Code tab ends the CLI, and the app's row names no CLI id until the next turn starts the new one
// (experiment 1b); that turn's row then names the ids it left (`priorCliSessionIds`). One app session is one phone row
// throughout, showing its current conversation (2026-12-08: two /clears left two records on one CLI id, both listed,
// each naming the other as superseded, the activity under the older one, and no row at all until a turn ran).
const N1 = "c1c1c1c1-c1c1-c1c1-c1c1-c1c1c1c1c1c1";
const N2 = "c2c2c2c2-c2c2-c2c2-c2c2-c2c2c2c2c2c2";
const N3 = "c3c3c3c3-c3c3-c3c3-c3c3-c3c3c3c3c3c3";
const OTHER = "dddddddd-dddd-dddd-dddd-dddddddddddd";

/** /clear typed in the Code tab of the conversation at `from`: its CLI exits, and the row names only the ids it left. */
function typedClear(f: ReturnType<typeof recordFixture>, from: string, prior: string[]): void {
  f.registry.delete(from);
  f.app.row(2_000_000, "", prior);
  f.clock.advance(3_001);
}

/** The next turn in the app starts the new conversation: its CLI, its transcript, and the row naming it. */
function nextTurn(f: ReturnType<typeof recordFixture>, cli: string, prior: string[]): void {
  f.registry.set(cli, { sessionId: cli, pid: 43, status: "busy", bridgeSessionId: "session_rc" });
  fs.writeFileSync(f.file(cli), line({ type: "user", uuid: `first-${cli}`, cwd: f.cwd, message: { content: `Fresh in ${cli.slice(0, 2)}` } }));
  f.app.row(2_000_000, cli, prior);
}

/** The one row the list holds; it is the app session's (the fixture has no other). */
function oneRow(f: ReturnType<typeof recordFixture>, why: string): SessionSummary {
  const list = f.sessions.list();
  assert.deepEqual(list.map(s => s.id), [APP], why);
  return list[0]!;
}

for (const restart of [false, true]) test(`three /clears typed in the Code tab keep one row that follows each new conversation${restart ? ", across host restarts" : ""}`, async t => {
  const f = recordFixture(t);
  oneRow(f, "before");
  let prior = [APP];
  let from = APP;
  for (const [i, cli] of [N1, N2, N3].entries()) {
    typedClear(f, from, prior);
    if (restart) await f.reopen();
    const cleared = oneRow(f, `clear ${i + 1}: the session keeps its row while no conversation runs`);
    assert.equal(cleared.appSessionId, `local_${APP}`, "the row is the app session's");
    assert.equal(f.sessions.activityTarget(from), APP);
    nextTurn(f, cli, prior);
    // The turn's first push comes before the sidebar is due to be read again: it still lands on the row.
    f.clock.advance(300);
    assert.equal(f.sessions.activityTarget(cli), APP, `clear ${i + 1}: the new conversation's activity is the row's from its first push`);
    if (restart) await f.reopen();
    const row = oneRow(f, `clear ${i + 1}: after the turn started`);
    assert.equal(f.sessions.activityTarget(cli), APP);
    for (const old of [...prior, cli].filter(id => id !== APP)) assert.ok(row.supersedes?.includes(old), `clear ${i + 1}: ${old.slice(0, 2)} leads to the row`);
    assert.equal(row.supersedes?.includes(APP) ?? false, false, "a row never names itself");
    await f.sessions.pollDesktop();
    assert.deepEqual(f.texts(), [`Fresh in ${cli.slice(0, 2)}`], `clear ${i + 1}: the row shows the current conversation only`);
    for (const old of prior.filter(id => id !== APP)) assert.equal(f.sessions.activityTarget(old), old, "a late push of a cleared conversation is not the row's");
    prior = [...prior, cli];
    from = cli;
  }
});

test("two /clears with no turn between keep the row, and a message sent meanwhile waits for the next conversation", async t => {
  const f = recordFixture(t);
  typedClear(f, APP, [APP]);
  typedClear(f, APP, [APP]);
  oneRow(f, "still one row after the second clear");
  assert.equal(await f.sessions.send(APP, "while-cleared", "For the next conversation"), APP);
  assert.equal(f.sessions.summaryOf(APP)?.queue?.[0]?.wait, "desktop_waiting", "it waits: no conversation runs to take it");
  f.sessions.pollQueued();
  await nextTick();
  assert.equal(f.sessions.summaryOf(APP)?.queue?.[0]?.id, "while-cleared", "never sent into the conversation that was cleared");
  nextTurn(f, N1, [APP]);
  f.registry.get(N1)!.status = "idle";
  f.clock.advance(3_001);
  oneRow(f, "the row follows the new conversation");
  f.sessions.modInbox.listen(N1, f.clock.now());
  f.sessions.pollQueued();
  await waitFor(() => f.sessions.modInbox.pending(N1).some(offer => offer.itemId === "while-cleared"));
});

test("a record made for the new conversation before the old one followed is merged into one row, one way", async t => {
  const f = recordFixture(t);
  const attention = f.sessions.markUnread(APP);
  typedClear(f, APP, [APP]);
  nextTurn(f, N1, [APP]);
  // A phone opened the new conversation by its own id before the record followed (the sidebar read was not due yet).
  f.sessions.log(N1);
  f.clock.advance(3_001);
  const list = f.sessions.list();
  assert.deepEqual(list.map(s => s.id), [N1], "one row: the record holding the app session's newest id");
  assert.ok(list[0]!.supersedes?.includes(APP), "the merged row's id leads to it");
  assert.equal(f.sessions.activityTarget(N1), N1);
  assert.deepEqual(f.sessions.summaryOf(N1)?.attention, attention, "what the host held for the merged row moved with it");
  // The next clear moves the one record on; nothing moves twice.
  typedClear(f, N1, [APP, N1]);
  nextTurn(f, N2, [APP, N1]);
  f.clock.advance(3_001);
  const after = f.sessions.list();
  assert.deepEqual(after.map(s => s.id), [N1]);
  assert.ok(after[0]!.supersedes?.includes(APP) && after[0]!.supersedes?.includes(N2));
  assert.equal(f.sessions.activityTarget(N2), N1);
});

test("a CLI id a record holds never gets a second record", async t => {
  const f = recordFixture(t);
  appMoved(f);
  f.app.row(2_000_000, NEXT, [APP]);
  f.clock.advance(3_001);
  oneRow(f, "the record follows");
  assert.equal(f.sessions.has(NEXT), false, "the new id is the record's, not a session of its own");
  assert.throws(() => f.sessions.log(NEXT), /no such session/);
  f.sessions.enqueue(NEXT, "by-cli-id", "Sent by the CLI id");
  assert.deepEqual(f.sessions.summaryOf(APP)?.queue?.map(item => item.id), ["by-cli-id"], "a send by the CLI id goes to the record");
  oneRow(f, "still one row");
});

test("two records an earlier host left on one CLI id are merged on load: one row, its activity, and the old id leads to it", async t => {
  const f = recordFixture(t);
  appMoved(f);
  f.app.row(2_000_000, NEXT, [APP, OTHER]);
  f.clock.advance(3_001);
  f.sessions.list();
  f.sessions.shutdown();
  await nextTick();
  // As 2026-12-08's sessions.json: a second record, adopted for an id the first already held, both moved on together.
  const file = path.join(f.root, "host", "sessions.json");
  const records = JSON.parse(fs.readFileSync(file, "utf8")) as { id: string; sdkSessionId: string; createdAt: number }[];
  assert.equal(records.length, 1);
  assert.equal(records[0]!.sdkSessionId, NEXT);
  records.push({ ...records[0]!, id: OTHER, createdAt: records[0]!.createdAt + 1 });
  fs.writeFileSync(file, JSON.stringify(records));
  await f.reopen();
  const list = f.sessions.list();
  assert.deepEqual(list.map(s => s.id), [OTHER], "one row: the newer record");
  assert.ok(list[0]!.supersedes?.includes(APP), "the merged record's id leads to the row, one way");
  assert.equal(f.sessions.activityTarget(NEXT), OTHER);
  const saved = JSON.parse(fs.readFileSync(file, "utf8")) as { id: string }[];
  assert.deepEqual(saved.map(r => r.id), [OTHER], "saved merged");
  // The next /clear moves the one record.
  typedClear(f, NEXT, [APP, OTHER, NEXT]);
  oneRowOf(f, OTHER);
  nextTurn(f, N1, [APP, OTHER, NEXT]);
  f.clock.advance(300);
  assert.equal(f.sessions.activityTarget(N1), OTHER);
  oneRowOf(f, OTHER);
});

function oneRowOf(f: ReturnType<typeof recordFixture>, id: string): void {
  assert.deepEqual(f.sessions.list().map(s => s.id), [id]);
}

test("a message queued after a /clear in the Code tab is never resumed into the cleared conversation when the queue poll is first to see the next one", async t => {
  const f = recordFixture(t);
  typedClear(f, APP, [APP]);
  assert.equal(await f.sessions.send(APP, "queued-1", "For the next conversation"), APP);
  nextTurn(f, N1, [APP]);
  f.registry.get(N1)!.status = "idle";
  f.sessions.modInbox.listen(N1, f.clock.now());
  // The sidebar is due again and names N1, and no list has run to move the record: the queue's own poll reads it first.
  f.clock.advance(3_001);
  f.sessions.pollQueued();
  await waitFor(() => f.sessions.modInbox.pending(N1).some(offer => offer.itemId === "queued-1"));
  assert.equal(f.sessions.summaryOf(APP)?.queue?.[0]?.error, undefined, "never failed by an SDK resume of the cleared conversation");
  oneRow(f, "one row, on the new conversation");
});

test("a /clear from the phone while the Code tab's /clear has left no conversation waits for the next one, and never starts a host session", async t => {
  const f = recordFixture(t);
  typedClear(f, APP, [APP]);
  assert.equal(await f.sessions.send(APP, "clear-gap", "/clear"), APP);
  assert.equal(await f.sessions.send(APP, "help-gap", "/help"), APP);
  f.sessions.pollQueued();
  await nextTick();
  await nextTick();
  assert.deepEqual(f.sessions.summaryOf(APP)?.queue?.map(item => [item.id, item.wait, item.error]), [["clear-gap", "desktop_waiting", undefined], ["help-gap", "desktop_waiting", undefined]],
    "both wait, as a prompt does");
  oneRow(f, "no fresh session beside the app session");
  // The next conversation starts: the /clear runs in place in it, through its mod.
  nextTurn(f, N1, [APP]);
  f.registry.get(N1)!.status = "idle";
  f.sessions.modInbox.listen(N1, f.clock.now(), ["command"]);
  f.clock.advance(3_001);
  f.sessions.pollQueued();
  await waitFor(() => f.sessions.modInbox.pending(N1).some(offer => offer.itemId === "clear-gap" && offer.kind === "clear"));
  oneRow(f, "still one row");
});

for (const wired of [true, false]) test(`a phone attached to a record that is folded away is sent nothing that crashes the host${wired ? ", and is let go of" : " (the old id reads as the one that stays)"}`, async t => {
  const f = recordFixture(t);
  const host = new HostServer({ listen: "127.0.0.1", port: 0, token: "token", webDir: fileURLToPath(new URL("../web", import.meta.url)), sessions: f.sessions,
    router: { status: async () => ({ ok: true, proxyEnv: {} }), models: async () => [] } as never, hostName: "test", version: "test", recentCli: async () => [] });
  t.after(() => host.close());
  if (wired) f.hooks.retired = from => host.retire(from);
  const handlers = new Map<string, ((data?: unknown) => void)[]>();
  const sent: Record<string, unknown>[] = [];
  const peer = { readyState: 1, OPEN: 1, bufferedAmount: 0, send: (text: string) => { sent.push(JSON.parse(text)); }, close: () => {}, terminate: () => {},
    on: (event: string, fn: (data?: unknown) => void) => { handlers.set(event, [...handlers.get(event) ?? [], fn]); } };
  host.connected(peer as never);
  const say = (msg: unknown) => { for (const fn of handlers.get("message") ?? []) fn(JSON.stringify(msg)); };
  say({ t: "hello", token: "token", clientId: "phone", features: [] });
  say({ t: "attach", session: APP });
  await waitFor(() => sent.some(m => m.t === "events" && m.session === APP));
  // The phone's socket is backed up with an event of the record still owed: its pump waits on a retry timer.
  peer.bufferedAmount = 2 * 1024 * 1024;
  f.sessions.log(APP).append({ kind: "notice", code: "desktop_bridge", text: "owed" });
  host.onEvent(APP);
  // Meanwhile a record is made for the next conversation before the old one followed: the fold's case.
  typedClear(f, APP, [APP]);
  nextTurn(f, N1, [APP]);
  f.sessions.log(N1);
  f.clock.advance(3_001);
  assert.deepEqual(f.sessions.list().map(s => s.id), [N1], "the old record is folded into the new one");
  const from = sent.length;
  peer.bufferedAmount = 0;
  // The retry fires outside any socket handler: a throw there would end the host (and this test run).
  await new Promise(resolve => setTimeout(resolve, 450));
  if (wired) assert.equal(sent.slice(from).some(m => m.session === APP), false, "nothing more of the old id goes to the phone; the list leads it on");
  assert.equal(f.sessions.log(APP), f.sessions.log(N1), "a late read by the old id is the record that stays");
});

test("records an earlier host left are merged only once the host owns its port: a second process's load writes nothing", async t => {
  const f = recordFixture(t);
  appMoved(f);
  f.app.row(2_000_000, NEXT, [APP, OTHER]);
  f.clock.advance(3_001);
  f.sessions.list();
  f.sessions.shutdown();
  await nextTick();
  const file = path.join(f.root, "host", "sessions.json");
  const records = JSON.parse(fs.readFileSync(file, "utf8")) as { id: string; createdAt: number }[];
  records.push({ ...records[0]!, id: OTHER, createdAt: records[0]!.createdAt + 1 });
  fs.writeFileSync(file, JSON.stringify(records));
  const before = fs.readFileSync(file, "utf8");
  const listState = path.join(f.root, "host", "list-state.json");
  const listBefore = fs.existsSync(listState) ? fs.readFileSync(listState, "utf8") : null;
  // Loaded as a second host would be, before it tries the port (main: new Sessions, then listen, then recover).
  f.sessions = f.open();
  assert.equal(fs.readFileSync(file, "utf8"), before, "the registry is not rewritten on load");
  assert.equal(fs.existsSync(listState) ? fs.readFileSync(listState, "utf8") : null, listBefore, "nor the list state");
  // The host that owns the port merges them.
  f.sessions.recover();
  assert.deepEqual((JSON.parse(fs.readFileSync(file, "utf8")) as { id: string }[]).map(r => r.id), [OTHER]);
  oneRowOf(f, OTHER);
});

test("records an earlier host left are never merged into one whose log cannot be read: the readable one keeps the row", async t => {
  const f = recordFixture(t);
  appMoved(f);
  f.app.row(2_000_000, NEXT, [APP, OTHER]);
  f.clock.advance(3_001);
  f.sessions.list();
  f.sessions.shutdown();
  await nextTick();
  const file = path.join(f.root, "host", "sessions.json");
  const records = JSON.parse(fs.readFileSync(file, "utf8")) as { id: string; createdAt: number }[];
  records.push({ ...records[0]!, id: OTHER, createdAt: records[0]!.createdAt + 1 });
  fs.writeFileSync(file, JSON.stringify(records));
  // The newer record, the one a merge would keep, has a damaged log.
  fs.mkdirSync(path.join(f.root, "host", "sessions", OTHER), { recursive: true });
  fs.writeFileSync(path.join(f.root, "host", "sessions", OTHER, "meta.json"), JSON.stringify({ epoch: "damaged" }));
  await f.reopen();
  oneRowOf(f, APP);
  assert.equal(f.sessions.activityTarget(NEXT), APP);
  assert.ok(f.sessions.log(APP), "its log reads");
});

// Red team 2026-12-08, round 2.

/** The Code tab's /clear lands right after the host read the sidebar (cached for 3 s): the CLI exits, the row names only the id it left. */
function clearInsideCache(f: ReturnType<typeof recordFixture>): void {
  f.registry.delete(APP);
  f.app.row(2_000_000, "", [APP]);
}

test("a message sent right after a /clear typed in the Code tab, inside the sidebar's cache, is never resumed into the cleared conversation", async t => {
  const f = recordFixture(t);
  oneRow(f, "the sidebar is read now, naming the conversation");
  clearInsideCache(f);
  assert.equal(await f.sessions.send(APP, "inside-cache", "For the next conversation"), APP);
  await nextTick();
  await nextTick();
  assert.deepEqual(f.sessions.summaryOf(APP)?.queue?.map(item => [item.id, item.wait, item.error]), [["inside-cache", "desktop_waiting", undefined]], "it waits for the next conversation");
  assert.equal(f.queries.length, 0, "no SDK resume of the cleared conversation");
  assert.equal(f.sessions.summaryOf(APP)?.desktopBridge, true, "the record still follows the app session");
});

test("a message queued before a /clear typed in the Code tab, inside the sidebar's cache, is never resumed into the cleared conversation", async t => {
  const f = recordFixture(t);
  // Queued while the app runs a turn in the conversation (no mod reads for it).
  f.registry.get(APP)!.status = "busy";
  f.sessions.enqueue(APP, "queued-busy", "After this turn");
  await nextTick();
  oneRow(f, "the sidebar is read now, naming the conversation");
  clearInsideCache(f);
  f.sessions.pollQueued();
  await waitFor(() => f.sessions.summaryOf(APP)?.queue?.[0]?.wait === "desktop_waiting");
  assert.equal(f.sessions.summaryOf(APP)?.queue?.[0]?.error, undefined);
  assert.equal(f.queries.length, 0, "no SDK resume of the cleared conversation");
  assert.equal(f.sessions.summaryOf(APP)?.desktopBridge, true, "the record still follows the app session");
});

test("a write that fails while the record follows the app (a full disk) never throws out of the queue's poll: logged once, and the move is made once it can be", async t => {
  const f = recordFixture(t);
  f.registry.get(APP)!.status = "busy";
  f.sessions.enqueue(APP, "queued-1", "After this turn");
  appMoved(f);
  f.app.row(2_000_000, NEXT, [APP]);
  f.clock.advance(3_001);
  // The registry cannot be written: a directory stands where its file goes.
  const registry = path.join(f.root, "host", "sessions.json");
  fs.rmSync(registry);
  fs.mkdirSync(registry);
  f.logs.length = 0;
  assert.doesNotThrow(() => f.sessions.pollQueued());
  assert.doesNotThrow(() => f.sessions.pollQueued());
  await nextTick();
  assert.equal(f.logs.filter(line => line.includes("following app moves")).length, 1, "logged once, not every tick");
  assert.equal(f.sessions.activityTarget(NEXT), NEXT, "nothing moved that was not saved");
  fs.rmdirSync(registry);
  f.sessions.pollQueued();
  assert.equal(f.sessions.activityTarget(NEXT), APP, "the next poll makes the move");
  assert.equal((JSON.parse(fs.readFileSync(registry, "utf8")) as { sdkSessionId: string }[])[0]?.sdkSessionId, NEXT, "and saves it");
});

test("a /clear queued in the gap waits for the next conversation's mod, never a fresh session, when the next CLI starts before its mod reads", async t => {
  const f = recordFixture(t);
  typedClear(f, APP, [APP]);
  assert.equal(await f.sessions.send(APP, "clear-gap", "/clear"), APP);
  nextTurn(f, N1, [APP]);
  f.registry.get(N1)!.status = "idle";
  f.clock.advance(3_001);
  // The next CLI is running, its mod has not read its inbox yet.
  f.sessions.pollQueued();
  for (let i = 0; i < 5; i++) await nextTick();
  assert.deepEqual(f.sessions.summaryOf(APP)?.queue?.map(item => [item.id, item.wait, item.error]), [["clear-gap", "desktop_waiting", undefined]], "it waits");
  oneRow(f, "no fresh session beside the app session");
  assert.equal(f.queries.length, 0);
  // Send Now of it waits the same way.
  await assert.rejects(Promise.resolve(f.sessions.sendQueued(APP, "clear-gap")));
  oneRow(f, "still one row after Send Now");
  assert.equal(f.queries.length, 0);
  f.sessions.modInbox.listen(N1, f.clock.now());
  f.sessions.pollQueued();
  await waitFor(() => f.sessions.modInbox.pending(N1).some(offer => offer.itemId === "clear-gap" && offer.kind === "clear"));
});

// Red team 2026-12-08, round 3.

/** The record as a session the host handed to the app (no Remote Control), its CLI stopped: the host may resume it while the app is idle. */
async function handedOff(f: ReturnType<typeof recordFixture>): Promise<void> {
  f.sessions.shutdown();
  await nextTick();
  const file = path.join(f.root, "host", "sessions.json");
  const records = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>[];
  for (const record of records) { record.desktopBridge = false; record.desktopHandoff = "attempted"; }
  fs.writeFileSync(file, JSON.stringify(records));
  f.registry.delete(APP);
  f.sessions = f.open();
  f.sessions.recover();
}

for (const next of [false, true]) test(`a send to a handed-off session whose app session is cleared while its start waits for the router is never resumed into the cleared conversation${next ? " (the next conversation already started)" : ""}`, async t => {
  const f = recordFixture(t);
  await handedOff(f);
  const status = Promise.withResolvers<{ ok: boolean; proxyEnv: Record<string, string> }>();
  let asked = 0;
  f.hooks.status = () => { asked++; return status.promise; };
  oneRow(f, "the sidebar is read now, naming the conversation");
  assert.equal(await f.sessions.send(APP, "during-start", "For whichever conversation is current"), APP);
  assert.equal(asked, 1, "the host's own writer is starting, waiting for the router");
  // The person types /clear in the Code tab meanwhile.
  clearInsideCache(f);
  /** The app's next turn starts the new conversation (no Remote Control: the app was handed the session), and its mod reads. */
  const started = (): void => {
    nextTurn(f, N1, [APP]);
    f.registry.set(N1, { sessionId: N1, pid: 43, status: "idle" });
    f.sessions.modInbox.listen(N1, f.clock.now());
  };
  if (next) started();
  status.resolve({ ok: true, proxyEnv: {} });
  for (let i = 0; i < 5; i++) await nextTick();
  assert.equal(f.queries.length, 0, "no SDK resume of the cleared conversation");
  assert.notEqual(f.sessions.summaryOf(APP)?.state, "running", "no turn runs");
  if (!next) {
    assert.deepEqual(f.sessions.summaryOf(APP)?.queue?.map(item => [item.id, item.wait, item.error]), [["during-start", "desktop_waiting", undefined]],
      "the message is queued again and waits for the next conversation");
    started();
    f.clock.advance(3_001);
    f.sessions.pollQueued();
  }
  await waitFor(() => f.sessions.modInbox.pending(N1).some(offer => offer.itemId === "during-start"));
  assert.equal(f.sessions.activityTarget(N1), APP, "the record followed the app session");
  assert.equal(f.queries.length, 0);
  oneRow(f, "one row, on the new conversation");
});

const PHOTO = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

test("a photo uploaded before the record follows a /clear typed in the Code tab is still there for the send that names it", async t => {
  const f = recordFixture(t);
  const blob = f.sessions.log(APP).image(PHOTO);
  appMoved(f);
  f.app.row(2_000_000, NEXT, [APP]);
  f.clock.advance(3_001);
  f.sessions.modInbox.listen(NEXT, f.clock.now());
  // The send itself is first to see the move: its log starts over before its photo is read.
  assert.equal(await f.sessions.send(APP, "photo-1", "Look", [{ blob, name: "a.png", mediaType: "image/png" }]), APP);
  await waitFor(() => f.sessions.modInbox.pending(NEXT).some(offer => offer.itemId === "photo-1"));
  assert.equal(f.sessions.activityTarget(NEXT), APP, "the record followed");
});

test("a photo uploaded under a record that is then folded away is still there for the send that names it", async t => {
  const f = recordFixture(t);
  const blob = f.sessions.log(APP).image(PHOTO);
  typedClear(f, APP, [APP]);
  nextTurn(f, N1, [APP]);
  f.registry.get(N1)!.status = "idle";
  f.sessions.log(N1);
  f.clock.advance(3_001);
  oneRowOf(f, N1);
  f.sessions.modInbox.listen(N1, f.clock.now());
  // The phone still names the old id: the send goes to the record that stays, with the photo it uploaded.
  assert.equal(await f.sessions.orderedSend(APP, "photo-2", "Look", [{ blob, name: "a.png", mediaType: "image/png" }]), N1);
  await waitFor(() => f.sessions.modInbox.pending(N1).some(offer => offer.itemId === "photo-2"));
});

/** A phone connected to a HostServer over a fake socket. */
function phone(t: TestContext, f: ReturnType<typeof recordFixture>) {
  const host = new HostServer({ listen: "127.0.0.1", port: 0, token: "token", webDir: fileURLToPath(new URL("../web", import.meta.url)), sessions: f.sessions,
    router: { status: async () => ({ ok: true, proxyEnv: {} }), models: async () => [] } as never, hostName: "test", version: "test", recentCli: async () => [] });
  t.after(() => host.close());
  const handlers = new Map<string, ((data?: unknown) => void)[]>();
  const sent: Record<string, unknown>[] = [];
  const peer = { readyState: 1, OPEN: 1, bufferedAmount: 0, send: (text: string) => { sent.push(JSON.parse(text)); }, close: () => {}, terminate: () => {},
    on: (event: string, fn: (data?: unknown) => void) => { handlers.set(event, [...handlers.get(event) ?? [], fn]); } };
  host.connected(peer as never);
  const say = (msg: unknown) => { for (const fn of handlers.get("message") ?? []) fn(JSON.stringify(msg)); };
  say({ t: "hello", token: "token", clientId: "phone", features: [] });
  return { host, sent, say };
}

for (const restart of [false, true]) test(`a folded record's old id is never served: an attach by it is led to the record that stays${restart ? ", after a host restart" : ""}`, async t => {
  const f = recordFixture(t);
  typedClear(f, APP, [APP]);
  nextTurn(f, N1, [APP]);
  f.sessions.log(N1);
  f.clock.advance(3_001);
  oneRowOf(f, N1);
  if (restart) await f.reopen();
  assert.equal(f.sessions.successor(APP), N1);
  assert.equal(f.sessions.log(APP).epoch, f.sessions.log(N1).epoch, "a read by the old id is the record that stays");
  const { sent, say } = phone(t, f);
  const from = sent.length;
  say({ t: "attach", session: APP });
  await waitFor(() => sent.slice(from).some(m => m.t === "error"));
  await new Promise(resolve => setTimeout(resolve, 50));
  const answer = sent.slice(from);
  assert.equal(answer.some(m => m.t === "events" && m.session === APP), false, "no events under the old id");
  assert.ok(answer.some(m => m.t === "error" && m.code === "no_session" && m.session === APP));
  const list = answer.find(m => m.t === "sessions") as { sessions: SessionSummary[] } | undefined;
  assert.ok(list?.sessions.find(s => s.id === N1)?.supersedes?.includes(APP), "the list it is sent leads it to the record that stays");
});
