// What the Antigravity agent is told, and how a Claude Code conversation is recognised as the one an
// agy session already holds (ARCHITECTURE §4d-iii).
//
// Nothing of Claude Code's system prompt or tool definitions is passed on: only user-position text.
// A conversation is continued on its agy session when the history Claude Code sends (everything
// before the newest user message) normalises to exactly what the router recorded after the last
// turn it answered; otherwise the history is replayed, as text, into a fresh session.

import crypto from "node:crypto";

type Block = { type?: unknown; text?: unknown; source?: unknown };
type Message = { role?: unknown; content?: unknown };

export const REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
// The routing marker and the mod's ladder line are ClaudeRipple's own; Antigravity is not told them.
export const MARKER_LINE = /^\s*\[\[\s*(?:ripple|gpt)\s*:[^\]\n]*\]\][ \t]*/gm;
export const LADDER_LINE = /^\s*<!-- clauderipple-ladder \S+ -->[ \t]*\r?\n?/gm;

/** One normalised message: a role and its text, the way both a digest and a replay see it. */
export type Turn = { role: "user" | "assistant"; text: string };

function blocksOf(content: unknown): Block[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content.filter((block): block is Block => !!block && typeof block === "object") : [];
}

/**
 * A user message's text as the task extraction reads it: `<system-reminder>` sections, the routing
 * marker line and the mod's ladder line removed, each block trimmed. Images become `[image]` when
 * `images` is set (a replayed or digested history); the task itself sends them as image blocks.
 * Tool results and other blocks are dropped.
 */
export function userText(content: unknown, images = false): string {
  const parts: string[] = [];
  for (const block of blocksOf(content)) {
    if (block.type === "text" && typeof block.text === "string") {
      const text = block.text.replace(REMINDER, "").trim();
      if (text) parts.push(text);
    } else if (images && block.type === "image") parts.push("[image]");
  }
  return parts.join("\n\n").replace(LADDER_LINE, "").replace(MARKER_LINE, "").trim();
}

/** An assistant message's text, only trimmed: it is what the router streamed, as Claude Code kept it. */
export function assistantText(content: unknown): string {
  return blocksOf(content)
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("")
    .trim();
}

/** A message, normalised; undefined for one with no text at all (a tool exchange, an empty reply). */
export function normaliseMessage(message: unknown): Turn | undefined {
  const m = message as Message | null;
  if (!m || (m.role !== "user" && m.role !== "assistant")) return undefined;
  const text = m.role === "user" ? userText(m.content, true) : assistantText(m.content);
  return text ? { role: m.role, text } : undefined;
}

/** Index of the newest user message, or -1. */
export function newestUserIndex(messages: unknown): number {
  if (!Array.isArray(messages)) return -1;
  for (let i = messages.length - 1; i >= 0; i--) if ((messages[i] as Message | null)?.role === "user") return i;
  return -1;
}

/** Everything before the newest user message, normalised. */
export function historyOf(messages: unknown): Turn[] {
  const at = newestUserIndex(messages);
  if (at <= 0) return [];
  return (messages as unknown[]).slice(0, at).map(normaliseMessage).filter((turn): turn is Turn => !!turn);
}

export function digestTurns(turns: readonly Turn[]): string {
  return crypto.createHash("sha256").update(JSON.stringify(turns.map((turn) => [turn.role, turn.text]))).digest("hex");
}

/** The task: the newest user message's text, stripped as `userText` strips it. */
export function extractTask(messages: unknown): string | undefined {
  const at = newestUserIndex(messages);
  if (at < 0) return undefined;
  return userText((messages as Message[])[at]!.content) || undefined;
}

/** The newest user message's images, as ACP image blocks (base64 sources only). */
export function taskImages(messages: unknown): { type: "image"; mimeType: string; data: string }[] {
  const at = newestUserIndex(messages);
  if (at < 0) return [];
  const out: { type: "image"; mimeType: string; data: string }[] = [];
  for (const block of blocksOf((messages as Message[])[at]!.content)) {
    const source = block.source as { type?: unknown; media_type?: unknown; data?: unknown } | undefined;
    if (block.type === "image" && source?.type === "base64" && typeof source.media_type === "string" && typeof source.data === "string") {
      out.push({ type: "image", mimeType: source.media_type, data: source.data });
    }
  }
  return out;
}

/** Whether the newest user turn returns tool results: another model's agent loop in progress, not a task. */
export function answersToolCalls(messages: unknown): boolean {
  const at = newestUserIndex(messages);
  if (at < 0) return false;
  const content = (messages as Message[])[at]!.content;
  return Array.isArray(content) && content.some((block: Block) => block?.type === "tool_result");
}

/** How much replayed history a prompt carries, counted from the end. */
export const REPLAY_MAX_CHARS = 400_000;

/** `User:` / `Assistant:` lines of a history, the newest kept when it is longer than `max`. */
export function transcript(turns: readonly Turn[], max = REPLAY_MAX_CHARS): string {
  const lines: string[] = [];
  let size = 0;
  let cut = false;
  for (let i = turns.length - 1; i >= 0; i--) {
    const line = `${turns[i]!.role === "user" ? "User" : "Assistant"}: ${turns[i]!.text}`;
    if (size + line.length + 2 > max) {
      cut = true;
      break;
    }
    lines.unshift(line);
    size += line.length + 2;
  }
  if (cut) lines.unshift("[Earlier messages omitted.]");
  return lines.join("\n\n");
}

