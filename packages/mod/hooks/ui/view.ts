// What the drawings take: view models register.tsx fills from the mod's state atoms, and the
// callbacks it hands in. Every renderer in ./ is a pure function of (elements, view, actions);
// none of them calls the engine, so they can be drawn and tested anywhere.

import type { AgentRec, BandLimit, BgTask, CostBucket, CostSummary, Effort, JudgeKind, JudgeRun, LadderOptions, LimitItem, Pick as EffortPick, Settings, Skin, StatusRequest, TierTarget } from '../../types'
import type { Appearance } from './theme'
import { t } from '../i18n'
import { DISPLAY, displayText } from './display'
import { limitTone } from './theme'
import type { Lang } from '../i18n'

export type Surface = 'terminal' | 'desktop' | 'vscode' | 'mobile'

/** Where and how big: from `e.surface`, `e.props.bodyColumns` / `maxRows`, the clock and settings. */
export type Frame = {
  surface: Surface
  /** Cells across (`bodyColumns`). */
  columns: number
  /** Rows the band may take (`maxRows`); a pane passes its `scroll.bodyRows`. */
  maxRows: number
  /** A pane's first row in view (`scroll.offset`); the engine asks again when the person scrolls. */
  offset?: number
  /** Epoch ms when drawn; countdowns are computed from it. */
  now: number
  appearance: Appearance
  /** The desktop's skin (look.ts); the terminal draws text whatever it is. */
  skin: Skin
  lang: Lang
}

/** Desktop and the editor draw SVG; the terminal and mobile draw text. */
export function isRich(frame: Frame): boolean {
  return frame.surface === 'desktop' || frame.surface === 'vscode'
}

// ---- Dashboard -------------------------------------------------------------------------------

/**
 * auto: Auto picked it · deciding: the judge is thinking · paused: Auto cannot run on this model ·
 * off: Auto is off (the level is the app's) · manual: the person picked the level.
 */
export type EffortMode = 'auto' | 'deciding' | 'paused' | 'off' | 'manual'

export type RouteView = {
  /** `target`, or `target (requested)` when the router swapped it. */
  model: string
  provider: string
  ok: boolean
  resent: boolean
  status: string
  /** The person cancelled the request (the router logs it "aborted", not ok): not a failure to show. */
  aborted?: true
  effort?: string
  /** Prompt tokens read from cache, in percent. */
  cachePct?: number
  seconds: number
  /** Output tokens a second over the whole request (outputRate), when it has one. */
  rate?: number
  note?: string
}

export type DashboardView = {
  effort: {
    level: Effort | null
    mode: EffortMode
    /** The judge's reason, a few words. */
    why?: string
    /** Who gave it. */
    by?: EffortPick['by']
    /** When the judge started (deciding): keeps the glow's phase across redraws. */
    since?: number
  }
  /** Display name of the main chat's model ("Opus 5.5"); see modelName. */
  model: string | null
  context: { percent: number; tokens: number; window: number } | null
  /** The last main reply's cache; null when unknown. */
  cache: { expiresAt: number; ttlMs: number } | null
  /** `here`: this chat differs from Settings, set by the band's flame. */
  warm: { on: boolean; pings: number; cost: number; stopped?: string; here?: boolean }
  /**
   * The chat runs on an Antigravity agent (Gemini): its implicit cache is best effort with no
   * lifetime to count down or keep warm (a probe hit at 20-45 min and missed at 60+, real chats
   * missed at 27, 2026-12-10), so the band shows no cache timer and no keep-warm control. Set only
   * while true; the stored keep-warm choice is untouched.
   */
  agy?: boolean
  /** The hottest plan window, shown when present. */
  limit: { kind: string; percent: number; resetsAt?: string; save: boolean } | null
  /** Every plan window for the second row, Claude's own first. Absent until read. */
  limits?: LimitItem[]
  /** Which providers and accounts the second row draws (Settings.bandLimits); absent or [] is the default row. */
  bandLimits?: readonly BandLimit[]
  /**
   * The router's Claude plan providers by config name, as the mod has read them (register.tsx
   * limitsClaude): kept after `limits` stops listing one, so a bandLimits choice for it still reads as
   * Claude's (claudeProvider). Absent: the limits' own rows and the default names alone say which.
   */
  claudeProviders?: readonly string[]
  route: RouteView | null
  /** A line from the router side ("router not answering"), shown in place of the route. */
  notice: string | null
  /** Which state the notice is: the router not answering (`down`) or restarted (`restart`); the glyph reads this, not the words. */
  noticeKind?: 'down' | 'restart' | null
  auto: boolean
  agents: { live: number; total: number }
  /** Times this chat was compacted (manual, automatic or by the band), shown on the Compact icon. */
  compactions: number
  logOpen: boolean
  agentsOpen: boolean
  /** The manual effort row is open. */
  effortMenu: boolean
  /** Band parts switched off: 'timer' | 'reason' | 'route'. */
  hide: readonly string[]
  /** Optional chips switched on: 'context' | 'limits'. */
  extras: readonly string[]
  isWorking: boolean
  /** The active operating mode's name; absent when none is on. */
  mode?: string
  /** Short name of this session's user-pinned delegation model. */
  delegationPin?: string
  /** The person's own sentence that pinned it, already cut short. */
  delegationSaid?: string
}

export type BandActions = {
  toggleAuto: () => void
  toggleWarm: () => void
  compact: () => void
  clear: () => void
  /** Has the session's model write a handoff and opens a new session in this folder with it. */
  handoff: () => void
  toggleLog: () => void
  toggleAgents: () => void
  openSettings: () => void
  /** Opens or closes the manual effort row. */
  toggleEffortMenu: () => void
  /** A manual pick: Auto steps aside for it (spec §1 "Person wins"). */
  pickEffort: (effort: Effort) => void
  /** Hides the band (desktop: its × is drawn inside the band). */
  hide?: () => void
  /** Releases the session-only delegation pin. */
  releaseDelegationPin?: () => void
  /** Opens or closes the Context pane (desktop: the context chip is its press). */
  toggleContext?: () => void
  /** Opens or closes the limits pane (desktop: the limits row is its press). */
  toggleLimits?: () => void
}

// ---- Alerts and cards ------------------------------------------------------------------------

export type ResultStage = 'tidying' | 'handingOff' | 'handoffDone' | 'compacting' | 'compacted' | 'failed'

