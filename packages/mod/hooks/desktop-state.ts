// The Claude app's own session directory, as its MCP tools answer it (phase-3 design §1, §3): what the sidebar shows
// for each Code session (title, mark, group, pin, archive) and the sidebar's sections. The app answers each read as a
// JSON text block, never as a typed value, and only its tool descriptions say what the JSON holds (the MCP declarations
// declare inputs only; their words are pinned in packages/remote/engine-contract.snapshot.json `mcp`). So every answer
// is checked here, field by field, before anything of it travels: a shape this module does not know is refused, never
// guessed at, and only the fields listed below ever leave the mod (no PR, link, pid, permission mode, branch or model).
//
// The reporter (AppStateReporter, below) carries it to the host: POST <router admin>/api/phone-appstate → host
// /local/appstate (remote/src/app-session-directory.ts). Every Claude app session's mod says which conversation it is
// (`hello`: its app session id, its CLI id now and its conversation generation) and asks for the reporter lease; the
// host grants one, and only the holder reads the directory (list_sessions, its own get_session, list_sections) and
// reports it. All of it runs from a timer, every read and post under a deadline: no hook waits on it. The hello and the
// reads are two lanes, each one step at a time: a slow read never holds the hello that keeps the lease.
//
// Pure of the engine: register.tsx makes the calls and hands the answers in.
import { utf8Bytes } from './desktop-activity'

/** The sidebar row's mark, as list_sessions' `state` names it; `unknown`: a mark this module does not know (a newer app). */
export type AppMark = 'needs_input' | 'failed' | 'working' | 'unread' | 'idle' | 'unknown'
const MARKS: ReadonlySet<string> = new Set(['needs_input', 'failed', 'working', 'unread', 'idle'])

/**
 * One Code session's row, as far as it may travel. Absent means the app did not say: `state` (the window could not
 * say, or archived), `group` (the window has not reported groups yet; `null` is ungrouped), `title`, `cwd`, `activityAt`.
 * `pinned` is never absent: the app omits it when it never recorded a pin, which it says to read as not pinned.
 */
export interface AppRow {
  id: string
  title?: string
  cwd?: string
  archived: boolean
  activityAt?: number
  state?: AppMark
  group?: { id: string; name: string } | null
  pinned: boolean
  nestedUnder?: string
  sideChat?: true
  running?: boolean
  live?: boolean
}

/** A sidebar section as list_sections names it; `kind` other than the four known reads `other`. */
export interface AppSection {
  id: string
  kind: 'pinned' | 'routines' | 'sessions' | 'manual' | 'other'
  name: string
  order: number
  collapsed?: boolean
  shown?: boolean
  count?: number
}

/**
 * Why a read gave nothing: `error` (the app answered with an error; a read to try again later), `unavailable` (no app
 * window to answer: list_sections fails then, which is unknown, not empty), `malformed` (no JSON text) and `shape`
 * (JSON of a shape this module does not know: an app that changed what it answers).
 */
export type ReadFailure = 'error' | 'unavailable' | 'malformed' | 'shape'
export type Read<T> = { ok: true; value: T } | { ok: false; reason: ReadFailure }

/** How many sessions one list read asks for (its default is 20). A list that comes back this long may hold more. */
export const DIRECTORY_LIMIT = 200
/**
 * The fewest sessions a list read asks for once answers too large have halved it. An answer over the engine's MCP output
 * cap comes back as a notice, not JSON: measured 2026-12-08, 190 sessions were 85,895 characters and over it.
 */
export const DIRECTORY_LIMIT_MIN = 25
export const TITLE_CHARS = 200
export const CWD_CHARS = 1024
const ID = /^[\w-]{1,100}$/
const SECTIONS_MAX = 64

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** The JSON of an MCP answer's first text block that parses; the answer's own error first. */
function jsonOf(answer: unknown, failed: ReadFailure): Read<unknown> {
  if (!isRecord(answer) || !Array.isArray(answer.content)) return { ok: false, reason: 'shape' }
  if (answer.isError === true) return { ok: false, reason: failed }
  for (const block of answer.content) {
    if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') continue
    try { return { ok: true, value: JSON.parse(block.text) as unknown } } catch { /* the next block, if any */ }
  }
  return { ok: false, reason: 'malformed' }
}

