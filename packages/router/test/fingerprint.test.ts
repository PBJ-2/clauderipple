import { test } from "node:test";
import assert from "node:assert/strict";
import { fingerprint } from "../src/fingerprint.ts";

const provider = () => ({ type: "anthropic-compatible", url: "https://a.test", headers: { "x-api-key": "k" }, models: [{ id: "m1", wire: "anthropic" }, { id: "m2" }], credentials: [{ id: "one", headers: { a: "1" } }] });

test("equal settings fingerprint equally, however they were built", () => {
  assert.equal(fingerprint(provider()), fingerprint(provider()));
  assert.equal(fingerprint({ a: 1, b: undefined }), fingerprint({ a: 1 }), "an undefined field is not a change (JSON leaves it out)");
  assert.equal(fingerprint({ a: [undefined] }), fingerprint({ a: [null] }), "JSON writes an undefined array slot as null");
});

test("any change a provider form can make changes the fingerprint", () => {
  const base = fingerprint(provider());
  const edits: ((p: ReturnType<typeof provider>) => void)[] = [
    (p) => { p.url += "/fixed"; },
    (p) => { p.models.push({ id: "m3" } as never); },
    (p) => { p.models[0]!.wire = "openai"; },
    (p) => { p.headers = { "x-api-key": "other" }; },
    (p) => { p.credentials[0]!.headers.a = "2"; },
    (p) => { p.credentials = []; },
    (p) => { p.models.reverse(); },
    (p) => { (p as Record<string, unknown>).label = "x"; },
  ];
  const seen = new Set([base]);
  for (const edit of edits) {
    const p = provider();
    edit(p);
    seen.add(fingerprint(p));
  }
  assert.equal(seen.size, edits.length + 1, "every edit gives a fingerprint of its own");
});

test("string boundaries, number and string, and nesting are told apart", () => {
  assert.notEqual(fingerprint(["ab", "c"]), fingerprint(["a", "bc"]));
  assert.notEqual(fingerprint({ a: 1 }), fingerprint({ a: "1" }));
  assert.notEqual(fingerprint({ a: { b: 1 } }), fingerprint({ a: {}, b: 1 }));
  assert.notEqual(fingerprint(true), fingerprint(false));
  assert.notEqual(fingerprint(null), fingerprint({}));
});
