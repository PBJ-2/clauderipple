// Native Anthropic account rotation through the real TLS proxy. No request translation is involved:
// only the OAuth identity changes when one account is rate-limited or rejected.
import { test } from "node:test";
import { readLogged } from "./logged.ts";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import zlib from "node:zlib";

import { CertStore } from "../src/certs.ts";
import { DEFAULTS, type Config } from "../src/config.ts";
import { UpstreamHealth } from "../src/health.ts";
import { Logger } from "../src/log.ts";
import { ObservedClaudeCodeAuth } from "../src/providers/anthropic-observed.ts";
import { ClaudeCodeAuthStore, type ClaudeCodeCredentialReaders } from "../src/providers/anthropic.ts";
import { readClaudeAccountsFile, removeClaudeAccount, replaceClaudeOAuthAccount, saveClaudeOAuthAccount, updateClaudeAccount } from "../src/providers/anthropic-accounts.ts";
import { loginAuthKey } from "../src/providers/anthropic-identity.ts";
import { Proxy } from "../src/proxy.ts";
import { RequestLog } from "../src/requestlog.ts";
import { createCa, createLeaf } from "../src/x509.ts";

const noClaudeCodeCredentialReaders = { keychain: () => null, credentialsFile: () => null };

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

type Seen = { authorization?: string; apiKey?: string; currentOnly?: string; beta?: string; body: Record<string, unknown> };
/** `chunks`, when given, are written one by one as an event stream, and the end waits `holdEndMs`. */
type Reply = { status: number; headers?: Record<string, string>; body?: string | Buffer; chunks?: (string | Buffer)[]; holdEndMs?: number };

const POOL: Config["providers"][string] = { type: "anthropic", auth: "claude-code", accountPool: true, models: [{ id: "claude-opus-5" }] };

/** Client model names the model-family tests send: each routes to one upstream family. */
const FAMILY_ROUTES: Config["routes"] = {
  "claude-fable-4-8": { provider: "claude", model: "claude-fable-5-1" },
  "claude-sonnet-4-8": { provider: "claude", model: "claude-sonnet-5-5" },
};

