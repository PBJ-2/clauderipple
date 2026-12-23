// The Antigravity agent: Claude Code turns answered by the unmodified Antigravity agent over
// `agy acp` (ARCHITECTURE §4d-iii).
//
// Google's Antigravity FAQ allows a third-party UI to drive the unmodified Antigravity agent over ACP
// (Paseo ships exactly that). So every Claude Code turn routed here — the main session's or a
// subagent's — is one user message to agy's own agent, in the session's working directory: agy's own
// system prompt, agent loop and tools do the work, and Claude Code receives the streamed text, never a
// `tool_use`. Claude Code's system prompt and tool definitions are discarded; no Claude Code text ever
// reaches agy's system position (Google refuses Claude Code's prompt there, §4d-iv). The CLI keeps its
// own sign-in; this module holds no credential.

import crypto from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import type { ContentBlock, PromptResponse, RequestPermissionRequest, SessionNotification } from "@agentclientprotocol/sdk";
import type { AntigravityCliProvider } from "../../config.ts";
import { providerExhaustion, type ModelUnavailable, type ProviderExhaustion } from "../../health.ts";
import type { Logger } from "../../log.ts";
import type { RequestUsage } from "../../requestlog.ts";
import type { AgyTurnInfo } from "../../restart-wait.ts";
import { redactErrorText, redactTokenLike } from "../../redact.ts";
import { estimateTokens, type AnthropicRequest } from "../chatgpt/translate.ts";
import { AGY_NOTICE } from "../google/acp.ts";
import { isAcpAuthError, rateLimitEvidence } from "../google/acp-session.ts";
import { googleRetryDelayMs } from "../google/index.ts";
import { mayPing } from "../stream-writer.ts";
import { conversationKey, legacyBindingKey, type Binding } from "./bindings.ts";
import { AgyCallWatch, agyCheckpoint, agyConversationDb, agyConversationsDir, agyLastStep, remainder, type AgyCall, type CallSummary } from "./generations.ts";
import { AgyBusy, AgyPool, type AnsweredCard, type QuestionWait, type TaskBook } from "./pool.ts";
import { LinkRewriter, type Piece, type PlacedImage } from "./links.ts";
import { deliverablesFor, type Deliverables } from "./deliverables.ts";
import { stepLine, thoughtStep, type AgentProgress, type StepInfo } from "./progress.ts";
import { answerFor, answerLines, ASK_TOOL, askTool, cardQuestions, mapElicitation, questionText, questionToolId, rendersTextQuestions, type QuestionMapping } from "./question.ts";
import {
  ordinaryAgyMode, deniesAsks, approvedPrompt, callKey, isTaskToolId, listKey, MODE_STRICTNESS, modeNotChanged, noteResults, offeredTools, permissionAction, permissionCard, permissionChoice, permissionNotes, permissionSubject, PERMISSION_SHOW_MAX, takesPreview, closedPrompt, PLAN_NOT_SAVED, planExitCall, planFile, planReply,
  planVerdict, planWriteCall, isPlanToolId, revisePrompt, taskCalls, taskTools, todoCall, isSteerToolId, STEER_TOOL, steerToolId,
  planListCall, planListKey, PLAN_TOOL, taskStatus, taskBookFrom, planShownIn,
  mediaFiles, mediaKind, isFileToolId, sendFileCall, SEND_FILE_MAX, SEND_FILE_TOOL,
  HANDBACK_TOOL, handbackToolId, isHandbackToolId, offersHandback,
  type PlanVerdict, type Step, type TaskTools, type ToolCall,
} from "./cards.ts";
import { AgyModelMissing, AgyRestoreFailed, AgySession, AgySetupStalled, SETUP_TIMEOUT_MS, type AgyMode, type ElicitRequest, type ElicitResponse, type PermissionChoice, type PermissionDecision } from "./session.ts";
import {
  answersToolCalls, cardReplies, cardReplyAnywhere, newestCardsShown, notificationTurn, notificationsBeside, personText, questionReplies, shownHistory, type QuestionReply, chainOf, chainTail, continuationPrompt, historyImagesFrom, sessionDelta, shownFrom, compactedOpening, compactionContinuation, agySummary, compactionParts, compactionPrompt, continuesCompaction, digestTurns, inSessionCompactionPrompt, compactionCut, personCompactInstructions, summaryHead, hasSummaryBlock, summaryAgain, eagerDelegation, eagerDelegationPrompt, extractTask, failedLine, failureText, historyDigestUnder, historyOf,
  agyBrainDir, agySteps, attachedNote, attachments, earlierDocuments, changesThings, commandDetail, documentExtension, editDetail, finishedAnswer, transcriptMark, unstreamed, leavesBackground, stepsChecklist, newestUserIndex, normaliseMessage, NORMALISER_VERSION, planLines, planModeActive, planModeAllows, replayPrompt, userFacingPlanFile, type KnownCall, resumeNote, resumeTask, sessionFolder, sessionPlatform, stepInfo, stepToolLine, taskImages, toolLine, workerNoticeOf,
  toolSummary, withoutTrailingReplies, withoutStoppedReply, systemTexts, type Turn, type NotifiedWorker, type NoteItem, noteText, type SessionDelta, instructionFiles, instructionsPrompt, instructionsToSend, withQueuedNotes, queuedWords, carriesQueued, historyImages, imageKey, imagesByKey, cutOf, addedAfter, interruptNoted, forkParent, forkHistory,
} from "./transcript.ts";

import { agyModelId } from "./models.ts";
import { ensureGuard, NATIVE_SUBAGENT_TOOL, soloGuardDir } from "./guard.ts";
import { collectClaudeSkills, syncSkillsFolder } from "./skills.ts";
import { AGENT_TOOL, agentTypes, DEFAULT_MCP_WAIT_MS, isLaunchToolId, isWorkerMcpPermission, launchedAgentId, launchRequest, openWorkerMcp, WorkerBridge, type AgyMcpServer, type LaunchRequest } from "./workers.ts";
import { readOnlyRelay, isRelayMcpPermission, isRelayToolId, openRelayMcp, relayCalls, relayToldLine, relayToolsFor, relayUntold, type RelayRequest } from "./relay.ts";

export { answersToolCalls, eagerDelegation, eagerDelegationPrompt, extractTask, isTitleRequest, sessionFolder, workingDirectory, type EagerDelegation } from "./transcript.ts";
export { AgyPool } from "./pool.ts";
export { AgentProgress, stepLine, WORKER_ENDED_MS, type LiveStep, type LiveUsage, type StepInfo, type WorkerLive } from "./progress.ts";
export { AGY_EFFORT_LEVELS, AGY_MODEL_PREFIX, agyModelId } from "./models.ts";
export { agyConversationsDir, type AgyCall } from "./generations.ts";
export { WorkerBridge, openWorkerMcp, isWorkerMcpPermission, workersFile, workerNotice, noticeIn, NOTICE_TAG, WORKER_MCP_NAME, WORKER_TOOL_SINGLE, WORKER_TOOL_PARALLEL, WORKER_TOOL_WAIT, WORKER_TOOL_STOP, DEFAULT_MCP_WAIT_MS, DEFAULT_DELEGATE_WAIT_MS, type WorkerSpec, type WorkerJobOffer, type WorkerOutcome, type WorkerOutcomeStatus, type WorkerBridgeOptions, type WorkerWaitResult } from "./workers.ts";

export const AGY_SIGN_IN_HINT = "run `agy` on the router host and sign in";

/** What a worker's `SubagentHandback` carries when agy ended its turn without writing an answer. */
export const HANDBACK_EMPTY = "agy ended its turn without a written answer.";

// ---- Finding and starting agy ------------------------------------------------------------------

function executable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The `agy` binary: the configured one, else PATH, then the installer's own locations. The router
 * runs under launchd with PATH=/usr/bin:/bin:/usr/sbin:/sbin, where the CLI never is, so the
 * installer's `~/.local/bin` is searched as well.
 */
export function findAgy(explicit?: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (explicit) return executable(explicit) ? explicit : null;
  const name = process.platform === "win32" ? "agy.exe" : "agy";
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const dirs = [
    ...(env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean),
    path.join(home, ".local", "bin"),
    path.join(home, ".gemini", "bin"),
    ...(process.platform === "win32" && env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, "agy", "bin")] : []),
  ];
  return dirs.map((dir) => path.join(dir, name)).find(executable) ?? null;
}

// agy runs its tools itself, unsandboxed, in the session's folder, so it gets the router's
// environment as a shell there would — JAVA_HOME, NVM_DIR, CARGO_HOME, GOPATH, ANDROID_HOME and the
// rest a build needs — less two kinds of variable (owner, 2026-12-07):
// - credentials the router holds or could hold: provider keys and tokens (an env-backed Anthropic,
//   OpenAI, Gemini or Command Code key, Claude Code's OAuth token) and anything named like a key,
//   token, secret or password. agy keeps its own sign-in and needs none of them;
// - ClaudeRipple's own variables (`CLAUDERIPPLE_*`), and a proxy variable that points at this router,
//   which would send the HTTPS of every command agy runs through the router. A proxy of the user's
//   own (another host or port) is kept.
// Matched case-insensitively: Windows spells the same variable `Path` or `PATH`.
const AGY_DENIED_PREFIXES = ["ANTHROPIC_", "OPENAI_", "GEMINI_", "CLAUDERIPPLE_"];
const AGY_DENIED_NAMES = new Set(["GOOGLE_API_KEY", "COMMAND_CODE_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]);
const AGY_DENIED_SUFFIXES = ["_API_KEY", "_APIKEY", "_TOKEN", "_SECRET", "_PASSWORD"];
const PROXY_NAMES = new Set(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]);
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1", "0.0.0.0"]);

/** Whether a proxy URL is this router's own listener (`http://127.0.0.1:<port>` or the like). */
function pointsAtRouter(value: string, routerPort: number | undefined): boolean {
  if (routerPort === undefined) return false;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`);
    return LOOPBACK.has(url.hostname.toLowerCase()) && Number(url.port || (url.protocol === "https:" ? 443 : 80)) === routerPort;
  } catch {
    return false;
  }
}

export function agyEnvironment(env: NodeJS.ProcessEnv = process.env, routerPort?: number): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name, value]) => {
    if (value === undefined) return false;
    const upper = name.toUpperCase();
    if (AGY_DENIED_NAMES.has(upper)) return false;
    if (AGY_DENIED_PREFIXES.some((prefix) => upper.startsWith(prefix))) return false;
    if (AGY_DENIED_SUFFIXES.some((suffix) => upper.endsWith(suffix))) return false;
    if (PROXY_NAMES.has(upper) && pointsAtRouter(value, routerPort)) return false;
    return true;
  }));
}

// ---- Classifying a failure ---------------------------------------------------------------------

const QUOTA_SPENT = /exhausted your quota|quota[_ ](?:is )?(?:exhausted|exceeded|used up)|credits balance is too low|prepaid balance is insufficient/i;
/** agy saying the spent quota is one model's: "… on this model", "… for the model …", "model quota". */
const MODEL_SCOPED = /\b(?:on|for|of) (?:this|that|the(?: selected| current)?) model\b|\bmodel(?:'s)? quota\b|\bper[- ]model\b/i;
/** How long a spent quota rests before it is tried again, when agy names no delay. */
const QUOTA_REST_MS = 30 * 60_000;

export type AgyFailure = {
  status: number;
  type: string;
  message: string;
  note: string;
  /** Not this turn's fault: the provider cannot answer now. A ladder may take the turn elsewhere, while nothing was written and agy has not acted. */
  unavailable: boolean;
  /** The whole connection is spent: every model rests. */
  exhaustion?: ProviderExhaustion;
  /** Only this model is spent: the connection's others still answer. */
  modelUnavailable?: ModelUnavailable;
  /** This request's content was refused (agy's give-up notice): nothing rests. */
  requestSpecific?: true;
  /** A client retry only repeats the failure (agy's own minutes of retries). */
  final?: true;
  retryAfterMs?: number;
};

class AgyGaveUp extends Error {
  readonly code: number;
  constructor(notice: string) {
    const [, status, code, detail] = AGY_NOTICE.exec(notice)!;
    super(`Antigravity gave up after retrying: ${status} (code ${code}): ${detail}`);
    this.code = Number(code);
  }
}
/**
 * Whether agy's give-up is Google refusing a file or image in the conversation, rather than the request's
 * other content. Measured 2026-12-23 (agy 1.6.3, an encrypted PDF): "INVALID_ARGUMENT (code 400): Unable to
 * process input: the file or media data is empty, corrupted, or malformed."
 */
export function refusedMedia(error: unknown): boolean {
  return error instanceof AgyGaveUp && error.code === 400 && /\b(?:file|media|image|document|pdf)\b[^.]*\b(?:empty|corrupt(?:ed)?|malformed|encrypted|password|no pages)\b/i.test(error.message);
}

/** What the session that goes on is told first, after a refused file ended the one before (`Binding.mediaRefused`). */
function mediaRefusedNote(lost: NonNullable<Binding["mediaRefused"]>): string {
  const files = lost.files.length ? ` The files opened just before that were: ${lost.files.join("; ")}.` : " No file had been opened, so it may be an image attached to the conversation: the earlier ones are not attached here again; ask the person for one you need.";
  const ran = lost.ran.length ? ` That attempt had already started these, which you may not remember; check their result before doing any again: ${lost.ran.join("; ")}.` : "";
  return `[Note from the router, not the person: the last attempt at this conversation's newest turn was lost, because Google refused a file it had opened as empty, corrupted or malformed (a password-protected PDF does this).${files} Do not open that file with your file viewer again: it would end this session. If the task needs it, read it with a command instead (for a PDF, check whether it is encrypted and extract its text), and if it needs a password, say so and ask the person for it.${ran}]`;
}
class AgyStalled extends Error {}
class AgyStopped extends Error {}
/** A continued session's claim could not be saved right before its prompt: nothing was sent. */
class AgyBindingUnsaved extends Error {}

function detailOf(error: unknown): string {
  return redactErrorText(redactTokenLike(error instanceof Error ? error.message : String(error)), [], 300);
}

/**
 * Whether agy answered a steer's `session/prompt` with "a prompt is already running", its refusal to
 * take a second prompt (§4d-iii "Steering"), rather than another failure. agy 1.5.28 was measured
 * taking every second prompt; the wording of a refusal is not recorded, so this reads the busy
 * wording any agent uses for it. Anything else is a failure of a prompt agy may have run.
 */
export function busyRefusal(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof (error as { message?: unknown } | undefined)?.message === "string" ? (error as { message: string }).message : String(error);
  // agy 1.5.x while its running prompt has an answer pending (measured 2026-12-15 13:40:31, a notification steered
  // right after the person's answer was written): "Can't add this prompt to session …: the running prompt is waiting
  // for a permission or question answer; answer it or send session/cancel, then send this prompt again".
  return /\balready (?:running|in progress|active)\b|\bbusy\b|\bin progress\b|\bcan(?:'|no)t add this prompt\b|\bwaiting for a permission or question answer\b/i.test(message);
}

/** `model` is the route's model: a quota message naming it rests that model only. */
export function classifyAgyFailure(error: unknown, stderr: string, watchdogMs: number, model: string, now = Date.now()): AgyFailure {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT" || code === "EACCES") {
    return { status: 502, type: "api_error", unavailable: true, note: `agy spawn failed: ${code}`,
      message: `Antigravity CLI (agy) could not be started on the router host; install it, then ${AGY_SIGN_IN_HINT}.` };
  }
  if (error instanceof AgyGaveUp) {
    return { status: error.code === 429 ? 429 : 502, type: error.code === 429 ? "rate_limit_error" : "api_error", unavailable: true, requestSpecific: true, final: true,
      note: "agy gave up after its own retries", message: error.message };
  }
  if (error instanceof AgyStalled) {
    return { status: 529, type: "overloaded_error", unavailable: false, note: `agy silent ${Math.round(watchdogMs / 1000)}s; stopped`,
      message: `Antigravity reported nothing for ${Math.round(watchdogMs / 60_000)} minutes, so the turn was stopped.` };
  }
  if (error instanceof AgyModelMissing) return { status: 400, type: "invalid_request_error", unavailable: true, note: "model not offered", message: error.message };
  if (error instanceof AgyBusy) {
    // Never another model either: the conversation's agy may still be changing the same folder.
    return { status: 409, type: "invalid_request_error", unavailable: false, final: true, note: "conversation busy; not run beside its running turn",
      message: `${error.message} This request was not run beside it, so nothing was run for it. Wait for that turn to finish or stop it, then ask again.` };
  }
  if (error instanceof AgyBindingUnsaved) return { status: 503, type: "api_error", unavailable: true, note: "binding not saved; not sent", message: error.message };
  if (error instanceof AgySetupStalled) {
    // Nothing was prompted: the turn may still go elsewhere.
    return { status: 504, type: "api_error", unavailable: true, note: "agy setup stalled; stopped", message: `${error.message} The Antigravity agent was stopped before the task was sent; nothing was run.` };
  }
  if (isAcpAuthError(error)) {
    return { status: 401, type: "authentication_error", unavailable: true, note: "agy not signed in",
      message: `The Antigravity agent is not signed in: ${AGY_SIGN_IN_HINT}.` };
  }
  const evidence = rateLimitEvidence(error);
  const words = [evidence ?? "", stderr.slice(-4000)].filter(Boolean).join("\n");
  if (evidence || QUOTA_SPENT.test(stderr)) {
    const retryAfterMs = googleRetryDelayMs(words);
    const exhaustion = providerExhaustion(429, words, retryAfterMs, now) ??
      (QUOTA_SPENT.test(words) ? { reason: "quota_exhausted" as const, at: now, until: now + (retryAfterMs ?? QUOTA_REST_MS) } : undefined);
    const detail = redactErrorText(redactTokenLike(evidence ?? stderr.split(/\r?\n/).filter(Boolean).slice(-2).join(" ")), [], 300);
    if (exhaustion) {
      // Antigravity keeps a quota per model: "exhausted your quota on this model" leaves the
      // connection's other models (Claude beside Gemini) answering. Read from agy's own words only.
      const id = agyModelId(model).toLowerCase();
      const namesModel = !!id && words.split("\n").some((line) => /RESOURCE_EXHAUSTED|\b429\b|quota/i.test(line) && line.toLowerCase().includes(id));
      if (MODEL_SCOPED.test(words) || namesModel) {
        return { status: 429, type: "rate_limit_error", unavailable: true, note: "agy model quota exhausted", final: true,
          modelUnavailable: { reason: "quota_exhausted", at: exhaustion.at, until: exhaustion.until }, ...(retryAfterMs ? { retryAfterMs } : {}),
          message: `Antigravity quota for this model is used up: ${detail}` };
      }
      return { status: 429, type: "rate_limit_error", unavailable: true, note: "agy quota exhausted", final: true, exhaustion, ...(retryAfterMs ? { retryAfterMs } : {}),
        message: `Antigravity quota is used up: ${detail}` };
    }
    return { status: 429, type: "rate_limit_error", unavailable: true, note: "agy rate limited", ...(retryAfterMs ? { retryAfterMs } : {}),
      message: `Antigravity is rate limited: ${detail}` };
  }
  if (error instanceof AgyStopped) return { status: 502, type: "api_error", unavailable: false, note: "agy stopped the turn", message: error.message };
  const tail = redactErrorText(redactTokenLike(stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-3).join(" ")), [], 300);
  return { status: 502, type: "api_error", unavailable: false, note: `agy failed: ${detailOf(error)}`,
    message: `The Antigravity agent failed: ${detailOf(error)}${tail ? ` (${tail})` : ""}` };
}

// ---- Writing the answer ------------------------------------------------------------------------

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function errorBody(type: string, message: string): string {
  return JSON.stringify({ type: "error", error: { type, message } });
}

/** A piece of the answer held after an image run; `inline`, an image that turned out to be inside running text. */
type Held = Piece | { inline: PlacedImage };

function heldText(piece: Held): string {
  if (typeof piece === "string") return piece;
  return "inline" in piece ? piece.inline.markup : piece.markup;
}

/**
 * One Anthropic reply, streamed or buffered: the answer as text blocks, agy's progress lines as unsigned thinking blocks. A stream opens on its first
 * rendered byte, or after `holdMs` of silence with `message_start` and pings: until then a failure
 * is still an unwritten HTTP error the proxy can hand to a fallback.
 */
class Reply {
  /** The text streamed so far (rewritten links included), without the tail a possible link still holds back. */
  private streamed = "";
  /** The answer's text kept back instead of streamed (`withhold`); undefined when it streams. */
  private withheld: string | undefined;
  /** Everything pushed, as it came (links not rewritten). */
  private raw = "";
  /**
   * Rewrites the answer's links into the folder to Claude's own form (links.ts); none for a compaction's
   * summary. Handed on to the next response when this one ends on an image shown in place (`takeOver`).
   */
  private links: LinkRewriter | undefined;
  /**
   * Images shown where agy linked them (§4d-iii "Images in the conversation"): the open run of images
   * (links alone on their lines, only whitespace between them; `gap`, that whitespace) that this response
   * ends on, and what came after it, held for the next response. `closed` once something other than
   * whitespace or a fitting image came. `written`: a running-text image, its link already in the text.
   */
  private run: { image: PlacedImage; gap: string; written?: true }[] = [];
  private after: Held[] = [];
  private closed = false;
  /**
   * The open run's call holds no more of an image's kind: later images wait in `after`, and the card goes
   * out once text or a cut comes, not before the line of the image that did not fit is decided (red-team
   * round 1, 2026-12-11).
   */
  private full = false;
  /**
   * An image that opens its line in a paragraph whose running text links images (`inline`), with what
   * came after it on that line: words there make it running text too, the line's end makes it a line of
   * its own (red-team round 1, 2026-12-11: decided at once, a soft line break put the paragraph's card
   * mid-paragraph).
   */
  private candidate: Held[] | undefined;
  /** The links of the run this response ended on, as text: written back if the app refused its card. */
  private handedMarkup = "";
  /** Whitespace a continuation opened on, kept until words show whether it indents them. */
  private leadWs = "";
  /**
   * Images linked inside running text (other words on their line): their links stay in the text, and
   * their card goes out where the paragraph ends (a blank line, or anything but agy's text: a tool, a
   * thought, a card, the answer's end), not mid-sentence (2026-12-11).
   */
  private inline: PlacedImage[] = [];
  /** The text of the line being written (after its last line break), and the line breaks since its last word. */
  private lineSoFar = "";
  private breaks = 0;
  /** This response ended on its images: what the rewriter holds, and `after`, belong to the next one. */
  private handedOver = false;
  /** A response that goes on after images: blank lines that would open it are dropped. */
  private leading = false;
  bytes = 0;
  private open = false;
  /** The open streamed block's kind and index; `blocks` is the whole reply in order (the buffered body). */
  private kind: "text" | "thinking" | null = null;
  private index = -1;
  private readonly blocks: ({ type: "text"; text: string } | { type: "thinking"; thinking: string; signature: string } | { type: "tool_use"; id: string; name: string; input: unknown })[] = [];
  /** Whether the thinking block's last piece was a thought (its chunks run together) rather than a progress line. */
  private inThought = false;
  private hold: NodeJS.Timeout | undefined;
  private ping: NodeJS.Timeout | undefined;
  /** `message_start`'s input estimate: the session's last known context use (0 for a fresh one). */
  startInput = 0;
  /**
   * What this response says when it would end the turn with no text (`closingLine`): set by the card it follows
   * (the answer's images card: the files it showed). Claude Code asks again when a turn's last response shows
   * nothing ("[Your previous response had no visible output…]").
   */
  closing: string | undefined;
  private readonly res: http.ServerResponse;
  private readonly stream: boolean;
  private readonly model: string;
  readonly messageId = `msg_${crypto.randomBytes(12).toString("hex")}`;
  private readonly timings: { holdMs: number; pingMs: number };
  private readonly onOpen: () => void;
  /** Told the turn's current step as each progress line goes out, and null once the step is over (its tool settled, or agy writes its answer). */
  onStep: ((live: { line: string; step?: StepInfo } | null) => void) | undefined;
  /** Told when agy's own answer text arrives (a worker's card says it writes its answer). */
  onWrite: (() => void) | undefined;

  /**
   * `linkRoot`: the turn's folder, which the links of the answer's text are made relative to;
   * `deliverables`: where a link to one of agy's own brain-folder files is copied (deliverables.ts);
   * `place`: whether a link to an image is shown in place, as the app's SendUserFile (links.ts).
   */
  constructor(res: http.ServerResponse, stream: boolean, model: string, timings: { holdMs: number; pingMs: number }, onOpen: () => void, linkRoot?: string, deliverables?: Deliverables, place?: (file: string) => boolean) {
    this.links = linkRoot ? new LinkRewriter(linkRoot, deliverables, place) : undefined;
    this.res = res;
    this.stream = stream;
    this.model = model;
    this.timings = timings;
    this.onOpen = onOpen;
    if (stream) {
      this.hold = setTimeout(() => {
        if (!this.open) this.onOpen();
        this.start();
      }, timings.holdMs);
    }
  }

  get committed(): boolean {
    return this.open || this.res.headersSent;
  }

  /** The response is over (its end, or its failure, is written): its usage is the client's now. */
  get finished(): boolean {
    return this.res.writableEnded;
  }

  private write(chunk: string): void {
    if (this.res.writableEnded || this.res.destroyed) return;
    this.res.write(chunk);
    this.bytes += Buffer.byteLength(chunk);
  }

  private start(): void {
    if (this.open || !this.stream || this.res.headersSent || this.res.destroyed) return;
    this.open = true;
    clearTimeout(this.hold);
    this.res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    this.write(sse("message_start", { type: "message_start", message: {
      id: this.messageId, type: "message", role: "assistant", model: this.model, content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: this.startInput, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    } }));
    this.ping = setInterval(() => { if (mayPing(this.res)) this.write(sse("ping", { type: "ping" })); }, this.timings.pingMs);
  }

  /** Close the open block (a thinking block gets its empty signature first, as the ChatGPT translator does) and open a `kind` one. */
  private switchTo(kind: "text" | "thinking"): void {
    if (this.kind === kind) return;
    this.closeBlock();
    this.kind = kind;
    this.index++;
    this.write(sse("content_block_start", { type: "content_block_start", index: this.index,
      content_block: kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" } }));
  }

  private closeBlock(): void {
    if (!this.kind) return;
    // An unsigned thinking block still carries an empty signature, like the translated providers'
    // (`thinking.ts` drops it before a session moves to Claude).
    if (this.kind === "thinking") this.write(sse("content_block_delta", { type: "content_block_delta", index: this.index, delta: { type: "signature_delta", signature: "" } }));
    this.write(sse("content_block_stop", { type: "content_block_stop", index: this.index }));
    this.kind = null;
  }

  /**
   * The answer's own text (the history digest's): what was streamed, as the client holds it, and the
   * raw tail a possible link still holds back (`flush` settles it).
   */
  get text(): string {
    if (this.withheld !== undefined) return this.withheld;
    return this.streamed + (this.handedOver ? "" : this.links?.pending ?? "");
  }

  /**
   * The answer's text is kept back, not streamed, until `release` (a compaction's summary): Claude Code must
   * receive one well-formed `<summary>` block, which is known only once agy's answer, and a second attempt
   * at it, are over (`hasSummaryBlock`). `text` is what is kept; thinking lines stream as usual.
   */
  withhold(): void {
    if (this.withheld === undefined && !this.streamed && !this.raw) this.withheld = "";
  }

  /** Whether the text is being kept back (`withhold`). */
  get withholding(): boolean {
    return this.withheld !== undefined;
  }

  /** Send the text kept back, or `text` in its place (one of agy's attempts alone); the text streams from here on. */
  release(text?: string): void {
    const held = this.withheld;
    if (held === undefined) return;
    this.withheld = undefined;
    const out = text ?? held;
    if (!out) return;
    this.onStep?.(null);
    this.say(this.links ? this.links.feedPieces(out) : [out]);
  }

  /**
   * The answer's text as agy wrote it, before its links were rewritten: what a text agy recorded itself
   * (its transcript's finished answer) is compared with.
   */
  get rawText(): string {
    return this.raw;
  }

  /** The answer's own text. */
  push(piece: string): void {
    if (!piece) return;
    this.raw += piece;
    // The answer's text took the step away.
    this.onStep?.(null);
    this.onWrite?.();
    if (this.withheld !== undefined) {
      this.withheld += piece;
      return;
    }
    this.say(this.links ? this.links.feedPieces(piece) : [piece]);
  }

  /**
   * Settle the text a possible link holds back: the answer's text is over, or something else comes next.
   * Not once this response ended on its images: the next response goes on from there (`takeOver`).
   */
  flush(): void {
    if (this.links && !this.handedOver) this.say(this.links.flushPieces());
  }

  /**
   * The answer's settled pieces. Text streams, unless an image run is open: then it waits for the next
   * response, after the run's card. An image alone on its line (a list item's marker aside) opens a run,
   * or joins the open one when only whitespace came between them and the call still holds it
   * (`SEND_FILE_MAX` images and videos combined; svgs beside them). A link in a sentence is running
   * text: its link stays, and it waits for the paragraph's end (`inline`). Which one it is shows only once
   * its line goes on: words after it on the same line make the run's images on that line running text.
   */
  private say(pieces: readonly Held[]): void {
    for (const piece of pieces) {
      if (this.candidate) this.decide(piece);
      else if (this.run.length) this.holdAfter(piece);
      else if (typeof piece === "string") this.sayText(piece);
      else if ("inline" in piece) this.inlineImage(piece.inline);
      else {
        const lead = this.lineSoFar.replace(/^\s*(?:[-*+]|\d+[.)])(?=\s|$)/, "").trim();
        if (lead) this.inlineImage(piece);
        // After running-text images of the same paragraph: decided once its line ends (`candidate`).
        else if (this.inline.length) this.candidate = [piece];
        else {
          this.run = [{ image: piece, gap: "" }];
          this.closed = false;
          this.full = false;
        }
      }
    }
  }

  /**
   * A piece on the line of an image that opened it after running-text images (`candidate`): words make
   * the line's images running text; the line's end makes them a line of their own, shown with the
   * paragraph's running-text images in one card, theirs first.
   */
  private decide(piece: Held): void {
    const pending = this.candidate!;
    if (typeof piece !== "string") {
      pending.push(piece);
      return;
    }
    const nl = piece.indexOf("\n");
    const head = nl < 0 ? piece : piece.slice(0, nl);
    if (head.trim()) {
      this.candidate = undefined;
      this.say([...pending.map((one): Held => (typeof one === "string" || "inline" in one ? one : { inline: one })), piece]);
      return;
    }
    if (nl < 0) {
      pending.push(piece);
      return;
    }
    this.lineEnded();
    this.say([piece]);
  }

  /** The candidate's line ended with nothing but images on it: a line of its own. */
  private lineEnded(): void {
    const pending = this.candidate;
    if (!pending) return;
    this.candidate = undefined;
    this.openInline();
    this.say(pending);
  }

  /**
   * The running-text images open a run, as many as one call holds (`SEND_FILE_MAX` per kind); their
   * links are already written (`written`). Any beyond go in the next response's first card (`takeOver`).
   */
  private openInline(): void {
    const counts = new Map<string | undefined, number>();
    const take: PlacedImage[] = [];
    const keep: PlacedImage[] = [];
    for (const one of this.inline) {
      const kind = mediaKind(one.image);
      const n = counts.get(kind) ?? 0;
      if (n < SEND_FILE_MAX) {
        counts.set(kind, n + 1);
        take.push(one);
      } else keep.push(one);
    }
    this.inline = keep;
    this.run = take.map((image) => ({ image, gap: "", written: true as const }));
    this.closed = false;
    this.full = false;
  }

  /** Text written now; a blank line ends the paragraph, whose running-text images then open a run there. */
  private sayText(piece: string): void {
    for (let at = 0; at < piece.length; at++) {
      const c = piece[at]!;
      if (c !== "\n") {
        if (!/\s/.test(c)) this.breaks = 0;
        continue;
      }
      if (++this.breaks < 2 || !this.inline.length) continue;
      // The paragraph ended: the text up to here, then its images' card; the blank line and on wait for the next response.
      this.writeText(piece.slice(0, at));
      this.openInline();
      this.say([piece.slice(at)]);
      return;
    }
    this.writeText(piece);
  }

  /** An image inside running text: its link written as text, its card at the paragraph's end. */
  private inlineImage(image: PlacedImage): void {
    this.writeText(image.markup);
    this.breaks = 0;
    this.inline.push(image);
  }

  private writeText(text: string): void {
    if (!text) return;
    const nl = text.lastIndexOf("\n");
    this.lineSoFar = nl < 0 ? this.lineSoFar + text : text.slice(nl + 1);
    let shown = text;
    if (this.leading) {
      // The response goes on after images: it does not open on blank lines. Whitespace waits for the
      // words it may indent (red-team round 1, 2026-12-11: a chunk of spaces opening an indented code
      // block was dropped).
      if (!shown.trim()) {
        this.leadWs += shown;
        return;
      }
      shown = (this.leadWs + shown).replace(/^\s*\n/, "");
      this.leadWs = "";
      this.leading = false;
    }
    this.streamed += shown;
    this.append("text", shown);
  }

  /** A piece after the open run, held for the next response. */
  private holdAfter(piece: Held): void {
    const held = (): string => this.after.map(heldText).join("");
    if (typeof piece === "string") {
      if (!piece) return;
      const head = piece.split("\n")[0]!;
      if (!held().includes("\n") && head.trim()) {
        // Words after the run's last image on its line: the images on that line are running text (those
        // whose links are already written belong to a paragraph before, and stay).
        let from = 0;
        this.run.forEach((one, i) => {
          if (one.written) from = i + 1;
          else if (i > 0 && one.gap.includes("\n")) from = i;
        });
        if (from < this.run.length) {
          const moved: Held[] = this.run.slice(from).flatMap((one) => [...(one.gap ? [one.gap] : []), { inline: one.image }]);
          this.run = this.run.slice(0, from);
          const rest = [...moved, ...this.after];
          this.after = [];
          if (this.run.length) this.after = rest;
          else {
            this.closed = false;
            this.full = false;
            this.say(rest);
          }
          this.say([piece]);
          return;
        }
      }
      this.after.push(piece);
      if (piece.trim()) this.closed = true;
      return;
    }
    if (!("inline" in piece) && !this.closed) {
      const kind = mediaKind(piece.image);
      if (!this.full && this.run.filter((one) => mediaKind(one.image.image) === kind).length < SEND_FILE_MAX) {
        // Adjacent images go in one call; the whitespace between them stays with the run.
        const gap = held();
        this.after = [];
        this.run.push({ image: piece, gap });
        return;
      }
      // The call is full: the image waits for the next one, and the run stays open until its line is decided.
      this.full = true;
      this.after.push(piece);
      return;
    }
    this.closed = true;
    this.after.push(piece);
  }

  /** The paragraph ends here (something other than agy's text comes): its running-text images open a run. */
  endParagraph(): void {
    // An image line waiting to be decided ends there: a line of its own.
    if (this.candidate) {
      this.lineEnded();
      return;
    }
    if (this.run.length || !this.inline.length) return;
    this.openInline();
  }

  /** From now on the answer's image links stay text (an answer recovered whole: its images go at its end). */
  stopPlacing(): void {
    this.links?.stopPlacing();
  }

  /** Whether an image run is open: this response ends on its card once the answer moves on. */
  get placing(): boolean {
    return this.run.length > 0;
  }

  /** Whether the open image run is over (text or another run came after it): its card is due now. */
  get placeReady(): boolean {
    return this.run.length > 0 && this.closed;
  }

  /**
   * End this response on its image run: the run's files, for the card. What came after the run, and the
   * rewriter with whatever it holds back, go to the next response (`takeOver`).
   */
  handOver(): string[] {
    const files = this.run.map((one) => one.image.image);
    this.handedMarkup = this.run.map((one) => (one.written ? "" : one.gap + one.image.markup)).join("");
    this.run = [];
    this.closed = false;
    this.full = false;
    this.handedOver = true;
    return files;
  }

  /**
   * Go on from a response that ended on its images: its rewriter, and the text and images after them.
   * Whether that put any text of agy's in this response. `refused`: the app took the card's images not
   * (an error, or no result): their links are written back first, where they were, so the person has the
   * link at least. `placing`: whether images are still shown in place (no longer in plan mode, or once
   * the request stops offering SendUserFile): if not, the images already taken go out as their links
   * (red-team round 1, 2026-12-11).
   */
  takeOver(prev: Reply, opts: { refused: boolean; placing: boolean }): boolean {
    if (prev === this || !prev.handedOver) return false;
    this.links = prev.links;
    // agy's text so far, as it wrote it: a recovered answer adds only what was never sent (`unstreamed`).
    this.raw = prev.raw + this.raw;
    let after = prev.after;
    prev.after = [];
    // The line being written goes on; running-text images one call could not hold go in this response's first card.
    this.lineSoFar = prev.lineSoFar;
    this.breaks = prev.breaks;
    this.inline = prev.inline;
    prev.inline = [];
    this.leading = true;
    const before = this.streamed;
    if (opts.refused && prev.handedMarkup) this.say([prev.handedMarkup]);
    if (!opts.placing) {
      // Running-text images' links are already written; the rest's are written now.
      this.inline = [];
      after = [after.map(heldText).join("")];
    }
    if (this.inline.length) this.openInline();
    this.say(after);
    const said = this.streamed !== before;
    if (said) this.onStep?.(null);
    return said;
  }

  /**
   * An open image run that cannot be shown in place after all (the turn is cut, or its text recovered):
   * its links go out as text, as they were before, and so does what came after them. The files it took
   * are given back (`unplace`), so the answer's last images card may still show them.
   */
  dissolve(unplace: (file: string) => void): void {
    // Running-text images waiting for their paragraph's end: their links are already text.
    for (const one of this.inline) unplace(one.image);
    this.inline = [];
    // An image line not yet decided: its links as text.
    const pending = this.candidate;
    this.candidate = undefined;
    if (pending) {
      for (const piece of pending) if (typeof piece !== "string") unplace("inline" in piece ? piece.inline.image : piece.image);
      this.say([pending.map(heldText).join("")]);
    }
    if (!this.run.length) return;
    const run = this.run;
    const after = this.after;
    this.run = [];
    this.after = [];
    this.closed = false;
    this.full = false;
    for (const one of run) unplace(one.image.image);
    for (const piece of after) if (typeof piece !== "string") unplace("inline" in piece ? piece.inline.image : piece.image);
    const text = run.map((one) => (one.written ? "" : one.gap + one.image.markup)).join("") + after.map(heldText).join("");
    this.say([text]);
  }

  private append(kind: "text" | "thinking", piece: string): void {
    // A thought or a progress line ends the text before it: a link cut by it is not a link.
    if (kind === "thinking") this.flush();
    const last = this.blocks.at(-1);
    if (last && last.type === kind) {
      if (last.type === "text") last.text += piece;
      else last.thinking += piece;
    } else this.blocks.push(kind === "text" ? { type: "text", text: piece } : { type: "thinking", thinking: piece, signature: "" });
    if (!this.stream) return;
    this.start();
    this.switchTo(kind);
    this.write(sse("content_block_delta", { type: "content_block_delta", index: this.index,
      delta: kind === "text" ? { type: "text_delta", text: piece } : { type: "thinking_delta", thinking: piece } }));
  }

  /** Progress lines go into a thinking block, one per line, never into the answer text. */
  line(...lines: string[]): void {
    const text = stepLine(lines);
    // A plan's entry is the structured step "plan", worded as the entry's own text.
    const target = lines[0] === "Plan:" && text ? text.replace(/^[☐☑]\s*/u, "") : undefined;
    this.report(lines, text, target ? { kind: "plan", target } : undefined);
  }

  /** Detail lines in the thinking block that leave the live step as it is (a finished command's output). */
  detail(lines: string[]): void {
    if (lines.length) this.report(lines, undefined);
  }

  /**
   * A checklist (agy's `update_steps`) whose live step is entry `live` (none when every entry is done:
   * the live step is then cleared), not the first unchecked one `line` would pick.
   */
  checklist(lines: string[], live: number): void {
    const entry = live >= 0 ? lines[live] : undefined;
    this.report(["Plan:", ...lines], entry, entry ? { kind: "plan", target: entry.replace(/^[☐☑]\s*/u, "") } : undefined);
    if (!entry) this.onStep?.(null);
  }

  /**
   * The same checklist with another live entry (the step in progress moved between open entries): the
   * thinking block keeps the checklist it already shows, and only the live step follows.
   */
  checklistLive(lines: string[], live: number): void {
    const entry = live >= 0 ? lines[live] : undefined;
    if (entry) this.onStep?.({ line: entry, step: { kind: "plan", target: entry.replace(/^[☐☑]\s*/u, "") } });
    else this.onStep?.(null);
  }

  /**
   * A progress line whose live step is `step` (`text`: the older mods' one-line form, `info`: the structured
   * one) while the thinking block keeps `line`. A null `step` is a line that ends the live step instead.
   */
  stepped(line: string, step: { text: string; info?: StepInfo } | null): void {
    this.report([line], step?.text, step?.info);
    if (!step) this.onStep?.(null);
  }

  /**
   * agy's own thought, as it streams. It joins the same thinking block as the progress lines, in arrival
   * order: chunks of one thought run together as agy wrote them, and a thought that follows a progress
   * line starts on a new line. Never answer text (`text`, the history digest, stays the answer's).
   */
  thought(piece: string): void {
    if (piece) this.flush();
    const last = this.blocks.at(-1);
    const continuing = last?.type === "thinking";
    // A thought that opens a block, or follows a progress line, has no use for the blank space agy leads with.
    const text = continuing && this.inThought ? piece : piece.trimStart();
    if (!text) return;
    const joined = continuing && !this.inThought && !last.thinking.endsWith("\n");
    this.inThought = true;
    this.append("thinking", `${joined ? "\n" : ""}${text}`);
  }

  private report(lines: string[], step: string | undefined, info?: StepInfo): void {
    this.flush();
    const last = this.blocks.at(-1);
    // A thought may already end on a line break; a progress line never leaves a blank one.
    const continuing = last?.type === "thinking" && !last.thinking.endsWith("\n");
    this.inThought = false;
    this.append("thinking", `${continuing ? "\n" : ""}${lines.join("\n")}`);
    if (step) this.onStep?.({ line: step, ...(info ? { step: info } : {}) });
  }

  /** The live step is cleared (a card goes out, or nothing is left to show). */
  endStep(): void {
    this.onStep?.(null);
  }

  /**
   * The live step alone, with no line in the thinking block: what the turn falls back to between tools
   * (the plan's entry in progress, else agy's latest thought), or null to clear it.
   */
  live(now: { line: string; step?: StepInfo } | null): void {
    this.onStep?.(now);
  }

  /**
   * A tool call for Claude Code to run itself: only the router's own question card (agy's
   * `ask_question` as AskUserQuestion). The open block is closed first; the call is one whole block.
   */
  toolUse(id: string, name: string, input: unknown): void {
    this.flush();
    // Another card never goes out with an image run open (the turn shows the run first); were one left, its links stay text.
    this.dissolve(() => {});
    this.blocks.push({ type: "tool_use", id, name, input });
    this.onStep?.(null);
    if (!this.stream) return;
    this.start();
    this.closeBlock();
    this.index++;
    this.write(sse("content_block_start", { type: "content_block_start", index: this.index, content_block: { type: "tool_use", id, name, input: {} } }));
    this.write(sse("content_block_delta", { type: "content_block_delta", index: this.index, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }));
    this.write(sse("content_block_stop", { type: "content_block_stop", index: this.index }));
  }

  stop(): void {
    clearTimeout(this.hold);
    clearInterval(this.ping);
  }

  /**
   * `usage` is what the client is told: the conversation's size, not the turn's spend (`contextUsage`).
   * `stopReason` is `tool_use` when the reply ends on the router's question card.
   */
  done(usage: { input: number; output: number; cached?: number }, stopReason: "end_turn" | "tool_use" = "end_turn"): void {
    // Text still kept back goes out with the end (a summary nothing checked: `release` sends what was kept).
    this.release();
    this.flush();
    // An image run still open at the response's end (the turn shows a run before it ends, so only on a
    // path that does not) keeps its links as text rather than losing them.
    this.dissolve(() => {});
    this.stop();
    // Claude Code keeps `message_start`'s input_tokens when `message_delta` says 0 (2026-12-10, its
    // transcript: a continuation after a card that handed agy nothing new was recorded as input = the
    // start's estimate of the whole context, plus that context again as the cache read — 493k for agy's
    // 273k, and an autocompact). So a context that is all cache read still says one fresh token.
    const cachedIn = usage.cached ?? 0;
    const freshIn = usage.input > 0 || cachedIn <= 0 ? usage.input : 1;
    const out = { input_tokens: freshIn, output_tokens: usage.output, cache_read_input_tokens: cachedIn - (freshIn - usage.input), cache_creation_input_tokens: 0 };
    // A response with nothing to show (the answer ended on its images card, a card's result that needs no
    // more) has no content blocks, as Claude's own end after a tool result: an empty text block would be
    // refused by Anthropic once the conversation goes to a Claude model (2026-12-11).
    if (this.stream) {
      this.start();
      // A stream opened only now (a response with nothing before its end) gets no keep-alive: its ping
      // timer would outlive the response (2026-12-11: a late result's 200 left one running for good).
      this.stop();
      this.closeBlock();
      this.write(sse("message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: out }));
      this.write(sse("message_stop", { type: "message_stop" }));
      if (!this.res.writableEnded) this.res.end();
      return;
    }
    const body = JSON.stringify({
      id: this.messageId, type: "message", role: "assistant", model: this.model, content: this.blocks,
      stop_reason: stopReason, stop_sequence: null, usage: out,
    });
    if (!this.res.headersSent && !this.res.destroyed) this.res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) }).end(body);
    this.bytes = Buffer.byteLength(body);
  }

  /** A failure written to the client: an SSE error once the stream is open, else an HTTP error. */
  fail(status: number, type: string, message: string, headers: Record<string, string>): void {
    // A summary kept back is not sent with a failure (Claude Code gets the error alone).
    this.withheld = undefined;
    this.stop();
    const body = errorBody(type, message);
    if (this.open) {
      this.write(sse("error", JSON.parse(body)));
      if (!this.res.writableEnded) this.res.end();
      return;
    }
    if (this.res.headersSent || this.res.destroyed) return;
    this.res.writeHead(status, { "content-type": "application/json", ...headers, "content-length": String(Buffer.byteLength(body)) }).end(body);
    this.bytes = Buffer.byteLength(body);
  }
}

// ---- The adapter -------------------------------------------------------------------------------

export type AgyOutcome = {
  status: number;
  bytes: number;
  note: string;
  usage?: RequestUsage;
  stopReason?: string;
  messageId?: string;
  /** agy's context after the response, as its usage told Claude Code (`RequestRecord.context`). */
  context?: number;
  exhaustion?: ProviderExhaustion;
  /** This model's own quota is spent; the caller rests the model, not the connection. */
  modelUnavailable?: ModelUnavailable;
  /** The request's content was refused: nothing rests. */
  requestSpecific?: true;
  /**
   * Set when nothing was written and the provider could not take the turn (not signed in, quota
   * spent, agy missing) before agy acted: the caller may hand the turn to a fallback, or write `body`.
   */
  unwritten?: { status: number; body: string; headers: Record<string, string> };
  /** Unwritten because this provider cannot take the turn at all (a tool loop, no task text): agy never ran. */
  declined?: true;
  /**
   * The turn's model calls were each reported through `onCall` (agy's conversation database,
   * generations.ts): how many, and the turn's totals for display. `usage` then holds only what those
   * calls did not account for (usually nothing), so no token is counted twice.
   */
  calls?: { n: number; total: RequestUsage };
};

export type AgentTimings = {
  /** How long a stream stays unwritten while agy is silent (kept under the ~180 s Claude Code waits). */
  holdMs: number;
  pingMs: number;
  /** After a cancel, how long the prompt has to end before its process is killed. */
  settleMs: number;
  /** A turn on which agy reports nothing for this long is cancelled and failed. */
  watchdogMs: number;
  /** How long a request waits for its conversation's previous turn before it fails busy (`AgyBusy`). */
  lockWaitMs: number;
  /**
   * How long a compaction waits for its conversation's running turn before it writes the summary from
   * the transcript in a throwaway session instead of in the conversation's own agy session.
   */
  compactionWaitMs: number;
  /**
   * How long agy's own `/compact` may run. It writes the summary Claude Code waits for (10 s for a
   * 15-turn, 30k-token conversation, 2026-12-10; Claude's own compactions through the router take 50 to
   * 125 s), or runs after a summary written on request has gone out; the conversation stays locked
   * meanwhile, so the person's next message waits.
   */
  compactMs: number;
  /** How long one setup request (`initialize`, `session/new`, a config or mode change) may take before agy is stopped. */
  setupMs: number;
  idleMs: number;
  maxIdle: number;
  /** How long an idle process whose agy left commands running in the background (a dev server) is kept, from its turn's end. */
  backgroundMs: number;
  /** How often agy's conversation database is read for the turn's finished model calls. */
  callPollMs: number;
  /**
   * How long a turn waits for the person to answer agy's question in Claude Code's card before the
   * question is withdrawn (agy itself sets no deadline: one held 240 s was still answered, 2026-12-09).
   */
  questionMs: number;
  /** The least time between two task cards of one turn: a list that changes sooner waits for a later boundary. */
  taskCardGapMs: number;
  /**
   * How long a turn waits for Claude Code to send the result of a task card (it runs one at once).
   * Past that the card is withdrawn and agy's turn cancelled, as when the person stops the turn.
   */
  taskCardMs: number;
  /**
   * How long one of agy's MCP calls to the app's tools (relay.ts) waits for Claude Code's result before
   * it answers "still waiting" with a call id for `wait_for_app`: under agy's 180 s MCP call limit.
   */
  appCallSliceMs: number;
  /**
   * How long a turn waits for Claude Code to send the result of a steer point (it runs the mod's
   * do-nothing tool at once). Past that the point is withdrawn and agy's turn cancelled.
   */
  steerMs: number;
  /**
   * How long agy keeps working after its client left while the person had a message queued, waiting for
   * Claude Code's "send now" resend of the cut request with that message joined on. The person's Stop
   * (the mod's word) ends the wait at once.
   */
  sendNowMs: number;
  /**
   * How long after agy took a request in, or after its turn ended, the same request again (exactly the
   * same messages) is Claude Code's retry of it rather than a new turn. Claude Code resends a request
   * whose response it lost within seconds: in the router's request log (2026-12-08 to 12-11) the next
   * request of a conversation came 0–1 s after a 529, 502 or dropped connection and 9–17 s after a
   * 429 (15 cases, none later). Past the window an identical request is the person's own rerun (after a
   * rewind) and runs. While the first still runs, its retry always waits for it.
   */
  retryWindowMs: number;
  /**
   * How long `delegate_worker(s)` waits for a quick worker's report before telling agy the workers run
   * on in the background (their reports come to it as a message). Optional: `DEFAULT_DELEGATE_WAIT_MS`.
   */
  delegateWaitMs?: number;
};

export const AGENT_TIMINGS: AgentTimings = { holdMs: 170_000, pingMs: 15_000, settleMs: 20_000, watchdogMs: 10 * 60_000, lockWaitMs: 10 * 60_000, compactionWaitMs: 60_000, compactMs: 180_000, setupMs: SETUP_TIMEOUT_MS, idleMs: 10 * 60_000, maxIdle: 8, backgroundMs: 2 * 60 * 60_000, callPollMs: 2_000, questionMs: 30 * 60_000, taskCardGapMs: 3_000, taskCardMs: 2 * 60_000, appCallSliceMs: DEFAULT_MCP_WAIT_MS, steerMs: 30_000, sendNowMs: 5_000, retryWindowMs: 120_000 };

/** Who a request belongs to, as the proxy knows it. */
export type AgentRequest = {
  /** `X-Claude-Code-Session-Id`. */
  session?: string;
  /** `x-claude-code-agent-id`: present on a subagent's request only. */
  agentId?: string;
  /** The router's `requestConversationKey`. */
  conversation?: string;
  compaction?: boolean;
  /**
   * The working directory the session's own main-session requests named: where a request that names
   * none and says nothing of a worktree runs. Claude Code 2.1.339 names one on a subagent's request
   * too (its environment block, in a `system` message after the deferred-tools notice), so this is
   * the fallback for a client that does not.
   */
  sessionCwd?: string;
  /**
   * Told each of the turn's model calls as agy finishes it (read from agy's conversation database):
   * the caller logs it as a row of its own. Without it, the turn is one row with agy's totals.
   */
  onCall?: (call: AgyCall) => void;
  /**
   * The person's Claude Code permission mode for this session, as the ClaudeRipple mod reported it just
   * before the request (`default`, `acceptEdits`, …); absent when the mod said nothing.
   */
  permissionMode?: string;
  /**
   * The mod's report made just before this very request (for the session's current turn) said
   * `bypassPermissions`. The only evidence that lets agy run without its terminal sandbox (`unsandboxed`):
   * a `bypassPermissions` remembered from an earlier report (`permissionMode` without this) is taken as
   * Claude Code's `auto`, agy's `auto` with its sandbox on (`ordinaryAgyMode`; security round 2026-12-16).
   */
  bypassReported?: true;
  /**
   * The Claude Code turn this request belongs to, as the ClaudeRipple mod reported it just before the
   * request (its `turnId`); absent when the mod said nothing (an older mod). A card notes it, so a Stop
   * that names another turn leaves the card alone (`AgyPool.steerStop`).
   */
  turnId?: string;
};

type TurnEvent =
  | { update: SessionNotification["update"] }
  /** `unshown`: denied because what it would do is too large to show the person in full. */
  | { permission: RequestPermissionRequest; decision: PermissionDecision; unshown?: true }
  /** A permission request for the person to answer on Claude Code's card; agy waits for `respond`. */
  | { permission: RequestPermissionRequest; decision: "ask"; respond: (choice: PermissionChoice) => void; card: { mapping: QuestionMapping; deny: string; detail?: string } }
  | { question: ElicitRequest; respond: (answer: ElicitResponse) => void }
  /** agy called one of the Claude app's tools (relay.ts): Claude Code runs the real one; agy's MCP call waits. */
  | { relay: RelayRequest }
  /** agy delegated workers that start as Claude Code's own background agents (`Agent` calls); agy's delegate call waits. */
  | { launch: LaunchRequest }
  /** The mod said the person sent a message mid-turn (`AgyPool.steerSignal`): the signal's number this turn. */
  | { steer: number }
  /** A delegated worker ended with no wait of agy's on it (`SteerHost.workers`): its report may be due. */
  | { workers: true }
  /**
   * agy spoke for the session after refusing a steer while its running prompt ran (`heldSteers`): it is
   * past what made it refuse (an answer it had not read yet), so the held words are tried again now.
   */
  | { retryHeld: true }
  /**
   * A prompt's end: `gen`, which of the turn's prompts it is (a steer is a second prompt while the first
   * runs, which then ends at once); `rest`, how many of them still run; `older`, whether one launched
   * before it still runs (agy taking a steer ends the prompt before it at once, so it had not taken this one).
   */
  | { answer: PromptResponse; gen: number; rest: number }
  | { error: unknown; gen: number; rest: number; older: boolean };

/**
 * What of agy's needs a card of its own in Claude Code: its question or permission request, which waits
 * for the person (`person`), or its call to one of the Claude app's tools (`app`). The app's task list
 * card never goes out before one, and one queued behind such a card unanswered bounds its wait
 * (red-team round 2, 2026-12-10).
 */
/** agy's updates that put something in the response other than its text: an open image run goes out before them. */
const RUN_CUTS: ReadonlySet<string> = new Set(["agent_thought_chunk", "tool_call", "tool_call_update", "plan"]);

function cardNeed(event: TurnEvent): "person" | "app" | undefined {
  if ("question" in event || "card" in event) return "person";
  if ("relay" in event || "launch" in event) return "app";
  return undefined;
}

/** An ordered event queue a turn reads with a deadline. */
class Events {
  private items: TurnEvent[] = [];
  private wake = Promise.withResolvers<void>();
  private watchers: { pick: (event: TurnEvent) => boolean; found: (event: TurnEvent) => void }[] = [];
  push(event: TurnEvent): void {
    this.items.push(event);
    this.wake.resolve();
    this.notify(event);
  }
  /** Put an event back at the front: it is read again first (a card went out before it). */
  unshift(event: TurnEvent): void {
    this.items.unshift(event);
    this.wake.resolve();
    this.notify(event);
  }
  /** Whether an event `pick` takes is queued unread. */
  has(pick: (event: TurnEvent) => boolean): boolean {
    return this.items.some(pick);
  }
  /** Settles with the first event `pick` takes that is queued unread, now or once one is. */
  queued(pick: (event: TurnEvent) => boolean): Promise<TurnEvent> {
    const now = this.items.find(pick);
    if (now) return Promise.resolve(now);
    const seen = Promise.withResolvers<TurnEvent>();
    this.watchers.push({ pick, found: seen.resolve });
    return seen.promise;
  }
  private notify(event: TurnEvent): void {
    if (!this.watchers.length) return;
    this.watchers = this.watchers.filter((watcher) => {
      if (!watcher.pick(event)) return true;
      watcher.found(event);
      return false;
    });
  }
  async next(ms: number, signal: AbortSignal): Promise<TurnEvent | "timeout" | "aborted"> {
    if (signal.aborted) return "aborted";
    if (!this.items.length) {
      let timer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;
      const outcome = await Promise.race([
        this.wake.promise.then(() => "ready" as const),
        new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), ms); }),
        new Promise<"aborted">((resolve) => { onAbort = () => resolve("aborted"); signal.addEventListener("abort", onAbort, { once: true }); }),
      ]);
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener("abort", onAbort);
      if (outcome !== "ready") return outcome;
    }
    const event = this.items.shift()!;
    if (!this.items.length) this.wake = Promise.withResolvers<void>();
    return event;
  }
}

type TurnEnd =
  | { kind: "done"; answer: PromptResponse }
  | { kind: "failed"; error: unknown }
  | { kind: "cancelled"; settled: boolean }
  | Asked;

/**
 * The turn ends this response on one of the router's cards, which Claude Code runs itself; `resume`
 * reads the rest of the turn into another reply (the response to the request that brings the card's
 * result). A question card (`mapping`): agy asked the person, its prompt waits for `respond`. A task
 * card (`auto`): agy's task list changed; agy works on meanwhile, and Claude Code sends the card's
 * result at once (`results`).
 */
type Asked = {
  kind: "question";
  /** The card's tool calls: one AskUserQuestion for a question; TodoWrite, TaskCreate / TaskUpdate calls, or the app's update_plan, for a task list. */
  calls: ToolCall[];
  /** A question's mapping back onto agy's schema; none for a task card. */
  mapping?: QuestionMapping;
  /** A card Claude Code runs at once, with no one to answer it (a task card, or the Write of agy's plan before its approval card). */
  auto?: true;
  /** The auto card is the Write of agy's plan into Claude Code's plan file; its approval card follows only once that succeeded. */
  saving?: true;
  /**
   * The auto card is only the desktop app's task list (`update_plan`): progress, nothing agy waits on.
   * Its result not coming in time drops the card, never agy's turn (red-team round 1, 2026-12-10).
   */
  listOnly?: true;
  /**
   * The app's `SendUserFile` with the images agy's answer linked, where it linked them (`inPlace`) or
   * after the answer (§4d-iii "Rendering"): its result goes nowhere, and no result in time drops it
   * quietly (the turn withdrawn, agy's session kept).
   */
  images?: true;
  /** The images card is one shown where agy linked them, mid-answer: its result goes on with the answer, never ends it. */
  inPlace?: true;
  /**
   * agy's delegated workers as Claude Code's own `Agent` calls, run in the background (§4d-iii "Workers as
   * Claude's agents"): Claude Code starts them at once, its result answers agy's waiting delegate call in the
   * router's words, and agy's answer goes on. No result in time withdraws it quietly, as an images card.
   */
  launch?: true;
  /**
   * A list card's, asked once its result is overdue: settles once agy can go no further without Claude
   * Code — its prompts are all over (`over`), or it waits on a question or permission request (`person`)
   * or an app tool call (`app`) queued behind the card (red-team round 2, 2026-12-10).
   */
  stuck?(): Promise<"over" | "person" | "app">;
  /**
   * A plan card: agy's prompt ended on its plan, which the card shows for approval; `answer` is that
   * prompt's end. `resume` then prompts agy again — to implement it, to revise it — or ends the turn.
   */
  plan?: { text: string; answer: PromptResponse };
  /** A permission card: what agy asks to do (the card is an AskUserQuestion like a question's). */
  permission?: string;
  /**
   * A relayed call (relay.ts): agy's tool name and the real Claude Code tool it runs as. agy waits on its
   * MCP call; `results` hands it Claude Code's result, `respond({action: "cancel"})` tells it the card was withdrawn.
   */
  relay?: { tool: string; real: string };
  /** A relayed call: whether agy's MCP call got the result (`RelayRequest.taken`). */
  taken?: Promise<boolean>;
  /** A steer point: the mod's do-nothing tool, whose result brings the person's mid-turn message. */
  steerPoint?: true;
  /**
   * No card: the client left while the person had a message queued, and the turn waits briefly for
   * Claude Code's "send now" resend (`AgyPool.steered`); `cut` is the left request's newest message (`cutOf`).
   */
  held?: { cut: string[] };
  /**
   * Hand agy the person's words and images as another prompt of this turn (a steer): into its running
   * prompt, or, when that already ended, as the next one. Messages the person sent before now are
   * answered by it. `have`: called once agy shows it has the steer (it sent a protocol message once the
   * prompts before it were over, or the words handed nothing); never when agy refused it or exited first.
   */
  steer?(blocks: ContentBlock[], have?: () => void): void;
  respond(answer: ElicitResponse): void;
  /** Claude Code's results for the card's calls, by call id (a task card reads the ids TaskCreate gave). */
  results?(results: ReadonlyMap<string, QuestionReply>): void;
  resume(reply: Reply, signal: AbortSignal): Promise<TurnEnd>;
  /** Settled when agy's prompt ends (answered, failed, or agy exited): the question has no one left to answer. */
  ended: Promise<void>;
};

/** The images of agy's answer still to show (`SendUserFile`), and how they are recorded as shown once the app took them. */
type ImagesToShow = { files: string[]; shown(): void };

/** What became of a tool agy started or asked to run, as `onAct` is told: its call id; `denied`, the person or the mode refused it. */
type ToolFate = { id?: string; denied?: true };

/**
 * A turn that shows agy's images with the app's SendUserFile (§4d-iii "Images in the conversation"):
 * `place` takes an image the answer links, to be shown where it is linked; `unplace` gives one back (its
 * run was written as text after all); `shownFor` records a card's files as shown once the app took
 * them; `take` is the images the answer linked whose place is not known, for the card at its end.
 */
type ImagesHost = { place(file: string): boolean; unplace(file: string): void; shownFor(files: readonly string[]): () => void; take(): ImagesToShow };

/** How a permission request is answered: at once, or (`ask`) on Claude Code's card, `ask` itself where no card can ask. */
type Decision = PermissionDecision | { ask: PermissionDecision };

/**
 * A request that can show agy's task list as a task card: which task tools it offers, the conversation's
 * list (TaskCreate's ids), and for the desktop app's list (`update_plan`) whether the app took one in
 * this conversation already (`shown`; `taken` records it).
 */
type TaskHost = { tools: TaskTools; book: TaskBook; shown: boolean; taken(): void };

/**
 * A plan-mode request that can show agy's plan as Claude Code's plan approval card: Claude Code's plan
 * file, and how the turn leaves plan mode once the person approves (agy's mode set for what follows).
 */
type PlanHost = { file: string; approve(signal: AbortSignal): Promise<void> };

/**
 * A main session's turn, where the person's mid-turn messages reach agy (§4d-iii "Steering"): the mod's
 * signals by number (`listen`; `count`, how many came; `covered`, how many a delivered steer answered,
 * raised by `cover`), and `hold`, the left request's newest message when a "send now" resend of it may
 * follow (the person queued a message this turn); `released`, the client left and the turn is
 * cancelled, not held: its delegated workers stop now.
 */
type SteerHost = {
  listen(signal: (count: number) => void): () => void;
  count(): number;
  covered(): number;
  cover(upTo: number): void;
  hold(): { cut: string[] } | undefined;
  released(reason: unknown): void;
  /**
   * The session's delegated workers: a report that ends with no wait of agy's on it goes into the running
   * prompt as a steer, as Claude hears of a background agent's end mid-turn.
   */
  workers?: { listen(heard: () => void): () => void; due(except: ReadonlySet<string>): { text: string; jobs: string[] } | undefined; delivered(jobs: readonly string[]): void };
};

/** A main turn's view of its session's workers (`SteerHost.workers`). */
function workerFeed(bridge: WorkerBridge, session: string, told: readonly string[] = []): NonNullable<SteerHost["workers"]> {
  return {
    listen: (heard) => bridge.listen(session, heard),
    // Never the reports this turn's own task tells (a notification turn): agy has them in its prompt.
    due: (except) => bridge.dueForSteer(session, new Set([...except, ...told])),
    delivered: (jobs) => bridge.delivered(session, jobs),
  };
}

/** Which request a turn's outcome is written for: the first, then each request that brings an answer. */
type Segment = { deliver(outcome: AgyOutcome): void; fail(error: unknown): void };

/**
 * A bound conversation continued although its history is not what the session holds (`continuation`):
 * why, for the log; the router's note around the task; the images of the turns it tells; and whether it
 * bundles earlier turns into the prompt (the record's `opening` then marks them, as for a replay).
 */
type Continuation = { why: string; note: (task: string) => string; images: ContentBlock[]; bundled: boolean; told: boolean };

/** What wakes a turn waiting on a card's result. */
type Wake =
  | { kind: "answer"; res: http.ServerResponse; json: Record<string, unknown>; who: AgentRequest; replies: QuestionReply[]; segment: Segment; /** A "send now" resend: what it added. */ added?: { text: string; images: ContentBlock[] }; /** The answering request's model and effort. */ chosen?: Chosen }
  | { kind: "abandon"; reason: string; acknowledge: boolean };

/**
 * A turn suspended on one of the router's cards (pool `questions`): its calls' ids, how a question's
 * answers map back onto agy's schema, and how it is woken. `answer` is undefined once the turn was
 * woken already.
 */
/** The model and effort a request asked for (the person may switch either while a card is out). */
type Chosen = { model: string; effort: string | undefined };

type PendingQuestion = QuestionWait & {
  readonly mapping?: QuestionMapping;
  /** `messagesHash` of the request whose response carried the card: the same request again is a retry. */
  readonly askedBy: string;
  /** A held turn (`Asked.held`): what Claude Code's "send now" resend of the left request added, if `json` is one. */
  resent?(json: Record<string, unknown>, who: AgentRequest): { text: string; images: ContentBlock[] } | undefined;
  answer(res: http.ServerResponse, json: Record<string, unknown>, who: AgentRequest, replies: QuestionReply[], added?: { text: string; images: ContentBlock[] }, chosen?: Chosen): Promise<AgyOutcome> | undefined;
  /** The card's response written again (the same id, text and questions) for a retry whose first response was lost. */
  reissue(res: http.ServerResponse, json: Record<string, unknown>): AgyOutcome;
  /**
   * Book a task card's results (the ids TaskCreate gave) without answering the card: the person's new
   * words withdrew it, but Claude Code did run its calls (red-team 2026-12-10).
   */
  record(replies: readonly QuestionReply[]): void;
};

/** How many answered cards' ids a conversation's record keeps (`Binding.answered`). */
const ANSWERED_KEEP = 64;

/** How many relayed calls a conversation's record keeps open (`Binding.relayOpen`). */
const RELAY_OPEN_KEEP = 16;

type OpenRelay = NonNullable<Binding["relayOpen"]>[number];

/** The relayed calls open on a record: `relayOpen`, and a record's open card (`question`) when it is one. */
function openRelays(record: Binding | undefined): OpenRelay[] {
  const open = [...(record?.relayOpen ?? [])];
  const question = record?.question;
  if (question && isRelayToolId(question) && !open.some((entry) => entry.id === question)) open.push({ id: question });
  return open;
}

/**
 * The relayed results agy has not demonstrably received that the prompt running it now tells first
 * (§4d-iii "Open results"): each call open on the record not recorded as answered, its result as the
 * request carries it (anywhere in its history) or as the record kept it, and — outside a compaction —
 * any relayed result in the newest message the record does not know (a record from before
 * `relayOpen`). `gone`: open calls with nothing to tell (answered meanwhile, or a result neither the
 * request nor the record holds), which leave the record. Read under the conversation's lock, so two
 * overlapping copies of a request tell a result once (red-team round 2, 2026-12-10).
 */
function relayDue(record: Binding | undefined, messages: unknown, compaction: boolean): { ids: string[]; lines: string[]; gone: string[] } {
  const answered = new Set(record?.answered ?? []);
  const names = relayCalls(messages);
  const ids: string[] = [];
  const lines: string[] = [];
  const gone: string[] = [];
  for (const entry of openRelays(record)) {
    if (answered.has(entry.id)) {
      gone.push(entry.id);
      continue;
    }
    const reply = cardReplyAnywhere(messages, entry.id);
    const line = reply ? relayToldLine(names.get(entry.id) ?? entry.real, reply) : entry.told;
    if (line) {
      ids.push(entry.id);
      lines.push(line);
    } else if (!compaction) gone.push(entry.id);
  }
  if (!compaction) {
    for (const reply of cardReplies(messages, isRelayToolId)) {
      if (answered.has(reply.toolUseId) || ids.includes(reply.toolUseId) || gone.includes(reply.toolUseId)) continue;
      ids.push(reply.toolUseId);
      lines.push(relayToldLine(names.get(reply.toolUseId), reply));
    }
  }
  return { ids, lines, gone };
}

/** How many steers agy refused are tried again within one prompt's reading once agy next speaks (`retryHeld`). */
const HELD_RETRY_MAX = 5;

/**
 * The router's closing line for a turn whose last response would show nothing though agy did something (it acted,
 * or the response follows a card): Claude Code then asks the model again with "[Your previous response had no
 * visible output…]" (2026-12-11 b1dfdd2b and 2026-12-12 8e6afa58, after agy's images card; 2026-12-16 cdede7db, a
 * notification turn of a worker agy stopped), where Claude itself ends with a sentence. `files`: what the answer's
 * images card showed. Never says "Sent" for files the app did not show (`notSentLine`), nor "Done" for a turn whose
 * only tools the person denied (`notRunLine`).
 */
export function closingLine(files?: readonly string[]): string {
  if (files?.length) return `✓ Sent: ${files.map((file) => path.basename(file)).join(", ")}`;
  return "✓ Done.";
}

/** The closing line of a turn whose images card the app did not show (an error result): nothing is claimed sent. */
export function notSentLine(files: readonly string[]): string {
  return `✗ Not shown: ${files.map((file) => path.basename(file)).join(", ")}`;
}

/** The closing line of a turn that ended without text after the person denied what agy asked to run, and nothing else ran. */
export function notRunLine(titles: readonly string[]): string {
  const lines = titles.slice(0, 3).map((title) => `✗ Not run: ${title.replace(/\s+/g, " ").trim().slice(0, 200)}`);
  return titles.length > 3 ? `${lines.join("\n")}\n✗ Not run: ${titles.length - 3} more` : lines.join("\n");
}

/** The visible line of a notification-only turn agy was told already, or whose workers agy stopped (`notesAlready`). */
export function notesLine(items: readonly { dropped?: true; elsewhere?: true; label?: string }[] | undefined, count: number): string {
  const lines = (items ?? []).map((item) => `✓ ${item.elsewhere ? "Passed to the session that took this work over" : item.dropped ? "Stopped" : "Already reported"}${item.label ? `: ${item.label}` : ""}`);
  const unique = [...new Set(lines)];
  return unique.length ? unique.join("\n") : `✓ ${count} background notification${count === 1 ? "" : "s"} already reported.`;
}

/** What agy is told when a task card's result arrives after its turn was cut, in the router's own words. */
const CARRY_ON = "Carry on with your task where you left off. Your previous turn was interrupted before it finished: check what already ran before repeating any step.";

/** How a continued session is told a mid-turn message of the person's that never reached it (`Binding.steerPending`). */
export const STEER_UNTOLD = "The person added while you were working (it did not reach you before your turn was interrupted): ";

/** Where documents the person attached are put for agy to read: the router host's temp folder, owner-only. */
export const ATTACHMENTS_DIR = path.join(os.tmpdir(), "clauderipple-agy-attachments");

/**
 * How long a session's staged documents are kept after its last use (swept at router start). A session's end
 * is no sign the person is done with it: Resume switches end one session and bring it back later, so its
 * folder goes only once no request of it has used it for a week (red-team round 2, 2026-12-11).
 */
export const ATTACHMENTS_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

/** The session folder name for a request that names no Claude Code session. */
const NO_SESSION = "(no session)";

/** Whether `stat` is owned by the router's user (always, where the platform has no user ids). */
const ownedByMe = (stat: fs.Stats): boolean => typeof process.getuid !== "function" || stat.uid === process.getuid();

/**
 * A folder of the router's own: made owner-only if missing; one that exists must be a real folder (not a
 * link) of the router's user, and is made owner-only. Anything else is refused: the temp folder may be
 * shared with other users, who could have put a folder or link there first.
 */
function ownFolder(dir: string): void {
  try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || !ownedByMe(stat)) throw new Error(`${dir} is not a folder of this user's`);
  if ((stat.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
}

/** The owner-only folder a Claude Code session's documents are staged in (`saveDocuments`). */
export function attachmentsDirOf(session: string, root = ATTACHMENTS_DIR): string {
  return path.join(root, crypto.createHash("sha256").update(session).digest("hex").slice(0, 24));
}

/**
 * Puts attached documents on disk for agy (`attachments`) in the session's own folder, named by their
 * content's hash (the same document is one file), readable by the router's user only (0700 folders, 0600
 * files). A name already there is reused only when it is a regular file of the router's user with the
 * document's size; anything else there gets the document under a new name. Returns their paths.
 */
export function saveDocuments(documents: readonly { mediaType: string; data: Buffer }[], session: string, root = ATTACHMENTS_DIR): string[] {
  ownFolder(root);
  const dir = attachmentsDirOf(session, root);
  ownFolder(dir);
  const paths = documents.map((document) => {
    const name = crypto.createHash("sha256").update(document.data).digest("hex").slice(0, 24);
    const extension = documentExtension(document.mediaType);
    let file = path.join(dir, `${name}${extension}`);
    let there: fs.Stats | undefined;
    try { there = fs.lstatSync(file); } catch { there = undefined; }
    if (there && there.isFile() && ownedByMe(there) && there.size === document.data.length) return file;
    if (there) file = path.join(dir, `${name}-${crypto.randomBytes(6).toString("hex")}${extension}`);
    const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
    fs.writeFileSync(temp, document.data, { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, file);
    return file;
  });
  usedNow(dir);
  return paths;
}

/** The folder's time is its last use, which the sweep goes by (a reused file writes nothing). */
function usedNow(dir: string): void {
  const now = new Date();
  try { fs.utimesSync(dir, now, now); } catch { /* gone meanwhile: the next use makes it again */ }
}

/**
 * The documents of the conversation's earlier messages, staged again where a later turn still carries them
 * but their file is gone (a sweep, a temp-folder cleanup, an earlier router's end-of-session removal): agy was
 * told their paths when they were attached and may read them again now. Each goes back under the name it was
 * told, its content's hash; a name taken by anything else is left alone. The folder's last use is now. How many.
 */
export function restageDocuments(documents: readonly { mediaType: string; data: Buffer }[], session: string, root = ATTACHMENTS_DIR): number {
  if (!documents.length) return 0;
  ownFolder(root);
  const dir = attachmentsDirOf(session, root);
  ownFolder(dir);
  let written = 0;
  for (const document of documents) {
    const file = path.join(dir, `${crypto.createHash("sha256").update(document.data).digest("hex").slice(0, 24)}${documentExtension(document.mediaType)}`);
    try { fs.lstatSync(file); continue; } catch { /* missing: staged again below */ }
    const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
    fs.writeFileSync(temp, document.data, { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, file);
    written++;
  }
  usedNow(dir);
  return written;
}

/** A session's staged documents removed (tests and manual cleanup; a session's end keeps them). Whether a folder was removed. */
export function dropAttachments(session: string, root = ATTACHMENTS_DIR): boolean {
  const dir = attachmentsDirOf(session, root);
  try {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || !ownedByMe(stat)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  } catch { return false; }
}

/**
 * At router start: session folders no request has used for `maxAgeMs` go (their time is their last use:
 * `saveDocuments`, `restageDocuments`). Only folders of the router's user in a root of its own. How many.
 */
export function sweepAttachments(root = ATTACHMENTS_DIR, maxAgeMs = ATTACHMENTS_MAX_AGE_MS, now = Date.now()): number {
  let swept = 0;
  try {
    const top = fs.lstatSync(root);
    if (!top.isDirectory() || !ownedByMe(top)) return 0;
    for (const entry of fs.readdirSync(root)) {
      const dir = path.join(root, entry);
      try {
        const stat = fs.lstatSync(dir);
        if (!ownedByMe(stat) || now - stat.mtimeMs <= maxAgeMs) continue;
        fs.rmSync(dir, { recursive: true, force: true });
        swept++;
      } catch { /* gone meanwhile */ }
    }
  } catch { /* no root yet */ }
  return swept;
}

/**
 * What agy is told for Claude Code's "send now" resend of a turn that was cut: only the words the person
 * added (the session holds the rest), and, in the router's words, that the turn was cut.
 */
/** The person's new message after they stopped agy's turn, as the continued session hears it: the router's note of the stop first. */
export function afterStopTask(words: string): string {
  const note = "(The person stopped your previous turn before it finished. Check what already ran before repeating any step.)";
  // Claude Code's own stop note is told in the router's words above instead: the caller passes the
  // person's words without its note blocks (`personText`), never with the same words they typed removed.
  const own = words.trim();
  return own ? `${note}\n\n${own}` : note;
}

/**
 * What agy is told when Claude Code resends a request whose turn failed on the router's side after agy took
 * it in (`Binding.resend`): the session already holds the request and everything agy did on it, so it is
 * told only that the turn was cut, why, and which tools it had started — those ran, and are not run again.
 */
export function resendTask(resend: { why: string; started: readonly string[] }): string {
  const started = resend.started.length
    ? `What you had started then already ran (or may still be running), so do not run any of it again; check its results or state first:\n${resend.started.map((title) => `- ${title}`).join("\n")}`
    : "Check what already ran before repeating any step: nothing of it is to run twice.";
  return `(Your previous turn on this same request was cut on the router's side before it finished: ${resend.why}. The request came again, with nothing new in it.)\n\n${started}\n\nThen go on with the task from where you were and finish your answer.`;
}

/**
 * What a fresh agy session is told for a resend (`resendTask`) whose cut session agy could not reopen: it
 * never saw the request, so it gets the task itself, and that an earlier session already worked on it and may
 * have run tools, which are not to be run twice.
 */
export function resendFreshTask(task: string, resend: { why: string; started: readonly string[] }): string {
  const started = resend.started.length
    ? `Tools it had started then may already have run (or may still be running), so check the files and the state they changed before repeating any of them:\n${resend.started.map((title) => `- ${title}`).join("\n")}`
    : "Check what already ran before repeating any step: nothing of it is to run twice.";
  return `${task}\n\n(Another session of yours already worked on this request but cannot be reopened; its turn was cut on the router's side: ${resend.why}. You are starting the request again here.)\n\n${started}`;
}

export function sendNowTask(words: string): string {
  const note = "(I sent this while you were working, which interrupted your previous turn before it finished. Check what already ran before repeating any step.)";
  return words ? `${words}\n\n${note}` : note;
}

/**
 * The person's words and images a card's result request hands agy as a steer: the messages Claude Code
 * handed over mid-turn (`queuedWords`), then, beside a steer point's result (`typed`), the words a "send
 * now" joined on (no interrupt note: that is an Esc), its images too when it brought no words
 * (red-team round 2, 2026-12-10: an image-only "send now" was accepted and its image discarded).
 */
export function steerWords(messages: unknown, typed: boolean): { text: string; images: ContentBlock[] } | undefined {
  const queued = queuedWords(messages);
  const joined = typed && !interruptNoted(messages);
  const own = joined ? personText(messages) : "";
  const images: ContentBlock[] = queued?.images ?? (joined && !carriesQueued(messages) ? taskImages(messages) : []);
  const text = [queued?.text ?? "", own].filter(Boolean).join("\n\n");
  return text || images.length ? { text, images } : undefined;
}

/** `pool.answered`'s key for a request whose answer was taken, by its messages' hash (card ids never look like it). */
const requestKey = (hash: string): string => `request:${hash}`;

/** A request's messages, hashed exactly: a client's retry of a request sends them unchanged. */
function messagesHash(messages: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(messages ?? null)).digest("hex");
}

/**
 * What a turn does: Claude Code's compaction (`compaction`: the router's own summary request over the
 * transcript, for a throwaway session; `personal`: the person's /compact instructions), or the person's
 * task with its history.
 */
type TurnWork =
  | { compaction: string; who: AgentRequest; parts?: { prefix: Turn[]; instruction: string }; personal?: string }
  | { task: string; /** The router's line naming the message's attached files (`attachedNote`), told after the task. */ attached?: string; images: ContentBlock[]; history: Turn[]; /** The history as a replay tells it (`shownHistory`). */ shown?: Turn[]; who: AgentRequest; resume?: true; /** Claude Code's resend of a request whose turn the router cut after agy started work (`Binding.resend`): `task` is the request's own task, for a fresh session that never saw it (`resendFreshTask`). */ resent?: { task: string; why: string; started: string[] }; /** The router's question cards this request answers. */ cards?: string[]; /** Cards among them whose queued message the task already carries (`Binding.steerPending`'s `cards`). */ steerTold?: string[]; /** The workers whose reports the task tells (a notification turn): delivered once agy took it in. */ notified?: string[]; /** Claude Code's compaction summary the notification came joined to: a replay tells it before the reports. */ noticeSummary?: string; /** The task ids of Claude Code's notifications the task tells (`notificationTurn`): kept on the record once agy took it in. */ notes?: string[]; /** Claude Code's notifications beside the request's other content (`notificationsBeside`), told after the task (its last part): kept on the record (`notes`) once agy took it in. */ beside?: { text: string; ids: string[] } };

/**
 * What agy is told when the person's answer to its question arrives after the question's turn is
 * gone (a router restart cut it, or it was withdrawn): each card's answers in the router's own words
 * (`answerLines`; `questions` are the cards' questions by id, `cardQuestions`), and whatever the
 * person wrote beside them. Claude Code's result text itself never reaches agy: it carries Claude
 * Code's own instructions to its model.
 */
export function answeredTask(replies: readonly QuestionReply[], typed: string, questions: ReadonlyMap<string, readonly string[]> = new Map()): string {
  const parts = replies.map((reply) => {
    // A permission card whose request is gone: whatever the answer, what agy asked to do did not run.
    const asked = questions.get(reply.toolUseId) ?? [];
    const action = asked.length === 1 ? permissionAction(asked[0]!) : undefined;
    if (action !== undefined) {
      const chose = reply.isError || !reply.text ? undefined : answerLines(reply.text, asked)[0]?.replace(/^"[^"]*": /, "");
      return chose ? `Your request to ${action} lapsed before my answer (${chose}) reached you, so it did not run. Ask again if you still need it.` : `I closed your request to ${action} without allowing it, so it did not run.`;
    }
    if (reply.isError || !reply.text) return "I closed your question without answering it.";
    const lines = answerLines(reply.text, asked);
    return lines.length ? `My answer to your question:\n${lines.join("\n")}` : "I answered your question, but the answer could not be passed on to you. Ask me again if you still need it.";
  });
  return [...parts, ...(typed ? [typed] : [])].join("\n\n");
}

/** The usage of two parts of a turn, added. */
function addUsage(a: RequestUsage | undefined, b: RequestUsage): RequestUsage {
  return a ? { input: a.input + b.input, cached: a.cached + b.cached, output: a.output + b.output } : b;
}

/** Updates that only a prompt agy took in produces: its reply, thoughts, tool calls and plan. */
const TURN_CONTENT = new Set(["user_message_chunk", "agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan"]);

/** Two prompts of one turn as one end: the second's, with both prompts' usage. */
function addAnswers(first: PromptResponse, second: PromptResponse): PromptResponse {
  const a = (first as { usage?: Record<string, unknown> }).usage;
  const b = (second as { usage?: Record<string, unknown> }).usage;
  if (!a || !b) return b ? second : { ...second, ...(a ? { usage: a } : {}) } as PromptResponse;
  const n = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  const usage: Record<string, unknown> = { ...b };
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) if (typeof a[key] === "number" || typeof b[key] === "number") usage[key] = n(a[key]) + n(b[key]);
  return { ...second, usage } as PromptResponse;
}

function usageOf(answer: PromptResponse): RequestUsage | undefined {
  const u = (answer as { usage?: Record<string, unknown> }).usage;
  if (!u || typeof u !== "object") return undefined;
  const n = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0);
  // agy's own split (measured 2026-12-09): `outputTokens` already includes thoughts.
  return { input: n(u.inputTokens), cached: n(u.cachedReadTokens), output: n(u.outputTokens) };
}

/** A flat figure for one image handed to agy (a screenshot's pixels cost about this, whatever its bytes). */
const IMAGE_TOKENS = 1500;

/**
 * Rough tokens of what a prompt hands agy: its text (4 characters a token) plus `IMAGE_TOKENS` per
 * image. Claude Code's system prompt, tool schemas and the images' base64 never reach agy, so none of
 * it counts.
 */
export function handedTokens(blocks: ContentBlock[]): number {
  let tokens = 0;
  for (const block of blocks) {
    if (block.type === "text") tokens += Math.ceil(block.text.length / 4);
    else if (block.type === "image") tokens += IMAGE_TOKENS;
  }
  return tokens;
}

/**
 * What Claude Code is told a turn used. agy's PromptResponse `usage` sums every model call of the
 * turn (one question measured 195k input + 3.5M cached), which Claude Code would read as the size
 * of the conversation. The client gets the conversation's size instead: agy's own context use
 * (`usage_update.used`, which counts the answer) less the answer's estimate as input, the answer's
 * estimate as output, nothing cached. Without a report (`used` unknown or 0) the request's own
 * estimate stands in.
 */
export function contextUsage(used: number | undefined, answer: string, requestTokens: number, handed?: number): { input: number; output: number; cached: number; ctx: number } {
  const output = Math.ceil(answer.length / 4);
  const context = used !== undefined && used > 0 ? Math.max(0, used - output) : requestTokens;
  // Claude Code also adds a turn's usage to its cost record: all of the context as fresh input billed
  // every turn at an input price (a Neon session showed $7.29, 2026-12-09). Only what this turn handed
  // agy is new; the rest is the conversation agy already holds, told as a cache read. The sum, which
  // Claude Code reads as the conversation's size, is unchanged.
  const input = handed === undefined ? context : Math.min(context, Math.max(0, Math.ceil(handed)));
  return { input, output, cached: context - input, ctx: context + output };
}

/**
 * The record a Claude Code session forked from another holds of its parent's agy session (the person
 * edited a message and resent it; `messages` are the fork's, up to the edited message). A fork is an edit,
 * never Claude Code's "send now", a resume or a message after a stop, so the cut and interrupted marks go:
 * its turn is told as any rewind is (`continuation`: the point it went back to, what followed withdrawn, the
 * person's message in full). What the parent's later turns left pending names things the edit withdrew: a
 * steer or notification agy never received, a question or plan card, a relayed result kept for agy (its card
 * or message must be in the fork's history, else it is dropped), so none of it reaches agy.
 */
export function forkedRecord(record: Binding, messages: unknown): Binding {
  const history = forkHistory(messages);
  const holds = (ids: readonly string[]): boolean => ids.every((id) => history.toolIds.has(id));
  const next: Binding = { ...record };
  // The cut turn the edit withdraws is still told as one (`continuation`), though the marks that would resume it go.
  if (record.interrupted !== undefined) next.cutBefore = true;
  delete next.cut;
  delete next.interrupted;
  const steers = record.steerPending?.filter((one) => {
    if (one.cards?.length) return holds(one.cards);
    if (one.notes?.length) return one.notes.every((id) => history.noteKeys.has(id));
    const words = one.text.replace(/\s+/g, " ").trim();
    if (!words && !one.images.length) return false;
    return (!words || history.text.includes(words)) && (!one.images.length || history.hasImages(one.images));
  });
  if (steers?.length) next.steerPending = steers;
  else delete next.steerPending;
  const relays = record.relayOpen?.filter((entry) => holds([entry.id]));
  if (relays?.length) next.relayOpen = relays;
  else delete next.relayOpen;
  if (next.question && !holds([next.question])) delete next.question;
  if (next.planWrite && !holds([next.planWrite.id])) delete next.planWrite;
  return next;
}

export class AntigravityAgentAdapter {
  readonly name: string;
  private readonly cfg: AntigravityCliProvider;
  private readonly log: Logger;
  private readonly pool: AgyPool;
  private readonly timings: AgentTimings;
  private readonly routerPort: number | undefined;
  /** Where a main-session turn's current step is kept for the mod's band (progress.ts). */
  private readonly progress: AgentProgress | undefined;
  /** Optional worker bridge letting main-session `agy` delegate to ClaudeRipple workers via the mod. */
  private readonly workers: WorkerBridge | undefined;
  /** agy's conversations folder, where each session's model calls are read (generations.ts). */
  private readonly conversations: string;
  /** agy's artifact folder, the one place it may write while Claude Code is in plan mode. */
  private readonly brain: string;
  /** The router's guard folder (guard.ts) every agy process gets with `--add-dir`; none in tests. */
  private readonly guard: string | undefined;
  /** The guard folder could not be written: logged once, and processes start without it. */
  private guardWarned = false;
  /**
   * Where the person's Claude skills are offered to agy from (skills.ts): the router's folder for its
   * per-directory skill folders, and Claude Code's config folder they are read from. None in tests.
   */
  private readonly skills: { root: string; claudeDir: string } | undefined;
  /**
   * The home whose `.claude/projects` transcripts tell a forked Claude Code session's parent
   * (`forkParent`); none in tests that do not set one, which then never look for forks.
   */
  private readonly claudeHome: string | undefined;

  constructor(name: string, cfg: AntigravityCliProvider, log: Logger, pool: AgyPool, options: { routerPort?: number; timings?: Partial<AgentTimings>; progress?: AgentProgress; workers?: WorkerBridge; conversations?: string; brain?: string; guard?: string; skills?: { root: string; claudeDir: string }; claudeHome?: string } = {}) {
    this.name = name;
    this.cfg = cfg;
    this.log = log;
    this.pool = pool;
    this.routerPort = options.routerPort;
    this.progress = options.progress;
    this.workers = options.workers;
    this.conversations = options.conversations ?? agyConversationsDir();
    this.brain = options.brain ?? agyBrainDir();
    this.guard = options.guard;
    this.skills = options.skills;
    this.claudeHome = options.claudeHome;
    this.timings = { ...AGENT_TIMINGS, ...(options.timings ?? {}) };
  }

  /**
   * One `agy acp` process, with the guard folder that refuses agy's own subagents (guard.ts) when
   * the router has one; a guard that cannot be written is logged once and left out.
   */
  private async startAgy(cli: string, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal, options: { elicitation?: boolean; workers?: boolean; claudeSkills?: boolean } = {}): Promise<AgySession> {
    // `workers`: the process has the ripple worker tools (a main session), which its subagent refusal
    // names; `claudeSkills`: a turn's process is offered the person's Claude skills (a throwaway
    // compaction is not).
    const { workers, claudeSkills, ...start } = options;
    const skillsOn = claudeSkills === true && !!this.skills && this.cfg.claudeSkills !== false;
    const skills = skillsOn ? this.claudeSkillsFolder(cwd) : undefined;
    const common = { ...start, ...(skills ? { skills } : {}) };
    let session: AgySession;
    // The provider allows agy's own subagents: no guard (§4d-iii "Native subagents").
    if (this.cfg.nativeSubagents === true) {
      session = await AgySession.start(cli, cwd, env, signal, this.timings.setupMs, { ...common, nativeSubagents: true });
    } else {
      let guard: string | undefined;
      if (this.guard) {
        // A process without the worker tools has its own folder, whose refusal does not name them.
        const dir = workers === false ? soloGuardDir(this.guard) : this.guard;
        guard = ensureGuard(dir, process.platform, workers !== false);
        if (!guard && !this.guardWarned) {
          this.guardWarned = true;
          this.log.warn(`agy ${this.name}: the guard folder ${dir} could not be written; agy's own subagents are not refused`);
        }
      }
      session = await AgySession.start(cli, cwd, env, signal, this.timings.setupMs, { ...common, ...(guard ? { guard } : {}) });
    }
    // Started without the folder (it could not be written): marked as without skills, so the next turn
    // restarts it with the mount once the folder can be written (red-team round 2, 2026-12-11).
    session.claudeSkills = skillsOn && skills !== undefined;
    return session;
  }

  /**
   * The folder of the person's Claude skills for `cwd` (skills.ts), written now from what Claude Code
   * has on disk; undefined when there are none or it cannot be written. agy reads the folder's skills
   * again at each prompt (measured 2026-12-11: a skill added, one removed and one edited between two
   * prompts of one warm process were all followed), so a warm process is brought up to date by calling
   * this before each turn. The folder is passed even when there are no skills (`.agents/skills` empty),
   * so a process started with none follows a skill added later.
   */
  private claudeSkillsFolder(cwd: string): string | undefined {
    if (!this.skills) return undefined;
    try {
      const found = collectClaudeSkills(cwd, this.skills.claudeDir);
      return syncSkillsFolder(this.skills.root, cwd, found.skills);
    } catch (error) {
      this.log.warn(`agy ${this.name}: the Claude skills could not be offered (${detailOf(error)})`);
      return undefined;
    }
  }

  /** The agy turns in progress on this provider (kept by its pool, which outlives an adapter rebuilt by a config save). */
  activeTurns(): AgyTurnInfo[] {
    return [...this.pool.turns];
  }

  /** Title requests waiting for agy's title of a conversation whose turn is running, by binding key. */
  private readonly titleWaiters = new Map<string, (() => void)[]>();

  /**
   * The key of a conversation's record, carrying over a record kept under a per-model key by a router
   * from before 2026-12-10 (one per model of this connection; the newest wins).
   */
  private keyOf(conversation: string): string {
    const key = conversationKey(this.name, conversation);
    this.pool.store.adopt(key, (this.cfg.models ?? []).map((model) => legacyBindingKey(this.name, model.id, conversation)));
    return key;
  }

  /**
   * agy's own title for a main session's conversation, for Claude Code's title request.
   * While that conversation's turn is running and agy has not named it yet (agy does about a second
   * into the first prompt), waits up to `waitMs` for it. Undefined when agy gave none.
   */
  async titleFor(session: string, waitMs: number): Promise<string | undefined> {
    const key = this.keyOf(`main\0${session}`);
    const known = this.pool.store.get(key)?.title;
    if (known || waitMs <= 0 || !this.pool.locked(key)) return known;
    await new Promise<void>((resolve) => {
      const wake = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        // Given up on: this waiter leaves the list (the title's arrival clears the rest).
        const left = (this.titleWaiters.get(key) ?? []).filter((other) => other !== wake);
        if (left.length) this.titleWaiters.set(key, left);
        else this.titleWaiters.delete(key);
        resolve();
      }, waitMs);
      this.titleWaiters.set(key, [...(this.titleWaiters.get(key) ?? []), wake]);
    });
    return this.pool.store.get(key)?.title;
  }

  /** Nothing ran and nothing is written: the caller may offer the turn to a fallback, or write `body`. */
  private decline(status: number, type: string, message: string, note: string): AgyOutcome {
    const body = errorBody(type, message);
    return { status, bytes: 0, note, declined: true, unwritten: { status, body, headers: { "content-type": "application/json" } } };
  }

  /** Answer before anything ran: a request this provider cannot take. Never a fallback. */
  private refuse(res: http.ServerResponse, status: number, type: string, message: string, note: string): AgyOutcome {
    const body = errorBody(type, message);
    res.writeHead(status, { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) }).end(body);
    return { status, bytes: Buffer.byteLength(body), note };
  }

  /**
   * The mark of a turn the router cut after agy started work (`Binding.resend`) when `hash` is that request
   * sent again within `retryWindowMs` of the cut, the same window as the duplicate check (`sentBefore`): later
   * it is the person's own rerun after a rewind, a new turn that gets its task. Undefined for any other.
   */
  private resendOf(record: Binding | undefined, hash: string): NonNullable<Binding["resend"]> | undefined {
    const mark = record?.resend;
    return mark && record.historyDigest === null && mark.hash === hash && Date.now() - mark.at <= this.timings.retryWindowMs ? mark : undefined;
  }

  /**
   * A request that was answered before and is sent again (Claude Code retries a request whose response
   * it lost): the request a card went out on, or one carrying the answer to a card agy already took.
   * It gets what the first one got — the card again, the turn's recorded reply — or, where that cannot
   * be given again (the turn was cut, the router restarted), an honest refusal. agy never gets the
   * answer twice: what it did with it is not run again. Undefined for any other request.
   *
   * `fresh`: the request carries words or images of the person's beside the answer. That is a new turn
   * in the same conversation, never a resend: after the person stops the turn an answer started, Claude
   * Code joins the answer's message, its interrupt note and the next message into one user message, so
   * the old result rides along as history (2026-12-10 review: the new message got the old reply or a 409).
   */
  private async sentBefore(res: http.ServerResponse, json: Record<string, unknown>, model: string, key: string, fresh: boolean, notes?: { ids: string[]; items?: readonly NoteItem[] }): Promise<AgyOutcome | undefined> {
    const replies = cardReplies(json.messages);
    const started = Date.now();
    for (;;) {
      const waiting = this.pool.questions.get(key) as PendingQuestion | undefined;
      // The open card's own answer is the turn's to take.
      if (waiting && replies.some((reply) => waiting.ids.includes(reply.toolUseId))) return undefined;
      // A held turn sent no card to give again (`QuestionWait.held`).
      if (waiting && !waiting.held && waiting.askedBy === messagesHash(json.messages)) return waiting.reissue(res, json);
      // The same messages again are a resend however much of the person's own they carry. Other messages
      // that carry the person's words beside a taken answer are a new turn, and the answer is history.
      const hash = messagesHash(json.messages);
      // The same messages are a retry only within `retryWindowMs` of agy taking them in or of their turn's
      // end (always while that turn runs); later they are the person's own rerun after a rewind, a new turn.
      const recent = (at: number | undefined): boolean => at !== undefined && Date.now() - at <= this.timings.retryWindowMs;
      const byHash = this.pool.answered.get(key)?.get(requestKey(hash));
      const taken = (byHash && (byHash.kind === "running" || recent(byHash.at)) ? byHash : undefined)
        ?? (fresh ? undefined : replies.map((reply) => this.pool.answered.get(key)?.get(reply.toolUseId)).find(Boolean));
      // A request whose turn failed on the router's side after agy started work: its resend continues that
      // agy session, told what already ran (`run`, `Binding.resend`), never a 409.
      if (taken?.kind === "resumable") return undefined;
      if (!taken) {
        const record = this.pool.store.get(key);
        if (this.resendOf(record, hash)) return undefined;
        if ((record?.answeredBy?.includes(hash) && !byHash && recent(record.answeredAt?.[hash])) || (!fresh && replies.some((reply) => record?.answered?.includes(reply.toolUseId)))) {
          return this.answeredBefore(res, "the router restarted since, so the reply it got cannot be sent again");
        }
        return undefined;
      }
      if (taken.kind === "running") {
        // The turn that took the answer is still going: its outcome is this request's too.
        const left = this.timings.lockWaitMs - (Date.now() - started);
        let timer: NodeJS.Timeout | undefined;
        let onClose: (() => void) | undefined;
        const outcome = await Promise.race([
          taken.changed.then(() => "changed" as const),
          new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), Math.max(0, left)); }),
          new Promise<"gone">((resolve) => { onClose = () => resolve("gone"); res.once("close", onClose); }),
        ]);
        clearTimeout(timer);
        res.off("close", onClose!);
        if (outcome === "gone") return { status: 0, bytes: 0, note: "client closed; it resent an answer agy already took, whose turn was still running" };
        if (outcome === "timeout") return this.answeredBefore(res, "the turn that took it is still running", 409);
        continue;
      }
      if (taken.kind === "asked") {
        if (waiting?.ids.includes(taken.next)) return waiting.reissue(res, json);
        return this.answeredBefore(res, "agy then asked another question, which is no longer open");
      }
      if (taken.kind === "cut") {
        // A notification-only turn whose notifications agy was told (`notes`) has nothing to refuse: ends 200, agy not run.
        const record = this.pool.store.get(key);
        if (notes && this.notesTold(notes, record)) return this.notesAlready(res, json, model, record, notes.ids.length, key, notes.items);
        return this.answeredBefore(res, taken.reason);
      }
      const reply = new Reply(res, json.stream === true, model, this.timings, () => {});
      if (taken.text) reply.push(taken.text);
      // A worker's report goes out again as its `SubagentHandback` call (§4d-iii "Worker reports"): as text
      // alone it would vanish once more. Not offered by this request after all, the text alone, as before.
      const handback = taken.handback !== undefined && offersHandback(json) ? taken.handback : undefined;
      if (handback !== undefined) reply.toolUse(handbackToolId(), HANDBACK_TOOL, { message: handback });
      reply.done(taken.usage, handback !== undefined ? "tool_use" : "end_turn");
      this.log.info(`agy ${this.name}: a resent answer to agy's question got the turn's recorded reply again; agy not run`);
      return { status: 200, bytes: reply.bytes, stopReason: handback !== undefined ? "tool_use" : "end_turn", messageId: reply.messageId, note: "resent answer to agy's question: the turn's recorded reply sent again; agy not run" };
    }
  }

  /**
   * Claude Code's result for the Write of agy's plan, arriving after its turn is gone: saved, the
   * approval card (ExitPlanMode) goes out now, its verdict resuming the session as a late one; not
   * saved, the plan (as the Write carried it, from the request's own history) is shown as text under
   * `PLAN_NOT_SAVED` and the turn ends. agy is not run. Sent again, the request gets the same kind of
   * reply: nothing is recorded, since nothing ran.
   */
  private latePlanWrite(res: http.ServerResponse, json: Record<string, unknown>, model: string, result: QuestionReply, record: Binding): AgyOutcome {
    const reply = new Reply(res, json.stream === true, model, this.timings, () => {});
    const usage = { input: record.used ?? 0, output: 0, cached: 0 };
    if (!result.isError) {
      const exit = planExitCall();
      reply.toolUse(exit.id, exit.name, exit.input);
      reply.done(usage, "tool_use");
      this.log.info(`agy ${this.name}: Claude Code saved agy's plan after its turn was gone; the plan approval card goes out now (card ${exit.id}), agy not run`);
      return { status: 200, bytes: reply.bytes, stopReason: "tool_use", messageId: reply.messageId, note: "agy's plan saved after its turn was gone: plan approval card sent; agy not run" };
    }
    let plan = "";
    for (const message of Array.isArray(json.messages) ? json.messages as { role?: unknown; content?: unknown }[] : []) {
      if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
      for (const block of message.content as { type?: unknown; id?: unknown; input?: unknown }[]) {
        if (block?.type === "tool_use" && block.id === result.toolUseId) plan = String((block.input as { content?: unknown } | undefined)?.content ?? "").trim();
      }
    }
    reply.push(plan ? `${PLAN_NOT_SAVED}\n\n${plan}\n` : PLAN_NOT_SAVED);
    reply.done(usage);
    this.log.warn(`agy ${this.name}: Claude Code did not save agy's plan (its result came after the turn was gone); the plan is shown as text, agy not run`);
    return { status: 200, bytes: reply.bytes, stopReason: "end_turn", messageId: reply.messageId, note: "agy's plan not saved after its turn was gone: shown as text; agy not run" };
  }

  /** The `message` input of a `SubagentHandback` tool_use in the request's history (`id`), trimmed. */
  private handbackMessage(messages: unknown, id: string): string | undefined {
    if (!Array.isArray(messages)) return undefined;
    for (const message of messages as { role?: unknown; content?: unknown }[]) {
      if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
      for (const block of message.content as { type?: unknown; id?: unknown; input?: unknown }[]) {
        if (block?.type !== "tool_use" || block.id !== id) continue;
        const text = (block.input as { message?: unknown } | undefined)?.message;
        if (typeof text === "string" && text.trim()) return text.trim();
      }
    }
    return undefined;
  }

  /**
   * Whether every notification of a notification-only turn (`notificationTurn`) was told to this session before
   * (`Binding.notes`) or is not told at all (a worker agy stopped: `dropped`), so there is nothing to run agy for.
   */
  private notesTold(notes: { ids: string[]; items?: readonly { id: string; dropped?: true }[] }, record: Binding | undefined): boolean {
    const dropped = new Set(notes.items?.filter((item) => item.dropped).map((item) => item.id));
    return !!notes.ids.length && notes.ids.every((id) => dropped.has(id) || record?.notes?.includes(id));
  }

  /** Notifications of workers agy stopped that this request holds: not told to agy (`NoteItem.dropped`), logged. */
  private logDropped(...found: ({ items: readonly { dropped?: true; elsewhere?: true }[] } | undefined)[]): void {
    const all = found.flatMap((one) => one?.items ?? []);
    const away = all.filter((item) => item.elsewhere).length;
    const count = all.filter((item) => item.dropped).length - away;
    if (count) this.log.info(`agy ${this.name}: ${count} notification${count === 1 ? "" : "s"} of workers agy stopped; not told to agy`);
    if (away) this.log.info(`agy ${this.name}: ${away} notification${away === 1 ? "" : "s"} of workers a forked session took over; kept for that session's agy, not told here`);
  }

  /** A notification-only turn's notifications not told before: what agy is told (`text`); `ids` all of them, kept once agy took it in. */
  private notesNew(notes: { ids: string[]; items: NoteItem[] }, record: Binding | undefined): { text: string; ids: string[] } {
    return { text: noteText(notes.items.filter((item) => !record?.notes?.includes(item.id))), ids: notes.ids };
  }

  /**
   * agy's own workers started as Claude Code agents (`launchRequest`) in `who`'s session, by the `Agent` call or
   * agent id a notification names: every place a notification is told (a turn, beside a card, a replay, a
   * continuation) tells them as its workers, by job id, their reports whole up to `WORKER_REPORT_MAX`.
   */
  private workerOf(who: AgentRequest): NotifiedWorker | undefined {
    const session = who.session;
    const workers = this.workers;
    return session && workers ? (ids) => workers.launchedWorker(session, ids) : undefined;
  }

  /**
   * Claude Code's notifications beside a card's result in `messages` (`notificationsBeside`) that this session
   * was not told (`told`, the record's `notes`) nor handed this turn (`handed`, which they join): what agy is
   * told of them, in the router's words, and their keys. agy's own workers are named as its workers.
   */
  private notesBesideCard(messages: unknown, who: AgentRequest, told: readonly string[] | undefined, handed: Set<string>): { text: string; ids: string[] } | undefined {
    const found = notificationsBeside(messages, this.workerOf(who));
    const fresh = found?.items.filter((item) => !told?.includes(item.id) && !handed.has(item.id)) ?? [];
    if (!fresh.length) return undefined;
    for (const item of fresh) handed.add(item.id);
    const text = noteText(fresh);
    return text ? { text, ids: fresh.map((item) => item.id) } : undefined;
  }

  /**
   * A notification-only turn agy was all told already: ends 200, agy not run. Its response says so in a line
   * (`notesLine`), as Claude answers a notification with a sentence: an empty one made Claude Code ask again
   * "[Your previous response had no visible output…]" (2026-12-16 18:16:59, cdede7db: a worker agy stopped). That
   * line becomes part of the history Claude Code sends back, so it is written only when the record's digest can take
   * it: the request continues the record exactly and no turn holds the conversation. Otherwise the response stays
   * empty, as before, and the conversation still matches.
   */
  private notesAlready(res: http.ServerResponse, json: Record<string, unknown>, model: string, record: Binding | undefined, count: number, key?: string, items?: readonly NoteItem[]): AgyOutcome {
    const reply = new Reply(res, json.stream === true, model, this.timings, () => {});
    if (key && record?.historyDigest && (record.normaliser ?? 1) === NORMALISER_VERSION && !this.pool.locked(key)) {
      const history = historyOf(json.messages);
      const line = notesLine(items, count);
      const newest = normaliseMessage((json.messages as unknown[])[newestUserIndex(json.messages)]);
      const after = [...history, ...(newest ? [newest] : []), { role: "assistant" as const, text: line }];
      const digest = digestTurns(after);
      // Claude Code's resend of the turn that already got the line gets it again, the record as it is.
      if (digest === record.historyDigest) reply.push(line);
      else if (digestTurns(history) === record.historyDigest && this.pool.store.update(key, record.agySessionId, { historyDigest: digest, normaliser: NORMALISER_VERSION, chain: chainTail(after) })) reply.push(line);
    }
    reply.done({ input: record?.used ?? 0, output: 0, cached: 0 });
    this.log.info(`agy ${this.name}: a turn of background-work notifications agy already has (${count}); agy not run`);
    return { status: 200, bytes: reply.bytes, stopReason: "end_turn", messageId: reply.messageId, note: "background-work notifications already given to agy; agy not run" };
  }

  /** A resent answer to agy's question whose turn's reply cannot be sent again: refused, not retried, and nothing run. */
  private answeredBefore(res: http.ServerResponse, why: string, status = 409): AgyOutcome {
    const body = errorBody("invalid_request_error", `Antigravity agent: this request was already handed to agy, and ${why}. It is not handed to agy again, so nothing agy did with it is repeated. Send a new message to go on.`);
    if (!res.headersSent && !res.destroyed) res.writeHead(status, { "content-type": "application/json", "x-should-retry": "false", "content-length": String(Buffer.byteLength(body)) }).end(body);
    this.log.info(`agy ${this.name}: a resent request was refused (${why})`);
    return { status, bytes: Buffer.byteLength(body), note: `resent request; not run again: ${why}` };
  }

  async handle(res: http.ServerResponse, requestPath: string, json: Record<string, unknown>, model: string, effort: string | undefined, who: AgentRequest = {}): Promise<AgyOutcome> {
    if (requestPath.startsWith("/v1/messages/count_tokens")) {
      // agy holds its own context; a rough count of what Claude Code sent is honest enough.
      const body = JSON.stringify({ input_tokens: estimateTokens(json as unknown as AnthropicRequest) });
      res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) }).end(body);
      return { status: 200, bytes: Buffer.byteLength(body), note: "estimated" };
    }
    const normalized = withQueuedNotes(json.messages);
    if (normalized !== json.messages) json = { ...json, messages: normalized };
    // A turn Claude Code started from background-work notifications alone (`notificationTurn`): Claude Code's
    // trailing `system` notifications become a user message of the router's, so this turn's task is them and
    // its history the conversation up to the newest reply — never an older user message run again
    // (2026-12-11 03:44 KST, saju-app: refused "no task text").
    // agy's own workers started as Claude Code agents (`launchRequest`) are told as its workers, by job id.
    const workerOf = this.workerOf(who);
    const notes = who.compaction ? undefined : notificationTurn(json.messages, workerOf);
    if (notes?.messages) json = { ...json, messages: notes.messages };
    // Claude Code's notifications beside something else in this request (a card's result, the person's words,
    // its compaction summary): Claude Code never sends them again, so whatever this request runs tells them
    // (a card's continuation steers them in, below in `run`; a new turn's task carries them).
    const beside = notes || who.compaction ? undefined : notificationsBeside(json.messages, workerOf);
    this.logDropped(notes, beside);
    // The conversation's turn may be waiting for the person's answer to agy's question (its card went
    // out as this conversation's last response). The card's result continues that turn, as the
    // response to this request. Anything else — the person pressed Esc and wrote something, or wrote
    // with the card still open — withdraws the question: agy's turn is cancelled and settles, and this
    // message then runs in the same agy session.
    const conversation = who.compaction ? undefined : this.conversationOf(who);
    // The person's messages Claude Code handed over mid-turn beside a card's result (§4d-iii "Steering"):
    // their words and images, which go to agy's running prompt.
    const queued = who.compaction ? undefined : queuedWords(json.messages);
    // What the person sent beside a card's result: words, or an image alone (not one of a queued message's,
    // read or not: an unreadable note's images are left for after the turn with its words).
    const noted = !who.compaction && carriesQueued(json.messages);
    const sent = !!personText(json.messages) || (!noted && taskImages(json.messages).length > 0);
    if (conversation && !who.agentId) {
      // Claude Code's "send now" may arrive a moment before the router sees its previous request leave:
      // the turn that request ran is given that moment to be held for it (`AgyPool.steered`).
      const key = this.keyOf(conversation);
      if (this.pool.steered(key) && this.pool.locked(key) && !this.pool.questions.has(key) && cutOf(json.messages)) {
        const until = Date.now() + 2_000;
        while (Date.now() < until && !this.pool.questions.has(key) && this.pool.locked(key) && !res.destroyed) await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    // Claude Code's "send now" resend of a held turn is matched before any duplicate check: after a steer
    // agy already has, the resend carries that steer's result again with the new words joined on, which
    // would otherwise read as a resent answer and get a 409 (red-team round 2, 2026-12-10).
    if (conversation && !who.agentId) {
      const held = this.pool.questions.get(this.keyOf(conversation)) as PendingQuestion | undefined;
      const added = held?.held ? held.resent?.(json, who) : undefined;
      if (held && added) {
        const resumed = held.answer(res, json, who, [], added, { model, effort });
        if (resumed) return resumed;
      }
    }
    // A notification-only turn whose notifications agy was all told already ends here, before the retry check:
    // after a router restart Claude Code's exact retry of one agy took would otherwise be refused 409 there
    // (red-team 2026-12-11). One whose reply this router still has (running, a card asked, a reply recorded) is
    // that check's to send again; one the router holds only as cut has no reply to send, and its notifications
    // were told, so it ends here too (red-team round 2: refused 409 as "cut" with agy having them all).
    if (conversation && notes) {
      const key = this.keyOf(conversation);
      const record = this.pool.store.get(key);
      const held = this.pool.answered.get(key)?.get(requestKey(messagesHash(json.messages)));
      if (this.notesTold(notes, record) && (!held || held.kind === "cut")) return this.notesAlready(res, json, model, record, notes.ids.length, key, notes.items);
    }
    // A retry of a request whose response was lost — the one that brought a card's answer, or the one
    // a card went out on — is answered from what that request got, never handed to agy again.
    if (conversation) {
      const again = await this.sentBefore(res, json, model, this.keyOf(conversation), sent || !!queued, notes);
      if (again) return again;
    }
    const waiting = conversation ? this.pool.questions.get(this.keyOf(conversation)) as PendingQuestion | undefined : undefined;
    if (waiting?.held) {
      // The turn whose client left with a message queued: Claude Code's "send now" resend continues it
      // with what it added; anything else lets it go (agy cancelled, the record left interrupted, as for
      // any client that left) and runs as before.
      const added = waiting.resent?.(json, who);
      if (added) {
        const resumed = waiting.answer(res, json, who, [], added, { model, effort });
        if (resumed) return resumed;
      } else await waiting.abandon("a new message came instead of Claude Code's \"send now\" resend", false);
    } else if (waiting) {
      const mine = cardReplies(json.messages).filter((reply) => waiting.ids.includes(reply.toolUseId));
      const result = mine.find((reply) => reply.toolUseId === waiting.toolUseId) ?? mine[0];
      // Claude Code going on with the turn after a compaction that summarised the task card's result
      // away (`compactionContinuation`) is no new message: the card's result was taken, so the turn goes
      // on as its continuation — agy's prompt, and the workers it delegated, untouched (2026-12-10: the
      // card was withdrawn as "a new message", agy's turn cancelled with two running workers, and the
      // next turn replayed into a fresh session). The app's `update_plan` result is "shown"; a TaskCreate's
      // id is unknown, so the book keeps that change owed. The images card of agy's finished answer is no
      // different (red-team round 2, 2026-12-11: withdrawn as "a new message"): its result is in the
      // summary, the images count as shown, and the turn ends as it would have. Nor are agy's workers' `Agent`
      // calls (red-team 2026-12-11: withdrawn, agy's turn cancelled): Claude Code answered them before it
      // compacted, but what it said is in the summary, so agy's delegate call is told the app did not say
      // whether they started (an empty result, `launchRequest`); a report that comes is still told as theirs.
      if (!result && (waiting.task || waiting.images || waiting.launch) && compactionContinuation(json.messages)) {
        const taken = waiting.listOnly || waiting.images || waiting.launch ? waiting.ids.map((id) => ({ toolUseId: id, isError: false, text: "" })) : [];
        this.log.info(`agy ${this.name}: Claude Code goes on after a compaction that took in the ${waiting.images ? "images" : waiting.launch ? "workers' Agent calls'" : "task"} card's result (card ${waiting.toolUseId}); agy's turn goes on`);
        const answered = waiting.answer(res, json, who, taken, undefined, { model, effort });
        if (answered) return answered;
      }
      // Words or images beside a card's result mean the person stopped it and wrote: the card is
      // withdrawn and the new message runs. That holds for a refusal, and for any result of a card that
      // runs without the person (a task card, the plan's Write before its approval card) or the plan
      // card itself, whose verdict the new message carries (red-team 2026-12-10: a saved plan's Write
      // result beside new words was taken as the card's, so the words were dropped). A question card's
      // answer keeps its words for agy.
      // The person's queued words beside a result are no withdrawal of a card agy's prompt still waits on
      // (a question answered, a task card, an app call, a steer point): the result is the card's, and the
      // words go to agy's prompt as a steer. Beside a refusal or the plan's cards (agy's prompt is over)
      // they are the person's new message, as typed words are. Not beside an images card's error: that is
      // the app's, not the person's refusal, and agy's answer goes on after it — the links written back,
      // the rest of the answer after them, the words steered in (red-team round 2, 2026-12-11: withdrawn,
      // the follow-up ran without the links or the answer's buffered rest).
      const unattended = !!result && (isTaskToolId(result.toolUseId) || isPlanToolId(result.toolUseId) || isRelayToolId(result.toolUseId) || isSteerToolId(result.toolUseId) || isFileToolId(result.toolUseId) || isLaunchToolId(result.toolUseId));
      // Claude Code's "send now" while the steer point waits: its result request, aborted before the router
      // had it, comes again with the person's new words joined on and no interrupt note. The result is the
      // point's, and the words steer agy as the queued ones do (`steerWords`), never a new message.
      const steerSendNow = !!result && isSteerToolId(result.toolUseId) && !result.isError && sent && !interruptNoted(json.messages);
      // Nor beside an `Agent` call's error (agy's workers): the app's word that one did not start, which agy's
      // delegate call is told; the words steer agy.
      const closes = !!result && !steerSendNow && ((sent && (result.isError || unattended)) || (!!queued && ((result.isError && !isFileToolId(result.toolUseId) && !isLaunchToolId(result.toolUseId)) || isPlanToolId(result.toolUseId))));
      if (result && !closes) {
        const answered = waiting.answer(res, json, who, mine, undefined, { model, effort });
        if (answered) return answered;
      } else {
        // Claude Code ran a task card's calls whatever the person wrote beside the result: what it did is
        // booked (a create's id), or the next report of that step would create it again. A relayed call's
        // result still goes to agy's waiting call: the app did run it.
        // The images card's result says whether the app showed them.
        // agy's workers' `Agent` calls did start them: their agent ids are booked and agy's call told so.
        if (result && (isTaskToolId(result.toolUseId) || isRelayToolId(result.toolUseId) || isFileToolId(result.toolUseId) || isLaunchToolId(result.toolUseId))) waiting.record(mine);
        await waiting.abandon(result ? "the person closed the question and wrote a new message" : "a new message came instead of an answer", true);
      }
    }
    // A turn that answers tool calls is another model's agent loop in progress — a conventional
    // worker whose own provider gave out mid-task, now on a ladder rung that is this provider. agy
    // never hands Claude Code a tool call, so it cannot take that loop up. Declined unwritten, like a
    // provider that cannot answer: the proxy offers the turn to the ladder's next rung.
    if (answersToolCalls(json.messages)) {
      return this.decline(400, "invalid_request_error", "Antigravity agent: this turn returns tool results to a model's tool calls, which the Antigravity agent cannot continue; nothing was run.", "tool results, not a task");
    }
    const key = conversation ? this.keyOf(conversation) : undefined;
    const record = key ? this.pool.store.get(key) : undefined;
    // Claude Code's resend of a request whose turn failed on the router's side after agy started work
    // (`Binding.resend`, let through by `sentBefore`): it carries nothing new, so it is a resume of the
    // cut session, told in the router's words what already ran (`resendTask`), as a resume note is.
    // Only within the retry window, as the duplicate check (`resendOf`): the same request later is a new turn.
    const resend = !who.compaction ? this.resendOf(record, messagesHash(json.messages)) : undefined;
    // Claude Code's note after a cut reply has no text of its own once its reminder is removed: it is
    // a request to carry on, which agy is told in Claude Code's own words.
    const resume = who.compaction ? undefined : resend ? resendTask(resend) : resumeNote(json.messages);
    // The person's answer to a question of agy's whose turn is gone (the router restarted, the question
    // was withdrawn) reaches agy as text, with anything they wrote beside it. A turn a restart cut left
    // its record marked interrupted, so the same agy session is resumed for it (`resume`).
    // An answer agy already took that rides beside the person's new message (`sentBefore`'s `fresh`) is
    // history: agy is not told it again, and a replay tells it as the transcript tells any card.
    const consumed = (id: string): boolean => !!key && (!!this.pool.answered.get(key)?.has(id) || !!record?.answered?.includes(id));
    const all = who.compaction ? [] : questionReplies(json.messages);
    const replies = all.filter((reply) => !consumed(reply.toolUseId));
    const took = all.filter((reply) => consumed(reply.toolUseId)).map((reply) => reply.toolUseId);
    // The person's own words beside a card's result: those of messages Claude Code handed over mid-turn,
    // then typed ones (joined on later: "send now", or a message after an Esc).
    const typed = [queued?.text ?? "", personText(json.messages)].filter(Boolean).join("\n\n");
    const answered = replies.length ? answeredTask(replies, typed, cardQuestions(json.messages)) : undefined;
    // A task card's result whose turn is gone (the router restarted, the card was withdrawn): nothing of
    // the person's to tell agy, so it is told, in the router's words, to carry on where it was cut.
    // The Write of agy's plan before its approval card is one such card too (`isPlanToolId`; the
    // approval card's own result is the person's verdict, `planReply` below).
    // A steer point's result whose turn is gone is one too: its queued words, if any, are the task (`own`).
    const taskResults = who.compaction ? [] : cardReplies(json.messages, (id) => isTaskToolId(id) || isPlanToolId(id) || isSteerToolId(id)).filter((reply) => !consumed(reply.toolUseId));
    // The images of a queued message whose note cannot be read are not handed to agy either.
    const images = noted && !queued ? [] : taskImages(json.messages);
    // A relayed call's result agy has not demonstrably received (its turn is gone: a router restart, the
    // card withdrawn, agy died before taking it in): whatever runs agy next tells it first, in the
    // router's words, and resumes the session that made the call — a resume note, a resend, the
    // person's next message (§4d-iii "Open results"). Which results that is, is decided again under the
    // conversation's lock (`relayDue` in `run`); here they only say there is something to run.
    const relayFound = who.compaction ? [] : relayDue(record, json.messages, false).ids.filter((id) => !consumed(id));
    // Beside such results, agy's task is the person's words alone (none: the results are the prompt).
    const relayed = !resume && relayFound.length ? typed : undefined;
    // Beside a task card's or the plan Write's result, the person's words are theirs alone: Claude
    // Code's interrupt note from the Esc that stopped the card is not (as for the other cards' words).
    // The mod's notification of workers that ended while agy's turn was over (`WorkerBridge.offer`): agy is
    // told their reports in the router's words, never Claude Code's frame around the mod's message. One
    // whose reports agy already has (a steer or a wait took them meanwhile) runs nothing.
    const notice = resume || who.compaction || who.agentId || !who.session || !this.workers || answered || relayed || taskResults.length ? undefined : workerNoticeOf(json.messages);
    const noticed = notice ? this.workers!.noticeFor(who.session!, notice.jobs) : undefined;
    if (notice && !noticed) {
      const reply = new Reply(res, json.stream === true, model, this.timings, () => {});
      reply.done({ input: record?.used ?? 0, output: 0, cached: 0 });
      this.log.info(`agy ${this.name}: a worker notification came for reports agy already has; agy not run`);
      return { status: 200, bytes: reply.bytes, stopReason: "end_turn", messageId: reply.messageId, note: "worker reports already given to agy; agy not run" };
    }
    // Claude Code's notifications as the whole turn: agy is told, in the router's words, only the ones this
    // session was not told before (a batch mixing told and new ones tells the new ones alone); all told
    // already, nothing runs. A bridged worker's notification is told too: the mod keeps those for the bridge,
    // so one that reaches the chat is one the bridge no longer knows (red-team 2026-12-11: dropped, it was lost).
    const notesCandidate = notes && !resume && !answered && !relayed && !taskResults.length && !noticed ? notes : undefined;
    if (notesCandidate && this.notesTold(notesCandidate, record)) return this.notesAlready(res, json, model, record, notesCandidate.ids.length, key, notesCandidate.items);
    const notesTurn = notesCandidate ? this.notesNew(notesCandidate, record) : undefined;
    // Notifications beside something else (`beside`) that this session was not told: told with whatever runs.
    const besideNew = beside ? beside.items.filter((item) => !record?.notes?.includes(item.id)) : [];
    const besideText = noteText(besideNew);
    // The results of agy's workers' `Agent` calls whose turn is gone (withdrawn, a restart): Claude Code
    // started them (their agent ids are booked, their reports come as notifications) or refused them.
    const launchResults = who.compaction || resume ? [] : cardReplies(json.messages, isLaunchToolId);
    for (const one of launchResults) {
      const agentId = one.isError ? undefined : launchedAgentId(one.text);
      if (one.isError) this.workers?.forgetLaunch(one.toolUseId);
      else if (agentId) this.workers?.noteLaunchAgent(one.toolUseId, agentId);
    }
    // Beside a late task card's or `Agent` call's result, the person's words are theirs alone, queued ones
    // included (red-team 2026-12-11: beside a late `Agent` result they were dropped).
    const own = resume ? undefined : answered ?? relayed ?? (taskResults.length || launchResults.length ? typed || undefined : noticed ? noticed.text : notesTurn ? notesTurn.text : extractTask(json.messages));
    // The Write of agy's plan whose turn is gone (a router restart, a connection dropped before the
    // approval card went out) is not a task card to carry on from: agy's prompt was already over when
    // it went out. Saved, the approval card follows now; not saved, the plan is shown as text, as in
    // the turn. agy is not run either way. New words or images run instead (`own`).
    const planWrite = record?.planWrite;
    const planWritten = planWrite && !resume && !own && !images.length ? taskResults.find((reply) => reply.toolUseId === planWrite.id) : undefined;
    if (planWritten) return this.latePlanWrite(res, json, model, planWritten, record!);
    // The result of agy's images card (the app's SendUserFile) whose turn is gone (withdrawn, a restart):
    // agy's answer was over when it went out, so the turn just ends; agy is not run, nor told of it.
    const shownLate = !who.compaction && !resume && !own && !images.length && !besideText && !taskResults.length && cardReplies(json.messages, isFileToolId).length > 0 && !relayFound.length;
    if (shownLate && !answersToolCalls(json.messages)) {
      const reply = new Reply(res, json.stream === true, model, this.timings, () => {});
      reply.done({ input: record?.used ?? 0, output: 0, cached: 0 });
      this.log.info(`agy ${this.name}: the app showed agy's images after its turn was over; the turn ends, agy not run`);
      return { status: 200, bytes: reply.bytes, stopReason: "end_turn", messageId: reply.messageId, note: "agy's images shown after its turn was over; agy not run" };
    }
    // Those results alone (booked above): agy's delegate call was already told they may not have started.
    // The turn just ends; agy is not run. Words or notifications beside them run.
    const launchedLate = !who.compaction && !resume && !own && !images.length && !besideText && !taskResults.length && !relayFound.length && launchResults.length > 0;
    if (launchedLate && !answersToolCalls(json.messages)) {
      const reply = new Reply(res, json.stream === true, model, this.timings, () => {});
      reply.done({ input: record?.used ?? 0, output: 0, cached: 0 });
      this.log.info(`agy ${this.name}: Claude Code started agy's workers after their turn was over; the turn ends, agy not run`);
      return { status: 200, bytes: reply.bytes, stopReason: "end_turn", messageId: reply.messageId, note: "agy's workers started after its turn was over; agy not run" };
    }
    // Claude Code's result for agy's worker report call (`SubagentHandback`, `toolu_agyh_`) whose turn is
    // gone (the router restarted, or the call was answered late): agy is not run. A taken result ends
    // the turn with nothing more to say; a refused one (Claude Code's "... is not active for this agent.
    // Write your report as plain text instead.") gets the report back as plain text, which that path
    // delivers.
    const handbackResults = !who.compaction && !resume && !own && !images.length && !besideText && !taskResults.length && !relayFound.length ? cardReplies(json.messages, isHandbackToolId) : [];
    if (handbackResults.length && !answersToolCalls(json.messages)) {
      const reply = new Reply(res, json.stream === true, model, this.timings, () => {});
      const failed = handbackResults.find((one) => one.isError);
      if (!failed) {
        reply.done({ input: record?.used ?? 0, output: 0, cached: 0 });
        this.log.info(`agy ${this.name}: Claude Code took agy's worker report (SubagentHandback) after its turn was over; the turn ends, agy not run`);
        return { status: 200, bytes: reply.bytes, stopReason: "end_turn", messageId: reply.messageId, note: "worker report handed back after its turn was over; agy not run" };
      }
      reply.push(this.handbackMessage(json.messages, failed.toolUseId) ?? HANDBACK_EMPTY);
      reply.done({ input: record?.used ?? 0, output: 0, cached: 0 });
      this.log.info(`agy ${this.name}: Claude Code refused agy's worker report (SubagentHandback); the report is sent as plain text, agy not run`);
      return { status: 200, bytes: reply.bytes, stopReason: "end_turn", messageId: reply.messageId, note: "worker report refused by SubagentHandback; sent as plain text; agy not run" };
    }
    const carryOn = !resume && !own && !images.length && taskResults.length ? CARRY_ON : undefined;
    // The person's verdict on a plan card whose turn is gone (a router restart, the card withdrawn): agy
    // is told it in the router's words. A refusal with nothing to say ends here, agy not run.
    const planned = who.compaction || resume ? undefined : planReply(json.messages);
    const planResult = planned && !consumed(planned.exitId) ? planned : undefined;
    const verdict = planResult ? planVerdict(planResult.result, planResult.written) : undefined;
    // What the person typed beside the card's result, without Claude Code's interrupt note.
    const words = verdict ? typed : "";
    let planTask: string | undefined;
    if (verdict?.kind === "approved") planTask = words ? `${approvedPrompt(verdict.edited)}\n\n${words}` : approvedPrompt(verdict.edited);
    // New words beside a plan sent back with feedback: the feedback is the verdict's, and goes first.
    else if (verdict && words) planTask = closedPrompt(verdict.feedback, words);
    else if (verdict?.feedback) planTask = revisePrompt(verdict.feedback);
    else if (verdict && !images.length && !besideText) {
      const reply = new Reply(res, json.stream === true, model, this.timings, () => {});
      reply.done({ input: record?.used ?? 0, output: 0, cached: 0 });
      this.log.info(`agy ${this.name}: the person did not approve agy's plan and said nothing more; the turn ends, agy not run`);
      return { status: 200, bytes: reply.bytes, stopReason: "end_turn", messageId: reply.messageId, note: "agy's plan not approved; nothing to tell agy, agy not run" };
    }
    // A new message of the person's: its `@` files and documents go to agy as paths on this host, in the
    // router's words; one agy cannot take is refused, by name, before anything runs.
    // A resend of a cut turn (`resend`) is told what ran, not its message, but a session that cannot be
    // reopened gets the message again (`TurnWork.resent`), its files too.
    const fresh = (!resume || !!resend) && !who.compaction && !planTask && !answered && !relayed && !taskResults.length && !noticed && !notesTurn;
    const attached = fresh ? attachments(json.messages) : undefined;
    if (attached?.unsupported.length) {
      return this.refuse(res, 400, "invalid_request_error",
        `Antigravity agent: ${attached.unsupported.join(", ")} cannot be handed to Antigravity, so nothing was run. Remove it, or save it as a file and reference it with @.`,
        "unsupported attachment");
    }
    // Notifications that came beside it go after the task, in the router's words (`besideNew`).
    const task = [resend ? resume : resume ? resumeTask(resume) : planTask ?? own ?? carryOn, besideText].filter(Boolean).join("\n\n") || undefined;
    // What the request itself asks, for a resend whose session cannot be reopened: a fresh session never saw it.
    const resentTask = resend ? (() => {
      const note = resumeNote(json.messages);
      return [note ? resumeTask(note) : extractTask(json.messages) || CARRY_ON, besideText].filter(Boolean).join("\n\n");
    })() : undefined;
    const attaches = !!attached?.files.length || !!attached?.documents.length;
    if (!task && !attaches && !images.length && !relayFound.length) return this.decline(400, "invalid_request_error", "Antigravity agent: the newest user turn has no text to hand to Antigravity; nothing was run.", "no task text");
    // The request's own word first: the environment block (a worktree-isolated worker is told its
    // worktree there) or a worktree notice where Claude Code puts one. A request that says it runs in
    // a worktree whose path cannot be read, or whose worktree cannot be told, is refused: falling back
    // to the session's folder would edit the parent checkout. Only a request with no word of a
    // worktree may run in the folder its session's main requests named.
    const folder = sessionFolder(json.system, json.messages, !!who.agentId);
    if (folder.unsure) {
      return this.refuse(res, 400, "invalid_request_error",
        "Antigravity agent: can't tell which worktree this worker runs in. Its messages mention an isolated worktree, but not as Claude Code states it or not naming a git worktree on the router host, and its environment block names none. Nothing was run.",
        "worktree unclear");
    }
    if (folder.worktree && !folder.dir) {
      return this.refuse(res, 400, "invalid_request_error",
        "Antigravity agent: Claude Code says this agent works in an isolated worktree, but its path could not be read, so it is not run in the session's own checkout. Nothing was run.",
        "worktree path unreadable");
    }
    // A session on a remote (SSH) host: its folder is there, and a folder of the same path on this host
    // is another copy (audit 2026-12-11: agy ran in the router's copy). Refused before the folder is looked at.
    const platform = sessionPlatform(json.system, json.messages);
    if (platform && platform !== process.platform) {
      return this.refuse(res, 400, "invalid_request_error",
        `The Antigravity agent runs on the router host (${process.platform}), but this session runs on another computer (${platform}), such as a remote SSH host. agy cannot work on that computer's files, so nothing was run. Use a Claude model for this session.`,
        "session on another host");
    }
    const cwd = folder.dir ?? who.sessionCwd;
    let cwdOk = false;
    try { cwdOk = !!cwd && path.isAbsolute(cwd) && fs.statSync(cwd).isDirectory(); } catch { cwdOk = false; }
    if (!cwd || !cwdOk) {
      // The router cannot tell an SSH session's request from a local one: its folder is on the remote host.
      return this.refuse(res, 400, "invalid_request_error",
        cwd ? `The Antigravity agent runs on the router host; this session's folder (${cwd}) is not on it. Nothing was run.` : "Antigravity agent: no working directory was found in the session's environment block; nothing was run.",
        cwd ? "working directory not on the router host" : "no working directory");
    }
    // Documents go on disk only now, for a request that runs: a refused one (another host, no folder)
    // staged nothing (red-team 2026-12-11). Each session's own owner-only folder, removed with the session.
    const attachedPaths = [...(attached?.files ?? [])];
    if (attached?.documents.length) {
      try {
        attachedPaths.push(...saveDocuments(attached.documents, who.session ?? NO_SESSION));
      } catch (error) {
        return this.refuse(res, 500, "api_error", `Antigravity agent: the attached document could not be saved for Antigravity (${detailOf(error)}), so nothing was run.`, "attachment not saved");
      }
    }
    // The documents of earlier messages: agy was told their paths then and may read them again in this turn,
    // so one whose file is gone (swept, the temp folder cleaned) is staged again first, under the same path.
    // Its folder's last use is now, which keeps the sweep away (red-team round 2, 2026-12-11).
    if (who.session && !who.compaction) {
      try {
        const again = restageDocuments(earlierDocuments(json.messages), who.session);
        if (again) this.log.info(`agy ${this.name}: ${again} document(s) of earlier messages were gone; staged again for agy`);
      } catch (error) {
        this.log.warn(`agy ${this.name}: the documents of earlier messages could not be staged again (${detailOf(error)})`);
      }
    }
    const attachedLine = attachedPaths.length ? attachedNote(attachedPaths) : undefined;
    const cli = findAgy(this.cfg.cli);
    const history = historyOf(json.messages);
    if (who.compaction) {
      // Claude Code's own summary request. Its prompt never reaches agy (`summaryRequest`): only the
      // person's /compact argument does. When the conversation's agy session holds all it summarises,
      // agy's own `/compact` writes the summary; when it holds it but Claude Code summarises only an
      // older part, agy writes it there on the router's request, then compacts; otherwise
      // the conversation goes as text to a throwaway session, and the next turn, whose history now
      // starts with the summary, replays.
      const parts = compactionParts(json.messages);
      const personal = personCompactInstructions(parts?.instruction ?? task ?? "");
      // Written from the split parts: when Claude Code merged the person's last message with its
      // instruction, that message belongs to the transcript. The transcript tells agy's question cards
      // and the person's answers as text; Claude Code's instruction itself never reaches agy.
      const shown = compactionParts(json.messages, true, this.workerOf(who));
      // A throwaway session was told none of the person's instruction files: they come first.
      const prompt = compactionPrompt(shown ? shown.prefix : shownHistory(json.messages, this.workerOf(who)), personal, instructionFiles(json.messages));
      return this.turnOf(res, json, model, effort, cwd, cli, { compaction: prompt, who, ...(parts ? { parts } : {}), ...(personal ? { personal } : {}) }, who.onCall);
    }
    const tookShown = took.length ? newestCardsShown(json.messages, took) : undefined;
    // A replay tells agy's own workers' past reports as they were told (`workerOf`: by job id, whole).
    const told = [...shownHistory(json.messages, workerOf), ...(tookShown ? [tookShown] : [])];
    // A late card's result with the person's message beside it (queued, or joined on by "send now"): the
    // task carries that message's words and images (`typed`, `images`), so a steer of it agy never
    // received is not told again (red-team round 3, 2026-12-10: Claude Code's retry of a steer point's
    // result after a cut gave agy the words and the screenshot twice).
    const cardIds = [...replies, ...taskResults].map((reply) => reply.toolUseId);
    // So is one steered beside agy's workers' `Agent` calls (their ids are the steer's `cards`), whose late
    // result carries the words as its task too (red-team round 2, 2026-12-11: told twice).
    const steeredIds = [...cardIds, ...launchResults.map((reply) => reply.toolUseId)];
    const steerTold = !resume && (typed || images.length) && steeredIds.length ? steeredIds : undefined;
    // The relayed results are not among `cards`: `run` reads them under the lock (`relayDue`).
    return this.turnOf(res, json, model, effort, cwd, cli, { task: task ?? "", ...(attachedLine ? { attached: attachedLine } : {}), images, history, shown: told, who, ...(resume || answered || relayFound.length || carryOn || planTask ? { resume: true } : {}), ...(resend && resentTask ? { resent: { task: resentTask, why: resend.why, started: resend.started } } : {}), ...(replies.length || taskResults.length || planResult ? { cards: [...new Set(cardIds.concat(planResult ? [planResult.exitId] : []))] } : {}), ...(steerTold ? { steerTold } : {}), ...(noticed ? { notified: noticed.jobs, ...(notice?.summary ? { noticeSummary: notice.summary.text } : {}) } : {}), ...(notesTurn && !planTask ? { notes: notesTurn.ids } : {}), ...(besideText ? { beside: { text: besideText, ids: beside!.ids } } : {}) }, who.onCall);
  }

  /**
   * One turn, whose outcome is delivered to the request that started it — or, when agy asks the
   * person a question, the card's response is that request's outcome and the rest of the turn is
   * delivered to the request that brings the answer (`Segment`).
   */
  private turnOf(res: http.ServerResponse, json: Record<string, unknown>, model: string, effort: string | undefined, cwd: string, cli: string | null, work: TurnWork, onCall?: (call: AgyCall) => void): Promise<AgyOutcome> {
    const first = Promise.withResolvers<AgyOutcome>();
    const segment: Segment = { deliver: first.resolve, fail: first.reject };
    this.run(res, json, model, effort, cwd, cli, work, onCall, segment).then((outcome) => segment.deliver(outcome), (error: unknown) => segment.fail(error));
    return first.promise;
  }

  /** The turn's model-call watch, from just before its prompt; none without a listener or a usable session id. */
  private watchCalls(session: AgySession, fresh: boolean, onCall: ((call: AgyCall) => void) | undefined): AgyCallWatch | undefined {
    if (!onCall || !session.sessionId) return undefined;
    const file = agyConversationDb(this.conversations, session.sessionId);
    if (!file) return undefined;
    const watch = new AgyCallWatch({ file, fresh, startedAt: Date.now(), pollMs: this.timings.callPollMs, onCall, warn: (message) => this.log.warn(`agy ${this.name}: ${message}`) });
    if (watch.unusable) this.log.warn(`agy ${this.name}: agy calls: ${watch.unusable}; this turn is logged as one row`);
    watch.start();
    return watch;
  }

  /** The turn's calls once it is over, for its own row; nothing when none were reported. */
  private async callsOf(watch: AgyCallWatch | undefined, total?: RequestUsage): Promise<CallSummary | undefined> {
    if (!watch) return undefined;
    const summary = await watch.finish(total);
    return summary.n > 0 ? summary : undefined;
  }

  /**
   * How a bound conversation continues its agy session when the request is not exactly what the session
   * holds (owner, 2026-12-11: one Claude Code conversation is one agy session for life; nothing replays
   * into a fresh session while the bound one can be reopened). Undefined when the history matches the
   * record: the task alone goes. Otherwise `why` (for the log, first: the working directory changed; the
   * previous turn was not recorded as finished; the normaliser changed; compacted; the person went
   * back; another model's turns came between) and the router's note (`continuationPrompt`) with the
   * turns the session does not hold (`sessionDelta`, `shownFrom`), and their images. A record made under
   * an older normaliser that is still kept is re-verified under those rules; one whose rules are gone
   * just continues. A model or effort change is no reason: the same session is switched (`configure`).
   */
  private continuation(binding: Binding, cwd: string, digest: string, messages: unknown, history: readonly Turn[], opening?: { summary: Turn; task: string }, worker?: NotifiedWorker): Continuation | undefined {
    const why: string[] = [];
    const folder = binding.cwd !== cwd ? { from: binding.cwd, to: cwd } : undefined;
    if (folder) why.push("working directory changed");
    const acknowledged = binding.historyDigest !== null;
    let same = false;
    if (acknowledged) {
      const version = binding.normaliser ?? 1;
      if (version === NORMALISER_VERSION) same = binding.historyDigest === digest;
      else {
        const old = historyDigestUnder(version, messages);
        if (old === undefined) {
          why.push(`normalisation changed (v${version} → v${NORMALISER_VERSION})`);
          same = true;
        } else same = old === binding.historyDigest;
      }
    }
    // Only a turn the person stopped or that was cut is withdrawn with its message; an interrupted compaction
    // (digest cleared too) is no turn of theirs. A fork's record carries the mark it dropped (`forkedRecord`).
    const cutLast = !acknowledged && (binding.interrupted !== undefined || binding.cutBefore === true);
    if (same && folder) return { why: why.join(", "), note: (task) => continuationPrompt({ kind: "extended", from: history.length }, [], task, { acknowledged, folder }), images: [], bundled: false, told: true };
    // A record whose normaliser's rules are gone just continues: the task alone, the reason logged.
    if (same) return why.length ? { why: why.join(", "), note: (task) => task, images: [], bundled: false, told: false } : undefined;
    if (opening) {
      // Claude Code compacted the whole conversation, keeping no message verbatim (on Claude's side, or
      // agy's own compaction the record no longer marks): its summary and the person's next message came
      // as one message (`compactedOpening`). The session is told it was summarised, then the summary; the
      // person's message is the task. Read as history it had no turn in common with the session, and agy
      // was told the person withdrew everything (red-team 2026-12-11).
      if (!acknowledged) why.push("previous turn not recorded as finished");
      why.push("compacted (summary told)");
      const delta: SessionDelta = { kind: "compacted", from: 0, withSummary: true };
      return {
        why: why.join(", "),
        note: (task) => continuationPrompt(delta, [opening.summary], task, { acknowledged, ...(cutLast ? { cut: true } : {}), ...(folder ? { folder } : {}) }),
        images: [],
        bundled: true,
        told: true,
      };
    }
    const delta = sessionDelta(history, binding.chain);
    // Claude Code's notifications this session was told (`notes`, recorded as agy took them in) are not told
    // again, even where the turn that told them was never recorded as finished (a crash): red-team 2026-12-11.
    // Nor those kept for it as owed (`steerPending` entries with `notes`): the turn tells them first, once.
    // agy's own workers are told as its workers (`worker`; red-team round 2, 2026-12-11).
    const owed = (binding.steerPending ?? []).flatMap((one) => one.notes ?? []);
    const shown = shownFrom(messages, delta.withSummary ? 0 : delta.from, [...(binding.notes ?? []), ...owed], worker);
    if (!acknowledged) why.push("previous turn not recorded as finished");
    why.push(delta.kind === "withdrawn" ? `the person went back to turn ${delta.from} of ${history.length}`
      : delta.kind === "compacted" ? `compacted${delta.withSummary ? " (summary told)" : ""}`
      : delta.kind === "unknown" ? "no common point with the session"
      : `${history.length - delta.from} turn(s) the session has not seen`);
    const point = delta.kind === "withdrawn" && delta.from > 0 ? history[delta.from - 1] : undefined;
    return {
      why: why.join(", "),
      note: (task) => continuationPrompt(delta, shown.turns, task, { acknowledged, ...(cutLast ? { cut: true } : {}), ...(point ? { point } : {}), ...(folder ? { folder } : {}) }),
      images: historyImagesFrom(messages, shown.start) as ContentBlock[],
      bundled: shown.turns.length > 0,
      told: true,
    };
  }

  /**
   * Whether a compaction of `prefix` (the conversation Claude Code summarises) can run in the bound
   * session: same folder, the last turn acknowledged, and `prefix` all or an older part of what the
   * session holds (a chain digest the record keeps; a record from before the chain, all of it). The
   * chain digest of `prefix` when it can.
   */
  private compactsInSession(binding: Binding, cwd: string, prefix: readonly Turn[]): string | undefined {
    if (binding.mediaRefused || binding.cwd !== cwd || binding.historyDigest === null || (binding.normaliser ?? 1) !== NORMALISER_VERSION || !prefix.length) return undefined;
    const base = chainOf(prefix);
    if (binding.chain ? binding.chain.includes(base) : digestTurns(prefix) === binding.historyDigest) return base;
    return undefined;
  }

  /**
   * Whether a partial compaction ending at `prefix` (chain digest `base`) ends inside the replay that
   * opened the bound session (`opening`), or right after it: agy got that history and that turn's message
   * as one prompt of its own, so the cut's message, or the one before it, is not a message agy can be
   * pointed at ("your reply" would name a reply quoted in the replay, and its messages would be counted
   * one by one).
   */
  private cutInOpening(binding: Binding, prefix: readonly Turn[], base: string): boolean {
    const { opening, chain } = binding;
    if (opening === null || !chain || chain.at(-1) === base) return false;
    // A record from before `opening` cannot say whether its session began with a replay.
    if (opening === undefined) return true;
    return opening === base || chainOf(prefix.slice(0, -1)) === opening || chain.indexOf(opening) > chain.indexOf(base);
  }

  /**
   * agy's own compaction of a session (`/compact`, one of the commands agy advertises): measured on agy
   * 1.5.27 over ACP it streams no text, reports usage like a prompt, and the session goes on with its
   * memory; it takes seconds. It writes its summary to agy's conversation database (`agyCheckpoint`).
   * `/compact <instructions>` follows them (measured 2026-12-10: "Only keep the project codename" left
   * a summary of just that, and a one-line reply that is not read): the person's own /compact
   * instructions go there, whitespace collapsed to one line. It runs while the conversation is locked,
   * so it is bounded by `compactMs` (not the turn's ten-minute watchdog, which held the person's next
   * message that long): past that it is cancelled, and a process that does not settle within
   * `settleMs` is stopped.
   *
   * `lost`: what the session holds is unknown, so it must not be continued — agy was stopped, its
   * process exited or its connection was lost, or the prompt was refused (before or after a cancel)
   * rather than answered. Only an answer (`end_turn`, or another stop reason such as `cancelled`) from a
   * process still running leaves the session known: compacted, or going on uncompacted.
   */
  private async compactSession(session: AgySession, personal?: string, signal?: AbortSignal): Promise<{ usage?: RequestUsage; error?: string; lost?: true }> {
    session.hooks = { update: () => {}, permission: () => "deny" };
    const instructions = personal?.replace(/\s+/g, " ").trim();
    const answer = session.prompt([{ type: "text", text: instructions ? `/compact ${instructions}` : "/compact" }]).then((response) => ({ response }), (error: unknown) => ({ error }));
    let timer: NodeJS.Timeout | undefined;
    // `signal`: the client waiting for the summary left (the person stopped the compaction). The
    // conversation is locked meanwhile, so `/compact` is cancelled at once rather than left to run
    // up to `compactMs` while the person's next message waits.
    let onAbort: (() => void) | undefined;
    const left = new Promise<"left">((resolve) => {
      if (!signal) return;
      if (signal.aborted) return resolve("left");
      onAbort = () => resolve("left");
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      let outcome = await Promise.race([answer, left, new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), this.timings.compactMs); })]);
      let cancelled = "";
      if (outcome === "timeout" || outcome === "left") {
        session.cancel();
        cancelled = outcome === "left" ? "the client left, cancelled" : `no answer in ${Math.round(this.timings.compactMs / 1000)} s, cancelled`;
        clearTimeout(timer);
        outcome = await Promise.race([answer, new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), this.timings.settleMs); })]);
        if (outcome === "timeout") {
          session.kill();
          return { error: `${cancelled}; agy did not settle and was stopped`, lost: true };
        }
      }
      if ("error" in outcome || !session.alive) {
        const failed = "error" in outcome ? detailOf(outcome.error) : "agy exited";
        return { error: cancelled ? `${cancelled}; then ${failed}` : failed, lost: true };
      }
      if (cancelled) return { error: cancelled };
      if (outcome.response.stopReason !== "end_turn") return { error: `stopped: ${outcome.response.stopReason}` };
      const usage = usageOf(outcome.response);
      return usage ? { usage } : {};
    } finally {
      clearTimeout(timer);
      if (onAbort) signal!.removeEventListener("abort", onAbort);
      session.hooks = undefined;
    }
  }

  private conversationOf(who: AgentRequest): string | undefined {
    // A subagent: its session and agent id (stable across SendMessage follow-ups). The main session:
    // its session id alone, which survives compaction (the first user message does not).
    if (who.agentId) return who.conversation;
    if (who.session) return `main\0${who.session}`;
    return who.conversation;
  }

  /**
   * A main session with no record of its own that Claude Code forked from another (the person edited an
   * earlier or stopped message and resent it; the app goes on under a new session id, `forkParent`)
   * takes over its parent's agy session: to the person it is the same conversation, and a Claude
   * session keeps its agy conversation for its whole life (owner, 2026-12-16; the fork replayed into a
   * fresh agy session and the model lost the live conversation). The record moves (never a copy: two
   * Claude Code conversations must not steer one agy session) under the parent's lock, so no turn of the
   * parent runs meanwhile; a cut turn still settling is waited for a short while, a turn waiting on a
   * card is not. The record the fork gets is the parent's as of the edit (`forkedRecord`): no cut or
   * interrupted mark, so the fork's turn is never read as Claude Code's "send now" or a resume, and none
   * of the parent's later pending items (a steer agy never received, a card's stored result) that the
   * fork's history does not hold. The parent's warm process goes to the fork as it is (`AgyPool.rekey`),
   * with the commands it left running in the background, and its worker tools and running workers follow
   * (`retarget`, `WorkerBridge.follow`); this turn then continues that session, and what changed is told as
   * for any rewind (`continuation`). Called with `key`'s lock held.
   */
  private async adoptForkParent(key: string, session: string, cwd: string, messages: unknown, signal: AbortSignal): Promise<void> {
    if (this.claudeHome === undefined) return;
    const parent = forkParent(session, this.claudeHome);
    if (!parent) return;
    const store = this.pool.store;
    const parentKey = this.keyOf(`main\0${parent}`);
    if (parentKey === key || store.get(key)) return;
    const fresh = "; it starts a fresh agy session";
    const precheck = store.get(parentKey);
    if (!precheck) {
      this.log.info(`agy ${this.name}: Claude Code session ${session} forked from ${parent}, which has no agy session${fresh}`);
      return;
    }
    if (precheck.cwd !== cwd) {
      this.log.info(`agy ${this.name}: Claude Code session ${session} forked from ${parent} in another folder (${precheck.cwd} → ${cwd})${fresh}`);
      return;
    }
    // A parent turn waiting on a card (the person's answer, a task card) is mid-turn; a cut turn settling or
    // held for Claude Code's "send now" lets go within its bounds.
    const open = this.pool.questions.get(parentKey);
    let lock: Awaited<ReturnType<AgyPool["lock"]>> | undefined;
    if (!open || open.held) {
      try {
        lock = await this.pool.lock(parentKey, signal, Math.min(this.timings.lockWaitMs, this.timings.settleMs + this.timings.sendNowMs));
      } catch (error) {
        if (!(error instanceof AgyBusy)) throw error;
      }
    }
    if (!lock) {
      this.log.info(`agy ${this.name}: Claude Code session ${session} forked from ${parent}, whose agy turn is still running${fresh}`);
      return;
    }
    try {
      const binding = store.get(parentKey);
      if (!binding || binding.cwd !== cwd || store.get(key)) {
        this.log.info(`agy ${this.name}: Claude Code session ${session} forked from ${parent}, whose agy session changed while its turn ended${fresh}`);
        return;
      }
      if (!store.move(parentKey, key, (record) => forkedRecord(record, messages))) {
        this.log.warn(`agy ${this.name}: Claude Code session ${session} forked from ${parent}, but the move of its agy session could not be saved${fresh}`);
        return;
      }
      // agy's own `/compact` still owed by the parent's session is this conversation's now.
      if (this.pool.compactOwed.delete(parentKey)) this.pool.compactOwed.add(key);
      // The parent's steer signals belong to its turns, which the edit withdrew.
      this.pool.steerClear(parentKey);
      // The process goes on for the fork, background commands and workers included; one that cannot be
      // handed over (it serves a turn) is closed when that turn ends.
      const live = this.pool.rekey(parentKey, key);
      if (live) live.workerMcp?.retarget(session);
      else await this.pool.retire(parentKey);
      this.workers?.follow(parent, session);
      this.log.info(`agy ${this.name}: Claude Code session ${session} forked from ${parent}; continuing ${parent}'s agy session ${binding.agySessionId}${live ? " in its warm process" : ""}`);
    } finally {
      lock.release();
    }
  }

  /**
   * One turn. Its outcome is returned for the request being answered when it ends (`segment`, which
   * `turnOf` delivers it to); a question shown as Claude Code's card delivers the card's outcome to the
   * request that started the turn, and the turn goes on as the response to the request that brings the
   * answer. `res`, `json`, `work` and `onCall` are then that request's.
   */
  private async run(
    res: http.ServerResponse, json: Record<string, unknown>, model: string, effort: string | undefined, cwd: string, cli: string | null,
    work: TurnWork,
    onCall: ((call: AgyCall) => void) | undefined,
    segment: Segment,
  ): Promise<AgyOutcome> {
    const t0 = Date.now();
    let agyModel = agyModelId(model);
    const compaction = "compaction" in work;
    /** A compaction agy does in the conversation's own session (decided once the conversation is locked). */
    let inSession = false;
    // Plan mode is Claude Code's plan-mode reminder on the request, or the mod's report of `plan` (what a
    // switch into plan mode mid-turn went by; a fresh turn that carries the same report and no reminder
    // would otherwise run in `auto`, red-team 2026-12-10).
    const plan = !compaction && (planModeActive(json) || work.who.permissionMode === "plan");
    // Where Claude Code's card can ask the person (a main session whose request offers AskUserQuestion),
    // agy runs in the mode their Claude Code permission mode asks for, as the mod reported it: `default`
    // asks before edits and commands, `acceptEdits` before commands (`agyModeFor`); otherwise, or with
    // no word from the mod, as before.
    const asksPerson = (): boolean => !compaction && !work.who.agentId && !!askTool(json.tools);
    // A compaction runs in agy's default mode, where agy asks before edits and commands and is told
    // no; a plan-mode turn runs in agy's plan mode; anything else runs in auto unless the person's mode
    // asks first, or is `bypassPermissions` (a main session's own report): then `unsandboxed`, agy's
    // terminal sandbox off (`ordinaryAgyMode`, owner 2026-12-16). A plan the person approves on Claude
    // Code's card leaves plan mode within the turn (`planCard`).
    // `unsandboxed` only on the mod's report made for this very request (`bypassReported`): never a
    // remembered one (security round 2026-12-16).
    const ordinaryMode = (who: AgentRequest): AgyMode => ordinaryAgyMode(who.permissionMode, asksPerson(), !!who.agentId, who.bypassReported === true);
    let mode: AgyMode = compaction ? "default" : plan ? "plan" : ordinaryMode(work.who);
    /**
     * A mode asked of agy mid-turn whose switch has not returned yet (`configure` is async): until it has,
     * each permission request goes by the stricter of it and `mode`, so leaving bypass holds from the moment
     * it is known, not from when agy confirms it (security round 2026-12-16). Cleared once the switch
     * succeeded (`mode` is then it) or a looser one failed; kept when a stricter one failed (agy's turn is
     * cancelled then).
     */
    let switching: AgyMode | undefined;
    const policyMode = (): AgyMode => switching !== undefined && MODE_STRICTNESS[switching] > MODE_STRICTNESS[mode] ? switching : mode;
    // In `unsandboxed` and `auto` modes everything is allowed (an `auto` agy refused runs its `accept-edits`,
    // allowed as before). In `default` and `accept-edits` (the person's mode asks)
    // agy's requests go to the person on Claude Code's card. In `plan` mode, ClaudeRipple's own worker
    // MCP tool is allowed because the spawned subagent runs inside Claude Code's session and inherits
    // its Plan mode permission rules; so is looking (read, search, fetch) and agy writing its own plan
    // into its brain folder (`planModeAllows`); a command goes to the person's card (agy's first look
    // round is often one, and denied it ends its plan turn with nothing, measured 2026-12-10); an edit
    // elsewhere or anything else is denied. `{ask}` names what happens where no card can ask.
    // Compactions attach no MCP and are denied everything.
    const decidePermission = (request: RequestPermissionRequest, known: KnownCall, _holder: AgySession): Decision => {
      if (compaction) return "deny";
      const policy = policyMode();
      if (policy === "unsandboxed") return "allow";
      // `auto` allows what agy asks, on a process that took `accept-edits` because agy refused `auto` too: a
      // machine where agy cannot sandbox ran every `auto` turn that way before this change, so asking or
      // denying there would only break those sessions and their workers (owner's ruling 2026-12-16).
      if (policy === "auto") return "allow";
      // The app's own tools: Claude Code asks the person itself, with its own permission prompt.
      if (isWorkerMcpPermission(request) || isRelayMcpPermission(request, known)) return "allow";
      // `dontAsk`: what would ask the person is denied, as Claude Code denies it.
      if ((policy === "default" || policy === "accept-edits") && deniesAsks(work.who.permissionMode)) return "deny";
      // As before this change where no card can ask: the person's mode only asks where one can.
      if (policy === "default" || policy === "accept-edits") return { ask: "allow" };
      if (policy !== "plan") return "deny";
      // The request's own words and what agy's tool calls said of the same call, every file of both.
      const call = request.toolCall;
      const locations = [...(Array.isArray(call?.locations) ? call.locations : []), ...(Array.isArray(known.locations) ? known.locations : [])];
      if (planModeAllows({ kind: call?.kind ?? known.kind, locations, rawInput: call?.rawInput ?? known.rawInput }, this.brain)) return "allow";
      return (call?.kind ?? known.kind) === "execute" ? { ask: "deny" } : "deny";
    };
    // A main session's agy keeps the worker MCP server it was opened with, through an in-session
    // compaction too (a reopened session would otherwise lose it); a throwaway compaction has none.
    const wantsWorkers = (): boolean => (!compaction || inSession) && !work.who.agentId && !!work.who.session && !!this.workers;
    // The Claude app's own tools (relay.ts) for a main session's agy, those whose real tool this request
    // offers; decided when agy's session opens (agy lists an MCP server's tools then). Never a worker's.
    const wantsRelay = (): boolean => (!compaction || inSession) && !work.who.agentId && !!work.who.session;
    // What a new agy process of this request is started with: the worker tools' refusal wording
    // (`workers`) and the person's Claude skills, for a turn's process (main or worker, or a
    // compaction in the conversation's own session) and not for a throwaway summary.
    const startOptions = (elicitation?: boolean): { elicitation?: boolean; workers: boolean; claudeSkills: boolean } =>
      ({ ...(elicitation !== undefined ? { elicitation } : {}), workers: wantsWorkers(), claudeSkills: !compaction || inSession });
    const ensureMcp = async (target: AgySession): Promise<AgyMcpServer[]> => {
      const servers: AgyMcpServer[] = [];
      if (wantsWorkers()) {
        if (!target.workerMcp) target.attachWorkerMcp(await openWorkerMcp({ bridge: this.workers!, session: work.who.session!, cwd, nativeSubagents: target.nativeSubagents, ...(this.timings.delegateWaitMs !== undefined ? { delegateWaitMs: this.timings.delegateWaitMs } : {}) }));
        servers.push(target.workerMcp!.config);
      }
      if (wantsRelay()) {
        const tools = target.relayMcp ? undefined : relayToolsFor(offeredTools(json));
        if (tools?.length) target.attachRelayMcp(await openRelayMcp({ tools, waitMs: this.timings.appCallSliceMs, log: (line) => this.log.info(`agy ${this.name}: ${line}`) }));
        if (target.relayMcp) servers.push(target.relayMcp.config);
      }
      return servers;
    };
    // A compaction locks its conversation as a turn does; it uses the conversation's record only when
    // it runs in the conversation's own session (`key` is set then).
    const conversation = compaction && !work.parts ? undefined : this.conversationOf(work.who);
    const lockKey = conversation ? this.keyOf(conversation) : undefined;
    let key = compaction ? undefined : lockKey;
    const store = this.pool.store;
    /**
     * The relayed results agy has not received that this turn's prompt tells first (`relayDue`), read
     * once the conversation is locked: a main turn's, or an in-session compaction's.
     */
    let relayNow: { ids: string[]; lines: string[]; gone: string[] } = { ids: [], lines: [], gone: [] };
    /** Read `relayNow` for the locked conversation, and let open calls with nothing to tell leave the record. */
    const readRelays = (forCompaction: boolean): void => {
      const record = lockKey ? store.get(lockKey) : undefined;
      if (!lockKey || !record) return;
      relayNow = relayDue(record, json.messages, forCompaction);
      const gone = new Set(relayNow.gone);
      const staleCard = !!record.question && gone.has(record.question);
      if (staleCard || record.relayOpen?.some((entry) => gone.has(entry.id))) {
        const left = record.relayOpen?.filter((entry) => !gone.has(entry.id)) ?? [];
        store.update(lockKey, record.agySessionId, { relayOpen: left.length ? left : undefined, ...(staleCard ? { question: undefined } : {}) });
      }
    };
    /** Claim the conversation (`historyDigest: null`) on disk; one that cannot be saved is never continued again. */
    const claim = (record: Binding): boolean => {
      // agy's title names the conversation, whichever agy session holds it now.
      const title = record.title ?? store.get(key!)?.title;
      // The cards whose answers agy took stay known for the conversation: an old answer riding beside
      // a later message is history, and one resent alone is never handed over again.
      const answered = (record.answered ?? store.get(key!)?.answered)?.slice(-ANSWERED_KEEP);
      const answeredBy = (record.answeredBy ?? store.get(key!)?.answeredBy)?.slice(-ANSWERED_KEEP);
      const answeredAt = record.answeredAt ?? store.get(key!)?.answeredAt;
      // A late answer to the card still open on the record keeps that card's id until agy has the
      // prompt (`take`), so the answer still finds this session if agy exits before.
      const open = store.get(key!)?.question;
      const question = open && (("cards" in work && work.cards?.includes(open)) || relayNow.ids.includes(open)) ? open : undefined;
      // Relayed results agy has not received stay open whichever agy session holds the conversation.
      const relayOpen = store.get(key!)?.relayOpen;
      // So do the notifications told as turns of their own: the conversation heard them (red-team 2026-12-11:
      // lost at the next turn's claim, a notification turn retried after it ran agy again).
      const notes = (record.notes ?? store.get(key!)?.notes)?.slice(-64);
      if (store.set(key!, { ...record, historyDigest: null, normaliser: NORMALISER_VERSION, ...(title ? { title } : {}), ...(answered?.length ? { answered } : {}), ...(answeredBy?.length ? { answeredBy } : {}), ...(answeredBy?.length && answeredAt ? { answeredAt } : {}), ...(question ? { question } : {}), ...(relayOpen?.length ? { relayOpen } : {}), ...(notes?.length ? { notes } : {}), lastUsed: Date.now() })) return true;
      if (store.markUnusable(key!)) this.log.warn(`agy ${this.name}: the claim on a conversation's agy session could not be saved; it is not continued again and replays into a fresh session`);
      return false;
    };

    // The request being answered: its disconnect, and the reply written to it. A turn that waits for the
    // person's answer to agy's question moves all three to the request that brings the answer.
    let disconnected = new AbortController();
    let onClose = (): void => { if (!res.writableEnded) disconnected.abort(new Error("client disconnected")); };
    res.on("close", onClose);
    let signal = disconnected.signal;
    const turnWorkers = new AbortController();
    /**
     * The request's newest message when its client leaving may be Claude Code's "send now" (the person
     * queued a message during this main session's turn: §4d-iii "Steering"), else undefined.
     */
    const holdCut = (): string[] | undefined => {
      if (compaction || work.who.agentId || !key || !this.pool.steered(key)) return undefined;
      return cutOf(json.messages);
    };
    // A client that may come back as "send now" leaves the turn's delegated workers running: the turn is held
    // for the resend, and only a real cancel (the hold let go, no hold taken: `SteerHost.released`) stops them.
    const onTurnDisconnect = (): void => { if (!holdCut()) turnWorkers.abort(signal.reason); };
    signal.addEventListener("abort", onTurnDisconnect, { once: true });
    const opened = (): void => this.log.warn(`agy ${this.name}: no output in ${Math.round(this.timings.holdMs / 1000)} s; opening the stream, so a later failure can no longer go to a fallback`);
    // The answer's links into the folder are written the way Claude's are (relative); a compaction's summary is not an answer.
    const linkRoot = compaction ? undefined : cwd;
    // agy's deliverables (local files outside the folders the app opens) are linked as copies the Claude app
    // can open: in the session's scratchpad as Claude Code's environment section names it (read here only,
    // never told to agy).
    const deliverables = linkRoot ? deliverablesFor(systemTexts(json.system, json.messages), linkRoot) : undefined;
    let reply = new Reply(res, json.stream === true, model, this.timings, opened, linkRoot, deliverables, (file) => placeImage(file));
    // A compaction's summary is sent whole, once it is known to be one Claude Code adopts (`release` below).
    if (compaction) reply.withhold();
    // The main session's turn tells the session's band what it is doing now; a worker's and a
    // compaction's do not (the band is the main chat's, and its workers have cards of their own).
    const live = !compaction && !work.who.agentId && work.who.session && this.progress ? { session: work.who.session, progress: this.progress } : undefined;
    // A worker's turn keeps the same steps apart, for its own card (2026-12-17: an agy worker's card said
    // "thinking, tools 0" for five minutes while agy ran tools and wrote its answer). `owner` is the turn,
    // whichever response of it is being written; the entry starts once agy is prompted.
    const workerLive = !compaction && work.who.agentId && work.who.session && this.progress ? { session: work.who.session, agent: work.who.agentId, progress: this.progress, owner: {} } : undefined;
    const follow = (target: Reply): void => {
      if (live) target.onStep = (now) => now ? live.progress.set(live.session, now.line, target, now.step) : live.progress.clear(live.session, target);
      if (workerLive) {
        target.onStep = (now) => workerLive.progress.workerStep(workerLive.session, workerLive.agent, workerLive.owner, now);
        target.onWrite = () => workerLive.progress.workerWriting(workerLive.session, workerLive.agent, workerLive.owner);
      }
    };
    /** agy's own tool calls in a worker's turn, by ACP id, each once (refused ones did not run). */
    const workerToolIds = new Set<string>();
    follow(reply);
    // A main session's agy may ask the person (its `ask_question`), shown as Claude Code's own card
    // when the request being answered offers AskUserQuestion; a worker or a compaction has no card.
    const asksMain = !work.who.agentId;
    const canAsk = (): { textQuestions: boolean; previews: boolean } | undefined => {
      if (compaction || work.who.agentId || !key) return undefined;
      const tool = askTool(json.tools);
      return tool ? { textQuestions: rendersTextQuestions(tool), previews: takesPreview(tool) } : undefined;
    };
    // agy's calls of the Claude app's tools go out as Claude Code's own tool calls in a main session's turn
    // (never a worker's or a compaction's); the MCP server only offers a tool whose real one the request has.
    // A call may have been queued before the previous card changed the mode or removed a tool.
    const relayHost = (call: RelayRequest): boolean => {
      if (compaction || work.who.agentId || !key || (mode === "plan" && !readOnlyRelay(call))) return false;
      const offered = offeredTools(json);
      if (!offered.has(call.real)) return false;
      if (call.tool !== "browser_sequence") return true;
      const prefix = call.real.slice(0, -"browser_batch".length);
      return Array.isArray(call.input.actions) && call.input.actions.every((step) => offered.has(prefix + step.name));
    };
    // The images agy's answer linked are shown in the conversation with the app's SendUserFile, in a main
    // session's turn whose request offers it (the desktop app's); not in plan mode, where the tool could
    // ask the person. Each image once per conversation, again only once it changed. An image is shown
    // where the answer links it (owner, 2026-12-11: all of them at the answer's end, under a caption,
    // put a report's image under the wrong section): the response ends on its card there and the answer
    // goes on in the next one. Only images whose place is not known (a recovered answer) go at the end.
    /** The images this turn took to show in place: the end's card leaves them out. */
    const placed = new Set<string>();
    const versionOf = (file: string): string | undefined => {
      try { const stat = fs.statSync(file); return stat.isFile() ? `${stat.size}:${Math.trunc(stat.mtimeMs)}` : undefined; } catch { return undefined; }
    };
    const imagesHost = (): ImagesHost | undefined => {
      if (compaction || work.who.agentId || !key || !deliverables || mode === "plan") return undefined;
      if (!offeredTools(json).has(SEND_FILE_TOOL)) return undefined;
      const conversation = key;
      const linked = deliverables;
      // Recorded as shown only once Claude Code's result says the app took them (red-team round 2,
      // 2026-12-11: recorded when the card went out, an image whose card was withdrawn or refused was
      // never offered again).
      const shownFor = (files: readonly string[]): (() => void) => {
        const versions = files.flatMap((file) => { const version = versionOf(file); return version ? [{ file, version }] : []; });
        return () => {
          let now = this.pool.filesShown.get(conversation);
          if (!now) this.pool.filesShown.set(conversation, now = new Map());
          for (const one of versions) now.set(one.file, one.version);
        };
      };
      return {
        place: (file) => {
          if (!mediaKind(file) || placed.has(file)) return false;
          const version = versionOf(file);
          if (!version || this.pool.filesShown.get(conversation)?.get(file) === version) return false;
          placed.add(file);
          return true;
        },
        unplace: (file) => { placed.delete(file); },
        shownFor,
        take: () => {
          const shownFiles = this.pool.filesShown.get(conversation);
          const files = mediaFiles(linked.files.filter((file) => !placed.has(file))).filter((file) => {
            const version = versionOf(file);
            return !!version && shownFiles?.get(file) !== version;
          });
          return { files, shown: shownFor(files) };
        },
      };
    };
    /** Whether a link to `file` is an image shown where it is linked (links.ts). */
    const placeImage = (file: string): boolean => imagesHost()?.place(file) ?? false;
    // agy's task list is drawn as Claude Code's own task card in a main session whose request offers a
    // task tool (TodoWrite, or TaskCreate and TaskUpdate, or the desktop app's `update_plan`); elsewhere it
    // stays the thinking block's checklist.
    const taskCard = (): TaskHost | undefined => {
      if (compaction || work.who.agentId || !key) return undefined;
      const tools = taskTools(offeredTools(json));
      if (!tools) return undefined;
      // Kept in memory; after a router restart rebuilt from the router's task cards in the history Claude
      // Code sends, so its tasks are updated, not created again, and the app's list goes on as a continuation.
      let book = this.pool.taskBooks.get(key);
      if (!book) this.pool.taskBooks.set(key, book = taskBookFrom(json.messages));
      const conversation = key;
      if (!this.pool.planShown.has(conversation) && planShownIn(json.messages)) this.pool.planShown.add(conversation);
      return { tools, book, shown: this.pool.planShown.has(conversation), taken: () => { this.pool.planShown.add(conversation); } };
    };
    // agy's plan is drawn as Claude Code's plan approval card (ExitPlanMode) in a main plan-mode turn
    // whose request offers ExitPlanMode and names Claude Code's plan file; elsewhere it stays answer text.
    const planCard = (): PlanHost | undefined => {
      if (mode !== "plan" || compaction || work.who.agentId || !key) return undefined;
      if (!offeredTools(json).has("ExitPlanMode")) return undefined;
      const file = planFile(json);
      if (!file) return undefined;
      return {
        file,
        approve: async (signal) => {
          // Out of plan mode as a turn outside it runs: the mode the person's Claude Code took on approval
          // (the approval's request reports it; ExitPlanMode's result text does not say); with no word,
          // the asking mode (`agyModeFor` fails closed).
          // Permission requests meanwhile go by the stricter of plan and the new mode (`switching`); a
          // switch that fails leaves the turn in plan mode's rules.
          const next = ordinaryMode(work.who);
          switching = next;
          await session!.configure(agyModel, effort, next, signal);
          mode = next;
          switching = undefined;
        },
      };
    };
    // The person's mid-turn messages reach agy's running prompt in a main session's turn (§4d-iii
    // "Steering"): the mod's signal opens a steer point, and a "send now" resend after the client left
    // continues the turn. Never a worker's or a compaction's.
    const steerHost = (): SteerHost | undefined => {
      if (compaction || work.who.agentId || !key) return undefined;
      const steerKey = key;
      return {
        listen: (signal) => this.pool.steerListen(steerKey, signal),
        count: () => this.pool.steerCount(steerKey),
        covered: () => this.pool.steerCovered(steerKey),
        cover: (upTo) => this.pool.steerCover(steerKey, upTo),
        hold: () => {
          const cut = holdCut();
          return cut ? { cut } : undefined;
        },
        released: (reason) => { if (!turnWorkers.signal.aborted) turnWorkers.abort(reason); },
        ...(this.workers && work.who.session ? { workers: workerFeed(this.workers, work.who.session, "notified" in work ? work.notified : undefined) } : {}),
      };
    };
    /** The calls already reported on the rows of earlier requests of this turn (a question's card). */
    let earlier: RequestUsage | undefined;
    /** Resolved when the turn is over (its lock released): what withdrawing its question waits for. */
    const over = Promise.withResolvers<void>();
    /**
     * The question cards whose answers the turn's current part carries (`pool.answered`), from the moment
     * agy is given them until the part ends with another card, its reply, or a cut. Kept on the record
     * as well (`answered`), so a resend after a restart is not handed to agy again either. The request
     * that brought them is remembered by its exact messages (`hash`, `answeredBy`): sent again unchanged
     * it is a resend even with the person's words beside the answer.
     */
    type Taking = { ids: string[]; hash: string; sessionId: string; changed: PromiseWithResolvers<void>; record?: (() => void) | undefined; gated?: boolean; written?: boolean };
    /** `answeredAt` with `hash` stamped now, keeping only the hashes `answeredBy` still holds. */
    const stamped = (answeredBy: readonly string[], answeredAt: Record<string, number> | undefined, hash: string): Record<string, number> =>
      Object.fromEntries([...answeredBy].map((one) => [one, one === hash ? Date.now() : answeredAt?.[one]] as const).filter((entry): entry is readonly [string, number] => entry[1] !== undefined));
    let taking: Taking | undefined;
    const taken = (): Map<string, AnsweredCard> => {
      let cards = this.pool.answered.get(lockKey!);
      if (!cards) this.pool.answered.set(lockKey!, cards = new Map());
      return cards;
    };
    /**
     * `late`: the answers go to agy as a prompt (a late answer), which agy may never take in (it exits
     * first). They are marked running at once, so a resend meanwhile waits rather than running twice,
     * but recorded as taken — on the record, the open card's `question` cleared — only once agy shows
     * it took the prompt (`recordTaken`, from `onDelivered`). Until then a cut leaves them answerable.
     * `gated`: a relayed call's result handed to agy's waiting MCP call, which agy has received only once
     * it was written to agy and agy then sent another protocol message, or its turn ended normally
     * (`recordReceived`); never because agy reported something or opened another card, which may have
     * been on its way before (red-team round 2). `marks`: off for an in-session compaction, whose
     * summary is no reply a resend may get.
     */
    const take = (ids: string[], sessionId: string, messages: unknown, late = false, gated = false, marks = true): void => {
      if (!lockKey) return;
      const hash = messagesHash(messages);
      const changed = Promise.withResolvers<void>();
      const record = (): void => {
        const now = store.get(lockKey);
        const open = now?.question;
        const relayOpen = now?.relayOpen?.filter((entry) => !ids.includes(entry.id));
        const answeredBy = [...new Set([...(now?.answeredBy ?? []), hash])].slice(-ANSWERED_KEEP);
        store.update(lockKey, sessionId, {
          answered: [...new Set([...(now?.answered ?? []), ...ids])].slice(-ANSWERED_KEEP),
          answeredBy,
          answeredAt: stamped(answeredBy, now?.answeredAt, hash),
          ...(late && open && ids.includes(open) ? { question: undefined } : {}),
          // A relayed result agy received is no longer open.
          ...(relayOpen && relayOpen.length !== now?.relayOpen?.length ? { relayOpen: relayOpen.length ? relayOpen : undefined } : {}),
        });
      };
      taking = { ids, hash, sessionId, changed, ...(late ? { record } : {}), ...(late && gated ? { gated } : {}) };
      if (marks) for (const id of [...ids, requestKey(hash)]) taken().set(id, { kind: "running", changed: changed.promise, at: Date.now() });
      if (!late) record();
    };
    /** A late answer's prompt reached agy (it showed it took the prompt in): its cards are taken from now on, also after a restart. */
    const recordTaken = (): void => {
      const record = taking?.record;
      if (!record || taking!.gated) return;
      taking!.record = undefined;
      record();
    };
    /** A relayed result agy received (`take`'s `gated`): recorded whether or not its part of the turn is still the current one. */
    const recordReceived = (mine: Taking | undefined): void => {
      const record = mine?.record;
      if (!record) return;
      mine.record = undefined;
      record();
    };
    /**
     * `released`: the turn failed after agy only looked (read, searched), and the person was told to send
     * the message again: the request and its cards are forgotten, on the record too, so that retry runs
     * rather than getting a 409 (red-team 2026-12-11).
     */
    const settleTaken = (state: Exclude<AnsweredCard, { kind: "running" }>, released = false): void => {
      if (!taking) return;
      // A late answer agy never took in stays answerable: its resend is handed to agy, not refused.
      const untaken = !!taking.record || released;
      for (const id of [...taking.ids, requestKey(taking.hash)]) {
        if (taken().get(id)?.kind !== "running") continue;
        if (untaken) taken().delete(id);
        else taken().set(id, { ...state, at: Date.now() });
      }
      const now = !lockKey ? undefined : store.get(lockKey);
      if (released && now && !taking.record) {
        const ids = taking.ids;
        const hash = taking.hash;
        const answered = now.answered?.filter((id) => !ids.includes(id));
        const answeredBy = now.answeredBy?.filter((one) => one !== hash);
        const answeredAt = now.answeredAt ? Object.fromEntries(Object.entries(now.answeredAt).filter(([one]) => one !== hash)) : undefined;
        store.update(lockKey!, now.agySessionId, { answered: answered?.length ? answered : undefined, answeredBy: answeredBy?.length ? answeredBy : undefined, answeredAt: answeredAt && Object.keys(answeredAt).length ? answeredAt : undefined });
      } else if (!untaken && now?.answeredBy?.includes(taking.hash)) {
        // Its retry window runs from the turn's end too, also across a restart.
        store.update(lockKey!, taking.sessionId, { answeredAt: stamped(now.answeredBy, now.answeredAt, taking.hash) });
      }
      taking.changed.resolve();
      taking = undefined;
    };
    let lock: Awaited<ReturnType<AgyPool["lock"]>> | undefined;
    /** The Claude Code session this main turn marks busy for the worker bridge, until it ends. */
    let busyFor: string | undefined;
    let session: AgySession | undefined;
    let acted = false;
    /** The tools agy started or was allowed this turn that were not denied (by call id), and the titles of what the person denied (`notRunLine`). */
    const ranTools = new Set<string>();
    const declined: string[] = [];
    const deniedTools = new Set<string>();
    /** A card other than a permission card went out (a question, a task list, workers, images, a plan): agy did more than ask to run something. */
    let otherCard = false;
    /**
     * agy started a tool that may change something (an edit, a command, anything but reading, searching,
     * fetching or thinking), or a card went out: a failure then may have left changes behind (`acted` alone
     * means it only looked). Audit 2026-12-11: a failure after reads alone said files may have changed.
     */
    let mayHaveChanged = false;
    /** The tools agy started this turn that may change things, by agy's title: a resend's note names them (`resendTask`). */
    const started: string[] = [];
    /** The files agy opened this turn, by its titles, for `Binding.mediaRefused`. */
    const openedFiles: string[] = [];
    /** The conversation's last session ended on a file Google refused: this turn goes on without it, told these files. */
    let mediaRefused: Binding["mediaRefused"];
    /** …in a fork of that session, taken where its last good turn ended (`Binding.good`). */
    let forkFrom: { id: string; step: string } | undefined;
    /** The turn failed on the router's side after agy started work: its resend continues the session (`Binding.resend`). */
    let resendable: string | undefined;
    /** The mark this turn continues (Claude Code's resend of a cut turn): kept on the record until the continuation ends well, or fails again. */
    let resentFrom: NonNullable<Binding["resend"]> | undefined;
    /** The turn failed with nothing changed and the response says so: its request is not kept as taken (`settleTaken`). */
    let released = false;
    /** The prompt went out; before that, every request was a bounded setup request (`AgySetupStalled`). */
    let prompting = false;
    /** The turn's model calls in agy's conversation database, read from just before the prompt. */
    let watch: AgyCallWatch | undefined;
    /**
     * An in-session compaction: the record before it, the chain digest of what it summarises, whether
     * that is only an older part of what the session holds, and how many of the session's messages
     * follow that part.
     */
    let compactFrom: { prior: Binding; base: string; partial: boolean; after: number } | undefined;
    /** Agy's calls as the turn's own row reports them: the count and totals, and an unaccounted rest as its usage. */
    const reported = (calls: CallSummary | undefined, total?: RequestUsage): Pick<AgyOutcome, "calls" | "usage"> => {
      if (!calls) return total ? { usage: total } : {};
      const rest = remainder(total, calls.sum);
      return { calls: { n: calls.n, total: total ?? calls.sum }, ...(rest ? { usage: rest } : {}) };
    };
    let label = compaction ? "compaction" : "new session";
    const turn: AgyTurnInfo = {
      kind: compaction ? "compaction" : work.who.agentId ? "worker" : "main", provider: this.name, since: Date.now(),
      ...(!compaction && work.who.session ? { session: work.who.session } : {}),
    };
    /** agy showed it took the prompt in (`prompt`'s `onDelivered`). */
    let delivered = false;
    /**
     * A prompted turn was cut: its record (still claimed, no digest) remembers the conversation it had
     * up to its own message, so Claude Code's resume note can continue the session that holds its work.
     * Only once agy took the prompt in: a session that may never have received the task would be told
     * only "resume" and lose it, so a cut before that leaves the record unmarked and the resume replays.
     */
    let interruptedMarked = false;
    const markInterrupted = (): void => {
      if (interruptedMarked || compaction || !key || !session?.sessionId) return;
      if (!delivered) {
        this.log.info(`agy ${this.name}: turn cut before agy acknowledged its prompt; a resume replays the task`);
        interruptedMarked = true;
        return;
      }
      interruptedMarked = true;
      const newest = normaliseMessage((json.messages as unknown[])[newestUserIndex(json.messages)]);
      // A plain message's blocks too: Claude Code's "send now" resends it with the queued words joined on.
      const cut = cutOf(json.messages);
      store.update(key, session.sessionId, { interrupted: digestTurns(withoutTrailingReplies([...work.history, ...(newest ? [newest] : [])])), cut: cut ? { history: digestTurns(work.history), blocks: cut } : undefined });
    };
    /** A steer agy has not received yet, on the record (`Binding.steerPending`); its id, to drop it once agy has it. */
    let steerPendingCount = 0;
    const addSteerPending = (text: string, images: readonly ContentBlock[], cards: readonly string[] = []): string | undefined => {
      if (compaction || !key || !session?.sessionId) return undefined;
      const id = `${Date.now().toString(36)}-${++steerPendingCount}`;
      const keys = images.flatMap((image) => (image.type === "image" ? [imageKey(image.data)] : []));
      store.update(key, session.sessionId, { steerPending: [...(store.get(key)?.steerPending ?? []), { id, text, images: keys, ...(cards.length ? { cards: [...cards] } : {}) }] });
      return id;
    };
    /**
     * Claude Code's notifications beside a card's result, kept on the record (`steerPending` with `notes`) from
     * the moment they are owed until agy has them: Claude Code never sends them again, so a turn that ends
     * without telling them (its card withdrawn, its mode refused, a cut) leaves them to the session that
     * continues (red-team round 2, 2026-12-11). Ids of this turn's such entries agy does not have yet.
     */
    const notesPendingIds = new Set<string>();
    const addNotesPending = (notified: { text: string; ids: readonly string[] }): string | undefined => {
      if (compaction || !key || !session?.sessionId) return undefined;
      const id = `${Date.now().toString(36)}-${++steerPendingCount}`;
      store.update(key, session.sessionId, { steerPending: [...(store.get(key)?.steerPending ?? []), { id, text: notified.text, images: [], notes: [...notified.ids] }] });
      notesPendingIds.add(id);
      return id;
    };
    /** Notifications kept for this session by an earlier turn, told first in this one (`untoldSteers`): on the record once agy has them. */
    let untoldNoteIds: string[] = [];
    const dropSteerPending = (id: string): void => {
      notesPendingIds.delete(id);
      const now = key ? store.get(key) : undefined;
      if (!key || !now?.steerPending?.some((one) => one.id === id)) return;
      const left = now.steerPending.filter((one) => one.id !== id);
      store.update(key, now.agySessionId, { steerPending: left.length ? left : undefined });
    };
    /**
     * An in-session compaction whose summary Claude Code never got (the client left, agy failed): its
     * session now holds a summary request and part of an answer that no history Claude Code sends will
     * have, so the record stops claiming any conversation and the next turn replays. agy's `/compact` is
     * not run for it.
     */
    /** The answer went to a client still there (for a compaction, the summary Claude Code adopts). */
    let summaryOut = false;
    /** The conversation whose agy `/compact` this compaction leaves owed once its summary is out (`compactOwed`). */
    let owedFor: string | undefined;
    /** The card out while this compaction runs beside the waiting turn, and what the compaction summarises: the summary given is kept on it (`QuestionWait.summary`). */
    let cardOpen: QuestionWait | undefined;
    let summaryKey: string | undefined;
    let resumeCard: (() => void) | undefined;
    const forgetCompaction = (): void => {
      if (!inSession || !prompting || summaryOut || !key || !session?.sessionId) return;
      // The chain stays: the session still holds the conversation it names, and the next turn continues
      // it, told its last turn was not recorded as finished (2026-12-11: it used to replay).
      store.update(key, session.sessionId, { historyDigest: null, compacted: undefined });
    };
    try {
      if (!cli) throw Object.assign(new Error("agy not found"), { code: "ENOENT" });
      if (lockKey && compaction && this.pool.questions.has(lockKey)) {
        // The conversation's turn waits on one of its cards — the person's answer to agy's question, or
        // the result of a task card agy works on past — which may come right after this compaction
        // (Claude Code compacts before sending it): it is left waiting, and the summary is written from
        // the transcript in a throwaway session. agy's own context is then still the whole conversation,
        // so its own `/compact` is owed: it runs at the end of the turn that goes on in its session, and
        // until then Claude Code is told the size of what it sends (`compactOwed`; 2026-12-10, a task list
        // card out during an autocompact told the next response agy's whole context, and Claude Code
        // compacted again at once).
        const open = this.pool.questions.get(lockKey);
        // The same compaction again while the same card is out (Claude Code's retry, a second autocompact
        // before the card's result) gets the summary already given, agy not run: one card-held period makes
        // one summary and leaves one owed `/compact` (2026-12-15/16, TabRipple). Keyed by the exact summary prompt
        // agy would be given (the rendered transcript, the person's instructions, the instruction files): a
        // compaction that differs in anything it tells (a worker's report that came meanwhile) is another one.
        summaryKey = crypto.createHash("sha256").update(work.compaction).digest("hex");
        if (open?.summary && summaryKey && open.summary.key === summaryKey) {
          const text = open.summary.text;
          reply.push(text);
          const shown = contextUsage(undefined, text, estimateTokens(json as unknown as AnthropicRequest), 0);
          reply.done(shown);
          this.log.info(`agy ${this.name}: the same compaction again while the conversation's card is out; the summary already written for it is sent again, agy not run`);
          return { status: 200, bytes: reply.bytes, stopReason: "end_turn", messageId: reply.messageId, context: shown.ctx, note: "compaction again while the card is out: the summary already given sent again; agy not run" };
        }
        cardOpen = open;
        resumeCard = open?.pauseForSummary?.();
        label = open?.launch ? "compaction; the conversation's agy turn waits for worker launch results" : open?.task ? "compaction; the conversation's agy turn works on past its task list card" : open?.images ? "compaction; the conversation's agy turn waits for its images card's result" : "compaction; the conversation's agy turn waits for the person's answer";
        // Owed only once the summary has reached Claude Code (`owedFor`, at the reply's end): a summary that
        // failed, or whose client left, compacted nothing, and Claude Code still holds the whole conversation.
        if (store.get(lockKey)) owedFor = lockKey;
      } else if (lockKey && compaction) {
        // A compaction waits a short while for a turn still holding its conversation (usually that turn's
        // last moments); past that it writes the summary from the transcript in a throwaway session,
        // which acts on nothing, rather than failing Claude Code's compaction busy.
        try {
          lock = await this.pool.lock(lockKey, signal, Math.min(this.timings.compactionWaitMs, this.timings.lockWaitMs));
        } catch (error) {
          if (!(error instanceof AgyBusy)) throw error;
          label = "compaction; the conversation's agy session is busy";
        }
      } else if (lockKey) {
        lock = await this.pool.lock(lockKey, signal, this.timings.lockWaitMs);
        // A main session Claude Code forked from another (an edited message resent) continues its parent's agy session.
        if (!work.who.agentId && work.who.session && !store.get(lockKey)) await this.adoptForkParent(lockKey, work.who.session, cwd, json.messages, signal);
        // A steer signal is this turn's only when it names this Claude Code turn (or names none).
        if (!work.who.agentId) this.pool.steerTurn(lockKey, work.who.turnId);
        // While this main turn runs, a worker's report goes to agy as a steer, not as a notification turn.
        if (!work.who.agentId && work.who.session && this.workers) {
          busyFor = work.who.session;
          this.workers.setBusy(busyFor, true);
        }
        // Checked again under the lock: two copies of one request (Claude Code's retry while the first
        // still ran) both passed `sentBefore` before either took its answers, and the second waited here
        // for the first. It gets what the first got, as any resend does; agy is not told twice
        // (red-team round 2, 2026-12-10).
        const again = await this.sentBefore(res, json, model, lockKey, !!personText(json.messages) || taskImages(json.messages).length > 0 || !!queuedWords(json.messages), "notes" in work && work.notes ? { ids: work.notes } : undefined);
        if (again) return again;
        // A new turn: the cards an earlier one took answers for are no longer resent.
        this.pool.answered.delete(lockKey);
        readRelays(false);
      }
      this.pool.turns.add(turn);
      const env = agyEnvironment(process.env, this.routerPort);
      let replay = true;
      /** "; model a → b" when a continued conversation's turn is on another model than its session's last. */
      let switched = "";
      let digest: string | undefined;
      let binding: Binding | undefined;
      let continuing = false;
      let resuming = false;
      /** Claude Code's resend of a request whose turn failed on the router's side: it resumes that cut session. */
      let resent = false;
      /** " after agy's compaction": the compacted conversation continues the session agy compacted. */
      let afterCompaction = "";
      /** The person's message without the summary it arrived joined with, for agy's compacted session. */
      let openingTask: string | undefined;
      /** What Claude Code's "send now" resend of the cut turn added (`addedAfter`): all agy is handed of its message. */
      let sendNow: { text: string; images: ContentBlock[] } | undefined;
      /** The person's new message after they stopped the cut turn: it continues that turn's session, told of the stop. */
      let afterStop = false;
      /** The history differs from what the bound session holds: the router's note of what changed (`continuation`). */
      let changed: Continuation | undefined;
      if (!compaction) {
        digest = digestTurns(work.history);
        binding = key ? store.get(key) : undefined;
        if (binding?.mediaRefused) {
          mediaRefused = binding.mediaRefused;
          const good = binding.good;
          if (good && good.normaliser === NORMALISER_VERSION && binding.cwd === cwd) {
            forkFrom = { id: binding.agySessionId, step: good.step };
            // The record as it stood when that turn ended; the instruction files are told again, as the lost turn may have been the one that heard them.
            const { agySessionId, model: last, opening: began, steerPending, title } = binding;
            binding = {
              agySessionId, cwd, model: last, historyDigest: good.history, chain: good.chain, normaliser: good.normaliser, good, lastUsed: binding.lastUsed,
              ...(began !== undefined ? { opening: began } : {}), ...(good.notes ? { notes: good.notes } : {}), ...(steerPending ? { steerPending } : {}), ...(title ? { title } : {}),
            };
          } else {
            binding = undefined;
            label = "the last session held a file Google refused; replaying";
          }
        }
        // Claude Code's resume note after a cut turn continues the session that was cut, which holds the
        // work agy did before the cut, when the conversation is the one that turn had (its history up to
        // the cut message, the partial reply aside). Anything else after a cut still replays.
        resuming = !!binding && !!work.resume && binding.historyDigest === null && binding.cwd === cwd &&
          !!binding.interrupted && binding.interrupted === digestTurns(withoutTrailingReplies(work.history));
        // Claude Code's resend of the very request whose turn failed on the router's side (`Binding.resend`):
        // the cut session holds that request and the work agy did on it, so it continues, told what ran.
        // Decided in `handle` (within the retry window, `resendOf`); here the record must still be that cut turn's.
        // Its mark stays on the record through the continuation's claim until the continuation ends well (`resentFrom`).
        if (binding && !resuming && !!work.resent && binding.historyDigest === null && binding.cwd === cwd && binding.resend?.hash === messagesHash(json.messages)) {
          resuming = true;
          resent = true;
          resentFrom = binding.resend;
        }
        // The answer to the card this session left open continues it whatever the history now says:
        // Claude Code may have compacted it while the card waited, and the router restarted since.
        // So does a relayed result agy never received, told now (`relayNow`).
        if (binding && !resuming && binding.question && binding.cwd === cwd && (work.cards?.includes(binding.question) || relayNow.ids.includes(binding.question))) resuming = true;
        // Claude Code's "send now" after the turn was cut: the cut request again, the person's queued words
        // and images joined onto its message. The session that was cut holds that message and the work
        // done on it, so it continues with only what was added (2026-12-10: it replayed into a new one).
        if (binding && !resuming && binding.historyDigest === null && binding.cut && binding.cwd === cwd && binding.cut.history === digest && !work.cards?.length) {
          sendNow = addedAfter(binding.cut.blocks, json.messages);
          if (sendNow) resuming = true;
        }
        // The person's new message after they stopped the turn (Esc), as Claude goes on after Esc: the
        // session that was cut holds the conversation and the work done on it, so it continues with the
        // message and a note of the stop, not a replay of everything into a new one (owner, 2026-12-11:
        // each Esc then a message replayed 200k–770k tokens uncached, and agy lost its own context). The
        // conversation is the cut turn's up to its message (its partial reply and Claude Code's stop
        // notes aside). Only a turn agy took in is marked `interrupted`; a cut before that still replays.
        if (binding && !resuming && !work.resume && binding.historyDigest === null && !!binding.interrupted && binding.cwd === cwd && !work.cards?.length &&
            binding.interrupted === digestTurns(withoutStoppedReply(work.history))) {
          afterStop = true;
          resuming = true;
        }
        // After agy compacted its own session for Claude Code's compaction, the compacted conversation
        // (that summary, then the turns it left out) is the one the session holds. A summary that kept
        // no earlier turn arrives joined with the person's message: agy is told only theirs. The same
        // shape after a compaction agy did not write (Claude compacted) is told as a summary below.
        const opening = !work.history.length ? compactedOpening(json.messages) : undefined;
        // A worker notification Claude Code joined to its summary: agy is told the router's words for the
        // reports (`work.task`), never the plugin's framed message as the person's words.
        const notified = "notified" in work && !!work.notified?.length;
        if (binding && !resuming && binding.compacted && binding.cwd === cwd && binding.historyDigest !== null && continuesCompaction(opening ? [opening.summary] : work.history, binding.compacted, binding.chain)) {
          afterCompaction = " after agy's compaction";
          openingTask = opening ? (notified ? work.task : opening.task) : undefined;
        }
        // Anything else that differs from what the bound session holds (a rewind or an edit, another
        // model's turns, a cut turn, a compaction on Claude Code's side, another folder) continues the
        // same session with the router's note of what changed (`continuation`); it never replays.
        changed = binding && !resuming && !afterCompaction ? this.continuation(binding, cwd, digest, json.messages, work.history, opening, this.workerOf(work.who)) : undefined;
        // Told the summary, agy is handed the person's message alone as the task.
        if (changed && opening) openingTask = notified ? work.task : opening.task;
        continuing = !!binding;
        // The bound session is claimed (its digest cleared) only right before the prompt goes out, so a
        // setup that fails first (a stalled resume, a sign-in refusal) leaves the conversation
        // continuable. Whether a claim can be saved is asked now, without clearing anything: one that
        // cannot be written would leave the old digest there, which would let a crash mid-turn resume
        // past this turn, so the conversation is never continued again in this process and this turn
        // replays instead.
        if (continuing && !store.touch(key!)) {
          if (store.markUnusable(key!)) this.log.warn(`agy ${this.name}: the claim on a conversation's agy session could not be saved; it is not continued again and replays into a fresh session`);
          continuing = false;
          label = "binding not saved; replaying";
        }
      } else if (lockKey && lock && work.parts) {
        // A compaction whose conversation the bound session holds (all of it, or the older part Claude
        // Code summarises) is agy's to do in that session.
        const bound = store.get(lockKey);
        const base = bound ? this.compactsInSession(bound, cwd, work.parts.prefix) : undefined;
        // A cut inside the replay that opened the session cannot be described to agy: the summary is
        // written from the transcript in a throwaway session, as for a conversation agy does not hold.
        if (bound && base && this.cutInOpening(bound, work.parts.prefix, base)) label = "compaction; it ends inside the replay that opened the conversation's agy session";
        else if (bound && base) {
          binding = bound;
          inSession = true;
          continuing = true;
          key = lockKey;
          // agy compacts its own context in this compaction: nothing is owed any more.
          this.pool.compactOwed.delete(lockKey);
          // The chain's links are one per normalised message, its last of all the session holds.
          const after = bound.chain ? bound.chain.length - 1 - bound.chain.indexOf(base) : 0;
          compactFrom = { prior: bound, base, partial: after > 0, after };
        }
      }
      // Another model (or effort) is set on the same agy session by `configure` below.
      if (continuing && binding && binding.model !== model) switched = `; model ${agyModelId(binding.model)} → ${agyModel}`;
      if (continuing && binding) {
        reply.startInput = binding.used ?? 0;
        // A sign-in change still being told apart from a token refresh is waited for (at most a few
        // seconds, none when nothing is pending), so `take` goes by the confirmed verdict.
        await this.pool.loginSettled();
        session = this.pool.take(key!);
        // A warm process started under the other native-subagents setting is restarted to follow it.
        // Likewise one started under the other `claudeSkills` setting.
        const skillsWanted = !!this.skills && this.cfg.claudeSkills !== false;
        // A process started without the folder because it could not be written (`startAgy`) is kept while
        // that is still so, and restarted with the mount once the folder can be written.
        const skillsAsWanted = !session || session.claudeSkills === skillsWanted || (skillsWanted && this.claudeSkillsFolder(cwd) === undefined);
        // A turn without agy's terminal sandbox (`unsandboxed`) never runs in a process that was once in
        // agy's `auto`, which turned the sandbox on: whether leaving `auto` turns it off in the same process
        // is not measured, so the process is restarted on the same agy session (2026-12-16). Except one that
        // holds commands agy left running in the background (`backgroundUntil`: a dev server), which a restart
        // would end: it switches mode in-process, its sandbox perhaps still on (the safe direction), and is
        // restarted at a later bypass turn once it holds none.
        const reusable = !!session && session.sessionId === binding.agySessionId && session.cwd === cwd && session.nativeSubagents === (this.cfg.nativeSubagents === true) && skillsAsWanted;
        const sandboxedBefore = !!session && mode === "unsandboxed" && session.sandboxedOnce;
        const keepsBackground = sandboxedBefore && session!.backgroundUntil > Date.now();
        if (reusable && sandboxedBefore) {
          this.log.info(keepsBackground
            ? `agy ${this.name}: the person's permission mode is now bypassPermissions; agy's process ran in auto (terminal sandbox on) but holds commands running in the background, so it is kept and only its mode is switched (its sandbox may stay on until it is restarted at a later turn)`
            : `agy ${this.name}: the person's permission mode is now bypassPermissions; agy's process ran in auto (terminal sandbox on) and is restarted without it on the same agy session`);
        }
        const forkSession = async (into: AgySession, servers: AgyMcpServer[]): Promise<void> => {
          try {
            await into.fork(forkFrom!.id, forkFrom!.step, signal, servers);
          } catch (error) {
            // agy never answered the fork: the next turn replays instead of asking for it again.
            if (error instanceof AgySetupStalled) store.update(key!, forkFrom!.id, { good: undefined });
            throw error;
          }
        };
        let warm = !!session && reusable && (!sandboxedBefore || keepsBackground);
        if (warm && forkFrom) {
          // In the same process, so that commands agy left running there (a dev server) live on.
          try {
            await forkSession(session!, await ensureMcp(session!));
          } catch (error) {
            if (!(error instanceof AgyRestoreFailed)) throw error;
            warm = false;
          }
        }
        if (session && warm) {
          replay = false;
          label = forkFrom ? "continuing from before the file Google refused (forked session)" : "continuing warm session";
          // agy reads its skills folder again at each prompt: this turn sees the skills as they are now.
          if (session.claudeSkills) this.claudeSkillsFolder(cwd);
        } else {
          if (session) this.pool.kill(key, session);
          // The conversation's previous process (killed here, or retired on a replaced agy) is gone first.
          await this.pool.exited(key!);
          session = await this.startAgy(cli, cwd, env, signal, startOptions(asksMain));
          this.pool.adopt(key!, session);
          const mcpServers = await ensureMcp(session);
          try {
            if (forkFrom) await forkSession(session, mcpServers);
            else await session.restore(binding.agySessionId, signal, mcpServers);
            replay = false;
            label = forkFrom ? "continuing from before the file Google refused (forked session)" : `continuing ${session.opened} session`;
          } catch (error) {
            if (!(error instanceof AgyRestoreFailed)) throw error;
            if (inSession) {
              // The conversation's session is gone: the summary is written from the transcript in a
              // throwaway session instead, and the record is left as it was.
              this.pool.kill(key, session);
              inSession = false;
              key = undefined;
              compactFrom = undefined;
              session = await this.startAgy(cli, cwd, env, signal, startOptions());
              await session.create(signal);
              label = "compaction; the conversation's agy session could not be reopened";
            } else {
              // The one case a bound conversation starts over (owner, 2026-12-11): agy no longer has the
              // session (it answered both resume and load with an error). Said plainly in the log.
              this.log.warn(`agy ${this.name}: agy could not reopen session ${binding.agySessionId} (${detailOf(error)}); the conversation replays into a fresh agy session`);
              changed = undefined;
              await session.create(signal, mcpServers);
              label = "session lost (agy could not reopen it); replaying";
            }
          }
        }
      } else if (!compaction) {
        session = await this.startAgy(cli, cwd, env, signal, startOptions(asksMain && !!key));
        const mcpServers = await ensureMcp(session);
        await session.create(signal, mcpServers);
        if (key) this.pool.adopt(key, session);
      } else {
        session = await this.startAgy(cli, cwd, env, signal, startOptions());
        await session.create(signal);
      }
      if (sendNow && !replay) label = `"send now" resend of the interrupted turn (${label})`;
      if (afterStop && !replay) label = `new message after the person stopped the turn (${label})`;
      else if (resent && !replay) label = `resent after the router cut the turn; told what already ran (${label})`;
      else if (resuming && !replay) label = `resuming the interrupted turn (${label})`;
      if (!replay) label += switched + afterCompaction;
      if (!replay && changed) label += `; ${changed.why}${changed.told ? "; told what changed" : "; continuing"}`;
      if (inSession) label = `compaction in the conversation's own session (${label})`;
      // What agy runs this turn carries this id (`AGY_TURN_ENV`): a restart it runs leaves this turn out.
      turn.id = session.turnId;
      if (!key) this.pool.hold(session);
      const configured = await session.configure(agyModel, effort, mode, signal);
      if (configured.modeFallback) this.log.warn(`agy ${this.name}: agy refused auto mode (${configured.modeFallback})`);
      // agy replaced itself, or was signed in to another account, while this process was being set up
      // (after `take` or the start checked it): nothing is sent to it. The conversation's agy session is
      // reopened once in a new process (a session opened for this turn holds nothing yet: a new one is
      // opened instead).
      const outdatedNow = this.pool.stale(session);
      if (outdatedNow) {
        const old = session;
        const reopened = `${replay || !key ? "a new agy session is opened" : `agy session ${old.sessionId} is reopened`} in a new process before the prompt is sent`;
        this.log.warn(outdatedNow.login
          ? `agy ${this.name}: agy's sign-in changed while process ${old.child.pid ?? "?"} was being set up (${outdatedNow.reason}); ${reopened}`
          : `agy ${this.name}: agy was replaced while process ${old.child.pid ?? "?"} was being set up (${outdatedNow.reason}); ${reopened}`);
        this.pool.kill(key, old);
        if (key) await this.pool.exited(key);
        session = await this.startAgy(cli, cwd, env, signal, key ? startOptions(asksMain) : startOptions());
        if (key) this.pool.adopt(key, session);
        else this.pool.hold(session);
        const mcpServers = await ensureMcp(session);
        if (replay || !key) await session.create(signal, mcpServers);
        else await session.restore(old.sessionId!, signal, mcpServers);
        turn.id = session.turnId;
        const again = await session.configure(agyModel, effort, mode, signal);
        if (again.modeFallback) this.log.warn(`agy ${this.name}: agy refused auto mode (${again.modeFallback})`);
        label += outdatedNow.login ? "; reopened on agy's new sign-in" : "; reopened on the replaced agy binary";
      }
      /** Usage of agy's own /compact whose summary could not be used: the throwaway that writes it adds to it. */
      let attempted: RequestUsage | undefined;
      /** The conversation's session after such a /compact: it still holds the conversation, so the throwaway's summary continues it. */
      let markAfter: { key: string; sessionId: string; base: string; expect: string } | undefined;
      // A whole conversation the session holds: agy's own `/compact` (with the person's instructions,
      // if any) writes the summary, read from agy's database; no summary request goes to agy. Should
      // that give no summary, the summary is written from the transcript in a throwaway session. An
      // older part only is not: `/compact` would compact all the session holds.
      const personal = "compaction" in work ? work.personal : undefined;
      // A relayed result the session never received is told to it before it summarises, so the summary
      // and the compacted session both have it (red-team round 2): agy's own `/compact` takes no prompt
      // of ours, so then the router's summary request runs in the session instead, and `/compact` after it.
      if (inSession) readRelays(true);
      const db = inSession && compactFrom && !compactFrom.partial && session.sessionId && !relayNow.lines.length ? agyConversationDb(this.conversations, session.sessionId) : null;
      const floor = db ? agyLastStep(db) : undefined;
      if (inSession && key && compactFrom && db && floor !== undefined) {
        this.log.info(`agy ${this.name}: start ${label}; agy's own /compact model=${agyModel} cwd=${cwd}`);
        const base = compactFrom.base;
        const expect = compactFrom.prior.chain?.at(-1) ?? base;
        watch = this.watchCalls(session, false, onCall);
        // From here agy may have compacted, however this ends: a fork from before it would undo that.
        store.update(key, session.sessionId!, { good: undefined });
        const compacted = await this.compactSession(session, personal, signal);
        // agy's context after its compaction is unknown until it next reports one.
        session.used = undefined;
        const read = compacted.error ?? await agyCheckpoint(db, floor);
        if (compacted.lost) {
          // Whether agy compacted is not known; the session still holds the conversation the chain names,
          // so the next turn reopens and continues it, told its last turn was not recorded as finished.
          store.update(key, session.sessionId!, { model, used: undefined, good: undefined, historyDigest: null, compacted: undefined });
          this.pool.kill(key, session);
        }
        if (signal.aborted) {
          // Claude Code left without a summary: the session holds the same conversation, compacted by
          // agy or not, so the record stands and the conversation's next turn continues it.
          if (!compacted.lost) this.pool.done(key, session);
          return { status: 0, bytes: 0, note: "client closed during agy's own /compact", ...reported(await this.callsOf(watch, compacted.usage), compacted.usage) };
        }
        if (typeof read !== "string") {
          // The person's own /compact instructions shaped agy's summary: nothing is added to it.
          const text = agySummary(read, { requests: !personal });
          reply.push(text);
          const shown = contextUsage(undefined, text, reply.startInput, 0);
          summaryOut = true;
          reply.done(shown);
          // The conversation's next turn, whose history is this summary, continues this session.
          store.update(key, session.sessionId!, { model, used: undefined, good: undefined, compacted: { base, expect, head: summaryHead(text) } });
          this.pool.done(key, session);
          const usage = compacted.usage;
          const calls = await this.callsOf(watch, usage);
          return {
            status: 200, bytes: reply.bytes, stopReason: "end_turn", messageId: reply.messageId, ...reported(calls, usage),
            note: `agy ${Math.round((Date.now() - t0) / 1000)}s ${label}; agy's own /compact wrote the summary session=${session.sessionId}${usage ? ` in=${usage.input} cached=${usage.cached} out=${usage.output}` : " usage unreported"}${calls ? ` calls=${calls.n}` : ""} ctx=${shown.ctx}`,
          };
        }
        this.log.warn(`agy ${this.name}: agy's own /compact gave no summary (${read}); the summary is written from the transcript in a throwaway session`);
        // The calls of that /compact already have rows of their own (read to the end now): only what
        // they missed is added to the throwaway's row.
        const prior = await this.callsOf(watch, compacted.usage);
        watch = undefined;
        attempted = prior ? remainder(compacted.usage, prior.sum) : compacted.usage;
        if (!compacted.lost) {
          markAfter = { key, sessionId: session.sessionId!, base, expect };
          this.pool.done(key, session);
        }
        inSession = false;
        key = undefined;
        compactFrom = undefined;
        session = await this.startAgy(cli, cwd, env, signal, startOptions());
        await session.create(signal);
        turn.id = session.turnId;
        this.pool.hold(session);
        await session.configure(agyModel, effort, mode, signal);
        label = `compaction; agy's own /compact in the conversation's session gave no summary (${read})`;
      }
      // Claimed before the prompt goes out: a crash from here on leaves a record that never matches.
      // Unsaved, this session is not continued later (`claim`). A continued session whose claim
      // cannot be saved now (the home turned read-only since `touch`) is not prompted at all: its old
      // digest stands on disk. An in-session compaction is not claimed: it is denied every action, so
      // whatever happens to it, the session still holds the conversation the record says.
      // A replay hands agy the history and this turn's message as one prompt, which the record keeps
      // (`opening`, for `cutInOpening`); a continued session keeps the one it began with.
      // A session that began without history has none (null), unlike an old record's unknown (absent).
      let opening: string | null | undefined;
      /**
       * What the session holds once agy took this prompt in (the request's history and its message), kept
       * on the record as its chain then (`onDelivered`): until then the record keeps what it held before,
       * so a prompt agy never received is told again by the next turn's note (`sessionDelta`).
       */
      let heldChain: string[] | undefined;
      if (!compaction) {
        const newest = normaliseMessage((json.messages as unknown[])[newestUserIndex(json.messages)]);
        // A continuation that told earlier turns in one prompt bundles them as a replay does.
        opening = replay || changed?.bundled ? (work.history.length ? chainOf([...work.history, ...(newest ? [newest] : [])]) : null) : binding?.opening;
        heldChain = chainTail([...work.history, ...(newest ? [newest] : [])]);
      }
      const priorChain = !compaction && !replay ? binding?.chain : undefined;
      // The person's instruction files (CLAUDE.md and the like) the request carries: a session agy opened
      // for this turn hears all of them, a continued one only those new or changed since it last did
      // (`instructions` on its record). Not history: never part of a digest.
      const instructions = compaction ? undefined : instructionsToSend(instructionFiles(json.messages), replay ? undefined : binding?.instructions);
      // The claim keeps what the session heard before this turn: the files this prompt tells are agy's only
      // once it took the prompt in (`onDelivered`). A first turn cut before that (a refusal, a crash) left
      // them recorded as heard, and they were never told (red-team 2026-12-11).
      const heardBefore = replay ? undefined : binding?.instructions;
      // A fork's stopped-turn warning (`Binding.cutBefore`) is told in this prompt; it stays on the claimed record until agy took
      // the prompt in (`onDelivered`), so a retry after a cut before that is told it again. A replay tells no warning.
      const cutBefore = replay ? undefined : binding?.cutBefore;
      if (key && !compaction && !claim({ agySessionId: session.sessionId!, cwd, model, historyDigest: null, ...(session.used !== undefined ? { used: session.used } : {}), ...(opening !== undefined ? { opening } : {}), ...(heardBefore ? { instructions: heardBefore } : {}), ...(priorChain ? { chain: priorChain } : {}), ...(!replay && binding?.good ? { good: binding.good } : {}), ...(mediaRefused ? { mediaRefused } : {}), ...(cutBefore ? { cutBefore } : {}), ...(resentFrom ? { resend: resentFrom } : {}), lastUsed: Date.now() }) && !replay) {
        throw new AgyBindingUnsaved("The Antigravity agent's conversation record could not be saved, so the turn was not sent; nothing was run.");
      }
      // A replay (the session was lost) hears the summary with the message, as it came. A worker notification's
      // task is the router's words for its reports alone, so the summary it came joined to goes first (red-team
      // round 3, 2026-12-11: a replay told the reports and lost the summary).
      const noticeSummary = "noticeSummary" in work ? work.noticeSummary : undefined;
      const taskOf = compaction ? "" : !replay && sendNow ? sendNowTask(sendNow.text) : !replay && openingTask ? openingTask : !replay && afterStop ? afterStopTask(work.task === extractTask(json.messages) ? personText(json.messages) : work.task) : replay && resent && work.resent ? resendFreshTask(work.resent.task, work.resent) : replay && noticeSummary ? `${noticeSummary}\n\n${work.task}` : work.task;
      // Claude Code's notifications beside the message (`beside`) are told whichever form the task takes: a
      // form that is not the task itself (the person's words split from a summary, a "send now") left them out.
      const besideOwn = !compaction && "beside" in work ? work.beside : undefined;
      const ownTask = besideOwn && !taskOf.includes(besideOwn.text) ? [taskOf, besideOwn.text].filter(Boolean).join("\n\n") : taskOf;
      // The message's `@` files and documents, in the router's words, whichever form its text takes: the
      // person's message split from a compaction's summary lost them (red-team 2026-12-11). Not for a
      // "send now" resend, whose message the cut turn already handed over.
      // (Nor for a resend its session continues: it holds them. A fresh session gets them with the task.)
      const attachedLine = compaction || (!replay && (sendNow || resent)) ? undefined : work.attached;
      const plainTask = attachedLine ? [ownTask, attachedLine].filter(Boolean).join("\n\n") : ownTask;
      // A continued session whose conversation changed is told what changed first, in the router's words.
      const continued = !compaction && !replay ? changed : undefined;
      const task = continued ? continued.note(plainTask) : plainTask;
      const eager = !compaction && wantsWorkers() ? eagerDelegation(json) : undefined;
      const eagerLine = eager ? eagerDelegationPrompt(eager, session.nativeSubagents) : undefined;
      // In its own session agy is given the router's summary request alone (and where the part it
      // summarises ends, when that is not all it holds): it holds the conversation.
      // Relayed results agy never received come first, in the router's words (`relayNow`; none for a
      // throwaway compaction, which holds no agy session of the conversation).
      const untold = relayNow.lines.length ? relayUntold(relayNow.lines) : "";
      // The person's mid-turn messages the cut turn steered in but agy never received (refused as busy,
      // the stream dropped before they were prompted again: `Binding.steerPending`): a session continued
      // from that turn is told them before the task, with their images (red-team round 2, 2026-12-10: a
      // warm resume told agy only "resume"). A replay's history tells them anyway. One whose card's result
      // this request brings again (Claude Code's retry of the steer point's result after the cut) is this
      // request's task already, words and images: it is not told twice (red-team round 3, 2026-12-10).
      const inTask = !compaction && !replay && !sendNow && !openingTask ? new Set(work.steerTold ?? []) : new Set<string>();
      // Notifications kept there (`notes`: beside a card's result, never told: the card withdrawn, agy's mode
      // refused, a cut) are told the same way, as notifications, unless the session has them or this task
      // tells them (red-team round 2, 2026-12-11: they were lost).
      const toldHere = new Set([...(binding?.notes ?? []), ...("task" in work ? [...(work.notes ?? []), ...(work.beside?.ids ?? [])] : [])]);
      const stillUntold = compaction || replay ? [] : (binding?.steerPending ?? []).filter((one) => !one.cards?.some((card) => inTask.has(card)) && !(one.notes?.length && one.notes.every((id) => toldHere.has(id))));
      untoldNoteIds = stillUntold.flatMap((one) => one.notes ?? []);
      const untoldSteers = stillUntold.length ? {
        text: stillUntold.map((one) => (one.notes?.length ? one.text : one.text ? `${STEER_UNTOLD}${one.text}` : "")).filter(Boolean).join("\n\n"),
        images: imagesByKey(json.messages, stillUntold.flatMap((one) => one.images)) as ContentBlock[],
      } : undefined;
      if (untoldSteers) label += `; ${stillUntold.length} steer(s) agy never received told first`;
      const promptTask = [untold, untoldSteers?.text, ...(compaction
        ? [inSession && compactFrom ? inSessionCompactionPrompt(work.personal, compactFrom.partial ? compactionCut(work.parts!.prefix, compactFrom.after) : undefined) : work.compaction]
        : [mediaRefused ? mediaRefusedNote(mediaRefused) : undefined, eagerLine, task])].filter(Boolean).join("\n\n");
      const body = compaction ? promptTask : replay ? replayPrompt(work.shown ?? work.history, promptTask) : promptTask;
      const told = instructions?.files.length ? instructionsPrompt(instructions.files, instructions.updated) : "";
      const text = told ? (body ? `${told}\n\n${body}` : told) : body;
      // A replay hands agy the person's earlier images too (`historyImages`): its text tells them only as
      // `[image]` or the words they came with, and a session that saw them is gone.
      // A continuation hands agy the images of the turns it tells.
      // Nothing agy opened was refused: an image of the conversation itself was, so none of them goes again.
      const refusedImages = !!mediaRefused && !mediaRefused.files.length;
      const earlierImages: ContentBlock[] = refusedImages ? [] : replay && !compaction ? historyImages(json.messages) : continued?.images ?? [];
      const blocks: ContentBlock[] = [...(text ? [{ type: "text" as const, text }] : []), ...earlierImages, ...(untoldSteers?.images ?? []), ...(compaction ? [] : !replay && sendNow ? sendNow.images : work.images)];
      const toldNote = told ? ` instructions=${instructions!.files.length}${instructions!.updated ? " updated" : ""}` : "";
      this.log.info(`agy ${this.name}: start ${label} model=${agyModel} mode=${mode} effort=${effort ?? "-"}${toldNote}${eagerLine ? " eager=1" : ""} cwd=${cwd}`);

      // agy reports `usage_update.used` once per prompt, when the prompt ends (measured 2026-12-09, agy
      // 1.5.x, Gemini 4 Hydrogen: 14180 after the first prompt, 14291 after the second; `used` is the
      // conversation's current context, equal to the PromptResponse's totalTokens). Between prompts the
      // session keeps the last figure, so it is cleared here: a turn agy does not report must not show the
      // previous turn's size as its own. Such a turn falls back to what the conversation held before
      // (nothing after a replay) plus an estimate of what this prompt hands agy.
      const before = replay ? 0 : session.used ?? reply.startInput;
      session.lastStep = undefined;
      session.used = undefined;
      // What this turn handed agy: all of it (`handedAll`, the fallback for a context agy does not report),
      // and what the response being written now handed it (`handedSince`), its only fresh input. A card's
      // response hands the prompt; the continuation after it hands only what the result request steered
      // in (§4d-iii "Steering"), never the prompt again (red-team round 1, 2026-12-10: it was counted twice).
      let handedAll = handedTokens(blocks);
      let handedSince = handedAll;
      /**
       * What Claude Code is told of the conversation's size (`contextUsage`). While agy's own `/compact`
       * is owed (`compactOwed`: Claude Code compacted while this session's turn held it), agy's context is
       * still the conversation before the compaction, which Claude Code no longer holds: it is told the
       * size of the request it sent instead, so one compaction stays one (2026-12-10: told agy's context,
       * it compacted again at once).
       */
      const shownUsage = (used: number | undefined, text: string, requestTokens: number, handed: number): ReturnType<typeof contextUsage> =>
        !compaction && key && this.pool.compactOwed.has(key)
          ? contextUsage(undefined, text, estimateTokens(json as unknown as AnthropicRequest), handed)
          : contextUsage(used, text, requestTokens, handed);
      // A turn that opens a session of its own (not the one an earlier turn held) owes nothing of before.
      if (!compaction && key && replay) this.pool.compactOwed.delete(key);
      // A session agy opened for this turn (no continue) has no calls of earlier turns to skip.
      watch = this.watchCalls(session, replay, onCall);
      // agy names the main session's conversation about a second into its first prompt (or later):
      // kept on the record, it answers Claude Code's own title request (`titleFor`).
      if (key && !compaction && !work.who.agentId && work.who.session) {
        const titled = session;
        const titleKey = key;
        titled.onTitle = (title) => {
          if (titled.sessionId) store.update(titleKey, titled.sessionId, { title });
          for (const wake of this.titleWaiters.get(titleKey) ?? []) wake();
          this.titleWaiters.delete(titleKey);
        };
        if (titled.title && store.get(titleKey)?.title !== titled.title) titled.onTitle(titled.title);
      }
      // A late answer to agy's question (its card's turn is gone) is taken as it is handed over: sent
      // again meanwhile, it waits for this turn. It is recorded as taken once agy shows it has the
      // prompt; agy exiting before that leaves it answerable, its card's id still on the record.
      // So are relayed results told now: recorded received once agy shows it has the prompt.
      const carried = [...new Set([...(("cards" in work && work.cards) || []), ...relayNow.ids])];
      if (key && carried.length) take(carried, session.sessionId!, json.messages, true, false, !compaction);
      // An ordinary request is remembered by its exact messages too, once agy took it in: Claude Code's
      // retry of it (its response lost, the connection dropped) gets the recorded reply, or is told the
      // turn already ran, and is never handed to agy again to repeat what agy did (the record keeps it
      // across a restart). A prompt agy never took in leaves the retry free to run.
      else if (key && !compaction) take([], session.sessionId!, json.messages, true);
      prompting = true;
      // A worker's card follows its turn from here. Its tokens are what the response's end would tell
      // Claude Code if it ended now, by the very rule and figures the end uses (`shownUsage`): agy reports
      // `used` only as its prompt ends, so until then the size is the request's own (`before + handedAll`)
      // and the answer's estimate grows as agy writes; the end's figure then takes its place.
      if (workerLive) {
        const prompted = session;
        workerLive.progress.workerBegin(workerLive.session, workerLive.agent, workerLive.owner, () => {
          // Once the response's end is written, Claude Code has the real figure: none is given beside it.
          if (reply.finished) return undefined;
          const now = shownUsage(prompted.used, reply.text, before + handedAll, handedSince);
          return { input: now.input, cached: now.cached, output: now.output };
        });
      }
      session.workerMcp?.setTurn({
        signal: turnWorkers.signal,
        onStep: (line, step) => reply.stepped(line, { text: step }),
        onDone: () => reply.endStep(),
        // agy's workers start as Claude Code's own background agents where the request being answered (`json`,
        // whichever part of the turn) offers `Agent` and lists its agent types, outside plan mode, in a main
        // session's turn whose prompt is being read: their reports then wake the idle session as Claude's own
        // do (§4d-iii "Workers as Claude's agents"). Anywhere else the mod starts them, as before.
        launch: (specs) => {
          // Read whenever asked: `json`, `mode` and `work.who` are the request being answered now. The calls
          // are checked again as they go out (`eligible`): queued behind another card, they may go out in the
          // response to a later request, which may be in plan mode or offer no `Agent` (red-team 2026-12-11).
          const owner = work.who.session;
          const hook = session?.hooks?.launch;
          if (compaction || !key || !owner || !this.workers || !hook) return undefined;
          const allowed = (): boolean => work.who.session === owner && !work.who.agentId && mode !== "plan" &&
            work.who.permissionMode !== "plan" && !planModeActive(json) && offeredTools(json).has(AGENT_TOOL);
          if (!allowed()) return undefined;
          // 2.1.345 can first list its agent types beside a task card's result. Queue the delegate
          // behind the card even without that listing; never guess a type if it is still missing.
          const types = agentTypes(json);
          session?.heard();
          const request = launchRequest(this.workers, owner, specs, types, () => allowed() ? agentTypes(json) : undefined);
          hook(request);
          return request.done;
        },
      });
      // agy's calls of the app's tools reach this turn's prompt (its `relay` hook), and only while the
      // request being answered offers the real tool: `json` is that request's, whichever part of the turn.
      session.relayMcp?.setTurn({
        offers: (name) => offeredTools(json).has(name),
        call: (request) => {
          // A call of agy's is a protocol message of its session too (what shows it took in a result).
          session?.heard();
          const hook = session?.hooks?.relay;
          if (!hook) return false;
          hook(request);
          return true;
        },
      });
      // Whose agents panel lists agy's own subagents of this process (native-subagents.ts).
      session.owner = work.who.session;
      const holder = session;
      /** Notifications agy has now: on the record, never told to this session again (`Binding.notes`). */
      const recordNoteIds = (sessionId: string | undefined, told: readonly string[] | undefined): void => {
        if (!told?.length || !key || !sessionId) return;
        store.update(key, sessionId, { notes: [...(store.get(key)?.notes ?? []).filter((id) => !told.includes(id)), ...told].slice(-64) });
      };
      // So are those the task told beside its other content (`beside`), and those an earlier turn kept owed,
      // told first (`untoldNoteIds`).
      const recordNotes = (sessionId: string | undefined): void => {
        if (!("task" in work)) return;
        recordNoteIds(sessionId, [...(work.notes ?? []), ...(work.beside?.ids ?? []), ...untoldNoteIds]);
      };
      /** Notifications beside a card's result handed to agy this turn (by key): never handed twice. */
      const besideHanded = new Set<string>([...("beside" in work ? work.beside?.ids ?? [] : [])]);
      /**
       * Notifications beside a card's result that no steer could take: prompted once the turn's answer is over.
       * Each is on the record as owed (`pending`, `addNotesPending`) until agy has it.
       */
      const notesOwed: { text: string; ids: string[]; pending?: string | undefined }[] = [];
      const owe = (notified: { text: string; ids: string[] }): void => {
        notesOwed.push({ ...notified, pending: addNotesPending(notified) });
      };
      // The fork's stopped-turn warning this prompt carried is agy's once agy took the prompt in: not before, so a turn
      // cut first (agy gone, the client left) is told it again by the retry (`Binding.cutBefore`).
      const recordCutTold = (sessionId: string | undefined): void => {
        if (key && sessionId && store.get(key)?.cutBefore) store.update(key, sessionId, { cutBefore: undefined });
      };
      const onDelivered = (): void => {
        // A delegated worker running here: agy's activity is its progress (its Claude Code agent counts no tool call).
        if (work.who.agentId && work.who.session) this.workers?.activity(work.who.session, work.who.agentId);
        if (!delivered && key && heldChain && holder.sessionId && store.get(key)?.historyDigest === null) store.update(key, holder.sessionId, { chain: heldChain });
        // The instruction files this prompt told are agy's now.
        if (!delivered && key && instructions && holder.sessionId) store.update(key, holder.sessionId, { instructions: instructions.known });
        // A notification turn's reports are agy's now: not offered or steered again.
        const notified = "notified" in work ? work.notified : undefined;
        if (!delivered && notified && work.who.session) this.workers?.delivered(work.who.session, notified);
        // So are Claude Code's notifications a notification-only turn told.
        if (!delivered) { recordNotes(holder.sessionId); recordCutTold(holder.sessionId); }
        // Until agy has the note about the refused file, the record keeps it for the turn after a cut.
        if (!delivered && key && mediaRefused && holder.sessionId) store.update(key, holder.sessionId, { mediaRefused: undefined });
        delivered = true;
        recordTaken();
      };
      const onAct = (changes: boolean, title?: string, tool?: ToolFate): void => {
        acted = true;
        if (tool?.denied) {
          // The person (or the mode) refused what agy asked to run: it did not run, whatever was noted when agy started it.
          if (tool.id) {
            ranTools.delete(tool.id);
            deniedTools.add(tool.id);
            if (workerLive && workerToolIds.delete(tool.id)) workerLive.progress.workerTools(workerLive.session, workerLive.agent, workerLive.owner, workerToolIds.size);
          }
          declined.push(title ?? "an action");
          return;
        }
        // A worker's card counts each of agy's tool calls once, by its id (a permission's `act` names none).
        if (workerLive && tool?.id && !deniedTools.has(tool.id) && !workerToolIds.has(tool.id)) {
          workerToolIds.add(tool.id);
          workerLive.progress.workerTools(workerLive.session, workerLive.agent, workerLive.owner, workerToolIds.size);
        }
        if (changes) mayHaveChanged = true;
        if (changes && title) started.push(title.replace(/\s+/g, " ").slice(0, 200));
        else if (title && /\.(?:pdf|png|jpe?g|gif|webp|heic|bmp|tiff?|mp[34]|m4a|wav|mov|webm)\b/i.test(title)) openedFiles.push(title.replace(/\s+/g, " ").slice(0, 200));
        if (!tool?.id || !deniedTools.has(tool.id)) ranTools.add(tool?.id ?? `#${ranTools.size}`);
      };
      let end = await this.prompt(session, blocks, reply, signal, decidePermission, onAct, onDelivered, canAsk, taskCard, planCard, relayHost, steerHost, imagesHost);
      // An answer (or a question) is agy's even when it reported nothing of the prompt first.
      if (end.kind === "done" || end.kind === "question") recordTaken();
      // So are the instruction files it told. Not at a "send now" hold (`held`): the client left and agy has
      // said nothing of the prompt yet, so it is no receipt; `onDelivered` records them once agy takes it in
      // (red-team round 2, 2026-12-11: a hold recorded updated files agy never read, and the turn was let go).
      if ((end.kind === "done" || (end.kind === "question" && !end.held)) && !delivered && key && instructions && session.sessionId) store.update(key, session.sessionId, { instructions: instructions.known });
      // And so are a notification turn's reports, at the same point (the proxy leaves an agy route's to this).
      if ((end.kind === "done" || (end.kind === "question" && !end.held)) && !delivered && "notified" in work && work.notified && work.who.session) this.workers?.delivered(work.who.session, work.notified);
      if ((end.kind === "done" || (end.kind === "question" && !end.held)) && !delivered) { recordNotes(session.sessionId); recordCutTold(session.sessionId); }
      /** The turn's end is the router's, not agy's (its mode could not be changed): no normal end. */
      let cutShort = false;
      // agy asked the person and Claude Code can show the card, or agy's task list changed and Claude Code
      // can show it as its task card: it ends this request's response as tool calls, and the turn waits —
      // its conversation still locked, agy's prompt still open — for the request that brings the card's
      // result, whose response the rest of the turn becomes. A task card does not hold agy up: it works
      // on meanwhile, and what it reports is read into that response.
      while (end.kind === "question" || (end.kind === "done" && !cutShort && notesOwed.length > 0 && !signal.aborted)) {
        if (end.kind !== "question") {
          // Notifications that came beside a card's result no steer could take (`notesOwed`): agy is told them
          // as a prompt of their own in the same reply, once its answer is over; on the record once it took them.
          const told = notesOwed.splice(0);
          const toldIds = told.flatMap((one) => one.ids);
          this.log.info(`agy ${this.name}: ${toldIds.length} background-work notification(s) that came beside a card's result go to agy after its answer`);
          const gap = !reply.text ? "" : reply.text.endsWith("\n\n") ? "" : reply.text.endsWith("\n") ? "\n" : "\n\n";
          if (gap) reply.push(gap);
          const notifiedSession = session.sessionId;
          // agy has them: on the record as told, no longer owed.
          const had = (): void => {
            recordNoteIds(notifiedSession, toldIds);
            for (const one of told) if (one.pending) dropSteerPending(one.pending);
          };
          end = await this.prompt(session, [{ type: "text", text: told.map((one) => one.text).join("\n") }], reply, signal, decidePermission, onAct, had, canAsk, taskCard, planCard, relayHost, steerHost, imagesHost);
          if (end.kind === "done" || end.kind === "question") had();
          continue;
        }
        const asked = end;
        const current = session;
        const auto = !!asked.auto;
        const ids = asked.calls.map((call) => call.id);
        // A held turn (its client left, a "send now" may follow) has no card: nothing is written.
        const heldFor = asked.held;
        const toolUseId = ids.at(-1) ?? "";
        const asks = asked.mapping?.questions.length ?? 0;
        const what = heldFor ? "the turn (its client left with a message of the person's queued)" : asked.steerPoint ? "a steer point for the person's queued message" : asked.launch ? `agy's ${asked.calls.length} worker(s) (Agent calls run in the background)` : asked.images ? `agy's images (${asked.calls.map((call) => (call.input as { files: string[] }).files.length).join("")} via SendUserFile)` : asked.saving ? "agy's plan (its Write into Claude Code's plan file)" : auto ? `agy's task list (${asked.calls.map((call) => call.name).join(", ")})` : asked.plan ? "agy's plan" : asked.relay ? `agy's ${asked.relay.tool} call (${asked.relay.real})` : "agy's open question";
        // The response now carries a card: from here the turn is never handed to another model.
        acted = true;
        if (!asked.permission) otherCard = true;
        mayHaveChanged = true;
        for (const call of asked.calls) reply.toolUse(call.id, call.name, call.input);
        const cardText = reply.text;
        const cardUsage = shownUsage(current.used, reply.text, before + handedAll, handedSince);
        const askedBy = messagesHash(json.messages);
        if (!heldFor) reply.done(cardUsage, "tool_use");
        else reply.stop();
        live?.progress.clear(live.session, reply);
        res.off("close", onClose);
        signal.removeEventListener("abort", onTurnDisconnect);
        // What Claude Code holds of the conversation now: its history, the person's message and the text
        // streamed so far (its tool call is dropped, as every history is read).
        const newestAsked = normaliseMessage((json.messages as unknown[])[newestUserIndex(json.messages)]);
        const held = [...(compaction ? [] : work.history), ...(newestAsked ? [newestAsked] : []), ...(reply.text.trim() ? [{ role: "assistant" as const, text: reply.text.trim() }] : [])];
        // This request's row carries the calls agy made for it; the next request's row the rest.
        const cardCalls = await this.callsOf(watch);
        watch = undefined;
        // A plan card ends agy's prompt: its totals, less what earlier rows of the turn carry, are this
        // row's, and the prompt after it (if any) reports its own.
        let promptTotal: RequestUsage | undefined;
        if (asked.plan) {
          promptTotal = earlier ? remainder(usageOf(asked.plan.answer), earlier) : usageOf(asked.plan.answer);
          earlier = undefined;
        } else if (cardCalls) earlier = addUsage(earlier, cardCalls.sum);
        const card: AgyOutcome = heldFor ? {
          status: 0, bytes: reply.bytes, ...reported(cardCalls),
          note: `client closed with a message of the person's queued; agy works on for up to ${Math.round(this.timings.sendNowMs / 1000)} s, waiting for Claude Code's "send now" resend`,
        } : {
          status: 200, bytes: reply.bytes, stopReason: "tool_use", messageId: reply.messageId, ...reported(cardCalls, promptTotal), context: cardUsage.ctx,
          note: `agy ${Math.round((Date.now() - t0) / 1000)}s ${label} session=${current.sessionId}; ${asked.steerPoint || asked.launch ? `${what} sent, waiting for its result` : auto ? `${what} sent as a task card, waiting for its result` : asked.plan ? "agy's plan sent as Claude Code's plan approval card, waiting for the person" : asked.permission ? "agy's permission request sent as Claude Code's card, waiting for the person" : asked.relay ? `${what} sent to Claude Code, waiting for its result` : `agy asked ${asks} question(s), waiting for the person's answer`}`,
        };
        if (!heldFor && (signal.aborted || res.destroyed)) {
          // The card did not reach Claude Code: the question is withdrawn and the turn ends as a cut one.
          asked.respond({ action: "cancel" });
          if (!signal.aborted) disconnected.abort(new Error("client disconnected"));
          end = await asked.resume(reply, signal);
          continue;
        }
        // A restart from here on loses agy's open prompt: the answer given after it continues this agy
        // session as text (`answeredTask`, resumed as an interrupted turn). The card's id is kept on the
        // record, so that answer finds this session even after Claude Code compacted the history.
        markInterrupted();
        const questionKey = key!;
        // The plan's Write is kept with its file too: its result after the turn is gone still leads to
        // the approval card (`latePlanWrite`).
        const planWrite = asked.saving ? { id: toolUseId, file: String((asked.calls[0]?.input as { file_path?: unknown } | undefined)?.file_path ?? "") } : undefined;
        // A relayed call is open from now until agy has received its result (`Binding.relayOpen`): another
        // card after it takes the `question` slot, never this.
        const relayOpen = asked.relay ? [...(store.get(questionKey)?.relayOpen ?? []).filter((entry) => entry.id !== toolUseId), { id: toolUseId, real: asked.relay.real }].slice(-RELAY_OPEN_KEEP) : undefined;
        if (!heldFor) store.update(questionKey, current.sessionId!, { question: toolUseId, ...(planWrite ? { planWrite } : {}), ...(relayOpen ? { relayOpen } : {}) });
        /** The history the left request had: a "send now" resend has the same. */
        const heldHistory = heldFor && !compaction ? digestTurns(historyOf(json.messages)) : undefined;
        /** Claude Code's result for the relayed call, kept on the record in the router's words until agy has it. */
        const keepTold = (replies: readonly QuestionReply[]): void => {
          const reply = asked.relay ? replies.find((one) => one.toolUseId === toolUseId) : undefined;
          const open = store.get(questionKey)?.relayOpen;
          if (!reply || !open?.some((entry) => entry.id === toolUseId)) return;
          store.update(questionKey, current.sessionId!, { relayOpen: open.map((entry) => entry.id === toolUseId ? { ...entry, told: relayToldLine(asked.relay!.real, reply) } : entry) });
        };
        const wait = Promise.withResolvers<Wake>();
        let woken = false;
        const wake = (why: Wake): boolean => {
          if (woken) return false;
          woken = true;
          if (this.pool.questions.get(questionKey) === pending) this.pool.questions.delete(questionKey);
          turn.waiting = false;
          wait.resolve(why);
          return true;
        };
        const pending: PendingQuestion = {
          toolUseId,
          ids,
          ...(asked.mapping ? { mapping: asked.mapping } : {}),
          askedBy,
          // The mod's turn this card went out in: a Stop the mod names another turn for is not this card's.
          ...(work.who.turnId ? { turnId: work.who.turnId } : {}),
          ...(asked.steerPoint ? { steerPoint: true as const } : {}),
          ...(!heldFor && auto && isTaskToolId(toolUseId) ? { task: true as const } : {}),
          ...(asked.listOnly ? { listOnly: true as const } : {}),
          ...(asked.images ? { images: true as const } : {}),
          ...(asked.launch ? { launch: true as const } : {}),
          ...(heldFor ? {
            held: true as const,
            // Claude Code's "send now": the left request again (the same history), its message with the
            // person's queued words and images joined on.
            resent: (againJson: Record<string, unknown>, who: AgentRequest) => {
              if (who.agentId || digestTurns(historyOf(againJson.messages)) !== heldHistory) return undefined;
              return addedAfter(heldFor.cut, againJson.messages);
            },
          } : {}),
          answer: (answerRes, answerJson, who, replies, added, chosen) => {
            const next = Promise.withResolvers<AgyOutcome>();
            if (!wake({ kind: "answer", res: answerRes, json: answerJson, who, replies, segment: { deliver: next.resolve, fail: next.reject }, ...(added ? { added } : {}), ...(chosen ? { chosen } : {}) })) return undefined;
            // Taken at once, so the same answer sent again meanwhile is recognised (`sentBefore`). The
            // person's verdict on a plan goes to agy as a new prompt (after its mode is set), which agy may
            // never take in: like a late answer, it is recorded as taken only once agy has that prompt.
            // The plan Write's result is recorded only once the approval card it leads to is out (or the
            // plan shown as text): a connection dropped before leaves the resend answerable. A relayed
            // call's result is recorded only once agy's MCP call got it (`asked.taken`): agy exiting before
            // (a mode change mid-turn, a crash) leaves it answerable, its card still open on the record, so
            // it reaches the resumed session as a late result (red-team 2026-12-10).
            // A steer point's result and a "send now" resend are recorded only once agy has the steer they
            // bring (`steer`'s `have`): agy exiting first leaves them answerable, and the retry resumes the
            // session with the words (red-team round 1, 2026-12-10).
            const steered = !!asked.steerPoint || !!heldFor;
            take(ids, current.sessionId!, answerJson.messages, !!asked.plan || !!asked.saving || !!asked.relay || steered, !!asked.relay || steered);
            keepTold(replies);
            return next.promise;
          },
          reissue: (againRes, againJson) => {
            // The same card, the same ids: Claude Code holds one card whichever response reached it.
            const again = new Reply(againRes, againJson.stream === true, model, this.timings, () => {});
            if (cardText) again.push(cardText);
            for (const call of asked.calls) again.toolUse(call.id, call.name, call.input);
            again.done(cardUsage, "tool_use");
            this.log.info(`agy ${this.name}: ${what} (card ${toolUseId}) sent again for a resent request; agy not run`);
            return { status: 200, bytes: again.bytes, stopReason: "tool_use", messageId: again.messageId, note: `${what} (card ${toolUseId}) sent again for a resent request; agy not run` };
          },
          record: (replies) => {
            keepTold(replies);
            if (auto || asked.relay) asked.results?.(new Map(replies.map((one) => [one.toolUseId, one])));
          },
          abandon: (reason, acknowledge) => {
            wake({ kind: "abandon", reason, acknowledge });
            return over.promise;
          },
        };
        this.pool.questions.set(questionKey, pending);
        // A turn waiting on the person (a question, plan or permission card) lets a graceful restart go
        // ahead; a task card's result comes at once. A relayed call is work in flight: Claude Code is running
        // the app's tool and agy's call waits on it, so a restart waits for it too (red-team 2026-12-10).
        turn.waiting = !auto && !asked.relay;
        // A steer point's result comes at once (Claude Code runs the mod's do-nothing tool); past its wait the
        // point is withdrawn and agy's turn cancelled. A held turn waits only briefly for "send now"; past
        // that, its agy is cancelled as for any client that left, the record left interrupted.
        const waitMs = heldFor ? this.timings.sendNowMs : asked.steerPoint ? this.timings.steerMs : auto ? this.timings.taskCardMs : this.timings.questionMs;
        /** A task list card dropped for want of its result: withdrawn only once agy's prompt is over and `questionMs` passed. */
        let lateDrop: NodeJS.Timeout | undefined;
        const expire = (): void => {
          expired = true;
          // The app's task list is progress only: no result in time drops the card, never agy's turn. agy
          // works on; the card's result, should it still come, continues the turn as ever, and the person's
          // next message withdraws it as any open card (red-team round 1, 2026-12-10: the timeout cancelled
          // agy's turn over a card that only shows progress). Once agy can go no further without Claude
          // Code — its prompt over, or a question, permission request or app tool call of its queued behind
          // the card, which only the card's result lets out — the turn is let go after as long as a
          // question waits: nothing else would ever end it (red-team round 2, 2026-12-10: a question asked
          // after the card held agy's prompt open, and the turn with it, for good). Only then may a
          // graceful restart go ahead, and not for an app call, which is work in flight: while agy works,
          // the turn is active (red-team round 2: the timeout alone let a restart cut a running build).
          // agy's answer is over: its images not shown in time are dropped quietly, the turn ending as it is.
          if (asked.images) {
            void pending.abandon(`no result for the images card in ${Math.round(waitMs / 1000)} s`, true);
            return;
          }
          // agy's workers whose start Claude Code never confirmed: withdrawn quietly as the images card is;
          // agy's delegate call is told so, and its prompt settles with its session kept.
          if (asked.launch) {
            void pending.abandon(`no result for agy's workers' Agent calls in ${Math.round(waitMs / 1000)} s`, true);
            return;
          }
          if (asked.listOnly) {
            this.log.warn(`agy ${this.name}: no result for agy's task list card (${toolUseId}) in ${Math.round(waitMs / 1000)} s; the card is dropped and agy's turn goes on`);
            void (asked.stuck?.() ?? asked.ended.then(() => "over" as const)).then((why) => {
              if (woken) return;
              if (why !== "app") turn.waiting = true;
              const what = why === "over" ? "agy's prompt over" : why === "person" ? "agy's question or permission request waiting behind it" : "agy's call to the app's tools waiting behind it";
              this.log.warn(`agy ${this.name}: agy can go no further until the task list card (${toolUseId}) is answered (${what}); its turn is let go in ${Math.round(this.timings.questionMs / 60_000)} min if no result comes`);
              lateDrop = setTimeout(() => void pending.abandon(`no result for the task list card, and ${what} for ${Math.round(this.timings.questionMs / 60_000)} min`, true), this.timings.questionMs);
              lateDrop.unref();
            });
            return;
          }
          void pending.abandon(
            heldFor ? `no "send now" resend in ${Math.round(waitMs / 1000)} s` : asked.steerPoint ? `no result for the steer point in ${Math.round(waitMs / 1000)} s` : auto ? `no result for the task card in ${Math.round(waitMs / 1000)} s` : `no answer in ${Math.round(waitMs / 60_000)} min`,
            !heldFor,
          );
        };
        // Claude Code can take longer to summarize than the card's entire wait (147 s vs 120 s,
        // 2026-12-12). Exclude only time spent on this conversation's summary. Overlaps share one
        // pause; even a stalled or endlessly retried summary buys at most one watchdog interval.
        let expired = false;
        let due = performance.now() + waitMs;
        let deadline = setTimeout(expire, waitMs);
        if (pending.task || pending.images || pending.launch) {
          let holds = 0, since = 0, budget = this.timings.watchdogMs;
          pending.pauseForSummary = () => {
            if (expired || woken || budget <= 0) return () => {};
            if (++holds === 1) {
              since = performance.now();
              clearTimeout(deadline);
              deadline = setTimeout(expire, Math.max(0, due - since) + budget);
            }
            return () => {
              if (--holds || expired || woken || this.pool.questions.get(questionKey) !== pending) return;
              const now = performance.now();
              const elapsed = Math.min(now - since, budget);
              budget -= elapsed;
              due += elapsed;
              clearTimeout(deadline);
              deadline = setTimeout(expire, Math.max(0, due - now));
            };
          };
        }
        // agy's prompt ended while the question is open (agy crashed or exited): no prompt is left for the
        // answer, so the card is withdrawn without taking Claude Code's digest — the record stays
        // interrupted, and the answer, when it comes, resumes this agy session as a late one. agy's turn
        // going on (and ending) while a task card is out is expected: the result request reads it.
        if (!auto && !asked.plan) void asked.ended.then(() => void pending.abandon("agy's prompt ended while its question waited", false));
        // A plan card waits with agy's prompt already over: agy exiting meanwhile leaves no session for the
        // verdict, so the card is withdrawn the same way, and the verdict resumes this agy session as a late one.
        if (asked.plan) void current.exit.then(() => void pending.abandon("agy exited while its plan waited for approval", false));
        if (heldFor) this.log.info(`agy ${this.name}: the client left with a message of the person's queued; agy works on, waiting ${Math.round(waitMs / 1000)} s for Claude Code's "send now" resend`);
        else this.log.info(`agy ${this.name}: ${asked.steerPoint ? `${what} sent` : auto ? `${what} sent as a task card` : asked.plan ? "agy's plan sent for approval" : asked.permission ? `agy's permission request (${asked.permission.slice(0, 120)}) sent to the person` : asked.relay ? `${what} sent to Claude Code` : `agy asked the person ${asks} question(s)`} (card ${toolUseId}); the turn waits for the ${auto || asked.relay ? "card's result" : "person"}`);
        // An answer this part of the turn carried got this card in reply: the card is out, so an answer
        // still waiting to be recorded (the plan Write's result) is taken from now on. Not a relayed
        // call's result: this card may have been on its way before agy had it (two calls at once, a
        // question asked meanwhile), so only its receipt records it (red-team round 2, 2026-12-10).
        recordTaken();
        settleTaken(heldFor ? { kind: "cut", reason: "its client left before the turn finished" } : { kind: "asked", next: toolUseId });
        segment.deliver(card);
        const woke = await wait.promise;
        clearTimeout(deadline);
        clearTimeout(lateDrop);
        if (woke.kind === "abandon") {
          // Withdrawn: agy is told the question was cancelled and its turn is cancelled too; what it does
          // meanwhile is nobody's to read. A turn that settles leaves the conversation as Claude Code
          // holds it (`acknowledge`), so the next message continues this agy session.
          asked.respond({ action: "cancel" });
          const stop = new AbortController();
          stop.abort(new Error(woke.reason));
          const after = await asked.resume(reply, stop.signal);
          const kept = after.kind === "cancelled" && after.settled && current.alive;
          if (kept && woke.acknowledge) {
            store.update(questionKey, current.sessionId!, { historyDigest: digestTurns(held), normaliser: NORMALISER_VERSION, chain: chainTail(held), compacted: undefined, ...(current.used !== undefined ? { used: current.used } : {}) });
          }
          if (kept) this.pool.done(key, current);
          else this.pool.kill(key, current);
          const card = heldFor ? "the held turn" : asked.steerPoint ? "agy's steer point" : asked.launch ? "agy's workers' Agent calls" : asked.images ? "agy's images card" : auto ? "agy's task card" : asked.plan ? "agy's plan card" : asked.permission ? "agy's permission request" : asked.relay ? `agy's ${asked.relay.tool} call` : "agy's question";
          this.log.info(`agy ${this.name}: ${card} withdrawn (${woke.reason}); its turn was cancelled${kept ? "" : " and agy stopped"}`);
          return { status: 0, bytes: 0, note: `${card} withdrawn: ${woke.reason}` };
        }
        // The answer: the rest of the turn is this request's response. The card is no longer open — for a
        // plan card, once agy has the verdict's prompt (`take`): until then its id stays on the record, so
        // a resent verdict still finds this session after a failure or a restart.
        // A steer point's stays open until agy has the steer (`take`'s record clears it).
        if (!asked.plan && !asked.relay && !asked.steerPoint) store.update(questionKey, current.sessionId!, { question: undefined });
        // A relayed call's result is received once it was written to agy's MCP call and agy then sent
        // another protocol message for its session (or its turn ends normally, below). The record is
        // this take's, whatever part of the turn runs by then: another card after it does not settle it.
        if (asked.relay && asked.taken) {
          const mine = taking;
          void asked.taken.then(async (written) => {
            if (!written || !mine) return;
            mine.written = true;
            if (await current.nextMessage()) recordReceived(mine);
          });
        }
        res = woke.res;
        json = woke.json;
        // The plan's verdict starts agy's implementation as a new prompt (`approve`, then the approved
        // prompt): it runs on the model and effort the person chose by then, as a Claude turn after a
        // /model switch at the approval would. Mid-prompt answers leave agy's running prompt as it is.
        if (asked.plan && woke.chosen && (woke.chosen.model !== model || woke.chosen.effort !== effort)) {
          this.log.info(`agy ${this.name}: the plan's verdict came on model=${agyModelId(woke.chosen.model)} effort=${woke.chosen.effort ?? "-"}; agy's implementation runs on it`);
          model = woke.chosen.model;
          agyModel = agyModelId(model);
          effort = woke.chosen.effort;
        }
        // The turn's own work object (made for it by `handle`) now describes the answering request.
        if (!("compaction" in work)) {
          work.history = historyOf(json.messages);
          work.who = woke.who;
        }
        onCall = woke.who.onCall;
        segment.deliver = woke.segment.deliver;
        segment.fail = woke.segment.fail;
        const answering = new AbortController();
        disconnected = answering;
        onClose = (): void => { if (!woke.res.writableEnded) answering.abort(new Error("client disconnected")); };
        res.on("close", onClose);
        signal = answering.signal;
        signal.addEventListener("abort", onTurnDisconnect, { once: true });
        reply = new Reply(res, json.stream === true, model, this.timings, opened, linkRoot, deliverables, (file) => placeImage(file));
        reply.startInput = shownUsage(current.used, "", before + handedAll, 0).ctx;
        // The continuation's fresh input is what this request steers in (below), not the turn's prompt again.
        handedSince = 0;
        follow(reply);
        watch = this.watchCalls(current, false, onCall);
        // The person may have switched Claude Code's permission mode while the card was open (Shift+Tab):
        // the request that brings the result reports it, and agy's mode follows before its turn goes on
        // — `default` ↔ `accept-edits`, `auto` once their mode no longer asks, and agy's `plan` once they
        // switched into plan mode (the mod's report, or Claude Code's plan-mode reminder on the request):
        // a denied command must not leave agy editing (red-team 2026-12-10). Plan mode is the plan card's
        // to leave, so a turn in it stays in it; no word from the mod changes nothing (never more allowed
        // than before). agy refusing a switch to a looser mode leaves its mode as it was; one to a
        // stricter mode (plan above all) that fails must not leave agy in the looser one, editing the
        // files the person just stopped it from touching: agy is not resumed, its turn is cancelled and
        // the response ends on a line saying so (red-team 2026-12-10).
        // A turn without agy's terminal sandbox (`unsandboxed`) is decided again at every continuation, word
        // from the mod or not: it goes on unsandboxed only on a bypass report made for this request
        // (`bypassReported`); anything else puts it back in a sandboxed or asking mode first (security round
        // 2026-12-16: a card's result with no report used to go on unsandboxed). While the switch runs, each
        // permission request already goes by the stricter mode (`switching`).
        const personMode = work.who.permissionMode;
        const intoPlan = personMode === "plan" || planModeActive(json);
        let modeFailed: AgyMode | undefined;
        if (!compaction && mode !== "plan" && !asked.plan && (personMode !== undefined || intoPlan || mode === "unsandboxed")) {
          const wanted: AgyMode = intoPlan ? "plan" : ordinaryMode(work.who);
          if (wanted !== mode) {
            const stricter = MODE_STRICTNESS[wanted] > MODE_STRICTNESS[mode];
            switching = wanted;
            try {
              await current.configure(agyModel, effort, wanted, signal);
              this.log.info(`agy ${this.name}: the person's permission mode is now ${personMode ?? "unreported"}${personMode === "bypassPermissions" && !work.who.bypassReported ? " (not reported for this request: taken as auto)" : ""}; agy's mode ${mode} → ${wanted} for the rest of the turn`);
              mode = wanted;
              switching = undefined;
            } catch (error) {
              this.log.warn(`agy ${this.name}: agy's mode could not be set to ${wanted} mid-turn (${detailOf(error)}); ${stricter ? `it is stricter than ${mode}, so agy's turn is cancelled` : `it stays ${mode}`}`);
              // A stricter mode that failed keeps holding the permission requests (`switching`) while the turn is cancelled.
              if (!stricter) switching = undefined;
              // A client that left meanwhile is the cancelled turn's own end below, not this line's.
              if (stricter && !signal.aborted) modeFailed = wanted;
            }
          }
        }
        // Claude Code's notifications that came beside the card's result (`notificationsBeside`; red-team
        // 2026-12-11: lost here). Claude Code never sends them again: those this session was not told go into
        // agy's running prompt with the person's words, or, where this card takes no steer (the plan's cards, a
        // worker's turn), as a prompt of their own once the turn's answer is over (`notesOwed`). Read before
        // anything ends the turn here (red-team round 2, 2026-12-11: a refused switch into plan mode ended it
        // first, and saved its history as finished). On the record (`notes`) once agy has them; owed until then.
        const notified = compaction ? undefined : this.notesBesideCard(json.messages, work.who, key ? store.get(key)?.notes : undefined, besideHanded);
        if (modeFailed) {
          // The card's result is still the card's (a task card's goes into the book, a relayed call's to agy's
          // waiting call before the cancel); agy's turn goes no further. Notifications beside it stay owed for
          // the session that continues (`owe`): agy is not run in a mode looser than the person's.
          if (notified) owe(notified);
          if (auto || asked.relay) asked.results?.(new Map(woke.replies.map((one) => [one.toolUseId, one])));
          asked.respond({ action: "cancel" });
          const stop = new AbortController();
          stop.abort(new Error(`agy's mode could not be changed to ${modeFailed}`));
          const after = await asked.resume(reply, stop.signal);
          if (!(after.kind === "cancelled" && after.settled && current.alive)) this.pool.kill(key, current);
          const gap = !reply.text ? "" : reply.text.endsWith("\n\n") ? "" : reply.text.endsWith("\n") ? "\n" : "\n\n";
          reply.push(`${gap}${modeNotChanged(modeFailed)}\n`);
          label = `${label}; agy's mode could not be changed to ${modeFailed}`;
          end = { kind: "done", answer: { stopReason: "end_turn" } };
          cutShort = true;
          continue;
        }
        if (heldFor) {
          if (!label.endsWith("; after \"send now\"")) label = `${label}; after "send now"`;
          this.log.info(`agy ${this.name}: Claude Code resent the turn's request with the person's queued message ("send now"); agy's turn goes on with it`);
        } else if (asked.steerPoint) {
          if (!label.endsWith("; after a steer point")) label = `${label}; after a steer point`;
          this.log.info(`agy ${this.name}: the steer point's result came${woke.replies.some((one) => one.isError) ? " (an error)" : ""}`);
        } else if (auto) {
          // Claude Code ran the task card; an error result (a tool it refused) changes nothing for agy.
          asked.results?.(new Map(woke.replies.map((one) => [one.toolUseId, one])));
          if (asked.saving) {
            this.log.info(`agy ${this.name}: Claude Code's result for the Write of agy's plan came${woke.replies.some((one) => one.isError) ? " (an error: the plan is shown as text)" : "; the plan approval card follows"}`);
          } else if (asked.launch) {
            if (!label.endsWith("; after agy's workers started")) label = `${label}; after agy's workers started`;
            this.log.info(`agy ${this.name}: Claude Code's result for ${what} came${woke.replies.some((one) => one.isError) ? " (an error for some: those did not start)" : ""}; agy's delegate call is answered and the turn goes on`);
          } else if (asked.images) {
            if (!label.endsWith("; after the images card")) label = `${label}; after the images card`;
            this.log.info(`agy ${this.name}: the images card's result came${woke.replies.some((one) => one.isError) ? " (an error: the images are offered again next time)" : ""}`);
          } else {
            if (!label.endsWith("; after a task card")) label = `${label}; after a task card`;
            this.log.info(`agy ${this.name}: the task card's result came${woke.replies.some((one) => one.isError) ? " (an error, ignored)" : ""}; the turn goes on`);
          }
        } else if (asked.relay) {
          // Claude Code ran the real tool (or the person or a rule refused it): agy's waiting MCP call gets
          // the result in the router's words, and agy's turn goes on.
          asked.results?.(new Map(woke.replies.map((one) => [one.toolUseId, one])));
          if (!label.endsWith("; after an app tool")) label = `${label}; after an app tool`;
          this.log.info(`agy ${this.name}: Claude Code's result for ${what} came${woke.replies.some((one) => one.isError) ? " (an error or a refusal)" : ""}; the turn goes on`);
        } else if (asked.plan) {
          // The person's verdict on the plan: `resume` prompts agy to implement or revise it, or ends the turn.
          const results = new Map(woke.replies.map((one) => [one.toolUseId, one]));
          asked.results?.(results);
          const verdict = planVerdict(results.get(toolUseId), asked.plan.text);
          if (!label.endsWith("; after the plan card")) label = `${label}; after the plan card`;
          this.log.info(`agy ${this.name}: the person ${verdict.kind === "approved" ? `approved agy's plan${verdict.edited ? " with changes" : ""}` : verdict.feedback ? "sent agy's plan back with feedback" : "did not approve agy's plan"}`);
        } else {
          // A refusal Claude Code returns on its own (a permission rule, no one to ask) is a decline; agy goes on.
          const result = woke.replies.find((one) => one.toolUseId === toolUseId);
          const response: ElicitResponse = !result || result.isError ? { action: "decline" } : answerFor(asked.mapping!, result.text);
          asked.respond(response);
          if (!label.endsWith("; after the person's answer")) label = `${label}; after the person's answer`;
          if (!asked.permission) this.log.info(`agy ${this.name}: the person answered agy's question (${response.action}); the turn goes on`);
        }
        // The person's mid-turn words: what "send now" added, or what Claude Code handed over beside the
        // card's result (`queuedWords`: only their words and images, never Claude Code's sentences), and
        // beside a steer point's result what a "send now" joined on (`steerWords`). They go to agy's
        // running prompt as a steer; words that cannot be read cleanly are not sent.
        const words = woke.added ?? (compaction ? undefined : steerWords(json.messages, !!asked.steerPoint));
        // The notifications beside the card's result (`notified`, above) where this card takes no steer: owed,
        // prompted once the turn's answer is over; a plan card that follows (the plan Write's result) waits for
        // the person, and withdrawn it leaves them owed to the session that continues (red-team round 2).
        if (notified && !asked.steer) owe(notified);
        if (asked.steer) {
          const said: ContentBlock[] = words ? [...(words.text ? [{ type: "text" as const, text: words.text }] : []), ...words.images] : [];
          if (said.length) this.log.info(`agy ${this.name}: the person's message sent mid-turn goes to agy's running prompt (${words!.text.length} chars, ${words!.images.length} image(s))`);
          else if (asked.steerPoint && !notified) this.log.info(`agy ${this.name}: the steer point's result carried no message of the person's that could be read; it stays for the turn's end`);
          if (notified) this.log.info(`agy ${this.name}: ${notified.ids.length} background-work notification(s) beside the card's result go to agy's running prompt`);
          const mine = taking;
          if (said.length || notified || asked.steerPoint || heldFor) {
            // Kept on the record until agy has it: a cut before that (agy refused it as busy and the
            // stream dropped before it was prompted again) tells it to the session that continues.
            const pendingId = said.length ? addSteerPending(words!.text, words!.images, ids) : undefined;
            // The notifications too, as owed, until agy has them.
            const notesPending = notified ? addNotesPending(notified) : undefined;
            const sessionId = current.sessionId;
            asked.steer([...(notified ? [{ type: "text" as const, text: notified.text }] : []), ...said], () => {
              recordReceived(mine);
              if (pendingId) dropSteerPending(pendingId);
              if (notesPending) dropSteerPending(notesPending);
              if (notified) recordNoteIds(sessionId, notified.ids);
            });
            // Written to agy: a turn that then ends normally had it (below), whatever came first.
            if (mine?.gated) mine.written = true;
            // The session now holds this request's message too: a cut from here on is this request's, so
            // Claude Code's resume note (its history ends on this message) continues the session warm
            // (red-team round 1, 2026-12-10: the mark kept the request before the steer point, and the
            // resume replayed without the steer's images).
            if (said.length && interruptedMarked) {
              interruptedMarked = false;
              markInterrupted();
            }
          }
          // The steer is this response's fresh input, and part of the turn's.
          const steered = handedTokens(said);
          handedSince += steered;
          handedAll += steered;
        }
        end = await asked.resume(reply, signal);
        // A plan verdict agy answered (or asked about) is agy's even when it reported nothing first; one
        // that needed no prompt (refused with nothing to say) is settled now.
        if (asked.plan && (end.kind === "done" || end.kind === "question")) recordTaken();
        // A plan Write that failed ends the turn with the plan as text: its result is taken with that reply.
        if (asked.saving && end.kind === "done") recordTaken();
      }
      // A summary request agy answered without a `<summary>` block (it started on the work instead, or wrote
      // something else) is one Claude Code refuses, and refused it compacts again with the same transcript
      // (2026-12-15 10:54:46/10:54:57 and 12-16 00:54:52/00:55:05, TabRipple: two throwaway summaries in which
      // agy read files and ran `git status` while the task card was out, both refused). agy is asked once
      // more, in the same session, for the note alone. The text of both is kept back (`Reply.withhold`), and
      // what Claude Code gets is the second answer alone: the first, which may hold an opened `<summary>`
      // that never closed, would otherwise join the second's block into one malformed one.
      let second: string | undefined;
      if (compaction && end.kind === "done" && !signal.aborted && session.alive && !hasSummaryBlock(reply.text)) {
        this.log.warn(`agy ${this.name}: agy's answer to the summary request has no <summary> block${acted ? " (it tried tools instead)" : ""}; asked once more for the note alone`);
        const firstLength = reply.text.length;
        const again: ContentBlock[] = [{ type: "text", text: summaryAgain("compaction" in work ? work.personal : undefined) }];
        handedAll += handedTokens(again);
        const first = end.answer;
        const after = await this.prompt(session, again, reply, signal, decidePermission, onAct);
        // No card can go out for a summary (no question, task or plan host): an `Asked` cannot come back.
        end = after.kind === "done" ? { kind: "done", answer: addAnswers(first, after.answer) } : after.kind === "question" ? { kind: "failed", error: new Error("agy asked a question while writing a summary") } : after;
        second = reply.text.slice(firstLength).trim();
        // agy's give-up notice (quota) as the second answer is the failure it is: the first answer's text in
        // `reply.text` keeps `prompt` from seeing it as one (review round 2, 2026-12-16).
        if (end.kind === "done" && !hasSummaryBlock(second) && AGY_NOTICE.test(second)) end = { kind: "failed", error: new AgyGaveUp(second) };
      }
      // The summary goes out whole: the one answer, or the second's own text. Nothing of it was streamed before.
      if (compaction && end.kind === "done") reply.release(second);
      // The text's last link, if it was cut by the end, is settled before the digest below reads it; so is
      // an image run left open, whose links `done` would otherwise write after the digest was saved.
      reply.flush();
      reply.dissolve(() => {});
      // agy's turn ended normally after a relayed result was written to it: received.
      if (end.kind === "done" && !cutShort && taking?.gated && taking.written) recordReceived(taking);
      if (end.kind !== "done") {
        markInterrupted();
        forgetCompaction();
      }
      if (end.kind === "cancelled") {
        if (end.settled && session.alive) this.pool.done(key, session);
        else this.pool.kill(key, session);
        this.log.info(`agy ${this.name}: client left after ${Math.round((Date.now() - t0) / 1000)} s; turn cancelled${end.settled ? "" : ", agy did not settle and was stopped"}`);
        reply.stop();
        return { status: 0, bytes: reply.bytes, note: "client closed; agy cancelled", ...reported(await this.callsOf(watch)) };
      }
      if (end.kind === "failed") throw end.error;
      // A turn whose last response would show nothing though agy did something (it acted, or the response follows
      // a card whose result continued the turn) ends on the router's closing line, as Claude ends with a sentence:
      // Claude Code otherwise asks again with "[Your previous response had no visible output…]" (`closingLine`).
      // Before the digest below, which holds the text Claude Code will send back.
      // A response that is to say nothing (`closing` ""; a refused plan) stays empty.
      // Nothing agy asked to run ran (the person denied it, and no tool ran, no other card went out) says so,
      // never "Done" (`notRunLine`).
      const nothingRan = declined.length > 0 && ranTools.size === 0 && !otherCard;
      if (!compaction && !signal.aborted && !reply.text.trim() && reply.closing !== "" && (reply.closing || acted || label.includes("; after "))) {
        reply.push(reply.closing ?? (nothingRan ? notRunLine(declined) : closingLine()));
        reply.flush();
      }
      // agy's totals for the turn, less the calls a question card's request already carries on its row.
      let usage = earlier ? remainder(usageOf(end.answer), earlier) : usageOf(end.answer);
      if (attempted) usage = addUsage(usage, attempted);
      if (key && !compaction) {
        // What Claude Code will send back as the history of its next turn: this one's history, its
        // message and exactly the text streamed (no tool blocks ever), normalised the same way. Its
        // recent prefixes' chain digests let a compaction of an older part run in this session.
        const newest = normaliseMessage((json.messages as unknown[])[newestUserIndex(json.messages)]);
        const after = [...work.history, ...(newest ? [newest] : []), ...(reply.text.trim() ? [{ role: "assistant" as const, text: reply.text.trim() }] : [])];
        // A turn that ended normally had every steer it handed agy (one refused as busy was prompted again),
        // and the notifications in them. Notifications still owed (`notesOwed`: never prompted, the client left
        // as the answer ended) stay on the record for the session that continues: this digest names the
        // message they came in as held, so nothing else would tell them (red-team round 2, 2026-12-11).
        const owedLeft = new Set(notesOwed.flatMap((one) => (one.pending ? [one.pending] : [])));
        const pendingNow = store.get(key)?.steerPending ?? [];
        if (!cutShort) recordNoteIds(session.sessionId!, pendingNow.filter((one) => !owedLeft.has(one.id)).flatMap((one) => one.notes ?? []));
        const pendingLeft = pendingNow.filter((one) => owedLeft.has(one.id));
        store.update(key, session.sessionId!, { historyDigest: digestTurns(after), normaliser: NORMALISER_VERSION, chain: chainTail(after), compacted: undefined, mediaRefused: undefined, ...(cutShort ? {} : { good: session.lastStep && !this.pool.compactOwed.has(key) ? { step: session.lastStep, history: digestTurns(after), chain: chainTail(after), normaliser: NORMALISER_VERSION, ...(store.get(key)?.notes ? { notes: store.get(key)!.notes! } : {}) } : undefined }), ...(session.used !== undefined ? { used: session.used } : {}), ...(cutShort ? {} : { steerPending: pendingLeft.length ? pendingLeft : undefined, ...(resentFrom ? { resend: undefined } : {}) }) });
      }
      // The client is told the conversation's size; the proxy's stats and the log keep agy's real totals.
      const shown = shownUsage(session.used, reply.text, before + handedAll, handedSince);
      // A client that left as agy finished never gets the summary: not compacted, as if cut. Nor does a
      // summary without a `<summary>` block count as given: Claude Code refuses it and keeps the whole
      // conversation, so nothing is owed for it and agy's session is not compacted for it (2026-12-15/16).
      const adopted = !compaction || hasSummaryBlock(reply.text);
      if (compaction && !adopted && !signal.aborted) this.log.warn(`agy ${this.name}: the summary still has no <summary> block; Claude Code will not adopt it, so nothing is compacted or owed for it`);
      if (signal.aborted || !adopted) forgetCompaction();
      else summaryOut = true;
      // A worker turn whose request offers `SubagentHandback` (Claude Code 2.1.345 desktop): the report
      // reaches Claude Code only as that tool call, agy cannot call it itself, so it goes out as the
      // router's own call carrying the answer text, and the response ends on it. Also when the client
      // already left: the recorded reply (`settleTaken`) carries the report, so Claude Code's retry of the
      // request, its response lost, gets the call again rather than text alone, which would vanish too.
      const handback = !compaction && !!work.who.agentId && end.kind === "done" && offersHandback(json)
        ? reply.text.trim() || HANDBACK_EMPTY
        : undefined;
      if (handback !== undefined) reply.toolUse(handbackToolId(), HANDBACK_TOOL, { message: handback });
      reply.done(shown, handback !== undefined ? "tool_use" : "end_turn");
      // Claude Code now holds the summary written beside the waiting turn: agy's own /compact is owed from here,
      // once however many times the same compaction comes while the card is out (`QuestionWait.summary`).
      if (owedFor && summaryOut) {
        this.pool.compactOwed.add(owedFor);
        if (cardOpen && summaryKey && this.pool.questions.get(owedFor) === cardOpen) cardOpen.summary = { key: summaryKey, text: reply.text };
      }
      if (markAfter && summaryOut) {
        // The conversation's session, whose own /compact gave no summary, still holds the conversation:
        // the next turn, whose history is this summary, continues it.
        const head = summaryHead(reply.text);
        store.update(markAfter.key, markAfter.sessionId, { model, used: undefined, good: undefined, compacted: head ? { base: markAfter.base, expect: markAfter.expect, head } : undefined });
      }
      // A resent answer gets this reply again (`sentBefore`); one whose client left does not. An ordinary
      // request's retry gets it even then: agy finished it, and only the response was lost.
      if (!signal.aborted || (taking && !taking.ids.length)) settleTaken({ kind: "done", text: reply.text, usage: { input: shown.input, output: shown.output, cached: shown.cached }, ...(handback !== undefined ? { handback } : {}) });
      if (key && !compaction && this.pool.compactOwed.delete(key) && session.alive) {
        // Claude Code compacted while this turn held the session, so its summary came from a throwaway
        // session and agy's own context is still the whole conversation. The answer is out; agy's prompt
        // is idle now, so agy compacts its own context before the next turn (`/compact`, as after an
        // in-session summary). The record already names what Claude Code holds (the compacted history
        // and this answer), so the next turn continues this session; agy's size is unknown until then.
        this.log.info(`agy ${this.name}: agy's own /compact, owed since Claude Code compacted while this turn held the session (${session.sessionId})`);
        const compacted = await this.compactSession(session);
        if (compacted.usage) usage = addUsage(usage, compacted.usage);
        session.used = undefined;
        if (compacted.lost) {
          this.log.warn(`agy ${this.name}: agy's owed /compact failed (${compacted.error}); the conversation's next turn reopens the same session`);
          store.update(key, session.sessionId!, { model, used: undefined, good: undefined, historyDigest: null, compacted: undefined });
        } else {
          if (compacted.error) this.log.warn(`agy ${this.name}: agy's owed /compact failed (${compacted.error}); the session goes on uncompacted`);
          store.update(key, session.sessionId!, { used: undefined, good: undefined });
        }
        label += "; agy's owed /compact after it";
      }
      if (inSession && key && compactFrom && summaryOut) {
        // Claude Code has its summary; now agy compacts its own context (`/compact`, measured on agy
        // 1.5.27: no text, the session goes on and remembers). The conversation's next turn, whose
        // history is that summary and the turns it left out, continues this session (`compacted`).
        const compacted = await this.compactSession(session);
        if (compacted.usage) usage = usage ? { input: usage.input + compacted.usage.input, cached: usage.cached + compacted.usage.cached, output: usage.output + compacted.usage.output } : compacted.usage;
        // agy's context after its compaction is unknown until it next reports one.
        session.used = undefined;
        if (compacted.lost) {
          // agy was stopped, exited or refused in the middle of compacting its session: whether it compacted
          // is not known, but it still holds the conversation the chain names, so the next turn reopens and
          // continues it, told its last turn was not recorded as finished (2026-12-11: it used to replay).
          this.log.warn(`agy ${this.name}: agy's own /compact failed after the summary (${compacted.error}); the conversation's next turn reopens the same session`);
          store.update(key, session.sessionId!, { model, used: undefined, good: undefined, historyDigest: null, compacted: undefined });
        } else {
          // Answered, even cancelled, agy's session goes on (compacted or not) and still holds the
          // conversation and the summary it gave, so the compacted conversation continues it.
          if (compacted.error) this.log.warn(`agy ${this.name}: agy's own /compact failed after the summary (${compacted.error}); the session goes on uncompacted`);
          const head = summaryHead(reply.text);
          const mark = head ? { base: compactFrom.base, expect: compactFrom.prior.chain?.at(-1) ?? compactFrom.base, head } : undefined;
          store.update(key, session.sessionId!, { model, used: undefined, good: undefined, compacted: mark });
        }
      }
      this.pool.done(key, session);
      const seconds = Math.round((Date.now() - t0) / 1000);
      // The answer is out; the last of agy's calls are read before the turn's own row is written, so
      // that row comes after them and carries only what they missed.
      const calls = await this.callsOf(watch, usage);
      return {
        status: 200, bytes: reply.bytes, stopReason: handback !== undefined ? "tool_use" : "end_turn", messageId: reply.messageId, ...reported(calls, usage), context: shown.ctx,
        note: `agy ${seconds}s ${label} session=${session.sessionId}${usage ? ` in=${usage.input} cached=${usage.cached} out=${usage.output}` : " usage unreported"}${calls ? ` calls=${calls.n}${calls.unusable ? " (then unreadable)" : ""}` : ""} ctx=${shown.ctx}`,
      };
    } catch (error) {
      let mediaEnded = false;
      if (prompting) {
        markInterrupted();
        forgetCompaction();
      }
      if (session) {
        // A setup request agy never answered (stalled, or the client left while it waited) leaves the
        // process in a state nobody knows: it is stopped and the conversation loses its live session
        // (the record stays, and the next turn reopens or replays).
        // A process whose session never opened (a refused restore) holds nothing to keep warm.
        const abandoned = !prompting && (error instanceof AgySetupStalled || signal.aborted || !session.sessionId);
        // A session whose conversation holds a file Google refuses answers nothing more: its record says so. Its process stays, as commands agy left running (a dev server) are its children.
        if (key && !compaction && session.sessionId && refusedMedia(error) &&
            store.update(key, session.sessionId, {
              mediaRefused: { files: [...new Set([...(mediaRefused?.files ?? []), ...openedFiles])].slice(-5), ran: [...new Set([...(mediaRefused?.ran ?? []), ...(resentFrom?.started ?? []), ...started])].slice(-20) },
              resend: undefined,
              // What the lost turn was told, the session that goes on has not heard.
              notes: forkFrom ? undefined : store.get(key)?.good?.notes,
              // Refused in the fork as well: what it was taken from holds the file too, so the next turn replays.
              ...(forkFrom ? { good: undefined } : {}),
            })) mediaEnded = true;
        if (session.alive && !abandoned) this.pool.done(key, session);
        else this.pool.kill(key, session);
      }
      // Calls agy finished before the failure were spent all the same: they keep their rows.
      const spent = reported(await this.callsOf(watch));
      if (signal.aborted || res.destroyed) {
        reply.stop();
        return { status: 0, bytes: reply.bytes, note: "client closed", ...spent };
      }
      const failure = classifyAgyFailure(error, session?.stderr ?? "", this.timings.watchdogMs, model);
      if (mediaEnded) {
        failure.note = "Google refused a file in the conversation";
        failure.message = `${failure.message} A file in this conversation could not be read (a password-protected PDF does this). The conversation goes on from before that file with your next message.`;
        // Claude Code's own retry goes on by itself only the first time, and never for a resend whose first turn had acted.
        if (!mediaRefused && !resentFrom) delete failure.final;
      }
      this.log.warn(`agy ${this.name}: ${failure.note}${acted ? " after agy acted" : ""}: ${failure.message}`);
      // agy changed nothing: the same request may run again (Claude Code's retry, the person's resend).
      released = !mayHaveChanged;
      // agy took the turn in and started work, and the turn failed on the router's side (silent past the
      // watchdog, agy's process or connection lost), not by an upstream refusal (quota, rate, a broken model
      // stream: those keep the 409, as a resend would meet them again): the cut session holds the request
      // and that work (`markInterrupted`), so Claude Code's resend of this very request continues it, told
      // what already ran, instead of a 409 that leaves the person to write again (2026-12-15, TabRipple: 529
      // after 600 s, the automatic retry refused 409). On the record, so it holds across a restart too. Not
      // for a request whose content agy never took in (`taking.record`: a late answer, which its resend
      // hands agy as before).
      const routerSide = error instanceof AgyStalled || (!mediaEnded && !!session && !session.alive && !failure.final && failure.status >= 500);
      // The continuation of such a resend (`resentFrom`) that fails itself, whatever way, keeps the mark: what the
      // first turn started is still not to be run again, and the next resend must not be handed the task as new.
      // It is stamped again, so its window runs from this failure, and what this attempt started is added.
      const cutAgain = routerSide && mayHaveChanged && interruptedMarked && delivered;
      // (`taking.record`, a prompt agy never took in, does not matter to a continuation: agy took the request in with the first turn.)
      if (!mediaEnded && (cutAgain || resentFrom) && !compaction && key && (!!resentFrom || !taking?.record)) {
        const sessionId = session?.sessionId ?? (resentFrom ? store.get(key)?.agySessionId : undefined);
        const hash = resentFrom?.hash ?? taking?.hash ?? messagesHash(json.messages);
        const silence = this.timings.watchdogMs >= 60_000 ? `${Math.round(this.timings.watchdogMs / 60_000)} minutes` : `${Math.round(this.timings.watchdogMs / 1000)} seconds`;
        const why = !cutAgain && resentFrom ? resentFrom.why : error instanceof AgyStalled ? `you reported nothing for ${silence}, so the router stopped the turn` : `the turn failed (${failure.note})`;
        const ran = [...(resentFrom?.started ?? []), ...started].slice(-20);
        if (sessionId && store.update(key, sessionId, { resend: { hash, at: Date.now(), why, started: ran } })) resendable = why;
      }
      const scope = {
        ...(failure.exhaustion ? { exhaustion: failure.exhaustion } : {}),
        ...(failure.modelUnavailable ? { modelUnavailable: failure.modelUnavailable } : {}),
        ...(failure.requestSpecific ? { requestSpecific: true as const } : {}),
      };
      const rest = failure.exhaustion ?? (failure.modelUnavailable?.reason === "quota_exhausted" ? failure.modelUnavailable : undefined);
      const headers: Record<string, string> = {
        // A turn in which agy only looked may be sent again: nothing it did needs undoing first.
        // A resend of a turn that may have changed things continues its session (`resendable`): retry is safe.
        ...(failure.final || (mayHaveChanged && !resendable) ? { "x-should-retry": "false" } : {}),
        ...(rest ? { "retry-after": String(Math.max(1, Math.ceil((rest.until - Date.now()) / 1000))) } : failure.retryAfterMs ? { "retry-after": String(Math.ceil(failure.retryAfterMs / 1000)) } : {}),
      };
      // Once agy has started a tool it may have changed files or run commands, so the same turn must
      // not run again — not by Claude Code's retry, not on the next rung. Before that, a refusal
      // (sign-in, quota, agy's give-up notice, agy missing) is still the ladder's to take.
      // A resend's continuation never goes down the ladder: the turn it continues already acted (review round 2).
      if (!acted && !resentFrom && failure.unavailable && !reply.committed) {
        reply.stop();
        const body = errorBody(failure.type, failure.message);
        const outcome: AgyOutcome = { status: failure.status, bytes: 0, note: failure.note, ...scope, ...spent, unwritten: { status: failure.status, body, headers: { "content-type": "application/json", ...headers } } };
        return failure.status === 400 ? { ...outcome, declined: true } : outcome;
      }
      const message = resendable
        ? `${failure.message} Antigravity had already started working on this turn in ${cwd}. Sending this request again continues the same Antigravity session, which is told what already ran; nothing it started is run twice.`
        : mayHaveChanged
        ? `${failure.message} Antigravity had already started working on this turn, so it may have partly run and changed files in ${cwd}. It is not retried and not handed to another model: check the working directory before asking again.`
        : acted
          ? `${failure.message} Antigravity had only read and searched before this, so nothing was changed. Send your message again to retry.`
          : failure.message;
      reply.fail(failure.status, mayHaveChanged ? "api_error" : failure.type, message, headers);
      return { status: failure.status, bytes: reply.bytes, note: `${failure.note}${resendable ? "; agy had acted, a resend continues its session" : mayHaveChanged ? "; agy had acted, not retried" : acted ? "; agy had only read" : ""}`, ...scope, ...spent };
    } finally {
      resumeCard?.();
      settleTaken(resendable ? { kind: "resumable", reason: resendable } : { kind: "cut", reason: taking && !taking.ids.length ? "agy's turn on it stopped before it finished; check what it already did" : "the turn it continued did not finish" }, released);
      this.pool.turns.delete(turn);
      watch?.stop();
      signal.removeEventListener("abort", onTurnDisconnect);
      if (!turnWorkers.signal.aborted) turnWorkers.abort(new Error("turn ended"));
      session?.workerMcp?.setTurn(undefined);
      session?.relayMcp?.setTurn(undefined);
      reply.stop();
      live?.progress.clear(live.session, reply);
      // However it ended (answered, failed, cut), the worker's card has no step or live usage left.
      workerLive?.progress.workerEnd(workerLive.session, workerLive.agent, workerLive.owner);
      // A message the person sends from now on is a turn of its own.
      if (lock && lockKey) this.pool.steerClear(lockKey);
      // Reports of workers that end from now on wait for the mod's notification turn.
      if (busyFor) this.workers?.setBusy(busyFor, false);
      lock?.release();
      res.off("close", onClose);
      over.resolve();
    }
  }

  /**
   * Run one prompt, rendering what agy reports: its text as it comes, each tool it starts as one
   * progress line, a failed tool's first error line, a plan as a checklist; never output dumps.
   */
  /**
   * One prompt. `onDelivered` is called once agy shows it took the prompt in: the first update of the
   * turn's own content (a message, thought, tool call or plan) or a permission request. Updates agy
   * sends of its own accord (commands, mode, config, usage, title) do not count, and neither does a
   * message chunk that is only agy's give-up notice or a warning line: a quota refusal is not agy
   * taking the prompt in.
   *
   * agy's question (`elicitation/create`) ends the prompt's reading with `question` when `canAsk` says
   * Claude Code can show the card now and the question fits it: agy's prompt stays open, and `resume`
   * reads the rest into another reply. Otherwise the question goes into the answer as text and agy is
   * told it was declined, so its turn goes on.
   */
  private async prompt(
    session: AgySession, blocks: ContentBlock[], reply: Reply, signal: AbortSignal, decidePermission: (request: RequestPermissionRequest, known: KnownCall, holder: AgySession) => Decision,
    onAct: (changes: boolean, title?: string, tool?: ToolFate) => void, onDelivered: () => void = () => {}, canAsk: () => { textQuestions: boolean; previews: boolean } | undefined = () => undefined,
    taskCard: () => TaskHost | undefined = () => undefined,
    planCard: () => PlanHost | undefined = () => undefined,
    /** Whether a call of agy's to the app's tools can go out as Claude Code's tool call (a main session's turn). */
    relayHost: (call: RelayRequest) => boolean = () => false,
    /** Where the person's mid-turn messages can reach agy (a main session's turn): §4d-iii "Steering". */
    steerHost: () => SteerHost | undefined = () => undefined,
    /** The images of agy's answer to show with the app's SendUserFile (a main session's turn that offers it). */
    imagesHost: () => ImagesHost | undefined = () => undefined,
  ): Promise<TurnEnd> {
    const events = new Events();
    const seen = new Map<string, string>();
    const failed = new Set<string>();
    /** agy's own subagent calls that ran (not refused by the guard), each logged once. */
    const nativeSeen = new Set<string>();
    // What agy's tool calls said of each call, recorded as they arrive (before the queue is read), so
    // a permission request that does not repeat the kind or files is judged by them.
    const known = new Map<string, KnownCall>();
    const remember = (update: SessionNotification["update"]): void => {
      if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
      const was = known.get(update.toolCallId) ?? {};
      known.set(update.toolCallId, {
        kind: update.kind ?? was.kind,
        locations: update.locations?.length ? update.locations : was.locations,
        rawInput: update.rawInput ?? was.rawInput,
      });
    };
    // agy's user-facing plan by its write's call id, shown once that write completes.
    const plans = new Map<string, { file: string; content: string }>();
    /** The plan texts already shown. */
    const shownPlans = new Set<string>();
    /** agy's newest plan this prompt wrote, held for Claude Code's plan card instead of the answer (`planCard`). */
    let planned: { file: string; content: string } | undefined;
    /** agy's `update_steps` calls, and the checklist last shown for them and its live entry. */
    const stepCalls = new Set<string>();
    let lastChecklist: string | undefined;
    let lastLive = -1;
    /**
     * agy's newest task list, and the list the last task card showed and when. A card goes out when the
     * list changed and at least `taskCardGapMs` passed since the last, at a boundary of agy's output
     * (its `update_steps` call, its next tool call, permission request or question), never inside a
     * stretch of its text; a change still unshown when the prompt ends goes out then.
     */
    let steps: Step[] | undefined;
    let cardedKey: string | undefined;
    /**
     * The desktop app's list (`update_plan`), by what its card shows (`planListKey`): the last one the app
     * took, and the last one it refused or never answered, which is not sent again until agy's list
     * changes (no card loop on a tool that keeps refusing). A change is judged against what the app took,
     * not what went out (red-team round 1, 2026-12-10: a refused list left the pinned list behind).
     */
    let planTaken: string | undefined;
    let planRefused: string | undefined;
    /** agy's list whose card the app refused: shown as the thinking block's checklist instead, once the turn reads on. */
    let checklistOwed: { lines: string[]; live: number } | undefined;
    /** The answer's text runs since the last tool or card: a list due when it starts goes out before it. */
    let texting = false;
    /** The TaskCreate / TaskUpdate calls Claude Code refused for agy's current list, by `callKey`. */
    let refused: { key: string; calls: Set<string> } | undefined;
    let cardedAt = 0;
    /** Task cards sent at the prompt's end in a row: TaskCreate's ids come one card before the statuses. */
    let finalCards = 0;
    /** Notes the person wrote on permission cards ("Other"): agy is told them once its prompt ends. */
    const notes: { subject: string; note: string; allowed: boolean }[] = [];
    /** Commands whose output lines were shown. */
    const detailed = new Set<string>();
    /** A command was left running in the background; commands that may go async and have not settled. */
    let background = false;
    const pendingAsync = new Set<string>();
    /**
     * agy's commands of this prompt that agy is still waiting on, by call id: one not yet completed that runs in
     * the foreground (no `WaitMsBeforeAsync`) or whose report agy asked for (`NotificationTimeoutSeconds`: agy's
     * prompt stays open until the command reports; measured in brain 547851ae step 956, 2026-12-15), or one
     * completed as gone to the background with such a timeout. `until`: how long it may keep the turn open (its
     * notification timeout, `backgroundMs` at most). While one is
     * live and agy's process runs, the silence watchdog does not stop the turn: a long build or benchmark is
     * agy working, as a running Bash is Claude working (2026-12-15, TabRipple: a benchmark that waited up to
     * 30 min for the screen lock was stopped at 600 s, cancelling the benchmark and failing the turn 529).
     * A daemon (`IsDaemon`, a dev server) never counts: agy does not wait on it.
     */
    const liveRuns = new Map<string, { title: string; since: number; until: number }>();
    const noteRun = (id: string, input: Record<string, unknown> | undefined, update: { status?: string | null; rawOutput?: unknown; content?: unknown }): void => {
      const daemon = input?.IsDaemon === true;
      const notify = typeof input?.NotificationTimeoutSeconds === "number" && input.NotificationTimeoutSeconds > 0 ? input.NotificationTimeoutSeconds * 1000 : undefined;
      const done = update.status === "completed" || update.status === "failed";
      const waited = done && update.status === "completed" && !daemon && notify !== undefined && leavesBackground(input, update);
      // agy waits on a command it runs in the foreground (no `WaitMsBeforeAsync`) or one whose report it asked
      // for (`NotificationTimeoutSeconds`); one it let go to the background otherwise holds nothing up.
      const waitedOn = notify !== undefined || typeof input?.WaitMsBeforeAsync !== "number";
      if (daemon || !waitedOn || (done && !waited)) {
        liveRuns.delete(id);
        return;
      }
      const since = liveRuns.get(id)?.since ?? Date.now();
      liveRuns.set(id, { title: seen.get(id) ?? "command", since, until: since + Math.min(this.timings.backgroundMs, notify ?? this.timings.backgroundMs) });
    };
    /** A command agy still waits on that may keep the turn open now (`liveRuns`), its process alive; the longest-running first. */
    const liveRun = (): { title: string; since: number } | undefined => {
      if (!session.alive) return undefined;
      const now = Date.now();
      return [...liveRuns.values()].filter((run) => run.until > now).sort((a, b) => a.since - b.since)[0];
    };
    // agy's give-up notice (AGY_NOTICE), held while it may be the turn's last words: as its whole
    // output (nothing ran, so the ladder may take the turn), or after agy acted (the turn is a final
    // failure: agy may have changed files and then given up). It may come in more than one chunk, so
    // text that could still become one is held too; anything after it shows it was not the end.
    let notice: string | undefined;
    let acted = false;
    /**
     * agy started a tool (or was allowed one): `kind` is its ACP kind, read-only kinds change nothing
     * (`changesThings`); `title`, agy's title of a tool it started, for a resend's note (`Binding.resend`).
     */
    const act = (kind?: unknown, title?: string, id?: string): void => {
      acted = true;
      onAct(changesThings(kind), title, id ? { id } : undefined);
    };
    /** What agy asked to run was refused (the person denied it, or the mode did): it did not run (`notRunLine`). */
    const refusedTool = (id: string | undefined, title: unknown): void => {
      onAct(false, String(title).replace(/\s+/g, " ").slice(0, 200), { ...(id ? { id } : {}), denied: true });
    };
    const flush = (): void => {
      if (notice === undefined) return;
      const held = notice;
      notice = undefined;
      say(held);
    };
    const mayBeNotice = (text: string): boolean => AGY_NOTICE.test(text) || /^\s*(?:⚠[^\r\n]*)?$/.test(text);
    // The text of agy's first message chunks while they may still be its give-up notice or a warning: a
    // refusal says nothing of whether agy took the prompt in, so it does not count as the turn's first
    // content (`onDelivered`). The first real update after it does.
    let maybeRefusal: string | undefined;
    session.hooks = {
      update: (update) => {
        if (TURN_CONTENT.has(update.sessionUpdate)) {
          const text = update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? update.content.text : undefined;
          if (text !== undefined) session.lastStep = (update as { messageId?: string | null }).messageId ?? undefined;
          if (text !== undefined && mayBeNotice((maybeRefusal ?? "") + text)) maybeRefusal = (maybeRefusal ?? "") + text;
          else {
            maybeRefusal = undefined;
            onDelivered();
          }
        }
        remember(update);
        events.push({ update });
      },
      permission: (request) => {
        onDelivered();
        // Decided by the mode agy's process has now (`holder`), at the moment the request comes.
        const decision = decidePermission(request, known.get(request.toolCall?.toolCallId ?? "") ?? {}, session);
        if (typeof decision === "object") {
          // The person decides on Claude Code's card; agy waits for the choice. What it would do that is
          // too large to show them in full is denied: Allow must not authorize more than they saw.
          const host = canAsk();
          const card = host ? permissionCard(request, known.get(request.toolCall?.toolCallId ?? "") ?? {}, host.previews) : undefined;
          if (card && "tooLarge" in card) {
            events.push({ permission: request, decision: "deny", unshown: true });
            return "deny";
          }
          if (card) {
            const choice = Promise.withResolvers<PermissionChoice>();
            events.push({ permission: request, decision: "ask", respond: choice.resolve, card });
            return choice.promise;
          }
          events.push({ permission: request, decision: decision.ask });
          return decision.ask;
        }
        events.push({ permission: request, decision });
        return decision;
      },
      elicit: (request) => {
        onDelivered();
        const answer = Promise.withResolvers<ElicitResponse>();
        events.push({ question: request, respond: answer.resolve });
        return answer.promise;
      },
      // A main session's agy called one of the Claude app's tools: it goes out as Claude Code's own
      // tool call where the turn can wait for its result, else it is refused at once.
      relay: (request) => {
        onDelivered();
        events.push({ relay: request });
      },
      // A main session's agy delegated workers that start as Claude Code's own background agents: they go
      // out as `Agent` calls, and agy's delegate call waits for Claude Code's word that they started.
      launch: (request) => {
        onDelivered();
        events.push({ launch: request });
      },
    };
    // The turn's prompts: the first, and each steer, a second prompt sent while one runs (agy 1.5.28 takes
    // it; the earlier prompt then ends at once with its usage so far, and the steer's end is the turn's,
    // measured 2026-12-10). `gen` is the prompt whose end is the turn's; an earlier one's end is only its
    // usage (`superseded`). Each prompt's number is new (`launched`), never one a refused prompt had:
    // `gen` falls back to an older prompt on a refusal, and a number used again kept the refused one's
    // failed mark, so a later refusal skipped the prompt that reused it and the turn's end was dropped
    // (red-team round 3, 2026-12-10).
    let gen = 0;
    let launched = 0;
    /** Where agy's transcript ended as the newest prompt was sent: its input is recorded past it (`finishedAnswer`). */
    let launchedMark = 0;
    const running = new Set<number>();
    // Settled when agy's prompts have all ended either way: a question still waiting then has no prompt to answer.
    let ended = Promise.withResolvers<void>();
    let endedDone = false;
    /** Each prompt's end, either way; and the prompts that failed (agy refused a steer, or it failed). */
    const overOf = new Map<number, Promise<void>>();
    const failedGens = new Set<number>();
    const launch = (prompt: ContentBlock[]): number => {
      const mine = ++launched;
      launchedMark = transcriptMark(this.brain, session.sessionId);
      gen = mine;
      if (endedDone) {
        ended = Promise.withResolvers<void>();
        endedDone = false;
      }
      running.add(mine);
      const mineOver = Promise.withResolvers<void>();
      overOf.set(mine, mineOver.promise);
      const over = (failed = false): void => {
        if (failed) failedGens.add(mine);
        mineOver.resolve();
        running.delete(mine);
        if (running.size) return;
        endedDone = true;
        ended.resolve();
      };
      session.prompt(prompt).then((answer) => {
        over();
        events.push({ answer, gen: mine, rest: running.size });
      }, (error: unknown) => {
        over(true);
        events.push({ error, gen: mine, rest: running.size, older: [...running].some((one) => one < mine) });
      });
      return mine;
    };
    launch(blocks);
    /** The ends of prompts a steer superseded: their usage is the turn's too. */
    let superseded: PromptResponse | undefined;
    /** Each steer prompt: what it handed agy (prompted again if agy refuses it), and whose it is; `again`, already refused once with nothing running. */
    const steers = new Map<number, { blocks: ContentBlock[]; have?: () => void; again?: true }>();
    /**
     * Steers agy refused while another prompt ran, in the order they were launched: they go with the
     * next steer, or are prompted once the turn's prompt ends, in the same reply. Every refusal is held,
     * whichever prompt is the turn's newest by the time it is read (red-team round 2, 2026-12-10: a
     * second steer point opened before the first steer's refusal was read, and that refusal was then
     * dropped as an older prompt's failure).
     */
    const heldSteers: { gen: number; blocks: ContentBlock[]; have?: () => void }[] = [];
    /** How many refusals were tried again once agy next spoke (`retryHeld`); bounded so a refusing agy is not pressed for ever. */
    let heldRetries = 0;
    /** The newest prompt of the turn that agy did not refuse: its end is the turn's. */
    const newestLive = (): number => {
      for (let one = launched; one > 0; one--) if (!failedGens.has(one)) return one;
      return launched;
    };
    /** The held steers, oldest first, as one prompt's blocks, and their owners to tell once agy has it. */
    const takeHeld = (): { blocks: ContentBlock[]; haves: (() => void)[] } => {
      const held = heldSteers.splice(0).sort((a, b) => a.gen - b.gen);
      return { blocks: held.flatMap((one) => one.blocks), haves: held.flatMap((one) => (one.have ? [one.have] : [])) };
    };
    const steering = steerHost();
    /**
     * How many of the mod's signals had come when the last response ended on a card (or the client left):
     * the result request Claude Code sends then carries every message queued by that moment, so a steer
     * from it answers them. A signal numbered above it may have come too late for that request, and still
     * opens a steer point (red-team round 1, 2026-12-10: a time mark dropped such a second message).
     */
    let issued = 0;
    /**
     * A steer is agy's once agy sends a protocol message for the session after every prompt before it
     * ended (the earlier prompt's own end does not count): only the steer is left for that message to be
     * about. Not when agy refused it (it is held, and told with the prompt that carries it later) or
     * exited first (red-team round 1, 2026-12-10: the result was recorded at once, and a retry after agy
     * died got a 409 while the words had reached no one).
     */
    const steer = (prompt: ContentBlock[], have?: () => void, again = false): void => {
      if (!again) steering?.cover(issued);
      // Steers agy refused earlier go first, with this one: the person's messages keep their order.
      const held = takeHeld();
      // A note the person wrote on a permission card is told before words agy refused: at the prompt's end it goes
      // first in the same follow-up prompt (below), and a retry of held words must not put them ahead of it.
      // Part of what is held, it is held again with them should agy refuse again (`steers`).
      const lead = held.blocks.length && notes.length ? [{ type: "text" as const, text: permissionNotes(notes.splice(0)) }] : [];
      const blocks = [...lead, ...held.blocks, ...prompt];
      const haves = [...held.haves, ...(have ? [have] : [])];
      const owner = haves.length ? (): void => { for (const one of haves) one(); } : undefined;
      if (!blocks.length) {
        owner?.();
        return;
      }
      const earlier = [...running].map((one) => overOf.get(one));
      const mine = launch(blocks);
      // agy takes a steer at its next step; blocked in a wait for its workers (up to the wait's 150 s),
      // it would not hear the person until the wait ran out. The wait returns now, its workers running
      // on, so the words are agy's next step, as a Claude turn hears the person while its workers run.
      const freed = session.workerMcp?.interruptWaits() ?? 0;
      if (freed) this.log.info(`agy ${this.name}: the person's message ended ${freed} wait(s) for agy's workers; the workers keep running`);
      steers.set(mine, { blocks, ...(owner ? { have: owner } : {}), ...(again ? { again: true as const } : {}) });
      if (owner) {
        // agy has it once it sends a message for the session after every earlier prompt ended, while this
        // prompt has not failed: listening ends with this prompt's failure, never at a later turn's first
        // message (red-team round 2, 2026-12-10: a steer agy refused counted as received then).
        void Promise.all(earlier).then(async () => {
          if (failedGens.has(mine)) return;
          // This prompt's own end: answered, agy had it; failed, it did not.
          const over = overOf.get(mine)!.then(() => !failedGens.has(mine));
          const heard = await Promise.race([session.nextMessage(), over]);
          if (heard && !failedGens.has(mine)) owner();
        });
      }
    };
    const unlisten = steering?.listen((count) => events.push({ steer: count }));
    const unlistenWorkers = steering?.workers?.listen(() => events.push({ workers: true }));
    /** The workers whose reports this prompt steered into agy already (delivered once agy has them). */
    const steeredWorkers = new Set<string>();
    /** Whether a client that leaves now may hold the turn for "send now" (once per request). */
    let mayHold = true;
    // The tool whose line the band's live step currently shows; any other step replaces it.
    let shown: string | undefined;
    // What the live step says of a tool: agy's own short summary when it gave one, else its title
    // shortened; the thinking block keeps the full title.
    const kinds = new Map<string, unknown>();
    const summaries = new Map<string, string>();
    const places = new Map<string, unknown>();
    const stepOf = (id: string): { text: string; info: StepInfo } => ({
      text: stepToolLine(kinds.get(id), seen.get(id), summaries.get(id)),
      info: stepInfo(kinds.get(id), seen.get(id), places.get(id), summaries.get(id)),
    });
    const sighted = (id: string, kind: unknown, title: unknown, rawInput?: unknown, locations?: unknown): void => {
      const summary = toolSummary(rawInput);
      if (summary) summaries.set(id, summary);
      if (kind !== undefined && kind !== null) kinds.set(id, kind);
      if (Array.isArray(locations) && locations.length) places.set(id, locations);
      if (seen.has(id)) {
        if (typeof title === "string" && title) seen.set(id, title);
        return;
      }
      seen.set(id, typeof title === "string" && title ? title : "tool");
      act(kind, seen.get(id), id);
      flush();
      texting = false;
      // The thought before this tool stays the fallback once it settles, until agy's next thought.
      thoughtOver = true;
      reply.stepped(toolLine(kind, title), stepOf(id));
      shown = id;
    };
    /**
     * What the live step falls back to when no tool is its step (2026-12-10): agy sends its next task
     * list beside its next tool, so between tools — its thinking, over half a turn — a cleared step left
     * the band with only "thinking". The base is the plan's entry in progress (agy's `update_steps`, or an
     * ACP plan), kept until every entry is done, the answer's text starts (`say`), or the turn ends; with none,
     * the first sentence of agy's latest thought.
     */
    let base: { line: string; step: StepInfo } | undefined;
    /** agy's latest thought; a list or the answer's text drops it, and after a tool (`thoughtOver`) the next chunk starts a new one. */
    let thinking: string | undefined;
    let thoughtOver = false;
    /** The thought step the band shows now, so an unchanged sentence is not written again. */
    let thoughtShown: string | undefined;
    /**
     * agy's own words into the answer (its message text, a held notice, its plan shown as text). Text
     * that says something takes the live step away (`Reply.push`) and the fallback with it, base step and
     * thought: a tool settling after it must not bring an old step back (red-team round 1, 2026-12-10).
     */
    const say = (text: string): void => {
      if (text.trim()) {
        base = undefined;
        thinking = undefined;
        thoughtShown = undefined;
        texting = true;
      }
      reply.push(text);
    };
    const rest = (settledThought = true): void => {
      if (shown !== undefined) return;
      if (base) {
        thoughtShown = undefined;
        reply.live(base);
        return;
      }
      const sentence = thinking === undefined ? undefined : thoughtStep(thinking, settledThought);
      if (sentence === undefined) {
        if (settledThought) {
          thoughtShown = undefined;
          reply.endStep();
        }
        return;
      }
      // While the thought streams an unchanged sentence is not written again; after a tool it is.
      if (!settledThought && sentence === thoughtShown) return;
      thoughtShown = sentence;
      reply.live({ line: sentence, step: { kind: "thought", target: sentence } });
    };
    /** The plan's entry in progress as the base step, from its checklist lines (`☐`/`☑`) and that entry's place (-1: none open). */
    const baseFrom = (lines: readonly string[], live: number): void => {
      const entry = live >= 0 ? lines[live] : undefined;
      base = entry ? { line: entry, step: { kind: "plan", target: entry.replace(/^[☐☑]\s*/u, "") } } : undefined;
      thinking = undefined;
    };
    const failure = (update: { toolCallId: string }): void => {
      const error = failureText(update as { content?: unknown; rawOutput?: unknown });
      const title = seen.get(update.toolCallId)!;
      // The thinking block keeps the failure's line; the tool's step is over, and the base step stands.
      reply.stepped(failedLine(title, error), null);
      shown = undefined;
      rest();
    };
    // agy's plan, once its write went through, is answer text: its reply only links the file in agy's
    // own folder, which the person cannot open from Claude Code. The same text is not shown twice.
    // Where Claude Code can show it on its plan approval card, the plan waits for the prompt's end instead.
    const showPlan = (id: string): void => {
      const written = plans.get(id);
      if (!written) return;
      if (planCard()) {
        planned = written;
        return;
      }
      const plan = written.content;
      if (shownPlans.has(plan)) return;
      shownPlans.add(plan);
      flush();
      const gap = !reply.text ? "" : reply.text.endsWith("\n\n") ? "" : reply.text.endsWith("\n") ? "\n" : "\n\n";
      say(`${gap}${plan}\n\n`);
    };
    /** The plan as agy left it in its brain folder (it may have edited the file since), else as it wrote it. */
    const planText = (written: { file: string; content: string }): string => {
      const brain = path.resolve(this.brain) + path.sep;
      try {
        if (path.resolve(written.file).startsWith(brain)) {
          const now = fs.readFileSync(written.file, "utf8").trim();
          if (now) return now;
        }
      } catch { /* the file as written */ }
      return written.content;
    };
    // A tool that completes or fails while it is the live step ends it: the band must not keep showing a
    // finished command. It falls back to the base step (the plan's entry in progress, else agy's thought).
    const settled = (update: { toolCallId: string; status?: string | null }): void => {
      if (shown === update.toolCallId && (update.status === "completed" || update.status === "failed")) {
        shown = undefined;
        rest();
      }
    };
    /**
     * The images agy's answer linked, shown in the conversation as Claude's are: the app's SendUserFile,
     * a real call Claude Code runs and records (the phone draws it from the transcript). After the
     * answer, its last card; `over` is the turn's end once Claude Code ran it. Withdrawn (a new message,
     * a Stop, no result in time), the turn ends as it is: nothing of agy's is cancelled for it. The
     * images count as shown only once Claude Code's result says so (`results`). The person's message
     * Claude Code hands over beside the result is steered in (`reading` gives the card the prompt's
     * `steer`): agy's answer being over, that is a new prompt of the same turn, which the result's
     * response reads to its end (red-team round 2, 2026-12-11: the words were handed to agy and the
     * response ended at once, so agy's reply to them was never read, nor its prompt's hooks let go).
     */
    const imagesCard = (over: { kind: "done"; answer: PromptResponse }): Asked | undefined => {
      const host = imagesHost();
      if (!host) return undefined;
      reply.flush();
      const images = host.take();
      if (!images.files.length) return undefined;
      shown = undefined;
      reply.endStep();
      const call = sendFileCall(images.files);
      const before = launched;
      // Only files the app showed are "Sent" (`closingLine`): an error result shows nothing.
      let delivered = false;
      return {
        kind: "question", calls: [call], auto: true, images: true, respond: () => {}, ended: ended.promise,
        results: (results) => {
          const result = results.get(call.id);
          if (result && !result.isError) {
            delivered = true;
            images.shown();
          }
        },
        resume: (next, nextSignal) => {
          if (launched > before && !nextSignal.aborted) {
            // The answer's usage is the turn's with the steer's: the steer's end is read as the turn's.
            superseded = over.answer;
            return resume(next, nextSignal);
          }
          reply = next;
          signal = nextSignal;
          // The answer's text went out before its images: this response, the turn's last, names what they were.
          next.closing = delivered ? closingLine(images.files) : notSentLine(images.files);
          end();
          return Promise.resolve(nextSignal.aborted ? { kind: "cancelled", settled: true } : over);
        },
      };
    };
    /**
     * The images agy linked right here in its answer (an image run, `Reply.placing`), shown where they are
     * as Claude shows its own: this response ends on the app's SendUserFile with them, and the answer goes
     * on in the response to the card's result — the text after the links, the next images at their place
     * (owner, 2026-12-11). agy works on meanwhile; what it reports waits for that response, as for a task
     * card. The images count as shown only once Claude Code's result says so. A new message, a Stop or no
     * result in `taskCardMs` withdraws the card as the answer's last one is (`images`), its turn cancelled
     * and agy's session kept.
     */
    const placedCard = (): Asked => {
      const from = reply;
      const files = from.handOver();
      const shownNow = imagesHost()?.shownFor(files);
      // A notice agy may still be giving (`notice`) stays held: it is read after the card, in the next response.
      shown = undefined;
      reply.endStep();
      const call = sendFileCall(files);
      // Not shown until the app's result says so: a refused card's links are written back (red-team round 1, 2026-12-11).
      let refused = true;
      return {
        kind: "question", calls: [call], auto: true, images: true, inPlace: true, respond: () => {}, ended: ended.promise,
        results: (results) => {
          const result = results.get(call.id);
          if (result && !result.isError) {
            refused = false;
            shownNow?.();
          }
        },
        resume: (next, nextSignal) => {
          // The result's request may have switched to plan mode or stopped offering the tool: images already
          // taken then go out as links, never as another card (red-team round 1, 2026-12-11).
          const said = next.takeOver(from, { refused, placing: !!imagesHost() });
          // Should nothing follow them, this response (the turn's last) names the images shown (`closingLine`).
          if (!refused) next.closing = closingLine(files);
          if (said) {
            // The answer's text goes on in this response, as `say` would have it: no base step comes back over it.
            base = undefined;
            thinking = undefined;
          }
          const going = resume(next, nextSignal);
          // Mid-answer: a finished task list never cuts into these words (`taskCardDue("text")`).
          if (said) texting = true;
          return going;
        },
      };
    };
    // A card's result goes on reading, into the reply and signal of the request that brings it.
    const resume = (next: Reply, nextSignal: AbortSignal): Promise<TurnEnd> => {
      reply = next;
      signal = nextSignal;
      // A request that is still there may be held for "send now" again when it leaves; a withdrawal is not.
      mayHold = !nextSignal.aborted;
      // The card cleared the live step; the turn's base step stands again.
      thoughtShown = undefined;
      texting = false;
      // The app refused agy's list: the thinking block's checklist shows it instead (as where no task tool is offered).
      if (checklistOwed) {
        const owed = checklistOwed;
        checklistOwed = undefined;
        lastChecklist = owed.lines.join("\n");
        lastLive = owed.live;
        reply.checklist(owed.lines, owed.live);
      }
      if (base) rest();
      return reading();
    };
    /**
     * The task card due now, if any: the list changed since the last card, and (`final` aside) the last
     * card is `taskCardGapMs` old. At the start of the answer's text (`text`) only a finished list is due,
     * whatever the gap: it is the turn's last, and goes out before the words that close the turn rather
     * than after them. Undefined where the request offers no task tool.
     *
     * `before`: the event the card would go out ahead of needs a card of its own (`cardNeed`; or the plan
     * approval at the prompt's end). The app's task list is never sent ahead of that, nor of such an
     * event still queued unread: should its result not come, the card behind it would never reach the
     * app (red-team round 2, 2026-12-10). The list goes out at the first boundary after it instead.
     * Claude Code's own task cards are answered at once or the turn is withdrawn, and keep their place.
     */
    const taskCardDue = (when: "boundary" | "text" | "final", before?: "card"): Asked | undefined => {
      const host = steps ? taskCard() : undefined;
      if (!host || !steps) return undefined;
      if (host.tools === "plan" && (before || events.has((event) => !!cardNeed(event)))) return undefined;
      const final = when === "final";
      const finished = steps.every((step) => taskStatus(step.status) === "completed");
      if (when === "text" && (host.tools !== "plan" || !finished)) return undefined;
      // A TaskCreate / TaskUpdate call Claude Code refused is not sent again until agy's list changes
      // (no card loop on a tool that keeps refusing); the list's other calls still go out. The book holds
      // only what went through, so a change of the list sends everything still owed.
      const key = listKey(steps);
      const held = refused?.key === key ? refused.calls : undefined;
      const owed = host.tools === "tasks" ? taskCalls(steps, host.book).filter((call) => !held?.has(callKey(call))) : [];
      // The desktop app's list is judged by what its card would show (a long list's window and intro),
      // against the list the app last took; one it refused is not sent again until agy's list changes. A
      // finished list goes out too: the app's own check-off at the turn's end reaches only the desktop's
      // card, and the phone's list would stay in progress (red-team round 1, 2026-12-10).
      const plan = host.tools === "plan" ? planListCall(steps, host.shown ? "continuation" : "first_task") : undefined;
      const planKey = plan ? planListKey(plan) : undefined;
      const changed = host.tools === "tasks" ? owed.length > 0 : host.tools === "plan" ? !!planKey && planKey !== planTaken && planKey !== planRefused : key !== cardedKey;
      if (!changed) return undefined;
      if (final ? finalCards >= 3 : when === "boundary" && Date.now() - cardedAt < this.timings.taskCardGapMs) return undefined;
      const calls = host.tools === "todo" ? [todoCall(steps)] : plan ? [plan] : owed;
      cardedKey = key;
      cardedAt = Date.now();
      if (final) finalCards++;
      flush();
      shown = undefined;
      reply.endStep();
      const checklist = plan ? stepsChecklist(steps) : undefined;
      return {
        kind: "question", calls, auto: true, respond: () => {}, ended: ended.promise, resume,
        ...(host.tools === "tasks" ? {
          results: (results: ReadonlyMap<string, QuestionReply>) => {
            const failed = new Set(refused?.key === key ? refused.calls : []);
            noteResults(calls, results, host.book, failed);
            refused = failed.size ? { key, calls: failed } : undefined;
          },
        } : plan ? {
          listOnly: true as const,
          stuck: () => Promise.race([
            ended.promise.then(() => "over" as const),
            events.queued((event) => !!cardNeed(event)).then((event) => cardNeed(event)!),
          ]),
          // Taken once by the app, the conversation's later lists are `continuation`. Refused (or never
          // answered), the list is the thinking block's checklist for this update, it is not sent again
          // until agy's list changes, and the next is still `first_task`.
          results: (results: ReadonlyMap<string, QuestionReply>) => {
            const result = results.get(plan.id);
            if (result && !result.isError) {
              planTaken = planKey;
              planRefused = undefined;
              checklistOwed = undefined;
              host.taken();
              return;
            }
            planRefused = planKey;
            if (checklist) checklistOwed = checklist;
            this.log.info(`agy ${this.name}: the app ${result ? "refused" : "gave no result for"} agy's task list (${PLAN_TOOL}); it is shown as a checklist, and goes out again when the list changes`);
          },
        } : {}),
      };
    };
    /**
     * A tool update that renders nothing, judged as its reading below would handle it: a call already
     * shown going on, or finishing with no line of its own (no new failure, no command output or diff
     * owed, no plan). It is no cut: an image line waiting for its words, or an open run, stays open
     * (red-team round 2, 2026-12-11: a read's completion settled `See [chart A](…)` + a line break +
     * `![chart B](…)` before ` for comparison.` came, sending the card mid-sentence). In doubt, a cut.
     */
    const quiet = (update: SessionNotification["update"]): boolean => {
      if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return false;
      const id = update.toolCallId;
      if (!seen.has(id) || stepCalls.has(id) || agySteps(update as { title?: unknown; rawInput?: unknown; name?: unknown })) return false;
      if (update.status === "failed" && !failed.has(id)) return false;
      if (update.status === "completed" && (plans.has(id) || userFacingPlanFile(update.rawInput))) return false;
      const kind = known.get(id)?.kind;
      if ((update.status === "completed" || update.status === "failed") && (kind === "execute" || kind === "edit") && !detailed.has(id)) return false;
      return true;
    };
    // The reading of agy's reports, until the prompt ends or agy asks a question the card shows, or its
    // task list goes out as a task card.
    const read = async (): Promise<TurnEnd> => {
      for (;;) {
        // Images agy linked, with text (or the next images) after them: their card goes out now. Not once
        // the turn is being let go (a switch to plan mode that failed resumes the card with an aborted
        // signal): the run's links then stay text and agy's prompt settles below, its session kept
        // (red-team round 2, 2026-12-11: the card went out, and agy was killed unsettled).
        if (reply.placeReady && !signal.aborted) return placedCard();
        const event = await events.next(this.timings.watchdogMs, signal);
        // An open image run is cut by anything but agy's text (a tool, a thought, a card, the prompt's
        // end): the card goes out first, and that is read after it, in the next response. A text chunk may
        // still add an adjacent image to the run. Updates that render nothing leave it open (`quiet`).
        // A retry of held words (`retryHeld`) puts nothing in the response: it cuts nothing either.
        const cut = typeof event === "object" && !("retryHeld" in event) && !("update" in event && (event.update.sessionUpdate === "agent_message_chunk" || !RUN_CUTS.has(event.update.sessionUpdate) || quiet(event.update)));
        // The prompt's end settles a link the rewriter still holds (a bare file:// URL ending the answer):
        // an image there is placed, and its card goes out, before the end is read (red-team round 1,
        // 2026-12-11: settled only after, it was held from the end's card and written back as text after
        // the history digest was saved). A held warning line that is not agy's give-up (which fails the
        // turn below) is said first, as the end's reading would say it: an image it links is placed now
        // too (red-team round 2, 2026-12-11: `⚠ Preview: file://…png` ending the answer was claimed by
        // the end card's settling, after this check, and went out as a link with no card).
        if (cut && "answer" in event && event.gen === gen) {
          if (notice !== undefined && !(AGY_NOTICE.test(notice) && (!reply.text || acted))) flush();
          if (notice === undefined) reply.flush();
        }
        // The paragraph ends there too: images inside its running text go out now, in one card.
        if (cut) reply.endParagraph();
        if (reply.placing && cut) {
          events.unshift(event);
          return placedCard();
        }
        // A turn cut, or silent past the watchdog: an open run cannot go out as a card; its links stay text.
        if (typeof event !== "object") reply.dissolve((file) => imagesHost()?.unplace(file));
        // While a delegate call of agy's is open (its short wait for a quick report), agy is legitimately
        // waiting on its MCP response; keep waiting instead of tripping the silence watchdog. A worker
        // running on in the background holds nothing open (2026-12-11).
        if (event === "timeout" && session.workerMcp?.hasInflight()) continue;
        // Nor while a command agy waits on still runs (`liveRuns`): agy is working, not silent. Claude Code's
        // connection is kept (the stream's pings), and each watchdog window says so in the thinking block, as a
        // running Bash shows Claude working; the live step stays the command. Bounded (`backgroundMs`).
        if (event === "timeout") {
          const run = liveRun();
          if (run) {
            const minutes = Math.max(1, Math.round((Date.now() - run.since) / 60_000));
            reply.detail([`⏳ still running (${minutes} min): ${String(run.title).replace(/\s+/g, " ").slice(0, 200)}`]);
            continue;
          }
        }
        // The client left while the person had a message queued: it may be Claude Code's "send now",
        // which resends this request with the message joined on. agy works on meanwhile, briefly; the
        // person's Stop (the mod's word) or the wait's end cancels it as before.
        const hold = event === "aborted" && mayHold ? steering?.hold() : undefined;
        if (hold) {
          mayHold = false;
          flush();
          shown = undefined;
          return { kind: "question", calls: [], auto: true, held: hold, respond: () => {}, ended: ended.promise, resume, steer };
        }
        if (event === "aborted" || event === "timeout") {
          // Silent past the watchdog, agy may have finished all the same: its transcript holds the answer
          // while the prompt's end never came (2026-12-09: the answer recorded at 18:28, the turn failed as
          // silent at 18:38). The answer's unsent part goes out and the turn ends normally; agy's prompt is
          // cancelled below as for any silent turn.
          const late = event === "timeout" && session.sessionId ? finishedAnswer(this.brain, session.sessionId, launchedMark) : undefined;
          if (late !== undefined) {
            flush();
            // Compared as agy wrote both: what went out had its links rewritten, the transcript's answer has not.
            const rest = unstreamed(reply.rawText, late);
            this.log.warn(`agy ${this.name}: agy silent ${Math.round(this.timings.watchdogMs / 1000)}s, but its transcript holds its finished answer (${rest.length} of ${late.trim().length} chars not yet sent); the turn ends with it`);
            // Its images go at its end, as one card (`imagesCard`), not in place.
            reply.stopPlacing();
            // A whole answer after other text of the turn starts on a paragraph of its own.
            if (rest) say(rest === late.trim() && reply.text.trim() ? `\n\n${rest}` : rest);
          }
          // A client that left, not held for "send now" (or a held turn let go): its delegated workers stop
          // now, as agy is cancelled (a disconnect that may be "send now" left them running).
          if (event === "aborted") steering?.released(signal.reason);
          // Cancel, then give the prompt `settleMs` to end (`cancelled`, or a normal end) before the
          // process is killed. A watchdog stop fails the turn; a client that left gets nothing.
          session.cancel();
          const deadline = Date.now() + this.timings.settleMs;
          let settled = false;
          for (;;) {
            const left = deadline - Date.now();
            if (left <= 0) break;
            const next = await events.next(left, new AbortController().signal);
            if (next === "timeout" || next === "aborted") break;
            // A question asked while the turn is being cancelled is cancelled with it; a permission denied;
            // an app call refused.
            if ("question" in next) next.respond({ action: "cancel" });
            if ("relay" in next) next.relay.withdraw();
            if ("launch" in next) next.launch.withdraw();
            if ("permission" in next && next.decision === "ask") next.respond("deny");
            // A tool agy starts meanwhile, or one already allowed, counts as the main loop counts it (`sighted`,
            // the allow below): a watchdog failure after it may have changed something and is never retried
            // (red-team round 2, 2026-12-11: the drain ignored them, and Claude Code's retry repeated an edit).
            if ("permission" in next && next.decision === "allow") act(next.permission.toolCall?.kind ?? kinds.get(next.permission.toolCall?.toolCallId ?? ""));
            // Call ids and kinds are recorded as the main loop records them (`stepCalls`, `kinds`): agy's task list
            // call is no tool, and its later completion, which names neither tool nor list, is not an unknown one
            // (red-team round 3, 2026-12-11: a list call in the drain made its completion count as a change).
            if ("update" in next && (next.update.sessionUpdate === "tool_call" || next.update.sessionUpdate === "tool_call_update")) {
              const id = next.update.toolCallId;
              if (agySteps(next.update as { title?: unknown; rawInput?: unknown; name?: unknown }) || stepCalls.has(id)) stepCalls.add(id);
              else {
                if (next.update.kind !== undefined && next.update.kind !== null) kinds.set(id, next.update.kind);
                if (!seen.has(id)) {
                  seen.set(id, typeof next.update.title === "string" && next.update.title ? next.update.title : "tool");
                  act(kinds.get(id), seen.get(id));
                }
              }
            }
            // Settled once every prompt of the turn has ended (a steer's and the one it followed).
            if (("answer" in next || "error" in next) && next.rest === 0) {
              settled = true;
              break;
            }
          }
          if (event === "aborted") return { kind: "cancelled", settled };
          if (!settled) session.kill();
          if (late !== undefined) {
            // Its images are shown as at a normal end.
            const over = { kind: "done" as const, answer: { stopReason: "end_turn" as const } };
            return imagesCard(over) ?? over;
          }
          return { kind: "failed", error: new AgyStalled("agy silent") };
        }
        if ("workers" in event) {
          // A worker ended while agy works on without waiting for it: its report goes into agy's running
          // prompt as a steer, in the router's words (`workerNotice`), as Claude hears of a background
          // agent's end mid-turn. Once agy's prompt is over it waits for the mod's notification turn.
          const feed = steering?.workers;
          const due = running.size ? feed?.due(steeredWorkers) : undefined;
          if (!feed || !due) continue;
          for (const id of due.jobs) steeredWorkers.add(id);
          this.log.info(`agy ${this.name}: ${due.jobs.length} worker report(s) go to agy's running prompt`);
          steer([{ type: "text", text: due.text }], () => feed.delivered(due.jobs));
          continue;
        }
        if ("retryHeld" in event) {
          // Held words agy refused (above): steered again while a prompt still runs. Gone already (a later steer
          // carried them) or no prompt left (its end prompts them), there is nothing to do here.
          if (!heldSteers.length || !running.size) continue;
          this.log.info(`agy ${this.name}: the words agy refused mid-turn go to its running prompt again`);
          steer([]);
          continue;
        }
        if ("steer" in event) {
          // The person sent a message mid-turn: the response ends on a steer point (the mod's do-nothing
          // tool), whose result brings it. Not for a message a steer already handed agy (its signal is
          // covered), nor once agy's prompt is over (its end is read next; Claude Code then sends the
          // message as a turn of its own).
          if (!steering || event.steer <= steering.covered() || !running.size) continue;
          flush();
          shown = undefined;
          reply.endStep();
          return { kind: "question", calls: [{ id: steerToolId(), name: STEER_TOOL, input: {} }], auto: true, steerPoint: true, respond: () => {}, ended: ended.promise, resume, steer };
        }
        if ("error" in event) {
          // agy refused a steer while another prompt of the turn ran, whichever prompt is the newest now:
          // the words are held, in order, and go with the next steer or when the turn's prompt ends. A
          // refusal is a failure while the prompt before it still ran (agy taking it ends that one at
          // once), or agy's busy answer: a steer agy took, failing while a later steer runs, may have run
          // and is never sent again (red-team round 3, 2026-12-10).
          const refused = steers.get(event.gen);
          if (refused && event.rest > 0 && (event.older || busyRefusal(event.error))) {
            heldSteers.push({ gen: event.gen, blocks: refused.blocks, ...(refused.have ? { have: refused.have } : {}) });
            if (event.gen === gen) gen = newestLive();
            // agy refuses while its running prompt has an answer it has not read yet (a notification steered the
            // moment the person's answer was written: 2026-12-15 13:40:31). Held only for the next steer or the
            // prompt's end, the words waited minutes, and were never told when that turn was cut (the watchdog,
            // 13:52:52). They are tried again as soon as agy next speaks for the session: it has read the answer
            // by then. A message agy sends while still blocked on the person is a card's, read after its answer.
            const retry = heldRetries < HELD_RETRY_MAX;
            if (retry) {
              heldRetries++;
              void session.nextMessage().then((heard) => { if (heard) events.push({ retryHeld: true }); });
            }
            this.log.warn(`agy ${this.name}: agy refused a second prompt while its turn runs (${detailOf(event.error)}); the person's words go to agy ${retry ? "once agy next speaks, " : ""}with the next steer or when that prompt ends`);
            continue;
          }
          // Refused with nothing running any more (the prompt it followed ended meanwhile): prompted again
          // now, once, rather than failing the turn and losing the words. Only agy's busy answer is such a
          // refusal: any other error came after agy took the steer (the prompt it followed ended at once,
          // as a taken steer ends it) and may have run it, so it is the turn's failure and is never sent
          // again (red-team round 3, 2026-12-10: an internal error after agy ran a steer resent it).
          if (refused && !refused.again && event.gen === gen && !running.size && busyRefusal(event.error)) {
            this.log.warn(`agy ${this.name}: agy refused a steer as its other prompt ended (${detailOf(event.error)}); the person's words are prompted again`);
            heldSteers.push({ gen: event.gen, blocks: refused.blocks, ...(refused.have ? { have: refused.have } : {}) });
            steer([], undefined, true);
            continue;
          }
          // An earlier prompt's failure, once a steer followed it, is not the turn's.
          if (event.gen !== gen) {
            this.log.warn(`agy ${this.name}: an earlier prompt of the turn failed after a steer followed it (${detailOf(event.error)})`);
            continue;
          }
          // Held text that is not agy's notice is part of what agy said: it goes out before the error
          // once the stream is open. Into an unopened one it would open it, and the turn, nothing
          // written yet, would lose its fallback.
          if (notice !== undefined && !AGY_NOTICE.test(notice) && reply.committed) flush();
          return { kind: "failed", error: event.error };
        }
        if ("answer" in event) {
          // A prompt a steer followed ends at once: only its usage counts.
          if (event.gen !== gen) {
            superseded = superseded ? addAnswers(superseded, event.answer) : event.answer;
            continue;
          }
          const finished = superseded ? addAnswers(superseded, event.answer) : event.answer;
          const stop = event.answer.stopReason;
          if (notice !== undefined && AGY_NOTICE.test(notice) && (!reply.text || acted)) return { kind: "failed", error: new AgyGaveUp(notice) };
          flush();
          if (stop === "refusal") return { kind: "failed", error: new AgyStopped("Antigravity declined this prompt.") };
          if (stop === "cancelled") return { kind: "failed", error: new AgyStopped("Antigravity cancelled the turn.") };
          // The list as agy left it goes out before the turn ends; the end is read again after it. Not the
          // app's list ahead of agy's plan approval: the prompt that follows the verdict sends its own.
          const card = taskCardDue("final", planned && planCard() ? "card" : undefined);
          if (card) {
            events.unshift(event);
            return card;
          }
          // A note the person wrote on a permission card reaches agy now, in the router's words, and the
          // turn goes on in the same reply; the turn's usage is both prompts'.
          // So do the person's words agy refused to take mid-turn (`heldSteers`).
          if (notes.length || heldSteers.length) {
            const told = notes.length ? permissionNotes(notes.splice(0)) : "";
            const held = takeHeld();
            const next: ContentBlock[] = [...(told ? [{ type: "text" as const, text: told }] : []), ...held.blocks];
            const first = finished;
            end();
            // Every prompt of the turn is over: agy's next message is about this one, which carries the held
            // steers, unless that prompt fails first (then a later turn's message is not this one's).
            let failedNext = false;
            if (held.haves.length) void session.nextMessage().then((heard) => { if (heard && !failedNext) for (const have of held.haves) have(); });
            const after = await this.prompt(session, next, reply, signal, decidePermission, onAct, onDelivered, canAsk, taskCard, planCard, relayHost, steerHost, imagesHost);
            if (after.kind === "failed") failedNext = true;
            return after.kind === "done" ? { kind: "done", answer: addAnswers(first, after.answer) } : after;
          }
          // agy's plan step ends with its plan written and its prompt over (measured, agy 1.5.27): the plan
          // goes out as Claude Code's approval card, and the person's verdict decides the next prompt.
          // ExitPlanMode shows Claude Code's plan file, so the card is two steps: Claude Code writes agy's
          // plan into that file (run at once, as a task card), and only once that Write succeeded does
          // ExitPlanMode go out. A Write that failed would leave an older plan in the file for the person
          // to approve as agy's: the plan is shown as text instead and the turn ends.
          const host = planned ? planCard() : undefined;
          if (host && planned) {
            const text = planText(planned);
            planned = undefined;
            const write = planWriteCall(host.file, text);
            const answer = finished;
            let saved = false;
            shown = undefined;
            reply.endStep();
            return {
              kind: "question", calls: [write], auto: true, saving: true, respond: () => {}, ended: ended.promise,
              results: (results) => {
                const result = results.get(write.id);
                saved = !!result && !result.isError;
              },
              resume: async (next, nextSignal) => {
                reply = next;
                signal = nextSignal;
                if (nextSignal.aborted) {
                  end();
                  return { kind: "cancelled", settled: true };
                }
                if (!saved) {
                  end();
                  this.log.warn(`agy ${this.name}: Claude Code did not save agy's plan into its plan file; the plan is shown as text, not on the approval card`);
                  const gap = !next.text ? "" : next.text.endsWith("\n\n") ? "" : next.text.endsWith("\n") ? "\n" : "\n\n";
                  next.push(`${gap}${PLAN_NOT_SAVED}\n\n${text}\n`);
                  return { kind: "done", answer };
                }
                const exit = planExitCall();
                let verdict: PlanVerdict = { kind: "rejected" };
                return {
                  kind: "question", calls: [exit], plan: { text, answer }, respond: () => {}, ended: ended.promise,
                  results: (results) => { verdict = planVerdict(results.get(exit.id), text); },
                  resume: async (after, afterSignal) => {
                    end();
                    if (afterSignal.aborted) return { kind: "cancelled", settled: true };
                    const again = (words: string): Promise<TurnEnd> =>
                      this.prompt(session, [{ type: "text", text: words }], after, afterSignal, decidePermission, onAct, onDelivered, canAsk, taskCard, planCard, relayHost, steerHost, imagesHost);
                    if (verdict.kind === "approved") {
                      await host.approve(afterSignal);
                      return again(approvedPrompt(verdict.edited));
                    }
                    if (verdict.feedback) return again(revisePrompt(verdict.feedback));
                    // Refused with nothing to say: the turn ends here, agy not prompted, with no closing line (`closingLine`):
                    // the person stopped it, as Claude Code stops a Claude turn whose plan was refused.
                    after.closing = "";
                    return { kind: "done", answer: { stopReason: "end_turn" } };
                  },
                };
              },
            };
          }
          const over = { kind: "done" as const, answer: finished };
          return imagesCard(over) ?? over;
        }
        // A boundary of agy's output: a task list change that waited goes out before it.
        if ("permission" in event || "question" in event || "relay" in event || "launch" in event || (event.update.sessionUpdate === "tool_call" && !seen.has(event.update.toolCallId) && !agySteps(event.update as { title?: unknown; rawInput?: unknown; name?: unknown }))) {
          const card = taskCardDue("boundary", cardNeed(event) ? "card" : undefined);
          if (card) {
            events.unshift(event);
            return card;
          }
        }
        if ("permission" in event) {
          const title = event.permission.toolCall?.title ?? seen.get(event.permission.toolCall?.toolCallId ?? "") ?? "an action";
          flush();
          if (event.decision === "ask") {
            // Claude Code's own card asks the person; their choice goes back as agy's option.
            const request = event.permission;
            const respondTo = event.respond;
            const card = event.card;
            const subject = permissionSubject(request);
            const id = request.toolCall?.toolCallId;
            shown = undefined;
            reply.endStep();
            // What the question cannot hold verbatim (a long or multi-line command, a change) is shown in
            // full right above the card: the person allows exactly what they see. The card's `preview`
            // shows it too where it renders one, but the app's and the phone's cards may not.
            if (card.detail) {
              const gap = !reply.text ? "" : reply.text.endsWith("\n\n") ? "" : reply.text.endsWith("\n") ? "\n" : "\n\n";
              reply.push(`${gap}${card.detail}\n\n`);
            }
            let line: string | undefined;
            let allowed = false;
            return {
              kind: "question", calls: [{ id: questionToolId(), name: ASK_TOOL, input: { questions: card.mapping.questions } }], mapping: card.mapping, permission: subject, ended: ended.promise,
              respond: (answer) => {
                const choice = permissionChoice(answer, card.deny);
                allowed = !!request.options.find((option) => option.optionId === choice.optionId)?.kind.startsWith("allow");
                if (allowed) act(request.toolCall?.kind ?? (id ? kinds.get(id) : undefined), undefined, id);
                else refusedTool(id, title);
                line = `${allowed ? "✓ allowed" : "✗ denied"}: ${subject.slice(0, 200)}`;
                if (choice.note) notes.push({ subject, note: choice.note, allowed });
                // A withdrawn card (`cancel`: the router stopping, a new message, the deadline) denies too, but nobody
                // chose it: the log says so (2026-12-15 14:28:52 and 14:32:57, drains logged as "the person denied").
                if (answer.action === "cancel") this.log.info(`agy ${this.name}: ${title} denied: the permission card was withdrawn without the person's answer`);
                else this.log.info(`agy ${this.name}: the person ${allowed ? "allowed" : "denied"} ${title}${choice.note ? " with a note" : ""}`);
                respondTo({ optionId: choice.optionId });
              },
              resume: (next, nextSignal) => {
                reply = next;
                signal = nextSignal;
                mayHold = !nextSignal.aborted;
                texting = false;
                // The tool runs now: its own step stands.
                if (line) reply.stepped(line, allowed && id && seen.has(id) ? stepOf(id) : null);
                shown = allowed ? id : undefined;
                return reading();
              },
            };
          }
          if (event.decision === "allow") {
            act(event.permission.toolCall?.kind ?? kinds.get(event.permission.toolCall?.toolCallId ?? ""), undefined, event.permission.toolCall?.toolCallId);
            this.log.info(`agy ${this.name}: allowed ${title}`);
            // The tool runs now: its own step stands (the permission line itself is not a step).
            const id = event.permission.toolCall?.toolCallId;
            reply.stepped(`✓ allowed: ${String(title).replace(/\s+/g, " ").slice(0, 200)}`, id && seen.has(id) ? stepOf(id) : null);
            shown = id;
          } else if (event.unshown) {
            this.log.info(`agy ${this.name}: denied ${title}: too large to show the person in full (over ${PERMISSION_SHOW_MAX} characters)`);
            refusedTool(event.permission.toolCall?.toolCallId, title);
            reply.stepped(`✗ denied: ${String(title).replace(/\s+/g, " ").slice(0, 200)} (too large to show in full for approval)`, null);
            shown = undefined;
          } else {
            this.log.info(`agy ${this.name}: denied ${title} (${session.currentMode} mode)`);
            refusedTool(event.permission.toolCall?.toolCallId, title);
            reply.stepped(`✗ denied: ${String(title).replace(/\s+/g, " ").slice(0, 200)}`, null);
            shown = undefined;
          }
          continue;
        }
        if ("relay" in event) {
          flush();
          const call = event.relay;
          // The card needs a turn that can wait for its result: a main session's (the only one agy's
          // app tools are offered to). Otherwise the call is refused and agy goes on.
          if (!relayHost(call)) {
            call.withdraw("The app's tools are not available in this turn.");
            continue;
          }
          shown = undefined;
          reply.endStep();
          reply.stepped(`↗ ${call.tool} (Claude app)`, null);
          return {
            kind: "question", calls: [{ id: call.id, name: call.real, input: call.input }], relay: { tool: call.tool, real: call.real }, taken: call.taken, ended: ended.promise,
            respond: (answer) => { if (answer.action === "cancel") call.withdraw(); },
            results: (results) => call.result(results.get(call.id)),
            resume,
          };
        }
        if ("launch" in event) {
          // agy's workers start as Claude Code's own background agents: this response ends on their `Agent`
          // calls (one per job), Claude Code starts them at once, and the answer goes on in the response to
          // their results, which answer agy's waiting delegate call (`LaunchRequest.result`). Withdrawn (a
          // Stop, a new message, no result in time), agy's call is told so and its turn settles.
          const launch = event.launch;
          // The request this response answers may no longer carry them (plan mode since, no `Agent`): declined,
          // agy's delegate call goes through the mod, and the answer reads on.
          if (!launch.prepare()) {
            this.log.info(`agy ${this.name}: agy's ${launch.calls.length} worker(s) can no longer go out as Agent calls in this request (plan mode, missing Agent tool or unavailable type); they start through the mod`);
            launch.decline();
            continue;
          }
          this.log.info(`agy ${this.name}: agy delegated ${launch.calls.length} worker(s); they start as Claude Code's own background agents (${launch.calls.map((call) => `${call.jobId} ${String(call.input.subagent_type)}`).join(", ")})`);
          flush();
          shown = undefined;
          reply.endStep();
          return {
            kind: "question", calls: launch.calls.map((call) => ({ id: call.id, name: AGENT_TOOL, input: call.input })), auto: true, launch: true, ended: ended.promise,
            respond: (answer) => { if (answer.action === "cancel") launch.withdraw(); },
            results: (results) => launch.result(results),
            resume,
          };
        }
        if ("question" in event) {
          flush();
          const host = canAsk();
          const mapping = host ? mapElicitation(event.question, host.textQuestions) : undefined;
          if (mapping && !("unfit" in mapping)) {
            shown = undefined;
            reply.endStep();
            const respond = event.respond;
            return {
              kind: "question", calls: [{ id: questionToolId(), name: ASK_TOOL, input: { questions: mapping.questions } }],
              mapping, respond, ended: ended.promise, resume,
            };
          }
          // No card here (a worker, a request without AskUserQuestion, a question the card cannot
          // hold): the question is shown as text and agy is told it was declined, so its turn goes on.
          this.log.info(`agy ${this.name}: agy asked a question shown as text (${mapping ? mapping.unfit : "no question card on this request"}); declined`);
          const gap = !reply.text ? "" : reply.text.endsWith("\n\n") ? "" : reply.text.endsWith("\n") ? "\n" : "\n\n";
          reply.push(`${gap}${questionText(event.question)}\n\n`);
          event.respond({ action: "decline" });
          continue;
        }
        const update = event.update;
        switch (update.sessionUpdate) {
          case "agent_message_chunk": {
            if (update.content.type !== "text") break;
            const text = update.content.text;
            if (notice !== undefined && mayBeNotice(notice + text)) {
              notice += text;
              break;
            }
            // agy's finished list, not yet on the app's card, goes out before the words that start here:
            // the card then never follows the turn's closing words.
            if (!texting && !mayBeNotice(text)) {
              const card = taskCardDue("text");
              if (card) {
                events.unshift(event);
                return card;
              }
            }
            // What was held is not the notice: it is part of the reply. The new chunk is judged on its
            // own, since it may be the notice itself (a warning line, then agy giving up).
            flush();
            if ((!reply.text || acted) && text && mayBeNotice(text)) notice = text;
            // The answer's text takes the live step away (the app shows that text), base step included.
            else if (text) say(text);
            break;
          }
          case "tool_call":
          case "tool_call_update": {
            // agy's task list is a checklist like an ACP plan, not a tool line; it changes nothing, so
            // it does not count as agy acting. Its later updates (completion) add nothing.
            const listed = agySteps(update as { title?: unknown; rawInput?: unknown; name?: unknown });
            if (listed || stepCalls.has(update.toolCallId)) {
              stepCalls.add(update.toolCallId);
              // Where the request offers a task tool, the list is Claude Code's task card instead.
              const list = listed ? stepsChecklist(listed) : undefined;
              if (list) baseFrom(list.lines, list.live);
              if (listed && taskCard()) {
                steps = listed;
                // agy's list call is a boundary of its output: text after it starts anew.
                texting = false;
                const card = taskCardDue("boundary");
                if (card) return card;
                // The card is the list; the band follows its entry in progress unless a tool is the step.
                rest();
                break;
              }
              if (list && list.lines.join("\n") !== lastChecklist) {
                lastChecklist = list.lines.join("\n");
                lastLive = list.live;
                flush();
                reply.checklist(list.lines, list.live);
                shown = undefined;
              } else if (list && list.live !== lastLive) {
                // Same boxes, another entry in progress (in_progress and pending both read "☐").
                lastLive = list.live;
                reply.checklistLive(list.lines, list.live);
                shown = undefined;
              }
              break;
            }
            sighted(update.toolCallId, update.kind, update.title, update.rawInput, update.locations);
            // agy's own subagent got past the guard (none written, or an agy that names it otherwise):
            // it runs on a model of agy's choosing, outside the person's worker rules. Said, never hidden.
            if (update.status === "completed" && (update as { name?: unknown }).name === NATIVE_SUBAGENT_TOOL && !nativeSeen.has(update.toolCallId)) {
              nativeSeen.add(update.toolCallId);
              const role = (update.rawInput as { Role?: unknown } | undefined)?.Role;
              const named = typeof role === "string" ? ` (${role.slice(0, 80)})` : "";
              // Allowed (the provider's `nativeSubagents`): the mod's agents panel lists it from agy's brain folder.
              const parent = session.sessionId;
              if (session.nativeSubagents && parent && session.owner && this.workers) {
                this.workers.native.note(session.owner, parent, this.name, this.brain);
                void session.exit.then(() => this.workers?.native.ended(parent));
                this.log.info(`agy ${this.name}: agy started a subagent of its own${named}; listed in the agents panel`);
              } else this.log.warn(`agy ${this.name}: agy started a subagent of its own${named}; it runs outside the worker rules and the Agents list`);
            }
            const plan = userFacingPlanFile(update.rawInput);
            if (plan) plans.set(update.toolCallId, plan);
            if (update.status === "failed" && !failed.has(update.toolCallId)) {
              failed.add(update.toolCallId);
              failure(update);
            }
            // A command agy leaves running past the turn (a dev server) goes with its process: the pool
            // keeps that process past the idle window (`backgroundUntil`).
            if (known.get(update.toolCallId)?.kind === "execute") {
              const input = known.get(update.toolCallId)?.rawInput as { WaitMsBeforeAsync?: unknown } | undefined;
              if (leavesBackground(input, update)) background = true;
              if (update.status === "completed" || update.status === "failed") pendingAsync.delete(update.toolCallId);
              else if (typeof input?.WaitMsBeforeAsync === "number") pendingAsync.add(update.toolCallId);
              noteRun(update.toolCallId, input as Record<string, unknown> | undefined, update);
            }
            // A command that finished: its exit code and last output lines go into the thinking block
            // (never the live step), once.
            if ((update.status === "completed" || update.status === "failed") && known.get(update.toolCallId)?.kind === "execute" && !detailed.has(update.toolCallId)) {
              const lines = commandDetail(seen.get(update.toolCallId), update.rawOutput);
              if (lines.length) {
                detailed.add(update.toolCallId);
                reply.detail(lines);
              }
            }
            // An edit that went through: its diff goes into the thinking block, once (agy writes files
            // itself; advertising the client `fs` capability does not route its writes here, measured 2026-12-11).
            if (update.status === "completed" && known.get(update.toolCallId)?.kind === "edit" && !plans.has(update.toolCallId) && !detailed.has(update.toolCallId)) {
              const lines = editDetail(update.content);
              if (lines.length) {
                detailed.add(update.toolCallId);
                reply.detail(lines);
              }
            }
            if (update.status === "completed") showPlan(update.toolCallId);
            settled(update);
            break;
          }
          case "plan": {
            const lines = planLines(update.entries);
            if (lines.length) {
              flush();
              const open = stepLine(["Plan:", ...lines]);
              baseFrom(lines, open?.startsWith("☐") ? lines.indexOf(open) : -1);
              reply.line("Plan:", ...lines);
              shown = undefined;
            }
            break;
          }
          case "agent_thought_chunk":
            // agy's reasoning streams into the thinking block, so the app's indicator moves as agy thinks.
            // It is not the answer: it neither holds nor releases a notice, and `reply.text` ignores it.
            if (update.content.type === "text") {
              reply.thought(update.content.text);
              // With no plan and no tool as the step, the band shows the thought's first sentence once it ended.
              thinking = (thoughtOver ? "" : thinking ?? "") + update.content.text;
              thoughtOver = false;
              if (!base) rest(false);
            }
            break;
          default:
            // Usage, commands, config and mode updates are not part of the answer.
            break;
        }
      }
    };
    // The prompt's end, not a question's pause, lets go of the session's hooks.
    const end = (): void => {
      session.hooks = undefined;
      unlisten?.();
      unlistenWorkers?.();
      // Commands still running in the background keep this process (bounded) after the turn.
      if (background || pendingAsync.size) {
        session.backgroundUntil = Math.max(session.backgroundUntil, Date.now() + this.timings.backgroundMs);
        this.log.info(`agy ${this.name}: commands left running in the background; the session is kept up to ${Math.round(this.timings.backgroundMs / 60_000)} min while idle`);
      }
    };
    const reading = async (): Promise<TurnEnd> => {
      let outcome: TurnEnd;
      try {
        outcome = await read();
      } catch (error) {
        end();
        throw error;
      }
      if (outcome.kind !== "question") end();
      // The person's words Claude Code hands over beside a card's result go to agy's running prompt too
      // (not beside the plan's cards: agy's prompt is over then, and they withdraw the card).
      else if (!outcome.plan && !outcome.saving && steering) {
        outcome.steer ??= steer;
        // The request that answers this card carries the messages queued until now.
        issued = steering.count();
      }
      return outcome;
    };
    return reading();
  }
}
