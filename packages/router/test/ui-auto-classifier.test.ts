// The dashboard's Auto mode classifier rows: one per stage, each a provider and model or Claude Code's
// own choice. The two pure functions that turn the config into rows and back are evaluated straight
// from app.js, and what they save has to pass the router's own validation.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULTS, validate, type Config } from "../src/config.ts";

const uiDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../ui");

type Target = { provider: string; model: string; effort?: string };
type Rows = { first: Target | null; rest: Target | null };
type Setting = NonNullable<Config["autoModeClassifier"]>;

type Translation = {
  classifierRowsOf: (settings: unknown) => Rows;
  classifierSettingOf: (first: Target | null, rest: Target | null) => Setting | undefined;
  classifierNames: (settings: unknown, provider: string) => boolean;
  classifierWithout: (settings: unknown, provider: string) => Setting | undefined;
};

function loadTranslation(): Translation {
  const source = fs.readFileSync(path.join(uiDir, "app.js"), "utf8");
  const start = source.indexOf("/** The two rows a setting shows");
  const end = source.indexOf("// Claude Code refuses these", start);
  assert.ok(start > 0 && end > start, "app.js no longer holds the classifier translation where this test reads it");
  // The slice may end in a line comment, so the return starts on a line of its own.
  return new Function(`${source.slice(start, end)}\nreturn { classifierRowsOf, classifierSettingOf, classifierNames, classifierWithout };`)();
}

function loadI18n(): Record<string, Record<string, string>> {
  const source = fs.readFileSync(path.join(uiDir, "i18n.js"), "utf8");
  const start = source.indexOf("const I18N = {");
  const end = source.indexOf("\n};", start);
  assert.ok(start > 0 && end > start, "i18n.js no longer contains the dictionary");
  return new Function(`${source.slice(start, end + 3)}; return I18N;`)() as Record<string, Record<string, string>>;
}

const luna = { provider: "chatgpt", model: "gpt-6-luna", effort: "high" };
const sonnet = { provider: "cls", model: "claude-sonnet-5-5" };
const haiku = { provider: "cls", model: "claude-haiku-5-5" };
const providers: Config["providers"] = { chatgpt: { type: "chatgpt" }, cls: { type: "anthropic", auth: "claude-code", accountPool: true } };

test("the classifier rows read every way the config can say them", () => {
  const { classifierRowsOf } = loadTranslation();
  assert.deepEqual(classifierRowsOf(undefined), { first: null, rest: null });
  assert.deepEqual(classifierRowsOf(luna), { first: luna, rest: luna }, "without stage1 the first stage follows the main target");
  assert.deepEqual(classifierRowsOf({ ...luna, stage1: sonnet }), { first: sonnet, rest: luna });
  assert.deepEqual(classifierRowsOf({ ...luna, stage1: "native" }), { first: null, rest: luna });
  assert.deepEqual(classifierRowsOf({ stage1: haiku }), { first: haiku, rest: null });
});

test("whatever two rows the person picks save as a setting the router accepts, and read back the same", () => {
  const { classifierRowsOf, classifierSettingOf } = loadTranslation();
  const picks: [string, Target | null, Target | null][] = [
    ["both on one model", haiku, haiku],
    ["a fast first stage and a GPT second", sonnet, luna],
    ["the first stage alone", haiku, null],
    ["the second stage alone", null, luna],
    ["one model, two efforts", { ...luna, effort: "low" }, luna],
  ];
  for (const [name, first, rest] of picks) {
    const setting = classifierSettingOf(first, rest)!;
    assert.deepEqual(validate({ ...DEFAULTS, providers, autoModeClassifier: setting }), [], name);
    assert.deepEqual(classifierRowsOf(setting), { first, rest }, name);
  }
  assert.deepEqual(classifierSettingOf(haiku, haiku), haiku, "one model for both is written without stage1");
  assert.equal(classifierSettingOf(null, null), undefined, "both left to Claude Code removes the field");
});

