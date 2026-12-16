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
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { VERSION } from "../../version.ts";
import { NativeSubagentWatch } from "./native-subagents.ts";

export const WORKER_MCP_NAME = "ripple";
export const WORKER_TOOL_SINGLE = "delegate_worker";
export const WORKER_TOOL_PARALLEL = "delegate_workers";
export const WORKER_TOOL_WAIT = "wait_workers";
export const WORKER_TOOL_STOP = "stop_workers";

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
  /**
   * Where the bridge keeps its jobs and the reports agy has not been given yet, so a router restart
   * loses neither: the workers run in Claude Code, not in the router, and post their reports to the
   * router that runs then. Unset (tests), nothing is kept and closing cancels every job.
   */
  file?: string;
  /** How long a notification the mod was offered may go unanswered before it is offered under a new key. */
  offerAgainMs?: number;
};

/** Where the bridge keeps its jobs and undelivered reports in a router home. */
export function workersFile(home: string): string {
  return path.join(home, "antigravity-agent", "workers.json");
}

/**
 * A finished worker whose report agy has not been given yet (by a wait, a steer, or a notification turn).
 * `queued`: since when the engine holds the mod's notification naming it, accepted but not yet a turn (the
 * mod's `/delivered`, re-asserted by each poll's `queued` list); not offered or steered meanwhile, and
 * offerable again once the mod no longer holds it (the engine dropped it: an Esc clears its queue).
 * `submitted`: when a request carrying that notification reached the router, whatever model the session runs
 * (its model reads it); it is not offered or steered again, and an agy turn reading it still tells it.
 */
type Undelivered = { jobId: string; description: string; outcome: WorkerOutcome; at: number; queued?: number; submitted?: number; later?: true };

/**
 * A worker whose report the bridge already took (its job done), kept so a later report of the same agent
 * is still agy's: a Claude Code agent that ended its turn with background work of its own running wakes
 * when that work ends and reports again (saju-app, 2026-12-11 03:44 KST). Under its own id, never the job's.
 */
type Finished = { session: string; /** The session whose agy it reports to, when a fork took that over from `session` (`WorkerBridge.follow`). */ owner?: string; agentId: string; description: string; at: number; /** The mod's sequence numbers of the later reports taken (the latest `FOLLOW_UP_SEQS`): a retried POST of one is not told twice. */ seqs?: number[] };
/** How many later-report sequence numbers each finished worker keeps for its dedupe. */
const FOLLOW_UP_SEQS = 64;
/** How many finished workers are kept for later reports, and for how long. */
const FINISHED_MAX = 500;
const FINISHED_MAX_MS = 24 * 60 * 60_000;

/**
 * A worker started as a Claude Code agent (`WorkerBridge.noteLaunch`): its session, job, description and, once Claude Code said, its agent id.
 * `asked`: when agy asked to stop it (`stop`). `stopAt`: when the request to end the agent was made known to the mod
 * (the stop with its agent id known, else the moment the id arrived); the mod's polls list the agent in `stopAgents`
 * for `cancelRetentionMs` from then. `stopped`: when the mod said its `TaskStop` ended the agent (`stopOutcome`): only
 * from then are the agent's later reports not told to agy, and agy is told it is stopped. A failed `TaskStop` clears
 * `asked` and `stopAt` again. `seen`: the keys of the agent's notifications the router read before it was stopped (the
 * latest `SEEN_MAX`), which agy has or may have, so a replay or a compaction still tells them.
 */
type Launched = { session: string; /** The session whose agy it belongs to, when a fork took that over from `session`, whose mod runs the agent (`WorkerBridge.follow`). */ owner?: string; jobId: string; description: string; agentId?: string; at: number; asked?: number; stopAt?: number; stopped?: number; seen?: string[] };
/** How many notification keys a launched worker remembers having read before its stop (`Launched.seen`). */
const SEEN_MAX = 16;
/** The shape of a Claude Code agent id the router names to the mod (the mod's `parseBridgePoll` reads the same). */
const AGENT_ID = /^[A-Za-z0-9_-]{1,80}$/;
/** What a mod announces in its poll (`caps`) when it can end a launched worker's Claude Code agent (`stopAgents`). */
export const MOD_CAP_STOP_AGENTS = "stop-agents";

/** The tag around a worker notification the mod submits (`WorkerBridge.offer`), naming its jobs. */
export const NOTICE_TAG = "ripple-worker-results";
/** How many finished workers one notification names at most (the mod's `parseBridgeDelivery` allows as many). */
export const NOTICE_MAX_JOBS = 32;
/** The whole of a notification the router offered (`offer`): the tag spans all of it, nothing before or after. */
const NOTICE = new RegExp(`^<${NOTICE_TAG} jobs="(wk_[0-9a-f]{16}(?:,wk_[0-9a-f]{16}){0,${NOTICE_MAX_JOBS - 1}})">\\n([\\s\\S]*)\\n</${NOTICE_TAG}>$`);
/** How much of each report the submitted notification shows (the router gives agy the whole report). */
const NOTICE_REPORT_CHARS = 20_000;
/** How long an undelivered report is kept. */
const UNDELIVERED_MAX_MS = 24 * 60 * 60_000;

/**
 * A worker notification that is the whole of `text` (surrounding whitespace aside): the jobs it names and
 * the text inside the tag. A tag inside other text (the person quoting or pasting one) is not one.
 */
export function noticeIn(text: string): { jobs: string[]; text: string } | undefined {
  const match = NOTICE.exec(text.trim());
  return match ? { jobs: match[1]!.split(","), text: match[2]!.trim() } : undefined;
}

/** Finished workers in the router's words: one paragraph each, as Claude's own background agents are told. */
export function workerNotice(items: readonly { description: string; outcome: WorkerOutcome; later?: boolean }[], reportChars = Infinity): string {
  return items.map(({ description, outcome, later }) => {
    const body = outcome.text.trim() || (outcome.ok ? "(no report)" : "(no details)");
    const shown = body.length > reportChars ? `${body.slice(0, reportChars)}\n[report shortened: ${body.length - reportChars} more characters]` : body;
    return later
      ? `Worker '${description}' sent a later report after its earlier one (${outcome.status}): ${shown}`
      : `Worker '${description}' finished (${outcome.status}): ${shown}`;
  }).join("\n\n");
}

const MAX_SESSIONS = 500;
const MAX_PARALLEL_WORKERS = 8;
const MAX_TASK_CHARS = 200_000;
const MAX_DESCRIPTION_CHARS = 240;
const MAX_MODEL_CHARS = 120;
const MAX_REASON_CHARS = 400;
const MAX_RESULT_CHARS = 512_000;
/** How much of a worker's report agy is told at most, by either path (the mod's bridge, Claude Code's notification). */
export const WORKER_REPORT_MAX = MAX_RESULT_CHARS;
const MAX_MCP_BODY_BYTES = 2 * 1024 * 1024;
/** Single MCP call wait slice: safely under `agy`'s 3-minute MCP tool-call timeout. */
export const DEFAULT_MCP_WAIT_MS = 150_000;
/** How long `delegate_worker(s)` waits for its workers before saying they run on in the background. */
export const DEFAULT_DELEGATE_WAIT_MS = 20_000;

const DEFAULT_BRIDGE_OPTIONS: Required<WorkerBridgeOptions> = {
  modAliveMs: 15_000,
  claimTimeoutMs: 15_000,
  noModGraceMs: 6_000,
  stallMs: 30 * 60_000,
  cancelRetentionMs: 5 * 60_000,
  resultRetentionMs: 10 * 60_000,
  file: "",
  offerAgainMs: 3 * 60_000,
};

