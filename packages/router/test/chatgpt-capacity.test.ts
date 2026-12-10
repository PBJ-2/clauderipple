// Integration tests for Codex backend-capacity 429 handling:
// - short Retry-After-capped rate-limit cooldown (min(Retry-After, 60s), 10s default)
// - immediate failover to the next ChatGPT account or a configured fallback provider
// - no 10-attempt transient retry ladder, no weekly quota-window park, no usage-cap hold
// - /api/mod-options usability staying aligned with the adapter's ready/cooling state
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";

import { startAdmin, type ModOptions } from "../src/admin.ts";
import { CertStore } from "../src/certs.ts";
import { DEFAULTS, type Config } from "../src/config.ts";
import { UpstreamHealth } from "../src/health.ts";
import { Logger } from "../src/log.ts";
import { CredentialPool } from "../src/pool.ts";
import { saveChatGptAccount, updateChatGptAccount } from "../src/providers/chatgpt/accounts.ts";
import { ChatGptAdapter } from "../src/providers/chatgpt/index.ts";
import type { AnthropicRequest } from "../src/providers/chatgpt/translate.ts";
import { Proxy } from "../src/proxy.ts";
import { RequestLog } from "../src/requestlog.ts";
import { createCa } from "../src/x509.ts";

const CAPACITY_BODY = JSON.stringify({
  error: {
    type: "rate_limit_error",
    code: "turn_rate_limit_exceeded",
    message: "Codex is at capacity, please try again later",
  },
});

const LIMITING_BODY = JSON.stringify({
  error: { message: "Server is temporarily limiting requests (not your usage limit)" },
});

const FULL_WEEKLY_HEADERS: Record<string, string> = {
  "x-codex-plan-type": "prolite",
  "x-codex-primary-used-percent": "100",
  "x-codex-primary-window-minutes": "10080",
  "x-codex-primary-reset-after-seconds": "535755",
};

const noClaudeCodeCredentialReaders = { keychain: () => null, credentialsFile: () => null };

