// The Antigravity CLI delegate answers a worker's turn only (ARCHITECTURE §4d-iii): the router refuses
// the main session's turns and Claude Code's side requests for it. The dashboard must not offer its
// models where only a session model or a side request is chosen — the main and smallFast slots, the
// Claude app's picker, the classifier, the web search backend, compaction — and must keep offering
// them where a worker is chosen. The functions run straight from app.js, as the browser runs them.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../ui/app.js"), "utf8");

function slice(from: string, to: string): string {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  assert.ok(start > 0 && end > start, `app.js no longer holds ${from} before ${to}`);
  return source.slice(start, end);
}

/** The body of one top-level function, up to the next top-level declaration. */
function body(name: string): string {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start > 0, `app.js no longer has ${name}`);
  const next = source.slice(start + 1).search(/\n(?:async )?function |\nconst |\nlet /);
  return source.slice(start, next < 0 ? undefined : start + 1 + next);
}

type Group = { name: string; provider: { type: string }; models: { id: string }[] };
const grouping = new Function(`${slice("function modelsOf(", "function presetById(")}; return { groupedModels, sessionModelGroups, slotModelGroups };`)() as {
  groupedModels: (config: unknown) => Group[];
  sessionModelGroups: (config: unknown) => Group[];
  slotModelGroups: (groups: Group[], slot: string) => Group[];
};

const config = {
  providers: {
    gemini: { type: "google", auth: "api-key", models: [{ id: "gemini-4-hydrogen" }] },
    agy: { type: "antigravity-cli", models: [{ id: "agy-gemini-4-hydrogen" }, { id: "agy-claude-opus-5-5" }] },
  },
};
const ids = (groups: Group[]) => groups.flatMap((group) => group.models.map((model) => model.id)).sort();

test("the delegate's models are offered for the worker slot and nowhere a session model is chosen", () => {
  const all = grouping.groupedModels(config);
  assert.deepEqual(ids(all), ["agy-claude-opus-5-5", "agy-gemini-4-hydrogen", "gemini-4-hydrogen"], "the ladder and worker lists still see them");
  assert.deepEqual(ids(grouping.slotModelGroups(all, "subagent")), ids(all));
  for (const slot of ["main", "smallFast"]) assert.deepEqual(ids(grouping.slotModelGroups(all, slot)), ["gemini-4-hydrogen"], slot);
  assert.deepEqual(ids(grouping.sessionModelGroups(config)), ["gemini-4-hydrogen"]);
});

test("the slots, the Claude picker, the classifier and the web search backend draw from the session-only lists", () => {
  assert.match(body("renderModelSlots"), /slotModelGroups\(groups, slot\)/);
  assert.doesNotMatch(body("renderModelSlots"), /for \(const group of groups\) for/, "a slot lists every provider's models");
  assert.match(body("renderClientPickerModels"), /const groups = sessionModelGroups\(currentConfig\)/);
  assert.match(body("classifierGroups"), /sessionModelGroups\(config\)/);
  assert.match(body("renderWebSearchSlot"), /sessionModelGroups\(currentConfig\)/);
});

test("a Model Links row cannot send a Claude model to the delegate", () => {
  // A link answers every turn of that Claude model, the main session's included, which the delegate refuses.
  assert.match(body("targetSelect"), /for \(const group of sessionModelGroups\(currentConfig\)\)/);
  assert.doesNotMatch(body("targetSelect"), /groupedModels\(/);
  // A target saved before stays shown, marked "(?)", so it can still be removed.
  assert.match(body("targetSelect"), /\(\?\)/);
});

test("the compaction choices leave the delegate's models out", () => {
  const make = new Function(
    "modState", "MOD_CLAUDE_IDS", "modCap", "t", "providerDisplayName", "isDelegateProvider",
    `${body("modCompactModelItems")}; return modCompactModelItems;`,
  ) as (...args: unknown[]) => () => { value?: string; group?: string; items?: { value: string }[] }[];
  const modState = {
    options: {
      providers: [{ name: "gemini", type: "google" }, { name: "agy", type: "antigravity-cli" }],
      models: [
        { model: "gemini-4-hydrogen", provider: "gemini", name: "Gemini 4 Hydrogen", judgeOnly: false },
        { model: "agy-claude-opus-5-5", provider: "agy", name: "Claude Opus 5.5", judgeOnly: false },
      ],
    },
  };
  const isDelegate = new Function(`${body("isDelegateProvider")}; return isDelegateProvider;`)();
  const items = make(modState, { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5", opus: "claude-opus-5-5" }, (s: string) => s, (k: string) => k, (p: string) => p, isDelegate)();
  const offered = items.flatMap((item) => item.items ? item.items.map((entry) => entry.value) : [item.value]);
  assert.ok(offered.includes("gemini-4-hydrogen"));
  assert.ok(!offered.includes("agy-claude-opus-5-5"), offered.join(" "));
});
