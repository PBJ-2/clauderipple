import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { writeJsonAtomic } from "../../locked-file.ts";
import type { ChatGptCredential } from "./accounts.ts";

export const RESET_INTERVAL_MS = 15 * 60_000;
const WARN_MS = 48 * 60 * 60_000;
const USAGE = "/wham/usage";
const CREDITS = "/wham/rate-limit-reset-credits";
export type ResetReading = { count: number; expires_at?: number };
type Entry = ResetReading & { checkedAt: number; unknown?: true; notifiedCount: number; unidentified: number; notified: string[]; warned: string[] };
type Alert = "available" | "expiring";
type Source = {
  storedCredentials(): Promise<ChatGptCredential[]>;
  fetchWham(path: typeof USAGE | typeof CREDITS, credential: ChatGptCredential, init: Pick<RequestInit, "signal" | "redirect">): Promise<Response>;
};

const scripts: Record<Alert, string> = {
  available: 'display notification "A ChatGPT rate-limit reset is available." with title "ClaudeRipple"',
  expiring: 'display notification "A ChatGPT rate-limit reset expires within 48 hours." with title "ClaudeRipple"',
};
async function notify(kind: Alert): Promise<void> {
  if (process.platform === "darwin") await promisify(execFile)("/usr/bin/osascript", ["-e", scripts[kind]], { timeout: 5000 });
}

const record = (value: unknown): Record<string, unknown> | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const countOf = (value: unknown): number | undefined => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const dateOf = (value: unknown): number => typeof value === "string" ? Date.parse(value) : NaN;
const hashOf = (id: string): string => createHash("sha256").update(id).digest("hex");

function availableCredits(body: unknown, accountId: string, count: number, now: number): Map<string, number | undefined> | undefined {
  const list = record(body);
  if (!list || ("account_id" in list && list.account_id !== accountId) || countOf(list.available_count) !== count || !Array.isArray(list.credits)) return undefined;
  const available = new Map<string, number | undefined>();
  for (const raw of list.credits) {
    const credit = record(raw);
    if (!credit || typeof credit.id !== "string" || !credit.id || typeof credit.status !== "string" ||
      typeof credit.reset_type !== "string" || !Number.isFinite(dateOf(credit.granted_at))) return undefined;
    // The Codex schema names the status field; "available" is assumed redeemable (no live positive balance observed).
    if (credit.status !== "available") continue;
    const expiry = credit.expires_at == null ? undefined : dateOf(credit.expires_at);
    if (expiry !== undefined && !Number.isFinite(expiry)) return undefined;
    if (expiry === undefined || expiry > now) available.set(hashOf(credit.id), expiry);
  }
  return available.size === count ? available : undefined;
}

/** One watcher for the shared stored accounts, not one timer per provider or per limits reader. */
export class ResetAlerts {
  private entries = new Map<string, Entry>();
  private timer: NodeJS.Timeout | undefined;
  private controller: AbortController | undefined;
  private active: Source | undefined;
  private running = false;
  private backoffUntil = 0;
  private readonly now: () => number;
  private readonly notify: (kind: Alert) => void;
  private readonly file: string;
  private readonly source: () => Source | undefined;
  private readonly warn: ((message: string) => void) | undefined;

