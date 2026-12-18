import fs from "node:fs";
import path from "node:path";
import type { RequestRecord } from "./requestlog.ts";
import { normalizeAaBase } from "./model-scores.ts";
import { chargeOf, priceOf } from "./prices.ts";

const HOUR_MS = 3_600_000;
const RECENT_SLACK_MS = 60_000;

export type SummaryBucket = {
  count: number;
  ok: number;
  failed: number;
  input: number;
  cached: number;
  /** Tokens written to the prompt cache: part of the input, and not a hit. */
  cacheWrite: number;
  output: number;
  cacheHitPercent: number;
  avgMs: number;
  /** What these requests cost at API-price equivalents (see prices.ts), in USD, full precision. */
  costUsd: number;
  /** Requests that had tokens but no price (the model is in none of the Claude table, the AA dataset and the provider-page table). */
  unpricedRequests: number;
  /** Requests priced from an estimate (see `priceOf`), not from an official figure. */
  estimatedRequests: number;
};

export type ModelUsageBucket = SummaryBucket & { provider: string; model: string; purpose?: "web-search" };

/** The part of a bucket that is summed across records and hours; `ms` is the sum of durations. */
export type BucketTotals = {
  count: number;
  ok: number;
  failed: number;
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
  ms: number;
  /** USD at API-price equivalents. */
  cost: number;
  unpriced: number;
  estimated: number;
};

export type ConversationTokens = {
  /** Last prompt per conversation + all outputs in this period. */
  conversationTokens: number;
  /** Records without a conversation key, counted independently (includes legacy history). */
  ungroupedRequests: number;
};

type ConversationTurn = { at: number; prompt: number; output: number };
// Persist one state per (hour, provider, model, conversation), not one per request. No eviction:
// dropping old identities would silently overcount later summaries. A query's temporary state is
// O(distinct conversations in its range); retained history is O(distinct hourly conversation states).
type ConversationTotals = {
  turns: Record<string, ConversationTurn>;
  ungroupedTokens: number;
  ungroupedRequests: number;
};

export type UsageSummary = {
  total: SummaryBucket & ConversationTokens;
  providers: Record<string, SummaryBucket & ConversationTokens>;
  models: ModelUsageBucket[];
  earliest: string | null;
};

/**
 * One persisted line: a partial bucket for (hour, provider, model). Lines are additive.
 * `purpose` splits a model's web searches out of its own turns; lines from before it existed keep
 * the old shape (see `modelRowOf`).
 * A line from before costs existed has no `cost`: it is kept in memory as `legacy` and priced when a summary is read.
 * A stored line whose requests were all unpriced when it was flushed is priced when a summary is read too (see `totalsOf`).
 */
type HourBucket = BucketTotals & { h: number; p: string; m: string; purpose?: "web-search"; conversations?: ConversationTotals; legacy?: true };

/** What the dashboard's model table reads a record as. */
export type ModelRow = { model: string; purpose?: "web-search" };

function accounted(usage: { input: number; cached: number; cacheWrite?: number; output: number } | undefined): boolean {
  return usage !== undefined && usage.input + usage.cached + (usage.cacheWrite ?? 0) + usage.output > 0;
}

/**
 * The row a request belongs to on the model table.
 *
 * A `WebSearch` side request is not a turn of the model: it is counted as its own row, named by the
 * model id the router actually searched with. Before 2026-10-26 the search path left that id as
 * `"<provider>/<model>"` in `target` and recorded no tokens at all, so the same rule recognises both
 * shapes: a record with the flag, and one whose target is exactly its provider's name, a slash, and
 * the rest — with nothing accounted. A real routed turn nearly always reports tokens, and a
 * vendor-namespaced model id (`zai-org/glm-5.3-flash`) only looks like this when the provider is
 * named after its own vendor and it read no tokens at all. The dashboard must not split such a row.
 */
export function modelRowOf(record: {
  provider: string;
  target: string;
  purpose?: RequestRecord["purpose"];
  usage?: { input: number; cached: number; cacheWrite?: number; output: number };
}): ModelRow {
  const prefix = `${record.provider}/`;
  const rest = record.target.startsWith(prefix) && record.target.length > prefix.length ? record.target.slice(prefix.length) : null;
  if (record.purpose === "web-search") return { model: rest ?? record.target, purpose: "web-search" };
  if (rest !== null && !accounted(record.usage)) return { model: rest, purpose: "web-search" };
  return { model: record.target };
}

