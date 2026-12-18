// What the Antigravity agent is told, and how a Claude Code conversation is recognised as the one an
// agy session already holds (ARCHITECTURE §4d-iii).
//
// Nothing of Claude Code's system prompt or tool definitions is passed on: only user-position text.
// A conversation is continued on its agy session when the history Claude Code sends (everything
// before the newest user message) normalises to exactly what the router recorded after the last
// turn it answered; otherwise the history is replayed, as text, into a fresh session.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { StepInfo } from "./progress.ts";
import { answerLines, cardQuestions, isQuestionToolId } from "./question.ts";
import { isRouterToolId, planVerdict } from "./cards.ts";
import { withoutDeliverablePaths } from "./deliverables.ts";
import { type RelayImage, isRelayToolId, relayCalls, relayResultLine, relayToolOf } from "./relay.ts";
import { NOTICE_TAG, noticeIn, WORKER_REPORT_MAX } from "./workers.ts";
import { fieldOf, notificationSpans, withoutNotifications, withoutSpans } from "./notifications.ts";

type Block = { type?: unknown; text?: unknown; source?: unknown };
type Message = { role?: unknown; content?: unknown };

export const REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
/**
 * `text` without Claude Code's reminders: its notifications first, whole, by their structure (a report may
 * quote a reminder whose closing tag would end `REMINDER` early: notifications.ts), then the others.
 */
export const withoutReminders = (text: string): string => withoutNotifications(text).replace(REMINDER, "");
// The routing marker and the mod's ladder line are ClaudeRipple's own; Antigravity is not told them.
export const MARKER_LINE = /^\s*\[\[\s*(?:ripple|gpt)\s*:[^\]\n]*\]\][ \t]*/gm;
export const LADDER_LINE = /^\s*<!-- clauderipple-ladder \S+ -->[ \t]*\r?\n?/gm;
// Claude Code's echo of a slash command the person ran locally (`/model agy-gemini-4-neon` and its
// "Set model to …" output) rides in the next user message. It was handed to agy as part of the task
// on the first turn after a switch (2026-12-09); it is the app's bookkeeping, not the person's words.
export const LOCAL_COMMAND = /<(local-command-caveat|command-name|command-message|command-args|local-command-stdout|local-command-stderr)>[\s\S]*?<\/\1>/g;
// ClaudeRipple's own per-prompt eager-delegation note (packages/mod/hooks/modes.ts). Claude Code 2.1.335
// labels hook context by its hook: "<system-reminder>\nprompt.submit hook additional context:
// ClaudeRipple: delegate …\n</system-reminder>" (a desktop app session, 2026-12-10), so the note may
// follow that label on its line; requiring it at the line's start, agy never heard it.
const HOOK_LABEL = String.raw`(?:[A-Za-z][\w.:-]{0,60} hook additional context:[ \t]*)?`;
const EAGER_NOTE = new RegExp(String.raw`(?:^|\n)[ \t]*${HOOK_LABEL}ClaudeRipple(?: mode ([^\r\n]{1,60}))?: delegate everything except judgment and final review to ripple:auto\.[ \t]*(?:$|\r?\n)`);
const EAGER_NOTE_EXACT = new RegExp(String.raw`^${HOOK_LABEL}ClaudeRipple(?: mode ([^\r\n]{1,60}))?: delegate everything except judgment and final review to ripple:auto\.$`);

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
  const blocks = blocksOf(content);
  const multi = Array.isArray(content);
  const results = blocks.some((block) => block.type === "tool_result");
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    if (block.type === "text" && typeof block.text === "string") {
      // Claude Code's notes around a message the person sent mid-turn (`queuedWords`) are not their text:
      // dropped whole, by their structure, read or not (a pasted closing tag never leaves Claude Code's
      // sentences behind).
      // Claude Code's notifications go first, whole: a report may quote a note or a reminder (notifications.ts).
      const plain = withoutNotifications(block.text);
      const own = results ? withoutNotes(plain) : plain;
      const text = own.replace(REMINDER, "").replace(LOCAL_COMMAND, "").trim();
      if (multi && i > 0 && EAGER_NOTE_EXACT.test(text)) continue;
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
  // The router's stand-in for Claude Code's trailing notifications (`notificationTurn`): not in Claude Code's history.
  if ((m as Record<symbol, unknown>)[NOTIFICATION_TURN]) return undefined;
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
  // Claude Code's own message may carry blocks that are no text beside its text (a `tool_addition`, a tool's
  // definition that just became available: seen 2026-12-11 after a compaction, in the one message that held the
  // environment, scratchpad included). They carry no environment text and are left out; with none, it is no
  // block. Rejecting the message for them lost the scratchpad and the folder from that session's every request.
  const blocks = blocksOf(m.content).filter((block) => block.type === "text");
  if (!blocks.length) return false;
  const text = blocks.map((block) => (typeof block.text === "string" ? withoutReminders(block.text) : "")).join("\n").trim();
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

/**
 * The router's question cards in a message, as text for a transcript agy reads: an assistant
 * message's card is `You asked: "Q" (a / b)`, a user message's result for one `The person answered:
 * "Q": A`, in the router's own words (`answerLines`), never Claude Code's result text. Empty when the
 * message holds none.
 */
function cardText(message: Message, questions: ReadonlyMap<string, readonly string[]>, relayed: ReadonlyMap<string, string>): string {
  if (!Array.isArray(message.content)) return "";
  const lines: string[] = [];
  for (const block of message.content as (Block & { id?: unknown; name?: unknown; input?: unknown; tool_use_id?: unknown; is_error?: unknown; content?: unknown })[]) {
    // agy's calls of the Claude app's tools (relay.ts), and their results, in the router's words.
    if (message.role === "assistant" && block?.type === "tool_use" && isRelayToolId(block.id)) {
      const tool = typeof block.name === "string" ? relayToolOf(block.name) : undefined;
      lines.push(`You called ${tool?.name ?? "an app tool"} through the Claude app.`);
      continue;
    }
    if (message.role === "user" && block?.type === "tool_result" && isRelayToolId(block.tool_use_id)) {
      const text = typeof block.content === "string" ? block.content
        : Array.isArray(block.content) ? block.content.map((part: Block) => (part?.type === "text" && typeof part.text === "string" ? part.text : "")).join("\n") : "";
      lines.push(relayResultLine(relayed.get(block.tool_use_id as string), { toolUseId: block.tool_use_id as string, isError: block.is_error === true, text: text.trim() }).slice(0, 4000));
      continue;
    }
    if (message.role === "assistant" && block?.type === "tool_use" && isQuestionToolId(block.id)) {
      const asked = (block.input as { questions?: { question?: unknown; options?: { label?: unknown }[] }[] } | undefined)?.questions;
      const each = (Array.isArray(asked) ? asked : []).filter((q) => typeof q?.question === "string").map((q) => {
        const labels = Array.isArray(q.options) ? q.options.map((o) => o?.label).filter((l): l is string => typeof l === "string") : [];
        return `"${q.question as string}"${labels.length ? ` (${labels.join(" / ")})` : ""}`;
      });
      if (each.length) lines.push(`You asked: ${each.join("; ")}`);
    } else if (message.role === "user" && block?.type === "tool_result" && isQuestionToolId(block.tool_use_id)) {
      const text = typeof block.content === "string" ? block.content
        : Array.isArray(block.content) ? block.content.map((part: Block) => (part?.type === "text" && typeof part.text === "string" ? part.text : "")).join("\n") : "";
      if (block.is_error === true || !text.trim()) lines.push("The person closed your question without answering it.");
      else {
        const answers = answerLines(text, questions.get(block.tool_use_id as string) ?? []);
        lines.push(answers.length ? `The person answered: ${answers.join("; ")}` : "The person answered your question, but the answer could not be read.");
      }
    }
  }
  return lines.join("\n");
}

/** How much of a native tool call's input, its result, and a background agent's report a transcript keeps. */
const TOOL_INPUT_MAX = 300;
const TOOL_RESULT_MAX = 2_000;
const AGENT_REPORT_MAX = 4_000;

/** `text` cut to `max` characters, saying how much was left out. */
function bounded(text: string, max: number): string {
  const clean = text.trim();
  if (clean.length <= max) return clean;
  let head = clean.slice(0, max);
  if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
  return `${head} […${clean.length - head.length} more characters]`;
}

/** The fields of a tool call's input that say what it did (a command, a file, a pattern, a task), else its input as JSON. */
function callSummary(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const fields = input as Record<string, unknown>;
  const named = ["description", "command", "file_path", "path", "pattern", "url", "query", "prompt"]
    .filter((key) => typeof fields[key] === "string" && (fields[key] as string).trim())
    .map((key) => `${key}: ${(fields[key] as string).trim()}`);
  const text = named.length ? named.join("; ") : JSON.stringify(input);
  return bounded(text.replace(/\s+/g, " "), TOOL_INPUT_MAX);
}

/** A tool result's text: its text parts, `[image]` for each image, without Claude Code's reminders. */
function resultText(content: unknown): string {
  const parts = typeof content === "string" ? [content]
    : Array.isArray(content) ? content.map((part: Block) => (part?.type === "text" && typeof part.text === "string" ? part.text : part?.type === "image" ? "[image]" : "")) : [];
  return withoutReminders(parts.join("\n")).trim();
}

/** A native call as `nativeToolText` knows it: its name and input. */
type NativeCall = { name: string; input: unknown };

/**
 * Claude Code's own sentences that wrap a tool's output (read from Claude Code 2.1.339 transcripts,
 * 2026-12-11): instructions and bookkeeping for Claude, never the tool's output. Removed wherever they
 * stand; what is left is the tool's own output.
 */
const HARNESS_TEXT: readonly RegExp[] = [
  // Write / Edit: "File created successfully at: <path> (file state is current in your context — no need to Read it back)".
  / ?\(file state is current in your context[^)]*\)/g,
  // Edit: "The file <path> has been updated. Here's the result of running `cat -n` on a snippet of the edited file:".
  / Here's the result of running `cat -n` on a snippet of the edited file:/g,
  // A large output Claude Code saved to a file: its wrapper and pointer, the preview kept.
  /<\/?persisted-output>/g,
  /^Output too large \([^)]*\)\. Full output saved to: [^\n]*\n*(?:Preview \(first [^)]*\):\n)?/gm,
  // Claude Code's error tags around a tool's own error message.
  /<\/?tool_use_error>/g,
];

/** Claude Code's refusal of a tool call on the person's word, and its wording for an interrupt (2.1.339). */
const REFUSED = /^The user doesn't want to (?:proceed with this tool use|take this action right now)\b/;
const SAID = /the user said:\s*\n?([\s\S]*)$/;
const TOOL_INTERRUPTED = /^\[Request interrupted by user[^\]]*\]/;
const DENIED_BY_RULE = /^Permission to use \S+ has been denied\b/;
const HOOK_BLOCKED = /^(?:PreToolUse:\S+ hook |Hook \S+ )/;

/** The tools whose result is the person's decision on a card Claude Code showed: their result is told as that decision. */
const PERSON_CARDS = new Set(["AskUserQuestion", "ExitPlanMode"]);
/** Claude Code's own bookkeeping tools: their result is only Claude Code's acknowledgement, never told. */
const BOOKKEEPING = new Set(["TodoWrite", "TaskCreate", "TaskUpdate", "EnterPlanMode"]);
/** Claude Code's subagent tools: an async start's result is Claude Code's metadata only; a report keeps the agent's words. */
const AGENT_TOOLS = new Set(["Agent", "Task"]);

/** The person's own words in a refusal Claude Code labels as theirs, if any. */
function refusalWords(text: string): string | undefined {
  const said = SAID.exec(text)?.[1]?.trim();
  return said ? bounded(said, TOOL_RESULT_MAX) : undefined;
}

/**
 * What the person decided on a native card (AskUserQuestion, ExitPlanMode), in the router's words:
 * their answers (question, chosen label, note), or their verdict on the plan. None of Claude Code's
 * sentences around them ("You can now continue with these answers in mind", "You can now start
 * coding") is told.
 */
function personCardLine(call: NativeCall, text: string, isError: boolean): string {
  if (call.name === "AskUserQuestion") {
    if (isError || !text) {
      const said = REFUSED.test(text) ? refusalWords(text) : undefined;
      return `The person closed the assistant's question without answering it${said ? `, saying: ${said}` : "."}`;
    }
    const asked = (call.input as { questions?: { question?: unknown }[] } | undefined)?.questions;
    const questions = (Array.isArray(asked) ? asked : []).map((q) => q?.question).filter((q): q is string => typeof q === "string");
    const answers = answerLines(text, questions);
    return answers.length ? `The person answered the assistant's question: ${bounded(answers.join("; "), TOOL_RESULT_MAX)}` : "The person answered the assistant's question, but the answer could not be read.";
  }
  // ExitPlanMode: approved, with the plan as approved; or refused, with the person's words if any.
  const verdict = planVerdict({ text, isError }, "");
  if (verdict.kind === "approved") return `The person approved the assistant's plan.${verdict.edited ? ` The plan as approved: ${bounded(verdict.edited, TOOL_RESULT_MAX)}` : ""}`;
  const said = REFUSED.test(text) ? refusalWords(text) : verdict.feedback ? bounded(verdict.feedback, TOOL_RESULT_MAX) : undefined;
  return `The person did not approve the assistant's plan${said ? `, saying: ${said}` : "."}`;
}

/**
 * A native tool's result in the router's words: only the tool's own output (`HARNESS_TEXT` and
 * reminders removed), bounded. Claude Code's refusals, interrupts and rule or hook denials are told
 * as what happened, with the person's words when Claude Code labels some as theirs; a card tool's
 * result is the person's decision (`personCardLine`); a bookkeeping tool's is only that it was done;
 * a subagent start's is only that it started.
 */
function nativeResultLine(call: NativeCall | undefined, content: unknown, isError: boolean): string {
  const name = call?.name ?? "a tool";
  const raw = resultText(content);
  if (call && PERSON_CARDS.has(call.name)) return personCardLine(call, raw, isError);
  if (REFUSED.test(raw)) {
    const said = refusalWords(raw);
    return `The person refused ${name}${said ? `, saying: ${said}` : "."}`;
  }
  if (TOOL_INTERRUPTED.test(raw)) return `The person interrupted ${name}.`;
  if (isError && DENIED_BY_RULE.test(raw)) return `${name} was denied by a permission rule.`;
  if (isError && HOOK_BLOCKED.test(raw)) return `${name} was blocked by a hook.`;
  if (call && BOOKKEEPING.has(call.name)) return isError ? `${name} failed.` : `${name} was done.`;
  let text = raw;
  if (call && AGENT_TOOLS.has(call.name)) {
    // An async start is Claude Code's metadata only (its agent id and instructions for Claude).
    if (/^Async agent launched\b/.test(text)) return `${name} started a background agent.`;
    // A finished agent's report, without Claude Code's id line and usage block after it.
    text = text.replace(/<usage>[\s\S]*?<\/usage>/g, "").replace(/^agentId: [^\n]*$/gm, "").trim();
  }
  for (const pattern of HARNESS_TEXT) text = text.replace(pattern, "");
  text = text.trim();
  return isError ? `${name} failed${text ? `: ${bounded(text, TOOL_RESULT_MAX)}` : "."}` : `${name} returned${text ? `: ${bounded(text, TOOL_RESULT_MAX)}` : " nothing."}`;
}

/**
 * The tool work a message holds that ran in Claude Code itself (any call that is not the router's card),
 * as text in the router's own words: what the assistant ran, and what came back, each bounded. A replay
 * tells it so the work done before a switch to agy is not lost; it is context, never a call agy makes.
 * Never Claude Code's own text: a result is reduced to the tool's own output or the person's decision
 * (`nativeResultLine`).
 */
function nativeToolText(message: Message, tools: ReadonlyMap<string, NativeCall>): string {
  if (!Array.isArray(message.content)) return "";
  const lines: string[] = [];
  for (const block of message.content as (Block & { id?: unknown; name?: unknown; input?: unknown; tool_use_id?: unknown; is_error?: unknown; content?: unknown })[]) {
    if (message.role === "assistant" && block?.type === "tool_use" && !isRouterToolId(block.id)) {
      const summary = callSummary(block.input);
      lines.push(`The assistant ran the tool ${typeof block.name === "string" ? block.name : "(unnamed)"}${summary ? ` (${summary})` : ""}.`);
    } else if (message.role === "user" && block?.type === "tool_result" && !isRouterToolId(block.tool_use_id)) {
      lines.push(nativeResultLine(tools.get(block.tool_use_id as string), block.content, block.is_error === true));
    }
  }
  return lines.join("\n");
}

/** Every native tool call's name and input by its id, for its result's line. */
function toolNames(messages: unknown): Map<string, NativeCall> {
  const names = new Map<string, NativeCall>();
  if (!Array.isArray(messages)) return names;
  for (const message of messages as Message[]) {
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const block of message.content as { type?: unknown; id?: unknown; name?: unknown; input?: unknown }[]) {
      if (block?.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") names.set(block.id, { name: block.name, input: block.input });
    }
  }
  return names;
}

/** A message's text, its blocks joined, as notifications are read from it. */
const rawOf = (message: Message): string => blocksOf(message.content).map((block) => (typeof block.text === "string" ? block.text : "")).join("\n");

/**
 * A background agent's end as Claude Code reports it (`<task-notification>`, in a message of its own, often
 * `system`): only its summary, status and report, in the router's words; Claude Code's notes around it are not told.
 */
function notificationText(message: Message): string {
  return notificationItems(message).map((item) => item.text).join("\n");
}