test("removing a provider clears each stage that named it and keeps the other", () => {
  const { classifierNames, classifierWithout } = loadTranslation();
  const others: Config["providers"] = { chatgpt: providers.chatgpt! };
  const cases: [string, Setting, Setting | undefined][] = [
    ["a first stage on the removed provider goes back to Claude Code", { ...luna, stage1: sonnet }, { ...luna, stage1: "native" }],
    ["a first stage on another provider outlives the rest's", { ...sonnet, stage1: luna }, { stage1: luna }],
    ["one target on both stages leaves nothing", haiku, undefined],
    ["the first stage alone leaves nothing", { stage1: haiku }, undefined],
    ["a native first stage leaves nothing once the rest goes", { ...haiku, stage1: "native" }, undefined],
  ];
  for (const [name, setting, kept] of cases) {
    assert.equal(classifierNames(setting, "cls"), true, name);
    assert.deepEqual(classifierWithout(setting, "cls"), kept, name);
    if (kept) assert.deepEqual(validate({ ...DEFAULTS, providers: others, autoModeClassifier: kept }), [], `${name}: the next save is accepted`);
  }
  assert.equal(classifierNames({ ...luna, stage1: "native" }, "cls"), false, "a setting that never names the provider is left alone");
  assert.equal(classifierNames(undefined, "cls"), false);
});

// The row save from app.js, run against two stub selects. The router's GET and PUT wait until the test
// lets each one through, and a landed save redraws the selects from what it stored, as the page does.
// `redraw` is the status refresh's redraw, which can come at any moment.
function loadSave(stored: Record<string, unknown> = { providers }) {
  const source = fs.readFileSync(path.join(uiDir, "app.js"), "utf8");
  const block = (from: string, to: string) => {
    const start = source.indexOf(from), end = source.indexOf(to, start);
    assert.ok(start > 0 && end > start, `app.js no longer holds ${from}`);
    return source.slice(start, end);
  };
  const h = {
    rows: { first: "", rest: "" } as Record<string, string>,
    stored,
    gets: [] as (() => void)[],
    puts: [] as (() => void)[],
    writes: [] as Record<string, unknown>[],
    /** What the review switch was last drawn as. */
    shown: undefined as boolean | undefined,
  };
  const save = new Function("h", `
    let currentConfig = JSON.parse(JSON.stringify(h.stored));
    const clone = (value) => JSON.parse(JSON.stringify(value)), t = (key) => key, toast = () => {}, configSaved = () => {};
    const routeFromTarget = (value) => { if (!value) return null; const [provider, model] = JSON.parse(value); return { provider, model }; };
    const $ = (selector) => {
      if (selector === "#client-auto-classifier") return { replaceChildren: () => {} };
      if (selector === "#client-auto-classifier-note") return null;
      const match = /data-classifier(-effort)?="(\\w+)"/.exec(selector);
      return match && !match[1] ? { value: h.rows[match[2]] } : { value: "" };
    };
    // The page's own renderAutoClassifier runs below; drawing a row records what it would select.
    const classifierGroups = () => [];
    // The review switch row is drawn beside the two rows; the test only reads what the switch shows.
    const modSwitch = (key, checked) => { h.shown = checked; return null; }, cell = () => null, safeguardsUnsupported = () => [];
    const classifierRow = (stage, saved) => { h.rows[stage] = saved ? JSON.stringify([saved.provider, saved.model]) : ""; return null; };
    const latestConfig = () => new Promise((resolve) => h.gets.push(() => resolve(currentConfig = clone(h.stored))));
    const configRequest = (next) => new Promise((resolve) => h.puts.push(() => { h.stored = clone(next); h.writes.push(clone(next)); resolve({}); }));
    ${block("function isTargetProvider(", "function groupedModels(")}
    ${block("/** The two rows a setting shows", "// Claude Code refuses these")}
    ${block("function renderAutoClassifier(", "function clientPickerSelections(")}
    return { save: saveAutoClassifier, redraw: renderAutoClassifier, toggle: toggleSafeguards };
  `)(h) as { save: () => Promise<void>; redraw: () => void; toggle: (enabled: boolean) => Promise<void> };
  return { h, ...save };
}