async function nativeRig(reply: (seen: Seen, attempt: number) => Reply, claude: Config["providers"][string] = POOL, clientBeta = "claude-code-20250219,prompt-caching-scope-2026-01-05", extra: { readers?: ClaudeCodeCredentialReaders; observe?: boolean; accounts?: boolean } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-native-account-proxy-"));
  const ca = createCa({ cn: "clauderipple native account test" });
  const leaf = createLeaf({ host: "localhost", caCertPem: ca.certPem, caKeyPem: ca.keyPem });
  fs.writeFileSync(path.join(home, "ca.pem"), ca.certPem);
  fs.writeFileSync(path.join(home, "ca.key"), ca.keyPem);

  const seen: Seen[] = [];
  const upstream = https.createServer({ cert: leaf.certPem, key: leaf.keyPem }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      const item = {
        ...(typeof req.headers.authorization === "string" ? { authorization: req.headers.authorization } : {}),
        ...(typeof req.headers["x-api-key"] === "string" ? { apiKey: req.headers["x-api-key"] } : {}),
        ...(typeof req.headers["anthropic-client-current-only"] === "string" ? { currentOnly: req.headers["anthropic-client-current-only"] } : {}),
        ...(typeof req.headers["anthropic-beta"] === "string" ? { beta: req.headers["anthropic-beta"] } : {}),
        body,
      };
      seen.push(item);
      const response = reply(item, seen.length);
      if (response.chunks) {
        res.writeHead(response.status, { "content-type": "text/event-stream", ...(response.headers ?? {}) });
        for (const chunk of response.chunks) res.write(chunk);
        setTimeout(() => res.end(), response.holdEndMs ?? 0);
        return;
      }
      res.writeHead(response.status, { "content-type": "application/json", ...(response.headers ?? {}) });
      res.end(response.body ?? JSON.stringify({ id: "msg", type: "message", role: "assistant", model: body.model, content: [], usage: {} }));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = (upstream.address() as net.AddressInfo).port;

  const observed = new ObservedClaudeCodeAuth();
  if (extra.observe !== false) {
    observed.observe([
      "authorization", "Bearer current-token",
      "anthropic-version", "2023-06-01",
      "anthropic-client-current-only", "current-fingerprint",
    ]);
  }
  const stored = saveClaudeOAuthAccount(home, {
    accessToken: "stored-token",
    refreshToken: "stored-refresh",
    expiresAt: Date.now() + 3_600_000,
    accountId: "stored-upstream-uuid",
    email: "stored@example.test",
  });
  const third = saveClaudeOAuthAccount(home, {
    accessToken: "third-token",
    refreshToken: "third-refresh",
    expiresAt: Date.now() + 3_600_000,
    accountId: "third-upstream-uuid",
    email: "third@example.test",
  });

  if (extra.accounts === false) {
    removeClaudeAccount(home, stored.id);
    removeClaudeAccount(home, third.id);
  }

  const proxyPort = await freePort();
  const cfg: Config = {
    ...DEFAULTS,
    upstream: "localhost",
    listen: { host: "127.0.0.1", port: proxyPort },
    providers: { claude },
    routes: { "claude-opus-4-8": { provider: "claude", model: "claude-opus-5" }, ...FAMILY_ROUTES },
    direct: [],
  };
  const requests = new RequestLog(path.join(home, "requests.jsonl"));
  const proxy = new Proxy({
    config: () => cfg,
    log: new Logger(path.join(home, "router.log"), 1e6, 1, false),
    certs: new CertStore(home),
    health: new UpstreamHealth(() => 100, () => {}),
    home,
    requests,
    observedClaudeCodeAuth: observed,
    claudeCodeCredentialReaders: extra.readers ?? noClaudeCodeCredentialReaders,
    upstreamPort,
    upstreamAgent: new https.Agent({ ca: ca.certPem }),
  });
  await proxy.listen();

  let lastHeaders: Record<string, string> = {};
  const open: tls.TLSSocket[] = [];
  const send = async (conversation = "conversation-1", options: { content?: string; previous?: string; model?: string; auth?: string; path?: string; effort?: string; stream?: boolean; until?: string; leaveOpen?: boolean; leaveAfterMs?: number } = {}): Promise<number> => {
    const socket = net.connect(proxyPort, "127.0.0.1");
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.write("CONNECT localhost:443 HTTP/1.1\r\nHost: localhost:443\r\n\r\n");
    await new Promise<void>((resolve) => socket.once("data", resolve));
    const secure = tls.connect({ socket, servername: "localhost", ca: ca.certPem });
    await new Promise<void>((resolve) => secure.once("secureConnect", resolve));
    const body = JSON.stringify({
      model: options.model ?? "claude-opus-4-8",
      max_tokens: 32,
      metadata: { user_id: conversation },
      tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 2 }],
      tool_choice: { type: "tool", name: "web_search" },
      messages: [{ role: "user", content: options.content ?? "find this" }],
      ...(options.previous ? { thread: { type: "continue", previous_message_id: options.previous } } : {}),
      ...(options.effort ? { output_config: { effort: options.effort } } : {}),
      ...(options.stream ? { stream: true } : {}),
    });
    secure.write(
      `POST ${options.path ?? "/v1/messages"} HTTP/1.1\r\n` +
      "Host: localhost\r\n" +
      "content-type: application/json\r\n" +
      // The app's own login is the observed one: every request carries it, routed or not.
      (options.auth ?? "authorization: Bearer current-token\r\nanthropic-client-current-only: current-fingerprint\r\n") +
      `anthropic-beta: ${clientBeta}\r\n` +
      `content-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
    // A client that gives up: it leaves this long after sending, whatever has been answered.
    if (options.leaveAfterMs !== undefined) {
      await new Promise((resolve) => setTimeout(resolve, options.leaveAfterMs));
      secure.destroy();
      return 0;
    }
    // With `until`, read until that text has arrived (and no longer: the stream may still be open).
    // A refusal never carries it, so a non-200 head ends the read too, and nothing waits past 5 s.
    const first = options.until !== undefined
      ? await new Promise<Buffer>((resolve) => {
        const parts: Buffer[] = [];
        const done = (): void => { secure.off("data", onData); clearTimeout(timer); resolve(Buffer.concat(parts)); };
        const onData = (chunk: Buffer) => {
          parts.push(chunk);
          const text = Buffer.concat(parts).toString("latin1");
          const status = /^HTTP\/1\.1 (\d{3})/.exec(text)?.[1];
          if (text.includes(options.until!)) done();
          else if (status !== undefined && status !== "200") setTimeout(done, 30);
        };
        const timer = setTimeout(done, 5_000);
        secure.on("data", onData);
      })
      : await new Promise<Buffer>((resolve) => secure.once("data", (chunk: Buffer) => setTimeout(() => resolve(chunk), 30)));
    // A client that has read the answer keeps its connection (the CLI does), so the upstream is not cut.
    if (options.leaveOpen) open.push(secure);
    else secure.destroy();
    const head = first.toString("latin1").split("\r\n\r\n")[0] ?? "";
    const parsed: Record<string, string> = {};
    for (const line of head.split("\r\n").slice(1)) {
      const colon = line.indexOf(":");
      if (colon > 0) parsed[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
    }
    lastHeaders = parsed;
    return Number(/^HTTP\/1\.1 (\d{3})/.exec(first.toString("latin1"))?.[1] ?? 0);
  };

  return {
    home,
    /** The live configuration the proxy reads on every request; replace its fields to change it mid-test. */
    cfg,
    stored,
    third,
    seen,
    observed,
    requests,
    proxy,
    send,
    lastHeaders: () => lastHeaders,
    stop: async () => {
      for (const socket of open) socket.destroy();
      proxy.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

test("a native Claude turn survives 429, keeps the replacement account, and preserves server tools", async () => {
  const rig = await nativeRig((_seen, attempt) => attempt === 1
    ? { status: 429, headers: { "retry-after": "300" }, body: JSON.stringify({ type: "error", error: { type: "rate_limit_error" } }) }
    : { status: 200 });
  try {
    assert.equal(await rig.send(), 200, "the first client request survives the first account's limit");
    assert.equal(await rig.send(), 200, "the conversation remains on the account that answered");
    assert.deepEqual(rig.seen.map((item) => item.authorization), ["Bearer current-token", "Bearer stored-token", "Bearer stored-token"]);
    assert.equal(rig.seen[0]!.currentOnly, "current-fingerprint");
    assert.equal(rig.seen[1]!.currentOnly, undefined, "the previous identity's fingerprint header is removed on retry");
    assert.equal(rig.seen[2]!.currentOnly, undefined, "a stored account chosen on the next request does not inherit the caller fingerprint");
    assert.equal(rig.seen[1]!.body.model, "claude-opus-5");
    assert.deepEqual(rig.seen[1]!.body.tools, [{ type: "web_search_20250305", name: "web_search", max_uses: 2 }]);
    assert.deepEqual(rig.seen[1]!.body.tool_choice, { type: "tool", name: "web_search" });
    const logs = JSON.stringify(rig.requests.list(20));
    assert.doesNotMatch(logs, /current-token|stored-token|stored-refresh|stored-upstream-uuid|stored@example\.test/);
    const runtimeDigest = crypto.createHash("sha256").update("stored-refresh").digest("hex").slice(0, 12);
    assert.doesNotMatch(await readLogged(path.join(rig.home, "router.log")), new RegExp(runtimeDigest));
  } finally {
    await rig.stop();
  }
});

// A Claude 429 whose unified headers say the account's 5h window is spent used to cool it for 60 s
// and re-try a spent subscription every minute (2026-11-07). It now rests until the stated reset,
// and the caller is told not to spend its own retry ladder on it.
test("a spent Claude window rests until its reset and answers x-should-retry: false", async () => {
  const reset = Math.floor(Date.now() / 1000) + 3_600;
  const headers = {
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-5h-utilization": "1",
    "anthropic-ratelimit-unified-5h-reset": String(reset),
    "anthropic-ratelimit-unified-7d-utilization": "0.584",
    "anthropic-ratelimit-unified-7d-reset": String(reset + 86_400),
  };
  const rig = await nativeRig(() => ({ status: 429, headers, body: JSON.stringify({ type: "error", error: { type: "rate_limit_error" } }) }));
  try {
    assert.equal(await rig.send("spent-window"), 429);
    assert.equal(rig.seen.length, 3, "every account was tried once before the caller was told");
    assert.equal(rig.lastHeaders()["x-should-retry"], "false", "the CLI's own retry ladder must not run");
    const wait = Number(rig.lastHeaders()["retry-after"]);
    assert.ok(wait >= 3_500 && wait <= 3_600, `retry-after is the stated reset, not a minute: ${wait}s`);
    const health = rig.proxy.credentialHealth()["claude"]!;
    assert.equal(health.length, 3);
    for (const row of health) {
      assert.equal(row.state, "cooling");
      assert.ok((row.cooldownSeconds ?? 0) >= 3_500, `${row.id} rests ${row.cooldownSeconds}s, not 60`);
    }
  } finally {
    await rig.stop();
  }
});

// A short `retry-after` beside a rejected window is the limiter's next refresh, not the end of the
// window. The rest and the caller's retry-after both follow the later of the two, so they agree
// (2026-11-07: the pool rested 60 s while the response said an hour).
test("a short Retry-After does not shorten a spent Claude window's rest", async () => {
  const reset = Math.floor(Date.now() / 1000) + 3_600;
  const headers = {
    "retry-after": "60",
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-5h-utilization": "1",
    "anthropic-ratelimit-unified-5h-reset": String(reset),
  };
  const rig = await nativeRig(() => ({ status: 429, headers, body: JSON.stringify({ type: "error", error: { type: "rate_limit_error" } }) }));
  try {
    assert.equal(await rig.send("short-retry"), 429);
    assert.equal(rig.seen.length, 3, "every account was tried once before the caller was told");
    assert.equal(rig.lastHeaders()["x-should-retry"], "false", "the CLI's own retry ladder must not run");
    const wait = Number(rig.lastHeaders()["retry-after"]);
    assert.ok(wait >= 3_500 && wait <= 3_600, `retry-after follows the window reset, not the 60 s: ${wait}s`);
    for (const row of rig.proxy.credentialHealth()["claude"]!) {
      assert.equal(row.state, "cooling");
      assert.ok((row.cooldownSeconds ?? 0) >= 3_500, `${row.id} rests ${row.cooldownSeconds}s, not 60`);
    }
  } finally {
    await rig.stop();
  }
});

// A subscription has a weekly window per model (Fable's) beside the 5h and all-model 7d ones. A 429
// whose unified headers show neither of those spent is that model family's own limit: the account
// rests for that family only, so its Opus and Sonnet conversations keep their prompt cache.
const familyLimited = (extra: Record<string, string> = {}): Reply => ({
  status: 429,
  headers: {
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-5h-utilization": "0.2",
    "anthropic-ratelimit-unified-5h-reset": String(Math.floor(Date.now() / 1000) + 3_600),
    "anthropic-ratelimit-unified-7d-utilization": "0.3",
    "anthropic-ratelimit-unified-7d-reset": String(Math.floor(Date.now() / 1000) + 86_400),
    ...extra,
  },
  body: JSON.stringify({ type: "error", error: { type: "rate_limit_error" } }),
});

/** A body reading of one account's usage, as the usage lookup would have cached it. */
const readFableWindow = (rig: { proxy: Proxy }, owner: string, percent: number, resetInSeconds: number): void => {
  const readings = (rig.proxy.claudeUsage as unknown as { scopedReadings: Map<string, unknown> }).scopedReadings;
  // A reading names the durable account it was taken on, keyed as the pool keys health.
  const credentials = (rig.proxy as unknown as { claudeAccounts: { peekCredentials(): { id: string; ownerId?: string; healthKey?: string }[] } }).claudeAccounts.peekCredentials();
  const credential = credentials.find((c) => (c.ownerId ?? c.id) === owner)!;
  readings.set(owner, {
    account: credential.healthKey ?? credential.ownerId ?? credential.id,
    windows: [{ name: "Fable", used_percent: percent, window_minutes: 10_080, reset_at: Math.floor(Date.now() / 1000) + resetInSeconds }],
  });
};

test("a Fable-only 429 retries on the next account and rests only Fable on the first", async () => {
  const rig = await nativeRig((seen) => seen.authorization === "Bearer current-token" && seen.body.model === "claude-fable-5-1"
    ? familyLimited({ "retry-after": "300" })
    : { status: 200 });
  try {
    assert.equal(await rig.send("opus-conv"), 200);
    assert.equal(await rig.send("sonnet-conv", { model: "claude-sonnet-4-8" }), 200);
    assert.equal(await rig.send("fable-conv", { model: "claude-fable-4-8" }), 200, "the client is answered on its first ask");
    assert.deepEqual(rig.seen.map((item) => item.authorization), [
      "Bearer current-token", "Bearer current-token", "Bearer current-token", "Bearer stored-token",
    ], "the Fable turn moved to the second account inside the turn");

    // The first account still serves every other family, and its conversations did not move.
    assert.equal(await rig.send("opus-conv", { content: "again" }), 200);
    assert.equal(await rig.send("sonnet-conv", { model: "claude-sonnet-4-8", content: "again" }), 200);
    assert.equal(await rig.send("opus-new"), 200);
    assert.deepEqual(rig.seen.slice(4).map((item) => item.authorization), ["Bearer current-token", "Bearer current-token", "Bearer current-token"]);
    // Fable turns skip the resting account at once, with no wasted 429 each minute.
    const before = rig.seen.length;
    assert.equal(await rig.send("fable-conv", { model: "claude-fable-4-8", content: "again" }), 200);
    assert.equal(await rig.send("fable-new", { model: "claude-fable-4-8" }), 200);
    assert.deepEqual(rig.seen.slice(before).map((item) => item.authorization), ["Bearer stored-token", "Bearer stored-token"]);

    // The dashboard row stays ready; the resting family is shown beside it.
    const current = rig.proxy.credentialHealth()["claude"]!.find((row) => row.id === "current")!;
    assert.equal(current.state, "ready");
    assert.equal(current.cooldownSeconds, undefined);
    assert.ok((current.scopes?.fable ?? 0) > 200 && (current.scopes?.fable ?? 0) <= 300, `Fable rests the stated retry-after: ${current.scopes?.fable}`);
    assert.equal(Object.keys(current.scopes ?? {}).length, 1, "only Fable rests");
    const log = await readLogged(path.join(rig.home, "router.log"));
    assert.match(log, /RETRY claude: #1 answered 429 \(fable\), trying #2/);
  } finally {
    await rig.stop();
  }
});

test("a Fable rest lasts until the Fable window resets when the account's usage reading says it is spent", async () => {
  const rig = await nativeRig((seen) => {
    if (seen.authorization === "Bearer current-token" && seen.body.model === "claude-fable-5-1") {
      // The usage lookup landed while this request was in flight: the window is now read as spent.
      readFableWindow(rig, "current", 100, 7_200);
      return familyLimited({ "retry-after": "60" });
    }
    return { status: 200 };
  });
  try {
    assert.equal(await rig.send("fable-conv", { model: "claude-fable-4-8" }), 200);
    const current = rig.proxy.credentialHealth()["claude"]!.find((row) => row.id === "current")!;
    const rest = current.scopes?.fable ?? 0;
    assert.ok(rest > 7_100 && rest <= 7_200, `rests until the window's reset, not the 60 s retry-after: ${rest}s`);
    assert.equal(current.state, "ready");
  } finally {
    await rig.stop();
  }
});

