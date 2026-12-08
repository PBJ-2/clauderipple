// A google provider is a normal translated provider: the real proxy must route a declared model to
// it over CONNECT/TLS, tag the request log GOOGLE, and refuse a `thread: continue` the way the other
// threadless providers do (§4d). Drives the real proxy, the way Claude Code reaches it.
import { test } from "node:test";
import { readLogged } from "./logged.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";

import { CertStore } from "../src/certs.ts";
import { DEFAULTS, type Config } from "../src/config.ts";
import { UpstreamHealth } from "../src/health.ts";
import { Logger } from "../src/log.ts";
import { Proxy } from "../src/proxy.ts";
import { RequestLog, type RequestRecord } from "../src/requestlog.ts";
import { createCa } from "../src/x509.ts";
import { saveGoogleAccount } from "../src/providers/google/accounts.ts";
import { PRESETS } from "../src/presets.ts";
import { agyEnvironmentNames } from "../src/providers/google/acp-session.ts";

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

type Rig = { config: Config; proxy: () => Proxy; restart: () => Promise<void>; health: () => ReturnType<Proxy["credentialHealth"]>; home: string; logs: () => Promise<string>; send: (body: unknown, path?: string) => Promise<{ status: number; headers: string; body: string }>; records: () => RequestRecord[]; stop: () => Promise<void>; seen: { path: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> }[] };

/** What the fake upstream answers: fixed, or decided per request (1-based) — a credential differs per key. */
type Reply = { status: number; body: string; headers?: Record<string, string> };

type RigOptions = {
  /** Sign in an Antigravity account and answer its SDK prompt with 429. */
  promptRefusal?: boolean;
  /** Which google wire the test drives: a native `google` provider, or OpenCode's folded `google` model. */
  argon?: "google" | "opencode";
  reply?: (n: number, headers: http.IncomingHttpHeaders) => Reply | undefined;
  acpFallback?: boolean;
  provider?: (url: string) => Config["providers"][string];
  /** Several keys on the OpenCode provider, in configured order; `headers` mirrors the first. */
  credentials?: { id: string; label?: string; headers: Record<string, string> }[];
};

