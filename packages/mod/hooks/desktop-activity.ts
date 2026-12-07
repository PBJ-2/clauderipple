// Live activity for the phone (activityV1): what this session's engine is doing now, pushed to the host
// (POST <router admin>/api/phone-activity → host /local/activity, remote/src/desktop-observation.ts).
//
// Engine events establish the truth: a step's request, its thinking/text/tool chunks, each tool call's start and end,
// the transcript's tool_result rows and the turn's end. The desktop spinner's own words (a `Spinner` render) only
// enrich the line while they belong to the phase they were drawn in. Nothing here changes what the engine streams,
// runs or records: the step's stream is observed as it passes (`observed`), every observer is synchronous and queues
// its work, and the network is only ever touched from a coalescing timer, never awaited by a hook.
//
// Pure of the engine: register.tsx supplies the transport (`ActivityTransport`) and calls the observers.

/** Pushes wait this long for company, so a burst of transitions leaves as one body. */
export const ACTIVITY_FLUSH_MS = 60
/** While a main turn runs, its status is sent again this often, so the host can tell a quiet tool from a gone mod. */
export const ACTIVITY_HEARTBEAT_MS = 5_000
/** After a failed push, the next one waits this long (404: a router or host that predates the route). */
export const ACTIVITY_RETRY_MS = 5_000
export const ACTIVITY_ABSENT_MS = 60_000
/** Calls kept (newest), and rows one push carries (the host's ACTIVITY_TOOLS_MAX). */
const ROWS_KEPT = 100
const PUSH_ROWS = 64
const NAMES_KEPT = 200
/** A call's arguments are buffered while they stream, up to this many characters, only to name a refused call. */
const INPUT_BUFFER = 16 * 1024
const INPUT_KEYS = 16
const INPUT_CHARS = 400
const CAPTION_CHARS = 200
/** Input fields that hold file bytes, edits or media: never sent. */
const HEAVY_KEYS: ReadonlySet<string> = new Set(['content', 'old_string', 'new_string', 'edits', 'new_source', 'data', 'base64', 'image', 'images', 'file_data', 'source', 'body', 'patch', 'diff'])

export type Phase = 'requesting' | 'thinking' | 'responding' | 'building' | 'tool' | 'idle'
export type ToolState = 'running' | 'done' | 'error' | 'interrupted'
export type SafeInput = Record<string, string | number | boolean>

export interface ActivityTransport {
  /** This computer's clock, in milliseconds (the host reads the same clock). */
  now(): Promise<number>
  /** Runs `fn` once after `ms` (the engine's clock). */
  after(ms: number, fn: () => Promise<void> | void): void
  /** The session as it is now: its CLI id and folder; null when this process should not report (not the Claude app's). */
  session(): Promise<{ id: string; cwd: string } | null>
  /** Sends one body; resolves with the HTTP status. */
  post(body: string): Promise<number>
  /** The mod's conversation generation (clear, resume and fork move it). */
  generation(): number
  /** An observation or push failed in a way the code did not expect (the debug log). */
  failed?(where: string, error: unknown): void
}

interface Row { id: string; name: string; scope: string; turnId?: string; state: ToolState; reason?: 'denied'; startedAt?: number; endedAt?: number; input?: SafeInput; version: number }
interface Main { turnId: string; startedAt: number; phase: Phase; phaseAt: number; tool?: { id: string; name: string; input?: SafeInput } }

/** A chunk of a step's stream, as far as this module reads one (TurnStepChunk). */
export type StepChunk = { kind: string; index?: number; id?: string; name?: string; json?: string }

/**
 * The step's stream, observed as it passes: every chunk yielded once, in order, then the same return value; `throw`
 * and `return` reach the stream beneath unchanged, so cancellation and errors behave as `yield* next(e)` would.
 * `see` runs for each chunk before it is handed on; it must not throw (anything it throws is swallowed).
 */