/**
 * Each `<task-notification>` in `message`: what agy is told of it (`text`) and its key (`id`). The key is the
 * task id with a hash of what the notification says (status, summary, result, event), never the id alone:
 * Claude Code sends "<agent> is waiting on its own background work" and later "<agent> finished" under the
 * same task id, and a running Monitor one event after another (red-team 2026-12-11: the finished one was
 * taken for one already told, and agy never heard it). A block naming none of those is hashed whole.
 *
 * An event (an `<event>` and no status) is a message of its own whatever it says: a Monitor's `ready` twice is
 * two events, so its key also holds `position`, where the message stands in the conversation, and its place
 * among the message's blocks (red-team round 2, 2026-12-11: the second `ready` was taken for the first). The
 * same request again holds it at the same place, so it is still told once.
 *
 * An agent that ended its turn with background work of its own still running says so in its `<note>` or in its
 * summary ("<agent> is waiting on its own background work"): it did not end, and may report again, which agy is
 * told in those words, with what it has so far.
 */
function notificationItems(message: Message, position = 0, worker?: NotifiedWorker): NoteItem[] {
  return itemsOf(notificationSpans(rawOf(message)).flatMap((span) => span.bodies), position, worker);
}

/**
 * `notificationItems` of notification bodies (between their tags, bounded by Claude Code's structure:
 * notifications.ts). The report and an event run to their last closing tag: the agent's words may quote it.
 */
function itemsOf(bodies: readonly string[], position: number, worker?: NotifiedWorker): NoteItem[] {
  const items: NoteItem[] = [];
  for (const body of bodies) {
    const tagIn = (tag: string): string | undefined => fieldOf(body, tag);
    const summary = tagIn("summary");
    const status = tagIn("status");
    const result = fieldOf(body, "result", true);
    const event = fieldOf(body, "event", true);
    const waiting = !event && (WAITING_NOTE.test(tagIn("note") ?? "") || WAITING_SUMMARY.test(summary ?? ""));
    const label = summary && waiting ? summary.replace(WAITING_SUMMARY, "") : summary;
    const named = label ? ` (${bounded(label, TOOL_INPUT_MAX)})` : "";
    // One of agy's own workers started as a Claude Code agent (workers.ts `launchRequest`): told as the mod's
    // path tells a worker's report ("Worker '<description>' finished (<status>): <report>"), with its job id.
    const said = [status, summary, result, event].some((part) => part !== undefined) ? JSON.stringify([status ?? null, summary ?? null, result ?? null, event ?? null]) : body;
    const hash = crypto.createHash("sha256").update(said).digest("hex").slice(0, 24);
    const taskId = tagIn("task-id");
    const outputFile = tagIn("output-file");
    const expired = /^\s*\[Monitor expired after\b/i.test(event ?? "");
    const task = expired || !!event || /^(?:Monitor\b|Background command\b|Background shell\b|Shell command\b)/i.test(summary ?? "");
    const key = taskId && /^[\w-]+$/.test(taskId) ? ` [task ${taskId}]` : "";
    const output = outputFile && !/[\r\n]/.test(outputFile) ? ` Output file: ${bounded(outputFile, 1024)}` : "";
    const place = event && !status && !expired ? `@${position}.${items.length}` : "";
    const id = taskId ? `${taskId}:${hash}${place}` : `sha:${hash}${place}`;
    // The key goes with the lookup: a worker agy stopped is dropped only for what first came after the stop (workers.ts
    // `launchedWorker`), so an earlier report stays in a replay or a compaction.
    // The report goes with it for a worker whose agy is another session's (a fork took it over): kept for that agy, not told here.
    const mine = !event || status ? worker?.({ toolUseId: tagIn("tool-use-id"), taskId, noteId: id, ...(waiting ? {} : { report: { status: status ?? "completed", text: result ?? "" } }) }) : undefined;
    const who = mine ? `Worker '${bounded(mine.description, TOOL_INPUT_MAX)}' (job ${mine.jobId})` : "";
    // A running Monitor's event comes with no status: the task reported something, and nothing ended.
    // agy's own worker's report is its whole report, up to the mod bridge's cap (`WORKER_REPORT_MAX`), as that
    // path hands it (red-team 2026-12-11: cut to 4,000 characters here).
    // A worker agy asked to stop (`stop_workers`), or one whose agy is another session's (`elsewhere`: its report is kept
    // for that agy): what it reports is not told. The item keeps its key and is `dropped`, so a turn of nothing else is
    // one agy already has (`notesTold`), never one with no task.
    const unsaid = !!(mine?.stopped || mine?.elsewhere);
    const text = unsaid ? "" : mine
      ? waiting
        ? `${who} paused while background work of its own is still running; it has not finished and will report again.${result ? ` Its report so far: ${bounded(result, WORKER_REPORT_MAX)}` : ""}`
        : `${who} finished (${status ?? "completed"}): ${result ? bounded(result, WORKER_REPORT_MAX) : "(no report)"}`
      : expired
        ? `A background monitor${named}${key} expired: ${bounded(event!, AGENT_REPORT_MAX)}`
      : event && !status
        ? `A background task${named}${key} reported an event: ${bounded(event, AGENT_REPORT_MAX)}`
        : task
          ? `A background task${named}${key} ${status ? "ended: " + status : "reported an update"}.${output}${result || event ? " Report: " + bounded(result || event!, AGENT_REPORT_MAX) : ""}`
        : waiting
          ? `A background agent${named} paused while background work of its own is still running; it did not end and may report again.${result ? ` Its result so far: ${bounded(result, AGENT_REPORT_MAX)}` : ""}`
          : `A background agent${named} ended${status ? `: ${status}` : ""}.${result ? ` Its report: ${bounded(result, AGENT_REPORT_MAX)}` : ""}`;
    // What the notification is about, for the person: agy's worker by its description, else Claude Code's summary.
    const about = mine ? mine.description : label;
    items.push({ id, text, ...(about ? { label: bounded(about, TOOL_INPUT_MAX) } : {}), ...(unsaid ? { dropped: true as const } : {}), ...(mine?.elsewhere ? { elsewhere: true as const } : {}) });
  }
  return items;
}

/** A notification as it is told: its key, its words, and `dropped` when it is not told at all (a stopped worker's). */
export type NoteItem = { id: string; text: string; /** What it is about, for the person (a worker's description, Claude Code's summary). */ label?: string; dropped?: true; /** Dropped because the worker's agy is another session's (a fork took it over): its report is kept for that agy. */ elsewhere?: true };

/** What agy is told of `items`: the words of those not dropped. */
export function noteText(items: readonly NoteItem[]): string {
  return items.map((item) => item.text).filter(Boolean).join("\n");
}

/** agy's worker a notification is about (by the `Agent` call that started it, or its agent id), if it is one. */
export type NotifiedWorker = (ids: { toolUseId?: string | undefined; taskId?: string | undefined; noteId?: string | undefined; report?: { status: string; text: string } | undefined }) => { jobId: string; description: string; stopped?: true; elsewhere?: true } | undefined;

/** Claude Code's note on an agent that ended its turn with background work of its own still running (measured 2026-12-11), and its summary's ending. */
const WAITING_NOTE = /stopped with background work of its own still running/i;
const WAITING_SUMMARY = /\s*\bis waiting on its own background work\s*$/i;

/**
 * A user message that holds nothing but Claude Code's `<task-notification>` blocks (text only, reminders
 * aside): Claude Code's own words about background work, never the person's.
 */
function onlyNotifications(message: Message | undefined): boolean {
  if (message?.role !== "user") return false;
  const blocks = blocksOf(message.content);
  if (!blocks.length || blocks.some((block) => block.type !== "text")) return false;
  // Claude Code 2.1.341 wraps each notification in a reminder of its own ("<system-reminder>\n[SYSTEM
  // NOTIFICATION - NOT USER INPUT]\n…<task-notification>…</task-notification>\n</system-reminder>", measured
  // 2026-12-11 with an isolated `claude -p` whose background agents woke the idle session): such a reminder
  // counts as its notifications; any other reminder is dropped, as before. Each is bounded by Claude Code's
  // structure (`notificationSpans`), never by a closing tag its report quotes (red-team round 2, 2026-12-11).
  const raw = rawOf(message);
  const spans = notificationSpans(raw);
  return spans.length > 0 && !withoutSpans(raw, spans).replace(REMINDER, "").trim();
}

/**
 * Marks the user message `notificationTurn` puts in a request for Claude Code's trailing notifications: it
 * is the router's, so it is no turn of the history (`normaliseMessage`). Claude Code's next request holds the
 * notifications as the `system` message they came in, which a history leaves out too: the digests agree.
 */
export const NOTIFICATION_TURN = Symbol("clauderipple.notificationTurn");

/**
 * A turn Claude Code started from background-work notifications alone (saju-app, 2026-12-11 03:44 KST:
 * refused "no task text", and an older user message would have been the task). Two shapes: `system`
 * messages holding `<task-notification>` blocks after the newest reply, which itself follows the newest
 * user message (Claude Code 2.1.339 sends a notification as a `system` message of its own); or a newest
 * user message holding nothing but such blocks. `text` is what agy is told, in the router's words
 * (`notificationText`); `ids` the notifications' keys (`notificationItems`); `items` each one's key and text,
 * so a turn tells only those not told before. For the first shape `messages` is the request with a user
 * message of the router's (`NOTIFICATION_TURN`) before those notifications, so the newest user message is
 * this turn and the history is the conversation up to its newest reply.
 */
export function notificationTurn(messages: unknown, worker?: NotifiedWorker): { text: string; ids: string[]; items: NoteItem[]; messages?: unknown[] } | undefined {
  if (!Array.isArray(messages)) return undefined;
  const list = messages as Message[];
  const at = newestUserIndex(list);
  if (at >= 0 && onlyNotifications(list[at])) {
    const items = notificationItems(list[at]!, at, worker);
    const text = noteText(items);
    return items.length ? { text, ids: items.map((item) => item.id), items } : undefined;
  }
  let reply = -1;
  for (let i = list.length - 1; i > at; i--) if (list[i]?.role === "assistant") { reply = i; break; }
  if (reply < 0) return undefined;
  const notes = list.map((message, i) => ({ message, i })).filter(({ message, i }) => i > reply && message?.role === "system" && !!notificationText(message));
  if (!notes.length) return undefined;
  const items = notes.flatMap(({ message, i }) => notificationItems(message, i, worker));
  const text = noteText(items);
  const turn = { role: "user", content: [{ type: "text", text }], [NOTIFICATION_TURN]: true };
  const first = notes[0]!.i;
  return { text, ids: items.map((item) => item.id), items, messages: [...list.slice(0, first), turn, ...list.slice(first)] };
}

/**
 * The notifications Claude Code wrapped in reminders of their own (2.1.341: "<system-reminder>\n[SYSTEM
 * NOTIFICATION - NOT USER INPUT]…<task-notification>…") anywhere in a user message: beside its text, inside a
 * tool result's content (where Claude Code also puts the person's queued messages). A reminder that is Claude
 * Code's note around the person's queued message is theirs, never a notification, whatever it quotes; a
 * notification's report quoting that note, or a whole reminder, is still the report (`notificationSpans`;
 * red-team round 2, 2026-12-11: the first skipped the notification, the second leaked the rest as the person's).
 */
function remindedNotifications(message: Message, position: number, worker?: NotifiedWorker): NoteItem[] {
  const texts: string[] = [];
  for (const block of blocksOf(message.content) as (Block & { content?: unknown })[]) {
    if (block?.type === "text" && typeof block.text === "string") texts.push(block.text);
    else if (block?.type === "tool_result") {
      if (typeof block.content === "string") texts.push(block.content);
      else if (Array.isArray(block.content)) for (const part of block.content as Block[]) if (part?.type === "text" && typeof part.text === "string") texts.push(part.text);
    }
  }
  const bodies = texts.flatMap((text) => notificationSpans(text).filter((span) => span.wrapped).flatMap((span) => span.bodies));
  return bodies.length ? itemsOf(bodies, position, worker) : [];
}

/**
 * Claude Code's notifications that came beside something else (red-team 2026-12-11: they were lost there):
 * in the newest user message beside a card's result, the person's words or Claude Code's compaction summary
 * (`remindedNotifications`), and Claude Code 2.1.339's `system` notifications after the newest reply. Claude
 * Code never sends them again, so whatever runs agy for this request tells them, once (`Binding.notes`).
 * Undefined when there are none, or when the request is a notification turn (`notificationTurn`).
 */
export function notificationsBeside(messages: unknown, worker?: NotifiedWorker): { text: string; ids: string[]; items: NoteItem[] } | undefined {
  if (!Array.isArray(messages)) return undefined;
  const list = messages as Message[];
  const at = newestUserIndex(list);
  if (at < 0 || onlyNotifications(list[at])) return undefined;
  const items = remindedNotifications(list[at]!, at, worker);
  let reply = -1;
  for (let i = list.length - 1; i >= 0; i--) if (list[i]?.role === "assistant") { reply = i; break; }
  for (let i = reply + 1; i < list.length; i++) if (list[i]?.role === "system") items.push(...notificationItems(list[i]!, i, worker));
  if (!items.length) return undefined;
  return { text: noteText(items), ids: items.map((item) => item.id), items };
}

/** A user message's text blocks, joined. */
function textOf(message: Message): string {
  return blocksOf(message.content).map((block) => (block.type === "text" && typeof block.text === "string" ? block.text : "")).join("\n");
}

/**
 * How Claude Code frames a plugin's `$.prompt.submit` that is not `asUser` (its engine types: "The <name>
 * plugin sent a message: ..."); `ripple` is the mod's plugin name (packages/mod/.claude-plugin/plugin.json).
 */
const PLUGIN_FRAME = /^The ripple plugin sent a message:[ \t]*\n?/;
/**
 * The paragraph Claude Code puts after a plugin's message (2.1.339, measured 2026-12-11 with an isolated
 * `claude -p` and a recording endpoint: "\n\nThis is how Claude Code surfaces a prompt a plugin submits between
 * turns — it starts this turn in the user's place. Address the message above."). Claude Code's own words, never
 * agy's: it is dropped after the router's closing tag. Only that one-line paragraph, opening with Claude Code's own
 * "This is how Claude Code" and ending the message, goes, so a person who pastes a notification and asks about it
 * below keeps their question (and anything after a blank line keeps the message from being a notification).
 */
const PLUGIN_FRAME_TAIL = new RegExp(`(</${NOTICE_TAG}>)\\n\\nThis is how Claude Code [^\\n]*$`);

/**
 * The mod's worker notification when a user message is exactly that and nothing else: Claude Code's frame
 * for this plugin's message, then the router's tag spanning the rest (its reminders aside). A tag the
 * person typed, quoted or pasted, alone or among their words, is not one (red-team 2026-12-11: quoting a
 * notification swallowed the person's message).
 */
function framedNotice(message: Message | undefined): FramedNotice | undefined {
  if (message?.role !== "user") return undefined;
  const blocks = blocksOf(message.content);
  if (blocks.some((block) => block.type !== "text")) return undefined;
  const whole = framedText(textOf(message));
  if (whole) return whole;
  // After a compaction that kept no message verbatim, Claude Code joins its summary message and the next user
  // message into one (`compactedOpening`): the summary's own text block first, then the plugin's framed message.
  // Only Claude Code's summary, opening its block, is such a prefix; the rest must be the framed notification
  // whole, so the person's typed text still never parses (red-team round 2, 2026-12-11: such a notification
  // went to agy as the person's words, Claude Code's frame and paragraph included).
  const first = blocks.findIndex((block) => typeof block.text === "string" && !!userText(block.text));
  if (first < 0 || !CLAUDE_SUMMARY_OPENING.test(userText((blocks[first] as { text: string }).text))) return undefined;
  const rest = framedText(blocks.slice(first + 1).map((block) => (typeof block.text === "string" ? block.text : "")).join("\n"));
  const summary = rest ? normaliseMessage({ role: "user", content: blocks.slice(0, first + 1) }) : undefined;
  return rest && summary ? { ...rest, summary } : undefined;
}

/** A worker notification and, when Claude Code joined it to its compaction summary, that summary. */
type FramedNotice = { jobs: string[]; text: string; summary?: Turn };

/** Claude Code's frame for this plugin's message, then the router's tag spanning the rest (reminders aside). */
function framedText(raw: string): { jobs: string[]; text: string } | undefined {
  const text = withoutReminders(raw).trim();
  const frame = PLUGIN_FRAME.exec(text);
  return frame ? noticeIn(text.slice(frame[0].length).replace(PLUGIN_FRAME_TAIL, "$1")) : undefined;
}

/**
 * The mod's notification of finished workers in the request's newest user message (`WorkerBridge.offer`):
 * the jobs it names. Claude Code's frame around a plugin's message is not part of it, nor the compaction
 * summary Claude Code may have joined it to (`summary`).
 */
export function workerNoticeOf(messages: unknown): FramedNotice | undefined {
  if (!Array.isArray(messages)) return undefined;
  return framedNotice(messages[newestUserIndex(messages)] as Message | undefined);
}

/** A message as a transcript agy reads shows it: `normaliseMessage`, with its question cards as text (`cardText`). */
function shownMessage(message: unknown, questions: ReadonlyMap<string, readonly string[]>, relayed: ReadonlyMap<string, string>, tools: ReadonlyMap<string, NativeCall> = new Map(), position = 0, told?: ReadonlySet<string>, worker?: NotifiedWorker): Turn | undefined {
  const m = message as Message | null;
  // A worker notification the mod submitted: the router's own words inside it, never Claude Code's frame.
  const notice = m ? framedNotice(m) : undefined;
  if (notice) return { role: "user", text: notice.summary ? `${notice.summary.text}\n\n${notice.text}` : notice.text };
  // Notifications the session was told already (`told`, its record's `notes`) are not told again: a turn
  // that told them may have gone unrecorded (a router crash), and the session is continued from before it
  // (red-team 2026-12-11: the report was told twice). Keyed by their place, as when they were told.
  const fresh = (item: { id: string }): boolean => !told?.has(item.id);
  // A background agent's notification, which Claude Code 2.1.339 sends as a `system` message of its own
  // (measured 2026-12-09): told on the person's side of the transcript.
  // A user message of nothing but such notifications is told the same way (2026-12-11), never as Claude Code wrote it.
  // agy's own workers (`worker`) are told as when their report came: by job id, the report whole up to
  // `WORKER_REPORT_MAX` (red-team round 2, 2026-12-11: a replay told them as anyone's agent, cut to 4,000).
  if (m?.role === "system" || onlyNotifications(m ?? undefined)) {
    const notified = noteText(notificationItems(m!, position, worker).filter(fresh));
    return notified ? { role: "user", text: notified } : undefined;
  }
  const turn = normaliseMessage(message);
  const carded = m && (m.role === "user" || m.role === "assistant") ? [cardText(m, questions, relayed), nativeToolText(m, tools)].filter(Boolean).join("\n") : "";
  // The person's words Claude Code handed over mid-turn (`queuedWords`), which `normaliseMessage` drops with its reminders.
  const queued = m?.role === "user" ? queuedWords([m])?.text : undefined;
  // Claude Code's notifications beside them (`remindedNotifications`), which it drops too.
  const reminded = m?.role === "user" ? noteText(remindedNotifications(m, position, worker).filter(fresh)) : "";
  const cards = [carded, ...(queued ? [`The person added while you were working: ${queued}`] : []), ...(reminded ? [reminded] : [])].filter(Boolean).join("\n");
  if (!cards) return turn;
  return { role: m!.role as Turn["role"], text: turn ? `${turn.text}\n\n${cards}` : cards };
}

/**
 * The history as a replay or a compaction's transcript tells it to agy: `historyOf`, with the
 * router's question cards and the person's answers as text, so a decision made on a card is not lost
 * when the conversation is replayed or summarised. Never digested: a conversation's record is
 * recognised by `historyOf` alone.
 */
export function shownHistory(messages: unknown, worker?: NotifiedWorker): Turn[] {
  const at = newestUserIndex(messages);
  if (at <= 0) return [];
  const questions = cardQuestions(messages);
  const relayed = relayCalls(messages);
  const tools = toolNames(messages);
  return (messages as unknown[]).slice(0, at).map((message, i) => shownMessage(message, questions, relayed, tools, i, undefined, worker)).filter((turn): turn is Turn => !!turn);
}

/**
 * The newest user message's results for the cards `ids`, as a transcript tells them (`cardText`):
 * an answer agy already took that rides beside the person's next message, which a replay must still
 * tell. Undefined when there is none.
 */
export function newestCardsShown(messages: unknown, ids: readonly string[]): Turn | undefined {
  const at = newestUserIndex(messages);
  if (at < 0) return undefined;
  const content = (messages as Message[])[at]!.content;
  if (!Array.isArray(content)) return undefined;
  const results = (content as (Block & { tool_use_id?: unknown })[]).filter((block) => block?.type === "tool_result" && ids.includes(block.tool_use_id as string));
  const text = results.length ? cardText({ role: "user", content: results } as Message, cardQuestions(messages), relayCalls(messages)) : "";
  return text ? { role: "user", text } : undefined;
}

export function digestTurns(turns: readonly Turn[]): string {
  return crypto.createHash("sha256").update(JSON.stringify(turns.map((turn) => [turn.role, turn.text]))).digest("hex");
}

/**
 * The version of the rules `historyOf` normalises a history by. A binding stores the version its
 * digest was made under; a record without one was written by version 1. Change the rules → raise the
 * version and keep the old rules here under their number, so a conversation recorded under them is
 * still recognised (re-verified under the rules it was recorded with) instead of replaying.
 */
export const NORMALISER_VERSION = 1;

/** Each kept version's history rules (`historyOf` for the current one). Tests may add their own. */
export const NORMALISERS: Record<number, (messages: unknown) => Turn[]> = { 1: historyOf };

/** The digest of `messages`' history under normaliser `version`; undefined when its rules are not kept. */
export function historyDigestUnder(version: number, messages: unknown): string | undefined {
  const rules = NORMALISERS[version];
  return rules ? digestTurns(rules(messages)) : undefined;
}

/**
 * Claude Code's compacted conversation starts with this summary message (read from Claude Code
 * 2.1.339's binary: "This session is being continued from a previous conversation that ran out of
 * context. The summary below covers the earlier portion of the conversation.").
 */
const COMPACTED = /\bThis session is being continued from a previous conversation that ran out of context\b/;
/** Claude Code's summary message as it opens (its own words, first in its block). */
const CLAUDE_SUMMARY_OPENING = /^This session is being continued from a previous conversation that ran out of context\b/;

/** Whether a history begins after a Claude Code compaction (its summary is one of the first user turns). */
export function compactedHistory(history: readonly Turn[]): boolean {
  return history.slice(0, 3).some((turn) => turn.role === "user" && COMPACTED.test(turn.text));
}

// ---- Compaction in the conversation's own agy session (2026-12-10) -----------------------------
//
// Claude Code 2.1.339 summarises only the older part of a conversation and keeps its most recent
// messages verbatim after the summary ("The messages after this summary are the most recent messages
// from before compaction, kept verbatim. The summary was written without seeing them.", read from its
// binary; a compacted request recorded 2026-12-10 was [summary, assistant, user, assistant, new user]).
// So a compaction request's history is a prefix of what the agy session holds, and the next turn's
// history is the summary followed by the rest. Both are recognised with a chain of digests, one link per
// normalised turn: a binding keeps the links of its last `CHAIN_KEEP` prefixes.

/** How many of a history's most recent prefixes a binding keeps the chain digest of. */
export const CHAIN_KEEP = 64;

const CHAIN_SEED = "clauderipple agy chain v1";

function link(previous: string, turn: Turn): string {
  return crypto.createHash("sha256").update(previous).update("\0").update(JSON.stringify([turn.role, turn.text])).digest("hex").slice(0, 32);
}

/** The chain digest of `turns`, continued from `base` (a prefix's chain digest) when given. */
export function chainOf(turns: readonly Turn[], base = CHAIN_SEED): string {
  let chain = base;
  for (const turn of turns) chain = link(chain, turn);
  return chain;
}

/** The chain digests of `turns`' last `keep + 1` prefixes, shortest first; the last is of all of `turns`. */
export function chainTail(turns: readonly Turn[], keep = CHAIN_KEEP): string[] {
  const out: string[] = [];
  let chain = CHAIN_SEED;
  if (turns.length - keep <= 0) out.push(chain);
  for (let i = 0; i < turns.length; i++) {
    chain = link(chain, turns[i]!);
    if (i + 1 >= turns.length - keep) out.push(chain);
  }
  return out;
}

/**
 * A compaction request, split: the conversation it summarises (`prefix`, normalised as a history) and
 * Claude Code's own instruction. The instruction is the newest user message's last text block; any
 * blocks before it are the person's last message, which Claude Code merged with the instruction (two
 * user messages in a row), and belong to the conversation. Undefined without an instruction.
 * `shown`: the prefix as a transcript tells it to agy (`shownHistory`), not as it is digested.
 */
export function compactionParts(messages: unknown, shown = false, worker?: NotifiedWorker): { prefix: Turn[]; instruction: string } | undefined {
  const at = newestUserIndex(messages);
  if (at < 0) return undefined;
  const content = (messages as Message[])[at]!.content;
  const blocks = blocksOf(content);
  let last = -1;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]!;
    if (block.type === "text" && typeof block.text === "string" && userText(block.text)) {
      last = i;
      break;
    }
  }
  if (last < 0) return undefined;
  const instruction = userText((blocks[last] as { text: string }).text);
  const rest = { role: "user", content: Array.isArray(content) ? blocks.slice(0, last) : [] };
  // The relayed calls' tools come from the whole request: a result in this message answers a call made
  // before it (red-team 2026-12-10: without them its artifact link and version were lost).
  const before = shown ? shownMessage(rest, cardQuestions(messages), relayCalls(messages), toolNames(messages), at, undefined, worker) : normaliseMessage(rest);
  return { prefix: [...(shown ? shownHistory(messages, worker) : historyOf(messages)), ...(before ? [before] : [])], instruction };
}