async function rig(options: RigOptions = {}): Promise<Rig> {
  const { promptRefusal = false, argon, credentials } = options;
  const seen: Rig["seen"] = [];
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ path: req.url ?? "", headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> });
      const answer = options.reply?.(seen.length, req.headers);
      if (answer) {
        res.writeHead(answer.status, { "content-type": "application/json", ...answer.headers });
        res.end(answer.body);
        return;
      }
      if (promptRefusal && JSON.stringify(seen.at(-1)!.body).includes("You are a Claude agent, built on Anthropic's Claude Agent SDK.")) {
        res.writeHead(429, { "content-type": "application/json" }).end(JSON.stringify({ error: {
          code: 429, status: "RESOURCE_EXHAUSTED", message: "Resource has been exhausted (e.g. check quota).",
        } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        [
          { candidates: [{ content: { parts: [{ text: "Hi" }] } }] },
          { candidates: [{ finishReason: "STOP" }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 1 } },
        ]
          .map((record) => `data: ${JSON.stringify(record)}\n\n`)
          .join(""),
      );
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = (upstream.address() as net.AddressInfo).port;

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-proxy-google-"));
  if (promptRefusal) saveGoogleAccount(home, {
    accessToken: "test-google-token", projectId: "test-project", email: "test@example.test", expiresAt: Date.now() + 3_600_000,
  });
  const ca = createCa({ cn: "clauderipple google test" });
  fs.writeFileSync(path.join(home, "ca.pem"), ca.certPem);
  fs.writeFileSync(path.join(home, "ca.key"), ca.keyPem);
  const proxyPort = await freePort();
  const go = PRESETS.find(p => p.id === "opencode-go")!;
  const argonModel = go.fallbackModels.find(m => m.id === "gemini-4-argon-contributor")!;
  const cfg: Config = {
    ...DEFAULTS,
    listen: { host: "127.0.0.1", port: proxyPort },
    providers: argon === "opencode" ? { "opencode-go": {
      type: "openai-compatible", preset: go.id, ...(go.wire ? { wire: go.wire } : {}),
      url: `http://127.0.0.1:${upstreamPort}/zen/go/v1`, headers: credentials ? credentials[0]!.headers : { authorization: "Bearer test-key" },
      ...(credentials ? { credentials } : {}),
      ...(go.sessionHeader ? { sessionHeader: go.sessionHeader } : {}),
      models: [{ ...argonModel, url: `http://127.0.0.1:${upstreamPort}/inference/go/google`, effortLevels: ["low", "medium", "high"] }],
    } } : { google: { type: "google", auth: promptRefusal ? "antigravity" : "api-key", apiKey: "test-key", url: `http://127.0.0.1:${upstreamPort}`, models: [{ id: argon ? "gemini-4-argon" : "gemini-3-pro-preview" }] } },
    routes: {},
    direct: [],
    aliases: {},
  };
  if (options.provider) cfg.providers = { google: options.provider(`http://127.0.0.1:${upstreamPort}`) };
  if (options.acpFallback) {
    cfg.providers.backup = { type: "google", auth: "api-key", apiKey: "test-key", url: `http://127.0.0.1:${upstreamPort}`, models: [{ id: "gemini-backup" }] };
    cfg.routes["claude-opus-4-8"] = { provider: "google", model: "gemini-acp", fallbacks: [{ provider: "backup", model: "gemini-backup" }] };
  }
  const requests = new RequestLog(path.join(home, "requests.jsonl"));
  const makeProxy = () => new Proxy({
    config: () => cfg,
    log: new Logger(path.join(home, "router.log"), 1e6, 1, false),
    certs: new CertStore(home),
    health: new UpstreamHealth(() => 100, () => {}),
    home,
    requests,
    agentDir: path.join(home, "agents"),
  });
  let proxy = makeProxy();
  await proxy.listen();
  if (promptRefusal) {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async input => {
      assert.match(String(input), /:retrieveUserQuotaSummary$/);
      return Response.json({ groups: [{ displayName: "Gemini Models", buckets: ["5h", "weekly"].map(window => ({
        bucketId: `gemini-${window}`, displayName: window, window, remainingFraction: 0.9,
        resetTime: new Date(Date.now() + 3_600_000).toISOString(),
      })) }] });
    };
    try { await proxy.googleUsage("google"); }
    finally { globalThis.fetch = originalFetch; }
  }

  const send = async (body: unknown, pathName = "/v1/messages"): Promise<{ status: number; headers: string; body: string }> => {
    const sock = net.connect(proxyPort, "127.0.0.1");
    await new Promise<void>((r) => sock.once("connect", () => r()));
    sock.write("CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n");
    await new Promise<void>((r) => sock.once("data", () => r()));
    const secure = tls.connect({ socket: sock, servername: "api.anthropic.com", ca: ca.certPem });
    await new Promise<void>((r) => secure.once("secureConnect", () => r()));
    const raw = JSON.stringify(body);
    secure.write(
      `POST ${pathName} HTTP/1.1\r\nHost: api.anthropic.com\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(raw)}\r\n\r\n${raw}`,
    );
    // Anthropic streams chunked; wait for the terminal message_stop (or a short settle) so the whole
    // SSE body is present before we assert on it.
    const text = await new Promise<string>((resolve, reject) => {
      let received = "";
      let settle: NodeJS.Timeout | undefined;
      secure.on("data", (d: Buffer) => {
        received += d.toString("latin1");
        if (/message_stop|"type":"error"/.test(received)) return resolve(received);
        if (settle) clearTimeout(settle);
        settle = setTimeout(() => resolve(received), 150);
      });
      secure.once("error", reject);
    });
    secure.destroy();
    const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0);
    const split = text.indexOf("\r\n\r\n");
    const head = split >= 0 ? text.slice(0, split) : "";
    let raw2 = split >= 0 ? text.slice(split + 4) : "";
    if (/\r\ntransfer-encoding:\s*chunked/i.test(head)) {
      let out = "";
      let offset = 0;
      while (offset < raw2.length) {
        const lineEnd = raw2.indexOf("\r\n", offset);
        if (lineEnd < 0) break;
        const length = Number.parseInt(raw2.slice(offset, lineEnd), 16);
        if (!Number.isFinite(length) || length === 0) break;
        const start = lineEnd + 2;
        out += raw2.slice(start, start + length);
        offset = start + length + 2;
      }
      raw2 = out;
    }
    return { status, headers: head, body: raw2 };
  };

  return {
    home,
    config: cfg,
    proxy: () => proxy,
    restart: async () => { await proxy.close(); proxy = makeProxy(); await proxy.listen(); },
    health: () => proxy.credentialHealth(),
    logs: () => readLogged(path.join(home, "router.log")),
    send,
    records: () => requests.list(20),
    seen,
    stop: async () => {
      await proxy.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

test("an Antigravity SDK refusal is logged as an upstream request failure without disabling compatible requests", async () => {
  const r = await rig({ promptRefusal: true });
  try {
    const body = { model: "gemini-3-pro-preview", max_tokens: 16, stream: true,
      system: "You are a Claude agent, built on Anthropic's Claude Agent SDK.", messages: [{ role: "user", content: "hi" }] };
    const refused = await r.send(body);
    assert.equal(refused.status, 400);
    assert.match(refused.body, /invalid_request_error/);
    const record = r.records().find(row => row.status === 400)!;
    assert.ok(record);
    assert.equal(record.provider, "google");
    assert.equal(record.refusal, "prompt-incompatible");
    assert.equal(record.ok, false);
    assert.equal(record.upstreamCalled, undefined);
    assert.match(record.note!, /upstream 429/);
    assert.equal(r.seen.length, 1);
    const compatible = await r.send({ ...body, system: "Ordinary system instructions." });
    assert.equal(compatible.status, 200);
    assert.equal(r.seen.length, 2);
    assert.equal(r.seen[1]!.headers.authorization, r.seen[0]!.headers.authorization);
  } finally {
    await r.stop();
  }
});

// Claude Code retries a plain 429 ten times over ~2.5 minutes. Google's monthly spending cap is not
// a rate limit — no retry inside that window can succeed — so the answer says not to (#89).
test("a Google spending-cap 429 says not to retry; a bare 429 rate limit does not", async () => {
  const request = { model: "gemini-3-pro-preview", max_tokens: 16, stream: true, messages: [{ role: "user", content: "hi" }] };
  const capped = await rig({ reply: () => ({
    status: 429,
    headers: { "retry-after": "120" },
    body: JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Your project has exceeded its monthly spending cap." } }),
  }) });
  try {
    const res = await capped.send(request);
    assert.equal(res.status, 429);
    assert.match(res.headers, /x-should-retry: false/i);
    assert.match(res.headers, /retry-after: 120/i);
    assert.match(res.body, /monthly spending cap/, "the status and body are unchanged");
  } finally {
    await capped.stop();
  }

  const rate = await rig({ reply: () => ({
    status: 429,
    headers: { "retry-after": "2" },
    body: JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Resource has been exhausted (e.g. check quota)." } }),
  }) });
  try {
    const res = await rate.send(request);
    assert.equal(res.status, 429);
    assert.doesNotMatch(res.headers, /x-should-retry/i);
  } finally {
    await rate.stop();
  }
});

test("a declared google model is routed to the provider over TLS and logged GOOGLE", async () => {
  const r = await rig();
  try {
    const { status, body } = await r.send({ model: "gemini-3-pro-preview", max_tokens: 16, stream: true, messages: [{ role: "user", content: "hi" }] });
    assert.equal(status, 200);
    assert.match(body, /"stop_reason":"end_turn"/);
    const sent = r.seen.at(-1)!;
    assert.equal(sent.path, "/v1beta/models/gemini-3-pro-preview:streamGenerateContent?alt=sse");
    assert.equal(sent.headers["x-goog-api-key"], "test-key");
    assert.equal(sent.body.model, undefined, "the model is in the path, not the body");
    const rec = r.records().find((x) => x.kind === "messages")!;
    assert.equal(rec.provider, "google");
    assert.equal(rec.target, "gemini-3-pro-preview");
    assert.equal(rec.ok, true);
  } finally {
    await r.stop();
  }
});

for (const provider of ["google", "opencode"] as const) {
  test(`Gemini 4 Argon @high reaches the ${provider} upstream as a thinkingLevel`, async () => {
    const r = await rig({ argon: provider });
    try {
      const model = provider === "google" ? "gemini-4-argon" : "gemini-4-argon-contributor";
      const response = await r.send({ model: `${model}@high`, max_tokens: 16, stream: true, messages: [{ role: "user", content: "hi" }] });
      assert.equal(response.status, 200);
      assert.equal(r.seen.length, 1);
      const sent = r.seen[0]!;
      const prefix = provider === "google" ? "" : "/inference/go/google";
      assert.equal(sent.path, `${prefix}/v1beta/models/${model}:streamGenerateContent?alt=sse`);
      assert.deepEqual(sent.body.generationConfig, { maxOutputTokens: 16, thinkingConfig: { thinkingLevel: "high" } });
      assert.equal(sent.body.reasoning_effort, undefined, "this model uses Google's wire even on OpenCode");
      assert.equal(sent.headers["x-goog-api-key"], "test-key");
      assert.equal(sent.headers.authorization, undefined);
      if (provider === "opencode") assert.ok(sent.headers["x-opencode-session"]);
    } finally { await r.stop(); }
  });
}

test("a spent key on the google wire retries the next key before anything is written (#112)", async () => {
  // OpenCode Go answers a Gemini model on its own go/google path, keyed per workspace. Its keys share
  // one provider, so the google wire must use that provider's pool the way every other wire does:
  // pick by configured order, and on a spent key go to the next one inside the same turn.
  const r = await rig({
    argon: "opencode",
    credentials: [
      { id: "main", label: "메인", headers: { authorization: "Bearer key-main" } },
      { id: "sub", label: "서브 1", headers: { authorization: "Bearer key-sub" } },
    ],
    reply: (n) => n === 1
      ? {
          status: 429,
          body: JSON.stringify({ type: "error", error: { type: "GoUsageLimitError", message: "Go usage limit exceeded" }, metadata: { workspace: "org_main", limitName: "weekly" } }),
        }
      : {
          status: 200,
          headers: { "content-type": "text/event-stream" },
          body: [
            { candidates: [{ content: { parts: [{ text: "Hi" }] } }] },
            { candidates: [{ finishReason: "STOP" }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 1 } },
          ].map((record) => `data: ${JSON.stringify(record)}\n\n`).join(""),
        },
  });
  const turn = { model: "gemini-4-argon-contributor", max_tokens: 16, stream: true, messages: [{ role: "user", content: "hi" }] };
  try {
    const first = await r.send(turn);
    assert.equal(first.status, 200, "the second key answered the very first ask");
    assert.deepEqual(r.seen.map((row) => row.headers["x-goog-api-key"]), ["key-main", "key-sub"]);
    assert.deepEqual(r.seen.map((row) => row.headers.authorization), [undefined, undefined], "the key is sent once, on the wire's own header");
    const record = r.records().find((row) => row.kind === "messages" && row.ok)!;
    assert.equal(record.credential, "서브 1", "the record names the key that answered, not the one it started on");
    const logs = await r.logs();
    assert.match(logs, /KEY opencode-go credential=메인 .* reason=configured-order candidates=\[메인:ready, 서브 1:ready\]/);
    assert.match(logs, /RETRY opencode-go: 메인 answered 429, trying 서브 1/);
    assert.match(logs, /KEY opencode-go credential=서브 1 .* reason=retry candidates=\[메인:cooling, 서브 1:ready\]/, "the spent key is rested");
    for (const text of [logs, await readLogged(path.join(r.home, "requests.jsonl"))]) assert.doesNotMatch(text, /key-(?:main|sub)/);

    // The conversation's next turn stays on the key that answered.
    assert.equal((await r.send(turn)).status, 200);
    assert.deepEqual(r.seen.map((row) => row.headers["x-goog-api-key"]), ["key-main", "key-sub", "key-sub"]);
  } finally {
    await r.stop();
  }
});

const poolKeys = ["synthetic-pool-first", "synthetic-pool-second"];
const poolTurn = { model: "gemini-3-pro-preview", max_tokens: 16, stream: true, messages: [{ role: "user", content: "hi" }] };
const limited: Reply = { status: 429, body: JSON.stringify({ error: { message: "rate limit" } }) };
const pooledGoogle: NonNullable<RigOptions["provider"]> = url => ({
  type: "google", auth: "api-key", apiKey: "synthetic-provider-key", url,
  headers: { Authorization: "Bearer synthetic-base-auth", "X-Goog-Api-Key": "synthetic-base-google", "X-Vendor": "keep" },
  credentials: poolKeys.map((key, i) => ({ id: `key-${i}`, headers: { "X-Api-Key": key } })),
  models: [{ id: poolTurn.model }],
});

for (const stream of [true, false]) {
  test(`Google ${stream ? "SSE" : "buffered"} errors redact every attempted key and provider secret (#112)`, async () => {
    const secrets = [...poolKeys, "synthetic-provider-key", "synthetic-base-auth", "synthetic-base-google"];
    const error = { error: { status: "RESOURCE_EXHAUSTED", message: `rejected ${secrets.join(" and ")}` } };
    const r = await rig({ provider: pooledGoogle, reply: n => n === 1 ? limited : {
      status: 200, headers: { "content-type": stream ? "text/event-stream" : "application/json" },
      body: stream ? `data: ${JSON.stringify(error)}\n\n` : JSON.stringify(error),
    } });
    try {
      const result = await r.send({ ...poolTurn, stream });
      assert.equal(result.status, stream ? 200 : 429);
      assert.match(result.body, /rate_limit_error/);
      assert.equal(r.seen.length, 2, "a committed error must not rotate again");
      for (const text of [result.body, await r.logs(), await readLogged(path.join(r.home, "requests.jsonl"))]) {
        for (const secret of secrets) assert.ok(!text.includes(secret), `leaked ${secret}`);
      }
      assert.equal(r.records()[0]!.ok, false);
    } finally { await r.stop(); }
  });
}

test("single-key Google stream errors are redacted without changing outbound authentication (#112)", async () => {
  const r = await rig({ provider: url => ({
    type: "google", auth: "api-key", url, apiKey: "synthetic-single-key",
    headers: { Authorization: "Bearer synthetic-extra-auth", "X-Vendor": "keep" }, models: [{ id: poolTurn.model }],
  }), reply: () => ({ status: 200, headers: { "content-type": "text/event-stream" },
    body: `data: ${JSON.stringify({ error: { message: "rejected synthetic-single-key synthetic-extra-auth", status: "UNAVAILABLE" } })}\n\n`,
  }) });
  try {
    const result = await r.send(poolTurn);
    assert.equal(r.seen[0]!.headers["x-goog-api-key"], "synthetic-single-key");
    assert.equal(r.seen[0]!.headers.authorization, "Bearer synthetic-extra-auth", "same headers as before pooling");
    assert.equal(r.seen[0]!.headers["x-vendor"], "keep");
    for (const text of [result.body, await r.logs(), JSON.stringify(r.records())]) {
      assert.ok(!text.includes("synthetic-single-key"));
      assert.ok(!text.includes("synthetic-extra-auth"));
    }
  } finally { await r.stop(); }
});

test("Google header-parser exceptions and retry diagnostics redact all attempted credentials (#112)", async () => {
  const invalid = "synthetic-invalid\ncredential-value";
  const r = await rig({ provider: url => ({ ...pooledGoogle(url), credentials: [
    { id: "first", headers: { "x-api-key": poolKeys[0]! } },
    { id: "second", headers: { "x-api-key": invalid } },
  ] }), reply: () => limited });
  try {
    const result = await r.send(poolTurn);
    assert.equal(result.status, 502);
    assert.equal(r.seen.length, 1);
    assert.match(await r.logs(), /retrying/);
    for (const text of [result.body, await r.logs(), await readLogged(path.join(r.home, "requests.jsonl"))]) {
      for (const secret of [poolKeys[0]!, invalid, invalid.replace(/\s+/g, " "), JSON.stringify(invalid).slice(1, -1)]) assert.ok(!text.includes(secret));
    }
  } finally { await r.stop(); }
});

test("a pooled Google credential replaces base authentication without duplicate header values (#112)", async () => {
  const r = await rig({ provider: pooledGoogle, reply: n => n === 1 ? limited : undefined });
  try {
    assert.equal((await r.send(poolTurn)).status, 200);
    assert.deepEqual(r.seen.map(row => row.headers["x-goog-api-key"]), poolKeys);
    for (const row of r.seen) {
      assert.equal(row.headers.authorization, undefined);
      assert.equal(row.headers["x-api-key"], undefined);
      assert.equal(row.headers["x-vendor"], "keep");
    }
  } finally { await r.stop(); }
});

test("folded Google credentials replace case-varied vendor headers (#112)", async () => {
  const r = await rig({ argon: "opencode", credentials: [
    { id: "a", headers: { Authorization: `Bearer ${poolKeys[0]}`, "X-Workspace": "workspace-a" } },
    { id: "b", headers: { authorization: `Bearer ${poolKeys[1]}`, "x-workspace": "workspace-b" } },
  ], reply: n => n === 1 ? limited : undefined });
  try {
    assert.equal((await r.send({ ...poolTurn, model: "gemini-4-argon-contributor" })).status, 200);
    assert.deepEqual(r.seen.map(row => row.headers["x-workspace"]), ["workspace-a", "workspace-b"]);
    assert.deepEqual(r.seen.map(row => row.headers["x-goog-api-key"]), poolKeys);
  } finally { await r.stop(); }
});

test("pooled Google headers replace a case-varied generated session header (#112)", async () => {
  const r = await rig({ provider: url => ({ ...pooledGoogle(url), sessionHeader: "X-Session", credentials: [
    { id: "one", headers: { "x-api-key": poolKeys[0]!, "x-session": "credential-session" } },
  ] }) });
  try {
    assert.equal((await r.send(poolTurn)).status, 200);
    assert.equal(r.seen[0]!.headers["x-session"], "credential-session");
  } finally { await r.stop(); }
});

test("a final Google HTTP error redacts all attempted and provider credentials (#112)", async () => {
  const secrets = [...poolKeys, "synthetic-provider-key", "synthetic-base-auth", "synthetic-base-google"];
  const r = await rig({ provider: pooledGoogle, reply: () => ({ status: 429,
    body: JSON.stringify({ error: { message: `rejected ${secrets.join(" and ")}` } }),
  }) });
  try {
    const result = await r.send(poolTurn);
    assert.equal(result.status, 429);
    assert.equal(r.seen.length, 2);
    for (const text of [result.body, await r.logs(), await readLogged(path.join(r.home, "requests.jsonl"))]) {
      for (const secret of secrets) assert.ok(!text.includes(secret));
    }
  } finally { await r.stop(); }
});

for (const error of [
  { status: "API_KEY_INVALID" },
  { status: "INVALID_ARGUMENT", details: [{ reason: "API_KEY_INVALID" }] },
  { status: "PERMISSION_DENIED" },
  { status: "INVALID_ARGUMENT", message: "malformed request" },
  { status: "INVALID_ARGUMENT", message: "request text mentions API_KEY_INVALID and PERMISSION_DENIED" },
]) {
  const auth = error.status !== "INVALID_ARGUMENT" || "details" in error;
  test(`Google HTTP 400 ${JSON.stringify(error)} ${auth ? "rotates" : "does not rotate"} (#112)`, async () => {
    const r = await rig({ provider: pooledGoogle, reply: n => n === 1 ? { status: 400, body: JSON.stringify({ error }) } : undefined });
    try {
      // The client-facing status of a refusal is mapHttpError's call (it reads text loosely); what
      // this pins is whether the pool rotated.
      const status = (await r.send(poolTurn)).status;
      if (auth) assert.equal(status, 200);
      else assert.notEqual(status, 200);
      assert.equal(r.seen.length, auth ? 2 : 1);
      assert.equal(r.health().google![0]!.state, auth ? "quarantined" : "ready");
    } finally { await r.stop(); }
  });
}

for (const refusal of [
  { status: 429, headers: { "retry-after": "3600" }, body: JSON.stringify({ error: { message: "rate limit" } }) },
  { status: 400, body: JSON.stringify({ error: { type: "server_error", message: "Upstream request failed: This Go model requires Global regions" } }) },
]) {
  test(`the final Google ${refusal.status} preserves upstream cooldown evidence (#112)`, async () => {
    const r = await rig({ provider: pooledGoogle, reply: () => refusal });
    try {
      assert.equal((await r.send(poolTurn)).status, refusal.status);
      assert.equal(r.seen.length, 2);
      for (const key of r.health().google!) {
        assert.equal(key.state, "cooling");
        assert.ok(key.cooldownSeconds! >= (refusal.status === 429 ? 3590 : 50));
      }
    } finally { await r.stop(); }
  });
}

test("a google model is refused a web_search side request, not sent upstream", async () => {
  const r = await rig();
  try {
    const before = r.seen.length;
    const { status, body } = await r.send({
      model: "gemini-3-pro-preview",
      max_tokens: 16,
      stream: true,
      messages: [{ role: "user", content: "Perform a web search for the query: latest Node.js 24 release" }],
      tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 8 }],
      tool_choice: { type: "auto" },
    });
    // Answered with a visible "unavailable" result, not prose shaped like an answer, and nothing sent.
    assert.equal(status, 200);
    assert.equal(r.seen.length, before, "nothing was sent upstream");
    const rec = r.records().find((x) => x.kind === "messages")!;
    assert.match(rec.note ?? "", /web search refused/);
  } finally {
    await r.stop();
  }
});

test("a thread: continue to a google provider is refused 400, not forwarded", async () => {
  const r = await rig();
  try {
    const before = r.seen.length;
    const { status, body } = await r.send({
      model: "gemini-3-pro-preview",
      max_tokens: 16,
      stream: true,
      messages: [{ role: "user", content: "hi" }],
      thread: { type: "continue", id: "t1" },
    });
    assert.equal(status, 400);
    assert.match(body, /without server-side threads/);
    assert.equal(r.seen.length, before, "nothing was sent upstream");
  } finally {
    await r.stop();
  }
});

function installTestAgy(t: import("node:test").TestContext) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "ripple-fake-agy-"));
  t.after(() => fs.rmSync(bin, { force: true, recursive: true }));
  const fixture = new URL("./fixtures/agy-acp.mjs", import.meta.url);
  const env = (key: string, value: string) => {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  };
  // agy receives an allow-listed environment; the fake one also reads the test's own switches.
  const passed = ["RIPPLE_TEST_AGY_REQUIRE_LOGIN", "RIPPLE_TEST_AGY_STALL", "RIPPLE_TEST_AGY_WINDOWS", ...(process.platform === "win32" ? ["NODE_OPTIONS"] : [])];
  agyEnvironmentNames.push(...passed);
  t.after(() => { for (const name of passed) agyEnvironmentNames.splice(agyEnvironmentNames.lastIndexOf(name), 1); });
  if (process.platform === "win32") {
    // Exercise the native executable and the installer's path with a stale PATH.
    const dir = path.join(bin, "agy", "bin");
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(process.execPath, path.join(dir, "agy.exe"));
    env("LOCALAPPDATA", bin);
    env("PATH", path.dirname(process.execPath));
    env("NODE_OPTIONS", `--import=${fixture.href}`);
  } else {
    const exe = path.join(bin, "agy");
    fs.copyFileSync(fileURLToPath(fixture), exe);
    fs.chmodSync(exe, 0o700);
    env("PATH", bin + path.delimiter + process.env.PATH);
  }
}

