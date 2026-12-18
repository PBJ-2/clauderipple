// The mod's side of a permission the phone may hold for a Claude app session with no Remote Control
// (the host decides: packages/remote/src/mod-approval.ts). Pure helpers only; the hook itself lives in
// register.tsx, where the engine is.

/**
 * What the host answers for a held approval: the phone's decision, with the always-allow updates it carries and,
 * for a question, the person's `answers` (each question's text to the option picked or the words typed).
 */
export type HostAnswer = { behavior: 'allow'; updates?: unknown[]; answers?: Record<string, string> } | { behavior: 'deny'; message: string }

/** The host's state for one ask. `pending` keeps the hook waiting; anything else ends the hold. */
export type HeldState = 'pending' | 'answered' | 'local' | 'expired' | 'unknown'
export interface HeldReply { state: HeldState; answer?: HostAnswer }

/** The engine's PermissionRequest answer, as far as this module builds it. */
export type HookDecision = { behavior: 'allow'; updatedInput?: Record<string, unknown>; updatedPermissions?: unknown[] } | { behavior: 'deny'; message: string }

/**
 * A question or a plan is settled by a hook only when its allow hands the input back (`updatedInput`). Measured
 * 2026-12-15 with the engine as an SDK host (2.1.339, a PermissionRequest hook): a bare allow for AskUserQuestion or
 * ExitPlanMode is ignored and the host's dialog stays open; with `updatedInput` the call is settled and the engine
 * cancels the host's request, as it does for any tool. (The first version of this module took the bare allow's
 * silence for "a hook cannot dismiss them" and left both to the Mac.)
 */
export function needsInput(tool: string): boolean {
  return tool === 'AskUserQuestion' || tool === 'ExitPlanMode'
}

/**
 * The engine's decision for the phone's answer. An "always" carries its updates; a plain allow carries none. A
 * question's allow returns its input with the person's `answers` (the shape the Claude app's own dialog answers
 * with); a plan's allow returns the plan as it was asked.
 */
export function decisionOf(answer: HostAnswer, tool = '', input: unknown = undefined): HookDecision {
  if (answer.behavior === 'deny') return { behavior: 'deny', message: answer.message }
  const asked = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {}
  const updatedInput = tool === 'AskUserQuestion' ? { ...asked, answers: answer.answers ?? {} } : tool === 'ExitPlanMode' ? asked : undefined
  return { behavior: 'allow', ...(updatedInput ? { updatedInput } : {}), ...(answer.updates?.length ? { updatedPermissions: answer.updates } : {}) }
}

/**
 * Whether the phone's answer settles this call. A question allowed with no answers has none to give the model, so
 * the Mac's dialog keeps it (the host never sends one: it refuses an allow without every answer).
 */
export function usableAnswer(answer: HostAnswer, tool: string): boolean {
  return answer.behavior === 'deny' || tool !== 'AskUserQuestion' || !!answer.answers && Object.keys(answer.answers).length > 0
}

/** The host's reply, read defensively: anything it does not say plainly is no answer, and the Mac's dialog stands. */
export function heldReply(text: string): HeldReply {
  let raw: unknown
  try { raw = JSON.parse(text) } catch { return { state: 'unknown' } }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { state: 'unknown' }
  const state = (raw as Record<string, unknown>).state
  if (state !== 'pending' && state !== 'answered' && state !== 'local' && state !== 'expired') return { state: 'unknown' }
  const answer = (raw as Record<string, unknown>).answer
  if (state === 'answered' && answer && typeof answer === 'object' && !Array.isArray(answer)) {
    const a = answer as Record<string, unknown>
    if (a.behavior === 'deny' && typeof a.message === 'string') return { state, answer: { behavior: 'deny', message: a.message } }
    if (a.behavior === 'allow') {
      const raw = a.answers
      const answers = raw && typeof raw === 'object' && !Array.isArray(raw) && Object.values(raw).every(value => typeof value === 'string') ? raw as Record<string, string> : undefined
      return { state, answer: { behavior: 'allow', ...(Array.isArray(a.updates) ? { updates: a.updates } : {}), ...(answers ? { answers } : {}) } }
    }
  }
  return { state }
}

/** An id the host accepts (`[\w-]`, at most 100): time and randomness, no dependency on the engine's crypto. */
export function askId(now: number, random: () => number = Math.random): string {
  return `${now.toString(36)}-${random().toString(36).slice(2, 12)}`
}

/**
 * When the host cannot be reached, the hook stops polling once this long has passed since its last answered poll.
 * Every poll carries the time the hook sent it, and the host fences a hold this long after the latest poll it has
 * (APPROVAL_FRESH_MS in packages/remote/src/mod-approval.ts). So the hook gives the Mac its dialog only this long after
 * its last poll was sent (plus APPROVAL_FRESH_MARGIN_MS): by then the host takes no phone answer. A host that is gone
 * still never holds a turn for longer than about twice this.
 */
export const APPROVAL_FRESH_MS = 8_000
/** The dialog waits this much longer than the host's fence, so the fence is passed on a clock that reads it late, never early. */
export const APPROVAL_FRESH_MARGIN_MS = 250
/** A request body larger than this is not sent: the Mac's dialog answers it. */
export const APPROVAL_BODY_CAP = 480 * 1024
