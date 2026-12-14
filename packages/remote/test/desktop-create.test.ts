// Desktop-first create (src/desktop-create.ts, phase-2 design §A): a phone create of a text-first session, while a
// Claude app session's mod answers with the `launch` capability and the parent's settings are the ones asked for,
// becomes a launch offer that mod claims and runs with start_session. The boundaries are the test's own: the app's
// data folder (its session records), its transcripts and process registry, the mod (inbox reads, claims, results)
// and the SDK (every start counted). Counts, not acknowledgements: offers, claims, SDK starts, list rows, user lines.
import test from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import { Sessions, type QueryFn, type SdkUserMessage } from "../src/sessions.ts";
import { PermissionQueue } from "../src/permissions.ts";
import { MessageReceipts, OutcomeUnknownError } from "../src/receipts.ts";
import { LAUNCH_BACKGROUND, LaunchOffers, launchSummary, validLaunchClaim, validLaunchResult } from "../src/desktop-create.ts";
import type { DesktopProcess } from "../src/desktop.ts";
import type { DesktopSettings } from "../src/desktop-settings.ts";
import type { SessionSummary } from "../src/protocol.ts";
import { claudeAppData } from "./app-data.ts";

const PARENT = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const CHILD = "cccccccc-2222-4222-8222-cccccccccccc";
const CHILD_APP = "local_dddddddd-3333-4333-8333-dddddddddddd";
const MODEL = "claude-opus-5-5";
const line = (value: unknown) => JSON.stringify(value) + "\n";

async function waitFor(predicate: () => boolean, what = "condition"): Promise<void> {
  const end = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() > end) throw new Error(`${what} not met`);
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}

/** An SDK that answers every message with one turn; each `queryFn` call is one SDK start. */
function sdk() {
  const starts: Record<string, unknown>[] = [];
  const users: SdkUserMessage[] = [];
  const queryFn: QueryFn = params => {
    starts.push(params.options);
    return {
      async *[Symbol.asyncIterator]() {
        let turn = 0;
        for await (const user of params.prompt) {
          users.push(user);
          if (turn++ === 0) yield { type: "system", subtype: "init", session_id: "sdk-1" };
          yield { type: "assistant", parent_tool_use_id: null, message: { id: `m${turn}`, model: "x", content: [{ type: "text", text: "ok" }] } };
          yield { type: "result", subtype: "success", is_error: false, duration_ms: 1, num_turns: 1 };
        }
      },
      interrupt: async () => {}, setModel: async () => {}, setPermissionMode: async () => {}, close: () => {},
    };
  };
  return { starts, users, queryFn };
}

interface FixtureOptions { parentModel?: string; parentEffort?: string; dir?: string; root?: string; now?: { value: number }; launchAdoptionMs?: number;
  /** The parent's own app record beyond its settings (where it works: cwd, originCwd, worktreePath, spawnedFrom). */
  parentPlace?: (cwd: string) => Record<string, unknown> }

