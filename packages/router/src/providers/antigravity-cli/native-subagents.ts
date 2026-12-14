// agy's own subagents, read from agy's own files, for the mod's agents panel (ARCHITECTURE §4d-iii
// "Native subagents").
//
// With the provider's `nativeSubagents` on, agy may start subagents of its own (`invoke_subagent`).
// The call reaches ACP as a tool call that completes ~20 ms later with nothing of the subagent in it;
// the subagent's work is only in agy's brain folder. Measured 2026-12-10 on agy 1.5.28 (Gemini 4
// Hydrogen, two runs):
//
// - `brain/<parent>/.system_generated/subagents/<child>.json`, written ~0.1–0.3 s after the call:
//   `{conversationId, subagentDescriptor: {typeName, role}, state, spawnStepIndex, workspaceUris}`.
//   `state` stays `SUBAGENT_STATE_ALIVE` after the child goes idle and after a cancel: it says
//   nothing of whether the child runs.
// - `brain/<child>/.system_generated/logs/transcript_full.jsonl`: one line per finished step.
//   Step 0 is a `SYSTEM_MESSAGE` holding the parent's prompt; `PLANNER_RESPONSE` lines carry `model`
//   (agy's id with the thought level: `gemini-4-hydrogen-low`), token counts, and either
//   `tool_calls` (`[{name, args: {…, toolSummary}}]`) or `content` (its words); `GENERIC` lines are
//   tool results. A `PLANNER_RESPONSE` with words and no tool call is the child going idle.
// - `brain/<parent>/.system_generated/messages/<id>.json`: what the child sent the parent
//   (`send_message`: `sender` the child, `content` its words); agy's own "Subagent <child> has gone
//   idle. This was the subagent's most recent response: …" (`sender: "system"`,
//   `sourceMetadata.conversationId` the child; not sent when the child messaged the parent itself);
//   and on a cancel "[Notice] All your subagents and background tasks have been stopped …" (no child).
//
// Nothing here writes to agy's folders or sends anything to agy: it reads agy's own outputs.

import fs from "node:fs";
import path from "node:path";

export type NativeSubagentState = "running" | "done" | "stopped";

/** One of agy's own subagents as the mod's agents panel draws it (`/api/mod/worker-jobs` `native`). */
export type NativeSubagent = {
  /** agy's conversation id of the subagent. */
  id: string;
  /** agy's conversation id of the session that started it. */
  parent: string;
  /** The router's provider name, for the card's dot. */
  provider: string;
  /** The role agy gave it (`Role`); empty when none. */
  role: string;
  /** agy's `TypeName` (`self` for a copy of itself). */
  typeName: string;
  /** The model of its latest model call, by agy's id without the thought level. */
  model?: string;
  /** The thought level that call ran at (agy's id's suffix). */
  effort?: string;
  state: NativeSubagentState;
  startedAt: number;
  endedAt?: number;
  /** Tool calls it made. */
  tools: number;
  /** While it runs, its latest tool call in agy's own summary. */
  step?: string;
  /** What it was asked, bounded. */
  prompt?: string;
  /** Its last words to the parent, bounded. */
  report?: string;
};

const PROMPT_MAX = 4000;
const REPORT_MAX = 4000;
const STEP_MAX = 120;
/** Subagents listed per Claude Code session, newest kept. */
const MAX_LISTED = 24;
/** How long after a child ended its report may still come from the parent's messages (`read`). */
const REPORT_GRACE_MS = 10_000;
/** Parent sessions remembered per Claude Code session, and Claude Code sessions remembered. */
const MAX_PARENTS = 16;
const MAX_OWNERS = 200;
/** Bytes read of a transcript per poll at most; a longer backlog is read over the next polls. */
const READ_CHUNK = 1024 * 1024;
const LEVELS = ["low", "medium", "high", "xhigh", "max"];
const IDLE_NOTICE = /^Subagent (\S+) has gone idle\. This was the subagent's most recent response: ?([\s\S]*)$/;
const STOP_NOTICE = /^\[Notice\] All your subagents and background tasks have been stopped/;
const ID = /^[A-Za-z0-9-]{1,80}$/;

