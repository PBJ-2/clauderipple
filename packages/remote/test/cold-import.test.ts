// A big Claude app transcript opened for the first time: the host's loop must stay free while it is read
// (2026-12-18: a synchronous import held it 1.5 s for 109 MB and 4.7 s for 977 MB, stalling relay pings and
// other phones). The phone gets a preview of the end at once and the whole conversation once it is read.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DesktopSessions, SYNC_IMPORT_MAX } from "../src/desktop.ts";
import { summarize } from "../src/sessions.ts";
import { EventLog } from "../src/eventlog.ts";
import type { SessionEvent } from "../src/protocol.ts";

const id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const filler = "lorem ipsum dolor sit amet ".repeat(40);

/** A transcript of about `mb` MB: prompts, answers with a tool call, and the call's result, one round per second. */
function transcript(file: string, mb: number, from = 0): number {
  const fd = fs.openSync(file, from ? "a" : "w");
  let bytes = 0, i = from;
  const t0 = Date.parse("2026-12-01T00:00:00Z");
  while (bytes < mb * 1024 * 1024) {
    const timestamp = new Date(t0 + i * 1000).toISOString();
    const lines = [];
    if (i % 10 === 0) lines.push({ type: "user", uuid: `u-${i}`, cwd: "/synthetic/project", timestamp, message: { role: "user", content: `prompt ${i}` } });
    lines.push({ type: "assistant", uuid: `a-${i}`, timestamp, message: { id: `m-${i}`, model: "test-model", role: "assistant", content: [{ type: "text", text: `answer ${i} ${filler}` }, { type: "tool_use", id: `t-${i}`, name: "Read", input: { file_path: `/synthetic/project/f${i}.ts` } }], stop_reason: "tool_use" } });
    lines.push({ type: "user", uuid: `r-${i}`, timestamp, message: { role: "user", content: [{ type: "tool_result", tool_use_id: `t-${i}`, content: filler.repeat(3) }] } });
    const text = lines.map(line => JSON.stringify(line)).join("\n") + "\n";
    fs.writeSync(fd, text);
    bytes += Buffer.byteLength(text);
    i++;
  }
  fs.closeSync(fd);
  return i;
}

function fixture(t: import("node:test").TestContext, mb: number) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cold-import-"));
  const projects = path.join(root, "projects");
  const project = path.join(projects, "project");
  fs.mkdirSync(project, { recursive: true });
  const file = path.join(project, `${id}.jsonl`);
  const rounds = transcript(file, mb);
  const imported: string[] = [];
  const desktop = new DesktopSessions({ projects, summarize, excluded: () => new Set(), processes: () => "", onImported: session => imported.push(session) });
  t.after(() => { desktop.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, projects, file, rounds, desktop, imported };
}

const upload = (log: EventLog, data: string): string => (log as unknown as { upload(data: string): string }).upload(data);

/** The longest gap between ticks of a 5 ms timer while `run` goes on. */
async function loopGaps<T>(run: () => Promise<T>): Promise<{ worst: number; ticks: number; value: T }> {
  let last = performance.now(), worst = 0, ticks = 0;
  const timer = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; ticks++; }, 5);
  try {
    await new Promise(resolve => setTimeout(resolve, 20));
    last = performance.now();
    const value = await run();
    await new Promise(resolve => setTimeout(resolve, 20));
    return { worst, ticks, value };
  } finally { clearInterval(timer); }
}

/** How long a synchronous import of the same transcript holds the loop (another reader): the bound a gap is judged by,
 * so a loaded machine, which slows both, does not fail the comparison. */
function syncImportMs(projects: string, root: string): number {
  const reference = new DesktopSessions({ projects, summarize, excluded: () => new Set(), processes: () => "" });
  try {
    const started = performance.now();
    reference.importInto(id, path.join(root, `reference-${Math.random().toString(36).slice(2)}`), Date.now).close();
    return performance.now() - started;
  } finally { reference.close(); }
}

