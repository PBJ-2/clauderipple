import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { codexOff, codexOn, followCodexCache, writeCodexCatalog } from "../src/codex.ts";
import { ingressModels } from "../../router/src/ingress/models.ts";
import type { Config } from "../../router/src/config.ts";

test("codex on/off owns only marked provider and profile blocks", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-codex-"));
  const config = path.join(home, "config.toml");
  const profile = path.join(home, "clauderipple.config.toml");
  fs.writeFileSync(config, 'model = "gpt-6-astra"\n[plugins]\nenabled = true\n');
  fs.writeFileSync(profile, 'approval_policy = "never"\n');
  const on = codexOn(18793, home);
  assert.equal(on.changed, true);
  assert.ok(on.backup && fs.existsSync(on.backup));
  assert.match(fs.readFileSync(config, "utf8"), /\[model_providers\.clauderipple\][\s\S]*base_url = "http:\/\/127\.0\.0\.1:18793\/v1"[\s\S]*wire_api = "responses"/);
  assert.match(fs.readFileSync(profile, "utf8"), /approval_policy = "never"[\s\S]*model_provider = "clauderipple"/);
  const off = codexOff(home);
  assert.equal(off.changed, true);
  assert.equal(fs.readFileSync(config, "utf8"), 'model = "gpt-6-astra"\n[plugins]\nenabled = true\n');
  assert.equal(fs.readFileSync(profile, "utf8"), 'approval_policy = "never"\n');
});

test("codex on writes a model catalog from Codex's cache and points config at it; off removes both", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-codex-cat-"));
  const config = path.join(home, "config.toml");
  fs.writeFileSync(config, 'model = "gpt-5.5"\n\n[plugins]\nenabled = true\n');
  fs.writeFileSync(path.join(home, "models_cache.json"), JSON.stringify({ models: [
    { slug: "gpt-5.5", display_name: "GPT-5.5", model_messages: { instructions_template: "T" }, priority: 3 },
    { slug: "gpt-6-astra", display_name: "GPT-6-Astra", priority: 1 },
  ] }));
  const on = codexOn(18793, home, [{ id: "claude-sonnet-5", name: "Claude Sonnet 5", provider: "anthropic", effortLevels: ["low", "medium", "high"] }]);
  assert.equal(on.changed, true);
  const text = fs.readFileSync(config, "utf8");
  // Root keys, both before the first table: Codex's own OpenAI provider pointed at the ingress (its
  // GPT turns then take the account pool), and our catalog.
  assert.ok(text.startsWith('# >>> ClaudeRipple OpenAI route >>>\nopenai_base_url = "http://127.0.0.1:18793/v1"\n'), text.slice(0, 120));
  assert.ok(text.includes("# >>> ClaudeRipple Codex model catalog >>>\nmodel_catalog_json = "));
  assert.ok(text.indexOf("model_catalog_json") < text.indexOf("[plugins]"));
  assert.ok(text.indexOf("openai_base_url") < text.indexOf("[plugins]"));
  const catalog = JSON.parse(fs.readFileSync(path.join(home, "clauderipple-models.json"), "utf8")) as { models: Record<string, unknown>[] };
  assert.deepEqual(catalog.models.map((m) => m.slug), ["gpt-5.5", "gpt-6-astra", "claude-sonnet-5"]);
  const ours = catalog.models[2]!;
  assert.equal(ours.display_name, "Claude Sonnet 5");
  assert.deepEqual(ours.model_messages, { instructions_template: "T" });
  assert.deepEqual(ours.supported_reasoning_levels, [{ effort: "low", description: "low" }, { effort: "medium", description: "medium" }, { effort: "high", description: "high" }]);
  assert.equal(ours.supports_parallel_tool_calls, true);
  assert.equal(catalog.models[1]!.base_instructions, "");
  codexOff(home);
  assert.equal(fs.readFileSync(config, "utf8"), 'model = "gpt-5.5"\n\n[plugins]\nenabled = true\n');
  assert.equal(fs.existsSync(path.join(home, "clauderipple-models.json")), false);
});