function bound(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function readJson(file: string): Record<string, unknown> | undefined {
  try { return asObject(JSON.parse(fs.readFileSync(file, "utf8"))); } catch { return undefined; }
}

/** agy's model id split from its thought level: `gemini-4-hydrogen-low` → hydrogen at low. */
export function splitAgyModel(id: string): { model: string; effort?: string } {
  const at = id.lastIndexOf("-");
  const level = at > 0 ? id.slice(at + 1) : "";
  return LEVELS.includes(level) ? { model: id.slice(0, at), effort: level } : { model: id };
}

/** The parent's prompt out of the child's first step (agy wraps it in a system message). */
function promptOf(content: string): string {
  const match = /content=([\s\S]*?)\n<\/SYSTEM_MESSAGE>/.exec(content);
  return match ? match[1]! : content;
}

/** What a child's transcript has said so far, read incrementally. */
type Transcript = {
  offset: number;
  partial: string;
  mtimeMs: number;
  size: number;
  firstAt?: number;
  prompt?: string;
  tools: number;
  model?: string;
  step?: string | undefined;
  words?: string;
  idle: boolean;
};

function readTranscript(file: string, was: Transcript | undefined): Transcript | undefined {
  let stat: fs.Stats;
  try { stat = fs.statSync(file); } catch { return was; }
  // A file that shrank was rewritten: read it again from the start.
  const t: Transcript = was && stat.size >= was.offset ? { ...was } : { offset: 0, partial: "", mtimeMs: 0, size: 0, tools: 0, idle: false };
  t.mtimeMs = stat.mtimeMs;
  t.size = stat.size;
  if (stat.size === t.offset) return t;
  let text: string;
  try {
    const fd = fs.openSync(file, "r");
    try {
      const length = Math.min(stat.size - t.offset, READ_CHUNK);
      const buffer = Buffer.alloc(length);
      const got = fs.readSync(fd, buffer, 0, length, t.offset);
      t.offset += got;
      text = t.partial + buffer.subarray(0, got).toString("utf8");
    } finally { fs.closeSync(fd); }
  } catch { return was; }
  const lines = text.split("\n");
  t.partial = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    let step: Record<string, unknown> | undefined;
    try { step = asObject(JSON.parse(line)); } catch { continue; }
    if (!step) continue;
    const at = Date.parse(str(step.created_at) ?? "");
    if (t.firstAt === undefined && Number.isFinite(at)) t.firstAt = at;
    const type = str(step.type);
    const content = str(step.content);
    if (step.step_index === 0 && type === "SYSTEM_MESSAGE" && content && t.prompt === undefined) t.prompt = bound(promptOf(content), PROMPT_MAX);
    if (type === "PLANNER_RESPONSE") {
      const model = str(step.model);
      if (model) t.model = model;
      const calls = Array.isArray(step.tool_calls) ? step.tool_calls.map(asObject).filter((c): c is Record<string, unknown> => !!c) : [];
      if (calls.length) {
        t.tools += calls.length;
        const first = calls[0]!;
        const summary = str(asObject(first.args)?.toolSummary);
        t.step = bound(summary || str(first.name) || "", STEP_MAX) || undefined;
        t.idle = false;
      } else if (content !== undefined) {
        t.words = content;
        t.step = undefined;
        t.idle = true;
      }
    } else if (type === "SYSTEM_MESSAGE" && step.step_index !== 0) {
      // A message woke it again (the parent wrote to it): it runs until its next idle answer.
      t.idle = false;
    }
  }
  return t;
}

/**
 * What is known of one spawn record, by its file: when it appeared (`spawnedAt`, the file's mtime when
 * first seen), its child's id and descriptor (read once), its transcript as read so far, and, once the
 * child is no longer running, its finished record (`final`) with the transcript size it was read at:
 * a finished child is not read again unless its transcript grows (agy woke it again) or its parent's
 * session is reopened.
 */
type ChildCache = {
  parent: string;
  spawnedAt: number;
  spawn?: { id: string; role: string; typeName: string };
  transcript?: Transcript | undefined;
  final?: NativeSubagent;
  finalSize?: number;
};

