// How much of the Antigravity agent's Gemini quota is used, for the status bar's and the dashboard's
// limits rows.
//
// The only source is the official CLI's own subcommand `agy usage --output-format json` (measured
// 2026-12-09, agy 1.5.27): no session, no prompt, about 3.4 s, no tokens. agy's credential files are
// never read and no Google API is called here. Measured answer (trimmed):
//   {"status":"SUCCESS","command":{"name":"usage","data":{"groups":[
//     {"name":"Gemini Models","buckets":[
//        {"id":"gemini-weekly","window":"weekly","remaining_fraction":0.598,"reset_time":"2026-12-13T04:02:54Z"},
//        {"id":"gemini-5h","window":"5h","remaining_fraction":0.876,"reset_time":"2026-12-09T06:04:20Z"}]},
//     {"name":"Claude and GPT models","buckets":[
//        {"id":"3p-weekly","window":"weekly","remaining_fraction":1},
//        {"id":"3p-5h","window":"5h","remaining_fraction":1}]}]}}}
// The quota is per group (every Gemini model shares it). A bucket with no reset, or a reset at the
// epoch, has nothing used and no reset pending.

import { execFile } from "node:child_process";
import os from "node:os";
import { redactErrorText, redactTokenLike } from "../../redact.ts";
import { agyEnvironment, findAgy } from "./index.ts";

/** One window as `/api/limits` reads it; `read_at` (epoch ms) is internal and stripped there. */
export type AgyWindow = {
  kind: "five_hour" | "seven_day" | "scoped";
  label?: string;
  used_percent: number;
  window_minutes: number;
  reset_at?: number;
  read_at?: number;
};

/** One read is not worth more than this, and agy is not asked more often than the floor below. */
const READ_TIMEOUT_MS = 15_000;
const MIN_TTL_MS = 60_000;
const DEFAULT_TTL_MS = 5 * 60_000;

/** The windows of one agent provider, and whether they are kept from before a failed read. */
export type AgyUsageReading = { windows: AgyWindow[]; stale: boolean };

/**
 * The windows the answer's groups carry: "Gemini Models" as the plan's five-hour and weekly windows,
 * the "Claude and GPT models" group as scoped "3P" ones only while some of it is used. Null when the
 * body is not a successful answer or carries no Gemini window, so the caller keeps its last good one.
 */
export function agyWindowsFromOutput(text: string, readAt?: number): AgyWindow[] | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(body) || (body.status !== undefined && body.status !== "SUCCESS")) return null;
  const data = isObject(body.command) && isObject(body.command.data) ? body.command.data : null;
  if (!data || !Array.isArray(data.groups)) return null;
  const own: AgyWindow[] = [];
  const thirdParty: AgyWindow[] = [];
  for (const group of data.groups) {
    if (!isObject(group) || typeof group.name !== "string" || !Array.isArray(group.buckets)) continue;
    const gemini = /gemini/i.test(group.name);
    for (const bucket of group.buckets) {
      if (!isObject(bucket)) continue;
      const minutes = bucket.window === "5h" ? 300 : bucket.window === "weekly" ? 10080 : undefined;
      const remaining = bucket.remaining_fraction;
      if (minutes === undefined || typeof remaining !== "number" || !Number.isFinite(remaining)) continue;
      const used = Math.round((1 - Math.min(1, Math.max(0, remaining))) * 1000) / 10;
      // Epoch 0 (or no time at all) means nothing is pending: a reset in the past would read as a passed window.
      const at = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : NaN;
      const window: AgyWindow = {
        kind: minutes === 300 ? "five_hour" : "seven_day",
        used_percent: used,
        window_minutes: minutes,
        ...(Number.isFinite(at) && at > 0 ? { reset_at: Math.round(at / 1000) } : {}),
        ...(readAt !== undefined ? { read_at: readAt } : {}),
      };
      if (gemini) own.push(window);
      else if (remaining < 1) thirdParty.push({ ...window, kind: "scoped", label: "3P" });
    }
  }
  if (!own.length) return null;
  const rank = (w: AgyWindow) => (w.kind === "five_hour" ? 0 : 1);
  return [...own.sort((a, b) => rank(a) - rank(b)), ...thirdParty.sort((a, b) => (a.window_minutes ?? 0) - (b.window_minutes ?? 0))];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

type Entry = { cli: string; last: AgyWindow[]; ok: boolean; at: number; inFlight?: Promise<AgyUsageReading> };

export type AgyUsageOptions = {
  now?: () => number;
  /** Refresh interval; never below one minute. */
  ttlMs?: number;
  timeoutMs?: number;
  routerPort?: () => number | undefined;
  warn?: (message: string) => void;
};

/**
 * Per-provider Gemini quota, read with `agy usage` at most once per interval, one read in flight at a
 * time. A failed read keeps the last good windows and marks them stale.
 */
export class AgyUsage {
  private readonly entries = new Map<string, Entry>();
  private readonly opts: AgyUsageOptions;

  constructor(opts: AgyUsageOptions = {}) {
    this.opts = opts;
  }

  /** The provider's windows; empty when agy is not installed or nothing has been read yet. */
  async read(name: string, explicitCli?: string): Promise<AgyUsageReading> {
    const cli = findAgy(explicitCli);
    if (!cli) return { windows: [], stale: false };
    let entry = this.entries.get(name);
    // A provider pointed at another binary starts empty.
    if (!entry || entry.cli !== cli) {
      entry = { cli, last: [], ok: true, at: Number.NEGATIVE_INFINITY };
      this.entries.set(name, entry);
    }
    const now = (this.opts.now ?? Date.now)();
    const ttl = Math.max(MIN_TTL_MS, this.opts.ttlMs ?? DEFAULT_TTL_MS);
    if (now - entry.at < ttl) return { windows: entry.last, stale: !entry.ok && entry.last.length > 0 };
    if (entry.inFlight) return entry.inFlight;
    const current = entry;
    const task = this.fetchOne(name, current).finally(() => {
      current.at = (this.opts.now ?? Date.now)();
      delete current.inFlight;
    });
    current.inFlight = task;
    return task;
  }

  private async fetchOne(name: string, entry: Entry): Promise<AgyUsageReading> {
    const readAt = (this.opts.now ?? Date.now)();
    try {
      const out = await run(entry.cli, this.opts.timeoutMs ?? READ_TIMEOUT_MS, this.opts.routerPort?.());
      const windows = agyWindowsFromOutput(out, readAt);
      if (!windows) throw new Error("no Gemini quota in the answer");
      entry.last = windows;
      entry.ok = true;
    } catch (error) {
      entry.ok = false;
      const detail = redactErrorText(redactTokenLike(error instanceof Error ? error.message : String(error)), [], 300);
      this.opts.warn?.(`agy usage ${name}: ${detail}`);
    }
    return { windows: entry.last, stale: !entry.ok && entry.last.length > 0 };
  }
}

/** `agy usage --output-format json`, no shell, bounded; resolves with stdout. */
function run(cli: string, timeoutMs: number, routerPort?: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cli, ["usage", "--output-format", "json"], {
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      cwd: os.tmpdir(),
      env: agyEnvironment(process.env, routerPort),
      windowsHide: true,
      shell: false,
    }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}