/** A time the app wrote: epoch milliseconds, seconds, or an ISO date; undefined when it is none of these. */
export function timeOf(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.round(value < 1e11 ? value * 1000 : value)
  if (typeof value === 'string' && value.length <= 40) { const at = Date.parse(value); return Number.isFinite(at) && at > 0 ? at : undefined }
  return undefined
}

const cut = (value: unknown, max: number): string | undefined => typeof value === 'string' ? value.slice(0, max) : undefined

/** One row of list_sessions or get_session, its allowlisted fields only; null when it names no usable session id. */
export function rowOf(raw: unknown): AppRow | null {
  if (!isRecord(raw) || typeof raw.sessionId !== 'string' || !ID.test(raw.sessionId)) return null
  const row: AppRow = { id: raw.sessionId, archived: raw.isArchived === true, pinned: raw.pinned === true }
  const title = cut(raw.title, TITLE_CHARS)
  if (title !== undefined) row.title = title
  const cwd = cut(raw.cwd, CWD_CHARS)
  if (cwd) row.cwd = cwd
  const activityAt = timeOf(raw.lastActivityAt)
  if (activityAt !== undefined) row.activityAt = activityAt
  if (typeof raw.state === 'string') row.state = MARKS.has(raw.state) ? raw.state as AppMark : 'unknown'
  // Missing: the window has not reported groups (unknown); null: ungrouped. A group of another shape is unknown too.
  if (raw.group === null) row.group = null
  else if (isRecord(raw.group) && typeof raw.group.id === 'string' && ID.test(raw.group.id) && typeof raw.group.name === 'string') row.group = { id: raw.group.id, name: raw.group.name.slice(0, TITLE_CHARS) }
  if (typeof raw.nestedUnder === 'string' && ID.test(raw.nestedUnder)) row.nestedUnder = raw.nestedUnder
  if (raw.sideChat === true) row.sideChat = true
  if (typeof raw.isRunning === 'boolean') row.running = raw.isRunning
  if (typeof raw.live === 'boolean') row.live = raw.live
  return row
}

/**
 * list_sessions' answer: the rows it names validly, whether it came back as long as asked (`capped`: there may be more,
 * so a session missing from it is not gone), and how many rows were refused. Not an array, or rows none of which names a
 * session: `shape`.
 */
export function parseSessionList(answer: unknown, limit = DIRECTORY_LIMIT): Read<{ rows: AppRow[]; capped: boolean; refused: number }> {
  const json = jsonOf(answer, 'error')
  if (!json.ok) return json
  if (!Array.isArray(json.value)) return { ok: false, reason: 'shape' }
  const rows: AppRow[] = []
  const seen = new Set<string>()
  let refused = 0
  for (const raw of json.value) {
    const row = rowOf(raw)
    if (!row || seen.has(row.id)) { refused++; continue }
    seen.add(row.id)
    rows.push(row)
  }
  if (json.value.length && !rows.length) return { ok: false, reason: 'shape' }
  return { ok: true, value: { rows, capped: json.value.length >= limit, refused } }
}

/** get_session('self'): this session's app id and its row (list_sessions leaves the caller out). */
export function parseSelf(answer: unknown): Read<AppRow> {
  const json = jsonOf(answer, 'error')
  if (!json.ok) return json
  const row = rowOf(json.value)
  return row ? { ok: true, value: row } : { ok: false, reason: 'shape' }
}

/** list_sections' answer, in sidebar order. Its failure without an app window is `unavailable` (unknown, not empty). */
export function parseSections(answer: unknown): Read<AppSection[]> {
  const json = jsonOf(answer, 'unavailable')
  if (!json.ok) return json
  if (!Array.isArray(json.value) || json.value.length > SECTIONS_MAX) return { ok: false, reason: 'shape' }
  const sections: AppSection[] = []
  for (const raw of json.value) {
    if (!isRecord(raw) || typeof raw.id !== 'string' || !ID.test(raw.id)) return { ok: false, reason: 'shape' }
    const kind = raw.kind === 'pinned' || raw.kind === 'routines' || raw.kind === 'sessions' || raw.kind === 'manual' ? raw.kind : 'other'
    const order = typeof raw.order === 'number' && Number.isFinite(raw.order) ? raw.order : sections.length
    const section: AppSection = { id: raw.id, kind, name: typeof raw.name === 'string' ? raw.name.slice(0, TITLE_CHARS) : '', order }
    if (typeof raw.collapsed === 'boolean') section.collapsed = raw.collapsed
    if (typeof raw.shown === 'boolean') section.shown = raw.shown
    if (typeof raw.session_count === 'number' && Number.isSafeInteger(raw.session_count) && raw.session_count >= 0) section.count = raw.session_count
    sections.push(section)
  }
  return { ok: true, value: sections }
}