test("overlapping review switch clicks store the last one, and the switch shows it meanwhile", async () => {
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const stored = (h: { stored: Record<string, unknown> }) => h.stored.autoModeSafeguards;

  // Off is clicked while the write of "on" is on its way: "on" lands, then "off" is the final word.
  {
    const { h, toggle, redraw } = loadSave();
    void toggle(true);
    await flush(); h.gets.shift()!(); await flush();
    assert.equal(h.puts.length, 1, "the first click is being written");
    redraw();
    assert.equal(h.shown, true, "a status redraw shows the click, not the stored setting");
    const second = toggle(false);
    h.puts.shift()!(); await flush();
    h.gets.shift()!(); await flush(); h.puts.shift()!();
    await second;
    assert.deepEqual(h.writes.map((write) => write.autoModeSafeguards), [true, undefined]);
    assert.equal(stored(h), undefined, "the switch ends off, as the last click said");
    redraw();
    assert.equal(h.shown, false);
  }

  // Off is clicked while "on" is still reading the config: "on" never writes.
  {
    const { h, toggle } = loadSave();
    void toggle(true);
    await flush();
    const second = toggle(false);
    h.gets.shift()!(); await flush();
    h.gets.shift()!(); await flush(); h.puts.shift()!();
    await second;
    assert.deepEqual(h.writes.map((write) => write.autoModeSafeguards), [undefined], "an overtaken click is dropped");
  }

  // A review click and a classifier row save share one queue and each keeps the other's field.
  {
    const { h, toggle, save } = loadSave();
    void toggle(true);
    await flush(); h.gets.shift()!(); await flush(); h.puts.shift()!(); await flush();
    // The landed save redrew the rows from what it stored; the row is chosen after that.
    h.rows.first = JSON.stringify([sonnet.provider, sonnet.model]);
    const rows = save();
    await flush(); h.gets.shift()!(); await flush(); h.puts.shift()!();
    await rows;
    assert.equal(stored(h), true, "the row save started from the router's config, which already had the switch on");
    assert.ok(h.stored.autoModeClassifier, "and wrote its own rows");
  }
});

test("overlapping classifier saves store the last choice", async () => {
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const pick = (target: Target) => JSON.stringify([target.provider, target.model]);
  // The stub effort selects are empty, so no effort is saved.
  const last = { provider: luna.provider, model: luna.model, stage1: haiku };

  // B is chosen while A's write is on its way: A lands and redraws, and B still saves B.
  {
    const { h, save } = loadSave();
    h.rows.first = pick(sonnet); h.rows.rest = pick(luna);
    void save();
    await flush(); h.gets.shift()!(); await flush();
    assert.equal(h.puts.length, 1, "A is being written");
    h.rows.first = pick(haiku);
    const second = save();
    h.puts.shift()!(); await flush();
    h.gets.shift()!(); await flush(); h.puts.shift()!();
    await second;
    assert.equal(h.writes.length, 2);
    assert.deepEqual(h.writes.at(-1)!.autoModeClassifier, last, "the newer choice is the one stored");
    assert.equal(h.rows.first, pick(haiku), "the rows show what was stored last");
  }

  // B is chosen while A is still reading the config: A never writes.
  {
    const { h, save } = loadSave();
    h.rows.first = pick(sonnet); h.rows.rest = pick(luna);
    void save();
    await flush();
    h.rows.first = pick(haiku);
    const second = save();
    h.gets.shift()!(); await flush();
    h.gets.shift()!(); await flush(); h.puts.shift()!();
    await second;
    assert.deepEqual(h.writes.map((write) => write.autoModeClassifier), [last], "an overtaken save is dropped");
  }
});

test("a status redraw between two classifier choices keeps the first one", async () => {
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const pick = (target: Target) => JSON.stringify([target.provider, target.model]);
  const terra = { provider: "chatgpt", model: "gpt-5.6-terra" };
  const { h, save, redraw } = loadSave({ providers, autoModeClassifier: { provider: luna.provider, model: luna.model, stage1: sonnet } });
  redraw();
  assert.equal(h.rows.first, pick(sonnet));

  // Haiku is chosen and its save waits on the config read while the status refresh redraws.
  h.rows.first = pick(haiku);
  void save();
  await flush();
  redraw();
  assert.equal(h.rows.first, pick(haiku), "the redraw shows the choice being saved, not the stored one");

  // The second row changes next, and that save carries both choices.
  h.rows.rest = pick(terra);
  const second = save();
  h.gets.shift()!(); await flush();
  h.gets.shift()!(); await flush(); h.puts.shift()!();
  await second;
  assert.deepEqual(h.writes.map((write) => write.autoModeClassifier), [{ ...terra, stage1: haiku }]);
  redraw();
  assert.deepEqual([h.rows.first, h.rows.rest], [pick(haiku), pick(terra)], "once stored, the rows are drawn from the config again");
});

test("every language the dashboard speaks has the classifier rows", () => {
  const keys = ["title", "first", "firstHelp", "rest", "restHelp", "native", "effortDefault", "refusesStage2", "help", "claudeNeedsPool", "saved"].map((key) => `classifier.${key}`);
  for (const [lang, dict] of Object.entries(loadI18n())) {
    for (const key of keys) assert.ok(dict[key], `${lang}: ${key}`);
  }
});

