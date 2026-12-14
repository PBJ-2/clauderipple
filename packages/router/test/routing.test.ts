import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULTS, type Config } from "../src/config.ts";
import { continuesTranslatedTurn, decide, declaredBy, markerOverride, qualifiedModel, requestKind, resolve, rewriteBody } from "../src/routing.ts";
import { injectBootstrap } from "../src/bootstrap.ts";
import { withAgentAliases } from "../src/agents.ts";

const cfg: Config = {
  ...DEFAULTS,
  providers: { chatgpt: { type: "anthropic-compatible", url: "http://127.0.0.1:8787" } },
  routes: {
    "claude-opus-4-8": { provider: "chatgpt", model: "gpt-6-astra" },
    "claude-opus-4-6": { provider: "chatgpt", model: "gpt-5.6-terra", effort: "high" },
  },
  direct: [{ prefix: "gpt-", provider: "chatgpt" }],
  aliases: { luna: "gpt-5.6-luna", sol: "gpt-5.6-sol" },
  cli: { extraModels: [{ model: "gpt-5.6-terra@high", name: "GPT-5.6 Terra" }], autoCompactWindow: 258400 },
};

const body = (text: string) => ({ messages: [{ role: "user", content: text }] });
const classifierSystem = "You are a security monitor for autonomous AI coding agents.\n\nEvaluate the action.";
const fetchText = "\nWeb page content:\n---\nNode.js 24 is current.\n---\n\nWhat is current?\n\nProvide a concise response based on the content above. Include relevant details, code examples, and documentation excerpts as needed.\n";

test("requestKind applies search, fetch, classifier, then turn precedence", () => {
  const search = {
    system: classifierSystem,
    tools: [{ type: "web_search_20250305", name: "web_search" }],
    messages: [{ role: "user", content: "Perform a web search for the query: Node.js 24" }],
  };
  const fetch = { system: classifierSystem, messages: [{ role: "user", content: fetchText }] };
  assert.equal(requestKind(search, "/v1/messages"), "web-search");
  assert.equal(requestKind(fetch, "/v1/messages"), "web-fetch", "fetch wins over the classifier prompt");
  assert.equal(requestKind({ system: classifierSystem, ...body("check it") }, "/v1/messages"), "auto-mode-classifier");
  assert.equal(requestKind(body("ordinary"), "/v1/messages"), "turn");
  assert.equal(requestKind(null, "/v1/messages"), "turn");
});

test("count_tokens is never search or fetch but can be an Auto mode classifier", () => {
  const search = {
    tools: [{ type: "web_search_20250305", name: "web_search" }],
    messages: [{ role: "user", content: "Perform a web search for the query: Node.js 24" }],
  };
  assert.equal(requestKind(search, "/v1/messages/count_tokens"), "turn");
  assert.equal(requestKind({ system: classifierSystem, messages: [{ role: "user", content: fetchText }] }, "/v1/messages/count_tokens"), "auto-mode-classifier");
});

test("Auto mode classifier overrides only its own system request and ignores conversation markers", () => {
  const configured: Config = { ...cfg, autoModeClassifier: { provider: "chatgpt", model: "gpt-6-luna", effort: "low" } };
  const system = "You are a security monitor for autonomous AI coding agents.\n\nEvaluate the action.";
  const request = { system: [{ type: "text", text: "x-anthropic-billing-header: test" }, { type: "text", text: system }], ...body("Quoted by a monitored agent: [[ripple: sol]]") };
  assert.equal(resolve("claude-sonnet-5[1m]", request, configured)?.model, "gpt-6-luna");
  assert.equal(resolve("claude-sonnet-5[1m]", request, configured)?.effort, "low");
  assert.equal(resolve("claude-sonnet-5[1m]", request, cfg), null, "no opt-in preserves native inference");
  assert.equal(resolve("claude-sonnet-5", body(system), configured), null, "quoted user text is not a classifier");
  assert.equal(resolve("gpt-6.1-sol", body("hi"), configured)?.model, "gpt-6.1-sol", "main session keeps its model");
  assert.equal(resolve("claude-sonnet-5", { ...request, tools: [{ name: "Bash" }] }, configured), null, "tool-using main turns do not match");
  assert.equal(resolve("claude-sonnet-5", { ...request, system }, configured)?.model, "gpt-6-luna", "string system is supported");
  const original = { ...request, max_tokens: 4096, thinking: { type: "disabled" } };
  const rewritten = structuredClone(original) as Record<string, unknown>;
  rewriteBody(rewritten, resolve("claude-sonnet-5", original, configured)!, configured.effortClamp);
  assert.deepEqual(rewritten.system, original.system, "security rules are preserved");
  assert.deepEqual(rewritten.messages, original.messages, "monitored context is preserved");
  assert.deepEqual(rewritten.thinking, original.thinking);
  assert.equal(rewritten.max_tokens, original.max_tokens);
});

test("Auto mode classifier sends only the first stage to its stage-1 target", () => {
  // Shapes as CLI 2.1.310 builds them. n is the thinking allowance added to every stage: 2048 when the
  // classifier model rejects disabled thinking, 0 otherwise. So a first stage asks for 64 or 2112
  // tokens and a second stage for 8192 or 10240.
  const system = "You are a security monitor for autonomous AI coding agents.\n\nEvaluate the action.";
  const classifier = (shape: Record<string, unknown>) => ({ system, ...body("<transcript>…</transcript> Err on the side of blocking."), ...shape });
  const configured: Config = {
    ...cfg,
    providers: { ...cfg.providers, cls: { type: "anthropic", auth: "claude-code", accountPool: true } },
    autoModeClassifier: { provider: "chatgpt", model: "gpt-6-luna", effort: "high", stage1: { provider: "cls", model: "claude-sonnet-5-5" } },
  };

  for (const n of [0, 2048]) {
    const stage1 = classifier({ max_tokens: 64 + n, stop_sequences: ["</block>"] });
    const stage2 = classifier({ max_tokens: 8192 + n });
    const fast = classifier({ max_tokens: 256 + n });
    const severity = classifier({ max_tokens: 64 + n, stop_sequences: ["</severity>"] });
    const first = resolve("claude-haiku-5-5", stage1, configured)!;
    assert.deepEqual([first.provider, first.model, first.effort], ["cls", "claude-sonnet-5-5", undefined], `first stage, n = ${n}`);
    assert.match(first.tag, /\(auto-mode classifier, stage 1\)$/);
    for (const [name, request] of [["second stage", stage2], ["fast mode, where yes blocks", fast], ["severity score", severity]] as const) {
      const r = resolve("claude-haiku-5-5", request, configured)!;
      assert.deepEqual([r.provider, r.model, r.effort], ["chatgpt", "gpt-6-luna", "high"], `${name}, n = ${n}`);
      assert.match(r.tag, /\(auto-mode classifier\)$/, name);
    }
  }
  // 8192 is a second stage's budget with no allowance, above every first stage 2.1.310 sends. A request
  // with `</block>` that asks for that much is not a shape this release builds, so it goes with the rest:
  // a first stage misread this way only takes longer, while a full verdict misread as a first stage
  // would land on the quick target.
  assert.equal(resolve("claude-haiku-5-5", classifier({ max_tokens: 8192, stop_sequences: ["</block>"] }), configured)!.model, "gpt-6-luna", "a second-stage budget never counts as a first stage");
  assert.equal(resolve("claude-haiku-5-5", classifier({ max_tokens: 64 + 8192, stop_sequences: ["</block>"] }), configured)!.model, "gpt-6-luna", "an allowance this large sends the first stage with the rest");
  assert.equal(resolve("claude-haiku-5-5", classifier({ max_tokens: 64, stop_sequences: ["</block>", "</reason>"] }), configured)!.model, "gpt-6-luna", "only the exact stop list matches");
  const stage1 = classifier({ max_tokens: 64, stop_sequences: ["</block>"] });
  assert.equal(resolve("claude-haiku-5-5", { ...stage1, tools: [{ name: "Bash" }] }, configured), null, "a tool-using turn is never a classifier");

  const single: Config = { ...configured, autoModeClassifier: { provider: "chatgpt", model: "gpt-6-luna", effort: "high" } };
  assert.equal(resolve("claude-haiku-5-5", stage1, single)!.model, "gpt-6-luna", "without stage1 both stages keep the main target");
});