/** One Claude app session (PARENT) with the mod, in an app data folder the host only reads. */
function fixture(t: TestContext, options: FixtureOptions = {}) {
  const root = options.root ?? fs.mkdtempSync(path.join(os.tmpdir(), "desktop-create-"));
  if (!options.root) t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const app = claudeAppData(t, PARENT);
  const scopeDir = (() => {
    const base = path.join(app.root, "claude-code-sessions");
    const account = fs.readdirSync(base)[0]!;
    return path.join(base, account, fs.readdirSync(path.join(base, account))[0]!);
  })();
  const appRecord = (appId: string, cli: string | undefined, extra: Record<string, unknown> = {}) =>
    fs.writeFileSync(path.join(scopeDir, `${appId}.json`), JSON.stringify({ sessionId: appId, ...(cli ? { cliSessionId: cli } : {}), title: "앱 세션", lastActivityAt: 2_000_000, lastFocusedAt: 1, ...extra }));
  const projects = path.join(root, "projects");
  const cwd = path.join(root, "work");
  appRecord(`local_${PARENT}`, PARENT, { model: options.parentModel ?? MODEL, effort: options.parentEffort ?? "high", ...(options.parentPlace ? options.parentPlace(cwd) : { cwd, originCwd: cwd }) });
  fs.mkdirSync(path.join(projects, "project"), { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const transcript = (id: string) => path.join(projects, "project", `${id}.jsonl`);
  if (!fs.existsSync(transcript(PARENT))) fs.writeFileSync(transcript(PARENT), line({ type: "user", uuid: "p-1", cwd, message: { content: "parent work" } }) +
    line({ type: "assistant", uuid: "p-2", message: { model: MODEL, content: [{ type: "text", text: "parent answer" }] } }));
  const registry = new Map<string, DesktopProcess>([[PARENT, { sessionId: PARENT, pid: 41, status: "idle", cwd }]]);
  const clock = options.now ?? { value: 5_000_000 };
  const boundary = sdk();
  const lists: SessionSummary[][] = [];
  const sessions: Sessions = new Sessions({ dir: options.dir ?? path.join(root, "host"), permissions: PermissionQueue.open(path.join(root, "permissions.json")),
    router: { status: async () => ({ ok: true, proxyEnv: {} }), figures: async () => { throw new Error("unused"); } },
    queryFn: boundary.queryFn, desktopProjects: projects, desktopRegistry: () => registry, desktopProcesses: () => "", desktopSidebar: { root: app.root },
    launchOfferMs: 300, launchResultMs: 300, ...(options.launchAdoptionMs !== undefined ? { launchAdoptionMs: options.launchAdoptionMs } : {}), modOfferMs: 300, modResultMs: 500, now: () => clock.value, log() {},
    onEvent() {}, onSessions: () => { lists.push(sessions.list()); } });
  t.after(async () => { sessions.shutdown(); await nextTick(); });
  /** The parent's mod reads its inbox, announcing what it can do and the mode its engine holds. */
  const mod = (caps = ["command", "steer", "applaunch"], mode = "auto") => sessions.modInbox.listen(PARENT, clock.value, caps, mode);
  /** The app started the child: its own record of it, its CLI in the registry, its transcript's first lines. */
  const child = (opts: { record?: boolean; transcript?: boolean; extra?: Record<string, unknown> } = {}) => {
    // The app's records are read again on a miss at most every 250 ms (DesktopSettings.cliSessionIdFor).
    clock.value += 300;
    if (opts.record !== false) appRecord(CHILD_APP, CHILD, { model: MODEL, effort: "high", ...opts.extra });
    registry.set(CHILD, { sessionId: CHILD, pid: 42, status: "idle", cwd });
    if (opts.transcript !== false) fs.writeFileSync(transcript(CHILD), line({ type: "user", uuid: "c-1", cwd, message: { content: `Background:\n${LAUNCH_BACKGROUND}\n\nTask:\nfix the failing tests` } }) +
      line({ type: "assistant", uuid: "c-2", message: { model: MODEL, content: [{ type: "text", text: "Fixed." }] } }));
  };
  const create = (clientMsgId: string, text = "fix the failing tests", extra: Record<string, unknown> = {}) =>
    sessions.create({ clientMsgId, cwd, model: MODEL, effort: "high", text, permissionMode: "auto", ...extra });
  /** Rows the phone's list would draw for the create and for the child's CLI id. */
  const rows = (id: string) => ({ record: sessions.list().filter(s => s.id === id).length, child: sessions.list().filter(s => s.id === CHILD).length });
  const userLines = (id: string) => sessions.log(id).readAfter(0).events.filter(e => e.kind === "user");
  return { root, app, sessions, registry, clock, boundary, lists, cwd, mod, child, create, rows, userLines, transcript, appRecord };
}

test("the launch wire validates claims and results on their own, never with the inbox's 4 KiB message shape", () => {
  assert.equal(validLaunchClaim({ launchId: "l-1" }), true);
  assert.equal(validLaunchClaim({ launchId: "l-1", rev: 2, decline: "mode" }), true);
  assert.equal(validLaunchClaim({ launchId: "l-1", decline: "anything" }), false);
  assert.equal(validLaunchClaim({ itemId: "l-1" }), false);
  assert.equal(validLaunchResult({ launchId: "l-1", outcome: "started", childId: "local_abc" }), true);
  assert.equal(validLaunchResult({ launchId: "l-1", outcome: "started" }), false, "a start names its child");
  assert.equal(validLaunchResult({ launchId: "l-1", outcome: "started", childId: "cse_abc" }), false, "a bridge id is not a child app id");
  assert.equal(validLaunchResult({ launchId: "l-1", outcome: "refused", childId: "local_abc" }), false);
  assert.equal(validLaunchResult({ launchId: "l-1", outcome: "unknown", reason: "threw" }), true);
  assert.equal(validLaunchResult({ launchId: "l-1", outcome: "started", childId: "local_abc", detached: false, model: MODEL, effort: "high", permissionMode: "auto" }), true);
  assert.equal(validLaunchResult({ launchId: "l-1", outcome: "started", childId: "local_abc", text: "private" }), false);
  assert.ok(LAUNCH_BACKGROUND.length >= 80, "start_session refuses a fresh background under 80 characters");
  assert.deepEqual(launchSummary({ launchId: "l", parent: "p", phase: "bound", at: 0, detached: false, echoed: true }), { phase: "ready", nested: true });
  assert.deepEqual(launchSummary({ launchId: "l", parent: "p", phase: "bound", at: 0 }), { phase: "started" }, "bound alone, its first message not seen: not ready");
});

test("an offer claimed twice is claimed once; an unclaimed one expires; a claim that cannot be saved calls nothing", async () => {
  let saves = 0;
  const offers = new LaunchOffers(() => ++saves === 1);
  const base = { sessionId: "p", cwd: "/w", title: "t", prompt: "p", background: LAUNCH_BACKGROUND, expect: {} };
  const first = offers.offer({ ...base, launchId: "a" }, 1_000);
  const rev = offers.pending("p")[0]!.rev;
  assert.equal(offers.claim("a", rev + 1), false, "a claim from a stale read is refused");
  assert.equal(offers.claim("a", rev), true);
  assert.equal(offers.claim("a", rev), false);
  assert.equal(await first, "claimed");
  assert.equal(await offers.offer({ ...base, launchId: "b" }, 5), "expired");
  const third = offers.offer({ ...base, launchId: "c" }, 1_000);
  assert.equal(offers.claim("c"), false, "not saved: not claimed");
  assert.equal(await third, "withdrawn");
});

test("Desktop present with a fresh mod: one offer, one claim, no SDK start, one row from starting to the child's, the first message once", async t => {
  const f = fixture(t);
  f.mod();
  const created = f.create("create-1");
  await waitFor(() => f.sessions.launchOffers.pending(PARENT).length === 1, "offer");
  const [offer] = f.sessions.launchOffers.pending(PARENT);
  assert.equal(offer!.prompt, "fix the failing tests", "the prompt travels verbatim");
  assert.equal(offer!.cwd, f.cwd);
  assert.deepEqual(offer!.expect, { model: MODEL, mode: "auto" });
  const starting = f.sessions.list().filter(s => s.origin === "host");
  assert.equal(starting.length, 1, "listed before the child exists");
  assert.equal(starting[0]!.state, "starting");
  assert.deepEqual(starting[0]!.desktopCreate, { phase: "starting" });
  const id = starting[0]!.id;
  assert.equal(f.sessions.launchClaim(offer!.launchId, offer!.rev), true);
  assert.equal(f.sessions.launchClaim(offer!.launchId, offer!.rev), false, "a repeated claim authorizes nothing more");
  assert.equal(f.sessions.launchResult({ launchId: offer!.launchId, outcome: "started", childId: CHILD_APP }), true);
  assert.equal(await created, id);
  assert.equal(MessageReceipts.open(path.join(f.root, "host", "receipts.json")).status("create:create-1"), "completed");
  // The result came with no child CLI yet: the row is the create's alone.
  assert.deepEqual(f.rows(id), { record: 1, child: 0 });
  f.child();
  await waitFor(() => f.sessions.summaryOf(id)?.desktopCreate?.phase === "ready", "bound");
  await f.sessions.pollDesktop();
  await f.sessions.pollDesktop();
  assert.deepEqual(f.rows(id), { record: 1, child: 0 }, "one row, under the id the phone has");
  const users = f.userLines(id);
  assert.equal(users.length, 1, "the first message once");
  assert.equal(users[0]!.kind === "user" && users[0]!.clientMsgId, "create-1", "under the create's id, so the phone's bubble is replaced");
  assert.equal(users[0]!.kind === "user" && users[0]!.text, "fix the failing tests", "the person's words, not the app's wrapping");
  assert.ok(f.sessions.log(id).readAfter(0).events.some(e => e.kind === "assistant"), "the child's answer follows");
  assert.equal(f.boundary.starts.length, 0, "no SDK session");
  assert.equal(f.boundary.users.length, 0, "the first message never also went through the SDK");
  // A resend after reconnect gets the same session, and starts nothing.
  assert.equal(await f.create("create-1"), id);
  assert.equal(f.sessions.launchOffers.pending(PARENT).length, 0);
  await assert.rejects(f.create("create-1", "other words"), /다른 내용/, "the same id with other words is refused");
  assert.equal(f.boundary.starts.length, 0);
});

test("the same create sent twice while it runs rides the first: one offer, one claim, one session", async t => {
  const f = fixture(t);
  f.mod();
  const first = f.create("create-2");
  const second = f.create("create-2");
  await waitFor(() => f.sessions.launchOffers.pending(PARENT).length === 1);
  assert.equal(f.sessions.launchOffers.pending(PARENT).length, 1);
  const [offer] = f.sessions.launchOffers.pending(PARENT);
  f.sessions.launchClaim(offer!.launchId, offer!.rev);
  f.sessions.launchResult({ launchId: offer!.launchId, outcome: "started", childId: CHILD_APP });
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a, b);
  assert.equal(f.sessions.list().filter(s => s.origin === "host").length, 1);
  assert.equal(f.boundary.starts.length, 0);
});

test("a child seen before the result is the create's row once the result names it", async t => {
  const f = fixture(t);
  f.mod();
  const created = f.create("create-3");
  await waitFor(() => f.sessions.launchOffers.pending(PARENT).length === 1);
  const [offer] = f.sessions.launchOffers.pending(PARENT);
  f.sessions.launchClaim(offer!.launchId, offer!.rev);
  f.child();
  f.clock.value += 3_001; // the app's sidebar is read again
  // Until the result names it, nothing says this CLI is the create's: it is any app session.
  assert.equal(f.sessions.list().filter(s => s.id === CHILD).length, 1);
  f.sessions.launchResult({ launchId: offer!.launchId, outcome: "started", childId: CHILD_APP });
  const id = await created;
  assert.deepEqual(f.rows(id), { record: 1, child: 0 }, "bound at once: no second row");
  await f.sessions.pollDesktop();
  assert.equal(f.userLines(id).length, 1);
  assert.equal(f.boundary.starts.length, 0);
});

for (const [label, setup] of [
  ["no mod answers (the app is closed, or not on this computer)", (_f: ReturnType<typeof fixture>) => {}],
  ["the mod predates launches", (f: ReturnType<typeof fixture>) => f.mod(["command", "steer"])],
  ["the parent's mode differs from the one asked for", (f: ReturnType<typeof fixture>) => f.mod(undefined, "default")],
  ["the mod has not reported a mode", (f: ReturnType<typeof fixture>) => f.sessions.modInbox.listen(PARENT, f.clock.value, ["command", "steer", "applaunch"])],
  ["the parent's app process is gone (presence unknown)", (f: ReturnType<typeof fixture>) => { f.mod(); f.registry.delete(PARENT); }],
] as const) test(`today's create path when ${label}: no offer, one SDK start`, async t => {
  const f = fixture(t);
  setup(f);
  const id = await f.create("create-today");
  assert.equal(f.sessions.launchOffers.pending(PARENT).length, 0);
  assert.equal(f.boundary.starts.length, 1);
  assert.equal(f.sessions.summaryOf(id)?.desktopCreate, undefined);
});

test("today's create path when no parent has the settings asked for (another model): no offer", async t => {
  const f = fixture(t, { parentModel: "claude-sonnet-5-5" });
  f.mod();
  await f.create("create-model");
  assert.equal(f.boundary.starts.length, 1);
});

for (const [label, text] of [["photo-first (no text: the photos follow as a send)", ""], ["slash-first", "/review the diff"]] as const) {
  test(`a ${label} create goes today's way: no offer`, async t => {
    const f = fixture(t);
    f.mod();
    const id = await f.create("create-special", text, text ? {} : { hint: "photos" });
    assert.equal(f.sessions.launchOffers.pending(PARENT).length, 0);
    assert.equal(f.boundary.starts.length, text ? 1 : 0, "a slash command runs in the SDK session; an empty create waits for its first send");
    assert.equal(f.sessions.summaryOf(id)?.desktopCreate, undefined);
  });
}

for (const [label, act] of [
  ["the mod declines it (its engine holds another mode)", (f: ReturnType<typeof fixture>, launchId: string, rev: number) => assert.equal(f.sessions.launchClaim(launchId, rev, "mode"), true)],
  ["no mod claims it in time", () => {}],
] as const) test(`an offer that ${label} was never called: the same create goes today's way, under the same row`, async t => {
  const f = fixture(t);
  f.mod();
  const created = f.create("create-4");
  await waitFor(() => f.sessions.launchOffers.pending(PARENT).length === 1);
  const [offer] = f.sessions.launchOffers.pending(PARENT);
  const row = f.sessions.list().find(s => s.origin === "host")!.id;
  act(f, offer!.launchId, offer!.rev);
  assert.equal(await created, row);
  assert.equal(f.boundary.starts.length, 1);
  assert.equal(f.boundary.users.length, 1, "the first message, once");
  assert.equal(f.sessions.list().filter(s => s.origin === "host").length, 1);
  assert.equal(f.sessions.summaryOf(row)?.desktopCreate, undefined);
  // A claim after it went the other way authorizes nothing.
  assert.equal(f.sessions.launchClaim(offer!.launchId, offer!.rev), false);
});

test("a lost result is answered unknown, never retried; a resend stays unknown; the result coming late binds the row", async t => {
  const f = fixture(t);
  f.mod();
  const created = f.create("create-5");
  await waitFor(() => f.sessions.launchOffers.pending(PARENT).length === 1);
  const [offer] = f.sessions.launchOffers.pending(PARENT);
  f.sessions.launchClaim(offer!.launchId, offer!.rev);
  await assert.rejects(created, OutcomeUnknownError);
  const id = f.sessions.list().find(s => s.origin === "host")!.id;
  assert.equal(f.sessions.summaryOf(id)?.state, "error");
  assert.deepEqual(f.sessions.summaryOf(id)?.desktopCreate, { phase: "unknown" });
  await assert.rejects(f.create("create-5"), OutcomeUnknownError);
  assert.equal(f.sessions.launchOffers.pending(PARENT).length, 0, "never offered again");
  assert.equal(f.boundary.starts.length, 0, "never an SDK session in its place");
  // A message for it is refused, not queued behind a session nobody knows exists.
  assert.throws(() => f.sessions.send(id, "after-unknown", "and then?"), /알 수 없습니다/);
  // The mod's result, sent again later, is still the truth.
  assert.equal(f.sessions.launchResult({ launchId: offer!.launchId, outcome: "started", childId: CHILD_APP }), true);
  f.child();
  await waitFor(() => f.sessions.summaryOf(id)?.desktopCreate?.phase === "ready");
  assert.equal(await f.create("create-5"), id);
  assert.deepEqual(f.rows(id), { record: 1, child: 0 });
  assert.equal(f.boundary.starts.length, 0);
});

test("the app refusing the start fails the create and sends that parent's next creates today's way for a while", async t => {
  const f = fixture(t);
  f.mod();
  const created = f.create("create-6");
  await waitFor(() => f.sessions.launchOffers.pending(PARENT).length === 1);
  const [offer] = f.sessions.launchOffers.pending(PARENT);
  f.sessions.launchClaim(offer!.launchId, offer!.rev);
  f.sessions.launchResult({ launchId: offer!.launchId, outcome: "refused", reason: "deny" });
  await assert.rejects(created, /시작하지 못했습니다/);
  await assert.rejects(f.create("create-6"), /시작하지 못했습니다/, "a resend gets the same answer");
  assert.equal(f.sessions.launchResult({ launchId: offer!.launchId, outcome: "started", childId: CHILD_APP }), false, "a refused launch is not turned into a start");
  f.mod();
  await f.create("create-7");
  assert.equal(f.boundary.starts.length, 1, "the next create goes the existing way");
  assert.equal(f.sessions.launchOffers.pending(PARENT).length, 0);
});

test("the child's actual settings are recorded, and a model the app ignored is said, not hidden", async t => {
  const f = fixture(t);
  f.mod();
  const created = f.create("create-8");
  await waitFor(() => f.sessions.launchOffers.pending(PARENT).length === 1);
  const [offer] = f.sessions.launchOffers.pending(PARENT);
  f.sessions.launchClaim(offer!.launchId, offer!.rev);
  f.sessions.launchResult({ launchId: offer!.launchId, outcome: "started", childId: CHILD_APP });
  const id = await created;
  // The second report: the child stayed nested, and runs another model than asked for.
  assert.equal(f.sessions.launchResult({ launchId: offer!.launchId, outcome: "started", childId: CHILD_APP, detached: false, model: "claude-sonnet-5-5", effort: "high", permissionMode: "auto" }), true);
  const summary = f.sessions.summaryOf(id)!;
  assert.equal(summary.model, "claude-sonnet-5-5");
  assert.deepEqual(summary.desktopCreate, { phase: "started", nested: true });
  assert.equal(f.sessions.log(id).readAfter(0).events.filter(e => e.kind === "notice" && e.code === "desktop_settings_failed").length, 1);
  assert.equal(f.sessions.launchResult({ launchId: offer!.launchId, outcome: "started", childId: "local_someone-else" }), false, "another child for the same launch is refused");
});

test("a message sent while the child starts waits for it and goes to the child's mod, never to an SDK session", async t => {
  const f = fixture(t);
  f.mod();
  const created = f.create("create-9");
  await waitFor(() => f.sessions.launchOffers.pending(PARENT).length === 1);
  const id = f.sessions.list().find(s => s.origin === "host")!.id;
  assert.equal(await f.sessions.send(id, "second-1", "and the docs too"), id);
  await assert.rejects(f.sessions.setMode(id, "plan"), /시작되는 중/);
  const [offer] = f.sessions.launchOffers.pending(PARENT);
  f.sessions.launchClaim(offer!.launchId, offer!.rev);
  f.sessions.launchResult({ launchId: offer!.launchId, outcome: "started", childId: CHILD_APP });
  await created;
  assert.deepEqual(f.sessions.summaryOf(id)?.queue?.map(item => item.id), ["second-1"]);
  f.child();
  await waitFor(() => f.sessions.summaryOf(id)?.desktopCreate?.phase === "ready");
  await f.sessions.pollDesktop();
  f.sessions.modInbox.listen(CHILD, f.clock.value, ["command", "steer", "applaunch"], "auto");
  f.sessions.pollQueued();
  await waitFor(() => f.sessions.modInbox.pending(CHILD).some(item => item.itemId === "second-1"), "offered to the child's mod");
  assert.equal(f.boundary.starts.length, 0);
});

test("a host restart: an unclaimed offer was never called (failed, not retried); a claimed one is unknown until the mod's result", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-create-restart-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const now = { value: 5_000_000 };
  const dir = path.join(root, "host");
  const before = fixture(t, { root, dir, now });
  before.mod();
  const claimed = before.create("claimed-1");
  await waitFor(() => before.sessions.launchOffers.pending(PARENT).length === 1);
  const [offer] = before.sessions.launchOffers.pending(PARENT);
  before.sessions.launchClaim(offer!.launchId, offer!.rev);
  const unclaimed = before.create("unclaimed-1");
  await waitFor(() => before.sessions.launchOffers.pending(PARENT).length === 1);
  before.sessions.shutdown();
  await Promise.allSettled([claimed, unclaimed]);
  const after = fixture(t, { root, dir, now });
  after.sessions.recover();
  const rows = after.sessions.list().filter(s => s.origin === "host");
  assert.equal(rows.length, 2);
  await assert.rejects(after.create("claimed-1"), OutcomeUnknownError, "claimed before the restart: unknown, never started again");
  await assert.rejects(after.create("unclaimed-1"), /다시 시작되어/, "never offered after the restart: failed, never started");
  assert.equal(after.sessions.launchOffers.pending(PARENT).length, 0);
  assert.equal(after.boundary.starts.length, 0);
  const failed = rows.find(s => s.desktopCreate?.phase === "failed")!.id;
  assert.throws(() => after.sessions.send(failed, "late-1", "are you there?"), /다시 시작되어/, "nothing waits on a session that was never started");
  // The mod sends its result again after the restart: the claimed one is the child's after all.
  assert.equal(after.sessions.launchResult({ launchId: offer!.launchId, outcome: "started", childId: CHILD_APP }), true);
  after.child();
  const id = rows.find(s => s.desktopCreate?.phase === "unknown")!.id;
  await waitFor(() => after.sessions.summaryOf(id)?.desktopCreate?.phase === "ready");
  assert.equal(await after.create("claimed-1"), id);
  assert.equal(after.boundary.starts.length, 0);
});

