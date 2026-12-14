// ACP v1 streams text but has no stop-sequence or output-budget request fields.
export class AcpTextOutput {
  private tail = "";
  private remaining: number;
  readonly sequences: string[];
  stop: "stop_sequence" | "max_tokens" | undefined;
  sequence: string | null = null;

  constructor(sequences: string[] = [], maxTokens?: number) {
    this.sequences = sequences.filter(Boolean);
    // As with the router's count_tokens estimate, four characters represent one token.
    this.remaining = maxTokens && maxTokens > 0 ? maxTokens * 4 : Infinity;
  }

  push(chunk: string, final = false): string {
    if (this.stop) return "";
    const text = this.tail + chunk;
    let end = text.length;
    let match: string | undefined;
    for (const sequence of this.sequences) {
      const at = text.indexOf(sequence);
      if (at >= 0 && at < end) { end = at; match = sequence; }
    }
    if (!match && !final) {
      // Hold only the suffix that could still become a delimiter in the next update.
      for (const sequence of this.sequences) {
        for (let n = Math.min(sequence.length - 1, text.length); n > text.length - end; n--) {
          if (text.endsWith(sequence.slice(0, n))) { end = text.length - n; break; }
        }
      }
    }
    this.tail = match ? "" : text.slice(end);
    if (end > this.remaining) {
      end = this.remaining;
      // Never send half a surrogate pair at the budget boundary.
      if (end && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
      this.stop = "max_tokens";
    } else if (match) {
      this.stop = "stop_sequence";
      this.sequence = match;
    }
    this.remaining -= end;
    return text.slice(0, end);
  }
}