test("each side of the Auto mode classifier is the operator's choice, ordinary routing included", () => {
  const system = "You are a security monitor for autonomous AI coding agents.";
  const stage1 = { system, ...body("x"), max_tokens: 64, stop_sequences: ["</block>"] };
  const stage2 = { system, ...body("x"), max_tokens: 8192 };
  const providers = { ...cfg.providers, cls: { type: "anthropic" as const, auth: "claude-code" as const, accountPool: true } };
  const target = (settings: NonNullable<Config["autoModeClassifier"]>, model: string, request: unknown) => {
    const r = resolve(model, request, { ...cfg, providers, autoModeClassifier: settings });
    return r ? `${r.provider}/${r.model}` : "ordinary";
  };

  // One model for both stages: no stage1 needed.
  const haiku = { provider: "cls", model: "claude-haiku-5-5" };
  assert.equal(target(haiku, "claude-sonnet-5", stage1), "cls/claude-haiku-5-5");
  assert.equal(target(haiku, "claude-sonnet-5", stage2), "cls/claude-haiku-5-5");

  // Only the first stage moves; the rest stays as the engine sent it, slot routes and all.
  const firstOnly = { stage1: { provider: "chatgpt", model: "gpt-6-luna" } };
  assert.equal(target(firstOnly, "claude-sonnet-5", stage1), "chatgpt/gpt-6-luna");
  assert.equal(target(firstOnly, "claude-sonnet-5", stage2), "ordinary");
  assert.equal(target(firstOnly, "claude-opus-4-8", stage2), "chatgpt/gpt-6-astra", "an ordinary slot route still applies");

  // Only the rest moves; the first stage is left native.
  const restOnly = { provider: "chatgpt", model: "gpt-6-luna", stage1: "native" as const };
  assert.equal(target(restOnly, "claude-sonnet-5", stage1), "ordinary");
  assert.equal(target(restOnly, "claude-sonnet-5", stage2), "chatgpt/gpt-6-luna");
});

test("unmapped claude model passes through", () => {
  assert.equal(resolve("claude-sonnet-4-6", body("hi"), cfg), null);
  assert.equal(resolve("claude-fable-5-1", body("hi"), cfg), null);
  assert.equal(resolve(undefined, body("hi"), cfg), null);
});

test("picker alias routes with route effort", () => {
  const r = resolve("claude-opus-4-6", body("hi"), cfg)!;
  assert.equal(r.provider, "chatgpt");
  assert.equal(r.model, "gpt-5.6-terra");
  assert.equal(r.effort, "high");
});

test("@effort suffix on an alias wins over route effort", () => {
  assert.equal(resolve("claude-opus-4-6@low", body("hi"), cfg)!.effort, "low");
});

test("direct prefix keeps model, parses @effort", () => {
  const r = resolve("gpt-5.6-sol@medium", body("hi"), cfg)!;
  assert.equal(r.model, "gpt-5.6-sol");
  assert.equal(r.effort, "medium");
});

test("regression: a Claude marker reaches an undeclared target through its direct prefix", () => {
  const configured: Config = { ...cfg, aliases: { sol: "gpt-6.1-sol" } };
  assert.deepEqual(resolve("claude-sonnet-5-5", body("[[ripple: sol@high]] do it"), configured), {
    provider: "chatgpt", model: "gpt-6.1-sol", effort: "high", effortFromMarker: true,
    tag: "claude-sonnet-5-5->gpt-6.1-sol (marker)", kind: "turn", asked: "claude-sonnet-5-5",
  });
});

// A thread `continue` carries no marker; the proxy repeats a thread's effort only when routing says
// the marker chose it. Equal values are no evidence: a slot ignores the marker (PR 180 review).
test("a route says when its effort is the marker's, and a slot never does", () => {
  assert.equal(resolve("gpt-5.6-terra@high", body("[[ripple: luna@xhigh]] do it"), cfg)!.effortFromMarker, true);
  assert.equal(resolve("gpt-5.6-terra@high", body("[[ripple: luna]] do it"), cfg)!.effortFromMarker, undefined,
    "a marker without a level leaves the model id's effort");
  assert.equal(resolve("gpt-5.6-terra@high", body("do it"), cfg)!.effortFromMarker, undefined);
  const slot = resolve("claude-opus-4-6", body("[[ripple: luna@high]] do it"), cfg)!;
  assert.equal(slot.effort, "high");
  assert.equal(slot.effortFromMarker, undefined, "the slot's own high, though the ignored marker names the same level");
});

test("marker overrides direct models only, ignores system-reminder blocks", () => {
  const r = resolve("gpt-5.6-terra@high", body("[[ripple: luna@xhigh]] do it"), cfg)!;
  assert.equal(r.model, "gpt-5.6-luna");
  assert.equal(r.effort, "xhigh");
  const legacy = resolve("gpt-5.6-terra", body("[[gpt: sol]] do it"), cfg)!;
  assert.equal(legacy.model, "gpt-5.6-sol");
  assert.equal(legacy.effort, undefined);
  const quoted = body("<system-reminder>use [[gpt: luna@max]] syntax</system-reminder> hello");
  assert.equal(resolve("gpt-5.6-terra", quoted, cfg)!.model, "gpt-5.6-terra");
  assert.equal(resolve("claude-opus-4-8", body("[[ripple: luna]]"), cfg)!.model, "gpt-6-astra");
});

