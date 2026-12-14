// The Antigravity agent's Gemini quota (`agy usage --output-format json`), read against a scripted
// executable (fixtures/agy-usage.mjs). The real CLI is never run here.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgyUsage, agyWindowsFromOutput } from "../src/providers/antigravity-cli/usage.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cr-agy-usage-"));
after(() => {
  delete process.env.RIPPLE_TEST_AGY_STATE;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
const cli = path.join(root, "agy");
fs.copyFileSync(fileURLToPath(new URL("./fixtures/agy-usage.mjs", import.meta.url)), cli);
fs.chmodSync(cli, 0o700);

let state = "";
let counter = 0;
beforeEach(() => {
  state = path.join(root, `state-${++counter}`);
  fs.mkdirSync(state);
  process.env.RIPPLE_TEST_AGY_STATE = state;
});
const calls = () => (fs.existsSync(path.join(state, "calls.log")) ? fs.readFileSync(path.join(state, "calls.log"), "utf8").trim().split("\n") : []);
const answer = (body: unknown) => fs.writeFileSync(path.join(state, "usage.json"), typeof body === "string" ? body : JSON.stringify(body));

const bucket = (id: string, window: string, remaining: number, reset?: string) => ({ id, name: id, window, remaining_fraction: remaining, ...(reset ? { reset_time: reset } : {}) });
// The measured shape (agy 1.5.27, 2026-12-09), the Claude and GPT group untouched.
const MEASURED = {
  conversation_id: "", status: "SUCCESS", response: "ignored\n",
  command: { name: "usage", data: { groups: [
    { name: "Gemini Models", buckets: [bucket("gemini-weekly", "weekly", 0.6124,"2026-12-13T04:02:54Z"), bucket("gemini-5h", "5h", 0.902, "2026-12-09T06:04:20Z")] },
    { name: "Claude and GPT models", buckets: [bucket("3p-weekly", "weekly", 1, "1970-01-01T00:00:00Z"), bucket("3p-5h", "5h", 1, "1970-01-01T00:00:00Z")] },
  ] } },
};

test("the measured answer becomes a five-hour and a weekly window, used percent from the remaining fraction", () => {
  const windows = agyWindowsFromOutput(JSON.stringify(MEASURED), 42)!;
  assert.deepEqual(windows, [
    { kind: "five_hour", used_percent: 9.8, window_minutes: 300, reset_at: Date.parse("2026-12-09T06:04:20Z") / 1000, read_at: 42 },
    { kind: "seven_day", used_percent: 38.8, window_minutes: 10080, reset_at: Date.parse("2026-12-13T04:02:54Z") / 1000, read_at: 42 },
  ]);
});

test("a reset at the epoch or absent is no reset; the Claude and GPT group shows only once used", () => {
  const unused = { ...MEASURED, command: { name: "usage", data: { groups: [
    { name: "Gemini Models", buckets: [bucket("gemini-weekly", "weekly", 1, "1970-01-01T00:00:00Z"), bucket("gemini-5h", "5h", 1)] },
    { name: "Claude and GPT models", buckets: [bucket("3p-weekly", "weekly", 1), bucket("3p-5h", "5h", 1)] },
  ] } } };
  const idle = agyWindowsFromOutput(JSON.stringify(unused))!;
  assert.deepEqual(idle.map((w) => [w.kind, w.used_percent, w.reset_at]), [["five_hour", 0, undefined], ["seven_day", 0, undefined]]);

  const used = structuredClone(unused);
  used.command.data.groups[1]!.buckets[0] = bucket("3p-weekly", "weekly", 0.75, "2026-12-12T00:00:00Z");
  const windows = agyWindowsFromOutput(JSON.stringify(used))!;
  assert.deepEqual(windows.map((w) => [w.kind, w.label, w.used_percent, w.window_minutes]), [
    ["five_hour", undefined, 0, 300], ["seven_day", undefined, 0, 10080], ["scoped", "3P", 25, 10080],
  ]);
});

test("a body that is not a successful answer with a Gemini window parses to nothing", () => {
  for (const bad of ["", "not json", "[]", "{}", JSON.stringify({ status: "ERROR", command: MEASURED.command }),
    JSON.stringify({ status: "SUCCESS", command: { data: { groups: [] } } }),
    JSON.stringify({ status: "SUCCESS", command: { data: { groups: [{ name: "Gemini Models", buckets: [{ window: "monthly", remaining_fraction: 0.5 }, { window: "5h" }, null] }] } } }),
    JSON.stringify({ status: "SUCCESS", command: { data: { groups: [{ name: "Claude and GPT models", buckets: [bucket("x", "5h", 0.5)] }] } } })]) {
    assert.equal(agyWindowsFromOutput(bad), null, bad);
  }
  // Out-of-range fractions are clamped, not shown as a negative or over-100 gauge.
  const odd = { status: "SUCCESS", command: { data: { groups: [{ name: "Gemini Models", buckets: [bucket("a", "5h", 1.4), bucket("b", "weekly", -0.2)] }] } } };
  assert.deepEqual(agyWindowsFromOutput(JSON.stringify(odd))!.map((w) => w.used_percent), [0, 100]);
});

test("a read runs `agy usage --output-format json` and is cached for the interval, never under a minute", async () => {
  answer(MEASURED);
  let now = 10_000_000;
  const usage = new AgyUsage({ now: () => now, ttlMs: 1 });
  const first = await usage.read("agent", cli);
  assert.equal(first.stale, false);
  assert.equal(first.windows.length, 2);
  assert.equal(first.windows[0]!.read_at, now);
  assert.deepEqual(calls(), ["usage --output-format json"]);

  now += 59_000;
  await usage.read("agent", cli);
  assert.equal(calls().length, 1, "a ttl below the floor still waits a minute");
  now += 2_000;
  answer({ ...MEASURED, command: { name: "usage", data: { groups: [{ name: "Gemini Models", buckets: [bucket("w", "weekly", 0.5), bucket("f", "5h", 0.25)] }] } } });
  const next = await usage.read("agent", cli);
  assert.equal(calls().length, 2);
  assert.deepEqual(next.windows.map((w) => w.used_percent), [75, 50]);
});

test("concurrent reads share one call, and each provider keeps its own reading", async () => {
  answer(MEASURED);
  const usage = new AgyUsage();
  const [a, b] = await Promise.all([usage.read("one", cli), usage.read("one", cli)]);
  assert.equal(calls().length, 1);
  assert.deepEqual(a, b);
  await usage.read("two", cli);
  assert.equal(calls().length, 2);
});

test("a failed read keeps the last good windows, marked stale, and recovers on the next read", async () => {
  answer(MEASURED);
  let now = 5_000_000;
  const warnings: string[] = [];
  const usage = new AgyUsage({ now: () => now, warn: (m) => warnings.push(m) });
  const good = await usage.read("agent", cli);
  assert.equal(good.stale, false);

  fs.writeFileSync(path.join(state, "fail"), "");
  now += 6 * 60_000;
  const failed = await usage.read("agent", cli);
  assert.equal(failed.stale, true);
  assert.deepEqual(failed.windows, good.windows, "the old reading, with its own read time");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /^agy usage agent: /);
  // Inside the interval the failure is not retried.
  const again = await usage.read("agent", cli);
  assert.equal(again.stale, true);
  assert.equal(calls().length, 2);

  // A body that is not an answer is a failure too.
  fs.rmSync(path.join(state, "fail"));
  answer("garbage");
  now += 6 * 60_000;
  assert.equal((await usage.read("agent", cli)).stale, true);

  answer(MEASURED);
  now += 6 * 60_000;
  const healed = await usage.read("agent", cli);
  assert.equal(healed.stale, false);
  assert.equal(healed.windows[0]!.read_at, now);
});

test("with no reading yet a failure shows nothing, and a missing agy is silent", async () => {
  fs.writeFileSync(path.join(state, "fail"), "");
  const usage = new AgyUsage({ warn: () => {} });
  assert.deepEqual(await usage.read("agent", cli), { windows: [], stale: false });
  assert.deepEqual(await new AgyUsage().read("agent", path.join(root, "absent")), { windows: [], stale: false });
});