type JobEntry = {
  offer: WorkerJobOffer;
  /**
   * The Claude Code session whose agy asked for the job: what agy waits for and stops, the report, the lifetime
   * the job ends with. It is `offer.session`, the session whose mod runs the job, until a fork takes the agy
   * session over (`WorkerBridge.follow`): a job already claimed stays with its mod (`offer.session`) and is
   * the fork's from then on.
   */
  owner: string;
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
  /**
   * The worker's latest interim report (it ended its turn with background work of its own still running; the
   * mod's `interim`): not its result, but told with whatever settles the job other than its own report (the
   * stall, a stop, the session's end), so agy is never left with nothing.
   */
  interim?: string;
  /** The mod's sequence number of that interim report: one with a lower or equal number arriving later is older, and ignored. */
  interimSeq?: number;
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

/**
 * What `WorkerBridge.stop` answers for one job id. `stopped`: ended (a bridged job cancelled, or a launched worker whose
 * `TaskStop` the mod confirmed). `requested`: the mod is asked to end a launched worker's agent and has not said it
 * did (`named`: Claude Code has told which agent it is). `unsupported`: a launched worker whose session's mod cannot
 * end it; nothing was changed. `unreachable`: a launched worker a fork took over, whose agent only the launching
 * session's mod can end and that mod is not polling now; nothing was asked. `finished`, `missing`: as they say.
 */
export type StopResult =
  | { kind: "stopped" }
  | { kind: "requested"; named: boolean }
  | { kind: "unsupported" }
  | { kind: "unreachable" }
  | { kind: "finished"; status: WorkerOutcomeStatus }
  | { kind: "missing" };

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
  /**
   * Bridged jobs agy stopped (`stop`), by job id, so the report such a worker makes before the mod's next poll
   * names the stop, and its later ones are recognised as a stopped worker's (the 409 answer's `stopped`).
   * Kept as long as finished jobs are (500, 24 h), on disk.
   */
  private readonly stoppedJobs = new Map<string, { session: string; at: number }>();
  /** Whether each session's mod announced it can end a launched worker's agent (the latest poll's `caps`), and when. */
  private readonly modCaps = new Map<string, { stopAgents: boolean; at: number }>();
  /**
   * Reports agy has not been given, by Claude Code session: a worker that ended while no wait of agy's
   * was on it. Given as a steer into agy's running turn, or as a notification turn the mod submits once
   * the session is idle (`offer`), or taken by a later `wait_workers`.
   */
  private readonly undelivered = new Map<string, Map<string, Undelivered>>();
  /** The jobs a wait of agy's is on now (job id → how many waits), whose reports that wait returns. */
  private readonly waited = new Map<string, number>();
  /** Each session's workers' lifetime: they end with it (`endSession`), never with agy's turn. */
  private readonly lifetimes = new Map<string, AbortController>();
  /** Sessions with an agy turn running: their reports go to it as a steer, not as a notification turn. */
  private readonly busy = new Set<string>();
  /** What wants to hear of a session's new undelivered report (a running agy turn). */
  private readonly listeners = new Map<string, Set<() => void>>();
  /** The key each session's current notification offer went out under, and when. */
  private readonly offers = new Map<string, { key: string; jobs: string; at: number }>();
  /** Finished jobs by id, for a later report of the same agent (`complete`). */
  private readonly finished = new Map<string, Finished>();
  /**
   * Workers of agy's started as Claude Code's own background agents (`launchRequest`), by their `Agent` call's
   * id: the job and description a `<task-notification>` naming that call (or the agent id Claude Code gave it)
   * is told under. Kept as long as finished jobs are (500, 24 h), on disk.
   */
  private readonly launched = new Map<string, Launched>();
  private closed = false;
  /** agy's own subagents per Claude Code session, listed with the mod's poll (native-subagents.ts). */
  readonly native = new NativeSubagentWatch();

  constructor(options: WorkerBridgeOptions = {}) {
    this.opts = { ...DEFAULT_BRIDGE_OPTIONS, ...options };
    this.restore();
  }

  /**
   * Record a mod poll for `session` and return queued offers plus any cancelled ids to drop; with them,
   * once the session is idle, the notification of the workers that ended unseen (`deliver`), which the
   * mod submits as a turn; `waiting` while such reports wait for the running turn.
   *
   * `stopAgents`: the Claude Code agents of agy's workers that agy asked to stop (`stop`, a worker started as a
   * Claude Code agent), for the mod to end with `TaskStop`; listed for `cancelRetentionMs` from the request.
   *
   * `held`: the jobs whose notification the engine holds for the mod now (accepted, not yet a turn); given, the
   * answer's `queued` lists those among them still waiting to reach the model, so the mod lets the rest go.
   *
   * `caps`: what this mod says it can do (`MOD_CAP_STOP_AGENTS`). A mod loaded before a capability existed says
   * nothing of it, and a Claude session keeps the mod it started with, so `stop` asks for no launched worker's end
   * of a session whose latest poll did not announce it.
   */
  poll(session: string, activeIds: readonly string[] = [], marks: ReadonlyMap<string, string> = new Map(), agents: ReadonlyMap<string, string> = new Map(), held?: readonly string[], caps: readonly string[] = []): { jobs: WorkerJobOffer[]; cancelled: string[]; stopAgents?: string[]; deliver?: { key: string; text: string }; waiting?: true; queued?: string[] } {
    const now = Date.now();
    this.touch(session, now);
    this.modCaps.delete(session);
    this.modCaps.set(session, { stopAgents: caps.includes(MOD_CAP_STOP_AGENTS), at: now });
    if (this.modCaps.size > MAX_SESSIONS) this.modCaps.delete(this.modCaps.keys().next().value!);
    this.noteAgents(session, agents);
    this.noteProgress(session, marks, now);
    this.pruneCancelled(session, now);
    const queued = held ? this.noteHeld(session, held, now) : undefined;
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
    const stopAgents = this.stopRequests(session, now);
    const deliver = this.offer(session, now);
    return { jobs: offers, cancelled, ...(stopAgents.length ? { stopAgents } : {}), ...(deliver ? { deliver } : this.pending(session).length ? { waiting: true as const } : {}), ...(queued ? { queued } : {}) };
  }

  /**
   * The reports of `session` agy has not been given, oldest first: none a wait of agy's is on now, none
   * whose notification the engine holds (`queued`) or a request already carried (`submitted`).
   */
  private pending(session: string): Undelivered[] {
    const map = this.undelivered.get(session);
    if (!map) return [];
    const now = Date.now();
    for (const [id, item] of map) if (now - item.at > UNDELIVERED_MAX_MS) map.delete(id);
    return [...map.values()].filter((item) => !item.submitted && !item.queued && !this.waited.get(item.jobId)).sort((a, b) => a.at - b.at);
  }

  /**
   * The engine accepted the mod's notification naming `jobs` (the mod's `/api/mod/worker-jobs/delivered`):
   * it holds it, queued or about to start a turn. That is no reading: the reports are not offered or steered
   * meanwhile, so the notification is not submitted twice, but stay the mod's to re-offer until a request
   * carrying them reaches the router (`submitted`). If the engine drops it (an Esc clears its queue), the mod
   * stops listing it as held and the next poll offers it again (red-team round 2, 2026-12-11: acceptance was
   * taken as delivery, and a queued notification an Esc dropped was never offered again). How many it marked.
   */
  queued(session: string, jobs: readonly string[]): number {
    const map = this.undelivered.get(session);
    if (!map) return 0;
    const now = Date.now();
    let marked = 0;
    for (const id of jobs) {
      const item = map.get(id);
      if (!item || item.submitted || item.queued) continue;
      item.queued = now;
      marked++;
    }
    if (marked) {
      if (this.offers.get(session)?.jobs.split(",").some((id) => jobs.includes(id))) this.offers.delete(session);
      this.persist();
    }
    return marked;
  }

  /**
   * The mod's poll names the jobs whose notification the engine holds for it now (`held`): each is queued,
   * and one queued before that the mod no longer holds is offerable again. The jobs among `held` still
   * waiting to reach the model, which the mod keeps holding (the rest it lets go).
   */
  private noteHeld(session: string, held: readonly string[], now: number): string[] {
    const map = this.undelivered.get(session);
    if (!map) return [];
    const holding = new Set(held);
    let changed = false;
    for (const item of map.values()) {
      if (item.submitted) continue;
      if (holding.has(item.jobId) && !item.queued) { item.queued = now; changed = true; }
      else if (!holding.has(item.jobId) && item.queued) { delete item.queued; changed = true; }
    }
    if (changed) this.persist();
    return held.filter((id) => { const item = map.get(id); return !!item && !item.submitted; });
  }

  /**
   * A request carrying the mod's notification naming `jobs` reached the router (the proxy reads it in every
   * main request's newest user message, whatever model answers it; the agy adapter too): the model that runs
   * the session reads the reports there (Claude reads the plugin's framed message as it reads its own
   * background agents' notifications). They are not offered again; an agy turn that reads the notification
   * still tells them and marks them delivered, and a later agy turn after another model's is told them by
   * the conversation's delta. How many it marked.
   */
  submitted(session: string, jobs: readonly string[]): number {
    const map = this.undelivered.get(session);
    if (!map) return 0;
    const now = Date.now();
    let marked = 0;
    for (const id of jobs) {
      const item = map.get(id);
      if (!item || item.submitted) continue;
      item.submitted = now;
      delete item.queued;
      marked++;
    }
    if (marked) {
      if (this.offers.get(session)?.jobs.split(",").some((id) => jobs.includes(id))) this.offers.delete(session);
      this.persist();
    }
    return marked;
  }

  /**
   * The notification for the mod to submit as a turn: only while no agy turn of the session runs (a
   * running one is given the reports as a steer). Its text is the router's (`workerNotice`), in the
   * tag naming its jobs; the key changes with the jobs, or once an offer went unanswered `offerAgainMs`.
   */
  private offer(session: string, now: number): { key: string; text: string } | undefined {
    if (this.busy.has(session)) return undefined;
    // At most as many reports as the tag may name (the mod and `noticeIn` refuse more): the rest wait for the
    // next batch (red-team 2026-12-11: 33 finished reports blocked every notification of the session).
    const items = this.pending(session).slice(0, NOTICE_MAX_JOBS);
    if (!items.length) { this.offers.delete(session); return undefined; }
    const jobs = items.map((item) => item.jobId).join(",");
    let current = this.offers.get(session);
    if (!current || current.jobs !== jobs || now - current.at > this.opts.offerAgainMs) {
      current = { key: `dl_${crypto.randomBytes(6).toString("hex")}`, jobs, at: now };
      this.offers.set(session, current);
    }
    return { key: current.key, text: `<${NOTICE_TAG} jobs="${jobs}">\n${workerNotice(items, NOTICE_REPORT_CHARS)}\n</${NOTICE_TAG}>` };
  }

  /**
   * What a notification turn naming `jobs` tells agy: the reports among them agy has not been given,
   * whole, in the router's words; undefined when it had them all already (a steer or a wait took them).
   */
  noticeFor(session: string, jobs: readonly string[]): { text: string; jobs: string[] } | undefined {
    const map = this.undelivered.get(session);
    const items = jobs.map((id) => map?.get(id)).filter((item): item is Undelivered => !!item);
    return items.length ? { text: workerNotice(items), jobs: items.map((item) => item.jobId) } : undefined;
  }

  /** The reports a running agy turn is given as a steer, or undefined when there are none. */
  dueForSteer(session: string, except: ReadonlySet<string> = new Set()): { text: string; jobs: string[] } | undefined {
    const items = this.pending(session).filter((item) => !except.has(item.jobId));
    return items.length ? { text: workerNotice(items), jobs: items.map((item) => item.jobId) } : undefined;
  }

  /** agy has these reports now (a steer or a notification turn it took in). */
  delivered(session: string, jobs: readonly string[]): void {
    const map = this.undelivered.get(session);
    if (!map) return;
    let changed = false;
    for (const id of jobs) changed = map.delete(id) || changed;
    if (!map.size) this.undelivered.delete(session);
    if (changed) this.persist();
  }

  /** Whether an agy turn of `session` runs now: while it does, reports go to it as a steer. */
  setBusy(session: string, busy: boolean): void {
    if (busy) this.busy.add(session);
    else this.busy.delete(session);
  }

  /** Hear of each report of `session` that ends unseen; returns the unsubscribe. */
  listen(session: string, heard: () => void): () => void {
    let set = this.listeners.get(session);
    if (!set) { set = new Set(); this.listeners.set(session, set); }
    set.add(heard);
    return () => {
      set.delete(heard);
      if (!set.size && this.listeners.get(session) === set) this.listeners.delete(session);
    };
  }

  /** The lifetime of `session`'s workers: aborted by `endSession` (the person's /clear or the session's end). */
  sessionSignal(session: string): AbortSignal {
    let life = this.lifetimes.get(session);
    if (!life || life.signal.aborted) {
      life = new AbortController();
      this.lifetimes.set(session, life);
      if (this.lifetimes.size > MAX_SESSIONS) this.lifetimes.delete(this.lifetimes.keys().next().value!);
    }
    return life.signal;
  }

  /**
   * The Claude Code session ended (or was cleared): its workers are cancelled and its undelivered
   * reports dropped, as Claude's background agents end with their session. How many workers it ended. The
   * session's own are what ends: a job a fork took over from it (`follow`) is the fork's, whichever mod runs it,
   * and the workers of this session that went to a fork end with that fork.
   */
  endSession(session: string): number {
    let ended = 0;
    const mine = (entry: JobEntry): boolean => entry.owner === session;
    for (const entry of this.jobs.values()) if (mine(entry) && (entry.state === "queued" || entry.state === "running")) ended++;
    const life = this.lifetimes.get(session);
    this.lifetimes.delete(session);
    life?.abort(new Error("the session ended"));
    // Jobs bound to another signal (a caller's own) end too.
    for (const entry of [...this.jobs.values()]) {
      if (!mine(entry)) continue;
      this.markCancelled(entry.offer.session, entry.offer.jobId);
      this.settle(entry, "cancelled", { ok: false, status: "cancelled", text: "The session ended." });
    }
    this.undelivered.delete(session);
    this.offers.delete(session);
    for (const [id, item] of [...this.finished]) if ((item.owner ?? item.session) === session) this.finished.delete(id);
    for (const [id, item] of [...this.launched]) if ((item.owner ?? item.session) === session) this.launched.delete(id);
    this.persist();
    return ended;
  }

  /** Whether a mod polled for `session` recently. */
  modAlive(session: string, now = Date.now()): boolean {
    const seen = this.lastSeen.get(session);
    return seen !== undefined && now - seen <= this.opts.modAliveMs;
  }

  /** Whether any job for `session` is currently queued or running. */
  hasInflight(session: string): boolean {
    for (const entry of this.jobs.values()) {
      if (this.owns(entry, session) && (entry.state === "queued" || entry.state === "running")) return true;
    }
    return false;
  }

  /** Whether `session` is the one the job's agy answers to (`JobEntry.owner`). */
  private owns(entry: JobEntry, session: string): boolean {
    return entry.owner === session;
  }

  /**
   * The Claude Code session `to` was forked from `from` and continues its agy session (the person edited a
   * message and resent it): what `from` left for agy is `to`'s now, job by job, as it stands at this moment.
   * `from` itself is not redirected: a worker it starts afterwards (the person goes back to it, on an agy
   * session of its own) reports to it, and a later fork of `to` takes over only what `to` holds then.
   *
   * Moved: the unfinished jobs (agy's waits and stops, the report and the end of the session now go through
   * `to`; one no mod claimed yet is offered by `to`'s mod instead, and takes `to`'s lifetime, a running one
   * stays with the mod that claimed it, under `from`, which keeps answering to the mod), the reports agy has
   * not been given (offered or steered again: what `from`'s mod was told of them does not hold for `to`), the
   * results kept for a wait, and the finished and launched workers whose later reports and stops are asked of
   * the bridge by job.
   */
  follow(from: string, to: string): void {
    if (from === to) return;
    const lifetime = this.lifetimes.get(from)?.signal;
    for (const entry of this.jobs.values()) {
      if (entry.owner !== from || (entry.state !== "queued" && entry.state !== "running")) continue;
      entry.owner = to;
      if (entry.state === "queued") {
        entry.offer = { ...entry.offer, session: to };
        this.watchClaim(entry);
      }
      // A job bound to `from`'s lifetime ends with `to` now; one bound to a caller's own signal keeps it.
      if (lifetime && entry.signal === lifetime && entry.onAbort) {
        entry.signal.removeEventListener("abort", entry.onAbort);
        entry.signal = this.sessionSignal(to);
        entry.signal.addEventListener("abort", entry.onAbort, { once: true });
      }
    }
    const kept = this.undelivered.get(from);
    if (kept) {
      let map = this.undelivered.get(to);
      if (!map) { map = new Map(); this.undelivered.set(to, map); }
      for (const [id, item] of kept) {
        delete item.queued;
        delete item.submitted;
        map.set(id, item);
      }
      this.undelivered.delete(from);
    }
    this.offers.delete(from);
    this.offers.delete(to);
    const done = this.completed.get(from);
    if (done) {
      let map = this.completed.get(to);
      if (!map) { map = new Map(); this.completed.set(to, map); }
      for (const [id, item] of done) map.set(id, item);
      this.completed.delete(from);
    }
    for (const item of this.finished.values()) if ((item.owner ?? item.session) === from) item.owner = to;
    for (const item of this.launched.values()) if ((item.owner ?? item.session) === from) item.owner = to;
    this.persist();
    for (const heard of [...(this.listeners.get(to) ?? [])]) heard();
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
    const entry: JobEntry = { offer, owner: session, startedAt: Date.now(), state: "queued", signal, promise, resolve };
    this.watchClaim(entry);

    const onAbort = (): void => {
      if (entry.state !== "queued" && entry.state !== "running") return;
      this.markCancelled(entry.offer.session, jobId);
      this.settle(entry, "cancelled", { ok: false, status: "cancelled", text: "Worker cancelled." });
    };
    entry.onAbort = onAbort;
    signal.addEventListener("abort", onAbort, { once: true });
    this.jobs.set(jobId, entry);
    this.persist();
    return { jobId, promise };
  }

  /** The job fails if no mod of its session (`offer.session`) claims it in time; started anew when a fork takes the job over. */
  private watchClaim(entry: JobEntry): void {
    if (entry.claimTimer) clearTimeout(entry.claimTimer);
    const session = entry.offer.session;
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
  }

  /** Enqueue one worker job and wait until the mod finishes it, denies it, or `signal` aborts. */
  async run(session: string, spec: WorkerSpec, signal: AbortSignal): Promise<WorkerOutcome> {
    const { jobId, promise } = this.start(session, spec, signal);
    const entry = this.jobs.get(jobId);
    const outcome = await promise;
    // Whose report it is when it ends: the session the job belongs to then (a fork may have taken it over).
    const owner = entry?.owner ?? session;
    this.takeCompleted(owner, jobId);
    // The caller has the report: it is no notification's to give.
    this.delivered(owner, [jobId]);
    return outcome;
  }

  /**
   * Wait up to `waitMs` for all `jobIds` in `session` to complete. Any job still running when
   * `waitMs` elapses stays active in the bridge (never cancelled) and is reported as `running` so
   * `agy` can resume waiting via `wait_workers` without hitting its 3-minute MCP call timeout.
   *
   * The reports it returns are not marked delivered here: the caller does that (`delivered`) once the
   * answer carrying them was written to agy. Until then each finished report is kept (and on disk) as
   * undelivered, held back from notifications only while a wait is on it, so a wait that ends without
   * handing it over (an Esc, a cut connection, a router restart) leaves it for the notification queue
   * (red-team 2026-12-11: report A finished while agy waited on B, and an Esc lost it).
   */
  async waitFor(session: string, jobIds: readonly string[], waitMs: number, waitSignal?: AbortSignal): Promise<WorkerWaitResult[]> {
    const unique: string[] = [];
    const seenIds = new Set<string>();
    for (const id of jobIds) {
      if (!seenIds.has(id)) { seenIds.add(id); unique.push(id); }
    }
    // A worker that ends while this wait is on it is this wait's to return, not a notification's.
    const release = this.hold(session, unique);
    try {
      return await this.waitResults(session, unique, waitMs, waitSignal);
    } finally {
      release();
    }
  }

  /**
   * Holds `jobIds`' reports back from notifications and steers until the returned release is called: a
   * wait of agy's is on them, and its caller decides (once its answer went out or not) whether agy has
   * them. Held only until `waitFor` returns, a report could be steered into agy's turn in the moment
   * before its caller marked it delivered.
   */
  hold(session: string, jobIds: readonly string[]): () => void {
    const ids = [...new Set(jobIds)];
    for (const id of ids) this.waited.set(id, (this.waited.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      let freed = false;
      for (const id of ids) {
        const left = (this.waited.get(id) ?? 1) - 1;
        if (left > 0) this.waited.set(id, left);
        else {
          this.waited.delete(id);
          if (this.undelivered.get(session)?.has(id)) freed = true;
        }
      }
      // A report the wait did not hand over is due now: a running agy turn hears of it, as of a new one.
      if (freed) for (const heard of [...(this.listeners.get(session) ?? [])]) heard();
    };
  }

  private async waitResults(session: string, unique: readonly string[], waitMs: number, waitSignal?: AbortSignal): Promise<WorkerWaitResult[]> {
    this.pruneCompleted(session, Date.now());
    const pending: Promise<WorkerOutcome>[] = [];
    for (const id of unique) {
      const entry = this.jobs.get(id);
      if (entry && this.owns(entry, session)) pending.push(entry.promise);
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
      // Kept across a router restart: a report agy was not given yet.
      const kept = this.undelivered.get(session)?.get(jobId);
      if (kept) return { kind: "done", jobId, spec: { description: kept.description, task: "" }, outcome: kept.outcome };
      const entry = this.jobs.get(jobId);
      if (entry && this.owns(entry, session)) {
        return { kind: "running", jobId, spec: entry.offer, elapsedMs: Math.max(0, now - entry.startedAt) };
      }
      return { kind: "missing", jobId };
    });
  }

  /**
   * agy asks to stop one of its workers (`stop_workers`). A queued or running job of `session` is cancelled
   * through the same path a session end takes (`markCancelled`, so the mod's next poll lists it in `cancelled`
   * and stops the agent), but nothing of it is told to agy afterwards: a job settled "cancelled" never
   * becomes an undelivered report (`settle`), and agy asked for the stop; a report the worker still makes is refused
   * as a stopped worker's (`wasStopped`). A finished job is left as it is.
   * A worker started as a Claude Code agent (`launchRequest`) has no job here: its launch is found by job id and the
   * mod is asked to end its agent (`stopAgents`; once its id is known, if Claude Code has not said yet), but only
   * a mod that announced it can (`modCaps`): any other leaves the worker running, its reports told as before
   * (`unsupported`). The answer is `requested`: the agent is not known to be ended until the mod says its `TaskStop`
   * worked (`stopOutcome`), and only then (`stopped`) are its reports never told to agy (`launchedWorker`). A
   * request the mod never answered lapses with its listing window, and asking again renews it. Answers at once,
   * never waits.
   */
  stop(session: string, jobId: string): StopResult {
    const entry = this.jobs.get(jobId);
    if (entry && this.owns(entry, session) && (entry.state === "queued" || entry.state === "running")) {
      // The mod that runs the worker is told under the session it knows the job by.
      this.markCancelled(entry.offer.session, jobId);
      this.settle(entry, "cancelled", { ok: false, status: "cancelled", text: "Stopped by the main session." });
      this.noteStopped(jobId, entry.offer.session);
      return { kind: "stopped" };
    }
    const now = Date.now();
    const launch = [...this.launched.values()].find((one) => one.jobId === jobId && (one.owner ?? one.session) === session && now - one.at <= FINISHED_MAX_MS);
    if (launch) {
      if (launch.stopped !== undefined) return { kind: "stopped" };
      // A worker a fork took over (`follow`) is ended only by the mod of the session that started its agent: the fork's
      // own mod has no such agent among its Claude Code's tasks, and the request is listed for the launching session's
      // polls alone (`stopRequests`). That session is idle once the person has gone on in the fork, and polls no more: a
      // request made now would lapse unheard, so agy is told it could not be delivered, and nothing is asked.
      if ((launch.owner ?? launch.session) !== launch.session && !this.modAlive(launch.session)) return { kind: "unreachable" };
      // Asked twice: the first request stands, its window not restarted, while it can still be answered.
      if (this.stopPending(launch, now)) return { kind: "requested", named: !!launch.agentId };
      // The mod that ends the agent is the one whose session launched it (`launch.session`), the one that
      // lists it in `stopAgents`: a worker a fork took over (`follow`) is stopped by the capability of that mod.
      if (!this.modCaps.get(launch.session)?.stopAgents) return { kind: "unsupported" };
      launch.asked = now;
      if (launch.agentId) launch.stopAt = now;
      else delete launch.stopAt;
      this.persist();
      return { kind: "requested", named: !!launch.agentId };
    }
    this.pruneCompleted(session, now);
    const done = this.completed.get(session)?.get(jobId);
    if (done) return { kind: "finished", status: done.outcome.status };
    const kept = this.undelivered.get(session)?.get(jobId);
    if (kept) return { kind: "finished", status: kept.outcome.status };
    return { kind: "missing" };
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
    this.persist();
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

  /** The mod's word of which Claude Code agent runs each job (`jobId` → its agent id), for `activity`. */
  private noteAgents(session: string, agents: ReadonlyMap<string, string>): void {
    for (const [jobId, agentId] of agents) {
      const entry = this.jobs.get(jobId);
      if (!entry || entry.offer.session !== session || entry.state !== "running") continue;
      entry.agentId = agentId;
    }
  }

  /**
   * The router saw a worker's own model at work: a worker routed to the Antigravity agent streams its
   * activity here (its ACP updates), and its Claude Code agent counts no tool call, since agy's tools never
   * reach Claude Code. That is progress too (red-team round 2, 2026-12-11: such a worker read as stalled
   * however busy it was, and was stopped after 30 minutes).
   */
  activity(session: string, agentId: string): void {
    const now = Date.now();
    for (const entry of this.jobs.values()) {
      if (entry.state === "running" && entry.offer.session === session && entry.agentId === agentId) entry.progressAt = now;
    }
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

  /**
   * Mod delivers the worker's final report (or denial/failure).
   *
   * `interim`: a report the worker made while background work of its own still runs (the mod's task list
   * says so). It settles nothing: kept on the running job as its latest interim text (`JobEntry.interim`),
   * told only if the job is later settled without a report of its own. Refused for a job no longer running.
   * `interimSeq` (the mod's count, rising per job): the interim text with the highest number is kept, so an older
   * one that reaches the router after a newer one (a slow POST overtaken by the next) is acknowledged and ignored.
   *
   * `followUp` (the mod's sequence number, from 1): a later report of the worker. For a job already done it
   * is accepted only from the agent that ran it, in the same session, and kept as undelivered under an id of
   * its own, given to agy as any report is — a steer or the mod's notification — in the router's words
   * (`workerNotice`'s `later`). The same number again (the mod's retry after a lost answer) is acknowledged
   * and not told twice. For a job still running (its own report never arrived) it is the job's report.
   * Without `followUp`, a report for a job already done is refused (409): a retried original report is never
   * told again as a later one (red-team 2026-12-11).
   */
  complete(jobId: string, session: string, outcome: WorkerOutcome, opts: { followUp?: number; interim?: boolean; interimSeq?: number } = {}): boolean {
    this.touch(session, Date.now());
    const entry = this.jobs.get(jobId);
    const text = outcome.text.length > MAX_RESULT_CHARS
      ? `${outcome.text.slice(0, MAX_RESULT_CHARS)}\n\n[Truncated ${outcome.text.length - MAX_RESULT_CHARS} characters]`
      : outcome.text;
    const live = !!entry && entry.offer.session === session && (entry.state === "queued" || entry.state === "running");
    if (opts.interim) {
      if (!live || this.closed) return false;
      if (opts.interimSeq !== undefined && entry!.interimSeq !== undefined && opts.interimSeq <= entry!.interimSeq) return true;
      entry!.interim = text;
      if (opts.interimSeq !== undefined) entry!.interimSeq = opts.interimSeq;
      this.persist();
      return true;
    }
    if (!live) return opts.followUp !== undefined ? this.later(jobId, session, { ...outcome, text }, opts.followUp) : false;
    // The job's own report: an interim one before it is superseded.
    delete entry!.interim;
    delete entry!.interimSeq;
    this.settle(entry!, "done", {
      ok: outcome.ok,
      status: outcome.status,
      text,
      ...(outcome.agentId ?? entry!.agentId ? { agentId: outcome.agentId ?? entry!.agentId } : {}),
      ...(outcome.model ?? entry!.model ? { model: outcome.model ?? entry!.model } : {}),
    });
    const done = opts.followUp !== undefined ? this.finished.get(jobId) : undefined;
    if (done) { done.seqs = [opts.followUp!]; this.persist(); }
    return true;
  }

  /** Later report `seq` of finished job `jobId` (`complete`): accepted only from the agent that ran it, in its session. */
  private later(jobId: string, session: string, outcome: WorkerOutcome, seq: number): boolean {
    if (this.closed) return false;
    const done = this.finished.get(jobId);
    if (!done || done.session !== session || !outcome.agentId || outcome.agentId !== done.agentId) return false;
    if (Date.now() - done.at > FINISHED_MAX_MS) { this.finished.delete(jobId); return false; }
    // Already taken: the mod's retry after its answer was lost. Acknowledged, told once.
    if (done.seqs?.includes(seq)) return true;
    done.seqs = [...(done.seqs ?? []), seq].slice(-FOLLOW_UP_SEQS);
    // Whose agy it is told to now: a fork may have taken over the agy session of the mod's session (`follow`).
    const to = done.owner ?? done.session;
    let map = this.undelivered.get(to);
    if (!map) { map = new Map(); this.undelivered.set(to, map); }
    const id = `wk_${crypto.randomBytes(8).toString("hex")}`;
    map.set(id, { jobId: id, description: done.description, outcome, at: Date.now(), later: true });
    if (this.undelivered.size > MAX_SESSIONS) this.undelivered.delete(this.undelivered.keys().next().value!);
    this.persist();
    for (const heard of [...(this.listeners.get(to) ?? [])]) heard();
    return true;
  }

  /** A worker of agy's goes out as Claude Code's `Agent` call `toolUseId` (`launchRequest`). */
  noteLaunch(session: string, toolUseId: string, jobId: string, description: string): void {
    this.launched.delete(toolUseId);
    this.launched.set(toolUseId, { session, jobId, description, at: Date.now() });
    const now = Date.now();
    for (const [id, item] of this.launched) {
      if (this.launched.size <= FINISHED_MAX && now - item.at <= FINISHED_MAX_MS) break;
      this.launched.delete(id);
    }
    this.persist();
  }

  /** Claude Code started the agent of call `toolUseId` under `agentId` (its launch result). */
  noteLaunchAgent(toolUseId: string, agentId: string): void {
    const item = this.launched.get(toolUseId);
    if (!item || item.agentId === agentId) return;
    this.learnAgent(item, agentId);
    this.persist();
  }

  /**
   * `item`'s Claude Code agent is `agentId`. Asked to stop before that was known, the mod is asked to end it now. Learned
   * from the launch result (`noteLaunchAgent`), or from a notification naming both the call and the agent
   * (`launchedWorker`) when the result never reached the router (a compaction took it).
   */
  private learnAgent(item: Launched, agentId: string): void {
    item.agentId = agentId;
    if (item.asked !== undefined && item.stopped === undefined) item.stopAt = Date.now();
  }

  /** Whether the stop agy asked for `item` is still waiting for the mod: asked, not answered, and within its listing window. */
  private stopPending(item: Launched, now: number): boolean {
    if (item.asked === undefined || item.stopped !== undefined) return false;
    return item.stopAt === undefined ? now - item.asked <= FINISHED_MAX_MS : now - item.stopAt <= this.opts.cancelRetentionMs;
  }

  /** Agy stopped bridged job `jobId` of `session`: a report it still makes is refused as a stopped worker's. */
  private noteStopped(jobId: string, session: string): void {
    const now = Date.now();
    this.stoppedJobs.delete(jobId);
    this.stoppedJobs.set(jobId, { session, at: now });
    for (const [id, item] of this.stoppedJobs) {
      if (this.stoppedJobs.size <= FINISHED_MAX && now - item.at <= FINISHED_MAX_MS) break;
      this.stoppedJobs.delete(id);
    }
  }

  /**
   * Whether `jobId` of `session` is a bridged job agy stopped, so a report refused for it is a stopped worker's (the
   * mod then swallows its later reports instead of taking them for a finished worker's).
   */
  wasStopped(jobId: string, session: string): boolean {
    const item = this.stoppedJobs.get(jobId);
    return !!item && item.session === session && Date.now() - item.at <= FINISHED_MAX_MS;
  }

  /**
   * The mod says whether its `TaskStop` ended `agentId` of `session` (`/api/mod/worker-jobs/stopped`), the agent of a
   * launched worker agy asked to stop. Ended: the worker is stopped from now (`stopped`), and its reports are not
   * told to agy. Not ended (the request was denied, or the agent had already finished): the request is dropped, the
   * worker is not stopped, its reports are told as any worker's, and agy may ask again. `unknown`: no such worker.
   */
  stopOutcome(session: string, agentId: string, ended: boolean): "stopped" | "failed" | "unknown" {
    const item = [...this.launched.values()].find((one) => one.agentId === agentId && one.session === session);
    if (!item) return "unknown";
    if (item.stopped !== undefined) return "stopped";
    if (ended) {
      item.stopped = Date.now();
      delete item.stopAt;
      this.persist();
      return "stopped";
    }
    delete item.asked;
    delete item.stopAt;
    this.persist();
    return "failed";
  }

  /** The `Agent` call `toolUseId` started nothing (Claude Code or the mod refused it). */
  forgetLaunch(toolUseId: string): void {
    if (this.launched.delete(toolUseId)) this.persist();
  }

  /**
   * The worker of agy's a `<task-notification>` in `session` is about: by the call that started it
   * (`<tool-use-id>`), else by its agent id (`<task-id>`). Undefined for any other background work.
   *
   * `noteId`: the notification's key. `stopped` is true only for a notification first read after the mod confirmed the
   * stop (`stopOutcome`): one read before it is agy's to have (it was told, or may have been), and stays in every
   * replay and compaction (`Launched.seen`). A notification that names the call and the agent of a worker whose
   * agent id Claude Code's launch result never gave (a compaction took it) teaches the router the id, so a stop agy
   * asked meanwhile reaches the mod.
   *
   * A worker a fork took over (`follow`) is read from either session: the one whose agy it is (`Launched.owner`)
   * and the one whose Claude Code runs the agent (`Launched.session`), which is where its notification arrives (the
   * agent was started by that session, which the person left). From the launching session the notification is the
   * fork's, not that session's: it teaches the agent id as any does, and, the first time it is read and when it is a
   * finished report (`ids.report`), the report is kept for the owner's agy (`handOver`) while `elsewhere` tells the
   * caller not to tell it in the launching session's own turn.
   */
  launchedWorker(session: string, ids: NoteIds): LaunchedWorker | undefined {
    const now = Date.now();
    const mine = (one: Launched): boolean => one.session === session || (one.owner ?? one.session) === session;
    const fresh = (item: Launched | undefined): item is Launched => !!item && mine(item) && now - item.at <= FINISHED_MAX_MS;
    let item = ids.toolUseId ? this.launched.get(ids.toolUseId) : undefined;
    if (!fresh(item) && ids.taskId) item = [...this.launched.values()].find((one) => one.agentId === ids.taskId && mine(one));
    if (!fresh(item)) return undefined;
    const owner = item.owner ?? item.session;
    const elsewhere = owner !== session;
    let changed = false;
    if (!item.agentId && ids.taskId && AGENT_ID.test(ids.taskId)) {
      this.learnAgent(item, ids.taskId);
      changed = true;
    }
    let stopped = false;
    let first = false;
    if (item.stopped !== undefined) stopped = !(ids.noteId && item.seen?.includes(ids.noteId));
    else if (ids.noteId && !item.seen?.includes(ids.noteId)) {
      item.seen = [...(item.seen ?? []), ids.noteId].slice(-SEEN_MAX);
      first = true;
      changed = true;
    }
    if (elsewhere && first && ids.report) this.handOver(owner, item, ids.report);
    if (changed) this.persist();
    return { jobId: item.jobId, description: item.description, ...(stopped ? { stopped: true as const } : {}), ...(elsewhere ? { elsewhere: true as const } : {}) };
  }

  /**
   * The finished report of a launched worker whose agy is `owner`'s, read in the session that launched it: kept for
   * `owner`'s agy as any finished worker's report is (a steer into its running turn, a notification turn, an answer to
   * its wait for the job), under the job's id.
   */
  private handOver(owner: string, item: Launched, report: { status: string; text: string }): void {
    const status: WorkerOutcomeStatus = report.status === "completed" ? "completed" : /^(?:killed|stopped|cancell?ed)$/i.test(report.status) ? "stopped" : "failed";
    let map = this.undelivered.get(owner);
    if (!map) { map = new Map(); this.undelivered.set(owner, map); }
    const again = map.has(item.jobId);
    const id = again ? `wk_${crypto.randomBytes(8).toString("hex")}` : item.jobId;
    map.set(id, { jobId: id, description: item.description, outcome: { ok: status === "completed", status, text: report.text, ...(item.agentId ? { agentId: item.agentId } : {}) }, at: Date.now(), ...(again ? { later: true as const } : {}) });
    if (this.undelivered.size > MAX_SESSIONS) this.undelivered.delete(this.undelivered.keys().next().value!);
    for (const heard of [...(this.listeners.get(owner) ?? [])]) heard();
  }

  /** The agents of `session`'s workers agy asked to stop that the mod is still to end (`stopAgents` of a poll). */
  private stopRequests(session: string, now: number): string[] {
    const ids: string[] = [];
    for (const item of this.launched.values()) {
      if (item.session === session && item.agentId && item.stopAt !== undefined && item.stopped === undefined && now - item.stopAt <= this.opts.cancelRetentionMs && !ids.includes(item.agentId)) ids.push(item.agentId);
    }
    return ids;
  }

  /**
   * Shutdown. With a file, the jobs and undelivered reports are kept for the next router (the workers
   * run on in Claude Code and post their reports to it); without one every in-flight job is cancelled.
   */
  close(): void {
    this.closed = true;
    if (this.opts.file) {
      this.persist(true);
      for (const entry of this.jobs.values()) {
        if (entry.claimTimer) { clearTimeout(entry.claimTimer); entry.claimTimer = undefined; }
        if (entry.runTimer) { clearTimeout(entry.runTimer); entry.runTimer = undefined; }
        if (entry.onAbort) { entry.signal.removeEventListener("abort", entry.onAbort); entry.onAbort = undefined; }
      }
    } else {
      for (const entry of [...this.jobs.values()]) {
        this.settle(entry, "cancelled", { ok: false, status: "cancelled", text: "Router stopped." });
      }
    }
    this.jobs.clear();
    this.completed.clear();
    this.cancelled.clear();
    this.lastSeen.clear();
    this.undelivered.clear();
    this.finished.clear();
    this.launched.clear();
    this.stoppedJobs.clear();
    this.modCaps.clear();
    this.listeners.clear();
  }

  private settle(entry: JobEntry, nextState: "done" | "cancelled", outcome: WorkerOutcome): void {
    // Settled without a report of its own (the stall, a stop, the session's end) after an interim one: that
    // interim report is what agy has of its work, so it is told (red-team 2026-12-11: a task list that wrongly
    // held the worker's command as running swallowed its every later report as interim).
    if (entry.interim) {
      outcome = { ...outcome, text: `${outcome.text}\n\nIts latest report, made while it still waited on background work of its own:\n${entry.interim}` };
      delete entry.interim;
      delete entry.interimSeq;
    }
    entry.state = nextState;
    if (entry.claimTimer) { clearTimeout(entry.claimTimer); entry.claimTimer = undefined; }
    if (entry.runTimer) { clearTimeout(entry.runTimer); entry.runTimer = undefined; }
    if (entry.onAbort) { entry.signal.removeEventListener("abort", entry.onAbort); entry.onAbort = undefined; }
    this.jobs.delete(entry.offer.jobId);
    // The session the job belongs to is told of it: not the one whose mod ran it, if a fork took the agy session over (`follow`).
    const session = entry.owner;
    this.storeCompleted(session, entry.offer.jobId, entry.offer, outcome);
    // Every finished report is kept, and written to disk, until agy is shown to have it: one a wait of agy's
    // is on is that wait's to return (`pending` holds it back meanwhile), and is marked delivered only once
    // the wait's answer went out; a wait that ends without that leaves it for a notification. Not one
    // cancelled (its session ended, or the caller's signal), which no one waits to hear of.
    if (nextState === "done" && !this.closed) {
      let map = this.undelivered.get(session);
      if (!map) { map = new Map(); this.undelivered.set(session, map); }
      map.set(entry.offer.jobId, { jobId: entry.offer.jobId, description: entry.offer.description, outcome, at: Date.now() });
      if (this.undelivered.size > MAX_SESSIONS) this.undelivered.delete(this.undelivered.keys().next().value!);
      // Its agent may report again later (`later`).
      const agentId = outcome.agentId ?? entry.agentId;
      if (agentId) this.noteFinished(entry.offer.jobId, { session: entry.offer.session, ...(entry.owner !== entry.offer.session ? { owner: entry.owner } : {}), agentId, description: entry.offer.description, at: Date.now() });
    }
    this.persist();
    entry.resolve(outcome);
    if (nextState === "done") for (const heard of [...(this.listeners.get(session) ?? [])]) heard();
  }

  private noteFinished(jobId: string, item: Finished): void {
    this.finished.delete(jobId);
    this.finished.set(jobId, item);
    const now = Date.now();
    for (const [id, old] of this.finished) {
      if (this.finished.size <= FINISHED_MAX && now - old.at <= FINISHED_MAX_MS) break;
      this.finished.delete(id);
    }
  }

  /** The jobs and undelivered reports, written for the next router (`file`); `final` even once closed. */
  private persist(final = false): void {
    const file = this.opts.file;
    if (!file || (this.closed && !final)) return;
    const jobs = [...this.jobs.values()].filter((entry) => entry.state === "queued" || entry.state === "running").map((entry) => ({
      offer: entry.offer,
      ...(entry.owner !== entry.offer.session ? { owner: entry.owner } : {}),
      state: entry.state,
      startedAt: entry.startedAt,
      ...(entry.agentId ? { agentId: entry.agentId } : {}),
      ...(entry.model ? { model: entry.model } : {}),
      ...(entry.interim ? { interim: entry.interim } : {}),
      ...(entry.interimSeq !== undefined ? { interimSeq: entry.interimSeq } : {}),
    }));
    const undelivered = [...this.undelivered.entries()].flatMap(([session, map]) => [...map.values()].map((item) => ({ session, ...item })));
    const finished = [...this.finished.entries()].map(([jobId, item]) => ({ jobId, ...item }));
    const launched = [...this.launched.entries()].map(([toolUseId, item]) => ({ toolUseId, ...item }));
    // Stops accepted and not yet taken by the mod: kept so a restart before its next poll does not lose them.
    const cancelled = [...this.cancelled.entries()].flatMap(([session, map]) => [...map.entries()].map(([jobId, at]) => ({ session, jobId, at })));
    const stoppedJobs = [...this.stoppedJobs.entries()].map(([jobId, item]) => ({ jobId, ...item }));
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, jobs, undelivered, finished, launched, cancelled, stoppedJobs }), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch { /* an unwritable home: the bridge works on in memory */ }
  }

  /**
   * The jobs and reports an earlier router kept (`persist`): a job still out is waited for again, bound
   * to its session's lifetime, its stall clock started anew (no progress could be reported meanwhile).
   */
  private restore(): void {
    const file = this.opts.file;
    if (!file) return;
    let saved: { jobs?: unknown; undelivered?: unknown; finished?: unknown; launched?: unknown; cancelled?: unknown; stoppedJobs?: unknown };
    try { saved = JSON.parse(fs.readFileSync(file, "utf8")) as typeof saved; }
    catch { return; }
    const now = Date.now();
    const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;
    for (const raw of Array.isArray(saved.launched) ? saved.launched as Record<string, unknown>[] : []) {
      if (!isLaunchToolId(raw?.toolUseId) || !text(raw.session, 200) || !text(raw.jobId, 80) || !text(raw.description, MAX_DESCRIPTION_CHARS) || typeof raw.at !== "number" || now - raw.at > FINISHED_MAX_MS) continue;
      if (this.launched.size >= FINISHED_MAX) break;
      this.launched.set(raw.toolUseId as string, {
        session: raw.session, jobId: raw.jobId, description: raw.description, at: raw.at,
        ...(text(raw.owner, 200) && raw.owner !== raw.session ? { owner: raw.owner } : {}),
        ...(text(raw.agentId, 80) ? { agentId: raw.agentId } : {}),
        ...(typeof raw.asked === "number" ? { asked: raw.asked } : {}),
        ...(typeof raw.stopAt === "number" ? { stopAt: raw.stopAt } : {}),
        ...(typeof raw.stopped === "number" ? { stopped: raw.stopped } : {}),
        ...(Array.isArray(raw.seen) ? { seen: (raw.seen as unknown[]).filter((id): id is string => text(id, 200)).slice(-SEEN_MAX) } : {}),
      });
    }
    for (const raw of Array.isArray(saved.stoppedJobs) ? saved.stoppedJobs as Record<string, unknown>[] : []) {
      if (!text(raw?.jobId, 80) || !text(raw.session, 200) || typeof raw.at !== "number" || now - raw.at > FINISHED_MAX_MS || this.stoppedJobs.size >= FINISHED_MAX) continue;
      this.stoppedJobs.set(raw.jobId, { session: raw.session, at: raw.at });
    }
    // Stops the mod has not taken yet, within their retention window.
    let restoredStops = 0;
    for (const raw of Array.isArray(saved.cancelled) ? saved.cancelled as Record<string, unknown>[] : []) {
      if (!text(raw?.session, 200) || !text(raw.jobId, 80) || typeof raw.at !== "number" || now - raw.at > this.opts.cancelRetentionMs || raw.at > now) continue;
      if (restoredStops++ >= MAX_SESSIONS) break;
      let map = this.cancelled.get(raw.session);
      if (!map) { map = new Map(); this.cancelled.set(raw.session, map); }
      map.set(raw.jobId, raw.at);
    }
    for (const raw of Array.isArray(saved.finished) ? saved.finished as Record<string, unknown>[] : []) {
      if (!text(raw?.jobId, 80) || !text(raw.session, 200) || !text(raw.agentId, 200) || !text(raw.description, MAX_DESCRIPTION_CHARS) || typeof raw.at !== "number" || now - raw.at > FINISHED_MAX_MS) continue;
      const seqs = Array.isArray(raw.seqs) ? (raw.seqs as unknown[]).filter((n): n is number => Number.isSafeInteger(n) && (n as number) > 0).slice(-FOLLOW_UP_SEQS) : [];
      this.noteFinished(raw.jobId, { session: raw.session, ...(text(raw.owner, 200) && raw.owner !== raw.session ? { owner: raw.owner } : {}), agentId: raw.agentId, description: raw.description, at: raw.at, ...(seqs.length ? { seqs } : {}) });
    }
    for (const raw of Array.isArray(saved.undelivered) ? saved.undelivered as Record<string, unknown>[] : []) {
      const outcome = raw?.outcome as Record<string, unknown> | undefined;
      if (!text(raw?.session, 200) || !text(raw.jobId, 80) || !text(raw.description, MAX_DESCRIPTION_CHARS) || typeof raw.at !== "number" || now - raw.at > UNDELIVERED_MAX_MS) continue;
      if (!outcome || typeof outcome.ok !== "boolean" || typeof outcome.status !== "string" || typeof outcome.text !== "string") continue;
      let map = this.undelivered.get(raw.session);
      if (!map) { map = new Map(); this.undelivered.set(raw.session, map); }
      map.set(raw.jobId, { jobId: raw.jobId, description: raw.description, outcome: outcome as WorkerOutcome, at: raw.at, ...(typeof raw.queued === "number" ? { queued: raw.queued } : {}), ...(typeof raw.submitted === "number" ? { submitted: raw.submitted } : {}), ...(raw.later === true ? { later: true as const } : {}) });
    }
    for (const raw of Array.isArray(saved.jobs) ? saved.jobs as Record<string, unknown>[] : []) {
      const offer = raw?.offer as WorkerJobOffer | undefined;
      if (!offer || !text(offer.jobId, 80) || !text(offer.session, 200) || !text(offer.description, MAX_DESCRIPTION_CHARS) || typeof offer.task !== "string") continue;
      if (raw.state !== "queued" && raw.state !== "running") continue;
      const owner = text(raw.owner, 200) ? raw.owner : offer.session;
      const signal = this.sessionSignal(owner);
      const { promise, resolve } = Promise.withResolvers<WorkerOutcome>();
      const entry: JobEntry = { offer, owner, startedAt: typeof raw.startedAt === "number" ? raw.startedAt : now, state: raw.state, signal, promise, resolve };
      if (typeof raw.agentId === "string") entry.agentId = raw.agentId;
      if (typeof raw.model === "string") entry.model = raw.model;
      if (typeof raw.interim === "string" && raw.interim.length <= MAX_RESULT_CHARS + 100) entry.interim = raw.interim;
      if (Number.isSafeInteger(raw.interimSeq) && (raw.interimSeq as number) > 0) entry.interimSeq = raw.interimSeq as number;
      const onAbort = (): void => {
        if (entry.state !== "queued" && entry.state !== "running") return;
        this.markCancelled(entry.offer.session, offer.jobId);
        this.settle(entry, "cancelled", { ok: false, status: "cancelled", text: "Worker cancelled." });
      };
      entry.onAbort = onAbort;
      signal.addEventListener("abort", onAbort, { once: true });
      this.jobs.set(offer.jobId, entry);
      if (entry.state === "running") {
        entry.progressAt = now;
        this.watchStall(entry);
      } else {
        // A job no mod claimed before the restart: the mod's next poll offers it again.
        entry.claimTimer = setTimeout(() => {
          if (entry.state !== "queued") return;
          this.settle(entry, "done", { ok: false, status: "failed", text: "ClaudeRipple mod did not start this worker." });
        }, this.opts.claimTimeoutMs + this.opts.noModGraceMs);
        entry.claimTimer.unref();
      }
    }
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

// ---- Workers started as Claude Code's own background agents (§4d-iii "Workers as Claude's agents") ----
//
// A plugin-spawned agent (`$.agent.spawn`, the mod path above) never wakes an idle session, and its report
// reaches the model only as the mod's framed message, which the Claude app shows as a big user bubble
// (owner, 2026-12-11). A background agent the MODEL starts with Claude Code's `Agent` tool wakes the idle
// session when it ends and its report reaches the model as a `<task-notification>` (measured 2026-12-11,
// Claude Code 2.1.341, isolated `claude -p`: a router-style response ending on two `Agent` tool_uses
// `toolu_agyw_…` with `run_in_background: true` launched both, Claude Code answered "Async agent launched
// successfully … agentId: <id> …" for each, and when both ended the idle session woke with one user
// message holding both notifications, each naming its `<task-id>` and `<tool-use-id>`). So where the request
// offers `Agent`, a main session's delegate call ends the response on real `Agent` tool_uses, one per job,
// as the images cards do; Claude Code's launch result is read for the agent id only (its text never reaches
// agy), and agy's waiting delegate call is answered in the router's words.

const LAUNCH_MARK = "agyw_";

/** The router's own tool_use ids for agy's workers started as Claude Code's background agents. */
export function launchToolId(): string {
  return `toolu_${LAUNCH_MARK}${crypto.randomBytes(12).toString("hex")}`;
}

export function isLaunchToolId(id: unknown): boolean {
  return typeof id === "string" && id.startsWith(`toolu_${LAUNCH_MARK}`);
}

/** Claude Code's tool that starts an agent. */
export const AGENT_TOOL = "Agent";

/** Claude Code's listing of the agent types its `Agent` tool takes (2.1.341: a `system` message of its own; earlier, the tool's description). */
const AGENT_TYPES = /Available agent types[^\n]*:\n((?:[ \t]*- [^\n]*\n?)+)/g;

type TextBlock = { type?: unknown; text?: unknown };

/**
 * The agent types the request's `Agent` tool takes, read from Claude Code's own listing ("Available agent
 * types for the Agent tool:", one `- <name>: <description>` line each) in its system prompt, its `system`
 * messages or the tool's description. Undefined when the request holds no listing: then no type can be
 * picked with certainty, and the mod path runs instead.
 */
export function agentTypes(json: { system?: unknown; messages?: unknown; tools?: unknown }): Set<string> | undefined {
  const texts: string[] = [];
  const collect = (content: unknown): void => {
    if (typeof content === "string") texts.push(content);
    else if (Array.isArray(content)) for (const block of content as TextBlock[]) if (block?.type === "text" && typeof block.text === "string") texts.push(block.text);
  };
  collect(json.system);
  if (Array.isArray(json.messages)) for (const message of json.messages as { role?: unknown; content?: unknown }[]) if (message?.role === "system") collect(message.content);
  if (Array.isArray(json.tools)) for (const tool of json.tools as { name?: unknown; description?: unknown }[]) if (tool?.name === AGENT_TOOL && typeof tool.description === "string") texts.push(tool.description);
  let found: Set<string> | undefined;
  for (const text of texts) {
    for (const match of text.matchAll(AGENT_TYPES)) {
      for (const line of match[1]!.split("\n")) {
        // A plugin's agent carries its plugin's name (`ripple:auto`): the name runs to the first ": ".
        const name = /^[ \t]*- (\S+?):(?:\s|$)/.exec(line)?.[1];
        if (name) (found ??= new Set()).add(name);
      }
    }
  }
  return found;
}

/**
 * The agent type for a job, as the mod's own bridge picks it (`resolveBridgeSubagentType`): `ripple:auto`
 * where the mod registered it (its routing on), else a worker named after the model asked for, else
 * `general-purpose`.
 */
export function launchSubagentType(spec: WorkerSpec, types: ReadonlySet<string>): string {
  if (types.has("ripple:auto")) return "ripple:auto";
  if (spec.model) {
    const wanted = spec.model.toLowerCase();
    for (const name of types) if (name.toLowerCase() === wanted) return name;
  }
  return "general-purpose";
}

/**
 * The agent's prompt, as the mod's own bridge writes it (`buildBridgePrompt`): the `[[ripple: …]]` marker on
 * its first line (the model asked for with its reason line, else the tier and domain), then the task. The
 * mod's `agent.spawn` hook routes it as it routes the main session's own `Agent` calls.
 */
export function launchPrompt(spec: WorkerSpec): string {
  const lines: string[] = [];
  if (spec.model) {
    lines.push(`[[ripple: ${spec.model}]]`);
    if (spec.modelReason) lines.push(`Model reason: ${spec.modelReason}`);
  } else {
    const domain = spec.domain && spec.domain !== "general" ? ` ${spec.domain}` : "";
    lines.push(`[[ripple: ${spec.tier ?? "standard"}${domain}]]`);
  }
  lines.push(spec.task);
  return lines.join("\n");
}

/** One job as an `Agent` call: its job id (the router's, as a bridged job's) and the call. */
export type LaunchCall = { id: string; jobId: string; spec: WorkerSpec; input: Record<string, unknown> };

export function launchCall(spec: WorkerSpec, types: ReadonlySet<string>): LaunchCall {
  return {
    id: launchToolId(),
    jobId: `wk_${crypto.randomBytes(8).toString("hex")}`,
    spec,
    input: { description: spec.description, prompt: launchPrompt(spec), subagent_type: launchSubagentType(spec, types), run_in_background: true },
  };
}

/** The agent id in Claude Code's launch result ("agentId: <id> (internal ID …)"); only the id is read. */
export function launchedAgentId(text: string): string | undefined {
  return /^agentId: ([A-Za-z0-9_-]{1,80})\b/m.exec(text)?.[1];
}

/**
 * What became of one job's `Agent` call; `unconfirmed`: Claude Code took a result for it that the request no
 * longer holds (a compaction summarised it away), so whether it started is unknown.
 */
export type LaunchOutcome = { jobId: string; description: string; state: "launched" | "failed" | "withdrawn" | "unconfirmed"; why?: string };

/** Claude Code's refusals of a call on the person's word (or a host's on their behalf). */
const LAUNCH_REFUSED = /doesn't want to proceed with this tool use|tool use was rejected|denied this from their phone|request expired before anyone answered|\[Request interrupted by user/i;
/** A permission rule's denial. */
const LAUNCH_DENIED = /Permission to use .* has been denied/i;
/** A hook's block. */
const LAUNCH_BLOCKED = /^(?:PreToolUse:\S+ hook |Hook \S+ )|\bblocked by (?:a )?hook\b/i;
/** The agent type it asked for is not one Claude Code has. */
const LAUNCH_NO_TYPE = /\bagent type\b[\s\S]*\bnot found\b/i;

/**
 * Why an `Agent` call failed, in the router's words only: a category the router chose from Claude Code's
 * result, never its text (red-team 2026-12-11: its first sentence was quoted to agy).
 */
export function launchFailure(text: string): string {
  const raw = text.replace(/<\/?tool_use_error>/g, "").trim();
  if (LAUNCH_REFUSED.test(raw)) return "the person did not allow it";
  if (LAUNCH_DENIED.test(raw)) return "a permission rule in the app does not allow it";
  if (LAUNCH_BLOCKED.test(raw)) return "a hook in the app blocked it";
  if (LAUNCH_NO_TYPE.test(raw)) return "the kind of worker it needs is not available in the app right now";
  return "the app reported an error";
}

/**
 * A delegate call of agy's handed to the running turn, to go out as `Agent` calls: `result` with Claude Code's
 * results (by call id), `withdraw` when the card was withdrawn (a Stop, a new message, no result in time).
 * Either settles `done` once; a result arriving after a withdrawal still books the agent ids.
 */
export type LaunchRequest = {
  readonly calls: readonly LaunchCall[];
  result(replies: ReadonlyMap<string, { text: string; isError: boolean }>): void;
  withdraw(): void;
  /**
   * The turn can no longer hand these calls to Claude Code (the request about to carry them is in plan mode or
   * offers no `Agent`): nothing went out, the bookings are dropped, and `done` settles undefined, so agy's
   * delegate call goes through the mod instead.
   */
  decline(): void;
  /** Choose a listed type and book each call only when the response can actually carry it. */
  prepare(): boolean;
  readonly done: Promise<LaunchOutcome[] | undefined>;
};

/** The first request may lack the type listing until Claude Code answers an earlier task card. */
export function launchRequest(bridge: WorkerBridge, session: string, specs: readonly WorkerSpec[], types: ReadonlySet<string> | undefined, currentTypes: () => ReadonlySet<string> | undefined): LaunchRequest {
  const calls = specs.map((spec) => launchCall(spec, types ?? new Set<string>()));
  let booked = false;
  const { promise, resolve } = Promise.withResolvers<LaunchOutcome[] | undefined>();
  let settled = false;
  return {
    calls,
    done: promise,
    prepare: () => {
      if (settled || booked) return false;
      const now = currentTypes();
      if (!now?.size) return false;
      // Never downgrade a previously selected type when it disappears while the call waits.
      if (!types) for (const call of calls) call.input.subagent_type = launchSubagentType(call.spec, now);
      if (calls.some((call) => call.input.subagent_type !== "general-purpose" && !now.has(String(call.input.subagent_type)))) return false;
      for (const call of calls) bridge.noteLaunch(session, call.id, call.jobId, call.spec.description);
      booked = true;
      return true;
    },
    decline: () => {
      if (settled) return;
      settled = true;
      if (booked) for (const call of calls) bridge.forgetLaunch(call.id);
      resolve(undefined);
    },
    result: (replies) => {
      const outcomes = calls.map((call): LaunchOutcome => {
        const reply = replies.get(call.id);
        const base = { jobId: call.jobId, description: call.spec.description };
        if (!reply) return { ...base, state: "withdrawn" };
        if (reply.isError) {
          bridge.forgetLaunch(call.id);
          return { ...base, state: "failed", why: launchFailure(reply.text) };
        }
        // A result with nothing in it: the one Claude Code took was summarised away by a compaction.
        if (!reply.text.trim()) return { ...base, state: "unconfirmed" };
        const agentId = launchedAgentId(reply.text);
        if (agentId) bridge.noteLaunchAgent(call.id, agentId);
        return { ...base, state: "launched" };
      });
      if (settled) return;
      settled = true;
      resolve(outcomes);
    },
    withdraw: () => {
      if (settled) return;
      settled = true;
      resolve(calls.map((call) => ({ jobId: call.jobId, description: call.spec.description, state: "withdrawn" })));
    },
  };
}

/** agy's delegate call's answer for a launch, in the router's words (never Claude Code's launch text). */
export function formatLaunch(outcomes: readonly LaunchOutcome[]): { text: string; isError: boolean } {
  const parts = outcomes.map((one) => {
    if (one.state === "launched") return `[${one.description}] (status: running | job_id: ${one.jobId})\nStarted in the background. Its report will come to you as a new message when it finishes.`;
    if (one.state === "failed") return `[${one.description}] (status: failed)\nThe app could not start this worker: ${one.why ?? "the app reported an error"}.`;
    if (one.state === "unconfirmed") return `[${one.description}] (status: unknown | job_id: ${one.jobId})\nThe app compacted the conversation before saying whether the worker started. If it did, its report comes to you as a message.`;
    return `[${one.description}] (status: unknown | job_id: ${one.jobId})\nThe person stopped this before the app said whether the worker started. If it did, its report comes to you as a message.`;
  });
  const launched = outcomes.some((one) => one.state === "launched");
  return { text: [...parts, ...(launched ? [RUNNING_NOTE] : [])].join("\n\n---\n\n"), isError: outcomes.every((one) => one.state === "failed") };
}

/**
 * What agy is told of one `stop_workers` id, in the router's words and no more than is true: "stopped" only for a
 * worker that is ended; a launched worker's stop is a request until the app confirms it, and one the session's mod
 * cannot end is said not to be stopped, its report still coming.
 */
export function formatStop(id: string, result: StopResult): string {
  switch (result.kind) {
    case "stopped": return `${id}: stopped. Its report will not come.`;
    case "requested": return result.named
      ? `${id}: stop requested; the app is ending this worker. Once it has, its report will not come. If the worker had already finished, its report still comes.`
      : `${id}: stop requested; the app has not yet said which agent runs this worker, so it is ended as soon as it does. Until then its report may still come.`;
    case "unsupported": return `${id}: not stopped. This Claude session's ClaudeRipple mod cannot stop it until the Claude session is restarted. The worker keeps running and its report will still come to you.`;
    case "unreachable": return `${id}: not stopped, and the stop could not be delivered. The Claude session that runs this worker's agent is not active now, and only it can end the agent. The worker keeps running and its report will still come to you.`;
    case "finished": return `${id}: already finished (${result.status}); nothing to stop.`;
    case "missing": return `${id}: not found (not a worker of this session, or too old).`;
  }
}

/** A worker of agy's started as a Claude Code agent, as a notification names it (its call id, or its agent id). */
export type LaunchedWorker = { jobId: string; description: string; /** agy stopped it (`stop_workers`, the mod confirmed) and this notification came after that: it is not told to agy. */ stopped?: true; /** The notification came to the session that launched the worker, whose agy a fork took over: it is kept for that agy (`launchedWorker`), not told in this session's turn. */ elsewhere?: true };

/**
 * What a notification says of itself to the lookup of its worker (`launchedWorker`): the call that started it, its agent, its key,
 * and, when it is a finished report, the report (`status` as Claude Code says it, `text` the agent's words).
 */
export type NoteIds = { toolUseId?: string | undefined; taskId?: string | undefined; noteId?: string | undefined; report?: { status: string; text: string } | undefined };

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
  "Workers run in the background. A delegate call waits briefly; a worker still going after that is returned with `status: running` and a `job_id`, and keeps running after your turn ends.",
  "When a worker finishes, its report comes to you as a new message. Do not wait for it: tell the person what is under way and end your turn, or go on with other work that does not need the report.",
  "Use `stop_workers` with their `job_id`s to stop workers you started when the person asks or their work is no longer needed; a stopped worker's report does not come.",
  "Provide a self-contained brief with exact file paths, goal, and verification criteria.",
  "Prefer `tier` (`light`, `standard`, `hard`, `max`) and optional `domain` (`general`, `ui`, `backend`, `review`) rather than naming a model. Default is `standard` — move up or down only when a condition below fits:",
  "- `light`: no judgment needed (lookups, log checks, applying finalized copy/translations, re-running tests/builds after fixes, mechanical bulk edits even across many files).",
  "- `standard` (default): defined implementation (even across many files), fixing bugs with known cause/location (including red-team fix rounds), refactors, multi-file research/summaries, fresh 2nd-round review verification. File count or brief warnings alone do not make a task `hard`.",
  "- `hard`: open-ended difficulty (debugging unknown root causes, loosely specified multi-module features, tricky state/concurrency/performance work, full 1st-round adversarial review).",
  "- `max`: highest difficulty, high stakes, or core design (security/auth/payment/data-migration changes, retrying a hard bug a prior worker failed to solve, cross-system root-cause puzzles, architecture/protocol design).",
  "Domain rules: use `ui` ONLY for visual design weighed by eye (`standard` = follow existing concept or simple visual tweak; `hard` = design from scratch or key screen/art; do not use `max` with `ui`, and do NOT use `ui` for UI bug/flicker fixes, safe-area/platform plumbing, wiring finished art, template filling, red-team fixes, or build/run/capture/QA). Use `backend` for server/API/DB work (still pick tier by difficulty, not `hard` by default). Use `review` for read-only adversarial review (`hard` for 1st round, `standard` for small changes or fresh 2nd-round verification).",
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
    tier: { type: "string", enum: [...WORKER_TIERS], description: "Task difficulty tier (default: standard). light = no-judgment lookups/copy-apply/re-verify/mechanical edits; standard = defined implementation, known-cause bug or red-team fixes, research, 2nd-round review; hard = unknown-cause debugging, open multi-module features, 1st-round red-team review; max = security/payment/migration, failed-hard retry debugging, cross-system root-cause puzzles, core architecture." },
    domain: { type: "string", enum: [...WORKER_DOMAINS], description: "Optional work domain. ui = visual design weighed by eye ONLY (standard = follow concept/simple tweak, hard = new design/key art; exclude UI bug fixes, wiring, red-team fixes, builds, QA); backend = server/API/DB (do not default to hard); review = read-only red-team review." },
    model: { type: "string", description: "Optional explicit worker model name, only when requested by the user or a written rule." },
    model_reason: { type: "string", description: "Required when `model` is set: `user \"<exact quote>\"` or `rule <path> — <summary>`." },
  },
  required: ["description", "task"],
} as const;

