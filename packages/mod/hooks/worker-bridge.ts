// Pure helpers for the Antigravity main-session worker bridge.
//
// The router queues worker requests coming from `agy`'s loopback MCP tools per Claude Code session
// id; the mod polls `/api/mod/worker-jobs`, claims each offer, spawns a real Claude Code subagent
// via `$.agent.spawn(...)`, consumes its `agent.report` so no stray `<task-notification>` enters
// the main chat, and posts the final report back to `/api/mod/worker-jobs/result`.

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

/** Validate a `/api/mod/worker-jobs` poll response for `session`. */
export function parseBridgePoll(raw: unknown, session: string): { jobs: BridgeJobOffer[]; cancelled: string[] } {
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
  return { jobs, cancelled }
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
