// Picker mode: put real model names into the Claude Desktop model picker.
//
// The picker list comes from claude.ai's bootstrap response (`model_selector_config`, an
// array of surfaces, each with `models[]`). The renderer forwards the chosen id to the app,
// which passes it to the CLI unchecked (docs/ARCHITECTURE.md §3). So when the app's own
// traffic goes through ClaudeRipple, we add our entries to the Code surface here.
//
// We do not know every field of a model entry, so we clone an existing enabled Claude
// entry as a template and override the identifying fields. Surfaces are matched by id
// heuristically (anything that is not the claude.ai chat surface); the ids we saw are
// logged once so the heuristic can be tightened.

import type { CliModel, Config } from "./config.ts";
import { resolve } from "./routing.ts";
import { modelBase } from "./targets.ts";
import { clampEffort } from "./compat.ts";
import { isJudgeOnlyModel, isOrchestratorModel } from "./model-policy.ts";
import { chatgptModelWindow } from "./providers/chatgpt/windows.ts";

export const BOOTSTRAP_PATHS = ["/edge-api/bootstrap", "/api/bootstrap"];

export function isBootstrapPath(path: string): boolean {
  return BOOTSTRAP_PATHS.some((p) => path === p || path.startsWith(p + "/") || path.startsWith(p + "?"));
}

type ModelEntry = Record<string, unknown> & { id?: string };
type Surface = Record<string, unknown> & { id?: string; models?: ModelEntry[] };

// Surfaces whose sessions run through the Claude Code CLI (and therefore through the router).
// Measured 2026-09-13: app_start had chat, code, ccr, ccd, cowork, design, office_agent, chrome, voice,
// claude_science; the Code tab list matched code/ccd/ccr (9 entries). Chat & co. never reach the CLI.
const CLI_SURFACES = new Set(["code", "ccd", "ccr", "cowork"]);

function isClaudeEntry(m: ModelEntry): boolean {
  return typeof m.id === "string" && m.id.startsWith("claude-");
}

function pickTemplate(models: ModelEntry[]): ModelEntry | null {
  return models.find((m) => isClaudeEntry(m) && !m.disabled && m.section !== "deprecated" && m.section !== "legacy") ?? models.find(isClaudeEntry) ?? null;
}

/**
 * The effort menu for one routed model: the template's own options, narrowed to the levels the
 * model takes.
 *
 * The app builds the menu per entry from `thinking.effort_options` (`effortOptionsFor: e =>
 * …effort_options ?? []` in the Code tab bundle, read 2026-10-02), so a cloned Claude entry offered
 * Claude's whole ladder for a model that takes three of it. The template's option objects are kept
 * as they are — they carry the app's localised labels, and an id the app does not know (its list is
 * low/medium/high/xhigh/max) is not invented here. `recommended` moves to high, or the level nearest
 * it: when the selected level is not on the list, the app switches to the recommended one (`uw`).
 * A model that takes none of them gets no `thinking` at all, which the app reads as "no effort".
 */
function narrowThinking(entry: ModelEntry, levels: string[]): void {
  const thinking = entry.thinking as { effort_options?: { id?: unknown; recommended?: unknown }[] } | undefined;
  if (!thinking || !Array.isArray(thinking.effort_options)) return;
  const kept = thinking.effort_options.filter((option) => typeof option.id === "string" && levels.includes(option.id));
  if (kept.length === 0) {
    delete entry.thinking;
    return;
  }
  const preferred = clampEffort("high", kept.map((option) => option.id as string));
  entry.thinking = { ...thinking, effort_options: kept.map(({ recommended: _recommended, ...option }) => (option.id === preferred ? { ...option, recommended: true } : option)) };
}

/** Resolve aliases/routes before advertising an entry; a chat-looking alias can target a judge. */
export function chatPickerModels(cfg: Config, keepModels: ReadonlySet<string> = new Set()): CliModel[] {
  return cfg.cli.extraModels
    .filter(entry => !isJudgeOnlyModel(entry.model) && !isJudgeOnlyModel(resolve(entry.model, {}, cfg)?.model ?? cfg.aliases[modelBase(entry.model, cfg)] ?? ""))
    // The Antigravity agent's Orchestrator models are not offered, saved or not (model-policy.ts); only
    // the model of a worker a saved ladder rung still names stays listed (`keepModels`, bootstrap.ts),
    // so Claude Code still takes that worker's model.
    .filter(entry => keepModels.has(entry.model) || (!isOrchestratorModel(entry.model) && !isOrchestratorModel(resolve(entry.model, {}, cfg)?.model ?? cfg.aliases[modelBase(entry.model, cfg)] ?? "")))
    .map(entry => {
      // A window the operator set on this entry is the one the router advertises, catalogue or not
      // (`pickerWindowOverride`, §4 2026-10-30).
      if (pickerWindowOverride(cfg, entry.model) !== undefined) return entry;
      // Otherwise a ChatGPT-subscription model follows the live catalogue: config carried 272000
      // for 6.1 Sol while Codex runs 475000 (§4, 2026-10-23).
      const live = chatgptModelWindow(cfg, entry.model);
      if (live) return { ...entry, contextWindow: live };
      if (entry.contextWindow) return entry;
      const window = providerModelWindow(cfg, entry.model);
      return window ? { ...entry, contextWindow: window } : entry;
    });
}