export type AlertView =
  /** The cache expired on a big chat: the next prompt re-reads it all. */
  | { kind: 'cold'; tokens: number; idleMinutes: number }
  /** Keep-warm held the cache while the person was away. */
  | { kind: 'kept'; pings: number; tokens: number; minutesLeft: number }
  /** Context is heavy. */
  | { kind: 'swamp'; percent: number; tokens: number }
  /** A plan window at or above 80%. */
  | { kind: 'hot'; limitKind: string; percent: number; resetsAt?: string; save: boolean }
  /** The judge failed and Auto fell back. */
  | { kind: 'judgeDown'; judge: JudgeKind; reason: string; network?: boolean }
  | { kind: 'result'; stage: ResultStage; detail?: string }
  /** Compact with an optional note of what to keep, and whether the chat tidies up first. */
  | { kind: 'compactNote'; draft: string; tidy: boolean; pick: string; models: { value: string; label: string }[]; cold: boolean }
  /** The band's Clear asks before the conversation is started over. */
  | { kind: 'clear' }

export type AlertActions = {
  compact: (note?: string) => void
  /** Runs the conversation's clear, from the Clear confirm card. */
  clear: () => void
  dismiss: () => void
  toggleSave: () => void
  openSettings: () => void
  /** Each change of the compact note's field. */
  noteInput: (text: string) => void
  /** The compact card's "tidy up first" switch; the last choice is kept. */
  toggleTidy: () => void
  pickCompactModel: (value: string) => void
  /** Copies a written handoff again (its done card). */
  copy: () => void
}

// ---- Settings and setup ----------------------------------------------------------------------

export type JevState = {
  /** Where the key comes from; null when there is none. */
  source: 'env' | 'file' | 'pasted' | 'zen' | null
  test: { state: 'idle' | 'testing' | 'ok' | 'fail'; message?: string }
}

export type SettingsView = {
  settings: Settings
  jev: JevState
  /** What each rung can run (the ticked models); null until the router has answered. */
  ladder?: LadderOptions | null
}

export type SettingsActions = {
  /** Applies and saves each change immediately. */
  patch: (change: Partial<Settings>) => void
  /** Turns a mode on by id, or every mode off with ''. */
  setMode?: (id: string) => void
  /** The Jev key typed into the field (Enter). */
  jevKey: (key: string) => void
  testJev: () => void
  openAllSettings: () => void
  close: () => void
}

export type SetupStep = 1 | 2 | 3 | 4

export type SetupView = {
  step: SetupStep
  draft: Settings
  jev: JevState
}

export type SetupActions = {
  patch: (change: Partial<Settings>) => void
  jevKey: (key: string) => void
  testJev: () => void
  openAllSettings: () => void
  back: () => void
  next: () => void
  /** Saves the draft with setupDone and closes. */
  finish: () => void
  /** Closes with the defaults, setupDone. */
  skip: () => void
}

// ---- Panes -----------------------------------------------------------------------------------

/** One entry of an agent's conversation as the pane draws it (agents.tsx `talkOf`). */
export type AgentEntry =
  /** What it was asked: its first prompt, or a later message sent to it. */
  | { kind: 'prompt'; text: string; receipt?: number }
  /** Its own words. */
  | { kind: 'text'; text: string }
  /** A tool it called: the tool, a short line of its input, how it stands, and an edit's lines added and removed. */
  | { kind: 'tool'; id: string; tool: string; detail: string; state: 'running' | 'ok' | 'error'; added?: number; removed?: number }

/** An agent's conversation as read (`$.session.messages({ agentId })`), or why it could not be. */
export type AgentTalk = { entries: readonly AgentEntry[] } | { deny: string }

export type AgentsView = {
  agents: readonly AgentRec[]
  /** Commands and watches left running in the background, listed with the agents (tasks.ts). */
  tasks?: readonly BgTask[]
  now: number
  /** Every finished agent, not only the latest few. */
  showDone: boolean
  /**
   * The agent whose conversation is open, what of it was read, and what is unfolded: runs of calls
   * by their first call's id, long prompts by `prompt:<n>` (agents.tsx).
   */
  open?: { id: string; talk: AgentTalk; runsOpen?: readonly string[] }
}

export type AgentsActions = {
  toggleDone: () => void
  /** Opens an agent's conversation in the pane. */
  open: (id: string) => void
  /** Back to the list. */
  back: () => void
  /** Folds or unfolds a run of tool calls, named by its first call's id, or a long prompt (`prompt:<n>`). */
  toggleRun: (id: string) => void
}

export type LogView = {
  rows: readonly StatusRequest[]
  mineOnly: boolean
  /** This session's verdicts, listed among its requests. */
  judges?: readonly JudgeRun[]
}

export type LogActions = {
  toggleScope: () => void
  close: () => void
}

/** The limits pane: every plan window the router answered, grouped by provider account. */
export type LimitsView = {
  items: readonly LimitItem[]
  /** What requests cost at API prices, today and over the last seven days; a part absent while it is not known. */
  cost?: { today?: CostSummary; week?: CostSummary }
  /** Save mode holds Auto down until then (epoch ms); absent while it is off. */
  saveUntil?: number
}

export type LimitsActions = {
  close: () => void
}

// ---- Helpers register.tsx and the drawings share ----------------------------------------------

export const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']

export function effortIndex(effort: Effort | null | undefined): number {
  return effort ? EFFORTS.indexOf(effort) : -1
}

export function effortName(effort: Effort, lang: Lang): string {
  return t(lang, 'band.' + effort)
}

/** Route records can contain unknown effort ids; translate only the known display values. */
export function effortLabel(value: string, lang: Lang): string {
  return EFFORTS.includes(value as Effort) ? effortName(value as Effort, lang).toLowerCase() : displayText(value, DISPLAY.name)
}