test("Antigravity ACP probe gives each model the context window agy reports, and the known table where agy reports none", { timeout: 20_000 }, async t => {
  installTestAgy(t);
  const { probeAcp } = await import("../src/providers/google/acp-session.ts");
  const old = process.env.RIPPLE_TEST_AGY_WINDOWS;
  t.after(() => { if (old === undefined) delete process.env.RIPPLE_TEST_AGY_WINDOWS; else process.env.RIPPLE_TEST_AGY_WINDOWS = old; });
  const windows = async (mode: string) => {
    process.env.RIPPLE_TEST_AGY_WINDOWS = mode;
    const probe = await probeAcp();
    assert.equal(probe.ok, true, probe.error);
    return Object.fromEntries(probe.models.map(m => [m.id, m.contextWindow]));
  };
  // A size agy reports applies from that model on; an unchanged size is not reported again.
  assert.deepEqual(await windows("report"), {
    "gemini-4-neon": 1_048_576, "gemini-4-hydrogen": 1_048_576, "claude-opus-5-5": 1_000_000, "claude-sonnet-5-5": 1_000_000, mystery: 777_000,
  });
  // An agy that reports nothing: only ids the known-model table has get a window, none is invented.
  assert.deepEqual(await windows("silent"), {
    "gemini-4-neon": undefined, "gemini-4-hydrogen": 1_048_576, "claude-opus-5-5": undefined, "claude-sonnet-5-5": undefined, mystery: undefined,
  });
});