test("an account whose cached usage shows Fable spent is skipped for Fable before it is tried", async () => {
  const rig = await nativeRig(() => ({ status: 200 }));
  try {
    readFableWindow(rig, "current", 100, 86_400);
    readFableWindow(rig, rig.stored.id, 40, 86_400);
    assert.equal(await rig.send("fable-conv", { model: "claude-fable-4-8" }), 200);
    assert.equal(rig.seen[0]!.authorization, "Bearer stored-token", "no request was spent on the spent account");
    assert.equal(await rig.send("opus-conv"), 200);
    assert.equal(rig.seen[1]!.authorization, "Bearer current-token", "the same account still answers Opus");
  } finally {
    await rig.stop();
  }
});

test("a spent 7-day window still rests the whole account for every family", async () => {
  const reset = Math.floor(Date.now() / 1000) + 3_600;
  const rig = await nativeRig((seen, attempt) => attempt === 1
    ? { status: 429, headers: {
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-5h-utilization": "0.1",
      "anthropic-ratelimit-unified-5h-reset": String(reset),
      "anthropic-ratelimit-unified-7d-utilization": "1",
      "anthropic-ratelimit-unified-7d-reset": String(reset + 80_000),
    }, body: "{}" }
    : { status: 200 });
  try {
    assert.equal(await rig.send("fable-conv", { model: "claude-fable-4-8" }), 200);
    assert.equal(await rig.send("opus-new"), 200);
    assert.equal(await rig.send("sonnet-new", { model: "claude-sonnet-4-8" }), 200);
    assert.deepEqual(rig.seen.map((item) => item.authorization), ["Bearer current-token", "Bearer stored-token", "Bearer stored-token", "Bearer stored-token"]);
    const current = rig.proxy.credentialHealth()["claude"]!.find((row) => row.id === "current")!;
    assert.equal(current.state, "cooling");
    assert.equal(current.scopes, undefined, "an account-wide rest is not a family's");
  } finally {
    await rig.stop();
  }
});

test("when every account is resting for Fable the client gets the final 429 with the stated reset", async () => {
  const rig = await nativeRig((seen) => {
    if (seen.body.model !== "claude-fable-5-1") return { status: 200 };
    const owner = seen.authorization === "Bearer current-token" ? "current" : seen.authorization === "Bearer stored-token" ? rig.stored.id : rig.third.id;
    readFableWindow(rig, owner, 100, 5_400);
    return familyLimited();
  });
  try {
    assert.equal(await rig.send("fable-conv", { model: "claude-fable-4-8" }), 429);
    assert.equal(rig.seen.length, 3, "every account was tried once before the caller was told");
    assert.equal(rig.lastHeaders()["x-should-retry"], "false");
    const wait = Number(rig.lastHeaders()["retry-after"]);
    assert.ok(wait > 5_300 && wait <= 5_400, `retry-after is the Fable reset: ${wait}s`);
    // Nothing is left to try for Fable, and nothing else is affected.
    const before = rig.seen.length;
    assert.equal(await rig.send("fable-again", { model: "claude-fable-4-8" }), 429);
    assert.equal(rig.seen.length, before + 1, "the turn is still sent once, so the client hears the provider's own answer");
    assert.equal(await rig.send("opus-conv"), 200);
    for (const row of rig.proxy.credentialHealth()["claude"]!) assert.equal(row.state, "ready");
  } finally {
    await rig.stop();
  }
});

