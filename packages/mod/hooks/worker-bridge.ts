// Pure helpers for the Antigravity main-session worker bridge.
//
// The router queues worker requests coming from `agy`'s loopback MCP tools per Claude Code session
// id; the mod polls `/api/mod/worker-jobs`, claims each offer, spawns a real Claude Code subagent
// via `$.agent.spawn(...)`, consumes its `agent.report` so no stray `<task-notification>` enters
// the main chat, and posts the final report back to `/api/mod/worker-jobs/result`.

import type { AgentRec, AgentState } from '../types'
import type { AgentEntry } from './ui/view'

export type BridgeTier = 'light' | 'standard' | 'hard' | 'max'
export type BridgeDomain = 'general' | 'ui' | 'backend' | 'review'

export type BridgeJobOffer = {
  jobId: string
  session: string
  description: string
  task: string
  tier?: BridgeTier
  domain?: BridgeDomain
  model?: string
  modelReason?: string
  cwd?: string
}

const JOB_ID = /^wk_[a-f0-9]{16}$/
const TIERS = new Set<string>(['light', 'standard', 'hard', 'max'])
const DOMAINS = new Set<string>(['general', 'ui', 'backend', 'review'])

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

const AGENT_ID = /^[A-Za-z0-9_-]{1,80}$/

/**
 * Validate a `/api/mod/worker-jobs` poll response for `session`. `stopAgents`: the Claude Code agents of workers the
 * main session asked to stop that were started as Claude Code's own background agents (no bridged job here), for
 * the mod to end by their agent id; an older router sends none.
 */
export function parseBridgePoll(raw: unknown, session: string): { jobs: BridgeJobOffer[]; cancelled: string[]; stopAgents: string[] } {
  const obj = asObject(raw)
  const jobs: BridgeJobOffer[] = []
  if (Array.isArray(obj.jobs)) {
    for (const item of obj.jobs) {
      const row = asObject(item)
      if (typeof row.jobId !== 'string' || !JOB_ID.test(row.jobId)) continue
      if (row.session !== session) continue
      if (typeof row.description !== 'string' || !row.description.trim()) continue
      if (typeof row.task !== 'string' || !row.task.trim()) continue
      const rawTier = row.tier === 'heavy' ? 'hard' : row.tier
      const tier = typeof rawTier === 'string' && TIERS.has(rawTier) ? rawTier as BridgeTier : undefined
      const domain = typeof row.domain === 'string' && DOMAINS.has(row.domain) ? row.domain as BridgeDomain : undefined
      const model = typeof row.model === 'string' && row.model.trim() ? row.model.trim() : undefined
      const modelReason = typeof row.modelReason === 'string' && row.modelReason.trim() ? row.modelReason.trim() : undefined
      const cwd = typeof row.cwd === 'string' && row.cwd.trim() ? row.cwd.trim() : undefined
      jobs.push({
        jobId: row.jobId,
        session,
        description: row.description.trim(),
        task: row.task,
        ...(tier ? { tier } : {}),
        ...(domain ? { domain } : {}),
        ...(model ? { model } : {}),
        ...(modelReason ? { modelReason } : {}),
        ...(cwd ? { cwd } : {}),
      })
    }
  }
  const cancelled: string[] = []
  if (Array.isArray(obj.cancelled)) {
    for (const id of obj.cancelled) {
      if (typeof id === 'string' && JOB_ID.test(id)) cancelled.push(id)
    }
  }
  const stopAgents: string[] = []
  if (Array.isArray(obj.stopAgents)) {
    for (const id of obj.stopAgents) {
      if (typeof id === 'string' && AGENT_ID.test(id) && !stopAgents.includes(id) && stopAgents.length < 64) stopAgents.push(id)
    }
  }
  return { jobs, cancelled, stopAgents }
}

/**
 * A bridged worker whose report was posted, or that was stopped (`stopped`), kept by its agent id so a later report
 * of the same agent is recognised (register.tsx `finishedBridges`). A later report of a finished one goes to the
 * router as a later report of its job; one of a stopped worker is swallowed (the router dropped the job, and agy
 * asked for the stop): the first report of a stopped worker is consumed with the bridge entry, and a worker with a
 * background command of its own may report again (§4d-iii "Interim and later reports").
 */