const WORKER_MCP_TOOLS = [
  {
    name: WORKER_TOOL_SINGLE,
    description: "Delegate one self-contained task to an auxiliary ClaudeRipple worker that runs in the background. Returns its report if it finishes within a short wait; otherwise its job_id, and the report comes to you as a message when it finishes. Use this, not a subagent of your own: it follows the worker rules the person set.",
    inputSchema: SINGLE_WORKER_SCHEMA,
  },
  {
    name: WORKER_TOOL_PARALLEL,
    description: "Run multiple independent tasks in parallel across ClaudeRipple workers in the background. Returns the reports of those that finish within a short wait; the others' job_ids, and each of their reports comes to you as a message when it finishes. Use this, not subagents of your own: it follows the worker rules the person set.",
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
    name: WORKER_TOOL_STOP,
    description: "Stop background workers you started, by job_id, when the person asks or their work is no longer needed. Answers at once, saying for each worker whether it was stopped, a stop was requested (the app ends it shortly), or it could not be stopped. A stopped worker's report does not come.",
    inputSchema: {
      type: "object",
      properties: {
        job_ids: {
          type: "array",
          minItems: 1,
          maxItems: MAX_PARALLEL_WORKERS,
          items: { type: "string" },
          description: "The job_ids of the workers to stop.",
        },
      },
      required: ["job_ids"],
    },
  },
] as const;
// `wait_workers` is no longer offered (2026-12-11): told it "may" end its turn, Gemini called it anyway and
// held the turn open for minutes (router.log 12-11 09:37:32 delegate_worker, 09:38:03 wait_workers). A
// session whose tool list predates that may still call it; it answers at once (`openWorkerMcp`).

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