  constructor(file: string, source: () => Source | undefined,
    options: { now?: () => number; notify?: (kind: Alert) => void; warn?: (message: string) => void } = {}) {
    this.file = file;
    this.source = source;
    this.now = options.now ?? Date.now;
    this.notify = options.notify ?? notify;
    this.warn = options.warn;
    try {
      const saved = record(JSON.parse(readFileSync(file, "utf8")));
      const hashes = (value: unknown) => Array.isArray(value) ? value.filter((h): h is string => typeof h === "string" && /^[a-f0-9]{64}$/.test(h)) : [];
      for (const [id, raw] of Object.entries(saved ?? {})) {
        const e = record(raw);
        const count = countOf(e?.count);
        if (count === undefined || typeof e?.checkedAt !== "number" || !Number.isFinite(e.checkedAt)) continue;
        const expiry = countOf(e.expires_at);
        this.entries.set(id, { count, checkedAt: e.checkedAt, ...(expiry === undefined ? {} : { expires_at: expiry }),
          notifiedCount: countOf(e.notifiedCount) ?? count, unidentified: countOf(e.unidentified) ?? 0,
          ...(e.unknown === true ? { unknown: true } : {}), notified: hashes(e.notified), warned: hashes(e.warned) });
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.warn?.("chatgpt reset alerts: could not read saved state");
    }
  }

  reconcile(enabled: boolean): void {
    const source = enabled ? this.source() : undefined;
    if (source === this.active) return;
    this.controller?.abort();
    clearTimeout(this.timer);
    this.active = source;
    this.controller = source && new AbortController();
    if (source) this.schedule(1000);
  }

  reading(ownerId: string): ResetReading | undefined {
    if (!this.controller) return undefined;
    const e = this.entries.get(ownerId);
    const now = this.now();
    if (!e?.count || e.unknown || e.checkedAt > now || now - e.checkedAt > 2 * RESET_INTERVAL_MS) return undefined;
    if (e.expires_at !== undefined && e.expires_at * 1000 <= now) return undefined;
    return { count: e.count, ...(e.expires_at === undefined ? {} : { expires_at: e.expires_at }) };
  }

  private schedule(delay: number): void {
    const ms = Math.max(delay, this.backoffUntil - this.now());
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.check(); }, Math.min(ms, 2 ** 31 - 1)).unref();
  }

  private async json(source: Source, path: typeof USAGE | typeof CREDITS, credential: ChatGptCredential, signal: AbortSignal): Promise<unknown> {
    try {
      const res = await source.fetchWham(path, credential, { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), redirect: "error" });
      if (res.status === 429) {
        const header = res.headers.get("retry-after")?.trim();
        const now = this.now();
        const delay = header && /^\d+$/.test(header) ? Number(header) * 1000 : dateOf(header) - now;
        this.backoffUntil = now + Math.max(RESET_INTERVAL_MS, Number.isFinite(delay) ? delay : 0);
      }
      if (res.ok) return await res.json();
      void res.body?.cancel().catch(() => {});
    } catch { /* No verified reading. */ }
    return undefined;
  }

  async check(): Promise<void> {
    const signal = this.controller?.signal;
    if (!signal || this.running) return;
    if (this.now() < this.backoffUntil) { this.schedule(0); return; }
    this.running = true;
    const next = new Map(this.entries);
    const claims: Record<Alert, (() => void)[]> = { available: [], expiring: [] };
    let changed = false;
    try {
      const source = this.active;
      if (!source) return;
      const credentials = await source.storedCredentials();
      for (const credential of credentials) {
        if (signal.aborted || this.now() < this.backoffUntil) break;
        const id = credential.ownerId;
        const previous = next.get(id);
        const usage = record(await this.json(source, USAGE, credential, signal));
        const count = usage?.account_id === credential.accountId ? countOf(record(usage?.rate_limit_reset_credits)?.available_count) : undefined;
        if (count === undefined) {
          if (previous && !previous.unknown) { next.set(id, { ...previous, unknown: true }); changed = true; }
          continue;
        }
        if (signal.aborted) break;
        const checkedAt = this.now();
        const credits = count ? availableCredits(await this.json(source, CREDITS, credential, signal), credential.accountId, count, this.now()) : undefined;
        const notified = new Set(previous?.notified);
        const warned = new Set(previous?.warned);
        const increase = Math.max(0, count - (previous?.notifiedCount ?? 0));
        // Match newly visible IDs against increases already announced without a usable list.
        const unidentified = previous?.unidentified ?? 0;
        let expiry: number | undefined;
        for (const [hash, expiresAt] of credits ?? []) {
          notified.add(hash);
          if (expiresAt === undefined) continue;
          expiry = Math.min(expiry ?? expiresAt, expiresAt);
          if (expiresAt - this.now() <= WARN_MS) warned.add(hash);
        }
        const entry: Entry = { count, checkedAt, ...(expiry === undefined ? {} : { expires_at: Math.floor(expiry / 1000) }),
          notifiedCount: count, unidentified: credits ? 0 : Math.min(count, unidentified + increase), notified: [...notified], warned: [...warned] };
        if (increase || notified.size > (previous?.notified.length ?? 0) + unidentified) claims.available.push(() => {
          entry.notifiedCount = previous?.notifiedCount ?? 0;
          entry.unidentified = unidentified;
          entry.notified = previous?.notified ?? [];
        });
        if (warned.size > (previous?.warned.length ?? 0)) claims.expiring.push(() => { entry.warned = previous?.warned ?? []; });
        next.set(id, entry);
        changed = true;
      }
      if (changed && !signal.aborted) {
        // Persist deduplication before alerting, so a restart never repeats a delivered alert.
        writeJsonAtomic(this.file, Object.fromEntries(next));
        this.entries = next;
        for (const kind of ["available", "expiring"] as const) {
          if (!claims[kind].length) continue;
          try { await this.notify(kind); } catch (error) {
            this.warn?.("chatgpt reset alerts: notification failed");
            // A timeout may already have displayed the alert. Only retry definite launch failures.
            if (typeof (error as NodeJS.ErrnoException)?.code !== "string") continue;
            for (const release of claims[kind]) release();
            writeJsonAtomic(this.file, Object.fromEntries(next));
          }
        }
      }
    } catch {
      this.warn?.("chatgpt reset alerts: check did not finish");
    } finally {
      this.running = false;
      if (this.controller) this.schedule(signal.aborted ? 1000 : RESET_INTERVAL_MS);
    }
  }
}
