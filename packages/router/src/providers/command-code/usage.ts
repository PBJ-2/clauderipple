// How much of a Command Code plan is used, for the status bar's limits row and the picker.
//
// Two reads with the key `commandcode login` saved (measured 2026-11-29 on a Go plan, CLI 1.93.5;
// the CLI's `/usage` reads the same routes):
//   GET /alpha/billing/credits →
//     {"credits":{"monthlyCredits":6.60,"purchasedCredits":0,"freeCredits":0,…},
//      "windowLimits":{"limited":true,"fiveHour":{"used":0.074,"cap":3,"exceeded":false,"resetAt":<ms>},
//                      "weekly":{"used":0.086,"cap":6,"exceeded":false,"resetAt":<ms>}}}
//   GET /alpha/billing/subscriptions →
//     {"data":{"planId":"individual-go-v1","currentPeriodStart":"…","currentPeriodEnd":"…",…}}
// `monthlyCredits` is what is left of the month's allowance, in dollars. The allowance itself is not
// in either answer; the CLI keeps it per plan (PLAN_CREDITS below), and this period's spend
// (`/alpha/usage/summary`: 3.39 used + 6.60 left) agrees with Go's 10.

import type { CommandCodeProvider } from "../../config.ts";
import type { FetchLike } from "../google/antigravity.ts";
import { UsageCache, type UsageWindow } from "../usage-cache.ts";
import { readCommandCodeKey } from "./api.ts";
import { COMMAND_CODE_API } from "./catalog.ts";
import { validateCommandCodeKey } from "./shared.ts";

const CREDITS = "/alpha/billing/credits";
const SUBSCRIPTIONS = "/alpha/billing/subscriptions";
const FIVE_HOURS = 5 * 60;
const WEEK = 7 * 24 * 60;
const MONTH = 30 * 24 * 60;

/** Monthly credits in dollars per plan, as the CLI 1.93.5 lists them. A versioned id matches its base. */
export const PLAN_CREDITS: Record<string, number> = {
  "individual-go": 10, "individual-go-v1": 10, "individual-goat": 70, "individual-pro": 30,
  "individual-pro-v1": 80, "individual-provider": 15, "individual-max": 150, "individual-ultra": 300, "teams-pro": 40,
};

export function planCredits(planId: string): number | undefined {
  if (PLAN_CREDITS[planId] !== undefined) return PLAN_CREDITS[planId];
  const base = Object.keys(PLAN_CREDITS).sort((a, b) => b.length - a.length).find((key) => planId.startsWith(`${key}-`));
  return base === undefined ? undefined : PLAN_CREDITS[base];
}

const num = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;
const record = (value: unknown): Record<string, unknown> | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function capWindow(raw: unknown, kind: UsageWindow["kind"], window_minutes: number): UsageWindow | undefined {
  const w = record(raw);
  const used = num(w?.used);
  const cap = num(w?.cap);
  if (used === undefined || cap === undefined || cap <= 0) return undefined;
  const percent = w?.exceeded === true ? Math.max(100, (used / cap) * 100) : (used / cap) * 100;
  const reset = num(w?.resetAt);
  return { kind, used_percent: percent, window_minutes, ...(reset !== undefined ? { reset_at: Math.round(reset / 1000) } : {}) };
}

/**
 * The five-hour, weekly and monthly windows from the two answers. Null when the credits answer
 * carries none of them, so the cache keeps its last good reading. `subscription` may be null: the
 * monthly window then needs the plan and is left out.
 */
export function commandCodeWindowsFromBody(body: unknown): UsageWindow[] | null {
  const both = record(body);
  const credits = record(both?.credits);
  if (!credits) return null;
  const out: UsageWindow[] = [];
  const limits = record(credits.windowLimits);
  if (limits?.limited !== false) {
    const five = capWindow(limits?.fiveHour, "five_hour", FIVE_HOURS);
    const week = capWindow(limits?.weekly, "seven_day", WEEK);
    if (five) out.push(five);
    if (week) out.push(week);
  }
  const balance = record(credits.credits);
  const left = num(balance?.monthlyCredits);
  const hasCredits = (num(balance?.purchasedCredits) ?? 0) + (num(balance?.freeCredits) ?? 0) > 0;
  const sub = record(record(both?.subscription)?.data);
  const total = typeof sub?.planId === "string" ? planCredits(sub.planId) : undefined;
  if (left !== undefined && total !== undefined && total > 0) {
    const percent = Math.min(100, Math.max(0, ((total - left) / total) * 100));
    const end = typeof sub?.currentPeriodEnd === "string" ? Date.parse(sub.currentPeriodEnd) : NaN;
    const start = typeof sub?.currentPeriodStart === "string" ? Date.parse(sub.currentPeriodStart) : NaN;
    const minutes = Number.isFinite(end) && Number.isFinite(start) && end > start ? Math.round((end - start) / 60_000) : MONTH;
    // Keep the honest 100% monthly usage for display while tagging extra credits so routing keeps using it.
    out.push({
      kind: "window",
      used_percent: percent,
      window_minutes: minutes,
      ...(Number.isFinite(end) ? { reset_at: Math.round(end / 1000) } : {}),
      ...(hasCredits ? { has_credits: true } : {}),
    });
  }
  return out.length ? out : null;
}

type UsageOptions = { fetch?: FetchLike; now?: () => number; ttlMs?: number; timeoutMs?: number; warn?: (message: string) => void; home?: string };

/**
 * Per-provider usage windows, read at most once per `ttlMs`. The shared cache asks for the credits
 * route; the subscription is read beside it and handed over in one body, so a failed credits read
 * keeps the last good windows and a failed subscription read only drops the monthly one.
 */
export class CommandCodeUsage {
  private readonly cache: UsageCache;
  private readonly home: string | undefined;

  constructor(opts: UsageOptions) {
    const get = opts.fetch ?? fetch;
    const both: FetchLike = async (url, init) => {
      const [credits, subscription] = await Promise.all([
        get(url, init),
        get(url.replace(CREDITS, SUBSCRIPTIONS), init).catch(() => undefined),
      ]);
      if (!credits.ok) return credits;
      const plan = subscription?.ok ? await subscription.json().catch(() => null) : null;
      return new Response(JSON.stringify({ credits: await credits.json(), subscription: plan }), { status: 200, headers: { "content-type": "application/json" } });
    };
    this.cache = new UsageCache({ ...opts, fetch: both, label: "command-code usage" });
    this.home = opts.home;
  }

  /** The provider's windows; empty when opted out, in documented `provider` mode, or without a saved CLI key. */
  async windows(name: string, baseOrCfg: string | CommandCodeProvider = COMMAND_CODE_API): Promise<UsageWindow[]> {
    let base = COMMAND_CODE_API;
    if (typeof baseOrCfg === "object") {
      if (baseOrCfg.limits === false) return [];
      if (baseOrCfg.transport !== "api" && baseOrCfg.transport !== "cli") return [];
      base = baseOrCfg.url ?? COMMAND_CODE_API;
    } else {
      base = baseOrCfg;
    }
    const key = await readCommandCodeKey(this.home);
    // A key that cannot be a header value would make fetch throw with the key in its message.
    if (!key || validateCommandCodeKey(key)) return [];
    return this.cache.windows(name, `${base.replace(/\/+$/, "")}${CREDITS}`, { authorization: `Bearer ${key}`, "user-agent": "cli" }, commandCodeWindowsFromBody);
  }
}
