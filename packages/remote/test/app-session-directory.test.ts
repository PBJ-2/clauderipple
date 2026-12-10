// The Claude app's directory as the mods report it (src/app-session-directory.ts, phase 3, shadow only): the reporter
// lease, the per-lease sequence, one record per app session through /clears. The mod's side runs against this same
// class in test/mod/desktop-state.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { APPSTATE_BEAT_MS, AppSessionDirectory, MISSED_BEATS } from "../src/app-session-directory.ts";
import { clientFeatures, clientSessions } from "../src/client-compat.ts";
import { validAppStatePush } from "../src/desktop-observation.ts";
import type { AppDirectoryRow, AppStateHello, AppStateReport, SessionSummary } from "../src/protocol.ts";

const clock = (start = 1_765_000_000_000) => ({ now: start });
function directory(at = clock(), extra: Partial<ConstructorParameters<typeof AppSessionDirectory>[0]> = {}) {
  let n = 0;
  const lines: string[] = [];
  const dir = new AppSessionDirectory({ now: () => at.now, token: () => `tok${++n}`, log: line => lines.push(line), ...extra });
  return { dir, at, lines };
}
const hello = (producer: string, app: string, cli: string, generation = 0, lease?: string): AppStateHello =>
  ({ v: 1, kind: "hello", producer, app, cli, generation, ...(lease ? { lease } : {}) });
const row = (id: string, extra: Partial<AppDirectoryRow> = {}): AppDirectoryRow => ({ id, title: id.toUpperCase(), archived: false, pinned: false, state: "idle", ...extra });
function report(dir: AppSessionDirectory, lease: string, seq: number, rows: AppDirectoryRow[], extra: Partial<AppStateReport> = {}): AppStateReport {
  return { v: 1, kind: "report", producer: "p-a", epoch: dir.epoch, lease, seq, mode: "full", observedAt: 1, capped: false, limit: 200, complete: { rows: true, sections: true }, rows, ...extra };
}
const answer = (result: { status: number; body: unknown }) => result.body as { ok?: boolean; reporter?: boolean; lease?: string; needFull?: boolean; error?: string; duplicate?: boolean };

test("the first app session's mod to ask holds the lease; others get none while it renews", () => {
  const { dir, at, lines } = directory();
  const a = answer(dir.hello(hello("p-a", "local_a", "cli-a")));
  assert.deepEqual([a.reporter, a.lease, a.needFull], [true, "tok2", true]);
  const b = answer(dir.hello(hello("p-b", "local_b", "cli-b")));
  assert.deepEqual([b.reporter, b.lease], [false, undefined]);
  // Renewed on every hello of the holder, well past the expiry it would have reached without them.
  for (let i = 0; i < 10; i++) {
    at.now += APPSTATE_BEAT_MS;
    assert.equal(answer(dir.hello(hello("p-a", "local_a", "cli-a", 0, "tok2"))).lease, "tok2");
    assert.equal(answer(dir.hello(hello("p-b", "local_b", "cli-b"))).reporter, false);
  }
  assert.deepEqual(lines, ["[app state] reporter lease for desktop granted to mod p-a"]);
  // A probe (no conversation named) never takes the lease.
  const probe = answer(dir.hello({ v: 1, kind: "hello", producer: "p-c" }));
  assert.deepEqual([probe.ok, probe.reporter, probe.lease], [true, false, undefined]);
});

test("a lease not renewed for three beats expires; the next mod takes it and the old holder's reports are refused", () => {
  const { dir, at } = directory();
  const lease = answer(dir.hello(hello("p-a", "local_a", "cli-a"))).lease!;
  assert.equal(dir.report(report(dir, lease, 1, [row("local_x")])).status, 200);
  at.now += APPSTATE_BEAT_MS * MISSED_BEATS;
  assert.equal(answer(dir.hello(hello("p-b", "local_b", "cli-b"))).reporter, false, "three beats exactly: still held");
  at.now += 1;
  const taken = answer(dir.hello(hello("p-b", "local_b", "cli-b")));
  assert.deepEqual([taken.reporter, taken.lease, taken.needFull], [true, "tok3", true]);
  const late = dir.report(report(dir, lease, 2, [row("local_x", { title: "late" })], { mode: "delta" }));
  assert.deepEqual([late.status, answer(late).error], [409, "superseded"]);
  assert.equal(dir.record("local_x")!.row!.title, "LOCAL_X", "a superseded lease writes nothing");
  // The old holder comes back: it is no reporter now, whatever lease it names.
  assert.equal(answer(dir.hello(hello("p-a", "local_a", "cli-a", 0, lease))).reporter, false);
  // A report under the right lease id from another producer, or under another epoch, is refused too.
  assert.equal(dir.report({ ...report(dir, "tok3", 1, []), producer: "p-a" }).status, 409);
  assert.deepEqual(answer(dir.report({ ...report(dir, "tok3", 1, []), producer: "p-b", epoch: "old-host" })).error, "epoch");
  assert.equal(dir.report({ ...report(dir, "tok3", 1, [row("local_x", { title: "new" })]), producer: "p-b" }).status, 200);
  assert.deepEqual(dir.counts, { superseded: 2, gap: 0, duplicate: 0, epoch: 1, duplicateCli: 0, staleHello: 0 });
});