export function observed<T, R>(source: AsyncIterator<T, R, unknown> & AsyncIterable<T, R, unknown>, see: (chunk: T) => void): AsyncIterable<T, R, unknown> {
  const iterator: AsyncIterator<T, R, unknown> = {
    async next(...args: [] | [unknown]) {
      const step = await source.next(...args)
      if (!step.done) { try { see(step.value) } catch { /* observing never breaks the stream */ } }
      return step
    },
    ...(source.throw ? { throw: (error?: unknown) => source.throw!(error) } : {}),
    ...(source.return ? { return: (value?: R | PromiseLike<R>) => source.return!(value) } : {}),
  }
  return { [Symbol.asyncIterator]: () => iterator }
}

/** A call's input as it may travel: top-level scalars, strings cut, nothing that holds file bytes or edits. */
export function safeInput(input: unknown): SafeInput | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  const out: SafeInput = {}
  let kept = 0
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (kept >= INPUT_KEYS) break
    if (HEAVY_KEYS.has(key) || key.length > 64) continue
    if (typeof value === 'string') out[key] = value.length > INPUT_CHARS ? value.slice(0, INPUT_CHARS) : value
    else if (typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) out[key] = value
    else continue
    kept++
  }
  return out
}

/** The spinner's words without the engine's ellipsis (the phone adds its own). */
export function captionText(props: { word?: unknown; message?: unknown }): string | null {
  const raw = typeof props.message === 'string' && props.message.trim() ? props.message : typeof props.word === 'string' ? props.word : ''
  const text = raw.replace(/(?:…|\.\.\.)\s*$/, '').trim()
  return text ? text.slice(0, CAPTION_CHARS) : null
}

/** One id per mod instance: randomness, no dependency on the engine's crypto. */
export function producerId(random: () => number = Math.random): string {
  return `p${random().toString(36).slice(2, 10)}-${random().toString(36).slice(2, 10)}`
}

export class ActivityRecorder {
  private readonly t: ActivityTransport
  private readonly producer: string
  private chain: Promise<void> = Promise.resolve()
  private main: Main | null = null
  /** a turn's end not yet pushed (the host retires its status on it) */
  private ended: { turnId: string } | null = null
  private caption: { text: string; key: string } | null = null
  private readonly rows = new Map<string, Row>()
  private readonly sent = new Map<string, number>()
  private readonly names = new Map<string, string>()
  private readonly inputs = new Map<string, { id: string; json: string }>()
  private statusDirty = false
  private version = 0
  private seq = 0
  private flushing = false
  private flushQueued = false
  private heartbeatArmed = false
  private retryAt = 0
  private off = false
  private gap = false
  /** pushes the host took, for tests and diagnostics */
  pushed = 0

  constructor(t: ActivityTransport, producer: string) {
    this.t = t
    this.producer = producer
  }

  /** Runs one observation after the ones before it, with the clock read once; never throws to the caller. */
  private queue(op: (now: number) => void): void {
    if (this.off) return
    this.chain = this.chain.then(async () => { op(await this.t.now()) }).catch(error => { this.t.failed?.('activity', error) })
  }

  /** Settles when every observation queued so far has been applied (tests). */
  idle(): Promise<void> { return this.chain }

  turnStart(turnId: string, agentId?: string): void {
    if (agentId) return
    this.queue(now => {
      this.main = { turnId, startedAt: now, phase: 'requesting', phaseAt: now }
      this.caption = null
      this.markStatus()
    })
  }

  stepStart(turnId: string, agentId?: string): void {
    if (agentId) return
    this.queue(now => {
      const main = this.ensureMain(turnId, now)
      if (main.phase === 'requesting') return
      this.phase(main, 'requesting', now)
    })
  }