test("a pinned Fable worker falls back while its account rests for Fable; a pinned Opus worker stays", async () => {
  const rig = await nativeRig((seen) => seen.authorization === "Bearer stored-token" && seen.body.model === "claude-fable-5-1"
    ? familyLimited({ "retry-after": "300" })
    : { status: 200 }, { ...POOL, models: [{ id: "claude-opus-5" }, { id: "claude-fable-5-1" }] } as Config["providers"][string]);
  try {
    const pin = rig.stored.id.slice(0, 8);
    assert.equal(await rig.send("fable-worker", { model: `claude#${pin}:claude-fable-5-1` }), 200);
    assert.deepEqual(rig.seen.map((item) => item.authorization), ["Bearer stored-token", "Bearer current-token"], "the refused pin is retried from the pool");
    const before = rig.seen.length;
    assert.equal(await rig.send("fable-worker-2", { model: `claude#${pin}:claude-fable-5-1` }), 200);
    assert.equal(await rig.send("opus-worker", { model: `claude#${pin}:claude-opus-5` }), 200);
    assert.deepEqual(rig.seen.slice(before).map((item) => item.authorization), ["Bearer current-token", "Bearer stored-token"]);
    assert.equal(rig.proxy.credentialHealth()["claude"]!.find((row) => row.id === rig.stored.id)!.state, "ready");
  } finally {
    await rig.stop();
  }
});

// After an in-turn retry the completion line and requests.jsonl must name the account that answered.
// The tag was built once from the first account, and a credential refreshed between the first pick
// and the retry was not in that pick's list, so both reported the wrong account / `#0` (2026-11-07).
test("an in-turn retry is logged and recorded against the credential that answered", async () => {
  let rotate: (() => void) | undefined;
  const rig = await nativeRig((_seen, attempt) => {
    if (attempt === 1) {
      rotate?.();
      return { status: 429, headers: { "retry-after": "300" }, body: "{}" };
    }
    return { status: 200, body: JSON.stringify({ id: "msg_after_retry", type: "message", role: "assistant", model: "claude-opus-5", content: [], usage: {} }) };
  });
  try {
    // A refresh lands between the first pick and the retry: the same account answers under a new
    // runtime id that the first pick's credential list does not contain.
    rotate = () => {
      assert.equal(replaceClaudeOAuthAccount(rig.home, rig.stored.id, "stored-refresh", {
        accessToken: "stored-refreshed", refreshToken: "stored-refreshed-refresh", expiresAt: Date.now() + 3_600_000,
      }), true);
    };
    assert.equal(await rig.send("retry-naming"), 200);
    assert.deepEqual(rig.seen.map((item) => item.authorization), ["Bearer current-token", "Bearer stored-refreshed"]);
    const storedPin = rig.stored.id.slice(0, 8);
    const log = await readLogged(path.join(rig.home, "router.log"));
    assert.match(log, new RegExp(`CLAUDE .*account=${storedPin} .*-> 200`), "the completion line names the account that answered");
    assert.doesNotMatch(log, /CLAUDE .*account=current .*-> 200/);
    assert.match(log, /RETRY claude: .*trying #2/, "the retry line names the account, not #0");
    assert.match(JSON.stringify(rig.requests.list(20)), /"credential":"#2"/);
    assert.equal(rig.requests.list(1)[0]!.account, rig.stored.id);
  } finally {
    await rig.stop();
  }
});

// A session that began while the stored account was resting stays on the current login. Its next
// turn is a `continue` carrying only the delta, whose own first user message is not the
// conversation's; without the remembered answer→conversation mapping the pool seeds a new affinity
// and picks the now-recovered preferred account, which answers 404 thread_not_found (router.log,
// 2026-11-04: every turn of an already-running Code tab).
test("a thread continue follows the conversation that produced its previous message", async () => {
  let answered = 0;
  const rig = await nativeRig((seen) => {
    if (seen.authorization === "Bearer stored-token" && answered === 0) {
      return { status: 429, headers: { "retry-after": "1" }, body: "{}" };
    }
    answered++;
    return { status: 200, body: JSON.stringify({ id: `msg_native_${answered}`, type: "message", role: "assistant", model: seen.body.model, content: [], usage: {} }) };
  });
  try {
    updateClaudeAccount(rig.home, rig.stored.id, { preferred: true });
    assert.equal(await rig.send("thread-conversation"), 200, "the preferred account is resting; the current login answers");
    assert.deepEqual(rig.seen.map((item) => item.authorization), ["Bearer stored-token", "Bearer current-token"]);

    // Its one-second rest lapses: the preferred account is usable again for new conversations.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    assert.equal(await rig.send("thread-conversation", { content: "a tool result", previous: "msg_native_1" }), 200);
    assert.deepEqual(rig.seen.map((item) => item.authorization),
      ["Bearer stored-token", "Bearer current-token", "Bearer current-token"],
      "the continue stays on the account holding its thread although another is preferred");
  } finally {
    await rig.stop();
  }
});

// Anthropic keeps a thread's `output_config` and answers a `continue` whose own differs with 400
// "differing field(s): output_config". A Workflow worker's `[[ripple: x@xhigh]]` sits in its task
// prompt, which a continue does not carry, so the model id's `@high` decided the continue: every
// turn was refused and replayed whole (requests.jsonl, 579 times 2026-11-13..19).
//
// The upstream here keeps threads the way Anthropic does: a request without `continue` creates one
// with its `output_config`, a continue must name a stored answer and carry the same `output_config`,
// and every answer joins its thread. `stream: true` answers as an event stream whose end is held
// back after `message_stop`, as a client may act on the answer before the upstream closes it.
const STREAM_HOLD_MS = 400;
const threadRig = () => {
  let answered = 0;
  const threads = new Map<string, string>();
  return nativeRig((seen) => {
    const config = JSON.stringify(seen.body.output_config ?? null);
    const thread = seen.body.thread as { type?: string; previous_message_id?: string } | undefined;
    if (thread?.type === "continue") {
      const stored = threads.get(thread.previous_message_id ?? "");
      if (stored === undefined) {
        return { status: 404, body: JSON.stringify({ type: "error", error: { type: "not_found_error", message: "No thread state was found for the requested `previous_message_id`." } }) };
      }
      if (stored !== config) {
        return { status: 400, body: JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "thread: the request does not match the stored Thread for the requested `previous_message_id`; differing field(s): output_config." } }) };
      }
    }
    const id = `msg_effort_${++answered}`;
    threads.set(id, config);
    if (seen.body.stream === true) {
      const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
      return { status: 200, holdEndMs: STREAM_HOLD_MS, chunks: [
        event("message_start", { type: "message_start", message: { id, type: "message", role: "assistant", model: seen.body.model, content: [], usage: { input_tokens: 1, output_tokens: 0 } } }),
        event("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }),
        event("message_stop", { type: "message_stop" }),
      ] };
    }
    return { status: 200, body: JSON.stringify({ id, type: "message", role: "assistant", model: seen.body.model, content: [], usage: {} }) };
  });
};
const sentEffort = (rig: Awaited<ReturnType<typeof nativeRig>>, index: number) =>
  (rig.seen[index]!.body.output_config as { effort?: string } | undefined)?.effort;

