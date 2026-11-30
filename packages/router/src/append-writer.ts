// An append-only file written off the event loop, in order.
//
// The router's log and its request history used to be written with `writeSync`/`appendFileSync` on
// the same loop that relays every model stream, so each line (and the stat and rotation checks beside
// it) stalled all of them, and a slow disk stalled them for as long as the disk took. Here a line is
// queued and one write at a time drains the queue in the background:
//
// - Order is the order of `append` calls: one write is in flight, the next starts when it is done.
// - The queue is bounded. A disk that cannot keep up costs the oldest queued lines (counted, and
//   reported through `onDrop` once the disk is back), not the router's memory.
// - Rotation is decided per queued chunk against the size the file will have, so a file never grows
//   past its limit by a whole batch. The owner supplies the rule and the rename shuffle.
// - `flush()` waits for everything queued so far; `flushSync()` writes what is still queued and is for
//   process exit, where nothing can be awaited. A write in flight at that moment is the OS's to finish.

import fs from "node:fs";
import path from "node:path";

export type AppendWriterOptions = {
  file: string;
  /** Whether the next `incoming` bytes should go to a fresh file, given the current size. */
  shouldRotate: (size: number, incoming: number) => boolean;
  /** Moves the full file aside. Called with no handle open on it. */
  rotate: (file: string) => Promise<void>;
  /** Queued bytes kept while the disk lags; older chunks beyond this are dropped. */
  maxQueuedBytes?: number;
  /** Told how many chunks were dropped, when the writer is next able to write. */
  onDrop?: (dropped: number) => void;
};

const BATCH_BYTES = 256 * 1024;
const DEFAULT_QUEUE_BYTES = 8 * 1024 * 1024;

const open = new Set<AppendWriter>();
let exitHooked = false;

/**
 * Writes, synchronously, what writers of `file` have queued and not begun to write. Whoever reads a
 * file this process appends to calls it first, so it sees its own writes.
 */
export function flushPendingSync(file: string): void {
  for (const writer of open) if (writer.file === file) writer.flushSync();
}

/** What runs when the process exits: each writer's `flushOnExit`. */
export function flushAppendWritersOnExit(stallMs?: number): void {
  for (const writer of open) writer.flushOnExit(stallMs);
}

/** Waits until every writer has written what was queued before this call. */
export function flushAppendWriters(): Promise<void> {
  return Promise.all([...open].map((writer) => writer.flush())).then(() => undefined);
}

/**
 * The longest a shutdown waits, per stage, for the log and request history to reach the disk. The drain
 * has its 90 s of call budget and `clauderipple restart` waits 120 s for the process: two stages of
 * this (the servers' drains, then the log) keep a stalled disk inside that.
 */
export const DRAIN_FLUSH_MS = 5_000;

/**
 * Waits for what the given writers have queued to reach their files, but not past `ms`: a disk that
 * stalls must not hold a restart past the time its caller waits for the process. False when the
 * deadline came first; what is still queued is then written by the exit hook above.
 */
