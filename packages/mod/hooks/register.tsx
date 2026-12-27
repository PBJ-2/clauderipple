// Engine wiring lives here: imported logic and drawings never receive the engine interface.
// Timers own background work; hooks only admit/rewrite a request and record its result.
import { atom, read, update } from 'claude-code'
import type { AgentSpawnInput, EngineInterface, ModelCompleteResult, ModelForkResult, PermissionRequestDecision, Register, RenderElement, RenderInput, RenderNode, SessionCompactResult, SessionContextBreakdown, SessionContextUsage, SessionMessage, SessionRateLimit, ToolCallInput, ToolCallResult, TurnStepChunk, TurnStepInput, TurnStepResult, TurnUsage } from 'claude-code'
import type { AgentRec, BgTask, CacheMemory, CostSummary, Effort, JudgeInput, JudgeKind, JudgeRun, LimitItem, ModSettingsSnapshot, Pick, Settings, StatusRequest, TierTarget, Verdict, WorkerCandidate, WorkerPick, WorkerVerdict } from '../types'
import { MOD_SETTINGS_SCHEMA_VERSION, RUNG_EFFORT, applySettingsChanges, normalizeSettings, settingsChanges } from './settings'
import { rungOf, workerLadderLine } from './ladder'
import { debugText, langFrom, langFromEnv, t } from './i18n'
import type { Lang } from './i18n'
import { EFFORT_JUDGE_SYSTEM, bounded, choosePick, isAgyModel, isCacheSafeModel, jevEffortRequest, jevFailure, jevUsage, judgeContext, modeReportDue, parseEffortVerdict, parseJevEffort, parseJevKey, explicitEffortRequest, shouldJudge, wantsLastingEffort, type ModeReport } from './judge'
import { AUTO_DESCRIPTION, NATIVE_AGENTS, TIER_MARKERS, agentProvider, candidateUsable, chatgptUsable, claudeCandidates, ladderOptionsFrom, ladderFallbackModels, ladderPick, liveProviders, markerDomain, modelReason, readMarker, routerModelOptions, resolveClaudeModel, pinnedAccountName, pinnedAccountNames, ruleReason, spawnModel, spawnTitle, titleName, takesOver, tierOf, userSaid, withoutReason, withoutRouting, workerRule, zenJev } from './workers'
import { BRIDGE_CAPS, DeliveryLedger, IdleAgentPoll, StopLedger, StopTail, bridgeSpawnModelArg, buildBridgePrompt, finishedBridgeOf, isNativeAgent, isWorkerNotice, markFinishedStopped, nativeTalk, noticeJobs, parseBridgeDelivery, parseBridgeNative, parseBridgePoll, parseBridgeQueued, refusalStopped, rememberFinishedBridge, resolveBridgeSubagentType, taskStopEnded, withNativeAgents, type BridgeJobOffer, type FinishedBridge } from './worker-bridge'
import { MARKER, agentFilePaths, agentModel, ancestorFolders, definedModel, delegationPin as parseDelegationPin, fixSpawn, humanText, pinInstruction, pinSaid } from './worker'
import { activeModeOf, chatgptProviders, claudeWindow, eagerNote, gptLimitsFrom, modeKey, modeOver, quotaWindows, resetProvider, routingSettings } from './modes'
import type { QuotaWindow } from './modes'
import type { Spawn, WorkerFix } from './worker'
import { afterPing, cacheMemoryKey, CACHE_MEMORY_PREFIX, laterMemo, liveContextTokens, nextMemo, restoreFromResume, savedMemory, shouldPing, staleMemory, warmWillHold } from './cache'
import { CLAUDE_PROVIDERS_MAX, HEAVY_PERCENT, bandPriority, chatStart, loadSource, claudeLimitsFrom, claudeProvidersFrom, claudeScopedFrom, coldAlert, contextWindow, countsPrecisely, modelCompactWindow, hotAlert, hottest, hotWindowMoved, keptAlert, costFromSummary, localMidnight, routerLimitItems, saveUntil as limitSaveUntil, swampAlert, swamped } from './session'
import type { ScopedLimit } from './session'
import { QUICK_PROMPT, wrapForNewChat } from './handoff'
import { APPROVAL_BODY_CAP, APPROVAL_FRESH_MARGIN_MS, APPROVAL_FRESH_MS, askId, decisionOf, heldReply, needsInput, usableAnswer } from './approval'
import type { HeldReply, HostAnswer } from './approval'
import { steersTurn, stopsTurn } from './inbox'
import { DETACH_TOOL, START_MODES, START_TOOL, childSettings, imagesMayRide, launchOutcome, phoneLaunch, sameModel, startInput } from './desktop-create'
import { ActivityRecorder, observed, producerId } from './desktop-activity'
import { boundaryCount } from './compact-history'
import { AgyQueue } from './agy-queue'
import { AppStateReporter } from './desktop-state'
import type { LaunchDecline, LaunchResult, PhoneLaunch } from './desktop-create'
import { addTask, agentsAfterNotice, agentsAfterStop, endTasks, endWaiting, endWithAgent, finishedByNotice, ownRunning, settleTasks, settleWithAgent, stillRunning, stopTask, taskEnds, taskStarted, waitOnOwn, type TaskEnd } from './tasks'
import { addAgentStep, addJudge, addPrompt, addRequest, addWarm, addWorker, emptyStats, formatStats, sentEffort } from './stats'
import { agentLiveOf, foldAgentLive, liveOverlays, withAgentLive } from './agent-live'
import { besideBand, renderBand, renderFooter } from './ui/band'
import { renderAlert } from './ui/alerts'
import { PHONE_QUEUE_ROWS, renderPhoneQueue } from './ui/queue'
import { renderSettings } from './ui/settings'
import { renderSetup } from './ui/setup'
import { renderAgents, renderAgentsFallback, talkOf } from './ui/agents'
import { renderContext, renderContextFallback } from './ui/context'
import type { ContextActions } from './ui/context'
import { renderLimits, renderLimitsFallback } from './ui/limits'
import { toolDetail } from './ui/tools'
import { renderLog } from './ui/log'
import { displayText } from './ui/display'
import { EFFORTS, isRich, liveStep, modelName, nextMinuteChange, routeOf, targetLabel } from './ui/view'
import type { AgentTalk, AgentsActions, AlertActions, AlertView, BandActions, DashboardView, Frame, LimitsActions, SettingsActions, SettingsView, SetupActions } from './ui/view'

const line = atom({ plugin: 'ripple', key: 'line' } as const, null)
/** Which state the band's notice (`line`) is, so the glyph reads the state and not the notice's words: the router not answering, or restarted. */
const lineKind = atom({ plugin: 'ripple', key: 'lineKind' } as const, null)
/** Writes the router notice and its kind together; null for both clears it. */
async function setNotice($: EngineInterface, kind: 'down' | 'restart' | null): Promise<void> {
  const text = kind === 'down' ? t(await read($, lang), 'band.routerDown') : kind === 'restart' ? t(await read($, lang), 'band.routerRestart') : null
  if (text !== await read($, line)) await update($, line, () => text)
  if (kind !== await read($, lineKind)) await update($, lineKind, () => kind)
}
const phoneQueue = atom({ plugin: 'ripple', key: 'phoneQueue' } as const, null)
const last = atom({ plugin: 'ripple', key: 'last' } as const, null)
/** What this chat's running Antigravity agent turn is doing now, one line from the router's request poll; null when nothing. */
const progress = atom({ plugin: 'ripple', key: 'progress' } as const, null)
const requests = atom({ plugin: 'ripple', key: 'requests' } as const, [])
const logOpen = atom({ plugin: 'ripple', key: 'logOpen' } as const, false)
const onlySession = atom({ plugin: 'ripple', key: 'onlySession' } as const, false)
const bandHidden = atom({ plugin: 'ripple', key: 'bandHidden' } as const, false)
const settings = atom({ plugin: 'ripple', key: 'settings' } as const, null)
const settingsSync = atom({ plugin: 'ripple', key: 'settingsSync' } as const, { schemaVersion: MOD_SETTINGS_SCHEMA_VERSION, revision: null, pending: [], migrationChecked: false, migration: null })
const settingsBase = atom({ plugin: 'ripple', key: 'settingsBase' } as const, null)
const lang = atom({ plugin: 'ripple', key: 'lang' } as const, 'en')
const pick = atom({ plugin: 'ripple', key: 'pick' } as const, null)
const deciding = atom({ plugin: 'ripple', key: 'deciding' } as const, false)
const decidingSince = atom({ plugin: 'ripple', key: 'decidingSince' } as const, null)
const paused = atom({ plugin: 'ripple', key: 'paused' } as const, false)
const heldPick = atom({ plugin: 'ripple', key: 'heldPick' } as const, null)
const turnEffort = atom({ plugin: 'ripple', key: 'turnEffort' } as const, null)
const appEffort = atom({ plugin: 'ripple', key: 'appEffort' } as const, null)
const modelIs = atom({ plugin: 'ripple', key: 'modelIs' } as const, null)
const lastRequest = atom({ plugin: 'ripple', key: 'lastRequest' } as const, null)
const lastSpawn = atom({ plugin: 'ripple', key: 'lastSpawn' } as const, null)
const agents = atom({ plugin: 'ripple', key: 'agents' } as const, [])
/** Running Antigravity worker turns drawn over their cards (agent-live.ts), from the band's request poll. */
const agentLive = atom({ plugin: 'ripple', key: 'agentLive' } as const, {})
/** Commands and watches left running in the background, listed in the Agents pane (tasks.ts). */
const bgTasks = atom({ plugin: 'ripple', key: 'bgTasks' } as const, [])
/** What the band shows of the agents (countAgents): it reads this, never the list above. */
const agentCounts = atom({ plugin: 'ripple', key: 'agentCounts' } as const, { live: 0, total: 0 })
const cache = atom({ plugin: 'ripple', key: 'cache' } as const, null)
const warm = atom({ plugin: 'ripple', key: 'warm' } as const, { pings: 0, cost: 0 })
const warmHere = atom({ plugin: 'ripple', key: 'warmHere' } as const, null)
const lastRealReplyAt = atom({ plugin: 'ripple', key: 'lastRealReplyAt' } as const, null)
const context = atom({ plugin: 'ripple', key: 'context' } as const, null)
/** Claude Code's own compaction point (settings.json `autoCompactWindow`), tokens or null. */
const compactAt = atom({ plugin: 'ripple', key: 'compactAt' } as const, null as number | null)
const hot = atom({ plugin: 'ripple', key: 'hot' } as const, null)
const limit = atom({ plugin: 'ripple', key: 'limit' } as const, null)
const limits = atom({ plugin: 'ripple', key: 'limits' } as const, null)
/** The router's Claude providers by config name, every one its answers have listed (noteClaudeProviders). */
const limitsClaude = atom({ plugin: 'ripple', key: 'limitsClaude' } as const, [] as string[])
/** What requests cost at API prices, today and over the last seven days, as the router last answered (refreshCost). */
const cost = atom({ plugin: 'ripple', key: 'cost' } as const, null as { today: CostSummary | null; week: CostSummary | null } | null)
const hotHidden = atom({ plugin: 'ripple', key: 'hotHidden' } as const, null)
const hotHiddenFor = atom({ plugin: 'ripple', key: 'hotHiddenFor' } as const, null)
const saveUntil = atom({ plugin: 'ripple', key: 'saveUntil' } as const, null)
const swampHidden = atom({ plugin: 'ripple', key: 'swampHidden' } as const, null)
const coldHidden = atom({ plugin: 'ripple', key: 'coldHidden' } as const, false)
const kept = atom({ plugin: 'ripple', key: 'kept' } as const, null)
const judgeDown = atom({ plugin: 'ripple', key: 'judgeDown' } as const, null)
const judgeDownHidden = atom({ plugin: 'ripple', key: 'judgeDownHidden' } as const, null)
const judgeSeen = atom({ plugin: 'ripple', key: 'judgeSeen' } as const, [])
const judgeRuns = atom({ plugin: 'ripple', key: 'judgeRuns' } as const, [])
// The standing judge failure was a dropped connection or a timeout: the card blames the network, not the judge.
const judgeDownNetwork = atom({ plugin: 'ripple', key: 'judgeDownNetwork' } as const, false)
const handoff = atom({ plugin: 'ripple', key: 'handoff' } as const, null)
const handoffQueued = atom({ plugin: 'ripple', key: 'handoffQueued' } as const, false)
const resultCard = atom({ plugin: 'ripple', key: 'result' } as const, null)
const panel = atom({ plugin: 'ripple', key: 'panel' } as const, null)
const busy = atom({ plugin: 'ripple', key: 'busy' } as const, false)
const stats = atom({ plugin: 'ripple', key: 'stats' } as const, emptyStats())
const settingsDraft = atom({ plugin: 'ripple', key: 'settingsDraft' } as const, null)
const setupStep = atom({ plugin: 'ripple', key: 'setupStep' } as const, 1)
const compactNote = atom({ plugin: 'ripple', key: 'compactNote' } as const, '')
const compactPick = atom({ plugin: 'ripple', key: 'compactPick' } as const, '')
/** The compact card's tidy-up switch: on unless the person turned it off, and their last choice is kept. */
const compactTidy = atom({ plugin: 'ripple', key: 'compactTidy' } as const, true)
const effortMenuOpen = atom({ plugin: 'ripple', key: 'effortMenuOpen' } as const, false)
const agentsOpen = atom({ plugin: 'ripple', key: 'agentsOpen' } as const, false)
/** Compactions of the main conversation that finished, for the Compact icon's count; /clear zeroes it. */
const compactions = atom({ plugin: 'ripple', key: 'compactions' } as const, 0)
const agentsShowDone = atom({ plugin: 'ripple', key: 'agentsShowDone' } as const, false)
const agentOpen = atom({ plugin: 'ripple', key: 'agentOpen' } as const, null)
const agentRunsOpen = atom({ plugin: 'ripple', key: 'agentRunsOpen' } as const, [])
const agentsTick = atom({ plugin: 'ripple', key: 'agentsTick' } as const, 0)
const contextFull = atom({ plugin: 'ripple', key: 'contextFull' } as const, null)
const contextShowAll = atom({ plugin: 'ripple', key: 'contextShowAll' } as const, [])
/**
 * The person's last few prompts as submitted. One typed while a turn runs is absorbed into that turn
 * and never becomes a user message in `$.session.messages()`, so "솔한테 돌려" said mid-turn was not
 * heard and the worker went by tier (2026-10-23). A model reason's quote is looked for in these too.
 */
const heardPrompts = atom({ plugin: 'ripple', key: 'heardPrompts' } as const, [] as string[])
// A quoted worker reason still has the same ten-message window after compaction. Only the
// removed prefix is missing from session.messages(); never take new evidence from a summary.
const compactedWords = atom({ plugin: 'ripple', key: 'compactedWords' } as const, [] as string[])
const REASON_WINDOW = 10
function recentWords(messages: readonly SessionMessage[]): string[] {
  const words: string[] = []
  for (let i = messages.length - 1; i >= 0 && words.length < REASON_WINDOW; i--) {
    const text = humanText(messages[i]!)
    if (text) words.unshift(text)
  }
  return words
}
function removedWords(prefix: string[], before: readonly SessionMessage[], after: readonly SessionMessage[]): string[] {
  const original = recentWords(before)
  const kept = recentWords(after)
  // Core keeps a suffix verbatim. Count repeated identical prompts by position, not as a set.
  let overlap = 0
  while (overlap < kept.length && overlap < original.length && kept.at(-1 - overlap) === original.at(-1 - overlap)) overlap++
  const window = [...prefix, ...original].slice(-REASON_WINDOW)
  return window.slice(0, window.length - overlap)
}
const delegationPin = atom({ plugin: 'ripple', key: 'delegationPin' } as const, null)
const jev = atom({ plugin: 'ripple', key: 'jev' } as const, { source: null, test: { state: 'idle' } })
const routerModels = atom({ plugin: 'ripple', key: 'routerModels' } as const, [])
const ladderOptions = atom({ plugin: 'ripple', key: 'ladderOptions' } as const, null)
const modeNoted = atom({ plugin: 'ripple', key: 'modeNoted' } as const, null)
const demo = atom({ plugin: 'ripple', key: 'demo' } as const, null)

/**
 * Whether a state write would change anything. A write redraws each reader, and a redraw that
 * hands the host new pictures reads as a blink (2026-10-10: the band flashed on polls and steps),
 * so the writes on every step and poll are skipped when they would store what is there. The
 * engine's scan wants each atom named at its read and update, hence a test rather than a wrapper.
 */
function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

const LOG_PANE = 'ripple-log'
const AGENTS_PANE = 'ripple-agents'
const CONTEXT_PANE = 'ripple-context'
const LIMITS_PANE = 'ripple-limits'
const HAIKU = 'claude-haiku-5-5'
const EXECUTOR = 'Do the assigned task yourself. Inspect the relevant files, implement what was asked, and verify the result. Report the outcome concisely, citing evidence and marking uncertainty. Never delegate to another agent. Do not create unrequested files or commit unless explicitly asked.'
let timersStarted = false
let polling = false
let ticking = false
let forking = false
let forkUsage: TurnUsage | null = null
let countdownTimer: { at: number; cancel: () => void } | null = null
/** The limits pane's next redraw, while it is open (scheduleLimitsRedraw). */
let limitsTimer: { at: number; cancel: () => void } | null = null
let judgeSequence = 0
/** Jev's network blips and timeouts in a row. */
let jevBlips = 0
let generation = 0
// The atom belongs to the running engine. A resume can bind that engine to a different chat.
// Keep only a scalar in the shared store, never transcript rows or paths.
type CompactChat = { id: string; base: number; added: number; saving: Promise<void> }
let compactChat: CompactChat | null = null
const countKey = (id: string) => 'compactions:' + id
async function showCount($: EngineInterface, chat: CompactChat, save: boolean) {
  // An increment racing the initial read must be applied once, whichever state write wins.
  await update($, compactions, n => compactChat === chat ? chat.base + chat.added : n)
  if (!save || !chat.id || compactChat !== chat) return
  chat.saving = chat.saving.then(async () => {
    if (compactChat === chat) await $.store.set(countKey(chat.id), chat.base + chat.added)
  }).catch(() => undefined)
  await chat.saving
}
async function bindCount($: EngineInterface, id?: string, clear = false) {
  const previous = compactChat
  const chat: CompactChat = { id: id ?? '', base: 0, added: 0, saving: Promise.resolve() }
  compactChat = chat
  const current = () => compactChat === chat
  try {
    if (!previous && !clear) chat.base = await read($, compactions) // hot reload, even without a file
    if (!chat.id) chat.id = await $.session.id()
    if (!current()) return
    const initial = clear ? 0 : await $.store.get(countKey(chat.id)).catch(() => undefined)
    const known = typeof initial === 'number' && Number.isSafeInteger(initial) && initial >= 0
    if (known) chat.base = initial
    if (!current()) return
    await showCount($, chat, clear)
    if (!current() || known) return
    // Snapshot before returning to core. A later compaction isn't in the snapshot; the hook
    // adds it independently. A timer keeps the scan off the startup and band render paths.
    const path = (await $.session.info()).transcriptPath
    if (!current() || !path || path.split(/[\\/]/).pop() !== chat.id + '.jsonl') return
    const { size } = await $.fs.stat(path)
    if (!size || !current()) return
    $.clock.after(1, async () => {
      try {
        const count = await boundaryCount(size, (offset, length) => $.fs.read(path, { offset, length }), current)
        if (count === null || !current()) return
        chat.base = count
        await showCount($, chat, count + chat.added > 0)
      } catch { /* history is optional */ }
    })
  } catch { /* no local transcript, e.g. a remote workspace */ }
}
/** The press whose handoff fork is running: a result carries it so a /clear cannot be handed another chat's note. */
let handoffRun = 0
/**
 * A finished agent's conversation, read once. The Agents pane is redrawn every second while any
 * agent or task runs, and re-reading a conversation that cannot grow was a full transcript read
 * per tick per open pane (B19). A resumed agent runs again first, which changes the key.
 */
let agentTalkCache: { id: string; key: string; talk: AgentTalk } | null = null
/** Preserve delivery order when transcript reads overlap; reset guards below reject stale work. */
let receiveWork: Promise<void> = Promise.resolve()
let carriedPick = false
/**
 * An agent's end that came before its spawn was recorded, kept until the record lands. A worker
 * whose first request fails ends in milliseconds, while the spawn hook still reads its files; a
 * workflow's 29 such agents stayed "running" in the pane for good (2026-10-24).
 */
const endedEarly = new Map<string, { state: 'done' | 'failed'; endedAt: number; outcome: Record<string, unknown> }>()
/**
 * The effort a Claude worker was picked at, held from just before its spawn's next() until the spawn
 * hook has stored its record (#140). The engine sends a rewritten effort only on a step whose new input
 * is the person's or the prompt, so a worker's FIRST step is the only one that can carry it, and that
 * step runs as soon as next() answers, before the AgentRec exists. One entry per spawn: `agentId` joins
 * it to its worker once next() names the worker, so concurrent spawns never share an entry.
 */
