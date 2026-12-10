// Worker delegation bridge for the Antigravity agent (agy acp).
//
// When the main Claude Code session runs on `agy acp`, agy has its own built-in tools and never
// receives Claude Code's `Agent` tool. To let the main session delegate work to ClaudeRipple
// workers without spawning external subprocesses or duplicating routing rules:
// 1. The router attaches a session-local loopback HTTP MCP server (`ripple`) with two tools
//    (`delegate_worker` and `delegate_workers`) to main-session `agy` processes (never subagents
//    or compactions).
// 2. When agy calls either tool, the router enqueues the job(s) in `WorkerBridge` keyed by
//    `X-Claude-Code-Session-Id`.
// 3. The ClaudeRipple mod polling `/api/mod/worker-jobs` claims each job, spawns a real Claude
//    Code subagent via `$.agent.spawn(...)` (reusing `ripple:auto`, ladders, pins, Agents panel,
//    and `worker-picks.jsonl`), intercepts `agent.report` with `{ consumed }` so no stray
//    `<task-notification>` enters the main chat, and posts the final report back to the router.

import crypto from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { VERSION } from "../../version.ts";
import { NativeSubagentWatch } from "./native-subagents.ts";

export const WORKER_MCP_NAME = "ripple";
export const WORKER_TOOL_SINGLE = "delegate_worker";
export const WORKER_TOOL_PARALLEL = "delegate_workers";
export const WORKER_TOOL_WAIT = "wait_workers";

export const WORKER_TIERS = ["light", "standard", "hard", "max"] as const;
export type WorkerTier = (typeof WORKER_TIERS)[number];

export const WORKER_DOMAINS = ["general", "ui", "backend", "review"] as const;
export type WorkerDomain = (typeof WORKER_DOMAINS)[number];

export type WorkerSpec = {
  description: string;
  task: string;
  tier?: WorkerTier;
  domain?: WorkerDomain;
  model?: string;
  modelReason?: string;
  cwd?: string;
};

export type WorkerJobOffer = WorkerSpec & {
  jobId: string;
  session: string;
};

export type WorkerOutcomeStatus = "completed" | "failed" | "stopped" | "denied" | "cancelled";

export type WorkerOutcome = {
  ok: boolean;
  status: WorkerOutcomeStatus;
  text: string;
  agentId?: string;
  model?: string;
};

export type AgyMcpServer = {
  type: "http";
  name: string;
  url: string;
  headers: { name: string; value: string }[];
};

export type WorkerBridgeOptions = {
  /** How long a polled session counts as having a live mod attached. */
  modAliveMs?: number;
  /** How long a job waits to be claimed when the mod was recently seen. */
  claimTimeoutMs?: number;
  /** Shorter grace window when no mod has polled for the session yet. */
  noModGraceMs?: number;
  /**
   * How long a running worker may show no progress (no new tool call the mod reports, measured from the
   * last one, or from its claim) before the bridge gives it up as stalled. Not a cap on its run: a
   * worker that keeps working runs as long as Claude's own background agents do (no wall-clock cap).
   */
  stallMs?: number;
  /** Retention window for cancelled job ids reported back to the mod. */
  cancelRetentionMs?: number;
  /** Retention window for completed-but-uncollected results awaited via `wait_workers`. */
  resultRetentionMs?: number;
};

const MAX_SESSIONS = 500;
const MAX_PARALLEL_WORKERS = 8;
const MAX_TASK_CHARS = 200_000;
const MAX_DESCRIPTION_CHARS = 240;
const MAX_MODEL_CHARS = 120;
const MAX_REASON_CHARS = 400;
const MAX_RESULT_CHARS = 512_000;
const MAX_MCP_BODY_BYTES = 2 * 1024 * 1024;
/** Single MCP call wait slice: safely under `agy`'s 3-minute MCP tool-call timeout. */
export const DEFAULT_MCP_WAIT_MS = 150_000;

const DEFAULT_BRIDGE_OPTIONS: Required<WorkerBridgeOptions> = {
  modAliveMs: 15_000,
  claimTimeoutMs: 15_000,
  noModGraceMs: 6_000,
  stallMs: 30 * 60_000,
  cancelRetentionMs: 5 * 60_000,
  resultRetentionMs: 10 * 60_000,
};

