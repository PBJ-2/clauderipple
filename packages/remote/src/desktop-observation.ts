// What a Claude app session's mod pushes about its own engine (activityV1): the wire shape and its validator only.
// The router checks a push with this before it relays it (router/src/admin.ts /api/phone-activity) and the host checks
// it again (local-control.ts /local/activity); the host folds it in activity-projection.ts. The app's directory
// (appStateV1: /api/phone-appstate → /local/appstate → app-session-directory.ts) is checked here the same way. No imports
// beyond the protocol's types, so the router can take this file alone.
import type { ActivityPhase, AppDirectoryRow, AppSection, AppStateHello, AppStatePush, AppStateReport, ToolActivityState } from "./protocol.ts";

/** Largest push body, in bytes: a few dozen tool rows with their safe input fields. */
export const ACTIVITY_BODY_CAP = 64 * 1024;
/** Tool rows one push may carry; the mod coalesces to its newest state per call, so more means a gap. */
export const ACTIVITY_TOOLS_MAX = 64;
/** Input fields kept per call, and the longest string among them (the mod cuts before sending). */
export const ACTIVITY_INPUT_KEYS = 16;
export const ACTIVITY_INPUT_CHARS = 400;
export const ACTIVITY_CAPTION_CHARS = 200;

const PHASES: ReadonlySet<string> = new Set<ActivityPhase>(["requesting", "thinking", "responding", "building", "tool", "idle"]);
const STATES: ReadonlySet<string> = new Set<ToolActivityState>(["running", "done", "error", "interrupted"]);

/** A call's input as the mod sends it: top-level scalars only, strings cut, nothing that holds file bytes. */
export type ActivityInput = Record<string, string | number | boolean>;

export interface ActivityStatusPush {
  turnId: string;
  phase: ActivityPhase;
  startedAt: number;
  phaseAt: number;
  /** the call the phase is about: `building` (being written) or `tool` (running) */
  tool?: { id: string; name: string; input?: ActivityInput };
  /** the desktop spinner's words for this turn, or null when it is not drawn (or not this turn's) */
  caption?: string | null;
}

export interface ActivityToolPush {
  id: string;
  name: string;
  scope: string;
  turnId?: string;
  state: ToolActivityState;
  reason?: "denied";
  /** the call has no run time: a permission ask holds it (its clock starts again once answered), or it was refused */
  untimed?: true;
  startedAt?: number;
  endedAt?: number;
  input?: ActivityInput;
}

export interface LiveFragment {
  turnId: string;
  step: number;
  index: number;
  kind: "text" | "thinking";
  offset: number;
  text: string;
  startedAt: number;
}

export interface ActivityPush {
  /** Main-loop blocks, offsets in UTF-16 code units. Not part of a phone activity frame. */
  live?: LiveFragment[];
  v: 1;
  /** the CLI session id (`$.session.id()`) */
  session: string;
  /** one id per mod instance (a CLI process): the host follows the newest and refuses an older one's late pushes */
  producer: string;
  /** the mod's conversation generation (clear, resume, fork move it) */
  generation: number;
  /** counts up per producer: an earlier push arriving late is refused */
  seq: number;
  /** the mod's clock when it sent this (the same computer's clock as the host's) */
  sentAt: number;
  cwd?: string;
  /** the main turn's state now; null: no main turn runs */
  status?: ActivityStatusPush | null;
  tools?: ActivityToolPush[];
  /** the mod dropped rows it could not hold (a long outage): the transcript fills them in */
  gap?: true;
}

const ID = /^[\w.:-]{1,120}$/;
const PRODUCER = /^[\w-]{1,64}$/;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const isTime = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const only = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).every(key => keys.includes(key));