/** Offers the create, has the mod claim it and report it started; resolves to the row's id once the create answered. */
async function started(f: ReturnType<typeof fixture>, clientMsgId: string): Promise<{ id: string; launchId: string }> {
  f.mod();
  const created = f.create(clientMsgId);
  await waitFor(() => f.sessions.launchOffers.pending(PARENT).length === 1, "offer");
  const [offer] = f.sessions.launchOffers.pending(PARENT);
  assert.equal(f.sessions.launchClaim(offer!.launchId, offer!.rev), true);
  assert.equal(f.sessions.launchResult({ launchId: offer!.launchId, outcome: "started", childId: CHILD_APP }), true);
  return { id: await created, launchId: offer!.launchId };
}

// The app runs a child that names its parent's own project in the parent's folder as the parent holds it (its
// worktree, when it has one): only a parent the app's record and the registry put in the very folder asked for.
for (const [label, place, processCwd] of [
  ["the parent works in a worktree of its own", (cwd: string) => ({ cwd: `${cwd}-wt`, originCwd: cwd, worktreePath: `${cwd}-wt`, branch: "claude/x" }), undefined],
  ["the parent's record names a worktree even in the folder asked for", (cwd: string) => ({ cwd, originCwd: cwd, worktreePath: cwd }), undefined],
  ["the parent shares another session's checkout", (cwd: string) => ({ cwd, originCwd: cwd, spawnedFrom: { sessionId: "local_host", sharedCheckout: true } }), undefined],
  ["the parent started in another folder", (cwd: string) => ({ cwd, originCwd: path.dirname(cwd) }), undefined],
  ["the parent runs over SSH", (cwd: string) => ({ cwd, originCwd: cwd, sshConfig: { sshHost: "box" } }), undefined],
  ["the parent's record names no folder", () => ({}), undefined],
  ["the registry puts the parent's process in another folder", (cwd: string) => ({ cwd, originCwd: cwd }), "elsewhere"],
] as const) test(`today's create path when ${label}: no offer, one SDK start`, async t => {
  const f = fixture(t, { parentPlace: place });
  if (processCwd) f.registry.set(PARENT, { sessionId: PARENT, pid: 41, status: "idle", cwd: path.join(f.root, processCwd) });
  f.mod();
  const id = await f.create("create-place");
  assert.equal(f.sessions.launchOffers.pending(PARENT).length, 0);
  assert.equal(f.boundary.starts.length, 1);
  assert.equal(f.sessions.summaryOf(id)?.desktopCreate, undefined);
});

