/**
 * Shared facts about providers the router can target, the models they own, their effort ladders and
 * their server-side search capability. Validation refuses an Anthropic provider with
 * `accountPool: true` and auth other than `"claude-code"`, but startup adopts an invalid initial
 * config; such a provider is treated as ingress-only here everywhere instead of reaching the proxy
 * and answering 400.
 */

import type { Config } from "./config.ts";
import { resolveCompatibleCaps } from "./compat.ts";
import { PRESETS } from "./presets.ts";
import { CHATGPT_FALLBACK_MODELS } from "./providers/chatgpt/catalog.ts";
import { GROK_EFFORT_LEVELS } from "./providers/grok/catalog.ts";
import { AGY_EFFORT_LEVELS } from "./providers/antigravity-cli/models.ts";

/** A provider can take routed requests unless it is an `anthropic` provider on a login without its
 * OAuth account pool (`accountPool: true` with `auth: "claude-code"`), which serves the OpenAI
 * ingress only. An `anthropic` API key is a target, but only by name (`namedOnly`). */
export function isTargetProvider(provider: Config["providers"][string] | undefined): boolean {
  if (!provider) return false;
  if (provider.type !== "anthropic") return true;
  return provider.auth === "api-key" ? provider.accountPool !== true : provider.accountPool === true && provider.auth === "claude-code";
}

/**
 * A provider that bills per token for models the person also reaches on a plan: Claude's API key
 * beside the app's own sign-in, the OpenAI API beside a ChatGPT plan. Taking a bare id would move
 * that traffic onto the bill unasked, so these serve what names them (`provider:model`, a rule, a
 * slot, the worker generated for them) and stand back from a bare id (`bareOwners`).
 */
function metered(provider: Config["providers"][string] | undefined): boolean {
  return provider?.type === "anthropic" ? provider.auth === "api-key" : provider?.type === "openai-compatible" && provider.preset === "openai";
}

/**
 * The providers a bare id may be routed to: its declared owners less the metered ones, which own it
 * only where nothing else does. A Claude API key never does, since a bare Claude id always has the
 * app's own sign-in to pass to; the OpenAI API does where no plan declares the model. A qualified id
 * keeps the one owner it names.
 */
export function bareOwners(id: string, cfg: Config): string[] {
  const owners = declaredBy(id, cfg);
  if (qualifiedModel(id, cfg)) return owners;
  const plan = owners.filter((name) => !metered(cfg.providers[name]));
  if (plan.length) return plan;
  return owners.filter((name) => cfg.providers[name]?.type !== "anthropic");
}

/** Whether a provider's models are only ever generated as `<model>-<provider>` workers on qualified ids. */
export function namedOnly(provider: Config["providers"][string] | undefined): boolean {
  return provider?.type === "anthropic" && provider.auth === "api-key";
}

/**
 * The model Claude Code's own side requests (search, titles, classifiers) run on when nothing else
 * answers them: Claude Code's small default, the one a session with no `smallFast` slot sends them
 * to (Haiku 5.5, measured 2026-10-08; `claude-haiku-4-5` before it, ARCHITECTURE §4).
 */
export const CLAUDE_SMALL_MODEL = "claude-haiku-5-5";

/**
 * The configured native Claude providers a side request may fall back to as a last resort: signed-in
 * subscription pools only. A per-token API key is `namedOnly` (above), so falling back to it would
 * move traffic onto a bill nobody asked for.
 */
export function claudeLastResortProviders(cfg: Config): string[] {
  return Object.entries(cfg.providers)
    .filter(([, provider]) => provider.type === "anthropic" && isTargetProvider(provider) && !namedOnly(provider))
    .map(([name]) => name);
}

/**
 * The native Claude account pool a bare `claude-*` id belongs to when nothing declares it: the first
 * pool provider in config order (`auth: "claude-code"`, `accountPool: true`, a target, never an API
 * key), or null when rotation is off everywhere. A pool owns every Claude id, not only the ones its
 * `models` list ticked: that list is a snapshot of what Anthropic listed when the provider was saved,
 * so a model released later, or one the person unticked, would otherwise leave on the app's own
 * login with no rotation (ARCHITECTURE §5, 2026-11-14).
 */
export function claudePoolProvider(cfg: Config): string | null {
  return claudeLastResortProviders(cfg)[0] ?? null;
}

