import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startAdmin, type LimitsProvider } from "../src/admin.ts";
import { ConfigStore, DEFAULTS, validate, type ChatGptProvider, type Config } from "../src/config.ts";
import { Logger } from "../src/log.ts";
import { ChatGptAdapter } from "../src/providers/chatgpt/index.ts";
import { ChatGptAccountPool, readChatGptAccounts, settleChatGptRefreshes, type ChatGptCredential } from "../src/providers/chatgpt/accounts.ts";
import { RESET_INTERVAL_MS, ResetAlerts } from "../src/providers/chatgpt/reset-alerts.ts";
import { RequestLog } from "../src/requestlog.ts";

const START = Date.parse("2026-12-29T10:00:00Z");
const HOUR = 60 * 60_000;
const usage = (accountId: string, count: unknown) => Response.json({ account_id: accountId, rate_limit_reset_credits: { available_count: count, applicable_available_count: count } });
const credit = (id: string, expiry: number, status = "available") => ({ id, reset_type: "rate_limit", status, granted_at: new Date(START).toISOString(), expires_at: new Date(expiry).toISOString(), title: "private-credit-title" });
const list = (count: number, credits: unknown[]) => Response.json({ available_count: count, credits });
const credential = (id: string): ChatGptCredential => ({ id, ownerId: id, label: "test label", headers: {}, accountId: `remote-${id}`, accessToken: "private-access-token" });

function rig(t: TestContext, ids = ["a"]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-reset-alerts-"));
  const file = path.join(home, "chatgpt-resets.json");
  const calls: string[] = [];
  const notices: string[] = [];
  const r = {
    home, file, calls, notices, now: START,
    response: (endpoint: string, c: ChatGptCredential) => Promise.resolve(endpoint.endsWith("/usage") ? usage(c.accountId, 0) : list(0, [])),
    start() {
      const alerts = new ResetAlerts(file, () => ({
        storedCredentials: async () => ids.map(credential),
        fetchWham: (endpoint, c) => { calls.push(`${c.id}${endpoint}`); return r.response(endpoint, c); },
      }), { now: () => r.now, notify: (kind) => notices.push(kind) });
      t.after(() => alerts.reconcile(false));
      return alerts;
    },
  };
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return r;
}

test("off makes no requests; zero skips the list; unknown is not a verified zero", async (t) => {
  const r = rig(t);
  const alerts = r.start();
  await alerts.check();
  assert.deepEqual(r.calls, []);
  alerts.reconcile(true);
  await alerts.check();
  assert.deepEqual(r.calls, ["a/wham/usage"]);
  assert.equal(alerts.reading("a"), undefined);

  r.response = async (endpoint, c) => endpoint.endsWith("/usage") ? usage(c.accountId, 2) : list(2, []);
  await alerts.check();
  assert.deepEqual(alerts.reading("a"), { count: 2 });
  assert.deepEqual(r.notices, ["available"]);
  r.notices.length = 0;

  for (const response of [
    async () => usage("another-account", 0),
    async () => usage("remote-a", 1.5),
    async () => Response.json({ rate_limit_reset_credits: { available_count: 0 } }),
    async () => { throw new Error("offline"); },
  ]) {
    r.response = response;
    await alerts.check();
    assert.equal(alerts.reading("a"), undefined);
    const saved = JSON.parse(fs.readFileSync(r.file, "utf8")).a;
    assert.equal(saved.count, 2);
    assert.equal(saved.unknown, true);
  }
  assert.deepEqual(r.notices, []);
});

test("valid credits notify once across accounts and restarts, including warnings at 48 hours", async (t) => {
  const r = rig(t, ["a", "b"]);
  const expiry = START + 50 * HOUR;
  r.response = async (endpoint, c) => endpoint.endsWith("/usage") ? usage(c.accountId, 2) : list(2, [credit(`secret-id-${c.id}`, expiry), credit(`other-id-${c.id}`, expiry + 72 * HOUR), credit("old", START, "consumed")]);
  let alerts = r.start();
  alerts.reconcile(true);
  await alerts.check();
  assert.deepEqual(r.notices, ["available"]);
  assert.deepEqual(alerts.reading("a"), { count: 2, expires_at: expiry / 1000 });
  const raw = fs.readFileSync(r.file, "utf8");
  assert.doesNotMatch(raw, /secret-id|other-id|private-credit-title|private-access-token/);
  assert.match(raw, /"[a-f0-9]{64}"/);
  if (process.platform !== "win32") assert.equal(fs.statSync(r.file).mode & 0o777, 0o600);

  alerts.reconcile(false);
  assert.equal(alerts.reading("a"), undefined);
  alerts = r.start();
  alerts.reconcile(true);
  r.now += 2 * HOUR;
  assert.equal(alerts.reading("a"), undefined, "persisted readings age out");
  await alerts.check();
  assert.deepEqual(r.notices, ["available", "expiring"]);
  alerts.reconcile(false);
  alerts = r.start();
  alerts.reconcile(true);
  await alerts.check();
  assert.deepEqual(r.notices, ["available", "expiring"]);
});