test("Antigravity ACP discovers models, hands a client tool back, and streams the next turn through the proxy", { timeout: 20_000 }, async t => {
  installTestAgy(t);
  const { probeAcp } = await import("../src/providers/google/acp-session.ts");
  const loginFlag = process.env.RIPPLE_TEST_AGY_REQUIRE_LOGIN;
  t.after(() => {
    if (loginFlag === undefined) delete process.env.RIPPLE_TEST_AGY_REQUIRE_LOGIN;
    else process.env.RIPPLE_TEST_AGY_REQUIRE_LOGIN = loginFlag;
  });
  process.env.RIPPLE_TEST_AGY_REQUIRE_LOGIN = "1";
  const signedOut = await probeAcp();
  assert.equal(signedOut.ok, false);
  assert.equal(signedOut.errorCode, "agy_login");
  delete process.env.RIPPLE_TEST_AGY_REQUIRE_LOGIN;
  assert.equal((await probeAcp(false)).ok, false);
  const probe = await probeAcp();
  assert.equal(probe.ok, true, probe.error);
  assert.deepEqual(probe.models, [{ id: "gemini-acp", name: "Test Gemini" }, { id: "gemini-acp-2", name: "Test Gemini 2" }]);
  const r = await rig({ provider: () => ({ type: "google", auth: "antigravity-acp", models: probe.models }) });
  t.after(() => r.stop());
  const model = "gemini-acp";
  const messages = [{ role: "user", content: "Look up abc" }];
  const first = await r.send({ model, messages, tools: [{ name: "Lookup", input_schema: { type: "object" } }] });
  assert.equal(first.status, 200, first.body);
  const response = JSON.parse(first.body);
  assert.equal(response.stop_reason, "tool_use");
  const [call] = response.content;
  assert.equal(call.name, "Lookup");
  assert.deepEqual(call.input, { key: "abc" });
  // An edited result id forks off the visible transcript and cannot consume
  // the MCP socket waiting for the authentic id.
  const fork = await r.send({ model, messages: [...messages, { role: "assistant", content: [call] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "another-id", content: "from-client" }] }] });
  assert.equal(JSON.parse(fork.body).content[0].text, "done");
  const next = await r.send({ model, stream: true, tools: [{ name: "AnotherTool", input_schema: { type: "object" } }], messages: [...messages, { role: "assistant", content: [call] }, { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "from-client" }] }] });
  assert.match(next.body, /"text":"done in original prompt"/);
  assert.match(next.body, /"input_tokens":12/);
  assert.match(next.body, /event: message_stop/);
  assert.equal(r.seen.length, 0);
});

