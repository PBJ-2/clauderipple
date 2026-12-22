import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, fstatSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { readJson, writeFileAtomic, writeFileAtomicAsync } from "./fsutil.ts";
import { FRAME_CAP, INLINE_CAP } from "./protocol.ts";
import { changeCount, toolInput } from "./tool-details.ts";
import { workerLabelFor } from "./worker-labels.ts";
import type { BlobRef, EventBody, SessionEvent, SessionFile, Text } from "./protocol.ts";

export interface EventLogOptions {
  dir: string;
  segmentBytes?: number;
  now?: () => number;
  /** Transcript-line entries kept for dedupe; a test seam, normally `EventLog.LINE_CAP`. */
  lineCap?: number;
}

const LINE_CAP = 64 * 1024;
const PAGE_CAP = FRAME_CAP - 4096;
/** A `src` the host recorded itself (a prompt it sent over Remote Control, by the uuid the app will
 * echo): any transcript line carrying that uuid is that same message, whatever its content (#126). */
const HOST_LINE = -1;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * One log file. Only the newest segment keeps a handle open (it is the one appended to); an older one
 * is read through a process-wide handful of handles (`sealedHandle`), so a host with hundreds of
 * session logs holds hundreds of handles, not thousands. `rows` are what the newest segment's
 * events contributed to the index, kept to write its sidecar (`events-N.idx`) when it is sealed.
 */
interface Segment { fd: number; bytes: number; number: number; file: string; rows: Row[] | null }
/** What one event adds to the index: [offset, length, kind, msg, refKey, refused, src, srcHash, streamed, desktopLive].
 * The optional flags mark streamed thinking and progress for opted-in phones only (including a retry’s
 * empty final). Older rows have 8 or 9 elements. Skip gated entries before any disk read or page budget. */
type Row = [number, number, EventBody["kind"], string | null, string | null, 0 | 1, string | null, number | null, (0 | 1)?, 1?];
const SIDECAR_VERSION = 1;
/** Handles on sealed segments, least recently read first. */
const SEALED_HANDLES = 48;
const sealedHandles = new Map<Segment, number>();
function sealedHandle(segment: Segment): number {
  if (segment.fd >= 0) return segment.fd;
  const known = sealedHandles.get(segment);
  if (known !== undefined) { sealedHandles.delete(segment); sealedHandles.set(segment, known); return known; }
  const fd = openSync(segment.file, "r");
  sealedHandles.set(segment, fd);
  while (sealedHandles.size > SEALED_HANDLES) {
    const [oldest, handle] = sealedHandles.entries().next().value!;
    sealedHandles.delete(oldest);
    closeSync(handle);
  }
  return fd;
}
function releaseSegment(segment: Segment): void {
  if (segment.fd >= 0) { closeSync(segment.fd); segment.fd = -1; return; }
  const handle = sealedHandles.get(segment);
  if (handle !== undefined) { sealedHandles.delete(segment); closeSync(handle); }
}
interface Entry { seq: number; segment: Segment; offset: number; length: number; kind: EventBody["kind"]; msg?: string; streamed?: true; desktopLive?: true }

/** Whether an event lists a file that was not delivered, on the message or on one of its tool calls. */
export function hasRefusedFile(event: EventBody): boolean {
  if (event.kind !== "assistant" && event.kind !== "tool_result") return false;
  const refused = (files?: readonly SessionFile[]): boolean => !!files?.some(file => file.status !== "ready");
  return refused(event.files) || (event.kind === "assistant" && event.tools.some(tool => refused(tool.files)));
}

/** The files an event list holds as delivered, on a message, a tool call or a tool result. */
export function deliveredFiles(bodies: readonly EventBody[]): SessionFile[] {
  return bodies.flatMap(next => next.kind === "tool_result" ? next.files ?? [] : next.kind === "assistant" ? [...next.files ?? [], ...next.tools.flatMap(tool => tool.files ?? [])] : []).filter(file => file.status === "ready");
}

/** Content-addressed within one epoch: the id the log stores an image's bytes under (`EventLog.image`). */
export function imageBlobId(epoch: string, base64: string): string {
  const hash = createHash("sha256").update(epoch).update("\0").update(base64).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}

function serialized(event: SessionEvent): string { return JSON.stringify(event) + "\n"; }

function fitLine(event: SessionEvent): string {
  let line = serialized(event);
  if (Buffer.byteLength(line) <= LINE_CAP) return line;
  // Only display strings are lossy: text, input, summary, description, title,
  // error, detail, reason and blob previews. Routing/identity fields stay intact.
  const fields = new Set(["text", "input", "summary", "description", "title", "error", "detail", "reason", "preview"]);
  const candidates: { object: Record<string, unknown>; key: string; text: string }[] = [];
  function collect(value: unknown): void {
    if (Array.isArray(value)) { for (const child of value) collect(child); return; }
    if (value === null || typeof value !== "object") return;
    const object = value as Record<string, unknown>;
    for (const [key, child] of Object.entries(object)) {
      if (typeof child === "string" && fields.has(key) && child.length > 1) candidates.push({ object, key, text: child });
      else if (typeof child === "object") collect(child);
    }
  }
  collect(event);
  candidates.sort((a, b) => Buffer.byteLength(JSON.stringify(b.text)) - Buffer.byteLength(JSON.stringify(a.text)));
  for (const { object, key, text } of candidates) {
    object[key] = "…";
    line = serialized(event);
    if (Buffer.byteLength(line) > LINE_CAP) continue;
    let low = 0;
    let high = text.length - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      object[key] = prefix(text, mid) + "…";
      if (Buffer.byteLength(serialized(event)) <= LINE_CAP) low = mid;
      else high = mid - 1;
    }
    object[key] = prefix(text, low) + "…";
    return serialized(event);
  }
  throw new RangeError("Event structure exceeds 64 KiB even after truncating display strings");
}

