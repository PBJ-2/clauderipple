// Shared helpers for Command Code transports (Provider API, direct /alpha/generate, and CLI).

import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { headerValueProblem, type CommandCodeProvider } from "../../config.ts";
import { redactErrorText } from "../../redact.ts";

export const COMMAND_CODE_AUTH_HINT = "run `commandcode login` and try again";

export function commandCodeHome(): string {
  return path.join(os.homedir(), ".commandcode");
}

/** The key the CLI signed in with. `COMMAND_CODE_API_KEY` wins, as it does for the CLI. */
export async function readCommandCodeKey(home = commandCodeHome()): Promise<string | undefined> {
  const env = process.env.COMMAND_CODE_API_KEY?.trim();
  return env || readCommandCodeLoginKey(home);
}

export async function readCommandCodeLoginKey(home = commandCodeHome()): Promise<string | undefined> {
  try {
    const json = JSON.parse(await readFile(path.join(home, "auth.json"), "utf8")) as { apiKey?: unknown };
    return typeof json.apiKey === "string" && json.apiKey.trim() ? json.apiKey.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Studio API key for the documented `"provider"` transport (`cfg.apiKey` or `COMMAND_CODE_API_KEY`).
 * Intentionally never reads `~/.commandcode/auth.json` so CLI OAuth/login credentials stay isolated.
 */
export function resolveProviderKey(cfg: Pick<CommandCodeProvider, "apiKey">): string | undefined {
  const configured = typeof cfg.apiKey === "string" ? cfg.apiKey.trim() : "";
  if (configured) return configured;
  const env = process.env.COMMAND_CODE_API_KEY?.trim();
  return env || undefined;
}

/** Validates that `Authorization: Bearer <key>` can be sent as an HTTP header without throwing. */
export function validateCommandCodeKey(key: string): string | null {
  return headerValueProblem(`Bearer ${key}`);
}

/**
 * Builds an error redactor that catches raw secrets as well as newline-folded, stripped, or
 * JSON-escaped forms after whitespace normalisation.
 */
export function redactorFor(secrets: readonly string[], max = 2000): (text: string) => string {
  const expanded: string[] = [];
  for (const secret of secrets) {
    if (!secret) continue;
    expanded.push(secret);
    const collapsed = secret.replace(/\s+/g, " ").trim();
    const stripped = secret.replace(/[\r\n]+/g, "");
    const escaped = JSON.stringify(secret).slice(1, -1);
    for (const variant of [collapsed, stripped, escaped]) {
      if (variant && (variant.length >= 6 || variant === secret)) expanded.push(variant);
    }
  }
  return (text: string): string => redactErrorText(text, expanded, max);
}

/** CMD_ZDR=1 enforces ZDR; otherwise follow the CLI's saved zero-data-retention preference. */
export async function zeroDataRetention(home = commandCodeHome()): Promise<boolean> {
  if (process.env.CMD_ZDR === "1") return true;
  try {
    return (JSON.parse(await readFile(path.join(home, "zero-data-retention.json"), "utf8")) as { enabled?: unknown }).enabled === true;
  } catch {
    return false;
  }
}

/** Deduplicated non-empty stop sequences requested by Anthropic Messages (`stop_sequences`). */
export function normalizeStopSequences(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry === "string" && entry.length > 0 && !seen.has(entry)) {
      seen.add(entry);
      out.push(entry);
    }
  }
  return out;
}

/**
 * Buffers only the tail of streamed assistant text needed to detect split `stop_sequences`, emits
 * text strictly before the earliest match, and discards the matched sequence and trailing output.
 */
export class StopSequenceFilter {
  private readonly sequences: string[];
  private readonly keep: number;
  private pending = "";
  private stopped = false;

  constructor(sequences: readonly string[]) {
    this.sequences = sequences.filter((s) => s.length > 0);
    this.keep = this.sequences.length ? Math.max(...this.sequences.map((s) => s.length)) - 1 : 0;
  }

  get active(): boolean {
    return this.sequences.length > 0;
  }

  get matchedStop(): boolean {
    return this.stopped;
  }

  push(chunk: string): { emit: string; matched?: string } {
    if (this.stopped || !chunk) return { emit: "" };
    if (!this.active) return { emit: chunk };
    this.pending += chunk;
    let bestIdx = -1;
    let bestSeq: string | undefined;
    for (const seq of this.sequences) {
      const idx = this.pending.indexOf(seq);
      if (idx >= 0 && (bestIdx < 0 || idx < bestIdx)) {
        bestIdx = idx;
        bestSeq = seq;
      }
    }
    if (bestSeq !== undefined) {
      const emit = this.pending.slice(0, bestIdx);
      this.pending = "";
      this.stopped = true;
      return { emit, matched: bestSeq };
    }
    if (this.pending.length <= this.keep) return { emit: "" };
    const safeLen = this.pending.length - this.keep;
    const emit = this.pending.slice(0, safeLen);
    this.pending = this.pending.slice(safeLen);
    return { emit };
  }

  flush(): string {
    if (this.stopped) return "";
    const rest = this.pending;
    this.pending = "";
    return rest;
  }
}

export type ChatFinishResult =
  | { finishReason: "stop" | "length" | "tool_calls" }
  | { error: string; code?: string };

/**
 * Maps Command Code / AI SDK finish reasons cleanly: normalized `finishReason` takes priority
 * over backend-specific `rawFinishReason`, and error / content-filter / unknown terminations fail
 * instead of masquerading as completed `end_turn` answers.
 */
export function chatFinish(finishReason?: string, rawFinishReason?: string): ChatFinishResult {
  const normalized = (finishReason ?? "").trim().toLowerCase();
  const raw = (rawFinishReason ?? "").trim().toLowerCase();
  const effective = normalized || raw;
  if (effective === "tool-calls" || effective === "tool_calls" || effective === "tool_use" || effective === "function_call") {
    return { finishReason: "tool_calls" };
  }
  if (effective === "length" || effective === "max_tokens" || effective === "max_output_tokens" || effective === "max_tokens_exceeded") {
    return { finishReason: "length" };
  }
  if (effective === "stop" || effective === "end_turn" || effective === "stop_sequence" || effective === "complete") {
    return { finishReason: "stop" };
  }
  if (effective === "content-filter" || effective === "content_filter") {
    return { error: "Command Code stopped due to content filtering." };
  }
  if (effective === "error") {
    return { error: "Command Code stream finished with an error.", code: "server_is_overloaded" };
  }
  return {
    error: `Command Code stream ended with unexpected finish reason "${effective || "unknown"}".`,
    code: "server_is_overloaded",
  };
}

/** HTTP status Anthropic clients expect for each mapped failure type. */
export function failureStatus(failure: { type?: string } | undefined): number {
  return failure?.type === "invalid_request_error" ? 400
    : failure?.type === "rate_limit_error" ? 429
    : failure?.type === "overloaded_error" ? 529
    : 502;
}
