// The Antigravity agent's own model calls, read from agy's conversation database, so a turn is logged
// as one request-log row per model call like any other model (ARCHITECTURE §4d-iii, "Model calls").
//
// agy answers a Claude Code turn with one PromptResponse whose usage is the sum over every model call
// of its own agent loop. Each call ("generation") is a row of agy's conversation database (measured
// 2026-12-09, agy 1.5.27; an undocumented format, read-only here):
//   ~/.gemini/antigravity-cli/conversations/<agy session id>.db   SQLite, WAL, written as agy works
//   steps(idx, step_type, status, metadata, …)   step_type 15 = one model call, status 3 = finished,
//     6 = interrupted (5 of 321 calls in 50 real databases, 2026-12-09, all with usage; 2 = running)
//     metadata (protobuf): 1 = start {1: seconds, 2: nanos}, 7 = end (same shape),
//       9 = usage {2: input (uncached), 5: cache read, 3: output (= 9 thinking-less output + 10 thoughts)},
//       20 = {2: this step's idx, 3: its gen_metadata idx}
//   gen_metadata(idx, data)   data 1 → 19 = the model id ("gemini-4-neon")
// For all 29 turns of one session the sum of a turn's calls equalled that turn's PromptResponse usage
// exactly. proto3 leaves a zero field out, so an absent count is 0; a finished call whose message
// lacks its usage or a timestamp, or whose output is not output + thoughts, means the format is not
// the one measured: the source is not used for the rest of that turn, and the turn's own row keeps
// whatever the calls did not account for (the adapter's fallback).
//
// Only the router's own agy sessions are read, never written: the database is opened read-only per
// read and closed at once, and no file is ever created beside it (`open`).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { RequestRecord, RequestUsage } from "../../requestlog.ts";
import { AGY_MODEL_PREFIX } from "./models.ts";

/** One finished model call of agy's agent loop. */
export type AgyGeneration = {
  /** agy's step index (`steps.idx`). */
  step: number;
  /** Its `gen_metadata` index. */
  gen: number;
  model: string;
  input: number;
  cached: number;
  output: number;
  startMs: number;
  endMs: number;
  /** The call was interrupted (status 6) rather than finished (status 3). */
  interrupted?: true;
};

/** Where agy keeps its conversations for this user. */
export function agyConversationsDir(home: string = os.homedir()): string {
  return path.join(home, ".gemini", "antigravity-cli", "conversations");
}

/** One agy session's database: its file is named after the session id agy reports over ACP. */
export function agyConversationDb(dir: string, sessionId: string): string | null {
  // The id comes from agy; it must name a file in the folder and nothing else.
  return /^[A-Za-z0-9_-]{1,128}$/.test(sessionId) ? path.join(dir, `${sessionId}.db`) : null;
}

// ---- A minimal protobuf reader: varints and length-delimited fields only -------------------------

type Fields = Map<number, (number | Uint8Array)[]>;

/** The fields of one protobuf message, or null when the bytes are not one. Fixed-width fields are skipped. */
export function protoFields(bytes: Uint8Array): Fields | null {
  const fields: Fields = new Map();
  let at = 0;
  const varint = (): number | null => {
    let value = 0;
    let scale = 1;
    for (let i = 0; i < 10; i++) {
      if (at >= bytes.length) return null;
      const byte = bytes[at++]!;
      value += (byte & 0x7f) * scale;
      if (!(byte & 0x80)) return Number.isSafeInteger(value) ? value : null;
      scale *= 128;
    }
    return null;
  };
  while (at < bytes.length) {
    const key = varint();
    if (key === null) return null;
    const field = Math.floor(key / 8);
    const wire = key % 8;
    if (field < 1) return null;
    let value: number | Uint8Array;
    if (wire === 0) {
      const n = varint();
      if (n === null) return null;
      value = n;
    } else if (wire === 2) {
      const length = varint();
      if (length === null || at + length > bytes.length) return null;
      value = bytes.subarray(at, at + length);
      at += length;
    } else if (wire === 1 || wire === 5) {
      at += wire === 1 ? 8 : 4;
      if (at > bytes.length) return null;
      continue;
    } else return null; // groups (3, 4) and unknown wire types are not this format
    const list = fields.get(field);
    if (list) list.push(value);
    else fields.set(field, [value]);
  }
  return fields;
}