export type FinishedBridge = { jobId: string; session: string; model?: string; later: number; at: number; stopped?: true }
export const FINISHED_BRIDGES_MAX = 500
export const FINISHED_BRIDGES_MS = 24 * 60 * 60_000

/** Remember `agentId`'s bridge as finished (or stopped) at `now`, forgetting the oldest beyond the limits. */
export function rememberFinishedBridge(map: Map<string, FinishedBridge>, agentId: string, item: FinishedBridge, now: number): void {
  map.delete(agentId)
  map.set(agentId, item)
  for (const [id, old] of map) {
    if (map.size <= FINISHED_BRIDGES_MAX && now - old.at <= FINISHED_BRIDGES_MS) break
    map.delete(id)
  }
}

/**
 * The router said agy stopped the job a report was for (`key`: the job's id, or `<jobId>#<n>` of a later report; its
 * 409 carried `stopped`): the job's finished bridge, if there is one, is a stopped worker's from now, so its later
 * reports are swallowed. A first report that beat the router's word to the mod (the mod had not polled since agy's
 * stop) left an ordinary one.
 */
export function markFinishedStopped(map: Map<string, FinishedBridge>, key: string): void {
  const jobId = key.split('#')[0]
  for (const item of map.values()) if (item.jobId === jobId) item.stopped = true
}

/** The finished (or stopped) bridge of `agentId` a later report belongs to; one past its keeping time is forgotten. */
export function finishedBridgeOf(map: Map<string, FinishedBridge>, agentId: string, now: number): FinishedBridge | undefined {
  const done = map.get(agentId)
  if (done && now - done.at > FINISHED_BRIDGES_MS) map.delete(agentId)
  return done && now - done.at <= FINISHED_BRIDGES_MS ? done : undefined
}

/**
 * What this mod can do beyond what every mod could, announced in each poll (`caps=`): a Claude session keeps the mod it
 * started with, so after a router upgrade an older mod answers a request it does not know with nothing, and the router
 * must not tell agy the worker is stopped. `stop-agents`: ends the Claude Code agent of a launched worker named in the
 * poll's `stopAgents` and says whether it did (`/api/mod/worker-jobs/stopped`).
 */
export const BRIDGE_CAPS = ['stop-agents'] as const

/** Whether the answer of a `TaskStop` call says the task was ended: not refused, not an error (a task already over is one). */
export function taskStopEnded(answer: unknown): boolean {
  const reply = asObject(answer)
  return reply.deny === undefined && reply.isError !== true
}

/**
 * The launched workers' agents the router asked the mod to end (`stopAgents`): each is ended once though the router lists
 * it on every poll for its window, and what came of the `TaskStop` is told back (`/api/mod/worker-jobs/stopped`)
 * until the router has it, since only an agent the mod really ended counts as stopped. One that could not be ended is
 * tried again if the router asks again a little later (agy asked again), never in a loop.
 */
export class StopLedger {
  static readonly RETRY_MS = 10_000
  static readonly UNREPORTED_MS = 10 * 60_000
  static readonly MAX = 200
  private readonly items = new Map<string, { session: string; at: number; state: 'trying' | 'ended' | 'failed'; reported: boolean }>()

  /** Whether `agentId` is to be ended now (once, unless an earlier try failed, was told, and the retry time passed). */
  take(agentId: string, session: string, now: number): boolean {
    const old = this.items.get(agentId)
    if (old && !(old.state === 'failed' && old.reported && now - old.at >= StopLedger.RETRY_MS)) return false
    this.items.delete(agentId)
    this.items.set(agentId, { session, at: now, state: 'trying', reported: false })
    while (this.items.size > StopLedger.MAX) this.items.delete(this.items.keys().next().value!)
    return true
  }

