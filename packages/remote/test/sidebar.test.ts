import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { APP_ROW_WAIT_MS, APP_UNREAD_GRACE_MS, awaitsAppRow, DesktopSidebar, PHONE_GROUP, UNGROUPED, windowsSidebarRoot } from "../src/sidebar.ts";
import { SidebarStorage } from "../src/sidebar-storage.ts";
import { sessionGroup, sidebarSections, sidebarState } from "../web/sidebar.ts";
import { clientFeatures, clientSessions } from "../src/client-compat.ts";
import { APP_VIEW, type Attention, type SessionSummary } from "../src/protocol.ts";

const account = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", org = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const id = "cccccccc-cccc-cccc-cccc-cccccccccccc", other = "dddddddd-dddd-dddd-dddd-dddddddddddd";
function vint(n: number): Buffer { const out: number[] = []; do { out.push((n & 127) | (n > 127 ? 128 : 0)); n = Math.floor(n / 128); } while (n); return Buffer.from(out); }
const field = (b: Buffer) => Buffer.concat([vint(b.length), b]);
function wal(value: unknown, sequence = 1n): Buffer {
  const header = Buffer.alloc(12); header.writeBigUInt64LE(sequence); header.writeUInt32LE(1, 8);
  const batch = Buffer.concat([header, Buffer.from([1]), field(Buffer.from("_https://claude.ai\0\x01epitaxy-unread-v1")), field(Buffer.concat([Buffer.from([1]), Buffer.from(JSON.stringify(value))]))]);
  const record = Buffer.alloc(7); record.writeUInt16LE(batch.length, 4); record[6] = 1;
  return Buffer.concat([record, batch]);
}
function summary(sessionId: string, origin: "host" | "desktop" = "desktop"): SessionSummary {
  return { id: sessionId, origin, title: "transcript title", cwd: "/fixture", model: "test", effort: null, state: "idle", pending: 0, createdAt: 1, updatedAt: 1, lastSeq: 0, epoch: "" };
}
function fixture(t: import("node:test").TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sidebar-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const dir = path.join(root, "claude-code-sessions", account, org), storage = path.join(root, "Local Storage", "leveldb");
  fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(storage, { recursive: true });
  const write = (file: string, value: unknown) => fs.writeFileSync(path.join(root, file), JSON.stringify(value));
  write("config.json", { lastKnownAccountUuid: account });
  const scope = `${account}/${org}`;
  const config = { preferences: { epitaxyPrefs: {
    "dframe-group-scopes": { [scope]: { groups: [{ id: "g", name: "사용자 그룹" }], assignments: { [`code:local_${id}`]: "g", [`code:local_${other}`]: "g" }, order: { g: [`code:local_${id}`, `code:local_${other}`] } } },
    "dframe-code-sections": { [scope]: { sections: [{ id: "sessions", kind: "sessions", order: 2 }, { id: "g", kind: "manual", name: "사용자 그룹", order: 1, sortBy: "recency" }] } },
  } } };
  write("claude_desktop_config.json", config);
  const session = (cli: string, activity: number, extra = {}) => write(`claude-code-sessions/${scope}/local_${cli}.json`, { sessionId: `local_${cli}`, cliSessionId: cli, title: `앱 제목 ${cli[0]}`, lastActivityAt: activity, lastFocusedAt: 1, ...extra });
  session(id, 100); session(other, 200);
  fs.writeFileSync(path.join(storage, "000001.log"), wal({ state: { unreadIds: [`local_${id}`] } }));
  let now = 0;
  return { root, dir, storage, config, write, session, sidebar: new DesktopSidebar({ root, now: () => now }), advance: () => { now += 3001; }, time: () => now };
}
test("a session the app re-keyed by a /clear names the ids it left, malformed ones and its own id left out", t => {
  const f = fixture(t);
  const old = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";
  f.session(id, 100, { priorCliSessionIds: [old, "not-an-id", 7, id] });
  f.advance();
  const listed = f.sidebar.join([summary(id), summary(old), summary(other)], v => v);
  assert.deepEqual(listed.find(s => s.id === id)?.supersedes, [old]);
  assert.equal(listed.some(s => s.id === old), false, "the left id is not listed");
  assert.equal(listed.find(s => s.id === other)?.supersedes, undefined, "a session that never moved names nothing");
});