type JobEntry = {
  offer: WorkerJobOffer;
  startedAt: number;
  state: "queued" | "running" | "done" | "cancelled";
  agentId?: string;
  model?: string;
  claimTimer?: NodeJS.Timeout | undefined;
  runTimer?: NodeJS.Timeout | undefined;
  /** When the worker last showed progress (its claim, then each change of the mod's progress mark). */
  progressAt?: number;
  /** The mod's last progress mark for it (its tool-call count). */
  mark?: string;
  onAbort?: (() => void) | undefined;
  signal: AbortSignal;
  promise: Promise<WorkerOutcome>;
  resolve: (outcome: WorkerOutcome) => void;
};

type CompletedEntry = {
  spec: WorkerSpec;
  outcome: WorkerOutcome;
  at: number;
};

export type WorkerWaitResult =
  | { kind: "done"; jobId: string; spec: WorkerSpec; outcome: WorkerOutcome }
  | { kind: "running"; jobId: string; spec: WorkerSpec; elapsedMs: number }
  | { kind: "missing"; jobId: string };

/**
 * In-memory coordinator connecting `agy`'s loopback MCP tool calls with the live ClaudeRipple mod.
 * Scoped strictly by Claude Code session id (`X-Claude-Code-Session-Id`).
 */
export class WorkerBridge {
  private readonly opts: Required<WorkerBridgeOptions>;
  private readonly jobs = new Map<string, JobEntry>();
  private readonly completed = new Map<string, Map<string, CompletedEntry>>();
  private readonly lastSeen = new Map<string, number>();
  private readonly cancelled = new Map<string, Map<string, number>>();
  private closed = false;
  /** agy's own subagents per Claude Code session, listed with the mod's poll (native-subagents.ts). */
  readonly native = new NativeSubagentWatch();

  constructor(options: WorkerBridgeOptions = {}) {
    this.opts = { ...DEFAULT_BRIDGE_OPTIONS, ...options };
  }

  /** Record a mod poll for `session` and return queued offers plus any cancelled ids to drop. */
  poll(session: string, activeIds: readonly string[] = [], marks: ReadonlyMap<string, string> = new Map()): { jobs: WorkerJobOffer[]; cancelled: string[] } {
    const now = Date.now();
    this.touch(session, now);
    this.noteProgress(session, marks, now);
    this.pruneCancelled(session, now);
    const offers: WorkerJobOffer[] = [];
    for (const entry of this.jobs.values()) {
      if (entry.offer.session === session && entry.state === "queued") offers.push(entry.offer);
    }
    const cancelledMap = this.cancelled.get(session);
    const cancelled: string[] = [];
    if (cancelledMap) {
      const wanted = activeIds.length ? new Set(activeIds) : null;
      for (const jobId of cancelledMap.keys()) {
        if (!wanted || wanted.has(jobId)) cancelled.push(jobId);
      }
    }
    return { jobs: offers, cancelled };
  }

  /** Whether a mod polled for `session` recently. */
  modAlive(session: string, now = Date.now()): boolean {
    const seen = this.lastSeen.get(session);
    return seen !== undefined && now - seen <= this.opts.modAliveMs;
  }

  /** Whether any job for `session` is currently queued or running. */
  hasInflight(session: string): boolean {
    for (const entry of this.jobs.values()) {
      if (entry.offer.session === session && (entry.state === "queued" || entry.state === "running")) return true;
    }
    return false;
  }

  /** Enqueue one worker job and return its job id and completion promise immediately. */
  start(session: string, spec: WorkerSpec, signal: AbortSignal): { jobId: string; promise: Promise<WorkerOutcome> } {
    const jobId = `wk_${crypto.randomBytes(8).toString("hex")}`;
    if (this.closed) {
      const outcome: WorkerOutcome = { ok: false, status: "cancelled", text: "Router is shutting down." };
      this.storeCompleted(session, jobId, spec, outcome);
      return { jobId, promise: Promise.resolve(outcome) };
    }
    if (signal.aborted) {
      const outcome: WorkerOutcome = { ok: false, status: "cancelled", text: "Worker request was cancelled." };
      this.storeCompleted(session, jobId, spec, outcome);
      return { jobId, promise: Promise.resolve(outcome) };
    }
    const offer: WorkerJobOffer = { ...spec, jobId, session };
    const { promise, resolve } = Promise.withResolvers<WorkerOutcome>();
    const entry: JobEntry = { offer, startedAt: Date.now(), state: "queued", signal, promise, resolve };
    const graceMs = this.modAlive(session) ? this.opts.claimTimeoutMs : this.opts.noModGraceMs;
    entry.claimTimer = setTimeout(() => {
      if (entry.state !== "queued") return;
      const alive = this.modAlive(session);
      this.settle(entry, "done", {
        ok: false,
        status: "failed",
        text: alive
          ? "Timed out waiting for the ClaudeRipple mod to start this worker."
          : "ClaudeRipple mod is not active in this session, so no worker could be started.",
      });
    }, graceMs);
    entry.claimTimer.unref();

    const onAbort = (): void => {
      if (entry.state !== "queued" && entry.state !== "running") return;
      this.markCancelled(session, jobId);
      this.settle(entry, "cancelled", { ok: false, status: "cancelled", text: "Worker cancelled." });
    };
    entry.onAbort = onAbort;
    signal.addEventListener("abort", onAbort, { once: true });
    this.jobs.set(jobId, entry);
    return { jobId, promise };
  }