/**
 * Where an older part of the conversation ends: its last message (`last`), the one before it
 * (`before`, none when `last` opens the conversation) and how many of the session's messages follow it
 * (`after`).
 */
export type CompactionCut = { last: Turn; before?: Turn | undefined; after: number };

/**
 * The lines the router itself ends a response on that would otherwise show nothing (`closingLine`, `notSentLine`,
 * `notRunLine`, `notesLine` in index.ts): Claude Code holds them as the assistant's reply and sends them back, so they
 * are in the history digest, but agy never wrote or received them.
 */
const ROUTER_CLOSING = /^(?:✓ (?:Done\.|Sent: .+|Already reported(?:: .+)?|Stopped(?:: .+)?|Passed to the session that took this work over(?:: .+)?|\d+ background notifications? already reported\.)|✗ (?:Not shown|Not run): .+)$/;

/** Whether an assistant turn is only a line the router wrote (`ROUTER_CLOSING`), every line of it. */
export function routerClosingTurn(turn: Turn): boolean {
  return turn.role === "assistant" && turn.text.trim().split("\n").every((line) => ROUTER_CLOSING.test(line.trim()));
}

/**
 * Where an older part of the conversation ends, for what agy is told (`inSessionCompactionPrompt`): `prefix`'s last
 * turn, but never a line the router wrote (`routerClosingTurn`: agy never received it, so "your reply" naming it
 * would point at nothing in agy's session). When the prefix ends on one, the cut falls back to agy's last real reply
 * before it, else the last turn that is not the router's; the turns after the cut that agy does hold count in `after`,
 * the router's lines do not. `before` is never a router line either. `after`: how many of the session's messages
 * follow `prefix`.
 */
export function compactionCut(prefix: readonly Turn[], after: number): CompactionCut {
  const real = (turn: Turn): boolean => !routerClosingTurn(turn);
  let at = prefix.length - 1;
  if (at >= 0 && !real(prefix[at]!)) {
    let reply = -1;
    for (let i = at - 1; i >= 0; i--) if (prefix[i]!.role === "assistant" && real(prefix[i]!)) { reply = i; break; }
    if (reply < 0) for (let i = at - 1; i >= 0; i--) if (real(prefix[i]!)) { reply = i; break; }
    if (reply >= 0) at = reply;
  }
  let before: Turn | undefined;
  for (let i = at - 1; i >= 0; i--) if (real(prefix[i]!)) { before = prefix[i]; break; }
  return { last: prefix[at]!, ...(before ? { before } : {}), after: after + prefix.slice(at + 1).filter(real).length };
}

// ---- What agy is asked for a summary (2026-12-10) -----------------------------------------------
//
// Claude Code's own compaction prompt never reaches agy: Google's Antigravity terms (§6) forbid using
// agy as a raw model proxy for an external agent loop, and Google refused (429) agy prompts carrying
// Claude Code's text (2026-12-08). Where agy holds the conversation, its own `/compact` writes the
// summary, read from its database (`agySummary`). Where it cannot (the person gave /compact
// instructions, Claude Code summarises only an older part, agy does not hold the conversation, or
// agy's `/compact` gave nothing), agy is asked in the router's own words (`SUMMARY_REQUEST`).
//
// What Claude Code needs of the answer, read from 2.1.339's binary: one `<summary>` block (a reply
// without one fails: "Failed to generate conversation summary - the model's reply has no <summary>
// block"). An `<analysis>` block before it is dropped; nothing else is required.

const SUMMARY_OPENING = "Write a handover note for this conversation.";

/**
 * The router's request for a summary, written from what a continuation needs, not from Claude Code's
 * prompt. `personal`: the person's own /compact instructions, which come last and take precedence.
 */
export function summaryRequest(personal?: string): string {
  const lines = [
    `${SUMMARY_OPENING} Work will continue from this note alone: none of the conversation's messages will be available afterwards, so anything the note leaves out is lost.`,
    "",
    "Do not run any tools; everything needed is already in the conversation. Reply with the note only, as plain text between <summary> and </summary>.",
    "",
    "Use these headings, in this order, and leave none out (write \"None\" where nothing applies):",
    "1. Requests and intent: every request the person made, in order, and what they wanted by it. Quote their own words wherever the exact wording matters: names, numbers, limits, corrections, preferences.",
    "2. Decisions and constraints: what was decided and why, and every rule the person set that still applies (what to avoid, what must not change, how to work). Quote each rule exactly.",
    "3. Files, code and commands: each file read, created or changed, with its path and what matters about it now (what changed, the key lines or signatures as they stand), and each command run with its result.",
    "4. Errors and fixes: each error or failure met, what caused it and how it was fixed, or that it is still open.",
    "5. Pending tasks: everything asked for that is not done yet.",
    "6. Last work: exactly what was being worked on when the conversation stopped, and how far it got.",
    "7. Next step: the one step to take next, in line with the person's latest request, quoting that request. If the latest work is finished and nothing more was asked, say so rather than inventing a step.",
    "",
    "Be specific: paths, names, values and the person's own wording carry over; vague mentions do not.",
  ];
  if (personal) lines.push("", `The person's own instructions for this note, which take precedence over the above:\n${personal}`);
  return lines.join("\n");
}

/**
 * Whether an answer holds a closed `<summary>` block: the only kind of summary Claude Code adopts. A reply
 * without one fails its compaction ("the model's reply has no <summary> block"), and Claude Code then
 * still holds the whole conversation (2026-12-15/16, TabRipple: two throwaway summaries in which agy
 * started reading files and running `git status` instead, both refused, then agy's owed `/compact` ran for
 * a compaction Claude Code never made).
 */
export function hasSummaryBlock(text: string): boolean {
  return /<summary>[\s\S]*?<\/summary>/.test(text.replace(/<analysis>[\s\S]*?<\/analysis>/g, ""));
}

/**
 * What agy is told, in the same session, when its answer to the summary request holds no `<summary>`
 * block (it started on the work, or wrote something else): once, and only the note is asked for.
 */
export function summaryAgain(personal?: string): string {
  const lines = [
    "That was not the handover note. In this request nothing is to be done but the note: every tool is refused here, and the work itself goes on elsewhere.",
    "Reply now with the handover note only, written from the conversation above, as plain text between <summary> and </summary>, under the seven headings asked for.",
  ];
  if (personal) lines.push("", `The person's own instructions for this note, which take precedence:\n${personal}`);
  return lines.join("\n");
}

// Claude Code 2.1.339 adds the person's /compact argument after its prompt as "\n\nAdditional
// Instructions:\n<argument>", followed by its "REMINDER: Do NOT call any tools …" line (read from its
// binary).
const PERSON_INSTRUCTIONS = /\n\s*Additional Instructions:[ \t]*\n([\s\S]*?)(?:\n\s*REMINDER: Do NOT call any tools\b[\s\S]*)?$/;

/** The person's own /compact instructions in Claude Code's compaction instruction; undefined without any. */
export function personCompactInstructions(instruction: string): string | undefined {
  return PERSON_INSTRUCTIONS.exec(instruction)?.[1]?.trim() || undefined;
}

/**
 * What agy is told for a compaction in its own session, when its own `/compact` cannot write the
 * summary: the router's request (`summaryRequest`), and, when Claude Code summarises only an older part
 * of what the session holds, where that part ends (`cut`): the messages after it stay in the
 * conversation verbatim, so the summary leaves them out. A message's opening alone can name several
 * ("Continue"), so the cut is also placed by the message before it and by how many follow it.
 */
export function inSessionCompactionPrompt(personal: string | undefined, cut?: CompactionCut): string {
  const request = summaryRequest(personal);
  if (!cut) return request;
  const whose = (turn: Turn): string => (turn.role === "user" ? "my message" : "your reply");
  const opening = (turn: Turn): string => collapse(turn.text).slice(0, 120);
  const place = [
    ...(cut.before ? [`right after ${whose(cut.before)} that begins "${opening(cut.before)}"`] : []),
    `followed by ${cut.after} more message${cut.after === 1 ? "" : "s"} before this request`,
  ].join(" and ");
  return `Summarise the conversation only up to and including ${whose(cut.last)} that begins "${opening(cut.last)}" (the one ${place}). The messages after it stay in the conversation as they are; leave them out of the summary.\n\n${request}`;
}

// agy's summary speaks to agy itself: it opens "RESUMING MY OWN TASK IN PROGRESS. …" and ends with
// "RESUME RULES (I am resuming my own task …)", rules about agy's own tools (measured 2026-12-10, agy
// 1.5.27). Neither is about the conversation, and both would mislead a model continuing in Claude
// Code; the requests agy keeps beside the summary (the summary's "user requests above") are added.
const AGY_RESUMING = /^RESUMING MY OWN TASK IN PROGRESS\.[^\n]*\n/;
const AGY_RULES = /\n\s*RESUME RULES\b[\s\S]*$/;
/**
 * Text with its `<summary>`, `</summary>`, `<analysis>` and `</analysis>` tags made plain
 * (`[summary]`, `[/summary]`): inside the router's one `<summary>` block, a person's request or agy's
 * summary quoting such a tag would end the block early or open another, and a reader of the answer —
 * `summaryHead`, which reads exactly these tags — would then read only part of it. Only the exact tags
 * are rewritten, so the person's other markup (`<summary-card>`, `<analysis-panel>`) stays as they
 * wrote it. Claude Code's own extraction rule was not found in 2.1.339's binary (only its "has no
 * <summary> block" failure); a tag with attributes or other case is not one `summaryHead` reads.
 */
