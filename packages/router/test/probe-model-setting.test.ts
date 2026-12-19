// A connection test calls one model. A gateway can have one model answer in a second and another take
// forty (magpie's Cursor models, measured 2026-12-19), so the operator needs to say which one the
// test uses; the test's own 8 s limit then is not spent on the slowest model of the list.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULTS, validate, type Config } from "../src/config.ts";

const cfgWith = (provider: Record<string, unknown>): Config =>
  ({ ...DEFAULTS, providers: { gw: { type: "anthropic-compatible", url: "http://127.0.0.1:3425", ...provider } } }) as unknown as Config;

test("validate accepts a probeModel and refuses an empty or non-string one", () => {
  assert.deepEqual(validate(cfgWith({ probeModel: "cursor/grok-4.7@500k" })), []);
  assert.deepEqual(validate(cfgWith({})), [], "a provider without one is unchanged");
  for (const bad of ["", "   ", 7]) {
    assert.ok(validate(cfgWith({ probeModel: bad })).some((e) => e.includes("probeModel")), `probeModel ${JSON.stringify(bad)} is refused`);
  }
  const openai = { ...DEFAULTS, providers: { gw: { type: "openai-compatible", url: "http://127.0.0.1:1", probeModel: "" } } } as unknown as Config;
  assert.ok(validate(openai).some((e) => e.includes("probeModel")));
});

const ui = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../ui/app.js"), "utf8");

test("the provider form lets the operator pick the test model, saves it, and tests with it", () => {
  const start = ui.indexOf("function openProviderForm(");
  const form = ui.slice(start, ui.indexOf("\nfunction ", ui.indexOf("saveButton.addEventListener", start)));
  assert.match(form, /probeModelSelect/, "the form has a test-model select");
  assert.match(form, /probeModel: /, "saving writes probeModel");
  assert.match(form, /"probeModel"/, "probeModel is a field the form owns, so clearing it clears the saved value");
  const draft = ui.slice(ui.indexOf("function probeDraft()"), ui.indexOf("function probeDraft()") + 1200);
  assert.match(draft, /probeModelSelect\.value/, "the form's own test uses the chosen model");
});

test("a saved provider's automatic test uses its probeModel before the first model", () => {
  const probe = ui.slice(ui.indexOf("async function probeProvider("), ui.indexOf("async function probeProvider(") + 4000);
  assert.match(probe, /provider\.probeModel \|\|/);
});
