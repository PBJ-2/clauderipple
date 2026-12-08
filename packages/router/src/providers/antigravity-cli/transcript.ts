// What the Antigravity agent is told, and how a Claude Code conversation is recognised as the one an
// agy session already holds (ARCHITECTURE §4d-iii).
//
// Nothing of Claude Code's system prompt or tool definitions is passed on: only user-position text.
// A conversation is continued on its agy session when the history Claude Code sends (everything
// before the newest user message) normalises to exactly what the router recorded after the last
// turn it answered; otherwise the history is replayed, as text, into a fresh session.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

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

// Claude Code 2.1.339 sends its environment block (working directory, platform, skills, date) as a
// message of its own after the person's message, with role `system` (measured 2026-12-09 on a main
// session's request: `[user: reminders + prompt, system: "# Environment\nYou have been invoked in the
// following environment: …"]`). A subagent's request carries it the same way, after the deferred-tools
// notice in the same message ("The following deferred tools are now available via ToolSearch. …\n\n#
// Environment\n…", measured 2026-12-09 with a recording endpoint), so the heading is looked for
// anywhere in the message. It is context, not the task: it is never the task, never history, and only
// the place the working directory is read from when the system prompt has none. Only a `system`
// message is taken for it: a `user` message is always the person's, so text pasted there that happens
// to start with the same heading is the task, never the block.
const ENVIRONMENT_MESSAGE = /(?:^|\n)[ \t]*# Environment[ \t]*\r?\n\s*You have been invoked in the following environment/;

/** Whether `message` is Claude Code's environment block sent as a `system`-role message. */
export function isContextMessage(message: unknown): boolean {
  const m = message as Message | null;
  if (!m || m.role !== "system") return false;
  const blocks = blocksOf(m.content);
  if (!blocks.length || blocks.some((block) => block.type !== "text")) return false;
  const text = blocks.map((block) => (typeof block.text === "string" ? block.text.replace(REMINDER, "") : "")).join("\n").trim();
  return ENVIRONMENT_MESSAGE.test(text);
}

/** Index of the newest `user` message (the person's; Claude Code's environment block is a `system` one), or -1. */
export function newestUserIndex(messages: unknown): number {
  if (!Array.isArray(messages)) return -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if ((messages[i] as Message | null)?.role === "user") return i;
  }
  return -1;
}

/** Everything before the newest user message, normalised; `system` messages (the environment block) left out. */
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

const OMITTED = "[Earlier messages omitted.]";
const TRUNCATED = "[…truncated]";

/**
 * `User:` / `Assistant:` lines of a history, filled from the newest back up to `max` characters. The
 * message that does not fit whole keeps its end (marked `[…truncated]`) in the room left, so even one
 * oversized newest message leaves its most recent text rather than nothing.
 */
export function transcript(turns: readonly Turn[], max = REPLAY_MAX_CHARS): string {
  const lines: string[] = [];
  let size = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const label = `${turns[i]!.role === "user" ? "User" : "Assistant"}: `;
    const text = turns[i]!.text;
    if (size + label.length + text.length + 2 <= max) {
      lines.unshift(label + text);
      size += label.length + text.length + 2;
      continue;
    }
    const room = max - size - 2 - label.length - TRUNCATED.length - 1;
    let tail = room > 0 ? text.slice(-room) : "";
    // Not half of a surrogate pair at the cut.
    if (/^[\uDC00-\uDFFF]/.test(tail)) tail = tail.slice(1);
    if (tail) lines.unshift(`${label}${TRUNCATED} ${tail}`);
    if (!tail || i > 0) lines.unshift(OMITTED);
    break;
  }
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