test("reports are sequenced per lease: a repeat and an older one are ignored, a delta after a gap waits for a full", () => {
  const { dir } = directory();
  const lease = answer(dir.hello(hello("p-a", "local_a", "cli-a"))).lease!;
  const delta = (seq: number, rows: AppDirectoryRow[]) => report(dir, lease, seq, rows, { mode: "delta" });
  assert.deepEqual(answer(dir.report(delta(1, [row("local_x")]))).error, "gap", "no delta before a baseline");
  assert.equal(dir.report(report(dir, lease, 2, [row("local_x"), row("local_y")])).status, 200);
  assert.equal(dir.report(delta(3, [row("local_x", { title: "three" })])).status, 200);
  const repeat = dir.report(delta(3, [row("local_x", { title: "again" })]));
  assert.deepEqual([repeat.status, answer(repeat).duplicate], [200, true]);
  assert.equal(answer(dir.report(delta(2, [row("local_x", { title: "older" })]))).duplicate, true, "an older one arriving late is ignored");
  assert.equal(dir.record("local_x")!.row!.title, "three");
  const gap = dir.report(delta(5, [row("local_x", { title: "five" })]));
  assert.deepEqual([gap.status, answer(gap).error, answer(gap).needFull], [409, "gap", true]);
  assert.equal(dir.record("local_x")!.row!.title, "three", "nothing of a refused delta is applied");
  assert.equal(dir.report(report(dir, lease, 6, [row("local_x", { title: "six" })])).status, 200, "a full after the gap is the new baseline");
  assert.equal(dir.report(delta(7, [])).status, 200);
  assert.deepEqual([dir.counts.gap, dir.counts.duplicate], [2, 2]);
});

test("a delta's missing rows are unchanged, a full's missing rows unknown, and nothing is ever deleted by a list", () => {
  const { dir } = directory();
  const lease = answer(dir.hello(hello("p-a", "local_a", "cli-a"))).lease!;
  dir.report(report(dir, lease, 1, [row("local_x", { group: { id: "g", name: "G" } }), row("local_y")], { capped: true, complete: { rows: false, sections: true } }));
  dir.report(report(dir, lease, 2, [row("local_y", { title: "renamed" })], { mode: "delta" }));
  assert.deepEqual(dir.record("local_x")!.row!.group, { id: "g", name: "G" }, "a delta that leaves a row out leaves it unchanged");
  assert.ok(dir.fresh(dir.record("local_x")!), "and confirms it: it was in the baseline the delta follows");
  // A new full without local_x: kept (the list is capped, with no cursor), just no longer confirmed fresh.
  dir.report(report(dir, lease, 3, [row("local_y")], { capped: true, complete: { rows: false, sections: true } }));
  assert.ok(dir.record("local_x"));
  assert.equal(dir.fresh(dir.record("local_x")!), false);
  assert.equal(dir.fresh(dir.record("local_y")!), true);
  // A row reported whole without its group: the group is unknown now, not the old value.
  dir.report(report(dir, lease, 4, [row("local_x")], { mode: "delta" }));
  assert.equal("group" in dir.record("local_x")!.row!, false);
  assert.equal(dir.records().length, 3);
});

