// What the Antigravity agent is doing right now in a session's main turn, as one line (ARCHITECTURE
// §4d-iii "Live step"). The turn's progress lines stream into a thinking block, which the Claude app
// shows only as "thinking…": a person watched a 2.5-minute turn with nothing to say it was moving
// (2026-12-09). The mod's band reads this line with its request poll (`/api/requests?session=`) and
// shows it under the chat while the turn runs, replaced as agy moves on. When a tool settles the line
// falls back to the plan's entry in progress, else to the first sentence of agy's latest thought: agy
// sends its next task list beside its next tool, so between tools (its thinking, over half a turn) a
// line cleared on settle left only "thinking" (2026-12-10).
//
// In memory only, by Claude Code session id; a session's line is given only to a query for that
// session, never listed.

/** Lines kept at most; the oldest session's goes first (a turn ends and clears its own long before). */
const MAX_SESSIONS = 500;

/**
 * What the step is, for the mod to word in the app's language: the ACP tool kind (read, edit, execute,
 * search, fetch, other), "plan" or "thought"; `target` is the short object (a file's base name, never a
 * path; a plan entry's text; the first sentence of agy's thought); `summary` is agy's own short
 * description of the call, when it gave one.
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

/** The longest thought the live step shows: its first sentence, cut at a word past this. */
export const THOUGHT_STEP_MAX = 80;

/**
 * The first sentence of agy's thought, as the live step between tools when it keeps no plan (agy's own
 * words, whitespace collapsed and Markdown emphasis dropped; cut at a word to `THOUGHT_STEP_MAX` with
 * "…"). While the thought still streams (`settled` false) only a sentence that ended, or one already
 * long enough to be cut, counts: a half-written one would flicker. Undefined when there is none yet.
 */
export function thoughtStep(thought: string, settled: boolean): string | undefined {
  const text = thought.replace(/\*\*|__/g, "").replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  const ended = /^(.+?[.!?。])(?=\s|$)/u.exec(text)?.[1];
  const sentence = ended ?? text;
  if (sentence.length > THOUGHT_STEP_MAX) {
    const cut = sentence.slice(0, THOUGHT_STEP_MAX - 1);
    const space = cut.lastIndexOf(" ");
    return `${(space > THOUGHT_STEP_MAX / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:]+$/, "")}…`;
  }
  return ended || settled ? sentence : undefined;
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