test("a session cleared in the Code tab, its row naming no CLI id until the next turn, does not list the id it left", t => {
  const f = fixture(t);
  const old = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";
  f.write(`claude-code-sessions/${account}/${org}/local_${id}.json`, { sessionId: `local_${id}`, title: "앱 제목 c", lastActivityAt: 100, lastFocusedAt: 1, priorCliSessionIds: [old] });
  f.advance();
  const listed = f.sidebar.join([summary(old), summary(other)], v => v);
  assert.deepEqual(listed.map(s => s.id), [other], "the cleared conversation is not listed as if it were the session");
  assert.equal(f.sidebar.read().sessions.has(old), false, "the cleared row names no CLI id");
  assert.equal(f.sidebar.read().cleared.get(old)?.sessionId, `local_${id}`, "the cleared row is filed by the id it left");
  // The host's record of the app session stands for its row until the next turn starts the new conversation.
  const kept = f.sidebar.join([summary(old), summary(other)], v => v, () => false, new Set(), s => s === old);
  assert.deepEqual(kept.map(s => s.id), [old, other]);
  assert.deepEqual([kept[0]!.title, kept[0]!.appSessionId], ["앱 제목 c", `local_${id}`], "listed as the app session's row");
});

test("Windows sidebar discovers only one complete, verified packaged-app layout", t => {
  const f = fixture(t);
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), "sidebar-appdata-"));
  t.after(() => fs.rmSync(appData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  assert.equal(windowsSidebarRoot(appData), undefined);
  const root = path.join(appData, "Claude-Data", "claude_package");
  fs.cpSync(f.root, root, { recursive: true });
  assert.equal(windowsSidebarRoot(appData), root);
  assert.deepEqual(new DesktopSidebar({ root: windowsSidebarRoot(appData)! }).read().groups, f.sidebar.read().groups);
  fs.cpSync(f.root, path.join(appData, "Claude-Data", "claude_other"), { recursive: true });
  assert.equal(windowsSidebarRoot(appData), undefined, "ambiguous app profiles are not guessed");
  fs.rmSync(path.join(root, "claude_desktop_config.json"));
  fs.rmSync(path.join(appData, "Claude-Data", "claude_other"), { recursive: true });
  assert.equal(windowsSidebarRoot(appData), undefined, "incomplete data does not enable the sidebar");
});