test("ACP rebuilds the visible tool exchange if the router loses the pending MCP connection", { timeout: 20_000 }, async t => {
  installTestAgy(t);
  const model = "gemini-acp";
  const r = await rig({ provider: () => ({ type: "google", auth: "antigravity-acp", models: [{ id: model }] }) });
  t.after(() => r.stop());
  const messages = [{ role: "user", content: "Look up abc" }];
  const first = await r.send({ model, messages, tools: [{ name: "Lookup", input_schema: { type: "object" } }] });
  const answer = JSON.parse(first.body);
  assert.equal(answer.stop_reason, "tool_use");
  await r.restart();
  const result = { type: "tool_result", tool_use_id: answer.content[0].id, content: "from-client" };
  const replay = await r.send({ model, messages: [...messages, { role: "assistant", content: answer.content }, { role: "user", content: [result] }] });
  assert.equal(replay.status, 200, replay.body);
  assert.equal(JSON.parse(replay.body).content[0].text, "done");
});

test("ACP returns parallel MCP results to their own requests and delivers accompanying user text separately", { timeout: 20_000 }, async t => {
  installTestAgy(t);
  const model = "gemini-acp";
  const r = await rig({ provider: () => ({ type: "google", auth: "antigravity-acp", models: [{ id: model }] }) });
  t.after(() => r.stop());
  const messages: { role: string; content: unknown }[] = [{ role: "user", content: "parallel lookup" }];
  const send = async () => {
    const response = await r.send({ model, messages, tools: [{ name: "Lookup", input_schema: { type: "object" } }] });
    assert.equal(response.status, 200, response.body);
    return JSON.parse(response.body);
  };
  const keys = [];
  for (let i = 0; i < 2; i++) {
    const answer = await send();
    assert.equal(answer.stop_reason, "tool_use");
    const [call] = answer.content;
    keys.push(call.input.key);
    const result = { type: "tool_result", tool_use_id: call.id, content: call.input.key, is_error: call.input.key === "left" };
    messages.push({ role: "assistant", content: answer.content }, { role: "user", content: i === 0 ? [result] : [result, { type: "text", text: "history extra" }] });
  }
  assert.deepEqual(keys.sort(), ["left", "right"]);
  const answer = await send();
  assert.equal(answer.stop_reason, "end_turn");
  assert.match(answer.content[0].text, /both tools completed.*"prompts":1/);
});

test("ACP sends only new messages on continuation, forks edited history, and recovers a disconnected session", { timeout: 30_000 }, async t => {
  installTestAgy(t);
  const model = "gemini-acp";
  const r = await rig({ provider: () => ({ type: "google", auth: "antigravity-acp", models: [{ id: model }] }) });
  t.after(() => r.stop());
  type Message = { role: string; content: string };
  const user = (content: string): Message => ({ role: "user", content: "history " + content });
  const send = async (messages: Message[], owner = "thread-1", toolNames: string[] = []) => {
    const tools = toolNames.map(name => ({ name, input_schema: { type: "object" } }));
    const { body, status } = await r.send({ model, metadata: { user_id: owner }, messages, tools });
    assert.equal(status, 200, body);
    const content = JSON.parse(body).content[0].text;
    return { ...JSON.parse(content), messages: [...messages, { role: "assistant", content }] };
  };
  const first = await send([user("one")]);
  const next = await send([...first.messages, user("two")]);
  assert.equal(next.sessionId, first.sessionId);
  assert.equal(next.prompts, 1, "only the suffix reaches the live agent");
  const sibling = await send([...first.messages, user("branch")]);
  assert.notEqual(sibling.sessionId, next.sessionId);
  assert.equal(sibling.prompts, 2, "the fork receives its own full history");
  const other = await send([...next.messages, user("two")], "thread-2");
  assert.notEqual(other.sessionId, next.sessionId);
  const edited = await send([...next.messages.slice(0, -1), { role: "assistant", content: "edited" }, user("edit")]);
  assert.notEqual(edited.sessionId, next.sessionId);

  const offline = await send([...next.messages, user("disconnect")]);
  assert.equal(offline.sessionId, next.sessionId);
  const restored = await send([...offline.messages, user("resume")]);
  assert.equal(restored.opened, "resumed");
  assert.equal(restored.sessionId, next.sessionId);
  assert.equal(restored.prompts, 1);
  await r.restart();
  const restarted = await send([...restored.messages, user("router-restart")]);
  assert.equal(restarted.opened, "loaded");
  assert.equal(restarted.sessionId, next.sessionId);
  assert.equal(restarted.prompts, 1);
  const changedTools = await send([...restarted.messages, user("new tools")], "thread-1", ["AnotherTool"]);
  assert.equal(changedTools.sessionId, restarted.sessionId);
  assert.equal(changedTools.opened, "loaded");
  assert.equal(changedTools.prompts, 1);
  const missing = await send([...changedTools.messages, user("lose")]);
  const rebuilt = await send([...missing.messages, user("rebuild")]);
  assert.notEqual(rebuilt.sessionId, missing.sessionId);
  assert.equal(rebuilt.prompts, missing.messages.filter((m: Message) => m.role === "user").length + 1);
});

test("ACP enforces text limits, preserves terminal reasons, and sends exhausted workers to their fallback", { timeout: 30_000 }, async t => {
  installTestAgy(t);
  const r = await rig({ acpFallback: true, provider: () => ({ type: "google", auth: "antigravity-acp", models: [{ id: "gemini-acp" }] }) });
  t.after(() => r.stop());
  const send = (content: string, options: Record<string, unknown> = {}) => r.send({
    model: "gemini-acp", messages: [{ role: "user", content }], ...options,
  });
  for (const stream of [true, false]) {
    const { body } = await send("stop", { stream, stop_sequences: ["</block>"] });
    assert.doesNotMatch(body, /EXTRA|answer<\/bl/);
    assert.match(body, /"text":"answer"/);
    assert.match(body, /"stop_reason":"stop_sequence","stop_sequence":"<\/block>"/);
    const limited = await send("budget", { stream, max_tokens: 1 });
    assert.match(limited.body, /"text":"answ"/);
    assert.match(limited.body, /"stop_reason":"max_tokens"/);
  }
  const partial = JSON.parse((await send("partial-stop", { stop_sequences: ["</block>"] })).body);
  assert.equal(partial.content[0].text, "text</bl");
  assert.equal(partial.stop_reason, "end_turn");
  for (const [scenario, reason] of [["complete", "end_turn"], ["max_tokens", "max_tokens"]]) {
    const result = await send(scenario!, { stream: true });
    assert.match(result.body, /event: message_stop/);
    assert.ok(result.body.includes(`"stop_reason":"${reason}"`));
    assert.match(result.body, /"cache_creation_input_tokens":6/);
  }
  for (const [scenario, type] of [["refusal", "invalid_request_error"], ["drop", "overloaded_error"]]) {
    const result = await send(scenario!, { stream: true });
    assert.match(result.body, /"text":"partial"/);
    assert.ok(result.body.includes(`"type":"${type}"`));
    assert.doesNotMatch(result.body, /event: message_stop/);
  }
  assert.equal((await send("refusal")).status, 400);
  assert.equal((await send("login")).status, 401);
  assert.equal(r.health().google?.[0]?.state, "cooling");
  const rate = await send("rate", { stream: true });
  assert.equal(rate.status, 429);
  assert.match(rate.headers, /retry-after: 180/i);
  assert.doesNotMatch(rate.headers, /x-should-retry/i);
  const quota = await send("quota");
  assert.equal(quota.status, 429);
  assert.equal(JSON.parse(quota.body).error.type, "rate_limit_error");
  assert.match(quota.headers, /x-should-retry: false/i);
  assert.ok((r.health().google?.[0]?.cooldownSeconds ?? 0) >= 179);
  const backup = await send("quota", { model: "claude-opus-4-8", stream: true });
  assert.equal(backup.status, 200, backup.body + "\n" + await r.logs());
  assert.match(backup.body, /"model":"gemini-backup"/);
  assert.match(backup.body, /"text":"Hi"/);
});

