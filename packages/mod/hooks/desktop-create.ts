// The mod's side of the phone's desktop-first create (the host decides what to offer and to whom:
// packages/remote/src/desktop-create.ts). Pure helpers only; the call itself lives in register.tsx, where the engine is.
//
// The host offers a launch to one Claude app session's mod with its inbox read. That mod checks, before claiming and
// with nothing called, that it is the session the host meant, that its engine holds the model and mode the child is
// started with, that it runs in the folder asked for, and that no person's image would ride along; then it claims,
// checks the settings once more, makes the one start_session call (measured in experiment 2, commit 9c120592), and
// reports what the app answered. It never calls twice: a result the host did not take is sent again, the call is not.

/** The Claude desktop app's own tool that starts a session (its schema: initiation, context, title, background, prompt, cwd, target, use_worktree). */
export const START_TOOL = 'mcp__ccd_session__start_session'
/** Moves a session this session started to top level, so it stops nesting under it and this one is not told when its turns end. */
export const DETACH_TOOL = 'mcp__ccd_session_mgmt__detach_session'

export interface PhoneLaunch {
  launchId: string
  rev?: number
  cwd: string
  title: string
  prompt: string
  background: string
  expect: { model?: string; mode?: string }
}
export type LaunchDecline = 'model' | 'mode' | 'tool' | 'session' | 'invalid' | 'cwd' | 'images'
export type LaunchResult =
  | { outcome: 'started'; childId: string }
  /** `changed`: this session's mode or model moved between the claim and the call, so nothing was called. */
  | { outcome: 'refused'; reason: 'deny' | 'tool-error' | 'changed' }
  | { outcome: 'unknown'; reason: 'threw' | 'malformed' }

const object = (raw: unknown): Record<string, unknown> => raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
const SETTING = /^[\w.\-[\]@:]{1,100}$/
const CHILD = /^local_[\w-]{1,94}$/

/** The launch offer as the host sent it for this session, or null when anything is off (it is declined as invalid, never guessed at). */
export function phoneLaunch(raw: unknown, session: string): PhoneLaunch | null {
  const offer = object(raw)
  const expect = object(offer.expect)
  if (offer.sessionId !== session || typeof offer.launchId !== 'string' || !/^[\w-]{1,100}$/.test(offer.launchId)) return null
  if (offer.rev !== undefined && !(typeof offer.rev === 'number' && Number.isSafeInteger(offer.rev) && offer.rev > 0)) return null
  if (typeof offer.cwd !== 'string' || !offer.cwd.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(offer.cwd) || offer.cwd.length > 4096) return null
  if (typeof offer.title !== 'string' || !offer.title.trim() || offer.title.length > 60) return null
  // start_session refuses a fresh start with no prompt or a background under 80 characters: such an offer is no launch.
  if (typeof offer.prompt !== 'string' || !offer.prompt.trim() || offer.prompt.length > 32_000) return null
  if (typeof offer.background !== 'string' || offer.background.length < 80 || offer.background.length > 4000) return null
  // Both are passed to start_session as they are: an offer without them is no launch.
  for (const key of ['model', 'mode'] as const) if (!(typeof expect[key] === 'string' && SETTING.test(expect[key]))) return null
  return {
    launchId: offer.launchId, ...(typeof offer.rev === 'number' ? { rev: offer.rev } : {}), cwd: offer.cwd, title: offer.title, prompt: offer.prompt, background: offer.background,
    expect: { model: expect.model as string, mode: expect.mode as string },
  }
}

/** The permission modes start_session takes (its schema's enum); a session in any other (dontAsk) starts no child. */
export const START_MODES: readonly string[] = ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']

/**
 * The start_session input: a fresh session in the host's folder as it is, never a second worktree. The model and the
 * permission mode are named, never inherited: left out, the app takes this session's mode as it is at the call (a
 * change after the host chose it would carry over) and may take the person's cheaper subagent model instead of this
 * session's. Named, a mode above this session's is refused and a model above its family ignored (the app's own
 * checks), so the child starts in the asked mode or not at all. Effort is left to the app: at or below this session's.
 */
export function startInput(offer: PhoneLaunch): Record<string, unknown> {
  return { initiation: 'user_asked', context: 'fresh', title: offer.title, background: offer.background, prompt: offer.prompt, cwd: offer.cwd, target: 'local', use_worktree: false,
    ...(offer.expect.model ? { model: offer.expect.model } : {}), ...(offer.expect.mode ? { permission_mode: offer.expect.mode } : {}) }
}