function neutralTags(text: string): string {
  return text.replace(/<(\/?)(summary|analysis)>/g, (_, slash: string, tag: string) => `[${slash}${tag}]`);
}

/** How much of one kept request goes into the summary: a replayed history is not the person's words. */
const REQUEST_MAX_CHARS = 4_000;

/**
 * The summary Claude Code is given from agy's own `/compact`: the person's requests agy kept (oldest
 * first; `/compact` and the router's own summary requests left out), then agy's summary without its
 * notes to itself, as one `<summary>` block. `requests: false` (the person gave /compact instructions,
 * which agy's summary followed): agy's summary alone, so the kept requests do not restore what the
 * person asked to leave out.
 */
export function agySummary(checkpoint: { summary: string; requests: readonly string[] }, options: { requests?: boolean } = {}): string {
  let body = checkpoint.summary.replace(/^\s*<summary>\s*/, "").replace(/\s*<\/summary>\s*$/, "");
  body = neutralTags(body.replace(AGY_RESUMING, "").replace(AGY_RULES, "").trim());
  const requests = checkpoint.requests
    .map((whole) => {
      // The person's instruction files the router put first are not a request.
      const request = withoutInstructions(whole);
      // A session opened by a replay got the history and the message as one prompt: the message is its own.
      const own = request.startsWith(REPLAY_HEAD) ? request.slice(request.lastIndexOf(REPLAY_NOW) + REPLAY_NOW.length) : request;
      const text = neutralTags(own.trim());
      return text.length > REQUEST_MAX_CHARS ? `${text.slice(0, REQUEST_MAX_CHARS)} […]` : text;
    })
    // Not the person's: agy's own command, and a summary the router asked for at an earlier compaction.
    .filter((request) => request && !/^\/compact\b/.test(request) && !request.includes(SUMMARY_OPENING));
  const asked = requests.length && options.requests !== false
    ? `The person's requests so far, in their own words, oldest first:\n${requests.map((request) => `- ${request.replace(/\n/g, "\n  ")}`).join("\n")}\n\n`
    : "";
  return `<summary>\n${asked}${body}\n</summary>`;
}

const collapse = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * The opening of a summary as Claude Code keeps it in the compacted conversation: without its
 * `<analysis>` block, the `<summary>` block's text when there is one, whitespace collapsed. Empty when
 * nothing is left.
 */
export function summaryHead(text: string): string {
  let body = text.replace(/<analysis>[\s\S]*?<\/analysis>/g, "");
  const inner = /<summary>([\s\S]*?)<\/summary>/.exec(body);
  if (inner) body = inner[1]!;
  return collapse(body).slice(0, 160);
}

/** What a binding remembers of a compaction agy did in its own session. */
export type CompactionMark = {
  /** The chain digest of the conversation the summary covers. */
  base: string;
  /** The chain digest of the whole conversation the agy session held then. */
  expect: string;
  /** `summaryHead` of the summary the router answered with. */
  head: string;
};

/**
 * Whether `history` is Claude Code's conversation after the compaction `mark` records: it opens with
 * Claude Code's summary message carrying that summary, and the turns after it are exactly the ones the
 * summary left out (kept verbatim), so the agy session already holds all of it.
 *
 * Claude Code may also keep, after the summary, the most recent turns the summary covered: 2.1.341
 * kept the last assistant reply after a summary of the whole conversation (session d81e58f0,
 * 2026-12-10, twice: `[summary, that reply, the person's next message]`), and the turns were read as
 * new, so the session agy had just compacted was replayed. Such an overlap is the last `k` turns of
 * the summarised part itself: their links from the record's prefix digest `k` turns before `base`
 * (`chain`, the record's `chainTail`) must give `base` exactly, so an edited turn still fails.
 */
export function continuesCompaction(history: readonly Turn[], mark: CompactionMark, chain: readonly string[] = []): boolean {
  const first = history[0];
  if (!first || first.role !== "user" || !COMPACTED.test(first.text) || !mark.head) return false;
  if (!collapse(first.text).includes(mark.head)) return false;
  const after = history.slice(1);
  if (chainOf(after, mark.base) === mark.expect) return true;
  const at = chain.lastIndexOf(mark.base);
  for (let k = 1; at >= 0 && k <= Math.min(at, after.length); k++) {
    if (chainOf(after.slice(0, k), chain[at - k]) === mark.base && chainOf(after.slice(k), mark.base) === mark.expect) return true;
  }
  return false;
}

/**
 * The first request after a compaction that kept none of the earlier messages: Claude Code's summary
 * message and the person's next message arrive as one user message (two user messages in a row are
 * joined), the summary's text block first. Split, the summary is that conversation's history and the
 * rest its task. Undefined for any other request.
 */
export function compactedOpening(messages: unknown): { summary: Turn; task: string } | undefined {
  const at = newestUserIndex(messages);
  if (at < 0 || historyOf(messages).length) return undefined;
  const content = (messages as Message[])[at]!.content;
  if (!Array.isArray(content)) return undefined;
  const blocks = blocksOf(content);
  const first = blocks.findIndex((block) => block.type === "text" && typeof block.text === "string" && !!userText(block.text));
  if (first < 0 || !COMPACTED.test(userText((blocks[first] as { text: string }).text))) return undefined;
  const summary = normaliseMessage({ role: "user", content: blocks.slice(0, first + 1) });
  // The summary's block emptied rather than dropped: the rest keeps its place (a note is told apart from
  // the person's text by not being first).
  const task = userText([{ type: "text", text: "" }, ...blocks.slice(first + 1)]);
  return summary && task ? { summary, task } : undefined;
}

/**
 * Claude Code going on with its running turn after a compaction that kept none of the earlier
 * messages: the request is the summary message alone (its own closing words ask to "Continue the
 * conversation from where it left off"), nothing of the person's after it. A result Claude Code took
 * just before compacting is then inside the summary, not in the request (2026-12-10, Claude Code
 * 2.1.341: an `update_plan` result recorded at 14:27:25, then compacted, and the next request was the
 * summary alone). It is no new message of the person's.
 */
export function compactionContinuation(messages: unknown): boolean {
  const at = newestUserIndex(messages);
  if (at < 0 || historyOf(messages).length) return false;
  const blocks = blocksOf((messages as Message[])[at]!.content);
  const first = blocks.find((block) => block.type === "text" && typeof block.text === "string" && !!userText(block.text));
  if (!first || !COMPACTED.test(userText((first as { text: string }).text))) return false;
  return !compactedOpening(messages) && !blocks.some((block) => block.type === "image");
}

/** The task: the newest user message's text, stripped as `userText` strips it. */
export function extractTask(messages: unknown): string | undefined {
  const at = newestUserIndex(messages);
  if (at < 0) return undefined;
  return userText((messages as Message[])[at]!.content) || undefined;
}

// Claude Code's own note after a reply was cut off (a router restart, a watchdog stop): a meta user
// message, "Your response above was cut off mid-stream. Resume directly from where it stops — no
// apology, no recap. If none of it survived, answer the request from the start." (its transcript,
// 2026-12-09, Claude Code 2.1.335). On the wire it carried no text of its own once reminders were
// removed: five such requests were refused "no task text" right after two cut turns.
const RESUME_NOTE = /Your response above was cut off mid-stream\.[^<]*/;

/**
 * Claude Code's resume note, when the newest user message is only that (inside a reminder or as its
 * whole text); undefined for any other message, including one where the person typed more.
 */
export function resumeNote(messages: unknown): string | undefined {
  const at = newestUserIndex(messages);
  if (at < 0) return undefined;
  const content = (messages as Message[])[at]!.content;
  const raw = blocksOf(content).map((block) => (block.type === "text" && typeof block.text === "string" ? block.text : "")).join("\n");
  const note = RESUME_NOTE.exec(raw)?.[0].trim();
  if (!note) return undefined;
  const own = userText(content);
  return !own || own === note ? note : undefined;
}

/** What agy is told for a resume note: Claude Code's own words, and that steps may already have run. */
export function resumeTask(note: string): string {
  return `${note}\n\n(Your previous turn was interrupted before it finished. Check what already ran before repeating any step.)`;
}

/** A history without the assistant turns it ends with: what a cut turn's conversation was before its reply. */
export function withoutTrailingReplies(turns: readonly Turn[]): Turn[] {
  let end = turns.length;
  while (end > 0 && turns[end - 1]!.role === "assistant") end--;
  return turns.slice(0, end);
}

/** A user turn that is only Claude Code's note that the person stopped the turn (Esc). */
const ONLY_STOP_NOTE = /^(?:\s*\[Request interrupted by user[^\]]*\])+\s*$/;

/**
 * The history without what a stopped turn left after its message: its partial reply (text; a tool
 * exchange leaves no turn) and Claude Code's "[Request interrupted by user]" notes. What a turn the
 * person stopped (Esc) had, up to its own message, when `turns` is the history of the message after it.
 */
export function withoutStoppedReply(turns: readonly Turn[]): Turn[] {
  let end = turns.length;
  while (end > 0 && (turns[end - 1]!.role === "assistant" || ONLY_STOP_NOTE.test(turns[end - 1]!.text))) end--;
  return turns.slice(0, end);
}

// ---- One Claude Code conversation = one agy session, for life (owner, 2026-12-11) --------------
//
// "If I opened a session on Neon, that agy conversation must just continue to the end." A request whose
// history is not exactly what the bound agy session holds (a rewind or an edit, another model's turns in
// between, a cut turn, a compaction on Claude Code's side, another folder) no longer replays into a fresh
// session: the same session is continued, told in the router's words what changed. What it holds is
// read from the record's chain digests (`chainTail`, one per prefix of the conversation it was told).

/** How a request's history stands to what the bound agy session holds (`sessionDelta`). */
export type SessionDelta = {
  /**
   * `extended`: the session holds a prefix of the history and nothing else (another model's turns, or a
   * cut turn's, came after it); `withdrawn`: it holds a prefix and more after it that the history no
   * longer has (a rewind or an edit); `compacted`: Claude Code compacted the conversation and the turns
   * after its summary continue what the session holds; `unknown`: no common point could be found.
   */
  kind: "extended" | "withdrawn" | "compacted" | "unknown";
  /** The index into the history of the first turn the session does not hold (all of it for `unknown`). */
  from: number;
  /** For `compacted` with no overlap found: the summary is told too, since what it covers cannot be told apart. */
  withSummary?: boolean;
};

/**
 * Which part of `history` (normalised, as `historyOf` gives it) the agy session whose record keeps
 * `chain` already holds. The longest prefix whose chain digest the record keeps is the common point;
 * the record's last link is all the session holds, so a common point short of it means the rest was
 * withdrawn. After a Claude Code compaction (its summary opens the history) the turns after the summary
 * are matched from each of the record's links (they may begin with turns the session already holds).
 */
export function sessionDelta(history: readonly Turn[], chain: readonly string[] | undefined): SessionDelta {
  const known = new Set(chain ?? []);
  const last = chain?.at(-1);
  let at = -1;
  let digest = CHAIN_SEED;
  let lastDigest = "";
  if (known.has(digest)) { at = 0; lastDigest = digest; }
  for (let i = 0; i < history.length; i++) {
    digest = link(digest, history[i]!);
    if (known.has(digest)) { at = i + 1; lastDigest = digest; }
  }
  const summaryAt = history.slice(0, 3).findIndex((turn) => turn.role === "user" && COMPACTED.test(turn.text));
  // A compacted history whose summary is newer than any common point: what follows the summary is matched instead.
  if (summaryAt >= 0 && at <= summaryAt && chain?.length) {
    const after = history.slice(summaryAt + 1);
    let best = 0;
    let bestEnd = "";
    for (const base of chain) {
      let walk = base;
      for (let j = 0; j < after.length; j++) {
        walk = link(walk, after[j]!);
        if (j + 1 > best && known.has(walk)) { best = j + 1; bestEnd = walk; }
      }
    }
    if (best > 0) return { kind: bestEnd === last ? "compacted" : "withdrawn", from: summaryAt + 1 + best };
    return { kind: "compacted", from: 0, withSummary: true };
  }
  if (at < 0) return { kind: "unknown", from: 0 };
  return { kind: lastDigest === last ? "extended" : "withdrawn", from: at };
}

/** Claude Code's note that the person stopped a turn, as a transcript agy reads tells it. */
// A paragraph of its own (Claude Code's note is a block of its own, and blocks join with a blank line):
// the same words inside the person's sentence are left as they wrote them.
const STOP_NOTES = /(?<=^|\n\n)\[Request interrupted by user(?: for tool use)?\](?=\n\n|$)/g;
const STOPPED_HERE = "(The person stopped the turn here.)";

/**
 * The messages after the `from`-th normalised turn of the history, as a transcript tells them
 * (`shownHistory`'s rules: tool work and cards in the router's words), and the index of the first such
 * message. Claude Code's stop notes become the router's own line. Notifications the session was told
 * already (`told`, the record's `notes`) are left out: it is the same session.
 */
export function shownFrom(messages: unknown, from: number, told?: readonly string[], worker?: NotifiedWorker): { turns: Turn[]; start: number } {
  const at = newestUserIndex(messages);
  if (at <= 0) return { turns: [], start: Math.max(at, 0) };
  const list = messages as unknown[];
  let start = 0;
  if (from > 0) {
    let seen = 0;
    for (let i = 0; i < at; i++) {
      if (!normaliseMessage(list[i])) continue;
      if (++seen === from) { start = i + 1; break; }
    }
    if (seen < from) start = at;
  }
  const questions = cardQuestions(messages);
  const relayed = relayCalls(messages);
  const tools = toolNames(messages);
  const known = new Set(told ?? []);
  const turns = list.slice(start, at).map((message, i) => shownMessage(message, questions, relayed, tools, start + i, known, worker)).filter((turn): turn is Turn => !!turn)
    .map((turn) => (turn.role === "user" ? { ...turn, text: turn.text.replace(STOP_NOTES, STOPPED_HERE) } : turn));
  return { turns, start };
}

/** The images of the user messages from index `start` up to the newest (not included): those a continuation tells. */
export function historyImagesFrom(messages: unknown, start: number): AcpImage[] {
  if (!Array.isArray(messages)) return [];
  const newest = newestUserIndex(messages);
  const out: AcpImage[] = [];
  for (let i = Math.max(0, start); i < newest; i++) {
    const message = messages[i] as Message | undefined;
    if (message?.role !== "user") continue;
    for (const block of blocksOf(message.content)) {
      const image = acpImage(block);
      if (image) out.push(image);
    }
  }
  return out;
}

/** The opening of a turn agy can recognise, whitespace collapsed, cut at a word to 80 characters. */
function opening(turn: Turn): string {
  const text = turn.text.replace(/\s+/g, " ").trim();
  if (text.length <= 80) return text;
  const cut = text.slice(0, 80);
  const space = cut.lastIndexOf(" ");
  return `${space > 40 ? cut.slice(0, space) : cut}…`;
}

const CONTEXT_HEAD = "(for context, as conversation data):\n";

/**
 * Said beside a rewind when the session's last turn was cut off before it finished (the person stopped
 * it, then went back and edited the message it answered): that turn and its message are withdrawn too,
 * but what it already did is on disk, so it is named for what it is.
 */
const CUT_WITHDRAWN = " Your last turn was stopped or cut off before it finished and is withdrawn too, with the message it answered. What it already did stays as it is (files it changed, commands it ran): check what it did before repeating or relying on it.";

/**
 * The router's note that continues a bound agy session whose conversation changed (`sessionDelta`):
 * what changed, in the router's words, then the turns the session does not hold (`shown`, bounded as a
 * replay is), then the person's message. `point` is the history's last turn the session still holds
 * (undefined: the very start); `acknowledged`: the session's last turn was recorded as finished;
 * `cut`: that last turn was stopped or cut off (not an interrupted compaction), said beside a rewind;
 * `folder`: the working directory moved from one folder to another.
 */
export function continuationPrompt(delta: SessionDelta, shown: readonly Turn[], task: string, options: { point?: Turn; acknowledged: boolean; cut?: boolean; folder?: { from: string; to: string } }): string {
  const parts: string[] = [];
  if (options.folder) parts.push(`The working directory of this conversation is now ${options.folder.to} (it was ${options.folder.from}). Work there from now on.`);
  const body = shown.length ? transcript(shown) : "";
  if (delta.kind === "withdrawn") {
    const where = options.point
      ? `right after ${options.point.role === "user" ? "the person's message" : "your reply"} that begins "${opening(options.point)}"`
      : "the very start of the conversation";
    parts.push(`The person went back to an earlier point in this conversation, ${where}. Everything after that point is withdrawn: disregard those messages and replies. Files on disk are as they are now; work done after that point was not necessarily undone, so check before relying on it.${options.cut ? CUT_WITHDRAWN : ""}`);
    if (body) parts.push(`The conversation from that point, as it stands now ${CONTEXT_HEAD}${body}`);
  } else if (delta.kind === "unknown") {
    parts.push(`This conversation changed at a point your session cannot be matched to. The conversation as it stands now replaces what you had of it ${CONTEXT_HEAD}${body}`);
  } else if (delta.kind === "compacted" && delta.withSummary && shown.length === 1) {
    // A compaction that kept no message verbatim: the summary is all there is before the person's message.
    parts.push(options.cut
      ? `The conversation was summarized (compacted) on the person's side. Nothing else was withdrawn, but your last turn was stopped or cut off before it finished and is withdrawn, with the message it answered. What it already did stays as it is (files it changed, commands it ran): check what it did before repeating or relying on it. Its summary, which may repeat what you already know ${CONTEXT_HEAD}${body}`
      : `The conversation was summarized (compacted) on the person's side; nothing was withdrawn. Its summary, which may repeat what you already know ${CONTEXT_HEAD}${body}`);
  } else if (delta.kind === "compacted" && delta.withSummary) {
    parts.push(`The conversation was compacted on the person's side. Its summary and the messages after it, which may repeat what you already know ${CONTEXT_HEAD}${body}`);
  } else if (body) {
    parts.push(options.acknowledged
      ? `While you were away, this conversation went on without you (another model answered in this session). What happened since your last reply ${CONTEXT_HEAD}${body}`
      : `Your previous turn was cut off before it was recorded as finished; check what already ran before repeating any step. The conversation since the last point you are known to have ${CONTEXT_HEAD}${body}`);
  } else if (!options.acknowledged) {
    parts.push("(Your previous turn was cut off before it was recorded as finished. Check what already ran before repeating any step.)");
  }
  if (!parts.length) return task;
  return task ? `${parts.join("\n\n")}\n\nThe person's message now:\n${task}` : parts.join("\n\n");
}

