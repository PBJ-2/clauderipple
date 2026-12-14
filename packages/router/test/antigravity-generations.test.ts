// The Antigravity agent's model calls, read from agy's conversation database (generations.ts,
// ARCHITECTURE §4d-iii "Model calls"). The bytes here are synthesized in the shape measured on
// agy 1.5.27 (2026-12-09); no real conversation is copied.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AgyCallWatch, agyConversationDb, callRecord, decodeGenModel, decodeStepMetadata, protoFields, remainder, type AgyCall,
} from "../src/providers/antigravity-cli/generations.ts";
import { RequestLog, type RequestRecord } from "../src/requestlog.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cr-agy-gen-"));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
let counter = 0;

// ---- A protobuf writer for fixtures -------------------------------------------------------------

const varint = (n: number): number[] => {
  const out: number[] = [];
  let v = n;
  while (v >= 128) { out.push((v % 128) | 128); v = Math.floor(v / 128); }
  out.push(v);
  return out;
};
const field = (n: number, value: number | Uint8Array | string): number[] => {
  if (typeof value === "number") return [...varint(n * 8), ...varint(value)];
  const bytes = typeof value === "string" ? Buffer.from(value) : value;
  return [...varint(n * 8 + 2), ...varint(bytes.length), ...bytes];
};
const proto = (...fields: number[][]): Uint8Array => Uint8Array.from(fields.flat());
const stamp = (ms: number): Uint8Array => proto(field(1, Math.floor(ms / 1000)), field(2, (ms % 1000) * 1_000_000));

type Shape = { step: number; gen?: number; input?: number; cached?: number; answer: number; thoughts: number; output?: number; startMs: number; endMs?: number | undefined };
/** A finished call's `steps.metadata` with the measured fields, and the neighbours agy writes beside them. */
function metadata(s: Shape): Uint8Array {
  const usage = proto(
    field(1, 1532), ...(s.input ? [field(2, s.input)] : []), field(3, s.output ?? s.answer + s.thoughts), ...(s.cached ? [field(5, s.cached)] : []),
    field(6, 24), field(7, "response-id-xxxxxxxxxxx"), field(8, proto(field(1, "sessionID"), field(2, "1234567890"))),
    field(9, s.answer), field(10, s.thoughts), field(11, "response-id-xxxxxxxxxxx"),
  );
  return proto(
    field(1, stamp(s.startMs)), field(3, 2), field(6, stamp(s.startMs + 100)),
    ...(s.endMs === undefined ? [] : [field(7, stamp(s.endMs))]), field(8, stamp(s.endMs ?? s.startMs)),
    field(9, usage), field(11, 1532), field(12, "00000000-0000-0000-0000-000000000000"),
    field(20, proto(field(1, "trajectory"), field(2, s.step), ...(s.gen ? [field(3, s.gen)] : []), field(4, "session"))),
    field(26, proto(field(1, proto(field(1, 8), field(2, stamp(s.startMs)))))),
    field(32, stamp(s.endMs ?? s.startMs)),
  );
}
const genData = (model: string): Uint8Array => proto(field(2, 1), field(4, "x"), field(1, proto(field(3, 1532), field(4, proto(field(2, 5))), field(19, model), field(20, "tool"))));

// ---- Decoding --------------------------------------------------------------------------------

test("a finished call's metadata reads as its usage, times and indexes; an absent count is proto3's zero", () => {
  const start = 1_796_782_793_157;
  const first = decodeStepMetadata(1, metadata({ step: 1, input: 19681, answer: 1070, thoughts: 321, startMs: start, endMs: start + 18_704 }));
  assert.deepEqual(first, { step: 1, gen: 0, input: 19681, cached: 0, output: 1391, startMs: start, endMs: start + 18_704 });
  const cached = decodeStepMetadata(3, metadata({ step: 3, gen: 1, input: 3549, cached: 17624, answer: 199, thoughts: 38, startMs: start, endMs: start + 4_000 }));
  assert.deepEqual(cached && [cached.gen, cached.input, cached.cached, cached.output], [1, 3549, 17624, 237]);
  // A varint past 32 bits (a token count or a far-future second) still reads exactly.
  assert.equal(protoFields(proto(field(2, 2 ** 40 + 3)))?.get(2)?.[0], 2 ** 40 + 3);
});

