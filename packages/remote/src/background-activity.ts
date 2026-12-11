// Confirmed background lifecycle shared by desktop transcript scans and SDK event replay.
import type { BackgroundTask, EventBody, Text } from "./protocol.ts";
import { record, stringField, toolInput } from "./tool-details.ts";

type Fields = Record<string, unknown>;
const idOf = (value: unknown): string => typeof value === "string" ? value : "";
const endState = (status: string): BackgroundTask["state"] => status === "completed" || status === "done" ? "done" : status === "failed" ? "failed" : status === "killed" || status === "stopped" ? "stopped" : undefined;
/**
 * A Monitor's time ran out: the engine's one notice for it carries no `<status>` (the notices of the events it
 * delivered carry none either), only `<event>[Monitor expired after 30m with no events delivered. …]`. It is the
 * monitor's end; read as nothing, the monitor stayed "running" until the session closed (ccdfa6cd, 2026-12-11:
 * 6 h 27 min on the phone's agents ring, expired at 30 min).
 */
const expiredMonitor = (body: string): boolean => /<event>\s*\[Monitor expired after\b/i.test(body);
const parse = (text: string): Fields | null => { try { return record(JSON.parse(text)); } catch { return null; } };
const activityTools = new Set(["Agent", "Task", "Bash", "Monitor", "TaskStop", "CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "SendMessage"]);

/** The worker a SendMessage result woke (`resumedAgentId`, or `revivedAgentId` beside it in the structured
 * result); empty when the message went to a worker still running, which changes nothing. */
export function resumedAgentId(result: unknown, text = ""): string {
  const fields = record(result) ?? parse(text);
  return idOf(fields?.resumedAgentId) || idOf(fields?.revivedAgentId);
}

export class BackgroundActivity {
  private calls = new Map<string, { name: string; input: Fields }>();
  private entries = new Map<string, BackgroundTask>();
  private ended = new Set<string>();
  version = 0;
  known = false;
  at: number | null = null;
  get active(): BackgroundTask[] { return [...this.entries.values()].filter(task => task.state === "running").map(task => ({ ...task })); }
  get history(): BackgroundTask[] { return [...this.entries.values()].filter(task => task.state === "done" || task.state === "failed" || task.state === "stopped" || task.state === "unknown").slice(-40).reverse().map(task => ({ ...task })); }

  /** A dead/replaced query cannot confirm any of its old work is still running. */
  invalidate(): void {
    for (const task of this.active) this.put({ ...task, state: "unknown" });
    this.calls.clear();
    this.known = false;
  }

  call(id: string, name: string, input: Fields): void {
    if (activityTools.has(name)) this.calls.set(id, { name, input });
  }
  result(id: string, ok: boolean, text: string, at: number | null, structured?: Fields | null): void {
    const call = this.calls.get(id);
    if (!call) return;
    this.calls.delete(id);
    const { name, input } = call;
    // Claude Code answers a stop for a task it no longer holds with
    // `<tool_use_error>No task found with ID: <id></tool_use_error>` (transcripts, 2026-10): the
    // task is gone, whatever ended it, and no notification will follow (#176).
    if (!ok) {
      const stopped = idOf(input.task_id) || idOf(input.shell_id);
      // Only a task still running ends this way: one that already ended keeps the state and time it ended with.
      if (name === "TaskStop" && stopped && /No task found with ID/i.test(text) && (this.entries.get(stopped)?.state ?? "running") === "running") this.end(stopped, "unknown", at);
      return;
    }
    const result = structured ?? parse(text) ?? {};
    if (name === "SendMessage") { this.resume(result, input, at); return; }
    if (name === "TaskStop") { this.end(idOf(input.task_id) || idOf(input.shell_id), "stopped", at); return; }
    if (name === "CronDelete") { this.end(idOf(result.id) || idOf(input.id), "stopped", at); return; }
    if (name === "CronList" && Array.isArray(result.jobs)) {
      const listed = new Set<string>();
      for (const value of result.jobs) {
        const job = record(value), taskId = idOf(job?.id);
        if (!job || !taskId) continue;
        listed.add(taskId);
        const durable = typeof job.durable === "boolean" ? job.durable : this.entries.get(taskId)?.durable === true;
        this.put({ id: taskId, kind: "schedule", label: stringField(job, "prompt") || taskId, startedAt: at, state: "running", schedule: stringField(job, "cron"), ...(durable ? { durable: true as const } : {}) });
      }
      for (const task of this.active) if (task.kind === "schedule" && task.schedule && !listed.has(task.id)) this.end(task.id, "stopped", at);
      return;
    }
    if (name === "ScheduleWakeup") {
      if (result.stopped === true) { this.end("dynamic-wakeup", "stopped", at); return; }
      if (typeof result.scheduledFor === "number" && Number.isFinite(result.scheduledFor)) this.put({ id: "dynamic-wakeup", kind: "schedule", label: stringField(input, "reason") || stringField(input, "prompt") || name, command: stringField(input, "prompt"), startedAt: at, nextAt: result.scheduledFor, state: "running" });
      return;
    }
    if (name === "CronCreate" && typeof result.id === "string") {
      // The result says whether the job was written to disk (`durable`); the call's own choice stands in without it.
      const durable = typeof result.durable === "boolean" ? result.durable : input.durable === true;
      this.put({ id: result.id, kind: "schedule", label: stringField(input, "prompt") || name, startedAt: at, schedule: stringField(input, "cron"), state: "running", ...(durable ? { durable: true as const } : {}) }); return;
    }
    // Only a worker's own launch result says so: a shell's or monitor's output that quotes those words
    // (a test file, a log) launched nothing (2026-11-20: a sed of desktop.test.ts listed a running shell).
    const asyncAgent = (name === "Agent" || name === "Task") && (result.isAsync === true || /(?:launched asynchronously|async(?: agent)? launched)/i.test(text));
    let taskId = name === "Monitor" ? idOf(result.taskId) : name === "Bash" ? idOf(result.backgroundTaskId) : asyncAgent ? idOf(result.agentId) || idOf(result.taskId) : "";
    if (!taskId && name === "Bash" && input.run_in_background === true) taskId = /(?:ID|id):\s*([\w-]+)/.exec(text)?.[1] ?? "";
    if (!taskId && asyncAgent) taskId = /(?:agentId|task[_ -]?id):\s*([\w-]+)/i.exec(text)?.[1] ?? "";
    if (!taskId || this.ended.has(taskId)) return;
    const kind = name === "Monitor" ? "monitor" : name === "Bash" ? "shell" : "agent";
    const command = stringField(input, "command") || stringField(record(input.ws), "url");
    const previous = [...this.entries.values()].find(task => task.sub === `sub-${id}`);
    if (previous && previous.id !== taskId) this.entries.delete(previous.id);
    this.put({ id: taskId, kind, label: stringField(input, "description") || command || name, startedAt: at, state: "running", ...(command ? { command } : {}), ...(kind === "agent" ? { sub: `sub-${id}` } : {}) });
  }

  notice(text: string, at: number | null): void {
    for (const [, body = ""] of text.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
      const id = /<task-id>([^<]+)<\/task-id>/.exec(body)?.[1] ?? "";
      const state = endState(/<status>([^<]+)<\/status>/.exec(body)?.[1] ?? "") ?? (expiredMonitor(body) ? "done" : undefined);
      if (id && state) this.end(id, state, at);
    }
  }

  /** The SDK Stop hook supplies an authoritative inventory, including unknown engine task types. */
  inventory(value: Fields, at: number): void {
    if (Array.isArray(value.background_tasks)) {
      const listed = new Set<string>();
      for (const entry of value.background_tasks) {
        const task = record(entry), id = idOf(task?.id);
        if (!task || !id) continue;
        listed.add(id);
        const category = stringField(task, "type");
        const kind = category === "shell" ? "shell" : category === "subagent" ? "agent" : category === "monitor" ? "monitor" : category === "subscription" || category.endsWith("_subscription") ? "subscription" : "other";
        const previous = this.entries.get(id);
        this.put({ ...previous, id, kind, category, label: previous?.label ?? (stringField(task, "description") || id), startedAt: previous?.startedAt ?? null, state: endState(stringField(task, "status")) ?? "running", ...(typeof task.command === "string" && !previous?.command ? { command: task.command } : {}) });
      }
      // An absent task is no longer confirmed in flight, but its terminal result is still unknown.
      for (const task of this.active) if (task.kind !== "schedule" && !listed.has(task.id)) this.put({ ...task, state: "unknown" });
      this.known = true;
      this.at = at;
      this.version++;
    }
    if (Array.isArray(value.session_crons)) {
      const listed = new Set<string>();
      for (const entry of value.session_crons) {
        const job = record(entry), id = idOf(job?.id);
        if (!job || !id) continue;
        listed.add(id);
        const previous = this.entries.get(id);
        this.put({ ...previous, id, kind: "schedule", label: previous?.label ?? (stringField(job, "prompt") || id), startedAt: previous?.startedAt ?? null, state: "running", schedule: stringField(job, "schedule") });
      }
      for (const task of this.active) if (task.kind === "schedule" && !listed.has(task.id)) this.end(task.id, "stopped", at);
    }
  }

  accept(event: EventBody & { at?: number }, load: (text: Text) => string): void {
    const at = event.at ?? null;
    if (event.kind === "assistant") for (const tool of event.tools) {
      if (!activityTools.has(tool.name) || tool.input === undefined) continue;
      const input = toolInput(load(tool.input));
      if (input) this.call(tool.id, tool.name, input);
    }
    if (event.kind === "tool_result" && this.calls.has(event.toolUseId)) this.result(event.toolUseId, event.ok, load(event.text), at);
    if (event.kind === "user") this.notice(event.text, at);
    if (event.kind === "subagent") {
      const old = [...this.entries.values()].find(task => task.sub === event.sub);
      // A worker that ended and runs again (SendMessage resumed it) shows the resume time, not its first launch.
      const resumed = event.status === "running" && (old?.state === "done" || old?.state === "failed" || old?.state === "stopped");
      if (resumed) this.ended.delete(old!.id);
      const model = event.model ?? old?.model;
      const effort = event.effort ?? old?.effort;
      const modelLabel = event.modelLabel ?? old?.modelLabel;
      this.put({ id: old?.id ?? event.toolUseId, kind: "agent", label: event.description, startedAt: resumed ? at : old?.startedAt ?? at, sub: event.sub, state: event.status, ...(model ? { model } : {}), ...(modelLabel ? { modelLabel } : {}), ...(effort ? { effort } : {}) });
    }
    if (event.kind === "background") {
      for (const task of event.tasks) this.put(task);
      this.known = event.known; this.at = event.at ?? null; this.version++;
    }
    if (event.kind === "notice" && (event.code === "host_restarted" || event.code === "interrupted")) {
      this.invalidate();
    }
  }

  /** A SendMessage that wakes a finished worker answers with `resumedAgentId` (`revivedAgentId` beside it
   * in the record's structured result). A message to a worker still running names none and changes nothing.
   * The worker runs again from now, until a later notification ends it. */
  private resume(result: Fields, input: Fields, at: number | null): void {
    const agentId = resumedAgentId(result);
    if (!agentId) return;
    const task = this.entries.get(agentId);
    if (task?.state === "running") return;
    this.ended.delete(agentId);
    const { endedAt: _endedAt, ...rest } = task ?? { id: agentId, kind: "agent" as const, label: stringField(input, "summary") || agentId };
    this.put({ ...rest, startedAt: at, state: "running" });
  }

  private end(id: string, state: BackgroundTask["state"], at: number | null): void {
    this.ended.add(id);
    const task = this.entries.get(id);
    if (task) this.put({ ...task, state: state ?? "unknown", ...(at === null ? {} : { endedAt: at }) });
  }
  private put(task: BackgroundTask): void {
    if (JSON.stringify(this.entries.get(task.id)) === JSON.stringify(task)) return;
    this.entries.set(task.id, task); this.version++;
    const terminal = [...this.entries.values()].filter(item => item.state === "done" || item.state === "failed" || item.state === "stopped");
    for (const old of terminal.slice(0, Math.max(0, terminal.length - 40))) this.entries.delete(old.id);
  }
}