test("a thread continue repeats the effort its previous answer went out with", async () => {
  const rig = await threadRig();
  const effortOf = (index: number) => sentEffort(rig, index);
  try {
    // Two workers on one model id, interleaved: thread A's task prompt carries a marker, B's does not.
    assert.equal(await rig.send("thread-a", { model: "claude-opus-5@high", content: "[[ripple: claude-opus-5@xhigh]]\nreview this" }), 200);
    assert.equal(effortOf(0), "xhigh", "the marker decides A's full request");
    assert.equal(await rig.send("thread-b", { model: "claude-opus-5@high", content: "review that" }), 200);
    assert.equal(effortOf(1), "high", "B has no marker");

    assert.equal(await rig.send("thread-a", { model: "claude-opus-5@high", content: "a tool result", previous: "msg_effort_1" }), 200,
      "A's continue carries no marker and still goes out as its thread did");
    assert.equal(effortOf(2), "xhigh");
    assert.equal(rig.seen[2]!.body.thread !== undefined, true, "the thread itself is still forwarded");
    assert.equal(await rig.send("thread-b", { model: "claude-opus-5@high", content: "a tool result", previous: "msg_effort_2" }), 200,
      "B's continue, right after A's, keeps B's own effort");
    assert.equal(effortOf(3), "high");
    assert.equal(await rig.send("thread-c", { model: "claude-opus-5@high", content: "a tool result", previous: "msg_unknown" }), 404);
    assert.equal(effortOf(4), "high", "an unknown previous answer keeps the resolved effort, though A answered last but one");

    assert.equal(await rig.send("thread-a", { model: "claude-opus-5@high", content: "another tool result", previous: "msg_effort_3" }), 200,
      "A's continue's own answer is remembered in turn");
    assert.equal(effortOf(5), "xhigh");
    assert.equal(await rig.send("thread-a", { model: "claude-opus-5@medium", content: "a tool result", previous: "msg_effort_5" }), 400,
      "a changed model id is the client's own change: it is sent as asked, and the thread refuses it as it would without the router");
    assert.equal(effortOf(6), "medium");
  } finally {
    await rig.stop();
  }
});

test("a thread continue keeps a newly honoured marker of its own", async () => {
  const rig = await threadRig();
  try {
    assert.equal(await rig.send("remarked", { model: "claude-opus-5@high", content: "[[ripple: claude-opus-5@xhigh]]\nreview this" }), 200);
    assert.equal(await rig.send("remarked", { model: "claude-opus-5@high", content: "[[ripple: claude-opus-5@low]]\nnow this", previous: "msg_effort_1" }), 400,
      "the continue's own marker chose low: that reaches the thread, which refuses it as it would without the router");
    assert.equal(sentEffort(rig, 1), "low");
  } finally {
    await rig.stop();
  }
});

test("a thread continue keeps a changed explicit effort under a bare model id", async () => {
  const rig = await threadRig();
  try {
    assert.equal(await rig.send("bare", { model: "claude-opus-5", effort: "high", content: "[[ripple: claude-opus-5@xhigh]]\nreview this" }), 200);
    assert.equal(sentEffort(rig, 0), "xhigh", "the marker overrides the client's effort");
    assert.equal(await rig.send("bare", { model: "claude-opus-5", effort: "high", content: "a tool result", previous: "msg_effort_1" }), 200,
      "the same client effort: only the marker's absence differs, so the thread's effort is repeated");
    assert.equal(sentEffort(rig, 1), "xhigh");
    assert.equal(await rig.send("bare", { model: "claude-opus-5", effort: "low", content: "a tool result", previous: "msg_effort_2" }), 400,
      "a changed explicit effort is the client's own change and is sent as asked");
    assert.equal(sentEffort(rig, 2), "low");
    assert.equal(await rig.send("bare", { model: "claude-opus-5", content: "a tool result", previous: "msg_effort_2" }), 400,
      "a dropped explicit effort is a change too: nothing is put back");
    assert.equal(sentEffort(rig, 3), undefined);
  } finally {
    await rig.stop();
  }
});

test("a thread continue follows a changed configured effort, which no marker set", async () => {
  const rig = await threadRig();
  try {
    rig.cfg.routes = { ...rig.cfg.routes, "claude-opus-4-8": { provider: "claude", model: "claude-opus-5", effort: "high" } };
    assert.equal(await rig.send("slot", { model: "claude-opus-4-8" }), 200);
    assert.equal(sentEffort(rig, 0), "high");
    rig.cfg.routes = { ...rig.cfg.routes, "claude-opus-4-8": { provider: "claude", model: "claude-opus-5", effort: "medium" } };
    assert.equal(await rig.send("slot", { model: "claude-opus-4-8", content: "a tool result", previous: "msg_effort_1" }), 400,
      "the setting reaches the running thread, as it does without the router");
    assert.equal(sentEffort(rig, 1), "medium");
  } finally {
    await rig.stop();
  }
});

test("a slot that ignored a marker naming its own effort still follows a changed configured effort", async () => {
  const rig = await threadRig();
  try {
    // The slot decides `high` and ignores the marker; that the marker also says `high` is coincidence.
    rig.cfg.routes = { ...rig.cfg.routes, "claude-opus-4-8": { provider: "claude", model: "claude-opus-5", effort: "high" } };
    assert.equal(await rig.send("slot-marker", { model: "claude-opus-4-8", content: "[[ripple: claude-opus-5@high]]\nreview this" }), 200);
    assert.equal(sentEffort(rig, 0), "high");
    rig.cfg.routes = { ...rig.cfg.routes, "claude-opus-4-8": { provider: "claude", model: "claude-opus-5", effort: "medium" } };
    assert.equal(await rig.send("slot-marker", { model: "claude-opus-4-8", content: "a tool result", previous: "msg_effort_1" }), 400,
      "the configured medium is sent: the marker did not choose the thread's effort");
    assert.equal(sentEffort(rig, 1), "medium");
  } finally {
    await rig.stop();
  }
});

test("a thread continue repeats the clamped effort its thread was sent with, after the clamp changes", async () => {
  const rig = await threadRig();
  try {
    rig.cfg.effortClamp = { xhigh: "high" };
    assert.equal(await rig.send("clamped", { model: "claude-opus-5@medium", content: "[[ripple: claude-opus-5@xhigh]]\nreview this" }), 200);
    assert.equal(sentEffort(rig, 0), "high", "the marker's xhigh went out clamped");
    rig.cfg.effortClamp = {};
    assert.equal(await rig.send("clamped", { model: "claude-opus-5@medium", content: "a tool result", previous: "msg_effort_1" }), 200,
      "the continue repeats what the thread stored, not the unclamped marker or the model id");
    assert.equal(sentEffort(rig, 1), "high");
  } finally {
    await rig.stop();
  }
});

test("a streamed answer's effort is remembered at message_stop, before the upstream closes the stream", async () => {
  const rig = await threadRig();
  try {
    assert.equal(await rig.send("streamed", { model: "claude-opus-5@high", stream: true, until: "message_stop", content: "[[ripple: claude-opus-5@xhigh]]\nreview this" }), 200);
    // Sent while the first answer's stream is still open (its end is held back STREAM_HOLD_MS).
    assert.equal(await rig.send("streamed", { model: "claude-opus-5@high", stream: true, until: "message_stop", content: "a tool result", previous: "msg_effort_1" }), 200,
      "the continue already finds its thread's effort");
    assert.equal(sentEffort(rig, 1), "xhigh");
  } finally {
    await rig.stop();
  }
});

