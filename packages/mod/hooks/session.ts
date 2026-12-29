import type { SessionContextUsage, SessionRateLimit } from 'claude-code'
import type { CacheMemo, CostBucket, CostLine, CostSummary, Hot, LimitItem } from '../types'

export function hottest(rateLimits: readonly SessionRateLimit[]): Hot | null {
  const eligible = rateLimits.filter(limit => ['five_hour', 'seven_day'].includes(limit.kind) && limit.percentUsed >= 80)
  const limit = eligible.reduce<SessionRateLimit | undefined>((hot, next) => !hot || next.percentUsed > hot.percentUsed ? next : hot, undefined)
  return limit ? { kind: limit.kind, percent: limit.percentUsed, ...(limit.resetsAt ? { resetsAt: limit.resetsAt } : {}) } : null
}

const WINDOW_KIND: Record<number, string> = { 300: 'five_hour', 10080: 'seven_day' }
/** A router snapshot older than this is not shown as the plan's figure. */
export const CLAUDE_USAGE_STALE_MS = 15 * 60_000

const asRecord = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}

/**
 * The Claude account row the router serves with now: the one `inUse` marks, else the app login
 * (a router before that flag marks none and only lists `current`).
 */
function claudeRow(status: unknown): Record<string, unknown> | undefined {
  const accounts = asRecord(asRecord(status).claude).accounts
  if (!Array.isArray(accounts)) return undefined
  const rows = accounts.map(asRecord)
  return rows.find(a => a.inUse === true) ?? rows.find(a => a.id === 'current')
}

/**
 * The plan windows of the Claude account this session's requests pass through, from the router's
 * GET /api/status (`claude.accounts[inUse=true].quota`, packages/router/src/admin.ts
 * claudeAccountUsage): for when the host leaves `rateLimits` empty though the requests carry them
 * (measured 2026-10-14: the router passes the `anthropic-ratelimit-unified-*` headers through).
 * Percent as the router reports it; a stale or unknown snapshot gives nothing.
 */
export function claudeLimitsFrom(status: unknown, now: number): SessionRateLimit[] {
  const quota = asRecord(claudeRow(status)?.quota)
  if (typeof quota.at !== 'number' || now - quota.at > CLAUDE_USAGE_STALE_MS) return []
  const limits = asRecord(quota.rate_limits)
  return [limits.primary, limits.secondary].map(asRecord).flatMap(w => {
    const kind = typeof w.window_minutes === 'number' ? WINDOW_KIND[w.window_minutes] : undefined
    if (!kind || typeof w.used_percent !== 'number' || !Number.isFinite(w.used_percent)) return []
    const reset = typeof w.reset_at === 'number' ? w.reset_at * (w.reset_at < 1e12 ? 1000 : 1) : NaN
    return [{ kind, percentUsed: Math.round(w.used_percent * 10) / 10, ...(Number.isFinite(reset) ? { resetsAt: new Date(reset).toISOString() } : {}) }]
  })
}

/** One per-model weekly window the router reports beside `rate_limits` (see `scopedFromLimits`). */
export type ScopedLimit = { name: string; percent: number; resetsAt?: string }

/**
 * The per-model weekly windows of the Claude account the pool serves with now, from the router's
 * GET /api/status (`claude.accounts[inUse=true].quota.scoped`: `{name, used_percent,
 * window_minutes, reset_at}`, reset in epoch seconds or ms). A stale or unknown snapshot gives
 * nothing, like claudeLimitsFrom.
 */
export function claudeScopedFrom(status: unknown, now: number): ScopedLimit[] {
  const quota = asRecord(claudeRow(status)?.quota)
  if (typeof quota.at !== 'number' || now - quota.at > CLAUDE_USAGE_STALE_MS) return []
  const scoped = quota.scoped
  if (!Array.isArray(scoped)) return []
  return scoped.map(asRecord).flatMap(entry => {
    if (typeof entry.name !== 'string' || !entry.name || typeof entry.used_percent !== 'number' || !Number.isFinite(entry.used_percent)) return []
    const reset = typeof entry.reset_at === 'number' ? entry.reset_at * (entry.reset_at < 1e12 ? 1000 : 1) : NaN
    return [{ name: entry.name, percent: Math.round(entry.used_percent * 10) / 10, ...(Number.isFinite(reset) ? { resetsAt: new Date(reset).toISOString() } : {}) }]
  })
}

