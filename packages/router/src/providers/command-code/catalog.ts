// The model catalog the Command Code CLI fetches from its API and caches on disk. Two facts come
// from it: each model's effort ladder (`reasoningEfforts`), and the id's exact spelling. The API
// matches ids case-sensitively — `zai-org/glm-5.3` (as `--list-models` prints it) is 403 "Model/
// provider not recognized", `zai-org/GLM-5.3` answers (measured 2026-11-29, ARCHITECTURE §4f).

import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const COMMAND_CODE_API = "https://api.commandcode.ai";

export type CommandCodeCatalog = {
  /** Lower-cased id or alias → the catalog's own id. */
  ids: Map<string, string>;
  /** Lower-cased id or alias → effort levels; `[]` is a model that takes no effort. */
  efforts: Map<string, string[]>;
  /** Lower-cased id or alias → the catalog's display name ("DeepSeek V4.1 Flash Ultrafast"). */
  names: Map<string, string>;
};

const EMPTY: CommandCodeCatalog = { ids: new Map(), efforts: new Map(), names: new Map() };
let cached: { file: string; mtimeMs: number; catalog: CommandCodeCatalog } | undefined;

/** The CLI names the cache file after the API base URL it was fetched from. */
export function catalogFile(home = join(homedir(), ".commandcode"), base = COMMAND_CODE_API): string {
  return join(home, "cache", "model-catalog", "v1", `catalog-${createHash("sha256").update(base).digest("hex").slice(0, 16)}.json`);
}

/** Read again only when the CLI has rewritten the file. A missing or unreadable file is an empty catalog. */
export async function readCommandCodeCatalog(home?: string, base?: string): Promise<CommandCodeCatalog> {
  const file = catalogFile(home, base);
  let mtimeMs: number;
  try {
    mtimeMs = (await stat(file)).mtimeMs;
  } catch {
    return EMPTY;
  }
  if (cached?.file === file && cached.mtimeMs === mtimeMs) return cached.catalog;
  let data: unknown;
  try {
    data = (JSON.parse(await readFile(file, "utf8")) as { body?: { data?: unknown } }).body?.data;
  } catch {
    return EMPTY;
  }
  const catalog: CommandCodeCatalog = { ids: new Map(), efforts: new Map(), names: new Map() };
  if (Array.isArray(data)) {
    for (const entry of data as { id?: unknown; aliases?: unknown; reasoningEfforts?: unknown; name?: unknown; display?: { label?: unknown } }[]) {
      if (typeof entry?.id !== "string" || !entry.id) continue;
      const efforts = Array.isArray(entry.reasoningEfforts)
        ? entry.reasoningEfforts.filter((level): level is string => typeof level === "string")
        : entry.reasoningEfforts === null ? [] : undefined;
      const label = typeof entry.display?.label === "string" && entry.display.label.trim() ? entry.display.label.trim()
        : typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : undefined;
      const keys = [entry.id, ...(Array.isArray(entry.aliases) ? entry.aliases.filter((alias): alias is string => typeof alias === "string") : [])];
      for (const name of keys) {
        const key = name.toLowerCase();
        if (!catalog.ids.has(key)) catalog.ids.set(key, entry.id);
        if (efforts && !catalog.efforts.has(key)) catalog.efforts.set(key, efforts);
        if (label && !catalog.names.has(key)) catalog.names.set(key, label);
      }
    }
  }
  cached = { file, mtimeMs, catalog };
  return catalog;
}

/** The id as the API knows it. An id the catalog does not list goes out as configured. */
export async function wireModelId(model: string, home?: string): Promise<string> {
  return (await readCommandCodeCatalog(home)).ids.get(model.toLowerCase()) ?? model;
}