test("ACP tool handoff accepts only the current bridge's declared tools and restores long names", async t => {
  const { openToolBridge } = await import("../src/providers/google/acp-tools.ts");
  const name = "lookup_" + "a".repeat(56);
  const pending = Promise.withResolvers<import("../src/providers/google/acp-tools.ts").ClientToolCall>();
  const bridge = await openToolBridge([{ name, description: "Lookup", parametersJsonSchema: { type: "object" } }], pending.resolve);
  t.after(() => bridge.close());
  const rpc = (method: string, params: unknown = {}) => fetch(bridge.mcp.url, {
    method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  assert.equal((await fetch(bridge.mcp.url + "wrong")).status, 403);
  const list = await (await rpc("tools/list")).json() as { result: { tools: { name: string }[] } };
  const wire = list.result.tools[0]!.name;
  assert.ok(("mcp_client_" + wire).length <= 64);
  assert.ok(bridge.allows("Run mcp_client_" + wire));
  assert.equal(bridge.allows("Run mcp_client_absent"), false);
  const invalid = await (await rpc("tools/call", { name: "absent" })).json() as { error: { code: number } };
  assert.equal(invalid.error.code, -32602);
  const waiting = rpc("tools/call", { name: wire, arguments: { key: "123" } });
  const call = await pending.promise;
  assert.equal(call.name, name);
  assert.deepEqual(call.args, { key: "123" });
  assert.ok(call.reply({ type: "tool_result", tool_use_id: "t", is_error: true, content: "lookup failed" }));
  assert.deepEqual(((await (await waiting).json()) as { result: unknown }).result, { isError: true, content: [{ type: "text", text: "lookup failed" }] });
});

test("an ACP quota refusal hands the same turn to the configured fallback before anything is written", { timeout: 20_000 }, async t => {
  installTestAgy(t);
  const r = await rig({ acpFallback: true, provider: () => ({ type: "google", auth: "antigravity-acp", models: [{ id: "gemini-acp" }] }) });
  t.after(() => r.stop());
  // The fake upstream answers SSE only, so the backup is asked for a stream.
  const turn = await r.send({ model: "claude-opus-4-8", stream: true, messages: [{ role: "user", content: "quota" }] });
  assert.equal(turn.status, 200, turn.body + "\n" + await r.logs());
  assert.match(turn.body, /"model":"gemini-backup"/);
  assert.match(turn.body, /"text":"Hi"/);
  assert.match(await r.logs(), /FAILOVER .*google\/gemini-acp → backup\/gemini-backup/);
  assert.equal(r.health().google?.[0]?.state, "cooling");
});

test("a quota refusal after a silent ACP stream still goes to the fallback; a longer silence opens the stream", { timeout: 20_000 }, async t => {
  installTestAgy(t);
  const { acpStreamTiming } = await import("../src/providers/google/acp.ts");
  const timing = { ...acpStreamTiming };
  t.after(() => Object.assign(acpStreamTiming, timing));
  const r = await rig({ acpFallback: true, provider: () => ({ type: "google", auth: "antigravity-acp", models: [{ id: "gemini-acp" }] }) });
  t.after(() => r.stop());
  // Several keepalive intervals pass before agy answers 429.
  acpStreamTiming.pingMs = 50;
  const turn = await r.send({ model: "claude-opus-4-8", stream: true, messages: [{ role: "user", content: "slow quota" }] });
  assert.equal(turn.status, 200, turn.body);
  assert.match(turn.body, /"model":"gemini-backup"/, turn.body);
  assert.match(turn.body, /"text":"Hi"/);
  // Past the hold the client hears message_start and pings, and a later refusal arrives in-stream.
  acpStreamTiming.holdMs = 100;
  const held = await r.send({ model: "gemini-acp", stream: true, messages: [{ role: "user", content: "slow quota" }] });
  assert.equal(held.status, 200);
  assert.match(held.body, /event: message_start[\s\S]*event: ping[\s\S]*"type":"rate_limit_error"/, held.body);
  assert.match(await r.logs(), /WARN ACP google gemini-acp: no output from agy in 0 s; opening the stream/);
});

test("agy's give-up notice after its own retries is a final 429 the fallback takes, never the reply", { timeout: 20_000 }, async t => {
  installTestAgy(t);
  const r = await rig({ acpFallback: true, provider: () => ({ type: "google", auth: "antigravity-acp", models: [{ id: "gemini-acp" }] }) });
  t.after(() => r.stop());
  const turn = await r.send({ model: "claude-opus-4-8", stream: true, messages: [{ role: "user", content: "gave up" }] });
  assert.equal(turn.status, 200, turn.body);
  assert.match(turn.body, /"model":"gemini-backup"/);
  assert.match(await r.logs(), /FAILOVER .*google\/gemini-acp → backup\/gemini-backup/);
  for (const stream of [true, false]) {
    const refused = await r.send({ model: "gemini-acp", stream, metadata: { user_id: "thread-1" }, messages: [{ role: "user", content: "gave up" }] });
    assert.equal(refused.status, 429, refused.body);
    assert.equal(JSON.parse(refused.body).error.type, "rate_limit_error");
    assert.match(JSON.parse(refused.body).error.message, /gave up after retrying: RESOURCE_EXHAUSTED \(code 429\)/);
    // agy has already retried for minutes; Claude Code must not run the same wait again.
    assert.match(refused.headers, /x-should-retry: false/i);
  }
  assert.match(await r.logs(), /ACP google gemini-acp: start effort=- new session/);
  // The same words followed by more output are the model's own text.
  const text = JSON.parse((await r.send({ model: "gemini-acp", messages: [{ role: "user", content: "notice then text" }] })).body);
  assert.match(text.content[0].text, /RESOURCE_EXHAUSTED \(code 429\)[\s\S]* and more$/);
  // A single chunk that starts like the notice and goes on over further lines is a normal reply.
  const summary = await r.send({ model: "gemini-acp", messages: [{ role: "user", content: "notice with summary" }] });
  assert.equal(summary.status, 200, summary.body);
  assert.match(JSON.parse(summary.body).content[0].text, /RESOURCE_EXHAUSTED \(code 429\): x\nHere is the summary\.\.\.$/);
});

test("agy's give-up notice rests neither the credential nor the provider: a sibling ACP model on the ladder is tried", { timeout: 20_000 }, async t => {
  installTestAgy(t);
  const r = await rig({ provider: () => ({ type: "google", auth: "antigravity-acp", models: [{ id: "gemini-acp" }, { id: "gemini-acp-2" }] }) });
  t.after(() => r.stop());
  r.config.routes["claude-opus-4-8"] = { provider: "google", model: "gemini-acp", fallbacks: [{ provider: "google", model: "gemini-acp-2" }] };
  const turn = await r.send({ model: "claude-opus-4-8", messages: [{ role: "user", content: "ladder" }] });
  assert.equal(turn.status, 200, turn.body + "\n" + await r.logs());
  assert.equal(JSON.parse(turn.body).content[0].text, "second rung answered");
  assert.match(await r.logs(), /FAILOVER .*google\/gemini-acp → google\/gemini-acp-2/);
  assert.notEqual(r.health().google?.[0]?.state, "cooling");
});

test("ACP submits a correction sent with a tool result even when the resumed prompt ends at max_tokens", { timeout: 20_000 }, async t => {
  installTestAgy(t);
  const model = "gemini-acp";
  const r = await rig({ provider: () => ({ type: "google", auth: "antigravity-acp", models: [{ id: model }] }) });
  t.after(() => r.stop());
  const messages = [{ role: "user", content: "Look up abc" }];
  const tools = [{ name: "Lookup", input_schema: { type: "object" } }];
  const first = JSON.parse((await r.send({ model, messages, tools })).body);
  assert.equal(first.stop_reason, "tool_use");
  const result = { type: "tool_result", tool_use_id: first.content[0].id, content: "limit" };
  const next = await r.send({ model, tools, messages: [...messages, { role: "assistant", content: first.content }, { role: "user", content: [result, { type: "text", text: "history correction" }] }] });
  assert.equal(next.status, 200, next.body);
  const answer = JSON.parse(next.body);
  const text = answer.content.map((b: { text?: string }) => b.text ?? "").join("");
  assert.match(text, /cut short/);
  assert.match(text, /"prompts":1/, "the correction reached the agent as its own prompt");
  assert.equal(answer.stop_reason, "end_turn");
});

test("a correction sent with a tool result reaches the agent when the router's own max_tokens cutoff stops first", { timeout: 20_000 }, async t => {
  installTestAgy(t);
  const model = "gemini-acp";
  const r = await rig({ provider: () => ({ type: "google", auth: "antigravity-acp", models: [{ id: model }] }) });
  t.after(() => r.stop());
  const metadata = { user_id: "thread-1" };
  const tools = [{ name: "Lookup", input_schema: { type: "object" } }];
  const messages: { role: string; content: unknown }[] = [{ role: "user", content: "Look up abc" }];
  const first = JSON.parse((await r.send({ model, metadata, messages, tools })).body);
  assert.equal(first.stop_reason, "tool_use");
  const result = { type: "tool_result", tool_use_id: first.content[0].id, content: "long" };
  messages.push({ role: "assistant", content: first.content }, { role: "user", content: [result, { type: "text", text: "history correction" }] });
  const cut = await r.send({ model, metadata, tools, max_tokens: 2, messages });
  assert.equal(cut.status, 200, cut.body);
  const answer = JSON.parse(cut.body);
  assert.equal(answer.stop_reason, "max_tokens");
  assert.equal(answer.content[0].text, "a long a");
  // The client continues after its limit; the agent must have the correction by then.
  messages.push({ role: "assistant", content: answer.content }, { role: "user", content: "history continue" });
  const next = await r.send({ model, metadata, tools, messages });
  assert.equal(next.status, 200, next.body);
  const seen = JSON.parse(JSON.parse(next.body).content[0].text);
  assert.equal(seen.corrected, true, "the correction reached the agent");
});

test("agy is started with an allow-listed environment, not the router's credentials", { timeout: 20_000 }, async t => {
  installTestAgy(t);
  const set = (key: string, value: string) => {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  };
  set("ANTHROPIC_API_KEY", "test-anthropic-key");
  set("RIPPLE_TEST_UNRELATED_TOKEN", "test-token");
  set("ANTIGRAVITY_TEST_SETTING", "1");
  const model = "gemini-acp";
  const r = await rig({ provider: () => ({ type: "google", auth: "antigravity-acp", models: [{ id: model }] }) });
  t.after(() => r.stop());
  const { body, status } = await r.send({ model, messages: [{ role: "user", content: "env" }] });
  assert.equal(status, 200, body);
  const names: string[] = JSON.parse(JSON.parse(body).content[0].text);
  const upper = names.map(name => name.toUpperCase());
  assert.ok(upper.includes("PATH"));
  assert.ok(upper.includes(process.platform === "win32" ? "USERPROFILE" : "HOME"));
  assert.ok(names.includes("ANTIGRAVITY_TEST_SETTING"));
  assert.ok(!names.includes("ANTHROPIC_API_KEY"));
  assert.ok(!names.includes("RIPPLE_TEST_UNRELATED_TOKEN"));
});

test("the polled ACP status answers at once while agy stalls on startup, and refreshes in the background", { timeout: 20_000 }, async t => {
  installTestAgy(t);
  const { peekAcp, probeAcp } = await import("../src/providers/google/acp-session.ts");
  const stall = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ripple-agy-stall-")), "stall");
  t.after(() => fs.rmSync(path.dirname(stall), { recursive: true, force: true }));
  fs.writeFileSync(stall, "");
  const old = process.env.RIPPLE_TEST_AGY_STALL;
  process.env.RIPPLE_TEST_AGY_STALL = stall;
  t.after(() => { if (old === undefined) delete process.env.RIPPLE_TEST_AGY_STALL; else process.env.RIPPLE_TEST_AGY_STALL = old; });
  const started = Date.now();
  const before = peekAcp(true);
  assert.ok(Date.now() - started < 1_000, "the status poll did not wait for the stalled probe");
  assert.equal(typeof before.ok, "boolean");
  await new Promise(r => setTimeout(r, 300));
  const pending = probeAcp(true); // joins the background probe still held by the stalled CLI
  assert.equal(peekAcp().ok, before.ok, "still the last known state while the probe is held");
  fs.rmSync(stall);
  const after = await pending;
  assert.equal(after.ok, true, after.error);
  assert.equal(peekAcp().ok, true);
});

test("an ACP success past its TTL reads as checking, not usable, while it is checked again", { timeout: 20_000 }, async t => {
  installTestAgy(t);
  const { peekAcp, probeAcp } = await import("../src/providers/google/acp-session.ts");
  assert.equal((await probeAcp(true)).ok, true);
  assert.equal(peekAcp().ok, true);
  const stall = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ripple-agy-stall-")), "stall");
  t.after(() => fs.rmSync(path.dirname(stall), { recursive: true, force: true }));
  fs.writeFileSync(stall, "");
  const old = process.env.RIPPLE_TEST_AGY_STALL;
  process.env.RIPPLE_TEST_AGY_STALL = stall;
  t.after(() => { if (old === undefined) delete process.env.RIPPLE_TEST_AGY_STALL; else process.env.RIPPLE_TEST_AGY_STALL = old; });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 61_000 });
  const stale = peekAcp();
  assert.equal(stale.ok, false, "a minute-old success is not a current one");
  assert.equal(stale.checking, true);
  assert.equal(stale.auth, "checking");
  const pending = probeAcp(true);
  fs.rmSync(stall);
  assert.equal((await pending).ok, true);
  assert.deepEqual([peekAcp().ok, peekAcp().checking], [true, undefined]);
});

