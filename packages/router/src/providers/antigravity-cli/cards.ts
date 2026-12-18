// agy's task list and its plan as Claude Code's own cards (ARCHITECTURE §4d-iii "Task list", "Plan
// approval").
//
// As with agy's questions (question.ts), the router only translates agy's own protocol messages into a
// `tool_use` Claude Code runs itself, and the person's verdict back into a short prompt in the router's
// own words. No Claude Code text or tool definition ever reaches agy.
//
// Measured on Claude Code 2.1.339 (`plan-probe.md` in the QA data folder): no Claude Code task tool is
// offered by default (TodoWrite is "disabled for this session"; TaskCreate, TaskUpdate and TaskList
// only with `CLAUDE_CODE_ENABLE_TODO_TOOLS=1`, as deferred tools). A deferred tool runs when called with
// input its schema takes. The Claude desktop app (2.1.335) offers its own list instead, the MCP tool
// `mcp__ccd_turn__update_plan` (`PLAN_TOOL`). So the card is drawn only where the request offers one of
// them; otherwise the task list stays the thinking block's checklist.

import crypto from "node:crypto";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import type { TaskBook } from "./pool.ts";
import type { AskQuestion, QuestionMapping } from "./question.ts";
import { withoutNotifications } from "./notifications.ts";

/** The router's own tool_use ids for task cards: `toolu_` and a marker, as the question cards' `toolu_agyq_`. */
const TASK_MARK = "agyt_";

export function taskToolId(): string {
  return `toolu_${TASK_MARK}${crypto.randomBytes(12).toString("hex")}`;
}

export function isTaskToolId(id: unknown): boolean {
  return typeof id === "string" && id.startsWith(`toolu_${TASK_MARK}`);
}

/**
 * Any of the router's own tool_use ids: a question card (`toolu_agyq_`), a task card (`toolu_agyt_`), a
 * plan card (`toolu_agyp_`), a call of agy's relayed to Claude Code's own tool (`toolu_agyr_`, relay.ts),
 * a steer point (`toolu_agys_`), the images of agy's answer handed to the app (`toolu_agyf_`), agy's
 * workers started as Claude Code's own background agents (`toolu_agyw_`, workers.ts), a worker's report
 * handed back to Claude Code (`toolu_agyh_`).
 */
export function isRouterToolId(id: unknown): boolean {
  return typeof id === "string" && /^toolu_agy[qtprsfwh]_/.test(id);
}

// ---- A worker's report handed back to Claude Code (§4d-iii "Worker reports (SubagentHandback)") --
//
// Claude Code 2.1.345 in the desktop app receives a subagent's report only as a `SubagentHandback`
// tool call, offered in the subagent request's `tools`. agy cannot call it (Claude Code's tool
// definitions never reach agy), so a worker turn that offers it ends on this call, carrying the
// report as agy's answer text. Only when the request offers the tool as a real (non-deferred) entry
// with an input schema taking `message`: headless `claude -p` does not offer it and gets plain text.

const HANDBACK_MARK = "agyh_";

/** The tool Claude Code's subagents report back with. */
export const HANDBACK_TOOL = "SubagentHandback";

export function handbackToolId(): string {
  return `toolu_${HANDBACK_MARK}${crypto.randomBytes(12).toString("hex")}`;
}

export function isHandbackToolId(id: unknown): boolean {
  return typeof id === "string" && id.startsWith(`toolu_${HANDBACK_MARK}`);
}

/**
 * Whether the request offers `SubagentHandback` as a tool with an input schema taking `message`:
 * present in `tools` (not only in a deferred list), with `input_schema.properties.message`. False
 * otherwise, leaving the turn ending as plain text as before.
 */
export function offersHandback(json: { tools?: unknown }): boolean {
  if (!Array.isArray(json.tools)) return false;
  return (json.tools as { name?: unknown; input_schema?: { properties?: unknown } }[]).some((tool) => {
    if (tool?.name !== HANDBACK_TOOL) return false;
    const properties = tool.input_schema?.properties;
    return !!properties && typeof properties === "object" && !Array.isArray(properties) && "message" in properties;
  });
}

// ---- agy's images shown in the conversation (§4d-iii "Rendering") -----------------------------
//
// Claude hands an image it made to the app with the app's `SendUserFile`, which the desktop app draws
// in the conversation and the phone (packages/remote `sessionFileTool`) reads from the transcript. agy
// cannot call it: the router does, a real tool_use Claude Code runs and records like Claude's own, where
// agy's answer linked the image (the answer goes on in the next response), or at its end for images
// whose place is not known. Its result goes nowhere: agy never called it and is never told of it.

const FILE_MARK = "agyf_";

/** The app's tool that shows files in the conversation (offered by the desktop app; the phone draws its record). */
export const SEND_FILE_TOOL = "SendUserFile";
/** The desktop app's preview and player formats share the inline limit. */
const INLINE_MEDIA = /\.(?:png|jpe?g|gif|webp|avif|bmp|mp4|webm|mov|m4v|ogv|mp3|m4a|aac|wav|flac|opus|ogg|oga)$/i;
const VECTOR = /\.svg$/i;
/** Maximum per kind in one call. */
export const SEND_FILE_MAX = 8;

export function fileToolId(): string {
  return `toolu_${FILE_MARK}${crypto.randomBytes(12).toString("hex")}`;
}

export function isFileToolId(id: unknown): boolean {
  return typeof id === "string" && id.startsWith(`toolu_${FILE_MARK}`);
}

/** The same two limits apply to streamed links and links recovered from agy's transcript. */
export function mediaKind(file: string): "inline" | "vector" | undefined {
  return INLINE_MEDIA.test(file) ? "inline" : VECTOR.test(file) ? "vector" : undefined;
}

/** The files for a recovered answer's card, in link order. */
export function mediaFiles(files: readonly string[]): string[] {
  const counts = { inline: 0, vector: 0 };
  return files.filter((file) => {
    const kind = mediaKind(file);
    return kind !== undefined && ++counts[kind] <= SEND_FILE_MAX;
  });
}

/**
 * The call that shows agy's images in the conversation. No caption: the app's file card names the files,
 * and a caption in the router's words read as an English line under the image (owner, 2026-12-11).
 */