// #190: left to Claude Code, the classifier asks for `claude-sonnet-5` and takes ordinary routing, so
// a provider whose model list carries that id, or a mapping that sends it elsewhere, also gets every
// check with the whole session context. The page says so where that routing is set.
type Node = { tag: string; attrs: Record<string, unknown>; children: unknown[] };
type Follows = { provider: string; via: string } | null;
type Page = {
  follows: (config: unknown) => Follows;
  panel: (config: Record<string, unknown>, name: string) => string[];
  slots: (config: Record<string, unknown>, rows: { id: string; route: { provider: string; model: string } | null }[]) => boolean;
};

function loadFollows(): Page {
  const source = fs.readFileSync(path.join(uiDir, "app.js"), "utf8");
  const block = (from: string, to: string) => {
    const start = source.indexOf(from), end = source.indexOf(to, start);
    assert.ok(start > 0 && end > start, `app.js no longer holds ${from}`);
    return source.slice(start, end);
  };
  return new Function(`
    let currentConfig = null;
    const t = (key) => key;
    const el = (tag, attrs, children) => ({ tag, attrs: attrs || {}, children: (children || []).filter((child) => child != null) });
    const cell = (label, value, sub) => el("div", {}, [label, value, ...(Array.isArray(sub) ? sub : [sub])].filter(Boolean));
    const section = (title, rows, footer, action) => el("section", {}, [title, ...rows, footer, action].filter(Boolean));
    const modelEffortTag = () => "";
    const modelWindowNote = () => "";
    const openProviderForm = () => {};
    const claudeModels = [{ id: "claude-sonnet-5", name: "Sonnet 5" }];
    const groupedModels = () => [];
    const nodes = { summary: { textContent: "" }, warn: { hidden: true } };
    let rows = [];
    const $ = (selector) => selector === "#slots-summary" ? nodes.summary : selector === "#slots-classifier-warn" ? nodes.warn : null;
    const $all = () => rows.map((row) => ({ _get: () => row }));
    let slotsLoaded = false, providersLoaded = false, selectedProviderName = null, providerDetailTab = "overview";
    const renderProviderDetail = () => {};
    ${block("function modelsOf(", "function safeName(")}
    ${block("function isAgentProvider(", "\n")}
    ${block("/** The two rows a setting shows", "// Claude Code refuses these")}
    ${block("// The Claude id Claude Code's own classifier requests ask for", "// A Claude account-pool provider answers")}
    ${block("function providerModelsPanel(", "async function saveAnthropicRotation(")}
    ${block("function updateSlotSummary(", "// Changes save themselves")}
    const texts = (node) => typeof node === "string" ? [] : [node.attrs.text, ...node.children.flatMap(texts)].filter((text) => typeof text === "string");
    return {
      follows: classifierFollowsTo,
      panel: (config, name) => { currentConfig = config; return texts(providerModelsPanel(name, config.providers[name])); },
      slots: (config, next) => { currentConfig = config; rows = next; updateSlotSummary(); return !nodes.warn.hidden; },
    };
  `)() as Page;
}

const sonnet5 = "claude-sonnet-5";
const followProviders = {
  deepseek: { type: "anthropic-compatible", url: "http://127.0.0.1:8789", models: [{ id: sonnet5 }, { id: "deepseek-v4-pro" }] },
  claude: { type: "anthropic", auth: "claude-code", accountPool: true, models: [{ id: sonnet5 }] },
  chatgpt: { type: "chatgpt" },
} satisfies Config["providers"];
const WARNING = "providers.classifierFollows";

test("a non-Claude provider listing claude-sonnet-5 warns that Auto mode's checks go there too", () => {
  const page = loadFollows();
  const config = { providers: { deepseek: followProviders.deepseek, chatgpt: followProviders.chatgpt } };
  assert.deepEqual(page.follows(config), { provider: "deepseek", via: "list", model: sonnet5 });
  assert.equal(page.panel(config, "deepseek").filter((text) => text === WARNING).length, 1, "one warning, on the Sonnet 5 row");
  const dated = { providers: { deepseek: { ...followProviders.deepseek, models: [{ id: "claude-sonnet-5-20260301" }] } } };
  assert.ok(page.panel(dated, "deepseek").includes(WARNING), "a dated id routes the undated request too (targets.ts rawDeclaredBy)");
});