  /** The `TaskStop` for `agentId` is over: `ended` it did end the agent. */
  settle(agentId: string, ended: boolean, now: number): void {
    const item = this.items.get(agentId)
    if (item) { item.state = ended ? 'ended' : 'failed'; item.at = now }
  }

  /** What the router is still to be told, oldest first; what it was not told for `UNREPORTED_MS` is let go. */
  unreported(now: number): { agentId: string; session: string; ended: boolean }[] {
    const out: { agentId: string; session: string; ended: boolean }[] = []
    for (const [agentId, item] of this.items) {
      if (item.reported || item.state === 'trying') continue
      if (now - item.at > StopLedger.UNREPORTED_MS) { item.reported = true; continue }
      out.push({ agentId, session: item.session, ended: item.state === 'ended' })
    }
    return out
  }

  /** The router has `agentId`'s outcome. */
  reported(agentId: string): void {
    const item = this.items.get(agentId)
    if (item) item.reported = true
  }

  /** Whether an outcome is still to be told to the router, so polling must go on (`unreported` lets an old one go). */
  pending(): boolean {
    for (const item of this.items.values()) if (item.state !== 'trying' && !item.reported) return true
    return false
  }
}

/**
 * Polling after a main turn ends: a stop agy asked for in the turn's last second reaches a Claude Code agent only through
 * a poll (`stopAgents`), and a launched agent keeps no bridged job here to hold polling open. It goes on `SOFT_MS`
 * past the turn's end, and while no poll that began after the turn's end has been answered, up to `HARD_MS` (a router
 * restarting then, as the mod learns nothing from a poll that failed).
 */
export class StopTail {
  static readonly SOFT_MS = 5_000
  static readonly HARD_MS = 60_000
  private since = 0
  private polled = false

  /** A main turn ended at `now`. */
  begin(now: number): void { this.since = now; this.polled = false }

  /** A turn began: its own polling covers it. */
  end(): void { this.since = 0 }

  /** Whether a tail is running (before its time is judged: `open`). */
  running(): boolean { return this.since > 0 }

  /** A poll that began at `startedAt` was answered. */
  answered(startedAt: number): void { if (this.since && startedAt >= this.since) this.polled = true }

  /** Whether polling must go on at `now`; a tail that has done its part ends here. */
  open(now: number): boolean {
    if (!this.since) return false
    const age = now - this.since
    if (age > StopTail.HARD_MS || (age > StopTail.SOFT_MS && this.polled)) { this.since = 0; return false }
    return true
  }
}

/**
 * Polling while the session is idle with agents of its own still running, on an Antigravity agent model: agy's workers
 * that went out as this session's Claude Code agents can be ended only by this mod (`stopAgents`), and the router asks
 * a mod only while it polls (`modAlive`, 15 s). An idle session stopped polling, so agy in a fork that took the work
 * over was told every such stop "could not be delivered" (router workers.ts `unreachable`). At most one look per
 * `EVERY_MS` (`look`): the caller then reads whether such agents run.
 */
export class IdleAgentPoll {
  static readonly EVERY_MS = 5_000
  private last = Number.NEGATIVE_INFINITY

  /** Whether to look at `now` (once per `EVERY_MS`); a look starts the next interval. */
  look(now: number): boolean {
    if (now - this.last < IdleAgentPoll.EVERY_MS) return false
    this.last = now
    return true
  }
}

/** Whether the router's refusal of a worker's report (409) says the job was stopped by agy (`{ ok: false, stopped: true }`). */
export function refusalStopped(text: string): boolean {
  try { return asObject(JSON.parse(text)).stopped === true } catch { return false }
}

/** The router's tag around a worker notification (router workers.ts `NOTICE_TAG`). */
const NOTICE = /^<ripple-worker-results jobs="wk_[0-9a-f]{16}(?:,wk_[0-9a-f]{16}){0,31}">\n[\s\S]+\n<\/ripple-worker-results>$/
const PLUGIN_HEAD = 'The ripple plugin sent a message:\n'
const PLUGIN_TAIL = "\n\nThis is how Claude Code surfaces a prompt a plugin submits between turns — it starts this turn in the user's place. Address the message above."

