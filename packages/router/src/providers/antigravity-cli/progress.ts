// What the Antigravity agent is doing right now in a session's main turn, as one line (ARCHITECTURE
// §4d-iii "Live step"). The turn's progress lines stream into a thinking block, which the Claude app
// shows only as "thinking…": a person watched a 2.5-minute turn with nothing to say it was moving
// (2026-12-09). The mod's band reads this line with its request poll (`/api/requests?session=`) and
// shows it under the chat while the turn runs, replaced as agy moves on and gone when its tool settles
// (agy's thoughts stream into the thinking block, so the app's own thinking state shows between tools).
//
// In memory only, by Claude Code session id; a session's line is given only to a query for that
// session, never listed.

/** Lines kept at most; the oldest session's goes first (a turn ends and clears its own long before). */
const MAX_SESSIONS = 500;

/**
 * What the step is, for the mod to word in the app's language: the ACP tool kind (read, edit, execute,
 * search, fetch, other) or "plan"; `target` is the short object (a file's base name, never a path; a
 * plan entry's text); `summary` is agy's own short description of the call, when it gave one.
 */
export type StepInfo = { kind: string; target?: string; summary?: string };

/** `line` is the older mods' one-line form; `step` is the structured one. */
export type LiveStep = { line: string; at: number; step?: StepInfo };

export class AgentProgress {
  private readonly steps = new Map<string, LiveStep & { owner: object }>();

  /** The turn `owner` is now at `line`. */
  set(session: string, line: string, owner: object, step?: StepInfo): void {
    this.steps.delete(session);
    this.steps.set(session, { line, at: Date.now(), owner, ...(step ? { step } : {}) });
    if (this.steps.size > MAX_SESSIONS) this.steps.delete(this.steps.keys().next().value!);
  }

  /** The turn `owner` has no current step (it ended, or is writing its answer). Another turn's line stays. */
  clear(session: string, owner: object): void {
    if (this.steps.get(session)?.owner === owner) this.steps.delete(session);
  }

  get(session: string): LiveStep | undefined {
    const step = this.steps.get(session);
    return step ? { line: step.line, at: step.at, ...(step.step ? { step: step.step } : {}) } : undefined;
  }
}

/**
 * The one line a batch of progress lines stands for: a plan's first unfinished entry (or its last when
 * every entry is done), else the batch's last line.
 */
export function stepLine(lines: readonly string[]): string | undefined {
  if (lines[0] === "Plan:") {
    const entries = lines.slice(1);
    return entries.find((line) => line.startsWith("☐")) ?? entries.at(-1);
  }
  return lines.at(-1);
}