type PendingEffort = { description: string; type: string; effort: Effort; agentId?: string }
const pendingEfforts: PendingEffort[] = []
/** The effort a worker's first step carries while its record is unwritten, from the spawn it belongs to. */
async function heldEffort($: EngineInterface, agentId: string): Promise<Effort | undefined> {
  if (!pendingEfforts.length) return undefined
  const bound = pendingEfforts.find(p => p.agentId === agentId)
  if (bound) return bound.effort
  // A step can run before the spawn hook has bound the worker: only its title and type link it to a
  // spawn then. When two waiting spawns match, neither is chosen, so no effort is guessed.
  let info: { description: string; type: string } | undefined
  try { info = (await $.agent.list()).find(x => x.id === agentId) } catch { return undefined }
  if (!info) return undefined
  const titled = pendingEfforts.filter(p => p.agentId === undefined && p.description === info.description && p.type === info.type)
  if (titled.length !== 1) return undefined
  titled[0]!.agentId = agentId
  return titled[0]!.effort
}
// Serialize settings reads and writes so a slow poll cannot overwrite a queued edit.
let settingsWork: Promise<void> = Promise.resolve()
function settingsTask<T>(work: () => Promise<T>): Promise<T> {
  const result = settingsWork.then(work)
  settingsWork = result.then(() => undefined, () => undefined)
  return result
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}
function effortOf(value: unknown): Effort | undefined {
  return typeof value === 'string' && EFFORTS.includes(value as Effort) ? value as Effort : undefined
}
function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
async function report($: EngineInterface, where: string, error: unknown, language: Lang = 'en'): Promise<void> {
  // Diagnostics cannot depend on the state read that may have just failed.
  await $.ui.log(displayText(t(language, 'commands.debugLog', { where, reason: reason(error) }), 1800), { to: 'debug' })
}
async function userHome($: EngineInterface): Promise<string> {
  return (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE')) ?? '~'
}
async function rippleHome($: EngineInterface): Promise<string> {
  return (await $.env.get('CLAUDERIPPLE_HOME')) ?? `${await userHome($)}/.clauderipple`
}
// The fs API has no append: serialize read/write pairs so concurrent picks in this mod survive.
let workerLogWork: Promise<void> = Promise.resolve()
/**
 * Lines the pick log keeps. Each delegation writes a pick and an outcome, so 300 lines held only a
 * few days; weighing whether a tier was enough needs weeks (2026-10-15).
 */
const PICK_LOG_LINES = 3000
async function persistWorkerPick($: EngineInterface, entry: Record<string, unknown>): Promise<void> {
  const work = workerLogWork.then(async () => {
    try {
      const path = `${await rippleHome($)}/logs/worker-picks.jsonl`
      const old = await $.fs.exists(path) ? await $.fs.read(path) : ''
      const lines = old.split('\n').filter(line => line.trim()).slice(-(PICK_LOG_LINES - 1))
      await $.fs.write(path, [...lines, JSON.stringify(entry)].join('\n') + '\n')
    } catch (error) { await report($, 'worker pick log', error) }
  })
  // A reporting failure must not poison the queue or undo the selected spawn either.
  workerLogWork = work.catch(() => undefined)
  await workerLogWork
}
/**
 * What the phone queued for this chat. The host keeps the queue (packages/remote/src/queue.ts) and
 * sends it when the turn ends; the Claude app never sees it, so the band says it is there. Keyed by
 * the phone's session id, which for a Claude app session is this one, or by `desktopId`.
 */
export function phoneQueueOf(text: string | undefined, session: string): { count: number; first: string } | null {
  if (!text) return null
  for (const [key, value] of Object.entries(object(JSON.parse(text)))) {
    const entry = object(value)
    if (key !== session && entry.desktopId !== session) continue
    const items = Array.isArray(entry.items) ? entry.items.map(object) : []
    return items.length ? { count: items.length, first: typeof items[0]!.text === 'string' ? items[0]!.text : '' } : null
  }
  return null
}
async function refreshPhoneQueue($: EngineInterface, session: string): Promise<void> {
  const path = `${await rippleHome($)}/remote/queue.json`
  const next = await $.fs.exists(path) ? phoneQueueOf(await optionalFile($, path), session) : null
  if (JSON.stringify(next) !== JSON.stringify(await read($, phoneQueue))) await update($, phoneQueue, () => next)
}
async function claudeHome($: EngineInterface): Promise<string> {
  return (await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${await userHome($)}/.claude`
}
async function optionalFile($: EngineInterface, path: string): Promise<string | undefined> {
  try { return await $.fs.read(path) }
  catch (error) { await report($, 'optional file', error); return undefined }
}
async function adminUrl($: EngineInterface): Promise<string> {
  const text = await optionalFile($, `${await rippleHome($)}/config.json`)
  if (!text) return 'http://127.0.0.1:8792'
  const config = object(JSON.parse(text))
  const admin = object(config.admin).port
  const listen = object(config.listen).port
  const port = typeof admin === 'number' ? admin : (typeof listen === 'number' ? listen : 8791) + 1
  return `http://127.0.0.1:${port}`
}
/** Opens a URL with the system's opener (a browser page, or a claude:// link the desktop app takes); throws when it cannot. */
async function openUrl($: EngineInterface, url: string): Promise<void> {
  let argv: string[]
  // cmd reads & as a command separator: escaped, a link's query reaches start whole.
  if (await $.env.get('OS') === 'Windows_NT') argv = ['cmd', '/c', 'start', '', url.replace(/&/g, '^&')]
  else {
    const platform = await $.process.run(['uname', '-s'], { timeoutMs: 2000 })
    if (platform.exitCode !== 0) throw new Error(platform.stderr || 'uname failed')
    argv = [platform.stdout.trim() === 'Darwin' ? 'open' : 'xdg-open', url]
  }
  const result = await $.process.run(argv, { timeoutMs: 2000 })
  if (result.exitCode !== 0) throw new Error(result.stderr || `opener exited ${result.exitCode}`)
}
async function openAllSettings($: EngineInterface): Promise<void> {
  const url = `${await adminUrl($)}/#mod`
  try {
    await openUrl($, url)
  } catch (error) {
    await report($, 'open mod settings', error)
    await $.ui.toast(url)
  }
}
async function currentSettings($: EngineInterface): Promise<Settings> {
  return normalizeSettings(await read($, settings))
}
async function resolveLanguage($: EngineInterface, s: Settings): Promise<Lang> {
  if (s.language !== 'auto') return s.language
  try {
    const value = (await $.settings.read()).language
    const host = langFrom(typeof value === 'string' ? value : undefined)
    if (host) return host
  } catch (error) { await report($, 'language settings', error) }
  // On a Mac the system language comes before LANG: a session the desktop app starts can carry
  // LANG=en_US on a Korean Mac (seen 2026-10-10: Korean headless, English in the Code tab).
  // The engine exposes no platform noun. Avoid running macOS defaults elsewhere.
  if (await $.env.get('OS') !== 'Windows_NT') {
    try {
      const platform = await $.process.run(['uname', '-s'], { timeoutMs: 2000 })
      if (platform.exitCode === 0 && platform.stdout.trim() === 'Darwin') {
        const apple = await $.process.run(['defaults', 'read', '-g', 'AppleLocale'], { timeoutMs: 2000 })
        const mac = apple.exitCode === 0 ? langFrom(apple.stdout) : undefined
        if (mac) return mac
        if (apple.exitCode !== 0) await report($, 'language locale', apple.stderr)
      }
    } catch (error) { await report($, 'language locale', error) }
  }
  // Each name is read by its literal: Claude Code 2.1.345 refuses to load a hooks module whose
  // `$.env.get` takes a variable, so the variables a module reads can be listed.
  const locale: Record<string, () => Promise<string | undefined>> = {
    LC_ALL: () => $.env.get('LC_ALL'),
    LC_MESSAGES: () => $.env.get('LC_MESSAGES'),
    LANG: () => $.env.get('LANG'),
  }
  return langFromEnv(name => locale[name]?.() ?? Promise.resolve(undefined))
}
async function registerAuto($: EngineInterface, s: Settings): Promise<void> {
  if (s.agentAuto === 'off') return
  await $.agent.register({ name: 'auto', description: AUTO_DESCRIPTION, prompt: EXECUTOR, disallowedTools: ['Agent'] })
}
async function installSettings($: EngineInterface, s: Settings): Promise<void> {
  const previous = await currentSettings($)
  await update($, settings, () => s)
  const resolved = await resolveLanguage($, s)
  await update($, lang, () => resolved)
  // A router poll can land before the session binds, when register rejects; session.start
  // registers again, so a rejection here must not cut the rest of the install short.
  try { await registerAuto($, s) } catch (error) { await report($, 'agent register', error) }
  if (!s.effortAuto) await update($, heldPick, () => null)
  if (s.keepWarm && !previous.keepWarm) await update($, warm, value => ({ ...value, stopped: undefined }))
  // Settings caught up with this chat's own choice: it follows Settings again.
  if (await read($, warmHere) === s.keepWarm) await update($, warmHere, () => null)
  // Setup was finished (here, in another chat, or the settings came back from the router): a setup
  // card still open is stale, and the judge's key is looked up for the source now chosen. Both
  // survive a reload, so after a router outage they asked for setup and a Jev key again although
  // the router held both (2026-10-20).
  if (s.setupDone && await read($, panel) === 'setup') {
    await update($, panel, () => null)
    await update($, settingsDraft, () => null)
    await update($, settingsBase, () => null)
  }
  if (s.judge !== previous.judge || s.jevSource !== previous.jevSource || (s.judge === 'jev' && (await read($, jev)).source === null)) await jevKey($)
}
function settingsSnapshot(text: string): ModSettingsSnapshot {
  const value = object(JSON.parse(text))
  if (!Number.isSafeInteger(value.revision) || Number(value.revision) < 0 || typeof value.stored !== 'boolean' || !value.settings || typeof value.settings !== 'object' || Array.isArray(value.settings)) throw new Error('invalid router settings snapshot')
  const at = value.compactAt
  return { settings: normalizeSettings(value.settings), revision: Number(value.revision), stored: value.stored, compactAt: typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : null }
}
async function routerSettingsDown($: EngineInterface, error: unknown): Promise<void> {
  await setNotice($, 'down')
  await report($, 'router settings', error)
}
async function acceptSettings($: EngineInterface, snapshot: ModSettingsSnapshot, sent = 0): Promise<void> {
  const sync = await update($, settingsSync, value => ({ ...value, revision: snapshot.revision, pending: value.pending.slice(sent), migration: snapshot.stored ? null : value.migration }))
  const base = snapshot.stored ? snapshot.settings : sync.migration ?? snapshot.settings
  await installSettings($, applySettingsChanges(base, sync.pending))
  await rebaseDraft($)
}
async function putSettings($: EngineInterface, admin: string, base: Settings): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const sync = await read($, settingsSync)
    // A migration that lost a CAS race is not a user edit: never retry it as a full save.
    if (!sync.pending.length && !sync.migration) return
    const count = sync.pending.length
    const next = applySettingsChanges(base, sync.pending)
    const resetLanguage = next.language === 'auto' && sync.pending.some(change => change.path.length === 1 && change.path[0] === 'language')
    const response = await $.http.fetch(`${admin}/api/mod-settings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ schemaVersion: MOD_SETTINGS_SCHEMA_VERSION, settings: next, revision: sync.revision, ...(resetLanguage ? { resetLanguage } : {}) }) })
    if (!response.ok && response.status !== 409) throw new Error(t(await read($, lang), 'commands.routerHttp', { status: response.status }))
    const snapshot = settingsSnapshot(response.text)
    await acceptSettings($, snapshot, response.ok ? count : 0)
    if (response.ok) return
    base = snapshot.settings
    if (attempt === 1) throw new Error(t(await read($, lang), 'commands.routerHttp', { status: 409 }))
  }
}
let compactWindows: unknown = null
async function currentCompactAt($: EngineInterface): Promise<number | null> {
  return modelCompactWindow(compactWindows, await $.session.model()) ?? await read($, compactAt)
}
async function syncSettings($: EngineInterface, admin: string): Promise<void> {
  const windows = await $.http.fetch(`${admin}/api/context-windows`)
  if (windows.ok) compactWindows = JSON.parse(windows.text)
  else if (windows.status !== 404) await report($, 'context windows', `HTTP ${windows.status}`)
  const response = await $.http.fetch(`${admin}/api/mod-settings`)
  if (!response.ok) throw new Error(t(await read($, lang), 'commands.routerHttp', { status: response.status }))
  const snapshot = settingsSnapshot(response.text)
  // Claude Code writes `/autocompact` to settings.json itself, so this can change without a
  // settings revision: the band reads it on every poll.
  const at = snapshot.compactAt ?? null
  if (at !== await read($, compactAt)) {
    await update($, compactAt, () => at)
    // The share is counted against this window: a count of the old one is another context's.
    contextRun += 1
    fullMark = null
    await update($, contextFull, () => null)
  }
  let sync = await read($, settingsSync)
  // Session atoms survive reloads. Old pending paths/drafts cannot prove user intent
  // under this format; discard them rather than granting an old overwrite a new version.
  if (sync.schemaVersion !== MOD_SETTINGS_SCHEMA_VERSION) {
    sync = await update($, settingsSync, () => ({ schemaVersion: MOD_SETTINGS_SCHEMA_VERSION, revision: null, pending: [], migrationChecked: false, migration: null }))
    await update($, settingsBase, () => null)
  }
  if (snapshot.stored && sync.migration) sync = await update($, settingsSync, value => ({ ...value, migration: null }))
  // A router with no settings stored (a fresh or emptied home, or a stray test router that took the
  // live one's launchd label, 2026-10-20) is not a reset: settings this chat holds from a finished
  // setup are kept and written back, instead of taking defaults and asking for setup again.
  if (!snapshot.stored && !sync.migration) {
    const held = await read($, settings)
    if (held !== null && normalizeSettings(held).setupDone) sync = await update($, settingsSync, value => ({ ...value, migrationChecked: true, migration: normalizeSettings(held) }))
  }
  if (!sync.migrationChecked) {
    let migration: Settings | null = null
    if (!snapshot.stored) {
      const legacy = await $.store.get('settings')
      const setupDone = await $.store.get('setupDone')
      if (legacy !== undefined && legacy !== null || setupDone === true) {
        migration = normalizeSettings(legacy)
        if (setupDone === true) migration.setupDone = true
      }
    }
    sync = await update($, settingsSync, value => ({ ...value, migrationChecked: true, migration }))
  }
  if (sync.revision !== snapshot.revision || await read($, settings) === null) await acceptSettings($, snapshot)
  sync = await read($, settingsSync)
  if (sync.pending.length || sync.migration) await putSettings($, admin, snapshot.stored ? snapshot.settings : sync.migration ?? snapshot.settings)
}
async function loadSettings($: EngineInterface, sessionId?: string): Promise<void> {
  try { await settingsTask(async () => { await syncSettings($, await adminUrl($)) }) }
  catch (error) { await installSettings($, await currentSettings($)); await routerSettingsDown($, error) }
  const hidden = (await $.store.get('bandHidden')) === true
  await update($, bandHidden, () => hidden)
  if (!(await read($, pick))) {
    const carried = object(await $.store.get('pick'))
    const level = effortOf(carried.effort)
    if (level && ['haiku', 'jev', 'model', 'manual', 'followup'].includes(String(carried.by))) {
      carriedPick = true
      await update($, pick, () => ({ effort: level, why: typeof carried.why === 'string' ? carried.why : '', by: carried.by as Pick['by'], at: typeof carried.at === 'number' ? carried.at : 0 }))
    }
    // This chat's own requested level survives a restart; the shared pick above never carries it to another chat.
    try {
      const asked = effortOf(object(await $.store.get(ASKED_PREFIX + (sessionId ?? await $.session.id()))).level)
      if (asked) await update($, pick, p => ({ why: '', by: 'jev' as const, at: 0, ...p, effort: asked, asked }))
    } catch (error) { await report($, 'asked effort restore', error) }
  }
}
async function saveSettings($: EngineInterface, s: Settings, baseline?: Settings): Promise<boolean> {
  // Both sides use the same format: normalization alone is never an edit.
  const changes = settingsChanges(normalizeSettings(baseline ?? await currentSettings($)), normalizeSettings(s))
  try {
    await settingsTask(async () => {
      await update($, settingsSync, value => ({ ...value, pending: [...value.pending, ...changes] }))
      await installSettings($, applySettingsChanges(await currentSettings($), changes))
      const admin = await adminUrl($)
      // Always rebase on the router, never PUT the normalized local atom wholesale.
      await syncSettings($, admin)
    })
    return true
  } catch (error) { await routerSettingsDown($, error); return false }
}
/** The turn whose message asked for a level is over: a turn that no message of the person's starts (a background task's notice) does not take it. */
let askedSpent = false
async function installPick($: EngineInterface, value: Pick): Promise<void> {
  askedSpent = false
  carriedPick = false
  await update($, pick, () => value)
  // The shared store carries the last pick into a brand-new chat as a starting effort; a level the
  // user asked for belongs to this chat only, so it is kept under this chat's own key (askedKey).
  // Its effort may lie outside floor and ceiling, so the shared record takes the bounded level a new chat may start at.
  const { asked, askedRead: _read, ...shared } = value
  if (asked && asked !== 'auto') {
    const s = await currentSettings($)
    shared.effort = bounded(shared.effort, s.floor, s.ceiling)
  }
  await $.store.set('pick', shared)
  await rememberAsked($, asked)
}
const ASKED_PREFIX = 'askedEffort:'
/** The level the user asked for in this chat, read back after a reload mid-turn; any other pick (the next prompt's) clears it. */
async function rememberAsked($: EngineInterface, level: Pick['asked']): Promise<void> {
  try {
    const key = ASKED_PREFIX + await $.session.id()
    if (level && level !== 'auto') await $.store.set(key, { level })
    else await $.store.delete(key)
  } catch (error) { await report($, 'asked effort store', error) }
}

/** The panes whose side-panel seat was told this session (reset at session.start). */
const seatTold = new Set<string>()
/**
 * In the Claude desktop app a pane opened beside a file tab is seated behind it as a tab in the
 * panel's list, and the app refuses `focus` (owner, 2026-12-11). Said once per pane per session,
 * and only where the desktop app draws: a terminal has no side panel tabs.
 */
async function tellSeat($: EngineInterface, pane: string, title: string, language: Lang): Promise<void> {
  if (seatTold.has(pane)) return
  try {
    if (!(await $.session.surfaces()).includes('desktop')) return
  } catch { return }
  seatTold.add(pane)
  $.ui.toast(t(language, 'toasts.paneSeat', { panel: title }))
}
// The engine's pane list is authoritative: a reload can close panes without sending ui.close.
async function isLogUp($: EngineInterface): Promise<boolean> {
  return (await $.ui.panes()).some(p => p.id === LOG_PANE)
}
async function syncPanes($: EngineInterface): Promise<void> {
  const panes = await $.ui.panes()
  const log = panes.some(p => p.id === LOG_PANE)
  const agent = panes.some(p => p.id === AGENTS_PANE)
  if (log !== await read($, logOpen)) await update($, logOpen, () => log)
  if (agent !== await read($, agentsOpen)) await update($, agentsOpen, () => agent)
}
async function toggleLog($: EngineInterface): Promise<boolean> {
  const language = await read($, lang)
  const open = await isLogUp($)
  if (open) await $.ui.close({ id: LOG_PANE })
  else {
    // The surface may decline to draw the pane; say why rather than doing nothing on a press.
    const opened = await $.ui.open({ id: LOG_PANE, title: t(language, 'commands.logTitle'), focus: true })
    if (!opened.isPlaced) {
      const why = 'reason' in opened && opened.reason ? String(opened.reason) : 'not placed'
      $.ui.toast(t(language, 'toasts.logNotPlaced', { reason: why }))
      await report($, 'log pane', why)
    } else await tellSeat($, LOG_PANE, t(language, 'band.log'), language) // the band's name ("로그"); the pane's title is the product name
  }
  await syncPanes($)
  if (!open) await refreshRouter($)
  return !open
}
async function toggleAgents($: EngineInterface): Promise<void> {
  const language = await read($, lang)
  const open = (await $.ui.panes()).some(p => p.id === AGENTS_PANE)
  if (open) await $.ui.close({ id: AGENTS_PANE })
  else {
    const title = t(language, 'commands.agentsTitle')
    const opened = await $.ui.open({ id: AGENTS_PANE, title, focus: true })
    if (opened.isPlaced) await tellSeat($, AGENTS_PANE, title, language)
  }
  await syncPanes($)
}
/**
 * The Context pane, opened as a dialog: it takes the keyboard, Escape closes it and toasts wait
 * while it shows. It is read and left, as the app's own breakdown was.
 */
async function toggleContext($: EngineInterface): Promise<void> {
  const language = await read($, lang)
  if ((await $.ui.panes()).some(p => p.id === CONTEXT_PANE)) await $.ui.close({ id: CONTEXT_PANE })
  else await $.ui.open({ id: CONTEXT_PANE, title: t(language, 'commands.contextTitle'), focus: true, closeOnEscape: true, holdToasts: true, rows: 30 })
}
/** What the precise count was taken in: the same tokens in another chat, model or window are a different share. */
type FullMark = { basis: number | null; window: number | null; model: string; at: number | null; generation: number; context: number; run: number }
let fullMark: FullMark | null = null
/** Bumped whenever this chat's context is replaced or its model/window changes; a count from before is dropped. */
let contextRun = 0
/** Bumped when this chat's context is replaced by a compaction; clear/resume/fork move `generation`. */
let contextEpoch = 0
function countsHere(mark: FullMark, basis: number | null, model: string, at: number | null): boolean {
  return mark.basis === basis && mark.model === model && mark.at === at && mark.generation === generation && mark.context === contextEpoch && mark.run === contextRun
}
/**
 * The limits pane, opened from the band's limits row: every plan window with the share it has used
 * and when it resets, which the row has no room to say. Opened again it closes, as does the pane's
 * own close. The windows are read afresh on the way in, once a minute at most (refreshLimits).
 */
function limitsActions($: EngineInterface): LimitsActions {
  return { close: () => $.ui.close({ id: LIMITS_PANE }) }
}
/**
 * The limits pane says the time left to each reset to the minute, so it is drawn again when the
 * soonest of those minutes turns over (or a reset passes), while it stays open. Nothing else
 * redraws it on time: the windows themselves are read once a minute and only a change is written.
 */
function scheduleLimitsRedraw($: EngineInterface, items: readonly LimitItem[], now: number): void {
  // The minute a reset is counted in, and the minute a pace forecast is: the sentence under a
  // window ("2시간 10분 뒤") turns over with it, as does the band's tone once the hour is near.
  const turns = items.flatMap(item => [item.resetsAt ? Date.parse(item.resetsAt) : NaN, item.exhaustsAt ?? NaN].map(at => nextMinuteChange(at, now))).filter((at): at is number => at !== null && Number.isFinite(at))
  const at = turns.length ? Math.min(...turns) : null
  if (limitsTimer?.at === at) return
  limitsTimer?.cancel()
  limitsTimer = null
  if (at === null) return
  const timer = $.clock.after(Math.max(1, at - now), () => {
    limitsTimer = null
    void (async () => {
      if ((await $.ui.panes()).some(p => p.id === LIMITS_PANE)) await $.ui.invalidate('ui.render')
    })().catch(error => report($, 'limits redraw', error))
  })
  limitsTimer = { at, cancel: () => timer.cancel() }
}
async function toggleLimits($: EngineInterface): Promise<void> {
  const language = await read($, lang)
  if ((await $.ui.panes()).some(p => p.id === LIMITS_PANE)) await $.ui.close({ id: LIMITS_PANE })
  else {
    await Promise.all([refreshLimits($), refreshCost($, true)])
    // focus asks the app to bring the pane to the front: opened beside a file tab, it was seated behind
    // it (owner, 2026-12-11); a refused focus costs nothing.
    const title = t(language, 'commands.limitsTitle')
    const opened = await $.ui.open({ id: LIMITS_PANE, title, focus: true })
    if (opened.isPlaced) await tellSeat($, LIMITS_PANE, title, language)
  }
}
/**
 * The token-count API's count of the context (`full`, one request per tool and memory file), kept
 * against the last response's tokens when it was asked for: the next step makes it stale, and the
 * pane (and the band, contextShare) shows the local estimate again. Its tokens alone do not say
 * which model, window or conversation counted them (2026-10-25: a model switch left 20% standing
 * where the new window read 4%), so `fullMark` holds that state beside it. A slow answer is
 * published only in the state it was asked for: a clear, compaction or model/window switch while
 * it runs drops it instead of writing over the newer count (2026-10-25).
 */
async function countContext($: EngineInterface): Promise<void> {
  if ((await read($, contextFull))?.busy) return
  const basis = (await read($, context))?.basis ?? null
  const at = await currentCompactAt($)
  const model = await $.session.model()
  const gen = generation
  const epoch = contextEpoch
  const run = ++contextRun
  await update($, contextFull, () => ({ basis, busy: true }))
  try {
    const usage = await $.session.usage({ breakdown: 'full' })
    const breakdown = usage.context.breakdown
    const window = usage.context.window ?? null
    // The answer must still describe this chat, model and request: a clear, a compaction or a
    // switch while it ran makes it another context's count, and it is dropped.
    const now = await $.session.usage().catch(error => { void report($, 'context check', error); return null })
    const nowModel = await $.session.model()
    const nowAt = await currentCompactAt($)
    const nowBasis = (await read($, context))?.basis ?? null
    // Read the scope again after every await: a clear may have moved it while this ran.
    const live = run === contextRun && gen === generation && epoch === contextEpoch && model === nowModel && at === nowAt && basis === nowBasis && now !== null && now.context.window === window
    if (!live) {
      await update($, contextFull, current => run === contextRun && current?.busy ? null : current)
      return
    }
    fullMark = { basis, window, model, at, generation: gen, context: epoch, run }
    const none = t(await read($, lang), 'context.none')
    const result = breakdown ? { basis, breakdown } : { basis, error: none }
    await update($, contextFull, current => run === contextRun && gen === generation && epoch === contextEpoch ? result : current)
  } catch (error) {
    if (run !== contextRun || gen !== generation || epoch !== contextEpoch) {
      await update($, contextFull, current => run === contextRun && current?.busy ? null : current)
      return
    }
    fullMark = { basis, window: null, model, at, generation: gen, context: epoch, run }
    const failure = { basis, error: reason(error) }
    await update($, contextFull, current => run === contextRun && gen === generation && epoch === contextEpoch ? failure : current)
    await report($, 'context count', error)
  }
}
function contextActions($: EngineInterface): ContextActions {
  return {
    refresh: () => countContext($),
    toggle: section => update($, contextShowAll, list => (list.includes(section) ? list.filter(s => s !== section) : [...list, section])),
    close: () => $.ui.close({ id: CONTEXT_PANE }),
  }
}
async function toggleBar($: EngineInterface): Promise<boolean> {
  const hidden = !await read($, bandHidden)
  await $.store.set('bandHidden', hidden)
  await update($, bandHidden, () => hidden)
  return !hidden
}
async function refreshRouter($: EngineInterface): Promise<void> {
  const language = await read($, lang)
  if (polling) return
  polling = true
  try {
    await syncPanes($)
    const admin = await adminUrl($)
    await settingsTask(() => syncSettings($, admin))
    await endModeIfOver($)
    const session = await $.session.id()
    // Read even with the band hidden: the strip shows over whatever is above the prompt.
    await refreshPhoneQueue($, session)
    const open = await isLogUp($)
    // With the band hidden the poll still runs while an agent runs or a worker turn is drawn: the Agents
    // pane's cards read the router's worker turns from it (agent-live.ts).
    const hidden = !open && await read($, bandHidden)
    if (hidden && !(await read($, agents)).some(a => a.state === 'running') && !Object.keys(await read($, agentLive)).length) { await setNotice($, null); return }
    const own = await $.http.fetch(`${admin}/api/requests?kind=messages&n=${hidden ? 1 : open ? 60 : 20}&session=${encodeURIComponent(session)}`)
    if (!own.ok) throw new Error(t(language, 'commands.routerHttp', { status: own.status }))
    const answer: unknown = JSON.parse(own.text)
    await followAgentLive($, answer)
    if (hidden) { await setNotice($, null); return }
    const mine = (object(answer).requests ?? []) as StatusRequest[]
    // The Antigravity agent's current step in this chat's running turn, written only when it changes:
    // each write redraws the band.
    const step = liveStep(answer, language)
    if (step !== await read($, progress)) await update($, progress, () => step)
    const newest = mine[0] ?? null
    const notice = newest && newest.session === undefined ? 'restart' : null
    await setNotice($, notice)
    // Do not show a route belonging to another chat from a router without session support. The
    // route is this chat's own: subagents share its session id, and a route that moved with each
    // worker request redrew the band every poll, starting the glyph's motion over each time.
    const route = notice ? null : mine.find(r => !r.subagent) ?? await read($, last)
    if (JSON.stringify(route) !== JSON.stringify(await read($, last))) await update($, last, () => route)
    if (!open) return
    let shown = mine
    if (!await read($, onlySession)) {
      const all = await $.http.fetch(`${admin}/api/requests?kind=messages&n=60`)
      if (!all.ok) throw new Error(t(language, 'commands.routerHttp', { status: all.status }))
      shown = (object(JSON.parse(all.text)).requests ?? []) as StatusRequest[]
    }
    const rows = shown.map(record => ({ ...record, mine: record.session === session }))
    if (JSON.stringify(rows) !== JSON.stringify(await read($, requests))) await update($, requests, () => rows)
  } catch (error) {
    await setNotice($, 'down')
    await report($, 'router poll', error)
  } finally { polling = false }
}
/**
 * The router's worker turns in the poll's answer (agent-live.ts): a turn that is over keeps agy's tool
 * count on its record, once; the running ones are drawn over their cards. Each written only when it
 * changes (a write redraws the Agents pane).
 */
async function followAgentLive($: EngineInterface, answer: unknown): Promise<void> {
  const fresh = agentLiveOf(answer)
  const shown = await read($, agentLive)
  if (!Object.keys(fresh).length && !Object.keys(shown).length) return
  if (foldAgentLive(await read($, agents), shown, fresh)) await update($, agents, list => foldAgentLive(list, shown, fresh) ?? list)
  const next = liveOverlays(await read($, agents), fresh, shown)
  if (JSON.stringify(next) !== JSON.stringify(shown)) await update($, agentLive, () => next)
}

// Files and availability are sampled at spawn, not cached across quota/account changes.
async function workerFiles($: EngineInterface): Promise<Map<string, string>> {
  const text = await optionalFile($, `${await rippleHome($)}/generated-agents.json`)
  const names = text ? strings(object(JSON.parse(text)).agents) : []
  const files = new Map<string, string>()
  for (const name of names) {
    if (!/^[A-Za-z0-9_.-]+$/.test(name)) continue
    const file = await optionalFile($, `${await claudeHome($)}/agents/${name}.md`)
    if (file && agentModel(file)) files.set(name, file)
  }
  return files
}
/**
 * The model an agent definition the user wrote starts its agent on. generated-agents.json lists
 * only the workers ClaudeRipple writes, so a hand-written worker for a routed model
 * (`model: gpt-6.1-sol@high` in `~/.claude/agents/my-worker.md`) had its task titled with the
 * parent's model while the router sent it to the model in its file (2026-11-10). The first
 * definition that exists decides, as in Claude Code: a project's overrides the user's.
 *
 * The project folders are those of the folder the session started in (`session.root`), where
 * Claude Code read its agents. They were taken from the current folder (`session.cwd`), so a
 * session that had moved into a repository below its project with `cd` found no definition, and
 * `astra-worker` from `~/bridge/.claude/agents`, run on gpt-6-astra, was titled with the parent's
 * Mythos 5.2 (2026-11-14).
 */
async function definitionModel($: EngineInterface, subagentType: string): Promise<string | undefined> {
  const start = await sessionRoot($)
  for (const path of agentFilePaths(subagentType, await claudeHome($), start ? await projectFolders($, start) : [])) {
    if (!await $.fs.exists(path).catch(() => false)) continue
    const file = await optionalFile($, path)
    return file ? definedModel(file) : undefined
  }
  return undefined
}
/** The folder the session started in; an engine without `session.root` answers with the current one. */
async function sessionRoot($: EngineInterface): Promise<string | undefined> {
  try { return await $.session.root() } catch { /* no session.root on this engine */ }
  return await $.session.cwd().catch(() => undefined)
}
/**
 * The folders whose `.claude/agents` Claude Code reads, nearest first: the start folder and those
 * above it below the home folder, up to the repository root the start folder is in.
 */
async function projectFolders($: EngineInterface, start: string): Promise<string[]> {
  const out: string[] = []
  for (const folder of ancestorFolders(start, await userHome($))) {
    out.push(folder)
    if (await $.fs.exists(`${folder.replace(/[\\/]+$/, '')}/.git`).catch(() => false)) break
  }
  return out
}
/**
 * The provider a started agent runs on, for its card's dot: its worker file's (`via <provider>.`),
 * Anthropic for a Claude id, else the router's catalogue entry for the id.
 */
async function spawnProvider($: EngineInterface, subagentType: string, model: string): Promise<string | undefined> {
  const file = (await workerFiles($)).get(subagentType)
  const fromFile = file ? agentProvider(file) : undefined
  if (fromFile) return fromFile
  const id = model.replace(/@[^@]*$/, '')
  if (/^(?:sonnet|opus|haiku|fable|mythos|claude-)/.test(id)) return 'anthropic'
  return (await read($, routerModels)).find(m => m.value === id)?.provider
}
async function releaseDelegationPin($: EngineInterface): Promise<void> {
  if (!await read($, delegationPin)) return
  await update($, delegationPin, () => null)
  await $.ui.toast(t(await read($, lang), 'toasts.delegationUnpinned'))
}
async function hearDelegationPin($: EngineInterface, text: string): Promise<void> {
  const instruction = pinInstruction(text)
  if (!instruction) return
  if (instruction === 'release') { await releaseDelegationPin($); return }
  const files = await workerFiles($)
  // Generated files cover routed workers even before the first catalogue poll.
  const workers = [...files.values()].flatMap(file => {
    const model = agentModel(file), provider = agentProvider(file)
    return model && provider ? [{ model, provider }] : []
  })
  const sources = workers.concat(claudeCandidates((await read($, ladderOptions))?.claude),(await read($, routerModels)).map(m => ({ model: m.value, provider: m.provider })))
  const pin = parseDelegationPin({ role: 'user', text }, sources, workers)
  if (pin === undefined) return
  if (pin === null) { await releaseDelegationPin($); return }
  const current = await read($, delegationPin)
  // The same model said again keeps the sentence that first pinned it.
  if (current && current.model === pin.model && current.provider === pin.provider) return
  const said = pinSaid(text, pin.model)
  await update($, delegationPin, () => ({ ...pin, ...(said ? { said } : {}) }))
  await $.ui.toast(t(await read($, lang), 'toasts.delegationPinned', { name: titleName(pin.model, await read($, routerModels)) }))
}
async function workerFix($: EngineInterface, spawn: Spawn): Promise<WorkerFix | null> {
  const text = await optionalFile($, `${await rippleHome($)}/generated-agents.json`)
  if (!text || !strings(object(JSON.parse(text)).agents).includes(spawn.subagentType)) return null
  if (!/^[A-Za-z0-9_.-]+$/.test(spawn.subagentType)) return null
  const file = await optionalFile($, `${await claudeHome($)}/agents/${spawn.subagentType}.md`)
  const model = file ? agentModel(file) : undefined
  return model ? fixSpawn(spawn, model) : null
}
async function availability($: EngineInterface): Promise<boolean> {
  try {
    const status = await $.http.fetch(`${await adminUrl($)}/api/status`)
    if (!status.ok) return true
    const body: unknown = JSON.parse(status.text)
    await noteClaudeProviders($, body)
    return chatgptUsable(body)
  } catch (error) { await report($, 'availability unknown', error); return true }
}
async function refreshModels($: EngineInterface): Promise<void> {
  const response = await $.http.fetch(`${await adminUrl($)}/api/config`)
  if (!response.ok) throw new Error(t(await read($, lang), 'commands.routerHttp', { status: response.status }))
  await update($, routerModels, () => routerModelOptions(JSON.parse(response.text)))
}
/** How long the rung choices are kept: ten minutes. */
const KEEP_MS = 600000

/**
 * The quick settings' rung choices, read again each time the panel opens: a model ticked on the
 * dashboard shows in every Select without a restart. A failure keeps what was there.
 */
async function refreshLadder($: EngineInterface): Promise<void> {
  try {
    const response = await $.http.fetch(`${await adminUrl($)}/api/mod-options`)
    if (!response.ok) throw new Error(t(await read($, lang), 'commands.routerHttp', { status: response.status }))
    const fresh = ladderOptionsFrom(JSON.parse(response.text), await $.clock.now() + KEEP_MS, (await currentSettings($)).allow, (await currentSettings($)).allowKnown)
    if (!same(await read($, ladderOptions), fresh)) await update($, ladderOptions, () => fresh)
  } catch (error) { await report($, 'ladder options', error) }
}
/** Turns a mode on (stamping when, for a mode that runs until the quota resets), or off with ''. */
async function setMode($: EngineInterface, id: string): Promise<void> {
  const change: Partial<Settings> = id ? { activeMode: id, activeSince: await $.clock.now() } : { activeMode: undefined, activeSince: undefined }
  await settingsActions($).patch(change)
}
/** Keep observed reset deadlines while a mode is on, even if the next snapshot rolls forward. */
let modeQuotaAt = 0
let modeQuotaKey: string | null = null
let modeQuotaWindows: QuotaWindow[] = []
let endingMode = false
/** The chosen provider's windows: Claude uses the band's binding limit; ChatGPT its account quota API. */
async function modeWindows($: EngineInterface, provider: string): Promise<QuotaWindow[]> {
  if (provider === 'anthropic') return claudeWindow(await read($, limit))
  const response = await $.http.fetch(`${await adminUrl($)}/api/chatgpt-accounts?provider=${encodeURIComponent(provider)}`)
  if (!response.ok) return []
  const body: unknown = JSON.parse(response.text)
  // The router answers for its first ChatGPT provider when the name is not one: not this provider.
  return object(body).provider === provider ? quotaWindows(body) : []
}
/** A mode whose time is up turns itself off and says so (on each poll and prompt). */
async function endModeIfOver($: EngineInterface): Promise<void> {
  if (endingMode) return
  endingMode = true
  try {
    const s = await currentSettings($)
    const mode = activeModeOf(s)
    const key = modeKey(s) + JSON.stringify([mode?.rungs, mode?.until])
    if (modeQuotaKey !== key) { modeQuotaKey = key; modeQuotaAt = 0; modeQuotaWindows = [] }
    if (!mode || mode.until === 'none') return
    const now = await $.clock.now()
    let windows = modeQuotaWindows
    const provider = resetProvider(mode)
    if (provider) {
      // Claude's limit arrives with the session; read it on every check, not once a minute.
      if (provider === 'anthropic') windows = [...windows, ...claudeWindow(await read($, limit))]
      if (!modeOver(mode, s.activeSince, now, windows) && now - modeQuotaAt >= 60_000) {
        const fresh = await modeWindows($, provider)
        modeQuotaAt = now
        // Keep only the earliest observed deadline after activation, plus current snapshots.
        const first = [...windows, ...fresh].filter(w => w.at > (s.activeSince ?? now)).sort((a, b) => a.at - b.at)[0]
        modeQuotaWindows = [...(first ? [first] : []), ...fresh]
        windows = modeQuotaWindows
      }
    }
    if (!modeOver(mode, s.activeSince, now, windows)) return
    await saveSettings($, { ...s, activeMode: undefined, activeSince: undefined }, s)
    await $.ui.toast(t(await read($, lang), 'toasts.modeEnded', { name: mode.name }))
  } catch (error) { await report($, 'mode end', error) }
  finally { endingMode = false }
}
const COMMAND_CODE_JEV = '/api/jev/command-code'
async function jevKey($: EngineInterface, jevSource?: Settings['jevSource']): Promise<string | undefined> {
  const selected = jevSource ?? normalizeSettings(await read($, settingsDraft) ?? await read($, settings)).jevSource
  if (selected === 'command-code') {
    const configured = await (async () => {
      const response = await $.http.fetch(`${await adminUrl($)}${COMMAND_CODE_JEV}`)
      return response.ok && object(JSON.parse(response.text)).configured === true
    })().catch(() => false)
    const source = configured ? 'command-code' as const : null
    if ((await read($, jev)).source !== source) await update($, jev, value => ({ ...value, source }))
    return undefined
  }
  if (selected === 'zen') {
    const file = await optionalFile($, `${await rippleHome($)}/config.json`)
    const key = file ? zenJev(JSON.parse(file)).authorization : undefined
    await update($, jev, value => ({ ...value, source: key ? 'zen' as const : null }))
    return key
  }
  const env = (await $.env.get('TYPESAFE_API_KEY'))?.trim()
  if (env) {
    if ((await read($, jev)).source !== 'env') await update($, jev, value => ({ ...value, source: 'env' as const }))
    return env
  }
  const file = await optionalFile($, `${await userHome($)}/.config/jev/.env`)
  const key = file ? parseJevKey(file) : undefined
  const source: 'pasted' | 'file' | null = key ? ((await read($, jev)).source === 'pasted' ? 'pasted' : 'file') : null
  if ((await read($, jev)).source !== source) await update($, jev, value => ({ ...value, source }))
  return key
}
/** OpenCode Zen's key from the router's config, when Zen lists a Jev model there; else none. */
async function zenJevKey($: EngineInterface): Promise<string | undefined> {
  const file = await optionalFile($, `${await rippleHome($)}/config.json`)
  if (!file) return undefined
  const config: unknown = JSON.parse(file)
  const models = object(object(object(config).providers)['opencode-zen']).models
  const listed = Array.isArray(models) && models.some(m => { const id = object(m).id; return typeof id === 'string' && id.toLowerCase().includes('jev') })
  return listed ? zenJev(config).authorization : undefined
}
async function saveJevKey($: EngineInterface, input: string): Promise<void> {
  const language = await read($, lang)
  const key = parseJevKey(input) ?? input.trim()
  if (!key || /[\r\n]/.test(key)) throw new Error(t(language, 'toasts.keySingle'))
  const path = `${await userHome($)}/.config/jev/.env`
  const old = await optionalFile($, path) ?? ''
  const entry = `TYPESAFE_API_KEY=${key}`
  const text = /^[ \t]*TYPESAFE_API_KEY[ \t]*=/m.test(old)
    ? old.replace(/^[ \t]*TYPESAFE_API_KEY[ \t]*=[^\r\n]*/gm, () => entry)
    : old + (old && !old.endsWith('\n') ? '\n' : '') + entry + '\n'
  await $.fs.write(path, text)
  const mode = await $.process.run(['chmod', '600', path])
  if (mode.exitCode !== 0) throw new Error(t(language, 'toasts.keyPrivateFailed'))
  await update($, jev, () => ({ source: 'pasted' as const, test: { state: 'idle' as const } }))
  await update($, judgeDown, () => null)
  await $.ui.toast(t(language, 'toasts.keySaved'))
}
/**
 * A judge failure is said once per reason in a session (a toast and the band); the same reason
 * again stays quiet, so a judge that keeps failing does not speak on every message.
 */
async function down($: EngineInterface, message: string, network = false): Promise<void> {
  if ((await read($, judgeSeen)).includes(message)) return
  await update($, judgeSeen, value => [...value, message].slice(-20))
  await update($, judgeDownNetwork, () => network)
  await update($, judgeDown, () => message)
  await $.ui.toast(t(await read($, lang), 'toasts.judgeDown', { reason: message }))
}

type Judged = { verdict: Verdict | undefined; by: JudgeKind; ms: number; at: number; error?: string }
function judgeFailure(answer: ModelCompleteResult): string | undefined {
  if (answer.isAnswered) return undefined
  return answer.reason === 'api-error' ? `${answer.reason}: ${answer.error} (${answer.status ?? 'no response'})` : answer.reason
}
async function completeJudge($: EngineInterface, model: string, system: string, prompt: string): Promise<ModelCompleteResult> {
  return $.model.complete({ model, system, prompt, maxTokens: 160, timeoutMs: 6000, effort: 'low' })
}
/** The main session's effort. Delegated workers are no longer judged: the session names their tier (2026-10-24). */
async function judge($: EngineInterface, s: Settings, input: JudgeInput, testing = false): Promise<Judged> {
  const language = await read($, lang)
  const started = await $.clock.now()
  const system = EFFORT_JUDGE_SYSTEM
  const prompt = judgeContext(input)
  let failure: string | undefined
  let by: JudgeKind = s.judge
  let verdict: Verdict | undefined
  let blip = false
  if (s.judge === 'jev') {
    try {
      let source = s.jevSource
      const body = jevEffortRequest(input)
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      let model: string = body.model
      let url: string
      if (source === 'command-code') {
        url = `${await adminUrl($)}${COMMAND_CODE_JEV}`
      } else {
        let key = await jevKey($, source)
        // No TypeSafe key, but the router's OpenCode Zen offers Jev: ask Jev there.
        if (!key && source === 'typesafe') {
          key = await zenJevKey($)
          if (key) source = 'zen'
        }
        if (!key) throw new Error(t(language, source === 'zen' ? 'jev.zenMissing' : 'toasts.keyMissing'))
        if (source === 'zen') {
          const file = await optionalFile($, `${await rippleHome($)}/config.json`)
          model = file ? zenJev(JSON.parse(file)).model : model
        }
        headers.authorization = source === 'zen' ? key : `Bearer ${key}`
        url = source === 'zen' ? 'https://opencode.ai/zen/v1/systemone' : 'https://api.typesafe.ai/v1/systemone'
      }
      const response = await Promise.race([
        $.http.fetch(url, { method: 'POST', headers, body: JSON.stringify({ ...body, model }) }).catch(() => 'network' as const),
        // Jev answers in about 2.1–2.4 s even with a full context (measured 2026-10-22), so 3 s timed
        // out whenever OpenCode slowed down — and the Haiku fallback then cost more than waiting.
        $.clock.sleep(5000).then(() => null),
      ])
      // A dropped connection or a slow answer is often one bad moment, not a broken judge.
      if (!response || response === 'network') {
        blip = true
        throw new Error(jevFailure(response ? 'network' : 'timeout', language))
      }
      if (source === 'command-code') {
        if (response.status === 404 || response.status === 409) {
          await update($, jev, value => ({ ...value, source: null }))
          throw new Error(t(language, 'jev.commandCodeMissing'))
        }
        if (response.status === 503 || response.status === 504) {
          blip = true
          throw new Error(jevFailure(response.status === 504 ? 'timeout' : 'network', language))
        }
        if (response.ok && (await read($, jev)).source !== 'command-code') {
          await update($, jev, value => ({ ...value, source: 'command-code' as const }))
        }
      }
      if (!response.ok) throw new Error(jevFailure(response.status, language))
      const json: unknown = JSON.parse(response.text)
      // An unsure Jev still answered: its odds settle it here and the bias setting tips it later. Haiku is only for a Jev that failed.
      verdict = parseJevEffort(json, input.current ?? null, language)
      await update($, stats, value => addJudge(value, 'jev', 0, jevUsage(json)))
      if (!verdict) throw new Error(t(language, 'toasts.jevNoVerdict'))
    } catch (error) { failure = reason(error); verdict = undefined }
  }
  if (s.judge === 'model') {
    try {
      const answer = await completeJudge($, s.judgeModel, system, prompt)
      await update($, stats, value => addJudge(value, 'model', 0, answer.usage.input_tokens + answer.usage.output_tokens))
      verdict = answer.isAnswered ? parseEffortVerdict(answer.text) : undefined
      if (!verdict) failure = judgeFailure(answer) ?? t(language, 'toasts.routerNoVerdict')
    } catch (error) { failure = reason(error) }
  }
  if (!verdict) {
    by = 'haiku'
    try {
      let answer = await completeJudge($, HAIKU, system, prompt)
      await update($, stats, value => addJudge(value, 'haiku', 0, answer.usage.input_tokens + answer.usage.output_tokens))
      if (!answer.isAnswered) {
        failure ??= judgeFailure(answer)
        answer = await completeJudge($, 'haiku', system, prompt)
        await update($, stats, value => addJudge(value, 'haiku', 0, answer.usage.input_tokens + answer.usage.output_tokens))
      }
      verdict = answer.isAnswered ? parseEffortVerdict(answer.text) : undefined
      if (!verdict) failure ??= t(language, 'toasts.haikuNoVerdict')
    } catch (error) { failure ??= reason(error) }
  }
  const ms = Math.max(0, await $.clock.now() - started)
  await update($, stats, value => ({ ...value, judge: { ...value.judge, ms: value.judge.ms + ms } }))
  if (!testing) {
    // Show judge verdicts in the log pane even when the judge calls a provider directly.
    const run: JudgeRun = { at: started, for: 'prompt', asked: s.judge, by, ms, ...(verdict?.effort ? { effort: verdict.effort } : {}), ...(verdict?.sure !== undefined ? { sure: verdict.sure } : {}), ...(verdict?.asked ? { userAsked: verdict.asked } : {}), ...(failure ? { error: failure } : {}) }
    await update($, judgeRuns, value => [...value, run].slice(-40))
    // A network blip or timeout is said only when it happens twice running; Haiku covers the one prompt.
    jevBlips = blip ? jevBlips + 1 : 0
    if (failure && !(blip && jevBlips < 2)) await down($, failure, blip)
    else if (await read($, judgeDown)) await update($, judgeDown, () => null)
  }
  return { verdict, by, ms, at: started, ...(failure ? { error: failure } : {}) }
}
async function testJudge($: EngineInterface): Promise<void> {
  const language = await read($, lang)
  await update($, jev, value => ({ ...value, test: { state: 'testing' as const } }))
  try {
    const s = normalizeSettings(await read($, settingsDraft) ?? await read($, settings))
    const judged = await judge($, s, { messages: [], next: 'Rename a local variable in one function and verify the result.' }, true)
    const ok = !!judged.verdict && !judged.error
    await update($, jev, value => ({ ...value, test: { state: ok ? 'ok' as const : 'fail' as const, message: `${judged.ms} ms · ${judged.verdict?.effort ? t(language, 'band.' + judged.verdict.effort).toLowerCase() : t(language, 'toasts.noVerdict')} · ${judged.error ?? judged.by}` } }))
  } catch (error) {
    await update($, jev, value => ({ ...value, test: { state: 'fail' as const, message: reason(error) } }))
  }
}

async function requestPick($: EngineInterface, e: AgentSpawnInput, s: Settings): Promise<{ input: AgentSpawnInput; pick: WorkerPick } | { deny: string }> {
  const language = await read($, lang)
  const files = await workerFiles($)
  try { await refreshModels($) } catch (error) { await report($, 'worker catalogue', error) }
  // Claude's own models are candidates as well: general-purpose on the model, effort by turn.step.
  const generatedCandidates: WorkerCandidate[] = [...[...files].flatMap(([agent, file]) => { const model = agentModel(file)?.replace(/@[^@]*$/, ''); const provider = agentProvider(file); return model && provider ? [{ target: { agent }, model, provider }] : [] })]
  const usable = await availability($)
  // The session names the tier and domain; the owner's ladder names the model (2026-10-24, the
  // worker judge removed: see AUTO_DESCRIPTION). A model is named only with where it comes from.
  const marker = readMarker(e.prompt)
  const tier = tierOf(marker)
  const markerModel = marker && !tier && !['auto', 'ripple'].includes(marker.name) ? marker.name : undefined
  // Calling a worker agent by type, or Claude's own agent on a model (agentAuto "all"), names that
  // model just as a marker does; ignored, a design brief sent to Opus ran on the general ladder.
  const auto = ['ripple:auto', 'auto'].includes(e.subagentType)
  const direct = auto ? undefined : files.has(e.subagentType) ? e.subagentType : e.subagentType === 'general-purpose' && e.model ? e.model.replace(/@[^@]*$/, '').toLowerCase() : undefined
  const asked = markerModel ?? direct
  const reason = modelReason(e.prompt)
  const prompt = withoutRouting(e.prompt)
  const pin = await read($, delegationPin)
  const id = (await $.clock.now()).toString(36) + Math.random().toString(36).slice(2, 8)
  const named = tier ? TIER_MARKERS[tier]! : { level: 'standard' as const, kind: 'do' as const }
  let verdict: WorkerVerdict = { domain: markerDomain(tier ? marker!.domain : undefined), ...named, effort: RUNG_EFFORT[rungOf(named)], why: tier ? t(language, 'toasts.sessionTier', { tier }) : t(language, 'toasts.noTier') }
  let by: WorkerPick['by'] = tier ? 'session' : 'default'
  let target: TierTarget | undefined
  const mode = activeModeOf(s)
  const routing = routingSettings(s)
  if (asked) {
    // The mod checks the session's claim and never re-reads it as language: a reason must be given,
    // the user's words must be ones they said, and the name must be a model this machine can run.
    if (!reason) return { deny: t(language, 'workers.noReason', { name: asked }) }
    if (reason.source === 'user') {
      const visible = recentWords(await $.session.messages())
      const words = [...await read($, compactedWords), ...visible].slice(-REASON_WINDOW)
      words.push(...await read($, heardPrompts))
      if (!reason.quote || !userSaid(reason.quote, words)) return { deny: t(language, 'workers.notSaid', { name: asked }) }
    } else if (!ruleReason(reason.text)) return { deny: t(language, 'workers.noReason', { name: asked }) }
    const known = [...files].some(([agent, f]) => agent.toLowerCase() === asked.toLowerCase() || agentModel(f)?.replace(/@[^@]*$/, '').toLowerCase() === asked.toLowerCase()) || ['opus', 'sonnet', 'haiku'].includes(asked) || asked.startsWith('claude-')
    if (!known) return { deny: t(language, 'workers.unknownModel', { name: asked }) }
  }
  // The user's words for this task, then their standing pin, then a written rule, then the ladder.
  const source = asked && reason!.source === 'user' ? 'user' : pin ? 'pin' : asked ? 'rule' : null
  const namedModel = source === 'pin' ? pin!.model : source ? asked! : undefined
  if (namedModel) {
    const fromPin = source === 'pin' && pin?.provider
    const name = [...files].find(([agent, file]) => (agent.toLowerCase() === namedModel.toLowerCase() || agentModel(file)?.replace(/@[^@]*$/, '').toLowerCase() === namedModel.toLowerCase()) && (!fromPin || agentProvider(file) === pin!.provider))?.[0]
    target = name ? { agent: name } : { agent: 'general-purpose', model: namedModel }
    by = source === 'rule' ? 'rule' : 'user'
    verdict = { ...verdict, effort: (source !== 'pin' ? effortOf(marker?.level ?? /@([a-z]+)$/.exec(e.model ?? '')?.[1]) : undefined) ?? 'high', why: t(language, source === 'rule' ? 'toasts.rulePick' : 'toasts.yourPick') }
  }
  // Availability is request-time state, not the ten-minute panel catalogue. Refresh before every
  // pick, even when no mode is active.
  await refreshLadder($)
  const now = await $.clock.now()
  const options = await read($, ladderOptions)
  // A family alias means the newest id of that family on the router's live list (static table until it has one).
  const claudeLatest = options?.claude
  const pinnedCandidates: WorkerCandidate[] = [...generatedCandidates, ...claudeCandidates(claudeLatest)]
  const providers = options && options.until > now ? liveProviders(options.providers ?? {}, now) : {}
  const explicitCandidate = target ? pinnedCandidates.find(c => c.target.agent === target!.agent && c.target.model === target!.model) ?? (target.agent === 'general-purpose' ? { target, model: target.model ?? 'sonnet', provider: (source === 'pin' ? pin?.provider : undefined) ?? (await read($, routerModels)).find(m => m.value.toLowerCase() === target!.model?.toLowerCase())?.provider ?? 'anthropic' } : undefined) : undefined
  if (explicitCandidate && s.providers[explicitCandidate.provider] === false) return { deny: t(language, 'workers.disabled', { provider: explicitCandidate.provider }) }
  // An active mode replaces the ladder, not the user's named model (2026-10-24).
  const { rule, ladder } = workerRule(verdict.domain, routing)
  const explicitUsable = !!explicitCandidate && candidateUsable(explicitCandidate, s, usable, providers)
  const ladderResult = explicitUsable ? null : ladderPick(verdict, ladder, routing, pinnedCandidates, usable, language, routing.allow, providers, routing.allowKnown)
  const resolved = ladderResult ?? { target: target!, effort: verdict.effort }
  // The pick says who chose what ran: a named model that could not run leaves the ladder's choice
  // (its name and source stay in the log beside the reason).
  if (namedModel && ladderResult) by = tier ? 'session' : 'default'
  // A named model that cannot run now says so beside the ladder's own reasons.
  const reasons = [explicitCandidate && !explicitUsable ? t(language, 'workers.namedUnavailable', { name: explicitCandidate.model }) : '', resolved.fallbackReason ?? ''].filter(Boolean)
  const fallbackReason = reasons.length ? reasons.join('; ') : undefined
  const selected = resolved.target
  if (!selected) {
    const said = t(language, 'workers.ladderEmpty', { reason: fallbackReason ?? t(language, 'workers.none') })
    await $.ui.toast(said)
    return { deny: said }
  }
  verdict = { ...verdict, effort: resolved.effort }
  const model = spawnModel(selected, verdict.effort, files.has(selected.agent) ? agentModel(files.get(selected.agent)!) : undefined, claudeLatest)
  const fallbacks = ladderResult ? ladderFallbackModels(ladder, ladderResult, pinnedCandidates, routing) : []
  const ladderLine = model && fallbacks.length ? workerLadderLine({ pick: id, model, fallbacks }) : undefined
  const value: WorkerPick = { ...verdict, ...resolved, rule, target: selected, by, ms: 0, id, ...(fallbackReason ? { fallbackReason } : {}) }
  // The decision behind a pick is otherwise only in the agents panel; one debug line per pick keeps
  // it checkable: the tier it was given, the rung it landed on and what ran.
  const entry = { task: e.description.slice(0, 200), domain: value.domain, level: value.level, kind: value.kind ?? 'do', rule: value.rule, rung: value.rung, position: value.position, skipped: value.skipped, target: value.target, model: model ?? null, effort: value.effort, by, ...(ladderLine ? { fallbacks } : {}), ...(mode ? { mode: mode.name } : {}), ...(fallbackReason ? { fallbackReason } : {}) }
  await $.ui.log('ClaudeRipple worker pick: ' + JSON.stringify(entry), { to: 'debug' })
  // The brief itself is never logged (it can hold anything); its length is. To read a pick again,
  // its brief is in the session's own transcript under the same description. A model's reason is
  // kept, short, so a wrong source can be found.
  await persistWorkerPick($, { type: 'pick', id, ...entry, at: new Date(now).toISOString(), ...(tier ? { tier } : {}), ...(namedModel ? { namedModel, source, ...(source !== 'pin' && reason ? { reason: reason.text.slice(0, 200) } : {}) } : {}), promptChars: e.prompt.length })
  if (fallbackReason) await $.ui.toast(t(language, 'toasts.workerFallback', { reason: fallbackReason, name: targetLabel(selected, language) }))
  await update($, lastSpawn, () => value)
  await update($, stats, current => addWorker(current, verdict.level))
  // A choice stays canonical for allow-lists, logs and effort (general-purpose:<model>).
  // Dispatch an auto call's Claude choice through our own definition, which withholds Agent.
  // A hook may change the definition and model, but cannot add disallowedTools to a spawn.
  // Direct general-purpose calls keep their own definition and existing behaviour.
  const executor = auto && (selected.agent === 'general-purpose' || /^(?:opus|sonnet|haiku)(?:@|$)|^claude-/.test(model ?? '')) ? 'ripple:auto' : selected.agent
  return { input: { ...e, subagentType: executor, model, prompt: ladderLine ? `${ladderLine}\n${prompt}` : prompt }, pick: value }
}

async function toggleAuto($: EngineInterface): Promise<void> {
  const s = await currentSettings($)
  await saveSettings($, { ...s, effortAuto: !s.effortAuto })
}
/** The band's flame turns keep-warm on or off for this chat only; Settings is what a new chat starts with. */
async function keepWarmOn($: EngineInterface, s: Settings): Promise<boolean> {
  return await read($, warmHere) ?? s.keepWarm
}
/** Whether this chat's model is an Antigravity agent, which keeps its own context (no Anthropic cache to warm). */
async function onAgyModel($: EngineInterface): Promise<boolean> {
  // The session's current model decides (the one the band and judge read): the cached one is the previous turn's,
  // and a pick of native Claude after an agy turn must not keep reading as agy. It is only the fallback.
  let current: string | null | undefined
  try { current = await $.session.model() } catch { current = null }
  return isAgyModel(current || await read($, modelIs))
}
/** Returns the new state and whether Settings agree with it, so a reply can say what a new chat will do. */
async function toggleWarm($: EngineInterface): Promise<{ on: boolean, followsSettings: boolean }> {
  const s = await currentSettings($)
  const on = !await keepWarmOn($, s)
  await update($, warmHere, () => on === s.keepWarm ? null : on)
  if (on) await update($, warm, value => ({ ...value, stopped: undefined }))
  return { on, followsSettings: on === s.keepWarm }
}
async function toggleSave($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  const active = (await read($, saveUntil) ?? 0) > now
  const until = active ? null : limitSaveUntil(await read($, hot), now)
  await update($, saveUntil, () => until)
}
async function manualPick($: EngineInterface, effort: Effort): Promise<void> {
  await update($, turnEffort, () => null)
  const language = await read($, lang)
  await saveSettings($, { ...await currentSettings($), effortAuto: false })
  await installPick($, { effort, by: 'manual', why: t(language, 'toasts.yourPick'), at: await $.clock.now() })
  const draft = await $.prompt.read()
  if (!draft.text.trim() || /^\/effort\s+\w+\s*$/.test(draft.text)) {
    await $.prompt.fill({ text: `/effort ${effort}`, mode: 'replace' })
    await $.ui.toast(t(language, 'toasts.effortEnter'))
  }
}
// Only first-run setup has a draft; quick settings read the saved state directly.
async function startPanel($: EngineInterface, which: 'settings' | 'setup'): Promise<void> {
  try { await settingsTask(async () => { await syncSettings($, await adminUrl($)) }) }
  catch (error) { await report($, 'panel settings', error) }
  const s = await currentSettings($)
  await update($, settingsDraft, () => which === 'setup' ? normalizeSettings(s) : null)
  await update($, settingsBase, () => which === 'setup' ? normalizeSettings(s) : null)
  if (which === 'setup') await update($, setupStep, () => 1)
  await update($, panel, () => which)
  await jevKey($)
  if (which === 'settings') await refreshLadder($)
}
/**
 * An open panel's draft follows changes saved elsewhere (another session, the web page): the
 * person's own edits (draft against base) are replayed on the settings now held, and the base
 * moves to them. Without a base (a draft from an older mod) the draft starts over from them.
 */
async function rebaseDraft($: EngineInterface): Promise<void> {
  if (await read($, panel) !== 'setup') return
  const draft = await read($, settingsDraft)
  if (!draft) return
  const fresh = await currentSettings($)
  const base = await read($, settingsBase)
  const next = base ? applySettingsChanges(fresh, settingsChanges(normalizeSettings(base), normalizeSettings(draft))) : normalizeSettings(fresh)
  if (base && JSON.stringify(normalizeSettings(base)) === JSON.stringify(fresh)) return
  await update($, settingsBase, () => normalizeSettings(fresh))
  if (JSON.stringify(next) !== JSON.stringify(normalizeSettings(draft))) await update($, settingsDraft, () => next)
}
async function patchDraft($: EngineInterface, change: Partial<Settings>): Promise<void> {
  const current = normalizeSettings(await read($, settingsDraft) ?? await read($, settings))
  await update($, settingsDraft, () => normalizeSettings({ ...current, ...change }))
  if (change.jevSource) { await update($, jev, value => ({ ...value, test: { state: 'idle' as const } })); await jevKey($, change.jevSource) }
}
async function finishSetup($: EngineInterface, skip = false): Promise<void> {
  // A field whose rule picks as the main choice does is stored as no exception.
  const draft = normalizeSettings(skip ? await read($, settings) : await read($, settingsDraft))
  const saved = await saveSettings($, { ...draft, setupDone: true }, skip ? undefined : normalizeSettings(await read($, settingsBase) ?? await currentSettings($)))
  await update($, panel, () => null)
  await update($, settingsDraft, () => null)
  await update($, settingsBase, () => null)
  await $.ui.toast(t(await read($, lang), saved ? 'toasts.settingsSaved' : 'band.routerDown'))
}
async function fork($: EngineInterface, prompt: string): Promise<ModelForkResult | null> {
  const epoch = generation
  forking = true
  forkUsage = null
  try {
    const answer = await $.model.fork({ prompt })
    // Real forks dispatch turn.step; test stubs and older engines can provide only the result.
    const usage = answer && 'usage' in answer ? answer.usage : forkUsage
    if (usage && epoch === generation) {
      await update($, stats, value => addWarm(value, usage))
      if ((usage.cache_read_input_tokens ?? 0) > 0) {
        const memo = nextMemo(await read($, cache), usage, await $.clock.now())
        await update($, cache, () => memo)
        // A ping refreshes the cache for another ttl: the store's expiry follows it across a restart.
        await saveWarm($, await $.session.model())
      }
    }
    return answer
  } finally { forking = false; forkUsage = null }
}
/**
 * The band's Handoff (2026-10-24): the note is written by a fork of this session (its own model,
 * its cache), started by the tick once the session is idle; nothing is sent to this chat. A press
 * while one is being written does nothing. This chat is never cleared (2026-10-13: a handoff that
 * cleared it lost the owner the chat).
 */
async function queueHandoff($: EngineInterface): Promise<void> {
  if ((await read($, handoff))?.stage === 'writing') return
  await update($, handoff, () => ({ stage: 'writing' as const, run: ++handoffRun }))
  await update($, panel, () => null)
  await update($, handoffQueued, () => true)
  // A tick now rather than at the next 15 s one: the card already says the note is being written.
  $.clock.after(1, async () => { await tick($) })
}
async function copyHandoff($: EngineInterface): Promise<void> {
  const language = await read($, lang)
  const value = await read($, handoff)
  if (!value?.text) return
  const text = wrapForNewChat(value.text)
  try {
    const copied = await $.ui.copy({ text })
    if (!copied.isCopied) throw new Error(copied.reason)
  } catch (error) {
    await $.prompt.fill({ text, mode: 'replace' })
    await $.ui.toast(t(language, 'toasts.clipboardFallback'))
    await report($, 'copy fallback', error)
  }
  await update($, handoff, () => ({ ...value, stage: 'copied' as const }))
}
/** A note longer than this goes to a file the new session reads; the app takes ~14k characters in a link. */
const LINK_TEXT = 12_000
/**
 * Opens a new Code session in this session's folder with the handoff in its prompt box
 * (claude://code/new?folder=…&q=…, the desktop app's own link: it fills the box and waits for
 * Enter, never sends by itself). A long note is saved under ~/.clauderipple/handoffs and the box
 * says to read it. Where no link can be opened, the text is copied instead.
 */
async function moveToNewSession($: EngineInterface): Promise<void> {
  const value = await read($, handoff)
  if (!value?.text) return
  const language = await read($, lang)
  let text = wrapForNewChat(value.text)
  try {
    if (text.length > LINK_TEXT) {
      const path = `${await rippleHome($)}/handoffs/handoff-${await $.clock.now()}.md`
      await $.fs.write(path, text + '\n')
      text = t(language, 'alerts.readHandoffFile', { path })
    }
    const folder = await $.session.cwd()
    const url = 'claude://code/new?' + new URLSearchParams({ ...(folder ? { folder } : {}), q: text, source: 'services' }).toString()
    await openUrl($, url)
    await update($, handoff, () => ({ ...value, stage: 'opened' as const }))
  } catch (error) {
    await report($, 'open new session', error)
    await copyHandoff($)
    await $.ui.toast(t(language, 'toasts.newSessionFallback'))
  }
}
/**
 * Writes a queued handoff when the session is idle. A fork that fails or answers nothing fails the
 * handoff: no prompt goes to this chat in its place (the old fallback turn is not kept, 2026-10-24).
 */
async function driveHandoff($: EngineInterface): Promise<void> {
  const language = await read($, lang)
  const value = await read($, handoff)
  if (value?.stage !== 'writing' || value.text || !await read($, handoffQueued) || await read($, busy)) return
  await update($, handoffQueued, () => false)
  // The chat this press belongs to. A /clear while the fork runs starts another one, and its note
  // must not open a session over it (B11). `run` names the press, because a second press after the
  // clear has a fork of its own and this one's answer is not it.
  const chat = generation
  const run = value.run
  const stale = async (): Promise<boolean> => generation !== chat || (await read($, handoff))?.run !== run
  /** Drop this press's card, unless a later press has already taken the state over. */
  const drop = async (): Promise<void> => {
    if ((await read($, handoff))?.run === run) await update($, handoff, () => null)
  }
  try {
    const answer = await fork($, QUICK_PROMPT)
    if (await stale()) { await drop(); return }
    if (!answer?.isAnswered || !answer.text.trim()) throw new Error(answer && !answer.isAnswered ? answer.reason : 'empty handoff')
    await update($, handoff, () => ({ stage: 'writing' as const, text: answer.text, run }))
    await moveToNewSession($)
  } catch (error) {
    // A failure after the chat changed says nothing about this chat: no toast, no failed card.
    if (await stale()) { await drop(); return }
    await update($, handoff, () => ({ stage: 'failed' as const, run }))
    await $.ui.toast(t(language, 'toasts.handoffFailed'))
    await report($, 'handoff', error)
  }
}
/**
 * The tidy prompt the last Compact press sent and the main-loop turn it became; null once it settles.
 * `compacted` is set when the main conversation was compacted while the wait stood (a near-full
 * context compacts on its own as the prompt goes in), whether the prompt had its turn yet or not.
 */
type Tidy = { text: string; note: string; model: string; turnId: string | null; compacted: boolean }
let tidy: Tidy | null = null
let compactOnce: string | null = null
async function compactNow($: EngineInterface, note: string, model: string): Promise<void> {
  const language = await read($, lang)
  await update($, resultCard, () => ({ stage: 'compacting' }))
  try {
    compactOnce = model
    await $.command.run({ command: 'compact', args: note })
    await update($, resultCard, () => ({ stage: 'compacted' }))
  } catch (error) {
    await update($, resultCard, () => ({ stage: 'failed' as const, detail: t(language, 'alerts.compactFailed') }))
    await $.ui.toast(t(language, 'toasts.compactFailed'))
    await report($, 'compact command', error)
  } finally { compactOnce = null }
}
/** The tidy-up did not finish: nothing is compacted, and the card says the chat was left as it was. */
async function tidyStopped($: EngineInterface): Promise<void> {
  const language = await read($, lang)
  await update($, resultCard, () => ({ stage: 'failed' as const, detail: t(language, 'alerts.tidyFailed') }))
  await $.ui.toast(t(language, 'toasts.tidyStopped'))
}
/**
 * A Compact press, and the tidy-up it asks for first (2026-10-25): a prompt of this plugin's own, a
 * user turn of its own, so the chat says what it has done, what is left and what it decided, and
 * updates its handoff or memory files while those are still in the transcript. The prompt and the
 * answer stay in the transcript, and the summary is built from them. The turn it becomes is bound at
 * `turn.start` and settled at `turn.complete`: only its own end compacts, and one that is stopped
 * compacts nothing. A chat that was compacted meanwhile (2026-11-16: a near-full context compacts on
 * its own when the prompt goes in) is not compacted a second time, whatever the turn's end was. A
 * prompt still waiting for that turn when Compact is pressed again (the queue let it go, or the
 * engine never started it) is given up and sent once more, so the button cannot be left dead; one
 * already bound to a turn blocks the second press. With the switch off, the compaction goes at once.
 */
async function runCompact($: EngineInterface, note = '', model?: string): Promise<void> {
  await update($, panel, () => null)
  // A press while the tidy-up is bound to its turn sends nothing a second time; the card it shows
  // says so. One still waiting for that turn is given up instead, and the prompt goes again below.
  if (tidy) {
    if (tidy.turnId !== null) return
    tidy = null
  }
  const language = await read($, lang)
  const choice = model ?? (await currentSettings($)).compactModel
  if (!await read($, compactTidy)) { await compactNow($, note, choice); return }
  await update($, resultCard, () => ({ stage: 'tidying' }))
  const text = t(language, 'alerts.tidyPrompt')
  const wait: Tidy = { text, note, model: choice, turnId: null, compacted: false }
  tidy = wait
  try {
    // In the person's words, not under "the ripple plugin sent a message": it is their Compact press.
    const sent = await $.prompt.submit({ text, asUser: true })
    if ('drop' in sent) throw new Error(sent.drop)
  } catch (error) {
    // A press made while this one was in flight has taken the wait over: its outcome is not this one's.
    if (tidy !== wait) return
    tidy = null
    await tidyStopped($)
    await report($, 'compact tidy', error)
  }
}
async function openCompact($: EngineInterface, surface: Frame['surface']): Promise<void> {
  if (surface === 'terminal') { await runCompact($); return }
  await update($, compactNote, () => '')
  try { await refreshModels($) } catch (error) { await report($, 'compact catalogue', error) }
  const model = (await currentSettings($)).compactModel
  await update($, compactPick, () => model)
  await update($, panel, () => 'compact')
}
async function openClear($: EngineInterface): Promise<void> {
  await update($, panel, () => 'clear')
}
/** The router's figure for this login's plan windows; nothing when the router cannot say. */
async function routerClaudeLimits($: EngineInterface): Promise<SessionRateLimit[]> {
  try {
    const status = await $.http.fetch(`${await adminUrl($)}/api/status`)
    if (!status.ok) return []
    const body: unknown = JSON.parse(status.text)
    await noteClaudeProviders($, body)
    return claudeLimitsFrom(body, await $.clock.now())
  } catch (error) { await report($, 'claude limits', error); return [] }
}
/**
 * Keeps the names of the router's Claude providers an answer lists (session.ts claudeProvidersFrom)
 * with those already kept: the limits stop listing a provider once none of its accounts is read (its
 * only account paused), and a bandLimits choice for it must still hide the host's Claude reading
 * (view.ts bandClaudeLimit, 2026-11-20). A name is never dropped; one that only repeats what is kept
 * writes nothing, so a poll that learns nothing redraws nothing.
 */
async function noteClaudeProviders($: EngineInterface, body: unknown): Promise<void> {
  const seen = claudeProvidersFrom(body)
  const held = await read($, limitsClaude)
  if (seen.every(name => held.includes(name))) return
  await update($, limitsClaude, () => [...seen, ...held.filter(name => !seen.includes(name))].slice(0, CLAUDE_PROVIDERS_MAX))
}
/** The router's figures for the Claude login (5-hour, weekly, per-model weeklies), at most one
 * status lookup a minute and only while the limits row can show them; a failure keeps the last
 * good numbers rather than blanking them. */
let routerClaudeAt = 0
let routerClaudeCache: { limits: SessionRateLimit[]; scoped: ScopedLimit[] } = { limits: [], scoped: [] }
async function routerClaude($: EngineInterface): Promise<{ limits: SessionRateLimit[]; scoped: ScopedLimit[] }> {
  const now = await $.clock.now()
  if (!(await currentSettings($)).extras.includes('limits') || now - routerClaudeAt < 60_000) return routerClaudeCache
  routerClaudeAt = now
  try {
    const status = await $.http.fetch(`${await adminUrl($)}/api/status`)
    if (status.ok) {
      const body: unknown = JSON.parse(status.text)
      routerClaudeCache = { limits: claudeLimitsFrom(body, now), scoped: claudeScopedFrom(body, now) }
    }
  } catch (error) { await report($, 'claude limits row', error) }
  return routerClaudeCache
}
/**
 * The limits row as a router that predates `GET /api/limits` still answers it: Claude's plan in the
 * unified shape, from the older `/api/status` and `/api/chatgpt-accounts` routes. Kept so the row
 * shows exactly as before until the router is restarted onto the new endpoint.
 */
async function fallbackLimits($: EngineInterface): Promise<LimitItem[]> {
  const now = await $.clock.now()
  const fromRouter = await routerClaude($)
  const claudeChat = /^claude-/.test(await $.session.model())
  // The 5-hour and the weekly (one each, the hotter reading winning when both sources name it), then
  // the per-model weeklies the router reports. Claude's plan shows whatever this chat runs on.
  const usage = claudeChat ? (await $.session.usage()).rateLimits : []
  const mains = new Map<'five_hour' | 'seven_day', SessionRateLimit>()
  for (const w of [...usage, ...fromRouter.limits]) {
    if (w.kind !== 'five_hour' && w.kind !== 'seven_day') continue
    const prev = mains.get(w.kind)
    if (!prev || w.percentUsed > prev.percentUsed) mains.set(w.kind, w)
  }
  const items: LimitItem[] = (['five_hour', 'seven_day'] as const)
    .flatMap(kind => mains.get(kind) ? [mains.get(kind)!] : [])
    .map(w => ({ provider: 'claude', type: 'anthropic', title: 'Claude', account: 0, kind: w.kind as 'five_hour' | 'seven_day', label: '', percent: w.percentUsed, ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}) }))
  for (const s of fromRouter.scoped) items.push({ provider: 'claude', type: 'anthropic', title: 'Claude', account: 0, kind: 'scoped', label: s.name, percent: s.percent, ...(s.resetsAt ? { resetsAt: s.resetsAt } : {}) })
  const admin = await adminUrl($)
  const status = await $.http.fetch(`${admin}/api/status`)
  if (status.ok) for (const provider of chatgptProviders(JSON.parse(status.text))) {
    const response = await $.http.fetch(`${admin}/api/chatgpt-accounts?provider=${encodeURIComponent(provider)}`)
    if (!response.ok) continue
    const body: unknown = JSON.parse(response.text)
    // The router answers for its first ChatGPT provider when the name is not one: not this provider.
    if (object(body).provider !== provider) continue
    items.push(...gptLimitsFrom(body, provider, now))
  }
  return items
}
/**
 * The whole limits row from the router's `GET /api/limits` — every provider whose quota it can read,
 * Claude first — at most one round a minute and only while the row can show it. On a router that
 * predates the endpoint (404) the older per-provider routes answer instead, so the row shows before
 * the router is restarted. A failure keeps the last good row rather than blanking it, and the state
 * is written only when it moved: a redraw that shows nothing new is wasted (each answer is drawn
 * afresh). Only a good read holds off the next minute, and only while there is a row: a failed read
 * stamped the minute too, and a session whose first read failed (the router restarting) showed no
 * limits row for that minute (2026-10-22).
 */
let limitsAt = 0
/** The bandLimits provider names this process has already looked up in `/api/status` (learnChosenProviders). */
const statusAsked = new Set<string>()
/**
 * A bandLimits choice can name a provider the limits do not list (its only account paused) and no
 * answer has named as Claude's yet: in a fresh process nothing has, and a Claude provider with a name
 * of its own then let the host's Claude reading through under Hide (second review, 2026-11-20). One
 * `/api/status` read, which lists every configured provider with its type, settles each such name;
 * a name is asked about once per process, so a non-Claude one costs one read, not one a minute.
 */
async function learnChosenProviders($: EngineInterface, admin: string, items: readonly LimitItem[]): Promise<void> {
  const listed = new Set(items.map(item => item.provider))
  const held = await read($, limitsClaude)
  const unknown = (await currentSettings($)).bandLimits.map(choice => choice.provider)
    .filter(name => !listed.has(name) && !held.includes(name) && !statusAsked.has(name))
  if (!unknown.length) return
  for (const name of unknown) statusAsked.add(name)
  try {
    const status = await $.http.fetch(`${admin}/api/status`)
    if (!status.ok) throw new Error(`HTTP ${status.status}`)
    await noteClaudeProviders($, JSON.parse(status.text))
  } catch (error) {
    // A read that failed settled nothing: the next minute's refresh asks again.
    for (const name of unknown) statusAsked.delete(name)
    await report($, 'claude providers', error)
  }
}
async function refreshLimits($: EngineInterface): Promise<void> {
  if (!(await currentSettings($)).extras.includes('limits')) return
  const now = await $.clock.now()
  if (now - limitsAt < 60_000 && await read($, limits) !== null) return
  try {
    const admin = await adminUrl($)
    const response = await $.http.fetch(`${admin}/api/limits`)
    let items: LimitItem[] | null = null
    if (response.ok) {
      const body: unknown = JSON.parse(response.text)
      items = routerLimitItems(body, now)
      await noteClaudeProviders($, body)
      await learnChosenProviders($, admin, items)
    } else if (response.status === 404) items = await fallbackLimits($)
    if (!items) return
    limitsAt = now
    if (!same(items, await read($, limits))) await update($, limits, () => items)
  } catch (error) { await report($, 'limits', error) }
}
/**
 * What requests cost at API prices, for the limits pane's cost tile (2026-11-09): today since the
 * local midnight and the seven days from the midnight six days ago, each from the router's
 * `GET /api/requests/summary?from=&to=`. Only while the pane is open (or opening: `opening`), and
 * after a good read at most once a minute, as refreshLimits. A part that fails (a router that sends
 * no cost, a connection that drops) keeps the last good one of the same period, never a $0 in its
 * place; a part of an earlier day is dropped, since it would read as today's. Written only when it
 * moved.
 */
let costAt = 0
async function refreshCost($: EngineInterface, opening = false): Promise<void> {
  if (!opening && !(await $.ui.panes()).some(p => p.id === LIMITS_PANE)) return
  const now = await $.clock.now()
  const days = { today: localMidnight(now), week: localMidnight(now, 6) }
  const held = await read($, cost)
  const kept = (part: 'today' | 'week'): CostSummary | null => held?.[part]?.from === days[part] ? held[part] : null
  if (now - costAt < 60_000 && kept('today') && kept('week')) return
  try {
    const admin = await adminUrl($)
    const fetchPart = async (from: number): Promise<CostSummary | null> => {
      try {
        const response = await $.http.fetch(`${admin}/api/requests/summary?from=${from}&to=${now}`)
        return response.ok ? costFromSummary(JSON.parse(response.text), from) : null
      } catch (error) { await report($, 'cost', error); return null }
    }
    const [today, week] = await Promise.all([fetchPart(days.today), fetchPart(days.week)])
    if (today && week) costAt = now
    const next = { today: today ?? kept('today'), week: week ?? kept('week') }
    if (!same(next, held)) await update($, cost, () => next)
  } catch (error) { await report($, 'cost', error) }
}
/** The estimate the band's share was last worked out from, and what it was worked out at. */
let shareMemo: { key: string; breakdown: SessionContextBreakdown | null } | null = null
/**
 * The context share the band shows: the Context pane's own figure, /context's count against the
 * window compaction measures by (`rawMaxTokens`). The band divided the last response's tokens by
 * settings.json's `autoCompactWindow`, which the running session had not taken up (2026-10-24:
 * settings said 500k, the session compacted at 400k; the band said 66%, the pane 83%). The
 * pane's precise count stands while it is fresh; else the local estimate, worked out once a
 * response, model or setting. With no breakdown (no session bound), those tokens over that setting.
 */
async function contextShare($: EngineInterface, c: SessionContextUsage): Promise<{ percent: number; tokens: number; window: number; basis: number } | null> {
  if (c.tokens === undefined) return null
  const at = await currentCompactAt($)
  const model = await $.session.model()
  const full = await read($, contextFull)
  // The count stands only where it was taken: same response, model, window and chat. A stale one
  // is discarded here as well, so the pane cannot draw it from the atom after this poll.
  const fresh = full?.breakdown && fullMark && countsHere(fullMark, c.tokens, model, at) && fullMark.window === c.window ? full : null
  if (full?.breakdown && !full.busy && !fresh) {
    fullMark = null
    await update($, contextFull, () => null)
  }
  let b = fresh?.breakdown ?? null
  if (!b) {
    const gen = generation
    const epoch = contextEpoch
    const key = [c.tokens, c.window, at, model, gen, epoch].join('|')
    if (shareMemo?.key !== key) {
      let summary: SessionContextBreakdown | null = null
      try { summary = (await $.session.usage({ breakdown: 'summary' })).context.breakdown ?? null }
      catch (error) { await report($, 'context summary', error) }
      // A clear or compaction while the summary ran outranks it: publish only for the state it was asked in.
      const modelNow = await $.session.model()
      const atNow = await currentCompactAt($)
      if (gen === generation && epoch === contextEpoch && model === modelNow && at === atNow) shareMemo = { key, breakdown: summary }
    }
    b = shareMemo?.key === key ? shareMemo.breakdown : null
  }
  if (b && b.rawMaxTokens > 0) return { tokens: b.totalTokens, percent: b.percentage, window: b.rawMaxTokens, basis: c.tokens }
  const window = contextWindow(c.window, at, modelCompactWindow(compactWindows, model))
  return window > 0 ? { tokens: c.tokens, percent: c.tokens / window * 100, window, basis: c.tokens } : null
}
async function refreshUsage($: EngineInterface): Promise<void> {
  const usage = await $.session.usage()
  const ctx = await contextShare($, usage.context)
  if (JSON.stringify(ctx) !== JSON.stringify(await read($, context))) await update($, context, () => ctx)
  // Below the line again (a compact, a clear), the next crossing shows the heavy-context band once.
  const putOff = await read($, swampHidden)
  if (putOff !== null && (putOff > 100 || !ctx || ctx.percent < HEAVY_PERCENT)) await update($, swampHidden, () => null)
  // The host can leave the plan windows out though the replies carried them; on a Claude chat the
  // router's figure for the same login stands in.
  const own = usage.rateLimits.some(l => ['five_hour', 'seven_day'].includes(l.kind))
  const rateLimits = own || !/^claude-/.test(await $.session.model()) ? usage.rateLimits : [...usage.rateLimits, ...await routerClaudeLimits($)]
  const h = hottest(rateLimits)
  const previous = await read($, hot)
  // A put-off lasts until the window it was put off for moves on (session.ts hotWindowMoved). A
  // put-off from an older mod carries no window: it adopts the current one.
  if (await read($, hotHidden) !== null) {
    const putOffFor = await read($, hotHiddenFor)
    if (!putOffFor) { if (h) await update($, hotHiddenFor, () => h) }
    else if (hotWindowMoved(putOffFor, h)) { await update($, hotHidden, () => null); await update($, hotHiddenFor, () => null) }
  }
  if (JSON.stringify(h) !== JSON.stringify(previous)) await update($, hot, () => h)
  const top = rateLimits.filter(l => ['five_hour', 'seven_day'].includes(l.kind)).sort((a, b) => b.percentUsed - a.percentUsed)[0]
  const l = top ? { kind: top.kind, percent: top.percentUsed, ...(top.resetsAt ? { resetsAt: top.resetsAt } : {}) } : null
  // The limits row itself is read from the router's `/api/limits` (refreshLimits); the host's own
  // windows still bind the first row's limit and the hot alert here, as they always have.
  // Check the previous binding deadline before a rolled-forward snapshot replaces it.
  await endModeIfOver($)
  if (JSON.stringify(l) !== JSON.stringify(await read($, limit))) await update($, limit, () => l)
  await endModeIfOver($)
  const until = await read($, saveUntil)
  if (until !== null && until <= await $.clock.now()) await update($, saveUntil, () => null)
}
/**
 * Redraws when the countdown's shown minute changes and at expiry (the cold alert), at no other
 * time: the desktop draws each answer afresh (see ui/band.tsx), so a redraw that shows nothing new
 * is wasted at best. With the timer not on show, only the expiry. The 15-second tick re-aims it
 * after a reply moved the expiry.
 */
async function scheduleCountdown($: EngineInterface): Promise<void> {
  const memo = await read($, cache)
  const now = await $.clock.now()
  const shown = !(await currentSettings($)).hide.includes('timer') && !await read($, bandHidden)
  const at = !memo || memo.expiresAt <= now ? null : shown ? nextMinuteChange(memo.expiresAt, now) : memo.expiresAt
  if (countdownTimer?.at === at) return
  countdownTimer?.cancel()
  countdownTimer = null
  if (at === null) return
  const timer = $.clock.after(Math.max(1, at - now), () => {
    countdownTimer = null
    void (async () => {
      await $.ui.invalidate('ui.render')
      await scheduleCountdown($)
    })().catch(error => report($, 'countdown', error))
  })
  countdownTimer = { at, cancel: () => timer.cancel() }
}
/** Whether keep-warm will hold this chat's cache through its coming expiry (the same figures the tick pings by). */
async function warmHolds($: EngineInterface): Promise<boolean> {
  const s = { ...await currentSettings($) }
  s.keepWarm = await keepWarmOn($, s)
  return warmWillHold({ settings: s, memo: await read($, cache), warm: await read($, warm), now: await $.clock.now(),
    contextTokens: liveContextTokens((await read($, context))?.tokens, rememberedContext), lastRealReplyAt: await read($, lastRealReplyAt) })
}
async function tick($: EngineInterface): Promise<void> {
  const language = await read($, lang)
  if (ticking) return
  ticking = true
  try {
    await refreshUsage($)
    await refreshLimits($)
    await refreshCost($)
    await countAgents($)
    await scheduleCountdown($)
    if (await read($, handoff)) await driveHandoff($)
    const s = { ...await currentSettings($) }
    // An Antigravity agent has no Claude prompt cache to keep through Claude Code: a ping would only spend a turn.
    s.keepWarm = await keepWarmOn($, s) && !await onAgyModel($)
    const decision = shouldPing({ settings: s, memo: await read($, cache), warm: await read($, warm), now: await $.clock.now(), idle: !await read($, busy) && !await read($, deciding) && !forking,
      // A restarted process has no live count until its next reply: the store's figure stands in.
      contextTokens: liveContextTokens((await read($, context))?.tokens, rememberedContext), lastRealReplyAt: await read($, lastRealReplyAt) })
    if (decision.ping) {
      let answer: ModelForkResult | null = null
      try { answer = await fork($, 'Reply with just: ok') }
      catch (error) { await report($, 'warm fork', error) }
      const before = await read($, warm)
      const after = afterPing(before, answer, await $.clock.now(), language)
      await update($, warm, () => after)
      if (after.stopped && !before.stopped) await $.ui.toast(t(language, 'toasts.warmStopped', { reason: after.stopped }))
      // A ping read cache tokens: the cache held while the person was away. One card counts them all
      // (a real reply or the expiry clears it; register.tsx kept), until then each ping adds up.
      const usage = answer && 'usage' in answer ? answer.usage : null
      if ((usage?.cache_read_input_tokens ?? 0) > 0) {
        await update($, kept, prev => ({
          pings: (prev?.pings ?? 0) + 1,
          tokens: usage!.cache_read_input_tokens,
        }))
      }
    } else if (s.keepWarm && !await read($, busy) && decision.reason === 'keep warm time bound reached' && !(await read($, warm)).stopped) {
      await update($, warm, value => ({ ...value, stopped: t(language, 'toasts.warmBoundReason') }))
      await $.ui.toast(t(language, 'toasts.warmBound'))
    }
  } catch (error) { await report($, 'session tick', error) }
  finally { ticking = false }
}
/**
 * Live activity for the phone (desktop-activity.ts): one recorder per mod instance, made with the first `$` a hook
 * hands it (timers run on that engine handle, as startTimers' do). Only the Claude app's own CLI reports: a terminal
 * or SDK run of the same session is the host's to observe some other way.
 */
let activityRecorder: ActivityRecorder | null = null
let activityAdmin: { url: string; at: number } | null = null
let activityDesktop: boolean | null = null
function activityOf($: EngineInterface): ActivityRecorder {
  activityRecorder ??= new ActivityRecorder({
    now: () => $.clock.now(),
    after: (ms, fn) => { $.clock.after(ms, async () => { await fn() }) },
    session: async () => {
      activityDesktop ??= await $.env.get('CLAUDE_CODE_ENTRYPOINT') === 'claude-desktop'
      if (!activityDesktop) return null
      return { id: await $.session.id(), cwd: await $.session.cwd().catch(() => '') }
    },
    post: async body => {
      const now = await $.clock.now()
      if (!activityAdmin || now - activityAdmin.at > 30_000) activityAdmin = { url: await adminUrl($), at: now }
      const answer = await $.http.fetch(`${activityAdmin.url}/api/phone-activity`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
      let reset = false
      let running: number | undefined
      if (answer.status === 200) {
        try {
          const said = object(JSON.parse(answer.text))
          reset = said.reset === true
          if (typeof said.running === 'number' && Number.isSafeInteger(said.running) && said.running >= 0) running = said.running
        } catch { reset = false }
      }
      return { status: answer.status, ...(reset ? { reset } : {}), ...(running !== undefined ? { running } : {}) }
    },
    generation: () => generation,
    failed: (where, error) => { void report($, where, error).catch(() => undefined) },
  }, producerId())
  return activityRecorder
}
/**
 * The Claude app's own directory for the host (desktop-state.ts, phase 3): every app session's mod names its conversation
 * to the host, and the one the host gives the reporter lease reads the app's session list and sidebar sections. Run from
 * a timer only (startTimers): a read never holds a hook, and nothing is read of the app until the host has answered.
 */
let appStateReporter: AppStateReporter | null = null
let appStateAdmin: { url: string; at: number } | null = null
function appStateOf($: EngineInterface): AppStateReporter {
  appStateReporter ??= new AppStateReporter({
    now: () => $.clock.now(),
    sleep: ms => $.clock.sleep(ms),
    random: () => Math.random(),
    desktop: async () => await $.env.get('CLAUDE_CODE_ENTRYPOINT') === 'claude-desktop',
    cli: () => $.session.id(),
    generation: () => generation,
    listSessions: limit => $.mcp.call('ccd_session_mgmt', 'list_sessions', { include_archived: true, limit }),
    self: () => $.mcp.call('ccd_session_mgmt', 'get_session', { session_id: 'self' }),
    sections: () => $.mcp.call('ccd_sidebar', 'list_sections', {}),
    post: async body => {
      const now = await $.clock.now()
      if (!appStateAdmin || now - appStateAdmin.at > 30_000) appStateAdmin = { url: await adminUrl($), at: now }
      const answer = await $.http.fetch(`${appStateAdmin.url}/api/phone-appstate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
      return { status: answer.status, text: answer.text }
    },
    failed: (where, detail) => { void report($, where, detail).catch(() => undefined) },
  }, producerId())
  return appStateReporter
}
// Probe with a normal read. Only a host advertising `wait` gets continuous reads; an old host (or a
// downgrade) stays on the 1.5 s clock, never a tight loop. A hold itself needs no second Stop reader.
let inboxWait = false
let inboxReading = false
let inboxPolling = false
let inboxRetryAt = 0
/** The main turn the mod saw start and not yet end: the id `$.turn.abort` needs (the host asks for a stop). */
let currentTurn: string | null = null
/**
 * When `currentTurn` started, on this computer's clock: a steer enters, and a Stop stops, only a turn that ran
 * when the person sent it.
 */