/** UserMessage carries the plugin's bare text; also recognize the 2.1.345 frame on stored rows. */
export function isWorkerNotice(text: string): boolean {
  if (!text.startsWith(PLUGIN_HEAD)) return NOTICE.test(text)
  return NOTICE.test(text.slice(PLUGIN_HEAD.length, text.endsWith(PLUGIN_TAIL) ? -PLUGIN_TAIL.length : undefined))
}

const DELIVERY_KEY = /^dl_[0-9a-f]{12}$/

/**
 * The notification of finished workers a poll offers once agy's session is idle (router `WorkerBridge.offer`):
 * the mod submits its text as a turn. `waiting`: reports wait for the running turn, so polling goes on.
 */
export function parseBridgeDelivery(raw: unknown): { deliver?: { key: string; text: string }; waiting: boolean } {
  const obj = asObject(raw)
  const deliver = asObject(obj.deliver)
  const ok = typeof deliver.key === 'string' && DELIVERY_KEY.test(deliver.key) && typeof deliver.text === 'string' && deliver.text.length <= 1_000_000 && NOTICE.test(deliver.text)
  return { ...(ok ? { deliver: { key: deliver.key as string, text: deliver.text as string } } : {}), waiting: obj.waiting === true }
}

/**
 * The router's answer to the poll's `queued` list: the held jobs it still waits to see reach the model; undefined
 * from a router that does not answer it (the mod then lets nothing go on its word).
 */
export function parseBridgeQueued(raw: unknown): string[] | undefined {
  const list = asObject(raw).queued
  return Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string' && JOB_ID.test(id)) : undefined
}

/** The jobs a worker notification names (its tag's `jobs`), for the mod's word that the engine took it. */
export function noticeJobs(text: string): string[] {
  const match = /^<ripple-worker-results jobs="([^"]+)">/.exec(text)
  return match ? match[1]!.split(',').filter(id => JOB_ID.test(id)) : []
}

/** How long the session must sit idle beside a notification the engine accepted, never started, before it counts as dropped. */
export const DELIVERY_IDLE_GRACE_MS = 10_000

/**
 * The mod's bookkeeping of the router's worker notifications (`deliver`). One the engine dropped at once (after
 * an Esc it drops plugin submissions until the person types; a hook may refuse one) or whose submit threw is
 * tried again on a later poll, after a backoff that doubles from 2 s to 60 s. While a submit is under way (it
 * waits for idle) the key is not submitted again.
 *
 * One the engine accepted is *held*: queued, or starting a turn. Accepting is no reading (red-team round 2,
 * 2026-12-11: a queued notification an Esc dropped before it ran was never offered again), so a held one is
 * named to the router on each poll (`heldJobs`) and let go when the router says a request carried it to the
 * model, or it was delivered another way (`confirm`). Meanwhile no notification naming any of its jobs is
 * submitted again, under any key. One the engine dropped from its queue never starts: once the session has sat
 * idle beside it for `DELIVERY_IDLE_GRACE_MS` it is let go (`release`), the router offers it again, and it
 * may be taken again.
 */
export class DeliveryLedger {
  private readonly held = new Map<string, { jobs: string[]; since: number }>()
  private readonly tries = new Map<string, { inFlight: boolean; attempts: number; retryAt: number }>()

  /** Whether the notification `key` naming `jobs` is to be submitted now; if so it is marked under way. */
  take(key: string, jobs: readonly string[], now: number): boolean {
    if (this.held.has(key)) return false
    const holding = new Set(this.heldJobs())
    if (jobs.some(id => holding.has(id))) return false
    const tried = this.tries.get(key)
    if (tried && (tried.inFlight || now < tried.retryAt)) return false
    this.tries.delete(key)
    this.tries.set(key, { inFlight: true, attempts: tried?.attempts ?? 0, retryAt: 0 })
    while (this.tries.size > 64) this.tries.delete(this.tries.keys().next().value!)
    return true
  }