const KINDS = ['five_hour', 'seven_day', 'scoped', 'window'] as const
type LimitKind = (typeof KINDS)[number]

/** What every window of one `GET /api/limits` account shares: its provider and the account itself. */
type LimitOwner = Pick<LimitItem, 'provider' | 'type' | 'title' | 'account' | 'accountId' | 'accountAliases' | 'accountLabel' | 'inUse'>

/** One window of `GET /api/limits` as a limits-row item, or null when it carries nothing to show. */
function limitItemFromWindow(w: unknown, owner: LimitOwner, now: number): LimitItem | null {
  const o = w && typeof w === 'object' && !Array.isArray(w) ? w as Record<string, unknown> : {}
  const kind = o.kind
  if (typeof kind !== 'string' || !(KINDS as readonly string[]).includes(kind)) return null
  const used = o.used_percent
  if (typeof used !== 'number' || !Number.isFinite(used)) return null
  const minutes = typeof o.window_minutes === 'number' && o.window_minutes > 0 ? o.window_minutes : undefined
  const reset = typeof o.reset_at === 'number' && Number.isFinite(o.reset_at) ? o.reset_at * (o.reset_at < 1e12 ? 1000 : 1) : NaN
  // A window whose reset has passed starts again from nothing: it reads 0% until the provider next
  // reports, not gone. Dropped, Claude's five-hour window vanished from the row the minute it reset,
  // and the row read as one of Claude's figures cut off (2026-10-20).
  if (Number.isFinite(reset) && reset <= now) {
    return { ...owner, kind: kind as LimitKind, label: typeof o.label === 'string' ? o.label : '', ...(minutes !== undefined ? { windowMinutes: minutes } : {}), percent: 0 }
  }
  // The pace forecast (2026-11-09): when the window reaches 100% before it resets. A moment already
  // past, or not before the reset, is no forecast: the router's reading is older than the clock.
  const exhaust = typeof o.exhaust_at === 'number' && Number.isFinite(o.exhaust_at) ? o.exhaust_at * (o.exhaust_at < 1e12 ? 1000 : 1) : NaN
  const exhausts = Number.isFinite(exhaust) && exhaust > now && !(Number.isFinite(reset) && exhaust >= reset)
  // The pace projection (2026-11-10): the share the window reaches at its reset at its average pace.
  const projected = typeof o.projected_percent === 'number' && Number.isFinite(o.projected_percent) ? o.projected_percent : NaN
  return {
    ...owner,
    kind: kind as LimitKind,
    label: typeof o.label === 'string' ? o.label : '',
    ...(minutes !== undefined ? { windowMinutes: minutes } : {}),
    percent: Math.round(used * 10) / 10,
    ...(Number.isFinite(reset) ? { resetsAt: new Date(reset).toISOString() } : {}),
    ...(exhausts ? { exhaustsAt: exhaust } : {}),
    ...(Number.isFinite(projected) ? { projectedPercent: projected } : {}),
  }
}

// ---- Cost ----------------------------------------------------------------------------------------

/** How many models the limits pane lists, the ones that cost most. */
export const COST_MODELS = 5

/** A local midnight `back` days before the one `now` falls in, epoch ms (the dashboard's daysAgo). */
export function localMidnight(now: number, back = 0): number {
  const d = new Date(now)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - back).getTime()
}

/** A summary bucket's cost figures, or null when the router sent none (one before it priced requests). */
function costBucket(value: unknown): CostBucket | null {
  const o = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  if (typeof o.costUsd !== 'number' || !Number.isFinite(o.costUsd) || o.costUsd < 0) return null
  const count = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
  return { costUsd: o.costUsd, unpricedRequests: count(o.unpricedRequests), estimatedRequests: count(o.estimatedRequests) }
}

/** Most cost first; a line with only unpriced requests after every priced one. */
const byCost = (a: CostLine, b: CostLine): number => b.costUsd - a.costUsd || b.unpricedRequests - a.unpricedRequests || a.name.localeCompare(b.name)