/** The last occurrence of a field as a number: absent is proto3's zero, a message where a number belongs is a mismatch. */
function count(fields: Fields, field: number): number | null {
  const value = fields.get(field)?.at(-1);
  if (value === undefined) return 0;
  return typeof value === "number" ? value : null;
}

/** The last occurrence of a field as a sub-message; undefined when absent, null when it is not one. */
function message(fields: Fields, field: number): Fields | undefined | null {
  const value = fields.get(field)?.at(-1);
  if (value === undefined) return undefined;
  return typeof value === "number" ? null : protoFields(value);
}

function timestampMs(fields: Fields, field: number): number | null {
  const stamp = message(fields, field);
  if (!stamp) return null;
  const seconds = count(stamp, 1);
  const nanos = count(stamp, 2);
  if (seconds === null || nanos === null || seconds <= 0) return null;
  return seconds * 1000 + Math.floor(nanos / 1_000_000);
}

/** A finished call's step metadata without its model; null when it is not the measured shape. */
export type StepUsage = Omit<AgyGeneration, "model" | "interrupted">;

export function decodeStepMetadata(step: number, bytes: Uint8Array): StepUsage | null {
  const top = protoFields(bytes);
  if (!top) return null;
  const usage = message(top, 9);
  const ids = message(top, 20);
  if (!usage || !ids) return null;
  const startMs = timestampMs(top, 1);
  const endMs = timestampMs(top, 7);
  const input = count(usage, 2);
  const cached = count(usage, 5);
  const output = count(usage, 3);
  const plain = count(usage, 9);
  const thoughts = count(usage, 10);
  const own = count(ids, 2);
  const gen = count(ids, 3);
  if (startMs === null || endMs === null || endMs < startMs) return null;
  if (input === null || cached === null || output === null || plain === null || thoughts === null || own === null || gen === null) return null;
  // The measured invariant: output is the answer's tokens plus the thoughts'. A row that breaks it
  // reads its numbers from fields that mean something else now.
  if (output !== plain + thoughts || own !== step) return null;
  if (input + cached + output <= 0) return null;
  return { step, gen, input, cached, output, startMs, endMs };
}

export function decodeGenModel(bytes: Uint8Array): string | null {
  const top = protoFields(bytes);
  const inner = top ? message(top, 1) : null;
  const value = inner?.get(19)?.at(-1);
  if (!(value instanceof Uint8Array)) return null;
  const model = Buffer.from(value).toString("utf8");
  return /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model) ? model : null;
}

// ---- Reading a session's calls -------------------------------------------------------------------

/**
 * SQLite's own transient refusals (busy, locked, an I/O hiccup, can't open yet, WAL protocol): read
 * again later. A page that reads as corrupt is one too: an immutable read can catch agy opening and
 * writing the file between the check for its WAL and the read.
 */
const TRANSIENT = new Set([5, 6, 10, 11, 14, 15]);

/** A read that could not happen now; anything else thrown means the database is not the measured one. */
class Transient extends Error {}

/**
 * The database, read-only and creating nothing beside it. A read-only SQLite connection to a WAL
 * database still creates its `-wal` and `-shm` files when they are missing, and leaves them (measured
 * 2026-12-09). While agy has the database open both exist, and a reader takes part in their shared
 * locks as any reader does; with neither there, nobody is writing, and the file is read as immutable
 * (no lock, no side file). One without the other is agy opening or closing it: read again later.
 */
function open(file: string): DatabaseSync {
  const wal = fs.existsSync(`${file}-wal`);
  const shm = fs.existsSync(`${file}-shm`);
  if (wal !== shm) throw new Transient("the database's WAL files are changing");
  let target: string | URL = file;
  if (!wal) {
    target = pathToFileURL(file);
    target.searchParams.set("immutable", "1");
  }
  try {
    return new DatabaseSync(target, { readOnly: true, timeout: 250 });
  } catch (error) {
    throw new Transient(String((error as Error).message));
  }
}

function sqliteFailure(error: unknown): Error {
  const code = (error as { errcode?: unknown }).errcode;
  if (typeof code === "number" && TRANSIENT.has(code & 0xff)) return new Transient(String((error as Error).message));
  return error instanceof Error ? error : new Error(String(error));
}