export function sendFileCall(files: readonly string[]): ToolCall {
  return { id: fileToolId(), name: SEND_FILE_TOOL, input: { files: [...files], status: "normal", display: "render" } };
}

// ---- Steer points (§4d-iii "Steering") ---------------------------------------------------------
//
// Claude Code hands the person's mid-turn message to its model only beside a tool result (measured
// 2026-12-10, Claude Code 2.1.335 and 2.1.339, also after a tool a mod registers), and an agy turn
// makes none. When the mod says the person sent one, the router ends the response on a call of the
// mod's do-nothing tool; Claude Code runs it and sends its result with the message attached, which goes
// to agy's running prompt as a second prompt (agy 1.5.28 takes one mid-turn).

const STEER_MARK = "agys_";

/** The mod's do-nothing tool (`$.tool.register` in packages/mod: plugin `ripple`, tool `agy_steer_point`). */
export const STEER_TOOL = "mcp__ripple__agy_steer_point";

export function steerToolId(): string {
  return `toolu_${STEER_MARK}${crypto.randomBytes(12).toString("hex")}`;
}

export function isSteerToolId(id: unknown): boolean {
  return typeof id === "string" && id.startsWith(`toolu_${STEER_MARK}`);
}

/** One tool call the router hands Claude Code to run; a TaskCreate's `entry` is its step's key in the task book (`matchEntries`). */
export type ToolCall = { id: string; name: string; input: unknown; entry?: string };

// ---- Which tools the request offers ------------------------------------------------------------

type Block = { type?: unknown; text?: unknown };
type Message = { role?: unknown; content?: unknown };

const DEFERRED = /The following deferred tools are now available via ToolSearch\.[^\n]*\n([\s\S]*?)(?:\n\s*\n|$)/;

/**
 * The tools Claude Code runs on this request: those in `tools`, and the deferred ones its notice names
 * (a `system` message, "The following deferred tools are now available via ToolSearch. …", one per
 * line, `Name` or `Name: description`). A deferred tool runs when called with input its schema takes
 * (measured: ExitPlanMode, and TaskCreate where enabled); only the model is told to load it first.
 */
export function offeredTools(json: { tools?: unknown; system?: unknown; messages?: unknown }): Set<string> {
  const out = new Set<string>();
  if (Array.isArray(json.tools)) for (const tool of json.tools as { name?: unknown }[]) if (typeof tool?.name === "string") out.add(tool.name);
  const texts: string[] = [];
  const collect = (content: unknown): void => {
    if (typeof content === "string") texts.push(content);
    else if (Array.isArray(content)) for (const block of content as Block[]) if (block?.type === "text" && typeof block.text === "string") texts.push(block.text);
  };
  collect(json.system);
  // Claude Code's own channel: `system` messages (never the person's words).
  if (Array.isArray(json.messages)) for (const message of json.messages as Message[]) if (message?.role === "system") collect(message.content);
  for (const text of texts) {
    const list = DEFERRED.exec(text)?.[1];
    if (!list) continue;
    for (const line of list.split("\n")) {
      // MCP tools' names carry their server's, which may hold a hyphen (`mcp__claude-artifacts__…`).
      const name = /^\s*([A-Za-z][A-Za-z0-9_-]*)\s*(?::|$)/.exec(line)?.[1];
      if (name) out.add(name);
    }
  }
  return out;
}

// ---- Task list → Claude Code's task card -------------------------------------------------------

/** agy's task list entry (`update_steps`): its title and status (`pending`, `in_progress`, `done`). */
export type Step = { title: string; status: string };

/** A step's status in Claude Code's words. */
export function taskStatus(status: string): "pending" | "in_progress" | "completed" {
  return status === "done" || status === "completed" ? "completed" : status === "in_progress" ? "in_progress" : "pending";
}

/** A list's identity for coalescing: its entries and statuses. */
export function listKey(steps: readonly Step[]): string {
  return JSON.stringify(steps.map((step) => [step.title, taskStatus(step.status)]));
}

/**
 * The Claude desktop app's own task list (an MCP tool of its `ccd_turn` server, measured in the app's
 * 2.1.335 request: the app offers neither TodoWrite nor TaskCreate there). `{items, intro, scope}`
 * replaces the whole list (1–12 entries); the app checks off the last `in_progress` entry itself when
 * the turn ends normally.
 */
export const PLAN_TOOL = "mcp__ccd_turn__update_plan";
/** The most entries the app's list takes in one call. */
export const PLAN_MAX_ITEMS = 12;

/** Which of Claude Code's task tools the request offers, if any: Claude Code's own first (the CLI), then the desktop app's list. */
export type TaskTools = "todo" | "tasks" | "plan";

export function taskTools(offered: ReadonlySet<string>): TaskTools | undefined {
  if (offered.has("TodoWrite")) return "todo";
  if (offered.has("TaskCreate") && offered.has("TaskUpdate")) return "tasks";
  if (offered.has(PLAN_TOOL)) return "plan";
  return undefined;
}

/**
 * The desktop app's whole list as one `update_plan` call. `scope` is `first_task` for the conversation's
 * first list and `continuation` after it (the caller keeps that per conversation). `intro` is agy's own
 * words, never the router's: the title of the entry in progress, else of the first open one, else (a
 * finished list) of the last, the work just done. A list past `PLAN_MAX_ITEMS` is shown as the window of that many from its first open entry,
 * moved on as far as needed to hold the entry in progress (the intro's): agy may start a later entry
 * while earlier ones are still open (red-team round 1, 2026-12-10: the window left it out).
 * Undefined for an empty list (the tool takes 1–12 entries).
 */
export function planListCall(steps: readonly Step[], scope: "first_task" | "continuation"): ToolCall | undefined {
  if (!steps.length) return undefined;
  const open = steps.findIndex((step) => taskStatus(step.status) !== "completed");
  const live = steps.findIndex((step) => taskStatus(step.status) === "in_progress");
  let from = 0;
  if (steps.length > PLAN_MAX_ITEMS) {
    from = open < 0 ? steps.length : open;
    if (live >= from + PLAN_MAX_ITEMS) from = live - PLAN_MAX_ITEMS + 1;
    from = Math.max(0, Math.min(from, steps.length - PLAN_MAX_ITEMS));
  }
  const shown = steps.slice(from, from + PLAN_MAX_ITEMS);
  const intro = (steps[live] ?? steps[open] ?? steps.at(-1)!).title;
  return { id: taskToolId(), name: PLAN_TOOL, input: { intro, scope, items: shown.map((step) => ({ content: step.title, status: taskStatus(step.status) })) } };
}