function prefix(text: string, length: number): string {
  const last = text.charCodeAt(length - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? length - 1 : length);
}

/** The most characters of one streamed block a carried event holds. */
const LIVE_CARRY_CHARS = 8_000;

/** The most messages `turnEnd` reads back through. */
const TURN_END_READS = 64;

export class EventLog {
  readonly epoch: string;
  private dir: string;
  private segmentBytes: number;
  private now: () => number;
  private lineCap: number;
  private entries: Entry[] = [];
  private segments: Segment[] = [];
  private finalized = new Set<string>();
  /** A transcript can lag behind the start of the next block. Rebuilt from the index on reopen. */
  private pendingText = new Map<string, number>();
  private latestProgress = 0;
  /** Keys of thinking blocks whose final (a thinking line, or the narration it became) is in the log: their streamed deltas are redundant. */
  private finalizedThinking = new Set<string>();
  private closed = false;
  /** Transcript line uuid → fingerprints of every version of it already converted (#126, 2026-11-05).
   * One uuid can legitimately be emitted twice (a partial line, then the completed one), and a
   * reconnect re-appends both, so remembering only the newest fingerprint made the older copy look
   * new. Rebuilt from the log on open, so the dedupe survives a host restart. Bounded per uuid and
   * overall: the cap counts uuids, and each keeps at most VERSIONS newest fingerprints. 20k uuids is
   * far beyond the largest re-appended block seen (about 1.3k lines), and an evicted uuid only means
   * a later copy of it is emitted as it would have been before this record existed. */
  private lines = new Map<string, number[]>();
  /** Timeline key of an assistant message or tool result → its newest entry, kept only while that
   * entry still lists a file that was not delivered (see `refusedEvents`). Rebuilt on open. */
  private refusedLatest = new Map<string, number>();
  /** Every tool call id whose result this log holds (see `hasResult`). Rebuilt on open from the same keys as `refusedLatest`. */
  private resultIds = new Set<string>();
  /** Original seq → the event as it reads now (see `substitute`). Loaded from `substitutes.jsonl`. */
  private substitutes = new Map<number, { event: SessionEvent; length: number }>();
  /** Seq of an appended restatement → the original it restates, and the inert event served in its place by
   * tail and older pages (see `restate`). Loaded from `substitutes.jsonl`. */
  private restatements = new Map<number, { of: number; inert: { event: SessionEvent; length: number } }>();
  private static readonly LINE_CAP = 20_000;
  /** Versions of one uuid kept: a partial and its completion, with room to spare. */
  private static readonly LINE_VERSIONS = 8;

  private constructor(opts: EventLogOptions, epoch: string) {
    this.dir = opts.dir;
    this.segmentBytes = opts.segmentBytes ?? 8 * 1024 * 1024;
    this.now = opts.now ?? Date.now;
    this.lineCap = opts.lineCap && opts.lineCap > 0 ? opts.lineCap : EventLog.LINE_CAP;
    this.epoch = epoch;
    if (!Number.isFinite(this.segmentBytes) || this.segmentBytes <= 0) throw new RangeError("segmentBytes must be positive");
  }

  static open(opts: EventLogOptions): EventLog {
    mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
    const names = readdirSync(opts.dir).filter(name => /^events-\d{6,}\.jsonl$/.test(name))
      .sort((a, b) => Number(a.slice(7, -6)) - Number(b.slice(7, -6)));
    const metaFile = join(opts.dir, "meta.json");
    let meta = readJson<{ epoch: string }>(metaFile);
    if (meta === null) {
      if (names.length) throw new Error("Event log has segments but no epoch");
      meta = { epoch: randomUUID() };
      writeFileAtomic(metaFile, JSON.stringify(meta));
    }
    if (typeof meta.epoch !== "string" || !UUID.test(meta.epoch)) throw new Error("Invalid event log epoch");
    const log = new EventLog(opts, meta.epoch);
    try {
      for (const [i, name] of names.entries()) log.scan(name, i === names.length - 1);
      if (!log.segments.length) log.newSegment();
      log.loadSubstitutes();
      return log;
    } catch (error) {
      log.close();
      throw error;
    }
  }

  get lastSeq(): number { return this.entries.length; }
  private lastLegacy = 0;
  /** A phone that cannot receive desktopLive events must not wait for them to reach the listed seq. */
  get legacyLastSeq(): number { return this.lastLegacy; }