export function emptyConversations(): ConversationTotals {
  return { turns: Object.create(null) as Record<string, ConversationTurn>, ungroupedTokens: 0, ungroupedRequests: 0 };
}

export function recordConversations(record: RequestRecord): ConversationTotals {
  const totals = emptyConversations();
  if (!record.usage) return totals;
  const prompt = record.usage.input + record.usage.cached + (record.usage.cacheWrite ?? 0);
  if (record.conversation && record.kind === "messages" && !record.purpose) {
    totals.turns[record.conversation] = { at: Date.parse(record.at), prompt, output: record.usage.output };
  } else {
    totals.ungroupedTokens = prompt + record.usage.output;
    totals.ungroupedRequests = 1;
  }
  return totals;
}

export function addConversations(target: ConversationTotals, source: ConversationTotals): void {
  target.ungroupedTokens += source.ungroupedTokens;
  target.ungroupedRequests += source.ungroupedRequests;
  for (const [key, turn] of Object.entries(source.turns)) {
    const previous = target.turns[key];
    target.turns[key] = previous
      ? { ...(turn.at >= previous.at ? turn : previous), output: previous.output + turn.output }
      : { ...turn };
  }
}

export function finishConversations(totals: ConversationTotals): ConversationTokens {
  let tokens = totals.ungroupedTokens;
  for (const turn of Object.values(totals.turns)) tokens += turn.prompt + turn.output;
  return { conversationTokens: tokens, ungroupedRequests: totals.ungroupedRequests };
}

/** Old hourly records cannot recover conversation identity: expose the independent-request fallback. */
function conversationsOf(bucket: HourBucket): ConversationTotals {
  return bucket.conversations ?? {
    ...emptyConversations(),
    ungroupedTokens: bucket.input + bucket.cached + bucket.cacheWrite + bucket.output,
    ungroupedRequests: bucket.count,
  };
}

export function emptyTotals(): BucketTotals {
  return { count: 0, ok: 0, failed: 0, input: 0, cached: 0, cacheWrite: 0, output: 0, ms: 0, cost: 0, unpriced: 0, estimated: 0 };
}

type Priced = Pick<BucketTotals, "cost" | "unpriced" | "estimated">;
const NOTHING: Priced = { cost: 0, unpriced: 0, estimated: 0 };

/**
 * One record's cost. A count_tokens call and a record without tokens cost nothing and are not
 * unpriced. An image is billed per image, not per token, so it costs nothing here and is neither
 * unpriced nor estimated. Any other record with tokens is priced by its model, and is unpriced when
 * no price is known; it is estimated when a component it used is not official.
 */
function recordCost(record: RequestRecord): Priced {
  const usage = record.usage;
  if (!usage || record.kind === "count_tokens" || record.kind === "image" || !accounted(usage)) return NOTHING;
  const cacheWrite = usage.cacheWrite ?? 0;
  const price = priceOf(record.provider, modelRowOf(record).model, usage.input + usage.cached + cacheWrite, record.servedTier);
  if (!price) return { cost: 0, unpriced: 1, estimated: 0 };
  const charge = chargeOf(price, { input: usage.input, cached: usage.cached, cacheWrite, output: usage.output });
  return { cost: charge.usd, unpriced: 0, estimated: charge.estimated ? 1 : 0 };
}

/**
 * An hour's token totals priced now at the base tier, with `requests` of its requests counted as
 * estimated. The hour does not keep per-request prompt sizes, so the tier is a guess. Null when the
 * model has no price.
 */
function priceHour(bucket: HourBucket, requests: number): Priced | null {
  const price = priceOf(bucket.p, bucket.m, 0);
  if (!price) return null;
  const charge = chargeOf(price, { input: bucket.input, cached: bucket.cached, cacheWrite: bucket.cacheWrite, output: bucket.output });
  return { cost: charge.usd, unpriced: 0, estimated: requests };
}