  /** One chunk of a step's response. Only a change of what the step does is a transition; text and thinking tokens are not. */
  chunk(turnId: string, step: number, agentId: string | undefined, chunk: StepChunk): void {
    if (this.off) return
    if (chunk.kind === 'tool' && typeof chunk.id === 'string' && typeof chunk.name === 'string') {
      const id = chunk.id, name = chunk.name
      this.names.set(id, name)
      if (this.names.size > NAMES_KEPT) this.names.delete(this.names.keys().next().value!)
      if (typeof chunk.index === 'number') {
        this.inputs.set(`${agentId ?? ''}:${step}:${chunk.index}`, { id, json: '' })
        if (this.inputs.size > 64) this.inputs.delete(this.inputs.keys().next().value!)
      }
      if (!agentId) this.queue(now => { const main = this.ensureMain(turnId, now); this.phase(main, 'building', now, { id, name }) })
      return
    }
    if (chunk.kind === 'input' && typeof chunk.index === 'number' && typeof chunk.json === 'string') {
      const buffer = this.inputs.get(`${agentId ?? ''}:${step}:${chunk.index}`)
      if (buffer && buffer.json.length + chunk.json.length <= INPUT_BUFFER) buffer.json += chunk.json
      return
    }
    if (agentId) return
    const next: Phase | null = chunk.kind === 'thinking' ? 'thinking' : chunk.kind === 'text' ? 'responding' : null
    if (!next || this.main?.turnId === turnId && this.main.phase === next) return
    this.queue(now => { const main = this.ensureMain(turnId, now); if (main.phase !== next) this.phase(main, next, now) })
  }

  toolStart(id: string, name: string, input: unknown, agentId?: string): void {
    const safe = safeInput(input)
    this.queue(now => {
      const scope = agentId ?? 'main'
      const turnId = agentId ? undefined : this.main?.turnId
      this.upsert({ id, name, scope, ...(turnId ? { turnId } : {}), state: 'running', startedAt: now, ...(safe ? { input: safe } : {}) })
      if (!agentId && this.main) this.phase(this.main, 'tool', now, { id, name, ...(safe ? { input: safe } : {}) })
    })
  }

  /** The call's end as `tool.call` saw it: `deny` refused, `error` the tool's own error, `threw` a failure or an abort. */
  toolEnd(id: string, name: string, outcome: 'done' | 'error' | 'deny' | 'threw', error?: unknown, agentId?: string): void {
    const aborted = outcome === 'threw' && /abort|interrupt|cancel/i.test(String((error as { name?: unknown })?.name ?? '') + ' ' + String((error as { message?: unknown })?.message ?? error ?? ''))
    this.queue(now => {
      const scope = agentId ?? 'main'
      const state: ToolState = outcome === 'done' ? 'done' : aborted ? 'interrupted' : 'error'
      this.upsert({ id, name, scope, state, ...(outcome === 'deny' ? { reason: 'denied' as const } : {}), endedAt: now })
      if (!agentId && this.main?.tool?.id === id) this.afterCall(this.main, now)
    })
  }

  /** A transcript row: a tool_result confirms a call's end; one with no call seen (a refusal before it ran) still makes a row. */
  appended(content: readonly unknown[], agentId?: string): void {
    const results = content.flatMap(block => {
      const b = block as { type?: unknown; tool_use_id?: unknown; is_error?: unknown }
      return b?.type === 'tool_result' && typeof b.tool_use_id === 'string' ? [{ id: b.tool_use_id, error: b.is_error === true }] : []
    })
    if (!results.length) return
    this.queue(now => {
      const scope = agentId ?? 'main'
      for (const result of results) {
        const row = this.rows.get(`${scope}\u0000${result.id}`)
        if (row && row.state !== 'running') continue
        const name = row?.name ?? this.names.get(result.id)
        if (!name) continue
        // No call seen: the engine refused it before it ran (a permission dialog, a hook).
        this.upsert({ id: result.id, name, scope, state: result.error ? 'error' : 'done', ...(!row && result.error ? { reason: 'denied' as const } : {}), endedAt: now, ...(!row && !agentId && this.main ? { turnId: this.main.turnId } : {}), ...(!row ? { input: this.parsedInput(result.id) } : {}) })
        if (!agentId && this.main?.tool?.id === result.id) this.afterCall(this.main, now)
      }
    })
  }

