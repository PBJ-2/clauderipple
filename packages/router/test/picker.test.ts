import { test } from "node:test";
import assert from "node:assert/strict";
import { injectPickerModels, isBootstrapPath } from "../src/picker.ts";

const bootstrap = () => ({
  account: { uuid: "x" },
  bootstrap_push_revision: 7,
  model_selector_config: [
    { id: "chat", models: [{ id: "claude-opus-4-8", name: "Opus 4.8", thinking: { mode_options: [] } }] },
    {
      id: "code",
      models: [
        { id: "claude-opus-4-8", name: "Opus 4.8", description: "Best", section: "main", context_window: 1_000_000, thinking: { effort_options: [{ id: "high" }] }, badge: "new" },
        { id: "claude-opus-3-7", name: "Opus 3.7", section: "legacy", disabled: true },
      ],
      context_window_by_model: { "claude-opus-4-8": 200000 },
    },
  ],
});

test("bootstrap path matcher", () => {
  assert.ok(isBootstrapPath("/edge-api/bootstrap/org-1/app_start?x=1"));
  assert.ok(isBootstrapPath("/edge-api/bootstrap?cache_bust=1"));
  assert.ok(isBootstrapPath("/api/bootstrap/org/current_user_access"));
  assert.equal(isBootstrapPath("/edge-api/bootstrapper"), false);
  assert.equal(isBootstrapPath("/api/organizations/x/mcp/v2/bootstrap"), false);
});

test("injects into CLI-backed surfaces (code/ccd/ccr/cowork) using an enabled Claude entry as template", () => {
  const j = bootstrap();
  const r = injectPickerModels(j, [{ model: "gpt-5.6-terra@high", name: "GPT-5.6 Terra", description: "default GPT worker" }, { model: "gpt-6-astra@high", name: "GPT-6 Astra" }], 258400);
  assert.equal(r.injected, 2);
  assert.deepEqual(r.surfaces.map((s) => s.id), ["chat", "code"]);
  assert.deepEqual(r.surfaces[1]?.entries[0], { id: "claude-opus-4-8", name: "Opus 4.8" });
  assert.ok(r.surfaces[1]?.entries.some((entry) => entry.id === "gpt-5.6-terra@high" && entry.name === "GPT-5.6 Terra"));
  const code = (j.model_selector_config as { id: string; models: Record<string, unknown>[]; context_window_by_model: Record<string, number> }[])[1]!;
  assert.equal(code.models.length, 4);
  const terra = code.models[2]!;
  assert.equal(terra.id, "gpt-5.6-terra@high");
  assert.equal(terra.name, "GPT-5.6 Terra");
  assert.equal(terra.description, "default GPT worker");
  assert.equal(terra.section, "main");
  assert.equal(terra.context_window, 258400, "template Claude window is replaced for model switches");
  assert.equal("badge" in terra, false, "template badge stripped");
  assert.deepEqual(terra.thinking, { effort_options: [{ id: "high" }] }, "effort config inherited from template");
  assert.equal("description" in code.models[3]!, false);
  assert.equal(code.context_window_by_model["gpt-6-astra@high"], 258400);
  const chat = (j.model_selector_config as { models: unknown[] }[])[0]!;
  assert.equal(chat.models.length, 1, "chat surface untouched");
  // idempotent
  assert.equal(injectPickerModels(j, [{ model: "gpt-6-astra@high", name: "GPT-6 Astra" }]).injected, 0);
});

// The dashboard's order list is only worth having because the app shows `main` rows as the array
// gives them: the added models follow Claude's own, in config order, each once.
test("added models follow Claude's own in config order; an id already listed or repeated adds no row", () => {
  const j = bootstrap();
  const r = injectPickerModels(j, [
    { model: "gemini-4-argon", name: "Argon" },
    { model: "claude-opus-4-8", name: "Opus 4.8" },
    { model: "deepseek-v4.1-flash", name: "DeepSeek" },
    { model: "gemini-4-argon", name: "Argon again" },
    { model: "gpt-6-luna", name: "Luna" },
  ]);
  assert.equal(r.injected, 3);
  const code = (j.model_selector_config as { id: string; models: { id: string; name: string }[] }[])[1]!;
  assert.deepEqual(code.models.map((m) => m.id), ["claude-opus-4-8", "claude-opus-3-7", "gemini-4-argon", "deepseek-v4.1-flash", "gpt-6-luna"]);
  assert.equal(code.models[2]!.name, "Argon", "the first of a repeated id is the one shown");
  // The snapshot names only what was added: the Claude id stays the app's own.
  assert.deepEqual(r.surfaces.find((s) => s.id === "code")?.injected, ["gemini-4-argon", "deepseek-v4.1-flash", "gpt-6-luna"]);
  assert.deepEqual(r.surfaces.find((s) => s.id === "chat")?.injected, []);
});

test("each picker entry gets its own context window; the global value is only the fallback", () => {
  const j = bootstrap();
  injectPickerModels(j, [
    { model: "big@high", name: "Big", contextWindow: 1_000_000 },
    { model: "small@high", name: "Small", contextWindow: 400_000 },
    { model: "plain@high", name: "Plain" },
  ], 258400);
  const code = (j.model_selector_config as { models: Record<string, unknown>[]; context_window_by_model: Record<string, number> }[])[1]!;
  assert.equal(code.context_window_by_model["big@high"], 1_000_000);
  assert.equal(code.context_window_by_model["small@high"], 400_000);
  assert.equal(code.context_window_by_model["plain@high"], 258400, "no own window → global fallback");
  const [big, small, plain] = code.models.slice(-3);
  assert.equal(big?.context_window, 1_000_000);
  assert.equal(small?.context_window, 400_000);
  assert.equal(plain?.context_window, 258400);
  assert.equal(code.context_window_by_model["claude-opus-4-8"], 200000, "existing entries untouched");
});

