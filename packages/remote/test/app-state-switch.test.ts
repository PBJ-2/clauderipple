// Phase 3, packages 3–5: a Claude app session's list state and its app-side send guards follow the app's own directory
// row while that row is fresh, and today's file-based paths otherwise (sessions.ts appAuthority, sidebar.ts appRowSummary).
import test from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import { APPSTATE_BEAT_MS, AppSessionDirectory, MISSED_BEATS, REPORT_FRESH_MS } from "../src/app-session-directory.ts";
import { clientFeatures, clientSessions } from "../src/client-compat.ts";
import type { DesktopProcess } from "../src/desktop.ts";
import { PermissionQueue } from "../src/permissions.ts";
import type { AppDirectoryRow, AppSection, AppStateReport, SessionSummary } from "../src/protocol.ts";
import { Sessions, type SessionsOptions } from "../src/sessions.ts";
import { SidebarStorage } from "../src/sidebar-storage.ts";
import { DesktopSidebar } from "../src/sidebar.ts";
import { sessionGroup } from "../web/sidebar.ts";
import { claudeAppData } from "./app-data.ts";

const CLI = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";
const APP = `local_${CLI}`;
const SECTIONS: AppSection[] = [{ id: "pinned", kind: "pinned", name: "", order: 0 }, { id: "work", kind: "manual", name: "Work", order: 1 }, { id: "sessions", kind: "sessions", name: "", order: 2 }];
const router = {
  status: async () => ({ ok: true, proxyEnv: { HTTPS_PROXY: "http://127.0.0.1:1" } }),
  figures: async () => ({ effort: null, cachePct: null, contextPct: null, fiveHourPct: null, fiveHourResetAt: null, workers: [], at: Date.now() }),
} satisfies SessionsOptions["router"];