  turnComplete(turnId: string, aborted: boolean, agentId?: string): void {
    this.queue(now => {
      const scope = agentId ?? 'main'
      // A call still open when its turn ended by an abort was cut by it.
      if (aborted) for (const row of [...this.rows.values()]) {
        if (row.state === 'running' && row.scope === scope && (agentId || row.turnId === turnId)) this.upsert({ ...row, state: 'interrupted', endedAt: now })
      }
      if (agentId || this.main?.turnId !== turnId) return
      this.main = null
      this.caption = null
      this.ended = { turnId }
      this.markStatus()
    })
  }

  /** The desktop spinner's props as drawn: its words belong to the phase they were drawn in, and lapse with it. */
  spinner(props: { word?: unknown; message?: unknown }): void {
    const text = captionText(props)
    this.queue(() => {
      const main = this.main
      if (!main) return
      const next = text ? { text, key: this.phaseKey(main) } : null
      if (next?.text === this.caption?.text && next?.key === this.caption?.key) return
      this.caption = next
      this.markStatus()
    })
  }

  /** A drawn tool row: its flags may say an abort cut a call the engine reported as an error, or ended one still open. */
  toolRow(props: { tool_use_id?: unknown; isRunning?: unknown; isErrored?: unknown; isInterrupted?: unknown }): void {
    if (typeof props.tool_use_id !== 'string' || props.isRunning === true) return
    const id = props.tool_use_id
    const interrupted = props.isInterrupted === true, errored = props.isErrored === true
    if (!interrupted && !errored) return
    this.queue(now => {
      for (const row of this.rows.values()) {
        if (row.id !== id) continue
        if (interrupted && (row.state === 'running' || row.state === 'error')) this.upsert({ ...row, state: 'interrupted', endedAt: row.endedAt ?? now })
        else if (errored && row.state === 'running') this.upsert({ ...row, state: 'error', endedAt: now })
      }
    })
  }

  private ensureMain(turnId: string, now: number): Main {
    if (this.main?.turnId !== turnId) { this.main = { turnId, startedAt: now, phase: 'requesting', phaseAt: now }; this.caption = null; this.markStatus() }
    return this.main
  }

  private phaseKey(main: Main): string { return `${main.phase}:${main.tool?.id ?? ''}:${main.phaseAt}` }

  private phase(main: Main, phase: Phase, now: number, tool?: Main['tool']): void {
    main.phase = phase
    main.phaseAt = now
    if (tool) main.tool = tool; else delete main.tool
    this.markStatus()
  }

  /** The line names the newest call still running in the main loop; with none, the turn waits for its next request. */
  private afterCall(main: Main, now: number): void {
    const open = [...this.rows.values()].reverse().find(row => row.scope === 'main' && row.state === 'running' && row.turnId === main.turnId)
    if (open) this.phase(main, 'tool', now, { id: open.id, name: open.name, ...(open.input ? { input: open.input } : {}) })
    else this.phase(main, 'requesting', now)
  }

  private parsedInput(id: string): SafeInput {
    for (const buffer of this.inputs.values()) {
      if (buffer.id !== id) continue
      try { return safeInput(JSON.parse(buffer.json)) ?? {} } catch { return {} }
    }
    return {}
  }

  private upsert(next: Omit<Row, 'version'>): void {
    const key = `${next.scope}\u0000${next.id}`
    const old = this.rows.get(key)
    // Terminal wins here too: nothing reopens a call, and only an abort refines an error.
    if (old && old.state !== 'running' && !(next.state === 'interrupted' && old.state === 'error')) return
    const merged: Row = { ...old, ...next, ...(old?.startedAt !== undefined ? { startedAt: old.startedAt } : {}), ...(old?.input && !next.input ? { input: old.input } : {}), version: ++this.version }
    if (old?.reason && !next.reason) merged.reason = old.reason
    this.rows.delete(key)
    this.rows.set(key, merged)
    while (this.rows.size > ROWS_KEPT) {
      const oldest = this.rows.keys().next().value!
      // A row the host never got is lost: the push says so, and the transcript fills it in.
      if (this.sent.get(oldest) !== this.rows.get(oldest)!.version) this.gap = true
      this.rows.delete(oldest)
      this.sent.delete(oldest)
    }
    this.schedule()
  }