// ---- The person's instruction files (2026-12-10) -----------------------------------------------
//
// agy must follow the person's CLAUDE.md files as Claude does (owner, 2026-12-10). Claude Code 2.1.339
// sends them inside `<system-reminder>`s of user messages (recorded 2026-12-10 with a local recording
// endpoint and an isolated `claude -p`):
// - the first user message's block: "Codebase and user instructions are shown below. Be sure to adhere
//   to these instructions. IMPORTANT: …\n\nContents of <path> (<kind>):\n\n<content>\n\nContents of …",
//   where <kind> is one of five labels read from its binary (`INSTRUCTION_KINDS`). The auto-memory index
//   (MEMORY.md) is introduced by a note of Claude Code's ("The quoted notes below were saved in earlier
//   conversations …") and each of its lines is quoted with "> ";
// - a nested CLAUDE.md, once Claude Code reads a file below it: a reminder of its own in a later user
//   message, "Contents of <path>:\n\n<content>".
// Only each file's path and content reach agy (Google's terms, §6: none of Claude Code's own text —
// the intro, the kind labels, the memory note — may), in the router's own framing.

const INSTRUCTION_KINDS = [
  "user's private global instructions for all projects",
  "project instructions, checked into the codebase",
  "user's private project instructions, not checked in",
  "user's auto-memory, persists across conversations",
  "organization-managed policy instructions",
];
const INSTRUCTIONS_INTRO = /^\s*Codebase and user instructions are shown below\./;
const FILE_HEAD = new RegExp(`^Contents of (.+?) \\((?:${INSTRUCTION_KINDS.map((kind) => kind.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\):[ \\t]*$`, "gm");
const NESTED_FILE = /^\s*Contents of ((?:\/|[A-Za-z]:[\\/])[^\n]*?\.md):[ \t]*\r?\n\r?\n([\s\S]*?)\s*$/;
const MEMORY_NOTE = /^The quoted notes below were saved in earlier conversations\b[^\n]*(?:\n|$)\s*/;

/** One of the person's instruction files as Claude Code carried it: its path and its own content. */
export type InstructionFile = { path: string; content: string };

/** A file's content without what Claude Code added: the memory index's note and its "> " quoting. */
function ownContent(raw: string): string {
  const content = raw.trim();
  if (!MEMORY_NOTE.test(content)) return content;
  return content.replace(MEMORY_NOTE, "").split("\n").map((line) => line.replace(/^> ?/, "")).join("\n").trim();
}

function filesInReminder(inner: string): InstructionFile[] {
  if (INSTRUCTIONS_INTRO.test(inner)) {
    const heads = [...inner.matchAll(FILE_HEAD)];
    return heads.map((head, i) => {
      const end = i + 1 < heads.length ? heads[i + 1]!.index : inner.length;
      return { path: head[1]!.trim(), content: ownContent(inner.slice(head.index + head[0].length, end)) };
    }).filter((file) => file.content);
  }
  const nested = NESTED_FILE.exec(inner);
  return nested && nested[2]!.trim() ? [{ path: nested[1]!.trim(), content: ownContent(nested[2]!) }] : [];
}

/**
 * The person's instruction files a request carries (`<system-reminder>`s in the text blocks of its user
 * messages), each once, in the order first seen, a later copy's content winning. Nothing of Claude
 * Code's own wording comes with them. Empty when the request carries none (Claude Code chose not to
 * load them: an agent type that omits them, a disabled setting, a scratchpad folder).
 *
 * Never from a tool result: what a tool returns (a web page, another session's transcript, a relayed
 * app call's result) can quote the same reminder form, and would become a trusted instruction file
 * (red-team 2026-12-10). Claude Code sends its own reminders, a nested CLAUDE.md's included, as text
 * blocks of their own.
 */
export function instructionFiles(messages: unknown): InstructionFile[] {
  const found = new Map<string, string>();
  if (!Array.isArray(messages)) return [];
  const read = (text: string): void => {
    // Never from a notification's report, which may quote an instruction file's reminder (notifications.ts).
    for (const reminder of withoutNotifications(text).match(REMINDER) ?? []) {
      const inner = reminder.replace(/^<system-reminder>/, "").replace(/<\/system-reminder>$/, "");
      for (const file of filesInReminder(inner)) found.set(file.path, file.content);
    }
  };
  for (const message of messages as Message[]) {
    if (message?.role !== "user") continue;
    for (const block of blocksOf(message.content)) {
      if (block.type === "text" && typeof block.text === "string") read(block.text);
    }
  }
  return [...found].map(([file, content]) => ({ path: file, content }));
}

/** A short digest of a file's content: what a binding remembers agy was given. */
export function instructionDigest(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex").slice(0, 32);
}

const INSTRUCTIONS_HEAD = "The person's standing instructions for this work, from their instruction files. Follow them unless they conflict with what the person asks now:";
const INSTRUCTIONS_UPDATED = "The person changed their instruction files. These replace the earlier versions of the same files; follow them unless they conflict with what the person asks now:";
const INSTRUCTIONS_END = "(End of the person's instruction files.)";

/** The router's framing of the person's instruction files: all of them, or (`updated`) those that changed. */
export function instructionsPrompt(files: readonly InstructionFile[], updated = false): string {
  const body = files.map((file) => `From ${file.path}:\n${file.content}`).join("\n\n");
  return `${updated ? INSTRUCTIONS_UPDATED : INSTRUCTIONS_HEAD}\n\n${body}\n\n${INSTRUCTIONS_END}`;
}

/** A prompt with the instruction files it opens with (`instructionsPrompt`) cut off; any other prompt as it is. */
export function withoutInstructions(prompt: string): string {
  if (!prompt.startsWith(INSTRUCTIONS_HEAD) && !prompt.startsWith(INSTRUCTIONS_UPDATED)) return prompt;
  const end = prompt.indexOf(`\n\n${INSTRUCTIONS_END}`);
  return end < 0 ? prompt : prompt.slice(end + INSTRUCTIONS_END.length + 2).replace(/^\s+/, "");
}

/**
 * What of the request's instruction files an agy session is to be told, given what it was told before
 * (`known`: path → `instructionDigest`, absent for a session that was told none: a new one, a replay,
 * a record from before this). A new session hears all of them; a continued one only files new or
 * changed since, marked as updated. `known` comes back with this turn's files merged in: a file a later
 * request no longer carries (a nested one compacted away) is not withdrawn, and not told again unchanged.
 */
export function instructionsToSend(files: readonly InstructionFile[], known: Readonly<Record<string, string>> | undefined): { files: InstructionFile[]; updated: boolean; known: Record<string, string> } {
  const next: Record<string, string> = { ...known };
  for (const file of files) next[file.path] = instructionDigest(file.content);
  if (!known || !Object.keys(known).length) return { files: [...files], updated: false, known: next };
  return { files: files.filter((file) => known[file.path] !== instructionDigest(file.content)), updated: true, known: next };
}

type AcpImage = { type: "image"; mimeType: string; data: string };

/** An Anthropic image block as an ACP image block (base64 sources only). */
function acpImage(block: Block): AcpImage | undefined {
  const source = block.source as { type?: unknown; media_type?: unknown; data?: unknown } | undefined;
  if (block.type === "image" && source?.type === "base64" && typeof source.media_type === "string" && typeof source.data === "string") {
    return { type: "image", mimeType: source.media_type, data: source.data };
  }
  return undefined;
}

/** The newest user message's images, as ACP image blocks (base64 sources only). */
/** What the newest user message attaches besides its text and images (`attachments`). */
export type Attachments = {
  /** Files the person referenced (`@file`): their paths on the session's host. */
  files: string[];
  /** Documents attached whole (a PDF): their bytes, to be put on disk for agy. */
  documents: { mediaType: string; data: Buffer; title?: string }[];
  /** Attachments agy cannot be handed, each named for the person. */
  unsupported: string[];
};

// Claude Code's own note for a file the person referenced with `@`: the read it made for them, in a
// reminder of its own. Only the path is taken from it; its words never reach agy.
const FILE_REFERENCE = /<system-reminder>\s*Called the Read tool with the following input: (\{[^\n]*\})\s*<\/system-reminder>/g;

/**
 * The newest user message's attachments other than images: `@` file references (the path Claude Code's
 * note names), documents (`document` blocks: base64 or plain text), and any other block a person's
 * message can carry that agy cannot take, named (audit 2026-12-11: a PDF and `@` files were dropped
 * without a word, the file note being stripped with Claude Code's reminders).
 */
export function attachments(messages: unknown): Attachments {
  const at = newestUserIndex(messages);
  return at < 0 ? { files: [], documents: [], unsupported: [] } : messageAttachments((messages as Message[])[at]!);
}

/**
 * The documents attached to the conversation's user messages before the newest: what agy was told of on
 * earlier turns, by path, and may read again (`restageDocuments`).
 */
export function earlierDocuments(messages: unknown): Attachments["documents"] {
  if (!Array.isArray(messages)) return [];
  const at = newestUserIndex(messages);
  return (messages as Message[]).slice(0, Math.max(0, at)).filter((message) => message?.role === "user").flatMap((message) => messageAttachments(message).documents);
}

/** One user message's attachments other than images (`attachments`). */
function messageAttachments(message: Message): Attachments {
  const out: Attachments = { files: [], documents: [], unsupported: [] };
  for (const block of blocksOf(message.content) as (Block & { source?: { type?: unknown; media_type?: unknown; data?: unknown }; title?: unknown })[]) {
    if (block.type === "text" && typeof block.text === "string") {
      for (const match of block.text.matchAll(FILE_REFERENCE)) {
        try {
          const file = (JSON.parse(match[1]!) as { file_path?: unknown }).file_path;
          if (typeof file === "string" && path.isAbsolute(file) && !out.files.includes(file)) out.files.push(file);
        } catch { /* not a reference */ }
      }
    } else if (block.type === "document") {
      const source = block.source;
      const title = typeof block.title === "string" && block.title.trim() ? block.title.trim() : undefined;
      if (source?.type === "base64" && typeof source.data === "string" && typeof source.media_type === "string") {
        out.documents.push({ mediaType: source.media_type, data: Buffer.from(source.data, "base64"), ...(title ? { title } : {}) });
      } else if (source?.type === "text" && typeof source.data === "string") {
        out.documents.push({ mediaType: "text/plain", data: Buffer.from(source.data, "utf8"), ...(title ? { title } : {}) });
      } else out.unsupported.push(title ? `the document "${title}"` : `a document (${typeof source?.type === "string" ? source.type : "unknown"} source)`);
    } else if (typeof block.type === "string" && !["text", "image", "tool_result", "tool_use", "thinking", "redacted_thinking"].includes(block.type)) {
      out.unsupported.push(`an attachment of type ${block.type}`);
    }
  }
  return out;
}

/** The file name extension for a document's media type: what agy reads it as. */
export function documentExtension(mediaType: string): string {
  return mediaType === "application/pdf" ? ".pdf" : mediaType.startsWith("text/") ? (mediaType === "text/markdown" ? ".md" : ".txt") : ".bin";
}

/** The router's words telling agy which files the person attached, by their paths on this host. */
export function attachedNote(paths: readonly string[]): string {
  return `The person attached ${paths.length === 1 ? "this file" : "these files"}. Read ${paths.length === 1 ? "it" : "them"} from disk:\n${paths.map((file) => `- ${file}`).join("\n")}`;
}

export function taskImages(messages: unknown): AcpImage[] {
  const at = newestUserIndex(messages);
  if (at < 0) return [];
  return blocksOf((messages as Message[])[at]!.content).map(acpImage).filter((image): image is AcpImage => !!image);
}

// ---- The person's mid-turn messages (§4d-iii "Steering") ----------------------------------------
//
// Claude Code hands a message the person sends while a turn runs to its model beside the next tool
// result (measured 2026-12-10, Claude Code 2.1.335 and 2.1.339), in one of two forms:
// - for a Claude model (a recording endpoint, `claude-sonnet-4-5`), in a reminder of its own: with text
//   only, appended to the tool_result's content string; with an image, as a text block after the
//   tool_result and the image block after that;
// - for an agy model (the repo proxy and real agy, `agy-gemini-4-hydrogen`, 2.1.339 `claude -p`), bare:
//   a text block of its own after the tool_result, "The user sent a new message while you were
//   working:\n<words>\n\nThis is how Claude Code surfaces messages … Address the message above as you
//   continue this turn.", no reminder tags. The bare form counts only as a text block of a message that
//   carries a tool result, never inside a tool's result (a tool's output could quote it).
// Only the person's words between the fixed opening and closing sentences (and the images) ever reach
// agy, never Claude Code's sentences; `userText` drops the notes, read or not, as it drops reminders.
//
// A note is read by Claude Code's known outer structure, never by the first closing phrase or tag it
// meets: its fixed opening, then the person's words up to the LAST exact closing sentence (and tag)
// after which only what Claude Code puts there follows (other whole reminders; for the bare form, words
// a "send now" joined on). The person's words may hold a pasted `</system-reminder>` or Claude Code's
// own sentences: bounded by the outer ends, they are still the person's (red-team round 1, 2026-12-10:
// the first match cut the words short or left Claude Code's text in them; round 2: such words were
// then dropped whole, with their screenshot, and replay dropped them too). Two notes in one text are
// split only at Claude Code's exact seam (a closing sentence, then the next opening). Where the outer
// structure still cannot say where the words end (more than one closing sentence and something else
// after the last), the words up to the FIRST exact closing sentence go: none of Claude Code's text,
// rather than nothing. A note with no closing sentence at all bounds nothing and is not read.

const QUEUED_HEAD = "The user sent a new message while you were working:\n";
/**
 * Claude Code's closing sentence, exactly (measured 2026-12-10 on 2.1.335 and 2.1.339; the same text is
 * in the 2.1.339 binary). A note's words end where it starts.
 */
const QUEUED_FOOTER = "\n\nThis is how Claude Code surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a separate conversation turn. Address the message above as you continue this turn.";
/** What only Claude Code's note says: a "send now" addition holding one of these is not read (`addedAfter`). */
const QUEUED_MARKS = ["<system-reminder>", "</system-reminder>", QUEUED_HEAD.trim(), "This is how Claude Code surfaces messages the user sends mid-turn"];
const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A reminder note's opening. */
const NOTE_OPEN = /<system-reminder>\s*The user sent a new message while you were working:\n/;
/** A reminder note's closing sentence and tag; the bare note's closing sentence. */
const NOTE_CLOSE = new RegExp(`${escaped(QUEUED_FOOTER)}\\n?[ \\t]*</system-reminder>`, "g");
const BARE_CLOSE = new RegExp(escaped(QUEUED_FOOTER), "g");
/** The seam between two notes in one text: one's closing, the next one's opening. */
const NOTE_SEAM = new RegExp(`${escaped(QUEUED_FOOTER)}\\n?[ \\t]*</system-reminder>\\s*<system-reminder>\\s*${escaped(QUEUED_HEAD)}`);
const BARE_SEAM = new RegExp(`${escaped(QUEUED_FOOTER)}[ \\t]*\\n\\s*${escaped(QUEUED_HEAD)}`);

/**
 * Claude Code's notes in a text, in order: the person's words of each; `after`, the bare form's words
 * a "send now" joined on after the last note (the person's); `unread`, nothing could be bounded.
 * Undefined for a text with no note.
 */
type Notes = { words: string[]; after: string; unread: boolean } | undefined;

const marked = (words: string): boolean => QUEUED_MARKS.some((mark) => words.includes(mark));

/** Where every match of the global `re` in `text` starts and ends. */
function spans(text: string, re: RegExp): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  re.lastIndex = 0;
  for (let found = re.exec(text); found; found = re.exec(text)) out.push({ start: found.index, end: found.index + found[0].length });
  return out;
}

/**
 * The notes from just after the first one's opening (`body`) to the text's end. `close`: a note's
 * closing; `seam`: two notes' seam; `clean`: what may follow the last note (whitespace, whole reminders).
 */
function notesOf(body: string, close: RegExp, seam: RegExp, rest: (after: string) => string): Notes {
  const parts = body.split(seam);
  const last = parts.pop()!;
  const words = parts.map((part) => part.trim());
  const ends = spans(last, close);
  if (!ends.length) return words.some(Boolean) ? { words, after: "", unread: false } : { words: [], after: "", unread: true };
  // The last closing after which only Claude Code's own (or nothing) follows.
  for (let i = ends.length - 1; i >= 0; i--) {
    if (!rest(last.slice(ends[i]!.end)).trim()) return { words: [...words, last.slice(0, ends[i]!.start).trim()], after: "", unread: false };
  }
  // Something else after the last closing: with one closing, the person's words joined on ("send now");
  // with more, where the words end cannot be told: those up to the first closing go, nothing after it.
  const after = rest(last.slice(ends.at(-1)!.end)).trim();
  if (ends.length === 1) return { words: [...words, last.slice(0, ends[0]!.start).trim()], after: marked(after) ? "" : after, unread: false };
  return { words: [...words, last.slice(0, ends[0]!.start).trim()], after: "", unread: false };
}