/**
 * The cost of the requests since `from`, from the router's `GET /api/requests/summary?from=&to=`:
 * the total, each provider, and the `COST_MODELS` models that cost most. Null when the body carries
 * no cost for the total (a router that does not price requests yet): the pane then has nothing to
 * say, never a $0 the data did not give. A provider or model line without a cost is left out; one
 * with neither a cost nor an unpriced request has nothing to show.
 */
export function costFromSummary(body: unknown, from: number): CostSummary | null {
  const object = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
  const root = object(body)
  const total = costBucket(root.total)
  if (!total) return null
  const shown = (line: CostLine | null): line is CostLine => line !== null && (line.costUsd > 0 || line.unpricedRequests > 0)
  const providers = Object.entries(object(root.providers)).map(([name, v]): CostLine | null => {
    const bucket = costBucket(v)
    return bucket && name ? { name, ...bucket } : null
  }).filter(shown).sort(byCost)
  const models = (Array.isArray(root.models) ? root.models : []).map((v): CostLine | null => {
    const name = object(v).model
    const bucket = costBucket(v)
    return bucket && typeof name === 'string' && name ? { name, ...bucket } : null
  }).filter(shown).sort(byCost).slice(0, COST_MODELS)
  return { from, total, providers, models }
}

/**
 * Every provider's windows from the router's `GET /api/limits`: one shape for each Claude, ChatGPT
 * and Antigravity account (see `buildLimits` in packages/router/src/admin.ts), each window carrying
 * its account's label and in-use mark. The providers keep the router's order (Claude first), and
 * each account's windows keep theirs.
 */
export function routerLimitItems(body: unknown, now: number): LimitItem[] {
  const object = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
  const providers = object(body).providers
  if (!Array.isArray(providers)) return []
  const out: LimitItem[] = []
  for (const p of providers) {
    const entry = object(p)
    const provider = typeof entry.provider === 'string' ? entry.provider : ''
    if (!provider) continue
    const type = typeof entry.type === 'string' ? entry.type : undefined
    const title = typeof entry.title === 'string' ? entry.title : undefined
    const accounts = entry.accounts
    if (!Array.isArray(accounts)) continue
    for (const a of accounts) {
      const account = object(a)
      const windows = account.windows
      if (!Array.isArray(windows)) continue
      // The account's label and in-use mark are newer (2026-11-04); an older router sends neither.
      // Its owner id is what the band's bandLimits choice names an account by; the OpenCode Go,
      // MiniMax and Grok rows carry none.
      // Claude's login row names the stored copies hidden behind it, so a choice of one still matches.
      const aliases = Array.isArray(account.sameAs) ? account.sameAs.filter((id): id is string => typeof id === 'string' && id !== '') : []
      const owner: LimitOwner = {
        provider,
        ...(type ? { type } : {}),
        ...(title ? { title } : {}),
        account: typeof account.account === 'number' ? account.account : 0,
        ...(typeof account.id === 'string' && account.id ? { accountId: account.id } : {}),
        ...(aliases.length ? { accountAliases: aliases } : {}),
        ...(typeof account.label === 'string' && account.label ? { accountLabel: account.label } : {}),
        ...(account.inUse === true ? { inUse: true as const } : {}),
      }
      for (const w of windows) {
        const item = limitItemFromWindow(w, owner, now)
        if (item) out.push(item)
      }
      const { count, expires_at: expiry } = object(account.resets)
      if (type === 'chatgpt' && typeof count === 'number' && Number.isSafeInteger(count) && count > 0) {
        const expiresAt = typeof expiry === 'number' && Number.isSafeInteger(expiry) && expiry * 1000 > now && expiry < 8.64e12 ? expiry * 1000 : undefined
        if (expiry !== undefined && expiresAt === undefined) continue
        out.push({ ...owner, kind: 'banked-reset', label: '', percent: 0, bankedResets: { count, ...(expiresAt === undefined ? {} : { expiresAt }) } })
      }
    }
  }
  return out
}

/** How many of the router's Claude provider names the mod keeps: as many providers as bandLimits holds choices for. */
export const CLAUDE_PROVIDERS_MAX = 16

