// The Antigravity agent (ARCHITECTURE §4d-iii) answers the main session's and subagents' turns but
// declines Claude Code's side requests: it is an agent, not a completion model. The dashboard offers
// its models wherever a session or worker model is chosen — the main and worker slots, the Claude
// app's picker, Model Links, the ladder, compaction — and nowhere a side request's model is: the
// smallFast slot, the classifier, the web search backend. The functions run straight from app.js.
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
const grouping = new Function(`${slice("function modelsOf(", "function presetById(")}; return { groupedModels, sessionModelGroups, sideModelGroups, slotModelGroups };`)() as {
  groupedModels: (config: unknown) => Group[];
  sessionModelGroups: (config: unknown) => Group[];
  sideModelGroups: (config: unknown) => Group[];
  slotModelGroups: (groups: Group[], slot: string) => Group[];
};

const config = {
  providers: {
    gemini: { type: "google", auth: "api-key", models: [{ id: "gemini-4-hydrogen" }] },
    agy: { type: "antigravity-cli", models: [{ id: "agy-gemini-4-hydrogen" }, { id: "agy-claude-opus-5-5" }] },
  },
};
const ids = (groups: Group[]) => groups.flatMap((group) => group.models.map((model) => model.id)).sort();
const all = ["agy-claude-opus-5-5", "agy-gemini-4-hydrogen", "gemini-4-hydrogen"];

test("the agent's models are offered for the session and worker slots, not for the small/fast slot", () => {
  const groups = grouping.groupedModels(config);
  assert.deepEqual(ids(groups), all);
  for (const slot of ["main", "subagent"]) assert.deepEqual(ids(grouping.slotModelGroups(groups, slot)), all, slot);
  assert.deepEqual(ids(grouping.slotModelGroups(groups, "smallFast")), ["gemini-4-hydrogen"]);
  assert.deepEqual(ids(grouping.sessionModelGroups(config)), all);
  assert.deepEqual(ids(grouping.sideModelGroups(config)), ["gemini-4-hydrogen"]);
});

test("the Claude picker and Model Links offer every model; the classifier and the web search backend leave the agent out", () => {
  assert.match(body("renderModelSlots"), /slotModelGroups\(groups, slot\)/);
  assert.match(body("renderClientPickerModels"), /const groups = sessionModelGroups\(currentConfig\)/);
  assert.match(body("targetSelect"), /for \(const group of sessionModelGroups\(currentConfig\)\)/);
  assert.match(body("classifierGroups"), /sideModelGroups\(config\)/);
  assert.match(body("renderWebSearchSlot"), /sideModelGroups\(currentConfig\)/);
});

test("the compaction choices include the agent's models", () => {
  const make = new Function(
    "modState", "MOD_CLAUDE_IDS", "modCap", "t", "providerDisplayName",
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
  const items = make(modState, { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5", opus: "claude-opus-5-5" }, (s: string) => s, (k: string) => k, (p: string) => p)();
  const offered = items.flatMap((item) => item.items ? item.items.map((entry) => entry.value) : [item.value]);
  assert.ok(offered.includes("gemini-4-hydrogen"));
  assert.ok(offered.includes("agy-claude-opus-5-5"), offered.join(" "));
});

test("the Google form lists the retired ACP route only for a provider that still has it saved", () => {
  const form = body("openGoogleProviderForm");
  assert.match(form, /existing && existing\.auth === "antigravity-acp" \? \[selectOption\("antigravity-acp", t\("providers\.googleAcpRetired"\)\)\] : \[\]/);
});
