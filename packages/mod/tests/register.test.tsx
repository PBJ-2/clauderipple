// Integration through the actual mods engine. Only external host boundaries are stubbed.
import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { AgentSpawnInput, ModelCompleteRequest, ModelUsage, On, SessionMessage, ToolCallInput, TurnStepInput } from 'claude-code'
import { MOD_SETTINGS_SCHEMA_VERSION, DEFAULTS, normalizeModes, normalizeSettings } from '../hooks/settings'
import { QUICK_PROMPT } from '../hooks/handoff'
import { steersTurn, stopsTurn } from '../hooks/inbox'
import { childIdOf, imagesMayRide } from '../hooks/desktop-create'
import { CACHE_MEMORY_PREFIX } from '../hooks/cache'
import { ActivityRecorder, utf8Bytes } from '../hooks/desktop-activity'
import { t } from '../hooks/i18n'
import type { Lang } from '../hooks/i18n'
import type { AgentRec, BgTask, ModSettingsSnapshot, Settings } from '../types'

function jsonBody(body: unknown): string {
  if (body === undefined) return '{}'
  if (typeof body !== 'string') throw new Error('Expected a JSON text body')
  return body
}

// The engine limits a single clock advance to 10,000 waits. Keep every timer firing.
async function advanceIdle(clock: { advance(ms: number): Promise<unknown> }, ms: number) {
  for (let left = ms; left > 0; left -= 600_000) await clock.advance(Math.min(left, 600_000))
}
const NOW = 1000000
const USAGE: ModelUsage = { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 40000, cache_creation_input_tokens: 0 }
const FILES: Record<string, string> = {
  'deepseek-v4-1-flash': '---\nname: deepseek-v4-1-flash\ndescription: Executor via deepseek.\nmodel: deepseek-v4.1-flash@medium\n---\nExecute.',
  'gpt-6-1-sol': '---\nname: gpt-6-1-sol\ndescription: Executor via chatgpt.\nmodel: gpt-6.1-sol@medium\n---\nExecute.',
  'gpt-6-astra': '---\nname: gpt-6-astra\ndescription: Executor via chatgpt.\nmodel: gpt-6-astra@high\n---\nExecute.',
}
const AA = { models: [
  { model: 'gpt-6.1-sol', provider: 'chatgpt', variants: [{ effort: 'high', intelligence: 50.24, costPerTask: 0.3191 }] },
  { model: 'gpt-6-astra', provider: 'chatgpt', variants: [{ effort: 'medium', intelligence: 49.6, costPerTask: 1.541 }] },
  { model: 'claude-sonnet-5-5', provider: 'anthropic', variants: [{ effort: 'high', intelligence: 46.8, costPerTask: 0.884 }] },
  { model: 'deepseek-v4.1-flash', provider: 'deepseek', variants: [{ effort: 'max', intelligence: 39.46, costPerTask: 0.2652 }] },
] }
// GET /api/mod-options as a router of 2026-10-11 answers it: workers with ladders and billing.
const MOD_OPTIONS = {
  agents: [
    { name: 'deepseek-v4-1-flash', model: 'deepseek-v4.1-flash', provider: 'deepseek', efforts: ['low', 'high', 'max'], billing: 'payg' },
    { name: 'gpt-6-1-sol', model: 'gpt-6.1-sol', provider: 'chatgpt', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], billing: 'subscription' },
    { name: 'gpt-6-astra', model: 'gpt-6-astra', provider: 'chatgpt', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], billing: 'subscription' },
  ],
  providers: [{ name: 'deepseek', type: 'anthropic-compatible', usable: true, billing: 'payg' }, { name: 'chatgpt', type: 'chatgpt', usable: true, billing: 'subscription' }],
  claudeEfforts: ['low', 'medium', 'high', 'max'],
  scores: AA,
}
const CONFIG = { admin: { port: 9992 }, providers: { deepseek: { models: [{ id: 'deepseek-v4.1-flash' }] }, chatgpt: { models: [{ id: 'gpt-6.1-sol' }, { id: 'gpt-6-astra' }] }, anthropic: { models: [{ id: 'claude-sonnet-5-5' }] } } }
const SPAWN: AgentSpawnInput = { tool_use_id: 'tool1', subagentType: 'ripple:auto', prompt: 'Rename one local variable and verify it.', description: 'Rename variable', parentModel: 'claude-opus-5-5', provider: { plugin: 'engine', tier: 'core' }, background: false, fork: false }
const MESSAGES: SessionMessage[] = [{ role: 'user', text: 'Implement the specified change and verify it.', toolUses: [] }, { role: 'assistant', text: 'The implementation is ready.', toolUses: [] }]
// The user naming the workers a test spawns by name (worker.ts userNamed).
const NAMED: SessionMessage[] = [{ role: 'user', text: 'Use Sol, Astra or DeepSeek for this.', toolUses: [] }]

function boundaries(on: On, patch: Partial<Settings> = {}, options: { config?: unknown; paths?: string[]; key?: string; envFile?: string | (() => string); language?: unknown; env?: Record<string, string>; platform?: string; browserFailure?: 'exit' | 'throw'; appleLocale?: string; appleFail?: boolean; limits?: { kind: string; percentUsed: number; resetsAt?: string }[]; agentMessages?: (agentId: string) => SessionMessage[]; messages?: SessionMessage[]; window?: number; tokens?: number; compactAt?: number | null; engineWindow?: number; context?: { model: string; window: number; tokens: number; raw?: number }; deferUsage?: (kind: 'full' | 'summary' | 'none') => Promise<void> | undefined; phoneSubmit?: (text: string) => 'submitted' | 'drop' | 'throw' | { drop: string } | Promise<void>; cwd?: string; apiMessages?: unknown[]; sessionId?: () => string } = {}) {
  const clock = mock.clock(on, { now: NOW })
  const saved = new Map<string, unknown>()
  const storeWrites: string[] = []
  const storeReads: string[] = []
  let router: ModSettingsSnapshot = { settings: normalizeSettings({ setupDone: true, ...patch }), revision: 1, stored: true, ...(options.compactAt !== undefined ? { compactAt: options.compactAt } : {}) }
  let offline = false
  let conflict: Settings | null = null
  let alwaysConflict = false
  const settingsRequests: { method: string; settings?: unknown; revision?: unknown; schemaVersion?: unknown }[] = []
  on('http.fetch', { url: /\/api\/mod-settings$/ }, ($, e) => {
    if (offline) throw new Error('router unavailable')
    const method = e.init?.method ?? 'GET'
    if (method === 'GET') {
      settingsRequests.push({ method })
      return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify(router) } }
    }
    const input = JSON.parse(jsonBody(e.init?.body))
    settingsRequests.push({ method, settings: input.settings, revision: input.revision, schemaVersion: input.schemaVersion })
    if (conflict) { router = { settings: conflict, revision: router.revision + 1, stored: true }; conflict = null }
    if (alwaysConflict) router = { ...router, revision: router.revision + 1 }
    const stale = input.revision !== router.revision
    if (!stale) router = { settings: normalizeSettings(input.settings), revision: router.revision + 1, stored: true }
    return { value: { ok: !stale, status: stale ? 409 : 200, headers: {}, text: JSON.stringify(router) } }
  })
  const toasts: string[] = []
  const logs: string[] = []
  const submitted: string[] = []
  const filled: string[] = []
  const panes = new Set<string>()
  let model = 'claude-opus-5-5'
  let percent = 20
  on('store.get', ($, e) => { storeReads.push(e.key); return { value: saved.get(e.key) } })
  on('store.set', ($, e) => { storeWrites.push(e.key); saved.set(e.key, e.value); return { value: undefined } })
  on('store.delete', ($, e) => { saved.delete(e.key); return { value: undefined } })
  on('store.keys', () => ({ value: [...saved.keys()] }))
  mock.env(on, { HOME: '/home/test', LANG: 'en_US.UTF-8', ...(options.key ? { TYPESAFE_API_KEY: options.key } : {}), ...options.env })
  let hostLanguage = options.language
  const processes: { argv: readonly string[]; timeoutMs?: number }[] = []
  on('settings.read', () => ({ value: { language: hostLanguage } }))
  let resolvedLanguage: unknown
  on('state.set', { plugin: 'ripple', key: 'lang' }, async ($, e, next) => {
    const result = await next(e)
    if ('value' in result && result.value?.isSet) resolvedLanguage = e.value
    return result
  })
  on('session.cwd', () => ({ value: options.cwd ?? '/work' }))
  on('process.run', ($, e) => {
    processes.push({ argv: e.argv, timeoutMs: e.init?.timeoutMs })
    if (['open', 'xdg-open', 'cmd'].includes(e.argv[0] ?? '') && options.browserFailure) {
      if (options.browserFailure === 'throw') throw new Error('browser unavailable')
      return { value: { exitCode: 1, stdout: '', stderr: 'browser unavailable', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (e.argv[0] === 'uname') return { value: { exitCode: 0, stdout: options.platform ?? 'Linux', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    if (e.argv[0] === 'defaults' && options.appleFail) return { value: { exitCode: 1, stdout: '', stderr: 'locale timed out', isStdoutTruncated: false, isStderrTruncated: false } }
    return { value: { exitCode: 0, stdout: options.appleLocale ?? '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  const files = new Map<string, string>()
  let logFailure: 'read' | 'write' | null = null
  on('fs.exists', ($, e) => ({ value: files.has(e.path) }))
  on('fs.write', ($, e) => {
    if (e.path.endsWith('/worker-picks.jsonl') && logFailure === 'write') return { deny: 'worker log write denied' }
    files.set(e.path, e.text)
    return { value: undefined }
  })
  on('fs.read', ($, e) => {
    options.paths?.push(e.path)
    if (e.path.endsWith('/worker-picks.jsonl') && logFailure === 'read') return { deny: 'worker log read denied' }
    if (files.has(e.path)) {
      // The test kit returns a stub's entire value even for a range read. Our ranged
      // fixtures are ASCII, so its byte offsets are also string offsets.
      const start = e.offset ?? 0
      return { value: files.get(e.path)!.slice(start, e.length === undefined ? undefined : start + e.length) }
    }
    if (e.path.endsWith('generated-agents.json')) return { value: JSON.stringify({ agents: [...Object.keys(FILES), 'claude-sonnet-5-5'] }) }
    if (e.path.endsWith('/claude-sonnet-5-5.md')) return { value: '---\nname: claude-sonnet-5-5\ndescription: Execute via anthropic.\nmodel: claude-sonnet-5-5@high\n---\nExecute.' }
    if (e.path.endsWith('config.json')) return { value: JSON.stringify(options.config ?? CONFIG) }
    if (e.path.endsWith('/.config/jev/.env')) return { value: typeof options.envFile === 'function' ? options.envFile() : options.envFile ?? '' }
    const name = e.path.split('/').pop()?.replace(/\.md$/, '') ?? ''
    return { value: FILES[name] ?? '' }
  })
  on('session.start', () => ({ cwd: '/work' }))
  on('classic.SessionStart', () => ({}))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  const registered: { name: string; prompt: string; disallowedTools?: readonly string[]; description: string }[] = []
  on('agent.register', ($, e) => { registered.push(e); return { value: { agent: 'ripple:' + e.name } } })
  // The tools the mod registers (the Antigravity agent's steer point).
  const tools: { name: string; isDeferred?: unknown; isReadOnly?: true }[] = []
  on('tool.register', ($, e) => { tools.push(e); return { value: { tool: 'mcp__ripple__' + e.name } } })
  on('command.list', () => ({ value: [{ name: 'clear', description: 'Clear', source: 'builtin' }, { name: 'compact', description: 'Compact', source: 'builtin' }, { name: 'model', description: 'Model', source: 'builtin' }] }))
  // `sessionId`: the id bound now, as the engine answers it (a /clear moves it); one that throws is a failed read.
  on('session.id', () => ({ value: options.sessionId?.() ?? 'session-test' }))
  on('session.model', () => ({ value: model }))
  on('session.messages', ($, e) => ({ value: (e.as === 'api' ? options.apiMessages ?? [] : e.agentId && options.agentMessages ? options.agentMessages(e.agentId) : options.messages ?? MESSAGES) as never }))
  // `engineWindow`: the window the session's own breakdown measures against, as /context gives it.
  // `context`: the same, movable by a test, so a model or window switch leaves the tokens alone.
  const breakdown = (tokens: number, raw: number, modelId = model) => ({ categories: [], totalTokens: tokens, maxTokens: raw, rawMaxTokens: raw, autocompactSource: 'clientdata' as const, percentage: Math.round(tokens / raw * 100), gridRows: [], model: modelId, memoryFiles: [], mcpTools: [], agents: [], isAutoCompactEnabled: true, apiUsage: null })
  on('session.usage', async ($, e) => {
    const c = options.context
    const tokens = c?.tokens ?? options.tokens ?? 40000
    const window = c?.window ?? options.window ?? 200000
    const raw = c?.raw ?? c?.window ?? options.engineWindow
    const reply = { value: { startedAt: NOW, context: { percent: c ? Math.round(tokens / window * 100) : percent, tokens, window, ...(e.breakdown && raw ? { breakdown: breakdown(tokens, raw, c?.model) } : {}) }, rateLimits: options.limits ?? [] } }
    const wait = options.deferUsage?.(e.breakdown ?? 'none')
    if (wait) await wait
    return reply
  })
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', ($, e) => { toasts.push(e.text); return { value: undefined } })
  on('ui.log', ($, e) => { logs.push(e.text); return { value: undefined } })
  on('ui.panes', () => ({ value: [...panes].map(id => ({ id, title: id, isShown: true, isFocused: false, isPlaced: true })) }))
  on('ui.open', ($, e) => { panes.add(e.id); return { value: { isPlaced: true } } })
  on('ui.close', ($, e) => { panes.delete(e.id); return { value: undefined } })
  on('ui.render', () => ({ type: 'Text', props: {}, children: ['host drawing'] }))
  // What the model reads beside each prompt, as the hooks attached it.
  const contexts: (readonly string[])[] = []
  on('prompt.submit', ($, e) => {
    submitted.push(e.text); contexts.push(e.context ?? [])
    const action = options.phoneSubmit?.(e.text)
    // A submit that enters later (a steer waits for the running turn's next step).
    if (action instanceof Promise) return action.then(() => ({ text: e.text }))
    if (action === 'throw') throw new Error('private prompt text must not be logged')
    if (typeof action === 'object') return action
    return action === 'drop' ? { drop: 'not accepted' } : { text: e.text }
  })
  on('turn.complete', () => ({ text: '' }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('prompt.read', () => ({ value: { text: '', cursor: 0 } }))
  on('prompt.fill', ($, e) => { filled.push(e.text); return { isFilled: true } })
  return { files, failWorkerLog: (value: 'read' | 'write' | null) => { logFailure = value }, registered, tools, clock, saved, storeWrites, storeReads, settingsRequests, router: () => router, remote: (value: ModSettingsSnapshot) => { router = value }, offline: (value: boolean) => { offline = value }, conflict: (value: Settings) => { conflict = value }, alwaysConflict: (value: boolean) => { alwaysConflict = value }, toasts, logs, panes, submitted, contexts, filled, processes, language: () => resolvedLanguage, setLanguage: (value: unknown) => { hostLanguage = value }, setModel: (id: string) => { model = id }, setPercent: (value: number) => { percent = value } }
}
function http(on: On, exhausted = false, config: unknown = CONFIG, zen?: (input: { url: string; init?: { body?: string; headers?: Readonly<Record<string, string>> } }) => void) {
  const urls: string[] = []
  on('http.fetch', ($, e, next) => {
    if (e.url.endsWith('/api/mod-settings')) return next(e)
    urls.push(e.url)
    if (e.url === 'https://opencode.ai/zen/v1/systemone' && zen) {
      zen({ url: e.url, init: { headers: e.init?.headers, body: jsonBody(e.init?.body) } })
      return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ model: 'jev-1.13', answers: { effort: { choice: 'high', confidence: 0.95 } }, usage: { input_tokens: 50, output_tokens: 10 } }) } }
    }
    const body = e.url.includes('/api/phone-inbox?') ? { offers: [] } : e.url.endsWith('/api/status') ? { chatgpt: { accounts: { chatgpt: [{ state: 'ready', quota: { rate_limits: { primary: { used_percent: exhausted ? 100 : 20 } } } }] } } } : e.url.endsWith('/api/config') ? config : e.url.endsWith('/api/mod-options') ? { ...MOD_OPTIONS, providers: MOD_OPTIONS.providers.map(p => p.name === 'chatgpt' ? { ...p, usable: !exhausted } : p) } : { requests: [] }
    return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify(body) } }
  })
  return urls
}
function judgeStub(on: On, text = '{"domain":"general","level":"light","effort":"low","sure":0.9,"why":"small rename"}') {
  const calls: ModelCompleteRequest[] = []
  on('model.complete', ($, e) => { calls.push(e); return { value: { isAnswered: true, text, usage: USAGE } } })
  return calls
}
function spawnStub(on: On) {
  const sent: AgentSpawnInput[] = []
  on('agent.spawn', ($, e) => { sent.push(e); return { model: e.model ?? 'sonnet', agentId: 'worker-1' } })
  return sent
}
/** The records and counts the mod last wrote into its session atoms. */
function agentWrites(on: On) {
  let records: AgentRec[] = []
  let counts: { live: number; total: number } | null = null
  on('state.set', { plugin: 'ripple', key: 'agents' }, async ($, e, next) => {
    const result = await next(e)
    records = e.value as AgentRec[]
    return result
  })
  on('state.set', { plugin: 'ripple', key: 'agentCounts' }, async ($, e, next) => {
    const result = await next(e)
    counts = e.value as { live: number; total: number }
    return result
  })
  return { records: () => records, counts: () => counts }
}
/** A spawn that names each worker in turn: `<name>1`, `<name>2`, … */
function numberedSpawn(on: On, name: string): void {
  let n = 0
  on('agent.spawn', ($, e) => { n += 1; return { model: e.model ?? 'sonnet', agentId: name + n } })
}
/** A session whose model and window a test can move while its tokens stay put, as a model switch leaves them. */
function movableContext() {
  return { model: 'claude-opus-5-5', window: 160_000, tokens: 32_000 }
}
/** The Context pane, as the band opens it, for a precise count's label. */
function contextPane($: Engine) {
  return $.ui.mount({ plugin: 'ripple', component: 'Pane', requestId: 'ripple-context', surface: 'terminal', props: { title: 'Context', isFocused: true, bodyColumns: 80, placement: 'inline', scroll: { offset: 0, bodyRows: 40 }, view: {} } })
}
function stepStub(on: On, usage: ModelUsage | null = USAGE) {
  const sent: TurnStepInput[] = []
  on('turn.step', async function* ($, e) {
    sent.push(e)
    yield { kind: 'text', index: 0, text: 'ok' }
    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: usage ? { ...usage, model: e.model } : null }
  })
  return sent
}
async function command($: Engine, args: string) {
  return $.command.run({ command: 'ripple', args, origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 140 } })
}
async function start($: Engine) { await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true }) }
async function step($: Engine, model = 'claude-opus-5-5', effort: TurnStepInput['effort'] = 'medium', agentId?: string) {
  const stream = $.turn.step({ turnId: 'turn-1', index: 0, messageCount: 2, model, effort, ...(agentId ? { agentId } : {}) })
  let result = await stream.next()
  while (result.done !== true) result = await stream.next()
  return result.value
}
async function submit($: Engine, text = 'Implement the bounded change and verify the tests.', turnId?: string) {
  return $.prompt.submit({ text, origin: { kind: 'composer' }, wait: false, ...(turnId ? { turnId } : {}) })
}
async function complete($: Engine, agentId?: string, answer = 'Finished.') {
  await $.turn.complete({ turnId: 'turn-1', answer, reason: 'answer', durationMs: 1000, isAborted: false, ...(agentId ? { agentId } : {}) })
}
async function band($: Engine, surface: 'terminal' | 'desktop' = 'terminal', hasSurvey = false) {
  return $.ui.mount({ plugin: 'ripple', component: 'AbovePrompt', requestId: 'band', surface,
    viewport: { columns: 140, rows: 40 }, props: { hasSurvey, isCollapsed: false, isWorking: false, bodyColumns: 130, maxRows: 20, scroll: { offset: 0, bodyRows: 20 }, view: {} } })
}

test('router settings override legacy store and revision changes redraw even with the band hidden', async ($, on) => {
  const b = boundaries(on, { language: 'pt' })
  b.saved.set('settings', normalizeSettings({ language: 'ko' }))
  http(on)
  await start($)
  expectLanguage(b, 'pt')
  expect(b.storeReads).not.toContain('settings')
  await command($, 'bar')
  b.remote({ settings: normalizeSettings({ setupDone: true, language: 'ja', effortAuto: false }), revision: 2, stored: true })
  await b.clock.advance(3000)
  expectLanguage(b, 'ja')
  await command($, 'bar')
  const ui = await band($)
  expect((await ui.find({ key: 'auto' }))?.props.label).toContain('○')
  b.remote({ settings: normalizeSettings({ setupDone: true, language: 'ko' }), revision: 2, stored: true })
  await b.clock.advance(3000)
  expectLanguage(b, 'ja') // An unchanged revision does not replace the atom.
  expect(b.settingsRequests.filter(r => r.method === 'PUT').length).toBe(0)
  await ui.unmount()
})

test('an unrelated user change uses the fresh router ladder and saved modes, not a local whole snapshot', async ($, on) => {
  const b = boundaries(on)
  http(on)
  await start($)
  await command($, 'settings')
  const ui = await band($)
  const steps = [{ target: { agent: 'gpt-6-astra' }, effort: 'high' as const }, { target: { agent: 'gpt-6-1-sol' }, effort: 'medium' as const }]
  const fresh = normalizeSettings({ setupDone: true, rules: { general: { mode: 'ladder', rungs: { hard: steps } } }, modes: [{ id: 'saved', name: 'Saved', rungs: { plan: steps }, until: 'none' }], activeMode: 'saved' })
  b.remote({ settings: fresh, revision: 2, stored: true })
  await ui.press({ key: 'bias-1' }) // No poll has installed the newer router snapshot yet.
  expect(b.router().settings.rules).toEqual(fresh.rules)
  expect(b.router().settings.modes).toEqual(fresh.modes)
  expect(b.router().settings.activeMode).toBe('saved')
  const writes = b.settingsRequests.filter(r => r.method === 'PUT')
  expect(writes.length).toBe(1)
  expect(writes[0]?.revision).toBe(2)
  expect(writes[0]?.schemaVersion).toBe(MOD_SETTINGS_SCHEMA_VERSION)
  await ui.unmount()
})

test('reload discards old-format pending overwrites and migration even at the same stored revision', async ($, on) => {
  const b = boundaries(on)
  http(on)
  const original = b.router().settings
  let oldState = true
  let installed: unknown
  on('state.get', { plugin: 'ripple', key: 'settingsSync' }, ($, e, next) => oldState ? { value: { value: { revision: 1, pending: [{ path: ['rules'], value: {} }, { path: ['modes'], value: [] }], migrationChecked: true, migration: normalizeSettings(null) }, version: 0 } } : next(e))
  on('state.set', { plugin: 'ripple', key: 'settingsSync' }, async ($, e, next) => {
    const result = await next(e)
    oldState = false
    installed = e.value
    return result
  })
  await start($)
  expect(b.settingsRequests.filter(r => r.method === 'PUT').length).toBe(0)
  expect(b.router().settings).toEqual(original)
  expect(installed).toMatchObject({ schemaVersion: MOD_SETTINGS_SCHEMA_VERSION, pending: [], migration: null })
})

test('saving the already-selected setting sends no normalization-only PUT', async ($, on) => {
  const b = boundaries(on)
  http(on)
  await start($)
  await command($, 'settings')
  const ui = await band($)
  await ui.press({ key: 'bias-0' })
  expect(b.settingsRequests.filter(r => r.method === 'PUT').length).toBe(0)
  expect(b.router().revision).toBe(1)
  await ui.unmount()
})

test('empty router uses defaults without writing when there is no legacy store', async ($, on) => {
  const b = boundaries(on)
  b.remote({ settings: normalizeSettings(null), revision: 0, stored: false })
  http(on)
  await start($)
  const ui = await band($)
  expect(await ui.find({ type: 'Text', text: 'Welcome to ClaudeRipple' })).toBeDefined()
  expect(b.settingsRequests.filter(r => r.method === 'PUT').length).toBe(0)
  await ui.unmount()
})

// 2026-10-20: a stray test router took the live router's launchd label for five minutes and answered
// with nothing stored; every chat took its defaults, opened setup and asked for the Jev key again,
// and kept asking after the real router came back.
test('a router that lost its settings gets this chat\'s back instead of opening setup', async ($, on) => {
  const b = boundaries(on)
  b.remote({ settings: normalizeSettings({ setupDone: true, language: 'pt', keepWarm: true }), revision: 7, stored: true })
  http(on)
  await start($)
  expectLanguage(b, 'pt')
  b.remote({ settings: normalizeSettings(null), revision: 0, stored: false })
  await b.clock.advance(3000)
  const ui = await band($)
  expect(await ui.find({ type: 'Text', text: 'Welcome to ClaudeRipple' })).toBeUndefined()
  expectLanguage(b, 'pt')
  expect(b.router()).toMatchObject({ stored: true, settings: { setupDone: true, language: 'pt', keepWarm: true } })
  await ui.unmount()
})

test('a setup card left open closes once the router says setup is done', async ($, on) => {
  const b = boundaries(on)
  b.remote({ settings: normalizeSettings(null), revision: 0, stored: false })
  http(on)
  await start($)
  const ui = await band($)
  expect(await ui.find({ type: 'Text', text: 'Welcome to ClaudeRipple' })).toBeDefined()
  b.remote({ settings: normalizeSettings({ setupDone: true }), revision: 3, stored: true })
  await b.clock.advance(3000)
  expect(await ui.find({ type: 'Text', text: 'Welcome to ClaudeRipple' })).toBeUndefined()
  await ui.unmount()
})

test('legacy settings and setup completion migrate once; unrelated store keys survive', async ($, on) => {
  const b = boundaries(on)
  b.remote({ settings: normalizeSettings(null), revision: 0, stored: false })
  b.saved.set('settings', { language: 'pt', keepWarm: true, tiers: { light: { agent: 'old-worker' } } })
  b.saved.set('setupDone', true)
  b.saved.set('bandLayout', { density: 'compact' })
  http(on)
  await start($)
  expect(b.router().settings).toMatchObject({ language: 'pt', keepWarm: true, setupDone: true, rules: { general: { mode: 'ladder', rungs: { light: [{ target: { agent: 'old-worker' } }] } } } })
  expect(b.settingsRequests.filter(r => r.method === 'PUT').length).toBe(1)
  expect(b.settingsRequests.find(r => r.method === 'PUT')?.revision).toBe(0)
  b.saved.set('settings', { language: 'ko' })
  await b.clock.advance(3000)
  await $.classic.SessionStart({ source: 'clear' })
  expectLanguage(b, 'pt')
  expect(b.storeReads.filter(key => key === 'settings').length).toBe(1)
  expect(b.storeWrites).not.toContain('settings')
  expect(b.saved.get('bandLayout')).toEqual({ density: 'compact' })
})

test('a quick change retries a stale revision once and preserves remote sibling fields', async ($, on) => {
  const b = boundaries(on)
  http(on)
  await start($)
  await command($, 'settings')
  const ui = await band($)
  b.conflict(normalizeSettings({ setupDone: true, ceiling: 'high', language: 'pt', allow: ['remote'] }))
  await ui.press({ key: 'bias-1' })
  const writes = b.settingsRequests.filter(r => r.method === 'PUT')
  expect(writes.map(r => r.revision)).toEqual([1, 2])
  expect(b.router().settings).toMatchObject({ bias: 1, ceiling: 'high', language: 'pt', allow: ['remote'] })
  expectLanguage(b, 'pt')
  expect(b.storeWrites).not.toContain('settings')
  await ui.unmount()
})

test('two conflicts stop the save retry and retain the edit for the next poll', async ($, on) => {
  const b = boundaries(on)
  http(on)
  await start($)
  await command($, 'settings')
  const ui = await band($)
  b.alwaysConflict(true)
  await ui.press({ key: 'bias-1' })
  expect(b.settingsRequests.filter(r => r.method === 'PUT').length).toBe(2)
  expect(b.router().settings.bias).toBe(0)
  // Opening the panel syncs first, which tries the kept edit again (two more conflicts).
  await command($, 'settings')
  expect((await ui.find({ key: 'bias-1' }))?.props.label).toBe('● +1')
  expect(b.settingsRequests.filter(r => r.method === 'PUT').length).toBe(4)
  b.alwaysConflict(false)
  await b.clock.advance(3000)
  expect(b.router().settings.bias).toBe(1)
  expect(b.settingsRequests.filter(r => r.method === 'PUT').length).toBe(5)
  await ui.unmount()
})

test('migration loses a first-write race without overwriting existing server settings', async ($, on) => {
  const b = boundaries(on)
  b.remote({ settings: normalizeSettings(null), revision: 0, stored: false })
  b.saved.set('settings', { language: 'pt' })
  b.conflict(normalizeSettings({ setupDone: true, language: 'ja', keepWarm: true }))
  http(on)
  await start($)
  expectLanguage(b, 'ja')
  expect(b.settingsRequests.filter(r => r.method === 'PUT').length).toBe(1)
  expect(b.router().settings).toMatchObject({ language: 'ja', keepWarm: true })
  await b.clock.advance(3000)
  expect(b.storeReads.filter(key => key === 'settings').length).toBe(1)
})

test('offline startup recovers and migrates legacy settings only after reaching an empty router', async ($, on) => {
  const b = boundaries(on)
  b.remote({ settings: normalizeSettings(null), revision: 0, stored: false })
  b.saved.set('settings', { language: 'pt', setupDone: true })
  b.offline(true)
  http(on)
  await start($)
  expect(b.storeReads).not.toContain('settings')
  b.offline(false)
  await b.clock.advance(3000)
  expectLanguage(b, 'pt')
  expect(b.router().stored).toBe(true)
  expect(b.settingsRequests.filter(r => r.method === 'PUT').length).toBe(1)
})

test('an open quick panel follows newer settings and saves only the next change', async ($, on) => {
  const b = boundaries(on)
  http(on)
  await start($)
  await command($, 'settings')
  const ui = await band($)
  b.remote({ settings: normalizeSettings({ setupDone: true, bias: -1, ceiling: 'high', keepWarmHours: 8 }), revision: 2, stored: true })
  await b.clock.advance(3000)
  expect((await ui.find({ key: 'bias--1' }))?.props.label).toBe('● −1')
  await ui.press({ key: 'bias-1' })
  expect(b.router().settings).toMatchObject({ bias: 1, ceiling: 'high', keepWarmHours: 8 })
  expect(b.settingsRequests.filter(r => r.method === 'PUT').map(r => r.revision)).toEqual([2])
  await ui.unmount()
})

test('offline quick changes stay local, show router notice and retry on next poll', async ($, on) => {
  const b = boundaries(on)
  http(on)
  await start($)
  await command($, 'settings')
  const ui = await band($)
  b.offline(true)
  await ui.press({ key: 'bias-1' })
  expect(b.router().settings.bias).toBe(0)
  await command($, 'settings')
  expect((await ui.find({ key: 'bias-1' }))?.props.label).toBe('● +1')
  expect(b.toasts.some(text => text.includes('router not answering'))).toBe(true)
  expect(b.toasts).not.toContain('Settings saved')
  expect(b.storeWrites).not.toContain('settings')
  b.remote({ settings: normalizeSettings({ setupDone: true, ceiling: 'high' }), revision: 2, stored: true })
  b.offline(false)
  await b.clock.advance(3000)
  expect(b.router().settings).toMatchObject({ bias: 1, ceiling: 'high' })
  expect(b.settingsRequests.filter(r => r.method === 'PUT').map(r => r.revision)).toEqual([2])
  await ui.unmount()
})

test('a router that stops answering is said in the band, not hidden behind the last route', async ($, on) => {
  const b = boundaries(on)
  const route = { at: '2026-10-25T00:00:00.000Z', source: 'deepseek-v4.1-flash', target: 'deepseek-v4.1-flash', provider: 'deepseek', status: 200, ok: true, ms: 1000, session: 'session-test' }
  let down = false
  const lines: unknown[] = []
  on('state.set', { plugin: 'ripple', key: 'line' }, async ($, e, next) => { const result = await next(e); lines.push(e.value); return result })
  // A URL handler must come before http()'s catch-all: that one answers this path itself.
  on('http.fetch', { url: /\/api\/requests/ }, () => down
    ? { value: { ok: false, status: 503, headers: {}, text: '' } }
    : { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ requests: [route] }) } })
  http(on)
  await start($)
  await b.clock.advance(3000)
  const ui = await band($)
  expect(await ui.find({ type: 'Text', text: /deepseek-v4\.1-flash/ })).toBeDefined()
  // The route is the last record; the notice is the router's state now, and one must not stand for the other.
  down = true
  await b.clock.advance(3000)
  expect(lines, 'routerDown line').toContain('ClaudeRipple: router not answering')
  expect(await ui.find({ type: 'Text', text: /router not answering/ }), 'terminal notice').toBeDefined()
  expect(await ui.find({ type: 'Text', text: /deepseek-v4\.1-flash/ }), 'terminal stale route').toBeUndefined()
  await ui.unmount()
  const desktop = await band($, 'desktop')
  expect(await desktop.find({ type: 'Text', text: /router not answering/ }), 'desktop notice').toBeDefined()
  expect(await desktop.find({ type: 'Text', text: /deepseek-v4\.1-flash/ }), 'desktop stale route').toBeUndefined()
  await desktop.unmount()
})

function expectLanguage(boundary: ReturnType<typeof boundaries>, language: Lang): void {
  expect(boundary.language()).toBe(language)
}

test('explicit mod language wins over host settings and locale', async ($, on) => {
  const b = boundaries(on, { language: 'pt' }, { language: 'Korean', env: { LANG: 'ja_JP', LC_ALL: 'es_ES' } })
  http(on)
  await start($)
  expectLanguage(b, 'pt')
  expect(b.processes).toEqual([])
})

test('auto prefers Claude Code language over LANG and LC_ALL', async ($, on) => {
  const b = boundaries(on, {}, { language: '한국어', env: { LANG: 'ja_JP', LC_ALL: 'es_ES' } })
  http(on)
  await start($)
  expectLanguage(b, 'ko')
  expect(b.processes).toEqual([])
})

test('off macOS, auto checks LC_ALL before LANG when the host setting is unsupported', async ($, on) => {
  const b = boundaries(on, {}, { language: 12, env: { LANG: 'zh-Hans', LC_ALL: 'pt_BR' } })
  http(on)
  await start($)
  expectLanguage(b, 'pt')
  expect(b.processes).toEqual([{ argv: ['uname', '-s'], timeoutMs: 2000 }])
})

// The desktop app can start a session with LANG=en_US on a Mac set to Korean (2026-10-10).
test('on macOS the system language wins over LANG', async ($, on) => {
  const b = boundaries(on, {}, { env: { LANG: 'en_US.UTF-8' }, platform: 'Darwin', appleLocale: 'ko_KR\n' })
  http(on)
  await start($)
  expectLanguage(b, 'ko')
})

test('auto accepts LC_ALL after an unsupported LANG', async ($, on) => {
  const b = boundaries(on, {}, { env: { LANG: 'C.UTF-8', LC_ALL: 'es_ES' } })
  http(on)
  await start($)
  expectLanguage(b, 'es')
  expect(b.processes).toEqual([{ argv: ['uname', '-s'], timeoutMs: 2000 }])
})

test('auto reads AppleLocale only on macOS with a two-second timeout', async ($, on) => {
  const b = boundaries(on, {}, { env: { LANG: 'C', LC_ALL: '' }, platform: 'Darwin', appleLocale: 'ja_JP\n' })
  http(on)
  await start($)
  expectLanguage(b, 'ja')
  expect(b.processes).toEqual([{ argv: ['uname', '-s'], timeoutMs: 2000 }, { argv: ['defaults', 'read', '-g', 'AppleLocale'], timeoutMs: 2000 }])
})

test('auto defaults to English off macOS', async ($, on) => {
  const b = boundaries(on, {}, { env: { LANG: 'C', LC_ALL: '' } })
  http(on)
  await start($)
  expectLanguage(b, 'en')
  expect(b.processes.length).toBe(1)
})

test('a failed macOS locale lookup logs the failure and falls back without preventing startup', async ($, on) => {
  const b = boundaries(on, {}, { env: { LANG: 'C', LC_ALL: '' }, platform: 'Darwin', appleFail: true })
  http(on)
  await start($)
  expectLanguage(b, 'en')
  expect(b.logs.some(log => log.includes('locale timed out'))).toBe(true)
  expect((await command($, 'stats')).text).toContain('Auto:')
})

test('dashboard language changes re-resolve auto from current host settings', async ($, on) => {
  const b = boundaries(on, { language: 'pt' }, { language: 'Korean' })
  http(on)
  await start($)
  b.remote({ settings: normalizeSettings({ setupDone: true, language: 'auto' }), revision: 2, stored: true })
  await b.clock.advance(3000)
  expectLanguage(b, 'ko')
  b.setLanguage('Japanese')
  await command($, 'settings')
  const ui = await band($)
  await ui.press({ key: 'bias-1' })
  expectLanguage(b, 'ja')
  expect(b.router().settings.language).toBe('auto')
  await ui.unmount()
})

test('ripple:auto with no tier marker runs general standard on the owner\'s ladder, unjudged, and the pick is logged', async ($, on) => {
  const b = boundaries(on)
  const urls = http(on)
  const judges = judgeStub(on)
  const sent = spawnStub(on)
  await start($)
  const result = await $.agent.spawn(SPAWN)
  expect(result.agentId).toBe('worker-1')
  // The owner's ladder runs general standard on Sol at medium; nothing judged the task.
  expect(sent[0]).toMatchObject({ subagentType: 'gpt-6-1-sol', model: 'gpt-6.1-sol@medium' })
  expect(judges.length).toBe(0)
  // Provider health is still read at request time; no judge is asked, by any route.
  expect(urls).toContain('http://127.0.0.1:9992/api/status')
  expect(urls.some(url => url.includes('typesafe') || url.includes('opencode'))).toBe(false)
  // The only debug line is the pick itself: no error was reported on the way.
  expect(b.logs.length).toBe(1)
  expect(b.logs[0]!.startsWith('ClaudeRipple worker pick: ')).toBe(true)
  expect(JSON.parse(b.logs[0]!.slice('ClaudeRipple worker pick: '.length))).toEqual({
    task: 'Rename variable', domain: 'general', level: 'standard', kind: 'do', rule: 'general', rung: 'standard', position: 1, skipped: [],
    target: { agent: 'gpt-6-1-sol' }, model: 'gpt-6.1-sol@medium', effort: 'medium', by: 'default',
  })
  const persisted = b.files.get('/home/test/.clauderipple/logs/worker-picks.jsonl')!
  expect(persisted.endsWith('\n')).toBe(true)
  expect(persisted.trim().split('\n').length).toBe(1)
  const row = JSON.parse(persisted)
  expect(typeof row.id).toBe('string')
  expect(row).toEqual({
    ...JSON.parse(b.logs[0]!.slice('ClaudeRipple worker pick: '.length)),
    type: 'pick', id: row.id, at: new Date(NOW).toISOString(), promptChars: SPAWN.prompt.length,
  })
  // The worker judge is gone: its keys no longer reach a pick row.
  for (const key of ['verdict', 'judge', 'ms', 'error', 'sure', 'tier']) expect(row).not.toHaveProperty(key)
  const stats = await $.command.run({ command: 'ripple', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 140 }, args: 'stats' })
  expect(stats.text).toContain('standard 1')
})

test('worker pick persistence keeps the last 3,000 lines and concurrent reasoned picks, never the prompt', async ($, on) => {
  const b = boundaries(on, {}, { env: { CLAUDERIPPLE_HOME: '/custom/ripple' }, messages: NAMED })
  http(on)
  const judges = judgeStub(on)
  spawnStub(on)
  const path = '/custom/ripple/logs/worker-picks.jsonl'
  b.files.set(path, Array.from({ length: 3005 }, (_, n) => JSON.stringify({ old: n })).join('\n') + '\n')
  await start($)
  const prompt = '[[ripple: gpt-6-1-sol@xhigh]]\nModel reason: user "Use Sol, Astra"\nPRIVATE_TASK_PROMPT'
  await Promise.all(['first', 'second'].map(label => $.agent.spawn({ ...SPAWN, description: label + 'x'.repeat(220), prompt })))
  const text = b.files.get(path)!
  const rows = text.trim().split('\n').map(line => JSON.parse(line))
  expect(rows.length).toBe(3000)
  expect(rows[0]).toEqual({ old: 7 })
  expect(rows.slice(-2).map(row => row.task).sort()).toEqual(['first' + 'x'.repeat(195), 'second' + 'x'.repeat(194)])
  for (const row of rows.slice(-2)) {
    expect(row).toMatchObject({ by: 'user', namedModel: 'gpt-6-1-sol', source: 'user', model: 'gpt-6.1-sol@xhigh', effort: 'xhigh' })
    expect(row).not.toHaveProperty('rung')
  }
  expect(text).not.toContain('PRIVATE_TASK_PROMPT')
  expect(b.logs.join('\n')).not.toContain('PRIVATE_TASK_PROMPT')
  expect(judges.length).toBe(0)
})

for (const failure of ['read', 'write'] as const) test(`worker log ${failure} failure reports without changing the spawn and later recovers`, async ($, on) => {
  const b = boundaries(on)
  http(on)
  const sent = spawnStub(on)
  const path = '/home/test/.clauderipple/logs/worker-picks.jsonl'
  const previous = JSON.stringify({ previous: true }) + '\n'
  b.files.set(path, previous)
  b.failWorkerLog(failure)
  await start($)
  expect((await $.agent.spawn(SPAWN)).agentId).toBe('worker-1')
  expect(sent.length).toBe(1)
  expect(sent[0]).toMatchObject({ subagentType: 'gpt-6-1-sol', model: 'gpt-6.1-sol@medium' })
  expect(b.logs.some(log => log.includes('worker pick log') && log.includes(`worker log ${failure} denied`))).toBe(true)
  expect(b.files.get(path)).toBe(previous)
  b.failWorkerLog(null)
  await $.agent.spawn(SPAWN)
  expect(b.files.get(path)!.trim().split('\n').length).toBe(2)
})

// A model is named only with its source, and the mod checks each claim before it runs anything.
for (const [label, prompt, said] of [
  ['no Model reason line', '[[ripple: gpt-6-1-sol@high]]\nReview this.', 'No reason was given for the model gpt-6-1-sol'],
  ['a quote the user never said', '[[ripple: gpt-6-1-sol@high]]\nModel reason: user "Use Astra now"\nReview this.', "not in the user's recent messages"],
  ['a name this machine cannot run', '[[ripple: nope-model@high]]\nModel reason: rule CLAUDE.md — always\nReview this.', 'cannot run on this computer'],
] as const) test(`a model marker is refused with ${label}`, async ($, on) => {
  const b = boundaries(on)
  http(on)
  const judges = judgeStub(on)
  const sent = spawnStub(on)
  await start($)
  const result = await $.agent.spawn({ ...SPAWN, prompt })
  expect(result.deny).toContain(said)
  expect(sent.length).toBe(0)
  expect(judges.length).toBe(0)
  expect(b.logs).toEqual([])
  expect(b.files.get('/home/test/.clauderipple/logs/worker-picks.jsonl')).toBeUndefined()
})

// The session names the tier on the prompt's first line; the owner's ladder names the model.
for (const prefix of ['ripple:', '']) for (const [tier, level, kind, rung, agent, model, effort] of [
  ['light', 'light', 'do', 'light', 'deepseek-v4-1-flash', 'deepseek-v4.1-flash@max', 'max'],
  ['standard', 'standard', 'do', 'standard', 'gpt-6-1-sol', 'gpt-6.1-sol@medium', 'medium'],
  ['hard', 'deep', 'do', 'hard', 'gpt-6-astra', 'gpt-6-astra@high', 'high'],
  ['max', 'deep', 'plan', 'plan', 'general-purpose', 'claude-opus-5-5', 'high'],
] as const) test(`${prefix}auto: a [[ripple: ${tier}]] marker runs the ${rung} rung by the session's word`, async ($, on) => {
  const b = boundaries(on)
  http(on)
  const judges = judgeStub(on)
  const sent = spawnStub(on)
  const steps = stepStub(on)
  await start($)
  await $.agent.spawn({ ...SPAWN, subagentType: prefix + 'auto', prompt: `[[ripple: ${tier}]]\n${SPAWN.prompt}` })
  expect(judges.length).toBe(0)
  expect(sent[0]).toMatchObject({ subagentType: agent === 'general-purpose' ? 'ripple:auto' : agent, model, prompt: SPAWN.prompt })
  expect(JSON.parse(b.logs.find(log => log.startsWith('ClaudeRipple worker pick: '))!.slice('ClaudeRipple worker pick: '.length))).toMatchObject({ level, kind, rung, by: 'session', effort })
  expect(JSON.parse(b.files.get('/home/test/.clauderipple/logs/worker-picks.jsonl')!)).toMatchObject({ tier, by: 'session' })
  // Named workers carry effort in their model suffix; Claude's own agent gets it on turn.step.
  if (agent === 'general-purpose') {
    await step($, 'claude-opus-5-5', 'low', 'worker-1')
    expect(steps[0]?.effort).toBe(effort)
  }
})

// A model marker with the user's own words: the mod checks the quote and never reads it as language.
test('a model marker with a quoted user reason runs that model at its @effort, by user, and its outcome joins the pick', async ($, on) => {
  const b = boundaries(on, {}, { messages: [{ role: 'user', text: 'Use Sol, Astra or DeepSeek for this task.', toolUses: [] }] })
  http(on)
  const judges = judgeStub(on)
  const sent = spawnStub(on)
  await start($)
  await $.agent.spawn({ ...SPAWN, prompt: '[[ripple: gpt-6-1-sol@xhigh]]\nModel reason: user "use sol, astra"\nReview the change.' })
  await b.clock.settle()
  // The worker reads neither the marker nor the reason line.
  expect(sent[0]).toMatchObject({ subagentType: 'gpt-6-1-sol', model: 'gpt-6.1-sol@xhigh', prompt: 'Review the change.' })
  expect(judges.length).toBe(0)
  const rows = b.files.get('/home/test/.clauderipple/logs/worker-picks.jsonl')!.trim().split('\n').map(line => JSON.parse(line))
  const pick = rows.find(row => row.type === 'pick')
  expect(pick).toMatchObject({ by: 'user', namedModel: 'gpt-6-1-sol', source: 'user', reason: '"use sol, astra"', domain: 'general', level: 'standard', model: 'gpt-6.1-sol@xhigh', effort: 'xhigh' })
  expect(pick.rung).toBeUndefined()
  // The worker's end joins the same pick.
  await complete($, 'worker-1', 'Reviewed and fixed.')
  const after = b.files.get('/home/test/.clauderipple/logs/worker-picks.jsonl')!.trim().split('\n').map(line => JSON.parse(line))
  expect(after.find(row => row.type === 'outcome')).toMatchObject({ pick: pick.id, agent: 'worker-1', reason: 'answer', aborted: false, ms: 1000, answerChars: 19 })
  // Once: a second completion of the same agent writes no second outcome.
  await complete($, 'worker-1')
  expect(b.files.get('/home/test/.clauderipple/logs/worker-picks.jsonl')!.trim().split('\n').filter(line => line.includes('"outcome"')).length).toBe(1)
})

test('a worker that ends before its spawn is recorded is listed as ended, not running', async ($, on) => {
  const b = boundaries(on)
  http(on)
  judgeStub(on)
  let written: AgentRec[] = []
  on('state.set', { plugin: 'ripple', key: 'agents' }, async ($, e, next) => {
    const result = await next(e)
    written = e.value as AgentRec[]
    return result
  })
  // Its first request fails at once: the end arrives while the spawn hook is still at work.
  const engine = $
  on('agent.spawn', async () => {
    await engine.turn.complete({ turnId: 'turn-1', answer: '', reason: 'error', durationMs: 72, isAborted: false, agentId: 'worker-1' })
    return { model: 'gpt-6.1-sol@high', agentId: 'worker-1' }
  })
  await start($)
  await $.agent.spawn({ ...SPAWN, prompt: '[[ripple: standard]]\nVerify one claim.' })
  await b.clock.settle()
  // Its card keeps the time the run took, which a later resume adds to.
  expect(written.find(a => a.id === 'worker-1')).toMatchObject({ state: 'failed', endedAt: NOW, startedAt: NOW - 72 })
  const rows = b.files.get('/home/test/.clauderipple/logs/worker-picks.jsonl')!.trim().split('\n').map(line => JSON.parse(line))
  expect(rows.find(row => row.type === 'outcome')).toMatchObject({ pick: rows.find(row => row.type === 'pick').id, agent: 'worker-1', reason: 'error', ms: 72 })
})

// 2026-11-07: a SendMessage that woke a finished worker showed it running in the Claude app's
// background list, while its card stayed under "done" with the first run's time.
test('a finished worker a message resumes is running again, its earlier time kept and its pick counted once', async ($, on) => {
  const b = boundaries(on)
  http(on)
  judgeStub(on)
  spawnStub(on)
  const seen = agentWrites(on)
  await start($)
  await $.agent.spawn({ ...SPAWN, prompt: '[[ripple: standard]]\nVerify one claim.' })
  await b.clock.advance(4000)
  await complete($, 'worker-1')
  expect(seen.records().find(a => a.id === 'worker-1')).toMatchObject({ state: 'done' })
  await b.clock.advance(60000)
  const woke = NOW + 64000
  await $.agent.spawn({ ...SPAWN, prompt: 'One more check.', resume: { agentId: 'worker-1' } } as AgentSpawnInput)
  await b.clock.settle()
  const resumed = seen.records().find(a => a.id === 'worker-1')!
  expect(resumed).toMatchObject({ state: 'running', startedAt: woke, ranMs: 4000 })
  expect(resumed.endedAt).toBeUndefined()
  expect(seen.counts()?.live).toBe(1)
  await b.clock.advance(2000)
  await complete($, 'worker-1')
  expect(seen.records().find(a => a.id === 'worker-1')).toMatchObject({ state: 'done', startedAt: woke, endedAt: woke + 2000, ranMs: 4000 })
  expect(b.files.get('/home/test/.clauderipple/logs/worker-picks.jsonl')!.trim().split('\n').filter(line => line.includes('"outcome"')).length).toBe(1)
})

test('a resumed run that ends or calls a tool before its spawn answers is settled once, and a refused wake leaves the card as it was', async ($, on) => {
  const b = boundaries(on)
  http(on)
  judgeStub(on)
  const seen = agentWrites(on)
  const engine = $
  let mode: 'start' | 'fast' | 'deny' = 'start'
  on('agent.spawn', async ($, e) => {
    if (mode === 'deny') return { deny: 'parked' }
    if (mode === 'fast') {
      await engine.tool.call({ tool: 'Bash', command: 'date', agentId: 'worker-1' })
      await engine.turn.complete({ turnId: 'turn-2', answer: 'Again.', reason: 'answer', durationMs: 50, isAborted: false, agentId: 'worker-1' })
    }
    return { model: 'gpt-6.1-sol@high', agentId: 'worker-1' }
  })
  on('tool.call', () => ({ result: 'ok' }))
  await start($)
  await $.agent.spawn({ ...SPAWN, prompt: '[[ripple: standard]]\nVerify one claim.' })
  await b.clock.advance(4000)
  await complete($, 'worker-1')
  mode = 'fast'
  await b.clock.advance(60000)
  await $.agent.spawn({ ...SPAWN, prompt: 'One more check.', resume: { agentId: 'worker-1' } } as AgentSpawnInput)
  await b.clock.settle()
  const settled = seen.records().find(a => a.id === 'worker-1')!
  expect(settled).toMatchObject({ state: 'done', ranMs: 4000 })
  expect(seen.counts()?.live).toBe(0)
  expect(b.files.get('/home/test/.clauderipple/logs/worker-picks.jsonl')!.trim().split('\n').filter(line => line.includes('"outcome"')).length).toBe(1)
  mode = 'deny'
  await b.clock.advance(60000)
  await $.agent.spawn({ ...SPAWN, prompt: 'Refused.', resume: { agentId: 'worker-1' } } as AgentSpawnInput)
  await b.clock.settle()
  expect(seen.records().find(a => a.id === 'worker-1')).toEqual(settled)
  expect(seen.counts()?.live).toBe(0)
})

// 2026-11-24: an agent that ends its turn while its own background command runs is "waiting on its
// own background work" to the engine, and RUNNING in the Claude app (its clock counting from the
// spawn); it may wake by itself when the command ends. The mod ended its card at the turn's end.
const NOTICE = (id: string, status: string, summary: string) => `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n<summary>${summary}</summary>\n</task-notification>`
/** A worker that has started `b-child`, a command left running in the background, at the clock's NOW + 1000. */
async function workerWithChild($: Engine, on: On, background = true, seed: AgentRec[] = []) {
  const b = boundaries(on)
  http(on)
  judgeStub(on)
  // Records the session already holds when it starts (`seed`), until the first one it writes.
  let seeded = seed.length > 0
  if (seeded) on('state.get', { plugin: 'ripple', key: 'agents' }, ($, e, next) => seeded ? { value: { value: seed, version: 0 } } : next(e))
  // A resume the test refuses (`refuse`) after running `during` (something that happens while it is pending).
  const gate: { refuse: boolean; during?: () => Promise<void>; beforeWrite?: (agents: AgentRec[]) => Promise<void>; afterWrite?: (agents: AgentRec[]) => Promise<void> } = { refuse: false }
  on('state.set', { plugin: 'ripple', key: 'agents' }, async ($, e, next) => {
    seeded = false
    await gate.beforeWrite?.(e.value as AgentRec[])
    const result = await next(e)
    await gate.afterWrite?.(e.value as AgentRec[])
    return result
  })
  on('agent.spawn', async ($, e) => {
    if (e.resume && gate.refuse) { await gate.during?.(); return { deny: 'parked' } }
    return { model: e.model ?? 'sonnet', agentId: 'worker-1' }
  })
  const seen = agentWrites(on)
  let tasks: BgTask[] = []
  on('state.set', { plugin: 'ripple', key: 'bgTasks' }, async ($, e, next) => {
    const result = await next(e)
    tasks = e.value as BgTask[]
    return result
  })
  // A `tail` is bound to its agent's final response (no notification follows it); any other command is its own.
  on('tool.call', ($, e) => e.tool === 'Bash' ? { result: { stdout: '', stderr: '', interrupted: false, ...(e.run_in_background ? e.command.includes('tail') ? { backgroundTaskId: 'b-bound', backgroundEndsWithFinalResponse: true } : { backgroundTaskId: 'b-child' } : {}) } } : { result: {} })
  on('classic.Stop', () => ({}))
  await start($)
  await $.agent.spawn({ ...SPAWN, prompt: '[[ripple: standard]]\nWatch a build.' })
  await b.clock.advance(1000)
  if (background) await $.tool.call({ tool: 'Bash', command: 'npm run build', description: 'Build', run_in_background: true, agentId: 'worker-1' })
  const card = () => seen.records().find(a => a.id === 'worker-1')!
  const child = () => tasks.find(task => task.id === 'b-child')
  const bound = () => tasks.find(task => task.id === 'b-bound')
  const answered = (turnId = 'turn-1') => $.turn.complete({ turnId, answer: 'Started it.', reason: 'answer', durationMs: 1000, isAborted: false, agentId: 'worker-1' })
  const notice = (text: string) => $.session.append({ message: { type: 'user', role: 'user', isMeta: true, content: [{ type: 'text', text }] }, door: 'delivery', origin: { kind: 'task-notification' }, uuid: 'u-' + text.length, agentId: 'worker-1' })
  return { b, seen, card, child, bound, answered, notice, gate, tasks: () => tasks }
}
const FINISHED = (id: string, summary: string) => ({ text: NOTICE(id, 'completed', summary), origin: { kind: 'task-notification' }, wait: false }) as const

test('an agent that ends its turn with its own command running stays running with that command, and ends when the command does', async ($, on) => {
  const { b, seen, card, child, answered, notice } = await workerWithChild($, on)
  await b.clock.advance(3000)
  await answered()
  // The Claude app lists it as running: its clock goes on from the spawn, the command stays listed.
  expect(card()).toMatchObject({ state: 'running', waiting: true, startedAt: NOW })
  expect(card().endedAt).toBeUndefined()
  expect(child()).toMatchObject({ state: 'running', agentId: 'worker-1' })
  expect(child()?.settled).toBeUndefined()
  expect(seen.counts()?.live).toBe(1)
  // The engine's own word, which comes a moment after the turn's end, changes nothing.
  await $.prompt.submit({ text: NOTICE('worker-1', 'completed', 'Rename variable is waiting on its own background work'), origin: { kind: 'task-notification' }, wait: false })
  expect(card()).toMatchObject({ state: 'running', waiting: true, startedAt: NOW })
  // A Stop that lists the command but not its worker is no end of either.
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [{ id: 'b-child' }] } as never)
  expect(child()?.state).toBe('running')
  expect(card().state).toBe('running')
  await b.clock.advance(20000)
  await notice(NOTICE('b-child', 'completed', 'Background command "Build" completed (exit code 0)'))
  expect(child()).toMatchObject({ state: 'done', endedAt: NOW + 24000 })
  expect(card()).toMatchObject({ state: 'done', endedAt: NOW + 24000, startedAt: NOW })
  expect(card().waiting).toBeUndefined()
  expect(seen.counts()?.live).toBe(0)
})

test('a waiting agent whose command a Stop no longer holds, or a stop ended, has nothing left to wait on', async ($, on) => {
  const { b, seen, card, child, answered } = await workerWithChild($, on)
  await answered()
  await b.clock.advance(5000)
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [] })
  expect(child()).toMatchObject({ state: 'done', settled: true })
  expect(card()).toMatchObject({ state: 'done', endedAt: NOW + 6000 })
  expect(seen.counts()?.live).toBe(0)
})

test('a waiting agent whose command never reports stays running', async ($, on) => {
  const { b, card, child, answered } = await workerWithChild($, on)
  await answered()
  // One hour of the mod's clocks exceeds the engine's 10,000 waits per advance, not per test.
  for (let i = 0; i < 4; i++) await b.clock.advance(900_000)
  await $.prompt.submit({ text: NOTICE('some-other-task', 'completed', 'Background command "x" completed (exit code 0)'), origin: { kind: 'task-notification' }, wait: false })
  expect(card()).toMatchObject({ state: 'running', waiting: true })
  expect(child()?.state).toBe('running')
})

test('a notification that an agent shown done is waiting returns it to running with its clock, and one that it finished ends it', async ($, on) => {
  // No command of its own is known (one the mod never saw): the notification's words are all there is.
  const { b, seen, card, answered } = await workerWithChild($, on, false)
  await b.clock.advance(2000)
  await answered()
  expect(card()).toMatchObject({ state: 'done', endedAt: NOW + 3000 })
  await b.clock.advance(30)
  await $.prompt.submit({ text: NOTICE('worker-1', 'completed', 'Rename variable is waiting on its own background work'), origin: { kind: 'task-notification' }, wait: false })
  expect(card()).toMatchObject({ state: 'running', waiting: true, startedAt: NOW })
  expect(card().endedAt).toBeUndefined()
  expect(seen.counts()?.live).toBe(1)
  await b.clock.advance(60000)
  await $.prompt.submit({ text: NOTICE('worker-1', 'completed', 'Rename variable finished'), origin: { kind: 'task-notification' }, wait: false })
  expect(card()).toMatchObject({ state: 'done', endedAt: NOW + 63030, startedAt: NOW })
  expect(card().waiting).toBeUndefined()
  expect(seen.counts()?.live).toBe(0)
  // A "finished" word for an agent already done changes nothing.
  await $.prompt.submit({ text: NOTICE('worker-1', 'completed', 'Rename variable finished'), origin: { kind: 'task-notification' }, wait: false })
  expect(card()).toMatchObject({ state: 'done', endedAt: NOW + 63030 })
})

test("a waiting agent's own call is a new run: its clock restarts and the time before it, the wait too, is kept", async ($, on) => {
  const { b, seen, card, child, answered, notice } = await workerWithChild($, on)
  await b.clock.advance(3000)
  await answered()
  await b.clock.advance(40000)
  // The command ended and the engine woke the agent: a tool call, no message sent.
  await $.tool.call({ tool: 'Read', file_path: '/x', agentId: 'worker-1' } as ToolCallInput)
  const woke = NOW + 44000
  expect(card()).toMatchObject({ state: 'running', startedAt: woke, ranMs: 44000, tools: 2 })
  expect(card().waiting).toBeUndefined()
  expect(seen.counts()?.live).toBe(1)
  // Its command's end reaches the woken agent: it runs, so nothing ends.
  await notice(NOTICE('b-child', 'completed', 'Background command "Build" completed (exit code 0)'))
  expect(child()?.state).toBe('done')
  expect(card()).toMatchObject({ state: 'running', startedAt: woke, ranMs: 44000 })
  await b.clock.advance(5000)
  await answered('turn-2')
  expect(card()).toMatchObject({ state: 'done', startedAt: woke, endedAt: woke + 5000, ranMs: 44000 })
  expect(card().waiting).toBeUndefined()
})

test('an agent that ended and calls a tool, or starts a turn, by itself runs again from that moment, its earlier time kept', async ($, on) => {
  const { b, card, answered } = await workerWithChild($, on, false)
  await b.clock.advance(4000)
  await answered()
  expect(card()).toMatchObject({ state: 'done', endedAt: NOW + 5000 })
  await b.clock.advance(10000)
  await $.turn.start({ turnId: 'turn-2', text: 'Background command completed', agentId: 'worker-1' } as never)
  expect(card()).toMatchObject({ state: 'running', startedAt: NOW + 15000, ranMs: 5000 })
  expect(card().endedAt).toBeUndefined()
  await b.clock.advance(1000)
  await $.tool.call({ tool: 'Read', file_path: '/x', agentId: 'worker-1' } as ToolCallInput)
  expect(card()).toMatchObject({ state: 'running', startedAt: NOW + 15000, ranMs: 5000 })
  await b.clock.advance(1000)
  await answered('turn-2')
  expect(card()).toMatchObject({ state: 'done', startedAt: NOW + 15000, endedAt: NOW + 17000, ranMs: 5000 })
})

test('an agent with no command of its own running ends with its turn, and what it left bound to its answer ends with it', async ($, on) => {
  const { b, seen, card, bound, answered } = await workerWithChild($, on, false)
  await $.tool.call({ tool: 'Bash', command: 'tail -f x', run_in_background: true, agentId: 'worker-1' })
  expect(bound()).toMatchObject({ state: 'running', endsWithAgent: true })
  await b.clock.advance(2000)
  await answered()
  expect(card()).toMatchObject({ state: 'done', endedAt: NOW + 3000 })
  expect(card().waiting).toBeUndefined()
  expect(bound()).toMatchObject({ state: 'stopped', endedAt: NOW + 3000 })
  expect(seen.counts()?.live).toBe(0)
})

// Review of 2026-11-24: the engine says "finished" only when the agent has no live background work.
test("the engine's word that a waiting agent finished ends it with its own commands, which no longer tick in the list", async ($, on) => {
  const { b, seen, card, child, answered } = await workerWithChild($, on)
  await answered()
  expect(card()).toMatchObject({ state: 'running', waiting: true })
  expect(child()?.state).toBe('running')
  await b.clock.advance(7000)
  await $.prompt.submit(FINISHED('worker-1', 'Rename variable finished'))
  expect(card()).toMatchObject({ state: 'done', endedAt: NOW + 8000 })
  expect(card().waiting).toBeUndefined()
  // Its command left with it, as at a turn's end for good: a notice that comes later says how it ended.
  expect(child()).toMatchObject({ state: 'done', endedAt: NOW + 8000, settled: true })
  expect(seen.counts()?.live).toBe(0)
})

test('a wait only the notice opened ends at a Stop that lists nothing in flight; one that lists the agent, or running work the mod cannot place, keeps it', async ($, on) => {
  const { b, seen, card, answered } = await workerWithChild($, on, false)
  await answered()
  await $.prompt.submit(FINISHED('worker-1', 'Rename variable is waiting on its own background work'))
  expect(card()).toMatchObject({ state: 'running', waiting: true })
  // The engine still lists the agent: it runs.
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [{ id: 'worker-1' }] } as never)
  expect(card()).toMatchObject({ state: 'running', waiting: true })
  await b.clock.advance(9000)
  // A running command is listed with no owner, which the mod never saw start: it may be the agent's.
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [{ id: 'unseen', type: 'shell', status: 'running', description: 'Build' }] })
  expect(card()).toMatchObject({ state: 'running', waiting: true })
  expect(seen.counts()?.live).toBe(1)
  // Nothing in flight at all: its command's end can never come, so the wait is over.
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [] })
  expect(card()).toMatchObject({ state: 'done', endedAt: NOW + 10000 })
  expect(card().waiting).toBeUndefined()
  expect(seen.counts()?.live).toBe(0)
})

test("a command that ends between a turn's read of the list and its write of the waiting card leaves the agent done", async ($, on) => {
  const { b, seen, card, child, answered, notice, gate } = await workerWithChild($, on)
  let fired = false
  // The notice lands after turn.complete read the running command and before its card is written.
  gate.beforeWrite = async agents => {
    if (!fired && agents.some(a => a.id === 'worker-1' && a.waiting)) {
      fired = true
      await notice(NOTICE('b-child', 'completed', 'Background command "Build" completed (exit code 0)'))
    }
  }
  await b.clock.advance(2000)
  await answered()
  expect(fired).toBe(true)
  expect(child()?.state).toBe('done')
  expect(card()).toMatchObject({ state: 'done' })
  expect(card().waiting).toBeUndefined()
  expect(seen.counts()?.live).toBe(0)
})

test("a refused resume leaves a waiting agent waiting only while a command of its own still runs", async ($, on) => {
  const first = await workerWithChild($, on)
  await first.answered()
  expect(first.card()).toMatchObject({ state: 'running', waiting: true })
  // Refused while the command still runs: the card is as it was.
  first.gate.refuse = true
  await $.agent.spawn({ ...SPAWN, prompt: 'Refused.', resume: { agentId: 'worker-1' } } as AgentSpawnInput)
  await first.b.clock.settle()
  expect(first.card()).toMatchObject({ state: 'running', waiting: true, startedAt: NOW })
  expect(first.child()?.state).toBe('running')
  // The command ends while the next resume is pending, and the engine then refuses it.
  first.gate.during = async () => { await first.notice(NOTICE('b-child', 'completed', 'Background command "Build" completed (exit code 0)')) }
  await first.b.clock.advance(5000)
  await $.agent.spawn({ ...SPAWN, prompt: 'Refused too.', resume: { agentId: 'worker-1' } } as AgentSpawnInput)
  await first.b.clock.settle()
  expect(first.child()?.state).toBe('done')
  expect(first.card()).toMatchObject({ state: 'done' })
  expect(first.card().waiting).toBeUndefined()
  expect(first.seen.counts()?.live).toBe(0)
})

test("a refused resume reconciles a wait whose last command ended right after the wake was written", async ($, on) => {
  const { b, card, child, answered, notice, gate, seen } = await workerWithChild($, on)
  await answered()
  expect(card()).toMatchObject({ state: 'running', waiting: true })
  let fired = false
  // The command's notice lands once the optimistic wake is written, before the resume is refused.
  gate.afterWrite = async agents => {
    const woken = agents.find(a => a.id === 'worker-1')
    if (!fired && woken && !woken.waiting && woken.startedAt !== NOW) {
      fired = true
      await notice(NOTICE('b-child', 'completed', 'Background command "Build" completed (exit code 0)'))
    }
  }
  gate.refuse = true
  await b.clock.advance(5000)
  await $.agent.spawn({ ...SPAWN, prompt: 'Refused.', resume: { agentId: 'worker-1' } } as AgentSpawnInput)
  await b.clock.settle()
  expect(fired).toBe(true)
  expect(child()?.state).toBe('done')
  expect(card()).toMatchObject({ state: 'done' })
  expect(card().waiting).toBeUndefined()
  expect(seen.counts()?.live).toBe(0)
})

test('a waiting card ended by a refused resume counts toward the finished-card limit', async ($, on) => {
  const old: AgentRec[] = Array.from({ length: 40 }, (_, i) => ({ id: 'old-' + i, state: 'done', startedAt: NOW - 500_000 + i, endedAt: NOW - 400_000 + i, cost: 0 }))
  const { b, card, child, answered, notice, gate, seen } = await workerWithChild($, on, true, old)
  await answered()
  expect(seen.records()).toHaveLength(41)
  gate.during = async () => { await notice(NOTICE('b-child', 'completed', 'Background command "Build" completed (exit code 0)')) }
  gate.refuse = true
  await b.clock.advance(5000)
  await $.agent.spawn({ ...SPAWN, prompt: 'Refused.', resume: { agentId: 'worker-1' } } as AgentSpawnInput)
  await b.clock.settle()
  expect(child()?.state).toBe('done')
  expect(card()).toMatchObject({ state: 'done' })
  // Forty finished cards are kept: the oldest of the forty-one is the one dropped.
  expect(seen.records()).toHaveLength(40)
  expect(seen.records().some(a => a.id === 'old-0')).toBe(false)
  expect(seen.records().some(a => a.id === 'old-1')).toBe(true)
})

test('a description that mentions the waiting words does not bring a finished agent back, or keep a waiting one', async ($, on) => {
  const { card, answered } = await workerWithChild($, on, false)
  await answered()
  expect(card()).toMatchObject({ state: 'done' })
  await $.prompt.submit(FINISHED('worker-1', 'Fix an agent is waiting on its own background work finished'))
  expect(card()).toMatchObject({ state: 'done' })
  expect(card().waiting).toBeUndefined()
  await $.prompt.submit(FINISHED('worker-1', 'Rename variable is waiting on its own background work'))
  expect(card()).toMatchObject({ state: 'running', waiting: true })
  // The same mention in a description whose agent finished ends the wait.
  await $.prompt.submit(FINISHED('worker-1', 'Fix an agent is waiting on its own background work finished'))
  expect(card()).toMatchObject({ state: 'done' })
  expect(card().waiting).toBeUndefined()
})

// 2026-10-25: a flat slice(-40) over every record dropped the oldest running worker the moment 41
// ran at once: its card, the band's live count and every later step's tokens and effort vanished.
test('workers all stay listed past forty, counted, and still take their steps during long tools', async ($, on) => {
  const b = boundaries(on)
  http(on)
  judgeStub(on)
  stepStub(on)
  on('tool.call', async () => { await b.clock.sleep(30000); return { result: 'ok' } })
  numberedSpawn(on, 'run-')
  const seen = agentWrites(on)
  await start($)
  for (let i = 1; i <= 41; i++) await $.agent.spawn({ ...SPAWN, subagentType: 'Explore', description: 'Worker ' + i })
  expect(seen.records().map(a => a.id)).toEqual(Array.from({ length: 41 }, (_, i) => 'run-' + (i + 1)))
  expect(seen.records().every(a => a.state === 'running')).toBe(true)
  expect(seen.counts()).toEqual({ live: 41, total: 41 })
  // The oldest keeps its card and its numbers: a step is still added to it.
  await step($, 'claude-opus-5-5', 'high', 'run-1')
  expect(seen.records().find(a => a.id === 'run-1')).toMatchObject({ effort: 'high' })
  expect(seen.records().find(a => a.id === 'run-1')?.usage).toEqual({ input: 100, cached: 40000, cacheWrite: 0, output: 10 })
  // A worker executing a long tool stays running: it must not be the one dropped past forty.
  const input: ToolCallInput = { tool: 'Bash', command: 'npm test', agentId: 'run-2', tool_use_id: 'tool-wait' }
  const waiting = $.tool.call(input)
  await b.clock.settle()
  await b.clock.advance(15000)
  expect(seen.records().find(a => a.id === 'run-2')?.state).toBe('running')
  // A forty-second worker joins them; long-running tools still count as live.
  await $.agent.spawn({ ...SPAWN, subagentType: 'Explore', description: 'Worker 42' })
  expect(seen.records()).toHaveLength(42)
  expect(seen.records().some(a => a.id === 'run-2' && a.state === 'running')).toBe(true)
  expect(seen.counts()).toEqual({ live: 42, total: 42 })
  await b.clock.advance(15000)
  await waiting
  // The band and the pane both count them from that list.
  const bandUi = await band($)
  expect(String((await bandUi.find({ key: 'agents' }))?.props.label)).toContain('42')
  await bandUi.unmount()
  const pane = await $.ui.mount({ plugin: 'ripple', component: 'Pane', requestId: 'ripple-agents', surface: 'terminal', props: { title: 'Agents', isFocused: true, bodyColumns: 100, placement: 'inline', scroll: { offset: 0, bodyRows: 30 }, view: {} } })
  expect(await pane.find({ type: 'Text', text: /42 running/ })).toBeDefined()
})

test('only finished workers are capped, at the newest forty; running ones and the order stay', async ($, on) => {
  const b = boundaries(on)
  http(on)
  judgeStub(on)
  numberedSpawn(on, 'task-')
  const seen = agentWrites(on)
  await start($)
  for (let i = 1; i <= 45; i++) await $.agent.spawn({ ...SPAWN, subagentType: 'Explore', description: 'Task ' + i })
  for (let i = 1; i <= 45; i++) { await b.clock.advance(1000); await complete($, 'task-' + i) }
  expect(seen.records().map(a => a.id)).toEqual(Array.from({ length: 40 }, (_, i) => 'task-' + (i + 6)))
  expect(seen.records().every(a => a.state === 'done')).toBe(true)
  // Two workers run beside them: the finished cap never touches a running record.
  await $.agent.spawn({ ...SPAWN, subagentType: 'Explore', description: 'Live one' })
  await $.agent.spawn({ ...SPAWN, subagentType: 'Explore', description: 'Live two' })
  expect(seen.records().map(a => a.id)).toEqual([...Array.from({ length: 40 }, (_, i) => 'task-' + (i + 6)), 'task-46', 'task-47'])
  // One ending adds to the finished side and drops the oldest finished record, not a live one.
  await b.clock.advance(1000)
  await complete($, 'task-46')
  expect(seen.records()).toHaveLength(41)
  expect(seen.records().filter(a => a.state === 'done').map(a => a.id)).toEqual(Array.from({ length: 40 }, (_, i) => 'task-' + (i + 7)))
  expect(seen.records().some(a => a.id === 'task-47' && a.state === 'running')).toBe(true)
  expect(seen.counts()).toEqual({ live: 1, total: 41 })
})

test('a worker spawned again under the same id is one record, updated in place', async ($, on) => {
  boundaries(on)
  http(on)
  judgeStub(on)
  let n = 0
  on('agent.spawn', ($, e) => { n += 1; return { model: e.model ?? 'sonnet', agentId: n === 2 ? 'worker-2' : 'worker-1' } })
  const seen = agentWrites(on)
  await start($)
  await $.agent.spawn({ ...SPAWN, subagentType: 'Explore', description: 'First run' })
  await $.agent.spawn({ ...SPAWN, subagentType: 'Explore', description: 'Second worker' })
  await complete($, 'worker-1')
  expect(seen.records().find(a => a.id === 'worker-1')?.state).toBe('done')
  await $.agent.spawn({ ...SPAWN, subagentType: 'Explore', description: 'Runs again' })
  expect(seen.records().map(a => a.id)).toEqual(['worker-2', 'worker-1'])
  expect(seen.records().find(a => a.id === 'worker-1')).toMatchObject({ description: 'Runs again', state: 'running' })
  expect(seen.records().find(a => a.id === 'worker-1')?.endedAt).toBeUndefined()
})

test('a background command and a watch are listed from their calls and ended by notice, stop and Stop', async ($, on) => {
  const b = boundaries(on)
  http(on)
  let written: BgTask[] = []
  on('state.set', { plugin: 'ripple', key: 'bgTasks' }, async ($, e, next) => {
    const result = await next(e)
    written = e.value as BgTask[]
    return result
  })
  // The tools' own results as core answers them (claude-code-tools BuiltinToolResults).
  on('tool.call', ($, e) => {
    if (e.tool === 'Bash') return { result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: e.command.includes('dev') ? 'b-dev' : e.command.includes('scrape') ? 'b-scrape' : 'b-test' } }
    if (e.tool === 'Monitor') return { result: { taskId: 'm-log', timeoutMs: 300000 } }
    if (e.tool === 'TaskStop') return { result: { message: 'stopped', task_id: e.task_id!, task_type: 'local_bash' } }
    return { result: {} }
  })
  on('classic.Stop', () => ({}))
  await start($)
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', description: 'Start the dev server', run_in_background: true })
  await $.tool.call({ tool: 'Bash', command: 'npm test', run_in_background: true })
  await $.tool.call({ tool: 'Monitor', command: 'tail -f app.log', description: 'Watch the app log', timeout_ms: 300000 })
  expect(written.map(task => [task.id, task.kind, task.title, task.state])).toEqual([
    ['b-dev', 'shell', 'Start the dev server', 'running'], ['b-test', 'shell', 'npm test', 'running'], ['m-log', 'monitor', 'Watch the app log', 'running'],
  ])
  // A watch's event carries no status and ends nothing; the command's notice says it failed, and how.
  await $.prompt.submit({ text: '<task-notification>\n<task-id>m-log</task-id>\n<event>ready</event>\n</task-notification>', origin: { kind: 'task-notification' }, wait: false })
  await $.prompt.submit({ text: '<task-notification>\n<task-id>b-test</task-id>\n<status>failed</status>\n<summary>Background command "npm test" failed with exit code 1</summary>\n</task-notification>', origin: { kind: 'task-notification' }, wait: false })
  expect(written.find(task => task.id === 'm-log')?.state).toBe('running')
  expect(written.find(task => task.id === 'b-test')).toMatchObject({ state: 'failed', endedAt: NOW, summary: 'Background command "npm test" failed with exit code 1' })
  await $.tool.call({ tool: 'TaskStop', task_id: 'b-dev' })
  expect(written.find(task => task.id === 'b-dev')?.state).toBe('stopped')
  // A worker's command reports its end to that worker's conversation, not to main's prompt.
  await $.tool.call({ tool: 'Bash', command: 'node scrape.mjs', description: 'Search the web', run_in_background: true, agentId: 'w1' })
  expect(written.find(task => task.id === 'b-scrape')).toMatchObject({ agentId: 'w1', state: 'running' })
  const notice = '<task-notification>\n<task-id>b-scrape</task-id>\n<status>failed</status>\n</task-notification>'
  await $.session.append({ message: { type: 'user', role: 'user', isMeta: true, content: [{ type: 'text', text: notice }] }, door: 'delivery', origin: { kind: 'task-notification' }, uuid: 'u-notice', agentId: 'w1' })
  expect(written.find(task => task.id === 'b-scrape')).toMatchObject({ state: 'failed', endedAt: NOW })
  // The watch ended unannounced: a Stop that no longer holds it in flight settles it.
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [] })
  expect(written.find(task => task.id === 'm-log')).toMatchObject({ state: 'done', settled: true })
  await b.clock.settle()
})

// The tier marker's optional domain word names the ladder; words outside the domains keep general.
const DOMAIN_RULES = {
  ui: { mode: 'ladder' as const, rungs: { light: [{ target: { agent: 'gpt-6-astra' }, effort: 'high' as const }], hard: [{ target: { agent: 'gpt-6-1-sol' }, effort: 'high' as const }] } },
  backend: { mode: 'ladder' as const, rungs: { light: [{ target: { agent: 'deepseek-v4-1-flash' }, effort: 'high' as const }], plan: [{ target: { agent: 'gpt-6-astra' }, effort: 'high' as const }] } },
  review: { mode: 'ladder' as const, rungs: { light: [{ target: { agent: 'claude-sonnet-5-5' }, effort: 'high' as const }] } },
}
for (const [word, domain, rule, agent, model] of [
  [null, 'general', 'general', 'deepseek-v4-1-flash', 'deepseek-v4.1-flash@max'],
  ['ui', 'frontend', 'ui', 'gpt-6-astra', 'gpt-6-astra@high'],
  ['frontend', 'frontend', 'ui', 'gpt-6-astra', 'gpt-6-astra@high'],
  ['design', 'design', 'ui', 'gpt-6-astra', 'gpt-6-astra@high'],
  ['backend', 'backend', 'backend', 'deepseek-v4-1-flash', 'deepseek-v4.1-flash@high'],
  ['server', 'backend', 'backend', 'deepseek-v4-1-flash', 'deepseek-v4.1-flash@high'],
  ['review', 'review', 'review', 'ripple:auto', 'claude-sonnet-5-5@high'],
  ['redteam', 'review', 'review', 'ripple:auto', 'claude-sonnet-5-5@high'],
  ['red-team', 'review', 'review', 'ripple:auto', 'claude-sonnet-5-5@high'],
  ['docs', 'general', 'general', 'deepseek-v4-1-flash', 'deepseek-v4.1-flash@max'],
] as const) test(`a [[ripple: light${word ? ' ' + word : ''}]] marker runs the ${rule} ladder's light rung`, async ($, on) => {
  const b = boundaries(on, { domainRules: DOMAIN_RULES })
  http(on)
  const judges = judgeStub(on)
  const sent = spawnStub(on)
  await start($)
  await $.agent.spawn({ ...SPAWN, prompt: `[[ripple: light${word ? ' ' + word : ''}]]\n${SPAWN.prompt}` })
  expect(judges.length).toBe(0)
  expect(sent[0]).toMatchObject({ subagentType: agent, model, prompt: SPAWN.prompt })
  const row = JSON.parse(b.files.get('/home/test/.clauderipple/logs/worker-picks.jsonl')!)
  expect(row).toMatchObject({ rule, domain, level: 'light', rung: 'light', tier: 'light', by: 'session' })
  expect(row.raised).toBeUndefined()
})

test('a review word with no saved review ladder runs the general one', async ($, on) => {
  const b = boundaries(on, {})
  http(on)
  const sent = spawnStub(on)
  await start($)
  await $.agent.spawn({ ...SPAWN, prompt: `[[ripple: light red-team]]\n${SPAWN.prompt}` })
  expect(sent[0]).toMatchObject({ subagentType: 'deepseek-v4-1-flash', model: 'deepseek-v4.1-flash@max', prompt: SPAWN.prompt })
  const row = JSON.parse(b.files.get('/home/test/.clauderipple/logs/worker-picks.jsonl')!)
  expect(row).toMatchObject({ rule: 'general', domain: 'review', level: 'light', rung: 'light', by: 'session' })
})

test('a quoted reason ignores case and spacing, and a quote under three letters is refused', async ($, on) => {
  const b = boundaries(on, {}, { messages: [{ role: 'user', text: 'Please Use   SOL for the review, and use Astra too.', toolUses: [] }] })
  http(on)
  const sent = spawnStub(on)
  await start($)
  await $.agent.spawn({ ...SPAWN, prompt: '[[ripple: gpt-6-1-sol@high]]\nModel reason: user "use sol for"\nReview.' })
  expect(sent[0]).toMatchObject({ subagentType: 'gpt-6-1-sol', model: 'gpt-6.1-sol@high' })
  // "so" is inside the user's words but too short to stand for a model choice.
  const short = await $.agent.spawn({ ...SPAWN, prompt: '[[ripple: gpt-6-astra@high]]\nModel reason: user "so"\nReview.' })
  expect(short.deny).toContain("not in the user's recent messages")
  expect(sent.length).toBe(1)
  expect(b.logs.filter(log => log.startsWith('ClaudeRipple worker pick: ')).length).toBe(1)
})

test('a mode without domain rules uses its general ladder, and a reasoned model still runs over it', async ($, on) => {
  const b = boundaries(on, { domainRules: { ui: DEFAULTS.rules.general }, modes: [{ id: 'plain', name: 'Plain', rungs: DEFAULTS.rules.general.rungs, delegation: 'normal', until: 'none' }], activeMode: 'plain' }, { messages: NAMED })
  http(on)
  const judges = judgeStub(on)
  const sent = spawnStub(on)
  await start($)
  await $.agent.spawn({ ...SPAWN, prompt: '[[ripple: light ui]]\nWork.' })
  await b.clock.settle()
  const rows = b.files.get('/home/test/.clauderipple/logs/worker-picks.jsonl')!.trim().split('\n').map(line => JSON.parse(line))
  // The mode brings no domain rules of its own: the ui word cannot borrow Base's.
  expect(rows.find(row => row.type === 'pick')).toMatchObject({ domain: 'frontend', rule: 'general', mode: 'Plain', tier: 'light', by: 'session' })
  expect(sent[0]).toMatchObject({ subagentType: 'deepseek-v4-1-flash', model: 'deepseek-v4.1-flash@max', prompt: 'Work.' })
  // Back on Base, a model a written rule assigns runs over the ladder, not instead of a refusal.
  b.remote({ settings: normalizeSettings({ setupDone: true, domainRules: { ui: DEFAULTS.rules.general } }), revision: 2, stored: true })
  await b.clock.advance(3000)
  await $.agent.spawn({ ...SPAWN, prompt: '[[ripple: gpt-6-astra@max]]\nModel reason: rule rules/workers.md — UI copy runs on Astra\nWork.' })
  expect(judges.length).toBe(0)
  expect(sent[1]).toMatchObject({ subagentType: 'gpt-6-astra', model: 'gpt-6-astra@max' })
  const after = b.files.get('/home/test/.clauderipple/logs/worker-picks.jsonl')!.trim().split('\n').map(line => JSON.parse(line))
  expect(after.at(-1)).toMatchObject({ by: 'rule', source: 'rule', namedModel: 'gpt-6-astra' })
})

test('the limits row shows Claude\'s plan on a chat that runs on another provider', async ($, on) => {
  const b = boundaries(on, { extras: ['limits'] })
  b.setModel('muse-spark-1.3-contributor')
  // The unified `/api/limits` body: Claude's plan regardless of the chat's routed provider.
  const limits = { providers: [{ provider: 'claude', type: 'anthropic', title: 'Claude', accounts: [{ account: 0, at: NOW, windows: [
    { kind: 'five_hour', used_percent: 1, window_minutes: 300, reset_at: (NOW + 3_600_000) / 1000 },
    { kind: 'seven_day', used_percent: 88, window_minutes: 10080, reset_at: (NOW + 7_200_000) / 1000 },
    { kind: 'scoped', label: 'Fable', used_percent: 2, window_minutes: 10080 },
  ] }] }] }
  on('http.fetch', ($, e, next) => {
    if (e.url.endsWith('/api/mod-settings')) return next(e)
    return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify(e.url.endsWith('/api/limits') ? limits : { requests: [] }) } }
  })
  await start($)
  await b.clock.advance(15000)
  const ui = await band($, 'desktop')
  for (const text of [/^Claude$/, /^88%$/, /^Fable$/]) expect(await ui.find({ type: 'Text', text }), String(text)).toBeDefined()
  await ui.unmount()
})

test('a failed first limits read is tried again at the next tick, not a minute later', async ($, on) => {
  const b = boundaries(on, { extras: ['limits'] })
  const limits = { providers: [{ provider: 'claude', type: 'anthropic', title: 'Claude', accounts: [{ account: 0, at: NOW, windows: [
    { kind: 'seven_day', used_percent: 88, window_minutes: 10080, reset_at: (NOW + 7_200_000) / 1000 },
  ] }] }] }
  let reads = 0
  on('http.fetch', ($, e, next) => {
    if (e.url.endsWith('/api/mod-settings')) return next(e)
    if (e.url.endsWith('/api/limits') && ++reads === 1) return { value: { ok: false, status: 503, headers: {}, text: '' } }
    return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify(e.url.endsWith('/api/limits') ? limits : { requests: [] }) } }
  })
  await start($)
  await b.clock.advance(15000)
  expect(reads).toBeGreaterThan(1)
  const ui = await band($, 'desktop')
  expect(await ui.find({ type: 'Text', text: /^88%$/ })).toBeDefined()
  await ui.unmount()
})

// 2026-10-25: the owner moved the reset times off the band into a pane the limits row opens. The
// row is a button (pressed again it closes), and the pane says each window's share and reset.
test('the limits row opens the limits pane, which says when each window resets', async ($, on) => {
  const b = boundaries(on, { extras: ['limits'] })
  const limits = { providers: [{ provider: 'claude', type: 'anthropic', title: 'Claude', accounts: [{ account: 0, at: NOW, windows: [
    { kind: 'five_hour', used_percent: 28, window_minutes: 300, reset_at: (NOW + 2 * 3_600_000) / 1000 },
    { kind: 'seven_day', used_percent: 8, window_minutes: 10080, reset_at: (NOW + 7 * 86_400_000) / 1000 },
  ] }] }] }
  on('http.fetch', ($, e, next) => {
    if (e.url.endsWith('/api/mod-settings')) return next(e)
    return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify(e.url.endsWith('/api/limits') ? limits : { requests: [] }) } }
  })
  await start($)
  await b.clock.advance(15000)
  const ui = await band($, 'desktop')
  await ui.press({ key: 'limits-open' })
  expect(b.panes.has('ripple-limits')).toBe(true)
  const pane = await $.ui.mount({ plugin: 'ripple', component: 'Pane', requestId: 'ripple-limits', surface: 'terminal', props: { title: 'Limits', isFocused: true, bodyColumns: 100, placement: 'inline', scroll: { offset: 0, bodyRows: 30 }, view: {} } })
  expect(await pane.find({ type: 'Text', text: 'Claude' })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /^(28%|8%)$/ })).toBeDefined()
  // Each reset reads as its local date and time to the minute, and the time left beside it (2026-10-29).
  const said = (await pane.findAll({ type: 'Text' })).map(text => text.text).join('\n')
  expect(/2h left|2시간 남음/.test(said), 'the near reset').toBe(true)
  expect(/7d left|7일 남음/.test(said), 'the far reset').toBe(true)
  expect(/Resets \w{3}, \w{3} \d{1,2}, \d{1,2}:\d\d [AP]M|\d{1,2}월 \d{1,2}일 \([월화수목금토일]\) 오[전후] \d{1,2}:\d\d 초기화/.test(said), 'the moment').toBe(true)
  await pane.unmount()
  await ui.press({ key: 'limits-open' })
  expect(b.panes.has('ripple-limits')).toBe(false)
  await ui.unmount()
})

// 2026-12-11: beside a file tab the app seats a mod pane behind it as a background tab and refuses
// focus, so the first open of the limits, agents and log panes says where it went, once per session.
test('the first open of a side pane on the desktop app says where it went, once, and a close says nothing', async ($, on) => {
  const b = boundaries(on, { language: 'en', extras: ['limits'] })
  const limits = { providers: [{ provider: 'claude', type: 'anthropic', title: 'Claude', accounts: [{ account: 0, at: NOW, windows: [
    { kind: 'five_hour', used_percent: 28, window_minutes: 300, reset_at: (NOW + 2 * 3_600_000) / 1000 },
  ] }] }] }
  on('http.fetch', ($, e, next) => {
    if (e.url.endsWith('/api/mod-settings')) return next(e)
    return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify(e.url.endsWith('/api/limits') ? limits : { requests: [] }) } }
  })
  on('session.surfaces', () => ({ value: ['desktop'] }))
  await start($)
  await b.clock.advance(15000)
  const seat = (name: string) => b.toasts.filter(text => text.includes(`the ${name} pane as a side panel tab`))
  const ui = await band($, 'desktop')
  await ui.press({ key: 'limits-open' })
  expect(seat('ClaudeRipple Limits')).toHaveLength(1)
  expect(seat('ClaudeRipple Limits')[0]).toBe("Opened the ClaudeRipple Limits pane as a side panel tab. If you don't see it, pick it from the tab list (⌄).")
  await ui.press({ key: 'limits-open' }) // closes
  expect(seat('ClaudeRipple Limits')).toHaveLength(1)
  await ui.press({ key: 'limits-open' }) // opens again, same session
  expect(seat('ClaudeRipple Limits')).toHaveLength(1)
  await command($, 'agents')
  expect(seat('ClaudeRipple Agents')).toHaveLength(1)
  await command($, 'agents') // closes
  await command($, 'agents') // reopens
  expect(seat('ClaudeRipple Agents')).toHaveLength(1)
  await $.command.run({ command: 'ripple-log', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 140 }, args: '' })
  expect(seat('Log')).toHaveLength(1) // the band's name for it; the pane's own title is the product name
  await ui.unmount()
})

test('a terminal-only session has no side panel tabs, so a pane open says nothing about one', async ($, on) => {
  const b = boundaries(on, { language: 'en' })
  http(on)
  on('session.surfaces', () => ({ value: ['terminal'] }))
  await start($)
  await command($, 'agents')
  expect(b.panes.has('ripple-agents')).toBe(true)
  expect(b.toasts.some(text => text.includes('side panel tab'))).toBe(false)
})

// 2026-11-09: the pane's cost tile reads the router's request summary for today (from the local
// midnight) and the last seven days (from the midnight six days before), only while the pane is open,
// at most once a minute, and a failed read keeps the last good figure rather than showing a $0.
test('the limits pane reads the day and week cost while it is open, once a minute, and keeps the last good answer', async ($, on) => {
  const b = boundaries(on, { extras: ['limits'] })
  const limits = { providers: [{ provider: 'claude', type: 'anthropic', title: 'Claude', accounts: [{ account: 0, at: NOW, windows: [
    { kind: 'five_hour', used_percent: 28, window_minutes: 300, reset_at: (NOW + 2 * 3_600_000) / 1000 },
  ] }] }] }
  const bucket = (costUsd: number) => ({ count: 4, ok: 4, failed: 0, input: 1, cached: 0, cacheWrite: 0, output: 1, avgMs: 10, cacheHitPercent: 0, conversationTokens: 2, costUsd, unpricedRequests: 0, estimatedRequests: 0 })
  const summaries: string[] = []
  let failing = false
  const midnight = (at: number, back = 0) => { const d = new Date(at); return new Date(d.getFullYear(), d.getMonth(), d.getDate() - back).getTime() }
  on('http.fetch', ($, e, next) => {
    if (e.url.endsWith('/api/mod-settings')) return next(e)
    if (e.url.includes('/api/requests/summary')) {
      summaries.push(e.url)
      if (failing) return { value: { ok: false, status: 503, headers: {}, text: '' } }
      // The week starts earlier than the day: its total is the larger.
      const from = Number(/from=(-?\d+)/.exec(e.url)![1])
      const total = bucket(from === midnight(Number(/to=(\d+)/.exec(e.url)![1])) ? 12.5 : 99)
      return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ total, providers: { anthropic: total }, models: [{ provider: 'anthropic', model: 'claude-opus-5-5', ...total }], earliest: null }) } }
    }
    return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify(e.url.endsWith('/api/limits') ? limits : { requests: [] }) } }
  })
  const paneText = async () => {
    const pane = await $.ui.mount({ plugin: 'ripple', component: 'Pane', requestId: 'ripple-limits', surface: 'terminal', props: { title: 'Limits', isFocused: true, bodyColumns: 100, placement: 'inline', scroll: { offset: 0, bodyRows: 30 }, view: {} } })
    const said = (await pane.findAll({ type: 'Text' })).map(text => String(text.text)).join('\n')
    await pane.unmount()
    return said
  }
  await start($)
  await b.clock.advance(15000)
  // Closed: nothing is asked.
  expect(summaries).toEqual([])
  const ui = await band($, 'desktop')
  await ui.press({ key: 'limits-open' })
  expect(b.panes.has('ripple-limits')).toBe(true)
  expect(summaries.length).toBe(2)
  const asked = summaries.map(url => ({ from: Number(/from=(-?\d+)/.exec(url)![1]), to: Number(/to=(\d+)/.exec(url)![1]) }))
  expect(asked[0]!.from).toBe(midnight(asked[0]!.to))
  expect(asked[1]!.from).toBe(midnight(asked[1]!.to, 6))
  expect(asked[0]!.to).toBe(asked[1]!.to)
  const first = await paneText()
  expect(first).toContain('$12.50')
  expect(first).toContain('$99.00')
  expect(first).toContain('claude-opus-5-5')
  // Within the minute the next ticks ask nothing more.
  await b.clock.advance(30000)
  expect(summaries.length).toBe(2)
  // A minute after a good read it asks again; failing, the last good figures stay and nothing reads $0.
  failing = true
  await b.clock.advance(30000)
  expect(summaries.length).toBe(4)
  const kept = await paneText()
  expect(kept).toContain('$12.50')
  expect(kept).toContain('$99.00')
  expect(kept).not.toContain('$0.00')
  expect(kept).not.toContain('비용을 아직 불러오지 못했습니다.')
  expect(kept).not.toContain('Cost is not available yet.')
  // A failed read is tried again at the next tick, not a minute later.
  await b.clock.advance(15000)
  expect(summaries.length).toBe(6)
  // Closed again: nothing is asked however long it stays closed.
  await ui.press({ key: 'limits-open' })
  expect(b.panes.has('ripple-limits')).toBe(false)
  await b.clock.advance(180000)
  expect(summaries.length).toBe(6)
  await ui.unmount()
})

for (const subagentType of ['Explore', 'Plan', 'statusline-setup', 'claude-code-guide']) test(`${subagentType} stays native in all mode, including its prompt and model`, async ($, on) => {
  boundaries(on, { agentAuto: 'all' })
  http(on)
  const judges = judgeStub(on)
  const sent = spawnStub(on)
  await start($)
  const prompt = '[[ripple: hard]]\nFind the router entry point.'
  await $.agent.spawn({ ...SPAWN, subagentType, model: 'opus', prompt })
  expect(judges.length).toBe(0)
  expect(sent[0]).toEqual({ ...SPAWN, subagentType, prompt, model: 'opus' })
})

test('a tier marker uses the default general ladder when general is inherit', async ($, on) => {
  boundaries(on, { rules: normalizeSettings({ rules: { general: { mode: 'inherit' } } }).rules })
  http(on)
  const judges = judgeStub(on)
  const sent = spawnStub(on)
  await start($)
  await $.agent.spawn({ ...SPAWN, prompt: `[[ripple: standard]]\n${SPAWN.prompt}` })
  expect(sent[0]).toMatchObject({ subagentType: 'gpt-6-1-sol', model: 'gpt-6.1-sol@medium' })
  expect(judges.length).toBe(0)
})

test('a tier marker uses the configured general ladder, then one rung up on a missing worker', async ($, on) => {
  const rules = normalizeSettings({ rules: { general: { mode: 'ladder', rungs: {
    light: { target: { agent: 'missing-worker' }, effort: 'low' },
    standard: { target: { agent: 'gpt-6-astra' }, effort: 'xhigh' },
  } } } }).rules
  const b = boundaries(on, { rules })
  http(on)
  judgeStub(on)
  const sent = spawnStub(on)
  await start($)
  await $.agent.spawn({ ...SPAWN, prompt: `[[ripple: light]]\n${SPAWN.prompt}` })
  expect(sent[0]).toMatchObject({ subagentType: 'gpt-6-astra', model: 'gpt-6-astra@xhigh' })
  expect(b.toasts.some(text => text.includes('missing-worker'))).toBe(true)
  expect(JSON.parse(b.logs[0]!.slice('ClaudeRipple worker pick: '.length))).toMatchObject({ level: 'light', rung: 'standard', by: 'session' })
  const persisted = JSON.parse(b.files.get('/home/test/.clauderipple/logs/worker-picks.jsonl')!)
  expect(persisted).toMatchObject({ level: 'light', rung: 'standard', model: 'gpt-6-astra@xhigh', effort: 'xhigh', by: 'session', tier: 'light' })
  expect(persisted.skipped.length).toBeGreaterThan(0)
  expect(persisted.fallbackReason).toContain('missing-worker')
})

test('exhaustion leaves nothing: a spawn is refused after one rung up, and plan never moves down', async ($, on) => {
  const rules = normalizeSettings({ rules: { general: { mode: 'ladder', rungs: {
    standard: { target: { agent: 'gpt-6-1-sol' }, effort: 'medium' },
    hard: { target: { agent: 'gpt-6-astra' }, effort: 'high' },
    plan: { target: { agent: 'missing-max' }, effort: 'xhigh' },
  } } } }).rules
  const b = boundaries(on, { rules })
  http(on, true)
  const judges = judgeStub(on)
  const sent = spawnStub(on)
  await start($)
  const standard = await $.agent.spawn({ ...SPAWN, prompt: `[[ripple: standard]]\n${SPAWN.prompt}` })
  expect(standard.deny).toContain('No worker on this tier can run now')
  expect(standard.deny).toContain('ChatGPT')
  // Plan has nothing above it: a missing worker there is never saved by a lower rung.
  const plan = await $.agent.spawn({ ...SPAWN, prompt: `[[ripple: max]]\n${SPAWN.prompt}` })
  expect(plan.deny).toContain('No worker on this tier can run now')
  expect(plan.deny).toContain('missing-max')
  expect(b.toasts.some(text => text.includes('ChatGPT'))).toBe(true)
  expect(b.toasts.some(text => text.includes('missing-max'))).toBe(true)
  expect(sent.length).toBe(0)
  expect(judges.length).toBe(0)
})

for (const agentAuto of ['off', 'auto', 'all'] as const) test('only ripple:auto is registered, and takeover respects agentAuto ' + agentAuto, async ($, on) => {
  const { registered } = boundaries(on, { agentAuto })
  http(on)
  const judges = judgeStub(on)
  const sent = spawnStub(on)
  await start($)
  expect([...new Set(registered.map(e => e.name))]).toEqual(agentAuto === 'off' ? [] : ['auto'])
  for (const entry of registered) {
    expect(entry.description).toContain('[[ripple: light]]')
    expect(entry.description).toContain('Model reason:')
    expect(entry.disallowedTools).toEqual(['Agent'])
  }
  await $.agent.spawn(SPAWN)
  expect(sent[0]?.subagentType).toBe(agentAuto === 'off' ? 'ripple:auto' : 'gpt-6-1-sol')
  // A tier agent from a session started before 2026-10-12 is no longer taken over.
  await $.agent.spawn({ ...SPAWN, subagentType: 'ripple:max' })
  expect(sent[1]?.subagentType).toBe('ripple:max')
  await $.agent.spawn({ ...SPAWN, fork: true })
  expect(sent[2]?.subagentType).toBe('ripple:auto')
  expect(judges.length).toBe(0)
})

test('a rung\'s stored backup is dropped on load: ChatGPT exhaustion moves up, then nothing runs', async ($, on) => {
  const rules = normalizeSettings({ rules: { general: { mode: 'ladder', rungs: {
    standard: { target: { agent: 'gpt-6-1-sol' }, effort: 'high', backup: { agent: 'general-purpose', model: 'opus' } },
    hard: { target: { agent: 'gpt-6-astra' }, effort: 'xhigh' },
  } } } }).rules
  const b = boundaries(on, { rules })
  http(on, true)
  judgeStub(on)
  const sent = spawnStub(on)
  await start($)
  const result = await $.agent.spawn(SPAWN)
  // Both ChatGPT rungs are spent and the stored backup on General was dropped on load.
  expect(result.deny).toContain('No worker on this tier can run now')
  expect(sent.length).toBe(0)
  expect(b.toasts.some(t => t.includes('ChatGPT'))).toBe(true)
})

test('without a backup, ChatGPT exhaustion moves one rung up, then refuses the spawn', async ($, on) => {
  const b = boundaries(on)
  http(on, true)
  judgeStub(on)
  const sent = spawnStub(on)
  await start($)
  const result = await $.agent.spawn(SPAWN)
  // Standard is Sol and Hard is Astra, both ChatGPT: nothing is left to run.
  expect(result.deny).toContain('No worker on this tier can run now')
  expect(sent.length).toBe(0)
  expect(b.toasts.some(t => t.includes('ChatGPT'))).toBe(true)
})

test('each spawn refreshes provider health before picking and toasts the exhaustion reason', async ($, on) => {
  const rules = normalizeSettings({ rules: { general: { mode: 'ladder', rungs: {
    standard: [{ target: { agent: 'deepseek-v4-1-flash' }, effort: 'max' }],
    hard: [{ target: { agent: 'gpt-6-astra' }, effort: 'high' }],
  } } } }).rules
  const b = boundaries(on, { language: 'ko', rules })
  let exhausted = false
  let reads = 0
  on('http.fetch', { url: /\/api\/mod-options$/ }, () => {
    reads++
    const providers = MOD_OPTIONS.providers.map(p => p.name === 'deepseek' ? { ...p, usable: !exhausted, ...(exhausted ? { reason: 'insufficient_balance', exhaustedUntil: NOW + 1_800_000 } : {}) } : p)
    return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ ...MOD_OPTIONS, providers }) } }
  })
  http(on)
  judgeStub(on)
  const sent = spawnStub(on)
  await start($)
  await $.agent.spawn(SPAWN)
  expect(sent[0]?.subagentType).toBe('deepseek-v4-1-flash')
  const before = reads
  exhausted = true
  await $.agent.spawn(SPAWN)
  expect(reads).toBeGreaterThan(before)
  expect(sent[1]?.subagentType).toBe('gpt-6-astra')
  expect(b.toasts.some(text => text.includes('deepseek: 잔액 부족'))).toBe(true)
  exhausted = false
  await $.agent.spawn(SPAWN)
  expect(sent[2]?.subagentType).toBe('deepseek-v4-1-flash')
})

test('auto mode preserves the legacy generated-worker fix outside takeover', async ($, on) => {
  const b = boundaries(on, { agentAuto: 'auto' }, { messages: NAMED })
  http(on)
  const judges = judgeStub(on)
  const sent = spawnStub(on)
  await start($)
  await $.agent.spawn({ ...SPAWN, subagentType: 'deepseek-v4-1-flash', model: 'sonnet', prompt: 'Context\n[[ripple: deepseek-v4-1-flash@max]]\nDo the work.' })
  expect(judges.length).toBe(0)
  expect(sent[0]?.model).toBe('deepseek-v4.1-flash@max')
  expect(sent[0]?.prompt).not.toContain('[[ripple:')
  expect(b.toasts.some(t => t.includes('own model') && t.includes('sonnet'))).toBe(true)
})

test('a session pin survives later prompts, authorizes only its model, and releases without persistence', async ($, on) => {
  const b = boundaries(on, { effortAuto: false })
  http(on)
  const judges = judgeStub(on)
  const sent = spawnStub(on)
  await start($)
  await submit($, '이거 솔 시켜')
  let ui = await band($)
  expect(await ui.find({ key: 'delegation-pin' })).toBeUndefined()
  await ui.unmount()
  await submit($, '앞으로 솔로 해')
  await submit($, '다음 작업 구현해')
  await submit($, '테스트도 확인해')
  ui = await band($)
  expect(await ui.find({ type: 'Text', text: /Pinned: .*sol/i })).toBeDefined()
  // The band keeps the person's own sentence that pinned it, beside the pin.
  expect(await ui.find({ type: 'Text', text: /“앞으로 솔로 해” pinned it/ })).toBeDefined()
  await $.agent.spawn({ ...SPAWN, prompt: 'Review.' })
  await $.agent.spawn({ ...SPAWN, subagentType: 'gpt-6-1-sol', prompt: 'Review again.' })
  expect(sent.slice(0, 2).map(spawn => spawn.subagentType)).toEqual(['gpt-6-1-sol', 'gpt-6-1-sol'])
  expect(judges.length).toBe(0)
  // A pin outranks a written rule: the session cannot move the person's standing choice.
  await $.agent.spawn({ ...SPAWN, prompt: '[[ripple: gpt-6-astra]]\nModel reason: rule rules/workers.md — Astra for reviews\nOther model.' })
  expect(sent[2]).toMatchObject({ subagentType: 'gpt-6-1-sol', model: 'gpt-6.1-sol@high' })
  // The person's own words for this task outrank their pin.
  await $.agent.spawn({ ...SPAWN, prompt: '[[ripple: gpt-6-astra@high]]\nModel reason: user "테스트도 확인해"\nCheck the tests.' })
  expect(sent[3]).toMatchObject({ subagentType: 'gpt-6-astra', model: 'gpt-6-astra@high' })
  // A model named with no reason at all is still refused, pin or not.
  const unreasoned = await $.agent.spawn({ ...SPAWN, prompt: '[[ripple: gpt-6-astra]]\nOther model.' })
  expect(unreasoned.deny).toContain('No reason was given for the model gpt-6-astra')
  const picks = b.files.get('/home/test/.clauderipple/logs/worker-picks.jsonl')!.trim().split('\n').map(line => JSON.parse(line))
  expect(picks[0]).toMatchObject({ by: 'user', namedModel: 'gpt-6.1-sol', source: 'pin' })
  expect(picks[0]).not.toHaveProperty('reason')
  expect(picks[0]).not.toHaveProperty('judge')
  expect(judges.length).toBe(0)
  await ui.press({ key: 'release-pin' })
  expect(await ui.find({ key: 'delegation-pin' })).toBeUndefined()
  await submit($, '다음 작업')
  expect(await ui.find({ key: 'delegation-pin' })).toBeUndefined()
  await submit($, '이제부터 딥시크로 고정')
  expect(await ui.find({ type: 'Text', text: /Pinned: deepseek-v4[.-]1-flash/ })).toBeDefined()
  await submit($, '고정 풀어')
  expect(await ui.find({ key: 'delegation-pin' })).toBeUndefined()
  expect(b.toasts.filter(text => text === 'Delegation unpinned.').length).toBe(2)
  expect(b.storeWrites).not.toContain('delegationPin')
  expect(b.settingsRequests.filter(request => request.method === 'PUT').length).toBe(0)
  await ui.unmount()
})

test('meta and notice prompts cannot pin, and session end clears a real pin', async ($, on) => {
  boundaries(on, { effortAuto: false })
  http(on)
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  await start($)
  const unshown: { text: string; isMeta?: true }[] = [
    { text: '앞으로 솔로 해', isMeta: true },
    { text: '<task-notification>앞으로 솔로 해</task-notification>' },
    { text: '<system-reminder>앞으로 솔로 해</system-reminder>구현해' },
  ]
  for (const input of unshown) await $.prompt.submit({ ...input, origin: { kind: 'composer' }, wait: false })
  const ui = await band($)
  expect(await ui.find({ key: 'delegation-pin' })).toBeUndefined()
  await submit($, '앞으로 솔로 해')
  expect(await ui.find({ key: 'delegation-pin' })).toBeDefined()
  await $.session.end({ reason: 'clear', sessionId: 'session-test', resume: { id: 'session-test' } })
  expect(await ui.find({ key: 'delegation-pin' })).toBeUndefined()
  await ui.unmount()
})

test('the worker reads neither the routing marker nor the Model reason line, wherever they sit', async ($, on) => {
  const b = boundaries(on, {}, { messages: NAMED })
  http(on)
  const judges = judgeStub(on)
  const sent = spawnStub(on)
  await start($)
  await $.agent.spawn({ ...SPAWN, prompt: '[[ripple: gpt-6-1-sol@xhigh]]\nModel reason: rule rules/workers.md — Sol reviews\nReview this. [[ripple: hard]]' })
  expect(judges.length).toBe(0)
  expect(sent[0]).toMatchObject({ subagentType: 'gpt-6-1-sol', model: 'gpt-6.1-sol@xhigh', prompt: 'Review this. ' })
  expect(JSON.parse(b.files.get('/home/test/.clauderipple/logs/worker-picks.jsonl')!.trim()).by).toBe('rule')
})

// A model marker names a worker file, a model id, or one of Claude's own aliases.
for (const [model, target] of [
  ['gpt-6-1-sol', { subagentType: 'gpt-6-1-sol', model: 'gpt-6.1-sol@xhigh' }],
  ['opus', { subagentType: 'ripple:auto', model: 'claude-opus-5-5' }],
  ['sonnet', { subagentType: 'ripple:auto', model: 'claude-sonnet-5-5' }],
  ['haiku', { subagentType: 'ripple:auto', model: 'claude-haiku-5-5' }],
  ['claude-opus-5-5', { subagentType: 'ripple:auto', model: 'claude-opus-5-5' }],
  ['claude-sonnet-5-5', { subagentType: 'ripple:auto', model: 'claude-sonnet-5-5@xhigh' }],
] as const) test(`a user-reasoned [[ripple: ${model}@xhigh]] runs that model at xhigh, by user`, async ($, on) => {
  const b = boundaries(on, {}, { messages: [{ role: 'user', text: '솔한테 시켜', toolUses: [] }] })
  http(on)
  const judges = judgeStub(on)
  const sent = spawnStub(on)
  const steps = stepStub(on)
  let records: AgentRec[] = []
  on('state.set', { plugin: 'ripple', key: 'agents' }, async ($, e, next) => { records = e.value as AgentRec[]; return next(e) })
  await start($)
  await $.agent.spawn({ ...SPAWN, prompt: `[[ripple: ${model}@xhigh]]\nModel reason: user "솔한테 시켜"\nReview this.` })
  expect(judges.length).toBe(0)
  expect(sent[0]).toMatchObject(target)
  const row = JSON.parse(b.files.get('/home/test/.clauderipple/logs/worker-picks.jsonl')!.trim())
  expect(row).toMatchObject({ by: 'user', namedModel: model, source: 'user', effort: 'xhigh' })
  expect(row).not.toHaveProperty('judge')
  // Claude's own agent gets its effort on turn.step; a routed worker's is in the model suffix.
  if (target.subagentType === 'ripple:auto') {
    // Resolve the exact definition selected by the outgoing spawn, not just the requested model.
    const definition = b.registered.find(spec => 'ripple:' + spec.name === sent[0]?.subagentType)
    expect(definition).toBeDefined()
    expect(definition?.disallowedTools).toContain('Agent')
    await step($, 'claude-opus-5-5', 'low', 'worker-1')
    expect(steps[0]?.effort).toBe('xhigh')
    const rec = records.find(a => a.id === 'worker-1')
    expect(rec?.type).toBe('ripple:auto')
    expect(rec?.provider).toBe('anthropic')
    expect(rec?.effort).toBe('xhigh')
  }
})

// #140: a Claude worker's first step runs as soon as its spawn's next() answers, before the spawn hook has
// stored the worker's record. Each new record is stepped from inside its own write, which is that window.
function firstStepsBeforeRecord(on: On, engine: Engine) {
  const stepped = new Set<string>()
  on('state.set', { plugin: 'ripple', key: 'agents' }, async (_, e, next) => {
    for (const a of e.value as AgentRec[]) {
      if (!a.pick || stepped.has(a.id)) continue
      stepped.add(a.id)
      await step(engine, 'claude-opus-5-5', 'low', a.id)
    }
    return next(e)
  })
}
const REASONED = { messages: [{ role: 'user' as const, text: '솔한테 시켜', toolUses: [] }] }

test('a Claude worker\'s first step carries the effort it was picked at, before its record is stored (#140)', async ($, on) => {
  boundaries(on, {}, REASONED)
  http(on)
  judgeStub(on)
  const sent = spawnStub(on)
  const steps = stepStub(on, null)
  firstStepsBeforeRecord(on, $)
  await start($)
  await $.agent.spawn({ ...SPAWN, prompt: '[[ripple: opus@xhigh]]\nModel reason: user "솔한테 시켜"\nReview this.' })
  expect(sent[0]).toMatchObject({ subagentType: 'ripple:auto', model: 'claude-opus-5-5' })
  expect(steps.map(s => [s.agentId, s.effort])).toEqual([['worker-1', 'xhigh']])
})

test('two Claude workers spawned together each keep their own picked effort on their first step (#140)', async ($, on) => {
  boundaries(on, {}, REASONED)
  http(on)
  judgeStub(on)
  on('agent.spawn', ($, e) => ({ model: e.model ?? 'claude-opus-5-5', agentId: e.prompt.includes('parser') ? 'worker-parser' : 'worker-cache' }))
  const steps = stepStub(on, null)
  firstStepsBeforeRecord(on, $)
  await start($)
  await Promise.all([
    $.agent.spawn({ ...SPAWN, description: 'Parser review', prompt: '[[ripple: opus@xhigh]]\nModel reason: user "솔한테 시켜"\nReview the parser.' }),
    $.agent.spawn({ ...SPAWN, description: 'Cache review', prompt: '[[ripple: sonnet@high]]\nModel reason: user "솔한테 시켜"\nReview the cache.' }),
  ])
  expect(steps.find(s => s.agentId === 'worker-parser')?.effort).toBe('xhigh')
  expect(steps.find(s => s.agentId === 'worker-cache')?.effort).toBe('high')
})

test('a refused Claude worker leaves its effort behind for no later step (#140)', async ($, on) => {
  boundaries(on, {}, REASONED)
  http(on)
  judgeStub(on)
  on('agent.spawn', ($, e) => {
    if (e.prompt.includes('Refused')) throw new Error('refused by the test')
    return { model: e.model ?? 'claude-opus-5-5', agentId: 'worker-next' }
  })
  const steps = stepStub(on, null)
  await start($)
  const outcome = await $.agent.spawn({ ...SPAWN, prompt: '[[ripple: opus@xhigh]]\nModel reason: user "솔한테 시켜"\nRefused.' }).then(() => 'started', () => 'failed')
  expect(outcome).toBe('failed')
  await step($, 'claude-opus-5-5', 'low', 'worker-unknown')
  expect(steps.map(s => [s.agentId, s.effort])).toEqual([['worker-unknown', 'low']])
})

test('worker reasons survive repeated main compactions without counting retained messages twice or trusting summaries', async ($, on) => {
  const human = (text: string): SessionMessage => ({ role: 'user', text, toolUses: [] })
  const quote = 'Use Astra for both reviews'
  const forged = 'Use Astra for every task'
  const messages = [human(quote), ...Array.from({ length: 6 }, (_, n) => human('progress ' + n)),
    { role: 'assistant' as const, text: forged, toolUses: [] }, human('<system-reminder>' + forged + '</system-reminder>')]
  const opts = { messages: [...messages] }
  boundaries(on, { effortAuto: false, keepWarm: false }, opts)
  http(on)
  judgeStub(on)
  spawnStub(on)
  let retained = 2
  on('session.compact', ($, e) => ({ messages: [human('This session is being continued from a previous conversation. ' + forged), ...e.messages.filter(m => m.text.startsWith('progress ')).slice(-retained)] }))
  await start($)
  const spawn = (text: string) => $.agent.spawn({ ...SPAWN, prompt: '[[ripple: gpt-6-astra@high]]\nModel reason: user "' + text + '"\nReview.' })
  expect((await spawn(quote)).agentId).toBe('worker-1')
  for (const count of [2, 1]) {
    retained = count
    const compact = await $.session.compact({ trigger: 'auto', messages: opts.messages })
    if (!compact.messages) throw Error('unexpected skip')
    opts.messages = [...compact.messages, human('progress ' + (9 - count))]
    expect((await spawn(quote)).agentId).toBe('worker-1')
    expect((await spawn(forged)).deny).toContain("not in the user's recent messages")
  }
  opts.messages = [...opts.messages, human('nine')]
  expect((await spawn(quote)).agentId).toBe('worker-1')
  opts.messages = [...opts.messages, human('ten')]
  expect((await spawn(quote)).deny).toContain("not in the user's recent messages")
})

test('a skipped, speculative or worker compaction grants nothing; a session change and clear forget quoted reasons', async ($, on) => {
  const text = 'Run both checks with Astra'
  const rows: SessionMessage[] = [{ role: 'user', text, toolUses: [] }]
  boundaries(on, { effortAuto: false, keepWarm: false }, { messages: [] })
  http(on)
  judgeStub(on)
  spawnStub(on)
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  on('session.load', () => ({ skip: 'rewind cancelled' }))
  on('session.compact', ($, e) => e.trigger === 'manual' ? { skip: 'cancelled' } : { messages: [{ role: 'user', text: 'This session is being continued from a previous conversation.', toolUses: [] }] })
  await start($)
  const spawn = () => $.agent.spawn({ ...SPAWN, prompt: '[[ripple: gpt-6-astra@high]]\nModel reason: user "' + text + '"\nReview.' })
  await $.session.compact({ trigger: 'auto', messages: rows, agentId: 'worker' })
  await $.session.compact({ trigger: 'precompute', messages: rows })
  await $.session.compact({ trigger: 'manual', messages: rows })
  expect((await spawn()).deny).toContain("not in the user's recent messages")
  await $.session.compact({ trigger: 'auto', messages: rows })
  expect((await spawn()).agentId).toBe('worker-1')
  await $.session.load({ id: 'session-test', messages: MESSAGES })
  expect((await spawn()).agentId).toBe('worker-1')
  await $.classic.SessionStart({ source: 'resume', session_id: 'other-chat', seconds_since_last_response: 120, prompt_cache_likely_expired: false, model: 'claude-opus-5-5' })
  expect((await spawn()).deny).toContain("not in the user's recent messages")
  await $.session.compact({ trigger: 'auto', messages: rows })
  expect((await spawn()).agentId).toBe('worker-1')
  await $.session.end({ reason: 'clear', sessionId: 'session-test', resume: { id: 'session-test' } })
  expect((await spawn()).deny).toContain("not in the user's recent messages")
})

test('a user reason is checked against the last ten human messages and the last two prompts', async ($, on) => {
  const older = 'an older line'
  const tenth = 'the tenth line says Sol'
  boundaries(on, { effortAuto: false }, { messages: [
    { role: 'user' as const, text: older, toolUses: [] },
    ...Array.from({ length: 10 }, (_, n) => ({ role: 'user' as const, text: n === 0 ? tenth : `line ${n}`, toolUses: [] })),
  ] })
  http(on)
  const judges = judgeStub(on)
  const sent = spawnStub(on)
  await start($)
  // Eleven human messages: the oldest is outside the ten the check reads.
  const tooOld = await $.agent.spawn({ ...SPAWN, prompt: `[[ripple: gpt-6-1-sol@high]]\nModel reason: user "${older}"\nReview.` })
  expect(tooOld.deny).toContain("not in the user's recent messages")
  await $.agent.spawn({ ...SPAWN, prompt: `[[ripple: gpt-6-1-sol@high]]\nModel reason: user "${tenth}"\nReview.` })
  expect(sent[0]).toMatchObject({ subagentType: 'gpt-6-1-sol' })
  // A prompt sent this turn is heard too, even before it reaches the session's messages.
  await submit($, 'Use Astra for this review', 'turn-1')
  await $.agent.spawn({ ...SPAWN, prompt: '[[ripple: gpt-6-astra@high]]\nModel reason: user "use astra for this"\nReview.' })
  expect(sent[1]).toMatchObject({ subagentType: 'gpt-6-astra' })
  expect(judges.length).toBe(0)
  expect(sent.length).toBe(2)
})

for (const [label, spawn, expected] of [
  ['a worker agent called directly', { subagentType: 'gpt-6-1-sol', prompt: '[[ripple: hard]]\nFix the race.' }, { subagentType: 'gpt-6-1-sol' }],
  ['general-purpose given a model', { subagentType: 'general-purpose', model: 'sonnet', prompt: '[[ripple: hard]]\nFix the race.' }, { subagentType: 'general-purpose', model: 'claude-sonnet-5-5' }],
] as const) test(`${label} runs as the main chat picked it`, async ($, on) => {
  boundaries(on, { agentAuto: 'auto' })
  http(on)
  judgeStub(on)
  const sent = spawnStub(on)
  await start($)
  await $.agent.spawn({ ...SPAWN, ...spawn })
  expect(sent[0]).toMatchObject(expected)
  expect(sent[0]?.subagentType).not.toBe('gpt-6-astra')
})

test("a Workflow's ripple:auto whose marker names a worker runs on that worker's model; a tier marker or none is left alone", async ($, on) => {
  // 2026-10-23: 31 Workflow workers sent as ripple:auto with [[ripple: gpt-6-1-sol@medium]] ran on Sol
  // through the router but showed as Opus 5.5, and their later turns lost the marker.
  boundaries(on, {}, { messages: MESSAGES })
  http(on)
  const judges = judgeStub(on)
  const sent = spawnStub(on)
  await start($)
  // A workflow agent's spawn carries the run it belongs to (AgentSpawnInput.workflow).
  const WORKFLOW: AgentSpawnInput = { ...SPAWN, workflow: { runId: 'workflow-test', agentIndex: 0 } }
  await $.agent.spawn({ ...WORKFLOW, prompt: "[[ripple: gpt-6-1-sol@medium]]\nWrite the review." })
  // The engine keeps a workflow agent's type and description; its model is what can change.
  expect(sent[0]).toMatchObject({ subagentType: "ripple:auto", prompt: "Write the review.", model: "gpt-6.1-sol@medium", description: "Rename variable" })
  await $.agent.spawn({ ...WORKFLOW, prompt: "[[ripple: hard]]\nWrite the review." })
  expect(sent[1]?.model).toBeUndefined()
  await $.agent.spawn({ ...WORKFLOW, prompt: "Write the review." })
  expect(sent[2]?.model).toBeUndefined()
  expect(judges.length).toBe(0)
})

test('a model the session proposed in chat is never a reason: a worker called by type needs its own', async ($, on) => {
  const b = boundaries(on, { agentAuto: 'all' }, { messages: [
    { role: 'user', text: '이 문구들 다듬어 줘', toolUses: [] },
    { role: 'assistant', text: '솔에게 교정안을 받겠습니다. 진행할까요?', toolUses: [] },
    { role: 'user', text: 'ㄱㄱ', toolUses: [] },
  ] })
  http(on)
  const judges = judgeStub(on)
  const sent = spawnStub(on)
  await start($)
  // The assistant's suggestion and a two-letter go-ahead authorize nothing.
  const named = await $.agent.spawn({ ...SPAWN, subagentType: 'gpt-6-1-sol', prompt: 'Model reason: user "ㄱㄱ"\nPropose fixes.' })
  expect(named.deny).toContain("not in the user's recent messages")
  // The ladder still runs the task when no model is named.
  await $.agent.spawn({ ...SPAWN, prompt: 'Propose fixes.' })
  expect(judges.length).toBe(0)
  expect(sent[0]).toMatchObject({ subagentType: 'gpt-6-1-sol', model: 'gpt-6.1-sol@medium', prompt: 'Propose fixes.' })
  expect(b.logs.filter(text => text.startsWith('ClaudeRipple worker pick: ')).length).toBe(1)
})

test('the default tier uses the standard rung, and a missing worker moves one rung up', async ($, on) => {
  const rules = normalizeSettings({ rules: { general: { mode: 'ladder', rungs: {
    standard: { target: { agent: 'missing-worker' }, effort: 'medium' }, hard: { target: { agent: 'general-purpose', model: 'sonnet' }, effort: 'high' },
  } } } }).rules
  boundaries(on, { rules })
  http(on, true)
  const judges = judgeStub(on)
  const sent = spawnStub(on)
  await start($)
  await $.agent.spawn(SPAWN)
  expect(sent[0]).toMatchObject({ subagentType: 'ripple:auto', model: 'claude-sonnet-5-5' })
  expect(judges.length).toBe(0)
  const debug = await $.command.run({ command: 'ripple', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 140 }, args: 'debug' })
  expect(debug.text).toContain('"effort": "high"')
  expect(debug.text).toContain('"rung": "hard"')
  expect(debug.text).toContain('"by": "default"')
})

test('a written rule assigns the model like a user ask, needing no quote', async ($, on) => {
  const b = boundaries(on)
  http(on)
  const judges = judgeStub(on)
  const sent = spawnStub(on)
  await start($)
  await $.agent.spawn({ ...SPAWN, prompt: '[[ripple: gpt-6-astra@high]]\nModel reason: rule memory/translation.md — 번역 초안은 아스트라\nReview the draft.' })
  expect(sent[0]).toMatchObject({ subagentType: 'gpt-6-astra', model: 'gpt-6-astra@high', prompt: 'Review the draft.' })
  expect(judges.length).toBe(0)
  const row = JSON.parse(b.files.get('/home/test/.clauderipple/logs/worker-picks.jsonl')!)
  expect(row).toMatchObject({ by: 'rule', source: 'rule', namedModel: 'gpt-6-astra', reason: 'memory/translation.md — 번역 초안은 아스트라' })
  expect(row).not.toHaveProperty('judge')
})

test('an empty or shapeless rule reason is refused; a file and a rule run', async ($, on) => {
  boundaries(on)
  http(on)
  const sent = spawnStub(on)
  await start($)
  for (const rule of ['', 'CLAUDE.md', 'rules/workers.md —', 'translate first']) {
    const refused = await $.agent.spawn({ ...SPAWN, prompt: `[[ripple: gpt-6-astra@high]]\nModel reason: rule ${rule}\nReview.` })
    expect(refused.deny).toContain('No reason was given for the model gpt-6-astra')
  }
  expect(sent.length).toBe(0)
  await $.agent.spawn({ ...SPAWN, prompt: '[[ripple: gpt-6-astra@high]]\nModel reason: rule CLAUDE.md — always use Astra\nReview.' })
  expect(sent.length).toBe(1)
  expect(sent[0]).toMatchObject({ subagentType: 'gpt-6-astra', model: 'gpt-6-astra@high', prompt: 'Review.' })
})

test('a managed spawn is refused when its worker policy cannot be read; an engine spawn still runs once', async ($, on) => {
  const b = boundaries(on)
  http(on)
  const sent = spawnStub(on)
  b.files.set('/home/test/.clauderipple/generated-agents.json', '{ not json')
  await start($)
  const managed = await $.agent.spawn(SPAWN)
  expect(managed.deny).toContain('ClaudeRipple:')
  expect(sent.length).toBe(0)
  expect(b.logs.some(log => log.includes('agent.spawn prepare'))).toBe(true)
  // A native agent is the engine's: the same broken catalogue does not stop it, and its own
  // post-execution record failing must not run it a second time.
  await $.agent.spawn({ ...SPAWN, subagentType: 'Explore' })
  expect(sent.length).toBe(1)
  expect(sent[0]?.subagentType).toBe('Explore')
})

test('the logged reason keeps only its first 200 characters', async ($, on) => {
  const b = boundaries(on)
  http(on)
  spawnStub(on)
  await start($)
  const rule = 'rules/workers.md — ' + 'x'.repeat(300)
  await $.agent.spawn({ ...SPAWN, prompt: `[[ripple: opus@max]]\nModel reason: rule ${rule}\nInvestigate.` })
  const row = JSON.parse(b.files.get('/home/test/.clauderipple/logs/worker-picks.jsonl')!)
  expect(row.reason).toBe(rule.slice(0, 200))
  expect(row.reason).toHaveLength(200)
})

test('a named model that cannot run now falls to the ladder and says why', async ($, on) => {
  const b = boundaries(on, { language: 'ko' }, { messages: NAMED })
  let deepseek = true
  on('http.fetch', { url: /\/api\/mod-options$/ }, () => ({ value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ ...MOD_OPTIONS, providers: MOD_OPTIONS.providers.map(p => p.name === 'deepseek' ? { ...p, usable: deepseek, ...(!deepseek ? { reason: 'insufficient_balance', exhaustedUntil: NOW + 1_800_000 } : {}) } : p) }) } }))
  http(on)
  deepseek = false
  const sent = spawnStub(on)
  await start($)
  await $.agent.spawn({ ...SPAWN, prompt: '[[ripple: deepseek-v4-1-flash@max]]\nModel reason: user "Use Sol, Astra"\nReview.' })
  // The named worker is spent: the ladder's standard rung runs, and the toast names the spent model.
  expect(sent[0]).toMatchObject({ subagentType: 'gpt-6-1-sol', model: 'gpt-6.1-sol@medium' })
  expect(b.toasts.some(text => text.includes('deepseek-v4.1-flash') && text.includes('지금 실행할 수 없습니다'))).toBe(true)
  const row = JSON.parse(b.files.get('/home/test/.clauderipple/logs/worker-picks.jsonl')!)
  // The ladder chose what ran; the model asked for and its source stay beside the reason.
  expect(row).toMatchObject({ by: 'default', namedModel: 'deepseek-v4-1-flash', source: 'user' })
  expect(row.fallbackReason).toContain('지금 실행할 수 없습니다')
})

test('a Model reason line never reaches a worker the mod does not route', async ($, on) => {
  boundaries(on, { agentAuto: 'auto' })
  http(on)
  const sent = spawnStub(on)
  await start($)
  await $.agent.spawn({ ...SPAWN, subagentType: 'gpt-6-1-sol', prompt: '[[ripple: gpt-6-1-sol@high]]\nModel reason: rule memory/x.md — review is Sol\nReview.' })
  expect(sent[0]?.prompt).not.toContain('Model reason')
  expect(sent[0]?.prompt).toContain('Review.')
})

test('Zen Jev uses the exact config authorization and first Jev model with CLAUDERIPPLE_HOME', async ($, on) => {
  const paths: string[] = []
  const config = { ...CONFIG, providers: { ...CONFIG.providers, 'opencode-zen': { headers: { authorization: 'Bearer zen-config-key' }, models: [{ id: 'other' }, { id: 'jev-1.13' }, { id: 'jev-latest' }] } } }
  boundaries(on, { judge: 'jev', jevSource: 'zen' }, { env: { CLAUDERIPPLE_HOME: '/custom/ripple' }, config, paths })
  const sent: { url: string; body?: string; headers?: Readonly<Record<string, string>> }[] = []
  http(on, false, config, e => sent.push({ url: e.url, body: e.init?.body, headers: e.init?.headers }))
  const haiku = judgeStub(on)
  await start($)
  await submit($)
  expect(sent.length).toBe(1)
  expect(sent[0]?.headers?.authorization).toBe('Bearer zen-config-key')
  expect(JSON.parse(sent[0]!.body!)).toMatchObject({ model: 'jev-1.13', questions: { effort: { type: 'choice' } } })
  expect(haiku.length).toBe(0)
  expect(paths).toContain('/custom/ripple/config.json')
  await command($, 'settings')
  const ui = await band($)
  expect(await ui.find({ key: 'jev-key' })).toBeUndefined()
  expect(await ui.find({ key: 'jev-test' })).toBeUndefined()
  expect(await ui.find({ key: 'jev-source-zen' })).toBeUndefined()
  await ui.unmount()
})

test('Zen without a key explains the missing key and falls back to Haiku', async ($, on) => {
  const b = boundaries(on, { judge: 'jev', jevSource: 'zen' })
  const urls = http(on)
  const haiku = judgeStub(on, '{"effort":"medium","why":"fallback"}')
  await start($)
  await submit($)
  expect(haiku.length).toBe(1)
  expect(urls.some(url => url.includes('opencode.ai'))).toBe(false)
  expect(b.toasts.some(text => text.includes('No OpenCode Zen authorization key'))).toBe(true)
})

test('provider off refuses a user-named target; no enabled provider refuses the ladder', async ($, on) => {
  const b = boundaries(on, { agentAuto: 'all', providers: { chatgpt: false, deepseek: false, anthropic: false } }, { messages: NAMED })
  http(on)
  const sent = spawnStub(on)
  await start($)
  // The named model's provider is switched off: refused, even with a sound reason.
  const explicit = await $.agent.spawn({ ...SPAWN, subagentType: 'gpt-6-1-sol', prompt: 'Model reason: user "Use Sol, Astra"\nDo it.' })
  expect(explicit.deny).toContain('switched off')
  const automatic = await $.agent.spawn(SPAWN)
  expect(automatic.deny).toContain('No worker on this tier can run now')
  expect(b.toasts.some(text => text.includes('No worker on this tier can run now'))).toBe(true)
  expect(sent.length).toBe(0)
})

test('a project agent called by type in all mode takes the ladder and needs no reason', async ($, on) => {
  boundaries(on, { agentAuto: 'all' })
  http(on)
  const judges = judgeStub(on)
  const sent = spawnStub(on)
  await start($)
  await $.agent.spawn({ ...SPAWN, subagentType: 'opus-xhigh', model: 'opus', prompt: '[[ripple: hard]]\nInvestigate.' })
  expect(judges.length).toBe(0)
  expect(sent[0]).toMatchObject({ subagentType: 'gpt-6-astra', model: 'gpt-6-astra@high', prompt: 'Investigate.' })
})

test('general-purpose without a model in all mode takes the ladder and needs no reason', async ($, on) => {
  boundaries(on, { agentAuto: 'all' })
  http(on)
  const judges = judgeStub(on)
  const sent = spawnStub(on)
  await start($)
  await $.agent.spawn({ ...SPAWN, subagentType: 'general-purpose', prompt: '[[ripple: hard]]\nInvestigate.' })
  expect(judges.length).toBe(0)
  expect(sent[0]).toMatchObject({ subagentType: 'gpt-6-astra', model: 'gpt-6-astra@high', prompt: 'Investigate.' })
})

test('general-purpose on a model in all mode names that model: refused unreasoned, run at its @effort with one', async ($, on) => {
  const b = boundaries(on, { agentAuto: 'all' }, { messages: [{ role: 'user', text: 'Use Opus for this review', toolUses: [] }] })
  http(on)
  const sent = spawnStub(on)
  await start($)
  const unreasoned = await $.agent.spawn({ ...SPAWN, subagentType: 'general-purpose', model: 'opus@xhigh', prompt: '[[ripple: hard]]\nInvestigate.' })
  expect(unreasoned.deny).toContain('No reason was given for the model opus')
  await $.agent.spawn({ ...SPAWN, subagentType: 'general-purpose', model: 'opus@xhigh', prompt: '[[ripple: hard]]\nModel reason: user "Use Opus for this"\nInvestigate.' })
  expect(sent[0]).toMatchObject({ subagentType: 'general-purpose', model: 'claude-opus-5-5', prompt: 'Investigate.' })
  const row = JSON.parse(b.files.get('/home/test/.clauderipple/logs/worker-picks.jsonl')!)
  expect(row).toMatchObject({ by: 'user', namedModel: 'opus', source: 'user', effort: 'xhigh' })
  // A Claude id is a model this machine runs, so a reasoned one passes the name check too; a model
  // with no @effort anywhere runs at high.
  await $.agent.spawn({ ...SPAWN, subagentType: 'general-purpose', model: 'claude-opus-5-5', prompt: 'Model reason: user "Use Opus for this"\nInvestigate again.' })
  expect(sent[1]).toMatchObject({ subagentType: 'general-purpose', model: 'claude-opus-5-5' })
  const rows = b.files.get('/home/test/.clauderipple/logs/worker-picks.jsonl')!.trim().split('\n').map(line => JSON.parse(line))
  expect(rows.at(-1)).toMatchObject({ namedModel: 'claude-opus-5-5', effort: 'high', by: 'user' })
})

test('a plugin agent stays the engine\'s in all mode: no ladder, no reason needed', async ($, on) => {
  boundaries(on, { agentAuto: 'all' })
  http(on)
  const sent = spawnStub(on)
  await start($)
  await $.agent.spawn({ ...SPAWN, subagentType: 'my-plugin:reviewer', model: 'opus', prompt: 'Do it.' })
  expect(sent[0]).toMatchObject({ subagentType: 'my-plugin:reviewer', model: 'opus', prompt: 'Do it.' })
})

test('a subagent may not start a worker; the main chat still delegates', async ($, on) => {
  boundaries(on)
  http(on)
  const judges = judgeStub(on)
  const sent = spawnStub(on)
  await start($)
  const nested = await $.agent.spawn({ ...SPAWN, parentAgentId: 'agent-7' })
  expect(nested.deny).toContain('may not start another subagent')
  const named = await $.agent.spawn({ ...SPAWN, subagentType: 'gpt-6-1-sol', parentAgentId: 'agent-7' })
  expect(named.deny).toContain('may not start another subagent')
  expect(judges.length).toBe(0)
  expect(sent.length).toBe(0)
  expect((await $.agent.spawn(SPAWN)).agentId).toBe('worker-1')
})

test('prompt judge rewrites every Opus 5.5 main step, not subagent effort', async ($, on) => {
  boundaries(on)
  http(on)
  const calls = judgeStub(on, '{"effort":"high","sure":0.9,"why":"multi step"}')
  const sent = stepStub(on)
  await start($)
  await submit($)
  await step($)
  await step($)
  await step($, 'claude-opus-5-5', 'low', 'untracked')
  expect(calls.length).toBe(1)
  expect(sent.map(s => s.effort)).toEqual(['high', 'high', 'low'])
  const stats = await $.command.run({ command: 'ripple', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 140 }, args: 'stats' })
  expect(stats.text).toContain('Auto: 1 prompts, 2 requests')
})

test('a level asked for in one chat runs there, but a new chat starts at the bounded level, and a resumed chat holds only its own', async ($, on) => {
  const b = boundaries(on, { floor: 'medium', ceiling: 'high' })
  http(on)
  judgeStub(on, '{"effort":"medium","asked":"xhigh","sure":0.9,"why":"asked"}')
  const sent = stepStub(on)
  await start($)
  await submit($, '추론 강도 매우 높음으로')
  await step($)
  expect(sent[0]?.effort).toBe('xhigh')
  // The shared record a new chat starts from stays inside the ceiling; the level itself is kept under this chat's key.
  expect(b.saved.get('pick')).toMatchObject({ effort: 'high' })
  expect(b.saved.get('pick')).not.toHaveProperty('asked')
  expect(b.saved.get('askedEffort:session-test')).toEqual({ level: 'xhigh' })
  // Resuming another chat drops this chat's hold: it starts at the shared, bounded level and the old key stays for its own chat.
  await $.classic.SessionStart({ source: 'resume', session_id: 'other-chat', seconds_since_last_response: 120, prompt_cache_likely_expired: false, model: 'claude-opus-5-5' })
  await step($)
  expect(sent[1]?.effort).toBe('high')
  expect(b.saved.get('askedEffort:session-test')).toEqual({ level: 'xhigh' })
  // A resumed chat that had asked for its own level takes that one back.
  b.saved.set('askedEffort:own-chat', { level: 'max' })
  await $.classic.SessionStart({ source: 'resume', session_id: 'own-chat', seconds_since_last_response: 120, prompt_cache_likely_expired: false, model: 'claude-opus-5-5' })
  await step($)
  expect(sent[2]?.effort).toBe('max')
})

// 2026-12-23: the session's Claude read "추론 엑하" too, set the app's level for good, and Auto went off.
test('a level asked for in chat is for its own turn: Claude setting its session to it changes neither the app nor Auto', async ($, on) => {
  const b = boundaries(on, { floor: 'medium', ceiling: 'high' })
  http(on)
  judgeStub(on, '{"effort":"medium","asked":"xhigh","sure":0.9,"why":"asked"}')
  const sent = stepStub(on)
  const reached: string[] = []
  on('tool.call', async (_$, e) => { reached.push(e.tool); return { result: 'app', content: [{ type: 'text', text: 'app' }] } as never })
  await start($)
  await submit($, '기록을 보여 줘\n\n추론 엑하')
  await step($)
  const call = (session_id: string) => $.tool.call({ tool: 'mcp__ccd_session_mgmt__set_session_effort', tool_use_id: `t-${session_id}`, session_id, effort: 'xhigh' } as never)
  expect(JSON.stringify(await call('self'))).toContain('for this turn only')
  await step($)
  expect(sent.map(s => s.effort)).toEqual(['xhigh', 'xhigh'])
  expect(reached).toEqual([])
  expect(b.router().settings.effortAuto).not.toBe(false)
  // A turn that a background task's notice starts is not the one that asked.
  await $.turn.complete({ turnId: 'turn-1', answer: 'Done.', reason: 'answer', durationMs: 1000, isAborted: false })
  await step($)
  expect(sent.at(-1)?.effort).toBe('high')
  // Another session's level, and a level the person asked to keep, are the app's to set.
  await call('local_other')
  await submit($, '앞으로 추론 엑하로 고정해 줘')
  await call('self')
  expect(reached.length).toBe(2)
})

test('with Auto off a level asked for in chat still lasts one turn, then the app level is back', async ($, on) => {
  boundaries(on, { effortAuto: false })
  http(on)
  const judges = judgeStub(on)
  const sent = stepStub(on)
  await start($)
  await submit($, '이거 확인해 줘\n추론 엑하')
  await step($)
  await submit($, '다음 작업도 해 줘')
  await step($)
  expect(sent.map(s => s.effort)).toEqual(['xhigh', 'medium'])
  expect(judges.length).toBe(0)
  // The app's own picker wins over the level asked for in chat.
  await submit($, '추론 엑하')
  await step($, 'claude-opus-5-5', 'low')
  await step($, 'claude-opus-5-5', 'low')
  expect(sent.slice(2).map(s => s.effort)).toEqual(['low', 'low'])
})

test('a judge that answered "none" is not overridden by the text check, so a question about the level changes nothing', async ($, on) => {
  boundaries(on, { floor: 'medium', ceiling: 'high' })
  http(on)
  judgeStub(on, '{"effort":"medium","asked":"none","sure":0.9,"why":"question"}')
  const sent = stepStub(on)
  await start($)
  await submit($, 'Why did you use max effort? Set effort to high in the config file')
  await step($)
  expect(sent[0]?.effort).toBe('medium')
})

test('Fable pauses without paying a judge or rewriting effort', async ($, on) => {
  const b = boundaries(on)
  b.setModel('claude-fable-5-1')
  http(on)
  const calls = judgeStub(on)
  const sent = stepStub(on)
  await start($)
  await submit($)
  await step($, 'claude-fable-5-1', 'max')
  expect(calls.length).toBe(0)
  expect(sent[0]?.effort).toBe('max')
  const debug = await $.command.run({ command: 'ripple', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 140 }, args: 'debug' })
  expect(debug.text).toContain('"paused": true')
})

// 2026-12-10: a new session's band was drawn washed out until its first message. The app's /clear SessionStart names the
// model the chat is given, which is not always the one its requests run on; the band took that name for a model Auto
// pauses on and dimmed every quiet word. Only what a prompt or turn read from the session's model may pause it.
test('a new session whose SessionStart names a model Auto pauses on is not drawn paused before its first message', async ($, on) => {
  boundaries(on)
  http(on)
  await start($)
  await $.classic.SessionStart({ source: 'clear', model: 'gpt-6.2-sol' })
  const debug = await $.command.run({ command: 'ripple', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 140 }, args: 'debug' })
  expect(debug.text).toContain('"paused": false')
  const ui = await band($, 'desktop')
  const word = await ui.find({ type: 'Text', text: /^(High|Medium|Low|—)$/ })
  expect(word?.props.color).toBe('#f2f0eb')
  await ui.unmount()
})

test('a /clear takes the pause from the session model as a prompt would, and a resume reads its own', async ($, on) => {
  const b = boundaries(on)
  b.setModel('gpt-6.2-sol')
  http(on)
  await start($)
  await submit($)
  const paused = async () => (await $.command.run({ command: 'ripple', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 140 }, args: 'debug' })).text
  expect(await paused()).toContain('"paused": true')
  // Still on the paused model: a /clear that names Opus does not un-dim the band.
  await $.classic.SessionStart({ source: 'clear', model: 'claude-opus-5-5' })
  expect(await paused()).toContain('"paused": true')
  // Native Opus picked, then /clear in place before any prompt: the new chat is not drawn paused.
  b.setModel('claude-opus-5-5')
  await $.classic.SessionStart({ source: 'clear', model: 'claude-opus-5-5' })
  expect(await paused()).toContain('"paused": false')
  b.setModel('gpt-6.2-sol')
  await $.classic.SessionStart({ source: 'clear', model: 'claude-opus-5-5' })
  expect(await paused()).toContain('"paused": true')
  await $.classic.SessionStart({ source: 'resume', session_id: 'other-chat', seconds_since_last_response: 120, prompt_cache_likely_expired: false, model: 'claude-opus-5-5' })
  expect(await paused()).toContain('"paused": false')
})

test('a later person app-effort change turns Auto off and wins', async ($, on) => {
  const b = boundaries(on)
  http(on)
  judgeStub(on, '{"effort":"high","why":"scope"}')
  const sent = stepStub(on)
  await start($)
  await submit($)
  await step($, 'claude-opus-5-5', 'medium')
  await step($, 'claude-opus-5-5', 'low')
  expect(sent.map(s => s.effort)).toEqual(['high', 'low'])
  expect(b.router().settings).toMatchObject({ effortAuto: false })
  expect(b.toasts.some(t => t.includes('turned Auto off'))).toBe(true)
})

test('lower mid-turn pick waits until turn.complete', async ($, on) => {
  boundaries(on)
  http(on)
  let judges = 0
  on('model.complete', () => ({ value: { isAnswered: true, text: JSON.stringify({ effort: ++judges === 1 ? 'high' : 'low', why: 'scope' }), usage: USAGE } }))
  const sent = stepStub(on)
  await start($)
  await submit($)
  await step($)
  await submit($, 'This is a simpler separate task now.', 'turn-1')
  await step($)
  await complete($)
  await step($)
  expect(sent.map(s => s.effort)).toEqual(['high', 'high', 'low'])
})

test('short followups retain the pick; host slash commands are not judged', async ($, on) => {
  boundaries(on)
  http(on)
  const judges = judgeStub(on, '{"effort":"high","why":"scope"}')
  stepStub(on)
  await start($)
  await submit($)
  await submit($, 'go')
  await submit($, '/clear')
  expect(judges.length).toBe(1)
  const result = await $.command.run({ command: 'ripple', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 140 }, args: 'stats' })
  expect(result.text).toContain('Auto: 2 prompts')
})

// Each of these runs over 110 simulated minutes of the mod's clocks, near the runner's 5 s default.
test('keep-warm forks near expiry, refreshes the memo and stops once on a null fork', { timeoutMs: 15_000 }, async ($, on) => {
  const b = boundaries(on, { keepWarm: true })
  http(on)
  judgeStub(on)
  stepStub(on)
  let forks = 0
  // null is a measured legacy failure; current declarations exclude it, so this boundary stub
  // deliberately returns it through an unchecked value (not a cast in production code).
  on('model.fork', () => ({ value: ++forks === 1 ? { isAnswered: true, text: 'ok', usage: USAGE } : JSON.parse('null') }))
  await start($)
  await step($)
  await complete($)
  await advanceIdle(b.clock, 3375000)
  expect(forks).toBe(1)
  const first = await $.command.run({ command: 'ripple', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 140 }, args: 'debug' })
  expect(first.text).toContain('"pings": 1')
  await advanceIdle(b.clock, 3375000)
  expect(forks).toBe(2)
  await b.clock.advance(120000)
  expect(forks).toBe(2)
  expect(b.toasts.filter(t => t.includes('Keep warm stopped')).length).toBe(1)
  const stats = await $.command.run({ command: 'ripple', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 140 }, args: 'stats' })
  expect(stats.text).toContain('Warm: 1 pings')
})

test('a cache-reading ping keeps the card, a real reply and /clear drop it, and the demo draws it', { timeoutMs: 15_000 }, async ($, on) => {
  const b = boundaries(on, { keepWarm: true })
  http(on)
  judgeStub(on)
  stepStub(on)
  on('model.fork', () => ({ value: { isAnswered: true, text: 'ok', usage: USAGE } }))
  await start($)
  await step($)
  await complete($)
  await advanceIdle(b.clock, 3375000)
  // The ping read 40000 cache tokens: the card tells it, with the memo's minutes left.
  const ui = await band($)
  expect(await ui.find({ type: 'Text', text: /held 40k tokens in cache/ })).toBeDefined()
  await ui.unmount()
  // A prompt counts as having seen the card; the next is a real reply, which clears the count.
  await submit($)
  await step($)
  await complete($)
  const after = await band($)
  expect(await after.find({ type: 'Text', text: /held 40k tokens in cache/ })).toBeUndefined()
  await after.unmount()
  await advanceIdle(b.clock, 3375000)
  await b.clock.settle()
  const again = await band($)
  expect(await again.find({ type: 'Text', text: /held 40k tokens in cache/ })).toBeDefined()
  await again.unmount()
  await $.classic.SessionStart({ source: 'clear' })
  const cleared = await band($)
  expect(await cleared.find({ type: 'Text', text: /held 40k tokens in cache/ })).toBeUndefined()
  await cleared.unmount()
  // The demo shows the card with sample values, whatever the state.
  await command($, 'kept')
  const demo = await band($)
  expect(await demo.find({ type: 'Text', text: /held 312k tokens in cache/ })).toBeDefined()
})

test('a restarted process takes its chat\'s keep-warm back from the store and pings on the stored context', async ($, on) => {
  // The live count is 0 until a reply lands (the app restarts the CLI before its first prompt):
  // only the store's 220k keeps the chat over the minimum, and only with a memo to ping for.
  const b = boundaries(on, { keepWarm: true }, { tokens: 0 })
  http(on)
  judgeStub(on)
  stepStub(on)
  let forks = 0
  on('model.fork', () => { forks += 1; return { value: { isAnswered: true, text: 'ok', usage: USAGE } } })
  b.saved.set('keepWarm.session-test', { memo: { ttlMs: 3600000, lastReplyAt: NOW - 600000, expiresAt: NOW + 240000 }, lastRealReplyAt: NOW - 600000, contextTokens: 220000, model: 'claude-opus-5-5' })
  await start($)
  await b.clock.advance(1)
  expect(forks).toBe(1)
  // The ping refreshed the memo for another hour, and the store follows it across a restart.
  const entry = b.saved.get('keepWarm.session-test') as { memo: { lastReplyAt: number; expiresAt: number }; lastRealReplyAt: number; contextTokens: number }
  expect(entry.memo.lastReplyAt).toBe(NOW + 1)
  expect(entry.lastRealReplyAt).toBe(NOW - 600000)
  expect(entry.contextTokens).toBe(220000)
  // A resume counted from the person's reply reads lower than the ping refreshed: nothing shortens it.
  await $.classic.SessionStart({ source: 'resume', seconds_since_last_response: 601, prompt_cache_likely_expired: false, model: 'claude-opus-5-5' })
  const out = await $.command.run({ command: 'ripple', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 140 }, args: 'debug' })
  expect(out.text).toContain(`"lastReplyAt": ${NOW + 1}`)
  expect(out.text).toContain(`"expiresAt": ${NOW + 1 + 3600000}`)
})

test('an expired entry and another model\'s are not brought back, and the store drops them', async ($, on) => {
  const b = boundaries(on, { keepWarm: true })
  http(on)
  judgeStub(on)
  stepStub(on)
  let forks = 0
  on('model.fork', () => { forks += 1; return { value: { isAnswered: true, text: 'ok', usage: USAGE } } })
  b.saved.set('keepWarm.session-test', { memo: { ttlMs: 3600000, lastReplyAt: NOW - 3600000, expiresAt: NOW - 1 }, lastRealReplyAt: NOW - 3600000, contextTokens: 220000, model: 'claude-opus-5-5' })
  await start($)
  await b.clock.advance(1)
  // An expired cache is never revived by a restart, as a ping never revives it.
  expect(forks).toBe(0)
  expect(b.saved.has('keepWarm.session-test')).toBe(false)
  const out = await $.command.run({ command: 'ripple', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 140 }, args: 'debug' })
  expect(out.text).toContain('"cache": null')
  b.saved.set('keepWarm.session-test', { memo: { ttlMs: 3600000, lastReplyAt: NOW - 600000, expiresAt: NOW + 240000 }, lastRealReplyAt: NOW - 600000, contextTokens: 220000, model: 'claude-sonnet-5-5' })
  await start($)
  await b.clock.advance(1)
  expect(forks).toBe(0)
  expect(b.saved.has('keepWarm.session-test')).toBe(false)
})

test('a real reply records the chat in the store; clear and a model change take it back out', async ($, on) => {
  const b = boundaries(on, { keepWarm: true })
  http(on)
  judgeStub(on)
  stepStub(on)
  b.saved.set('keepWarm.other', { memo: { ttlMs: 3600000, lastReplyAt: 0, expiresAt: 1 }, lastRealReplyAt: 0, contextTokens: 1, model: 'old-worker' })
  await start($)
  await b.clock.advance(1)
  await step($)
  const entry = b.saved.get('keepWarm.session-test') as { memo: { expiresAt: number }; lastRealReplyAt: number; contextTokens: number; model: string }
  expect(entry).toMatchObject({ lastRealReplyAt: NOW + 1, contextTokens: 40000, model: 'claude-opus-5-5' })
  expect(entry.memo.expiresAt).toBe(NOW + 1 + 3600000)
  // Another chat's entry past its expiry goes with the write: the store does not grow by sessions.
  expect(b.saved.has('keepWarm.other')).toBe(false)
  await $.classic.SessionStart({ source: 'clear' })
  expect(b.saved.has('keepWarm.session-test')).toBe(false)
  b.setModel('claude-sonnet-5-5')
  await step($, 'claude-sonnet-5-5')
  expect(b.saved.get('keepWarm.session-test')).toMatchObject({ model: 'claude-sonnet-5-5' })
})

test('fork turn.step is not effort-steered, busy or main-request cost', async ($, on) => {
  const b = boundaries(on, { keepWarm: true })
  http(on)
  judgeStub(on, '{"effort":"high","why":"scope"}')
  const sent = stepStub(on)
  let forks = 0
  on('model.fork', async () => {
    forks++
    await step($, 'claude-opus-5-5', 'medium')
    return { value: { isAnswered: true, text: 'ok', usage: USAGE } }
  })
  await start($)
  await submit($)
  await step($)
  await complete($)
  await advanceIdle(b.clock, 3375000)
  expect(forks).toBe(1)
  expect(sent.map(s => s.effort)).toEqual(['high', 'medium'])
  const stats = await $.command.run({ command: 'ripple', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 140 }, args: 'stats' })
  expect(stats.text).toContain('Auto: 1 prompts, 1 requests')
  expect(stats.text).toContain('Warm: 1 pings')
})

test('the flame turns keep-warm off for this chat only; Settings stay as they are', async ($, on) => {
  const b = boundaries(on, { keepWarm: true })
  http(on)
  judgeStub(on, '{"effort":"high","why":"scope"}')
  stepStub(on)
  let forks = 0
  on('model.fork', async () => { forks++; return { value: { isAnswered: true, text: 'ok', usage: USAGE } } })
  await start($)
  await submit($)
  await step($)
  await complete($)
  await $.command.run({ command: 'ripple', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 140 }, args: 'warm' })
  await advanceIdle(b.clock, 3375000)
  expect(forks).toBe(0)
  expect(b.router().settings.keepWarm).toBe(true)
})

// Claude Code's idle compaction asks `session.compact` for a `precompute` ~54 minutes into the idle,
// while keep-warm's ping is still two minutes away. The mod answers `{ skip }` for a chat whose
// cache keep-warm will hold; everything else goes on to core.
const IDLE = 54 * 60000
/** A chat with one finished reply (so a warm memo), then `IDLE` of silence; counts what core and the pings saw. */
async function idleChat($: Engine, on: On, patch: Partial<Settings> = { keepWarm: true }, options: Parameters<typeof boundaries>[2] = { tokens: 220000 }) {
  const b = boundaries(on, patch, options)
  http(on)
  judgeStub(on)
  stepStub(on)
  const seen = { core: 0, forks: 0 }
  on('model.fork', () => { seen.forks++; return { value: { isAnswered: true, text: 'ok', usage: USAGE } } })
  on('session.compact', () => { seen.core++; return { messages: MESSAGES } })
  await start($)
  await step($)
  await complete($)
  await advanceIdle(b.clock, IDLE)
  return { b, seen }
}
const precompute = ($: Engine, extra: { agentId?: string } = {}) => $.session.compact({ trigger: 'precompute', messages: MESSAGES, ...extra })

test('an idle precompute is skipped, not computed, while keep-warm will hold the chat\'s cache; the ping still comes', async ($, on) => {
  const { b, seen } = await idleChat($, on)
  expect(seen.forks).toBe(0)
  const out = await precompute($)
  expect('skip' in out && typeof out.skip === 'string' && out.skip.length > 0).toBe(true)
  expect(seen.core).toBe(0)
  expect(b.logs.some(log => log.includes('idle compaction skipped'))).toBe(true)
  expect(b.toasts).toEqual([])
  await b.clock.advance(3375000 - IDLE)
  expect(seen.forks).toBe(1)
})

test('an interactive terminal\'s idle compaction (its host\'s `auto`, outside a turn) is skipped the same way', async ($, on) => {
  const { seen } = await idleChat($, on)
  const out = await $.session.compact({ trigger: 'auto', messages: MESSAGES })
  expect('skip' in out).toBe(true)
  expect(seen.core).toBe(0)
})

test('a turn that started but has not stepped yet (a built-in command) keeps its precompute and threshold compaction', async ($, on) => {
  const { seen } = await idleChat($, on)
  await $.turn.start({ text: '/init', turnId: 'turn-2' })
  expect('skip' in await precompute($)).toBe(false)
  expect('skip' in await $.session.compact({ trigger: 'auto', messages: MESSAGES })).toBe(false)
  expect(seen.core).toBe(2)
  await $.turn.complete({ turnId: 'turn-2', answer: 'Done.', reason: 'answer', durationMs: 1000, isAborted: false })
  expect('skip' in await precompute($)).toBe(true)
  expect(seen.core).toBe(2)
})

test('the same precompute reaches core while the turn runs, for a subagent, and under any other trigger', async ($, on) => {
  const { seen } = await idleChat($, on)
  expect('skip' in await precompute($, { agentId: 'worker' })).toBe(false)
  expect('skip' in await $.session.compact({ trigger: 'auto', messages: MESSAGES, agentId: 'worker' })).toBe(false)
  for (const trigger of ['manual', 'plugin'] as const) expect('skip' in await $.session.compact({ trigger, messages: MESSAGES })).toBe(false)
  expect(seen.core).toBe(4)
  // A new prompt starts the main turn: the in-turn precompute arms run, untouched.
  await submit($)
  expect('skip' in await precompute($)).toBe(false)
  expect(seen.core).toBe(5)
  await complete($)
  expect('skip' in await precompute($)).toBe(true)
  expect(seen.core).toBe(5)
})

for (const [name, patch, options, flame] of [
  ['keep-warm off', { keepWarm: false }, { tokens: 220000 }, false],
  ['the chat is too small for keep-warm', { keepWarm: true }, { tokens: 10000 }, false],
  ['the flame turned keep-warm off for this chat', { keepWarm: true }, { tokens: 220000 }, true],
] as const) {
  test(`an idle precompute still runs when ${name}`, async ($, on) => {
    const b = boundaries(on, patch, options)
    http(on)
    judgeStub(on)
    stepStub(on)
    let core = 0
    on('model.fork', () => ({ value: { isAnswered: true, text: 'ok', usage: USAGE } }))
    on('session.compact', () => { core++; return { messages: MESSAGES } })
    await start($)
    await step($)
    await complete($)
    if (flame) await command($, 'warm')
    await advanceIdle(b.clock, IDLE)
    expect('skip' in await precompute($)).toBe(false)
    expect(core).toBe(1)
  })
}

// An Antigravity agent session keeps its own context; Claude Code's idle compaction only costs the router a rebuild.
for (const [name, patch] of [['keep-warm on', { keepWarm: true }], ['keep-warm off', { keepWarm: false }]] as const) {
  test(`an Antigravity agent session skips all precomputes and idle auto with ${name}; manual and in-turn auto still run`, async ($, on) => {
    const b = boundaries(on, patch, { tokens: 220000 })
    http(on)
    judgeStub(on)
    stepStub(on)
    let core = 0
    on('model.fork', () => ({ value: { isAnswered: true, text: 'ok', usage: USAGE } }))
    on('session.compact', () => { core++; return { messages: MESSAGES } })
    await start($)
    b.setModel('agy-gemini-4-neon@high')
    await step($, 'agy-gemini-4-neon@high')
    await complete($)
    for (let i = 0; i < 54; i++) await b.clock.advance(60000)
    const out = await precompute($)
    expect('skip' in out && typeof out.skip === 'string' && out.skip.length > 0).toBe(true)
    expect('skip' in await $.session.compact({ trigger: 'auto', messages: MESSAGES })).toBe(true)
    expect(core).toBe(0)
    expect(b.logs.some(log => log.includes('idle compaction skipped'))).toBe(true)
    expect('skip' in await $.session.compact({ trigger: 'manual', messages: MESSAGES })).toBe(false)
    expect('skip' in await precompute($, { agentId: 'worker' })).toBe(false)
    expect(core).toBe(2)
    await submit($)
    // Even in a turn, precomputing would compact the live Antigravity conversation early.
    expect('skip' in await precompute($)).toBe(true)
    expect(core).toBe(2)
    expect('skip' in await $.session.compact({ trigger: 'auto', messages: MESSAGES })).toBe(false)
    expect(core).toBe(3)
  })
}

// The session's current model decides, not the one the last turn cached: native Claude picked after an agy turn compacts as usual.
test('idle compaction proceeds once native Claude is picked after an agy turn, with keep-warm off', async ($, on) => {
  const b = boundaries(on, { keepWarm: false }, { tokens: 220000 })
  http(on)
  judgeStub(on)
  stepStub(on)
  let core = 0
  on('model.fork', () => ({ value: { isAnswered: true, text: 'ok', usage: USAGE } }))
  on('session.compact', () => { core++; return { messages: MESSAGES } })
  await start($)
  b.setModel('agy-gemini-4-neon@high')
  await step($, 'agy-gemini-4-neon@high')
  await complete($)
  b.setModel('claude-opus-5-5')
  for (let i = 0; i < 54; i++) await b.clock.advance(60000)
  expect('skip' in await precompute($)).toBe(false)
  expect(core).toBe(1)
  b.setModel('agy-gemini-4-neon@high@work')
  expect('skip' in await precompute($)).toBe(true)
  expect(core).toBe(1)
})

test('keep-warm does not ping an Antigravity agent session', async ($, on) => {
  const b = boundaries(on, { keepWarm: true }, { tokens: 220000 })
  http(on)
  judgeStub(on)
  stepStub(on)
  let forks = 0
  on('model.fork', () => { forks++; return { value: { isAnswered: true, text: 'ok', usage: USAGE } } })
  await start($)
  b.setModel('agy-gemini-4-neon')
  await step($, 'agy-gemini-4-neon')
  await complete($)
  for (let i = 0; i < 3375; i++) await b.clock.advance(1000)
  expect(forks).toBe(0)
})

// Gemini's implicit cache is best effort with no lifetime (2026-12-10 probe: hit at 20-45 min, missed at 60+; real chats
// missed at 27), so the band counts nothing down and offers no keep-warm for an agy chat, and no cold card comes after an hour.
for (const [model, agy] of [['claude-opus-5-5', false], ['agy-gemini-4-neon@high', true]] as const) for (const surface of ['terminal', 'desktop'] as const) {
  test(`${agy ? 'an Antigravity agent' : 'a Claude'} chat ${agy ? 'shows no' : 'keeps its'} cache timer, keep-warm control and cold card on the ${surface}`, async ($, on) => {
    const b = boundaries(on, { keepWarm: true }, { tokens: 220000 })
    http(on)
    judgeStub(on)
    stepStub(on)
    await start($)
    b.setModel(model)
    await step($, model)
    await complete($)
    const before = await band($, surface)
    expect((await before.find({ key: 'warm' })) !== undefined, 'keep-warm control').toBe(!agy)
    expect(await before.find({ key: 'auto' }), 'the band itself').toBeDefined()
    expect((await before.find({ key: 'fact-cache' })) !== undefined, 'cache timer').toBe(!agy)
    await before.unmount()
    for (let i = 0; i < 13; i++) await b.clock.advance(5 * 60000)
    const after = await band($, surface)
    expect(JSON.stringify(await after.drawn()).includes('The cache went cold'), 'cold card').toBe(!agy)
    await after.unmount()
    // The person's keep-warm choice stays stored; only its display and effect are off on agy.
    expect(b.router().settings).toMatchObject({ keepWarm: true })
  })
}

test('the flame turns keep-warm on for one chat while Settings keep it off: its idle precompute is skipped',async ($, on) => {
  const b = boundaries(on, { keepWarm: false }, { tokens: 220000 })
  http(on)
  judgeStub(on)
  stepStub(on)
  let core = 0
  on('model.fork', () => ({ value: { isAnswered: true, text: 'ok', usage: USAGE } }))
  on('session.compact', () => { core++; return { messages: MESSAGES } })
  await start($)
  await step($)
  await complete($)
  await command($, 'warm')
  await advanceIdle(b.clock, IDLE)
  expect('skip' in await precompute($)).toBe(true)
  expect(core).toBe(0)
  expect(b.router().settings.keepWarm).toBe(false)
})

// The band is not drawn everywhere (an SSH remote session shows none), so `/ripple warm` is the only
// place that answers what the toggle did: for this chat, and for the chats that start next (#182).
test('/ripple warm answers which way it turned and what new chats do, with Settings off', async ($, on) => {
  const b = boundaries(on, { keepWarm: false }, { language: 'en' })
  http(on)
  await start($)
  expect((await command($, 'warm')).text).toBe('ClaudeRipple: Keep warm is on for this chat only. Settings keep it off, so new chats start with it off. Run /ripple warm again to turn it off.')
  expect((await command($, 'warm')).text).toBe('ClaudeRipple: Keep warm is off for this chat. Settings have it off, so new chats start with it off. Run /ripple warm to turn it on for this chat only.')
  expect(b.router().settings.keepWarm).toBe(false)
})

test('/ripple warm answers which way it turned and what new chats do, with Settings on', async ($, on) => {
  const b = boundaries(on, { keepWarm: true }, { language: 'en' })
  http(on)
  judgeStub(on)
  stepStub(on)
  await start($)
  await step($)
  await complete($)
  expect((await command($, 'warm')).text).toBe('ClaudeRipple: Keep warm is off for this chat only. Settings keep it on, so new chats start with it on. Run /ripple warm to turn it back on.')
  expect((await command($, 'warm')).text).toBe('ClaudeRipple: Keep warm is on for this chat. Settings have it on too, so new chats start with it on. Run /ripple warm to turn it off for this chat only.')
  expect(b.router().settings.keepWarm).toBe(true)
})

test('/ripple warm reads the saved Settings fresh, so a change made in the dashboard since this chat started is what it answers with', async ($, on) => {
  const b = boundaries(on, { keepWarm: false }, { language: 'en' })
  http(on)
  await start($)
  // Keep warm is turned on in the dashboard while this chat is open: its own copy still says off.
  b.remote({ settings: normalizeSettings({ setupDone: true, keepWarm: true }), revision: 2, stored: true })
  expect((await command($, 'warm')).text).toBe('ClaudeRipple: Keep warm is off for this chat only. Settings keep it on, so new chats start with it on. Run /ripple warm to turn it back on.')
  // The per-chat override was judged against the fresh value too: toggling back follows Settings again.
  expect((await command($, 'warm')).text).toBe('ClaudeRipple: Keep warm is on for this chat. Settings have it on too, so new chats start with it on. Run /ripple warm to turn it off for this chat only.')
  expect(b.router().settings.keepWarm).toBe(true)
})

test('/ripple warm says nothing about new chats when Settings cannot be read', async ($, on) => {
  const b = boundaries(on, { keepWarm: false }, { language: 'en' })
  http(on)
  await start($)
  b.offline(true)
  const on1 = (await command($, 'warm')).text
  expect(on1).toBe('ClaudeRipple: Keep warm is on for this chat. Settings could not be read, so what new chats do is not shown. Run /ripple warm to turn it off.')
  expect((await command($, 'warm')).text).toBe('ClaudeRipple: Keep warm is off for this chat. Settings could not be read, so what new chats do is not shown. Run /ripple warm to turn it on.')
})

test('/ripple warm answers in the chat\'s language; the other subcommands keep their own reply', async ($, on) => {
  boundaries(on, { keepWarm: false }, { language: 'ko' })
  http(on)
  await start($)
  const first = (await command($, 'warm')).text
  expect(first).toBe('리플: 이 대화의 캐시 유지를 켰습니다. 설정에서는 꺼져 있어 새 대화는 꺼진 상태로 시작합니다. 다시 끄려면 /ripple warm을 입력해 주세요.')
  expect((await command($, 'warm')).text).toBe('리플: 이 대화의 캐시 유지를 껐습니다. 설정에서도 꺼져 있어 새 대화는 꺼진 상태로 시작합니다. 이 대화만 켜려면 /ripple warm을 입력해 주세요.')
  expect((await command($, 'auto')).text).toBe('리플: auto 완료.')
})

test('an idle precompute runs once keep-warm has stopped itself', async ($, on) => {
  const b = boundaries(on, { keepWarm: true, keepWarmHours: 1 }, { tokens: 220000 })
  http(on)
  judgeStub(on)
  stepStub(on)
  let core = 0
  on('model.fork', () => ({ value: JSON.parse('null') }))
  on('session.compact', () => { core++; return { messages: MESSAGES } })
  await start($)
  await step($)
  await complete($)
  // The reply was at 0; the one-hour bound is at 60 minutes and the ping at 56 comes before it.
  await advanceIdle(b.clock, IDLE)
  expect('skip' in await precompute($)).toBe(true)
  // The ping's fork fails: keep-warm stops itself, and the chat's cache is no longer kept.
  await b.clock.advance(3375000 - IDLE)
  expect('skip' in await precompute($)).toBe(false)
  expect(core).toBe(1)
})

test('typed compaction passes core input and output unchanged, with no model call or pick POST', async ($, on) => {
  boundaries(on, { compactModel: 'gpt-6.1-sol@high' })
  const urls = http(on)
  const calls = judgeStub(on)
  const input = { trigger: 'manual' as const, messages: MESSAGES, instructions: 'Keep file paths.' }
  let engine = 0
  on('session.compact', ($, e) => { engine++; expect(e).toMatchObject(input); return { messages: MESSAGES } })
  await start($)
  const out = await $.session.compact(input)
  expect(out.messages).toEqual(MESSAGES)
  expect(engine).toBe(1)
  expect(calls).toEqual([])
  expect(urls.some(url => url.endsWith('/api/compact-pick'))).toBe(false)
})

for (const failure of ['http', 'throw'] as const) test(`card pick ${failure} failure reports and still calls core once`, async ($, on) => {
  const b = boundaries(on)
  on('http.fetch', { url: /\/api\/compact-pick$/ }, () => {
    if (failure === 'throw') throw new Error('router unavailable')
    return { value: { ok: false, status: 503, headers: {}, text: '' } }
  })
  http(on)
  const calls = judgeStub(on)
  let engine = 0
  on('session.compact', () => { engine++; return { messages: MESSAGES } })
  on('command.run', { command: 'compact' }, async () => { await $.session.compact({ trigger: 'manual', messages: MESSAGES }); return { text: 'done' } })
  await start($)
  const ui = await band($, 'desktop')
  await ui.press({ key: 'compact' }); await ui.press({ key: 'tidy' })
  await ui.input({ key: 'note', text: 'keep' })
  expect(engine).toBe(1); expect(calls).toEqual([])
  expect(b.logs.some(log => log.includes('session.compact pick'))).toBe(true)
  await ui.unmount()
})

test('compact card warns only for an expired known cache and session compactor', async ($, on) => {
  const b = boundaries(on, { compactModel: 'session', compactModels: ['claude-haiku-5-5'] })
  let memo: { ttlMs: number; lastReplyAt: number; expiresAt: number } | null = null
  on('state.get', { plugin: 'ripple', key: 'cache' }, () => ({ value: { value: memo, version: 0 } }))
  http(on)
  await start($)
  const ui = await band($, 'desktop')
  await ui.press({ key: 'compact' })
  expect(JSON.stringify(await ui.drawn())).not.toContain('The cache has expired')
  memo = { ttlMs: 1000, lastReplyAt: NOW - 1000, expiresAt: NOW }
  await ui.press({ key: 'compact-model-claude-haiku-5-5' })
  expect(JSON.stringify(await ui.drawn())).not.toContain('The cache has expired')
  await ui.press({ key: 'compact-model-session' })
  expect(JSON.stringify(await ui.drawn())).toContain('The cache has expired')
  memo = { ...memo, expiresAt: NOW + 1000 }
  await ui.press({ key: 'compact-model-claude-haiku-5-5' })
  await ui.press({ key: 'compact-model-session' })
  expect(JSON.stringify(await ui.drawn())).not.toContain('The cache has expired')
  await ui.unmount()
  await b.clock.settle()
})

// 2026-10-31: the card's model applies once, including after its tidy turn.
for (const tidyFirst of [false, true]) test(`compact card model is one-shot, tidy ${tidyFirst}`, async ($, on) => {
  const b = boundaries(on, { compactModel: 'claude-haiku-5-5', compactModels: ['claude-opus-5-5', 'session'] })
  const picks: unknown[] = []
  on('http.fetch', { url: /\/api\/compact-pick$/ }, ($, e) => {
    expect(e.url).toBe('http://127.0.0.1:9992/api/compact-pick')
    expect(e.init?.method).toBe('POST')
    picks.push(JSON.parse(jsonBody(e.init?.body)))
    return { value: { ok: true, status: 200, headers: {}, text: '{}' } }
  })
  http(on)
  const calls = judgeStub(on)
  let native = 0
  on('session.compact', () => { native++; return { messages: MESSAGES } })
  on('command.run', { command: 'compact' }, async () => { await $.session.compact({ trigger: 'manual', messages: MESSAGES }); return { text: 'done' } })
  await start($)
  const ui = await band($, 'desktop')
  await ui.press({ key: 'compact' })
  await ui.press({ key: 'compact-model-claude-opus-5-5' })
  if (!tidyFirst) await ui.press({ key: 'tidy' })
  await ui.input({ key: 'note', text: 'keep' })
  if (tidyFirst) {
    await $.turn.start({ text: TIDY, turnId: 'tidy-choice' })
    await $.turn.complete({ turnId: 'tidy-choice', answer: 'done', reason: 'answer', durationMs: 10, isAborted: false })
    await b.clock.advance(10)
  }
  // The pick goes before core's compaction and is forgotten after it, used or not.
  expect(picks).toEqual([{ session: 'session-test', model: 'claude-opus-5-5' }, { session: 'session-test', model: null }])
  await $.session.compact({ trigger: 'manual', messages: MESSAGES })
  expect(picks.length).toBe(2)
  expect(calls).toEqual([])
  expect(native).toBe(2)
  await ui.press({ key: 'dismiss' })
  await ui.press({ key: 'compact' })
  expect(JSON.stringify(await ui.drawn())).toContain('[Claude Haiku]')
  await ui.press({ key: 'compact-model-session' })
  if (tidyFirst) await ui.press({ key: 'tidy' })
  await ui.input({ key: 'note', text: 'keep' })
  expect(native).toBe(3)
  expect(picks).toEqual([{ session: 'session-test', model: 'claude-opus-5-5' }, { session: 'session-test', model: null }, { session: 'session-test', model: 'session' }, { session: 'session-test', model: null }])
  await ui.unmount()
})

// 2026-10-25: the band's Compact asks the chat to tidy up first, as a prompt of its own, and only
// the turn that prompt became compacts — never another prompt's end.
const TIDY = t('en', 'alerts.tidyPrompt')

function compacts(on: On) {
  const args: string[] = []
  on('command.run', { command: 'compact' }, ($, e) => { args.push(e.args); return { text: 'Compacted.' } })
  return args
}

/** The band's Compact pressed on the desktop, its note sent with Enter, and the band left mounted. */
async function pressCompact($: Engine, note: string) {
  const ui = await band($, 'desktop')
  await ui.press({ key: 'compact' })
  await ui.input({ key: 'note', text: note })
  return ui
}

test('a Compact press tidies up first, and only its own turn\'s answer compacts', async ($, on) => {
  const b = boundaries(on)
  http(on)
  const notes = compacts(on)
  await start($)
  const ui = await pressCompact($, 'Keep the router decision.')
  expect(b.submitted).toEqual([TIDY])
  expect(notes).toEqual([])
  expect(await ui.find({ type: 'Text', text: 'Tidying up…' })).toBeDefined()
  // A prompt queued before it ends first: nothing is compacted and the card still says tidying.
  await $.turn.start({ text: 'the prompt queued before it', turnId: 'turn-2' })
  await $.turn.complete({ turnId: 'turn-2', answer: 'done', reason: 'answer', durationMs: 10, isAborted: false })
  await b.clock.advance(10)
  expect(notes).toEqual([])
  expect(await ui.find({ type: 'Text', text: 'Tidying up…' })).toBeDefined()
  // The tidy prompt's own turn, answered, compacts with the note the card carried.
  await $.turn.start({ text: TIDY, turnId: 'turn-3' })
  await $.turn.complete({ turnId: 'turn-3', answer: 'Everything is written down.', reason: 'answer', durationMs: 10, isAborted: false })
  await b.clock.advance(10)
  expect(notes).toEqual(['Keep the router decision.'])
  expect(await ui.find({ type: 'Text', text: 'Compacted' })).toBeDefined()
  await ui.unmount()
})

test('a tidy turn that is stopped compacts nothing and says the chat was left alone', async ($, on) => {
  const b = boundaries(on)
  http(on)
  const notes = compacts(on)
  await start($)
  const ui = await pressCompact($, 'Keep the router decision.')
  await $.turn.start({ text: TIDY, turnId: 'turn-2' })
  await $.turn.complete({ turnId: 'turn-2', answer: '', reason: 'aborted', durationMs: 10, isAborted: true })
  await b.clock.advance(10)
  expect(notes).toEqual([])
  expect(b.toasts.some(text => text.includes('the tidy-up did not finish'))).toBe(true)
  expect(await ui.find({ type: 'Text', text: /did not finish, so the chat was not compacted/ })).toBeDefined()
  await ui.unmount()
})

// 2026-11-16: a context already near full compacted on its own the moment the tidy prompt went in,
// and the mod then ran /compact over the tidied turn too. A compaction of the main chat while the
// tidy-up stands is the compaction; it is not done a second time, whatever the turn's end was.
for (const when of ['before the prompt became a turn', 'while its turn runs'] as const) for (const reason of ['answer', 'aborted'] as const) {
  test(`an automatic compaction ${when} leaves the tidy turn's end ${reason} without a second /compact`, async ($, on) => {
    const b = boundaries(on)
    http(on)
    const notes = compacts(on)
    on('session.compact', () => ({ messages: MESSAGES }))
    await start($)
    const ui = await pressCompact($, 'Keep the router decision.')
    expect(b.submitted).toEqual([TIDY])
    if (when === 'before the prompt became a turn') await $.session.compact({ trigger: 'auto', messages: MESSAGES })
    await $.turn.start({ text: TIDY, turnId: 'turn-2' })
    if (when === 'while its turn runs') await $.session.compact({ trigger: 'auto', messages: MESSAGES })
    await $.turn.complete({ turnId: 'turn-2', answer: reason === 'answer' ? 'Done.' : '', reason, durationMs: 10, isAborted: reason !== 'answer' })
    await b.clock.advance(10)
    expect(notes).toEqual([])
    expect(b.toasts.some(text => text.includes('the tidy-up did not finish'))).toBe(false)
    expect(await ui.find({ type: 'Text', text: 'Compacted' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /did not finish/ })).toBeUndefined()
    await ui.unmount()
  })
}

test('a tidy turn with no compaction meanwhile compacts exactly once', async ($, on) => {
  const b = boundaries(on)
  http(on)
  const notes = compacts(on)
  on('session.compact', () => ({ messages: MESSAGES }))
  await start($)
  const ui = await pressCompact($, 'Keep the router decision.')
  await $.turn.start({ text: TIDY, turnId: 'turn-2' })
  await $.turn.complete({ turnId: 'turn-2', answer: 'Done.', reason: 'answer', durationMs: 10, isAborted: false })
  await b.clock.advance(10)
  await b.clock.advance(10)
  expect(notes).toEqual(['Keep the router decision.'])
  expect(await ui.find({ type: 'Text', text: 'Compacted' })).toBeDefined()
  await ui.unmount()
})

test('a precompute or a subagent compaction during the tidy-up does not stand in for the /compact', async ($, on) => {
  const b = boundaries(on)
  http(on)
  const notes = compacts(on)
  on('session.compact', () => ({ messages: MESSAGES }))
  await start($)
  const ui = await pressCompact($, 'Keep the router decision.')
  await $.session.compact({ trigger: 'precompute', messages: MESSAGES })
  await $.turn.start({ text: TIDY, turnId: 'turn-2' })
  await $.session.compact({ trigger: 'auto', messages: MESSAGES, agentId: 'worker' })
  await $.session.compact({ trigger: 'precompute', messages: MESSAGES })
  await $.turn.complete({ turnId: 'turn-2', answer: 'Done.', reason: 'answer', durationMs: 10, isAborted: false })
  await b.clock.advance(10)
  expect(notes).toEqual(['Keep the router decision.'])
  await ui.unmount()
})

test('the tidy switch is on by default, kept, and off compacts at once', async ($, on) => {
  const b = boundaries(on)
  http(on)
  const notes = compacts(on)
  await start($)
  const ui = await band($, 'desktop')
  await ui.press({ key: 'compact' })
  expect(JSON.stringify(await ui.drawn())).toContain('Tidy up first: On')
  await ui.press({ key: 'tidy' })
  expect(JSON.stringify(await ui.drawn())).toContain('Tidy up first: Off')
  await ui.input({ key: 'note', text: 'Keep the router decision.' })
  expect(b.submitted).toEqual([])
  expect(notes).toEqual(['Keep the router decision.'])
  // The last choice is the next card's too.
  await ui.press({ key: 'dismiss' })
  await ui.press({ key: 'compact' })
  expect(JSON.stringify(await ui.drawn())).toContain('Tidy up first: Off')
  await ui.unmount()
})

test('a Compact pressed again while the tidy turn runs sends one prompt', async ($, on) => {
  const b = boundaries(on)
  http(on)
  const notes = compacts(on)
  await start($)
  const ui = await pressCompact($, 'Keep the router decision.')
  await $.turn.start({ text: TIDY, turnId: 'turn-2' })
  // The card let go, the band is back: a second press waits on the tidy turn already running.
  await ui.press({ key: 'dismiss' })
  await ui.press({ key: 'compact' })
  await ui.input({ key: 'note', text: 'Keep the router decision.' })
  expect(b.submitted).toEqual([TIDY])
  await $.turn.complete({ turnId: 'turn-2', answer: 'Done.', reason: 'answer', durationMs: 10, isAborted: false })
  await b.clock.advance(10)
  expect(notes).toEqual(['Keep the router decision.'])
  await ui.unmount()
})

// 2026-10-25: a tidy prompt that never became a turn (the person dropped it from the queue, the
// engine let it go) used to leave the wait standing, and the Compact button dead until the mod
// reloaded. Pressing again now gives that wait up and sends the prompt again.
test('a Compact pressed again before the tidy prompt becomes a turn sends it again', async ($, on) => {
  const b = boundaries(on)
  http(on)
  const notes = compacts(on)
  await start($)
  const ui = await pressCompact($, 'Keep the router decision.')
  expect(b.submitted).toEqual([TIDY])
  await ui.press({ key: 'dismiss' })
  await ui.press({ key: 'compact' })
  await ui.input({ key: 'note', text: 'Keep the router decision.' })
  expect(b.submitted).toEqual([TIDY, TIDY])
  // The prompt sent again is the one that becomes a turn, and its answer compacts once.
  await $.turn.start({ text: TIDY, turnId: 'turn-2' })
  await $.turn.complete({ turnId: 'turn-2', answer: 'Done.', reason: 'answer', durationMs: 10, isAborted: false })
  await b.clock.advance(10)
  expect(notes).toEqual(['Keep the router decision.'])
  await ui.unmount()
})

test('the band measures context against the compaction window, not the whole model window', async ($, on) => {
  // 40k of a 1M model is 4%; with Claude Code compacting at 400k it is 10%, and that is the share.
  const b = boundaries(on, { extras: ['context'] }, { window: 1_000_000, tokens: 40_000, compactAt: 400_000 })
  http(on)
  await start($)
  await b.clock.advance(15_000)
  const ui = await band($, 'desktop')
  expect(await ui.find({ type: 'Text', text: '10%' })).toBeDefined()
  await ui.unmount()
})

test('the band shows the session\'s own compaction window, as the Context pane does, over settings.json', async ($, on) => {
  // settings.json says 500k but the running session compacts at 400k: 200k is 50%, not 40%.
  const b = boundaries(on, { extras: ['context'] }, { window: 1_000_000, tokens: 200_000, compactAt: 500_000, engineWindow: 400_000 })
  http(on)
  await start($)
  await b.clock.advance(15_000)
  const ui = await band($, 'desktop')
  expect(await ui.find({ type: 'Text', text: '50%' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '40%' })).toBeUndefined()
  await ui.unmount()
})

test('a precise context count does not outlive a model or window switch', async ($, on) => {
  const ctx = movableContext()
  const b = boundaries(on, { extras: ['context'] }, { context: ctx })
  http(on)
  stepStub(on)
  await start($)
  await step($, ctx.model)
  await b.clock.advance(15_000)
  const pane = await contextPane($)
  await pane.press({ key: 'context-refresh' })
  expect(await pane.find({ type: 'Text', text: /Counted by the token-count API/ })).toBeDefined()
  await pane.unmount()
  // The same tokens now sit in an 800k window: 4%, not the old count's 20%.
  ctx.model = 'claude-opus-6-0'
  ctx.window = 800_000
  b.setModel(ctx.model)
  await step($, ctx.model)
  await b.clock.advance(15_000)
  const ui = await band($, 'desktop')
  expect(await ui.find({ type: 'Text', text: '4%' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '20%' })).toBeUndefined()
  await ui.unmount()
})

test('a precise context count does not outlive a cleared chat', async ($, on) => {
  const ctx = movableContext()
  const b = boundaries(on, { extras: ['context'] }, { context: ctx })
  http(on)
  await start($)
  await b.clock.advance(15_000)
  let pane = await contextPane($)
  await pane.press({ key: 'context-refresh' })
  expect(await pane.find({ type: 'Text', text: /Counted by the token-count API/ })).toBeDefined()
  await pane.unmount()
  // /clear keeps the same tokens and window here, so only the session it counted can say it is old.
  await $.classic.SessionStart({ source: 'clear' })
  await b.clock.advance(15_000)
  pane = await contextPane($)
  expect(await pane.find({ type: 'Text', text: /Local estimate/ })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /Counted by the token-count API/ })).toBeUndefined()
})

test('a precise context count does not outlive a compaction', async ($, on) => {
  const ctx = movableContext()
  const b = boundaries(on, { compactModel: 'session', extras: ['context'] }, { context: ctx })
  http(on)
  on('session.compact', () => ({ messages: MESSAGES }))
  await start($)
  await b.clock.advance(15_000)
  let pane = await contextPane($)
  await pane.press({ key: 'context-refresh' })
  expect(await pane.find({ type: 'Text', text: /Counted by the token-count API/ })).toBeDefined()
  await pane.unmount()
  await $.session.compact({ trigger: 'manual', messages: MESSAGES })
  await b.clock.advance(15_000)
  pane = await contextPane($)
  expect(await pane.find({ type: 'Text', text: /Local estimate/ })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /Counted by the token-count API/ })).toBeUndefined()
})

test('a precise count that answers after a clear, a resume, a model switch or a compaction is discarded', async ($, on) => {
  const ctx = movableContext()
  let hold = false
  let release: (() => void) | null = null
  let rejectFull: ((error: Error) => void) | null = null
  const b = boundaries(on, { compactModel: 'session', extras: ['context'] }, { context: ctx, deferUsage: kind => {
    if (!hold || kind !== 'full') return undefined
    return new Promise<void>((resolve, reject) => { release = resolve; rejectFull = reject })
  } })
  http(on)
  on('session.compact', () => ({ messages: MESSAGES }))
  stepStub(on)
  await start($)
  await step($, ctx.model)
  await b.clock.advance(15_000)
  const pane = await contextPane($)
  const trip = async (change: () => Promise<unknown>, outcome: 'ok' | 'error' = 'ok') => {
    hold = true
    const pressed = pane.press({ key: 'context-refresh' })
    await b.clock.settle()
    expect(release, 'full count started').not.toBeNull()
    hold = false
    await change()
    if (outcome === 'error') rejectFull!(new Error('token count unavailable'))
    else release!()
    release = null
    rejectFull = null
    await pressed
    await b.clock.settle()
    expect(await pane.find({ type: 'Text', text: /Counted by the token-count API/ }), 'old count').toBeUndefined()
    expect(await pane.find({ type: 'Text', text: /Precise count failed/ }), 'old error').toBeUndefined()
    expect(await pane.find({ type: 'Text', text: /Counting/ }), 'stale busy').toBeUndefined()
  }
  await trip(() => $.classic.SessionStart({ source: 'clear' }))
  await trip(() => $.classic.SessionStart({ source: 'resume', seconds_since_last_response: 120, prompt_cache_likely_expired: false, model: 'claude-opus-5-5' }))
  await trip(async () => { ctx.model = 'claude-opus-6-0'; b.setModel(ctx.model); await step($, ctx.model) })
  // A compaction while the count runs, whose answer then fails: neither the count nor its error lands.
  await trip(() => $.session.compact({ trigger: 'manual', messages: MESSAGES }), 'error')
})

test('a summary that answers after a clear is not published', async ($, on) => {
  const ctx = { model: 'claude-opus-5-5', window: 200_000, tokens: 32_000, raw: 160_000 }
  let hold = false
  let release: (() => void) | null = null
  const b = boundaries(on, { extras: ['context'] }, { context: ctx, deferUsage: kind => {
    if (!hold || kind !== 'summary') return undefined
    return new Promise<void>(resolve => { release = resolve })
  } })
  http(on)
  const writes: ({ percent: number } | null)[] = []
  on('state.set', { plugin: 'ripple', key: 'context' }, async ($, e, next) => { const result = await next(e); writes.push(e.value as { percent: number } | null); return result })
  await start($)
  await b.clock.advance(15_000)
  expect(writes.at(-1)?.percent).toBe(20)
  // A different token count asks for a fresh summary: 25% of its 160k window, where the 200k estimate is 20%.
  ctx.tokens = 40_000
  hold = true
  await b.clock.advance(15_000)
  expect(release, 'summary started').not.toBeNull()
  await $.classic.SessionStart({ source: 'clear' })
  hold = false
  release!()
  await b.clock.settle()
  expect(writes.at(-1)?.percent).toBe(20)
})

test('auto, precompute and worker compaction always use core and POST no pick', async ($, on) => {
  boundaries(on)
  const urls = http(on)
  const calls = judgeStub(on)
  let engine = 0
  on('session.compact', () => { engine++; return { messages: MESSAGES } })
  await start($)
  await $.session.compact({ trigger: 'auto', messages: MESSAGES })
  const computed = await $.session.compact({ trigger: 'precompute', messages: MESSAGES })
  await $.session.compact({ trigger: 'auto', messages: MESSAGES, agentId: 'worker' })
  expect(engine).toBe(3)
  expect(calls).toEqual([])
  expect(computed.messages).toEqual(MESSAGES)
  expect(urls.some(url => url.endsWith('/api/compact-pick'))).toBe(false)
})

test('the Compact icon counts the main chat\'s finished compactions; /clear zeroes it', async ($, on) => {
  boundaries(on, { compactModel: 'session' })
  http(on)
  on('session.compact', () => ({ messages: MESSAGES }))
  await start($)
  const alt = async (ui: Awaited<ReturnType<typeof band>>) => {
    const box = await ui.find({ key: 'pic-compact' })
    return (box?.children[0] as { props?: { alt?: unknown } } | undefined)?.props?.alt
  }
  let ui = await band($, 'desktop')
  expect(await alt(ui)).toBe('Compact')
  await ui.unmount()
  await $.session.compact({ trigger: 'manual', messages: MESSAGES })
  await $.session.compact({ trigger: 'auto', messages: MESSAGES })
  // Neither a subagent's own compaction nor the ahead-of-time precompute is the chat's.
  await $.session.compact({ trigger: 'auto', messages: MESSAGES, agentId: 'worker' })
  await $.session.compact({ trigger: 'precompute', messages: MESSAGES })
  ui = await band($, 'desktop')
  expect(await alt(ui)).toBe('Compact 2')
  await ui.unmount()
  await $.classic.SessionStart({ source: 'clear' })
  ui = await band($, 'desktop')
  expect(await alt(ui)).toBe('Compact')
  await ui.unmount()
})

// ---- Operating modes (docs/specs/2026-10-12-worker-tiers.md "Operating modes") -----------------

const BURN = normalizeModes([{ id: 'burn', name: 'Burn GPT', rungs: { ...DEFAULTS.rules.general.rungs, light: [{ target: { agent: 'gpt-6-1-sol' }, effort: 'low' }] }, delegation: 'eager' }])

test('an eager mode notes every prompt, whether or not it follows a compaction; its tiers route spawns and each pick names it', async ($, on) => {
  const b = boundaries(on, { modes: BURN, activeMode: 'burn', activeSince: NOW, compactModel: 'session' })
  http(on)
  judgeStub(on)
  const sent = spawnStub(on)
  on('session.compact', () => ({ messages: MESSAGES }))
  await start($)
  await submit($)
  await submit($)
  // A slash command is not the user's prompt: no note.
  await submit($, '/model')
  await $.session.compact({ trigger: 'auto', messages: MESSAGES })
  // A subagent's compaction is not the main chat's.
  await submit($)
  await $.session.compact({ trigger: 'auto', messages: MESSAGES, agentId: 'worker' })
  await submit($)
  const note = 'ClaudeRipple mode Burn GPT: delegate everything except judgment and final review to ripple:auto.'
  expect(b.contexts).toEqual([[note], [note], [], [note], [note]])
  // The mode's light rung runs Sol at low, not the base ladder's DeepSeek.
  await $.agent.spawn({ ...SPAWN, prompt: `[[ripple: light]]\n${SPAWN.prompt}` })
  expect(sent[0]).toMatchObject({ subagentType: 'gpt-6-1-sol', model: 'gpt-6.1-sol@low' })
  const pick = b.logs.find(text => text.startsWith('ClaudeRipple worker pick: '))!
  expect(JSON.parse(pick.slice('ClaudeRipple worker pick: '.length))).toMatchObject({ level: 'light', rung: 'light', mode: 'Burn GPT' })
  expect(JSON.parse(b.files.get('/home/test/.clauderipple/logs/worker-picks.jsonl')!)).toMatchObject({ tier: 'light', by: 'session' })
  // The band names the mode.
  const ui = await band($, 'desktop')
  expect(await ui.find({ type: 'Text', text: 'Burn GPT' })).toBeDefined()
})

test('with no mode on, nothing is attached and picks name none', async ($, on) => {
  const b = boundaries(on, { modes: BURN })
  http(on)
  judgeStub(on)
  spawnStub(on)
  await start($)
  await submit($)
  await $.agent.spawn(SPAWN)
  expect(b.contexts).toEqual([[]])
  expect(JSON.parse(b.logs.find(text => text.startsWith('ClaudeRipple worker pick: '))!.slice('ClaudeRipple worker pick: '.length)).mode).toBeUndefined()
})

test('a mode ends at its time and says so once; quick settings turn one on and off', async ($, on) => {
  const modes = normalizeModes([{ id: 'hour', name: 'One minute', targets: ['chatgpt'], until: NOW + 60_000 }, ...BURN])
  const b = boundaries(on, { modes, activeMode: 'hour', activeSince: NOW })
  http(on)
  await start($)
  await b.clock.advance(30_000)
  expect(b.router().settings.activeMode).toBe('hour')
  await b.clock.advance(40_000)
  expect(b.router().settings.activeMode).toBeUndefined()
  expect(b.router().settings.modes).toEqual(modes)
  expect(b.toasts.filter(text => text === 'The One minute mode has ended.').length).toBe(1)
  await b.clock.advance(9000)
  expect(b.toasts.filter(text => text === 'The One minute mode has ended.').length).toBe(1)
  // The quick settings' one mode control (the desktop's Mode tile, a drawn segment each): none,
  // then each mode.
  await command($, 'settings')
  const ui = await band($, 'desktop')
  const drawn = String((await ui.findAll({ type: 'Svg' })).map(svg => svg.props.alt).find(alt => String(alt).includes('Burn GPT')))
  for (const label of ['Base', 'One minute', 'Burn GPT']) expect(drawn, label).toContain(label)
  await ui.press({ key: 'mode-burn' })
  expect([b.router().settings.activeMode, b.router().settings.activeSince]).toEqual(['burn', NOW + 79_000])
  await ui.press({ key: 'mode-' })
  expect(Object.hasOwn(b.router().settings, 'activeMode')).toBe(false)
})

test('a mode ends at the first ChatGPT reset after activation', async ($, on) => {
  const modes = normalizeModes([{ id: 'burn', name: 'Burn GPT', rungs: { light: [{ target: { agent: 'gpt-6-astra' }, effort: 'high' }] }, until: { reset: 'chatgpt' } }])
  const b = boundaries(on, { modes, activeMode: 'burn', activeSince: NOW })
  const asked: string[] = []
  on('http.fetch', { url: /\/api\/chatgpt-accounts/ }, ($, e) => {
    asked.push(e.url)
    const accounts = [{ state: 'ready', quota: { at: NOW, rate_limits: { primary: { used_percent: 10, window_minutes: 300, reset_at: (NOW + 30_000) / 1000 }, secondary: { used_percent: 60, window_minutes: 10080, reset_at: (NOW + 150_000) / 1000 } } } }]
    return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ provider: 'chatgpt', accounts }) } }
  })
  http(on)
  await start($)
  await b.clock.advance(20_000)
  expect(b.router().settings.activeMode).toBe('burn')
  await b.clock.advance(20_000)
  expect(b.router().settings.activeMode).toBeUndefined()
  expect(b.toasts).toContain('The Burn GPT mode has ended.')
  // The quota is read at most once a minute, for the provider the target model belongs to.
  expect(asked.length).toBeLessThanOrEqual(4)
  expect(asked.every(url => url.endsWith('/api/chatgpt-accounts?provider=chatgpt'))).toBe(true)
})

for (const binding of ['five_hour', 'seven_day']) test('reset mode follows the band binding Claude limit: ' + binding, async ($, on) => {
  // A ChatGPT worker in the lists does not make ChatGPT's earlier reset end a Claude-reset mode.
  const rungs = { light: [{ target: { agent: 'gpt-6-astra' }, effort: 'high' }, { target: { agent: 'general-purpose', model: 'opus' }, effort: 'high' }] }
  const modes = normalizeModes([{ id: 'claude', name: 'Claude work', rungs, until: { reset: 'anthropic' } }])
  const limits = ['five_hour', 'seven_day'].map(kind => ({ kind, percentUsed: kind === binding ? 90 : 20, resetsAt: new Date(NOW + (kind === binding ? 30_000 : 10_000)).toISOString() }))
  const b = boundaries(on, { modes, activeMode: 'claude', activeSince: NOW }, { limits })
  const asked: string[] = []
  on('http.fetch', { url: /\/api\/chatgpt-accounts/ }, ($, e) => {
    asked.push(e.url)
    const accounts = [{ state: 'ready', quota: { at: NOW, rate_limits: { primary: { used_percent: 10, window_minutes: 300, reset_at: (NOW + 5_000) / 1000 } } } }]
    return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ provider: 'chatgpt', accounts }) } }
  })
  http(on)
  await start($)
  await b.clock.advance(20_000)
  expect(b.router().settings.activeMode).toBe('claude')
  await b.clock.advance(20_000)
  expect(b.router().settings.activeMode).toBeUndefined()
  expect(b.toasts.filter(text => text === 'The Claude work mode has ended.').length).toBe(1)
  expect(asked).toEqual([])
})

test('/ripple stats returns plain measured text', async ($, on) => {
  boundaries(on)
  const out = await $.command.run({ command: 'ripple', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 140 }, args: 'stats' })
  expect(out.text).toContain('Auto: 0 prompts, 0 requests; 0 weighted tokens')
  expect(out.text).toContain('Workers: light 0, standard 0, deep 0, design 0')
})

for (const surface of ['terminal', 'desktop'] as const) test('quick controls save immediately on ' + surface + ' and Close keeps the changes', async ($, on) => {
  const b = boundaries(on)
  const urls = http(on)
  await start($)
  const ui = await band($, surface)
  expect(await ui.find({ type: 'Text', text: 'ClaudeRipple' })).toBeUndefined()
  await ui.press({ key: 'settings' })
  expect(await ui.find({ type: 'Text', text: 'Quick settings' })).toBeDefined()
  expect(await ui.find({ key: 'save' })).toBeUndefined()
  const puts = () => b.settingsRequests.filter(r => r.method === 'PUT').length
  let count = puts()
  await ui.press({ key: 'bias-2' })
  expect(b.router().settings.bias).toBe(2)
  expect(puts()).toBe(++count)
  await ui.press({ key: 'set-auto' })
  expect(b.router().settings.effortAuto).toBe(false)
  expect(puts()).toBe(++count)
  expect(await ui.find({ key: 'bias-2' })).toBeUndefined()
  await ui.press({ key: 'set-auto' })
  expect(b.router().settings.effortAuto).toBe(true)
  expect(puts()).toBe(++count)
  for (const judge of ['jev', 'model', 'haiku'] as const) {
    await ui.press({ key: 'judge-' + judge })
    expect(b.router().settings.judge).toBe(judge)
    expect(puts()).toBe(++count)
  }
  await ui.press({ key: 'set-warm' })
  expect(b.router().settings.keepWarm).toBe(true)
  expect(puts()).toBe(++count)
  await ui.press({ key: 'close' })
  expect(puts()).toBe(count)
  expect(b.router().settings).toMatchObject({ bias: 2, effortAuto: true, judge: 'haiku', keepWarm: true })
  // Opening the panel reads the rung choices once, so a model ticked on the dashboard is offered.
  expect(urls.filter(url => url.endsWith('/api/mod-options')).length).toBe(1)
  await ui.press({ key: 'hide' })
  expect(b.saved.get('bandHidden')).toBe(true)
  await $.command.run({ command: 'ripple-bar', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 140 }, args: '' })
  expect(b.saved.get('bandHidden')).toBe(false)
  await ui.unmount()
})

test('ripple-bar says where the line is when the layout is minimal', async ($, on) => {
  const b = boundaries(on, { layout: 'minimal' })
  http(on)
  await start($)
  const run = () => $.command.run({ command: 'ripple-bar', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 140 }, args: '' })
  expect((await run()).text).toContain('hidden')
  expect(b.saved.get('bandHidden')).toBe(true)
  expect((await run()).text).toContain('Minimal')
})

for (const surface of ['terminal', 'desktop'] as const) test('quick settings select a saved mode, never edit rungs, on ' + surface, async ($, on) => {
  const b = boundaries(on, { modes: BURN })
  http(on)
  await start($)
  const ui = await band($, surface)
  await ui.press({ key: 'settings' })
  // The terminal's Select; the desktop's Mode tile, a drawn segment per mode.
  if (surface === 'desktop') {
    const modes = String((await ui.findAll({ type: 'Svg' })).map(svg => svg.props.alt).find(alt => String(alt).includes('Burn GPT')))
    for (const label of ['Base', 'Burn GPT']) expect(modes, label).toContain(label)
    for (const value of ['', 'burn']) expect(await ui.find({ type: 'Button', key: 'mode-' + value }), value).toBeDefined()
  } else {
    const control = await ui.find({ key: 'mode' })
    expect(control?.type).toBe('Select')
    expect((control?.props.options as { label: string }[]).map(o => o.label)).toEqual(['Base', 'Burn GPT'])
  }
  for (const rung of ['light', 'standard', 'hard', 'plan']) expect(await ui.find({ key: 'rung-' + rung })).toBeUndefined()
  const pick = (value: string) => surface === 'desktop' ? ui.press({ key: 'mode-' + value }) : ui.select({ key: 'mode', value })
  await pick('burn')
  expect(b.router().settings.activeMode).toBe('burn')
  expect(b.router().settings.rules).toEqual(DEFAULTS.rules)
  await pick('')
  expect(b.router().settings.activeMode).toBeUndefined()
  await ui.unmount()
})

test('quick settings show Base even before any mode is saved', async ($, on) => {
  boundaries(on)
  http(on)
  await start($)
  const ui = await band($)
  await ui.press({ key: 'settings' })
  const mode = await ui.find({ key: 'mode' })
  expect((mode?.props.options as { label: string }[]).map(o => o.label)).toEqual(['Base'])
  await ui.unmount()
})

for (const platform of ['Darwin', 'Windows_NT', 'Linux'] as const) test('all settings opens the mod dashboard on ' + platform, async ($, on) => {
  const b = boundaries(on, { language: 'en' }, { platform, env: platform === 'Windows_NT' ? { OS: 'Windows_NT' } : {} })
  http(on)
  await start($)
  await command($, 'settings')
  const ui = await band($)
  await ui.press({ key: 'all-settings' })
  const url = 'http://127.0.0.1:9992/#mod'
  const argv = platform === 'Darwin' ? ['open', url] : platform === 'Windows_NT' ? ['cmd', '/c', 'start', '', url] : ['xdg-open', url]
  expect(b.processes.map(p => p.argv)).toEqual(platform === 'Windows_NT' ? [argv] : [['uname', '-s'], argv])
  expect(b.toasts).toEqual([])
  expect(b.settingsRequests.filter(r => r.method === 'PUT').length).toBe(0)
  await ui.unmount()
})

for (const failure of ['exit', 'throw'] as const) test('a browser ' + failure + ' failure toasts the dashboard URL', async ($, on) => {
  const b = boundaries(on, { language: 'en' }, { platform: 'Darwin', browserFailure: failure })
  http(on)
  await start($)
  await command($, 'settings')
  const ui = await band($)
  await ui.press({ key: 'all-settings' })
  expect(b.toasts).toContain('http://127.0.0.1:9992/#mod')
  expect(b.logs.some(log => log.includes('open mod settings'))).toBe(true)
  await ui.unmount()
})

test('host survey wins; minimal layout renders through SessionMode', async ($, on) => {
  boundaries(on, { layout: 'minimal' })
  http(on)
  await start($)
  const survey = await band($, 'terminal', true)
  expect(await survey.find({ type: 'Text', text: 'host drawing' })).toBeDefined()
  await survey.unmount()
  const above = await band($)
  expect(await above.find({ key: 'auto' })).toBeUndefined()
  const footer = await $.ui.mount({ plugin: 'ripple', component: 'SessionMode', requestId: 'footer', surface: 'terminal', props: { modes: ['plan'] }, viewport: { columns: 140, rows: 40 } })
  expect(await footer.find({ key: 'auto' })).toBeDefined()
  expect(await footer.find({ type: 'Text', text: 'host drawing' })).toBeDefined()
})

test('a desktop survey draws over the band instead of blanking it', async ($, on) => {
  boundaries(on)
  http(on)
  await start($)
  const plain = await band($, 'desktop')
  expect(await plain.find({ key: 'compact' }), 'band without a survey').toBeDefined()
  await plain.unmount()
  const survey = await band($, 'desktop', true)
  expect(await survey.find({ type: 'Text', text: 'host drawing' }), 'host survey').toBeDefined()
  expect(await survey.find({ key: 'compact' }), 'band under the survey').toBeDefined()
  await survey.unmount()
})

test('the dashboard keeps what another mod drew above the prompt, on the terminal and the desktop', async ($, on) => {
  boundaries(on)
  http(on)
  await start($)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await band($, surface)
    expect(await ui.find({ type: 'Text', text: 'host drawing' }), `${surface}: the other mod's drawing`).toBeDefined()
    expect(await ui.find({ key: surface === 'terminal' ? 'auto' : 'compact' }), `${surface}: the band beside it`).toBeDefined()
    await ui.unmount()
  }
  await command($, 'settings')
  const settings = await band($)
  expect(await settings.find({ type: 'Text', text: 'host drawing' }), 'settings card').toBeDefined()
  await settings.unmount()
})

test('log queries by session and reopening follows engine panes, not stale atoms', async ($, on) => {
  const b = boundaries(on)
  const urls = http(on)
  await start($)
  await $.command.run({ command: 'ripple-log', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 140 }, args: '' })
  expect(urls.some(url => url.includes('session=session-test'))).toBe(true)
  expect(b.panes.has('ripple-log')).toBe(true)
  b.panes.clear() // Host reload closed the pane without ui.close.
  await $.command.run({ command: 'ripple-log', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 140 }, args: '' })
  expect(b.panes.has('ripple-log')).toBe(true)
  b.panes.add('ripple-limits')
  const log = await $.ui.mount({ plugin: 'ripple', component: 'Pane', requestId: 'ripple-log', surface: 'desktop', props: { title: 'ClaudeRipple', isFocused: true, bodyColumns: 50, placement: 'inline', scroll: { offset: 0, bodyRows: 30 }, view: {} } })
  await log.press({ key: 'log-close' })
  expect(b.panes.has('ripple-log')).toBe(false)
  expect(b.panes.has('ripple-limits')).toBe(true)
  await log.unmount()
})

test('clear reloads router settings and resume restores cache age', async ($, on) => {
  const b = boundaries(on, { effortAuto: false })
  http(on)
  await $.classic.SessionStart({ source: 'resume', seconds_since_last_response: 120, prompt_cache_likely_expired: false, model: 'claude-opus-5-5' })
  const out = await $.command.run({ command: 'ripple', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 140 }, args: 'debug' })
  expect(out.text).toContain('"lastReplyAt": 880000')
  await $.classic.SessionStart({ source: 'clear' })
  const ui = await band($)
  expect((await ui.find({ key: 'auto' }))?.props.label).toContain('○')
  expect(b.logs).toEqual([])
})

// Issue #211: a conversation swap reaches the mod as `session.load` where the classic SessionStart goes past it, and
// as both where it does not, in an order the engine does not state. The old chat's keep-warm figures must not outlive
// the swap into another chat (chatStart decides it from the id they stand for; the test kit has no bottom for
// `session.load`, so the load's own wiring is read in the hook and the rule is tested in test/mod/session.test.ts).
const resumeStart = (id: string, seconds: number) => ({ source: 'resume' as const, session_id: id, seconds_since_last_response: seconds, prompt_cache_likely_expired: false, model: 'claude-opus-5-5' })
const debugText = async ($: Engine) => (await $.command.run({ command: 'ripple', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 140 }, args: 'debug' })).text
test('a resume into another chat takes its own figures, not a later memo the old chat left', async ($, on) => {
  boundaries(on, { keepWarm: true })
  http(on)
  judgeStub(on)
  await start($)
  // The old chat is warm (last reply 30 s ago), so its memo outlasts the one the resumed chat's 10 minutes give.
  await $.classic.SessionStart(resumeStart('old-chat', 30))
  expect(await debugText($)).toContain('"lastReplyAt": 970000')
  await $.classic.SessionStart(resumeStart('new-chat', 600))
  const out = await debugText($)
  expect(out).toContain('"lastReplyAt": 400000')
  expect(out).not.toContain('"lastReplyAt": 970000')
})

test('a resume of the chat the memo already stands for keeps a memo a ping refreshed', async ($, on) => {
  boundaries(on, { keepWarm: true })
  http(on)
  judgeStub(on)
  await start($)
  await $.classic.SessionStart(resumeStart('same-chat', 30))
  await $.classic.SessionStart(resumeStart('same-chat', 600))
  expect(await debugText($)).toContain('"lastReplyAt": 970000')
})

test('Save caps a high judge pick until the reported limit resets', async ($, on) => {
  const b = boundaries(on, {}, { limits: [{ kind: 'five_hour', percentUsed: 86, resetsAt: new Date(NOW + 60000).toISOString() }] })
  http(on)
  judgeStub(on, '{"effort":"max","sure":0.9,"why":"hard"}')
  const sent = stepStub(on)
  await start($)
  await b.clock.advance(1)
  await command($, 'save')
  await submit($)
  await step($)
  await complete($)
  await b.clock.advance(60000)
  await submit($)
  await step($)
  expect(sent.map(s => s.effort)).toEqual(['medium', 'max'])
})

test('an unsure Jev still decides: no Haiku call, no alert, key only to TypeSafe', async ($, on) => {
  const b = boundaries(on, { judge: 'jev' }, { key: 'test-secret' })
  const judges = judgeStub(on, '{"effort":"high","why":"fallback"}')
  const sent = stepStub(on)
  const destinations: string[] = []
  on('http.fetch', ($, e, next) => {
    if (e.url.endsWith('/api/mod-settings')) return next(e)
    if (e.init?.headers?.authorization) destinations.push(e.url)
    if (e.url === 'https://api.typesafe.ai/v1/systemone') {
      expect(e.init?.headers?.authorization).toBe('Bearer test-secret')
      const body = JSON.parse(jsonBody(e.init?.body))
      expect(body.questions.effort.type).toBe('choice')
      return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ answers: { effort: { choice: 'low', confidence: 0.2 } } }) } }
    }
    return { value: { ok: true, status: 200, headers: {}, text: '{"requests":[]}' } }
  })
  await start($)
  await submit($)
  await step($)
  expect(judges.length).toBe(0)
  // Torn at 0.2 with no odds given, the session keeps the effort it runs at.
  expect(sent[0]?.effort).toBe('medium')
  expect(destinations).toEqual(['https://api.typesafe.ai/v1/systemone'])
  // An unsure answer is not a judge failure: no toast, no alert card.
  expect(b.toasts).toEqual([])
  expect(await (await band($)).find({ type: 'Text', text: /not answering/ })).toBeUndefined()
})

test('Command Code Jev sends both judge questions to the router and never switches to a paid Jev key', async ($, on) => {
  const paths: string[] = []
  const b = boundaries(on, { judge: 'jev', jevSource: 'command-code' }, { key: 'unused-typesafe-secret', paths })
  const judges = judgeStub(on, '{"effort":"low","why":"fallback"}')
  const sent = stepStub(on)
  const urls: string[] = []
  let requests = 0
  let configured = true
  on('http.fetch', ($, e, next) => {
    if (e.url.endsWith('/api/mod-settings')) return next(e)
    urls.push(e.url)
    if (e.url.endsWith('/api/jev/command-code')) {
      if (e.init?.method !== 'POST') return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ configured }) } }
      requests++
      expect(e.url).toBe('http://127.0.0.1:9992/api/jev/command-code')
      expect(e.init.headers?.authorization).toBeUndefined()
      expect(JSON.parse(jsonBody(e.init.body)).questions).toMatchObject({ effort: { type: 'choice' }, asked: { type: 'choice' } })
      if (!configured) return { value: { ok: false, status: 409, headers: {}, text: '{}' } }
      return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ answers: { effort: { choice: 'low', confidence: 0.9 }, asked: { choice: 'high', confidence: 0.99 } } }) } }
    }
    return { value: { ok: true, status: 200, headers: {}, text: '{"requests":[]}' } }
  })
  await start($)
  await submit($)
  await step($)
  expect(requests).toBe(1)
  expect(sent[0]?.effort).toBe('high')
  expect(judges.length).toBe(0)
  await complete($)
  await b.clock.advance(60000)
  configured = false
  await submit($, 'Now implement another specified change and verify.')
  expect(requests).toBe(2)
  expect(judges.length).toBe(1)
  expect(urls.every(url => url.startsWith('http://127.0.0.1:9992/'))).toBe(true)
  expect(paths.some(path => path.includes('/.config/jev/') || path.includes('/.commandcode/'))).toBe(false)
})

test('Jev times out at five seconds without blocking the person prompt, and says so only the second time running', async ($, on) => {
  const b = boundaries(on, { judge: 'jev' }, { key: 'test-secret' })
  const judges = judgeStub(on, '{"effort":"medium","why":"fallback"}')
  on('http.fetch', async ($, e, next) => {
    if (e.url.endsWith('/api/mod-settings')) return next(e)
    if (e.url.includes('typesafe.ai')) await b.clock.sleep(6000)
    return { value: { ok: true, status: 200, headers: {}, text: '{"requests":[]}' } }
  })
  await start($)
  const pending = submit($)
  await b.clock.settle()
  // The judge's own timeout rose from three seconds to five on 2026-10-22 (register.tsx judge);
  // advancing the old three would leave the race pending and hang the prompt.
  await b.clock.advance(5000)
  const out = await pending
  expect(out.text).toContain('Implement')
  expect(judges.length).toBe(1)
  // One slow answer is a bad moment: Haiku covered it and nothing is said.
  expect(b.toasts.some(t => t.includes('timed out'))).toBe(false)
  const again = submit($, 'Refactor the parser across three files and verify.')
  await b.clock.settle()
  await b.clock.advance(5000)
  await again
  expect(b.toasts.some(t => t.includes('timed out'))).toBe(true)
})

test('a dropped Jev connection says it in plain words, and only the second time running', async ($, on) => {
  const b = boundaries(on, { judge: 'jev' }, { key: 'test-secret' })
  const judges = judgeStub(on, '{"effort":"medium","why":"fallback"}')
  on('http.fetch', ($, e, next) => {
    if (e.url.endsWith('/api/mod-settings')) return next(e)
    if (e.url.includes('typesafe.ai')) throw new Error('ripple: $.http.fetch(https://api.typesafe.ai/v1/systemone) failed: ECONNRESET: The socket connection was closed unexpectedly.')
    return { value: { ok: true, status: 200, headers: {}, text: '{"requests":[]}' } }
  })
  await start($)
  await submit($)
  expect(judges.length).toBe(1)
  expect(b.toasts).toEqual([])
  await submit($, 'Refactor the parser across three files and verify.')
  expect(b.toasts.some(t => t.includes('network unavailable'))).toBe(true)
  expect(b.toasts.some(t => t.includes('ECONNRESET'))).toBe(false)
  // The card blames the connection, not the judge.
  const ui = await band($)
  expect(await ui.find({ type: 'Text', text: /connection is unsteady/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /not answering/ })).toBeUndefined()
})

test('router judge falls back and Haiku retries its alias when unanswered', async ($, on) => {
  boundaries(on, { judge: 'model', judgeModel: 'test-router-model' })
  http(on)
  const models: string[] = []
  on('model.complete', ($, e) => {
    models.push(e.model)
    return { value: e.model === 'haiku' ? { isAnswered: true, text: '{"effort":"low","why":"simple"}', usage: USAGE } : { isAnswered: false, reason: 'empty-reply', usage: USAGE } }
  })
  const sent = stepStub(on)
  await start($)
  await submit($)
  await step($)
  expect(models).toEqual(['test-router-model', 'claude-haiku-5-5', 'haiku'])
  expect(sent[0]?.effort).toBe('low')
})

test('Jev key input preserves other env lines and chmods the file 600', async ($, on) => {
  let readingForSave = false
  const b = boundaries(on, { judge: 'jev' }, { envFile: () => readingForSave ? 'OTHER=keep\nTYPESAFE_API_KEY=old\nTAIL=yes\n' : '' })
  http(on)
  const path = '/home/test/.config/jev/.env'
  await start($)
  await command($, 'settings')
  const ui = await band($)
  readingForSave = true
  await ui.input({ key: 'jev-key', text: 'new-$&-$$-key' })
  expect(await ui.find({ key: 'jev-key' })).toBeUndefined()
  expect(await ui.find({ key: 'jev-test' })).toBeUndefined()
  expect(b.files.get(path)).toBe('OTHER=keep\nTYPESAFE_API_KEY=new-$&-$$-key\nTAIL=yes\n')
  expect(b.processes.at(-1)?.argv).toEqual(['chmod', '600', path])
})

test('Jev Test displays latency and a missing-key result', async ($, on) => {
  boundaries(on, { judge: 'jev' })
  http(on)
  judgeStub(on, '{"effort":"low","why":"fallback"}')
  await start($)
  await command($, 'settings')
  const ui = await band($)
  await ui.press({ key: 'jev-test' })
  expect(await ui.find({ type: 'Text', text: /0 ms · low · Jev key missing/ })).toBeDefined()
  await ui.unmount()
})

test('reload restores the retired waiting classification to running without losing its tool', async ($, on) => {
  boundaries(on)
  http(on)
  let legacy = true
  let records: AgentRec[] = []
  on('state.get', { plugin: 'ripple', key: 'agents' }, ($, e, next) => legacy ? { value: { value: [{ id: 'old', state: 'waiting', startedAt: NOW - 30_000, cost: 0, now: 'Bash npm test', toolSince: NOW - 30_000 }], version: 0 } } : next(e))
  on('state.set', { plugin: 'ripple', key: 'agents' }, async ($, e, next) => { legacy = false; records = e.value as AgentRec[]; return next(e) })
  await start($)
  expect(records[0]).toMatchObject({ id: 'old', state: 'running', now: 'Bash npm test', toolSince: NOW - 30_000 })
})

test('known agents stay running through a long tool and finish with cost', async ($, on) => {
  const b = boundaries(on)
  http(on)
  judgeStub(on)
  spawnStub(on)
  stepStub(on)
  on('tool.call', async () => { await b.clock.sleep(30000); return { result: 'ok' } })
  await start($)
  await $.agent.spawn(SPAWN)
  await step($, 'deepseek-v4.1-flash@low', 'low', 'worker-1')
  const input: ToolCallInput = { tool: 'Bash', command: 'npm test', agentId: 'worker-1', tool_use_id: 'tool-long' }
  const tool = $.tool.call(input)
  await b.clock.settle()
  await b.clock.advance(15000)
  const ui = await $.ui.mount({ plugin: 'ripple', component: 'Pane', requestId: 'ripple-agents', surface: 'terminal', props: { title: 'Agents', isFocused: true, bodyColumns: 100, placement: 'inline', scroll: { offset: 0, bodyRows: 30 }, view: {} } })
  expect(await ui.find({ type: 'Text', text: /waiting/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Bash npm test · 15s/ })).toBeDefined()
  const desktop = await $.ui.mount({ plugin: 'ripple', component: 'Pane', requestId: 'ripple-agents', surface: 'desktop', props: { title: 'Agents', isFocused: true, bodyColumns: 100, placement: 'inline', scroll: { offset: 0, bodyRows: 30 }, view: {} } })
  const age = await desktop.find({ type: 'Text', text: '15s' })
  expect(age?.props.color).toBe('#f2f0eb')
  await desktop.unmount()
  await b.clock.advance(15000)
  await tool
  await complete($, 'worker-1')
  expect(await ui.find({ type: 'Text', text: 'Rename variable' })).toBeDefined()
  // The Claude app's count: one step's prompt (100 + 40000 cached) plus its output (10), not the weighted cost.
  // The cached share is rounded down, so 40000/40100 reads 99%, never a whole 100.
  expect(await ui.find({ type: 'Text', text: 'tokens 40k · cache 99% · tools 1' })).toBeDefined()
})

test('an agent keeps the API\'s token counts, its tools and the effort it was sent at; its card opens its conversation and goes back', async ($, on) => {
  const reads: string[] = []
  const b = boundaries(on, {}, { agentMessages: id => {
    reads.push(id)
    return [{ role: 'user', text: 'Rename one local variable and verify it.', toolUses: [] }, { role: 'assistant', text: 'Renamed it.', toolUses: [{ tool_use_id: 't1', tool: 'Bash', input: { command: 'npm test' }, text: 'ok' }] }]
  } })
  http(on)
  judgeStub(on)
  spawnStub(on)
  stepStub(on, { input_tokens: 300, output_tokens: 50, cache_read_input_tokens: 9000, cache_creation_input_tokens: 700 })
  on('tool.call', () => ({ result: 'ok' }))
  let written: AgentRec[] = []
  on('state.set', { plugin: 'ripple', key: 'agents' }, async ($, e, next) => {
    const result = await next(e)
    written = e.value as AgentRec[]
    return result
  })
  await start($)
  // The light rung runs DeepSeek, whose routed id carries @low whatever the request's effort says.
  await $.agent.spawn({ ...SPAWN, prompt: `[[ripple: light]]\n${SPAWN.prompt}` })
  await step($, 'deepseek-v4.1-flash@low', 'high', 'worker-1')
  await step($, 'deepseek-v4.1-flash@low', 'high', 'worker-1')
  const input: ToolCallInput = { tool: 'Bash', command: 'npm test', agentId: 'worker-1', tool_use_id: 'tool-a' }
  await $.tool.call(input)
  const rec = written.find(a => a.id === 'worker-1')
  // The last step's counts, not a sum of both steps' prompts; the output totals every step.
  expect(rec?.usage).toEqual({ input: 300, cached: 9000, cacheWrite: 700, output: 50 })
  expect(rec?.outputTotal).toBe(100)
  expect(rec?.tools).toBe(1)
  expect(rec?.effort).toBe('low')
  expect(rec?.answeredBy).toBe('deepseek-v4.1-flash@low')
  expect(rec?.provider).toBe('deepseek')
  const ui = await $.ui.mount({ plugin: 'ripple', component: 'Pane', requestId: 'ripple-agents', surface: 'terminal', props: { title: 'Agents', isFocused: true, bodyColumns: 100, placement: 'inline', scroll: { offset: 0, bodyRows: 30 }, view: {} } })
  expect(await ui.find({ type: 'Text', text: /tokens 10k · cache 90% · tools 1/ })).toBeDefined()
  expect(reads).toEqual([])
  await ui.press({ key: 'open-worker-1' })
  expect(reads).toContain('worker-1')
  // The app's own agent view is asked first; the test engine draws no main view, so the refusal
  // goes to the debug log and the conversation is read here. Opened, the pane is asked to go to
  // the conversation's end, its newest words; the test engine scrolls nothing either.
  expect(b.logs.filter(log => log.includes('agents view'))).toEqual(['ClaudeRipple agents view: no implementation for ui.view'])
  expect(b.logs.filter(log => log.includes('agents scroll'))).toEqual(['ClaudeRipple agents scroll: no implementation for ui.scroll'])
  expect(await ui.find({ type: 'Text', text: 'Renamed it.' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'npm test' })).toBeDefined()
  await ui.press({ key: 'back' })
  expect(await ui.find({ type: 'Text', text: 'Renamed it.' })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'open-worker-1' })).toBeDefined()
})

test('an agent\'s card takes the app to the agent\'s own view, and the pane stays on its list', async ($, on) => {
  const reads: string[] = []
  boundaries(on, {}, { agentMessages: id => { reads.push(id); return [] } })
  http(on)
  judgeStub(on)
  spawnStub(on)
  stepStub(on, { input_tokens: 300, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })
  const viewed: unknown[] = []
  on('ui.view', ($, e) => { viewed.push(e); return { value: {} } })
  await start($)
  await $.agent.spawn(SPAWN)
  await step($, 'deepseek-v4.1-flash@low', 'high', 'worker-1')
  const ui = await $.ui.mount({ plugin: 'ripple', component: 'Pane', requestId: 'ripple-agents', surface: 'terminal', props: { title: 'Agents', isFocused: true, bodyColumns: 100, placement: 'inline', scroll: { offset: 0, bodyRows: 30 }, view: {} } })
  await ui.press({ key: 'open-worker-1' })
  expect(viewed).toEqual([{ agentId: 'worker-1' }])
  expect(reads).toEqual([])
  expect(await ui.find({ type: 'Button', key: 'open-worker-1' })).toBeDefined()
})

test('an agent\'s run of tool calls unfolds on press, its paths short against the session folder, and folds again once the pane goes back', async ($, on) => {
  boundaries(on, {}, { agentMessages: () => [
    { role: 'user', text: 'Run the tests.', toolUses: [] },
    { role: 'assistant', text: 'Running.', toolUses: [
      { tool_use_id: 'c1', tool: 'Bash', input: { command: 'cd /work/android && ./gradlew test' }, text: 'ok' },
      { tool_use_id: 'c2', tool: 'Read', input: { file_path: '/work/core/A.kt' }, text: 'ok' },
    ] },
  ] })
  http(on)
  judgeStub(on)
  spawnStub(on)
  stepStub(on)
  const runs: unknown[] = []
  on('state.set', { plugin: 'ripple', key: 'agentRunsOpen' }, async ($, e, next) => {
    runs.push(e.value)
    return next(e)
  })
  await start($)
  await $.agent.spawn(SPAWN)
  const ui = await $.ui.mount({ plugin: 'ripple', component: 'Pane', requestId: 'ripple-agents', surface: 'terminal', props: { title: 'Agents', isFocused: true, bodyColumns: 100, placement: 'inline', scroll: { offset: 0, bodyRows: 30 }, view: {} } })
  await ui.press({ key: 'open-worker-1' })
  expect(await ui.find({ type: 'Button', text: /^Ran a command, read a file/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: './gradlew test' })).toBeUndefined()
  await ui.press({ key: 'run-c1' })
  expect(await ui.find({ type: 'Text', text: /^\.\/gradlew test$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^core\/A\.kt$/ })).toBeDefined()
  await ui.press({ key: 'run-c1' })
  expect(await ui.find({ type: 'Text', text: './gradlew test' })).toBeUndefined()
  await ui.press({ key: 'run-c1' })
  expect(runs.at(-1)).toEqual(['c1'])
  await ui.press({ key: 'back' })
  // Back on the list, the unfolded run is forgotten.
  expect(runs.at(-1)).toEqual([])
  await ui.press({ key: 'open-worker-1' })
  expect(await ui.find({ type: 'Text', text: './gradlew test' })).toBeUndefined()
})

// ---- Handoff (2026-10-24: one press, the session's model writes it in a fork) -------------------

/** The claude:// link a handoff opened, and its query. */
function opened(b: { processes: { argv: readonly string[] }[] }): URLSearchParams | undefined {
  const link = b.processes.map(p => p.argv.at(-1) ?? '').find(arg => arg.startsWith('claude://code/new?'))
  return link ? new URLSearchParams(link.slice('claude://code/new?'.length)) : undefined
}

// 2026-10-13: a handoff that cleared the chat lost the owner the chat. It never clears, and it
// sends nothing to this chat: the note waits in the new session's prompt box.
test('the band\'s Handoff has the session write the note in a fork and opens a new session in the folder, this chat untouched', async ($, on) => {
  const b = boundaries(on)
  http(on)
  const commands: string[] = []
  on('command.run', { command: 'clear' }, () => { commands.push('clear'); return {} })
  const prompts: string[] = []
  on('model.fork', ($, e) => { prompts.push(e.prompt); return { value: { isAnswered: true, text: 'Resume: the band fix is half done.', usage: USAGE } } })
  await start($)
  const ui = await band($)
  expect(await ui.find({ type: 'Button', key: 'handoff' })).toBeDefined()
  await ui.press({ key: 'handoff' })
  await b.clock.advance(15000)
  expect(prompts).toEqual([QUICK_PROMPT])
  const query = opened(b)
  expect(query?.get('folder')).toBe('/work')
  expect(query?.get('source')).toBe('services')
  expect(query?.get('q')).toContain('the band fix is half done')
  expect(query?.get('q')).toContain('Continue with the justified next action')
  expect(b.submitted).toEqual([])
  expect(b.filled).toEqual([])
  expect(commands).toEqual([])
  const card = await band($, 'desktop')
  expect(await card.find({ type: 'Text', text: 'Handoff done' })).toBeDefined()
  expect(await card.find({ type: 'Text', text: /^A new session opened with the handoff filled in/ })).toBeDefined()
})

test('a long handoff is saved under handoffs and the new session\'s box only names the file', async ($, on) => {
  const b = boundaries(on)
  http(on)
  const note = 'Resume: ' + 'verify the pending step. '.repeat(600)
  on('model.fork', () => ({ value: { isAnswered: true, text: note, usage: USAGE } }))
  await start($)
  await (await band($)).press({ key: 'handoff' })
  await b.clock.advance(15000)
  const path = [...b.files.keys()].find(p => p.startsWith('/home/test/.clauderipple/handoffs/handoff-') && p.endsWith('.md'))
  expect(path).toBeDefined()
  expect(b.files.get(path!)).toContain(note.trim())
  expect(opened(b)?.get('q')).toBe(`Read the handoff in ${path} and continue from it.`)
})

test('a handoff that cannot open a new session is copied; without a clipboard it fills this prompt', async ($, on) => {
  const b = boundaries(on, {}, { browserFailure: 'exit' })
  http(on)
  const copied: string[] = []
  let clipboard = true
  on('ui.copy', ($, e) => { copied.push(e.text); return { value: clipboard ? { isCopied: true } : { isCopied: false, reason: 'no-clipboard' } } as never })
  on('model.fork', () => ({ value: { isAnswered: true, text: 'Pending: verify the changed files.', usage: USAGE } }))
  await start($)
  await (await band($)).press({ key: 'handoff' })
  await b.clock.advance(15000)
  expect(copied.length).toBe(1)
  expect(copied[0]).toContain('Pending: verify the changed files.')
  expect(b.toasts.some(t => t.includes('Could not open a new session'))).toBe(true)
  expect(b.filled).toEqual([])
  const card = await band($, 'desktop')
  expect(await card.find({ type: 'Text', text: 'The resume note was copied; this chat was kept.' })).toBeDefined()
  // Copy again, with the clipboard gone: the note goes into this chat's prompt box, not sent.
  clipboard = false
  await card.press({ key: 'copy' })
  expect(b.filled[0]).toContain('Pending: verify the changed files.')
  expect(b.toasts.some(t => t.includes('clipboard unavailable'))).toBe(true)
  expect(b.submitted).toEqual([])
})

test('a handoff whose fork fails or answers nothing fails with a toast and sends nothing here', async ($, on) => {
  const b = boundaries(on)
  http(on)
  let forks = 0
  on('model.fork', () => ({ value: ++forks === 1 ? { isAnswered: false, reason: 'nothing-to-fork' } : { isAnswered: true, text: '  ', usage: USAGE } }) as never)
  await start($)
  const first = await band($)
  await first.press({ key: 'handoff' })
  await first.unmount()
  await b.clock.advance(15000)
  expect(forks).toBe(1)
  expect(b.toasts.filter(t => t.includes('handoff failed')).length).toBe(1)
  const card = await band($, 'desktop')
  expect(await card.find({ type: 'Text', text: 'That did not finish' })).toBeDefined()
  await card.press({ key: 'dismiss' })
  await (await band($)).press({ key: 'handoff' })
  await b.clock.advance(15000)
  expect(forks).toBe(2)
  expect(b.toasts.filter(t => t.includes('handoff failed')).length).toBe(2)
  expect(b.submitted).toEqual([])
  expect(b.filled).toEqual([])
  expect(opened(b)).toBeUndefined()
})

test('a handoff pressed mid-turn is written once the turn ends', async ($, on) => {
  const b = boundaries(on, { effortAuto: false })
  http(on)
  let forks = 0
  on('model.fork', () => { forks++; return { value: { isAnswered: true, text: 'Resume: tests pending.', usage: USAGE } } })
  await start($)
  await submit($)
  await (await band($)).press({ key: 'handoff' })
  await b.clock.advance(15000)
  expect(forks).toBe(0)
  await complete($)
  await b.clock.advance(15000)
  expect(forks).toBe(1)
  expect(opened(b)?.get('q')).toContain('tests pending')
  // Only the person's own prompt went to this chat.
  expect(b.submitted).toEqual(['Implement the bounded change and verify the tests.'])
})

test('a restored manual pick yields to the first app effort, but a fresh manual pick applies', async ($, on) => {
  const b = boundaries(on, { effortAuto: false })
  b.saved.set('pick', { effort: 'max', by: 'manual', why: 'old chat', at: 0 })
  http(on)
  const sent = stepStub(on)
  await start($)
  await step($, 'claude-opus-5-5', 'medium')
  expect(sent[0]?.effort).toBe('medium')
  await complete($)
  const ui = await band($)
  await ui.press({ key: 'effort' })
  await ui.press({ key: 'pick-high' })
  await step($, 'claude-opus-5-5', 'medium')
  expect(sent[1]?.effort).toBe('high')
})

test('first-run setup finishes once and keeps its saved choices', async ($, on) => {
  const b = boundaries(on, { setupDone: false })
  http(on)
  await start($)
  const ui = await band($)
  expect(await ui.find({ type: 'Text', text: 'Welcome to ClaudeRipple' })).toBeDefined()
  await ui.press({ key: 'next' })
  await ui.press({ key: 'next' })
  await ui.press({ key: 'set-warm' })
  await ui.press({ key: 'next' })
  await ui.press({ key: 'finish' })
  expect(b.router().settings).toMatchObject({ setupDone: true, keepWarm: true })
  expect(b.storeWrites).not.toContain('settings')
  expect(b.storeWrites).not.toContain('setupDone')
})

test('saving unrelated settings cannot revive stopped keep-warm; toggling it can', async ($, on) => {
  const b = boundaries(on, { keepWarm: true })
  http(on)
  stepStub(on)
  let forks = 0
  on('model.fork', () => { forks++; return { value: { isAnswered: false, reason: 'nothing-to-fork' } } })
  await start($)
  await step($)
  await complete($)
  await advanceIdle(b.clock, 3375000)
  expect(forks).toBe(1)
  await command($, 'settings')
  const ui = await band($)
  await ui.press({ key: 'bias-1' })
  await b.clock.advance(15000)
  expect(forks).toBe(1)
  await command($, 'warm')
  await command($, 'warm')
  await b.clock.advance(15000)
  expect(forks).toBe(2)
})

test('Save caps an existing high pick without another judge and records sent effort', async ($, on) => {
  const b = boundaries(on, {}, { limits: [{ kind: 'five_hour', percentUsed: 86, resetsAt: new Date(NOW + 60000).toISOString() }] })
  http(on)
  judgeStub(on, '{"effort":"high","why":"scope"}')
  const sent = stepStub(on)
  await start($)
  await b.clock.advance(1)
  await submit($)
  await step($)
  await command($, 'save')
  await step($)
  expect(sent.map(s => s.effort)).toEqual(['high', 'medium'])
  expect((await command($, 'stats')).text).toContain('medium 0 prompts / 4150 weighted')
})

test('fork aggregate usage wins over the last step without main cost contamination', async ($, on) => {
  const b = boundaries(on, { keepWarm: true })
  http(on)
  judgeStub(on)
  stepStub(on)
  let forks = 0
  on('model.fork', async () => {
    forks++
    await step($)
    await step($)
    return { value: { isAnswered: true, text: 'ok', usage: { input_tokens: 200, output_tokens: 20, cache_read_input_tokens: 80000, cache_creation_input_tokens: 0 } } }
  })
  await start($)
  await step($)
  await complete($)
  await advanceIdle(b.clock, 3375000)
  expect(forks).toBe(1)
  const out = await command($, 'stats')
  expect(out.text).toContain('Auto: 0 prompts, 0 requests')
  expect(out.text).toContain('Warm: 1 pings, 8300 weighted tokens')
})

// ---- Regressions of 2026-10-10 (setup step 2, the band) ----------------------------------------

test('setup step 2 opens the dashboard; its draft preserves edits and follows remote worker settings', async ($, on) => {
  const b = boundaries(on, { setupDone: false })
  http(on)
  await start($)
  const ui = await band($)
  await ui.press({ key: 'judge-model' })
  expect(b.settingsRequests.filter(r => r.method === 'PUT').length).toBe(0)
  await ui.press({ key: 'next' })
  expect(await ui.find({ type: 'Text', text: 'Workers start on the ladder; set it up on the dashboard.' })).toBeDefined()
  await ui.press({ key: 'all-settings' })
  expect(b.processes.at(-1)?.argv).toEqual(['xdg-open', 'http://127.0.0.1:9992/#mod'])
  // Changes on the dashboard reach setup without replacing the person's judge edit.
  const general = DEFAULTS.rules.general
  const light = { target: { agent: 'general-purpose', model: 'haiku' }, effort: 'low' }
  b.remote({ settings: normalizeSettings({ setupDone: false, rules: { general: { ...general, rungs: { ...(general.mode === 'ladder' ? general.rungs : {}), light } } }, keepWarmHours: 8 }), revision: 2, stored: true })
  await b.clock.advance(3000)
  await ui.press({ key: 'next' })
  await ui.press({ key: 'set-warm' })
  await ui.press({ key: 'next' })
  expect(await ui.find({ type: 'Text', text: 'Claude Haiku · gpt-6-1-sol · gpt-6-astra · Claude Opus' })).toBeDefined()
  await ui.press({ key: 'finish' })
  expect(b.router().settings).toMatchObject({ judge: 'model', keepWarm: true, keepWarmHours: 8, setupDone: true })
  const saved = b.router().settings.rules.general
  expect(saved.mode === 'ladder' && saved.rungs.light).toEqual([light])
  expect(b.settingsRequests.filter(r => r.method === 'PUT').map(r => r.revision)).toEqual([2])
  await ui.unmount()
})

test('a poll that finds nothing new writes no state, and the band draws the same pictures', async ($, on) => {
  const b = boundaries(on)
  http(on)
  const writes: string[] = []
  let counting = false
  on('state.set', { plugin: 'ripple' }, async ($, e, next) => { if (counting) writes.push(e.key); return next(e) })
  await start($)
  const ui = await band($, 'desktop')
  await b.clock.advance(3000)
  const before = JSON.stringify(await ui.drawn())
  counting = true
  await b.clock.advance(3000)
  await b.clock.advance(3000)
  expect(writes).toEqual([])
  expect(JSON.stringify(await ui.drawn())).toBe(before)
  await ui.unmount()
})

// 2026-10-24: with workers running, the band's picture and the water stopped short and started over — the band
// read the agent list, written on every agent step and tool call, and took each worker request as
// its route. Each redraw is a new picture, so every one restarts the motion.
test('workers do not redraw the band: it reads agent counts, not the list, and its route is the chat\'s own', async ($, on) => {
  const b = boundaries(on)
  const request = (at: string, target: string, subagent: boolean) => ({ at, source: target, target, provider: 'anthropic', status: 200, ok: true, ms: 1000, session: 'session-test', ...(subagent ? { subagent: true } : {}) })
  let requests = [request('2026-10-10T13:19:10', 'claude-opus-5-5', false)]
  on('http.fetch', { url: /\/api\/requests/ }, () => ({ value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ requests }) } }))
  http(on)
  const reads: string[] = []
  const writes: string[] = []
  let reading = false
  let writing = false
  on('state.get', { plugin: 'ripple' }, ($, e, next) => { if (reading) reads.push(e.key); return next(e) })
  on('state.set', { plugin: 'ripple' }, async ($, e, next) => { if (writing) writes.push(e.key); return next(e) })
  await start($)
  await b.clock.advance(3000)
  reading = true
  const ui = await band($, 'desktop')
  await ui.drawn()
  reading = false
  expect(reads).toContain('agentCounts')
  expect(reads).not.toContain('agents')
  writing = true
  requests = [request('2026-10-10T13:19:20', 'deepseek-v4.1-flash', true), ...requests]
  await b.clock.advance(3000)
  expect(writes).not.toContain('last')
  requests = [request('2026-10-10T13:19:30', 'claude-opus-5-5', false), ...requests]
  await b.clock.advance(3000)
  expect(writes).toContain('last')
  await ui.unmount()
})

test('an idle band is asked again only when the minute it shows changes', async ($, on) => {
  // Each ask is a new answer the desktop draws afresh; idle, only the countdown may cause one.
  const b = boundaries(on)
  http(on)
  judgeStub(on)
  stepStub(on)
  const writes: string[] = []
  const invalidates: number[] = []
  let counting = false
  on('state.set', { plugin: 'ripple' }, async ($, e, next) => { if (counting) writes.push(e.key); return next(e) })
  on('ui.invalidate', ($, e, next) => { if (counting) invalidates.push(b.clock.now()); return next(e) })
  await start($)
  await submit($)
  await step($)
  await complete($)
  const replied = b.clock.now()
  const ui = await band($, 'desktop')
  await b.clock.advance(20_000)
  const before = JSON.stringify(await ui.drawn())
  expect(before).toMatch(/"\d+m"/)
  counting = true
  // Three minutes of polls (3 s) and ticks (15 s).
  for (let i = 0; i < 12; i++) await b.clock.advance(15_000)
  expect(writes).toEqual([])
  expect(invalidates).toEqual([replied + 60_000, replied + 120_000, replied + 180_000])
  const after = JSON.stringify(await ui.drawn())
  expect(after).not.toBe(before)
  // Only the countdown moved: its minutes (value and tip) and the clock of its share.
  const countdownless = (tree: string) => tree.replace(/"handle":\d+/g, '').replace(/\b\d+m\b/g, 'm').replace(/[●◕◑◔○]/g, 'o').replace(/"source":"(?:[^"\\]|\\.)*","alt":"Cache"/g, '"alt":"Cache"')
  expect(countdownless(after)).toBe(countdownless(before))
  await ui.unmount()
})

test('the judge says a failure once per reason, and Jev without a TypeSafe key asks Zen', async ($, on) => {
  const b = boundaries(on, { judge: 'jev' }, { config: { ...CONFIG, providers: { ...CONFIG.providers, 'opencode-zen': { headers: { authorization: 'zen-key' }, models: [{ id: 'jev-1.13' }] } } } })
  const sent: string[] = []
  http(on, false, { ...CONFIG, providers: { ...CONFIG.providers, 'opencode-zen': { headers: { authorization: 'zen-key' }, models: [{ id: 'jev-1.13' }] } } }, e => { sent.push(e.init?.headers?.authorization ?? '') })
  judgeStub(on)
  stepStub(on)
  await start($)
  await submit($)
  expect(sent).toEqual(['zen-key'])
  expect(b.toasts.filter(t => t.startsWith('Judge'))).toEqual([])
})

test('a judge failing for the same reason is said once in a session', async ($, on) => {
  const b = boundaries(on, { judge: 'jev' })
  http(on)
  judgeStub(on)
  stepStub(on)
  await start($)
  await submit($)
  await complete($)
  await submit($, 'Implement the next bounded change and verify the tests again.')
  expect(b.toasts.filter(text => text.includes('keeping the current effort or asking Haiku')).length, JSON.stringify(b.toasts)).toBe(1)
})

// 2026-10-11: on the desktop a toggle was told only by dimness, which the host's hover undoes, so a
// click showed nothing. Each control must change what is drawn next, and a toggle's state must be in
// the drawing itself (the picture's own `on` / `off` on the desktop, ● / ○ on the terminal).
test('every band control changes the next drawing, and a toggle says its state outright', async ($, on) => {
  const b = boundaries(on)
  on('http.fetch', { url: /\/api\/requests/ }, () => ({ value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ requests: [{ at: '2026-10-10T13:19:10', source: 'gpt-6-1-sol@high', target: 'gpt-6.1-sol', provider: 'chatgpt', status: 200, ok: true, ms: 2140, session: 'session-test' }] }) } }))
  http(on)
  await start($)
  await b.clock.advance(3000)
  // The terminal says it in the label (● / ○); the desktop in the control's drawing: a lit icon,
  // a lit word, each picture marked `on` or `off` at its root.
  const desktopState = (n: unknown) => {
    const drawing = JSON.stringify(n ?? '')
    return /<svg[^>]* class=\\"on\\"/.test(drawing) ? 'on' : /<svg[^>]* class=\\"off\\"/.test(drawing) ? 'off' : 'other'
  }
  const state = async (ui: Awaited<ReturnType<typeof band>>, key: string, surface: string) =>
    surface === 'desktop'
      ? desktopState(await ui.find({ type: 'Box', key: key === 'auto' ? 'word-on-auto' : 'hv-' + key }) ?? await ui.find({ type: 'Box', key: 'ghost-' + key }))
      : (n => /●/.test(String(n?.props.label)) ? 'on' : /○/.test(String(n?.props.label)) ? 'off' : 'other')(await ui.find({ type: 'Button', key }))
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await band($, surface)
    const drawn = async () => JSON.stringify(await ui.drawn()).replace(/"handle":\d+/g, '')
    for (const key of surface === 'terminal' ? ['auto', 'warm', 'log', 'agents'] : ['auto', 'warm', 'agents']) {
      const before = await state(ui, key, surface)
      expect(before, surface + ' ' + key).not.toBe('other')
      const tree = await drawn()
      await ui.press({ key })
      expect(await drawn(), surface + ' ' + key).not.toBe(tree)
      expect(await state(ui, key, surface), surface + ' ' + key).toBe(before === 'on' ? 'off' : 'on')
      await ui.press({ key })
      expect(await state(ui, key, surface), surface + ' ' + key + ' again').toBe(before)
    }
    // The effort opens its row of levels (the terminal's `e: Effort`, the desktop's level itself).
    expect(await ui.find({ key: 'pick-low' })).toBeUndefined()
    await ui.press({ key: 'effort' })
    expect(await ui.find({ type: 'Button', key: 'pick-low' }), surface).toBeDefined()
    await ui.press({ key: 'effort' })
    expect(await ui.find({ key: 'pick-low' })).toBeUndefined()
    if (surface === 'desktop') {
      // The route opens the log, shown as on at once.
      expect(await ui.find({ type: 'Text', text: 'gpt-6.1-sol' })).toBeDefined()
      await ui.press({ key: 'route' })
      expect(b.panes.has('ripple-log')).toBe(true)
      await ui.press({ key: 'route' })
      expect(b.panes.has('ripple-log')).toBe(false)
    }
    await ui.unmount()
  }
})

// 2026-10-14: the band's Clear icon asks before it runs /clear; Cancel leaves the chat alone.
test('the band Clear asks first, and confirming runs the clear once', async ($, on) => {
  const b = boundaries(on)
  http(on)
  const commands: string[] = []
  on('command.run', { command: 'clear' }, () => { commands.push('clear'); return {} })
  await start($)
  const ui = await band($, 'desktop')
  expect(await ui.find({ key: 'clear' })).toBeDefined()
  await ui.press({ key: 'clear' })
  expect(commands).toEqual([])
  expect(await ui.find({ type: 'Text', text: 'Start this conversation over?' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /context is emptied/ })).toBeDefined()
  // Cancel keeps the conversation and closes the card.
  await ui.press({ key: 'dismiss' })
  expect(commands).toEqual([])
  expect(await ui.find({ type: 'Text', text: 'Start this conversation over?' })).toBeUndefined()
  // The main action runs the clear once.
  await ui.press({ key: 'clear' })
  await ui.press({ key: 'clear-go' })
  await b.clock.advance(3000)
  expect(commands).toEqual(['clear'])
  expect(await ui.find({ type: 'Text', text: 'Start this conversation over?' })).toBeUndefined()
  await ui.unmount()
})

// A Desktop approval the phone may hold (no Remote Control): the host decides hold or dialog.
const jsonReply = (text: string) => ({ value: { ok: true, status: 200, headers: {}, text } })
test('a permission the terminal asks is never sent to the host', async ($, on) => {
  const calls: string[] = []
  boundaries(on, {}, { env: { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' } })
  on('classic.PermissionRequest', () => ({}))
  on('http.fetch', { url: /\/api\/mod\/approval/ }, ($, e) => { calls.push(`${e.init?.method ?? 'GET'} ${new URL(e.url).pathname}`); return jsonReply('{"state":"hold"}') })
  http(on)
  await start($)
  const answer = await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'ls' }, permission_suggestions: [] } as never)
  expect(answer.decision).toBeUndefined()
  expect(calls).toEqual([])
})
test('a held Desktop permission waits for the phone and answers the hook with its allow', async ($, on) => {
  const calls: string[] = []
  let polls = 0
  boundaries(on, {}, { env: APP_ENV })
  on('http.fetch', { url: /\/api\/mod\/approval/ }, ($, e) => {
    const method = e.init?.method ?? 'GET'
    calls.push(`${method} ${new URL(e.url).pathname}`)
    if (method === 'POST' && e.url.endsWith('/approval/done')) return jsonReply('{"ok":true}')
    if (method === 'POST') return jsonReply('{"state":"hold"}')
    polls += 1
    return jsonReply(polls < 2 ? '{"state":"pending"}' : '{"state":"answered","answer":{"behavior":"allow"}}')
  })
  http(on)
  await start($)
  const answer = await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'ls' }, permission_suggestions: [] } as never)
  expect(answer.decision).toEqual({ behavior: 'allow' })
  expect(calls).toEqual(['POST /api/mod/approval', 'GET /api/mod/approval', 'GET /api/mod/approval', 'POST /api/mod/approval/done'])
})
// Reported 2026-12-15: a question asked in a session with no Remote Control was never offered to the phone, so the
// phone showed a running tool and "waiting for approval" and the answer had to be given in the Claude app.
const QUESTION = { questions: [{ question: 'Which runner?', header: 'Runner', multiSelect: false, options: [{ label: 'node:test', description: 'built in' }, { label: 'vitest', description: 'other' }] }] }
test('a question is held for the phone, and its answers go back to the engine as the input with `answers`', async ($, on) => {
  const calls: string[] = []
  const bodies: Record<string, unknown>[] = []
  let polls = 0
  boundaries(on, {}, { env: APP_ENV })
  on('classic.PermissionRequest', () => { calls.push('dialog'); return {} })
  on('http.fetch', { url: /\/api\/mod\/approval/ }, ($, e) => {
    const method = e.init?.method ?? 'GET'
    calls.push(`${method} ${new URL(e.url).pathname}`)
    if (method === 'POST' && e.url.endsWith('/approval/done')) return jsonReply('{"ok":true}')
    if (method === 'POST') { bodies.push(JSON.parse(String(e.init?.body))); return jsonReply('{"state":"hold","answers":true}') }
    polls += 1
    return jsonReply(polls < 2 ? '{"state":"pending"}' : '{"state":"answered","answer":{"behavior":"allow","answers":{"Which runner?":"vitest"}}}')
  })
  http(on)
  await start($)
  const answer = await $.classic.PermissionRequest({ tool_name: 'AskUserQuestion', tool_input: QUESTION, permission_suggestions: [] } as never)
  expect(bodies[0]).toMatchObject({ tool: 'AskUserQuestion', input: QUESTION })
  expect(answer.decision).toEqual({ behavior: 'allow', updatedInput: { ...QUESTION, answers: { 'Which runner?': 'vitest' } } })
  expect(calls).not.toContain('dialog')
})
test('a plan is held for the phone, and its approval hands the plan back to the engine', async ($, on) => {
  const calls: string[] = []
  const plan = { plan: '1. do it', planFilePath: '/p.md' }
  boundaries(on, {}, { env: APP_ENV })
  on('classic.PermissionRequest', () => { calls.push('dialog'); return {} })
  on('http.fetch', { url: /\/api\/mod\/approval/ }, ($, e) => {
    const method = e.init?.method ?? 'GET'
    if (method === 'POST' && e.url.endsWith('/approval/done')) return jsonReply('{"ok":true}')
    if (method === 'POST') return jsonReply('{"state":"hold","answers":true}')
    return jsonReply('{"state":"answered","answer":{"behavior":"allow"}}')
  })
  http(on)
  await start($)
  const answer = await $.classic.PermissionRequest({ tool_name: 'ExitPlanMode', tool_input: plan, permission_suggestions: [] } as never)
  expect(answer.decision).toEqual({ behavior: 'allow', updatedInput: plan })
  expect(calls).not.toContain('dialog')
})
test('a host that does not say it takes answers leaves a question to the Mac\'s dialog, and the ask is closed after it', async ($, on) => {
  const calls: string[] = []
  boundaries(on, {}, { env: APP_ENV })
  on('classic.PermissionRequest', () => { calls.push('dialog'); return {} })
  on('http.fetch', { url: /\/api\/mod\/approval/ }, ($, e) => {
    const method = e.init?.method ?? 'GET'
    calls.push(`${method} ${new URL(e.url).pathname}`)
    return jsonReply(e.url.endsWith('/approval/done') ? '{"ok":true}' : '{"state":"hold"}')
  })
  http(on)
  await start($)
  const answer = await $.classic.PermissionRequest({ tool_name: 'AskUserQuestion', tool_input: QUESTION, permission_suggestions: [] } as never)
  expect(answer.decision).toBeUndefined()
  expect(calls).toEqual(['POST /api/mod/approval', 'dialog', 'POST /api/mod/approval/done'])
})
test('an approval the Mac answers first goes to the dialog, and the ask is forgotten after it', async ($, on) => {
  const calls: string[] = []
  boundaries(on, {}, { env: APP_ENV })
  on('classic.PermissionRequest', () => ({}))
  on('http.fetch', { url: /\/api\/mod\/approval/ }, ($, e) => {
    calls.push(`${e.init?.method ?? 'GET'} ${new URL(e.url).pathname}`)
    return jsonReply(e.url.endsWith('/approval/done') ? '{"ok":true}' : '{"state":"local"}')
  })
  http(on)
  await start($)
  const answer = await $.classic.PermissionRequest({ tool_name: 'Edit', tool_input: { file_path: 'a.txt' }, permission_suggestions: [] } as never)
  // The Mac's dialog answers: the hook returns the engine's own answer, never one of its own.
  expect(answer.decision).toBeUndefined()
  expect(calls).toEqual(['POST /api/mod/approval', 'POST /api/mod/approval/done'])
})
test('a host without the approval route leaves every permission to the dialog', async ($, on) => {
  const calls: string[] = []
  boundaries(on, {}, { env: APP_ENV })
  on('classic.PermissionRequest', () => ({}))
  on('http.fetch', { url: /\/api\/mod\/approval/ }, ($, e) => { calls.push(`${e.init?.method ?? 'GET'} ${new URL(e.url).pathname}`); return { value: { ok: false, status: 404, headers: {}, text: '{"error":"unknown"}' } } })
  http(on)
  await start($)
  const answer = await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'ls' }, permission_suggestions: [] } as never)
  expect(answer.decision).toBeUndefined()
  expect(calls).toEqual(['POST /api/mod/approval'])
})
test('a hold the host stops answering is closed at the host before the dialog opens, and forgotten after it', async ($, on) => {
  const calls: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV })
  on('classic.PermissionRequest', () => { calls.push('dialog'); return {} })
  on('http.fetch', { url: /\/api\/mod\/approval/ }, ($, e) => {
    const method = e.init?.method ?? 'GET'
    calls.push(`${method} ${new URL(e.url).pathname}`)
    if (method === 'POST' && e.url.endsWith('/approval/done')) return jsonReply('{"ok":true}')
    if (method === 'POST') return jsonReply('{"state":"hold"}')
    return { value: { ok: false, status: 503, headers: {}, text: '{"error":"down"}' } }
  })
  http(on)
  await start($)
  const pending = $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'ls' }, permission_suggestions: [] } as never)
  // The hook retries once a second until a window has passed since its last poll, then stops. That poll went out at 7 s,
  // so the host fences the hold at 15 s, and the dialog opens a margin after that.
  for (let step = 0; step < 15; step++) await b.clock.advance(1000)
  expect(calls).not.toContain('dialog')
  await b.clock.advance(250)
  const answer = await pending
  // The Mac's dialog answers, and the phone's card was closed before it opened.
  expect(answer.decision).toBeUndefined()
  expect(calls).toEqual(['POST /api/mod/approval', ...Array(8).fill('GET /api/mod/approval'), 'POST /api/mod/approval/done', 'dialog', 'POST /api/mod/approval/done'])
})
test('a hook the host cannot reach gives the dialog only a freshness window after its last answered poll', async ($, on) => {
  const calls: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV })
  let polls = 0
  on('classic.PermissionRequest', () => { calls.push('dialog'); return {} })
  on('http.fetch', { url: /\/api\/mod\/approval/ }, ($, e) => {
    const method = e.init?.method ?? 'GET'
    calls.push(`${method} ${new URL(e.url).pathname}`)
    if (method === 'POST' && e.url.endsWith('/approval/done')) return jsonReply('{"ok":true}')
    if (method === 'POST') return jsonReply('{"state":"hold"}')
    polls += 1
    return polls === 1 ? jsonReply('{"state":"pending"}') : { value: { ok: false, status: 503, headers: {}, text: '{"error":"down"}' } }
  })
  http(on)
  await start($)
  const pending = $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'ls' }, permission_suggestions: [] } as never)
  // The last answered poll was the hold's first moment. The hook's last poll went out at 7 s, the host fences the hold
  // at 15 s, so the dialog waits for that: at 15 s it is still closed, and it opens a margin later.
  for (let step = 0; step < 15; step++) await b.clock.advance(1000)
  expect(calls).not.toContain('dialog')
  await b.clock.advance(250)
  const answer = await pending
  expect(answer.decision).toBeUndefined()
  expect(calls).toEqual(['POST /api/mod/approval', ...Array(9).fill('GET /api/mod/approval'), 'POST /api/mod/approval/done', 'dialog', 'POST /api/mod/approval/done'])
})
test('a poll the host never answers is cut at the freshness window, and the dialog opens a margin after that poll\'s window', async ($, on) => {
  const calls: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV })
  on('classic.PermissionRequest', () => { calls.push('dialog'); return {} })
  on('http.fetch', { url: /\/api\/mod\/approval/ }, ($, e) => {
    const method = e.init?.method ?? 'GET'
    calls.push(`${method} ${new URL(e.url).pathname}`)
    if (method === 'POST' && e.url.endsWith('/approval/done')) return jsonReply('{"ok":true}')
    if (method === 'POST') return jsonReply('{"state":"hold"}')
    return new Promise(() => {})
  })
  http(on)
  await start($)
  const pending = $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'ls' }, permission_suggestions: [] } as never)
  // Its one poll went out at 0 s and was cut at the window (8 s): the dialog opens a margin after that poll's window.
  for (let step = 0; step < 8; step++) await b.clock.advance(1000)
  expect(calls).not.toContain('dialog')
  await b.clock.advance(250)
  const answer = await pending
  expect(answer.decision).toBeUndefined()
  expect(calls).toEqual(['POST /api/mod/approval', 'GET /api/mod/approval', 'POST /api/mod/approval/done', 'dialog', 'POST /api/mod/approval/done'])
})
test('a hook the host cannot reach at first takes the host\'s answer when a poll gets through inside the window', async ($, on) => {
  const calls: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV })
  let polls = 0
  on('classic.PermissionRequest', () => { calls.push('dialog'); return {} })
  on('http.fetch', { url: /\/api\/mod\/approval/ }, ($, e) => {
    const method = e.init?.method ?? 'GET'
    calls.push(`${method} ${new URL(e.url).pathname}`)
    if (method === 'POST' && e.url.endsWith('/approval/done')) return jsonReply('{"ok":true}')
    if (method === 'POST') return jsonReply('{"state":"hold"}')
    polls += 1
    if (polls < 3) return { value: { ok: false, status: 503, headers: {}, text: '{"error":"down"}' } }
    return jsonReply('{"state":"answered","answer":{"behavior":"allow"}}')
  })
  http(on)
  await start($)
  const pending = $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'ls' }, permission_suggestions: [] } as never)
  for (let step = 0; step < 3; step++) await b.clock.advance(1000)
  const answer = await pending
  expect(answer.decision).toEqual({ behavior: 'allow' })
  expect(calls).not.toContain('dialog')
})
test('a phone answer the host holds when the hook gives up is applied, and the dialog never opens', async ($, on) => {
  const calls: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV })
  on('classic.PermissionRequest', () => { calls.push('dialog'); return {} })
  on('http.fetch', { url: /\/api\/mod\/approval/ }, ($, e) => {
    const method = e.init?.method ?? 'GET'
    calls.push(`${method} ${new URL(e.url).pathname}`)
    if (method === 'POST' && e.url.endsWith('/approval/done')) return jsonReply('{"ok":true,"state":"answered","answer":{"behavior":"deny","message":"not now"}}')
    if (method === 'POST') return jsonReply('{"state":"hold"}')
    return { value: { ok: false, status: 503, headers: {}, text: '{"error":"down"}' } }
  })
  http(on)
  await start($)
  const pending = $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'ls' }, permission_suggestions: [] } as never)
  for (let step = 0; step < 15; step++) await b.clock.advance(1000)
  await b.clock.advance(250)
  const answer = await pending
  expect(answer.decision).toEqual({ behavior: 'deny', message: 'not now' })
  // The answer branch's own done follows the give-up's; the host has already forgotten the ask, so it is a no-op.
  expect(calls).toEqual(['POST /api/mod/approval', ...Array(8).fill('GET /api/mod/approval'), 'POST /api/mod/approval/done', 'POST /api/mod/approval/done'])
})

// The host's side of one hold, as packages/remote/src/mod-approval.ts keeps it: a poll dates the hold by the time the hook
// sent it (never later than its arrival, never backwards), and a poll that arrives after the window revives nothing; a
// hold is fenced one window after its latest poll; a phone answer is refused once fenced.
const HOLD_WINDOW = 8_000
function holdHost(now: () => number) {
  let polledAt = now()
  let state: 'pending' | 'answered' | 'local' = 'pending'
  return {
    poll(sentAt: number | null): string {
      if (state === 'pending') {
        if (now() - polledAt >= HOLD_WINDOW) state = 'local'
        else polledAt = Math.max(polledAt, sentAt === null ? now() : Math.min(sentAt, now()))
      }
      return state === 'answered' ? '{"state":"answered","answer":{"behavior":"allow"}}' : `{"state":"${state}"}`
    },
    phone(): boolean {
      if (state !== 'pending') return false
      if (now() - polledAt >= HOLD_WINDOW) { state = 'local'; return false }
      state = 'answered'
      return true
    },
    done(): string {
      if (state === 'pending') state = 'local'
      return state === 'answered' ? '{"ok":true,"state":"answered","answer":{"behavior":"allow"}}' : '{"ok":true}'
    },
    fenced: (): boolean => now() - polledAt >= HOLD_WINDOW,
    state: () => state,
  }
}

// A hold through a router that flaps: the last good poll reply at 0 s, a retry at 7 s that reaches the host but whose reply
// is lost, and every other approval request fails until `backAt` ms into the hold. The phone's answers come through the
// phone's own route, not this one.
async function flappingHold($: Engine, on: On, backAt: number) {
  const b = boundaries(on, {}, { env: APP_ENV })
  const host = holdHost(() => b.clock.now())
  const started = b.clock.now()
  const at = () => b.clock.now() - started
  const calls: string[] = []
  const down = { value: { ok: false, status: 503, headers: {}, text: '{"error":"down"}' } }
  let answered = false
  const dialog = { calls: 0, fenced: null as boolean | null }
  on('classic.PermissionRequest', () => { calls.push('dialog'); dialog.calls++; dialog.fenced = host.fenced(); return {} })
  on('http.fetch', { url: /\/api\/mod\/approval/ }, ($, e) => {
    const method = e.init?.method ?? 'GET'
    const url = new URL(e.url)
    calls.push(`${method} ${url.pathname}@${at()}`)
    if (method === 'POST' && url.pathname.endsWith('/approval/done')) return at() < backAt ? down : jsonReply(host.done())
    if (method === 'POST') return jsonReply('{"state":"hold"}')
    const sent = url.searchParams.get('sentAt')
    const sentAt = sent === null ? null : Number(sent)
    if (!answered) { answered = true; return jsonReply(host.poll(sentAt)) }
    if (at() === 7_000) { host.poll(sentAt); return new Promise(() => {}) }
    if (at() < backAt) return down
    return jsonReply(host.poll(sentAt))
  })
  http(on)
  await start($)
  const pending = $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'ls' }, permission_suggestions: [] } as never)
  return { b, host, calls, dialog, at, pending }
}

test('a lost poll reply does not open the dialog beside a hold the host still holds: the phone answer at 9 s is the one answer', async ($, on) => {
  const { b, host, calls, dialog, at, pending } = await flappingHold($, on, 15_000)
  for (let step = 0; step < 9; step++) await b.clock.advance(1000)
  expect(at()).toBe(9_000)
  expect(host.phone()).toBe(true)
  for (let step = 0; step < 6; step++) await b.clock.advance(1000)
  expect(calls).not.toContain('dialog')
  await b.clock.advance(250)
  const answer = await pending
  expect(answer.decision).toEqual({ behavior: 'allow' })
  expect(dialog.calls).toBe(0)
  expect(host.state()).toBe('answered')
})

test('the dialog opens only after the host fences the hold, so a phone answer after the dialog opened is refused', async ($, on) => {
  const { b, host, calls, dialog, at, pending } = await flappingHold($, on, 16_000)
  for (let step = 0; step < 15; step++) await b.clock.advance(1000)
  expect(dialog.calls).toBe(0)
  await b.clock.advance(250)
  const answer = await pending
  expect(answer.decision).toBeUndefined()
  expect(calls.filter(call => call === 'dialog')).toEqual(['dialog'])
  expect(dialog.fenced).toBe(true)
  await b.clock.advance(750)
  expect(at()).toBe(16_000)
  expect(host.phone()).toBe(false)
  expect(host.state()).toBe('local')
})
// The phone inbox is a first-wins handoff, never a retry of a submitted prompt.
// Only the app's own CLI process polls it: the app sets this entrypoint, the host's runs do not.
const APP_ENV = { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }
test('a session the app does not run never polls the phone inbox', async ($, on) => {
  const calls: string[] = []
  const b = boundaries(on, {}, { env: { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' } })
  on('http.fetch', { url: /\/api\/phone-inbox/ }, ($, e) => { calls.push(e.url); return { value: { ok: true, status: 200, headers: {}, text: '{"offers":[]}' } } })
  http(on)
  await start($)
  await b.clock.advance(4500)
  expect(calls).toEqual([])
})
for (const outcome of ['submitted', 'drop', 'throw', 'refused'] as const) test(`phone inbox ${outcome} claims before submitting and reports the outcome`, async ($, on) => {
  const events: string[] = []
  let offered = true
  const b = boundaries(on, {}, { env: APP_ENV, phoneSubmit: text => {
    events.push(`submit:${text}`)
    return outcome === 'refused' ? 'submitted' : outcome
  } })
  on('http.fetch', { url: /\/api\/phone-inbox/ }, ($, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/phone-inbox') {
      events.push(`poll:${url.searchParams.get('session')}`)
      return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ offers: offered ? [{ sessionId: 'session-test', itemId: 'item-1', text: 'private message', offeredAt: NOW }] : [] }) } }
    }
    const body = JSON.parse(jsonBody(e.init?.body))
    if (url.pathname.endsWith('/claim')) {
      events.push(`claim:${body.itemId}`)
      offered = false
      return { value: { ok: outcome !== 'refused', status: outcome === 'refused' ? 409 : 200, headers: {}, text: '{}' } }
    }
    events.push(`result:${body.itemId}:${body.outcome}${body.reason ? `:${body.reason}` : ''}`)
    return { value: { ok: true, status: 200, headers: {}, text: '{}' } }
  })
  http(on)
  await start($)
  await b.clock.advance(1500)
  // After taking it the inbox is read again at once (it is empty now). A failure says why, as a class.
  const result = outcome === 'submitted' ? 'submitted' : outcome === 'drop' ? 'failed:drop:other' : 'failed:threw'
  expect(events).toEqual(outcome === 'refused' ? ['poll:session-test', 'claim:item-1'] : ['poll:session-test', 'claim:item-1', 'submit:private message', `result:item-1:${result}`, 'poll:session-test'])
  expect(b.logs.join('\n')).not.toContain('private message')
})

// Claude Code refuses every plugin submit while a Stop stands and nobody has typed since. That refusal is the
// one failure the host may retry (nothing entered), so it is told apart from the rest, by the engine's fixed words.
test('a submit the engine drops because the session was stopped is reported as drop:stopped, never with the engine text', async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV, phoneSubmit: () => ({ drop: 'the session was stopped and nobody has sent input since' }) })
  let offered = true
  on('http.fetch', { url: /\/api\/phone-inbox/ }, ($, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/phone-inbox') {
      const offers = offered ? [{ sessionId: 'session-test', itemId: 'item-1', text: 'private message', offeredAt: NOW }] : []
      offered = false
      return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ offers }) } }
    }
    events.push(`${url.pathname.split('/').pop()}:${e.init?.body}`)
    return { value: { ok: true, status: 200, headers: {}, text: '{}' } }
  })
  http(on)
  await start($)
  await b.clock.advance(1500)
  expect(events).toEqual(['claim:{"itemId":"item-1"}', 'result:{"itemId":"item-1","outcome":"failed","reason":"drop:stopped"}'])
  expect(b.logs.join('\n')).not.toContain('nobody has sent input')
})
// A phone message sent while a turn runs: the host marks it `steer` (only for a mod that announced it), and it enters that turn once.
for (const running of [true, false]) test(`a steer offer ${running ? 'enters the running turn' : 'with no turn running is an ordinary submit'}`, async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV, phoneSubmit: text => { events.push(`submit:${text}`); return 'submitted' } })
  let offered = true
  on('http.fetch', { url: /\/api\/phone-inbox/ }, ($, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/phone-inbox') {
      events.push(`poll:caps=${url.searchParams.get('caps')}`)
      const offers = offered ? [{ sessionId: 'session-test', itemId: 'steer-1', text: 'also check the docs', steer: true, sentAt: NOW + 500, offeredAt: NOW }] : []
      offered = false
      return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ offers }) } }
    }
    events.push(`${url.pathname.split('/').pop()}:${e.init?.body}`)
    return { value: { ok: true, status: 200, headers: {}, text: '{}' } }
  })
  http(on)
  await start($)
  if (running) await $.turn.start({ text: 'a long task', turnId: 'turn-running' })
  events.length = 0
  await b.clock.advance(1500)
  expect(events.filter(e => !e.startsWith('poll'))).toEqual([
    'claim:{"itemId":"steer-1"}',
    // The test engine shows every plugin submit to its hook as `wait: false`, so this checks one delivery, not where it
    // entered; which submit a steer offer gets is steersTurn's, tested below.
    'submit:also check the docs',
    'result:{"itemId":"steer-1","outcome":"submitted"}',
  ])
  expect(events[0]).toBe('poll:caps=command,steer,applaunch,done')
  // The mod's turn record lives as long as its process: leave none running for the next test.
  if (running) await $.turn.complete({ turnId: 'turn-running', answer: '', reason: 'answer', durationMs: 1, isAborted: false })
})
// A steer enters only the turn that ran when the person sent it. When that turn ended and someone started another at the
// computer before the mod read the offer, the message goes after that one as an ordinary submit (red team 2026-12-08).
test('a steer offer enters only a turn that was already running when the person sent it', () => {
  const sent = { steer: true, sentAt: NOW }
  expect(steersTurn(sent, NOW - 60_000)).toBe(true)
  expect(steersTurn(sent, NOW)).toBe(true)
  expect(steersTurn(sent, NOW + 1)).toBe(false)
  expect(steersTurn(sent, null)).toBe(false)
  // An undated offer (a host that predates `sentAt`) and an unmarked one never steer.
  expect(steersTurn({ steer: true }, NOW - 60_000)).toBe(false)
  expect(steersTurn({ sentAt: NOW }, NOW - 60_000)).toBe(false)
  expect(steersTurn({ steer: true, sentAt: 'soon' }, NOW - 60_000)).toBe(false)
})
// A steer resolves only as it enters the running turn, at its next step: minutes of tool calls. The phone's Stop
// meanwhile must still be read and run, not expire unread while the turn goes on (red team 2026-12-08).
test('a phone Stop is read and run while a steer waits to enter the running turn', async ($, on) => {
  const events: string[] = []
  let enter: (() => void) | undefined
  const b = boundaries(on, {}, { env: APP_ENV, phoneSubmit: text => { events.push(`submit:${text}`); return new Promise<void>(resolve => { enter = resolve }) } })
  on('turn.abort', ($, e) => { events.push(`abort:${e.turnId}`); return { value: undefined } })
  let listed: unknown[] = [{ sessionId: 'session-test', itemId: 'steer-1', text: 'also check the docs', steer: true, sentAt: NOW + 10_000, offeredAt: NOW }]
  on('http.fetch', { url: /\/api\/phone-inbox/ }, ($, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/phone-inbox') { events.push('poll'); const offers = listed; listed = []; return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ offers }) } } }
    events.push(`${url.pathname.split('/').pop()}:${e.init?.body}`)
    return { value: { ok: true, status: 200, headers: {}, text: '{}' } }
  })
  http(on)
  await start($)
  await $.turn.start({ text: 'a long task', turnId: 'turn-running' })
  await b.clock.advance(1500)
  expect(events.filter(e => e !== 'poll')).toEqual(['claim:{"itemId":"steer-1"}', 'submit:also check the docs'])
  // The steer waits; the host offers the phone's Stop.
  listed = [{ sessionId: 'session-test', itemId: 'abort-1', kind: 'abort', text: '', offeredAt: NOW }]
  await b.clock.advance(1500)
  expect(events.filter(e => e !== 'poll').slice(2)).toEqual(['claim:{"itemId":"abort-1"}', 'abort:turn-running', 'result:{"itemId":"abort-1","outcome":"submitted"}'])
  // The steer settles later and reports its own result.
  enter!()
  await b.clock.settle()
  expect(events.filter(e => e.startsWith('result:'))).toEqual(['result:{"itemId":"abort-1","outcome":"submitted"}', 'result:{"itemId":"steer-1","outcome":"submitted"}'])
  await $.turn.complete({ turnId: 'turn-running', answer: '', reason: 'aborted', durationMs: 1, isAborted: true })
})
// The Stop's offer is dated when the host received it. When the turn it was meant for ended and another started
// before the mod claimed it, that newer turn is not stopped: the mod reports no turn (red team 2026-12-08, round 2).
test('a phone Stop stops only a turn that already ran when the host received it', () => {
  expect(stopsTurn({ sentAt: NOW }, NOW - 60_000)).toBe(true)
  expect(stopsTurn({ sentAt: NOW }, NOW)).toBe(true)
  expect(stopsTurn({ sentAt: NOW }, NOW + 1)).toBe(false)
  expect(stopsTurn({ sentAt: NOW }, null)).toBe(false)
  // A host that predates the date: what runs is stopped, as before. A malformed date stops nothing.
  expect(stopsTurn({}, NOW + 60_000)).toBe(true)
  expect(stopsTurn({ sentAt: 'soon' }, NOW - 60_000)).toBe(false)
})
for (const pressed of ['before', 'after'] as const) test(`a phone Stop pressed ${pressed} the running turn started ${pressed === 'after' ? 'stops it' : 'leaves it running and reports no turn'}`, async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV })
  on('turn.abort', ($, e) => { events.push(`abort:${e.turnId}`); return { value: undefined } })
  let listed: unknown[] = []
  on('http.fetch', { url: /\/api\/phone-inbox/ }, ($, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/phone-inbox') { const offers = listed; listed = []; return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ offers }) } } }
    events.push(`${url.pathname.split('/').pop()}:${e.init?.body}`)
    return { value: { ok: true, status: 200, headers: {}, text: '{}' } }
  })
  http(on)
  await start($)
  // The turn the mod sees running started at NOW (the test clock); the Stop was received a second before or after.
  await $.turn.start({ text: 'the next task', turnId: 'turn-newer' })
  listed = [{ sessionId: 'session-test', itemId: 'abort-1', kind: 'abort', text: '', offeredAt: NOW, sentAt: pressed === 'after' ? NOW + 1_000 : NOW - 1_000 }]
  await b.clock.advance(1500)
  expect(events).toEqual(pressed === 'after'
    ? ['claim:{"itemId":"abort-1"}', 'abort:turn-newer', 'result:{"itemId":"abort-1","outcome":"submitted"}']
    : ['claim:{"itemId":"abort-1"}', 'result:{"itemId":"abort-1","outcome":"failed","reason":"no-turn"}'])
  await $.turn.complete({ turnId: 'turn-newer', answer: '', reason: 'answer', durationMs: 1, isAborted: false })
})
// A read beside a busy inbox run takes only a Stop: it says so, so the host does not take it for a mod that would claim a message.
test('the read for a Stop beside a busy inbox run tells the host it is for a Stop alone', async ($, on) => {
  const polls: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV, phoneSubmit: () => new Promise<void>(() => {}) })
  let listed: unknown[] = [{ sessionId: 'session-test', itemId: 'steer-1', text: 'also', steer: true, sentAt: NOW + 10_000, offeredAt: NOW }]
  on('http.fetch', { url: /\/api\/phone-inbox/ }, ($, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/phone-inbox') { polls.push(url.searchParams.get('caps') ?? ''); const offers = listed; listed = []; return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ offers }) } } }
    return { value: { ok: true, status: 200, headers: {}, text: '{}' } }
  })
  http(on)
  await start($)
  await b.clock.advance(1500)
  await b.clock.advance(1500)
  expect(polls).toEqual(['command,steer,applaunch,done', 'command,steer,applaunch,done,stops'])
})
// The person's "mark done" on the phone: the session's own mod marks its sidebar row completed through the app's own
// tool on itself (which asks nobody), and nothing reaches the conversation. A refusal (a turn runs) is reported as such.
for (const refused of [false, true]) test(`a phone mark done ${refused ? 'the app refuses is reported failed' : 'marks this session completed in the app'}`, async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV, phoneSubmit: text => { events.push(`submit:${text}`); return Promise.resolve() } })
  on('mcp.call', ($, e) => {
    events.push(`mcp:${e.server}.${e.tool}:${JSON.stringify(e.args)}`)
    return { value: { isError: refused, content: [{ type: 'text', text: refused ? 'refused' : 'ok' }] } }
  })
  let listed: unknown[] = [{ sessionId: 'session-test', itemId: 'done-1', kind: 'done', text: '', offeredAt: NOW }]
  on('http.fetch', { url: /\/api\/phone-inbox/ }, ($, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/phone-inbox') { const offers = listed; listed = []; return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ offers }) } } }
    events.push(`${url.pathname.split('/').pop()}:${e.init?.body}`)
    return { value: { ok: true, status: 200, headers: {}, text: '{}' } }
  })
  http(on)
  await start($)
  await b.clock.advance(1500)
  expect(events.filter(e => !e.startsWith('mcp:ccd_session_mgmt') && !e.startsWith('mcp:ccd_sidebar.list_sections'))).toEqual([
    'claim:{"itemId":"done-1"}', 'mcp:ccd_sidebar.mark_completed:{"session_id":"self"}',
    refused ? 'result:{"itemId":"done-1","outcome":"failed","reason":"drop:other"}' : 'result:{"itemId":"done-1","outcome":"submitted"}',
  ])
})
// The host checks a mode change it made through the bridge by the mode the engine holds: every read reports it.
test('each inbox read reports the session permission mode the engine holds, and none when it serves none', async ($, on) => {
  const modes: (string | null)[] = []
  let mode: unknown = 'bypassPermissions'
  const b = boundaries(on, {}, { env: APP_ENV, phoneSubmit: () => new Promise<void>(() => {}) })
  on('state.get', { plugin: 'engine', key: 'mode' }, () => ({ value: { value: mode, version: 1 } }))
  let listed: unknown[] = [{ sessionId: 'session-test', itemId: 'steer-1', text: 'also', steer: true, sentAt: NOW + 10_000, offeredAt: NOW }]
  on('http.fetch', { url: /\/api\/phone-inbox/ }, ($, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/phone-inbox') { modes.push(url.searchParams.get('mode')); const offers = listed; listed = []; return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ offers }) } } }
    return { value: { ok: true, status: 200, headers: {}, text: '{}' } }
  })
  http(on)
  await start($)
  await b.clock.advance(1500)
  mode = 'default'
  // The inbox run is busy with the steer now: the read for a Stop alone reports it too.
  await b.clock.advance(1500)
  mode = undefined
  await b.clock.advance(1500)
  expect(modes).toEqual(['bypassPermissions', 'default', null])
})
test('a host that predates failure reasons gets the result again without one', async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV, phoneSubmit: () => 'drop' })
  let offered = true
  on('http.fetch', { url: /\/api\/phone-inbox/ }, ($, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/phone-inbox') {
      const offers = offered ? [{ sessionId: 'session-test', itemId: 'item-1', text: 'x', offeredAt: NOW }] : []
      offered = false
      return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ offers }) } }
    }
    events.push(`${url.pathname.split('/').pop()}:${e.init?.body}`)
    // An older router refuses a result with any key beyond itemId and outcome.
    const old = url.pathname.endsWith('/result') && String(e.init?.body).includes('"reason"')
    return { value: { ok: !old, status: old ? 400 : 200, headers: {}, text: '{}' } }
  })
  http(on)
  await start($)
  await b.clock.advance(1500)
  expect(events).toEqual(['claim:{"itemId":"item-1"}', 'result:{"itemId":"item-1","outcome":"failed","reason":"drop:other"}', 'result:{"itemId":"item-1","outcome":"failed"}'])
})
// A Send Now offers a message again under its id, dated anew: the claim names the offer it was read with.
test('a claim names the offer revision it read, and goes again without it to a host that predates revisions', async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV, phoneSubmit: () => 'submitted' })
  let claimed = false
  on('http.fetch', { url: /\/api\/phone-inbox/ }, ($, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/phone-inbox') {
      const offers = claimed ? [] : [{ sessionId: 'session-test', itemId: 'item-r', text: 'x', offeredAt: NOW, rev: 7 }]
      return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ offers }) } }
    }
    events.push(`${url.pathname.split('/').pop()}:${e.init?.body}`)
    // An older host or router refuses a claim with any key beyond itemId.
    const old = url.pathname.endsWith('/claim') && String(e.init?.body).includes('"rev"')
    if (url.pathname.endsWith('/claim') && !old) claimed = true
    return { value: { ok: !old, status: old ? 400 : 200, headers: {}, text: '{}' } }
  })
  http(on)
  await start($)
  await b.clock.advance(1500)
  expect(events).toEqual(['claim:{"itemId":"item-r","rev":7}', 'claim:{"itemId":"item-r"}', 'result:{"itemId":"item-r","outcome":"submitted"}'])
})
// Without the revision the claim names no offer: the mod makes it only for the offer as the inbox holds it now.
test('to a router that predates revisions, an offer replaced since it was read is not claimed with the old payload: the new one is', async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV, phoneSubmit: text => { events.push(`submit:${text}`); return 'submitted' } })
  let reads = 0
  let claimed = false
  on('http.fetch', { url: /\/api\/phone-inbox/ }, ($, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/phone-inbox') {
      // The first read finds the queue's offer; Send Now replaced it (dated anew) before the claim.
      const offer = ++reads === 1 ? { sessionId: 'session-test', itemId: 'item-s', text: 'queued', sentAt: NOW, offeredAt: NOW, rev: 7 } : { sessionId: 'session-test', itemId: 'item-s', text: 'edited', sentAt: NOW + 1, offeredAt: NOW + 1, rev: 8 }
      return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ offers: claimed ? [] : [offer] }) } }
    }
    events.push(`${url.pathname.split('/').pop()}:${e.init?.body}`)
    const old = url.pathname.endsWith('/claim') && String(e.init?.body).includes('"rev"')
    if (url.pathname.endsWith('/claim') && !old) claimed = true
    return { value: { ok: !old, status: old ? 400 : 200, headers: {}, text: '{}' } }
  })
  http(on)
  await start($)
  await b.clock.advance(1500)
  expect(events).toEqual(['claim:{"itemId":"item-s","rev":7}', 'claim:{"itemId":"item-s","rev":8}', 'claim:{"itemId":"item-s"}', 'submit:edited', 'result:{"itemId":"item-s","outcome":"submitted"}'])
})
// A steer the engine took whose result did not get through would end, once the host's window ran out, as unknown though
// it went in. The mod sends it again, and its reads say it still holds the item until the host has the result.
test('a result the host did not take is sent again on later ticks, and every read names the item as held until it is taken', async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV, phoneSubmit: () => 'submitted' })
  let offered = true
  let results = 0
  on('http.fetch', { url: /\/api\/phone-inbox/ }, ($, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/phone-inbox') {
      events.push(`read:holding=${url.searchParams.get('holding')}`)
      const offers = offered ? [{ sessionId: 'session-test', itemId: 'steer-u', text: 'also', steer: true, sentAt: NOW + 10_000, offeredAt: NOW }] : []
      offered = false
      return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ offers }) } }
    }
    events.push(url.pathname.split('/').pop()!)
    if (url.pathname.endsWith('/result') && ++results <= 2) throw new Error('router restarting')
    return { value: { ok: true, status: 200, headers: {}, text: '{}' } }
  })
  http(on)
  await start($)
  await b.clock.advance(1500)
  for (let tick = 0; tick < 10; tick++) await b.clock.advance(1500)
  expect(events).toEqual([
    'read:holding=', 'claim', 'result',
    // Not taken: the reads go on naming it, and the result goes again once 5 s have passed, until the host takes it.
    'read:holding=steer-u', 'read:holding=steer-u', 'read:holding=steer-u',
    'result', 'read:holding=steer-u', 'read:holding=steer-u', 'read:holding=steer-u', 'read:holding=steer-u',
    'result', 'read:holding=', 'read:holding=', 'read:holding=',
  ])
})
test('a result carries the number the host gave its claim, and one unsent for an earlier claim is not sent after the item is claimed anew', async ($, on) => {
  const events: string[] = []
  let submit: unknown = { drop: 'a hook refused it' }
  const b = boundaries(on, {}, { env: APP_ENV, phoneSubmit: () => submit as 'submitted' })
  let listed: unknown[] = [{ sessionId: 'session-test', itemId: 'item-c', text: 'again', offeredAt: NOW, rev: 1 }]
  let claims = 0
  let results = 0
  on('http.fetch', { url: /\/api\/phone-inbox/ }, ($, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/phone-inbox') { const offers = listed; listed = []; events.push(`read:holding=${url.searchParams.get('holding')}`); return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ offers }) } } }
    events.push(`${url.pathname.split('/').pop()}:${e.init?.body}`)
    if (url.pathname.endsWith('/claim')) return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ ok: true, claim: ++claims }) } }
    // The host takes the first result, but its answer is lost on the way back.
    if (++results === 1) throw new Error('reply lost')
    return { value: { ok: true, status: 200, headers: {}, text: '{}' } }
  })
  http(on)
  await start($)
  await b.clock.advance(1500)
  expect(events).toEqual(['read:holding=', 'claim:{"itemId":"item-c","rev":1}', 'result:{"itemId":"item-c","outcome":"failed","reason":"drop:other","claim":1}'])
  // The person pressed Send Now: the item is offered again, and this time it goes in.
  submit = 'submitted'
  listed = [{ sessionId: 'session-test', itemId: 'item-c', text: 'again', offeredAt: NOW + 1, rev: 2 }]
  events.length = 0
  await b.clock.advance(1500)
  expect(events).toEqual(['read:holding=item-c', 'claim:{"itemId":"item-c","rev":2}', 'result:{"itemId":"item-c","outcome":"submitted","claim":2}', 'read:holding='])
  // Nothing of the first claim is sent again after the second one settled.
  events.length = 0
  for (let tick = 0; tick < 8; tick++) await b.clock.advance(1500)
  expect(events.filter(e => e.startsWith('result:') || e.startsWith('claim:'))).toEqual([])
})
test('a result sent without a claim number by a host that gives none carries none', async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV, phoneSubmit: () => 'submitted' })
  let listed: unknown[] = [{ sessionId: 'session-test', itemId: 'item-n', text: 'hi', offeredAt: NOW }]
  on('http.fetch', { url: /\/api\/phone-inbox/ }, ($, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/phone-inbox') { const offers = listed; listed = []; return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ offers }) } } }
    events.push(`${url.pathname.split('/').pop()}:${e.init?.body}`)
    return { value: { ok: true, status: 200, headers: {}, text: '{"ok":true}' } }
  })
  http(on)
  await start($)
  await b.clock.advance(1500)
  expect(events).toEqual(['claim:{"itemId":"item-n"}', 'result:{"itemId":"item-n","outcome":"submitted"}'])
})
// While a steer holds the inbox run, only a stop-only tick runs: it also sends again a result the host did not take, or a
// Stop whose result was lost would end as unknown on the host though it ran.
test('a Stop result the host did not take is sent again by the stop-only tick while the inbox run is blocked', async ($, on) => {
  const events: string[] = []
  let enter: (() => void) | undefined
  const b = boundaries(on, {}, { env: APP_ENV, phoneSubmit: () => new Promise<void>(resolve => { enter = resolve }) })
  on('turn.abort', () => ({ value: undefined }))
  let listed: unknown[] = [{ sessionId: 'session-test', itemId: 'steer-1', text: 'also', steer: true, sentAt: NOW + 10_000, offeredAt: NOW }]
  let stopResults = 0
  on('http.fetch', { url: /\/api\/phone-inbox/ }, ($, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/phone-inbox') { events.push(`read:${url.searchParams.get('caps')}:holding=${url.searchParams.get('holding')}`); const offers = listed; listed = []; return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ offers }) } } }
    if (url.pathname.endsWith('/result') && String(e.init?.body).includes('abort-1') && ++stopResults === 1) throw new Error('router restarting')
    events.push(`${url.pathname.split('/').pop()}:${e.init?.body}`)
    return { value: { ok: true, status: 200, headers: {}, text: '{}' } }
  })
  http(on)
  await start($)
  await $.turn.start({ text: 'a long task', turnId: 'turn-running' })
  await b.clock.advance(1500)
  listed = [{ sessionId: 'session-test', itemId: 'abort-1', kind: 'abort', text: '', offeredAt: NOW }]
  await b.clock.advance(1500)
  // The Stop ran, and its result did not get through; the inbox run is still blocked behind the steer.
  expect(stopResults).toBe(1)
  expect(events.filter(e => e.startsWith('result:'))).toEqual([])
  events.length = 0
  for (let tick = 0; tick < 5; tick++) await b.clock.advance(1500)
  expect(events.filter(e => e.startsWith('result:'))).toEqual(['result:{"itemId":"abort-1","outcome":"submitted"}'])
  expect(stopResults).toBe(2)
  // Every read from a stop-only tick names the Stop as held until the host has it.
  expect(events.filter(e => e.startsWith('read:')).map(e => e.includes('abort-1'))).toEqual([true, true, true, false, false].slice(0, events.filter(e => e.startsWith('read:')).length))
  enter!()
  await b.clock.settle()
  await $.turn.complete({ turnId: 'turn-running', answer: '', reason: 'aborted', durationMs: 1, isAborted: true })
})
test('a result the host never takes is sent again for ten minutes, then let go: the host decides it as unknown', async ($, on) => {
  const b = boundaries(on, {}, { env: APP_ENV, phoneSubmit: () => 'submitted' })
  let offered = true
  let results = 0
  let holding: string | null = null
  on('http.fetch', { url: /\/api\/phone-inbox/ }, ($, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/phone-inbox') {
      holding = url.searchParams.get('holding')
      const offers = offered ? [{ sessionId: 'session-test', itemId: 'gone-u', text: 'lost' }] : []
      offered = false
      return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ offers }) } }
    }
    if (!url.pathname.endsWith('/result')) return { value: { ok: true, status: 200, headers: {}, text: '{}' } }
    results++
    return { value: { ok: false, status: 503, headers: {}, text: '{}' } }
  })
  http(on)
  await start($)
  await b.clock.advance(1500)
  for (let tick = 0; tick < 450; tick++) await b.clock.advance(1500)
  expect(holding).toBe('')
  const sent = results
  // Ten minutes at most, once every five seconds: bounded.
  expect(sent).toBeLessThanOrEqual(10 * 60 / 5 + 2)
  for (let tick = 0; tick < 10; tick++) await b.clock.advance(1500)
  expect(results).toBe(sent)
})

test('phone inbox handles offers in order and refuses a different session', async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV, phoneSubmit: text => { events.push(`submit:${text}`); return 'submitted' } })
  let wrong = false
  // The host lists an offer until it is claimed, then no more.
  let fresh = true
  on('http.fetch', { url: /\/api\/phone-inbox/ }, ($, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/phone-inbox') {
      const offers = wrong ? [{ sessionId: 'other', itemId: 'three', text: 'wrong' }] : fresh ? [{ sessionId: 'session-test', itemId: 'one', text: 'first' }, { sessionId: 'session-test', itemId: 'two', text: 'second' }] : []
      fresh = false
      return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ offers }) } }
    }
    const body = JSON.parse(jsonBody(e.init?.body))
    events.push(url.pathname.endsWith('/claim') ? `claim:${body.itemId}` : `result:${body.itemId}:${body.outcome}`)
    return { value: { ok: true, status: 200, headers: {}, text: '{}' } }
  })
  http(on)
  await start($)
  await b.clock.advance(1500)
  expect(events).toEqual(['claim:one', 'submit:first', 'result:one:submitted', 'claim:two', 'submit:second', 'result:two:submitted'])
  wrong = true
  await b.clock.advance(1500)
  expect(events).toHaveLength(6)
})

// Send now with a stop: the host offers the message only once the stop is reported. It is taken in the same tick,
// not on the next one (2026-12-01: the phone sat between the stopped turn and the next for a whole poll).
test('phone inbox reads again at once after taking a stop, so the message behind it goes in the same tick', async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV, phoneSubmit: text => { events.push(`submit:${text}`); return 'submitted' } })
  let listed: unknown[] = [{ sessionId: 'session-test', itemId: 'abort-1', kind: 'abort', text: '' }]
  on('http.fetch', { url: /\/api\/phone-inbox/ }, ($, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/phone-inbox') { events.push('poll'); const offers = listed; listed = []; return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ offers }) } } }
    const body = JSON.parse(jsonBody(e.init?.body))
    events.push(url.pathname.endsWith('/claim') ? `claim:${body.itemId}` : `result:${body.itemId}`)
    // The host offers the message once the stop's result is in.
    if (url.pathname.endsWith('/result') && body.itemId === 'abort-1') listed = [{ sessionId: 'session-test', itemId: 'msg-1', text: 'now' }]
    return { value: { ok: true, status: 200, headers: {}, text: '{}' } }
  })
  http(on)
  await start($)
  await b.clock.advance(1500)
  expect(events).toEqual(['poll', 'claim:abort-1', 'result:abort-1', 'poll', 'claim:msg-1', 'submit:now', 'result:msg-1', 'poll'])
})

// A slash command from the phone: the host offers it as kind "command" (name, arguments in text) only to a mod that announced `caps=command`.
function commandInbox(on: On, offers: unknown[], events: string[]) {
  on('http.fetch', { url: /\/api\/phone-inbox/ }, ($, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/phone-inbox') {
      events.push(`poll:caps=${url.searchParams.get('caps')}`)
      return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ offers: offers.splice(0) }) } }
    }
    const body = JSON.parse(jsonBody(e.init?.body))
    events.push(url.pathname.endsWith('/claim') ? `claim:${body.itemId}` : `result:${body.itemId}:${body.outcome}`)
    return { value: { ok: true, status: 200, headers: {}, text: '{}' } }
  })
}
test('a phone slash command runs as that command with its arguments, and is never submitted as a prompt', async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV, phoneSubmit: text => { events.push(`submit:${text}`); return 'submitted' } })
  on('command.run', { command: 'hello' }, ($, e) => { events.push(`run:${e.command}:${JSON.stringify(e.args)}`); return { text: 'hi' } })
  // One command at a time: the second is offered on a later poll, after the first reported.
  const offers: unknown[] = [{ sessionId: 'session-test', itemId: 'cmd-1', text: 'two words', command: 'hello', kind: 'command', offeredAt: NOW }]
  commandInbox(on, offers, events)
  http(on)
  await start($)
  await b.clock.advance(1500)
  offers.push({ sessionId: 'session-test', itemId: 'cmd-2', text: '', command: 'hello', kind: 'command', offeredAt: NOW })
  await b.clock.advance(1500)
  expect(events).toEqual(['poll:caps=command,steer,applaunch,done', 'claim:cmd-1', 'run:hello:"two words"', 'result:cmd-1:submitted', 'poll:caps=command,steer,applaunch,done', 'claim:cmd-2', 'run:hello:""', 'result:cmd-2:submitted'])
  expect(b.submitted).toEqual([])
})
test('a phone slash command the engine refuses is reported failed after its claim', async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV })
  on('command.run', { command: 'broken' }, () => { throw new Error('Unknown command') })
  commandInbox(on, [{ sessionId: 'session-test', itemId: 'cmd-1', text: '', command: 'broken', kind: 'command', offeredAt: NOW }], events)
  http(on)
  await start($)
  await b.clock.advance(1500)
  expect(events).toEqual(['poll:caps=command,steer,applaunch,done', 'claim:cmd-1', 'result:cmd-1:failed'])
  expect(b.submitted).toEqual([])
})
test('a slow phone slash command does not stop the inbox poll, holds the next offer, and reports its real result when it settles', async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV })
  let release: (() => void) | undefined
  on('command.run', { command: 'compact' }, async () => { events.push('run:compact'); await new Promise<void>(resolve => { release = resolve }); return { text: 'done' } })
  on('command.run', { command: 'hello' }, () => { events.push('run:hello'); return { text: 'hi' } })
  const offers: unknown[] = [{ sessionId: 'session-test', itemId: 'cmd-1', text: '', command: 'compact', kind: 'command', offeredAt: NOW }]
  commandInbox(on, offers, events)
  http(on)
  await start($)
  await b.clock.advance(1500)
  expect(events).toEqual(['poll:caps=command,steer,applaunch,done', 'claim:cmd-1', 'run:compact'])
  // Two minutes of a running command: the mod keeps polling (the host's heartbeat) and takes nothing else, no result is sent early.
  offers.push({ sessionId: 'session-test', itemId: 'cmd-2', text: '', command: 'hello', kind: 'command', offeredAt: NOW })
  await b.clock.advance(60_000)
  expect(events.filter(e => e.startsWith('poll')).length).toBeGreaterThan(10)
  expect(events.filter(e => e.startsWith('claim') || e.startsWith('result'))).toEqual(['claim:cmd-1'])
  release!()
  await b.clock.settle()
  expect(events.filter(e => e.startsWith('result'))).toEqual(['result:cmd-1:submitted'])
})
test('a phone slash command that fails after running a while is reported failed, not submitted', async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV })
  on('command.run', { command: 'compact' }, async () => { await b.clock.sleep(45_000); throw new Error('compaction failed') })
  commandInbox(on, [{ sessionId: 'session-test', itemId: 'cmd-1', text: '', command: 'compact', kind: 'command', offeredAt: NOW }], events)
  http(on)
  await start($)
  await b.clock.advance(1500)
  await b.clock.advance(40_000)
  expect(events.filter(e => e.startsWith('result'))).toEqual([])
  await b.clock.advance(10_000)
  expect(events.filter(e => e.startsWith('result'))).toEqual(['result:cmd-1:failed'])
})
test('a result post the host answers 409 (offer already expired) does not pause the inbox poll', async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV })
  on('command.run', { command: 'compact' }, async () => { await b.clock.sleep(20_000); return { text: 'done' } })
  on('command.run', { command: 'hello' }, () => { events.push('run:hello'); return { text: 'hi' } })
  const offers: unknown[] = [{ sessionId: 'session-test', itemId: 'cmd-1', text: '', command: 'compact', kind: 'command', offeredAt: NOW }]
  on('http.fetch', { url: /\/api\/phone-inbox/ }, ($, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/phone-inbox') { events.push('poll'); return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ offers: offers.splice(0) }) } } }
    const body = JSON.parse(jsonBody(e.init?.body))
    if (url.pathname.endsWith('/claim')) { events.push(`claim:${body.itemId}`); return { value: { ok: true, status: 200, headers: {}, text: '{}' } } }
    events.push(`result:${body.itemId}`)
    return { value: { ok: false, status: 409, headers: {}, text: '{}' } }
  })
  http(on)
  await start($)
  await b.clock.advance(1500)
  await b.clock.advance(20_000)
  expect(events).toContain('result:cmd-1')
  offers.push({ sessionId: 'session-test', itemId: 'cmd-2', text: '', command: 'hello', kind: 'command', offeredAt: NOW })
  const before = events.length
  await b.clock.advance(3000)
  expect(events.slice(before)).toContain('claim:cmd-2')
  expect(b.logs.join('\n')).not.toContain('phone inbox')
})
test('a phone slash command with no usable name is left unclaimed', async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV })
  commandInbox(on, [{ sessionId: 'session-test', itemId: 'cmd-1', text: 'x', kind: 'command', offeredAt: NOW }, { sessionId: 'session-test', itemId: 'cmd-2', text: 'x', command: 'a/b', kind: 'command', offeredAt: NOW }], events)
  http(on)
  await start($)
  await b.clock.advance(1500)
  expect(events).toEqual(['poll:caps=command,steer,applaunch,done'])
  expect(b.submitted).toEqual([])
})

test('a claim response delayed past the safe window never submits the message', async ($, on) => {
  const b = boundaries(on, {}, { env: APP_ENV })
  const results: string[] = []
  on('http.fetch', { url: /\/api\/phone-inbox/ }, async ($, e) => {
    if (e.url.includes('?session=')) return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ offers: [{ sessionId: 'session-test', itemId: 'one', text: 'late' }] }) } }
    if (e.url.endsWith('/claim')) await b.clock.sleep(11_000)
    else results.push(JSON.parse(jsonBody(e.init?.body)).outcome)
    return { value: { ok: true, status: 200, headers: {}, text: '{}' } }
  })
  http(on)
  await start($)
  await b.clock.advance(1500)
  await b.clock.advance(11_000)
  expect(b.submitted).toEqual([])
  expect(results).toEqual(['failed'])
})

test('phone inbox renews a held read immediately but falls back to the old clock on downgrade', async ($, on) => {
  const b = boundaries(on, {}, { env: APP_ENV })
  const waits: boolean[] = []
  on('http.fetch', { url: /\/api\/phone-inbox/ }, async (_, e) => {
    waits.push(new URL(e.url).searchParams.get('caps')!.split(',').includes('wait'))
    return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ offers: [], ...(waits.length === 1 ? { wait: true } : {}) }) } }
  })
  http(on)
  await start($)
  await b.clock.advance(1500)
  await b.clock.advance(10)
  expect(waits).toEqual([false, true])
  await b.clock.advance(1400)
  expect(waits).toHaveLength(2)
  await b.clock.advance(100)
  expect(waits).toEqual([false, true, false])
})

test('phone inbox skips overlapping polls and backs off after a failed request', async ($, on) => {
  const b = boundaries(on, {}, { env: APP_ENV })
  let calls = 0
  const release: (() => void)[] = []
  on('http.fetch', { url: /\/api\/phone-inbox/ }, async () => {
    const call = ++calls
    // The inbox run hangs, and so does the stop-only read the next tick makes beside it.
    if (call <= 2) await new Promise<void>(resolve => { release.push(resolve) })
    if (call === 1) return { value: { ok: false, status: 503, headers: {}, text: '{}' } }
    return { value: { ok: true, status: 200, headers: {}, text: '{"offers":[]}' } }
  })
  http(on)
  await start($)
  await b.clock.advance(1500)
  await b.clock.advance(4500)
  expect(calls).toBe(2)
  for (const done of release) done()
  await b.clock.settle()
  await b.clock.advance(13_500)
  expect(calls).toBe(2)
  await b.clock.advance(1500)
  expect(calls).toBe(3)
})

// Settings jobs use another app process, and only after the host grants its claim.
const SETTINGS_JOB = { jobId: 'job-1', appSessionId: 'local_target', cliSessionId: 'cli-target', model: 'opus', effort: 'high' }
function settingsMcp(on: On, events: string[], options: { mode?: () => string; failure?: 'isError' | 'throw'; missing?: boolean } = {}) {
  on('mcp.call', ($, e) => {
    expect(e.server).toBe('ccd_session_mgmt')
    if (e.tool === 'get_session') {
      events.push('self')
      expect(e.args).toEqual({ session_id: 'self' })
      if (options.missing) throw new Error('server unavailable')
      return { value: { isError: false, content: [{ type: 'text', text: JSON.stringify({ sessionId: 'local_helper', permissionMode: options.mode?.() ?? 'bypassPermissions' }) }] } }
    }
    events.push(`${e.tool}:${JSON.stringify(e.args)}`)
    if (options.failure === 'throw') throw new Error('private session text')
    return { value: { isError: options.failure === 'isError', content: [{ type: 'text', text: options.failure ? 'private session text' : 'ok' }] } }
  })
}
function settingsHttp(on: On, events: string[], options: { status?: number; jobs?: unknown[] } = {}) {
  on('http.fetch', { url: /\/api\/settings-jobs/ }, ($, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/settings-jobs') {
      events.push(`poll:${url.searchParams.get('exclude')}`)
      return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ jobs: options.jobs ?? [SETTINGS_JOB] }) } }
    }
    const body = JSON.parse(jsonBody(e.init?.body))
    if (url.pathname.endsWith('/claim')) {
      events.push(`claim:${body.jobId}:${body.helper}`)
      const status = options.status ?? 200
      return { value: { ok: status === 200, status, headers: {}, text: '{}' } }
    }
    events.push(`result:${body.jobId}:${body.outcome}:${body.detail ?? ''}`)
    return { value: { ok: true, status: 200, headers: {}, text: '{}' } }
  })
}

test('settings jobs are not polled outside an app process', async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' } })
  settingsMcp(on, events); settingsHttp(on, events); http(on)
  await start($); await b.clock.advance(6000)
  expect(events).toEqual([])
})

for (const mode of ['default', 'acceptEdits', 'plan', 'auto', '']) test(`settings jobs do not poll in ${mode || 'unknown'} permission mode`, async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV })
  settingsMcp(on, events, { mode: () => mode }); settingsHttp(on, events); http(on)
  await start($); await b.clock.advance(6000)
  expect(events).toEqual(['self'])
})

test('settings jobs claim in order, use the target app id and report success', async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV })
  settingsMcp(on, events)
  settingsHttp(on, events, { jobs: [SETTINGS_JOB, { ...SETTINGS_JOB, jobId: 'job-2', model: undefined }] }); http(on)
  await start($); await b.clock.advance(3000)
  expect(events).toEqual([
    'self', 'poll:local_helper', 'claim:job-1:local_helper', 'self',
    'set_session_model:{"session_id":"local_target","model":"opus"}', 'self',
    'set_session_effort:{"session_id":"local_target","effort":"high"}', 'result:job-1:applied:',
    'claim:job-2:local_helper', 'self', 'set_session_effort:{"session_id":"local_target","effort":"high"}', 'result:job-2:applied:',
  ])
})

for (const failure of ['isError', 'throw'] as const) test(`settings jobs report a ${failure} tool failure without logging private text`, async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV })
  settingsMcp(on, events, { failure }); settingsHttp(on, events); http(on)
  await start($); await b.clock.advance(3000)
  expect(events).toEqual(['self', 'poll:local_helper', 'claim:job-1:local_helper', 'self', 'set_session_model:{"session_id":"local_target","model":"opus"}', 'result:job-1:failed:settings change failed'])
  expect(b.logs.join('\n')).not.toContain('private session text')
  await b.clock.advance(12_000)
  expect(events.filter(event => event.startsWith('claim:'))).toHaveLength(1)
})

test('the helper refreshes its permission mode after three minutes', async ($, on) => {
  const events: string[] = []
  let mode = 'default'
  const b = boundaries(on, {}, { env: APP_ENV })
  settingsMcp(on, events, { mode: () => mode }); settingsHttp(on, events, { jobs: [] }); http(on)
  await start($); await b.clock.advance(3000)
  mode = 'bypassPermissions'
  await b.clock.advance(177_000)
  expect(events).toEqual(['self'])
  await b.clock.advance(3000)
  expect(events).toEqual(['self', 'self', 'poll:local_helper'])
})

test('a malformed or self-targeted job is never claimed', async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV })
  settingsMcp(on, events); settingsHttp(on, events, { jobs: [{ ...SETTINGS_JOB, appSessionId: 'local_helper' }] }); http(on)
  await start($); await b.clock.advance(3000)
  expect(events).toEqual(['self', 'poll:local_helper'])
})

test('settings job claim conflict never calls a setter', async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV })
  settingsMcp(on, events); settingsHttp(on, events, { status: 409 }); http(on)
  await start($); await b.clock.advance(3000)
  expect(events).toEqual(['self', 'poll:local_helper', 'claim:job-1:local_helper'])
})

test('a changed helper permission after a claim fails the job without an approval', async ($, on) => {
  const events: string[] = []
  let reads = 0
  const b = boundaries(on, {}, { env: APP_ENV })
  settingsMcp(on, events, { mode: () => ++reads === 1 ? 'bypassPermissions' : 'default' }); settingsHttp(on, events); http(on)
  await start($); await b.clock.advance(3000)
  expect(events).toEqual(['self', 'poll:local_helper', 'claim:job-1:local_helper', 'self', 'result:job-1:failed:settings change failed'])
})

test('a missing session server backs off and never polls', async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV })
  settingsMcp(on, events, { missing: true }); settingsHttp(on, events); http(on)
  await start($); await b.clock.advance(15_000)
  expect(events).toEqual(['self'])
  await b.clock.advance(3000)
  expect(events).toEqual(['self', 'self'])
})

test('settings jobs skip overlapping polls and back off after an HTTP failure', async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV })
  let calls = 0
  let release: (() => void) | undefined
  settingsMcp(on, events)
  on('http.fetch', { url: /\/api\/settings-jobs/ }, async () => {
    calls++
    if (calls === 1) await new Promise<void>(resolve => { release = resolve })
    return { value: { ok: calls !== 1, status: calls === 1 ? 503 : 200, headers: {}, text: '{"jobs":[]}' } }
  })
  http(on)
  await start($); await b.clock.advance(3000); await b.clock.advance(6000)
  expect(calls).toBe(1)
  release!(); await b.clock.settle(); await b.clock.advance(12_000)
  expect(calls).toBe(1)
  await b.clock.advance(3000)
  expect(calls).toBe(2)
  expect(events).toEqual(['self', 'self'])
})

test('a late settings claim is failed without changing the target', async ($, on) => {
  const events: string[] = []
  const b = boundaries(on, {}, { env: APP_ENV })
  settingsMcp(on, events)
  on('http.fetch', { url: /\/api\/settings-jobs/ }, async ($, e) => {
    if (e.url.includes('?exclude=')) return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ jobs: [SETTINGS_JOB] }) } }
    if (e.url.endsWith('/claim')) await b.clock.sleep(26_000)
    else events.push(JSON.parse(jsonBody(e.init?.body)).outcome)
    return { value: { ok: true, status: 200, headers: {}, text: '{}' } }
  })
  http(on)
  await start($); await b.clock.advance(3000); await b.clock.advance(26_000)
  expect(events).toEqual(['self', 'self', 'failed'])
})

// The host keeps what the phone queued (packages/remote/src/queue.ts); the band reads its file and
// floats a strip over itself while this chat has something waiting, then lets it go.
for (const surface of ['terminal', 'desktop'] as const) test(`the phone queue strip shows over the ${surface} band only while this chat has something queued`, async ($, on) => {
  const b = boundaries(on)
  http(on)
  const file = '/home/test/.clauderipple/remote/queue.json'
  b.files.set(file, JSON.stringify({ other: { items: [{ id: 'x', text: 'not this chat', attachments: [], at: 1 }], held: false } }))
  await start($)
  const ui = await band($, surface)
  await b.clock.advance(3000)
  expect(JSON.stringify(await ui.drawn())).not.toContain('Phone queue')
  b.files.set(file, JSON.stringify({ phone: { desktopId: 'session-test', items: [{ id: 'a', text: 'fix the header', attachments: [], at: 1 }, { id: 'b', text: 'then the footer', attachments: [], at: 2 }], held: false } }))
  await b.clock.advance(3000)
  const shown = JSON.stringify(await ui.drawn())
  expect(shown).toContain('Phone queue 2')
  expect(shown).toContain('fix the header')
  b.files.set(file, JSON.stringify({}))
  await b.clock.advance(3000)
  expect(JSON.stringify(await ui.drawn())).not.toContain('Phone queue')
  await ui.unmount()
})

// Desktop-first create (hooks/desktop-create.ts): the host offers this session's mod a launch with its inbox read.
// The mod checks with nothing called, claims, makes the one start_session call, reports at once, then moves the child
// to top level and reports again with the child's settings. Counts are of real calls at the engine and HTTP boundaries.
const STARTED_TEXT = 'Started session "Fix the tests" (session_id: local_child-1, name: fix-the-tests). It runs on its own; you get a note here when its turn ends. Don\'t repeat the introduction.'
const LAUNCH = { launchId: 'launch-1', rev: 3, sessionId: 'session-test', cwd: '/work', title: 'Fix the tests', prompt: 'fix the failing tests',
  background: 'x'.repeat(80), expect: { model: 'claude-opus-5-5', mode: 'auto' } }
function launchBoundaries(on: On, options: { mode?: string; modeAfterClaim?: string; cwd?: string; root?: string; claimStatus?: number; tool?: (input: Record<string, unknown>) => unknown; detach?: () => unknown; resultStatus?: (body: string) => number; onClaim?: () => void | Promise<void>; offers?: () => unknown[]; apiMessages?: unknown[] } = {}) {
  const b = boundaries(on, {}, { env: APP_ENV, ...(options.cwd ? { cwd: options.cwd } : {}), ...(options.apiMessages ? { apiMessages: options.apiMessages } : {}) })
  const events: string[] = []
  const starts: Record<string, unknown>[] = []
  const detaches: Record<string, unknown>[] = []
  let mode = options.mode ?? 'auto'
  on('state.get', { plugin: 'engine', key: 'mode' }, () => ({ value: { value: mode, version: 1 } }))
  on('session.root', () => ({ value: options.root ?? '/work' }))
  on('tool.list', () => ({ value: [{ name: 'Read', description: 'Reads', mcp: false }, { name: 'mcp__ccd_session__start_session', description: 'Start', mcp: true }] }))
  on('tool.call', { tool: 'mcp__ccd_session__start_session' }, ($, e) => {
    starts.push(e as unknown as Record<string, unknown>)
    return (options.tool ?? (() => ({ result: [{ type: 'text', text: STARTED_TEXT }], text: STARTED_TEXT })))(e as unknown as Record<string, unknown>) as never
  })
  on('tool.call', { tool: 'mcp__ccd_session_mgmt__detach_session' }, async ($, e) => {
    detaches.push(e as unknown as Record<string, unknown>)
    return await (options.detach ?? (() => ({ result: 'Detached', text: 'Detached' })))() as never
  })
  on('mcp.call', ($, e) => {
    const id = (e.args as { session_id?: string }).session_id
    if (id === 'self') return { value: { isError: false, content: [{ type: 'text', text: JSON.stringify({ sessionId: 'local_parent', permissionMode: 'auto' }) }] } }
    events.push(`get_session:${id}`)
    return { value: { isError: false, content: [{ type: 'text', text: JSON.stringify({ sessionId: id, model: 'claude-opus-5-5', effort: 'high', permissionMode: 'auto' }) }] } }
  })
  let offered = true
  on('http.fetch', { url: /\/api\/phone-(inbox|launch)/ }, async ($, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/phone-inbox') {
      const launches = options.offers ? options.offers() : offered ? [LAUNCH] : []
      return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ offers: [], ...(launches.length ? { launches } : {}) }) } }
    }
    events.push(`${url.pathname.split('/').pop()}:${e.init?.body}`)
    if (url.pathname.endsWith('/claim')) {
      offered = false
      if (options.modeAfterClaim) mode = options.modeAfterClaim
      await options.onClaim?.()
      const status = JSON.parse(String(e.init?.body ?? '{}')).decline ? 200 : options.claimStatus ?? 200
      return { value: { ok: status === 200, status, headers: {}, text: '{}' } }
    }
    const status = options.resultStatus?.(String(e.init?.body ?? '')) ?? 200
    if (status === 0) throw new Error('router restarting')
    return { value: { ok: status === 200, status, headers: {}, text: '{}' } }
  })
  http(on)
  return { b, events, starts, detaches }
}
test('a launch offer is claimed, started once with the model and mode named, detached before the host hears, then reported with the child settings', async ($, on) => {
  const f = launchBoundaries(on)
  await start($)
  await f.b.clock.advance(1500)
  await f.b.clock.settle()
  expect(f.starts).toHaveLength(1)
  expect(f.starts[0]).toMatchObject({ tool: 'mcp__ccd_session__start_session', initiation: 'user_asked', context: 'fresh', title: 'Fix the tests', prompt: 'fix the failing tests', cwd: '/work', target: 'local', use_worktree: false })
  // Named, never inherited: the app would take the mode as it is at the call, and may take the cheaper subagent model.
  expect(f.starts[0]).toMatchObject({ model: 'claude-opus-5-5', permission_mode: 'auto' })
  expect(f.starts[0]?.effort).toBe(undefined)
  expect(f.detaches.map(call => call.session_id)).toEqual(['local_child-1'])
  // The first result the host takes already says the child is at top level: it went there before the host heard.
  expect(f.events).toEqual([
    'claim:{"launchId":"launch-1","rev":3}',
    'result:{"launchId":"launch-1","outcome":"started","childId":"local_child-1","detached":true}',
    'get_session:local_child-1',
    'result:{"launchId":"launch-1","outcome":"started","childId":"local_child-1","detached":true,"model":"claude-opus-5-5","effort":"high","permissionMode":"auto"}',
  ])
  // Taken: nothing is kept to send again, and the next ticks start nothing more.
  await f.b.clock.advance(6000)
  expect(f.starts).toHaveLength(1)
  expect(f.events.filter(e => e.startsWith('result:'))).toHaveLength(2)
})
for (const [label, options, decline] of [['the engine holds another mode', { mode: 'default' }, 'mode'], ['the offer names another session', { offers: () => [{ ...LAUNCH, sessionId: 'other' }] }, 'invalid']] as const) {
  test(`a launch is declined with nothing called when ${label}`, async ($, on) => {
    let served = false
    const f = launchBoundaries(on, 'offers' in options ? { offers: () => { if (served) return []; served = true; return options.offers() } } : options)
    await start($)
    await f.b.clock.advance(1500)
    await f.b.clock.settle()
    expect(f.starts).toHaveLength(0)
    expect(f.events).toEqual([`claim:{"launchId":"launch-1"${decline === 'mode' ? ',"rev":3' : ''},"decline":"${decline}"}`])
  })
}
test('a launch whose model differs from the session model is declined before any claim', async ($, on) => {
  const f = launchBoundaries(on, { offers: () => [{ ...LAUNCH, expect: { model: 'claude-sonnet-5-5', mode: 'auto' } }] })
  await start($)
  await f.b.clock.advance(1500)
  await f.b.clock.settle()
  expect(f.starts).toHaveLength(0)
  expect(f.events[0]).toBe('claim:{"launchId":"launch-1","rev":3,"decline":"model"}')
})
test('a claim the host does not grant calls nothing', async ($, on) => {
  const f = launchBoundaries(on, { claimStatus: 409 })
  await start($)
  await f.b.clock.advance(1500)
  await f.b.clock.settle()
  expect(f.starts).toHaveLength(0)
  expect(f.events).toEqual(['claim:{"launchId":"launch-1","rev":3}'])
})
for (const [label, tool, result] of [
  ['refused by the app', () => ({ deny: 'held until a person types' }), '{"launchId":"launch-1","outcome":"refused","reason":"deny"}'],
  ['a tool error', () => ({ result: 'no', text: 'cannot start here', isError: true }), '{"launchId":"launch-1","outcome":"refused","reason":"tool-error"}'],
  ['an answer without a session id', () => ({ result: 'ok', text: 'Started.' }), '{"launchId":"launch-1","outcome":"unknown","reason":"malformed"}'],
  ['a call that throws', () => { throw new Error('aborted') }, '{"launchId":"launch-1","outcome":"unknown","reason":"threw"}'],
] as const) test(`a launch that ends in ${label} is reported once, never retried, never detached`, async ($, on) => {
  const f = launchBoundaries(on, { tool })
  await start($)
  await f.b.clock.advance(1500)
  await f.b.clock.settle()
  await f.b.clock.advance(6000)
  expect(f.starts).toHaveLength(1)
  expect(f.detaches).toHaveLength(0)
  expect(f.events).toEqual(['claim:{"launchId":"launch-1","rev":3}', `result:${result}`])
})
test('a launch result the host did not take is kept in the store and sent again on later ticks, and the session is never started twice', async ($, on) => {
  let results = 0
  const f = launchBoundaries(on, { resultStatus: () => ++results <= 2 ? 0 : 200 })
  await start($)
  await f.b.clock.advance(1500)
  await f.b.clock.settle()
  expect(f.starts).toHaveLength(1)
  await f.b.clock.advance(6000)
  await f.b.clock.settle()
  const sent = f.events.filter(e => e.startsWith('result:'))
  expect(sent.length).toBeGreaterThanOrEqual(3)
  expect(sent.at(-1)).toContain('"detached":true')
  expect(f.starts).toHaveLength(1)
  // Kept in the store while unsent (a restarted mod sends it), and gone once the host took it.
  expect(f.b.storeWrites).toContain('phone-launch-result:launch-1')
  expect(f.b.saved.has('phone-launch-result:launch-1')).toBe(false)
})
test('a child the app will not move to top level stays nested and is reported so', async ($, on) => {
  const f = launchBoundaries(on, { detach: () => ({ deny: 'Unavailable in unattended sessions' }) })
  await start($)
  await f.b.clock.advance(1500)
  await f.b.clock.settle()
  expect(f.events.at(-1)).toContain('"detached":false')
  expect(f.starts).toHaveLength(1)
})
test('a mode changed between the claim and the call calls nothing and is reported refused, never retried', async ($, on) => {
  const f = launchBoundaries(on, { modeAfterClaim: 'default' })
  await start($)
  await f.b.clock.advance(1500)
  await f.b.clock.settle()
  await f.b.clock.advance(6000)
  expect(f.starts).toHaveLength(0)
  expect(f.events).toEqual(['claim:{"launchId":"launch-1","rev":3}', 'result:{"launchId":"launch-1","outcome":"refused","reason":"changed"}'])
})
test('a router that predates the changed reason (400) is sent the refusal without a reason, once taken', async ($, on) => {
  const f = launchBoundaries(on, { modeAfterClaim: 'default', resultStatus: body => body.includes('"changed"') ? 400 : 200 })
  await start($)
  await f.b.clock.advance(1500)
  await f.b.clock.settle()
  await f.b.clock.advance(6000)
  expect(f.starts).toHaveLength(0)
  expect(f.events).toEqual(['claim:{"launchId":"launch-1","rev":3}', 'result:{"launchId":"launch-1","outcome":"refused","reason":"changed"}', 'result:{"launchId":"launch-1","outcome":"refused"}'])
  expect(f.b.saved.has('phone-launch-result:launch-1')).toBe(false)
})
test('an image the person sends while the launch is claimed calls nothing: refused as changed', async ($, on) => {
  const f = launchBoundaries(on, { onClaim: async () => { await $.prompt.submit({ text: 'and this', origin: { kind: 'sdk' }, attachments: [{ type: 'image', mediaType: 'image/png', id: 'img-2' }], wait: false } as never) } })
  await start($)
  await $.prompt.submit({ text: 'plain first', origin: { kind: 'sdk' }, wait: false } as never)
  await f.b.clock.advance(1500)
  await f.b.clock.settle()
  expect(f.starts).toHaveLength(0)
  expect(f.events).toEqual(['claim:{"launchId":"launch-1","rev":3}', 'result:{"launchId":"launch-1","outcome":"refused","reason":"changed"}'])
  // The module keeps the latest input per session: leave a plain one for the tests after this.
  await $.prompt.submit({ text: 'plain again', origin: { kind: 'sdk' }, wait: false } as never)
})
test('the detach is called before the result is kept, and while it runs no tick sends the result without its placement', async ($, on) => {
  let release = () => {}
  const gate = new Promise<void>(resolve => { release = resolve })
  let keptAtDetach: boolean | undefined
  const f = launchBoundaries(on, { detach: async () => { keptAtDetach = f.b.storeWrites.includes('phone-launch-result:launch-1'); await gate; return { result: 'Detached', text: 'Detached' } } })
  await start($)
  await f.b.clock.advance(1500)
  for (let tick = 0; tick < 6; tick++) await f.b.clock.advance(1500)
  expect(keptAtDetach).toBe(false)
  // Kept for a restarted mod, but not sent by this one's poll while the child may still be nested.
  expect(f.b.saved.has('phone-launch-result:launch-1')).toBe(true)
  expect(f.events).toEqual(['claim:{"launchId":"launch-1","rev":3}'])
  release()
  await f.b.clock.settle()
  await f.b.clock.advance(1500)
  await f.b.clock.settle()
  const sent = f.events.filter(e => e.startsWith('result:'))
  expect(sent[0]).toBe('result:{"launchId":"launch-1","outcome":"started","childId":"local_child-1","detached":true}')
  expect(sent.every(e => e.includes('"detached":true'))).toBe(true)
  expect(f.starts).toHaveLength(1)
})
test('a detach still unanswered after 10 s reports the child as nested, and its late answer reports it moved', async ($, on) => {
  let release = () => {}
  const gate = new Promise<void>(resolve => { release = resolve })
  const f = launchBoundaries(on, { detach: async () => { await gate; return { result: 'Detached', text: 'Detached' } } })
  await start($)
  await f.b.clock.advance(1500)
  await f.b.clock.settle()
  expect(f.events).toEqual(['claim:{"launchId":"launch-1","rev":3}'])
  // Well inside the host's 30 s wait: the child exists, so the host hears of it, placed as it is now (nested).
  await f.b.clock.advance(10_000)
  await f.b.clock.settle()
  expect(f.events).toEqual([
    'claim:{"launchId":"launch-1","rev":3}',
    'result:{"launchId":"launch-1","outcome":"started","childId":"local_child-1","detached":false}',
    'get_session:local_child-1',
    'result:{"launchId":"launch-1","outcome":"started","childId":"local_child-1","detached":false,"model":"claude-opus-5-5","effort":"high","permissionMode":"auto"}',
  ])
  release()
  await f.b.clock.settle()
  expect(f.events.at(-1)).toBe('result:{"launchId":"launch-1","outcome":"started","childId":"local_child-1","detached":true,"model":"claude-opus-5-5","effort":"high","permissionMode":"auto"}')
  expect(f.starts).toHaveLength(1)
  expect(f.detaches).toHaveLength(1)
})
test('a session in a mode start_session does not take (dontAsk) declines with nothing called', async ($, on) => {
  const f = launchBoundaries(on, { mode: 'dontAsk', offers: () => [{ ...LAUNCH, expect: { model: 'claude-opus-5-5', mode: 'dontAsk' } }] })
  await start($)
  await f.b.clock.advance(1500)
  await f.b.clock.settle()
  expect(f.starts).toHaveLength(0)
  expect(f.events[0]).toBe('claim:{"launchId":"launch-1","rev":3,"decline":"mode"}')
})
// The app runs a child that names this session's own folder in the folder this session holds (its worktree, when it
// has one): only a session that runs, and started, in the very folder asked for may start it.
for (const [label, options] of [['the session runs in another folder', { cwd: '/work/.claude/worktrees/x' }], ['the session moved from the folder it started in', { root: '/elsewhere' }]] as const) {
  test(`a launch is declined as cwd with nothing called when ${label}`, async ($, on) => {
    let served = false
    const f = launchBoundaries(on, { ...options, offers: () => { if (served) return []; served = true; return [LAUNCH] } })
    await start($)
    await f.b.clock.advance(1500)
    await f.b.clock.settle()
    expect(f.starts).toHaveLength(0)
    expect(f.events).toEqual(['claim:{"launchId":"launch-1","rev":3,"decline":"cwd"}'])
  })
}
test('while the person\'s latest input carried an image the launch is declined (the app hands it to the child); a plain input after it clears that', async ($, on) => {
  let serve = 1
  const f = launchBoundaries(on, { offers: () => serve-- > 0 ? [LAUNCH] : [] })
  await start($)
  await $.prompt.submit({ text: 'look at this', origin: { kind: 'sdk' }, attachments: [{ type: 'image', mediaType: 'image/png', id: 'img-1' }], wait: false } as never)
  await f.b.clock.advance(1500)
  await f.b.clock.settle()
  expect(f.starts).toHaveLength(0)
  expect(f.events).toEqual(['claim:{"launchId":"launch-1","rev":3,"decline":"images"}'])
  // A notification with no image changes nothing; the person's own plain message does.
  await $.prompt.submit({ text: 'done', origin: { kind: 'task-notification' }, wait: false } as never)
  serve = 1
  await f.b.clock.advance(1500)
  await f.b.clock.settle()
  expect(f.events.at(-1)).toBe('claim:{"launchId":"launch-1","rev":3,"decline":"images"}')
  await $.prompt.submit({ text: 'thanks, carry on', origin: { kind: 'sdk' }, wait: false } as never)
  serve = 1
  await f.b.clock.advance(1500)
  await f.b.clock.settle()
  expect(f.starts).toHaveLength(1)
})
test('with no input seen since the mod started, an image in the recent conversation declines the launch', () => {
  expect(imagesMayRide(undefined, [{ role: 'user', content: [{ type: 'text', text: 'see' }, { type: 'image', source: {} }] }, { role: 'assistant', content: [] }])).toBe(true)
  expect(imagesMayRide(undefined, [{ role: 'user', content: 'plain' }, { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }])).toBe(false)
  expect(imagesMayRide(undefined, { deny: 'no' })).toBe(true)
  expect(imagesMayRide(false, [{ role: 'user', content: [{ type: 'image' }] }])).toBe(false)
})
test('the child id is read from the app\'s exact success sentence, never from an id the title quotes', () => {
  const sentence = (title: string, id = 'local_real-1') => ({ text: `Started session "${title}" (session_id: ${id}, name: x). It runs on its own; you get a note here when its turn ends.` })
  expect(childIdOf(sentence('Fix the tests'))).toBe('local_real-1')
  expect(childIdOf(sentence('see (session_id: local_fake-1'))).toBe('local_real-1')
  expect(childIdOf(sentence('a (session_id: local_fake-1, name: '))).toBe('local_real-1')
  expect(childIdOf({ text: 'Started session "t" (session_id: local_a). It runs on its own; you get a note here when its turn ends. Started session "u" (session_id: local_b). It runs on its own; you get a note here when its turn ends.' })).toBe(null)
  expect(childIdOf({ text: 'Moved session_id: local_a somewhere' })).toBe(null)
  expect(childIdOf({ result: { session_id: 'local_struct' }, text: 'Started session "x (session_id: local_fake). It runs on its own; you get a note here when its turn ends.' })).toBe('local_struct')
})
test('a mod that has seen no input yet reads the conversation: an image a recent user row carries declines the launch', async ($, on) => {
  const f = launchBoundaries(on, { apiMessages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }, { type: 'text', text: 'see' }] }, { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }] })
  await start($)
  await f.b.clock.advance(1500)
  await f.b.clock.settle()
  expect(f.starts).toHaveLength(0)
  expect(f.events).toEqual(['claim:{"launchId":"launch-1","rev":3,"decline":"images"}'])
})

// ---- live activity for the phone (desktop-activity.ts, activityV1) -------------------------------------------------
type ActivityBody = { session: string; producer: string; generation: number; seq: number; status?: { turnId: string; phase: string; tool?: { id: string; name: string; input?: Record<string, unknown> }; caption?: string | null } | null; tools?: { id: string; name: string; scope: string; state: string; reason?: string; untimed?: boolean; startedAt?: number; endedAt?: number; input?: Record<string, unknown> }[] }
/** The pushes the mod sends to /api/phone-activity, as the router would receive them; `status` is what it answers. */
function activityPushes(on: On, status: (body: string) => number | { status: number; text: string } = () => 200) {
  const pushes: ActivityBody[] = []
  on('http.fetch', { url: /\/api\/phone-activity$/ }, ($, e) => {
    const body = e.init?.body as string
    const answer = status(body)
    const { status: code, text } = typeof answer === 'number' ? { status: answer, text: answer === 200 ? '{"ok":true}' : '{"error":"no"}' } : answer
    pushes.push(JSON.parse(body))
    return { value: { ok: code === 200, status: code, headers: {}, text } }
  })
  return pushes
}
const DESKTOP = { env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' } }
/** Every row the pushes carried for a call, newest last. */
const rowsOf = (pushes: ActivityBody[], id: string) => pushes.flatMap(p => p.tools ?? []).filter(row => row.id === id)
const lastStatus = (pushes: ActivityBody[]) => pushes.filter(p => p.status !== undefined).at(-1)?.status

test('live activity: the step stream passes through once, in order, with its result and accounting; transitions leave as one push', async ($, on) => {
  const b = boundaries(on, {}, DESKTOP)
  const pushes = activityPushes(on)
  http(on)
  const usage = { ...USAGE, model: 'claude-opus-5-5' }
  const CHUNKS = [
    { kind: 'thinking', index: 0, text: 'Let me ' }, { kind: 'thinking', index: 0, text: 'look.' },
    { kind: 'text', index: 1, text: 'Reading ' }, { kind: 'text', index: 1, text: 'the notes.' },
    { kind: 'tool', index: 2, id: 'toolu_read1', name: 'Read' },
    { kind: 'input', index: 2, json: '{"file_path":"/work/no' }, { kind: 'input', index: 2, json: 'tes.md"}' },
    { kind: 'stop', stopReason: 'tool_use', usage },
  ]
  const RESULT = { turnId: 'turn-1', index: 0, answer: 'Reading the notes.', toolUses: [{ name: 'Read', input: { file_path: '/work/notes.md' } }], stopReason: 'tool_use', usage }
  let opened = 0
  on('turn.step', async function* () { opened++; for (const chunk of CHUNKS) yield chunk as never; return RESULT as never })
  await start($)
  await $.turn.start({ turnId: 'turn-1', text: 'Read notes.md' })
  const before = b.storeWrites.filter(key => key.startsWith(CACHE_MEMORY_PREFIX)).length
  const stream = $.turn.step({ turnId: 'turn-1', index: 0, messageCount: 2, model: 'claude-opus-5-5', effort: 'medium' })
  const seen: unknown[] = []
  let next = await stream.next()
  while (next.done !== true) { const { ref: _ref, ...chunk } = next.value as { ref?: number }; seen.push(chunk); next = await stream.next() }
  expect(seen).toEqual(CHUNKS)
  expect(next.value).toEqual(RESULT)
  expect(opened).toBe(1)
  // The step's usage is still recorded (keep-warm's memo is written from it).
  expect(b.storeWrites.filter(key => key.startsWith(CACHE_MEMORY_PREFIX)).length).toBeGreaterThan(before)
  expect(pushes).toHaveLength(0)
  await b.clock.advance(100)
  expect(pushes).toHaveLength(1)
  expect(pushes[0]!).toMatchObject({ session: 'session-test', generation: 0, seq: 1, status: { turnId: 'turn-1', phase: 'building', tool: { id: 'toolu_read1', name: 'Read' }, caption: null } })
  expect(pushes[0]!.tools).toBeUndefined()
  expect(pushes[0]!).toMatchObject({ live: [
    { turnId: 'turn-1', step: 0, index: 0, offset: 0, kind: 'thinking', text: 'Let me look.' },
    { turnId: 'turn-1', step: 0, index: 1, offset: 0, kind: 'text', text: 'Reading the notes.' },
  ] })
})

test('live activity: the open stream flushes every 50 ms; a legacy refusal loses neither status nor tool rows', async () => {
  const timers: (() => Promise<void> | void)[] = []
  const bodies: (ActivityBody & { live?: { text: string; offset: number }[] })[] = []
  let refuse = false
  const recorder = new ActivityRecorder({
    now: async () => NOW, after: (ms, fn) => { if (ms === 50) timers.push(fn) }, session: async () => ({ id: 'cli-1', cwd: '/work' }),
    post: async body => { bodies.push(JSON.parse(body)); return { status: refuse && body.includes('"live"') ? 400 : 200 } }, generation: () => 0,
  }, 'p-test')
  const run = async () => { await recorder.idle(); expect(timers).toHaveLength(1); await timers.shift()!() }
  recorder.turnStart('turn')
  recorder.stepStart('turn')
  const words = (text: string, agent?: string) => recorder.chunk('turn', 0, agent, { kind: 'text', index: 0, text })
  words('a'); words('hidden', 'worker'); words('b')
  await run()
  expect(bodies[0]!.live).toHaveLength(1)
  expect(bodies[0]!.live![0]).toMatchObject({ offset: 0, text: 'ab' })
  words('c'.repeat(8193))
  await run()
  expect(bodies[1]!.live!.map(x => [x.offset, x.text.length])).toEqual([[2, 8192], [8194, 1]])
  refuse = true
  words('last'); recorder.toolStart('toolu_1', 'Read', { file_path: '/a' })
  await run(); await run()
  expect(bodies[2]!.live![0]).toMatchObject({ offset: 8195, text: 'last' })
  expect(bodies[3]!.live).toBeUndefined()
  expect(bodies[3]!.status).toEqual(bodies[2]!.status)
  expect(bodies[3]!.tools![0]).toMatchObject({ id: 'toolu_1', state: 'running' })
})

test('live activity: parallel calls keep a row each with its own duration, and the line names the newest open call', async ($, on) => {
  const b = boundaries(on, {}, DESKTOP)
  const pushes = activityPushes(on)
  http(on)
  on('tool.call', async ($, e) => { await b.clock.sleep(e.tool === 'Read' ? 1000 : 3000); return { result: e.tool === 'Bash' ? { stdout: '', stderr: '', interrupted: false } : 'ok' } as never })
  await start($)
  await $.turn.start({ turnId: 'turn-1', text: 'Check both.' })
  const read = $.tool.call({ tool: 'Read', file_path: '/work/notes.md' } as ToolCallInput)
  await b.clock.advance(10)
  const bash = $.tool.call({ tool: 'Bash', command: 'npm test', description: 'Run the tests' } as ToolCallInput)
  await b.clock.advance(100)
  const running = pushes.flatMap(p => p.tools ?? [])
  expect(running.map(row => [row.name, row.state])).toEqual([['Read', 'running'], ['Bash', 'running']])
  expect(running.find(row => row.name === 'Bash')!.input).toEqual({ command: 'npm test', description: 'Run the tests' })
  expect(lastStatus(pushes)).toMatchObject({ phase: 'tool', tool: { name: 'Bash' } })
  await b.clock.advance(1000)
  await read
  await b.clock.advance(100)
  const readId = running.find(row => row.name === 'Read')!.id, bashId = running.find(row => row.name === 'Bash')!.id
  const readDone = rowsOf(pushes, readId).at(-1)!
  expect(readDone.state).toBe('done')
  expect(readDone.endedAt! - readDone.startedAt!).toBe(1000)
  expect(lastStatus(pushes)).toMatchObject({ phase: 'tool', tool: { id: bashId } })
  await b.clock.advance(2000)
  await bash
  await b.clock.advance(100)
  const bashDone = rowsOf(pushes, bashId).at(-1)!
  expect(bashDone.state).toBe('done')
  expect(bashDone.endedAt! - bashDone.startedAt!).toBe(3000)
  expect(lastStatus(pushes)).toMatchObject({ phase: 'requesting' })
  expect(lastStatus(pushes)!.tool).toBeUndefined()
  // One row per call: a later push repeats a call only when its state moved.
  expect(rowsOf(pushes, readId).map(row => row.state)).toEqual(['running', 'done'])
})

test('live activity: a refusal, a tool error, an abort and a call refused before it ran end differently; an unknown MCP tool keeps no file bytes', async ($, on) => {
  const b = boundaries(on, {}, DESKTOP)
  const pushes = activityPushes(on)
  http(on)
  on('tool.call', async ($, e) => {
    if (e.tool === 'Write') return { deny: 'blocked by policy' }
    if ((e.tool as string) === 'Grep') return { result: 'no such path', isError: true } as never
    if (e.tool === 'Bash') { await b.clock.sleep(60_000); throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }) }
    return { result: 'ok' } as never
  })
  on('turn.step', async function* (_$, e) {
    yield { kind: 'tool', index: 0, id: 'toolu_refused', name: 'Edit' } as never
    yield { kind: 'input', index: 0, json: '{"file_path":"/work/a.ts","old_string":"x","new_string":"y"}' } as never
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [{ name: 'Edit', input: {} }], stopReason: 'tool_use', usage: null } as never
  })
  await start($)
  await $.turn.start({ turnId: 'turn-1', text: 'Try everything.' })
  await $.tool.call({ tool: 'Write', file_path: '/work/b.ts', content: 'SECRET FILE BYTES' } as ToolCallInput).catch(() => undefined)
  await $.tool.call({ tool: 'Grep', pattern: 'needle' } as never).catch(() => undefined)
  await $.tool.call({ tool: 'mcp__notes__search', query: 'weekly plan', content: 'SECRET FILE BYTES', limit: 3 } as never).catch(() => undefined)
  const step = $.turn.step({ turnId: 'turn-1', index: 1, messageCount: 4, model: 'claude-opus-5-5', effort: 'medium' })
  for (let r = await step.next(); r.done !== true; r = await step.next()) { /* drain */ }
  await $.session.append({ message: { type: 'user', role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_refused', is_error: true, content: 'The user doesn\'t want to proceed' }] }, door: 'tool-result', origin: { kind: 'tool', tool: 'Edit' }, uuid: 'u-refused' } as never)
  const bash = $.tool.call({ tool: 'Bash', command: 'sleep 100' } as ToolCallInput).catch(() => undefined)
  await b.clock.advance(100)
  await $.turn.complete({ turnId: 'turn-1', answer: '', reason: 'aborted', durationMs: 500, isAborted: true })
  await b.clock.advance(60_000)
  await bash
  await b.clock.advance(100)
  const last = (name: string) => pushes.flatMap(p => p.tools ?? []).filter(row => row.name === name).at(-1)!
  expect(last('Write')).toMatchObject({ state: 'error', reason: 'denied' })
  expect(last('Grep').state).toBe('error')
  expect(last('Grep').reason).toBeUndefined()
  expect(last('Bash').state).toBe('interrupted')
  expect(last('Edit')).toMatchObject({ id: 'toolu_refused', state: 'error', reason: 'denied', input: { file_path: '/work/a.ts' } })
  expect(last('mcp__notes__search')).toMatchObject({ state: 'done', input: { query: 'weekly plan', limit: 3 } })
  expect(JSON.stringify(pushes)).not.toContain('SECRET FILE BYTES')
  // The turn's end retires the line: the host is told which turn ended.
  expect(lastStatus(pushes)).toMatchObject({ turnId: 'turn-1', phase: 'idle' })
})

test('live activity: the desktop spinner words the line only for the phase it was drawn in, and the drawing is passed on unchanged', async ($, on) => {
  const b = boundaries(on, {}, DESKTOP)
  const pushes = activityPushes(on)
  http(on)
  on('tool.call', async () => { await b.clock.sleep(5000); return { result: 'ok' } as never })
  await start($)
  await $.turn.start({ turnId: 'turn-1', text: 'Read it.' })
  const call = $.tool.call({ tool: 'Read', file_path: '/work/notes.md' } as ToolCallInput)
  await b.clock.advance(10)
  const ui = await $.ui.mount({ plugin: 'engine', component: 'Spinner', requestId: 'main', surface: 'desktop', props: { word: 'Reading notes.md', message: null, suffix: '…', mode: 'tool-use' } } as never)
  expect(await ui.find({ type: 'Text', text: 'host drawing' })).toBeDefined()
  await b.clock.advance(100)
  expect(lastStatus(pushes)).toMatchObject({ phase: 'tool', caption: 'Reading notes.md' })
  // The call ends: the words drawn for it lapse with it, until a new drawing says otherwise.
  await b.clock.advance(5000)
  await call
  await b.clock.advance(100)
  expect(lastStatus(pushes)).toMatchObject({ phase: 'requesting', caption: null })
})

test('live activity: a running turn is renewed every 5 s; a host without the route is asked again a minute later', async ($, on) => {
  const b = boundaries(on, {}, DESKTOP)
  let answer = 200
  const pushes = activityPushes(on, () => answer)
  http(on)
  await start($)
  await $.turn.start({ turnId: 'turn-1', text: 'Long work.' })
  await b.clock.advance(100)
  expect(pushes).toHaveLength(1)
  // The renewal comes 5 s after the push (and its 60 ms window).
  await b.clock.advance(5_100)
  expect(pushes).toHaveLength(2)
  expect(pushes[1]!.seq).toBe(2)
  answer = 404
  await b.clock.advance(5_000)
  expect(pushes).toHaveLength(3)
  await b.clock.advance(30_000)
  expect(pushes).toHaveLength(3)
  await b.clock.advance(31_000)
  expect(pushes).toHaveLength(4)
})

test('live activity: a terminal session of the same CLI reports nothing', async ($, on) => {
  const b = boundaries(on)
  const pushes = activityPushes(on)
  http(on)
  await start($)
  await $.turn.start({ turnId: 'turn-1', text: 'Work.' })
  await $.tool.call({ tool: 'Read', file_path: '/work/notes.md' } as ToolCallInput).catch(() => undefined)
  await b.clock.advance(10_000)
  expect(pushes).toHaveLength(0)
})

test('live activity: work queued before a /clear is sent under the old conversation\'s session and generation, the new one\'s under its own', async ($, on) => {
  let bound = 'session-test'
  const b = boundaries(on, {}, { ...DESKTOP, sessionId: () => bound })
  const pushes = activityPushes(on)
  http(on)
  on('tool.call', () => ({ result: 'ok' }) as never)
  await start($)
  await $.turn.start({ turnId: 'turn-1', text: 'Read a.' })
  await $.tool.call({ tool: 'Read', file_path: '/work/a.md' } as ToolCallInput)
  await $.turn.complete({ turnId: 'turn-1', answer: '', reason: 'answer', durationMs: 5, isAborted: false })
  // The clear lands inside the 60 ms push window: nothing of turn-1 has left yet.
  expect(pushes).toHaveLength(0)
  bound = 'session-new'
  await $.classic.SessionStart({ source: 'clear', session_id: 'session-new' } as never)
  await $.turn.start({ turnId: 'turn-2', text: 'Read b.' })
  await $.tool.call({ tool: 'Read', file_path: '/work/b.md' } as ToolCallInput)
  await b.clock.advance(1_000)
  const where = (file: string) => [...new Set(pushes.filter(p => p.tools?.some(row => row.input?.file_path === file)).map(p => `${p.session}@${p.generation}`))]
  expect(where('/work/a.md')).toEqual(['session-test@0'])
  expect(where('/work/b.md')).toEqual(['session-new@1'])
  const statuses = pushes.filter(p => p.status).map(p => `${p.session}@${p.generation}:${p.status!.turnId}:${p.status!.phase}`)
  expect(statuses).toContain('session-test@0:turn-1:idle')
  expect(statuses.filter(s => s.includes('turn-2')).every(s => s.startsWith('session-new@1:'))).toBe(true)
  expect(statuses.some(s => s.startsWith('session-new@1:turn-1'))).toBe(false)
})

test('live activity: after a /clear whose SessionStart names the conversation left behind, the new work goes under the id the session answers now', async ($, on) => {
  // As seen live (2026-12-07): the process went on as cli-new, but SessionStart named cli-old, and every row of the
  // current conversation was filed under the superseded one, so its own row showed nothing.
  let bound = 'cli-old'
  const b = boundaries(on, {}, { ...DESKTOP, sessionId: () => bound })
  const pushes = activityPushes(on)
  http(on)
  on('tool.call', async () => { await b.clock.sleep(1_000); return { result: 'ok' } as never })
  await start($)
  await $.turn.start({ turnId: 'turn-1', text: 'Read a.' })
  const first = $.tool.call({ tool: 'Read', file_path: '/work/a.md' } as ToolCallInput)
  await b.clock.advance(100)
  await b.clock.advance(1_000)
  await first
  await $.turn.complete({ turnId: 'turn-1', answer: '', reason: 'answer', durationMs: 5, isAborted: false })
  await b.clock.advance(100)
  bound = 'cli-new'
  await $.classic.SessionStart({ source: 'clear', session_id: 'cli-old' } as never)
  await $.turn.start({ turnId: 'turn-2', text: 'Read b.' })
  const second = $.tool.call({ tool: 'Read', file_path: '/work/b.md' } as ToolCallInput)
  await b.clock.advance(100)
  // While it runs, the current conversation's own id carries the running row and the line.
  const runningB = pushes.flatMap(p => (p.tools ?? []).map(row => ({ ...row, at: `${p.session}@${p.generation}` }))).filter(row => row.input?.file_path === '/work/b.md')
  expect(runningB.map(row => `${row.at}:${row.state}`)).toEqual(['cli-new@1:running'])
  expect(pushes.at(-1)).toMatchObject({ session: 'cli-new', generation: 1, status: { turnId: 'turn-2', phase: 'tool', tool: { name: 'Read' } } })
  await b.clock.advance(1_000)
  await second
  await $.turn.complete({ turnId: 'turn-2', answer: '', reason: 'answer', durationMs: 5, isAborted: false })
  await b.clock.advance(1_000)
  const where = (file: string) => [...new Set(pushes.filter(p => p.tools?.some(row => row.input?.file_path === file)).map(p => `${p.session}@${p.generation}`))]
  // The earlier generation's rows stay under the old id; nothing of the new one is relabelled to it.
  expect(where('/work/a.md')).toEqual(['cli-old@0'])
  expect(where('/work/b.md')).toEqual(['cli-new@1'])
  const statuses = pushes.filter(p => p.status).map(p => `${p.session}@${p.generation}:${p.status!.turnId}:${p.status!.phase}`)
  expect(statuses.filter(s => s.includes('turn-1')).every(s => s.startsWith('cli-old@0:'))).toBe(true)
  expect(statuses.filter(s => s.includes('turn-2')).every(s => s.startsWith('cli-new@1:'))).toBe(true)
  expect(statuses).toContain('cli-new@1:turn-2:idle')
  expect(pushes.some(p => p.session === 'cli-old' && p.generation === 1)).toBe(false)
})

test('live activity: a hook whose session read fails falls back to the id SessionStart named for its conversation', async ($, on) => {
  let bound: string | null = 'cli-old'
  const b = boundaries(on, {}, { ...DESKTOP, sessionId: () => { if (bound === null) throw new Error('not bound'); return bound } })
  const pushes = activityPushes(on)
  http(on)
  on('tool.call', () => ({ result: 'ok' }) as never)
  await start($)
  bound = null
  await $.classic.SessionStart({ source: 'resume', session_id: 'cli-named', seconds_since_last_response: 120, prompt_cache_likely_expired: false, model: 'claude-opus-5-5' } as never)
  await $.turn.start({ turnId: 'turn-1', text: 'Read a.' })
  await $.tool.call({ tool: 'Read', file_path: '/work/a.md' } as ToolCallInput)
  await b.clock.advance(1_000)
  const sessions = [...new Set(pushes.map(p => `${p.session}@${p.generation}`))]
  expect(sessions).toEqual(['cli-named@1'])
  expect(rowsOf(pushes, pushes.flatMap(p => p.tools ?? [])[0]!.id).at(-1)!.state).toBe('done')
})

test('live activity: an id that moves without a SessionStart files the later work under the new id, the earlier under the old', async ($, on) => {
  let bound = 'cli-a'
  const b = boundaries(on, {}, { ...DESKTOP, sessionId: () => bound })
  const pushes = activityPushes(on)
  http(on)
  on('tool.call', () => ({ result: 'ok' }) as never)
  await start($)
  await $.turn.start({ turnId: 'turn-1', text: 'Read a.' })
  await $.tool.call({ tool: 'Read', file_path: '/work/a.md' } as ToolCallInput)
  await $.turn.complete({ turnId: 'turn-1', answer: '', reason: 'answer', durationMs: 5, isAborted: false })
  bound = 'cli-b'
  await $.turn.start({ turnId: 'turn-2', text: 'Read b.' })
  await $.tool.call({ tool: 'Read', file_path: '/work/b.md' } as ToolCallInput)
  await b.clock.advance(1_000)
  const where = (file: string) => [...new Set(pushes.filter(p => p.tools?.some(row => row.input?.file_path === file)).map(p => `${p.session}@${p.generation}`))]
  expect(where('/work/a.md')).toEqual(['cli-a@0'])
  expect(where('/work/b.md')).toEqual(['cli-b@0'])
  const statuses = pushes.filter(p => p.status).map(p => `${p.session}:${p.status!.turnId}:${p.status!.phase}`)
  expect(statuses).toContain('cli-a:turn-1:idle')
  expect(statuses.filter(s => s.includes('turn-2')).every(s => s.startsWith('cli-b:'))).toBe(true)
})

test('live activity: a call\'s time starts again when its permission ask is answered, so the wait is not its time; a refused call has no time', async ($, on) => {
  const b = boundaries(on, {}, DESKTOP)
  const pushes = activityPushes(on)
  http(on)
  const engine = $
  let allow = true
  // The dialog: the person takes 2 s to answer.
  on('classic.PermissionRequest', async () => { await b.clock.sleep(2_000); return {} })
  // The call: the engine raises its ask, then the tool runs for 1 s (or is refused).
  on('tool.call', async ($, e) => {
    await engine.classic.PermissionRequest({ tool_name: 'Read', tool_input: { file_path: (e as { file_path: string }).file_path }, permission_suggestions: [] } as never)
    if (!allow) return { deny: 'The user declined' }
    await b.clock.sleep(1_000)
    return { result: 'ok' } as never
  })
  await start($)
  await $.turn.start({ turnId: 'turn-1', text: 'Read it.' })
  const call = $.tool.call({ tool: 'Read', file_path: '/work/a.md' } as ToolCallInput)
  await b.clock.advance(1_000)
  // Waiting on the person: running, with no clock.
  const waiting = rowsOf(pushes, pushes.flatMap(p => p.tools ?? [])[0]!.id).at(-1)!
  expect(waiting).toMatchObject({ state: 'running', untimed: true })
  expect(waiting.startedAt).toBeUndefined()
  await b.clock.advance(2_100)
  await call
  await b.clock.advance(100)
  const done = pushes.flatMap(p => p.tools ?? []).filter(row => row.input?.file_path === '/work/a.md').at(-1)!
  expect(done.state).toBe('done')
  expect(done.endedAt! - done.startedAt!).toBe(1_000)
  allow = false
  const refused = $.tool.call({ tool: 'Read', file_path: '/work/b.md' } as ToolCallInput).catch(() => undefined)
  await b.clock.advance(2_100)
  await refused
  await b.clock.advance(100)
  const denied = pushes.flatMap(p => p.tools ?? []).filter(row => row.input?.file_path === '/work/b.md').at(-1)!
  expect(denied).toMatchObject({ state: 'error', reason: 'denied', untimed: true })
  expect(denied.startedAt).toBeUndefined()
})

test('live activity: pushes stay under the body cap by size; a 413 sends the same rows again in halves, a 400 drops them with a debug line', async ($, on) => {
  const b = boundaries(on, {}, DESKTOP)
  let answer: (body: string) => number = () => 200
  const pushes = activityPushes(on, body => answer(body))
  http(on)
  on('tool.call', () => ({ result: 'ok' }) as never)
  await start($)
  await $.turn.start({ turnId: 'turn-1', text: 'Search.' })
  // 15 fields of 400 two-byte characters: about 12 KB a row.
  const wide = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`k${i}`, 'é'.repeat(400)]))
  const call = (n: number) => $.tool.call({ tool: 'Read', file_path: `/work/${n}.md`, ...wide } as never)
  for (let n = 0; n < 12; n++) await call(n)
  await b.clock.advance(1_000)
  expect(pushes.length).toBeGreaterThanOrEqual(3)
  for (const push of pushes) expect(utf8Bytes(JSON.stringify(push))).toBeLessThanOrEqual(64 * 1024)
  const sent = new Set(pushes.flatMap(p => p.tools ?? []).map(row => row.input?.file_path))
  expect(sent.size).toBe(12)
  // A host that takes no more than 30 KB: the mod halves until it fits, dropping nothing.
  const LIMIT = 30 * 1024
  answer = body => utf8Bytes(body) > LIMIT ? 413 : 200
  const from = pushes.length
  for (let n = 12; n < 20; n++) await call(n)
  await b.clock.advance(1_000)
  const taken = pushes.slice(from).filter(p => utf8Bytes(JSON.stringify(p)) <= LIMIT)
  expect(new Set(taken.flatMap(p => p.tools ?? []).map(row => row.input?.file_path)).size).toBe(8)
  expect(b.logs.some(line => line.includes('host refused a push'))).toBe(false)
  // A body the host will never take is dropped, and the debug log says so.
  answer = () => 400
  const before = pushes.length
  await call(20)
  await b.clock.advance(1_000)
  expect(pushes.length).toBe(before + 1)
  expect(b.logs.some(line => line.includes('host refused a push (400)'))).toBe(true)
  await b.clock.advance(10_000)
  expect(pushes.slice(before + 1).some(p => p.tools?.length)).toBe(false)
})

test('live activity: a host that lost this producer\'s state (a restart) is sent the live rows again', async ($, on) => {
  const b = boundaries(on, {}, DESKTOP)
  let restarted = false
  const pushes = activityPushes(on, () => { if (!restarted) return 200; restarted = false; return { status: 200, text: '{"ok":true,"reset":true}' } })
  http(on)
  on('tool.call', async () => { await b.clock.sleep(60_000); return { result: 'ok' } as never })
  await start($)
  await $.turn.start({ turnId: 'turn-1', text: 'Long read.' })
  const call = $.tool.call({ tool: 'Read', file_path: '/work/a.md' } as ToolCallInput)
  await b.clock.advance(100)
  const id = pushes.flatMap(p => p.tools ?? [])[0]!.id
  expect(rowsOf(pushes, id).map(row => row.state)).toEqual(['running'])
  // The host restarts; the next renewal is answered `reset`, and the running row goes again.
  restarted = true
  await b.clock.advance(5_200)
  expect(rowsOf(pushes, id).map(row => row.state)).toEqual(['running', 'running'])
  expect(lastStatus(pushes)).toMatchObject({ phase: 'tool', tool: { id } })
  await b.clock.advance(60_000)
  await call
})

test('live activity: a turn\'s end queued while a push is in flight is not settled by that push\'s answer', async ($, on) => {
  const b = boundaries(on, {}, DESKTOP)
  const pushes: ActivityBody[] = []
  // A slow router: each push is answered half a second after it left.
  on('http.fetch', { url: /\/api\/phone-activity$/ }, async (_$, e) => {
    pushes.push(JSON.parse(e.init?.body as string))
    await b.clock.sleep(500)
    return { value: { ok: true, status: 200, headers: {}, text: '{"ok":true}' } }
  })
  http(on)
  await start($)
  await $.turn.start({ turnId: 'turn-1', text: 'Quick.' })
  await b.clock.advance(100)
  expect(pushes).toHaveLength(1)
  expect(pushes[0]!.status).toMatchObject({ turnId: 'turn-1', phase: 'requesting' })
  // The turn ends while that push (its running status) is still on the way.
  await $.turn.complete({ turnId: 'turn-1', answer: '', reason: 'answer', durationMs: 5, isAborted: false })
  await b.clock.advance(2_000)
  expect(lastStatus(pushes)).toMatchObject({ turnId: 'turn-1', phase: 'idle' })
})

test('live activity: a router or host that refuses `untimed` (400) is sent the same rows without it, none dropped', async ($, on) => {
  const b = boundaries(on, {}, DESKTOP)
  const pushes = activityPushes(on, body => body.includes('"untimed"') ? 400 : 200)
  http(on)
  const engine = $
  on('classic.PermissionRequest', async () => { await b.clock.sleep(2_000); return {} })
  on('tool.call', async ($, e) => {
    await engine.classic.PermissionRequest({ tool_name: 'Read', tool_input: { file_path: (e as { file_path: string }).file_path }, permission_suggestions: [] } as never)
    await b.clock.sleep(1_000)
    return { result: 'ok' } as never
  })
  await start($)
  await $.turn.start({ turnId: 'turn-1', text: 'Read it.' })
  const call = $.tool.call({ tool: 'Read', file_path: '/work/a.md' } as ToolCallInput)
  await b.clock.advance(1_000)
  const refused = pushes.findIndex(p => JSON.stringify(p).includes('"untimed"'))
  expect(refused).toBeGreaterThanOrEqual(0)
  // The same row went again, without the field the host does not know; later pushes leave it out too.
  const after = pushes.slice(refused + 1)
  expect(after.some(p => p.tools?.some(row => row.input?.file_path === '/work/a.md' && row.state === 'running'))).toBe(true)
  await b.clock.advance(2_200)
  await call
  await b.clock.advance(200)
  expect(pushes.slice(refused + 1).some(p => JSON.stringify(p).includes('"untimed"'))).toBe(false)
  expect(rowsOf(pushes, after.flatMap(p => p.tools ?? [])[0]!.id).at(-1)!.state).toBe('done')
  expect(b.logs.some(line => line.includes('host refused a push'))).toBe(false)
})

test('live activity: a host that answers holding fewer running calls than it took is sent them again, once per mismatch', async ($, on) => {
  const b = boundaries(on, {}, DESKTOP)
  let held = 1
  const pushes = activityPushes(on, () => ({ status: 200, text: JSON.stringify({ ok: true, running: held }) }))
  http(on)
  on('tool.call', async () => { await b.clock.sleep(60_000); return { result: 'ok' } as never })
  await start($)
  await $.turn.start({ turnId: 'turn-1', text: 'Long read.' })
  const call = $.tool.call({ tool: 'Read', file_path: '/work/a.md' } as ToolCallInput)
  await b.clock.advance(100)
  const id = pushes.flatMap(p => p.tools ?? [])[0]!.id
  expect(rowsOf(pushes, id)).toHaveLength(1)
  // An answer was lost on the way and the host holds the call no more: the next renewal's answer says so.
  held = 0
  await b.clock.advance(5_300)
  expect(rowsOf(pushes, id).map(row => row.state)).toEqual(['running', 'running'])
  // A host that keeps holding fewer is not sent the same rows again and again.
  await b.clock.advance(20_000)
  expect(rowsOf(pushes, id)).toHaveLength(2)
  held = 1
  await b.clock.advance(60_000)
  await call
})

test('live activity: an answer that lands after its rows were evicted does not keep their keys', async () => {
  // The recorder alone, at its transport: the push's answer is held until the rows it carried have been evicted.
  const timers: (() => Promise<void> | void)[] = []
  let answer: (value: { status: number; running: number }) => void = () => {}
  const bodies: string[] = []
  const recorder = new ActivityRecorder({
    now: async () => NOW, after: (_ms, fn) => { timers.push(fn) }, session: async () => ({ id: 'cli-1', cwd: '/work' }),
    post: body => { bodies.push(body); return new Promise(resolve => { answer = resolve }) }, generation: () => 0,
  }, 'p-test')
  const run = async () => { await recorder.idle(); for (const fn of timers.splice(0)) await fn() }
  recorder.toolStart('toolu_early', 'Read', { file_path: '/work/a.md' })
  await recorder.idle()
  const flushing = run()
  for (let i = 0; i < 50 && !bodies.length; i++) await Promise.resolve()
  expect(bodies).toHaveLength(1)
  // Past the rows kept while the push is in flight: the early row is evicted before its answer lands.
  for (let i = 0; i < 120; i++) recorder.toolStart(`toolu_${i}`, 'Read', { file_path: `/work/${i}.md` })
  await recorder.idle()
  answer({ status: 200, running: 1 })
  await flushing
  const internals = recorder as unknown as { rows: Map<string, unknown>; sent: Map<string, number>; sentRunning: Set<string> }
  expect(internals.rows.has('main\u0000toolu_early')).toBe(false)
  expect(internals.sentRunning.has('main\u0000toolu_early')).toBe(false)
  expect(internals.sent.has('main\u0000toolu_early')).toBe(false)
  expect(internals.sentRunning.size).toBeLessThanOrEqual(internals.rows.size)
})

test('live activity: a worker\'s calls are scoped by the Agent call that started it, the id the phone\'s worker view knows', async ($, on) => {
  const b = boundaries(on, {}, DESKTOP)
  const pushes = activityPushes(on)
  http(on)
  judgeStub(on)
  spawnStub(on)
  on('tool.call', () => ({ result: 'ok' }) as never)
  await start($)
  await $.turn.start({ turnId: 'turn-1', text: 'Delegate.' })
  await $.agent.spawn(SPAWN)
  await $.tool.call({ tool: 'Read', file_path: '/work/a.md', agentId: 'worker-1' } as never)
  await b.clock.advance(100)
  const row = pushes.flatMap(p => p.tools ?? []).find(r => r.input?.file_path === '/work/a.md')!
  expect(row.scope).toBe(SPAWN.tool_use_id)
})

test('worker report bubble: hide only the framed ripple notification, not a paste or another sender', async ($, on) => {
  boundaries(on, {}, DESKTOP)
  http(on)
  await start($)
  const report = '<ripple-worker-results jobs="wk_0123456789abcdef,wk_fedcba9876543210">\nWorker finished: PRIVATE_REPORT\n</ripple-worker-results>'
  const ripple = { kind: 'plugin', name: 'ripple' } as const
  const frame = 'The ripple plugin sent a message:\n'
  for (const [origin, text, hidden] of [
    [ripple, report, true], [ripple, frame + report, true],
    [ripple, frame + report + "\n\nThis is how Claude Code surfaces a prompt a plugin submits between turns — it starts this turn in the user's place. Address the message above.", true],
    [ripple, frame + report + '\n\nThis is how Claude Code works.', false],
    [{ kind: 'composer' }, report, false], [{ kind: 'sdk' }, frame + report, false],
    [{ ...ripple, asUser: true }, report, false], [{ ...ripple, name: 'other' }, report, false],
    [{ kind: 'task-notification' }, report, false], [ripple, 'quoted: ' + report, false],
    [ripple, report + ' trailing', false], [ripple, report.replace('wk_', 'not_'), false],
  ] as const) {
    for (const isExpanded of [false, true]) {
      const ui = await $.ui.mount({ plugin: 'engine', component: 'UserMessage', requestId: 'worker-result', surface: 'desktop', props: { text, origin, isExpanded } })
      const host = await ui.find({ type: 'Text', text: 'host drawing' })
      expect(host === undefined, origin.kind + ': ' + text.slice(0, 20)).toBe(hidden)
      if (hidden) expect(await ui.find({ type: 'Text' })).toBeUndefined()
      await ui.unmount()
    }
  }
})

test('worker bridge: polls queued job, spawns via ripple:auto, consumes agent.report, and posts result back', async ($, on) => {
  const b = boundaries(on, { agentAuto: 'auto' })
  const sent: AgentSpawnInput[] = []
  on('agent.spawn', (_$, e) => { sent.push(e); return { result: { agentId: 'worker-1' }, model: e.model ?? 'sonnet', agentId: 'worker-1' } as never })
  const jobId = 'wk_0123456789abcdef'
  let offered = true
  const claimed: unknown[] = []
  const results: Record<string, unknown>[] = []
  on('http.fetch', { url: /\/api\/mod\/worker-jobs/ }, (_$, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/mod/worker-jobs') {
      const jobs = offered ? [{ jobId, session: 'session-test', description: 'Check auth flow', task: 'Inspect auth.ts and summarize findings.', tier: 'hard', domain: 'review' }] : []
      offered = false
      return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ jobs, cancelled: [] }) } }
    }
    if (url.pathname === '/api/mod/worker-jobs/claim') {
      claimed.push(JSON.parse(String(e.init?.body ?? '{}')))
      return { value: { ok: true, status: 200, headers: {}, text: '{"status":"claimed"}' } }
    }
    if (url.pathname === '/api/mod/worker-jobs/result') {
      results.push(JSON.parse(String(e.init?.body ?? '{}')))
      return { value: { ok: true, status: 200, headers: {}, text: '{"ok":true}' } }
    }
    return { value: { ok: false, status: 404, headers: {}, text: '{}' } }
  })
  http(on)
  on('agent.report', (_$, e) => ({ text: e.text }))
  const stepInputs = stepStub(on)
  await start($)
  await $.turn.start({ turnId: 'turn-bridge-1', text: 'Delegate auth check.' })
  await b.clock.advance(10)
  expect(claimed).toHaveLength(1)
  expect(sent).toHaveLength(1)
  // `$.agent.spawn` only accepts Agent-tool enum aliases (`sonnet`/`opus`/`haiku`/`fable`) or omitted.
  expect([undefined, 'sonnet', 'opus', 'haiku', 'fable']).toContain(sent[0]!.model)
  // Routed through requestPick (tier marker stripped and worker ladder applied).
  expect(sent[0]!.prompt).toContain('Inspect auth.ts and summarize findings.')
  expect(sent[0]!.prompt).not.toContain('[[ripple: hard')

  // `turn.step` rewrites the bridged worker's exact model (and effort for Claude workers).
  await step($, sent[0]!.model ?? 'sonnet', undefined, 'worker-1')
  expect(stepInputs).toHaveLength(1)
  expect(stepInputs[0]!.model).toBeTruthy()
  expect(stepInputs[0]!.model).not.toBe('sonnet')

  // Bridged worker report is consumed (no main-chat task-notification) and forwarded to router.
  const bridgedReply = await $.agent.report({
    agentId: 'worker-1',
    subagentType: sent[0]!.subagentType,
    provider: { plugin: 'ripple', tier: 'user' },
    status: 'completed',
    text: 'Auth checks out cleanly.',
  } as never)
  expect(bridgedReply).toEqual({ consumed: 'ripple-worker-bridge' })
  expect(results).toHaveLength(1)
  expect(results[0]).toMatchObject({ jobId, session: 'session-test', ok: true, status: 'completed', text: 'Auth checks out cleanly.', agentId: 'worker-1' })

  // Ordinary non-bridged subagent report passes through untouched.
  const ordinary = await $.agent.report({
    agentId: 'other-worker',
    subagentType: 'Explore',
    provider: { plugin: 'engine', tier: 'core' },
    status: 'completed',
    text: 'Normal report.',
  } as never)
  expect(ordinary).toEqual({ text: 'Normal report.' })
})

test('worker bridge: a report while the worker\'s own background command runs is interim (nothing posted, its wait is progress), the next is the result, and a later one goes to the router, never the chat (saju-app, 2026-12-11)', async ($, on) => {
  const b = boundaries(on, { agentAuto: 'auto' })
  on('agent.spawn', (_$, e) => ({ result: { agentId: 'worker-1' }, model: e.model ?? 'sonnet', agentId: 'worker-1' }) as never)
  on('tool.call', (_$, e) => e.tool === 'Bash' ? { result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b-build' } } : { result: {} } as never)
  const jobId = 'wk_0123456789abcdef'
  let offered = true
  const polls: URLSearchParams[] = []
  const results: Record<string, unknown>[] = []
  on('http.fetch', { url: /\/api\/mod\/worker-jobs/ }, (_$, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/mod/worker-jobs') {
      polls.push(url.searchParams)
      const jobs = offered ? [{ jobId, session: 'session-test', description: 'Build APK', task: 'Build the APK and AAB.', tier: 'standard' }] : []
      offered = false
      return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ jobs, cancelled: [] }) } }
    }
    if (url.pathname === '/api/mod/worker-jobs/claim') return { value: { ok: true, status: 200, headers: {}, text: '{"status":"claimed"}' } }
    if (url.pathname === '/api/mod/worker-jobs/result') {
      results.push(JSON.parse(String(e.init?.body ?? '{}')))
      return { value: { ok: true, status: 200, headers: {}, text: '{"ok":true}' } }
    }
    return { value: { ok: false, status: 404, headers: {}, text: '{}' } }
  })
  http(on)
  // The engine beneath: it would deliver the report to the main chat; every report must come back consumed.
  let engineSaw = 0
  on('agent.report', (_$, e) => { engineSaw++; return { text: e.text } })
  await start($)
  await $.turn.start({ turnId: 'turn-bridge-late', text: 'Build it in a worker.' })
  await b.clock.advance(10)
  // The worker starts its build in the background and ends its turn waiting on it.
  await $.tool.call({ tool: 'Bash', command: './gradlew bundleRelease', description: 'Build', run_in_background: true, agentId: 'worker-1' } as never)
  await $.turn.complete({ turnId: 'w-1', answer: 'Waiting on that background check.', reason: 'answer', durationMs: 26000, isAborted: false, agentId: 'worker-1' })
  const report = (text: string) => $.agent.report({ agentId: 'worker-1', subagentType: 'ripple:auto', provider: { plugin: 'ripple', tier: 'user' }, status: 'completed', text } as never)
  expect(await report('Waiting on that background check.')).toEqual({ consumed: 'ripple-worker-bridge' })
  // Posted as interim: the router keeps it on the running job, settling nothing (red-team 2026-12-11).
  expect(results).toHaveLength(1)
  expect(results[0]).toMatchObject({ jobId, session: 'session-test', text: 'Waiting on that background check.', agentId: 'worker-1', interim: true })
  results.length = 0
  expect(engineSaw).toBe(0)
  // Its wait is progress to the router: the mark moves each minute while the build runs, with no tool call.
  const mark = () => polls.at(-1)?.get('progress') ?? ''
  await b.clock.advance(1100)
  const first = mark()
  expect(first).toMatch(new RegExp(`^${jobId}:\\d+$`))
  await b.clock.advance(61_000)
  const second = mark()
  expect(second).not.toBe(first)
  expect(polls.at(-1)?.get('active')).toBe(jobId)
  // The build ends (the engine tells the worker), the worker wakes and reports: that is the result.
  await $.session.append({ message: { type: 'user', role: 'user', isMeta: true, content: [{ type: 'text', text: NOTICE('b-build', 'completed', 'Build finished') }] }, door: 'delivery', origin: { kind: 'task-notification' }, uuid: 'u-build', agentId: 'worker-1' } as never)
  // Nothing of its own runs now: no more wait progress (the router's stall rule holds again).
  await b.clock.advance(1100)
  const stalledMark = mark()
  await b.clock.advance(61_000)
  expect(mark()).toBe(stalledMark)
  expect(await report('APK and AAB built: out/app.apk, out/app.aab')).toEqual({ consumed: 'ripple-worker-bridge' })
  expect(results).toHaveLength(1)
  expect(results[0]).toMatchObject({ jobId, session: 'session-test', ok: true, status: 'completed', text: 'APK and AAB built: out/app.apk, out/app.aab', agentId: 'worker-1' })
  expect(results[0]!.followUp).toBeUndefined()
  expect(results[0]!.interim).toBeUndefined()
  // It reports once more later (resumed, or woken again): the router hears it as a later report of the job,
  // numbered so a retried POST is told once.
  expect(await report('Also signed the AAB.')).toEqual({ consumed: 'ripple-worker-bridge' })
  expect(results).toHaveLength(2)
  expect(results[1]).toMatchObject({ jobId, session: 'session-test', text: 'Also signed the AAB.', agentId: 'worker-1', followUp: 1 })
  expect(await report('And uploaded it.')).toEqual({ consumed: 'ripple-worker-bridge' })
  expect(results[2]).toMatchObject({ jobId, text: 'And uploaded it.', followUp: 2 })
  // Another agent's report is the engine's as ever.
  expect(await $.agent.report({ agentId: 'other', subagentType: 'Explore', provider: { plugin: 'engine', tier: 'core' }, status: 'completed', text: 'Normal.' } as never)).toEqual({ text: 'Normal.' })
})

/** A bridged worker (worker-1, job `jobId`) whose router answers `/result` with `resultStatus(body)`. */
function bridgedWorkerRig($: Engine, on: On, jobId: string, resultStatus: (body: Record<string, unknown>) => number = () => 200) {
  const b = boundaries(on, { agentAuto: 'auto' })
  on('agent.spawn', (_$, e) => ({ result: { agentId: 'worker-1' }, model: e.model ?? 'sonnet', agentId: 'worker-1' }) as never)
  on('tool.call', (_$, e) => e.tool === 'Bash' ? { result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b-build' } } : { result: {} } as never)
  let offered = true
  const polls: URLSearchParams[] = []
  const results: Record<string, unknown>[] = []
  on('http.fetch', { url: /\/api\/mod\/worker-jobs/ }, (_$, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/mod/worker-jobs') {
      polls.push(url.searchParams)
      const jobs = offered ? [{ jobId, session: 'session-test', description: 'Build APK', task: 'Build the APK.', tier: 'standard' }] : []
      offered = false
      return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ jobs, cancelled: [] }) } }
    }
    if (url.pathname === '/api/mod/worker-jobs/claim') return { value: { ok: true, status: 200, headers: {}, text: '{"status":"claimed"}' } }
    if (url.pathname === '/api/mod/worker-jobs/result') {
      const body = JSON.parse(String(e.init?.body ?? '{}')) as Record<string, unknown>
      results.push(body)
      const status = resultStatus(body)
      return { value: { ok: status === 200, status, headers: {}, text: '{}' } }
    }
    return { value: { ok: false, status: 404, headers: {}, text: '{}' } }
  })
  http(on)
  on('agent.report', (_$, e) => ({ text: e.text }))
  const report = (text: string) => $.agent.report({ agentId: 'worker-1', subagentType: 'ripple:auto', provider: { plugin: 'ripple', tier: 'user' }, status: 'completed', text } as never)
  return { b, polls, results, report }
}

test('worker bridge: a later report the router refuses (409: it no longer knows the job) is not consumed, so it reaches the chat (red-team 2026-12-11)', async ($, on) => {
  const jobId = 'wk_1111111111111111'
  const { b, results, report } = bridgedWorkerRig($, on, jobId, body => body.followUp !== undefined ? 409 : 200)
  await start($)
  await $.turn.start({ turnId: 'turn-409', text: 'Build it in a worker.' })
  await b.clock.advance(1100)
  expect(await report('APK built.')).toEqual({ consumed: 'ripple-worker-bridge' })
  expect(results).toHaveLength(1)
  expect(await report('Also signed.')).toEqual({ text: 'Also signed.' })
  expect(results[1]).toMatchObject({ followUp: 1 })
  // Forgotten now: the next one is the engine's at once.
  expect(await report('And uploaded.')).toEqual({ text: 'And uploaded.' })
  expect(results).toHaveLength(2)
})

test('worker bridge: a wait on the worker\'s own background command counts as progress for at most 2 hours (red-team 2026-12-11)', { timeoutMs: 60_000 }, async ($, on) => {
  const jobId = 'wk_2222222222222222'
  const { b, polls, report } = bridgedWorkerRig($, on, jobId)
  await start($)
  await $.turn.start({ turnId: 'turn-cap', text: 'Build it in a worker.' })
  await b.clock.advance(1100)
  await $.tool.call({ tool: 'Bash', command: './gradlew bundleRelease', description: 'Build', run_in_background: true, agentId: 'worker-1' } as never)
  await $.turn.complete({ turnId: 'w-1', answer: 'Waiting.', reason: 'answer', durationMs: 26000, isAborted: false, agentId: 'worker-1' })
  expect(await report('Waiting.')).toEqual({ consumed: 'ripple-worker-bridge' })
  const mark = () => Number((polls.at(-1)?.get('progress') ?? '').split(':')[1])
  // The build "runs" for ever (its end notification missed): the mark grows each minute up to 120 waits.
  for (let i = 0; i < 125; i++) await b.clock.advance(61_000)
  const capped = mark()
  expect(capped).toBeGreaterThanOrEqual(120)
  expect(capped).toBeLessThanOrEqual(121)
  await b.clock.advance(61_000)
  await b.clock.advance(61_000)
  expect(mark()).toBe(capped)
  // Its own report still ends it as the job's result.
  await $.session.append({ message: { type: 'user', role: 'user', isMeta: true, content: [{ type: 'text', text: NOTICE('b-build', 'completed', 'Build finished') }] }, door: 'delivery', origin: { kind: 'task-notification' }, uuid: 'u-build-cap', agentId: 'worker-1' } as never)
  expect(await report('Built.')).toEqual({ consumed: 'ripple-worker-bridge' })
})

test('worker bridge: a later report waits while the job\'s own report or an earlier later report is still queued, and the router hears them in order (red-team round 2, 2026-12-11)', async ($, on) => {
  const jobId = 'wk_3333333333333333'
  let down = true
  let blockTwo = true
  const { b, results, report } = bridgedWorkerRig($, on, jobId, body => (down || (body.followUp === 2 && blockTwo)) ? 503 : 200)
  await start($)
  await $.turn.start({ turnId: 'turn-order', text: 'Build it in a worker.' })
  await b.clock.advance(1100)
  const order = () => results.map(body => body.followUp === undefined ? 'own' : String(body.followUp))
  // The router is unreachable: the job's own report is queued, and a later report does not go before it.
  expect(await report('APK built.')).toEqual({ consumed: 'ripple-worker-bridge' })
  expect(await report('Also signed.')).toEqual({ consumed: 'ripple-worker-bridge' })
  expect(order()).toEqual(['own'])
  down = false
  await b.clock.advance(5_000)
  expect(order()).toEqual(['own', 'own', '1'])
  // A later report the router did not take yet holds back the next one.
  expect(await report('Also uploaded.')).toEqual({ consumed: 'ripple-worker-bridge' })
  expect(await report('And announced.')).toEqual({ consumed: 'ripple-worker-bridge' })
  expect(order()).toEqual(['own', 'own', '1', '2'])
  blockTwo = false
  await b.clock.advance(5_000)
  expect(order()).toEqual(['own', 'own', '1', '2', '2', '3'])
})

test('worker bridge: each interim report is numbered, rising per job, so the router keeps the newest (red-team round 2, 2026-12-11)', async ($, on) => {
  const jobId = 'wk_4444444444444444'
  const { b, results, report } = bridgedWorkerRig($, on, jobId)
  await start($)
  await $.turn.start({ turnId: 'turn-seq', text: 'Build it in a worker.' })
  await b.clock.advance(1100)
  await $.tool.call({ tool: 'Bash', command: './gradlew bundleRelease', description: 'Build', run_in_background: true, agentId: 'worker-1' } as never)
  await $.turn.complete({ turnId: 'w-1', answer: 'Waiting.', reason: 'answer', durationMs: 26000, isAborted: false, agentId: 'worker-1' })
  expect(await report('Waiting on the build.')).toEqual({ consumed: 'ripple-worker-bridge' })
  expect(await report('Still waiting on the build.')).toEqual({ consumed: 'ripple-worker-bridge' })
  expect(results.map(body => [body.interim, body.interimSeq, body.text])).toEqual([
    [true, 1, 'Waiting on the build.'],
    [true, 2, 'Still waiting on the build.'],
  ])
})

test('worker bridge: a wait tick counts only when the worker made no tool call since the previous tick, so work with a command running beside does not use up the 2-hour allowance (red-team round 2, 2026-12-11)', { timeoutMs: 120_000 }, async ($, on) => {
  const jobId = 'wk_5555555555555555'
  const { b, polls, report } = bridgedWorkerRig($, on, jobId)
  await start($)
  await $.turn.start({ turnId: 'turn-active', text: 'Build it in a worker.' })
  await b.clock.advance(1100)
  await $.tool.call({ tool: 'Bash', command: './gradlew bundleRelease', description: 'Build', run_in_background: true, agentId: 'worker-1' } as never)
  await $.turn.complete({ turnId: 'w-1', answer: 'Waiting.', reason: 'answer', durationMs: 26000, isAborted: false, agentId: 'worker-1' })
  expect(await report('Waiting.')).toEqual({ consumed: 'ripple-worker-bridge' })
  const mark = () => Number((polls.at(-1)?.get('progress') ?? '').split(':')[1])
  // It works a long while (a tool call every minute) with its build still running: its calls are the progress.
  for (let i = 0; i < 130; i++) {
    await $.tool.call({ tool: 'Read', file_path: `/work/${i}.txt`, agentId: 'worker-1' } as never)
    await b.clock.advance(61_000)
  }
  const worked = mark()
  // Then it only waits: each quiet minute counts, up to 2 hours, none of it spent above.
  for (let i = 0; i < 110; i++) await b.clock.advance(61_000)
  expect(mark() - worked).toBeGreaterThanOrEqual(100)
})

test('worker bridge: denied spawn posts denied outcome and cancelled job stops worker and consumes report silently', async ($, on) => {
  const b = boundaries(on, { agentAuto: 'auto' })
  on('agent.spawn', (_$, e) => ({ result: { agentId: 'worker-1' }, model: e.model ?? 'sonnet', agentId: 'worker-1' }) as never)
  const stopped: string[] = []
  on('tool.call', { tool: 'TaskStop' }, (_$, e) => {
    const id = (e as { task_id?: unknown }).task_id
    if (typeof id === 'string') stopped.push(id)
    return { result: { task_id: String(id ?? ''), message: 'stopped', task_type: 'agent' } }
  })
  const denyJob = 'wk_aaaaaaaaaaaaaaaa'
  const cancelJob = 'wk_bbbbbbbbbbbbbbbb'
  let pollCount = 0
  const results: Record<string, unknown>[] = []
  on('http.fetch', { url: /\/api\/mod\/worker-jobs/ }, (_$, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/mod/worker-jobs') {
      pollCount++
      if (pollCount === 1) {
        return {
          value: {
            ok: true, status: 200, headers: {},
            text: JSON.stringify({
              jobs: [
                // Explicit model without Model reason -> denied by requestPick!
                { jobId: denyJob, session: 'session-test', description: 'Unreasoned model', task: 'Do work', model: 'gpt-6-1-sol' },
                { jobId: cancelJob, session: 'session-test', description: 'Will cancel', task: 'Run long check', tier: 'light' },
              ],
              cancelled: [],
            }),
          },
        }
      }
      return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ jobs: [], cancelled: [cancelJob] }) } }
    }
    if (url.pathname === '/api/mod/worker-jobs/claim') return { value: { ok: true, status: 200, headers: {}, text: '{"status":"claimed"}' } }
    if (url.pathname === '/api/mod/worker-jobs/result') {
      results.push(JSON.parse(String(e.init?.body ?? '{}')))
      return { value: { ok: true, status: 200, headers: {}, text: '{"ok":true}' } }
    }
    return { value: { ok: false, status: 404, headers: {}, text: '{}' } }
  })
  http(on)
  on('agent.report', (_$, e) => ({ text: e.text }))
  await start($)
  await $.turn.start({ turnId: 'turn-bridge-2', text: 'Delegate two tasks.' })
  await b.clock.advance(10)
  expect(results).toHaveLength(1)
  expect(results[0]).toMatchObject({ jobId: denyJob, ok: false, status: 'denied' })

  // Next poll marks cancelJob cancelled and stops the running subagent via TaskStop.
  await b.clock.advance(1100)
  expect(stopped).toEqual(['worker-1'])
  const afterCancel = await $.agent.report({
    agentId: 'worker-1',
    subagentType: 'ripple:auto',
    provider: { plugin: 'ripple', tier: 'user' },
    status: 'completed',
    text: 'Late result after cancel.',
  } as never)
  expect(afterCancel).toEqual({ consumed: 'ripple-worker-bridge' })
  // Cancelled job does not post a late result back to the router.
  expect(results).toHaveLength(1)
})

test('worker bridge: transient poll failure retries within 2s and resets immediately on turn.start', async ($, on) => {
  const b = boundaries(on, { agentAuto: 'auto' })
  let polls = 0
  on('http.fetch', { url: /\/api\/mod\/worker-jobs/ }, (_$, e) => {
    const url = new URL(e.url)
    if (url.pathname === '/api/mod/worker-jobs') {
      polls++
      if (polls === 1) return { value: { ok: false, status: 502, headers: {}, text: 'restarting' } }
      return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ jobs: [], cancelled: [] }) } }
    }
    return { value: { ok: false, status: 404, headers: {}, text: '{}' } }
  })
  http(on)
  await start($)
  await $.turn.start({ turnId: 'turn-retry-1', text: 'First turn during restart.' })
  await b.clock.advance(10)
  expect(polls).toBe(1)
  // After 1s still backing off; by the next tick past 2s retries cleanly (well inside router's noModGraceMs).
  await b.clock.advance(1100)
  expect(polls).toBe(1)
  await b.clock.advance(2000)
  expect(polls).toBe(2)

  // A new turn clears any pending backoff immediately.
  polls = 0
  await $.turn.complete({ turnId: 'turn-retry-1', answer: 'ok', reason: 'answer', durationMs: 100, isAborted: false })
  await $.turn.start({ turnId: 'turn-retry-2', text: 'Fails once.' })
  await b.clock.advance(10)
  expect(polls).toBe(1)
  await $.turn.complete({ turnId: 'turn-retry-2', answer: 'ok', reason: 'answer', durationMs: 100, isAborted: false })
  await $.turn.start({ turnId: 'turn-retry-3', text: 'Immediate retry.' })
  await b.clock.advance(10)
  expect(polls).toBe(2)
})
// A message typed while an Antigravity agent turn runs: the router is told to open a steer point (ARCHITECTURE §4d-iii "Steering").
test('a message typed mid-turn on an Antigravity agent signals the router without its words; a stop says so; the steer tool does nothing', async ($, on) => {
  const b = boundaries(on)
  on('session.stop', ($, e) => ({ isTurnRunning: e.isTurnRunning }))
  const signals: unknown[] = []
  on('http.fetch', { url: /\/api\/agy-steer$/ }, ($, e) => {
    signals.push(JSON.parse(String(e.init?.body)))
    return { value: { ok: true, status: 200, headers: {}, text: '{"ok":true,"heard":true}' } }
  })
  http(on)
  await start($)
  expect(b.tools).toEqual([expect.objectContaining({ name: 'agy_steer_point', isDeferred: true, isReadOnly: true })])
  b.setModel('agy-gemini-4-hydrogen')
  await submit($, 'also check b', 'turn-7')
  await b.clock.advance(10)
  expect(signals).toEqual([{ session: 'session-test', turnId: 'turn-7' }])
  // A queued Enter gets the same next tool boundary as on Claude. No new turn, command or other model.
  await submit($, 'a new turn')
  await $.prompt.submit({ text: 'later', origin: { kind: 'composer' }, wait: true, turnId: 'turn-7' })
  await b.clock.advance(10)
  expect(signals).toEqual(Array(2).fill({ session: 'session-test', turnId: 'turn-7' }))
  await submit($, '/compact', 'turn-7')
  b.setModel('claude-opus-5-5')
  await submit($, 'also check c', 'turn-7')
  await b.clock.advance(10)
  expect(signals).toHaveLength(2)
  expect(b.submitted).toContain('also check b')
  // Esc on an Antigravity agent turn: the router lets a turn held for "send now" go.
  b.setModel('agy-gemini-4-hydrogen')
  await $.session.stop({ isTurnRunning: true })
  await b.clock.advance(10)
  expect(signals.at(-1)).toEqual({ session: 'session-test', stop: true })
  const result = await $.tool.call({ tool: 'mcp__ripple__agy_steer_point', tool_use_id: 'toolu_agys_1' } as unknown as ToolCallInput)
  expect(result).toMatchObject({ result: 'ok' })
})
// The steer tool is offered to an Antigravity agent's main loop alone; another model never sees it, and its call is refused.
test('the steer tool is listed and callable only on an Antigravity agent model, never for a worker or another model', async ($, on) => {
  const b = boundaries(on)
  await start($)
  const offer = (input: Record<string, unknown>) => $.tool.offer({ tool: 'mcp__ripple__agy_steer_point', provider: { kind: 'plugin', name: 'ripple' }, ...input } as never)
  b.setModel('claude-opus-5-5')
  expect(await offer({ for: 'list' })).toMatchObject({ isOffered: false, breakPromptCache: true })
  expect(await offer({ for: 'call' })).toMatchObject({ isOffered: false })
  expect(await $.tool.call({ tool: 'mcp__ripple__agy_steer_point', tool_use_id: 'toolu_x' } as unknown as ToolCallInput)).toMatchObject({ deny: expect.stringContaining('internal') })
  b.setModel('gpt-6.1-sol')
  expect(await offer({ for: 'list' })).toMatchObject({ isOffered: false })
  b.setModel('agy-gemini-4-hydrogen')
  expect(await offer({ for: 'list' })).toMatchObject({ isOffered: true })
  expect(await offer({ for: 'call' })).toMatchObject({ isOffered: true })
  expect(await offer({ for: 'list', agentId: 'worker-1', subagentType: 'Explore' })).toMatchObject({ isOffered: false })
})
// The router asks the person on Claude Code's cards for an Antigravity agent turn only where their mode asks first.
test('an Antigravity agent step reports its turn with the permission mode; repeated linked steps and workers do not', async ($, on) => {
  boundaries(on)
  let mode: unknown = 'default'
  on('state.get', { plugin: 'engine', key: 'mode' }, () => ({ value: { value: mode, version: 1 } }))
  const reported: unknown[] = []
  let down = false
  on('http.fetch', { url: /\/api\/agy-permission-mode$/ }, ($, e) => {
    reported.push({ method: e.init?.method, body: JSON.parse(String(e.init?.body)) })
    if (down) return { deny: 'connection refused' }
    return { value: { ok: true, status: 200, headers: {}, text: '{"ok":true}' } }
  })
  http(on)
  const steps = stepStub(on)
  await start($)
  await step($, 'agy-gemini-4-hydrogen')
  expect(reported).toEqual([{ method: 'POST', body: { session: 'session-test', mode: 'default', turnId: 'turn-1' } }])
  mode = 'acceptEdits'
  await step($, 'agy-gemini-4-hydrogen')
  await step($, 'claude-opus-5-5')
  await step($, 'agy-gemini-4-hydrogen', 'medium', 'worker-1')
  expect(reported).toHaveLength(2)
  expect(reported[1]).toEqual({ method: 'POST', body: { session: 'session-test', mode: 'acceptEdits', turnId: 'turn-1' } })
  // A missing mode still identifies the turn; a router outage never blocks the step.
  mode = undefined
  await step($, 'agy-gemini-4-hydrogen')
  expect(reported[2]).toEqual({ method: 'POST', body: { session: 'session-test', turnId: 'turn-1' } })
  mode = 'default'
  down = true
  const result = await step($, 'agy-gemini-4-hydrogen')
  expect(reported).toHaveLength(4)
  expect(result).toMatchObject({ answer: 'ok' })
  expect(steps.map(s => s.model)).toEqual(['agy-gemini-4-hydrogen', 'agy-gemini-4-hydrogen', 'claude-opus-5-5', 'agy-gemini-4-hydrogen', 'agy-gemini-4-hydrogen', 'agy-gemini-4-hydrogen'])
})

test('the Compact icon restores a Gemini chat, not the last chat, and remembers only applied main compactions', async ($, on) => {
  let chat = 'gemini-a'
  const b = boundaries(on, { compactModel: 'session' }, { sessionId: () => chat })
  b.setModel('agy-gemini-4-neon')
  http(on)
  on('session.compact', () => ({ messages: MESSAGES }))
  const resume = async (id: string) => {
    chat = id
    await $.classic.SessionStart({ source: 'resume', session_id: id, seconds_since_last_response: 30, prompt_cache_likely_expired: false, model: 'agy-gemini-4-neon' })
  }
  const label = async () => {
    const ui = await band($, 'desktop')
    const box = await ui.find({ key: 'pic-compact' })
    const alt = (box?.children[0] as { props?: { alt?: unknown } } | undefined)?.props?.alt
    await ui.unmount()
    return alt
  }
  await start($)
  await $.session.compact({ trigger: 'manual', messages: MESSAGES })
  expect(await label()).toBe('Compact 1')
  await resume('gemini-b')
  expect(await label()).toBe('Compact')
  await $.session.compact({ trigger: 'manual', messages: MESSAGES })
  await $.session.compact({ trigger: 'manual', messages: MESSAGES })
  await $.session.compact({ trigger: 'precompute', messages: MESSAGES })
  await $.session.compact({ trigger: 'auto', messages: MESSAGES, agentId: 'worker' })
  await resume('gemini-a')
  expect(await label()).toBe('Compact 1')
  await resume('gemini-b')
  expect(await label()).toBe('Compact 2')
})

test('the Compact icon backfills old main boundaries once, including a compaction during restore', async ($, on) => {
  const b = boundaries(on, { compactModel: 'session' })
  http(on)
  const path = '/test/session-test.jsonl'
  const row = { type: 'system', subtype: 'compact_boundary', uuid: 'a' }
  const text = [row, row, { ...row, uuid: 'b' }, { ...row, uuid: 'side', isSidechain: true },
    { ...row, uuid: 'worker', agentId: 'other' }, { ...row, uuid: 'micro', subtype: 'microcompact_boundary' },
    { type: 'user', message: { content: JSON.stringify(row) } }].map(r => JSON.stringify(r)).join('\n')
  b.files.set(path, text)
  on('session.info', () => ({ value: { transcriptPath: path } }))
  on('fs.stat', () => ({ value: { kind: 'file', size: text.length, mtimeMs: NOW, isLink: false } }))
  on('session.compact', () => ({ messages: MESSAGES }))
  await start($)
  await $.session.compact({ trigger: 'manual', messages: MESSAGES })
  await b.clock.advance(2)
  expect(b.saved.get('compactions:session-test')).toBe(3)
  b.files.delete(path)
  await $.classic.SessionStart({ source: 'resume', session_id: 'session-test' })
  const ui = await band($, 'desktop')
  const box = await ui.find({ key: 'pic-compact' })
  expect((box?.children[0] as { props: { alt: string } }).props.alt).toBe('Compact 3')
  await ui.unmount()
})

test('a stale compaction finishing after a switch cannot change the resumed conversation', async ($, on) => {
  const b = boundaries(on, { compactModel: 'session' })
  http(on)
  b.saved.set('compactions:other', 4)
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  on('session.compact', async () => { await wait; return { messages: MESSAGES } })
  await start($)
  const pending = $.session.compact({ trigger: 'manual', messages: MESSAGES })
  await b.clock.settle()
  await $.classic.SessionStart({ source: 'resume', session_id: 'other' })
  release()
  await pending
  const ui = await band($, 'desktop')
  const box = await ui.find({ key: 'pic-compact' })
  expect((box?.children[0] as { props: { alt: string } }).props.alt).toBe('Compact 4')
  await ui.unmount()
  expect(b.saved.get('compactions:other')).toBe(4)
})

// SDK enqueue has no body and fires neither submit nor append. Only delivery fires those hooks.
function sdkQueue(on: On, miss = false) {
  const b = boundaries(on, {}, { env: APP_ENV })
  b.setModel('agy-gemini-4-neon')
  const path = '/test/session-test.jsonl'
  const row = (operation: string, extra = {}) => JSON.stringify({ type: 'queue-operation', operation, timestamp: new Date(NOW + 100).toISOString(), sessionId: 'session-test', ...extra }) + '\n'
  const add = (text: string) => b.files.set(path, (b.files.get(path) ?? '') + text)
  const signals: unknown[] = []
  on('session.info', () => ({ value: { transcriptPath: path } }))
  on('fs.stat', () => ({ value: { kind: 'file', size: b.files.get(path)?.length ?? 0, mtimeMs: NOW, isLink: false } }))
  on('session.stop', ($, e) => ({ isTurnRunning: e.isTurnRunning }))
  on('http.fetch', { url: /\/api\/agy-steer$/ }, ($, e) => {
    signals.push(JSON.parse(jsonBody(e.init?.body)))
    return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ heard: !miss || signals.length > 1 }) } }
  })
  http(on)
  return { b, row, add, signals }
}

test('SDK queue wakes the running agy turn once per batch before submit, not again on delivery', async ($, on) => {
  const { b, row, add, signals } = sdkQueue(on)
  await start($)
  add(row('enqueue')) // already on disk when this turn starts
  await $.turn.start({ turnId: 'turn-1', text: 'working' })
  const signal = { session: 'session-test', turnId: 'turn-1' }
  add(row('enqueue', { sessionId: 'other' }) + row('enqueue', { content: 'machine notice' }) + row('enqueue', { timestamp: new Date(NOW - 10).toISOString() }))
  // The engine includes the original text on removal, including for large pasted messages.
  add(row('enqueue') + row('remove', { content: 'x'.repeat(6000), reason: 'absorbed_mid_turn' }))
  add(row('enqueue') + row('remove') + row('enqueue').slice(0, 24))
  await b.clock.advance(1000)
  expect(signals).toEqual([])
  add(row('enqueue').slice(24) + row('enqueue'))
  await b.clock.advance(1100)
  expect(signals).toEqual([signal])
  for (const text of ['first', 'second']) await $.prompt.submit({ text, turnId: 'turn-1', wait: false, origin: { kind: 'sdk' } })
  await b.clock.advance(2000)
  expect(signals).toEqual([signal])
  add(row('remove', { content: 'first' }) + row('remove', { content: 'second' }) + row('enqueue'))
  await b.clock.advance(1000)
  expect(signals).toEqual([signal, signal])
  await complete($)
  add(row('enqueue'))
  await b.clock.advance(1500)
  expect(signals).toHaveLength(2)
})

test('SDK queue retries a missed lock and stops watching on Stop, conversation switch or another model', async ($, on) => {
  const { b, row, add, signals } = sdkQueue(on, true)
  await start($)
  await $.turn.start({ turnId: 'turn-1', text: 'working' })
  add(row('enqueue'))
  await b.clock.advance(3000)
  const signal = { session: 'session-test', turnId: 'turn-1' }
  expect(signals).toEqual([signal, signal])
  await $.session.stop({ isTurnRunning: true })
  add(row('enqueue'))
  await b.clock.advance(1200)
  expect(signals).toEqual([signal, signal, { ...signal, stop: true }])
  await $.turn.start({ turnId: 'turn-2', text: 'another' })
  add(row('enqueue', { timestamp: new Date(NOW + 5000).toISOString() }))
  await $.classic.SessionStart({ source: 'resume', session_id: 'other' })
  await b.clock.advance(1200)
  b.setModel('claude-opus-5-5')
  await $.turn.start({ turnId: 'turn-3', text: 'native' })
  add(row('enqueue', { timestamp: new Date(NOW + 6000).toISOString() }))
  await b.clock.advance(1200)
  expect(signals).toHaveLength(3)
})
