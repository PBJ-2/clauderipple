// Minimal SSE parser: bytes in, `data:` payloads out. Handles multi-line data and CRLF.

const FRAME_END = /\r?\n\r?\n/g;
/** The longest frame terminator (`\r\n\r\n`): a terminator cut by a chunk boundary starts this close to the end. */
const TERMINATOR_MAX = 4;

export class SseParser {
  private buf = "";
  /** Where the next search for a frame terminator starts: what was searched already holds none. */
  private scanned = 0;
  /** The stream's own end marker arrived — a vendor that ends on `[DONE]` finished on purpose. */
  sawDone = false;

  /** Feed a chunk; returns the parsed JSON objects of complete events (non-JSON data is skipped). */
  feed(chunk: string): Record<string, unknown>[] {
    if (this.sawDone) return [];
    this.buf += chunk;
    const out: Record<string, unknown>[] = [];
    let start = 0;
    for (;;) {
      FRAME_END.lastIndex = Math.max(start, this.scanned - (TERMINATOR_MAX - 1));
      const found = FRAME_END.exec(this.buf);
      if (!found) break;
      const raw = this.buf.slice(start, found.index);
      start = found.index + found[0].length;
      this.scanned = start;
      const data = raw
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).replace(/^ /, ""))
        .join("\n");
      if (data === "[DONE]") {
        this.sawDone = true;
        this.buf = "";
        this.scanned = 0;
        return out;
      }
      if (!data) continue;
      try {
        out.push(JSON.parse(data) as Record<string, unknown>);
      } catch {
        /* ignore non-JSON frames */
      }
    }
    // The unfinished frame is kept whole, and the next chunk searches only its new tail: a frame that
    // arrives in many small pieces was searched from its start once per piece.
    this.buf = this.buf.slice(start);
    this.scanned = this.buf.length;
    return out;
  }
}
