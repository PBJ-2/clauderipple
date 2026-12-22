// Sessions are the host's. Each one is a Claude Code process driven through the Agent SDK in
// a folder and on a model the phone chose, sent through the router like any CLI (ARCHITECTURE
// §1: HTTPS_PROXY + NODE_EXTRA_CA_CERTS — not ANTHROPIC_BASE_URL, which the router's proxy port
// answers 405; measured 2026-10-11, docs/specs/2026-10-11-ripple-remote-ux.md). Everything a
// phone may need later goes into the session's event log before it goes to any socket.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { EventLog } from "./eventlog.ts";
import { repairRefusedFiles } from "./file-repair.ts";
import { narrationBody } from "./narration.ts";
import { genericBlocks } from "./generic-items.ts";
import { shownPlan, TaskPlan } from "./task-plan.ts";
import { BackgroundActivity, resumedAgentId } from "./background-activity.ts";
import type { ActivityPush, LiveFragment } from "./desktop-observation.ts";
import type { ActivityStore, PushOutcome } from "./activity-projection.ts";
import { toolInput } from "./tool-details.ts";
import type { PushContext } from "./push-content.ts";
import type { PushEvent } from "./protocol.ts";
import { attachmentContent, fileImages, messageContent, sessionFileTool, unshownFiles, type InputBlock } from "./images.ts";
import { APP_VIEW, LEGACY_LAST_SEQ, ATTACHMENT_CAP, ATTACHMENT_COUNT, INLINE_CAP, WATCH_IDLE_MS, WATCH_QUESTION_MS, type Attachment, type ImagePart, type SessionFile, type SendBehavior } from "./protocol.ts";
import { artifactOf } from "./artifact.ts";
import { DesktopSessions, streamKey, type DesktopProcess, type TurnWrapUp } from "./desktop.ts";
import { firstSentence, STATUS_CAP, WRAP_TOOL, wrapUpFields } from "./wrap-up.ts";
import { boardApproval, boardEnd, boardResult, type BoardRequest, type TurnEnd } from "./board.ts";
import { appRowSummary, awaitsAppRow, DesktopSidebar, PHONE_GROUP, type SidebarOptions } from "./sidebar.ts";
import type { AppAuthority, AppSessionDirectory } from "./app-session-directory.ts";
import { BridgeAuthError, BridgeClient, bridgeCreateNotCreated, bridgeWriteUnknown, CLI_NOT_LOGGED_IN, CodedError, DESKTOP_HANDOFF_LOGIN, DESKTOP_BLOCKED, DESKTOP_BUSY, DESKTOP_BUSY_NOW, DESKTOP_MOD_OFFLINE, DESKTOP_MOD_OFFLINE_SEND, DESKTOP_WAITING, DesktopBlockedError, DesktopBusyError, isLoginRefusal, object, permissionSuppression, SettingsBlockedError, slashCommands, type BridgeFrame } from "./bridge-client.ts";
import { APPROVAL_LOCAL_REASON, APPROVAL_WAIT_MS, Approvals, type ApprovalAnswer, type ApprovalState } from "./mod-approval.ts";
import type { HandoffRunner } from "./handoff.ts";
import { isDirectory, macConsent, readableFolder } from "./folders.ts";
import { readJson, writeFileAtomic, writeFileAtomicAsync } from "./fsutil.ts";
import { createWorktree } from "./worktree.ts";
import { MessageReceipts, OutcomeUnknownError } from "./receipts.ts";
import { SessionSettings, sessionPermissionRules } from "./session-controls.ts";
import type { BridgePermissionRequest } from "./bridge-client.ts";
import type { SessionControls, SettingsResult } from "./protocol.ts";

interface BridgePending {
  id: string; input: Record<string, unknown>; toolUseId: string;
  rules: ReturnType<typeof sessionPermissionRules>;
}
import { SendQueue, WithdrawnError, type QueueItem } from "./queue.ts";
import { ModInbox, type ModOffer, type ModOutcome, type ModReason } from "./mod-inbox.ts";
import { modPhotoText, readModPhotoText, removeModPhotos, writeModPhotos } from "./mod-photos.ts";
import { SettingsJobs, settingsEffort, settingsModel, type SettingsJob, type SettingsJobOutcome } from "./settings-jobs.ts";
import { DesktopSettings, type AppPlace, type AppSettings } from "./desktop-settings.ts";
import { DESKTOP_STARTING, LAUNCH_BACKGROUND, LAUNCH_CAP, LAUNCH_OFFER_MS, LAUNCH_PROMPT_MAX, LAUNCH_REFUSED, LAUNCH_REFUSED_COOLDOWN_MS, LAUNCH_RESTARTED, LAUNCH_RESULT_MS, LAUNCH_SETTINGS_DIFFER, LAUNCH_TITLE_MAX, LAUNCH_UNKNOWN, LAUNCH_ADOPTION_MS, LAUNCH_ADOPTION_GIVE_UP_MS, LaunchOffers, launchEnded, launchSummary, type LaunchDecline, type LaunchOffer, type LaunchResultBody, type LaunchState } from "./desktop-create.ts";
import type { Decision, PermissionQueue } from "./permissions.ts";
import { PERMISSION_MODES, type AlertBody, type Attention, type AttentionReason, type PermissionMode, type Question, type Effort, type EventBody, type Figures, type Isolation, type SessionEvent, type SessionState, type SessionSummary, type ToolCall } from "./protocol.ts";
import type { RouterClient } from "./router.ts";

// ---- the slice of the Agent SDK this file relies on (typed loosely so tests can fake it) ----

export interface SdkUserMessage { type: "user"; message: { role: "user"; content: string | InputBlock[] }; parent_tool_use_id: null; session_id: string; uuid?: string; origin?: { kind: "human" } }
export interface SdkQuery extends AsyncIterable<Record<string, unknown>> {
  interrupt(): Promise<unknown>;
  setModel(model?: string): Promise<void>;
  setPermissionMode(mode: PermissionMode): Promise<void>;
  close(): void;
  /** The launcher resolves this only after the transcript writer has exited. */
  processExited?: Promise<void>;
}
export type PermissionAnswer =
  | { behavior: "allow"; updatedInput?: Record<string, unknown>; updatedPermissions?: unknown[] }
  | { behavior: "deny"; message: string; interrupt?: boolean };
export type CanUseTool = (tool: string, input: Record<string, unknown>, opts: { signal: AbortSignal; suggestions?: unknown[]; suppressAlwaysAllowRule?: boolean; title?: string; decisionReason?: string; toolUseID?: string }) => Promise<PermissionAnswer>;
export type QueryFn = (params: { prompt: AsyncIterable<SdkUserMessage>; options: Record<string, unknown> }) => SdkQuery;

interface AppSettingsGuard {
  jobId: string;
  model: string;
  effort: Effort | null;
  baselineEffort: string | undefined;
  outcome: "pending" | "applied" | "failed";
  modelObserved?: boolean;
  effortObserved?: boolean;
}

interface SessionRecord {
  id: string;
  sdkSessionId: string | null;
  cwd: string;
  model: string;
  effort: Effort | null;
  permissionMode?: PermissionMode;
  prePlanMode?: PermissionMode;
  /** The initial launch allowance is immutable; mode changes must not add a bypass flag. */
  bypassAllowed?: boolean;
  /** Confirmed next-turn settings outrank historical assistant/user transcript metadata. */
  confirmedSettings?: Omit<SettingsResult, "status" | "errors" | "pending">;
  /** When `confirmedSettings.permissionMode` was confirmed: a mode said later than this stands over it (modeInForce). */
  modeConfirmedAt?: number;
  title: string;
  createdAt: number;
  updatedAt: number;
  state: SessionState;
  createdBy: string;
  contextWindow: number | null;
  /** Missing on older host records; desktop continuations are explicitly excluded. */
  desktopHandoff?: "pending" | "opening" | "attempted" | "failed" | "excluded";
  desktopHandoffRetryAt?: number;
  desktopHandoffAttempts?: number;
  desktopHandoffError?: string;
  /** The "not shown in the Claude app" notice was written; it is written once, restart or not. */
  desktopHandoffUnavailableNoted?: boolean;
  desktopBridge?: boolean;
  /** Environment-created sessions have a bridge identity before Desktop assigns a CLI id. */
  environmentBridgeId?: string;
  environmentCreateUnknown?: boolean;
  /** A create with no text whose environment start failed (its permission mode not confirmed, or its worker never
   * answered): the first message that follows is held in the queue with this reason, as a create's own text is. */
  environmentFirstHeld?: string;
  /** The message that refusal went to, and when: the phone sends it again under the same id when the
   * refusal was lost with its connection, and that replay is refused the same way (ENVIRONMENT_REPLAY_MS). */
  environmentRefused?: { id: string; reason: string; at: number };
  appSettingsBirthRequested?: boolean;
  appSettingsGuard?: AppSettingsGuard;
  /**
   * The permission mode the phone had when the session was handed to the Claude app, still to be applied there: `claude
   * --desktop --resume` carries no mode, so the app opens the session in its own. Saved with the record so a host restart
   * before it lands does not drop it; `issued` marks that the change was already asked for (never asked twice). `at` is the
   * handoff's time, for the limits on waiting for a bridge or the mod.
   */
  appModeToApply?: { mode: PermissionMode; at: number; issued?: boolean };
  transcriptOffset?: number;
  /** A desktop-first create (desktop-create.ts): the Claude app session a parent's mod started for this record. */
  desktopLaunch?: LaunchState;
  /**
   * A side chat (`op: "side_chat"`, sideChatV1): a question about `parent` asked without adding to its conversation. Its
   * first turn forks the parent's conversation `from` (the CLI id it had then: SDK resume with forkSession), so it sees
   * everything said so far while the parent's transcript is only read; later turns continue the fork. It is the host's
   * own session (never handed to the Claude app) and, as the PC does with its /btw side chats, never listed.
   */
  sideChat?: { parent: string; from: string };
}

interface Live {
  query: SdkQuery;
  ready: Promise<void>;
  input: Inbox;
  abort: AbortController;
  /** Text deltas waiting to be written (coalesced, ~80 ms). */
  buffer: { msg: string; text: string; thinking?: { block: number; text: string } } | null;
  flushTimer: ReturnType<typeof setTimeout> | null;
  /** Content blocks of the API message being streamed, merged across the SDK's per-block messages. */
  current: { msg: string; text: string; images?: ImagePart[]; files?: SessionFile[]; tools: ToolCall[]; model: string; thinkingBlocks: number[]; nextThinkingBlock: number;
    /** blocks of this message the SDK's earlier messages carried: an unfamiliar block's place in the whole message */
    blocks?: number } | null;
  /** Task/Agent tool ids → their subagent while it runs */
  subs: Map<string, { description: string; model: string | null; steps: number; parent?: string; /** started in the background: the call asked for it, or its launch result was async */ background?: boolean }>;
  /** Background workers a notification has ended, kept for the notifications that come again. */
  ended: Map<string, { description: string; model: string | null; steps: number; parent?: string; background?: boolean }>;
  turnStart: number;
  restartAfterTurn: boolean;
  retried: boolean;
  interrupted: boolean;
  /** Inputs still owed a result, including ones the SDK already read into its own queue. */
  pendingMessages: SdkUserMessage[];
  /** The SDK query exists (start() makes it after the router's status): until then nothing writes the conversation. */
  started: boolean;
}

export interface SessionsOptions {
  dir: string;
  router: Pick<RouterClient, "status" | "figures">;
  permissions: PermissionQueue;
  queryFn: QueryFn;
  claudePath?: string;
  handoff?: HandoffRunner;
  log?: (line: string) => void;
  onEvent: (session: string, event: SessionEvent, coalesced?: boolean) => void;
  onSessions: () => void;
  /** A turn finished/failed, or an approval is waiting, on a Mac session the host is not tailing.
   * Fired only while `away`, and never appended to a log (main sends it to the pushes). */
  onAlert?: (session: string, body: AlertBody) => void;
  /** Whether the Mac is away (screen locked, or no input for a while). Missing: never alert. */
  away?: () => Promise<boolean>;
  /** Claude app sessions became unreachable for the whole host (the Mac's Claude login), or reachable again (null). */
  onDesktopProblem?: (problem: string | null) => void;
  /** A host-run turn found the Claude Code CLI's own login missing or expired, or a later turn
   * worked (null). The same computer's login as `onDesktopProblem`, so main shares one notice. */
  onLoginProblem?: (problem: string | null) => void;
  /** A record's id now names another conversation, at CLI session id `cli` (a /clear in place the host followed):
   * what was held of the one before under that id (live activity) is not this one's. */
  onConversation?: (session: string, cli: string) => void;
  /** Record `from` was folded into record `to` (one app session, one row): nothing of `from` is served any more, and
   * phones attached to it follow the list's `supersedes` to `to`. */
  onRetired?: (from: string, to: string) => void;
  now?: () => number;
  coalesceMs?: number;
  /** Enabled by main; tests can use an isolated synthetic projects directory. */
  desktopProjects?: string;
  desktopSidebar?: SidebarOptions;
  desktopProcesses?: () => string;
  desktopRegistry?: () => Map<string, DesktopProcess>;
  /** Test boundary for the Claude Code CLIs alive outside the Claude app. */
  desktopExternalRegistry?: () => Map<string, DesktopProcess>;
  bridgeClient?: BridgeClient;
  /** Test boundary for the app's data directory and bounded attachment wait. */
  environmentRoot?: string;
  environmentWaitMs?: number;
  environmentPollMs?: number;
  environmentModeMs?: number;
  modOfferMs?: number;
  modResultMs?: number;
  /** How long a session offer's call may stay open before the phone is told it waits (default OFFER_GRACE_MS). */
  offerGraceMs?: number;
  /** How long a claimed slash command may run before the host stops waiting for its result (default 15 minutes). */
  modCommandResultMs?: number;
  /** Desktop-first create: how long a launch offer waits for its parent's mod, and a claimed launch for its result. */
  launchOfferMs?: number;
  launchResultMs?: number;
  /** How long a started child may take to show its CLI and first message before the create is said unknown. */
  launchAdoptionMs?: number;
  /** How long Send Now waits for the mod's result before it answers that the message is on its way (default 12 s). */
  sendNowResultMs?: number;
  /** How long a mode change through the bridge waits for the mod to read the new mode back (default 4 s). */
  modeReadbackMs?: number;
  /** How long one lane item may hold the items behind it (default LANE_ITEM_MS, 15 s); tests shorten it. */
  laneItemMs?: number;
  settingsJobExpiryMs?: number;
  /** Optional file-notification boundary; polling remains authoritative when unavailable. */
  watchTranscript?: (id: string, changed: () => void, failed: (error: unknown) => void) => (() => void) | null;
  /** Each list as it was projected, for the app directory's shadow comparison (phase 3): it reads, never changes, the list. */
  onListed?: (rows: readonly SessionSummary[]) => void;
  /** The Claude app's own directory as its sessions' mods report it (phase 3, package 3): a fresh row gives its session's
   * list state to an appStateV1 client (appAuthority, APP_VIEW), never to an older one, a push or a send guard. None:
   * today's file-based paths alone. */
  appDirectory?: Pick<AppSessionDirectory, "authority" | "confirmedAt">;
}

/** An async iterable the SDK reads user messages from; a session's query lives as long as it. */
class Inbox implements AsyncIterable<SdkUserMessage> {
  private queue: SdkUserMessage[] = [];
  private waiting: ((r: IteratorResult<SdkUserMessage>) => void) | null = null;
  private done = false;
  push(m: SdkUserMessage): void {
    if (this.done) return;
    if (this.waiting) { const w = this.waiting; this.waiting = null; w({ value: m, done: false }); } else this.queue.push(m);
  }
  close(): void {
    this.queue = [];
    this.done = true;
    if (this.waiting) { const w = this.waiting; this.waiting = null; w({ value: undefined, done: true }); }
  }
  [Symbol.asyncIterator](): AsyncIterator<SdkUserMessage> {
    return {
      next: () => {
        const m = this.queue.shift();
        if (m) return Promise.resolve({ value: m, done: false });
        if (this.done) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => { this.waiting = resolve; });
      },
    };
  }
}

/** Routed models take their effort as `model@level`, which the router reads (ARCHITECTURE §3a); Claude models take the SDK's own option. */
function isClaudeModel(model: string): boolean { return model.startsWith("claude-") || /^(opus|sonnet|haiku)(\[1m\])?$/.test(model); }

export function modelArg(model: string, effort: Effort | null): { model: string; effort?: Effort } {
  // Claude Code's own aliases (router.ts offers them when no anthropic provider is declared) are
  // Claude models too: `opus@high` would reach Anthropic as a model nobody has.
  if (isClaudeModel(model)) return effort && ["low", "medium", "high", "xhigh", "max"].includes(effort) ? { model, effort } : { model };
  return { model: effort ? `${model}@${effort}` : model };
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const oneLine = (s: string, n = 200): string => { const l = s.split("\n").find((x) => x.trim()) ?? ""; return l.length > n ? l.slice(0, n - 1) + "…" : l; };
/** How far before a launch's claim a transcript may say it began and still be taken as possibly its child's (launchOwnsCli). */
const LAUNCH_CLOCK_SLACK_MS = 5_000;
/** Whether a folder is `base` itself: the same path, or the same real folder (another spelling or a link to it). */
function sameFolder(base: string): (other: string) => boolean {
  const real = (value: string): string | null => { try { return fs.realpathSync(value); } catch { return null; } };
  const resolved = path.resolve(base);
  const baseReal = real(resolved);
  return other => { const value = path.resolve(other); return value === resolved || baseReal !== null && real(value) === baseReal; };
}

function relativeToCwd(file: string, cwd: string): string {
  if (!file || !path.isAbsolute(file)) return file;
  const relative = path.relative(cwd, file);
  if (!relative) return ".";
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) ? relative : file;
}

/** The Claude app's own tool that starts or offers another session. */
const START_SESSION_TOOL = "mcp__ccd_session__start_session";
/**
 * How long a session offer's call stays open before it counts as a card waiting for the person. A card-less offer
 * returns 23–43 ms after its call (seven transcripts, 2026-11-17..12-21), and the Remote Control request relayed for any
 * offer is withdrawn by about 0.62 s after the call (host.log): 1.5 s clears both with room for a busy Mac, while the
 * person, who has a card to answer, waits that much longer for the push.
 */
const OFFER_GRACE_MS = 1_500;
/** How long a session offer's process must stay missing, over two polls, before its waits and cards are closed. */
const OFFER_GONE_MS = 1_000;

/**
 * A start_session call with `initiation: "offer"`. The Claude app allows the call by its own server policy (the
 * transcript's `permissionDecision` reads `ruleSource: "mcpServerPolicy"`, for a card answered or none shown alike), and
 * only then decides, inside the call, whether to ask: with the person's "always here" setting (or nobody at its composer)
 * the call returns at once ("No card was shown", `ccdSideSessionResult.outcome: "no_card"`, 23–43 ms after the call in
 * transcripts 2026-11-17..12-21); otherwise it shows its "New session" / "Do it here" card and the call waits for the
 * pick. So the permission request Remote Control relays for it is settled before it arrives (it came 0.4–0.6 s after the
 * call and was withdrawn 15–30 ms later, host.log 2026-12-18/21) and is never the phone's to answer: approving it would
 * choose neither button, and denying it would refuse the offer outright ("User rejected tool use"). The pick has no
 * relay: the app answers it from its own window only. A call still open after OFFER_GRACE_MS is a card waiting for the
 * person, and the phone is told so (Sessions.offerGraceEnded); the phone answers it at the Mac.
 */
export function isSessionOffer(tool: string, input: Record<string, unknown> | null | undefined): boolean {
  return tool === START_SESSION_TOOL && input?.initiation === "offer";
}

/** One line a person reads to know what a tool call does. */
export function summarize(tool: string, input: Record<string, unknown>, cwd: string): string {
  const rel = (file: string): string => relativeToCwd(file, cwd);
  switch (tool) {
    case "Bash": return oneLine(str(input.command));
    case "Read": case "Write": case "Edit": case "MultiEdit": return rel(str(input.file_path));
    case "NotebookEdit": return rel(str(input.notebook_path));
    case "Glob": return str(input.pattern);
    case "Grep": return `${str(input.pattern)}${input.path ? "  " + rel(str(input.path)) : ""}`;
    case "WebFetch": return str(input.url);
    case "WebSearch": return str(input.query);
    case "Task": case "Agent": return oneLine(str(input.description));
    case "SendUserFile": {
      const files = (Array.isArray(input.files) ? input.files : []).filter((f): f is string => typeof f === "string").map(rel);
      return oneLine([...files, str(input.caption)].filter(Boolean).join(", "));
    }
    // The title is known only from the result; until then the call's own description, never the local file.
    // A read, list or delete has neither: it says its action and the page it acts on.
    case "Artifact": return oneLine(str(input.title) || str(input.description) || [str(input.action), str(input.url)].filter(Boolean).join(" "));
    case "AskUserQuestion": return oneLine(str(object(Array.isArray(input.questions) ? input.questions[0] : null)?.question));
    // What the session is for, never its `initiation`, `context` or `target` (enum words like "offer" that come first).
    case START_SESSION_TOOL: return oneLine(str(input.title) || str(input.prompt));
    case "ExitPlanMode": return oneLine(str(input.plan));
    case "EnterPlanMode": return "";
    case "TodoWrite": return Array.isArray(input.todos) ? `${input.todos.length}` : "";
    default: {
      const first = Object.values(input).find((v) => typeof v === "string") as string | undefined;
      return first ? oneLine(first) : oneLine(JSON.stringify(input), 120);
    }
  }
}

/** What the permission card shows in full: the command, the change, or the arguments. */
export function permissionDetail(tool: string, input: Record<string, unknown>, cwd: string): string {
  if (tool === "Bash") return str(input.command);
  if (tool === "Edit") return `${summarize(tool, input, cwd)}\n- ${str(input.old_string).split("\n").join("\n- ")}\n+ ${str(input.new_string).split("\n").join("\n+ ")}`;
  if (tool === "Write") return `${summarize(tool, input, cwd)}\n+ ${str(input.content).split("\n").join("\n+ ")}`;
  if (tool === "MultiEdit" && Array.isArray(input.edits)) return input.edits.map(edit => permissionDetail("Edit", { ...object(edit), file_path: input.file_path }, cwd)).join("\n\n");
  if (tool === "ExitPlanMode") return str(input.plan);
  return JSON.stringify(input, null, 2);
}

function questionInputs(input: Record<string, unknown>): Question[] {
  if (!Array.isArray(input.questions)) throw new Error("Invalid AskUserQuestion input");
  return input.questions.map(value => {
    const q = object(value);
    if (!q || typeof q.question !== "string" || typeof q.header !== "string" || typeof q.multiSelect !== "boolean" || !Array.isArray(q.options)) throw new Error("Invalid AskUserQuestion question");
    const options = q.options.map(value => {
      const option = object(value);
      if (!option || typeof option.label !== "string" || typeof option.description !== "string") throw new Error("Invalid AskUserQuestion option");
      return { label: option.label, description: option.description };
    });
    return { question: q.question, header: q.header, multiSelect: q.multiSelect, options };
  });
}

/**
 * The card a Remote Control request deserves: a plan, a question the phone can answer, or a plain
 * tool approval — the same split the host's own canUseTool makes. A question input the phone cannot
 * render stays a tool card (the request is still answerable) rather than failing the stream.
 */
function bridgeRequest(tool: string, input: Record<string, unknown>): { requestKind: "tool" | "plan" | "question"; questions?: Question[] } {
  if (tool === "ExitPlanMode") return { requestKind: "plan" };
  if (tool !== "AskUserQuestion") return { requestKind: "tool" };
  try { return { requestKind: "question", questions: questionInputs(input) }; } catch { return { requestKind: "tool" }; }
}

/** Room for a card's text in one event line (64 KiB), less what the event's other fields take. */
const CARD_BYTES = 60 * 1024;

/**
 * Whether a question's or a plan's card reaches the phone whole. The event log keeps a string over INLINE_CAP
 * characters as a blob (the web client shows only its preview) and cuts any field that still makes the line too
 * long in bytes, which Korean text reaches at about a third of INLINE_CAP. Other tools are not asked here.
 */
function wholeOnPhone(tool: string, input: Record<string, unknown>, cwd: string): boolean {
  if (tool !== "AskUserQuestion" && tool !== "ExitPlanMode") return true;
  const detail = permissionDetail(tool, input, cwd);
  if (detail.length > INLINE_CAP) return false;
  const { questions } = bridgeRequest(tool, input);
  return Buffer.byteLength(JSON.stringify({ input: detail, questions, summary: summarize(tool, input, cwd) })) <= CARD_BYTES;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One id may only ever name one message. This is the content a receipt remembers, so a reused id
 * with other words or other files is refused instead of being answered with a success. */
const SAME_ID_OTHER_CONTENT = "같은 메시지 ID에 다른 내용이 이미 접수되었습니다. 새 메시지로 다시 보내 주세요.";
/** The first message of a session the app is starting through its folder environment (2026-10-27). */
const ENVIRONMENT_STARTING = "Claude 앱에서 세션을 시작하고 있습니다.";
const ENVIRONMENT_UNKNOWN = "Claude 앱에서 세션 생성이나 첫 메시지 전송 결과를 확인할 수 없습니다. Claude 앱에서 확인한 뒤 대기 중인 메시지를 다시 보내거나 삭제해 주세요.";
const MOD_UNKNOWN = "Claude 앱에 메시지가 전송되었는지 확인할 수 없습니다. Claude 앱에서 확인한 뒤 필요하면 다시 보내 주세요.";
/** Send Now of a message the engine refused because a Stop stands in the session: nothing was sent, and it stays queued. */
const MOD_STOPPED = "Claude 앱에서 이 세션의 작업이 중지된 상태여서 메시지를 전송하지 못했습니다. Claude 앱에 메시지를 직접 입력하면 대기 중인 휴대폰 메시지가 자동으로 전송됩니다.";
/** After a Stop's refusal, the first retry (a definite non-delivery, so safe) waits this long; each later one twice as long, up to STOPPED_PROBE_MAX_MS. */
const STOPPED_PROBE_MS = 30_000;
const STOPPED_PROBE_MAX_MS = 5 * 60_000;
/** Send Now waits this long for the mod's result: under the 15 s the phone waits for any answer (client.ts). */
const SEND_NOW_RESULT_MS = 12_000;
/**
 * A steer the mod claimed and has not reported on after this long is listed as waiting for the turn: the engine
 * holds it until the turn's next step, and a turn with no tool call to come has none, so it goes only once the
 * turn ends (experiment 1b, s2a: 8 s with `queue=[]`). Shorter waits stay unlisted: one the turn takes between
 * two tool calls is in within about a second (s2b), and listing it drew a row that vanished a beat later.
 */
const STEER_LISTED_MS = 2_000;
/** How long a mode change through the bridge waits for the mod to read the new mode back: two of its 1.5 s polls and some. */
const MODE_READBACK_MS = 4_000;
/** What a mode read-back leaves of the lane's deadline, for the answer to go out before the lane ends it. */
const MODE_READBACK_MARGIN_MS = 500;
/** A handed-off session's mode is applied once its app session has a bridge. Without the mod's report of the app's own mode, how long to wait for one before asking blind. */
const APP_MODE_MOD_GRACE_MS = 20_000;
/** How long after the handoff a bridge may take to appear (Remote Control off in the app: never) before the phone is told the mode was not applied. */
const APP_MODE_GIVE_UP_MS = 5 * 60_000;
const APP_MODE_FAILED = "Claude 앱에 권한 모드를 적용하지 못했습니다. Claude 앱에서 직접 변경해 주세요.";
const APP_MODE_UNKNOWN = "Claude 앱에 권한 모드가 적용되었는지 확인할 수 없습니다. Claude 앱에서 확인한 뒤 필요하면 직접 변경해 주세요.";
const ENVIRONMENT_MODE = "선택한 권한 모드를 Claude 앱에 적용하지 못해 첫 메시지를 전송하지 않았습니다. Claude 앱에서 권한 모드를 확인한 뒤 다시 보내 주세요.";
const APP_STOP = "이 세션은 Claude 앱에서 실행 중입니다. Claude 앱에서 직접 중지해 주세요.";
/** The stricter permission mode the person picked was not confirmed by the app's worker. */
class EnvironmentModeError extends Error {}
/** How long (and how many) ids a session lists as withdrawn from its queue: as long as a phone keeps the bubble (its 10 minutes). */
const WITHDRAWN_KEEP_MS = 10 * 60_000;
const WITHDRAWN_MAX = 20;
/** How long a photo a phone uploaded is kept for the send that names it when its session's log starts over or is
 * folded into another (a send waits in its session's lane for seconds; a phone's upload expires after 5 minutes). */
const UPLOAD_KEEP_MS = 15 * 60_000;
/** How many folded record ids the list state keeps, newest last (a fold is rare: one per app session's duplicate). */
const RETIRED_MAX = 256;
const MOD_CLAIMED ="Claude 앱에서 메시지를 처리하고 있습니다. 처리가 완료된 후 다시 시도해 주세요.";
/** A Claude Code CLI outside the app (a terminal, Paseo) holds the session: nothing may queue for it or resume it (#171). */
const DESKTOP_EXTERNAL = "이 세션은 터미널 등 Claude 앱 외부에서 실행 중이어서 메시지를 보낼 수 없습니다. 해당 프로그램에서 실행 중인 Claude Code를 종료한 뒤 다시 시도해 주세요.";
/** A /clear the mod ran in place failed before the app reported its new session. */
const modCommandFailed = (name: string): string => `Claude 앱에서 /${name} 명령을 실행하지 못했습니다. 명령 이름이 맞는지 확인한 뒤 다시 보내 주세요.`;
/** A photo the host could not hand to the app session as a file (not PNG/JPEG/GIF/WebP, or over 8 MB). */
const MOD_PHOTO_FAILED = "사진을 Claude 앱에 전달하지 못했습니다. 사진이 PNG, JPEG, GIF, WebP 형식이고 8MB 이하인지 확인한 뒤 다시 보내 주세요.";
/** A command whose result never reached the host: it may have run, so the message is not marked sent and a resend is the person's call. */
const modCommandUnknown = (name: string): string => `/${name} 명령의 실행 결과를 확인하지 못했습니다. Claude 앱에서 명령이 실행됐는지 확인한 뒤, 실행되지 않았다면 다시 보내 주세요.`;
const MOD_CLEAR_FAILED = "Claude 앱에서 대화를 비우지 못했습니다. Claude 앱 상태를 확인한 뒤 대기 중인 메시지를 다시 전송해 주세요.";
/** The approval the phone can no longer give: the Mac answered it first. */
const APPROVAL_LOCAL = "Claude 앱에서 이 승인 요청을 이미 처리했습니다. 휴대폰에서는 승인할 수 없습니다.";
/** Shown on the phone's session while an approval waits at the Mac (the phone holds none). */
const APPROVAL_AT_MAC = "승인 요청이 컴퓨터의 Claude 앱에 표시되었습니다. Claude 앱에서 승인해 주세요.";
/** A session offer is picked only on the Claude app's own card ("New session" / "Do it here"): the phone cannot answer it. */
const OFFER_AT_COMPUTER = "새 세션 제안이 컴퓨터의 Claude 앱에 표시되었습니다. Claude 앱에서 선택해 주세요.";
const APPROVAL_DENIED = "The user denied this from their phone.";
/** A session id the CLI itself writes: a UUID. The phone never supplies one for a move. */
const CLI_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The composer's fresh-conversation commands: /clear and /new are the same thing to the phone. */
const CLEAR_TEXT = /^\/(clear|new)\s*$/;
/** `/name args`: a slash command the mod can run. A path ("/usr/bin x") is no command, and /exit is the host's own. */
const COMMAND_TEXT = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/;
const HOST_COMMAND = /^\/exit\s*$/;
const PHOTO_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/gif", "image/webp"];
/** How a queued message goes through the mod: its text (with photo lines for photos), a slash command, or an in-place /clear. */
type ModItemKind = "prompt" | "command" | "clear";
/** A mod's reported result for one queued item. */
type ModSettled = { outcome: ModOutcome; reason?: ModReason };
/** Send Now's message the mod took: settles once the mod reports, and rejects when it did not deliver. */
type ModDelivery = { delivered: Promise<void> };
/** What a message is to the mod before asking whether this session has one; null: it does not go that way. */
function modItemKind(text: string, attachments: readonly { mediaType?: string }[]): ModItemKind | null {
  if (CLEAR_TEXT.test(text) && !attachments.length) return "clear";
  const slash = text.trimStart().startsWith("/");
  const command = slash && COMMAND_TEXT.test(text) && !HOST_COMMAND.test(text);
  // A photo whose caption is a slash command runs that command with the photos' file lines after its
  // arguments, as a command typed in the app with a pasted path would (2026-11-19: "/context" with a
  // photo had no way in). Other "/" captions would run as commands the person did not mean.
  if (attachments.length) return attachments.every(a => PHOTO_TYPES.includes(a?.mediaType ?? "")) ? !slash ? "prompt" : command ? "command" : null : null;
  if (slash) return command ? "command" : null;
  return text.trim() ? "prompt" : null;
}
/** The command's name and its arguments exactly as typed after the name (COMMAND_TEXT matched). */
function commandOf(text: string): { name: string; args: string } {
  const [, name = "", args = ""] = COMMAND_TEXT.exec(text) ?? [];
  return { name, args };
}

/** What a phone's "always" may add to the session: a rule the app's own suggestion named, or a mode it suggested. */
type AlwaysUpdate = ReturnType<typeof sessionPermissionRules>[number] | { type: "setMode"; mode: PermissionMode; destination: "session" };
/** The modes an "always" may set. `bypassPermissions` is never one a phone answer grants. */
const ALWAYS_MODES: readonly string[] = ["default", "acceptEdits", "auto", "plan"];
/** The always-allow updates for a hook's `permission_suggestions`: suggested modes first, else the session rules. */
export function alwaysUpdates(tool: string, suggestions: readonly unknown[]): AlwaysUpdate[] {
  const modes: AlwaysUpdate[] = [];
  for (const value of suggestions) {
    const update = object(value);
    if (update?.type === "setMode" && typeof update.mode === "string" && ALWAYS_MODES.includes(update.mode)) modes.push({ type: "setMode", mode: update.mode as PermissionMode, destination: "session" });
  }
  return modes.length ? modes : sessionPermissionRules(tool, suggestions, false);
}
/** The names the Claude app's Code tab gives each mode (the phone uses the same names), Korean and English. */
// The phone app's names (apps/ripple-remote/src/mode.tsx modeLabel), one verb 승인 for the modes that approve by themselves.
const MODE_NAMES: Partial<Record<PermissionMode, string>> = { default: "수동 (Ask)", acceptEdits: "편집 자동 승인 (Accept edits)", auto: "자동 (Auto)", plan: "계획 (Plan)", bypassPermissions: "권한 무시 (Bypass)" };
/** What an always-allow would add, in words the phone shows: each rule, or the mode it sets. Empty when there is nothing to show. */
function alwaysSummary(updates: readonly AlwaysUpdate[]): string {
  return updates.flatMap(update => "rules" in update ? update.rules.map(rule => `${rule.toolName}(${rule.ruleContent})`) : [`권한 모드: ${MODE_NAMES[update.mode] ?? update.mode}`]).join("\n");
}
/** A lane item checks its token before every outgoing call; a setting change also checks it after
 * each await before recording. A message already handed on records its outcome regardless.
 * `remaining`: milliseconds left before the item's lane deadline (LANE_ITEM_MS) ends it. */
type LaneToken = { check(): void; remaining(): number };
/** How long one lane item may hold the items behind it, counted from when it starts. */
const LANE_ITEM_MS = 15_000;
/** After this long without the CLI's answer to an interrupt, Stop writes a "still waiting" log line (it never gives up). */
const STOP_SLOW_MS = 10_000;
const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function sendFingerprint(text: string, attachments: Attachment[]): string {
  return digest({ text, attachments: attachments.map(a => [a.name, a.mediaType, a.blob.length]) });
}
function createFingerprint(req: { cwd: string; model: string; effort: Effort | null; text: string; hint?: string; permissionMode?: PermissionMode; isolation?: Isolation; baseBranch?: string }): string {
  // A create without a hint keeps the fingerprint it always had, so a receipt from before this field still matches its resend.
  return digest({ cwd: req.cwd, model: req.model, effort: req.effort, text: req.text, ...(req.hint ? { hint: req.hint } : {}), mode: req.permissionMode ?? "auto", isolation: req.isolation ?? "local", branch: req.baseBranch ?? null });
}
/** A stable v4-shaped UUID for a phone message id. */
export function uuidFrom(text: string): string {
  const h = createHash("sha256").update(text).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** The list-level state the host keeps outside any session's log: who wants a look, what is archived,
 * and up to which activity the phone has read each session (the app's unread dot is its own file,
 * which the host only reads — so the phone's reading is remembered here). */
/** `moved`: a Claude app session's CLI id → the id its /clear in place gave it (the list shows the new one). */
export interface ListState { attention: Record<string, Attention>; archived: string[]; readAt: Record<string, number>; moved?: Record<string, string>;
  /** When the person marked each session done on the phone (markDone): it reads as done until its next activity. */
  done?: Record<string, number>;
  /** Record ids folded into another (Sessions.converge): each leads to that record through `moved`. */
  retired?: string[] }

/**
 * The attention a state change should leave behind, or null when it should leave none.
 *   waiting  → permission (a person must answer; opening the session does not clear it)
 *   error    → failed     (the last turn errored)
 *   idle, after a turn that ran → finished (the turn ended and nobody has looked yet)
 *   running/starting/stopped   → none (work (re)started, or the pending turn is gone)
 * Any other transition keeps what is already there.
 */
export function nextAttention(current: Attention | null, from: SessionState, to: SessionState, at: number): Attention | null {
  if (from === to) return current;
  if (to === "waiting") return current?.reason === "permission" ? current : { reason: "permission", at };
  if (to === "error") return current?.reason === "failed" ? current : { reason: "failed", at };
  if (to === "idle" && (from === "running" || from === "waiting")) return { reason: "finished", at };
  if (to === "running" || to === "starting" || to === "stopped") return null;
  return current;
}

/** Mac sessions the host asks the router about for the first time in one desktop poll. */
const FIRST_SIGHTS_PER_POLL = 4;
/** An attached bridged session whose transcript watch is down is tailed on this cadence, not on the 3 s poll. */
const UNARMED_TAIL_MS = 1000;
/** A turn is under way: a queued message waits. */
const BUSY = new Set<SessionState>(["starting", "running", "waiting"]);
/** How long a phone's unanswered send is replayed under its id (the app's SEND_RECEIPT_MS, 30 s, restarts
 * with each reconnect's resend) plus a margin: a refused first message sent again within it is that replay,
 * not the person's retry, which comes after the refusal is shown. */
const ENVIRONMENT_REPLAY_MS = 40_000;
/** Streamed words wait at most this long for the lines of earlier messages (DesktopStream) before going out anyway. */
const STREAM_ORDER_WAIT_MS = 2500;

/**
 * A Claude app session's live text, from Remote Control's `stream_event` frames (measured 2026-12-01:
 * `text_delta` about every 420 ms while the words are written). The transcript gives the same words only
 * when the whole message has ended, so without this the phone got each answer whole, seconds to tens of
 * seconds late. The words go into the log as `delta` events under the block's stream key, and the
 * transcript line replaces that row in place (desktop.ts MessageKeys); a phone of any version already
 * draws deltas, as for its own sessions.
 */
interface StreamedBlock { kind: "text" | "thinking"; key: string; text: string; sent: number; uuid?: string; /** The row key its words actually went out under: the mod's when the mod published the block first (MessageKeys.fromRC). */ published?: string }

interface DesktopStream {
  /** The top-level message streaming now (its API id), and its text and thinking blocks by block index.
   * A thinking block streams as `thinking` events (an agy turn's progress arrives as unsigned thinking,
   * and a phone watching would see nothing for minutes otherwise); its transcript line takes its key too. */
  message: string | null;
  blocks: Map<number, StreamedBlock>;
  /** Assistant lines Remote Control has announced (uuid → message id) that the tail has not written yet.
   * A message's words go out only after the earlier messages' lines, or they would stand above them. */
  awaiting: Map<string, string>;
  /** When each awaited line was announced (uuid → host clock), so a wait that ran out drops the lines that are overdue
   * and no others (STREAM_ORDER_WAIT_MS counts from a line's own announcement). */
  announced: Map<string, number>;
  /** Keys whose transcript line is in the log: no delta may follow it, or the words would show twice. */
  written: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
  /** When words first waited for earlier lines (STREAM_ORDER_WAIT_MS). */
  heldSince: number | null;
  /** Remote Control has named a block's line in this session: a streamed block left unnamed when the
   * next message starts was given up (an API error the CLI retried), not merely announced late. */
  lines: boolean;
  /** Older phones can already draw agy progress. Every other desktop model needs the fixed timeline fold. */
  legacyProgress: boolean;
  /** The top-level message ended (message_stop) and no later one has started: words that come now are a later step's. */
  ended: boolean;
  /** The mod's live fragments held behind a line Remote Control announced and the transcript has not written, in the
   * order they arrived (a later fragment of the same block needs the earlier ones, so none is dropped). */
  modHeld: { session: string; producer: string; block: LiveFragment }[];
  modTimer: ReturnType<typeof setTimeout> | null;
  modHeldSince: number | null;
}
/** The SDK's model key without the `@effort` a routed model carries. */
const windowKey = (model: string): string => model.replace(/@[^@]*$/, "");

export class Sessions {
  private opts: SessionsOptions;
  private records = new Map<string, SessionRecord>();
  /** Unreadable sessions stay on disk but cannot participate in this host's work. */
  private skippedRecords = new Map<string, SessionRecord>();
  private logs = new Map<string, EventLog>();
  /** Sessions whose log was already checked for refused files (`repairFiles`) in this run. */
  private fileRepairs = new Set<string>();
  /** Sessions whose repair was put off because a turn was running or a message waited. */
  private repairLater = new Set<string>();
  private live = new Map<string, Live>();
  /** A closed SDK may still be writing its transcript until its process exits. */
  private closing = new Map<string, Live>();
  private modEchoes = new Map<string, { id: string; text: string; expires: number; photo?: true }>();
  private modEchoFile: string;
  /** Where the photos of messages the mod runs are written (never under a session's log folder: a rebase deletes that). */
  private photoRoot: string;
  /** Slash commands per session (its init event), and the latest seen anywhere for sessions with none yet. */
  private commandLists = new Map<string, { at: number; list: string[] }>();
  private lastCommands: string[] = [];
  /** `seq`: for a session with no record, the snapshot's newest seq when read; the snapshot grows in place now, so growth, not a new epoch, says its transcript moved on. */
  private figuresAt = new Map<string, { at: number; model: string; epoch: string; cliId: string; seq: number }>();
  private lastFigures = new Map<string, string>();
  /** model → the context window the SDK reported for it (`modelUsage`), learned from host sessions and
   * reused for Mac sessions on the same model, which never report one. Kept in `context-windows.json`. */
  private windows = new Map<string, number>();
  private windowsFile: string;
  /** Mac sessions with no record here: the latest figures read, put back into the snapshot a phone reads. */
  private desktopFigures = new Map<string, Figures>();
  /** Mac session → whether a turn was running at the last poll; absent until the session is first seen. */
  private macTurns = new Map<string, boolean>();
  private creating = new Map<string, Promise<string>>();
  /** Side chat requests in flight, by clientMsgId (sideChat): a retry rides the first instead of forking again. */
  private sideChats = new Map<string, { parent: string; fingerprint: string; pending: Promise<string> }>();
  private handingOff = new Map<string, { messages: SdkUserMessage[] }>();
  /** Records whose handed-off mode is being applied now (see `appModeToApply`). */
  private appModeApplying = new Set<string>();
  private shuttingDown = false;
  /** Live Remote Control sessions a phone opened whose record waits for their big transcript's background import. */
  private bridgeAfterImport = new Set<string>();
  /** Set by recordLog: `log` makes a live Remote Control session's record now, however big its transcript. */
  private wholeNow = false;
  private file: string;
  /**
   * How far each tailed transcript has been read. A tail advances several times a second while a turn
   * runs, and rewriting and syncing the whole registry (`sessions.json`) for each step cost more than the
   * tail itself, so an advance is kept in `cursors.json` instead: one small file, written in the
   * background (one write at a time, so they land in order, and bursts coalesce). Each entry names the
   * offset `sessions.json` held when the advance began (`base`) and is used on start only while that
   * is still what the registry says, so any later registry write, or an edited registry, wins over it.
   * A crash before the write only means the lines after the older offset are read again, and the log
   * already holds their identities (`lineSeen`).
   */
  private cursors = new Map<string, { base: number; offset: number; session: string; ino: number }>();
  private cursorsFile: string;
  /** What `sessions.json` last held for each record's offset (written by `save`, or read on start). */
  private persistedOffsets = new Map<string, number | undefined>();
  private cursorTimer: ReturnType<typeof setTimeout> | null = null;
  private cursorWrite: Promise<void> | null = null;
  private cursorsDirty = false;
  /** Attention per session id, archived session ids, and the activity each phone read up to; kept
   * outside the logs so all three survive a restart. */
  private attention = new Map<string, Attention>();
  private archived = new Set<string>();
  private readAt = new Map<string, number>();
  /** Session → when the person marked it done (markDone, `t: "done"`); stands until the session's next activity. */
  private doneAt = new Map<string, number>();
  private listFile: string;
  private now: () => number;
  private receipts: MessageReceipts;
  private settings: SessionSettings;
  private permissionRules = new Map<string, AlwaysUpdate[]>();
  private sendQueue: SendQueue;
  readonly modInbox: ModInbox;
  /** Desktop-first create: the launch offers parents' mods read with their inbox (desktop-create.ts). */
  readonly launchOffers: LaunchOffers;
  /** Claimed launches awaiting the mod's result, by launch id. */
  private launchWaiters = new Map<string, () => void>();
  /** Parent CLI id → until when its creates go the existing way: the app refused a launch from it. */
  private launchCooldown = new Map<string, number>();
  private launchTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly settingsJobs: SettingsJobs;
  private desktopSettings: DesktopSettings | null;
  private adoptionTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private modOwners = new Map<string, string>();
  /** Queue items whose required mode the app confirmed in this run (a restart forgets: the next send asks again). */
  private modeConfirmed = new Set<string>();
  /** Queued items whose dispatch is in flight now (a Remote Control bridge post, say). Like a mod claim, such an item is
   * running: it is listed as `sending` and cannot be edited, removed or sent now, or the copy and the original both run. */
  private dispatching = new Set<string>();
  /** Mod asks (no Remote Control): the hold or local decision for each classic.PermissionRequest. */
  private approvals: Approvals;
  /** The phone-visible event an ask shows for a session with no record (its card, then its decision), by
   * ask id. Its Desktop snapshot is rebuilt from the transcript, so `heldFor` puts these back each time. */
  private heldApprovals = new Map<string, { phoneId: string; event: EventBody }>();
  /** Mod-run /clear in place: the CLI id a clear offer was made for, by offer id. */
  private clearFrom = new Map<string, string>();
  /**
   * Claude app sessions (CLI id) whose engine refused a mod submit because a Stop stands there and nobody has
   * typed since (`drop:stopped`): when that was, and when the queue may try once more. In memory: after a
   * restart the next offer finds out again, at the cost of one more refusal.
   */
  private stoppedApps = new Map<string, { at: number; probeAt: number; probes: number }>();
  /** Steers the mod claimed and has not reported on: the Claude app session (CLI id) and when it was claimed, by item id (STEER_LISTED_MS). */
  private heldSteers = new Map<string, { session: string; at: number }>();
  /** Send Now's queued items the mod was offered, awaiting its result (`awaitModResult`), by item id. */
  private modWaiters = new Map<string, (settled: ModSettled) => void>();
  /** Mod-run abort offers still awaiting the mod's result, by offer id. */
  private abortWaiters = new Map<string, (result: "stopped" | "idle" | "failed") => void>();
  /** Clear offers whose mod reported the new session id (before its result). */
  private movedClears = new Set<string>();
  /** Queued messages the host kept (not delivered) since the phone last took the ack: `${session}/${clientMsgId}`. */
  private queuedAcks = new Set<string>();
  /** CLI session id → the id it became after a /clear in place (`list-state.json`), never followed back. */
  private moved = new Map<string, string>();
  /** Session → the phone ids of slash commands (a /clear in place included) the mod ran, newest last, with
   * when: they leave no line in the conversation for a phone's bubble to match (`SessionSummary.ran`). */
  private ranCommands = new Map<string, { id: string; at: number }[]>();
  /** In-flight turns keyed by receipt key, so a concurrent resend rides the first attempt. */
  private sending = new Map<string, Promise<string>>();
  private desktop: DesktopSessions | null;
  private sidebar: DesktopSidebar | null;
  private sidebarFingerprint = "";
  /** Without the app's sidebar: the listed modes and boards as of the last poll, null before the first. */
  private boardFingerprint: string | null = null;
  private desktopModels = new Map<string, { model: string; effort: Effort | null }>();
  private bridge: BridgeClient;
  private bridgeStates = new Map<string, { at: number; state?: SessionState; pending?: Promise<void> }>();
  /** Ignore cached/in-flight idle and eventual-consistency idle after an accepted send. A fresh
   * running/waiting read or transcript result settles it. The 9 s bound covers the 3 s cache,
   * 3 s poll and one scheduling margin, without leaving a never-started turn running forever. */
  private bridgeRunning = new Map<string, number>();
  private attached = new Set<string>();
  private detachedWatches = new Set<string>();
  private transcriptWatches = new Map<string, { close: (() => void) | null; timer: ReturnType<typeof setTimeout> | null }>();
  /** Time attached bridged sessions spent without a transcript watch, and what the last log line reported. */
  private unarmedMs = 0;
  private unarmedLogAt = 0;
  private unarmedLoggedMs = 0;
  /** The last state seen per Mac session (bridged records too), for the away-alert transitions. The first
   * sight of a session only seeds it: a host start must not push for turns that ended before it. */
  private macStates = new Map<string, { state: SessionState; permission: boolean; background?: boolean }>();
  /** Bridged records whose transcript wrote a `result` line this turn: that appended event pushed already. */
  private bridgedResults = new Set<string>();
  /** The first desktop poll has read every record's state: a state a stopped host left saved is not a turn that ended now. */
  private alertsArmed = false;
  /** Claude app conversation id → the phone message the mod last submitted into it (modTurnUnseen): when, the mod turn that
   * was the last reported then, and whether a turn that started after it has been seen (a mod report of another turn
   * running, or the registry busy after it). Evidence of a start is what lifts the fence, never a clock comparison. */
  private modSubmitted = new Map<string, { at: number; turn?: string; started: boolean }>();
  /** Claude app conversation id → the turn id of the mod's last accepted activity report. */
  private modLastTurn = new Map<string, string>();
  /** Claude app sessions: the status line read from the transcript at `size`. Recomputed only when
   * that file grew, so a poll never rereads a transcript it has already read (a 256 KB window). */
  private statuses = new Map<string, { size: number; status: string }>();
  /**
   * Listed session → how its latest turn ended, for the phone's first screen (board.ts), as read from `source` (the CLI
   * id whose transcript it is, or the epoch of the session's own log) up to `at` (bytes, or the last seq). Read when a turn
   * ends unread, never while the list is made. `end` null: the person has moved past that end, and nothing newer was
   * written. `time`: when that end was written, by the transcript's own times. Their words: never logged.
   */
  private ends = new Map<string, { source: string; at: number; end: TurnEnd | null; time?: number }>();
  /** The wrap_up whose blocked question the person was already told about, per session, so a later
   * poll that still finds the same question (or a phone that cleared it) raises it only once. */
  private askedWrapUps = new Map<string, string>();
  /** Sessions whose newest Claude app turn ended on a blocked wrap_up question nobody answered yet.
   * The question's own state — read from the transcript — not the attention flag, which a phone
   * opening the session clears while the session still waits for the answer. Each with when it was
   * asked: it counts as work for WATCH_QUESTION_MS, not for as long as nobody answers. */
  private blockedQuestions = new Map<string, number>();
  /** Last moment any session was seen working; `workActive` keeps its answer true for a short tail
   * after a turn ends, so a fast turn between two polls still arms the relay's dead-man switch. */
  private lastBusyAt: number | null = null;

  /** The registry says busy (it counts background work) while the main turn itself is not running. */
  private background(process: DesktopProcess): boolean {
    const state = this.bridgeState(process);
    return (process.status === "busy" || process.status === "shell" || process.backgroundOnly === true) && state !== "running" && state !== "waiting";
  }

  /** A session offer's card that waits for the person's pick outranks the engine's own running/idle: the call is open, so
   * the session waits for an answer (never running, never finished). */
  private offerWaiting(id: string): boolean {
    if (!this.offerCards.size) return false;
    for (const [call, permId] of this.offerCards) if (call.startsWith(`${id}/`) && this.opts.permissions.get(permId)?.state === "pending") return true;
    return false;
  }

  private offerState(id: string, state: SessionState): SessionState {
    return (state === "idle" || state === "running") && this.offerWaiting(id) ? "waiting" : state;
  }

  private bridgeState(process: DesktopProcess, bridgeId = process.bridgeSessionId): SessionState {
    const state = this.engineState(process, bridgeId);
    if (!this.offerCards.size) return state;
    const owner = this.recordForCli(process.sessionId) ?? this.records.get(process.sessionId);
    return owner ? this.offerState(owner.id, state) : state;
  }

  private engineState(process: DesktopProcess, bridgeId = process.bridgeSessionId): SessionState {
    const id = bridgeId;
    const sent = id ? this.bridgeRunning.get(id) : undefined;
    if (sent !== undefined && this.now() - sent < 9000) return "running";
    if (id) this.bridgeRunning.delete(id);
    if (process.modTurn) {
      const record = this.recordForCli(process.sessionId) ?? this.records.get(process.sessionId);
      if (record?.state === "waiting" && this.opts.permissions.pending(record.id).length) return "waiting";
      // The mod reports the main loop's activity, not the approval it is stopped on: a wait Remote Control currently
      // reports (a session nobody opened has no local permission record to say it) or an approval the host already
      // holds takes precedence, so the row, its attention and its alert do not read as plain running.
      if ((id && this.bridgeStates.get(id)?.state === "waiting") || this.approvals.active(process.sessionId).length) return "waiting";
      return process.modTurn;
    }
    const cached = id ? this.bridgeStates.get(id)?.state : undefined;
    // The bridge's worker status follows the same busy the registry keeps for background agents.
    if (process.backgroundOnly && cached !== "waiting") return "idle";
    return cached ?? (process.status === "waiting" ? "waiting" : process.status === "idle" ? "idle" : "running");
  }

  private environmentState(r: SessionRecord): SessionState {
    const id = r.environmentBridgeId!;
    const sent = this.bridgeRunning.get(id);
    if (sent !== undefined && this.now() - sent < 9000) return this.offerState(r.id, "running");
    return this.offerState(r.id, this.bridgeStates.get(id)?.state ?? r.state);
  }

  private pollBridgeState(id: string): Promise<void> {
    const cached = this.bridgeStates.get(id);
    if (cached?.pending) return cached.pending;
    if (cached && this.now() - cached.at < 3000) return Promise.resolve();
    const entry: { at: number; state?: SessionState; pending?: Promise<void> } = { at: this.now(), ...(cached?.state ? { state: cached.state } : {}) };
    this.bridgeStates.set(id, entry);
    let changed = false;
    entry.pending = this.bridge.session(id).then(session => {
      this.noteBridge(id, null);
      const next: SessionState = session.worker_status === "requires_action" ? "waiting" : session.worker_status;
      const sent = this.bridgeRunning.get(id);
      // A request started before the send cannot confirm the new turn, even if it resolves later.
      if (sent !== undefined && entry.at > sent && next !== "idle") this.bridgeRunning.delete(id);
      // Phones are told only when the state actually moved; every desktop poll re-reads this.
      if (entry.state !== next) { entry.state = next; changed = true; }
    }).catch(error => {
      if (entry.state !== undefined) { delete entry.state; changed = true; } // The registry is the fallback only on a failed read.
      this.noteBridge(id, error, "desktop state");
    }).finally(() => { delete entry.pending; if (changed) this.opts.onSessions(); });
    return entry.pending;
  }

  /** Why Claude app sessions cannot be reached at all right now (the Mac's Claude login), or null. */
  private bridgeProblem: string | null = null;
  /** Claude Code's own login cannot be used: a host-run turn was refused with the CLI's "not
   * logged in"/expired-login words. Kept beside the app's problem so main's one alert
   * (DesktopProblemAlert) still tells phones once per occurrence whichever source saw it first. */
  private cliLoginProblem: string | null = null;
  /** The last error logged per Remote Control session, so a poll that keeps failing logs once. */
  private bridgeErrors = new Map<string, string>();

  desktopProblem(): string | null { return this.bridgeProblem; }

  /**
   * A host-run turn met the CLI's missing or expired login (`true`), worked again (`false`), or
   * ended some other way that says nothing about the login (`null`: a network error, an interrupt).
   * Only a turn that worked clears the problem — any other failure leaves it as it was, so a
   * refusal, a network error and another refusal are still one occurrence and one notice.
   */
  private noteCliLogin(problem: boolean | null): void {
    if (problem === null) return;
    const next = problem ? CLI_NOT_LOGGED_IN : null;
    if (this.cliLoginProblem === next) return;
    this.cliLoginProblem = next;
    this.opts.onLoginProblem?.(next);
  }

  /**
   * Record how a Remote Control request went. Every poll re-asks, so the log gets a line when
   * something changes, not per request (an expired login wrote one every few seconds per session,
   * 2026-10-15). A login problem is the host's, not a session's: phones are told through
   * onDesktopProblem, and it clears on the first request that succeeds.
   */
  private noteBridge(bridgeId: string, error: unknown, label = "desktop state"): void {
    const log = this.opts.log ?? console.error;
    if (error === null) {
      this.bridgeErrors.delete(bridgeId);
      if (this.bridgeProblem === null) return;
      this.bridgeProblem = null;
      log("[desktop] Claude app sessions answer again");
      this.opts.onDesktopProblem?.(null);
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof BridgeAuthError) {
      if (this.bridgeProblem === message) return;
      this.bridgeProblem = message;
      log(`[desktop] Claude app sessions cannot be reached: ${message}`);
      this.opts.onDesktopProblem?.(message);
      return;
    }
    if (this.bridgeErrors.get(bridgeId) === message) return;
    this.bridgeErrors.set(bridgeId, message);
    if (this.bridgeErrors.size > 200) this.bridgeErrors.delete(this.bridgeErrors.keys().next().value!);
    log(`[${label}] ${bridgeId}: ${message}`);
  }
  private bridges = new Map<string, { bridgeId: string; abort: AbortController; failed: boolean; permissions: Map<string, BridgePending> }>();
  private bridgeSends = new Map<string, Promise<string>>();
  /** uuids of prompts sent over Remote Control, so their transcript echo is not shown twice. */
  private bridgeEchoes = new Set<string>();
  /** Live words of Claude app turns, by session (DesktopStream). */
  private desktopStreams = new Map<string, DesktopStream>();
  /** Cap for bridgeEchoes: prompts are answered or superseded long before this many pile up. */
  private static readonly ECHO_CAP = 500;
  private static readonly PHOTO_ECHO_MS = 7 * 24 * 3600_000;
  private static readonly PHOTO_ECHO_CAP = 200;
  /** Bridge requestIds already answered or withdrawn (`${session}/${requestId}` → noted at),
   * so a replay that still lists them skips them instead of reviving the card. Never forgotten with
   * time: a Remote Control session can keep listing a request the desktop app answered (the answer
   * may never reach its stored events), and a replay an hour later revived the card (issue #82). */
  private answeredBridge = new Map<string, number>();
  private static readonly ANSWERED_CAP = 2_000;
  /** Tool calls whose result the transcript has shown (`${session}/${toolUseId}`), so a Remote Control request for one is
   * known answered even when the desktop app never records its answer there. Bounded like answeredBridge. */
  private endedCalls = new Set<string>();
  /** Session offers whose call is still open, waiting out OFFER_GRACE_MS (`${session}/${toolUseId}`). */
  private offerWaits = new Map<string, { timer: ReturnType<typeof setTimeout> | null; input: Record<string, unknown>; retried: boolean }>();
  /** When a poll first found the process of a session holding offers missing (see expireOffersOfGoneProcess). */
  private offerProcessMissing = new Map<string, number>();
  /** The phone's card for an offer whose call outlasted its grace (`${session}/${toolUseId}` → permission id). */
  private offerCards = new Map<string, string>();
  /** Recent phone message ids per session, so resend checks skip the log scan while warm. */
  private seenIds = new Map<string, Set<string>>();
  private static readonly SEEN_INDEX_CAP = 200;
  /** Transcript size when a bridged record's title was last refreshed (a Mac rename appends). */
  private bridgeTitleSize = new Map<string, number>();
  private bridgeDecisions = new Map<string, { decision: string; answer: Promise<boolean> }>();

  constructor(opts: SessionsOptions) {
    this.opts = opts;
    this.settingsJobs = new SettingsJobs(30_000, opts.settingsJobExpiryMs ?? 600_000, (job, outcome) => this.finishAppSettings(job, outcome));
    this.bridge = opts.bridgeClient ?? new BridgeClient();
    this.now = opts.now ?? Date.now;
    this.file = path.join(opts.dir, "sessions.json");
    this.listFile = path.join(opts.dir, "list-state.json");
    this.windowsFile = path.join(opts.dir, "context-windows.json");
    try {
      for (const [model, window] of Object.entries(readJson<Record<string, unknown>>(this.windowsFile) ?? {})) if (typeof window === "number" && window > 0) this.windows.set(model, window);
    } catch { /* a damaged file only means the windows are learned again */ }
    this.photoRoot = path.join(opts.dir, "mod-photos");
    this.modEchoFile = path.join(opts.dir, "mod-photo-echoes.json");
    this.loadModEchoes();
    this.receipts = MessageReceipts.open(path.join(opts.dir, "receipts.json"), this.now);
    this.settings = new SessionSettings(path.join(opts.dir, "settings-operations.json"));
    this.sendQueue = SendQueue.open(opts.dir);
    this.modInbox = new ModInbox(offer => {
      // Abort and done offers name no queued message; a clear offer claims the queued /clear like any message.
      if (offer.kind === "abort" || offer.kind === "done") return true;
      const id = this.modOwners.get(offer.itemId);
      // A queue held by Stop keeps the mod from claiming its items, except the one the person sent now
      // while the hold was already there (a Stop asked for after that choice holds it back too).
      const now = this.sendingNow.get(offer.itemId);
      if (!id || this.shuttingDown || this.sendQueue.held(id) && !(now && now.holds === this.sendQueue.holdCount(id))) return false;
      const claimed = this.sendQueue.claimMod(id, offer.itemId);
      if (claimed) {
        // A /clear and a slash command leave no user line to match (the transcript's command line is not a message).
        if (offer.kind !== "clear" && offer.kind !== "command") this.rememberModEcho(id, offer);
        if (offer.steer) this.holdSteer(offer);
        this.opts.onSessions();
      }
      return claimed;
    }, (offer, outcome, reason) => offer.kind === "abort" ? this.finishAbort(offer, outcome, reason) : offer.kind === "done" ? this.finishDone(offer, outcome, reason) : this.finishMod(offer, outcome, reason), opts.modResultMs, undefined, opts.modCommandResultMs, line => (this.opts.log ?? console.error)(line), () => this.now());
    // A claimed steer is waited for as long as the engine may hold it, while its mod is there. A mod that says what it
    // holds is believed (its engine may still hold the steer, or the mod is sending a result it could not deliver);
    // once it no longer names the item, the window runs out and the person decides (MOD_UNKNOWN), never a resend on
    // its own. An older mod, or a router that predates the report: while the turn it waits behind runs, as before.
    this.modInbox.keepWaiting = offer => !this.shuttingDown && this.modInbox.present(offer.sessionId, this.now()) && (this.modInbox.holds(offer.sessionId, offer.itemId) ?? this.appBusy(offer.sessionId));
    this.modInbox.late = (offer, outcome, reason) => this.lateMod(offer, outcome, reason);
    // A mode changed on the computer reaches the phones' lists at once, not with the next thing that happens.
    this.modInbox.modeChanged = () => { if (!this.shuttingDown) this.opts.onSessions(); };
    this.launchOffers = new LaunchOffers(offer => this.claimLaunch(offer), line => (this.opts.log ?? console.error)(line));
    this.approvals = new Approvals(() => this.now());
    this.sendQueue.retryFailures("Claude 앱에서 열려 있는 세션에 지금은 보낼 수 없습니다.", "desktop_waiting");
    this.sendQueue.retryFailures(DESKTOP_BLOCKED, "desktop_waiting");
    // Waits written by an older host sat in `error`; they are waits, so they move to `wait`.
    this.sendQueue.moveWaits(DESKTOP_BUSY, "desktop_busy");
    this.sendQueue.moveWaits(DESKTOP_WAITING, "desktop_waiting");
    for (const r of readJson<SessionRecord[]>(this.file) ?? []) {
      // A mode confirmed before its time was kept: taken as confirmed now, so only what is said from here on stands over it.
      if (r.confirmedSettings?.permissionMode) r.modeConfirmedAt ??= this.now();
      this.records.set(r.id, r); this.persistedOffsets.set(r.id, r.transcriptOffset);
    }
    this.cursorsFile = path.join(opts.dir, "cursors.json");
    const listState = readJson<ListState>(this.listFile);
    for (const [id, attention] of Object.entries(listState?.attention ?? {})) if (attention?.reason) {
      this.attention.set(id, attention);
      // A question persisted here may still be waiting; the first transcript read in
      // refreshStatuses confirms it or clears it, but the dead-man switch must not drop it before then.
      if (attention.reason === "question") this.blockedQuestions.set(id, Number.isFinite(attention.at) ? attention.at : this.now());
    }
    for (const id of listState?.archived ?? []) this.archived.add(id);
    for (const [id, at] of Object.entries(listState?.readAt ?? {})) if (typeof at === "number" && Number.isFinite(at)) this.readAt.set(id, at);
    for (const [id, at] of Object.entries(listState?.done ?? {})) if (typeof at === "number" && Number.isFinite(at)) this.doneAt.set(id, at);
    for (const [from, to] of Object.entries(listState?.moved ?? {})) if (CLI_ID.test(from) && CLI_ID.test(to) && from !== to) this.moved.set(from, to);
    for (const id of (Array.isArray(listState?.retired) ? listState.retired : []).slice(-RETIRED_MAX)) if (typeof id === "string" && this.moved.has(id)) this.retired.add(id);
    // On a Mac the sidebar option carries no root (the app's default folder is meant): a null here
    // switched every model/effort sync off in production while the tests, which pass a root, passed.
    this.desktopSettings = opts.desktopSidebar || opts.environmentRoot ? new DesktopSettings(opts.desktopSidebar?.root ?? opts.environmentRoot, this.now) : null;
    this.sidebar = opts.desktopSidebar ? new DesktopSidebar({ ...opts.desktopSidebar, now: this.now,
      onError: error => (opts.log ?? console.error)(`[desktop sidebar] ${error instanceof Error ? error.message : String(error)}`),
    }) : null;
    this.desktop = opts.desktopProjects === undefined ? null : new DesktopSessions({
      ...(this.sidebar ? { sidebarIds: () => new Set(this.sidebar!.read().sessions.keys()) } : {}),
      projects: opts.desktopProjects, now: this.now, summarize, figures: id => this.desktopFigures.get(id),
      onImported: id => this.desktopImported(id), log: line => (this.opts.log ?? console.error)(line), userId: (id, uuid, text) => this.appUserId(id, uuid, text), userPhotos: (id, text) => readModPhotoText(this.photoRoot, id, text) ?? undefined, held: id => this.heldFor(id),
      // A message another session delivered names its sender by app id; the app's records say how the two relate.
      ...(this.desktopSettings ? { appRecords: {
        appIdFor: (cliId: string) => this.desktopSettings?.appSessionIdFor(cliId),
        senderFor: (appId: string) => this.desktopSettings?.senderRecordFor(appId),
        publicIdFor: (appId: string) => { const cli = this.desktopSettings?.cliSessionIdFor(appId); return cli && this.desktop?.has(cli) ? cli : undefined; },
      } } : {}),
      ...(opts.desktopProcesses ? { processes: opts.desktopProcesses } : {}),
      ...(opts.desktopRegistry ? { registry: opts.desktopRegistry } : {}),
      ...(opts.desktopExternalRegistry ? { externalRegistry: opts.desktopExternalRegistry } : {}),
      // Only transcripts the host is writing right now, or a phone session not yet handed to the
      // desktop app, are hidden; any other one may be open in the app and must stay reachable
      // (a record the host once resumed is rebased onto Remote Control from here).
      excluded: () => new Set(Array.from(this.records.values()).filter(r => !r.desktopBridge && (this.live.has(r.id) || r.desktopHandoff === "pending" || r.desktopHandoff === "failed" || r.sideChat)).flatMap(r => r.sdkSessionId ? [r.id, r.sdkSessionId] : [r.id])),
    });
    this.restoreCursors();
    // Records an earlier host left for one app session are merged in recover(), not here: folding writes the registry,
    // the queue and the receipts, and a second host process must fail to bind before it can rewrite the running one's.
  }

  /**
   * An offset from `cursors.json` is used only for the transcript it was taken from: the same CLI session
   * id and the same file (inode). A session the Claude app /cleared in place moves to a new transcript
   * while its registry offset goes back to 0, so an older cursor with the same base would otherwise
   * carry the previous transcript's offset into the new one and skip its first lines.
   */
  private restoreCursors(): void {
    try {
      for (const [id, cursor] of Object.entries(readJson<Record<string, { base?: unknown; offset?: unknown; session?: unknown; ino?: unknown }>>(this.cursorsFile) ?? {})) {
        const r = this.records.get(id);
        if (!r || typeof cursor?.base !== "number" || typeof cursor.offset !== "number" || r.transcriptOffset !== cursor.base || cursor.offset <= cursor.base) continue;
        const session = r.sdkSessionId ?? r.id;
        if (cursor.session !== session || typeof cursor.ino !== "number" || this.desktop?.transcriptIno(session) !== cursor.ino) continue;
        r.transcriptOffset = cursor.offset;
      }
    } catch { /* a damaged cursor file only means the lines after the registry's offset are read again */ }
  }

  requestAppSettings(cliSessionId: string, settings: { model?: string; effort?: Effort }): boolean {
    const appSessionId = this.desktopSettings?.appSessionIdFor(cliSessionId);
    if (!appSessionId) return false;
    this.settingsJobs.request({ jobId: randomUUID(), appSessionId, cliSessionId, ...(settings.model === undefined ? {} : { model: settings.model }),
      ...(settings.effort === undefined ? {} : { effort: settings.effort }), createdAt: this.now() });
    return true;
  }

  private queueAppChoice(id: string, cliId: string, model: string, effort: Effort | null): boolean {
    const app = this.desktopSettings?.appSettingsFor(cliId);
    const record = this.records.get(id);
    if (!app || !record) return false;
    const valid = settingsModel(model);
    if (valid && !this.requestAppSettings(cliId, { model, ...(settingsEffort(effort) ? { effort } : {}) })) return false;
    const jobId = valid ? this.settingsJobs.status(app.appSessionId)!.jobId : randomUUID();
    const guard: AppSettingsGuard = { jobId, model, effort, baselineEffort: app.effort, outcome: valid ? "pending" : "failed" };
    record.appSettingsGuard = guard; record.appSettingsBirthRequested = true; this.save();
    if (!valid) this.finishAppSettings({ jobId, appSessionId: app.appSessionId, cliSessionId: cliId, createdAt: this.now() }, "failed");
    return true;
  }

  private finishAppSettings(job: SettingsJob, outcome: SettingsJobOutcome): void {
    if (this.shuttingDown) return;
    const record = this.recordForCli(job.cliSessionId);
    const id = record?.id ?? job.cliSessionId;
    const guard = record?.appSettingsGuard;
    if (guard?.jobId === job.jobId) {
      guard.outcome = outcome === "applied" ? "applied" : "failed";
      if (record) this.save();
    }
    if ((outcome === "failed" || outcome === "no-helper") && this.has(id)) {
      this.append(id, { kind: "notice", code: "desktop_settings_failed", text: "Claude 앱에 모델이나 추론 강도 설정을 적용하지 못했습니다. Claude 앱에서 직접 변경해 주세요." }, false);
      this.opts.onSessions();
    }
  }

  private syncAppSettings(id: string, app: AppSettings): void {
    const record = this.records.get(id);
    const guard = record?.appSettingsGuard;
    if (this.settingsJobs.hasPending(app.appSessionId) || this.sessionLanes.has(id)) return;
    // A restarted host lost its in-memory job; it cannot know whether the helper applied it.
    if (guard?.outcome === "pending") {
      guard.outcome = "failed";
      if (record) this.save();
      this.append(id, { kind: "notice", code: "desktop_settings_failed", text: "Claude 앱에 모델이나 추론 강도 설정이 적용되었는지 확인할 수 없습니다. Claude 앱에서 확인한 뒤 필요하면 직접 변경해 주세요." }, false);
      this.opts.onSessions();
    }
    const modelAllowed = !guard || guard.modelObserved || app.model === guard.model;
    const effortAllowed = !guard || guard.effortObserved || settingsEffort(guard.effort) && app.effort === guard.effort ||
      !settingsEffort(guard.effort) && settingsEffort(app.effort) && app.effort !== guard.baselineEffort;
    const current = record ?? this.desktopModels.get(id) ?? this.desktop?.list().find(s => s.id === id);
    if (!current) return;
    const model = modelAllowed && app.model ? app.model : current.model;
    const effort = effortAllowed && settingsEffort(app.effort) ? app.effort : current.effort;
    if (guard) {
      const changed = !!app.model && !!modelAllowed && !guard.modelObserved || settingsEffort(app.effort) && !!effortAllowed && !guard.effortObserved;
      if (app.model && modelAllowed) guard.modelObserved = true;
      if (settingsEffort(app.effort) && effortAllowed) guard.effortObserved = true;
      if (guard.modelObserved && guard.effortObserved) {
        if (record) delete record.appSettingsGuard;
      }
      if (record && changed) this.save();
    }
    if (model === current.model && effort === current.effort) return;
    if (record) {
      if (model !== record.model) record.contextWindow = null;
      record.model = model; record.effort = effort;
      record.confirmedSettings = { ...record.confirmedSettings, model, effort };
      this.save();
    } else this.desktopModels.set(id, { model, effort });
    this.opts.onSessions();
  }

  /**
   * The mode a session had on the phone, put on its Claude app session after a handoff (`appModeToApply`). Once, and
   * only once the app session has a bridge: the mode goes through the same change as a phone's own (changeMode: the
   * bridge's `set_permission_mode`, read back by the mod). When the mod reports the app's mode and it already is the
   * wanted one, nothing is sent. The flag is dropped as soon as the change was asked for, so a person who then changes the
   * mode on the computer is never overruled; a restart after the ask does not ask again. With no bridge (Remote Control off
   * in the app) nothing can change it: the phone is told, once, instead of the app's own mode differing unannounced.
   */
  private applyAppMode(r: SessionRecord): void {
    const want = r.appModeToApply;
    const cliId = r.sdkSessionId;
    if (!want || !cliId || this.appModeApplying.has(r.id) || this.shuttingDown) return;
    const now = this.now();
    const reports = this.modInbox.reportsMode(cliId, now);
    const finish = (notice?: string): void => {
      delete r.appModeToApply;
      this.save();
      if (notice && this.has(r.id)) { this.append(r.id, { kind: "notice", code: "desktop_settings_failed", text: notice }, false); this.opts.onSessions(); }
    };
    // Asked for before a host restart: whether it landed is not known to this process. Never asked twice.
    if (want.issued) { finish(reports && this.modInbox.lastMode(cliId) !== want.mode ? APP_MODE_UNKNOWN : undefined); return; }
    const bridgeId = r.environmentBridgeId ?? this.desktop?.liveProcess(cliId)?.bridgeSessionId;
    if (bridgeId && reports && this.modInbox.lastMode(cliId) === want.mode) { finish(); return; }
    if (now - want.at >= APP_MODE_GIVE_UP_MS) { finish(APP_MODE_FAILED); return; }
    if (!bridgeId || this.live.has(r.id) || this.handingOff.has(r.id)) return;
    // The mod reports the app's own mode within a second or two of the session opening: wait for it before asking blind.
    if (!reports && now - want.at < APP_MODE_MOD_GRACE_MS) return;
    want.issued = true;
    this.save();
    this.appModeApplying.add(r.id);
    void this.inSessionLane(r.id, async turn => {
      // A writer came back while the lane waited: changeMode would only record the mode, never ask the app.
      if (this.live.has(r.id) || this.handingOff.has(r.id)) throw new SettingsBlockedError();
      return this.changeMode(r.id, want.mode, turn);
    }).then(unconfirmed => finish(unconfirmed ? APP_MODE_UNKNOWN : undefined), error => {
      if (this.shuttingDown) return;
      (this.opts.log ?? console.error)(`[desktop handoff ${r.id}] mode ${want.mode} not applied: ${error instanceof Error ? error.message : String(error)}`);
      // Nothing was asked of the app (blocked before the change): tried again at the next poll, until the give-up time.
      if (error instanceof SettingsBlockedError) { delete want.issued; this.save(); return; }
      finish(error instanceof OutcomeUnknownError ? APP_MODE_UNKNOWN : APP_MODE_FAILED);
    }).finally(() => this.appModeApplying.delete(r.id));
  }

  private syncDesktopSettings(): void {
    for (const record of this.records.values()) {
      const cliId = record.sdkSessionId;
      if (!cliId) continue;
      if (record.appModeToApply) this.applyAppMode(record);
      const app = this.desktopSettings?.appSettingsFor(cliId);
      if (!app) continue;
      if (!record.appSettingsBirthRequested && (record.environmentBridgeId || record.desktopHandoff === "attempted")) {
        this.queueAppChoice(record.id, cliId, record.model, record.effort);
      }
      this.syncAppSettings(record.id, app);
    }
    const hostIds = new Set([...this.records.values()].flatMap(r => r.sdkSessionId ? [r.id, r.sdkSessionId] : [r.id]));
    for (const session of this.desktop?.list() ?? []) {
      if (hostIds.has(session.id)) continue;
      const app = this.desktopSettings?.appSettingsFor(session.id);
      if (app) this.syncAppSettings(session.id, app);
    }
  }

  /** After a host restart: no query survived, so say so in every session that was mid-turn, and close what it was asking. */
  recover(): void {
    this.sendQueue.recoverMod(MOD_UNKNOWN);
    // Validate even idle sessions: listing one also opens its log. Isolate failures before
    // recovery appends anything, and retain their records when healthy sessions are saved.
    for (const r of this.records.values()) {
      try { this.log(r.id); }
      catch (error) {
        this.skippedRecords.set(r.id, r);
        this.records.delete(r.id);
        (this.opts.log ?? console.error)(`[session recovery] skipped ${r.id}: ${error instanceof Error ? error.message : String(error)}; session files preserved at ${path.join(this.opts.dir, "sessions", r.id)}`);
      }
    }
    // An earlier host could leave two records of one app session (on one CLI id, or on two of its ids): one row each.
    // Here, once the host owns its port (main: listen, then recover), and only among records whose logs were read.
    this.converge();
    for (const operation of this.settings.unresolved()) {
      if (this.has(operation.session)) this.append(operation.session, { kind: "settings", reqId: operation.reqId, status: "unknown" }, false);
    }
    for (const p of this.opts.permissions.expiredOnOpen) {
      if (this.records.has(p.session)) this.append(p.session, { kind: "permission_decided", id: p.id, decision: "expired", reason: "host_restarted" });
    }
    for (const r of this.records.values()) {
      // A desktop-first create the restart cut short: never resumed as an SDK session, never started again.
      if (r.desktopLaunch && r.desktopLaunch.phase !== "bound" && this.recoverLaunch(r)) continue;
      // Bound before the restart, its first message not seen yet: still waited for, and said unknown if it never comes.
      if (r.desktopLaunch?.phase === "bound" && !r.desktopLaunch.echoed) this.pollLaunchAdoption(r);
      if (!r.desktopBridge && r.desktopHandoff !== "attempted") this.invalidateActivity(r.id);
      // A host exit during the launcher call did not confirm delivery to Desktop.
      if (r.desktopHandoff === "opening") {
        r.desktopHandoff = (r.desktopHandoffAttempts ?? 0) < 3 ? "pending" : "failed";
        this.save();
        if (r.desktopHandoff === "failed") this.append(r.id, { kind: "notice", code: "desktop_handoff_failed" }, false);
      }
      // An environment creation the host exit cut short: its first message may or may not have gone.
      if (r.environmentCreateUnknown || r.environmentBridgeId) {
        for (const item of this.sendQueue.items(r.id)) if (item.error === ENVIRONMENT_STARTING) this.sendQueue.fail(r.id, item.id, ENVIRONMENT_UNKNOWN);
      }
      // A bridged record's turn runs in the Claude app, which a host restart does not touch (86 such notices in
      // bridged logs, 83 followed straight by running, 2026-12-01): its saved state stands until the first
      // desktop poll reads the app's, and that poll pushes nothing for it (alertsArmed).
      if (r.desktopBridge) continue;
      if (r.state === "running" || r.state === "starting" || r.state === "waiting") {
        this.append(r.id, { kind: "notice", code: "host_restarted", text: "호스트가 다시 시작되어 이 턴이 중단되었습니다" }, false);
        this.setState(r, "stopped", undefined, false);
      }
    }
    // The first list after a restart says how an unread turn ended, as the last one before it did. A Claude app
    // session's transcript is read by the first poll.
    for (const id of this.attention.keys()) { const r = this.records.get(id); if (r && !r.desktopBridge) this.readEnd(id); }
  }

  list(): SessionSummary[] {
    this.adoptEnvironmentSessions();
    this.adoptLaunches();
    this.followAppMovesSafely();
    // A session an approval waits on at the Mac reads as waiting, whatever the registry says.
    const waiting = (s: SessionSummary): SessionSummary => this.approvals.active(s.id).length && s.state !== "waiting" ? { ...s, state: "waiting" } : s;
    const host = Array.from(this.records.values()).filter(r => !r.sideChat).sort((a, b) => b.updatedAt - a.updatedAt).map((r) => waiting(this.summary(r)));
    const hostCliIds = new Set([...this.records.values(), ...this.skippedRecords.values()].flatMap(r => r.sdkSessionId ? [r.id, r.sdkSessionId] : [r.id]));
    // The CLI session a /clear in place left behind is the old transcript: the new id is listed instead.
    const sessions = [...host, ...(this.desktop?.list() ?? []).filter(s => !this.records.has(s.id) && !hostCliIds.has(s.id) && !this.moved.has(s.id)).map(s => {
      const process = this.desktop?.liveProcess(s.id);
      const status = this.statusLine(s.id);
      const appSessionId = this.desktopSettings?.appSessionIdFor(s.id);
      const mode = this.modeInForce(s.id);
      return waiting({ ...s, ...(mode ? { permissionMode: mode } : {}), ...(appSessionId ? { appSessionId } : {}), ...this.desktopModels.get(s.id), controls: this.sessionControls(s.id), ...(process?.bridgeSessionId ? { state: this.bridgeState(process), desktopBridge: true, background: this.background(process) } : {}), ...(this.archived.has(s.id) ? { archived: true } : {}), attention: this.attention.get(s.id) ?? null, ...(status ? { status } : {}), ...this.queueSummary(s.id) });
    })];
    const movedFrom = new Map([...this.moved].map(([from, to]) => [to, from]));
    // Each session as it was before the app's files were joined in: an app view takes its title and the host's own
    // archive flag from here, not from the files (APP_VIEW below).
    const unjoined = new Map(sessions.map(s => [s.id, s]));
    const listed = this.sidebar?.join(sessions, id => this.sidebarCliId(this.records.get(id)?.sdkSessionId ?? id, movedFrom), id => this.awaitsAppRow(id), new Set(this.moved.keys()),
      id => { const r = this.records.get(id); return !!r && this.followsApp(r); }) ?? sessions;
    // A session the list no longer holds keeps no read record (this map must not outgrow the list).
    const present = new Set(listed.map(s => s.id));
    let pruned = false;
    for (const id of [...this.readAt.keys()]) if (!present.has(id)) { this.readAt.delete(id); pruned = true; }
    for (const id of [...this.doneAt.keys()]) if (!present.has(id)) { this.doneAt.delete(id); pruned = true; }
    // A finished turn the Claude app counts read (sidebar.ts appAttention) is read: the mark goes for good, so it cannot
    // come back should the app stop listing the session, and the phone that opens it later has nothing left to clear.
    for (const s of listed) {
      const held = this.attention.get(s.id);
      if (held?.reason === "finished" && !held.marked && s.attention === null) { this.attention.delete(s.id); pruned = true; }
    }
    if (pruned) this.saveListState();
    // Reading on the phone clears the Mac app's unread dot: a look after the last activity outranks
    // the app's late-written unread set (sidebar.ts:98). Newer activity outruns the record again.
    // The session a /clear in place moved the conversation to names the ids it took over, so the phone
    // follows the list from the old id to the new one (the old transcript is no longer listed).
    const takenOver = new Map<string, string[]>();
    for (const from of this.moved.keys()) {
      const to = this.followed(from);
      // A record keeps its own id through a move: it takes nothing over from itself.
      if (to !== from) takenOver.set(to, [...(takenOver.get(to) ?? []), from]);
    }
    // A record's current CLI id is that row's too (it is never listed apart from it): a phone or link that names the
    // conversation by its CLI id finds the row.
    for (const r of this.records.values()) if (r.sdkSessionId && r.sdkSessionId !== r.id) takenOver.set(r.id, [...(takenOver.get(r.id) ?? []), r.sdkSessionId]);
    // Every session as the app's files say it, as before the app's directory was read: what a client without appStateV1
    // gets, and what the pushes and the phone's mark unread read (pollMacAlerts, markUnread). A Claude app session also
    // carries the summary an appStateV1 client gets in its place (APP_VIEW): with a fresh row in the app's directory
    // (appAuthority), what the row says over the session as it was before the files were joined in, whole; otherwise the
    // files' summary. An approval the host holds stands over either (waiting). Both come from this one pass.
    // When the app last confirmed a session's state, to the minute (the age a phone shows is in minutes): it moves only
    // when the app reports, never by itself, so an unchanged list never goes out again because time passed.
    const minute = (at: number): number => Math.floor(at / 60_000) * 60_000;
    /** The phone's "last checked" line shows from this age on (apps/ripple-remote app-state.ts); younger, no time is sent. */
    const APP_CONFIRMED_SHOWN_MS = 2 * 60_000;
    const lapsed: string[] = [];
    const result = listed.map(s => {
      let requests: BoardRequest[] | undefined;
      const boarded = (view: SessionSummary): SessionSummary => {
        const board = this.board(view, () => requests ??= this.answerable(s.id));
        return board ? { ...view, board } : view;
      };
      const readAt = this.readAt.get(s.id) ?? 0;
      // The person's "mark done" (markDone) over either view, until the session's next activity: a failure reads as idle,
      // a finished turn or a question no approval answers as done. A live approval or question is never covered.
      const doneAt = this.doneAt.get(s.id);
      const settle = (read: SessionSummary, activity: number): SessionSummary => {
        if (doneAt === undefined) return read;
        if (activity > doneAt) { lapsed.push(s.id); return read; }
        if (read.pending > 0 || read.state === "waiting" || read.attention?.reason === "permission") return read;
        const out: SessionSummary = { ...read };
        if (out.state === "error") out.state = "idle";
        if (out.attention) out.attention = null;
        if (out.unread) out.unread = false;
        return out;
      };
      const taken = takenOver.get(s.id);
      // The sidebar's own record (a /clear typed in the Code tab) rides along in `read.supersedes`. A record's
      // own id can be among the CLI ids the app's row left behind: it is still this row, not one it took over.
      // Nor is any other listed row one it took over: two rows naming each other leave a phone no way to tell which is current.
      const follow = (read: SessionSummary): SessionSummary => {
        const supersedes = [...new Set([...(taken ?? []), ...(read.supersedes ?? [])])].filter(id => id !== s.id && !present.has(id));
        if (!taken && supersedes.length === (read.supersedes?.length ?? 0)) return read;
        const { supersedes: _, ...rest } = read;
        return supersedes.length ? { ...rest, supersedes } : rest;
      };
      const files = boarded(settle(follow(s.unread && readAt >= s.updatedAt ? { ...s, unread: false } : s), s.updatedAt));
      if (!files.appSessionId) return files;
      const app = this.appAuthority(s);
      if (!app) {
        // The time goes out only once the app's last confirmation is old enough for the phone to show it (2 min): a row the
        // app still confirms (a session a terminal holds, so the files speak for it) would otherwise move each minute and
        // send the whole list out again with it (red team 2026-12-08).
        const confirmed = this.opts.appDirectory?.confirmedAt(files.appSessionId);
        const old = confirmed !== undefined && this.now() - confirmed >= APP_CONFIRMED_SHOWN_MS;
        return { ...files, [APP_VIEW]: { ...files, stateSource: "files" as const, ...(old ? { stateObservedAt: minute(confirmed) } : {}) } };
      }
      // The row gives the title and the archive flag; the host's own archive flag (the phone's archive) stays beside it.
      const unjoinedRow = unjoined.get(s.id);
      const { archived: _archived, ...joined } = s;
      const fromRow = waiting(appRowSummary({ ...joined, title: unjoinedRow?.title ?? s.title, ...(unjoinedRow?.archived ? { archived: true } : {}) }, app));
      // The directory can still be one report behind the session's own engine.
      if (fromRow.state !== s.state && (fromRow.state === "running" || fromRow.state === "idle") &&
          this.desktop?.liveProcess(this.records.get(s.id)?.sdkSessionId ?? s.id)?.modTurn === s.state) {
        fromRow.state = s.state;
        if (s.state === "idle") fromRow.attention = s.attention ?? null;
      }
      // A routine's run has no group in list_sessions (null, measured live 2026-12-08: 48 sessions the app shows under
      // Routines), so the files' Routines placement stands where the row says ungrouped.
      // The Routines section names its one row by the scheduled task, not the run (sidebar.ts routine_run): the files' title stands.
      const shown = s.group === "sidebar:routines" ? { ...fromRow, group: s.group, title: s.title } : fromRow;
      // The phone's read is weighed against the row's own last activity: the files' date can trail it, and a dot for
      // activity after the read must show.
      const view = boarded(settle(follow(shown.unread && readAt >= (app.row.activityAt ?? shown.updatedAt) ? { ...shown, unread: false } : shown), app.row.activityAt ?? shown.updatedAt));
      // A fresh row is current by definition: no time goes with it, so a reporter's every report does not send the list
      // out again each minute. The phone shows an age only for the files' state.
      return { ...files, [APP_VIEW]: { ...view, stateSource: "app" as const } };
    });
    // A done mark the session's activity has passed is gone for good: the next failure or finish shows again.
    if (lapsed.length) { for (const id of lapsed) this.doneAt.delete(id); this.saveListState(); }
    // The app directory's shadow comparison reads the list as it goes out; whatever it does, the list is this one.
    try { this.opts.onListed?.(result); } catch { /* shadow only */ }
    return result;
  }

  /**
   * The session's open requests the phone could answer now, oldest first (board.ts): those `decide` would take. Left out:
   * an answer whose outcome nobody knows (never sent twice), one on a lost Remote Control stream, and a hold the Mac's
   * dialog may already have taken (fenced). A session offer stays: the person must know of it, though only the computer
   * can answer it.
   */
  private answerable(id: string): BoardRequest[] {
    const offers = new Set(this.offerCards.values());
    const connection = this.bridges.get(id);
    const held = this.approvals.active(id);
    return this.opts.permissions.pending(id).filter(record => {
      const ask = held.find(one => one.recordId === record.id);
      if (ask && this.approvals.fenced(ask.askId)) return false;
      const { key, bridged } = this.decisionKey(id, record.id);
      if (bridged && connection?.failed) return false;
      // An answer on its way (`bridgeDecisions`) still stands until it lands: a failed one is asked again.
      return this.receipts.status(key) === null || this.bridgeDecisions.has(record.id);
    }).map(({ id, tool, summary, input }) => ({ id, tool, summary, input, ...(offers.has(id) || isSessionOffer(tool, object(input)) ? { atComputer: true } : {}) }));
  }

  /**
   * What the first screen says of a listed row (`SessionSummary.board`), from the row as the phone will see it: its open
   * request while it waits, otherwise how its turn ended while nobody has read that. Nothing is read from disk here (the
   * list is made for every change): the end comes from `ends`.
   */
  private board(view: SessionSummary, requests: () => BoardRequest[]): SessionSummary["board"] {
    if (view.pending > 0 || view.state === "waiting") {
      const approval = boardApproval(requests());
      return approval ? { approval } : undefined;
    }
    if (BUSY.has(view.state)) return undefined;
    // The app's own row says "failed" by its state alone (appRowSummary): the host's mark tells whether it was seen.
    const failed = view.attention?.reason === "failed" || view.state === "error";
    if (!view.attention && !view.unread && !(failed && this.attention.has(view.id))) return undefined;
    const held = this.ends.get(view.id);
    return held && held.source === this.endSource(view.id)?.source ? boardResult(held.end, failed) : undefined;
  }

  /** Where a session's latest turn is written: a Claude app session's transcript, or the host's own log of one it runs. */
  private endSource(id: string): { source: string; log?: EventLog } | undefined {
    const r = this.records.get(id);
    const desktopId = r?.sdkSessionId ?? id;
    if ((!r || r.desktopBridge) && this.desktop?.has(desktopId)) return { source: desktopId };
    if (!r) return undefined;
    // Also for one the Claude app was asked to run that has no transcript: why it did not start is only here.
    const log = this.log(id);
    return { source: log.epoch, log };
  }

  /** Reads how the session's latest turn ended, unless what was read (or moved past) already covers it. Whether that changed. */
  private readEnd(id: string, fresh = false): boolean {
    try {
      const from = this.endSource(id);
      if (!from) return this.ends.delete(id);
      let at = from.log ? from.log.lastSeq : (fresh ? this.desktop!.transcriptEnd(from.source) : undefined) ?? this.desktop!.transcriptSize(from.source);
      const held = this.ends.get(id);
      let replaced = held?.source !== from.source;
      if (held && !replaced && at <= held.at) {
        if (from.log || at === held.at) return false;
        // The cached size may lag behind an earlier fresh read: only a file that is itself shorter was replaced.
        const end = this.desktop!.transcriptEnd(from.source);
        if (end === undefined || end >= held.at) return false;
        at = end;
        replaced = true;
      }
      let end: TurnEnd, time: number | undefined;
      if (from.log) {
        const { call, text, error } = from.log.turnEnd(WRAP_TOOL);
        const input = toolInput(call);
        end = { wrap: input ? wrapUpFields(input) : null, answer: text, error };
      } else {
        const wrap = this.desktop!.wrapUp(from.source);
        const said = this.desktop!.lastWords(from.source);
        time = wrap?.at !== undefined && said.at !== undefined ? Math.max(wrap.at, said.at) : wrap?.at ?? said.at;
        // A turn the API failed ends on the CLI's own line with the error as its text (DesktopSessions.turnOutcome).
        const failed = this.desktop!.turnOutcome(from.source) === false;
        end = { wrap, answer: said.text, error: said.error || (failed ? said.text : ""), ...(failed ? { failed } : {}) };
      }
      // A Remote Control reconnect appends earlier turns again under their old times (LineCopies): an end written before
      // the one held is not the newest, and one no newer than an answered end is that end again.
      if (held && !replaced && time !== undefined && held.time !== undefined && (held.end ? time < held.time : time <= held.time)) {
        this.ends.set(id, { ...held, at });
        return false;
      }
      const next = boardEnd(end);
      this.ends.set(id, { source: from.source, at, end: next, ...(time !== undefined ? { time } : {}) });
      return JSON.stringify(held?.end ?? null) !== JSON.stringify(next);
    } catch (error) {
      // The error's kind only: a parser's message quotes the line it could not read.
      (this.opts.log ?? console.error)(`[board] ${id}: ${(error as NodeJS.ErrnoException)?.code ?? (error instanceof Error ? error.name : "error")}`);
      return false;
    }
  }

  /** A new turn runs: the end before it is over. One the person already moved past keeps its mark, or it would be read again. */
  private endStarted(id: string): void {
    if (this.ends.get(id)?.end) this.ends.delete(id);
  }

  /**
   * The person answered: the end held is over, though nothing new may be written yet. Read afresh first: an
   * acknowledgement can come after the message and its answer are written, and then what is read is the new end, which
   * stays. Only the same end is marked answered: told by when it was written, else by its words. Whether a board lost or
   * changed something by it.
   */
  private endAnswered(id: string): boolean {
    const held = this.ends.get(id);
    if (!held?.end) return false;
    this.readEnd(id, true);
    const read = this.ends.get(id);
    if (read && (read.time !== undefined && held.time !== undefined ? read.time <= held.time : JSON.stringify(read.end) === JSON.stringify(held.end))) this.ends.set(id, { ...read, end: null });
    return true;
  }

  /** The poll's part of `ends`: the ends nobody has read, each read once per change of its transcript or log. */
  private refreshEnds(sessions: SessionSummary[]): void {
    let changed = false;
    const listed = new Set<string>();
    for (const s of sessions) {
      listed.add(s.id);
      const view = s[APP_VIEW];
      // The phone's list has the app's word for the state where there is one; the engine's may trail it.
      if (BUSY.has((view ?? s).state)) { this.endStarted(s.id); continue; }
      if (s.archived || !(s.attention || s.unread || view?.attention || view?.unread || this.attention.has(s.id))) continue;
      if (this.readEnd(s.id)) changed = true;
    }
    for (const id of this.ends.keys()) if (!listed.has(id)) this.ends.delete(id);
    if (changed) this.opts.onSessions();
  }

  /**
   * What the host's own records tie to each Claude app session (phase 3, the app directory's one-time import): the CLI
   * ids the app's sidebar row names now and left before, the host records holding those ids, and the ids converge folded
   * into those records (which lead to them). Read from the files as the list is; empty without the app's sidebar. Null
   * when the app's rows could not be read now (a failed read, or no row of the app's at all yet): the import waits.
   */
  appAliases(): { app: string; cli: string[]; host: string[] }[] | null {
    if (!this.sidebar) return [];
    // Read afresh: this runs once, and a cached read may be up to 3 s behind the app's files (or be the empty start).
    const rows = this.sidebar.readFresh();
    if (!rows || (!rows.sessions.size && !rows.cleared.size)) return null;
    const entries = new Map<string, { cli: Set<string>; host: Set<string> }>();
    for (const row of new Set([...rows.sessions.values(), ...rows.cleared.values()])) {
      if (!row.sessionId.startsWith("local_")) continue;
      const entry = entries.get(row.sessionId) ?? { cli: new Set<string>(), host: new Set<string>() };
      for (const cli of [...row.prior, ...(row.cliSessionId ? [row.cliSessionId] : [])]) entry.cli.add(cli);
      entries.set(row.sessionId, entry);
    }
    for (const entry of entries.values()) {
      for (const r of this.records.values()) if (r.sdkSessionId && entry.cli.has(r.sdkSessionId)) entry.host.add(r.id);
      for (const id of this.retired) if (entry.host.has(this.followed(id))) entry.host.add(id);
    }
    return [...entries].map(([app, entry]) => ({ app, cli: [...entry.cli], host: [...entry.host] }));
  }

  /**
   * Whether a record the Claude app is starting (an environment start, a desktop-first create) may be listed before any
   * row of the app's names it: until the app names its conversation, and for APP_ROW_WAIT_MS after it began. A record
   * whose app session was deleted later is no longer listed as one the app is about to show (S3 list parity: one had
   * stood in the list for 52 days).
   */
  private awaitsAppRow(id: string): boolean {
    const r = this.records.get(id);
    return !!r && awaitsAppRow({ starting: !!r.environmentBridgeId || !!r.desktopLaunch, named: !!r.sdkSessionId, createdAt: r.createdAt }, this.now());
  }

  groups(): string[] | undefined {
    return this.sidebar ? [...this.sidebar.read().groups.map(g => g.name), PHONE_GROUP] : undefined;
  }

  private adoptEnvironmentSessions(): void {
    for (const r of this.records.values()) {
      if (!r.environmentBridgeId || r.sdkSessionId) continue;
      const process = this.desktop?.processForBridge(r.environmentBridgeId);
      if (process) { r.sdkSessionId = process.sessionId; this.save(); }
    }
  }

  /**
   * The CLI id the Claude app's sidebar row holds for a session known now by `cliId`. The host hears of a
   * /clear in place (reportMoved) before the app's row is re-keyed and before the sidebar (read at most every
   * 3 s) is read again; until then the row still holds the id the session moved on from, and a lookup by the
   * new id alone found no row and dropped the session from the list. The phone then showed "세션을 찾을 수
   * 없습니다" for a moment (2026-12-01, a recorded session after two /clears from the phone).
   */
  private sidebarCliId(cliId: string, movedFrom: ReadonlyMap<string, string>): string {
    const rows = this.sidebar?.read().sessions;
    if (!rows || rows.has(cliId)) return cliId;
    let current = cliId;
    for (let hops = 0; hops < 16; hops++) {
      const prior = movedFrom.get(current);
      if (!prior) break;
      if (rows.has(prior)) return prior;
      current = prior;
    }
    return cliId;
  }

  /**
   * A /clear typed in the Code tab reports nothing to the host: the app re-keys its sidebar row to the new
   * CLI id and names the old one in `priorCliSessionIds`. A session the host keeps a record for follows the
   * row there, as for a /clear from the phone (repoint), instead of leaving the list with its old transcript.
   * Only a record the app holds (Remote Control, or handed off and tailed); a session the host drives itself is its own.
   */
  private followAppMoves(): void {
    if (!this.sidebar) return;
    const rows = this.sidebar.read();
    if (!rows.superseded.size) return;
    let moved = this.converge();
    for (const r of [...this.records.values()]) {
      if (!this.records.has(r.id)) continue;
      const from = r.sdkSessionId;
      if (!from || !rows.superseded.has(from) || rows.sessions.has(from) || this.live.has(r.id)) continue;
      if (!r.desktopBridge && r.desktopHandoff !== "attempted") continue;
      const to = [...rows.sessions.values()].find(row => row.prior.includes(from))?.cliSessionId;
      if (!to || to === from || [...this.records.values()].some(o => o.id === to || o.sdkSessionId === to)) continue;
      this.repoint(from, to);
      moved = true;
    }
    // A session without a record is known by its CLI id, so what the host holds under the id the row left
    // follows the row to its new id, as for a /clear from the phone (reportMoved): a message queued under the
    // old id would wait where no list names it. Only an id with something under way moves: a queued message,
    // an item the mod holds, or a read mark (pruned once the id leaves the list, so only a fresh move finds
    // one). Attention and the archive flag are kept for every id a session ever had, so on their own they would
    // carry an old conversation's state onto a row that moved on long ago; carryState moves them with the rest.
    const owned = new Set([...this.modOwners.values(), ...this.clearFrom.values()]);
    // A /clear the phone sent moves its own session when the mod reports it (reportMoved), which names the old id.
    const clearing = new Set(this.clearFrom.values());
    const underWay = (cliId: string) => this.sendQueue.items(cliId).length > 0 || this.readAt.has(cliId) || owned.has(cliId);
    const recorded = (cliId: string) => [...this.records.values(), ...this.skippedRecords.values()].some(r => r.id === cliId || r.sdkSessionId === cliId);
    for (const row of rows.sessions.values()) {
      const to = row.cliSessionId;
      for (const from of row.prior) {
        if (from === to || this.moved.has(from) || rows.sessions.has(from) || clearing.has(from) || !underWay(from) || recorded(from) || recorded(to)) continue;
        this.repoint(from, to);
        moved = true;
      }
    }
    // Phones learn of the new epoch from the next session list; this one is being built from inside list().
    if (moved) setImmediate(() => { if (!this.shuttingDown) this.opts.onSessions(); });
  }

  /** A write followAppMoves could not make (a full disk): the registry and list state are written again on the next try. */
  private followUnsaved = false;
  /** Timer-driven steps failing now, so a failure that repeats every tick is logged once (its first), until the step succeeds. */
  private problems = new Set<string>();

  /** Logs a timer-driven step's failure, once until it succeeds again (the caller deletes its entry then); never throws. */
  private problem(step: string, error: unknown, after: string): void {
    if (this.problems.has(step)) return;
    this.problems.add(step);
    (this.opts.log ?? console.error)(`[${step}] ${error instanceof Error ? error.message : String(error)}; ${after}`);
  }

  /**
   * followAppMoves for the timers, watches and handlers that call it in passing (the queue's 1 s poll, the registry
   * watch, the session list, an activity push): it writes the registry, the list state and the logs, and a write that
   * fails (a full disk) must never throw out of a timer, which would end the host (red team 2026-12-08, round 2). The
   * failure is logged once, and the next call tries again: a move whose record could not be saved is undone
   * (repoint), and what was changed in memory is written again first.
   */
  private followAppMovesSafely(): void {
    try {
      if (this.followUnsaved) { this.save(); this.saveListState(); this.followUnsaved = false; }
      this.followAppMoves();
      this.problems.delete("following app moves");
    } catch (error) {
      this.followUnsaved = true;
      this.problem("following app moves", error, "tried again on the next poll");
    }
  }

  private pollEnvironmentAdoption(r: SessionRecord): void {
    if (this.adoptionTimers.has(r.id) || this.shuttingDown) return;
    const deadline = performance.now() + 30_000;
    const tick = () => {
      this.adoptionTimers.delete(r.id);
      if (this.shuttingDown || performance.now() >= deadline) return;
      try {
        this.adoptEnvironmentSessions();
        if (r.sdkSessionId && this.desktop?.transcriptEnd(r.sdkSessionId) !== undefined) {
          this.syncDesktopSettings();
          this.watchDesktop(r.id);
          this.tailBridge(r);
          this.opts.onSessions();
          return;
        }
      } catch (error) { (this.opts.log ?? console.error)(`[environment adoption] ${r.id}: ${String(error)}`); }
      const timer = setTimeout(tick, 300);
      timer.unref();
      this.adoptionTimers.set(r.id, timer);
    };
    tick();
  }

  async pollDesktop(): Promise<void> {
    if (this.shuttingDown) return;
    this.sweepApprovals();
    if (this.desktop?.poll()) this.opts.onSessions();
    this.adoptEnvironmentSessions();
    this.adoptLaunches();
    this.syncDesktopSettings();
    this.refreshStatuses();
    const sessions = this.list();
    this.pollMacAlerts(sessions);
    this.refreshEnds(sessions);
    if (!this.sidebar) {
      // A mode changed on the computer, or a hold the Mac took over by the clock alone, is told to nobody otherwise.
      const fingerprint = JSON.stringify(sessions.map(s => [s.id, s.permissionMode, s.board]));
      if (this.boardFingerprint !== null && fingerprint !== this.boardFingerprint) this.opts.onSessions();
      this.boardFingerprint = fingerprint;
    }
    if (this.sidebar) {
      // The appStateV1 views too (JSON leaves the symbol key out).
      const fingerprint = JSON.stringify([this.groups(), sessions, sessions.map(s => s[APP_VIEW] ?? null)]);
      if (fingerprint !== this.sidebarFingerprint) { this.sidebarFingerprint = fingerprint; this.opts.onSessions(); }
    }
    const ids = new Set(sessions.flatMap(s => {
      const process = this.desktop?.liveProcess(this.records.get(s.id)?.sdkSessionId ?? s.id);
      const bridgeId = this.records.get(s.id)?.environmentBridgeId ?? process?.bridgeSessionId;
      return bridgeId ? [bridgeId] : [];
    }));
    const reads = [...ids].map(id => this.pollBridgeState(id));
    for (const id of this.bridgeStates.keys()) if (!ids.has(id)) this.bridgeStates.delete(id);
    for (const r of this.records.values()) {
      const live = this.live.get(r.id);
      if (live?.restartAfterTurn && this.sdkIdle(r, live)) { this.restartSettings(r, live); continue; }
      if (r.desktopHandoff === "pending" || r.desktopHandoff === "failed" && this.now() >= (r.desktopHandoffRetryAt ?? 0)) this.handoff(r);
      if (!this.desktop) continue;
      this.expireOffersOfGoneProcess(r);
      const desktopProcess = r.sdkSessionId ? this.desktop.liveProcess(r.sdkSessionId) : undefined;
      // The Claude app worker has Remote Control on for a conversation the host is still driving
      // (a phone session, or one the phone resumed): the app is the writer now. Stop our own query
      // and follow the app's transcript (#82) — together they would append to one transcript and
      // the phone would follow neither. A query still owed a turn finishes first: stopping it would
      // drop messages the phone already had acked.
      if (!r.desktopBridge && r.sdkSessionId && desktopProcess?.bridgeSessionId) {
        const live = this.live.get(r.id);
        if (this.sdkIdle(r, live)) {
          this.stop(r.id);
          // The app already has this conversation, so a pending handoff would only open it again.
          if (r.desktopHandoff === "pending" || r.desktopHandoff === "failed") {
            r.desktopHandoff = "attempted";
            delete r.desktopHandoffError;
            this.save();
          }
          if (this.desktop.has(r.sdkSessionId)) {
            try { this.rebaseDesktop(r); } catch (error) { this.bridgeFailure(r.id, error); continue; }
          }
        }
      }
      if (!r.desktopBridge) {
        if (this.canTailHandoff(r)) {
          try { this.watchDesktop(r.id); this.tailDesktop(r.id); }
          catch (error) { (this.opts.log ?? console.error)(`[desktop tail] ${r.id}: ${String(error)}`); }
          // The app's turns leave no result or state line in this log, so the queue's "awaiting" mark
          // never settled and every message after an app-run turn sat queued (2026-10-27, twice).
          // Write the app's own run state here, after the tail, as a bridged session's poll does.
          const status = this.desktop?.liveProcess(r.sdkSessionId!)?.status;
          const state: SessionState = this.offerState(r.id, status === "busy" || status === "shell" ? "running" : status === "waiting" ? "waiting" : "idle");
          this.setState(r, state, undefined, BUSY.has(state));
          // No app process holds this conversation (closed, or the app quit): nothing it started can
          // still run, as for a host query that ended. Without this a task whose end the transcript
          // never showed stays "running" on the phone for good.
          if (!status) this.invalidateActivity(r.id);
        }
        continue;
      }
      try {
        this.tailBridge(r);
        // A folder move shows only in the app's registry, not as transcript growth: check every poll.
        this.refreshBridgeMeta(r);
        const process = this.desktop.liveProcess(r.sdkSessionId ?? r.id);
        const bridgeId = r.environmentBridgeId ?? process?.bridgeSessionId;
        const state = process ? this.bridgeState(process, bridgeId) : r.environmentBridgeId ? this.environmentState(r) : "stopped";
        if (!r.environmentBridgeId || r.state !== "error") this.setState(r, state, undefined, !!process);
        if (bridgeId) this.ensureBridge(r.id, bridgeId);
        else this.closeBridge(r.id, false, this.attached.has(r.id));
      } catch (error) { this.bridgeFailure(r.id, error); }
    }
    await Promise.all(reads);
    if (this.shuttingDown) return;
    for (const r of this.records.values()) {
      if (!r.desktopBridge) continue;
      const process = this.desktop?.liveProcess(r.sdkSessionId ?? r.id);
      const bridgeId = r.environmentBridgeId;
      const state = process ? this.bridgeState(process, bridgeId) : bridgeId ? this.environmentState(r) : "stopped";
      if (!bridgeId || r.state !== "error") this.setState(r, state, undefined, !!process);
    }
    // Only now has every record's saved state been replaced by the app's: a turn that ended while the host
    // was down is not one that ended now.
    this.alertsArmed = true;
    for (const id of this.attached) {
      this.watchDesktop(id);
      if (!this.records.get(id)?.desktopBridge) this.tailDesktop(id);
    }
    this.pollMacFigures(sessions);
    this.drainQueues();
  }

  /** The server supplies the union across phones; one phone detaching must not close another's watch. */
  watchAttached(ids: Set<string>): void {
    for (const id of this.attached) if (!ids.has(id)) { this.detachedWatches.add(id); this.unwatchDesktop(id); }
    const previous = this.attached;
    this.attached = new Set(ids);
    for (const id of ids) {
      this.detachedWatches.delete(id);
      this.watchDesktop(id);
      // A phone joining during a pause should not have to wait for another delta to see the prefix.
      if (!previous.has(id) && this.desktopStreams.has(id)) queueMicrotask(() => this.flushDesktopStream(id));
    }
  }

  private canTailHandoff(r: SessionRecord): boolean {
    return !!r.sdkSessionId && r.desktopHandoff === "attempted" && !r.desktopBridge && !r.environmentBridgeId && !r.environmentCreateUnknown &&
      !this.live.has(r.id) && !this.closing.has(r.id) && !this.handingOff.has(r.id) && !this.desktop?.liveProcess(r.sdkSessionId)?.bridgeSessionId;
  }

  private watchDesktop(id: string): void {
    const record = this.records.get(id);
    const desktopId = record?.sdkSessionId ?? id;
    if (this.shuttingDown || this.detachedWatches.has(id) || this.transcriptWatches.has(id) || (record && !record.desktopBridge && !this.canTailHandoff(record)) || !this.desktop?.has(desktopId)) return;
    // Without a bridge id only an attached session is watched: a phone reads the transcript, and the 3 s
    // poll made each append wait for it (2026-11-10). An unattached one still waits for its bridge.
    if (record?.desktopBridge && !this.attached.has(id) && !this.desktop.liveProcess(desktopId)?.bridgeSessionId) return;
    const entry = { close: null as (() => void) | null, timer: null as ReturnType<typeof setTimeout> | null };
    this.transcriptWatches.set(id, entry);
    const changed = () => {
      if (this.transcriptWatches.get(id) !== entry || entry.timer) return;
      // Fixed window rather than a trailing debounce: continuous writes cannot starve delivery.
      entry.timer = setTimeout(() => {
        entry.timer = null;
        try { this.tailDesktop(id); }
        catch (error) { (this.opts.log ?? console.error)(`[desktop tail] ${id}: ${String(error)}`); }
      }, 80);
    };
    const failed = (error: unknown) => {
      (this.opts.log ?? console.error)(`[desktop watch] ${id}: ${String(error)}; polling continues`);
      this.unwatchDesktop(id);
    };
    entry.close = this.opts.watchTranscript
      ? this.opts.watchTranscript(desktopId, changed, failed)
      : this.desktop.watch(desktopId, changed, failed);
    if (!entry.close) this.unwatchDesktop(id);
  }

  private unwatchDesktop(id: string): void {
    const entry = this.transcriptWatches.get(id);
    if (!entry) return;
    this.transcriptWatches.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.close?.();
  }

  /**
   * An attached bridged session with no live transcript watch (none armed, or it failed) is tailed every
   * UNARMED_TAIL_MS rather than on the 3 s poll. The time spent that way is counted and logged once a minute,
   * so the fast path can be checked on the host log.
   */
  tailUnwatched(): void {
    const now = this.now();
    if (now - this.unarmedLogAt >= 60_000) {
      if (this.unarmedMs > this.unarmedLoggedMs) (this.opts.log ?? console.error)(`[desktop watch] ${Math.round((this.unarmedMs - this.unarmedLoggedMs) / 1000)} s of attached-session time without a transcript watch in the last minute (${Math.round(this.unarmedMs / 1000)} s total)`);
      this.unarmedLogAt = now;
      this.unarmedLoggedMs = this.unarmedMs;
    }
    if (this.shuttingDown) return;
    for (const id of this.attached) {
      const r = this.records.get(id);
      if (!r?.desktopBridge || this.transcriptWatches.has(id)) continue;
      this.unarmedMs += UNARMED_TAIL_MS;
      try { this.tailBridge(r); }
      catch (error) { (this.opts.log ?? console.error)(`[desktop tail] ${id}: ${String(error)}`); }
    }
  }

  /** Milliseconds attached bridged sessions have spent without a transcript watch, as counted by tailUnwatched. */
  unarmedWatchMs(): number { return this.unarmedMs; }

  private tailDesktop(id: string): void {
    const r = this.records.get(id);
    if (r?.desktopBridge) { this.tailBridge(r); return; }
    if (r) {
      if (!this.canTailHandoff(r) || !this.desktop?.has(r.sdkSessionId!)) return;
      if (r.transcriptOffset === undefined) { this.markTranscriptEnd(r); return; }
      this.tailBridge(r);
      return;
    }
    if (!this.desktop?.has(id)) return;
    const before = this.desktop.snapshot(id);
    const seqBefore = before?.lastSeq;
    const log = this.desktop.log(id);
    // The same snapshot can have grown under the same epoch with its parent transcript unchanged: a worker
    // that ended appends its `done` to it. Growth is news too; the server sends a phone the events past its cursor.
    if (before === log && log.lastSeq === seqBefore) return;
    // Read-only desktop snapshots get a new epoch when rebuilt; the server sends a fresh tail. A held
    // approval the rebuild put back is not news: announcing its card again would push it again.
    const last = log.tail().events.filter(event => event.kind !== "permission" && event.kind !== "permission_decided").at(-1);
    if (last) this.opts.onEvent(id, last);
    this.opts.onSessions();
  }

  private tailBridge(r: SessionRecord): void {
    if (!this.desktop) return;
    const desktopId = r.sdkSessionId ?? r.id;
    const before = r.transcriptOffset ?? 0;
    // The log is the record of what was already emitted, so a reconnect that re-appends an old
    // block (same uuids) emits nothing, even across a host restart (issue #126, 2026-11-05).
    const log = this.log(r.id);
    const stream = this.desktopStreams.get(r.id);
    r.transcriptOffset = this.desktop.tail(desktopId, before, body => {
      if (body.kind === "tool_result") this.callEnded(r.id, body.toolUseId);
      if (body.kind === "assistant") {
        for (const tool of body.tools) {
          const input = tool.name === START_SESSION_TOOL ? toolInput(tool.input) : null;
          if (input && isSessionOffer(tool.name, input)) this.awaitOffer(r.id, tool.id, input);
        }
      }
      if (stream) {
        if (body.kind === "assistant" || body.kind === "thinking" || body.kind === "narration") {
          stream.written.add(body.msg);
          if (stream.written.size > 256) stream.written.delete(stream.written.values().next().value!);
        }
      }
      if (body.kind === "result") {
        this.bridgedResults.add(r.id);
        const bridgeId = r.environmentBridgeId ?? this.desktop?.liveProcess(desktopId)?.bridgeSessionId;
        if (bridgeId) this.bridgeRunning.delete(bridgeId);
      }
      // A delivered message's late relationship update (DesktopSessions.recheckDeliveries) patches a row this log
      // holds. Its ids are the import's own list (handed over to the tail) or this tail's own deliveries, so it is not
      // asked of the seen-cache: a resend lookup may have warmed that with newer phone messages only, and an
      // imported delivery it does not list would lose its correction.
      if (body.kind === "delivery_update") {
        this.append(r.id, body);
        return;
      }
      // Another session's message is never the phone's own: it matches no launch prompt, Remote Control echo, mod
      // echo or mod photo (any of which would give it a pending phone message's id), and keeps its transcript id.
      if (body.kind === "user" && body.delivery) {
        if (!this.seen(r.id, body.clientMsgId)) {
          this.rememberClientMsgId(r.id, body.clientMsgId);
          this.append(r.id, body);
        }
        return;
      }
      // A desktop-first create's child: its first user line is the start_session prompt, the person's first message
      // (by construction: a fresh session started with it). It is shown under the create's id with the person's own
      // words, not the app's Background/Task wrapping, so the phone's bubble for it is replaced, never doubled.
      if (body.kind === "user" && r.desktopLaunch && !r.desktopLaunch.echoed) {
        const launch = r.desktopLaunch;
        const text = launch.prompt ?? body.text;
        launch.echoed = true;
        delete launch.prompt;
        // Bound, but said unknown when its first message was late (or then reported started again by a late result,
        // which no adoption binds anew: the row already has its CLI): it came, so the create is the child's after all.
        if ((launch.phase === "unknown" || launch.phase === "started") && r.sdkSessionId) {
          launch.phase = "bound";
          delete launch.reason;
          setImmediate(() => { if (!this.shuttingDown) this.opts.onSessions(); });
        }
        this.save();
        this.personMessage(r.id);
        this.append(r.id, { ...body, text, clientMsgId: r.createdBy });
        this.rememberClientMsgId(r.id, r.createdBy);
        return;
      }
      // Our own Remote Control echo: drop it from the bounded set and skip it, once.
      if (body.kind === "user" && (this.bridgeEchoes.delete(body.clientMsgId) || r.environmentBridgeId && body.clientMsgId === (UUID_RE.test(r.createdBy) ? r.createdBy : uuidFrom(r.createdBy)) && this.seen(r.id, r.createdBy))) return;
      // A photo the mod passed on as a file is shown as the photo, with the person's own words.
      const photos = body.kind === "user" && !body.images?.length && !body.files?.length ? readModPhotoText(this.photoRoot, desktopId, body.text) : null;
      const shown = <T extends { text: string; images?: ImagePart[] }>(line: T): T => photos ? { ...line, text: photos.text, images: photos.photos.map(photo => ({ type: "image" as const, blob: log.image(photo.data), mediaType: photo.mediaType })) } : line;
      if (body.kind === "user" && !body.images?.length && !body.files?.length) {
        const echo = this.takeModEcho(r.id, body.text);
        if (echo) {
          if (this.seen(r.id, echo)) {
            // The host already wrote this prompt as its own user event (finishMod), so nothing below
            // appends and its transcript uuid would never reach the log. Note the line in the log's
            // in-memory index anyway, or a reconnect that re-appends it in this run turns the same
            // message into a second one. Nothing is written: a marker event would take a slot in the
            // phone's 120-event cache and move lastSeq with nothing to show, so after a host restart
            // such a line may duplicate once (issue #126, 2026-11-05).
            // A Remote Control record persists it, as the bridge send does (`src`): the same user
            // event again (same clientMsgId, so the timeline item is replaced, not doubled) carries the uuid to disk.
            if (body.src && body.srcHash !== undefined) {
              if (r.desktopBridge) this.append(r.id, { ...shown(body), clientMsgId: echo });
              else log.remember(body.src, body.srcHash);
            }
          } else {
            this.personMessage(r.id);
            this.append(r.id, { ...shown(body), clientMsgId: echo });
            this.rememberClientMsgId(r.id, echo);
          }
          return;
        }
      }
      if (body.kind !== "user" || !this.seen(r.id, body.clientMsgId)) {
        if (body.kind === "user") this.rememberClientMsgId(r.id, body.clientMsgId);
        this.append(r.id, body.kind === "user" ? shown(body) : body);
      }
    }, data => log.image(data), (src, hash) => {
      const seen = log.lineSeen(src, hash);
      // A line the log already holds never reaches the callback above, so its echo is retired here.
      if (seen) { this.bridgeEchoes.delete(src); stream?.awaiting.delete(src); stream?.announced.delete(src); }
      return seen;
    }, src => { stream?.awaiting.delete(src); stream?.announced.delete(src); });
    // A read succeeded: an offer whose own read failed (offerGraceEnded) asks again, with a fresh grace. A tail that
    // returned without reading (no source yet, or the restart seed still in progress) is no read.
    if (this.offerWaits.size && !this.desktop.tailUnread(desktopId)) {
      const prefix = `${r.id}/`;
      for (const [call, wait] of this.offerWaits) {
        if (wait.timer || !call.startsWith(prefix)) continue;
        wait.retried = false;
        wait.timer = this.offerTimer(r.id, call.slice(prefix.length));
      }
    }
    if (r.transcriptOffset !== before) {
      this.saveCursor(r);
      if (r.desktopBridge) {
        this.refreshBridgeMeta(r);
        const process = this.desktop.liveProcess(desktopId);
        this.setState(r, process ? this.bridgeState(process) : "stopped", undefined, !!process);
      }
    }
  }

  /**
   * The mod's figures for Claude app sessions, which no SDK query of ours drives: once when a session
   * is first seen, at most every 15 s while its turn runs, and once more when the turn ends. The
   * first sights are spread over polls so a host start does not ask the router about every old session at once.
   */
  private pollMacFigures(sessions: SessionSummary[]): void {
    if (!this.desktop) return;
    const seen = new Set<string>();
    let firstSights = 0;
    for (const s of sessions) {
      const record = this.records.get(s.id);
      if (record ? !record.desktopBridge : s.origin !== "desktop") continue;
      if (s.archived || !s.model) continue;
      seen.add(s.id);
      const running = s.state === "running" || s.state === "waiting" || s.state === "starting";
      const wasRunning = this.macTurns.get(s.id);
      if (wasRunning === undefined && firstSights >= FIRST_SIGHTS_PER_POLL) continue;
      this.macTurns.set(s.id, running);
      if (wasRunning === undefined) firstSights++;
      const previous = this.figuresAt.get(s.id);
      // First materialization is not a replacement: no older snapshot existed to invalidate.
      if (previous && !previous.epoch) previous.epoch = s.epoch;
      if (previous && !previous.seq && !record) previous.seq = s.lastSeq;
      // A session with no record keeps one snapshot while its transcript only grows: more events than at the last read is a new turn's worth to measure.
      const grew = !record && !!previous && previous.seq > 0 && s.lastSeq > 0 && s.lastSeq !== previous.seq;
      const changed = previous && (previous.model !== s.model || s.epoch && previous.epoch !== s.epoch || grew);
      if (wasRunning === undefined || wasRunning || running || changed) {
        const forced = wasRunning === undefined || (wasRunning && !running) || !!changed;
        void this.readFigures(s.id, record?.sdkSessionId ?? s.id, s.model, record?.contextWindow ?? null, forced, true);
      }
    }
    for (const id of this.macTurns.keys()) {
      if (seen.has(id)) continue;
      this.macTurns.delete(id);
      if (this.records.has(id)) continue;
      this.figuresAt.delete(id); this.lastFigures.delete(id); this.desktopFigures.delete(id);
    }
  }

  /**
   * The Claude app's own sidebar line for each of its sessions: the last wrap_up's recap, first
   * sentence only. Read from the transcript's tail window, and only when that file grew; the list is
   * re-sent only when a line actually changed, so an idle poll costs nothing.
   */
  private refreshStatuses(): void {
    if (!this.desktop) return;
    let changed = false;
    const seen = new Set<string>();
    for (const s of this.desktop.list()) {
      const record = this.records.get(s.id);
      if (record ? !record.desktopBridge : s.origin !== "desktop") continue;
      if (this.archived.has(s.id)) continue;
      seen.add(s.id);
      const size = this.desktop.transcriptSize(s.id);
      const cached = this.statuses.get(s.id);
      if (cached && cached.size === size) continue;
      const wrap = this.desktop.wrapUp(s.id);
      const status = wrap ? firstSentence(wrap.recap, STATUS_CAP) : "";
      this.statuses.set(s.id, { size, status });
      // A blocked question nobody has answered is still work the person owes, and a newer message
      // (which resets the transcript read) or a wrap_up without an ask ends it.
      if (wrap?.ask && wrap.blocked) {
        this.blockedQuestions.set(s.id, wrap.at ?? this.blockedQuestions.get(s.id) ?? this.now());
        // A Stop hook may have written its question after the engine already ended the turn.
        if (this.desktop.liveProcess(s.id)?.modTurn === "idle") {
          const question = this.questionAttention(s.id, "running", "idle", wrap);
          if (question) { this.setAttention(s.id, question); this.alert(s.id, { kind: "question", ask: wrap.ask, blocked: true }); changed = true; }
        }
      }
      else this.blockedQuestions.delete(s.id);
      if ((cached?.status ?? "") !== status) changed = true;
    }
    for (const id of this.statuses.keys()) if (!seen.has(id)) this.statuses.delete(id);
    for (const id of this.blockedQuestions.keys()) if (!seen.has(id)) this.blockedQuestions.delete(id);
    if (changed) this.opts.onSessions();
  }

  private statusLine(id: string): string | null { return this.statuses.get(id)?.status || null; }

  /** The wrap_up a Claude app session's newest turn left; null for any session the app does not own. */
  private desktopWrapUp(id: string): TurnWrapUp | null {
    const desktopId = this.records.get(id)?.sdkSessionId ?? id;
    return this.desktop?.has(desktopId) ? this.desktop.wrapUp(desktopId) : null;
  }

  /**
   * The attention a Claude app turn that stopped on a blocked question leaves: the person's answer is
   * what resumes it. Raised once per wrap_up — a phone's `seen` clears it, and a poll that still
   * finds the same question does not put it back. `wrap` is a reading the caller already has.
   */
  private questionAttention(id: string, from: SessionState, to: SessionState, wrap?: TurnWrapUp | null): Attention | null {
    if (to !== "idle" || (from !== "running" && from !== "waiting")) return null;
    const found = wrap === undefined ? this.desktopWrapUp(id) : wrap;
    if (!found?.ask || !found.blocked || this.askedWrapUps.get(id) === found.key) return null;
    this.askedWrapUps.set(id, found.key);
    this.blockedQuestions.set(id, found.at ?? this.now());
    return { reason: "question", at: this.now() };
  }

  /** The person sent this session a message: the previous turn's status line is over, and a question
   * that turn left is answered by whatever they typed. The size stays, so the still-unchanged
   * transcript is not read again for a recap the person has already moved past. `sentAt`: when it went to the session,
   * where the word that it arrived can come late: the turn it started may have ended by then, and what that left is new. */
  private personMessage(id: string, sentAt?: number): void {
    if (sentAt !== undefined && this.ends.get(id)?.end) {
      this.readEnd(id, true);
      if ((this.ends.get(id)?.time ?? -Infinity) > sentAt) return;
    }
    this.askedWrapUps.delete(id);
    this.blockedQuestions.delete(id);
    let changed = this.endAnswered(id);
    const cached = this.statuses.get(id);
    if (cached?.status) { this.statuses.set(id, { size: cached.size, status: "" }); changed = true; }
    if (this.attention.get(id)?.reason === "question") { this.attention.delete(id); this.saveListState(); changed = true; }
    if (changed) this.opts.onSessions();
  }

  /** What the pushes should say about an event: a Claude app turn that closed on a question pushes
   * the question instead of that it finished. */
  pushEvent(id: string, event: PushEvent): PushEvent {
    if (event.kind !== "result" || !this.records.get(id)?.desktopBridge) return event;
    const wrap = this.desktopWrapUp(id);
    return wrap?.ask ? { kind: "question", ask: wrap.ask, blocked: wrap.blocked } : event;
  }

  private learnWindow(model: string, window: number): void {
    const key = windowKey(model);
    if (!(window > 0) || this.windows.get(key) === window) return;
    this.windows.set(key, window);
    try { writeFileAtomic(this.windowsFile, JSON.stringify(Object.fromEntries(this.windows))); }
    catch (error) { (this.opts.log ?? console.error)(`[context windows] not saved: ${error instanceof Error ? error.message : String(error)}`); }
  }

  /**
   * Alerts for Mac sessions the host is not tailing: a bridged record already pushes through its
   * own appended events, so this path is for the ones only the list knows. A turn that was running
   * and is now idle finished — on a question the Claude app's wrap_up left, which is what the push
   * says instead, or otherwise ok/failed as the transcript's result reports. A session that newly
   * waits for approval asks. The first sight of a session only seeds its state.
   */
  private pollMacAlerts(sessions: SessionSummary[]): void {
    if (!this.desktop) return;
    const seen = new Set<string>();
    for (const s of sessions) {
      if (s.origin !== "desktop" || this.records.has(s.id) || this.archived.has(s.id)) continue;
      seen.add(s.id);
      // A mod approval the phone holds is pushed as its own permission event; reading it as waiting here would push twice.
      const permission = s.state === "waiting" && this.approvals.active(s.id).length === 0 || s.pending > 0;
      // Background agents still run after the main turn ended: the computer is still working.
      const background = s.state === "idle" && this.desktop.liveProcess(s.id)?.backgroundOnly === true;
      if (permission || BUSY.has(s.state) || background) this.lastBusyAt = this.now();
      const previous = this.macStates.get(s.id);
      this.macStates.set(s.id, { state: s.state, permission, ...(background ? { background } : {}) });
      const current = this.attention.get(s.id) ?? null;
      // List-only desktop sessions have no record whose setState would retire the previous
      // turn's attention. Use the same transition contract without generating startup alerts.
      const next = nextAttention(current, previous?.state ?? "stopped", s.state, this.now());
      if (next !== current) { this.setAttention(s.id, next); this.opts.onSessions(); }
      if (!previous) continue;
      if (permission && !previous.permission) this.alert(s.id, { kind: "permission" });
      else if (previous.state === "running" && s.state === "idle") {
        const wrap = this.desktop.wrapUp(s.id);
        if (!wrap?.ask) this.alert(s.id, { kind: "result", ok: this.desktop.turnOutcome(s.id) ?? true });
        else {
          // A blocked question keeps the session on "someone must answer" until they do.
          const question = this.questionAttention(s.id, "running", "idle", wrap);
          if (question) { this.setAttention(s.id, question); this.opts.onSessions(); }
          this.alert(s.id, { kind: "question", ask: wrap.ask, blocked: wrap.blocked });
        }
      }
    }
    for (const id of this.macStates.keys()) if (!seen.has(id)) this.macStates.delete(id);
  }

  /**
   * The end of a bridged record's turn (a Claude app session the phone opened). Its approvals push as the
   * permission events the host appends, but its turns leave no result event to push: a Claude app transcript
   * has no result line (0 in 108 bridged logs, 2026-12-01), so a finished turn or its closing question
   * reached no phone. Called from setState, which both the Remote Control stream and the desktop poll
   * drive, so a short turn between two polls is not missed.
   */
  private bridgedTurnEnded(r: SessionRecord): void {
    if (!this.alertsArmed || this.archived.has(r.id) || this.offerWaiting(r.id)) return;
    // The turn's last lines first: a result line among them pushes through its appended event instead.
    try { this.tailBridge(r); } catch (error) { (this.opts.log ?? console.error)(`[desktop tail] ${r.id}: ${String(error)}`); }
    if (this.bridgedResults.delete(r.id)) return;
    if (this.summaryOf(r.id)?.archived) return;
    const wrap = this.desktopWrapUp(r.id);
    const desktopId = r.sdkSessionId ?? r.id;
    this.alert(r.id, wrap?.ask ? { kind: "question", ask: wrap.ask, blocked: wrap.blocked }
      : { kind: "result", ok: (this.desktop?.has(desktopId) ? this.desktop.turnOutcome(desktopId) : null) ?? true });
  }

  /** Hand an alert to the pushes, but only when the Mac is away: the person at the desk sees it already. */
  private alert(id: string, body: AlertBody): void {
    const { onAlert, away } = this.opts;
    if (!onAlert || !away) return;
    void away().then(awayNow => { if (awayNow) onAlert(id, body); })
      .catch(error => (this.opts.log ?? console.error)(`[alert] ${id}: ${error instanceof Error ? error.message : String(error)}`));
  }

  /** A CLI id a record holds is not a session of its own: the record's row is (the list names the id in its `supersedes`). */
  has(id: string): boolean { return !this.skippedRecords.has(id) && (this.records.has(id) || !this.recordForCli(id) && (this.desktop?.has(id) ?? false)); }

  /** Archive/unarchive: only a flag. Transcripts and files are never deleted, just hidden by default. */
  setArchived(id: string, archived: boolean): boolean {
    if (!this.has(id)) throw new Error("no such session");
    const changed = archived ? !this.archived.has(id) : this.archived.has(id);
    if (changed) { if (archived) this.archived.add(id); else this.archived.delete(id); this.saveListState(); this.opts.onSessions(); }
    return changed;
  }

  /** The phone is looking at this session: clear its attention — except a permission request, which
   * only clears when the approval is answered — and remember that the phone read up to the session's
   * current activity, so the app's unread dot does not outlive the look (server.ts only forwards a
   * seen from a visibly focused phone, so a background one cannot mark anything read).
   * Reports whether anything the phone sees changed. */
  markSeen(id: string): boolean {
    let changed = false;
    const current = this.attention.get(id);
    if (current && current.reason !== "permission") { this.attention.delete(id); changed = true; }
    // Only a row the list still shows as unread needs a record: once read up to its activity, the
    // earlier timestamp stands, so a presence ping that changes nothing never rewrites list-state.json.
    // The app's files say it for every client, and a fresh row of the app's directory (the app's dot and its last
    // activity) for an appStateV1 one: the look reads both, so neither list shows the dot after it.
    const files = this.sidebar?.unreadActivity(this.records.get(id)?.sdkSessionId ?? id);
    const app = this.appAuthorityOf(id);
    const row = app?.mark === "unread" ? app.row.activityAt ?? app.observedAt : undefined;
    const activity = files === undefined ? row : row === undefined ? files : Math.max(files, row);
    if (activity !== undefined && activity > (this.readAt.get(id) ?? 0)) {
      this.readAt.set(id, Math.max(this.now(), activity)); changed = true;
    }
    if (changed) { this.saveListState(); this.opts.onSessions(); }
    return changed;
  }

  /** "Mark unread": put the attention back, guessed from what the session is doing now, and forget
   * what the phone had read so the app's unread dot can show again. */
  markUnread(id: string): Attention {
    const s = this.list().find(x => x.id === id);
    if (!s) throw new Error("no such session");
    const reason: AttentionReason = s.pending > 0 || s.state === "waiting" ? "permission" : s.state === "error" ? "failed" : "finished";
    const attention: Attention = { reason, at: this.now(), marked: true };
    const undone = this.doneAt.delete(id);
    if (this.readAt.delete(id) || undone) this.saveListState();
    this.setAttention(id, attention);
    this.opts.onSessions();
    return attention;
  }

  /**
   * "Mark done" (`t: "done"`, markDoneV1): the person says a session that failed, finished unread or asked a question no
   * approval answers needs nothing more. Its attention goes, the phone reads it up to now, and it reads as done (idle,
   * no dot) until its next activity, on every phone and after a restart. A live permission request or AskUserQuestion is
   * the person's to answer: refused. For a Claude app session whose mod runs the `done` kind, the PC is asked to agree
   * through the app's own sidebar tool (mark_completed on itself, the row menu's "Mark as completed"); without one the
   * phone's mark still holds, and the PC keeps its own dot.
   */
  markDone(id: string): void {
    const s = this.list().find(x => x.id === id);
    if (!s) throw new Error("no such session");
    if (s.pending > 0 || this.approvals.active(id).length > 0 || this.opts.permissions.pending(id).length > 0 || s.state === "waiting" && s.attention?.reason === "permission") {
      throw new CodedError("live_request", "응답 대기 중인 요청이 있어 완료로 표시할 수 없습니다. 먼저 요청에 응답해 주세요.");
    }
    const view = s[APP_VIEW];
    const at = Math.max(this.now(), s.updatedAt, view?.updatedAt ?? 0);
    this.doneAt.set(id, at);
    this.readAt.set(id, Math.max(this.readAt.get(id) ?? 0, at));
    this.attention.delete(id);
    this.blockedQuestions.delete(id);
    this.saveListState();
    this.opts.onSessions();
    if (s.appSessionId) this.modDone(this.records.get(id)?.sdkSessionId ?? id);
  }

  /** Asks a Claude app session's own mod to mark its sidebar row completed; nothing waits on it, and it is never retried. */
  private modDone(desktopId: string): void {
    if (!this.modInbox.supports(desktopId, "done", this.now())) return;
    const itemId = `done-${randomUUID()}`;
    void this.modInbox.offer({ kind: "done", sessionId: desktopId, itemId, text: "", offeredAt: this.now() }, this.opts.modOfferMs ?? 6000)?.then(state => {
      if (state !== "claimed") (this.opts.log ?? console.error)(`[mark done] ${desktopId.slice(0, 8)} not taken by its mod (${state}); the phone's mark stands`);
    });
  }

  /** An approval was answered; a permission attention clears once nothing else is still open. */
  private clearPermissionAttention(id: string): void {
    if (this.attention.get(id)?.reason !== "permission") return;
    if (this.opts.permissions.pending(id).length > 0) return;
    this.attention.delete(id);
    this.saveListState();
    this.opts.onSessions();
  }

  /** The slash commands the phone offers after "/": a Mac session's from its Remote Control init (re-read
   * after five minutes), a host session's from its own init; otherwise the latest list seen anywhere. */
  async commands(id: string): Promise<string[]> {
    if (!this.has(id)) throw new Error("no such session");
    const cached = this.commandLists.get(id);
    const bridgeId = this.desktop?.liveProcess(this.records.get(id)?.sdkSessionId ?? id)?.bridgeSessionId;
    if (bridgeId && (!cached || this.now() - cached.at > 300_000)) {
      try {
        const list = await this.bridge.commands(bridgeId);
        if (list) { this.commandLists.set(id, { at: this.now(), list }); this.lastCommands = list; return list; }
      } catch (error) { (this.opts.log ?? console.error)(`[commands] ${error instanceof Error ? error.message : String(error)}`); }
    }
    return cached?.list ?? this.lastCommands;
  }

  private continueDesktop(id: string, clientMsgId: string, bridgeMode = false, settingsOnly = false): SessionRecord {
    if (!this.desktop) throw new Error("no such session");
    // A desktop-first create's child is that create's row (mergeLaunchChild): never a second one under its CLI id.
    if ([...this.records.values()].some(r => r.desktopLaunch && r.sdkSessionId === id)) throw new Error("no such session");
    // Nor a second record for a CLI id any record holds: one app session, one row (converge).
    if (this.recordForCli(id)) throw new Error("no such session");
    // A pending launch's child, before it is bound: never resumed through the SDK (bridgeMode records only follow the
    // app's own session, and are folded into the create's row once bound).
    if (!bridgeMode && this.launchOwnsCli(id)) throw new CodedError("desktop_starting", DESKTOP_STARTING);
    const { summary: s, open } = this.desktop.continuation(id);
    if (open && !bridgeMode) throw new DesktopBlockedError();
    const log = this.desktop.importInto(id, path.join(this.opts.dir, "sessions", id), this.now);
    // The app's registry records the folder the conversation runs in now; the transcript's first
    // line keeps the one it started in (a conversation moved folders, issue #82).
    const cwd = this.desktop.liveProcess(id)?.cwd ?? s.cwd;
    const r: SessionRecord = { id, sdkSessionId: id, cwd, model: s.model, effort: s.effort, permissionMode: s.permissionMode ?? "default", title: s.title, createdAt: s.createdAt, updatedAt: this.now(), state: "stopped", createdBy: clientMsgId, contextWindow: null, desktopHandoff: "excluded" };
    if (bridgeMode) { r.desktopBridge = true; r.transcriptOffset = this.desktop.transcriptSize(id); }
    Object.assign(r, this.desktopModels.get(id));
    this.desktopModels.delete(id);
    this.logs.set(id, log);
    this.records.set(id, r);
    this.save();
    // The import moved the cursor to the end: an offer the transcript left open before it is still the app's card waiting.
    if (bridgeMode) this.awaitOpenOffers(id);
    if (!settingsOnly) this.append(id, { kind: "notice", code: bridgeMode ? "desktop_bridge" : "desktop_resumed" });
    this.opts.onSessions();
    return r;
  }

  /** Includes accepted work whose running state is not recorded yet. */
  busy(): boolean {
    if (this.creating.size || this.sending.size || this.draining.size || this.handingOff.size) return true;
    for (const r of this.records.values()) if (BUSY.has(r.state)) return true;
    return false;
  }

  /**
   * Whether Claude is working on this computer right now: a turn starting, running or waiting, an
   * approval or blocked question waiting, background work a finished turn left running, a Claude
   * app conversation the host tails, or one the list-only desktop path already alerts on. The
   * relay's dead-man switch is armed only while this is true (src/watch.ts), so a quiet computer
   * that sleeps never triggers a "disconnected" push.
   */
  workActive(): boolean {
    // Whatever is seen working renews the idle tail, so the two quiet minutes start when the last
    // of it ends (a long-pending question answered between polls included), not when a turn did.
    if (this.workObserved()) {
      this.lastBusyAt = this.now();
      return true;
    }
    // A turn that ran within the last WATCH_IDLE_MS still counts: a fast turn can fall between two
    // polls, and the dead-man switch must stay armed through the gap.
    return this.lastBusyAt !== null && this.now() - this.lastBusyAt < WATCH_IDLE_MS;
  }

  /** Work seen right now (workActive without the idle tail). */
  private workObserved(): boolean {
    if (this.creating.size || this.sending.size || this.draining.size || this.handingOff.size) return true;
    for (const r of this.records.values()) {
      if (BUSY.has(r.state)) return true;
      // A host-run turn that ended can leave an async Agent or a background shell running; the
      // computer is still working then (background-activity.ts). Seeing it active renews the idle
      // tail, so the two quiet minutes start when that background work finishes, not when the turn did.
      // A session handed to the Claude app is the app's to report: its registry status below counts
      // background work, while the tailed transcript can leave a finished task looking started
      // forever (a 2026-11-10 handoff kept every night's sleep reporting "PC disconnected").
      if (!r.desktopBridge && !this.canTailHandoff(r) && this.hasBackgroundWork(r.id)) return true;
      // A tailed or handed-off Claude app conversation keeps its state in the app's registry.
      const process = this.desktop?.liveProcess(r.sdkSessionId ?? r.id);
      if (process && (process.status !== "idle" || process.backgroundOnly)) return true;
      if (this.opts.permissions.pending(r.id).length > 0) return true;
    }
    // Claude app sessions the list only alerts on (pollMacAlerts): running, waiting for approval.
    for (const state of this.macStates.values()) if (BUSY.has(state.state) || state.permission || state.background) return true;
    // A question the Claude app's wrap_up left is a stopped turn that waits for the person (issue #82).
    // Read from the question's own pending state: a phone opening the session clears the attention
    // flag (markSeen), but the session still waits for that answer. Only a fresh one: a question
    // nobody has answered for WATCH_QUESTION_MS is not this computer working, and two left for days
    // kept every sleep reporting "PC disconnected" (2026-12-03..07).
    for (const askedAt of this.blockedQuestions.values()) if (this.now() - askedAt < WATCH_QUESTION_MS) return true;
    for (const attention of this.attention.values()) if (attention.reason === "permission") return true;
    return false;
  }

  /** A host-run session's confirmed running background work (BackgroundActivity.active). A
   * scheduled cron job asks nothing of this computer now, so it does not count. */
  private hasBackgroundWork(id: string): boolean {
    // An unreadable log cannot confirm work, and must not take the dead-man switch down with it.
    try { return this.taskState(id).activity.active.some((task) => task.kind !== "schedule"); } catch { return false; }
  }

  /** Reserve idle synchronously; deferred desktop/queue callbacks may not start another turn. */
  prepareRefresh(): boolean {
    if (this.shuttingDown || this.busy()) return false;
    this.shuttingDown = true;
    this.closeQueueWatch();
    return true;
  }

  /**
   * The listed id a Claude app session's mod means by its CLI session id (`$.session.id()`): the record that holds
   * that CLI (a phone-created session handed to the app), else the CLI id itself. Never the id a /clear in place moved
   * it to: a late push of the conversation before the /clear names that conversation's own id, and its rows are not
   * the next one's (the old id is no longer listed, so nothing of it is sent).
   */
  activityTarget(cliId: string): string {
    const held = this.recordForCli(cliId);
    if (held) return held.id;
    // The first push of a conversation a /clear in the Code tab started can come before the host has seen the app's
    // row name it (the sidebar is read at most every 3 s). If the app session's row names it now, its record follows
    // there first, so the turn's activity is the row's from its first push, not filed under an id no list holds.
    if (this.sidebar && CLI_ID.test(cliId) && !this.sidebar.read().sessions.has(cliId) && this.sidebar.read(250).sessions.has(cliId)) {
      this.followAppMovesSafely();
      const followed = this.recordForCli(cliId);
      if (followed) return followed.id;
    }
    return cliId;
  }

  /** Whether a streamed block's words are confirmed by a transcript line, under the key they were streamed with or the
   * row they actually went out under (the mod's, when it published first and Remote Control joined its row). */
  private blockWritten(stream: DesktopStream, block: { key: string; published?: string }): boolean {
    return stream.written.has(block.key) || block.published !== undefined && stream.written.has(block.published);
  }

  /** Whether lines Remote Control announced for an earlier message are still missing from the transcript. A message
   * that ended (message_stop) leaves its own pending lines behind any words that come after it. */
  private streamBarrier(stream: DesktopStream): boolean {
    return [...stream.awaiting.values()].some(message => message !== stream.message || stream.ended);
  }

  /** Drops the awaited lines of earlier messages that have waited out STREAM_ORDER_WAIT_MS since their own announcement,
   * and says whether any earlier line is still awaited (one announced since keeps its full wait). `ended`: a message
   * that ended leaves its own lines behind words that come after it too (streamBarrier). */
  private expireOverdueLines(stream: DesktopStream, ended: boolean): boolean {
    const now = this.now();
    let waiting = false;
    for (const [uuid, message] of [...stream.awaiting]) {
      if (message === stream.message && !(ended && stream.ended)) continue;
      if (now - (stream.announced.get(uuid) ?? now) >= STREAM_ORDER_WAIT_MS) { stream.awaiting.delete(uuid); stream.announced.delete(uuid); }
      else waiting = true;
    }
    return waiting;
  }

  /** The mod's fragment into the log under its row key; false when the write failed (the transcript still brings the words). */
  private publishLive(id: string, session: string, producer: string, block: LiveFragment, stream: DesktopStream | undefined): boolean {
    // Held words name the CLI conversation they came from: if the record follows another one now (the app cleared the
    // session in place while they waited), they are the old conversation's and have no row in the new one.
    const held = this.records.get(id)?.sdkSessionId;
    if (held !== undefined && held !== session) return true;
    const delta = this.desktop?.keysFor(session).fragment(block, producer, stream?.blocks.get(block.index));
    if (!delta) return true;
    try {
      this.appendFor(id, block.kind === "text" ? { kind: "delta", msg: delta.key, text: delta.text }
        : { kind: "thinking", msg: delta.key, block: 0, text: delta.text, delta: true, ...(!stream?.legacyProgress && { desktopLive: true as const }) }, true, true);
      return true;
    } catch { this.opts.log?.("[desktop stream] preview write failed; awaiting transcript"); return false; }
  }

  private holdModLive(id: string): void {
    const stream = this.desktopStreams.get(id);
    if (!stream || stream.modTimer) return;
    stream.modTimer = setTimeout(() => { stream.modTimer = null; this.flushModHeld(id); }, 120);
  }

  /** Release the held fragments once the earlier lines are in the log, or after STREAM_ORDER_WAIT_MS, or at once when forced. */
  private flushModHeld(id: string, force = false): void {
    const stream = this.desktopStreams.get(id);
    if (!stream) return;
    if (stream.modTimer) { clearTimeout(stream.modTimer); stream.modTimer = null; }
    if (!stream.modHeld.length) { stream.modHeldSince = null; return; }
    const r = this.records.get(id);
    if (!force && this.streamBarrier(stream) && !this.shuttingDown) {
      if (r) { try { this.tailBridge(r); } catch (error) { (this.opts.log ?? console.error)(`[desktop tail] ${id}: ${String(error)}`); } }
      if (this.streamBarrier(stream)) {
        stream.modHeldSince ??= this.now();
        // The lines that did not come in time are given up, and only they: a line announced since keeps its own wait.
        if (this.expireOverdueLines(stream, true)) { this.holdModLive(id); return; }
      }
    }
    stream.modHeldSince = null;
    if (this.shuttingDown) { stream.modHeld.length = 0; return; }
    for (const held of stream.modHeld.splice(0)) if (!this.publishLive(id, held.session, held.producer, held.block, stream)) break;
  }

  /** Only act on activity that survived the producer/generation/sequence and ended-turn checks. */
  receiveActivity(store: ActivityStore, body: ActivityPush): PushOutcome {
    const id = this.activityTarget(body.session);
    const outcome = store.push(id, body);
    if (!outcome.ok || !this.desktop || this.shuttingDown || this.live.has(id)) return outcome;
    const status = body.status;
    const turn = store.activity(id)?.turnId;
    // A public id the app's /clear in place moved on from is in `moved`, but a record that followed it to the new
    // conversation still holds that id: its words are the ones the record's current CLI conversation sends.
    const current = this.records.get(id)?.sdkSessionId === body.session;
    if (body.live && this.attached.has(id) && (!this.moved.has(id) || current) && !this.retired.has(id) &&
        (this.records.has(id) || this.desktop.snapshot(body.session))) {
      const keys = this.desktop.keysFor(body.session);
      for (const block of body.live) {
        if (block.turnId !== turn && !(status?.phase === "idle" && status.turnId === block.turnId)) continue;
        const stream = this.desktopStreams.get(id);
        const producer = `${body.producer}:${body.generation}`;
        // Remote Control announced a line the transcript has not written: the mod's words, like Remote Control's own
        // (flushDesktopStream), wait for it, or the line would land below them. What is held keeps its order.
        if (stream && (stream.modHeld.length || this.streamBarrier(stream))) {
          stream.modHeld.push({ session: body.session, producer, block });
          stream.modHeldSince ??= this.now();
          if (stream.modHeld.length > 512) this.flushModHeld(id, true); else this.holdModLive(id);
          continue;
        }
        if (!this.publishLive(id, body.session, producer, block, stream)) break;
      }
    }
    if (!status || status.phase !== "idle" && turn !== status.turnId) return outcome;
    const running = status.phase !== "idle";
    // A turn other than the one the submission found running, reported running now, is the one the submission started.
    const submitted = this.modSubmitted.get(body.session);
    if (submitted && running && status.turnId !== submitted.turn) submitted.started = true;
    this.modLastTurn.set(body.session, status.turnId);
    if (this.modLastTurn.size > 100) this.modLastTurn.delete(this.modLastTurn.keys().next().value!);
    if (!this.desktop.modTurn(body.session, running, body.sentAt)) return outcome;
    const process = this.desktop.liveProcess(body.session);
    if (!process?.modTurn) return outcome;
    const record = this.records.get(id);
    const bridge = record?.environmentBridgeId ?? process.bridgeSessionId;
    if (!running && bridge && (this.bridgeRunning.get(bridge) ?? 0) <= body.sentAt) this.bridgeRunning.delete(bridge);
    if (record && (record.desktopBridge || this.canTailHandoff(record))) {
      if (!this.opts.permissions.pending(id).length) this.setState(record, this.bridgeState(process, bridge));
    } else if (!record && !this.moved.has(id)) {
      // A list-only session has no record to transition. Reuse the desktop alert and attention rules.
      this.pollMacAlerts(this.list());
      // The board's end follows the turn as setState has it follow for a record, before the list goes out.
      if (running) this.endStarted(id);
      else if (this.attention.has(id)) this.readEnd(id, true);
      this.opts.onSessions();
    }
    if (!running && this.sendQueue.items(id).length) void this.drainQueue(id);
    return outcome;
  }

  /**
   * Whether the app session this record follows has moved on from the CLI id the record still holds: the app's rows
   * name it only among the ids they left (a /clear typed in the Code tab, before or after the next turn started the new
   * conversation; while no turn has, the row names no CLI id at all), and the record has not followed yet
   * (followAppMoves). Nothing is delivered to that conversation:
   * an SDK resume of it would write a conversation the app has cleared (red team 2026-12-08). What is sent waits
   * (desktop_waiting) and goes to the new one once the record follows there. A writer the host has not started yet (its
   * start() waits for the router) is no writer: nothing has written the conversation, and its start checks again.
   */
  private appMovedOn(r: SessionRecord, fresh = false): boolean {
    const cli = r.sdkSessionId;
    if (!cli || !this.sidebar || !this.followsApp(r) || this.live.get(r.id)?.started) return false;
    const rows = this.sidebar.read(fresh ? 0 : undefined);
    return rows.superseded.has(cli) && !rows.sessions.has(cli);
  }

  /**
   * appMovedOn, with the app's records read afresh whenever the conversation's CLI is not running: then nothing but
   * the app's records stands between a send and an SDK resume of it, and the sidebar is cached for up to 3 s. A /clear
   * typed in the Code tab right after a cached read ends the CLI at once, and the cache still named it as the row's
   * conversation, so the host resumed the conversation the app had just cleared (red team 2026-12-08, round 2).
   */
  private appMovedOnNow(r: SessionRecord): boolean {
    return this.appMovedOn(r, !!r.sdkSessionId && !this.desktop?.liveProcess(r.sdkSessionId));
  }

  /** Whether this record follows a Claude app session's row (Remote Control, or handed off and tailed): the app moves it on. */
  private followsApp(r: SessionRecord): boolean { return !!r.desktopBridge || r.desktopHandoff === "attempted"; }

  /** A record that must stay whatever else holds its app session: a create's own row, an environment the host made, or one the host drives. */
  private pinned(r: SessionRecord): boolean { return !!r.desktopLaunch || !!r.environmentBridgeId || !this.followsApp(r); }

  /** Of two records for one app session, the one that stays when they are merged: a pinned one, then the newer conversation, then the id. */
  private outranks(a: SessionRecord, b: SessionRecord): boolean {
    if (this.pinned(a) !== this.pinned(b)) return this.pinned(a);
    if (a.createdAt !== b.createdAt) return a.createdAt > b.createdAt;
    return a.id < b.id;
  }

  /**
   * The record that holds CLI session `cliId` now. One app session has one record (converge); should two ever hold the
   * same id, the one that stays when they are merged answers, so activity, sends and settings all land on the same row
   * (2026-12-08: the first of two such records took the activity while the list showed both).
   */
  private recordForCli(cliId: string): SessionRecord | undefined {
    let best: SessionRecord | undefined;
    for (const r of this.records.values()) if (r.sdkSessionId === cliId && (!best || this.outranks(r, best))) best = r;
    return best;
  }

  /** Whether a record can be merged into another now: it follows the app, and nothing of it is in flight on the host. */
  private foldable(r: SessionRecord): boolean {
    return !this.pinned(r) && !r.environmentCreateUnknown && !this.live.has(r.id) && !this.handingOff.has(r.id) && !this.closing.has(r.id) &&
      !this.sessionLanes.has(r.id) && !this.sendQueue.items(r.id).some(item => item.claimedBy) && this.opts.permissions.pending(r.id).length === 0;
  }

  /**
   * One app session, one record. Two records come to hold one CLI id when a second was adopted for an id a record
   * already held and a later /clear moved both (2026-12-08: 5d099084 and 4455d8ae both on 2aa89d4f, each listed, each
   * naming the other as superseded); two hold ids of one app session when a record was made for the new conversation
   * before the old one followed. The record that stays is the one holding the app session's newest id (outranks
   * between equals); every other is folded into it, one way: its id and what the host holds under it lead to the one
   * that stays. Returns whether anything was folded.
   */
  private converge(): boolean {
    const groups: { ids: string[]; records: SessionRecord[] }[] = [];
    const byCli = new Map<string, SessionRecord[]>();
    for (const r of this.records.values()) if (r.sdkSessionId) byCli.set(r.sdkSessionId, [...(byCli.get(r.sdkSessionId) ?? []), r]);
    for (const [cli, records] of byCli) if (records.length > 1) groups.push({ ids: [cli], records });
    const rows = this.sidebar?.read();
    for (const row of new Set([...rows?.sessions.values() ?? [], ...rows?.cleared.values() ?? []])) {
      // Newest first: the id the row names now, then the ids it left, latest first.
      const ids = [...(row.cliSessionId ? [row.cliSessionId] : []), ...[...row.prior].reverse()];
      const records = [...this.records.values()].filter(r => r.sdkSessionId && this.followsApp(r) && ids.includes(r.sdkSessionId));
      if (records.length > 1) groups.push({ ids, records });
    }
    let folded = false;
    for (const group of groups) {
      // Never into a record whose log cannot be read: the row would be gone with the one folded into it.
      const records = group.records.filter(r => this.records.get(r.id) === r && this.readable(r));
      if (records.length < 2) continue;
      const age = (r: SessionRecord) => group.ids.indexOf(r.sdkSessionId!);
      const stays = records.reduce((best, r) => this.pinned(r) !== this.pinned(best) ? (this.pinned(r) ? r : best)
        : age(r) !== age(best) ? (age(r) < age(best) ? r : best) : this.outranks(r, best) ? r : best);
      for (const r of records) if (r !== stays && this.foldable(r)) { this.foldRecord(r, stays); folded = true; }
    }
    return folded;
  }

  /** Whether this record's log opens (a record skipped in recovery is not in `records` at all). */
  private readable(r: SessionRecord): boolean {
    try { this.log(r.id); return true; } catch { return false; }
  }

  /** Ids of records folded into another (`list-state.json`, newest last, RETIRED_MAX), so a late read by the old id (a
   * phone's pump retry, a host restarted since) reaches the one that stays, and never the old conversation's transcript. */
  private retired = new Set<string>();

  /**
   * The record a folded record's id leads to now (converge), or undefined for an id that was never folded or has a
   * record again. Kept in the list state (`retired`, with the move in `moved`), so it holds across a host restart.
   * A phone that attaches by the old id is sent the list that leads it on (server attach), never events under it.
   */
  successor(id: string): string | undefined {
    if (!this.retired.has(id) || this.records.has(id)) return undefined;
    const to = this.followed(id);
    return to !== id && this.records.has(to) ? to : undefined;
  }

  /** Folds record `old` into `into`: its queue, receipts, attention and read mark move, and its id leads to `into` (the list's `supersedes`). */
  private foldRecord(old: SessionRecord, into: SessionRecord): void {
    this.closeOffers(old.id, "aborted");
    this.closeBridge(old.id);
    this.unwatchDesktop(old.id);
    for (const [key, log] of [...this.logs]) {
      if (key !== old.id && !key.startsWith(`${old.id}/`)) continue;
      log.close();
      this.logs.delete(key);
    }
    this.seenIds.delete(old.id);
    // Photos uploaded under the old id for a send still on its way go with it: the old id reads as `into` from now on.
    try { this.carryUploads(old.id, into.id); }
    catch (error) { (this.opts.log ?? console.error)(`[sessions] photos of ${old.id.slice(0, 8)} not carried: ${error instanceof Error ? error.message : String(error)}`); }
    this.records.delete(old.id);
    this.persistedOffsets.delete(old.id);
    this.carryState(old.id, into.id);
    for (const [from, to] of [...this.moved]) if (to === old.id) { if (from === into.id) this.moved.delete(from); else this.moved.set(from, into.id); }
    this.moved.set(old.id, into.id);
    this.retired.delete(into.id);
    this.retired.add(old.id);
    for (const id of [...this.retired].slice(0, Math.max(0, this.retired.size - RETIRED_MAX))) this.retired.delete(id);
    this.saveListState();
    this.save();
    (this.opts.log ?? console.error)(`[sessions] folded record ${old.id.slice(0, 8)} into ${into.id.slice(0, 8)}: one app session, one row`);
    // Phones attached to the old id stop being sent it (their pending pumps with it); the list leads them to `into`.
    this.opts.onRetired?.(old.id, into.id);
  }

  summaryOf(id: string): SessionSummary | undefined {
    const r = this.records.get(id);
    if (r) return this.summary(r);
    // A Mac session the host is not tailing has no record: its push (onAlert) still needs a title.
    const listed = this.desktop?.has(id) ? this.list().find(s => s.id === id) : undefined;
    if (!listed?.board) return listed;
    // The pushes read this: what a board says stays in the phones' lists.
    const { board: _, ...rest } = listed;
    return rest;
  }

  /** Only the encrypted native push path asks for private turn context. */
  async pushContext(id: string, event: PushEvent): Promise<PushContext> {
    const summary = this.summaryOf(id);
    const record = this.records.get(id);
    const context: PushContext = summary ? { title: summary.title === id ? "" : summary.title, cwd: summary.cwd } : {};
    if (event.kind === "result") {
      if (record) {
        // onEvent fires immediately after append, before a later turn can change this cursor.
        const log = this.log(id);
        const seq = "seq" in event && typeof event.seq === "number" ? event.seq : log.lastSeq;
        context.text = log.lastAssistantText(seq);
      } else Object.assign(context, this.desktop?.pushContext(id));
    }
    // A carded session offer reads as the answer it waits for, with its title.
    if (event.kind === "permission" && "id" in event) {
      const asked = this.opts.permissions.get(event.id);
      if (asked && isSessionOffer(asked.tool, object(asked.input))) context.offer = true;
    }
    if (event.kind === "permission" && !("tool" in event)) {
      const bridgeId = this.desktop?.liveProcess(record?.sdkSessionId ?? id)?.bridgeSessionId;
      if (bridgeId) {
        // The newest: a request the desktop app answered may stay listed open for good, and the oldest one would name it.
        const request = (await this.bridge.openRequests(bridgeId))?.at(-1);
        if (request) {
          context.tool = request.tool;
          context.summary = summarize(request.tool, request.input, summary?.cwd ?? "");
          if (isSessionOffer(request.tool, request.input)) context.offer = true;
        }
      }
    }
    return context;
  }

  private sessionControls(id: string): SessionControls {
    const r = this.records.get(id);
    const desktopId = r?.sdkSessionId ?? id;
    const process = this.desktop?.liveProcess(desktopId);
    const desktop = r?.desktopBridge || this.desktop?.isOpen(desktopId);
    const enabled = !desktop || !!(r?.environmentBridgeId ?? process?.bridgeSessionId) && !this.bridgeProblem && !this.bridges.get(id)?.failed;
    const appSettings = !!this.desktopSettings?.appSessionIdFor(desktopId);
    return { model: enabled || appSettings, effort: enabled || appSettings, permissionModes: enabled ? [...PERMISSION_MODES] : [] };
  }

  /** The record keeps the requested launch choice; confirmation stays on the live query until restart. */
  private effectiveSettings(r: SessionRecord): { model: string; effort: Effort | null; pendingSettings?: SettingsResult["pending"] } {
    if (!this.live.get(r.id)?.restartAfterTurn) return { model: r.model, effort: r.effort };
    return { model: r.confirmedSettings?.model ?? r.model, effort: r.confirmedSettings?.effort ?? null,
      pendingSettings: { model: r.model, effort: r.effort } };
  }

  /**
   * The permission mode a Claude app session is in: whichever was said last of the mode confirmed for the phone, the one
   * its newest prompt names in the transcript, and the one its mod reads from the engine. The confirmation alone used to
   * stand for good, so a mode changed on the computer after it never showed. A prompt line with no time of its own proves
   * nothing against a confirmation.
   */
  private modeInForce(desktopId: string, r?: SessionRecord): PermissionMode | undefined {
    let mode = r?.confirmedSettings?.permissionMode;
    let at = mode ? r?.modeConfirmedAt ?? 0 : -Infinity;
    const named = this.desktop?.permissionMode(desktopId), namedAt = this.desktop?.permissionModeAt(desktopId);
    if (named && (!mode || namedAt !== undefined && namedAt > at)) { mode = named; at = namedAt ?? -Infinity; }
    const report = this.modInbox.modeReport(desktopId);
    const read = report && report.at > at ? PERMISSION_MODES.find(known => known === report.mode) : undefined;
    return read ?? mode;
  }

  private summary(r: SessionRecord): SessionSummary {
    const log = this.log(r.id);
    const process = r.desktopBridge ? this.desktop?.liveProcess(r.sdkSessionId ?? r.id) : undefined;
    // A handed-off session the app is running (a mod-typed or app-typed turn): its state is the app's.
    const tailed = !r.desktopBridge && this.canTailHandoff(r);
    const appRun = tailed ? this.desktop?.liveProcess(r.sdkSessionId!) : undefined;
    const appState: SessionState | undefined = appRun && appRun.status !== "idle" ? (appRun.status === "waiting" ? "waiting" : "running") : undefined;
    const state = this.offerState(r.id, r.environmentBridgeId && r.state === "error" ? r.state : process ? this.bridgeState(process, r.environmentBridgeId ?? process.bridgeSessionId) : r.environmentBridgeId ? this.environmentState(r) : r.desktopBridge ? "stopped" : appState ?? r.state);
    // Remember the last sight of work for workActive's idle tail (called for every record each poll).
    if (BUSY.has(state)) this.lastBusyAt = this.now();
    // Main-turn idleness does not finish background work. Keep transcript observations separate
    // from a complete engine inventory, which only the SDK Stop hook can confirm here.
    const working = process?.status === "busy" || process?.status === "shell";
    const activity = r.desktopBridge ? null : this.taskState(r.id).activity;
    // Background work is work: seeing it active keeps the idle tail moving, so the two quiet
    // minutes start when the background agent finishes (workActive's branch says the same).
    // A session handed to the Claude app counts through the app's registry instead (workObserved).
    if (!tailed && activity?.active.some(task => task.kind !== "schedule")) this.lastBusyAt = this.now();
    const taskList = r.desktopBridge ? this.desktop?.backgroundTaskList(r.sdkSessionId ?? r.id) ?? [] : activity?.active ?? [];
    const taskHistory = r.desktopBridge ? this.desktop?.backgroundTaskHistory(r.sdkSessionId ?? r.id) ?? [] : activity?.history ?? [];
    const turnStartedAt = working ? this.desktop?.turnStartedAt(r.sdkSessionId ?? r.id) ?? null : null;
    const plan = r.desktopBridge ? this.desktop?.plan(r.sdkSessionId ?? r.id) ?? [] : shownPlan(this.taskState(r.id).tracker.list);
    // The desktop launcher confirms opening, not permissions. Retain the SDK choice for a
    // future host resume, but do not advertise it as the app's current mode after handoff.
    const hostMode = this.live.has(r.id) || r.desktopHandoff !== "attempted" && r.desktopHandoff !== "opening";
    // A handed-off session's mode not yet put on the app (appModeToApply): until the app writes a line of its own the transcript
    // still names the phone's mode, not the app's, so the mod's report of its engine's mode comes first when there is one.
    const reported = r.appModeToApply && r.desktopBridge && this.modInbox.reportsMode(r.sdkSessionId ?? r.id, this.now()) ? PERMISSION_MODES.find(m => m === this.modInbox.lastMode(r.sdkSessionId ?? r.id)) : undefined;
    const mode = reported ? reported
      : r.desktopBridge ? this.modeInForce(r.sdkSessionId ?? r.id, r)
      : hostMode ? r.confirmedSettings?.permissionMode ?? r.permissionMode ?? "auto" : undefined;
    const status = r.desktopBridge ? this.statusLine(r.id) : null;
    return { plan, tasks: taskList.length, taskList, taskHistory, backgroundKnown: activity?.known ?? false, activityAt: activity?.at ?? null, ...(r.desktopBridge ? { desktopBridge: true, turnStartedAt, ...(process ? { background: this.background(process) } : {}) } : {}), origin: "host", readOnly: false, controls: this.sessionControls(r.id), id: r.id, title: r.title, cwd: r.cwd, ...this.effectiveSettings(r), ...(mode ? { permissionMode: mode } : {}), ...(status ? { status } : {}), state, ...(r.desktopLaunch ? { desktopCreate: launchSummary(r.desktopLaunch) } : {}), pending: this.opts.permissions.pending(r.id).length, ...this.queueSummary(r.id), ...(this.archived.has(r.id) ? { archived: true } : {}), attention: this.attention.get(r.id) ?? null, createdAt: r.createdAt, updatedAt: r.updatedAt, lastSeq: log.lastSeq, epoch: log.epoch,
      ...(log.legacyLastSeq !== log.lastSeq && { [LEGACY_LAST_SEQ]: log.legacyLastSeq }) };
  }

  log(id: string): EventLog {
    if (this.skippedRecords.has(id)) throw new Error("Session log is unreadable; session skipped during recovery");
    if (!this.records.has(id)) {
      // A record folded into another (converge) is read as the one that stays: a timer that still names it (a phone's
      // pump retry) must not throw outside any handler, nor make a second record for it.
      // Never the old id's own transcript, which may still be on disk under it: the record that stays, or nothing.
      if (this.retired.has(id)) {
        const to = this.successor(id);
        if (to) return this.log(to);
        throw new Error("no such session");
      }
      // Never a second record (or a second view) for a conversation a record holds: 2026-12-08, a record adopted this
      // way for an id another record already held, and the next /clear moved both onto one CLI id.
      if (this.recordForCli(id)) throw new Error("no such session");
      const process = this.desktop?.liveProcess(id);
      if (process?.bridgeSessionId && this.desktop?.has(id)) {
        // A big transcript is not read whole on the loop: the phone is served its end now, and the record (whose log
        // is the snapshot read in the background, moved in place) follows once that is done (desktopImported).
        if (!this.wholeNow && !this.desktop.importReady(id)) { this.bridgeAfterImport.add(id); return this.desktop.log(id); }
        this.bridgeAfterImport.delete(id);
        this.continueDesktop(id, "", true);
        this.ensureBridge(id, process.bridgeSessionId);
        return this.logs.get(id)!;
      }
      if (this.desktop?.has(id)) return this.desktop.log(id);
      throw new Error("no such session");
    }
    let log = this.logs.get(id);
    if (!log) { log = EventLog.open({ dir: path.join(this.opts.dir, "sessions", id), now: this.now }); this.logs.set(id, log); }
    return log;
  }

  /**
   * A big transcript's background import is in place (DesktopSessions.preview): a live Remote Control session a phone
   * opened becomes the record it would have become at once, and phones on the preview are sent the whole log's tail
   * (a new epoch; the server re-attaches them). Never throws: it runs from the import's own task.
   */
  private desktopImported(id: string): void {
    if (this.shuttingDown) return;
    const report = (error: unknown) => (this.opts.log ?? console.error)(`[import] ${id}: ${error instanceof Error ? error.message : String(error)}`);
    try {
      const process = this.desktop?.liveProcess(id);
      if (this.bridgeAfterImport.delete(id) && !this.records.has(id) && process?.bridgeSessionId && this.desktop?.has(id) && !this.recordForCli(id)) {
        // Its notice is appended to the new log, which tells the phones (a new epoch: they are sent its tail); the
        // bridge's connect re-reads the approvals already waiting.
        this.continueDesktop(id, "", true);
        this.ensureBridge(id, process.bridgeSessionId);
        return;
      }
    } catch (error) { report(error); }
    // Not a record (or it could not become one): the phones on the preview are sent the whole snapshot's tail.
    try {
      if (this.records.has(id) || !this.desktop?.has(id)) return;
      // As tailDesktop: the newest event names the session to the server, which sees the new epoch and sends the tail.
      const last = this.desktop.log(id).tail().events.filter(event => event.kind !== "permission" && event.kind !== "permission_decided").at(-1);
      if (last) this.opts.onEvent(id, last);
      this.opts.onSessions();
    } catch (error) { report(error); }
  }

  /** `log`, but a live Remote Control session becomes its record now even while its big transcript is still being read
   * (the rest is read at once): a stop or a settings change goes through the bridge, which needs the record. */
  private recordLog(id: string): EventLog {
    this.wholeNow = true;
    try { return this.log(id); } finally { this.wholeNow = false; }
  }

  /** Whether opening `id` now reads nothing big: its log is open, or its snapshot is whole and current. */
  logWarm(id: string): boolean {
    if (this.logs.has(id)) return true;
    return !this.records.has(id) && !!this.desktop?.snapshot(id) && !this.desktop.previewing(id);
  }

  /** Whether `id` is served from a preview of its transcript's end while the whole of it is read (older pages follow). */
  previewing(id: string): boolean { return !this.records.has(id) && !!this.desktop?.previewing(id); }

  /**
   * A Claude app session's persisted log holds, for each file the host once refused, that refusal
   * (images.ts rules have widened since). Once per host run, when a phone first looks at the session,
   * restate those events under today's rules (file-repair.ts). Returns at once: the transcript (up to
   * hundreds of MB) is read in the background, in chunks that yield, and what it finds reaches the phones
   * attached by then through the normal event path. Not on host start: most of the 99 sessions are
   * never opened. Not while a turn runs or a message waits (a restated message at the log's end would
   * read as the answer to it): tried again when the session goes idle or a phone looks at it again.
   */
  repairFiles(id: string): void {
    const r = this.records.get(id);
    if (!r?.desktopBridge || !this.desktop || this.fileRepairs.has(id) || this.skippedRecords.has(id) || this.shuttingDown) return;
    const idle = (): boolean => !BUSY.has(r.state) && !this.sendQueue.items(id).length;
    if (!idle()) { this.repairLater.add(id); return; }
    this.fileRepairs.add(id);
    this.repairLater.delete(id);
    const report = (error: unknown): void => (this.opts.log ?? console.error)(`[file repair ${id}] ${error instanceof Error ? error.message : String(error)}`);
    let log: EventLog;
    try { log = this.log(id); } catch (error) { report(error); return; }
    const dir = path.join(this.opts.dir, "sessions", id);
    repairRefusedFiles(log, dir, (want, epoch, onLine) => this.desktop!.reconvertFiles(r.sdkSessionId ?? id, want, r.cwd, epoch, onLine),
      () => !this.shuttingDown && this.logs.get(id) === log && idle()).then(result => {
      if (!result) { this.fileRepairs.delete(id); this.repairLater.add(id); return; }
      const last = result.appended.at(-1);
      if (last) this.opts.onEvent(id, last);
    }, report);
  }

  subLog(id: string, sub: string): EventLog | null {
    if (!/^sub-[\w-]{1,80}$/.test(sub)) return null;
    const record = this.records.get(id);
    // A Mac (Claude app) session's worker log lives beside its transcript, not under the host's dir.
    // Only a session the host itself drives (a resumed record) keeps the host's own sub log, so a
    // live SDK worker is written and read in the same place.
    const desktopId = record?.sdkSessionId ?? id;
    if ((!record || record.desktopBridge) && this.desktop?.has(desktopId)) return this.desktop.subLog(desktopId, sub);
    if (!this.records.has(id)) return null;
    const key = `${id}/${sub}`;
    let log = this.logs.get(key);
    if (!log) { log = EventLog.open({ dir: path.join(this.opts.dir, "sessions", id, sub), now: this.now }); this.logs.set(key, log); }
    return log;
  }

  /** The wire's blob operation is scoped to one session, including its workers and editing draft. */
  blob(id: string, blob: string): string | null {
    const data = this.log(id).blob(blob);
    if (data !== null) return data;
    // A photo uploaded under the id a conversation had just before it moved (a /clear in place) is still its photo.
    for (const [from, to] of this.moved) {
      if (to !== id || !this.logs.has(from)) continue;
      const moved = this.logs.get(from)!.blob(blob);
      if (moved !== null) return moved;
    }
    for (const [key, log] of this.logs) {
      if (!key.startsWith(`${id}/sub-`)) continue;
      const workerData = log.blob(blob);
      if (workerData !== null) return workerData;
    }
    const desktopId = this.records.get(id)?.sdkSessionId ?? id;
    return this.desktop?.workerBlob(desktopId, blob) ?? this.sendQueue.editingBlob(id, blob);
  }

  /** `blob`, one slice at a time: a persisted blob is read at the offset (see EventLog.blobChunk); the in-memory ones are sliced. */
  blobChunk(id: string, blob: string, offset: number, max: number): { text: string; offset: number; next: number | null; bytes: number } | null {
    const own = this.log(id).blobChunk(blob, offset, max);
    if (own) return own;
    for (const [key, log] of this.logs) {
      if (!key.startsWith(`${id}/sub-`)) continue;
      const worker = log.blobChunk(blob, offset, max);
      if (worker) return worker;
    }
    const desktopId = this.records.get(id)?.sdkSessionId ?? id;
    const text = this.desktop?.workerBlob(desktopId, blob) ?? this.sendQueue.editingBlob(id, blob);
    if (text === null) return null;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length) throw new RangeError("Invalid blob offset.");
    const end = Math.min(text.length, offset + max);
    return { text: text.slice(offset, end), offset, next: end < text.length ? end : null, bytes: Buffer.byteLength(text) };
  }

  recentSources(): { path: string; lastUsed: number; model: string }[] {
    return Array.from(this.records.values()).map((r) => ({ path: r.cwd, lastUsed: r.updatedAt, model: r.model }));
  }

  private save(): void {
    writeFileAtomic(this.file, JSON.stringify([...this.records.values(), ...this.skippedRecords.values()], null, 1));
    // The registry now holds every record's current offset: the cursors that ran ahead of it are folded in.
    for (const r of this.records.values()) this.persistedOffsets.set(r.id, r.transcriptOffset);
    for (const id of [...this.cursors.keys()]) if (this.persistedOffsets.get(id) === this.records.get(id)?.transcriptOffset) this.cursors.delete(id);
  }

  /** A tail advance: the offset goes to `cursors.json` (see `cursors`), not through the whole registry. */
  private saveCursor(r: SessionRecord): void {
    const base = this.persistedOffsets.get(r.id);
    if (base === undefined || r.transcriptOffset === undefined) { this.save(); return; }
    // The offset belongs to the transcript it was read from (CLI session id and file); a cursor of the
    // same session keeps the inode it was first taken with, so a file replaced meanwhile still fails the check.
    const session = r.sdkSessionId ?? r.id;
    const prior = this.cursors.get(r.id);
    const ino = prior?.session === session ? prior.ino : this.desktop?.transcriptIno(session);
    if (ino === undefined) { this.cursors.delete(r.id); this.save(); return; }
    this.cursors.set(r.id, { base, offset: r.transcriptOffset, session, ino });
    this.cursorsDirty = true;
    if (this.cursorTimer || this.cursorWrite) return;
    this.cursorTimer = setTimeout(() => { this.cursorTimer = null; this.writeCursors(); }, 250);
    this.cursorTimer.unref?.();
  }

  /** One write at a time, each of the latest state; a change that lands while one runs schedules the next. */
  private writeCursors(): void {
    if (this.cursorWrite || !this.cursorsDirty || this.shuttingDown) return;
    this.cursorsDirty = false;
    const snapshot = JSON.stringify(Object.fromEntries(this.cursors));
    this.cursorWrite = writeFileAtomicAsync(this.cursorsFile, snapshot)
      .catch(error => (this.opts.log ?? console.error)(`[cursors] ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => { this.cursorWrite = null; if (this.cursorsDirty && !this.shuttingDown) this.writeCursors(); });
  }

  /** The cursors still waiting for their write, written now (on shutdown, with the loop about to end). */
  private flushCursors(): void {
    if (this.cursorTimer) clearTimeout(this.cursorTimer);
    this.cursorTimer = null;
    // A write already in flight carries an older state; the newest is written after it. If that old one
    // still lands last, the lines after its offset are read again on start, which the log's dedupe absorbs.
    if (!this.cursorsDirty && !this.cursorWrite) return;
    this.cursorsDirty = false;
    try { writeFileAtomic(this.cursorsFile, JSON.stringify(Object.fromEntries(this.cursors))); }
    catch (error) { (this.opts.log ?? console.error)(`[cursors] ${error instanceof Error ? error.message : String(error)}`); }
  }

  private saveListState(): void {
    writeFileAtomic(this.listFile, JSON.stringify({ attention: Object.fromEntries(this.attention), archived: [...this.archived], readAt: Object.fromEntries(this.readAt), moved: Object.fromEntries(this.moved),
      ...(this.doneAt.size ? { done: Object.fromEntries(this.doneAt) } : {}),
      ...(this.retired.size ? { retired: [...this.retired] } : {}) } satisfies ListState));
  }

  /** Set/clear a session's attention, persisting only when it actually changed. */
  private setAttention(id: string, next: Attention | null): void {
    const current = this.attention.get(id) ?? null;
    if (current?.reason === next?.reason && current?.at === next?.at) return;
    if (next) this.attention.set(id, next); else this.attention.delete(id);
    this.saveListState();
  }

  private taskPlans = new Map<string, { log: EventLog; cursor: number; tracker: TaskPlan; activity: BackgroundActivity }>();

  /** Replay only new durable events; a replaced epoch starts from its own list, not a previous session. */
  private taskState(id: string): { log: EventLog; cursor: number; tracker: TaskPlan; activity: BackgroundActivity } {
    let state = this.taskPlans.get(id);
    if (this.shuttingDown && state) return state;
    const log = this.log(id);
    if (!state || state.log !== log) {
      state = { log, cursor: 0, tracker: new TaskPlan(), activity: new BackgroundActivity() };
      this.taskPlans.set(id, state);
    }
    const load = (text: import("./protocol.ts").Text): string => {
      if (typeof text === "string") return text;
      const value = log.blob(text.blob);
      if (value === null) throw new Error("Task input blob is missing");
      return value;
    };
    while (state.cursor < log.lastSeq) {
      const page = log.readAfter(state.cursor, undefined, "inert");
      for (const event of page.events) { state.tracker.accept(event, load); state.activity.accept(event, load); }
      state.cursor = page.events.at(-1)?.seq ?? log.lastSeq;
      if (!page.more) break;
    }
    return state;
  }

  private invalidateActivity(id: string): void {
    const activity = this.taskState(id).activity;
    if (!activity.active.length && !activity.known) return;
    activity.invalidate();
    this.append(id, { kind: "background", tasks: activity.history, known: false }, false);
  }

  /** `touch` false: the host noticing a session is no longer live is not the session being used (a restart moved every old one to "now"). */
  private append(id: string, body: EventBody, touch = true, coalesced = false): SessionEvent {
    const previous = this.taskPlans.get(id);
    const beforePlan = (previous?.tracker.version ?? 0) + (previous?.activity.version ?? 0);
    const event = this.log(id).append(body);
    const r = this.records.get(id);
    const taskEvent = body.kind === "assistant" || body.kind === "tool_result" || body.kind === "user" || body.kind === "subagent" || body.kind === "background";
    const current = r && !r.desktopBridge && taskEvent ? this.taskState(id) : null;
    const planChanged = current && current.tracker.version + current.activity.version !== beforePlan;
    if (r && touch) r.updatedAt = this.now();
    this.opts.onEvent(id, event, coalesced);
    if (planChanged) this.opts.onSessions();
    return event;
  }

  private setState(r: SessionRecord, state: SessionState, detail?: string, touch = true): void {
    // An open session offer is a wait for the person: whatever the engine reports, the session is not running or done.
    state = this.offerState(r.id, state);
    if (r.state === state && !detail) return;
    const from = r.state;
    r.state = state;
    if (BUSY.has(state)) this.lastBusyAt = this.now();
    // A bridged session's turn can end on a question the person must answer; that outranks "finished".
    const question = r.desktopBridge ? this.questionAttention(r.id, from, state) : null;
    this.setAttention(r.id, question ?? nextAttention(this.attention.get(r.id) ?? null, from, state, this.now()));
    this.append(r.id, { kind: "state", state, ...(detail ? { detail } : {}) }, touch);
    this.save();
    // Read now, so the list that says the turn ended says how.
    if (BUSY.has(state)) this.endStarted(r.id);
    else if (this.attention.has(r.id)) this.readEnd(r.id, true);
    this.opts.onSessions();
    if (r.desktopBridge) {
      // A result line belongs to the turn it ends: one left from an earlier turn does not hold this one's push.
      if (BUSY.has(state) && !BUSY.has(from)) this.bridgedResults.delete(r.id);
      else if (BUSY.has(from) && state === "idle") this.bridgedTurnEnded(r);
    }
    if (!BUSY.has(state) && this.sendQueue.items(r.id).length) setImmediate(() => void this.drainQueue(r.id));
    if (!BUSY.has(state) && this.repairLater.has(r.id)) setImmediate(() => this.repairFiles(r.id));
  }

  // ---- the queue: messages a phone left for when the turn ends (queue.ts) ---------------------

  /** Queue a message; a session that is not busy takes it at once. An id still being sent answers
   * with that send, so its failure reaches the phone rather than an "it is queued". `steer`: sent (not queued
   * on purpose) while a turn may run, so the mod may put it into that turn (`steerable`). `receivedAt`: when the
   * host received the send (the item's `at`), which dates a steer's offer (`sentAt`). */
  enqueue(id0: string, clientMsgId: string, text: string, attachments: Attachment[] = [], front = false, steer = false, receivedAt = this.now()): Promise<void> | undefined {
    const id = this.followed(id0);
    if (!this.has(id)) throw new Error("no such session");
    // A desktop-first create the app refused, or whose start nobody can confirm, has no writer to wait for.
    const launch = this.records.get(id)?.desktopLaunch;
    if (launch && launchEnded(launch)) this.refuseWhileLaunching(id);
    if (!/^[\w-]{1,100}$/.test(clientMsgId)) throw new Error("Invalid message id.");
    if (typeof text !== "string" || (!text.trim() && !attachments.length)) throw new Error("Nothing to queue.");
    if (!Array.isArray(attachments) || attachments.length > ATTACHMENT_COUNT) throw new Error(`At most ${ATTACHMENT_COUNT} attachments.`);
    // The bytes are copied out of the session's blobs now: a desktop rebase deletes those.
    const files = attachments.map(a => {
      const data = a && typeof a.blob === "string" ? this.blob(id, a.blob) : null;
      if (!data || typeof a.name !== "string" || typeof a.mediaType !== "string") throw new Error("Attachment missing or too large (8 MB limit).");
      return { name: a.name, mediaType: a.mediaType, data };
    });
    // An id already sent, by the app or from here, is not queued again: whoever takes it from the
    // queue would run it twice (a phone that lost the answer queues it again).
    const key = `send:${id}:${clientMsgId}`;
    const receipt = this.receipts.status(key);
    if (receipt !== null) {
      if (this.receipts.conflict(key, sendFingerprint(text, attachments))) throw new Error(SAME_ID_OTHER_CONTENT);
      if (receipt === "completed") return;
      const riding = this.sending.get(key) ?? this.bridgeSends.get(`${id}/${clientMsgId}`);
      if (!riding) throw new OutcomeUnknownError();
      return Promise.resolve(riding).then(() => {});
    }
    if (this.seen(id, clientMsgId)) return;
    this.refuseWithdrawn(id, clientMsgId);
    // Never queued for a CLI outside the app: once it exits its row leaves the list and the message
    // would wait there for good (#171). The phone's queue button comes here, not through send().
    const desktopId = this.records.get(id)?.sdkSessionId ?? id;
    if (!this.live.has(id) && this.desktop?.externalProcess(desktopId)) throw new CodedError("desktop_external", DESKTOP_EXTERNAL);
    // The first message after an environment start that failed with no text (createInEnvironment) is refused
    // with that start's reason (refuseEnvironmentFirst), as from send().
    if (!this.sendQueue.items(id).some(item => item.id === clientMsgId)) this.refuseEnvironmentFirst(id, clientMsgId);
    if (!this.sendQueue.add(id, { id: clientMsgId, text, attachments: files, ...(steer ? { steer } : {}) }, receivedAt, desktopId, front)) return;
    this.watchQueueRegistry();
    this.opts.onSessions();
    const idle = !this.draining.has(id);
    void this.drainQueue(id);
    // The ack says `queued` only for a message that waits. One that is the head the drain just took (to an idle
    // session, or steering a running turn) goes now: experiment 1 acked an immediate delivery as queued.
    const item = this.sendQueue.items(id).find(queued => queued.id === clientMsgId);
    const goesNow = idle && this.draining.has(id) && !!item && this.sendQueue.items(id)[0] === item && !this.sendQueue.held(id) && !item.wait && !item.error;
    if (!goesNow) this.noteQueued(id, clientMsgId);
  }

  /** Throws the failed environment start's reason for the first new message after it, once; a replay of
   * that same message shortly after (its refusal lost with the connection) is refused again. */
  private refuseEnvironmentFirst(id: string, clientMsgId: string): void {
    const r = this.records.get(id);
    if (!r || this.seen(id, clientMsgId)) return;
    const refused = r.environmentRefused;
    if (refused?.id === clientMsgId && this.now() - refused.at < ENVIRONMENT_REPLAY_MS) throw new CodedError("environment_mode", refused.reason);
    if (!r.environmentFirstHeld) return;
    const reason = r.environmentFirstHeld;
    delete r.environmentFirstHeld;
    r.environmentRefused = { id: clientMsgId, reason, at: this.now() };
    this.save();
    throw new CodedError("environment_mode", reason);
  }

  /** The ack for a send says `queued` when the host kept the message instead of delivering it. */
  private noteQueued(id: string, clientMsgId: string): void {
    while (this.queuedAcks.size >= Sessions.ECHO_CAP) this.queuedAcks.delete(this.queuedAcks.values().next().value!);
    this.queuedAcks.add(`${id}/${clientMsgId}`);
  }

  /** Whether the host kept this send in its queue (and forgets it): the server reads it once, for the ack. */
  takeQueued(id: string, clientMsgId: string): boolean {
    return this.queuedAcks.delete(`${id}/${clientMsgId}`);
  }

  /** Take text and upload-shaped attachments back to the composer's editing draft. */
  removeQueued(id0: string, itemId: string): { text: string; attachments: Attachment[] } | null {
    const id = this.followed(id0);
    const item = this.sendQueue.items(id).find(item => item.id === itemId);
    if (!item) return null;
    if (this.running(item)) throw new Error(MOD_CLAIMED);
    this.withdrawMod(id, itemId);
    const attachments = this.restoreQueuedAttachments(id, item);
    this.sendQueue.remove(id, itemId, attachments);
    this.noteWithdrawn(id, itemId);
    this.opts.onSessions();
    return { text: item.text, attachments };
  }

  /** An item the mod has claimed or whose dispatch is in flight: it is running, so it is not the person's to change. */
  private running(item: QueueItem): boolean {
    return !!item.claimedBy || this.dispatching.has(item.id);
  }

  /** The id left the queue by removal or edit: say so in the list, so a phone that drew it as sent takes the bubble back. */
  private noteWithdrawn(id: string, itemId: string): void {
    this.sendQueue.withdraw(id, itemId, this.now());
  }

  /** A phone resent an id another phone took back out of the queue (it lost the answer): never queued or run again. */
  private refuseWithdrawn(id: string, clientMsgId: string): void {
    if (this.sendQueue.isWithdrawn(id, clientMsgId, this.now())) throw new WithdrawnError();
  }

  private restoreQueuedAttachments(id: string, item: QueueItem): Attachment[] {
    return item.attachments.map(a => {
      const data = this.sendQueue.data(a);
      if (data === null) throw new Error("Attachment missing.");
      return { blob: this.log(id).image(data), name: a.name, mediaType: a.mediaType };
    });
  }

  /**
   * Send one queued message now, into the running turn like a steer. A Claude app session that is busy
   * takes it into its running turn through a mod that can steer (steersNow); otherwise it answers
   * `desktop_busy` (code) and the message stays queued, unless `interrupt`: then the mod stops the
   * app's running turn and the message goes next (`desktop_mod_offline` when no mod answers).
   */
  sendQueued(id0: string, itemId: string, options: { interrupt?: boolean } = {}): Promise<string> {
    // The phone waits 15 s for the answer from when it asked: Send Now's whole budget counts from here.
    const receivedAt = this.now();
    // A second tap on the same message joins the attempt in flight (same result): starting another would
    // withdraw the first one's offer and make both fail. A tap after a newer Stop is a new choice: the
    // earlier attempt is refused by that Stop, so this one starts on its own.
    const holds = this.sendQueue.holdCount(this.followed(id0));
    const flying = this.sendingNow.get(itemId);
    // Once the mod has claimed it, the message is the engine's (a steer it may hold until the turn ends): a tap now
    // is told so (MOD_CLAIMED), as after the first attempt answered, rather than given the first attempt's answer.
    if (flying && this.sendQueue.items(this.followed(id0)).some(queued => queued.id === itemId && queued.claimedBy)) return Promise.reject(new Error(MOD_CLAIMED));
    if (flying && flying.holds === holds) return flying.result;
    const flight = { holds, result: undefined as unknown as Promise<string> };
    flight.result = this.sendQueuedOnce(id0, itemId, options, receivedAt).finally(() => { if (this.sendingNow.get(itemId) === flight) this.sendingNow.delete(itemId); });
    this.sendingNow.set(itemId, flight);
    return flight.result;
  }

  private async sendQueuedOnce(id0: string, itemId: string, options: { interrupt?: boolean }, receivedAt: number): Promise<string> {
    const id = this.followed(id0);
    const item = this.sendQueue.items(id).find(queued => queued.id === itemId);
    if (!item) throw new Error("That message is no longer queued.");
    // A desktop-first create with no writer (its child starting, refused, or unknown): Send Now says why, and the
    // message stays as it was (its failure kept), never answered as sent.
    this.refuseWhileLaunching(id);
    if (this.sendQueue.items(id).some(queued => this.running(queued))) throw new Error(MOD_CLAIMED);
    for (const queued of this.sendQueue.items(id)) this.withdrawMod(id, queued.id);
    // Send Now sends this one message. It does not lift the queue's hold (the person's Stop, or the
    // failure that stopped the head): a send that is refused (busy, no mod, mode) must leave the others
    // held, and one that goes through leaves them held too, unless it was the failed head the hold was for.
    const heldAtStart = this.sendQueue.held(id);
    const holdsAtStart = this.sendQueue.holdCount(id);
    const releasesFailure = heldAtStart && this.sendQueue.heldBy(id) === "failure" && item.error !== undefined;
    this.sendQueue.clearError(id, itemId);
    const lane = await this.inSessionLane<string | ModDelivery>(id, async token => {
      if (this.handingOff.has(id) || this.creating.has(this.records.get(id)?.createdBy ?? "") && !this.records.get(id)?.desktopLaunch) { this.opts.onSessions(); return id; }
      // It may have ended while this waited for the lane.
      this.refuseWhileLaunching(id);
      // Only a completed dispatch, not an edit/removal, can satisfy this send while it waits.
      if (!this.sendQueue.items(id).some(queued => queued.id === itemId) && this.receipts.status(`send:${id}:${itemId}`) === "completed") return id;
      const mayGo = (): void => {
        token.check();
        const now = this.sendQueue.items(id).find(queued => queued.id === itemId);
        if (now !== item) throw new Error("That message is no longer queued.");
        if (this.sendQueue.items(id).some(queued => this.running(queued))) throw new Error(MOD_CLAIMED);
        // A hold that was there when Send Now began lets it through; one asked for since (a Stop while it waited) stops it.
        if (this.sendQueue.held(id) && (!heldAtStart || this.sendQueue.holdCount(id) !== holdsAtStart)) throw new Error("대기열이 멈춰 메시지를 보내지 않았습니다. 대기열을 다시 시작한 후 보내 주세요.");
      };
      mayGo();
      if (this.modePending(item)) { await this.requireItemMode(id, item); mayGo(); }
      const desktopId = this.records.get(id)?.sdkSessionId ?? id;
      // A Remote Control session's plain text never rides a bridge steer (the server drops it), so an
      // interrupt stays on the mod path even when the mod has left since the message was queued.
      // A photo or a slash command the mod would run rides the same path: the server drops them as well.
      // A turn is stopped only for a message the mod can run now (an older mod cannot run a command).
      const kind = modItemKind(item.text, item.attachments);
      const runs = kind === "prompt" && !item.attachments.length || (kind === "prompt" || kind === "command") && this.modKind(id, desktopId, item.text, item.attachments) !== null;
      const rcInterrupt = !!options.interrupt && runs && this.rcAppSession(id, desktopId);
      // An item with a send receipt (a bridge post whose answer was lost) is never offered to the mod.
      const receipted = this.receipts.status(`send:${id}:${itemId}`) !== null;
      // Even when the app went idle meanwhile: no mod, no run for a Remote Control session's plain text.
      if (rcInterrupt && !receipted && !this.modConnected(desktopId)) throw new CodedError("desktop_mod_offline", DESKTOP_MOD_OFFLINE);
      const busy = (this.modBound(id, desktopId, item) || rcInterrupt) && this.appBusy(desktopId);
      if (busy && options.interrupt && runs && !receipted) {
        if (!this.modConnected(desktopId) || await this.modAbort(desktopId, receivedAt) === "failed") throw new CodedError("desktop_mod_offline", DESKTOP_MOD_OFFLINE);
        mayGo();
        // The stopped turn ends as `aborted`; the mod submits this text as the turn after it.
        const settled = this.awaitModResult(item.id);
        const offer = this.offerMod(id, desktopId, item);
        if (!offer) { settled.cancel(); throw new Error(MOD_CLAIMED); }
        if (await offer === "claimed") return kind === "command" ? id : this.modDelivery(id, item.id, settled.result);
        settled.cancel();
        mayGo();
        throw new CodedError("desktop_mod_offline", DESKTOP_MOD_OFFLINE);
      }
      // Send Now without a stop, while the app runs a turn: into that turn, the way a send steers it. Marking it busy
      // instead withdrew the drain's steer offer and left the message held until something else re-offered it
      // (experiment 1b, s6a). Dated now: the person chose the turn that runs as they tapped (steersTurn).
      if (busy && !options.interrupt && this.steersNow(id, desktopId, item)) {
        const settled = this.awaitModResult(item.id);
        const offer = this.offerMod(id, desktopId, item, undefined, true, receivedAt);
        if (!offer) { settled.cancel(); throw new Error(MOD_CLAIMED); }
        const state = await offer;
        if (state === "claimed") return this.modDelivery(id, item.id, settled.result);
        settled.cancel();
        mayGo();
        if (state === "withdrawn") throw new CodedError("desktop_mod_offline", DESKTOP_MOD_OFFLINE);
        // Unclaimed in its window: it waits for the turn to end, as below.
      }
      if (busy) {
        if (this.sendQueue.wait(id, itemId, "desktop_busy")) this.opts.onSessions();
        throw new CodedError("desktop_busy", DESKTOP_BUSY_NOW);
      }
      if (this.modClear(id, desktopId, item)) {
        const offer = this.offerMod(id, desktopId, item, "clear");
        if (offer && await offer === "claimed") return id;
        mayGo();
        // Like the drain: the /clear waits for the mod and is offered again, so the row says so.
        if (this.sendQueue.wait(id, itemId, "desktop_waiting")) this.opts.onSessions();
        throw new DesktopBlockedError();
      }
      // A mod whose inbox run is busy takes only a Stop now: the message would expire unclaimed and fail as if
      // no mod were there. It waits, as for a running turn (queueHead).
      if (this.modBound(id, desktopId, item) && this.modInbox.busy(desktopId, this.now())) {
        if (this.sendQueue.wait(id, itemId, "desktop_busy")) this.opts.onSessions();
        throw new CodedError("desktop_busy", DESKTOP_BUSY_NOW);
      }
      if (this.modEligible(id, desktopId, item)) {
        const settled = this.awaitModResult(item.id);
        const offer = this.offerMod(id, desktopId, item);
        const state = offer ? await offer : null;
        // A claim is not a delivery: Send Now answers with the mod's own result (it answered ok:true four times
        // for a message that then failed, experiment 1). A slash command may run for minutes (/compact), longer
        // than the phone waits for an answer, so it alone is answered once the mod took it.
        if (state === "claimed") return kind === "command" ? id : this.modDelivery(id, item.id, settled.result);
        settled.cancel();
        // Withdrawn is not delivered (the mod refused the claim, or a Stop took the offer back): the message is
        // still queued, so Send Now says it was not sent rather than answering success.
        if (state === "withdrawn") { mayGo(); throw new CodedError("desktop_mod_offline", DESKTOP_MOD_OFFLINE); }
        mayGo();
      }
      return this.dispatchQueued(id, item, false, token);
    });
    // The mod's result is waited for outside the session's lane: a mod that claimed and went quiet must not
    // hold every other send to this session until its result window ends.
    if (typeof lane !== "string") {
      try { await this.sendNowResult(lane, receivedAt + (this.opts.sendNowResultMs ?? SEND_NOW_RESULT_MS)); }
      catch (error) {
        // Not delivered, yet nothing failed (`late`, a Stop's refusal): the message is queued again with no error
        // and waits, its row says why. The failure hold Send Now was for has no failure left, so it ends; left on,
        // the queue stayed paused with no row to say so.
        const again = this.sendQueue.items(id).find(queued => queued.id === itemId);
        if (releasesFailure && this.sendQueue.heldBy(id) === "failure" && again && !again.error && !again.claimedBy) {
          this.sendQueue.resume(id);
          this.opts.onSessions();
          void this.drainQueue(id);
        }
        throw error;
      }
    }
    const sent = typeof lane === "string" ? lane : id;
    // The failed head went out by the person's own hand: the hold it caused ends, and the rest go on.
    if (releasesFailure && this.sendQueue.heldBy(id) === "failure" && (this.modOwners.has(itemId) || !this.sendQueue.items(id).some(queued => queued.id === itemId))) {
      this.sendQueue.resume(id);
      this.opts.onSessions();
      void this.drainQueue(id);
    }
    return sent;
  }

  /** A message on its way into the app (offered to or claimed by the mod) is listed as `sending`: the phone
   * does not draw it as waiting (it flashed in the queue for a moment before the chat, 2026-10-27), yet the
   * list keeps its place, so a second message behind it is seen as waiting. A failure lists it as failed. */
  private queueSummary(id: string): ReturnType<SendQueue["summary"]> & { withdrawn?: string[]; ran?: string[] } {
    const summary = this.sendQueue.summary(id);
    // Ids taken out of the queue by removal or edit stay listed for as long as a phone keeps a bubble for them,
    // also after a host restart (the store is saved). The host refuses the same id for longer (queue.ts).
    const kept = this.sendQueue.withdrawnSince(id, this.now(), WITHDRAWN_KEEP_MS, WITHDRAWN_MAX);
    // Commands the mod ran, as long as a phone keeps a bubble (in memory: a host restart ends a phone's wait anyway).
    const now = this.now();
    const ran = (this.ranCommands.get(id) ?? []).filter(entry => now - entry.at < WITHDRAWN_KEEP_MS).map(entry => entry.id);
    const withdrawn = { ...(kept.length ? { withdrawn: kept } : {}), ...(ran.length ? { ran } : {}) };
    if (!summary.queue) return { ...summary, ...withdrawn };
    const queue = summary.queue.map(item => {
      // A steer the engine holds until the turn ends is listed as waiting for it, not as on its way: the phone draws
      // a `sending` item as delivered and leaves it off its queue, so nothing showed for the whole turn. It stays the
      // mod's: Edit, Remove and Send Now on it are refused (MOD_CLAIMED), and the drain never offers it again.
      if (item.sending && this.steerWaits(item.id)) { const { sending: _sending, ...waiting } = item; return { ...waiting, wait: "desktop_busy" as const, modHeld: true as const }; }
      return item.error || item.sending || !this.modOwners.has(item.id) && !this.dispatching.has(item.id) ? item : { ...item, sending: true as const };
    });
    return { ...summary, queue, ...withdrawn };
  }

  /** The app owns the writer, independently of where the conversation was created. */
  private appModSession(id: string, desktopId: string): boolean {
    const process = this.desktop?.liveProcess(desktopId);
    return !process?.bridgeSessionId && !this.live.has(id) && !this.handingOff.has(id) &&
      !!(process || this.desktop?.externalProcess(desktopId) || this.desktop?.isOpen(desktopId));
  }

  /**
   * A Claude app session with Remote Control on, whether or not its mod answers now. Anthropic's server
   * no longer marks a message we post to its bridge as a person's (2026-11-18), so the CLI treats it as a
   * peer message and never runs it: text, photos and slash commands go through the mod instead (modKind).
   * Without a mod (or while it is away) nothing here changes and the bridge send stands.
   */
  private rcAppSession(id: string, desktopId: string): boolean {
    const process = this.desktop?.liveProcess(desktopId);
    return !!process?.bridgeSessionId && !this.live.has(id) && !this.handingOff.has(id);
  }

  /**
   * How a message reaches this Claude app session through its mod, or null when it does not (the
   * bridge send or the desktop wait stand). Plain text of a session without Remote Control waits for
   * its mod (queued, offered when it answers); every other kind, and anything for a Remote Control
   * session (whose bridge drops what the host posts), needs a mod that answers now. A slash command
   * also needs a mod that announced it can run one: an older mod would submit the arguments as a prompt.
   */
  private modKind(id: string, desktopId: string, text: string, attachments: readonly { mediaType?: string }[]): ModItemKind | null {
    const kind = modItemKind(text, attachments);
    if (!kind) return null;
    const app = this.appModSession(id, desktopId);
    if (!app && !this.rcAppSession(id, desktopId)) return null;
    if (kind === "command") return this.modInbox.supports(desktopId, "command", this.now()) ? kind : null;
    if (kind === "prompt" && !attachments.length && app) return kind;
    // A mod whose inbox run is busy (it reads only for a Stop meanwhile) is still this session's mod: what it would
    // run waits for it (queueHead) rather than going another way and failing as if no mod were there.
    return this.modInbox.present(desktopId, this.now()) ? kind : null;
  }

  /** Whether this queued item reaches the Claude app session through its mod: any item of a session
   * without Remote Control (the app owns the writer), what the mod can run of one with it. */
  private modBound(id: string, desktopId: string, item: QueueItem): boolean {
    return this.appModSession(id, desktopId) || this.modKind(id, desktopId, item.text, item.attachments) !== null;
  }

  /**
   * Whether this queued message may go into the app's running turn now: the person sent it (not queued it on
   * purpose) as a prompt, it is the head of a queue nobody holds, and the session's mod said it can steer
   * and is healthy, with no Stop standing. The mod submits it with `wait: false`, which enters the running
   * turn once at its next step (or starts the next turn if that one just ended). A slash command cannot.
   */
  private steerable(id: string, desktopId: string, item: QueueItem): boolean {
    return item.steer === true && !item.error && !item.claimedBy && this.sendQueue.items(id)[0] === item && !this.sendQueue.held(id) &&
      this.modKind(id, desktopId, item.text, item.attachments) === "prompt" && this.modInbox.supports(desktopId, "steer", this.now()) &&
      this.modConnected(desktopId) && !this.stopHolds(desktopId) && this.receipts.status(`send:${id}:${item.id}`) === null;
  }

  /**
   * Whether the person's Send Now may put this queued message into the app's running turn: a prompt the session's
   * mod can steer and is healthy, its inbox run free to take it, no Stop standing, and no bridge post on record for
   * it. Unlike the queue's own steer (steerable) it need not be the head or a message sent (not queued) during a
   * turn: the person picked this one, now.
   */
  private steersNow(id: string, desktopId: string, item: QueueItem): boolean {
    return this.modKind(id, desktopId, item.text, item.attachments) === "prompt" && this.modInbox.supports(desktopId, "steer", this.now()) &&
      this.modConnected(desktopId) && !this.modInbox.busy(desktopId, this.now()) && !this.stopHolds(desktopId) && this.receipts.status(`send:${id}:${item.id}`) === null;
  }

  /**
   * A queued text, photo or slash command of a Remote Control app session that waits for its mod (desktop_waiting:
   * the mod gave it back unrun, `late`) and has no other way in: the bridge drops what the host posts (#177), so
   * the drain leaves it queued for the mod rather than failing it as offline. A session Ripple started in a Remote
   * Control environment keeps its bridge send.
   */
  private waitsForMod(id: string, desktopId: string, item: QueueItem): boolean {
    const kind = modItemKind(item.text, item.attachments);
    return item.wait === "desktop_waiting" && (kind === "prompt" || kind === "command") && this.rcAppSession(id, desktopId) && !this.records.get(id)?.environmentBridgeId;
  }

  /**
   * Whether a /clear for this session is the Claude app's to run, in place through its mod: a Remote Control record,
   * the app's own session without a record, or one the app holds now. A queued one waits for the mod (desktop_waiting)
   * and never forks a fresh host session beside the app's. A session the host handed to the app keeps its fallback,
   * as does one Ripple started in a Remote Control environment. A session without a record is the app's only when the
   * app's own records name it (its session record or its sidebar row): a terminal's transcript is listed the same way,
   * and a /clear for a stopped one would wait for a mod that never comes (red team 2026-12-08, round 3).
   */
  private clearsInApp(id: string, desktopId: string): boolean {
    const r = this.records.get(id);
    if (r?.environmentBridgeId || this.handedOff(id)) return false;
    return !!r?.desktopBridge || this.appModSession(id, desktopId) || this.rcAppSession(id, desktopId) || !r && this.appNames(desktopId);
  }

  /** Whether the Claude app's own records name this CLI session: its session record, or a row of its sidebar. */
  private appNames(cliId: string): boolean {
    return !!this.desktopSettings?.appSessionIdFor(cliId) || !!this.sidebar?.read().sessions.has(cliId);
  }

  /** Text, photos or a slash command for a Remote Control session whose mod answers now. */
  private rcModItem(id: string, desktopId: string, text: string, attachments: readonly { mediaType?: string }[]): boolean {
    const kind = this.modKind(id, desktopId, text, attachments);
    return (kind === "prompt" || kind === "command") && this.rcAppSession(id, desktopId);
  }

  /** An idle app session can receive text, photos and slash commands through its mod, with Remote Control on or off. */
  private modEligible(id: string, desktopId: string, item: QueueItem): boolean {
    const kind = this.modKind(id, desktopId, item.text, item.attachments);
    // An item with a send receipt (a bridge post whose answer was lost) is not offered again: the
    // dispatch below answers it from the receipt, as the bridge path does.
    return (kind === "prompt" || kind === "command") && !this.appBusy(desktopId) && this.receipts.status(`send:${id}:${item.id}`) === null;
  }

  resumeQueue(id0: string): void {
    const id = this.followed(id0);
    if (this.sendQueue.resume(id)) { this.opts.onSessions(); void this.drainQueue(id); }
  }

  /**
   * A message the person sends is them carrying on after a Stop, so the queue goes on (`resumeQueue`), but
   * never past a message the mod may have delivered (MOD_UNKNOWN: its submit threw, or its result never
   * came). Resuming clears that failure and offers it again, which runs it twice if it had gone in; a resend
   * of its own id after a lost ack did exactly that (experiment 1, scenario 4). The person decides that one
   * with Send Now, Remove or the queue's own resume.
   */
  resumeAfterSend(id0: string): void {
    const id = this.followed(id0);
    if (this.sendQueue.items(id).some(item => item.error === MOD_UNKNOWN)) return;
    this.resumeQueue(id);
  }

  /** The phone's Stop: what is queued waits for the person instead of going on its own. */
  holdQueue(id0: string): void {
    const id = this.followed(id0);
    const newlyHeld = this.sendQueue.hold(id);
    // A Stop on a queue that was held already still takes back an offer a Send Now made past that hold.
    for (const item of this.sendQueue.items(id)) this.withdrawMod(id, item.id);
    if (newlyHeld) this.opts.onSessions();
  }
  /**
   * The socket send joins synchronously, including /clear's settings snapshot. Resolves to the id the
   * message went to: a session the Claude app moved on (a /clear in place) answers at its new id, so the
   * phone's ack names it and the phone follows.
   */
  orderedSend(id0: string, clientMsgId: string, text: string, attachments?: Attachment[], behavior?: SendBehavior): Promise<string> {
    const id = this.followed(id0);
    // Dated now, before the lane: a settings change holding the lane must not let a turn started meanwhile pass for
    // the one the person sent into (a steer enters only a turn that started no later: steersTurn).
    const receivedAt = this.now();
    return this.inSessionLane(id, token => {
      token.check();
      return this.send(id, clientMsgId, text, attachments, behavior, token, receivedAt);
    }, false);
  }

  private draining = new Set<string>();
  /**
   * Items a Send Now is delivering: the person chose them, so a hold the queue already had does not keep
   * the mod from claiming them. `holds` is the Stop count when Send Now began; a Stop asked for since is
   * newer than the choice and stops the claim.
   */
  private sendingNow = new Map<string, { holds: number; result: Promise<string> }>();
  /** Every session with something queued, from the desktop poll: Mac sessions change state without a record. */
  drainQueues(): void {
    // A record whose app session moved on follows it before anything queued for it is looked at (queueHead).
    if (this.sendQueue.sessions().length) this.followAppMovesSafely();
    for (const id of this.sendQueue.sessions()) void this.drainQueue(id);
  }

  /**
   * A cheap queue-only tick: registry idle wins over a stale Remote Control state cache. Run by a 1 s interval and the
   * registry watch, outside any handler: whatever fails in it is logged once and tried again on the next tick, never
   * thrown (a throw there ends the host).
   */
  pollQueued(): void {
    try {
      this.pollQueuedNow();
      this.problems.delete("queue poll");
    } catch (error) { this.problem("queue poll", error, "tried again on the next tick"); }
  }

  private pollQueuedNow(): void {
    if (this.shuttingDown) return;
    if (!this.sendQueue.sessions().length) { this.closeQueueWatch(); return; }
    // The sidebar this poll reads may already name the app session's next conversation: the record follows it first,
    // so nothing queued is weighed against the conversation the app cleared (queueHead).
    this.followAppMovesSafely();
    const ids = this.sendQueue.sessions();
    if (!ids.length) { this.closeQueueWatch(); return; }
    this.watchQueueRegistry();
    for (const id of ids) {
      if (this.sendQueue.held(id) || this.draining.has(id)) continue;
      const r = this.records.get(id);
      if (r && !r.desktopBridge) { void this.drainQueue(id); continue; }
      const process = this.desktop?.liveProcess(r?.sdkSessionId ?? id);
      if (process) this.noteTurnStart(r?.sdkSessionId ?? id, process);
      if (!process || process.status === "idle") void this.drainQueue(id, process?.status === "idle");
    }
  }

  private queueWatch: (() => void) | null = null;
  private queueWatchAttempted = false;
  private queueWatchTimer: ReturnType<typeof setTimeout> | null = null;

  private watchQueueRegistry(): void {
    if (!this.desktop || this.queueWatchAttempted || this.shuttingDown) return;
    this.queueWatchAttempted = true;
    this.queueWatch = this.desktop.watchRegistry(() => {
      if (this.shuttingDown || this.queueWatchTimer) return;
      this.queueWatchTimer = setTimeout(() => { this.queueWatchTimer = null; this.pollQueued(); }, 25);
    }, error => (this.opts.log ?? console.error)(`[queue registry watch] ${String(error)}; one-second polling continues`));
  }

  private closeQueueWatch(): void {
    this.queueWatch?.();
    this.queueWatch = null;
    this.queueWatchAttempted = false;
    if (this.queueWatchTimer) clearTimeout(this.queueWatchTimer);
    this.queueWatchTimer = null;
  }

  private async drainQueue(id: string, registryIdle = false): Promise<void> {
    if (this.shuttingDown || this.draining.has(id)) return;
    // Every caller drops this promise (`void`): a throw here, before the lane's catch (a wait the queue could not
    // write to a full disk), would be an unhandled rejection, which ends the host. The next poll tries again.
    let head: QueueItem | undefined;
    try { head = this.queueHead(id, registryIdle); this.problems.delete("queue drain"); }
    catch (error) { this.problem("queue drain", error, "tried again on the next poll"); return; }
    if (!head) return;
    const waited = this.sessionLanes.has(id);
    this.draining.add(id);
    try {
      await this.inSessionLane(id, token => this.drainHead(id, head, registryIdle && !waited, token), false);
    } catch (error) {
      if (this.shuttingDown) return;
      // Dispatch failures are already on the item; expiry also leaves it visible for review.
      if (error instanceof OutcomeUnknownError && this.sendQueue.items(id).includes(head) && !head.claimedBy) {
        this.sendQueue.fail(id, head.id, error.message);
        this.opts.onSessions();
      } else (this.opts.log ?? console.error)(`[queue drain] ${id}: ${String(error)}`);
    } finally {
      this.draining.delete(id);
      if (head.claimedBy || !this.sendQueue.items(id).includes(head)) void this.drainQueue(id);
    }
  }

  /** Recheck after a lane wait, without reserving a busy session on the cheap polling path. */
  private queueHead(id: string, registryIdle: boolean): QueueItem | undefined {
    if (this.handingOff.has(id) || this.closing.has(id) || this.creating.has(this.records.get(id)?.createdBy ?? "") || this.launchWaiting(id) || this.sendQueue.held(id)) return;
    const head = this.sendQueue.items(id)[0];
    if (!head || head.claimedBy) return;
    // A record still on the conversation its app session moved on from (followAppMoves has not moved it): what is
    // queued waits for the record to follow, and is never weighed against, or resumed into, the cleared conversation.
    const follower = this.records.get(id);
    if (follower && this.appMovedOn(follower)) {
      if (this.sendQueue.wait(id, head.id, "desktop_waiting")) this.opts.onSessions();
      return;
    }
    const desktopId = follower?.sdkSessionId ?? id;
    const process = this.desktop?.liveProcess(desktopId);
    // A late approval card outlives the main-loop status, including a registry-idle wake-up, and the mod's idle marker
    // (it expires after a minute, and an approval wait is often longer): an ordinary message is never released while
    // Remote Control reports the wait or the host holds an open approval. Only the person's own steer goes on, into the
    // turn that waits.
    if ((this.opts.permissions.pending(id).length || this.approvals.active(desktopId).length || process && this.bridgeState(process) === "waiting") && (head.steer !== true || process?.modTurn === "idle")) return;
    if (this.modBound(id, desktopId, head) && this.appBusy(desktopId)) {
      // A turn runs in the app: someone typed there, which lifts a Stop's hold (or a turn this host sent, after which none stood).
      this.stoppedApps.delete(desktopId);
      // A message the person sent into this turn goes into it, through the mod, instead of after it.
      if (this.steerable(id, desktopId, head)) return head;
      if (this.sendQueue.wait(id, head.id, "desktop_busy")) this.opts.onSessions();
      return;
    }
    // A message that waits for the mod (a Stop's hold, an unhealthy mod) keeps waiting while the mod is away too.
    // A Remote Control session's message is no longer the mod's once it stops polling (modKind): the drain would
    // post it to the bridge, fail it as desktop_mod_offline and hold the queue on that failure, which the mod's
    // return never cleared (red team 2026-12-08).
    const runs = modItemKind(head.text, head.attachments);
    const awaitsMod = this.modBound(id, desktopId, head) || this.rcAppSession(id, desktopId) && (runs === "prompt" || runs === "command");
    if (awaitsMod && this.stopHolds(desktopId)) {
      if (this.sendQueue.wait(id, head.id, "stopped")) this.opts.onSessions();
      return;
    }
    // A mod that failed several messages in a row gets no more on its own: the queue waits and says why, and
    // goes on once the mod delivers one (the person's Send Now) or comes back after a gap (ModInbox.listen).
    if (awaitsMod && this.modInbox.unhealthy(desktopId)) {
      if (this.sendQueue.wait(id, head.id, "mod_unhealthy")) this.opts.onSessions();
      return;
    }
    // A mod whose inbox run is busy (a steer waiting for the turn's next step, a slow submit hook) reads only for a
    // Stop meanwhile: an offer now would expire unclaimed and the message fail as if no mod were there. It waits.
    if (awaitsMod && this.modInbox.busy(desktopId, this.now())) {
      if (this.sendQueue.wait(id, head.id, "desktop_busy")) this.opts.onSessions();
      return;
    }
    // Registry idle can precede the accepted bridge turn actually starting.
    const sent = process?.bridgeSessionId ? this.bridgeRunning.get(process.bridgeSessionId) : undefined;
    if (sent !== undefined && this.now() - sent < 9000) return;
    if (!registryIdle) {
      const summary = this.has(id) ? this.summaryOf(id) : undefined;
      if (!summary || BUSY.has(summary.state)) return;
    }
    const awaiting = this.sendQueue.awaiting(id);
    const record = this.records.get(id);
    const appIdle = !!record && !record.desktopBridge && this.canTailHandoff(record) && !this.appBusy(desktopId);
    if (awaiting && !this.sendQueue.settle(id, this.eventsAfter(id, awaiting.seq), this.now(), appIdle)) return;
    return head;
  }

  private async drainHead(id: string, head: QueueItem, registryIdle: boolean, token: LaneToken): Promise<void> {
    token.check();
    if (this.queueHead(id, registryIdle) !== head) return;
    // Before the mod is offered the item too: it would submit it into the app under the app's own mode.
    if (this.modePending(head)) {
      await this.requireItemMode(id, head);
      token.check();
      if (this.sendQueue.items(id)[0] !== head || this.sendQueue.held(id)) return;
    }
    const desktopId = this.records.get(id)?.sdkSessionId ?? id;
    if (this.modClear(id, desktopId, head)) {
      const offer = this.offerMod(id, desktopId, head, "clear");
      const state = offer ? await offer : null;
      if (state === "claimed") return;
      token.check();
      if (this.sendQueue.items(id)[0] !== head || this.sendQueue.held(id)) return;
      // No mod answered in time: the /clear waits, as it does without Remote Control, and is offered again later.
      if (this.sendQueue.wait(id, head.id, "desktop_waiting")) this.opts.onSessions();
      return;
    }
    const steer = this.appBusy(desktopId) && this.steerable(id, desktopId, head);
    if (steer || this.modEligible(id, desktopId, head)) {
      const offer = this.offerMod(id, desktopId, head, undefined, steer);
      const state = offer ? await offer : null;
      if (state && state !== "expired") return;
      token.check();
      if (this.sendQueue.items(id)[0] !== head || this.sendQueue.held(id)) return;
    }
    // A steer nobody took waits for the turn to end, as any message sent into a busy session did: it never goes another way.
    if (steer) { if (this.sendQueue.wait(id, head.id, "desktop_busy")) this.opts.onSessions(); return; }
    // A Remote Control session's message the mod gave back (`late`: queued again as desktop_waiting) waits for the
    // mod, offered again on a later drain, while the mod is away or its offer expired: the bridge's post would fail
    // it as offline and hold the queue on a failure the mod's return never clears (red team 2026-12-08).
    if (this.waitsForMod(id, desktopId, head)) return;
    // A queued /clear of a Claude app session runs in place through the mod, or waits for it; it never becomes a fresh
    // host session. The gap that let it: the app's next CLI appeared after a /clear typed in the Code tab and its mod
    // had not read its inbox yet (modClear false), and the dispatch below forked a session beside the app's (round 2).
    if (modItemKind(head.text, head.attachments) === "clear" && this.clearsInApp(id, desktopId)) {
      if (this.sendQueue.wait(id, head.id, "desktop_waiting")) this.opts.onSessions();
      return;
    }
    await this.dispatchQueued(id, head, true, token);
  }

  private eventsAfter(id: string, seq: number): SessionEvent[] {
    const out: SessionEvent[] = [];
    try {
      const log = this.log(id);
      for (let after = seq; after < log.lastSeq;) {
        const page = log.readAfter(after, undefined, "inert");
        out.push(...page.events);
        if (!page.more || !page.events.length) break;
        after = page.events[page.events.length - 1]!.seq;
      }
    } catch { /* a session with no log yet has nothing after */ }
    return out;
  }

  /**
   * A first prompt withheld for a stricter mode (Plan, Default) goes out only once the app confirms that
   * mode for its session, whoever sends it: the queue's drain, Send Now, a retry after the failure that
   * withheld it, or after a host restart. The app starts a session Ripple created in acceptEdits, so
   * a send that skipped this could edit files the person meant to review. A refusal fails the item
   * with the same words as at creation and throws; the message is never sent.
   */
  /** Whether the item still has to have its mode confirmed (checked first, so an item with none adds no await to its path). */
  private modePending(item: QueueItem): boolean { return !!item.requiresMode && !this.modeConfirmed.has(item.id); }

  private async requireItemMode(id: string, item: QueueItem): Promise<void> {
    const mode = item.requiresMode;
    if (!mode || this.modeConfirmed.has(item.id)) return;
    const bridgeId = this.records.get(id)?.environmentBridgeId;
    let applied = false;
    if (bridgeId) {
      const control = this.bridge.control(bridgeId, randomUUID(), { subtype: "set_permission_mode", mode });
      applied = await Promise.race([control.then(() => true, () => false), delay(this.opts.environmentModeMs ?? 10_000).then(() => false)]);
    }
    if (!applied) {
      if (this.sendQueue.items(id).includes(item)) this.sendQueue.fail(id, item.id, ENVIRONMENT_MODE);
      this.opts.onSessions();
      throw new EnvironmentModeError();
    }
    this.modeConfirmed.add(item.id);
    while (this.modeConfirmed.size > 200) this.modeConfirmed.delete(this.modeConfirmed.values().next().value!);
  }

  private async dispatchQueued(id: string, item: QueueItem, fromQueue: boolean, token?: LaneToken): Promise<string> {
    if (this.modePending(item)) { await this.requireItemMode(id, item); token?.check(); }
    const attachments: Attachment[] = [];
    for (const a of item.attachments) {
      const data = this.sendQueue.data(a);
      if (!data) { this.sendQueue.fail(id, item.id, "Attachment missing."); this.opts.onSessions(); throw new Error("Attachment missing."); }
      attachments.push({ blob: this.log(id).image(data), name: a.name, mediaType: a.mediaType });
    }
    let before = 0;
    try { before = this.log(id).lastSeq; } catch { /* the send below creates it */ }
    // From here until the answer, the item is running (see `dispatching`): the list says `sending` and nothing may take it back.
    this.dispatching.add(item.id);
    this.opts.onSessions();
    try {
      token?.check();
      const sent = await this.deliver(id, item.id, item.text, attachments, "steer", true, token);
      this.dispatching.delete(item.id);
      this.sendQueue.remove(id, item.id);
      // Only a message sent from here waits for its own turn; one sent now rides the running turn.
      if (fromQueue) this.sendQueue.sent(id, before, this.now());
      this.opts.onSessions();
      return sent;
    } catch (error) {
      this.dispatching.delete(item.id);
      if (error instanceof DesktopBusyError) this.sendQueue.wait(id, item.id, "desktop_busy");
      else if (error instanceof DesktopBlockedError) this.sendQueue.wait(id, item.id, "desktop_waiting");
      else this.sendQueue.fail(id, item.id, error instanceof Error ? error.message : String(error));
      this.opts.onSessions();
      throw error;
    }
  }

  /**
   * Offers the queued item to the mod as what it is: a prompt (the item's text; a photo's text carries one
   * line per photo file, written here), a slash command (its name and arguments), or an in-place /clear.
   * A photo that cannot be written fails the item with a visible error and throws. A `steer` prompt is dated
   * `sentAt`: when the host received the person's send (the item's own time), or their Send Now.
   */
  private offerMod(id: string, sessionId: string, item: QueueItem, kind?: "clear", steer = false, sentAt = item.at): Promise<"claimed" | "withdrawn" | "expired"> | null {
    if (this.modOwners.has(item.id)) return null;
    const what = kind ?? (modItemKind(item.text, item.attachments) === "command" ? "command" : "prompt");
    let text = item.text;
    let command: string | undefined;
    if (what === "command") { const parsed = commandOf(item.text); command = parsed.name; text = item.attachments.length ? this.photoText(id, sessionId, item, parsed.args) : parsed.args; }
    else if (item.attachments.length) text = this.photoText(id, sessionId, item, item.text);
    this.modOwners.set(item.id, id);
    if (kind === "clear") this.clearFrom.set(item.id, sessionId);
    const offered = this.modInbox.offer({ sessionId, itemId: item.id, text, offeredAt: this.now(), ...(what === "prompt" ? {} : { kind: what }), ...(command !== undefined ? { command } : {}), ...(steer && what === "prompt" ? { steer: true as const, sentAt } : {}) }, this.opts.modOfferMs ?? 6000);
    if (!offered) { this.modOwners.delete(item.id); this.clearFrom.delete(item.id); return null; }
    return offered.then(state => { if (state !== "claimed") { this.modOwners.delete(item.id); this.clearFrom.delete(item.id); } return state; });
  }

  /**
   * The mod's result for a queued item about to be offered: registered before the offer, so a result that
   * comes at once is not missed. `cancel` when the offer was not claimed (no result will come for it).
   */
  private awaitModResult(itemId: string): { result: Promise<ModSettled>; cancel: () => void } {
    let resolve!: (settled: ModSettled) => void;
    const result = new Promise<ModSettled>(done => { resolve = done; });
    this.modWaiters.set(itemId, resolve);
    return { result, cancel: () => { if (this.modWaiters.get(itemId) === resolve) this.modWaiters.delete(itemId); } };
  }

  /** What Send Now answers once the mod reported: nothing for a delivery, the item's own failure otherwise. */
  private modDelivery(id: string, itemId: string, result: Promise<ModSettled>): ModDelivery {
    return { delivered: result.then(({ outcome, reason }) => {
      if (outcome === "submitted") return;
      // Nothing was sent and the message stays queued, waiting (its row says why).
      if (reason === "drop:stopped") throw new CodedError("desktop_stopped", MOD_STOPPED);
      // Too late to run, so not run: it is queued again and waits (its row says so), the queue offers it again.
      if (reason === "late") throw new DesktopBlockedError();
      const failed = this.sendQueue.items(id).find(item => item.id === itemId)?.error;
      throw new CodedError("mod_unknown", failed ?? MOD_UNKNOWN);
    }) };
  }

  /**
   * Waits for the mod's result for Send Now, but only until `deadline`: SEND_NOW_RESULT_MS after the host received
   * the request, the session's lane, the offer and the claim included. The phone gives up on an answer 15 s after
   * it asked (its request timeout) and then shows a failure for a message that may still go in (a submit hook can
   * take minutes; the host waits two). With no result by then, Send Now answers as for a message the mod took
   * (the phone draws it as handed over, and its row stays `sending` while the mod owns it): the outcome reaches
   * the phone through the queue list, where a failure shows on the row. Never a failure for what may still run.
   */
  private async sendNowResult(lane: ModDelivery, deadline: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pending = new Promise<"pending">(resolve => { timer = setTimeout(() => resolve("pending"), Math.max(0, deadline - this.now())); });
    try {
      if (await Promise.race([lane.delivered, pending]) === "pending") lane.delivered.catch(() => {});
    } finally { clearTimeout(timer); }
  }

  /** The text the mod submits for a queued photo message (`base`: the person's words, or a command's arguments), then where each photo is. */
  private photoText(id: string, sessionId: string, item: QueueItem, base: string): string {
    try {
      const photos = item.attachments.map(a => {
        const data = this.sendQueue.data(a);
        if (!data) throw new Error("Attachment missing.");
        return data;
      });
      return modPhotoText(base, writeModPhotos(this.photoRoot, sessionId, item.id, photos));
    } catch {
      this.sendQueue.fail(id, item.id, MOD_PHOTO_FAILED);
      this.opts.onSessions();
      throw new Error(MOD_PHOTO_FAILED);
    }
  }

  /**
   * Whether the mod answers for this Claude app session now (it read its inbox a moment ago) and is not
   * failing every message (ModInbox.unhealthy). Where a message goes is decided by `listening` alone
   * (modKind): an unhealthy mod's messages queue and wait for it (`mod_unhealthy`) instead of failing one by one.
   */
  private modConnected(desktopId: string): boolean {
    return this.modInbox.connected(desktopId, this.now());
  }

  /** A queued /clear of a Claude app session the mod answers for, with Remote Control on or off: it runs in place, not as a new session. */
  private modClear(id: string, desktopId: string, item: QueueItem): boolean {
    return this.modKind(id, desktopId, item.text, item.attachments) === "clear";
  }

  /**
   * Asks the mod to stop the Claude app session's running turn with the engine's `$.turn.abort`, which
   * leaves no Stop standing in the session (a Stop through Remote Control or the app does, and the engine
   * then drops every mod submit until someone types: experiment 1, 2026-12-07). `stopped` once the mod
   * reports it stopped the turn, `idle` when the mod found no turn running, `failed` when no mod claimed
   * the offer in time or its abort failed. Never retried on another path. `pressedAt`: when the host received
   * the person's Stop (or Send Now with interrupt); the mod stops only a turn that started no later, so a turn
   * started after it (the one meant ended while the offer and claim went round) is not stopped instead.
   */
  private modAbort(desktopId: string, pressedAt: number): Promise<"stopped" | "idle" | "failed"> {
    const itemId = `abort-${randomUUID()}`;
    const stopped = new Promise<"stopped" | "idle" | "failed">(resolve => this.abortWaiters.set(itemId, resolve));
    const offer = this.modInbox.offer({ kind: "abort", sessionId: desktopId, itemId, text: "", offeredAt: this.now(), sentAt: pressedAt }, this.opts.modOfferMs ?? 6000);
    if (!offer) { this.abortWaiters.delete(itemId); return Promise.resolve("failed"); }
    return offer.then(state => {
      if (state === "claimed") return stopped;
      this.abortWaiters.delete(itemId);
      return "failed";
    });
  }

  /** The PC's side of a mark done: said in the log only, the phone's mark stands either way. */
  private finishDone(offer: ModOffer, outcome: ModOutcome, reason?: ModReason): void {
    if (outcome !== "submitted") (this.opts.log ?? console.error)(`[mark done] ${offer.sessionId.slice(0, 8)} the Claude app kept its mark (${reason ?? outcome}); the phone's mark stands`);
  }

  private finishAbort(offer: ModOffer, outcome: ModOutcome, reason?: ModReason): void {
    const done = this.abortWaiters.get(offer.itemId);
    this.abortWaiters.delete(offer.itemId);
    done?.(outcome === "submitted" ? "stopped" : reason === "no-turn" ? "idle" : "failed");
  }

  /**
   * The mod ran /clear in place and reports the CLI session id it has now (for the offer it claimed).
   * The record, if any, follows to it and the list drops the old transcript; the phone's id for a
   * session with no record becomes the new one. Returns false for an offer not claimed for `from`.
   */
  reportMoved(itemId: string, from: string, to: string): boolean {
    if (!this.modInbox.claimed(itemId) || this.clearFrom.get(itemId) !== from || !CLI_ID.test(to) || to === from) return false;
    this.movedClears.add(itemId);
    this.repoint(from, to);
    this.converge();
    // A recorded session's new log holds the /clear's own id as an empty user event, drawn as nothing: the app
    // shows nothing for a /clear and the transcript has no line for it, so this is what takes the phone's bubble
    // back (an app that predates `SessionSummary.ran` included). A phone's resend of the id is then a duplicate.
    const owner = this.modOwners.get(itemId);
    const record = owner ? this.records.get(owner) : undefined;
    if (record?.sdkSessionId === to && !this.seen(record.id, itemId)) {
      this.append(record.id, { kind: "user", text: "", clientMsgId: itemId });
      this.rememberClientMsgId(record.id, itemId);
    }
    this.opts.onSessions();
    return true;
  }

  /** The CLI session `from` is `to` now: a record follows to it, the old transcript leaves the list. */
  private repoint(from: string, to: string): void {
    // The new transcript is listed now (a session without a record), and a record's tail can find it.
    this.desktop?.rediscover(to);
    let changed = false;
    for (const r of this.records.values()) {
      if (r.sdkSessionId !== from) continue;
      const offset = r.transcriptOffset;
      r.sdkSessionId = to;
      // Saved before the old log goes: a host that stops in between comes back to the new transcript
      // from its start, never to an empty log paired with the old transcript's cursor. Not saved (a full disk):
      // nothing moved, so the next followAppMoves tries the whole move again.
      r.transcriptOffset = 0;
      try { this.save(); }
      catch (error) {
        r.sdkSessionId = from;
        if (offset === undefined) delete r.transcriptOffset; else r.transcriptOffset = offset;
        throw error;
      }
      this.restartLog(r);
      this.opts.onConversation?.(r.id, to);
      changed = true;
    }
    const settings = this.desktopModels.get(from);
    if (settings) { this.desktopModels.set(to, settings); this.desktopModels.delete(from); }
    this.moved.set(from, to);
    // What the host holds under a recordless session's CLI id moves with it; a record keeps its own id.
    if (!changed && !this.records.has(from)) this.carryState(from, to);
    this.saveListState();
    if (changed) this.save();
  }

  /**
   * A record whose conversation the Claude app moved on to a new transcript (a /clear in place) starts its
   * log over: an empty one under a new epoch, so phones replace their copy instead of keeping the old turns
   * with the new conversation under them, and the new transcript is tailed from its start. The record's id,
   * queue, receipts, attention and settings stay. Settings outcomes are not replayed into the new log: they
   * belong to the old conversation, and one still under way publishes into the new log when it settles.
   */
  private restartLog(r: SessionRecord): void {
    this.unwatchDesktop(r.id);
    this.discardDesktopStream(r.id);
    for (const [key, log] of [...this.logs]) {
      if (key !== r.id && !key.startsWith(`${r.id}/`)) continue;
      log.close();
      this.logs.delete(key);
    }
    this.seenIds.delete(r.id);
    this.clearLogDir(path.join(this.opts.dir, "sessions", r.id));
    this.log(r.id);
    r.transcriptOffset = 0;
    r.contextWindow = null;
    this.bridgeTitleSize.delete(r.id);
    this.watchDesktop(r.id);
  }

  /**
   * Empties a log's folder for a new log (restartLog), all but the photos a phone uploaded lately (UPLOAD_KEEP_MS): a
   * send that uploaded them may still be on its way (waiting for the session's lane, or the very send whose
   * followAppMoves moved the record), and names them by id. The new log reads them as its own (EventLog.blob reads
   * any file in its blobs folder). The epoch file goes last: a host stopped part way finds the old epoch and no
   * events, never segments without an epoch.
   */
  private clearLogDir(dir: string): void {
    let names: string[];
    try { names = fs.readdirSync(dir); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    for (const name of names) if (name !== "blobs" && name !== "meta.json") fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    this.dropOldUploads(path.join(dir, "blobs"));
    fs.rmSync(path.join(dir, "meta.json"), { force: true });
  }

  /** Deletes the files of a blobs folder older than UPLOAD_KEEP_MS (by their write time, the upload's). */
  private dropOldUploads(blobs: string): void {
    let names: string[];
    try { names = fs.readdirSync(blobs); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    const now = Date.now();
    for (const name of names) {
      const file = path.join(blobs, name);
      let stat: fs.Stats;
      try { stat = fs.lstatSync(file); } catch { continue; }
      if (!stat.isFile() || now - stat.mtimeMs > UPLOAD_KEEP_MS) fs.rmSync(file, { recursive: true, force: true });
    }
  }

  /**
   * The photos a phone uploaded lately (UPLOAD_KEEP_MS) to a record folded into another, moved into the one that stays:
   * the old id reads as that record from now on (log), and a send that uploaded them before the fold names them by id.
   */
  private carryUploads(from: string, into: string): void {
    const source = path.join(this.opts.dir, "sessions", from, "blobs");
    let names: string[];
    try { names = fs.readdirSync(source); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    const target = path.join(this.opts.dir, "sessions", into, "blobs");
    const now = Date.now();
    for (const name of names) {
      const file = path.join(source, name);
      let stat: fs.Stats;
      try { stat = fs.lstatSync(file); } catch { continue; }
      if (!stat.isFile() || now - stat.mtimeMs > UPLOAD_KEEP_MS || fs.existsSync(path.join(target, name))) continue;
      fs.mkdirSync(target, { recursive: true, mode: 0o700 });
      fs.renameSync(file, path.join(target, name));
    }
  }

  /**
   * The id a session the Claude app moved on from answers to now: the newest id in its chain of moves
   * (a session with a record keeps its own id, so it is never followed). A CLI id a record holds is that record's.
   */
  private followed(id: string): string {
    let current = id;
    for (let hops = 0; hops < 16 && !this.records.has(current) && this.moved.has(current); hops++) current = this.moved.get(current)!;
    return this.records.has(current) ? current : this.recordForCli(current)?.id ?? current;
  }

  /**
   * A session with no record is known by its CLI id, so what the host holds by that id moves to the id
   * the /clear gave it: the queued messages (one sent after the /clear must not wait under the hidden old
   * id), the send receipts (a resend of a message already run must not be offered again), the attention,
   * the read mark, the archive flag, and the mod's owner of each queued item.
   */
  private carryState(from: string, to: string): void {
    this.sendQueue.rekey(from, to);
    this.receipts.moveSession(from, to);
    this.ends.delete(from);
    const attention = this.attention.get(from);
    // The new id's own attention, if it has one already, is newer than the old conversation's.
    if (attention) { this.attention.delete(from); if (!this.attention.has(to)) this.attention.set(to, attention); }
    const read = this.readAt.get(from);
    if (read !== undefined) { this.readAt.delete(from); this.readAt.set(to, Math.max(read, this.readAt.get(to) ?? 0)); }
    if (this.archived.delete(from)) this.archived.add(to);
    for (const [itemId, session] of [...this.modOwners]) if (session === from) this.modOwners.set(itemId, to);
    for (const [itemId, session] of [...this.clearFrom]) if (session === from) this.clearFrom.set(itemId, to);
    for (const key of [...this.queuedAcks]) if (key.startsWith(`${from}/`)) { this.queuedAcks.delete(key); this.queuedAcks.add(`${to}/${key.slice(from.length + 1)}`); }
    const ran = this.ranCommands.get(from);
    if (ran) { this.ranCommands.delete(from); this.ranCommands.set(to, [...(this.ranCommands.get(to) ?? []), ...ran]); }
  }

  /** A slash command (or /clear) the mod ran for this phone id: no conversation line will match its bubble. */
  private noteRan(id: string, itemId: string): void {
    const now = this.now();
    const kept = (this.ranCommands.get(id) ?? []).filter(entry => entry.id !== itemId && now - entry.at < WITHDRAWN_KEEP_MS);
    this.ranCommands.set(id, [...kept, { id: itemId, at: now }].slice(-WITHDRAWN_MAX));
  }

  private withdrawMod(id: string, itemId: string): void {
    if (this.modOwners.get(itemId) === id) this.modInbox.withdraw(itemId);
  }

  private rememberModEcho(id: string, offer: ModOffer): void {
    // Photo matches have their own bound below; text echoes evict only each other.
    const texts = [...this.modEchoes].filter(([, echo]) => !echo.photo).map(([itemId]) => itemId);
    for (const itemId of texts.slice(0, Math.max(0, texts.length - Sessions.ECHO_CAP + 1))) this.dropModEcho(itemId);
    // A photo message's match is kept on disk too, until its echo is consumed (bounded by count and a long age): a host
    // stopped for longer than minutes between the app running it and reading its transcript line would otherwise show
    // the message a second time (a photo line is no other text's echo).
    const photo = readModPhotoText(this.photoRoot, offer.sessionId, offer.text) !== null;
    this.modEchoes.set(offer.itemId, { id, text: offer.text, expires: this.now() + (photo ? Sessions.PHOTO_ECHO_MS : 60_000), ...(photo ? { photo } : {}) });
    if (photo) {
      const photos = [...this.modEchoes].filter(([, echo]) => echo.photo);
      for (const [itemId] of photos.slice(0, Math.max(0, photos.length - Sessions.PHOTO_ECHO_CAP))) this.modEchoes.delete(itemId);
      this.saveModEchoes();
    }
  }

  private dropModEcho(itemId: string): void {
    if (this.modEchoes.delete(itemId)) this.saveModEchoes();
  }

  private saveModEchoes(): void {
    const photos = [...this.modEchoes].filter(([, echo]) => echo.photo).map(([itemId, echo]) => ({ itemId, id: echo.id, text: echo.text, expires: echo.expires }));
    try { writeFileAtomic(this.modEchoFile, JSON.stringify(photos)); } catch { /* the match is then kept in memory only */ }
  }

  private loadModEchoes(): void {
    for (const echo of (readJson<{ itemId?: unknown; id?: unknown; text?: unknown; expires?: unknown }[]>(this.modEchoFile) ?? []).slice(-Sessions.PHOTO_ECHO_CAP)) {
      if (typeof echo?.itemId === "string" && typeof echo.id === "string" && typeof echo.text === "string" && typeof echo.expires === "number" && echo.expires >= this.now()) {
        this.modEchoes.set(echo.itemId, { id: echo.id, text: echo.text, expires: echo.expires, photo: true });
      }
    }
  }

  /**
   * A recordless app session is a snapshot rebuilt from the app's transcript, so the phone's id for
   * a message the mod typed in goes on the matching user line here: by text the first time, then by
   * that line's uuid on every later rebuild. Without it the phone kept its own copy "sending" beside
   * the app's for ten minutes (2026-10-28).
   */
  private appUserId(id: string, uuid: string, text: string): string | undefined {
    const known = this.appUserIds.get(uuid);
    if (known || this.records.has(id)) return known;
    const itemId = this.takeModEcho(id, text);
    if (!itemId) return undefined;
    while (this.appUserIds.size >= Sessions.ECHO_CAP) this.appUserIds.delete(this.appUserIds.keys().next().value!);
    this.appUserIds.set(uuid, itemId);
    return itemId;
  }
  private appUserIds = new Map<string, string>();

  private takeModEcho(id: string, text: string): string | undefined {
    for (const [itemId, echo] of this.modEchoes) {
      if (echo.expires < this.now()) { this.dropModEcho(itemId); continue; }
      if (echo.id === id && echo.text === text) { this.dropModEcho(itemId); return itemId; }
    }
    return undefined;
  }

  /** The engine refused a mod submit for a Stop that stands: the queue waits, and tries again later, each time less often. */
  private noteStopped(desktopId: string): void {
    const now = this.now();
    const probes = this.stoppedApps.get(desktopId)?.probes ?? 0;
    this.stoppedApps.set(desktopId, { at: now, probeAt: now + Math.min(STOPPED_PROBE_MAX_MS, STOPPED_PROBE_MS * 2 ** probes), probes: probes + 1 });
  }

  /**
   * Whether a Stop's hold keeps the queue from offering this session's mod anything now. It ends when the
   * app ran a turn since the refusal (someone typed there: the only thing that lifts it), or for one try when
   * the next probe is due: a refused submit delivers nothing, so trying again is safe.
   */
  private stopHolds(desktopId: string): boolean {
    const stopped = this.stoppedApps.get(desktopId);
    if (!stopped) return false;
    // The registry's status changed since the refusal (idle then, so a turn started), or a main turn ended since.
    // Read early by a slow registry write, this costs one more refusal, never a message.
    const process = this.desktop?.liveProcess(desktopId, 0);
    const changed = Math.max(process?.statusAt ?? 0, process?.turnEndedAt ?? 0);
    if (changed > stopped.at) { this.stoppedApps.delete(desktopId); return false; }
    return this.now() < stopped.probeAt;
  }

  /**
   * The mod claimed a steer: the engine may hold it until the running turn ends. Once that has lasted
   * STEER_LISTED_MS the list says so (queueSummary), so the phone draws it as waiting for the turn.
   */
  private holdSteer(offer: ModOffer): void {
    this.heldSteers.set(offer.itemId, { session: offer.sessionId, at: this.now() });
    while (this.heldSteers.size > 200) this.heldSteers.delete(this.heldSteers.keys().next().value!);
    const timer = setTimeout(() => { if (this.heldSteers.has(offer.itemId) && !this.shuttingDown) this.opts.onSessions(); }, STEER_LISTED_MS);
    timer.unref?.();
  }

  /** Whether this claimed item is a steer the engine still holds behind the running turn, past STEER_LISTED_MS. */
  private steerWaits(itemId: string): boolean {
    const held = this.heldSteers.get(itemId);
    return !!held && this.now() - held.at >= STEER_LISTED_MS && this.appBusy(held.session);
  }

  /** The mod's result for a queued item; a Send Now waiting on it hears it once the queue says what happened. */
  private finishMod(offer: ModOffer, outcome: ModOutcome, reason?: ModReason): void {
    this.heldSteers.delete(offer.itemId);
    const waiter = this.modWaiters.get(offer.itemId);
    this.modWaiters.delete(offer.itemId);
    try { this.finishModItem(offer, outcome, reason); }
    finally { waiter?.({ outcome, ...(reason ? { reason } : {}) }); }
  }

  /**
   * The mod's result for a prompt whose result window had run out: the item was shown as MOD_UNKNOWN for the person
   * to decide. The result settles it as any result would (delivered: off the queue; not entered: queued to wait, or
   * failed as shown), so a held steer that went in when its turn ended is not sent a second time. An item no longer
   * queued, or one the mod has taken again, is left alone: a later decision of the person's stands.
   */
  private lateMod(offer: ModOffer, outcome: ModOutcome, reason?: ModReason): void {
    if (this.shuttingDown || offer.kind === "clear" || offer.kind === "command") return;
    const id = this.sendQueue.sessions().find(session => this.sendQueue.items(session).some(item => item.id === offer.itemId && !item.claimedBy));
    if (!id || this.modInbox.claimed(offer.itemId) || this.dispatching.has(offer.itemId)) return;
    // Offered again (the person's Send Now or resume) and not taken yet: this result answers it.
    if (this.modOwners.has(offer.itemId)) this.modInbox.withdraw(offer.itemId);
    this.modOwners.set(offer.itemId, id);
    this.sendQueue.claimMod(id, offer.itemId);
    if (outcome === "submitted") this.rememberModEcho(id, offer);
    this.finishMod(offer, outcome, reason);
    // The failure hold the timeout put on the queue ends once no failed item is left in it.
    if (this.sendQueue.heldBy(id) === "failure" && !this.sendQueue.items(id).some(item => item.error)) {
      this.sendQueue.resume(id);
      void this.drainQueue(id);
    }
    this.opts.onSessions();
  }

  private finishModItem(offer: ModOffer, outcome: ModOutcome, reason?: ModReason): void {
    const id = this.modOwners.get(offer.itemId);
    if (!id) throw new Error("Missing mod offer owner");
    if (offer.kind === "clear") return this.finishClear(id, offer, outcome);
    // What the person sent, as queued: a photo's text the mod submitted carries path lines, a command's offer only its arguments.
    const queued = this.sendQueue.items(id).find(item => item.id === offer.itemId);
    // A prompt's turn starts after the mod's answer; a command answers once it has run (a /compact starts no turn).
    if (outcome === "submitted" && (offer.kind === undefined || offer.kind === "prompt")) this.modSubmitted.set(offer.sessionId, { at: this.now(), started: false, ...(this.modLastTurn.get(offer.sessionId) ? { turn: this.modLastTurn.get(offer.sessionId)! } : {}) });
    // Something entered the session: no Stop holds it any more.
    if (outcome === "submitted") this.stoppedApps.delete(offer.sessionId);
    const prompt = offer.kind === undefined || offer.kind === "prompt";
    if (prompt && outcome === "failed" && reason === "drop:stopped") {
      // The engine refused it because a Stop stands and nobody has typed since: nothing entered, so it is
      // no failure and no unknown. It waits, queued as it was, until the session runs a turn (someone typed
      // in the app) or a later try gets through. Never the bridge: a host post to a Remote Control app
      // session is taken for a peer's and never runs (#177), which would lose it silently.
      this.dropModEcho(offer.itemId);
      this.sendQueue.unclaimMod(id, offer.itemId, "stopped");
      this.noteStopped(offer.sessionId);
    } else if ((prompt || offer.kind === "command") && outcome === "failed" && reason === "late") {
      // The mod's claim answered too late, so it never called submit (or the command): nothing entered. It is
      // no unknown, which would hold every later send (resumeAfterSend). It is queued again as it was and
      // offered again; a mod late every time turns unhealthy (ModInbox.count) and the queue then waits for it.
      this.dropModEcho(offer.itemId);
      this.sendQueue.unclaimMod(id, offer.itemId, "desktop_waiting");
    } else if (offer.kind === "command" && outcome === "unknown") {
      // It may have run: not held, not marked sent. The item leaves the queue and the timeline says so; a resend is the person's call.
      this.dropModEcho(offer.itemId);
      this.sendQueue.remove(id, offer.itemId);
      this.noteRan(id, offer.itemId);
      this.append(id, { kind: "notice", code: "desktop_settings_failed", text: modCommandUnknown(offer.command ?? "") }, false);
    } else if (outcome !== "submitted") {
      this.dropModEcho(offer.itemId);
      this.sendQueue.failMod(id, offer.itemId, offer.kind === "command" ? modCommandFailed(offer.command ?? "") : MOD_UNKNOWN);
    } else {
      const key = `send:${id}:${offer.itemId}`;
      // The fingerprint a resend of this id is compared with is the message as the phone sent it (a photo's blob ids are 36 long).
      if (this.receipts.status(key) === null) this.receipts.begin(key, id, sendFingerprint(queued?.text ?? offer.text, (queued?.attachments ?? []).map(a => ({ blob: "x".repeat(36), name: a.name, mediaType: a.mediaType }))));
      this.personMessage(id, offer.offeredAt);
      // A recordless session is a rebuilt transcript snapshot, not a host-owned event log.
      // Its user event must come from the app: appending here would duplicate it until rebuild.
      if (this.records.has(id) && !this.seen(id, offer.itemId)) {
        // The phone shows the message as the person sent it: a photo's thumbnails, not the lines that name its files.
        // A command shows as typed ("/name args"), with its photos' thumbnails when it carried any.
        const sent = readModPhotoText(this.photoRoot, offer.sessionId, offer.text);
        const log = sent ? this.log(id) : undefined;
        const shown = offer.kind === "command" ? queued?.text ?? offer.text : sent ? sent.text : offer.text;
        this.append(id, { kind: "user", text: shown, clientMsgId: offer.itemId, images: sent ? sent.photos.map(photo => ({ type: "image" as const, blob: log!.image(photo.data), mediaType: photo.mediaType })) : [] });
        this.rememberClientMsgId(id, offer.itemId);
      }
      if (!this.records.has(id)) {
        // The echo stays: the snapshot rebuild puts the phone's id on the app's user line with it.
        this.watchDesktop(id);
        this.tailDesktop(id);
      }
      this.receipts.complete(key, id);
      // A command leaves no user line in the app's transcript (desktop.ts drops `<command-name>` lines), so a
      // session without a record has nothing to match the phone's bubble with: the list names it as run.
      if (offer.kind === "command") this.noteRan(id, offer.itemId);
      // No "awaiting" settle: an app-run turn leaves no result in this log (the tail does not write
      // one), so the next message stuck in the queue until a manual send (2026-10-27). The app's
      // registry status (appBusy) already holds the next message while this turn runs.
      this.sendQueue.remove(id, offer.itemId);
    }
    this.modOwners.delete(offer.itemId);
    this.opts.onSessions();
    // A message that came in behind this one waited in the queue for the next poll.
    if ((outcome === "submitted" || reason === "late" || (offer.kind === "command" && outcome === "unknown")) && this.sendQueue.items(id).length) setImmediate(() => void this.drainQueue(id));
  }

  /** The queued /clear is done (the move was reported before this result) or failed; the queue moves on. */
  private finishClear(id: string, offer: ModOffer, outcome: ModOutcome): void {
    const moved = this.movedClears.delete(offer.itemId);
    this.clearFrom.delete(offer.itemId);
    this.modOwners.delete(offer.itemId);
    // Submitted without a reported move is not a clear this host can see: it stays a failure.
    if (outcome !== "submitted" || !moved) this.sendQueue.failMod(id, offer.itemId, MOD_CLEAR_FAILED);
    else {
      const key = `send:${id}:${offer.itemId}`;
      if (this.receipts.status(key) === null) this.receipts.begin(key, id, sendFingerprint(offer.text, []));
      this.receipts.complete(key, id);
      this.sendQueue.remove(id, offer.itemId);
      // The new conversation has no line for the /clear: the list names it as run so phones drop its bubble.
      this.noteRan(id, offer.itemId);
    }
    this.opts.onSessions();
    if (outcome === "submitted" && this.sendQueue.items(id).length) setImmediate(() => void this.drainQueue(id));
  }

  // ---- mod approvals: a permission request in a Claude app session with no Remote Control ----------

  /**
   * The mod's classic.PermissionRequest asks. Away from the Mac: `hold`, the phone's card carries the
   * approval and the hook waits on `modApprovalPoll`. At the Mac, or a session this path does not own
   * (bridged, host-run, unknown): `local`, and the Claude app's own dialog answers. Never a hold the
   * host cannot end.
   */
  async modApprovalStart(req: { askId: string; session: string; tool: string; input: Record<string, unknown>; suggestions: unknown[]; title: string }): Promise<{ state: "hold" | "local"; answers?: true }> {
    this.sweepApprovals();
    // A held question or plan says this host takes its answer: a mod that holds those for the phone waits for that word
    // (an older host holds them as a plain tool card it cannot answer, and the mod leaves them to the Mac's dialog).
    const holding = (tool: string): { state: "hold"; answers?: true } => ({ state: "hold", ...(tool === "AskUserQuestion" || tool === "ExitPlanMode" ? { answers: true as const } : {}) });
    // A session offer is never held here (isSessionOffer): the hook runs before the app knows whether it asks at all (an
    // "always here" setting returns with no card), a hold would keep the app's own card from the person at the Mac, and
    // neither answer the phone could give picks a button (deny refuses the offer). A card the app does show reaches the
    // phone from the transcript once its call outlasts the grace (Sessions.offerGraceEnded).
    if (isSessionOffer(req.tool, req.input)) return { state: "local" };
    const known = this.approvals.get(req.askId);
    if (known) return known.recordId && known.state === "pending" ? holding(known.tool) : { state: "local" };
    const phoneId = this.recordForCli(req.session)?.id ?? req.session;
    if (!this.appModSession(phoneId, req.session)) return { state: "local" };
    const cwd = this.summaryOf(phoneId)?.cwd ?? "";
    // A question or plan the phone could only show cut short is the Mac's to answer: approving it would approve or
    // answer more than the card showed (red-team 2026-12-15). Refused before an ask is opened, as before these were
    // held at all: with no ask, the session's waiting still alerts the phone, and no notice is left to go stale.
    if (!wholeOnPhone(req.tool, req.input, cwd)) return { state: "local" };
    // Opened before the await: a second start for the same ask finds it and never opens a second hold.
    this.approvals.open({ askId: req.askId, phoneId, desktopId: req.session, tool: req.tool });
    const away = this.opts.away ? await this.opts.away() : false;
    if (!away) {
      this.approvalAtMac(req.askId, phoneId);
      return { state: "local" };
    }
    const updates = alwaysUpdates(req.tool, req.suggestions);
    const summary = summarize(req.tool, req.input, cwd);
    let held: ReturnType<PermissionQueue["request"]>;
    try {
      held = this.opts.permissions.request({ session: phoneId, tool: req.tool, title: req.title, summary, input: req.input });
    } catch {
      this.approvalAtMac(req.askId, phoneId);
      return { state: "local" };
    }
    const { record, decision } = held;
    this.permissionRules.set(record.id, updates);
    this.approvals.attach(req.askId, record.id);
    // An always the phone can offer must say what it adds: a mode update is named, so nothing is offered blank.
    const always = alwaysSummary(updates);
    // The card the phone can answer, as the bridge and host paths make it: a question with its options, a plan to
    // approve, or a plain tool approval (a question input the phone cannot draw stays one: the phone can decline it, and
    // the Mac's dialog is still there to answer it).
    const card = bridgeRequest(req.tool, req.input);
    this.approvalEvent(req.askId, phoneId, { kind: "permission", id: record.id, tool: req.tool, title: req.title, summary, input: permissionDetail(req.tool, req.input, cwd), canAlways: always !== "",
      ...(always ? { alwaysAllow: { scope: "session" as const, summary: always } } : {}),
      requestKind: card.requestKind, ...(card.questions ? { questions: card.questions } : {}) });
    this.opts.onSessions();
    void decision.then(answer => this.approvalDecided(req.askId, record.id, updates, answer));
    return holding(req.tool);
  }

  /** The Mac owns the answer: the phone shows the session waiting, with a notice, and no card. */
  private approvalAtMac(askId: string, phoneId: string): void {
    this.approvals.settle(askId, "local", { reason: APPROVAL_LOCAL_REASON });
    this.appendFor(phoneId, { kind: "notice", code: "desktop_approval", text: APPROVAL_AT_MAC }, false);
    this.opts.onSessions();
  }

  /** The phone's decision (or the record's end) reaches the hook's next poll: one winner, the first to settle. */
  private approvalDecided(askId: string, recordId: string, updates: AlwaysUpdate[], answer: { decision: "allow" | "allow_always" | "deny" | "expired"; reason?: string; answers?: Record<string, string> }): void {
    this.permissionRules.delete(recordId);
    const ask = this.approvals.get(askId);
    if (!ask || ask.state !== "pending") return;
    if (answer.decision === "expired") {
      this.approvals.settle(askId, "expired", { reason: answer.reason ?? "expired" });
      this.approvalEvent(askId, ask.phoneId, { kind: "permission_decided", id: recordId, decision: "expired", ...(answer.reason ? { reason: answer.reason } : {}) });
      this.opts.onSessions();
      return;
    }
    const result: ApprovalAnswer = answer.decision === "deny" ? { behavior: "deny", message: answer.reason ?? APPROVAL_DENIED }
      : answer.decision === "allow_always" ? { behavior: "allow", updates } : { behavior: "allow", ...(answer.answers ? { answers: answer.answers } : {}) };
    this.approvals.settle(askId, "answered", { answer: result });
    this.approvalEvent(askId, ask.phoneId, { kind: "permission_decided", id: recordId, decision: answer.decision, ...(answer.decision === "allow_always" ? { ruleStatus: "sent" as const } : {}), ...(answer.reason ? { reason: answer.reason } : {}) });
    this.opts.onSessions();
  }

  /** The Mac answered first: the card closes with the Mac's word and the phone can no longer answer it. */
  private settleAtMac(askId: string): void {
    const ask = this.approvals.get(askId);
    if (!ask || ask.state !== "pending") return;
    this.approvals.settle(askId, "local", { reason: APPROVAL_LOCAL_REASON });
    if (ask.recordId) {
      this.opts.permissions.expire(ask.recordId, APPROVAL_LOCAL_REASON);
      this.approvalEvent(askId, ask.phoneId, { kind: "permission_decided", id: ask.recordId, decision: "expired", reason: APPROVAL_LOCAL });
    }
    this.opts.onSessions();
  }

  /**
   * The hook's poll. It waits up to `waitMs` for the ask to settle, and checks on each turn whether the
   * person is back at the Mac: then the Mac decides (`local`). A poll is also the hook's heartbeat.
   */
  async modApprovalPoll(askId: string, waitMs = APPROVAL_WAIT_MS, sentAt?: number): Promise<{ state: ApprovalState | "unknown"; answer?: ApprovalAnswer }> {
    this.sweepApprovals();
    if (!this.approvals.get(askId)) return { state: "unknown" };
    // Past the freshness window the hook may already have given the Mac its dialog. A late poll does not
    // revive the hold: the Mac answers, and the phone's card closes. `sentAt` dates the poll by when the hook sent it.
    if (!this.approvals.touch(askId, sentAt)) { this.settleAtMac(askId); return { state: "local" }; }
    const deadline = this.now() + waitMs;
    while (this.approvals.get(askId)?.state === "pending") {
      if (this.opts.away && !await this.opts.away()) { this.settleAtMac(askId); break; }
      const left = deadline - this.now();
      if (left <= 0) break;
      await this.approvals.wait(askId, Math.min(1000, left));
    }
    const ask = this.approvals.get(askId);
    if (!ask) return { state: "unknown" };
    return { state: ask.state, ...(ask.answer ? { answer: ask.answer } : {}) };
  }

  /**
   * The hook's `done`. A still-pending ask means the hook gave up polling and the Mac's dialog answers
   * from here: the phone's card closes as the Mac's, and the ask stays until the dialog's own `done`
   * (the Mac still waits). An ask the phone answered first returns that answer, so the hook applies it
   * instead of opening the dialog beside it. Any other ask is forgotten.
   */
  modApprovalDone(askId: string): { answer?: ApprovalAnswer } {
    const ask = this.approvals.get(askId);
    if (!ask) return {};
    if (ask.state === "pending") { this.settleAtMac(askId); this.opts.onSessions(); return {}; }
    this.approvals.forget(askId);
    this.pruneHeld();
    this.opts.onSessions();
    return ask.state === "answered" && ask.answer ? { answer: ask.answer } : {};
  }

  /**
   * Stale holds lose their card: an ask whose hook stopped polling for the bound is expired by the host
   * itself, so a router outage cannot leave a phone answer open. A Mac-side local ask outlives its turn
   * only until the sweep's next look.
   */
  private sweepApprovals(): void {
    const stale = this.approvals.sweep(desktopId => this.appWorking(desktopId));
    for (const ask of stale) {
      if (!ask.recordId) continue;
      this.opts.permissions.expire(ask.recordId, "stale");
      this.approvalEvent(ask.askId, ask.phoneId, { kind: "permission_decided", id: ask.recordId, decision: "expired" });
    }
    this.pruneHeld();
    if (stale.length) this.opts.onSessions();
  }

  /**
   * A held ask's card or decision for a session with no record: appended now, and kept so every rebuild
   * of that session's Desktop snapshot carries it until the ask is gone (see `heldFor`). The event is
   * appended before it is kept, so a snapshot built right here does not hold it twice.
   */
  private approvalEvent(askId: string, phoneId: string, event: EventBody): void {
    this.appendFor(phoneId, event);
    if (!this.records.has(phoneId)) this.heldApprovals.set(askId, { phoneId, event });
  }

  /** The held approvals a session's snapshot carries, in the order they were first shown. */
  private heldFor(id: string): EventBody[] {
    return [...this.heldApprovals.values()].filter(held => held.phoneId === id).map(held => held.event);
  }

  /** A held event goes once the approvals have forgotten its ask (a settled ask is kept for a while, with its decision). */
  private pruneHeld(): void {
    for (const askId of [...this.heldApprovals.keys()]) if (!this.approvals.get(askId)) this.heldApprovals.delete(askId);
  }

  /**
   * An event for a session the phone shows: into its log when the host has a record, else into the
   * app snapshot the phone reads (built now if none is cached yet, so the event is not lost to a
   * reader that has not asked for the session yet).
   */
  private appendFor(id: string, event: EventBody, touch = true, coalesced = false): void {
    if (this.records.has(id)) { this.append(id, event, touch, coalesced); return; }
    if (!this.desktop?.has(id)) return;
    const snapshot = this.desktop.snapshot(id) ?? this.desktop.log(id);
    this.opts.onEvent(id, snapshot.append(event), coalesced);
  }

  // ---- what the phone asks for --------------------------------------------------------------

  /** Idempotent on clientMsgId: a phone that resends after a dropped ack gets the same session.
   * A resend that finds a pending receipt left from before a host restart throws
   * OutcomeUnknownError instead of running again: the first attempt may or may not have run. */
  create(req: { clientMsgId: string; cwd: string; model: string; effort: Effort | null; text: string; hint?: string; permissionMode?: PermissionMode; isolation?: Isolation; baseBranch?: string }, title?: string): Promise<string> {
    const key = `create:${req.clientMsgId}`;
    const status = this.receipts.status(key);
    if (status !== null && this.receipts.conflict(key, createFingerprint(req))) return Promise.reject(new Error(SAME_ID_OTHER_CONTENT));
    // A resend while the first create still runs (a reconnect during an environment start's mode check) is
    // answered when that create finishes, not as soon as its record exists: an early ack would let the
    // photo-first message in before a refused permission mode is known (red team 2026-12-01).
    const running = this.creating.get(req.clientMsgId);
    if (running) return running;
    for (const r of this.records.values()) if (r.createdBy === req.clientMsgId) return this.replayCreate(r);
    if (status === "completed") {
      const session = this.receipts.sessionOf(key);
      if (session && this.records.has(session)) return Promise.resolve(session);
      if (session) return Promise.resolve(session);
    }
    if (status === "pending") {
      // A resend can arrive while the first create is still checking the folder; both get the one session.
      const riding = this.creating.get(req.clientMsgId);
      if (riding) return riding;
      throw new OutcomeUnknownError();
    }
    this.receipts.begin(key, "", createFingerprint(req));
    // A resend can arrive while the first create is still checking the folder; both get the one session.
    let pending = this.creating.get(req.clientMsgId);
    if (!pending) {
      pending = this.createNew(req, title).then(
        id => { this.receipts.complete(key, id); return id; },
        // A desktop launch whose outcome is unknown keeps its receipt pending: a resend must never start another.
        (error: unknown) => { if (!(error instanceof OutcomeUnknownError)) this.receipts.abandon(key); throw error; },
      ).finally(() => this.creating.delete(req.clientMsgId));
      this.creating.set(req.clientMsgId, pending);
    }
    return pending;
  }

  /**
   * Side chat (`op: "side_chat"`, sideChatV1), as the PC's /btw: a session of its own that forks `parent`'s conversation
   * as it is now and answers `text` there, so the parent is neither interrupted nor appended to (its transcript is only
   * read, by the SDK's resume with forkSession). It is the host's own session in the parent's folder and model, with
   * permission mode `default` (reading is free; anything else asks the phone), never handed to the Claude app and never
   * listed; the phone attaches to the returned id and asks follow-ups with ordinary sends. A resend of the same
   * `clientMsgId` answers the side chat it already made.
   */
  sideChat(parent: string, clientMsgId: string, text: string): Promise<string> {
    if (typeof clientMsgId !== "string" || !/^[\w-]{1,100}$/.test(clientMsgId)) return Promise.reject(new Error("invalid clientMsgId"));
    if (typeof text !== "string" || !text.trim()) return Promise.reject(new Error("empty side chat question"));
    // The id is held from here, before the first await below: a retry that arrives while the first request is still
    // checking the folder rides it (one record, one fork), and one carrying other words under the same id is refused.
    const fingerprint = sendFingerprint(text, []);
    const riding = this.sideChats.get(clientMsgId);
    if (riding) return riding.fingerprint === fingerprint && riding.parent === parent ? riding.pending : Promise.reject(new Error(SAME_ID_OTHER_CONTENT));
    for (const r of [...this.records.values()]) if (r.sideChat && r.createdBy === clientMsgId) {
      // A record is the answer to a retry only if its first send was accepted (a receipt, or its message in the log, or a
      // live query). One with no such trace (the host stopped between making it and sending) is not: it is dropped, and
      // the request is made again below, so the id never comes back with nothing sent and the record counted as work.
      if (!this.receipts.status(`send:${r.id}:${clientMsgId}`) && !this.seen(r.id, clientMsgId) && !this.live.has(r.id) && !r.sdkSessionId) {
        try { this.discardSideChat(r); } catch (error) { this.opts.log?.(`[side chat] ${r.id}: an unsent record could not be removed: ${String(error)}`); }
        continue;
      }
      return r.sideChat.parent === parent && !this.receipts.conflict(`send:${r.id}:${clientMsgId}`, fingerprint) ? Promise.resolve(r.id) : Promise.reject(new Error(SAME_ID_OTHER_CONTENT));
    }
    const pending = this.createSideChat(parent, clientMsgId, text).finally(() => this.sideChats.delete(clientMsgId));
    this.sideChats.set(clientMsgId, { parent, fingerprint, pending });
    return pending;
  }

  private async createSideChat(parent: string, clientMsgId: string, text: string): Promise<string> {
    // These act on the session they are sent to (a new conversation, an archive): there is no question to answer here,
    // and the first send would refuse them after the record was made. Refused before anything is.
    if (CLEAR_TEXT.test(text) || /^\/exit\s*$/.test(text)) throw new CodedError("side_chat_command", "이 명령은 사이드 채팅에서 사용할 수 없습니다. 질문을 입력해 주세요.");
    if (!this.has(parent)) throw new Error("no such session");
    const record = this.records.get(parent);
    if (record?.sideChat) throw new CodedError("side_chat_nested", "사이드 채팅 안에서는 새 사이드 채팅을 열 수 없습니다.");
    const from = record ? record.sdkSessionId : parent;
    const summary = this.summaryOf(parent);
    if (!from || !CLI_ID.test(from) || !summary) throw new CodedError("side_chat_unavailable", "이 세션에는 아직 대화가 없어 사이드 채팅을 열 수 없습니다.");
    const cwd = record?.cwd ?? summary.cwd;
    if (!(await isDirectory(cwd))) throw new Error(`not a folder: ${cwd}`);
    const now = this.now();
    const r: SessionRecord = { id: randomUUID(), sdkSessionId: null, cwd, model: summary.model, effort: summary.effort, permissionMode: "default",
      title: oneLine(text, 80), createdAt: now, updatedAt: now, state: "starting", createdBy: clientMsgId, contextWindow: null,
      desktopHandoff: "excluded", sideChat: { parent, from } };
    this.records.set(r.id, r);
    try {
      this.save();
      this.append(r.id, { kind: "state", state: "starting" });
      await this.send(r.id, clientMsgId, text);
    } catch (error) {
      // A creation that failed anywhere before the SDK took the question (the record could not be saved, its first state
      // could not be written, the send was refused) leaves no side chat: a record nothing was ever sent to would answer the
      // retry as if it had run, and would count as work. An unknown outcome keeps the record, as its receipt does, so the
      // retry finds the one send.
      if (!(error instanceof OutcomeUnknownError) && !this.live.has(r.id) && !this.seen(r.id, clientMsgId) && !this.receipts.status(`send:${r.id}:${clientMsgId}`)) {
        try { this.discardSideChat(r); } catch (rollback) { this.opts.log?.(`[side chat] ${r.id}: the failed record could not be removed: ${String(rollback)}`); }
      }
      throw error;
    }
    return r.id;
  }

  private discardSideChat(r: SessionRecord): void {
    this.logs.get(r.id)?.close();
    this.logs.delete(r.id);
    this.seenIds.delete(r.id);
    this.records.delete(r.id);
    fs.rmSync(path.join(this.opts.dir, "sessions", r.id), { recursive: true, force: true });
    this.save();
    this.opts.onSessions();
  }

  /** Match both the bridge organization and the app's current account, never guess between identities. */
  private environmentFor(cwd: string): string | null {
    if (!this.opts.handoff || !this.desktop || (!this.opts.desktopSidebar && !this.opts.environmentRoot)) return null;
    const root = this.opts.environmentRoot ?? this.opts.desktopSidebar?.root ?? path.join(os.homedir(), "Library", "Application Support", "Claude");
    try {
      const login = this.bridge.identity();
      const config = object(JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8")));
      const account = config?.lastKnownAccountUuid;
      if (typeof account !== "string" || !account || login.accountUuid && login.accountUuid !== account) return null;
      const state = object(JSON.parse(fs.readFileSync(path.join(root, "remote-control-state.json"), "utf8")));
      const identities = object(state?.identities);
      const matching = Object.keys(identities ?? {}).filter(key => key.startsWith(`${login.organizationUuid}:`));
      if (!login.accountUuid && matching.length !== 1) return null;
      const identity = object(identities?.[`${login.organizationUuid}:${account}`]);
      if (identity?.serve !== "on") return null;
      const folder = object(object(identity.folders)?.[cwd]);
      return typeof folder?.environmentId === "string" && /^env_[\w-]+$/.test(folder.environmentId) ? folder.environmentId : null;
    } catch { return null; } // Missing, unreadable or ambiguous app/login state cannot select an environment.
  }

  private async createNew(req: { clientMsgId: string; cwd: string; model: string; effort: Effort | null; text: string; hint?: string; permissionMode?: PermissionMode; isolation?: Isolation; baseBranch?: string }, title?: string): Promise<string> {
    const mode = req.permissionMode ?? "auto";
    if (!PERMISSION_MODES.includes(mode)) throw new Error("invalid permission mode");
    const isolation = req.isolation ?? "local";
    if (isolation !== "local" && isolation !== "worktree") throw new Error("invalid isolation");
    // What names the session when no text goes with the create (the first message follows as a send with its photos).
    const named = req.text.trim() ? req.text : typeof req.hint === "string" ? req.hint : "";
    // Read first, so a folder macOS guards says so now rather than holding the session at "starting".
    await macConsent(path.resolve(req.cwd), () => readableFolder(path.resolve(req.cwd)));
    // A worktree session runs in a fresh branch under the repo's parent; the picked folder itself is
    // never modified. The host validates everything (worktree.ts), refusing a folder that is not a repo.
    const cwd = isolation === "worktree"
      ? (await createWorktree({ cwd: path.resolve(req.cwd), text: named, ...(req.baseBranch ? { baseBranch: req.baseBranch } : {}), now: this.now })).dir
      : path.resolve(req.cwd);
    if (!(await isDirectory(cwd))) throw new Error(`not a folder: ${cwd}`);
    const now = this.now();
    // Who writes this session is chosen before anything is made, and kept: a Claude app that opens or closes while
    // the create runs does not switch it (desktop-create.ts).
    const parent = this.launchParent(req, cwd, mode);
    const r: SessionRecord = { id: randomUUID(), sdkSessionId: null, cwd, model: req.model, effort: req.effort, permissionMode: mode, title: title?.trim() || oneLine(named, 80), createdAt: now, updatedAt: now, state: "starting", createdBy: req.clientMsgId, contextWindow: null,
      ...(parent ? { desktopHandoff: "excluded" as const, desktopLaunch: { launchId: randomUUID(), parent: parent.id, phase: "offered" as const, at: now, prompt: req.text } } : { desktopHandoff: "pending" as const }) };
    this.records.set(r.id, r);
    this.save();
    this.append(r.id, { kind: "state", state: "starting" });
    if (parent) {
      // Listed as starting before anything is offered: the phone sees its row at once.
      this.opts.onSessions();
      const launched = await this.launchDesktop(r, parent.expect);
      if (launched !== null) return launched;
      // Declined or never claimed: nothing was called, so the session is made as it always was.
      delete r.desktopLaunch;
      r.desktopHandoff = "pending";
      this.save();
    }
    const environment = isolation === "local" ? this.environmentFor(cwd) : null;
    if (environment && await this.createInEnvironment(r, environment, req.text, req.clientMsgId, mode)) return r.id;
    if (this.opts.handoff) this.append(r.id, { kind: "notice", code: "desktop_handoff" });
    if (req.text.trim()) await this.send(r.id, req.clientMsgId, req.text);
    else this.setState(r, "idle");
    this.opts.onSessions();
    return r.id;
  }

  /** A durable held draft precedes the POST, so even a crash cannot trigger a second writer. */
  private async createInEnvironment(r: SessionRecord, environment: string, text: string, clientMsgId: string, mode: PermissionMode): Promise<boolean> {
    const failure = ENVIRONMENT_UNKNOWN;
    if (text.trim()) {
      // The mode travels with the draft: whoever sends it later (a retry, Send Now, after a restart) is held to it.
      this.sendQueue.add(r.id, { id: clientMsgId, text, attachments: [], ...(mode === "plan" || mode === "default" ? { requiresMode: mode } : {}) }, this.now());
      // Held under the starting line while this runs; a host restart turns it into the failure (constructor).
      this.sendQueue.fail(r.id, clientMsgId, ENVIRONMENT_STARTING);
    }
    r.desktopHandoff = "excluded";
    r.environmentCreateUnknown = true;
    this.save();
    let bridgeId: string;
    try { bridgeId = await this.bridge.createEnvironmentSession(environment, r.title); }
    catch (error) {
      if (bridgeCreateNotCreated(error)) {
        delete r.environmentCreateUnknown;
        r.desktopHandoff = "pending";
        if (text.trim()) this.sendQueue.remove(r.id, clientMsgId);
        this.save();
        return false;
      }
      // ARCHITECTURE.md:1760: a lost POST response cannot prove the server did nothing.
      this.append(r.id, { kind: "result", ok: false, error: failure, ms: 0, turns: 0 });
      this.setState(r, "error", failure);
      return true;
    }
    delete r.environmentCreateUnknown;
    r.environmentBridgeId = bridgeId;
    r.desktopBridge = true;
    this.save();
    const deadline = performance.now() + (this.opts.environmentWaitMs ?? 30_000);
    try {
      for (;;) {
        try {
          const session = await this.bridge.session(bridgeId);
          this.bridgeStates.set(bridgeId, { at: this.now(), state: session.worker_status === "requires_action" ? "waiting" : session.worker_status });
          break;
        } catch (error) {
          if (performance.now() >= deadline || this.shuttingDown) throw error;
          await delay(Math.min(this.opts.environmentPollMs ?? 1000, Math.max(0, deadline - performance.now())));
        }
      }
      this.ensureBridge(r.id, bridgeId);
      // Unsupported or unanswered controls leave the app's defaults; no unverified wire fields.
      // Start all writes before the deadline: a late reply must not launch another control after send.
      const model = modelArg(r.model, r.effort);
      const controls = [
        this.bridge.control(bridgeId, randomUUID(), { subtype: "set_model", model: model.model }),
        this.bridge.control(bridgeId, randomUUID(), { subtype: "set_permission_mode", mode }),
        ...(isClaudeModel(r.model) ? [this.bridge.control(bridgeId, randomUUID(), { subtype: "apply_flag_settings", settings: { effortLevel: r.effort } })] : []),
      ];
      for (const control of controls) void control.catch(error => (this.opts.log ?? console.error)(`[environment settings] ${error instanceof Error ? error.message : String(error)}`));
      // The app starts these sessions in acceptEdits. A stricter mode the person picked must be
      // confirmed before the first message, or that message could edit files they meant to review.
      if (mode === "plan" || mode === "default") {
        const applied = await Promise.race([controls[1]!.then(() => true, () => false), delay(this.opts.environmentModeMs ?? 10_000).then(() => false)]);
        if (!applied) throw new EnvironmentModeError();
        this.modeConfirmed.add(clientMsgId);
      }
      await Promise.race([Promise.allSettled(controls), delay(2000)]);
      if (text.trim()) {
        const item = this.sendQueue.items(r.id).find(item => item.id === clientMsgId)!;
        await this.dispatchQueued(r.id, item, false);
        this.pollEnvironmentAdoption(r);
      } else this.setState(r, "idle");
    } catch (error) {
      const reason = error instanceof EnvironmentModeError ? ENVIRONMENT_MODE : failure;
      if (text.trim()) this.sendQueue.fail(r.id, clientMsgId, reason);
      // No text: the first message (photos the phone uploads once the session exists) has not arrived yet. It is
      // held when it does, with the same reason, so it never runs under a mode the person did not pick.
      else { r.environmentFirstHeld = reason; this.save(); }
      this.append(r.id, { kind: "result", ok: false, error: reason, ms: 0, turns: 0 });
      this.setState(r, "error", reason);
    }
    this.opts.onSessions();
    return true;
  }

  // ---- desktop-first create (desktop-create.ts) ----------------------------------------------

  /**
   * The Claude app session whose mod is asked to start this create in the app, or null for the existing create path.
   * Only a text-first create (start_session refuses an empty prompt; a slash command in its wrapped prompt is prose),
   * and only a parent whose own settings are the ones asked for (the child is started with that model and mode named,
   * which the app holds on the first turn; experiment 2). Only a parent that works in the very folder the session is
   * to run in, as the app's own record and the process registry say, with no worktree, branch or shared checkout of
   * its own: the app runs a child that names its parent's project in the parent's folder (its worktree, when it has
   * one), so any other parent could start the child somewhere else. A worktree create's folder is new, so it never
   * matches. Anything else (no app, no mod, an older mod, a stale mode report, other settings, another folder) goes the
   * way it always went, never a new block.
   */
  private launchParent(req: { text: string; model: string; effort: Effort | null }, cwd: string, mode: PermissionMode): { id: string; expect: { model: string; mode: string } } | null {
    if (!this.desktop || !this.desktopSettings || this.shuttingDown) return null;
    const text = req.text;
    if (!text.trim() || text.trimStart().startsWith("/") || text.length > LAUNCH_PROMPT_MAX) return null;
    const now = this.now();
    const folder = sameFolder(cwd);
    const candidates: { id: string; model: string }[] = [];
    for (const id of this.modInbox.listeners(now)) {
      if (!this.modInbox.connected(id, now) || !this.modInbox.supports(id, LAUNCH_CAP, now) || !this.modInbox.reportsMode(id, now)) continue;
      if ((this.launchCooldown.get(id) ?? 0) > now) continue;
      const process = this.desktop.liveProcess(id);
      if (!process || this.desktop.externalProcess(id)) continue;
      // The app's own record, never the transcript's: the model is passed to start_session as the app spells it.
      const app = this.desktopSettings.appSettingsFor(id);
      const place = this.desktopSettings.appPlaceFor(id);
      if (!app?.model || app.model !== req.model || (app.effort ?? null) !== (req.effort ?? null) || this.modInbox.lastMode(id) !== mode) continue;
      if (!place?.cwd || place.worktree || place.shared || place.remote || !folder(place.cwd) || place.originCwd !== undefined && !folder(place.originCwd) || !process.cwd || !folder(process.cwd)) continue;
      candidates.push({ id, model: app.model });
    }
    // A fixed order: never a guess that changes between two reads.
    candidates.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const chosen = candidates[0];
    return chosen ? { id: chosen.id, expect: { model: chosen.model, mode } } : null;
  }

  /**
   * Offers the launch to the parent's mod and waits for it. The record's id once the app started the child; null when
   * nothing was called (declined, never claimed), so the caller makes the session the existing way. Throws when the app
   * refused, and OutcomeUnknownError when nobody can tell: never a second start, never the first message sent again.
   */
  private async launchDesktop(r: SessionRecord, expect: { model?: string; mode?: string }): Promise<string | null> {
    const launch = r.desktopLaunch!;
    const answer = await this.launchOffers.offer({ launchId: launch.launchId, sessionId: launch.parent, cwd: r.cwd, title: oneLine(r.title, LAUNCH_TITLE_MAX),
      prompt: launch.prompt ?? "", background: LAUNCH_BACKGROUND, expect }, this.opts.launchOfferMs ?? LAUNCH_OFFER_MS);
    if (answer !== "claimed") {
      if (this.shuttingDown) throw new Error("host shutting down");
      launch.phase = "declined";
      this.save();
      return null;
    }
    await this.waitLaunch(launch, this.opts.launchResultMs ?? LAUNCH_RESULT_MS);
    if (launch.phase === "started" || launch.phase === "bound") {
      this.pollLaunchAdoption(r);
      return r.id;
    }
    if (this.shuttingDown) throw new OutcomeUnknownError();
    if (launch.phase === "refused") {
      // The parent's settings moving under the offer says nothing against its next one.
      if (launch.reason !== "changed") this.launchCooldown.set(launch.parent, this.now() + LAUNCH_REFUSED_COOLDOWN_MS);
      this.endLaunch(r, "refused", LAUNCH_REFUSED);
      throw new CodedError("desktop_create_refused", LAUNCH_REFUSED);
    }
    // No result in time, or the mod itself could not tell: the app may hold a session it started.
    launch.reason ??= "timeout";
    this.endLaunch(r, "unknown", LAUNCH_UNKNOWN);
    throw new OutcomeUnknownError();
  }

  /**
   * A launch that will have no child here as far as anyone can tell: refused by the app (or by its parent's mod before
   * any call), or of unknown outcome. Said in the session, and every message queued for the child fails with the same
   * words (kept, as any failed message is, for the person to send again or remove): none waits for a writer that may
   * never come. `publish` false: during recovery, before any phone is listening.
   */
  private endLaunch(r: SessionRecord, phase: "refused" | "unknown" | null, error: string, publish = true): void {
    if (phase) r.desktopLaunch!.phase = phase;
    this.save();
    this.append(r.id, { kind: "result", ok: false, error, ms: 0, turns: 0 }, publish);
    this.setState(r, "error", error, publish);
    // An item an earlier ending failed (unknown, then the app's late refusal) takes the newer words: they are the truth now.
    const earlier = new Set([LAUNCH_UNKNOWN, LAUNCH_REFUSED, LAUNCH_RESTARTED]);
    for (const item of this.sendQueue.items(r.id)) if (!item.claimedBy && (item.error === undefined || earlier.has(item.error) && item.error !== error)) this.sendQueue.fail(r.id, item.id, error);
    if (publish) this.opts.onSessions();
  }

  /** Resolves once the claimed launch has an outcome (it may already have one), or after `ms`. */
  private waitLaunch(launch: LaunchState, ms: number): Promise<void> {
    if (launch.phase !== "claimed") return Promise.resolve();
    return new Promise(resolve => {
      const timer = setTimeout(() => done(), ms);
      timer.unref?.();
      const done = (): void => { clearTimeout(timer); this.launchWaiters.delete(launch.launchId); resolve(); };
      this.launchWaiters.set(launch.launchId, done);
    });
  }

  /** The durable claim: written before the mod is told it may call start_session. */
  private claimLaunch(offer: LaunchOffer): boolean {
    if (this.shuttingDown) return false;
    const r = [...this.records.values()].find(record => record.desktopLaunch?.launchId === offer.launchId);
    if (!r?.desktopLaunch || r.desktopLaunch.phase !== "offered") return false;
    r.desktopLaunch.phase = "claimed";
    r.desktopLaunch.at = this.now();
    this.save();
    return true;
  }

  /** The mod's claim of a launch offer, or its decline before any call (local-control's /local/launch/claim). */
  launchClaim(launchId: string, rev?: number, decline?: LaunchDecline): boolean {
    return decline ? this.launchOffers.decline(launchId, decline, rev) : this.launchOffers.claim(launchId, rev);
  }

  /**
   * The mod's result for a claimed launch (local-control's /local/launch/result). Idempotent: the mod sends it again
   * until it is taken, then once more with the child's settings and placement. A `started` after the create was
   * answered as unknown is still the truth: the row follows the child from then on.
   */
  launchResult(body: LaunchResultBody): boolean {
    const r = [...this.records.values()].find(record => record.desktopLaunch?.launchId === body.launchId);
    const launch = r?.desktopLaunch;
    // A launch never claimed has no result to take: nothing was called for it.
    if (!r || !launch || launch.phase === "offered" || launch.phase === "declined") return false;
    if (body.outcome === "started") {
      if (launch.phase === "refused" || launch.childAppId && launch.childAppId !== body.childId) return false;
      const late = launch.phase === "unknown";
      // A row already bound to the child's CLI before it was said unknown stays bound: adoption never binds it again.
      if (launch.phase === "claimed" || late) { launch.phase = r.sdkSessionId ? "bound" : "started"; delete launch.reason; }
      launch.childAppId = body.childId!;
      if (body.detached !== undefined) launch.detached = body.detached;
      if (body.model !== undefined || body.effort !== undefined || body.permissionMode !== undefined) this.applyLaunchSettings(r, body);
      this.save();
      if (late) {
        const key = `create:${r.createdBy}`;
        if (this.receipts.status(key) === "pending") this.receipts.complete(key, r.id);
        this.setState(r, "starting");
        this.pollLaunchAdoption(r);
      }
      this.adoptLaunches();
      this.launchWaiters.get(launch.launchId)?.();
      this.opts.onSessions();
      return true;
    }
    // A refusal that comes after the create was answered as unknown (the host stopped waiting, or restarted) is the
    // truth too: nothing was started, and the session says so instead of leaving the person to look in the app.
    if (body.outcome === "refused" && launch.phase === "unknown") {
      if (body.reason) launch.reason = body.reason;
      if (body.reason !== "changed") this.launchCooldown.set(launch.parent, this.now() + LAUNCH_REFUSED_COOLDOWN_MS);
      this.endLaunch(r, "refused", LAUNCH_REFUSED);
      return true;
    }
    // The same answer again (sent twice) is taken; a different one after the first is not.
    if (launch.phase !== "claimed") return launch.phase === body.outcome;
    launch.phase = body.outcome;
    if (body.reason) launch.reason = body.reason;
    this.save();
    this.launchWaiters.get(launch.launchId)?.();
    return true;
  }

  /** The child's settings as the app reported them right after the start: the record shows those, never the requested ones. */
  private applyLaunchSettings(r: SessionRecord, body: LaunchResultBody): void {
    const launch = r.desktopLaunch!;
    const requested = { model: r.model, effort: r.effort, permissionMode: r.permissionMode };
    launch.actual = { ...launch.actual, ...(body.model !== undefined ? { model: body.model } : {}), ...(body.effort !== undefined ? { effort: body.effort } : {}), ...(body.permissionMode !== undefined ? { permissionMode: body.permissionMode } : {}) };
    let differs = false;
    if (body.model !== undefined && body.model !== requested.model) { differs = true; r.model = body.model; r.contextWindow = null; }
    if (body.effort !== undefined) {
      const effort = settingsEffort(body.effort) ? body.effort : null;
      if (effort !== requested.effort) { differs = true; r.effort = effort; }
    }
    if (body.permissionMode !== undefined && (PERMISSION_MODES as readonly string[]).includes(body.permissionMode)) {
      const mode = body.permissionMode as PermissionMode;
      if (mode !== requested.permissionMode) differs = true;
      r.modeConfirmedAt = this.now();
      r.confirmedSettings = { ...r.confirmedSettings, permissionMode: mode };
    }
    if (differs && !launch.reason) {
      launch.reason = "settings";
      this.append(r.id, { kind: "notice", code: "desktop_settings_failed", text: LAUNCH_SETTINGS_DIFFER }, false);
    }
  }

  /**
   * Binds started children to their rows: the app's own record of the child (`local_…`) names its CLI id, and from
   * then on the record follows that CLI's transcript as a Claude app session (desktopBridge), under the id the phone
   * already has. Only by that exact record: never by title, folder, text or time.
   */
  private adoptLaunches(): void {
    if (!this.desktopSettings) return;
    for (const r of this.records.values()) {
      const launch = r.desktopLaunch;
      // A child reported started, or one whose start was given up on (adoption expired) but named by the app.
      if (!launch?.childAppId || launch.phase !== "started" && launch.phase !== "unknown" || r.sdkSessionId) continue;
      const cli = this.desktopSettings.cliSessionIdFor(launch.childAppId);
      if (!cli) continue;
      const other = [...this.records.values()].find(record => record !== r && (record.id === cli || record.sdkSessionId === cli));
      if (other && !this.mergeLaunchChild(r, other, cli)) {
        (this.opts.log ?? console.error)(`[desktop create] ${r.id}: the child's CLI id already has a record; not bound`);
        continue;
      }
      const late = launch.phase === "unknown";
      r.sdkSessionId = cli;
      r.desktopBridge = true;
      launch.phase = "bound";
      delete launch.reason;
      this.save();
      if (late) { this.setState(r, "starting"); this.pollLaunchAdoption(r); this.opts.onSessions(); }
    }
  }

  /**
   * The child's CLI got a row of its own before the launch named it (a phone opened it from the list as any Claude
   * app session, between the start and the mod's result): that row is folded into the create's, so the person has one
   * row, under the id the phone created. Only a row the host made for that app session itself, which no SDK query
   * writes: anything else is a real conflict, and nothing is bound.
   */
  private mergeLaunchChild(r: SessionRecord, other: SessionRecord, cli: string): boolean {
    // The row follows the child's app session now (its CLI id is the one the app's record of the child names), and
    // its own id is one that session held: the same id, or an earlier one it moved on from (a /clear in place).
    const own = other.id;
    if (other.sdkSessionId !== cli || own !== cli && !this.cliHistory(cli).has(own)) return false;
    if (other.desktopLaunch || this.live.has(own) || this.handingOff.has(own) || this.closing.has(own)) return false;
    if (this.sendQueue.items(own).some(item => item.claimedBy)) return false;
    this.closeOffers(own, "aborted");
    this.closeBridge(own);
    for (const [key, log] of [...this.logs]) {
      if (key !== own && !key.startsWith(`${own}/`)) continue;
      log.close();
      this.logs.delete(key);
    }
    this.seenIds.delete(own);
    this.records.delete(own);
    this.carryState(own, r.id);
    // A phone that has the child's row open, under either id, follows it to the create's.
    this.moved.set(own, r.id);
    if (own !== cli) this.moved.set(cli, r.id);
    // The row's id is retired as a fold's is: a late read by it (a phone's pump retry, a timer that names it) reaches the
    // create's row (log), never the CLI conversation the create's row is about to hold under it.
    this.retired.delete(r.id);
    this.retired.add(own);
    for (const id of [...this.retired].slice(0, Math.max(0, this.retired.size - RETIRED_MAX))) this.retired.delete(id);
    this.saveListState();
    this.save();
    (this.opts.log ?? console.error)(`[desktop create] ${r.id}: folded the child's own row ${own.slice(0, 8)} into the create's`);
    this.opts.onRetired?.(own, r.id);
    return true;
  }

  /** The CLI ids the app session now at `cli` held before: the app's own `priorCliSessionIds`, and the moves the host followed. */
  private cliHistory(cli: string): Set<string> {
    const ids = new Set<string>();
    for (const row of this.sidebar?.read().sessions.values() ?? []) if (row.cliSessionId === cli) for (const prior of row.prior) ids.add(prior);
    for (let changed = true, rounds = 0; changed && rounds < 32; rounds++) {
      changed = false;
      for (const [from, to] of this.moved) if ((to === cli || ids.has(to)) && !ids.has(from) && from !== cli) { ids.add(from); changed = true; }
    }
    return ids;
  }

  /**
   * Right after a start, binds and tails the child sooner than the 3 s desktop poll would, until the child's
   * transcript shows its first message (the start_session prompt): only then is the create ready. A child that binds
   * but never shows it is said unknown once its time is up, as one that never binds; either still followed later.
   */
  private pollLaunchAdoption(r: SessionRecord): void {
    if (this.launchTimers.has(r.id) || this.shuttingDown) return;
    const began = performance.now();
    let said = false;
    let tailing: string | undefined;
    const tick = (): void => {
      this.launchTimers.delete(r.id);
      const launch = r.desktopLaunch;
      if (this.shuttingDown || !launch || !this.records.has(r.id) || performance.now() - began >= LAUNCH_ADOPTION_GIVE_UP_MS) return;
      try {
        const before = r.sdkSessionId;
        this.adoptLaunches();
        if (r.sdkSessionId && !before) this.opts.onSessions();
        if (r.sdkSessionId && tailing !== r.sdkSessionId && this.desktop?.transcriptEnd(r.sdkSessionId) !== undefined) {
          tailing = r.sdkSessionId;
          this.syncDesktopSettings();
          this.watchDesktop(r.id);
          this.tailBridge(r);
          this.opts.onSessions();
        }
        if (launch.echoed && r.sdkSessionId) return;
        // The app named the child, but no CLI for it, no conversation in it, or not its first message came: its start
        // or its first message may have failed in the app. Said once (never started again); a child whose first
        // message turns up later is still followed (transcriptEvents).
        if (!said && performance.now() - began >= (this.opts.launchAdoptionMs ?? LAUNCH_ADOPTION_MS)) {
          said = true;
          if (launch.phase === "started" || launch.phase === "bound") { launch.reason = "adoption"; this.endLaunch(r, "unknown", LAUNCH_UNKNOWN); }
        }
      } catch (error) { (this.opts.log ?? console.error)(`[desktop create] ${r.id}: ${String(error)}`); }
      const timer = setTimeout(tick, said ? 3_000 : 300);
      timer.unref();
      this.launchTimers.set(r.id, timer);
    };
    tick();
  }

  /**
   * A desktop-first create with no writer to take a message now: its child not bound yet (or never to be), or bound but
   * not yet seen by the app's process registry. Such a row is never resumed or written through the SDK: what is sent
   * waits for the child's mod, as for any Claude app session the host did not start.
   */
  private launchWaiting(id: string): boolean {
    const r = this.records.get(id);
    const launch = r?.desktopLaunch;
    if (!r || !launch) return false;
    if (launch.phase !== "bound") return true;
    // Seen by the app's registry (or open in it), with Remote Control on or off: from then on its own paths apply.
    const desktopId = r.sdkSessionId ?? id;
    if (!this.appModSession(id, desktopId) && !this.rcAppSession(id, desktopId)) return true;
    if (!launch.live) { launch.live = true; this.save(); }
    return false;
  }

  /**
   * Whether a CLI id is, or may be, the child of a launch not bound yet: the app's own record of the launch's child
   * names it, or (no child named yet: claimed, or of unknown outcome) its app record says the launch's parent started
   * it. Such an id is written only through the app (its mod, the queue), never resumed through the SDK: the app may
   * be running it, and the create's row takes it over once bound. A session the parent started otherwise is held the
   * same way while the launch is pending (ten minutes after its claim at most): the app's records cannot tell the two apart.
   *
   * The app records are cached for 3 s, so a child whose transcript shows before its record does could be missed. A CLI
   * whose transcript began after the claim, in the launch's folder, is decided on its record read fresh instead: held
   * when that record names the child or the launch's parent as its starter, and also when it cannot be read (none yet,
   * mid-write) while the launch is pending, since nothing then says it is not the child.
   */
  private launchOwnsCli(cli: string): boolean {
    if (!this.desktopSettings) return false;
    let transcript: { cwd: string; createdAt: number } | null | undefined;
    const started = (): { cwd: string; createdAt: number } | null => {
      if (transcript !== undefined) return transcript;
      transcript = null;
      try { if (this.desktop?.has(cli)) { const { summary } = this.desktop.continuation(cli); transcript = { cwd: summary.cwd, createdAt: summary.createdAt }; } }
      catch { /* no readable transcript: nothing new to hold it for */ }
      return transcript;
    };
    let fresh: { appSessionId: string; place: AppPlace } | undefined | null = null;
    const record = (): { appSessionId: string; place: AppPlace } | undefined => fresh === null ? (fresh = this.desktopSettings!.freshRecordFor(cli)) : fresh;
    for (const r of this.records.values()) {
      const launch = r.desktopLaunch;
      if (!launch || r.sdkSessionId || launch.phase !== "claimed" && launch.phase !== "started" && launch.phase !== "unknown") continue;
      const pending = this.now() - launch.at <= LAUNCH_ADOPTION_GIVE_UP_MS;
      // Begun after the claim (a little slack for the clocks the transcript's times come from), in the launch's folder.
      const own = started();
      const suspect = pending && !!own && own.createdAt >= launch.at - LAUNCH_CLOCK_SLACK_MS && sameFolder(r.cwd)(own.cwd);
      if (launch.childAppId) {
        if (this.desktopSettings.cliSessionIdFor(launch.childAppId) === cli) return true;
        if (!suspect) continue;
        const found = record();
        if (!found || found.appSessionId === launch.childAppId) return true;
        continue;
      }
      // No child named: only while a late result may still name one (the mod sends it again for ten minutes at most).
      if (!pending) continue;
      const parentApp = this.desktopSettings.appSessionIdFor(launch.parent);
      if (!suspect) { if (parentApp && this.desktopSettings.appPlaceFor(cli)?.spawnedFrom === parentApp) return true; continue; }
      const found = record();
      if (!found || !parentApp || found.place.spawnedFrom === parentApp) return true;
    }
    return false;
  }

  /** Throws what a desktop-first create without a writer answers (launchWaiting); nothing for any other session. */
  private refuseWhileLaunching(id: string): void {
    const launch = this.records.get(id)?.desktopLaunch;
    if (!launch || !this.launchWaiting(id)) return;
    if (launch.phase === "refused") throw new CodedError("desktop_create_refused", LAUNCH_REFUSED);
    if (launch.phase === "unknown") throw new CodedError("desktop_create_unknown", LAUNCH_UNKNOWN);
    if (launchEnded(launch)) throw new CodedError("desktop_create_failed", LAUNCH_RESTARTED);
    // Seen running before: its app session is closed now, or its mod away.
    if (launch.live) throw new CodedError("desktop_mod_offline", DESKTOP_MOD_OFFLINE_SEND);
    throw new CodedError("desktop_starting", DESKTOP_STARTING);
  }

  /** A message for a desktop-first create with no writer now (launchWaiting): queued for the child, or refused once it ended. */
  private sendWhileLaunching(id: string, clientMsgId: string, text: string, attachments: Attachment[], receivedAt: number): string | Promise<string> {
    const launch = this.records.get(id)!.desktopLaunch!;
    if (launchEnded(launch)) this.refuseWhileLaunching(id);
    const queued = this.enqueue(id, clientMsgId, text, attachments, false, false, receivedAt);
    return queued ? queued.then(() => id) : id;
  }

  /** A resend of a create already made here: its answer from the record, never a second start. */
  private replayCreate(r: SessionRecord): Promise<string> {
    const launch = r.desktopLaunch;
    if (!launch || launch.phase === "started" || launch.phase === "bound") return Promise.resolve(r.id);
    if (launch.phase === "refused") return Promise.reject(new CodedError("desktop_create_refused", LAUNCH_REFUSED));
    // Only after a restart (a running create is ridden before this): it was never offered to anyone since.
    if (launch.phase === "offered" || launch.phase === "declined") return Promise.reject(new Error(LAUNCH_RESTARTED));
    return Promise.reject(new OutcomeUnknownError());
  }

  /** After a restart: true when the record was settled here (the caller skips the generic recovery). */
  private recoverLaunch(r: SessionRecord): boolean {
    const launch = r.desktopLaunch!;
    if (launch.phase === "started") { this.pollLaunchAdoption(r); return true; }
    if (launch.phase === "offered" || launch.phase === "declined") {
      // The offer lived in memory: nobody can claim it now, so nothing was or will be started for it.
      launch.reason = "restarted";
      this.endLaunch(r, null, LAUNCH_RESTARTED, false);
      return true;
    }
    if (launch.phase === "claimed") {
      // Claimed before the restart: the app may have started it. A result the mod sends again still settles it.
      launch.reason = "restarted";
      this.endLaunch(r, "unknown", LAUNCH_UNKNOWN, false);
      return true;
    }
    // Said unknown with a child the app named (bound or not): still followed, as before the restart.
    if (launch.phase === "unknown" && (r.sdkSessionId || launch.childAppId) && !launch.echoed) this.pollLaunchAdoption(r);
    return true;
  }

  /** Idempotent on clientMsgId. Starts (or resumes) the query when none is live.
   * The receipt is written pending before the input reaches the SDK and completed once the SDK
   * has accepted it; a resend of a completed id returns without running again, and a resend that
   * finds a pending receipt from before a host restart throws OutcomeUnknownError.
   * During Desktop handoff, ACK means durable queue ownership; its send receipt starts only at dispatch. */
  send(id: string, clientMsgId: string, text: string, attachments: Attachment[] = [], behavior?: SendBehavior, token?: LaneToken, receivedAt = this.now()): string | Promise<string> {
    token?.check();
    // A desktop-first create whose child is not bound yet has no writer to take a message: it waits in the queue
    // for the child (never an SDK start beside it), or is refused once the start failed or its outcome is unknown.
    if (this.launchWaiting(id)) return this.sendWhileLaunching(id, clientMsgId, text, attachments, receivedAt);
    const key = `send:${id}:${clientMsgId}`;
    if (this.receipts.status(key) !== null) return this.deliver(id, clientMsgId, text, attachments, behavior ?? "steer", false, token, receivedAt);
    const existing = this.sendQueue.items(id).find(item => item.id === clientMsgId);
    if (existing) {
      if (existing.text !== text || existing.attachments.length !== attachments.length) throw new Error(SAME_ID_OTHER_CONTENT);
      this.noteQueued(id, clientMsgId);
      return id;
    }
    if (!this.seen(id, clientMsgId)) this.refuseWithdrawn(id, clientMsgId);
    // A photo-first session whose environment start failed: its first message is refused with the start's
    // reason, never posted to the bridge under the mode the app started in. Refused, not queued as failed:
    // the socket resumes the queue right after a send, which would release a failed item (red team 2026-12-01).
    // The phone keeps it as a failed message; sending it again is the person's choice, as for a text-first start.
    this.refuseEnvironmentFirst(id, clientMsgId);
    // A /clear in the Code tab left the app session without a conversation until its next turn starts one: the message
    // waits for it (it follows the record there), never resuming the conversation that was cleared. A record the app's
    // row has already moved on from follows it first, so the message goes to the new conversation.
    this.followAppMovesSafely();
    const cleared = this.records.get(id);
    if (cleared && !this.seen(id, clientMsgId) && this.appMovedOnNow(cleared)) {
      this.enqueue(id, clientMsgId, text, attachments, false, false, receivedAt);
      if (this.sendQueue.wait(id, clientMsgId, "desktop_waiting")) this.opts.onSessions();
      return id;
    }
    const desktopId = this.records.get(id)?.sdkSessionId ?? id;
    // Refused up front, not queued: a message waiting on a CLI outside the app is stranded when that
    // CLI exits and the row leaves the list, and resuming beside it would fork the conversation.
    if (!this.live.has(id) && this.desktop?.externalProcess(desktopId)) throw new CodedError("desktop_external", DESKTOP_EXTERNAL);
    const eligible = this.appModSession(id, desktopId);
    // What the mod would do with this message now (null: it cannot, and the bridge or the wait stands).
    const kind = this.modKind(id, desktopId, text, attachments);
    const viaMod = kind === "prompt" || kind === "command";
    const special = attachments.length > 0 || text.trimStart().startsWith("/");
    // A /clear to a Claude app session whose mod answers runs in place (the same session, its settings
    // kept), with Remote Control on or off, queued like a message; without a mod the fresh-session fallback below stands.
    if (kind === "clear" && behavior !== "interrupt" && !this.seen(id, clientMsgId)) {
      // A Remote Control session may be waiting on a permission prompt: as for any message, the /clear supersedes it so the turn ends and it runs.
      const prior = this.bridges.get(id);
      this.enqueue(id, clientMsgId, text, attachments);
      if (prior?.bridgeId === this.desktop?.liveProcess(desktopId)?.bridgeSessionId && prior?.permissions.size) this.supersedeBridge(id, prior);
      return id;
    }
    if (eligible && !this.handedOff(id) && (behavior === "interrupt" || special && !viaMod)) throw new DesktopBlockedError();
    if (eligible && this.seen(id, clientMsgId)) return id;
    if (eligible && this.sendQueue.items(id).some(item => item.claimedBy || this.modOwners.get(item.id) === id)) {
      if (this.sendQueue.items(id).some(item => item.id === clientMsgId)) { this.noteQueued(id, clientMsgId); return id; }
      if (behavior === "interrupt" || special && !viaMod) throw new Error(MOD_CLAIMED);
      this.enqueue(id, clientMsgId, text, attachments, false, behavior === "steer", receivedAt);
      return id;
    }
    // The phone sends "steer" on every send (composer.tsx); with nothing running here it is a plain send.
    if (eligible && behavior !== "interrupt" && viaMod && !this.appBusy(desktopId)) {
      this.enqueue(id, clientMsgId, text, attachments, false, behavior === "steer", receivedAt);
      return id;
    }
    // A Remote Control session whose mod answers takes text, photos and slash commands through the mod,
    // busy or not: the queue holds them while the app runs a turn. Without a mod the bridge send stands.
    if (behavior !== "interrupt" && this.rcModItem(id, desktopId, text, attachments) && !this.seen(id, clientMsgId)) {
      // As the bridge send did: a new message supersedes the open permission prompts, so the turn
      // that waits for approval goes on and the queued message runs after it.
      // Only once the queue took it: a full queue rejects the message and the prompts stay open.
      const prior = this.bridges.get(id);
      this.enqueue(id, clientMsgId, text, attachments, false, behavior === "steer", receivedAt);
      if (prior?.bridgeId === this.desktop?.liveProcess(desktopId)?.bridgeSessionId && prior?.permissions.size) this.supersedeBridge(id, prior);
      return id;
    }
    // An interrupt-and-send to a Remote Control session whose mod answers (and can run this kind) is the
    // send-now path of sendQueued: the mod stops the app's running turn (if it runs one), then the message
    // goes in through the mod like any other. The bridge's interrupt/post pair is not used (#177).
    if (behavior === "interrupt" && this.rcModItem(id, desktopId, text, attachments) && !this.seen(id, clientMsgId)) {
      const prior = this.bridges.get(id);
      // At the head of the queue: the person interrupted to send this now, so no older queued message runs first.
      const submit = (): string => {
        this.enqueue(id, clientMsgId, text, attachments, true);
        if (prior?.bridgeId === this.desktop?.liveProcess(desktopId)?.bridgeSessionId && prior?.permissions.size) this.supersedeBridge(id, prior);
        return id;
      };
      if (!this.appBusy(desktopId)) return submit();
      return this.modAbort(desktopId, receivedAt).then(stopped => {
        if (stopped === "failed") throw new CodedError("desktop_mod_offline", DESKTOP_MOD_OFFLINE_SEND);
        token?.check();
        return submit();
      });
    }
    // Without a mod that answers, a Remote Control session has no way in: the bridge accepts the post
    // but the CLI drops it (rcAppSession), and the phone kept a message that never ran, which a resend
    // then showed twice (#177, 2026-11-19). Refused, so the phone says so; a retry of a message already
    // delivered keeps its plain answer. A /clear (/new) with no mod forks a fresh host session and /exit
    // archives: neither posts to the bridge (deliver), so they are not refused. A session Ripple created
    // itself in a Remote Control environment (environmentBridgeId) keeps its bridge send, unchanged.
    const noPost = CLEAR_TEXT.test(text) && !attachments.length || /^\/exit\s*$/.test(text);
    if (this.rcAppSession(id, desktopId) && !this.records.get(id)?.environmentBridgeId && !noPost && !this.seen(id, clientMsgId)) throw new CodedError("desktop_mod_offline", DESKTOP_MOD_OFFLINE_SEND);
    return this.deliver(id, clientMsgId, text, attachments, behavior ?? "steer", false, token, receivedAt);
  }

  private deliver(id: string, clientMsgId: string, text: string, attachments: Attachment[], behavior: SendBehavior, queued = false, token?: LaneToken, receivedAt = this.now()): string | Promise<string> {
    token?.check();
    if (behavior !== "steer" && behavior !== "interrupt") throw new Error("Invalid send behavior.");
    const key = `send:${id}:${clientMsgId}`;
    const fingerprint = sendFingerprint(text, attachments);
    if (this.receipts.status(key) === "completed") {
      // The id was accepted with other content: a silent ack would tell the phone work ran that
      // never did. (Receipts from before fingerprints keep the idempotent answer.)
      if (this.receipts.conflict(key, fingerprint)) throw new Error(SAME_ID_OTHER_CONTENT);
      return id;
    }
    if (this.receipts.status(key) === "pending") {
      if (this.receipts.conflict(key, fingerprint)) throw new Error(SAME_ID_OTHER_CONTENT);
      const riding = this.sending.get(key) ?? this.bridgeSends.get(`${id}/${clientMsgId}`);
      if (riding) return riding;
      throw new OutcomeUnknownError();
    }
    if (this.seen(id, clientMsgId)) return id;
    if (!queued && this.sendQueue.items(id).some(item => item.id === clientMsgId)) return id;
    // An app session the app moved on from (a /clear typed in the Code tab) gets nothing here until its record follows:
    // no SDK resume of the cleared conversation, and no fresh host session for a /clear in place of it (it waits, and
    // runs in place in the new conversation through the mod once the record follows there).
    const follower = this.records.get(id);
    if (follower && !/^\/exit\s*$/.test(text) && this.appMovedOnNow(follower)) throw new DesktopBlockedError();
    // Delegated turns own their own receipts; this wrapper only forwards them.
    if (CLEAR_TEXT.test(text) && !attachments.length) {
      // A Claude app session that is not handed off must not fork into a host session here (a queued
      // /clear that outlived its mod): the send waits instead, and the next try runs it in place.
      if (this.appModSession(id, this.records.get(id)?.sdkSessionId ?? id) && !this.handedOff(id)) throw new DesktopBlockedError();
      // Nor one queued for an app session the app does not hold right now (its next CLI starting, its mod not yet
      // reading): it waits for the mod, never a separate session (drainHead).
      if (queued && this.clearsInApp(id, this.records.get(id)?.sdkSessionId ?? id)) throw new DesktopBlockedError();
      const s = this.list().find(s => s.id === id);
      if (!s) throw new Error("no such session");
      // This is a fresh conversation, not an SDK /clear: carry its label separately from the
      // empty prompt so persistence, the first SDK launch and the desktop handoff all retain it.
      // A desktop session's mode is the app's latest, which the summary reads from its transcript;
      // the record still holds the mode it was imported with. After a plain handoff the summary
      // omits the mode, so the user's own choice on the record is what carries over.
      const record = this.records.get(id);
      const permissionMode = (record?.desktopBridge ? s.permissionMode : undefined) ?? record?.confirmedSettings?.permissionMode ?? record?.permissionMode ?? s.permissionMode ?? "default";
      return this.create({ clientMsgId, cwd: s.cwd, model: s.model, effort: s.effort, permissionMode, text: "" }, s.title);
    }
    // The composer's /exit archives the session (phase 2): a flag, not a close — nothing is deleted.
    if (/^\/exit\s*$/.test(text)) { this.setArchived(id, true); return id; }
    if (behavior === "interrupt") return this.interrupt(id, receivedAt).then(() => this.send(id, clientMsgId, text, attachments, "steer", token, receivedAt));
    // A Desktop handoff may finish before its RC transport exists. Acknowledge durable queue
    // ownership, not an in-memory transfer that would later fail despite the phone's ACK.
    if (!queued && this.records.get(id)?.environmentBridgeId && this.creating.has(this.records.get(id)!.createdBy)) {
      this.enqueue(id, clientMsgId, text, attachments);
      return id;
    }
    if (!queued && this.handingOff.has(id) && this.records.get(id)?.desktopHandoff === "opening") {
      this.enqueue(id, clientMsgId, text, attachments);
      return id;
    }
    // The same for an app-held session while the app runs a turn in it: queue it, send it after.
    const desktopId = this.records.get(id)?.sdkSessionId ?? id;
    if (!queued && this.appModSession(id, desktopId) && this.appBusy(desktopId)) {
      this.enqueue(id, clientMsgId, text, attachments, false, behavior === "steer", receivedAt);
      if (!this.sendQueue.items(id).find(item => item.id === clientMsgId)?.steer && this.sendQueue.wait(id, clientMsgId, "desktop_busy")) this.opts.onSessions();
      return id;
    }
    this.receipts.begin(key, id, fingerprint);
    try {
      return this.trackReceipt(key, this.sendAccepted(id, clientMsgId, text, attachments, token));
    } catch (error) {
      this.receipts.abandon(key);
      throw error;
    }
  }

  /** Complete the receipt once the SDK accepted the input; abandon it when the attempt never got there. */
  private trackReceipt(key: string, work: string | Promise<string>): string | Promise<string> {
    if (typeof work === "string") { this.receipts.complete(key); return work; }
    const tracked = work.then(
      session => { this.receipts.complete(key, session); return session; },
      (error: unknown) => { if (!(error instanceof OutcomeUnknownError)) this.receipts.abandon(key); throw error; },
    );
    this.sending.set(key, tracked);
    void tracked.finally(() => { if (this.sending.get(key) === tracked) this.sending.delete(key); }).catch(() => {});
    return tracked;
  }

  private sendAccepted(id: string, clientMsgId: string, text: string, attachments: Attachment[], token?: LaneToken): string | Promise<string> {
    // Stop closes this query's inbox before awaiting the SDK. Reject before recording the
    // user/seen id or converting attachments, so a retry can enter the next query exactly once.
    if (this.live.get(id)?.interrupted) throw new Error("Session interrupt is still in progress. Try again.");
    const existing = this.records.get(id);
    if (existing?.environmentCreateUnknown) throw new OutcomeUnknownError();
    // A desktop-first create is the Claude app's session from its first message: never resumed or written through
    // the SDK here, whatever the app's state (send queues for it while it has no writer: launchWaiting).
    if (existing?.desktopLaunch && this.launchWaiting(id)) this.refuseWhileLaunching(id);
    if (existing?.environmentBridgeId) return this.sendBridge(id, clientMsgId, text, attachments, existing.environmentBridgeId, token).then(sent => {
      if (!existing.sdkSessionId) this.pollEnvironmentAdoption(existing);
      return sent;
    });
    const desktopId = existing?.sdkSessionId ?? id;
    // Before a Remote Control record is made the host's below (desktopBridge off): it would no longer follow the app,
    // and nothing would stop a later resume of the conversation the app cleared.
    if (existing && this.appMovedOnNow(existing)) throw new DesktopBlockedError();
    // A pending launch's child, under its own CLI id (a row the phone opened from the list before the launch bound
    // it): only the app's own paths (its mod, the queue) write it, never an SDK resume beside the app's process.
    if (!this.live.has(id) && !existing?.desktopLaunch && this.launchOwnsCli(desktopId)) throw new CodedError("desktop_starting", DESKTOP_STARTING);
    if (this.desktop && !this.live.has(id) && !this.handingOff.has(id) && (existing?.sdkSessionId || this.desktop.has(id))) {
      const process = this.desktop.liveProcess(desktopId);
      // A Remote Control app session (rcAppSession): the bridge accepts a host post but the CLI drops it,
      // so no path ends in a post here. Everything that reaches this point without the mod (a queued item
      // the mod did not claim in time, a send-now, a photo or command without a mod) fails visibly instead,
      // with no phone user event (#177, 2026-11-19). The queue shows the text on the item.
      if (process?.bridgeSessionId) throw new CodedError("desktop_mod_offline", DESKTOP_MOD_OFFLINE_SEND);
      if (this.appModSession(id, desktopId)) {
        // Preserve the legacy handed-off fallback, but never adopt an app-created writer.
        if (!this.handedOff(id)) throw new DesktopBlockedError();
        if (this.appWorking(desktopId)) throw new DesktopBusyError();
      }
      if (existing?.desktopBridge) {
        // It goes on here in the mode it had in the app, which is the one the phone shows, not in the last one set from here.
        const mode = this.modeInForce(desktopId, existing);
        if (mode && mode !== existing.permissionMode) {
          if (mode === "bypassPermissions") existing.bypassAllowed = true;
          this.recordMode(existing, mode);
        }
        this.closeBridge(id);
        existing.desktopBridge = false;
        this.save();
      }
    }
    const r = this.records.get(id) ?? this.continueDesktop(id, clientMsgId);
    id = r.id;
    if (this.closing.has(id)) throw new DesktopBusyError();
    if (this.canTailHandoff(r)) this.tailDesktop(id);
    if (this.seen(id, clientMsgId)) return id;
    this.personMessage(id);
    const converted = attachmentContent(r.cwd, text, attachments, blob => this.blob(id, blob), data => this.log(id).image(data));
    this.opts.permissions.denySession(id, "superseded by a new message from the user");
    this.append(id, { kind: "user", text, clientMsgId, images: converted.images });
    this.rememberClientMsgId(id, clientMsgId);
    let live = this.live.get(id);
    const handoff = this.handingOff.get(id);
    if (!live && !handoff) live = this.start(r);
    // A message sent while a turn runs is queued by the CLI and starts no turn of its own yet.
    if (r.state !== "running" && r.state !== "waiting") {
      if (live) live.turnStart = this.now();
      const settings = this.effectiveSettings(r);
      this.append(id, { kind: "turn", model: settings.model, effort: settings.effort });
      this.setState(r, "running");
    }
    const message: SdkUserMessage = { type: "user", uuid: uuidFrom(clientMsgId), message: { role: "user", content: converted.content }, parent_tool_use_id: null, session_id: r.sdkSessionId ?? "", origin: { kind: "human" } };
    if (handoff) handoff.messages.push(message);
    else if (live) { live.pendingMessages.push(message); live.input.push(message); }
    this.sendQueue.releaseEditing(id);
    return id;
  }

  private async sendBridge(id: string, clientMsgId: string, text: string, attachments: Attachment[], bridgeId: string, token?: LaneToken): Promise<string> {
    if (attachments.some(a => !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(a?.mediaType))) {
      throw new Error("Only photos can be attached to Claude app sessions for now.");
    }
    const r = this.records.get(id) ?? this.continueDesktop(id, clientMsgId, true);
    // Rebase deletes this log's blobs too: validate and retain the bytes before it can run.
    const converted = attachmentContent(r.cwd, text, attachments, blob => this.blob(id, blob), data => this.log(id).image(data));
    if (Array.isArray(converted.content)) {
      const blocks = converted.content;
      const images = blocks.filter(block => block.type === "image");
      if (images.reduce((size, block) => size + block.source.data.length, 0) > ATTACHMENT_COUNT * ATTACHMENT_CAP) {
        throw new Error("Photo payload is too large.");
      }
      converted.content = [...images, ...blocks.filter(block => block.type === "text")];
    }
    if (!r.desktopBridge) this.rebaseDesktop(r);
    if (this.seen(id, clientMsgId)) return id;
    const sentAt = this.now();
    // Re-store in the current epoch; the local event must never point at deleted upload blobs.
    if (Array.isArray(converted.content)) {
      let index = 0;
      for (const block of converted.content) {
        if (block.type === "image") converted.images[index++]!.blob = this.log(id).image(block.source.data);
      }
    }
    const prior = this.bridges.get(id);
    if (prior?.bridgeId === bridgeId && prior.permissions.size) this.supersedeBridge(id, prior);
    // The stream only carries permission prompts; sending does not depend on it.
    this.ensureBridge(id, bridgeId);
    // The API takes only a UUID; phones send short random ids. Derived, not random, so a retry of
    // the same message is the same event; the transcript echoes it under this uuid.
    const uuid = UUID_RE.test(clientMsgId) ? clientMsgId : uuidFrom(clientMsgId);
    while (this.bridgeEchoes.size >= Sessions.ECHO_CAP) this.bridgeEchoes.delete(this.bridgeEchoes.values().next().value!);
    this.bridgeEchoes.add(uuid);
    token?.check();
    try { await this.bridge.send(bridgeId, uuid, converted.content); }
    catch (error) {
      this.noteBridge(bridgeId, error, "bridge send");
      if (bridgeWriteUnknown(error)) throw new OutcomeUnknownError();
      throw error;
    }
    this.noteBridge(bridgeId, null);
    // Not before the bridge took it: a refused message has answered nothing.
    this.personMessage(id, sentAt);
    this.bridgeRunning.set(bridgeId, this.now());
    // The durable user event also deduplicates the desktop transcript's echo by uuid. `src` records
    // that the uuid itself was shown, so a reconnect that later re-appends the echo line cannot put
    // the same message in the timeline again, even after a restart (issue #126, 2026-11-05).
    this.append(id, { kind: "user", text, clientMsgId, images: converted.images, src: uuid });
    this.rememberClientMsgId(id, clientMsgId);
    // A new turn event and running event reset the phone's clock even if the previous record
    // was still running. Never synthesize idle between them: that also flashes a finished turn.
    this.append(id, { kind: "turn", model: r.model, effort: r.effort });
    if (r.state === "running") this.append(id, { kind: "state", state: "running" });
    else this.setState(r, "running");
    this.opts.onSessions();
    this.sendQueue.releaseEditing(id);
    return id;
  }

  /**
   * A record the host once drove (resume) becomes a Remote Control one: its log stops where the
   * host stopped, so it is rebuilt from the transcript instead of tailing from "now" and
   * skipping everything the desktop app said in between. The new epoch makes phones refetch.
   */
  private rebaseDesktop(r: SessionRecord): void {
    if (!this.desktop) return;
    const dir = path.join(this.opts.dir, "sessions", r.id);
    this.logs.get(r.id)?.close();
    this.logs.delete(r.id);
    // The log is rebuilt from the transcript: ids the old log held may be gone, so the
    // duplicate index must not claim them as seen or a resend would be dropped unsent.
    this.seenIds.delete(r.id);
    fs.rmSync(dir, { recursive: true, force: true });
    this.logs.set(r.id, this.desktop.importInto(r.sdkSessionId ?? r.id, dir, this.now));
    for (const outcome of this.settings.replay(r.id)) this.append(r.id, { kind: "settings", ...outcome });
    r.desktopBridge = true;
    // A control acknowledged by the SDK cannot confirm the replacement desktop worker's mode.
    if (r.confirmedSettings) delete r.confirmedSettings.permissionMode;
    delete r.modeConfirmedAt;
    r.contextWindow = null;
    r.transcriptOffset = this.desktop.transcriptSize(r.sdkSessionId ?? r.id);
    this.save();
    // The rebuilt log's cursor is at the end: an offer the transcript left open before it still waits for the person.
    this.awaitOpenOffers(r.id);
    this.opts.onSessions();
  }

  /**
   * A rename on the Mac lands in the transcript as a custom-title line, and a conversation moved to
   * another folder updates the app's registry rather than the transcript's first line. The session
   * list, pushes and relative paths read the record, so refresh both when they change. Read-only:
   * never writes the transcript, and a failed read only logs.
   */
  private refreshBridgeMeta(r: SessionRecord): void {
    if (!this.desktop) return;
    try {
      const transcript = r.sdkSessionId ?? r.id;
      const cwd = this.desktop.liveProcess(transcript)?.cwd;
      if (cwd && cwd !== r.cwd) { r.cwd = cwd; this.save(); this.opts.onSessions(); }
      const size = this.desktop.transcriptSize(transcript);
      if (size === this.bridgeTitleSize.get(r.id)) return;
      this.bridgeTitleSize.set(r.id, size);
      const meta = this.desktop.metadataOf(transcript);
      const transcriptModelAllowed = !r.confirmedSettings?.model && !this.desktopSettings?.appSettingsFor(transcript) && !r.appSettingsGuard;
      if (meta && (meta.title !== r.title || transcriptModelAllowed && meta.model && meta.model !== r.model)) {
        r.title = meta.title;
        if (meta.model && transcriptModelAllowed) {
          if (r.model !== meta.model) r.contextWindow = null;
          r.model = meta.model;
        }
        this.save();
        this.opts.onSessions();
      }
    } catch (error) {
      (this.opts.log ?? console.error)(`[bridge meta] ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private ensureBridge(id: string, bridgeId: string) {
    const previous = this.bridges.get(id);
    // A failed stream is retried on the next poll or send rather than blocking the session for good.
    if (previous?.bridgeId === bridgeId && !previous.failed) { this.watchDesktop(id); return previous; }
    this.closeBridge(id, previous?.bridgeId === bridgeId);
    const connection = { bridgeId, abort: new AbortController(), failed: false, permissions: new Map<string, BridgePending>() };
    this.bridges.set(id, connection);
    const replay = (): void => {
      // After every stream (re)connect, re-read approvals already waiting: the stream starts at
      // the newest event, so anything requested before it connected would otherwise never card.
      void this.syncBridgeApprovals(id, bridgeId).catch(error => this.noteBridge(bridgeId, error, "bridge replay"));
    };
    // A (re)connected stream starts at the newest event: words streamed meanwhile are missed, so the
    // live words start over (the transcript still brings every block whole).
    void this.bridge.stream(bridgeId, connection.abort.signal, frame => this.bridgeFrame(id, frame), () => { this.dropDesktopStream(id); replay(); }).catch(error => {
      if (!connection.abort.signal.aborted) this.bridgeFailure(id, error);
    });
    replay();
    this.watchDesktop(id);
    return connection;
  }

  private closeBridge(id: string, preserveRunning = false, keepWatch = false): void {
    // keepWatch: the transcript watch of a phone-attached session outlives its bridge (see watchDesktop).
    if (!keepWatch) this.unwatchDesktop(id);
    const connection = this.bridges.get(id);
    this.dropDesktopStream(id);
    if (!connection) return;
    // A stream reconnect is still the same worker: durable replies may settle its writes later.
    // A replacement/removal cannot confirm the old worker's writes and must release its lane.
    if (!preserveRunning) {
      this.bridgeRunning.delete(connection.bridgeId);
      this.bridge.closeControls(connection.bridgeId);
    }
    connection.abort.abort();
    this.expireBridgeCards(id, "aborted");
    this.bridges.delete(id);
    // With nothing pending, a permission attention would otherwise stick: markSeen skips it and
    // decide on an expired record returns false, so clear it the way answering does.
    this.clearPermissionAttention(id);
  }

  private bridgeFailure(id: string, error: unknown): void {
    const connection = this.bridges.get(id);
    if (connection) { connection.failed = true; connection.abort.abort(); }
    this.expireBridgeCards(id, "aborted");
    this.clearPermissionAttention(id);
    // Logged, not shown: a dropped permission stream reconnects on the next poll and says nothing
    // new to the user — unless the login is the cause, which noteBridge tells phones once.
    this.noteBridge(connection?.bridgeId ?? id, error, "remote control stream");
  }

  private bridgeFrame(id: string, frame: BridgeFrame): void {
    if (frame.event === "ephemeral_event") { this.bridgeStreamFrame(id, frame); return; }
    if (frame.event !== "client_event") return;
    const payload = object(frame.data.payload);
    const connection = this.bridges.get(id);
    if (!payload || !connection) return;
    if (payload.type === "assistant") { this.bridgeAssistantLine(id, frame.data.source, payload); return; }
    // Worker setting replies never settle approval cards; client echoes never apply settings.
    if (this.bridge.controlResponse(connection.bridgeId, frame.data.source, payload)) return;
    // Responses from another client close a pending card during replay or live delivery.
    if (payload.type === "control_response") {
      const response = object(payload.response);
      if (typeof response?.request_id !== "string") return;
      const pending = connection.permissions.get(response.request_id);
      if (pending) this.opts.permissions.expire(pending.id, "cancelled");
      connection.permissions.delete(response.request_id);
      this.rememberAnsweredBridge(id, response.request_id);
      return;
    }
    // Only the server's worker channel may ask for authorization or withdraw a request.
    if (frame.data.source !== "worker" || typeof payload.request_id !== "string") return;
    const requestId = payload.request_id;
    if (payload.type === "control_cancel_request") {
      const pending = connection.permissions.get(requestId);
      if (pending) this.opts.permissions.expire(pending.id, "cancelled");
      connection.permissions.delete(requestId);
      this.rememberAnsweredBridge(id, requestId);
      return;
    }
    const request = object(payload.request);
    const input = object(request?.input);
    if (payload.type !== "control_request" || request?.subtype !== "can_use_tool" || typeof request.tool_name !== "string" || !input || typeof request.tool_use_id !== "string" || connection.permissions.has(requestId)) return;
    const r = this.records.get(id);
    if (!r) return;
    this.openBridgePermission(id, connection, r, { requestId, tool: request.tool_name, input, toolUseId: request.tool_use_id,
      permissionSuggestions: request.permission_suggestions, suppressAlwaysAllowRule: permissionSuppression(request) });
  }

  private desktopStream(id: string): DesktopStream {
    let stream = this.desktopStreams.get(id);
    if (!stream) {
      stream = { message: null, blocks: new Map(), awaiting: new Map(), announced: new Map(), written: new Set(), timer: null, heldSince: null, lines: false, legacyProgress: false, ended: false, modHeld: [], modTimer: null, modHeldSince: null };
      this.desktopStreams.set(id, stream);
    }
    return stream;
  }

  /** The live words of a session whose conversation was replaced (a /clear in place): nothing held for the old one may reach
   * the new one, so its stream goes with its timers cancelled and no fragment is released, unlike dropDesktopStream. */
  private discardDesktopStream(id: string): void {
    const stream = this.desktopStreams.get(id);
    if (!stream) return;
    if (stream.timer) clearTimeout(stream.timer);
    if (stream.modTimer) clearTimeout(stream.modTimer);
    stream.modHeld.length = 0;
    this.desktopStreams.delete(id);
  }

  /** Forget a session's live words (its Remote Control stream ended or reconnected): a frame missed meanwhile cannot be filled in. */
  private dropDesktopStream(id: string): void {
    const stream = this.desktopStreams.get(id);
    if (!stream) return;
    if (stream.timer) clearTimeout(stream.timer);
    // A fragment still held would leave its block's later fragments without their start: it goes out now, in order.
    this.flushModHeld(id, true);
    if (stream.modTimer) clearTimeout(stream.modTimer);
    this.desktopStreams.delete(id);
  }

  /** A top-level message of a Claude app turn as Remote Control streams it (DesktopStream). A worker's
   * own stream names its call (`parent_tool_use_id`) and is left out. */
  private bridgeStreamFrame(id: string, frame: BridgeFrame): void {
    const payload = object(frame.data.payload);
    if (frame.data.source !== "worker" || payload?.type !== "stream_event" || payload.parent_tool_use_id) return;
    if (!this.records.get(id)?.desktopBridge || !this.bridges.has(id)) return;
    const event = object(payload.event);
    const stream = this.desktopStream(id);
    switch (event?.type) {
      case "message_start": {
        const message = object(event.message)?.id;
        // Words the phones already show from a message that ended without a line (the request failed and
        // the CLI started over) would stand for good above the retry's answer: their row is emptied, which
        // the timeline does not draw. Only once Remote Control is known to name lines, so a CLI that never
        // does keeps its words until the transcript brings them.
        // The last message's buffered words go out first (a retry can start inside the 40 ms window): abandonment is
        // chosen over what the phones were really shown, not over what had been sent when the window happened to close.
        this.flushDesktopStream(id);
        let abandoned: [number, StreamedBlock][] = [];
        if (stream.lines && stream.message) {
          const candidates = (): typeof abandoned => [...stream.blocks].filter(([, block]) => block.sent > 0 && block.uuid === undefined && !this.blockWritten(stream, block));
          abandoned = candidates();
          if (abandoned.length) {
            // A line the transcript already wrote (the tail has not run since) confirms its block: read it before giving up.
            const r = this.records.get(id);
            if (r) { try { this.tailBridge(r); } catch (error) { (this.opts.log ?? console.error)(`[desktop tail] ${id}: ${String(error)}`); } }
            abandoned = candidates();
          }
        }
        for (const [index] of abandoned) stream.blocks.delete(index);
        for (const [, block] of abandoned) {
          // The row the words stand in: the mod's, when it published first and Remote Control joined its row.
          const row = block.published ?? block.key;
          this.desktop?.keysFor(this.records.get(id)?.sdkSessionId ?? id).retire(block.key);
          try { this.append(id, block.kind === "thinking" ? { kind: "thinking", msg: row, block: 0, text: "", ...(!stream.legacyProgress && { desktopLive: true as const }) } : { kind: "assistant", msg: row, model: "", text: "", tools: [] }); }
          catch (error) { (this.opts.log ?? console.error)(`[desktop stream] ${id}: ${String(error)}`); }
        }
        stream.message = typeof message === "string" && message ? message : null;
        stream.ended = false;
        const model = object(event.message)?.model;
        stream.legacyProgress = typeof model === "string" && model.startsWith("agy-");
        stream.blocks.clear();
        stream.heldSince = null;
        return;
      }
      case "content_block_start": {
        const block = object(event.content_block);
        if (stream.message && typeof event.index === "number" && (block?.type === "text" || block?.type === "thinking")) {
          const thinking = block.type === "thinking";
          const first = thinking ? block.thinking : block.text;
          stream.blocks.set(event.index, { kind: thinking ? "thinking" : "text", key: streamKey(stream.message, event.index), text: typeof first === "string" ? first : "", sent: 0 });
        }
        return;
      }
      case "content_block_delta": {
        const delta = object(event.delta);
        const block = typeof event.index === "number" ? stream.blocks.get(event.index) : undefined;
        const added = delta?.type === "text_delta" && block?.kind === "text" ? delta.text : delta?.type === "thinking_delta" && block?.kind === "thinking" ? delta.thinking : undefined;
        if (!block || typeof added !== "string" || !added) return;
        block.text += added;
        // The CLI sends a frame about every 420 ms; a short window only gathers frames that came together.
        stream.timer ??= setTimeout(() => { stream.timer = null; this.flushDesktopStream(id); }, 40);
        return;
      }
      case "content_block_stop":
      case "message_stop":
        if (event.type === "message_stop") stream.ended = true;
        this.flushDesktopStream(id);
        return;
    }
  }

  /**
   * Remote Control's durable copy of a block, sent as the block closes; its uuid is the transcript
   * line's. The line is awaited (the next message's words wait for it, see `flushDesktopStream`), and a
   * text block that streamed hands its key to that line (desktop.ts MessageKeys).
   */
  private bridgeAssistantLine(id: string, source: unknown, payload: Record<string, unknown>): void {
    const r = this.records.get(id);
    const message = object(payload.message);
    const uuid = payload.uuid;
    if (source !== "worker" || payload.parent_tool_use_id || !r?.desktopBridge || typeof uuid !== "string" || !uuid || typeof message?.id !== "string") return;
    const stream = this.desktopStream(id);
    stream.lines = true;
    if (!this.log(id).hasLine(uuid)) {
      if (!stream.awaiting.has(uuid)) stream.announced.set(uuid, this.now());
      stream.awaiting.set(uuid, message.id);
      if (stream.awaiting.size > 256) { const oldest = stream.awaiting.keys().next().value!; stream.awaiting.delete(oldest); stream.announced.delete(oldest); }
    }
    const content = Array.isArray(message.content) ? message.content : [];
    // A line holds one block: the first streamed block of its kind that no line has claimed is its own.
    const kind = content.some(value => object(value)?.type === "text") ? "text" : content.some(value => object(value)?.type === "thinking") ? "thinking" : null;
    if (message.id !== stream.message || !kind) return;
    const block = [...stream.blocks.entries()].sort(([a], [b]) => a - b).map(([, block]) => block).find(block => block.uuid === undefined && block.kind === kind);
    if (!block) return;
    block.uuid = uuid;
    this.desktop?.nameStreamedLine(r.sdkSessionId ?? r.id, uuid, block.key);
  }

  /**
   * Put the words streamed so far into the log, for the phones viewing the session. A message's words
   * go out only once the lines of earlier messages are in the log (the Claude app writes a message's
   * lines when it ends, and Remote Control announces each as it closes): words written first would
   * stand above the work that came before them. That wait ends after STREAM_ORDER_WAIT_MS. A block
   * whose transcript line is already in the log takes no more deltas.
   */
  private flushDesktopStream(id: string): void {
    const stream = this.desktopStreams.get(id);
    const r = this.records.get(id);
    if (!stream || !r?.desktopBridge || this.shuttingDown) return;
    if (stream.timer) { clearTimeout(stream.timer); stream.timer = null; }
    if (!this.attached.has(id) || ![...stream.blocks.values()].some(block => block.text.length > block.sent)) return;
    const earlier = (): boolean => [...stream.awaiting.values()].some(message => message !== stream.message);
    if (earlier()) {
      try { this.tailBridge(r); } catch (error) { (this.opts.log ?? console.error)(`[desktop tail] ${id}: ${String(error)}`); }
      if (earlier()) {
        stream.heldSince ??= this.now();
        // The lines that did not come in time are given up, and only they: a line announced since keeps its own wait.
        if (this.expireOverdueLines(stream, false)) {
          stream.timer = setTimeout(() => { stream.timer = null; this.flushDesktopStream(id); }, 120);
          return;
        }
      }
    }
    stream.heldSince = null;
    for (const [index, block] of [...stream.blocks.entries()].sort(([a], [b]) => a - b)) {
      if (this.blockWritten(stream, block)) { block.sent = block.text.length; continue; }
      if (block.text.length <= block.sent) continue;
      const joined = this.desktop?.keysFor(r.sdkSessionId ?? id).fromRC(index, block.kind, block.text, block.key);
      const msg = joined?.key ?? block.key, text = joined?.text ?? block.text.slice(block.sent);
      // The row Remote Control joined may be one the transcript has confirmed already: its words are final, no delta follows.
      if (stream.written.has(msg)) { block.sent = block.text.length; block.published = msg; continue; }
      block.sent = block.text.length;
      block.published = msg;
      if (!text) continue;
      // Runs from a timer: a failed write is logged, never thrown (the transcript still brings the words).
      try { this.append(id, block.kind === "thinking" ? { kind: "thinking", msg, block: 0, text, delta: true, ...(!stream.legacyProgress && { desktopLive: true as const }) } : { kind: "delta", msg, text }); }
      catch (error) { (this.opts.log ?? console.error)(`[desktop stream] ${id}: ${String(error)}`); return; }
    }
  }

  /** A permission prompt from Remote Control, live or replayed: one record, one card, one decision. */
  private openBridgePermission(id: string, connection: { bridgeId: string; abort: AbortController; failed: boolean; permissions: Map<string, BridgePending> }, r: SessionRecord, req: BridgePermissionRequest): void {
    if (connection.permissions.has(req.requestId) || this.wasAnsweredBridge(id, req.requestId)) return;
    // The permission stream can beat the transcript watch/poll. Publish the assistant's
    // completed blocks first, or its question reaches the phone without its preamble.
    this.tailBridge(r);
    // Answered on the Mac already (its result is in the transcript): no card, and a replay that lists it again skips it.
    if (this.callHasEnded(id, req.toolUseId)) { this.rememberAnsweredBridge(id, req.requestId); return; }
    // A session offer's request was settled by the app's own policy (isSessionOffer): never an approval card. The call
    // itself may still be the app's card waiting for the person, which its grace tells (the transcript usually started it).
    if (isSessionOffer(req.tool, req.input)) { this.rememberAnsweredBridge(id, req.requestId); this.awaitOffer(id, req.toolUseId, req.input); return; }
    const { record, decision } = this.opts.permissions.request({ session: id, tool: req.tool, title: "", summary: summarize(req.tool, req.input, r.cwd), input: req.input }, connection.abort.signal);
    const rules = sessionPermissionRules(req.tool, req.permissionSuggestions, req.suppressAlwaysAllowRule);
    this.permissionRules.set(record.id, rules);
    connection.permissions.set(req.requestId, { id: record.id, input: req.input, toolUseId: req.toolUseId, rules });
    // Remote Control's can_use_tool carries the same input the host path gets, so a question or a
    // plan is carded as one here too (a JSON tool approval cannot answer either, issue #82).
    const card = bridgeRequest(req.tool, req.input);
    this.append(id, { kind: "permission", id: record.id, tool: record.tool, title: "", summary: record.summary, input: permissionDetail(record.tool, req.input, r.cwd), canAlways: rules.length > 0, ...(rules.length ? { alwaysAllow: { scope: "session" as const, summary: rules.flatMap(update => update.rules.map(rule => `${rule.toolName}(${rule.ruleContent})`)).join("\n") } } : {}), requestKind: card.requestKind, ...(card.questions ? { questions: card.questions } : {}) });
    this.setState(r, "waiting");
    // A second request changes no state, but the row counts it.
    this.opts.onSessions();
    void decision.then(answer => {
      // Shutdown expires every open request after its logs are closed; there is nobody left to read it.
      if (this.shuttingDown) return;
      this.append(id, { kind: "permission_decided", id: record.id, decision: answer.decision, ...(answer.decision === "allow_always" ? { ruleStatus: "sent" as const } : {}), ...(answer.reason ? { reason: answer.reason } : {}) });
      this.permissionRules.delete(record.id);
      if (answer.decision === "expired") connection.permissions.delete(req.requestId);
      this.clearPermissionAttention(id);
      this.opts.onSessions();
    });
  }

  /** Re-read approvals already waiting on a Mac session (phone attach and every stream
   * reconnect), so no approval card is missed. Reads the session's events from the start cursor
   * (BridgeClient.events, `sort_order=asc`) instead of the stream's newest-event cursor. */
  async syncBridge(id: string): Promise<void> {
    const bridgeId = this.bridges.get(id)?.bridgeId
      ?? this.desktop?.liveProcess(this.records.get(id)?.sdkSessionId ?? id)?.bridgeSessionId;
    if (!bridgeId) return;
    // A Mac session the host never opened has no record yet: import it (bridge mode) first.
    if (!this.records.has(id)) {
      try { this.log(id); } catch { return; }
      // A big transcript is still being read (a preview is served): the record, and its bridge with the approvals
      // already waiting (ensureBridge replays them), follow in desktopImported.
      if (!this.records.has(id)) return;
    }
    this.ensureBridge(id, bridgeId);
    await this.syncBridgeApprovals(id, bridgeId);
  }

  private async syncBridgeApprovals(id: string, bridgeId: string): Promise<void> {
    const connection = this.bridges.get(id);
    const r = this.records.get(id);
    if (!connection || connection.bridgeId !== bridgeId || !r) return;
    // Cards opened after this read began may belong to a request the snapshot predates, so only
    // cards that already existed are closed on its word.
    const startedAt = this.now();
    let requests;
    try { requests = await this.bridge.requests(bridgeId); }
    catch (error) { this.bridgeFailure(id, error); return; }
    if (requests === null) return;
    if (this.bridges.get(id) !== connection) return;
    const { open, closed } = requests;
    // A card whose request this read saw answered or withdrawn was settled somewhere else — the
    // person used the Claude app. Leaving it pending kept a question on the phone that the app had
    // already closed, and the next replay carded it again (issue #82). A request merely missing from
    // the list proves nothing: the list may not reach it, and closing on that would take a live
    // question away from the phone.
    for (const [requestId, pending] of [...connection.permissions]) {
      if (!closed.has(requestId)) continue;
      const record = this.opts.permissions.get(pending.id);
      if (record?.state === "pending" && record.createdAt >= startedAt) continue;
      connection.permissions.delete(requestId);
      this.rememberAnsweredBridge(id, requestId);
      this.opts.permissions.expire(pending.id, "cancelled"); // its decision handler writes the event
    }
    for (const req of open) this.openBridgePermission(id, connection, r, req);
  }

  /**
   * The transcript shows a call's result: the call was decided (it ran, or was refused) wherever that happened. A
   * Remote Control card still open for it closes, as when the app's answer reaches Remote Control; the desktop app does
   * not always record its answer there (a call its own policy allows, or a card answered in the app), and the phone kept
   * an approval the Mac had long settled.
   */
  private callEnded(id: string, toolUseId: string): void {
    const call = `${id}/${toolUseId}`;
    this.endedCalls.add(call);
    while (this.endedCalls.size > Sessions.ANSWERED_CAP) this.endedCalls.delete(this.endedCalls.values().next().value!);
    // A session offer answered (or never shown) within its grace is not told; one already carded closes as the Mac's.
    const waiting = this.offerWaits.get(call);
    if (waiting) { if (waiting.timer) clearTimeout(waiting.timer); this.offerWaits.delete(call); }
    const card = this.offerCards.get(call);
    if (card) { this.offerCards.delete(call); this.opts.permissions.expire(card, "cancelled"); }
    const connection = this.bridges.get(id);
    if (!connection) return;
    for (const [requestId, pending] of [...connection.permissions]) {
      if (pending.toolUseId !== toolUseId) continue;
      // The phone's own answer is on its way (the Mac may run a fast command before the POST returns): that answer closes
      // the card as decided. Only if it fails does the ended call close it.
      const sending = this.bridgeDecisions.get(pending.id)?.answer;
      if (sending) {
        void sending.catch(() => false).then(() => { if (connection.permissions.get(requestId) === pending) this.closeEndedCall(id, connection, requestId, pending); });
        continue;
      }
      this.closeEndedCall(id, connection, requestId, pending);
    }
  }

  private closeEndedCall(id: string, connection: { permissions: Map<string, BridgePending> }, requestId: string, pending: BridgePending): void {
    connection.permissions.delete(requestId);
    this.rememberAnsweredBridge(id, requestId);
    this.opts.permissions.expire(pending.id, "cancelled"); // its decision handler writes the event
  }

  /**
   * A session offer's call is open (isSessionOffer): seen in the transcript, or relayed by Remote Control. Once a grace
   * has passed with no result it is the Claude app's card waiting for the person, and the phone gets a card and a push.
   * A card-less offer ("No card was shown") returns well within the grace, and its result cancels the wait (callEnded).
   * One wait or card per call, whichever way it was seen (the transcript tail, an attach's import, Remote Control).
   */
  private awaitOffer(id: string, toolUseId: string, input: Record<string, unknown>): void {
    const call = `${id}/${toolUseId}`;
    if (this.offerWaits.has(call) || this.offerCards.has(call) || this.callHasEnded(id, toolUseId)) return;
    this.offerWaits.set(call, { timer: this.offerTimer(id, toolUseId), input, retried: false });
  }

  private offerTimer(id: string, toolUseId: string): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => this.offerGraceEnded(id, toolUseId), this.opts.offerGraceMs ?? OFFER_GRACE_MS);
    timer.unref?.();
    return timer;
  }

  /**
   * A session just opened for the phone (an attach's import, a rebase) already holds the calls the transcript wrote
   * before: an offer still open there (no result in the imported log) is the Claude app's card waiting, and takes the
   * same grace and the same one card as one seen live. Only the newest turn's calls count: a person's message after a
   * call means it is no longer what the session waits for.
   */
  private awaitOpenOffers(id: string): void {
    try {
      const log = this.log(id);
      const events = log.tail().events;
      for (let i = events.length - 1; i >= 0; i--) {
        const event = events[i]!;
        if (event.kind === "user") break;
        if (event.kind !== "assistant") continue;
        for (const tool of event.tools) {
          const input = tool.name === START_SESSION_TOOL ? toolInput(tool.input) : null;
          if (input && isSessionOffer(tool.name, input) && !log.hasResult(tool.id)) this.awaitOffer(id, tool.id, input);
        }
      }
    } catch (error) { (this.opts.log ?? console.error)(`[session offer] ${id}: ${String(error)}`); }
  }

  /** Whether any session offer of the session still waits out its grace or holds a card. */
  private hasOffers(id: string): boolean {
    const prefix = `${id}/`;
    for (const call of this.offerWaits.keys()) if (call.startsWith(prefix)) return true;
    for (const call of this.offerCards.keys()) if (call.startsWith(prefix)) return true;
    return false;
  }

  /** The session's offers end: no more grace to wait out, and a card on the phone closes (the call can no longer be answered). */
  private closeOffers(id: string, reason: string): void {
    const prefix = `${id}/`;
    this.offerProcessMissing.delete(id);
    for (const [call, wait] of [...this.offerWaits]) if (call.startsWith(prefix)) { if (wait.timer) clearTimeout(wait.timer); this.offerWaits.delete(call); }
    for (const [call, card] of [...this.offerCards]) if (call.startsWith(prefix)) { this.offerCards.delete(call); this.opts.permissions.expire(card, reason); }
  }

  /**
   * A Remote Control failure or reconnect closes the approvals that stream relayed. A session offer's card is the
   * transcript's, not the stream's: it stays, and closes only by its call's result, a confirmed exit of its process, or
   * the session's end.
   */
  private expireBridgeCards(id: string, reason: string): void {
    const offers = new Set(this.offerCards.values());
    for (const record of this.opts.permissions.pending(id)) if (!offers.has(record.id)) this.opts.permissions.expire(record.id, reason);
  }

  /**
   * The poll's check: a Claude Code process that is gone answers no offer, so its waits and cards close. One registry
   * read that misses is not proof (the registry is read afresh, and a file mid-rewrite or a process table that
   * lags reads as absent for a moment, while the transcript's cursor is already past the call, so the card would not
   * come back): the process must be missing on two polls at least OFFER_GONE_MS apart, with none that saw it between.
   */
  private expireOffersOfGoneProcess(r: SessionRecord): void {
    if (!this.hasOffers(r.id) || this.desktop?.liveProcess(r.sdkSessionId ?? r.id, 0)) { this.offerProcessMissing.delete(r.id); return; }
    const first = this.offerProcessMissing.get(r.id);
    if (first === undefined) { this.offerProcessMissing.set(r.id, this.now()); return; }
    if (this.now() - first < OFFER_GONE_MS) return;
    this.offerProcessMissing.delete(r.id);
    this.closeOffers(r.id, "aborted");
    this.clearPermissionAttention(r.id);
    this.opts.onSessions();
  }

  /**
   * The offer's grace has passed. The transcript is read to now first, so a result written meanwhile ends it here
   * whatever the watch's pace; a call still open in a live session is the app's card waiting, and the phone gets the
   * call's card by its title. The phone cannot pick for the person (the app takes the pick from its own window only):
   * the card says the session waits, its answer is refused (decideOnce), and it closes when the call's result comes.
   * A read that failed proves nothing: no card then (a card-less offer's result may sit in the unread part, and a push
   * for it would be false). It is read once more after another grace; a tail that succeeds later sees the call again.
   */
  private offerGraceEnded(id: string, toolUseId: string): void {
    const call = `${id}/${toolUseId}`;
    const waiting = this.offerWaits.get(call);
    const r = this.records.get(id);
    if (!waiting || !r || this.shuttingDown) { this.offerWaits.delete(call); return; }
    let read = true;
    try { this.tailBridge(r); } catch (error) { read = false; (this.opts.log ?? console.error)(`[desktop tail] ${id}: ${String(error)}`); }
    // A tail that returned its cursor without reading (no transcript source, or the restart seed still in progress)
    // proves nothing either: the call's result may sit in the part it has not read.
    if (read && this.desktop?.tailUnread(r.sdkSessionId ?? id)) read = false;
    // callEnded took the wait away if the result was in what was read.
    if (this.offerWaits.get(call) !== waiting) return;
    if (this.callHasEnded(id, toolUseId) || this.offerCards.has(call)) { this.offerWaits.delete(call); return; }
    if (!read) {
      // Read once more after another grace; if that fails too, the wait rests until a tail succeeds (tailBridge) and
      // is then asked afresh. A call the log never shows again would otherwise be lost.
      if (waiting.retried) waiting.timer = null;
      else { waiting.retried = true; waiting.timer = this.offerTimer(id, toolUseId); }
      return;
    }
    this.offerWaits.delete(call);
    // A call of a CLI that is gone waits for nobody: an offer left open by a crash is not news.
    if (!this.desktop?.liveProcess(r.sdkSessionId ?? id)) return;
    const summary = summarize(START_SESSION_TOOL, waiting.input, r.cwd);
    let opened: ReturnType<PermissionQueue["request"]>;
    try { opened = this.opts.permissions.request({ session: id, tool: START_SESSION_TOOL, title: "", summary, input: waiting.input }); }
    catch (error) { (this.opts.log ?? console.error)(`[session offer] ${id}: ${String(error)}`); return; }
    const { record, decision } = opened;
    this.offerCards.set(call, record.id);
    this.append(id, { kind: "permission", id: record.id, tool: record.tool, title: "", summary, input: permissionDetail(record.tool, waiting.input, r.cwd), canAlways: false, requestKind: "tool" });
    this.setState(r, "waiting");
    this.opts.onSessions();
    // Never rejects: it runs after the card closes, which may be the very step that removed this record (a launch child
    // merged into its create's row, a fold), and nothing awaits it. Its record gone, there is no log to write the end to.
    void decision.then(answer => {
      if (this.offerCards.get(call) === record.id) this.offerCards.delete(call);
      if (this.shuttingDown || this.records.get(id) !== r) return;
      this.append(id, { kind: "permission_decided", id: record.id, decision: answer.decision, ...(answer.reason ? { reason: answer.reason } : {}) });
      this.clearPermissionAttention(id);
      this.opts.onSessions();
    }).catch(error => (this.opts.log ?? console.error)(`[session offer] ${id}: ${String(error)}`));
  }

  /** Whether the call's result has been seen: in this run, or anywhere in the session's log (a request replayed after a restart). */
  private callHasEnded(id: string, toolUseId: string): boolean {
    if (this.endedCalls.has(`${id}/${toolUseId}`)) return true;
    try { return this.log(id).hasResult(toolUseId); } catch { return false; }
  }

  /**
   * Remember a bridge requestId as answered, so a replay that still lists it (the server records
   * the control_response after we do, or never records an answer made in the desktop app) skips it
   * instead of reviving an answered card. Bounded to the most recent ANSWERED_CAP entries; a
   * requestId is never reused, so an entry needs no other expiry.
   */
  private rememberAnsweredBridge(id: string, requestId: string): void {
    this.answeredBridge.set(`${id}/${requestId}`, this.now());
    while (this.answeredBridge.size > Sessions.ANSWERED_CAP) this.answeredBridge.delete(this.answeredBridge.keys().next().value!);
  }

  private wasAnsweredBridge(id: string, requestId: string): boolean {
    return this.answeredBridge.has(`${id}/${requestId}`);
  }

  /** Remember a phone message id so later resend checks hit memory instead of the log. Bounded. */
  private rememberClientMsgId(id: string, clientMsgId: string): void {
    let set = this.seenIds.get(id);
    if (!set) { set = new Set(); this.seenIds.set(id, set); }
    set.add(clientMsgId);
    while (set.size > Sessions.SEEN_INDEX_CAP) set.delete(set.values().next().value!);
  }

  private seen(id: string, clientMsgId: string): boolean {
    // Warm index (this process appended every user event in it): absence means absent, no scan.
    if (this.seenIds.get(id)?.has(clientMsgId)) return true;
    if (this.seenIds.has(id)) return false;
    // Cold index (after a restart): scan from the end, where a resend's original is, and warm
    // the index with the ids the scan passes over.
    const log = this.log(id);
    const collected: string[] = [];
    let before = log.lastSeq + 1;
    for (let pages = 0; pages < 8 && before > 1; pages++) {
      const page = log.before(before);
      for (const e of page.events) {
        if (e.kind !== "user" || !e.clientMsgId) continue;
        if (collected.length < Sessions.SEEN_INDEX_CAP) collected.push(e.clientMsgId);
        if (e.clientMsgId === clientMsgId) { this.rememberClientMsgId(id, clientMsgId); return true; }
      }
      if (!page.hasOlder || !page.events.length) break;
      before = page.events[0]!.seq;
    }
    this.seenIds.set(id, new Set(collected));
    return false;
  }

  decide(id: string, permId: string, decision: "allow" | "allow_always" | "deny", message?: string, answers?: Record<string, string>, reqId?: string): boolean | Promise<boolean> {
    // The CLI request id survives host/card recreation. Neither a new phone reqId nor a
    // new local permission id may repeat a write whose first outcome remains unknown.
    const localKey = `decide:${id}:${permId}`;
    if (this.receipts.status(localKey) === "completed") return reqId !== undefined;
    const { key } = this.decisionKey(id, permId);
    if (this.receipts.status(key) === "completed") {
      this.opts.permissions.expire(permId, "cancelled");
      return reqId !== undefined;
    }
    if (this.receipts.status(key) === "pending") {
      const pending = this.joinDecision(permId, decision);
      if (pending) return pending;
      throw new OutcomeUnknownError();
    }
    const result = this.decideOnce(id, permId, decision, message, answers, key);
    return result;
  }

  /** The outcome of an answer on its way, for another one to the same request: the same decision shares it; a different
   * one did not happen (false, "already handled") once that lands, and fails as it fails. */
  private joinDecision(permId: string, decision: string): Promise<boolean> | undefined {
    const sending = this.bridgeDecisions.get(permId);
    if (!sending) return undefined;
    return sending.decision === decision ? sending.answer : sending.answer.then(() => false);
  }

  /** The receipt one answer is kept under: a Remote Control request's own id, or the local record's. */
  private decisionKey(id: string, permId: string): { key: string; bridged: boolean } {
    const connection = this.bridges.get(id);
    const request = connection && [...connection.permissions].find(([, value]) => value.id === permId);
    return request ? { key: JSON.stringify(["decide_bridge", id, connection!.bridgeId, request[0]]), bridged: true } : { key: `decide:${id}:${permId}`, bridged: false };
  }

  private decideOnce(id: string, permId: string, decision: "allow" | "allow_always" | "deny", message: string | undefined, answers: Record<string, string> | undefined, key: string): boolean | Promise<boolean> {
    if (decision !== "allow" && decision !== "allow_always" && decision !== "deny") throw new Error("invalid decision");
    // A session offer's card waits for the person's pick in the Claude app, which takes it from its own window only
    // (offerGraceEnded): the phone's answer is refused, and the card stays until the call's result closes it.
    if (this.opts.permissions.get(permId)?.state === "pending" && [...this.offerCards.values()].includes(permId)) throw new Error(OFFER_AT_COMPUTER);
    if (decision === "allow_always" && !this.permissionRules.get(permId)?.length) throw new Error("이 요청에는 안전한 세션 허용 규칙이 없습니다");
    const connection = this.bridges.get(id);
    const pending = connection && [...connection.permissions].find(([, value]) => value.id === permId);
    if (connection && pending) {
      const sending = this.joinDecision(permId, decision);
      if (sending) return sending;
      const answer = this.decideBridge(id, permId, decision, pending[0], pending[1], key, message, answers)
        .then(ok => {
          if (ok) { this.receipts.complete(key); this.receipts.complete(`decide:${id}:${permId}`, id); this.clearPermissionAttention(id); }
          else this.receipts.abandon(key);
          return ok;
        })
        .finally(() => this.bridgeDecisions.delete(permId));
      this.bridgeDecisions.set(permId, { decision, answer });
      return answer;
    }
    const p = this.opts.permissions.get(permId);
    // The Mac answered this approval first: say so, rather than "already handled" (the phone words the code).
    if (p?.session === id && p.state === "expired" && p.reason === APPROVAL_LOCAL_REASON) throw new CodedError("desktop_approval_local", APPROVAL_LOCAL);
    if (!p || p.session !== id || p.state !== "pending") return false;
    // A hold whose hook stopped polling for the freshness window is the Mac's: the hook may already have
    // opened the dialog, so the phone's answer is refused and its card closes as the Mac's.
    const held = this.approvals.active(p.session).find(ask => ask.recordId === permId);
    if (held && this.approvals.fenced(held.askId)) { this.settleAtMac(held.askId); throw new CodedError("desktop_approval_local", APPROVAL_LOCAL); }
    // A plan the Claude app asked the mod to hold is the app's to carry out: the engine leaves plan mode when the hook
    // allows it. This host runs no writer for that session, so there is no mode of its own to change.
    if (p.tool === "ExitPlanMode" && decision !== "deny" && !held) return this.implementPlan(id, permId).then(ok => { if (ok) this.receipts.complete(key, id); return ok; });
    if (p.tool === "AskUserQuestion" && decision !== "deny") {
      const questions = questionInputs(object(p.input) ?? {});
      if (!answers || !questions.length || questions.some(q => typeof answers[q.question] !== "string" || !answers[q.question]!.trim())) throw new Error("Answer every question before submitting.");
      if (Object.values(answers).some(value => typeof value !== "string")) throw new Error("Invalid question answers.");
    }
    const decided = this.opts.permissions.decide(permId, decision, message, answers) !== null;
    if (decided) { this.receipts.complete(key, id); this.clearPermissionAttention(id); }
    return decided;
  }

  private planDecisions = new Map<string, Promise<boolean>>();

  private implementPlan(id: string, permId: string): Promise<boolean> {
    const pending = this.planDecisions.get(permId);
    if (pending) return pending;
    const change = this.inSessionLane(id, async turn => {
      if (this.opts.permissions.get(permId)?.state !== "pending") return false;
      const r = this.records.get(id)!;
      const previousMode = r.permissionMode ?? "auto";
      const previousPrePlanMode = r.prePlanMode;
      await this.changeMode(id, r.prePlanMode === "bypassPermissions" || r.permissionMode === "bypassPermissions" ? "bypassPermissions" : "acceptEdits", turn);
      turn.check();
      let approved = false;
      try {
        approved = this.opts.permissions.decide(permId, "allow") !== null;
        if (approved) this.clearPermissionAttention(id);
        return approved;
      } finally {
        if (!approved) {
          // Cancellation/expiry or a failed durable decision can win during the SDK request.
          // Roll back in this lane before a later user mode change runs.
          await this.changeMode(id, previousMode, turn);
          turn.check();
          if (previousPrePlanMode === undefined) delete r.prePlanMode;
          else r.prePlanMode = previousPrePlanMode;
          this.save();
        }
      }
    });
    this.planDecisions.set(permId, change);
    void change.finally(() => this.planDecisions.delete(permId)).catch(() => {});
    return change;
  }

  /** The control_response the Remote Control side accepts for a permission answer (bridge-client.ts post). */
  private bridgeDecisionPayload(requestId: string, pending: { input: Record<string, unknown>; toolUseId: string }, decision: "allow" | "deny", message?: string, updatedInput: Record<string, unknown> = pending.input, rules?: ReturnType<typeof sessionPermissionRules>): Record<string, unknown> {
    return { type: "control_response", uuid: randomUUID(), response: { subtype: "success", request_id: requestId, response: { behavior: decision, updatedInput, toolUseID: pending.toolUseId, ...(rules?.length ? { updatedPermissions: rules } : {}), ...(message ? { message } : {}) } } };
  }

  private async decideBridge(id: string, permId: string, decision: "allow" | "allow_always" | "deny", requestId: string, pending: BridgePending, receiptKey: string, message?: string, answers?: Record<string, string>): Promise<boolean> {
    const connection = this.bridges.get(id);
    if (!connection || connection.failed || this.opts.permissions.get(permId)?.state !== "pending") return false;
    if (decision === "allow_always" && !pending.rules.length) throw new Error("이 요청에는 안전한 세션 허용 규칙이 없습니다");
    // The phone answers AskUserQuestion the way the host path does: every question filled in, and
    // the answers merged into the tool input the Remote Control side is told to run (#82).
    const record = this.opts.permissions.get(permId);
    let questions: Question[] | null = null;
    if (record?.tool === "AskUserQuestion" && decision !== "deny") {
      try { questions = questionInputs(object(record.input) ?? {}); } catch { questions = null; }
      if (questions) {
        if (!answers || !questions.length || questions.some(q => typeof answers[q.question] !== "string" || !answers[q.question]!.trim())) throw new Error("Answer every question before submitting.");
        if (Object.values(answers).some(value => typeof value !== "string")) throw new Error("Invalid question answers.");
      }
    }
    const updatedInput = answers ? { ...pending.input, answers } : pending.input;
    // A plan card's "keep planning" sends the person's feedback as the denial, as the host path does.
    const denial = message || "The user denied this from their phone.";
    this.receipts.begin(receiptKey, id);
    try {
      await this.bridge.post(connection.bridgeId, this.bridgeDecisionPayload(requestId, pending, decision === "deny" ? "deny" : "allow", decision === "deny" ? denial : undefined, updatedInput, decision === "allow_always" ? pending.rules : undefined));
    } catch (error) {
      this.bridgeFailure(id, error);
      if (bridgeWriteUnknown(error)) throw new OutcomeUnknownError();
      this.receipts.abandon(receiptKey);
      throw error;
    }
    connection.permissions.delete(requestId);
    this.rememberAnsweredBridge(id, requestId);
    return this.opts.permissions.decide(permId, decision, undefined, answers) !== null;
  }

  /**
   * A new message from the phone supersedes waiting Mac approvals, as host sessions do
   * (parity doc phase 1: "승인 대기 중에 새 메시지 → 대기 승인 거부"). Each open request gets
   * the deny control_response the Remote Control side accepts, and the local record resolves
   * denied the same way the host path's denySession resolves it.
   */
  private supersedeBridge(id: string, connection: { bridgeId: string; abort: AbortController; failed: boolean; permissions: Map<string, BridgePending> }): void {
    const reason = "superseded by a new message from the user";
    for (const [requestId, pending] of [...connection.permissions]) {
      connection.permissions.delete(requestId);
      this.rememberAnsweredBridge(id, requestId);
      void this.bridge.post(connection.bridgeId, this.bridgeDecisionPayload(requestId, pending, "deny", "The user superseded this with a new message."))
        .catch(error => this.bridgeFailure(id, error));
      this.opts.permissions.decide(pending.id, "deny", reason);
    }
    this.clearPermissionAttention(id);
    // The message that superseded the prompts was queued (and its drain refused) while they stood: now they are denied
    // nothing holds it back, and the next poll need not be waited for.
    if (this.sendQueue.items(id).length) void this.drainQueue(id);
  }

  /** `pressedAt`: when the host received the Stop (the mod stops only a turn that started no later: modAbort). */
  async interrupt(id: string, pressedAt = this.now()): Promise<void> {
    this.refuseWhileLaunching(id);
    const desktopId = this.records.get(id)?.sdkSessionId ?? id;
    // A Claude app session whose mod answers is stopped by the mod's `$.turn.abort`, with Remote Control on
    // or off. A Stop through the bridge (or the app's own button) leaves a Stop standing in the session, and
    // the engine then drops every mod submit until someone types in the app: five phone messages in a row
    // never ran after one (experiment 1, 2026-12-07). The bridge stays only for a session with no mod. A mod
    // that does not take the stop or fails it is never followed by the bridge's: no second stop on another
    // path (the 30 s hand-off was removed on 2026-11-28 for attaching twice to one conversation).
    // A mod whose inbox run is busy still reads for a Stop (`present`).
    if ((this.rcAppSession(id, desktopId) || this.appModSession(id, desktopId)) && this.modInbox.present(desktopId, this.now())) {
      const stopped = await this.modAbort(desktopId, pressedAt);
      if (stopped === "failed") throw new Error(APP_STOP);
      // No turn was running: nothing stopped, so no notice says so.
      if (stopped === "stopped" && (this.records.has(id) || this.bridges.has(id))) this.append(id, { kind: "notice", code: "interrupted" });
      return;
    }
    const bridgeId = this.desktop?.liveProcess(desktopId)?.bridgeSessionId;
    if (!this.bridges.has(id) && bridgeId) { this.recordLog(id); this.ensureBridge(id, bridgeId); }
    const connection = this.bridges.get(id);
    if (connection) {
      if (connection.failed) throw new DesktopBlockedError();
      try { await this.bridge.interrupt(connection.bridgeId); }
      catch (error) { this.bridgeFailure(id, error); throw error; }
      this.append(id, { kind: "notice", code: "interrupted" });
      return;
    }
    const live = this.live.get(id);
    if (!live) {
      // The app runs this turn and no channel here can stop it: say so rather than report a stop.
      // That includes a Claude app session the host holds no record of, and one whose Remote Control
      // stream is not open here: both read "stopped" when nothing was stopped (RC off, 2026-11).
      const r = this.records.get(id);
      const appRun = !r || r.desktopBridge || this.canTailHandoff(r) ? this.desktop?.liveProcess(r?.sdkSessionId ?? id) : undefined;
      if (appRun && appRun.status !== "idle") throw new Error(APP_STOP);
      return;
    }
    // Open requests resolve as expired; their canUseTool continuation writes the event.
    this.opts.permissions.expireSession(id, "aborted");
    const r = this.records.get(id);
    // Only a running turn can be stopped; a flag set while idle would swallow the next real result.
    if (!r || (r.state !== "running" && r.state !== "waiting")) return;
    live.interrupted = true;
    live.input.close();
    const handoff = this.handingOff.get(id);
    if (handoff) handoff.messages = [];
    await live.ready;
    try { if (this.live.get(id) === live) await this.interruptQuery(id, live); }
    finally {
      // A result may have retired this query and another send may already have started one.
      // A late interrupt completion owns only its original query, never the replacement.
      if (this.live.get(id) === live) {
        this.stop(id, live);
        this.setState(r, "idle");
      }
    }
    this.append(id, { kind: "notice", code: "interrupted" });
  }

  /**
   * The CLI's answer to an interrupt, logged, never cut short. Stop waits for the CLI itself: dropping
   * the query before the CLI has exited lets the next send start a second writer on the same
   * transcript. A CLI that has not answered after STOP_SLOW_MS is named in the log (still waiting), so
   * a Stop that hangs is visible; a refusal is logged and still reaches the caller (#162).
   */
  private async interruptQuery(id: string, live: Live): Promise<void> {
    const log = this.opts.log ?? console.error;
    const label = `[session ${id.slice(0, 8)}]`;
    const startedAt = this.now();
    log(`${label} stop: asking the CLI to interrupt`);
    const slow = setTimeout(() => log(`${label} stop: the CLI has not answered the interrupt after ${STOP_SLOW_MS} ms; still waiting for it`), STOP_SLOW_MS);
    slow.unref?.();
    try {
      await live.query.interrupt();
      log(`${label} stop: interrupted after ${this.now() - startedAt} ms`);
    } catch (error) {
      log(`${label} stop: the CLI refused the interrupt (${error instanceof Error ? error.message : String(error)}); closing it`);
      throw error;
    } finally { clearTimeout(slow); }
  }

  private sessionLanes = new Map<string, Promise<void>>();

  /** One FIFO per session. Only running time counts toward an item's single deadline.
   * Expiry releases the lane and invalidates the token, even if upstream never answers, and the
   * caller hears "not confirmed" unless `answerAtExpiry` is false (it then gets the work's own
   * outcome). Either way the work goes on: a message already handed on still records its receipt
   * and log entry, so only the token's pre-send checks stop one that was not. */
  private inSessionLane<T>(id: string, work: (token: LaneToken) => T | Promise<T>, answerAtExpiry = true): Promise<T> {
    const previous = this.sessionLanes.get(id);
    const result = Promise.withResolvers<T>();
    const released = Promise.withResolvers<void>();
    const tail = released.promise.then(() => {
      if (this.sessionLanes.get(id) === tail) this.sessionLanes.delete(id);
    });
    this.sessionLanes.set(id, tail);
    const start = async (): Promise<void> => {
      let current = true;
      // The deadline runs on a real timer, so the time left is read on the real clock too.
      const startedAt = performance.now();
      const deadlineMs = this.opts.laneItemMs ?? LANE_ITEM_MS;
      const token: LaneToken = { check: () => {
        if (!current || this.shuttingDown) throw new OutcomeUnknownError();
      }, remaining: () => deadlineMs - (performance.now() - startedAt) };
      const timer = setTimeout(() => {
        current = false;
        released.resolve();
        if (answerAtExpiry) result.reject(new OutcomeUnknownError());
      }, deadlineMs);
      try {
        token.check();
        result.resolve(await work(token));
      } catch (error) { result.reject(error); }
      finally { current = false; clearTimeout(timer); released.resolve(); }
    };
    // Register before starting, and start synchronously when idle: frames in one read keep order.
    if (previous) void previous.then(start);
    else void start();
    return result.promise;
  }

  setMode(id: string, mode: PermissionMode, reqId: string = randomUUID()): Promise<SettingsResult> {
    if (!this.has(id)) return Promise.reject(new Error("no such session"));
    try { this.refuseWhileLaunching(id); } catch (error) { return Promise.reject(error); }
    return this.settings.run(id, reqId, JSON.stringify(["mode", mode]), "permissionMode", () => this.inSessionLane(id, async turn => {
      // The phone's own choice now outranks the mode a handoff still meant to put on the app.
      const record = this.records.get(id);
      if (record?.appModeToApply && !this.appModeApplying.has(id)) { delete record.appModeToApply; this.save(); }
      const unconfirmed = await this.changeMode(id, mode, turn);
      turn.check();
      return unconfirmed ?? { status: "applied", permissionMode: mode };
    }), result => { if (!this.shuttingDown) this.append(id, { kind: "settings", reqId, ...result }); });
  }

  /** Import the desktop log before controlling it, but never start or restart its worker. */
  private settingsBridge(id: string, allowAppSettings = false): string | null {
    if (this.shuttingDown) throw new OutcomeUnknownError();
    // Adoption waits for the SDK's accepted turns to finish (pollDesktop). A settings
    // change cannot rebase its log out from under that still-active transcript writer.
    if (this.live.has(id) || this.handingOff.has(id)) return null;
    const r = this.records.get(id);
    const desktopId = r?.sdkSessionId ?? id;
    const bridgeId = r?.environmentBridgeId ?? this.desktop?.liveProcess(desktopId)?.bridgeSessionId;
    if (bridgeId) {
      this.recordLog(id);
      if (r && !r.desktopBridge) this.rebaseDesktop(r);
      this.ensureBridge(id, bridgeId);
      return bridgeId;
    }
    if ((r?.desktopBridge || this.desktop?.isOpen(desktopId)) && !(allowAppSettings && this.desktopSettings?.appSessionIdFor(desktopId))) throw new SettingsBlockedError();
    return null;
  }

  /**
   * Changes the session's permission mode. Resolves to nothing once it applied, or to the answer for a change the
   * Claude app session's mod read back as not in force (see below).
   */
  private async changeMode(id: string, mode: PermissionMode, turn: LaneToken): Promise<SettingsResult | undefined> {
    if (!PERMISSION_MODES.includes(mode)) throw new Error("invalid permission mode");
    const bridgeId = this.settingsBridge(id);
    const r = this.records.get(id) ?? this.continueDesktop(id, "");
    if (bridgeId) {
      const desktopId = r.sdkSessionId ?? id;
      turn.check();
      await this.bridge.control(bridgeId, randomUUID(), { subtype: "set_permission_mode", mode });
      // Reports numbered past this came after the bridge answered.
      const mark = this.modInbox.modeMark();
      turn.check();
      // The bridge's answer is no proof: it answered for a change the app never made (experiment 1b, s5). A Claude app
      // session's mod reports the mode its engine holds with each inbox read, so the change counts only once a read after
      // the bridge's answer names it. None does in the window (the mod's reads carried no mode, or the lane left too
      // little time): `unknown`, naming the mode last read, never `applied` on silence (red team 2026-12-08). A mod that
      // has not reported a mode within MOD_MODE_RECENT_MS (none, or one that predates the report): the bridge's answer stands.
      if (this.modInbox.reportsMode(desktopId, this.now())) {
        // Never past the lane's own deadline: the answer comes from this lane, so it must come before the lane ends.
        const window = this.opts.modeReadbackMs ?? MODE_READBACK_MS;
        const wait = Math.max(0, Math.min(window, turn.remaining() - MODE_READBACK_MARGIN_MS));
        const seen = await this.modInbox.readMode(desktopId, mark, mode, wait);
        turn.check();
        if (seen !== mode) {
          (this.opts.log ?? console.error)(`[settings] mode ${mode} not read back for ${desktopId.slice(0, 8)}: ${seen ?? "no report"}`);
          const last = seen ?? this.modInbox.lastMode(desktopId);
          const inForce = last !== undefined && PERMISSION_MODES.includes(last as PermissionMode) ? last as PermissionMode : undefined;
          // A mode the mod read after the change is the session's: the list shows it, not the one confirmed before. One
          // read before it only names the last mode known; the list is left as it was.
          if (seen !== undefined && inForce && inForce !== r.confirmedSettings?.permissionMode) this.recordMode(r, inForce);
          return { status: "unknown", ...(inForce ? { permissionMode: inForce } : {}) };
        }
      }
      this.recordMode(r, mode);
      return;
    }
    const live = this.live.get(id);
    if (!live && mode === "bypassPermissions" && !(r.bypassAllowed ?? r.permissionMode === "bypassPermissions")) throw new Error("bypass_not_launched");
    if (live) {
      await live.ready;
      turn.check();
      if (this.live.get(id) !== live) throw new Error("The session stopped before its mode changed. Try again.");
      await live.query.setPermissionMode(mode);
      turn.check();
    }
    this.recordMode(r, mode);
  }

  private recordMode(r: SessionRecord, mode: PermissionMode): void {
    if (mode === "plan" && r.permissionMode !== "plan") r.prePlanMode = r.permissionMode ?? "auto";
    if (mode !== "plan") delete r.prePlanMode;
    r.bypassAllowed ??= r.permissionMode === "bypassPermissions";
    r.permissionMode = mode;
    r.confirmedSettings = { ...r.confirmedSettings, permissionMode: mode };
    r.modeConfirmedAt = this.now();
    this.save();
    this.append(r.id, { kind: "mode", mode });
    this.opts.onSessions();
  }

  setModel(id: string, model: string, effort: Effort | null, reqId: string = randomUUID()): Promise<SettingsResult> {
    if (!this.has(id)) return Promise.reject(new Error("no such session"));
    try { this.refuseWhileLaunching(id); } catch (error) { return Promise.reject(error); }
    if (typeof model !== "string" || !model.trim() || model.length > 300 || /[@\s]/.test(model)) return Promise.reject(new Error("Invalid model"));
    if (effort !== null && !["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].includes(effort)) return Promise.reject(new Error("Invalid effort"));
    return this.settings.run(id, reqId, JSON.stringify(["model", model, effort]), "model", () => this.inSessionLane(id, turn => this.changeModel(id, model, effort, turn)),
      result => { if (!this.shuttingDown) this.append(id, { kind: "settings", reqId, ...result }); });
  }

  private async changeModel(id: string, model: string, effort: Effort | null, turn: LaneToken): Promise<SettingsResult> {
    const bridgeId = this.settingsBridge(id, true);
    const m = modelArg(model, effort);
    if (bridgeId) {
      const r = this.records.get(id)!;
      turn.check();
      await this.bridge.control(bridgeId, randomUUID(), { subtype: "set_model", model: m.model });
      turn.check();
      if (r.model !== model) r.contextWindow = null;
      r.model = model;
      r.confirmedSettings = { ...r.confirmedSettings, model };
      this.save();
      this.opts.onSessions();
      // Claude's effort is a distinct CLI setting, never a thinking-token budget. Routed
      // models carry it ONLY in modelArg, so there cannot be a second conflicting setting.
      if (isClaudeModel(model)) {
        try {
          turn.check();
          await this.bridge.control(bridgeId, randomUUID(), { subtype: "apply_flag_settings", settings: { effortLevel: effort } });
        }
        catch (error) {
          if (error instanceof OutcomeUnknownError) throw error;
          turn.check();
          if (r.sdkSessionId) this.queueAppChoice(id, r.sdkSessionId, model, r.effort);
          return { status: "partial", model, errors: { effort: error instanceof Error ? error.message : String(error) } };
        }
      }
      turn.check();
      r.effort = effort;
      r.confirmedSettings = { ...r.confirmedSettings, effort };
      this.save();
      if (r.sdkSessionId) this.queueAppChoice(id, r.sdkSessionId, model, effort);
      this.opts.onSessions();
      return { status: "applied", model, effort };
    }
    if (isClaudeModel(model) && effort !== null && m.effort === undefined) throw new Error("이 SDK 경로에서는 해당 Claude 추론 강도를 지원하지 않습니다");
    if (!this.records.has(id) && this.desktop?.has(id)) {
      if (this.desktopSettings?.appSessionIdFor(id)) {
        // A settings-only import keeps the phone's choice and failure notices across restarts.
        const record = this.continueDesktop(id, "", true, true);
        record.model = model; record.effort = effort;
        record.confirmedSettings = { ...record.confirmedSettings, model, effort };
        this.save();
        this.queueAppChoice(id, id, model, effort);
      } else this.desktopModels.set(id, { model, effort });
      this.opts.onSessions();
      return { status: "applied", model, effort };
    }
    const r = this.records.get(id);
    if (!r) throw new Error("no such session");
    const changedModel = r.model !== model;
    const changedEffort = r.effort !== effort;
    const live = this.live.get(id);
    const needsRestart = !!live && isClaudeModel(model) && (changedModel || changedEffort || live.restartAfterTurn);
    if (needsRestart && !live.restartAfterTurn) {
      r.confirmedSettings = { ...r.confirmedSettings, model: r.model, effort: r.effort };
    }
    if (live && !needsRestart && (changedModel || changedEffort && !isClaudeModel(model))) {
      await live.ready;
      turn.check();
      if (this.live.get(id) !== live) throw new Error("The session stopped before its model changed. Try again.");
      await live.query.setModel(m.model);
      turn.check();
    }
    if (changedModel) r.contextWindow = null;
    r.model = model;
    r.effort = effort;
    this.save();
    if (live && needsRestart) live.restartAfterTurn = true;
    else {
      if (live) live.restartAfterTurn = false;
      r.confirmedSettings = { ...r.confirmedSettings, model, effort };
    }
    this.save();
    if (!needsRestart && r.sdkSessionId) this.queueAppChoice(id, r.sdkSessionId, model, effort);
    if (live?.restartAfterTurn && (r.state === "idle" || r.state === "error")) this.restartSettings(r, live);
    const effective = this.effectiveSettings(r);
    if (!effective.pendingSettings) this.append(id, { kind: "notice", code: "model_changed", text: effort ? `${model} · ${effort}` : model });
    this.opts.onSessions();
    return effective.pendingSettings
      ? { status: "partial", model: effective.model, effort: effective.effort, pending: effective.pendingSettings }
      : { status: "applied", model, effort };
  }

  private markTranscriptEnd(r: SessionRecord): void {
    if (!r.sdkSessionId || !this.desktop) return;
    const end = this.desktop.transcriptEnd(r.sdkSessionId);
    if (end !== undefined && r.transcriptOffset !== end) { r.transcriptOffset = end; this.save(); }
  }

  stop(id: string, expected?: Live): void {
    const live = this.live.get(id);
    if (!live || (expected && live !== expected)) return;
    const r = this.records.get(id);
    const follow = r && !r.desktopBridge && !r.environmentBridgeId && r.desktopHandoff === "attempted";
    if (follow) this.closing.set(id, live);
    this.live.delete(id);
    if (!this.shuttingDown) this.invalidateActivity(id);
    live.input.close();
    live.abort.abort();
    try { live.query?.close(); } catch { /* already ended */ }
    const finished = () => {
      if (this.closing.get(id) !== live) return;
      if (!this.shuttingDown) this.markTranscriptEnd(r!);
      this.closing.delete(id);
    };
    if (follow && live.query?.processExited) void live.query.processExited.then(finished).catch(error => {
      (this.opts.log ?? console.error)(`[desktop tail] ${id}: writer exit failed: ${String(error)}`);
    });
    else if (follow) finished();
  }

  shutdown(): void {
    this.shuttingDown = true;
    this.flushCursors();
    this.modInbox.close();
    this.launchOffers.close();
    for (const waiter of [...this.launchWaiters.values()]) waiter();
    this.settingsJobs.close();
    for (const timer of this.adoptionTimers.values()) clearTimeout(timer);
    this.adoptionTimers.clear();
    for (const { timer } of this.offerWaits.values()) if (timer) clearTimeout(timer);
    this.offerWaits.clear();
    for (const timer of this.launchTimers.values()) clearTimeout(timer);
    this.launchTimers.clear();
    this.closeQueueWatch();
    for (const id of this.transcriptWatches.keys()) this.unwatchDesktop(id);
    this.bridgeRunning.clear();
    this.bridge.closeControls();
    for (const id of Array.from(this.live.keys())) this.stop(id);
    for (const id of this.bridges.keys()) this.closeBridge(id);
    for (const log of this.logs.values()) log.close();
    this.desktop?.close();
  }

  // ---- the query ----------------------------------------------------------------------------

  private start(r: SessionRecord): Live {
    // Never an SDK writer for a conversation the app session moved on from (a /clear typed in the Code tab), as the
    // app's records say now: the sidebar's cache may predate the /clear (appMovedOnNow).
    if (this.appMovedOn(r, true)) throw new DesktopBlockedError();
    if (r.sdkSessionId && this.desktop?.isOpen(r.sdkSessionId)) {
      if (!this.handedOff(r.id)) throw new DesktopBlockedError();
      if (this.appWorking(r.sdkSessionId)) throw new DesktopBusyError();
    }
    this.invalidateActivity(r.id);
    const abort = new AbortController();
    const input = new Inbox();
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    delete env.ANTHROPIC_BASE_URL;
    delete env.CLAUDECODE;
    const m = modelArg(r.model, r.effort);
    const options: Record<string, unknown> = {
      cwd: r.cwd,
      ...(!r.sdkSessionId ? { title: r.title } : {}),
      model: m.model,
      ...(m.effort ? { effort: m.effort } : {}),
      includePartialMessages: true,
      hooks: { Stop: [{ hooks: [async (input: Record<string, unknown>) => {
        if (this.shuttingDown || this.live.get(r.id) !== live || input.agent_id || !Array.isArray(input.background_tasks) && !Array.isArray(input.session_crons)) return {};
        const activity = this.taskState(r.id).activity;
        activity.inventory(input, this.now());
        this.append(r.id, { kind: "background", tasks: [...activity.active, ...activity.history], known: activity.known });
        if (live.restartAfterTurn && this.sdkIdle(r, live)) this.restartSettings(r, live);
        return {};
      }] }] },
      settingSources: ["user", "project", "local"],
      permissionMode: r.permissionMode ?? "auto",
      ...((r.bypassAllowed ?? r.permissionMode === "bypassPermissions") ? { allowDangerouslySkipPermissions: true } : {}),
      abortController: abort,
      env,
      canUseTool: this.canUseTool(r.id),
      stderr: (line: string) => { if (!line.includes("unrecognized_model")) process.stderr.write(`[session ${r.id.slice(0, 8)}] ${line}`); },
      // A side chat's first turn forks its parent's conversation: the parent's transcript is read, never written.
      ...(r.sdkSessionId ? { resume: r.sdkSessionId } : r.sideChat ? { resume: r.sideChat.from, forkSession: true } : {}),
      ...(this.opts.claudePath ? { pathToClaudeCodeExecutable: this.opts.claudePath } : {}),
    };
    const live: Live = { query: null as unknown as SdkQuery, ready: Promise.resolve(), input, abort, buffer: null, flushTimer: null, current: null, subs: new Map(), ended: new Map(), turnStart: this.now(), restartAfterTurn: false, retried: false, interrupted: false, pendingMessages: [], started: false };
    this.live.set(r.id, live);
    const resume = r.sdkSessionId;
    live.ready = this.opts.router.status().then((s) => {
      // The router's own word on where its proxy and CA are wins over whatever this process inherited.
      Object.assign(env, s.proxyEnv);
    }).finally(() => {
      if (this.live.get(r.id) !== live) return;
      // The check above was made before the router's status: a /clear typed in the Code tab meanwhile moved the app
      // session on, and `resume` names the conversation it cleared (red team 2026-12-08, round 3). Read afresh now,
      // right before the SDK writes anything.
      if (r.sdkSessionId !== resume || this.appMovedOn(r, true)) { this.abandonStart(r, live); return; }
      live.started = true;
      live.query = this.opts.queryFn({ prompt: input, options });
      void this.consume(r, live);
    });
    return live;
  }

  /**
   * A start() whose app session moved on while it waited for the router: no SDK query is made. What it accepted goes
   * back to the send queue (requeueTransferred, as after a handoff), where it waits for the record to follow the app
   * session (desktop_waiting) and then goes to the new conversation. Never throws: it runs in a promise callback.
   */
  private abandonStart(r: SessionRecord, live: Live): void {
    try {
      this.live.delete(r.id);
      this.invalidateActivity(r.id);
      live.input.close();
      const failures: string[] = [];
      for (const message of live.pendingMessages) {
        try { this.requeueTransferred(r, message); }
        catch (error) {
          const text = error instanceof Error ? error.message : String(error);
          (this.opts.log ?? console.error)(`[session ${r.id.slice(0, 8)}] input queued for a cleared conversation refused: ${text}`);
          this.append(r.id, { kind: "result", ok: false, error: text, ms: 0, turns: 0 });
          failures.push(text);
        }
      }
      if (r.state === "running" || r.state === "waiting") {
        if (failures.length && failures.length === live.pendingMessages.length) this.setState(r, "error", failures.at(-1));
        else this.setState(r, "idle");
      }
      // The record follows the app session now, not at the next poll: the queue waits on that move.
      this.followAppMovesSafely();
      this.opts.onSessions();
    } catch (error) {
      (this.opts.log ?? console.error)(`[session ${r.id.slice(0, 8)}] start for a cleared conversation not undone: ${String(error)}`);
    }
    if (!this.shuttingDown) void this.drainQueue(r.id);
  }

  private async consume(r: SessionRecord, live: Live): Promise<void> {
    let failure: string | null = null;
    try {
      for await (const msg of live.query) {
        if (this.live.get(r.id) !== live) break;
        this.handle(r, live, msg);
      }
    } catch (e) {
      if (!live.abort.signal.aborted) failure = (e as Error).message;
    }
    if (this.live.get(r.id) !== live) return;
    this.flush(r.id, live);
    if (r.desktopHandoff === "attempted" && !r.desktopBridge && !r.environmentBridgeId) {
      try { await live.query.processExited; }
      catch (error) { (this.opts.log ?? console.error)(`[desktop tail] ${r.id}: writer exit failed: ${String(error)}`); return; }
      if (this.live.get(r.id) !== live) return;
      this.markTranscriptEnd(r);
    }
    this.live.delete(r.id);
    this.invalidateActivity(r.id);
    this.opts.permissions.expireSession(r.id, "aborted");
    if (failure) {
      const text = this.failureText(r.id, failure);
      this.noteCliLogin(isLoginRefusal(failure) ? true : null);
      this.append(r.id, { kind: "result", ok: false, error: text, ms: this.now() - live.turnStart, turns: 0 });
      this.setState(r, "error", text.slice(0, 300));
    } else if (r.state !== "idle" && r.state !== "error") this.setState(r, "stopped");
  }

  /**
   * The CLI's own words for "no login" become the host's, so a phone reads what to do about it.
   * The raw text stays in the host's own log line, where the exact CLI wording belongs.
   */
  private failureText(id: string, raw: string): string {
    if (!isLoginRefusal(raw)) return raw;
    (this.opts.log ?? console.error)(`[session ${id.slice(0, 8)}] Claude Code CLI: ${raw.trim()}`);
    return CLI_NOT_LOGGED_IN;
  }

  private handle(r: SessionRecord, live: Live, msg: Record<string, unknown>): void {
    const parent = (msg.parent_tool_use_id as string | null | undefined) ?? null;
    switch (msg.type) {
      case "system": {
        const mode = PERMISSION_MODES.find(mode => mode === msg.permissionMode);
        if (!parent && mode && mode !== r.permissionMode && (msg.subtype === "init" || msg.subtype === "status")) this.recordMode(r, mode);
        if (msg.subtype === "init") {
          const list = slashCommands(msg);
          if (list) { this.commandLists.set(r.id, { at: this.now(), list }); this.lastCommands = list; }
        }
        if (msg.subtype === "init" && typeof msg.session_id === "string" && r.sdkSessionId !== msg.session_id) {
          const before = r.sdkSessionId;
          r.sdkSessionId = msg.session_id;
          this.save();
          if (before) this.opts.onConversation?.(r.id, msg.session_id);
          this.opts.onSessions();
        }
        if (msg.subtype === "init") this.noteHandoffUnavailable(r);
        if (msg.subtype === "api_retry" && !live.retried) { live.retried = true; this.append(r.id, { kind: "notice", code: "api_retry" }); }
        return;
      }
      case "stream_event": {
        if (parent) return;
        const ev = msg.event as { type?: string; index?: number; message?: { id?: string }; content_block?: { type?: string }; delta?: { type?: string; text?: string; thinking?: string } } | undefined;
        if (ev?.type === "message_start" && ev.message?.id) {
          this.flush(r.id, live);
          live.current = { msg: ev.message.id, text: "", tools: [], model: this.effectiveSettings(r).model, thinkingBlocks: [], nextThinkingBlock: 0 };
        } else if (ev?.type === "content_block_start" && ev.content_block?.type === "thinking" && live.current) {
          const index = ev.index ?? 0;
          if (!live.current.thinkingBlocks.includes(index)) live.current.thinkingBlocks.push(index);
        } else if (ev?.type === "content_block_delta" && live.current) {
          const thinking = ev.delta?.type === "thinking_delta" ? ev.delta.thinking : undefined;
          const text = ev.delta?.type === "text_delta" ? ev.delta.text : undefined;
          if (!thinking && !text) return;
          const block = ev.index ?? 0;
          if (thinking && !live.current.thinkingBlocks.includes(block)) live.current.thinkingBlocks.push(block);
          if (live.buffer && (text && live.buffer.thinking || thinking && (!live.buffer.thinking || live.buffer.thinking.block !== block))) this.flush(r.id, live);
          if (!live.buffer) live.buffer = { msg: live.current.msg, text: "" };
          if (thinking) {
            if (!live.buffer.thinking) live.buffer.thinking = { block, text: "" };
            live.buffer.thinking.text += thinking;
          } else if (text) live.buffer.text += text;
          if (!live.flushTimer) live.flushTimer = setTimeout(() => this.flush(r.id, live), this.opts.coalesceMs ?? 80);
        }
        return;
      }
      case "assistant": {
        const message = msg.message as { id?: string; model?: string; content?: { type: string; text?: string; thinking?: string; signature?: string; id?: string; name?: string; input?: Record<string, unknown> }[] } | undefined;
        if (!message) return;
        if (parent) { this.subAssistant(r, live, parent, message); return; }
        // The CLI's own line for a login it cannot use ("Failed to authenticate: OAuth session expired…",
        // a synthetic message marked authentication_failed): the turn's result says it in the person's words.
        if (msg.error === "authentication_failed" || message.model === "<synthetic>" && (message.content ?? []).some(block => block.type === "text" && isLoginRefusal(block.text ?? ""))) return;
        this.flush(r.id, live);
        const id = message.id ?? randomUUID();
        if (!live.current || live.current.msg !== id) live.current = { msg: id, text: "", tools: [], model: message.model ?? this.effectiveSettings(r).model, thinkingBlocks: [], nextThinkingBlock: 0 };
        const cur = live.current;
        (message.content ?? []).forEach((block, index) => {
          if (block.type !== "thinking" || typeof block.thinking !== "string") return;
          // SDK assistant messages can contain just one completed block: local index 0
          // is not necessarily the block's index in the original stream.
          const streamedIndex = cur.thinkingBlocks[cur.nextThinkingBlock++] ?? index;
          this.append(r.id, narrationBody(block, id, streamedIndex) ?? { kind: "thinking", msg: id, block: streamedIndex, text: block.thinking });
        });
        // A block of a kind the host does not know shows as itself (genericItemsV1); SDK messages of an unknown type
        // stay out: they are the SDK's own control and bookkeeping, with nothing to say whether a person sees them.
        // Each SDK message counts its blocks from 0, so a block is keyed by its place in the whole message.
        const offset = cur.blocks ?? 0;
        cur.blocks = offset + (message.content ?? []).length;
        for (const generic of genericBlocks(message.content ?? [], id, false, offset)) this.append(r.id, generic);
        const converted = messageContent(message.content, data => this.log(r.id).image(data), { cwd: r.cwd, ...(r.sdkSessionId ? { sessionId: r.sdkSessionId } : {}) });
        if (converted.text) cur.text += (cur.text ? "\n\n" : "") + converted.text;
        cur.images = [...(cur.images ?? []), ...converted.images];
        cur.files = [...(cur.files ?? []), ...converted.files];
        for (const b of message.content ?? []) {
          if (b.type === "tool_use" && b.id && b.name) {
            const input = b.input ?? {};
            const tool: ToolCall = { id: b.id, name: b.name, summary: summarize(b.name, input, r.cwd), input: JSON.stringify(input, null, 2), ...sessionFileTool(b.name, input, { cwd: r.cwd, ...(r.sdkSessionId ? { sessionId: r.sdkSessionId } : {}) }, data => this.log(r.id).image(data)) };
            cur.tools.push(tool);
            cur.images.push(...fileImages(tool.files ?? []));
            cur.files.push(...unshownFiles(tool.files ?? []));
            if (b.name === "Task" || b.name === "Agent") {
              const sub = { description: summarize(b.name, input, r.cwd), model: typeof input.model === "string" ? input.model : null, steps: 0, ...(input.run_in_background === true ? { background: true } : {}) };
              live.subs.set(b.id, sub);
              this.append(r.id, { kind: "subagent", toolUseId: b.id, sub: `sub-${b.id}`, description: sub.description, model: sub.model, ...(sub.background ? { background: true as const } : {}), status: "running", steps: 0 });
            }
          }
        }
        if (message.model) cur.model = message.model;
        // Thinking-only SDK block completions must not reserve the answer's position
        // before subsequent thinking blocks have arrived.
        if (cur.text || cur.images.length || cur.files.length || cur.tools.length) this.append(r.id, { kind: "assistant", msg: cur.msg, model: cur.model, text: cur.text, images: cur.images, files: cur.files, tools: cur.tools });
        return;
      }
      case "user": {
        const message = msg.message as { content?: unknown } | undefined;
        const blocks = Array.isArray(message?.content) ? (message!.content as { type?: string; tool_use_id?: string; content?: unknown; is_error?: boolean }[]) : [];
        const converted = messageContent(message?.content, data => this.log(r.id).image(data), { cwd: r.cwd, ...(r.sdkSessionId ? { sessionId: r.sdkSessionId } : {}) });
        if (!parent && typeof converted.text === "string" && converted.text.startsWith("<task-notification>")) {
          const activity = this.taskState(r.id).activity;
          activity.notice(converted.text, this.now());
          this.append(r.id, { kind: "background", tasks: [...activity.active, ...activity.history], known: activity.known });
          for (const [notice] of converted.text.matchAll(/<task-notification>[\s\S]*?<\/task-notification>/g)) {
            const taskId = /<task-id>([^<]+)<\/task-id>/.exec(notice)?.[1];
            const task = activity.history.find(task => task.id === taskId);
            const tool = /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(notice)?.[1] ?? task?.sub?.replace(/^sub-/, "");
            const status = /<status>([^<]+)<\/status>/.exec(notice)?.[1];
            if (tool && ["completed", "failed", "killed", "stopped"].includes(status ?? "")) {
              // The app notifies again each time the worker stops with nothing of its own running: each is an end told again.
              const sub = live.subs.get(tool) ?? live.ended.get(tool);
              if (sub) {
                live.subs.set(tool, sub);
                this.workerEvent(r, live, tool, status === "completed" ? "done" : status === "failed" ? "failed" : "stopped");
                live.subs.delete(tool);
                live.ended.set(tool, sub);
              }
            }
          }
          if (live.restartAfterTurn && this.sdkIdle(r, live)) this.restartSettings(r, live);
          return;
        }
        // SDK user echoes normally already have a phone event; retain attachment-bearing echoes only.
        if (converted.images.length || converted.files.length) {
          const body: EventBody = { kind: "user", ...converted, clientMsgId: typeof msg.uuid === "string" ? msg.uuid : randomUUID() };
          if (parent) this.subLog(r.id, `sub-${parent}`)?.append(body);
          else this.append(r.id, body);
        }
        for (const b of blocks) {
          if (b.type !== "tool_result" || !b.tool_use_id) continue;
          // The SDK carries a result's structured form beside its blocks; one message answers one call.
          const artifact = !b.is_error && blocks.filter(x => x.type === "tool_result").length === 1 ? artifactOf(msg.tool_use_result) : undefined;
          const body: EventBody = { kind: "tool_result", toolUseId: b.tool_use_id, ok: !b.is_error, ...messageContent(b.content, data => this.log(r.id).image(data), { cwd: r.cwd, ...(r.sdkSessionId ? { sessionId: r.sdkSessionId } : {}) }), ...(artifact ? { artifact } : {}) };
          if (parent) this.subLog(r.id, `sub-${parent}`)?.append(body);
          else this.append(r.id, body);
          const sub = live.subs.get(b.tool_use_id);
          const resultText = typeof body.text === "string" ? body.text : "";
          const launch = !b.is_error && (toolInput(resultText)?.isAsync === true || /(?:launched asynchronously|async(?: agent)? launched)/i.test(resultText));
          if (sub && launch) sub.background = true;
          if (sub && !launch) {
            this.workerEvent(r, live, b.tool_use_id, b.is_error ? "failed" : "done");
            live.subs.delete(b.tool_use_id);
          }
          // A SendMessage that woke an ended worker runs it again under its first call, until its next notification.
          const woken = !parent && !b.is_error ? resumedAgentId(msg.tool_use_result, resultText) : "";
          const first = woken ? this.taskState(r.id).activity.active.find(task => task.id === woken)?.sub?.replace(/^sub-/, "") : undefined;
          const ended = first ? live.ended.get(first) : undefined;
          if (first && ended && !live.subs.has(first)) {
            live.ended.delete(first);
            live.subs.set(first, ended);
            this.workerEvent(r, live, first, "running");
          }
        }
        return;
      }
      case "result": {
        live.pendingMessages.shift();
        this.flush(r.id, live);
        live.current = null;
        live.retried = false;
        if (live.interrupted) {
          // The person pressed Stop; the "interrupted" notice already says so. A failed-turn line would not be true.
          this.stop(r.id, live);
          this.setState(r, "idle");
          return;
        }
        const ok = msg.subtype === "success" && msg.is_error !== true;
        const usage = msg.modelUsage as Record<string, { contextWindow?: number }> | undefined;
        const win = Object.entries(usage ?? {}).find(([model]) => windowKey(model) === windowKey(this.effectiveSettings(r).model))?.[1].contextWindow;
        r.contextWindow = typeof win === "number" && Number.isFinite(win) && win > 0 ? win : null;
        for (const [model, u] of Object.entries(usage ?? {})) if (typeof u.contextWindow === "number") this.learnWindow(model, u.contextWindow);
        const raw = String(msg.result ?? (Array.isArray(msg.errors) ? msg.errors.join("; ") : msg.subtype ?? "error"));
        const error = ok ? undefined : this.failureText(r.id, raw).slice(0, 500);
        // A turn that got through means the CLI's login works again; a refusal is the host's
        // login problem, told to main so phones hear it once per occurrence. Another failure
        // (a network error, an API error) says nothing about the login and leaves it unchanged.
        this.noteCliLogin(ok ? false : isLoginRefusal(raw) ? true : null);
        this.append(r.id, { kind: "result", ok, ...(error ? { error } : {}), ms: typeof msg.duration_ms === "number" ? msg.duration_ms : this.now() - live.turnStart, turns: typeof msg.num_turns === "number" ? msg.num_turns : 0 });
        if (live.restartAfterTurn) this.restartSettings(r, live);
        this.setState(r, live.pendingMessages.length > 0 ? "running" : ok ? "idle" : "error");
        if (live.pendingMessages.length === 0) this.handoff(r, live);
        // While the app holds this conversation, a process kept between turns would answer from its
        // own last line: on 2026-10-25 a phone turn skipped the desktop's turn that way. Let it go,
        // so the next phone turn resumes from the transcript (issue #102). Background work keeps it.
        if (this.live.get(r.id) === live && live.pendingMessages.length === 0 && this.handedOff(r.id) && r.sdkSessionId &&
          this.desktop?.isOpen(r.sdkSessionId) && this.taskState(r.id).activity.active.length === 0) this.stop(r.id, live);
        void this.refreshFigures(r, true);
        return;
      }
      default:
        return;
    }
  }

  /** A settings restart shares the handoff inbox: preserve even prefetched accepted inputs,
   * and do not create another transcript writer until the old process has actually exited. */
  private restartSettings(r: SessionRecord, live: Live): void {
    if (this.live.get(r.id) !== live || this.taskState(r.id).activity.active.length) return;
    const transfer = { messages: live.pendingMessages };
    this.handingOff.set(r.id, transfer);
    this.stop(r.id, live);
    r.confirmedSettings = { ...r.confirmedSettings, model: r.model, effort: r.effort };
    this.save();
    if (r.sdkSessionId) this.queueAppChoice(r.id, r.sdkSessionId, r.model, r.effort);
    void Promise.resolve(live.query.processExited).then(async () => {
      this.handingOff.delete(r.id);
      if (this.shuttingDown) return;
      if (transfer.messages.length) await this.resumeAfterHandoff(r, transfer.messages);
      else this.handoff(r, live);
    }).catch(error => {
      this.handingOff.delete(r.id);
      if (this.shuttingDown) return;
      const text = error instanceof Error ? error.message : String(error);
      this.append(r.id, { kind: "result", ok: false, error: text, ms: 0, turns: 0 });
      this.setState(r, "error", text);
    });
  }

  /** Shared with app-bridge adoption: never stop a query still owed an accepted turn. */
  /** A phone session this host started and gave to the app for its list, with no Remote Control. */
  private handedOff(id: string): boolean {
    const r = this.records.get(id);
    return !!r && !r.desktopBridge && r.desktopHandoff !== undefined;
  }

  /**
   * The fresh row in the Claude app's own directory that gives this listed session's title, list status, archive flag,
   * pin and group to an appStateV1 client (phase 3, package 3; APP_VIEW), or undefined, and the files' projection stands
   * whole: no directory, no fresh row (the app closed, no mod or an older one, a row beyond the app's capped list, a
   * reporter gone quiet, the cache read at start: AppSessionDirectory.authority), no app session id, or a conversation the
   * app does not hold now (the host runs it through the SDK or is handing it over, a CLI outside the app holds it).
   */
  private appAuthority(s: SessionSummary): AppAuthority | undefined {
    const appSessionId = s.appSessionId;
    if (!appSessionId || !this.opts.appDirectory || s.ownedExternally || this.live.has(s.id) || this.handingOff.has(s.id) || this.hostRuns(this.records.get(s.id))) return undefined;
    return this.opts.appDirectory.authority(appSessionId);
  }

  /** A record of a conversation the host runs through the SDK (the app holds none of it): its list state stays the host's. */
  private hostRuns(r: SessionRecord | undefined): boolean {
    return !!r && !this.followsApp(r) && !r.desktopLaunch && !r.environmentBridgeId;
  }

  /**
   * appAuthority for a session id or CLI id outside a list pass (a phone's read, markSeen): its app session named by the
   * app's own record or row, and the same exclusions for the host record that holds it.
   */
  private appAuthorityOf(id: string): AppAuthority | undefined {
    if (!this.opts.appDirectory) return undefined;
    const record = this.records.get(id) ?? this.recordForCli(id);
    if (this.live.has(id) || this.handingOff.has(id) || record && (this.live.has(record.id) || this.handingOff.has(record.id) || this.hostRuns(record))) return undefined;
    const cli = record?.sdkSessionId ?? id;
    if (this.desktop?.externalProcess(cli)) return undefined;
    const app = this.desktopSettings?.appSessionIdFor(cli) ?? this.sidebar?.read().sessions.get(cli)?.sessionId;
    return app?.startsWith("local_") ? this.opts.appDirectory.authority(app) : undefined;
  }

  /**
   * Whether the app is running a turn in this conversation now, from a fresh registry read (the
   * cached one is up to a second old). A holder with no registry status is taken as working. While
   * the app is idle the host may resume the session: the app reads the transcript afresh at its next
   * turn, so its turn follows the phone's (2026-10-25, session 0cac4b9b). The router lookup in
   * start() still runs between this check and the SDK spawn; that window is milliseconds.
   */
  private appBusy(desktopId: string): boolean {
    if (!this.desktop) return false;
    const process = this.desktop.liveProcess(desktopId, 0);
    // After the mod submitted a prompt, the turn it starts is the app's until it has begun and ended: the previous
    // turn's idle (modTurn) says nothing about it, whether or not background work keeps the registry busy, so the next
    // queued message is not offered in the gap before that turn shows. A session whose mod reports no activity has
    // no such idle to mistake, and keeps the registry's word.
    if (process) this.noteTurnStart(desktopId, process);
    if (process && (process.backgroundOnly || process.modTurn) && this.modTurnUnseen(desktopId)) return true;
    return process ? process.status !== "idle" : this.desktop.isOpen(desktopId);
  }

  /** The mod submitted a message and no turn that started after it has been seen: while background agents keep the
   * registry busy, or a turn's idle marker is still fresh, nothing else says the submitted prompt's turn has yet to
   * run, so the next queued message would follow it in at once. What lifts it is evidence of that turn (noteTurnStart),
   * never a timestamp: the previous turn's idle can reach the host late, stamped after the submission, or in the same
   * millisecond as it. A minute without the turn appearing frees it. */
  private modTurnUnseen(desktopId: string): boolean {
    const sub = this.modSubmitted.get(desktopId);
    if (!sub) return false;
    if (this.now() - sub.at >= 60_000) { this.modSubmitted.delete(desktopId); return false; }
    return !sub.started;
  }

  /** What the registry and the transcript say of a turn after the mod's last submission: busy set after it (and not the
   * mod's own marker), or a turn end the transcript wrote after it, is the turn it started. */
  private noteTurnStart(desktopId: string, process: DesktopProcess): void {
    const sub = this.modSubmitted.get(desktopId);
    if (!sub || sub.started || process.modTurn) return;
    if (process.status === "busy" && !process.backgroundOnly && (process.statusAt ?? 0) > sub.at || process.backgroundOnly && (process.turnEndedAt ?? -Infinity) > sub.at) sub.started = true;
  }

  /** appBusy, or the app's background agents still run in this conversation after its turn ended: the
   * host must not resume it beside them, and their approval prompts are not stale. */
  private appWorking(desktopId: string): boolean {
    return this.appBusy(desktopId) || this.desktop?.liveProcess(desktopId, 0)?.backgroundOnly === true;
  }

  private sdkIdle(r: SessionRecord, live = this.live.get(r.id)): boolean {
    return !this.handingOff.has(r.id) && !BUSY.has(r.state) && (!live || live.pendingMessages.length === 0) && this.taskState(r.id).activity.active.length === 0;
  }

  /**
   * Without a handoff runner (Linux, or no Claude Code found) no Claude app on this machine will open
   * the session, and the record stays "pending": "excluded" would show its transcript to the app's own
   * list (see `excluded` above). The phone is told once that the session is not in the app. The notice
   * names no terminal command: this host keeps its own query alive, so a `claude --resume` beside it
   * would be a second writer on the transcript. The flag is saved only after the notice is in the
   * log, so an append that fails is tried again at the next init instead of being lost for good.
   */
  private noteHandoffUnavailable(r: SessionRecord): void {
    if (this.opts.handoff || r.desktopHandoff !== "pending" || r.desktopHandoffUnavailableNoted || r.desktopBridge || r.environmentBridgeId || !r.sdkSessionId) return;
    try {
      this.append(r.id, { kind: "notice", code: "desktop_handoff_unavailable" }, false);
      r.desktopHandoffUnavailableNoted = true;
      this.save();
    } catch (error) {
      // A notice that cannot be written must not end the turn it rides on; it is tried again at the next init.
      (this.opts.log ?? console.error)(`[session ${r.id.slice(0, 8)}] could not record the "not in the Claude app" notice: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private handoff(r: SessionRecord, live = this.live.get(r.id)): void {
    const runner = this.opts.handoff;
    if (!runner || !r.sdkSessionId || r.desktopBridge || this.archived.has(r.id) || !this.sdkIdle(r, live) || this.handingOff.has(r.id)) return;
    if (r.desktopHandoff !== "pending" && r.desktopHandoff !== "failed") return;
    // An app worker already owns it, even when RC is off: do not open another writer.
    if (this.desktop?.isOpen(r.sdkSessionId)) {
      r.desktopHandoff = "attempted";
      if (live) this.stop(r.id, live);
      else this.markTranscriptEnd(r);
      delete r.desktopHandoffRetryAt;
      delete r.desktopHandoffError;
      this.save();
      return;
    }
    if ((r.desktopHandoffAttempts ?? 0) >= 3) return;
    r.desktopHandoff = "opening";
    r.desktopHandoffAttempts = (r.desktopHandoffAttempts ?? 0) + 1;
    this.save();
    const transfer = { messages: [] as SdkUserMessage[] };
    this.handingOff.set(r.id, transfer);
    // Reserve the send lane now, then let the SDK finish its result continuation.
    void new Promise<void>(resolve => setImmediate(resolve)).then(async () => {
      if (this.shuttingDown) { this.handingOff.delete(r.id); return; }
      try {
        // SDK events can arrive between result and this deferred callback. Recheck before aborting.
        if (BUSY.has(r.state) || this.taskState(r.id).activity.active.length || this.live.get(r.id) !== live) {
          r.desktopHandoff = "pending";
          r.desktopHandoffAttempts!--;
          this.save();
          return;
        }
        this.stop(r.id, live);
        // close() and iterator completion alone do not prove the writer has stopped.
        // The SDK owns the graceful-exit/kill deadline; never launch another writer before exit.
        await live?.query.processExited;
        if (this.shuttingDown || r.desktopBridge) return;
        const result = await runner({ sessionId: r.sdkSessionId!, title: r.title, cwd: r.cwd });
        if (this.shuttingDown) return;
        r.desktopHandoff = "attempted";
        delete r.desktopHandoffError;
        delete r.desktopHandoffRetryAt;
        this.markTranscriptEnd(r);
        // The launcher carries no mode: the app opens the session in its own. Put the phone's back once its bridge is there.
        r.appModeToApply = { mode: r.confirmedSettings?.permissionMode ?? r.permissionMode ?? "auto", at: this.now() };
        this.save();
        this.append(r.id, { kind: "notice", code: "desktop_handoff_requested" }, false);
        (this.opts.log ?? console.error)(`[desktop handoff ${r.id}] ${result}`);
      } catch (error) {
        if (this.shuttingDown) return;
        r.desktopHandoff = "failed";
        r.desktopHandoffError = error instanceof Error ? error.message : String(error);
        r.desktopHandoffRetryAt = this.now() + 30_000;
        // `--desktop` without the CLI's own login fails the same way every time: say so once, and do not retry.
        const login = isLoginRefusal(r.desktopHandoffError);
        if (login) r.desktopHandoffAttempts = Math.max(r.desktopHandoffAttempts ?? 0, 3);
        this.save();
        // The text is for an app that does not know the code yet (it shows a notice's text as is).
        this.append(r.id, login ? { kind: "notice", code: "desktop_handoff_login", text: DESKTOP_HANDOFF_LOGIN } : { kind: "notice", code: r.desktopHandoffAttempts! < 3 ? "desktop_handoff_retry" : "desktop_handoff_failed" }, false);
        (this.opts.log ?? console.error)(`[desktop handoff ${r.id}] failed: ${r.desktopHandoffError} (attempt ${r.desktopHandoffAttempts}/3)`);
      } finally {
        this.handingOff.delete(r.id);
        if (transfer.messages.length && !this.shuttingDown) await this.resumeAfterHandoff(r, transfer.messages);
        if (!this.shuttingDown) void this.drainQueue(r.id);
      }
    });
  }

  private async resumeAfterHandoff(r: SessionRecord, messages: SdkUserMessage[]): Promise<void> {
    try {
      this.desktop?.poll();
      const bridgeId = this.desktop?.liveProcess(r.sdkSessionId!)?.bridgeSessionId;
      if (bridgeId) {
        // The app is now the writer: never resume a second SDK. A post to its bridge would be dropped by
        // its CLI (rcAppSession), so each input goes back to the send queue, the path a normal send takes:
        // the mod runs it when it answers, otherwise the item fails visibly on its row (desktop_mod_offline)
        // with its text kept. The user event its acceptance appended is voided, as the input has not run.
        // Each input stands alone: one the queue cannot take (it is full) fails visibly by itself and
        // never costs a later input its row.
        const failures: string[] = [];
        for (const message of messages) {
          try { this.requeueTransferred(r, message); }
          catch (error) {
            const text = error instanceof Error ? error.message : String(error);
            (this.opts.log ?? console.error)(`[desktop handoff ${r.id}] queued input refused: ${text}`);
            this.append(r.id, { kind: "result", ok: false, error: text, ms: 0, turns: 0 });
            failures.push(text);
          }
        }
        // The writer that ran these inputs is gone; the queue waits for an idle session. With no input
        // taken at all, nothing is left to run and the session shows the failure.
        if (r.state === "running" || r.state === "waiting") {
          if (failures.length === messages.length) this.setState(r, "error", failures.at(-1));
          else this.setState(r, "idle");
        }
        return;
      }
      const writer = this.live.get(r.id) ?? this.start(r);
      writer.pendingMessages.push(...messages);
      for (const message of messages) writer.input.push(message);
    } catch (error) {
      // Accepted inputs must get a visible failure if the app is open but not reachable yet.
      const text = error instanceof Error ? error.message : String(error);
      (this.opts.log ?? console.error)(`[desktop handoff ${r.id}] queued input failed: ${text}`);
      this.append(r.id, { kind: "result", ok: false, error: text, ms: 0, turns: 0 });
      this.setState(r, "error", text);
    }
  }

  /**
   * An input the host's writer accepted (its user event is in the log, its receipt completed) and never
   * ran, given back to the send queue under its own phone id. The user event is voided: it is
   * replaced by an empty one under another id, which the timeline does not draw (the phone shows the
   * message as a queue row, or as the user event the mod's run appends). A queue that cannot take it
   * (full) throws after voiding it all the same, and the id stays known so a resend is not run twice.
   */
  private requeueTransferred(r: SessionRecord, message: SdkUserMessage): void {
    const log = this.log(r.id);
    let found: { seq: number; clientMsgId: string; text: string; images: ImagePart[] } | null = null;
    for (let pages = 0, before = log.lastSeq + 1; !found && pages < 8 && before > 1; pages++) {
      const page = log.before(before);
      for (const e of page.events) {
        if (e.kind === "user" && e.clientMsgId && uuidFrom(e.clientMsgId) === message.uuid) found = { seq: e.seq, clientMsgId: e.clientMsgId, text: e.text, images: e.images ?? [] };
      }
      if (!page.hasOlder || !page.events.length) break;
      before = page.events[0]!.seq;
    }
    const content = found ? null : messageContent(message.message.content, data => log.image(data));
    const clientMsgId = found?.clientMsgId ?? message.uuid!;
    const text = found?.text ?? content!.text;
    const attachments = (found?.images ?? content!.images).flatMap(image => image.blob ? [{ blob: image.blob, name: "photo", mediaType: image.mediaType }] : []);
    const key = `send:${r.id}:${clientMsgId}`;
    this.seenIds.get(r.id)?.delete(clientMsgId);
    this.receipts.abandon(key);
    const voidEvent = (): void => { if (found) log.substitute(found.seq, { kind: "user", text: "", clientMsgId: `unsent:${clientMsgId}` }); };
    // A refused input (queue full) did not run either: its event is voided the same way, and it fails
    // visibly in the caller. Its id stays known so a resend is not run twice.
    try { this.enqueue(r.id, clientMsgId, text, attachments); }
    catch (error) { this.rememberClientMsgId(r.id, clientMsgId); voidEvent(); throw error; }
    voidEvent();
  }

  private subAssistant(r: SessionRecord, live: Live, parent: string, message: { id?: string; model?: string; content?: { type: string; text?: string; thinking?: string; signature?: string; id?: string; name?: string; input?: Record<string, unknown> }[] }): void {
    const log = this.subLog(r.id, `sub-${parent}`);
    if (!log) return;
    (message.content ?? []).forEach((block, index) => {
      if (block.type === "thinking" && typeof block.thinking === "string") log.append(narrationBody(block, message.id ?? parent, index) ?? { kind: "thinking", msg: message.id ?? parent, block: index, text: block.thinking });
    });
    const converted = messageContent(message.content, data => this.log(r.id).image(data), { cwd: r.cwd, ...(r.sdkSessionId ? { sessionId: r.sdkSessionId } : {}) });
    const tools = (message.content ?? []).filter((b) => b.type === "tool_use" && b.id && b.name).map((b): ToolCall => ({ id: b.id!, name: b.name!, summary: summarize(b.name!, b.input ?? {}, r.cwd), input: JSON.stringify(b.input ?? {}, null, 2), ...sessionFileTool(b.name!, b.input ?? {}, { cwd: r.cwd, ...(r.sdkSessionId ? { sessionId: r.sdkSessionId } : {}) }, data => log.image(data)) }));
    converted.images.push(...fileImages(tools.flatMap(tool => tool.files ?? [])));
    converted.files.push(...unshownFiles(tools.flatMap(tool => tool.files ?? [])));
    log.append({ kind: "assistant", msg: message.id ?? randomUUID(), model: message.model ?? "", ...converted, tools });
    for (const tool of tools) {
      if (tool.name !== "Agent" && tool.name !== "Task") continue;
      const block = message.content?.find(block => block.id === tool.id);
      live.subs.set(tool.id, { description: tool.summary, model: typeof block?.input?.model === "string" ? block.input.model : null, steps: 0, parent });
      this.workerEvent(r, live, tool.id, "running");
    }
    const sub = live.subs.get(parent);
    if (!sub) return;
    sub.steps++;
    if (message.model && sub.model !== message.model) {
      const first = sub.model === null;
      sub.model = message.model;
      if (first) this.workerEvent(r, live, parent, "running");
    }
  }

  /** A worker's lifecycle belongs to the conversation that launched it, never the main timeline by default. */
  private workerEvent(r: SessionRecord, live: Live, toolUseId: string, status: "running" | "done" | "failed" | "stopped"): void {
    const sub = live.subs.get(toolUseId);
    if (!sub) return;
    const body: EventBody = { kind: "subagent", toolUseId, sub: `sub-${toolUseId}`, description: sub.description, model: sub.model, ...(sub.background ? { background: true as const } : {}), status, steps: sub.steps };
    if (sub.parent) this.subLog(r.id, `sub-${sub.parent}`)?.append(body);
    else this.append(r.id, body);
  }

  private flush(id: string, live: Live): void {
    if (live.flushTimer) { clearTimeout(live.flushTimer); live.flushTimer = null; }
    const b = live.buffer;
    live.buffer = null;
    if (b?.thinking?.text) this.append(id, { kind: "thinking", msg: b.msg, block: b.thinking.block, text: b.thinking.text, delta: true });
    if (b && b.text) this.append(id, { kind: "delta", msg: b.msg, text: b.text });
    const r = this.records.get(id);
    if (r && r.state === "running") void this.refreshFigures(r, false);
  }

  private canUseTool(id: string): CanUseTool {
    return async (tool, input, opts) => {
      const r = this.records.get(id)!;
      const live = this.live.get(id);
      if (live) this.flush(id, live);
      let detail = permissionDetail(tool, input, r.cwd);
      if (tool === "Write" && typeof input.file_path === "string") {
        // What the write replaces, when it is a readable file of a size worth showing on a phone; any
        // failure keeps the plain listing rather than failing the approval itself.
        try {
          const file = path.resolve(r.cwd, input.file_path);
          if ((await fs.promises.stat(file)).size <= 256 * 1024) {
            const before = await fs.promises.readFile(file, "utf8");
            detail = permissionDetail("Edit", { file_path: input.file_path, old_string: before, new_string: input.content }, r.cwd);
          }
        } catch { /* new file, unreadable or gone: the plain listing stands */ }
      }
      const questions = tool === "AskUserQuestion" ? questionInputs(input) : undefined;
      const { record, decision } = this.opts.permissions.request({ session: id, tool, title: opts.title ?? "", summary: summarize(tool, input, r.cwd), input }, opts.signal);
      const rules = sessionPermissionRules(tool, opts.suggestions, opts.suppressAlwaysAllowRule);
      this.permissionRules.set(record.id, rules);
      this.append(id, { kind: "permission", id: record.id, tool, title: opts.title ?? "", summary: record.summary, input: detail, canAlways: rules.length > 0, ...(rules.length ? { alwaysAllow: { scope: "session" as const, summary: rules.flatMap(update => update.rules.map(rule => `${rule.toolName}(${rule.ruleContent})`)).join("\n") } } : {}), requestKind: tool === "ExitPlanMode" ? "plan" : tool === "AskUserQuestion" ? "question" : "tool", ...(questions ? { questions } : {}) });
      this.setState(r, "waiting");
      this.opts.onSessions(); // a second request changes no state, but the row counts it
      const answer = await decision;
      this.append(id, { kind: "permission_decided", id: record.id, decision: answer.decision, ...(answer.decision === "allow_always" ? { ruleStatus: "sent" as const } : {}), ...(answer.reason ? { reason: answer.reason } : {}) });
      this.permissionRules.delete(record.id);
      if (this.live.has(id) && this.opts.permissions.pending(id).length === 0) this.setState(r, "running");
      else this.opts.onSessions();
      if (answer.decision === "allow") return { behavior: "allow", updatedInput: answer.answers ? { ...input, answers: answer.answers } : input };
      if (answer.decision === "allow_always") return { behavior: "allow", updatedInput: answer.answers ? { ...input, answers: answer.answers } : input, ...(rules.length ? { updatedPermissions: rules } : {}) };
      if (answer.decision === "deny") return { behavior: "deny", message: answer.reason ?? "The user denied this from their phone." };
      return { behavior: "deny", message: "This permission request expired before anyone answered.", interrupt: true };
    };
  }

  /** The mod's figures as events in the same log, so a phone that reconnects sees what it missed. Throttled to one read per 15 s while a turn runs. */
  private async refreshFigures(r: SessionRecord, force: boolean): Promise<void> {
    if (!r.sdkSessionId) return;
    await this.readFigures(r.id, r.sdkSessionId, this.effectiveSettings(r).model, r.contextWindow, force, false);
  }

  /**
   * One read of the router's records for a session, appended when it changed. `id` is the host's id
   * for it, `cliId` the id Claude Code sends the router (`X-Claude-Code-Session-Id`). A Mac session
   * has no window of its own. The learned SDK value is only a legacy native fallback: RouterClient
   * prefers provider-bound router metadata, and never uses that cache for an unknown routed model.
   * `mac`: a session the router has no record of yet (an old one, from before it started) says nothing.
   */
  private async readFigures(id: string, cliId: string, model: string, contextWindow: number | null, force: boolean, mac: boolean): Promise<void> {
    const epoch = () => this.records.has(id) ? this.log(id).epoch : this.desktop?.snapshot(id)?.epoch ?? "";
    const scope = { at: this.now(), model, epoch: epoch(), cliId, seq: this.records.has(id) ? 0 : this.desktop?.snapshot(id)?.lastSeq ?? 0 };
    const last = this.figuresAt.get(id);
    const changed = last && (last.model !== model || last.epoch !== scope.epoch || last.cliId !== cliId);
    // The same snapshot with more in it: read again, but its figures event is still in it, so nothing is dropped first.
    const grew = !!last && last.seq > 0 && scope.seq > 0 && last.seq !== scope.seq;
    if (!force && !changed && !grew && scope.at - (last?.at ?? 0) < 15_000) return;
    const hadFigures = this.lastFigures.has(id);
    if (changed) { this.lastFigures.delete(id); this.desktopFigures.delete(id); }
    this.figuresAt.set(id, scope);
    let figures: Figures;
    try { figures = await this.opts.router.figures(cliId, model, contextWindow ?? this.windows.get(windowKey(model)) ?? null); } catch { return; }
    // A replaced log/model or a newer read owns the next event, not this late reply.
    if (this.shuttingDown || this.figuresAt.get(id) !== scope || epoch() !== scope.epoch) return;
    const current = this.records.get(id);
    if (current && (this.effectiveSettings(current).model !== model || (current.sdkSessionId ?? id) !== cliId)) return;
    if (mac && !hadFigures && !figures.route && !figures.effort && !figures.workers.length) return;
    const { at: _at, ...rest } = figures;
    const key = JSON.stringify(rest);
    if (this.lastFigures.get(id) === key) return;
    this.lastFigures.set(id, key);
    if (this.records.has(id)) { this.append(id, { kind: "figures", figures }); return; }
    // No record, so no live log: the snapshot a phone is reading gets the event now, and every later snapshot is built with it.
    this.desktopFigures.set(id, figures);
    const snapshot = this.desktop?.snapshot(id);
    if (snapshot) this.opts.onEvent(id, snapshot.append({ kind: "figures", figures }));
  }
}
