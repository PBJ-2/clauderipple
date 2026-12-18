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
// session, never listed. A worker's turn (a Claude Code subagent on agy) is kept apart, by session and
// agent id, for that agent's card in the mod (2026-12-17); it never becomes the band's line.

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

  // ---- Workers (2026-12-17) ----
  // A Claude Code subagent on agy showed "tokens – cache – tools 0 · thinking" on its card for five
  // minutes while agy ran six tools and wrote a long answer: agy runs its tools itself (no Claude
  // tool_use reaches the mod) and its usage arrives only with the turn's end. A worker's turn is kept
  // apart from the band's line, by session and Claude Code agent id (`x-claude-code-agent-id`, the id the
  // mod's AgentRec has), and given only to a query for that session (`workers`).

  private readonly workerTurns = new Map<string, WorkerEntry>();

  /** Worker turn `owner` of agent `agent` in `session` starts: its tools count from 0. A former turn's entry goes. */
  workerBegin(session: string, agent: string, owner: object, usage?: () => LiveUsage | undefined): void {
    const key = workerKey(session, agent);
    this.workerTurns.delete(key);
    this.workerTurns.set(key, { session, agent, owner, turn: `${Date.now().toString(36)}-${(++this.turnCount).toString(36)}`, at: Date.now(), tools: 0, ...(usage ? { usage } : {}) });
    this.pruneWorkers();
  }

  /** The worker turn's step now, or none (`null`): the same steps as a main turn's (`set`/`clear`). */
  workerStep(session: string, agent: string, owner: object, now: { line: string; step?: StepInfo } | null): void {
    const entry = this.ownWorker(session, agent, owner);
    if (!entry) return;
    if (now) {
      entry.line = now.line;
      if (now.step) entry.step = now.step;
      else delete entry.step;
      delete entry.writing;
      entry.at = Date.now();
    } else if (entry.line !== undefined) {
      delete entry.line;
      delete entry.step;
      entry.at = Date.now();
    }
  }

  /** The worker writes its answer: its step is over, and the card says it writes. */
  workerWriting(session: string, agent: string, owner: object): void {
    const entry = this.ownWorker(session, agent, owner);
    if (!entry || entry.writing) return;
    delete entry.line;
    delete entry.step;
    entry.writing = true;
    entry.at = Date.now();
  }

  /** The tool calls agy itself ran in the worker's turn so far. */
  workerTools(session: string, agent: string, owner: object, tools: number): void {
    const entry = this.ownWorker(session, agent, owner);
    if (entry) entry.tools = tools;
  }

  /**
   * The worker's turn is over (ended, failed, cut): its step, writing mark and usage go at once; its tool
   * count stays a short while (`WORKER_ENDED_MS`) as `ended`, so the mod can keep it on the card.
   */
  workerEnd(session: string, agent: string, owner: object): void {
    const entry = this.ownWorker(session, agent, owner);
    if (!entry) return;
    delete entry.line;
    delete entry.step;
    delete entry.writing;
    delete entry.usage;
    entry.ended = Date.now();
  }

  /** The worker turns of `session` (running, or ended within `WORKER_ENDED_MS`), by agent id. */
  workers(session: string): Record<string, WorkerLive> | undefined {
    this.pruneWorkers();
    let out: Record<string, WorkerLive> | undefined;
    for (const entry of this.workerTurns.values()) {
      if (entry.session !== session) continue;
      let usage: LiveUsage | undefined;
      try { usage = entry.usage?.(); } catch { usage = undefined; }
      (out ??= {})[entry.agent] = {
        turn: entry.turn, at: entry.at, tools: entry.tools,
        ...(entry.ended !== undefined ? { ended: true as const } : {}),
        ...(entry.line !== undefined ? { line: entry.line } : {}),
        ...(entry.step ? { step: entry.step } : {}),
        ...(entry.writing ? { writing: true as const } : {}),
        ...(usage ? { usage } : {}),
      };
    }
    return out;
  }

  private turnCount = 0;

  private ownWorker(session: string, agent: string, owner: object): WorkerEntry | undefined {
    const entry = this.workerTurns.get(workerKey(session, agent));
    return entry && entry.owner === owner && entry.ended === undefined ? entry : undefined;
  }

  private pruneWorkers(): void {
    const now = Date.now();
    for (const [key, entry] of this.workerTurns) if (entry.ended !== undefined && now - entry.ended > WORKER_ENDED_MS) this.workerTurns.delete(key);
    while (this.workerTurns.size > MAX_SESSIONS) this.workerTurns.delete(this.workerTurns.keys().next().value!);
  }
}

/** How long an ended worker turn's tool count stays for the mod's poll (3 s) to take onto the card. */
export const WORKER_ENDED_MS = 60_000;

/** What the worker's turn would tell Claude Code of its size if it ended now (`contextUsage`, the final rule). */
export type LiveUsage = { input: number; cached: number; output: number };

/**
 * One worker turn as `/api/requests?session=` gives it (`workers[agentId]`): `turn` names the turn,
 * `at` when its step (or writing) began, `tools` agy's own tool calls in it; `ended` once it is over.
 */
export type WorkerLive = { turn: string; at: number; tools: number; ended?: true; line?: string; step?: StepInfo; writing?: true; usage?: LiveUsage };

type WorkerEntry = { session: string; agent: string; owner: object; turn: string; at: number; tools: number; line?: string; step?: StepInfo; writing?: true; usage?: () => LiveUsage | undefined; ended?: number };

const workerKey = (session: string, agent: string): string => `${session}\u0000${agent}`;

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
