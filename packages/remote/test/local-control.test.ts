import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { loadConfig, saveConfig } from "../src/config.ts";
import { LocalControl, isLoopback, localSecret } from "../src/local-control.ts";
import { ModInbox } from "../src/mod-inbox.ts";
import { SettingsJobs } from "../src/settings-jobs.ts";
import { HostServer } from "../src/server.ts";
import { ExpoNotifier } from "../src/expo-push.ts";
import { posixModes } from "../../../test/capabilities.ts";

async function fixture(t: import("node:test").TestContext, relay?: string, listen = "127.0.0.1", mod?: import("../src/local-control.ts").ModHost, launches?: import("../src/local-control.ts").LaunchHost,
  appState?: import("../src/local-control.ts").AppStateHost) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ripple-local-"));
  const cfg = loadConfig(dir);
  if (relay) cfg.relay = relay;
  saveConfig(cfg, dir);
  const logs: string[] = [];
  const push = new ExpoNotifier({ dir, send: async () => "sent", seenRecently: () => false, log: line => logs.push(line) });
  push.subscribe("offline-phone", "ExpoPushToken[offline]", "en");
  let host: HostServer;
  const outcomes: string[] = [];
  const inbox = new ModInbox(() => true, (_offer, outcome, reason) => outcomes.push(reason ? `${outcome}:${reason}` : outcome), undefined, undefined, undefined, line => logs.push(line));
  const settingsJobs = new SettingsJobs();
  t.after(() => { inbox.close(); settingsJobs.close(); });
  const local = new LocalControl({ dir, config: cfg, version: "test", hostPublicKey: "public-key", inbox, settingsJobs, phones: () => host.phones(), rotate: token => host.rotateToken(token), ...(mod ? { mod } : {}), ...(launches ? { launches } : {}), ...(appState ? { appState } : {}) });
  host = new HostServer({
    listen, port: 0, token: cfg.token, webDir: fileURLToPath(new URL("../web", import.meta.url)),
    sessions: { list: () => [], groups: () => undefined, pollDesktop: async () => {}, pollQueued: () => {}, tailUnwatched: () => {}, watchAttached: () => {} } as never,
    router: { status: async () => ({ ok: true, proxyEnv: {} }), models: async () => [] },
    hostName: "test", version: "test", recentCli: async () => [], log: line => logs.push(line), local,
    pushDevices: () => push.devices(), clearPush: () => { for (const id of push.devices()) push.unsubscribe(id); },
  });
  await host.listen();
  t.after(async () => { await host.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const secret = localSecret(dir);
  const base = `http://127.0.0.1:${host.address().port}`;
  const call = (route: string, body?: unknown) => fetch(`${base}/local/${route}`, { headers: { "x-ripple-local": secret }, ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) });
  return { dir, cfg, host, local, logs, push, call, base, secret, inbox, outcomes, settingsJobs };
}

async function hello(t: import("node:test").TestContext, port: number, token: string, id = "online-phone") {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  ws.on("error", () => {});
  t.after(() => ws.terminate());
  await once(ws, "open");
  const message = once(ws, "message");
  ws.send(JSON.stringify({ t: "hello", token, clientId: id }));
  const [frame] = await message;
  return { ws, frame: JSON.parse(String(frame)) as { t: string } };
}

