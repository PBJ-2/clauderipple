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
export const ACTIVITY_FLUSH_MS = 50
/** While a main turn runs, its status is sent again this often, so the host can tell a quiet tool from a gone mod. */
export const ACTIVITY_HEARTBEAT_MS = 5_000
/** After a failed push, the next one waits this long (404: a router or host that predates the route). */
export const ACTIVITY_RETRY_MS = 5_000
export const ACTIVITY_ABSENT_MS = 60_000
/** After a router or host refused a field it does not know (400), pushes leave the newer optional fields out this long. */
export const ACTIVITY_COMPAT_MS = 10 * 60_000
/** Calls kept (newest), and rows one push carries (the host's ACTIVITY_TOOLS_MAX). */
const ROWS_KEPT = 100
const PUSH_ROWS = 64
/** One push's body stays under this many bytes (the router's and host's ACTIVITY_BODY_CAP is 64 KiB). */
export const PUSH_BYTES = 60 * 1024
const NAMES_KEPT = 200
/** Conversations (a generation under one CLI session id) remembered, so a row is never sent under a later one's id. */
const CONVERSATIONS_KEPT = 8
/** A call's arguments are buffered while they stream, up to this many characters, only to name a refused call. */
const INPUT_BUFFER = 16 * 1024
const INPUT_KEYS = 16
const INPUT_CHARS = 400
const CAPTION_CHARS = 200
/** Input fields that hold file bytes, edits or media: never sent. */
const HEAVY_KEYS: ReadonlySet<string> = new Set(['content', 'old_string', 'new_string', 'edits', 'new_source', 'data', 'base64', 'image', 'images', 'file_data', 'source', 'body', 'patch', 'diff'])

export type PostAnswer = { status: number; reset?: boolean; running?: number }
export type Phase = 'requesting' | 'thinking' | 'responding' | 'building' | 'tool' | 'idle'
export type ToolState = 'running' | 'done' | 'error' | 'interrupted'
export type SafeInput = Record<string, string | number | boolean>

export interface ActivityTransport {
  /** This computer's clock, in milliseconds (the host reads the same clock). */
  now(): Promise<number>
  /** Runs `fn` once after `ms` (the engine's clock). */
  after(ms: number, fn: () => Promise<void> | void): void
  /**
   * The session as it is now: its CLI id as `$.session.id()` answers (the id bound now: after a /clear, the new one) and
   * its folder; null when this process should not report (not the Claude app's). Called as a hook fires.
   */
  session(): Promise<{ id: string; cwd: string } | null>
  /** Sends one body; resolves with the HTTP status and, on 200, whether the host holds nothing earlier of this producer
   * (`reset`: a restarted host), so the live rows it lost are sent again, and how many rows it holds as running for the
   * session (`running`; absent from an older host). */
  post(body: string): Promise<PostAnswer>
  /** The mod's conversation generation (clear, resume and fork move it). */
  generation(): number
  /** An observation or push failed in a way the code did not expect (the debug log). */
  failed?(where: string, error: unknown): void
}

/**
 * `conv`: the conversation the call was made in (see Conversation); it is pushed under that conversation's session id
 * and generation only.
 * `untimed`: the call has no run time (a permission ask held it, or it was refused): no start is sent for it.
 */
interface Row { id: string; name: string; scope: string; turnId?: string; state: ToolState; reason?: 'denied'; startedAt?: number; endedAt?: number; input?: SafeInput; version: number; conv: number; untimed?: true }
interface Main { turnId: string; conv: number; startedAt: number; phase: Phase; phaseAt: number; tool?: { id: string; name: string; input?: SafeInput } }
/**
 * A conversation: the mod's generation together with the CLI session id current when a hook of it fired. `id` is ''
 * when neither `$.session.id()` nor SessionStart named one: its work is dropped, never sent under another's id.
 */
type Conversation = { gen: number; id: string; cwd: string }
/** What a hook read of the session: the session, null (not the Claude app's), or undefined (the read failed). */
type SessionRead = { id: string; cwd: string } | null | undefined

