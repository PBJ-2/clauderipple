// The Antigravity agent's Orchestrator models are not offered (owner decision 2026-12-11; model-policy.ts
// `isOrchestratorModel`, ARCHITECTURE §4d-iii "Orchestrator models"): measured plan-then-execute (a
// planner, then a fixed executor), no thought levels, 20 to 170+ seconds, while under Claude Code the
// session and its workers already orchestrate. The probe never saves them, and one already saved under
// such an id is left out wherever a model is offered, with the config file untouched.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startAdmin } from "../src/admin.ts";
import { agentAliases, generatedAgents, savedWorkerAgents, syncAgentFiles } from "../src/agents.ts";
import { normalizeSettings } from "../../mod/hooks/settings.ts";
import { agentModelIds, injectBootstrap } from "../src/bootstrap.ts";
import { DEFAULTS, type Config } from "../src/config.ts";
import { Logger } from "../src/log.ts";
import { isOrchestratorModel } from "../src/model-policy.ts";
import { buildModelScores } from "../src/model-scores.ts";
import { chatPickerModels, injectPickerModels } from "../src/picker.ts";
import { probeAgyAgent, agentProbeTiming } from "../src/providers/antigravity-cli/probe.ts";
import { RequestLog } from "../src/requestlog.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cr-agy-orchestrators-"));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
let counter = 0;

const bin = path.join(root, "bin");
fs.mkdirSync(bin);
const cli = path.join(bin, "agy");
fs.copyFileSync(fileURLToPath(new URL("./fixtures/agy-acp.mjs", import.meta.url)), cli);
fs.chmodSync(cli, 0o700);

beforeEach(() => {
  const state = path.join(root, `state-${++counter}`);
  fs.mkdirSync(state);
  process.env.RIPPLE_TEST_AGY_STATE = state;
  process.env.RIPPLE_TEST_AGY_CONVERSATIONS = path.join(root, "conversations");
  delete process.env.RIPPLE_TEST_AGY_REQUIRE_LOGIN;
  delete process.env.RIPPLE_TEST_AGY_ORCHESTRATORS;
  delete process.env.RIPPLE_TEST_AGY_DEFAULT_MODEL;
});
after(() => { delete process.env.RIPPLE_TEST_AGY_ORCHESTRATORS; delete process.env.RIPPLE_TEST_AGY_DEFAULT_MODEL; });

const ORCHESTRATORS = ["agy-gemini-pro-orchestrator", "agy-gemini-pro-orchestrator-neon", "agy-gemini-pro-orchestrator-argon"];

test("an Orchestrator model of the agent is recognised by its id, and nothing else is", () => {
  for (const id of [...ORCHESTRATORS, "agy-gemini-pro-orchestrator@high", "antigravity:agy-gemini-pro-orchestrator-neon", "AGY-Gemini-Pro-Orchestrator"]) assert.equal(isOrchestratorModel(id), true, id);
  for (const id of ["agy-gemini-4-neon", "agy-gemini-4-carbon", "agy-gemini-4-hydrogen", "agy-claude-opus-5-5", "gemini-pro-orchestrator", "some-orchestrator", "kimi-orchestrator-1", "agy-orchestrators-note"]) assert.equal(isOrchestratorModel(id), false, id);
});

// ---- The probe ------------------------------------------------------------------------------------

test("the probe does not read or save the Orchestrator models, wherever agy lists them", async () => {
  const saved = { ...agentProbeTiming };
  agentProbeTiming.settleMs = 20;
  try {
    process.env.RIPPLE_TEST_AGY_ORCHESTRATORS = "last";
    const last = await probeAgyAgent({ cli });
    assert.equal(last.ok, true, last.error);
    assert.deepEqual(last.models.map((m) => m.id), ["agy-gemini-4-neon", "agy-gemini-4-hydrogen", "agy-claude-opus-5-5"]);
    // Listed first, and the one a new session opens on: the models offered are all switched to.
    process.env.RIPPLE_TEST_AGY_ORCHESTRATORS = "first";
    process.env.RIPPLE_TEST_AGY_DEFAULT_MODEL = "gemini-pro-orchestrator";
    const first = await probeAgyAgent({ cli });
    assert.equal(first.ok, true, first.error);
    assert.deepEqual(first.models.map((m) => m.id).sort(), ["agy-claude-opus-5-5", "agy-gemini-4-hydrogen", "agy-gemini-4-neon"]);
    assert.deepEqual(first.models.find((m) => m.id === "agy-gemini-4-neon")?.effortLevels, ["low", "medium", "high", "xhigh"], "read like any other model");
    // None listed at all: the probe reads every model as before.
    delete process.env.RIPPLE_TEST_AGY_ORCHESTRATORS;
    delete process.env.RIPPLE_TEST_AGY_DEFAULT_MODEL;
    assert.deepEqual((await probeAgyAgent({ cli })).models.map((m) => m.id), ["agy-gemini-4-neon", "agy-gemini-4-hydrogen", "agy-claude-opus-5-5"]);
  } finally {
    Object.assign(agentProbeTiming, saved);
  }
});