/**
 * The bare form: the text block opens with the note's opening sentence; one or more notes, then
 * possibly words a "send now" joined on. Undefined for a block that does not open with the sentence.
 */
function bareNotes(text: string): Notes {
  const rest = text.replace(/^\s+/, "");
  if (!rest.startsWith(QUEUED_HEAD)) return undefined;
  return notesOf(rest.slice(QUEUED_HEAD.length), BARE_CLOSE, BARE_SEAM, (after) => after);
}

/**
 * The reminder form: from the first note's opening to the text's end, one or more notes, then other
 * whole reminders of Claude Code's. What comes before the first note is the tool's own output.
 * Undefined for a text with no note's opening.
 */
function reminderNotes(text: string): Notes {
  const open = NOTE_OPEN.exec(text);
  if (!open) return undefined;
  return notesOf(text.slice(open.index + open[0].length), NOTE_CLOSE, NOTE_SEAM, (after) => after.replace(REMINDER, ""));
}

/** A text's notes as `queuedWords` reads them: the bare form only for a text block of its own (`bare`). */
function notesIn(text: string, bare: boolean): Notes {
  return (bare ? bareNotes(text) : undefined) ?? reminderNotes(text);
}

/**
 * The person's words in each of Claude Code's "sent a new message while you were working" notes in
 * `text`: its reminders, and (`bare`, a text block of its own) the bare note. `unread`: a note whose
 * words cannot be bounded at all (no closing sentence).
 */
function queuedIn(text: string, out: { words: string[]; unread: boolean; found: boolean }, bare = false): void {
  // A notification's report quoting Claude Code's note is the report, never the person's words (notifications.ts).
  const notes = notesIn(withoutNotifications(text), bare);
  if (notes === undefined) return;
  out.found = true;
  if (notes.unread) out.unread = true;
  else out.words.push(...notes.words.filter(Boolean));
}

/**
 * A text block of a message with tool results, without Claude Code's notes: of a bare note only the
 * words a "send now" joined on after it; of a reminder note's block what comes before its opening and,
 * after it, words joined on that are not Claude Code's.
 */
function withoutNotes(text: string): string {
  const bare = bareNotes(text);
  if (bare !== undefined) return bare.after;
  const open = NOTE_OPEN.exec(text);
  if (!open) return text;
  const notes = reminderNotes(text);
  return [text.slice(0, open.index), notes?.after ?? ""].filter((part) => part.trim()).join("\n\n");
}

/**
 * The person's images earlier in the conversation, in order: every user message before the newest
 * (its images beside a tool result too, those of a message the person sent mid-turn or with "send
 * now"). A replay hands them to agy after its text, which tells them only as `[image]` or in "The
 * person added while you were working: …" (red-team round 2, 2026-12-10: only images inside Claude
 * Code's note were restored, and a "send now" screenshot was lost).
 */
export function historyImages(messages: unknown): AcpImage[] {
  if (!Array.isArray(messages)) return [];
  const newest = newestUserIndex(messages);
  const out: AcpImage[] = [];
  for (let i = 0; i < newest; i++) {
    const message = messages[i] as Message | undefined;
    if (message?.role !== "user") continue;
    for (const block of blocksOf(message.content)) {
      const image = acpImage(block);
      if (image) out.push(image);
    }
  }
  return out;
}

/** A short key of an image's bytes: a steer agy has not received names its images by it (`Binding.steerPending`). */
export function imageKey(data: string): string {
  return shortHash(data);
}

/** The images in `messages` (user messages, beside or inside tool results) whose `imageKey` is one of `keys`, in that order. */
export function imagesByKey(messages: unknown, keys: readonly string[]): AcpImage[] {
  const found = new Map<string, AcpImage>();
  const look = (blocks: Block[]): void => {
    for (const block of blocks) {
      const image = acpImage(block);
      if (image) found.set(imageKey(image.data), image);
      else if (block.type === "tool_result") look(blocksOf((block as { content?: unknown }).content));
    }
  };
  for (const message of Array.isArray(messages) ? messages as Message[] : []) if (message?.role === "user") look(blocksOf(message.content));
  return keys.map((key) => found.get(key)).filter((image): image is AcpImage => !!image);
}

/** What `forkHistory` knows of the conversation a forked session carries up to the message it was forked at. */
export type ForkHistory = {
  /** The id of every tool call and tool result in the whole request (the router's cards too). */
  toolIds: ReadonlySet<string>;
  /**
   * The person's own words in the messages before the newest user message, whitespace collapsed: their
   * messages (without Claude Code's reminders and notifications) and the words of the messages they sent
   * mid-turn (Claude Code's notes around them). Never an assistant reply or a tool's result, which may
   * quote anything.
   */
  text: string;
  /**
   * The keys (`NoteItem.id`) of the notifications the user and system messages before the newest user message
   * hold, derived as the router derives them when it tells a notification (`notificationItems`): a pending
   * notification of the parent's is kept only when its key is one of these. A generated key is never in the
   * messages' raw text, which holds the task id and the report, not the hash.
   */
  noteKeys: ReadonlySet<string>;
  /** Whether the messages before the newest user message hold an image with each of these `imageKey`s. */
  hasImages(keys: readonly string[]): boolean;
};

/**
 * The conversation of a forked Claude Code session as its first request carries it: the messages up to
 * the one the person edited, and that one. What a parent session had pending in turns after the fork's
 * point (a steer agy never received, a card's stored result) names things this history does not hold.
 */
export function forkHistory(messages: unknown): ForkHistory {
  // Claude Code's notes of a mid-turn message may sit in a system row after the tool result: back in its message.
  const rows = withQueuedNotes(messages);
  const list = Array.isArray(rows) ? rows as Message[] : [];
  const toolIds = new Set<string>();
  const words: string[] = [];
  const noteKeys = new Set<string>();
  const at = newestUserIndex(messages);
  const lookIn = (blocks: Block[]): void => {
    for (const block of blocks) {
      const one = block as Block & { id?: unknown; tool_use_id?: unknown; content?: unknown };
      if (one.type === "tool_use" && typeof one.id === "string") toolIds.add(one.id);
      if (one.type === "tool_result" && typeof one.tool_use_id === "string") toolIds.add(one.tool_use_id);
      if (one.type === "tool_result") lookIn(blocksOf(one.content));
    }
  };
  list.forEach((message, i) => {
    lookIn(blocksOf(message?.content));
    if (!(at < 0 || i < at) || (message?.role !== "user" && message?.role !== "system")) return;
    // The keys the notifications of this message got when they were told (`notificationTurn`, `notificationsBeside`): its row's position is part of an event's.
    const items = message.role === "system" || onlyNotifications(message) ? notificationItems(message, i) : remindedNotifications(message, i);
    for (const item of items) noteKeys.add(item.id);
    if (message.role !== "user") return;
    const own = userText(message.content);
    if (own) words.push(own);
    const queued = queuedNotesOf(message.content);
    if (queued) words.push(...queued.words);
  });
  const collapse = (parts: readonly string[]): string => parts.join("\n").replace(/\s+/g, " ").trim();
  return {
    toolIds,
    text: collapse(words),
    noteKeys,
    hasImages: (keys) => keys.length === imagesByKey(at > 0 ? list.slice(0, at) : [], keys).length,
  };
}

/**
 * Claude Code 2.1.345's SDK puts queued notes in a separate system row directly after
 * the router tool's result. Restore the older adjacent-block layout before extracting
 * the task, matching retries or replaying history. Keep row positions (notification IDs)
 * and never treat ordinary system text or a quoted note in a report as a user prompt.
 */
export function withQueuedNotes(messages: unknown): unknown {
  if (!Array.isArray(messages)) return messages;
  const list = messages as Message[];
  let copy: Message[] | undefined;
  for (let i = 1; i < list.length; i++) {
    const row = list[i];
    const prev = list[i - 1];
    if (row?.role !== "system" || prev?.role !== "user" || !Array.isArray(prev.content)) continue;
    if (!prev.content.some((b) => b?.type === "tool_result" && isRouterToolId(b.tool_use_id))) continue;
    const take: Block[] = [];
    const keep: Block[] = [];
    for (const block of blocksOf(row.content)) {
      const text = block.type === "text" && typeof block.text === "string" ? block.text.trim() : "";
      if (text.startsWith(QUEUED_HEAD) && text.endsWith(QUEUED_FOOTER)) take.push(block);
      else keep.push(block);
    }
    if (!take.length) continue;
    copy ??= list.slice();
    copy[i - 1] = { ...prev, content: [...prev.content, ...take] };
    copy[i] = { ...row, content: keep };
  }
  return copy ?? messages;
}

/** The notes of the newest user message, when it carries a tool result: their words, and whether any was found or could not be read. */
function queuedNotes(messages: unknown): { words: string[]; unread: boolean; found: boolean } | undefined {
  const at = newestUserIndex(messages);
  return at < 0 ? undefined : queuedNotesOf((messages as Message[])[at]!.content);
}

/** The notes of one user message's content (`queuedNotes`). */
function queuedNotesOf(content: unknown): { words: string[]; unread: boolean; found: boolean } | undefined {
  if (!Array.isArray(content)) return undefined;
  const out = { words: [] as string[], unread: false, found: false };
  let results = false;
  for (const block of content as (Block & { content?: unknown })[]) {
    if (block?.type === "text" && typeof block.text === "string") queuedIn(block.text, out, true);
    else if (block?.type === "tool_result") {
      results = true;
      if (typeof block.content === "string") queuedIn(block.content, out);
      else if (Array.isArray(block.content)) for (const part of block.content as Block[]) if (part?.type === "text" && typeof part.text === "string") queuedIn(part.text, out);
    }
  }
  return results ? out : undefined;
}

/**
 * Whether the newest user message carries one of Claude Code's notes around a mid-turn message, read or
 * not: its images are that message's (`queuedWords` hands them over), never an image of its own.
 */
export function carriesQueued(messages: unknown): boolean {
  return !!queuedNotes(messages)?.found;
}

/**
 * The messages the person sent mid-turn that the newest user message carries (beside a tool result):
 * their words, and the images Claude Code put beside them. Undefined when it carries none. A note
 * whose words cannot be bounded at all (`queuedIn`'s `unread`: no closing sentence, which Claude Code
 * always writes) gives no words, but its images still go (red-team round 2, 2026-12-10: nothing went).
 */
export function queuedWords(messages: unknown): { text: string; images: AcpImage[] } | undefined {
  const out = queuedNotes(messages);
  if (!out?.found) return undefined;
  const content = (messages as Message[])[newestUserIndex(messages)]!.content;
  // Images beside a tool result are the queued message's: Claude Code's own results carry theirs inside.
  const images = (content as Block[]).map((block) => (block ? acpImage(block) : undefined)).filter((image): image is AcpImage => !!image);
  if (!out.words.length && !images.length) return undefined;
  return { text: out.words.join("\n\n"), images };
}

// ---- "Send now" (§4d-iii "Steering") ------------------------------------------------------------
//
// The person's "send now" on a queued message makes Claude Code abort the request in flight and send it
// again with the queued words and images joined onto the end of its newest message (no interrupt note).
// The cut message is kept as a short key (`cutOf`) so the resend is recognised and only what it added
// reaches agy (`addedAfter`).

const shortHash = (value: string): string => crypto.createHash("sha256").update(value).digest("hex").slice(0, 24);

type CutItem = { text: string } | { image: AcpImage } | { result: string };

/**
 * A user message's blocks as a transcript reads them, in order: its text and images, and the results it
 * returns for the router's own cards (a steer point's above all: a "send now" after a steer resends the
 * steer's result request with the new words joined on). Undefined for one that returns another tool's
 * result (another model's tool loop, never a cut turn of agy's).
 */
function plainBlocks(content: unknown): CutItem[] | undefined {
  const out: CutItem[] = [];
  for (const block of blocksOf(content) as (Block & { tool_use_id?: unknown; is_error?: unknown; content?: unknown })[]) {
    if (block.type === "tool_result") {
      if (!isRouterToolId(block.tool_use_id)) return undefined;
      out.push({ result: `${String(block.tool_use_id)}:${block.is_error === true ? 1 : 0}:${shortHash(JSON.stringify(block.content ?? null))}` });
      continue;
    }
    if (block.type === "text" && typeof block.text === "string") {
      const text = withoutReminders(block.text).replace(LOCAL_COMMAND, "").replace(LADDER_LINE, "").replace(MARKER_LINE, "").trim();
      if (text) out.push({ text });
    } else {
      const image = acpImage(block);
      if (image) out.push({ image });
    }
  }
  return out;
}

const itemKey = (item: CutItem): string => ("text" in item ? `t:${item.text.length}:${shortHash(item.text)}` : "image" in item ? `i:${shortHash(item.image.data)}` : `r:${item.result}`);

/**
 * The newest user message as `addedAfter` recognises it later: one short key per text or image block
 * and per result of a router card. Undefined for another tool's result, or a message with none of these.
 */
export function cutOf(messages: unknown): string[] | undefined {
  const at = newestUserIndex(messages);
  if (at < 0) return undefined;
  const blocks = plainBlocks((messages as Message[])[at]!.content);
  return blocks?.length ? blocks.map(itemKey) : undefined;
}

/**
 * What the newest user message adds to the cut message `cut` (`cutOf`): it begins with the same blocks
 * (its last text block may go on past the cut one's text), and the rest is the person's words and
 * images. Undefined when it does not begin so, adds nothing or another result, or carries Claude Code's
 * interrupt note (an Esc, not a resend).
 */
export function addedAfter(cut: readonly string[], messages: unknown): { text: string; images: AcpImage[] } | undefined {
  const at = newestUserIndex(messages);
  if (at < 0 || !cut.length) return undefined;
  const blocks = plainBlocks((messages as Message[])[at]!.content);
  if (!blocks || blocks.length < cut.length) return undefined;
  if (blocks.slice(cut.length).some((item) => "result" in item)) return undefined;
  const added: CutItem[] = [];
  for (let i = 0; i < cut.length; i++) {
    const block = blocks[i]!;
    if (itemKey(block) === cut[i]) continue;
    // The last cut text block may have had the new words joined onto it.
    const [kind, length, hash] = cut[i]!.split(":");
    if (i !== cut.length - 1 || kind !== "t" || !("text" in block)) return undefined;
    const n = Number(length);
    if (!(block.text.length > n) || shortHash(block.text.slice(0, n)) !== hash) return undefined;
    const rest = block.text.slice(n).trim();
    if (rest) added.push({ text: rest });
  }
  added.push(...blocks.slice(cut.length));
  const text = added.flatMap((item) => ("text" in item ? [item.text] : [])).join("\n\n");
  const images = added.flatMap((item) => ("image" in item ? [item.image] : []));
  if (!text && !images.length) return undefined;
  if (new RegExp(INTERRUPTED.source).test(text)) return undefined;
  // Never Claude Code's note text as the person's: an addition that holds any of it is not read.
  if (marked(text)) return undefined;
  return { text, images };
}

/**
 * Whether the newest user turn returns tool results: another model's agent loop in progress, not a
 * task. A result for one of the router's own cards (a question card, a task card: `isRouterToolId`)
 * is the person's answer to agy or Claude Code running the card, not a tool loop.
 */
export function answersToolCalls(messages: unknown): boolean {
  const at = newestUserIndex(messages);
  if (at < 0) return false;
  const content = (messages as Message[])[at]!.content;
  return Array.isArray(content) && content.some((block: Block & { tool_use_id?: unknown }) => block?.type === "tool_result" && !isRouterToolId(block.tool_use_id));
}

/** One result Claude Code returned for a router card: its id, whether it is an error (a refusal), and its text. */
export type QuestionReply = { toolUseId: string; isError: boolean; text: string; images?: RelayImage[]; imageOmitted?: true };

// Only inline pixels *inside* the matching tool result. Sibling images are queued user input.
// Don't fetch a URL or read a filesystem path provided in a result.
function screenResult(content: unknown): Pick<QuestionReply, "images" | "imageOmitted"> {
  const images: RelayImage[] = [];
  let left = 8 * 1024 * 1024;
  let omitted = false;
  for (const part of blocksOf(content)) {
    if (part.type !== "image") continue;
    const source = part.source as { type?: unknown; data?: unknown; media_type?: unknown } | undefined;
    const data = source?.data;
    const mime = source?.media_type;
    if (source?.type !== "base64" || typeof mime !== "string" || !/^image\/(png|jpeg|webp|gif)$/.test(mime)
      || typeof data !== "string" || !data || data.length > left || images.length >= 4 || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+=*$/.test(data) || data.endsWith("===")) {
      omitted = true;
      continue;
    }
    left -= data.length;
    images.push({ type: "image", data, mimeType: mime });
  }
  return { ...(images.length ? { images } : {}), ...(omitted ? { imageOmitted: true } : {}) };
}

/** The newest user turn's results for the router's question cards (`isQuestionToolId`). */
export function questionReplies(messages: unknown): QuestionReply[] {
  return cardReplies(messages, isQuestionToolId);
}

