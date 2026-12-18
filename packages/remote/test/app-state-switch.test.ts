// Phase 3, packages 3–5: a Claude app session's list state follows the app's own directory row while that row is fresh,
// and today's file-based paths otherwise (sessions.ts appAuthority, sidebar.ts appRowSummary). The send guards stay today's.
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
const minute = (at: number): number => Math.floor(at / 60_000) * 60_000;
/** The time the phone gets for the files' state: the app's last confirmation, once it is two minutes old. */
const shownAt = (confirmed: number | undefined, now: number): number | undefined => confirmed !== undefined && now - confirmed >= 120_000 ? minute(confirmed) : undefined;
const appRow = (extra: Partial<AppDirectoryRow> = {}): AppDirectoryRow => ({ id: APP, title: "PC title", archived: false, pinned: false, group: null, state: "idle", ...extra });

/** A Claude app session the host only lists (no record): its transcript, its sidebar row, its registry entry. */
function appSession(t: TestContext, directory?: AppSessionDirectory, now?: () => number, extra: Partial<SessionsOptions> = {}, scheduledTaskId?: string) {
  const app = claudeAppData(t, CLI, undefined, scheduledTaskId);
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
    modOfferMs: 500, modResultMs: 500, onEvent() {}, onSessions() {}, ...(directory ? { appDirectory: directory } : {}), ...(now ? { now } : {}), ...extra,
  });
  t.after(async () => {
    for (const session of sessions.list()) sessions.stop(session.id);
    await nextTick();
    sessions.shutdown();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  /** The session as a phone that announces appStateV1 gets it, and as one that does not. */
  const row = (): SessionSummary => clientSessions(sessions.list(), APP_STATE).find(s => s.id === CLI)!;
  const old = (): SessionSummary => clientSessions(sessions.list(), OLD).find(s => s.id === CLI)!;
  return { sessions, registry, external, app, row, old };
}
const OLD = clientFeatures(["activityV1", "queueSending", "deliveryV1"]);
const APP_STATE = clientFeatures(["activityV1", "queueSending", "deliveryV1", "appStateV1"]);

// ---- package 3: list and attention ------------------------------------------------------------------------------

test("a fresh app row gives the title, the mark, the archive flag, the pin and the group", t => {
  const r = reporter();
  const f = appSession(t, r.directory);
  r.send([appRow({ state: "working", pinned: true })]);
  let s = f.row();
  assert.deepEqual([s.title, s.state, s.group, s.stateSource, s.stateObservedAt, sessionGroup(s)], ["PC title", "running", "sidebar:pinned", "app", undefined, "working"]);
  const cases: [Partial<AppDirectoryRow>, string, Partial<SessionSummary>][] = [
    // The registry says idle: nothing has asked for an approval, so the mark is the app's question about its last reply
    // (see the test below), and the row says "needs an answer" rather than a waiting approval.
    [{ state: "needs_input" }, "input", { state: "idle", unread: false }],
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

test("the app's needs_input mark is a waiting approval only where the engine or the host says one waits; otherwise it is the app's question", t => {
  // ccdfa6cd, 2026-12-11: bypass-permissions session; the app's `standingAsk` (its last reply asked something, answered from
  // the phone, so the app never cleared it) kept the row at needs_input through idle and running turns alike while no
  // approval existed. The phone drew "승인 대기 중 · 컴퓨터의 Claude 앱에서 승인해 주세요" under a running Bash.
  const r = reporter();
  const f = appSession(t, r.directory, () => r.clock.now);
  const at = (status: DesktopProcess["status"]): SessionSummary => {
    f.registry.get(CLI)!.status = status;
    r.clock.now += 4_000;
    r.beat();
    r.send([appRow({ state: "needs_input" })]);
    return f.row();
  };
  let s = at("idle");
  assert.deepEqual([s.state, s.attention?.reason, sessionGroup(s)], ["idle", "question", "input"], "an idle session with the app's question: the row asks for an answer, not an approval");
  s = at("busy");
  assert.deepEqual([s.state, s.attention?.reason, sessionGroup(s)], ["running", "question", "working"], "a running turn is running, never waiting");
  s = at("waiting");
  assert.deepEqual([s.state, sessionGroup(s)], ["waiting", "input"], "the registry says a permission request is open: that is an approval");
  assert.notEqual(s.attention?.reason, "question", "an approval is not the app's question");
});

test("without a fresh row the files' projection stands whole: stale, absent, capped out, unknown, ungrouped-unknown", t => {
  const r = reporter();
  const f = appSession(t, r.directory, () => r.clock.now);
  let confirmed: number | undefined;
  const files = (why: string): void => {
    const s = f.row();
    assert.deepEqual([s.title, s.unread, s.group, s.stateSource], ["앱 세션", true, "sidebar:ungrouped", "files"], why);
    assert.equal(sessionGroup(s), "review", why);
    // Dated by the app's last word on it (none yet: no date), never by the host's reads of the files.
    assert.equal(s.stateObservedAt, shownAt(confirmed, r.clock.now), why);
  };
  files("no report yet");
  r.send([appRow({ title: "PC title" })]);
  confirmed = r.clock.now;
  assert.equal(f.row().title, "PC title");
  // A report under a lease that was let lapse: the reporter went quiet.
  r.clock.now += APPSTATE_BEAT_MS * MISSED_BEATS + 1;
  files("the reporter went quiet");
  r.take("p-b");
  files("a new holder before its own first full");
  r.send([appRow({ id: "local_other" })], { capped: true, complete: { rows: false, sections: true } });
  files("a row of the lease before, beyond the new holder's capped list");
  r.send([appRow()]);
  confirmed = r.clock.now;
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
  confirmed = r.clock.now;
  assert.equal(f.row().stateSource, "app");
  // The holder renews its lease every beat but sends no report.
  for (let quiet = 0; quiet <= REPORT_FRESH_MS; quiet += APPSTATE_BEAT_MS) { r.clock.now += APPSTATE_BEAT_MS; r.beat(); }
  files("no report for longer than the freshness window, lease renewed");
});

test("a row cached before a restart, and one under a previous lease, never reach the phone", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-state-cache-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const file = path.join(dir, "app-directory.json");
  const before = reporter(file);
  before.send([appRow({ title: "cached title", state: "working" })]);
  const confirmed = before.clock.now;
  before.directory.flush();
  const after = reporter(file);
  // The host comes back three minutes later; its reporter's lease is taken then.
  after.clock.now = confirmed + 3 * 60_000;
  after.take();
  // The new host's own lease, before its first full: the cached row is restored, never fresh. When the app last
  // confirmed the session's state is kept across the restart.
  const f = appSession(t, after.directory, () => after.clock.now);
  assert.deepEqual([f.row().title, f.row().stateSource, f.row().stateObservedAt], ["앱 세션", "files", minute(confirmed)]);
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

test("an unchanged list does not go out again as time passes: the state's date moves only when the app reports", async t => {
  const r = reporter();
  let frames = 0;
  const f = appSession(t, r.directory, () => r.clock.now, { onSessions: () => { frames++; } });
  r.send([appRow({ title: "앱 세션", state: "unread" })]);
  const reportedAt = r.clock.now;
  await f.sessions.pollDesktop();
  // The reporter goes quiet: the row turns stale, and the session is the files' again, dated by the app's last word.
  r.clock.now += REPORT_FRESH_MS + 1;
  await f.sessions.pollDesktop();
  assert.deepEqual([f.row().stateSource, f.row().stateObservedAt], ["files", undefined], "no time while the app's word is under two minutes old");
  r.clock.now = reportedAt + 2 * 60_000;
  await f.sessions.pollDesktop();
  assert.deepEqual([f.row().stateSource, f.row().stateObservedAt], ["files", minute(reportedAt)]);
  // An idle host: three minutes of desktop polls, every 3 s, and nothing changed.
  frames = 0;
  for (let polls = 0; polls < 60; polls++) { r.clock.now += 3_000; await f.sessions.pollDesktop(); }
  assert.equal(frames, 0);
  assert.equal(f.row().stateObservedAt, minute(reportedAt));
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

test("a routine's unread result stays in history across app reports, file fallback and manual unread/read", t => {
  const r = reporter();
  const f = appSession(t, r.directory, () => r.clock.now, {}, "daily");
  const check = (source: "files" | "app", group: "done" | "review") => {
    const s = f.row();
    assert.deepEqual([s.stateSource, s.group, sessionGroup(s), sessionGroup(f.old())], [source, "sidebar:routines", group, group]);
    assert.equal("scheduledRun" in s, false);
  };
  check("files", "done");
  r.send([appRow({ state: "unread" })]);
  check("app", "done");
  assert.equal(f.sessions.list().find(s => s.id === CLI)?.unread, true);
  f.sessions.markUnread(CLI);
  check("app", "review");
  r.clock.now += APPSTATE_BEAT_MS * MISSED_BEATS + 1;
  check("files", "review");
  f.sessions.markSeen(CLI);
  check("files", "done");
  r.take("p-b");
  r.send([appRow({ state: "unread", activityAt: r.clock.now + 1 })]);
  check("app", "done");
  for (const [state, bucket] of [["needs_input", "input"], ["working", "working"], ["failed", "failed"]] as const) {
    r.send([appRow({ state })]);
    assert.equal(sessionGroup(f.row()), bucket);
  }
});

test("the phone's own mark unread stands on a fresh idle row until the phone reads it", t => {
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
});

test("the phone's read is weighed against the row's own activity, not the files' older date", t => {
  const r = reporter();
  const f = appSession(t, r.directory, () => r.clock.now);
  r.send([appRow({ state: "unread", activityAt: r.clock.now - 1_000 })]);
  assert.equal(sessionGroup(f.row()), "review");
  f.sessions.markSeen(CLI);
  assert.equal(sessionGroup(f.row()), "done", "read after its last activity");
  // New activity in the app after the read; the app's files still carry the date from before it.
  r.clock.now += 10_000;
  r.send([appRow({ state: "unread", activityAt: r.clock.now - 1_000 })]);
  assert.equal(sessionGroup(f.row()), "review", "the dot for activity after the read shows");
  f.sessions.markSeen(CLI);
  assert.equal(sessionGroup(f.row()), "done");
});

test("the phone's mark unread is a plain one whatever the row says, and only today's paths clear it", async t => {
  const r = reporter();
  const f = appSession(t, r.directory);
  r.send([appRow({ state: "needs_input" })]);
  const mark = f.sessions.markUnread(CLI);
  assert.deepEqual([mark.reason, mark.marked], ["finished", true], "the files say idle: not a permission mark");
  await f.sessions.pollDesktop();
  // The row alone moves (background agents, the app's own ask, back to idle); the files and the registry say idle.
  for (const state of ["working", "needs_input", "idle"] as const) {
    r.send([appRow({ state })]);
    await f.sessions.pollDesktop();
    assert.equal(f.row().attention?.marked, true, state);
    assert.equal(f.old().attention?.marked, true, state);
  }
  // The phone's read clears it, as on main.
  f.sessions.markSeen(CLI);
  assert.equal(f.row().attention, null);
});

test("an away-from-PC push follows the files and the registry, never the row", async t => {
  const r = reporter();
  const alerts: string[] = [];
  const f = appSession(t, r.directory, undefined, { away: async () => true, onAlert: (_id, body) => { alerts.push(body.kind); } });
  r.send([appRow({ state: "idle" })]);
  await f.sessions.pollDesktop();
  for (const state of ["working", "needs_input", "working", "idle"] as const) {
    r.send([appRow({ state })]);
    await f.sessions.pollDesktop();
  }
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(alerts, [], "a row's working (background agents) or ask pushes nothing the files do not say");
});

test("a client without appStateV1 gets the files' summaries byte for byte, fresh row or not; one with it gets the row's", t => {
  const r = reporter();
  const f = appSession(t, r.directory);
  // A host without the directory at all: what every phone got before appStateV1.
  const before = appSession(t);
  // The same session, the same files: the bytes differ only in the fixture's own folder and start time.
  const normal = (list: SessionSummary[]): string => JSON.stringify(clientSessions(list, OLD)).replaceAll(/"cwd":"[^"]*"|"createdAt":[\d.]+/g, "");
  const beforeBytes = normal(before.sessions.list());
  assert.equal(normal(f.sessions.list()), beforeBytes, "no report yet");
  // The files say idle, unpinned, ungrouped, "앱 세션"; the app's row says working, pinned, "PC title".
  r.send([appRow({ state: "working", pinned: true })]);
  assert.equal(normal(f.sessions.list()), beforeBytes, "an old client still gets the files' summary");
  assert.ok(clientSessions(f.sessions.list(), OLD).every(s => !("stateSource" in s) && !("stateObservedAt" in s)));
  const s = f.row();
  assert.deepEqual([s.title, s.state, s.group, s.unread, s.stateSource, sessionGroup(s)], ["PC title", "running", "sidebar:pinned", false, "app", "working"]);
  assert.deepEqual([f.old().title, f.old().state, f.old().group, f.old().unread], ["앱 세션", "idle", "sidebar:ungrouped", true]);
  // The live status line the server adds after listing reaches an appStateV1 client on the row's view too.
  const activity = { phase: "thinking", at: 1 } as unknown as NonNullable<SessionSummary["activity"]>;
  const withActivity = f.sessions.list().map(summary => summary.id === CLI ? { ...summary, activity } : summary);
  assert.deepEqual(clientSessions(withActivity, APP_STATE).find(summary => summary.id === CLI)?.activity, activity);
  assert.equal(clientSessions(withActivity, APP_STATE).find(summary => summary.id === CLI)?.title, "PC title");
});

test("both projections come from one list pass: the app's unread set is read once per snapshot", t => {
  const r = reporter();
  const f = appSession(t, r.directory, () => r.clock.now);
  r.send([appRow({ state: "working", pinned: true })]);
  let reads = 0;
  const read = SidebarStorage.prototype.read;
  t.after(() => { SidebarStorage.prototype.read = read; });
  SidebarStorage.prototype.read = function (this: SidebarStorage, ...args: Parameters<SidebarStorage["read"]>) { if (args[0] === "epitaxy-unread-v1") reads++; return read.apply(this, args); };
  r.clock.now += 3_001;
  const list = f.sessions.list();
  assert.equal(reads, 1);
  assert.deepEqual([clientSessions(list, OLD)[0]!.unread, clientSessions(list, APP_STATE)[0]!.unread], [true, false]);
});

// ---- the send guards: the registry's, never the row's ----------------------------------------------------------
// The directory's row trails the app's process registry by a second or two, and the reporter's own row can stay working;
// a row must neither hold a message the registry lets go nor let go one it holds (owner decision 2026-12-08, red team #1–#4).

test("a fresh working row does not hold a message the registry lets go", async t => {
  const r = reporter();
  const f = appSession(t, r.directory);
  r.send([appRow({ state: "working" })]);
  assert.equal(f.row().stateSource, "app");
  await f.sessions.send(CLI, "now", "The registry says idle");
  await waitFor(() => { f.sessions.pollQueued(); return f.sessions.modInbox.pending(CLI).some(offer => offer.itemId === "now"); });
});

test("a fresh idle row does not let go a message the registry holds", async t => {
  const r = reporter();
  const f = appSession(t, r.directory);
  f.registry.get(CLI)!.status = "busy";
  r.send([appRow({ state: "idle" })]);
  await f.sessions.send(CLI, "held", "The registry says busy");
  await waitFor(() => f.sessions.summaryOf(CLI)?.queue?.[0]?.wait === "desktop_busy");
  f.sessions.pollQueued();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(f.sessions.modInbox.pending(CLI), []);
  f.registry.get(CLI)!.status = "idle";
  f.sessions.pollQueued();
  await waitFor(() => f.sessions.modInbox.pending(CLI).some(offer => offer.itemId === "held"));
});

test("a fresh needs_input or working row does not keep the app's ask from going stale", t => {
  const r = reporter();
  const f = appSession(t, r.directory);
  const working = (f.sessions as unknown as { appWorking(id: string): boolean }).appWorking.bind(f.sessions);
  for (const state of ["needs_input", "working"] as const) {
    r.send([appRow({ state })]);
    assert.equal(working(CLI), false, state);
  }
  f.registry.get(CLI)!.status = "busy";
  r.send([appRow({ state: "idle" })]);
  assert.equal(working(CLI), true, "the registry says busy");
});

// ---- mark done (markDoneV1, S3 2026-12-18) ----------------------------------------------------------------------

test("mark done: a failed, unread or asked session reads as done on both views until its next activity", t => {
  const r = reporter();
  const f = appSession(t, r.directory, () => r.clock.now);
  for (const [state, before] of [["failed", "failed"], ["needs_input", "input"], ["unread", "review"]] as const) {
    r.send([appRow({ state, activityAt: r.clock.now - 1_000 })]);
    assert.equal(sessionGroup(f.row()), before, state);
    f.sessions.markDone(CLI);
    assert.equal(sessionGroup(f.row()), "done", `${state}: marked done`);
    assert.equal(sessionGroup(f.old()), "done", `${state}: an older phone agrees`);
    // The PC keeps its own mark (no mod took the done): the phone's mark stands through later reports.
    r.send([appRow({ state, activityAt: r.clock.now - 1_000 })]);
    assert.equal(sessionGroup(f.row()), "done", `${state}: stands while the app keeps its dot`);
    // The session's next activity ends it: the next failure, finish or question shows again.
    r.clock.now += 10_000;
    r.send([appRow({ state, activityAt: r.clock.now })]);
    assert.equal(sessionGroup(f.row()), before, `${state}: new activity shows again`);
  }
});

test("mark done survives a restart and mark unread takes it back", t => {
  const r = reporter();
  const f = appSession(t, r.directory, () => r.clock.now);
  r.send([appRow({ state: "failed", activityAt: r.clock.now - 1_000 })]);
  f.sessions.markDone(CLI);
  const dir = (f.sessions as unknown as { opts: { dir: string } }).opts.dir;
  const saved = JSON.parse(fs.readFileSync(path.join(dir, "list-state.json"), "utf8")) as { done?: Record<string, number> };
  assert.equal(typeof saved.done?.[CLI], "number", "kept in list-state.json");
  f.sessions.markUnread(CLI);
  assert.notEqual(sessionGroup(f.row()), "done");
  const after = JSON.parse(fs.readFileSync(path.join(dir, "list-state.json"), "utf8")) as { done?: Record<string, number> };
  assert.equal(after.done?.[CLI], undefined);
});

test("mark done asks the session's own mod to mark the PC row completed, only a mod that announced it", t => {
  const r = reporter();
  const f = appSession(t, r.directory, () => r.clock.now);
  r.send([appRow({ state: "failed", activityAt: r.clock.now - 1_000 })]);
  f.sessions.modInbox.listen(CLI, r.clock.now, ["command", "steer"]);
  f.sessions.markDone(CLI);
  assert.deepEqual(f.sessions.modInbox.pending(CLI), [], "an older mod is offered nothing (it would submit the empty text)");
  f.sessions.modInbox.listen(CLI, r.clock.now, ["command", "steer", "done"]);
  f.sessions.markDone(CLI);
  const offers = f.sessions.modInbox.pending(CLI);
  assert.deepEqual(offers.map(offer => [offer.kind, offer.text]), [["done", ""]]);
  assert.equal(f.sessions.modInbox.claim(offers[0]!.itemId), true, "claimed without touching the send queue");
  assert.equal(sessionGroup(f.row()), "done");
});

// ---- side chat (sideChatV1, S3 2026-12-18) on a Claude app session ------------------------------------------------

test("a side chat on a Claude app session forks its conversation through the host and touches neither the app nor its list", async t => {
  const FORK = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  const options: Record<string, unknown>[] = [];
  const queryFn: SessionsOptions["queryFn"] = params => {
    options.push(params.options);
    return {
      async *[Symbol.asyncIterator]() {
        for await (const _user of params.prompt) {
          yield { type: "system", subtype: "init", session_id: FORK };
          yield { type: "assistant", parent_tool_use_id: null, message: { id: "m1", model: "x", content: [{ type: "text", text: "answer" }] } };
          yield { type: "result", subtype: "success", is_error: false, duration_ms: 1, num_turns: 1 };
        }
      },
      interrupt: async () => {}, setModel: async () => {}, setPermissionMode: async () => {}, close: () => {},
    };
  };
  const r = reporter();
  const f = appSession(t, r.directory, undefined, { queryFn });
  r.send([appRow({ state: "idle" })]);
  f.sessions.modInbox.listen(CLI, Date.now(), ["command", "steer", "done"]);
  const side = await f.sessions.sideChat(CLI, "side-app", "summarise this session");
  await waitFor(() => f.sessions.summaryOf(side)?.state === "idle");
  assert.deepEqual([options[0]?.resume, options[0]?.forkSession], [CLI, true], "the app session's conversation, forked");
  assert.deepEqual(f.sessions.modInbox.pending(CLI), [], "nothing was offered to the app session's mod");
  assert.deepEqual(clientSessions(f.sessions.list(), APP_STATE).map(s => s.id), [CLI], "the side chat is in no list");
  assert.deepEqual(clientSessions(f.sessions.list(), OLD).map(s => s.id), [CLI]);
});