test("the model is offered as the app's own record spells it; a parent whose model only its transcript shows is not offered", async t => {
  const f = fixture(t, { parentPlace: cwd => ({ cwd, originCwd: cwd }) });
  const scope = path.dirname(fs.readdirSync(path.join(f.app.root, "claude-code-sessions"), { recursive: true }).map(String).map(name => path.join(f.app.root, "claude-code-sessions", name)).find(file => file.endsWith(`local_${PARENT}.json`))!);
  fs.writeFileSync(path.join(scope, `local_${PARENT}.json`), JSON.stringify({ sessionId: `local_${PARENT}`, cliSessionId: PARENT, effort: "high", cwd: f.cwd, originCwd: f.cwd, lastActivityAt: 2_000_000, lastFocusedAt: 1 }));
  f.clock.value += 3_001;
  f.mod();
  await f.create("create-no-model");
  assert.equal(f.sessions.launchOffers.pending(PARENT).length, 0);
  assert.equal(f.boundary.starts.length, 1);
});

test("a bound child its app's registry has not seen yet takes no SDK write: a follow-up waits for its mod, Send Now says it is starting", async t => {
  const f = fixture(t);
  const { id } = await started(f, "create-10");
  f.child();
  await waitFor(() => f.sessions.summaryOf(id)?.desktopCreate?.phase === "ready", "bound");
  // The app's record named the CLI before its process registered.
  f.registry.delete(CHILD);
  assert.equal(await f.sessions.send(id, "follow-1", "and the docs too"), id);
  assert.deepEqual(f.sessions.summaryOf(id)?.queue?.map(item => item.id), ["follow-1"]);
  f.sessions.pollQueued();
  await f.sessions.pollDesktop();
  await assert.rejects(f.sessions.sendQueued(id, "follow-1"), /시작되는 중/);
  assert.deepEqual(f.sessions.summaryOf(id)?.queue?.map(item => item.id), ["follow-1"], "still queued");
  assert.equal(f.boundary.starts.length, 0, "never an SDK resume on the child's CLI id");
  // The child registers and its mod reads: the follow-up goes to the mod.
  f.registry.set(CHILD, { sessionId: CHILD, pid: 42, status: "idle", cwd: f.cwd });
  f.sessions.modInbox.listen(CHILD, f.clock.value, ["command", "steer", "applaunch"], "auto");
  f.sessions.pollQueued();
  await waitFor(() => f.sessions.modInbox.pending(CHILD).some(item => item.itemId === "follow-1"), "offered to the child's mod");
  // Seen running, then gone (the app closed): still no SDK; a message waits, Send Now names the mod.
  f.registry.delete(CHILD);
  assert.equal(await f.sessions.send(id, "follow-2", "still there?"), id);
  await assert.rejects(f.sessions.sendQueued(id, "follow-2"), /리플 모드가 응답하지 않아/);
  assert.equal(f.boundary.starts.length, 0);
});