// ---- the reporter ----------------------------------------------------------------------------------------------------

/**
 * How often every app session's mod says hello, jittered ±20% (at most 6 s: three missed is still past the host's 15 s):
 * the host renews the holder's lease on it and lets it go after 3 missed. The first hello after a start or a wake is put
 * off by a random part of one beat, so the mods of many sessions do not all ask at once.
 */
export const APPSTATE_BEAT_MS = 5_000
/** A tick this much later than the one before: the computer slept (or the process stood still); the next hello is spread again. */
export const WAKE_GAP_MS = 15_000
/** The directory read while a phone is connected, and otherwise (design §3.4: ~2 s, 10–30 s); each is jittered ±20%. */
export const LIST_WATCHED_MS = 2_000
export const LIST_IDLE_MS = 20_000
export const SECTIONS_WATCHED_MS = 15_000
export const SECTIONS_IDLE_MS = 60_000
/** This conversation's own app id is read again when its CLI id or generation moves (a /clear), and at least this often. */
export const SELF_REFRESH_MS = 5 * 60_000
/** A whole baseline at least this often, so a host that missed a delta never drifts for long. */
export const FULL_EVERY_MS = 5 * 60_000
/**
 * No read or post may hold its lane longer than this; the next tick goes on without it. A read given up at its deadline
 * is not cancelled (the engine has no way to): no read of that kind starts again until it has answered.
 */
export const READ_DEADLINE_MS = 8_000
export const POST_DEADLINE_MS = 5_000
/** After a failed read or post, waits that grow, each jittered. */
export const BACKOFF_MS: readonly number[] = [5_000, 10_000, 20_000, 40_000, 60_000]
/** A router or host without the route (404), or one that answers it with something else: asked again this much later. */
export const ABSENT_MS = 60_000
/** An answer of an unknown shape this many times in a row turns that one read off until the mod restarts. */
export const SHAPE_STRIKES = 3
/**
 * A list read still unanswered this long: this mod cannot report the directory now, so its hellos say it is no candidate
 * and the host lets another mod take the lease (as it does at once for a mod whose list read is turned off).
 */
export const LIST_STALL_MS = 60_000
/** Ids one delta names as no longer in the list (as many as a report may carry rows). */
const ABSENT_MAX = 256
/** One report stays under the router's and host's 512 KiB cap. */
export const REPORT_BYTES = 480 * 1024

export interface AppStateTransport {
  /** This computer's clock, in milliseconds. */
  now(): Promise<number>
  /** Resolves after `ms` (the engine's clock): the deadline every read and post races. */
  sleep(ms: number): Promise<void>
  random(): number
  /** Whether this process is the Claude app's own CLI (only it reports). */
  desktop(): Promise<boolean>
  /** The CLI session id `$.session.id()` answers now (a /clear in place moves it). */
  cli(): Promise<string>
  /** The mod's conversation generation (clear, resume and fork move it). */
  generation(): number
  /** `$.mcp.call('ccd_session_mgmt', 'list_sessions', { include_archived: true, limit })` */
  listSessions(limit: number): Promise<unknown>
  /** `$.mcp.call('ccd_session_mgmt', 'get_session', { session_id: 'self' })` */
  self(): Promise<unknown>
  /** `$.mcp.call('ccd_sidebar', 'list_sections', {})` */
  sections(): Promise<unknown>
  post(body: string): Promise<{ status: number; text: string }>
  /** One debug line, already free of private words. */
  failed(where: string, detail: string): void
}

type Capability = 'self' | 'list' | 'sections'
/** `pending`: a call of this kind has not answered yet (past its deadline too), since `since`. */
type Gate = { nextAt: number; failures: number; strikes: number; off: boolean; pending: boolean; since: number }
const gate = (): Gate => ({ nextAt: 0, failures: 0, strikes: 0, off: false, pending: false, since: 0 })
const record = (text: string): Record<string, unknown> | null => {
  try { const value = JSON.parse(text) as unknown; return isRecord(value) ? value : null } catch { return null }
}
const TOKEN = /^[\w-]{1,64}$/

