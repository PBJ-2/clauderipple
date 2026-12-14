import { test } from "node:test";
import assert from "node:assert/strict";
import { SseParser } from "../src/providers/chatgpt/sse.ts";

/** The parser as it was before the scan position was kept: it searched the whole buffer from 0 per chunk. */
class RescanningParser {
  private buf = "";
  sawDone = false;
  feed(chunk: string): Record<string, unknown>[] {
    if (this.sawDone) return [];
    this.buf += chunk;
    const out: Record<string, unknown>[] = [];
    let idx: number;
    while ((idx = this.buf.search(/\r?\n\r?\n/)) >= 0) {
      const raw = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx).replace(/^\r?\n\r?\n/, "");
      const data = raw.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
      if (data === "[DONE]") {
        this.sawDone = true;
        this.buf = "";
        break;
      }
      if (!data) continue;
      try { out.push(JSON.parse(data) as Record<string, unknown>); } catch { /* skipped */ }
    }
    return out;
  }
}

function lcg(seed: number): () => number {
  let state = seed;
  return () => (state = (state * 1664525 + 1013904223) % 4294967296) / 4294967296;
}

const frames = [
  'data: {"a":1}\n\n',
  'event: x\r\ndata: {"b":"two"}\r\n\r\n',
  'data: {"multi":\ndata: 3}\n\n',
  ": comment only\n\n",
  "data: not json\n\n",
  'data: {"c":"é日本"}\r\n\r\n',
  "\n\n\n",
  'data: {"d":4}\n\n\r\n',
  'data: {"e":5}\r\n\n',
  "data: [DONE]\n\n",
  'data: {"after":true}\n\n',
];

test("SSE parser output is identical to the rescanning parser on any fragmentation", () => {
  const stream = frames.join("");
  const random = lcg(7);
  for (let round = 0; round < 400; round++) {
    const parts: string[] = [];
    for (let at = 0; at < stream.length;) {
      const size = 1 + Math.floor(random() * (round % 3 === 0 ? 3 : 40));
      parts.push(stream.slice(at, at + size));
      at += size;
    }
    const fast = new SseParser();
    const slow = new RescanningParser();
    const a: unknown[] = [];
    const b: unknown[] = [];
    for (const part of parts) {
      a.push(...fast.feed(part));
      b.push(...slow.feed(part));
      assert.equal(fast.sawDone, slow.sawDone);
    }
    assert.deepEqual(a, b, `round ${round}`);
  }
});

test("a terminator split across chunks is found, whatever the split", () => {
  const text = 'data: {"k":1}\r\n\r\ndata: {"k":2}\n\n';
  for (let split = 1; split < text.length; split++) {
    const parser = new SseParser();
    const out = [...parser.feed(text.slice(0, split)), ...parser.feed(text.slice(split))];
    assert.deepEqual(out, [{ k: 1 }, { k: 2 }], `split at ${split}`);
  }
});

test("one large frame arriving in small pieces comes out whole", () => {
  const parser = new SseParser();
  const payload = { text: "x".repeat(300_000) };
  const text = `data: ${JSON.stringify(payload)}\n\n`;
  const out: unknown[] = [];
  for (let at = 0; at < text.length; at += 97) out.push(...parser.feed(text.slice(at, at + 97)));
  assert.deepEqual(out, [payload]);
});