/** "claude-opus-5-5[1m]" → "Opus 5.5"; ids it does not know pass through, trimmed. */
export function modelName(id: string): string {
  // A pinned worker's id ("anthropic#f952fac6:claude-opus-5-5") shows its model, not the pin.
  const bare = displayText(id, DISPLAY.name).replace(/^[A-Za-z0-9._-]+#[A-Za-z0-9._-]+:/, '').replace(/\[.*?\]/g, '').replace(/^claude-/, '')
  const m = /^(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?/.exec(bare)
  if (m) return m[1]!.charAt(0).toUpperCase() + m[1]!.slice(1) + ' ' + m[2] + (m[3] ? '.' + m[3] : '')
  // A bare alias ("sonnet") reads as its family's name.
  if (/^(opus|sonnet|haiku|fable|mythos)\b/.test(bare) && !bare.includes('-')) return bare.charAt(0).toUpperCase() + bare.slice(1)
  return bare
}

/** A TierTarget as one Select value: `agent` or `agent+model`. */
export function targetValue(target: TierTarget): string {
  return target.model ? target.agent + '+' + target.model : target.agent
}

export function targetOf(value: string): TierTarget {
  const plus = value.indexOf('+')
  return plus < 0 ? { agent: value } : { agent: value.slice(0, plus), model: value.slice(plus + 1) }
}

/**
 * A target as a person reads it: the model for Claude's own agents, else the agent; Claude's agent
 * with no model runs on the session's model and says so.
 */
export function targetLabel(target: TierTarget, lang?: Lang): string {
  if (target.model) return 'Claude ' + modelName(target.model)
  return lang && target.agent === 'general-purpose' ? t(lang, 'workers.sessionModel') : displayText(target.agent, DISPLAY.name)
}

type Usage = NonNullable<StatusRequest['usage']>

export function promptTokens(usage: Usage): number {
  return usage.input + usage.cached + (usage.cacheWrite ?? 0)
}

/**
 * The share of a prompt the cache served, in percent.
 *
 * Rounded down: a request always carries some uncached input (or a cache write), so a whole 100%
 * cannot happen, yet rounding turned 99.96% into 100% on the Agents card (2026-10-25). The log
 * pane and the band's route read the same figure.
 */
export function cachePercent(usage: Usage | undefined): number | undefined {
  if (!usage) return undefined
  const prompt = promptTokens(usage)
  return prompt > 0 ? Math.floor((usage.cached / prompt) * 100) : undefined
}

// Below this a request is mostly fixed overhead, and a rate from it is noise.
const OUTPUT_RATE_MIN_MS = 500

/**
 * Output tokens per second over the request's whole recorded time, the dashboard's figure: the
 * router's `ms` runs from the body read to the response end, so the wait for the first token is in
 * it and this is not the model's generation speed. Only a finished model answer with a real output
 * count has one: not a failure, a resend, a refusal the router answered itself or a web search
 * (answered in one piece), and not an output of 0, which a missing usage also reads as.
 */
export function outputRate(record: StatusRequest): number | undefined {
  if ((record.kind !== undefined && record.kind !== 'messages') || record.purpose === 'web-search' || !record.ok || record.resent || record.upstreamCalled === false) return undefined
  const output = record.usage?.output
  if (typeof output !== 'number' || !Number.isFinite(output) || output <= 0) return undefined
  if (typeof record.ms !== 'number' || !Number.isFinite(record.ms) || record.ms < OUTPUT_RATE_MIN_MS) return undefined
  return (output * 1000) / record.ms
}

/** A rate as the log shows it: one decimal below 100, whole above. */
export function rateText(rate: number): string {
  return rate >= 100 ? String(Math.round(rate)) : rate.toFixed(1)
}

// The requested name's `@effort` is the agent file's default, not what was sent; the sent effort is
// its own field.
export function modelOf(record: StatusRequest): string {
  const at = record.source.lastIndexOf('@')
  const source = at < 0 ? record.source : record.source.slice(0, at)
  // A hosted id's vendor path ("deepseek-ai/") goes, as on the agent cards: the slot is narrow and
  // the provider is named beside it.
  // A pinned worker's account pin ("anthropic#f952fac6:") is not shown either.
  const bare = (id: string) => id.replace(/^[A-Za-z0-9._-]+#[A-Za-z0-9._-]+:/, '').replace(/^.*\//, '')
  // A dated id of the same model (claude-haiku-5-5-20260815 for claude-haiku-5-5) says nothing new.
  return displayText(source.startsWith(record.target) || record.target.startsWith(source) ? bare(record.target) : bare(record.target) + ' (' + bare(source) + ')', DISPLAY.name)
}

export function routeOf(request: StatusRequest): RouteView {
  // An Antigravity agent turn's tokens are on its model calls' rows; the band shows the turn's own
  // cache share and output rate from its totals, as it did when the turn row carried them.
  const record = request.agentCalls ? { ...request, usage: request.agentCalls.total } : request
  const route: RouteView = {
    model: modelOf(record),
    provider: record.provider,
    ok: record.ok,
    resent: record.resent === true,
    status: String(record.status),
    seconds: record.ms / 1000,
  }
  const cache = cachePercent(record.usage)
  if (String(record.status) === 'aborted') route.aborted = true
  if (record.effort) route.effort = record.effort
  if (cache !== undefined) route.cachePct = cache
  const rate = outputRate(record)
  if (rate !== undefined) route.rate = rate
  if (record.note) route.note = record.note
  return route
}

/** The most of a live step the band keeps; it is cut to the band's room when drawn. */
const LIVE_STEP_MAX = 200

const oneLine = (value: unknown): string => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
// By character, not code unit: a step may carry an emoji, which must never be cut in half.
const cutStep = (text: string): string => [...text].slice(0, LIVE_STEP_MAX).join('')

/**
 * The live step in the router's answer to this chat's request poll (`/api/requests?session=`, its
 * `live`): the Antigravity agent's current step in the chat's running turn, on one line. The router's
 * structured `step` is worded in the app's language; a router that sends only `line` (an older one) has
 * that line shown as it is. Null when there is no step.
 */
export function liveStep(body: unknown, lang: Lang = 'en'): string | null {
  const live = body && typeof body === 'object' ? (body as { live?: unknown }).live : undefined
  if (!live || typeof live !== 'object') return null
  const { step, line } = live as { step?: unknown; line?: unknown }
  if (step && typeof step === 'object') {
    const { kind, target, summary } = step as { kind?: unknown; target?: unknown; summary?: unknown }
    const object = oneLine(target)
    // The plan's entry, agy's own thought between tools and its summary of a command are agy's words,
    // shown as given. An older mod has no `thought` kind and shows its generic "working" line instead.
    if ((kind === 'plan' || kind === 'thought') && object) return cutStep(object)
    if (kind === 'execute') return cutStep(oneLine(summary) || t(lang, 'step.execute'))
    if (kind === 'read' && object) return cutStep(t(lang, 'step.read', { file: object }))
    if (kind === 'edit' && object) return cutStep(t(lang, 'step.edit', { file: object }))
    if (kind === 'search') return t(lang, 'step.search')
    if (kind === 'fetch') return t(lang, 'step.fetch')
    return t(lang, 'step.other')
  }
  const text = oneLine(line)
  return text ? cutStep(text) : null
}

/** 1234 → "1.2k", 1_200_000 → "1.2M". */
export function compactNumber(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M'
  if (n >= 10_000) return Math.round(n / 1000) + 'k'
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k'
  return String(Math.round(n))
}

/** A countdown as the band shows it: "58m" above two minutes, "1:45" below, "cold" at zero. */
export function countdown(ms: number, lang: Lang): string {
  if (ms <= 0) return t(lang, 'band.cold')
  const s = Math.ceil(ms / 1000)
  if (s >= 120) return t(lang, 'units.minutes', { n: Math.ceil(s / 60) })
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0')
}

/**
 * The cache countdown as the band and the footer show it: whole minutes rounded up ("42m" … "1m"),
 * "cold" at zero. It changes once a minute, so the band redraws at most once a minute for it.
 */
export function minutesLeft(ms: number, lang: Lang): string {
  if (ms <= 0) return t(lang, 'band.cold')
  return t(lang, 'units.minutes', { n: Math.ceil(ms / 60_000) })
}

/** When minutesLeft next changes for a cache expiring at `expiresAt` (epoch ms); null once cold. */
export function nextMinuteChange(expiresAt: number, now: number): number | null {
  const left = expiresAt - now
  if (left <= 0) return null
  return expiresAt - (Math.ceil(left / 60_000) - 1) * 60_000
}

/** A duration the Agents pane shows: "12s", "4m 05s", "1h 02m". */
export function elapsed(ms: number, lang: Lang): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return t(lang, 'units.seconds', { n: s })
  const m = Math.floor(s / 60)
  if (m < 60) return t(lang, 'units.minSec', { m, s: String(s % 60).padStart(2, '0') })
  return t(lang, 'units.hourMin', { h: Math.floor(m / 60), m: String(m % 60).padStart(2, '0') })
}

/** Seconds with one decimal, as routes and log entries show them: "1.2s". */
export function seconds(value: number, lang: Lang): string {
  return t(lang, 'units.seconds', { n: value.toFixed(1) })
}

export function clockTime(at: string | number): string {
  const date = new Date(at)
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map(n => String(n).padStart(2, '0')).join(':')
}

/** "resets 14:20" or "resets in 3h" from an ISO time. */
export function resetsLabel(resetsAt: string | undefined, now: number, lang: Lang): string | undefined {
  if (!resetsAt) return undefined
  const at = Date.parse(resetsAt)
  if (!Number.isFinite(at)) return undefined
  const left = at - now
  if (left <= 0) return t(lang, 'band.resetting')
  if (left < 3_600_000) return t(lang, 'band.resetsIn', { time: t(lang, 'units.minutes', { n: Math.max(1, Math.round(left / 60_000)) }) })
  if (left < 86_400_000) {
    const d = new Date(at)
    return t(lang, 'band.resetsAt', { time: String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') })
  }
  return t(lang, 'band.resetsIn', { time: t(lang, 'units.days', { n: Math.round(left / 86_400_000) }) })
}

/** Short weekday names by `Date#getDay()`, Sunday first. */
const WEEKDAYS = ['units.weekdaySun', 'units.weekdayMon', 'units.weekdayTue', 'units.weekdayWed', 'units.weekdayThu', 'units.weekdayFri', 'units.weekdaySat'] as const

/** A weekday's short name in the person's language: "Thu", "목". */
function weekdayName(day: number, lang: Lang): string {
  return t(lang, WEEKDAYS[((day % 7) + 7) % 7]!)
}

/** A reset this close reads as the time left; further off, as the weekday and the clock. */
const RESET_NEAR_MS = 20 * 3_600_000

/**
 * A moment as the limits pane names it, in local time to the minute with its date and weekday:
 * "10월 30일 (목) 오후 3:35", "Thu, Oct 30, 3:35 PM", "jue 30 oct, 15:35". A language keeps its
 * own clock (`units.clockHours`: 12 with its morning and afternoon words, or 24).
 */
export function resetMoment(at: number, lang: Lang): string {
  const d = new Date(at)
  const hours = d.getHours()
  const mm = String(d.getMinutes()).padStart(2, '0')
  const twelve = t(lang, 'units.clockHours') === '12'
  const time = t(lang, hours < 12 ? 'units.am' : 'units.pm', { time: (twelve ? String(hours % 12 || 12) : String(hours).padStart(2, '0')) + ':' + mm })
  return t(lang, 'limits.date', { month: t(lang, 'units.month' + (d.getMonth() + 1)), day: d.getDate(), weekday: weekdayName(d.getDay(), lang), time })
}

/**
 * The time from now to a reset: to the minute under a day ("4시간 12분", "35분"), to the hour past
 * one ("2일 5시간"). Counted up to the next whole minute, so a reset 30 seconds off still reads
 * "1분" until it passes.
 */
export function timeLeft(ms: number, lang: Lang): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000))
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const rest = minutes % 60
  if (days > 0) return hours > 0 ? t(lang, 'units.dayHour', { d: days, h: hours }) : t(lang, 'units.days', { n: days })
  if (hours > 0) return rest > 0 ? t(lang, 'units.hourMin', { h: hours, m: rest }) : t(lang, 'units.hours', { n: hours })
  return t(lang, 'units.minutes', { n: rest })
}

/**
 * A reset as a short detail reads it: "2시간 뒤" while the window is close, else the weekday and
 * the local time ("목 09:00"), "초기화 중" once it has passed. The hover tips keep the whole
 * sentence (`resetsLabel`); the limits pane names the moment whole (`resetMoment`). Twenty hours is
 * where the router's own status label (`limitLabel` in session.ts) stops naming the clock and
 * names the day.
 */
export function resetShort(resetsAt: string | undefined, now: number, lang: Lang): string | undefined {
  if (!resetsAt) return undefined
  const at = Date.parse(resetsAt)
  if (!Number.isFinite(at)) return undefined
  const left = at - now
  if (left <= 0) return t(lang, 'band.resetting')
  if (left < RESET_NEAR_MS) {
    const minutes = Math.max(1, Math.round(left / 60_000))
    return t(lang, 'band.resetIn', { time: minutes < 60 ? t(lang, 'units.minutes', { n: minutes }) : t(lang, 'units.hours', { n: Math.round(minutes / 60) }) })
  }
  return t(lang, 'band.resetDay', { day: weekdayName(new Date(at).getDay(), lang), time: clockTime(at).slice(0, 5) })
}

/** "five_hour" → "5-hour", "seven_day" → "Weekly". */
export function limitName(kind: string, lang: Lang): string {
  if (kind === 'five_hour') return t(lang, 'band.fiveHour')
  if (kind === 'seven_day') return t(lang, 'band.weekly')
  return displayText(kind.replace(/_/g, ' '), DISPLAY.name)
}

// ---- Limits row ----------------------------------------------------------------------------------

/** A plan window's short name as the limits row shows it: the window, or the model's own name. */
export function limitItemName(item: Pick<LimitItem, 'kind' | 'label' | 'windowMinutes'>, lang: Lang): string {
  if (item.kind === 'five_hour' || item.kind === 'seven_day') return limitName(item.kind, lang)
  if (item.kind === 'scoped') return displayText(item.label || item.kind, DISPLAY.name)
  const minutes = item.windowMinutes
  if (minutes === 300) return limitName('five_hour', lang)
  if (minutes === 10080) return limitName('seven_day', lang)
  if (typeof minutes === 'number' && minutes > 0) {
    if (minutes % 1440 === 0) return t(lang, 'units.days', { n: minutes / 1440 })
    if (minutes % 60 === 0) return t(lang, 'units.hours', { n: minutes / 60 })
    return t(lang, 'units.minutes', { n: minutes })
  }
  return displayText(item.label || item.kind.replace(/_/g, ' '), DISPLAY.name)
}

/**
 * One limits group as the row heads it: a provider's own, or one of its accounts ("GPT", "GPT 1", …),
 * with the account's owner id, label and in-use mark when the router gave them.
 */
export type LimitGroup = { key: string; provider: string; type?: string; title?: string; account: number; accountId?: string; accountAliases?: string[]; accountLabel?: string; inUse?: true; bankedResets?: LimitItem['bankedResets']; items: LimitItem[] }

/** Whether a group is Claude's own plan. */
const isClaude = (g: Pick<LimitGroup, 'provider' | 'type'>): boolean => g.type === 'anthropic' || g.provider === 'claude'

/**
 * The groups the row draws, one per provider account, Claude's plan first (the row keeps it to the
 * last when narrow) and otherwise the router's answer order. Each window's item is unchanged.
 */
export function limitGroups(items: readonly LimitItem[]): LimitGroup[] {
  const groups: LimitGroup[] = []
  const index = new Map<string, LimitGroup>()
  for (const item of items) {
    const key = item.provider + '#' + item.account
    let group = index.get(key)
    if (!group) {
      group = {
        key,
        provider: item.provider,
        ...(item.type ? { type: item.type } : {}),
        ...(item.title ? { title: item.title } : {}),
        account: item.account,
        ...(item.accountId ? { accountId: item.accountId } : {}),
        ...(item.accountAliases?.length ? { accountAliases: item.accountAliases } : {}),
        ...(item.accountLabel ? { accountLabel: item.accountLabel } : {}),
        ...(item.inUse ? { inUse: true as const } : {}),
        items: [],
      }
      index.set(key, group)
      groups.push(group)
    }
    if (item.kind === 'banked-reset') {
      if (item.bankedResets) group.bankedResets = item.bankedResets
    } else group.items.push(item)
  }
  // Claude's own plan comes first however the router ordered it; a stable sort keeps the rest.
  const rank = (g: LimitGroup) => (isClaude(g) ? 0 : 1)
  return groups.sort((a, b) => rank(a) - rank(b))
}

/**
 * The owner's choice for each provider `bandLimits` names, the first entry for a provider winning as
 * the settings' normalization keeps it. An entry of a shape this build does not know is no choice:
 * its provider keeps the default row.
 */
function bandChoices(choices: readonly BandLimit[]): Map<string, BandLimit> {
  const out = new Map<string, BandLimit>()
  for (const c of choices) {
    const known = c.show === 'off' || c.show === 'all' || (c.show === 'accounts' && Array.isArray(c.accounts))
    if (known && !out.has(c.provider)) out.set(c.provider, c)
  }
  return out
}

/**
 * The groups the band's limits row draws. A provider `choices` (Settings.bandLimits, picked in the
 * dashboard) does not name keeps one account: the one the router serves new turns with (the first
 * when none is marked: an older router, or the in-use account's usage not known yet), so the narrow
 * row reads one "Claude", one "GPT", one "Gemini"; the pane lists them all. Until 2026-11-05 only
 * Claude was narrowed: a second Gemini account in use left the row showing the first, spent one,
 * because the narrow row dropped later accounts first.
 * A provider it names (2026-11-19) shows nothing ('off'), every account the router answered for
 * ('all'), or only the accounts whose owner id is listed ('accounts'). A listed account the router
 * did not answer for (paused, not read yet, removed) is never stood in for by another account's
 * figures: when none of them answered, the provider is left out. Within a named provider the
 * account in use comes first and the rest keep their order, so the narrow row, which drops a
 * provider's later accounts first, keeps the one spending. Providers keep their order.
 */
export function bandLimitGroups(groups: readonly LimitGroup[], choices: readonly BandLimit[] = []): LimitGroup[] {
  const chosen = bandChoices(choices)
  const kept = new Map<string, LimitGroup>()
  for (const g of groups) {
    if (!g.items.length || chosen.has(g.provider)) continue
    const held = kept.get(g.provider)
    if (!held || (g.inUse && !held.inUse)) kept.set(g.provider, g)
  }
  const shown = (g: LimitGroup): boolean => {
    const choice = chosen.get(g.provider)
    if (!choice) return kept.get(g.provider) === g
    if (choice.show === 'off') return false
    // By its owner id or one it answers to: Claude's login row stands for the stored copies of it the router hides.
    return choice.show === 'all' || (choice.show === 'accounts' && [g.accountId, ...(g.accountAliases ?? [])].some(id => id !== undefined && choice.accounts.includes(id)))
  }
  const drawn = groups.filter(g => g.items.length && shown(g))
  // A named provider's accounts together, at the place of its first, the one in use leading.
  const out: LimitGroup[] = []
  for (const g of drawn) {
    if (!chosen.has(g.provider)) out.push(g)
    else if (!out.some(o => o.provider === g.provider)) {
      const mine = drawn.filter(o => o.provider === g.provider)
      out.push(...mine.filter(o => o.inUse), ...mine.filter(o => !o.inUse))
    }
  }
  return out
}

/**
 * Which of the band's groups carry their account's number. A provider `choices` does not name reads
 * as the band always has: by limitGroupNumbered on the band's own groups, one account and so
 * unnumbered. A provider shown 'all' or by chosen accounts numbers its accounts as the pane does
 * (the router's index + 1) when the router answered more than one account for it (`full`, before any
 * choice), when the account is not the router's first, or when the choice lists more than one: a
 * chosen account then never reads as a bare "GPT" another could be taken for.
 */
export function bandLimitNumbered(full: readonly LimitGroup[], band: readonly LimitGroup[], choices: readonly BandLimit[] = []): (group: LimitGroup) => boolean {
  const chosen = bandChoices(choices)
  const plain = limitGroupNumbered(band)
  const several = limitGroupNumbered(full)
  return group => {
    const choice = chosen.get(group.provider)
    if (!choice || choice.show === 'off') return plain(group)
    return several(group) || group.account > 0 || (choice.show === 'accounts' && choice.accounts.length > 1)
  }
}

/**
 * Whether a group is its provider's first in `groups`, compared by key since the narrow row draws
 * copies: save mode's word follows Claude's windows once, not after each Claude account the row shows.
 */
export function firstOfProvider(groups: readonly LimitGroup[]): (group: LimitGroup) => boolean {
  const first = new Map<string, string>()
  for (const g of groups) if (!first.has(g.provider)) first.set(g.provider, g.key)
  return group => first.get(group.provider) === group.key
}

/**
 * Whether `provider` is one of Claude's own plan providers, for the owner's bandLimits choice. One the
 * limits read lists is judged by its rows' type, as its groups are (isClaude). One it lists nothing of
 * (its only account paused, its usage not read yet, the router just restarted) is judged by the names
 * the mod remembers the router listing as Claude (`claudeProviders`), else by the names Claude's
 * provider has by default, 'anthropic' on the router and 'claude' on the fallback path: a Hide stopped
 * hiding the first row's chip once the limits had no Claude row (2026-11-20 review).
 */
function claudeProvider(view: Pick<DashboardView, 'limits' | 'claudeProviders'>, provider: string): boolean {
  const rows = (view.limits ?? []).filter(item => item.provider === provider)
  if (rows.length) return rows.some(isClaude)
  return (view.claudeProviders ?? []).includes(provider) || provider === 'anthropic' || provider === 'claude'
}

/** An account's 5-hour or weekly window, the fuller one (the first on a tie), as the host's own reading is picked (register.tsx refreshUsage). */
function mainWindow(group: LimitGroup): LimitItem | undefined {
  return group.items.reduce<LimitItem | undefined>((top, item) => (item.kind === 'five_hour' || item.kind === 'seven_day') && (!top || item.percent > top.percent) ? item : top, undefined)
}

/**
 * The Claude limit the first row shows (the desktop's chip, the terminal's fact, the minimal footer)
 * under the owner's bandLimits choice. The host's reading (`limit`) is Claude Code's own for this
 * session and says nothing of whose account it is: with stored account B chosen and the app logged
 * into A, the chip that stands in when the second row does not fit showed A's figure, and with Claude
 * hidden and no Claude row in the limits (its only account paused) the chip came back (2026-11-20
 * review). So once a Claude provider is set to 'off' or to chosen accounts, the host's reading is
 * never shown: 'off' shows none; chosen accounts show the reading of the one in use among them, else
 * of the first with a 5-hour or weekly window, its fuller window, save mode as the host's reading has
 * it; none when no chosen account was read (one paused or removed matches nothing, and no other
 * account stands in for it). A Claude provider the limits list with no choice, one set to 'all', and
 * no choice for Claude at all keep the host's reading as before, and so show none while the host has
 * none. A chosen account's reading shows whether or not the host has one (second review, 2026-11-20:
 * a session on a routed non-Claude model has none, and the chosen account's figure is the router's
 * anyway); save mode's word comes with the host's reading, which is where its state is kept.
 */
export function bandClaudeLimit(view: Pick<DashboardView, 'limit' | 'limits' | 'bandLimits' | 'claudeProviders'>): DashboardView['limit'] {
  const limit = view.limit
  const choices = view.bandLimits ?? []
  const chosen = [...bandChoices(choices).values()].filter(c => claudeProvider(view, c.provider))
  const items = view.limits ?? []
  // A Claude provider read with no choice draws its account in use, which the host's reading has
  // always stood for; 'all' draws every account, the host's among them.
  const listed = new Set(items.filter(isClaude).map(item => item.provider))
  const open = chosen.some(c => c.show === 'all') || [...listed].some(provider => !chosen.some(c => c.provider === provider))
  if (!chosen.length || open) return limit
  const named = new Set(chosen.filter(c => c.show === 'accounts').map(c => c.provider))
  const readable = bandLimitGroups(limitGroups(items), choices).filter(g => named.has(g.provider) && mainWindow(g))
  const group = readable.find(g => g.inUse) ?? readable[0]
  const top = group && mainWindow(group)
  return top ? { kind: top.kind, percent: top.percent, ...(top.resetsAt ? { resetsAt: top.resetsAt } : {}), save: limit?.save ?? false } : null
}

/**
 * Whether the owner's bandLimits choice, not a lack of readings, leaves the limits row nothing to
 * draw: the limits extra on and windows read, none of them chosen. The row was the band's way into
 * the limits pane, and on a Claude-only install with Claude hidden nothing on the band opened it any
 * more (2026-11-20 review), so the first row then keeps that way (band.tsx limitDrawn). Never with no
 * choice, which always draws a window when there is one.
 */
export function bandLimitsHidden(view: Pick<DashboardView, 'limits' | 'bandLimits' | 'extras'>): boolean {
  const items = view.limits ?? []
  return view.extras.includes('limits') && items.length > 0 && !bandLimitGroups(limitGroups(items), view.bandLimits).length
}

/**
 * The generic name the router gives an account the owner never named ("Claude account 2", "ChatGPT
 * account"): it says nothing the number does not, so the pane leaves it out.
 */
const PLACEHOLDER_LABEL = /^(?:Claude|ChatGPT|Google) account(?: \d+)?$/i

/** The most of an account's label the pane shows, in UTF-16 units (displayText adds "…"). */
const ACCOUNT_LABEL_MAX = 24

/**
 * An account's label as the pane shows it beside the group's name: an email's local part
 * ("work@example.com" → "work"), anything else as given, cut short; '' for none or a placeholder.
 */
export function limitAccountLabel(label: string | undefined): string {
  const clean = displayText(label ?? '', DISPLAY.name).trim()
  if (!clean || PLACEHOLDER_LABEL.test(clean)) return ''
  const at = clean.indexOf('@')
  return displayText(at > 0 ? clean.slice(0, at) : clean, ACCOUNT_LABEL_MAX)
}

/**
 * What the pane says after a numbered group's name: `tag`, "사용 중" on the account the router serves
 * new turns with, set apart right after the name (a badge on the desktop, in brackets on the
 * terminal) and never cut; then `label`, the account's own name short and dim, which is cut first
 * when room runs out. Both empty for a provider with one account, which reads as it always has.
 */
export function limitGroupAccount(group: Pick<LimitGroup, 'accountLabel' | 'inUse'>, numbered: boolean, lang: Lang): { tag: string; label: string } {
  if (!numbered) return { tag: '', label: '' }
  return { tag: group.inUse ? t(lang, 'limits.inUse') : '', label: limitAccountLabel(group.accountLabel) }
}

/** The head's name when the item carries none: from its kind, else its config name. */
function groupTitle(group: Pick<LimitGroup, 'provider' | 'type' | 'title'>): string {
  if (group.title) return group.title
  if (isClaude(group)) return 'Claude'
  if (group.type === 'chatgpt' || group.provider === 'chatgpt') return 'GPT'
  if (group.type === 'google') return 'Gemini'
  return group.provider
}

/**
 * A provider's config name as the limits pane names its group ("anthropic" → "Claude", "chatgpt" →
 * "GPT", "opencode-go" → "Go"): the title the router gave its plan windows, else the name its
 * type or id implies, else the id itself. The cost tile names its providers by it.
 */
export function providerDisplayName(provider: string, items: readonly LimitItem[]): string {
  const item = items.find(i => i.provider === provider)
  const named = item ? groupTitle(item) : provider === 'anthropic' ? 'Claude' : groupTitle({ provider })
  return displayText(named, DISPLAY.name)
}

/** A group's head: "Claude", "GPT", "Gemini", or its config name; "GPT 1"/"GPT 2" when numbered. */
export function limitGroupName(group: Pick<LimitGroup, 'provider' | 'type' | 'title' | 'account'>, numbered: boolean): string {
  const title = displayText(groupTitle(group), DISPLAY.name)
  return numbered ? title + ' ' + (group.account + 1) : title
}

/**
 * Which groups carry their account's number: a provider with more than one account ("GPT 1",
 * "GPT 2"). Decided on the whole set the router answered, before any narrowing, so the number is
 * the account's own and holds even when only one of them is drawn.
 */
export function limitGroupNumbered(groups: readonly LimitGroup[]): (group: LimitGroup) => boolean {
  const accounts = new Map<string, number>()
  for (const group of groups) accounts.set(group.provider, (accounts.get(group.provider) ?? 0) + 1)
  return group => (accounts.get(group.provider) ?? 1) > 1
}

/**
 * The groups that fit `budget`, narrowing in this order: first the scoped windows (3P, …) of every
 * group but the first, one group's at a time from the last group back (all of them going at once
 * hid Fable for Gemini's two 3P windows, 2026-10-15); then a later provider's secondary accounts
 * (the last one first); then a later provider's whole group, last first; only then the first
 * group's own scoped windows (Claude's Fable). The owner wants Claude's Fable on the band over later
 * providers (2026-11-10). Claude's group (the first) stays to the last, even when it is a stored
 * account (account 1…) the row shows for being in use; index 0 is the first group whether or not
 * it is Claude's. Then the refill: the scoped windows dropped above come back into the groups still
 * drawn, Claude's group first and the rest from first to last, each window only while the row still
 * fits (so Gemini's 3P returns when the groups dropped after it leave room). A dropped group or
 * secondary account never returns. Null when even that does not fit (no row).
 * `width` measures a set of groups the way the row draws it.
 */
export function narrowLimitGroups(groups: readonly LimitGroup[], budget: number, width: (gs: readonly LimitGroup[]) => number): LimitGroup[] | null {
  let out = [...groups]
  // A group left with no window goes too. Index 0 is passed only by the last step below.
  const dropScoped = (at: number) => {
    out = out.map((g, j) => j === at ? { ...g, items: g.items.filter(item => item.kind !== 'scoped') } : g).filter(g => g.items.length > 0)
  }
  for (let i = out.length - 1; i >= 1 && width(out) > budget; i--) {
    if (out[i]!.items.some(item => item.kind === 'scoped')) dropScoped(i)
  }
  // A secondary account is one whose provider already shows an earlier group, not any account
  // numbered past 0: the band keeps one group a provider (bandLimitGroups), and Gemini's account in
  // use being account 1 hid Gemini whenever the row was short while MiniMax, after it, stayed (2026-11-09).
  const secondary = (g: LimitGroup, i: number) => out.some((o, j) => j < i && o.provider === g.provider)
  while (width(out) > budget && out.some(secondary)) {
    const at = out.map(secondary).lastIndexOf(true)
    out = out.filter((_, i) => i !== at)
  }
  while (width(out) > budget && out.length > 1) out = out.slice(0, -1)
  // Only now the first group's own scoped windows: Claude's Fable outlasts every later provider.
  if (width(out) > budget && out.length) dropScoped(0)
  if (!out.length || width(out) > budget) return null
  return refillScoped(groups, out, budget, width)
}

/**
 * The scoped windows `shown` lacks, put back into the groups it still draws while the row fits: the
 * first group's first (Claude's Fable), then the others from first to last, each window in its own
 * order and added only if the row still fits with it. A window that does not fit stays out, and no
 * group or account is added back.
 */
function refillScoped(groups: readonly LimitGroup[], shown: LimitGroup[], budget: number, width: (gs: readonly LimitGroup[]) => number): LimitGroup[] {
  let out = shown
  for (let at = 0; at < out.length; at++) {
    const original = groups.find(g => g.key === out[at]!.key)
    if (!original) continue
    for (const item of original.items) {
      if (item.kind !== 'scoped' || out[at]!.items.includes(item)) continue
      const next = out.map((g, j) => j !== at ? g : { ...g, items: original.items.filter(i => i === item || g.items.includes(i)) })
      if (width(next) <= budget) out = next
    }
  }
  return out
}

/** A window's hover tip: "Claude 주간 88% · 4시간 뒤 초기화". */
export function limitItemTip(item: LimitItem, group: string, lang: Lang, now: number): string {
  const reset = resetsLabel(item.resetsAt, now, lang)
  const tip = t(lang, 'band.limitsTip', { provider: group, window: limitItemName(item, lang), value: Math.round(item.percent) + '%', reset: reset ? ' · ' + reset : '' })
  const out = exhaustSentence(item, now, lang)
  return out ? tip + ' · ' + out : tip
}

// ---- Pace forecast -------------------------------------------------------------------------------
//
// A window the router says will reach 100% before it resets (`exhaust_at`, parsed into `exhaustsAt`)
// is at risk whatever its share is now: its figure goes amber, red once the end is an hour off, and
// the band's row says how long is left after the figure. A window without a forecast is as it was.

/** From this close, the forecast is red. */
export const EXHAUST_URGENT_MS = 60 * 60_000

/** Milliseconds until the window runs out at its pace, or null: no forecast, or its moment has passed. */
export function exhaustLeft(item: Pick<LimitItem, 'exhaustsAt'>, now: number): number | null {
  const at = item.exhaustsAt
  return typeof at === 'number' && Number.isFinite(at) && at > now ? at - now : null
}

/** A window's tone: its share's (limitTone), at least amber when it runs out ahead of its reset, red within the hour. */
export function limitItemTone(item: Pick<LimitItem, 'percent' | 'exhaustsAt'>, now: number): 'ink' | 'warn' | 'bad' {
  const share = limitTone(item.percent)
  const left = exhaustLeft(item, now)
  if (left === null || share === 'bad') return share
  return left <= EXHAUST_URGENT_MS ? 'bad' : 'warn'
}

/** The time left as the band's row shortens it: "~45분", "~2시간", "~3일" ("~45m", "~2h", "~3d"). */
export function exhaustShort(ms: number, lang: Lang): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000))
  if (minutes < 60) return '~' + t(lang, 'units.minutes', { n: minutes })
  const hours = Math.round(minutes / 60)
  return '~' + (hours < 48 ? t(lang, 'units.hours', { n: hours }) : t(lang, 'units.days', { n: Math.round(hours / 24) }))
}