test("a per-entry window applies even with no global value", () => {
  const j = bootstrap();
  injectPickerModels(j, [{ model: "big@high", name: "Big", contextWindow: 1_000_000 }, { model: "plain@high", name: "Plain" }]);
  const code = (j.model_selector_config as { context_window_by_model: Record<string, number> }[])[1]!;
  assert.equal(code.context_window_by_model["big@high"], 1_000_000);
  assert.equal("plain@high" in code.context_window_by_model, false, "nothing to say about it → say nothing");
  const plain = (j.model_selector_config as { models: Record<string, unknown>[] }[])[1]!.models[3]!;
  assert.equal("context_window" in plain, false, "must not inherit the Claude template window");
});

test("no-ops on unexpected shapes", () => {
  assert.equal(injectPickerModels({}, [{ model: "m", name: "M" }]).injected, 0);
  assert.equal(injectPickerModels({ model_selector_config: "nope" }, [{ model: "m", name: "M" }]).injected, 0);
  assert.equal(injectPickerModels({ model_selector_config: [{ id: "code", models: [{ id: "other-model" }] }] }, [{ model: "m", name: "M" }]).injected, 0, "no Claude template → skip");
});

// The app builds each entry's effort menu from its own `thinking.effort_options` (Code tab bundle,
// read 2026-10-02), so a cloned Claude template offered Claude's ladder for every routed model.
test("a routed model's effort menu is narrowed to the levels it takes, with high recommended", () => {
  const j = {
    model_selector_config: [{
      id: "code",
      models: [{
        id: "claude-opus-5-5", name: "Opus 5.5",
        thinking: { type: "effort", effort_options: ["low", "medium", "high", "xhigh", "max"].map((id) => ({ id, name: id.toUpperCase(), ...(id === "xhigh" ? { recommended: true } : {}) })) },
      }],
    }],
  };
  const levels: Record<string, string[]> = { "deepseek-v4.1-flash": ["low", "high", "max"], "mimo": [], "odd": ["none", "minimal"], "kimi-k3": ["max"] };
  injectPickerModels(j, ["deepseek-v4.1-flash", "mimo", "odd", "kimi-k3", "unknown", "gpt-x@medium"].map((model) => ({ model, name: model })), undefined, (model) => model === "gpt-x@medium" || model === "gpt-x" ? ["low", "medium"] : levels[model]);
  const by = Object.fromEntries(j.model_selector_config[0]!.models.map((m) => [m.id, m as { thinking?: { type?: string; effort_options: { id: string; name: string; recommended?: boolean }[] } }]));
  assert.deepEqual(by["deepseek-v4.1-flash"]!.thinking, { type: "effort", effort_options: [{ id: "low", name: "LOW" }, { id: "high", name: "HIGH", recommended: true }, { id: "max", name: "MAX" }] }, "the template's own labels, three of them");
  assert.equal("thinking" in by["mimo"]!, false, "no effort → no effort menu");
  assert.equal("thinking" in by["odd"]!, false, "levels the app has no id for are not invented");
  assert.deepEqual(by["kimi-k3"]!.thinking?.effort_options, [{ id: "max", name: "MAX", recommended: true }], "the nearest to high when high is absent");
  assert.equal(by["unknown"]!.thinking?.effort_options.length, 5, "a model nobody declares keeps the template menu");
  assert.deepEqual(by["gpt-x@medium"]!.thinking?.effort_options.map((o) => o.id), ["low", "medium"], "looked up by the id without its @effort");
  assert.equal(by["claude-opus-5-5"]!.thinking?.effort_options.length, 5, "the Claude entry itself is untouched");
  assert.equal(by["claude-opus-5-5"]!.thinking?.effort_options.find((o) => o.id === "xhigh")?.recommended, true);
});

test("#207: targetModelWindow takes the exact dated revision and a bare picker window only for the model it names", async () => {
  const { DEFAULTS } = await import("../src/config.ts");
  const { targetModelWindow } = await import("../src/picker.ts");
  const cfg = {
    ...structuredClone(DEFAULTS),
    providers: {
      gateway: { type: "openai-compatible", url: "https://example.test", models: [
        { id: "m-20250901", contextWindow: 32000 }, { id: "m-20251001", contextWindow: 128000 },
        { id: "wide", contextWindow: 128000 }, { id: "small", contextWindow: 40000 },
      ] },
    },
    routes: { wide: { provider: "gateway", model: "small" } },
    cli: { autoCompactWindow: 400000, extraModels: [{ model: "wide", name: "Wide", contextWindow: 40000 }] },
  } as unknown as import("../src/config.ts").Config;
  assert.equal(targetModelWindow(cfg, "gateway", "m-20251001"), 128000, "the exact revision, not the first undated match");
  assert.equal(targetModelWindow(cfg, "gateway", "m-20250901"), 32000);
  assert.equal(targetModelWindow(cfg, "gateway", "wide"), 128000, "the bare picker entry routes to `small`, so it does not speak for `wide`");
});
