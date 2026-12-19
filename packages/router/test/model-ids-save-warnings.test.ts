import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULTS, type Config } from "../src/config.ts";
import { modelIdsSaveWarnings } from "../src/targets.ts";

const cfg: Config = {
  ...DEFAULTS,
  providers: {
    magpie: {
      type: "anthropic-compatible",
      url: "http://127.0.0.1:3425",
      models: [{ id: "plain-model" }],
    },
  },
};

test("modelIdsSaveWarnings notes a new @ id that would have split before save", () => {
  const warnings = modelIdsSaveWarnings(cfg, "magpie", [{ id: "cursor/grok@500k" }]);
  assert.deepEqual(warnings, [{ id: "cursor/grok@500k", code: "would-split" }]);
});

test("modelIdsSaveWarnings is quiet when the id is already declared whole", () => {
  const declared: Config = {
    ...cfg,
    providers: {
      magpie: {
        ...cfg.providers.magpie!,
        models: [{ id: "cursor/grok@500k" }],
      },
    },
  };
  assert.deepEqual(modelIdsSaveWarnings(declared, "magpie", [{ id: "cursor/grok@500k" }]), []);
});