function all(log: EventLog): SessionEvent[] {
  const events: SessionEvent[] = [];
  for (let cursor = 0; ;) {
    const page = log.readAfter(cursor);
    events.push(...page.events);
    if (!page.events.length) return events;
    cursor = page.events.at(-1)!.seq;
    if (!page.more) return events;
  }
}

/** What a phone compares: the events without the epoch-bound parts (times are the transcript's, so they agree). */
const shape = (events: SessionEvent[]) => events.map(event => JSON.stringify(event));

test("a big transcript opens with a preview of its end and is read whole in the background, the loop never held long", { timeout: 60_000 }, async t => {
  const f = fixture(t, 30);
  assert.ok(fs.statSync(f.file).size > SYNC_IMPORT_MAX);
  // What a synchronous import of the same transcript gives (another reader, same file).
  const reference = new DesktopSessions({ projects: f.projects, summarize, excluded: () => new Set(), processes: () => "" });
  t.after(() => reference.close());
  const syncStarted = performance.now();
  const expected = all(reference.importInto(id, path.join(f.root, "reference-log"), Date.now));
  const syncMs = performance.now() - syncStarted;

  const { worst, value: { preview, openMs, full } } = await loopGaps(async () => {
    const started = performance.now();
    const preview = f.desktop.log(id);
    const openMs = performance.now() - started;
    const previewEvents = all(preview);
    assert.equal(f.desktop.previewing(id), true);
    assert.equal(f.desktop.importReady(id), false);
    // The list reads the session's background tasks: a first scan of a big transcript runs in slices too.
    f.desktop.list();
    await f.desktop.whenImported(id);
    return { preview: { epoch: preview.epoch, events: previewEvents, log: preview }, openMs, full: f.desktop.log(id) };
  });
  t.diagnostic(`sync import ${Math.round(syncMs)} ms; preview open ${Math.round(openMs)} ms; worst loop gap ${Math.round(worst)} ms`);
  assert.ok(worst < Math.max(150, syncMs / 3), `the loop was held ${Math.round(worst)} ms (a sync import takes ${Math.round(syncMs)} ms)`);
  assert.ok(openMs < syncMs / 3, `the preview took ${Math.round(openMs)} ms`);

  // The preview is the end of the conversation; the whole log replaces it under a new epoch.
  assert.notEqual(full, preview.log);
  assert.notEqual(full.epoch, preview.epoch);
  assert.equal(f.desktop.previewing(id), false);
  assert.equal(f.desktop.importReady(id), true);
  assert.deepEqual(f.imported, [id]);
  assert.ok(preview.events.length < full.lastSeq);
  const strip = (event: SessionEvent) => { const { seq: _seq, ...rest } = event; return JSON.stringify(rest); };
  assert.equal(strip(preview.events.at(-1)!), strip(expected.at(-1)!), "the preview ends where the conversation does");
  assert.deepEqual(shape(all(full)), shape(expected), "the background import is the synchronous one, event for event");
  assert.deepEqual(f.desktop.list()[0]?.epoch, full.epoch);
});

test("lines appended while the background import runs are in the whole log, under the epoch it keeps", { timeout: 60_000 }, async t => {
  const f = fixture(t, 12);
  const preview = f.desktop.log(id);
  const previewEpoch = preview.epoch;
  const grownTo = transcript(f.file, 0.004, f.rounds);
  const grown = f.desktop.log(id);
  assert.equal(grown, preview, "the preview grows in place while the whole is read");
  assert.ok(all(grown).some(event => event.kind === "assistant" && event.text === `answer ${f.rounds} ${filler}`));
  await f.desktop.whenImported(id);
  const full = f.desktop.log(id);
  assert.notEqual(full.epoch, previewEpoch);
  const answers = all(full).filter(event => event.kind === "assistant");
  assert.equal(answers.length, grownTo, "every round once: the appended ones were read after the import's own end");
  const laterTo = transcript(f.file, 0.004, grownTo);
  const later = f.desktop.log(id);
  assert.equal(later.epoch, full.epoch, "it goes on growing under its epoch");
  assert.equal(all(later).filter(event => event.kind === "assistant").length, laterTo);
});