  /** Enqueue one worker job and wait until the mod finishes it, denies it, or `signal` aborts. */
  async run(session: string, spec: WorkerSpec, signal: AbortSignal): Promise<WorkerOutcome> {
    const { jobId, promise } = this.start(session, spec, signal);
    const outcome = await promise;
    this.takeCompleted(session, jobId);
    return outcome;
  }

  /**
   * Wait up to `waitMs` for all `jobIds` in `session` to complete. Any job still running when
   * `waitMs` elapses stays active in the bridge (never cancelled) and is reported as `running` so
   * `agy` can resume waiting via `wait_workers` without hitting its 3-minute MCP call timeout.
   */
  async waitFor(session: string, jobIds: readonly string[], waitMs: number, waitSignal?: AbortSignal): Promise<WorkerWaitResult[]> {
    const unique: string[] = [];
    const seenIds = new Set<string>();
    for (const id of jobIds) {
      if (!seenIds.has(id)) { seenIds.add(id); unique.push(id); }
    }
    this.pruneCompleted(session, Date.now());
    const pending: Promise<WorkerOutcome>[] = [];
    for (const id of unique) {
      const entry = this.jobs.get(id);
      if (entry && entry.offer.session === session) pending.push(entry.promise);
    }
    if (pending.length && waitMs > 0 && !waitSignal?.aborted) {
      let timer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;
      try {
        await Promise.race([
          Promise.all(pending),
          new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); timer.unref(); }),
          ...(waitSignal ? [new Promise<void>((resolve) => {
            onAbort = () => resolve();
            waitSignal.addEventListener("abort", onAbort, { once: true });
          })] : []),
        ]);
      } finally {
        clearTimeout(timer);
        if (waitSignal && onAbort) waitSignal.removeEventListener("abort", onAbort);
      }
    }
    const now = Date.now();
    // Read, not taken: the response carrying a report can be lost (agy's MCP call timed out or its
    // connection dropped before the write), and agy's retry must find the report again. A report stays
    // readable by its job id for `resultRetentionMs` after the worker finished.
    return unique.map((jobId): WorkerWaitResult => {
      const done = this.completed.get(session)?.get(jobId);
      if (done) return { kind: "done", jobId, spec: done.spec, outcome: done.outcome };
      const entry = this.jobs.get(jobId);
      if (entry && entry.offer.session === session) {
        return { kind: "running", jobId, spec: entry.offer, elapsedMs: Math.max(0, now - entry.startedAt) };
      }
      return { kind: "missing", jobId };
    });
  }

  /** Mod claims a queued job before spawning its subagent. */
  claim(jobId: string, session: string, info?: { agentId?: string; model?: string }): "claimed" | "already" | "missing" | "cancelled" {
    this.touch(session, Date.now());
    const entry = this.jobs.get(jobId);
    if (!entry || entry.offer.session !== session) {
      return this.cancelled.get(session)?.has(jobId) ? "cancelled" : "missing";
    }
    if (entry.state === "running") return "already";
    if (entry.state !== "queued") return entry.state === "cancelled" ? "cancelled" : "already";
    entry.state = "running";
    if (info?.agentId) entry.agentId = info.agentId;
    if (info?.model) entry.model = info.model;
    if (entry.claimTimer) {
      clearTimeout(entry.claimTimer);
      entry.claimTimer = undefined;
    }
    entry.progressAt = Date.now();
    this.watchStall(entry);
    return "claimed";
  }

  /**
   * Gives a running worker up only once it showed no progress for `stallMs`, measured from its last
   * progress. A wall-clock cap (30 minutes from the claim) killed an Opus worker at 29m59s after 225
   * tool calls while it was still working (saju-app, 2026-12-11); Claude's background agents have none.
   */
  private watchStall(entry: JobEntry): void {
    if (entry.runTimer) clearTimeout(entry.runTimer);
    const due = (entry.progressAt ?? entry.startedAt) + this.opts.stallMs - Date.now();
    entry.runTimer = setTimeout(() => {
      entry.runTimer = undefined;
      if (entry.state !== "running") return;
      if (Date.now() - (entry.progressAt ?? entry.startedAt) < this.opts.stallMs) { this.watchStall(entry); return; }
      this.markCancelled(entry.offer.session, entry.offer.jobId);
      const minutes = Math.round(this.opts.stallMs / 60_000);
      this.settle(entry, "done", {
        ok: false,
        status: "stopped",
        text: `Worker stopped after ${minutes >= 1 ? `${minutes} minute${minutes === 1 ? "" : "s"}` : `${Math.round(this.opts.stallMs / 1000)} seconds`} with no progress (no new tool call). Its work so far is in its own transcript; delegate the rest again if it is still needed.`,
        ...(entry.agentId ? { agentId: entry.agentId } : {}),
        ...(entry.model ? { model: entry.model } : {}),
      });
    }, Math.max(0, due));
    entry.runTimer.unref();
  }

  /** The mod's progress marks for running jobs (`jobId` → its tool-call count): a changed mark is progress. */
  private noteProgress(session: string, marks: ReadonlyMap<string, string>, now: number): void {
    for (const [jobId, mark] of marks) {
      const entry = this.jobs.get(jobId);
      if (!entry || entry.offer.session !== session || entry.state !== "running") continue;
      if (entry.mark !== undefined && entry.mark !== mark) entry.progressAt = now;
      entry.mark = mark;
    }
  }

  /** Mod delivers the worker's final report (or denial/failure). */
  complete(jobId: string, session: string, outcome: WorkerOutcome): boolean {
    this.touch(session, Date.now());
    const entry = this.jobs.get(jobId);
    if (!entry || entry.offer.session !== session) return false;
    if (entry.state !== "queued" && entry.state !== "running") return false;
    const text = outcome.text.length > MAX_RESULT_CHARS
      ? `${outcome.text.slice(0, MAX_RESULT_CHARS)}\n\n[Truncated ${outcome.text.length - MAX_RESULT_CHARS} characters]`
      : outcome.text;
    this.settle(entry, "done", {
      ok: outcome.ok,
      status: outcome.status,
      text,
      ...(outcome.agentId ?? entry.agentId ? { agentId: outcome.agentId ?? entry.agentId } : {}),
      ...(outcome.model ?? entry.model ? { model: outcome.model ?? entry.model } : {}),
    });
    return true;
  }

  /** Cancel every in-flight job on shutdown. */
  close(): void {
    this.closed = true;
    for (const entry of [...this.jobs.values()]) {
      this.settle(entry, "cancelled", { ok: false, status: "cancelled", text: "Router stopped." });
    }
    this.jobs.clear();
    this.completed.clear();
    this.cancelled.clear();
    this.lastSeen.clear();
  }

  private settle(entry: JobEntry, nextState: "done" | "cancelled", outcome: WorkerOutcome): void {
    entry.state = nextState;
    if (entry.claimTimer) { clearTimeout(entry.claimTimer); entry.claimTimer = undefined; }
    if (entry.runTimer) { clearTimeout(entry.runTimer); entry.runTimer = undefined; }
    if (entry.onAbort) { entry.signal.removeEventListener("abort", entry.onAbort); entry.onAbort = undefined; }
    this.jobs.delete(entry.offer.jobId);
    this.storeCompleted(entry.offer.session, entry.offer.jobId, entry.offer, outcome);
    entry.resolve(outcome);
  }

  private storeCompleted(session: string, jobId: string, spec: WorkerSpec, outcome: WorkerOutcome): void {
    const now = Date.now();
    this.pruneCompleted(session, now);
    let map = this.completed.get(session);
    if (!map) {
      map = new Map();
      this.completed.set(session, map);
    }
    map.set(jobId, { spec, outcome, at: now });
    if (this.completed.size > MAX_SESSIONS) this.completed.delete(this.completed.keys().next().value!);
  }

  private takeCompleted(session: string, jobId: string): CompletedEntry | undefined {
    const map = this.completed.get(session);
    if (!map) return undefined;
    const item = map.get(jobId);
    if (!item) return undefined;
    map.delete(jobId);
    if (!map.size) this.completed.delete(session);
    return item;
  }

  private pruneCompleted(session: string, now: number): void {
    const map = this.completed.get(session);
    if (!map) return;
    for (const [id, item] of map) {
      if (now - item.at > this.opts.resultRetentionMs) map.delete(id);
    }
    if (!map.size) this.completed.delete(session);
  }

  private touch(session: string, now: number): void {
    this.lastSeen.delete(session);
    this.lastSeen.set(session, now);
    if (this.lastSeen.size > MAX_SESSIONS) this.lastSeen.delete(this.lastSeen.keys().next().value!);
  }

  private markCancelled(session: string, jobId: string): void {
    let map = this.cancelled.get(session);
    if (!map) {
      map = new Map();
      this.cancelled.set(session, map);
    }
    map.set(jobId, Date.now());
    if (this.cancelled.size > MAX_SESSIONS) this.cancelled.delete(this.cancelled.keys().next().value!);
  }

  private pruneCancelled(session: string, now: number): void {
    const map = this.cancelled.get(session);
    if (!map) return;
    for (const [id, at] of map) {
      if (now - at > this.opts.cancelRetentionMs) map.delete(id);
    }
    if (!map.size) this.cancelled.delete(session);
  }
}

