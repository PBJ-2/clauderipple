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

export const WORKER_MCP_NAME = "ripple";
export const WORKER_TOOL_SINGLE = "delegate_worker";
export const WORKER_TOOL_PARALLEL = "delegate_workers";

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
  /** Upper bound on a single running worker before the bridge gives up. */
  runTimeoutMs?: number;
  /** Retention window for cancelled job ids reported back to the mod. */
  cancelRetentionMs?: number;
};

const MAX_SESSIONS = 500;
const MAX_PARALLEL_WORKERS = 8;
const MAX_TASK_CHARS = 200_000;
const MAX_DESCRIPTION_CHARS = 240;
const MAX_MODEL_CHARS = 120;
const MAX_REASON_CHARS = 400;
const MAX_RESULT_CHARS = 512_000;
const MAX_MCP_BODY_BYTES = 2 * 1024 * 1024;

const DEFAULT_BRIDGE_OPTIONS: Required<WorkerBridgeOptions> = {
  modAliveMs: 15_000,
  claimTimeoutMs: 15_000,
  noModGraceMs: 4_000,
  runTimeoutMs: 30 * 60_000,
  cancelRetentionMs: 5 * 60_000,
};

type JobEntry = {
  offer: WorkerJobOffer;
  state: "queued" | "running" | "done" | "cancelled";
  agentId?: string;
  model?: string;
  claimTimer?: NodeJS.Timeout | undefined;
  runTimer?: NodeJS.Timeout | undefined;
  onAbort?: (() => void) | undefined;
  signal: AbortSignal;
  resolve: (outcome: WorkerOutcome) => void;
};

/**
 * In-memory coordinator connecting `agy`'s loopback MCP tool calls with the live ClaudeRipple mod.
 * Scoped strictly by Claude Code session id (`X-Claude-Code-Session-Id`).
 */
export class WorkerBridge {
  private readonly opts: Required<WorkerBridgeOptions>;
  private readonly jobs = new Map<string, JobEntry>();
  private readonly lastSeen = new Map<string, number>();
  private readonly cancelled = new Map<string, Map<string, number>>();
  private closed = false;

  constructor(options: WorkerBridgeOptions = {}) {
    this.opts = { ...DEFAULT_BRIDGE_OPTIONS, ...options };
  }