test("app group order, recency, exact titles and unread IDs (unless focused since the last activity)", t => {
  const f = fixture(t), snapshot = f.sidebar.read();
  assert.deepEqual(snapshot.groups.map(g => g.name), ["사용자 그룹", UNGROUPED]);
  assert.deepEqual(snapshot.groups[0]?.sessions, [other, id]);
  const joined = f.sidebar.join([summary(id), summary(other), summary("phone", "host")], s => s);
  assert.equal(joined[0]?.title, "앱 제목 c"); assert.equal(joined[0]?.unread, true);
  assert.equal(joined[1]?.unread, false); assert.equal(joined[2]?.group, PHONE_GROUP);
  // Focused in the app after its last activity: read, though the stored set (saved late) lists it.
  f.session(id, 100, { lastFocusedAt: 150 }); f.advance(); f.sidebar.read();
  assert.equal(f.sidebar.join([summary(id)], s => s)[0]?.unread, false);
  f.session(id, 100); f.advance(); f.sidebar.read();
  // Long after the last activity: only the unread one is "recent", lifted out of its group.
  const later = sidebarSections(joined, snapshot.groups.map(g => g.name), Number.MAX_SAFE_INTEGER);
  assert.deepEqual(later.map(g => g.name), ["최근", "사용자 그룹", "휴대폰에서 시작"]);
  assert.deepEqual(later[0]?.sessions.map(s => s.id), [id]);
  assert.deepEqual(later[1]?.sessions.map(s => s.id), [other]);
  // Within the hour every session is recent.
  const now = Math.max(...joined.map(s => s.updatedAt)) + 1;
  assert.equal(sidebarSections(joined, snapshot.groups.map(g => g.name), now)[0]?.sessions.length, 3);
  assert.equal(sidebarState(joined[0]!), "unread"); assert.equal(sidebarState(joined[1]!), "read");
  assert.equal(sidebarState({ ...joined[1]!, state: "running" }), "running");
  assert.equal(sidebarState({ ...joined[0]!, state: "error" }), "error");
  // Current Desktop precedence: active work outranks unread completion. A background-only
  // turn has its own working glyph; a stale transcript task count alone is not liveness.
  assert.equal(sidebarState({ ...joined[0]!, state: "running" }), "running");
  assert.equal(sidebarState({ ...joined[1]!, state: "idle", background: true }), "background");
  assert.equal(sidebarState({ ...joined[1]!, state: "idle", tasks: 2 }), "read");
});
test("mtime cache obeys three-second gate; archived rows reach the phone and SDK IDs join phone handoffs", t => {
  const f = fixture(t); f.sidebar.read();
  f.session(id, 300, { title: "새 이름", isArchived: true });
  assert.equal(f.sidebar.read().sessions.get(id)?.title, "앱 제목 c");
  f.write(`claude-code-sessions/${account}/${org}/archived-sessions.idx`, { v: 1, archived: [`local_${other}`] });
  f.advance();
  const archived = f.sidebar.join([summary(id), { ...summary(other, "host"), desktopBridge: true }], s => s);
  assert.deepEqual(archived.map(s => [s.id, s.archived]), [[id, true], [other, true]]);
  assert.equal(archived[0]?.title, "새 이름");
  assert.equal(f.sidebar.join([{ ...summary("host-id", "host"), desktopBridge: true }], () => id)[0]?.archived, true);
  f.session(id, 400, { title: "휴대폰 전달" }); f.advance();
  const joined = f.sidebar.join([summary("host-id", "host")], () => id);
  assert.equal(joined[0]?.id, "host-id"); assert.equal(joined[0]?.group, "사용자 그룹"); assert.equal(joined[0]?.title, "휴대폰 전달");
});
test("manual ordering and newest WAL sequence survive partial append, deletion and compaction", t => {
  const f = fixture(t);
  f.config.preferences.epitaxyPrefs["dframe-code-sections"][`${account}/${org}`]!.sections[1]!.sortBy = "manual";
  f.write("claude_desktop_config.json", f.config);
  assert.deepEqual(f.sidebar.read().groups[0]?.sessions, [id, other]);
  const reader = new SidebarStorage(f.storage);
  assert.deepEqual(reader.read("epitaxy-unread-v1"), { state: { unreadIds: [`local_${id}`] } });
  const latest = wal({ state: { unreadIds: [] } }, 20n);
  fs.writeFileSync(path.join(f.storage, "000002.log"), latest.subarray(0, -3));
  assert.deepEqual(reader.read("epitaxy-unread-v1"), { state: { unreadIds: [`local_${id}`] } });
  fs.appendFileSync(path.join(f.storage, "000002.log"), latest.subarray(-3));
  assert.deepEqual(reader.read("epitaxy-unread-v1"), { state: { unreadIds: [] } });
  fs.unlinkSync(path.join(f.storage, "000002.log"));
  assert.deepEqual(reader.read("epitaxy-unread-v1"), { state: { unreadIds: [`local_${id}`] } });
});
test("hidden routines do not leak into No group; visible routines keep their own section", t => {
  const f = fixture(t);
  f.session(other, 200, { scheduledTaskId: "routine" });
  const sections: Record<string, unknown>[] = f.config.preferences.epitaxyPrefs["dframe-code-sections"][`${account}/${org}`]!.sections;
  sections.push({ id: "routines", kind: "routines", order: 0, shown: false });
  f.write("claude_desktop_config.json", f.config);
  assert.deepEqual(f.sidebar.join([summary(id), summary(other)], s => s).map(s => s.id), [id]);
  sections[2]!.shown = true; f.write("claude_desktop_config.json", f.config); f.advance();
  assert.equal(f.sidebar.read().groups[0]?.name, "sidebar:routines");
  assert.equal(f.sidebar.join([summary(other)], s => s)[0]?.group, "sidebar:routines");
});