/**
 * What an `update_plan` call shows the person: its intro and its entries with their statuses, not its
 * scope (first_task / continuation is the conversation's, not the list's) and not the entries a long
 * list leaves out of its window. Two calls with the same key show the same card.
 */
export function planListKey(call: ToolCall): string {
  const input = call.input as { intro?: unknown; items?: unknown };
  return JSON.stringify([input.intro, input.items]);
}

/** TodoWrite's whole list: every entry with Claude Code's status. */
export function todoCall(steps: readonly Step[]): ToolCall {
  return { id: taskToolId(), name: "TodoWrite", input: { todos: steps.map((step) => ({ content: step.title, status: taskStatus(step.status), activeForm: step.title })) } };
}

/**
 * The TaskCreate / TaskUpdate calls that bring Claude Code's list to `steps`: a create for an entry it
 * does not hold yet, an update for an entry whose status changed. An entry created now gets its status
 * in a later round, once Claude Code has said its id (`TaskCreate` answers `Task #N created
 * successfully: …`). An entry agy's list no longer holds is deleted (TodoWrite, too, replaces the whole
 * list). Empty when nothing changes. The book is not changed here: only Claude Code's successful results
 * change it (`noteResults`), so a call it refused, or a card that never came back, is owed still.
 */
export function taskCalls(steps: readonly Step[], book: TaskBook): ToolCall[] {
  const calls: ToolCall[] = [];
  const { keys, dropped } = matchEntries(steps, book);
  for (const entry of dropped) {
    const known = book.get(entry)!;
    if (known.id) calls.push({ id: taskToolId(), name: "TaskUpdate", input: { taskId: known.id, status: "deleted" } });
  }
  steps.forEach((step, at) => {
    const status = taskStatus(step.status);
    const entry = keys[at]!;
    const known = book.get(entry);
    if (!known) {
      calls.push({ id: taskToolId(), name: "TaskCreate", input: { subject: step.title, description: step.title, activeForm: step.title }, entry });
      return;
    }
    if (known.id && known.status !== status) calls.push({ id: taskToolId(), name: "TaskUpdate", input: { taskId: known.id, status } });
  });
  return calls;
}

/** The title an entry of the book belongs to (a repeated title's later entries are `title` `\0` `n`). */
const titleOfEntry = (entry: string): string => entry.split("\u0000")[0]!;

/**
 * Which book entry each step is, and which entries no step is any more. agy's steps carry no id, so
 * the book's entries (made once, never renamed or renumbered) are matched to the list again at every
 * change: only between the same title, and for a title the list repeats, in the order the entries
 * were made, taking the pairing that keeps the most statuses as they are (an exact status match counts
 * 2, any other pairing 1, so a pending namesake that was dropped is not mistaken for the completed one
 * that stayed — red-team 2026-12-10: two "Run tests" steps, the first dropped, deleted the wrong id).
 * It is a longest-common-subsequence over the namesakes; a tie keeps the earlier entry. A step with no
 * entry gets a new key (the title, or `title` `\0` `n` for the smallest `n` no entry of the book has).
 */
export function matchEntries(steps: readonly Step[], book: TaskBook): { keys: string[]; dropped: string[] } {
  const keys: string[] = new Array(steps.length);
  const matched = new Set<string>();
  const titles = new Set([...steps.map((step) => step.title), ...[...book.keys()].map(titleOfEntry)]);
  for (const title of titles) {
    const olds = [...book].filter(([entry]) => titleOfEntry(entry) === title);
    const news = steps.flatMap((step, at) => step.title === title ? [at] : []);
    const score = (i: number, j: number): number => olds[i]![1].status === taskStatus(steps[news[j]!]!.status) ? 2 : 1;
    const best = Array.from({ length: olds.length + 1 }, () => new Array<number>(news.length + 1).fill(0));
    for (let i = 1; i <= olds.length; i++) {
      for (let j = 1; j <= news.length; j++) best[i]![j] = Math.max(best[i - 1]![j]!, best[i]![j - 1]!, best[i - 1]![j - 1]! + score(i - 1, j - 1));
    }
    for (let i = olds.length, j = news.length; i > 0 && j > 0;) {
      if (best[i]![j] === best[i - 1]![j]) i--;
      else if (best[i]![j] === best[i]![j - 1]) j--;
      else {
        keys[news[j - 1]!] = olds[i - 1]![0];
        matched.add(olds[i - 1]![0]);
        i--;
        j--;
      }
    }
    // A step left over is a new entry, under the smallest key of its title the book (and this list's new entries) do not hold.
    for (const at of news) {
      if (keys[at] !== undefined) continue;
      let n = 1;
      const keyOf = (): string => n === 1 ? title : `${title}\u0000${n}`;
      while (book.has(keyOf()) || keys.includes(keyOf())) n++;
      keys[at] = keyOf();
    }
  }
  return { keys, dropped: [...book.keys()].filter((entry) => !matched.has(entry)) };
}

/** Whether `taskCalls` would call anything: an entry to create, delete, or set a status on. */
export function taskChanges(steps: readonly Step[], book: TaskBook): boolean {
  const { keys, dropped } = matchEntries(steps, book);
  for (const entry of dropped) if (book.get(entry)!.id) return true;
  return steps.some((step, at) => {
    const known = book.get(keys[at]!);
    return !known || (!!known.id && known.status !== taskStatus(step.status));
  });
}

const CREATED = /^Task #(\S+) created successfully: ([\s\S]*)$/;

/**
 * A task call by what it does, not its id (which is new on every card): the entry a TaskCreate makes, the
 * task and status a TaskUpdate sets. A call Claude Code refused is held back by this key until agy's
 * list changes; the list's other calls still go out (red-team 2026-12-10: one refused call held back the
 * whole list, so a task created beside it never got its status).
 */
export function callKey(call: ToolCall): string {
  const input = call.input as { subject?: unknown; taskId?: unknown; status?: unknown };
  return call.name === "TaskCreate" ? `create\0${call.entry ?? String(input.subject)}` : `${call.name}\0${String(input.taskId)}\0${String(input.status)}`;
}