/** What agy is told once some of its workers still run: they go on in the background, and it ends its turn. */
const RUNNING_NOTE = "These workers run in the background, and each report comes to you as a new message when it finishes. Tell the person what is under way and end your turn now, unless you have other work that does not need their reports.";

function formatWaitResults(results: readonly WorkerWaitResult[]): { text: string; isError: boolean } {
  const stillRunningIds = results.filter((r): r is Extract<WorkerWaitResult, { kind: "running" }> => r.kind === "running").map((r) => r.jobId);
  const parts = results.map((r) => {
    if (r.kind === "done") return formatOutcome(r.spec, r.outcome);
    if (r.kind === "running") {
      const secs = Math.max(1, Math.round(r.elapsedMs / 1000));
      return `[${r.spec.description}] (status: running | job_id: ${r.jobId} | elapsed: ${secs}s)\nStill running in the background. Its report will come to you as a new message when it finishes.`;
    }
    return `[${r.jobId}] (status: missing)\nNo active or uncollected worker found with this job_id in the current session.`;
  });
  const allFailed = stillRunningIds.length === 0 && results.every((r) => r.kind === "missing" || (r.kind === "done" && !r.outcome.ok));
  return { text: [...parts, ...(stillRunningIds.length ? [RUNNING_NOTE] : [])].join("\n\n---\n\n"), isError: allFailed };
}

