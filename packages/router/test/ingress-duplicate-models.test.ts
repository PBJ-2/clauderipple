// Issue #192: one model id declared by two Anthropic-type providers must be choosable per provider in
// the Codex picker (`GET /v1/models` and the Codex catalog list it once per provider, `provider:model`).

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { OpenAiIngress } from "../src/ingress/server.ts";
import { ingressModels } from "../src/ingress/models.ts";
import { Logger } from "../src/log.ts";
import { RequestLog } from "../src/requestlog.ts";
import type { Config } from "../src/config.ts";

const base = (providers: Config["providers"], routes: Config["routes"] = {}): Config => ({
  listen: { host: "127.0.0.1", port: 30000, openaiPort: 0 },
  upstream: "api.anthropic.com",
  providers,
  routes,
  direct: [], aliases: {}, effortClamp: {}, cli: { extraModels: [] }, health: { maxConsecutiveUpstreamFailures: 20 }, log: { maxBytes: 1e6, keep: 1 },
});
const compat = (label: string, models: { id: string; name?: string; effortLevels?: string[] }[], url = "http://127.0.0.1:1") =>
  ({ type: "anthropic-compatible" as const, url, label, models });

const twoProviders = (): Config => base({
  personal: compat("개인 API", [{ id: "claude-opus-5-5", name: "Opus 5.5", effortLevels: ["low", "high"] }]),
  team: compat("팀 API", [{ id: "claude-opus-5-5", name: "Opus 5.5", effortLevels: ["medium", "max"] }]),
});

test("an id two providers declare is listed bare and once per provider, with labels and each provider's own effort levels", () => {
  const models = ingressModels(twoProviders());
  assert.deepEqual(models.map((m) => m.id), ["claude-opus-5-5", "personal:claude-opus-5-5", "team:claude-opus-5-5"]);
  // The bare id is ambiguous between two providers, so it reaches neither: unlabeled, as before.
  assert.equal(models[0]!.name, "Opus 5.5");
  assert.equal(models[1]!.name, "Opus 5.5 (개인 API)");
  assert.equal(models[2]!.name, "Opus 5.5 (팀 API)");
  assert.deepEqual(models[1]!.effortLevels, ["low", "high"]);
  assert.deepEqual(models[2]!.effortLevels, ["medium", "max"]);
  assert.equal(models[1]!.provider, "personal");
  assert.equal(models[2]!.provider, "team");
});

test("the bare entry keeps its name even when a route points it at one provider, and the label falls back to the key", () => {
  const cfg = base({
    personal: { type: "anthropic-compatible", url: "http://127.0.0.1:1", models: [{ id: "claude-opus-5-5", name: "Opus 5.5" }] },
    team: compat("팀 API", [{ id: "claude-opus-5-5" }]),
  }, { "claude-opus-5-5": { provider: "personal", model: "claude-opus-5-5" } });
  const models = ingressModels(cfg);
  assert.deepEqual(models.map((m) => m.name), ["Opus 5.5", "Opus 5.5 (personal)", "claude-opus-5-5 (팀 API)"]);
});

test("two providers with the same name are told apart by their keys", () => {
  const cfg = base({
    work: compat("Claude API", [{ id: "claude-opus-5-5", name: "Opus 5.5" }]),
    home: compat("Claude API", [{ id: "claude-opus-5-5", name: "Opus 5.5" }]),
  });
  assert.deepEqual(ingressModels(cfg).map((m) => m.name), ["Opus 5.5", "Opus 5.5 (Claude API · work)", "Opus 5.5 (Claude API · home)"]);
});

test("ids with no duplicate are unchanged", () => {
  const cfg = base({
    personal: compat("개인 API", [{ id: "claude-opus-5-5", name: "Opus 5.5" }]),
    team: compat("팀 API", [{ id: "claude-sonnet-5-5" }]),
  });
  assert.deepEqual(ingressModels(cfg), [
    { id: "claude-opus-5-5", provider: "personal", name: "Opus 5.5", effortLevels: [] },
    { id: "claude-sonnet-5-5", provider: "team", effortLevels: [] },
  ]);
});

test("a provider that lists an id twice is not a duplicate of itself", () => {
  const cfg = base({ personal: compat("개인 API", [{ id: "claude-opus-5-5" }, { id: "claude-opus-5-5" }]) });
  assert.deepEqual(ingressModels(cfg).map((m) => m.id), ["claude-opus-5-5"]);
});