test("metadata that is not the measured shape is refused, never read as something else", () => {
  const base: Shape = { step: 4, input: 10, answer: 5, thoughts: 2, startMs: 1_796_782_793_000, endMs: 1_796_782_794_000 };
  assert.equal(decodeStepMetadata(4, metadata({ ...base, output: 99 })), null, "output is not answer + thoughts");
  assert.equal(decodeStepMetadata(5, metadata(base)), null, "the row names another step");
  assert.equal(decodeStepMetadata(4, metadata({ ...base, endMs: undefined })), null, "no end time");
  assert.equal(decodeStepMetadata(4, metadata({ ...base, input: 0, answer: 0, thoughts: 0 })), null, "no tokens at all");
  const whole = metadata(base);
  assert.equal(decodeStepMetadata(4, whole.subarray(0, whole.length - 3)), null, "truncated");
  assert.equal(decodeStepMetadata(4, Uint8Array.from([0x0b, 0x00])), null, "a group (wire type 3)");
  assert.equal(decodeStepMetadata(4, proto(field(9, 7), field(20, proto(field(2, 4))))), null, "usage as a number");
});

test("the model is read from gen_metadata's 1.19 and must look like a model id", () => {
  assert.equal(decodeGenModel(genData("gemini-4-neon")), "gemini-4-neon");
  assert.equal(decodeGenModel(genData("claude-opus-5-5")), "claude-opus-5-5");
  assert.equal(decodeGenModel(genData("")), null);
  assert.equal(decodeGenModel(genData("two words")), null);
  assert.equal(decodeGenModel(proto(field(1, proto(field(3, 1))))), null);
});

test("a session id names a database file in the folder and nothing else", () => {
  assert.equal(agyConversationDb("/c", "2574f27a-7883-4e0a-9c40-cf3dc2bfb313"), path.join("/c", "2574f27a-7883-4e0a-9c40-cf3dc2bfb313.db"));
  assert.equal(agyConversationDb("/c", "../x"), null);
  assert.equal(agyConversationDb("/c", ""), null);
});

// ---- Watching a turn's calls -----------------------------------------------------------------

/** A conversation database in agy's schema, written as agy writes it. */
function conversation(file = path.join(root, `c-${++counter}.db`)) {
  const use = <T>(work: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(file);
    try {
      db.exec("PRAGMA journal_mode=WAL");
      db.exec("CREATE TABLE IF NOT EXISTS steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, metadata blob, PRIMARY KEY (idx))");
      db.exec("CREATE TABLE IF NOT EXISTS gen_metadata (idx integer, data blob, PRIMARY KEY (idx))");
      return work(db);
    } finally {
      db.close();
    }
  };
  const next = (db: DatabaseSync, table: string): number => ((db.prepare(`SELECT MAX(idx) AS top FROM ${table}`).get() as { top: number | null }).top ?? -1) + 1;
  return {
    file,
    create: () => use(() => {}),
    user: () => use((db) => db.prepare("INSERT INTO steps (idx, step_type, status) VALUES (?, 14, 3)").run(next(db, "steps"))),
    /** A call; `status` 2 is one still running, `model: null` one whose gen_metadata row is not written yet. */
    call: (input: number, opts: { cached?: number; model?: string | null; status?: number; startMs?: number; bytes?: Uint8Array } = {}) => use((db) => {
      const step = next(db, "steps");
      // A gen_metadata index of its own even when its row is written later.
      const gen = step;
      const startMs = opts.startMs ?? Date.now() - 300;
      if (opts.model !== null) db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(gen, genData(opts.model ?? "gemini-4-neon"));
      db.prepare("INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, ?, ?)").run(step, opts.status ?? 3,
        opts.bytes ?? metadata({ step, gen, input, ...(opts.cached ? { cached: opts.cached } : {}), answer: 3, thoughts: 1, startMs, endMs: startMs + 250 }));
      return { step, gen };
    }),
    finishStep: (step: number) => use((db) => db.prepare("UPDATE steps SET status = 3 WHERE idx = ?").run(step)),
    addModel: (gen: number) => use((db) => db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(gen, genData("gemini-4-hydrogen"))),
  };
}