// A gzip answer is inflated off the loop, so its `message_stop` is read a moment after the client has
// it. The libuv pool is kept busy here to make that moment long: the `continue` must still find the
// effort its thread went out with (it waits for the inflater), not route before it is recorded.
test("a gzip answer's thread is recorded before a continue that follows its message_stop is routed", async () => {
  let answered = 0;
  const rig = await nativeRig((seen) => {
    const id = `msg_gzip_${++answered}`;
    if (seen.body.stream !== true) return { status: 200, body: JSON.stringify({ id, type: "message", role: "assistant", model: seen.body.model, content: [], usage: {} }) };
    // Four tasks fill the pool's four threads; the proxy's inflater work queues behind them.
    for (let i = 0; i < 4; i++) crypto.pbkdf2("x", "y", 700_000, 64, "sha512", () => {});
    const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
    const plain = event("message_start", { type: "message_start", message: { id, type: "message", role: "assistant", model: seen.body.model, content: [], usage: { input_tokens: 1, output_tokens: 0 } } })
      + event("message_stop", { type: "message_stop" });
    return { status: 200, headers: { "content-encoding": "gzip" }, holdEndMs: 1_000, chunks: [zlib.gzipSync(plain)] };
  });
  try {
    assert.equal(await rig.send("gz", { model: "claude-opus-5@high", stream: true, leaveOpen: true, content: "[[ripple: claude-opus-5@xhigh]]\nreview this" }), 200);
    assert.equal(await rig.send("gz", { model: "claude-opus-5@high", content: "a tool result", previous: "msg_gzip_1" }), 200);
    assert.equal(sentEffort(rig, 0), "xhigh");
    assert.equal(sentEffort(rig, 1), "xhigh", "the continue repeats the effort of the thread whose answer was still being inflated");
  } finally {
    await rig.stop();
  }
});

const delayMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const validLogin = JSON.stringify({ claudeAiOauth: { accessToken: "keychain-token", expiresAt: Date.now() + 3_600_000 } });

// The Keychain's first read can take seconds. A client that cancels in that wait has already fired its
// close; the abort handler installed afterwards never ran, so the turn went out anyway.
test("a client that leaves during the Keychain's first read does not start an upstream turn", async () => {
  const rig = await nativeRig(() => ({ status: 200 }), POOL, undefined, {
    observe: false,
    accounts: false,
    readers: { keychain: () => null, credentialsFile: () => null, keychainAsync: async () => { await delayMs(400); return validLogin; } },
  });
  try {
    await rig.send("cancelled", { auth: "", leaveAfterMs: 100 });
    await delayMs(700);
    assert.equal(rig.seen.length, 0, "nothing reached the upstream for a turn nobody waits for");
  } finally {
    await rig.stop();
  }
});

test("a turn an observed login can answer does not wait for the Keychain's first read", async () => {
  const rig = await nativeRig(() => ({ status: 200 }), POOL, undefined, {
    readers: { keychain: () => null, credentialsFile: () => null, keychainAsync: () => new Promise<string | null>(() => {}) },
  });
  try {
    const status = await Promise.race([rig.send("observed"), delayMs(3_000).then(() => "waited")]);
    assert.equal(status, 200);
    assert.equal(rig.seen.length, 1);
  } finally {
    await rig.stop();
  }
});

// A gzip answer with a content-length is whole once its bytes are in; the client may hang up before the
// router has finished reading it for usage. That turn is finished, not cancelled.
test("a client that hangs up once it holds a whole gzip answer has a completed turn, not an aborted one", async () => {
  const answer = zlib.gzipSync(JSON.stringify({ id: "msg_whole", type: "message", role: "assistant", model: "claude-opus-5", content: [], usage: { input_tokens: 3, output_tokens: 2 } }));
  const rig = await nativeRig(() => {
    // The libuv pool is busy, so the inflater's work finishes well after the client has gone.
    for (let i = 0; i < 4; i++) crypto.pbkdf2("x", "y", 700_000, 64, "sha512", () => {});
    return { status: 200, headers: { "content-encoding": "gzip", "content-length": String(answer.length) }, body: answer };
  });
  try {
    assert.equal(await rig.send("whole"), 200);
    for (let waited = 0; rig.proxy.stats.inFlight > 0 && waited < 3_000; waited += 20) await delayMs(20);
    assert.equal(rig.proxy.stats.failed, 0, "the answer arrived whole; nothing failed");
    assert.equal(rig.proxy.stats.completed, 1);
    await rig.requests.flush();
    const row = rig.requests.list(1)[0]!;
    assert.equal(row.status, 200);
    assert.notEqual(row.note, "client closed");
  } finally {
    await rig.stop();
  }
});

test("a third account does not regain the first session's identity headers", async () => {
  const rig = await nativeRig((_seen, attempt) => attempt < 3
    ? { status: 429, headers: { "retry-after": "300" }, body: "{}" }
    : { status: 200 });
  try {
    assert.equal(await rig.send("three-account-conversation"), 200);
    assert.deepEqual(rig.seen.map((item) => item.authorization), ["Bearer current-token", "Bearer stored-token", "Bearer third-token"]);
    assert.deepEqual(rig.seen.map((item) => item.currentOnly), ["current-fingerprint", undefined, undefined]);
  } finally {
    await rig.stop();
  }
});

test("every account keeps the client's beta flags alongside its own OAuth flags (issue #15)", async () => {
  const rig = await nativeRig((_seen, attempt) => attempt === 1
    ? { status: 429, headers: { "retry-after": "300" }, body: "{}" }
    : { status: 200 });
  try {
    assert.equal(await rig.send("beta-conversation"), 200);
    assert.equal(await rig.send("beta-conversation"), 200);
    assert.equal(rig.seen[0]!.beta, "claude-code-20250219,prompt-caching-scope-2026-01-05", "an observed session without its own flags sends the client's");
    for (const item of rig.seen.slice(1)) {
      assert.equal(item.authorization, "Bearer stored-token");
      assert.equal(item.beta, "claude-code-20250219,prompt-caching-scope-2026-01-05,oauth-2025-04-20", "stored account: client flags plus OAuth, no duplicates");
    }
  } finally {
    await rig.stop();
  }
});

test("a slot on a Claude API key sends the key alone: no sign-in, no sign-in betas", async () => {
  const key: Config["providers"][string] = { type: "anthropic", auth: "api-key", apiKey: "sk-ant-test", models: [{ id: "claude-opus-5" }] };
  const rig = await nativeRig(() => ({ status: 200 }), key, "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14");
  try {
    assert.equal(await rig.send(), 200);
    assert.equal(rig.seen.length, 1);
    assert.equal(rig.seen[0]!.apiKey, "sk-ant-test");
    assert.equal(rig.seen[0]!.authorization, undefined, "the caller's sign-in never reaches the key's bill");
    // A key on a subscription's API credit refuses claude-code-* with billing_error 400 (2026-11-10).
    assert.equal(rig.seen[0]!.beta, "interleaved-thinking-2025-05-14", "the OAuth and Claude Code betas belong to a sign-in");
    assert.equal(rig.seen[0]!.body.model, "claude-opus-5");
    assert.doesNotMatch(JSON.stringify(rig.requests.list(20)), /sk-ant-test/);
  } finally {
    await rig.stop();
  }
});

test("a native Claude request error does not consume another account", async () => {
  const rig = await nativeRig(() => ({
    status: 400,
    body: JSON.stringify({ type: "error", error: { type: "invalid_request_error" } }),
  }));
  try {
    assert.equal(await rig.send(), 400);
    assert.deepEqual(rig.seen.map((item) => item.authorization), ["Bearer current-token"]);
  } finally {
    await rig.stop();
  }
});