/**
 * A legacy hour's cost, priced now: every request in it counts as estimated (or as unpriced, when the
 * model has no price). An image hour (target `image`) costs nothing, as in recordCost.
 */
function legacyCost(bucket: HourBucket): Priced {
  if (bucket.m === "image" || !accounted(bucket)) return NOTHING;
  return priceHour(bucket, bucket.count) ?? { cost: 0, unpriced: bucket.count, estimated: 0 };
}

/**
 * The totals a bucket contributes to a summary.
 *
 * A legacy line is priced here. A stored line is read as stored, except one whose requests were all
 * unpriced when it was flushed (cost and estimate both zero, unpriced above zero): once its model has a
 * price, it is priced here as a legacy hour is, its unpriced requests counted as estimated. Without this an
 * hour flushed before its model had a price (or before the AA data loaded) stayed unpriced forever,
 * while the requests added after that point were priced when they arrived.
 *
 * A stored line with any priced request (cost or estimated above zero) holds priced and unpriced
 * requests of one model, which happens when the price arrives mid-hour. Its tokens are summed across
 * both, so they cannot be split, and it stays as stored. Pricing it again would count its priced cost twice.
 *
 * Pre-existing estimated GPT-6.2 Astra/Sol hours with cached reads (and no cache writes or unpriced
 * requests) have their cache-read charge corrected at read time at the base tier, leaving the rest of
 * the stored cost as stored, and remain marked as estimated.
 */
function whollyUnpriced(bucket: HourBucket): boolean {
  return bucket.unpriced > 0 && bucket.cost === 0 && bucket.estimated === 0 && bucket.m !== "image" && accounted(bucket);
}

const REPRICED_CACHE_MODELS = new Set(["gpt-6-2-astra", "gpt-6-2-sol"]);

/**
 * A stored hour written before GPT-6.2 Astra/Sol had official cache-read rates
 * (cached tokens were charged at the full input rate and counted as estimated).
 * Hours with unpriced requests or cache writes cannot isolate that old estimate.
 */
function estimatedCacheRead(bucket: HourBucket): boolean {
  return bucket.estimated > 0 && bucket.unpriced === 0 && bucket.cached > 0 && bucket.cacheWrite === 0
    && REPRICED_CACHE_MODELS.has(normalizeAaBase(bucket.m));
}

// Older 6.3 and Gemini 4 rows either lacked a price or used full input for cache hits.
// Mixed hours need a replacement charge for the *whole* hour, never an added charge.
function needsPublishedRates(bucket: HourBucket): boolean {
  return (bucket.unpriced > 0 || bucket.estimated > 0) && !bucket.cacheWrite && accounted(bucket)
    && /^(?:gpt-6-3-astra|(?:agy-)?gemini-4-(?:neon|carbon|hydrogen))$/.test(normalizeAaBase(bucket.m));
}

/** Whether a summary prices this bucket at read time, so its figures can change without the bucket changing. */
function priceDependent(bucket: HourBucket): boolean {
  return bucket.legacy === true || whollyUnpriced(bucket) || estimatedCacheRead(bucket);
}

function totalsOf(bucket: HourBucket): BucketTotals {
  if (bucket.legacy) return { ...bucket, ...legacyCost(bucket) };
  if (needsPublishedRates(bucket)) {
    const replacement = priceHour(bucket, bucket.count);
    if (replacement) return { ...bucket, ...replacement };
  }
  const priced = whollyUnpriced(bucket) ? priceHour(bucket, bucket.unpriced) : null;
  if (priced) return { ...bucket, ...priced };
  if (!estimatedCacheRead(bucket)) return bucket;
  const price = priceOf(bucket.p, bucket.m, 0);
  if (!price?.cacheReadOfficial) return bucket;
  // Only the cache-read part of the stored total is corrected: it was charged at the input price and
  // now takes the cache-read price at the base tier (an hour keeps no per-request prompt sizes to find
  // the >272K long-context turns). Input and output stay as stored, so a later price-table change does
  // not move an hour that was priced correctly. The hour stays marked as estimated.
  const corrected = bucket.cost - bucket.cached * price.input / 1_000_000 + bucket.cached * price.cacheRead / 1_000_000;
  return { ...bucket, cost: Math.max(0, corrected) };
}

