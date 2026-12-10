// agy's task list as Claude Code's own task card (ARCHITECTURE §4d-iii "Task list").
//
// As with agy's questions (question.ts), the router only translates agy's own protocol messages into a
// `tool_use` Claude Code runs itself. No Claude Code text or tool definition ever reaches agy.
//
// Measured on Claude Code 2.1.339 and the Claude app's 2.1.335 (`plan-probe.md` in the QA data
// folder): no task tool is offered by default (TodoWrite is "disabled for this session"; TaskCreate,
// TaskUpdate and TaskList only with `CLAUDE_CODE_ENABLE_TODO_TOOLS=1`, as deferred tools). A deferred
// tool runs when called with input its schema takes. So the card is drawn only where the request
// offers one of them; otherwise the task list stays the thinking block's checklist.

import crypto from "node:crypto";
import type { TaskBook } from "./pool.ts";

/** The router's own tool_use ids for task cards: `toolu_` and a marker, as the question cards' `toolu_agyq_`. */
const TASK_MARK = "agyt_";

export function taskToolId(): string {
  return `toolu_${TASK_MARK}${crypto.randomBytes(12).toString("hex")}`;
}

export function isTaskToolId(id: unknown): boolean {
  return typeof id === "string" && id.startsWith(`toolu_${TASK_MARK}`);
}

/** Any of the router's own tool_use ids: a question card (`toolu_agyq_`) or a task card (`toolu_agyt_`). */
export function isRouterToolId(id: unknown): boolean {
  return typeof id === "string" && /^toolu_agy[qt]_/.test(id);
}

/** One tool call the router hands Claude Code to run. */
export type ToolCall = { id: string; name: string; input: unknown };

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
      const name = /^\s*([A-Za-z][A-Za-z0-9_]*)\s*(?::|$)/.exec(line)?.[1];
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

/** Which of Claude Code's task tools the request offers, if any. */
export type TaskTools = "todo" | "tasks";

export function taskTools(offered: ReadonlySet<string>): TaskTools | undefined {
  if (offered.has("TodoWrite")) return "todo";
  if (offered.has("TaskCreate") && offered.has("TaskUpdate")) return "tasks";
  return undefined;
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
 * list). Empty when nothing changes.
 */
export function taskCalls(steps: readonly Step[], book: TaskBook): ToolCall[] {
  const calls: ToolCall[] = [];
  const titles = new Set(steps.map((step) => step.title));
  for (const [title, known] of [...book]) {
    if (titles.has(title) || !known.id) continue;
    book.delete(title);
    calls.push({ id: taskToolId(), name: "TaskUpdate", input: { taskId: known.id, status: "deleted" } });
  }
  for (const step of steps) {
    const status = taskStatus(step.status);
    const known = book.get(step.title);
    if (!known) {
      book.set(step.title, { status: "pending" });
      calls.push({ id: taskToolId(), name: "TaskCreate", input: { subject: step.title, description: step.title, activeForm: step.title } });
      continue;
    }
    if (known.id && known.status !== status) {
      known.status = status;
      calls.push({ id: taskToolId(), name: "TaskUpdate", input: { taskId: known.id, status } });
    }
  }
  return calls;
}

/** Whether `taskCalls` would call anything: an entry to create, delete, or set a status on. */
export function taskChanges(steps: readonly Step[], book: TaskBook): boolean {
  const titles = new Set(steps.map((step) => step.title));
  for (const [title, known] of book) if (!titles.has(title) && known.id) return true;
  return steps.some((step) => {
    const known = book.get(step.title);
    return !known || (!!known.id && known.status !== taskStatus(step.status));
  });
}

const CREATED = /^Task #(\S+) created successfully: ([\s\S]*)$/;

/** Read the ids Claude Code gave the entries `calls` created from its results (by call id). */
export function noteCreated(calls: readonly ToolCall[], results: ReadonlyMap<string, { text: string; isError: boolean }>, book: TaskBook): void {
  for (const call of calls) {
    if (call.name !== "TaskCreate") continue;
    const result = results.get(call.id);
    const subject = (call.input as { subject: string }).subject;
    const match = result && !result.isError ? CREATED.exec(result.text.trim()) : null;
    const entry = book.get(subject);
    // Not created: the entry is forgotten, so the next change offers it again.
    if (!match?.[1]) book.delete(subject);
    else if (entry) entry.id = match[1];
  }
}

