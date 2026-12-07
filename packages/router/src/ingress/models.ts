// Models the OpenAI ingress can serve to Codex: Claude (native `anthropic` provider) and any
// Anthropic-compatible provider's models, plus the routes that point at them. Shared by
// `GET /v1/models` and by the Codex model catalog that puts these names in the Codex app picker.

import type { Config } from "../config.ts";
import { effortLevels } from "../admin.ts";
import { claudeSupportsEffort } from "./translate.ts";
import { isJudgeOnlyModel } from "../model-policy.ts";
import { qualifiedModel } from "../routing.ts";

export type IngressModel = { id: string; name?: string; provider: string; effortLevels: string[] };

export function ingressModels(cfg: Config): IngressModel[] {
  const levels = effortLevels(cfg).providers;
  const out = new Map<string, IngressModel>();
  const supportedLevels = (id: string, provider: string, explicit?: string[]): string[] | null => {
    if (isJudgeOnlyModel(id)) return null;
    const p = cfg.providers[provider];
    if (!p || (p.type !== "anthropic" && p.type !== "anthropic-compatible")) return null;
    const supported = explicit ?? levels[provider]?.models?.[id] ?? levels[provider]?.default ?? [];
    return p.type === "anthropic" && !claudeSupportsEffort(id) ? [] : supported;
  };
  // Every eligible provider that declares an id, in config order: a second one is what makes the id
  // ambiguous in the Codex picker, which shows one row per id.
  const declarers = new Map<string, { provider: string; name?: string; effortLevels: string[] }[]>();
  const add = (id: string, provider: string, name?: string, explicit?: string[]): void => {
    if (out.has(id)) return;
    const supported = supportedLevels(id, provider, explicit);
    if (!supported) return;
    out.set(id, { id, provider, ...(name ? { name } : {}), effortLevels: supported });
  };
  for (const [name, provider] of Object.entries(cfg.providers)) {
    for (const model of provider.models ?? []) {
      add(model.id, name, model.name, model.effortLevels);
      const supported = supportedLevels(model.id, name, model.effortLevels);
      const list = declarers.get(model.id) ?? [];
      if (supported && !list.some((d) => d.provider === name)) declarers.set(model.id, [...list, { provider: name, ...(model.name ? { name: model.name } : {}), effortLevels: supported }]);
    }
  }
  for (const [id, route] of Object.entries(cfg.routes)) {
    if (isJudgeOnlyModel(route.model)) continue;
    const target = cfg.providers[route.provider]?.models?.find((m) => m.id === route.model);
    add(id, route.provider, target?.name, target?.effortLevels);
  }
  const label = (provider: string): string => cfg.providers[provider]?.label || provider;
  const result: IngressModel[] = [];
  for (const entry of out.values()) {
    const owners = declarers.get(entry.id) ?? [];
    if (owners.length < 2) {
      result.push(entry);
      continue;
    }
    // The bare id keeps working, unchanged, for conversations and configs that already use it; the
    // rows below carry the provider in their name. No tag on it: the Codex picker is not localized.
    result.push(entry);
    for (const owner of owners) {
      const id = `${owner.provider}:${entry.id}`;
      // Only a spelling the router would read back as this provider's own declaration.
      if (qualifiedModel(id, cfg)?.provider !== owner.provider) continue;
      // Two providers left with the same name (the dashboard names every new API key "Claude API")
      // would give two identical rows; the key tells them apart, as the dashboard's own lists do.
      const shown = label(owner.provider);
      const clash = shown !== owner.provider && owners.some((o) => o.provider !== owner.provider && label(o.provider) === shown);
      result.push({ id, provider: owner.provider, name: `${owner.name ?? entry.id} (${clash ? `${shown} · ${owner.provider}` : shown})`, effortLevels: owner.effortLevels });
    }
  }
  return result;
}