test("the warning is hidden once a classifier target answers every check", () => {
  const page = loadFollows();
  const base = { providers: { deepseek: followProviders.deepseek, chatgpt: followProviders.chatgpt } };
  const set = { ...base, autoModeClassifier: { provider: "chatgpt", model: "gpt-6-luna" } };
  assert.equal(page.follows(set), null);
  assert.ok(!page.panel(set, "deepseek").includes(WARNING));
  // One side still left to Claude Code keeps taking ordinary routing, so the warning stays.
  for (const partial of [{ stage1: { provider: "chatgpt", model: "gpt-6-luna" } }, { provider: "chatgpt", model: "gpt-6-luna", stage1: "native" }]) {
    assert.ok(page.panel({ ...base, autoModeClassifier: partial }, "deepseek").includes(WARNING), JSON.stringify(partial));
  }
});

test("the warning is hidden for a Claude provider and where no Claude classifier id is listed", () => {
  const page = loadFollows();
  const claudeOnly = { providers: { claude: followProviders.claude } };
  assert.equal(page.follows(claudeOnly), null);
  assert.ok(!page.panel(claudeOnly, "claude").includes(WARNING), "a Claude provider answers with Claude, where the check goes anyway");
  const noSonnet = { providers: { deepseek: { ...followProviders.deepseek, models: [{ id: "deepseek-v4-pro" }, { id: "claude-sonnet-5-5" }] } } };
  assert.equal(page.follows(noSonnet), null);
  assert.ok(!page.panel(noSonnet, "deepseek").includes(WARNING), "only the id the classifier asks for routes the check");
  // A mapping decides before any model list does, so the list's provider no longer gets the checks.
  const mapped = { providers: { deepseek: followProviders.deepseek, chatgpt: followProviders.chatgpt }, routes: { [sonnet5]: { provider: "chatgpt", model: "gpt-6-luna" } } };
  assert.ok(!page.panel(mapped, "deepseek").includes(WARNING));
});

test("Model mapping warns while Sonnet 5 is mapped to another provider", () => {
  const page = loadFollows();
  const config = { providers: { deepseek: { ...followProviders.deepseek, models: [{ id: "deepseek-v4-pro" }] }, claude: followProviders.claude } };
  assert.equal(page.slots(config, [{ id: sonnet5, route: { provider: "deepseek", model: "deepseek-v4-pro" } }]), true);
  assert.equal(page.slots(config, [{ id: sonnet5, route: null }]), false, "passed through to Claude");
  assert.equal(page.slots(config, [{ id: "claude-opus-5", route: { provider: "deepseek", model: "deepseek-v4-pro" } }]), false, "another Claude model");
  assert.equal(page.slots(config, [{ id: sonnet5, route: { provider: "claude", model: sonnet5 } }]), false, "a Claude provider");
  assert.equal(page.slots({ ...config, autoModeClassifier: { provider: "claude", model: "claude-haiku-5-5" } }, [{ id: sonnet5, route: { provider: "deepseek", model: "deepseek-v4-pro" } }]), false, "a classifier target is set");
});

test("the page's reading of where a check goes matches the router's", async () => {
  const { decide } = await import("../src/routing.ts");
  const page = loadFollows();
  const cases: [string, Partial<Config>][] = [
    ["listed by DeepSeek", { providers: { deepseek: followProviders.deepseek } }],
    ["listed by DeepSeek and a Claude pool", { providers: followProviders }],
    ["mapped to DeepSeek", { providers: followProviders, routes: { [sonnet5]: { provider: "deepseek", model: "deepseek-v4-pro" } } }],
    ["a prefix rule to ChatGPT", { providers: followProviders, direct: [{ prefix: "claude-sonnet", provider: "chatgpt" }] }],
    ["nothing routes it", { providers: { chatgpt: followProviders.chatgpt } }],
    ["a classifier target", { providers: followProviders, autoModeClassifier: { provider: "chatgpt", model: "gpt-6-luna" } }],
  ];
  for (const [name, part] of cases) {
    const cfg = { ...DEFAULTS, ...part } as Config;
    const route = decide(sonnet5, { messages: [] }, cfg, "auto-mode-classifier", true).route;
    const routerSays = route && !part.autoModeClassifier && cfg.providers[route.provider]?.type !== "anthropic" ? route.provider : null;
    assert.equal(page.follows(cfg)?.provider ?? null, routerSays, name);
  }
});

