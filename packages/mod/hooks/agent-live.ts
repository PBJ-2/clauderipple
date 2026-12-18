// What a worker running on the Antigravity agent is doing now, drawn over its card in the Agents pane.
//
// agy runs its tools itself: none of them reaches Claude Code as a tool call, so the card's step and
// tool count (fed by Claude Code's tool events) stay empty, and agy's usage arrives only with the turn's
// end. A worker that ran six tools and then wrote a long answer showed "tokens – cache – tools 0 ·
// thinking" for five minutes (2026-12-17). The router keeps each worker turn's step, agy's tool calls
// and the usage the response would tell Claude Code if it ended now, and gives them with the band's own
// poll (`/api/requests?session=` `workers`, by Claude Code agent id, the id of the AgentRec).
//
// The overlay is drawn over a running record only; the record itself is written once per turn, when the
// turn is over, to keep agy's tool count on it (`agyTurn` marks the turn taken). A router without the
// field changes nothing.

import type { AgentLive, AgentLiveOverlay, AgentRec } from '../types'
import { t } from './i18n'
import type { Lang } from './i18n'
import { liveStep } from './ui/view'

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const count = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined

/** The router's worker turns in its answer to the session's request poll, by agent id; empty when it sends none. */
export function agentLiveOf(body: unknown): Record<string, AgentLive> {
  const out: Record<string, AgentLive> = {}
  const workers = isObject(body) ? body.workers : undefined
  if (!isObject(workers)) return out
  for (const [id, raw] of Object.entries(workers)) {
    if (!id || !isObject(raw)) continue
    const turn = typeof raw.turn === 'string' && raw.turn ? raw.turn : undefined
    const at = typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw.at : undefined
    const tools = count(raw.tools)
    if (turn === undefined || at === undefined || tools === undefined) continue
    const live: AgentLive = { turn, at, tools }
    if (raw.ended === true) live.ended = true
    if (typeof raw.line === 'string') live.line = raw.line
    if (isObject(raw.step) && typeof raw.step.kind === 'string') {
      const step: NonNullable<AgentLive['step']> = { kind: raw.step.kind }
      if (typeof raw.step.target === 'string') step.target = raw.step.target
      if (typeof raw.step.summary === 'string') step.summary = raw.step.summary
      live.step = step
    }
    if (raw.writing === true) live.writing = true
    if (isObject(raw.usage)) {
      const input = count(raw.usage.input), cached = count(raw.usage.cached), output = count(raw.usage.output)
      if (input !== undefined && cached !== undefined && output !== undefined) live.usage = { input, cached, output }
    }
    out[id] = live
  }
  return out
}

/**
 * The records once the turns that are over keep agy's tool count: a turn the router reports `ended`
 * (its exact count), or one drawn before that is gone from its answer (the router restarted, or the
 * end was missed: the last count seen). Each turn once (`agyTurn`). Undefined when nothing changes.
 */
export function foldAgentLive(list: readonly AgentRec[], shown: Readonly<Record<string, AgentLiveOverlay>>, fresh: Readonly<Record<string, AgentLive>>): AgentRec[] | undefined {
  let changed = false
  const out = list.map(rec => {
    const now = fresh[rec.id]
    const before = shown[rec.id]
    const over = now?.ended ? now : before && (!now || now.turn !== before.turn) ? before : undefined
    if (!over || rec.agyTurn === over.turn) return rec
    changed = true
    return { ...rec, tools: (rec.tools ?? 0) + over.tools, agyTurn: over.turn }
  })
  return changed ? out : undefined
}

/**
 * The running turns to draw over their cards: a running record's, not yet taken onto it. The usage is
 * the router's latest; a turn whose response just ended (no usage any more, the record's step not yet
 * in) keeps the last it showed, and `outputBase` is the record's output total when the turn was first
 * seen, so the overlay's usage stops counting once the turn's own step reaches the record.
 */
export function liveOverlays(list: readonly AgentRec[], fresh: Readonly<Record<string, AgentLive>>, shown: Readonly<Record<string, AgentLiveOverlay>>): Record<string, AgentLiveOverlay> {
  const out: Record<string, AgentLiveOverlay> = {}
  for (const rec of list) {
    const live = fresh[rec.id]
    if (!live || live.ended || rec.state !== 'running' || rec.agyTurn === live.turn) continue
    const same = shown[rec.id]?.turn === live.turn ? shown[rec.id] : undefined
    const usage = live.usage ?? same?.usage
    out[rec.id] = { ...live, ...(usage ? { usage } : {}), outputBase: same ? same.outputBase : rec.outputTotal ?? 0 }
  }
  return out
}

/**
 * The record as its card draws it while its turn runs: agy's step in the words the band uses
 * (`liveStep`), or that it writes its answer, since when; agy's tools added to the record's; and the
 * usage the turn would report now, in place of the last step's, until the turn's own step lands.
 */
export function withAgentLive(rec: AgentRec, live: AgentLiveOverlay | undefined, lang: Lang): AgentRec {
  if (!live || rec.state !== 'running' || rec.agyTurn === live.turn) return rec
  const out: AgentRec = { ...rec, tools: (rec.tools ?? 0) + live.tools }
  const step = live.step || live.line !== undefined ? liveStep({ live: { ...(live.line !== undefined ? { line: live.line } : {}), ...(live.step ? { step: live.step } : {}) } }, lang) : null
  const now = step ?? (live.writing ? t(lang, 'agents.writing') : null)
  if (now) {
    out.now = now
    out.toolSince = live.at
  }
  if (live.usage && (rec.outputTotal ?? 0) === live.outputBase) {
    out.usage = { input: live.usage.input, cached: live.usage.cached, cacheWrite: 0, output: live.usage.output }
    out.outputTotal = live.outputBase + live.usage.output
  }
  return out
}