test("drain waits for a delayed grant to reach disk even after the watcher stops", async (t) => {
  const r = rig(t);
  fs.writeFileSync(path.join(r.home, "chatgpt-auth.json"), JSON.stringify({ accessToken: "old", refreshToken: "old-refresh", accountId: "fixture", expiresAt: START, source: "own" }));
  const grant = Promise.withResolvers<Response>();
  const pool = new ChatGptAccountPool({ home: r.home, mode: "own", log: new Logger(null, 1e9, 0, false),
    now: () => START, fetch: () => grant.promise });
  const alerts = new ResetAlerts(r.file, () => ({ storedCredentials: async () => { await pool.refreshDue(true); return pool.peekCredentials(); },
    fetchWham: async () => { r.calls.push("unexpected"); return usage("fixture", 0); } }), { notify: () => {} });
  alerts.reconcile(true);
  const check = alerts.check();
  alerts.reconcile(false);
  let settled = false;
  const drain = settleChatGptRefreshes().then(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  grant.resolve(Response.json({ access_token: "new", refresh_token: "rotated", expires_in: 3600 }));
  await drain;
  assert.equal(readChatGptAccounts(r.home)[0]?.refreshToken, "rotated");
  await check;
  assert.deepEqual(r.calls, []);
});

test("count-only increases survive restart, absorb IDs once, then detect replacement and expiry", async (t) => {
  const r = rig(t);
  const expiry = START + 10_000;
  let item = credit("one", expiry, "unknown");
  r.response = async (endpoint, c) => endpoint.endsWith("/usage") ? usage(c.accountId, 1) : list(1, [item]);
  let alerts = r.start();
  alerts.reconcile(true);
  await alerts.check();
  assert.deepEqual(r.notices, ["available"]);
  alerts.reconcile(false);
  alerts = r.start();
  alerts.reconcile(true);
  item = credit("one", expiry);
  await alerts.check();
  assert.deepEqual(r.notices, ["available", "expiring"]);
  item = credit("two", expiry);
  await alerts.check();
  assert.deepEqual(r.notices, ["available", "expiring", "available", "expiring"]);
  r.now = expiry - 1;
  assert.equal(alerts.reading("a")?.count, 1);
  r.now++;
  assert.equal(alerts.reading("a"), undefined);
});

test("switching source aborts the old pass without discarding deduplication", async (t) => {
  const r = rig(t);
  const delayed = Promise.withResolvers<Response>();
  let source = { storedCredentials: async () => [credential("a")], fetchWham: async () => usage("remote-a", 0) };
  const alerts = new ResetAlerts(r.file, () => source, { notify: kind => r.notices.push(kind) });
  t.after(() => alerts.reconcile(false));
  source.fetchWham = async () => usage("remote-a", 1);
  alerts.reconcile(true);
  await alerts.check();
  source.fetchWham = () => delayed.promise;
  const old = alerts.check();
  await Promise.resolve();
  source = { ...source, fetchWham: async () => usage("remote-a", 1) };
  alerts.reconcile(true);
  delayed.resolve(usage("remote-a", 2));
  await old;
  await alerts.check();
  assert.deepEqual(r.notices, ["available"]);
  assert.equal(alerts.reading("a")?.count, 1);
});

test("failed launch releases only the failed kind across restarts", async (t) => {
  const r = rig(t);
  const warnings: string[] = [];
  r.response = async (endpoint, c) => endpoint.endsWith("/usage") ? usage(c.accountId, 1) : list(1, [credit("one", START + HOUR)]);
  const alerts = new ResetAlerts(r.file, () => ({ storedCredentials: async () => [credential("a")], fetchWham: r.response }), {
    now: () => r.now, warn: message => warnings.push(message), notify: kind => {
      if (kind === "available") throw Object.assign(new Error("private"), { code: "ENOENT" });
      r.notices.push(kind);
    },
  });
  alerts.reconcile(true);
  await alerts.check();
  alerts.reconcile(false);
  assert.deepEqual(warnings, ["chatgpt reset alerts: notification failed"]);
  const restarted = r.start();
  restarted.reconcile(true);
  await restarted.check();
  await restarted.check();
  assert.deepEqual(r.notices, ["expiring", "available"]);
});

test("429 from either endpoint pauses the entire monitor, respecting Retry-After and the minimum", async (t) => {
  const r = rig(t, ["a", "b"]);
  const alerts = r.start();
  alerts.reconcile(true);
  r.response = async () => new Response(null, { status: 429, headers: { "Retry-After": "3" } });
  await alerts.check();
  assert.deepEqual(r.calls, ["a/wham/usage"]);
  r.now += RESET_INTERVAL_MS - 1;
  await alerts.check();
  assert.equal(r.calls.length, 1);
  r.now++;
  const until = r.now + HOUR;
  r.response = async (endpoint, c) => endpoint.endsWith("/usage") ? usage(c.accountId, 1) : new Response(null, { status: 429, headers: { "Retry-After": new Date(until).toUTCString() } });
  await alerts.check();
  assert.deepEqual(r.calls.slice(1), ["a/wham/usage", "a/wham/rate-limit-reset-credits"]);
  assert.deepEqual(alerts.reading("a"), { count: 1 });
  r.now = until - 1;
  await alerts.check();
  assert.equal(r.calls.length, 3);
  r.now++;
  r.response = async (_endpoint, c) => usage(c.accountId, 0);
  await alerts.check();
  assert.deepEqual(r.calls.slice(3), ["a/wham/usage", "b/wham/usage"]);
});

test("the adapter uses stored credentials and existing WHAM headers; /api/limits shows recent opted-in readings", async (t) => {
  const r = rig(t);
  const provider: ChatGptProvider = { type: "chatgpt", auth: "own", url: "https://codex.example.test/backend-api/", resetAlerts: true };
  const cfg: Config = { ...DEFAULTS, admin: { port: 0 }, providers: { gpt: provider, off: { ...provider, resetAlerts: false } } };
  const file = path.join(r.home, "config.json");
  fs.writeFileSync(file, JSON.stringify(cfg));
  assert.equal((new ConfigStore(file).get().providers.gpt as ChatGptProvider).resetAlerts, true);
  assert.match(validate({ ...cfg, providers: { gpt: { ...provider, resetAlerts: "true" } as unknown as ChatGptProvider } }).join("\n"), /resetAlerts must be a boolean/);
  fs.writeFileSync(path.join(r.home, "chatgpt-auth.json"), JSON.stringify({ accessToken: "test-only", accountId: "fixture", expiresAt: Date.now() + HOUR, source: "own" }));
  const nativeFetch = globalThis.fetch;
  const expiry = START + 5 * HOUR;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    if (url.hostname === "127.0.0.1") return nativeFetch(input, init);
    assert.equal(url.origin, "https://codex.example.test");
    assert.equal(init?.method, "GET");
    assert.equal(init?.redirect, "error");
    assert.deepEqual(init?.headers, { authorization: "Bearer test-only", "chatgpt-account-id": "fixture", originator: "codex_cli_rs", accept: "application/json" });
    r.calls.push(url.pathname);
    if (url.pathname === "/backend-api/wham/usage") return usage("fixture", 1);
    assert.equal(url.pathname, "/backend-api/wham/rate-limit-reset-credits");
    return list(1, [credit("private-test-credit", expiry)]);
  });
  const log = new Logger(null, 1e9, 0, false);
  const adapter = new ChatGptAdapter("gpt", provider, r.home, log);
  const alerts = new ResetAlerts(r.file, () => adapter, { now: () => r.now, notify: () => {} });
  alerts.reconcile(true);
  t.after(() => alerts.reconcile(false));
  await alerts.check();
  assert.equal(r.calls.length, 2);
  const admin = await startAdmin({
    config: () => cfg, configFile: file, log, stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 0, completed: 0, failed: 0 }),
    health: () => 0, version: "test", requests: new RequestLog(path.join(r.home, "requests.jsonl")),
    chatgpt: () => ({ auth: {}, quota: {}, accounts: () => ({ gpt: adapter.accountStatus(), off: adapter.accountStatus() }), resets: id => alerts.reading(id) }),
  });
  t.after(() => admin.close());
  const get = async (): Promise<LimitsProvider[]> => {
    const res = await fetch(`http://127.0.0.1:${admin.port}/api/limits`);
    assert.equal(res.status, 200);
    return (await res.json() as { providers: LimitsProvider[] }).providers;
  };
  const rows = await get();
  assert.deepEqual(rows.map(row => row.provider), ["gpt"]);
  assert.deepEqual(rows[0]?.accounts[0]?.resets, { count: 1, expires_at: expiry / 1000 });
  assert.deepEqual(rows[0]?.accounts[0]?.windows, []);
  provider.resetAlerts = false;
  assert.deepEqual(await get(), []);
  provider.resetAlerts = true;
  r.now += RESET_INTERVAL_MS * 2 + 1;
  assert.deepEqual(await get(), []);
  assert.equal(r.calls.length, 2, "limits requests do not start a reset check");
});
