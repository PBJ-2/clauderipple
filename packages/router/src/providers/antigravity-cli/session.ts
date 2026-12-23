// One `agy acp` process holding one Antigravity agent session (ARCHITECTURE §4d-iii).
//
// The agent runs unmodified: plain `agy acp` (plus the router's guard folder and its folder of links
// to the person's Claude skills with `--add-dir`, guard.ts and skills.ts), no custom agent file, no `--agent`, no `--sandbox`, and
// nothing ever set in a system position (`_meta…systemPrompt`). Only user-position prompts go in.
// The process runs in the Claude Code session's own working directory with the router's environment
// less its credentials (`agyEnvironment`), in its own process group so a kill takes the tools it
// started with it.

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { Readable, Writable } from "node:stream";
import type { ContentBlock, PromptResponse, RequestPermissionRequest, SessionConfigOption, SessionNotification } from "@agentclientprotocol/sdk";
import { VERSION } from "../../version.ts";
import { redactErrorText, redactTokenLike } from "../../redact.ts";
import { isAcpAuthError, rateLimitEvidence, selector } from "../google/acp-session.ts";
import type { AgyMcpServer, LaunchRequest, WorkerMcpHandle } from "./workers.ts";
import type { RelayMcpHandle, RelayRequest } from "./relay.ts";
import { AGY_TURN_ENV } from "../../restart-wait.ts";

/**
 * The modes the router puts agy in: `auto` for ordinary turns, `plan` in Claude Code's plan mode,
 * `default` for a compaction; `default` and `accept-edits` also where the person's Claude Code asks
 * before edits and commands, or before commands, and its card can ask them. `unsandboxed` is the
 * router's own: a main session whose Claude Code runs in `bypassPermissions` (2026-12-16, owner). agy's
 * `auto` always runs commands in its terminal sandbox (Antigravity docs, "CLI commands": Auto mode
 * requires the sandbox and enables it), which refuses `~/.config`, `~/Library/Application Support`,
 * `~/.docker` and the rest outside the workspace; agy's other modes follow the `enableTerminalSandbox`
 * setting, off by default. So `unsandboxed` sets agy's `accept-edits` (edits run unasked, commands ask)
 * and the router allows every request, as in `auto` (ARCHITECTURE §4d-iii "Terminal sandbox").
 */
export type AgyMode = "auto" | "plan" | "default" | "accept-edits" | "unsandboxed";

/** agy's own mode for the router's `unsandboxed`: the loosest that leaves its terminal sandbox to `enableTerminalSandbox`. */
export const UNSANDBOXED_AGY_MODE = "accept-edits";

/**
 * Which `agy` executable a process was started from: its resolved path, and the file's identity there
 * (device and inode, size and modification time). agy updates itself by replacing its binary
 * (2026-12-16: `~/.local/bin/agy` 1.5.31 → 1.5.32 at 15:50); a process started before keeps running the
 * deleted file, and macOS's privacy checks (TCC) then cannot resolve its path (`proc_pidpath_audittoken()
 * failed`), cache a refusal for the router, and every agy under the router loses its file access
 * (ARCHITECTURE §4d-iii "agy updated under a running process").
 */
export type AgyBinary = { path: string; dev: number; ino: number; size: number; mtimeMs: number };