function validInput(value: unknown): value is ActivityInput {
  if (!isRecord(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > ACTIVITY_INPUT_KEYS) return false;
  return entries.every(([key, item]) => key.length > 0 && key.length <= 64 && (typeof item === "number" ? Number.isFinite(item) : typeof item === "boolean" || typeof item === "string" && item.length <= ACTIVITY_INPUT_CHARS));
}

function validStatus(value: unknown): value is ActivityStatusPush | null {
  if (value === null) return true;
  if (!isRecord(value) || !only(value, ["turnId", "phase", "startedAt", "phaseAt", "tool", "caption"])) return false;
  if (!isText(value.turnId, 120) || typeof value.phase !== "string" || !PHASES.has(value.phase) || !isTime(value.startedAt) || !isTime(value.phaseAt)) return false;
  if (value.caption !== undefined && value.caption !== null && !isText(value.caption, ACTIVITY_CAPTION_CHARS)) return false;
  if (value.tool !== undefined) {
    const tool = value.tool;
    if (!isRecord(tool) || !only(tool, ["id", "name", "input"]) || typeof tool.id !== "string" || !ID.test(tool.id) || !isText(tool.name, 200)) return false;
    if (tool.input !== undefined && !validInput(tool.input)) return false;
  }
  return true;
}

function validTool(value: unknown): value is ActivityToolPush {
  if (!isRecord(value) || !only(value, ["id", "name", "scope", "turnId", "state", "reason", "untimed", "startedAt", "endedAt", "input"])) return false;
  if (typeof value.id !== "string" || !ID.test(value.id) || !isText(value.name, 200) || !isText(value.scope, 120)) return false;
  if (typeof value.state !== "string" || !STATES.has(value.state)) return false;
  if (value.turnId !== undefined && !isText(value.turnId, 120)) return false;
  if (value.reason !== undefined && value.reason !== "denied") return false;
  if (value.untimed !== undefined && value.untimed !== true) return false;
  if (value.startedAt !== undefined && !isTime(value.startedAt)) return false;
  if (value.endedAt !== undefined && !isTime(value.endedAt)) return false;
  if (value.input !== undefined && !validInput(value.input)) return false;
  return true;
}

// ---- the app's directory (appStateV1, protocol.ts AppStatePush) ---------------------------------

/** Largest directory body, in bytes: a list read of APPSTATE_ROWS rows with their titles and folders. */
export const APPSTATE_BODY_CAP = 512 * 1024;
/** Rows one report may carry: the mod's list read (200) and its own row. */
export const APPSTATE_ROWS_MAX = 256;
export const APPSTATE_SECTIONS_MAX = 64;
const APP_ID = /^[\w-]{1,100}$/;
const LEASE = /^[\w-]{1,64}$/;
const MARKS: ReadonlySet<string> = new Set(["needs_input", "failed", "working", "unread", "idle", "unknown"]);
const SECTION_KINDS: ReadonlySet<string> = new Set(["pinned", "routines", "sessions", "manual", "other"]);

/** One directory row, its allowlisted fields only (the host also checks its own cache's rows with this when it reads them back). */
export function validAppRow(value: unknown): value is AppDirectoryRow {
  if (!isRecord(value) || !only(value, ["id", "title", "cwd", "archived", "activityAt", "state", "group", "pinned", "nestedUnder", "sideChat", "running", "live"])) return false;
  if (typeof value.id !== "string" || !APP_ID.test(value.id) || typeof value.archived !== "boolean" || typeof value.pinned !== "boolean") return false;
  if (value.title !== undefined && !(typeof value.title === "string" && value.title.length <= 200)) return false;
  if (value.cwd !== undefined && !isText(value.cwd, 1024)) return false;
  if (value.activityAt !== undefined && !isTime(value.activityAt)) return false;
  if (value.state !== undefined && !(typeof value.state === "string" && MARKS.has(value.state))) return false;
  if (value.group !== undefined && value.group !== null) {
    const group = value.group;
    if (!isRecord(group) || !only(group, ["id", "name"]) || typeof group.id !== "string" || !APP_ID.test(group.id) || typeof group.name !== "string" || group.name.length > 200) return false;
  }
  if (value.nestedUnder !== undefined && !(typeof value.nestedUnder === "string" && APP_ID.test(value.nestedUnder))) return false;
  if (value.sideChat !== undefined && value.sideChat !== true) return false;
  for (const key of ["running", "live"] as const) if (value[key] !== undefined && typeof value[key] !== "boolean") return false;
  return true;
}

export function validAppSection(value: unknown): value is AppSection {
  if (!isRecord(value) || !only(value, ["id", "kind", "name", "order", "collapsed", "shown", "count"])) return false;
  if (typeof value.id !== "string" || !APP_ID.test(value.id) || typeof value.kind !== "string" || !SECTION_KINDS.has(value.kind)) return false;
  if (typeof value.name !== "string" || value.name.length > 200 || typeof value.order !== "number" || !Number.isFinite(value.order)) return false;
  for (const key of ["collapsed", "shown"] as const) if (value[key] !== undefined && typeof value[key] !== "boolean") return false;
  if (value.count !== undefined && !isTime(value.count)) return false;
  return true;
}

function validHello(raw: Record<string, unknown>): raw is Record<string, unknown> & AppStateHello {
  if (!only(raw, ["v", "kind", "producer", "app", "cli", "noCli", "generation", "eligible", "lease", "epoch"])) return false;
  if (typeof raw.producer !== "string" || !PRODUCER.test(raw.producer)) return false;
  // The conversation is named whole or not at all (a mod's first hello names none): its CLI id, or that it has none now.
  const named = raw.app !== undefined || raw.cli !== undefined || raw.noCli !== undefined || raw.generation !== undefined || raw.eligible !== undefined;
  const cli = raw.noCli === undefined ? isText(raw.cli, 200) : raw.noCli === true && raw.cli === undefined;
  if (named && (typeof raw.app !== "string" || !APP_ID.test(raw.app) || !cli || !isTime(raw.generation))) return false;
  if (raw.eligible !== undefined && raw.eligible !== false) return false;
  if (raw.lease !== undefined && !(typeof raw.lease === "string" && LEASE.test(raw.lease))) return false;
  if (raw.epoch !== undefined && !(typeof raw.epoch === "string" && LEASE.test(raw.epoch))) return false;
  return true;
}

function validReport(raw: Record<string, unknown>): raw is Record<string, unknown> & AppStateReport {
  if (!only(raw, ["v", "kind", "producer", "epoch", "lease", "seq", "mode", "observedAt", "capped", "limit", "complete", "rows", "absent", "sections"])) return false;
  if (typeof raw.producer !== "string" || !PRODUCER.test(raw.producer) || typeof raw.epoch !== "string" || !LEASE.test(raw.epoch) || typeof raw.lease !== "string" || !LEASE.test(raw.lease)) return false;
  if (!isTime(raw.seq) || raw.seq < 1 || (raw.mode !== "full" && raw.mode !== "delta") || !isTime(raw.observedAt) || typeof raw.capped !== "boolean" || !isTime(raw.limit)) return false;
  const complete = raw.complete;
  if (!isRecord(complete) || !only(complete, ["rows", "sections"]) || typeof complete.rows !== "boolean" || typeof complete.sections !== "boolean") return false;
  if (!Array.isArray(raw.rows) || raw.rows.length > APPSTATE_ROWS_MAX || !raw.rows.every(validAppRow)) return false;
  if (new Set(raw.rows.map(row => row.id)).size !== raw.rows.length) return false;
  // Ids no longer in the list: a delta's alone, each once, none of them a row it carries.
  if (raw.absent !== undefined) {
    const absent = raw.absent;
    if (raw.mode !== "delta" || !Array.isArray(absent) || absent.length > APPSTATE_ROWS_MAX || !absent.every(id => typeof id === "string" && APP_ID.test(id))) return false;
    const carried = new Set(raw.rows.map(row => row.id));
    if (new Set(absent).size !== absent.length || absent.some(id => carried.has(id as string))) return false;
  }
  if (raw.sections !== undefined && (!Array.isArray(raw.sections) || raw.sections.length > APPSTATE_SECTIONS_MAX || !raw.sections.every(validAppSection))) return false;
  return true;
}

/**
 * The two bodies a mod sends about the app's directory (protocol.ts AppStatePush). The field lists are an allowlist:
 * a body with any other field (a pid, a link, a mode, the MCP text) is refused, never trimmed and passed on.
 */
export function validAppStatePush(raw: unknown): raw is AppStatePush {
  if (!isRecord(raw) || raw.v !== 1) return false;
  return raw.kind === "hello" ? validHello(raw) : raw.kind === "report" ? validReport(raw) : false;
}

/** The one push body a mod sends; anything else is refused, never guessed at. */
export function validActivityPush(raw: unknown): raw is ActivityPush {
  if (!isRecord(raw) || !only(raw, ["v", "session", "producer", "generation", "seq", "sentAt", "cwd", "status", "tools", "gap", "live"])) return false;
  if (raw.live !== undefined && (!Array.isArray(raw.live) || raw.live.length > 16 || !raw.live.every(block =>
    isRecord(block) && only(block, ["turnId", "step", "index", "kind", "offset", "text", "startedAt"]) && isText(block.turnId, 120) &&
    isTime(block.step) && isTime(block.index) && isTime(block.offset) && isTime(block.startedAt) &&
    (block.kind === "text" || block.kind === "thinking") && isText(block.text, 8192)))) return false;
  if (raw.v !== 1 || !isText(raw.session, 200) || typeof raw.producer !== "string" || !PRODUCER.test(raw.producer)) return false;
  if (!isTime(raw.generation) || !isTime(raw.seq) || !isTime(raw.sentAt)) return false;
  if (raw.cwd !== undefined && !isText(raw.cwd, 4096)) return false;
  if (raw.status !== undefined && !validStatus(raw.status)) return false;
  if (raw.tools !== undefined && (!Array.isArray(raw.tools) || raw.tools.length > ACTIVITY_TOOLS_MAX || !raw.tools.every(validTool))) return false;
  if (raw.gap !== undefined && raw.gap !== true) return false;
  return true;
}