function watch(file: string, fresh: boolean, startedAt = Date.now()) {
  const calls: AgyCall[] = [];
  const warnings: string[] = [];
  const w = new AgyCallWatch({ file, fresh, startedAt, pollMs: 60_000, onCall: (call) => calls.push(call), warn: (m) => warnings.push(m) });
  return { w, calls, warnings };
}

test("a continued session's calls of earlier turns are skipped: only what follows the turn's start is reported, once, in order", async () => {
  const db = conversation();
  db.user();
  db.call(1000);
  db.call(2000);
  const { w, calls } = watch(db.file, false);
  db.user();
  db.call(10, { cached: 90 });
  assert.equal(w.poll(), true);
  db.call(20, { cached: 180, model: "claude-opus-5-5" });
  assert.equal(w.poll(), true);
  assert.equal(w.poll(), true, "a read with nothing new reports nothing again");
  const summary = await w.finish();
  assert.deepEqual(calls.map((c) => [c.n, c.step, c.input, c.cached, c.output, c.model]), [[1, 4, 10, 90, 4, "gemini-4-neon"], [2, 5, 20, 180, 4, "claude-opus-5-5"]]);
  assert.deepEqual(summary, { n: 2, sum: { input: 30, cached: 270, output: 8 } });
  assert.ok(calls.every((c) => c.endMs - c.startMs === 250));
});

test("a fresh session's database may appear only once agy works; a continued session's must already be there", () => {
  const fresh = conversation();
  const a = watch(fresh.file, true);
  assert.equal(a.w.poll(), true, "nothing yet");
  fresh.user();
  fresh.call(7);
  a.w.poll();
  assert.deepEqual(a.calls.map((c) => c.input), [7]);
  const missing = conversation();
  const b = watch(missing.file, false);
  assert.match(b.w.unusable ?? "", /not there/);
  missing.call(7);
  assert.equal(b.w.poll(), false);
  assert.equal(b.calls.length, 0, "a database that appears later holds the whole history, not this turn's calls");
});

test("a call still running, or whose model row is not written yet, is reported once it is", () => {
  const db = conversation();
  db.create();
  const { w, calls } = watch(db.file, true);
  const running = db.call(5, { status: 2 });
  const later = db.call(6, { model: null });
  db.call(7);
  w.poll();
  assert.deepEqual(calls.map((c) => c.input), [7]);
  db.finishStep(running.step);
  db.addModel(later.gen);
  w.poll();
  assert.deepEqual(calls.map((c) => [c.n, c.input]), [[1, 7], [2, 5], [3, 6]]);
  assert.equal(calls[2]!.model, "gemini-4-hydrogen");
});

test("an interrupted call (status 6) with usage is a call of its own, marked in its row; one without usable metadata is skipped without stopping the turn", async () => {
  const db = conversation();
  db.create();
  const { w, calls, warnings } = watch(db.file, true);
  db.call(100);
  db.call(21202, { status: 6 });
  db.call(7, { status: 6, bytes: Uint8Array.from([0xff, 0xff]) });
  db.call(30);
  assert.equal(w.poll(), true);
  assert.deepEqual(calls.map((c) => [c.n, c.input, c.interrupted === true]), [[1, 100, false], [2, 21202, true], [3, 30, false]]);
  assert.equal(warnings.length, 0);
  assert.equal(w.poll(), true);
  assert.equal(calls.length, 3, "an interrupted call is terminal: read once");
  const summary = await w.finish();
  assert.deepEqual(summary.sum, { input: 21332, cached: 0, output: 12 });
  const turn = { kind: "messages", source: "agy-gemini-4-neon", provider: "agy", stream: true } as const;
  assert.equal(callRecord(turn, calls[1]!, "x").note, "agy call 2 (step 1, interrupted)");
  assert.equal(callRecord(turn, calls[0]!, "y").note, "agy call 1 (step 0)");
  assert.deepEqual(callRecord(turn, calls[1]!, "x").usage, { input: 21202, cached: 0, output: 4 });
});