async function waitFor(predicate: () => boolean): Promise<void> {
  const until = Date.now() + 10_000;
  while (!predicate()) {
    if (Date.now() > until) throw new Error("condition not met");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

/** The app's directory, with its own clock, as the lease holder's mod feeds it. */
function reporter(file?: string) {
  const clock = { now: Date.now() };
  let n = 0;
  const directory = new AppSessionDirectory({ now: () => clock.now, token: () => `tok${++n}`, ...(file ? { file } : {}) });
  let producer = "p-a", lease = "", seq = 0;
  const take = (who = "p-a"): void => {
    producer = who;
    seq = 0;
    lease = (directory.hello({ v: 1, kind: "hello", producer, app: `local_reporter_${who}`, cli: `cli-${who}`, generation: 0 }).body as { lease: string }).lease;
  };
  take();
  const send = (rows: AppDirectoryRow[], extra: Partial<AppStateReport> = {}) => directory.report({
    v: 1, kind: "report", producer, epoch: directory.epoch, lease, seq: ++seq, mode: "full", observedAt: 1, capped: false, limit: 200,
    complete: { rows: true, sections: true }, rows, sections: SECTIONS, ...extra,
  });
  /** The holder's hello, as its mod sends one every beat. */
  const beat = (): void => { directory.hello({ v: 1, kind: "hello", producer, app: `local_reporter_${producer}`, cli: `cli-${producer}`, generation: 0, lease }); };
  return { directory, clock, take, send, beat };
}
const appRow = (extra: Partial<AppDirectoryRow> = {}): AppDirectoryRow => ({ id: APP, title: "PC title", archived: false, pinned: false, group: null, state: "idle", ...extra });

/** A Claude app session the host only lists (no record): its transcript, its sidebar row, its registry entry. */
function appSession(t: TestContext, directory?: AppSessionDirectory, now?: () => number) {
  const app = claudeAppData(t, CLI);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-state-switch-"));
  const projects = path.join(dir, "projects");
  fs.mkdirSync(path.join(projects, "project"), { recursive: true });
  const cwd = path.join(dir, "work");
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(projects, "project", `${CLI}.jsonl`), [
    { type: "user", uuid: "first", cwd, message: { content: "From the app" } },
    { type: "assistant", uuid: "answer", message: { model: "test", content: [{ type: "text", text: "Done" }] } },
  ].map(line => JSON.stringify(line) + "\n").join(""));
  const registry = new Map<string, DesktopProcess>([[CLI, { sessionId: CLI, pid: 42, status: "idle" }]]);
  /** CLIs alive outside the Claude app (a terminal) */
  const external = new Map<string, DesktopProcess>();
  const sessions = new Sessions({
    dir, router, permissions: PermissionQueue.open(path.join(dir, "permissions.json")), coalesceMs: 5, log() {},
    queryFn: () => { throw new Error("no SDK session in these tests"); },
    desktopProjects: projects, desktopRegistry: () => registry, desktopExternalRegistry: () => external, desktopProcesses: () => "", desktopSidebar: { root: app.root },
    modOfferMs: 500, modResultMs: 500, onEvent() {}, onSessions() {}, ...(directory ? { appDirectory: directory } : {}), ...(now ? { now } : {}),
  });
  t.after(async () => {
    for (const session of sessions.list()) sessions.stop(session.id);
    await nextTick();
    sessions.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const row = (): SessionSummary => sessions.list().find(s => s.id === CLI)!;
  return { sessions, registry, external, app, row };
}

// ---- package 3: list and attention ------------------------------------------------------------------------------

test("a fresh app row gives the title, the mark, the archive flag, the pin and the group", t => {
  const r = reporter();
  const f = appSession(t, r.directory);
  r.send([appRow({ state: "working", pinned: true })]);
  let s = f.row();
  assert.deepEqual([s.title, s.state, s.group, s.stateSource, s.stateObservedAt, sessionGroup(s)], ["PC title", "running", "sidebar:pinned", "app", r.clock.now, "working"]);
  const cases: [Partial<AppDirectoryRow>, string, Partial<SessionSummary>][] = [
    [{ state: "needs_input" }, "input", { state: "waiting", unread: false }],
    [{ state: "failed" }, "failed", { state: "error" }],
    [{ state: "unread" }, "review", { state: "idle", unread: true }],
    // The app's files still count it unread (claudeAppData): the app's row says it was read on the PC.
    [{ state: "idle" }, "done", { state: "idle", unread: false }],
    [{ state: "idle", group: { id: "work", name: "Work" } }, "done", { group: "Work" }],
    [{ state: "idle", archived: true }, "done", { archived: true }],
  ];
  for (const [fields, bucket, expected] of cases) {
    r.send([appRow(fields)]);
    s = f.row();
    assert.equal(sessionGroup(s), bucket, JSON.stringify(fields));
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(s[key as keyof SessionSummary], value, `${JSON.stringify(fields)}: ${key}`);
  }
  assert.equal(f.row().stateSource, "app");
});

test("without a fresh row the files' projection stands whole: stale, absent, capped out, unknown, ungrouped-unknown", t => {
  const r = reporter();
  const f = appSession(t, r.directory);
  const files = (why: string): void => {
    const s = f.row();
    assert.deepEqual([s.title, s.unread, s.group, s.stateSource], ["앱 세션", true, "sidebar:ungrouped", "files"], why);
    assert.equal(sessionGroup(s), "review", why);
    // The files' state is dated by the host's last read of them, never by the directory's report.
    assert.ok(typeof s.stateObservedAt === "number" && s.stateObservedAt <= Date.now(), why);
  };
  files("no report yet");
  r.send([appRow({ title: "PC title" })]);
  assert.equal(f.row().title, "PC title");
  // A report under a lease that was let lapse: the reporter went quiet.
  r.clock.now += APPSTATE_BEAT_MS * MISSED_BEATS + 1;
  files("the reporter went quiet");
  r.take("p-b");
  files("a new holder before its own first full");
  r.send([appRow({ id: "local_other" })], { capped: true, complete: { rows: false, sections: true } });
  files("a row of the lease before, beyond the new holder's capped list");
  r.send([appRow()]);
  assert.equal(f.row().stateSource, "app");
  r.send([], { mode: "delta", absent: [APP] });
  files("a delta named it absent");
  r.send([appRow({ state: "unknown" })]);
  files("a mark this host does not know");
  const { state: _state, ...noMark } = appRow();
  r.send([noMark]);
  files("no mark");
  const { group: _, ...noGroup } = appRow();
  r.send([noGroup]);
  files("groups not reported yet");
  r.send([appRow()]);
  assert.equal(f.row().stateSource, "app");
  // The holder renews its lease every beat but sends no report.
  for (let quiet = 0; quiet <= REPORT_FRESH_MS; quiet += APPSTATE_BEAT_MS) { r.clock.now += APPSTATE_BEAT_MS; r.beat(); }
  files("no report for longer than the freshness window, lease renewed");
});

test("a row cached before a restart, and one under a previous lease, never reach the phone", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-state-cache-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "app-directory.json");
  const before = reporter(file);
  before.send([appRow({ title: "cached title", state: "working" })]);
  before.directory.flush();
  const after = reporter(file);
  // The new host's own lease, before its first full: the cached row is restored, never fresh.
  const f = appSession(t, after.directory);
  assert.deepEqual([f.row().title, f.row().stateSource], ["앱 세션", "files"]);
  assert.equal(after.directory.record(APP)?.restored, true);
  after.send([appRow({ id: "local_other" })]);
  assert.deepEqual([f.row().title, f.row().stateSource], ["앱 세션", "files"], "a full of the new lease that does not carry it leaves it restored");
  after.send([appRow({ title: "reported now" })]);
  assert.deepEqual([f.row().title, f.row().stateSource], ["reported now", "app"]);
  // That holder goes quiet and another mod takes the lease: the earlier lease's row is not the new holder's word,
  // neither before its first full nor after one that does not carry the row.
  after.clock.now += APPSTATE_BEAT_MS * MISSED_BEATS + 1;
  after.take("p-b");
  assert.deepEqual([f.row().title, f.row().stateSource], ["앱 세션", "files"]);
  after.send([appRow({ id: "local_other" })]);
  assert.deepEqual([f.row().title, f.row().stateSource], ["앱 세션", "files"]);
});

test("a session a CLI outside the app holds keeps the files' projection, fresh row or not", async t => {
  const r = reporter();
  const f = appSession(t, r.directory);
  r.send([appRow({ state: "working" })]);
  assert.equal(f.row().stateSource, "app");
  // The person resumed the conversation in a terminal: that CLI writes it now, not the app.
  f.registry.delete(CLI);
  f.external.set(CLI, { sessionId: CLI, pid: 77, status: "busy" });
  // The scan reads the process tables at its own pace.
  await waitFor(() => { r.send([appRow({ state: "working" })]); return f.row().ownedExternally === true; });
  assert.deepEqual([f.row().title, f.row().stateSource], ["앱 세션", "files"]);
});

test("the phone's own mark unread stands on a fresh idle row, and the phone's look reads a fresh unread one", t => {
  const r = reporter();
  const f = appSession(t, r.directory);
  r.send([appRow({ state: "idle" })]);
  assert.equal(sessionGroup(f.row()), "done");
  f.sessions.markUnread(CLI);
  assert.equal(sessionGroup(f.row()), "review", "marked on the phone");
  r.send([appRow({ state: "idle", title: "renamed" })]);
  assert.equal(sessionGroup(f.row()), "review", "a new report does not take the person's mark");
  f.sessions.markSeen(CLI);
  assert.equal(sessionGroup(f.row()), "done");
  // The app's dot: review until the phone reads it, as with the files (a read on the phone outranks the dot).
  r.send([appRow({ state: "unread", activityAt: Date.now() - 1_000 })]);
  assert.equal(sessionGroup(f.row()), "review");
  f.sessions.markSeen(CLI);
  assert.equal(sessionGroup(f.row()), "done");
});

test("an old client gets byte-identical summaries: no new field, and the same bytes where the row agrees with the files", t => {
  const r = reporter();
  const f = appSession(t, r.directory);
  const old = clientFeatures(["activityV1", "queueSending", "deliveryV1"]);
  const withApp = clientFeatures(["activityV1", "queueSending", "deliveryV1", "appStateV1"]);
  // A host without the directory at all: what every phone got before appStateV1.
  const before = appSession(t);
  const beforeList = before.sessions.list();
  assert.ok(beforeList.every(s => s.stateSource === "files" || s.stateSource === undefined));
  const filesList = f.sessions.list();
  assert.equal(filesList.find(s => s.id === CLI)!.stateSource, "files");
  // The same session, the same files: the old client's bytes differ only in the fixture's own folder and start time.
  const normal = (list: SessionSummary[]): string => JSON.stringify(clientSessions(list, old)).replaceAll(/"cwd":"[^"]*"|"createdAt":[\d.]+/g, "");
  assert.equal(normal(filesList), normal(beforeList));
  // The row says what the files say: the title, unread, ungrouped, not pinned or archived.
  r.send([appRow({ title: "앱 세션", state: "unread" })]);
  const freshList = f.sessions.list();
  assert.equal(freshList.find(s => s.id === CLI)!.stateSource, "app");
  assert.equal(JSON.stringify(clientSessions(freshList, old)), JSON.stringify(clientSessions(filesList, old)));
  for (const list of [filesList, freshList]) {
    const sent = clientSessions(list, old);
    assert.ok(sent.every(s => !("stateSource" in s) && !("stateObservedAt" in s)));
    // With appStateV1 the same summary, the two fields added at its end.
    const told = clientSessions(list, withApp).find(s => s.id === CLI)!;
    const { stateSource, stateObservedAt, ...rest } = told;
    assert.ok(stateSource && typeof stateObservedAt === "number");
    assert.equal(JSON.stringify(rest), JSON.stringify(sent.find(s => s.id === CLI)));
  }
});

// ---- package 4: execution guards -------------------------------------------------------------------------------

test("the queue offer follows a fresh working or idle row, and today's registry once the row is stale", async t => {
  const r = reporter();
  const f = appSession(t, r.directory);
  // The registry says idle; the app's row says it works: the message waits for the turn.
  r.send([appRow({ state: "working" })]);
  await f.sessions.send(CLI, "held", "Wait for the turn");
  assert.equal(f.sessions.summaryOf(CLI)?.queue?.[0]?.wait, "desktop_busy");
  assert.deepEqual(f.sessions.modInbox.pending(CLI), []);
  // The row says idle while the registry still says busy: the row is the word, and the mod is offered the message.
  f.registry.get(CLI)!.status = "busy";
  r.send([appRow({ state: "idle" })]);
  f.sessions.pollQueued();
  await waitFor(() => f.sessions.modInbox.pending(CLI).length === 1);
  assert.equal(f.sessions.modInbox.claim("held"), true);
  assert.equal(f.sessions.modInbox.result("held", "submitted"), true);
  // A stale working never holds a send: the registry says idle, and the next message is offered at once.
  f.registry.get(CLI)!.status = "idle";
  r.send([appRow({ state: "working" })]);
  r.clock.now += APPSTATE_BEAT_MS * MISSED_BEATS + 1;
  await f.sessions.send(CLI, "after", "After the stale row");
  await waitFor(() => f.sessions.modInbox.pending(CLI).some(offer => offer.itemId === "after"));
});

test("a fresh needs_input holds the queue; working over background work alone lets it go; a row older than the host's own submit is no word", async t => {
  const r = reporter();
  const f = appSession(t, r.directory, () => r.clock.now);
  const wait = () => f.sessions.summaryOf(CLI)?.queue?.[0]?.wait;
  r.send([appRow({ state: "needs_input" })]);
  await f.sessions.send(CLI, "asked", "While the app asks");
  assert.equal(wait(), "desktop_busy");
  // The registry confirms the main turn ended and only background agents run: working is that, and the message goes.
  Object.assign(f.registry.get(CLI)!, { status: "idle", backgroundOnly: true, turnEndedAt: r.clock.now - 10_000 });
  r.send([appRow({ state: "working" })]);
  f.sessions.pollQueued();
  await waitFor(() => f.sessions.modInbox.pending(CLI).length === 1);
  assert.equal(f.sessions.modInbox.claim("asked"), true);
  assert.equal(f.sessions.modInbox.result("asked", "submitted"), true);
  // The mod just submitted it; an idle row received a moment later may have been read before that, so it says nothing
  // of the turn the submit started: today's guard decides (background work alone, a submit the transcript has not shown
  // as a turn yet: busy).
  r.clock.now += 1_000;
  r.send([appRow({ state: "idle" })]);
  await f.sessions.send(CLI, "next", "Right behind it");
  await waitFor(() => wait() === "desktop_busy");
  f.sessions.pollQueued();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(f.sessions.modInbox.pending(CLI), []);
  // A report a beat after the submit is the app's word again: idle, and the message goes.
  r.clock.now += APPSTATE_BEAT_MS;
  r.send([appRow({ state: "idle" })]);
  await waitFor(() => { f.sessions.pollQueued(); return f.sessions.modInbox.pending(CLI).some(offer => offer.itemId === "next"); });
});

test("a row received within a beat of the mod's submit or of a Stop's refusal is no word for the guards; a later one is", async t => {
  const r = reporter();
  // One clock for the host and the directory: the margin is between the host's own act and the report's receipt.
  const f = appSession(t, r.directory, () => r.clock.now);
  const wait = () => f.sessions.summaryOf(CLI)?.queue?.[0]?.wait;
  // A drain the mod's result started is let finish first: the poll skips a session whose drain is still running.
  const drainingTwo = (): boolean => (f.sessions as unknown as { draining: Set<string> }).draining.has(CLI);
  const poll = async (): Promise<void> => { f.sessions.pollQueued(); await new Promise(resolve => setTimeout(resolve, 20)); };
  r.send([appRow({ state: "idle" })]);
  await f.sessions.send(CLI, "one", "First");
  await waitFor(() => f.sessions.modInbox.pending(CLI).length === 1);
  assert.equal(f.sessions.modInbox.claim("one"), true);
  assert.equal(f.sessions.modInbox.result("one", "submitted"), true);
  // Received just after the submit, its list read may have begun before it: today's registry (idle) decides.
  r.clock.now += 1_000;
  r.send([appRow({ state: "working" })]);
  assert.equal(f.row().stateSource, "app", "the list still shows the row");
  await f.sessions.send(CLI, "two", "Second");
  // The host's queue poll (every second) finds the registry idle.
  await waitFor(() => { f.sessions.pollQueued(); return f.sessions.modInbox.pending(CLI).some(offer => offer.itemId === "two"); });
  assert.equal(f.sessions.modInbox.claim("two"), true);
  // The engine refuses it for a Stop that stands, well after that submit: a working row received a moment after the
  // refusal is not someone typing since, so it does not lift the Stop's hold.
  r.clock.now += APPSTATE_BEAT_MS + 1_000;
  assert.equal(f.sessions.modInbox.result("two", "failed", "drop:stopped"), true);
  await waitFor(() => wait() === "stopped" && !drainingTwo());
  r.clock.now += 1_000;
  r.send([appRow({ state: "working" })]);
  await poll();
  assert.equal(wait(), "stopped");
  assert.deepEqual(f.sessions.modInbox.pending(CLI), []);
  // A beat later the app still works: someone typed there, which lifts the hold; the message waits for that turn.
  r.clock.now += APPSTATE_BEAT_MS + 1_000;
  r.send([appRow({ state: "working" })]);
  await poll();
  assert.equal(wait(), "desktop_busy");
  assert.deepEqual(f.sessions.modInbox.pending(CLI), []);
  r.clock.now += 1_000;
  r.send([appRow({ state: "idle" })]);
  f.sessions.pollQueued();
  await waitFor(() => f.sessions.modInbox.pending(CLI).some(offer => offer.itemId === "two"));
});

test("a fresh needs_input or working row keeps the app's ask from going stale; an idle one leaves it to the registry", t => {
  const r = reporter();
  const f = appSession(t, r.directory);
  const working = (f.sessions as unknown as { appWorking(id: string): boolean }).appWorking.bind(f.sessions);
  assert.equal(working(CLI), false, "the registry says idle");
  r.send([appRow({ state: "needs_input" })]);
  assert.equal(working(CLI), true);
  r.send([appRow({ state: "working" })]);
  assert.equal(working(CLI), true);
  // Idle never lets a resume past a registry that says the app's process writes the conversation now.
  f.registry.get(CLI)!.status = "busy";
  r.send([appRow({ state: "idle" })]);
  assert.equal(working(CLI), true);
  f.registry.get(CLI)!.status = "idle";
  assert.equal(working(CLI), false);
  r.send([appRow({ state: "working" })]);
  r.clock.now += APPSTATE_BEAT_MS * MISSED_BEATS + 1;
  assert.equal(working(CLI), false, "a stale working holds nothing");
});

// ---- package 5: no duplicate reads -----------------------------------------------------------------------------

test("a list pass reads neither the app's unread set nor the sidebar's dot for a session a fresh row gives; a stale one reads them", t => {
  const r = reporter();
  const f = appSession(t, r.directory);
  r.send([appRow({ state: "unread" })]);
  let leveldb = 0, dots = 0;
  const read = SidebarStorage.prototype.read, unreadOf = DesktopSidebar.prototype.unreadOf;
  t.after(() => { SidebarStorage.prototype.read = read; DesktopSidebar.prototype.unreadOf = unreadOf; });
  SidebarStorage.prototype.read = function (this: SidebarStorage, ...args: Parameters<SidebarStorage["read"]>) { leveldb++; return read.apply(this, args); };
  DesktopSidebar.prototype.unreadOf = function (this: DesktopSidebar, ...args: Parameters<DesktopSidebar["unreadOf"]>) { dots++; return unreadOf.apply(this, args); };
  assert.equal(f.row().unread, true);
  f.sessions.markSeen(CLI);
  f.sessions.markUnread(CLI);
  assert.deepEqual([leveldb, dots], [0, 0], "the row gave the dot; the app's Local Storage was not read");
  r.clock.now += APPSTATE_BEAT_MS * MISSED_BEATS + 1;
  assert.equal(f.row().stateSource, "files");
  assert.ok(leveldb >= 1 && dots >= 1, "without a fresh row the app's unread set is read, as today");
});