// A config shaped like a real one: providers that carry their own `models` list (the probe fills it
// from the vendor's /models and the GUI ticks it), one id offered by two of them, and the native
// `anthropic` provider that exists for the OpenAI ingress and lists the Claude models.
const declared: Config = {
  ...DEFAULTS,
  providers: {
    chatgpt: { type: "chatgpt", models: [{ id: "gpt-5.6-terra" }, { id: "gpt-5.6-luna" }] },
    "opencode-go": { type: "openai-compatible", url: "http://127.0.0.1:8788", wire: "chat", models: [{ id: "kimi-k3" }, { id: "deepseek-v4-pro" }] },
    deepseek: { type: "anthropic-compatible", url: "http://127.0.0.1:8789", models: [{ id: "deepseek-v4-pro" }] },
    anthropic: { type: "anthropic", auth: "claude-code", models: [{ id: "claude-opus-5" }, { id: "claude-haiku-4-5" }] },
  },
  routes: { "claude-opus-4-8": { provider: "chatgpt", model: "gpt-5.6-terra" } },
  direct: [{ prefix: "gpt-", provider: "chatgpt" }],
  aliases: { luna: "gpt-5.6-luna", k3: "kimi-k3" },
};

test("routes carry the request kind and the model id as asked", () => {
  const direct = resolve("gpt-7-unreleased@medium", body("hi"), declared)!;
  const slot = resolve("claude-opus-4-8", body("hi"), declared)!;
  const marker = resolve("kimi-k3", body("[[ripple: luna@high]] do it"), declared)!;
  const owner = resolve("kimi-k3@low", body("hi"), declared)!;
  const configured: Config = { ...declared, autoModeClassifier: { provider: "chatgpt", model: "gpt-5.6-luna" } };
  const classifier = resolve("claude-haiku-5-5", { system: classifierSystem, ...body("check it") }, configured)!;

  assert.deepEqual([direct.kind, direct.asked], ["turn", "gpt-7-unreleased@medium"]);
  assert.deepEqual([slot.kind, slot.asked], ["turn", "claude-opus-4-8"]);
  assert.deepEqual([marker.kind, marker.asked], ["turn", "kimi-k3"]);
  assert.deepEqual([owner.kind, owner.asked], ["turn", "kimi-k3@low"]);
  assert.deepEqual([classifier.kind, classifier.asked], ["auto-mode-classifier", "claude-haiku-5-5"]);
});

test("a model only one provider carries routes there without a rule", () => {
  const r = resolve("kimi-k3", body("hi"), declared)!;
  assert.equal(r.provider, "opencode-go");
  assert.equal(r.model, "kimi-k3", "the model is not rewritten: the provider serves it under its own name");
  assert.equal(resolve("kimi-k3@low", body("hi"), declared)!.effort, "low");
});

test("a model two providers carry still needs the operator to say which", () => {
  assert.equal(resolve("deepseek-v4-pro", body("hi"), declared), null, "guessing would send traffic to a vendor nobody chose");
});

test("the native anthropic provider's models are not a routing target until its account pool is enabled", () => {
  // The §5 failure this protects: a slot pointed at an ingress-only provider made every Claude
  // request fail with 400. Auto-routing is safe only after the explicit account-pool opt-in.
  assert.equal(resolve("claude-opus-5", body("hi"), declared), null);
  assert.equal(resolve("claude-haiku-4-5-20251001", body("hi"), declared), null, "dated form too");
  const pooled: Config = {
    ...declared,
    providers: {
      ...declared.providers,
      anthropic: { type: "anthropic", auth: "claude-code", accountPool: true, models: [{ id: "claude-opus-5" }, { id: "claude-haiku-4-5" }] },
    },
  };
  assert.equal(resolve("claude-opus-5", body("hi"), pooled)?.provider, "anthropic");
  assert.equal(resolve("claude-haiku-4-5-20251001", body("hi"), pooled)?.provider, "anthropic");
});

test("a Claude API key serves only what names it, never a bare Claude id", () => {
  const keyed: Config = {
    ...declared,
    providers: {
      ...declared.providers,
      api: { type: "anthropic", auth: "api-key", apiKey: "k", models: [{ id: "claude-opus-5" }] },
    },
  };
  assert.equal(resolve("claude-opus-5", body("hi"), keyed), null, "the bare id stays on the app's own sign-in");
  const named = resolve("api:claude-opus-5", body("hi"), keyed)!;
  assert.equal(named.provider, "api");
  assert.equal(named.model, "claude-opus-5");
  const both: Config = { ...keyed, providers: { ...keyed.providers, anthropic: { type: "anthropic", auth: "claude-code", accountPool: true, models: [{ id: "claude-opus-5" }] } } };
  assert.equal(resolve("claude-opus-5", body("hi"), both)?.provider, "anthropic", "beside the account pool, the pool keeps the bare id");
});

test("the OpenAI API stands back from a model the ChatGPT plan also declares", () => {
  const openai: Config["providers"][string] = { type: "openai-compatible", url: "https://api.openai.com/v1", preset: "openai", wire: "responses", models: [{ id: "gpt-6.1-sol" }] };
  const plan: Config["providers"][string] = { type: "chatgpt", models: [{ id: "gpt-6.1-sol" }] };
  const base: Config = { ...DEFAULTS, routes: {}, direct: [], aliases: {}, providers: { chatgpt: plan, openai } };
  assert.equal(resolve("gpt-6.1-sol", body("hi"), base)?.provider, "chatgpt", "the plan keeps the bare id: the key would bill it");
  assert.equal(resolve("openai:gpt-6.1-sol", body("hi"), base)?.provider, "openai");
  const alone: Config = { ...base, providers: { openai } };
  assert.equal(resolve("gpt-6.1-sol", body("hi"), alone)?.provider, "openai", "with no plan declaring it, the key owns the bare id");
});

test("rules still win over what a provider declares", () => {
  // chatgpt carries gpt-5.6-terra AND a direct prefix rule covers it; the rule decides.
  assert.equal(resolve("gpt-5.6-terra", body("hi"), declared)!.provider, "chatgpt");
  assert.equal(resolve("claude-opus-4-8", body("hi"), declared)!.model, "gpt-5.6-terra", "a slot alias is still an alias");
  // A prefix rule reaches models no provider declares — that is why rules are not redundant.
  assert.equal(resolve("gpt-7-unreleased", body("hi"), declared)!.provider, "chatgpt");
});

test("an unknown model still passes through to Anthropic", () => {
  assert.equal(resolve("some-model-nobody-has", body("hi"), declared), null);
});