// ---- Wherever a model is offered, with the Orchestrators saved in the config -----------------------------

const config = (): Config => ({
  ...DEFAULTS,
  providers: {
    antigravity: { type: "antigravity-cli", models: [
      { id: "agy-gemini-4-neon", effortLevels: ["low", "medium", "high"] },
      { id: "agy-gemini-pro-orchestrator-neon" }, { id: "agy-gemini-pro-orchestrator" }, { id: "agy-gemini-pro-orchestrator-argon" },
    ] },
  },
  direct: [], aliases: { orch: "agy-gemini-pro-orchestrator" }, routes: { "orch-slot": { provider: "antigravity", model: "agy-gemini-pro-orchestrator-neon" } },
  cli: { ...DEFAULTS.cli, extraModels: [
    { model: "agy-gemini-4-neon", name: "Neon" }, { model: "agy-gemini-pro-orchestrator", name: "Orchestrator" },
    { model: "orch", name: "Orchestrator alias" }, { model: "orch-slot", name: "Orchestrator route" },
  ] },
});

test("the picker and the Claude Code bootstrap leave a saved Orchestrator out, and so do model scores", () => {
  const cfg = config();
  assert.deepEqual(chatPickerModels(cfg).map((m) => m.model), ["agy-gemini-4-neon"], "an alias or route that points at one is not a choice either");
  const json = { model_selector_config: [{ id: "code", models: [{ id: "claude-sonnet-5-5", name: "Sonnet" }] }] };
  // Even handed straight to the injector (a picker entry saved by an older build).
  injectPickerModels(json, [...chatPickerModels(cfg), { model: "agy-gemini-pro-orchestrator", name: "Orchestrator" }]);
  assert.deepEqual(json.model_selector_config[0]?.models.map((m) => m.id), ["claude-sonnet-5-5", "agy-gemini-4-neon"]);
  const bootstrap = JSON.parse(injectBootstrap(Buffer.from("{}"), cfg, []).toString()) as { additional_model_options: { model: string }[] };
  assert.deepEqual(bootstrap.additional_model_options.map((m) => m.model), ["agy-gemini-4-neon"]);
  assert.deepEqual(buildModelScores(cfg, null).models.map((m) => m.model), ["agy-gemini-4-neon"]);
});

test("no worker (agent type) is generated for a saved Orchestrator, and a file generated earlier is removed; the config keeps the models", () => {
  const dir = fs.mkdtempSync(path.join(root, "agents-"));
  const manifest = path.join(dir, "generated-agents.json");
  fs.writeFileSync(manifest, JSON.stringify({ agents: ["agy-gemini-pro-orchestrator"] }));
  fs.writeFileSync(path.join(dir, "agy-gemini-pro-orchestrator.md"), "---\nname: agy-gemini-pro-orchestrator\nmodel: agy-gemini-pro-orchestrator\n---\n");
  const cfg = config();
  const before = JSON.stringify(cfg);
  syncAgentFiles(cfg, dir, undefined, { manifestPath: manifest });
  assert.equal(fs.existsSync(path.join(dir, "agy-gemini-pro-orchestrator.md")), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(manifest, "utf8")).agents, ["agy-gemini-4-neon"]);
  assert.deepEqual(Object.keys(agentAliases(dir)), ["agy-gemini-4-neon"]);
  assert.deepEqual(generatedAgents(cfg, dir, manifest).map((a) => a.model), ["agy-gemini-4-neon"]);
  assert.equal(JSON.stringify(cfg), before, "the saved models are still in the config");
  // A generated file for one that is still on disk (a manifest from before) is not offered as a worker either.
  fs.writeFileSync(path.join(dir, "agy-gemini-pro-orchestrator.md"), "---\nname: agy-gemini-pro-orchestrator\nmodel: agy-gemini-pro-orchestrator@high\n---\n");
  fs.writeFileSync(manifest, JSON.stringify({ agents: ["agy-gemini-pro-orchestrator", "agy-gemini-4-neon"] }));
  assert.ok(!generatedAgents(cfg, dir, manifest).some((a) => a.model.includes("orchestrator")));
});