test("the child's own row, opened before the result named it, is folded into the create's: one row", async t => {
  const f = fixture(t);
  f.mod();
  const created = f.create("create-11");
  await waitFor(() => f.sessions.launchOffers.pending(PARENT).length === 1);
  const [offer] = f.sessions.launchOffers.pending(PARENT);
  f.sessions.launchClaim(offer!.launchId, offer!.rev);
  f.child();
  f.clock.value += 3_001;
  // A phone picks the child's model from the list as for any app session: the host makes a record under its CLI id.
  await f.sessions.setModel(CHILD, MODEL, "high");
  const saved = () => JSON.stringify(JSON.parse(fs.readFileSync(path.join(f.root, "host", "sessions.json"), "utf8")));
  assert.ok(saved().includes(`"id":"${CHILD}"`), "the child's own record");
  f.sessions.launchResult({ launchId: offer!.launchId, outcome: "started", childId: CHILD_APP });
  const id = await created;
  await waitFor(() => f.sessions.summaryOf(id)?.desktopCreate?.phase === "ready", "bound despite the other record");
  assert.deepEqual(f.rows(id), { record: 1, child: 0 }, "one row");
  assert.equal(saved().includes(`"id":"${CHILD}"`), false, "no second record under the CLI id");
  assert.equal(f.sessions.log(id).readAfter(0).events.filter(e => e.kind === "user").length, 1, "the first message once");
  assert.equal(f.boundary.starts.length, 0);
});