test("refresh is authenticated, refuses a busy host and only requests self-exit after idle reservation", async t => {
  const f = await fixture(t);
  let busy = true, reservations = 0, exits = 0;
  const local = new LocalControl({ dir: f.dir, config: f.cfg, version: "old", hostPublicKey: "public", phones: () => [], rotate() {},
    prepareRefresh: () => { reservations++; return !busy; }, refresh: () => { exits++; } });
  const server = http.createServer((req, res) => { void local.handle(req, res); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/local/refresh`;
  assert.equal((await fetch(url, { method: "POST" })).status, 403);
  assert.equal(reservations, 0);
  const refresh = () => fetch(url, { method: "POST", headers: { "x-ripple-local": f.secret } });
  assert.equal((await refresh()).status, 409); assert.equal(exits, 0);
  busy = false;
  assert.equal((await refresh()).status, 200); assert.equal(exits, 1);
});

test("the sleeping route is authenticated and takes the relay's watch away before it answers", async t => {
  const f = await fixture(t);
  let calls = 0;
  const local = new LocalControl({ dir: f.dir, config: f.cfg, version: "test", hostPublicKey: "public", phones: () => [], rotate() {},
    sleeping: () => { calls++; return true; } });
  const server = http.createServer((req, res) => { void local.handle(req, res); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/local/sleeping`;
  assert.equal((await fetch(url, { method: "POST" })).status, 403);
  assert.equal(calls, 0);
  const answer = await fetch(url, { method: "POST", headers: { "x-ripple-local": f.secret } });
  assert.equal(answer.status, 200);
  assert.deepEqual(await answer.json(), { ok: true, unwatched: true });
  assert.equal(calls, 1);
  assert.equal((await fetch(url, { headers: { "x-ripple-local": f.secret } })).status, 404, "only a POST says it");
});

test("the sleeping route waits for the unwatch to leave and says so honestly", async t => {
  const f = await fixture(t);
  let flushed = false;
  let settle: (() => void) | null = null;
  const local = new LocalControl({ dir: f.dir, config: f.cfg, version: "test", hostPublicKey: "public", phones: () => [], rotate() {},
    sleeping: () => new Promise<boolean>(resolve => { settle = () => resolve(flushed); }) });
  const server = http.createServer((req, res) => { void local.handle(req, res); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/local/sleeping`;
  const ask = (): Promise<unknown> => fetch(url, { method: "POST", headers: { "x-ripple-local": f.secret } }).then(r => r.json());
  // Still in the send buffer at the deadline: queued is not delivered.
  let answer = ask();
  while (!settle) await new Promise(resolve => setImmediate(resolve));
  (settle as () => void)();
  assert.deepEqual(await answer, { ok: true, unwatched: false });
  settle = null;
  flushed = true;
  answer = ask();
  while (!settle) await new Promise(resolve => setImmediate(resolve));
  (settle as () => void)();
  assert.deepEqual(await answer, { ok: true, unwatched: true });
});

test("local control requires both a loopback socket and the one persistent 0600 secret", async t => {
  const f = await fixture(t);
  assert.equal(localSecret(f.dir), f.secret);
  if (posixModes) assert.equal(fs.statSync(path.join(f.dir, "local.secret")).mode & 0o777, 0o600);
  for (const address of ["127.0.0.1", "127.0.0.2", "::1", "::ffff:127.0.0.1"]) assert.equal(isLoopback(address), true);
  for (const address of [undefined, "10.0.0.1", "100.64.0.1", "::ffff:192.168.1.2"]) assert.equal(isLoopback(address), false);
  for (const headers of [{}, { "x-ripple-local": "wrong" }, { "x-forwarded-for": "127.0.0.1" }]) {
    assert.equal((await fetch(`${f.base}/local/status`, { headers })).status, 403);
  }
  assert.equal((await f.call("status")).status, 200);
  // Socket boundary, not X-Forwarded-For: emulate a LAN socket even with a correct secret.
  const lan = http.createServer((req, res) => {
    Object.defineProperty(req.socket, "remoteAddress", { value: "192.168.1.23" });
    void f.local.handle(req, res);
  });
  await new Promise<void>(resolve => lan.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => lan.close(() => resolve())));
  const address = lan.address();
  assert.ok(address && typeof address !== "string");
  assert.equal((await fetch(`http://127.0.0.1:${address.port}/local/pairing`, { headers: { "x-ripple-local": f.secret, "x-forwarded-for": "127.0.0.1" } })).status, 403);
});

test("a specific interface bind adds only local control on IPv4 loopback", async t => {
  const f = await fixture(t, undefined, "::1");
  assert.equal((await f.call("status")).status, 200);
  assert.equal((await fetch(`${f.base}/healthz`)).status, 404);
  assert.equal((await fetch(`http://[::1]:${f.host.address().port}/healthz`)).status, 200);
  assert.equal((await fetch(`${f.base}/local/status`)).status, 403);
});

test("pairing returns direct or relay URL and QR SVG without any credential logs", async t => {
  for (const relay of [undefined, "https://relay.example"]) {
    const f = await fixture(t, relay);
    const response = await f.call("pairing");
    assert.equal(response.headers.get("cache-control"), "no-store");
    const pairing = await response.json() as { url: string; svg: string };
    const url = new URL(pairing.url);
    assert.equal(url.origin, relay ?? `http://127.0.0.1:${f.cfg.port}`);
    assert.equal(new URLSearchParams(url.hash.slice(1)).get("pair"), f.cfg.token);
    if (relay) assert.equal(new URLSearchParams(url.hash.slice(1)).get("hpk"), "public-key");
    assert.match(pairing.svg, /^<svg\s/);
    assert.match(pairing.svg, /<path/);
    assert.equal(f.logs.join("\n").includes(f.cfg.token), false);
    assert.equal(f.logs.join("\n").includes(pairing.url), false);
    const status = await (await f.call("status")).json() as { mode: string; pushReady: boolean };
    assert.equal(status.mode, relay ? "relay" : "local-only");
    assert.equal(status.pushReady, !!relay);
    assert.equal(JSON.stringify(status).includes(f.cfg.token), false);
  }
});

test("rotate immediately drops authenticated sockets, clears push, and refuses the old token", async t => {
  const f = await fixture(t);
  const old = f.cfg.token;
  const online = await hello(t, f.host.address().port, old);
  assert.equal(online.frame.t, "ready");
  const status = await (await f.call("status")).json() as { phones: { clientId: string; connected: boolean; push: boolean }[] };
  assert.deepEqual(status.phones.map(p => [p.clientId, p.connected, p.push]), [["offline-phone", false, true], ["online-phone", true, false]]);
  const closed = once(online.ws, "close");
  assert.deepEqual(await (await f.call("rotate", {})).json(), { ok: true });
  await closed;
  assert.notEqual(loadConfig(f.dir, false).token, old);
  assert.deepEqual(f.push.devices(), []);
  assert.deepEqual(new ExpoNotifier({ dir: f.dir, send: async () => "sent", seenRecently: () => false, log: () => {} }).devices(), []);
  assert.equal((await hello(t, f.host.address().port, old)).frame.t, "denied");
  assert.equal((await hello(t, f.host.address().port, loadConfig(f.dir, false).token)).frame.t, "ready");
  const pairing = await (await f.call("pairing")).json() as { url: string };
  assert.equal(new URLSearchParams(new URL(pairing.url).hash.slice(1)).get("pair"), f.cfg.token);
});

test("held reads wake for offers, steers and stops; a legacy read never waits", async t => {
  const f = await fixture(t);
  const samples: number[] = [];
  for (let i = 0; i < 30; i++) {
    const sessionId = `held-${i}`, itemId = `offer-${i}`, stop = i % 3 === 2;
    const read = f.call(`inbox?session=${sessionId}&caps=steer,wait${stop ? ",stops" : ""}`);
    for (let n = 0; n < 200 && !f.inbox.present(sessionId, Date.now()); n++) await delay(2);
    assert.ok(f.inbox.present(sessionId, Date.now()));
    if (stop) {
      assert.ok(f.inbox.busy(sessionId, Date.now()));
      void f.inbox.offer({ sessionId, itemId: `later-${i}`, text: "queued", offeredAt: Date.now() }, 5000);
      await delay(5);
    }
    const start = performance.now();
    const offered = f.inbox.offer({ sessionId, itemId, text: "", offeredAt: Date.now(), ...(stop ? { kind: "abort" } : i % 3 ? { steer: true } : {}) }, 1000);
    const body = await (await read).json() as { wait?: boolean; offers: { itemId: string; rev: number }[] };
    assert.equal(body.wait, true);
    assert.deepEqual(body.offers.map(o => o.itemId), [itemId]);
    assert.equal((await f.call("inbox/claim", { itemId, rev: body.offers[0]!.rev })).status, 200);
    samples.push(performance.now() - start);
    assert.equal(await offered, "claimed");
    f.inbox.result(itemId, "submitted");
  }
  samples.sort((a, b) => a - b);
  t.diagnostic(`loopback offer→claim n=30 p50=${samples[15]!.toFixed(2)}ms p90=${samples[27]!.toFixed(2)}ms`);
  assert.ok(samples[15]! < 100);
  assert.equal(f.logs.filter(line => line.includes("steer=1")).length, 30);
  const start = performance.now();
  assert.equal((await f.call("inbox?session=legacy&caps=steer")).status, 200);
  assert.ok(performance.now() - start < 1000);
});

test("inbox routes authenticate, validate and enforce first-wins without logging text", async t => {
  const f = await fixture(t);
  const offered = f.inbox.offer({ sessionId: "cli-1", itemId: "item-1", text: "private inbox text", offeredAt: 123 }, 1000);
  assert.equal((await fetch(`${f.base}/local/inbox?session=cli-1`)).status, 403);
  assert.equal((await f.call("inbox")).status, 400);
  assert.deepEqual(await (await f.call("inbox?session=other")).json(), { offers: [] });
  assert.deepEqual(await (await f.call("inbox?session=cli-1")).json(), { offers: [{ sessionId: "cli-1", itemId: "item-1", text: "private inbox text", offeredAt: 123, rev: 1 }] });
  for (const bad of [null, [], {}, { itemId: "bad id" }, { itemId: "item-1", extra: true }]) assert.equal((await f.call("inbox/claim", bad)).status, 400);
  assert.equal((await f.call("inbox/result", { itemId: "item-1", outcome: "other" })).status, 400);
  assert.equal((await f.call("inbox/result", { itemId: "item-1", outcome: "submitted" })).status, 409);
  // The claim's answer carries the claim's number, for the mod to echo on its result.
  assert.deepEqual(await (await f.call("inbox/claim", { itemId: "item-1" })).json(), { ok: true, claim: 1 });
  assert.equal(await offered, "claimed");
  assert.equal((await f.call("inbox/claim", { itemId: "item-1" })).status, 409);
  assert.equal((await f.call("inbox/result", { itemId: "item-1", outcome: "submitted" })).status, 200);
  assert.deepEqual(f.outcomes, ["submitted"]);
  assert.equal((await f.call("inbox/result", { itemId: "item-1", outcome: "submitted" })).status, 409);
  assert.equal((await fetch(`${f.base}/local/inbox/claim`, { method: "POST", headers: { "x-ripple-local": f.secret }, body: "x".repeat(4097) })).status, 400);
  assert.equal(f.logs.join("\n").includes("private inbox text"), false);
});

test("a result sent again for an earlier claim of an item never settles its later claim", async t => {
  const f = await fixture(t);
  void f.inbox.offer({ sessionId: "cli-1", itemId: "item-r", text: "x", offeredAt: 1 }, 1000);
  const first = await (await f.call("inbox/claim", { itemId: "item-r" })).json() as { claim: number };
  assert.equal(typeof first.claim, "number");
  // The host recorded the failure; the mod's copy of that answer was lost.
  assert.equal((await f.call("inbox/result", { itemId: "item-r", outcome: "failed", reason: "threw", claim: first.claim })).status, 200);
  // The person sent it now: offered and claimed again.
  void f.inbox.offer({ sessionId: "cli-1", itemId: "item-r", text: "x", offeredAt: 2 }, 1000);
  const second = await (await f.call("inbox/claim", { itemId: "item-r" })).json() as { claim: number };
  assert.notEqual(second.claim, first.claim);
  // The mod sends the first result again: refused, and the new claim stays open.
  assert.equal((await f.call("inbox/result", { itemId: "item-r", outcome: "failed", reason: "threw", claim: first.claim })).status, 409);
  assert.equal(f.inbox.claimed("item-r"), true);
  assert.deepEqual(f.outcomes, ["failed:threw"]);
  // The real result of the new claim is taken.
  assert.equal((await f.call("inbox/result", { itemId: "item-r", outcome: "submitted", claim: second.claim })).status, 200);
  assert.deepEqual(f.outcomes, ["failed:threw", "submitted"]);
  // A result without a number (a mod that predates it) settles the current claim as before.
  void f.inbox.offer({ sessionId: "cli-1", itemId: "item-r", text: "x", offeredAt: 3 }, 1000);
  assert.equal((await f.call("inbox/claim", { itemId: "item-r" })).status, 200);
  assert.equal((await f.call("inbox/result", { itemId: "item-r", outcome: "submitted" })).status, 200);
  for (const claim of [0, -1, 1.5, "3", null]) assert.equal((await f.call("inbox/result", { itemId: "item-r", outcome: "submitted", claim })).status, 400);
  assert.equal((await f.call("inbox/claim", { itemId: "item-r", claim: 1 })).status, 400);
});

test("a result for a claim whose window ran out still settles it by its own number, and not a later claim", async () => {
  const now = 1_000;
  const outcomes: string[] = [];
  const inbox = new ModInbox(() => true, (_offer, outcome, reason) => outcomes.push(reason ? `${outcome}:${reason}` : outcome), 20, () => {}, 60_000, () => {}, () => now);
  inbox.listen("s1", now);
  void inbox.offer({ sessionId: "s1", itemId: "lapse", text: "", offeredAt: now }, 1000);
  assert.equal(inbox.claim("lapse"), true);
  const old = inbox.claimToken("lapse")!;
  await delay(60);
  assert.deepEqual(outcomes, ["failed:timeout"]);
  void inbox.offer({ sessionId: "s1", itemId: "lapse", text: "", offeredAt: now }, 1000);
  assert.equal(inbox.claim("lapse"), true);
  const current = inbox.claimToken("lapse")!;
  assert.notEqual(current, old);
  // The old claim's own late result is still taken (it settles that item as it always did); the new claim is not touched.
  const late: string[] = [];
  inbox.late = (_offer, outcome) => late.push(outcome);
  assert.equal(inbox.result("lapse", "submitted", undefined, old + 100), false);
  assert.equal(inbox.result("lapse", "submitted", undefined, old), true);
  assert.deepEqual(late, ["submitted"]);
  assert.equal(inbox.claimed("lapse"), true);
  assert.deepEqual(outcomes, ["failed:timeout"]);
  assert.equal(inbox.result("lapse", "submitted", undefined, current), true);
  inbox.close();
});

test("an inbox read may carry the mode the mod read from its engine, and nothing but a mode's letters", async t => {
  const f = await fixture(t);
  const mark = f.inbox.modeMark();
  assert.equal((await f.call("inbox?session=cli-mode&caps=steer&mode=bypassPermissions")).status, 200);
  assert.equal(f.inbox.reportsMode("cli-mode", Date.now()), true);
  assert.equal(await f.inbox.readMode("cli-mode", mark - 1, "bypassPermissions", 50), "bypassPermissions");
  for (const bad of ["", "a%20b", "plan%26x%3D1"]) assert.equal((await f.call(`inbox?session=cli-mode&mode=${bad}`)).status, 400);
  assert.equal((await f.call("inbox?session=cli-mode&mode=plan&mode=default")).status, 400);
  assert.equal(f.inbox.reportsMode("cli-other", Date.now()), false);
  // A single read without one (the engine served none this once) does not end it; half a minute without one does.
  assert.equal((await f.call("inbox?session=cli-mode&caps=steer")).status, 200);
  assert.equal(f.inbox.reportsMode("cli-mode", Date.now()), true);
  assert.equal(f.inbox.lastMode("cli-mode"), "bypassPermissions");
  assert.equal((await f.call("inbox?session=cli-mode&caps=steer&mode=default")).status, 200);
  assert.equal(f.inbox.reportsMode("cli-mode", Date.now() + 7_000), true);
  assert.equal(f.inbox.reportsMode("cli-mode", Date.now() + 31_000), false);
});

test("an inbox read may say which items the mod still holds, and a read without it says nothing either way", async t => {
  const f = await fixture(t);
  assert.equal((await f.call("inbox?session=cli-hold&caps=steer&holding=item-1,item-2")).status, 200);
  assert.equal(f.inbox.holds("cli-hold", "item-2"), true);
  assert.equal(f.inbox.holds("cli-hold", "item-3"), false);
  assert.equal((await f.call("inbox?session=cli-hold&caps=steer&holding=")).status, 200);
  assert.equal(f.inbox.holds("cli-hold", "item-2"), false, "an empty list holds nothing");
  assert.equal((await f.call("inbox?session=cli-hold&caps=steer")).status, 200);
  assert.equal(f.inbox.holds("cli-hold", "item-2"), undefined, "an older mod reports nothing");
  for (const bad of ["a%20b", "a,,b", ",a", Array.from({ length: 21 }, (_, n) => `i${n}`).join(",")]) assert.equal((await f.call(`inbox?session=cli-hold&holding=${bad}`)).status, 400);
  assert.equal((await f.call("inbox?session=cli-hold&holding=a&holding=b")).status, 400);
});

test("a claim may name the offer's revision, and one for an offer since replaced is refused", async t => {
  const f = await fixture(t);
  void f.inbox.offer({ sessionId: "cli-rev", itemId: "item-r", text: "x", offeredAt: 1 }, 1000);
  const first = (await (await f.call("inbox?session=cli-rev")).json() as { offers: { rev: number }[] }).offers[0]!.rev;
  // Send Now replaces the queue's offer of the same message.
  f.inbox.withdraw("item-r");
  const replaced = f.inbox.offer({ sessionId: "cli-rev", itemId: "item-r", text: "x", offeredAt: 2, steer: true, sentAt: 2 }, 1000);
  for (const bad of [0, -1, 1.5, "1"]) assert.equal((await f.call("inbox/claim", { itemId: "item-r", rev: bad })).status, 400);
  assert.equal((await f.call("inbox/claim", { itemId: "item-r", rev: first })).status, 409);
  const second = (await (await f.call("inbox?session=cli-rev")).json() as { offers: { rev: number }[] }).offers[0]!.rev;
  assert.ok(second > first);
  assert.equal((await f.call("inbox/claim", { itemId: "item-r", rev: second })).status, 200);
  assert.equal(await replaced, "claimed");
});

test("a failed inbox result carries its reason class, and the log has one line per offer, claim and result without the text", async t => {
  const f = await fixture(t);
  const offered = f.inbox.offer({ sessionId: "cli-123456789", itemId: "item-2", text: "secret words", offeredAt: 1 }, 1000);
  // The engine's own words are never a reason: only the fixed classes are taken.
  for (const reason of ["the session was stopped and nobody has sent input since", "timeout", "", 3]) {
    assert.equal((await f.call("inbox/result", { itemId: "item-2", outcome: "failed", reason })).status, 400);
  }
  assert.equal((await f.call("inbox/claim", { itemId: "item-2", reason: "threw" })).status, 400);
  assert.equal((await f.call("inbox/claim", { itemId: "item-2" })).status, 200);
  assert.equal(await offered, "claimed");
  assert.equal((await f.call("inbox/result", { itemId: "item-2", outcome: "failed", reason: "drop:stopped" })).status, 200);
  assert.deepEqual(f.outcomes, ["failed:drop:stopped"]);
  const lines = f.logs.filter(line => line.startsWith("[mod inbox]"));
  assert.deepEqual(lines, [
    "[mod inbox] offer s=cli-1234 item=item-2 kind=prompt",
    "[mod inbox] claim ok s=cli-1234 item=item-2 kind=prompt",
    "[mod inbox] result outcome=failed reason=drop:stopped s=cli-1234 item=item-2 kind=prompt",
  ]);
  assert.equal(f.logs.join("\n").includes("secret words"), false);
});

test("an offer a mod keeps leaving is logged once when it expires, not on every repeat", async t => {
  const f = await fixture(t);
  for (let round = 0; round < 3; round++) assert.equal(await f.inbox.offer({ sessionId: "cli-1", itemId: "item-3", text: "x", offeredAt: 1 }, 5), "expired");
  assert.deepEqual(f.logs.filter(line => line.startsWith("[mod inbox]")), ["[mod inbox] offer s=cli-1 item=item-3 kind=prompt", "[mod inbox] expired s=cli-1 item=item-3 kind=prompt"]);
});

test("the mod poll's send time reaches the host as a number, and a malformed one is refused before it does", async t => {
  const polls: unknown[][] = [];
  const mod = {
    modApprovalStart: async () => ({ state: "hold" as const }),
    modApprovalPoll: async (askId: string, waitMs?: number, sentAt?: number) => { polls.push([askId, waitMs, sentAt]); return { state: "pending" }; },
    modApprovalDone: () => ({}),
    reportMoved: () => true,
  };
  const f = await fixture(t, undefined, "127.0.0.1", mod);
  const poll = (query: string) => fetch(`${f.base}/local/mod/approval?${query}`, { headers: { "x-ripple-local": f.secret } });
  assert.deepEqual(await (await poll("askId=ask-1&sentAt=1700000000000")).json(), { state: "pending" });
  assert.equal((await poll("askId=ask-1")).status, 200, "a mod that sends no send time is answered as before");
  for (const bad of ["sentAt=", "sentAt=-5", "sentAt=1.5", "sentAt=soon", "sentAt=1&sentAt=2", `sentAt=${"9".repeat(16)}`]) {
    assert.equal((await poll(`askId=ask-1&${bad}`)).status, 400, bad);
  }
  assert.deepEqual(polls, [["ask-1", undefined, 1700000000000], ["ask-1", undefined, undefined]]);
});

test("mod routes authenticate and validate, hand approvals and move reports to the host, and refuse what the host did not expect", async t => {
  const calls: unknown[][] = [];
  const mod = {
    modApprovalStart: async (req: unknown) => { calls.push(["start", req]); return { state: "hold" as const }; },
    modApprovalPoll: async (askId: string) => { calls.push(["poll", askId]); return { state: "pending" }; },
    modApprovalDone: (askId: string) => { calls.push(["done", askId]); return {}; },
    reportMoved: (itemId: string, from: string, to: string) => { calls.push(["moved", itemId, from, to]); return itemId === "claimed"; },
  };
  const f = await fixture(t, undefined, "127.0.0.1", mod);
  assert.equal((await fetch(`${f.base}/local/mod/approval`, { method: "POST", body: "{}" })).status, 403, "the secret is required");
  const valid = { askId: "ask-1", session: "cli-1", tool: "Bash", input: { command: "ls" }, suggestions: [], title: "" };
  assert.deepEqual(await (await f.call("mod/approval", valid)).json(), { state: "hold" });
  for (const bad of [{ ...valid, askId: "bad id" }, { ...valid, input: [] }, { ...valid, session: "" }, { ...valid, tool: "" }, { ...valid, suggestions: "x" }, { ...valid, title: 7 }, null, []]) {
    assert.equal((await f.call("mod/approval", bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await f.call("mod/approval", { ...valid, input: { command: "x".repeat(600 * 1024) } })).status, 400, "a request over the cap is refused, never started");
  assert.deepEqual(await (await f.call("mod/approval/poll")).status, 404, "an unknown mod route is not answered");
  assert.deepEqual(await (await fetch(`${f.base}/local/mod/approval?askId=ask-1`, { headers: { "x-ripple-local": f.secret } })).json(), { state: "pending" });
  assert.equal((await fetch(`${f.base}/local/mod/approval?askId=bad%20id`, { headers: { "x-ripple-local": f.secret } })).status, 400);
  assert.equal((await fetch(`${f.base}/local/mod/approval?askId=a&askId=b`, { headers: { "x-ripple-local": f.secret } })).status, 400);
  assert.equal((await f.call("mod/approval/done", { askId: "ask-1" })).status, 200);
  assert.equal((await f.call("mod/approval/done", {})).status, 400);
  assert.equal((await f.call("mod/moved", { itemId: "claimed", from: "cli-1", to: "cli-2" })).status, 200);
  assert.equal((await f.call("mod/moved", { itemId: "other", from: "cli-1", to: "cli-2" })).status, 409, "a move for an offer not claimed is refused");
  assert.equal((await f.call("mod/moved", { itemId: "claimed", from: "cli-1" })).status, 400);
  assert.deepEqual(calls.map(call => call[0]), ["start", "poll", "done", "moved", "moved"]);
  assert.deepEqual(calls[3], ["moved", "claimed", "cli-1", "cli-2"]);
});

test("the approval done route hands a phone answer back to the hook, and says nothing else", async t => {
  const mod = {
    modApprovalStart: async () => ({ state: "hold" as const }),
    modApprovalPoll: async () => ({ state: "pending" }),
    modApprovalDone: (askId: string) => askId === "answered-1" ? { answer: { behavior: "allow" as const } } : {},
    reportMoved: () => false,
  };
  const f = await fixture(t, undefined, "127.0.0.1", mod);
  assert.deepEqual(await (await f.call("mod/approval/done", { askId: "answered-1" })).json(), { ok: true, state: "answered", answer: { behavior: "allow" } });
  assert.deepEqual(await (await f.call("mod/approval/done", { askId: "other-1" })).json(), { ok: true });
});

test("settings job routes authenticate, validate and enforce one helper", async t => {
  const f = await fixture(t);
  f.settingsJobs.request({ jobId: "job-1", appSessionId: "local_target", cliSessionId: "cli-1", model: "private-model", createdAt: 1 });
  assert.equal((await fetch(`${f.base}/local/settings-jobs?exclude=local_helper`)).status, 403);
  for (const query of ["", "?exclude=bad%20id", "?exclude=a&exclude=b"]) assert.equal((await f.call(`settings-jobs${query}`)).status, 400);
  assert.deepEqual(await (await f.call("settings-jobs?exclude=local_target")).json(), { jobs: [] });
  assert.equal(((await (await f.call("settings-jobs?exclude=local_helper")).json()) as { jobs: unknown[] }).jobs.length, 1);
  for (const bad of [null, [], {}, { jobId: "bad id", helper: "a" }, { jobId: "job-1", helper: "a", extra: 1 }]) assert.equal((await f.call("settings-jobs/claim", bad)).status, 400);
  for (const bad of [{ jobId: "job-1", outcome: "other" }, { jobId: "job-1", outcome: "failed", detail: "x".repeat(1001) }]) assert.equal((await f.call("settings-jobs/result", bad)).status, 400);
  assert.equal((await f.call("settings-jobs/claim", { jobId: "job-1", helper: "local_target" })).status, 409);
  assert.equal((await f.call("settings-jobs/result", { jobId: "job-1", outcome: "applied" })).status, 409);
  assert.equal((await f.call("settings-jobs/claim", { jobId: "job-1", helper: "local_helper" })).status, 200);
  assert.equal((await f.call("settings-jobs/claim", { jobId: "job-1", helper: "local_helper" })).status, 409);
  assert.equal((await f.call("settings-jobs/result", { jobId: "job-1", outcome: "failed", detail: "refused" })).status, 200);
  assert.deepEqual(f.settingsJobs.status("local_target"), { jobId: "job-1", outcome: "failed", detail: "refused" });
  assert.equal((await fetch(`${f.base}/local/settings-jobs/claim`, { method: "POST", headers: { "x-ripple-local": f.secret }, body: "x".repeat(4097) })).status, 400);
  assert.equal(f.logs.join("\n").includes("private-model"), false);
});

test("settings validates before saving, preserves secrets and distinguishes running from pending config", async t => {
  const f = await fixture(t);
  const original = fs.readFileSync(path.join(f.dir, "host.json"), "utf8");
  for (const bad of [null, [], { bind: "0.0.0.0" }, { bind: "127.0.0.1" }, { relay: "http://remote.example" }, { relay: false }, { token: "injected" }]) {
    assert.equal((await f.call("settings", bad)).status, 400);
    assert.equal(fs.readFileSync(path.join(f.dir, "host.json"), "utf8"), original);
  }
  assert.deepEqual(await (await f.call("settings", { relay: "https://relay.example/path", bind: "local" })).json(), { restartRequired: true });
  const saved = loadConfig(f.dir, false);
  assert.equal(saved.relay, "https://relay.example");
  assert.equal(saved.token, f.cfg.token);
  assert.equal(saved.relaySecret, f.cfg.relaySecret);
  const pending = await (await f.call("status")).json() as { mode: string; restartRequired: boolean; settings: { relay: string } };
  assert.equal(pending.mode, "local-only");
  assert.equal(pending.restartRequired, true);
  // No busy callback (an embedder that never runs turns) reads as idle, never as missing.
  assert.equal((pending as { busy?: unknown }).busy, false);
  assert.equal(pending.settings.relay, saved.relay);
  assert.deepEqual(await (await f.call("settings", { relay: "off", bind: "local" })).json(), { restartRequired: false });
  assert.equal(loadConfig(f.dir, false).relay, undefined);
});

test("launch offers ride only a launch-capable inbox read, never a read for a Stop alone; claims and results are validated on their own", async t => {
  const { LaunchOffers, LAUNCH_BACKGROUND } = await import("../src/desktop-create.ts");
  const offers = new LaunchOffers(() => true);
  const results: unknown[] = [];
  const launches = { launchOffers: offers, launchClaim: (id: string, rev?: number, decline?: "mode") => decline ? offers.decline(id, decline, rev) : offers.claim(id, rev),
    launchResult: (body: unknown) => { results.push(body); return true; } };
  t.after(() => offers.close());
  const f = await fixture(t, undefined, "127.0.0.1", undefined, launches as never);
  void offers.offer({ launchId: "launch-1", sessionId: "parent", cwd: "/w", title: "t", prompt: "private words", background: LAUNCH_BACKGROUND, expect: {} }, 5_000);
  const read = async (caps: string) => await (await f.call(`inbox?session=parent&caps=${caps}`)).json() as { offers: unknown[]; launches?: { launchId: string; rev: number }[] };
  assert.equal((await read("command,steer")).launches, undefined, "an older mod is offered none");
  assert.equal((await read("command,steer,launch")).launches, undefined, "a mod built before the launch checks (it said `launch`) is offered none");
  assert.equal((await read("command,steer,applaunch,stops")).launches, undefined, "a read for a Stop alone is offered none");
  const [offer] = (await read("command,steer,applaunch")).launches!;
  assert.equal(offer!.launchId, "launch-1");
  assert.equal((await f.call("launch/claim", { launchId: "launch-1", rev: offer!.rev, extra: 1 })).status, 400);
  assert.equal((await f.call("launch/claim", { itemId: "launch-1" })).status, 400);
  assert.equal((await f.call("launch/claim", { launchId: "launch-1", rev: offer!.rev })).status, 200);
  assert.equal((await f.call("launch/claim", { launchId: "launch-1", rev: offer!.rev })).status, 409, "claimed once");
  assert.equal((await f.call("launch/result", { launchId: "launch-1", outcome: "started" })).status, 400, "a start names its child");
  assert.equal((await f.call("launch/result", { launchId: "launch-1", outcome: "started", childId: "local_abc", detached: true })).status, 200);
  assert.deepEqual(results, [{ launchId: "launch-1", outcome: "started", childId: "local_abc", detached: true }]);
  assert.equal(f.logs.join("\n").includes("private words"), false);
});

test("the app directory's route answers hellos and reports, and the host status carries its counts and nothing private", async t => {
  const { AppSessionDirectory } = await import("../src/app-session-directory.ts");
  let token = 0;
  const directory = new AppSessionDirectory({ token: () => `tok${++token}` });
  const f = await fixture(t, undefined, "127.0.0.1", undefined, undefined, directory);
  const probe = await f.call("appstate", { v: 1, kind: "hello", producer: "p-one" });
  assert.equal(probe.status, 200);
  assert.deepEqual(await probe.json(), { ok: true, epoch: directory.epoch, reporter: false, watching: false, beatMs: 5000 });
  const hello = await (await f.call("appstate", { v: 1, kind: "hello", producer: "p-one", app: "local_a", cli: "cli-1", generation: 0 })).json() as { lease: string; reporter: boolean; needFull?: true };
  assert.deepEqual([hello.reporter, hello.needFull], [true, true]);
  const row = { id: "local_a", title: "private title", cwd: "/Users/someone/secret-project", archived: false, pinned: true, state: "unread" };
  const report = { v: 1, kind: "report", producer: "p-one", epoch: directory.epoch, lease: hello.lease, seq: 1, mode: "full", observedAt: 1, capped: false, limit: 200, complete: { rows: true, sections: true }, rows: [row], sections: [] };
  assert.equal((await f.call("appstate", report)).status, 200);
  assert.equal((await f.call("appstate", { ...report, seq: 2, mode: "delta", lease: "someone-else" })).status, 409);
  assert.equal((await f.call("appstate", { ...report, rows: [{ ...row, link: "claude://x" }] })).status, 400, "the host checks the allowlist again");
  const status = await (await f.call("status")).json() as { appState: { scopes: { desktop: { records: number; fresh: number; reporter: { held: boolean } } } } };
  assert.deepEqual([status.appState.scopes.desktop.records, status.appState.scopes.desktop.fresh, status.appState.scopes.desktop.reporter.held], [1, 1, true]);
  const text = JSON.stringify(status.appState);
  for (const leaked of ["private title", "secret-project", "local_a", "cli-1", hello.lease]) assert.ok(!text.includes(leaked), leaked);
});

test("a host without the app directory answers its route as unknown and its status as before", async t => {
  const f = await fixture(t);
  assert.equal((await f.call("appstate", { v: 1, kind: "hello", producer: "p-one" })).status, 404);
  assert.equal("appState" in (await (await f.call("status")).json() as object), false);
});