/**
 * Book what Claude Code's results (by call id) say it did: an entry created under the id it gave, a
 * status set, an entry deleted. A call refused or without a result changes nothing, so the next change
 * of agy's list sends it again. Whether every call went through.
 */
export function noteResults(calls: readonly ToolCall[], results: ReadonlyMap<string, { text: string; isError: boolean }>, book: TaskBook, refused?: Set<string>): boolean {
  let all = true;
  for (const call of calls) {
    const result = results.get(call.id);
    const ok = !!result && !result.isError;
    if (call.name === "TaskCreate") {
      const match = ok ? CREATED.exec(result!.text.trim()) : null;
      if (match?.[1]) book.set(call.entry ?? (call.input as { subject: string }).subject, { id: match[1], status: "pending" });
      else {
        all = false;
        refused?.add(callKey(call));
      }
      continue;
    }
    if (call.name !== "TaskUpdate") continue;
    if (!ok) {
      all = false;
      refused?.add(callKey(call));
      continue;
    }
    const { taskId, status } = call.input as { taskId: string; status: string };
    for (const [title, known] of book) {
      if (known.id !== taskId) continue;
      if (status === "deleted") book.delete(title);
      else known.status = taskStatus(status);
    }
  }
  return all;
}

type HistoryBlock = { type?: unknown; id?: unknown; name?: unknown; input?: unknown; tool_use_id?: unknown; content?: unknown; is_error?: unknown };

/** The router's task card calls in a conversation, in order, and Claude Code's results for them by call id. */
function taskCardsIn(messages: unknown): { calls: { id: string; name: string; input: unknown }[]; results: Map<string, { text: string; isError: boolean }> } {
  const calls: { id: string; name: string; input: unknown }[] = [];
  const results = new Map<string, { text: string; isError: boolean }>();
  if (!Array.isArray(messages)) return { calls, results };
  for (const message of messages as { role?: unknown; content?: unknown }[]) {
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content as HistoryBlock[]) {
      if (message.role === "assistant" && block?.type === "tool_use" && isTaskToolId(block.id) && typeof block.name === "string") {
        calls.push({ id: block.id as string, name: block.name, input: block.input });
      } else if (message.role === "user" && block?.type === "tool_result" && isTaskToolId(block.tool_use_id)) {
        const text = typeof block.content === "string" ? block.content
          : Array.isArray(block.content) ? block.content.map((part: { type?: unknown; text?: unknown }) => (part?.type === "text" && typeof part.text === "string" ? part.text : "")).join("\n") : "";
        results.set(block.tool_use_id as string, { text, isError: block.is_error === true });
      }
    }
  }
  return { calls, results };
}

/**
 * A conversation's task book as its history shows it: the router's TaskCreate / TaskUpdate cards and
 * Claude Code's results, booked in order as they were when they came back (`noteResults`). The book is
 * kept in memory; a router restart lost it, and the next list then created again the tasks Claude Code
 * already held (and a finished one as new). Entries get their keys as `matchEntries` made them: the
 * title, a repeated title's later ones `title` `\0` `n` for the smallest `n` free at the time.
 */
export function taskBookFrom(messages: unknown): TaskBook {
  const book: TaskBook = new Map();
  const { calls, results } = taskCardsIn(messages);
  for (const call of calls) {
    if (call.name !== "TaskCreate" && call.name !== "TaskUpdate") continue;
    let entry: string | undefined;
    if (call.name === "TaskCreate") {
      const title = String((call.input as { subject?: unknown } | undefined)?.subject ?? "");
      let n = 1;
      const keyOf = (): string => n === 1 ? title : `${title}\u0000${n}`;
      while (book.has(keyOf())) n++;
      entry = keyOf();
    }
    noteResults([{ ...call, ...(entry ? { entry } : {}) } as ToolCall], results, book);
  }
  return book;
}

/** Whether the app's task list (`update_plan`) was shown in this conversation: a card of it that Claude Code ran. */
export function planShownIn(messages: unknown): boolean {
  const { calls, results } = taskCardsIn(messages);
  return calls.some((call) => call.name === PLAN_TOOL && results.has(call.id) && !results.get(call.id)!.isError);
}

// ---- Plan → Claude Code's plan approval card ----------------------------------------------------

const PLAN_MARK = "agyp_";

export function planToolId(): string {
  return `toolu_${PLAN_MARK}${crypto.randomBytes(12).toString("hex")}`;
}

export function isPlanToolId(id: unknown): boolean {
  return typeof id === "string" && id.startsWith(`toolu_${PLAN_MARK}`);
}

const PLAN_FILE = /(?:create your plan at|A plan file (?:already )?exists at)\s+(.+?\.md)(?=[\s.,;:)]*(?:\s|$))/gm;
const PLAN_REMINDER = /\bPlan mode (?:is |still )?active\b|## Plan File Info:/;

/**
 * Claude Code's own plan-mode reminders in the request, oldest first: in its system prompt, its `system`
 * messages, and the `<system-reminder>` blocks that open a user message's text block (where Claude Code
 * puts them; the person's words are a block of their own). A text that only quotes a reminder or a plan
 * path is not one.
 */
function planReminders(json: { system?: unknown; messages?: unknown }): string[] {
  const out: string[] = [];
  const texts = (content: unknown): string[] => typeof content === "string" ? [content]
    : Array.isArray(content) ? (content as Block[]).filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text as string) : [];
  for (const text of texts(json.system)) if (PLAN_REMINDER.test(text)) out.push(text);
  if (Array.isArray(json.messages)) {
    for (const message of json.messages as Message[]) {
      if (message?.role === "system") {
        for (const text of texts(message.content)) if (PLAN_REMINDER.test(text)) out.push(text);
      } else if (message?.role === "user") {
        for (const text of texts(message.content)) {
          // Only reminders at the very start of the block, one after another; never a notification's report
          // quoting one (its reminder is dropped whole first: notifications.ts).
          let rest = withoutNotifications(text);
          for (;;) {
            const opening = /^\s*<system-reminder>[\s\S]*?<\/system-reminder>/.exec(rest);
            if (!opening) break;
            if (PLAN_REMINDER.test(opening[0])) out.push(opening[0]);
            rest = rest.slice(opening[0].length);
          }
        }
      }
    }
  }
  return out;
}