export type WorkerMcpTurn = {
  signal: AbortSignal;
  onStep?: (line: string, step: string) => void;
  onDone?: () => void;
  /**
   * Start `specs` as Claude Code's own background agents (`Agent` calls the running turn hands Claude Code,
   * §4d-iii "Workers as Claude's agents"): their outcomes once Claude Code answered (or the card was
   * withdrawn). Undefined when this turn cannot (no `Agent` offered, plan mode, no prompt reading), or settled
   * undefined when declined as the calls were about to go out (`LaunchRequest.decline`): the job then goes
   * through the mod, as before.
   */
  launch?: (specs: readonly WorkerSpec[]) => Promise<LaunchOutcome[] | undefined> | undefined;
};

export type WorkerMcpHandle = {
  readonly config: AgyMcpServer;
  setTurn(turn: WorkerMcpTurn | undefined): void;
  /**
   * The agy session this server belongs to now continues another Claude Code session (a fork took it over):
   * workers agy starts, waits for and stops from here on are that session's. Workers already running keep
   * reporting to it through the bridge (`WorkerBridge.follow`).
   */
  retarget(session: string): void;
  /**
   * Whether a delegate call of agy's is open now (its short wait for a quick report). A worker that runs
   * on in the background is not one: it never holds agy's turn open (2026-12-11).
   */
  hasInflight(): boolean;
  /**
   * The person's message is on its way to agy: every wait agy is blocked in (the short waiting part of
   * `delegate_worker(s)`) returns now with its workers' state, told to answer the person first. The
   * workers are never touched. How many waits returned.
   */
  interruptWaits(): number;
  close(): void;
};

