import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULTS, type Config } from "../src/config.ts";
import { effortLevelsForModel } from "../src/admin.ts";
import { injectPickerModels, resolvedModelWindow } from "../src/picker.ts";
import { contextWindowSnapshot } from "../src/context-windows.ts";
import { decide, declaredBy, isSmallFastSideRequest, qualifiedModel, resolve, requestKind } from "../src/routing.ts";
import { modelBase, splitModelEffort } from "../src/targets.ts";

// A gateway such as magpie names a model's context variant with `@`: `cursor/claude-sonnet-5-5@1m`.
// The router already reads `@` as `<model>@<effort>`, so a declared id that carries its own `@`
// was cut in two and the model half is declared by nobody ("no provider declares ...").
const cfg: Config = {
  ...DEFAULTS, direct: [], routes: {}, aliases: {},
  providers: {
    magpie: {
      type: "anthropic-compatible",
      url: "http://127.0.0.1:3425",
      models: [
        { id: "cursor/claude-sonnet-5-5@1m" },
        { id: "cursor/claude-sonnet-5-5@300k" },
        { id: "cursor/claude-opus-5-5@300k" },
        { id: "cursor/composer-2.5" },
        { id: "plain-model" },
        { id: "odd@high" },
      ],
    },
    other: { type: "anthropic-compatible", url: "http://127.0.0.1:9", models: [{ id: "dup@1m" }] },
    third: { type: "anthropic-compatible", url: "http://127.0.0.1:10", models: [{ id: "dup@1m" }] },
  },
};

test("a declared id that contains @ is the model, not model plus effort", () => {
  assert.deepEqual(splitModelEffort("cursor/claude-sonnet-5-5@1m", cfg), { base: "cursor/claude-sonnet-5-5@1m", effort: undefined });
  const route = resolve("cursor/claude-sonnet-5-5@1m", {}, cfg)!;
  assert.equal(route.provider, "magpie");
  assert.equal(route.model, "cursor/claude-sonnet-5-5@1m");
  assert.equal(route.effort, undefined);
  assert.equal(decide("cursor/claude-sonnet-5-5@1m", {}, cfg, "turn").refusal, null);
});

test("an effort after a declared @ id is split off at the last @", () => {
  assert.deepEqual(splitModelEffort("cursor/claude-sonnet-5-5@1m@high", cfg), { base: "cursor/claude-sonnet-5-5@1m", effort: "high" });
  const route = resolve("cursor/claude-sonnet-5-5@1m@high", {}, cfg)!;
  assert.deepEqual([route.provider, route.model, route.effort], ["magpie", "cursor/claude-sonnet-5-5@1m", "high"]);
});

test("ids without @ and plain model@effort keep their meaning", () => {
  assert.deepEqual(splitModelEffort("plain-model", cfg), { base: "plain-model", effort: undefined });
  assert.deepEqual(splitModelEffort("plain-model@high", cfg), { base: "plain-model", effort: "high" });
  const route = resolve("plain-model@high", {}, cfg)!;
  assert.deepEqual([route.provider, route.model, route.effort], ["magpie", "plain-model", "high"]);
  const bare = resolve("cursor/composer-2.5", {}, cfg)!;
  assert.deepEqual([bare.provider, bare.model, bare.effort], ["magpie", "cursor/composer-2.5", undefined]);
});

test("an id declared with a trailing effort-like word wins whole", () => {
  assert.deepEqual(splitModelEffort("odd@high", cfg), { base: "odd@high", effort: undefined });
  assert.equal(resolve("odd@high", {}, cfg)?.model, "odd@high");
});

test("an undeclared id still splits at the first @ as before", () => {
  assert.deepEqual(splitModelEffort("nobody@high", cfg), { base: "nobody", effort: "high" });
  assert.deepEqual(splitModelEffort("nobody@1m@high", cfg), { base: "nobody", effort: "1m@high" });
  assert.equal(resolve("nobody@high", {}, cfg), null);
  assert.match(decide("nobody@high", {}, cfg, "turn").refusal ?? "", /no provider declares "nobody"/);
});

test("a provider-qualified @ id selects its declaration", () => {
  const q = qualifiedModel("magpie:cursor/claude-sonnet-5-5@1m", cfg);
  assert.deepEqual(q, { provider: "magpie", model: "cursor/claude-sonnet-5-5@1m" });
  assert.deepEqual(declaredBy("magpie:cursor/claude-sonnet-5-5@1m", cfg), ["magpie"]);
  const route = resolve("magpie:cursor/claude-sonnet-5-5@1m@high", {}, cfg)!;
  assert.deepEqual([route.provider, route.model, route.effort], ["magpie", "cursor/claude-sonnet-5-5@1m", "high"]);
});