/**
 * One per mod instance. `tick` is called from a timer and never throws; it runs two lanes, each one step at a time: the
 * hello (the lease and this conversation) and the reads (binding, and as the holder the directory and its report). Until
 * the host has answered a hello the mod reads nothing of the app (a router or host that predates the route costs one
 * post a minute).
 */
export class AppStateReporter {
  private readonly t: AppStateTransport
  private readonly producer: string
  private beating = false
  private reading = false
  private off: boolean | null = null
  /** the hello lane's wait after a failed hello (and the read lane's too: no host, nothing to report to) */
  private retryAt = 0
  private failures = 0
  /** the read lane's own wait after a failed report or step */
  private readRetryAt = 0
  private readFailures = 0
  /** How many sessions the list read asks for: halved while its answers come back too large to be JSON. */
  private listLimit = DIRECTORY_LIMIT
  /** the host answered a hello: the route exists */
  private heard = false
  /** when the host last answered a hello: a lease not renewed for three beats is gone (after a sleep), nothing is read under it */
  private heardAt = -Infinity
  /** this conversation as last confirmed by get_session('self') between two reads of the CLI id */
  private bound: { app: string; cli: string; gen: number; at: number } | null = null
  /** the CLI id session.end named, while `$.session.id()` still answers it: this app session has no current CLI */
  private endedCli: string | null = null
  private selfRow: AppRow | null = null
  /** null: not placed yet (the first tick spreads it over a beat) */
  private nextBeatAt: number | null = null
  private lastTickAt = -Infinity
  private epoch: string | null = null
  private lease: string | null = null
  private watching = false
  private seq = 0
  /** counts up on every resetStream: a report's answer that comes back under a newer stream is not this stream's */
  private stream = 0
  private needFull = true
  private lastFullAt = -Infinity
  /** each row as the host last took it */
  private readonly sent = new Map<string, string>()
  private sections: AppSection[] | null = null
  private sectionsOk = false
  private sectionsSent: string | null = null
  private readonly gates: Record<Capability, Gate> = { self: gate(), list: gate(), sections: gate() }
  /** reports the host took (tests and diagnostics) */
  pushed = 0

  constructor(t: AppStateTransport, producer: string) {
    this.t = t
    this.producer = producer
  }

  /** One tick of both lanes: the hello when due; binding this conversation and, holding the lease, the directory when due. */
  async tick(): Promise<void> {
    await Promise.all([this.beat(), this.reads()])
  }

  /** Whether a read is turned off for good (an answer of an unknown shape, SHAPE_STRIKES times in a row). */
  disabled(capability: Capability): boolean { return this.gates[capability].off }

  /**
   * session.end: the conversation `cli` ended (a /clear, a resume, an exit). While `$.session.id()` still answers it, this
   * app session has no current CLI: the next hello says so at once, and names the next CLI id as soon as the engine does.
   */
  ended(cli: string): void {
    this.endedCli = cli
    this.nextBeatAt = -Infinity
  }

  private async beat(): Promise<void> {
    if (this.beating) return
    this.beating = true
    try { await this.beatStep() }
    catch { this.t.failed('app state', 'hello failed'); this.backoff(await this.t.now().catch(() => 0)) }
    finally { this.beating = false }
  }

  private async beatStep(): Promise<void> {
    if (this.off === null) this.off = !await this.t.desktop()
    if (this.off) return
    const now = await this.t.now()
    // After a start or a wake the first hello waits a random part of a beat: many sessions' mods do not ask at once.
    if (this.nextBeatAt === null || now - this.lastTickAt > WAKE_GAP_MS) this.nextBeatAt = now + Math.round(this.t.random() * APPSTATE_BEAT_MS)
    this.lastTickAt = now
    if (now < this.retryAt || now < this.nextBeatAt) return
    await this.hello(now)
  }

  private async reads(): Promise<void> {
    if (this.reading) return
    this.reading = true
    try { await this.readStep() }
    catch { this.t.failed('app state', 'step failed'); this.readBackoff(await this.t.now().catch(() => 0)) }
    finally { this.reading = false }
  }

  private async readStep(): Promise<void> {
    if (this.off !== false || !this.heard) return
    const now = await this.t.now()
    if (now < this.retryAt || now < this.readRetryAt) return
    if (!await this.bind(now)) return
    if (this.lease && this.epoch && now - this.heardAt <= APPSTATE_BEAT_MS * 3) await this.directory(now)
  }