  private newSegment(): Segment {
    const previous = this.segments.at(-1);
    if (previous) this.seal(previous);
    const number = (previous?.number ?? 0) + 1;
    const file = join(this.dir, `events-${String(number).padStart(6, "0")}.jsonl`);
    const segment: Segment = { fd: openSync(file, "ax+", 0o600), bytes: 0, number, file, rows: [] };
    this.segments.push(segment);
    return segment;
  }

  /** The segment is full: its index goes to a sidecar (so the next start does not parse it again) and its handle is let go. */
  private seal(segment: Segment): void {
    if (segment.rows) this.writeSidecar(segment, segment.rows);
    segment.rows = null;
    if (segment.fd >= 0) { closeSync(segment.fd); segment.fd = -1; }
  }

  private sidecarFile(segment: Segment): string { return segment.file.replace(/\.jsonl$/, ".idx"); }

  private writeSidecar(segment: Segment, rows: Row[]): void {
    try { writeFileAtomic(this.sidecarFile(segment), JSON.stringify({ v: SIDECAR_VERSION, size: segment.bytes, rows })); }
    catch { /* the sidecar is only a shortcut; the segment is parsed again next time */ }
  }

  /** The rows a sealed segment's sidecar holds, or null when it is missing, damaged, or not for this file as it is now. */
  private readSidecar(segment: Segment, size: number): Row[] | null {
    let parsed: { v?: unknown; size?: unknown; rows?: unknown };
    try { parsed = JSON.parse(readFileSync(this.sidecarFile(segment), "utf8")) as typeof parsed; } catch { return null; }
    if (parsed?.v !== SIDECAR_VERSION || parsed.size !== size || !Array.isArray(parsed.rows)) return null;
    let end = 0;
    for (const row of parsed.rows as unknown[]) {
      if (!Array.isArray(row) || (row.length !== 8 && row.length !== 9 && row.length !== 10) || row[0] !== end || typeof row[1] !== "number" || row[1] <= 0 || typeof row[2] !== "string") return null;
      end += row[1];
    }
    return end === size ? parsed.rows as Row[] : null;
  }

  private scan(name: string, last: boolean): void {
    const file = join(this.dir, name);
    if (!last) {
      // A sealed segment with a sidecar that matches it is indexed from that, without reading the segment.
      const segment: Segment = { fd: -1, bytes: statSync(file).size, number: Number(name.slice(7, -6)), file, rows: null };
      const rows = this.readSidecar(segment, segment.bytes);
      if (rows) {
        this.segments.push(segment);
        for (const row of rows) this.indexRow(row, segment);
        return;
      }
    }
    const data = readFileSync(file);
    const entries: { event: SessionEvent; offset: number; length: number }[] = [];
    let offset = 0;
    while (offset < data.length) {
      const end = data.indexOf(10, offset);
      if (end === -1) {
        if (!last) throw new Error(`Unterminated event in ${name}`);
        break;
      }
      let event: SessionEvent;
      try {
        event = JSON.parse(data.toString("utf8", offset, end)) as SessionEvent;
      } catch (error) {
        if (!last || end !== data.length - 1) throw error;
        break;
      }
      if (event === null || event.seq !== this.lastSeq + entries.length + 1 || typeof event.at !== "number" || typeof event.kind !== "string") {
        throw new Error(`Invalid event at ${name}:${offset}`);
      }
      entries.push({ event, offset, length: end + 1 - offset });
      offset = end + 1;
    }
    // Windows cannot truncate through an append-only handle, so repair before opening that handle.
    if (offset !== data.length) truncateSync(file, offset);
    // Only the newest segment keeps a handle (it is appended to); an older one is opened when read.
    const segment: Segment = { fd: last ? openSync(file, "a+", 0o600) : -1, bytes: offset, number: Number(name.slice(7, -6)), file, rows: last ? [] : null };
    this.segments.push(segment);
    const rows: Row[] = [];
    for (const entry of entries) rows.push(this.index(entry.event, segment, entry.offset, entry.length));
    if (!last) this.writeSidecar(segment, rows);
  }

  /** The row `event` adds to the index (see `indexRow`). */
  private rowOf(event: SessionEvent, offset: number, length: number): Row {
    // A thinking block is told apart by message and block (the timeline's `h<msg>:<block>`), as a message can hold several.
    const msg = event.kind === "assistant" || event.kind === "delta" ? event.msg : event.kind === "thinking" || event.kind === "narration" ? `${event.msg}:${event.block}` : null;
    // The timeline replaces an assistant message, and a tool's result, by these keys: a later event
    // with the same key is the current state, so only a key whose newest event still holds a refused
    // file is a candidate for repair.
    const key = event.kind === "assistant" ? `a${event.msg}` : event.kind === "tool_result" ? `r${event.toolUseId}` : null;
    const row: Row = [offset, length, event.kind, msg, key, key !== null && hasRefusedFile(event) ? 1 : 0, event.src ?? null, event.src ? (typeof event.srcHash === "number" ? event.srcHash : HOST_LINE) : null];
    if (event.kind === "thinking" && (event.delta || event.desktopLive)) {
      row.push(event.delta ? 1 : 0);
      if (event.desktopLive) row.push(1);
    }
    return row;
  }