test("a row that is not the measured shape stops the watch for the turn; the calls before it stand", () => {
  const db = conversation();
  db.create();
  const { w, calls, warnings } = watch(db.file, true);
  db.call(5);
  w.poll();
  db.call(6, { bytes: Uint8Array.from([0xff, 0xff]) });
  db.call(7);
  assert.equal(w.poll(), false);
  assert.deepEqual(calls.map((c) => c.input), [5]);
  assert.match(w.unusable ?? "", /step 1/);
  assert.equal(warnings.length, 1);
  assert.equal(w.poll(), false, "not read again this turn");
});

test("a call that started well before the turn means the floor is wrong: nothing more is reported", () => {
  const db = conversation();
  db.create();
  const { w, calls } = watch(db.file, true, Date.now());
  db.call(5, { startMs: Date.now() - 60_000 });
  assert.equal(w.poll(), false);
  assert.equal(calls.length, 0);
});

test("calls are read while agy holds the database open, from its WAL; reading creates no file beside a closed one", () => {
  const db = conversation();
  db.create();
  const sides = (): string[] => fs.readdirSync(path.dirname(db.file)).filter((name) => name.startsWith(`${path.basename(db.file)}-`));
  assert.deepEqual(sides(), [], "agy closed it: no -wal, no -shm");
  const closed = watch(db.file, true);
  db.call(3);
  closed.w.poll();
  assert.deepEqual(closed.calls.map((c) => c.input), [3]);
  assert.deepEqual(sides(), [], "a read-only open would have left -wal and -shm behind");
  // agy working: its connection is open, the WAL holds rows not yet in the main file.
  const writer = new DatabaseSync(db.file);
  try {
    writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
    const open = watch(db.file, false);
    writer.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(1, genData("gemini-4-neon"));
    writer.prepare("INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)").run(1, metadata({ step: 1, gen: 1, input: 9, answer: 1, thoughts: 0, startMs: Date.now() - 200, endMs: Date.now() }));
    assert.ok(sides().includes(`${path.basename(db.file)}-wal`));
    open.w.poll();
    assert.deepEqual(open.calls.map((c) => [c.step, c.input]), [[1, 9]]);
  } finally {
    writer.close();
  }
});

test("a database that is not agy's schema is unusable from the start", () => {
  const file = path.join(root, `other-${++counter}.db`);
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE notes (x)");
  db.close();
  assert.match(watch(file, false).w.unusable ?? "", /not the measured format/);
});

test("the last read waits briefly for a call that finished as the answer arrived, only while the source works", async () => {
  const db = conversation();
  db.create();
  const { w, calls } = watch(db.file, true);
  db.call(5);
  w.poll();
  setTimeout(() => db.call(6), 50);
  const summary = await w.finish({ input: 11, cached: 0, output: 8 }, 6, 40);
  assert.deepEqual([summary.n, summary.sum.input], [2, 11]);
  assert.equal(calls.length, 2);
  // No call seen at all (no database for this session): one read, no waiting.
  const none = watch(path.join(root, "absent.db"), true);
  const t0 = Date.now();
  assert.equal((await none.w.finish({ input: 1, cached: 0, output: 1 }, 6, 200)).n, 0);
  assert.ok(Date.now() - t0 < 150);
});