function jwt(claims: Record<string, unknown>): string {
  const part = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${part({ alg: "none" })}.${part(claims)}.sig`;
}

function grant(accountId: string, email: string, token: string, refreshToken = `rt-${token}`) {
  return {
    accessToken: token,
    refreshToken,
    idToken: jwt({ email, "https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_plan_type: "plus" } }),
    accountId,
    expiresAt: Date.now() + 24 * 3_600_000,
  };
}

function sse(evs: Record<string, unknown>[]): string {
  return evs.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

const codexOkSse = sse([
  { type: "response.created", response: { id: "resp_ok" } },
  { type: "response.output_item.added", item: { type: "message", id: "m1" } },
  { type: "response.output_text.delta", delta: "ok from codex", item_id: "m1" },
  { type: "response.output_item.done", item: { type: "message", id: "m1" } },
  { type: "response.completed", response: { id: "resp_ok", usage: { input_tokens: 10, output_tokens: 3 } } },
]);

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

function wholeResponse(socket: tls.TLSSocket, limitMs = 5000): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const done = (): void => { clearTimeout(timer); socket.off("data", data); resolve(Buffer.concat(chunks)); };
    const timer = setTimeout(done, limitMs);
    const data = (d: Buffer): void => {
      chunks.push(d);
      const all = Buffer.concat(chunks);
      const split = all.indexOf("\r\n\r\n");
      if (split < 0) return;
      const head = all.subarray(0, split).toString("latin1");
      const length = /\r\ncontent-length:\s*(\d+)/i.exec(head);
      if (length) { if (all.length - split - 4 >= Number(length[1])) done(); return; }
      if (/\r\ntransfer-encoding:\s*chunked/i.test(head) && (all.subarray(split + 4).includes("\r\n0\r\n\r\n") || all.subarray(split + 4).toString("latin1").startsWith("0\r\n\r\n"))) done();
    };
    socket.on("data", data);
    socket.once("close", done);
    socket.once("end", done);
  });
}

async function startServer(handler: http.RequestListener): Promise<{ port: number; url: string; close: () => Promise<void> }> {
  const s = http.createServer(handler);
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  const port = (s.address() as net.AddressInfo).port;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => s.close(() => resolve())),
  };
}

function callAdapterFront(port: number, conversation: string): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  const req: AnthropicRequest = {
    model: "claude-opus-4-6",
    stream: true,
    metadata: { user_id: conversation },
    system: "sys",
    messages: [{ role: "user", content: "hi" }],
  };
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(req);
    const r = http.request(
      { host: "127.0.0.1", port, method: "POST", path: "/v1/messages", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) } },
      (res) => {
        let body = "";
        res.on("data", (c: Buffer) => (body += c.toString()));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      },
    );
    r.on("error", reject);
    r.end(data);
  });
}

async function withIsolatedEnv<T>(home: string, fn: () => Promise<T>): Promise<T> {
  const prevHome = process.env.CLAUDERIPPLE_HOME;
  const prevSettings = process.env.CLAUDE_SETTINGS_PATH;
  const prevCodex = process.env.CODEX_HOME;
  process.env.CLAUDERIPPLE_HOME = home;
  process.env.CLAUDE_SETTINGS_PATH = path.join(home, "claude-settings.json");
  process.env.CODEX_HOME = path.join(home, "codex-empty");
  try {
    return await fn();
  } finally {
    if (prevHome === undefined) delete process.env.CLAUDERIPPLE_HOME;
    else process.env.CLAUDERIPPLE_HOME = prevHome;
    if (prevSettings === undefined) delete process.env.CLAUDE_SETTINGS_PATH;
    else process.env.CLAUDE_SETTINGS_PATH = prevSettings;
    if (prevCodex === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodex;
  }
}

test("proxy failover: a Codex capacity 429 cools the account briefly so the next request routes to the fallback", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-cap-proxy-"));
  let codexHits = 0;
  let fallbackHits = 0;

  const codex = await startServer((req, res) => {
    req.resume();
    req.on("end", () => {
      codexHits++;
      res
        .writeHead(429, {
          "content-type": "application/json",
          "retry-after": "205",
          ...FULL_WEEKLY_HEADERS,
        })
        .end(CAPACITY_BODY);
    });
  });

  const fallback = await startServer((req, res) => {
    req.resume();
    req.on("end", () => {
      fallbackHits++;
      res
        .writeHead(200, { "content-type": "text/event-stream" })
        .end('data: {"choices":[{"delta":{"content":"fallback answer"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
  });

  const ca = createCa({ cn: "clauderipple test" });
  fs.writeFileSync(path.join(home, "ca.pem"), ca.certPem);
  fs.writeFileSync(path.join(home, "ca.key"), ca.keyPem);
  saveChatGptAccount(home, grant("ws-cap", "cap@example.test", "tok-cap"));

  const proxyPort = await freePort();
  const cfg: Config = {
    ...DEFAULTS,
    listen: { host: "127.0.0.1", port: proxyPort },
    providers: {
      chatgpt: { type: "chatgpt", auth: "own", url: codex.url, models: [{ id: "gpt-5.6-terra" }] },
      compat: { type: "openai-compatible", url: `${fallback.url}/v1`, headers: { authorization: "Bearer fb-key" } },
    },
    routes: {
      "claude-opus-4-8": {
        provider: "chatgpt",
        model: "gpt-5.6-terra",
        fallbacks: [{ provider: "compat", model: "fb-model" }],
      },
    },
    direct: [],
  };

  const proxy = new Proxy({
    config: () => cfg,
    log: new Logger(path.join(home, "router.log"), 1e6, 1, false),
    certs: new CertStore(home),
    health: new UpstreamHealth(() => 100, () => {}),
    home,
    requests: new RequestLog(path.join(home, "requests.jsonl")),
    claudeCodeCredentialReaders: noClaudeCodeCredentialReaders,
  });

  const sendTurn = async (): Promise<{ status: number; headers: Record<string, string>; body: string }> => {
    const sock = net.connect(proxyPort, "127.0.0.1");
    await new Promise<void>((resolve) => sock.once("connect", () => resolve()));
    sock.write("CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n");
    await new Promise<void>((resolve) => sock.once("data", () => resolve()));
    const secure = tls.connect({ socket: sock, servername: "api.anthropic.com", ca: ca.certPem });
    await new Promise<void>((resolve) => secure.once("secureConnect", () => resolve()));
    const body = JSON.stringify({ model: "claude-opus-4-8", max_tokens: 16, metadata: { user_id: "user-cap" }, messages: [{ role: "user", content: "hi" }] });
    secure.write(`POST /v1/messages HTTP/1.1\r\nHost: api.anthropic.com\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    const all = await wholeResponse(secure);
    secure.destroy();
    const split = all.indexOf("\r\n\r\n");
    const head = all.subarray(0, split < 0 ? all.length : split).toString("latin1");
    const headers: Record<string, string> = {};
    for (const line of head.split("\r\n").slice(1)) {
      const at = line.indexOf(":");
      if (at > 0) headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
    }
    return {
      status: Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? 0),
      headers,
      body: split < 0 ? "" : all.subarray(split + 4).toString("utf8"),
    };
  };

  await proxy.listen();
  try {
    const first = await sendTurn();
    assert.equal(first.status, 429);
    assert.equal(codexHits, 1, "capacity 429 does not trigger the 10-attempt transient retry ladder");
    assert.equal(fallbackHits, 0);
    assert.equal(first.headers["retry-after"], "60", "Retry-After: 205 is capped at 60s instead of leaking 205s or 535755s");
    assert.equal(first.headers["x-should-retry"], undefined);

    for (let waited = 0; proxy.stats.inFlight > 0 && waited < 2_000; waited += 5) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.deepEqual(proxy.providerHealth.snapshot(), {}, "capacity 429 does not mark provider exhausted");
    const account = proxy.chatgptAccounts().chatgpt?.[0];
    assert.equal(account?.state, "cooling");
    assert.ok((account?.cooldownSeconds ?? 0) > 0 && (account?.cooldownSeconds ?? 0) <= 60);
    assert.equal(account?.quota, null, "100% weekly headers on a capacity 429 are not stored");

    const second = await sendTurn();
    assert.equal(second.status, 200, "healthy fallback takes over while the ChatGPT account cools");
    assert.match(second.body, /fallback answer/);
    assert.equal(codexHits, 1, "cooling ChatGPT account is skipped in favour of fallback");
    assert.equal(fallbackHits, 1);
  } finally {
    proxy.close();
    await codex.close();
    await fallback.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("capacity 429 cooldown respects Retry-After (10s default, 60s cap), skips weekly park and usage-cap holds, and recovers quickly", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-cap-clock-"));
  let reply: { status: number; headers?: Record<string, string>; body?: string } = {
    status: 429,
    headers: { ...FULL_WEEKLY_HEADERS },
    body: CAPACITY_BODY,
  };
  let hits = 0;
  const backend = await startServer((req, res) => {
    req.resume();
    req.on("end", () => {
      hits++;
      res
        .writeHead(reply.status, { "content-type": reply.status === 200 ? "text/event-stream" : "application/json", ...(reply.headers ?? {}) })
        .end(reply.body ?? codexOkSse);
    });
  });

  const saved = saveChatGptAccount(home, grant("ws-clock", "clock@example.test", "tok-clock"));
  updateChatGptAccount(home, saved.id, { usageCap: 70 });

  let clock = Date.now();
  const pool = new CredentialPool({ now: () => clock });
  const adapter = new ChatGptAdapter("chatgpt", { type: "chatgpt", auth: "own", url: backend.url }, home, new Logger(null, 1e9, 0, false), pool, undefined, () => clock);
  const front = await startServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => void adapter.handle(req, res, "/v1/messages", JSON.parse(Buffer.concat(chunks).toString()) as AnthropicRequest, "gpt-6-sol", "high"));
  });

  try {
    // (a) No Retry-After header -> 10s default despite 535,755s weekly reset header, and no usage-cap hold.
    const a = await callAdapterFront(front.port, "conv-a");
    assert.equal(a.status, 429);
    assert.equal(hits, 1);
    assert.equal(a.headers["retry-after"], "10");
    assert.equal(adapter.accountStatus()[0]?.state, "cooling");
    assert.equal(adapter.accountStatus()[0]?.cooldownSeconds, 10);
    assert.equal(adapter.accountStatus()[0]?.capRest, undefined);
    assert.equal(adapter.accountStatus()[0]?.quota, null);
    assert.equal(adapter.hasUsable(), false);

    clock += 5_000;
    assert.equal(adapter.accountStatus()[0]?.state, "cooling");
    assert.equal(adapter.hasUsable(), false);

    clock += 6_000; // +11s total
    assert.equal(adapter.accountStatus()[0]?.state, "ready");
    assert.equal(adapter.hasUsable(), true);
    assert.equal(adapter.accountStatus()[0]?.capRest, undefined);

    reply = { status: 200 };
    const recovered = await callAdapterFront(front.port, "conv-a");
    assert.equal(recovered.status, 200);
    assert.equal(hits, 2, "account reaches backend again right after the 10s cooldown");

    // (b) Explicit Retry-After: 15 -> 15s cooldown.
    reply = { status: 429, headers: { "retry-after": "15", ...FULL_WEEKLY_HEADERS }, body: CAPACITY_BODY };
    const b = await callAdapterFront(front.port, "conv-b");
    assert.equal(b.status, 429);
    assert.equal(hits, 3);
    assert.equal(b.headers["retry-after"], "15");
    assert.equal(adapter.accountStatus()[0]?.cooldownSeconds, 15);
    assert.equal(adapter.accountStatus()[0]?.capRest, undefined);

    clock += 16_000;
    assert.equal(adapter.accountStatus()[0]?.state, "ready");
    assert.equal(adapter.hasUsable(), true);

    // (c) Explicit Retry-After: 205 -> capped at 60s.
    reply = { status: 429, headers: { "retry-after": "205", ...FULL_WEEKLY_HEADERS }, body: CAPACITY_BODY };
    const c = await callAdapterFront(front.port, "conv-c");
    assert.equal(c.status, 429);
    assert.equal(hits, 4);
    assert.equal(c.headers["retry-after"], "60");
    assert.equal(adapter.accountStatus()[0]?.cooldownSeconds, 60);
    assert.equal(adapter.accountStatus()[0]?.capRest, undefined);

    clock += 59_000;
    assert.equal(adapter.accountStatus()[0]?.state, "cooling");
    assert.equal(adapter.hasUsable(), false);

    clock += 2_000; // +61s total
    assert.equal(adapter.accountStatus()[0]?.state, "ready");
    assert.equal(adapter.hasUsable(), true);
  } finally {
    await front.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("multi-account rotation steps aside on the first Codex capacity 429 without running the retry ladder", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-cap-multi-"));
  const seenTokens: string[] = [];

  const backend = await startServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const token = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
      seenTokens.push(token);
      if (token === "tok-0") {
        res
          .writeHead(429, { "content-type": "application/json", "retry-after": "205", ...FULL_WEEKLY_HEADERS })
          .end(LIMITING_BODY);
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" }).end(codexOkSse);
    });
  });

  saveChatGptAccount(home, grant("ws-0", "u0@example.test", "tok-0"));
  saveChatGptAccount(home, grant("ws-1", "u1@example.test", "tok-1"));

  let clock = Date.now();
  const pool = new CredentialPool({ now: () => clock });
  const adapter = new ChatGptAdapter("chatgpt", { type: "chatgpt", auth: "own", url: backend.url }, home, new Logger(null, 1e9, 0, false), pool, undefined, () => clock);
  const front = await startServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => void adapter.handle(req, res, "/v1/messages", JSON.parse(Buffer.concat(chunks).toString()) as AnthropicRequest, "gpt-6-sol", "high"));
  });

  try {
    const r = await callAdapterFront(front.port, "conv-multi");
    assert.equal(r.status, 200);
    assert.match(r.body, /ok from codex/);
    assert.deepEqual(seenTokens, ["tok-0", "tok-1"], "moves to the second account after a single capacity refusal");
    const statuses = adapter.accountStatus();
    assert.equal(statuses[0]?.state, "cooling");
    assert.equal(statuses[0]?.cooldownSeconds, 60);
    assert.equal(statuses[0]?.quota, null);
    assert.equal(statuses[1]?.state, "ready");

    clock += 61_000;
    assert.equal(adapter.accountStatus()[0]?.state, "ready", "first account returns quickly after the capped cooldown");
  } finally {
    await front.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("/api/mod-options usability stays aligned with adapter ready/cooling state across a Codex capacity 429", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-cap-mod-"));
  let reply: { status: number; headers?: Record<string, string>; body?: string } = {
    status: 429,
    headers: { "retry-after": "15", ...FULL_WEEKLY_HEADERS },
    body: CAPACITY_BODY,
  };

  const backend = await startServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res
        .writeHead(reply.status, { "content-type": reply.status === 200 ? "text/event-stream" : "application/json", ...(reply.headers ?? {}) })
        .end(reply.body ?? codexOkSse);
    });
  });

  await withIsolatedEnv(home, async () => {
    saveChatGptAccount(home, grant("ws-mod", "mod@example.test", "tok-mod"));

    let clock = Date.now();
    const pool = new CredentialPool({ now: () => clock });
    const adapter = new ChatGptAdapter("chatgpt", { type: "chatgpt", auth: "own", url: backend.url }, home, new Logger(null, 1e9, 0, false), pool, undefined, () => clock);
    const front = await startServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => void adapter.handle(req, res, "/v1/messages", JSON.parse(Buffer.concat(chunks).toString()) as AnthropicRequest, "gpt-6-sol", "high"));
    });

    const cfg: Config = {
      ...DEFAULTS,
      admin: { port: 0 },
      providers: { chatgpt: { type: "chatgpt", auth: "own", url: backend.url, models: [{ id: "gpt-6-sol" }] } },
      routes: {},
      direct: [],
      aliases: {},
    };
    const configFile = path.join(home, "config.json");
    fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2));

    const admin = await startAdmin({
      config: () => cfg,
      configFile,
      log: new Logger(null, 1_000_000, 1, false),
      stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 0, completed: 0, failed: 0 }),
      health: () => 0,
      version: "0.0.0-test",
      requests: new RequestLog(path.join(home, "logs", "requests.jsonl")),
      claudeCodeCredentialReaders: noClaudeCodeCredentialReaders,
      modelScoresFetch: async () => new Response("{}"),
      chatgpt: () => ({
        quota: { chatgpt: adapter.lastRateLimits },
        auth: { chatgpt: adapter.describeAuth() },
        accounts: () => ({ chatgpt: adapter.accountStatus() }),
      }),
    });

    const modUsable = async (): Promise<boolean | undefined> => {
      const res = await fetch(`http://127.0.0.1:${admin.port}/api/mod-options`);
      assert.equal(res.status, 200);
      return ((await res.json()) as ModOptions).providers.find((p) => p.name === "chatgpt")?.usable;
    };

    try {
      // Case A: no prior quota reading.
      assert.equal(adapter.accountStatus()[0]?.state, "ready");
      assert.equal(await modUsable(), true);

      const first = await callAdapterFront(front.port, "conv-mod-a");
      assert.equal(first.status, 429);
      assert.equal(adapter.accountStatus()[0]?.state, "cooling");
      assert.equal(await modUsable(), false, "unusable while the short capacity cooldown runs");

      clock += 16_000;
      assert.equal(adapter.accountStatus()[0]?.state, "ready");
      assert.equal(adapter.accountStatus()[0]?.quota, null);
      assert.equal(await modUsable(), true, "usable again as soon as the cooldown ends, because 100% capacity headers were ignored");

      // Case B: prior healthy 40% quota snapshot is preserved across a capacity 429.
      reply = {
        status: 200,
        headers: {
          "x-codex-plan-type": "prolite",
          "x-codex-primary-used-percent": "40",
          "x-codex-primary-window-minutes": "10080",
          "x-codex-primary-reset-after-seconds": "535755",
        },
      };
      const ok = await callAdapterFront(front.port, "conv-mod-b");
      assert.equal(ok.status, 200);
      assert.equal(await modUsable(), true);

      reply = { status: 429, headers: { "retry-after": "15", ...FULL_WEEKLY_HEADERS }, body: CAPACITY_BODY };
      const cap = await callAdapterFront(front.port, "conv-mod-b");
      assert.equal(cap.status, 429);
      assert.equal(adapter.accountStatus()[0]?.state, "cooling");
      assert.equal(await modUsable(), false);

      clock += 16_000;
      assert.equal(adapter.accountStatus()[0]?.state, "ready");
      const quota = adapter.accountStatus()[0]?.quota as { rate_limits?: { primary?: { used_percent?: number } } } | null;
      assert.equal(quota?.rate_limits?.primary?.used_percent, 40);
      assert.equal(await modUsable(), true, "prior 40% reading survives and picker stays aligned with adapter ready state");
    } finally {
      admin.close();
      await front.close();
      await backend.close();
    }
  }).finally(() => {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
});

