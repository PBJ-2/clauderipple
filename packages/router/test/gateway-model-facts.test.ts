// A gateway such as magpie lists, per model, its context window and the reasoning levels it takes
// (`reasoning_levels`), which the probe used to ignore: it only read `reasoning_effort` in
// `supported_parameters`, and a hand-entered Anthropic-compatible provider never fetched the list at
// all. The levels then had to be measured, and a gateway that accepts an unknown level measured as
// taking no effort (2026-12-19, cursor/grok-4.7@500k shown as "不支持推理强度").
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULTS, type Config } from "../src/config.ts";
import { backfillListedModelFacts, startAdmin } from "../src/admin.ts";
import { Logger } from "../src/log.ts";
import { RequestLog } from "../src/requestlog.ts";

const LIST = { data: [
  { id: "cursor/grok@500k", context_length: 500000, supported_parameters: ["tools", "reasoning"], reasoning: true, reasoning_levels: ["low", "medium", "high", "xhigh"] },
  { id: "cursor/composer", context_length: 200000, supported_parameters: ["tools"], reasoning: false, reasoning_levels: [] },
  { id: "levels-as-objects", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] },
  { id: "plain" },
] };

async function gateway(): Promise<{ url: string; close: () => Promise<void>; calls: string[] }> {
  const calls: string[] = [];
  const server = http.createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    if (req.url === "/v1/models" || req.url === "/models") { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(LIST)); return; }
    // Like magpie: an effort nobody defines is accepted, not refused.
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ type: "message", content: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { url: `http://127.0.0.1:${address.port}`, close: () => new Promise((resolve) => server.close(() => resolve())), calls };
}

async function withAdmin(cfg: Config, run: (port: number, file: string) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-gateway-facts-"));
  const prevHome = process.env.CLAUDERIPPLE_HOME;
  const prevSettings = process.env.CLAUDE_SETTINGS_PATH;
  process.env.CLAUDERIPPLE_HOME = dir;
  process.env.CLAUDE_SETTINGS_PATH = path.join(dir, "claude-settings.json");
  const file = path.join(dir, "config.json");
  // port 0: the live dashboard holds 8791.
  const started = { ...cfg, admin: { port: 0 } };
  fs.writeFileSync(file, JSON.stringify(started));
  const logger = new Logger(null, 1_000_000, 1, false);
  const admin = await startAdmin({
    config: () => started, configFile: file, log: logger,
    stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 1, completed: 1, failed: 0 }),
    health: () => 0, version: "0.0.0-test", requests: new RequestLog(path.join(dir, "requests.jsonl")),
  } as never);
  try { await run(admin.port, file); } finally {
    await admin.close();
    fs.rmSync(dir, { recursive: true, force: true });
    if (prevHome === undefined) delete process.env.CLAUDERIPPLE_HOME; else process.env.CLAUDERIPPLE_HOME = prevHome;
    if (prevSettings === undefined) delete process.env.CLAUDE_SETTINGS_PATH; else process.env.CLAUDE_SETTINGS_PATH = prevSettings;
  }
}

test("the probe reads a gateway's reasoning_levels and context window", async () => {
  const gw = await gateway();
  try {
    await withAdmin({ ...DEFAULTS, providers: {} }, async (port) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/providers/probe`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "anthropic-compatible", url: gw.url, headers: { "x-api-key": "k" }, modelsUrl: `${gw.url}/v1/models`, probeModel: "plain" }),
      });
      const body = await res.json() as { models: unknown[] };
      assert.deepEqual(body.models, [
        { id: "cursor/grok@500k", effortLevels: ["low", "medium", "high", "xhigh"], contextWindow: 500000 },
        { id: "cursor/composer", effortLevels: [], contextWindow: 200000 },
        { id: "levels-as-objects", effortLevels: ["low", "high"] },
        { id: "plain" },
      ]);
    });
  } finally { await gw.close(); }
});

test("measurement takes the levels the gateway lists, even over an earlier empty measurement", async () => {
  const gw = await gateway();
  try {
    const cfg: Config = { ...DEFAULTS, direct: [], routes: {}, providers: { gw: { type: "anthropic-compatible", url: gw.url, models: [
      { id: "cursor/grok@500k", effortLevels: [] },
      { id: "cursor/composer" },
    ] } } };
    await withAdmin(cfg, async (port, file) => {
      const started = await (await fetch(`http://127.0.0.1:${port}/api/providers/measure`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "gw", models: ["cursor/grok@500k", "cursor/composer"] }),
      })).json() as { jobId: string };
      for (let i = 0; i < 100; i++) {
        const job = await (await fetch(`http://127.0.0.1:${port}/api/providers/measure/${started.jobId}`)).json() as { state: string };
        if (job.state !== "running") break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const saved = JSON.parse(fs.readFileSync(file, "utf8")) as Config;
      const models = saved.providers.gw!.models!;
      assert.deepEqual(models.find((m) => m.id === "cursor/grok@500k")?.effortLevels, ["low", "medium", "high", "xhigh"]);
      assert.equal(models.find((m) => m.id === "cursor/grok@500k")?.contextWindow, 500000);
      assert.deepEqual(models.find((m) => m.id === "cursor/composer")?.effortLevels, []);
      assert.equal(models.find((m) => m.id === "cursor/composer")?.contextWindow, 200000);
      assert.ok(gw.calls.some((c) => c === "GET /v1/models"), "the list is what states the levels");
    });
  } finally { await gw.close(); }
});