test("saving the provider while an ACP reply streams lets that reply finish", { timeout: 20_000 }, async t => {
  installTestAgy(t);
  const model = "gemini-acp";
  const r = await rig({ provider: url => ({ type: "google", auth: "antigravity-acp", url, models: [{ id: model }] }) });
  t.after(() => r.stop());
  const google = r.config.providers.google as Extract<Config["providers"][string], { type: "google" }>;
  const edits: (() => void)[] = [
    // An ACP setting changes: the rebuilt adapter carries the worker on.
    () => { google.models = [{ id: model }, { id: "gemini-acp-2" }]; },
    // The provider leaves ACP: the old worker is retired only after its reply.
    () => { google.auth = "api-key"; google.apiKey = "test-key"; google.models = [{ id: model }]; },
  ];
  for (const edit of edits) {
    const streaming = r.send({ model, stream: true, messages: [{ role: "user", content: "slow" }] });
    await new Promise(resolve => setTimeout(resolve, 250));
    edit();
    // Any request reaching the provider rebuilds its adapter from the saved settings.
    const other = await r.send({ model, stream: true, messages: [{ role: "user", content: "history other" }] });
    assert.equal(other.status, 200, other.body);
    const reply = await streaming;
    assert.match(reply.body, /"text":"second"/, reply.body);
    assert.match(reply.body, /event: message_stop/);
  }
});

