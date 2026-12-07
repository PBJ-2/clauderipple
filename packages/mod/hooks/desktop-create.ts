// The mod's side of the phone's desktop-first create (the host decides what to offer and to whom:
// packages/remote/src/desktop-create.ts). Pure helpers only; the call itself lives in register.tsx, where the engine is.
//
// The host offers a launch to one Claude app session's mod with its inbox read. That mod checks, before claiming and
// with nothing called, that it is the session the host meant and that its engine holds the settings the child will
// inherit; then it claims, makes the one start_session call (measured in experiment 2, commit 9c120592), and reports
// what the app answered. It never calls twice: a result the host did not take is sent again, the call is not.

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
export type LaunchDecline = 'model' | 'mode' | 'tool' | 'session' | 'invalid'
export type LaunchResult =
  | { outcome: 'started'; childId: string }
  | { outcome: 'refused'; reason: 'deny' | 'tool-error' }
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
  for (const key of ['model', 'mode'] as const) if (expect[key] !== undefined && !(typeof expect[key] === 'string' && SETTING.test(expect[key]))) return null
  return {
    launchId: offer.launchId, ...(typeof offer.rev === 'number' ? { rev: offer.rev } : {}), cwd: offer.cwd, title: offer.title, prompt: offer.prompt, background: offer.background,
    expect: { ...(typeof expect.model === 'string' ? { model: expect.model } : {}), ...(typeof expect.mode === 'string' ? { mode: expect.mode } : {}) },
  }
}

/**
 * The start_session input: a fresh session in the host's folder as it is (the host already made a work-space copy when
 * one was asked for, so the app is never asked for a second one). No model, effort or permission mode: the child
 * inherits this session's, which the host matched to the phone's choice and this mod checked against its engine.
 */
export function startInput(offer: PhoneLaunch): Record<string, unknown> {
  return { initiation: 'user_asked', context: 'fresh', title: offer.title, background: offer.background, prompt: offer.prompt, cwd: offer.cwd, target: 'local', use_worktree: false }
}

/** The started session's app id: a structured `session_id`/`sessionId` first, else the app's own sentence (`session_id: local_…`). */
export function childIdOf(answer: unknown): string | null {
  const reply = object(answer)
  const result = reply.result
  const structured = object(result)
  for (const value of [structured.session_id, structured.sessionId]) if (typeof value === 'string' && CHILD.test(value)) return value
  const texts: string[] = []
  if (typeof reply.text === 'string') texts.push(reply.text)
  if (typeof result === 'string') texts.push(result)
  if (Array.isArray(result)) for (const block of result) { const text = object(block).text; if (typeof text === 'string') texts.push(text) }
  const ids = new Set<string>()
  for (const text of texts) for (const match of text.matchAll(/session_id:\s*(local_[\w-]{1,94})/g)) ids.add(match[1]!)
  // Two different ids in one answer name no one session.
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