test("models already saved without the gateway's facts are filled from its list", async () => {
  const gw = await gateway();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-gateway-backfill-"));
  try {
    const cfg: Config = { ...DEFAULTS, providers: { gw: { type: "anthropic-compatible", url: gw.url, headers: { "x-api-key": "k" }, models: [
      { id: "cursor/grok@500k", effortLevels: [], wire: "anthropic" },
      { id: "cursor/composer", effortLevels: [], wire: "anthropic" },
      { id: "kept", effortLevels: ["low"], contextWindow: 8_000 },
    ] } } };
    const file = path.join(dir, "config.json");
    fs.writeFileSync(file, JSON.stringify(cfg));
    const filled = await backfillListedModelFacts({
      config: () => cfg, configFile: file, log: new Logger(null, 1_000_000, 1, false),
    } as never);
    assert.ok(filled.includes("gw/cursor/grok@500k"));
    const models = (JSON.parse(fs.readFileSync(file, "utf8")) as Config).providers.gw!.models!;
    assert.deepEqual(models.find((m) => m.id === "cursor/grok@500k")?.effortLevels, ["low", "medium", "high", "xhigh"]);
    assert.equal(models.find((m) => m.id === "cursor/grok@500k")?.contextWindow, 500000);
    assert.deepEqual(models.find((m) => m.id === "cursor/composer")?.effortLevels, [], "a listed empty ladder stays empty");
    assert.equal(models.find((m) => m.id === "cursor/composer")?.contextWindow, 200000);
    assert.deepEqual(models.find((m) => m.id === "kept")?.effortLevels, ["low"], "a ladder someone set stands");
    assert.equal(models.find((m) => m.id === "kept")?.contextWindow, 8_000);
  } finally {
    await gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const ui = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../ui/app.js"), "utf8");

test("a hand-entered OpenAI-compatible provider reads the same reasoning_levels", async () => {
  const gw = await gateway();
  try {
    await withAdmin({ ...DEFAULTS, providers: {} }, async (port) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/providers/probe`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "openai-compatible", url: gw.url, wire: "chat", headers: { authorization: "Bearer k" }, modelsUrl: `${gw.url}/models`, probeModel: "plain" }),
      });
      const body = await res.json() as { models: { id: string; effortLevels?: string[]; contextWindow?: number }[] };
      assert.deepEqual(body.models.find((m) => m.id === "cursor/grok@500k"), { id: "cursor/grok@500k", effortLevels: ["low", "medium", "high", "xhigh"], contextWindow: 500000 });
      assert.deepEqual(body.models.find((m) => m.id === "cursor/composer")?.effortLevels, []);
    });
  } finally { await gw.close(); }
});

test("a hand-entered provider's saved empty ladders are filled for either protocol", async () => {
  const gw = await gateway();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-gateway-openai-backfill-"));
  try {
    const cfg: Config = { ...DEFAULTS, providers: { gw: { type: "openai-compatible", url: gw.url, wire: "responses", headers: { authorization: "Bearer k" }, caps: { reasoning: "none", effortLevels: [] }, models: [
      { id: "cursor/grok@500k", effortLevels: [] },
    ] } } };
    const file = path.join(dir, "config.json");
    fs.writeFileSync(file, JSON.stringify(cfg));
    await backfillListedModelFacts({ config: () => cfg, configFile: file, log: new Logger(null, 1_000_000, 1, false) } as never);
    const model = (JSON.parse(fs.readFileSync(file, "utf8")) as Config).providers.gw!.models![0]!;
    assert.deepEqual(model.effortLevels, ["low", "medium", "high", "xhigh"]);
    assert.equal(model.contextWindow, 500000);
  } finally {
    await gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a hand-entered Anthropic-compatible provider lists its models from /v1/models", () => {
  const draft = ui.slice(ui.indexOf("function probeDraft()"), ui.indexOf("function probeDraft()") + 1800);
  assert.match(draft, /anthropic-compatible[\s\S]{0,200}\/v1\/models/);
  const probe = ui.slice(ui.indexOf("async function probeProvider("), ui.indexOf("async function probeProvider(") + 4500);
  assert.match(probe, /anthropic-compatible[\s\S]{0,240}\/v1\/models/);
  const merge = ui.slice(ui.indexOf("function withSavedModelFields("), ui.indexOf("function withSavedModelFields(") + 900);
  assert.match(merge, /effortLevels\.length === 0/, "a saved empty ladder yields to levels the fresh list stated");
  const open = ui.slice(ui.indexOf("function openProviderForm("), ui.indexOf("function openProviderForm(") + 22000);
  assert.match(open, /!preset && existing\.url[\s\S]{0,180}runProbe/, "editing a hand-entered provider reads its model list");
});

// A hand-entered provider's list URL is a guess. A gateway that refuses that path while serving
// the messages endpoint must still read as connected (the old probe never asked for the list).
test("a 403 on a guessed model list does not veto a hand-entered provider whose messages endpoint answers", async () => {
  const calls: string[] = [];
  const server = http.createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    if (req.url === "/v1/models") { res.writeHead(403, { "content-type": "application/json" }).end('{"error":"models scope not granted"}'); return; }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ type: "message", content: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  try {
    await withAdmin({ ...DEFAULTS, providers: {} }, async (port) => {
      const probe = async (extra: Record<string, unknown>) => (await fetch(`http://127.0.0.1:${port}/api/providers/probe`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "anthropic-compatible", url, headers: { "x-api-key": "k" }, modelsUrl: `${url}/v1/models`, probeModel: "m", ...extra }),
      })).json() as Promise<{ ok: boolean; auth: string }>;
      const handEntered = await probe({});
      assert.equal(handEntered.ok, true);
      assert.equal(handEntered.auth, "ok");
      assert.ok(calls.includes("POST /v1/messages"), "the real request decided");
      // A preset names its own list: a refusal there is still the vendor's verdict on the key.
      const preset = await probe({ preset: "kimi" });
      assert.equal(preset.ok, false);
      assert.equal(preset.auth, "bad-key");
    });
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});