// Issue #192: the same model id on two providers is listed once per provider as `provider:model`.
test("codex catalog keeps provider-qualified slugs next to the bare one, with their display names", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-codex-qualified-"));
  fs.writeFileSync(path.join(home, "models_cache.json"), JSON.stringify({ models: [
    { slug: "gpt-5.5", display_name: "GPT-5.5", model_messages: { instructions_template: "T" } },
  ] }));
  const cfg: Config = {
    listen: { host: "127.0.0.1", port: 8791 }, upstream: "api.anthropic.com", routes: {}, direct: [], aliases: {}, effortClamp: {}, cli: { extraModels: [] },
    health: { maxConsecutiveUpstreamFailures: 20 }, log: { maxBytes: 1e6, keep: 1 },
    providers: {
      personal: { type: "anthropic-compatible", url: "http://127.0.0.1:1", label: "개인 API", models: [{ id: "claude-opus-5-5", name: "Opus 5.5", effortLevels: ["low", "high"] }] },
      team: { type: "anthropic-compatible", url: "http://127.0.0.1:2", label: "팀 API", models: [{ id: "claude-opus-5-5", name: "Opus 5.5", effortLevels: ["medium"] }] },
    },
  };
  const file = writeCodexCatalog(ingressModels(cfg), home)!;
  const read = (): { slug: string; display_name: string; supported_reasoning_levels: { effort: string }[] }[] => (JSON.parse(fs.readFileSync(file, "utf8")) as { models: never[] }).models;
  assert.deepEqual(read().map((m) => [m.slug, m.display_name]), [
    ["gpt-5.5", "GPT-5.5"],
    ["claude-opus-5-5", "Opus 5.5"],
    ["personal:claude-opus-5-5", "Opus 5.5 (개인 API)"],
    ["team:claude-opus-5-5", "Opus 5.5 (팀 API)"],
  ]);
  assert.deepEqual(read()[3]!.supported_reasoning_levels.map((l) => l.effort), ["medium"]);
  // A rewrite after Codex refreshes its cache (what followCodexCache does) builds the same list.
  writeCodexCatalog(ingressModels(cfg), home);
  assert.deepEqual(read().map((m) => m.slug), ["gpt-5.5", "claude-opus-5-5", "personal:claude-opus-5-5", "team:claude-opus-5-5"]);
});

// Codex saves a model picked from our catalog as its own default, outside our markers. Left behind,
// that reference stopped Codex from loading any configuration at all (issue: "Model provider
// `clauderipple` not found" after turning the Codex client off).
test("codex on never overrides a user's own openai_base_url", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-codex-own-base-"));
  const config = path.join(home, "config.toml");
  fs.writeFileSync(config, 'openai_base_url = "https://my-gateway.example/v1"\n');
  codexOn(18793, home);
  const text = fs.readFileSync(config, "utf8");
  assert.equal(text.match(/openai_base_url/g)?.length, 1);
  assert.ok(text.includes("my-gateway.example"));
  codexOff(home);
  assert.equal(fs.readFileSync(config, "utf8"), 'openai_base_url = "https://my-gateway.example/v1"\n');
});

test("codex off clears the selection Codex made from our catalog, so Codex still starts", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-codex-dangling-"));
  const config = path.join(home, "config.toml");
  fs.writeFileSync(config, 'model_reasoning_effort = "medium"\nmodel = "claude-sonnet-5"\nmodel_provider = "clauderipple"\n\n[plugins]\nenabled = true\n');
  codexOn(18793, home);
  codexOff(home);
  assert.equal(fs.readFileSync(config, "utf8"), 'model_reasoning_effort = "medium"\n\n[plugins]\nenabled = true\n');
});

test("codex off keeps a model the user chose for someone else's provider", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-codex-theirs-"));
  const config = path.join(home, "config.toml");
  const theirs = 'model = "gpt-6-astra"\nmodel_provider = "openai"\n\n[plugins]\nenabled = true\n';
  fs.writeFileSync(config, theirs);
  codexOn(18793, home);
  codexOff(home);
  assert.equal(fs.readFileSync(config, "utf8"), theirs);
});

test("codex on without a Codex cache installs the provider only and keeps a user's own model_catalog_json", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-codex-nocache-"));
  const config = path.join(home, "config.toml");
  fs.writeFileSync(config, 'model_catalog_json = "/mine.json"\n');
  codexOn(18793, home, [{ id: "claude-sonnet-5", provider: "anthropic", effortLevels: [] }]);
  const text = fs.readFileSync(config, "utf8");
  assert.equal(text.split("model_catalog_json").length, 2);
  assert.ok(text.includes("[model_providers.clauderipple]"));
});

// A model OpenAI released after the router started stayed out of the Codex app, because our
// catalog was copied from Codex's cache only at router start (gpt-6.1-sol, 2026-09-30).
test("the catalog follows Codex's cache when Codex refreshes it", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-codex-follow-"));
  const cache = path.join(home, "models_cache.json");
  const write = (slugs: string[]): void => fs.writeFileSync(cache, JSON.stringify({ models: slugs.map((slug) => ({ slug, model_messages: { instructions_template: "T" } })) }));
  write(["gpt-5.5"]);
  const models = [{ id: "claude-sonnet-5", provider: "anthropic", effortLevels: ["medium"] }];
  codexOn(18793, home, models);
  const stop = followCodexCache(() => models, home, 20);
  try {
    await new Promise((r) => setTimeout(r, 60));
    write(["gpt-6.1-sol", "gpt-5.5"]);
    fs.utimesSync(cache, new Date(), new Date(Date.now() + 5000)); // an mtime change even on a coarse clock
    const catalog = path.join(home, "clauderipple-models.json");
    const slugs = (): unknown[] => (JSON.parse(fs.readFileSync(catalog, "utf8")) as { models: { slug: unknown }[] }).models.map((m) => m.slug);
    for (let i = 0; i < 100 && !slugs().includes("gpt-6.1-sol"); i++) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(slugs(), ["gpt-6.1-sol", "gpt-5.5", "claude-sonnet-5"]);
  } finally {
    stop();
  }
});