test("a host record taken while the import runs finishes it once and keeps its log: same epoch, moved in place", { timeout: 60_000 }, async t => {
  const f = fixture(t, 12);
  const preview = f.desktop.log(id);
  const dir = path.join(f.root, "host", "sessions", id);
  const log = f.desktop.importInto(id, dir, Date.now);
  assert.notEqual(log.epoch, preview.epoch);
  assert.equal(f.desktop.previewing(id), false);
  assert.equal(all(log).filter(event => event.kind === "assistant").length, f.rounds);
  assert.ok(fs.existsSync(path.join(dir, "meta.json")));
  await f.desktop.whenImported(id);
  assert.deepEqual(f.imported, [], "the record path announces itself; the import does not again");

  // A whole, current snapshot is moved rather than read again: the phone on it keeps its epoch and seqs.
  const g = fixture(t, 1);
  const snapshot = g.desktop.log(id);
  const seq = snapshot.lastSeq;
  const movedDir = path.join(g.root, "host", "sessions", id);
  const moved = g.desktop.importInto(id, movedDir, Date.now);
  assert.equal(moved.epoch, snapshot.epoch);
  assert.equal(moved.lastSeq, seq);
  moved.append({ kind: "notice", code: "desktop_bridge" });
  moved.close();
  const reopened = EventLog.open({ dir: movedDir });
  assert.equal(reopened.epoch, snapshot.epoch);
  assert.equal(reopened.lastSeq, seq + 1, "it goes on where it was moved to, and reopens there");
  reopened.close();
  log.close();
});

test("closing the reader stops a background import: it never takes a place afterwards", { timeout: 60_000 }, async t => {
  const f = fixture(t, 12);
  f.desktop.log(id);
  const done = f.desktop.whenImported(id)!;
  f.desktop.close();
  await done;
  assert.deepEqual(f.imported, []);
  assert.equal(f.desktop.previewing(id), false);
});