/** The window a provider itself declares for `model`: its `/models` context length, or one set by hand. */
function declaredModelWindow(cfg: Config, model: string): number | undefined {
  const base = modelBase(model, cfg);
  const target = resolve(model, {}, cfg) ?? resolve(base, {}, cfg) ?? resolve(cfg.aliases[base] ?? base, {}, cfg);
  if (!target) return undefined;
  const undated = target.model.replace(/-\d{8}$/, "");
  const entry = cfg.providers[target.provider]?.models?.find(m => m.id === target.model || m.id.replace(/-\d{8}$/, "") === undated);
  return entry?.contextWindow;
}

/**
 * The window the operator set on a picker entry (`cli.extraModels[].contextWindow`), or undefined
 * when the entry says nothing of its own. Ticking a model in the dashboard copies the provider's
 * declared window onto its entry (`applyPickerSelections`), so an entry equal to that declaration is
 * the copy and not a choice — today's configs carry 6.1 Sol's stale 272000 exactly that way and
 * must keep following the live catalogue. An explicit `route.contextWindow` still wins over this
 * (docs/ARCHITECTURE.md §4, 2026-10-30).
 */
export function pickerWindowOverride(cfg: Config, model: string): number | undefined {
  const base = modelBase(model, cfg);
  const saved = cfg.cli.extraModels.find(m => modelBase(m.model, cfg) === base || m.model === model)?.contextWindow;
  if (!(typeof saved === "number" && Number.isFinite(saved) && saved > 0)) return undefined;
  return saved === declaredModelWindow(cfg, model) ? undefined : saved;
}

/**
 * The window a provider declared for `model` (its `/models` context length, or one set by hand),
 * by id without an `@effort` suffix or through an alias. A picker entry saved without a window of
 * its own used to fall to `cli.autoCompactWindow` although its provider knew better: a 1M MiniMax
 * subagent compacted twice at ~240K (2026-10-21). A ChatGPT-subscription model answers from the
 * live catalogue first, ahead of the provider's own stored figure (`chatgptModelWindow`, §4
 * 2026-10-23); an operator's override is handled by the callers above and wins over both.
 */
export function providerModelWindow(cfg: Config, model: string): number | undefined {
  const live = chatgptModelWindow(cfg, model);
  if (live) return live;
  return declaredModelWindow(cfg, model);
}

/**
 * The context window of one provider's model, or undefined when nothing states it. For judging a
 * failover target (issue #207): the by-name lookups above resolve a bare model id to whichever
 * provider the router would route it to, which is another provider's figure when two declare the
 * same id. Here the provider is given, so the figure is its own: the operator's picker window
 * (by the `provider:model` entry, or by the bare id when that id resolves to this provider), then
 * the ChatGPT live catalogue (qualified, so it is asked of this provider), then the `contextWindow`
 * this provider declares for the model (dated and undated ids match, as above).
 */
export function targetModelWindow(cfg: Config, provider: string, model: string): number | undefined {
  const configured = cfg.providers[provider];
  if (!configured) return undefined;
  const id = modelBase(model, cfg);
  const qualified = `${provider}:${id}`;
  const undated = id.replace(/-\d{8}$/, "");
  // A bare picker entry speaks for this model only when it routes to this very provider and model: a
  // model link can send the bare id to a sibling model of the same provider.
  const bare = resolve(model, {}, cfg) ?? resolve(id, {}, cfg);
  const picker = pickerWindowOverride(cfg, qualified) ?? (bare?.provider === provider && bare.model === id ? pickerWindowOverride(cfg, id) : undefined);
  // The exact id first, as `providerFor` dispatches it; another dated revision only when none is exact.
  const declared = (configured.models?.find(m => m.id === model || m.id === id) ?? configured.models?.find(m => m.id.replace(/-\d{8}$/, "") === undated))?.contextWindow;
  const known = picker ?? chatgptModelWindow(cfg, qualified) ?? declared;
  return typeof known === "number" && Number.isFinite(known) && known > 0 ? Math.floor(known) : undefined;
}