/** Whether this configured provider serves the OpenAI ingress but cannot take routed requests. */
export function ingressOnly(cfg: Config, name: string): boolean {
  const provider = cfg.providers[name];
  return provider?.type === "anthropic" && !isTargetProvider(provider);
}

/** A colon is a qualifier only when its prefix is a configured owner of the remaining id.
 * Otherwise the whole id (including Ollama's qwen3:8b) keeps its existing meaning. A pin rides on
 * the provider half (`anthropic#3f2a9c1b:claude-opus-5-5`) and is returned beside the bare model:
 * it selects a stored account at send time and never reaches the upstream. */
export function qualifiedModel(id: string, cfg: Config): { provider: string; model: string; accountPin?: string } | null {
  return exactQualified(modelBase(id, cfg), cfg);
}

/** `qualifiedModel` for an id whose effort is already off: `@` in it belongs to the model. */
function exactQualified(base: string, cfg: Config): { provider: string; model: string; accountPin?: string } | null {
  const pinned = pinnedBase(base);
  if (pinned) {
    return Object.hasOwn(cfg.providers, pinned.provider) && rawDeclaredBy(pinned.model, cfg).includes(pinned.provider) ? pinned : null;
  }
  const colon = base.indexOf(":");
  if (colon <= 0) return null;
  const provider = base.slice(0, colon);
  const model = base.slice(colon + 1);
  return Object.hasOwn(cfg.providers, provider) && rawDeclaredBy(model, cfg).includes(provider) ? { provider, model } : null;
}

/**
 * A pinned account carried by a model id: `<provider>#<account-pin>:<model>`. The pin rides on the
 * provider half, so qualification still selects one declaration and the model half stays the bare
 * upstream id. Parsed without the config; `qualifiedModel` checks the provider declares the model.
 */
export function pinnedModel(id: string): { provider: string; model: string; accountPin: string } | null {
  return pinnedBase(id.split("@")[0]!);
}

function pinnedBase(base: string): { provider: string; model: string; accountPin: string } | null {
  const m = /^([A-Za-z0-9._-]+)#([A-Za-z0-9._-]+):(.+)$/.exec(base);
  return m ? { provider: m[1]!, model: m[3]!, accountPin: m[2]! } : null;
}

/** Whether `candidate`, taken whole, is an id some provider declares (bare or `provider:model`). */
function isDeclaredId(candidate: string, cfg: Config): boolean {
  return rawDeclaredBy(candidate, cfg).length > 0 || exactQualified(candidate, cfg) !== null;
}

/**
 * Cut a requested id into the model and its effort: `<model>` or `<model>@<effort>`.
 *
 * `@` is the effort separator, but a gateway can also put one inside a model id: magpie names a
 * context variant `cursor/claude-sonnet-5-5@1m`. Cutting at the first `@` left the model half
 * declared by nobody. So a declared id wins whole, then the cut moves left one `@` at a time (the
 * effort is the tail after the last `@` that leaves a declared id, so `x@1m@high` is `x@1m` at
 * `high`). An id nothing declares keeps the old reading, cut at the first `@`: a prefix rule or a
 * marker target may still place it.
 */
export function splitModelEffort(id: string, cfg: Config): { base: string; effort: string | undefined } {
  const first = id.indexOf("@");
  if (first <= 0) return { base: id, effort: undefined };
  if (isDeclaredId(id, cfg)) return { base: id, effort: undefined };
  for (let at = id.lastIndexOf("@"); at > 0; at = id.lastIndexOf("@", at - 1)) {
    const candidate = id.slice(0, at);
    if (isDeclaredId(candidate, cfg)) return { base: candidate, effort: id.slice(at + 1) || undefined };
  }
  return { base: id.slice(0, first), effort: id.slice(first + 1) || undefined };
}

/** The model half of a requested id (see `splitModelEffort`). */
export function modelBase(id: string, cfg: Config): string {
  return splitModelEffort(id, cfg).base;
}

export type ModelIdSaveWarning = { id: string; code: "would-split" | "unroutable" };

/**
 * Warnings before saving models on a provider: an id with `@` that nothing declares whole yet would
 * have been read as `<model>@<effort>` until this save registers the full string; one that stays
 * unroutable after the save should not be written.
 */
