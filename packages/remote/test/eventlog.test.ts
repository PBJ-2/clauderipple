import test from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { EventLog } from "../src/eventlog.ts";
import { FRAME_CAP, INLINE_CAP } from "../src/protocol.ts";
import type { SessionEvent, Text } from "../src/protocol.ts";
import { posixModes } from "../../../test/capabilities.ts";

function directory(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "ripple-eventlog-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}
function open(t: TestContext, dir: string, segmentBytes?: number): EventLog {
  const log = EventLog.open({ dir, now: () => 1234, ...(segmentBytes === undefined ? {} : { segmentBytes }) });
  t.after(() => log.close());
  return log;
}
function seed(log: EventLog, count = 300): number[] {
  return Array.from({ length: count }, (_, i) => log.append({ kind: "user", text: `message ${i} ` + "x".repeat(120), clientMsgId: `c${i}` }).seq);
}
function bytes(events: SessionEvent[]): number {
  return events.reduce((sum, event) => sum + Buffer.byteLength(JSON.stringify(event)) + 1, 0);
}
function blobRoundTrip(log: EventLog, text: Text, original: string): void {
  assert.notEqual(typeof text, "string");
  if (typeof text === "string") throw new Error("Expected a blob");
  assert.equal(text.bytes, Buffer.byteLength(original));
  assert.equal(text.preview, original.slice(0, 400));
  assert.equal(log.blob(text.blob), original);
}

test("large edits retain counts before externalization, thinking blobs round-trip without loss", t => {
  const log = open(t, directory(t));
  const after = "new line\n".repeat(INLINE_CAP);
  const event = log.append({ kind: "assistant", msg: "m", model: "test", text: "", tools: [{ id: "e", name: "Edit", summary: "file.ts", input: JSON.stringify({ file_path: "file.ts", old_string: "old\n", new_string: after }) }] });
  assert.ok(event.kind === "assistant");
  assert.deepEqual(event.tools[0]?.changes, { added: INLINE_CAP, removed: 1 });
  assert.equal(typeof event.tools[0]?.input, "object");
  const text = "thinking ".repeat(INLINE_CAP);
  const thinking = log.append({ kind: "thinking", msg: "m", block: 0, text });
  assert.ok(thinking.kind === "thinking");
  blobRoundTrip(log, thinking.text, text);
});

test("seq and epoch survive reopen; files are private", t => {
  const dir = directory(t);
  const log = open(t, dir);
  assert.equal(log.lastSeq, 0);
  assert.deepEqual(log.tail(), { events: [], hasOlder: false });
  assert.deepEqual(log.before(1), { events: [], hasOlder: false });
  const first = log.append({ kind: "state", state: "running" });
  assert.equal(first.seq, 1);
  assert.equal(first.at, 1234);
  assert.equal(log.append({ kind: "state", state: "idle" }).seq, 2);
  log.close();
  const reopened = open(t, dir);
  assert.equal(reopened.epoch, log.epoch);
  assert.equal(reopened.lastSeq, 2);
  assert.equal(reopened.append({ kind: "state", state: "stopped" }).seq, 3);
  assert.deepEqual(reopened.readAfter(3), { events: [], more: false });
  assert.deepEqual(reopened.readAfter(999), { events: [], more: false });
  if (posixModes) {
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    for (const file of readdirSync(dir)) assert.equal(statSync(join(dir, file)).mode & 0o777, 0o600);
  }
  reopened.close();
  assert.throws(() => reopened.append({ kind: "state", state: "idle" }), /closed/);
});

test("torn final lines, including invalid JSON with a newline, are dropped", t => {
  for (const torn of ['{"kind":"user"', '{bad json}\n', '{"seq":3,"at":1234,"kind":"state","state":"idle"}']) {
    const dir = directory(t);
    const log = open(t, dir);
    seed(log, 2);
    log.close();
    const file = join(dir, "events-000001.jsonl");
    const intact = readFileSync(file, "utf8");
    appendFileSync(file, torn);
    const reopened = open(t, dir);
    assert.equal(reopened.lastSeq, 2);
    assert.equal(readFileSync(file, "utf8"), intact);
    assert.equal(reopened.append({ kind: "state", state: "idle" }).seq, 3);
    assert.deepEqual(reopened.readAfter(0).events.map(event => event.seq), [1, 2, 3]);
  }
});

test("corrupt metadata never replaces the persisted epoch", t => {
  const dir = directory(t);
  open(t, dir).close();
  const meta = join(dir, "meta.json");
  for (const data of ["null", "not-json", '{}', '{"epoch":"invalid"}']) {
    writeFileSync(meta, data);
    assert.throws(() => EventLog.open({ dir }));
    assert.equal(readFileSync(meta, "utf8"), data);
  }
});

test("mid-file corruption is not silently discarded", t => {
  const dir = directory(t);
  const log = open(t, dir);
  seed(log, 2);
  log.close();
  const file = join(dir, "events-000001.jsonl");
  const lines = readFileSync(file, "utf8").split("\n");
  writeFileSync(file, `${lines[0]}\nnot-json\n${lines[1]}\n`);
  assert.throws(() => EventLog.open({ dir }), SyntaxError);
});

test("readAfter pages are bounded, complete and resume is idempotent", t => {
  const log = open(t, directory(t));
  seed(log);
  const cap = 2048;
  assert.deepEqual(log.readAfter(42, cap), log.readAfter(42, cap));
  let cursor = 42;
  const seen: number[] = [];
  let pages = 0;
  while (true) {
    const page = log.readAfter(cursor, cap);
    assert.ok(bytes(page.events) <= cap);
    assert.ok(page.events.length > 0);
    seen.push(...page.events.map(event => event.seq));
    cursor = page.events.at(-1)!.seq;
    pages++;
    if (!page.more) break;
  }
  assert.ok(pages > 5);
  assert.deepEqual(seen, Array.from({ length: 258 }, (_, i) => i + 43));
  assert.equal(new Set(seen).size, seen.length);
});

test("tail and repeated before walk the complete history once in chronological order", t => {
  const log = open(t, directory(t));
  const expected = seed(log);
  const cap = 2048;
  let page = log.tail(cap);
  let seen: number[] = [];
  while (true) {
    assert.ok(bytes(page.events) <= cap);
    assert.ok(page.events.length > 0);
    seen = [...page.events.map(event => event.seq), ...seen];
    if (!page.hasOlder) break;
    page = log.before(page.events[0]!.seq, cap);
  }
  assert.deepEqual(seen, expected);
  assert.equal(new Set(seen).size, expected.length);
  assert.deepEqual(log.before(1), { events: [], hasOlder: false });
  assert.deepEqual(log.before(1000, cap), log.tail(cap));
});

test("all pages skip finalized deltas but keep unfinalized ones across reopen", t => {
  const dir = directory(t);
  const log = open(t, dir);
  log.append({ kind: "delta", msg: "done", text: "one" });
  log.append({ kind: "delta", msg: "live", text: "two" });
  log.append({ kind: "delta", msg: "done", text: "three" });
  log.append({ kind: "assistant", msg: "done", text: "final", model: "m", tools: [] });
  log.append({ kind: "delta", msg: "done", text: "late delta" });
  function check(current: EventLog): void {
    assert.deepEqual(current.readAfter(0).events.map(event => event.seq), [2, 4]);
    assert.deepEqual(current.tail().events.map(event => event.seq), [2, 4]);
    assert.deepEqual(current.before(4).events.map(event => event.seq), [2]);
    assert.deepEqual(current.readAfter(4), { events: [], more: false });
    assert.deepEqual(current.before(2), { events: [], hasOlder: false });
    assert.deepEqual(current.readAfter(0, 1).events.map(event => event.seq), [2]);
    assert.equal(current.readAfter(0, 1).more, true);
    assert.equal(current.tail(1).hasOlder, true);
  }
  check(log);
  log.close();
  check(open(t, dir));
});

test("desktop progress counts only for opted-in clients, including a sealed retry and an active block after restart", t => {
  const dir = directory(t);
  const log = open(t, dir, 400);
  const prior = log.append({ kind: "user", text: "Start", clientMsgId: "start" });
  const progress = { kind: "thinking", block: 0, desktopLive: true } as const;
  log.append({ ...progress, msg: "retry", text: "old", delta: true });
  log.append({ ...progress, msg: "retry", text: "" });
  for (let i = 0; i < 25; i++) log.append({ ...progress, msg: "live", text: "x".repeat(200), delta: true });
  function check(current: EventLog) {
    assert.equal(current.legacyLastSeq, prior.seq);
    assert.deepEqual(current.tail(1, false), { events: [prior], hasOlder: false });
    assert.deepEqual(current.before(current.lastSeq, 1, false).events, [prior]);
    assert.deepEqual(current.readAfter(prior.seq, 1, "real", false), { events: [], more: false });
    assert.equal(current.readAfter(prior.seq).events.length, 26);
    assert.equal(current.tail(1).events[0]?.seq, current.lastSeq);
  }
  check(log);
  log.close();
  const reopened = open(t, dir, 400);
  check(reopened);
  const final = reopened.append({ kind: "narration", msg: "live", block: 0, text: "Done" });
  assert.equal(reopened.legacyLastSeq, final.seq);
  assert.deepEqual(reopened.readAfter(prior.seq, 1, "real", false), { events: [final], more: false });
});

test("all pages skip the streamed deltas of a thinking block whose final is in the log, across reopen and a sealed segment", t => {
  const dir = directory(t);
  const log = open(t, dir, 600);
  log.append({ kind: "thinking", msg: "m:0", block: 0, text: "one", delta: true });
  log.append({ kind: "thinking", msg: "live:0", block: 0, text: "live", delta: true });
  log.append({ kind: "thinking", msg: "m:1", block: 1, text: "other block", delta: true });
  log.append({ kind: "thinking", msg: "m:0", block: 0, text: "one two", delta: true });
  log.append({ kind: "thinking", msg: "m:0", block: 0, text: "one two three" });
  log.append({ kind: "narration", msg: "n:0", block: 0, text: "narrated" });
  log.append({ kind: "thinking", msg: "n:0", block: 0, text: "x".repeat(300), delta: true });
  function check(current: EventLog): void {
    assert.deepEqual(current.readAfter(0).events.map(event => event.seq), [2, 3, 5, 6], "the finalized block's deltas are gone, its final and the others stay");
    assert.deepEqual(current.tail().events.map(event => event.seq), [2, 3, 5, 6]);
    assert.equal(current.tailStart(), 2, "they do not count toward the history budget either");
  }
  check(log);
  log.close();
  check(open(t, dir, 600));
});

test("large text fields externalize and round-trip, and blob ids cannot escape", t => {
  const dir = directory(t);
  const log = open(t, dir);
  const original = "界".repeat(INLINE_CAP + 1);
  const body = { kind: "assistant" as const, msg: "m1", model: "m", text: original, tools: [{ id: "t1", name: "Bash", summary: "run", input: original }] };
  const assistant = log.append(body);
  assert.equal(body.text, original);
  assert.equal(body.tools[0]!.input, original);
  assert.equal(assistant.kind, "assistant");
  if (assistant.kind !== "assistant") throw new Error("Wrong event kind");
  blobRoundTrip(log, assistant.text, original);
  blobRoundTrip(log, assistant.tools[0]!.input!, original);
  const result = log.append({ kind: "tool_result", toolUseId: "t1", ok: true, text: original });
  if (result.kind !== "tool_result") throw new Error("Wrong event kind");
  blobRoundTrip(log, result.text, original);
  const permission = log.append({ kind: "permission", id: "p1", tool: "Bash", title: "run", summary: "run", input: original, canAlways: true });
  if (permission.kind !== "permission") throw new Error("Wrong event kind");
  blobRoundTrip(log, permission.input, original);
  const small = log.append({ kind: "tool_result", toolUseId: "t2", ok: true, text: "a".repeat(INLINE_CAP) });
  if (small.kind !== "tool_result") throw new Error("Wrong event kind");
  assert.equal(typeof small.text, "string");
  assert.equal(log.blob("../x"), null);
  assert.equal(log.blob("00000000-0000-0000-0000-000000000000"), null);
  if (posixModes) {
    assert.equal(statSync(join(dir, "blobs")).mode & 0o777, 0o700);
    for (const file of readdirSync(join(dir, "blobs"))) assert.equal(statSync(join(dir, "blobs", file)).mode & 0o777, 0o600);
  }
  log.close();
  const reopened = open(t, dir);
  blobRoundTrip(reopened, assistant.text, original);
  assert.deepEqual(reopened.readAfter(0).events[0], assistant);
});

test("sealed segments are indexed from their sidecar on reopen, hold no handle, and a missing or mismatched sidecar falls back to parsing", { skip: process.platform === "win32" }, t => {
  const dir = directory(t);
  const log = open(t, dir, 4096);
  const withSrc: number[] = [];
  for (let i = 0; i < 120; i++) {
    const event = log.append({ kind: "user", text: `message ${i} ` + "x".repeat(150), clientMsgId: `c${i}`, ...(i % 10 === 0 ? { src: `line-${i}`, srcHash: i } : {}) });
    if (i % 10 === 0) withSrc.push(event.seq);
  }
  const lastSeq = log.lastSeq;
  const want = log.readAfter(0, 1 << 30).events;
  log.close();
  const segments = readdirSync(dir).filter(name => name.endsWith(".jsonl"));
  const sidecars = readdirSync(dir).filter(name => name.endsWith(".idx"));
  assert.ok(segments.length > 4, `${segments.length} segments`);
  assert.equal(sidecars.length, segments.length - 1, "every sealed segment has a sidecar; the newest has none yet");
  const handles = () => readdirSync(process.platform === "linux" ? "/proc/self/fd" : "/dev/fd").length;
  const before = handles();
  const reopened = open(t, dir, 4096);
  assert.ok(handles() - before <= 2, "only the newest segment's handle is held after reopening");
  assert.equal(reopened.lastSeq, lastSeq);
  assert.deepEqual(reopened.readAfter(0, 1 << 30).events, want, "reads of sealed segments open them on demand");
  for (let i = 0; i < 120; i += 10) assert.equal(reopened.lineSeen(`line-${i}`, i), true, "the line index comes from the sidecar too");
  assert.equal(reopened.lineSeen("line-0", 999), false);
  reopened.close();
  // A sidecar that does not match its segment (here: a different size) is ignored: the segment is parsed instead.
  const first = join(dir, sidecars[0]!);
  const parsed = JSON.parse(readFileSync(first, "utf8")) as { size: number };
  writeFileSync(first, JSON.stringify({ ...parsed, size: parsed.size + 1 }));
  const again = open(t, dir, 4096);
  assert.deepEqual(again.readAfter(0, 1 << 30).events, want);
  assert.equal(JSON.parse(readFileSync(first, "utf8")).size, parsed.size, "and rewritten to match");
  again.close();
  // Gone or unreadable: parsed, and written again.
  rmSync(first);
  writeFileSync(join(dir, sidecars[1]!), "not json");
  const rebuilt = open(t, dir, 4096);
  assert.equal(rebuilt.lastSeq, lastSeq);
  assert.deepEqual(rebuilt.readAfter(0, 1 << 30).events, want);
  assert.ok(readdirSync(dir).filter(name => name.endsWith(".idx")).length === sidecars.length);
  rebuilt.close();
  // Proof that a matching sidecar is trusted and the segment is not read to open: garbage of the same size opens.
  const sealedFile = join(dir, segments[0]!);
  writeFileSync(sealedFile, Buffer.alloc(statSync(sealedFile).size, 0x78));
  const trusted = open(t, dir, 4096);
  assert.equal(trusted.lastSeq, lastSeq);
  trusted.close();
});

test("a blob is read slice by slice, with the same slices for ASCII (read at the offset) and multi-byte text (read whole)", t => {
  const log = open(t, directory(t));
  const ascii = Buffer.alloc(150_000, 7).toString("base64");
  const id = log.image(ascii);
  const slices: string[] = [];
  for (let offset: number | null = 0; offset !== null;) {
    const chunk: NonNullable<ReturnType<EventLog["blobChunk"]>> = log.blobChunk(id, offset, 60_000)!;
    assert.equal(chunk.offset, offset);
    assert.equal(chunk.bytes, ascii.length);
    slices.push(chunk.text);
    offset = chunk.next;
  }
  assert.equal(slices.join(""), ascii);
  assert.equal(slices.length, Math.ceil(ascii.length / 60_000));
  const wide = "한글 text ".repeat(20_000);
  const wideId = log.image(wide);
  let joined = "";
  for (let offset: number | null = 0; offset !== null;) {
    const chunk: NonNullable<ReturnType<EventLog["blobChunk"]>> = log.blobChunk(wideId, offset, 60_000)!;
    assert.equal(chunk.bytes, Buffer.byteLength(wide));
    joined += chunk.text;
    offset = chunk.next;
  }
  assert.equal(joined, wide);
  assert.equal(log.blobChunk(id, ascii.length, 10)!.text, "");
  assert.throws(() => log.blobChunk(id, ascii.length + 1, 10), RangeError);
  assert.throws(() => log.blobChunk(id, -1, 10), RangeError);
  assert.equal(log.blobChunk("00000000-0000-0000-0000-000000000000", 0, 10), null);
});

test("file snapshots are session-and-epoch scoped, persist on reopen and expire on rebase", t => {
  const dir = directory(t), otherDir = directory(t);
  const first = open(t, dir), other = open(t, otherDir);
  const data = Buffer.from("같은 내용").toString("base64");
  const id = first.image(data);
  assert.equal(first.image(data), id, "repeated snapshots in one epoch are deduplicated");
  assert.notEqual(other.image(data), id, "even identical bytes do not authorize another session's id");
  assert.equal(other.blob(id), null);
  first.close();
  const reopened = open(t, dir);
  assert.equal(reopened.image(data), id);
  assert.equal(reopened.blob(id), data);
  reopened.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  const rebased = open(t, dir);
  assert.notEqual(rebased.epoch, first.epoch);
  assert.notEqual(rebased.image(data), id);
  assert.equal(rebased.blob(id), null, "a discarded file card cannot fetch a new epoch's bytes");
});

test("oversize display strings are truncated to the line cap; one event still fits a tiny page", t => {
  const log = open(t, directory(t));
  const user = log.append({ kind: "user", text: "😀\n\"".repeat(40000), clientMsgId: "keep-me" });
  if (user.kind !== "user") throw new Error("Wrong event kind");
  assert.equal(user.clientMsgId, "keep-me");
  assert.ok(user.text.endsWith("…"));
  assert.ok(bytes([user]) <= 64 * 1024);
  const assistant = log.append({ kind: "assistant", msg: "m", model: "m", text: "done", tools: Array.from({ length: 8 }, (_, i) => ({ id: `t${i}`, name: "Bash", summary: "界".repeat(20000), input: "x".repeat(20000) })) });
  assert.ok(bytes([assistant]) <= 64 * 1024);
  const sub = log.append({ kind: "subagent", toolUseId: "t", sub: "s", description: "x".repeat(100000), model: null, status: "done", steps: 1 });
  assert.ok(bytes([sub]) <= 64 * 1024);
  assert.deepEqual(log.readAfter(0, 1), { events: [user], more: true });
  assert.deepEqual(log.tail(0), { events: [sub], hasOlder: true });
  assert.deepEqual(log.before(2, 1), { events: [user], hasOlder: false });
  assert.ok(bytes(log.tail().events) <= FRAME_CAP - 4096);
  const seq = log.lastSeq;
  assert.throws(() => log.append({ kind: "turn", model: "x".repeat(100000), effort: null }), RangeError);
  assert.equal(log.lastSeq, seq);
});

test("segment rotation preserves reads and appends across reopen", t => {
  const dir = directory(t);
  const log = open(t, dir, 512);
  seed(log, 50);
  const expected = log.readAfter(0).events;
  const names = readdirSync(dir).filter(name => name.endsWith(".jsonl"));
  assert.ok(names.length > 5);
  for (const name of names) assert.ok(statSync(join(dir, name)).size <= 512);
  log.close();
  const reopened = open(t, dir, 512);
  assert.equal(reopened.lastSeq, 50);
  assert.deepEqual(reopened.readAfter(0).events, expected);
  assert.equal(reopened.append({ kind: "state", state: "idle" }).seq, 51);
  assert.deepEqual(reopened.before(51).events, expected);
  assert.deepEqual(reopened.tail().events.slice(0, -1), expected);
});

test("opening 200k events rebuilds the index in under 3 seconds", t => {
  const dir = directory(t);
  const initial = open(t, dir);
  initial.close();
  const count = 200000;
  const perSegment = 50000;
  for (let segment = 0; segment < count / perSegment; segment++) {
    const lines = Array.from({ length: perSegment }, (_, i) => JSON.stringify({ kind: "delta", msg: "live", text: "small", seq: segment * perSegment + i + 1, at: 1234 }) + "\n");
    writeFileSync(join(dir, `events-${String(segment + 1).padStart(6, "0")}.jsonl`), lines.join(""), { mode: 0o600 });
  }
  const start = performance.now();
  const log = EventLog.open({ dir });
  const elapsed = performance.now() - start;
  t.after(() => log.close());
  t.diagnostic(`200k-event open: ${elapsed.toFixed(1)} ms`);
  assert.equal(log.lastSeq, count);
  assert.ok(elapsed < 3000, `Opening took ${elapsed.toFixed(1)} ms`);
  assert.equal(log.tail(2048).events.at(-1)!.seq, count);
  assert.equal(log.readAfter(count - 2).events[0]!.seq, count - 1);
});