test("scheduled completions stay out of review after reconnect and restart, not ordinary unread chats with the same title", t => {
  const f = fixture(t);
  const sections: Record<string, unknown>[] = f.config.preferences.epitaxyPrefs["dframe-code-sections"][`${account}/${org}`]!.sections;
  sections.unshift({ id: "routines", kind: "routines", order: -1 });
  f.write("claude_desktop_config.json", f.config);
  f.session(id, 100, { title: "Daily report", scheduledTaskId: "job" });
  f.session(other, 200, { title: "Daily report" });
  fs.writeFileSync(path.join(f.storage, "000001.log"), wal({ state: { unreadIds: [`local_${id}`, `local_${other}`] } }));
  const finished = { reason: "finished", at: 100 } as const;
  for (const sidebar of [f.sidebar, new DesktopSidebar({ root: f.root })]) {
    const [run, chat] = sidebar.join([{ ...summary(id), attention: finished }, summary(other)], v => v);
    assert.ok(run && chat);
    for (const flags of [[], ["appStateV1"], ["appStateV1", "activityV1", "liveThinkingV1", "queueSending"]]) {
      const features = clientFeatures(flags);
      const rows = clientSessions([run, chat], features);
      assert.deepEqual(rows.map(sessionGroup), ["done", "review"]);
      assert.deepEqual(rows.map(s => s.id), [id, other]);
      assert.ok(!("scheduledRun" in rows[0]!));
      assert.deepEqual([rows[0]!.unread, rows[0]!.attention], [false, null]);
      const pinned: SessionSummary = { ...run, group: "sidebar:pinned", stateSource: "app", attention: null };
      const projected: SessionSummary = clientSessions([{ ...run, [APP_VIEW]: pinned }], features)[0]!;
      assert.equal(sessionGroup(projected), "done");
      assert.equal(projected.group, flags.length ? "sidebar:pinned" : "sidebar:routines");
      const bucket = (fields: Partial<SessionSummary>): ReturnType<typeof sessionGroup> => sessionGroup(clientSessions([{ ...run, ...fields }], features)[0]!);
      assert.equal(bucket({ attention: { ...finished, marked: true } }), "review");
      assert.equal(bucket({ attention: { reason: "question", at: 100 } }), "input");
      assert.equal(bucket({ state: "waiting", pending: 1 }), "input");
      assert.equal(bucket({ state: "error" }), "failed");
      assert.equal(bucket({ state: "running" }), "working");
      assert.equal(bucket({ background: true }), "working");
      assert.equal(bucket({ state: "stopped", attention: null }), "done");
    }
    assert.deepEqual([run.unread, run.attention], [true, finished], "the host and push paths retain the actual dot");
    assert.equal(sidebar.unreadActivity(id), 100);
  }
});

