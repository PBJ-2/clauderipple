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
import { setImmediate as nextTick } from "node:timers/promises";
import { Sessions } from "../src/sessions.ts";
import { BridgeClient } from "../src/bridge-client.ts";
import { PermissionQueue } from "../src/permissions.ts";
import { MessageReceipts } from "../src/receipts.ts";
import type { DesktopProcess } from "../src/desktop.ts";
import type { SessionEvent, SessionSummary } from "../src/protocol.ts";
import { reduce } from "../web/timeline.ts";
import { claudeAppData } from "./app-data.ts";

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
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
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
  const sessions: Sessions = new Sessions({ dir: path.join(root, "host"), permissions: PermissionQueue.open(path.join(root, "permissions.json")),
    router: { status: async () => ({ ok: true, proxyEnv: {} }), figures: async () => { throw new Error("unused"); } },
    queryFn: () => { throw new Error("must not start a host session"); }, desktopProjects: projects, desktopRegistry: () => registry,
    desktopProcesses: () => "", desktopSidebar: { root: app.root }, bridgeClient, modOfferMs: 500, modResultMs: 500, now: () => now, log() {},
    onEvent() {}, onSessions: () => { lists.push(sessions.list()); }, onConversation: (id, cli) => { conversations.push([id, cli]); } });
  t.after(async () => { sessions.shutdown(); await nextTick(); });
  // The phone opened it: the host keeps a record (and its own log) for the app's conversation.
  if (record) sessions.log(APP);
  const events = (): SessionEvent[] => sessions.log(APP).readAfter(0).events;
  const texts = () => reduce(events()).items.flatMap(item => item.type === "user" || item.type === "assistant" ? [typeof item.text === "string" ? item.text : ""] : []);
  return { sessions, registry, app, file, cwd, lists, conversations, events, texts, root, clock: { advance: (ms: number) => { now += ms; }, now: () => now } };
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