/** The widest forms exhaustShort takes in a language, for the row to keep a slot as wide as any of them. */
export function exhaustShortWidest(lang: Lang): string[] {
  return [exhaustShort(59 * 60_000, lang), exhaustShort(47 * 3_600_000, lang), exhaustShort(7 * 86_400_000, lang)]
}

/** "At this pace it runs out in 2h 10m", or '' for a window with no forecast. */
export function exhaustSentence(item: Pick<LimitItem, 'exhaustsAt'>, now: number, lang: Lang): string {
  const left = exhaustLeft(item, now)
  return left === null ? '' : t(lang, 'limits.exhaust', { time: timeLeft(left, lang) })
}

// ---- Pace ----------------------------------------------------------------------------------------
//
// Every window with a reset still ahead says how its pace is going (2026-11-10). A window with no exhaust
// forecast says where its pace takes it at the reset: under 95% is comfortable, 95 to 100 tight (amber
// in the pane). Above 100 the pace says nothing here, since a window that reaches 100% has its exhaust
// forecast. The pane puts the pace as a short label after the time left, not as a line of its own.

/** A window's pace when no exhaust forecast applies: comfortable under 95% projected at its reset, tight from 95 to 100. */
export type PaceLevel = 'comfortable' | 'tight'

/**
 * The pace of a window, or null: an exhaust forecast applies, no projection, more than 100, or no reset
 * still ahead. A passed or missing reset has no time left to put the pace beside; the pane redraws
 * across a reset before the limits are read again, and the old window's projection says nothing about
 * the new one.
 */