test("a marker on an auto-routed model picks the overridden model's own provider", () => {
  const r = resolve("kimi-k3", body("[[ripple: luna@high]] do it"), declared)!;
  assert.equal(r.model, "gpt-5.6-luna");
  assert.equal(r.provider, "chatgpt", "the override names the model, and the model names the provider");
  assert.equal(r.effort, "high");
});

test("marker only scans the first five user messages", () => {
  const msgs = { messages: Array.from({ length: 7 }, (_, i) => ({ role: "user", content: i === 6 ? "[[ripple: sol]]" : "x" })) };
  assert.equal(markerOverride(msgs, cfg.aliases), null);
});

test("decide scans each eligible user message only once, with or without a marker", () => {
  for (const markerAt of [0, 4, 5, -1]) {
    let reads = 0;
    const request = {
      messages: [
        { role: "assistant", content: "[[ripple: sol]] is quoted prose" },
        ...Array.from({ length: 7 }, (_, i) => ({
          role: "user",
          get content() {
            reads++;
            return i === markerAt ? "[[ripple: luna@high]] task" : "ordinary text";
          },
        })),
      ],
    };
    const decision = decide("gpt-5.6-sol@medium", request, cfg, "turn");
    const found = markerAt >= 0 && markerAt < 5;
    assert.equal(decision.route?.model, found ? "gpt-5.6-luna" : "gpt-5.6-sol");
    assert.equal(decision.route?.effort, found ? "high" : "medium");
    assert.equal(reads, found ? markerAt + 1 : 5, `one scan, marker at ${markerAt}`);
  }
});

test("marker alias effort is overridden by explicit marker effort, but not the requested effort", () => {
  const configured: Config = { ...cfg, aliases: { luna: "gpt-5.6-luna@low" } };
  for (const [text, effort] of [["[[ripple: luna]] task", "low"], ["[[ripple: luna@high]] task", "high"]]) {
    const request = body(text!);
    assert.deepEqual(markerOverride(request, configured.aliases), { model: "gpt-5.6-luna", effort });
    assert.equal(decide("gpt-5.6-sol@medium", request, configured, "turn").route?.effort, effort);
  }
});

test("a reused marker result preserves slot precedence and qualified account pins", () => {
  const configured: Config = {
    ...cfg,
    providers: {
      ...cfg.providers,
      anthropic: { type: "anthropic", auth: "claude-code", accountPool: true, models: [{ id: "claude-opus-5-5" }] },
    },
    aliases: { pinned: "anthropic#3f2a9c1b:claude-opus-5-5@low" },
  };
  const request = body("[[ripple: pinned@high]] task");
  const slot = decide("claude-opus-4-8", request, configured, "turn").route!;
  assert.deepEqual([slot.provider, slot.model, slot.accountPin, slot.effort], ["chatgpt", "gpt-6-astra", undefined, undefined]);
  for (const model of ["gpt-5.6-sol", "anthropic:claude-opus-5-5", "claude-sonnet-5-5"]) {
    const route = decide(model, request, configured, "turn").route!;
    assert.deepEqual([route.provider, route.model, route.accountPin, route.effort], ["anthropic", "claude-opus-5-5", "3f2a9c1b", "high"], model);
  }
});

test("rewriteBody sets model, effort and clamps ultra", () => {
  const j = rewriteBody({ model: "claude-opus-4-8", output_config: { effort: "ultra" } }, resolve("claude-opus-4-8", body("hi"), cfg)!, cfg.effortClamp);
  assert.equal(j.model, "gpt-6-astra");
  assert.deepEqual(j.output_config, { effort: "max" });
  const k = rewriteBody({ model: "x" }, { provider: "chatgpt", model: "m", effort: undefined, tag: "", kind: "turn", asked: "x" }, cfg.effortClamp);
  assert.equal("output_config" in k, false);
});

test("a mapping without effort keeps the app's effort through resolution and rewriting", () => {
  const request = { model: "claude-opus-4-8", ...body("hi"), output_config: { effort: "low" } };
  const route = resolve(request.model, request, cfg)!;
  assert.equal(route.effort, undefined);
  assert.deepEqual(rewriteBody(request, route, cfg.effortClamp).output_config, { effort: "low" });
  assert.equal(request.model, "gpt-6-astra");
});

test("a mapping with explicit effort replaces the app's effort", () => {
  const request = { model: "claude-opus-4-6", ...body("hi"), output_config: { effort: "low" } };
  const route = resolve(request.model, request, cfg)!;
  assert.equal(route.effort, "high");
  assert.deepEqual(rewriteBody(request, route, cfg.effortClamp).output_config, { effort: "high" });
});

// A pinned worker's model id names a stored Claude account on its provider half. Routing must strip
// it before anything is sent, and the request body must otherwise match an unpinned turn byte for byte.
test("a pinned account id routes to its provider and forwards the bare model", () => {
  const pinned: Config = {
    ...DEFAULTS,
    providers: { anthropic: { type: "anthropic", auth: "claude-code", accountPool: true, models: [{ id: "claude-opus-5-5", name: "Claude Opus 5.5" }] } },
    routes: {}, direct: [], aliases: {},
  };
  const r = resolve("anthropic#3f2a9c1b:claude-opus-5-5@high", {}, pinned)!;
  assert.deepEqual([r.provider, r.model, r.effort, r.accountPin], ["anthropic", "claude-opus-5-5", "high", "3f2a9c1b"]);
  assert.deepEqual(qualifiedModel("anthropic#3f2a9c1b:claude-opus-5-5", pinned), { provider: "anthropic", model: "claude-opus-5-5", accountPin: "3f2a9c1b" });
  assert.deepEqual(declaredBy("anthropic#3f2a9c1b:claude-opus-5-5", pinned), ["anthropic"]);
  const before = { model: "anthropic#3f2a9c1b:claude-opus-5-5", max_tokens: 8, messages: [{ role: "user", content: "hi" }] };
  const forwarded = JSON.parse(JSON.stringify({ ...before, model: "anthropic#3f2a9c1b:claude-opus-5-5@high" })) as Record<string, unknown>;
  rewriteBody(forwarded, r, pinned.effortClamp);
  const unpinned = JSON.parse(JSON.stringify({ ...before, model: "claude-opus-5-5@high" })) as Record<string, unknown>;
  rewriteBody(unpinned, resolve("claude-opus-5-5@high", {}, pinned)!, pinned.effortClamp);
  assert.equal(forwarded.model, "claude-opus-5-5", "the upstream sees the bare id");
  assert.deepEqual(forwarded, unpinned, "the forwarded body matches an unpinned turn byte for byte");
  // An unknown pin still routes: the account is looked up at send time and falls back there.
  assert.equal(resolve("anthropic#nosuch00:claude-opus-5-5", {}, pinned)?.accountPin, "nosuch00");
  assert.equal(resolve("anthropic#3f2a9c1b:claude-unknown", {}, pinned), null, "a provider that does not declare the model is no pin");
  // A marker naming the pinned worker resolves through its agent alias, pin included.
  const aliased: Config = { ...pinned, aliases: { "claude-opus-5-5-mambo20211": "anthropic#3f2a9c1b:claude-opus-5-5" } };
  const viaMarker = resolve("claude-opus-5-5", body("[[ripple: claude-opus-5-5-mambo20211@max]] task"), aliased)!;
  assert.deepEqual([viaMarker.provider, viaMarker.model, viaMarker.effort, viaMarker.accountPin], ["anthropic", "claude-opus-5-5", "max", "3f2a9c1b"]);
});