test("an Orchestrator's worker stays for a saved ladder rung that names it, and goes once none does (red-team round 1)", async () => {
  const home = fs.mkdtempSync(path.join(root, "kept-"));
  const dir = path.join(home, "agents");
  const manifest = path.join(home, "generated-agents.json");
  const cfg = config();
  const store = (rung: unknown): void => fs.writeFileSync(path.join(home, "mod-settings.json"), JSON.stringify({ revision: 1, settings: normalizeSettings({ rules: { general: { mode: "ladder", rungs: { standard: rung } } } }) }));
  store([{ target: { agent: "agy-gemini-pro-orchestrator" }, effort: "high" }, { target: { agent: "agy-gemini-4-neon" }, effort: "low" }]);
  assert.deepEqual([...savedWorkerAgents(home)].sort(), ["agy-gemini-4-neon", "agy-gemini-pro-orchestrator"]);
  const sync = (): string[] => { syncAgentFiles(cfg, dir, undefined, { manifestPath: manifest, keepAgents: savedWorkerAgents(home) }); return JSON.parse(fs.readFileSync(manifest, "utf8")).agents.sort(); };
  // Only the one a rung names keeps its worker; the other two Orchestrators get none.
  assert.deepEqual(sync(), ["agy-gemini-4-neon", "agy-gemini-pro-orchestrator"]);
  assert.match(fs.readFileSync(path.join(dir, "agy-gemini-pro-orchestrator.md"), "utf8"), /model: agy-gemini-pro-orchestrator/);
  // It stays a candidate for the mod (the dashboard's options and the generated list), and is still not a picker choice.
  assert.deepEqual(generatedAgents(cfg, dir, manifest, undefined, undefined, savedWorkerAgents(home)).map((a) => a.model), ["agy-gemini-4-neon", "agy-gemini-pro-orchestrator"]);
  assert.deepEqual(Object.keys(agentAliases(dir)).sort(), ["agy-gemini-4-neon", "agy-gemini-pro-orchestrator"], "the worker's name still resolves: dispatch is unchanged");
  const saved = process.env.CLAUDERIPPLE_HOME;
  process.env.CLAUDERIPPLE_HOME = home;
  const admin = await startAdmin({
    config: () => ({ ...cfg, admin: { ...DEFAULTS.admin, port: 0 } }), configErrors: () => [], configFile: path.join(home, "config.json"),
    log: new Logger(null, 1e6, 1, false), stats: () => ({ inFlight: 0, messagesInFlight: 0, started: Date.now(), completed: 0, failed: 0 }),
    health: () => 0, version: "0.0.0-test", requests: new RequestLog(path.join(home, "logs", "requests.jsonl")), agentDir: dir,
  });
  try {
    // Claude Code's model list still carries the rung's worker model (it validates a worker's model against it), and no other Orchestrator's.
    fs.writeFileSync(path.join(dir, "agy-gemini-pro-orchestrator-argon.md"), "---\nname: agy-gemini-pro-orchestrator-argon\nmodel: agy-gemini-pro-orchestrator-argon\n---\n");
    const listed = (JSON.parse(injectBootstrap(Buffer.from("{}"), cfg, [dir]).toString()) as { additional_model_options: { model: string }[] }).additional_model_options.map((m) => m.model).sort();
    assert.deepEqual(listed, ["agy-gemini-4-neon", "agy-gemini-4-neon@high", "agy-gemini-pro-orchestrator@high"]);
    assert.ok(!agentModelIds([dir], () => new Set()).some((id) => id.includes("orchestrator")), "no rung names it: not listed");
    assert.ok(agentModelIds([dir], () => savedWorkerAgents(home)).includes("agy-gemini-pro-orchestrator@high"));
    fs.rmSync(path.join(dir, "agy-gemini-pro-orchestrator-argon.md"));
    const options = await (await fetch(`http://127.0.0.1:${admin.port}/api/mod-options`)).json() as { models: { model: string }[]; agents: { name: string; retired?: true }[] };
    assert.deepEqual(options.agents.map((a) => a.name).sort(), ["agy-gemini-4-neon", "agy-gemini-pro-orchestrator"], "the rung's worker is still a candidate");
    // Marked retired (red-team round 2): the dashboard offers it only on the rung that names it already.
    assert.deepEqual(options.agents.map((a) => [a.name, a.retired]).sort(), [["agy-gemini-4-neon", undefined], ["agy-gemini-pro-orchestrator", true]]);
    assert.deepEqual(options.models.map((m) => m.model), ["agy-gemini-4-neon"], "but no new choice");
  } finally {
    await admin.close();
    if (saved === undefined) delete process.env.CLAUDERIPPLE_HOME; else process.env.CLAUDERIPPLE_HOME = saved;
  }
  // The rung gone: the next sync removes the worker, as before.
  store([{ target: { agent: "agy-gemini-4-neon" }, effort: "low" }]);
  assert.deepEqual(sync(), ["agy-gemini-4-neon"]);
  assert.equal(fs.existsSync(path.join(dir, "agy-gemini-pro-orchestrator.md")), false);
});

