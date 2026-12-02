// Append-only log file with size-based rotation. Never logs request bodies or headers.
// Lines are queued and written in order off the event loop (append-writer.ts); `flush()` waits for them.

import fs from "node:fs";
import path from "node:path";
import { AppendWriter } from "./append-writer.ts";

export class Logger {
  private readonly writer: AppendWriter | null = null;
  private readonly echo: boolean;

  constructor(file: string | null, maxBytes: number, keep: number, echo: boolean) {
    this.echo = echo;
    if (file) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // An unwritable log is a startup error, as it always was; later write failures are not.
      fs.closeSync(fs.openSync(file, "a"));
      this.writer = new AppendWriter({
        file,
        // Checked per queued line against the size the file will have, as the old 50-line check did
        // after the fact: a file is rotated once it has reached its limit.
        shouldRotate: (size) => size >= maxBytes,
        rotate: async (current) => {
          for (let i = keep - 1; i >= 1; i--) {
            const from = `${current}.${i}`;
            const to = `${current}.${i + 1}`;
            if (await fs.promises.access(from).then(() => true, () => false)) await fs.promises.rename(from, to);
          }
          if (keep >= 1) await fs.promises.rename(current, `${current}.1`);
          else await fs.promises.unlink(current);
        },
        onDrop: (dropped) => this.line("warn", `log: the disk fell behind; ${dropped} older line(s) were dropped`),
      });
    }
  }

  line(level: "info" | "warn" | "error", msg: string): void {
    const d = new Date();
    const p = (n: number): string => String(n).padStart(2, "0");
    const ts = `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; // local time, like the app's own logs
    const out = `${ts} ${level === "info" ? "" : level.toUpperCase() + " "}${msg}\n`;
    if (this.echo || this.writer === null) process.stdout.write(out);
    this.writer?.append(out);
  }

  /** Resolves once every line logged so far is in the file. */
  flush(): Promise<void> {
    return this.writer?.flush() ?? Promise.resolve();
  }

  info(msg: string): void {
    this.line("info", msg);
  }
  warn(msg: string): void {
    this.line("warn", msg);
  }
  error(msg: string): void {
    this.line("error", msg);
  }
}