test("SST internal sequence, Snappy literal blocks and WAL deletion select the latest key", t => {
  const f = fixture(t);
  const key = Buffer.from("_https://claude.ai\0\x01epitaxy-unread-v1");
  const tag = Buffer.alloc(8); tag.writeBigUInt64LE((50n << 8n) | 1n);
  const internal = Buffer.concat([key, tag]);
  const value = Buffer.concat([Buffer.from([1]), Buffer.from(JSON.stringify({ state: { unreadIds: ["local_sst"] } }))]);
  const block = (k: Buffer, v: Buffer) => Buffer.concat([vint(0), vint(k.length), vint(v.length), k, v, Buffer.from([0, 0, 0, 0, 1, 0, 0, 0])]);
  const raw = block(internal, value);
  // A raw Snappy literal with a two-byte length, rather than an uncompressed SST block.
  const literal = Buffer.alloc(3); literal[0] = 61 << 2; literal.writeUInt16LE(raw.length - 1, 1);
  const compressed = Buffer.concat([vint(raw.length), literal, raw]);
  const data = Buffer.concat([compressed, Buffer.from([1, 0, 0, 0, 0])]);
  const index = block(Buffer.from("index"), Buffer.concat([vint(0), vint(compressed.length)]));
  const footer = Buffer.alloc(48), handles = Buffer.concat([vint(0), vint(0), vint(data.length), vint(index.length)]);
  handles.copy(footer); footer.writeBigUInt64LE(0xdb4775248b80fb57n, 40);
  fs.writeFileSync(path.join(f.storage, "000003.ldb"), Buffer.concat([data, index, Buffer.alloc(5), footer]));
  const reader = new SidebarStorage(f.storage);
  assert.deepEqual(reader.read("epitaxy-unread-v1"), { state: { unreadIds: ["local_sst"] } });
  const batch = Buffer.alloc(12); batch.writeBigUInt64LE(60n); batch.writeUInt32LE(1, 8);
  const deletion = Buffer.concat([batch, Buffer.from([0]), field(key)]), header = Buffer.alloc(7);
  header.writeUInt16LE(deletion.length, 4); header[6] = 1;
  fs.writeFileSync(path.join(f.storage, "000004.log"), Buffer.concat([header, deletion]));
  assert.equal(reader.read("epitaxy-unread-v1"), null);
});

test("missing desktop data preserves legacy list; invalid JSON is surfaced, not guessed unread", t => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.root, "claude_desktop_config.json"));
  assert.deepEqual(f.sidebar.join([summary(id)], s => s), [summary(id)]);
  fs.writeFileSync(path.join(f.root, "claude_desktop_config.json"), "broken"); f.advance();
  assert.throws(() => f.sidebar.read(), SyntaxError);
});
test("a CLI id the app session has moved on from is not listed beside it", t => {
  const f = fixture(t), old = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";
  f.session(id, 100, { priorCliSessionIds: [old] }); f.advance();
  const joined = f.sidebar.join([summary(id, "host"), summary(old, "host"), summary("phone", "host")], s => s);
  assert.deepEqual(joined.map(s => s.id), [id, "phone"]);
});
test("desktop CLI id rotation keeps the app title, and blank app metadata falls back to the transcript", t => {
  const f = fixture(t), next = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";
  assert.equal(f.sidebar.join([summary(id)], s => s)[0]?.title, "앱 제목 c");
  f.session(id, 300, { cliSessionId: next }); f.advance();
  const joined = f.sidebar.join([{ ...summary(id), desktopBridge: true }, summary(next)], s => s);
  assert.deepEqual(joined.map(s => [s.id, s.title]), [[next, "앱 제목 c"]]);
  for (const title of ["", "  \t\n"]) {
    f.session(id, 400, { cliSessionId: next, title }); f.advance();
    assert.equal(f.sidebar.join([summary(next)], s => s)[0]?.title, "transcript title");
  }
});

test("a finished turn waits for review on the phone only while the Claude app counts it unread (one standard with the PC)", t => {
  const f = fixture(t);
  const days = -28 * 24 * 60 * 60_000;
  const finished = (sessionId: string, at: number, extra: Partial<Attention> = {}, origin: "host" | "desktop" = "desktop"): SessionSummary =>
    ({ ...summary(sessionId, origin), attention: { reason: "finished", at, ...extra } });
  const group = (s: SessionSummary) => sessionGroup(f.sidebar.join([s], v => v)[0]!);
  // `other` is read in the app (only `id` is in its unread set): read on the PC, so done, however old the host's mark.
  assert.equal(group(finished(other, days)), "done");
  assert.equal(f.sidebar.join([finished(other, days)], v => v)[0]?.attention, null, "the host summary itself drops the mark");
  // Unread in the app: review.
  assert.equal(group(finished(id, days)), "review");
  assert.equal(group(summary(id)), "review", "the app's dot alone is review");
  // Just finished, the app has not written its dot yet: review within the grace, then the app's word.
  const at = f.time();
  assert.equal(group(finished(other, at)), "review");
  while (f.time() - at < APP_UNREAD_GRACE_MS) f.advance();
  assert.equal(group(finished(other, at)), "done");
  // The person's own "mark unread" on the phone stands; so do an approval, a failure and a question.
  assert.equal(group(finished(other, days, { marked: true })), "review");
  assert.equal(f.sidebar.join([{ ...summary(other), attention: { reason: "question", at: days } }], v => v)[0]?.attention?.reason, "question");
  assert.equal(f.sidebar.join([{ ...summary(other), attention: { reason: "permission", at: days } }], v => v)[0]?.attention?.reason, "permission");
  // A session the app does not list (SDK or terminal only) keeps the host's mark.
  assert.equal(group(finished("phone", days, {}, "host")), "review");
  // A summary from a host that sends no attention stays without one.
  assert.equal("attention" in f.sidebar.join([summary(other)], v => v)[0]!, false);
});