// A model listed by a Claude account pool and by an Anthropic-compatible provider: enabling it in the
// picker writes a prefix rule to the compatible provider (routing.ts), which wins over both lists.
test("a picker-written prefix rule shows the Models-tab warning on the provider it routes to, not the Mapping page's", async () => {
  const { decide } = await import("../src/routing.ts");
  const page = loadFollows();
  const config = { providers: { deepseek: followProviders.deepseek, claude: followProviders.claude }, direct: [{ prefix: sonnet5, provider: "deepseek" }] };
  assert.deepEqual(page.follows(config), { provider: "deepseek", via: "rule", model: sonnet5 });
  assert.equal(page.panel(config, "deepseek").filter((text) => text === WARNING).length, 1, "the rule's provider warns on its Sonnet 5 row");
  assert.ok(!page.panel(config, "claude").includes(WARNING), "the pool answers with Claude and does not warn");
  assert.equal(page.slots(config, [{ id: sonnet5, route: null }]), false, "the Mapping page's note says 'the mapping above', and there is none");
  const cfg = { ...DEFAULTS, ...config } as Config;
  assert.equal(decide(sonnet5, { messages: [] }, cfg, "auto-mode-classifier", true).route?.provider, "deepseek", "the router sends the check there as well");
  // Without the rule the pool and the compatible provider both list it, and the pool is the plan owner.
  assert.equal(page.follows({ providers: config.providers }), null);
});

test("a mapping warns on the row of the model it maps to, whatever else the provider lists", () => {
  const page = loadFollows();
  const config = { providers: { deepseek: followProviders.deepseek }, routes: { [sonnet5]: { provider: "deepseek", model: "deepseek-v4-pro" } } };
  assert.deepEqual(page.follows(config), { provider: "deepseek", via: "mapping", model: "deepseek-v4-pro" });
  const shown = page.panel(config, "deepseek");
  assert.equal(shown.filter((text) => text === WARNING).length, 1, "one row, the one the check lands on");
});

test("an Antigravity agent never gets a warning: the proxy declines classifier requests for it", async () => {
  const { decide } = await import("../src/routing.ts");
  const page = loadFollows();
  const agy = { type: "antigravity-cli", models: [{ id: sonnet5 }] } as const;
  const cases: [string, Record<string, unknown>][] = [
    ["listed by the agent", { providers: { agy } }],
    ["mapped to the agent", { providers: { agy: { ...agy, models: [{ id: "gemini-4-neon" }] }, claude: followProviders.claude }, routes: { [sonnet5]: { provider: "agy", model: "gemini-4-neon" } } }],
    ["a prefix rule to the agent", { providers: { agy, claude: followProviders.claude }, direct: [{ prefix: sonnet5, provider: "agy" }] }],
  ];
  for (const [name, config] of cases) {
    const cfg = { ...DEFAULTS, ...config } as Config;
    assert.equal(decide(sonnet5, { messages: [] }, cfg, "auto-mode-classifier", true).route?.provider, "agy", `${name}: routing does reach the agent, which then declines`);
    assert.equal(page.follows(config), null, name);
    assert.ok(!page.panel(config, "agy").includes(WARNING), name);
  }
  assert.equal(page.slots(cases[1]![1], [{ id: sonnet5, route: { provider: "agy", model: "gemini-4-neon" } }]), false, "the Mapping page stays quiet too");
});