  private index(event: SessionEvent, segment: Segment, offset: number, length: number): Row {
    const row = this.rowOf(event, offset, length);
    this.indexRow(row, segment);
    segment.rows?.push(row);
    return row;
  }

  private indexRow(row: Row, segment: Segment): void {
    const [offset, length, kind, msg, key, refused, src, srcHash, streamed, desktopLive] = row;
    const entry: Entry = { seq: this.entries.length + 1, segment, offset, length, kind };
    if (desktopLive) entry.desktopLive = true;
    else this.lastLegacy = entry.seq;
    if (msg !== null) {
      entry.msg = msg;
      if (kind === "delta" && !this.pendingText.has(msg) && !this.finalized.has(msg)) this.pendingText.set(msg, entry.seq);
      if (kind === "assistant") { this.finalized.add(msg); this.pendingText.delete(msg); }
      if (kind === "thinking" && streamed) this.latestProgress = entry.seq;
      if (kind === "thinking" || kind === "narration") {
        if (streamed) entry.streamed = true;
        else this.finalizedThinking.add(msg);
      }
    }
    if (key !== null) {
      if (kind === "tool_result") this.resultIds.add(key.slice(1));
      if (refused) this.refusedLatest.set(key, this.entries.length);
      else this.refusedLatest.delete(key);
    }
    // A missing fingerprint marks the uuid itself as shown (a prompt the host sent), matching any
    // line that carries it.
    if (src !== null && srcHash !== null) this.noteLine(src, srcHash);
    this.entries.push(entry);
  }

  /** Add one version of a transcript line to the in-memory index `lineSeen` reads. Re-set so the
   * most recently emitted line is the last to be evicted, and keep every version already emitted
   * for that uuid so a replay of any of them is recognised (#126). */
  private noteLine(src: string, hash: number): void {
    const versions = this.lines.get(src) ?? [];
    this.lines.delete(src);
    const next = versions.includes(hash) ? versions : [...versions, hash];
    while (next.length > EventLog.LINE_VERSIONS) next.shift();
    this.lines.set(src, next);
    while (this.lines.size > this.lineCap) this.lines.delete(this.lines.keys().next().value!);
  }

  /** Whether this transcript line was already shown in this log: any version of the same uuid with
   * this content, or a uuid the host itself sent. A fingerprint never seen under that uuid is a real
   * rewrite and must still emit (#126). */
  lineSeen(src: string, hash: number): boolean {
    this.assertOpen();
    const versions = this.lines.get(src);
    return versions !== undefined && (versions.includes(hash) || versions.includes(HOST_LINE));
  }

  /** Whether any version of the transcript line `src` was shown in this log. */
  hasLine(src: string): boolean {
    this.assertOpen();
    return this.lines.has(src);
  }

  /** Note a transcript line as already shown without writing an event: only the in-memory index
   * `lineSeen` reads is updated, so a copy re-appended later in this run is skipped. Nothing goes to
   * disk, so after a host restart that line is unknown again and may be emitted once more
   * (2026-11-05). */
  remember(src: string, hash: number): void {
    this.assertOpen();
    this.noteLine(src, hash);
  }

  /** The assistant messages and tool results whose newest event still lists a file the host did not
   * deliver (blocked, missing or too large), in log order. Answered from the index built on open:
   * only these events are read from disk. */
  refusedEvents(): SessionEvent[] {
    this.assertOpen();
    // The original as written, not as served: one that already has a substitute was repaired.
    return [...this.refusedLatest.values()].sort((a, b) => a - b).filter(i => !this.substitutes.has(i + 1)).map(i => this.readRaw(this.entries[i]!));
  }

  /** Whether the log holds a result for the tool call: answered from the index built on open, with no read from disk. */
  hasResult(toolUseId: string): boolean {
    this.assertOpen();
    return this.resultIds.has(toolUseId);
  }

  private substitutesFile(): string { return join(this.dir, "substitutes.jsonl"); }

