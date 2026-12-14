// How the OpenAI ingress ends a turn that did not go well: an upstream error (as an HTTP 200 JSON
// envelope or as a streamed `error` event) is a failure the client and the request row both say so,
// never an empty success; a client that leaves before the upstream call starts costs no upstream
// turn; and the effort a row records is the one that was sent.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { OpenAiIngress } from "../src/ingress/server.ts";
import { Logger } from "../src/log.ts";
import { RequestLog } from "../src/requestlog.ts";
import type { ClaudeAccountAuthPool } from "../src/providers/anthropic-account-pool.ts";
import type { Config } from "../src/config.ts";

type Mode = "ok" | "json-error" | "stream-error" | "echo-json" | "echo-stream";
let mode: Mode = "ok";
let hits = 0;
const errorBody = { type: "error", error: { type: "overloaded_error", message: "Overloaded" } };
const echoBody = { type: "error", error: { type: "authentication_error", message: "invalid x-api-key: upstream-key" } };
const upstream = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    hits++;
    if (mode === "json-error") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(errorBody));
      return;
    }
    if (mode === "echo-json") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(echoBody));
      return;
    }
    if (mode === "echo-stream") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":3,"output_tokens":0}}}\n\nevent: error\ndata: ${JSON.stringify(echoBody)}\n\n`);
      return;
    }
    if (mode === "stream-error") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":3,"output_tokens":0}}}\n\n',
        `event: error\ndata: ${JSON.stringify(errorBody)}\n\n`,
      ].join(""));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
  });
});
await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
const upstreamUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cr-ingress-failure-"));
const config: Config = {
  listen: { host: "127.0.0.1", port: 30000, openaiPort: 0 },
  upstream: "api.anthropic.com",
  providers: {
    local: { type: "anthropic-compatible", url: upstreamUrl, headers: { "x-api-key": "upstream-key" } },
    capped: { type: "anthropic-compatible", url: upstreamUrl, headers: { "x-api-key": "upstream-key" }, caps: { effortLevels: ["low", "medium"] } },
  },
  routes: {
    "claude-opus-5": { provider: "capped", model: "claude-opus-5" },
    "claude-sonnet-5": { provider: "local", model: "claude-sonnet-5" },
    "claude-haiku-4-5": { provider: "local", model: "claude-haiku-4-5" },
  },
  direct: [], aliases: {}, effortClamp: { ultra: "max" }, cli: { extraModels: [] }, health: { maxConsecutiveUpstreamFailures: 20 }, log: { maxBytes: 1e6, keep: 1 },
};
const log = new Logger(null, 1e9, 0, false);
const requests = new RequestLog(path.join(root, "requests.jsonl"));
const ingress = new OpenAiIngress({ config: () => config, log, requests, claudeCodeCredentialReaders: { keychain: () => null, credentialsFile: () => null } });
const port = await ingress.listen();

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function call(pathname: string, body: unknown): Promise<{ status: number; text: string }> {
  const data = JSON.stringify(body);
  return await new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: pathname, method: "POST", headers: { authorization: "Bearer local", "content-type": "application/json", "content-length": Buffer.byteLength(data) } }, (res) => {
      let text = "";
      res.on("data", (chunk: Buffer) => { text += chunk.toString("utf8"); });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(data);
  });
}

const responses = { model: "claude-sonnet-5", instructions: "system", input: "say ok", max_output_tokens: 16 };
const chat = { model: "claude-sonnet-5", messages: [{ role: "user", content: "say ok" }], max_tokens: 16 };

test("an error envelope on an HTTP 200 answers as an error, not as an empty success", async () => {
  mode = "json-error";
  for (const [pathname, body] of [["/v1/responses", responses], ["/v1/chat/completions", chat], ["/v1/responses", { ...responses, stream: true }]] as const) {
    const response = await call(pathname, body);
    assert.equal(response.status, 502, pathname);
    assert.equal(JSON.parse(response.text).error.message, "Overloaded");
  }
  await delay(30);
  const row = requests.list(1)[0]!;
  assert.equal(row.ok, false);
  assert.equal(row.status, 502);
  assert.match(row.note ?? "", /upstream error overloaded_error/);
});

