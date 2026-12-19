// The host's one reducer of live activity (activityV1): what each Claude app session's mod pushes about its engine,
// folded into a per-session status line (SessionSummary.activity) and per-call tool rows (ActivityFrame), keyed by
// (session, scope, tool_use_id). Pure state plus callbacks: the host wires the pushes in (local-control.ts) and the
// fan-out out (main.ts → server.ts). Nothing here is written to disk; the transcript stays the durable history.
//
// Rules (phase-2-design.md §B): a newer producer (a restarted CLI or reloaded mod) replaces an older one, whose late
// pushes are refused; within one producer an older generation or an earlier sequence number is refused; a terminal
// tool state wins over a delayed `running`; a turn that ended is not revived by a delayed status; a status the mod has
// not renewed for `staleMs` is marked stale (no clock may run on it) and dropped after `dropMs`.
import type { SessionActivity, ToolActivity, ToolActivityState } from "./protocol.ts";
import type { ActivityInput, ActivityPush, ActivityStatusPush, ActivityToolPush } from "./desktop-observation.ts";
import { liveToolMeta } from "./tool-details.ts";
import { cutAtWord, redactCredentials } from "./tool-labels.ts";

/** The mod renews an active status at least this often (desktop-activity.ts HEARTBEAT_MS is 5 s). */
export const ACTIVITY_STALE_MS = 15_000;
export const ACTIVITY_DROP_MS = 120_000;
export const ACTIVITY_TOOLS_KEPT = 200;
export const ACTIVITY_SESSIONS_KEPT = 100;
const ENDED_KEPT = 16;
const RETIRED_KEPT = 16;
const SUMMARY_CHARS = 200;
const META_CHARS = 80;
/** The desktop spinner's words as every list watcher gets them: redacted like any call's words, one short line. */
export const CAPTION_CHARS = 120;

export interface ActivityChange {
  /** the status line changed (phase, tool, caption, stale): list watchers need a new summary */
  summary: boolean;
  /** the tool rows that changed, newest state each */
  tools: ToolActivity[];
  /** the rows held before were dropped (another conversation or producer took the session): a watcher replaces its
   * rows with the whole set (`snapshot`) rather than adding `tools` to them */
  reset?: true;
}

export interface ActivityStoreOptions {
  now?: () => number;
  /** One line a person reads for a call (sessions.ts `summarize`), from its safe input and the session's folder. */
  summarize: (tool: string, input: Record<string, unknown>, cwd: string) => string;
  onChange: (session: string, change: ActivityChange) => void;
  log?: (line: string) => void;
  staleMs?: number;
  dropMs?: number;
  toolsKept?: number;
  sessionsKept?: number;
}

interface Entry {
  producer: string;
  /** producers a newer one replaced for this session: refused from then on, whatever their clocks say */
  retired: string[];
  generation: number;
  seq: number;
  sentAt: number;
  heardAt: number;
  cwd: string;
  status: SessionActivity | null;
  ended: string[];
  tools: Map<string, ToolActivity>;
  revision: number;
}

/** `reset`: the host held nothing earlier of this producer for the session (it restarted, or dropped the session), so
 * the mod sends again the rows it had already sent. `running`: how many rows the host now holds as running for the
 * session (all of this producer's conversation): a mod that counts more of its own as sent and running resends them
 * (a lost answer to an earlier push, a dropped session). */
export type PushOutcome = { ok: true; reset?: true; running: number } | { ok: false; reason: "stale" };

const terminal = (state: ToolActivityState): boolean => state !== "running";
const keyOf = (scope: string, id: string): string => `${scope}\u0000${id}`;