/**
 * Claude Code's plan file for this session, named in its plan-mode reminder ("## Plan File Info: No
 * plan file exists yet. You should create your plan at <path> using the Write tool.", or "A plan file
 * already exists at <path>"; measured on 2.1.339): the newest reminder that names one. ExitPlanMode
 * shows that file. A path in any other text (the person's message quoting another plan) is never taken.
 * Undefined unless it is an absolute path.
 */
export function planFile(json: { system?: unknown; messages?: unknown }): string | undefined {
  let found: string | undefined;
  for (const text of planReminders(json)) for (const match of text.matchAll(PLAN_FILE)) found = match[1];
  return found && (found.startsWith("/") || /^[A-Za-z]:[\\/]/.test(found)) ? found : undefined;
}

/** The plan card's first step: Claude Code writes agy's plan into its plan file (ExitPlanMode shows that file). */
export function planWriteCall(file: string, plan: string): ToolCall {
  return { id: planToolId(), name: "Write", input: { file_path: file, content: plan.endsWith("\n") ? plan : `${plan}\n` } };
}

/** The plan card's second step, only once that Write succeeded: ExitPlanMode, the approval card. */
export function planExitCall(): ToolCall {
  return { id: planToolId(), name: "ExitPlanMode", input: {} };
}

/** What the person reads above agy's plan when Claude Code did not save it into its plan file, so no approval card can show it. */
export const PLAN_NOT_SAVED = "Claude Code could not save this plan into its plan file, so it is shown here instead of on the plan approval card. To go ahead, leave plan mode and ask for it to be implemented; to change it, reply with what to change.";

/** What the person decided on the plan card. */
export type PlanVerdict =
  | { kind: "approved"; edited?: string }
  | { kind: "rejected"; feedback?: string };

const APPROVED = /^User has approved your plan\b/;
const APPROVED_PLAN = /\n## Approved Plan:\n([\s\S]*)$/;
const SAID = /the user said:\s*\n?([\s\S]*)$/;
const REJECTED = /^The user doesn't want to (?:proceed with this tool use|take this action right now)\b/;
const REMINDERS = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
/** The phone's own whole sentences (packages/remote: its denial when the person left the feedback blank, and its expiry). */
const HOST_SENTENCES = [
  /^The user denied this from their phone\.$/,
  /^This permission request expired before anyone answered\.$/,
];
/**
 * Error texts that are not the person's words: Claude Code's own (tool errors in tags, refusals by rule,
 * mode or hook, its interrupt note) and the phone's (`HOST_SENTENCES`). A bare result reading as one of
 * them is no feedback, so none of them reaches agy; words Claude Code labels as the person's ("the user
 * said:") are judged by `HOST_SENTENCES` alone.
 */