// ---- Loopback HTTP MCP server for `agy acp` ----------------------------------------------------

/**
 * What agy is told of its own subagents (`invoke_subagent`, ARCHITECTURE §4d-iii "Native
 * subagents"): refused by the router's guard unless the provider allows them (`nativeSubagents`).
 * Allowed, the person's workers still come first; agy's own are for when the person asks for them.
 */
const DELEGATION_LINE = {
  refused: "All delegation in this session goes through these tools: they follow the worker rules the person set. Do not start subagents of your own (`invoke_subagent`); they are refused here.",
  allowed: "Delegate through these tools first: they follow the worker rules the person set. Your own subagents (`invoke_subagent`) are allowed in this session; start them only when the person asks for them.",
} as const;

const WORKER_MCP_INSTRUCTIONS_REST = [
  "Use `delegate_worker` to hand one independent task to an auxiliary worker managed by ClaudeRipple.",
  "Use `delegate_workers` when running two or more independent tasks concurrently so they execute in parallel.",
  "If a worker call returns entries with `status: running` and a `job_id`, call `wait_workers` with those `job_ids` to keep waiting for their results.",
  "Provide a self-contained brief with exact file paths, goal, and verification criteria.",
  "Prefer `tier` (`light`, `standard`, `hard`, `max`) and optional `domain` (`general`, `ui`, `backend`, `review`) rather than naming a model.",
  "Only set `model` when the user explicitly asked for that model or a written project rule requires it, and always supply `model_reason` (`user \"<exact quote>\"` or `rule <path> — <summary>`).",
].join("\n");

