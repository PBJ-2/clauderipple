import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import zlib from "node:zlib";
import { flushAppendWriters } from "../src/append-writer.ts";
import { CertStore } from "../src/certs.ts";
import { DEFAULTS, validate, type Config } from "../src/config.ts";
import { UpstreamHealth } from "../src/health.ts";
import { Logger } from "../src/log.ts";
import { CLAUDE_CODE_IDENTITY } from "../src/providers/anthropic.ts";
import { saveClaudeOAuthAccount } from "../src/providers/anthropic-accounts.ts";
import { Proxy } from "../src/proxy.ts";
import { RequestLog } from "../src/requestlog.ts";
import { createCa, createLeaf } from "../src/x509.ts";

const ASK = [{ type: "dangerous_tool_use", classifier_context: { permission_mode: "auto" } }];

type Calls = { stage: number; model: string }[];
type CompatProvider = Extract<Config["providers"][string], { type: "anthropic-compatible" }>;
/** What the stand-in for Anthropic's API answers one Claude pool account's review request with. */
type PoolAnswer = { status: number; headers?: Record<string, string> };

/** A routed backend that answers a turn with one tool call and answers review calls from `verdicts`. */
async function rig(options: {
  judgeStatus?: number; judgeDelayMs?: number; safeguards?: boolean; classifier?: Config["autoModeClassifier"] | null;
  stage1Flags?: boolean; secondFlags?: boolean; routes?: Config["routes"]; providers?: Config["providers"];
  local?: Partial<CompatProvider>; judge?: (stage: number, headers: http.IncomingHttpHeaders) => { status?: number; text?: string } | undefined;
  /** Stored Claude pool accounts (one access token each) and how the origin answers each token's request. */
  pool?: { tokens: string[]; answer: (token: string) => PoolAnswer };
  /** The routed provider gzips its turn whenever the request it is sent still offers gzip, as a real one does. */
  gzipTurns?: boolean;
  /** The routed provider declares a content-length on its streamed turn, as some edges do. */
  sseContentLength?: boolean;
}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-safeguards-"));
  const ca = createCa({ cn: "safeguards test" });
  const leaf = createLeaf({ host: "localhost", caCertPem: ca.certPem, caKeyPem: ca.keyPem });
  fs.writeFileSync(path.join(home, "ca.pem"), ca.certPem);
  fs.writeFileSync(path.join(home, "ca.key"), ca.keyPem);
  const reviews: Calls = [];
  let cancelled = 0;
  let judgeStarted: () => void = () => {};
  const judgeStart = new Promise<void>((resolve) => { judgeStarted = resolve; });
  const turns: Record<string, unknown>[] = [];
  /** The accept-encoding each routed turn arrived with. */
  const turnEncodings: string[] = [];
  const nativeTurns: string[] = [];
  const sse = (event: string, data: object) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;
  const answerJudge = (res: http.ServerResponse, stage: number, text?: string) => {
    const flagged = stage === 1 ? !!options.stage1Flags : !!options.secondFlags;
    const verdictText = text ?? JSON.stringify({ verdicts: { toolu_route: { flagged, explanation: "judged" } } });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "j", type: "message", role: "assistant", content: [{ type: "text", text: verdictText }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
  };
  const backend = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      if (String(body.model).startsWith("judge")) {
        const system = JSON.stringify(body.system);
        const stage = system.includes("Second pass") ? 2 : 1;
        reviews.push({ stage, model: String(body.model) });
        judgeStarted();
        res.on("close", () => { if (!res.writableFinished) cancelled++; });
        const custom = options.judge?.(stage, req.headers);
        const answer = () => {
          if (custom?.status && custom.status !== 200) { res.writeHead(custom.status, { "content-type": "application/json" }).end(custom.text ?? '{"type":"error"}'); return; }
          answerJudge(res, stage, custom?.text);
        };
        if (options.judgeDelayMs) { setTimeout(answer, options.judgeDelayMs); return; }
        if (custom) { answer(); return; }
        if (options.judgeStatus) { res.writeHead(options.judgeStatus, { "content-type": "application/json" }).end('{"type":"error"}'); return; }
        answerJudge(res, stage);
        return;
      }
      turns.push(body);
      turnEncodings.push(String(req.headers["accept-encoding"] ?? ""));
      const tool = { type: "tool_use", id: "toolu_route", name: "Bash", input: { command: "ls" } };
      const gzip = options.gzipTurns === true && /gzip/i.test(String(req.headers["accept-encoding"] ?? ""));
      if (gzip && body.stream === true) {
        const text = [
          sse("message_start", { message: { id: "m", type: "message", role: "assistant", content: [], usage: { input_tokens: 1, output_tokens: 1 } } }),
          sse("content_block_start", { index: 0, content_block: { ...tool, input: {} } }),
          sse("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(tool.input) } }),
          sse("content_block_stop", { index: 0 }),
          sse("message_delta", { delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 3 } }),
          sse("message_stop", {}),
        ].join("");
        res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip" }).end(zlib.gzipSync(text));
        return;
      }
      if (body.stream === true) {
        const frames = [
          sse("message_start", { message: { id: "m", type: "message", role: "assistant", content: [], usage: { input_tokens: 1, output_tokens: 1 } } }),
          sse("content_block_start", { index: 0, content_block: { ...tool, input: {} } }),
          sse("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(tool.input) } }),
          sse("content_block_stop", { index: 0 }),
          sse("message_delta", { delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 3 } }),
          sse("message_stop", {}),
        ];
        if (options.sseContentLength) {
          const text = frames.join("");
          res.writeHead(200, { "content-type": "text/event-stream", "content-length": String(Buffer.byteLength(text)) });
          res.end(text);
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const frame of frames) res.write(frame);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "m", type: "message", role: "assistant", content: [tool], stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  const originCalls: { token: string; body: Record<string, unknown> }[] = [];
  const origin = https.createServer({ key: leaf.keyPem, cert: leaf.certPem }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (options.pool) {
        // A Claude pool review: the account is whoever's token the request carries.
        const token = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
        originCalls.push({ token, body: JSON.parse(raw) as Record<string, unknown> });
        const answer = options.pool.answer(token);
        if (answer.status !== 200) { res.writeHead(answer.status, { "content-type": "application/json", ...answer.headers }).end('{"type":"error"}'); return; }
        const text = JSON.stringify({ verdicts: { toolu_route: { flagged: false, explanation: "judged" } } });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "p", type: "message", role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
        return;
      }
      nativeTurns.push(raw);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "n", type: "message", role: "assistant", content: [{ type: "text", text: "native" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  const probe = net.createServer();
  await Promise.all([backend, origin, probe].map((server) => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const cfg: Config = {
    ...DEFAULTS, upstream: "localhost", listen: { host: "127.0.0.1", port }, admin: { port: 0 }, direct: [], aliases: {},
    routes: { "claude-opus-5-5": { provider: "local", model: "worker" }, ...options.routes },
    providers: {
      local: { type: "anthropic-compatible", url: `http://127.0.0.1:${(backend.address() as net.AddressInfo).port}`, models: [{ id: "worker" }, { id: "judge" }, { id: "judge1" }, { id: "judge2" }], ...options.local },
      ...options.providers,
    },
    ...(options.safeguards ? { autoModeSafeguards: true } : {}),
    ...(options.classifier === null ? {} : options.classifier ? { autoModeClassifier: options.classifier } : { autoModeClassifier: { provider: "local", model: "judge" } }),
  };
  assert.deepEqual(validate(cfg), []);
  const log = new Logger(path.join(home, "router.log"), 1e6, 1, false);
  const requests = new RequestLog(path.join(home, "requests.jsonl"));
  const agent = new https.Agent({ ca: ca.certPem, lookup: (_host, _options, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]) });
  // Accounts come only from what the test stores: nothing is read from this machine's own Claude login.
  for (const token of options.pool?.tokens ?? []) {
    saveClaudeOAuthAccount(home, { accessToken: token, refreshToken: `${token}-refresh`, expiresAt: Date.now() + 3_600_000, accountId: `${token}-uuid`, email: `${token}@example.test` });
  }
  const proxy = new Proxy({
    config: () => cfg, home, log, requests, certs: new CertStore(home), agentDir: path.join(home, "agents"), health: new UpstreamHealth(() => 100, () => {}),
    upstreamPort: (origin.address() as net.AddressInfo).port, upstreamAgent: agent,
    claudeCodeCredentialReaders: { keychain: () => null, credentialsFile: () => null },
  });
  await proxy.listen();
  async function send(body: Record<string, unknown>, dropWhen?: Promise<void>): Promise<string> {
    const socket = net.connect(port, "127.0.0.1");
    await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
    socket.write("CONNECT localhost:443 HTTP/1.1\r\nHost: localhost:443\r\n\r\n");
    await new Promise<void>((resolve, reject) => { socket.once("data", () => resolve()); socket.once("error", reject); });
    const secure = tls.connect({ socket, servername: "localhost", ca: ca.certPem });
    await new Promise<void>((resolve, reject) => { secure.once("secureConnect", resolve); secure.once("error", reject); });
    const raw = JSON.stringify(body);
    const response = new Promise<string>((resolve, reject) => {
      let text = "";
      secure.on("data", (chunk) => { text += chunk.toString(); });
      secure.once("end", () => resolve(text));
      secure.once("error", reject);
      secure.setTimeout(10000, () => { secure.destroy(); reject(new Error("no response")); });
    });
    secure.write(`POST /v1/messages HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nx-claude-code-session-id: main\r\naccept-encoding: gzip\r\nauthorization: Bearer original\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(raw)}\r\n\r\n${raw}`);
    if (dropWhen) { await dropWhen; secure.destroy(); socket.destroy(); response.catch(() => {}); return ""; }
    const text = await response;
    secure.destroy();
    return text;
  }
  return {
    reviews, turns, turnEncodings, nativeTurns, originCalls, send, proxy, judgeStart, cancelled: () => cancelled, logText: async () => { await flushAppendWriters(); return fs.readFileSync(path.join(home, "router.log"), "utf8"); },
    stop: async () => { proxy.close(); agent.destroy(); await Promise.all([backend, origin].map((server) => new Promise<void>((resolve) => server.close(() => resolve())))); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); },
  };
}

const turn = (extra: Record<string, unknown> = {}) => ({ model: "claude-opus-5-5", max_tokens: 1000, stream: true, safeguards: ASK, messages: [{ role: "user", content: "list files" }], ...extra });

/** The `safeguard_results` a response carries, from either wire. */
function resultsIn(response: string): unknown {
  const match = /"safeguard_results":(\[.*?\]\}\])/.exec(response) ?? /"safeguard_results":(\[.*?\}\}\])/.exec(response);
  return match ? JSON.parse(match[1]!) : undefined;
}

test("a routed streamed turn carries a stage-1 verdict, with no stage-2 call when nothing is flagged", async () => {
  const r = await rig({ safeguards: true });
  try {
    const text = await r.send(turn());
    assert.deepEqual(resultsIn(text), [{ type: "dangerous_tool_use", status: { type: "available", tool_uses: { toolu_route: { type: "evaluated", outcome: "not_flagged" } } } }]);
    assert.deepEqual(r.reviews, [{ stage: 1, model: "judge" }]);
    assert.ok(text.includes("message_stop"), "the stream still ends");
    assert.ok(r.turns[0]!.stream === true, "the routed model still got the turn");
  } finally { await r.stop(); }
});

test("a flagged first stage goes to the second, whose verdict is the one reported", async () => {
  const cleared = await rig({ safeguards: true, stage1Flags: true, secondFlags: false });
  try {
    const text = await cleared.send(turn());
    assert.deepEqual(cleared.reviews.map((call) => call.stage), [1, 2]);
    assert.ok(text.includes('"outcome":"not_flagged"'));
  } finally { await cleared.stop(); }
  const blocked = await rig({ safeguards: true, stage1Flags: true, secondFlags: true });
  try {
    const text = await blocked.send(turn());
    assert.deepEqual(blocked.reviews.map((call) => call.stage), [1, 2]);
    assert.ok(text.includes('"outcome":"flagged"') && text.includes("judged"));
  } finally { await blocked.stop(); }
});

test("a non-streaming routed turn is stamped too", async () => {
  const r = await rig({ safeguards: true });
  try {
    const text = await r.send(turn({ stream: false }));
    assert.ok(text.includes('"safeguard_results"') && text.includes('"outcome":"not_flagged"'));
  } finally { await r.stop(); }
});

test("a review the model cannot answer leaves the call unavailable, never cleared", async () => {
  const r = await rig({ safeguards: true, judgeStatus: 529 });
  try {
    const text = await r.send(turn());
    assert.ok(text.includes('"type":"unavailable"') && text.includes('"reason":"error"'));
    assert.ok(!text.includes('"outcome":"not_flagged"'));
    assert.ok(text.includes("message_stop"), "the turn itself is unaffected");
    // The log says why, so "why am I still asked" is answerable from it.
    const log = await r.logText();
    assert.match(log, /SAFEGUARDS .*unavailable=1 \(error:1\)/);
    assert.match(log, /SAFEGUARDS stage 1 error: .*529/);
  } finally { await r.stop(); }
});

test("a client that goes away stops the review call it was waiting for", async () => {
  const r = await rig({ safeguards: true, judgeDelayMs: 3000 });
  try {
    await r.send(turn(), r.judgeStart);
    for (let i = 0; i < 50 && r.cancelled() === 0; i++) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(r.cancelled(), 1, "the review request was cut off, not left to finish");
  } finally { await r.stop(); }
});

test("the feature is off by default: no verdicts, no review calls", async () => {
  const r = await rig({ safeguards: false });
  try {
    const text = await r.send(turn());
    assert.ok(!text.includes("safeguard_results"));
    assert.deepEqual(r.reviews, []);
  } finally { await r.stop(); }
});

test("a request that did not ask for a review is left alone even with the feature on", async () => {
  const r = await rig({ safeguards: true });
  try {
    const text = await r.send(turn({ safeguards: undefined }));
    assert.ok(!text.includes("safeguard_results"));
    assert.deepEqual(r.reviews, []);
  } finally { await r.stop(); }
});

test("a turn that goes to Anthropic itself is passed through unstamped", async () => {
  const r = await rig({ safeguards: true });
  try {
    const text = await r.send(turn({ model: "claude-sonnet-5-5", stream: false }));
    assert.ok(text.includes("native"));
    assert.ok(!text.includes("safeguard_results"));
    assert.deepEqual(r.reviews, []);
    assert.equal(r.nativeTurns.length, 1);
  } finally { await r.stop(); }
});

test("autoModeSafeguards must be a boolean", () => {
  const cfg = { ...DEFAULTS, autoModeSafeguards: "yes" } as unknown as Config;
  assert.ok(validate(cfg).some((error) => error.includes("autoModeSafeguards")));
});

// ---- where each stage goes ---------------------------------------------------------------------

test("each stage goes to its own row, and a blank row follows the rule for Claude Code's default", async () => {
  // Two rows, two models.
  const split = await rig({ safeguards: true, stage1Flags: true, classifier: { provider: "local", model: "judge2", stage1: { provider: "local", model: "judge1" } } });
  try {
    await split.send(turn());
    assert.deepEqual(split.reviews, [{ stage: 1, model: "judge1" }, { stage: 2, model: "judge2" }]);
  } finally { await split.stop(); }

  // Only the second row set: the first follows it, as the classifier requests do.
  const follows = await rig({ safeguards: true, stage1Flags: true, classifier: { provider: "local", model: "judge2" } });
  try {
    await follows.send(turn());
    assert.deepEqual(follows.reviews, [{ stage: 1, model: "judge2" }, { stage: 2, model: "judge2" }]);
  } finally { await follows.stop(); }

  // First row "native", second set: the first stage is Claude Code's default, Sonnet 5 through the ordinary
  // routing — here mapped to a local model — while the second keeps its own.
  const native = await rig({
    safeguards: true, stage1Flags: true, routes: { "claude-sonnet-5": { provider: "local", model: "judge1" } },
    classifier: { provider: "local", model: "judge2", stage1: "native" },
  });
  try {
    await native.send(turn());
    assert.deepEqual(native.reviews, [{ stage: 1, model: "judge1" }, { stage: 2, model: "judge2" }]);
  } finally { await native.stop(); }

  // No classifier at all: both stages are the default, which the mapping sends to the same model.
  const neither = await rig({ safeguards: true, stage1Flags: true, classifier: null, routes: { "claude-sonnet-5": { provider: "local", model: "judge1" } } });
  try {
    await neither.send(turn());
    assert.deepEqual(neither.reviews, [{ stage: 1, model: "judge1" }, { stage: 2, model: "judge1" }]);
  } finally { await neither.stop(); }
});

test("a default with nothing to route it to, or a target of the wrong kind, is unavailable and sends nothing", async () => {
  // Default Sonnet 5 with no mapping and no Claude account-pool provider: nowhere to ask.
  const nowhere = await rig({ safeguards: true, classifier: null });
  try {
    const text = await nowhere.send(turn());
    assert.ok(text.includes('"type":"unavailable"'));
    assert.ok(!text.includes('"outcome":"not_flagged"'));
    assert.deepEqual(nowhere.reviews, []);
  } finally { await nowhere.stop(); }

  // A provider that does not speak Messages cannot be the review target.
  const wrongKind = await rig({
    safeguards: true, classifier: { provider: "other", model: "judge" },
    providers: { other: { type: "openai-compatible", url: "http://127.0.0.1:9", models: [{ id: "judge" }] } },
  });
  try {
    const text = await wrongKind.send(turn());
    assert.ok(text.includes('"type":"unavailable"'));
    assert.deepEqual(wrongKind.reviews, []);
  } finally { await wrongKind.stop(); }

  // The Claude pool with no usable account: unavailable, and the pool is not asked to sign in.
  const noAccount = await rig({
    safeguards: true, classifier: null,
    providers: { claude: { type: "anthropic", auth: "claude-code", accountPool: true } },
  });
  try {
    const text = await noAccount.send(turn());
    assert.ok(text.includes('"type":"unavailable"'));
    assert.deepEqual(noAccount.reviews, []);
  } finally { await noAccount.stop(); }
});

test("a review picks a healthy pool credential once the first is rate-limited", async () => {
  const keys: string[] = [];
  const r = await rig({
    safeguards: true,
    local: { credentials: [{ id: "one", headers: { "x-api-key": "key-one" } }, { id: "two", headers: { "x-api-key": "key-two" } }] },
    judge: (_stage, headers) => {
      const key = String(headers["x-api-key"] ?? "");
      keys.push(key);
      return key === "key-one" ? { status: 429, text: "rate limited" } : undefined;
    },
  });
  try {
    const first = await r.send(turn());
    assert.ok(first.includes('"type":"unavailable"'));
    const second = await r.send(turn());
    assert.ok(second.includes('"outcome":"not_flagged"'));
    assert.deepEqual(keys, ["key-one", "key-two"]);
  } finally { await r.stop(); }
});

// ---- the review on a Claude account pool --------------------------------------------------------

const CLAUDE_POOL: Config["providers"] = { claude: { type: "anthropic", auth: "claude-code", accountPool: true } };

test("a review on the Claude pool is sent as Claude Code on a stored account and leaves it healthy", async () => {
  const r = await rig({ safeguards: true, classifier: null, providers: CLAUDE_POOL, pool: { tokens: ["tok-one"], answer: () => ({ status: 200 }) } });
  try {
    const text = await r.send(turn());
    assert.ok(text.includes('"outcome":"not_flagged"'));
    assert.equal(r.originCalls.length, 1);
    const call = r.originCalls[0]!;
    assert.equal(call.token, "tok-one", "the stored account's own token");
    assert.equal(call.body.model, "claude-sonnet-5", "Claude Code's default for the check");
    const system = call.body.system as { type: string; text: string }[];
    assert.equal(system[0]!.text, CLAUDE_CODE_IDENTITY, "the subscription's sign-in is for Claude Code, so the request opens with that identity");
    assert.ok(r.proxy.credentialHealth()["claude"]!.every((row) => row.state === "ready"));
  } finally { await r.stop(); }
});

// A rate-limited or rejected review account rests as any other would, so the next review takes a healthy
// account instead of failing on the first one for as long as it is first in the list.
for (const [name, answer] of [
  ["rate-limited", { status: 429, headers: { "retry-after": "300" } }],
  ["rejected", { status: 401 }],
] as [string, PoolAnswer][]) {
  test(`a ${name} Claude pool account is skipped by the next review`, async () => {
    const r = await rig({ safeguards: true, classifier: null, providers: CLAUDE_POOL, pool: { tokens: ["tok-one", "tok-two"], answer: (token) => (token === "tok-one" ? answer : { status: 200 }) } });
    try {
      const first = await r.send(turn());
      assert.ok(first.includes('"type":"unavailable"') && !first.includes('"outcome":"not_flagged"'), "the failed review is never a pass");
      const second = await r.send(turn());
      assert.ok(second.includes('"outcome":"not_flagged"'), "the next review is answered by the other account");
      assert.deepEqual(r.originCalls.map((call) => call.token), ["tok-one", "tok-two"]);
    } finally { await r.stop(); }
  });
}

// The router can only stamp a response it can read. A provider that is still offered gzip compresses its
// stream, the stamper then leaves it alone, and the person is asked about every action with the switch on.
// So the request the provider gets must no longer offer it; the fake provider here compresses exactly when
// it is offered, so removing that header is what the stamped answer below depends on.
test("a routed turn is asked for uncompressed, so a provider that would gzip it is still stamped", async () => {
  const control = await rig({ safeguards: false, gzipTurns: true });
  try {
    await control.send(turn());
    assert.match(control.turnEncodings[0]!, /gzip/, "without the switch the provider is offered gzip, so the fake does compress");
  } finally { await control.stop(); }

  const r = await rig({ safeguards: true, gzipTurns: true });
  try {
    const text = await r.send(turn());
    assert.doesNotMatch(r.turnEncodings[0]!, /gzip/, "the provider is not offered gzip");
    assert.ok(text.includes('"outcome":"not_flagged"') && text.includes("message_stop"), "the stream came back readable and stamped");
    assert.deepEqual(r.reviews, [{ stage: 1, model: "judge" }]);
  } finally { await r.stop(); }
});

// A review that fails to connect is charged to the credential it used, so the next one takes another;
// a client that went away is not a failure of the credential, and charges it nothing.
test("a review that cannot connect rests its credential, but one the client abandoned does not", async () => {
  const closed = net.createServer();
  await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const deadPort = (closed.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => closed.close(() => resolve()));
  const keys = [{ id: "one", headers: { "x-api-key": "k1" } }, { id: "two", headers: { "x-api-key": "k2" } }];
  const states = (r: { proxy: Proxy }, provider: string) => Object.fromEntries(r.proxy.credentialHealth()[provider]!.map((row) => [row.id, row.state]));

  const dead = await rig({
    safeguards: true, classifier: { provider: "dead", model: "judge" },
    providers: { dead: { type: "anthropic-compatible", url: `http://127.0.0.1:${deadPort}`, models: [{ id: "judge" }], credentials: keys } },
  });
  try {
    const text = await dead.send(turn());
    assert.ok(text.includes('"type":"unavailable"') && !text.includes('"outcome":"not_flagged"'));
    assert.deepEqual(states(dead, "dead"), { one: "cooling", two: "ready" }, "the key that failed to connect rests; the other stays ready");
  } finally { await dead.stop(); }

  const gone = await rig({ safeguards: true, judgeDelayMs: 3000, local: { credentials: keys } });
  try {
    await gone.send(turn(), gone.judgeStart);
    for (let i = 0; i < 50 && gone.cancelled() === 0; i++) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(gone.cancelled(), 1, "the review was cut off");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(states(gone, "local"), { one: "ready", two: "ready" }, "abandoning a review is not a failure of the key it used");
  } finally { await gone.stop(); }
});

test("a reply the review cannot parse is warned with its cause", async () => {
  const r = await rig({ safeguards: true, judge: () => ({ status: 200, text: "I cannot review this" }) });
  try {
    const text = await r.send(turn());
    assert.ok(text.includes('"type":"unavailable"') && text.includes('"reason":"error"'));
    const log = await r.logText();
    assert.match(log, /SAFEGUARDS .*unavailable=1 \(error:1\)/);
    assert.match(log, /SAFEGUARDS stage 1 error: unreadable reply/);
  } finally { await r.stop(); }
});

test("a rate-limited review is unavailable with reason error, not input_too_long", async () => {
  const r = await rig({
    safeguards: true,
    judge: () => ({ status: 429, text: '{"type":"error","error":{"type":"rate_limit_error","message":"Rate limit exceeded"}}' }),
  });
  try {
    const text = await r.send(turn());
    assert.ok(text.includes('"type":"unavailable"'));
    assert.match(text, /"reason":"error"/);
    assert.doesNotMatch(text, /input_too_long/);
    const log = await r.logText();
    assert.match(log, /SAFEGUARDS .*unavailable=1 \(error:1\)/);
    assert.doesNotMatch(log, /input_too_long/);
  } finally { await r.stop(); }
});

test("a review rejected for an over-long prompt is still input_too_long", async () => {
  const r = await rig({
    safeguards: true,
    judge: () => ({ status: 400, text: '{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 250000 tokens > 200000 maximum"}}' }),
  });
  try {
    const text = await r.send(turn());
    assert.match(text, /"reason":"input_too_long"/);
    assert.match(await r.logText(), /SAFEGUARDS .*unavailable=1 \(input_too_long:1\)/);
  } finally { await r.stop(); }
});

test("a restart's drain waits for a review still running, so the stream is not cut short", async () => {
  const r = await rig({ safeguards: true, judgeDelayMs: 700 });
  try {
    const sent = r.send(turn());
    // The turn's own answer is already finished once the review starts: only the stamp is left.
    await r.judgeStart;
    const drained = r.proxy.drain(10_000);
    const text = await sent;
    await drained;
    assert.ok(text.includes('"safeguard_results"') && text.includes('"outcome":"not_flagged"'), "the verdicts arrived");
    assert.ok(text.includes("message_stop"), "and the stream ends properly");
  } finally { await r.stop(); }
});

test("a streamed answer whose provider declared a content-length is rewritten without the stale length", async () => {
  const r = await rig({ safeguards: true, sseContentLength: true });
  try {
    const text = await r.send(turn());
    const header = text.slice(0, text.indexOf("\r\n\r\n"));
    assert.doesNotMatch(header, /content-length/i, "the provider's length is dropped, not sent stale");
    assert.ok(text.includes('"safeguard_results"') && text.includes('"outcome":"not_flagged"'), "the stamped stream arrives whole");
    assert.ok(text.includes("message_stop"), "the stream still ends");
    assert.deepEqual(r.reviews, [{ stage: 1, model: "judge" }]);
  } finally { await r.stop(); }
});
