// A cheap fingerprint of a settings object: equal fingerprints mean equal JSON, for the purpose of
// "did this provider's settings change since I last looked". The proxy asks that on every request, and
// answering it by `JSON.stringify` plus a SHA-256 allocated the whole provider (its model list is the
// bulk) twice a request. This walks the value once, allocates nothing, and folds it into two 32-bit
// lanes. It is a change detector, not a security hash: where a changed provider must be told apart
// from another with certainty the caller still uses the strong digest, once, after the fingerprints
// differ.

const LANE_A = 0x811c9dc5;
const LANE_B = 0x9e3779b9;

type Lanes = { a: number; b: number };

function mixString(l: Lanes, s: string): void {
  let { a, b } = l;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b + c, 0x85ebca6b) ^ (b >>> 13);
  }
  // A terminator, so ["ab","c"] and ["a","bc"] differ.
  a = Math.imul(a ^ 0xff, 0x01000193);
  b = Math.imul(b + 0xff, 0x85ebca6b) ^ (b >>> 13);
  l.a = a;
  l.b = b;
}

function mixTag(l: Lanes, tag: number): void {
  l.a = Math.imul(l.a ^ tag, 0x01000193);
  l.b = Math.imul(l.b + tag, 0x85ebca6b) ^ (l.b >>> 13);
}

function walk(l: Lanes, value: unknown, depth: number): void {
  if (depth > 32) return mixTag(l, 0x7e);
  switch (typeof value) {
    case "string":
      mixTag(l, 0x01);
      return mixString(l, value);
    case "number":
      mixTag(l, 0x02);
      return mixString(l, String(value));
    case "boolean":
      return mixTag(l, value ? 0x03 : 0x04);
    case "object": {
      if (value === null) return mixTag(l, 0x05);
      if (Array.isArray(value)) {
        mixTag(l, 0x06);
        for (const item of value) walk(l, item === undefined ? null : item, depth + 1);
        return mixTag(l, 0x07);
      }
      mixTag(l, 0x08);
      for (const key of Object.keys(value)) {
        const item = (value as Record<string, unknown>)[key];
        // JSON leaves these out, so they are not a change.
        if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
        mixString(l, key);
        walk(l, item, depth + 1);
      }
      return mixTag(l, 0x09);
    }
    default:
      return;
  }
}

export function fingerprint(value: unknown): string {
  const lanes: Lanes = { a: LANE_A, b: LANE_B };
  walk(lanes, value, 0);
  return `${(lanes.a >>> 0).toString(16).padStart(8, "0")}${(lanes.b >>> 0).toString(16).padStart(8, "0")}`;
}