/**
 * Open a per-`AgySession` loopback HTTP MCP server advertising `delegate_worker` and
 * `delegate_workers` (`wait_workers`, no longer listed, still answers at once). Stays alive across warm turns on the same `AgySession`
 * and closes when the session closes or is killed. `nativeSubagents`: the process may start agy's
 * own subagents (no guard), which the instructions and tool descriptions then allow.
 */
export async function openWorkerMcp(options: { bridge: WorkerBridge; session: string; cwd?: string; waitMs?: number; delegateWaitMs?: number; nativeSubagents?: boolean }): Promise<WorkerMcpHandle> {
  const { bridge, cwd } = options;
  // The Claude Code session agy's workers belong to; `retarget` moves it when a fork takes the agy session over.
  let session = options.session;
  const instructions = workerMcpInstructions(options.nativeSubagents);
  const tools = workerMcpTools(options.nativeSubagents);
  const waitMs = options.waitMs ?? DEFAULT_MCP_WAIT_MS;
  // Delegating waits a short while only, for a quick worker's report: a longer one runs in the background.
  const delegateWaitMs = Math.min(waitMs, options.delegateWaitMs ?? DEFAULT_DELEGATE_WAIT_MS);
  const endpoint = `/${crypto.randomUUID()}`;
  let currentTurn: WorkerMcpTurn | undefined;
  let inflight = 0;
  /** The waits agy is blocked in now, each ended by the person's message (`interruptWaits`). */
  const waits = new Set<AbortController>();
  /**
   * Wait for `jobIds` as `bridge.waitFor` does, ended early by the person's message; then the result's
   * text and the finished jobs it tells (`done`), which are agy's only once that text was sent (`answer`).
   */
  const waitAnswer = async (jobIds: readonly string[], waitSignal: AbortSignal, ms = waitMs): Promise<{ text: string; isError: boolean; done: string[] }> => {
    const steered = new AbortController();
    waits.add(steered);
    try {
      const results = await bridge.waitFor(session, jobIds, ms, AbortSignal.any([waitSignal, steered.signal]));
      const answer = formatWaitResults(results);
      const done = results.filter((r) => r.kind === "done").map((r) => r.jobId);
      const running = results.filter((r) => r.kind === "running").map((r) => r.jobId);
      if (!steered.signal.aborted || !running.length) return { ...answer, done };
      return {
        text: `${answer.text}\n\n---\n\nThe person has sent you a message; it comes next. Answer it now.`,
        isError: false,
        done,
      };
    } finally {
      waits.delete(steered);
    }
  };
  /**
   * The reports a wait's answer told are agy's once it went out to a call still open in a turn still on;
   * otherwise (an Esc, agy's call or connection gone) they stay undelivered for a notification.
   */
  const handOver = (sent: boolean, waitSignal: AbortSignal, done: readonly string[]): void => {
    if (sent && !waitSignal.aborted && done.length) bridge.delivered(session, done);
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
      /** Whether the answer went out (agy's call was still open). */
      const send = (payload: Record<string, unknown>): boolean => {
        if (res.destroyed || res.writableEnded) return false;
        const body = JSON.stringify({ jsonrpc: "2.0", id, ...payload });
        res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) }).end(body);
        return true;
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

          if (name === WORKER_TOOL_STOP) {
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
              if (!jobIds.includes(id)) jobIds.push(id);
            }
            const lines = jobIds.map((id) => formatStop(id, bridge.stop(session, id)));
            send({ result: { content: [{ type: "text", text: lines.join("\n") }], isError: false } });
            return;
          }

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
            // No longer offered (2026-12-11): a session whose tool list predates that gets its workers' state at
            // once, and is told to end its turn. Nothing waits, so nothing holds agy's turn open.
            const release = bridge.hold(session, jobIds);
            try {
              const results = await bridge.waitFor(session, jobIds, 0);
              const answer = formatWaitResults(results);
              const done = results.filter((r) => r.kind === "done").map((r) => r.jobId);
              const text = results.some((r) => r.kind === "running") ? answer.text : `${answer.text}\n\n---\n\nWorkers run in the background and their reports come to you as messages; there is nothing to wait for.`;
              handOver(send({ result: { content: [{ type: "text", text }], isError: answer.isError } }), waitSignal, done);
            } finally {
              release();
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

          // A worker lives as long as its Claude Code session, as Claude's background agents do: agy's turn
          // may end while it runs, and its report then comes to agy as a message (`WorkerBridge.offer`).
          const jobSignal = bridge.sessionSignal(session);
          const label = specs.length === 1 ? `Worker: ${specs[0]!.description}` : `${specs.length} workers: ${specs.map((s) => s.description).join(", ")}`;
          const short = specs.length === 1 ? `Worker: ${specs[0]!.description.slice(0, 80)}` : `${specs.length} workers running`;
          // Where the turn can, the workers start as Claude Code's own background agents: the response ends on
          // their `Agent` calls, and agy's call is answered once Claude Code says they started. The mod never
          // sees these jobs, so none is started twice.
          // Declined as they were about to go out (the request then being answered could no longer carry them,
          // `LaunchRequest.decline`), they go through the mod after all.
          const launching = turn?.launch?.(specs);
          if (launching) {
            let outcomes: LaunchOutcome[] | undefined;
            inflight++;
            try {
              outcomes = await launching;
              if (outcomes) {
                const { text, isError } = formatLaunch(outcomes);
                send({ result: { content: [{ type: "text", text }], isError } });
              }
            } finally {
              inflight--;
            }
            if (outcomes) return;
          }
          inflight++;
          turn?.onStep?.(label, short);
          let release: (() => void) | undefined;
          try {
            const started = specs.map((spec) => bridge.start(session, spec, jobSignal));
            release = bridge.hold(session, started.map((s) => s.jobId));
            const { text, isError, done } = await waitAnswer(started.map((s) => s.jobId), waitSignal, delegateWaitMs);
            handOver(send({ result: { content: [{ type: "text", text }], isError } }), waitSignal, done);
          } finally {
            release?.();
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
    retarget(next) { session = next; },
    hasInflight() { return inflight > 0; },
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

const WORKER_TOOL_NAMES = new Set<string>([WORKER_TOOL_SINGLE, WORKER_TOOL_PARALLEL, WORKER_TOOL_WAIT, WORKER_TOOL_STOP]);

/** Whether an `agy` permission request is for ClaudeRipple's own worker MCP tool. */
export function isWorkerMcpPermission(request: RequestPermissionRequest): boolean {
  const raw = request.toolCall?.rawInput as Record<string, unknown> | undefined;
  if (raw && typeof raw === "object") {
    if (raw.ServerName === WORKER_MCP_NAME && typeof raw.ToolName === "string" && WORKER_TOOL_NAMES.has(raw.ToolName)) return true;
  }
  const title = request.toolCall?.title;
  return typeof title === "string" && title.startsWith("MCP Tool ") && WORKER_TOOL_NAMES.has(title.slice("MCP Tool ".length));
}
