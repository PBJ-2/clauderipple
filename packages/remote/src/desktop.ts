// Claude Code's top-level transcripts are a read-only source. Discovery is bounded;
// only opening a timeline scans the transcript, into the same capped event log as host sessions.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { deliveredFiles, EventLog, imageBlobId } from "./eventlog.ts";
import { creationDateToFileTime, parseFileTime, processCommands, processSnapshot, sameFileTime, type ProcessSnapshot } from "./processes.ts";
import { fileImages, messageContent, rememberScratchpad, scratchpadOf, sessionFileTool, unshownFiles, type ImageMediaType, type ImageSink } from "./images.ts";
import { narrationBody } from "./narration.ts";
import type { LiveFragment } from "./desktop-observation.ts";
import { artifactOf } from "./artifact.ts";
import { PERMISSION_MODES, type BackgroundTask, type Delivery, type EventBody, type Figures, type PermissionMode, type PlanStep, type SessionSummary, type ToolCall } from "./protocol.ts";
import { WRAP_TOOL, wrapUpFields, type WrapUpFields } from "./wrap-up.ts";
import { shownPlan, TaskPlan } from "./task-plan.ts";
import { BackgroundActivity, resumedAgentId } from "./background-activity.ts";
import { toolInput } from "./tool-details.ts";
import { genericBlocks, genericDiagnostic, genericRecord, genericShapeDiagnostic } from "./generic-items.ts";
import { deliveryRelationship, peerMessage, type SenderRecord } from "./delivery-origin.ts";
export { nextPlan } from "./task-plan.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WINDOW = 256 * 1024;
/** How long an assistant's final reply waits for its Stop hook summary before it is taken as the turn's end. */
const STOP_HOOK_GRACE_MS = 60_000;
/** background-activity.ts's id for the model's own ScheduleWakeup, of which one is pending at a time. */
const WAKEUP_ID = "dynamic-wakeup";const RECENT_MS = 14 * 24 * 60 * 60 * 1000;
/** How long a session the host was told of (DesktopSessions.rediscover) stays listed while the sidebar lags. */
const NAMED_MS = 10 * 60 * 1000;
/** How long a transcript found older than RECENT_MS is left alone before it is stat'ed again. */
const STALE_RECHECK_MS = 5 * 60 * 1000;
/**
 * Discovery runs every 30 s, but a CLI id the app names that no scan has seen yet (a new conversation, or the one a
 * /clear typed in the Code tab starts, whose id exists only once its first turn launches the CLI) is looked for at
 * once: experiment 1b found a cleared session missing from the list. The app's names are checked at most this often.
 */
const NAMED_CHECK_MS = 1_000;
/** An id the app names whose transcript a scan did not find yet is looked for again every NAMED_RESCAN_MS for this long. */
const NAMED_YOUNG_MS = 60_000;
const NAMED_RESCAN_MS = 2_000;
type RecordValue = Record<string, unknown>;
type Summarize = (tool: string, input: RecordValue, cwd: string) => string;
interface Source { file: string; size: number; mtime: number; unfinished: boolean; summary: SessionSummary; /** when the prompt that names `summary.permissionMode` was written */ modeAt?: number }
/** Where a snapshot import stopped in its transcript, and the conversion state needed to go on from there. */
interface ImportCursor {
  offset: number;
  ino: number;
  /** The bytes just before `offset`: a transcript rewritten in place no longer matches them. */
  edge: string;
  state: Map<string, SubagentState>;
  /** The log's clock: transcript time while lines are converted, the host's own afterwards. */
  clock: { at: number; importing: boolean };
  /** The line keys this import converts with, when not the session's shared ones (a tail preview's own, see `preview`). */
  keys?: MessageKeys;
}
/** `preview`: only the transcript's end was converted, while the whole of it is read in the background (`ImportJob`). */
interface Imported { size: number; mtime: number; log: EventLog; dir: string; children?: Map<string, SubagentState>; cursor?: ImportCursor; preview?: ImportJob }
/** An import in progress: the transcript is read up to `stat.size` from `scanner`'s place, into `log`. */
interface ImportRun { id: string; fd: number; stat: fs.Stats; source: Source; log: EventLog; dir: string; scanner: LineScanner; state: Map<string, SubagentState>; clock: ImportCursor["clock"]; keys: MessageKeys }
/** A whole-transcript import read in slices that yield to the event loop; `done` settles when it is in place or given up. */
interface ImportJob { run: ImportRun; finished: boolean; cancelled: boolean; done: Promise<void> }

/**
 * A transcript up to this size is converted at once when a phone opens it (about 50 ms at the measured ~14 ms/MB).
 * A bigger one held the host's loop for seconds (109 MB 1.5 s, 977 MB 4.7 s, 2026-12-18): it gets a preview of its
 * last PREVIEW_BYTES at once, and the whole of it is read in the background in slices of SLICE_MS.
 */
export const SYNC_IMPORT_MAX = 4 * 1024 * 1024;
const PREVIEW_BYTES = 1024 * 1024;
const SLICE_MS = 12;

const EDGE = 64;
/** The up-to-64 bytes of `fd` ending at `end`, as a string to compare later. */
function edgeBytes(fd: number, end: number): string {
  const from = Math.max(0, end - EDGE);
  const buffer = Buffer.alloc(end - from);
  const n = buffer.length ? fs.readSync(fd, buffer, 0, buffer.length, from) : 0;
  return buffer.toString("latin1", 0, n);
}
export interface DesktopProcess { /** The session's own main turn supersedes a lagging bridge status. */ modTurn?: "running" | "idle"; sessionId: string; pid: number; status: "busy" | "shell" | "idle" | "waiting"; bridgeSessionId?: string; /** The folder the app's worker runs in, as its registry records it. */ cwd?: string; /** A CLI running outside the Claude app, not one of the app's writers. */ external?: true; /** When this process started (epoch ms), as its registry records it. Work begun before it is not running in it. */ startedAt?: number; /** When the registry last changed `status` (epoch ms). */ statusAt?: number; /** The registry says busy, but the main turn ended after it said so: only background work runs. `status` reads idle then. */ backgroundOnly?: true; /** With backgroundOnly: when that main turn ended (epoch ms). */ turnEndedAt?: number }

/**
 * pid → the start time `ps` reported for it. A pid's start time never changes while it lives, and
 * a recycled pid gets a new registry procStart, so one synchronous `ps` per process is enough;
 * running it for every registry entry on every poll blocked the host (2026-10-12).
 */
const verifiedStarts = new Map<number, string>();

/**
 * Is this pid the process the registry recorded? On macOS the start time comes from `ps`.
 */
function darwinAlive(): (pid: number, procStart: unknown) => boolean {
  return (pid, procStart) => {
    try {
      process.kill(pid, 0);
      if (typeof procStart === "string" && verifiedStarts.get(pid) !== procStart) {
        const started = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, stdio: ["ignore", "pipe", "ignore"] }).trim();
        if (started !== procStart) return false;
        verifiedStarts.set(pid, started);
      }
      return true;
    } catch { return false; } // Dead or recycled process, not a live desktop writer.
  };
}

/**
 * Is this pid the process the registry recorded? Windows has no `ps -o lstart=`: the registry's
 * procStart is a FILETIME (100 ns ticks since 1601) and the OS reports the same instant as a
 * CreationDate. A pid alone proves nothing there — Windows recycles pids — so the start times
 * are compared (issue #70).
 */
function windowsAlive(processes: ProcessSnapshot): (pid: number, procStart: unknown) => boolean {
  const running = new Set<number>();
  const starts = new Map<number, bigint>();
  for (const p of processes.current()) {
    running.add(p.pid);
    const start = typeof p.started === "string" ? creationDateToFileTime(p.started) : null;
    if (start !== null) starts.set(p.pid, start);
  }
  return (pid, procStart) => {
    if (!running.has(pid)) return false;
    const started = starts.get(pid);
    const recorded = parseFileTime(procStart);
    if (started === undefined || recorded === null) return true; // Nothing to compare: the pid runs.
    return sameFileTime(started, recorded);
  };
}

/** The registry entrypoints of a Claude Code CLI a person runs outside the Claude app (a terminal, Paseo). */
const EXTERNAL_ENTRYPOINTS = ["cli", "sdk-cli"];
/** The Claude app's own writers and the CLIs running outside it, split from one registry read. */
interface Registry { app: Map<string, DesktopProcess>; external: Map<string, DesktopProcess> }
let snapshot: { dir: string; platform: string; at: number; result: Registry } | null = null;

/**
 * Registry identity is authoritative; ps flags remain a legacy fallback only. Cached for 1 s.
 * The Windows snapshot behind it is read in the background, so this never waits for PowerShell
 * more than once (see ProcessSnapshot).
 */
function readRegistry(dir: string, maxAgeMs: number, platform: string, processes: ProcessSnapshot): Registry {
  const result: Registry = { app: new Map(), external: new Map() };
  if (platform !== "darwin" && platform !== "win32") return result;
  const now = Date.now();
  if (snapshot && snapshot.dir === dir && snapshot.platform === platform && now - snapshot.at < maxAgeMs) return snapshot.result;
  snapshot = { dir, platform, at: now, result };
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (error) { if (missing(error)) return result; throw error; }
  const candidates: { pid: number; procStart: unknown; entry: DesktopProcess }[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^\d+\.json$/.test(entry.name)) continue;
    const pid = Number(entry.name.slice(0, -5));
    let value: RecordValue | null;
    try { value = record(fs.readFileSync(path.join(dir, entry.name), "utf8")); }
    catch (error) { if (missing(error)) continue; throw error; }
    if (!value || typeof value.sessionId !== "string" || !UUID.test(value.sessionId) || pid <= 1 || (value.pid !== undefined && value.pid !== pid)) continue;
    const external = EXTERNAL_ENTRYPOINTS.includes(str(value.entrypoint)) && (value.kind === undefined || value.kind === "interactive");
    if (value.entrypoint !== "claude-desktop" && !external) continue;
    if (!["busy", "shell", "idle", "waiting"].includes(str(value.status))) continue;
    const status = value.status as DesktopProcess["status"];
    candidates.push({ pid, procStart: value.procStart, entry: { sessionId: value.sessionId, pid, status, ...(external ? { external: true as const } : {}), ...(typeof value.bridgeSessionId === "string" ? { bridgeSessionId: value.bridgeSessionId } : {}), ...(typeof value.cwd === "string" && value.cwd ? { cwd: value.cwd } : {}), ...(typeof value.startedAt === "number" && Number.isFinite(value.startedAt) && value.startedAt > 0 ? { startedAt: value.startedAt } : {}), ...(typeof value.statusUpdatedAt === "number" && Number.isFinite(value.statusUpdatedAt) && value.statusUpdatedAt > 0 ? { statusAt: value.statusUpdatedAt } : {}) } });
  }
  if (!candidates.length) return result;
  const alive = platform === "win32" ? windowsAlive(processes) : darwinAlive();
  for (const candidate of candidates) {
    if (!alive(candidate.pid, candidate.procStart)) continue;
    (candidate.entry.external ? result.external : result.app).set(candidate.entry.sessionId, candidate.entry);
  }
  return result;
}

/** A summary marked read-only while a CLI outside the app holds its session, and replyable once none does. */
function ownedBy(summary: SessionSummary, owner: DesktopProcess | undefined): SessionSummary {
  const { ownedExternally: _released, ...held } = summary;
  return { ...held, readOnly: !!owner, ...(owner ? { ownedExternally: true as const } : {}) };
}

/** The Claude app's own live writers, by session id. */
export function liveDesktopProcesses(dir: string, maxAgeMs = 1000, platform = process.platform, processes: ProcessSnapshot = processSnapshot): Map<string, DesktopProcess> {
  return readRegistry(dir, maxAgeMs, platform, processes).app;
}

/**
 * The Claude Code CLIs alive right now outside the Claude app (a terminal, Paseo), by session id. They
 * hold their conversation: the host lists them but never resumes one a second time (issue #171).
 */
export function liveExternalProcesses(dir: string, maxAgeMs = 1000, platform = process.platform, processes: ProcessSnapshot = processSnapshot): Map<string, DesktopProcess> {
  return readRegistry(dir, maxAgeMs, platform, processes).external;
}
export interface DesktopOptions {
  projects?: string;
  now?: () => number;
  summarize: Summarize;
  excluded: () => Set<string>;
  processes?: () => string;
  registry?: () => Map<string, DesktopProcess>;
  /** The CLIs alive outside the Claude app (liveExternalProcesses); injected by tests. */
  externalRegistry?: () => Map<string, DesktopProcess>;
  sidebarIds?: () => Set<string>;
  /** The latest figures the host read for a session. A snapshot is rebuilt from the transcript
   * whenever it grows, so the figures are put back at the end of every rebuild. */
  figures?: (id: string) => Figures | undefined;
  /** The events the host holds for a session beyond its transcript (a held approval's card and its
   * decision): a snapshot is rebuilt from the transcript, so these are put back at the end of every rebuild. */
  held?: (id: string) => EventBody[];
  /** The phone's id for a user line the app's mod typed in (by the line's uuid and text), so the
   * phone can tell its own message when it comes back in a rebuilt snapshot. */
  userId?: (id: string, uuid: string, text: string) => string | undefined;
  /** What the person sent when a user line is a message the mod ran with its photos as files named in the text:
   * the text without those lines, and the photos. The phone shows the photos, not the path lines. */
  userPhotos?: (id: string, text: string) => { text: string; photos: { data: string; mediaType: ImageMediaType }[] } | undefined;
  /** The app's session records, for a message another session delivered (delivery-origin.ts): the receiving session's
   * app id by its CLI id, a sender's record by its app id, and the sender's session id as the host lists it. Without
   * them a named sender stays `peer`. */
  appRecords?: { appIdFor: (cliId: string) => string | undefined; senderFor: (appId: string) => SenderRecord | undefined; publicIdFor: (appId: string) => string | undefined };
  /** A big transcript's background import took its preview's place (a new epoch), or left it to be rebuilt. */
  onImported?: (id: string) => void;
  log?: (line: string) => void;
}

/** How long a delivered message whose sender's records were not readable yet is looked at again, and how many per log. */
const DELIVERY_RECHECK_MS = 10 * 60 * 1000;
const DELIVERY_PENDING_MAX = 32;
type UserBody = Extract<EventBody, { kind: "user" }>;
/** Delivered messages of one log whose relationship may still change, by clientMsgId: the body as appended, and since when. */
type PendingDeliveries = Map<string, { body: UserBody; since: number }>;
const sameDelivery = (a: Delivery | undefined, b: Delivery | undefined): boolean =>
  a?.relationship === b?.relationship && a?.senderPublicId === b?.senderPublicId;

/** The ids a process listing names through session flags, tokenized once per listing: the host asks
 * about every session against the same snapshot, and a listing is hundreds of KB. */
let flagged: { output: string; ids: Set<string> } | null = null;
function sessionFlagIds(output: string): Set<string> {
  if (flagged?.output === output) return flagged.ids;
  const ids = new Set<string>();
  for (const line of output.split("\n")) {
    const args = line.trim().split(/\s+/).map(arg => arg.replace(/^"|"$/g, ""));
    args.forEach((arg, i) => {
      if (arg.startsWith("--resume=")) ids.add(arg.slice("--resume=".length));
      else if (arg.startsWith("--session-id=")) ids.add(arg.slice("--session-id=".length));
      else if ((arg === "--session-id" || arg === "--resume") && args[i + 1] !== undefined) ids.add(args[i + 1]!);
    });
  }
  flagged = { output, ids };
  return ids;
}

/** Match session flags, not UUIDs appearing in a prompt or another flag's value. */
export function processHasSession(output: string, id: string): boolean {
  if (!UUID.test(id)) return false;
  return sessionFlagIds(output).has(id);
}

function object(value: unknown): RecordValue | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : null;
}
const str = (value: unknown): string => typeof value === "string" ? value : "";
/** A transcript's top-level permissionMode, only when it names a mode the host knows. */
const permissionMode = (value: unknown): PermissionMode | null =>
  typeof value === "string" && (PERMISSION_MODES as readonly string[]).includes(value) ? value as PermissionMode : null;
function record(line: string): RecordValue | null {
  try { return object(JSON.parse(line)); } catch { return null; } // Untrusted JSONL boundary.
}
function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap(value => {
    const block = object(value);
    return block?.type === "text" ? [str(block.text)] : block?.type === "image" ? ["[image]"] : [];
  }).join("\n\n");
}
/** The Claude app puts its own context (a side session's report, a hook's note) in system-reminder
 * blocks ahead of the person's words in the same message (2026-12-01: a reply to a closing box,
 * "사다리 고쳤어", came after a side session's report and was dropped with it). The words after are theirs. */