test("a /clear names no prior id: an app session's record that no app session holds is not listed", t => {
  const f = fixture(t), cleared = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";
  const joined = f.sidebar.join([{ ...summary(id, "host"), desktopBridge: true }, { ...summary(cleared, "host"), desktopBridge: true }, summary("phone", "host")], s => s);
  assert.deepEqual(joined.map(s => s.id), [id, "phone"], "a phone session has no app row and stays");
});

// ---- list parity with the Claude app's sidebar (S3, 2026-12-18): rows the app records but never shows -------------
const uuid = (n: number) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
function storeLog(key: string, value: unknown, sequence: bigint): Buffer {
  const header = Buffer.alloc(12); header.writeBigUInt64LE(sequence); header.writeUInt32LE(1, 8);
  const batch = Buffer.concat([header, Buffer.from([1]), field(Buffer.from(`_https://claude.ai\0\x01${key}`)), field(Buffer.concat([Buffer.from([1]), Buffer.from(JSON.stringify(value))]))]);
  const record = Buffer.alloc(7); record.writeUInt16LE(batch.length, 4); record[6] = 1;
  return Buffer.concat([record, batch]);
}
function withRoutines(f: ReturnType<typeof fixture>): void {
  const scope = `${account}/${org}`;
  const prefs = f.config.preferences.epitaxyPrefs as Record<string, Record<string, unknown>>;
  prefs["dframe-code-sections"]![scope] = { sections: [{ id: "routines", kind: "routines", order: 0 }, { id: "g", kind: "manual", name: "사용자 그룹", order: 1 }, { id: "sessions", kind: "sessions", order: 2 }] };
  f.write("claude_desktop_config.json", f.config);
}
const listedIds = (f: ReturnType<typeof fixture>, ids: string[]) => f.sidebar.join(ids.map(cli => summary(cli)), v => v).map(s => s.id);

test("a side chat (/btw fork not moved to top level) is in no view of the list, its archive included", t => {
  const f = fixture(t);
  const side = uuid(1), archivedSide = uuid(2), moved = uuid(3);
  const fork = { spawnedFrom: { sessionId: `local_${id}`, sideSession: true, userFork: true, btw: true } };
  f.session(side, 300, fork);
  f.session(archivedSide, 300, { ...fork, isArchived: true });
  f.session(moved, 300, { ...fork, lineageDetached: true });
  f.advance();
  const listed = f.sidebar.join([summary(id), summary(side), summary(archivedSide), summary(moved)], v => v);
  assert.deepEqual(listed.map(s => s.id).sort(), [id, moved].sort(), "a side chat moved to top level is an ordinary session");
  assert.equal(f.sidebar.read().dropped?.side_chat, 2);
  // A session started from another one (start_session, not a /btw fork) is a row of its own, as on the PC.
  f.session(side, 300, { spawnedFrom: { sessionId: `local_${id}`, sideSession: true } });
  f.advance();
  assert.ok(listedIds(f, [side]).includes(side));
});