/** The worker MCP server's instructions, with agy's own subagents refused or allowed. */
export function workerMcpInstructions(nativeSubagents = false): string {
  return `${nativeSubagents ? DELEGATION_LINE.allowed : DELEGATION_LINE.refused}\n${WORKER_MCP_INSTRUCTIONS_REST}`;
}

const SINGLE_WORKER_SCHEMA = {
  type: "object",
  properties: {
    description: { type: "string", description: "Short task title (3-8 words)." },
    task: { type: "string", description: "Self-contained task brief with file paths, goals, and verification steps." },
    tier: { type: "string", enum: [...WORKER_TIERS], description: "Task difficulty tier (default: standard)." },
    domain: { type: "string", enum: [...WORKER_DOMAINS], description: "Optional work domain for routing." },
    model: { type: "string", description: "Optional explicit worker model name, only when requested by the user or a written rule." },
    model_reason: { type: "string", description: "Required when `model` is set: `user \"<exact quote>\"` or `rule <path> — <summary>`." },
  },
  required: ["description", "task"],
} as const;

const WORKER_MCP_TOOLS = [
  {
    name: WORKER_TOOL_SINGLE,
    description: "Delegate one self-contained task to an auxiliary ClaudeRipple worker and return its final report. Use this, not a subagent of your own: it follows the worker rules the person set.",
    inputSchema: SINGLE_WORKER_SCHEMA,
  },
  {
    name: WORKER_TOOL_PARALLEL,
    description: "Run multiple independent tasks in parallel across ClaudeRipple workers and return all reports together. Use this, not subagents of your own: it follows the worker rules the person set.",
    inputSchema: {
      type: "object",
      properties: {
        workers: {
          type: "array",
          minItems: 1,
          maxItems: MAX_PARALLEL_WORKERS,
          items: SINGLE_WORKER_SCHEMA,
          description: "List of independent tasks to run concurrently.",
        },
      },
      required: ["workers"],
    },
  },
  {
    name: WORKER_TOOL_WAIT,
    description: "Continue waiting for still-running ClaudeRipple workers returned by a prior delegate_worker or delegate_workers call.",
    inputSchema: {
      type: "object",
      properties: {
        job_ids: {
          type: "array",
          minItems: 1,
          maxItems: MAX_PARALLEL_WORKERS,
          items: { type: "string" },
          description: "Job IDs of still-running workers to continue waiting for.",
        },
      },
      required: ["job_ids"],
    },
  },
] as const;