test("a streamed upstream error reaches a Chat client as an error chunk and the row records the failure", async () => {
  mode = "stream-error";
  const chatStream = await call("/v1/chat/completions", { ...chat, stream: true });
  assert.equal(chatStream.status, 200, "the stream was already open");
  assert.match(chatStream.text, /"error":\{"message":"Overloaded","type":"overloaded_error"/);
  assert.doesNotMatch(chatStream.text, /\[DONE\]/);
  await delay(30);
  assert.equal(requests.list(1)[0]!.ok, false);
  assert.equal(requests.list(1)[0]!.status, 502);
  const responsesStream = await call("/v1/responses", { ...responses, stream: true });
  assert.match(responsesStream.text, /event: error/);
  await delay(30);
  assert.equal(requests.list(1)[0]!.ok, false);
  // Not streamed: the same error is a plain error response.
  const plain = await call("/v1/responses", responses);
  assert.equal(plain.status, 502);
  assert.equal(JSON.parse(plain.text).error.message, "Overloaded");
});

test("an upstream error that echoes the credential never carries it to the client", async () => {
  for (const next of ["echo-stream", "echo-json"] as const) {
    mode = next;
    for (const [pathname, body] of [["/v1/chat/completions", chat], ["/v1/responses", responses]] as const) {
      for (const stream of [true, false]) {
        const response = await call(pathname, { ...body, stream });
        assert.doesNotMatch(response.text, /upstream-key/, `${next} ${pathname} stream=${stream}`);
        assert.match(response.text, /\[REDACTED\]/, `${next} ${pathname} stream=${stream}`);
      }
    }
  }
});

test("a client that leaves while the login is being picked costs no upstream turn", async () => {
  mode = "ok";
  const slow = {
    credentials: async () => { await delay(200); return [{ id: "slow", headers: { authorization: "Bearer t" } }]; },
    noteAnswer: () => {},
  } as unknown as ClaudeAccountAuthPool;
  const nativeConfig: Config = {
    ...config,
    providers: { claude: { type: "anthropic", auth: "claude-code", accountPool: true, models: [{ id: "claude-sonnet-5" }] } },
    routes: { "claude-sonnet-5": { provider: "claude", model: "claude-sonnet-5" } },
  };
  const native = new OpenAiIngress({ config: () => nativeConfig, log, requests, claudeAccounts: slow, nativeUpstream: upstreamUrl });
  const nativePort = await native.listen();
  try {
    const before = hits;
    const data = JSON.stringify(responses);
    await new Promise<void>((resolve) => {
      const req = http.request({ host: "127.0.0.1", port: nativePort, path: "/v1/responses", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) } });
      req.on("error", () => resolve());
      req.end(data);
      setTimeout(() => { req.destroy(); resolve(); }, 60);
    });
    await delay(500);
    assert.equal(hits, before, "the upstream was never called");
    assert.equal(requests.list(1)[0]!.status, 499);
  } finally {
    await native.drain(1);
  }
});

test("a row records the effort that went on the wire, not the route's", async () => {
  mode = "ok";
  // A provider whose caps top out at medium gets (and the row records) medium for a request of high.
  await call("/v1/responses", { ...responses, model: "claude-opus-5", reasoning: { effort: "high" } });
  await delay(30);
  assert.equal(requests.list(1)[0]!.effort, "medium");
  // A provider that takes no effort parameter has it stripped: none is recorded.
  await call("/v1/responses", { ...responses, reasoning: { effort: "high" } });
  await delay(30);
  assert.equal(requests.list(1)[0]!.effort, undefined);
  // Haiku 4.5 takes no effort parameter either.
  await call("/v1/responses", { ...responses, model: "claude-haiku-4-5", reasoning: { effort: "high" } });
  await delay(30);
  assert.equal(requests.list(1)[0]!.effort, undefined);
});

test("cleanup", async () => {
  await ingress.drain(1);
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
