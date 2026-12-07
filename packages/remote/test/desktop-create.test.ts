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

interface FixtureOptions { parentModel?: string; parentEffort?: string; dir?: string; root?: string; now?: { value: number } }

/** One Claude app session (PARENT) with the mod, in an app data folder the host only reads. */
function fixture(t: TestContext, options: FixtureOptions = {}) {
  const root = options.root ?? fs.mkdtempSync(path.join(os.tmpdir(), "desktop-create-"));
  if (!options.root) t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = claudeAppData(t, PARENT);
  const scopeDir = (() => {
    const base = path.join(app.root, "claude-code-sessions");
    const account = fs.readdirSync(base)[0]!;
    return path.join(base, account, fs.readdirSync(path.join(base, account))[0]!);
  })();
  const appRecord = (appId: string, cli: string | undefined, extra: Record<string, unknown> = {}) =>
    fs.writeFileSync(path.join(scopeDir, `${appId}.json`), JSON.stringify({ sessionId: appId, ...(cli ? { cliSessionId: cli } : {}), title: "앱 세션", lastActivityAt: 2_000_000, lastFocusedAt: 1, ...extra }));
  appRecord(`local_${PARENT}`, PARENT, { model: options.parentModel ?? MODEL, effort: options.parentEffort ?? "high" });
  const projects = path.join(root, "projects");
  const cwd = path.join(root, "work");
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
    launchOfferMs: 300, launchResultMs: 300, modOfferMs: 300, modResultMs: 500, now: () => clock.value, log() {},
    onEvent() {}, onSessions: () => { lists.push(sessions.list()); } });
  t.after(async () => { sessions.shutdown(); await nextTick(); });
  /** The parent's mod reads its inbox, announcing what it can do and the mode its engine holds. */
  const mod = (caps = ["command", "steer", "launch"], mode = "auto") => sessions.modInbox.listen(PARENT, clock.value, caps, mode);
  /** The app started the child: its own record of it, its CLI in the registry, its transcript's first lines. */
  const child = (opts: { record?: boolean; transcript?: boolean } = {}) => {
    // The app's records are read again on a miss at most every 250 ms (DesktopSettings.cliSessionIdFor).
    clock.value += 300;
    if (opts.record !== false) appRecord(CHILD_APP, CHILD, { model: MODEL, effort: "high" });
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
  assert.deepEqual(launchSummary({ launchId: "l", parent: "p", phase: "bound", at: 0, detached: false }), { phase: "ready", nested: true });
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
  ["the mod has not reported a mode", (f: ReturnType<typeof fixture>) => f.sessions.modInbox.listen(PARENT, f.clock.value, ["command", "steer", "launch"])],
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
  assert.throws(() => f.sessions.send(id, "after-unknown", "and then?"), /확인할 수 없습니다/);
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
  await assert.rejects(created, /시작하지 않았습니다/);
  await assert.rejects(f.create("create-6"), /시작하지 않았습니다/, "a resend gets the same answer");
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
  f.sessions.modInbox.listen(CHILD, f.clock.value, ["command", "steer", "launch"], "auto");
  f.sessions.pollQueued();
  await waitFor(() => f.sessions.modInbox.pending(CHILD).some(item => item.itemId === "second-1"), "offered to the child's mod");
  assert.equal(f.boundary.starts.length, 0);
});

test("a host restart: an unclaimed offer was never called (failed, not retried); a claimed one is unknown until the mod's result", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-create-restart-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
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
  await assert.rejects(after.create("unclaimed-1"), /다시 시작되었습니다/, "never offered after the restart: failed, never started");
  assert.equal(after.sessions.launchOffers.pending(PARENT).length, 0);
  assert.equal(after.boundary.starts.length, 0);
  const failed = rows.find(s => s.desktopCreate?.phase === "failed")!.id;
  assert.throws(() => after.sessions.send(failed, "late-1", "are you there?"), /다시 시작되었습니다/, "nothing waits on a session that was never started");
  // The mod sends its result again after the restart: the claimed one is the child's after all.
  assert.equal(after.sessions.launchResult({ launchId: offer!.launchId, outcome: "started", childId: CHILD_APP }), true);
  after.child();
  const id = rows.find(s => s.desktopCreate?.phase === "unknown")!.id;
  await waitFor(() => after.sessions.summaryOf(id)?.desktopCreate?.phase === "ready");
  assert.equal(await after.create("claimed-1"), id);
  assert.equal(after.boundary.starts.length, 0);
});