/**
 * The worker MCP server's tools. With agy's own subagents allowed (`nativeSubagents`) the delegating
 * tools are preferred to them rather than the only way.
 */
export function workerMcpTools(nativeSubagents = false): readonly Record<string, unknown>[] {
  if (!nativeSubagents) return WORKER_MCP_TOOLS;
  return WORKER_MCP_TOOLS.map((tool) => ({
    ...tool,
    description: tool.description.replace("Use this, not a subagent of your own", "Prefer this to a subagent of your own").replace("Use this, not subagents of your own", "Prefer this to subagents of your own"),
  }));
}

function parseWorkerSpec(raw: unknown, cwd: string | undefined): { spec: WorkerSpec } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "Worker arguments must be an object." };
  const obj = raw as Record<string, unknown>;
  const description = typeof obj.description === "string" ? obj.description.trim() : "";
  const task = typeof obj.task === "string" ? obj.task.trim() : "";
  if (!description || description.length > MAX_DESCRIPTION_CHARS) return { error: `\`description\` must be 1-${MAX_DESCRIPTION_CHARS} characters.` };
  if (!task || task.length > MAX_TASK_CHARS) return { error: `\`task\` must be 1-${MAX_TASK_CHARS} characters.` };

  let tier: WorkerTier | undefined;
  if (obj.tier !== undefined) {
    const normalized = obj.tier === "heavy" ? "hard" : obj.tier;
    if (typeof normalized !== "string" || !(WORKER_TIERS as readonly string[]).includes(normalized)) {
      return { error: `\`tier\` must be one of: ${WORKER_TIERS.join(", ")}.` };
    }
    tier = normalized as WorkerTier;
  }
  let domain: WorkerDomain | undefined;
  if (obj.domain !== undefined) {
    if (typeof obj.domain !== "string" || !(WORKER_DOMAINS as readonly string[]).includes(obj.domain)) {
      return { error: `\`domain\` must be one of: ${WORKER_DOMAINS.join(", ")}.` };
    }
    domain = obj.domain as WorkerDomain;
  }
  let model: string | undefined;
  if (obj.model !== undefined) {
    if (typeof obj.model !== "string" || !obj.model.trim() || obj.model.trim().length > MAX_MODEL_CHARS) {
      return { error: `\`model\` must be a non-empty string up to ${MAX_MODEL_CHARS} characters.` };
    }
    model = obj.model.trim();
  }
  let modelReason: string | undefined;
  if (obj.model_reason !== undefined) {
    if (typeof obj.model_reason !== "string" || obj.model_reason.trim().length > MAX_REASON_CHARS) {
      return { error: `\`model_reason\` must be a string up to ${MAX_REASON_CHARS} characters.` };
    }
    modelReason = obj.model_reason.trim() || undefined;
  }
  return {
    spec: {
      description,
      task,
      ...(tier ? { tier } : {}),
      ...(domain ? { domain } : {}),
      ...(model ? { model } : {}),
      ...(modelReason ? { modelReason } : {}),
      ...(cwd ? { cwd } : {}),
    },
  };
}

function formatOutcome(spec: WorkerSpec, outcome: WorkerOutcome): string {
  const header = [
    `status: ${outcome.status}`,
    ...(outcome.model ? [`model: ${outcome.model}`] : []),
    ...(outcome.agentId ? [`agent_id: ${outcome.agentId}`] : []),
  ].join(" | ");
  const body = outcome.text.trim() || (outcome.ok ? "(Worker completed with no text output.)" : "(No details provided.)");
  return `[${spec.description}] (${header})\n${body}`;
}

function formatWaitResults(results: readonly WorkerWaitResult[]): { text: string; isError: boolean } {
  const stillRunningIds = results.filter((r): r is Extract<WorkerWaitResult, { kind: "running" }> => r.kind === "running").map((r) => r.jobId);
  const parts = results.map((r) => {
    if (r.kind === "done") return formatOutcome(r.spec, r.outcome);
    if (r.kind === "running") {
      const secs = Math.max(1, Math.round(r.elapsedMs / 1000));
      return `[${r.spec.description}] (status: running | job_id: ${r.jobId} | elapsed: ${secs}s)\nStill running. Call \`wait_workers\` with job_ids ${JSON.stringify(stillRunningIds)} to continue waiting for completion.`;
    }
    return `[${r.jobId}] (status: missing)\nNo active or uncollected worker found with this job_id in the current session.`;
  });
  const allFailed = stillRunningIds.length === 0 && results.every((r) => r.kind === "missing" || (r.kind === "done" && !r.outcome.ok));
  return { text: parts.join("\n\n---\n\n"), isError: allFailed };
}