/**
 * The config names of the router's Claude providers (type 'anthropic') that an answer lists, in its
 * order: `GET /api/limits` lists `providers: [{provider, type}]`, `GET /api/status` `providers:
 * {name: {type}}`. The limits leave out a provider none of whose accounts was read (its only account
 * paused), so the mod keeps every name either answer gave (register.tsx limitsClaude) and the band
 * still knows a bandLimits choice for that provider is Claude's (view.ts bandClaudeLimit, 2026-11-20).
 */
export function claudeProvidersFrom(body: unknown): string[] {
  const providers = asRecord(body).providers
  const typed: [string, unknown][] = Array.isArray(providers)
    ? providers.map(asRecord).map(p => [typeof p.provider === 'string' ? p.provider : '', p.type])
    : Object.entries(asRecord(providers)).map(([name, p]) => [name, asRecord(p).type])
  return [...new Set(typed.filter(([name, type]) => name !== '' && type === 'anthropic').map(([name]) => name))]
}

/**
 * The reset is read in the person's own clock: `offsetMinutes` is `Date#getTimezoneOffset` (minutes
 * behind UTC), passed in so tests do not depend on the machine's zone.
 */
export function limitLabel(hot: Hot, now: number, offsetMinutes = new Date(now).getTimezoneOffset()): string {
  const label = `${hot.kind === 'five_hour' ? '5h' : 'weekly'} ${Math.round(hot.percent)}%`
  const reset = hot.resetsAt ? Date.parse(hot.resetsAt) : NaN
  if (!Number.isFinite(reset)) return label
  const date = new Date(reset - offsetMinutes * 60000)
  const time = `${String(date.getUTCHours()).padStart(2, '0')}:${String(date.getUTCMinutes()).padStart(2, '0')}`
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][date.getUTCDay()]
  return `${label} · resets ${reset - now < 20 * 3600000 ? time : `${day} ${time}`}`
}

export function saveUntil(hot: Hot | null, now: number): number {
  const reset = hot?.resetsAt ? Date.parse(hot.resetsAt) : NaN
  return Number.isFinite(reset) && reset > now ? reset : now + 5 * 3600000
}

/** The context share at which the heavy band turns amber, and its alert opens (a fixed 80%). */
export const HEAVY_PERCENT = 80

/**
 * The context percent when it is at or past `HEAVY_PERCENT`, else null. The context atom's percent
 * is already measured against the compaction window (register.tsx `refreshUsage`).
 */
export function swamped(context: SessionContextUsage | null, at: number = HEAVY_PERCENT): number | null {
  if (!context || context.tokens === undefined) return null
  const percent = context.percent ?? (context.window > 0 ? context.tokens / context.window * 100 : undefined)
  return percent !== undefined && percent >= at ? percent : null
}

/**
 * The window the context share is measured against: Claude Code's own compaction point
 * (`autoCompactWindow`) while it is below the model's window, else the model's window.
 */
export function contextWindow(window: number, compactAt: number | null | undefined, resolvedWindow?: number | null): number {
  if (resolvedWindow !== null && resolvedWindow !== undefined && resolvedWindow > 0) return resolvedWindow
  return compactAt !== null && compactAt !== undefined && compactAt > 0 && compactAt < window ? compactAt : window
}

/**
 * Whether the token-count API counts this model's context: only Anthropic's own models. A routed
 * model's count is ClaudeRipple's characters-over-four estimate, item by item (router
 * `count_tokens`), so a "precise" count there is no more precise than the local estimate, and less
 * so once the estimate's total is reconciled to the measured input (2026-10-30).
 */
