// The Claude app's own session directory, as its MCP tools answer it (phase-3 design §1, §3): what the sidebar shows
// for each Code session (title, mark, group, pin, archive) and the sidebar's sections. The app answers each read as a
// JSON text block, never as a typed value, and only its tool descriptions say what the JSON holds (the MCP declarations
// declare inputs only; their words are pinned in packages/remote/engine-contract.snapshot.json `mcp`). So every answer
// is checked here, field by field, before anything of it travels: a shape this module does not know is refused, never
// guessed at, and only the fields listed below ever leave the mod (no PR, link, pid, permission mode, branch or model).
//
// Pure of the engine: register.tsx makes the calls and hands the answers in.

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