test("the turn's own row keeps only what its calls missed", () => {
  assert.equal(remainder({ input: 120, cached: 120, output: 20 }, { input: 120, cached: 120, output: 20 }), undefined);
  assert.deepEqual(remainder({ input: 120, cached: 120, output: 20 }, { input: 100, cached: 0, output: 7 }), { input: 20, cached: 120, output: 13 });
  assert.deepEqual(remainder({ input: 10, cached: 0, output: 5 }, { input: 0, cached: 0, output: 0 }), { input: 10, cached: 0, output: 5 });
  assert.equal(remainder({ input: 1, cached: 0, output: 0 }, { input: 5, cached: 0, output: 0 }), undefined, "never below zero");
  assert.equal(remainder(undefined, { input: 5, cached: 0, output: 0 }), undefined);
});

// ---- The request log -------------------------------------------------------------------------

test("a turn's calls are counted once in the summary: the turn row adds no tokens and no request, and a fallback turn counts as before", () => {
  const log = new RequestLog(path.join(fs.mkdtempSync(path.join(root, "log-")), "requests.jsonl"));
  const now = Date.now();
  const turn: Omit<RequestRecord, "id" | "at" | "ms" | "status" | "ok"> = { kind: "messages", source: "agy-gemini-4-neon", target: "agy-gemini-4-neon", provider: "agy", stream: true, session: "s", conversation: "a".repeat(32), effort: "high" };
  const call = (n: number, input: number, cached: number, output: number, model = "gemini-4-neon"): AgyCall => ({ n, step: n, gen: n, model, input, cached, output, startMs: now - 5_000 + n * 1000, endMs: now - 4_500 + n * 1000 });
  log.add(callRecord(turn, call(1, 100, 0, 7), "c1"));
  log.add(callRecord(turn, call(2, 20, 120, 13, "gemini-4-hydrogen"), "c2"));
  log.add({ ...turn, id: "t1", at: new Date(now - 6_000).toISOString(), ms: 6_000, status: 200, ok: true, agentCalls: { n: 2, total: { input: 120, cached: 120, output: 20 } }, note: "agy 6s in=120 cached=120 out=20 calls=2" });
  let summary = log.summary(now - 60_000);
  assert.deepEqual([summary.total.count, summary.total.ok, summary.total.input, summary.total.cached, summary.total.output], [2, 2, 120, 120, 20]);
  assert.equal(summary.total.avgMs, 500, "the turn's 6 s do not sit beside its calls' time");
  assert.deepEqual(summary.models.map((m) => [m.model, m.count, m.input]).sort(), [["agy-gemini-4-hydrogen", 1, 20], ["agy-gemini-4-neon", 1, 100]].sort(), "the turn row lands on its model with nothing in it");
  // Conversation size: the latest call's prompt plus every output, as for any routed session.
  assert.equal(summary.total.conversationTokens, 140 + 20);
  // The hourly history agrees with the ring.
  const durable = log.usage(now - 3_600_000, now + 3_600_000);
  assert.deepEqual([durable.total.count, durable.total.input, durable.total.cached, durable.total.output], [2, 120, 120, 20]);
  // A turn whose calls could not be read keeps agy's totals on its own row and is one request.
  log.add({ ...turn, id: "t2", at: new Date(now - 1_000).toISOString(), ms: 1_000, status: 200, ok: true, usage: { input: 50, cached: 0, output: 5 } });
  // A turn that failed after a call is still a failed request, with no tokens of its own.
  log.add(callRecord(turn, call(3, 1, 0, 1), "c3"));
  log.add({ ...turn, id: "t3", at: new Date(now - 500).toISOString(), ms: 500, status: 502, ok: false, agentCalls: { n: 1, total: { input: 1, cached: 0, output: 1 } } });
  summary = log.summary(now - 60_000);
  assert.deepEqual([summary.total.count, summary.total.ok, summary.total.failed, summary.total.input, summary.total.output], [5, 4, 1, 171, 26]);
  const rows = log.list(10, { session: "s" });
  assert.equal(rows[0]!.id, "t3");
  assert.equal(rows.find((r) => r.id === "c2")!.note, "agy call 2 (step 2)");
  assert.equal(rows.find((r) => r.id === "c2")!.target, "agy-gemini-4-hydrogen");
});