test("the dashboard's model options (Model Links, slots, ladders) list no Orchestrator, and the config file is not written", async () => {
  const home = fs.mkdtempSync(path.join(root, "admin-"));
  const configFile = path.join(home, "config.json");
  fs.writeFileSync(configFile, JSON.stringify(config()));
  const before = fs.readFileSync(configFile, "utf8");
  const admin = await startAdmin({
    config: () => ({ ...config(), admin: { ...DEFAULTS.admin, port: 0 } }),
    configErrors: () => [],
    configFile,
    log: new Logger(null, 1e6, 1, false),
    stats: () => ({ inFlight: 0, messagesInFlight: 0, started: Date.now(), completed: 0, failed: 0 }),
    health: () => 0,
    version: "0.0.0-test",
    requests: new RequestLog(path.join(home, "logs", "requests.jsonl")),
    agentDir: path.join(home, "agents"),
  });
  try {
    const options = await (await fetch(`http://127.0.0.1:${admin.port}/api/mod-options`)).json() as { models: { model: string }[]; agents: { model: string }[] };
    assert.deepEqual(options.models.map((m) => m.model), ["agy-gemini-4-neon"]);
    assert.ok(!options.agents.some((a) => a.model.includes("orchestrator")));
    assert.equal(fs.readFileSync(configFile, "utf8"), before);
  } finally {
    await admin.close();
  }
});

// ---- The dashboard screen ---------------------------------------------------------------------------------

const app = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../ui/app.js"), "utf8");

test("the dashboard's model groups (picker, Model Links, slots, ladders) leave a saved Orchestrator out", () => {
  const from = app.indexOf("function modelsOf(");
  const to = app.indexOf("function presetById(");
  assert.ok(from > 0 && to > from);
  const { groupedModels, isOrchestratorModel: offered } = new Function(`${app.slice(from, to)}; return { groupedModels, isOrchestratorModel };`)() as {
    groupedModels: (config: unknown) => { name: string; models: { id: string }[] }[];
    isOrchestratorModel: (id: string) => boolean;
  };
  const groups = groupedModels(config());
  assert.deepEqual(groups.flatMap((g) => g.models.map((m) => m.id)), ["agy-gemini-4-neon"]);
  // The same rule as the router's.
  for (const id of [...ORCHESTRATORS, "agy-gemini-4-neon", "gemini-pro-orchestrator", "antigravity:agy-gemini-pro-orchestrator", "agy-gemini-pro-orchestrator@high"]) assert.equal(offered(id), isOrchestratorModel(id), id);
});