/**
 * The same counting rules as `RequestLog.summary`, for one record.
 *
 * A finished Antigravity agent turn whose model calls have rows of their own (`agentCalls`) is not a
 * request beside them: its calls are the model's requests, as a Claude or GPT session's are, and its
 * time spans theirs. It adds only the tokens its calls did not account for. A turn that failed still
 * counts as the failure it is.
 */
export function recordTotals(record: RequestRecord): BucketTotals {
  const totals = emptyTotals();
  const envelope = record.ok && (record.agentCalls?.n ?? 0) > 0;
  if (!envelope) {
    totals.count = 1;
    if (record.ok) totals.ok = 1;
    else if (!record.resent) totals.failed = 1;
    totals.ms = record.ms;
  }
  if (record.usage) {
    totals.input = record.usage.input;
    totals.cached = record.usage.cached;
    totals.cacheWrite = record.usage.cacheWrite ?? 0;
    totals.output = record.usage.output;
  }
  Object.assign(totals, recordCost(record));
  return totals;
}

export function addTotals(target: BucketTotals, source: BucketTotals): void {
  target.count += source.count;
  target.ok += source.ok;
  target.failed += source.failed;
  target.input += source.input;
  target.cached += source.cached;
  target.cacheWrite += source.cacheWrite;
  target.output += source.output;
  target.ms += source.ms;
  target.cost += source.cost;
  target.unpriced += source.unpriced;
  target.estimated += source.estimated;
}

/** Derives the rate columns from summed totals. A cache write is input the model read fresh, so it
 * counts against the hit rate (leaving it out read a turn that wrote 2,218 tokens and uncached 2 as
 * a 100% hit, 2026-09-23). */
export function finishTotals(totals: BucketTotals): SummaryBucket {
  const base = totals.input + totals.cached + totals.cacheWrite;
  return {
    count: totals.count,
    ok: totals.ok,
    failed: totals.failed,
    input: totals.input,
    cached: totals.cached,
    cacheWrite: totals.cacheWrite,
    output: totals.output,
    cacheHitPercent: base > 0 ? Math.round((totals.cached / base) * 1000) / 10 : 0,
    avgMs: totals.count > 0 ? Math.round(totals.ms / totals.count) : 0,
    costUsd: totals.cost,
    unpricedRequests: totals.unpriced,
    estimatedRequests: totals.estimated,
  };
}

function bucketKey(h: number, provider: string, model: string, purpose?: "web-search"): string {
  return `${h}\u0000${provider}\u0000${purpose ?? ""}\u0000${model}`;
}

function modelKey(provider: string, model: string, purpose?: "web-search"): string {
  return `${provider}\u0000${purpose ?? ""}\u0000${model}`;
}

/** Models with the most tokens read first (input + cached + cacheWrite), then the busiest. */
export function sortByVolume<T extends SummaryBucket & { provider: string; model: string }>(models: T[]): void {
  const volume = (bucket: SummaryBucket): number => bucket.input + bucket.cached + bucket.cacheWrite;
  models.sort((a, b) => volume(b) - volume(a) || b.count - a.count);
}

function isConversationTotals(value: unknown): value is ConversationTotals {
  if (!value || typeof value !== "object") return false;
  const c = value as Partial<ConversationTotals>;
  if (typeof c.ungroupedTokens !== "number" || !Number.isFinite(c.ungroupedTokens) ||
      typeof c.ungroupedRequests !== "number" || !Number.isFinite(c.ungroupedRequests) ||
      !c.turns || typeof c.turns !== "object" || Array.isArray(c.turns)) return false;
  return Object.entries(c.turns).every(([key, turn]) => /^[a-f0-9]{32}$/.test(key) &&
    turn && typeof turn === "object" &&
    [turn.at, turn.prompt, turn.output].every((n) => typeof n === "number" && Number.isFinite(n)));
}