test("a child the app named but whose CLI never came is said unknown once its time is up, its follow-ups fail; one that turns up later is followed", async t => {
  const f = fixture(t, { launchAdoptionMs: 50 });
  const { id } = await started(f, "create-12");
  assert.equal(await f.sessions.send(id, "follow-3", "and then?"), id);
  await waitFor(() => f.sessions.summaryOf(id)?.desktopCreate?.phase === "unknown", "said unknown");
  assert.equal(f.sessions.summaryOf(id)?.state, "error");
  assert.ok(f.sessions.log(id).readAfter(0).events.some(e => e.kind === "result" && !e.ok && /알 수 없습니다/.test(e.error ?? "")));
  assert.match(f.sessions.summaryOf(id)?.queue?.find(item => item.id === "follow-3")?.error ?? "", /알 수 없습니다/, "the follow-up fails with the same words, kept");
  await assert.rejects(f.sessions.sendQueued(id, "follow-3"), /알 수 없습니다/);
  assert.equal(f.sessions.launchOffers.pending(PARENT).length, 0, "never offered again");
  f.child();
  await f.sessions.pollDesktop();
  await waitFor(() => f.sessions.summaryOf(id)?.desktopCreate?.phase === "ready", "followed when it turns up");
  assert.equal(f.boundary.starts.length, 0);
});

test("a follow-up queued while the child starts fails with the app's refusal, and Send Now answers it", async t => {
  const f = fixture(t);
  f.mod();
  const created = f.create("create-13");
  await waitFor(() => f.sessions.launchOffers.pending(PARENT).length === 1);
  const id = f.sessions.list().find(s => s.origin === "host")!.id;
  assert.equal(await f.sessions.send(id, "follow-4", "and the docs"), id);
  await assert.rejects(f.sessions.sendQueued(id, "follow-4"), /시작되는 중/, "Send Now while it starts says so, never a success");
  const [offer] = f.sessions.launchOffers.pending(PARENT);
  f.sessions.launchClaim(offer!.launchId, offer!.rev);
  f.sessions.launchResult({ launchId: offer!.launchId, outcome: "refused", reason: "tool-error" });
  await assert.rejects(created, /시작하지 못했습니다/);
  const item = f.sessions.summaryOf(id)?.queue?.find(queued => queued.id === "follow-4");
  assert.match(item?.error ?? "", /시작하지 못했습니다/, "kept, failed with the refusal");
  await assert.rejects(f.sessions.sendQueued(id, "follow-4"), /시작하지 못했습니다/);
  assert.equal(f.boundary.starts.length, 0);
});

test("a refusal that comes after the host stopped waiting is taken: the create reads failed, not unknown", async t => {
  const f = fixture(t);
  f.mod();
  const created = f.create("create-14");
  await waitFor(() => f.sessions.launchOffers.pending(PARENT).length === 1);
  const [offer] = f.sessions.launchOffers.pending(PARENT);
  f.sessions.launchClaim(offer!.launchId, offer!.rev);
  await assert.rejects(created, OutcomeUnknownError);
  const id = f.sessions.list().find(s => s.origin === "host")!.id;
  assert.equal(f.sessions.launchResult({ launchId: offer!.launchId, outcome: "refused", reason: "deny" }), true);
  assert.deepEqual(f.sessions.summaryOf(id)?.desktopCreate, { phase: "failed" });
  await assert.rejects(f.create("create-14"), /시작하지 못했습니다/);
  assert.equal(f.sessions.launchResult({ launchId: offer!.launchId, outcome: "refused", reason: "deny" }), true, "the same answer again is taken");
  assert.equal(f.sessions.launchResult({ launchId: offer!.launchId, outcome: "started", childId: CHILD_APP }), false);
  assert.equal(f.boundary.starts.length, 0);
});

test("a mod that called nothing because its session's settings changed after the claim: failed, and that parent is offered the next create", async t => {
  const f = fixture(t);
  f.mod();
  const created = f.create("create-15");
  await waitFor(() => f.sessions.launchOffers.pending(PARENT).length === 1);
  const [offer] = f.sessions.launchOffers.pending(PARENT);
  f.sessions.launchClaim(offer!.launchId, offer!.rev);
  assert.equal(f.sessions.launchResult({ launchId: offer!.launchId, outcome: "refused", reason: "changed" }), true);
  await assert.rejects(created, /시작하지 못했습니다/);
  f.mod();
  void f.create("create-16").catch(() => {});
  await waitFor(() => f.sessions.launchOffers.pending(PARENT).length === 1, "offered again: no cooldown for a changed mode");
  assert.equal(f.boundary.starts.length, 0);
});

test("the wire takes the new declines and the changed reason", () => {
  assert.equal(validLaunchClaim({ launchId: "l-1", rev: 1, decline: "cwd" }), true);
  assert.equal(validLaunchClaim({ launchId: "l-1", rev: 1, decline: "images" }), true);
  assert.equal(validLaunchResult({ launchId: "l-1", outcome: "refused", reason: "changed" }), true);
});