export class ActivityStore {
  private readonly entries = new Map<string, Entry>();
  private readonly opts: ActivityStoreOptions;
  private readonly now: () => number;
  private sampleAt: number;
  private latencies: number[] = [];
  constructor(opts: ActivityStoreOptions) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
    this.sampleAt = this.now();
  }

  /** Folds one validated push for `session` (the host's id for it). Refused when it comes from an older producer, generation or sequence. */
  push(session: string, body: ActivityPush): PushOutcome {
    const now = this.now();
    let entry = this.entries.get(session);
    if (entry) {
      if (entry.producer === body.producer) {
        if (body.generation < entry.generation || body.seq <= entry.seq) return { ok: false, reason: "stale" };
      } else if (entry.retired.includes(body.producer) || body.sentAt < entry.sentAt) return { ok: false, reason: "stale" };
    }
    // The first push heard from this producer for the session, past its first: what it sent before is not held here.
    const reset = (!entry || entry.producer !== body.producer) && body.seq > 1;
    if (!entry) {
      entry = { producer: body.producer, retired: [], generation: body.generation, seq: body.seq, sentAt: body.sentAt, heardAt: now, cwd: body.cwd ?? "", status: null, ended: [], tools: new Map(), revision: 0 };
      this.entries.set(session, entry);
      this.bound();
    }
    // A newer producer (a restarted CLI, a reloaded mod) takes over: the one it replaced is refused from now on, so a
    // late flush of the outgoing one never takes the session back.
    const replaced = entry.producer !== body.producer;
    if (replaced) entry.retired = [...entry.retired.filter(p => p !== entry!.producer), entry.producer].slice(-RETIRED_KEPT);
    // A new conversation generation of the same producer (a /clear in place, a resume) starts from nothing.
    const restarted = !replaced && body.generation > entry.generation;
    Object.assign(entry, { producer: body.producer, generation: body.generation, seq: body.seq, sentAt: Math.max(entry.sentAt, body.sentAt), heardAt: now });
    if (body.cwd) entry.cwd = body.cwd;
    // Re-key the entry as most recently heard (the bound drops the least recently heard first).
    this.entries.delete(session);
    this.entries.set(session, entry);
    let summary = false;
    // The rows and status held are of a conversation (or a process) that is no longer this session's current one:
    // they are dropped, never shown in the next one (a call left running there would run on forever).
    const dropped = (restarted || replaced) && entry.tools.size > 0;
    if (restarted || replaced) {
      entry.tools.clear();
      if (restarted) entry.ended = [];
      if (entry.status) { entry.status = null; summary = true; }
    }
    if (entry.status?.stale) { const { stale: _, ...fresh } = entry.status; entry.status = fresh; summary = true; }
    if (body.status !== undefined) summary = this.foldStatus(entry, body.status, now) || summary;
    const clock = entry.status?.tool?.startedAt;
    const tools: ToolActivity[] = [];
    for (const row of body.tools ?? []) {
      const changed = this.foldTool(entry, row);
      if (changed) tools.push(changed);
    }
    // The line's clock stopped (an ask holds its call) or started again: list watchers need the new line.
    if (entry.status && entry.status.tool?.startedAt !== clock) summary = true;
    if (summary) { entry.revision++; if (entry.status) entry.status = { ...entry.status, revision: entry.revision }; }
    if (summary || tools.length || dropped) this.opts.onChange(session, { summary, tools, ...(dropped ? { reset: true as const } : {}) });
    if (this.opts.log && this.latencies.length < 100_000) this.latencies.push(Math.max(0, now - body.sentAt));
    const running = [...entry.tools.values()].filter(row => row.state === "running").length;
    return reset ? { ok: true, reset: true, running } : { ok: true, running };
  }

  /** The session's status line as list watchers see it, timed now; undefined when no main turn is observed. */
  activity(session: string): SessionActivity | undefined {
    const status = this.entries.get(session)?.status;
    return status ? { ...status, at: this.now() } : undefined;
  }

  /** What an attaching client starts from: the status and every kept tool row (oldest first). */
  snapshot(session: string): { activity: SessionActivity | null; tools: ToolActivity[] } {
    const entry = this.entries.get(session);
    return { activity: this.activity(session) ?? null, tools: entry ? [...entry.tools.values()] : [] };
  }

  /** Moves what the host holds under one id to another (a /clear in place that the host followed). */
  rename(from: string, to: string): void {
    const entry = this.entries.get(from);
    if (!entry || this.entries.has(to)) return;
    this.entries.delete(from);
    this.entries.set(to, entry);
  }

  /**
   * The session's id now names another conversation, at CLI session id `cli` (a /clear in place the host followed, the
   * record keeping its id): the status and rows held are the conversation before's and are dropped; what was already
   * heard under the new conversation's own id moves in. Watchers get the line again and attached clients a reset.
   */
  restart(session: string, cli: string): void {
    const before = this.entries.get(session);
    const carried = cli !== session ? this.entries.get(cli) : undefined;
    if (carried) {
      this.entries.delete(cli);
      this.entries.delete(session);
      // Above any revision a watcher holds for this id, so the carried line is never taken for an older one.
      carried.revision = Math.max(carried.revision, before?.revision ?? 0) + 1;
      if (carried.status) carried.status = { ...carried.status, revision: carried.revision };
      this.entries.set(session, carried);
    } else if (before && (before.status || before.tools.size)) {
      // The producer's clocks stay, so its next push folds in order (a new generation starts from nothing anyway).
      before.tools.clear();
      before.status = null;
      before.revision++;
    } else return;
    this.opts.onChange(session, { summary: true, tools: [], reset: true });
  }

  /** Marks a status no push renewed for `staleMs` stale, and drops it after `dropMs`. Called on the host's tick. */
  sweep(): void {
    const now = this.now();
    if (now - this.sampleAt >= 60_000) {
      this.sampleAt = now;
      const samples = this.latencies.sort((a, b) => a - b);
      this.latencies = [];
      const n = samples.length;
      if (n) this.opts.log?.(`[activity] push n=${n} p50=${samples[Math.floor(n / 2)]}ms p90=${samples[Math.floor(n * .9)]}ms max=${samples[n - 1]}ms`);
    }
    const staleMs = this.opts.staleMs ?? ACTIVITY_STALE_MS, dropMs = this.opts.dropMs ?? ACTIVITY_DROP_MS;
    for (const [session, entry] of this.entries) {
      if (!entry.status) continue;
      const silent = now - entry.heardAt;
      if (silent >= dropMs) entry.status = null;
      else if (silent >= staleMs && !entry.status.stale) entry.status = { ...entry.status, stale: true };
      else continue;
      entry.revision++;
      if (entry.status) entry.status = { ...entry.status, revision: entry.revision };
      this.opts.onChange(session, { summary: true, tools: [] });
    }
  }

  private foldStatus(entry: Entry, status: ActivityStatusPush | null, now: number): boolean {
    const before = entry.status;
    if (status === null) { entry.status = null; return before !== null; }
    if (status.phase === "idle") {
      // A session runs one main turn at a time, and pushes arrive in order: an end, of whichever turn, ends the one
      // shown too (it ended and another began and ended between two pushes, and the mod reports the newest end).
      const ended = [status.turnId, ...(before && before.turnId !== status.turnId ? [before.turnId] : [])];
      entry.ended = [...entry.ended.filter(turn => !ended.includes(turn)), ...ended].slice(-ENDED_KEPT);
      entry.status = null;
      return before !== null;
    }
    // A turn that ended is never revived by a status that arrives after its end.
    if (entry.ended.includes(status.turnId)) return false;
    const tool = status.tool ? this.describe(entry, status.tool.name, status.tool.input) : undefined;
    const running = status.tool ? entry.tools.get(keyOf("main", status.tool.id)) : undefined;
    // The spinner's words can quote a command or a path: they go to every list watcher, so they are redacted and cut
    // as a call's own words are.
    const caption = status.caption ? cutAtWord(redactCredentials(status.caption), CAPTION_CHARS) : "";
    const next: SessionActivity = {
      turnId: status.turnId, phase: status.phase, startedAt: status.startedAt, phaseAt: status.phaseAt,
      ...(status.tool && tool ? { tool: { id: status.tool.id, name: status.tool.name, ...tool, ...(running?.startedAt !== undefined ? { startedAt: running.startedAt } : {}) } } : {}),
      ...(caption ? { caption: { text: caption, source: "desktopRender" as const } } : {}),
      revision: entry.revision, at: now,
    };
    entry.status = next;
    return !before || before.turnId !== next.turnId || before.phase !== next.phase || before.phaseAt !== next.phaseAt
      || before.tool?.id !== next.tool?.id || before.tool?.meta !== next.tool?.meta || before.caption?.text !== next.caption?.text;
  }

  /** The words a call's row carries: its summary and the meta its live line says, both redacted and cut. */
  private describe(entry: Entry, name: string, input: ActivityInput | undefined): { summary: string; meta: string } {
    if (!input) return { summary: "", meta: "" };
    let summary = "";
    try { summary = this.opts.summarize(name, input, entry.cwd); } catch { summary = ""; }
    summary = cutAtWord(redactCredentials(summary), SUMMARY_CHARS);
    const meta = cutAtWord(redactCredentials(liveToolMeta(name, input, summary)), META_CHARS);
    return { summary, meta };
  }

  private foldTool(entry: Entry, row: ActivityToolPush): ToolActivity | null {
    const key = keyOf(row.scope, row.id);
    const old = entry.tools.get(key);
    const words = row.input ? this.describe(entry, row.name, row.input) : old ? { summary: old.summary, meta: old.meta } : { summary: "", meta: "" };
    if (old && terminal(old.state)) {
      // Terminal wins: a delayed `running` never reopens a call. A later terminal may refine an error into an
      // interruption (the abort is learnt at the turn's end) and may add times the first one lacked.
      const refine = row.state === "interrupted" && old.state === "error";
      const startedAt = row.untimed ? undefined : old.startedAt ?? row.startedAt, endedAt = old.endedAt ?? row.endedAt;
      if (row.state === "running" || (!refine && startedAt === old.startedAt && endedAt === old.endedAt)) return null;
      const { startedAt: _start, ...kept } = old;
      const next = this.timed({ ...kept, ...(refine ? { state: row.state } : {}), ...(startedAt !== undefined ? { startedAt } : {}), ...(endedAt !== undefined ? { endedAt } : {}) });
      entry.tools.set(key, next);
      return next;
    }
    // `untimed`: a permission ask holds the call, or it was refused: whatever start was held is not its run's. Otherwise
    // the start the mod sends is the call's (after an ask it is when the call started again, even when the pause and
    // the restart reach the host in one push); a row that names none keeps the one held.
    const startedAt = row.untimed ? undefined : row.startedAt ?? old?.startedAt;
    const turnId = row.turnId ?? old?.turnId;
    const next = this.timed({
      id: row.id, name: row.name, scope: row.scope, ...(turnId !== undefined ? { turnId } : {}),
      state: row.state, ...(row.reason ? { reason: row.reason } : {}), summary: words.summary || old?.summary || "", meta: words.meta || old?.meta || "",
      ...(startedAt !== undefined ? { startedAt } : {}), ...(row.endedAt !== undefined ? { endedAt: row.endedAt } : {}),
    });
    if (old && JSON.stringify(old) === JSON.stringify(next)) return null;
    entry.tools.set(key, next);
    if (!old) this.trim(entry);
    // The status line names the running call: its start is the line's clock (none while an ask holds the call).
    if (entry.status?.tool?.id === row.id && row.scope === "main" && next.startedAt !== entry.status.tool.startedAt) {
      const { startedAt: _start, ...tool } = entry.status.tool;
      entry.status = { ...entry.status, tool: { ...tool, ...(next.startedAt !== undefined ? { startedAt: next.startedAt } : {}) } };
    }
    return next;
  }

  private timed(row: ToolActivity): ToolActivity {
    if (row.startedAt === undefined || row.endedAt === undefined) { const { durationMs: _, ...rest } = row; return rest; }
    return { ...row, durationMs: Math.max(0, row.endedAt - row.startedAt) };
  }

  /** Keeps the newest rows: a finished call goes before a running one. */
  private trim(entry: Entry): void {
    const kept = this.opts.toolsKept ?? ACTIVITY_TOOLS_KEPT;
    while (entry.tools.size > kept) {
      const victim = [...entry.tools].find(([, row]) => terminal(row.state))?.[0] ?? entry.tools.keys().next().value!;
      entry.tools.delete(victim);
    }
  }

  private bound(): void {
    const kept = this.opts.sessionsKept ?? ACTIVITY_SESSIONS_KEPT;
    while (this.entries.size > kept) this.entries.delete(this.entries.keys().next().value!);
  }
}