  /** The engine's answer to the submit of `key`: accepted (it entered, or was queued) and held, or not (dropped, threw). */
  settle(key: string, jobs: readonly string[], accepted: boolean, now: number): void {
    const tried = this.tries.get(key)
    if (accepted) {
      this.tries.delete(key)
      this.held.set(key, { jobs: [...jobs], since: now })
      while (this.held.size > 32) this.held.delete(this.held.keys().next().value!)
      return
    }
    const attempts = (tried?.attempts ?? 0) + 1
    this.tries.set(key, { inFlight: false, attempts, retryAt: now + deliveryBackoffMs(attempts) })
  }

  /** The jobs of every notification the engine holds, for the poll's `queued` list. */
  heldJobs(): string[] {
    return [...new Set([...this.held.values()].flatMap(item => item.jobs))]
  }

  /**
   * The router's answer to a poll that named the held jobs `named` (`heldJobs` when the poll went out): those
   * of them it still waits to see reach the model. A held notification all of whose jobs that poll named and
   * none of which it lists was read (or delivered another way, or its session ended) and is let go. One the
   * poll did not name (accepted while the poll was out) is not judged by it: the answer predates its hold
   * (red-team round 3, 2026-12-11: such a stale answer let a new hold go, and the mod submitted it again).
   */
  confirm(waiting: readonly string[], named: readonly string[]): void {
    const still = new Set(waiting)
    const asked = new Set(named)
    for (const [key, item] of [...this.held]) {
      if (!item.jobs.every(id => asked.has(id))) continue
      if (!item.jobs.some(id => still.has(id))) this.held.delete(key)
    }
  }

  /**
   * Held notifications beside which the session has been idle (no main turn) since `idleSince` for the grace:
   * the engine dropped them, as an idle engine starts what it holds at once. Let go, so the router offers them
   * again and they may be taken again. The keys let go.
   */
  release(idleSince: number, now: number, graceMs = DELIVERY_IDLE_GRACE_MS): string[] {
    const out: string[] = []
    for (const [key, item] of [...this.held]) {
      if (now - Math.max(idleSince, item.since) < graceMs) continue
      this.held.delete(key)
      out.push(key)
    }
    return out
  }

  /**
   * The router's current offer (`deliver`'s key, or none): a refused notification kept for another key is
   * dropped, its offer withdrawn or replaced (its reports went another way, or are offered anew), so polling
   * does not go on for it for ever (red-team round 2, 2026-12-11). One under way stays until its submit settles.
   */
  offered(key: string | undefined): void {
    for (const [k, tried] of [...this.tries]) if (k !== key && !tried.inFlight) this.tries.delete(k)
  }

  /** Whether a refused notification waits to be tried again (polling goes on meanwhile). */
  retrying(): boolean {
    return [...this.tries.values()].some(t => !t.inFlight)
  }

  /** Whether the engine holds a notification the router has not yet seen read (polling goes on meanwhile). */
  holding(): boolean {
    return this.held.size > 0
  }
}

/** How long after the `attempts`-th refused submit of a notification the next try waits: 2 s, doubling, at most 60 s. */
export function deliveryBackoffMs(attempts: number): number {
  return Math.min(60_000, 2_000 * 2 ** Math.max(0, attempts - 1))
}

/**
 * Format the prompt handed to `$.agent.spawn(...)` so the mod's own `on('agent.spawn')` →
 * `requestPick` routes it with the exact same tier, domain, standing pin, model-reason check,
 * availability ladder, and `worker-picks.jsonl` telemetry as native Claude main sessions.
 */
export function buildBridgePrompt(job: BridgeJobOffer): string {
  const lines: string[] = []
  if (job.model) {
    lines.push(`[[ripple: ${job.model}]]`)
    if (job.modelReason) lines.push(`Model reason: ${job.modelReason}`)
  } else {
    const tier = job.tier ?? 'standard'
    const domain = job.domain && job.domain !== 'general' ? ` ${job.domain}` : ''
    lines.push(`[[ripple: ${tier}${domain}]]`)
  }
  lines.push(job.task)
  return lines.join('\n')
}