function isHourBucket(value: unknown): value is HourBucket {
  if (!value || typeof value !== "object") return false;
  const b = value as Partial<HourBucket>;
  return typeof b.h === "number" && Number.isFinite(b.h) && Number.isInteger(b.h) &&
    typeof b.p === "string" && typeof b.m === "string" &&
    (b.purpose === undefined || b.purpose === "web-search") &&
    (b.conversations === undefined || isConversationTotals(b.conversations)) &&
    ["count", "ok", "failed", "input", "cached", "cacheWrite", "output", "ms"].every((key) => {
      const n = (b as unknown as Record<string, unknown>)[key];
      return typeof n === "number" && Number.isFinite(n);
    }) &&
    // Cost fields are absent on a line from before prices existed; when present they must be numbers.
    ["cost", "unpriced", "estimated"].every((key) => {
      const n = (b as unknown as Record<string, unknown>)[key];
      return n === undefined || (typeof n === "number" && Number.isFinite(n));
    });
}

function toLine(bucket: HourBucket): string {
  return JSON.stringify({
    h: bucket.h,
    p: bucket.p,
    m: bucket.m,
    ...(bucket.purpose ? { purpose: bucket.purpose } : {}),
    count: bucket.count,
    ok: bucket.ok,
    failed: bucket.failed,
    input: bucket.input,
    cached: bucket.cached,
    cacheWrite: bucket.cacheWrite,
    output: bucket.output,
    ms: bucket.ms,
    cost: bucket.cost,
    unpriced: bucket.unpriced,
    estimated: bucket.estimated,
    conversations: bucket.conversations,
  }) + "\n";
}

/** The first index of `sorted` (ascending) whose value is at least `value`. */
function lowerBound(sorted: number[], value: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]! < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

type ModelEntry = { totals: BucketTotals; provider: string; model: string; purpose?: "web-search" };
type ProviderEntry = { totals: BucketTotals; conversations: ConversationTotals };
/** A range's buckets summed, before the rate columns and conversation sums are derived. */
type Accumulator = { total: BucketTotals; conversations: ConversationTotals; providers: Map<string, ProviderEntry>; models: Map<string, ModelEntry> };
type ConversationTokenSums = { total: number; providers: Map<string, number> };

function newAccumulator(): Accumulator {
  return { total: emptyTotals(), conversations: emptyConversations(), providers: new Map(), models: new Map() };
}

function accumulate(acc: Accumulator, bucket: HourBucket): void {
  const totals = totalsOf(bucket);
  addTotals(acc.total, totals);
  const accounting = conversationsOf(bucket);
  addConversations(acc.conversations, accounting);
  const provider = acc.providers.get(bucket.p) ?? acc.providers.set(bucket.p, { totals: emptyTotals(), conversations: emptyConversations() }).get(bucket.p)!;
  addConversations(provider.conversations, accounting);
  addTotals(provider.totals, totals);
  const row = modelRowOf({
    provider: bucket.p, target: bucket.m, ...(bucket.purpose ? { purpose: bucket.purpose } : {}),
    usage: { input: bucket.input, cached: bucket.cached, cacheWrite: bucket.cacheWrite, output: bucket.output },
  });
  const key = modelKey(bucket.p, row.model, row.purpose);
  const model = acc.models.get(key) ?? acc.models.set(key, { totals: emptyTotals(), provider: bucket.p, model: row.model, ...(row.purpose ? { purpose: row.purpose } : {}) }).get(key)!;
  addTotals(model.totals, totals);
}

function tokensOf(acc: Accumulator): ConversationTokenSums {
  return { total: finishConversations(acc.conversations).conversationTokens, providers: new Map([...acc.providers].map(([name, entry]) => [name, finishConversations(entry.conversations).conversationTokens])) };
}

/**
 * The conversation sums of `closed` (cached, and not changed here) with `open` laid over it: the same
 * result as adding the open turns into the closed ones, found by visiting only the open turns.
 */
function conversationsWith(closed: ConversationTotals | undefined, closedTokens: number, open: ConversationTotals | undefined): ConversationTokens {
  let tokens = closedTokens;
  let ungrouped = closed?.ungroupedRequests ?? 0;
  if (open) {
    tokens += open.ungroupedTokens;
    ungrouped += open.ungroupedRequests;
    for (const [key, turn] of Object.entries(open.turns)) {
      const previous = closed?.turns[key];
      if (!previous) {
        tokens += turn.prompt + turn.output;
        continue;
      }
      // As `addConversations`: the later turn's prompt stands, the outputs add up.
      const prompt = turn.at >= previous.at ? turn.prompt : previous.prompt;
      tokens += prompt + previous.output + turn.output - (previous.prompt + previous.output);
    }
  }
  return { conversationTokens: tokens, ungroupedRequests: ungrouped };
}