/** The parent's messages: what each child said last, and when agy stopped them all. */
function parentMessages(dir: string): { said: Map<string, { text: string; at: number }>; stoppedAt?: number } {
  const said = new Map<string, { text: string; at: number }>();
  let stoppedAt: number | undefined;
  let names: string[] = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith(".json") && n !== "read.json"); } catch { return { said }; }
  for (const name of names) {
    const msg = readJson(path.join(dir, name));
    if (!msg) continue;
    const content = str(msg.content) ?? "";
    const at = Date.parse(str(msg.timestamp) ?? "");
    const when = Number.isFinite(at) ? at : 0;
    const sender = str(msg.sender);
    let child: string | undefined;
    let text: string | undefined;
    if (sender === "system") {
      if (STOP_NOTICE.test(content)) { stoppedAt = Math.max(stoppedAt ?? 0, when); continue; }
      const idle = IDLE_NOTICE.exec(content);
      if (idle) { child = idle[1]; text = idle[2]; }
    } else if (sender) {
      child = sender;
      text = content;
    }
    if (!child || text === undefined) continue;
    const prior = said.get(child);
    if (!prior || when >= prior.at) said.set(child, { text, at: when });
  }
  return { said, ...(stoppedAt !== undefined ? { stoppedAt } : {}) };
}

type Parent = { id: string; provider: string; brain: string; endedAt?: number };

/**
 * Which agy sessions started subagents of their own for which Claude Code session, and what those
 * subagents are doing, read from agy's brain folder when the mod asks (`list`). Nothing is watched
 * between asks: the mod polls once a second while a turn or one of these runs.
 */
export class NativeSubagentWatch {
  private readonly owners = new Map<string, Parent[]>();
  /** Spawn records by file path. */
  private readonly children = new Map<string, ChildCache>();

  /** agy session `parent` (provider `provider`, brain folder `brain`) started a subagent for Claude Code session `owner`. */
  note(owner: string, parent: string, provider: string, brain: string): void {
    if (!ID.test(parent)) return;
    let list = this.owners.get(owner);
    if (!list) {
      list = [];
      this.owners.set(owner, list);
      if (this.owners.size > MAX_OWNERS) this.owners.delete(this.owners.keys().next().value!);
    }
    const known = list.find((p) => p.id === parent);
    if (known) {
      // A session reopened: its children's states are read again.
      if (known.endedAt !== undefined) for (const cache of this.children.values()) if (cache.parent === parent) delete cache.final;
      delete known.endedAt;
      return;
    }
    list.push({ id: parent, provider, brain });
    if (list.length > MAX_PARENTS) list.shift();
  }

  /** agy session `parent`'s process ended: its subagents, which ran in it, ended with it. */
  ended(parent: string, at = Date.now()): void {
    for (const list of this.owners.values()) {
      for (const p of list) if (p.id === parent && p.endedAt === undefined) p.endedAt = at;
    }
  }

  /** Whether `owner` has any agy session noted. */
  has(owner: string): boolean {
    return !!this.owners.get(owner)?.length;
  }

  /** Every subagent agy's sessions started for `owner`, newest first, at most MAX_LISTED. */
  list(owner: string): NativeSubagent[] {
    const parents = this.owners.get(owner);
    if (!parents?.length) return [];
    // Every spawn record, by when it appeared: only the newest MAX_LISTED are read at all.
    const found: { parent: Parent; file: string; cache: ChildCache }[] = [];
    for (const parent of parents) {
      const dir = path.join(parent.brain, parent.id, ".system_generated", "subagents");
      let names: string[] = [];
      try { names = fs.readdirSync(dir).filter((n) => n.endsWith(".json")); } catch { continue; }
      for (const name of names) {
        const file = path.join(dir, name);
        let cache = this.children.get(file);
        if (!cache) {
          let spawnedAt = Date.now();
          try { spawnedAt = fs.statSync(file).mtimeMs; } catch { /* just written */ }
          cache = { parent: parent.id, spawnedAt };
          this.children.set(file, cache);
          if (this.children.size > MAX_OWNERS * MAX_LISTED) this.children.delete(this.children.keys().next().value!);
        }
        found.push({ parent, file, cache });
      }
    }
    // The newest MAX_LISTED, and every older one not known to be finished: a running child is never left
    // out, or the mod would settle it as killed while it runs (red-team round 2, 2026-12-11). An older
    // record never read is read once to learn which it is; a finished one past the newest is not read again.
    const wanted = found.sort((a, b) => b.cache.spawnedAt - a.cache.spawnedAt).filter((entry, at) => at < MAX_LISTED || !entry.cache.final);
    const out: NativeSubagent[] = [];
    for (const parent of parents) {
      const mine = wanted.filter((entry) => entry.parent === parent);
      if (mine.length) out.push(...this.read(parent, mine));
    }
    // Only the finished are capped: every running child, then the newest finished up to MAX_LISTED in all.
    const newestFirst = (a: NativeSubagent, b: NativeSubagent): number => b.startedAt - a.startedAt;
    const running = out.filter((rec) => rec.state === "running");
    const finished = out.filter((rec) => rec.state !== "running").sort(newestFirst).slice(0, Math.max(0, MAX_LISTED - running.length));
    return [...running, ...finished].sort(newestFirst);
  }