test("an @ id two providers declare is still refused as ambiguous", () => {
  assert.match(decide("dup@1m", {}, cfg, "turn").refusal ?? "", /declared by two providers/);
});

test("modelBase gives the declared id, effort removed", () => {
  assert.equal(modelBase("cursor/claude-opus-5-5@300k@max", cfg), "cursor/claude-opus-5-5@300k");
  assert.equal(modelBase("cursor/claude-opus-5-5@300k", cfg), "cursor/claude-opus-5-5@300k");
  assert.equal(modelBase("plain-model@low", cfg), "plain-model");
});

test("a marker alias may point at an @ id", () => {
  const withAlias: Config = { ...cfg, aliases: { sonnet15: "cursor/claude-sonnet-5-5@1m" } };
  const route = resolve("plain-model", { messages: [{ role: "user", content: "[[ripple: sonnet15]] hi" }] }, withAlias)!;
  assert.deepEqual([route.provider, route.model, route.effort], ["magpie", "cursor/claude-sonnet-5-5@1m", undefined]);
  const high = resolve("plain-model", { messages: [{ role: "user", content: "[[ripple: sonnet15@high]] hi" }] }, withAlias)!;
  assert.deepEqual([high.model, high.effort], ["cursor/claude-sonnet-5-5@1m", "high"]);
});

test("the smallFast side-request check tells two context variants apart", () => {
  const side: Config = { ...cfg, cli: { ...cfg.cli, models: { smallFast: "cursor/claude-sonnet-5-5@1m" } } };
  const json = { messages: [{ role: "user", content: "title" }] };
  const kind = requestKind(json, "/v1/messages");
  assert.equal(isSmallFastSideRequest(side, "cursor/claude-sonnet-5-5@1m", json, kind, undefined, false), true);
  assert.equal(isSmallFastSideRequest(side, "cursor/claude-sonnet-5-5@300k", json, kind, undefined, false), false);
});

test("a declared @ id keeps its own effort ladder", () => {
  const withLadder: Config = {
    ...cfg,
    providers: {
      ...cfg.providers,
      magpie: {
        ...cfg.providers.magpie!,
        models: [
          { id: "cursor/claude-sonnet-5-5@1m", effortLevels: ["low", "medium", "high", "xhigh", "max"] },
          { id: "plain-model", effortLevels: ["low", "high"] },
          { id: "cursor/composer-2.5", effortLevels: [] },
        ],
      },
    },
  };
  assert.deepEqual(effortLevelsForModel(withLadder, "cursor/claude-sonnet-5-5@1m"), ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(effortLevelsForModel(withLadder, "cursor/claude-sonnet-5-5@1m@high"), ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(effortLevelsForModel(withLadder, "plain-model@high"), ["low", "high"]);
  assert.deepEqual(effortLevelsForModel(withLadder, "cursor/composer-2.5"), []);
});

test("the picker effort menu of a declared @ id uses that model's ladder", () => {
  const j = {
    model_selector_config: [{
      id: "code",
      models: [{
        id: "claude-opus-5-5", name: "Opus 5.5",
        thinking: { type: "effort", effort_options: ["low", "medium", "high", "xhigh", "max"].map((id) => ({ id, name: id })) },
      }],
    }],
  };
  const withLadder: Config = {
    ...cfg,
    providers: {
      ...cfg.providers,
      magpie: {
        ...cfg.providers.magpie!,
        models: [{ id: "cursor/claude-sonnet-5-5@1m", effortLevels: ["low", "high"] }],
      },
    },
  };
  injectPickerModels(j, [{ model: "cursor/claude-sonnet-5-5@1m", name: "Sonnet" }], undefined, (model) => effortLevelsForModel(withLadder, model));
  const entry = j.model_selector_config[0]!.models.find((m) => m.id === "cursor/claude-sonnet-5-5@1m") as { thinking?: { effort_options: { id: string }[] } };
  assert.deepEqual(entry.thinking?.effort_options.map((option) => option.id), ["low", "high"]);
});

test("context windows follow a declared @ id whole", () => {
  const withWindow: Config = {
    ...cfg,
    providers: {
      magpie: {
        ...cfg.providers.magpie!,
        models: [{ id: "cursor/claude-sonnet-5-5@1m", contextWindow: 1_000_000 }],
      },
    },
  };
  const resolved = resolvedModelWindow(withWindow, "cursor/claude-sonnet-5-5@1m");
  assert.equal(resolved.contextWindow, 1_000_000);
  const snap = contextWindowSnapshot(withWindow, [], []);
  assert.equal(snap.resolvedWindows["cursor/claude-sonnet-5-5@1m"]?.contextWindow, 1_000_000);
});