test("an agent mapping follows its configured fallback, as the proxy's declined-request walk does", async () => {
  const { decide } = await import("../src/routing.ts");
  const page = loadFollows();
  const agy = { type: "antigravity-cli", models: [{ id: "gemini-4-neon" }] } as const;
  const agy2 = { type: "antigravity-cli", models: [{ id: "gemini-4-argon" }] } as const;
  const mapped = (fallbacks?: { provider: string; model: string }[]) => ({
    providers: { agy, agy2, deepseek: followProviders.deepseek, claude: followProviders.claude },
    routes: { [sonnet5]: { provider: "agy", model: "gemini-4-neon", ...(fallbacks ? { fallbacks } : {}) } },
  });
  const ds = { provider: "deepseek", model: "deepseek-v4-pro" };
  const withFallback = mapped([ds]);
  assert.deepEqual(decide(sonnet5, { messages: [] }, { ...DEFAULTS, ...withFallback } as unknown as Config, "auto-mode-classifier", true).route?.fallbacks, [ds], "routing hands the fallbacks to the proxy, which tries them after the refusal");
  assert.deepEqual(page.follows(withFallback), { provider: "deepseek", via: "mapping", model: "deepseek-v4-pro" });
  assert.ok(page.panel(withFallback, "deepseek").includes(WARNING), "the fallback's Models tab names the check");
  assert.ok(!page.panel(withFallback, "agy").includes(WARNING));
  assert.equal(page.slots(withFallback, [{ id: sonnet5, route: { provider: "agy", model: "gemini-4-neon" } }]), true, "the Mapping page warns too");
  assert.deepEqual(page.follows(mapped([{ provider: "agy2", model: "gemini-4-argon" }, ds])), { provider: "deepseek", via: "mapping", model: "deepseek-v4-pro" }, "a fallback that is an agent declines as well; the walk goes on");
  assert.equal(page.follows(mapped([{ provider: "claude", model: "claude-sonnet-5" }, ds])), null, "a Claude fallback answers first");
  assert.equal(page.follows(mapped()), null, "no fallback: nothing is sent anywhere");
  assert.equal(page.follows(mapped([])), null);
  assert.equal(page.follows(mapped([{ provider: "agy2", model: "gemini-4-argon" }])), null, "only agents to fall back to");
});

// The classifier save and the mapping save each leave the warnings drawn from what was stored.
function loadStoredWarnings(extra: { stored: Record<string, unknown>; server?: Record<string, unknown>; rows?: unknown[] }) {
  const source = fs.readFileSync(path.join(uiDir, "app.js"), "utf8");
  const block = (from: string, to: string) => {
    const start = source.indexOf(from), end = source.indexOf(to, start);
    assert.ok(start > 0 && end > start, `app.js no longer holds ${from}`);
    return source.slice(start, end);
  };
  const h = { rows: { first: "", rest: "" } as Record<string, string>, stored: extra.stored, server: extra.server ?? extra.stored, warn: { hidden: true }, slotRows: extra.rows ?? [], detailDrawn: 0 };
  const api = new Function("h", `
    let currentConfig = JSON.parse(JSON.stringify(h.stored));
    const t = (key) => key, toast = () => {};
    let slotsLoaded = true, providersLoaded = true, selectedProviderName = "chatgpt", providerDetailTab = "models";
    const renderProviderDetail = () => { h.detailDrawn++; };
    const routeFromTarget = (value) => { if (!value) return null; const [provider, model] = JSON.parse(value); return { provider, model }; };
    const $ = (selector) => {
      if (selector === "#client-auto-classifier") return { replaceChildren: () => {} };
      if (selector === "#client-auto-classifier-note") return null;
      if (selector === "#slots-classifier-warn") return h.warn;
      if (selector === "#slots-status") return { textContent: "", classList: { toggle: () => {} } };
      if (selector === "#slots-summary") return { textContent: "" };
      const match = /data-classifier(-effort)?="(\\w+)"/.exec(selector);
      return match && !match[1] ? { value: h.rows[match[2]] } : { value: "" };
    };
    const $all = () => h.slotRows.map((row) => ({ _get: () => row }));
    const classifierGroups = () => [];
    const modSwitch = () => null, cell = () => null;
    const classifierRow = (stage, saved) => { h.rows[stage] = saved ? JSON.stringify([saved.provider, saved.model]) : ""; return null; };
    const latestConfig = async () => clone(h.server);
    const api = async () => clone(h.server);
    const configRequest = async (next) => { h.server = clone(next); return {}; };
    const configSaved = () => {};
    const groupedModels = () => [];
    const claudeModels = [];
    const modChanges = (before, after) => Object.keys({ ...before, ...after }).filter((id) => JSON.stringify(before[id]) !== JSON.stringify(after[id])).map((id) => ({ path: [id] }));
    ${block("function modelsOf(", "function safeName(")}
    ${block("function isAgentProvider(", "\n")}
    ${block("function isTargetProvider(", "function groupedModels(")}
    ${block("/** The two rows a setting shows", "// Claude Code refuses these")}
    ${block("// The Claude id Claude Code's own classifier requests ask for", "// A Claude account-pool provider answers")}
    ${block("function renderAutoClassifier(", "function clientPickerSelections(")}
    ${block("function updateSlotSummary(", "// ---- Providers")}
    return { saveClassifier: saveAutoClassifier, saveSlots: async () => { slotsBaseline = h.baseline; await saveSlots(); }, currentConfig: () => currentConfig };
  `)(h) as { saveClassifier: () => Promise<void>; saveSlots: () => Promise<void> };
  return { h: h as typeof h & { baseline?: Record<string, unknown> }, ...api };
}

