import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { CommandCodeUsage, commandCodeWindowsFromBody, planCredits } from "../src/providers/command-code/usage.ts";

const FIVE_RESET = 1795962047786;
const WEEK_RESET = 1796408758204;
const credits = (over: Record<string, unknown> = {}) => ({
  credits: { belowThreshold: false, creditThreshold: 0, monthlyCredits: 6.6, purchasedCredits: 0, freeCredits: 0, ...over },
  windowLimits: {
    limited: true, exceeded: null,
    fiveHour: { used: 0.75, cap: 3, exceeded: false, resetAt: FIVE_RESET },
    weekly: { used: 6.2, cap: 6, exceeded: true, resetAt: WEEK_RESET },
  },
});
const subscription = { success: true, data: { status: "active", planId: "individual-go-v1", currentPeriodStart: "2026-11-19T09:35:24.000Z", currentPeriodEnd: "2026-12-19T09:35:24.000Z" } };

test("Command Code usage: five-hour, weekly and monthly windows from credits and the plan", () => {
  const windows = commandCodeWindowsFromBody({ credits: credits(), subscription })!;
  assert.deepEqual(windows.map((w) => w.kind), ["five_hour", "seven_day", "window"]);
  assert.equal(windows[0]!.used_percent, 25);
  assert.equal(windows[0]!.reset_at, Math.round(FIVE_RESET / 1000));
  assert.equal(windows[0]!.window_minutes, 300);
  // Over its cap and flagged exceeded: spent.
  assert.ok(windows[1]!.used_percent >= 100);
  // Go is $10 a month and 6.60 is left: 34 % used, reset at the period's end.
  assert.ok(Math.abs(windows[2]!.used_percent - 34) < 1e-9);
  assert.equal(windows[2]!.reset_at, Math.round(Date.parse("2026-12-19T09:35:24.000Z") / 1000));
  assert.equal(windows[2]!.window_minutes, 30 * 24 * 60);
});

test("Command Code usage: purchased credits keep a used-up month from reading as spent", () => {
  const spent = commandCodeWindowsFromBody({ credits: credits({ monthlyCredits: 0 }), subscription })!;
  assert.equal(spent.at(-1)!.used_percent, 100);
  const topped = commandCodeWindowsFromBody({ credits: credits({ monthlyCredits: 0, purchasedCredits: 5 }), subscription })!;
  assert.equal(topped.at(-1)!.used_percent, 99);
});

test("Command Code usage: without the plan the monthly window is left out; nothing readable is null", () => {
  assert.deepEqual(commandCodeWindowsFromBody({ credits: credits(), subscription: null })!.map((w) => w.kind), ["five_hour", "seven_day"]);
  assert.deepEqual(commandCodeWindowsFromBody({ credits: { ...credits(), windowLimits: { limited: false } }, subscription })!.map((w) => w.kind), ["window"]);
  assert.equal(commandCodeWindowsFromBody({ credits: { credits: {} }, subscription: null }), null);
  assert.equal(commandCodeWindowsFromBody({ nope: true }), null);
});

test("Command Code usage: plan credits match a versioned id to its base", () => {
  assert.equal(planCredits("individual-go-v1"), 10);
  assert.equal(planCredits("individual-max-v3"), 150);
  assert.equal(planCredits("individual-pro-v1"), 80);
  assert.equal(planCredits("enterprise"), undefined);
});

async function home(t: TestContext, key = true): Promise<string> {
  const saved = process.env.COMMAND_CODE_API_KEY;
  delete process.env.COMMAND_CODE_API_KEY;
  t.after(() => { if (saved !== undefined) process.env.COMMAND_CODE_API_KEY = saved; });
  const dir = await mkdtemp(join(tmpdir(), "clauderipple-command-code-usage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  if (key) await writeFile(join(dir, "auth.json"), JSON.stringify({ apiKey: "user_test_key" }));
  return dir;
}

test("Command Code usage: reads both routes with the saved key, and keeps the last reading when credits fail", async (t) => {
  const calls: { url: string; auth: string | null }[] = [];
  let failCredits = false;
  let now = 0;
  const usage = new CommandCodeUsage({
    home: await home(t), now: () => now, ttlMs: 1000,
    fetch: async (url, init) => {
      calls.push({ url, auth: new Headers(init?.headers).get("authorization") });
      if (url.endsWith("/alpha/billing/credits")) return failCredits ? new Response("no", { status: 502 }) : Response.json(credits());
      return Response.json(subscription);
    },
  });
  const first = await usage.windows("command-code", "https://cc.test/");
  assert.equal(first.length, 3);
  assert.deepEqual(calls.map((c) => c.url).sort(), ["https://cc.test/alpha/billing/credits", "https://cc.test/alpha/billing/subscriptions"]);
  assert.ok(calls.every((c) => c.auth === "Bearer user_test_key"));
  // Inside the TTL: no new request.
  await usage.windows("command-code", "https://cc.test/");
  assert.equal(calls.length, 2);
  failCredits = true;
  now = 5000;
  const kept = await usage.windows("command-code", "https://cc.test/");
  assert.deepEqual(kept.map((w) => w.kind), first.map((w) => w.kind));
});

test("Command Code usage: no saved key reads nothing", async (t) => {
  let called = false;
  const usage = new CommandCodeUsage({ home: await home(t, false), fetch: async () => { called = true; return Response.json({}); } });
  assert.deepEqual(await usage.windows("command-code"), []);
  assert.equal(called, false);
});