/**
 * The app's success sentence, after the title it quotes: `Started session "<title>" (session_id: local_…[, name: …]).
 * It runs on its own; you get a note here when its turn ends.` The title is the person's words (at most 59 characters)
 * and may itself hold `session_id: local_…`, so only the id followed by the app's whole closing phrase counts, which no
 * title is long enough to hold; the name the app derives from the title is a slug (lower-case letters, digits, dashes).
 */
const STARTED = /\(session_id: (local_[\w-]{1,94})(?:, name: [a-z0-9-]{1,40})?\)\. It runs on its own; you get a note here when its turn ends\./g

/** The started session's app id: a structured `session_id`/`sessionId` first, else the app's exact success sentence. */
export function childIdOf(answer: unknown): string | null {
  const reply = object(answer)
  const result = reply.result
  const structured = object(result)
  const named = [structured.session_id, structured.sessionId].filter((value): value is string => typeof value === 'string')
  if (named.length) return named.every(value => value === named[0]) && CHILD.test(named[0]!) ? named[0]! : null
  const texts: string[] = []
  if (typeof reply.text === 'string') texts.push(reply.text)
  if (typeof result === 'string') texts.push(result)
  if (Array.isArray(result)) for (const block of result) { const text = object(block).text; if (typeof text === 'string') texts.push(text) }
  const ids = new Set<string>()
  for (const text of texts) {
    if (!text.startsWith('Started session "')) continue
    const found = [...text.matchAll(STARTED)].map(match => match[1]!)
    // The sentence once in each copy of the answer: twice in one text names no one session.
    if (found.length !== 1) return null
    ids.add(found[0]!)
  }
  return ids.size === 1 ? [...ids][0]! : null
}

/**
 * What the app answered, as the host acts on it. `{ deny }` (a refusal before the tool ran) and a tool error are the
 * app saying no; an answer with no single session id cannot say whether a session started, so it is unknown.
 */
export function launchOutcome(answer: unknown): LaunchResult {
  const reply = object(answer)
  if (typeof reply.deny === 'string') return { outcome: 'refused', reason: 'deny' }
  if (reply.isError === true) return { outcome: 'refused', reason: 'tool-error' }
  const childId = childIdOf(answer)
  return childId ? { outcome: 'started', childId } : { outcome: 'unknown', reason: 'malformed' }
}

/**
 * Whether a person's image may still ride into a child this session starts. The app hands a fresh child in this
 * session's own folder the images of this session's latest person input (its `lastPersonImages`) with the first
 * message, and no start_session option turns that off. This mod knows that input from `prompt.submit` (`latest`); when
 * it has seen none (a restarted CLI), any image a user row of the recent conversation carries counts.
 */
export function imagesMayRide(latest: boolean | undefined, recent: unknown): boolean {
  if (latest !== undefined) return latest
  if (!Array.isArray(recent)) return true
  return recent.some(message => {
    const row = object(message)
    return row.role === 'user' && Array.isArray(row.content) && row.content.some(block => object(block).type === 'image')
  })
}

/** The same model, whether or not one side names its context window (`[1m]`) or uses other letter case. */
export function sameModel(expected: string, actual: unknown): boolean {
  if (typeof actual !== 'string') return false
  const plain = (model: string) => model.trim().toLowerCase().replace(/\[[^\]]*\]$/, '')
  return actual === expected || plain(actual) === plain(expected)
}

/** The child's settings from the app's get_session answer (JSON in an MCP text block), only the ones it names validly. */
export function childSettings(answer: unknown): { model?: string; effort?: string; permissionMode?: string } {
  const content = object(answer).content
  if (object(answer).isError === true || !Array.isArray(content)) return {}
  for (const block of content) {
    const text = object(block).text
    if (typeof text !== 'string') continue
    let value: Record<string, unknown>
    try { value = object(JSON.parse(text)) } catch { continue }
    const pick = (key: string): string | undefined => typeof value[key] === 'string' && SETTING.test(value[key] as string) ? value[key] as string : undefined
    const model = pick('model'), effort = pick('effort'), permissionMode = pick('permissionMode')
    return { ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(permissionMode ? { permissionMode } : {}) }
  }
  return {}
}