test("the Antigravity form hides a saved Orchestrator and keeps it in the file when saved", () => {
  const form = app.slice(app.indexOf("function openAntigravityCliProviderForm("), app.indexOf("function openGoogleProviderForm("));
  assert.match(form, /let foundModels = modelsOf\(existing\)\.filter\(\(model\) => !isOrchestratorModel\(model\.id\)\)/);
  assert.match(form, /const unlisted = saved \? modelsOf\(saved\)\.filter\(\(model\) => isOrchestratorModel\(model\.id\)\) : \[\]/);
  assert.match(form, /models: \[\.\.\.checkedModels, \.\.\.unlisted\]/);
});

// ---- Red-team round 2 (2026-12-11) ------------------------------------------------------------------------

test("a kept worker's exact model stays in Claude Code's list even when the same model is a saved picker entry", () => {
  const dir = fs.mkdtempSync(path.join(root, "kept-exact-"));
  const agents = path.join(dir, "agents");
  fs.mkdirSync(agents);
  // The worker runs on `agy-gemini-pro-orchestrator`, which `config()` also saves as a picker entry (a build from before the models were hidden).
  fs.writeFileSync(path.join(agents, "agy-gemini-pro-orchestrator.md"), "---\nname: agy-gemini-pro-orchestrator\nmodel: agy-gemini-pro-orchestrator\n---\n");
  const rung = (agent: string): void => fs.writeFileSync(path.join(dir, "mod-settings.json"), JSON.stringify({ revision: 1, settings: normalizeSettings({ rules: { general: { mode: "ladder", rungs: { standard: [{ target: { agent }, effort: "high" }] } } } }) }));
  const listed = (): string[] => (JSON.parse(injectBootstrap(Buffer.from("{}"), config(), [agents]).toString()) as { additional_model_options: { model: string }[] }).additional_model_options.map((m) => m.model).sort();
  const saved = process.env.CLAUDERIPPLE_HOME;
  process.env.CLAUDERIPPLE_HOME = dir;
  try {
    rung("agy-gemini-pro-orchestrator");
    assert.deepEqual(listed(), ["agy-gemini-4-neon", "agy-gemini-pro-orchestrator"], "without it Claude Code would run the worker on the parent session's model");
    // No rung names the worker any more: the model is not offered again.
    rung("agy-gemini-4-neon");
    assert.deepEqual(listed(), ["agy-gemini-4-neon"]);
  } finally {
    if (saved === undefined) delete process.env.CLAUDERIPPLE_HOME; else process.env.CLAUDERIPPLE_HOME = saved;
  }
});

test("the dashboard offers a retired worker only on the rung that already names it", () => {
  const from = app.indexOf("function modChoices(");
  const to = app.indexOf("// ---- The four workers: a meaning");
  assert.ok(from > 0 && to > from);
  const build = new Function("agents", `
    const modState = { settings: { allow: [], allowKnown: [] }, options: { agents: [], providers: [] } };
    const modAgents = () => agents;
    const modProviderInfo = () => undefined;
    const MOD_CLAUDE_MODELS = [], MOD_CLAUDE_IDS = {};
    const modClaudeId = (alias) => MOD_CLAUDE_IDS[alias];
    const t = (key) => key, modCap = (text) => text, el = () => ({});
    const modPatch = () => {};
    ${app.slice(from, to)}
    return { pick: (picked) => modPickChoices(picked).map((choice) => choice.value), tickable: () => modTickable().map((choice) => choice.value) };
  `) as (agents: unknown[]) => { pick: (picked: string) => string[]; tickable: () => string[] };
  const ui = build([
    { name: "agy-gemini-4-neon", model: "agy-gemini-4-neon", provider: "antigravity", efforts: ["high"], billing: "subscription" },
    { name: "agy-gemini-pro-orchestrator", model: "agy-gemini-pro-orchestrator", provider: "antigravity", efforts: ["high"], billing: "subscription", retired: true },
  ]);
  assert.deepEqual(ui.pick("agy-gemini-pro-orchestrator"), ["agy-gemini-4-neon", "agy-gemini-pro-orchestrator", "general-purpose"], "the rung that names it keeps it");
  assert.deepEqual(ui.pick("agy-gemini-4-neon"), ["agy-gemini-4-neon", "general-purpose"], "another rung is not offered it");
  assert.deepEqual(ui.pick(""), ["agy-gemini-4-neon", "general-purpose"], "nor is a new rung row");
  assert.deepEqual(ui.tickable(), ["agy-gemini-4-neon"], "and it is no model to tick on");
});