  /** Record a mod poll for `session` and return queued offers plus any cancelled ids to drop. */
  poll(session: string, activeIds: readonly string[] = []): { jobs: WorkerJobOffer[]; cancelled: string[] } {
    const now = Date.now();
    this.touch(session, now);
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

  /** Enqueue one worker job and wait until the mod finishes it, denies it, or `signal` aborts. */
  run(session: string, spec: WorkerSpec, signal: AbortSignal): Promise<WorkerOutcome> {
    if (this.closed) {
      return Promise.resolve({ ok: false, status: "cancelled", text: "Router is shutting down." });
    }
    if (signal.aborted) {
      return Promise.resolve({ ok: false, status: "cancelled", text: "Worker request was cancelled." });
    }
    const jobId = `wk_${crypto.randomBytes(8).toString("hex")}`;
    const offer: WorkerJobOffer = { ...spec, jobId, session };
    return new Promise<WorkerOutcome>((resolve) => {
      const entry: JobEntry = { offer, state: "queued", signal, resolve };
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
    entry.runTimer = setTimeout(() => {
      if (entry.state !== "running") return;
      this.markCancelled(session, jobId);
      this.settle(entry, "done", {
        ok: false,
        status: "failed",
        text: "Worker exceeded the maximum allowed runtime.",
        ...(entry.agentId ? { agentId: entry.agentId } : {}),
        ...(entry.model ? { model: entry.model } : {}),
      });
    }, this.opts.runTimeoutMs);
    entry.runTimer.unref();
    return "claimed";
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
    this.cancelled.clear();
    this.lastSeen.clear();
  }

  private settle(entry: JobEntry, nextState: "done" | "cancelled", outcome: WorkerOutcome): void {
    entry.state = nextState;
    if (entry.claimTimer) { clearTimeout(entry.claimTimer); entry.claimTimer = undefined; }
    if (entry.runTimer) { clearTimeout(entry.runTimer); entry.runTimer = undefined; }
    if (entry.onAbort) { entry.signal.removeEventListener("abort", entry.onAbort); entry.onAbort = undefined; }
    this.jobs.delete(entry.offer.jobId);
    entry.resolve(outcome);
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

const WORKER_MCP_INSTRUCTIONS = [
  "Use `delegate_worker` to hand one independent task to an auxiliary worker managed by ClaudeRipple.",
  "Use `delegate_workers` when running two or more independent tasks concurrently so they execute in parallel.",
  "Provide a self-contained brief with exact file paths, goal, and verification criteria.",
  "Prefer `tier` (`light`, `standard`, `hard`, `max`) and optional `domain` (`general`, `ui`, `backend`, `review`) rather than naming a model.",
  "Only set `model` when the user explicitly asked for that model or a written project rule requires it, and always supply `model_reason` (`user \"<exact quote>\"` or `rule <path> — <summary>`).",
].join("\n");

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
    description: "Delegate one self-contained task to an auxiliary ClaudeRipple worker and return its final report.",
    inputSchema: SINGLE_WORKER_SCHEMA,
  },
  {
    name: WORKER_TOOL_PARALLEL,
    description: "Run multiple independent tasks in parallel across ClaudeRipple workers and return all reports together.",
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
] as const;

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

export type WorkerMcpTurn = {
  signal: AbortSignal;
  onStep?: (line: string, step: string) => void;
  onDone?: () => void;
};

export type WorkerMcpHandle = {
  readonly config: AgyMcpServer;
  setTurn(turn: WorkerMcpTurn | undefined): void;
  hasInflight(): boolean;
  close(): void;
};

/**
 * Open a per-`AgySession` loopback HTTP MCP server advertising `delegate_worker` and
 * `delegate_workers`. Stays alive across warm turns on the same `AgySession` and closes when the
 * session closes or is killed.
 */
export async function openWorkerMcp(options: { bridge: WorkerBridge; session: string; cwd?: string }): Promise<WorkerMcpHandle> {
  const { bridge, session, cwd } = options;
  const endpoint = `/${crypto.randomUUID()}`;
  let currentTurn: WorkerMcpTurn | undefined;
  let inflight = 0;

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
              instructions: WORKER_MCP_INSTRUCTIONS,
            },
          });
          return;
        case "ping":
        case "server/discover":
          send({ result: {} });
          return;
        case "tools/list":
          send({ result: { tools: WORKER_MCP_TOOLS } });
          return;
        case "tools/call": {
          const name = parsed.params?.name;
          const args = parsed.params?.arguments;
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

          const httpClosed = new AbortController();
          res.once("close", () => { if (!res.writableEnded) httpClosed.abort(new Error("mcp client closed")); });
          const turn = currentTurn;
          const signal = turn ? AbortSignal.any([httpClosed.signal, turn.signal]) : httpClosed.signal;

          const label = specs.length === 1 ? `Worker: ${specs[0]!.description}` : `${specs.length} workers: ${specs.map((s) => s.description).join(", ")}`;
          const short = specs.length === 1 ? `Worker: ${specs[0]!.description.slice(0, 80)}` : `${specs.length} workers running`;
          inflight++;
          turn?.onStep?.(label, short);
          try {
            const outcomes = await Promise.all(specs.map((spec) => bridge.run(session, spec, signal)));
            const text = specs.map((spec, i) => formatOutcome(spec, outcomes[i]!)).join("\n\n---\n\n");
            const allFailed = outcomes.every((o) => !o.ok);
            send({ result: { content: [{ type: "text", text }], isError: allFailed } });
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
    close() {
      currentTurn = undefined;
      server.close();
      server.closeAllConnections();
    },
  };
}

/** Whether an `agy` permission request is for ClaudeRipple's own worker MCP tool. */
export function isWorkerMcpPermission(request: RequestPermissionRequest): boolean {
  const raw = request.toolCall?.rawInput as Record<string, unknown> | undefined;
  if (raw && typeof raw === "object") {
    if (raw.ServerName === WORKER_MCP_NAME && (raw.ToolName === WORKER_TOOL_SINGLE || raw.ToolName === WORKER_TOOL_PARALLEL)) return true;
  }
  const title = request.toolCall?.title;
  return title === `MCP Tool ${WORKER_TOOL_SINGLE}` || title === `MCP Tool ${WORKER_TOOL_PARALLEL}`;
}