/** The newest user turn's results for any of the router's own cards (`isRouterToolId`), or those `which` names. */
export function cardReplies(messages: unknown, which: (id: unknown) => boolean = isRouterToolId): QuestionReply[] {
  const at = newestUserIndex(messages);
  if (at < 0) return [];
  const content = (messages as Message[])[at]!.content;
  if (!Array.isArray(content)) return [];
  const out: QuestionReply[] = [];
  for (const block of content as (Block & { tool_use_id?: unknown; is_error?: unknown; content?: unknown })[]) {
    if (block?.type !== "tool_result" || !which(block.tool_use_id)) continue;
    const text = typeof block.content === "string" ? block.content
      : Array.isArray(block.content) ? block.content.map((part: Block) => (part?.type === "text" && typeof part.text === "string" ? part.text : "")).join("\n") : "";
    out.push({ toolUseId: block.tool_use_id as string, isError: block.is_error === true, text: text.trim(),
      ...(block.is_error !== true && isRelayToolId(block.tool_use_id) && Array.isArray(block.content) ? screenResult(block.content) : {}),
    });
  }
  return out;
}

/** The result for the card call `id` in any user message of the request, newest first; undefined without one. */
export function cardReplyAnywhere(messages: unknown, id: string): QuestionReply | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as Message | null;
    if (message?.role !== "user" || !Array.isArray(message.content)) continue;
    const found = cardReplies([message], (tool) => tool === id);
    if (found.length) return found[0];
  }
  return undefined;
}

/** Claude Code's own notes when the person stops a turn (Esc), which are not words of theirs. */
const INTERRUPTED = /\[Request interrupted by user(?: for tool use)?\]/g;

/**
 * Whether a block is Claude Code's own stop note: a text block that is nothing but "[Request
 * interrupted by user]" (or "… for tool use"), reminders aside. Claude Code writes it as a block of its
 * own; the same words inside the person's text are theirs (red-team round 2, 2026-12-11: they were
 * removed from the person's message wherever they stood).
 */
function stopNoteBlock(block: Block): boolean {
  return block.type === "text" && typeof block.text === "string" && ONLY_STOP_NOTE.test(withoutReminders(block.text));
}

/** The newest user message's blocks without Claude Code's stop notes. */
function newestWithoutStopNotes(messages: unknown): Block[] | undefined {
  const at = newestUserIndex(messages);
  if (at < 0) return undefined;
  return blocksOf((messages as Message[])[at]!.content).filter((block) => !stopNoteBlock(block));
}

/** The newest user turn's own text (`extractTask`), without Claude Code's interrupt notes: what the person typed. */
export function personText(messages: unknown): string {
  const blocks = newestWithoutStopNotes(messages);
  return blocks ? userText(blocks) : "";
}

/** Whether the newest user turn carries Claude Code's interrupt note: the person stopped the turn (Esc), not a "send now". */
export function interruptNoted(messages: unknown): boolean {
  const at = newestUserIndex(messages);
  return at >= 0 && blocksOf((messages as Message[])[at]!.content).some(stopNoteBlock);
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
    // A deliverable's copy is linked in the Claude app's scratchpad; agy is told only its name.
    const text = withoutDeliverablePaths(turns[i]!.text);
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

const REPLAY_HEAD = "Earlier in this conversation (for context):\n";
const REPLAY_NOW = "\n\nNow: ";

/** A fresh session's prompt: the history as context, then the task. The task alone when there is none. */
export function replayPrompt(history: readonly Turn[], task: string): string {
  if (!history.length) return task;
  return `${REPLAY_HEAD}${transcript(history)}${REPLAY_NOW}${task}`;
}

/**
 * A compaction's single prompt in a throwaway session: the conversation as text, then the router's
 * request for a summary (`summaryRequest`) with the person's own /compact instructions, if any.
 */
export function compactionPrompt(history: readonly Turn[], personal?: string, files: readonly InstructionFile[] = []): string {
  const instructions = files.length ? `${instructionsPrompt(files)}\n\n` : "";
  return `${instructions}Conversation to summarize:\n${transcript(history)}\n\n${summaryRequest(personal)}`;
}

function textOfSystem(system: unknown): string {
  if (typeof system === "string") return system;
  return Array.isArray(system) ? system.map((block: Block) => (typeof block?.text === "string" ? block.text : "")).join("\n") : "";
}

/** Claude Code's own system text of a request: its system prompt, then its environment messages (newest first). Never the person's words. */
export function systemTexts(system: unknown, messages?: unknown): string[] {
  const list = Array.isArray(messages) ? messages as unknown[] : [];
  const texts = [textOfSystem(system)];
  for (let i = list.length - 1; i >= 0; i--) {
    if (isContextMessage(list[i])) texts.push(blocksOf((list[i] as Message).content).map((block) => (typeof block.text === "string" ? block.text : "")).join("\n"));
  }
  return texts;
}

// Claude Code 2.1.339's session-title request: its system prompt opens "You are naming a coding session
// so the user can pick it out of a long list of sessions." and asks for JSON with one "title" field
// (read from its binary, 2026-12-10).
const TITLE_REQUEST = /\bYou are naming a coding session\b/;

/** Whether a request is Claude Code's session-title request. */
export function isTitleRequest(json: { system?: unknown }): boolean {
  return TITLE_REQUEST.test(textOfSystem(json.system));
}

// Claude Code 2.1.339's plan-mode reminders: "Plan mode is active. The user indicated that they do
// not want you to execute yet …" and the sparse "Plan mode still active (see full instructions …)".
const PLAN_MODE = /\bPlan mode (?:is |still )?active\b/;

/**
 * Whether Claude Code is in plan mode for this turn: its system prompt, a `<system-reminder>` of
 * the newest user message, or a `role: "system"` message adjacent to the newest user turn (Claude
 * Code 2.1.339's system channel) says so. Text the person typed does not count, and earlier turns'
 * system messages do not carry over once plan mode ends.
 */
export function planModeActive(json: { system?: unknown; messages?: unknown }): boolean {
  if (PLAN_MODE.test(textOfSystem(json.system))) return true;
  if (!Array.isArray(json.messages)) return false;
  const list = json.messages as Message[];
  const at = newestUserIndex(list);
  if (at < 0) return false;
  for (const block of blocksOf(list[at]!.content)) {
    if (block.type !== "text" || typeof block.text !== "string") continue;
    // Not a notification's report quoting Claude Code's plan-mode reminder (notifications.ts).
    for (const reminder of withoutNotifications(block.text).match(REMINDER) ?? []) {
      if (PLAN_MODE.test(reminder)) return true;
    }
  }
  const hasPlanInSystem = (message: Message | undefined): boolean =>
    !!message && blocksOf(message.content).some((block) => block.type === "text" && typeof block.text === "string" && PLAN_MODE.test(block.text));
  for (let i = at + 1; i < list.length && list[i]?.role === "system"; i++) {
    if (hasPlanInSystem(list[i])) return true;
  }
  for (let i = at - 1; i >= 0 && list[i]?.role === "system"; i--) {
    if (hasPlanInSystem(list[i])) return true;
  }
  return false;
}

/** Active eager-delegation directive carried on the newest turn's hidden context. */
export type EagerDelegation = { mode?: string };

function matchEagerText(text: string): EagerDelegation | undefined {
  const m = EAGER_NOTE.exec(text);
  if (!m) return undefined;
  const mode = m[1]?.trim();
  return mode ? { mode } : {};
}

function matchEagerMessage(message: unknown): EagerDelegation | undefined {
  const m = message as Message | null;
  if (!m) return undefined;
  for (const block of blocksOf(m.content)) {
    if (block.type !== "text" || typeof block.text !== "string") continue;
    const found = matchEagerText(block.text.replace(/<\/?system-reminder>/g, "\n"));
    if (found) return found;
  }
  return undefined;
}

/**
 * Whether ClaudeRipple's eager-delegation mode is active for this turn: inspects the newest user
 * message's `<system-reminder>` blocks, any standalone trailing note block attached by `prompt.submit`
 * `context`, and `role: "system"` messages adjacent to the newest user turn (Claude Code 2.1.339's
 * system channel). Plain text typed by the person does not count, and earlier turns' system messages
 * do not carry over once eager mode is turned off.
 */
export function eagerDelegation(json: { messages?: unknown }): EagerDelegation | undefined {
  if (!Array.isArray(json.messages)) return undefined;
  const list = json.messages as Message[];
  const at = newestUserIndex(list);
  if (at < 0) return undefined;
  const current = list[at]!;
  const blocks = blocksOf(current.content);
  const multi = Array.isArray(current.content);
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    if (block.type !== "text" || typeof block.text !== "string") continue;
    for (const reminder of withoutNotifications(block.text).match(REMINDER) ?? []) {
      const found = matchEagerText(reminder.replace(/<\/?system-reminder>/g, "\n"));
      if (found) return found;
    }
    if (multi && i > 0) {
      const stripped = withoutReminders(block.text).trim();
      const exact = EAGER_NOTE_EXACT.exec(stripped);
      if (exact) {
        const mode = exact[1]?.trim();
        return mode ? { mode } : {};
      }
    }
  }
  for (let i = at + 1; i < list.length && list[i]?.role === "system"; i++) {
    const found = matchEagerMessage(list[i]);
    if (found) return found;
  }
  for (let i = at - 1; i >= 0 && list[i]?.role === "system"; i--) {
    const found = matchEagerMessage(list[i]);
    if (found) return found;
  }
  return undefined;
}

/**
 * Per-turn orchestrator directive handed to `agy` while ClaudeRipple eager delegation is on.
 * `nativeSubagents`: agy's own subagents are allowed in its process (ARCHITECTURE §4d-iii "Native
 * subagents"); the person's workers still come first.
 */
export function eagerDelegationPrompt(eager: EagerDelegation, nativeSubagents = false): string {
  const prefix = eager.mode ? `ClaudeRipple mode ${eager.mode}` : "ClaudeRipple";
  const own = nativeSubagents
    ? "Delegate through these tools first: they follow the worker rules the person set. Start subagents of your own only when the person asks for them."
    : "Delegate only through these tools: they follow the worker rules the person set. Do not start subagents of your own.";
  return `[${prefix}: the person wants you to delegate. Hand multi-file implementation, research across several files, mechanical edits and independent reviews to the ripple worker tools (\`delegate_worker\` for one task, \`delegate_workers\` for independent tasks in parallel), each with a self-contained brief and a check you can verify. Workers run in the background and each report comes to you as a new message: once they are under way, tell the person what is running and end your turn. Keep judgment, small edits and the final review of what the workers return for yourself. Do it yourself too when a handful of tool calls settle it, such as reading a log, a lookup whose place you know, a one-place change or a quick check: a worker costs a brief, a cold start and a wait, more than such work takes. Also keep work that rests on this conversation, such as a handoff document, a summary of this session or an answer about what was said or decided here: a worker sees only its brief, never this conversation. ${own}]`;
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
// prompt), and a fork inherits its parent's environment block, so these notices are never followed:
// their words in a subagent's messages make the turn `unsure` (it runs nowhere).
const WORKTREE_LINE = /^[ \t]*(?:-[ \t]*)?This is a git worktree\b/m;
const FORK_MARKER = /\bYou are operating in an isolated git worktree\b/;
const WORKFLOW_MARKER = /\ba separate working copy of the worktree\b/;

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

/** Whether a fork's or a Workflow agent's worktree notice words appear in a subagent's own messages. */
function worktreeNoticeWords(messages: unknown[]): boolean {
  for (const message of messages) {
    const m = message as Message | null;
    if (m?.role !== "user") continue;
    for (const block of blocksOf(m.content)) {
      if (block.type !== "text" || typeof block.text !== "string") continue;
      const text = withoutReminders(block.text);
      if (FORK_MARKER.test(text) || WORKFLOW_MARKER.test(text)) return true;
    }
  }
  return false;
}

/**
 * Where the session's turn runs, from what Claude Code itself wrote:
 * - the environment block Claude Code writes (`# Environment` … ` - Primary working directory: /path`,
 *   or `<env>` … `Working directory: /path` in older CLIs), in the system prompt or in a `system`-role
 *   message (`isContextMessage`; Claude Code 2.1.339 sends it so, main session and subagents alike), the
 *   newest first. A block that says it is a worktree wins over a block that does not;
 * - but a subagent whose own messages carry a fork's or a Workflow agent's worktree notice words
 *   (`worktreeNoticeWords`), genuine or quoted, is `unsure` and runs nowhere: neither the notice nor
 *   the (possibly inherited) block can be trusted to name its checkout.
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
  // A fork or Workflow agent's notice cannot be told from the same words quoted in a brief, and a
  // fork inherits its parent's (worktree-marked) environment block, so neither the notice nor the
  // block can be trusted once those words appear: such a subagent is run nowhere (owner, 2026-12-09,
  // after two review rounds found a quoted notice and an inherited block each picking a wrong checkout).
  if (subagent && worktreeNoticeWords(list)) return { worktree: true, unsure: true };
  const found = blocks.map(environmentIn).filter((env): env is SessionFolder => !!env);
  const worktree = found.find((env) => env.worktree);
  if (worktree) return worktree;
  return found[0] ?? {};
}

/**
 * The folder a Claude Code session last worked in, from its own transcript on this host
 * (`~/.claude/projects/<folder>/<session id>.jsonl`, every row carries `cwd`). The environment block
 * is sent once, early in a conversation: a conversation rewound to its start no longer carries it,
 * and the router forgets the folder it saw when it restarts, so such a session's turns were refused
 * with "no working directory" (2026-12-09). Undefined when the id is not a session id, no transcript
 * is found, or its last rows name no folder.
 */
export function transcriptCwd(sessionId: string, home = os.homedir()): string | undefined {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) return undefined;
  const projects = path.join(home, ".claude", "projects");
  let folders: string[];
  try { folders = fs.readdirSync(projects); } catch { return undefined; }
  for (const folder of folders) {
    const file = path.join(projects, folder, `${sessionId}.jsonl`);
    let fd: number | undefined;
    try {
      fd = fs.openSync(file, "r");
      const size = fs.fstatSync(fd).size;
      const length = Math.min(size, 256 * 1024);
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, size - length);
      const rows = buffer.toString("utf8").split("\n");
      for (let i = rows.length - 1; i >= 0; i--) {
        const match = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(rows[i]!);
        if (!match) continue;
        const dir = JSON.parse(`"${match[1]}"`) as string;
        if (path.isAbsolute(dir)) return dir;
      }
    } catch { /* not this folder's */ } finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  return undefined;
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** How much of a transcript's head `forkParent` reads: the lineage record is among its first rows. */
const FORK_HEAD_BYTES = 64 * 1024;

/**
 * The Claude Code session this one was forked from, when it was born of a fork: the person edited an
 * earlier (or stopped) message and resent it, and the Claude app went on under a new session id
 * (2026-12-16). Read from the head of the new session's own transcript
 * (`~/.claude/projects/<folder>/<session id>.jsonl`): Claude Code writes there, before the first
 * request, a `{"type":"derived-from","v":1,"sessionId":<id>,"sessions":[…]}` row whose entries
 * `{"type":"claude_code_session","id","via"}` are the session's lineage, inherited ones included (a
 * fork of a fork lists both forks, the older first; `launch` entries carry `started` and name sessions
 * of the same family, not how this one began). The last `fork` or `clear` entry naming another session
 * is how this one began: a `fork` gives its parent; a `clear` (a fresh conversation, whatever forks came
 * before it) gives none. Undefined when the id is not a session id, no transcript or record is found in
 * the head, or the session did not begin as a fork. Only the file's first 64 KiB are read.
 */
export function forkParent(sessionId: string, home = os.homedir()): string | undefined {
  if (!SESSION_ID.test(sessionId)) return undefined;
  const projects = path.join(home, ".claude", "projects");
  let folders: string[];
  try { folders = fs.readdirSync(projects); } catch { return undefined; }
  for (const folder of folders) {
    const file = path.join(projects, folder, `${sessionId}.jsonl`);
    let fd: number | undefined;
    let head: string;
    try {
      fd = fs.openSync(file, "r");
      const buffer = Buffer.alloc(FORK_HEAD_BYTES);
      const read = fs.readSync(fd, buffer, 0, FORK_HEAD_BYTES, 0);
      head = buffer.subarray(0, read).toString("utf8");
      // A row cut by the read's end is not read.
      if (read === FORK_HEAD_BYTES) head = head.slice(0, head.lastIndexOf("\n") + 1);
    } catch { continue; } finally { if (fd !== undefined) fs.closeSync(fd); }
    for (const row of head.split("\n")) {
      if (!row.includes("\"derived-from\"")) continue;
      let record: { type?: unknown; sessionId?: unknown; sessions?: unknown };
      try { record = JSON.parse(row) as typeof record; } catch { continue; }
      if (record?.type !== "derived-from" || record.sessionId !== sessionId || !Array.isArray(record.sessions)) continue;
      let began: { id: string; via: string } | undefined;
      for (const entry of record.sessions as { type?: unknown; id?: unknown; via?: unknown }[]) {
        if (entry?.type !== "claude_code_session" || typeof entry.id !== "string" || entry.id === sessionId) continue;
        if (entry.via === "fork" || entry.via === "clear") began = { id: entry.id, via: entry.via };
      }
      return began?.via === "fork" && SESSION_ID.test(began.id) ? began.id : undefined;
    }
    // This folder's transcript has no record in its head: the session did not begin as a fork.
    return undefined;
  }
  return undefined;
}

const PLATFORM_LINE = /^[ \t]*(?:-[ \t]*)?Platform:[ \t]*([a-z0-9_]+)[ \t]*$/gm;

/**
 * The platform Claude Code says the session runs on (` - Platform: darwin` in its environment block,
 * Node's `process.platform` names), the newest block first; undefined when no block says. A session on
 * a remote (SSH) host runs Claude Code there (ARCHITECTURE §1a), and the host must be Linux or another
 * POSIX system, so a platform other than the router's means the session's files are not on this host.
 */
export function sessionPlatform(system: unknown, messages?: unknown): string | undefined {
  const list = Array.isArray(messages) ? messages as unknown[] : [];
  const blocks = [textOfSystem(system)];
  for (let i = list.length - 1; i >= 0; i--) {
    if (isContextMessage(list[i])) blocks.push(blocksOf((list[i] as Message).content).map((block) => (typeof block.text === "string" ? block.text : "")).join("\n"));
  }
  for (const text of blocks) {
    const at = Math.max(text.lastIndexOf("# Environment"), text.lastIndexOf("<env>"));
    const found = lastMatch(PLATFORM_LINE, at >= 0 ? text.slice(at) : text);
    if (found) return found;
  }
  return undefined;
}

/** The folder `sessionFolder` reads for a main session: undefined when there is none, or none readable. */
export function workingDirectory(system: unknown, messages?: unknown): string | undefined {
  return sessionFolder(system, messages).dir;
}

// ---- Plan mode -----------------------------------------------------------------------------------

/** What agy's tool calls said of a call so far, for a permission request that does not repeat it. */
export type KnownCall = { kind?: unknown; locations?: unknown; rawInput?: unknown };

/** agy's own folder for a session's artifacts (its plan among them): `~/.gemini/antigravity-cli/brain`. */
export function agyBrainDir(home = os.homedir()): string {
  return path.join(home, ".gemini", "antigravity-cli", "brain");
}

/** agy's own step-per-line transcript of a session. */
function agyTranscriptFile(brain: string, sessionId: string): string {
  return path.join(brain, sessionId, ".system_generated", "logs", "transcript_full.jsonl");
}

/** Where agy's transcript of a session ends now (its length in bytes; 0 when there is none yet): taken as a prompt is sent. */
export function transcriptMark(brain: string, sessionId: string | undefined): number {
  if (!sessionId) return 0;
  try {
    return fs.statSync(agyTranscriptFile(brain, sessionId)).size;
  } catch {
    return 0;
  }
}

/**
 * agy's finished answer to its newest prompt, as agy's own transcript recorded it
 * (`<brain>/<session>/.system_generated/logs/transcript_full.jsonl`, one step per line: `type`
 * USER_INPUT / PLANNER_RESPONSE / GENERIC / SYSTEM_MESSAGE, `source`, `status`, `created_at` to the
 * second, `content`, `tool_calls`; read from agy 1.5.x brains, 2026-12-09). It is the newest
 * PLANNER_RESPONSE when that is the model's, DONE, with text and no tool call, after a USER_INPUT
 * recorded **after `mark`** (`transcriptMark`, the file's length when the prompt was sent: agy appends
 * a step per line, so everything past it is this prompt's). Undefined otherwise, or when the file
 * cannot be read or is shorter than the mark (rewritten). On 2026-12-09 agy recorded such an answer
 * (step 144, DONE) while background tasks it started still showed RUNNING, and never ended the ACP
 * prompt: the turn failed 10 minutes later as silent. A time bound (a USER_INPUT no earlier than the
 * prompt, to the second) let a previous prompt's answer through when the new prompt went out within a
 * second or two of it and agy had recorded nothing of it yet (red-team 2026-12-11).
 */
export function finishedAnswer(brain: string, sessionId: string, mark: number): string | undefined {
  let raw: string;
  try {
    const all = fs.readFileSync(agyTranscriptFile(brain, sessionId));
    if (all.length < mark) return undefined;
    raw = all.subarray(mark).toString("utf8");
  } catch {
    return undefined;
  }
  let asked = false;
  let last: { source?: unknown; status?: unknown; content?: unknown; tool_calls?: unknown } | undefined;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let step: { type?: unknown } & NonNullable<typeof last>;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    if (step.type === "USER_INPUT") {
      asked = true;
      last = undefined;
    } else if (step.type === "PLANNER_RESPONSE") last = step;
  }
  if (!asked || !last || last.source !== "MODEL" || last.status !== "DONE") return undefined;
  if (Array.isArray(last.tool_calls) && last.tool_calls.length) return undefined;
  return typeof last.content === "string" && last.content.trim() ? last.content : undefined;
}