export function modelIdsSaveWarnings(cfg: Config, providerName: string, incoming: { id: string }[]): ModelIdSaveWarning[] {
  const out: ModelIdSaveWarning[] = [];
  if (!incoming.length || !cfg.providers[providerName]) return out;
  const tentative = structuredClone(cfg);
  const provider = tentative.providers[providerName]!;
  const existing = new Map((provider.models ?? []).map((m) => [m.id, m]));
  provider.models = incoming.map((m) => ({ ...existing.get(m.id), ...m, id: m.id }));
  for (const { id } of incoming) {
    if (!id.includes("@")) continue;
    if (isDeclaredId(id, tentative)) {
      if (!isDeclaredId(id, cfg)) {
        const before = splitModelEffort(id, cfg);
        if (before.base !== id) out.push({ id, code: "would-split" });
      }
      continue;
    }
    out.push({ id, code: "unroutable" });
  }
  return out;
}

/** Declared owners, including ingress-only providers. Qualified ids select one declared owner;
 * dated and undated forms match just as they do for slots. Never guess an ambiguous bare id. */
export function declaredBy(id: string, cfg: Config): string[] {
  const base = modelBase(id, cfg);
  const qualified = exactQualified(base, cfg);
  return qualified ? [qualified.provider] : rawDeclaredBy(base, cfg);
}

export function rawDeclaredBy(id: string, cfg: Config): string[] {
  const undated = id.replace(/-\d{8}$/, "");
  const owners: string[] = [];
  for (const [name, provider] of Object.entries(cfg.providers)) {
    const models = provider.models;
    if (!models?.length) continue;
    if (models.some((m) => m.id === id || m.id === undated || m.id.replace(/-\d{8}$/, "") === undated)) owners.push(name);
  }
  return owners;
}

/** The one provider declaring this id, or null when none or several do. */
export function soleOwner(id: string, cfg: Config): string | null {
  const owners = bareOwners(id, cfg);
  return owners.length === 1 ? owners[0]! : null;
}

// The CLI's `--effort` takes the same five; Opus, Sonnet and Haiku 5.5 answered `xhigh` (requests.jsonl, 2026-10-14, #56).
const ANTHROPIC_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];
const CHATGPT_DEFAULT_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];

/** Shared catalog for the GUI: model-specific values override provider defaults. */
export function effortLevels(cfg: Config): { providers: Record<string, { default: string[]; models?: Record<string, string[]> }> } {
  const providers: Record<string, { default: string[]; models?: Record<string, string[]> }> = {
    anthropic: { default: ANTHROPIC_EFFORT_LEVELS },
  };
  for (const [name, provider] of Object.entries(cfg.providers)) {
    if (provider.type === "chatgpt") {
      // The backend's catalogue is the truth about which models exist and what each supports, but
      // it lives behind a login and a network call, so the measured fallback list carries the
      // per-model ladders (ultra on astra/sol/5.6 terra+sol, not on either Luna) and any config
      // entries the user has saved override them.
      const models: Record<string, string[]> = Object.fromEntries(
        CHATGPT_FALLBACK_MODELS.filter((model) => model.effortLevels !== undefined).map((model) => [model.id, [...model.effortLevels!]]),
      );
      for (const model of provider.models ?? []) if (model.effortLevels !== undefined) models[model.id] = [...model.effortLevels];
      providers[name] = { default: CHATGPT_DEFAULT_EFFORT_LEVELS, ...(Object.keys(models).length ? { models } : {}) };
      continue;
    }
    const modelLevels = Object.fromEntries(
      (provider.models ?? [])
        .filter((model) => model.effortLevels !== undefined)
        .map((model) => [model.id, [...model.effortLevels!]]),
    );
    if (provider.type === "command-code") {
      // Each model's ladder is the catalog's `reasoningEfforts`, saved by the probe. A model
      // without one is sent no effort unless it is a Claude model routed over Provider API.
      const models = { ...modelLevels };
      if ((provider.transport ?? "provider") === "provider") {
        for (const model of provider.models ?? []) {
          if (model.effortLevels === undefined && (model.wire === "anthropic" || /^claude-/i.test(model.id))) {
            models[model.id] = [...ANTHROPIC_EFFORT_LEVELS];
          }
        }
      }
      providers[name] = { default: [], ...(Object.keys(models).length ? { models } : {}) };
      continue;
    }
    if (provider.type === "openai-compatible") {
      providers[name] = {
        default: provider.caps?.reasoning === "effort" ? (provider.caps.effortLevels ?? []) : [],
        ...(Object.keys(modelLevels).length ? { models: modelLevels } : {}),
      };
      continue;
    }
    if (provider.type === "google") {
      // Gemini exposes its ladder per model (the probe fills `effortLevels`); there is no
      // provider-wide default, so the union of what the models declared is the fallback.
      const levels = [...new Set((provider.models ?? []).flatMap((model) => model.effortLevels ?? []))];
      providers[name] = { default: levels, ...(Object.keys(modelLevels).length ? { models: modelLevels } : {}) };
      continue;
    }
    if (provider.type === "anthropic") {
      providers[name] = { default: ANTHROPIC_EFFORT_LEVELS };
      continue;
    }
    if (provider.type === "grok") {
      // The proxy's listing gives each model its ladder (the probe saves it); a model it has not
      // described gets the common one, which is also what the adapter sends it.
      providers[name] = { default: [...GROK_EFFORT_LEVELS], ...(Object.keys(modelLevels).length ? { models: modelLevels } : {}) };
      continue;
    }
    if (provider.type === "antigravity-cli") {
      // A model takes the thought levels the probe saved for it; one without takes agy's ladder.
      providers[name] = { default: [...AGY_EFFORT_LEVELS], ...(Object.keys(modelLevels).length ? { models: modelLevels } : {}) };
      continue;
    }
    const preset = provider.preset ? PRESETS.find((entry) => entry.id === provider.preset) : undefined;
    providers[name] = {
      default: resolveCompatibleCaps(preset ? { effortLevels: preset.effortLevels, thinking: preset.thinking, ...(preset.serverTools ? { serverTools: true } : {}) } : undefined, provider.caps).effortLevels,
      ...(Object.keys(modelLevels).length ? { models: modelLevels } : {}),
    };
  }
  return { providers };
}