let currentTurnAt = 0
/** The session id a /clear in place gave the session (classic.SessionStart, source clear), until the inbox run reads it. */
let clearedTo: string | null = null

/**
 * Stops the main turn the mod saw start, if it ran when the host received the Stop (`offer.sentAt`: stopsTurn).
 * The host then sends the phone's message as the turn after it.
 */
async function stopTurn($: EngineInterface, offer: { sentAt?: unknown }): Promise<boolean> {
  const turnId = currentTurn
  if (!turnId || !stopsTurn(offer, currentTurnAt)) return false
  // A Stop is no "send now": an Antigravity agent turn the router holds for one is let go at once (the abort does not
  // raise session.stop).
  retireQueue()
  void signalAgySteer($, turnId, true).catch(() => undefined)
  await $.turn.abort({ turnId })
  return true
}

/**
 * Whether the host takes a move report from this route. The host answers 409 to an empty move (a move
 * it never asked for); anything else, a route that does not exist yet included, says no. Asked before
 * a clear is claimed and again before it runs, so a /clear is never run with no way to report it.
 */
async function moveRouteReady($: EngineInterface, admin: string, session: string, itemId: string): Promise<boolean> {
  const probe = await $.http.fetch(`${admin}/api/mod/moved`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ itemId, from: session, to: '' }) })
  return probe.status === 409
}