/**
 * Pick the `subagentType` for `$.agent.spawn`. When auto-routing is enabled, `ripple:auto` is
 * registered and triggers `takesOver` → `requestPick`; when `agentAuto` is `'off'`, `ripple:auto`
 * is not registered, so match a generated worker file by name or fall back to `general-purpose`.
 */
export function resolveBridgeSubagentType(job: BridgeJobOffer, agentAuto: string, workerFileNames: Iterable<string>): string {
  if (agentAuto !== 'off') return 'ripple:auto'
  if (job.model) {
    const wanted = job.model.toLowerCase()
    for (const name of workerFileNames) {
      if (name.toLowerCase() === wanted) return name
    }
  }
  return 'general-purpose'
}

export type BridgeSpawnModelAlias = 'sonnet' | 'opus' | 'haiku' | 'fable'

const SPAWN_MODEL_ALIASES = new Set<string>(['sonnet', 'opus', 'haiku', 'fable'])

/**
 * `$.agent.spawn` validates `model` against the Agent tool's schema (`sonnet`, `opus`, `haiku`,
 * `fable`). Concrete Claude ids (`claude-haiku-4-5-20251001`), routed ids (`gpt-5.4-mini@low`),
 * and account-pinned ids (`anthropic#pin:...`) fail Zod validation if passed directly.
 *
 * Return a valid alias when safe, or `undefined` so the subagent starts cleanly and `turn.step`
 * applies the exact routed `model` (and effort) on every step.
 */
export function bridgeSpawnModelArg(model: string | undefined, subagentType: string): BridgeSpawnModelAlias | undefined {
  if (!model) return undefined
  const trimmed = model.trim()
  const lower = trimmed.toLowerCase()
  if (SPAWN_MODEL_ALIASES.has(lower)) return lower as BridgeSpawnModelAlias
  // Generated worker files carry their own `model:` in frontmatter; omitting `model` lets them
  // start without failing input validation while `turn.step` applies any `@effort` suffix.
  if (subagentType !== 'ripple:auto' && subagentType !== 'general-purpose') return undefined
  // Account-pinned or provider-qualified ids must not be collapsed to an unpinned family alias.
  if (trimmed.includes(':') || trimmed.includes('#')) return undefined
  const base = lower.replace(/@[^@]*$/, '').replace(/\[[^\]]*\]$/, '')
  if (SPAWN_MODEL_ALIASES.has(base)) return base as BridgeSpawnModelAlias
  const claude = /^claude-(sonnet|opus|haiku|fable)(?:-|$)/.exec(base)
  return claude ? claude[1] as BridgeSpawnModelAlias : undefined
}

// ---- Antigravity's own subagents ------------------------------------------------------------------
// With the Antigravity provider's `nativeSubagents` on, agy may start subagents of its own. They are
// not Claude Code subagents: the router reads them from agy's own files and lists them with the poll
// (`native`, packages/router/src/providers/antigravity-cli/native-subagents.ts). The mod keeps each
// as an agent record whose id carries NATIVE_PREFIX, so no engine event or call ever names it.

/** The id prefix of a record of one of agy's own subagents. */
export const NATIVE_PREFIX = 'agy:'

export type BridgeNative = {
  id: string
  provider: string
  role: string
  typeName: string
  model?: string
  effort?: string
  state: 'running' | 'done' | 'stopped'
  startedAt: number
  endedAt?: number
  tools: number
  step?: string
  prompt?: string
  report?: string
}

const NATIVE_ID = /^[A-Za-z0-9-]{1,80}$/
const NATIVE_STATES = new Set(['running', 'done', 'stopped'])

function text(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined
}

function time(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined
}