export async function flushWithin(ms: number, ...writers: { flush(): Promise<void> }[]): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); timer.unref(); });
  const flushed = Promise.all(writers.map((writer) => writer.flush())).then(() => true as const, () => true as const);
  try {
    return await Promise.race([flushed, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export class AppendWriter {
  private readonly opts: AppendWriterOptions;
  private readonly maxQueued: number;
  private queue: { text: string; bytes: number }[] = [];
  private queuedBytes = 0;
  private size: number;
  private handle: fs.promises.FileHandle | null = null;
  private writing: Promise<void> | null = null;
  private dropped = 0;
  /** The batch being written: `flushSync` takes it over while its write has not begun. */
  private current: { text: string; bytes: number; started: boolean; taken: boolean } | null = null;
  /** When the disk step now in progress began; null while no write is under way. */
  private busySince: number | null = null;

  get file(): string {
    return this.opts.file;
  }

  constructor(opts: AppendWriterOptions) {
    this.opts = opts;
    this.maxQueued = opts.maxQueuedBytes ?? DEFAULT_QUEUE_BYTES;
    try {
      this.size = fs.statSync(opts.file).size;
    } catch {
      this.size = 0;
    }
    open.add(this);
    if (!exitHooked) {
      exitHooked = true;
      process.on("exit", () => flushAppendWritersOnExit());
    }
  }

  /**
   * The exit hook's flush. A synchronous write to a disk that is stalling blocks the whole process, and
   * a write already stuck for longer than the drain waited (DRAIN_FLUSH_MS) means the disk is stalled:
   * writing here would hold the exit past the time `clauderipple restart` waits for it (SIGTERM must
   * finish within that). This writer's queued rows are then given up, which only loses rows on a disk
   * that is already stalled; every other writer still flushes.
   */
  flushOnExit(stallMs: number = DRAIN_FLUSH_MS): void {
    if (this.busySince !== null && Date.now() - this.busySince > stallMs) return;
    this.flushSync();
  }

  /** Queues one chunk; never throws and never waits on the disk. */
  append(text: string): void {
    const bytes = Buffer.byteLength(text);
    this.queue.push({ text, bytes });
    this.queuedBytes += bytes;
    // The newest chunk is always kept: the lines that matter are the ones about to be asked about.
    while (this.queuedBytes > this.maxQueued && this.queue.length > 1) {
      this.queuedBytes -= this.queue.shift()!.bytes;
      this.dropped++;
    }
    if (!this.writing) this.writing = this.drain();
  }

  /** Resolves when everything appended before this call has been written (or given up on). */
  async flush(): Promise<void> {
    while (this.writing || this.queue.length > 0) {
      if (!this.writing) this.writing = this.drain();
      await this.writing;
    }
  }

  /**
   * Writes what is still queued, synchronously. For process exit, and for a reader of this very file
   * in this very process that must see what was added (`flushPendingSync`). A batch whose write has
   * not begun is written here and skipped by its own turn; one that has begun is the OS's to finish.
   */
  flushSync(): void {
    const taken = this.current && !this.current.started && !this.current.taken ? this.current : null;
    if (taken) taken.taken = true;
    if (this.queue.length === 0 && !taken) return;
    const text = (taken?.text ?? "") + this.queue.map((chunk) => chunk.text).join("");
    this.size += (taken?.bytes ?? 0) + this.queuedBytes;
    this.queue = [];
    this.queuedBytes = 0;
    try {
      fs.mkdirSync(path.dirname(this.opts.file), { recursive: true });
      fs.appendFileSync(this.opts.file, text, "utf8");
    } catch {
      /* logging must never take the router down */
    }
  }

  /** Stops writing to this file and releases it, after what was queued has been written. */
  async close(): Promise<void> {
    await this.flush();
    open.delete(this);
    const handle = this.handle;
    this.handle = null;
    await handle?.close().catch(() => {});
  }

  private async drain(): Promise<void> {
    try {
      while (this.queue.length > 0) {
        // Each pass is one disk step (a rotation, or an open and write); `stalledFor` reads this.
        this.busySince = Date.now();
        if (this.dropped > 0) {
          const dropped = this.dropped;
          this.dropped = 0;
          try { this.opts.onDrop?.(dropped); } catch { /* a report that fails is not worth a second one */ }
        }
        let batch = "";
        let n = 0;
        while (this.queue.length > 0 && n < BATCH_BYTES) {
          const next = this.queue[0]!;
          if (this.size + n > 0 && this.opts.shouldRotate(this.size + n, next.bytes)) {
            if (n > 0) break;
            await this.rotateNow();
            continue;
          }
          this.queue.shift();
          this.queuedBytes -= next.bytes;
          batch += next.text;
          n += next.bytes;
        }
        if (n === 0) continue;
        const current = { text: batch, bytes: n, started: false, taken: false };
        this.current = current;
        try {
          this.handle ??= await this.openFile();
          if (current.taken) continue;
          current.started = true;
          await this.handle.appendFile(batch, "utf8");
          this.size += n;
        } catch {
          // This batch is lost; the next one gets a fresh handle. Logging must never take the router down.
          const stale = this.handle;
          this.handle = null;
          await stale?.close().catch(() => {});
        }
      }
    } finally {
      this.current = null;
      this.writing = null;
      this.busySince = null;
    }
  }

  private async openFile(): Promise<fs.promises.FileHandle> {
    await fs.promises.mkdir(path.dirname(this.opts.file), { recursive: true });
    return fs.promises.open(this.opts.file, "a");
  }

  private async rotateNow(): Promise<void> {
    const handle = this.handle;
    this.handle = null;
    await handle?.close().catch(() => {});
    try {
      await this.opts.rotate(this.opts.file);
    } catch {
      // A rotation that cannot happen must not stop the log: it keeps appending to the same file.
    }
    this.size = 0;
  }
}