/** The highest step index in the database, -1 for none. Throws `Transient` or a format error. */
function highestStep(file: string): number {
  const db = open(file);
  try {
    const row = db.prepare("SELECT MAX(idx) AS top FROM steps").get() as { top?: unknown } | undefined;
    const top = row?.top;
    if (top === null || top === undefined) return -1;
    if (typeof top !== "number" || !Number.isSafeInteger(top)) throw new Error("steps.idx is not an integer");
    return top;
  } catch (error) {
    throw sqliteFailure(error);
  } finally {
    db.close();
  }
}

/** The calls read, and why reading stopped when a row was not the measured shape (the calls before it stand). */
type Read = { generations: AgyGeneration[]; unusable?: string };

/**
 * Finished calls after `floor` that are not in `seen`, in step order. A call whose model row is not
 * written yet, or that is not finished, is left for a later read.
 */
function readCalls(file: string, floor: number, seen: ReadonlySet<number>): Read {
  const db = open(file);
  const generations: AgyGeneration[] = [];
  try {
    const rows = db.prepare("SELECT idx, status, metadata FROM steps WHERE step_type = 15 AND idx > ? ORDER BY idx").all(floor) as { idx: unknown; status: unknown; metadata: unknown }[];
    const model = db.prepare("SELECT data FROM gen_metadata WHERE idx = ?");
    for (const row of rows) {
      if (typeof row.idx !== "number" || seen.has(row.idx)) continue;
      // 3 = finished; 6 = interrupted (a cancelled or failed call): terminal too, and agy still
      // measured what it spent. Anything else (running, not started) is left for a later read.
      if (row.status !== 3 && row.status !== 6) continue;
      const interrupted = row.status === 6;
      // An interrupted call may have been cut before its usage or end time was written: that is no
      // token count to account for, not a sign the format changed, so it is skipped without
      // stopping the turn's reading (what it spent, if anything, stays on the turn's own row).
      if (!(row.metadata instanceof Uint8Array)) {
        if (interrupted) continue;
        return { generations, unusable: `step ${row.idx} has no metadata` };
      }
      const usage = decodeStepMetadata(row.idx, row.metadata);
      if (!usage) {
        if (interrupted) continue;
        return { generations, unusable: `step ${row.idx} is not the measured shape` };
      }
      const data = (model.get(usage.gen) as { data?: unknown } | undefined)?.data;
      if (data === undefined) continue;
      const name = data instanceof Uint8Array ? decodeGenModel(data) : null;
      if (!name) return { generations, unusable: `gen_metadata ${usage.gen} names no model` };
      generations.push({ ...usage, model: name, ...(interrupted ? { interrupted: true as const } : {}) });
    }
    return { generations };
  } catch (error) {
    const failure = sqliteFailure(error);
    if (failure instanceof Transient) throw failure;
    return { generations: [], unusable: failure.message.slice(0, 200) };
  } finally {
    db.close();
  }
}

// ---- agy's own compaction summary ---------------------------------------------------------------
//
// agy's `/compact` (agy 1.5.27 over ACP, measured 2026-12-10 on Gemini 4 Hydrogen) streams no text but
// writes one step when it is done: `step_type` 23, status 3, whose `step_payload` holds under field 30
// the summary agy wrote of its conversation (30.5: text from "<summary>" to "</summary>") and the
// person's requests agy keeps beside it (30.30, repeated, oldest first, each a message whose field 1
// is the request's text; the `/compact` itself is the last). agy goes on from those two.

/** What agy's `/compact` left: its summary and the requests it kept, oldest first. */
export type AgyCheckpoint = { summary: string; requests: string[] };

