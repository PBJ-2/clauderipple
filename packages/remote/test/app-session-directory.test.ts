// The Claude app's directory as the mods report it (src/app-session-directory.ts, phase 3, shadow only): the reporter
// lease, the per-lease sequence, one record per app session through /clears. The mod's side runs against this same
// class in test/mod/desktop-state.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { APPSTATE_BEAT_MS, AppSessionDirectory, MISSED_BEATS } from "../src/app-session-directory.ts";
import { clientFeatures, clientSessions } from "../src/client-compat.ts";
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
});

// ---- old phones --------------------------------------------------------------------------------

test("appStateV1 is a feature a client can announce, and announcing it changes nothing it is sent yet", () => {
  assert.ok(clientFeatures(["appStateV1"]).has("appStateV1"));
  const sessions: SessionSummary[] = [{ id: "s1", title: "t", cwd: "/w", model: "m", effort: null, state: "idle", pending: 0, createdAt: 1, updatedAt: 2, lastSeq: 0, epoch: "e", appSessionId: "local_a", unread: true, group: "sidebar:ungrouped", order: 0 }];
  for (const base of [[], ["activityV1", "queueSending"]] as const) {
    assert.deepEqual(clientSessions(sessions, clientFeatures([...base, "appStateV1"])), clientSessions(sessions, clientFeatures([...base])));
  }
});