/** Provider-bound capacity, shared by bootstrap's keys and the context-window API. */
export function resolvedModelWindow(cfg: Config, id: string, nativeWindow?: number): { model: string; provider: string | null; contextWindow: number | null } {
  const base = modelBase(id, cfg);
  const route = cfg.routes[base] ?? cfg.routes[id] ?? cfg.routes[base.replace(/-\d{8}$/, "")];
  const target = resolve(id, {}, cfg) ?? (cfg.aliases[base] ? resolve(cfg.aliases[base], {}, cfg) : null);
  const model = target?.model ?? base;
  const provider = target ? cfg.providers[target.provider] : undefined;
  const explicit = target && !cfg.direct.some(d => base.startsWith(d.prefix)) ? route?.contextWindow : undefined;
  // The window the operator set on the picker entry, then the live catalogue, then whatever the
  // provider declares (the entry holds a copy of that same figure when nothing was chosen).
  const chosen = pickerWindowOverride(cfg, base) ?? pickerWindowOverride(cfg, model);
  const declared = provider?.models?.find(m => m.id === model || m.id.replace(/-\d{8}$/, "") === model.replace(/-\d{8}$/, ""))?.contextWindow;
  const known = target ? explicit ?? chosen ?? chatgptModelWindow(cfg, id) ?? declared : nativeWindow;
  return { model, provider: target?.provider ?? null, contextWindow: typeof known === "number" && Number.isFinite(known) && known > 0 ? Math.floor(known) : null };
}

export type PickerModelEntry = { id: string; name: string };
/** `injected` names the ids this call added: an id the app already lists (a Claude model ticked for the picker) is not one. */
export type InjectResult = { injected: number; surfaces: { id: string; models: string[]; entries: PickerModelEntry[]; injected: string[] }[] };

/**
 * Mutates `json` in place; returns what was done for logging. `effortFor` names the levels a model
 * takes, given the picker id as stored (it may itself contain `@`); undefined leaves the template's menu as it is.
 */
export function injectPickerModels(json: Record<string, unknown>, extra: CliModel[], contextWindow?: number, effortFor?: (model: string) => string[] | undefined): InjectResult {
  const result: InjectResult = { injected: 0, surfaces: [] };
  extra = extra.filter(e => !isJudgeOnlyModel(e.model) && !isOrchestratorModel(e.model));
  const msc = json.model_selector_config;
  if (!Array.isArray(msc) || extra.length === 0) return result;
  for (const surface of msc as Surface[]) {
    if (!surface || typeof surface !== "object" || !Array.isArray(surface.models)) continue;
    const id = String(surface.id ?? "");
    result.surfaces.push({
      id,
      models: surface.models.map((m) => String(m.id ?? "?")),
      entries: surface.models.map((m) => ({ id: String(m.id ?? "?"), name: typeof m.name === "string" ? m.name : String(m.id ?? "?") })),
      injected: [],
    });
    if (!CLI_SURFACES.has(id)) continue;
    const template = pickTemplate(surface.models);
    if (!template) continue;
    const existing = new Set(surface.models.map((m) => m.id));
    for (const e of extra) {
      if (existing.has(e.model)) continue;
      const entry: ModelEntry = { ...structuredClone(template), id: e.model, name: e.name };
      const w = e.contextWindow ?? contextWindow;
      if (w) entry.context_window = w;
      else delete entry.context_window;
      if (e.description) entry.description = e.description;
      else delete entry.description;
      for (const k of ["disabled", "disabled_reason", "notice", "selection_notice", "badge", "badge_tooltip", "tooltip", "minimum_tier", "is_default"]) delete entry[k];
      entry.section = "main";
      // Pass the id whole. The caller knows whether a trailing `@…` is an effort or part of a
      // declared id such as `cursor/grok-4.7@500k`; cutting here hid that model's own ladder.
      const levels = effortFor?.(e.model);
      if (levels) narrowThinking(entry, levels);
      surface.models.push(entry);
      // The dashboard writes each id once, but a hand-edited list can repeat one: it is still one row.
      existing.add(e.model);
      result.surfaces[result.surfaces.length - 1]!.injected.push(e.model);
      result.injected++;
    }
    // Per-entry window first: routed models do not share one, and `contextWindow` is only the fallback.
    for (const key of ["context_window_by_model", "contextWindowByModel"]) {
      const map = surface[key];
      if (!map || typeof map !== "object") continue;
      for (const e of extra) {
        const w = e.contextWindow ?? contextWindow;
        if (w) (map as Record<string, number>)[e.model] = w;
      }
    }
    const recorded = result.surfaces[result.surfaces.length - 1]!;
    recorded.models = surface.models.map((m) => String(m.id ?? "?"));
    recorded.entries = surface.models.map((m) => ({ id: String(m.id ?? "?"), name: typeof m.name === "string" ? m.name : String(m.id ?? "?") }));
  }
  return result;
}