/**
 * Runs the session's own /clear, which keeps its model, effort and permission mode, and reports the
 * session id the CLI gives it to the host. False when no new id arrived or the host did not take it.
 */
async function clearInPlace($: EngineInterface, admin: string, session: string, itemId: string): Promise<boolean> {
  if (!await moveRouteReady($, admin, session, itemId)) return false
  clearedTo = null
  await $.command.run({ command: 'clear' })
  for (let waited = 0; clearedTo === null && waited < 40; waited++) await $.clock.sleep(500)
  const to = clearedTo
  clearedTo = null
  if (!to || to === session) return false
  const moved = await $.http.fetch(`${admin}/api/mod/moved`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ itemId, from: session, to }) })
  return moved.status === 200
}

/**
 * The hook is done with an ask. The host closes a still-pending one as the Mac's (the phone's card
 * closes) and keeps it until the dialog's own done. Returns the phone's answer when the phone answered
 * first, which the hook then applies instead of the dialog. Its failure changes nothing for the person:
 * the host expires an ask whose hook stopped polling.
 */
async function forgetAsk($: EngineInterface, admin: string, ask: string | null): Promise<HostAnswer | null> {
  if (!ask) return null
  try {
    const done = await $.http.fetch(`${admin}/api/mod/approval/done`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ askId: ask }) })
    if (done.status !== 200) return null
    const reply = heldReply(done.text)
    return reply.state === 'answered' ? reply.answer ?? null : null
  } catch { /* nothing here must fail the answer */ return null }
}

/**
 * Polls the host about one held approval until the phone answers. The host decides the hold: a `local`
 * or `expired` reply returns null and the Mac's own dialog answers. Each poll carries the time it was sent,
 * and the host dates the hold by that time (never later than its arrival). When the host cannot be reached,
 * the hook keeps trying until APPROVAL_FRESH_MS has passed since its last answered poll (or the hold's start),
 * then stops polling. The host fences the hold APPROVAL_FRESH_MS after the latest poll it was sent, so the
 * dialog waits until that fence has passed (plus a margin): no phone answer can then settle the hold beside it.
 * A reply that gets through in time takes the host's answer, and a done that gets through takes the host's word.
 */
async function waitForPhone($: EngineInterface, admin: string, ask: string): Promise<HostAnswer | null> {
  // Read after the start reply: the host had opened the ask before it answered, so this mark is never earlier than its own.
  let heard = await $.clock.now()
  let sent = heard
  for (;;) {
    const at = await $.clock.now()
    // No poll once a window has passed since the last answered one: the host fences the hold no later than sent + window.
    if (at - heard >= APPROVAL_FRESH_MS) break
    sent = at
    let reply: HeldReply | null = null
    try {
      // A poll never outlasts the window: a request that never answers must not hold the hook past it.
      const left = Math.max(0, heard + APPROVAL_FRESH_MS - at)
      const polled = await Promise.race([
        $.http.fetch(`${admin}/api/mod/approval?askId=${encodeURIComponent(ask)}&sentAt=${Math.floor(sent)}`),
        $.clock.sleep(left).then(() => null),
      ])
      if (polled?.status === 200) reply = heldReply(polled.text)
    } catch { /* counted as a failed poll below */ }
    if (reply && reply.state !== 'unknown') {
      heard = await $.clock.now()
      if (reply.state === 'answered') return reply.answer ?? null
      if (reply.state !== 'pending') return null
      continue
    }
    const now = await $.clock.now()
    if (now - heard >= APPROVAL_FRESH_MS) break
    await $.clock.sleep(Math.min(1000, heard + APPROVAL_FRESH_MS - now))
  }
  // Stopped polling. The host's fence is at most `sent + APPROVAL_FRESH_MS` (no poll it holds is dated later), so the dialog
  // waits for that, and the done that follows is no poll: it does not move the hold.
  const dialogAt = sent + APPROVAL_FRESH_MS + APPROVAL_FRESH_MARGIN_MS
  const wait = dialogAt - await $.clock.now()
  if (wait > 0) await $.clock.sleep(wait)
  return await forgetAsk($, admin, ask)
}

/**
 * What this mod runs beyond a prompt, clear and abort (the host's MOD_CAPS). `steer`: a prompt the host
 * marks `steer` goes into the running turn (`wait: false`), not after it. `applaunch`: it starts a Claude app session for
 * a phone create with the checks in runPhoneLaunch (an earlier build announced `launch` without them; the host offers it none).
 * `done`: it marks this session completed in the app's sidebar for the person's "mark done" on the phone (markPhoneDone).
 */
const INBOX_CAPS = 'command,steer,applaunch,done'
/** The engine's permission mode for this session, as settings spell it (`default`, `bypassPermissions`). */
const ENGINE_MODE = { plugin: 'engine', key: 'mode' } as const
/**
 * `&mode=<mode>` for an inbox read: the session's permission mode as the engine holds it now. The host changes a
 * mode through the Remote Control bridge, whose answer is no proof the app made the change, and counts it applied
 * only once a read reports it. Nothing when the engine serves no mode, or one that is not a mode's letters.
 */
async function modeParam($: EngineInterface): Promise<string> {
  const mode = await engineMode($)
  return mode ? `&mode=${mode}` : ''
}
/**
 * Tells the router this session's permission mode (`POST /api/agy-permission-mode`), before an Antigravity agent
 * request: the router asks the person on Claude Code's own cards only where that mode asks first. Nothing when the
 * engine serves no mode; a router that does not answer within a second leaves the turn as before.
 */
let lastModeReport: ModeReport | undefined
async function reportAgyMode($: EngineInterface, turnId: string, model: string | null | undefined): Promise<void> {
  const mode = await engineMode($)
  const session = await $.session.id()
  const now: ModeReport = { session, mode, turnId, at: await $.clock.now() }
  if (!modeReportDue(model, now, lastModeReport)) return
  // The turn goes too: a card the request puts out is that turn's, so a late Stop of an earlier turn leaves it alone.
  const body = mode ? { session, mode, turnId } : { session, turnId }
  const response = await $.http.fetch(`${await adminUrl($)}/api/agy-permission-mode`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), timeoutMs: 1000 })
  // Only a report the router took counts: one it missed is sent again with the next request.
  if (response.ok) lastModeReport = now
}
/** The do-nothing tool whose call the router ends an Antigravity agent response on, so Claude Code hands over a queued message (§4d-iii "Steering"). */
const AGY_STEER_TOOL = 'agy_steer_point'
/** Its name as Claude Code calls it: `mcp__<plugin>__<name>`, this plugin being `ripple`. */
const AGY_STEER_CALL = `mcp__ripple__${AGY_STEER_TOOL}`
/**
 * Tells the router the person sent a message while this session's Antigravity agent turn runs (`POST /api/agy-steer`,
 * no words: Claude Code hands those over itself beside the steer point's result), or (`stop`) that they stopped the
 * turn `turnId` (null when the mod saw no turn start: the router then withdraws whatever card is out). Nothing on
 * another model; a router that does not answer within a second changes nothing.
 */
async function signalAgySteer($: EngineInterface, turnId: string | null, stop = false): Promise<void> {
  if (!await onAgyModel($)) return
  const session = await $.session.id()
  const body = stop ? (turnId === null ? { session, stop: true } : { session, stop: true, turnId }) : { session, turnId }
  await $.http.fetch(`${await adminUrl($)}/api/agy-steer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), timeoutMs: 1000 })
}
// In desktop stream-json the SDK submit hook fires at delivery, not at enqueue. An agy
// prompt can run for minutes without a Claude Code tool result to deliver that input on.
// Watch the current main turn's new metadata only; the engine still delivers the words.
type QueueWatch = { turn: string; path: string; offset: number; queue: AgyQueue; reading: boolean; attempts: number }
let queueWatch: QueueWatch | null = null
// Invalidate an in-flight setup too: Stop can arrive before the first stat resolves.
let queueEpoch = 0
function retireQueue(): number {
  queueWatch = null
  return ++queueEpoch
}
async function watchQueue($: EngineInterface, turn: string, since: number, epoch: number): Promise<void> {
  if (!await onAgyModel($)) return
  const session = await $.session.id()
  const path = (await $.session.info()).transcriptPath
  if (!path || path.split(/[\\/]/).pop() !== session + '.jsonl') return
  const stat = await $.fs.stat(path).catch(() => null)
  if (stat && (stat.kind !== 'file' || stat.isLink)) return
  // A new session may not have created the transcript yet. Never start at byte zero
  // of a large existing transcript if the initial stat happened to fail.
  if (epoch === queueEpoch && turn === currentTurn) queueWatch = { turn, path, offset: stat?.size ?? -1, queue: new AgyQueue(session, since), reading: false, attempts: 0 }
}
async function checkQueue($: EngineInterface): Promise<void> {
  const w = queueWatch
  if (!w || w.reading || w.turn !== currentTurn) return
  w.reading = true
  try {
    const { size, kind, isLink } = await $.fs.stat(w.path)
    if (w !== queueWatch || kind !== 'file' || isLink) return
    if (w.offset < 0) w.offset = Math.max(0, size - 256 * 1024)
    if (size < w.offset) { retireQueue(); return }
    // Limit work per tick even when the engine just stored a large request or attachment.
    for (let i = 0; i < 4 && w.offset < size; i++) {
      const length = Math.min(256 * 1024, size - w.offset)
      const text = await $.fs.read(w.path, { offset: w.offset, length })
      if (!text || w !== queueWatch) return
      w.queue.append(text)
      w.offset += length
    }
    if (w.offset < size) return
    if (!w.queue.due()) { w.attempts = 0; return }
    const admin = await adminUrl($)
    if (!await onAgyModel($) || await $.session.id() !== w.queue.session || w !== queueWatch || currentTurn !== w.turn) return
    // A request still starting may not hold its router lock yet. Only retry an explicit
    // negative acknowledgement; an ambiguous timeout could already have opened a point.
    const body = JSON.stringify({ session: w.queue.session, turnId: w.turn })
    const res = await $.http.fetch(admin + '/api/agy-steer', { method: 'POST', headers: { 'content-type': 'application/json' }, body, timeoutMs: 1000 }).catch(() => null)
    let missed = false
    try { missed = !!res?.ok && object(JSON.parse(res.text)).heard === false } catch { /* ambiguous */ }
    if (missed && ++w.attempts < 3) return
    w.queue.sent()
    w.attempts = 0
  } catch { /* no local history or router: the engine still owns delivery */ }
  finally { w.reading = false }
}
/** The engine's permission mode for this session, or undefined when it serves none (or one that is not a mode's letters). */
async function engineMode($: EngineInterface): Promise<string | undefined> {
  try {
    const { value } = await $.state.get(ENGINE_MODE)
    return typeof value === 'string' && /^[A-Za-z]{1,30}$/.test(value) ? value : undefined
  } catch { return undefined }
}
/**
 * Why a phone offer failed, as a class the host acts on (never the engine's words, which may quote the message).
 * `drop:stopped` is the engine's refusal while a Stop stands and nobody has typed since: nothing entered.
 */
type InboxReason = 'drop:stopped' | 'drop:other' | 'threw' | 'late' | 'no-turn'
/** The start of the engine's own refusal while a Stop stands (Claude Code 2.1.335: "the session was stopped and nobody has sent input since"). */
const STOPPED_DROP = 'the session was stopped'
function dropReason(drop: unknown): InboxReason {
  return typeof drop === 'string' && drop.startsWith(STOPPED_DROP) ? 'drop:stopped' : 'drop:other'
}
/**
 * Reports a claimed offer's outcome, with why it failed. A router or host that predates reasons answers
 * 400 to the extra field: the result is sent again without it, so the host still hears the outcome.
 */
/** What makes two offers of one item the same message: a Send Now offers it again dated anew (`sentAt`), maybe as a steer. */
function sameOffer(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return (['text', 'sentAt', 'kind', 'command', 'steer'] as const).every(key => a[key] === b[key])
}
/**
 * Claims an inbox offer, naming the revision it was read with: the host refuses (409) a claim for an offer it has
 * since replaced (a Send Now offers the same message again, dated anew), and the next read finds the new one. A host
 * or router that predates revisions refuses the field (400). The claim then names no offer, so it goes again without
 * the field only for the offer as the inbox holds it now, unchanged since it was read (`reread`); one replaced
 * meanwhile is not claimed (`superseded`), and the next read takes the new one, never the payload read before it.
 */
async function claimOffer($: EngineInterface, admin: string, offer: Record<string, unknown>, reread: () => Promise<unknown[]>): Promise<{ status: number; superseded?: true; claim?: number }> {
  const itemId = offer.itemId as string
  const rev = offer.rev
  const post = async (body: Record<string, unknown>) => {
    const answer = await $.http.fetch(`${admin}/api/phone-inbox/claim`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const claim = answer.status === 200 ? claimNumber(answer.text) : undefined
    return { status: answer.status, ...(claim !== undefined ? { claim } : {}) }
  }
  const withRev = typeof rev === 'number' && Number.isSafeInteger(rev) && rev > 0
  const claim = await post(withRev ? { itemId, rev } : { itemId })
  if (claim.status !== 400 || !withRev) return claim
  const now = (await reread()).map(object).find(fresh => fresh.itemId === itemId)
  if (!now) return { status: 409 }
  if (!sameOffer(now, offer)) return { status: 409, superseded: true }
  return post({ itemId })
}
/**
 * The number the host gave this claim in its answer (a host that predates it gives none). The result echoes it: a
 * result sent again after the item was offered and claimed anew must not settle the new claim.
 */
function claimNumber(text: string): number | undefined {
  try {
    const claim = object(JSON.parse(text)).claim
    return typeof claim === 'number' && Number.isSafeInteger(claim) && claim > 0 ? claim : undefined
  } catch { return undefined }
}
/**
 * Offers this mod claimed and has not yet answered, by item id → the session it claimed them for: in its engine (a
 * steer held behind the running turn), running (a command), or a result the host has not taken yet. Every inbox read
 * names the session's (`holding`): the host waits on a claimed steer only while the mod says it holds it, so one this
 * mod no longer holds (it restarted, or gave up sending the result) becomes the person's to decide, never a resend.
 */
const inboxHeld = new Map<string, string>()
/** Item id → the number the host gave the claim this mod holds (absent when the host gave none). */
const inboxClaims = new Map<string, number>()
/** Results the host did not take (no answer, or one neither 200 nor 409), sent again on later ticks for UNSENT_RESULT_MS. */
const unsentResults = new Map<string, { outcome: 'submitted' | 'failed'; reason?: InboxReason; claim?: number; since: number; retryAt: number }>()
/** How long a result the host did not take is sent again: well past the host's own window, which it renews meanwhile. */
const UNSENT_RESULT_MS = 10 * 60_000
/** How often an unsent result goes again. */
const UNSENT_RESULT_RETRY_MS = 5_000
/** The `holding` the host's MOD_HOLDING accepts: at most 20 ids, the latest claims kept. */
function holdingParam(session: string): string {
  const ids = [...inboxHeld].filter(([, held]) => held === session).map(([itemId]) => itemId).slice(-20)
  return `&holding=${ids.join(',')}`
}
/**
 * Sends a claimed offer's result. Taken (200), or the offer already settled or given up on (409, as when an earlier
 * send got through but its answer was lost): the mod holds it no more. Anything else keeps the result to send again
 * (sendUnsentResults): an accepted steer whose result was lost would otherwise end, once the host's window runs out,
 * as unknown though it went in. False when it was not taken.
 */
async function deliverResult($: EngineInterface, admin: string, itemId: string, outcome: 'submitted' | 'failed', reason?: InboxReason, claim?: number): Promise<boolean> {
  let status = 0
  try { status = await postInboxResult($, admin, itemId, outcome, reason, claim) } catch { /* kept to send again below */ }
  // The item was claimed anew since this claim (the host offered it again): what is held and unsent now is the new claim's.
  const current = inboxClaims.get(itemId)
  const replaced = claim !== undefined && current !== undefined && current !== claim
  if (status === 200 || status === 409) {
    if (!replaced) { unsentResults.delete(itemId); inboxHeld.delete(itemId); inboxClaims.delete(itemId) }
    return true
  }
  // A result for a claim since replaced is not kept to send again: the new claim has its own.
  if (replaced) return false
  const now = await $.clock.now()
  const unsent = unsentResults.get(itemId)
  unsentResults.set(itemId, { outcome, ...(reason !== undefined ? { reason } : {}), ...(claim !== undefined ? { claim } : {}), since: unsent?.since ?? now, retryAt: now + UNSENT_RESULT_RETRY_MS })
  return false
}
/** This mod now holds a claim: a result still unsent for an earlier claim of the item is moot (the host offered it again). */
function holdClaim(itemId: string, session: string, claim?: number): void {
  unsentResults.delete(itemId)
  inboxHeld.set(itemId, session)
  if (claim !== undefined) inboxClaims.set(itemId, claim); else inboxClaims.delete(itemId)
}
/** Sends again the results the host has not taken, each at most every UNSENT_RESULT_RETRY_MS; one past UNSENT_RESULT_MS is let go. */
async function sendUnsentResults($: EngineInterface, admin: string): Promise<void> {
  for (const [itemId, unsent] of [...unsentResults]) {
    const now = await $.clock.now()
    if (now - unsent.since > UNSENT_RESULT_MS) { unsentResults.delete(itemId); inboxHeld.delete(itemId); inboxClaims.delete(itemId); continue }
    if (now < unsent.retryAt) continue
    await deliverResult($, admin, itemId, unsent.outcome, unsent.reason, unsent.claim)
  }
}
async function postInboxResult($: EngineInterface, admin: string, itemId: string, outcome: 'submitted' | 'failed', reason?: InboxReason, claim?: number): Promise<number> {
  const post = (body: Record<string, string | number>) => $.http.fetch(`${admin}/api/phone-inbox/result`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const withReason = outcome === 'failed' && reason !== undefined
  // `claim` says which claim of the item this answers: the host ignores a result for one it has since replaced.
  const named: Record<string, number> = claim !== undefined ? { claim } : {}
  const result = await post({ itemId, outcome, ...(withReason ? { reason } : {}), ...named })
  if (result.status === 400 && withReason) return (await post({ itemId, outcome, ...named })).status
  return result.status
}
/** The command a claimed phone offer is running, until it settles: the inbox poll goes on meanwhile (it is the host's heartbeat). */
let phoneCommandRunning = false

/**
 * Runs the slash command the phone sent (name without its slash, arguments as typed), as if the person typed
 * it, and reports its real outcome once it settles: submitted when it ran, failed when the engine refused it
 * or it threw. The caller does not wait for it, so a slow command (/compact) never stops the inbox poll; the
 * host waits for the result much longer than for a prompt's submit.
 */
async function runPhoneCommand($: EngineInterface, admin: string, itemId: string, command: string, args: string, claim?: number): Promise<void> {
  let outcome: 'submitted' | 'failed' = 'failed'
  try {
    await $.command.run({ command, args })
    outcome = 'submitted'
  } catch { /* the host shows the failed item for a deliberate resend */ }
  try {
    // A result the host did not take goes again on later ticks; the inbox poll goes on meanwhile.
    if (!await deliverResult($, admin, itemId, outcome, outcome === 'failed' ? 'threw' : undefined, claim)) await report($, 'phone inbox', 'request failed')
  } finally { phoneCommandRunning = false }
}

/**
 * Claims the phone's stop and runs it: `$.turn.abort` on the main turn the mod saw start, if that turn ran when the
 * host received the Stop (`offer.sentAt`); otherwise it reports `no-turn`. False when the host gave it to no one
 * (409). Throws on any other claim or result answer, as the inbox run does.
 */
async function takePhoneStop($: EngineInterface, admin: string, session: string, offer: { itemId: string; sentAt?: unknown }): Promise<boolean> {
  const itemId = offer.itemId
  const claimAt = await $.clock.now()
  const claim = await $.http.fetch(`${admin}/api/phone-inbox/claim`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ itemId }) })
  if (claim.status === 409) return false
  if (claim.status !== 200) throw new Error(`inbox claim HTTP ${claim.status}`)
  const claimed = claimNumber(claim.text)
  holdClaim(itemId, session, claimed)
  let outcome: 'submitted' | 'failed' = 'failed'
  let reason: InboxReason = 'late'
  try {
    const now = await $.clock.now()
    // A claim answered this late is not run: the host may be close to giving up on it.
    if (now >= claimAt && now - claimAt < 10_000 && await $.session.id() === session) {
      reason = 'threw'
      if (await stopTurn($, offer)) outcome = 'submitted'; else reason = 'no-turn'
    }
  } catch { /* `reason` stays `threw` (or `late`) */ }
  // A result the host did not take goes again on later ticks (deliverResult).
  if (!await deliverResult($, admin, itemId, outcome, reason, claimed)) await report($, 'phone inbox', 'request failed')
  return true
}

let stopsPolling = false
/**
 * A tick that finds the inbox run still busy (a steer waits for the running turn's next step, which may be
 * minutes of tool calls; a submit hook is slow) reads the inbox for a stop alone and runs it. The phone's Stop
 * expired unread after 6 s while a steer waited, and the turn ran on (red team 2026-12-08). The read is marked
 * `stops` (the host's STOPS_ONLY): it keeps the Stop's route alive without telling the host the mod would take a
 * message now; a message offered meanwhile would expire unclaimed, so the host keeps it waiting instead. Everything
 * else stays for the inbox run, which takes one thing at a time, in order. Results the host has not taken are sent
 * again here too (the inbox run does so only when it is free).
 */
async function pollPhoneStops($: EngineInterface): Promise<void> {
  if (stopsPolling) return
  stopsPolling = true
  try {
    if (await $.env.get('CLAUDE_CODE_ENTRYPOINT') !== 'claude-desktop') return
    if (await $.clock.now() < inboxRetryAt) return
    const session = await $.session.id()
    const admin = await adminUrl($)
    // Results the host did not take go again from here too: a Stop's result lost while the inbox run is blocked behind a
    // steer would otherwise wait for that run to end, and the host gives the Stop up as unknown though it ran.
    await sendUnsentResults($, admin)
    // It names what the mod holds too: a steer the engine holds is what keeps the inbox run busy.
    const list = await $.http.fetch(`${admin}/api/phone-inbox?session=${encodeURIComponent(session)}&caps=${INBOX_CAPS},stops${inboxWait ? ',wait' : ''}${await modeParam($)}${holdingParam(session)}`)
    if (list.status !== 200) throw new Error(`inbox HTTP ${list.status}`)
    const answer = object(JSON.parse(list.text))
    const offers = answer.offers
    if (!Array.isArray(offers)) throw new Error('invalid inbox response')
    for (const raw of offers) {
      const offer = object(raw)
      if (offer.kind !== 'abort') continue
      if (offer.sessionId !== session || typeof offer.itemId !== 'string' || !/^[\w-]{1,100}$/.test(offer.itemId)) throw new Error('invalid inbox offer')
      if (await $.session.id() !== session) return
      await takePhoneStop($, admin, session, { itemId: offer.itemId, sentAt: offer.sentAt })
    }
    if (answer.wait === true && inboxWait) $.clock.after(1, async () => {
      if (inboxPolling && !inboxReading) await pollPhoneStops($)
    })
  } catch {
    inboxRetryAt = await $.clock.now() + 15_000
    await report($, 'phone inbox', 'request failed')
  } finally { stopsPolling = false }
}

/**
 * Desktop-first create: the launch this mod is running (one at a time), and the results the host has not taken yet,
 * kept in the store too so a restarted mod (its CLI restarted by the app) still sends them: a launch whose result is
 * lost is left unknown on the phone, and only this result can settle it. The call itself is never made again.
 */
let launchRunning = false
const LAUNCH_STORE_PREFIX = 'phone-launch-result:'
/** How long a started child's detach may run before its result goes to the host without it (as nested). */
const LAUNCH_DETACH_WAIT_MS = 10_000
const unsentLaunches = new Map<string, { body: Record<string, unknown>; since: number; retryAt: number }>()
let launchStoreRead = false

async function postLaunch($: EngineInterface, admin: string, route: 'claim' | 'result', body: Record<string, unknown>): Promise<number> {
  const answer = await $.http.fetch(`${admin}/api/phone-launch/${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return answer.status
}

/** Sends a launch result; taken (200) or refused for good (409): forgotten. Anything else: kept and sent again later. */
async function deliverLaunch($: EngineInterface, admin: string, body: Record<string, unknown>): Promise<void> {
  const launchId = body.launchId as string
  let status = 0
  try { status = await postLaunch($, admin, 'result', body) } catch { /* kept below */ }
  // A router older than the `changed` reason refuses it (400): the same "nothing was started" goes as a refusal
  // without a reason, which every router takes, never left for the host to answer as unknown.
  if (status === 400 && body.outcome === 'refused' && body.reason === 'changed') {
    const older: Record<string, unknown> = { launchId, outcome: 'refused' }
    await keepLaunch($, older)
    await deliverLaunch($, admin, older)
    return
  }
  const now = await $.clock.now()
  if (status === 200 || status === 409) {
    if (unsentLaunches.get(launchId)?.body === body || !unsentLaunches.has(launchId)) {
      unsentLaunches.delete(launchId)
      try { await $.store.delete(LAUNCH_STORE_PREFIX + launchId) } catch { /* the next start sends it once more; the host takes a repeat */ }
    }
    return
  }
  unsentLaunches.set(launchId, { body, since: unsentLaunches.get(launchId)?.since ?? now, retryAt: now + UNSENT_RESULT_RETRY_MS })
}

/** Results the host has not taken, and those a restarted mod left in the store, sent again at most every UNSENT_RESULT_RETRY_MS for UNSENT_RESULT_MS. */
async function sendUnsentLaunches($: EngineInterface, admin: string): Promise<void> {
  if (!launchStoreRead) {
    launchStoreRead = true
    try {
      for (const key of await $.store.keys()) {
        if (!key.startsWith(LAUNCH_STORE_PREFIX)) continue
        const saved = object(await $.store.get(key))
        const body = object(saved.body)
        if (typeof body.launchId !== 'string' || typeof saved.since !== 'number' || unsentLaunches.has(body.launchId)) continue
        unsentLaunches.set(body.launchId, { body, since: saved.since, retryAt: 0 })
      }
    } catch { /* nothing kept to send */ }
  }
  for (const [launchId, unsent] of [...unsentLaunches]) {
    const now = await $.clock.now()
    if (now - unsent.since > UNSENT_RESULT_MS) {
      unsentLaunches.delete(launchId)
      try { await $.store.delete(LAUNCH_STORE_PREFIX + launchId) } catch { /* let go */ }
      continue
    }
    if (now >= unsent.retryAt) await deliverLaunch($, admin, unsent.body)
  }
}

/** Keeps the result to send, in memory and in the store: a crash between the call and the post still leaves it to send. */
async function keepLaunch($: EngineInterface, body: Record<string, unknown>): Promise<void> {
  const now = await $.clock.now()
  const since = unsentLaunches.get(body.launchId as string)?.since ?? now
  unsentLaunches.set(body.launchId as string, { body, since, retryAt: now + UNSENT_RESULT_RETRY_MS })
  try { await $.store.set(LAUNCH_STORE_PREFIX + (body.launchId as string), { body, since }) } catch { /* kept in memory */ }
}

/** Keeps the result in the store only: a restarted mod sends it, this one's poll does not (runPhoneLaunch sends it once complete). */
async function storeLaunch($: EngineInterface, body: Record<string, unknown>): Promise<void> {
  try { await $.store.set(LAUNCH_STORE_PREFIX + (body.launchId as string), { body, since: await $.clock.now() }) } catch { /* sent from memory once complete */ }
}

/** Keeps the result (keepLaunch), then sends it. */
async function reportLaunch($: EngineInterface, admin: string, body: Record<string, unknown>): Promise<void> {
  await keepLaunch($, body)
  await deliverLaunch($, admin, body)
}

/** Why this mod would not start the offered session, checked with nothing called; null when it may claim. */
async function launchDecline($: EngineInterface, session: string, offer: PhoneLaunch): Promise<LaunchDecline | null> {
  try {
    if (await $.session.id() !== session) return 'session'
    const settings = await launchSettings($, offer)
    if (settings) return settings
    // The app starts a child that names this session's own folder in that folder as this session holds it (its
    // worktree, when it has one), so only a session that runs, and started, in the very folder asked for may start it.
    const folder = (value: string) => value.length > 1 ? value.replace(/[\\/]+$/, '') : value
    if (folder(await $.session.cwd()) !== folder(offer.cwd) || folder(await $.session.root()) !== folder(offer.cwd)) return 'cwd'
    if (await imagesRide($, session)) return 'images'
    if (!(await $.tool.list()).some(tool => tool.name === START_TOOL)) return 'tool'
    return null
  } catch { return 'invalid' }
}

/** Whether this session's engine still holds the mode and model the offer names: read before the claim and again right before the call. */
async function launchSettings($: EngineInterface, offer: PhoneLaunch): Promise<'mode' | 'model' | null> {
  const mode = await engineMode($)
  if (mode === undefined || mode !== offer.expect.mode || !START_MODES.includes(mode)) return 'mode'
  if (!sameModel(offer.expect.model!, await $.session.model())) return 'model'
  return null
}

/**
 * Whether this session's latest person input carried an image, by session (`prompt.submit`): the app hands those
 * images to a child this session starts in its own folder (desktop-create.ts imagesMayRide). Absent: not seen yet.
 */
const humanImages = new Map<string, boolean>()

/** Whether a person's image would ride into a child this session starts now (imagesMayRide): read before the claim and again right before the call. */
async function imagesRide($: EngineInterface, session: string): Promise<boolean> {
  // Read only when the mod saw no input itself; the engine takes no `last` with `as` (2026-12-08), so the tail is cut here.
  const recent = humanImages.has(session) ? [] : await $.session.messages({ as: 'api' }).then(rows => Array.isArray(rows) ? rows.slice(-40) : null, () => null)
  return imagesMayRide(humanImages.get(session), recent)
}

/**
 * Runs one launch offer beside the inbox poll: declines it (nothing called) or claims it, reads the settings once more
 * and makes the one start_session call, keeps what the app answered, moves a started child to top level at once
 * (detach_session, before the host hears of it: a short first turn must not end under this session, which would then
 * be told and may continue), reports, then reports again with the child's settings as the app reads them.
 */
async function runPhoneLaunch($: EngineInterface, admin: string, session: string, raw: unknown): Promise<void> {
  const offer = phoneLaunch(raw, session)
  const launchId = object(raw).launchId
  if (!offer) {
    if (typeof launchId === 'string' && /^[\w-]{1,100}$/.test(launchId)) await postLaunch($, admin, 'claim', { launchId, decline: 'invalid' })
    return
  }
  const named = offer.rev !== undefined ? { launchId: offer.launchId, rev: offer.rev } : { launchId: offer.launchId }
  const decline = await launchDecline($, session, offer)
  if (decline) { await postLaunch($, admin, 'claim', { ...named, decline }); return }
  // Without a 200 nothing is called: a lost answer may have claimed it, and the host then reports the create unknown.
  if (await postLaunch($, admin, 'claim', named) !== 200) return
  // The person may have changed this session's mode or model since the read above, or sent it an image (which the app
  // would hand to the child): then nothing is called (the app would refuse a mode above the session's, and the host
  // chose this session for the settings it had). Read last, right before the call.
  let changed: 'mode' | 'model' | 'images' | null
  try { changed = await launchSettings($, offer) ?? (await imagesRide($, session) ? 'images' : null) } catch { changed = 'mode' }
  let result: LaunchResult
  if (changed) result = { outcome: 'refused', reason: 'changed' }
  else {
    try { result = launchOutcome(await $.tool.call({ tool: START_TOOL, ...startInput(offer) } as never)) }
    catch { result = { outcome: 'unknown', reason: 'threw' } }
  }
  const first: Record<string, unknown> = result.outcome === 'started' ? { launchId: offer.launchId, outcome: 'started', childId: result.childId } : { launchId: offer.launchId, outcome: result.outcome, reason: result.reason }
  if (result.outcome !== 'started') { await reportLaunch($, admin, first); return }
  // The session that starts another nests it and is told when its turns end (the app may then wake it to continue):
  // the child goes to top level before anything else, the detach call made first, before even the store write.
  // Refused or unavailable, it stays nested and the host says so; the create stands. What remains open: a child whose
  // first turn ends before the app has run the detach still leaves its turn-end note on this session, and the app may
  // wake this one for it. start_session has no option to start a child un-nested and the app only detaches a session
  // that exists (Claude desktop 18.35363.2, app.asar: detach_session → detachFromParent; side-session turn end →
  // queuedSideSessionNotes, maybeWakeParentAfterSideSessions), so that window, as long as one detach call, stays.
  const childId = result.childId
  const detaching = (async () => object(await $.tool.call({ tool: DETACH_TOOL, session_id: childId } as never)))().then(answer => ({ answer }), () => null)
  // Kept in the store only, not in the queue the inbox poll sends from: a mod that stops here still sends it when it
  // starts again, and the poll never sends this result without its placement while the detach runs.
  await storeLaunch($, first)
  // The host waits LAUNCH_RESULT_MS (30 s) for this result and then says the create is unknown, although the child
  // exists: a detach still unanswered after LAUNCH_DETACH_WAIT_MS is reported as nested (it is, until the app moves it),
  // and its late answer, if it moved the child, is reported again then.
  const moved = (detach: { answer: Record<string, unknown> } | null): boolean => !!detach && typeof detach.answer.deny !== 'string' && detach.answer.isError !== true
  const detach = await Promise.race([detaching, $.clock.sleep(LAUNCH_DETACH_WAIT_MS).then(() => 'late' as const)])
  const placed = { ...first, detached: detach === 'late' ? false : moved(detach) }
  await reportLaunch($, admin, placed)
  let settings: ReturnType<typeof childSettings> = {}
  try { settings = childSettings(await $.mcp.call('ccd_session_mgmt', 'get_session', { session_id: result.childId })) } catch { /* reported without them */ }
  if (Object.keys(settings).length) await reportLaunch($, admin, { ...placed, ...settings })
  // Followed apart from this run: the next offer is not held behind a detach that may never answer.
  if (detach === 'late') void detaching.then(async late => { if (moved(late)) await reportLaunch($, admin, { ...placed, ...settings, detached: true }) })
    .catch(async () => { await report($, 'phone launch', 'request failed') })
}

/**
 * The person marked this session done on the phone: the app's own "Mark as completed" for this row (ccd_sidebar
 * mark_completed on itself, which asks nobody), so the PC's dot agrees. The app refuses it while a turn runs or a prompt
 * waits; the phone's mark stands either way. Nothing is submitted to the conversation.
 */
async function markPhoneDone($: EngineInterface): Promise<boolean> {
  try { return (await $.mcp.call('ccd_sidebar', 'mark_completed', { session_id: 'self' })).isError !== true }
  catch { return false }
}

/** A claim is never retried or submitted without a 200: a lost reply may already have claimed it. */
async function pollPhoneInbox($: EngineInterface): Promise<void> {
  if (inboxPolling) { if (!inboxReading) await pollPhoneStops($); return }
  inboxPolling = true
  try {
    // Only the app's own CLI process types a phone message in (measured 2026-10-27: the app sets
    // claude-desktop; the host's own runs say sdk-ts). Elsewhere this costs one env read a tick.
    if (await $.env.get('CLAUDE_CODE_ENTRYPOINT') !== 'claude-desktop') return
    if (await $.clock.now() < inboxRetryAt) return
    const session = await $.session.id()
    const admin = await adminUrl($)
    // `caps` tells the host which kinds beyond a prompt this mod runs: it offers a slash command only to a mod that says so
    // (an older mod would submit the arguments as a prompt), and an offer no mod takes expires on the host as it always did.
    // Read again at once after taking something: the host offers a Send now's message only once its stop is reported,
    // and waiting a whole tick for it left the phone between the stopped turn and the next (2026-12-01). Three rounds at most.
    // Results the host did not take before go first: each read names them as held, until the host has them.
    await sendUnsentResults($, admin)
    await sendUnsentLaunches($, admin)
    // Launch offers ride the same read (a host that predates them, or a mod it did not choose, gets none).
    let launches: unknown[] = []
    let renew = false
    const readInbox = async (wait = false): Promise<unknown[]> => {
      // Never hold a revision check or a follow-up read with a launch already in hand.
      inboxReading = wait && inboxWait
      const list = await $.http.fetch(`${admin}/api/phone-inbox?session=${encodeURIComponent(session)}&caps=${INBOX_CAPS}${inboxReading ? ',wait' : ''}${await modeParam($)}${holdingParam(session)}`)
      inboxReading = false
      if (list.status !== 200) throw new Error(`inbox HTTP ${list.status}`)
      const answer = object(JSON.parse(list.text))
      inboxWait = answer.wait === true
      const offers = answer.offers
      if (!Array.isArray(offers)) throw new Error('invalid inbox response')
      if (Array.isArray(answer.launches)) launches = answer.launches
      return offers
    }
    for (let round = 0, took = true; took && round < 3; round++) {
      took = false
      const offers = await readInbox(round === 0)
      // Unclaimable offers must not trigger a tight read loop.
      renew = !offers.length && !launches.length
      for (const raw of offers) {
        const offer = object(raw)
        if (offer.sessionId !== session || typeof offer.itemId !== 'string' || !/^[\w-]{1,100}$/.test(offer.itemId) || typeof offer.text !== 'string') throw new Error('invalid inbox offer')
        // `kind` is the host's: an offer without one is a phone message to submit, as before.
        const kind = offer.kind === 'abort' || offer.kind === 'clear' || offer.kind === 'command' || offer.kind === 'done' ? offer.kind : 'prompt'
        if (await $.session.id() !== session) return
        // A command with no usable name is left unclaimed: the offer expires and the host keeps the message waiting.
        if (kind === 'command' && (typeof offer.command !== 'string' || !/^[^\s/]{1,100}$/.test(offer.command))) continue
        // A clear the host cannot be told about is left unclaimed: the offer expires and the /clear waits.
        if (kind === 'clear' && !await moveRouteReady($, admin, session, offer.itemId)) continue
        // While a command runs the app is busy with it: nothing else is taken (the host keeps what follows queued behind it), except a stop.
        if (phoneCommandRunning && kind !== 'abort') continue
        if (kind === 'abort') { if (await takePhoneStop($, admin, session, { itemId: offer.itemId, sentAt: offer.sentAt })) took = true; continue }
        const claimAt = await $.clock.now()
        const claim = await claimOffer($, admin, offer, readInbox)
        // Replaced since it was read (a router that predates revisions): read again, and take the new offer as it is.
        if (claim.status === 409) { if (claim.superseded) took = true; continue }
        if (claim.status !== 200) throw new Error(`inbox claim HTTP ${claim.status}`)
        holdClaim(offer.itemId, session, claim.claim)
        if (inboxWait && kind === 'prompt') void pollPhoneStops($)
        let outcome: 'submitted' | 'failed' = 'failed'
        // Why it failed, sent with the result: the host retries only what surely did not enter.
        let reason: InboxReason = 'late'
        try {
          const now = await $.clock.now()
          // A claim answered this late is not submitted: the host may be close to giving up on it.
          if (now >= claimAt && now - claimAt < 10_000 && await $.session.id() === session) {
            if (kind === 'command') {
              // Run beside the poll, not inside it: the host reads a silent inbox as a mod that left. It gets the result when the command settles.
              phoneCommandRunning = true
              void runPhoneCommand($, admin, offer.itemId, offer.command as string, offer.text, claim.claim)
              continue
            }
            reason = 'threw'
            if (kind === 'clear') { if (await clearInPlace($, admin, session, offer.itemId)) outcome = 'submitted'; else reason = 'drop:other' }
            else if (kind === 'done') { if (await markPhoneDone($)) outcome = 'submitted'; else reason = 'drop:other' }
            else {
              // A message the person sent while a turn runs steers it: `wait: false` enters the running turn at its next
              // step, once (the call resolves as it enters). With no turn running it is an ordinary submit, a turn of its own.
              // Only into the turn that ran when the person sent it (steersTurn).
              const steer = steersTurn(offer, currentTurn !== null ? currentTurnAt : null)
              // An Antigravity agent turn makes no tool call for the message to enter at: the router opens one when told.
              // Told first, without waiting: the submit resolves only once the message entered the turn.
              if (steer && currentTurn) void signalAgySteer($, currentTurn).catch(() => undefined)
              const sent = await $.prompt.submit(steer ? { text: offer.text, asUser: true, wait: false } : { text: offer.text, asUser: true })
              if (!('drop' in sent)) outcome = 'submitted'
              else reason = dropReason(sent.drop)
            }
          }
        } catch { /* The host shows the failed item for a deliberate resend; `reason` stays `threw` (or `late`). */ }
        // A command runs beside the poll (above) and is not counted: nothing follows it in until it settles.
        took = true
        // 409: the host already gave this offer up; that is no poll failure, so polling goes on. A result the host did
        // not take is sent again on later ticks, and the reads meanwhile name the item as held, so the host waits for it.
        if (!await deliverResult($, admin, offer.itemId, outcome, reason, claim.claim)) { await report($, 'phone inbox', 'request failed'); took = false; break }
      }
    }
    // One launch at a time, run beside the poll: the host reads a silent inbox as a mod that left.
    if (!launchRunning && launches.length && await $.session.id() === session) {
      launchRunning = true
      void runPhoneLaunch($, admin, session, launches[0])
        .catch(async () => { await report($, 'phone launch', 'request failed') })
        .finally(() => { launchRunning = false })
    }
    inboxRetryAt = 0
    if (inboxWait && renew) $.clock.after(1, async () => { if (!inboxPolling) await pollPhoneInbox($) })
  } catch {
    inboxRetryAt = await $.clock.now() + 15_000
    // Never log a transport or submit error: it may contain the person's message.
    await report($, 'phone inbox', 'request failed')
  } finally { inboxReading = false; inboxPolling = false }
}
type SettingsHelper = { sessionId: string; permissionMode: string; readAt: number }
let settingsHelper: SettingsHelper | null = null
let jobsPolling = false
let jobsRetryAt = 0

/** The app reports metadata as JSON in an MCP text block, not as a session transcript. */
async function readSettingsHelper($: EngineInterface): Promise<SettingsHelper> {
  const answer = await $.mcp.call('ccd_session_mgmt', 'get_session', { session_id: 'self' })
  if (answer.isError) throw new Error('session metadata unavailable')
  for (const block of answer.content) {
    if (block.type !== 'text' || typeof block.text !== 'string') continue
    const value = object(JSON.parse(block.text))
    if (typeof value.sessionId === 'string' && /^[\w-]{1,100}$/.test(value.sessionId) && typeof value.permissionMode === 'string') {
      return { sessionId: value.sessionId, permissionMode: value.permissionMode, readAt: await $.clock.now() }
    }
  }
  throw new Error('invalid session metadata')
}

async function applySettingsJob($: EngineInterface, job: { appSessionId: string; model?: string; effort?: Effort }, helper: string, claimAt: number): Promise<void> {
  for (const setting of ['model', 'effort'] as const) {
    const value = job[setting]
    if (!value) continue
    // A permission change while polling must not open an approval card on the person's screen.
    settingsHelper = await readSettingsHelper($)
    if (settingsHelper.sessionId !== helper || settingsHelper.permissionMode !== 'bypassPermissions') throw new Error('helper permissions changed')
    const now = await $.clock.now()
    if (now < claimAt || now - claimAt >= 25_000) throw new Error('claim expired')
    const answer = await $.mcp.call('ccd_session_mgmt', `set_session_${setting}`, { session_id: job.appSessionId, [setting]: value })
    if (answer.isError) throw new Error(`${setting} change failed`)
  }
}

/** Only a claimed job can change another session; a claimed job is never retried. */
async function pollSettingsJobs($: EngineInterface): Promise<void> {
  if (jobsPolling) return
  jobsPolling = true
  try {
    if (await $.env.get('CLAUDE_CODE_ENTRYPOINT') !== 'claude-desktop') return
    const now = await $.clock.now()
    if (now < jobsRetryAt) return
    if (!settingsHelper || now - settingsHelper.readAt >= 180_000 || now < settingsHelper.readAt) settingsHelper = await readSettingsHelper($)
    // Other modes can ask for approval of another session's change, which a phone user cannot answer.
    if (settingsHelper.permissionMode !== 'bypassPermissions') return
    const helper = settingsHelper.sessionId
    const admin = await adminUrl($)
    const list = await $.http.fetch(`${admin}/api/settings-jobs?exclude=${encodeURIComponent(helper)}`)
    if (list.status !== 200) throw new Error('settings jobs request failed')
    const jobs = object(JSON.parse(list.text)).jobs
    if (!Array.isArray(jobs)) throw new Error('invalid settings jobs response')
    for (const raw of jobs) {
      const job = object(raw)
      const effort = effortOf(job.effort)
      if (typeof job.jobId !== 'string' || !/^[\w-]{1,100}$/.test(job.jobId) || typeof job.appSessionId !== 'string' || !/^[\w-]{1,100}$/.test(job.appSessionId) || job.appSessionId === helper ||
          job.model !== undefined && (typeof job.model !== 'string' || !/^[\w.\-\[\]@:]{1,100}$/.test(job.model)) || job.effort !== undefined && !effort || job.model === undefined && !effort) throw new Error('invalid settings job')
      const claimAt = await $.clock.now()
      const claim = await $.http.fetch(`${admin}/api/settings-jobs/claim`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jobId: job.jobId, helper }) })
      if (claim.status === 409) continue
      if (claim.status !== 200) throw new Error('settings job claim failed')
      let outcome: 'applied' | 'failed' = 'applied'
      try { await applySettingsJob($, { appSessionId: job.appSessionId, ...(typeof job.model === 'string' ? { model: job.model } : {}), ...(effort ? { effort } : {}) }, helper, claimAt) }
      catch { outcome = 'failed'; settingsHelper = null }
      const result = await $.http.fetch(`${admin}/api/settings-jobs/result`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jobId: job.jobId, outcome, ...(outcome === 'failed' ? { detail: 'settings change failed' } : {}) }) })
      if (result.status !== 200 || outcome === 'failed') throw new Error('settings job failed')
    }
    jobsRetryAt = 0
  } catch {
    settingsHelper = null
    jobsRetryAt = await $.clock.now() + 15_000
    // Transport and tool errors can contain private data; log neither those nor the job.
    await report($, 'settings jobs', 'request failed')
  } finally { jobsPolling = false }
}
/*
 * Keep-warm survives a restart of this session's process. The memo and the last real reply live in
 * the atoms, which are this process's memory alone; the app restarted every session's CLI at 12:06
 * on 2026-10-30, and the resumed process got no SessionStart hook before its first prompt, so
 * nothing pinged and the cache died at 12:56 though it was warm. The store keeps the same figures
 * per session id, and `session.start` takes them back.
 */