  /** Read the sidecar of restated events. An entry that does not match the event at its seq (another
   * epoch's leftovers, a truncated log) is ignored, so a substitute can never change which message a
   * seq is. A torn last line (a crash while writing it) is cut off like a torn log line. */
  private loadSubstitutes(): void {
    let data: Buffer;
    try { data = readFileSync(this.substitutesFile()); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    const whole = data.lastIndexOf(10) + 1;
    if (whole !== data.length) truncateSync(this.substitutesFile(), whole);
    for (const text of data.toString("utf8", 0, whole).split("\n")) {
      if (!text) continue;
      let event: SessionEvent;
      try { event = JSON.parse(text) as SessionEvent; } catch { continue; }
      const marked = (event as unknown as { restates?: { seq?: unknown; of?: unknown; at?: unknown } } | null)?.restates;
      if (marked) {
        const { seq, of, at } = marked;
        if (typeof seq === "number" && typeof of === "number" && typeof at === "number" && this.restatesOriginal(seq, of)) this.restatements.set(seq, { of, inert: EventLog.inertEvent(seq, at) });
        continue;
      }
      const entry = this.entries[event?.seq - 1];
      if (!entry || entry.kind !== event.kind || (event.kind === "assistant" && entry.msg !== event.msg)) continue;
      this.substitutes.set(event.seq, { event, length: Buffer.byteLength(text) + 1 });
    }
  }

  /**
   * Record that the event at `seq` now reads as `body` (same seq and time). Every read that sends
   * events out (tail, older pages, catch-up) serves this instead of the stored line; the log files
   * themselves are never rewritten. Kept in a sidecar so it survives a restart.
   */
  substitute(seq: number, body: EventBody): void {
    this.assertOpen();
    const entry = this.entries[seq - 1];
    if (!entry) throw new RangeError("No event at that seq");
    if (body.kind !== entry.kind) throw new RangeError("A substitute must be the same kind of event");
    const event: SessionEvent = { ...structuredClone(body), seq, at: this.readRaw(entry).at };
    const line = fitLine(event);
    appendFileSync(this.substitutesFile(), line, { encoding: "utf8", mode: 0o600 });
    this.substitutes.set(seq, { event: JSON.parse(line) as SessionEvent, length: Buffer.byteLength(line) });
  }

  /** Whether the entries at `seq` and `of` can be a restatement and its original: `of` is earlier, and both
   * are the same message (assistant) or the same tool's result. A marker that fails this belongs to
   * some other log, or was written for an append that never happened. */
  private restatesOriginal(seq: number, of: number): boolean {
    const next = this.entries[seq - 1], old = this.entries[of - 1];
    if (!next || !old || of >= seq || next.kind !== old.kind) return false;
    if (next.kind === "assistant") return next.msg === old.msg;
    return next.kind === "tool_result" && (this.readRaw(next) as { toolUseId?: string }).toolUseId === (this.readRaw(old) as { toolUseId?: string }).toolUseId;
  }

  /** What tail and older pages serve for an appended restatement: an event no timeline can place, the
   * result of a call nobody made. A phone that never held the original must not show the restatement
   * as a new reply, and one that does hold the original gets the fixed copy at the original's seq. */
  private static inertEvent(seq: number, at: number): { event: SessionEvent; length: number } {
    const event: SessionEvent = { kind: "tool_result", toolUseId: `repair:${seq}`, ok: true, text: "", seq, at };
    return { event, length: Buffer.byteLength(JSON.stringify(event)) + 1 };
  }

  /**
   * Append `body` as the restatement of the event at `of` (same message or tool result, now fixed), at the
   * original's time. Catch-up and live pushes carry it as itself, so a phone that holds the original
   * replaces it in place; tail and older pages carry an inert event at its seq instead, because a phone
   * that starts from there does not hold the original and would show the restatement as a new reply.
   * The marker is written before the append and checked when read back (`restatesOriginal`), so a
   * restart never serves an unmarked restatement as itself. Returns the appended event.
   */
  restate(body: EventBody, of: number, at: number): SessionEvent {
    this.assertOpen();
    const seq = this.lastSeq + 1;
    if (!this.canRestate(body, of)) throw new RangeError("A restatement must be of the same message or tool result");
    appendFileSync(this.substitutesFile(), JSON.stringify({ restates: { seq, of, at } }) + "\n", { encoding: "utf8", mode: 0o600 });
    const event = this.append(body, at);
    this.restatements.set(seq, { of, inert: EventLog.inertEvent(seq, at) });
    return event;
  }

  private canRestate(body: EventBody, of: number): boolean {
    const old = this.entries[of - 1];
    if (!old || old.kind !== body.kind) return false;
    if (body.kind === "assistant") return old.msg === body.msg;
    return body.kind === "tool_result" && (this.readRaw(old) as { toolUseId?: string }).toolUseId === body.toolUseId;
  }

  /** The seq the newest `maxBytes` of events starts at, as `tail` would serve them (without reading them). */
  tailStart(maxBytes = PAGE_CAP): number {
    this.assertOpen();
    let bytes = 0;
    let first = this.entries.length + 1;
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const entry = this.entries[i]!;
      if (!this.visible(entry)) continue;
      const length = this.servedLength(entry, true);
      if (first <= this.entries.length && bytes + length > maxBytes) break;
      bytes += length;
      first = entry.seq;
    }
    return first;
  }