export type WorkerMcpTurn = {
  signal: AbortSignal;
  onStep?: (line: string, step: string) => void;
  onDone?: () => void;
};

export type WorkerMcpHandle = {
  readonly config: AgyMcpServer;
  setTurn(turn: WorkerMcpTurn | undefined): void;
  hasInflight(): boolean;
  /**
   * The person's message is on its way to agy: every wait agy is blocked in (`wait_workers`, or the
   * waiting part of `delegate_worker(s)`) returns now with its workers' state, told to answer the
   * person first. The workers are never touched. How many waits returned.
   */
  interruptWaits(): number;
  close(): void;
};

/**
 * Open a per-`AgySession` loopback HTTP MCP server advertising `delegate_worker`,
 * `delegate_workers`, and `wait_workers`. Stays alive across warm turns on the same `AgySession`
 * and closes when the session closes or is killed. `nativeSubagents`: the process may start agy's
 * own subagents (no guard), which the instructions and tool descriptions then allow.
 */
export async function openWorkerMcp(options: { bridge: WorkerBridge; session: string; cwd?: string; waitMs?: number; nativeSubagents?: boolean }): Promise<WorkerMcpHandle> {
  const { bridge, session, cwd } = options;
  const instructions = workerMcpInstructions(options.nativeSubagents);
  const tools = workerMcpTools(options.nativeSubagents);
  const waitMs = options.waitMs ?? DEFAULT_MCP_WAIT_MS;
  const endpoint = `/${crypto.randomUUID()}`;
  let currentTurn: WorkerMcpTurn | undefined;
  let inflight = 0;
  /** The waits agy is blocked in now, each ended by the person's message (`interruptWaits`). */
  const waits = new Set<AbortController>();
  /** Wait for `jobIds` as `bridge.waitFor` does, ended early by the person's message; then the result's text. */
  const waitAnswer = async (jobIds: readonly string[], waitSignal: AbortSignal): Promise<{ text: string; isError: boolean }> => {
    const steered = new AbortController();
    waits.add(steered);
    try {
      const results = await bridge.waitFor(session, jobIds, waitMs, AbortSignal.any([waitSignal, steered.signal]));
      const answer = formatWaitResults(results);
      const running = results.filter((r) => r.kind === "running").map((r) => r.jobId);
      if (!steered.signal.aborted || !running.length) return answer;
      return {
        text: `${answer.text}\n\n---\n\nThe person has sent you a message while you wait; it comes next. Answer it now. These workers keep running: call \`wait_workers\` with job_ids ${JSON.stringify(running)} later to collect their reports.`,
        isError: false,
      };
    } finally {
      waits.delete(steered);
    }
  };

  const server = http.createServer(async (req, res) => {
    if (req.url !== endpoint || req.headers.origin) {
      res.writeHead(403).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST" }).end();
      return;
    }
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_MCP_BODY_BYTES) {
          res.writeHead(413).end();
          return;
        }
        chunks.push(chunk as Buffer);
      }
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: unknown; method?: string; params?: Record<string, unknown> };
      if (parsed.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const id = parsed.id;
      const send = (payload: Record<string, unknown>): void => {
        if (res.destroyed || res.writableEnded) return;
        const body = JSON.stringify({ jsonrpc: "2.0", id, ...payload });
        res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) }).end(body);
      };

      switch (parsed.method) {
        case "initialize":
          send({
            result: {
              protocolVersion: "2025-11-25",
              capabilities: { tools: {} },
              serverInfo: { name: "clauderipple-workers", version: VERSION },
              instructions,
            },
          });
          return;
        case "ping":
        case "server/discover":
          send({ result: {} });
          return;
        case "tools/list":
          send({ result: { tools } });
          return;
        case "tools/call": {
          const name = parsed.params?.name;
          const args = parsed.params?.arguments;
          const httpClosed = new AbortController();
          res.once("close", () => { if (!res.writableEnded) httpClosed.abort(new Error("mcp client closed")); });
          const turn = currentTurn;
          const waitSignal = turn ? AbortSignal.any([httpClosed.signal, turn.signal]) : httpClosed.signal;

          if (name === WORKER_TOOL_WAIT) {
            const rawIds = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>).job_ids : undefined;
            if (!Array.isArray(rawIds) || rawIds.length < 1 || rawIds.length > MAX_PARALLEL_WORKERS) {
              send({ error: { code: -32602, message: `\`job_ids\` must be an array of 1-${MAX_PARALLEL_WORKERS} strings.` } });
              return;
            }
            const jobIds: string[] = [];
            for (let i = 0; i < rawIds.length; i++) {
              const id = typeof rawIds[i] === "string" ? rawIds[i].trim() : "";
              if (!id || id.length > 80) {
                send({ error: { code: -32602, message: `job_ids[${i}] must be a non-empty string.` } });
                return;
              }
              jobIds.push(id);
            }
            const label = jobIds.length === 1 ? `Waiting for worker ${jobIds[0]}` : `Waiting for ${jobIds.length} workers`;
            inflight++;
            turn?.onStep?.(label, label);
            try {
              const { text, isError } = await waitAnswer(jobIds, waitSignal);
              send({ result: { content: [{ type: "text", text }], isError } });
            } finally {
              inflight--;
              turn?.onDone?.();
            }
            return;
          }

          let specs: WorkerSpec[];
          if (name === WORKER_TOOL_SINGLE) {
            const parsedSpec = parseWorkerSpec(args, cwd);
            if ("error" in parsedSpec) {
              send({ error: { code: -32602, message: parsedSpec.error } });
              return;
            }
            specs = [parsedSpec.spec];
          } else if (name === WORKER_TOOL_PARALLEL) {
            const list = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>).workers : undefined;
            if (!Array.isArray(list) || list.length < 1 || list.length > MAX_PARALLEL_WORKERS) {
              send({ error: { code: -32602, message: `\`workers\` must be an array of 1-${MAX_PARALLEL_WORKERS} items.` } });
              return;
            }
            specs = [];
            for (let i = 0; i < list.length; i++) {
              const parsedSpec = parseWorkerSpec(list[i], cwd);
              if ("error" in parsedSpec) {
                send({ error: { code: -32602, message: `workers[${i}]: ${parsedSpec.error}` } });
                return;
              }
              specs.push(parsedSpec.spec);
            }
          } else {
            send({ error: { code: -32602, message: `Unknown worker tool: ${String(name ?? "")}` } });
            return;
          }

          // Bind worker lifetime to the active main turn (or HTTP socket when called standalone),
          // so returning a chunked `running` response at `waitMs` keeps the worker alive for `wait_workers`.
          const jobSignal = turn ? turn.signal : httpClosed.signal;
          const label = specs.length === 1 ? `Worker: ${specs[0]!.description}` : `${specs.length} workers: ${specs.map((s) => s.description).join(", ")}`;
          const short = specs.length === 1 ? `Worker: ${specs[0]!.description.slice(0, 80)}` : `${specs.length} workers running`;
          inflight++;
          turn?.onStep?.(label, short);
          try {
            const started = specs.map((spec) => bridge.start(session, spec, jobSignal));
            const { text, isError } = await waitAnswer(started.map((s) => s.jobId), waitSignal);
            send({ result: { content: [{ type: "text", text }], isError } });
          } finally {
            inflight--;
            turn?.onDone?.();
          }
          return;
        }
        default:
          send({ error: { code: -32601, message: "Method not found" } });
          return;
      }
    } catch {
      if (!res.headersSent && !res.destroyed) res.writeHead(400).end();
    }
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;

  return {
    config: { type: "http", name: WORKER_MCP_NAME, url: `http://127.0.0.1:${port}${endpoint}`, headers: [] },
    setTurn(turn) { currentTurn = turn; },
    hasInflight() { return inflight > 0 || bridge.hasInflight(session); },
    interruptWaits() {
      const now = [...waits];
      for (const one of now) one.abort(new Error("the person sent a message"));
      return now.length;
    },
    close() {
      currentTurn = undefined;
      server.close();
      server.closeAllConnections();
    },
  };
}

const WORKER_TOOL_NAMES = new Set<string>([WORKER_TOOL_SINGLE, WORKER_TOOL_PARALLEL, WORKER_TOOL_WAIT]);

/** Whether an `agy` permission request is for ClaudeRipple's own worker MCP tool. */
export function isWorkerMcpPermission(request: RequestPermissionRequest): boolean {
  const raw = request.toolCall?.rawInput as Record<string, unknown> | undefined;
  if (raw && typeof raw === "object") {
    if (raw.ServerName === WORKER_MCP_NAME && typeof raw.ToolName === "string" && WORKER_TOOL_NAMES.has(raw.ToolName)) return true;
  }
  const title = request.toolCall?.title;
  return typeof title === "string" && title.startsWith("MCP Tool ") && WORKER_TOOL_NAMES.has(title.slice("MCP Tool ".length));
}