test("a bound child with Remote Control on is not left waiting: its follow-up goes to its mod", async t => {
  const f = fixture(t);
  const { id } = await started(f, "create-17");
  f.child();
  await waitFor(() => f.sessions.summaryOf(id)?.desktopCreate?.phase === "ready", "bound");
  f.registry.set(CHILD, { sessionId: CHILD, pid: 42, status: "idle", cwd: f.cwd, bridgeSessionId: "cse_child" });
  f.sessions.modInbox.listen(CHILD, f.clock.value, ["command", "steer", "applaunch"], "auto");
  assert.equal(await f.sessions.send(id, "follow-5", "and the docs"), id);
  f.sessions.pollQueued();
  await waitFor(() => f.sessions.modInbox.pending(CHILD).some(item => item.itemId === "follow-5"), "offered to the child's mod");
  assert.equal(f.boundary.starts.length, 0);
});

// Round-2 review (2026-12-08).
test("a mod that announces only the older `launch` capability is offered no launch: today's create path", async t => {
  const f = fixture(t);
  f.mod(["command", "steer", "launch"]);
  const id = await f.create("create-20");
  assert.equal(f.sessions.launchOffers.pending(PARENT).length, 0, "never offered");
  assert.equal(f.sessions.summaryOf(id)?.desktopCreate, undefined, "not a desktop-first create");
  await waitFor(() => f.boundary.starts.length === 1, "today's SDK start");
});

test("a pending launch's child under its own CLI id is never resumed through the SDK before it is bound", async t => {
  const f = fixture(t);
  f.mod();
  const created = f.create("create-21");
  await waitFor(() => f.sessions.launchOffers.pending(PARENT).length === 1);
  const [offer] = f.sessions.launchOffers.pending(PARENT);
  f.sessions.launchClaim(offer!.launchId, offer!.rev);
  // The app started it (its record says this parent did), but the mod's result has not come; its process has not registered.
  readAppRecordsLate(f);
  f.child({ extra: { spawnedFrom: { sessionId: `local_${PARENT}` } } });
  f.registry.delete(CHILD);
  f.clock.value += 3_001;
  await assert.rejects(Promise.resolve().then(() => f.sessions.send(CHILD, "raw-1", "hello from the list")), /시작되는 중/);
  await assert.rejects(f.sessions.setMode(CHILD, "default"), /시작되는 중/);
  assert.equal(f.boundary.starts.length, 0, "no SDK resume on the child's CLI id");
  f.sessions.launchResult({ launchId: offer!.launchId, outcome: "started", childId: CHILD_APP });
  const id = await created;
  await waitFor(() => f.sessions.summaryOf(id)?.desktopCreate?.phase === "ready", "bound");
  assert.equal(f.boundary.starts.length, 0);
});

test("a bound child whose first message never shows is not ready: said unknown once its time is up, ready when it comes", async t => {
  const f = fixture(t, { launchAdoptionMs: 150 });
  f.mod();
  const created = f.create("create-22");
  await waitFor(() => f.sessions.launchOffers.pending(PARENT).length === 1, "offer");
  const [offer] = f.sessions.launchOffers.pending(PARENT);
  f.sessions.launchClaim(offer!.launchId, offer!.rev);
  // The child's CLI wrote a transcript, but not the start_session prompt.
  f.child({ transcript: false });
  fs.writeFileSync(f.transcript(CHILD), line({ type: "system", uuid: "c-0", cwd: f.cwd, subtype: "init" }));
  f.sessions.launchResult({ launchId: offer!.launchId, outcome: "started", childId: CHILD_APP });
  const id = await created;
  assert.ok(JSON.stringify(JSON.parse(fs.readFileSync(path.join(f.root, "host", "sessions.json"), "utf8"))).includes(`"sdkSessionId":"${CHILD}"`), "bound at once");
  assert.equal(f.sessions.summaryOf(id)?.desktopCreate?.phase, "started", "bound alone is not ready");
  await waitFor(() => f.sessions.summaryOf(id)?.desktopCreate?.phase === "unknown", "said unknown");
  fs.appendFileSync(f.transcript(CHILD), line({ type: "user", uuid: "c-1", cwd: f.cwd, message: { content: `Background:\n${LAUNCH_BACKGROUND}\n\nTask:\nfix the failing tests` } }));
  await f.sessions.pollDesktop();
  await waitFor(() => f.sessions.summaryOf(id)?.desktopCreate?.phase === "ready", "ready once the first message shows");
  assert.equal(f.userLines(id).length, 1);
  assert.equal(f.boundary.starts.length, 0);
});

test("a child row imported, then moved on by a /clear in the app, is still folded into the create's: matched by the ids it held", async t => {
  const f = fixture(t);
  const CHILD2 = "eeeeeeee-4444-4444-8444-eeeeeeeeeeee";
  f.mod();
  const created = f.create("create-23");
  await waitFor(() => f.sessions.launchOffers.pending(PARENT).length === 1);
  const [offer] = f.sessions.launchOffers.pending(PARENT);
  f.sessions.launchClaim(offer!.launchId, offer!.rev);
  f.child();
  f.clock.value += 3_001;
  await f.sessions.setModel(CHILD, MODEL, "high");
  // The app clears in place: its record of the child names a new CLI id and the one it left.
  f.appRecord(CHILD_APP, CHILD2, { model: MODEL, effort: "high", priorCliSessionIds: [CHILD] });
  f.registry.delete(CHILD);
  f.registry.set(CHILD2, { sessionId: CHILD2, pid: 43, status: "idle", cwd: f.cwd });
  fs.writeFileSync(f.transcript(CHILD2), line({ type: "user", uuid: "d-1", cwd: f.cwd, message: { content: "after the clear" } }));
  f.clock.value += 3_001;
  f.sessions.list();
  const saved = () => JSON.parse(fs.readFileSync(path.join(f.root, "host", "sessions.json"), "utf8")) as unknown;
  assert.ok(JSON.stringify(saved()).includes(`"sdkSessionId":"${CHILD2}"`), "the imported row followed the clear");
  f.sessions.launchResult({ launchId: offer!.launchId, outcome: "started", childId: CHILD_APP });
  const id = await created;
  await waitFor(() => JSON.stringify(saved()).includes(`"id":"${CHILD}"`) === false, "folded");
  assert.equal(f.sessions.list().filter(s => s.id === CHILD || s.id === CHILD2).length, 0, "one row, the create's");
  assert.notEqual(f.sessions.summaryOf(id)?.desktopCreate?.phase, "unknown");
  assert.equal(f.boundary.starts.length, 0);
});