// How Claude Code 2.1.339 tells an agent it runs in a worktree of its own (read from its binary and a
// recorded request, 2026-12-09):
// - `isolation: "worktree"` (and a session started in a worktree): its environment block says so in a
//   line of its own, " - This is a git worktree — an isolated copy of the repository. …", and its
//   ` - Primary working directory:` is the worktree;
// - a fork with worktree isolation: a user message of its own that starts "You've inherited the
//   conversation context above from a parent agent working in <parent>. You are operating in an
//   isolated git worktree at <worktree> — same relative file structure, separate working copy. …"
//   (the binary's pieces also spell the separator ", same relative file structure"; both are read);
// - a Workflow agent: its prompt's first line says "… (a separate working copy of the worktree at
//   `<worktree>`). Changes you make here do NOT affect the main working directory (`<main>`)."
// A user message is also where a brief quotes whatever it likes (a pasted log, an earlier agent's
// prompt), so a notice counts only in the place Claude Code puts it and only for a real worktree.
const WORKTREE_LINE = /^[ \t]*(?:-[ \t]*)?This is a git worktree\b/m;
const FORK_MARKER = /\bYou are operating in an isolated git worktree\b/;
const FORK_NOTICE = /^You've inherited the conversation context above from a parent agent working in [^\r\n]*?\. You are operating in an isolated git worktree at ([^\r\n]+?)(?: —|,) same relative file structure/;
const WORKFLOW_MARKER = /\ba separate working copy of the worktree\b/;
// Only the opening words of a Workflow agent's line are not known (the binary holds the notice from
// "` (a separate working copy" on): it must be on the block's first line, with no quotation before it.
const WORKFLOW_NOTICE = /^[^\r\n"“”]*?\(a separate working copy of the worktree at `([^`\r\n]+)`\)\. Changes you make here do NOT affect the main working directory \(`[^`\r\n]+`\)/;

function firstMatch(pattern: RegExp, text: string): string | undefined {
  return text.matchAll(pattern).next().value?.[1];
}

/**
 * Where a session's turns run: `dir`, and `worktree` when Claude Code said the agent works in an
 * isolated worktree. `worktree` without `dir` means it said so but its path could not be read: the
 * turn must not run anywhere else (the parent checkout least of all). `unsure` means a worktree
 * notice's words appear in the agent's messages but not as Claude Code writes one (quoted text, say),
 * or name no real worktree, and the environment block names none either: which worktree the agent
 * runs in cannot be told, so it is run in none.
 */
export type SessionFolder = { dir?: string; worktree?: true; unsure?: true };

/** What an environment block says, read under its last heading as `sessionFolder` describes. */
function environmentIn(text: string): SessionFolder | undefined {
  const block = Math.max(text.lastIndexOf("# Environment"), text.lastIndexOf("<env>"));
  const section = block >= 0 ? text.slice(block) : text;
  const inSection = block >= 0 ? firstMatch(PRIMARY_CWD, section) ?? firstMatch(OLDER_CWD, section) : undefined;
  if (WORKTREE_LINE.test(section)) {
    // The worktree is the block's own folder line; another line elsewhere may name the parent checkout.
    const dir = inSection ?? (block < 0 ? lastMatch(PRIMARY_CWD, text) ?? lastMatch(OLDER_CWD, text) : undefined);
    return { ...(dir ? { dir } : {}), worktree: true };
  }
  const dir = inSection ?? lastMatch(PRIMARY_CWD, text) ?? lastMatch(OLDER_CWD, text);
  return dir ? { dir } : undefined;
}

/** Whether `dir` is an absolute path to a git worktree: a folder whose `.git` is a file, not a folder. */
function isGitWorktree(dir: string): boolean {
  try {
    return path.isAbsolute(dir) && fs.statSync(dir).isDirectory() && fs.statSync(path.join(dir, ".git")).isFile();
  } catch {
    return false;
  }
}

/**
 * The worktree notices in a subagent's own messages: `genuine` holds each worktree a notice names
 * where Claude Code puts one (a text block that starts with a fork's notice, or whose first line
 * carries a Workflow agent's) and that is a real git worktree; `stray` says the notices' words appear
 * anywhere else, or name no real worktree.
 */
function worktreeNotices(messages: unknown[]): { genuine: Set<string>; stray: boolean } {
  const genuine = new Set<string>();
  let stray = false;
  for (const message of messages) {
    const m = message as Message | null;
    if (m?.role !== "user") continue;
    for (const block of blocksOf(m.content)) {
      if (block.type !== "text" || typeof block.text !== "string") continue;
      const text = block.text.replace(REMINDER, "").trim();
      if (!FORK_MARKER.test(text) && !WORKFLOW_MARKER.test(text)) continue;
      const dir = (FORK_NOTICE.exec(text) ?? WORKFLOW_NOTICE.exec(text))?.[1]?.trim().replace(/^`(.*)`$/, "$1");
      if (dir && isGitWorktree(dir)) genuine.add(dir);
      else stray = true;
    }
  }
  return { genuine, stray };
}

/**
 * Where the session's turn runs, from what Claude Code itself wrote:
 * - the environment block Claude Code writes (`# Environment` … ` - Primary working directory: /path`,
 *   or `<env>` … `Working directory: /path` in older CLIs), in the system prompt or in a `system`-role
 *   message (`isContextMessage`; Claude Code 2.1.339 sends it so, main session and subagents alike), the
 *   newest first. A block that says it is a worktree wins over everything else;
 * - else, for a subagent, a fork's or a Workflow agent's worktree notice in its own messages, only
 *   where Claude Code puts one and only for a real git worktree (`worktreeNotices`). The notice's words
 *   anywhere else (a pasted log, a quoted prompt), or naming no real worktree, are no folder: the turn
 *   is `unsure` and runs nowhere rather than in a guessed checkout. Two notices naming two worktrees
 *   are the same.
 *
 * Claude Code appends that block after an agent's own prompt, so it is read under the last
 * `# Environment` heading or `<env>` tag, and failing those from the last such line: an agent prompt
 * that mentions the main checkout comes earlier and must not send agy to the wrong checkout. Text in
 * the person's own messages is never read for the block, and a main session's never for a notice.
 */
export function sessionFolder(system: unknown, messages?: unknown, subagent = false): SessionFolder {
  const list = Array.isArray(messages) ? messages as unknown[] : [];
  const blocks = [textOfSystem(system)];
  for (let i = list.length - 1; i >= 0; i--) {
    if (isContextMessage(list[i])) blocks.push(blocksOf((list[i] as Message).content).map((block) => (typeof block.text === "string" ? block.text : "")).join("\n"));
  }
  const found = blocks.map(environmentIn).filter((env): env is SessionFolder => !!env);
  const worktree = found.find((env) => env.worktree);
  if (worktree) return worktree;
  if (subagent) {
    const notices = worktreeNotices(list);
    if (notices.genuine.size === 1 && !notices.stray) return { dir: [...notices.genuine][0]!, worktree: true };
    if (notices.genuine.size || notices.stray) return { worktree: true, unsure: true };
  }
  return found[0] ?? {};
}

/** The folder `sessionFolder` reads for a main session: undefined when there is none, or none readable. */
export function workingDirectory(system: unknown, messages?: unknown): string | undefined {
  return sessionFolder(system, messages).dir;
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