test("a live Remote Control session with a big transcript becomes its record only once the background import is in place", { timeout: 60_000 }, async t => {
  const { bridgeFixture, bridgeId } = await import("./bridge-fixture.ts");
  const announced: SessionEvent[] = [];
  const f = bridgeFixture(t, { onEvent: (session, event) => { if (session === bridgeId) announced.push(event); } });
  transcript(f.file, 8, 1);
  const { worst, value: preview } = await loopGaps(async () => {
    const preview = f.sessions.log(bridgeId);
    const epoch = preview.epoch;
    assert.equal(f.sessions.previewing(bridgeId), true, "served from the transcript's end, no record yet");
    assert.equal(f.sessions.summaryOf(bridgeId)?.origin, "desktop");
    const deadline = performance.now() + 20_000;
    while (f.sessions.summaryOf(bridgeId)?.origin !== "host") {
      assert.ok(performance.now() < deadline, "the record follows the import");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return { epoch };
  });
  const syncMs = syncImportMs(path.join(f.root, "projects"), f.root);
  t.diagnostic(`worst loop gap ${Math.round(worst)} ms; a sync import takes ${Math.round(syncMs)} ms`);
  assert.ok(worst < Math.max(150, syncMs / 3), `the loop was held ${Math.round(worst)} ms`);
  const log = f.sessions.log(bridgeId);
  assert.notEqual(log.epoch, preview.epoch);
  assert.equal(f.sessions.previewing(bridgeId), false);
  const events = all(log);
  assert.ok(events[0]?.kind === "user" && events[0].text === "old prompt", "the whole conversation, from its first line");
  const last = events.at(-1);
  assert.ok(last?.kind === "notice" && last.code === "desktop_bridge");
  assert.ok(announced.some(event => event.kind === "notice" && event.code === "desktop_bridge"), "the phones are told (a new epoch: they get its tail)");
  assert.ok(fs.existsSync(path.join(f.root, "host", "sessions", bridgeId, "meta.json")), "the snapshot moved in as the record's log");
});

test("a tail restarted under a big transcript seeds its state in the background and then goes on from its offset", { timeout: 60_000 }, async t => {
  const f = fixture(t, 12);
  const size = fs.statSync(f.file).size;
  const seen: string[] = [];
  const visit = (body: { kind: string; text?: unknown }) => { if (body.kind === "assistant" && typeof body.text === "string") seen.push(body.text); };
  const { worst, value: offset } = await loopGaps(async () => {
    assert.ok(f.desktop.has(id));
    assert.equal(f.desktop.tail(id, size, visit), size, "nothing is tailed while the span before the offset is seeded");
    transcript(f.file, 0.004, f.rounds);
    let offset = size;
    const deadline = performance.now() + 20_000;
    while (offset === size) {
      assert.ok(performance.now() < deadline, "the tail goes on once seeded");
      await new Promise(resolve => setTimeout(resolve, 10));
      offset = f.desktop.tail(id, size, visit);
    }
    return offset;
  });
  const syncMs = syncImportMs(f.projects, f.root);
  t.diagnostic(`worst loop gap ${Math.round(worst)} ms; a sync import takes ${Math.round(syncMs)} ms`);
  assert.ok(worst < Math.max(150, syncMs / 3), `the loop was held ${Math.round(worst)} ms`);
  assert.equal(offset, fs.statSync(f.file).size);
  assert.equal(seen[0], `answer ${f.rounds} ${filler}`, "only what came after the offset");
});

test("the background task scan of a line longer than one slice keeps its place across slices and finishes", { timeout: 30_000 }, async t => {
  // Red team 2026-12-18 M12: every 12 ms slice made a new scanner that resumed at the last whole line, so a line
  // too long to read in one slice was read again from its start for ever. Each slice reads one window here (the
  // clock jumps past the budget after every window), and the line is 20 windows long.
  const f = fixture(t, 0.01);
  fs.appendFileSync(f.file, JSON.stringify({ type: "assistant", uuid: "huge", timestamp: "2026-12-02T00:00:00.000Z", message: { id: "m-huge", role: "assistant", content: [{ type: "text", text: "x".repeat(5 * 1024 * 1024) }], stop_reason: "end_turn" } }) + "\n");
  fs.appendFileSync(f.file, JSON.stringify({ type: "user", uuid: "after", origin: { kind: "human" }, timestamp: "2026-12-02T00:00:05.000Z", message: { role: "user", content: "after the long line" } }) + "\n");
  assert.ok(fs.statSync(f.file).size > SYNC_IMPORT_MAX);
  let clock = 0;
  t.mock.method(performance, "now", () => (clock += 20));
  assert.ok(f.desktop.has(id));
  assert.equal(f.desktop.turnStartedAt(id), null, "a first scan of a big transcript runs in the background");
  const deadline = Date.now() + 5000;
  let started: number | null = null;
  while (started === null && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 5));
    started = f.desktop.turnStartedAt(id);
  }
  assert.equal(started, Date.parse("2026-12-02T00:00:05.000Z"), "the scan got past the long line to the prompt after it");
});