test("saving a classifier row redraws the Mapping and Models warnings from the saved config", async () => {
  const luna2 = { provider: "chatgpt", model: "gpt-6-luna" };
  const stored = {
    providers: { chatgpt: followProviders.chatgpt, claude: followProviders.claude },
    routes: { [sonnet5]: luna2 },
    autoModeClassifier: { ...luna2, stage1: { provider: "claude", model: "claude-haiku-5-5" } },
  };
  const { h, saveClassifier } = loadStoredWarnings({ stored });
  // Both stages have a target, so the Mapping page drawn now has no warning.
  assert.equal(h.warn.hidden, true);
  // The first stage goes back to Claude Code's own: a page loaded earlier must now warn.
  h.rows.first = "";
  h.rows.rest = JSON.stringify([luna2.provider, luna2.model]);
  await saveClassifier();
  assert.equal(h.warn.hidden, false, "the mapping warning follows the stored classifier setting");
  assert.equal(h.detailDrawn, 1, "an open Models tab is drawn again");
});

test("saving a mapping computes the warning from the stored config, not the rows", async () => {
  const luna2 = { provider: "chatgpt", model: "gpt-6-luna" };
  const providers = { chatgpt: followProviders.chatgpt, claude: followProviders.claude, deepseek: { ...followProviders.deepseek, models: [{ id: "deepseek-v4-pro" }] } };
  // Another window mapped Sonnet 5; this page's row for it still shows pass-through and is untouched.
  const server = { providers, routes: { [sonnet5]: luna2 } };
  const rows = [
    { id: sonnet5, route: null },
    { id: "claude-opus-5", route: { provider: "deepseek", model: "deepseek-v4-pro" } },
  ];
  const { h, saveSlots } = loadStoredWarnings({ stored: { providers }, server, rows });
  h.baseline = { [sonnet5]: null, "claude-opus-5": null };
  await saveSlots();
  assert.deepEqual((h.server as { routes: Record<string, unknown> }).routes[sonnet5], luna2, "the untouched row keeps the other window's mapping");
  assert.equal(h.warn.hidden, false, "the warning reads the stored mapping");
});

test("saving a mapping redraws an open Models tab from the stored config", async () => {
  const providers = { chatgpt: followProviders.chatgpt, claude: followProviders.claude, deepseek: { ...followProviders.deepseek, models: [{ id: "deepseek-v4-pro" }] } };
  const rows = [{ id: sonnet5, route: { provider: "deepseek", model: "deepseek-v4-pro" } }];
  const { h, saveSlots } = loadStoredWarnings({ stored: { providers }, rows });
  h.baseline = { [sonnet5]: null };
  await saveSlots();
  assert.equal(h.warn.hidden, false);
  assert.equal(h.detailDrawn, 1, "the Models tab is drawn again after the mapping save");
});

test("the review hint names a check target that cannot do the review", () => {
  const source = fs.readFileSync(path.join(uiDir, "app.js"), "utf8").replaceAll("\r\n", "\n");
  const from = source.indexOf("const SAFEGUARD_TARGET_TYPES");
  const to = source.indexOf("\n}\n", source.indexOf("function safeguardsUnsupported(")) + 3;
  assert.ok(from > 0 && to > from, "app.js no longer holds safeguardsUnsupported where this test reads it");
  const { classifierRowsOf, classifierFollowsTo } = loadTranslation() as unknown as Record<string, unknown>;
  const unsupported = new Function("classifierRowsOf", "classifierFollowsTo", `${source.slice(from, to)}\nreturn safeguardsUnsupported;`)(
    classifierRowsOf,
    classifierFollowsTo ?? (() => null),
  ) as (config: unknown) => string[];
  const base = { providers: { ...providers, compat: { type: "anthropic-compatible" } } };
  assert.deepEqual(unsupported({ ...base, autoModeSafeguards: true, autoModeClassifier: luna }), ["chatgpt"]);
  assert.deepEqual(unsupported({ ...base, autoModeSafeguards: true, autoModeClassifier: haiku }), []);
  assert.deepEqual(unsupported({ ...base, autoModeSafeguards: true, autoModeClassifier: { provider: "compat", model: "m" } }), []);
  assert.deepEqual(unsupported({ ...base, autoModeClassifier: luna }), [], "off means no hint");
});