test("the Routines section lists one row per scheduled task: its newest live run, under the task's name", t => {
  const f = fixture(t);
  withRoutines(f);
  const [older, newer, archivedNewest, gone, other1] = [uuid(11), uuid(12), uuid(13), uuid(14), uuid(15)];
  f.session(older, 500, { scheduledTaskId: "task-a", createdAt: 10 });
  f.session(newer, 400, { scheduledTaskId: "task-a", createdAt: 20 });
  f.session(archivedNewest, 600, { scheduledTaskId: "task-a", createdAt: 30, isArchived: true });
  f.session(gone, 700, { scheduledTaskId: "task-deleted", createdAt: 40 });
  f.session(other1, 100, { scheduledTaskId: "task-b", createdAt: 5 });
  f.write(`claude-code-sessions/${account}/${org}/scheduled-tasks.json`, { scheduledTasks: [{ id: "task-a", displayName: "매일 점검" }, { id: "task-b", displayName: "" }] });
  f.advance();
  const listed = f.sidebar.join([older, newer, archivedNewest, gone, other1].map(cli => summary(cli)), v => v);
  assert.deepEqual(listed.map(s => s.id), [newer, other1], "the newest live run of each task that still exists; none archived, none of a deleted task");
  assert.deepEqual(listed.map(s => [s.group, s.title]), [["sidebar:routines", "매일 점검"], ["sidebar:routines", `앱 제목 ${other1[0]}`]], "the task's name, else the run's title");
  assert.equal(listed.some(s => s.archived), false, "older and archived runs do not reach the phone's archive either");
  assert.deepEqual(f.sidebar.read().dropped, { routine_run: 2, routine_deleted: 1 });
  assert.deepEqual(f.sidebar.read().groups.find(g => g.name === "sidebar:routines")?.sessions, [newer, other1]);
});

test("without a readable scheduled-tasks.json no task counts as deleted", t => {
  const f = fixture(t);
  withRoutines(f);
  f.session(uuid(21), 100, { scheduledTaskId: "task-x", createdAt: 1 });
  f.advance();
  assert.deepEqual(listedIds(f, [uuid(21)]), [uuid(21)]);
});

test("a session the app tombstoned as deleted is not listed even while its record lingers", t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.dir, `deleted_${other}`), "1");
  f.advance();
  assert.deepEqual(listedIds(f, [id, other]), [id]);
  assert.equal(f.sidebar.read().dropped?.deleted, 1);
});

test("the sidebar's last-activity filter hides old rows of the sessions section, not pinned or grouped ones", t => {
  const f = fixture(t);
  const [old, recent, pinnedOld] = [uuid(31), uuid(32), uuid(33)];
  f.session(old, 1, {}); f.session(recent, 10 * 86_400_000, {}); f.session(pinnedOld, 1, {});
  const scope = `${account}/${org}`;
  const prefs = f.config.preferences.epitaxyPrefs as Record<string, unknown>;
  prefs["starred-local-code-sessions"] = [`local_${pinnedOld}`];
  (prefs["dframe-code-sections"] as Record<string, unknown>)[scope] = { sections: [{ id: "pinned", kind: "pinned", order: 0 }, { id: "g", kind: "manual", name: "사용자 그룹", order: 1 }, { id: "sessions", kind: "sessions", order: 2 }] };
  f.write("claude_desktop_config.json", f.config);
  fs.writeFileSync(path.join(f.storage, "000002.log"), storeLog("dframe-store", { state: { codeActivityDays: 7 } }, 2n));
  // now: 10 days in. The grouped rows (id, other) are old too but sit in a manual section.
  const sidebar = new DesktopSidebar({ root: f.root, now: () => 10 * 86_400_000 });
  const listed = sidebar.join([id, other, old, recent, pinnedOld].map(cli => summary(cli)), v => v).map(s => s.id);
  assert.deepEqual(listed.sort(), [id, other, recent, pinnedOld].sort());
  assert.equal(sidebar.read().dropped?.inactive, 1);
  // 0 (the app's default) filters nothing.
  fs.writeFileSync(path.join(f.storage, "000003.log"), storeLog("dframe-store", { state: { codeActivityDays: 0 } }, 3n));
  const all = new DesktopSidebar({ root: f.root, now: () => 10 * 86_400_000 });
  assert.equal(all.join([old].map(cli => summary(cli)), v => v).length, 1);
});