test("a background import that fails while it is being finished drops its preview, so the next read starts over", { timeout: 60_000 }, async t => {
  // Red team 2026-12-18 L13: the job was marked finished before it was finalized, so a failure there left the
  // session on its temporary preview with no job (and nothing that would ever retry).
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cold-import-"));
  const projects = path.join(root, "projects");
  fs.mkdirSync(path.join(projects, "project"), { recursive: true });
  const rounds = transcript(path.join(projects, "project", `${id}.jsonl`), 12);
  let calls = 0, broken = true;
  const desktop = new DesktopSessions({ projects, summarize, excluded: () => new Set(), processes: () => "", log: () => {}, held: () => { if (++calls > 1 && broken) throw new Error("synthetic finalization failure"); return []; } });
  t.after(() => { desktop.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const first = desktop.log(id);
  await desktop.whenImported(id);
  broken = false;
  const second = desktop.log(id);
  assert.notEqual(second, first, "the failed preview was replaced by a new one, not served again");
  await desktop.whenImported(id);
  assert.equal(desktop.previewing(id), false);
  assert.equal(desktop.importReady(id), true);
  assert.equal(all(desktop.log(id)).filter(event => event.kind === "assistant").length, rounds, "the retry read the whole conversation");
  assert.notEqual(desktop.log(id).epoch, first.epoch);
});

test("a photo uploaded while the preview is served is still there once the whole log has replaced it", { timeout: 60_000 }, async t => {
  // Red team 2026-12-18 H3: the upload is acknowledged with a blob id of the preview's epoch; the replacement
  // deleted the preview's directory with the photo in it, and the phone's send then named a blob nobody had.
  const f = fixture(t, 12);
  const preview = f.desktop.log(id);
  const photo = Buffer.from("synthetic photo bytes").toString("base64");
  // The id comes from the upload path, as the server's `upload` op hands it to the phone (round 2: ids are tracked there).
  const blob = upload(preview, photo);
  assert.equal(preview.blob(blob), photo);
  await f.desktop.whenImported(id);
  const full = f.desktop.log(id);
  assert.notEqual(full.epoch, preview.epoch);
  assert.equal(full.blob(blob), photo, "the acknowledged id still resolves, under the new epoch");
});

test("an unfinished live answer written to the preview is whole in the log that replaces it", { timeout: 60_000 }, async t => {
  // Red team 2026-12-18 M5: the session's shared MessageKeys remembers the characters already delivered, so after
  // the replacement a phone got only the suffix of the answer (" world") and none of its start.
  const f = fixture(t, 12);
  const preview = f.desktop.log(id);
  const fragment = (offset: number, text: string) => ({ turnId: "turn", step: 0, index: 0, kind: "text" as const, offset, text, startedAt: Date.now() });
  const first = f.desktop.keysFor(id).fragment(fragment(0, "Hello"), "mod:0")!;
  preview.append({ kind: "delta", msg: first.key, text: first.text });
  await f.desktop.whenImported(id);
  const full = f.desktop.log(id);
  assert.notEqual(full.epoch, preview.epoch);
  const next = f.desktop.keysFor(id).fragment(fragment(0, "Hello world"), "mod:0")!;
  assert.equal(next.key, first.key);
  assert.equal(next.text, " world", "the keys deliver only what is new");
  full.append({ kind: "delta", msg: next.key, text: next.text });
  const said = all(full).flatMap(event => event.kind === "delta" && event.msg === first.key ? [event.text] : []).join("");
  assert.equal(said, "Hello world");
});

test("R2-H3: an upload acknowledged by a preview survives the retry that replaces the failed preview", { timeout: 60_000 }, async t => {
  // The finalization failed (L13), so the next read drops the preview and builds another: the acknowledged photo and the
  // answer in progress went down with the first one, because only a successful finalization carried them.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cold-import-"));
  const projects = path.join(root, "projects");
  fs.mkdirSync(path.join(projects, "project"), { recursive: true });
  transcript(path.join(projects, "project", `${id}.jsonl`), 12);
  let calls = 0, broken = true;
  const desktop = new DesktopSessions({ projects, summarize, excluded: () => new Set(), processes: () => "", log: () => {}, held: () => { if (++calls > 1 && broken) throw new Error("synthetic finalization failure"); return []; } });
  t.after(() => { desktop.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const first = desktop.log(id);
  const photo = Buffer.from("synthetic photo bytes").toString("base64");
  const blob = upload(first, photo);
  first.append({ kind: "delta", msg: "live-block", text: "Hello" });
  await desktop.whenImported(id);
  broken = false;
  const second = desktop.log(id);
  assert.notEqual(second, first);
  assert.equal(second.blob(blob), photo, "the acknowledged id resolves in the replacement preview");
  assert.equal(all(second).filter(event => event.kind === "delta" && event.msg === "live-block").map(event => (event as { text: string }).text).join(""), "Hello");
  await desktop.whenImported(id);
  const full = desktop.log(id);
  assert.equal(full.blob(blob), photo, "and in the whole log after it");
});

test("R2-H3: an upload acknowledged before a rewrite of the transcript is kept by the log that rebuilds it", { timeout: 60_000 }, async t => {
  const f = fixture(t, 12);
  const first = f.desktop.log(id);
  const photo = Buffer.from("synthetic photo bytes").toString("base64");
  const blob = upload(first, photo);
  // Rewritten, not grown: the snapshot cannot be extended and is rebuilt.
  fs.writeFileSync(f.file, fs.readFileSync(f.file).subarray(2_000_000));
  const second = f.desktop.log(id);
  assert.notEqual(second, first);
  assert.equal(second.blob(blob), photo);
});

test("H3: an upload of a picture the transcript already holds is carried, though the conversion made the same id", { timeout: 60_000 }, async t => {
  // Content addressing gives the upload and the conversion's copy of the same picture one id, and the carry skipped every id
  // the conversion made: the id the phone was given no longer resolved after the replacement.
  const f = fixture(t, 12);
  const photo = Buffer.from("synthetic photo bytes").toString("base64");
  fs.appendFileSync(f.file, JSON.stringify({ type: "user", uuid: "photo-line", cwd: "/synthetic/project", timestamp: "2026-12-02T00:00:00.000Z", message: { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: photo } }, { type: "text", text: "see" }] } }) + "\n");
  const preview = f.desktop.log(id);
  const inTranscript = all(preview).flatMap(event => event.kind === "user" ? event.images ?? [] : []).map(image => image.blob);
  assert.equal(inTranscript.length, 1, "the picture is in the preview's conversion");
  const blob = upload(preview, photo);
  assert.equal(blob, inTranscript[0], "same bytes, same id within the epoch");
  await f.desktop.whenImported(id);
  assert.equal(f.desktop.log(id).blob(blob), photo, "the acknowledged id still resolves");
});

// Red team round 2 (2026-12-18): M5 on what a replaced preview must keep.

test("M5: a long unfinished answer is carried whole, in bounded fragments", { timeout: 60_000 }, async t => {
  // Ten 8,000-character fragments became one event of 80,000 characters, cut to a 65,453-character prefix by the line cap,
  // while the shared keys went on counting 80,000 as delivered.
  const f = fixture(t, 12);
  const preview = f.desktop.log(id);
  const fragment = "가나다라마바사아자차".repeat(800);
  for (let i = 0; i < 10; i++) preview.append({ kind: "delta", msg: "long-block", text: fragment });
  await f.desktop.whenImported(id);
  const full = f.desktop.log(id);
  const said = all(full).flatMap(event => event.kind === "delta" && event.msg === "long-block" ? [event.text] : []).join("");
  assert.equal(said.length, 80_000);
  assert.equal(said, fragment.repeat(10));
});

test("R3: an unfinished answer cut inside an emoji is carried whole and the carry always advances", { timeout: 60_000 }, async t => {
  // The mod's 8,192-unit report cap can end a fragment on the high half of an emoji whose low half comes in the next push.
  // The carry then reached a lone high surrogate, cut it to an empty piece and looped forever, freezing the host.
  const f = fixture(t, 12);
  const preview = f.desktop.log(id);
  const head = "a".repeat(8_191) + "\ud83d"; // ends on the high half of 😀
  preview.append({ kind: "delta", msg: "emoji-block", text: head });
  preview.append({ kind: "delta", msg: "emoji-block", text: "a".repeat(8_192) });
  await f.desktop.whenImported(id);
  const full = f.desktop.log(id);
  const said = all(full).flatMap(event => event.kind === "delta" && event.msg === "emoji-block" ? [event.text] : []).join("");
  assert.equal(said, head + "a".repeat(8_192));
});

test("R3: a block ending on a lone high surrogate is carried in pieces that are never empty", { timeout: 60_000 }, async t => {
  const f = fixture(t, 12);
  const preview = f.desktop.log(id);
  preview.append({ kind: "delta", msg: "lone-block", text: "b".repeat(16_383) + "\ud83d" });
  await f.desktop.whenImported(id);
  const pieces = all(f.desktop.log(id)).flatMap(event => event.kind === "delta" && event.msg === "lone-block" ? [event.text] : []);
  assert.ok(pieces.every(piece => piece.length > 0));
  assert.equal(pieces.join(""), "b".repeat(16_383) + "\ud83d");
});