/** A fresh session's prompt: the history as context, then the task. The task alone when there is none. */
export function replayPrompt(history: readonly Turn[], task: string): string {
  if (!history.length) return task;
  return `Earlier in this conversation (for context):\n${transcript(history)}\n\nNow: ${task}`;
}

/** A compaction's single prompt: the conversation as text, then Claude Code's own instruction. */
export function compactionPrompt(history: readonly Turn[], instruction: string): string {
  return `Conversation to summarize:\n${transcript(history)}\n\n${instruction}`;
}

function textOfSystem(system: unknown): string {
  if (typeof system === "string") return system;
  return Array.isArray(system) ? system.map((block: Block) => (typeof block?.text === "string" ? block.text : "")).join("\n") : "";
}

// Claude Code 2.1.339's plan-mode reminders: "Plan mode is active. The user indicated that they do
// not want you to execute yet …" and the sparse "Plan mode still active (see full instructions …)".
const PLAN_MODE = /\bPlan mode (?:is |still )?active\b/;

/**
 * Whether Claude Code is in plan mode for this turn: its system prompt, or a `<system-reminder>` of
 * the newest user message, says so. Text the person typed does not count.
 */
export function planModeActive(json: { system?: unknown; messages?: unknown }): boolean {
  if (PLAN_MODE.test(textOfSystem(json.system))) return true;
  const at = newestUserIndex(json.messages);
  if (at < 0) return false;
  const reminders: string[] = [];
  for (const block of blocksOf((json.messages as Message[])[at]!.content)) {
    if (block.type === "text" && typeof block.text === "string") reminders.push(...(block.text.match(REMINDER) ?? []));
  }
  return reminders.some((reminder) => PLAN_MODE.test(reminder));
}

const PRIMARY_CWD = /^[ \t]*(?:-[ \t]*)?Primary working directory:[ \t]*(.+?)[ \t]*$/gm;
const OLDER_CWD = /^[ \t]*(?:-[ \t]*)?Working directory:[ \t]*(.+?)[ \t]*$/gm;

function lastMatch(pattern: RegExp, text: string): string | undefined {
  let found: string | undefined;
  for (const match of text.matchAll(pattern)) found = match[1];
  return found;
}

/**
 * The session's working directory, from the environment block Claude Code writes into the system
 * prompt (`# Environment` … ` - Primary working directory: /path`, or `<env>` … `Working directory:
 * /path` in older CLIs). A worktree-isolated worker is told its worktree there.
 *
 * Claude Code appends that block after an agent's own prompt, so it is read under the last
 * `# Environment` heading or `<env>` tag, and failing those from the last such line: an agent prompt
 * that mentions the main checkout comes earlier and must not send agy to the wrong checkout.
 */
export function workingDirectory(system: unknown): string | undefined {
  const text = textOfSystem(system);
  const block = Math.max(text.lastIndexOf("# Environment"), text.lastIndexOf("<env>"));
  if (block >= 0) {
    const section = text.slice(block);
    const found = section.matchAll(PRIMARY_CWD).next().value?.[1] ?? section.matchAll(OLDER_CWD).next().value?.[1];
    if (found) return found;
  }
  return lastMatch(PRIMARY_CWD, text) ?? lastMatch(OLDER_CWD, text);
}

// ---- Rendering agy's steps -----------------------------------------------------------------------

const ICONS: Record<string, string> = { edit: "✎", read: "📖", execute: "▶", search: "🔍", fetch: "🌐" };

function oneLine(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** A tool call agy started, as one progress line: its kind's icon and its title. */
export function toolLine(kind: unknown, title: unknown): string {
  const icon = (typeof kind === "string" && ICONS[kind]) || "•";
  return `${icon} ${oneLine(typeof title === "string" && title ? title : "tool")}`;
}

/** A tool call that failed: its title and the first line of the error agy reported. */
export function failedLine(title: string, error: string): string {
  const first = error.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
  return `✗ ${oneLine(title)}${first ? `: ${oneLine(first)}` : ""}`;
}

/** The text of a failed `tool_call_update`: its content's text, else a string raw output or its `error`. */
export function failureText(update: { content?: unknown; rawOutput?: unknown }): string {
  if (Array.isArray(update.content)) {
    for (const item of update.content as { type?: unknown; content?: { type?: unknown; text?: unknown } }[]) {
      if (item?.type === "content" && item.content?.type === "text" && typeof item.content.text === "string" && item.content.text.trim()) return item.content.text;
    }
  }
  const raw = update.rawOutput;
  if (typeof raw === "string") return raw;
  if (raw && typeof raw === "object") {
    const error = (raw as { error?: unknown; message?: unknown }).error ?? (raw as { message?: unknown }).message;
    if (typeof error === "string") return error;
  }
  return "";
}

/** A plan update as a short checklist. */
export function planLines(entries: unknown): string[] {
  if (!Array.isArray(entries)) return [];
  return entries
    .filter((entry): entry is { content: string; status?: unknown } => !!entry && typeof (entry as { content?: unknown }).content === "string")
    .map((entry) => `${entry.status === "completed" ? "☑" : "☐"} ${oneLine(entry.content)}`);
}