test("ACP system instructions are written owner-only", { skip: process.platform === "win32" && "POSIX modes" }, async t => {
  const { createWorkspace, removeWorkspace } = await import("../src/providers/google/acp-session.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ripple-acp-mode-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = await createWorkspace("secret system instructions", root);
  t.after(() => removeWorkspace(cwd));
  const dir = path.join(cwd, ".agents", "agents", "clauderipple");
  assert.equal(fs.statSync(path.join(dir, "agent.md")).mode & 0o777, 0o600);
  for (const d of [cwd, path.join(cwd, ".agents"), path.join(cwd, ".agents", "agents"), dir]) assert.equal(fs.statSync(d).mode & 0o077, 0, d);
});

test("ACP checkpoints expire after their bounded lifetime", async t => {
  const { AcpCheckpoints, CHECKPOINT_MAX_AGE_MS } = await import("../src/providers/google/acp-checkpoints.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ripple-acp-ttl-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new AcpCheckpoints(root);
  const save = (name: string, at: number) => {
    const cwd = path.join(root, `workspace-${name}`);
    fs.mkdirSync(cwd);
    store.save(cwd, { key: name.repeat(64).slice(0, 64), sessionId: name, at });
    return cwd;
  };
  const fresh = save("a", Date.now());
  const old = save("b", Date.now() - CHECKPOINT_MAX_AGE_MS - 60_000);
  // A checkpoint from before `at` existed is dated by its file.
  const legacy = path.join(root, "workspace-c");
  fs.mkdirSync(legacy);
  const marker = path.join(legacy, `.ripple-${"c".repeat(64)}.json`);
  fs.writeFileSync(marker, JSON.stringify({ key: "c".repeat(64), sessionId: "c" }));
  const past = new Date(Date.now() - CHECKPOINT_MAX_AGE_MS - 60_000);
  fs.utimesSync(marker, past, past);
  const saved = store.read();
  assert.deepEqual([...saved.keys()], [fresh]);
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(legacy), false);
});

test("removing an ACP provider deletes its workspaces and checkpoints", { timeout: 20_000 }, async t => {
  installTestAgy(t);
  const model = "gemini-acp";
  const r = await rig({ provider: () => ({ type: "google", auth: "antigravity-acp", models: [{ id: model }] }) });
  t.after(() => r.stop());
  const { body, status } = await r.send({ model, metadata: { user_id: "thread-1" }, messages: [{ role: "user", content: "history one" }] });
  assert.equal(status, 200, body);
  const root = path.join(r.home, "acp-sessions");
  const [dir] = fs.readdirSync(root);
  assert.ok(dir, "the completed turn left a checkpointed workspace");
  // A provider removed while the router was down is pruned at the next start.
  fs.mkdirSync(path.join(root, "f".repeat(64)));
  await r.restart();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(fs.readdirSync(root), [dir]);
  delete r.config.providers.google;
  r.proxy().reconcileConfig(r.config);
  const left = () => fs.existsSync(path.join(root, dir!)) ? fs.readdirSync(path.join(root, dir!)) : [];
  for (let i = 0; i < 40 && left().length; i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(left(), []);
});

test("a start expires the checkpoints of a configured ACP provider nobody uses", { timeout: 20_000 }, async t => {
  const { AcpCheckpoints, CHECKPOINT_MAX_AGE_MS } = await import("../src/providers/google/acp-checkpoints.ts");
  const { acpSessionsDirectory } = await import("../src/providers/google/acp-conversations.ts");
  const r = await rig({ provider: () => ({ type: "google", auth: "antigravity-acp", models: [{ id: "gemini-acp" }] }) });
  t.after(() => r.stop());
  const root = acpSessionsDirectory(r.home, "google");
  fs.mkdirSync(root, { recursive: true });
  const store = new AcpCheckpoints(root);
  const save = (name: string, at?: number) => {
    const cwd = path.join(root, `workspace-${name}`);
    fs.mkdirSync(cwd);
    if (at !== undefined) store.save(cwd, { key: name.repeat(64).slice(0, 64), sessionId: name, at });
    return cwd;
  };
  const old = save("a", Date.now() - CHECKPOINT_MAX_AGE_MS - 60_000);
  const fresh = save("b", Date.now());
  const active = save("c"); // no checkpoint: a worker may be using it
  await r.restart();
  for (let i = 0; i < 40 && fs.existsSync(old); i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(fs.existsSync(old), false, "the expired checkpoint and its agent file are gone");
  assert.equal(fs.existsSync(fresh), true);
  assert.equal(fs.existsSync(active), true);
});

test("switching ACP off and back on while a reply streams keeps the new adapter's sessions", { timeout: 20_000 }, async t => {
  installTestAgy(t);
  const model = "gemini-acp";
  const r = await rig({ provider: url => ({ type: "google", auth: "antigravity-acp", url, models: [{ id: model }] }) });
  t.after(() => r.stop());
  const google = r.config.providers.google as Extract<Config["providers"][string], { type: "google" }>;
  const streaming = r.send({ model, stream: true, messages: [{ role: "user", content: "slow" }] });
  await new Promise(resolve => setTimeout(resolve, 250));
  google.auth = "api-key";
  google.apiKey = "test-key";
  r.proxy().reconcileConfig(r.config);
  google.auth = "antigravity-acp";
  delete google.apiKey;
  // A new conversation on the re-enabled provider, checkpointed before the old reply ends.
  const one = { role: "user", content: "history one" };
  const first = await r.send({ model, metadata: { user_id: "thread-1" }, messages: [one] });
  assert.equal(first.status, 200, first.body);
  const reply = await streaming;
  assert.match(reply.body, /event: message_stop/);
  await new Promise(resolve => setTimeout(resolve, 300));
  const content = JSON.parse(first.body).content[0].text;
  const next = await r.send({ model, metadata: { user_id: "thread-1" }, messages: [one, { role: "assistant", content }, { role: "user", content: "history two" }] });
  assert.equal(next.status, 200, next.body);
  const continued = JSON.parse(JSON.parse(next.body).content[0].text);
  assert.equal(continued.sessionId, JSON.parse(content).sessionId, "the new conversation kept its session");
  assert.equal(continued.prompts, 1);
});

test("a drain whose ACP cleanup fails still completes, logging the failure", { timeout: 20_000 }, async t => {
  installTestAgy(t);
  const model = "gemini-acp";
  const r = await rig({ provider: () => ({ type: "google", auth: "antigravity-acp", models: [{ id: model }] }) });
  t.after(() => r.stop());
  assert.equal((await r.send({ model, messages: [{ role: "user", content: "history one" }] })).status, 200);
  // A workspace Windows keeps locked makes the adapter's cleanup reject.
  const adapters = (r.proxy() as unknown as { googleAdapters: Map<string, { adapter: { close(): Promise<void> } }> }).googleAdapters;
  adapters.get("google")!.adapter.close = () => Promise.reject(new Error("EBUSY: resource busy or locked"));
  await r.proxy().drain(0, undefined, 1_000);
  assert.match(await r.logs(), /Google adapter cleanup failed: google: EBUSY/);
});