  private jitter(ms: number): number { return Math.round(ms * (0.8 + 0.4 * this.t.random())) }

  private backoff(now: number): void {
    this.retryAt = now + this.jitter(BACKOFF_MS[Math.min(this.failures++, BACKOFF_MS.length - 1)]!)
  }

  private readBackoff(now: number): void {
    this.readRetryAt = now + this.jitter(BACKOFF_MS[Math.min(this.readFailures++, BACKOFF_MS.length - 1)]!)
  }

  /**
   * Whether this mod can report the directory now: neither its list read nor its own row's read (which a rebind after a
   * /clear waits on before any list is read) is turned off or stuck unanswered. A mod stuck on either hands the lease on
   * (red team 2026-12-08: a self read that stopped answering after a /clear kept the lease and reported nothing).
   */
  private eligible(now: number): boolean {
    const stuck = (gate: Gate): boolean => gate.off || (gate.pending && now - gate.since >= LIST_STALL_MS)
    return !stuck(this.gates.list) && !stuck(this.gates.self)
  }

  private async deadline<T>(work: Promise<T>, ms: number): Promise<T> {
    let timedOut = false
    const result = await Promise.race([work, this.t.sleep(ms).then(() => { timedOut = true })])
    if (timedOut) throw new Error('deadline')
    return result as T
  }

  /** One read of the app through its gate: answered and of a known shape, or null (backed off, or turned off). */
  private async read<T>(capability: Capability, call: () => Promise<unknown>, parse: (answer: unknown) => Read<T>, now: number): Promise<Read<T> | null> {
    const gate = this.gates[capability]
    // One call of a kind out at a time: a call given up at its deadline still runs in the engine, and a second beside it
    // would only stack up behind it.
    if (gate.off || gate.pending || now < gate.nextAt) return null
    gate.pending = true
    gate.since = now
    const work = Promise.resolve().then(call)
    const settled = (): void => { gate.pending = false }
    void work.then(settled, settled)
    let answer: unknown
    // The wait after a failure counts from the failure: a read given up at its deadline is not tried again at once.
    try { answer = await this.deadline(work, READ_DEADLINE_MS) }
    catch { gate.nextAt = await this.t.now() + this.jitter(BACKOFF_MS[Math.min(gate.failures++, BACKOFF_MS.length - 1)]!); return null }
    const read = parse(answer)
    if (read.ok) { gate.failures = 0; gate.strikes = 0; return read }
    // A list too long for the engine's output cap answers a notice, not JSON: ask for fewer at once, with no strike.
    if (capability === 'list' && read.reason === 'malformed' && this.listLimit > DIRECTORY_LIMIT_MIN) {
      this.listLimit = Math.max(DIRECTORY_LIMIT_MIN, Math.floor(this.listLimit / 2))
      return read
    }
    if (read.reason === 'shape' || read.reason === 'malformed') {
      if (++gate.strikes >= SHAPE_STRIKES) {
        gate.off = true
        // One line per read turned off, naming the read and the kind of answer only.
        this.t.failed('app state', `${capability} answered ${SHAPE_STRIKES} times in a shape this mod does not know (${read.reason}): not read again until the mod restarts`)
        return read
      }
    }
    // No window to answer is a state of the app, not a failure: the next read waits its turn.
    if (read.reason !== 'unavailable') gate.nextAt = now + this.jitter(BACKOFF_MS[Math.min(gate.failures++, BACKOFF_MS.length - 1)]!)
    return read
  }

  /**
   * This conversation as the app names it: its app id from get_session('self'), between two reads of the CLI id (a /clear
   * between them binds nothing; the next tick tries again). Read again when the CLI id or the generation moves. After a
   * session.end, while the engine still answers the ended CLI id, the app session stays bound with no current CLI.
   */
  private async bind(now: number): Promise<boolean> {
    const cli = await this.t.cli()
    const gen = this.t.generation()
    if (this.endedCli !== null && cli !== this.endedCli) this.endedCli = null
    // The app session is the same through a /clear: its directory goes on being read; only its CLI is not current.
    if (cli === this.endedCli) return !!this.bound
    if (this.bound && this.bound.cli === cli && this.bound.gen === gen && now - this.bound.at < SELF_REFRESH_MS) return true
    const self = await this.read('self', () => this.t.self(), parseSelf, now)
    if (!self?.ok) return !!this.bound && this.bound.cli === cli && this.bound.gen === gen
    if (await this.t.cli() !== cli || this.t.generation() !== gen) return false
    const moved = !this.bound || this.bound.cli !== cli || this.bound.gen !== gen || this.bound.app !== self.value.id
    this.bound = { app: self.value.id, cli, gen, at: now }
    this.selfRow = self.value
    // The host hears of a rebind (a /clear) at once, not at the next beat.
    if (moved) { this.nextBeatAt = -Infinity; await this.beat() }
    return true
  }