/**
 * Whether this provider executes Anthropic's server-side tools (`web_search`) itself, rather than
 * having them dropped on the way out. Only an anthropic-compatible provider whose preset or caps
 * say so, measured per provider. Two routes to the same vendor can differ: DeepSeek's own endpoint
 * runs it, while the same model through OpenCode Go does not.
 */
/**
 * Whether this provider executes Anthropic's server-side tools (`web_search`) itself, rather than
 * having them dropped on the way out. Only an anthropic-compatible provider whose preset or caps
 * say so, measured per provider (`serverTools` in compat.ts). Two routes to the same vendor can
 * differ: DeepSeek's own endpoint runs it, the same model through OpenCode Go does not.
 */
export function runsServerTools(cfg: Config, name: string): boolean {
  const provider = cfg.providers[name];
  // A routed native account still calls Anthropic's Messages API unchanged, so Anthropic executes
  // its own server tools. Only translated/compatible providers need an explicit measured capability.
  if (provider?.type === "anthropic") return isTargetProvider(provider);
  if (!provider || provider.type !== "anthropic-compatible") return false;
  const preset = provider.preset ? PRESETS.find((entry) => entry.id === provider.preset) : undefined;
  return resolveCompatibleCaps(preset ? { ...(preset.serverTools ? { serverTools: true } : {}) } : undefined, provider.caps).serverTools;
}

/**
 * Whether this provider can actually run a web search: measured capability, not an assumption from
 * the vendor name. Native and compatible providers through server tools (above), ChatGPT through its
 * hosted search, an `openai-compatible` provider never: its web plugin is a vendor extension, and
 * OpenCode Go's silently ignores it, leaving the model to answer with invented results. A configured
 * `webSearch` backend is deliberately not counted: it serves the search for the session, but a model
 * still cannot search by itself, which is what a slot points at.
 */
export function answersWebSearch(cfg: Config, name: string): boolean {
  if (cfg.providers[name]?.type === "chatgpt") return true;
  return runsServerTools(cfg, name);
}

/** Rules the config accepts but routing ignores, one sentence each. */
export function targetWarnings(cfg: Config): string[] {
  const warnings: string[] = [];
  for (const [alias, route] of Object.entries(cfg.routes)) {
    if (ingressOnly(cfg, route.provider)) warnings.push(`route "${alias}" names "${route.provider}", which serves the OpenAI ingress only; requests for it pass through to Anthropic`);
  }
  for (const rule of cfg.direct) {
    if (ingressOnly(cfg, rule.provider)) warnings.push(`direct rule "${rule.prefix}" names "${rule.provider}", which serves the OpenAI ingress only; requests it matches pass through to Anthropic`);
  }
  return warnings;
}