function combine(closed: Accumulator, closedTokens: ConversationTokenSums, open: Accumulator, earliest: string | null): UsageSummary {
  const total = emptyTotals();
  addTotals(total, closed.total);
  addTotals(total, open.total);
  const providers = new Map<string, BucketTotals>();
  for (const name of new Set([...closed.providers.keys(), ...open.providers.keys()])) {
    const sum = emptyTotals();
    const a = closed.providers.get(name);
    const b = open.providers.get(name);
    if (a) addTotals(sum, a.totals);
    if (b) addTotals(sum, b.totals);
    providers.set(name, sum);
  }
  const models = new Map<string, ModelEntry>();
  for (const [key, entry] of closed.models) models.set(key, { ...entry, totals: { ...entry.totals } });
  for (const [key, entry] of open.models) {
    const existing = models.get(key);
    if (existing) addTotals(existing.totals, entry.totals);
    else models.set(key, { ...entry, totals: { ...entry.totals } });
  }
  const modelList = [...models.values()].map(({ totals, provider, model, purpose }) => ({ ...finishTotals(totals), provider, model, ...(purpose ? { purpose } : {}) }));
  sortByVolume(modelList);
  return {
    total: { ...finishTotals(total), ...conversationsWith(closed.conversations, closedTokens.total, open.conversations) },
    providers: Object.fromEntries([...providers].map(([name, totals]) => [name, { ...finishTotals(totals), ...conversationsWith(closed.providers.get(name)?.conversations, closedTokens.providers.get(name) ?? 0, open.providers.get(name)?.conversations) }])),
    models: modelList,
    earliest,
  };
}

/**
 * Durable hourly usage history, appended to `usage-hourly.jsonl` next to `requests.jsonl`.
 *
 * Invariant: every hour below the open hour is fully on disk (possibly as several additive lines
 * for the same (h,p,m)); only the open hour lives in memory. A late record (its hour is below the
 * open hour because a request started earlier and finished later) is appended immediately as its
 * own line. On startup the file's highest hour is the watermark, and request records above it are
 * replayed, so an hour never counted twice yet the open hour survives a restart.
 */
export class UsageHistory {
  private readonly file: string;
  private readonly buckets = new Map<string, HourBucket>();
  /** The closed buckets by hour, with the hours in ascending order: a range finds its hours by bisection. */
  private readonly byHour = new Map<number, HourBucket[]>();
  private readonly hours: number[] = [];
  /** Bumped on every change to a closed bucket; a cached range sum from an older version is stale. */
  private version = 0;
  private readonly rangeCache = new Map<string, { version: number; acc: Accumulator; tokens: ConversationTokenSums }>();
  /** Closed buckets priced when a summary reads them (see `priceDependent`), kept out of the cached sums. */
  private readonly volatile = new Set<HourBucket>();
  /** Requests of the last hour, in arrival order, pruned about once a minute (see `lastHour`). */
  private recent: RequestRecord[] = [];
  private lastPrune = 0;
  private replaying = false;
  private readonly open = new Map<string, HourBucket>();
  private openHour: number | null = null;
  private highestHour: number | null = null;
  private earliestHour: number | null = null;

  constructor(file: string) {
    this.file = file;
    this.load();
  }

  /** Highest hour already on disk, or null when nothing was persisted yet. */
  get watermark(): number | null {
    return this.highestHour;
  }

  /** The rotated log can still contain part of an already flushed Astra hour. */
  needsRateReplay(lastHour: number): boolean {
    return [...this.buckets.values()].some(b => b.h <= lastHour && needsPublishedRates(b) && normalizeAaBase(b.m) === "gpt-6-3-astra");
  }