const NOT_THE_PERSON = [
  /^<[a-z_][\w-]*>/i,
  /<\/?(?:tool_use_error|system-reminder)>/,
  /^\[Request interrupted/,
  /^Error\b/i,
  /^Permission to use \S+ has been denied\b/,
  /^Hook \S+ /,
  ...HOST_SENTENCES,
];

/**
 * ExitPlanMode's result as the person's verdict. Approved (measured on 2.1.339): "User has approved
 * your plan. …\n\n## Approved Plan:\n<plan>", the plan as approved, which the person may have edited;
 * the same text whether or not they chose to auto-accept edits. Refused: an error result, empty or
 * with the person's message (measured through the permission-prompt tool), or Claude Code's own
 * refusal ("The user doesn't want to proceed with this tool use. …", feedback after "the user said:").
 * `written` is the plan the card showed.
 *
 * Only the person's own words are feedback (they go to agy). A refusal from the app's or the phone's
 * card is the person's message alone (measured through the permission-prompt tool), so a bare text is
 * theirs unless it reads as Claude Code's or a host's own (`NOT_THE_PERSON`): such a refusal has no
 * feedback, and the turn ends.
 */
export function planVerdict(result: { text: string; isError: boolean } | undefined, written: string): PlanVerdict {
  if (!result) return { kind: "rejected" };
  const text = result.text.replace(REMINDERS, "").trim();
  if (!result.isError && APPROVED.test(text)) {
    const approved = APPROVED_PLAN.exec(result.text)?.[1]?.trim();
    return approved && approved !== written.trim() ? { kind: "approved", edited: approved } : { kind: "approved" };
  }
  if (REJECTED.test(text)) {
    // Words Claude Code labels as the person's are theirs, whatever they start with ("Error handling
    // needs …"; red-team 2026-12-10): only the hosts' own fixed sentences are not.
    const said = SAID.exec(text)?.[1]?.trim();
    return said && !HOST_SENTENCES.some((pattern) => pattern.test(said)) ? { kind: "rejected", feedback: said } : { kind: "rejected" };
  }
  if (!text || NOT_THE_PERSON.some((pattern) => pattern.test(text))) return { kind: "rejected" };
  return { kind: "rejected", feedback: text };
}

/** What agy is told after the person approved its plan, in the router's own words. */
export function approvedPrompt(edited?: string): string {
  return edited
    ? `I approved your plan with my own changes. Implement this version of it:\n\n${edited}`
    : "I approved your plan. Go ahead and implement it.";
}

/** What agy is told after the person sent its plan back with feedback, in the router's own words. */
export function revisePrompt(feedback: string): string {
  return `I'm not approving the plan yet. My feedback:\n\n${feedback}\n\nRevise the plan.`;
}

/** What agy is told before the person's new words after they closed its plan without approving it. */
export const PLAN_CLOSED = "I didn't approve your plan.";

/**
 * What agy is told when the person's new words ride beside a plan they closed: that it was not
 * approved, the feedback they sent it back with (if any, it was theirs to give), then the words.
 */
export function closedPrompt(feedback: string | undefined, words: string): string {
  return feedback ? `${PLAN_CLOSED} My feedback on it:\n\n${feedback}\n\n${words}` : `${PLAN_CLOSED}\n\n${words}`;
}

/**
 * The plan card whose results the newest user message holds: ExitPlanMode's result and the plan the
 * card's Write showed (both read from the request: the card's calls are in the assistant message
 * before it). Undefined when it holds none.
 */
export function planReply(messages: unknown): { exitId: string; result: { text: string; isError: boolean }; written: string } | undefined {
  if (!Array.isArray(messages)) return undefined;
  const list = messages as Message[];
  let at = list.length - 1;
  while (at >= 0 && list[at]?.role !== "user") at--;
  if (at < 0 || !Array.isArray(list[at]!.content)) return undefined;
  type Use = { type?: unknown; id?: unknown; name?: unknown; input?: unknown; tool_use_id?: unknown; is_error?: unknown; content?: unknown };
  const results = (list[at]!.content as Use[]).filter((block) => block?.type === "tool_result" && isPlanToolId(block.tool_use_id));
  if (!results.length) return undefined;
  // ExitPlanMode in the newest assistant message before; the plan it shows is the newest Write of the
  // card's own before it (the response before, since the Write goes out first on its own).
  let exitId: string | undefined;
  let written: string | undefined;
  for (let i = at - 1; i >= 0 && written === undefined; i--) {
    if (list[i]?.role !== "assistant" || !Array.isArray(list[i]!.content)) continue;
    for (const block of (list[i]!.content as Use[]).slice().reverse()) {
      if (block?.type !== "tool_use" || !isPlanToolId(block.id)) continue;
      if (block.name === "ExitPlanMode" && !exitId) exitId = block.id as string;
      if (block.name === "Write" && exitId && written === undefined) written = String((block.input as { content?: unknown } | undefined)?.content ?? "");
    }
    if (!exitId) break;
  }
  const exit = results.find((block) => block.tool_use_id === exitId);
  if (!exitId || !exit) return undefined;
  const text = typeof exit.content === "string" ? exit.content
    : Array.isArray(exit.content) ? (exit.content as Block[]).map((part) => (part?.type === "text" && typeof part.text === "string" ? part.text : "")).join("\n") : "";
  return { exitId, result: { text, isError: exit.is_error === true }, written: written ?? "" };
}

// ---- The person's permission mode ------------------------------------------------------------

/**
 * Claude Code's permission modes as its settings spell them. The request itself does not say which is
 * on (measured on 2.1.339: default, acceptEdits, bypassPermissions, auto and dontAsk requests are
 * identical; plan mode alone has its reminder), so the ClaudeRipple mod reports it per session before
 * each Antigravity agent request.
 */
export const PERMISSION_MODES: ReadonlySet<string> = new Set(["default", "acceptEdits", "bypassPermissions", "plan", "dontAsk", "auto"]);

/** How strict each of agy's modes is: a failed switch to a stricter one stops agy's turn (`modeNotChanged`). */
export const MODE_STRICTNESS = { unsandboxed: 0, auto: 1, "accept-edits": 2, default: 3, plan: 4 } as const;

/** What the person reads when agy's mode could not be changed to the stricter one their Claude Code mode asks for: agy's turn was stopped. */
export function modeNotChanged(mode: keyof typeof MODE_STRICTNESS): string {
  const name = mode === "plan" ? "plan mode" : mode === "default" ? "its mode that asks before edits and commands" : mode === "accept-edits" ? "its mode that asks before commands" : mode === "unsandboxed" ? "its mode without the terminal sandbox" : "auto mode";
  return `Antigravity could not be switched into ${name} to match your Claude Code permission mode, so its turn was stopped before it did anything more. Send your message again to continue.`;
}

/**
 * agy's mode for the person's Claude Code permission mode outside plan mode, where Claude Code's card
 * can ask them. `bypassPermissions` approves everything with agy's terminal sandbox off (`unsandboxed`,
 * owner 2026-12-16: Claude Code in that mode has no such limit); `auto` approves (agy's `auto`, sandboxed);
 * `acceptEdits` asks before commands; `default`
 * asks before edits and commands, and so does `dontAsk`, whose asks are denied (`deniesAsks`). Anything
 * else, and no word from the mod, fails closed in `default`: agy asks, never approves on its own (audit
 * 2026-12-11: no word ran in `auto`, so a Model Links route the mod did not report for, and `dontAsk`,
 * approved everything).
 */
export function agyModeFor(permissionMode: string | undefined): "unsandboxed" | "auto" | "default" | "accept-edits" {
  if (permissionMode === "bypassPermissions") return "unsandboxed";
  if (permissionMode === "auto") return "auto";
  return permissionMode === "acceptEdits" ? "accept-edits" : "default";
}

/**
 * agy's mode outside plan mode: where a card can ask (`asks`), the person's (`agyModeFor`); for a turn no
 * card can ask on, `auto` as before. `unsandboxed` only for a main session whose mod reported
 * `bypassPermissions` for this very request (`bypassReported`): a `bypassPermissions` remembered from an
 * earlier report is taken as `auto`, agy's sandboxed `auto` that bypass ran in before 2026-12-16 (security
 * round 2026-12-16: a stale report must never turn the sandbox off). A worker's turn carries no mode of
 * its own (the proxy hands the mod's report to main-session turns only), so it stays sandboxed.
 */
export function ordinaryAgyMode(permissionMode: string | undefined, asks: boolean, worker: boolean, bypassReported: boolean): "unsandboxed" | "auto" | "default" | "accept-edits" {
  if (worker) return "auto";
  const person = permissionMode === "bypassPermissions" && !bypassReported ? "auto" : permissionMode;
  if (asks) return agyModeFor(person);
  return person === "bypassPermissions" ? "unsandboxed" : "auto";
}

/** Whether the person's mode denies whatever would ask them (Claude Code's `dontAsk`): agy's asks are refused, no card goes out. */
export function deniesAsks(permissionMode: string | undefined): boolean {
  return permissionMode === "dontAsk";
}

// ---- Permission requests → an approval card ---------------------------------------------------

/** The labels agy's permission options get on the card, by kind. */
const OPTION_LABELS: Record<string, string> = { allow_once: "Allow once", allow_always: "Allow always", reject_once: "Deny", reject_always: "Deny always" };
const OPTION_NOTES: Record<string, string> = { allow_once: "This time only", allow_always: "Antigravity does not ask again for this", reject_once: "Antigravity does not do it", reject_always: "Antigravity does not do it, now or later" };
const ACTIONS: Record<string, string> = { edit: "edit", execute: "run", read: "read", delete: "delete", move: "move", search: "search", fetch: "fetch" };

const flat = (text: string, max: number): string => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

const PERMISSION_ASK = "Allow Antigravity to ";

/**
 * What a card whose text is streamed above it adds to its question: the phone shows a long reply as a
 * preview with "Show all" (packages/remote: 400 characters of a text past 32 KiB; the app's own
 * expander past 1,200 characters or 12 lines), and Allow authorizes all of it.
 */
export const SHOW_ALL_NOTE = 'On the phone, tap "Show all" if it is cut off.';

/** What a permission card's question asks to do ("run: ls -la"), or undefined for any other question. */
export function permissionAction(question: string): string | undefined {
  const asked = question.endsWith(` ${SHOW_ALL_NOTE}`) ? question.slice(0, -SHOW_ALL_NOTE.length - 1) : question;
  return asked.startsWith(PERMISSION_ASK) && asked.endsWith("?") ? asked.slice(PERMISSION_ASK.length, -1) : undefined;
}

/** What a permission request would do, in a few words (progress lines and logs only, never the card): its command, else its file, else agy's title. */
export function permissionSubject(request: RequestPermissionRequest): string {
  const call = request.toolCall;
  const raw = (call?.rawInput ?? {}) as { CommandLine?: unknown; Path?: unknown; TargetFile?: unknown };
  const pick = [raw.CommandLine, raw.Path, raw.TargetFile, (call?.locations as { path?: unknown }[] | undefined)?.[0]?.path, call?.title]
    .find((value): value is string => typeof value === "string" && !!value.trim());
  return flat(pick ?? "an action", 300);
}

/**
 * The most the reply shows of what a permission request would do (its command, its change); past it the
 * request is denied rather than shown cut, since "Allow" must never authorize more than the person saw.
 */
export const PERMISSION_SHOW_MAX = 100_000;
/** The longest command the card's question itself holds, verbatim: one line, no control characters. */
const INLINE_MAX = 200;

/**
 * `text` in a Markdown code fence longer than any run of backticks it holds, so it shows verbatim. The
 * longest run is found in one pass: spreading every run into `Math.max` overflows the call stack on a
 * large text full of backticks (red-team 2026-12-10), before the size check could deny it.
 */
function fenced(text: string, lang = ""): string {
  let longest = 0;
  for (const run of text.matchAll(/`+/g)) if (run[0].length > longest) longest = run[0].length;
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${lang}\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
}

/** A change agy supplied (ACP `diff` content), as old lines then new lines; a new file's lines all `+`. */
function diffText(diff: { oldText?: unknown; newText?: unknown }): string {
  const lines = (text: string, mark: string): string[] => text.split("\n").map((line) => `${mark}${line}`);
  const old = typeof diff.oldText === "string" ? lines(diff.oldText, "-") : [];
  return [...old, ...lines(typeof diff.newText === "string" ? diff.newText : "", "+")].join("\n");
}

const oneLine = (text: string): boolean => text.length <= INLINE_MAX && !/[\u0000-\u001f\u007f]/.test(text);

const objectOf = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});

/**
 * agy's own notes on a command, which do not change what runs: its summary, how long it waits before
 * reporting the command as running in the background, and its own judgement that it is safe.
 */
const COMMAND_NOTES: ReadonlySet<string> = new Set(["toolSummary", "WaitMsBeforeAsync", "SafeToAutoRun"]);

/**
 * Exactly what a permission request would do, as the card's question and, where the question cannot
 * hold it verbatim, the full text shown above the card (`detail`, Markdown): a command whole and
 * unchanged (lines and spacing kept), each change agy supplied (its ACP `diff` content, else the file's
 * new content), else agy's whole tool input. Nothing is cut or collapsed: what "Allow" authorizes is
 * what the person sees. `tooLarge` when that text is past `PERMISSION_SHOW_MAX`: the request is
 * denied, not shown in part. `known`: what agy's tool calls said of the same call.
 */
export function permissionShown(request: RequestPermissionRequest, known: { kind?: unknown; rawInput?: unknown } = {}): { question: string; detail?: string; tooLarge?: true } {
  const call = request.toolCall;
  const kind = String(call?.kind ?? known.kind ?? "");
  // What agy's tool calls said of the same call, with the request's own fields over it: the request may
  // repeat only part of the call (measured shape: the call's `{CommandLine, Cwd}`, the request's
  // `{CommandLine}`), and Allow authorizes the call as agy will run it.
  const raw = { ...objectOf(known.rawInput), ...objectOf(call?.rawInput) };
  const action = ACTIONS[kind] ?? "do";
  const path = [raw.Path, raw.TargetFile, (call?.locations as { path?: unknown }[] | undefined)?.[0]?.path]
    .find((value): value is string => typeof value === "string" && !!value.trim());
  const where = path && oneLine(path) ? ` ${path}` : "";
  // The size is checked on what would be shown before any of it is fenced: a text past the limit is
  // denied without being built (`fenced` scans the whole text).
  // The question says the text above is the whole of it, and how to see it all on the phone.
  const shown = (question: string, size: number, detail: () => string): { question: string; detail?: string; tooLarge?: true } =>
    size > PERMISSION_SHOW_MAX ? { question, tooLarge: true } : { question: `${question} ${SHOW_ALL_NOTE}`, detail: detail() };
  const command = typeof raw.CommandLine === "string" && raw.CommandLine.trim() ? raw.CommandLine : undefined;
  if (command !== undefined) {
    // Where it runs, and anything else agy gave that changes how it runs (an environment, a timeout):
    // the person sees them beside the command. agy's own notes on it are not part of what runs.
    const cwd = typeof raw.Cwd === "string" && raw.Cwd.trim() && oneLine(raw.Cwd) ? raw.Cwd : undefined;
    const settings = Object.fromEntries(Object.entries(raw).filter(([field]) => field !== "CommandLine" && !COMMAND_NOTES.has(field) && !(field === "Cwd" && cwd !== undefined)));
    const extra = Object.keys(settings).length ? JSON.stringify(settings, null, 2) : "";
    const inFolder = cwd !== undefined ? ` in ${cwd}` : "";
    if (!extra && oneLine(command) && command === command.trim()) return { question: `${PERMISSION_ASK}run${inFolder}: ${command}?` };
    // Its size, so a preview cut short does not pass for the whole command.
    const lines = command.replace(/\n$/, "").split("\n").length;
    const size = lines > 1 ? `${lines}-line` : `${command.length}-character`;
    return shown(`${PERMISSION_ASK}run the ${size} command shown in full above${cwd !== undefined ? `, in ${cwd}` : ""}?`, command.length + extra.length, () =>
      `Antigravity asks to run this command${inFolder}:\n\n${fenced(command, "sh")}${extra ? `\n\nwith these settings:\n\n${fenced(extra, "json")}` : ""}`);
  }
  const diffs = (Array.isArray(call?.content) ? call.content : []).filter((item): item is { type: "diff"; path: string; oldText?: string | null; newText: string } => (item as { type?: unknown })?.type === "diff");
  if (diffs.length) {
    const texts = diffs.map((diff) => diffText(diff));
    const size = texts.reduce((sum, text) => sum + text.length, 0);
    return shown(`${PERMISSION_ASK}${action}${diffs.length === 1 ? where : " the files"} as shown in full above?`, size, () =>
      `Antigravity asks to ${action}:\n\n${diffs.map((diff, at) => `${typeof diff.path === "string" ? diff.path : "(no path)"}\n\n${fenced(texts[at]!, "diff")}`).join("\n\n")}`);
  }
  const input = Object.fromEntries(Object.entries(raw).filter(([field]) => field !== "toolSummary"));
  if (typeof input.Content === "string") {
    const content = input.Content;
    return shown(`${PERMISSION_ASK}${action}${where} as shown in full above?`, content.length, () => `Antigravity asks to ${action}${where ? ` ${path}` : ""} with this content:\n\n${fenced(content)}`);
  }
  if (Object.keys(input).some((field) => field !== "Path" && field !== "TargetFile")) {
    const json = JSON.stringify(input, null, 2);
    return shown(`${PERMISSION_ASK}${action}${where} as shown in full above?`, json.length, () => `Antigravity asks to ${action}:\n\n${fenced(json, "json")}`);
  }
  // Nothing but a file or a title: that is all agy said it would do.
  const subject = path ?? (typeof call?.title === "string" && call.title.trim() ? call.title : "an action");
  if (oneLine(subject)) return { question: `${PERMISSION_ASK}${action}: ${subject}?` };
  return shown(`${PERMISSION_ASK}${action} as shown in full above?`, subject.length, () => `Antigravity asks to ${action}:\n\n${fenced(subject)}`);
}

/** Whether the request's AskUserQuestion takes a `preview` per option (Claude Code 2.1.339's does, measured in a real request). */
export function takesPreview(tool: unknown): boolean {
  const option = (tool as { input_schema?: { properties?: { questions?: { items?: { properties?: { options?: { items?: { properties?: Record<string, unknown> } } } } } } } } | undefined)
    ?.input_schema?.properties?.questions?.items?.properties?.options?.items?.properties;
  return !!option && typeof option === "object" && "preview" in option;
}

/**
 * agy's permission request as one AskUserQuestion question, "Allow Antigravity to run: <command>?",
 * with agy's own options, each labelled in Claude Code's words (agy 1.5.27 offers `allow` and `deny`
 * only: Allow once / Deny); the card's own "Other" box takes a note, which denies and is told to agy
 * after its prompt. What the question cannot hold verbatim is `detail`, which the reply shows in full
 * right above the card, and each option's `preview` too where the card takes one (`preview`).
 * `{tooLarge}` when that is too large to show: the request is denied, never shown in part. Undefined
 * when the request has no option to allow or none to refuse, more than the card holds, or two that
 * would read the same.
 */
export function permissionCard(request: RequestPermissionRequest, known: { kind?: unknown; rawInput?: unknown } = {}, preview = false): { mapping: QuestionMapping; deny: string; detail?: string } | { tooLarge: true; deny: string } | undefined {
  const options = Array.isArray(request.options) ? request.options : [];
  const reject = options.filter((option) => option.kind === "reject_once" || option.kind === "reject_always");
  const deny = reject.find((option) => option.kind === "reject_once") ?? reject[0];
  if (!deny || !options.some((option) => option.kind === "allow_once" || option.kind === "allow_always") || options.length > 4) return undefined;
  const shown = permissionShown(request, known);
  if (shown.tooLarge) return { tooLarge: true, deny: deny.optionId };
  const question = shown.question;
  const labels = new Map<string, string>();
  const asked: AskQuestion = { question, header: "Permission", options: [], multiSelect: false };
  for (const option of options) {
    const label = OPTION_LABELS[option.kind] ?? flat(option.name || option.optionId, 40);
    if (labels.has(label)) return undefined;
    labels.set(label, option.optionId);
    asked.options!.push({ label, description: OPTION_NOTES[option.kind] ?? "", ...(preview && shown.detail ? { preview: shown.detail } : {}) });
  }
  return {
    mapping: { questions: [asked], fields: [{ question, field: "permission", kind: "choice", options: [...labels].map(([label, value]) => ({ label, value })), other: "note" }] },
    deny: deny.optionId,
    ...(shown.detail ? { detail: shown.detail } : {}),
  };
}

/**
 * The person's choice on a permission card as agy's option, and their note if they wrote one: a choice
 * of agy's options is that option; anything else (a note in "Other", the card closed or refused) denies.
 */
export function permissionChoice(answer: { action: string; content?: Record<string, unknown> }, deny: string): { optionId: string; note?: string } {
  const chosen = answer.action === "accept" ? answer.content?.permission : undefined;
  const note = answer.action === "accept" && typeof answer.content?.note === "string" && answer.content.note.trim() ? answer.content.note.trim() : undefined;
  return { optionId: typeof chosen === "string" ? chosen : deny, ...(note ? { note } : {}) };
}

/** What agy is told after its prompt about the notes the person wrote on permission cards, in the router's own words. */
export function permissionNotes(notes: readonly { subject: string; note: string; allowed: boolean }[]): string {
  return notes.map(({ subject, note, allowed }) => `About ${subject} (I ${allowed ? "allowed" : "denied"} it): ${note}`).join("\n\n");
}