test("bootstrap advertises a pinned agent's model id so the CLI runs it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-pinned-bootstrap-"));
  try {
    fs.writeFileSync(path.join(dir, "opus-mambo.md"), "---\nname: opus-mambo\nmodel: anthropic#3f2a9c1b:claude-opus-5-5@high\n---\n");
    const pinned: Config = {
      ...DEFAULTS,
      providers: { anthropic: { type: "anthropic", auth: "claude-code", accountPool: true, models: [{ id: "claude-opus-5-5" }] } },
      routes: {}, direct: [], aliases: {}, cli: { ...DEFAULTS.cli, extraModels: [] },
    };
    const out = JSON.parse(injectBootstrap(Buffer.from("{}"), pinned, [dir]).toString()) as { additional_model_options: { model: string }[] };
    assert.deepEqual(out.additional_model_options.map((m) => m.model), ["anthropic#3f2a9c1b:claude-opus-5-5@high"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("bootstrap injection adds CLI models and compaction windows", () => {
  const out = JSON.parse(injectBootstrap(Buffer.from(JSON.stringify({ additional_model_options: [{ model: "a", name: "A" }], auto_compact_windows: { a: 1 } })), cfg, []).toString());
  assert.equal(out.additional_model_options.length, 2);
  assert.equal(out.auto_compact_windows["gpt-5.6-terra@high"], 258400);
  assert.equal(out.auto_compact_windows["claude-opus-4-8"], 258400);
  assert.equal(out.auto_compact_windows.a, 1);
  const raw = Buffer.from("not json");
  assert.equal(injectBootstrap(raw, cfg), raw);
});

test("bootstrap supplies missing descriptions without changing existing options or config", () => {
  const configured: Config = {
    ...cfg,
    cli: {
      extraModels: [
        { model: "gpt-default", name: "Default description", contextWindow: 400_000 },
        { model: "gpt-described", name: "Display name", description: "Explicit description" },
        { model: "gpt-empty", name: "Empty description", description: "" },
      ],
    },
  };
  const before = structuredClone(configured);
  const existing = [{ model: "native", name: "Native", description: "Upstream description", disabled_reason: "Unavailable" }];
  const out = JSON.parse(injectBootstrap(Buffer.from(JSON.stringify({ additional_model_options: existing })), configured, []).toString());
  assert.deepEqual(out.additional_model_options, [
    ...existing,
    { model: "gpt-default", name: "Default description", contextWindow: 400_000, description: "Default description" },
    { model: "gpt-described", name: "Display name", description: "Explicit description" },
    { model: "gpt-empty", name: "Empty description", description: "" },
  ]);
  assert.equal(out.auto_compact_windows["gpt-default"], 400_000);
  assert.deepEqual(configured, before, "bootstrap normalization does not mutate the config");
});

test("each routed model and slot keeps its own compaction window; the global value is only the fallback", () => {
  const perModel: Config = {
    ...cfg,
    routes: {
      "claude-opus-4-8": { provider: "chatgpt", model: "gpt-6-astra", contextWindow: 1_000_000 },
      "claude-opus-4-6": { provider: "chatgpt", model: "gpt-5.6-terra", effort: "high" },
    },
    cli: { extraModels: [{ model: "gpt-5.6-terra@high", name: "GPT-5.6 Terra", contextWindow: 400_000 }, { model: "gpt-6-astra@high", name: "GPT-6 Astra" }], autoCompactWindow: 258400 },
  };
  const out = JSON.parse(injectBootstrap(Buffer.from(JSON.stringify({})), perModel, []).toString());
  assert.equal(out.auto_compact_windows["gpt-5.6-terra@high"], 400_000);
  assert.equal(out.auto_compact_windows["gpt-6-astra@high"], 258400, "no own window → global fallback");
  assert.equal(out.auto_compact_windows["claude-opus-4-8"], 1_000_000, "slot carries its own");
  assert.equal(out.auto_compact_windows["claude-opus-4-6"], 400_000, "slot follows its target's known window before the global fallback");
});

test("a picker model with no window of its own takes its provider's before the global fallback", () => {
  const fromProvider: Config = {
    ...cfg,
    routes: {},
    providers: { ...cfg.providers, go: { type: "openai-compatible", url: "https://example.test/v1", models: [{ id: "minimax-m3.1-flash-free", contextWindow: 1_000_000 }] } },
    cli: { extraModels: [{ model: "minimax-m3.1-flash-free", name: "MiniMax" }, { model: "gpt-6-astra@high", name: "GPT-6 Astra" }], autoCompactWindow: 258400 },
  };
  const out = JSON.parse(injectBootstrap(Buffer.from(JSON.stringify({})), fromProvider, []).toString());
  assert.equal(out.auto_compact_windows["minimax-m3.1-flash-free"], 1_000_000, "the provider declared 1M");
  assert.equal(out.auto_compact_windows["gpt-6-astra@high"], 258400, "nobody declared one → global fallback");
});

test("a per-model window applies even with no global autoCompactWindow", () => {
  const noGlobal: Config = {
    ...cfg,
    routes: { "claude-opus-4-8": { provider: "chatgpt", model: "gpt-6-astra" } },
    cli: { extraModels: [{ model: "gpt-5.6-terra@high", name: "GPT-5.6 Terra", contextWindow: 400_000 }] },
  };
  const out = JSON.parse(injectBootstrap(Buffer.from(JSON.stringify({})), noGlobal, []).toString());
  assert.equal(out.auto_compact_windows["gpt-5.6-terra@high"], 400_000);
  assert.equal("claude-opus-4-8" in out.auto_compact_windows, false, "nothing to say about it → say nothing");
});

test("thread: continue is refused with the CLI's error code, create is stripped", async () => {
  const { threadDecision, stripThreadFields, THREAD_UNSUPPORTED } = await import("../src/routing.ts");
  assert.equal(threadDecision({ thread: { type: "continue", previous_message_id: "msg_1" } }), "refuse");
  assert.equal(threadDecision({ thread: { type: "create" } }), "strip");
  assert.equal(threadDecision({}), "none");
  const j: Record<string, unknown> = { thread: { type: "create" }, diagnostics: { previous_message_id: null }, model: "x" };
  stripThreadFields(j);
  assert.deepEqual(j, { model: "x" });
  assert.equal((THREAD_UNSUPPORTED.error as { details: { error_code: string } }).details.error_code, "thread_unsupported_request");
});

test("bootstrap injects agent-file model ids (with @effort) when their base is routable", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { injectBootstrap } = await import("../src/bootstrap.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-agents-"));
  fs.writeFileSync(path.join(dir, "gpt.md"), "---\nname: gpt\nmodel: gpt-5.6-terra@high\n---\n");
  fs.writeFileSync(path.join(dir, "other.md"), "---\nname: o\nmodel: sonnet\n---\n");
  const cfg = { ...DEFAULTS, providers: {}, routes: {}, aliases: {}, direct: [{ prefix: "gpt-", provider: "chatgpt" }], cli: { extraModels: [{ model: "gpt-5.6-terra", name: "GPT-5.6 Terra" }] } } as unknown as Config;
  const out = JSON.parse(injectBootstrap(Buffer.from("{}"), cfg, [dir]).toString()) as { additional_model_options: { model: string; name: string; description: string }[] };
  assert.deepEqual(out.additional_model_options.map((m) => m.model), ["gpt-5.6-terra", "gpt-5.6-terra@high"]);
  assert.equal(out.additional_model_options[1]!.name, "GPT-5.6 Terra · high");
  assert.deepEqual(out.additional_model_options.map((m) => m.description), ["GPT-5.6 Terra", "GPT-5.6 Terra · high"]);
});

test("a dated model id matches its undated mapping", () => {
  const dated: Config = { ...cfg, routes: { ...cfg.routes, "claude-haiku-4-5": { provider: "chatgpt", model: "gpt-5.6-terra" } } };
  // The app sends Haiku with a date suffix but the GUI only offers the undated id.
  const r = resolve("claude-haiku-4-5-20251001", body("hi"), dated)!;
  assert.equal(r.model, "gpt-5.6-terra");
  // An exact key still wins, and a bare date-shaped tail is not invented out of nothing.
  assert.equal(resolve("claude-sonnet-4-6-20250101", body("hi"), dated), null);
});

test("a rule naming a native anthropic provider is ignored, not routed", () => {
  const native: Config = {
    ...cfg,
    providers: { ...cfg.providers, native: { type: "anthropic", auth: "claude-code" } },
    routes: { "claude-opus-5": { provider: "native", model: "claude-opus-5" } },
    direct: [{ prefix: "claude-haiku", provider: "native" }],
  };
  assert.equal(resolve("claude-opus-5", body("hi"), native), null);
  assert.equal(resolve("claude-haiku-4-5-20251001", body("hi"), native), null);
});

test("an ignored direct rule does not fall through to a mapping", () => {
  // The direct rule still decides; it is simply unusable, so the request passes through. Falling
  // back to `routes` would send a model the user pointed elsewhere to a translating provider.
  const native: Config = {
    ...cfg,
    providers: { ...cfg.providers, native: { type: "anthropic", auth: "claude-code" } },
    routes: { "claude-haiku-4-5": { provider: "chatgpt", model: "gpt-5.6-terra" } },
    direct: [{ prefix: "claude-haiku-", provider: "native" }],
  };
  assert.equal(resolve("claude-haiku-4-5-20251001", body("hi"), native), null);
});

// ---- agent-derived aliases and the refusal reason ------------------------------------

test("a marker naming an agent file resolves through the derived alias", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-routing-agents-"));
  // An agent file named `deepseek`, whose model one provider declares. Before the derivation this
  // exact shape resolved to the literal id "deepseek", which no provider declared → PASS → 404.
  fs.writeFileSync(path.join(dir, "deepseek.md"), "---\nname: deepseek\nmodel: deepseek-v4-pro@medium\n---\n");
  const cfg = withAgentAliases(declared, dir);
  assert.equal(cfg.aliases.deepseek, "deepseek-v4-pro");

  // The marker now resolves to a real id. `deepseek-v4-pro` is offered by two providers in
  // `declared`, so it is still ambiguous — the alias resolves, and the ambiguity is what stops it.
  const reason = decide("vendor-model", body("[[ripple: deepseek@high]] do it"), cfg, "turn").refusal;
  assert.equal(reason, '"deepseek-v4-pro" is declared by two providers (opencode-go, deepseek); use "opencode-go:deepseek-v4-pro" or "deepseek:deepseek-v4-pro", or add a route or direct rule');
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test("a marker naming an agent file routes when exactly one provider declares its model", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-routing-agents2-"));
  fs.writeFileSync(path.join(dir, "kimi.md"), "---\nname: kimi\nmodel: kimi-k3@low\n---\n");
  const cfg = withAgentAliases(declared, dir);
  const r = resolve("some-unknown-model", body("[[ripple: kimi@high]] do it"), cfg)!;
  assert.equal(r.provider, "opencode-go");
  assert.equal(r.model, "kimi-k3");
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test("decide: marker alias that resolves to an undeclared model", () => {
  const cfg: Config = { ...declared, aliases: { ...declared.aliases, deepseek: "deepseek-v4-pro" } };
  // Two providers declare it → the ambiguity message, not the "undeclared" one.
  assert.equal(decide("whatever", body("[[ripple: deepseek@high]]"), cfg, "turn").refusal,
    '"deepseek-v4-pro" is declared by two providers (opencode-go, deepseek); use "opencode-go:deepseek-v4-pro" or "deepseek:deepseek-v4-pro", or add a route or direct rule');
  // An alias pointing at a model nobody has.
  const ghost: Config = { ...declared, aliases: { ...declared.aliases, ghost: "no-such-model" } };
  assert.equal(decide("whatever", body("[[ripple: ghost]]"), ghost, "turn").refusal,
    'marker alias "ghost" resolves to "no-such-model", which no provider declares');
});

test("decide: a marker name that is neither alias nor agent", () => {
  assert.equal(decide("whatever", body("[[ripple: nobody@high]]"), declared, "turn").refusal,
    'marker alias "nobody" is not an alias and not an agent name');
});

test("decide: two providers declare the named model", () => {
  assert.equal(decide("deepseek-v4-pro", body("hi"), declared, "turn").refusal,
    '"deepseek-v4-pro" is declared by two providers (opencode-go, deepseek); use "opencode-go:deepseek-v4-pro" or "deepseek:deepseek-v4-pro", or add a route or direct rule');
});

test("decide: no provider declares it, and an ingress-only provider is named", () => {
  assert.equal(decide("some-model-nobody-has", body("hi"), declared, "turn").refusal, 'no provider declares "some-model-nobody-has"');
  // A model only the native anthropic provider lists: the provider is named, not the model.
  const onlyNative: Config = {
    ...DEFAULTS,
    providers: { anthropic: { type: "anthropic", auth: "claude-code", models: [{ id: "claude-haiku-4-5" }] } },
    routes: {}, direct: [], aliases: {},
  };
  assert.equal(decide("claude-haiku-4-5", body("hi"), onlyNative, "turn").refusal, null, "a claude-* id is never a refusal");
  const nonClaudeNative: Config = {
    ...DEFAULTS,
    providers: { anthropic: { type: "anthropic", auth: "claude-code", models: [{ id: "vendor-model" }] } },
    routes: {}, direct: [], aliases: {},
  };
  assert.equal(decide("vendor-model", body("hi"), nonClaudeNative, "turn").refusal, 'provider "anthropic" is ingress-only');
});

test("decide refusal is null for a routable model, a rule, and every claude-* id", () => {
  assert.equal(decide("kimi-k3", body("hi"), declared, "turn").refusal, null, "routable");
  assert.equal(decide("gpt-7-unreleased", body("hi"), declared, "turn").refusal, null, "a direct rule decides");
  assert.equal(decide("claude-opus-5", body("hi"), declared, "turn").refusal, null);
  assert.equal(resolve("claude-opus-5", body("hi"), declared), null, "and resolve agrees it is unrouted");
  assert.equal(decide(undefined, body("hi"), declared, "turn").refusal, null);
});

// 2026-09-20: a GPT-6 Astra session (prefix rule → chatgpt) delegated to `muse`; the marker changed
// the model but the provider stayed `chatgpt`, which answered 400 "muse … is not supported". And the
// marker it acted on was a quote inside a compaction summary, not a task prompt.
test("a marker's model takes its own provider, even under a prefix rule on the session model", () => {
  const cfg2: Config = {
    ...DEFAULTS,
    providers: {
      chatgpt: { type: "chatgpt", models: [{ id: "gpt-6-astra" }] },
      opencode: { type: "openai-compatible", url: "http://x", models: [{ id: "muse-spark-1.3-contributor" }] },
    },
    routes: {},
    direct: [{ prefix: "gpt-", provider: "chatgpt" }],
    aliases: { muse: "muse-spark-1.3-contributor" },
  };
  const r = resolve("gpt-6-astra", body("[[ripple: muse@high]]\n\nbuild it"), cfg2)!;
  assert.equal(r.provider, "opencode");
  assert.equal(r.model, "muse-spark-1.3-contributor");
  assert.equal(r.effort, "high");
  assert.equal(r.tag, "gpt-6-astra->muse-spark-1.3-contributor (marker)", "the log says a marker decided (issue #13)");
  // A marker naming a gpt-* model still goes to the prefix rule's provider.
  assert.equal(resolve("gpt-6-astra", body("[[ripple: gpt-5.6-sol@low]] x"), cfg2)!.provider, "chatgpt");
  // A marker to a model nobody declares is a refusal, with the reason, not a 400 from ChatGPT.
  assert.equal(resolve("gpt-6-astra", body("[[ripple: ghost@high]] x"), cfg2), null);
  assert.equal(decide("gpt-6-astra", body("[[ripple: ghost@high]] x"), cfg2, "turn").refusal,
    'marker alias "ghost" is not an alias and not an agent name');
  // …but without a marker a prefix rule is never second-guessed here.
  assert.equal(decide("gpt-6-astra", body("x"), cfg2, "turn").refusal, null);
});

test("an ignored prefix rule still explains a marker that nothing can take", () => {
  // A prefix rule naming an ingress-only provider is ignored, and the request passes through. A marker
  // naming another model, with no prefix rule of its own, is refused by name when no provider takes
  // it, as it was before the rules and their reasons became one pass.
  const native: Config = {
    ...cfg,
    providers: { anthropic: { type: "anthropic", auth: "claude-code" }, chatgpt: { type: "anthropic-compatible", url: "http://127.0.0.1:8787", models: [{ id: "kimi-k3" }] } },
    direct: [{ prefix: "vendor-", provider: "anthropic" }],
  };
  assert.equal(decide("vendor-model", body("x"), native, "turn").refusal, null, "no marker: pass through");
  assert.equal(decide("vendor-model", body("[[ripple: ghost]] x"), native, "turn").refusal, 'marker alias "ghost" is not an alias and not an agent name');
  assert.equal(decide("vendor-model", body("[[ripple: kimi-k3]] x"), native, "turn").refusal, null, "a declared marker model is not refused");
  assert.equal(decide("vendor-model", body("[[ripple: vendor-other]] x"), native, "turn").refusal, null, "a marker model under a prefix rule is not second-guessed");
});

test("a marker counts only at the top of a user message; a quoted one is prose", () => {
  const summary = "This session is being continued from a previous conversation.\n\nSummary: the user ran " +
    "[[ripple: muse@high]] to build the intro page …";
  assert.equal(markerOverride(body(summary), cfg.aliases), null);
  assert.equal(resolve("gpt-6-astra", body(summary), cfg)!.model, "gpt-6-astra");
  assert.equal(markerOverride(body("  \n[[ripple: luna@low]]\n\ntask"), cfg.aliases)?.model, "gpt-5.6-luna", "leading whitespace is fine");
  assert.equal(markerOverride(body("<system-reminder>x</system-reminder>[[ripple: luna]] task"), cfg.aliases)?.model, "gpt-5.6-luna", "a stripped reminder does not push it off the top");
});

// The frame as CLI 2.1.308 sent it to a Workflow agent on 2026-10-22 (relayed request shortened).
test("a Workflow agent's marker is the top of the script's text, under the harness frame", () => {
  const request = "[Workflow harness — user request] The harness relays, verbatim and indented below, the user request that triggered this workflow run. …\n  병렬로 여러개 돌려서 나눠서 시켜";
  const task = "[Workflow harness — computed task] The task text below was computed at runtime by a workflow script. … The computed task text follows:\n  [[ripple: luna@high]]\n  역할: 한국어 교정자.";
  const two = { messages: [{ role: "user", content: request }, { role: "user", content: task }] };
  assert.deepEqual(markerOverride(two, cfg.aliases), { model: "gpt-5.6-luna", effort: "high" });
  const merged = { messages: [{ role: "user", content: [{ type: "text", text: request }, { type: "text", text: task }] }] };
  assert.deepEqual(markerOverride(merged, cfg.aliases), { model: "gpt-5.6-luna", effort: "high" }, "the two turns sent as one message");
  assert.equal(resolve("claude-opus-5-5", two, declared)?.model, "gpt-5.6-luna");
  const quoted = task.replace("[[ripple: luna@high]]\n  역할", "역할: [[ripple: luna@high]]");
  assert.equal(markerOverride(body(quoted), cfg.aliases), null, "inside the script's text, below its top, it is prose");
  assert.equal(markerOverride(body(`Summary: …\n${task}`), cfg.aliases), null, "a frame quoted below the top is not a frame");
});

// A workflow worker's continue carries no marker; when the turn before it was translated, Anthropic
// has no such thread (404 on every turn, 2026-10-23), so it is recognised by the id we minted.
test("a continue of a turn this router minted is recognised; Anthropic's own ids and creates are not", () => {
  assert.equal(continuesTranslatedTurn({ thread: { type: "continue", previous_message_id: "msg_8f46eee3c1a01d63c54f683e" } }), true);
  assert.equal(continuesTranslatedTurn({ thread: { type: "continue", previous_message_id: "msg_011CgJN1qQSD73cvPhge2Cri" } }), false);
  assert.equal(continuesTranslatedTurn({ thread: { type: "create" } }), false);
  assert.equal(continuesTranslatedTurn({}), false);
});

// A pool's `models` list is a snapshot, so a Claude id it does not list (unticked, or released after
// the provider was saved) used to go out on the app's own login with no rotation (§5, 2026-11-14).
// Only the proxy asks for the pool (`decide`'s last argument); every other caller keeps "declared".
test("a bare Claude id nothing routes belongs to the account pool, for a live request only", () => {
  const pool: Config["providers"][string] = { type: "anthropic", auth: "claude-code", accountPool: true, models: [{ id: "claude-opus-5" }] };
  const withPool: Config = { ...DEFAULTS, providers: { pool, deepseek: { type: "anthropic-compatible", url: "http://127.0.0.1:8789", models: [{ id: "deepseek-v4-pro" }] } } };
  const live = (model: string, config: Config, request: unknown = body("hi")) => decide(model, request, config, "turn", true);

  const unticked = live("claude-sonnet-5-5@high", withPool).route!;
  assert.deepEqual([unticked.provider, unticked.model, unticked.effort, unticked.tag], ["pool", "claude-sonnet-5-5", "high", "claude-sonnet-5-5@high->claude-sonnet-5-5"]);
  assert.equal(live("claude-opus-5", withPool).route!.provider, "pool", "a declared id still routes there");
  assert.equal(resolve("claude-sonnet-5-5", body("hi"), withPool), null, "pickers, scores and the OpenAI ingress keep asking what is declared");
  assert.equal(decide("claude-sonnet-5-5", body("hi"), withPool, "turn").route, null);

  assert.equal(live("claude-sonnet-5-5", { ...withPool, providers: { ...withPool.providers, other: { type: "anthropic-compatible", url: "http://127.0.0.1:8790", models: [{ id: "claude-sonnet-5-5" }] } } }).route!.provider, "other", "a third party that alone declares it keeps it");
  const twice: Config = { ...withPool, providers: { ...withPool.providers, pool: { ...pool, models: [{ id: "claude-opus-5" }, { id: "claude-sonnet-5-5" }] }, other: { type: "anthropic-compatible", url: "http://127.0.0.1:8790", models: [{ id: "claude-opus-5" }, { id: "claude-sonnet-5-5" }] } } };
  assert.equal(live("claude-sonnet-5-5", twice).route!.provider, "pool", "an id a third party also declares is not left on the app's login");
  assert.equal(live("claude-opus-5", twice).route!.provider, "pool");
  assert.equal(live("claude-opus-5", { ...twice, providers: { pool: { ...pool, models: [] }, other: twice.providers.other! } }).route!.provider, "other", "one routable owner keeps it");

  const ingress: Config = { ...DEFAULTS, providers: { pool: { ...pool, models: [] }, native: { type: "anthropic", auth: "claude-code", models: [{ id: "claude-sonnet-5-5" }] } } };
  assert.equal(live("claude-sonnet-5-5", ingress).route!.provider, "pool", "an ingress-only owner does not keep it from the pool");

  const first: Config = { ...DEFAULTS, providers: { second: { ...pool, models: [] }, third: { ...pool, models: [] } } };
  assert.equal(live("claude-sonnet-5-5", first).route!.provider, "second", "several pools: the first in config order");
});

test("a bare Claude id stays un-routed without a pool, and never goes to a metered key", () => {
  const rotationOff: Config = { ...DEFAULTS, providers: { native: { type: "anthropic", auth: "claude-code", models: [{ id: "claude-opus-5" }] } } };
  assert.deepEqual(decide("claude-opus-5", body("hi"), rotationOff, "turn", true), { route: null, refusal: null });
  assert.deepEqual(decide("claude-sonnet-5-5", body("hi"), rotationOff, "turn", true), { route: null, refusal: null });
  const metered: Config = { ...DEFAULTS, providers: { key: { type: "anthropic", auth: "api-key", apiKey: "sk-test", models: [{ id: "claude-opus-5" }] } as Config["providers"][string] } };
  assert.deepEqual(decide("claude-opus-5", body("hi"), metered, "turn", true), { route: null, refusal: null });
  assert.deepEqual(decide("claude-sonnet-5-5", body("hi"), metered, "turn", true), { route: null, refusal: null });
});

test("the pool does not take what a rule, a slot or a provider prefix already decided", () => {
  const pool: Config["providers"][string] = { type: "anthropic", auth: "claude-code", accountPool: true };
  const withRules: Config = {
    ...DEFAULTS,
    providers: { pool, chatgpt: { type: "chatgpt", models: [{ id: "gpt-5.6-terra" }] } },
    routes: { "claude-opus-4-8": { provider: "chatgpt", model: "gpt-5.6-terra" } },
    direct: [{ prefix: "gpt-", provider: "chatgpt" }],
  };
  assert.equal(decide("claude-opus-4-8", body("hi"), withRules, "turn", true).route!.provider, "chatgpt");
  assert.equal(decide("gpt-9", body("hi"), withRules, "turn", true).route!.provider, "chatgpt");
  assert.deepEqual(decide("mystery-model", body("hi"), withRules, "turn", true), { route: null, refusal: 'no provider declares "mystery-model"' });
  const marked = decide("claude-opus-5", body("[[ripple: claude-sonnet-5-5@low]] go"), withRules, "turn", true).route!;
  assert.deepEqual([marked.provider, marked.model, marked.effort], ["pool", "claude-sonnet-5-5", "low"], "a Claude worker's marker target goes to the pool too");
  const unresolved = decide("claude-opus-5", body("[[ripple: standard]] go"), withRules, "turn", true).route!;
  assert.deepEqual([unresolved.provider, unresolved.model], ["pool", "claude-opus-5"], "a delegation marker no model answers leaves the Claude model as it was, now on the pool");
});