test("a stored Claude account rejected with 401 is persisted as needing reauthentication", async () => {
  const rig = await nativeRig((seen) => seen.authorization === "Bearer current-token"
    ? { status: 429, headers: { "retry-after": "300" }, body: "{}" }
    : { status: 401, body: JSON.stringify({ type: "error", error: { type: "authentication_error" } }) });
  try {
    assert.equal(await rig.send(), 401);
    const stored = readClaudeAccountsFile(rig.home).find((account) => account.id === rig.stored.id)!;
    assert.equal(stored.needsReauth, true);
  } finally {
    await rig.stop();
  }
});

// The reporter's timeline (issue #123): the last un-routed `/v1/messages` request was over 12 h
// ago, everything since was routed, and the login vanished from the accounts list and the pool.
test("routed use keeps the current login 12 h after the last un-routed request (#123)", async () => {
  const rig = await nativeRig(() => ({ status: 200 }));
  try {
    rig.observed.observe(["authorization", "Bearer current-token", "anthropic-version", "2023-06-01"], Date.now() - 13 * 3_600_000);
    assert.equal(await rig.send(), 200);
    assert.equal(rig.seen[0]?.authorization, "Bearer current-token", "the app's own login still leads the pool");
    const store = new ClaudeCodeAuthStore(undefined, { observed: rig.observed, home: rig.home, env: {}, credentialReaders: noClaudeCodeCredentialReaders });
    assert.equal(store.describeSource(), "observed", "the login is still listed after the routed request");
  } finally {
    await rig.stop();
  }
});

// An un-routed native Messages turn is pass-through traffic on the app's own sign-in: no pool
// credential answers, so nothing else ever reports that login's unified limits. While
// /api/oauth/usage refuses, this answer's headers are the only reading it gets (issue #123).
test("an un-routed answer on the app's own login feeds its unified limit headers to usage (#123)", async () => {
  const reset = Math.floor(Date.now() / 1000) + 600;
  const rig = await nativeRig(() => ({
    status: 200,
    headers: {
      "anthropic-ratelimit-unified-status": "allowed",
      "anthropic-ratelimit-unified-5h-utilization": "0.42",
      "anthropic-ratelimit-unified-5h-reset": String(reset),
    },
  }));
  const realFetch = globalThis.fetch;
  // The usage lookup is refused, as it is while the reading matters; only the answer is left.
  globalThis.fetch = (async () => new Response("no", { status: 429 })) as typeof fetch;
  try {
    assert.equal(await rig.send("unrouted-current", { model: "claude-sonnet-5" }), 200);
    assert.equal(rig.seen[0]?.authorization, "Bearer current-token", "the turn went out on the app's own sign-in");
    assert.equal(rig.seen[0]?.body.model, "claude-sonnet-5", "the native model id passed through un-routed");
    const usage = (await rig.proxy.claudeUsage.snapshot()).current as { rate_limits: { primary: { used_percent: number } } };
    assert.equal(usage.rate_limits.primary.used_percent, 42, "the answer's headers became the current login's reading");
    // The reading says which login it is, as the limits' `sameAs` needs (PR 179 review, 2026-11-20).
    assert.equal(rig.proxy.claudeUsage.readWith("current"), loginAuthKey({ authorization: "Bearer current-token" }));
  } finally {
    globalThis.fetch = realFetch;
    await rig.stop();
  }
});

// A routed answer's reading names the credential that answered, by the auth it went out with: the
// limits alias a stored copy only to figures read on that login (PR 179 review, 2026-11-20).
test("a routed answer's unified limit headers name the login they were read on", async () => {
  const rig = await nativeRig(() => ({
    status: 200,
    headers: { "anthropic-ratelimit-unified-status": "allowed", "anthropic-ratelimit-unified-5h-utilization": "0.3" },
  }));
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response("no", { status: 429 })) as typeof fetch;
  try {
    assert.equal(await rig.send(), 200);
    const sent = rig.seen[0]?.authorization;
    assert.ok(sent, "the turn went out on a pool credential");
    const usage = (await rig.proxy.claudeUsage.snapshot()).current as { rate_limits: { primary: { used_percent: number } } } | undefined;
    assert.equal(usage?.rate_limits.primary.used_percent, 30);
    assert.equal(rig.proxy.claudeUsage.readWith("current"), loginAuthKey({ authorization: sent }));
  } finally {
    globalThis.fetch = realFetch;
    await rig.stop();
  }
});

// A 401 is the upstream saying this exact token is signed out or revoked; it must leave the pool,
// and re-presenting the same dead token must not bring it back (issue #123).
test("a 401 on the current login drops it and does not readopt the same token (#123)", async () => {
  const rig = await nativeRig((seen) => seen.authorization === "Bearer current-token"
    ? { status: 401, body: JSON.stringify({ type: "error", error: { type: "authentication_error" } }) }
    : { status: 200 });
  try {
    assert.equal(await rig.send(), 200, "the turn is answered on the next account");
    assert.deepEqual(rig.seen.map((item) => item.authorization), ["Bearer current-token", "Bearer stored-token"]);
    const store = new ClaudeCodeAuthStore(undefined, { observed: rig.observed, home: rig.home, env: {}, credentialReaders: noClaudeCodeCredentialReaders });
    assert.equal(store.describeSource(), null, "the rejected login is no longer the current one");
    assert.equal(await rig.send("after-signout"), 200);
    assert.equal(rig.seen.at(-1)?.authorization, "Bearer stored-token", "the dead token is not tried again");
  } finally {
    await rig.stop();
  }
});