/** The highest step index of a session's database (-1 for none); undefined when it cannot be read now. */
export function agyLastStep(file: string): number | undefined {
  try {
    return highestStep(file);
  } catch {
    return undefined;
  }
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** A protobuf string field as text; null when it is absent or not UTF-8. */
function textField(fields: Fields, field: number): string | null {
  const value = fields.get(field)?.at(-1);
  if (!(value instanceof Uint8Array)) return null;
  try {
    return utf8.decode(value);
  } catch {
    return null;
  }
}

/** A compaction step's payload, decoded; a string says why it is not the measured shape. */
export function decodeCheckpoint(bytes: Uint8Array): AgyCheckpoint | string {
  const top = protoFields(bytes);
  const step = top ? message(top, 30) : null;
  if (!step) return "its payload has no compaction";
  const summary = textField(step, 5)?.trim();
  if (!summary) return "its summary is empty";
  if (!summary.startsWith("<summary>") || !summary.endsWith("</summary>")) return "its summary is not one <summary> block";
  const requests: string[] = [];
  for (const entry of step.get(30) ?? []) {
    const fields = typeof entry === "number" ? null : protoFields(entry);
    const text = fields ? textField(fields, 1) : null;
    if (text === null) return "a kept request is not text";
    requests.push(text);
  }
  return { summary, requests };
}

const NO_STEP = "no compaction step was written";
const UNFINISHED = "its compaction step is not finished";

/** The newest finished compaction step after step `after`; a string says why there is none to read. */
function readCheckpoint(file: string, after: number): AgyCheckpoint | string {
  const db = open(file);
  try {
    const row = db.prepare("SELECT idx, status, step_payload FROM steps WHERE step_type = 23 AND idx > ? ORDER BY idx DESC LIMIT 1").get(after) as { status: unknown; step_payload: unknown } | undefined;
    if (!row) return NO_STEP;
    if (row.status !== 3) return `${UNFINISHED} (status ${String(row.status)})`;
    if (!(row.step_payload instanceof Uint8Array)) return "its compaction step has no payload";
    return decodeCheckpoint(row.step_payload);
  } catch (error) {
    throw sqliteFailure(error);
  } finally {
    db.close();
  }
}

/**
 * agy's summary from the `/compact` it just answered: the compaction step written after step `after`.
 * A read SQLite refuses for now, or a step not there yet, is tried again until `waitMs` has passed; a
 * string then says why there is none.
 */
export async function agyCheckpoint(file: string, after: number, waitMs = 2_000, pollMs = 100): Promise<AgyCheckpoint | string> {
  const until = Date.now() + waitMs;
  for (;;) {
    let why: string;
    try {
      const read = readCheckpoint(file, after);
      if (typeof read !== "string" || (read !== NO_STEP && !read.startsWith(UNFINISHED))) return read;
      why = read;
    } catch (error) {
      if (!(error instanceof Transient)) return String((error as Error).message).slice(0, 200);
      why = `the database could not be read (${error.message.slice(0, 120)})`;
    }
    if (Date.now() >= until) return why;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/** One call as the turn reports it: its place in the turn (1-based). */
export type AgyCall = AgyGeneration & { n: number };

export type CallWatchOptions = {
  /** The session's database file. */
  file: string;
  /** agy opened this session for this turn: a database that does not exist yet starts empty. */
  fresh: boolean;
  /** When the prompt went out: a call that started well before it is not this turn's. */
  startedAt: number;
  pollMs: number;
  onCall: (call: AgyCall) => void;
  warn?: (message: string) => void;
};

export type CallSummary = { n: number; sum: RequestUsage; unusable?: string };

/** How far before the prompt a call's clock may read and still be this turn's (agy's stamps vs ours). */
const CLOCK_SLACK_MS = 5_000;

/**
 * Watches one turn's model calls: the floor is read when the watch is made (just before the prompt),
 * then the database is read every `pollMs` and once more at the end, and each new finished call is
 * reported once, in order. The first sign the format is not the measured one stops it for the turn.
 */
export class AgyCallWatch {
  private readonly opts: CallWatchOptions;
  private floor = -1;
  private readonly seen = new Set<number>();
  private timer: NodeJS.Timeout | undefined;
  private n = 0;
  private readonly sum: RequestUsage = { input: 0, cached: 0, output: 0 };
  unusable: string | undefined;

  constructor(opts: CallWatchOptions) {
    this.opts = opts;
    if (!fs.existsSync(opts.file)) {
      // A continued session's database must already exist: one that appears later would hold the
      // session's whole history, which a floor of -1 would take for this turn's calls.
      if (!opts.fresh) this.unusable = "the session's database is not there";
      return;
    }
    try {
      this.floor = highestStep(opts.file);
    } catch (error) {
      this.unusable = `${error instanceof Transient ? "the database could not be read" : "not the measured format"} at the turn's start`;
    }
  }

  start(): void {
    if (this.unusable || this.timer) return;
    this.timer = setInterval(() => this.poll(), this.opts.pollMs);
    this.timer.unref?.();
  }

  /** Reads what is new; false when the source is not usable any more. */
  poll(): boolean {
    if (this.unusable) return false;
    if (!fs.existsSync(this.opts.file)) return true;
    let read: Read;
    try {
      read = readCalls(this.opts.file, this.floor, this.seen);
    } catch {
      return true; // busy or locked now; the next read tries again
    }
    for (const call of read.generations) {
      if (call.startMs < this.opts.startedAt - CLOCK_SLACK_MS) {
        this.disable(`step ${call.step} started before the turn`);
        return false;
      }
      this.seen.add(call.step);
      this.n++;
      this.sum.input += call.input;
      this.sum.cached += call.cached;
      this.sum.output += call.output;
      try {
        this.opts.onCall({ ...call, n: this.n });
      } catch { /* a writer that throws must not stop the turn */ }
    }
    if (read.unusable !== undefined) {
      this.disable(read.unusable);
      return false;
    }
    return true;
  }

  /**
   * The last read after the turn ended. When agy reported the turn's totals and the calls read so far
   * (some, so the source works) fall short, a call finishing as the answer arrived may not be readable
   * yet: read again a few times, briefly.
   */
  async finish(expected?: RequestUsage, attempts = 4, gapMs = 150): Promise<CallSummary> {
    clearInterval(this.timer);
    this.timer = undefined;
    for (let i = 0; i < attempts; i++) {
      if (!this.poll()) break;
      if (!expected || this.n === 0 || !short(this.sum, expected)) break;
      if (i < attempts - 1) await new Promise((resolve) => setTimeout(resolve, gapMs));
    }
    return { n: this.n, sum: { ...this.sum }, ...(this.unusable ? { unusable: this.unusable } : {}) };
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private disable(reason: string): void {
    this.unusable = reason;
    this.stop();
    this.opts.warn?.(`agy calls: ${reason}; this turn's remaining usage stays on its own row`);
  }
}

function short(sum: RequestUsage, expected: RequestUsage): boolean {
  return sum.input < expected.input || sum.cached < expected.cached || sum.output < expected.output;
}

/**
 * One of agy's model calls as a request-log row: the turn's session, conversation, agent, source,
 * effort and stream, answered by the model agy used for it (under this connection's `agy-` id, as the
 * turn's own row names its model), with that call's tokens and time.
 */
export function callRecord(turn: Pick<RequestRecord, "kind" | "source" | "provider" | "stream" | "effort" | "purpose" | "session" | "conversation" | "subagent">, call: AgyCall, id: string): RequestRecord {
  return {
    id,
    at: new Date(call.startMs).toISOString(),
    ms: Math.max(0, call.endMs - call.startMs),
    // An interrupted call (agy's status 6, a cancelled turn) is no success: recorded as a cancelled
    // request is elsewhere (status 0, failed), its tokens kept, since they were spent.
    status: call.interrupted ? 0 : 200,
    ok: !call.interrupted,
    kind: turn.kind,
    source: turn.source,
    target: `${AGY_MODEL_PREFIX}${call.model}`,
    provider: turn.provider,
    stream: turn.stream,
    ...(turn.effort !== undefined ? { effort: turn.effort } : {}),
    ...(turn.purpose !== undefined ? { purpose: turn.purpose } : {}),
    ...(turn.session !== undefined ? { session: turn.session } : {}),
    ...(turn.conversation !== undefined ? { conversation: turn.conversation } : {}),
    ...(turn.subagent ? { subagent: true as const } : {}),
    usage: { input: call.input, cached: call.cached, output: call.output },
    note: `agy call ${call.n} (step ${call.step}${call.interrupted ? ", interrupted" : ""})`,
  };
}

/** What the turn's own row still carries once its calls have rows: agy's totals less theirs, never below zero. */
export function remainder(total: RequestUsage | undefined, calls: RequestUsage): RequestUsage | undefined {
  if (!total) return undefined;
  const left = { input: Math.max(0, total.input - calls.input), cached: Math.max(0, total.cached - calls.cached), output: Math.max(0, total.output - calls.output) };
  return left.input + left.cached + left.output > 0 ? left : undefined;
}