  /** Recover the actual context/Fast tiers only if the raw rows reproduce the closed hour.
   * Never edit the on-disk history. If rotation took some rows, totalsOf marks the base-rate estimate. */
  private restoreRates(records: RequestRecord[]): void {
    const candidates = new Map<string, BucketTotals>();
    for (const [key, bucket] of this.buckets) {
      if (needsPublishedRates(bucket) && !bucket.legacy) candidates.set(key, emptyTotals());
    }
    if (!candidates.size) return;
    for (const record of records) {
      const hour = hourOf(record);
      if (hour === null) continue;
      const row = modelRowOf(record);
      const totals = candidates.get(bucketKey(hour, record.provider, row.model, row.purpose));
      if (totals) addTotals(totals, recordTotals(record));
    }
    for (const [key, totals] of candidates) {
      const bucket = this.buckets.get(key)!;
      if (totals.unpriced || totals.estimated || totals.count !== bucket.count || totals.input !== bucket.input
          || totals.cached !== bucket.cached || totals.output !== bucket.output || totals.cacheWrite !== bucket.cacheWrite) continue;
      Object.assign(bucket, { cost: totals.cost, unpriced: 0, estimated: 0 });
      this.volatile.delete(bucket);
      this.version++;
    }
  }

  /** Feeds startup replay: records at or below the watermark are already on disk. */
  replay(records: RequestRecord[]): void {
    this.restoreRates(records);
    const floor = this.highestHour;
    this.replaying = true;
    try {
      for (const record of records) {
        const hour = hourOf(record);
        if (hour === null) continue;
        // Already counted on disk or not, a request of the last hour belongs to the exact hour window.
        this.remember(record);
        if (floor !== null && hour <= floor) continue;
        this.add(record);
      }
    } finally {
      this.replaying = false;
    }
  }

  add(record: RequestRecord): void {
    const hour = hourOf(record);
    if (hour === null) return;
    this.observe(hour);
    if (!this.replaying) this.remember(record);
    // The bucket carries the normalized row, so a web search is written with its own model id and
    // flag rather than the old "<provider>/<model>" shape.
    const row = modelRowOf(record);
    const bucket: HourBucket = {
      h: hour, p: record.provider, m: row.model, ...(row.purpose ? { purpose: row.purpose } : {}),
      ...recordTotals(record), conversations: recordConversations(record),
    };
    if (this.openHour !== null && hour < this.openHour) {
      this.append([bucket]);
      this.merge(this.buckets, bucket);
      return;
    }
    if (this.openHour === null || hour > this.openHour) {
      this.flush();
      this.openHour = hour;
    }
    this.merge(this.open, bucket);
  }

  /**
   * Records that started in the last hour, exactly: the request ring holds only the last 2,000, which
   * a busy hour exceeds. Null when `sinceMs` reaches back past the hour kept (the caller falls back to the ring).
   */
  lastHour(sinceMs: number): RequestRecord[] | null {
    // The window keeps a minute more than the hour and is pruned at most a minute late, so a read that
    // asks for "the last hour" a moment after computing its start is still inside it.
    if (sinceMs < Date.now() - HOUR_MS - RECENT_SLACK_MS) return null;
    return this.recent.filter((record) => Date.parse(record.at) >= sinceMs);
  }

  private remember(record: RequestRecord): void {
    const at = Date.parse(record.at);
    const now = Date.now();
    if (!Number.isFinite(at) || at < now - HOUR_MS - RECENT_SLACK_MS) return;
    this.recent.push(record);
    if (now - this.lastPrune >= RECENT_SLACK_MS) {
      this.lastPrune = now;
      this.recent = this.recent.filter((entry) => Date.parse(entry.at) >= now - HOUR_MS - RECENT_SLACK_MS);
    }
  }

