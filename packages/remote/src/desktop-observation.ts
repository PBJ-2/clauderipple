// What a Claude app session's mod pushes about its own engine (activityV1): the wire shape and its validator only.
// The router checks a push with this before it relays it (router/src/admin.ts /api/phone-activity) and the host checks
// it again (local-control.ts /local/activity); the host folds it in activity-projection.ts. No imports beyond the
// protocol's types, so the router can take this file alone.
import type { ActivityPhase, ToolActivityState } from "./protocol.ts";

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

export interface ActivityPush {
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

/** The one push body a mod sends; anything else is refused, never guessed at. */
export function validActivityPush(raw: unknown): raw is ActivityPush {
  if (!isRecord(raw) || !only(raw, ["v", "session", "producer", "generation", "seq", "sentAt", "cwd", "status", "tools", "gap"])) return false;
  if (raw.v !== 1 || !isText(raw.session, 200) || typeof raw.producer !== "string" || !PRODUCER.test(raw.producer)) return false;
  if (!isTime(raw.generation) || !isTime(raw.seq) || !isTime(raw.sentAt)) return false;
  if (raw.cwd !== undefined && !isText(raw.cwd, 4096)) return false;
  if (raw.status !== undefined && !validStatus(raw.status)) return false;
  if (raw.tools !== undefined && (!Array.isArray(raw.tools) || raw.tools.length > ACTIVITY_TOOLS_MAX || !raw.tools.every(validTool))) return false;
  if (raw.gap !== undefined && raw.gap !== true) return false;
  return true;
}