  /**
   * What a hello says of this conversation, the CLI id read afresh: the app session and its CLI id when the binding is
   * current; the app session with no current CLI when the conversation ended or moved and is not bound again yet.
   */
  private async conversation(): Promise<{ app: string; cli: string; generation: number } | { app: string; noCli: true; generation: number } | null> {
    const bound = this.bound
    if (!bound) return null
    const cli = await this.t.cli()
    const generation = this.t.generation()
    return cli !== this.endedCli && cli === bound.cli && generation === bound.gen ? { app: bound.app, cli, generation } : { app: bound.app, noCli: true, generation }
  }

  private async post(body: object): Promise<{ status: number; json: Record<string, unknown> | null } | null> {
    try {
      const answer = await this.deadline(this.t.post(JSON.stringify(body)), POST_DEADLINE_MS)
      return { status: answer.status, json: record(answer.text) }
    } catch { return null }
  }

  /** Forgets the stream: a new lease or host epoch starts again from a full baseline. */
  private resetStream(): void {
    this.stream++
    this.seq = 0
    this.needFull = true
    this.sent.clear()
    this.sectionsSent = null
  }

  /**
   * Hello: this conversation (once bound) and the lease it holds; the host answers its epoch, the lease and whether a phone
   * watches. A mod that cannot report the directory now (its list read turned off or stuck) says it is no candidate, and
   * the host gives the lease to another.
   */
  private async hello(now: number): Promise<boolean> {
    const conversation = await this.conversation()
    const body = { v: 1, kind: 'hello', producer: this.producer,
      ...(conversation ?? {}),
      ...(conversation && !this.eligible(now) ? { eligible: false } : {}),
      ...(this.lease && this.epoch ? { lease: this.lease, epoch: this.epoch } : {}) }
    this.nextBeatAt = now + this.jitter(APPSTATE_BEAT_MS)
    const answer = await this.post(body)
    if (!answer) { this.backoff(await this.t.now()); return false }
    const said = answer.json
    if (answer.status !== 200 || !said || said.ok !== true || typeof said.epoch !== 'string' || !TOKEN.test(said.epoch) || typeof said.reporter !== 'boolean') {
      // 404 (a router or host from before the route) or an answer that is not the host's: nothing is read of the app.
      if (answer.status === 404 || answer.status === 200) { this.retryAt = now + ABSENT_MS; this.heard = false; this.lease = null }
      else this.backoff(now)
      return false
    }
    this.failures = 0
    this.heard = true
    this.heardAt = now
    if (said.epoch !== this.epoch) { this.epoch = said.epoch; this.lease = null; this.resetStream() }
    const lease = said.reporter && typeof said.lease === 'string' && TOKEN.test(said.lease) ? said.lease : null
    if (lease !== this.lease) {
      this.lease = lease
      this.resetStream()
      // A new holder reads at once.
      if (lease) { this.gates.list.nextAt = now; this.gates.sections.nextAt = now }
    }
    if (said.needFull === true) this.needFull = true
    const watching = said.watching === true
    // A phone arrived: the next read is now, not at the idle cadence's end.
    if (watching && !this.watching) this.gates.list.nextAt = Math.min(this.gates.list.nextAt, now)
    this.watching = watching
    return true
  }