  /**
   * Buckets whose hour start lies in [fromMs, toMs), summed across providers and models.
   *
   * The closed hours are found through the sorted hour index (not by visiting every bucket), and
   * their sum for a range is kept until a closed bucket changes: a dashboard polling the same range
   * re-reads only the open hour. A bucket priced at read time (a legacy line, or one flushed while
   * its model had no price: `totalsOf`) is not in that sum, since a price that arrives later must
   * show at once; those are few and are added on every read.
   */
  summary(fromMs: number, toMs: number): UsageSummary {
    const fromHour = Math.floor(fromMs / HOUR_MS);
    const lo = lowerBound(this.hours, fromHour);
    // Hours h with h * HOUR_MS < toMs: the first hour at or above ceil(toMs / HOUR_MS) is out.
    const hi = lowerBound(this.hours, Math.ceil(toMs / HOUR_MS));
    const key = `${lo}|${hi}`;
    let closed = this.rangeCache.get(key);
    if (!closed || closed.version !== this.version) {
      const acc = newAccumulator();
      for (let i = lo; i < hi; i++) for (const bucket of this.byHour.get(this.hours[i]!)!) if (!this.volatile.has(bucket)) accumulate(acc, bucket);
      closed = { version: this.version, acc, tokens: tokensOf(acc) };
      if (this.rangeCache.size >= 8) this.rangeCache.clear();
      this.rangeCache.set(key, closed);
    }
    const open = newAccumulator();
    for (const bucket of this.volatile) if (bucket.h >= fromHour && bucket.h * HOUR_MS < toMs) accumulate(open, bucket);
    for (const bucket of this.open.values()) if (bucket.h >= fromHour && bucket.h * HOUR_MS < toMs) accumulate(open, bucket);
    return combine(closed.acc, closed.tokens, open, this.earliestHour === null ? null : new Date(this.earliestHour * HOUR_MS).toISOString());
  }

  private observe(hour: number): void {
    if (this.earliestHour === null || hour < this.earliestHour) this.earliestHour = hour;
  }

  private merge(target: Map<string, HourBucket>, bucket: HourBucket): void {
    // A legacy line is kept apart from a priced one for the same hour: only the former is priced at read time.
    const key = bucketKey(bucket.h, bucket.p, bucket.m, bucket.purpose) + (bucket.legacy ? "\u0001legacy" : "");
    const existing = target.get(key);
    let stored: HourBucket;
    if (existing) {
      const conversations = conversationsOf(existing);
      addConversations(conversations, conversationsOf(bucket));
      existing.conversations = conversations;
      addTotals(existing, bucket);
      stored = existing;
    } else {
      stored = { ...bucket };
      target.set(key, stored);
      if (target === this.buckets) this.index(stored);
    }
    if (target === this.buckets) {
      this.version++;
      if (priceDependent(stored)) this.volatile.add(stored);
      else this.volatile.delete(stored);
      if (this.highestHour === null || bucket.h > this.highestHour) this.highestHour = bucket.h;
    }
  }

  /** Adds a closed bucket to the hour index, keeping `hours` sorted (hours mostly arrive in order). */
  private index(bucket: HourBucket): void {
    const list = this.byHour.get(bucket.h);
    if (list) {
      list.push(bucket);
      return;
    }
    this.byHour.set(bucket.h, [bucket]);
    const at = lowerBound(this.hours, bucket.h);
    this.hours.splice(at, 0, bucket.h);
  }

  private flush(): void {
    if (this.open.size === 0) return;
    const lines = [...this.open.values()];
    this.open.clear();
    this.append(lines);
    for (const line of lines) this.merge(this.buckets, line);
  }

  private append(lines: HourBucket[]): void {
    if (lines.length === 0) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.appendFileSync(this.file, lines.map(toLine).join(""), "utf8");
    } catch {
      // Usage history is best-effort: it must never alter the proxy response path.
    }
  }

  private load(): void {
    let text: string;
    try {
      text = fs.readFileSync(this.file, "utf8");
    } catch {
      return;
    }
    for (const line of text.split("\n")) {
      if (line === "") continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (isHourBucket(parsed)) {
          this.observe(parsed.h);
          // A line with no `cost` predates prices: keep it as legacy, to be priced when a summary reads it.
          const stored = parsed as Partial<Priced>;
          const legacy = stored.cost === undefined;
          this.merge(this.buckets, { ...parsed, cost: stored.cost ?? 0, unpriced: stored.unpriced ?? 0, estimated: stored.estimated ?? 0, ...(legacy ? { legacy: true as const } : {}) });
        }
      } catch {
        // A torn write stays behind; the neighbouring lines still count.
      }
    }
  }
}

function hourOf(record: RequestRecord): number | null {
  const at = Date.parse(record.at);
  return Number.isFinite(at) ? Math.floor(at / HOUR_MS) : null;
}