  private markStatus(): void {
    this.statusDirty = true
    this.schedule()
  }

  private schedule(): void {
    if (this.off) return
    if (this.flushing) { this.flushQueued = true; return }
    if (this.flushQueued) return
    this.flushQueued = true
    this.t.after(ACTIVITY_FLUSH_MS, () => this.flush().catch(error => { this.flushing = false; this.t.failed?.('activity push', error) }))
  }

  private armHeartbeat(): void {
    if (this.heartbeatArmed || !this.main || this.off) return
    this.heartbeatArmed = true
    this.t.after(ACTIVITY_HEARTBEAT_MS, () => {
      this.heartbeatArmed = false
      if (this.main) this.markStatus()
    })
  }

  /** Sends what changed since the last push the host took. One push at a time; what changes meanwhile goes next. */
  async flush(): Promise<void> {
    this.flushQueued = false
    if (this.flushing || this.off) return
    const now = await this.t.now()
    if (now < this.retryAt) { this.flushQueued = true; this.t.after(this.retryAt - now, () => this.flush()); return }
    const dirty = [...this.rows.entries()].filter(([key, row]) => this.sent.get(key) !== row.version)
    if (!this.statusDirty && !dirty.length) return
    this.flushing = true
    let again = false
    try {
      const session = await this.t.session()
      if (!session) { this.off = true; this.rows.clear(); this.sent.clear(); return }
      const rows = dirty.slice(-PUSH_ROWS)
      again = dirty.length > rows.length
      const statusSent = this.statusDirty
      this.statusDirty = false
      const status = this.main
        ? { turnId: this.main.turnId, phase: this.main.phase, startedAt: this.main.startedAt, phaseAt: this.main.phaseAt,
            ...(this.main.tool ? { tool: { id: this.main.tool.id, name: this.main.tool.name, ...(this.main.tool.input ? { input: this.main.tool.input } : {}) } } : {}),
            caption: this.caption && this.caption.key === this.phaseKey(this.main) ? this.caption.text : null }
        : this.ended ? { turnId: this.ended.turnId, phase: 'idle' as const, startedAt: now, phaseAt: now } : null
      const ended = this.ended
      const gap = this.gap
      const body = {
        v: 1, session: session.id, producer: this.producer, generation: this.t.generation(), seq: ++this.seq, sentAt: now,
        ...(session.cwd ? { cwd: session.cwd } : {}),
        ...(statusSent ? { status } : {}),
        ...(gap ? { gap: true as const } : {}),
        ...(rows.length ? { tools: rows.map(([, row]) => ({ id: row.id, name: row.name, scope: row.scope, ...(row.turnId ? { turnId: row.turnId } : {}), state: row.state, ...(row.reason ? { reason: row.reason } : {}), ...(row.startedAt !== undefined ? { startedAt: row.startedAt } : {}), ...(row.endedAt !== undefined ? { endedAt: row.endedAt } : {}), ...(row.input ? { input: row.input } : {}) })) } : {}),
      }
      let status_ = 0
      try { status_ = await this.t.post(JSON.stringify(body)) } catch { status_ = 0 }
      if (status_ === 200 || status_ === 409 || status_ === 400) {
        // 409: a newer producer is in force; 400: the host will never take this body. Either way it is not sent again.
        if (status_ === 200) this.pushed++
        for (const [key, row] of rows) this.sent.set(key, row.version)
        if (statusSent && ended === this.ended) this.ended = null
        if (gap) this.gap = false
        this.retryAt = 0
      } else {
        if (statusSent) this.statusDirty = true
        this.retryAt = now + (status_ === 404 ? ACTIVITY_ABSENT_MS : ACTIVITY_RETRY_MS)
        again = true
      }
    } finally {
      this.flushing = false
    }
    if (again || this.flushQueued) { this.flushQueued = false; this.schedule() }
    this.armHeartbeat()
  }
}