  /** The holder's read of the directory and its report, when the list read is due. */
  private async directory(now: number): Promise<void> {
    const gates = this.gates
    if (!gates.sections.off && now >= gates.sections.nextAt) {
      const sections = await this.read('sections', () => this.t.sections(), parseSections, now)
      if (sections?.ok) { this.sections = sections.value; this.sectionsOk = true }
      else if (sections) this.sectionsOk = false
      gates.sections.nextAt = Math.max(gates.sections.nextAt, now + this.jitter(this.watching ? SECTIONS_WATCHED_MS : SECTIONS_IDLE_MS))
    }
    if (gates.list.off || now < gates.list.nextAt) return
    const limit = this.listLimit
    const list = await this.read('list', () => this.t.listSessions(limit), answer => parseSessionList(answer, limit), now)
    if (!list?.ok) return
    gates.list.nextAt = now + this.jitter(this.watching ? LIST_WATCHED_MS : LIST_IDLE_MS)
    // list_sessions leaves the caller out: its own row comes from get_session('self'), read with the list.
    const self = await this.read('self', () => this.t.self(), parseSelf, now)
    if (self?.ok && self.value.id === this.bound?.app) this.selfRow = self.value
    const rows = [...list.value.rows]
    if (this.selfRow && !rows.some(row => row.id === this.selfRow!.id)) rows.push(this.selfRow)
    await this.report(now, rows, list.value.capped, limit)
  }

  private async report(now: number, all: AppRow[], capped: boolean, limit: number): Promise<void> {
    const full = this.needFull || now - this.lastFullAt >= FULL_EVERY_MS
    let rows = full ? all : all.filter(row => this.sent.get(row.id) !== JSON.stringify(row))
    // A row the host took that this list no longer holds: said as not in this list (it may be beyond a capped list, or
    // gone; never a deletion), so the host stops counting it current. A full says as much by leaving it out.
    const listed = new Set(all.map(row => row.id))
    const absent = full ? [] : [...this.sent.keys()].filter(id => !listed.has(id)).slice(0, ABSENT_MAX)
    const sectionsText = this.sections ? JSON.stringify(this.sections) : null
    const withSections = !!sectionsText && (full || sectionsText !== this.sectionsSent)
    const build = (carried: AppRow[], trimmed: boolean) => ({
      v: 1, kind: 'report', producer: this.producer, epoch: this.epoch!, lease: this.lease!, seq: this.seq + 1, mode: full ? 'full' : 'delta', observedAt: now,
      capped, limit, complete: { rows: !capped && !trimmed, sections: this.sectionsOk }, rows: carried,
      ...(absent.length ? { absent } : {}),
      ...(withSections ? { sections: this.sections! } : {}),
    })
    // Over the byte bound, the rows least recently active wait: a delta sends them next time, a full says it is incomplete.
    let body = build(rows, false)
    if (utf8Bytes(JSON.stringify(body)) > REPORT_BYTES) {
      rows = [...rows].sort((a, b) => (b.activityAt ?? 0) - (a.activityAt ?? 0))
      let bytes = utf8Bytes(JSON.stringify(build([], true)))
      let kept = 0
      for (const row of rows) {
        const size = utf8Bytes(JSON.stringify(row)) + 1
        if (bytes + size > REPORT_BYTES) break
        bytes += size
        kept++
      }
      rows = rows.slice(0, kept)
      body = build(rows, true)
    }
    this.seq++
    // The hello lane may take a new lease or epoch while this post is out: its answer then belongs to a stream gone by.
    const stream = this.stream
    const answer = await this.post(body)
    if (stream !== this.stream) return
    if (!answer) { this.readBackoff(await this.t.now()); return }
    if (answer.status === 200 && answer.json?.ok === true) {
      this.pushed++
      this.readFailures = 0
      // A full replaces what the host holds as sent: a session gone from the list is not remembered past it.
      if (full) this.sent.clear()
      for (const id of absent) this.sent.delete(id)
      for (const row of rows) this.sent.set(row.id, JSON.stringify(row))
      if (withSections) this.sectionsSent = sectionsText
      if (full) { this.needFull = false; this.lastFullAt = now }
      return
    }
    const error = answer.json?.error
    if (answer.status === 409 && error === 'gap') { this.needFull = true; this.gates.list.nextAt = now; return }
    // A lease another producer took over, or a host that restarted: hello again at once; nothing of this report is resent.
    if (answer.status === 409) { this.lease = null; this.nextBeatAt = -Infinity; this.resetStream(); return }
    if (answer.status === 404) { this.retryAt = now + ABSENT_MS; this.heard = false; this.lease = null; return }
    if (answer.status === 400 || answer.status === 413) this.t.failed('app state', `host refused a report (${answer.status}): ${rows.length} rows`)
    this.needFull = true
    this.readBackoff(now)
  }
}