test("a dashboard poll's quota refresh does not end a Codex capacity cooldown early", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-cap-refresh-"));
  let turnHits = 0;
  let usageHits = 0;
  let turnReply: { status: number; headers?: Record<string, string>; body?: string } = {
    status: 429,
    headers: { "retry-after": "30", ...FULL_WEEKLY_HEADERS },
    body: CAPACITY_BODY,
  };

  const backend = await startServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if ((req.url ?? "").split("?")[0] === "/wham/usage") {
        usageHits++;
        // The plan window has plenty of room: only the backend's pool is short.
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          plan_type: "prolite",
          rate_limit: { allowed: true, primary_window: { used_percent: 40, limit_window_seconds: 604800, reset_after_seconds: 535755 }, secondary_window: null },
        }));
        return;
      }
      turnHits++;
      res
        .writeHead(turnReply.status, { "content-type": turnReply.status === 200 ? "text/event-stream" : "application/json", ...(turnReply.headers ?? {}) })
        .end(turnReply.body ?? codexOkSse);
    });
  });

  await withIsolatedEnv(home, async () => {
    saveChatGptAccount(home, grant("ws-refresh", "refresh@example.test", "tok-refresh"));

    let clock = Date.now();
    const pool = new CredentialPool({ now: () => clock });
    const adapter = new ChatGptAdapter("chatgpt", { type: "chatgpt", auth: "own", url: backend.url }, home, new Logger(null, 1e9, 0, false), pool, undefined, () => clock);
    const front = await startServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => void adapter.handle(req, res, "/v1/messages", JSON.parse(Buffer.concat(chunks).toString()) as AnthropicRequest, "gpt-6-sol", "high"));
    });

    const cfg: Config = {
      ...DEFAULTS,
      admin: { port: 0 },
      providers: { chatgpt: { type: "chatgpt", auth: "own", url: backend.url, models: [{ id: "gpt-6-sol" }] } },
      routes: {},
      direct: [],
      aliases: {},
    };
    const configFile = path.join(home, "config.json");
    fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2));

    const admin = await startAdmin({
      config: () => cfg,
      configFile,
      log: new Logger(null, 1_000_000, 1, false),
      stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 0, completed: 0, failed: 0 }),
      health: () => 0,
      version: "0.0.0-test",
      requests: new RequestLog(path.join(home, "logs", "requests.jsonl")),
      claudeCodeCredentialReaders: noClaudeCodeCredentialReaders,
      modelScoresFetch: async () => new Response("{}"),
      // The production wiring: a poll with no fresh reading asks /wham/usage through the adapter.
      chatgpt: () => ({
        quota: { chatgpt: adapter.lastRateLimits },
        auth: { chatgpt: adapter.describeAuth() },
        refresh: () => adapter.fetchRateLimits(),
        accounts: () => ({ chatgpt: adapter.accountStatus() }),
      }),
    });

    const modUsable = async (): Promise<boolean | undefined> => {
      const res = await fetch(`http://127.0.0.1:${admin.port}/api/mod-options`);
      assert.equal(res.status, 200);
      return ((await res.json()) as ModOptions).providers.find((p) => p.name === "chatgpt")?.usable;
    };

    try {
      const refused = await callAdapterFront(front.port, "conv-refresh");
      assert.equal(refused.status, 429);
      assert.equal(turnHits, 1);
      assert.equal(adapter.accountStatus()[0]?.quota, null, "the capacity 429's headers are not recorded");

      clock += 5_000;
      assert.equal(await modUsable(), false, "the poll still sees the capacity cooldown");
      assert.equal(usageHits, 1, "the poll refreshed the reading through the adapter");
      const quota = adapter.accountStatus()[0]?.quota as { rate_limits?: { primary?: { used_percent?: number } } } | null;
      assert.equal(quota?.rate_limits?.primary?.used_percent, 40, "the refreshed reading shows room");
      assert.equal(adapter.accountStatus()[0]?.state, "cooling");
      assert.equal(adapter.accountStatus()[0]?.cooldownSeconds, 25, "the capacity rest keeps its own Retry-After");
      assert.equal(adapter.hasUsable(), false, "the next turn goes to the fallback, not back to the overloaded backend");

      const during = await callAdapterFront(front.port, "conv-refresh");
      assert.equal(during.status, 429);
      assert.equal(turnHits, 1, "no turn reaches the backend while the capacity rest runs");

      clock += 26_000; // past the 30 s Retry-After
      assert.equal(adapter.accountStatus()[0]?.state, "ready");
      assert.equal(await modUsable(), true);
      turnReply = { status: 200 };
      const recovered = await callAdapterFront(front.port, "conv-refresh");
      assert.equal(recovered.status, 200);
      assert.equal(turnHits, 2);
    } finally {
      admin.close();
      await front.close();
      await backend.close();
    }
  }).finally(() => {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
});