test("a refusal after the create was said unknown replaces the follow-ups' unknown error with the refusal", async t => {
  const f = fixture(t);
  f.mod();
  const created = f.create("create-24");
  await waitFor(() => f.sessions.launchOffers.pending(PARENT).length === 1);
  const id = f.sessions.list().find(s => s.origin === "host")!.id;
  assert.equal(await f.sessions.send(id, "follow-24", "and the docs"), id);
  const [offer] = f.sessions.launchOffers.pending(PARENT);
  f.sessions.launchClaim(offer!.launchId, offer!.rev);
  await assert.rejects(created, OutcomeUnknownError);
  assert.match(f.sessions.summaryOf(id)?.queue?.find(item => item.id === "follow-24")?.error ?? "", /알 수 없습니다/);
  assert.equal(f.sessions.launchResult({ launchId: offer!.launchId, outcome: "refused", reason: "deny" }), true);
  assert.match(f.sessions.summaryOf(id)?.queue?.find(item => item.id === "follow-24")?.error ?? "", /시작하지 못했습니다/, "the refusal, not the stale unknown");
  assert.equal(f.boundary.starts.length, 0);
});

/** The sidebar reads the app's records now, the host's settings 2 s later: from 1 s later on the two disagree. */
function readAppRecordsLate(f: ReturnType<typeof fixture>): void {
  f.clock.value += 3_001;
  f.sessions.list();
  f.clock.value += 2_000;
  (f.sessions as unknown as { desktopSettings: DesktopSettings }).desktopSettings.freshRecordFor(PARENT);
}

test("a pending launch's child whose app record the 3 s cache has not read yet is still never resumed through the SDK", async t => {
  const f = fixture(t);
  f.mod();
  const created = f.create("create-25");
  await waitFor(() => f.sessions.launchOffers.pending(PARENT).length === 1);
  const [offer] = f.sessions.launchOffers.pending(PARENT);
  f.sessions.launchClaim(offer!.launchId, offer!.rev);
  // The app's records were last read moments before the child's was written: the sidebar reads them again (its 3 s
  // are up) and lists the child, while the host's read of them is still inside its own 3 s.
  readAppRecordsLate(f);
  f.child({ extra: { spawnedFrom: { sessionId: `local_${PARENT}` } } });
  f.registry.delete(CHILD);
  f.clock.value += 1_000;
  await assert.rejects(Promise.resolve().then(() => f.sessions.send(CHILD, "raw-25", "hello from the list")), /시작되는 중/);
  assert.equal(f.boundary.starts.length, 0, "no SDK resume on the child's CLI id");
  f.sessions.launchResult({ launchId: offer!.launchId, outcome: "started", childId: CHILD_APP });
  const id = await created;
  await waitFor(() => f.sessions.summaryOf(id)?.desktopCreate?.phase === "ready", "bound");
  assert.equal(f.boundary.starts.length, 0);
});

test("a session begun after the claim in the launch's folder, whose fresh record names another starter, is not held", async t => {
  const f = fixture(t);
  f.mod();
  void f.create("create-26").catch(() => {});
  await waitFor(() => f.sessions.launchOffers.pending(PARENT).length === 1);
  const [offer] = f.sessions.launchOffers.pending(PARENT);
  f.sessions.launchClaim(offer!.launchId, offer!.rev);
  readAppRecordsLate(f);
  f.child({ extra: { spawnedFrom: { sessionId: "local_someone-else" } } });
  f.registry.delete(CHILD);
  f.clock.value += 1_000;
  assert.equal(await f.sessions.send(CHILD, "raw-26", "hello"), CHILD);
  await waitFor(() => f.boundary.starts.length === 1, "an unrelated session resumes as it always did");
});

test("a late started result after a bound child was said unknown keeps it bound: its first message makes the create ready", async t => {
  const f = fixture(t, { launchAdoptionMs: 150 });
  f.mod();
  const created = f.create("create-27");
  await waitFor(() => f.sessions.launchOffers.pending(PARENT).length === 1, "offer");
  const [offer] = f.sessions.launchOffers.pending(PARENT);
  f.sessions.launchClaim(offer!.launchId, offer!.rev);
  f.child({ transcript: false });
  fs.writeFileSync(f.transcript(CHILD), line({ type: "system", uuid: "c-0", cwd: f.cwd, subtype: "init" }));
  f.sessions.launchResult({ launchId: offer!.launchId, outcome: "started", childId: CHILD_APP });
  const id = await created;
  await waitFor(() => f.sessions.summaryOf(id)?.desktopCreate?.phase === "unknown", "said unknown");
  // The mod's result again (the detach answered late): not a second binding, and not stuck short of ready.
  assert.equal(f.sessions.launchResult({ launchId: offer!.launchId, outcome: "started", childId: CHILD_APP, detached: false }), true);
  assert.equal(f.sessions.summaryOf(id)?.desktopCreate?.phase, "started");
  assert.equal(f.sessions.summaryOf(id)?.desktopCreate?.nested, true);
  fs.appendFileSync(f.transcript(CHILD), line({ type: "user", uuid: "c-1", cwd: f.cwd, message: { content: `Background:\n${LAUNCH_BACKGROUND}\n\nTask:\nfix the failing tests` } }));
  await f.sessions.pollDesktop();
  await waitFor(() => f.sessions.summaryOf(id)?.desktopCreate?.phase === "ready", "ready once the first message shows");
  // The late detach answer moves it to top level.
  assert.equal(f.sessions.launchResult({ launchId: offer!.launchId, outcome: "started", childId: CHILD_APP, detached: true }), true);
  assert.equal(f.sessions.summaryOf(id)?.desktopCreate?.nested, undefined);
  assert.equal(f.userLines(id).length, 1);
  assert.equal(f.boundary.starts.length, 0);
});