export function countsPrecisely(model: string): boolean {
  return /^claude-|^(?:opus|sonnet|haiku|fable|mythos)(?:[@[]|$)/.test(model)
}

/** Per-model effective window from the router; null also supports routers predating this field. */
export function modelCompactWindow(body: unknown, model: string): number | null {
  const object = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
  const map = object(object(body).resolvedWindows)
  const base = model.split('@')[0]!
  const entry = object(map[model] ?? map[base] ?? map[base.replace(/-\d{8}$/, '')])
  const value = entry.compactWindow
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

export function coldAlert(memo: CacheMemo | null, contextTokens: number, now: number, hidden: boolean): boolean {
  return !hidden && memo !== null && memo.expiresAt <= now && contextTokens >= 150000
}

/**
 * Keep-warm held the cache while the person was away: at least one ping read cache tokens and the
 * memo says the cache is still warm. Once it has expired the cold card is the truth, never this.
 */
export function keptAlert(kept: { pings: number; tokens: number } | null, memo: CacheMemo | null, now: number): boolean {
  return kept !== null && kept.pings > 0 && memo !== null && memo.expiresAt > now
}

/**
 * Whether a put-off hot card should be forgotten: only when the window itself has moved on — another
 * window became the hottest, or its reset moved forward by more than an hour. A reading that is
 * missing for a while (a routed model's session carries no plan windows) or that comes from the
 * other source with its reset spelled to the second rather than the minute is the same window, and
 * forgetting on either brought the card back on every turn (2026-10-14, weekly at 87%).
 */
export function hotWindowMoved(previous: Hot | null, next: Hot | null): boolean {
  if (!previous || !next) return false
  if (previous.kind !== next.kind) return true
  const before = previous.resetsAt ? Date.parse(previous.resetsAt) : NaN
  const after = next.resetsAt ? Date.parse(next.resetsAt) : NaN
  return Number.isFinite(before) && Number.isFinite(after) && after - before > 3_600_000
}

export function hotAlert(hot: Hot | null, hidden: number | null): boolean {
  return hot !== null && hot.percent >= 80 && (hidden === null || hot.percent >= hidden + 10)
}

/**
 * The heavy-context band shows once per crossing: seen (or put off) at `hidden` percent, it waits
 * until the context grows SWAMP_STEP points more. A hidden value over 100 is a token count kept by
 * an older mod and is ignored.
 */
export const SWAMP_STEP = 15
export function swampAlert(percent: number | null, hidden: number | null): boolean {
  return percent !== null && (hidden === null || hidden > 100 || percent >= hidden + SWAMP_STEP)
}

/** Rendering consumes eligibility, keeping dismissal and idle decisions outside drawing code. */
export function bandPriority(state: {
  panel?: 'settings' | 'compact' | 'clear' | 'setup' | null
  judgeDown?: boolean; hot?: boolean; result?: boolean; cold?: boolean; swamp?: boolean; kept?: boolean
}): 'settings' | 'compact' | 'clear' | 'setup' | 'judgeDown' | 'hot' | 'result' | 'cold' | 'swamp' | 'kept' | 'dashboard' {
  if (state.panel) return state.panel
  for (const band of ['judgeDown', 'hot', 'result', 'cold', 'swamp', 'kept'] as const) if (state[band]) return band
  return 'dashboard'
}

/** What a conversation swap is, in the words the classic SessionStart hook's `source` uses. */
export type LoadSource = 'resume' | 'clear' | 'fork'

/**
 * What a `session.load` swap is, from its pinned input (SessionLoadInput): `{ id }` resumes, `{ messages }` with
 * rows of the running conversation (each kept row carries a `handle`) branches, and `{ messages }` with no kept
 * row starts afresh as a /clear does (a plan's "clear context" seeds the new chat with its plan, rows with no
 * handle). Both together rewind, which stays the same conversation: null.
 *
 * `session.load` reaches a person's mod where Claude Code's sec-default sends `classic.SessionStart` past it
 * (issue #211), so a conversation's start is told from this event as well.
 */
export function loadSource(e: { id?: string; messages?: readonly { handle?: string }[] }): LoadSource | null {
  if (e.id) return e.messages ? null : 'resume'
  return e.messages?.some(row => typeof row.handle === 'string' && row.handle !== '') ? 'fork' : 'clear'
}

/**
 * What a conversation start does to the keep-warm figures, given the conversation they stand for (`owner`: null before
 * a start has named one) and the one it enters (`entered`). The classic SessionStart hook and `session.load` both
 * tell a swap, in an order the engine does not state, so each decides from the owner alone:
 * - `drop`: the figures stand for another conversation, and a ping must not warm the new one on them;
 * - `told`: the other event has already told this swap (the figures stand for `entered`), so the second leaves the
 *   model figures the first set from its own, and the restored memo stands.
 */
export function chatStart(owner: string | null, entered: string, fromLoad: boolean): { drop: boolean; told: boolean } {
  return { drop: owner !== null && owner !== entered, told: fromLoad && owner === entered }
}