test("one record per app session through two /clears; a late hello does not move it back; another session's CLI id is not taken", () => {
  const { dir, at } = directory();
  dir.hello(hello("p-a", "local_a", "cli-1", 0));
  dir.hello(hello("p-a", "local_a", "cli-2", 1));
  dir.hello(hello("p-a", "local_a", "cli-2", 1));
  dir.hello(hello("p-a", "local_a", "cli-3", 2));
  dir.hello(hello("p-a", "local_a", "cli-2", 1));
  const record = dir.record("local_a")!;
  assert.deepEqual([record.binding!.cli, record.bindingGeneration, record.cliAliases], ["cli-3", 3, ["cli-1", "cli-2"]]);
  assert.equal(dir.counts.staleHello, 1);
  // A restarted CLI (a new producer) for the same app session moves it on too, generation 0 or not.
  at.now += 1000;
  dir.hello(hello("p-a2", "local_a", "cli-4", 0));
  assert.deepEqual([dir.record("local_a")!.binding!.cli, dir.record("local_a")!.bindingGeneration], ["cli-4", 4]);
  dir.hello(hello("p-b", "local_b", "cli-4", 0));
  assert.equal(dir.record("local_b"), undefined, "a CLI id another app session names now is not taken");
  assert.equal(dir.counts.duplicateCli, 1);
  assert.equal(dir.records().length, 1);
});

test("freshness needs the lease and a recent report: a silent reporter's rows go stale", () => {
  const { dir, at } = directory();
  const lease = answer(dir.hello(hello("p-a", "local_a", "cli-a"))).lease!;
  dir.report(report(dir, lease, 1, [row("local_x")]));
  assert.ok(dir.fresh(dir.record("local_x")!));
  at.now += APPSTATE_BEAT_MS * MISSED_BEATS + 1;
  assert.equal(dir.fresh(dir.record("local_x")!), false, "the lease lapsed");
  const status = dir.status() as { scopes: { desktop: { fresh: number; records: number; reporter: { held: boolean } } } };
  assert.deepEqual([status.scopes.desktop.fresh, status.scopes.desktop.records, status.scopes.desktop.reporter.held], [0, 2, false]);
  // A new holder: the old holder's rows are not current under it until its own first full.
  const next = answer(dir.hello(hello("p-b", "local_b", "cli-b"))).lease!;
  assert.equal(dir.fresh(dir.record("local_x")!), false);
  dir.report({ ...report(dir, next, 1, [row("local_x")]), producer: "p-b" });
  assert.equal(dir.fresh(dir.record("local_x")!), true);
});

// ---- the last-known cache, the alias import, the shadow comparison (package 2) ------------------------------------

function tempFile(t: import("node:test").TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-directory-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return path.join(dir, "app-directory.json");
}

test("a restarted host reads its last-known cache as stale, never fresh, until a new baseline arrives", t => {
  const file = tempFile(t);
  const at = clock();
  const first = directory(at, { file });
  const lease = answer(first.dir.hello(hello("p-a", "local_a", "cli-1"))).lease!;
  first.dir.hello(hello("p-a", "local_a", "cli-2", 1, lease));
  first.dir.report({ ...report(first.dir, lease, 1, [row("local_a", { title: "private title", pinned: true }), row("local_b")]), sections: [{ id: "g", kind: "manual", name: "G", order: 0 }] });
  first.dir.flush();
  const saved = fs.readFileSync(file, "utf8");
  assert.ok(!saved.includes("p-a") && !saved.includes(lease), "no producer or lease in the cache");
  // Windows has no POSIX mode bits to check.
  if (process.platform !== "win32") assert.equal((fs.statSync(file).mode & 0o777).toString(8), "600");
  at.now += 60_000;
  const second = directory(at, { file });
  const restored = second.dir.record("local_a")!;
  assert.deepEqual([restored.restored, restored.row!.title, restored.row!.pinned, restored.cliAliases, restored.bindingGeneration], [true, "private title", true, ["cli-1"], 2]);
  assert.equal(second.dir.fresh(restored), false, "the cache is never a current observation");
  assert.equal(second.dir.records().filter(record => second.dir.fresh(record)).length, 0);
  assert.deepEqual(second.dir.sections(), [{ id: "g", kind: "manual", name: "G", order: 0 }]);
  const status = second.dir.status() as { scopes: { desktop: { restored: number; fresh: number; reporter: unknown } } };
  assert.deepEqual([status.scopes.desktop.restored, status.scopes.desktop.fresh, status.scopes.desktop.reporter], [2, 0, null]);
  // The same CLI naming itself again after the restart moves nothing; a report under the new lease makes the rows fresh.
  const again = answer(second.dir.hello(hello("p-a2", "local_a", "cli-2", 1))).lease!;
  assert.equal(second.dir.record("local_a")!.bindingGeneration, 2);
  assert.equal(second.dir.fresh(second.dir.record("local_a")!), false, "a hello is no directory observation");
  second.dir.report({ ...report(second.dir, again, 1, [row("local_a")]), producer: "p-a2" });
  assert.equal(second.dir.fresh(second.dir.record("local_a")!), true);
  assert.equal(second.dir.fresh(second.dir.record("local_b")!), false, "a row the new baseline did not carry stays not current");
  assert.equal(second.dir.records().length, 2, "and is kept");
});

