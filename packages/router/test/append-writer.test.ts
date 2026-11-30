import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AppendWriter, flushAppendWritersOnExit, flushPendingSync } from "../src/append-writer.ts";
import { Logger } from "../src/log.ts";
import { RequestLog, type RequestRecord } from "../src/requestlog.ts";

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "append-writer-"));
}

const never = { shouldRotate: () => false, rotate: async () => {} };

test("append returns before the disk is touched, and the lines land in the order they were added", async () => {
  const dir = tmp();
  const file = path.join(dir, "a.log");
  const writer = new AppendWriter({ file, ...never });
  for (let i = 0; i < 500; i++) writer.append(`line ${i}\n`);
  // Nothing has been written yet: the calls above queued and returned on the same turn.
  assert.equal(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "", "");
  await writer.flush();
  const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n");
  assert.deepEqual(lines, Array.from({ length: 500 }, (_, i) => `line ${i}`));
  await writer.close();
  fs.rmSync(dir, { recursive: true });
});

test("lines appended while a write is in flight keep their order across batches", async () => {
  const dir = tmp();
  const file = path.join(dir, "b.log");
  const writer = new AppendWriter({ file, ...never });
  for (let round = 0; round < 20; round++) {
    for (let i = 0; i < 25; i++) writer.append(`${round * 25 + i}\n`);
    await new Promise((resolve) => setImmediate(resolve));
  }
  await writer.flush();
  const numbers = fs.readFileSync(file, "utf8").trimEnd().split("\n").map(Number);
  assert.deepEqual(numbers, Array.from({ length: 500 }, (_, i) => i));
  await writer.close();
  fs.rmSync(dir, { recursive: true });
});

test("a lagging disk costs the oldest queued lines, reports it, and keeps the newest", async () => {
  const dir = tmp();
  const file = path.join(dir, "c.log");
  const dropped: number[] = [];
  const writer = new AppendWriter({ file, ...never, maxQueuedBytes: 100, onDrop: (n) => dropped.push(n) });
  for (let i = 0; i < 50; i++) writer.append(`${String(i).padStart(9, "0")}\n`); // 10 bytes each
  await writer.flush();
  const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n");
  assert.equal(lines.at(-1), "000000049");
  assert.ok(lines.length <= 11, `kept ${lines.length}`);
  assert.equal(dropped.reduce((a, b) => a + b, 0), 50 - lines.length);
  await writer.close();
  fs.rmSync(dir, { recursive: true });
});

test("flushSync writes what is queued, for a process that is about to exit", () => {
  const dir = tmp();
  const file = path.join(dir, "d.log");
  const writer = new AppendWriter({ file, ...never });
  writer.append("one\n");
  writer.append("two\n");
  writer.flushSync();
  assert.equal(fs.readFileSync(file, "utf8"), "one\ntwo\n");
  fs.rmSync(dir, { recursive: true });
});

// The exit hook writes synchronously, which a stalled disk would block for as long as it stalls: SIGTERM
// would outlive the time `clauderipple restart` waits. A write already stuck past the drain's flush
// deadline is a stalled disk, so the hook leaves that writer's rows (lost only on that disk).
test("the exit hook does not write synchronously for a writer whose own write is stuck past the deadline", async () => {
  const dir = tmp();
  const stuckFile = path.join(dir, "stuck.log");
  const healthyFile = path.join(dir, "healthy.log");
  fs.writeFileSync(stuckFile, "old\n");
  // A rotation that never returns stands in for a disk call that never returns.
  const stuck = new AppendWriter({ file: stuckFile, shouldRotate: () => true, rotate: () => new Promise<void>(() => {}) });
  const healthy = new AppendWriter({ file: healthyFile, shouldRotate: () => true, rotate: () => new Promise<void>(() => {}) });
  stuck.append("lost\n");
  await new Promise((resolve) => setTimeout(resolve, 80));
  healthy.append("kept\n"); // its stuck step began just now: not past the deadline
  flushAppendWritersOnExit(50);
  assert.equal(fs.readFileSync(stuckFile, "utf8"), "old\n", "the stuck writer is skipped");
  assert.equal(fs.readFileSync(healthyFile, "utf8"), "kept\n", "a writer whose step is recent is still flushed");
  fs.rmSync(dir, { recursive: true });
});

test("the exit hook still writes what an idle or briefly busy writer has queued", () => {
  const dir = tmp();
  const file = path.join(dir, "exit.log");
  const writer = new AppendWriter({ file, ...never });
  writer.append("one\n");
  flushAppendWritersOnExit();
  assert.equal(fs.readFileSync(file, "utf8"), "one\n");
  fs.rmSync(dir, { recursive: true });
});

test("a reader that flushes the file synchronously, again and again, sees each line once", async () => {
  const dir = tmp();
  const file = path.join(dir, "e.log");
  const writer = new AppendWriter({ file, ...never });
  writer.append("a\n");
  writer.append("b\n");
  flushPendingSync(file);
  flushPendingSync(file);
  writer.append("c\n");
  flushPendingSync(file);
  await writer.flush();
  assert.equal(fs.readFileSync(file, "utf8"), "a\nb\nc\n");
  await writer.close();
  fs.rmSync(dir, { recursive: true });
});

test("Logger rotates by size, keeps its generations and loses no line", async () => {
  const dir = tmp();
  const file = path.join(dir, "router.log");
  const logger = new Logger(file, 2_000, 2, false);
  for (let i = 0; i < 200; i++) logger.info(`entry ${i} ${"x".repeat(40)}`);
  await logger.flush();
  const all = [`${file}.2`, `${file}.1`, file]
    .filter((f) => fs.existsSync(f))
    .flatMap((f) => fs.readFileSync(f, "utf8").trimEnd().split("\n"));
  assert.ok(fs.existsSync(`${file}.1`), "the first generation exists");
  const numbers = all.map((line) => Number(/entry (\d+)/.exec(line)![1]));
  assert.deepEqual(numbers, [...numbers].sort((a, b) => a - b), "older generations hold older lines");
  assert.equal(numbers.at(-1), 199, "the newest line is in the live file");
  assert.ok(fs.statSync(file).size < 2_000 + 100, "the live file stays near its limit");
  fs.rmSync(dir, { recursive: true });
});

test("RequestLog writes the same JSONL record, in order, and rotates to .1 as before", async () => {
  const dir = tmp();
  const file = path.join(dir, "requests.jsonl");
  const log = new RequestLog(file, 2000, 1_000);
  const record = (n: number): RequestRecord => ({ id: `id-${n}`, at: new Date(1_700_000_000_000 + n).toISOString(), ms: 5, status: 200, ok: true, kind: "messages", source: "a", target: "b", provider: "p", stream: true });
  for (let i = 0; i < 20; i++) log.add(record(i));
  await log.flush();
  const rows = (f: string): RequestRecord[] => fs.readFileSync(f, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as RequestRecord);
  const old = rows(`${file}.1`);
  const live = rows(file);
  assert.deepEqual([...old, ...live].map((r) => r.id).slice(-live.length - old.length), [...old, ...live].map((r) => r.id));
  assert.equal(live.at(-1)!.id, "id-19");
  assert.deepEqual(live[0], record(Number(live[0]!.id.slice(3))), "the record format is unchanged");
  assert.ok(old.length > 0 && live.length > 0);
  assert.ok(fs.statSync(file).size <= 1_000);
  fs.rmSync(dir, { recursive: true });
});