/** Validate the poll's `native` list (absent when the router has none for the session). */
export function parseBridgeNative(raw: unknown): BridgeNative[] {
  const list = asObject(raw).native
  if (!Array.isArray(list)) return []
  const out: BridgeNative[] = []
  for (const item of list.slice(0, 50)) {
    const row = asObject(item)
    if (typeof row.id !== 'string' || !NATIVE_ID.test(row.id)) continue
    if (typeof row.state !== 'string' || !NATIVE_STATES.has(row.state)) continue
    const startedAt = time(row.startedAt)
    if (startedAt === undefined) continue
    const endedAt = time(row.endedAt)
    const model = text(row.model, 120)
    const effort = text(row.effort, 20)
    const step = text(row.step, 200)
    const prompt = text(row.prompt, 8000)
    const report = text(row.report, 8000)
    out.push({
      id: row.id,
      provider: text(row.provider, 120) ?? '',
      role: text(row.role, 240) ?? '',
      typeName: text(row.typeName, 80) ?? '',
      state: row.state as BridgeNative['state'],
      startedAt,
      tools: typeof row.tools === 'number' && Number.isFinite(row.tools) && row.tools >= 0 ? Math.floor(row.tools) : 0,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(endedAt !== undefined ? { endedAt } : {}),
      ...(step ? { step } : {}),
      ...(prompt ? { prompt } : {}),
      ...(report ? { report } : {}),
    })
  }
  return out
}

/** One of agy's own subagents as an agent record: stopped reads as killed, as the pane colours it. */
export function nativeAgentRec(n: BridgeNative): AgentRec {
  const state: AgentState = n.state === 'stopped' ? 'killed' : n.state
  const native = { ...(n.prompt ? { prompt: n.prompt } : {}), ...(n.report ? { report: n.report } : {}) }
  return {
    id: NATIVE_PREFIX + n.id,
    description: n.role || n.typeName || 'Antigravity',
    type: n.typeName ? 'antigravity:' + n.typeName : 'antigravity',
    model: n.model ?? '',
    state,
    startedAt: n.startedAt,
    ...(n.endedAt !== undefined && state !== 'running' ? { endedAt: n.endedAt } : {}),
    ...(state === 'running' && n.step ? { now: n.step } : {}),
    cost: 0,
    ...(n.provider ? { provider: n.provider } : {}),
    ...(n.effort ? { effort: n.effort } : {}),
    tools: n.tools,
    native,
  }
}

/**
 * The agent list with agy's own subagents as the router last listed them: each listed one replaces
 * its record (or is added). A finished record the router no longer lists stays as it was; a running
 * one it no longer lists ended unseen (the router restarted, and agy's processes with it), so it is
 * killed at `now`. Undefined when nothing changed, so the store is not written each second.
 */
export function withNativeAgents(list: readonly AgentRec[], natives: readonly BridgeNative[], now: number): AgentRec[] | undefined {
  const next = [...list]
  let changed = false
  const listed = new Set<string>()
  for (const n of natives) {
    const rec = nativeAgentRec(n)
    listed.add(rec.id)
    const at = next.findIndex(a => a.id === rec.id)
    if (at < 0) { next.push(rec); changed = true; continue }
    if (JSON.stringify(next[at]) !== JSON.stringify(rec)) { next[at] = rec; changed = true }
  }
  for (let i = 0; i < next.length; i++) {
    const rec = next[i]!
    if (rec.state !== 'running' || !isNativeAgent(rec.id) || listed.has(rec.id)) continue
    const { now: _step, ...rest } = rec
    next[i] = { ...rest, state: 'killed', endedAt: now }
    changed = true
  }
  return changed ? next : undefined
}

/** Whether an agent record is one of agy's own subagents. */
export function isNativeAgent(id: string): boolean {
  return id.startsWith(NATIVE_PREFIX)
}

/**
 * What the pane shows of one of agy's own subagents when opened: what it was asked, the step it is
 * on while it runs, and its last words to agy (the pane draws a finished agent's last words as its
 * answer). agy keeps the rest in its own files.
 */
export function nativeTalk(rec: AgentRec): AgentEntry[] {
  const out: AgentEntry[] = []
  if (rec.native?.prompt) out.push({ kind: 'prompt', text: rec.native.prompt })
  if (rec.state === 'running' && rec.now) out.push({ kind: 'tool', id: rec.id + ':step', tool: 'agy', detail: rec.now, state: 'running' })
  if (rec.native?.report) out.push({ kind: 'text', text: rec.native.report })
  return out
}