/** The context the store kept for this chat, until the live count is known again. */
let rememberedContext: number | null = null
/**
 * The conversation whose keep-warm figures the atoms (cache, lastRealReplyAt, context, kept) and rememberedContext
 * hold, once a start has named one (null before: a restarted process, which reads its own chat back). A start into
 * another id drops them before the new chat's own are taken (conversationStarted), whichever of the classic
 * SessionStart hook and `session.load` is heard first.
 */
let bookkeptFor: string | null = null

/** Mirrors this chat's atoms into the store, dropping other chats' entries that can no longer be used. */
async function saveWarm($: EngineInterface, model: string): Promise<void> {
  const memo = await read($, cache)
  const replyAt = await read($, lastRealReplyAt)
  if (!memo || replyAt === null) return
  try {
    const now = await $.clock.now()
    const key = cacheMemoryKey(await $.session.id())
    const tokens = liveContextTokens((await read($, context))?.tokens, rememberedContext)
    const value: CacheMemory = { memo, lastRealReplyAt: replyAt, contextTokens: tokens, model }
    await $.store.set(key, value)
    for (const other of await $.store.keys()) {
      if (other === key || !other.startsWith(CACHE_MEMORY_PREFIX)) continue
      if (staleMemory(await $.store.get(other), now)) await $.store.delete(other)
    }
  } catch (error) { await report($, 'keep warm store', error) }
}
/** This chat's entry goes with its atoms (a /clear, a model change): nothing of it can be pinged for again. */
async function forgetWarm($: EngineInterface): Promise<void> {
  rememberedContext = null
  try { await $.store.delete(cacheMemoryKey(await $.session.id())) } catch (error) { await report($, 'keep warm store', error) }
}
/**
 * Takes this chat's keep-warm back after a restart: only this model's memo, and only while its cache
 * still holds (a restart, like a ping, never revives an expired cache). Anything else is dropped.
 */
async function restoreWarm($: EngineInterface): Promise<void> {
  if (await read($, cache)) return
  const key = cacheMemoryKey(await $.session.id())
  const value = await $.store.get(key)
  if (value === undefined) return
  const kept = savedMemory(value, await $.session.model(), await $.clock.now())
  if (!kept) { await $.store.delete(key); return }
  rememberedContext = kept.contextTokens
  await update($, cache, () => kept.memo)
  await update($, lastRealReplyAt, () => kept.lastRealReplyAt)
}
function startTimers($: EngineInterface): void {
  if (timersStarted) return
  timersStarted = true
  $.clock.after(1, async () => { await refreshRouter($); await tick($) })
  $.clock.every(1500, async () => { await pollPhoneInbox($) })
  // Its own cadence inside (hello every 5 s ± 20%, apart from the reads; the holder's list every ~2 s with a phone
  // connected, ~20 s otherwise).
  $.clock.every(1000, async () => { await Promise.all([appStateOf($).tick(), checkQueue($)]) })
  $.clock.every(3000, async () => { await pollSettingsJobs($) })
  $.clock.every(3000, async () => { await refreshRouter($) })
  $.clock.every(15000, async () => { await tick($) })
  $.clock.every(1000, async () => { await agentsClock($); await pollWorkerJobs($) })
}

// ---- Antigravity main-session worker delegation bridge -----------------------------------------
// The router exposes `/api/mod/worker-jobs` so an Antigravity (`agy acp`) main session can delegate
// tasks through this mod's real `$.agent.spawn(...)` + `requestPick` ladder, keeping Agents panel
// cards, pins, availability checks, and `worker-picks.jsonl` intact while consuming `agent.report`
// so no stray `<task-notification>` enters the main chat.
/** `interims`: how many interim reports of the worker were posted, each numbered (`interimSeq`) so the router keeps the newest. */
type BridgedWorker = { jobId: string; session: string; model?: string; effort?: Effort; claudeWorker?: boolean; cancelled: boolean; interims?: number }
type PendingBridgeRoute = { description: string; type: string; model?: string; effort?: Effort; claudeWorker?: boolean; agentId?: string }
const bridgedByAgent = new Map<string, BridgedWorker>()
/**
 * `waitTicks`: minutes the worker spent waiting on a background command of its own (its turn over, the
 * command still running), added to its progress mark so the router's no-progress stall does not count the
 * wait (`waitTickAt`: when the last tick was taken, `waitTools`: the worker's tool-call count then; a tick counts
 * only when that count has not moved since).
 */
const bridgedByJob = new Map<string, { agentId?: string; session: string; cancelled: boolean; waitTicks?: number; waitTickAt?: number; waitTools?: number }>()
/**
 * Bridged workers whose report was posted, by agent id: a later report of the same agent (it woke when background
 * work of its own ended, or was resumed) goes to the router as a later report of that job, never to the main chat
 * (saju-app, 2026-12-11 03:44 KST: seven later reports reached agy's chat as raw notifications). `later`: the last
 * later report's sequence number, sent as `followUp` so the router tells a retried POST once. Kept as long as the
 * router keeps finished jobs (`FINISHED_BRIDGES_MAX`, `FINISHED_BRIDGES_MS`); one forgotten reaches the chat.
 * A worker the main session stopped is kept here too, as `stopped`: its first report is consumed with its bridge entry,
 * and every later one is swallowed for as long as a finished bridge's are recognised, never posted (the router dropped
 * the job) and never the chat's (agy asked for the stop and is told nothing of it).
 */
const finishedBridges = new Map<string, FinishedBridge>()
/**
 * The Claude Code agents of workers the router asked to end (the poll's `stopAgents`: agy's workers started as Claude
 * Code's own background agents, which have no bridged job here): each is ended once though the router lists it on every
 * poll for its window, and what came of the `TaskStop` is told back until the router has it, since only an agent really
 * ended counts as stopped there.
 */
const stopLedger = new StopLedger()
/** Polling after a main turn ends, so a stop agy asked for at its end still reaches the mod, even through a router restart. */
const stopTail = new StopTail()
/** Polling while idle with this session's agents still running on an Antigravity agent model, so agy's stops reach them. */
const idleAgentPoll = new IdleAgentPoll()
/** How long a bridged worker's wait on background work of its own counts as progress, in one-minute ticks (2 hours). */
const WAIT_TICKS_MAX = 120
const pendingBridges: PendingBridgeRoute[] = []
const unsentWorkerResults = new Map<string, { body: string; since: number; retryAt: number }>()
let workerJobsPolling = false
let workerJobsRetryAt = 0
/**
 * Until when polling goes on with no turn and no worker of ours running: a worker's report was just posted,
 * or the router said reports wait for a turn's end, so a notification may be offered (§4d-iii "Workers").
 */
let workerDeliveryUntil = 0
/**
 * The worker notifications by the router's offer key: one the engine accepted is held (not submitted again)
 * until the router sees it read, or the idle session shows the engine dropped it; a refused one is retried.
 */
const deliveries = new DeliveryLedger()
/** When the main loop's last turn ended (the session idle since then, while `currentTurn` is null). */
let mainIdleSince = 0
/** One of Antigravity's own subagents ran at the last poll: polling goes on past the turn until it ends. */
let nativeLive = false

async function heldBridgeRoute($: EngineInterface, agentId: string): Promise<PendingBridgeRoute | undefined> {
  if (!pendingBridges.length) return undefined
  const bound = pendingBridges.find(p => p.agentId === agentId)
  if (bound) return bound
  let info: { description: string; type: string } | undefined
  try { info = (await $.agent.list()).find(x => x.id === agentId) } catch { return undefined }
  if (!info) return undefined
  const titled = pendingBridges.filter(p => p.agentId === undefined && p.description === info.description && p.type === info.type)
  if (!titled.length) return undefined
  if (titled.length === 1) {
    titled[0]!.agentId = agentId
    return titled[0]!
  }
  const first = titled[0]!
  if (titled.every(p => p.model === first.model && p.effort === first.effort && p.claudeWorker === first.claudeWorker)) return first
  return undefined
}

/** Ends a Claude Code agent with `TaskStop`; whether it did (a task already over, a denial and a throw are no). */
async function stopBridgedWorker($: EngineInterface, agentId: string): Promise<boolean> {
  try { return taskStopEnded(await $.tool.call({ tool: 'TaskStop', task_id: agentId } as ToolCallInput)) } catch { return false }
}

/**
 * Ends the Claude Code agent of a launched worker agy stopped (the poll's `stopAgents`) and tells the router at once
 * whether it ended: the router counts the worker stopped, and stops telling agy its reports, only on this word.
 */
async function endLaunchedAgent($: EngineInterface, admin: string, agentId: string): Promise<void> {
  const ended = await stopBridgedWorker($, agentId)
  stopLedger.settle(agentId, ended, await $.clock.now())
  await flushStopOutcomes($, admin)
}

/** Tells the router what came of each `TaskStop` it is still to hear of; one it could not reach is sent again by later polls. */
async function flushStopOutcomes($: EngineInterface, admin: string): Promise<void> {
  for (const item of stopLedger.unreported(await $.clock.now())) {
    try {
      const reply = await $.http.fetch(`${admin}/api/mod/worker-jobs/stopped`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session: item.session, agentId: item.agentId, ended: item.ended }),
      })
      // 400/404: a router that does not know the word, or nothing it can use; neither is sent again.
      if (reply.status === 200 || reply.status === 400 || reply.status === 404) stopLedger.reported(item.agentId)
    } catch { /* sent again by a later poll */ }
  }
}

/**
 * The router said agy stopped the job a report of ours was for (`key`: its id, or `<jobId>#<n>` of a later report): the
 * worker's finished bridge, if it has one, is a stopped worker's, so its later reports are swallowed and never reach the
 * chat or the router. A first report that beat the cancellation poll left an ordinary one here.
 */
function markBridgeStopped(key: string): void {
  markFinishedStopped(finishedBridges, key)
}

/**
 * Whether a report of the queue (`unsentWorkerResults`) must go before the one under `key`: a later report of a
 * job (`<jobId>#<n>`, or its interim one) goes after the job's own report and after every earlier later report
 * (`<jobId>#<m>`, m below n), so the router hears them in order (red-team round 2, 2026-12-11).
 */
function queuedAhead(key: string): boolean {
  const at = key.indexOf('#')
  if (at < 0) return false
  const base = key.slice(0, at)
  const n = Number(key.slice(at + 1))
  for (const other of unsentWorkerResults.keys()) {
    if (other === key) continue
    if (other === base) return true
    if (Number.isInteger(n) && other.startsWith(`${base}#`)) {
      const m = other.slice(base.length + 1)
      if (m === 'interim' || Number(m) < n) return true
    }
  }
  return false
}

/**
 * Posts a worker's report (`key`: the job's id, `<jobId>#<n>` for its n-th later report, `<jobId>#interim` for its
 * latest interim one). A later report waits while the job's own report is still unsent, so the router never takes
 * it for the job's result. `sent`: the router took it; `refused`: it answered 409 (it does not know the job, or it
 * is no longer running); `stopped`: it answered 409 because agy stopped the job (the report came before this mod's poll
 * said so), so the worker is a stopped one (`markBridgeStopped`); `queued`: not reached, sent again later.
 */
async function sendWorkerResult($: EngineInterface, admin: string, jobId: string, payload: Record<string, unknown>, key = jobId): Promise<'sent' | 'refused' | 'stopped' | 'queued'> {
  const body = JSON.stringify(payload)
  if (!queuedAhead(key)) try {
    const reply = await $.http.fetch(`${admin}/api/mod/worker-jobs/result`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    })
    if (reply.status === 200 || reply.status === 409) {
      unsentWorkerResults.delete(key)
      workerDeliveryUntil = await $.clock.now() + 60_000
      if (reply.status === 200) return 'sent'
      if (refusalStopped(reply.text)) { markBridgeStopped(jobId); return 'stopped' }
      return 'refused'
    }
  } catch { /* queued below for retry */ }
  const now = await $.clock.now()
  const prior = unsentWorkerResults.get(key)
  unsentWorkerResults.set(key, { body, since: prior?.since ?? now, retryAt: now + 2_000 })
  while (unsentWorkerResults.size > 40) unsentWorkerResults.delete(unsentWorkerResults.keys().next().value!)
  return 'queued'
}

/** The router's word that a worker notification entered the session, kept to send again if the router was not reached. */
const unsentDeliveryAcks = new Map<string, { body: string; since: number; retryAt: number }>()

/** Tells the router the engine accepted the notification naming these jobs (`/api/mod/worker-jobs/delivered`). */
async function ackDelivery($: EngineInterface, admin: string, session: string, text: string): Promise<void> {
  const jobs = noticeJobs(text)
  if (!jobs.length) return
  const body = JSON.stringify({ session, jobs })
  const key = `${session}:${jobs.join(',')}`
  try {
    const reply = await $.http.fetch(`${admin}/api/mod/worker-jobs/delivered`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
    // 404: a router that predates the word; 400: nothing it can use. Neither is sent again.
    if (reply.status === 200 || reply.status === 400 || reply.status === 404) { unsentDeliveryAcks.delete(key); return }
  } catch { /* sent again below */ }
  const now = await $.clock.now()
  unsentDeliveryAcks.set(key, { body, since: unsentDeliveryAcks.get(key)?.since ?? now, retryAt: now + 2_000 })
  while (unsentDeliveryAcks.size > 40) unsentDeliveryAcks.delete(unsentDeliveryAcks.keys().next().value!)
}

async function flushDeliveryAcks($: EngineInterface, admin: string): Promise<void> {
  if (!unsentDeliveryAcks.size) return
  const now = await $.clock.now()
  for (const [key, item] of [...unsentDeliveryAcks]) {
    if (now - item.since > 10 * 60_000) { unsentDeliveryAcks.delete(key); continue }
    if (now < item.retryAt) continue
    try {
      const reply = await $.http.fetch(`${admin}/api/mod/worker-jobs/delivered`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: item.body })
      if (reply.status === 200 || reply.status === 400 || reply.status === 404) unsentDeliveryAcks.delete(key)
      else item.retryAt = now + 2_000
    } catch { item.retryAt = now + 5_000 }
  }
}

async function flushUnsentWorkerResults($: EngineInterface, admin: string): Promise<void> {
  if (!unsentWorkerResults.size) return
  const now = await $.clock.now()
  for (const [jobId, item] of [...unsentWorkerResults]) {
    if (now - item.since > 5 * 60_000) { unsentWorkerResults.delete(jobId); continue }
    if (now < item.retryAt) continue
    // A later report (`<jobId>#<n>`) goes only after its job's own report and every earlier one did.
    if (queuedAhead(jobId)) continue
    try {
      const reply = await $.http.fetch(`${admin}/api/mod/worker-jobs/result`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: item.body,
      })
      if (reply.status === 200 || reply.status === 409) {
        unsentWorkerResults.delete(jobId)
        workerDeliveryUntil = now + 60_000
        if (reply.status === 409 && refusalStopped(reply.text)) markBridgeStopped(jobId)
      } else item.retryAt = now + 2_000
    } catch { item.retryAt = now + 5_000 }
  }
}