  /** `at` stands in for the clock when the event restates an older one (a repair keeps the time of the original). */
  append(body: EventBody, at?: number): SessionEvent {
    this.assertOpen();
    const event: SessionEvent = { ...structuredClone(body), seq: this.lastSeq + 1, at: at ?? this.now() };
    // A pinned worker's id is plumbing; the phone and the web UI show the label instead.
    if (event.kind === "subagent" && event.modelLabel === undefined) {
      const label = workerLabelFor(event.model);
      if (label) event.modelLabel = label;
    }
    const blobs: { id: string; text: string }[] = [];
    function externalize(text: Text): Text {
      if (typeof text !== "string" || text.length <= INLINE_CAP) return text;
      const id = randomUUID();
      blobs.push({ id, text });
      const ref: BlobRef = { blob: id, bytes: Buffer.byteLength(text), preview: prefix(text, 400) };
      return ref;
    }
    if (event.kind === "assistant") {
      const first = this.pendingText.get(event.msg);
      if (first !== undefined && first < this.latestProgress) event.streamedFrom = first;
      event.text = externalize(event.text);
      for (const tool of event.tools) {
        if (["Edit", "MultiEdit", "Write"].includes(tool.name) && !tool.changes) tool.changes = changeCount(tool.name, toolInput(tool.input));
        if (tool.input !== undefined) tool.input = externalize(tool.input);
      }
    } else if (event.kind === "tool_result" || event.kind === "thinking" || event.kind === "narration") event.text = externalize(event.text);
    else if (event.kind === "permission") event.input = externalize(event.input);
    const line = fitLine(event);
    for (const { id, text } of blobs) writeFileAtomic(join(this.dir, "blobs", `${id}.txt`), text);
    let segment = this.segments.at(-1)!;
    const length = Buffer.byteLength(line);
    if (segment.bytes > 0 && segment.bytes + length > this.segmentBytes) segment = this.newSegment();
    const offset = segment.bytes;
    try {
      writeFileSync(segment.fd, line, "utf8");
    } catch (error) {
      // Do not allow a partial failed append to poison the next event in this process.
      ftruncateSync(segment.fd, offset);
      throw error;
    }
    segment.bytes += length;
    this.index(event, segment, offset, length);
    return event;
  }

  private assertOpen(): void { if (this.closed) throw new Error("Event log is closed"); }
  private visible(entry: Entry): boolean {
    if (entry.streamed && entry.msg !== undefined) return !this.finalizedThinking.has(entry.msg);
    return entry.kind !== "delta" || entry.msg === undefined || !this.finalized.has(entry.msg);
  }

  /** The event as served: its substitute when one was recorded. Every outgoing read goes through here. */
  private read(entry: Entry): SessionEvent {
    return this.substitutes.get(entry.seq)?.event ?? this.readRaw(entry);
  }

  private readRaw(entry: Entry): SessionEvent {
    const buffer = Buffer.allocUnsafe(entry.length);
    let bytes = 0;
    while (bytes < buffer.length) {
      const n = readSync(sealedHandle(entry.segment), buffer, bytes, buffer.length - bytes, entry.offset + bytes);
      if (n === 0) throw new Error("Event log was truncated while open");
      bytes += n;
    }
    return JSON.parse(buffer.toString("utf8")) as SessionEvent;
  }

  /** How many bytes `entry` counts for in a page. A substitute is counted at its own size (it can be
   * longer than the line it stands for), an inert restatement at the size of the inert event. */
  private servedLength(entry: Entry, inert: boolean): number {
    return (inert ? this.restatements.get(entry.seq)?.inert.length : undefined) ?? this.substitutes.get(entry.seq)?.length ?? entry.length;
  }

  private serve(entry: Entry, inert: boolean): SessionEvent {
    return (inert ? this.restatements.get(entry.seq)?.inert.event : undefined) ?? this.read(entry);
  }

  /** `inert`: an appended restatement is served as an inert event (see `restate`), not as itself. */
  private page(start: number, direction: 1 | -1, maxBytes: number, inert: boolean, liveThinking: boolean): { events: SessionEvent[]; remaining: boolean } {
    this.assertOpen();
    if (Number.isNaN(maxBytes) || maxBytes < 0) throw new RangeError("maxBytes must be nonnegative");
    const events: SessionEvent[] = [];
    let bytes = 0;
    let remaining = false;
    for (let i = start; i >= 0 && i < this.entries.length; i += direction) {
      const entry = this.entries[i]!;
      if ((!liveThinking && entry.desktopLive) || !this.visible(entry)) continue;
      const length = this.servedLength(entry, inert);
      if (events.length && bytes + length > maxBytes) { remaining = true; break; }
      events.push(this.serve(entry, inert));
      bytes += length;
    }
    if (direction === -1) events.reverse();
    return { events, remaining };
  }

  /**
   * The events after `afterSeq`: a phone's catch-up, and what a live push sends. An appended restatement
   * comes as itself, which is how a phone holding the original gets the fix. The host's own readers
   * (queue, task and activity tracking) pass `restated: "inert"`: to them a restatement is not an answer.
   */
  readAfter(afterSeq: number, maxBytes = PAGE_CAP, restated: "real" | "inert" = "real", liveThinking = true): { events: SessionEvent[]; more: boolean } {
    const { events, remaining } = this.page(Math.max(0, Math.floor(afterSeq)), 1, maxBytes, restated === "inert", liveThinking);
    return { events, more: remaining };
  }

  /** The bytes `readAfter` would serve from `afterSeq` to the end, counted without reading; past `cap` it stops
   * counting and answers something over `cap` (a reconnect only asks whether the gap is small enough to replay). */
  bytesAfter(afterSeq: number, cap = Infinity, liveThinking = true): number {
    this.assertOpen();
    let bytes = 0;
    for (let i = Math.max(0, Math.floor(afterSeq)); i < this.entries.length; i++) {
      const entry = this.entries[i]!;
      if ((!liveThinking && entry.desktopLive) || !this.visible(entry)) continue;
      bytes += this.servedLength(entry, false);
      if (bytes > cap) return bytes;
    }
    return bytes;
  }