/** The identity of the executable `cli` names now; undefined when it cannot be read (gone mid-update). */
export function agyBinary(cli: string): AgyBinary | undefined {
  try {
    const real = fs.realpathSync(cli);
    const stat = fs.statSync(real);
    return { path: real, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return undefined;
  }
}

/** Whether two identities name the same file content as started. */
export function sameBinary(a: AgyBinary, b: AgyBinary): boolean {
  return a.path === b.path && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

export class AgyRestoreFailed extends Error {}
export class AgyModelMissing extends Error {}
/** A setup request (`initialize`, `session/new`, a config or mode change) agy did not answer in time. */
export class AgySetupStalled extends Error {}

const MAX_STDERR = 64 * 1024;
const RESTORE_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 1_500;
/** How long any one setup request may take before the process is given up on. */
export const SETUP_TIMEOUT_MS = 30_000;
/** The mode a session takes when agy refuses `auto` (`configure`). */
const AUTO_FALLBACK = "accept-edits";

function redactMessage(error: unknown): string {
  return redactErrorText(redactTokenLike(error instanceof Error ? error.message : String(error)), [], 200);
}

type Connection = {
  agent: {
    request<Response = unknown, Params = unknown>(method: string, params?: Params, options?: { cancellationSignal?: AbortSignal; stopWaitingOnCancel?: boolean }): Promise<Response>;
    notify<Params = unknown>(method: string, params?: Params): Promise<void>;
  };
  signal: AbortSignal;
  close(reason?: unknown): void;
};

export type PermissionDecision = "allow" | "deny";
/** A permission request answered later: one of agy's own options by id (the person's choice on a card), or a decision. */
export type PermissionChoice = PermissionDecision | { optionId: string };

/** agy's question (`elicitation/create`, form mode) and the answer it is given. */
export type ElicitRequest = { sessionId?: string; toolCallId?: string | null; mode?: string; message?: string; requestedSchema?: unknown };
export type ElicitResponse = { action: "accept"; content: Record<string, string | number | boolean | string[]> } | { action: "decline" } | { action: "cancel" };

/** Hooks a running turn sets: what agy reports, and how its permission requests and questions are answered. */
export type TurnHooks = {
  update(update: SessionNotification["update"]): void;
  /** At once, or later (the person answers on Claude Code's card; agy waits for it). */
  permission(request: RequestPermissionRequest): PermissionDecision | Promise<PermissionChoice>;
  /** agy asks the person (its `ask_question`); without this hook the question is cancelled. */
  elicit?(request: ElicitRequest): Promise<ElicitResponse>;
  /** agy called one of the Claude app's tools through the router (relay.ts); without this hook the call is refused. */
  relay?(request: RelayRequest): void;
  /** agy delegated workers that start as Claude Code's own background agents (workers.ts `launchRequest`); without this hook they go through the mod. */
  launch?(request: LaunchRequest): void;
};

/** Options for `AgySession.start`. */
export type StartOptions = {
  /**
   * Advertise `clientCapabilities.elicitation.form`, so agy's `ask_question` arrives as an
   * `elicitation/create` request the router can show as Claude Code's question card. Off, agy asks in
   * chat text and ends its turn (measured 2026-12-09). Only a main session's process sets it: a worker
   * has no card to show.
   */
  elicitation?: boolean;
  /**
   * The router's guard folder (guard.ts), added to agy's workspace with `--add-dir`: its hook
   * refuses agy's own subagents. Absent, plain `agy acp`.
   */
  guard?: string;
  /**
   * The router's folder of links to the person's Claude skills (skills.ts), added to agy's workspace
   * with `--add-dir` beside the guard. Absent, none are offered.
   */
  skills?: string;
  /**
   * The provider allows agy's own subagents (`nativeSubagents`): started without the guard, and what
   * agy is told of delegation says so (ARCHITECTURE §4d-iii "Native subagents").
   */
  nativeSubagents?: boolean;
};

/** What `nearestLevel` clamps against: agy's thought levels in order. */
const LEVEL_ORDER = ["low", "medium", "high", "xhigh", "max"];

/** The nearest level `levels` holds, ties going up (the router clamps efforts the same way). */
export function nearestLevel(wanted: string, levels: readonly string[]): string | undefined {
  if (levels.includes(wanted)) return wanted;
  const at = LEVEL_ORDER.indexOf(wanted);
  if (at < 0) return undefined;
  let best: string | undefined;
  let distance = Infinity;
  for (const level of levels) {
    const index = LEVEL_ORDER.indexOf(level);
    if (index < 0) continue;
    const d = Math.abs(index - at);
    if (d < distance || (d === distance && index > at)) {
      best = level;
      distance = d;
    }
  }
  return best;
}

export class AgySession {
  readonly cwd: string;
  readonly child: ChildProcess;
  private readonly conn: Connection;
  /** The id of the session this process holds, once opened. */
  sessionId: string | undefined;
  /** How the session was opened. */
  opened: "new" | "resumed" | "loaded" | "forked" | undefined;
  /** agy's step (`messageId`) of the last words this turn wrote, for `Binding.good`. */
  lastStep: string | undefined;
  /** agy's config options as last reported (model, thought_level, mode). */
  private options: SessionConfigOption[] = [];
  private modes: string[] = [];
  private mode: string | undefined;
  private model: string | undefined;
  private thought: string | undefined;
  /** agy refused `auto` in this process: `accept-edits` is set instead without asking again. */
  private autoRefused = false;
  /**
   * The router set agy's `auto` in this process. `auto` turns agy's terminal sandbox on, and whether a
   * later switch to another mode turns it off again in the same process is not measured, so an
   * `unsandboxed` turn does not run in such a process (the adapter restarts it, the binding kept).
   */
  sandboxedOnce = false;
  /** The executable this process was started from (`agyBinary`, read just before the spawn); undefined when unreadable. */
  binary: AgyBinary | undefined;
  /** The `cli` path it was started by, read again to see whether agy was replaced since (`outdated`). */
  cli = "";
  /** Set once `outdated` saw another binary: it stays so. */
  private replaced: string | undefined;
  /** The home folder agy ran under (its logs, which name the account it signed in as: login.ts). */
  home = "";
  /** When the process was spawned (epoch ms): a sign-in change seen after it may not be its account's. */
  startedAt = 0;
  /** The environment it was started with: asking agy which account is signed in now uses the same (login.ts). */
  env: NodeJS.ProcessEnv = {};
  /** The running turn's hooks; between turns agy's notifications (a load's replay) go nowhere. */
  hooks: TurnHooks | undefined;
  /** Session-local loopback MCP server for main-session worker delegation, closed with this process. */
  workerMcp: WorkerMcpHandle | undefined;
  /** Session-local loopback MCP server offering the Claude app's own tools (relay.ts), closed with this process. */
  relayMcp: RelayMcpHandle | undefined;
  /** The context use agy last reported. */
  used: number | undefined;
  /**
   * agy's own title for the session (`session_info_update`, about a second after the first prompt,
   * agy 1.5.27), and who is told when it arrives or changes: it may come after the turn has ended.
   */
  title: string | undefined;
  onTitle: ((title: string) => void) | undefined;
  /**
   * Until when this process is kept although idle: a turn left commands of agy's running in the
   * background (a dev server), which go with the process. 0 when none were seen.
   */
  backgroundUntil = 0;
  stderr = "";
  exited = false;
  readonly exit: Promise<void>;
  private readonly setupMs: number;
  /** This process's `AGY_TURN_ENV` value: the turn it runs, as what agy runs can name it. */
  readonly turnId: string;
  /** agy's own subagents may run in this process (`StartOptions.nativeSubagents`). */
  nativeSubagents = false;
  /** The process was started under the provider's `claudeSkills` setting being on (skills.ts); the adapter sets it. */
  claudeSkills = false;
  /** The Claude Code session this process's turns are for, whose agents panel lists agy's own subagents. */
  owner: string | undefined;

  private constructor(cwd: string, child: ChildProcess, conn: Connection, setupMs: number, turnId: string) {
    this.cwd = cwd;
    this.child = child;
    this.conn = conn;
    this.setupMs = setupMs;
    this.turnId = turnId;
    this.exit = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once("exit", () => resolve());
    }).then(() => {
      this.exited = true;
      this.closeWorkerMcp();
      this.hearFrom(false);
    });
  }

  /** Who waits for agy's next protocol message for this session (`nextMessage`). */
  private hearing: ((heard: boolean) => void)[] = [];

  /**
   * Resolves true on agy's next protocol message for this session from now on (an update, a permission
   * request, a question, a prompt's answer, a call of its app-tool MCP server: `heard`), false when the
   * process ends first. What shows agy took in an app-tool result written to it (§4d-iii "App tools").
   */
  nextMessage(): Promise<boolean> {
    if (this.exited || this.conn.signal.aborted) return Promise.resolve(false);
    return new Promise((resolve) => this.hearing.push(resolve));
  }

  /** agy sent a protocol message for this session. */
  heard(): void {
    this.hearFrom(true);
  }

  private hearFrom(heard: boolean): void {
    const waiting = this.hearing;
    this.hearing = [];
    for (const wake of waiting) wake(heard);
  }

  attachWorkerMcp(handle: WorkerMcpHandle): void {
    if (this.workerMcp && this.workerMcp !== handle) this.workerMcp.close();
    this.workerMcp = handle;
  }

  attachRelayMcp(handle: RelayMcpHandle): void {
    if (this.relayMcp && this.relayMcp !== handle) this.relayMcp.close();
    this.relayMcp = handle;
  }

  /** Close the session's loopback MCP servers (the worker bridge and the app's tools). */
  private closeWorkerMcp(): void {
    const relay = this.relayMcp;
    this.relayMcp = undefined;
    if (relay) try { relay.close(); } catch { /* already closed */ }
    const handle = this.workerMcp;
    if (!handle) return;
    this.workerMcp = undefined;
    try { handle.close(); } catch { /* already closed */ }
  }

  /**
   * Start `agy acp` in `cwd` and initialize it. `signal` stops the start; every setup request after it
   * takes its own signal (`create`, `restore`, `configure`, `setOption`). Each setup request, this
   * `initialize` included, is bounded by `setupMs`: past that it fails with `AgySetupStalled`.
   */
  static async start(cli: string, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal, setupMs = SETUP_TIMEOUT_MS, options: StartOptions = {}): Promise<AgySession> {
    const { ClientApp, ndJsonStream, PROTOCOL_VERSION } = await import("@agentclientprotocol/sdk");
    signal.throwIfAborted();
    // One process runs one turn at a time, so its id names the turn running in it (restart-wait.ts).
    const turnId = randomUUID();
    // Read before the spawn: a binary replaced in between is then taken for a change once (the process
    // retired needlessly), never a new binary recorded for a process running the old one.
    const binary = agyBinary(cli);
    const startedAt = Date.now();
    const child = spawn(cli, ["acp", ...(options.guard ? ["--add-dir", options.guard] : []), ...(options.skills ? ["--add-dir", options.skills] : [])], {
      cwd, env: { ...env, [AGY_TURN_ENV]: turnId }, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      // Its own process group (POSIX), so a kill stops the tools it started too.
      detached: process.platform !== "win32",
    });
    let session: AgySession | undefined;
    const app = new ClientApp()
      .onRequest("session/request_permission", ({ params }) => {
        const option = (kinds: string[]) => params.options.find((o) => kinds.includes(o.kind));
        const answer = (decision: PermissionChoice) => {
          // One of agy's own options, as the person chose it; anything else by allow or deny.
          const chosen = typeof decision === "object" ? params.options.find((o) => o.optionId === decision.optionId) ?? option(["reject_once", "reject_always"])
            : decision === "allow" ? option(["allow_once", "allow_always"]) : option(["reject_once", "reject_always"]);
          return { outcome: chosen ? { outcome: "selected" as const, optionId: chosen.optionId } : { outcome: "cancelled" as const } };
        };
        if (session && params.sessionId === session.sessionId) session.heard();
        const decision = session?.hooks && params.sessionId === session.sessionId ? session.hooks.permission(params) : "deny";
        return typeof decision === "string" ? answer(decision) : decision.then(answer, () => answer("deny"));
      })
      // agy's question: the running turn shows it (and holds the answer back until the person gives
      // one); a question outside a turn, or of another session, is cancelled.
      .onRequest("elicitation/create", ({ params }) => {
        const request = params as ElicitRequest;
        const elicit = session?.hooks?.elicit;
        if (session && request.sessionId === session.sessionId) session.heard();
        return (elicit && request.sessionId === session!.sessionId ? elicit(request) : Promise.resolve({ action: "cancel" as const })) as never;
      })
      .onNotification("session/update", ({ params }) => session?.notified(params));
    const conn = app.connect(ndJsonStream(Writable.toWeb(child.stdin!), Readable.toWeb(child.stdout!))) as unknown as Connection;
    session = new AgySession(cwd, child, conn, setupMs, turnId);
    session.nativeSubagents = options.nativeSubagents === true;
    session.binary = binary;
    session.cli = cli;
    session.home = env.HOME || os.homedir();
    session.startedAt = startedAt;
    session.env = env;
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => { session!.stderr = (session!.stderr + chunk).slice(-MAX_STDERR); });
    child.once("error", (error) => conn.close(error));
    child.stdin!.on("error", (error) => conn.close(error));
    child.once("exit", () => conn.close(new Error("agy exited")));
    const abort = (): void => conn.close(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try {
      const init = await session.setup<{ protocolVersion?: number }>("initialize", {
        protocolVersion: PROTOCOL_VERSION, clientCapabilities: options.elicitation ? { elicitation: { form: {} } } : {}, clientInfo: { name: "clauderipple", version: VERSION },
      }, signal);
      if (init.protocolVersion !== PROTOCOL_VERSION) throw new Error("Unsupported Antigravity ACP protocol version.");
      return session;
    } catch (error) {
      session.kill();
      throw error;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  /**
   * One setup request, bounded: it ends when agy answers, when `signal` aborts (thrown as the signal's
   * reason), or after `ms` (`AgySetupStalled`). The caller then stops the process: what agy does with a
   * request it never answered is unknown.
   */
  private async setup<T>(method: string, params: Record<string, unknown>, signal?: AbortSignal, ms = this.setupMs): Promise<T> {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(ms);
    try {
      return await this.conn.agent.request<T>(method, params, { cancellationSignal: signal ? AbortSignal.any([signal, timeout]) : timeout, stopWaitingOnCancel: true });
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      if (timeout.aborted) throw new AgySetupStalled(`Antigravity did not answer ${method} within ${ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`}.`);
      throw error;
    }
  }

  private notified(params: SessionNotification): void {
    if (params.sessionId !== this.sessionId) return;
    this.heard();
    const update = params.update;
    if (update.sessionUpdate === "usage_update" && Number.isFinite(update.used)) this.used = Math.max(0, Math.floor(update.used));
    if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) this.remember(update.configOptions);
    if (update.sessionUpdate === "current_mode_update") this.mode = update.currentModeId;
    if (update.sessionUpdate === "session_info_update" && typeof update.title === "string" && update.title.trim()) {
      this.title = update.title.trim();
      this.onTitle?.(this.title);
    }
    this.hooks?.update(update);
  }

  private remember(options: SessionConfigOption[] | null | undefined): void {
    if (!options?.length) return;
    this.options = options;
    const model = selector(options, "model");
    const thought = selector(options, "thought_level");
    const mode = selector(options, "mode");
    if (model) this.model = String(model.current);
    if (thought) this.thought = String(thought.current);
    if (mode) this.mode = String(mode.current);
  }

  private opening(response: { sessionId?: string; configOptions?: SessionConfigOption[] | null; modes?: { currentModeId?: string; availableModes?: { id: string }[] } | null }): void {
    this.remember(response.configOptions);
    if (response.modes?.availableModes) this.modes = response.modes.availableModes.map((mode) => mode.id);
    if (response.modes?.currentModeId) this.mode = response.modes.currentModeId;
  }

  /** `session/new` in this process's working directory. */
  async create(signal?: AbortSignal, mcpServers: readonly AgyMcpServer[] = []): Promise<void> {
    const response = await this.setup<{ sessionId: string; configOptions?: SessionConfigOption[]; modes?: { currentModeId?: string; availableModes?: { id: string }[] } }>(
      "session/new", { cwd: this.cwd, mcpServers }, signal);
    this.sessionId = response.sessionId;
    this.opened = "new";
    this.used = 0;
    this.opening(response);
  }

  /**
   * Reopen a saved session: `session/resume` (agy 1.5.26+: about 2 s, memory and cache kept), else
   * `session/load`. Both carry `mcpServers` when supplied (measured on agy 1.5.27: `session/resume`
   * reconnects to the updated loopback MCP URL immediately). A sign-in or rate
   * limit refusal is thrown as it is, and so is a request agy never answered (`AgySetupStalled`): what
   * it does with it is unknown, so nothing more is asked of this process and the caller stops it.
   * Anything else is `AgyRestoreFailed`, and the caller starts fresh.
   */
  async restore(id: string, signal?: AbortSignal, mcpServers: readonly AgyMcpServer[] = []): Promise<void> {
    this.sessionId = id;
    const attempts: [string, Record<string, unknown>, "resumed" | "loaded"][] = [
      ["session/resume", { sessionId: id, cwd: this.cwd, ...(mcpServers.length ? { mcpServers } : {}) }, "resumed"],
      ["session/load", { sessionId: id, cwd: this.cwd, mcpServers }, "loaded"],
    ];
    for (const [method, params, opened] of attempts) {
      try {
        const response = await this.setup<{ configOptions?: SessionConfigOption[]; modes?: { currentModeId?: string; availableModes?: { id: string }[] } } | null>(
          method, params, signal, Math.min(RESTORE_TIMEOUT_MS, this.setupMs));
        this.opened = opened;
        this.used = undefined;
        this.opening(response ?? {});
        return;
      } catch (error) {
        // A refusal (sign-in, rate limit), a stall or a client that left: the session is not open on
        // this process, so it does not claim to hold it (a process kept by its id would be taken as warm).
        if (signal?.aborted || error instanceof AgySetupStalled || isAcpAuthError(error) || rateLimitEvidence(error)) {
          this.sessionId = undefined;
          throw error;
        }
        if (this.conn.signal.aborted) break;
      }
    }
    this.sessionId = undefined;
    throw new AgyRestoreFailed("Could not reopen the Antigravity session");
  }

  /**
   * Open a copy of session `id` as it was when the turn that ended at `step` ended: agy keeps what it knew
   * then, without what came after. The step's place in the request is agy's own (measured 2026-12-23, 1.6.3:
   * any other spelling is ignored and copies the whole session). A failure is `AgyRestoreFailed`, as in `restore`.
   */
  async fork(id: string, step: string, signal?: AbortSignal, mcpServers: readonly AgyMcpServer[] = []): Promise<void> {
    try {
      const response = await this.setup<{ sessionId?: string; configOptions?: SessionConfigOption[]; modes?: { currentModeId?: string; availableModes?: { id: string }[] } } | null>(
        "session/fork", { sessionId: id, cwd: this.cwd, mcpServers, _meta: { jetbrains: { air: { fork: { messageId: step } } } } }, signal, Math.min(RESTORE_TIMEOUT_MS, this.setupMs));
      if (!response?.sessionId || response.sessionId === id) throw new Error("no new session id");
      this.sessionId = response.sessionId;
      this.opened = "forked";
      this.used = undefined;
      this.opening(response);
    } catch (error) {
      if (signal?.aborted || error instanceof AgySetupStalled || isAcpAuthError(error) || rateLimitEvidence(error)) throw error;
      throw new AgyRestoreFailed(`Could not fork the Antigravity session: ${(error as Error).message}`);
    }
  }

  /**
   * Put the session in `model`, `effort` and `mode`. A session just opened has agy's defaults (a
   * restore resets all three, measured), so each is compared with what agy last reported and set
   * when it differs. The thought levels are the selected model's (Claude: low…high; Gemini: low…xhigh).
   *
   * agy can refuse `auto` ("Auto mode is not available: it needs the OS terminal sandbox…", once in
   * nine probes on 2026-12-09). Failing the turn for it cost the person the turn; `accept-edits` is the
   * nearest mode (edits run unasked, commands ask, and the router allows what `auto` would), so the
   * session falls back to it and says so (`modeFallback`). A refused `auto` is not asked again in this
   * process. A request agy never answered, or a client that left, still fails as before.
   */
  async configure(model: string, effort: string | undefined, mode: AgyMode, signal?: AbortSignal): Promise<{ modeFallback?: string }> {
    const id = this.sessionId!;
    const models = selector(this.options, "model");
    if (models && !models.values.some((value) => value.value === model)) throw new AgyModelMissing(`Antigravity does not offer model ${model}. Check the connection's model list.`);
    if (models && this.model !== model) {
      const changed = await this.setup<{ configOptions?: SessionConfigOption[] }>("session/set_config_option", { sessionId: id, configId: models.id, value: model }, signal);
      this.remember(changed.configOptions);
      this.model = model;
    }
    const levels = selector(this.options, "thought_level");
    if (effort && effort !== "none" && levels?.values.length) {
      const value = nearestLevel(effort, levels.values.map((entry) => entry.value));
      if (value && value !== this.thought) {
        const changed = await this.setup<{ configOptions?: SessionConfigOption[] }>("session/set_config_option", { sessionId: id, configId: levels.id, value }, signal);
        this.remember(changed.configOptions);
        this.thought = value;
      }
    }
    const wanted = mode === "unsandboxed" ? UNSANDBOXED_AGY_MODE : mode === "auto" && this.autoRefused ? AUTO_FALLBACK : mode;
    if (this.mode === wanted) {
      if (wanted === "auto") this.sandboxedOnce = true;
      return {};
    }
    try {
      await this.setMode(wanted, signal);
      if (wanted === "auto") this.sandboxedOnce = true;
      return {};
    } catch (error) {
      if (wanted !== "auto" || signal?.aborted || error instanceof AgySetupStalled || !this.alive) throw error;
      this.autoRefused = true;
      await this.setMode(AUTO_FALLBACK, signal);
      return { modeFallback: `${redactMessage(error)}; using ${AUTO_FALLBACK}` };
    }
  }

  private async setMode(mode: string, signal?: AbortSignal): Promise<void> {
    const option = selector(this.options, "mode");
    if (this.modes.includes(mode) || !option) {
      await this.setup("session/set_mode", { sessionId: this.sessionId!, modeId: mode }, signal);
    } else {
      const changed = await this.setup<{ configOptions?: SessionConfigOption[] }>("session/set_config_option", { sessionId: this.sessionId!, configId: option.id, value: mode }, signal);
      this.remember(changed.configOptions);
    }
    this.mode = mode;
  }

  /**
   * Why this process no longer runs the `agy` its `cli` path names (agy updated itself, or the file is
   * gone), else undefined. A process whose start could not read its binary is never called outdated.
   * Once outdated, always: the reason is kept.
   */
  outdated(): string | undefined {
    if (this.replaced || !this.binary) return this.replaced;
    const now = agyBinary(this.cli);
    if (now && sameBinary(now, this.binary)) return undefined;
    this.replaced = !now ? `its executable ${this.cli} is gone`
      : now.path !== this.binary.path ? `${this.cli} now resolves to ${now.path}, not ${this.binary.path}`
      : `${now.path} was replaced (${now.ino !== this.binary.ino || now.dev !== this.binary.dev ? "another file" : "rewritten"}, modified ${new Date(now.mtimeMs).toISOString()})`;
    return this.replaced;
  }

  /** The current mode, as last set or reported. */
  get currentMode(): string | undefined { return this.mode; }

  /** agy's config options as last reported. */
  get configOptions(): SessionConfigOption[] { return this.options; }

  /** Set one config option (the probe walks the model selector); returns the options agy reports after. */
  async setOption(configId: string, value: string, signal?: AbortSignal): Promise<SessionConfigOption[]> {
    const changed = await this.setup<{ configOptions?: SessionConfigOption[] }>("session/set_config_option", { sessionId: this.sessionId!, configId, value }, signal);
    this.remember(changed.configOptions);
    return this.options;
  }

  prompt(blocks: ContentBlock[]): Promise<PromptResponse> {
    return this.conn.agent.request<PromptResponse>("session/prompt", { sessionId: this.sessionId!, prompt: blocks }).then((response) => {
      this.heard();
      return response;
    });
  }

  /** `session/cancel`: a notification; the running prompt then answers `cancelled` (or ends normally). */
  cancel(): void {
    if (!this.sessionId || this.conn.signal.aborted) return;
    void this.conn.agent.notify("session/cancel", { sessionId: this.sessionId }).catch(() => {});
  }

  get alive(): boolean {
    return !this.exited && !this.conn.signal.aborted;
  }

  /** Let the session go: `session/close` (it stays resumable), then the process and its group. */
  async close(): Promise<void> {
    if (this.alive && this.sessionId) {
      try {
        await this.conn.agent.request("session/close", { sessionId: this.sessionId }, { cancellationSignal: AbortSignal.timeout(CLOSE_TIMEOUT_MS), stopWaitingOnCancel: true });
      } catch { /* the process goes either way */ }
    }
    this.conn.close();
    this.closeWorkerMcp();
    try { this.child.stdin?.end(); } catch { /* gone */ }
    this.signal("SIGTERM");
    const force = setTimeout(() => this.signal("SIGKILL"), CLOSE_TIMEOUT_MS);
    force.unref();
    await this.exit;
    clearTimeout(force);
  }

  /** Stop the process and everything it started, now. */
  kill(): void {
    this.conn.close();
    this.closeWorkerMcp();
    this.signal("SIGKILL");
  }

  private signal(signal: NodeJS.Signals): void {
    const pid = this.child.pid;
    if (pid === undefined) return;
    if (process.platform === "win32") {
      // Windows may reuse an exited pid at once: its tree is named only while agy runs.
      if (!this.exited) execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
      return;
    }
    try { process.kill(-pid, signal); } catch { try { this.child.kill(signal); } catch { /* gone */ } }
  }
}