const LEADING_REMINDER = /^\s*<system-reminder>[\s\S]*?<\/system-reminder>\s*/;
function withoutLeadingReminders(body: string): string {
  let rest = body;
  while (LEADING_REMINDER.test(rest)) rest = rest.replace(LEADING_REMINDER, "");
  return rest.trim();
}
/** The message's content with those leading reminders taken off, as the person's bubble shows it. */
function humanContent(content: unknown): unknown {
  if (typeof content === "string") return withoutLeadingReminders(content);
  if (!Array.isArray(content)) return content;
  const blocks = [...content];
  while (blocks.length) {
    const block = object(blocks[0]);
    if (block?.type !== "text") break;
    const rest = withoutLeadingReminders(str(block.text));
    if (rest) { blocks[0] = { ...block, text: rest }; break; }
    blocks.shift();
  }
  return blocks;
}
function prompt(r: RecordValue): string {
  if (r.type !== "user" || r.isSidechain === true || r.isMeta === true) return "";
  // The summary compaction writes is a user line the app hides (isCompactSummary, isVisibleInTranscriptOnly;
  // seen 2026-11-19): it is neither the person's words nor the start of a turn.
  if (r.isCompactSummary === true || r.isVisibleInTranscriptOnly === true) return "";
  const message = object(r.message);
  const body = withoutLeadingReminders(text(message?.content).trim());
  // CLI-generated command/context messages are not the person's first prompt.
  return /^(<local-command-|<command-name>|<system-reminder>|\[Request interrupted)/.test(body) ? "" : body;
}
/** A message the person themselves typed: a tool result, a task notification and the CLI's own
 * housekeeping lines are not one, so they cannot close a turn's question or its recap. */
function humanPrompt(r: RecordValue): string {
  const body = prompt(r);
  return body && !/^<task-notification>/.test(body) ? body : "";
}
function title(value: string): string { return value.trim().replace(/\s+/g, " ").slice(0, 160); }
/** The text of a user line that may be the engine's interruption marker: a content array of exactly one
 * text block, as every top-level and worker marker is written (170 top-level ones read 2026-12-01), or a
 * plain string. Anything else (a tool result, a message with more blocks) is not a marker. */
function markerText(content: unknown): string {
  if (typeof content === "string") return content;
  return Array.isArray(content) && content.length === 1 && object(content[0])?.type === "text" ? str(object(content[0])?.text) : "";
}
/** The person stopped the main turn (Esc or the stop button). */
const interrupted = (r: RecordValue): boolean => r.type === "user" && /^\[Request interrupted/.test(markerText(object(r.message)?.content));

/** A subagent's running state while its parent transcript is converted; `input` lets a terminal
 * event re-resolve its model once its own transcript has written one. */
export interface SubagentState { description: string; model: string | null; steps: number; bytes: number; input: RecordValue; taskId?: string; /** started in the background: the call asked for it, or its launch result said it was async */ background?: boolean; /** when a SendMessage resumed it: a stop the worker's transcript shows from before this is the earlier run's */ resumedAt?: number }
/** Workers a notification has ended, by call id and by task id, for the notifications that repeat
 * (keyed by the scan's state map, which lives as long as the scan or the live tail does). */
type EndedWorker = SubagentState & { toolUseId: string };
const endedWorkers = new WeakMap<Map<string, SubagentState>, Map<string, EndedWorker>>();
/** Workers that finished at their own tool result (no notification), by agent id, so a SendMessage can resume one. */
const finishedWorkers = new WeakMap<Map<string, SubagentState>, Map<string, EndedWorker>>();
/** A worker's terminal state from its own transcript counts only if the transcript was written after
 * the resume that started this run: until then its last record is the earlier run's final answer. */
/** A worker leaves the running state: kept by agent id (its task id, or the id its sync result gave) in
 * case a SendMessage wakes it again. */
function retireWorker(state: Map<string, SubagentState> | undefined, toolUseId: string, agentId?: string): void {
  const gone = state?.get(toolUseId);
  if (!state || !gone) return;
  const id = agentId || gone.taskId;
  if (id) {
    const kept = finishedWorkers.get(state) ?? new Map<string, EndedWorker>();
    kept.set(id, { ...gone, taskId: id, toolUseId });
    finishedWorkers.set(state, kept);
  }
  state.delete(toolUseId);
}
function settledTerminal<T extends { terminal: AgentTerminal; lastAt?: number | null }>(running: SubagentState, info: T): AgentTerminal {
  if (!info.terminal || running.resumedAt === undefined) return info.terminal;
  return (info.lastAt ?? 0) > running.resumedAt ? info.terminal : null;
}
/** How to convert one transcript. Omitting it is the top-level session: sidechain records are skipped
 * and no subagent events are produced. The sub pass reads a subagent's own transcript instead. */
export interface SubagentContext {
  /** Read sidechain records (a subagent's own transcript) rather than skipping them. */
  allowSidechain?: boolean;
  /** toolUseId → what is known about it; kept across a scan, and across polls for a live tail. */
  state?: Map<string, SubagentState>;
  /** What a subagent's own transcript reports: the model that answered, its steps, its description
   * (meta.json), and its confirmed terminal state, if any. */
  resolve?: (toolUseId: string, input: RecordValue) => { model: string | null; effort?: string; steps: number; description: string; terminal: AgentTerminal; bytes?: number; /** when its transcript's last record was written */ lastAt?: number | null };
  /** Gives a text line the key its words streamed under (MessageKeys); without it a line keeps its uuid. */
  keys?: MessageKeys;
}

/** The key a Claude app turn's text block streams under before its transcript line exists: the
 * message's id and the block's index in it (`content_block_start.index`). */
export const streamKey = (message: string, index: number): string => `${message}:${index}`;

/**
 * The key a text line's row takes, so its transcript line replaces the row its words streamed into
 * (sessions.ts `DesktopStream`, measured 2026-12-01). Remote Control streams a turn's text as it is
 * written, while the Claude app writes the message's lines only once the whole message has ended
 * (a thinking line reached the file 23 s after its block closed, behind a long tool input). Every
 * line holds exactly one content block, in the message's block order (495 and 1,008 lines checked), so
 * a line's place among its message's lines is the block's stream index. The stream also names the
 * line's uuid when the block closes (its durable `assistant` event); that pairing is kept as an alias
 * and wins, so a block the transcript left out cannot shift the key. Both maps are bounded: a
 * message's lines are written together, long before 512 others follow.
 */
export class MessageKeys {
  private lines = new Map<string, string[]>();
  private aliases = new Map<string, string>();
  // turn.step has no API message id. Join the first prefix to the next matching main-loop line, in
  // block order, then pin the UUID permanently like an RC alias. Keep bounded prefixes, not replies.
  private live = new Map<string, { key: string; rcKey?: string; index: number; kind: string; prefix: string; length: number; startedAt: number; done: boolean }>();
  private recent = new Map<string, { kind: string; prefix: string; at: number; taken: boolean }>();

  fragment(fragment: LiveFragment, producer: string, rc?: { key: string; text: string; sent: number; kind: string }): { key: string; text: string } | undefined {
    const { kind, index, offset, text, startedAt } = fragment;
    const token = `mod:${producer}:${fragment.turnId}:${fragment.step}:${index}`;
    let block = this.live.get(token);
    if (!block) {
      if (offset !== 0) return;
      const prefix = text.slice(0, 256);
      const final = [...this.recent.entries()].find(([key, row]) => !row.taken && row.at >= startedAt && row.kind === kind &&
        key.endsWith(`:${index}`) && row.prefix.startsWith(prefix));
      if (final) final[1].taken = true;
      // Never inherit the preceding step's RC block just because both answers start the same way.
      const shared = rc?.kind === kind && rc.sent > 0 && !this.recent.has(rc.key) &&
        ![...this.live.values()].some(other => other.rcKey === rc.key) && (text.startsWith(rc.text) || rc.text.startsWith(text));
      block = { key: shared ? rc.key : token, ...(shared ? { rcKey: rc.key } : {}), index, kind,
        prefix: shared && rc.sent > text.length ? rc.text.slice(0, Math.min(rc.sent, 256)) : prefix,
        length: shared ? rc.sent : 0, startedAt, done: !!final };
      this.live.set(token, block);
      if (this.live.size > 64) this.live.delete(this.live.keys().next().value!);
    }
    if (block.done || block.kind !== kind || offset > block.length || offset + text.length <= block.length) return;
    const added = text.slice(block.length - offset);
    block.length = offset + text.length;
    if (block.prefix.length < 256 && offset <= block.prefix.length) block.prefix = (block.prefix.slice(0, offset) + text).slice(0, 256);
    return { key: block.key, text: added };
  }

  /** Bind an RC block only once. Either transport may get ahead or drop a push, so let the longer
   * contiguous prefix win. A completed block suppresses only replays of its exact API key. */
  fromRC(index: number, kind: string, text: string, key: string): { key: string; text: string } | undefined {
    if (this.recent.has(key)) return { key, text: "" };
    const prefix = text.slice(0, 256);
    const block = [...this.live.values()].find(b => b.rcKey === key) ?? [...this.live.values()].find(b =>
      !b.done && !b.rcKey && b.index === index && b.kind === kind && (prefix.startsWith(b.prefix) || b.prefix.startsWith(prefix)));
    if (!block) return;
    block.rcKey = key;
    const added = block.done ? "" : text.slice(block.length);
    if (added) { block.length = text.length; block.prefix = prefix; }
    return { key: block.key, text: added };
  }

  /** The request behind RC block `key` was given up: nothing may join its row again, so a later mod fragment or line
   * of that block cannot revive the words the abandonment just emptied. */
  retire(key: string): void {
    for (const block of this.live.values()) if (block.rcKey === key) block.done = true;
  }

  final(message: string, uuid: string, kind: string, text: string, at: number | null): void {
    if (!text) return;
    const prefix = text.slice(0, 256);
    const key = this.key(message, uuid);
    if (key.startsWith("mod:")) return; // a rewrite of a line already pinned to the mod
    const match = [...this.live.values()].find(block => !block.done && block.kind === kind &&
      (block.rcKey ? block.rcKey === key : key.endsWith(`:${block.index}`) && (at === null || at >= block.startedAt) && prefix.startsWith(block.prefix)));
    if (match) { match.done = true; match.rcKey = key; this.alias(uuid, match.key); }
    this.recent.set(key, { kind, prefix, at: at ?? Date.now(), taken: !!match });
    if (this.recent.size > 32) this.recent.delete(this.recent.keys().next().value!);
  }

  /** Record `uuid` as the next line of `message` (a line seen again keeps its place). */
  note(message: string, uuid: string): void {
    let list = this.lines.get(message);
    if (!list) {
      list = [];
      this.lines.set(message, list);
      if (this.lines.size > 512) this.lines.delete(this.lines.keys().next().value!);
    }
    if (!list.includes(uuid)) list.push(uuid);
  }
  /** The stream named the key of the block line `uuid` holds. */
  alias(uuid: string, key: string): void {
    if (this.aliases.get(uuid)?.startsWith("mod:")) return;
    this.aliases.set(uuid, key);
    if (this.aliases.size > 512) this.aliases.delete(this.aliases.keys().next().value!);
  }
  key(message: string, uuid: string): string {
    return this.aliases.get(uuid) ?? streamKey(message, Math.max(0, this.lines.get(message)?.indexOf(uuid) ?? 0));
  }
}

/**
 * What one transcript record contributes to its events, for recognising a re-appended copy
 * (#126, 2026-11-05).
 * When Remote Control reconnects, Claude Code writes the earlier conversation into the transcript
 * again, under the same uuids; those copies can differ in bookkeeping the app rewrites (cwd, slug,
 * gitBranch, promptId, toolUseResult), so only the parts the conversion below reads are compared.
 * A line whose content genuinely changes under the same uuid (a streaming rewrite) hashes
 * differently and is emitted as before. FNV-1a: collisions only matter between two records that
 * already share a uuid, which is rare enough for a 32-bit value.
 */
function lineFingerprint(r: RecordValue): number {
  const message = object(r.message);
  const attachment = r.type === "attachment" ? object(r.attachment) : null;
  const identity = JSON.stringify([
    r.type, r.isSidechain === true, str(r.sessionId),
    message ? [message.id, message.model, message.stop_reason, message.content] : null,
    attachment?.type === "queued_command" ? str(attachment.prompt) : null,
    r.subtype ?? null,
    typeof r.durationMs === "number" ? r.durationMs : null,
    typeof r.duration_ms === "number" ? r.duration_ms : null,
    r.is_error === true,
    typeof r.result === "string" ? r.result : null,
    typeof r.num_turns === "number" ? r.num_turns : null,
    // A record's own top-level words (a `system` line drawn as a generic item): only when it has them, so every
    // other line keeps the fingerprint the log already holds for it. The level is only whether it is there (it decides
    // whether the words are drawn, generic-items.ts), not its value: a rewrite that changes the level alone draws the
    // same notice, and would be a second one to an app that keys its rows by seq.
    ...(typeof r.content === "string" || typeof r.level === "string" ? [typeof r.content === "string" ? r.content : null, typeof r.level === "string"] : []),
  ]);
  let hash = 0x811c9dc5;
  for (let i = 0; i < identity.length; i++) hash = Math.imul(hash ^ identity.charCodeAt(i), 0x01000193);
  return hash >>> 0;
}

/**
 * Recognises a copy inside one whole-transcript scan (#126, 2026-11-05). A Remote Control reconnect
 * re-appends earlier lines under their old uuids, and a scan that rebuilds state rather than
 * emitting (the tail's restart seed, the background-task scanner) has no event log to ask, so it
 * asks itself: a uuid already seen earlier in this file with the same fingerprint is a copy and is
 * skipped entirely. A changed line under that uuid is still processed, and a line without a uuid is
 * never a copy. The map grows with the file being scanned, which a whole-file scan already costs.
 */
class LineCopies {
  private versions = new Map<string, Set<number>>();
  copy(line: string): boolean { return this.copyOf(record(line)); }
  copyOf(r: RecordValue | null): boolean {
    const src = str(r?.uuid);
    if (!r || src === "") return false;
    const hash = lineFingerprint(r);
    const seen = this.versions.get(src);
    if (seen?.has(hash)) return true;
    if (seen) seen.add(hash); else this.versions.set(src, new Set([hash]));
    return false;
  }
  /** Whether a line repeats one already recorded, without recording it: a live tail may read the
   * same bytes again when its offset was not saved, and must then emit them, not skip them. */
  recorded(line: string): boolean {
    const r = record(line);
    const src = str(r?.uuid);
    return !!r && src !== "" && (this.versions.get(src)?.has(lineFingerprint(r)) ?? false);
  }
}

type Converted = { at: number | null; bodies: EventBody[]; src?: string; srcHash?: number };

/** Known private and bookkeeping records never become events; a record of a kind the host does not know becomes a
 * `generic_item` (generic-items.ts), and a known one whose shape breaks the conversion becomes a diagnostic item
 * rather than an exception that stops the rest of the transcript. `seen` asks the log whether a transcript line was
 * emitted already: such a copy is skipped before anything is converted, so it changes no state, emits no events and
 * writes no blobs. A user line another session delivered carries `delivery` with a provisional relationship
 * (DesktopSessions settles it against the app's records). */
export function transcriptEvents(line: string, cwd: string, summarize: Summarize, sink?: ImageSink, subs?: SubagentContext, seen?: (src: string, hash: number) => boolean): Converted {
  try { return convertLine(line, cwd, summarize, sink, subs, seen); }
  catch (error) {
    const r = record(line);
    // A meta line is never drawn (but for another session's message, which is one), so neither is a note that it
    // could not be read.
    if (!r || (r.isSidechain === true && !subs?.allowSidechain) || r.isMeta === true && object(r.origin)?.kind !== "peer") return { at: null, bodies: [] };
    const time = typeof r.timestamp === "string" ? Date.parse(r.timestamp) : NaN;
    const src = str(r.uuid);
    const srcHash = src ? lineFingerprint(r) : 0;
    const diagnostic: EventBody = { ...genericDiagnostic(r, error), ...(src ? { src, srcHash } : {}) };
    return { at: Number.isFinite(time) ? time : null, bodies: [diagnostic], ...(src ? { src, srcHash } : {}) };
  }
}

function convertLine(line: string, cwd: string, summarize: Summarize, sink?: ImageSink, subs?: SubagentContext, seen?: (src: string, hash: number) => boolean): Converted {
  const r = record(line);
  const bodies: EventBody[] = [];
  if (!r) return { at: null, bodies };
  // The scratchpad the CLI recorded for this session (its `environment` attachment), noted before any
  // skip below: a re-read after a restart must learn it again even when the line was emitted before.
  const attached = r.type === "attachment" ? object(r.attachment) : null;
  if (attached?.type === "environment" && str(r.sessionId)) rememberScratchpad(str(r.sessionId), object(attached.snapshot)?.scratchpadDirectory);
  // The session's own temp folder (pasted images) is derived from its id, its scratchpad read from its
  // transcript (images.ts); never from a path a tool call names.
  const scratchpad = scratchpadOf(str(r.sessionId));
  const scope = { cwd, sessionId: str(r.sessionId), ...(scratchpad ? { scratchpad } : {}) };
  const sidechain = r.isSidechain === true;
  if (sidechain && !subs?.allowSidechain) return { at: null, bodies };
  const state = subs?.state;
  const resolve = subs?.resolve;
  const time = typeof r.timestamp === "string" ? Date.parse(r.timestamp) : NaN;
  const at = Number.isFinite(time) ? time : null;
  // The line's uuid is the identity a re-append repeats; records without one keep today's behaviour.
  const src = str(r.uuid);
  const srcHash = src ? lineFingerprint(r) : 0;
  // A line's place in its message counts lines the log already holds too, or a later line's key would shift.
  const messageId = r.type === "assistant" ? str(object(r.message)?.id) : "";
  if (subs?.keys && messageId && src && !sidechain) subs.keys.note(messageId, src);
  // A copy Remote Control re-appends after a reconnect is skipped before conversion, so it changes
  // no state: re-running it would replace a running worker's entry with a fresh one and lose the
  // `taskId` its result carried, leaving its completion unrecognised, and a finished worker's line
  // could then emit a second terminal event (#126, 2026-11-05).
  if (src !== "" && seen?.(src, srcHash) === true) return { at: null, bodies: [] };
  const message = object(r.message);
  // A notification that arrives mid-turn is queued, not written as a user line (BackgroundTasks.accept).
  const queued = r.type === "attachment" && object(r.attachment)?.type === "queued_command" ? str(object(r.attachment)?.prompt) : "";
  // A message another Claude app session sent (the engine's structured origin, never the words): the sender's words,
  // not the engine's wrapper around them with its instructions to the model. The line is meta, so it was dropped before.
  const peer = r.type === "user" ? peerMessage(r.origin, text(message?.content)) : queued ? peerMessage(object(r.attachment)?.origin, queued) : null;
  if (peer) {
    if (peer.body) {
      const delivery: Delivery = { kind: "peer", ...(peer.senderAppId ? { senderAppId: peer.senderAppId } : {}), ...(peer.title ? { title: peer.title } : {}), relationship: peer.senderAppId ? "peer" : "unknown" };
      // Plain text only: the sender's words never resolve an image reference or a file path, which would read them
      // against this session's folder and could show a file of this computer the sender only named.
      bodies.push({ kind: "user", text: peer.body, images: [], files: [], clientMsgId: src, delivery });
    }
  } else if (r.type === "user" || queued) {
    const content = text(message?.content).trim();
    // A worker's own compaction writes its summary as a user line the app hides, as at the top level
    // (isCompactSummary, isVisibleInTranscriptOnly; 15 in 536 worker transcripts, 2026-12-01).
    const hidden = sidechain && (r.isCompactSummary === true || r.isVisibleInTranscriptOnly === true);
    const p = queued || (content.startsWith("<task-notification>") || sidechain ? hidden ? "" : content : prompt(r));
    const notification = /^<task-notification>[\s\S]*<\/task-notification>$/.test(p);
    if (notification) {
      for (const [notice] of p.matchAll(/<task-notification>[\s\S]*?<\/task-notification>/g)) {
        const taskId = /<task-id>([^<]+)<\/task-id>/.exec(notice)?.[1];
        const named = /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(notice)?.[1];
        const result = /<result>([\s\S]*?)<\/result>/.exec(notice)?.[1];
        const status = /<status>([^<]+)<\/status>/.exec(notice)?.[1];
        const ended = state ? endedWorkers.get(state) : undefined;
        // The app notifies again each time the worker stops with nothing of its own running, often without
        // its call's id: the worker it ended for is remembered by task id once it is no longer running.
        const again = named ? ended?.get(named) : taskId ? ended?.get(taskId) : undefined;
        const toolUseId = named ?? (taskId ? [...(state ?? [])].find(([, worker]) => worker.taskId === taskId)?.[0] : undefined) ?? again?.toolUseId;
        // A notification without its tool call has nothing to attach to; it is not the user's words.
        if (!toolUseId) continue;
        const terminal = status === "completed" ? "done" as const : status === "killed" || status === "stopped" ? "stopped" as const : "failed" as const;
        // A repeat that names no call keeps the report the first one gave; only the end is told again.
        if (named || !again) bodies.push({ kind: "tool_result", toolUseId, ok: status === "completed", text: result ?? notice });
        const running = state?.get(toolUseId) ?? again;
        if (running && resolve) {
          const info = resolve(toolUseId, running.input);
          bodies.push({ kind: "subagent", toolUseId, sub: `sub-${toolUseId}`, description: running.description, model: info.model ?? running.model, ...effortField(info), ...backgroundField(running), status: terminal, steps: info.steps });
        }
        const gone = state?.get(toolUseId);
        if (state && gone) {
          const kept = endedWorkers.get(state) ?? new Map<string, EndedWorker>();
          const worker: EndedWorker = { ...gone, toolUseId };
          kept.set(toolUseId, worker);
          if (gone.taskId) kept.set(gone.taskId, worker);
          endedWorkers.set(state, kept);
        }
        retireWorker(state, toolUseId);
      }
    } else if (p && r.type === "user") {
      const converted = messageContent(humanContent(message?.content), sink, scope);
      bodies.push({ kind: "user", ...converted, clientMsgId: str(r.uuid) });
    }
    for (const value of Array.isArray(message?.content) ? message.content : []) {
      const b = object(value);
      if (b?.type === "tool_result" && typeof b.tool_use_id === "string") {
        const converted = messageContent(b.content, sink, scope);
        const artifact = b.is_error === true ? undefined : artifactOf(r.toolUseResult);
        bodies.push({ kind: "tool_result", toolUseId: b.tool_use_id, ok: b.is_error !== true, ...converted, ...(artifact ? { artifact } : {}) });
        // A synchronous worker finishes at its tool result; an async one only launches here and ends at its notification.
        const running = state?.get(b.tool_use_id);
        const resultText = typeof converted.text === "string" ? converted.text : "";
        const result = object(r.toolUseResult) ?? toolInput(resultText);
        const launched = result?.isAsync === true || ["async_launched", "remote_launched", "teammate_spawned"].includes(str(result?.status)) || /(?:launched asynchronously|async(?: agent)? launched)/i.test(resultText);
        if (running && launched) {
          const taskId = str(result?.agentId) || str(result?.taskId) || /(?:agentId|task[_ -]?id):\s*([\w-]+)/i.exec(resultText)?.[1];
          if (taskId) running.taskId = taskId;
          running.background = true;
        }
        if (running && resolve && !launched) {
          const info = resolve(b.tool_use_id, running.input);
          bodies.push({ kind: "subagent", toolUseId: b.tool_use_id, sub: `sub-${b.tool_use_id}`, description: running.description, model: info.model ?? running.model, ...effortField(info), status: b.is_error === true ? "failed" : "done", steps: info.steps });
          retireWorker(state, b.tool_use_id, str(result?.agentId));
        }
        // A SendMessage that woke a finished worker (`resumedAgentId`) runs it again, under its first call, until its next notification.
        const resumedId = b.is_error === true ? "" : resumedAgentId(result);
        const finished = resumedId && state && resolve ? finishedWorkers.get(state)?.get(resumedId) : undefined;
        if (finished && state && resolve && !state.has(finished.toolUseId)) {
          const { toolUseId, resumedAt: _earlier, ...worker } = finished;
          const info = resolve(toolUseId, worker.input);
          const revived: SubagentState = { ...worker, taskId: resumedId, background: true, model: info.model ?? worker.model, steps: info.steps, bytes: info.bytes ?? 0, ...(at !== null ? { resumedAt: at } : {}) };
          state.set(toolUseId, revived);
          finishedWorkers.get(state)?.delete(resumedId);
          // The end it had is over: its next notification is a new report, not a repeat of the old one.
          const kept = endedWorkers.get(state);
          kept?.delete(toolUseId); kept?.delete(resumedId);
          bodies.push({ kind: "subagent", toolUseId, sub: `sub-${toolUseId}`, description: revived.description, model: revived.model, ...effortField(info), ...backgroundField(revived), status: "running", steps: info.steps });
        }
      }
    }
  } else if (r.type === "assistant" && message && Array.isArray(message.content)) {
    const tools: ToolCall[] = [];
    const msg = str(r.uuid) || str(message.id);
    if (subs?.keys && messageId && src && !sidechain) {
      for (const value of message.content) {
        const block = object(value);
        if (block?.type === "text" || block?.type === "thinking") subs.keys.final(messageId, src, block.type, str(block[block.type]), at);
      }
    }
    // A thinking line takes the key its words streamed under, as a text line does (sessions.ts DesktopStream
    // streams thinking blocks live), so it replaces that row in place and the phone shows the block once.
    const thinkingMsg = !!subs?.keys && !!messageId && !!src && !sidechain && message.content.some(value => object(value)?.type === "thinking") ? subs.keys.key(messageId, src) : msg;
    message.content.forEach((value, index) => {
      const block = object(value);
      if (block?.type === "thinking" && typeof block.thinking === "string") bodies.push(narrationBody(block, thinkingMsg, index) ?? { kind: "thinking", msg: thinkingMsg, block: index, text: block.thinking });
    });
    for (const value of message.content) {
      const b = object(value);
      if (b?.type !== "tool_use" || typeof b.id !== "string" || typeof b.name !== "string") continue;
      const input = object(b.input) ?? {};
      const worker = b.name === "Agent" || b.name === "Task";
      const summary = summarize(b.name, input, cwd);
      tools.push({ id: b.id, name: b.name,
        summary: worker ? [summary || str(input.subagent_type) || b.name, str(input.model)].filter(Boolean).join(" · ") : summary,
        input: JSON.stringify(input, null, 2), ...sessionFileTool(b.name, input, scope, sink) });
      // A worker transcript is its own conversation: its Agent calls open child logs too.
      // The top-level pass still skips sidechain records before reaching this point.
      if (worker && state && resolve) {
        const info = resolve(b.id, input);
        const running: SubagentState = { description: info.description || summary || str(input.subagent_type) || b.name, model: info.model, steps: info.steps, bytes: info.bytes ?? 0, input, ...(input.run_in_background === true ? { background: true } : {}) };
        state.set(b.id, running);
        bodies.push({ kind: "subagent", toolUseId: b.id, sub: `sub-${b.id}`, description: running.description, model: running.model, ...effortField(info), ...backgroundField(running), status: "running", steps: running.steps });
      }
    }
    // A block of a kind the host does not know shows as itself, before the message's words and calls.
    bodies.push(...genericBlocks(message.content, msg, sidechain));
    const body = messageContent(message.content, sink, scope);
    const delivered = tools.flatMap(tool => tool.files ?? []);
    body.images.push(...fileImages(delivered));
    body.files.push(...unshownFiles(delivered));
    // A text line takes the key its words streamed under (MessageKeys), so it replaces that row in place.
    const spoken = !!subs?.keys && !!messageId && !!src && !sidechain && message.content.some(value => object(value)?.type === "text");
    if (body.text || body.images.length || body.files.length || tools.length) bodies.push({ kind: "assistant", msg: spoken ? subs!.keys!.key(messageId, src) : str(r.uuid) || str(message.id), model: str(message.model), ...body, tools });
  } else if (r.type === "result") {
    const ok = r.subtype === "success" && r.is_error !== true;
    bodies.push({ kind: "result", ok, ...(!ok ? { error: str(r.result) || str(r.subtype) } : {}), ms: typeof r.duration_ms === "number" ? r.duration_ms : 0, turns: typeof r.num_turns === "number" ? r.num_turns : 0 });
  } else if (r.type === "system" && r.subtype === "turn_duration" && typeof r.durationMs === "number") {
    bodies.push({ kind: "result", ok: true, ms: r.durationMs, turns: 1 });
  } else if (r.type === "assistant" || r.type === "system" && r.subtype === "turn_duration") {
    // A known kind whose shape is not the one read above (an assistant line without a content list, a turn's end
    // without its duration) says so rather than vanishing: never with its content. A meta line is never drawn, so the
    // filter comes before the shape is judged.
    if (r.isMeta !== true) bodies.push(genericShapeDiagnostic(r));
  } else {
    const generic = genericRecord(r);
    if (generic) bodies.push(generic);
  }
  // Only the last body carries the line it came from, so the log answers `lineSeen` for that uuid
  // once every event of the line is written. A crash between them leaves the line unseen and a
  // restart emits it again — a duplicate rather than the tail of the line being lost (#126, 2026-11-05).
  const last = bodies.at(-1);
  if (src && last) { last.src = src; last.srcHash = srcHash; }
  return { at, bodies, ...(src ? { src, srcHash } : {}) };
}

/** Conversation records, not trailing bridge/cost/title bookkeeping, determine turn completion.
 * Desktop tails (2026-10-12): assistant.message.stop_reason=end_turn; user tool_result
 * blocks carry tool_use_id; system stop_hook_summary follows the final assistant.
 * A tool result finishes a tool, not the turn: the model still owes its next reply.
 */
function unfinishedTurn(lines: string[]): boolean {
  let unfinished = false;
  for (const line of lines) {
    const r = record(line);
    const step = r ? turnStep(r) : null;
    if (step !== null) unfinished = step;
  }
  return unfinished;
}

/** One record's say on the main turn: true it runs (or goes on), false it ended, null nothing. */
function turnStep(r: RecordValue): boolean | null {
  if (r.isSidechain === true || r.isMeta === true) return null;
  if (r.type === "result" || (r.type === "system" && r.subtype === "turn_duration")) return false;
  if (r.type === "system" && r.subtype === "stop_hook_summary") return r.preventedContinuation === true;
  if (r.type === "user") {
    const content = object(r.message)?.content;
    if (interrupted(r)) return false;
    return prompt(r) || (Array.isArray(content) && content.some(b => object(b)?.type === "tool_result")) ? true : null;
  }
  if (r.type === "assistant") {
    const message = object(r.message);
    if (!message || !Array.isArray(message.content)) return null;
    return message.content.some(b => object(b)?.type === "tool_use") ||
      (message.stop_reason !== "end_turn" && message.stop_reason !== "stop_sequence" &&
        ("stop_reason" in message || !message.content.some(b => object(b)?.type === "text")));
  }
  return null;
}

/** Complete lines only: a partial head/tail record must not be interpreted. */
function windowLines(fd: number, size: number, tail: boolean): string[] {
  const start = tail ? Math.max(0, size - WINDOW) : 0;
  const buffer = Buffer.alloc(Math.min(size - start, WINDOW));
  const n = fs.readSync(fd, buffer, 0, buffer.length, start);
  let data = buffer.toString("utf8", 0, n);
  if (start > 0) data = data.slice(data.indexOf("\n") + 1);
  if (start + n < size || !data.endsWith("\n")) data = data.slice(0, Math.max(0, data.lastIndexOf("\n")));
  return data.split("\n");
}
type AgentTerminal = "done" | "stopped" | null;
/** Only a final answer or an exact engine interruption record proves this worker stopped.
 * A quoted marker, tool output, or the parent's interruption says nothing about this worker. */
function agentTerminal(r: RecordValue | null): AgentTerminal {
  const message = object(r?.message);
  const content = message?.content;
  if (r?.type === "user") return /^\[Request interrupted by user(?: for tool use)?\]$/.test(markerText(content)) ? "stopped" : null;
  return r?.type === "assistant" && ["end_turn", "stop_sequence"].includes(str(message?.stop_reason)) &&
    !(Array.isArray(content) && content.some(b => object(b)?.type === "tool_use")) ? "done" : null;
}
/** `after`: when this run began (a SendMessage resume); a stop written at or before it is the earlier run's. */
function agentStatus(file: string, after?: number | null): AgentTerminal {
  let fd: number;
  try { fd = fs.openSync(file, "r"); } catch { return null; }
  try {
    const size = fs.fstatSync(fd).size;
    // An incomplete append may already be the start of a resumed worker; never use an older stop.
    const end = Buffer.alloc(1);
    if (!size || fs.readSync(fd, end, 0, 1, size - 1) !== 1 || end[0] !== 10) return null;
    const last = windowLines(fd, size, true).filter(Boolean).at(-1);
    const lastRecord = last ? record(last) : null;
    const wrote = typeof lastRecord?.timestamp === "string" ? Date.parse(lastRecord.timestamp) : NaN;
    if (typeof after === "number" && Number.isFinite(wrote) && wrote <= after) return null;
    return agentTerminal(lastRecord);
  } finally { fs.closeSync(fd); }
}
/** Whether a worker has a confirmed terminal record, notification or not. */
export function agentEnded(file: string): boolean { return agentStatus(file) !== null; }
function missing(error: unknown): boolean {
  return ["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "");
}
/** A meta.json or subagent transcript that is not there yet is simply unknown, never fatal. */
function safeRead(file: string): string {
  try { return fs.readFileSync(file, "utf8"); } catch { return ""; }
}
const SUB_META = /^agent-([\w-]+)\.meta\.json$/;
/** A hook prefixes a subagent's stored description with "Model·effort · ", shown separately as `model`. */
function stripModelPrefix(description: string): string {
  return description.replace(/^\S*·\S* · /, "");
}
/** The model without its `@effort` suffix (`gpt-6.1-sol@medium` → `gpt-6.1-sol`). */
function withoutEffort(model: string): string {
  return model.replace(/@[^@]*$/, "");
}
/** The levels a title's last component can be; anything else there is an account name. */
const EFFORT_WORDS = new Set(["low", "medium", "high", "xhigh", "max"]);
/** A worker's effort as its meta.json records it: the `@effort` suffix of its model, else the level ending the hook's "Model·account·effort · " prefix. Empty when neither says so. */
export function effortOf(model: string, description: string): string {
  const last = /^\S*·(\S*) · /.exec(description)?.[1]?.split("·").pop() ?? "";
  return /@([^@\s]+)$/.exec(model)?.[1] ?? (EFFORT_WORDS.has(last) ? last : "");
}
/** The subagent event's effort, only when a real one was recorded. */
const effortField = (info: { effort?: string }): { effort?: string } => info.effort ? { effort: info.effort } : {};
/** The subagent event's `background` mark, once the worker is known to run in the background. */
const backgroundField = (running: { background?: boolean }): { background?: true } => running.background ? { background: true } : {};

/** Top-level task lifecycle only; synchronous workers and nested subagents are not background tasks.
 * Also the main turn's start as the app counts it: the person's last message (origin "human"; compaction
 * summaries and task notifications are not), until the model ends its turn or the person interrupts,
 * and that turn's task list, which the person's next message clears. */
export class BackgroundTasks {
  private activity = new BackgroundActivity();
  private planState = new TaskPlan();
  get count(): number { return this.activity.active.length; }
  get list(): BackgroundTask[] { return this.activity.active; }
  get history(): BackgroundTask[] { return this.activity.history; }
  get plan(): PlanStep[] { return this.planState.list; }
  turnStartedAt: number | null = null;
  /** When the main turn last ended, while it stays ended; null while one runs or none was seen. */
  turnEndedAt: number | null = null;
  /** The end seen is an assistant's final reply whose Stop hook has not reported yet. */
  turnEndPending = false;
  /** The last main turns that ended, oldest first: when each began and ended, and whether its Stop hook had yet to report. */
  private turns: { start: number; end: number; pending: boolean }[] = [];
  private openedAt: number | null = null;

  /** Whether a main turn begun at or after `at` has ended, its Stop hook done (or a minute past): a
   * wakeup due at `at` waits for the turn running then, so this turn is the one that ran its prompt. */
  turnRanSince(at: number, now: number): boolean {
    return this.turns.some(turn => turn.start >= at && (!turn.pending || now - turn.end >= STOP_HOOK_GRACE_MS));
  }

  accept(line: string): void {
    const r = record(line);
    if (!r || r.isSidechain === true) return;
    const content = object(r.message)?.content;
    const at = typeof r.timestamp === "string" ? Date.parse(r.timestamp) : NaN;
    const step = turnStep(r);
    if (step !== null) {
      this.turnEndedAt = step || !Number.isFinite(at) ? null : at;
      this.turnEndPending = !step && r.type === "assistant";
      const last = this.turns.at(-1);
      if (step && this.openedAt === null) {
        // A Stop hook that sends the turn on continues it: the same turn, not a new one.
        if (r.type === "system" && last?.pending) { this.turns.pop(); this.openedAt = last.start; }
        else if (Number.isFinite(at)) this.openedAt = at;
      } else if (!step && Number.isFinite(at)) {
        if (this.openedAt !== null) {
          this.turns.push({ start: this.openedAt, end: at, pending: r.type === "assistant" });
          this.openedAt = null;
          if (this.turns.length > 50) this.turns.shift();
        } else if (last?.pending) Object.assign(last, { end: at, pending: r.type === "assistant" });
      }
    }
    // A phone message the ripple mod submits as the person's is written as a plugin origin with asUser;
    // it starts the person's turn the same as one typed in the app (2026-11-19: the last turn's
    // finished plan stayed on the phone under the next message).
    const origin = object(r.origin);
    if (r.type === "user" && (origin?.kind === "human" || origin?.kind === "plugin" && origin.asUser === true)) {
      if (Number.isFinite(at)) this.turnStartedAt = at;
      this.planState.newTurn();
    }
    else if (interrupted(r)) this.turnStartedAt = null;
    else if (r.type === "assistant" && Array.isArray(content) && !content.some(b => object(b)?.type === "tool_use") &&
      ["end_turn", "stop_sequence"].includes(str(object(r.message)?.stop_reason))) this.turnStartedAt = null;
    // A notification that arrives mid-turn is queued, not written as a user line: the transcript has it
    // only as a queued_command attachment (and the queue's own enqueue record), seen 2026-10-16.
    const queued = r.type === "attachment" && object(r.attachment)?.type === "queued_command" ? str(object(r.attachment)?.prompt) : "";
    const notification = queued || (r.type === "user" ? text(content) : "");
    if (notification.startsWith("<task-notification>")) {
      this.activity.notice(notification, Number.isFinite(at) ? at : null);
      return;
    }
    for (const value of Array.isArray(content) ? content : []) {
      const b = object(value);
      if (r.type === "assistant" && b?.type === "tool_use" && typeof b.id === "string") {
        const name = str(b.name);
        const input = object(b.input);
        if (input) { this.planState.call(b.id, name, input); this.activity.call(b.id, name, input); }
      }
      if (r.type === "user" && b?.type === "tool_result") {
        const tool = str(b.tool_use_id), ok = b.is_error !== true, body = text(b.content);
        this.planState.result(tool, ok, body);
        this.activity.result(tool, ok, body, Number.isFinite(at) ? at : null, object(r.toolUseResult));
      }
    }
  }
}

/** A turn's wrap_up with its tool_use id, so one question is raised once however often it is read;
 * `at` is when the transcript says it was written (epoch ms), when it says. */
export interface TurnWrapUp extends WrapUpFields { key: string; at?: number }

export class DesktopSessions {
  private opts: DesktopOptions;
  private projects: string;
  private sources = new Map<string, Source>();
  private imported = new Map<string, Imported>();
  /** Background whole-transcript imports, each replacing its session's preview when done (see `preview`). */
  private jobs = new Map<string, ImportJob>();
  /** Sessions whose background-task scan is catching up with a big transcript in the background (see `scan`). */
  private scanning = new Set<string>();
  /** Sessions whose tail restart seed is being read in the background (see `seedLater`). */
  private seeding = new Set<string>();
  private subImports = new Map<string, Imported>();
  private tasks = new Map<string, { file: string; offset: number; tracker: BackgroundTasks; copies: LineCopies }>();
  /** Per-session subagent state for an incremental tail (a bridged session), so a tool_result in a
   * later poll still closes the worker its tool_use opened in an earlier one. */
  private tailSubs = new Map<string, Map<string, SubagentState>>();
  /** Per-session record of the lines a tail's restart seed read, so a later copy of one is skipped. */
  private tailCopies = new Map<string, LineCopies>();
  /** Per-session text-line keys (MessageKeys), shared by the tail and the stream that names them. */
  private tailKeys = new Map<string, MessageKeys>();
  /** Delivered messages whose sender's relationship may still settle: per tailed session, and per snapshot log. */
  private tailDeliveries = new Map<string, PendingDeliveries>();
  private logDeliveries = new WeakMap<EventLog, PendingDeliveries>();
  /** session → toolUseId → agentId, rebuilt when the subagents directory changes. */
  private agentMaps = new Map<string, { at: number; map: Map<string, string> }>();
  /** Per worker transcript: how far it was read and what that read found, so a pass resumes (see readSubTranscript). */
  private subScans = new Map<string, { ino: number; bytes: number; model: string; steps: number; last: RecordValue | null }>();
  /** A worker's recorded effort by meta.json path: a found one never changes, a missing one is asked again after a while. */
  private efforts = new Map<string, { at: number; effort: string | undefined }>();
  /** Transcripts the last scan found older than RECENT_MS (no sidebar to say otherwise): id → when checked. */
  private stale = new Map<string, number>();
  private temp: string | null = null;
  private scannedAt = -Infinity;
  private checkedAt = -Infinity;
  /** Transcripts the host was told the Claude app moved on to (a /clear in place): listed at once, even
   * before the app's sidebar names them. id → when it was named; forgotten once the sidebar lists it. */
  private named = new Map<string, number>();
  /**
   * CLI ids the app names (its sidebar rows, its own live processes) that the last scan did not list, with when they
   * were first named: -Infinity for one named before this process's first scan, which is no news.
   */
  private unlisted = new Map<string, number>();
  private scannedOnce = false;
  private namedCheckAt = -Infinity;

  constructor(opts: DesktopOptions) {
    this.opts = opts;
    this.projects = path.resolve(opts.projects ?? path.join(os.homedir(), ".claude", "projects"));
  }

  list(): SessionSummary[] {
    this.refresh();
    this.updateLive();
    const excluded = this.opts.excluded();
    return Array.from(this.sources.values()).filter(s => !excluded.has(s.summary.id)).map(s => {
      // Unfinished-looking tasks linger in old transcripts; only a busy process can have any running.
      const live = this.liveProcess(s.summary.id);
      if (live?.modTurn) s.summary = { ...s.summary, state: live.modTurn };
      if (live?.bridgeSessionId) {
        const working = live.status === "busy" || live.status === "shell";
        const taskList = this.backgroundTaskList(s.summary.id);
        s.summary = { ...s.summary, tasks: taskList.length, taskList, taskHistory: this.backgroundTaskHistory(s.summary.id), backgroundKnown: false, turnStartedAt: working ? this.turnStartedAt(s.summary.id) : null, plan: this.plan(s.summary.id) };
      } else if (this.imported.has(s.summary.id) || this.tasks.has(s.summary.id)) {
        const taskList = this.backgroundTaskList(s.summary.id).map(task => !live ? { ...task, state: "unknown" as const } : task);
        s.summary = { ...s.summary, tasks: taskList.length, taskList, taskHistory: this.backgroundTaskHistory(s.summary.id), backgroundKnown: false, plan: this.plan(s.summary.id) };
      }
      const cached = this.imported.get(s.summary.id);
      return cached && cached.size === s.size && cached.mtime === s.mtime
        ? { ...s.summary, lastSeq: cached.log.lastSeq, epoch: cached.log.epoch } : s.summary;
    });
  }

  poll(): boolean {
    const fingerprint = () => JSON.stringify(Array.from(this.sources.values())
      .filter(s => !this.opts.excluded().has(s.summary.id))
      .map(s => [s.summary.id, s.summary.state, s.summary.updatedAt, s.summary.title, s.summary.tasks, s.summary.taskList?.map(t => t.id).join(), s.summary.turnStartedAt, s.summary.plan]));
    const before = fingerprint();
    this.list();
    return before !== fingerprint();
  }

  has(id: string): boolean {
    if (!UUID.test(id) || this.opts.excluded().has(id)) return false;
    this.refresh();
    return this.sources.has(id);
  }

  /** The Claude app moved a session on to `id` (a /clear in place): rediscover now, not at the next 30 s
   * scan, and keep listing `id` until the app's sidebar names it. */
  rediscover(id: string): void {
    if (!UUID.test(id)) return;
    this.named.set(id, (this.opts.now ?? Date.now)());
    this.scannedAt = -Infinity;
  }

  private modTurns = new Map<string, { running: boolean; at: number }>();

  /** Only accepted main-loop activity reaches here. A new start supersedes the end even when background
   * workers keep the registry continuously busy. Without renewals the transcript takes over again. */
  modTurn(id: string, running: boolean, at: number): boolean {
    const previous = this.modTurns.get(id);
    this.modTurns.delete(id);
    this.modTurns.set(id, { running, at });
    if (this.modTurns.size > 100) this.modTurns.delete(this.modTurns.keys().next().value!);
    return previous?.running !== running;
  }

  liveProcess(id: string, maxAgeMs = 1000): DesktopProcess | undefined {
    return this.settled(id, this.registered(id, maxAgeMs));
  }

  /** The registry's own entry, status as written: for its folder and start time, which need no transcript read. */
  private registered(id: string, maxAgeMs = 1000): DesktopProcess | undefined {
    return (this.opts.registry?.() ?? liveDesktopProcesses(path.join(path.dirname(this.projects), "sessions"), maxAgeMs)).get(id);
  }

  /** The app's registry stays "busy" while background agents run, through the main turn's end and
   * the turns after it (2026-11-20: a session read busy for three hours, so the phone showed it
   * working and sent a question card's answer as an interruption the mod never took). A busy set
   * before the transcript's own turn end is that background work: the main turn is idle. A busy set
   * after it is a new turn whose prompt the transcript may not have yet. An assistant's last reply
   * is written before the Stop hook runs, and the hook may send the turn on: only its summary, or a
   * minute without one, ends the turn. */
  private settled(id: string, p: DesktopProcess | undefined): DesktopProcess | undefined {
    const turn = this.modTurns.get(id);
    if (turn && p && (p.startedAt ?? 0) <= turn.at && p.status !== "waiting" && p.status !== "shell") {
      const age = (this.opts.now ?? Date.now)() - turn.at;
      if (turn.running && age < 15_000) return { ...p, status: "busy", modTurn: "running" };
      if (!turn.running && age < STOP_HOOK_GRACE_MS && (p.status !== "busy" || (p.statusAt ?? 0) <= turn.at)) {
        return { ...p, status: "idle", modTurn: "idle", turnEndedAt: turn.at, ...(p.status === "busy" ? { backgroundOnly: true } : {}) };
      }
    }
    if (p?.status !== "busy" || p.statusAt === undefined) return p;
    const tracker = this.scan(id);
    const ended = tracker?.turnEndedAt;
    if (ended == null || ended < p.statusAt) return p;
    if (tracker!.turnEndPending && (this.opts.now ?? Date.now)() - ended < STOP_HOOK_GRACE_MS) return p;
    return { ...p, status: "idle", backgroundOnly: true, turnEndedAt: ended };
  }

  /** The CLIs alive outside the Claude app, minus any session the app's own registry holds: the app's writer wins. */
  private externalProcesses(maxAgeMs = 1000): Map<string, DesktopProcess> {
    const sessions = path.join(path.dirname(this.projects), "sessions");
    const external = this.opts.externalRegistry?.() ?? liveExternalProcesses(sessions, maxAgeMs);
    if (!external.size) return external;
    const app = this.opts.registry?.() ?? liveDesktopProcesses(sessions, maxAgeMs);
    return new Map([...external].filter(([id]) => !app.has(id)));
  }

  /** The Claude Code CLI outside the Claude app that holds this session right now (a terminal, Paseo), if any. */
  externalProcess(id: string, maxAgeMs = 1000): DesktopProcess | undefined {
    return this.externalProcesses(maxAgeMs).get(id);
  }

  /** Find the CLI identity the app assigned to an environment-created bridge session. */
  processForBridge(bridgeId: string): DesktopProcess | undefined {
    const suffix = bridgeId.replace(/^(?:cse_|session_)/, "");
    const registry = this.opts.registry?.() ?? liveDesktopProcesses(path.join(path.dirname(this.projects), "sessions"));
    const matches = [...registry.values()].filter(p => p.bridgeSessionId && p.bridgeSessionId.replace(/^(?:cse_|session_)/, "") === suffix);
    return matches.length === 1 ? matches[0] : undefined;
  }

  isOpen(id: string): boolean {
    return !!this.liveProcess(id) || processHasSession(this.opts.processes?.() ?? processCommands(), id);
  }

  /** Watch the parent, not the inode: Desktop may replace the transcript. Reads still pass open()'s
   * containment checks. Watch failure is optional acceleration only; callers keep polling. */
  watch(id: string, changed: () => void, failed: (error: unknown) => void): (() => void) | null {
    const source = this.sources.get(id);
    if (!source) return null;
    let watcher: fs.FSWatcher;
    try {
      watcher = fs.watch(path.dirname(source.file), { persistent: false }, (_event, filename) => {
        if (filename === null || filename.toString() === path.basename(source.file)) changed();
      });
    } catch (error) { failed(error); return null; }
    watcher.on("error", error => { watcher.close(); failed(error); });
    return () => watcher.close();
  }

  /** Registry directory notifications are an optional queue wake-up, never a network poll. */
  watchRegistry(changed: () => void, failed: (error: unknown) => void): (() => void) | null {
    let watcher: fs.FSWatcher;
    try {
      watcher = fs.watch(path.join(path.dirname(this.projects), "sessions"), { persistent: false }, (_event, filename) => {
        if (filename === null || /^\d+\.json$/.test(filename.toString())) changed();
      });
    } catch (error) { if (!missing(error)) failed(error); return null; }
    watcher.on("error", error => { watcher.close(); failed(error); });
    return () => watcher.close();
  }

  /** Whether `tail` for this session returns its offset without having read (no transcript source, or the restart seed
   * still being read in the background): a caller that needs to know the file was read asks after its tail call. */
  tailUnread(id: string): boolean { return !this.sources.has(id) || this.seeding.has(id); }

  /** Tail complete transcript lines into an existing host log; never write the transcript.
   * `seen` skips a line whose uuid the log already emitted (issue #126, 2026-11-05); the seed scan below
   * consults no log but skips a line a copy repeated inside the file itself. */
  tail(id: string, offset: number, visit: (body: EventBody) => void, sink?: ImageSink, seen?: (src: string, hash: number) => boolean, read?: (src: string) => void): number {
    const source = this.sources.get(id);
    if (!source) return offset;
    const fd = this.open(source.file);
    try {
      const size = fs.fstatSync(fd).size;
      if (size < offset) throw new Error("Desktop transcript was truncated.");
      let state = this.tailSubs.get(id);
      const resolve = (toolUseId: string, input: RecordValue) => this.subInfo(id, toolUseId, input);
      // A big span to seed (a host restarted under a long conversation) is read in the background, in slices, as an
      // import is: read at once it held the loop for seconds. Nothing is tailed until it is done; the next tail goes on.
      if (!state && Math.min(offset, size) > SYNC_IMPORT_MAX) { this.seedLater(id, source, Math.min(offset, size)); return offset; }
      if (!state) {
        state = new Map();
        this.tailSubs.set(id, state);
        // A host handoff starts after the SDK's launch lines, unlike an imported desktop log.
        // Rebuild lifecycle context once so later notifications can close those existing cards.
        // The span is usually older than the log's line record, so a copy re-appended into it is
        // recognised here by the file itself (#126, 2026-11-05); replaying one would replace a
        // running worker with a fresh entry and lose the `taskId` its result carried.
        const seeded = state;
        const copies = new LineCopies();
        this.tailCopies.set(id, copies);
        const keys = this.keysFor(id);
        scanLines(fd, Math.min(offset, size), line => {
          if (copies.copy(line)) return;
          transcriptEvents(line, source.summary.cwd, this.opts.summarize, undefined, { state: seeded, resolve, keys });
        });
      }
      // The seeded span's lines may have no identity in the log (an SDK handoff writes its events
      // without one), so a copy of them after the offset is caught by the seed's own record (#126).
      const copies = this.tailCopies.get(id);
      const keys = this.keysFor(id);
      const next = scanLines(fd, size, line => {
        if (copies?.recorded(line)) return;
        const parsed = transcriptEvents(line, this.registered(id)?.cwd ?? source.summary.cwd, this.opts.summarize, sink, { state, resolve, keys }, seen);
        for (const body of parsed.bodies) visit(this.delivered(id, this.tailPendingOf(id), body));
        // Every line read is reported, with or without events (a blank text block makes none).
        if (parsed.src) read?.(parsed.src);
      }, offset);
      // Worker transcripts grow independently of the parent, even once their model is known.
      for (const [toolUseId, running] of state) {
        const info = resolve(toolUseId, running.input);
        const model = info.model ?? running.model;
        const terminal = settledTerminal(running, info);
        if (model === running.model && info.steps === running.steps && (info.bytes ?? 0) === running.bytes && !terminal) continue;
        running.model = model;
        running.steps = info.steps;
        running.bytes = info.bytes ?? 0;
        visit({ kind: "subagent", toolUseId, sub: `sub-${toolUseId}`, description: running.description, model, ...effortField(info), ...backgroundField(running), status: terminal ?? "running", steps: info.steps });
        if (terminal) retireWorker(state, toolUseId);
      }
      this.recheckDeliveries(id, this.tailDeliveries.get(id), visit);
      return next;
    } finally { fs.closeSync(fd); }
  }

  /** `tail`'s restart seed of the span before `end`, read in slices that yield; it takes effect only if no tail state
   * was set meanwhile (an import handed over its own). */
  private seedLater(id: string, source: Source, end: number): void {
    if (this.seeding.has(id)) return;
    this.seeding.add(id);
    const seeded = new Map<string, SubagentState>();
    const copies = new LineCopies();
    const keys = this.keysFor(id);
    const resolve = (toolUseId: string, input: RecordValue) => this.subInfo(id, toolUseId, input);
    const started = performance.now();
    void (async () => {
      let fd: number | null = null;
      try {
        fd = this.open(source.file);
        const scanner = new LineScanner(fd, end);
        for (;;) {
          await new Promise<void>(resolve => setImmediate(resolve));
          if (this.tailSubs.has(id) || this.sources.get(id)?.file !== source.file) return;
          const done = scanner.step(line => {
            if (copies.copy(line)) return;
            transcriptEvents(line, source.summary.cwd, this.opts.summarize, undefined, { state: seeded, resolve, keys });
          }, SLICE_MS);
          if (!done) continue;
          if (this.tailSubs.has(id)) return;
          this.tailSubs.set(id, seeded);
          this.tailCopies.set(id, copies);
          this.opts.log?.(`[tail] ${id} seeded ${end} bytes in the background in ${Math.round(performance.now() - started)} ms`);
          return;
        }
      } catch (error) {
        this.opts.log?.(`[tail] ${id} seed failed: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        if (fd !== null) fs.closeSync(fd);
        this.seeding.delete(id);
      }
    })();
  }

  keysFor(id: string): MessageKeys {
    let keys = this.tailKeys.get(id);
    if (!keys) { keys = new MessageKeys(); this.tailKeys.set(id, keys); }
    return keys;
  }
  /** Remote Control named the line `uuid` of a block that streamed under `key`: its row keeps that key. */
  nameStreamedLine(id: string, uuid: string, key: string): void { this.keysFor(id).alias(uuid, key); }

  backgroundTasks(id: string): number { return this.backgroundTaskList(id).length; }
  backgroundTaskHistory(id: string): BackgroundTask[] { return this.backgroundState(id).history; }
  backgroundTaskList(id: string): BackgroundTask[] { return this.backgroundState(id).active; }
  /** Reconcile missing notifications from the worker's own terminal record without mutating the
   * parent tracker: a later continuation must be allowed to make that worker active again. */
  private backgroundState(id: string): { active: BackgroundTask[]; history: BackgroundTask[] } {
    const tracker = this.scan(id);
    const source = this.sources.get(id);
    // The scanner reads the launch lines only, so a worker's effort comes from its own meta.json.
    const withEffort = (task: BackgroundTask): BackgroundTask => {
      const effort = source && task.kind === "agent" ? this.recordedEffort(source, task.id) : undefined;
      return effort ? { ...task, effort } : task;
    };
    // Work begun before the live process started cannot still run in it: a restarted app or CLI
    // lost it without writing an end to the transcript (#176). The registry's startedAt is the
    // process's own start. Only a durable cron outlives its process: CronCreate answers `durable: false`
    // for a session-only one ("dies when Claude exits", 2026-11-05), and that one goes with it.
    // A wakeup the model scheduled for itself (ScheduleWakeup) is one-shot and lives in its process, as
    // other work does; once its time is a few minutes past it has fired, and only a new call would
    // schedule another (2026-11-20: a 11-09 wakeup still read "running"). With no process holding the
    // conversation at all, nothing it started runs (a session closed for days kept its monitors listed).
    const registered = this.registered(id);
    const processStart = registered?.startedAt;
    const gone = !registered && !this.externalProcess(id);
    const now = (this.opts.now ?? Date.now)();
    const inProcess = (task: BackgroundTask) => task.kind !== "schedule" || task.durable !== true;
    const active: BackgroundTask[] = [], history = (tracker?.history ?? []).map(withEffort), lost: BackgroundTask[] = [];
    for (const task of (tracker?.list ?? []).map(withEffort)) {
      const state = source && task.kind === "agent" ? agentStatus(path.join(this.subagentsDir(source), `agent-${task.id}.jsonl`), task.startedAt) : null;
      if (state) history.unshift({ ...task, state });
      else if (inProcess(task) && (gone || processStart !== undefined && task.startedAt !== null && task.startedAt < processStart)) lost.push({ ...task, state: "unknown" });
      // Its prompt waits for a running turn, then runs as the next one: that turn's end says it fired.
      else if (task.id === WAKEUP_ID && task.nextAt !== undefined && tracker?.turnRanSince(task.nextAt, now)) history.unshift({ ...task, state: "done", endedAt: task.nextAt });
      else active.push(task);
    }
    // The existing entries keep their order (a worker known finished only from its own transcript has no
    // endedAt, so a time sort would rank it by launch). Lost work began before the live process, so it is
    // older than everything it ran: after them, newest first, so the 40-row cap cuts it first.
    history.push(...lost.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0)));
    return { active, history: history.slice(0, 40) };
  }

  /** A worker's effort as its own meta.json records it (the same record subInfo reads), by agent id. Undefined when the record does not say. */
  private recordedEffort(source: Source, agentId: string): string | undefined {
    if (!/^[\w-]+$/.test(agentId)) return undefined;
    // Read on every session-list build (several a second while a plan changes), so the file is read
    // once per worker: a recorded effort is fixed for the worker's life; an absent one may still be written.
    const file = path.join(this.subagentsDir(source), `agent-${agentId}.meta.json`);
    const now = Date.now();
    const known = this.efforts.get(file);
    if (known && (known.effort !== undefined || now - known.at < 30_000)) return known.effort;
    const meta = record(safeRead(file));
    const effort = effortOf(str(meta?.model), str(meta?.description)) || undefined;
    this.efforts.set(file, { at: now, effort });
    if (this.efforts.size > 2_000) this.efforts.delete(this.efforts.keys().next().value!);
    return effort;
  }
  turnStartedAt(id: string): number | null { return this.scan(id)?.turnStartedAt ?? null; }
  plan(id: string): PlanStep[] { return shownPlan(this.scan(id)?.plan ?? []); }

  /** A subagent transcript lives beside its session file: `<projects>/<proj>/<id>/subagents/agent-<agentId>.jsonl`. */
  private subagentsDir(source: Source): string {
    return path.join(path.dirname(source.file), path.basename(source.file, ".jsonl"), "subagents");
  }

  /** toolUseId → agentId, from the `agent-*.meta.json` files a worker writes when it starts. */
  private agentMap(id: string): Map<string, string> {
    const empty = new Map<string, string>();
    const source = this.sources.get(id);
    if (!source) return empty;
    const dir = this.subagentsDir(source);
    let at: number;
    try { at = fs.statSync(dir).mtimeMs; } catch { return empty; }
    const cached = this.agentMaps.get(id);
    if (cached && cached.at === at) return cached.map;
    const map = new Map<string, string>();
    try {
      for (const name of fs.readdirSync(dir)) {
        const match = SUB_META.exec(name);
        if (!match) continue;
        const meta = record(safeRead(path.join(dir, name)));
        const toolUseId = str(meta?.toolUseId);
        if (toolUseId) map.set(toolUseId, match[1]!);
      }
    } catch (error) { if (!missing(error)) throw error; }
    this.agentMaps.set(id, { at, map });
    return map;
  }

  /** What a worker's own transcript reports, for its parent's subagent events. */
  private subInfo(id: string, toolUseId: string, input: RecordValue): { model: string | null; effort?: string; steps: number; description: string; terminal: AgentTerminal; bytes?: number; lastAt?: number | null } {
    const source = this.sources.get(id);
    const agentId = source ? this.agentMap(id).get(toolUseId) : undefined;
    let model = "", steps = 0, description = "", bytes = 0, effort = "";
    let terminal: AgentTerminal = null, lastAt: number | null = null;
    if (source && agentId) {
      const dir = this.subagentsDir(source);
      const meta = record(safeRead(path.join(dir, `agent-${agentId}.meta.json`)));
      if (meta) {
        effort = effortOf(str(meta.model), str(meta.description));
        model = withoutEffort(str(meta.model));
        description = stripModelPrefix(str(meta.description));
      }
      const read = this.readSubTranscript(path.join(dir, `agent-${agentId}.jsonl`));
      model = read.model || model;
      steps = read.steps;
      terminal = read.terminal;
      bytes = read.bytes;
      lastAt = read.lastAt;
    }
    return { model: model || str(input.model) || null, ...(effort ? { effort } : {}), steps, description, terminal, bytes, lastAt };
  }

  /** The model that answered, its step count and terminal state, streamed without a full-file buffer. */
  private readSubTranscript(file: string): { model: string; steps: number; terminal: AgentTerminal; bytes: number; lastAt: number | null } {
    let fd: number;
    try { fd = this.openUnder(file); } catch { return { model: "", steps: 0, terminal: null, bytes: 0, lastAt: null }; }
    try {
      const stat = fs.fstatSync(fd);
      const size = stat.size;
      // A worker's log only grows while it runs, and every parent pass asks again: resume from the end
      // of the last complete line instead of counting from byte 0. A shrunk or replaced file starts over.
      let seen = this.subScans.get(file);
      if (!seen || seen.ino !== stat.ino || size < seen.bytes) seen = { ino: stat.ino, bytes: 0, model: "", steps: 0, last: null };
      this.subScans.delete(file);
      const resumed = seen;
      resumed.bytes = scanLines(fd, size, line => {
        const r = record(line);
        resumed.last = r;
        if (!r) return;
        if (r.type === "assistant") {
          resumed.steps++;
          const m = object(r.message);
          if (typeof m?.model === "string") resumed.model = m.model;
        }
      }, resumed.bytes);
      this.subScans.set(file, resumed);
      if (this.subScans.size > 500) this.subScans.delete(this.subScans.keys().next().value!);
      const terminal = resumed.bytes === size ? agentTerminal(resumed.last) : null;
      const wrote = typeof resumed.last?.timestamp === "string" ? Date.parse(resumed.last.timestamp) : NaN;
      return { model: resumed.model, steps: resumed.steps, terminal, bytes: resumed.bytes, lastAt: Number.isFinite(wrote) ? wrote : null };
    } finally { fs.closeSync(fd); }
  }

  /** A Mac session's worker log: the subagent transcript converted to events, cached like the main one.
   * Unknown session or unknown worker → null, which the `sub` op turns into "no such subagent". */
  subLog(id: string, sub: string): EventLog | null {
    const match = /^sub-([\w-]{1,80})$/.exec(sub);
    if (!match) return null;
    const source = this.sources.get(id);
    if (!source) return null;
    const agentId = this.agentMap(id).get(match[1]!);
    if (!agentId) return null;
    const file = path.join(this.subagentsDir(source), `agent-${agentId}.jsonl`);
    let stat: fs.Stats;
    try { stat = fs.lstatSync(file); } catch (error) { if (!missing(error)) throw error; return null; }
    if (!stat.isFile()) return null;
    const key = `${id}::${sub}`;
    const cached = this.subImports.get(key);
    if (cached && cached.size === stat.size && cached.mtime === stat.mtimeMs && this.childrenUnchanged(id, cached.children)) return cached.log;
    if (cached) { this.dispose(cached); this.subImports.delete(key); }
    this.temp ??= fs.mkdtempSync(path.join(os.tmpdir(), "ripple-desktop-"));
    const dir = fs.mkdtempSync(path.join(this.temp, "sub-"));
    const children = new Map<string, SubagentState>();
    const log = this.importSub(id, file, dir, children);
    this.subImports.set(key, { size: stat.size, mtime: stat.mtimeMs, log, dir, children });
    return log;
  }

  /** Blob ids in an opened worker page belong to that cached worker log, not the parent. */
  workerBlob(id: string, blob: string): string | null {
    for (const [key, cached] of this.subImports) {
      if (!key.startsWith(`${id}::`)) continue;
      const data = cached.log.blob(blob);
      if (data !== null) return data;
    }
    return null;
  }

  private importSub(id: string, file: string, dir: string, state: Map<string, SubagentState>): EventLog {
    const source = this.sources.get(id)!;
    const fd = this.openUnder(file);
    let at = source.summary.createdAt;
    const log = EventLog.open({ dir, now: () => at });
    const resolve = (toolUseId: string, input: RecordValue) => this.subInfo(id, toolUseId, input);
    try {
      scanLines(fd, fs.fstatSync(fd).size, line => {
        const parsed = transcriptEvents(line, this.registered(id)?.cwd ?? source.summary.cwd, this.opts.summarize, data => log.image(data), { allowSidechain: true, state, resolve }, (src, hash) => log.lineSeen(src, hash));
        at = parsed.at ?? at;
        for (const body of parsed.bodies) log.append(body.kind === "user" && !body.clientMsgId ? { ...body, clientMsgId: `desktop-${log.lastSeq + 1}` } : body);
      });
      for (const [toolUseId, running] of state) {
        const info = resolve(toolUseId, running.input);
        const terminal = settledTerminal(running, info);
        if (terminal) {
          log.append({ kind: "subagent", toolUseId, sub: `sub-${toolUseId}`, description: running.description, model: info.model ?? running.model, ...effortField(info), ...backgroundField(running), status: terminal, steps: info.steps });
          retireWorker(state, toolUseId);
        }
      }
      return log;
    } catch (error) { log.close(); throw error; }
    finally { fs.closeSync(fd); }
  }

  private scan(id: string): BackgroundTasks | null {
    const source = this.sources.get(id);
    if (!source) return null;
    let fd: number;
    try { fd = this.open(source.file); }
    catch (error) {
      if (!missing(error)) throw error;
      this.sources.delete(id);
      this.tasks.delete(id);
      return null;
    }
    try {
      const size = fs.fstatSync(fd).size;
      let cached = this.tasks.get(id);
      if (!cached || cached.file !== source.file || size < cached.offset) {
        // The copy record lives with the offset: a re-appended line refers back into the part of the
        // file an earlier poll already read, so a fresh set per call would not recognise it (#126).
        cached = { file: source.file, offset: 0, tracker: new BackgroundTasks(), copies: new LineCopies() };
        this.tasks.set(id, cached);
      }
      if (this.scanning.has(id)) return null;
      // A copy of an older human prompt must not start a turn: that would clear the live per-turn
      // plan and move the turn start back to the copied line's time (#126, 2026-11-05).
      const entry = cached;
      const visit = (line: string) => { if (!entry.copies.copy(line)) entry.tracker.accept(line); };
      // A first read of a big transcript (a phone opened a session closed for long) is a background one, in slices:
      // read whole at once it held the host's loop 0.6 s for 200 MB. Until it is done nothing is known (null).
      if (size - entry.offset <= SYNC_IMPORT_MAX) { entry.offset = scanLines(fd, size, visit, entry.offset); return entry.tracker; }
      this.scanning.add(id);
      void (async () => {
        let slice = -1;
        try {
          // One scanner and one file for the whole pass, as the full import has: a scanner made per slice resumes at
          // the last whole line, so a line too long for one slice was read again from its start for ever (red team
          // 2026-12-18 M12). `entry.offset` still moves only over whole lines, for the next pass.
          const source = this.sources.get(id);
          if (!source || source.file !== entry.file) return;
          slice = this.open(source.file);
          const scanner = new LineScanner(slice, fs.fstatSync(slice).size, entry.offset);
          for (;;) {
            await new Promise<void>(resolve => setImmediate(resolve));
            // close() empties `tasks`: a pass that outlives its reader stops here.
            if (this.tasks.get(id) !== entry || this.sources.get(id)?.file !== entry.file) return;
            const done = scanner.step(visit, SLICE_MS);
            entry.offset = scanner.end;
            if (done) return;
          }
        } catch (error) {
          if (this.tasks.get(id) === entry) this.tasks.delete(id);
          this.opts.log?.(`[tasks] ${id}: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
          if (slice !== -1) try { fs.closeSync(slice); } catch { /* closed */ }
          this.scanning.delete(id);
        }
      })();
      return null;
    } finally { fs.closeSync(fd); }
  }

  transcriptSize(id: string): number { return this.sources.get(id)?.size ?? 0; }

  /**
   * The events of the transcript lines a persisted log holds a refused file for, converted again with
   * today's file rules. `want.lines` are transcript line uuids (an event's `src`); `want.calls` are
   * tool-use ids, for an event that has no `src`. The work (reading hundreds of MB, decoding the wanted
   * lines, checking and reading each file the way a live conversion does, which is minutes of CPU
   * for a large picture) runs in a worker thread, so the host's own loop is never held by it. Each
   * wanted line's events reach `onLine` as they are converted, with the bytes of the files that are
   * delivered now under the ids they carry (`imageBlobId` of `epoch`); no other image is kept. False
   * when the transcript is gone: nothing can be said then.
   */
  async reconvertFiles(id: string, want: { lines: ReadonlySet<string>; calls: ReadonlySet<string> }, cwd: string, epoch: string, onLine: (bodies: EventBody[], data: Map<string, string>) => void): Promise<boolean> {
    if (!UUID.test(id)) return false;
    let file = this.sources.get(id)?.file;
    if (!file) {
      try {
        for (const project of fs.readdirSync(this.projects, { withFileTypes: true })) {
          if (!project.isDirectory()) continue;
          const candidate = path.join(this.projects, project.name, `${id}.jsonl`);
          try { if (fs.lstatSync(candidate).isFile()) { file = candidate; break; } } catch (error) { if (!missing(error)) throw error; }
        }
      } catch (error) { if (!missing(error)) throw error; }
    }
    if (!file) return false;
    // The same checks as every transcript read; the worker opens the path again, without following a link.
    fs.closeSync(this.open(file));
    const folder = this.registered(id)?.cwd ?? this.sources.get(id)?.summary.cwd ?? cwd;
    const ext = path.extname(fileURLToPath(import.meta.url));
    const worker = new Worker(new URL(`./file-repair-worker${ext}`, import.meta.url), { workerData: { file, want: { lines: [...want.lines], calls: [...want.calls] }, cwd: folder, epoch } });
    try {
      await new Promise<void>((resolve, reject) => {
        worker.on("error", reject);
        worker.on("exit", code => reject(new Error(`file repair worker exited with ${code}`)));
        worker.on("message", (message: { done?: true; bodies?: EventBody[]; data?: [string, string][] }) => {
          if (message.done) { resolve(); return; }
          try { onLine(message.bodies ?? [], new Map(message.data ?? [])); } catch (error) { reject(error); return; }
          // One line at a time: the worker goes on when the host has taken this one, with the loop free in between.
          setImmediate(() => worker.postMessage("next"));
        });
      });
    } finally { void worker.terminate(); }
    return true;
  }

  /**
   * Which file a transcript offset belongs to: the inode of the CLI session's transcript, undefined when
   * it is not there (or is not a plain file). An offset taken from one file means nothing in another.
   */
  transcriptIno(id: string): number | undefined {
    if (!UUID.test(id)) return undefined;
    const known = this.sources.get(id)?.file;
    const files: string[] = [];
    if (known) files.push(known);
    else {
      try {
        for (const project of fs.readdirSync(this.projects, { withFileTypes: true })) if (project.isDirectory()) files.push(path.join(this.projects, project.name, `${id}.jsonl`));
      } catch (error) { if (!missing(error)) throw error; }
    }
    for (const file of files) {
      try {
        const stat = fs.lstatSync(file);
        if (stat.isFile()) return stat.ino;
      } catch (error) { if (!missing(error)) throw error; }
    }
    return undefined;
  }

  /** The current end of a known transcript, including writes newer than the discovery cache. */
  transcriptEnd(id: string): number | undefined {
    if (!UUID.test(id)) return undefined;
    let source = this.sources.get(id);
    if (!source) {
      try {
        for (const project of fs.readdirSync(this.projects, { withFileTypes: true })) {
          if (!project.isDirectory()) continue;
          const file = path.join(this.projects, project.name, `${id}.jsonl`);
          let stat: fs.Stats;
          try { stat = fs.lstatSync(file); } catch (error) { if (missing(error)) continue; throw error; }
          if (!stat.isFile()) continue;
          source = this.readSummary(id, file, stat) ?? undefined;
          if (source) { this.sources.set(id, source); break; }
        }
      } catch (error) { if (!missing(error)) throw error; }
    }
    if (!source) return undefined;
    const fd = this.open(source.file);
    try { return fs.fstatSync(fd).size; } finally { fs.closeSync(fd); }
  }

  /** The main conversation in the tail window, as it was first written. A Remote Control reconnect appends a block of it
   * once more under its old uuids and times (LineCopies), and what that says must not pass for the newest words. A line is
   * such a copy when the window holds its first writing, or when it is older than the window: that stands above it. Only a
   * prompt can be both older and new, typed long before its turn came; then nothing old follows it. */
  private *recentLines(fd: number): Generator<RecordValue> {
    const copies = new LineCopies();
    const time = (r: RecordValue): number => typeof r.timestamp === "string" ? Date.parse(r.timestamp) : NaN;
    const lines = windowLines(fd, fs.fstatSync(fd).size, true).map(record).filter(r => r !== null && r.isSidechain !== true && r.isMeta !== true) as RecordValue[];
    const from = lines.map(time).find(Number.isFinite) ?? -Infinity;
    let typed: RecordValue | null = null;
    for (const r of lines) {
      const at = time(r);
      const copy = copies.copyOf(r);
      const old = copy || at < from;
      if (typed && (old || Number.isFinite(at))) {
        if (!old) yield typed;
        typed = null;
      }
      if (!old) yield r;
      else if (!copy && humanPrompt(r)) typed = r;
    }
    if (typed) yield typed;
  }

  /** Whether the transcript's newest turn ended ok, from the tail window; null when nothing in it
   * says. A Mac session the host is not tailing offers no other word on how its turn ended, so this
   * is what turns an alert's "finished" into "failed"; anything unreadable stays null and the caller
   * says ok. A Claude app transcript has no result line: a turn the API failed ends on the CLI's own
   * assistant line marked `isApiErrorMessage` (model `<synthetic>`, the error as its text; seen
   * 2026-12-01), and only a later reply or a new prompt makes it not the newest turn's end. */
  turnOutcome(id: string): boolean | null {
    const source = this.sources.get(id);
    if (!source) return null;
    let fd: number;
    try { fd = this.open(source.file); } catch (error) { if (missing(error)) return null; throw error; }
    try {
      let outcome: boolean | null = null;
      let apiError = false;
      for (const r of this.recentLines(fd)) {
        if (r.type === "result") { outcome = r.subtype === "success" && r.is_error !== true; apiError = false; }
        else if (r.type === "system" && r.subtype === "turn_duration") { outcome = true; apiError = false; }
        else if (r.type === "assistant") apiError = r.isApiErrorMessage === true;
        else if (prompt(r)) apiError = false;
      }
      return apiError ? false : outcome;
    } finally { fs.closeSync(fd); }
  }

  /** The wrap_up a Claude app turn closed with, from the tail window: the last one the model made
   * after the person's own last message. Null when that turn left none (or the window holds none),
   * which is also what a window holding only the person's new message reads as. */
  wrapUp(id: string): TurnWrapUp | null {
    const source = this.sources.get(id);
    if (!source) return null;
    let fd: number;
    try { fd = this.open(source.file); } catch (error) { if (missing(error)) return null; throw error; }
    try {
      let found: TurnWrapUp | null = null;
      for (const r of this.recentLines(fd)) {
        if (humanPrompt(r)) { found = null; continue; }
        const content = object(r.message)?.content;
        const blocks = Array.isArray(content) ? content : [];
        for (const value of blocks) {
          const block = object(value);
          if (block?.type !== "tool_use" || block.name !== WRAP_TOOL) continue;
          const input = object(block.input);
          const at = typeof r.timestamp === "string" ? Date.parse(r.timestamp) : NaN;
          if (input) found = { ...wrapUpFields(input), key: str(block.id) || str(r.uuid), ...(Number.isFinite(at) ? { at } : {}) };
        }
      }
      return found;
    } finally { fs.closeSync(fd); }
  }

  /** Private notification context from a bounded, read-only tail; never imports a session log. */
  pushContext(id: string): { text: string; error: string } {
    const { text, error } = this.lastWords(id);
    return { text, error };
  }

  /** The newest turn's last words and error, from the same window. `at`: when those words were written, by their line's own time. */
  lastWords(id: string): { text: string; error: string; at?: number } {
    const source = this.sources.get(id);
    if (!source) return { text: "", error: "" };
    const fd = this.open(source.file);
    try {
      let answer = "", error = "", at = NaN;
      for (const r of this.recentLines(fd)) {
        if (prompt(r)) error = "";
        // A worker's report starts a turn too, but the person has not moved past the words before it.
        if (humanPrompt(r)) { answer = ""; at = NaN; }
        if (r.type === "assistant") {
          const content = object(r.message)?.content;
          const value = Array.isArray(content) ? content.flatMap(b => {
            const block = object(b);
            return block?.type === "text" ? [str(block.text)] : [];
          }).join("\n") : "";
          if (value.trim()) { answer = value; at = typeof r.timestamp === "string" ? Date.parse(r.timestamp) : NaN; }
        }
        if (r.type === "result" && (r.subtype !== "success" || r.is_error === true)) error = str(r.result) || str(r.subtype);
      }
      return { text: answer, error, ...(Number.isFinite(at) ? { at } : {}) };
    } finally { fs.closeSync(fd); }
  }

  /** The mode the Claude app last ran this session in, from the transcript's newest user prompt. */
  permissionMode(id: string): PermissionMode | undefined { return this.sources.get(id)?.summary.permissionMode; }

  /** When that prompt was written (its line's own timestamp); undefined for a line that carries none. */
  permissionModeAt(id: string): number | undefined { return this.sources.get(id)?.modeAt; }

  /** The transcript's current title (a Mac rename lands as a custom-title line), without liveness checks. Read-only. */
  metadataOf(id: string): Pick<SessionSummary, "title" | "model"> | null {
    const source = this.sources.get(id);
    if (!source) return null;
    let stat: fs.Stats;
    try { stat = fs.lstatSync(source.file); } catch (error) { if (!missing(error)) throw error; return null; }
    if (!stat.isFile()) return null;
    const summary = this.readSummary(id, source.file, stat)?.summary;
    return summary ? { title: summary.title, model: summary.model } : null;
  }

  continuation(id: string): { summary: SessionSummary; open: boolean } {
    if (!this.has(id)) throw new Error("no such session");
    const source = this.sources.get(id)!;
    const fd = this.open(source.file);
    try {
      const stat = fs.fstatSync(fd);
      const current = this.readSummary(id, source.file, stat);
      if (!current) throw new Error("transcript has no working folder");
      return { summary: current.summary, open: this.isOpen(id) };
    } finally { fs.closeSync(fd); }
  }

  /** Convert directly into the durable host log, preserving timestamps and externalized blobs. */
  importInto(id: string, dir: string, now: () => number): EventLog {
    // A background import still reading is finished here and now: what remains of it is read once, not twice.
    const job = this.jobs.get(id);
    if (job) {
      try {
        this.stepImport(job.run, Infinity);
        this.completeJob(id, job);
      } catch { this.replace(id); }
    }
    const log = this.adopt(id, dir, now) ?? this.importWithCursor(id, dir, now, true).log;
    this.restore(id, log);
    return log;
  }

  /** One transcript line's events into `log`, a person's message under the id the phone sent it with. */
  private appendConverted(id: string, log: EventLog, body: EventBody): void {
    if (body.kind !== "user") { log.append(body); return; }
    // Another session's message is never one the phone sent, nor a photo the mod passed on: it takes no phone id and
    // reads no file, under its own transcript id.
    if (body.delivery) { log.append(this.delivered(id, this.pendingOf(log), { ...body, clientMsgId: body.clientMsgId || `desktop-${log.lastSeq + 1}` })); return; }
    const phoneId = body.clientMsgId ? this.opts.userId?.(id, body.clientMsgId, body.text) : undefined;
    const sent = body.images?.length || body.files?.length ? undefined : this.opts.userPhotos?.(id, body.text);
    const shown = sent ? { text: sent.text, images: sent.photos.map(photo => ({ type: "image" as const, blob: log.image(photo.data), mediaType: photo.mediaType })) } : {};
    log.append({ ...body, ...shown, clientMsgId: phoneId ?? (body.clientMsgId || `desktop-${log.lastSeq + 1}`) });
  }

  private pendingOf(log: EventLog): PendingDeliveries {
    let pending = this.logDeliveries.get(log);
    if (!pending) { pending = new Map(); this.logDeliveries.set(log, pending); }
    return pending;
  }
  private tailPendingOf(id: string): PendingDeliveries {
    let pending = this.tailDeliveries.get(id);
    if (!pending) { pending = new Map(); this.tailDeliveries.set(id, pending); }
    return pending;
  }

  /** A delivered message's relationship as session `id`'s app records say now (delivery-origin.ts). */
  private settleDelivery(id: string, body: UserBody): { body: UserBody; settled: boolean } {
    const delivery = body.delivery;
    const records = this.opts.appRecords;
    if (!delivery) return { body, settled: true };
    const sender = delivery.senderAppId;
    const { relationship, settled } = deliveryRelationship(sender, records?.appIdFor(id), sender ? records?.senderFor(sender) : undefined);
    const publicId = sender ? records?.publicIdFor(sender) : undefined;
    const { senderPublicId: _old, ...rest } = delivery;
    // Without the app's records nothing can change later; a sender not listed yet may still be.
    return { body: { ...body, delivery: { ...rest, ...(publicId ? { senderPublicId: publicId } : {}), relationship } }, settled: !records || settled && (!sender || !!publicId) };
  }

  /** The body to emit for a converted event: a delivered message settled as far as the records allow now, and kept
   * to be looked at again when they did not say yet (bounded in count and time). */
  private delivered(id: string, pending: PendingDeliveries, body: EventBody): EventBody {
    if (body.kind !== "user" || !body.delivery) return body;
    const settled = this.settleDelivery(id, body);
    // A message without an id of its own has no row an update could name.
    if (!settled.settled && body.clientMsgId) {
      pending.set(body.clientMsgId, { body: settled.body, since: (this.opts.now ?? Date.now)() });
      if (pending.size > DELIVERY_PENDING_MAX) pending.delete(pending.keys().next().value!);
    }
    return settled.body;
  }

  /**
   * A delivered message whose relationship the app's records now tell differently (the sender's record was written
   * after the message, as a child started a moment ago is): a `delivery_update` naming its clientMsgId, which patches
   * that row where it is shown and is nothing else (never a user event: it must not replay as a new message where the
   * row is not loaded). It carries no transcript line (`src`): the line was emitted.
   */
  private recheckDeliveries(id: string, pending: PendingDeliveries | undefined, emit: (body: EventBody) => void): void {
    if (!pending?.size) return;
    const now = (this.opts.now ?? Date.now)();
    for (const [key, entry] of pending) {
      if (now - entry.since > DELIVERY_RECHECK_MS) { pending.delete(key); continue; }
      const next = this.settleDelivery(id, entry.body);
      if (next.settled) pending.delete(key);
      if (sameDelivery(next.body.delivery, entry.body.delivery)) continue;
      entry.body = next.body;
      emit({ kind: "delivery_update", clientMsgId: key, delivery: next.body.delivery! });
    }
  }

  /** What an import needs to go on from where it stopped: the end of the last complete line it read, and
   * the transcript it read it from (inode, and the bytes just before that end, which an in-place rewrite changes). */
  private importWithCursor(id: string, dir: string, now: () => number, handsOverToTail: boolean): { log: EventLog; cursor: ImportCursor } {
    const run = this.startImport(id, dir, now);
    try {
      this.stepImport(run, Infinity);
      return this.finishImport(run, handsOverToTail);
    } catch (error) { run.log.close(); throw error; }
    finally { fs.closeSync(run.fd); }
  }

  /** Opens the transcript and the log an import writes. `from` (a line start) and `keys` are a preview's: its own
   * keys, since lines of a message that began before `from` would take other places in the session's shared ones. */
  private startImport(id: string, dir: string, now: () => number, from = 0, keys?: MessageKeys): ImportRun {
    if (!this.has(id)) throw new Error("no such session");
    const source = this.sources.get(id)!;
    const fd = this.open(source.file);
    try {
      const stat = fs.fstatSync(fd);
      const clock = { at: source.summary.createdAt, importing: true };
      const log = EventLog.open({ dir, now: () => clock.importing ? clock.at : now() });
      return { id, fd, stat, source, log, dir, scanner: new LineScanner(fd, stat.size, from), state: new Map(), clock, keys: keys ?? this.keysFor(id) };
    } catch (error) { fs.closeSync(fd); throw error; }
  }

  /** Converts lines for at most `budgetMs` (checked between windows of the file); true once the import read them all. */
  private stepImport(run: ImportRun, budgetMs: number): boolean {
    const { id, source, log, state, clock, keys } = run;
    const resolve = (toolUseId: string, input: RecordValue) => this.subInfo(id, toolUseId, input);
        return run.scanner.step(line => {
      // The whole conversation is rebuilt here, and a bridge reconnect may already have copied an
      // old block into it: convert each uuid once, as the live tail does (#126).
      const parsed = transcriptEvents(line, this.registered(id)?.cwd ?? source.summary.cwd, this.opts.summarize, data => log.image(data), { state, resolve, keys }, (src, hash) => log.lineSeen(src, hash));
      clock.at = parsed.at ?? clock.at;
      for (const body of parsed.bodies) this.appendConverted(id, log, body);
    }, budgetMs);
  }

  /** The end of an import that read everything: the workers it left open that their own transcripts close, and
   * what the host holds beyond the transcript. The run's file is the caller's to close. */
  private finishImport(run: ImportRun, handsOverToTail: boolean): { log: EventLog; cursor: ImportCursor } {
    const { id, fd, stat, source, log, state, clock } = run;
    const resolve = (toolUseId: string, input: RecordValue) => this.subInfo(id, toolUseId, input);
    source.size = run.scanner.end;
    const cursor: ImportCursor = { offset: run.scanner.end, ino: stat.ino, edge: edgeBytes(fd, run.scanner.end), state, clock, ...(run.keys !== this.tailKeys.get(id) ? { keys: run.keys } : {}) };
    // A worker's own final answer or interruption closes it even when the parent never got
    // a notification; preserve stopped versus done rather than inventing a successful result.
    for (const [toolUseId, running] of state) {
      const info = resolve(toolUseId, running.input);
      const terminal = settledTerminal(running, info);
      if (terminal) {
        log.append({ kind: "subagent", toolUseId, sub: `sub-${toolUseId}`, description: running.description, model: info.model ?? running.model, ...effortField(info), ...backgroundField(running), status: terminal, steps: info.steps });
        retireWorker(state, toolUseId);
      }
    }
    // An attached timeline starts tailing after this import, not from the worker's launch line.
    // A snapshot keeps its own state: it is extended by its own cursor, and a tail of the same
    // session (one that handed off to a record) must not close workers under it, or the reverse.
    if (handsOverToTail) this.handOverToTail(id, log, state);
    clock.importing = false;
    for (const body of this.opts.held?.(id) ?? []) log.append(body);
    const figures = this.opts.figures?.(id);
    if (figures) log.append({ kind: "figures", figures });
    return { log, cursor };
  }

  private handOverToTail(id: string, log: EventLog, state: Map<string, SubagentState>): void {
    this.tailSubs.set(id, state);
    this.tailCopies.delete(id); // an import writes line identities to the log, which dedupes from here
    // Delivered messages still waiting on their sender's record are the tail's to look at again from here: the
    // tail goes on in this log, and it asks only its own list.
    const waiting = this.logDeliveries.get(log);
    if (waiting?.size) {
      const tail = this.tailPendingOf(id);
      for (const [key, entry] of waiting) tail.set(key, entry);
      while (tail.size > DELIVERY_PENDING_MAX) tail.delete(tail.keys().next().value!);
      this.logDeliveries.delete(log);
    }
  }

  /**
   * Bring a cached snapshot up to the transcript's end by reading only what was appended since its
   * cursor, into the same log: its epoch and seqs stay, so a phone that holds them goes on with the
   * next event instead of starting over. False when the transcript was replaced, shortened or edited
   * before the cursor (or the read failed): the caller rebuilds then.
   */
  private extendSnapshot(id: string, cached: Imported, fd: number, stat: fs.Stats): boolean {
    const cursor = cached.cursor;
    const source = this.sources.get(id);
    if (!cursor || !source || stat.ino !== cursor.ino || stat.size < cursor.offset || edgeBytes(fd, cursor.offset) !== cursor.edge) return false;
    const { log, cursor: { state, clock } } = cached as Imported & { cursor: ImportCursor };
    const resolve = (toolUseId: string, input: RecordValue) => this.subInfo(id, toolUseId, input);
        try {
      clock.importing = true;
      cursor.offset = scanLines(fd, stat.size, line => {
        const parsed = transcriptEvents(line, this.registered(id)?.cwd ?? source.summary.cwd, this.opts.summarize, data => log.image(data), { state, resolve, keys: cursor.keys ?? this.keysFor(id) }, (src, hash) => log.lineSeen(src, hash));
        clock.at = parsed.at ?? clock.at;
        for (const body of parsed.bodies) this.appendConverted(id, log, body);
      }, cursor.offset);
      clock.importing = false;
      // Worker transcripts grow on their own, so a running card follows its worker, as the live tail does.
      for (const [toolUseId, running] of state) {
        const info = resolve(toolUseId, running.input);
        const model = info.model ?? running.model;
        const terminal = settledTerminal(running, info);
        if (model === running.model && info.steps === running.steps && (info.bytes ?? 0) === running.bytes && !terminal) continue;
        running.model = model;
        running.steps = info.steps;
        running.bytes = info.bytes ?? 0;
        log.append({ kind: "subagent", toolUseId, sub: `sub-${toolUseId}`, description: running.description, model, ...effortField(info), ...backgroundField(running), status: terminal ?? "running", steps: info.steps });
        if (terminal) retireWorker(state, toolUseId);
      }
      this.recheckDeliveries(id, this.logDeliveries.get(log), body => log.append(body));
      cursor.edge = edgeBytes(fd, cursor.offset);
      cached.size = stat.size;
      cached.mtime = stat.mtimeMs;
      cached.children = new Map([...state].map(([toolUseId, child]) => [toolUseId, { ...child }]));
      return true;
    } catch {
      clock.importing = false;
      return false;
    }
  }

  /** One ps snapshot and stats of the capped list; unchanged files are never reread. */
  private updateLive(): void {
    const now = (this.opts.now ?? Date.now)();
    if (now - this.checkedAt < 3000) return;
    const registry = this.opts.registry?.() ?? liveDesktopProcesses(path.join(path.dirname(this.projects), "sessions"));
    const external = this.externalProcesses();
    const processes = this.sources.size ? this.opts.processes?.() ?? processCommands() : "";
    for (const [id, previous] of this.sources) {
      let stat: fs.Stats;
      try { stat = fs.lstatSync(previous.file); }
      catch (error) { if (!missing(error)) throw error; this.sources.delete(id); continue; }
      if (!stat.isFile()) { this.sources.delete(id); continue; }
      const source = previous.size === stat.size && previous.mtime === stat.mtimeMs
        ? previous : this.readSummary(id, previous.file, stat);
      if (!source) { this.sources.delete(id); continue; }
      // A CLI outside the app owns its conversation: the phone may read it, never resume it (#171).
      const owner = external.get(id);
      const live = this.settled(id, registry.get(id)) ?? owner;
      source.summary = { ...ownedBy(source.summary, owner), state: live ? live.status === "waiting" ? "waiting" : live.status === "idle" ? "idle" : "running" : processHasSession(processes, id) &&
        (now - source.mtime <= 10_000 || source.unfinished) ? "running" : "stopped" };
      this.sources.set(id, source);
    }
    this.checkedAt = now;
  }

  /** The CLI ids the Claude app names now: its sidebar's rows and its own live processes. */
  private appNamed(): Set<string> {
    const ids = new Set(this.opts.sidebarIds?.() ?? []);
    for (const id of (this.opts.registry?.() ?? liveDesktopProcesses(path.join(path.dirname(this.projects), "sessions"))).keys()) ids.add(id);
    return ids;
  }

  /**
   * Whether the app names an id the last scan neither listed nor knew it could not: a conversation that has just
   * begun, or the new id a /clear in the Code tab moved the row to. One the scan did not find yet is looked for again
   * for a minute (the app may name it a moment before the transcript is written).
   */
  private newlyNamed(now: number): boolean {
    if (!this.scannedOnce || now - this.namedCheckAt < NAMED_CHECK_MS) return false;
    this.namedCheckAt = now;
    const excluded = this.opts.excluded();
    for (const id of this.appNamed()) {
      if (this.sources.has(id) || excluded.has(id)) continue;
      const since = this.unlisted.get(id);
      if (since === undefined || now - since < NAMED_YOUNG_MS && now - this.scannedAt >= NAMED_RESCAN_MS) return true;
    }
    return false;
  }

  private refresh(): void {
    const now = (this.opts.now ?? Date.now)();
    // Discovery is slower than the cheap live-state poll, but not for an id the app has just named.
    if (now - this.scannedAt < 30_000 && !this.newlyNamed(now)) return;
    this.scannedAt = now;
    const candidates: { id: string; file: string; stat: fs.Stats }[] = [];
    const excluded = this.opts.excluded();
    const sidebar = this.opts.sidebarIds?.();
    // A CLI alive outside the app is listed as long as its process lives, whatever the sidebar holds
    // (#171). Only the ids a live process holds now: the id a /clear left behind is not one, so the
    // duplicate rows the sidebar filter was added against (stale prior ids) do not come back.
    const outside = this.externalProcesses();
    for (const [id, at] of this.named) if (sidebar?.has(id) || now - at > NAMED_MS) this.named.delete(id);
    const seenIds = new Set<string>();
    try {
      for (const project of fs.readdirSync(this.projects, { withFileTypes: true })) {
        if (!project.isDirectory()) continue; // Never follow project symlinks or recurse.
        const dir = path.join(this.projects, project.name);
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const id = entry.name.slice(0, -6);
          if (!entry.isFile() || !entry.name.endsWith(".jsonl") || !UUID.test(id) || excluded.has(id)) continue;
          seenIds.add(id);
          const forced = this.named.has(id) || outside.has(id);
          // An id the app's sidebar does not hold is never listed: rejected before a stat. Without a
          // sidebar the age decides, and a transcript found old is not stat'ed again for a while.
          if (!forced && sidebar?.size && !sidebar.has(id)) continue;
          if (!forced && !sidebar?.size && now - (this.stale.get(id) ?? -Infinity) < STALE_RECHECK_MS) continue;
          const file = path.join(dir, entry.name);
          const stat = fs.lstatSync(file);
          if (!stat.isFile()) continue;
          if (forced || sidebar?.size || stat.mtimeMs >= now - RECENT_MS) { this.stale.delete(id); candidates.push({ id, file, stat }); }
          else this.stale.set(id, now);
        }
      }
    } catch (error) { if (!missing(error)) throw error; }
    for (const id of this.stale.keys()) if (!seenIds.has(id)) this.stale.delete(id);
    candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
    const next = new Map<string, Source>();
    for (const { id, file, stat } of candidates) {
      if (!sidebar?.size && next.size >= 50 && !outside.has(id)) continue;
      if (next.has(id)) continue;
      const cached = this.sources.get(id);
      const source = cached?.file === file && cached.size === stat.size && cached.mtime === stat.mtimeMs
        ? cached : this.readSummary(id, file, stat);
      if (!source) continue;
      // A summary rebuilt here starts replyable; the CLI holding it keeps it read-only even before the
      // next live update, which its 3 s throttle may put off.
      if (source !== cached) source.summary = ownedBy(source.summary, outside.get(id));
      next.set(id, source);
    }
    this.sources = next;
    const unlisted = new Map<string, number>();
    for (const id of this.appNamed()) if (!next.has(id)) unlisted.set(id, this.unlisted.get(id) ?? (this.scannedOnce ? now : -Infinity));
    this.unlisted = unlisted;
    this.scannedOnce = true;
    for (const id of this.tasks.keys()) if (!next.has(id)) this.tasks.delete(id);
    for (const id of this.tailSubs.keys()) if (!next.has(id)) this.tailSubs.delete(id);
    for (const id of this.tailCopies.keys()) if (!next.has(id)) this.tailCopies.delete(id);
    for (const id of this.tailKeys.keys()) if (!next.has(id)) this.tailKeys.delete(id);
    for (const id of this.tailDeliveries.keys()) if (!next.has(id)) this.tailDeliveries.delete(id);
    for (const id of this.agentMaps.keys()) if (!next.has(id)) this.agentMaps.delete(id);
    for (const id of [...this.imported.keys()]) if (!next.has(id)) this.drop(id);
    for (const id of [...this.salvaged.keys()]) if (!next.has(id)) this.discardSalvage(id);
    for (const [key, cached] of this.subImports) if (!next.has(key.slice(0, key.indexOf("::")))) { this.dispose(cached); this.subImports.delete(key); }
  }

  /** Resolve both directories and the file; a replaced symlink may not escape projects/. */
  private open(file: string): number {
    const root = fs.realpathSync(this.projects);
    const real = fs.realpathSync(file);
    if (!real.startsWith(root + path.sep) || path.relative(root, real).split(path.sep).length !== 2) throw new Error("transcript outside projects");
    return fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  }

  /** A subagent transcript sits deeper than the two-segment session file; only projects/ matters. */
  private openUnder(file: string): number {
    const root = fs.realpathSync(this.projects);
    const real = fs.realpathSync(file);
    if (!real.startsWith(root + path.sep)) throw new Error("transcript outside projects");
    return fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  }

  private readSummary(id: string, file: string, stat: fs.Stats): Source | null {
    let fd: number;
    try { fd = this.open(file); } catch (error) { if (missing(error)) return null; throw error; }
    try {
      let cwd = "", model = "", ownTitle = "", firstPrompt = "";
      let mode: PermissionMode | null = null, modeAt: number | undefined;
      let createdAt = stat.birthtimeMs;
      const tail = windowLines(fd, stat.size, true);
      for (const line of [...windowLines(fd, stat.size, false), ...tail]) {
        const r = record(line);
        if (!r || r.isSidechain === true) continue;
        if (!cwd && typeof r.cwd === "string") cwd = r.cwd;
        if (!firstPrompt) firstPrompt = title(prompt(r));
        // Only a person's prompt carries the top-level mode; later user lines without one (tool
        // results) keep the last seen mode, so the newest prompt's mode wins.
        if (r.type === "custom-title" && typeof r.customTitle === "string") ownTitle = title(r.customTitle);
        if (r.type === "summary" && typeof r.summary === "string" && !ownTitle) ownTitle = title(r.summary);
        const m = object(r.message);
        if (r.type === "assistant" && typeof m?.model === "string") model = m.model;
        const at = typeof r.timestamp === "string" ? Date.parse(r.timestamp) : NaN;
        // By its own time, not its place: a reconnect appends older prompts again. An undated one never replaces a dated one.
        const named = r.type === "user" ? permissionMode(r.permissionMode) : null;
        if (named && (Number.isFinite(at) ? modeAt === undefined || at >= modeAt : modeAt === undefined)) { mode = named; modeAt = Number.isFinite(at) ? at : undefined; }
        if (Number.isFinite(at)) createdAt = Math.min(createdAt, at);
      }
      if (!cwd) return null;
      // A transcript that only grew: the prompt that named the known mode may have slid out of both windows.
      const known = this.sources.get(id);
      if (known?.file === file && stat.size >= known.size && known.summary.permissionMode &&
          (!mode || known.modeAt !== undefined && !(modeAt !== undefined && modeAt >= known.modeAt))) { mode = known.summary.permissionMode; modeAt = known.modeAt; }
      return { file, size: stat.size, mtime: stat.mtimeMs, ...(modeAt !== undefined ? { modeAt } : {}), unfinished: unfinishedTurn(tail), summary: { id, title: ownTitle || firstPrompt || id, cwd, model, ...(mode ? { permissionMode: mode } : {}), effort: null, state: "stopped", pending: 0, createdAt, updatedAt: stat.mtimeMs, lastSeq: 0, epoch: "", origin: "desktop", readOnly: false } };
    } finally { fs.closeSync(fd); }
  }

  private childrenUnchanged(id: string, children?: Map<string, SubagentState>): boolean {
    return [...(children ?? [])].every(([toolUseId, child]) => {
      const info = this.subInfo(id, toolUseId, child.input);
      return !settledTerminal(child, info) && info.model === child.model && info.steps === child.steps && (info.bytes ?? 0) === child.bytes;
    });
  }

  log(id: string): EventLog {
    if (!this.has(id)) throw new Error("no such session");
    const source = this.sources.get(id)!;
    const fd = this.open(source.file);
    try {
      const stat = fs.fstatSync(fd);
      // A preview whose background import gave up is rebuilt, with another try at the whole.
      if (this.imported.get(id)?.preview?.cancelled) this.replace(id);
      const cached = this.imported.get(id);
      if (cached && cached.size === stat.size && cached.mtime === stat.mtimeMs && this.childrenUnchanged(id, cached.children)) {
        // A delivered message's sender record may have been written since: its row is updated in the same log.
        this.recheckDeliveries(id, this.logDeliveries.get(cached.log), body => cached.log.append(body));
        return cached.log;
      }
      // A transcript that only grew is read from where the last pass stopped (same log, same epoch);
      // one that was replaced, shortened or rewritten is rebuilt, with a new epoch.
      if (cached && this.extendSnapshot(id, cached, fd, stat)) return cached.log;
      if (cached) this.replace(id);
      this.temp ??= fs.mkdtempSync(path.join(os.tmpdir(), "ripple-desktop-"));
      // A big transcript: its end now, the whole of it in the background (see SYNC_IMPORT_MAX).
      if (stat.size > SYNC_IMPORT_MAX) return this.preview(id, fd, stat).log;
      const dir = fs.mkdtempSync(path.join(this.temp, "snapshot-"));
      const { log, cursor } = this.importWithCursor(id, dir, this.opts.now ?? Date.now, false);
      this.install(id, { size: stat.size, mtime: stat.mtimeMs, log, dir, cursor, children: new Map([...cursor.state].map(([toolUseId, child]) => [toolUseId, { ...child }])) });
      return log;
    } finally { fs.closeSync(fd); }
  }

  /** Whether `log` (and `importInto`) can give the whole conversation now without reading a big transcript first. */
  importReady(id: string): boolean {
    const cached = this.imported.get(id);
    if (cached && !cached.preview) return true;
    if (this.jobs.has(id)) return false;
    const source = this.sources.get(id);
    if (!source) return true;
    try { return fs.statSync(source.file).size <= SYNC_IMPORT_MAX; } catch { return true; }
  }

  /** Whether the session's snapshot is a preview of the transcript's end while the whole of it is being read. */
  previewing(id: string): boolean { return !!this.imported.get(id)?.preview; }

  /** Settles once the background import of `id` is in place or given up (tests; nothing waits on it otherwise). */
  whenImported(id: string): Promise<void> | undefined { return this.jobs.get(id)?.done; }

  /**
   * A snapshot of the transcript's last PREVIEW_BYTES, converted now, while the whole transcript is read in the
   * background into another log. That log gets a new epoch when it takes the preview's place: a phone on the preview
   * is then sent its tail (`opts.onImported`). The preview's conversion starts mid-conversation, so a result whose
   * call came before its start reads without it until then.
   */
  /**
   * What a snapshot holds that its replacement cannot rebuild: the blobs a phone's upload was acknowledged with (their ids
   * were handed out) and the answer still being written. Both are kept per session, outside any one snapshot, from the
   * moment a snapshot is replaced until the replacement has taken them: a preview replaced by the whole log, a failed
   * background import dropped and started again, a rewritten transcript rebuilt (red team round 2 R2-H3). A blob keeps its
   * id: a blob id is only a UUID, and the epoch bound into it matters to the minting, not to the reading. A blob the
   * conversion stored under the same id counts too, if the phone was acknowledged with it (round 2 H3).
   */
  private salvaged = new Map<string, { dir: string; blobs: string[]; live: EventBody[] }>();

  private salvage(id: string, from: Imported): void {
    const held = this.salvaged.get(id) ?? { dir: "", blobs: [], live: [] };
    try { held.live.push(...from.log.unfinishedLive()); }
    catch (error) { this.opts.log?.(`[import] the live answer could not be kept: ${error instanceof Error ? error.message : String(error)}`); }
    for (const blob of from.log.uploadedBlobs()) {
      if (!UUID.test(blob) || held.blobs.includes(blob)) continue;
      try {
        held.dir ||= fs.mkdtempSync(path.join(this.temp ??= fs.mkdtempSync(path.join(os.tmpdir(), "ripple-desktop-")), "salvage-"));
        const file = path.join(from.dir, "blobs", `${blob}.txt`);
        try { fs.renameSync(file, path.join(held.dir, `${blob}.txt`)); } catch { fs.copyFileSync(file, path.join(held.dir, `${blob}.txt`)); }
        held.blobs.push(blob);
      } catch (error) { this.opts.log?.(`[import] a photo uploaded to the snapshot could not be kept: ${error instanceof Error ? error.message : String(error)}`); }
    }
    if (held.blobs.length || held.live.length) this.salvaged.set(id, held);
  }

  /** Gives what `salvage` kept to the log that replaces the snapshot, before anything is published under its epoch. */
  private restore(id: string, to: EventLog): void {
    const held = this.salvaged.get(id);
    if (!held) return;
    this.salvaged.delete(id);
    for (const blob of held.blobs) {
      try { to.putImage(blob, fs.readFileSync(path.join(held.dir, `${blob}.txt`), "utf8")); to.markUploaded(blob); }
      catch (error) { this.opts.log?.(`[import] a photo uploaded to the snapshot could not be kept: ${error instanceof Error ? error.message : String(error)}`); }
    }
    if (held.dir) fs.rmSync(held.dir, { recursive: true, force: true });
    // A block the whole log already finished is hidden by its final line, whatever is appended here.
    try { for (const body of held.live) to.append(body); }
    catch (error) { this.opts.log?.(`[import] the live answer could not be carried over: ${error instanceof Error ? error.message : String(error)}`); }
  }

  private discardSalvage(id: string): void {
    const held = this.salvaged.get(id);
    if (!held) return;
    this.salvaged.delete(id);
    if (held.dir) fs.rmSync(held.dir, { recursive: true, force: true });
  }

  /** `drop` for a snapshot that a new one takes the place of: what it held is kept for the new one. */
  private replace(id: string): void {
    const cached = this.imported.get(id);
    if (cached) this.salvage(id, cached);
    this.drop(id);
  }

  private install(id: string, cached: Imported): void {
    this.restore(id, cached.log);
    this.imported.set(id, cached);
  }

  private preview(id: string, fd: number, stat: fs.Stats): Imported {
    const from = lineStartAt(fd, stat.size - PREVIEW_BYTES, stat.size);
    const dir = fs.mkdtempSync(path.join(this.temp!, "preview-"));
    const run = this.startImport(id, dir, this.opts.now ?? Date.now, from, new MessageKeys());
    let cached: Imported;
    try {
      this.stepImport(run, Infinity);
      const { log, cursor } = this.finishImport(run, false);
      cached = { size: stat.size, mtime: stat.mtimeMs, log, dir, cursor, children: new Map([...cursor.state].map(([toolUseId, child]) => [toolUseId, { ...child }])) };
    } catch (error) { run.log.close(); fs.rmSync(dir, { recursive: true, force: true }); throw error; }
    finally { fs.closeSync(run.fd); }
    try { cached.preview = this.startJob(id); }
    catch (error) { this.dispose(cached); throw error; }
    this.install(id, cached);
    return cached;
  }

  private startJob(id: string): ImportJob {
    const dir = fs.mkdtempSync(path.join(this.temp!, "snapshot-"));
    const run = this.startImport(id, dir, this.opts.now ?? Date.now);
    const job: ImportJob = { run, finished: false, cancelled: false, done: Promise.resolve() };
    this.jobs.set(id, job);
    const started = performance.now();
    job.done = (async () => {
      try {
        for (;;) {
          await new Promise<void>(resolve => setImmediate(resolve));
          if (job.finished || job.cancelled) return;
          if (!this.stepImport(run, SLICE_MS)) continue;
          if (this.completeJob(id, job)) {
            this.opts.log?.(`[import] ${id} ${run.stat.size} bytes in the background in ${Math.round(performance.now() - started)} ms`);
            this.opts.onImported?.(id);
          }
          return;
        }
      } catch (error) {
        this.opts.log?.(`[import] ${id} gave up: ${error instanceof Error ? error.message : String(error)}`);
        // A job that failed while being finalized (completeJob marks it finished first) is cancelled all the same, or
        // the session would stay on its preview for good: the next read sees a cancelled job and starts over.
        if (job.finished) job.cancelled = true;
        else this.cancelJob(id, job);
        // The preview stays until the next read finds it behind (and starts over) or the session goes.
      }
    })();
    return job;
  }

  /**
   * Puts a background import that read its whole range in its preview's place, brought up to the transcript's end
   * first. True when it took the place; false when there was no preview left for it (the session went, or was
   * rebuilt) or the transcript was rewritten under it, which drops the preview too so the next read starts over.
   */
  private completeJob(id: string, job: ImportJob): boolean {
    if (job.finished || job.cancelled) return false;
    job.finished = true;
    if (this.jobs.get(id) === job) this.jobs.delete(id);
    const { run } = job;
    let full: Imported;
    try {
      const { log, cursor } = this.finishImport(run, false);
      full = { size: run.stat.size, mtime: run.stat.mtimeMs, log, dir: run.dir, cursor, children: new Map([...cursor.state].map(([toolUseId, child]) => [toolUseId, { ...child }])) };
    } catch (error) { run.log.close(); fs.rmSync(run.dir, { recursive: true, force: true }); throw error; }
    finally { fs.closeSync(run.fd); }
    const preview = this.imported.get(id);
    if (preview?.preview !== job) { this.dispose(full); return false; }
    let current = false;
    try {
      const fd = this.open(run.source.file);
      try {
        const stat = fs.fstatSync(fd);
        current = stat.size === full.size && stat.mtimeMs === full.mtime || this.extendSnapshot(id, full, fd, stat);
      } finally { fs.closeSync(fd); }
    } catch { current = false; }
    this.salvage(id, preview);
    this.dispose(preview);
    if (!current) { this.dispose(full); this.imported.delete(id); return true; }
    this.install(id, full);
    return true;
  }

  private cancelJob(id: string, job: ImportJob): void {
    if (this.jobs.get(id) === job) this.jobs.delete(id);
    if (job.finished || job.cancelled) return;
    job.cancelled = true;
    job.run.log.close();
    try { fs.closeSync(job.run.fd); } catch { /* closed */ }
    fs.rmSync(job.run.dir, { recursive: true, force: true });
  }

  /** Forgets the session's snapshot, and stops the background import that would have replaced it. */
  private drop(id: string): void {
    const cached = this.imported.get(id);
    if (!cached) return;
    this.imported.delete(id);
    if (cached.preview) this.cancelJob(id, cached.preview);
    this.dispose(cached);
  }

  /**
   * The current snapshot, moved to be a host record's log at `dir` (importInto): the same epoch and seqs, so a phone
   * that holds the snapshot goes on from its place, and the transcript is not read a second time. Null when there is
   * no whole, current snapshot, or `dir` exists already, or the move failed: the caller imports instead.
   */
  private adopt(id: string, dir: string, now: () => number): EventLog | null {
    const cached = this.imported.get(id);
    const source = this.sources.get(id);
    if (!cached?.cursor || cached.preview || !source || fs.existsSync(dir)) return null;
    const fd = this.open(source.file);
    try {
      const stat = fs.fstatSync(fd);
      if (!(cached.size === stat.size && cached.mtime === stat.mtimeMs) && !this.extendSnapshot(id, cached, fd, stat)) return null;
    } finally { fs.closeSync(fd); }
    const { log, cursor } = cached;
    try {
      fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
      log.moveTo(dir);
    } catch (error) {
      // Left as the snapshot it was (a rename across volumes, say): the caller imports into `dir` instead.
      this.opts.log?.(`[import] ${id} snapshot not moved, importing again: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    this.imported.delete(id);
    // From here the log is the host's: its clock is the host's own (the import's is done), and `now` says it.
    cursor.clock.importing = false;
    log.setClock(now);
    this.handOverToTail(id, log, cursor.state);
    source.size = cursor.offset;
    return log;
  }

  /** The snapshot a phone may be reading, only while it still matches the transcript. Never builds one. */
  snapshot(id: string): EventLog | null {
    const cached = this.imported.get(id);
    const source = this.sources.get(id);
    if (!cached || !source) return null;
    try {
      const stat = fs.statSync(source.file);
      return cached.size === stat.size && cached.mtime === stat.mtimeMs ? cached.log : null;
    } catch { return null; }
  }

  private dispose(cached: Imported): void { cached.log.close(); fs.rmSync(cached.dir, { recursive: true, force: true }); }
  close(): void {
    for (const id of [...this.imported.keys()]) this.drop(id);
    for (const [id, job] of [...this.jobs]) this.cancelJob(id, job);
    for (const cached of this.subImports.values()) this.dispose(cached);
    this.subImports.clear();
    this.tasks.clear(); // a background task scan under way sees its entry gone and stops
    this.tailSubs.clear();
    this.tailCopies.clear();
    this.tailKeys.clear();
    this.agentMaps.clear();
    this.subScans.clear();
    if (this.temp) fs.rmSync(this.temp, { recursive: true, force: true });
    this.temp = null;
  }
}

/**
 * The transcript side of `DesktopSessions.reconvertFiles`, run in the worker thread: the lines of `file`
 * that name an id in `want` (and carry a file mark) converted with the current rules. `onLine` gets each
 * line's events with the bytes of the files that are delivered under their ids; every other image the
 * conversion meets (an inline picture) is hashed for its id and dropped.
 */
export async function reconvertTranscript(file: string, want: { lines: ReadonlySet<string>; calls: ReadonlySet<string> }, cwd: string, epoch: string, onLine: (bodies: EventBody[], data: Map<string, string>) => void | Promise<void>): Promise<void> {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  const marks = [Buffer.from("SendUserFile"), Buffer.from("[Image: source:")];
  const uuidKey = [Buffer.from('"uuid":"')];
  const callKeys = [Buffer.from('"id":"'), Buffer.from('"tool_use_id":"')];
  const stash = new Map<string, string>();
  const sink: ImageSink = data => { const id = imageBlobId(epoch, data); stash.set(id, data); return id; };
  try {
    await scanLinesAsync(fd, fs.fstatSync(fd).size, async line => {
      const r = record(line);
      if (!r || r.isSidechain === true) return;
      const content = object(r.message)?.content;
      const named = Array.isArray(content) && content.some(value => { const b = object(value); return want.calls.has(str(b?.id)) || want.calls.has(str(b?.tool_use_id)); });
      if (!want.lines.has(str(r.uuid)) && !named) return;
      // The tool summaries of this conversion are never read: only the files are.
      const bodies = transcriptEvents(line, cwd, () => "", sink).bodies;
      const data = new Map<string, string>();
      for (const delivered of deliveredFiles(bodies)) { const bytes = stash.get(delivered.id); if (bytes !== undefined) data.set(delivered.id, bytes); }
      stash.clear();
      await onLine(bodies, data);
    // The raw bytes decide what is decoded: a file mark, and one of the ids asked for as a value of its key.
    }, bytes => marks.some(mark => bytes.includes(mark)) && (carries(bytes, uuidKey, want.lines) || carries(bytes, callKeys, want.calls)));
  } finally { fs.closeSync(fd); }
}

/** Whether the raw line holds a `key` whose string value is one of `ids` (the line is not decoded). */
function carries(bytes: Buffer, keys: readonly Buffer[], ids: ReadonlySet<string>): boolean {
  if (!ids.size) return false;
  for (const key of keys) {
    for (let at = bytes.indexOf(key); at !== -1; at = bytes.indexOf(key, at + key.length)) {
      const from = at + key.length;
      const end = bytes.indexOf(34, from);
      if (end !== -1 && end - from <= 128 && ids.has(bytes.toString("latin1", from, end))) return true;
    }
  }
  return false;
}

const CHUNK = 1024 * 1024;
/** `scanLines` for a background pass: reads asynchronously and yields to the event loop after every
 * chunk, and decodes only the lines `wanted` (judged on the raw bytes) accepts. */
async function scanLinesAsync(fd: number, size: number, visit: (line: string) => void | Promise<void>, wanted: (line: Buffer) => boolean): Promise<void> {
  const read = promisify(fs.read);
  const buffer = Buffer.alloc(CHUNK);
  let parts: Buffer[] = [];
  for (let offset = 0; offset < size;) {
    const { bytesRead: n } = await read(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (!n) break;
    offset += n;
    const data = buffer.subarray(0, n);
    let start = 0;
    for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, start)) {
      const line = parts.length ? Buffer.concat([...parts, data.subarray(start, end)]) : data.subarray(start, end);
      parts = [];
      if (wanted(line)) await visit(line.toString("utf8"));
      start = end + 1;
    }
    if (start < n) parts.push(Buffer.from(data.subarray(start)));
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

// Streaming chunks, not readFileSync: no full-file buffer, even for a multi-GB transcript.
function scanLines(fd: number, size: number, visit: (line: string) => void, from = 0): number {
  const scanner = new LineScanner(fd, size, from);
  scanner.step(visit);
  return scanner.end;
}

/** `scanLines` that can stop once a time budget is spent and go on later from where it stopped (a background import). */
class LineScanner {
  private buffer = Buffer.alloc(WINDOW);
  // The unterminated end of a line is kept as slices and joined once, when its newline arrives: a
  // line many windows long is copied once, not once per window.
  private parts: Buffer[] = [];
  private carried = 0;
  private offset: number;
  private fd: number;
  private size: number;
  constructor(fd: number, size: number, from = 0) { this.fd = fd; this.size = size; this.offset = from; }

  /** Reads windows until the end, or until `budgetMs` is spent (checked after each window); true once all is read. */
  step(visit: (line: string) => void, budgetMs = Infinity): boolean {
    const until = budgetMs === Infinity ? Infinity : performance.now() + budgetMs;
    while (this.offset < this.size) {
      const n = fs.readSync(this.fd, this.buffer, 0, Math.min(this.buffer.length, this.size - this.offset), this.offset);
      if (!n) { this.size = this.offset; break; }
      this.offset += n;
      const data = this.buffer.subarray(0, n);
      let start = 0;
      for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, start)) {
        if (this.parts.length) {
          this.parts.push(data.subarray(start, end));
          const line = Buffer.concat(this.parts).toString("utf8");
          this.parts = [];
          this.carried = 0;
          visit(line);
        } else visit(data.toString("utf8", start, end));
        start = end + 1;
      }
      if (start < n) { this.parts.push(Buffer.from(data.subarray(start))); this.carried += n - start; }
      if (performance.now() >= until) return this.offset >= this.size;
    }
    return true;
  }

  /** The end of the last complete line read. An in-flight unterminated append is ignored until the next read. */
  get end(): number { return this.offset - this.carried; }
}

/** Where the first whole line at or after `at` starts (0 for the file's start). */
function lineStartAt(fd: number, at: number, size: number): number {
  if (at <= 0) return 0;
  const buffer = Buffer.alloc(64 * 1024);
  for (let offset = at - 1; offset < size;) {
    const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (!n) break;
    const newline = buffer.subarray(0, n).indexOf(10);
    if (newline !== -1) return offset + newline + 1;
    offset += n;
  }
  return size;
}