test("a session the host runs itself and no app row names is listed only while in use", t => {
  const f = fixture(t);
  const day = 24 * 60 * 60 * 1000;
  const sidebar = new DesktopSidebar({ root: f.root, now: () => 30 * day });
  const host = (sid: string, at: number, extra: Partial<SessionSummary> = {}): SessionSummary => ({ ...summary(sid, "host"), createdAt: at, updatedAt: at, ...extra });
  const listed = sidebar.join([
    host("old-idle", day), host("recent", 30 * day - 60_000), host("old-running", day, { state: "running" }),
    host("old-asking", day, { pending: 1 }), summary(id),
  ], v => v).map(s => s.id);
  assert.deepEqual(listed, ["recent", "old-running", "old-asking", id], "a phone session idle for a day is gone, as it is from the PC");
});

test("a record the Claude app is starting is listed before its row only until the app names it, or for ten minutes", () => {
  assert.equal(awaitsAppRow({ starting: true, named: false, createdAt: 0 }, 52 * 86_400_000), true, "not named yet: the app may still be starting it");
  assert.equal(awaitsAppRow({ starting: true, named: true, createdAt: 0 }, APP_ROW_WAIT_MS - 1), true);
  assert.equal(awaitsAppRow({ starting: true, named: true, createdAt: 0 }, APP_ROW_WAIT_MS), false, "named and no row since: the app session is gone");
  assert.equal(awaitsAppRow({ starting: false, named: false, createdAt: 0 }, 0), false);
});

test("a row the list filters would hide still shows while it works or holds an approval or a question", t => {
  const f = fixture(t);
  withRoutines(f);
  const [olderRun, newerRun, idleOlder, oldWorking, oldIdle, sideWaiting, tombWaiting] = [uuid(41), uuid(42), uuid(43), uuid(44), uuid(45), uuid(46), uuid(47)];
  f.session(olderRun, 500, { scheduledTaskId: "task-a", createdAt: 10 });
  f.session(newerRun, 400, { scheduledTaskId: "task-a", createdAt: 20 });
  f.session(idleOlder, 300, { scheduledTaskId: "task-a", createdAt: 5 });
  f.session(oldWorking, 1, {}); f.session(oldIdle, 1, {});
  f.session(sideWaiting, 1, { spawnedFrom: { sessionId: `local_${id}`, sideSession: true, userFork: true, btw: true } });
  f.session(tombWaiting, 1, {});
  fs.writeFileSync(path.join(f.dir, `deleted_${tombWaiting}`), "1");
  f.write(`claude-code-sessions/${account}/${org}/scheduled-tasks.json`, { scheduledTasks: [{ id: "task-a", displayName: "매일 점검" }] });
  fs.writeFileSync(path.join(f.storage, "000002.log"), storeLog("dframe-store", { state: { codeActivityDays: 7 } }, 2n));
  const sidebar = new DesktopSidebar({ root: f.root, now: () => 10 * 86_400_000 });
  const waiting = (cli: string): SessionSummary => ({ ...summary(cli), state: "waiting", pending: 1 });
  const asking = (cli: string): SessionSummary => ({ ...summary(cli), attention: { reason: "question", at: 1 } });
  const running = (cli: string): SessionSummary => ({ ...summary(cli), state: "running" });
  const listed = sidebar.join([waiting(olderRun), summary(newerRun), asking(idleOlder), running(oldWorking), summary(oldIdle), waiting(sideWaiting), waiting(tombWaiting)], v => v);
  assert.deepEqual(listed.map(s => s.id).sort(), [olderRun, newerRun, idleOlder, oldWorking].sort(),
    "the older run with an approval, the one with a question and the old working row stay; the idle old row, the side chat and the tombstone do not");
  const group = (cli: string) => listed.find(s => s.id === cli)?.group;
  assert.equal(group(olderRun), "sidebar:routines", "a run is filed in the Routines section");
  assert.equal(group(idleOlder), "sidebar:routines");
  assert.equal(group(oldWorking), UNGROUPED, "a row the age filter hid is filed in the plain sessions section");
});