  /** The newest events, for a phone with no usable copy. Restatements are inert here (see `restate`). */
  tail(maxBytes = PAGE_CAP, liveThinking = true): { events: SessionEvent[]; hasOlder: boolean } {
    const { events, remaining } = this.page(this.entries.length - 1, -1, maxBytes, true, liveThinking);
    return { events, hasOlder: remaining };
  }

  /** An older page. Restatements are inert here (see `restate`). */
  before(beforeSeq: number, maxBytes = PAGE_CAP, liveThinking = true): { events: SessionEvent[]; hasOlder: boolean } {
    const start = Math.min(this.entries.length - 1, Math.ceil(beforeSeq) - 2);
    const { events, remaining } = this.page(start, -1, maxBytes, true, liveThinking);
    return { events, hasOlder: remaining };
  }

  /** The last nonempty assistant text of this turn, not a previous turn or a tool result.
   * Walk the in-memory index so even a long chain of tool events needs only relevant disk reads. */
  lastAssistantText(beforeSeq = this.lastSeq + 1): string {
    this.assertOpen();
    for (let i = Math.min(this.entries.length, beforeSeq - 1) - 1; i >= 0; i--) {
      const entry = this.entries[i]!;
      if (entry.kind === "turn" || entry.kind === "user" || entry.kind === "result") return "";
      // A restatement repeats a message already said; it is never the answer of the turn.
      if (entry.kind !== "assistant" || this.restatements.has(entry.seq)) continue;
      const event = this.read(entry);
      if (event.kind !== "assistant") continue;
      const text = typeof event.text === "string" ? event.text : event.text.preview;
      if (text.trim()) return text;
    }
    return "";
  }

  /**
   * How the newest turn ended: its last `tool` call's input, its last words when it made no such call, and the error of
   * the result that closed it. Unlike `lastAssistantText` this looks back over that result, never into the turn before.
   * Reads at most TURN_END_READS messages: a long turn whose end says nothing is not read back to its start.
   */
  turnEnd(tool: string): { call?: Text; text: string; error: string } {
    this.assertOpen();
    let text = "", error = "", closed = false;
    for (let i = this.entries.length - 1, reads = 0; i >= 0 && reads < TURN_END_READS; i--) {
      const entry = this.entries[i]!;
      if (entry.kind === "turn" || entry.kind === "user") break;
      if (entry.kind === "result") {
        if (closed || text) break;
        closed = true;
        const event = this.read(entry);
        if (event.kind === "result" && !event.ok) error = event.error ?? "";
        continue;
      }
      if (entry.kind !== "assistant" || this.restatements.has(entry.seq)) continue;
      reads++;
      const event = this.read(entry);
      if (event.kind !== "assistant") continue;
      const call = event.tools.findLast(one => one.name === tool && one.input !== undefined);
      if (call) return { call: call.input!, text, error };
      if (!text) { const said = typeof event.text === "string" ? event.text : event.text.preview; if (said.trim()) text = said; }
    }
    return { text, error };
  }

  /**
   * The streamed words of blocks whose final line has not reached the log, one event per block holding everything
   * received so far, so a log that takes over from this one (a preview replaced by the whole conversation) can be
   * given the start of an answer that is still being written. A block whose final line is in the log is left out.
   */
  unfinishedLive(): EventBody[] {
    this.assertOpen();
    const blocks = new Map<string, { event: EventBody & { kind: "delta" | "thinking" }; text: string }>();
    for (const entry of this.entries) {
      if (entry.kind !== "delta" && !(entry.kind === "thinking" && entry.streamed) || entry.msg === undefined || !this.visible(entry)) continue;
      const event = this.read(entry);
      if (event.kind !== "delta" && event.kind !== "thinking" || typeof event.text !== "string") continue;
      const key = `${event.kind}:${entry.msg}`;
      const held = blocks.get(key);
      if (held) held.text += event.text;
      else { const { seq: _seq, at: _at, ...body } = event; blocks.set(key, { event: body, text: event.text }); }
    }
    // Bounded events, not one: a block of many fragments joined into one would be cut by the line cap (red team round 2 M5),
    // and a phone would read a prefix while the shared keys counted every character as delivered.
    const bodies: EventBody[] = [];
    for (const { event, text } of blocks.values()) {
      for (let at = 0; at < text.length;) {
        // Only a cut between two pieces is moved off a surrogate pair; the last piece keeps the rest as it is (a block can
        // end on a lone high surrogate while its low half is still on the way), and every piece holds at least one unit,
        // so the loop always advances (red team round 3: an empty piece looped forever and froze the host).
        const rest = text.length - at;
        let piece = rest <= LIVE_CARRY_CHARS ? text.slice(at) : prefix(text.slice(at, at + LIVE_CARRY_CHARS), LIVE_CARRY_CHARS);
        if (!piece) piece = text.slice(at, at + 1);
        bodies.push({ ...event, text: piece });
        at += piece.length;
      }
    }
    return bodies;
  }

  /** Blob ids this log handed to a phone as the result of its upload (as opposed to ones its own conversion made). */
  private uploaded = new Set<string>();

  /** `image` for a phone's upload: the id is remembered as one that was acknowledged, so a log that replaces this one can
   * keep it even when the conversion stored the same bytes under the same id. */
  upload(base64: string): string {
    const id = this.image(base64);
    this.uploaded.add(id);
    return id;
  }