  private read(parent: Parent, entries: readonly { file: string; cache: ChildCache }[]): NativeSubagent[] {
    const generated = path.join(parent.brain, parent.id, ".system_generated");
    // The parent's messages are read only when a child still needs them (one not finished).
    let messages: ReturnType<typeof parentMessages> | undefined;
    const out: NativeSubagent[] = [];
    for (const { file, cache } of entries) {
      if (!cache.spawn) {
        const spawn = readJson(file);
        const id = str(spawn?.conversationId);
        if (!spawn || !id || !ID.test(id)) continue;
        const descriptor = asObject(spawn.subagentDescriptor);
        cache.spawn = { id, role: bound(str(descriptor?.role) ?? "", 200), typeName: bound(str(descriptor?.typeName) ?? "", 80) };
      }
      const { id, role, typeName } = cache.spawn;
      const transcriptFile = path.join(parent.brain, id, ".system_generated", "logs", "transcript_full.jsonl");
      if (cache.final) {
        // Finished: its record stands while its transcript stays as it was read.
        let size = 0;
        try { size = fs.statSync(transcriptFile).size; } catch { /* none, as when it finished without one */ }
        if (size === cache.finalSize) {
          out.push(cache.final);
          continue;
        }
        delete cache.final;
      }
      messages ??= parentMessages(path.join(generated, "messages"));
      const { said, stoppedAt } = messages;
      cache.transcript = readTranscript(transcriptFile, cache.transcript);
      const t = cache.transcript;
      const lastAt = Math.round(t?.mtimeMs || cache.spawnedAt);
      let state: NativeSubagentState = t?.idle ? "done" : "running";
      let endedAt: number | undefined = t?.idle ? lastAt : undefined;
      // agy stopped its subagents (a cancel), or the process they ran in ended, after its last step, and
      // after the child was spawned: an earlier stop was another child's (red-team 2026-12-11).
      const stopped = [stoppedAt, parent.endedAt].filter((at): at is number => at !== undefined && at > cache.spawnedAt && at + 2000 >= lastAt);
      if (state === "running" && stopped.length) {
        state = "stopped";
        endedAt = Math.min(...stopped);
      }
      const message = said.get(id);
      const report = message && message.text.trim() ? message.text : t?.words;
      const split = t?.model ? splitAgyModel(t.model) : undefined;
      const record: NativeSubagent = {
        id,
        parent: parent.id,
        provider: parent.provider,
        role,
        typeName,
        ...(split ? { model: split.model, ...(split.effort ? { effort: split.effort } : {}) } : {}),
        state,
        startedAt: Math.round(Math.min(cache.spawnedAt, t?.firstAt ?? Infinity)),
        ...(endedAt !== undefined ? { endedAt } : {}),
        tools: t?.tools ?? 0,
        ...(state === "running" && t?.step ? { step: t.step } : {}),
        ...(t?.prompt ? { prompt: t.prompt } : {}),
        ...(report?.trim() ? { report: bound(report, REPORT_MAX) } : {}),
      };
      // A report taken from the child's own last words is final only once the parent's message about it
      // was read, or `REPORT_GRACE_MS` passed since it ended: agy writes that message (the child's
      // `send_message`, or its idle notice) a moment after the child's last step, and a record cached
      // before then kept the fallback for good (red-team round 2, 2026-12-11).
      const reportSettled = !!message || Date.now() - (endedAt ?? lastAt) >= REPORT_GRACE_MS;
      // A transcript read only in part (over READ_CHUNK) is not finished being read.
      if (reportSettled && state !== "running" && t && t.offset === t.size) {
        cache.final = record;
        cache.finalSize = t.size;
      } else if (reportSettled && state !== "running" && !t) {
        cache.final = record;
        cache.finalSize = 0;
      }
      out.push(record);
    }
    return out;
  }
}