async function runBridgedWorkerJob($: EngineInterface, admin: string, session: string, job: BridgeJobOffer): Promise<void> {
  if (bridgedByJob.has(job.jobId)) return
  const jobRec: { agentId?: string; session: string; cancelled: boolean } = { session, cancelled: false }
  bridgedByJob.set(job.jobId, jobRec)
  let pending: PendingEffort | undefined
  let pendingBridge: PendingBridgeRoute | undefined
  const dropPending = () => {
    if (pending) { const at = pendingEfforts.indexOf(pending); if (at >= 0) pendingEfforts.splice(at, 1) }
    if (pendingBridge) { const at = pendingBridges.indexOf(pendingBridge); if (at >= 0) pendingBridges.splice(at, 1) }
  }
  try {
    const claim = await $.http.fetch(`${admin}/api/mod/worker-jobs/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobId: job.jobId, session }),
    })
    if (claim.status === 409) { bridgedByJob.delete(job.jobId); return }
    if (claim.status !== 200) { bridgedByJob.delete(job.jobId); return }
    if (jobRec.cancelled) { bridgedByJob.delete(job.jobId); return }
    const s = await currentSettings($)
    const files = await workerFiles($)
    const subagentType = resolveBridgeSubagentType(job, s.agentAuto, files.keys())
    const parentModel = await $.session.model()
    let input: AgentSpawnInput = {
      tool_use_id: '',
      subagentType,
      description: job.description,
      prompt: buildBridgePrompt(job),
      parentModel,
      provider: { plugin: 'ripple', tier: 'user' },
      background: true,
      fork: false,
      ...(job.cwd ? { cwd: job.cwd } : {}),
    }
    let chosen: WorkerPick | undefined
    if (takesOver(input, s)) {
      const routed = await requestPick($, input, s)
      if ('deny' in routed) {
        bridgedByJob.delete(job.jobId)
        if (!jobRec.cancelled) {
          await sendWorkerResult($, admin, job.jobId, { jobId: job.jobId, session, ok: false, status: 'denied', text: routed.deny })
        }
        return
      }
      input = routed.input
      chosen = routed.pick
    } else if (!NATIVE_AGENTS.includes(input.subagentType)) {
      const marker = readMarker(input.prompt)
      if (tierOf(marker)) input = { ...input, prompt: input.prompt.replace(MARKER, '').replace(/^\s*\n/, '') }
      const fix = await workerFix($, input)
      if (fix) input = { ...input, prompt: fix.prompt, model: fix.model }
    }
    const bare = withoutReason(input.prompt)
    if (bare !== input.prompt) input = { ...input, prompt: bare }
    try {
      if (!NATIVE_AGENTS.includes(input.subagentType) && input.description.trim()) {
        const file = files.get(input.subagentType)
        const model = input.model ?? (file ? agentModel(file) : undefined) ?? await definitionModel($, input.subagentType) ?? parentModel
        const effort = chosen?.effort ?? /@([a-z]+)$/.exec(model)?.[1]
        input = { ...input, description: spawnTitle(input.description, model, effort, await read($, routerModels), pinnedAccountName(model, files.values()), pinnedAccountNames(files.values())) }
      }
    } catch (error) { await report($, 'worker bridge title', error) }
    const claudeWorker = !!(chosen && (chosen.target.agent === 'general-purpose' || input.subagentType === 'ripple:auto'))
    pending = claudeWorker && chosen ? { description: input.description, type: input.subagentType, effort: chosen.effort } : undefined
    if (pending) pendingEfforts.push(pending)
    pendingBridge = (input.model || (claudeWorker && chosen?.effort))
      ? {
          description: input.description,
          type: input.subagentType,
          ...(input.model ? { model: input.model } : {}),
          ...(claudeWorker && chosen?.effort ? { effort: chosen.effort, claudeWorker: true } : {}),
        }
      : undefined
    if (pendingBridge) pendingBridges.push(pendingBridge)
    const spawnModelArg = bridgeSpawnModelArg(input.model, input.subagentType)
    const spawned = await $.agent.spawn({
      subagentType: input.subagentType,
      description: input.description,
      prompt: input.prompt,
      ...(spawnModelArg ? { model: spawnModelArg } : {}),
      ...(input.cwd ? { cwd: input.cwd } : {}),
    })
    if ('deny' in spawned && typeof spawned.deny === 'string') {
      dropPending()
      bridgedByJob.delete(job.jobId)
      if (!jobRec.cancelled) {
        await sendWorkerResult($, admin, job.jobId, { jobId: job.jobId, session, ok: false, status: 'denied', text: spawned.deny })
      }
      return
    }
    const agentId = spawned.agentId
    if (!agentId) {
      dropPending()
      bridgedByJob.delete(job.jobId)
      if (!jobRec.cancelled) {
        await sendWorkerResult($, admin, job.jobId, { jobId: job.jobId, session, ok: false, status: 'failed', text: 'Worker did not start.' })
      }
      return
    }
    if (pending) pending.agentId = agentId
    if (pendingBridge) pendingBridge.agentId = agentId
    const resolvedModel = input.model ?? (typeof spawned.model === 'string' && spawned.model ? spawned.model : undefined)
    jobRec.agentId = agentId
    bridgedByAgent.set(agentId, {
      jobId: job.jobId,
      session,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(claudeWorker && chosen?.effort ? { effort: chosen.effort, claudeWorker: true } : {}),
      cancelled: jobRec.cancelled,
    })
    if (jobRec.cancelled) {
      dropPending()
      bridgedByJob.delete(job.jobId)
      void stopBridgedWorker($, agentId)
      return
    }
    try {
      const provider = await spawnProvider($, input.subagentType, resolvedModel ?? '')
      const effort = chosen?.effort ?? /@([a-z]+)$/.exec(resolvedModel ?? '')?.[1]
      const now = await $.clock.now()
      const early = endedEarly.get(agentId)
      endedEarly.delete(agentId)
      const rec: AgentRec = { id: agentId, description: input.description, type: input.subagentType, model: resolvedModel ?? '', ...(chosen ? { pick: chosen } : {}), ...(provider ? { provider } : {}), ...(effort ? { effort } : {}), state: early?.state ?? 'running', startedAt: Math.min(now, early ? early.endedAt - (Number(early.outcome.ms) || 0) : now), ...(early ? { endedAt: early.endedAt } : {}), cost: 0 }
      await update($, agents, list => retainAgents([...list.filter(a => a.id !== rec.id), rec]))
      await countAgents($)
      if (early && chosen?.id) await persistWorkerPick($, { ...early.outcome, pick: chosen.id, model: resolvedModel ?? null, cost: 0 })
    } catch (error) { await report($, 'worker bridge record', error) }
    finally { dropPending() }
  } catch (error) {
    dropPending()
    bridgedByJob.delete(job.jobId)
    if (!jobRec.cancelled) {
      await sendWorkerResult($, admin, job.jobId, { jobId: job.jobId, session, ok: false, status: 'failed', text: reason(error) })
    }
  }
}

async function pollWorkerJobs($: EngineInterface): Promise<void> {
  if (workerJobsPolling) return
  const quiet = currentTurn === null && bridgedByJob.size === 0 && unsentWorkerResults.size === 0 && unsentDeliveryAcks.size === 0 && !nativeLive && workerDeliveryUntil === 0 && !deliveries.holding() && !stopTail.running() && !stopLedger.pending()
  // Idle with nothing of the bridge's own: polled only while agents of this session run on an Antigravity agent model
  // (`IdleAgentPoll`), so a stop agy asks for one of them (from a fork that took the work over) reaches this mod.
  if (quiet && !idleAgentPoll.look(await $.clock.now())) return
  workerJobsPolling = true
  try {
    if (quiet && !((await read($, agents)).some(a => a.state === 'running') && await onAgyModel($))) return
    const now = await $.clock.now()
    if (workerDeliveryUntil && now > workerDeliveryUntil) workerDeliveryUntil = 0
    stopTail.open(now)
    if (now < workerJobsRetryAt) return
    const session = await $.session.id()
    if (!session) return
    const admin = await adminUrl($)
    await flushUnsentWorkerResults($, admin)
    await flushDeliveryAcks($, admin)
    await flushStopOutcomes($, admin)
    const active: string[] = []
    // Each running worker's tool-call count, the router's sign of progress: it gives a worker up only
    // after a long stretch with none, never for running long (router workers.ts `stallMs`).
    const progress: string[] = []
    // Which agent runs each job: a worker on an Antigravity agent model counts no tool call here (agy's
    // tools never reach the engine), and the router counts its activity for it instead.
    const running: string[] = []
    const known = new Map((await read($, agents)).map(a => [a.id, a]))
    const tasks = bridgedByJob.size ? await read($, bgTasks) : []
    for (const [jobId, rec] of bridgedByJob) {
      if (rec.session !== session || active.length >= 32) continue
      active.push(jobId)
      if (rec.agentId) running.push(`${jobId}:${rec.agentId}`)
      const agent = rec.agentId ? known.get(rec.agentId) : undefined
      // A worker waiting on a background command of its own (a build) makes no tool call meanwhile, yet is not
      // stalled: each minute such a command of its still runs counts as progress. Nothing running, the stall
      // rule holds as before (saju-app, 2026-12-11: its build outlived its turn). At most 2 hours of such waiting
      // counts: a command the task list wrongly holds as running (its end notification missed) must not keep the
      // job alive for ever (red-team 2026-12-11). A tick counts only when the worker made no tool call since the
      // previous tick (its tool count unchanged): a worker at work, with a background command of its own running
      // beside, already shows progress by its tool calls and does not use up the allowance (red-team round 2).
      if (agent && rec.agentId && agent.state === 'running' && ownRunning(tasks, rec.agentId).length && (rec.waitTicks ?? 0) < WAIT_TICKS_MAX) {
        const tools = agent.tools ?? 0
        if (rec.waitTickAt === undefined) {
          rec.waitTickAt = now
          rec.waitTools = tools
        } else if (now - rec.waitTickAt >= 60_000) {
          if (tools === rec.waitTools) rec.waitTicks = (rec.waitTicks ?? 0) + 1
          rec.waitTickAt = now
          rec.waitTools = tools
        }
      } else { rec.waitTickAt = undefined; rec.waitTools = undefined }
      if (agent) progress.push(`${jobId}:${(agent.tools ?? 0) + (rec.waitTicks ?? 0)}`)
    }
    // A notification the engine accepted but never started while the session sat idle was dropped (an Esc clears
    // the engine's queue): let go, so the router offers it again (red-team round 2, 2026-12-11).
    if (currentTurn === null) deliveries.release(mainIdleSince, now)
    // The jobs whose notification the engine holds now, every poll: the router keeps them from being offered
    // again meanwhile, and offers again any it was told of that is no longer held.
    const held = deliveries.heldJobs()
    const query = `session=${encodeURIComponent(session)}${active.length ? `&active=${encodeURIComponent(active.join(','))}` : ''}${progress.length ? `&progress=${encodeURIComponent(progress.join(','))}` : ''}${running.length ? `&agents=${encodeURIComponent(running.join(','))}` : ''}&queued=${encodeURIComponent(held.join(','))}&caps=${encodeURIComponent(BRIDGE_CAPS.join(','))}`
    const response = await $.http.fetch(`${admin}/api/mod/worker-jobs?${query}`)
    if (response.status === 404) { workerJobsRetryAt = now + 30_000; return }
    if (response.status !== 200) { workerJobsRetryAt = now + 2_000; return }
    const polled: unknown = JSON.parse(response.text)
    // The router answered: a stop agy asked for before the turn ended has reached this mod (`StopTail`).
    stopTail.answered(now)
    const { jobs, cancelled, stopAgents } = parseBridgePoll(polled, session)
    // Antigravity's own subagents (its provider's `nativeSubagents`), as the router read them from agy's files.
    const natives = parseBridgeNative(polled)
    nativeLive = natives.some(n => n.state === 'running')
    if (withNativeAgents(await read($, agents), natives, now)) {
      await update($, agents, list => retainAgents(withNativeAgents(list, natives, now) ?? list))
      await countAgents($)
    }
    // agy's workers that went out as Claude Code's own background agents (the main session's `Agent` calls) and that
    // agy asked to stop: the router names their agents, and each is ended once, as a stopped bridged worker is; the router
    // counts the worker stopped only when this mod says the `TaskStop` ended it (`endLaunchedAgent`).
    for (const agentId of stopAgents) {
      if (stopLedger.take(agentId, session, now)) void endLaunchedAgent($, admin, agentId).catch(error => report($, 'worker agent stop', error))
    }
    for (const jobId of cancelled) {
      const rec = bridgedByJob.get(jobId)
      if (rec) {
        rec.cancelled = true
        if (rec.agentId) {
          const run = bridgedByAgent.get(rec.agentId)
          if (run) run.cancelled = true
          void stopBridgedWorker($, rec.agentId)
        }
        bridgedByJob.delete(jobId)
      }
    }
    await Promise.all(jobs.map(job => bridgedByJob.has(job.jobId) ? Promise.resolve() : runBridgedWorkerJob($, admin, session, job)))
    // Workers agy delegated that ended after its turn did: their reports come to it as a turn of their own,
    // as Claude's background agents' do. Framed as this plugin's message (never the person's words); the
    // submit waits for the session to be idle. The router tells agy the reports in its own words.
    const { deliver, waiting } = parseBridgeDelivery(polled)
    if (waiting) workerDeliveryUntil = now + 60_000
    // The held notifications the router no longer waits on were read (a request carried them), or went another way.
    // Judged only for those this poll named: one the engine accepted while it was out is newer than its answer
    // (red-team round 3, 2026-12-11: a stale answer let it go, and the same notification was submitted again).
    const waitingOn = parseBridgeQueued(polled)
    if (waitingOn) deliveries.confirm(waitingOn, held)
    // A refused notification whose offer the router withdrew or replaced is not tried again: kept, it kept the
    // idle polling going for ever (red-team round 2, 2026-12-11).
    deliveries.offered(deliver?.key)
    // Submitted only once the engine accepts it: after an Esc the engine drops a plugin's submissions until
    // the person types, and a dropped one marked submitted was never tried again (red-team 2026-12-11). It is
    // tried again on later polls, with a backoff (`DeliveryLedger`); the router keeps offering it meanwhile.
    const offeredJobs = deliver ? noticeJobs(deliver.text) : []
    if (deliver && deliveries.take(deliver.key, offeredJobs, now)) {
      const offered = deliver
      void $.prompt.submit({ text: offered.text }).then(async sent => {
        const accepted = !('drop' in sent && sent.drop !== undefined)
        deliveries.settle(offered.key, offeredJobs, accepted, await $.clock.now())
        // Accepted is only held (queued, or starting a turn): the router keeps the reports from being offered
        // again meanwhile, and counts them read only once a request carries them to the session's model,
        // whichever it is (red-team round 2, 2026-12-11: an Esc dropped a queued one, and it was never offered again).
        if (accepted) await ackDelivery($, admin, session, offered.text)
      }).catch(async error => {
        deliveries.settle(offered.key, offeredJobs, false, await $.clock.now())
        await report($, 'worker notification', error)
      })
    }
    if (deliveries.retrying() || deliveries.holding()) workerDeliveryUntil = now + 60_000
    if (deliver) workerDeliveryUntil = now + 60_000
    workerJobsRetryAt = 0
  } catch {
    workerJobsRetryAt = await $.clock.now() + 2_000
  } finally { workerJobsPolling = false }
}
/**
 * The Agents pane's clocks: each second an agent or a background task runs while the pane is open,
 * one write that only the pane reads, so its elapsed times tick and nothing else redraws.
 */
async function agentsClock($: EngineInterface): Promise<void> {
  try {
    if (!(await read($, agents)).some(a => a.state === 'running') && !(await read($, bgTasks)).some(task => task.state === 'running')) return
    if (!(await $.ui.panes()).some(p => p.id === AGENTS_PANE)) return
    await update($, agentsTick, n => n + 1)
  } catch (error) { await report($, 'agents clock', error) }
}

/**
 * A command or watch the call left in the background starts a task, from the moment the call began
 * (one the person sent there with Ctrl+B ran before); a TaskStop that answered ends one.
 */
async function noteTask($: EngineInterface, e: ToolCallInput, answer: ToolCallResult, started: number): Promise<void> {
  if (answer.deny !== undefined || answer.isError) return
  if (e.tool === 'TaskStop') {
    const id = (answer.result as { task_id?: unknown } | undefined)?.task_id
    if (typeof id === 'string' && (await read($, bgTasks)).some(task => task.id === id && task.state === 'running')) {
      const now = await $.clock.now()
      const before = await read($, bgTasks)
      await update($, bgTasks, list => stopTask(list, id, now))
      await settleWaiting($, [], before, await read($, bgTasks), now)
    }
    return
  }
  const task = taskStarted(e.tool, e, answer.result, e.agentId, started)
  if (task) await update($, bgTasks, list => addTask(list, task))
}

/** The tasks a notification reports as ended, ended: written only when one of ours does. */
async function endBackground($: EngineInterface, text: string): Promise<void> {
  const ends = taskEnds(text)
  if (!ends.length) return
  const now = await $.clock.now()
  const list = await read($, bgTasks)
  const next = endTasks(list, ends, now)
  if (!same(next, list)) await update($, bgTasks, () => next)
  await settleWaiting($, ends, list, next, now)
}

/**
 * The agents that wait on commands of their own, after the task list went from `before` to `after`
 * (tasks.ts agentsAfterNotice): one ends with its last command, or when a notification (`ends`)
 * says it finished; one shown done returns to running when a notification says it is waiting.
 * Written only when a card changes.
 */
async function settleWaiting($: EngineInterface, ends: readonly TaskEnd[], before: readonly BgTask[], after: readonly BgTask[], now: number): Promise<void> {
  const list = await read($, agents)
  // The engine says "finished" only when the agent has no live background work of its own: whatever
  // commands of its own the list still holds running leave it with the agent, as at a turn's end for good.
  for (const id of finishedByNotice(list, ends)) {
    if ((await read($, bgTasks)).some(task => task.agentId === id && task.state === 'running')) await update($, bgTasks, tasks => settleWithAgent(tasks, id, now))
  }
  const next = agentsAfterNotice(list, ends, before, after, now)
  if (same(next, list)) return
  await update($, agents, current => retainAgents(agentsAfterNotice(current, ends, before, after, now)))
  await countAgents($)
}

/**
 * The band's agent counts, written only when one moves. The agent list changes on every step and
 * tool call of every agent, and a band that read it redrew with each, starting its motion over.
 */
async function countAgents($: EngineInterface): Promise<void> {
  const list = await read($, agents)
  const counts = { live: list.filter(a => a.state === 'running').length, total: list.length }
  if (!same(counts, await read($, agentCounts))) await update($, agentCounts, () => counts)
}
/**
 * Finished records the session keeps. A flat cap over the whole list dropped the oldest running
 * worker as soon as 41 ran at once (2026-10-25): its card, the band's live count and every later
 * step's tokens and effort went with it. Running and waiting records are never dropped; only the
 * oldest finished ones are, newest first, and their order among the rest does not move.
 */
const AGENTS_KEPT = 40
function retainAgents(list: AgentRec[]): AgentRec[] {
  // A record saved before the waiting state was retired may still say so until it is read back.
  const ended = list.filter(a => a.state !== 'running' && String(a.state) !== 'waiting')
  const over = ended.length - AGENTS_KEPT
  if (over <= 0) return list
  const drop = new Set(ended.slice().sort((a, b) => (a.endedAt ?? a.startedAt) - (b.endedAt ?? b.startedAt)).slice(0, over).map(a => a.id))
  return list.filter(a => !drop.has(a.id))
}
/**
 * An ended agent running again, or a waiting one (its turn ended with work of its own running) whose
 * next run starts: the clock restarts, the time its earlier runs took is kept. A message wakes one
 * (wakeCard), and so does its own background work, as its next tool call or turn shows. A waiting
 * agent's card ran all along, as the Claude app's does, so its wait counts in the time kept.
 */
export function wakeAgent(agent: AgentRec, now: number): AgentRec {
  if (agent.state === 'running' && !agent.waiting) return agent
  const ran = Math.max(0, (agent.waiting ? now : agent.endedAt ?? agent.startedAt) - agent.startedAt)
  const { endedAt: _ended, now: _now, toolSince: _since, waiting: _waiting, ...rest } = agent
  return { ...rest, state: 'running', startedAt: now, ranMs: (agent.ranMs ?? 0) + ran }
}
/**
 * A message is about to wake agent `id`: its card runs again before the run starts, or one is made
 * when the list no longer holds it. Written first, so the run's own tool calls and its end, however
 * soon they come, land on a running card and settle it. The answer undoes it, should the wake be refused.
 */
async function wakeCard($: EngineInterface, id: string): Promise<(() => Promise<void>) | undefined> {
  const now = await $.clock.now()
  // An end kept in endedEarly belongs to a spawn not yet recorded; that spawn consumes it, not this.
  const before = (await read($, agents)).find(a => a.id === id)
  if (before?.state === 'running' && !before.waiting) return undefined
  const info = before ? undefined : (await $.agent.list()).find(a => a.id === id)
  const woken: AgentRec = before ? wakeAgent(before, now) : { id, ...(info ? { description: info.description, type: info.type } : {}), state: 'running', startedAt: now, ranMs: 0, cost: 0 }
  // A waiting card knew a command of its own that kept it waiting (none known: its wait came on the engine's word alone).
  // Read before the card is written: a command that ends after the write is one the refusal must still reconcile.
  const hadOwn = ownRunning(await read($, bgTasks), id).length > 0
  await update($, agents, list => retainAgents([...list.filter(a => a.id !== id), woken]))
  await countAgents($)
  // Only a card still as written goes back: nothing of a run ran on it.
  return async () => {
    await update($, agents, list => {
      const current = list.find(a => a.id === id)
      if (!current || current.state !== 'running' || current.startedAt !== now || (current.tools ?? 0) !== (woken.tools ?? 0)) return list
      return before ? list.map(a => a.id === id ? before : a) : list.filter(a => a.id !== id)
    })
    await countAgents($)
    // A waiting card goes back waiting only if a command of its own still runs: the last may have ended
    // while the resume was pending, and the wake it was waiting for is the one just refused.
    if (before?.waiting && hadOwn) await endIdleWait($, id)
  }
}
/**
 * A waiting card whose own commands the task list no longer holds running ends, done: the list is read
 * after the card was written, so a command that ended before the write (when no waiting card was there
 * to end) is seen here, and one that ends after finds the card waiting (settleWaiting).
 */
async function endIdleWait($: EngineInterface, id: string): Promise<void> {
  if (ownRunning(await read($, bgTasks), id).length) return
  const now = await $.clock.now()
  await update($, agents, list => retainAgents(list.map(a => a.id === id && a.waiting ? endWaiting(a, 'done', now) : a)))
  await countAgents($)
}
/**
 * An agent's turn or tool call starts while its card says done or waiting: it woke on its own, when
 * background work of its own reported (no message, so no wakeCard). A new run starts on the card,
 * its earlier time kept. A card that already runs, or no card, is left as it is.
 */
async function wakeOnRun($: EngineInterface, id: string): Promise<void> {
  try {
    const card = (await read($, agents)).find(a => a.id === id)
    if (!card || (card.state === 'running' && !card.waiting)) return
    const now = await $.clock.now()
    await update($, agents, list => list.map(a => a.id === id ? wakeAgent(a, now) : a))
    await countAgents($)
  } catch (error) { await report($, 'agent wake', error) }
}
/** A woken card made anew learns the model its run started on. */
async function wokenModel($: EngineInterface, id: string, model: string | undefined): Promise<void> {
  const card = (await read($, agents)).find(a => a.id === id)
  if (!card || card.model || !model) return
  const provider = card.type ? await spawnProvider($, card.type, model) : undefined
  await update($, agents, list => list.map(a => a.id === id && !a.model ? { ...a, model, ...(provider && !a.provider ? { provider } : {}) } : a))
}
async function dashboard($: EngineInterface, working: boolean): Promise<DashboardView> {
  const s = await currentSettings($)
  const p = await read($, pick)
  const counts = await read($, agentCounts)
  const record = await read($, last)
  const saving = (await read($, saveUntil) ?? 0) > await $.clock.now()
  const l = await read($, limit)
  const w = await read($, warm)
  const agy = await onAgyModel($)
  const pinned = await read($, delegationPin)
  // A save-mode cap on a requested level lifts when save mode ends; prepareStep then sends the asked level, so show it.
  const once = s.effortAuto ? null : await read($, turnEffort)
  const lifted = once ?? (p?.asked && p.asked !== 'auto' && !saving && s.effortAuto && p.by !== 'manual' && p.asked !== p.effort ? p.asked : undefined)
  return {
    effort: { level: lifted ?? p?.effort ?? effortOf(await read($, appEffort)) ?? null,
      mode: await read($, deciding) ? 'deciding' : await read($, paused) ? 'paused' : p?.by === 'manual' ? 'manual' : s.effortAuto ? 'auto' : 'off',
      ...(lifted || p?.why ? { why: lifted ? t(await read($, lang), 'toasts.effortAsked') : p!.why, by: p?.by ?? 'manual' } : {}), ...(await read($, decidingSince) !== null ? { since: (await read($, decidingSince))! } : {}) },
    model: await read($, modelIs) ? modelName((await read($, modelIs))!) : null,
    context: await read($, context), cache: await read($, cache), warm: { ...w, on: await keepWarmOn($, s), ...(await read($, warmHere) !== null ? { here: true } : {}) },
    ...(agy ? { agy: true } : {}),
    limit: l ? { ...l, save: saving } : null, route: record ? routeOf(record) : null, notice: await read($, line), noticeKind: await read($, lineKind),
    limits: await read($, limits) ?? [],
    claudeProviders: await read($, limitsClaude),
    auto: s.effortAuto,
    agents: counts,
    compactions: await read($, compactions),
    logOpen: await read($, logOpen), agentsOpen: await read($, agentsOpen), effortMenu: await read($, effortMenuOpen),
    hide: s.hide, extras: s.extras, bandLimits: s.bandLimits, isWorking: working,
    ...(activeModeOf(s) ? { mode: activeModeOf(s)!.name } : {}),
    ...(pinned ? { delegationPin: titleName(pinned.model, await read($, routerModels)), ...(pinned.said ? { delegationSaid: pinned.said } : {}) } : {}),
  }
}
async function settingsView($: EngineInterface): Promise<SettingsView> {
  return { settings: await currentSettings($), jev: await read($, jev), ladder: await read($, ladderOptions) }
}
async function frameOf($: EngineInterface, e: RenderInput): Promise<Frame> {
  const s = await currentSettings($)
  const columns = 'bodyColumns' in e.props ? e.props.bodyColumns : e.viewport?.columns ?? 100
  const maxRows = 'maxRows' in e.props ? e.props.maxRows : 'scroll' in e.props ? e.props.scroll.bodyRows : 1
  const offset = 'scroll' in e.props && !('maxRows' in e.props) ? e.props.scroll.offset : undefined
  return { surface: e.surface, columns, maxRows, ...(offset ? { offset } : {}), now: await $.clock.now(), appearance: s.appearance, skin: s.skin, lang: await read($, lang) }
}
async function alertView($: EngineInterface, now: number): Promise<AlertView | null> {
  const language = await read($, lang)
  const s = await currentSettings($)
  const c = await read($, context)
  const m = await read($, cache)
  const h = await read($, hot)
  const writing = await read($, handoff)
  const result = await read($, resultCard)
  const downReason = await read($, judgeDown)
  const d = await read($, demo)
  // An Antigravity agent has no cache lifetime to expire or keep warm: no cold or kept card for it
  // (the demo cards, asked for by name, still show).
  const agy = await onAgyModel($)
  const which = bandPriority({ panel: await read($, panel), judgeDown: d === 'down' || (!!downReason && downReason !== await read($, judgeDownHidden)),
    hot: d === 'hot' || hotAlert(h, await read($, hotHidden)), result: !!writing || !!result,
    cold: d === 'cold' || (!agy && coldAlert(m, c?.tokens ?? 0, now, await read($, coldHidden))),
    kept: d === 'kept' || (!agy && keptAlert(await read($, kept), m, now)),
    swamp: d === 'swamp' || (s.swampAlert && !await read($, busy) && swampAlert(swamped(c), await read($, swampHidden))) })
  if (which === 'compact') {
    const selected = await read($, compactPick) || s.compactModel
    const catalogue = await read($, routerModels)
    const labels: Record<string, string> = { session: t(language, 'settings.sessionCompactor'), 'claude-haiku-5-5': 'Claude Haiku', 'claude-sonnet-5-5': 'Claude Sonnet', 'claude-opus-5-5': 'Claude Opus' }
    const models = [...new Set([s.compactModel, ...s.compactModels, selected])].map(value => ({ value, label: labels[value] ?? catalogue.find(item => item.value === value)?.label ?? value }))
    return { kind: 'compactNote', draft: await read($, compactNote), tidy: await read($, compactTidy), pick: selected, models, cold: !agy && !!m && m.expiresAt <= now }
  }
  if (which === 'clear') return { kind: 'clear' }
  if (which === 'judgeDown') return { kind: 'judgeDown', judge: s.judge, reason: d === 'down' ? t(language, 'alerts.demoDown') : downReason!, network: d !== 'down' && await read($, judgeDownNetwork) }
  if (which === 'hot') return { kind: 'hot', limitKind: h?.kind ?? 'five_hour', percent: d === 'hot' ? 86 : h!.percent, resetsAt: h?.resetsAt, save: (await read($, saveUntil) ?? 0) > now }
  if (which === 'result') {
    if (!writing) return { kind: 'result', ...result! }
    const stage = writing.stage === 'writing' ? 'handingOff' : writing.stage === 'failed' ? 'failed' : 'handoffDone'
    const detail = writing.stage === 'copied' ? t(language, 'alerts.copied') : writing.stage === 'opened' ? t(language, 'alerts.openedBody') : undefined
    return { kind: 'result', stage, ...(detail ? { detail } : {}) }
  }
  if (which === 'cold') return { kind: 'cold', tokens: d === 'cold' ? 180000 : c!.tokens, idleMinutes: m ? Math.round((now - m.lastReplyAt) / 60000) : 61 }
  if (which === 'kept') {
    const k = d === 'kept' ? { pings: 2, tokens: 312000 } : (await read($, kept)) ?? { pings: 0, tokens: 0 }
    return { kind: 'kept', pings: k.pings, tokens: k.tokens, minutesLeft: Math.ceil(((d === 'kept' ? now + 47 * 60000 : m!.expiresAt) - now) / 60000) }
  }
  if (which === 'swamp') return { kind: 'swamp', percent: d === 'swamp' ? 65 : c!.percent, tokens: d === 'swamp' ? 160000 : c!.tokens }
  return null
}
/**
 * A prompt sent while the cold, kept, heavy or hot band shows counts as having seen it: it comes
 * back only on its own next occasion (the next expiry, one more ping, 15 more points of context,
 * 10 more of the plan window), never after every message.
 */
async function markSeen($: EngineInterface): Promise<void> {
  const view = await alertView($, await $.clock.now())
  if (view && (view.kind === 'cold' || view.kind === 'kept' || view.kind === 'swamp' || view.kind === 'hot')) await dismiss($, view)
}
async function dismiss($: EngineInterface, view: AlertView): Promise<void> {
  await update($, demo, () => null)
  if (view.kind === 'hot') {
    const current = await read($, hot)
    await update($, hotHidden, () => view.percent)
    await update($, hotHiddenFor, () => current)
  } else if (view.kind === 'cold') await update($, coldHidden, () => true)
  else if (view.kind === 'kept') await update($, kept, () => null)
  else if (view.kind === 'swamp') await update($, swampHidden, () => view.percent)
  else if (view.kind === 'judgeDown') await update($, judgeDownHidden, () => view.reason)
  else if (view.kind === 'result') { await update($, resultCard, () => null); await update($, handoff, () => null) }
  else await update($, panel, () => null)
}
function bandActions($: EngineInterface, surface: Frame['surface']): BandActions {
  return { toggleAuto: () => toggleAuto($), toggleWarm: () => toggleWarm($), compact: () => openCompact($, surface), clear: () => openClear($), handoff: () => queueHandoff($), toggleLog: () => toggleLog($), toggleAgents: () => toggleAgents($), openSettings: () => startPanel($, 'settings'),
    toggleEffortMenu: () => update($, effortMenuOpen, value => !value), pickEffort: effort => manualPick($, effort), releaseDelegationPin: () => releaseDelegationPin($), toggleContext: () => toggleContext($), toggleLimits: () => toggleLimits($) }
}
function settingsActions($: EngineInterface): SettingsActions {
  return { patch: async change => {
      const s = await currentSettings($)
      const saved = await saveSettings($, { ...s, ...change }, s)
      if (change.judge || change.jevSource) await jevKey($)
      if (!saved) await $.ui.toast(t(await read($, lang), 'band.routerDown'))
    },
    jevKey: async key => { try { await saveJevKey($, key) } catch (error) { await $.ui.toast(t(await read($, lang), 'toasts.error', { reason: reason(error) })) } }, testJev: () => testJudge($),
    setMode: id => setMode($, id),
    openAllSettings: () => openAllSettings($), close: async () => { await update($, panel, () => null); await update($, settingsDraft, () => null); await update($, settingsBase, () => null) } }
}
function setupActions($: EngineInterface): SetupActions {
  const a = settingsActions($)
  return { patch: change => patchDraft($, change), jevKey: a.jevKey, testJev: a.testJev, openAllSettings: a.openAllSettings,
    back: () => update($, setupStep, step => Math.max(1, step - 1) as 1 | 2 | 3 | 4), next: () => update($, setupStep, step => Math.min(4, step + 1) as 1 | 2 | 3 | 4), finish: () => finishSetup($), skip: () => finishSetup($, true) }
}
function alertActions($: EngineInterface, view: AlertView): AlertActions {
  return { compact: note => runCompact($, note, view.kind === 'compactNote' ? view.pick : undefined), clear: async () => { await update($, panel, () => null); await $.command.run({ command: 'clear', args: '' }) }, dismiss: () => dismiss($, view), toggleSave: () => toggleSave($), openSettings: () => startPanel($, 'settings'),
    noteInput: text => update($, compactNote, () => text), toggleTidy: () => update($, compactTidy, value => !value), pickCompactModel: value => update($, compactPick, () => value), copy: () => copyHandoff($) }
}
function agentsActions($: EngineInterface): AgentsActions {
  return {
    toggleDone: () => update($, agentsShowDone, value => !value),
    // The app's own agent view first, as the person's pick from its task list opens it (2026-10-24:
    // ours, drawn after it, did not read like it). One the host refuses (a workflow's agent no list
    // names, a host with no main view: the desktop's headless session, always) is read here
    // instead. Opened, a conversation shows its newest: the pane goes to its end, and `end` keeps up
    // with the tree as the agent adds to it until the person scrolls away (UiScrollTarget). A
    // surface that cannot scroll leaves it where it is.
    open: async id => {
      // One of Antigravity's own subagents has no view of the app's: it is read here.
      if (!isNativeAgent(id)) try {
        const viewed = await $.ui.view({ agentId: id })
        if (!viewed.deny) return
        await report($, 'agents view', viewed.deny)
      } catch (error) { await report($, 'agents view', error) }
      await update($, agentRunsOpen, () => [])
      // An explicit open reads the conversation now, even if it was read before: the host may have
      // kept what it says more up to date than this pane's last draw.
      agentTalkCache = null
      await update($, agentOpen, () => id)
      try {
        const moved = await $.ui.scroll({ in: AGENTS_PANE, to: 'end' })
        if (moved.deny) await report($, 'agents scroll', moved.deny)
      } catch (error) { await report($, 'agents scroll', error) }
    },
    // Back on the list, the runs unfolded in that conversation fold again: it opens folded next time.
    back: async () => { await update($, agentRunsOpen, () => []); await update($, agentOpen, () => null) },
    toggleRun: id => update($, agentRunsOpen, ids => ids.includes(id) ? ids.filter(i => i !== id) : [...ids, id]),
  }
}
/**
 * An agent's conversation for the Agents pane, read again at each draw: its steps and tool calls
 * redraw the pane while it runs, so what it says shows as it says it. Paths in its tool calls read
 * relative to the session's folder, or under `~`.
 *
 * A finished agent's conversation cannot change, so it is read once: the pane's clock ticks for
 * whichever agent is still running, and the open one being finished changed nothing it shows (B19).
 */
async function agentTalk($: EngineInterface, id: string, record?: AgentRec): Promise<AgentTalk> {
  // An instruction received after the agent ended still changes what its conversation shows.
  const key = record ? `${record.state}:${record.endedAt ?? 0}:${record.tools}:${record.instructions?.length ?? 0}` : 'unknown'
  if (record && record.state !== 'running' && agentTalkCache?.id === id && agentTalkCache.key === key) return agentTalkCache.talk
  // Antigravity's own subagent: what the router read of it from agy's files, not an engine conversation.
  if (isNativeAgent(id)) {
    const rec = record ?? (await read($, agents)).find(a => a.id === id)
    return rec ? { entries: nativeTalk(rec) } : { entries: [] }
  }
  try {
    const found = await $.session.messages({ agentId: id })
    if (!Array.isArray(found)) return { deny: found.deny }
    const cwd = await $.session.cwd().catch(() => undefined)
    const instructions = record?.instructions ?? (await read($, agents)).find(a => a.id === id)?.instructions ?? []
    const talk: AgentTalk = { entries: talkOf(found, { ...(cwd ? { cwd } : {}), home: await userHome($) }, instructions) }
    if (record && record.state !== 'running') agentTalkCache = { id, key, talk }
    else if (agentTalkCache?.id === id) agentTalkCache = null
    return talk
  } catch (error) { return { deny: reason(error) } }
}
/** What an agent is doing, in the words its conversation's tool rows use (tools.ts toolDetail): no leading `cd`, paths short. */
async function toolLine($: EngineInterface, e: ToolCallInput): Promise<string> {
  const cwd = await $.session.cwd().catch(() => undefined)
  return `${e.tool} ${toolDetail(e.tool, object(e), { ...(cwd ? { cwd } : {}), home: await userHome($) })}`.trim().slice(0, 70)
}
async function prepareStep($: EngineInterface, e: TurnStepInput): Promise<TurnStepInput> {
  const language = await read($, lang)
  if (e.agentId) {
    const bridged = bridgedByAgent.get(e.agentId) ?? await heldBridgeRoute($, e.agentId)
    if (bridged && (bridged.model || (bridged.claudeWorker && bridged.effort))) {
      return {
        ...e,
        ...(bridged.model ? { model: bridged.model } : {}),
        ...(bridged.claudeWorker && bridged.effort ? { effort: bridged.effort } : {}),
      }
    }
    const a = (await read($, agents)).find(a => a.id === e.agentId)
    if (!a) {
      // A worker's first step, before its spawn hook has stored the record (#140).
      const held = await heldEffort($, e.agentId)
      if (held) return { ...e, effort: held }
    }
    return a?.pick && (a.pick.target.agent === 'general-purpose' || a.type === 'ripple:auto') ? { ...e, effort: a.pick.effort } : e
  }
  const previousModel = await read($, modelIs)
  const oldEffort = await read($, appEffort)
  const changedModel = previousModel !== e.model
  if (changedModel) {
    await update($, modelIs, () => e.model)
    await update($, appEffort, () => e.effort ?? null)
    // A precise count belongs to the model it counted.
    contextRun += 1
    fullMark = null
    await update($, contextFull, () => null)
    if (previousModel !== null) {
      await update($, cache, () => null)
      await update($, lastRealReplyAt, () => null)
      await forgetWarm($)
      if (await read($, kept)) await update($, kept, () => null)
    }
  }
  const safe = isCacheSafeModel(e.model)
  if (await read($, paused) !== !safe) await update($, paused, () => !safe)
  let s = await currentSettings($)
  if ((changedModel || oldEffort === null) && carriedPick) {
    carriedPick = false
    const level = effortOf(e.effort)
    const carried = await read($, pick)
    if (!s.effortAuto && carried?.by === 'manual' && level && carried.effort !== level) {
      await installPick($, { effort: level, by: 'manual', why: t(language, 'toasts.appEffort'), at: await $.clock.now() })
    }
  }
  if (!changedModel && oldEffort !== null && e.effort !== undefined && oldEffort !== e.effort) {
    await update($, appEffort, () => e.effort ?? null)
    await update($, turnEffort, () => null)
    await saveSettings($, { ...s, effortAuto: false })
    const level = effortOf(e.effort)
    if (level) await installPick($, { effort: level, by: 'manual', why: t(language, 'toasts.appEffortChanged'), at: await $.clock.now() })
    await $.ui.toast(t(language, 'toasts.autoOff'))
    return e
  }
  if (!changedModel && oldEffort === null && e.effort !== undefined) await update($, appEffort, () => e.effort!)
  s = await currentSettings($)
  const p = await read($, pick)
  if (!await read($, busy)) await update($, busy, () => true)
  const once = await read($, turnEffort)
  if (safe && !s.effortAuto && once) return { ...e, effort: once }
  if (!safe || !p || (!s.effortAuto && p.by !== 'manual')) return e
  const saving = s.effortAuto && (await read($, saveUntil) ?? 0) > await $.clock.now()
  // A requested level is applied as asked: a save-mode cap on it lifts when save mode ends.
  const level = p.asked && p.asked !== 'auto' ? askedSpent && s.effortAuto ? bounded(p.asked, s.floor, s.ceiling) : p.asked : p.effort
  return { ...e, effort: saving && EFFORTS.indexOf(level) > EFFORTS.indexOf('medium') ? 'medium' : level }
}

async function agentsRenderFailure($: EngineInterface, e: RenderInput, error: unknown, context: { frame?: Frame; records?: readonly AgentRec[]; wasOpen?: boolean } = {}): Promise<RenderElement> {
  // Never re-read the failing state/clock here. This also serves the engine's .catch after it
  // refused an answer, when no successful snapshot is available.
  const frame: Frame = context.frame ?? { surface: e.surface, columns: 'bodyColumns' in e.props ? e.props.bodyColumns : 80, maxRows: 30, now: 0, lang: 'en', appearance: 'auto', skin: 'flat' }
  const failure = reason(error)
  await report($, 'agents render', error, frame.lang)
  return renderAgentsFallback($.ui.resolve(e), frame, context.records ?? [], failure, { ...agentsActions($), close: () => $.ui.close({ id: AGENTS_PANE }) }, context.wasOpen ?? false) as RenderElement
}

/** The Context pane's last resort: its error and its way out; never reads state or the clock. */
async function contextRenderFailure($: EngineInterface, e: RenderInput, error: unknown, frame?: Frame): Promise<RenderElement> {
  const f: Frame = frame ?? { surface: e.surface, columns: 'bodyColumns' in e.props ? e.props.bodyColumns : 80, maxRows: 30, now: 0, lang: 'en', appearance: 'auto', skin: 'flat' }
  await report($, 'context render', error, f.lang)
  return renderContextFallback($.ui.resolve(e), f, reason(error), () => $.ui.close({ id: CONTEXT_PANE })) as RenderElement
}

/** The limits pane's last resort: its error and its way out; never reads state or the clock. */
async function limitsRenderFailure($: EngineInterface, e: RenderInput, error: unknown, frame?: Frame): Promise<RenderElement> {
  const f: Frame = frame ?? { surface: e.surface, columns: 'bodyColumns' in e.props ? e.props.bodyColumns : 80, maxRows: 30, now: 0, lang: 'en', appearance: 'auto', skin: 'flat' }
  await report($, 'limits render', error, f.lang)
  return renderLimitsFallback($.ui.resolve(e), f, reason(error), () => $.ui.close({ id: LIMITS_PANE })) as RenderElement
}

/** State-independent last resort for every non-agent surface; never reads state or the clock. */
async function renderFailure($: EngineInterface, e: RenderInput, error: unknown, language: Lang = 'en', engine?: RenderNode): Promise<RenderElement> {
  const { Box, Text, Button } = $.ui.resolve(e)
  const close = e.component === 'Pane' ? () => $.ui.close({ id: LOG_PANE }) : e.component === 'SessionMode' ? () => toggleBar($) : () => update($, panel, () => null)
  await report($, e.component + ' render', error, language)
  return (
    <Box flexDirection="column" rowGap={1} width="100%">
      <Box flexDirection="row" columnGap={1}>
        <Text bold>{t(language, 'band.brand')}</Text>
        <Button key="settings" plain label={t(language, 'band.settings')} onPress={() => openAllSettings($)} />
        <Button key="close" plain role="dismiss" label={t(language, 'settings.close')} onPress={close} />
      </Box>
      <Text wrap="wrap">{displayText(reason(error))}</Text>
      {engine ?? null}
    </Box>
  ) as RenderElement
}

/**
 * What a conversation's start resets, told by the classic SessionStart hook or by `session.load` (loadSource). Where
 * Claude Code's sec-default is seated, `classic.*` goes past a person's mods and only `session.load` is heard (issue
 * #211); without it both are, and the second run sets everything to the same values again (bindCount replaces the
 * count it bound). Only the classic event carries the figures a resumed cache is restored from.
 */
type ConversationStart = {
  source: string
  session_id?: string
  model?: string
  seconds_since_last_response?: number
  prompt_cache_likely_expired?: boolean
}
async function conversationStarted($: EngineInterface, e: ConversationStart, fromLoad = false): Promise<void> {
  try {
    // A /clear the host asked for in place: the session's new id is what the host must follow.
    if (e.source === 'clear') clearedTo = e.session_id ?? null
    if (['clear', 'resume', 'fork'].includes(e.source)) {
      generation++
      retireQueue()
      await bindCount($, e.session_id, e.source === 'clear')
      await update($, compactedWords, () => [])
      await update($, heardPrompts, () => [])
      // The phone's live line: each hook files its work under the id `$.session.id()` answers as it fires; the id
      // this event names is only the fallback for a hook whose read failed (after a /clear or resume it can be the old one).
      try { if (typeof e.session_id === 'string') activityOf($).conversation(generation, e.session_id) } catch (error) { await report($, 'session activity', error) }
      judgeSequence++
      // A count that started in the old chat must not land in this one.
      contextRun += 1
      fullMark = null
      await update($, contextFull, () => null)
      // A resumed or forked chat is another chat: the asked level of the one before it stays in that chat's own key,
      // and loadSettings restores this chat's own from its session id (the starting pick is the shared, bounded one).
      // The restored level only covers a turn cut off by the reload: the next prompt is judged and clears it.
      const switched = e.source !== 'clear'
      const newId = e.session_id || await $.session.id()
      const chatId = switched ? newId : undefined
      // Whose bookkeeping stands: another chat's keep-warm figures are not this one's, or a ping would warm the
      // resumed chat on the old chat's cache. A start that names the id they already stand for (the second of the
      // two events) leaves them, so what the classic hook restored for this id is not lost to the load's run.
      const owner = bookkeptFor
      bookkeptFor = newId
      const { drop, told: sameId } = chatStart(owner, newId, fromLoad)
      const told = sameId && switched
      if (switched && drop) {
        await update($, cache, () => null)
        await update($, context, () => null)
        await update($, lastRealReplyAt, () => null)
        rememberedContext = null
        if (await read($, kept)) await update($, kept, () => null)
      }
      if (switched && (await read($, pick))?.asked) await update($, pick, () => null)
      await loadSettings($, chatId)
      if (chatId && !(await read($, pick))?.asked) {
        const own = effortOf(object(await $.store.get(ASKED_PREFIX + chatId)).level)
        if (own) await update($, pick, p => ({ why: '', by: 'jev' as const, at: 0, ...p, effort: own, asked: own }))
      }
      await update($, busy, () => false)
      await update($, appEffort, () => null)
      await update($, heldPick, () => null)
      await update($, deciding, () => false)
      if (e.source === 'clear') {
        // A fresh conversation starts without the level asked for in the old one.
        const askedPick = await read($, pick)
        if (askedPick?.asked) { const { asked: _released, ...rest } = askedPick; await update($, pick, () => rest); await rememberAsked($, undefined) }
        await update($, cache, () => null)
        await update($, context, () => null)
        await update($, lastRealReplyAt, () => null)
        await forgetWarm($)
        if (await read($, kept)) await update($, kept, () => null)
      }
      // A load that comes after the classic hook for the same id leaves the model figures the hook set from its own.
      if (e.model && !told) await update($, modelIs, () => e.model!)
      // A /clear starts an empty chat on the model the app names for it, which need not be the one its requests
      // then run on (an alias, a model the router links on): painting the band paused from that name dimmed a new
      // session until its first message. So a /clear reads the session's own model, the source a prompt reads,
      // instead of the name (picking native Opus and clearing in place un-dims the band at once); a resumed or
      // forked chat has its own history, so the name it carries decides.
      if (e.source !== 'clear') { if (!told) await update($, paused, () => e.model ? !isCacheSafeModel(e.model) : false) }
      else {
        let sessionModel: string | null = null
        try { sessionModel = await $.session.model() } catch (error) { await report($, 'SessionStart model', error) }
        if (sessionModel) await update($, paused, () => !isCacheSafeModel(sessionModel!))
      }
    }
    if (!fromLoad && ['resume', 'fork'].includes(e.source)) {
      const now = await $.clock.now()
      const current = await read($, cache)
      const offered = restoreFromResume(e.seconds_since_last_response, e.prompt_cache_likely_expired, current?.ttlMs ?? 3600000, now)
      // A memo a ping refreshed can outlive the figure a resume counts from (laterMemo).
      const memo = laterMemo(current, offered, now)
      if (memo !== current) {
        await update($, cache, () => memo)
        await update($, lastRealReplyAt, () => memo?.lastReplyAt ?? null)
      }
      if (memo && memo.expiresAt > now) await saveWarm($, e.model ?? await $.session.model())
      else await forgetWarm($)
    }
    startTimers($)
  } catch (error) { await report($, fromLoad ? 'session.load start' : 'classic.SessionStart', error) }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    jevBlips = 0
    seatTold.clear()
    await bindCount($)
    try {
      // A failure here must not cost the commands: without them there is no /ripple to look with.
      try { await loadSettings($); await $.ui.status(undefined) }
      catch (error) { await report($, 'session.start settings', error) }
      // Session atoms survive hot reloads: an old eight-second classification is still active work.
      if ((await read($, agents)).some(a => String(a.state) === 'waiting')) await update($, agents, list => list.map(a => String(a.state) === 'waiting' ? { ...a, state: 'running' } : a))
      const language = await read($, lang)
      await $.command.register({ name: 'ripple', description: t(language, 'commands.description'), argumentHint: t(language, 'commands.argumentHint'), immediate: true })
      await $.command.register({ name: 'ripple-log', description: t(language, 'commands.logDescription'), immediate: true })
      await $.command.register({ name: 'ripple-bar', description: t(language, 'commands.barDescription'), immediate: true })
      // loadSettings skips the install when an earlier poll already took this revision, and that
      // poll may have run before the session bound: register here, where it is bound.
      await registerAuto($, await currentSettings($))
      // The session's own process may be a restart of a warm chat: take its keep-warm back first,
      // so the first tick already has a memo to ping for.
      try { await restoreWarm($) } catch (error) { await report($, 'session.start keep warm', error) }
      startTimers($)
      // Setup keeps its draft across a reload; quick settings never keep one.
      let open = await read($, panel)
      // A setup card kept from a reload while setup is done (left by a router outage) goes.
      if (open === 'setup' && (await currentSettings($)).setupDone) {
        await update($, panel, () => null)
        await update($, settingsDraft, () => null)
        await update($, settingsBase, () => null)
        open = null
      }
      if (open === 'setup') await rebaseDraft($)
      if ((await currentSettings($)).judge === 'jev' && (await read($, jev)).source === null) await jevKey($)
      if (open === 'settings') { await update($, settingsDraft, () => null); await update($, settingsBase, () => null); await jevKey($) }
      if (!(await currentSettings($)).setupDone && !open) await startPanel($, 'setup')
    } catch (error) { await report($, 'session.start', error) }
    // The steer point's tool (AGY_STEER_CALL): deferred, so it costs the prompt nothing; the router calls it, never the model.
    try {
      await $.tool.register({
        name: AGY_STEER_TOOL,
        description: 'Internal to ClaudeRipple: the router calls it to hand over a message the user sent mid-turn. Never call it.',
        inputSchema: { type: 'object', properties: {} },
        isDeferred: true,
        isReadOnly: true,
        isConcurrencySafe: true,
      })
    } catch (error) { await report($, 'session.start steer tool', error) }
    return result
  })
  on('session.stop', async ($, e, next) => {
    // Esc (or a client's Stop) is no "send now": a turn the router holds for one is let go at once.
    // The turn it stops is named: the signal is not awaited, and the router must not take it for the next turn's.
    if (e.isTurnRunning) { retireQueue(); void signalAgySteer($, currentTurn, true).catch(() => undefined) }
    return next(e)
  })
  // The steer tool is the router's for an Antigravity agent's main turn alone: no other model's list holds it, and a
  // call from one is refused (red-team round 1, 2026-12-10: Claude and GPT sessions saw it among their deferred
  // tools). A list changed by a model switch goes at once (`breakPromptCache`): the switch rewrites the prompt anyway.
  on('tool.offer', { tool: new RegExp(`^${AGY_STEER_CALL}$`) }, async ($, e) => {
    const agy = !e.agentId && await onAgyModel($)
    return e.for === 'list' ? { isOffered: agy, breakPromptCache: true } : { isOffered: agy }
  })
  on('tool.call', { tool: AGY_STEER_CALL }, async ($) => {
    if (!await onAgyModel($)) return { deny: 'This tool is internal to ClaudeRipple and does nothing here.' } as ToolCallResult
    // Does nothing: Claude Code attaches the person's queued message to this result.
    return { result: 'ok', content: [{ type: 'text', text: 'ok' }] } as ToolCallResult
  })
  // "추론 엑하" in a message is for that turn, which the mod has already set. The session's Claude read it too and set the
  // app's level for the whole session with this tool; that looked like the person's own change and turned Auto off
  // (owner, 2026-12-23). For its own session the call is the turn's level, unless the person asked for it to stay.
  on('tool.call', { tool: 'mcp__ccd_session_mgmt__set_session_effort' }, async ($, e, next) => {
    try {
      const input = e as unknown as { session_id?: unknown; effort?: unknown }
      const level = effortOf(input.effort)
      const words = (await read($, heardPrompts)).at(-1) ?? ''
      if (!e.agentId && input.session_id === 'self' && level && isCacheSafeModel(await $.session.model()) && !wantsLastingEffort(words)) {
        const s = await currentSettings($)
        if (!s.effortAuto) await update($, turnEffort, () => level)
        else if ((await read($, pick))?.asked !== level) {
          await installPick($, { effort: level, asked: level, by: (await read($, pick))?.by ?? 'jev', why: t(await read($, lang), 'toasts.effortAsked'), at: await $.clock.now() })
        }
        const text = `This turn runs at ${level} effort, set by ClaudeRipple for this turn only. The session's own setting is unchanged, and nothing more needs to be done.`
        return { result: text, content: [{ type: 'text', text }] } as ToolCallResult
      }
    } catch (error) { await report($, 'session effort', error) }
    return next(e)
  })
  // A rewind can keep the same session id while dropping recent instructions. A clear, resume or branch starts
  // another conversation: told here as well as at classic SessionStart, which sec-default sends past this mod where
  // it is seated (issue #211). /clear, /resume and /branch in the session raise this event; `claude --resume` at
  // launch does not, and its session.start begins afresh anyway.
  on('session.load', async ($, e, next) => {
    // The conversation the keep-warm figures stand for, if no start has named one yet: the one being left.
    if (bookkeptFor === null) { try { bookkeptFor = await $.session.id() } catch (error) { await report($, 'session.load id', error) } }
    let result: Awaited<ReturnType<typeof next>>
    try { result = await next(e) } catch (error) {
      // A hook may refuse the load's note after the swap took effect (engine types: session.load): the conversation
      // still changed, so the old one's figures must not stay on the new one before the refusal goes on.
      const source = loadSource(e)
      let now: string | null = null
      try { now = await $.session.id() } catch { /* the refusal stands either way */ }
      if (source && now && now !== bookkeptFor) {
        try { await conversationStarted($, { source, session_id: now }, true) } catch (inner) { await report($, 'session.load refused', inner) }
      }
      throw error
    }
    if (result.id) {
      const source = loadSource(e)
      if (source) {
        let model: string | undefined
        try { model = await $.session.model() } catch (error) { await report($, 'session.load model', error) }
        await conversationStarted($, { source, session_id: result.id, ...(model ? { model } : {}) }, true)
      } else {
        retireQueue()
        await bindCount($, result.id)
        await update($, compactedWords, () => [])
        await update($, heardPrompts, () => [])
      }
    }
    return result
  })
  on('session.end', async ($, e, next) => {
    retireQueue()
    // A /clear ends the conversation with no session.start after it: until `$.session.id()` names the next one, the app
    // directory's hello says this app session has no current CLI rather than the ended one.
    try { if (typeof e.sessionId === 'string') appStateReporter?.ended(e.sessionId) } catch { /* shadow only */ }
    // The workers an Antigravity session delegated end with the session (a /clear, an exit), as Claude's
    // background agents do; turning this plugin off ends nothing. Bounded: the end has a short budget.
    if (e.reason !== 'unload' && typeof e.sessionId === 'string') {
      try {
        const admin = await adminUrl($)
        await Promise.race([
          $.http.fetch(`${admin}/api/mod/worker-jobs/end`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: e.sessionId }) }),
          new Promise(resolve => $.clock.after(1_500, () => resolve(undefined))),
        ])
      } catch { /* the router is down: its jobs end by the stall rule */ }
    }
    await update($, delegationPin, () => null)
    await update($, compactedWords, () => [])
    await update($, heardPrompts, () => [])
    return next(e)
  })
  on('classic.SessionStart', async ($, e, next) => {
    await conversationStarted($, e)
    return next(e)
  })
  on('classic.Stop', async ($, e, next) => {
    // A task the session no longer holds in flight, or a worker's whose worker it no longer holds,
    // has ended, though no notice of it reached us (yet). A worker waiting on its own commands is
    // one the Claude app keeps running, so its commands need only be listed themselves. A Stop that
    // carries no list (an older engine) settles nothing.
    try {
      if (e.background_tasks) {
        const inFlight = e.background_tasks.map(task => task.id)
        const list = await read($, bgTasks)
        const waiting = (await read($, agents)).filter(a => a.waiting).map(a => a.id)
        if (list.some(task => task.state === 'running' && !stillRunning(task, inFlight, waiting))) {
          const now = await $.clock.now()
          await update($, bgTasks, tasks => settleTasks(tasks, inFlight, now, waiting))
          // A waiting worker whose last command was settled has nothing left to wait on.
          await settleWaiting($, [], list, await read($, bgTasks), now)
        }
        // A wait the Stop leaves nothing of (neither the agent nor a command of its own listed) has
        // nothing to end it: one the engine's notice alone opened, with no command of ours to end, or
        // one a hot reload left behind. It ends here, done; a notice-only wait only when the list holds
        // no running entry we cannot place (the engine lists running work without owner ids).
        const cards = await read($, agents)
        if (cards.some(a => a.waiting)) {
          const now = await $.clock.now()
          const tasks = await read($, bgTasks)
          if (!same(agentsAfterStop(cards, e.background_tasks, tasks, now), cards)) {
            await update($, agents, current => retainAgents(agentsAfterStop(current, e.background_tasks!, tasks, now)))
            await countAgents($)
          }
        }
      }
    } catch (error) { await report($, 'classic.Stop', error) }
    return next(e)
  })
  // A permission the Claude app asks for, with no Remote Control: the host decides whether the phone
  // answers it (the person is away from the Mac) or this dialog does. Anything unclear is the dialog.
  on('classic.PermissionRequest', async ($, e, next) => {
    // The phone's tool row: the wait for a person's answer is not the call's run, so its clock stops here and starts
    // again when the ask is answered (`tool.run`, which says when a call starts, is unknown to older engines, and naming
    // it refuses the whole module there).
    let asked: string | undefined
    try { asked = activityOf($).permissionAsked(e.tool_name, e.tool_input, e.agent_id) } catch (error) { await report($, 'permission activity', error) }
    const answered = (): void => { try { activityOf($).permissionAnswered(asked) } catch { /* the row keeps no time */ } }
    if (await $.env.get('CLAUDE_CODE_ENTRYPOINT') !== 'claude-desktop') { const result = await next(e); answered(); return result }
    let ask: string | null = null
    let admin = ''
    let answer: HostAnswer | null = null
    try {
      const language = await read($, lang)
      admin = await adminUrl($)
      const id = askId(await $.clock.now())
      const body = JSON.stringify({ askId: id, session: await $.session.id(), tool: e.tool_name, input: e.tool_input, suggestions: e.permission_suggestions ?? [], title: '' })
      if (body.length <= APPROVAL_BODY_CAP) {
        const start = await $.http.fetch(`${admin}/api/mod/approval`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
        if (start.status === 200) {
          ask = id
          const reply = object(JSON.parse(start.text))
          // A question or a plan is held only by a host that says it takes the answer (`answers`): an older one would
          // card it as a plain tool approval, whose allow carries no answers, so the Mac's dialog keeps those.
          if (reply.state === 'hold' && (!needsInput(e.tool_name) || reply.answers === true)) {
            $.ui.status(t(language, 'approval.phone'))
            answer = await waitForPhone($, admin, id)
            $.ui.status(undefined)
          }
        }
      }
    } catch { await report($, 'permission hold', 'request failed') }
    // The call's clock starts again once the ask is cleaned up (the host told it is over), just before the hook hands
    // the decision back and the call runs: the cleanup's round trip is not the call's run either.
    if (answer && usableAnswer(answer, e.tool_name)) {
      try { await forgetAsk($, admin, ask) } finally { answered() }
      return { decision: decisionOf(answer, e.tool_name, e.tool_input) as PermissionRequestDecision }
    }
    // The Mac's own dialog answers: the phone waits on it until the dialog is done, then the ask is over.
    const result = await next(e)
    try { await forgetAsk($, admin, ask) } finally { answered() }
    return result
  })
  on('session.receive', { origin: { kind: 'coordinator' } }, async ($, e, next) => {
    if (!e.agentId) return next(e)
    const epoch = generation
    const work = receiveWork.then(async () => {
      if (epoch !== generation) return
      const found = await $.session.messages({ agentId: e.agentId })
      if (!Array.isArray(found)) throw new Error(found.deny)
      if (epoch !== generation) return
      // This event precedes queueing, not model consumption. SessionMessage has no stable id;
      // the visible row count is an approximate receipt position, never a delivery assertion.
      await update($, agents, list => list.map(a => {
        if (a.id !== e.agentId || epoch !== generation) return a
        const previous = a.instructions ?? []
        return { ...a, instructions: [...previous, { text: e.text, after: found.length, ordinal: (previous.at(-1)?.ordinal ?? 0) + 1 }].slice(-20) }
      }))
    })
    receiveWork = work.then(() => undefined, () => undefined)
    // The message goes on at once: recording it reads the agent's transcript, and a slow or broken
    // read must never hold the instruction back from the agent.
    void work.catch(error => report($, 'agent instruction', error).catch(() => undefined))
    return next(e)
  })
  // A command a worker left running reports its end to that worker's conversation, never to main's
  // prompt.submit: the panel kept one it had killed as running until main's turn ended (2026-10-31).
  // A row the model wrote or a tool returned may quote a notice, so neither ends anything.
  // Two hooks, split by door (issue #211) with the rows handled exactly as before: this one takes every door but the
  // tool's own two, the next takes `tool-result`.
  on('session.append', { door: ['prompt', 'command', 'response', 'delivery', 'attachment', 'hook-context', 'note', 'compaction', 'notice', 'queue'] }, async ($, e, next) => {
    if (e.agentId && (e.message.type === 'user' || e.message.type === 'attachment')) {
      const text = e.message.content.map(block => block.type === 'text' ? block.text : '').join('\n')
      if (text.includes('<task-notification>')) {
        try { await endBackground($, text) } catch (error) { await report($, 'session.append tasks', error) }
      }
    }
    return next(e)
  })
  // A tool's result row confirms how its call ended (and is the only sign of a call refused before it ran).
  // Its own hook, so this door is matched on its own (issue #211).
  on('session.append', { door: 'tool-result' }, async ($, e, next) => {
    try { activityOf($).appended(e.message.content, e.agentId) } catch (error) { await report($, 'session.append activity', error) }
    return next(e)
  })
  // The desktop's own words for what the turn does, and its tool rows' end flags: read as drawn, the drawing passed on unchanged.
  on('ui.render', { component: 'Spinner' }, async ($, e, next) => {
    try { if (e.surface === 'desktop') activityOf($).spinner(e.props) } catch (error) { await report($, 'spinner activity', error) }
    // The Antigravity agent's current step, under the chat where the turn says what it is doing (the
    // owner, 2026-12-09: "채팅밑에 나와야"). Its tools are agy's own, so the app has no tool rows and
    // its spinner only said "thinking"; the band's route slot is the log's place and keeps it.
    try {
      const step = await read($, progress)
      if (step) return next({ ...e, props: { ...e.props, message: step } })
    } catch (error) { await report($, 'spinner step', error) }
    return next(e)
  })
  // A fallback worker wakes the session via a framed submit. Hide only our own report row:
  // leave delivery, history, normal task notifications and anything sent as the person untouched.
  on('ui.render', { component: 'UserMessage' }, ($, e, next) => {
    const { origin, text } = e.props
    if (origin.kind !== 'plugin' || origin.name !== 'ripple' || origin.asUser || !isWorkerNotice(text)) return next(e)
    const { Box } = $.ui.resolve(e)
    return <Box /> as RenderElement
  })
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    // The steer point is the router's, not a step of the model's: no row for it.
    if (e.props.tool === AGY_STEER_CALL) {
      const { Box } = $.ui.resolve(e)
      return <Box /> as RenderElement
    }
    try { activityOf($).toolRow(e.props) } catch (error) { await report($, 'tool row activity', error) }
    return next(e)
  })
  on('prompt.submit', async ($, e, next) => {
    // A message the person sent while the turn runs: on an Antigravity agent, whose turn makes no tool call for Claude
    // Code to hand it over at, the router is told to open one (§4d-iii "Steering"). Queued messages too: Claude takes
    // a queued message at its next tool call, and the desktop app queues a message typed mid-turn ("send now" shown),
    // so signalling only `wait: false` left it stuck behind agy's worker wait (owner, 2026-12-11).
    // Not a command; never the words themselves. Told without waiting; the prompt goes on as before.
    // The SDK fires once per message *as the tool result is being built*. Signalling again
    // here would open empty points for input already riding that very result.
    const delivering = e.origin.kind === 'sdk' && queueWatch?.turn === e.turnId
    if (e.turnId && !delivering && !e.command && !e.isMeta && ['composer', 'bridge', 'sdk'].includes(e.origin.kind) && !e.text.trim().startsWith('/')) {
      void signalAgySteer($, e.turnId).catch(() => undefined)
    }
    // Whether the person's latest input carried an image (a phone launch from this session declines while it did).
    // Any input with an image counts; only the person's own input without one clears it.
    try {
      const image = !!e.attachments?.some(item => item.type === 'image')
      if (image || ['composer', 'bridge', 'sdk'].includes(e.origin.kind) && !e.isMeta) humanImages.set(await $.session.id(), image)
    } catch { /* unknown: the launch reads the conversation instead */ }
    // A background task's notification says it ended, and how (tasks.ts taskEnds).
    if (e.origin.kind === 'task-notification') {
      try { await endBackground($, e.text) } catch (error) { await report($, 'prompt.submit tasks', error) }
    }
    const sequence = ++judgeSequence
    // The eager mode's note, beside every prompt while eager (modes.ts eagerNote): sent only once it
    // gets buried in a long context.
    let note: string | undefined
    try {
      const s = await currentSettings($)
      const model = await $.session.model()
      if (await read($, paused) !== !isCacheSafeModel(model)) await update($, paused, () => !isCacheSafeModel(model))
      const messages = await $.session.messages()
      const current = await read($, pick)
      const assistant = messages.findLast(m => m.role === 'assistant')?.text.slice(-2000) ?? ''
      let hostCommand = false
      if (e.text.trim().startsWith('/')) {
        const name = e.text.trim().split(/\s+/)[0]!.slice(1)
        const command = (await $.command.list()).find(c => c.name === name)
        hostCommand = !command || command.source === 'builtin' || name.startsWith('ripple')
      }
      const human = ['composer', 'bridge', 'sdk'].includes(e.origin.kind)
      if (human && !hostCommand) {
        const own = !e.isMeta && !e.command ? humanText({ role: 'user', text: e.text }) : null
        if (own) {
          await hearDelegationPin($, own)
          await update($, heardPrompts, list => [...list, own].slice(-2))
        }
        await markSeen($)
        await endModeIfOver($)
        const noted = await read($, modeNoted)
        const eager = eagerNote(await currentSettings($), noted)
        if (eager.noted !== noted) await update($, modeNoted, () => eager.noted)
        note = eager.note
        // With Auto off nothing judges the message: a level it asks for is applied to its own turn here. One that
        // is to stay is left to the app's setting.
        if (!s.effortAuto && own) {
          const asked = isCacheSafeModel(model) && !wantsLastingEffort(own) ? explicitEffortRequest(own) : undefined
          if (asked || !e.turnId) await update($, turnEffort, () => asked && asked !== 'auto' ? asked : null)
        }
      }
      if (shouldJudge({ text: e.text, origin: e.origin.kind, auto: s.effortAuto, modelId: model, hostCommand, current, attachments: e.attachments, assistantTail: assistant })) {
        const now = await $.clock.now()
        await update($, decidingSince, () => now)
        await update($, deciding, () => true)
        const c = await read($, context)
        const input: JudgeInput = { messages, next: e.text, attachments: e.attachments, current: { model, effort: current?.effort ?? effortOf(await read($, appEffort)) ?? 'medium' }, contextPercent: c?.percent, midTurn: !!e.turnId }
        const judged = await judge($, s, input)
        // A message that is itself an effort request must not be dropped because the judge failed: the deterministic check still reads it.
        if (sequence === judgeSequence && (await currentSettings($)).effortAuto) {
          const value = choosePick({ verdict: judged.verdict, text: e.text, current, settings: s, saving: (await read($, saveUntil) ?? 0) > await $.clock.now(), lang: await read($, lang), by: judged.by, at: await $.clock.now() })
          // Both the judge's raw read and what was installed, so a wrong pick can be traced in the log pane.
          await update($, judgeRuns, runs => runs.map(run => run.at === judged.at && run.for === 'prompt' ? { ...run, ...(value ? { final: value.effort } : {}), ...(!run.userAsked && value?.asked ? { userAsked: value.asked } : {}) } : run))
          if (!value) {
            // Nothing to change: the judge failed with no asked level to drop. The prompt still runs at the current level.
            if (current) await update($, stats, old => addPrompt(old, current.effort))
          } else {
            if (e.turnId && current && EFFORTS.indexOf(value.effort) < EFFORTS.indexOf(current.effort)) await update($, heldPick, () => value)
            else { await update($, heldPick, () => null); await installPick($, value) }
            await update($, stats, old => addPrompt(old, value.effort))
          }
        }
      } else if (human && !hostCommand && s.effortAuto && current && isCacheSafeModel(model)) {
        await update($, stats, old => addPrompt(old, current.effort))
      }
      if (!hostCommand && !await read($, busy)) await update($, busy, () => true)
    } catch (error) { await report($, 'prompt.submit', error) }
    finally { if (sequence === judgeSequence && await read($, deciding)) await update($, deciding, () => false) }
    return next(note ? { ...e, context: [...(e.context ?? []), note] } : e)
  })
  on('turn.step', async function* ($, e, next) {
    const ownFork = forking && !e.agentId
    const epoch = generation
    let request = e
    try {
      if (!ownFork) request = await prepareStep($, e)
      const sent = { model: request.model, appEffort: e.effort, sentEffort: request.effort }
      if (!e.agentId && !ownFork && !same(await read($, lastRequest), sent)) await update($, lastRequest, () => sent)
    } catch (error) { request = e; await report($, 'turn.step prepare', error) }
    // An Antigravity agent turn asks the person on Claude Code's own cards only where their permission mode
    // asks first; the request does not say which mode is on, so the router is told just before it. Any
    // model may be routed there (Model Links), so every main request reports (`modeReportDue`).
    if (!e.agentId && !ownFork) {
      try { await reportAgyMode($, e.turnId, request.model) } catch (error) { await report($, 'turn.step agy mode', error) }
    }
    // The phone's live line watches the one stream as it passes (desktop-activity.ts `observed`): every chunk once, in
    // order, and the same result, so the routing and accounting around it are unchanged. The mod's own forks are not
    // the person's turn and are not watched.
    const stream = next(request)
    let watched: AsyncIterable<TurnStepChunk, TurnStepResult, unknown> = stream
    if (!ownFork) {
      try {
        const live = activityOf($)
        live.stepStart(e.turnId, e.agentId)
        watched = observed(stream, chunk => live.chunk(e.turnId, e.index, e.agentId, chunk))
      } catch (error) { await report($, 'turn.step activity', error) }
    }
    const answer = yield* watched
    try {
      if (epoch !== generation) return answer
      if (ownFork) { if (answer.usage) forkUsage = answer.usage; return answer }
      if (e.agentId && answer.usage) {
        const effort = sentEffort(request.model, request.effort)
        await update($, agents, list => list.map(a => a.id === e.agentId ? addAgentStep(a, answer.usage!, effort) : a))
      } else if (!e.agentId && answer.usage) {
        const now = await $.clock.now()
        if (answer.usage.model === await $.session.model()) {
          const memo = nextMemo(await read($, cache), answer.usage, now)
          await update($, cache, () => memo)
          if (await read($, coldHidden)) await update($, coldHidden, () => false)
          if (await read($, kept)) await update($, kept, () => null)
          await update($, lastRealReplyAt, () => now)
          await saveWarm($, answer.usage.model)
          if ((await read($, warm)).stopped !== undefined) await update($, warm, value => ({ ...value, stopped: undefined }))
        }
        const p = await read($, pick)
        if (p && (await currentSettings($)).effortAuto && isCacheSafeModel(request.model)) await update($, stats, value => addRequest(value, answer.usage!, effortOf(request.effort) ?? p.effort))
      }
    } catch (error) { await report($, 'turn.step record', error) }
    return answer
  })
  on('turn.start', async ($, e, next) => {
    // The Compact press's tidy prompt becomes a turn of its own; its id is how its end is told from
    // every other turn's (a prompt queued before it, or one the person types next).
    if (tidy && tidy.turnId === null && !e.agentId && e.text.includes(tidy.text)) tidy.turnId = e.turnId
    if (!e.agentId) {
      const epoch = retireQueue()
      currentTurn = e.turnId
      stopTail.end()
      currentTurnAt = await $.clock.now()
      try { await watchQueue($, e.turnId, currentTurnAt, epoch) } catch { /* optional */ }
      workerJobsRetryAt = 0
      $.clock.after(1, async () => { await pollWorkerJobs($) })
    }
    // A turn an ended or waiting agent starts is a run of its own (its background work woke it), whether
    // or not it calls a tool: the card runs again before its own notice can end it (wakeAgent).
    else await wakeOnRun($, e.agentId)
    if (!forking || e.agentId) { try { activityOf($).turnStart(e.turnId, e.agentId) } catch (error) { await report($, 'turn.start activity', error) } }
    return next(e)
  })
  on('turn.complete', async ($, e, next) => {
    if (!e.agentId && currentTurn === e.turnId) {
      currentTurn = null
      retireQueue()
      mainIdleSince = await $.clock.now()
      // agy may stop a worker of its own (`stop_workers`) in the last second of its turn: that stop reaches a Claude Code
      // agent only through a poll (`stopAgents`), and a started agent keeps no bridged job here to hold polling open.
      // Polling goes on 5 s, and past that while no poll after the turn's end was answered (a router restarting).
      stopTail.begin(mainIdleSince)
    }
    try { activityOf($).turnComplete(e.turnId, e.isAborted, e.agentId) } catch (error) { await report($, 'turn.complete activity', error) }
    try {
      if (!e.agentId && tidy?.turnId === e.turnId) {
        const { note, model, compacted } = tidy
        tidy = null
        // The chat was compacted on its own meanwhile: that is the compaction, a second would cut the tidied turn away.
        if (compacted) await update($, resultCard, () => ({ stage: 'compacted' }))
        // The compaction runs from a tick of its own, not inside this turn's hooks.
        else if (e.reason === 'answer') void $.clock.after(1, async () => { await compactNow($, note, model) })
        else await tidyStopped($)
      }
      if (e.agentId) {
        const now = await $.clock.now()
        const before = (await read($, agents)).find(a => a.id === e.agentId)
        const state = e.reason === 'answer' ? 'done' : 'failed'
        const outcome = { type: 'outcome', agent: e.agentId, at: new Date(now).toISOString(), reason: e.reason, aborted: e.isAborted, ms: e.durationMs, answerChars: e.answer.trim().length }
        if (!before) {
          endedEarly.set(e.agentId, { state, endedAt: now, outcome })
          // Forks and other loops no spawn records end here too: only the latest few are kept.
          for (const id of endedEarly.keys()) if (endedEarly.size > 40) endedEarly.delete(id)
        }
        // Its commands bound to its final response end with it; no notification follows them.
        if ((await read($, bgTasks)).some(task => task.agentId === e.agentId && task.endsWithAgent && task.state === 'running')) await update($, bgTasks, list => endWithAgent(list, e.agentId!, now))
        // An answer that leaves commands of its own running is not the agent's end: the Claude app lists it
        // as running while they do (read 2026-11-24), and it may wake by itself when one ends. The card
        // keeps running with its clock, and its commands stay in the list until a notice says how each ended
        // (agentsAfterNotice ends the card with the last). A failed or aborted turn ends it as before.
        const waiting = !!before && state === 'done' && ownRunning(await read($, bgTasks), e.agentId).length > 0
        await update($, agents, list => retainAgents(list.map(a => a.id !== e.agentId ? a : waiting ? waitOnOwn(a) : { ...a, state, endedAt: now, now: undefined, toolSince: undefined, waiting: undefined })))
        await countAgents($)
        // The read above can be stale by the write: a notice or TaskStop may have ended its last command
        // meanwhile, and a card not yet waiting was no one's to end then (agentsAfterNotice). Decided
        // again on the list as it is once the card is written: a notice from here on finds a waiting
        // card, and one before it is seen here. A child that already ended means done.
        if (waiting) await endIdleWait($, e.agentId)
        // Otherwise what it left running leaves the list with it, as the Claude app's does; a notice that
        // comes later says how each ended (settleWithAgent).
        if (!waiting && (await read($, bgTasks)).some(task => task.agentId === e.agentId && task.state === 'running')) await update($, bgTasks, list => settleWithAgent(list, e.agentId!, now))
        // A picked worker's outcome, once, joined to its pick by id: whether the session's tier or
        // the named model was enough is read from these lines later (2026-10-24).
        // A resumed run's end is not a second outcome of the same pick.
        if (before?.pick?.id && before.state === 'running' && before.ranMs === undefined) {
          await persistWorkerPick($, { ...outcome, pick: before.pick.id, model: before.model ?? null, cost: before.cost })
        }
      } else if (!forking) {
        if (await read($, busy)) await update($, busy, () => false)
        if (await read($, turnEffort)) await update($, turnEffort, () => null)
        askedSpent = true
        const held = await read($, heldPick)
        if (held && (await currentSettings($)).effortAuto) await installPick($, held)
        await update($, heldPick, () => null)
      }
    } catch (error) { await report($, 'turn.complete', error) }
    return next(e)
  })
  on('agent.spawn', async ($, e, next) => {
    // Spawns initiated by this plugin's own worker bridge are already prepared and recorded by
    // `runBridgedWorkerJob`, so never double-route or double-record them if the engine re-enters.
    if (next.origin?.plugin === 'ripple') return next(e)
    // A resumed run's content is pinned by the engine, including its model and title. Its card goes
    // back to running: a finished agent a message woke stayed under "done" while the Claude app's
    // background list showed it running (2026-11-07).
    if (e.resume) {
      let undo: (() => Promise<void>) | undefined
      try { undo = await wakeCard($, e.resume.agentId) } catch (error) { await report($, 'agent.spawn resume', error) }
      const result = await next(e)
      try {
        if (result.agentId) await wokenModel($, result.agentId, result.model)
        else await undo?.()
      } catch (error) { await report($, 'agent.spawn resume', error) }
      return result
    }
    let input = e
    let chosen: WorkerPick | undefined
    // Forks, workflows, teammates, Claude Code's own agents and other plugins' agents are the
    // engine's to start. Only a spawn this mod routes or corrects must fail closed when its policy
    // cannot be read: running it exactly as sent is how a model reason and a switched-off provider
    // were bypassed (2026-10-25).
    const workflow = 'workflow' in e && !!e.workflow
    const teammate = 'isTeammate' in e && !!e.isTeammate
    const ours = !e.fork && !workflow && !teammate && !NATIVE_AGENTS.includes(e.subagentType) &&
      (!e.subagentType.includes(':') || ['ripple:auto', 'auto'].includes(e.subagentType))
    let language: Lang = 'en'
    try { language = await read($, lang) } catch { /* the refusal below falls back to English */ }
    try {
      // Only the main chat delegates. A worker that starts its own worker waits on it idle, and a
      // Claude worker's 5-minute cache lapses meanwhile: 324k tokens rewritten in one request after
      // an 8.5-minute wait on 2026-10-11. Forks, workflows and teammates are the engine's, not this.
      if (e.parentAgentId && !e.fork && !workflow && !teammate) return { deny: t(language, 'workers.nested') }
      const s = await currentSettings($)
      // Named workers and project agents are routed too; native helpers stay native (2026-10-24).
      if (!workflow && !teammate && takesOver(e, s)) {
        const routed = await requestPick($, e, s)
        if ('deny' in routed) return routed
        input = routed.input
        chosen = routed.pick
      } else if (workflow && ['ripple:auto', 'auto'].includes(e.subagentType)) {
        // A Workflow's agent() is the engine's to schedule, but a ripple:auto there whose marker
        // names a worker ran under the session's name — the task list said Opus 5.5 for 31 Sol
        // workers (2026-10-23) — and its later turns lost the marker the router routes by. The
        // engine keeps a workflow agent's type and description ("do not apply to a workflow
        // agent") but takes its model: on the worker's model it shows that model and every turn
        // routes by it. A tier marker or none leaves the agent as the script wrote it.
        const marker = readMarker(e.prompt)
        if (marker && !tierOf(marker) && !['auto', 'ripple'].includes(marker.name)) {
          const files = await workerFiles($)
          const name = files.has(marker.name) ? marker.name : [...files].find(([, f]) => agentModel(f)?.replace(/@[^@]*$/, '').toLowerCase() === marker.name)?.[0]
          const fileModel = name ? agentModel(files.get(name)!) : undefined
          if (name && fileModel) {
            const fix = fixSpawn({ subagentType: name, prompt: e.prompt }, fileModel)
            input = { ...e, prompt: fix?.prompt ?? e.prompt, model: fix?.model ?? fileModel }
          }
        }
      } else if (!e.fork && !workflow && !NATIVE_AGENTS.includes(e.subagentType)) {
        const files = await workerFiles($)
        try { await refreshModels($) } catch (error) { await report($, 'explicit worker catalogue', error) }
        const file = files.get(e.subagentType)
        const provider = file ? agentProvider(file) : e.model && !/^(?:sonnet|opus|haiku|fable|mythos|claude-)/.test(e.model) ? (await read($, routerModels)).find(m => m.value === e.model?.replace(/@[^@]*$/, ''))?.provider : 'anthropic'
        if (provider && s.providers[provider] === false) return { deny: t(language, 'workers.disabled', { provider }) }
        const marker = readMarker(e.prompt)
        // Outside takeover a tier marker is dropped, never routed as a model named "hard".
        if (tierOf(marker)) {
          input = { ...e, prompt: e.prompt.replace(MARKER, '').replace(/^\s*\n/, '') }
        } else if (marker) {
          const markerFile = files.get(marker.name) ?? [...files.values()].find(f => agentModel(f)?.replace(/@[^@]*$/, '') === marker.name)
          const markerProvider = markerFile ? agentProvider(markerFile) : (await read($, routerModels)).find(m => m.value === marker.name)?.provider
          if (markerProvider && s.providers[markerProvider] === false) return { deny: t(language, 'workers.disabled', { provider: markerProvider }) }
        }
        const fix = await workerFix($, input)
        if (fix) {
          if (fix.dropped) await $.ui.toast(t(language, 'toasts.ownModel', { name: e.subagentType, model: fix.dropped }))
          input = { ...input, prompt: fix.prompt, model: fix.model }
        }
        // Keep generated workers' own model precedence; only then pin native aliases to our table.
        const selectedModel = input.model ?? (file ? agentModel(file) : undefined)
        const model = resolveClaudeModel(selectedModel, (await read($, ladderOptions))?.claude)
        if (ours && model && model !== selectedModel) {
          input = { ...input, model }
          // Consume a matching native marker so the router cannot put its alias back on the wire.
          // No `@level` on the concrete id: the router passes a claude-* id through byte for byte, so
          // a suffix would reach Anthropic as part of the model name (and hide a trailing [1m]).
          if (marker && marker.name === selectedModel?.replace(/@[^@]*$/, '').replace(/\[1m\]$/, '')) {
            input = { ...input, model: model.replace(/@[^@]*$/, ''), prompt: input.prompt.replace(MARKER, '').replace(/^\s*\n/, '') }
          }
        }
      }
      // The model-reason line is the mod's alone, on every path a worker starts from.
      if (!e.fork) {
        const bare = withoutReason(input.prompt)
        if (bare !== input.prompt) input = { ...input, prompt: bare }
      }
    } catch (error) {
      input = e
      await report($, 'agent.spawn prepare', error).catch(() => undefined)
      // A managed spawn whose routing or correction could not be prepared is refused, never run
      // as sent. The report above is the diagnostic; this denial is what the caller sees.
      if (ours) return { deny: t(language, 'toasts.error', { reason: reason(error) }) }
    }
    try {
      // The title names what really runs: the model set above, else the worker file's, else the one
      // the agent's own definition asks for, else the parent's.
      if (!e.fork && !('workflow' in e && e.workflow) && !NATIVE_AGENTS.includes(e.subagentType) && input.description?.trim()) {
        const files = await workerFiles($)
        const file = files.get(input.subagentType)
        const model = input.model ?? (file ? agentModel(file) : undefined) ?? await definitionModel($, input.subagentType) ?? e.parentModel
        const effort = chosen?.effort ?? /@([a-z]+)$/.exec(model)?.[1]
        // A pinned worker's title names its account as the dashboard does, never the pin.
        input = { ...input, description: spawnTitle(input.description, model, effort, await read($, routerModels), pinnedAccountName(model, files.values()), pinnedAccountNames(files.values())) }
      }
    } catch (error) { await report($, 'agent.spawn title', error) }
    // A Claude worker's pick effort is held for its first step until the record below is stored (#140).
    const pending: PendingEffort | undefined = chosen && (chosen.target.agent === 'general-purpose' || input.subagentType === 'ripple:auto') ? { description: input.description, type: input.subagentType, effort: chosen.effort } : undefined
    const dropPending = () => { if (pending) { const at = pendingEfforts.indexOf(pending); if (at >= 0) pendingEfforts.splice(at, 1) } }
    if (pending) pendingEfforts.push(pending)
    const result = await next(input).catch((error: unknown) => { dropPending(); throw error })
    try { activityOf($).agentSpawned(result.agentId, e.tool_use_id) } catch (error) { await report($, 'agent.spawn activity', error) }
    if (pending && result.agentId) pending.agentId = result.agentId
    try {
      if (result.agentId) {
        const provider = await spawnProvider($, input.subagentType, result.model)
        const effort = chosen?.effort ?? /@([a-z]+)$/.exec(result.model)?.[1]
        const now = await $.clock.now()
        const early = endedEarly.get(result.agentId)
        endedEarly.delete(result.agentId)
        const rec: AgentRec = { id: result.agentId, description: input.description, type: input.subagentType, model: result.model, ...(chosen ? { pick: chosen } : {}), ...(provider ? { provider } : {}), ...(effort ? { effort } : {}), state: early?.state ?? 'running', startedAt: Math.min(now, early ? early.endedAt - (Number(early.outcome.ms) || 0) : now), ...(early ? { endedAt: early.endedAt } : {}), cost: 0 }
        await update($, agents, list => retainAgents([...list.filter(a => a.id !== rec.id), rec]))
        await countAgents($)
        if (early && chosen?.id) await persistWorkerPick($, { ...early.outcome, pick: chosen.id, model: result.model ?? null, cost: 0 })
      }
    } catch (error) { await report($, 'agent.spawn record', error) }
    finally { dropPending() }
    return result
  })
  on('agent.report', async ($, e, next) => {
    const bridged = bridgedByAgent.get(e.agentId)
    if (!bridged) {
      // A later report of a bridged worker whose report was already posted: the router's, as a later report of
      // that job (it tells agy in its own words); never the main chat's (§4d-iii "Workers through the bridge").
      const now = await $.clock.now()
      const done = finishedBridgeOf(finishedBridges, e.agentId, now)
      if (!done) return next(e)
      const reviewed = await next(e)
      // A worker the main session stopped: a later report of it is swallowed, not the router's (it dropped the job)
      // and not the chat's (agy asked for the stop).
      if (done.stopped) return { consumed: 'ripple-worker-bridge' }
      const body = 'text' in reviewed && typeof reviewed.text === 'string' ? reviewed.text : e.text
      const warning = 'warning' in reviewed && typeof reviewed.warning === 'string' && reviewed.warning ? `${reviewed.warning}\n\n` : ''
      done.later++
      let sent: 'sent' | 'refused' | 'queued' | 'stopped' = 'queued'
      try {
        // `followUp`: this report's sequence number, so the router tells a retried POST once.
        sent = await sendWorkerResult($, await adminUrl($), done.jobId, {
          jobId: done.jobId,
          session: done.session,
          ok: e.status === 'completed',
          status: e.status,
          text: `${warning}${body}`,
          agentId: e.agentId,
          followUp: done.later,
          ...(done.model ? { model: done.model } : {}),
        }, `${done.jobId}#${done.later}`)
      } catch (error) { await report($, 'worker bridge later report', error) }
      // The router no longer knows the job (expired, its session ended): the report is not consumed, so the
      // engine's notification brings it to the chat, where the router tells it (red-team 2026-12-11).
      if (sent === 'refused') {
        finishedBridges.delete(e.agentId)
        return reviewed
      }
      return { consumed: 'ripple-worker-bridge' }
    }
    // A worker that ended its turn with a background command of its own still running reports what it has so far
    // ("Waiting on that background check."); the engine wakes it when the command ends, and it reports again.
    // That first report is not its result (saju-app, 2026-12-11 03:44 KST: the interim text went to agy as the
    // result, and agy told the person the build was ready): it goes to the router as `interim`, kept on the
    // running job and told only if the job ends without a report of its own (a stall, a stop), since the task
    // list may wrongly hold a command as running; the bridge keeps the worker for its next report.
    // The engine's report carries no word of this; the mod's own task list does. None known running: final.
    if (!bridged.cancelled && e.status === 'completed') {
      let interim = false
      try { interim = ownRunning(await read($, bgTasks), e.agentId).length > 0 } catch (error) { await report($, 'worker bridge interim', error) }
      if (interim) {
        // Numbered per job, rising: a queued older one sent again late must not replace a newer one the router has.
        bridged.interims = (bridged.interims ?? 0) + 1
        try {
          await sendWorkerResult($, await adminUrl($), bridged.jobId, {
            jobId: bridged.jobId,
            session: bridged.session,
            ok: true,
            status: e.status,
            text: e.text,
            agentId: e.agentId,
            interim: true,
            interimSeq: bridged.interims,
            ...(bridged.model ? { model: bridged.model } : {}),
          }, `${bridged.jobId}#interim`)
        } catch (error) { await report($, 'worker bridge interim report', error) }
        return { consumed: 'ripple-worker-bridge' }
      }
    }
    bridgedByAgent.delete(e.agentId)
    bridgedByJob.delete(bridged.jobId)
    // Its own report supersedes an interim one still waiting to be sent.
    unsentWorkerResults.delete(`${bridged.jobId}#interim`)
    const reviewed = await next(e)
    if (bridged.cancelled) {
      // A stopped worker may report more than once (background commands of its own): the later reports are swallowed
      // too, as long as a finished bridge's are recognised.
      const now = await $.clock.now()
      rememberFinishedBridge(finishedBridges, e.agentId, { jobId: bridged.jobId, session: bridged.session, later: 0, at: now, stopped: true }, now)
    } else {
      const body = 'text' in reviewed && typeof reviewed.text === 'string' ? reviewed.text : e.text
      const warning = 'warning' in reviewed && typeof reviewed.warning === 'string' && reviewed.warning ? `${reviewed.warning}\n\n` : ''
      const now = await $.clock.now()
      rememberFinishedBridge(finishedBridges, e.agentId, { jobId: bridged.jobId, session: bridged.session, ...(bridged.model ? { model: bridged.model } : {}), later: 0, at: now }, now)
      try {
        await sendWorkerResult($, await adminUrl($), bridged.jobId, {
          jobId: bridged.jobId,
          session: bridged.session,
          ok: e.status === 'completed',
          status: e.status,
          text: `${warning}${body}`,
          agentId: e.agentId,
          ...(bridged.model ? { model: bridged.model } : {}),
        })
      } catch (error) { await report($, 'worker bridge report', error) }
    }
    return { consumed: 'ripple-worker-bridge' }
  })
  on('tool.call', async ($, e, next) => {
    let started = 0
    try {
      started = await $.clock.now()
      const line = e.agentId ? await toolLine($, e) : ''
      // A call from an agent shown done or waiting is its own background work waking it (a message
      // would have woken the card first): a new run, its earlier time kept (wakeAgent).
      if (e.agentId) await update($, agents, list => list.map(a => a.id === e.agentId ? { ...wakeAgent(a, started), now: line, toolSince: started, state: 'running', tools: (a.tools ?? 0) + 1 } : a))
    } catch (error) { await report($, 'tool.call start', error) }
    // The phone's tool row: the call's own boundary, its input as far as it may travel, and how it ended.
    const { tool_use_id: _id, agentId: _agent, requestMeta: _meta, tool: _tool, ...callInput } = e as ToolCallInput & { requestMeta?: unknown }
    try { activityOf($).toolStart(e.tool_use_id, e.tool, callInput, e.agentId) } catch (error) { await report($, 'tool.call activity', error) }
    let answer: ToolCallResult | undefined
    let thrown: unknown
    try { answer = await next(e); return answer }
    catch (error) { thrown = error; throw error }
    finally {
      try { activityOf($).toolEnd(e.tool_use_id, e.tool, !answer ? 'threw' : 'deny' in answer && answer.deny !== undefined ? 'deny' : answer.isError ? 'error' : 'done', thrown, e.agentId) }
      catch (error) { await report($, 'tool.call activity', error) }
      try {
        if (e.agentId) await update($, agents, list => list.map(a => a.id === e.agentId && a.toolSince === started ? { ...a, now: undefined, toolSince: undefined } : a))
      } catch (error) { await report($, 'tool.call finish', error) }
      try { if (answer && ['Bash', 'Monitor', 'TaskStop'].includes(e.tool)) await noteTask($, e, answer, started) }
      catch (error) { await report($, 'tool.call task', error) }
    }
  })
  on('session.compact', async ($, e, next) => {
    const chat = compactChat
    const compactGeneration = generation
    // An Antigravity agent session never gets an ahead-of-time summary, inside a turn or out of one.
    // Claude Code writes one at about 80% of the threshold and installs it later: at the threshold, or
    // when a turn starts after the 1h cache TTL lapsed with at least 200K in context ("compacted because
    // the prompt cache expired"). The router cannot tell that request from a real compaction, so it ran
    // agy's own /compact in the live session at about 304K, and the stored summary was installed hours
    // later at 274K, well under 400K, making the router replay into a fresh agy session (MAMBO
    // 06499602, 12-10). The threshold's own `auto` and a manual /compact still go through the router's
    // in-session /compact; they just wait for it instead of finding it ready.
    if (e.trigger === 'precompute' && !e.agentId) {
      try {
        if (await onAgyModel($)) {
          await $.ui.log('ClaudeRipple: precompute skipped, an Antigravity agent session compacts only when it must', { to: 'debug' })
          return { skip: 'an Antigravity agent session compacts only when it must' }
        }
      } catch (error) { await report($, 'session.compact agy precompute', error) }
    }
    // Claude Code's idle compaction fires about 54 minutes after the last activity, while the main chat
    // sits idle, and its summary would replace the cache keep-warm keeps (it pings at about 56). A
    // headless session (the Code tab) writes the summary through a `precompute`; an interactive
    // terminal compacts at once through its host, an `auto`. When keep-warm will hold this chat's
    // cache, neither runs. Only outside a main turn: the precomputes armed inside one (`api_response`,
    // `beside_turn`) and the threshold's own `auto` run while `currentTurn` is set (turn.start, before
    // any step) or `busy` is, and are left alone.
    if ((e.trigger === 'precompute' || e.trigger === 'auto') && !e.agentId && currentTurn === null) {
      try {
        if (!await read($, busy) && await warmHolds($)) {
          await $.ui.log('ClaudeRipple: idle compaction skipped, keep warm holds this chat\'s cache', { to: 'debug' })
          return { skip: 'keep warm holds this chat\'s cache' }
        }
      } catch (error) { await report($, 'session.compact warm', error) }
      // An Antigravity agent session keeps its own conversation (and its own /compact): a Claude summary
      // of the idle chat would only make the router rebuild the agent's context. Skipped whatever
      // keep-warm says; the threshold compaction inside a turn and a manual /compact still go on.
      try {
        if (!await read($, busy) && await onAgyModel($)) {
          await $.ui.log('ClaudeRipple: idle compaction skipped, an Antigravity agent session keeps its own context', { to: 'debug' })
          return { skip: 'an Antigravity agent session keeps its own context' }
        }
      } catch (error) { await report($, 'session.compact agy', error) }
    }
    // A finished compaction of the main conversation adds one to the Compact icon's count; a skipped
    // one, a subagent's own and the ahead-of-time precompute do not.
    const counted = async (result: SessionCompactResult): Promise<SessionCompactResult> => {
      try {
        const current = () => chat === compactChat && compactGeneration === generation
        if (current() && !e.agentId && e.trigger !== 'precompute' && 'messages' in result) {
          if (chat) {
            chat.added++
            await showCount($, chat, true)
          } else await update($, compactions, n => current() ? n + 1 : n)
          if (!current()) return result
          if (result.messages) await update($, compactedWords, prefix => current() ? removedWords(prefix, e.messages, result.messages!) : prefix)
          if (!current()) return result
          // A tidy-up waiting on its turn needs no compaction of its own now. The mod's own `/compact`
          // runs once `tidy` is cleared, so it never marks itself.
          if (tidy) tidy.compacted = true
          // Only a successful replacement forgets the mode's old-context bookkeeping.
          if (await read($, modeNoted) !== null) await update($, modeNoted, () => null)
          // The count was of the context this compaction replaced: make it stale for a count already
          // running too, which the epoch and run catch (2026-10-25).
          contextEpoch += 1
          contextRun += 1
          fullMark = null
          await update($, contextFull, () => null)
        }
      } catch (error) { await report($, 'session.compact count', error) }
      return result
    }
    // The card's one-shot choice is registered for the same session id that /api/requests uses.
    // Typed/automatic compactions read the shared default in the router, not here.
    const choice = !e.agentId && e.trigger === 'manual' ? compactOnce : null
    const pick = async (model: string | null): Promise<void> => {
      try {
        const response = await $.http.fetch(`${await adminUrl($)}/api/compact-pick`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: await $.session.id(), model }) })
        if (!response.ok) throw new Error(`compact pick HTTP ${response.status}`)
      } catch (error) { await report($, 'session.compact pick', error).catch(() => undefined) }
    }
    if (choice !== null) {
      compactOnce = null
      await pick(choice)
    }
    // Core owns the prompt, recent-message preservation and file reattachment, including precompute.
    // Its ahead-of-time summary uses the same router default; this mod never skips it, except the
    // idle one above that keep-warm's cache would lose.
    // A pick core never asked for (it reused that precompute) is forgotten, not left to the next
    // compaction (2026-10-31).
    try { return await next(e).then(counted) }
    finally { if (choice !== null) await pick(null) }
  })
  on('command.run', { command: 'ripple' }, async ($, e, next) => {
    try {
      const language = await read($, lang)
      const [sub = 'settings'] = e.args.trim().toLowerCase().split(/\s+/)
      if (sub === 'stats') return { text: formatStats(await read($, stats), language) }
      if (sub === 'debug') return { text: debugText(language, { judge: (await currentSettings($)).judge, judgeModel: (await currentSettings($)).judgeModel, pick: await read($, pick), paused: await read($, paused), cache: await read($, cache), warm: await read($, warm), lastSpawn: await read($, lastSpawn), lastRequest: await read($, lastRequest), model: await $.session.model(), limit: await read($, limit), hostRateLimits: (await $.session.usage()).rateLimits }) }
      if (sub === 'settings' || sub === 'setup') await startPanel($, sub)
      else if (sub === 'auto') await toggleAuto($)
      else if (sub === 'warm') {
        // The band's flame is not drawn everywhere (an SSH remote session shows none), so this reply is
        // the only place the result of the toggle is seen: say what it is for this chat and for new ones.
        // A new chat reads the saved Settings when it starts (loadSettings), and this chat's copy can be
        // older (Keep warm changed in the dashboard since), so read them again first, the same way.
        // With no answer from the router the reply says nothing about new chats instead of guessing.
        let fresh = true
        try { await settingsTask(async () => { await syncSettings($, await adminUrl($)) }) }
        catch (error) { fresh = false; await report($, 'warm settings', error) }
        const warmed = await toggleWarm($)
        if (!fresh) return { text: t(language, warmed.on ? 'commands.warmOnNow' : 'commands.warmOffNow') }
        const followsSettings = warmed.followsSettings
        return { text: t(language, warmed.on
          ? followsSettings ? 'commands.warmOnSettings' : 'commands.warmOnHere'
          : followsSettings ? 'commands.warmOffSettings' : 'commands.warmOffHere') }
      }
      else if (sub === 'save') await toggleSave($)
      else if (sub === 'log') await toggleLog($)
      else if (sub === 'agents') await toggleAgents($)
      else if (sub === 'context') await toggleContext($)
      else if (sub === 'bar') await toggleBar($)
      else if (['cold', 'swamp', 'hot', 'down', 'kept'].includes(sub)) { await update($, panel, () => null); await update($, demo, () => sub as 'cold' | 'swamp' | 'hot' | 'down' | 'kept') }
      else return { text: t(language, 'commands.help') }
      return { text: t(language, 'commands.done', { command: sub }) }
    } catch (error) { await report($, 'ripple command', error); return next(e) }
  })
  on('command.run', { command: 'ripple-log' }, async ($, e, next) => {
    try {
      const language = await read($, lang)
      return { text: await toggleLog($) ? t(language, 'commands.logOpened') : t(language, 'commands.logClosed') } }
    catch (error) { await report($, 'ripple-log', error); return next(e) }
  })
  on('command.run', { command: 'ripple-bar' }, async ($, e, next) => {
    try {
      const language = await read($, lang)
      if (!await toggleBar($)) return { text: t(language, 'commands.barHidden') }
      // The minimal layout draws no band above the prompt, only the short line under it (#56).
      return { text: t(language, (await currentSettings($)).layout === 'minimal' ? 'commands.barShownMinimal' : 'commands.barShown') } }
    catch (error) { await report($, 'ripple-bar', error); return next(e) }
  })
  on('ui.close', { id: LOG_PANE }, async ($, e, next) => {
    try { await update($, logOpen, () => false) } catch (error) { await report($, 'log close', error) }
    return next(e)
  })
  on('ui.close', { id: AGENTS_PANE }, async ($, e, next) => {
    try {
      await update($, agentsOpen, () => false)
      // Opened again, the pane starts on the list.
      if (await read($, agentOpen) !== null) await update($, agentOpen, () => null)
    } catch (error) { await report($, 'agents close', error) }
    return next(e)
  })
  on('ui.close', { id: CONTEXT_PANE }, async ($, e, next) => {
    // Opened again, the pane starts on the estimate with every section at its largest few.
    try {
      if ((await read($, contextShowAll)).length) await update($, contextShowAll, () => [])
      const full = await read($, contextFull)
      if (full && !full.busy) await update($, contextFull, () => null)
    } catch (error) { await report($, 'context close', error) }
    return next(e)
  })
  // Scrolled back down to the end of an open conversation, the pane follows it again as it grows.
  // Asked after the move and not awaited: the follow is a move of its own.
  on('ui.scroll', { requestId: AGENTS_PANE }, async ($, e, next) => {
    const moved = await next(e)
    try {
      if (e.origin.kind === 'person' && e.offset >= e.contentRows - e.bodyRows && await read($, agentOpen) !== null) void $.ui.scroll({ in: AGENTS_PANE, to: 'end' }).catch(() => undefined)
    } catch (error) { await report($, 'agents scroll', error) }
    return moved
  })
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    let language: Lang = 'en'
    try {
      language = await read($, lang)
      startTimers($)
      const el = $.ui.resolve(e)
      // The terminal's survey needs the band's rows, so it gets them. The desktop draws its question
      // box (a turn's next step, a question asked) as a card of its own, and yielding there blanked
      // the band until the next prompt (2026-10-26): the band stays, the host's drawing over it.
      const card = (e.surface === 'desktop' || e.surface === 'vscode') && 'Svg' in el
      if (e.props.hasSurvey && !card) return next(e)
      const which = await read($, panel)
      if (e.props.hasSurvey && which !== null) return next(e)
      const frame = await frameOf($, e)
      const { Box, Button, Text } = el
      // What the hooks after ours drew here (another mod's tree, the desktop's survey) stays, with
      // ours under it: a band drawn in its place blanked their rows (catalogue review, 2026-10-26).
      // The engine alone draws nothing here but a survey, so its bare answer (or none) is left out.
      // A Box around the engine's own node (the survey) takes no sizing props: since Claude Code
      // 2.1.335 the engine refuses the whole render then, and the band vanished under every survey
      // (2026-12-07). Around another mod's tree or the phone queue alone they stay.
      const drawn = await next(e)
      const theirs = drawn != null && (e.props.hasSurvey || drawn.type !== 'engine') ? drawn : null
      const fill = theirs?.type === 'engine' ? {} : { width: '100%', minWidth: 0 }
      const after = (node: RenderNode): RenderElement => (theirs
        ? <Box flexDirection="column" rowGap={0.5} {...fill}>{theirs}{node}</Box>
        : node) as RenderElement
      if (which === 'settings') return after(renderSettings(el, frame, await settingsView($), settingsActions($)))
      if (which === 'compact' || which === 'clear') {
        const choice = await alertView($, frame.now)
        if (choice) return after(renderAlert(el, frame, choice, alertActions($, choice)))
      }
      if (which === 'setup') {
        return after(renderSetup(el, frame, { draft: normalizeSettings(await read($, settingsDraft) ?? await read($, settings)), jev: await read($, jev), step: await read($, setupStep) }, setupActions($)))
      }
      // What the phone queued floats over whatever is here, only while something waits (ui/queue.tsx).
      const queued = await read($, phoneQueue)
      // Theirs sits under what the phone queued and over the band.
      const over = (node: RenderNode | null): RenderElement => (queued || theirs
        ? <Box flexDirection="column" rowGap={0.5} {...fill}>{queued ? renderPhoneQueue(el, frame, queued) : null}{theirs}{node}</Box>
        : node ?? drawn) as RenderElement
      const below = queued ? { ...frame, maxRows: Math.max(1, frame.maxRows - PHONE_QUEUE_ROWS) } : frame
      if (await read($, bandHidden)) return over(null)
      const alert = await alertView($, frame.now)
      if (alert) return over(renderAlert(el, below, alert, alertActions($, alert)))
      const s = await currentSettings($)
      if (s.layout === 'minimal') return over(null)
      const actions = bandActions($, e.surface)
      // The desktop draws the band as one surface with its × inside; the terminal keeps the row
      // of facts and controls with the close control (and its effort button) after it.
      if (card) {
        return over(renderBand(el, below, await dashboard($, e.props.isWorking), { ...actions, hide: () => { void toggleBar($) } }))
      }
      return over(
        <Box flexDirection="row" alignItems={e.surface === 'terminal' || e.surface === 'mobile' ? 'flex-start' : 'center'} columnGap={2}>
          <Box flexDirection="column" flexGrow={1} flexShrink={1} minWidth={0}>{renderBand(el, { ...below, columns: frame.columns - besideBand(frame) }, await dashboard($, e.props.isWorking), actions)}</Box>
          <Box flexDirection="row" columnGap={2} flexShrink={0}>
            {e.surface === 'terminal' || e.surface === 'mobile' ? <Button key="effort" plain hotkey="e" label={t(language, 'band.effort')} onPress={actions.toggleEffortMenu} /> : null}
            <Button key="hide" plain role="dismiss" label="×" onPress={() => toggleBar($)} />
          </Box>
        </Box>
      )
    } catch (error) { return renderFailure($, e, error, language) }
  }).catch(($, e, next) => renderFailure($, e, next.error.message ?? next.error.kind))
  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const engine = await next(e)
    try {
      startTimers($)
      if ((await currentSettings($)).layout !== 'minimal' || await read($, bandHidden)) return engine
      return renderFooter($.ui.resolve(e), await frameOf($, e), await dashboard($, await read($, busy)), bandActions($, e.surface), engine) as RenderElement
    } catch (error) { return renderFailure($, e, error, 'en', engine) }
  }).catch(async ($, e, next) => renderFailure($, e, next.error.message ?? next.error.kind, 'en', await next(e)))
  on('ui.render', { component: 'Pane', requestId: LOG_PANE }, async ($, e, next) => {
    try {
      startTimers($)
      return renderLog($.ui.resolve(e), await frameOf($, e), { rows: await read($, requests), mineOnly: await read($, onlySession), judges: await read($, judgeRuns) }, {
        toggleScope: async () => { await update($, onlySession, value => !value); await refreshRouter($) },
        close: () => $.ui.close({ id: LOG_PANE }),
      }) as RenderElement
    } catch (error) { return renderFailure($, e, error) }
  }).catch(($, e, next) => renderFailure($, e, next.error.message ?? next.error.kind))
  on('ui.render', { component: 'Pane', requestId: AGENTS_PANE }, async ($, e) => {
    let frame: Frame | undefined
    let records: AgentRec[] = []
    let id: string | null = null
    try {
      startTimers($)
      records = await read($, agents)
      frame = await frameOf($, e)
      id = await read($, agentOpen)
      // The desktop replaces a whole answer, including the hovered native button. Do not
      // repaint an open conversation every second just to tick its age: that drops the run
      // line's hover under a still pointer. Steps and tools still refresh its words and age.
      if (id === null || !isRich(frame)) await read($, agentsTick)
      const open = id === null ? undefined : { id, talk: await agentTalk($, id, records.find(record => record.id === id)), runsOpen: await read($, agentRunsOpen) }
      if (open && 'deny' in open.talk) throw new Error(open.talk.deny)
      // A worker on the Antigravity agent: its step, agy's tools and the live usage over its card.
      const live = await read($, agentLive)
      const lang = frame.lang
      const drawn = records.map(record => withAgentLive(record, live[record.id], lang))
      return renderAgents($.ui.resolve(e), frame, { agents: drawn, tasks: await read($, bgTasks), now: frame.now, showDone: await read($, agentsShowDone), ...(open ? { open } : {}) }, agentsActions($)) as RenderElement
    } catch (error) { return agentsRenderFailure($, e, error, { ...(frame ? { frame } : {}), records, wasOpen: id !== null }) }
  }).catch(($, e, next) => agentsRenderFailure($, e, next.error.message ?? next.error.kind))
  on('ui.render', { component: 'Pane', requestId: CONTEXT_PANE }, async ($, e) => {
    let frame: Frame | undefined
    try {
      startTimers($)
      frame = await frameOf($, e)
      // Read to be drawn again on each step, as the band's ring is; a precise count holds only
      // until then.
      const live = await read($, context)
      const full = await read($, contextFull)
      // The count's own window is the one it draws; another window clears it in contextShare, and
      // a model or chat change is caught here before that poll (2026-10-25).
      const same = !!fullMark && countsHere(fullMark, live?.basis ?? null, await $.session.model(), await currentCompactAt($))
      const fresh = full?.breakdown && same ? full : null
      // The terminal's grid follows its width (5 wide under 80 columns); the desktop draws its own.
      const breakdown = fresh?.breakdown ?? (await $.session.usage({ breakdown: 'summary', ...(isRich(frame) ? {} : { columns: frame.columns }) })).context.breakdown ?? null
      const cwd = await $.session.cwd().catch(() => undefined)
      const error = full && !full.busy && same ? full.error : undefined
      return renderContext($.ui.resolve(e), frame, {
        breakdown, basis: fresh ? 'full' : 'summary', busy: !!full?.busy, precise: countsPrecisely(await $.session.model()), ...(error ? { error } : {}),
        open: await read($, contextShowAll), place: { ...(cwd ? { cwd } : {}), home: await userHome($) },
      }, contextActions($)) as RenderElement
    } catch (error) { return contextRenderFailure($, e, error, frame) }
  }).catch(($, e, next) => contextRenderFailure($, e, next.error.message ?? next.error.kind))
  on('ui.render', { component: 'Pane', requestId: LIMITS_PANE }, async ($, e) => {
    let frame: Frame | undefined
    try {
      startTimers($)
      frame = await frameOf($, e)
      // The row the band gauges: the same reading, every provider account's windows.
      const items = await read($, limits) ?? []
      const save = await read($, saveUntil)
      // The cost tile: a part only while it is of today's (or the week ending today's) period.
      const held = await read($, cost)
      const today = held?.today?.from === localMidnight(frame.now) ? held.today : null
      const week = held?.week?.from === localMidnight(frame.now, 6) ? held.week : null
      scheduleLimitsRedraw($, items, frame.now)
      return renderLimits($.ui.resolve(e), frame, { items, cost: { ...(today ? { today } : {}), ...(week ? { week } : {}) }, ...(save !== null && save > frame.now ? { saveUntil: save } : {}) }, limitsActions($)) as RenderElement
    } catch (error) { return limitsRenderFailure($, e, error, frame) }
  }).catch(($, e, next) => limitsRenderFailure($, e, next.error.message ?? next.error.kind))
}