/** A string's length in UTF-8 bytes (what the body cap counts). */
export function utf8Bytes(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) { bytes += 4; i++ }
    else bytes += 3
  }
  return bytes
}

/** A chunk of a step's stream, as far as this module reads one (TurnStepChunk). */
export type StepChunk = { kind: string; index?: number; id?: string; name?: string; json?: string; text?: string }
type LiveBlock = { turnId: string; step: number; index: number; kind: 'text' | 'thinking'; offset: number; text: string; startedAt: number }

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
  /** a turn's end not yet pushed (the host retires its status on it), in the conversation it ran in */
  private ended: { turnId: string; conv: number } | null = null
  private caption: { text: string; key: string } | null = null
  private readonly rows = new Map<string, Row>()
  // Only unsent main-loop words, in block order. The transcript is authoritative after a gap.
  private readonly live = new Map<number, LiveBlock[]>()
  private liveBlock: LiveBlock | undefined
  private liveCompatUntil = 0
  private readonly sent = new Map<string, number>()
  /** rows whose state the host last took was `running`: what its `running` count should match */
  private readonly sentRunning = new Set<string>()
  /** the last mismatch of `running` counts answered by sending the rows again (it is not answered twice in a row) */
  private resynced = ''
  /** until then, pushes leave out the optional fields an older router or host refuses (`untimed`) */
  private compatUntil = 0
  private readonly names = new Map<string, string>()
  private readonly inputs = new Map<string, { id: string; json: string }>()
  /** calls still open, by loop and id: their tool and input as sent, so a permission ask (which names no id) finds its call */
  private readonly calls = new Map<string, { name: string; input: string }>()
  /** a subagent's id → the Agent call that started it: its rows are scoped by that call, as the phone's worker views are */
  private readonly agentScopes = new Map<string, string>()
  /** the conversations work was filed under, numbered in the order they were first seen (oldest first) */
  private readonly conversations = new Map<number, Conversation>()
  private conversationCount = 0
  /** the id SessionStart named for a generation: only a fallback for a hook whose `$.session.id()` read failed */
  private readonly named = new Map<number, string>()
  private statusDirty = false
  private version = 0
  private seq = 0
  private flushing = false
  private flushQueued = false
  private heartbeatArmed = false
  private retryAt = 0
  private rowCap = PUSH_ROWS
  private off = false
  private gap = false
  /** pushes the host took, for tests and diagnostics */
  pushed = 0

  constructor(t: ActivityTransport, producer: string) {
    this.t = t
    this.producer = producer
  }

  /**
   * Runs one observation after the ones before it, with the clock read once; never throws to the caller. The
   * conversation it belongs to is read now, as the hook fires: the generation, and the CLI session id `$.session.id()`
   * answers now (the id SessionStart named may be the one a /clear or resume left), so work applied later is never
   * filed under the next one. `current` false: the observation only touches rows and a turn that already have their
   * conversation (it is given -1).
   */
  private queue(op: (now: number, conv: number) => void, current = true): void {
    if (this.off) return
    const gen = this.t.generation()
    const reading: Promise<SessionRead> | undefined = current ? this.t.session().catch(error => { this.t.failed?.('activity session', error); return undefined }) : undefined
    this.chain = this.chain.then(async () => {
      const now = await this.t.now()
      const conv = reading ? this.conversationAt(gen, await reading) : -1
      if (!this.off) op(now, conv)
    }).catch(error => { this.t.failed?.('activity', error) })
  }

  /** The conversation of a generation under the id read for it (SessionStart's id only when the read failed). */
  private conversationAt(gen: number, session: SessionRead): number {
    if (session === null) { this.stop(); return -1 }
    const id = session?.id || this.named.get(gen) || ''
    for (const [conv, known] of this.conversations) if (known.gen === gen && known.id === id) return conv
    const conv = this.conversationCount++
    this.conversations.set(conv, { gen, id, cwd: session?.cwd ?? '' })
    while (this.conversations.size > CONVERSATIONS_KEPT) this.conversations.delete(this.conversations.keys().next().value!)
    return conv
  }

  /** Not the Claude app's session: nothing is observed or sent. */
  private stop(): void {
    this.off = true
    this.rows.clear()
    this.live.clear()
    this.liveBlock = undefined
    this.sent.clear()
    this.sentRunning.clear()
    this.main = null
    this.ended = null
  }

  /**
   * A conversation began (SessionStart: clear, resume, fork) under `gen`, and the event named this CLI session id. It
   * is only a fallback: after a /clear in place or a resume it can name the conversation left behind (2026-12-07: every
   * row went to the superseded id while `$.session.id()` answered the current one), so a hook's own read wins.
   */
  conversation(gen: number, sessionId: string): void {
    if (this.off || !sessionId) return
    this.named.set(gen, sessionId)
    while (this.named.size > CONVERSATIONS_KEPT) this.named.delete(this.named.keys().next().value!)
  }

  /** A subagent started by an Agent call: its rows are scoped by that call's id. */
  agentSpawned(agentId: string | undefined, toolUseId: string | undefined): void {
    if (!agentId || !toolUseId || this.agentScopes.has(agentId)) return
    this.agentScopes.set(agentId, toolUseId)
    if (this.agentScopes.size > NAMES_KEPT) this.agentScopes.delete(this.agentScopes.keys().next().value!)
  }

  private scopeOf(agentId: string | undefined): string {
    return agentId ? this.agentScopes.get(agentId) ?? agentId : 'main'
  }

  /** Settles when every observation queued so far has been applied (tests). */
  idle(): Promise<void> { return this.chain }

  turnStart(turnId: string, agentId?: string): void {
    if (agentId) return
    this.queue((now, conv) => {
      this.main = { turnId, conv, startedAt: now, phase: 'requesting', phaseAt: now }
      this.caption = null
      this.markStatus()
    })
  }

  stepStart(turnId: string, agentId?: string): void {
    if (agentId) return
    this.queue((now, conv) => {
      const main = this.ensureMain(turnId, now, conv)
      if (now >= this.liveCompatUntil) this.liveCompatUntil = 0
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
      if (!agentId) this.queue((now, conv) => { const main = this.ensureMain(turnId, now, conv); this.phase(main, 'building', now, { id, name }) })
      return
    }
    if (chunk.kind === 'input' && typeof chunk.index === 'number' && typeof chunk.json === 'string') {
      const buffer = this.inputs.get(`${agentId ?? ''}:${step}:${chunk.index}`)
      if (buffer && buffer.json.length + chunk.json.length <= INPUT_BUFFER) buffer.json += chunk.json
      return
    }
    if (agentId) return
    const { kind, index, text } = chunk
    if ((kind === 'text' || kind === 'thinking') && typeof index === 'number' && text) {
      // Follow stepStart on the same chain; no engine reads or HTTP per token. Never look up a later conversation.
      this.chain = this.chain.then(() => {
        const main = this.main
        if (!main || main.turnId !== turnId || this.off || this.liveCompatUntil) return
        const blocks = this.live.get(main.conv) ?? []
        let block = this.liveBlock
        if (!block || block.turnId !== turnId || block.step !== step || block.index !== index || block.kind !== kind) {
          block = this.liveBlock = { turnId, step, index, kind, offset: 0, text: '', startedAt: main.phaseAt }
        }
        for (let pos = 0; pos < text.length;) {
          if (block.text.length === 8192) block = this.liveBlock = { ...block, offset: block.offset + block.text.length, text: '' }
          if (!block.text) {
            // Bound backpressure. Advance over discarded words; a receiver never joins text across a gap.
            if (blocks.length >= 16) { block.offset += text.length - pos; break }
            blocks.push(block)
            this.live.set(main.conv, blocks)
          }
          const part = text.slice(pos, pos + 8192 - block.text.length)
          block.text += part
          pos += part.length
        }
        this.schedule()
      }).catch(error => { this.t.failed?.('live activity', error) })
    }
    const next: Phase | null = chunk.kind === 'thinking' ? 'thinking' : chunk.kind === 'text' ? 'responding' : null
    if (!next || this.main?.turnId === turnId && this.main.phase === next) return
    this.queue((now, conv) => { const main = this.ensureMain(turnId, now, conv); if (main.phase !== next) this.phase(main, next, now) })
  }

  toolStart(id: string, name: string, input: unknown, agentId?: string): void {
    const safe = safeInput(input)
    if (!this.off) {
      this.calls.set(`${agentId ?? ''}\u0000${id}`, { name, input: JSON.stringify(input ?? null) })
      if (this.calls.size > NAMES_KEPT) this.calls.delete(this.calls.keys().next().value!)
    }
    this.queue((now, conv) => {
      const scope = this.scopeOf(agentId)
      const turnId = agentId ? undefined : this.main?.turnId
      this.upsert({ id, name, scope, ...(turnId ? { turnId } : {}), state: 'running', startedAt: now, ...(safe ? { input: safe } : {}) }, conv)
      if (!agentId && this.main) this.phase(this.main, 'tool', now, { id, name, ...(safe ? { input: safe } : {}) })
    })
  }

  /**
   * A permission ask was raised for a call (`classic.PermissionRequest`: the dialog, or the phone through the host).
   * While it waits on a person the call has no run time (`untimed`: the host drops the start it holds); its clock starts
   * again at `permissionAnswered`, so its duration is its run alone. The ask names no call id: it is the newest call
   * still open with this tool and input. Returns the call's key, for `permissionAnswered`.
   */
  permissionAsked(toolName: string, toolInput: unknown, agentId?: string): string | undefined {
    if (this.off) return undefined
    const input = JSON.stringify(toolInput ?? null)
    let found: string | undefined, named: string | undefined
    for (const [key, call] of this.calls) {
      if (call.name !== toolName || !key.startsWith(`${agentId ?? ''}\u0000`)) continue
      named = key
      if (call.input === input) found = key
    }
    // A hook may have rewritten the input it asks about: then the newest open call of that tool in the loop.
    found ??= named
    if (!found) return undefined
    const row = this.rowOfCall(found)
    this.queue(() => {
      const open = row()
      if (!open || open.state !== 'running' || open.untimed) return
      const { startedAt: _dropped, ...rest } = open
      this.rows.set(`${open.scope}\u0000${open.id}`, { ...rest, untimed: true, version: ++this.version })
      this.schedule()
    }, false)
    return found
  }

  /** The ask of `permissionAsked` was answered: if the call is still open, it runs from now. A refusal ends it untimed. */
  permissionAnswered(call: string | undefined): void {
    if (!call || this.off) return
    const row = this.rowOfCall(call)
    this.queue(now => {
      const open = row()
      if (!open || open.state !== 'running' || !open.untimed) return
      const { untimed: _cleared, ...rest } = open
      this.rows.set(`${open.scope}\u0000${open.id}`, { ...rest, startedAt: now, version: ++this.version })
      this.schedule()
    }, false)
  }

  /** The row of a call key (`<agentId>\0<id>`), read when the queued work runs. */
  private rowOfCall(call: string): () => Row | undefined {
    const split = call.indexOf('\u0000')
    const agentId = call.slice(0, split) || undefined, id = call.slice(split + 1)
    return () => this.rows.get(`${this.scopeOf(agentId)}\u0000${id}`)
  }

  /**
   * The call's end as `tool.call` saw it: `deny` refused, `error` the tool's own error, `threw` a failure or an abort.
   * A refused call never ran: it has no run time.
   */
  toolEnd(id: string, name: string, outcome: 'done' | 'error' | 'deny' | 'threw', error?: unknown, agentId?: string): void {
    const aborted = outcome === 'threw' && /abort|interrupt|cancel/i.test(String((error as { name?: unknown })?.name ?? '') + ' ' + String((error as { message?: unknown })?.message ?? error ?? ''))
    this.calls.delete(`${agentId ?? ''}\u0000${id}`)
    this.queue((now, conv) => {
      const scope = this.scopeOf(agentId)
      const state: ToolState = outcome === 'done' ? 'done' : aborted ? 'interrupted' : 'error'
      this.upsert({ id, name, scope, state, ...(outcome === 'deny' ? { reason: 'denied' as const, untimed: true as const } : {}), endedAt: now }, conv)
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
    this.queue((now, conv) => {
      const scope = this.scopeOf(agentId)
      for (const result of results) {
        const row = this.rows.get(`${scope}\u0000${result.id}`)
        if (row && row.state !== 'running') continue
        const name = row?.name ?? this.names.get(result.id)
        if (!name) continue
        // No call seen: the engine refused it before it ran (a permission dialog, a hook).
        this.upsert({ id: result.id, name, scope, state: result.error ? 'error' : 'done', ...(!row && result.error ? { reason: 'denied' as const, untimed: true as const } : {}), endedAt: now, ...(!row && !agentId && this.main ? { turnId: this.main.turnId } : {}), ...(!row ? { input: this.parsedInput(result.id) } : {}) }, conv)
        if (!agentId && this.main?.tool?.id === result.id) this.afterCall(this.main, now)
      }
    })
  }

  turnComplete(turnId: string, aborted: boolean, agentId?: string): void {
    this.queue((now, conv) => {
      const scope = this.scopeOf(agentId)
      // A call still open when its turn ended by an abort was cut by it.
      if (aborted) for (const row of [...this.rows.values()]) {
        if (row.state === 'running' && row.scope === scope && (agentId || row.turnId === turnId)) this.upsert({ ...row, state: 'interrupted', endedAt: now }, conv)
      }
      if (agentId || this.main?.turnId !== turnId) return
      const ended = this.main
      this.main = null
      this.caption = null
      this.ended = { turnId, conv: ended.conv }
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
    }, false)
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
        if (interrupted && (row.state === 'running' || row.state === 'error')) this.upsert({ ...row, state: 'interrupted', endedAt: row.endedAt ?? now }, row.conv)
        else if (errored && row.state === 'running') this.upsert({ ...row, state: 'error', endedAt: now }, row.conv)
      }
    }, false)
  }

  private ensureMain(turnId: string, now: number, conv: number): Main {
    if (this.main?.turnId !== turnId) { this.main = { turnId, conv, startedAt: now, phase: 'requesting', phaseAt: now }; this.caption = null; this.markStatus() }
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

  /** A row's newest state; it stays in the conversation it was first made in, whichever is current now. */
  private upsert(next: Omit<Row, 'version' | 'conv'> & { conv?: number }, conv: number): void {
    const key = `${next.scope}\u0000${next.id}`
    const old = this.rows.get(key)
    // Terminal wins here too: nothing reopens a call, and only an abort refines an error.
    if (old && old.state !== 'running' && !(next.state === 'interrupted' && old.state === 'error')) return
    const merged: Row = { ...old, ...next, ...(old?.startedAt !== undefined ? { startedAt: old.startedAt } : {}), ...(old?.input && !next.input ? { input: old.input } : {}), version: ++this.version, conv: old?.conv ?? next.conv ?? conv }
    if (old?.reason && !next.reason) merged.reason = old.reason
    if (merged.untimed) delete merged.startedAt
    this.rows.delete(key)
    this.rows.set(key, merged)
    while (this.rows.size > ROWS_KEPT) {
      const oldest = this.rows.keys().next().value!
      // A row the host never got is lost: the push says so, and the transcript fills it in.
      if (this.sent.get(oldest) !== this.rows.get(oldest)!.version) this.gap = true
      this.rows.delete(oldest)
      this.sent.delete(oldest)
      this.sentRunning.delete(oldest)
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

  /**
   * Sends what changed since the last push the host took. One push at a time; what changes meanwhile goes next. Each
   * push carries one conversation's rows and status under that conversation's own session id and generation, the
   * oldest conversation first; a conversation with no id (or forgotten) is dropped, never sent under another's.
   */
  async flush(): Promise<void> {
    this.flushQueued = false
    if (this.flushing || this.off) return
    const now = await this.t.now()
    if (now < this.retryAt) { this.flushQueued = true; this.t.after(this.retryAt - now, () => this.flush()); return }
    const dirty = [...this.rows.entries()].filter(([key, row]) => this.sent.get(key) !== row.version)
    const convs = new Set(dirty.map(([, row]) => row.conv))
    for (const conv of this.live.keys()) convs.add(conv)
    if (this.ended) convs.add(this.ended.conv)
    if (this.statusDirty && this.main) convs.add(this.main.conv)
    if (!convs.size) { this.statusDirty = false; return }
    const conv = Math.min(...convs)
    this.flushing = true
    let again = convs.size > 1
    try {
      const session = this.conversations.get(conv)
      again = await this.pushConversation(conv, session?.id ? session : undefined, dirty.filter(([, row]) => row.conv === conv), now) || again
    } finally {
      this.flushing = false
    }
    if (again || this.flushQueued) { this.flushQueued = false; this.schedule() }
    this.armHeartbeat()
  }

  /** One push of one conversation's work; true when more of it is left to send (or to send again). */
  private async pushConversation(conv: number, session: Conversation | undefined, mine: [string, Row][], now: number): Promise<boolean> {
    let again = false
    if (session === undefined) {
      // No id was read for it (or it was forgotten, past CONVERSATIONS_KEPT): its work is not another conversation's.
      for (const [key] of mine) { this.rows.delete(key); this.sent.delete(key); this.sentRunning.delete(key) }
      this.live.delete(conv)
      if (this.ended?.conv === conv) this.ended = null
      if (this.main?.conv === conv) this.statusDirty = false
      this.t.failed?.('activity', `conversation ${conv} has no session id; ${mine.length} rows dropped`)
      return false
    }
    const gen = session.gen
    const mainHere = this.statusDirty && this.main?.conv === conv ? this.main : null
    const ended = this.ended?.conv === conv ? this.ended : null
    const status = mainHere
      ? { turnId: mainHere.turnId, phase: mainHere.phase, startedAt: mainHere.startedAt, phaseAt: mainHere.phaseAt,
          ...(mainHere.tool ? { tool: { id: mainHere.tool.id, name: mainHere.tool.name, ...(mainHere.tool.input ? { input: mainHere.tool.input } : {}) } } : {}),
          caption: this.caption && this.caption.key === this.phaseKey(mainHere) ? this.caption.text : null }
      : ended ? { turnId: ended.turnId, phase: 'idle' as const, startedAt: now, phaseAt: now } : undefined
    const gap = this.gap
    const head = {
      v: 1, session: session.id, producer: this.producer, generation: gen, seq: this.seq + 1, sentAt: now,
      ...(session.cwd ? { cwd: session.cwd } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(gap ? { gap: true as const } : {}),
    }
    // Oldest first, as many as fit under the body cap and the host's row limit. A router or host that refused a newer
    // optional field (`untimed`, 400) is sent the rows without it for a while: an untimed call then keeps its first start.
    const compat = now < this.compatUntil
    let carriesNew = false
    let bytes = utf8Bytes(JSON.stringify(head)) + 16
    const rows: [string, Row, object][] = []
    for (const [key, row] of mine) {
      if (rows.length >= this.rowCap) break
      if (row.untimed && !compat) carriesNew = true
      const wire = { id: row.id, name: row.name, scope: row.scope, ...(row.turnId ? { turnId: row.turnId } : {}), state: row.state, ...(row.reason ? { reason: row.reason } : {}), ...(row.untimed && !compat ? { untimed: true } : {}), ...(row.startedAt !== undefined ? { startedAt: row.startedAt } : {}), ...(row.endedAt !== undefined ? { endedAt: row.endedAt } : {}), ...(row.input ? { input: row.input } : {}) }
      const size = utf8Bytes(JSON.stringify(wire)) + 1
      if (rows.length && bytes + size > PUSH_BYTES) break
      bytes += size
      rows.push([key, row, wire])
    }
    if (rows.length < mine.length) again = true
    // A fragment is expendable, unlike a tool row or turn end. Detach it before awaiting the POST;
    // the next fragment starts at its UTF-16 offset and cannot be mistaken for a prefix after a lost push.
    const live: LiveBlock[] = []
    const blocks = this.live.get(conv) ?? []
    for (const block of blocks) {
      const size = utf8Bytes(JSON.stringify(block)) + 1
      if (bytes + size + 16 > PUSH_BYTES) break
      bytes += size
      live.push({ ...block })
      block.offset += block.text.length
      block.text = ''
    }
    blocks.splice(0, live.length)
    if (!blocks.length) this.live.delete(conv); else again = true
    const body = { ...head, ...(rows.length ? { tools: rows.map(([, , wire]) => wire) } : {}), ...(live.length ? { live } : {}) }
    this.seq++
    if (mainHere) this.statusDirty = false
    let answer: PostAnswer = { status: 0 }
    try { answer = await this.t.post(JSON.stringify(body)) } catch { answer = { status: 0 } }
    // Only what this push carried is settled by its answer. The end it carried (or, when it carried a newer turn's
    // status, the earlier end that status supersedes: the host ends that turn on it) is the one pending when the push
    // was made; an end queued while it was in flight is a later one, and it goes in the next push.
    const taken = () => {
      for (const [key, row] of rows) {
        // A row evicted (or dropped with its conversation) while the push was in flight is not tracked again: the
        // late answer would put its key back for good, and the sets would grow past the rows kept.
        if (!this.rows.has(key)) continue
        this.sent.set(key, row.version)
        if (row.state === 'running') this.sentRunning.add(key); else this.sentRunning.delete(key)
      }
      if (ended && this.ended === ended) this.ended = null
      if (gap) this.gap = false
      this.retryAt = 0
    }
    if (answer.status === 200 || answer.status === 409) {
      // 409: a newer producer (or a later push of this one) is in force: this body is not sent again.
      if (answer.status === 200) this.pushed++
      taken()
      this.rowCap = PUSH_ROWS
      if (answer.status === 200 && answer.reset) {
        // The host holds nothing earlier of this producer (it restarted): every row it lost is sent again.
        for (const [key, row] of this.rows) if (row.conv === conv) this.sent.delete(key)
        again = true
      } else if (answer.status === 200 && typeof answer.running === 'number') {
        // The host holds fewer running calls than this mod has had taken (an answer lost on the way, a session it
        // dropped): the running ones are sent again. One resend per mismatch, so a host that keeps fewer never loops.
        const expected = [...this.sentRunning].filter(key => this.rows.get(key)?.conv === conv).length
        const mismatch = answer.running < expected ? `${conv}:${expected}:${answer.running}` : ''
        if (mismatch && mismatch !== this.resynced) {
          for (const [key, row] of this.rows) if (row.conv === conv && row.state === 'running') this.sent.delete(key)
          again = true
        }
        this.resynced = mismatch
      }
    } else if ((answer.status === 400 || answer.status === 413) && live.length) {
      // An older router or host has a strict allowlist. Restore the ordinary status/rows immediately.
      this.liveCompatUntil = now + ACTIVITY_COMPAT_MS
      this.live.clear()
      this.liveBlock = undefined
      if (mainHere) this.statusDirty = true
      again = true
    } else if (answer.status === 400 && carriesNew) {
      // A router or host from before `untimed` refuses it: the same rows go again without it, never dropped for it.
      if (mainHere) this.statusDirty = true
      this.compatUntil = now + ACTIVITY_COMPAT_MS
      again = true
    } else if (answer.status === 413 && rows.length > 1) {
      // Too large after all: the same rows go again in smaller pushes; none is dropped.
      if (mainHere) this.statusDirty = true
      this.rowCap = Math.max(1, Math.floor(rows.length / 2))
      again = true
    } else if (answer.status === 400 || answer.status === 413) {
      // The host will never take this body: it is dropped, and said so in the debug log.
      taken()
      this.t.failed?.('activity push', `host refused a push (${answer.status}): ${rows.length} rows${status !== undefined ? ' and the status' : ''} dropped`)
    } else {
      if (mainHere) this.statusDirty = true
      this.retryAt = now + (answer.status === 404 ? ACTIVITY_ABSENT_MS : ACTIVITY_RETRY_MS)
      again = true
    }
    return again
  }
}