  uploadedBlobs(): ReadonlySet<string> { return this.uploaded; }

  markUploaded(id: string): void { this.uploaded.add(id); }

  /** Content-addressed within this epoch: a rebase expires every old file/image reference. */
  image(base64: string): string {
    const id = this.imageId(base64);
    this.putImage(id, base64);
    return id;
  }

  /** The id `image` would store these bytes under, without storing them. */
  imageId(base64: string): string {
    this.assertOpen();
    return imageBlobId(this.epoch, base64);
  }

  putImage(id: string, base64: string): void {
    this.assertOpen();
    if (!UUID.test(id)) throw new RangeError("Invalid blob id");
    writeFileAtomic(join(this.dir, "blobs", `${id}.txt`), base64);
  }

  /** `putImage` that does not hold the event loop while a large file is written. */
  async putImageAsync(id: string, base64: string): Promise<void> {
    this.assertOpen();
    if (!UUID.test(id)) throw new RangeError("Invalid blob id");
    await writeFileAtomicAsync(join(this.dir, "blobs", `${id}.txt`), base64);
  }

  blob(id: string): string | null {
    this.assertOpen();
    if (!UUID.test(id)) return null;
    const dirs = [this.dir, ...readdirSync(this.dir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^sub-[\w-]{1,80}$/.test(entry.name))
      .map(entry => join(this.dir, entry.name))];
    for (const dir of dirs) {
      try { return readFileSync(join(dir, "blobs", `${id}.txt`), "utf8"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    return null;
  }

  /** What is known of a blob file once it was read whole: its size, and whether chars and bytes coincide (plain ASCII, as base64 is). */
  private blobShapes = new Map<string, { size: number; chars: number; ascii: boolean }>();

  /**
   * One slice of a blob, `max` characters from `offset`, with the blob's total byte size. A big
   * blob is fetched slice by slice: an ASCII one (every image, which is base64) is read at the
   * offset with its length remembered from the first read, so a slice costs its own bytes, not the
   * file's. A blob with multi-byte text has no byte offset for a character offset and is read whole,
   * as before. Null when there is no such blob; a RangeError when `offset` is past its end.
   */
  blobChunk(id: string, offset: number, max: number): { text: string; offset: number; next: number | null; bytes: number } | null {
    this.assertOpen();
    if (!UUID.test(id)) return null;
    const dirs = [this.dir, ...readdirSync(this.dir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^sub-[\w-]{1,80}$/.test(entry.name))
      .map(entry => join(this.dir, entry.name))];
    for (const dir of dirs) {
      const file = join(dir, "blobs", `${id}.txt`);
      let fd: number;
      try { fd = openSync(file, "r"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; continue; }
      try {
        const size = fstatSync(fd).size;
        const shape = this.blobShapes.get(file);
        if (shape && shape.size === size && shape.ascii) {
          if (!Number.isSafeInteger(offset) || offset < 0 || offset > shape.chars) throw new RangeError("Invalid blob offset.");
          const end = Math.min(shape.chars, offset + max);
          const buffer = Buffer.alloc(end - offset);
          const n = buffer.length ? readSync(fd, buffer, 0, buffer.length, offset) : 0;
          return { text: buffer.toString("latin1", 0, n), offset, next: end < shape.chars ? end : null, bytes: size };
        }
        const text = readFileSync(fd, "utf8");
        const ascii = Buffer.byteLength(text) === text.length;
        this.blobShapes.set(file, { size, chars: text.length, ascii });
        if (this.blobShapes.size > 64) this.blobShapes.delete(this.blobShapes.keys().next().value!);
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length) throw new RangeError("Invalid blob offset.");
        const end = Math.min(text.length, offset + max);
        return { text: text.slice(offset, end), offset, next: end < text.length ? end : null, bytes: Buffer.byteLength(text) };
      } finally { closeSync(fd); }
    }
    return null;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const segment of this.segments) releaseSegment(segment);
  }

  /** The clock appended events are stamped with from now on (a snapshot taken over by a host record takes the host's). */
  setClock(now: () => number): void { this.now = now; }

  /**
   * Moves the log's directory to `dir` (which must not exist) and goes on there, open: same epoch, same seqs, nothing
   * read again. Reopening a big log rebuilds its index from every segment (about 0.6 s for 90k events), which is what
   * a snapshot taken over as a host record's log must not cost the loop.
   * Windows refuses to rename a directory while a file in it is open (EPERM, 2026-12-18 CI: every snapshot fell back
   * to a second full import under a new epoch), so every handle is let go first and the newest segment's is opened
   * again where the files are afterwards (moved, or still in place when the rename failed). Sealed segments reopen
   * on their next read.
   */
  moveTo(dir: string): void {
    this.assertOpen();
    const appended = this.segments.filter(segment => segment.fd >= 0);
    for (const segment of this.segments) releaseSegment(segment);
    try {
      renameSync(this.dir, dir);
      this.dir = dir;
      for (const segment of this.segments) segment.file = join(dir, basename(segment.file));
    } finally {
      for (const segment of appended) segment.fd = openSync(segment.file, "a+", 0o600);
    }
  }
}