test("an unreadable cache is no cache, said once", t => {
  const file = tempFile(t);
  fs.writeFileSync(file, "{ not json");
  const { dir, lines } = directory(clock(), { file });
  assert.deepEqual([dir.records().length, lines], [0, ["[app state] last-known cache unreadable; starting without it"]]);
  fs.writeFileSync(file, JSON.stringify({ schema: 99, scopes: { desktop: { records: [{ app: "local_a" }] } } }));
  assert.equal(directory(clock(), { file }).dir.records().length, 0, "a cache of another schema is not read");
  // Read back through the wire's allowlist: a row or a section with anything else in it does not come back.
  fs.writeFileSync(file, JSON.stringify({ schema: 1, scopes: { desktop: { records: [{ app: "local_a", row: { ...row("local_a"), pid: 4242 } }, { app: "local_b", row: row("local_b") }],
    sections: [{ id: "g", kind: "manual", name: "G", order: 0, members: ["x"] }] } } }));
  const read = directory(clock(), { file }).dir;
  assert.deepEqual([read.record("local_a")!.row, read.record("local_b")!.row!.id, read.sections()], [undefined, "local_b", null]);
});

test("the host's own aliases are imported once, merged, with disputed ids kept for both; the flag survives a restart", t => {
  const file = tempFile(t);
  const { dir, lines } = directory(clock(), { file });
  dir.hello(hello("p-a", "local_a", "cli-now"));
  const entries = [{ app: "local_a", cli: ["cli-old", "cli-now"], host: ["rec-1"] }, { app: "local_b", cli: ["cli-b"], host: ["rec-1", "rec-2"] }];
  assert.equal(dir.importAliases(entries), 2);
  assert.deepEqual([dir.record("local_a")!.cliAliases, dir.record("local_a")!.hostAliases], [["cli-old"], ["rec-1"]], "the current CLI id is the binding, not an alias");
  assert.deepEqual(dir.record("local_b")!.hostAliases, ["rec-1", "rec-2"], "an id two app sessions claim stays with both");
  assert.deepEqual((dir.status() as { aliases: unknown }).aliases, { imported: true, disputed: 1 });
  assert.match(lines.at(-1)!, /imported the host's aliases for 2 app sessions \(1 ids claimed by two, both kept\)/);
  assert.equal(dir.importAliases([{ app: "local_c", cli: ["x"], host: [] }]), 0, "once");
  assert.equal(dir.record("local_c"), undefined);
  const restarted = directory(clock(), { file }).dir;
  assert.equal(restarted.importAliases(entries), 0, "the flag is kept with the cache");
  assert.deepEqual(restarted.record("local_b")!.hostAliases, ["rec-1", "rec-2"]);
  // A crash before the write leaves no flag: the import runs again, to the same result.
  const crashed = directory(clock()).dir;
  crashed.importAliases(entries);
  crashed.importAliases(entries);
  assert.deepEqual(crashed.record("local_a")!.cliAliases, ["cli-old", "cli-now"]);
});

/** A list row as Sessions.list() projects a Claude app session. */
const listed = (id: string, app: string | undefined, extra: Partial<SessionSummary> = {}): SessionSummary => ({
  id, title: app ? app.toUpperCase() : id, cwd: "/w", model: "m", effort: null, state: "idle", pending: 0, createdAt: 1, updatedAt: 2, lastSeq: 0, epoch: "e",
  ...(app ? { appSessionId: app, origin: "desktop" as const } : {}), unread: false, group: "sidebar:ungrouped", order: 0, attention: null, ...extra,
});

test("the shadow counts mismatches by category and how long they stand, over current rows only, and logs counts alone", () => {
  const { dir, at, lines } = directory();
  const lease = answer(dir.hello(hello("p-a", "local_a", "cli-a"))).lease!;
  dir.report({ ...report(dir, lease, 1, [
    row("local_a", { title: "Same", state: "unread" }), row("local_b", { title: "PC title", state: "working", pinned: true }), row("local_c", { state: "needs_input" }),
    row("local_d", { state: "failed", archived: true }), row("local_e", { state: "unknown" }), row("local_hidden", { group: { id: "g-hidden", name: "H" } }),
    row("local_missing"),
  ]), sections: [{ id: "g-hidden", kind: "manual", name: "H", order: 0, shown: false }] });
  const rows = [
    listed("s-a", "local_a", { title: "Same", unread: true }),
    listed("s-b", "local_b", { title: "Phone title", state: "idle", group: "sidebar:pinned" }),
    listed("s-c", "local_c", { attention: { reason: "permission", at: 1 } }),
    listed("s-d", "local_d", { state: "error", archived: true }),
    listed("s-e", "local_e"),
    listed("s-x", "local_unreported"),
    listed("s-dup", "local_a", { title: "Same", unread: true }),
    listed("terminal", undefined),
  ];
  dir.observeList(rows);
  type Status = { shadow: { compared: number; notCurrent: number; rows: number; mismatches: Record<string, Record<string, number>> } };
  let shadow = (dir.status() as Status).shadow;
  assert.deepEqual([shadow.rows, shadow.compared, shadow.notCurrent], [8, 5, 0]);
  assert.deepEqual(shadow.mismatches, { title: { "<10s": 1 }, state: { "<10s": 1 }, missingInDirectory: { "<10s": 1 }, missingInList: { "<10s": 1 }, duplicateInList: { "<10s": 1 } },
    "B's title and mark differ; a listed app session the app's whole list left out; the hidden section's row is left out on purpose; an unknown mark is not compared");
  // The holder renews its lease every beat, as its mod does.
  const pass = (ms: number) => { for (let left = ms; left > 0; left -= APPSTATE_BEAT_MS) { at.now += Math.min(left, APPSTATE_BEAT_MS); dir.hello(hello("p-a", "local_a", "cli-a", 0, lease)); } };
  // Throttled: a list a moment later is not compared again; later, the ages move on.
  at.now += 1_000;
  dir.observeList(rows);
  pass(30_000);
  dir.report(report(dir, lease, 2, [], { mode: "delta" }));
  dir.observeList(rows.filter(r => r.id !== "s-dup"));
  shadow = (dir.status() as Status).shadow;
  assert.deepEqual(shadow.mismatches, { title: { "<1m": 1 }, state: { "<1m": 1 }, missingInDirectory: { "<1m": 1 }, missingInList: { "<1m": 1 } });
  // B agrees again: its mismatches are dropped, not aged.
  dir.report(report(dir, lease, 3, [row("local_b", { title: "Phone title", state: "idle", pinned: true })], { mode: "delta" }));
  pass(10_000);
  dir.observeList(rows.filter(r => r.id !== "s-dup"));
  assert.deepEqual((dir.status() as Status).shadow.mismatches, { missingInDirectory: { "<1m": 1 }, missingInList: { "<1m": 1 } });
  // A capped list says nothing about what it left out: the unreported row is merely not current. Rows of the old baseline
  // it did not carry are no longer compared; the one it carried and the host's list lacks is.
  dir.report(report(dir, lease, 4, [row("local_a", { title: "Same", state: "unread" })], { capped: true, complete: { rows: false, sections: true } }));
  pass(10_000);
  dir.observeList([listed("s-x", "local_unreported")]);
  assert.deepEqual([(dir.status() as Status).shadow.notCurrent, (dir.status() as Status).shadow.mismatches], [1, { missingInList: { "<10s": 1 } }]);
  // Counts only, anywhere they are told.
  const told = JSON.stringify(dir.status()) + lines.join("\n");
  for (const leaked of ["PC title", "Phone title", "local_", "cli-a", lease]) assert.ok(!told.includes(leaked), leaked);
  assert.match(lines.find(line => line.startsWith("[app state] shadow:"))!, /^\[app state\] shadow: 5 compared, 0 not current; title <10s:1; state <10s:1; missingInDirectory <10s:1; missingInList <10s:1; duplicateInList <10s:1$/);
});

test("rows of a reporter gone quiet are not compared: stale data is no mismatch", () => {
  const { dir, at } = directory();
  const lease = answer(dir.hello(hello("p-a", "local_a", "cli-a"))).lease!;
  dir.report(report(dir, lease, 1, [row("local_a", { title: "old" })]));
  at.now += APPSTATE_BEAT_MS * MISSED_BEATS + 1;
  dir.observeList([listed("s-a", "local_a", { title: "new" })]);
  const shadow = (dir.status() as { shadow: { compared: number; notCurrent: number; mismatches: object } }).shadow;
  assert.deepEqual([shadow.compared, shadow.notCurrent, shadow.mismatches], [0, 1, {}]);
});

test("exactly one record for an app session through two clears, a leader change and a restart", t => {
  const file = tempFile(t);
  const at = clock();
  let { dir } = directory(at, { file });
  const a1 = answer(dir.hello(hello("p-a", "local_a", "cli-1"))).lease!;
  dir.report(report(dir, a1, 1, [row("local_a"), row("local_b")]));
  dir.hello(hello("p-a", "local_a", "cli-2", 1, a1));
  dir.hello(hello("p-a", "local_a", "cli-3", 2, a1));
  at.now += APPSTATE_BEAT_MS * MISSED_BEATS + 1;
  const b1 = answer(dir.hello(hello("p-b", "local_b", "cli-b"))).lease!;
  dir.report({ ...report(dir, b1, 1, [row("local_a", { title: "after the leader moved" }), row("local_b")]), producer: "p-b" });
  dir.flush();
  dir = directory(at, { file }).dir;
  dir.hello(hello("p-a", "local_a", "cli-4", 3));
  assert.deepEqual(dir.records().map(record => record.app).sort(), ["local_a", "local_b"]);
  assert.deepEqual([dir.record("local_a")!.cliAliases, dir.record("local_a")!.binding!.cli, dir.record("local_a")!.row!.title], [["cli-1", "cli-2", "cli-3"], "cli-4", "after the leader moved"]);
});

test("a mod that says it cannot read the list takes no lease and lets go of the one it holds; another mod takes it at once", () => {
  const { dir, lines } = directory();
  const lease = answer(dir.hello(hello("p-a", "local_a", "cli-a"))).lease!;
  dir.report(report(dir, lease, 1, [row("local_x")]));
  const resigned = answer(dir.hello({ ...hello("p-a", "local_a", "cli-a", 0, lease), eligible: false }));
  assert.deepEqual([resigned.ok, resigned.reporter, resigned.lease], [true, false, undefined]);
  assert.equal(dir.record("local_a")!.binding!.cli, "cli-a", "its conversation is still bound");
  assert.equal(dir.report(report(dir, lease, 2, [], { mode: "delta" })).status, 409, "its lease is gone");
  const taken = answer(dir.hello(hello("p-b", "local_b", "cli-b")));
  assert.deepEqual([taken.reporter, taken.needFull], [true, true], "no wait for the old lease to run out");
  assert.equal(answer(dir.hello({ ...hello("p-c", "local_c", "cli-c"), eligible: false })).reporter, false);
  assert.match(lines.join("\n"), /given up by mod p-a/);
});

test("a restarted host counts no restored binding as current until a mod names it again", t => {
  const file = tempFile(t);
  const at = clock();
  const first = directory(at, { file }).dir;
  first.hello(hello("p-a", "local_a", "cli-1"));
  first.flush();
  // The host comes back within the three beats a binding counts as current.
  at.now += 2_000;
  const second = directory(at, { file }).dir;
  type Status = { scopes: { desktop: { bound: number } } };
  assert.equal((second.status() as Status).scopes.desktop.bound, 0, "a restored binding is not current");
  // Another app session's mod naming that CLI id is not refused as a duplicate on the strength of the cache.
  second.hello(hello("p-b", "local_b", "cli-1"));
  assert.deepEqual([second.counts.duplicateCli, second.record("local_b")!.binding!.cli], [0, "cli-1"]);
  second.hello(hello("p-a2", "local_a", "cli-2", 1));
  assert.equal((second.status() as Status).scopes.desktop.bound, 2);
});

test("a hello with no current CLI leaves the app session bound to none; the next CLI id moves it on once", () => {
  const { dir } = directory();
  dir.hello(hello("p-a", "local_a", "cli-1"));
  dir.hello({ v: 1, kind: "hello", producer: "p-a", app: "local_a", noCli: true, generation: 0 });
  let record = dir.record("local_a")!;
  assert.deepEqual([record.binding!.cli, record.cliAliases, record.bindingGeneration], ["", ["cli-1"], 1]);
  type Status = { scopes: { desktop: { bound: number; noCli: number } } };
  assert.deepEqual([(dir.status() as Status).scopes.desktop.bound, (dir.status() as Status).scopes.desktop.noCli], [0, 1]);
  // Another app session may name the id this one left.
  dir.hello(hello("p-b", "local_b", "cli-1"));
  assert.equal(dir.counts.duplicateCli, 0);
  dir.hello(hello("p-a", "local_a", "cli-2", 1));
  record = dir.record("local_a")!;
  assert.deepEqual([record.binding!.cli, record.cliAliases, record.bindingGeneration], ["cli-2", ["cli-1"], 2]);
  // The same conversation named again after a noCli moment is the binding again, not an alias of itself.
  dir.hello({ v: 1, kind: "hello", producer: "p-a", app: "local_a", noCli: true, generation: 1 });
  dir.hello(hello("p-a", "local_a", "cli-2", 1));
  record = dir.record("local_a")!;
  assert.deepEqual([record.binding!.cli, record.cliAliases, record.bindingGeneration], ["cli-2", ["cli-1"], 2]);
});

test("the wire takes noCli, eligible and absent only in their own shapes", () => {
  const base = { v: 1, kind: "hello", producer: "p-a", app: "local_a", generation: 0 };
  assert.ok(validAppStatePush({ ...base, noCli: true }));
  assert.ok(validAppStatePush({ ...base, cli: "c", eligible: false }));
  for (const bad of [{ ...base, noCli: true, cli: "c" }, { ...base }, { ...base, noCli: false }, { ...base, cli: "c", eligible: true }, { v: 1, kind: "hello", producer: "p-a", eligible: false }]) assert.equal(validAppStatePush(bad), false, JSON.stringify(bad));
  const dir = new AppSessionDirectory({ token: () => "tok" });
  const delta = { ...report(dir, "tok", 2, [row("local_x")], { mode: "delta" }) };
  assert.ok(validAppStatePush({ ...delta, absent: ["local_y"] }));
  assert.equal(validAppStatePush({ ...delta, absent: ["local_x"] }), false, "an id both carried and absent");
  assert.equal(validAppStatePush({ ...delta, absent: ["local_y", "local_y"] }), false);
  assert.equal(validAppStatePush({ ...delta, absent: ["../x"] }), false);
  assert.equal(validAppStatePush({ ...delta, mode: "full", absent: ["local_y"] }), false, "a full says it by leaving the row out");
});

test("completeness is the latest report's own: a capped delta, or a new holder before its first full, counts nothing missing", () => {
  const { dir, at } = directory();
  const lease = answer(dir.hello(hello("p-a", "local_a", "cli-a"))).lease!;
  dir.report(report(dir, lease, 1, [row("local_a")]));
  const hostList = [listed("s-a", "local_a"), listed("s-x", "local_unreported")];
  dir.observeList(hostList);
  type Status = { shadow: { notCurrent: number; mismatches: Record<string, unknown> } };
  assert.deepEqual(Object.keys((dir.status() as Status).shadow.mismatches), ["missingInDirectory"], "a whole list that leaves it out: missing");
  // A delta of a list that came back capped: nothing is known missing any more.
  dir.report(report(dir, lease, 2, [], { mode: "delta", capped: true, complete: { rows: false, sections: true } }));
  at.now += 5_000;
  dir.hello(hello("p-a", "local_a", "cli-a", 0, lease));
  dir.observeList(hostList);
  assert.deepEqual([(dir.status() as Status).shadow.mismatches, (dir.status() as Status).shadow.notCurrent], [{}, 1]);
  // A whole delta again; then the holder goes quiet and a new one takes the lease: until its own full, nothing is missing.
  dir.report(report(dir, lease, 3, [], { mode: "delta" }));
  at.now += 5_000;
  dir.observeList(hostList);
  assert.deepEqual(Object.keys((dir.status() as Status).shadow.mismatches), ["missingInDirectory"]);
  at.now += APPSTATE_BEAT_MS * MISSED_BEATS + 1;
  const next = answer(dir.hello(hello("p-b", "local_b", "cli-b"))).lease!;
  dir.observeList(hostList);
  assert.deepEqual((dir.status() as Status).shadow.mismatches, {}, "a new holder that has not reported yet");
  dir.report({ ...report(dir, next, 1, [row("local_a")]), producer: "p-b" });
  at.now += 5_000;
  dir.hello(hello("p-b", "local_b", "cli-b", 0, next));
  dir.observeList(hostList);
  assert.deepEqual(Object.keys((dir.status() as Status).shadow.mismatches), ["missingInDirectory"], "its own whole full");
});

test("a delta's absent rows are kept but not current: not compared, and not missing from the host's list", () => {
  const { dir } = directory();
  const lease = answer(dir.hello(hello("p-a", "local_a", "cli-a"))).lease!;
  dir.report(report(dir, lease, 1, [row("local_a"), row("local_gone")]));
  dir.report(report(dir, lease, 2, [], { mode: "delta", absent: ["local_gone", "local_never"] }));
  assert.ok(dir.record("local_gone")!.row, "kept");
  assert.equal(dir.record("local_never"), undefined, "an absent id makes no record");
  assert.equal(dir.fresh(dir.record("local_gone")!), false);
  dir.observeList([listed("s-a", "local_a")]);
  assert.deepEqual((dir.status() as { shadow: { mismatches: object } }).shadow.mismatches, {}, "not missingInList");
  dir.report(report(dir, lease, 3, [row("local_gone")], { mode: "delta" }));
  assert.equal(dir.fresh(dir.record("local_gone")!), true, "back in the list");
});

test("unread is compared only where the mark says it: working, failed or needs_input may hide a latent unread", () => {
  const { dir } = directory();
  const lease = answer(dir.hello(hello("p-a", "local_a", "cli-a"))).lease!;
  dir.report(report(dir, lease, 1, [row("local_w", { state: "working" }), row("local_f", { state: "failed" }), row("local_i", { state: "idle" })]));
  dir.observeList([
    listed("s-w", "local_w", { unread: true, state: "running" }),
    listed("s-f", "local_f", { unread: true, state: "error" }),
    listed("s-i", "local_i", { unread: true }),
  ]);
  assert.deepEqual((dir.status() as { shadow: { mismatches: object } }).shadow.mismatches, { unread: { "<10s": 1 } }, "the idle row's only");
});

test("at the record cap a new record evicts the oldest, never itself", () => {
  const { dir, at } = directory();
  const lease = answer(dir.hello(hello("p-a", "local_a", "cli-a"))).lease!;
  for (let seq = 1; seq <= 8; seq++) {
    at.now += 1;
    dir.report(report(dir, lease, seq, Array.from({ length: 250 }, (_, i) => row(`local_${seq}_${i}`)), { mode: seq === 1 ? "full" : "delta" }));
  }
  assert.equal(dir.records().length, 2_000);
  at.now += 1;
  dir.hello(hello("p-new", "local_new", "cli-new"));
  assert.equal(dir.record("local_new")?.binding?.cli, "cli-new", "the record just added stays");
  assert.equal(dir.records().length, 2_000);
  assert.equal(dir.record("local_a"), undefined, "the oldest went: local_a's binding is older than every row");
});

test("the alias import waits for a read of the app's rows; a failed or empty read leaves it to run again", t => {
  const file = tempFile(t);
  const { dir } = directory(clock(), { file });
  assert.equal(dir.aliasesPending, true);
  assert.equal(dir.importAliases(null), 0);
  assert.equal(dir.aliasesPending, true, "nothing read: not marked done");
  assert.deepEqual((directory(clock(), { file }).dir.status() as { aliases: unknown }).aliases, { imported: false, disputed: 0 });
  assert.equal(dir.importAliases([{ app: "local_a", cli: ["cli-old"], host: [] }]), 1);
  assert.equal(dir.aliasesPending, false);
});

// ---- old phones --------------------------------------------------------------------------------

test("appStateV1 is a feature a client can announce, and announcing it changes nothing it is sent yet", () => {
  assert.ok(clientFeatures(["appStateV1"]).has("appStateV1"));
  const sessions: SessionSummary[] = [{ id: "s1", title: "t", cwd: "/w", model: "m", effort: null, state: "idle", pending: 0, createdAt: 1, updatedAt: 2, lastSeq: 0, epoch: "e", appSessionId: "local_a", unread: true, group: "sidebar:ungrouped", order: 0 }];
  for (const base of [[], ["activityV1", "queueSending"]] as const) {
    assert.deepEqual(clientSessions(sessions, clientFeatures([...base, "appStateV1"])), clientSessions(sessions, clientFeatures([...base])));
  }
});