// A script in a session's shell inherits HTTPS_PROXY and calls the API on its own key. Routing it
// put it on the subscription accounts, whose 429 cooled both for a minute (2026-11-05).
test("a script's own API key goes out on that key, unrouted, and its 429 cools no account", async () => {
  const rig = await nativeRig((seen) => seen.apiKey
    ? { status: 429, body: JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Error" } }) }
    : { status: 200 });
  try {
    const script = "x-api-key: sk-ant-api03-script\r\nuser-agent: Python-urllib/3.12\r\n";
    assert.equal(await rig.send("script-1", { auth: script }), 429, "the key's own answer reaches the script");
    assert.equal(rig.seen.length, 1, "no stored account is tried for it");
    assert.equal(rig.seen[0]!.apiKey, "sk-ant-api03-script");
    assert.equal(rig.seen[0]!.authorization, undefined);
    assert.equal(rig.seen[0]!.body.model, "claude-opus-4-8", "a mapped model is not rewritten for a caller key");
    assert.equal(await rig.send("conversation-1"), 200);
    assert.equal(rig.seen[1]!.authorization, "Bearer current-token", "the current login was not cooled by the script's 429");
    assert.doesNotMatch(JSON.stringify(rig.requests.list(20)), /sk-ant-api03-script/);
  } finally {
    await rig.stop();
  }
});

test("Claude Code on an API key keeps the pool path", async () => {
  const rig = await nativeRig(() => ({ status: 200 }));
  try {
    const cli = "x-api-key: sk-ant-api03-cli\r\nx-app: cli\r\nuser-agent: claude-cli/2.1.317 (external, cli)\r\n";
    assert.equal(await rig.send("conversation-1", { auth: cli }), 200);
    assert.equal(rig.seen[0]!.authorization, "Bearer current-token");
    assert.equal(rig.seen[0]!.apiKey, undefined, "the pool's identity replaces the caller's key, as before");
    assert.equal(rig.seen[0]!.body.model, "claude-opus-5");
  } finally {
    await rig.stop();
  }
});

// A pinned worker (`<provider>#<account-pin>:<model>`) runs on one stored account, whatever the
// conversation's affinity or the provider's order would choose, and the upstream sees the bare id.
test("a pinned worker runs on its stored Claude account and forwards the bare model", async () => {
  const rig = await nativeRig(() => ({ status: 200 }));
  try {
    const pin = rig.stored.id.slice(0, 8);
    assert.equal(await rig.send("mixed-conversation"), 200);
    assert.equal(rig.seen[0]!.authorization, "Bearer current-token", "an unpinned turn is unchanged");

    assert.equal(await rig.send("mixed-conversation", { model: `claude#${pin}:claude-opus-5` }), 200);
    assert.equal(rig.seen[1]!.authorization, "Bearer stored-token", "the pin wins over the conversation's claim");
    assert.equal(rig.seen[1]!.body.model, "claude-opus-5", "the pin never reaches the upstream");
    assert.doesNotMatch(JSON.stringify(rig.seen[1]!.body), /#/);
    const log = await readLogged(path.join(rig.home, "router.log"));
    assert.match(log, new RegExp(`CLAUDE claude#${pin}:claude-opus-5->claude-opus-5 account=${pin}`), "the log names the account that answered");
    assert.match(log, /reason=account-pin/);

    // The pinned turn left the other conversation's claim alone: it still runs on the current login.
    assert.equal(await rig.send("mixed-conversation", { content: "later" }), 200);
    assert.equal(rig.seen[2]!.authorization, "Bearer current-token");
  } finally {
    await rig.stop();
  }
});

test("a pinned account that is paused or removed falls back to the pool instead of failing", async () => {
  const rig = await nativeRig(() => ({ status: 200 }));
  try {
    const pin = rig.stored.id.slice(0, 8);
    const model = `claude#${pin}:claude-opus-5`;
    updateClaudeAccount(rig.home, rig.stored.id, { paused: true });
    assert.equal(await rig.send("paused-pin", { model }), 200, "the turn still goes out");
    assert.equal(rig.seen[0]!.authorization, "Bearer current-token", "a paused pin falls back to the pool order");

    updateClaudeAccount(rig.home, rig.stored.id, { paused: false });
    assert.equal(await rig.send("unpaused-pin", { model }), 200);
    assert.equal(rig.seen[1]!.authorization, "Bearer stored-token", "unpaused, the same worker pins again");

    removeClaudeAccount(rig.home, rig.stored.id);
    assert.equal(await rig.send("removed-pin", { model }), 200);
    assert.equal(rig.seen[2]!.authorization, "Bearer current-token", "a removed account's pin falls back too");
    const log = await readLogged(path.join(rig.home, "router.log"));
    assert.equal((log.match(new RegExp(`account-pin fallback ${pin} → current`, "g")) ?? []).length, 2, "logged once per fallback turn");
  } finally {
    await rig.stop();
  }
});

test("a cooling pin falls back on the next turn, and an in-turn retry honours the pin first", async () => {
  let rateLimited = true;
  const rig = await nativeRig((seen) => seen.authorization === "Bearer stored-token" && rateLimited
    ? { status: 429, headers: { "retry-after": "300" }, body: "{}" }
    : { status: 200 });
  try {
    const pin = rig.stored.id.slice(0, 8);
    assert.equal(await rig.send("cooling-pin", { model: `claude#${pin}:claude-opus-5` }), 200);
    assert.deepEqual(rig.seen.map((item) => item.authorization), ["Bearer stored-token", "Bearer current-token"], "the refused pin is retried from the pool");
    rateLimited = false;

    assert.equal(await rig.send("after-cooling", { model: `claude#${pin}:claude-opus-5` }), 200);
    assert.deepEqual(rig.seen.at(-1)!.authorization, "Bearer current-token", "a cooling pin is not retried while it rests");
    assert.match(await readLogged(path.join(rig.home, "router.log")), new RegExp(`account-pin fallback ${pin} → current`));
  } finally {
    await rig.stop();
  }

  // The pin first, then the ordinary order: a pin that is not the pool's first choice leads the turn.
  const third = await nativeRig((seen) => seen.authorization === "Bearer third-token"
    ? { status: 429, headers: { "retry-after": "300" }, body: "{}" }
    : { status: 200 });
  try {
    const pin = third.third.id.slice(0, 8);
    assert.equal(await third.send("pin-retry", { model: `claude#${pin}:claude-opus-5` }), 200);
    assert.deepEqual(third.seen.map((item) => item.authorization), ["Bearer third-token", "Bearer current-token"], "the pin answered first; the retry used the pool");
  } finally {
    await third.stop();
  }
});

// The pool's `models` list is a snapshot: a Claude id it does not list (unticked, or released after
// the provider was saved) left on the app's own login, and that login's 5h 429 reached the client
// while the other accounts sat idle (2026-11-14).
test("a Claude id the pool does not list still rotates when the app's own login is limited", async () => {
  const rig = await nativeRig((seen) => seen.authorization === "Bearer current-token"
    ? { status: 429, headers: { "retry-after": "300" }, body: JSON.stringify({ type: "error", error: { type: "rate_limit_error" } }) }
    : { status: 200 });
  try {
    assert.equal(await rig.send("unlisted-1", { model: "claude-sonnet-5-9" }), 200, "the 429 on the current login is retried on the next account");
    assert.deepEqual(rig.seen.map((item) => item.authorization), ["Bearer current-token", "Bearer stored-token"]);
    assert.equal(rig.seen[1]!.body.model, "claude-sonnet-5-9", "the id reaches the account unchanged");
    assert.match(await readLogged(path.join(rig.home, "router.log")), /CLAUDE claude-sonnet-5-9->claude-sonnet-5-9/);
  } finally {
    await rig.stop();
  }
});

test("an unlisted Claude id's native web search and token count stay on the app's own login", async () => {
  const rig = await nativeRig(() => ({ status: 200 }));
  try {
    // The CLI's search side request: the one web_search tool and its fixed sentence.
    assert.equal(await rig.send("search-1", { model: "claude-haiku-5-9", content: "Perform a web search for the query: weather" }), 200);
    assert.equal(await rig.send("count-1", { model: "claude-sonnet-5-9", path: "/v1/messages/count_tokens" }), 200);
    assert.deepEqual(rig.seen.map((item) => item.authorization), ["Bearer current-token", "Bearer current-token"],
      "neither spends a window, so neither is moved onto a stored account");
  } finally {
    await rig.stop();
  }
});

test("without a pool, or on a caller's own key, an unlisted Claude id still passes through untouched", async () => {
  const off = await nativeRig(() => ({ status: 429, body: JSON.stringify({ type: "error", error: { type: "rate_limit_error" } }) }), { type: "anthropic", auth: "claude-code" });
  try {
    assert.equal(await off.send("rotation-off", { model: "claude-sonnet-5-9" }), 429, "rotation off: the login's own answer reaches the client");
    assert.equal(off.seen.length, 1);
    assert.equal(off.seen[0]!.authorization, "Bearer current-token");
  } finally {
    await off.stop();
  }
  const keyed = await nativeRig(() => ({ status: 429, body: JSON.stringify({ type: "error", error: { type: "rate_limit_error" } }) }));
  try {
    assert.equal(await keyed.send("script-2", { model: "claude-sonnet-5-9", auth: "x-api-key: sk-ant-api03-script\r\nuser-agent: Python-urllib/3.12\r\n" }), 429);
    assert.equal(keyed.seen.length, 1, "a caller's own key is not rotated");
    assert.equal(keyed.seen[0]!.apiKey, "sk-ant-api03-script");
    assert.equal(keyed.seen[0]!.body.model, "claude-sonnet-5-9");
  } finally {
    await keyed.stop();
  }
});