export function paceLevel(item: Pick<LimitItem, 'exhaustsAt' | 'projectedPercent' | 'resetsAt'>, now: number): PaceLevel | null {
  if (exhaustLeft(item, now) !== null) return null
  const reset = item.resetsAt ? Date.parse(item.resetsAt) : NaN
  if (!Number.isFinite(reset) || reset <= now) return null
  const projected = item.projectedPercent
  if (typeof projected !== 'number' || !Number.isFinite(projected)) return null
  if (projected < 95) return 'comfortable'
  // A projection that rounds to 100 without an exhaust moment (it lands right at the reset) is tight
  // too; past 100 the exhaust moment has passed (an old reading), and the pace says nothing.
  return projected <= 100 ? 'tight' : null
}

/** The pace as a label after the time left: "projected 84%", or '' when the pace says nothing. */
export function paceLabel(item: Pick<LimitItem, 'exhaustsAt' | 'projectedPercent' | 'resetsAt'>, now: number, lang: Lang): string {
  if (paceLevel(item, now) === null) return ''
  return t(lang, 'limits.paceProjected', { percent: Math.round(item.projectedPercent!) })
}

// ---- Cost ----------------------------------------------------------------------------------------

/**
 * An amount in US dollars as the limits pane writes it: "$12.34", "$1,234.56", "<$0.01" for less
 * than a cent, "$0.00" for none. API prices are in dollars whatever the language.
 */
export function costText(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.00'
  if (usd < 0.005) return '<$0.01'
  return '$' + usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

/**
 * A line's amount: "—" when nothing was priced (its requests have no known price: a $0.00 would say
 * they were free), "≈" before it when part of it is an estimate.
 */
export function costFigure(line: Pick<CostBucket, 'costUsd' | 'unpricedRequests' | 'estimatedRequests'>): string {
  if (line.costUsd <= 0 && line.unpricedRequests > 0) return '—'
  return (line.estimatedRequests > 0 ? '≈' : '') + costText(line.costUsd)
}