test("a request for provider:model reaches that provider with the unqualified model, and the log names the provider", async () => {
  const hits: { provider: string; body: Record<string, any> }[] = [];
  const serverFor = (provider: string): http.Server => http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      hits.push({ provider, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  const servers = { personal: serverFor("personal"), team: serverFor("team") };
  const ports: Record<string, number> = {};
  for (const [name, server] of Object.entries(servers)) {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    ports[name] = (server.address() as { port: number }).port;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cr-ingress-dup-"));
  const cfg = base({
    personal: compat("개인 API", [{ id: "claude-opus-5-5", name: "Opus 5.5" }], `http://127.0.0.1:${ports.personal}`),
    team: compat("팀 API", [{ id: "claude-opus-5-5", name: "Opus 5.5" }], `http://127.0.0.1:${ports.team}`),
  });
  const ingress = new OpenAiIngress({ config: () => cfg, log: new Logger(null, 1e9, 0, false), requests: new RequestLog(path.join(root, "requests.jsonl")), claudeCodeCredentialReaders: { keychain: () => null, credentialsFile: () => null } });
  const port = await ingress.listen();
  const post = (model: string): Promise<{ status: number; text: string }> => new Promise((resolve, reject) => {
    const data = JSON.stringify({ model, instructions: "system", input: "say ok", max_output_tokens: 16 });
    const req = http.request({ host: "127.0.0.1", port, path: "/v1/responses", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) } }, (res) => {
      let text = "";
      res.on("data", (c: Buffer) => { text += c.toString("utf8"); });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on("error", reject);
    req.end(data);
  });
  try {
    assert.equal((await post("team:claude-opus-5-5")).status, 200);
    assert.equal((await post("personal:claude-opus-5-5")).status, 200);
    assert.deepEqual(hits.map((h) => [h.provider, h.body.model]), [["team", "claude-opus-5-5"], ["personal", "claude-opus-5-5"]]);
    await ingress.drain(1_000);
    const rows = fs.readFileSync(path.join(root, "requests.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { source: string; provider: string; target: string });
    assert.deepEqual(rows.map((r) => [r.source, r.provider, r.target]), [
      ["team:claude-opus-5-5", "team", "claude-opus-5-5"],
      ["personal:claude-opus-5-5", "personal", "claude-opus-5-5"],
    ]);
  } finally {
    await ingress.drain(1);
    for (const server of Object.values(servers)) await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a native login that only serves the ingress is reachable by its qualified id and never leaks the qualifier upstream", async () => {
  const bodies: Record<string, any>[] = [];
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const upstreamPort = (upstream.address() as { port: number }).port;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cr-ingress-dup-native-"));
  const cfg = base({
    claude: { type: "anthropic", auth: "api-key", headers: { "x-api-key": "k" }, accountPool: true, models: [{ id: "claude-opus-5-5" }] } as Config["providers"][string],
    team: compat("팀 API", [{ id: "claude-opus-5-5" }], `http://127.0.0.1:${upstreamPort}`),
  });
  // `accountPool` with an API key is the invalid shape the router treats as ingress-only everywhere.
  const models = ingressModels(cfg).map((m) => m.id);
  assert.deepEqual(models, ["claude-opus-5-5", "claude:claude-opus-5-5", "team:claude-opus-5-5"]);
  const ingress = new OpenAiIngress({ config: () => cfg, log: new Logger(null, 1e9, 0, false), requests: new RequestLog(path.join(root, "requests.jsonl")), claudeCodeCredentialReaders: { keychain: () => null, credentialsFile: () => null } });
  const port = await ingress.listen();
  try {
    const data = JSON.stringify({ model: "team:claude-opus-5-5", instructions: "system", input: "say ok", max_output_tokens: 16 });
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: "/v1/responses", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode ?? 0)); });
      req.on("error", reject);
      req.end(data);
    });
    assert.equal(status, 200);
    assert.deepEqual(bodies.map((b) => b.model), ["claude-opus-5-5"]);
  } finally {
    await ingress.drain(1);
    await new Promise<void>((r) => upstream.close(() => r()));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a provider:model whose provider was removed is refused, not sent to the first native login", async () => {
  let hits = 0;
  const upstream = http.createServer((req, res) => { hits++; req.resume(); res.writeHead(500).end(); });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const upstreamPort = (upstream.address() as { port: number }).port;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cr-ingress-dup-gone-"));
  // The native login's upstream is the fake server, so a request that slipped through would hit it.
  const cfg = { ...base({ claude: { type: "anthropic", auth: "api-key", headers: { "x-api-key": "k" }, models: [{ id: "claude-opus-5-5" }] } as Config["providers"][string] }), upstream: `127.0.0.1:${upstreamPort}` };
  const ingress = new OpenAiIngress({ config: () => cfg, log: new Logger(null, 1e9, 0, false), requests: new RequestLog(path.join(root, "requests.jsonl")), claudeCodeCredentialReaders: { keychain: () => null, credentialsFile: () => null } });
  const port = await ingress.listen();
  try {
    const data = JSON.stringify({ model: "team:claude-opus-5-5", instructions: "system", input: "say ok", max_output_tokens: 16 });
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: "/v1/responses", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode ?? 0)); });
      req.on("error", reject);
      req.end(data);
    });
    assert.equal(status, 400);
    assert.equal(hits, 0);
  } finally {
    await ingress.drain(1);
    await new Promise<void>((r) => upstream.close(() => r()));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a provider:model that did not resolve is never taken for a ChatGPT model by its key's spelling", async () => {
  const { isChatGptModel } = await import("../src/ingress/server.ts");
  const cfg = base({});
  assert.equal(isChatGptModel("codex-team:claude-opus-5-5", cfg), false);
  assert.equal(isChatGptModel("gpt-team:claude-opus-5-5", cfg), false);
  assert.equal(isChatGptModel("gpt-6.2-sol", cfg), true);
});