/** The part of `answer` not already at the end of `streamed` (what the reply sent of it so far). */
export function unstreamed(streamed: string, answer: string): string {
  const whole = answer.trim();
  if (!whole || streamed.includes(whole)) return "";
  const tail = streamed.slice(-whole.length);
  for (let k = Math.min(tail.length, whole.length); k > 0; k--) {
    if (tail.endsWith(whole.slice(0, k))) return whole.slice(k);
  }
  return whole;
}

/** Kinds that only look: allowed in plan mode. */
const LOOKING = new Set(["read", "search", "fetch"]);

/** Every file a call names: its locations and the path fields of its arguments. */
function callPaths(call: KnownCall): string[] {
  const out: string[] = [];
  if (Array.isArray(call.locations)) {
    for (const location of call.locations as { path?: unknown }[]) if (typeof location?.path === "string") out.push(location.path);
  }
  const input = call.rawInput && typeof call.rawInput === "object" ? call.rawInput as Record<string, unknown> : {};
  for (const field of ["TargetFile", "Path", "AbsolutePath", "FilePath", "file_path", "path"]) if (typeof input[field] === "string") out.push(input[field] as string);
  return out;
}

/**
 * Where `file` really is: the real path of its deepest existing ancestor (links and junctions
 * resolved), with the parts that do not exist yet appended (they cannot be links). Undefined when
 * that cannot be told: a dangling link on the way (writing through it lands wherever it points), or
 * any error but "does not exist".
 */
function realLocation(file: string): string | undefined {
  const rest: string[] = [];
  let at = path.resolve(file);
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(at), ...rest);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
      try {
        fs.lstatSync(at);
        return undefined; // it exists, yet its real path does not: a dangling link
      } catch { /* does not exist: look one level up */ }
    }
    const parent = path.dirname(at);
    if (parent === at) return undefined;
    rest.unshift(path.basename(at));
    at = parent;
  }
}

/**
 * Whether agy may do `call` while Claude Code is in plan mode: looking (read, search, fetch) is
 * allowed, and so is an edit whose every file is inside agy's own brain folder (where it writes its
 * plan, `implementation_plan.md`). An edit anywhere else, a command or any other kind is refused.
 * The kind and files are the request's own, else what agy's tool calls said of the same call.
 * Inside means really inside: both sides are compared as real paths, so a link or junction under the
 * brain folder that points into a project is an edit of that project, and refused.
 */
export function planModeAllows(call: KnownCall, brain: string): boolean {
  const kind = typeof call.kind === "string" ? call.kind : undefined;
  if (kind && LOOKING.has(kind)) return true;
  if (kind !== "edit") return false;
  const paths = callPaths(call);
  const root = realLocation(brain);
  if (!root || !paths.length) return false;
  return paths.every((file) => {
    if (!path.isAbsolute(file)) return false;
    const real = realLocation(file);
    return !!real && real.startsWith(root + path.sep);
  });
}

/**
 * The plan agy wrote for the person to read: a `write_file` of `implementation_plan.md` that it marks
 * user-facing (`ArtifactMetadata.UserFacing`), its text in `rawInput.Content` (agy 1.5.27). agy's
 * reply only links it (`file://…/brain/…`), a file the person cannot open from Claude Code, so its
 * text goes into the reply instead. Undefined for any other call.
 */
export function userFacingPlan(rawInput: unknown): string | undefined {
  return userFacingPlanFile(rawInput)?.content;
}

/**
 * agy's user-facing plan write: the file and the content it wrote. agy 1.5.27's `write_file` names the
 * file `Path` (measured 2026-12-10, `plan-probe.md`: `{Path, Content, Overwrite, ArtifactMetadata:
 * {RequestFeedback, Summary, UserFacing}}`); `TargetFile` is the older name.
 */
export function userFacingPlanFile(rawInput: unknown): { file: string; content: string } | undefined {
  if (!rawInput || typeof rawInput !== "object") return undefined;
  const input = rawInput as { TargetFile?: unknown; Path?: unknown; Content?: unknown; CodeContent?: unknown; ArtifactMetadata?: { UserFacing?: unknown } };
  const file = typeof input.TargetFile === "string" ? input.TargetFile : typeof input.Path === "string" ? input.Path : undefined;
  const content = typeof input.Content === "string" ? input.Content : typeof input.CodeContent === "string" ? input.CodeContent : undefined;
  if (!file || !content?.trim() || path.basename(file) !== "implementation_plan.md") return undefined;
  if (input.ArtifactMetadata && input.ArtifactMetadata.UserFacing === false) return undefined;
  return { file, content: content.trim() };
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

/**
 * agy's own short description of a tool call: `rawInput.toolSummary` (measured with agy 1.5.x: every
 * tool's arguments carry it, e.g. "List directory contents" for a `run_command`), else undefined.
 */
export function toolSummary(rawInput: unknown): string | undefined {
  const summary = rawInput && typeof rawInput === "object" ? (rawInput as { toolSummary?: unknown }).toolSummary : undefined;
  return typeof summary === "string" && summary.trim() ? summary : undefined;
}

/**
 * A title with every absolute path inside it cut to its last segment, so a command's executable
 * (`/opt/homebrew/bin/uv run …` becomes `uv run …`) and its file arguments read at a glance. URLs,
 * `/dev/…` and the middle of a word (`s/a/b/`) are left alone.
 */
export function shortTitle(title: string): string {
  return title.replace(/(?<![\w.~:/\\-])\/(?!dev\/)[\w.@+~-][^\s'"`;|&<>()]*/g, (path) => {
    const name = path.split("/").filter(Boolean).at(-1);
    return name ?? path;
  });
}

/** The live step for a tool call: agy's summary when it gave one, else the shortened title; icon kept. */
export function stepToolLine(kind: unknown, title: unknown, summary?: string): string {
  return toolLine(kind, summary ?? (typeof title === "string" ? shortTitle(title) : title));
}

/**
 * The structured live step for a tool call: its ACP kind, the short object it works on (the base name of
 * `locations[0].path`, else the title shortened; never a full path) and agy's summary when given.
 */
export function stepInfo(kind: unknown, title: unknown, locations: unknown, summary?: string): StepInfo {
  const path = Array.isArray(locations) ? (locations[0] as { path?: unknown } | undefined)?.path : undefined;
  const base = typeof path === "string" ? path.split(/[\\/]/).filter(Boolean).at(-1) : undefined;
  const target = base ?? (typeof title === "string" && title.trim() ? oneLine(shortTitle(title)) : undefined);
  return { kind: typeof kind === "string" && kind ? kind : "other", ...(target ? { target } : {}), ...(summary ? { summary: oneLine(summary) } : {}) };
}

/** A finished command's words for one that went on in the background. */
const WENT_BACKGROUND = /\b(?:running in the background|background (?:task|command|process)|still running)\b/i;

/**
 * Whether an `execute` call leaves a command of agy's running past its turn (agy 1.5.27's `run_command`:
 * `IsDaemon` "for long-running support processes … dev servers, file watchers"; a command that outlives
 * `WaitMsBeforeAsync` "continues running in the background as a task"): a daemon, or a finished call
 * whose output says it went on in the background. A call with `WaitMsBeforeAsync` that never settles
 * within the turn is counted by the caller.
 */
export function leavesBackground(rawInput: unknown, update: { status?: unknown; rawOutput?: unknown; content?: unknown }): boolean {
  if (rawInput && typeof rawInput === "object" && (rawInput as { IsDaemon?: unknown }).IsDaemon === true) return true;
  if (update.status !== "completed") return false;
  const raw = update.rawOutput;
  // A result that carries an exit code is a command that ended, whatever its output says ("still running" in a log it printed).
  if (exitCodeOf(raw) !== undefined) return false;
  const text = typeof raw === "string" ? raw : raw && typeof raw === "object" && typeof (raw as { output?: unknown }).output === "string" ? (raw as { output: string }).output : "";
  return WENT_BACKGROUND.test(text) || WENT_BACKGROUND.test(failureText({ content: update.content }));
}

/** The exit code agy's `run_command` result carries (`exitCode`, `ExitCode`, `exit_code`), if it gives one. */
export function exitCodeOf(rawOutput: unknown): number | undefined {
  if (!rawOutput || typeof rawOutput !== "object") return undefined;
  const raw = rawOutput as { exitCode?: unknown; ExitCode?: unknown; exit_code?: unknown };
  return [raw.exitCode, raw.ExitCode, raw.exit_code].find((value) => typeof value === "number" && Number.isFinite(value)) as number | undefined;
}

/** How many of a finished command's last output lines the thinking block keeps. */
const OUTPUT_TAIL = 5;

/**
 * What a finished command leaves in the thinking block (agy's `run_command`: `rawOutput.output`, and its
 * exit code where agy gives one): "↳ exit N: <command>" and the last few non-empty output lines,
 * trimmed and indented. Nothing when agy reported neither.
 */
export function commandDetail(title: unknown, rawOutput: unknown): string[] {
  if (!rawOutput || typeof rawOutput !== "object") return [];
  const raw = rawOutput as { output?: unknown };
  const code = exitCodeOf(rawOutput);
  const tail = typeof raw.output === "string" ? raw.output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-OUTPUT_TAIL) : [];
  if (code === undefined && !tail.length) return [];
  const command = oneLine(shortTitle(typeof title === "string" && title ? title : "command"), 80);
  return [`↳ ${code === undefined ? "" : `exit ${code}: `}${command}`, ...tail.map((line) => `  ${oneLine(line)}`)];
}

/** ACP tool kinds that only look: reading, searching, fetching, thinking. */
const LOOKING_KINDS: ReadonlySet<string> = new Set(["read", "search", "fetch", "think"]);

/** Whether a tool of this ACP kind may change something: anything but a looking kind, an unknown kind included. */
export function changesThings(kind: unknown): boolean {
  return !(typeof kind === "string" && LOOKING_KINDS.has(kind));
}

/** How many changed lines of one file an edit's detail shows before "… N more". */
const DIFF_LINES = 12;

/**
 * An edit agy finished, as its diff in the thinking block, the way Claude's own Edit row reads: the
 * file, how many lines were added and removed, and the changed lines (`-`/`+`), at most `DIFF_LINES`
 * a file. From the ACP `diff` content of agy's completed edit call (measured 2026-12-11, agy with
 * Gemini 4 Hydrogen: `write_file` and `edit_file` both end with `{type: "diff", path, oldText?,
 * newText}`, `oldText` absent for a new file). Lines the two texts share at either end are not shown.
 */
export function editDetail(content: unknown): string[] {
  const out: string[] = [];
  for (const item of Array.isArray(content) ? content as { type?: unknown; path?: unknown; oldText?: unknown; newText?: unknown }[] : []) {
    if (item?.type !== "diff" || typeof item.newText !== "string") continue;
    const before = typeof item.oldText === "string" ? splitLines(item.oldText) : [];
    const after = splitLines(item.newText);
    let head = 0;
    while (head < before.length && head < after.length && before[head] === after[head]) head++;
    let tail = 0;
    while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
    const removed = before.slice(head, before.length - tail);
    const added = after.slice(head, after.length - tail);
    const name = typeof item.path === "string" && item.path ? path.basename(item.path) : "file";
    const counts = typeof item.oldText === "string" ? `${added.length} added, ${removed.length} removed` : `new file, ${added.length} line${added.length === 1 ? "" : "s"}`;
    out.push(`↳ ${name}: ${counts}`);
    const lines = [...removed.map((line) => `  - ${oneLine(line, 160)}`), ...added.map((line) => `  + ${oneLine(line, 160)}`)];
    out.push(...lines.slice(0, DIFF_LINES));
    if (lines.length > DIFF_LINES) out.push(`  … ${lines.length - DIFF_LINES} more`);
  }
  return out;
}

function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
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

/**
 * agy's own task list: its `update_steps` tool (agy 1.5.27) arrives as an ordinary tool call, titled
 * "Run update_steps", whose `rawInput.steps` is `[{title, status: "in_progress" | "pending" | "done"}]`.
 * Shown as "• Run update_steps" it said nothing (2026-12-09). Undefined for any other call.
 */
export function agySteps(update: { title?: unknown; rawInput?: unknown; name?: unknown }): { title: string; status: string }[] | undefined {
  const steps = update.rawInput && typeof update.rawInput === "object" ? (update.rawInput as { steps?: unknown }).steps : undefined;
  if (!Array.isArray(steps) || !steps.length) return undefined;
  const named = update.name === "update_steps" || (typeof update.title === "string" && /\bupdate_steps\b/.test(update.title));
  const entries = steps.filter((step): step is { title: string; status?: unknown } => !!step && typeof (step as { title?: unknown }).title === "string");
  if (entries.length !== steps.length || (!named && !entries.every((step) => typeof step.status === "string"))) return undefined;
  return entries.map((step) => ({ title: step.title, status: typeof step.status === "string" ? step.status : "pending" }));
}

/** agy's steps as a checklist, and the index of the live one: the first in progress, else the first pending. */
export function stepsChecklist(steps: readonly { title: string; status: string }[]): { lines: string[]; live: number } {
  const lines = steps.map((step) => `${step.status === "done" || step.status === "completed" ? "☑" : "☐"} ${oneLine(step.title)}`);
  const running = steps.findIndex((step) => step.status === "in_progress");
  const live = running >= 0 ? running : steps.findIndex((step) => step.status !== "done" && step.status !== "completed");
  return { lines, live };
}

/** A plan update as a short checklist. */
export function planLines(entries: unknown): string[] {
  if (!Array.isArray(entries)) return [];
  return entries
    .filter((entry): entry is { content: string; status?: unknown } => !!entry && typeof (entry as { content?: unknown }).content === "string")
    .map((entry) => `${entry.status === "completed" ? "☑" : "☐"} ${oneLine(entry.content)}`);
}
