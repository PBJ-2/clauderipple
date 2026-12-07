// Gemini through the official Antigravity CLI (`agy`), as a delegate for workers (ARCHITECTURE §4d-iii).
//
// This is deliberately not a model wire. Google's Antigravity terms allow the CLI to be "called as a
// tool or subagent from another harness" and run headless with `agy -p`; they do not allow another
// client to drive Antigravity turn by turn. So a request for one of these models never becomes a
// translated turn: the newest user message of a Claude Code subagent is handed to one complete
// `agy -p` task — Antigravity's own system prompt, agent loop and tools, run in the subagent's
// working directory — and the answer is that task's final report as a single assistant text message
// with `stop_reason: end_turn`. Claude Code's system prompt and tool definitions are never passed on,
// and a `tool_use` is never answered. The CLI keeps its own sign-in; this module holds no credential.

import { execFile, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AntigravityCliProvider, ProviderModel } from "../../config.ts";
import type { ModelUnavailable, ProviderExhaustion } from "../../health.ts";
import type { Logger } from "../../log.ts";
import type { RequestUsage } from "../../requestlog.ts";
import { redactErrorText, redactTokenLike } from "../../redact.ts";
import { mayPing } from "../stream-writer.ts";
import { execBounded } from "../../../../cli/src/bounded-exec.ts";

/** agy's own `--effort` ladder (`agy --help`, 1.5.25). */
export const AGY_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

/**
 * A task is stopped only when agy goes silent this long: no stream-json event and no stderr byte.
 * The run itself has no total limit (`--print-timeout 0`): a long task that keeps reporting steps is
 * working, and one that has said nothing for ten minutes is hung.
 */
export const AGY_STALL_MS = 10 * 60_000;
/** How long an answer may stay unwritten. Before this a failure is still a clean HTTP error that the ladder can fall back from. */
const COMMIT_MS = 15_000;
/** The keepalive cadence the translated adapters use for a quiet stream. */
const PING_MS = 15_000;
/** After agy exits, how long its output may still arrive before our ends of the pipes are let go. */
const AGY_DRAIN_MS = 500;
/** After SIGTERM, how long a task's process group has before SIGKILL. */
const KILL_GRACE_MS = 5_000;
/** Remembered agy conversations, one per Claude Code worker conversation. */
const MAX_CONVERSATIONS = 2_000;
const MAX_STDERR = 64 * 1024;
const MAX_GIT_LINES = 200;
/** Each git call of the answer's summary; a slower one is stopped and reported as failed. */
const GIT_TIMEOUT_MS = 30_000;

export const AGY_SIGN_IN_HINT = "run `agy` once on the router host to sign in";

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

// agy runs the task's commands itself, unsandboxed, in the worker's folder, so it gets the router's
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

// ---- Models ------------------------------------------------------------------------------------

const LEVEL_BY_SUFFIX: Record<string, string> = { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };

/**
 * Every model of this connection is offered under `agy-<agy's id>`. agy lists Gemini and, on the
 * same Antigravity quota, Claude (`claude-opus-5-5-high`) — ids other routes already own: a bare
 * `claude-*` id belongs to the Claude pool and passes through to Anthropic, and the Google
 * provider declares the same `gemini-*` ids. A declared id two providers share is ambiguous and is
 * refused unqualified (targets.ts `declaredBy`), so a prefix of its own keeps every worker name,
 * marker and slot on this delegate, and leaves the others' bare ids where they were. The prefix
 * never reaches agy (`agyModelId`).
 */
export const AGY_MODEL_PREFIX = "agy-";

/** agy's own id for one of this connection's models: the `agy-` prefix taken off. */
export function agyModelId(model: string): string {
  return model.startsWith(AGY_MODEL_PREFIX) ? model.slice(AGY_MODEL_PREFIX.length) : model;
}

/**
 * `agy models` prints `<id>\t<name>` per line (1.5.25: `gemini-4-hydrogen-high\tGemini 4 Hydrogen
 * (High)`), after a progress line it may also print. One model's effort variants are one worker here
 * — `agy-gemini-4-hydrogen` with the levels it was listed at — so a
 * `[[ripple: agy-gemini-4-hydrogen@xhigh]]` marker picks the variant, as it does for every other
 * provider. Every listed model is offered, Claude's included, under its `agy-` id.
 */
export function parseAgyModels(stdout: string): ProviderModel[] {
  const out: ProviderModel[] = [];
  const byId = new Map<string, ProviderModel>();
  for (const raw of stdout.split(/\r?\n/)) {
    const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)\t+(.+?)\s*$/.exec(raw);
    if (!match) continue;
    const id = match[1]!;
    const name = match[2]!;
    const variant = /^(.+)-(low|medium|high|xhigh|max)$/.exec(id);
    const base = `${AGY_MODEL_PREFIX}${variant ? variant[1]! : id}`;
    const level = variant ? LEVEL_BY_SUFFIX[variant[2]!] : undefined;
    let entry = byId.get(base);
    if (!entry) {
      entry = { id: base, name: variant ? name.replace(/\s*\((?:low|medium|high|xhigh|max)\)\s*$/i, "") : name };
      byId.set(base, entry);
      out.push(entry);
    }
    if (level) entry.effortLevels = [...new Set([...(entry.effortLevels ?? []), level])];
  }
  for (const entry of out) entry.effortLevels?.sort((a, b) => AGY_EFFORT_LEVELS.indexOf(a as never) - AGY_EFFORT_LEVELS.indexOf(b as never));
  return out;
}

/** `agy models`, parsed. Throws with agy's (redacted) words when it fails. */
export function listAgyModels(cli: string, timeoutMs = 60_000, routerPort?: number): Promise<ProviderModel[]> {
  return new Promise((resolve, reject) => {
    execFile(cli, ["models"], { env: agyEnvironment(process.env, routerPort), timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(redactErrorText(redactTokenLike(`${String(stderr)} ${String(stdout)}`.trim() || error.message), [], 400)));
        return;
      }
      resolve(parseAgyModels(String(stdout)));
    });
  });
}

/** The nearest level `levels` holds, ties going up (the router clamps efforts the same way). */
function nearestLevel(wanted: string, levels: readonly string[]): string | undefined {
  if (levels.includes(wanted)) return wanted;
  const order = AGY_EFFORT_LEVELS as readonly string[];
  const at = order.indexOf(wanted);
  if (at < 0) return undefined;
  let best: string | undefined;
  let distance = Infinity;
  for (const level of levels) {
    const index = order.indexOf(level);
    if (index < 0) continue;
    const d = Math.abs(index - at);
    if (d < distance || (d === distance && index > at)) {
      best = level;
      distance = d;
    }
  }
  return best;
}

/**
 * What `--model`/`--effort` say for a request, in agy's own ids. A model listed as effort variants is
 * run as the variant (`agy-gemini-4-hydrogen` at `xhigh` → `--model gemini-4-hydrogen-xhigh`); its
 * id already says the effort, so `--effort` is not sent beside it. A model with no variants takes the
 * request's effort as `--effort`, clamped to agy's ladder.
 */
export function agyModelChoice(model: string, effort: string | undefined, models: readonly ProviderModel[] | undefined): { model: string; effort?: string } {
  const levels = models?.find((entry) => entry.id === model)?.effortLevels;
  const id = agyModelId(model);
  if (levels && levels.length > 0) {
    const level = nearestLevel(effort ?? "high", levels) ?? nearestLevel("high", levels) ?? levels[0]!;
    return { model: `${id}-${level}` };
  }
  const level = effort ? nearestLevel(effort, AGY_EFFORT_LEVELS) : undefined;
  return level ? { model: id, effort: level } : { model: id };
}

// ---- Reading the request -----------------------------------------------------------------------

type Block = { type?: unknown; text?: unknown };
type Message = { role?: unknown; content?: unknown };

const REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
// The routing marker and the mod's ladder line are ClaudeRipple's own; Antigravity is not told them.
const MARKER_LINE = /^\s*\[\[\s*(?:ripple|gpt)\s*:[^\]\n]*\]\][ \t]*/gm;
const LADDER_LINE = /^\s*<!-- clauderipple-ladder \S+ -->[ \t]*\r?\n?/gm;

function textOf(content: unknown): string {
  if (typeof content === "string") return content.replace(REMINDER, "");
  if (!Array.isArray(content)) return "";
  return content
    .filter((block: Block) => block && block.type === "text" && typeof block.text === "string")
    .map((block: Block) => (block.text as string).replace(REMINDER, "").trim())
    .filter(Boolean)
    .join("\n\n");
}

/**
 * The task: the text of the newest user turn — on the first turn the worker brief, later a
 * SendMessage follow-up. Claude Code's reminders (`<system-reminder>`), its routing marker and the
 * mod's ladder line are taken out. Undefined when the newest user turn has no text.
 */
export function extractTask(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as Message | null;
    if (!message || message.role !== "user") continue;
    const text = textOf(message.content).replace(LADDER_LINE, "").replace(MARKER_LINE, "").trim();
    return text || undefined;
  }
  return undefined;
}

/** Whether the newest user turn returns tool results: a model's agent loop in progress, not a task. */
export function answersToolCalls(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as Message | null;
    if (!message || message.role !== "user") continue;
    return Array.isArray(message.content) && message.content.some((block: Block) => block?.type === "tool_result");
  }
  return false;
}

/** Whether Claude Code already holds an answer of this conversation: a later turn, not the first. */
function laterTurn(messages: unknown): boolean {
  return Array.isArray(messages) && messages.some((message: Message | null) => message?.role === "assistant");
}

const PRIMARY_CWD = /^[ \t]*(?:-[ \t]*)?Primary working directory:[ \t]*(.+?)[ \t]*$/gm;
const OLDER_CWD = /^[ \t]*(?:-[ \t]*)?Working directory:[ \t]*(.+?)[ \t]*$/gm;

/** The last match of `pattern` in `text`. */
function lastMatch(pattern: RegExp, text: string): string | undefined {
  let found: string | undefined;
  for (const match of text.matchAll(pattern)) found = match[1];
  return found;
}

/**
 * The worker's working directory, from the environment block Claude Code writes into a subagent's
 * system prompt (`# Environment` … ` - Primary working directory: /path`, or `<env>` …
 * `Working directory: /path` in older CLIs). A worktree-isolated worker is told its worktree there.
 *
 * Claude Code appends that block after the agent's own prompt, so it is read under the last
 * `# Environment` heading or `<env>` tag, and failing those from the last such line: an agent prompt
 * that mentions the main checkout ("Primary working directory: /repo", in a brief or an example)
 * comes earlier and must not send agy to edit the wrong checkout.
 */
export function workingDirectory(system: unknown): string | undefined {
  const text = typeof system === "string"
    ? system
    : Array.isArray(system) ? system.map((block: Block) => (typeof block?.text === "string" ? block.text : "")).join("\n") : "";
  const block = Math.max(text.lastIndexOf("# Environment"), text.lastIndexOf("<env>"));
  if (block >= 0) {
    // The block's own line: the first one after its heading.
    const section = text.slice(block);
    const found = section.matchAll(PRIMARY_CWD).next().value?.[1] ?? section.matchAll(OLDER_CWD).next().value?.[1];
    if (found) return found;
  }
  return lastMatch(PRIMARY_CWD, text) ?? lastMatch(OLDER_CWD, text);
}

/**
 * argv for one task, no shell. Every option comes first and `-p <task>` last: whether agy reads the
 * prompt as `-p`'s value or as the first positional argument, it is the prompt either way, and no
 * option after it can be mistaken for prompt text.
 */
export function agyArgs(opts: { task: string; model: string; effort?: string; conversation?: string }): string[] {
  // A task that starts with `-` must not be read as an option.
  const task = opts.task.startsWith("-") ? `Task:\n${opts.task}` : opts.task;
  return [
    "--output-format", "stream-json",
    "--mode", "auto",
    "--model", opts.model,
    ...(opts.effort ? ["--effort", opts.effort] : []),
    ...(opts.conversation ? ["--conversation", opts.conversation] : []),
    "--print-timeout", "0",
    "-p", task,
  ];
}

// ---- Running a task ----------------------------------------------------------------------------

/** The terminal event of `--output-format json`/`stream-json` (the shape `agy usage --json` prints). */
export type AgyResult = {
  type?: string;
  conversation_id?: string;
  status?: string;
  response?: string;
  finished_reason?: string;
  duration_seconds?: number;
  num_turns?: number;
  usage?: { input_tokens?: number; output_tokens?: number; thinking_tokens?: number; cache_read_tokens?: number; total_tokens?: number };
  error?: unknown;
};

export type AgyRun = {
  code: number | null;
  /** The terminal `result` event, when agy wrote one. */
  result?: AgyResult;
  /** agy's conversation id, from any event that named one. */
  conversationId?: string;
  /** The `AGY_ERROR: {…}` line agy prints on stderr when a turn fails. */
  agyError?: Record<string, unknown>;
  stderr: string;
  stalled: boolean;
  aborted: boolean;
  spawnError?: NodeJS.ErrnoException;
  /** agy wrote a stream-json event: the task was set up (`init`) and may have gone further. */
  began?: boolean;
  /** agy wrote a step (an event other than `init` and `result`): it may have acted on the working directory. */
  stepped?: boolean;
};

function conversationIdOf(event: Record<string, unknown>): string | undefined {
  for (const key of ["conversation_id", "conversationId", "session_id", "sessionId"]) {
    const value = event[key];
    if (typeof value === "string" && /^[\w.:-]{1,200}$/.test(value)) return value;
  }
  return undefined;
}

/**
 * agy 1.5.25's stream-json, as measured (2026-12-07): one object per line, named by `event` and
 * carrying its body under that name — `{"event":"init","conversation_id":…,"init":{…}}`,
 * `{"event":"step_update","step_update":{…,"text_delta":…}}` and the terminal
 * `{"event":"result","result":{"conversation_id","status":"SUCCESS","response","usage":{input_tokens,
 * output_tokens,thinking_tokens,cache_read_tokens,total_tokens},…}}`. Read tolerantly: that nested
 * result, else an event typed `result`, else the last bare event carrying a string `response`.
 */
function resultOf(event: Record<string, unknown>): AgyResult | undefined {
  if (event.event === "result" && event.result && typeof event.result === "object") return event.result as AgyResult;
  if (event.type === "result") return event as AgyResult;
  if (typeof event.response === "string" && event.type === undefined) return event as AgyResult;
  return undefined;
}

/**
 * Stop a task and everything it started: its process group on POSIX, its tree on Windows. On POSIX
 * the group is signalled even after agy itself has exited — what it left running is still in it, and
 * a group id is not reused while any member lives. Windows may hand an exited child's pid to an
 * unrelated process at once, so `taskkill /T` is sent only while agy runs (cli/src/bounded-exec.ts).
 */
function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    if (child.exitCode === null && child.signalCode === null) execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
    return;
  }
  try { process.kill(-pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch { /* gone */ } }
  const hard = setTimeout(() => {
    try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ }
  }, KILL_GRACE_MS);
  hard.unref();
}

/**
 * Signal what is left of an exited agy's process group (POSIX only). The group id stays agy's while
 * any member lives, so this reaches only what agy started; an empty group is ESRCH and ignored.
 */
function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform === "win32" || child.pid === undefined) return;
  try { process.kill(-child.pid, signal); } catch { /* nothing left */ }
}

export function runAgy(cli: string, args: string[], cwd: string, opts: { stallMs: number; signal: AbortSignal; routerPort?: number }): Promise<AgyRun> {
  return new Promise((resolve) => {
    const run: AgyRun = { code: null, stderr: "", stalled: false, aborted: false };
    let child: ChildProcess;
    try {
      // Its own process group (POSIX), so a stall or a cancelled worker stops the tools it started too.
      // Detached also leaves it without a controlling terminal: a sign-in it cannot do fails at once.
      child = spawn(cli, args, { cwd, env: agyEnvironment(process.env, opts.routerPort), stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true });
    } catch (error) {
      resolve({ ...run, spawnError: error as NodeJS.ErrnoException });
      return;
    }
    let stall: NodeJS.Timeout | undefined;
    const arm = (): void => {
      if (stall) clearTimeout(stall);
      stall = setTimeout(() => {
        run.stalled = true;
        killTree(child);
      }, opts.stallMs);
    };
    const onAbort = (): void => {
      run.aborted = true;
      killTree(child);
    };
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener("abort", onAbort, { once: true });
    arm();
    let carry = "";
    const line = (text: string): void => {
      const trimmed = text.trim();
      if (!trimmed.startsWith("{")) return;
      let event: Record<string, unknown>;
      try { event = JSON.parse(trimmed) as Record<string, unknown>; } catch { return; }
      if (!event || typeof event !== "object") return;
      run.began = true;
      // `init` sets the task up and `result` closes it; anything agy did shows as a step between.
      const kind = event.event ?? event.type;
      if (kind !== "init" && kind !== "result") run.stepped = true;
      const id = conversationIdOf(event);
      if (id) run.conversationId = id;
      const result = resultOf(event);
      if (result) run.result = result;
    };
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      arm();
      carry += chunk;
      let at: number;
      while ((at = carry.indexOf("\n")) >= 0) {
        line(carry.slice(0, at));
        carry = carry.slice(at + 1);
      }
    });
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      arm();
      run.stderr = (run.stderr + chunk).slice(-MAX_STDERR);
    });
    let settled = false;
    let exited = false;
    let drain: NodeJS.Timeout | undefined;
    const finish = (code: number | null, error?: NodeJS.ErrnoException): void => {
      if (settled) return;
      settled = true;
      if (stall) clearTimeout(stall);
      if (drain) clearTimeout(drain);
      opts.signal.removeEventListener("abort", onAbort);
      // agy is done; whatever of its group is still there gets no further say (see the exit handler).
      if (exited) signalGroup(child, "SIGKILL");
      // Something agy started may still hold our pipes; they are ours to let go of (ARCHITECTURE §5).
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (carry) line(carry);
      for (const raw of run.stderr.split(/\r?\n/)) {
        const match = /^AGY_ERROR:\s*(\{.*\})\s*$/.exec(raw.trim());
        if (!match) continue;
        try { run.agyError = JSON.parse(match[1]!) as Record<string, unknown>; } catch { /* prose */ }
      }
      resolve({ ...run, code, ...(error ? { spawnError: error } : {}) });
    };
    child.once("error", (error: NodeJS.ErrnoException) => finish(null, error));
    // Settled when agy exits, not when its pipes close: a process it left running in the background
    // inherits stdout/stderr, and `close` would wait for that process — for ever, for a dev server.
    // What agy itself wrote is read for a short drain first, then our ends are destroyed.
    // The task ends with agy: a command it left in the background (a watcher, a build, a dev server)
    // would otherwise go on changing the working directory after the answer, and the git summary,
    // said it was finished. Its group is asked to stop now and killed when the run settles. On
    // Windows agy's pid may be reused as soon as it exits, so its tree cannot be named safely then.
    child.once("exit", (code) => {
      exited = true;
      signalGroup(child, "SIGTERM");
      drain = setTimeout(() => finish(code), AGY_DRAIN_MS);
    });
    child.once("close", (code) => finish(code));
  });
}

// ---- Classifying a failure ---------------------------------------------------------------------

export type AgyFailure = {
  status: number;
  type: string;
  message: string;
  /** Not this task's fault: the provider cannot answer now. A ladder may take the turn elsewhere. */
  unavailable: boolean;
  /** The whole connection is spent (the account's quota or credits): every model rests. */
  exhaustion?: ProviderExhaustion;
  /** Only this model is spent ("exhausted your quota on this model"): the connection's others still answer. */
  modelUnavailable?: ModelUnavailable;
  note: string;
};

const SIGN_IN = /not signed in|sign in first|authentication failed|no authentication methods|unauthenticated|please (?:log|sign) ?in|login required/i;
const QUOTA_SPENT = /exhausted your quota|quota (?:is )?(?:exhausted|exceeded|used up)|credits balance is too low|prepaid balance is insufficient/i;
const RATE_LIMITED = /RESOURCE_EXHAUSTED|\b429\b|rate.?limit|too many requests|quota/i;
/** agy saying the spent quota is one model's: "… on this model", "… for the model …", "model quota". */
const MODEL_SCOPED = /\b(?:on|for|of) (?:this|that|the(?: selected| current)?) model\b|\bmodel(?:'s)? quota\b|\bper[- ]model\b/i;
/** How long a spent quota rests before it is tried again. */
const QUOTA_REST_MS = 30 * 60_000;

/** `model` is the route's model: a quota message naming it rests that model only. */
export function classifyAgyFailure(run: AgyRun, stallMs: number, now = Date.now(), model?: string): AgyFailure | null {
  if (run.spawnError) {
    const missing = run.spawnError.code === "ENOENT" || run.spawnError.code === "EACCES";
    return {
      status: 502, type: "api_error", unavailable: missing,
      message: missing ? "Antigravity CLI (agy) could not be started on the router host; install it, then run `agy` once to sign in." : `Antigravity CLI could not be started: ${redactErrorText(run.spawnError.message, [], 200)}`,
      note: `agy spawn failed: ${run.spawnError.code ?? run.spawnError.message}`,
    };
  }
  if (run.stalled) {
    return { status: 529, type: "overloaded_error", unavailable: false, note: `agy silent ${Math.round(stallMs / 1000)}s; stopped`,
      message: `Antigravity CLI reported nothing for ${Math.round(stallMs / 60_000)} minutes, so the task was stopped. Edits it made before that remain in the working directory.` };
  }
  const result = run.result;
  const succeeded = run.code === 0 && !!result && typeof result.response === "string" && !result.finished_reason &&
    (result.status === undefined || /^success$/i.test(result.status));
  if (succeeded) return null;
  const evidence = [
    run.agyError ? JSON.stringify(run.agyError) : "",
    result?.error !== undefined ? JSON.stringify(result.error) : "",
    result && result.status && !/^success$/i.test(result.status) ? `${result.status} ${result.response ?? ""}` : "",
    run.stderr.slice(-4000),
  ].filter(Boolean).join(" ");
  const detail = redactErrorText(redactTokenLike(
    (typeof run.agyError?.short_error === "string" ? run.agyError.short_error : "") ||
    (typeof run.agyError?.message === "string" ? run.agyError.message : "") ||
    run.stderr.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("AGY_ERROR")).slice(-3).join(" ") ||
    (result?.status ?? ""),
  ), [], 300);
  if (SIGN_IN.test(evidence)) {
    return { status: 401, type: "authentication_error", unavailable: true, note: "agy not signed in",
      message: `Antigravity CLI is not signed in on the router host: ${AGY_SIGN_IN_HINT}.` };
  }
  if (QUOTA_SPENT.test(evidence)) {
    const rest = { reason: "quota_exhausted" as const, at: now, until: now + QUOTA_REST_MS };
    // Antigravity keeps a quota per model: "exhausted your quota on this model" leaves the
    // connection's other models (Claude beside Gemini) answering. Read from agy's own words only —
    // a JSON field named `model` in the error says nothing about the scope — but all of them, as
    // the quota itself was read: the shown `detail` is one of them, redacted and cut at 300
    // characters, and the words that name the scope may be another, or come later.
    const errorText = (value: unknown): string => typeof value === "string" ? value
      : value && typeof value === "object" && typeof (value as { message?: unknown }).message === "string" ? (value as { message: string }).message : "";
    const words = [
      errorText(run.agyError?.short_error),
      errorText(run.agyError?.message),
      errorText(result?.error),
      result && result.status && !/^success$/i.test(result.status) ? `${result.status} ${result.response ?? ""}` : "",
      run.stderr.split(/\r?\n/).filter((l) => !l.trim().startsWith("AGY_ERROR")).join("\n"),
    ].filter(Boolean).join("\n");
    // The model's own id counts only on a line that speaks of the quota: a progress line of agy's
    // that names the model it runs says nothing about what ran out.
    const id = model ? agyModelId(model).toLowerCase() : "";
    const quotaNamesModel = !!id && words.split("\n").some((l) => RATE_LIMITED.test(l) && l.toLowerCase().includes(id));
    if (MODEL_SCOPED.test(words) || quotaNamesModel) {
      return { status: 429, type: "rate_limit_error", unavailable: true, note: "agy model quota exhausted",
        modelUnavailable: rest,
        message: `Antigravity quota for this model is used up${detail ? `: ${detail}` : ""}` };
    }
    return { status: 429, type: "rate_limit_error", unavailable: true, note: "agy quota exhausted",
      exhaustion: rest,
      message: `Antigravity quota is used up${detail ? `: ${detail}` : ""}` };
  }
  if (RATE_LIMITED.test(evidence)) {
    return { status: 429, type: "rate_limit_error", unavailable: true, note: "agy rate limited",
      message: `Antigravity is rate limited${detail ? `: ${detail}` : ""}` };
  }
  if (result?.finished_reason === "print_timeout" || result?.finished_reason === "interrupted") {
    return { status: 529, type: "overloaded_error", unavailable: false, note: `agy ${result.finished_reason}`,
      message: `Antigravity CLI stopped before the task finished (${result.finished_reason}).` };
  }
  return { status: 502, type: "api_error", unavailable: false, note: `agy exit ${run.code ?? "-"}${result?.finished_reason ? ` ${result.finished_reason}` : ""}`,
    message: `Antigravity CLI failed (exit ${run.code ?? "?"})${detail ? `: ${detail}` : ""}` };
}

// ---- The answer --------------------------------------------------------------------------------

/**
 * One git call, bounded for real: `execFile`'s timeout kills only git and then waits for its pipes,
 * which a helper git started (an fsmonitor daemon, a credential helper) may hold for ever (§5). The
 * bounded runner kills the whole group at the deadline and lets go of the pipes without waiting.
 */
function git(cwd: string, args: string[], timeoutMs: number): Promise<string | null> {
  return execBounded("git", ["-C", cwd, ...args], { env: agyEnvironment(), timeoutMs, maxBuffer: 4 * 1024 * 1024 })
    .then((stdout) => stdout, () => null);
}

function capLines(text: string): string {
  const lines = text.replace(/\s+$/, "").split("\n");
  return lines.length > MAX_GIT_LINES ? [...lines.slice(0, MAX_GIT_LINES), `… ${lines.length - MAX_GIT_LINES} more lines`].join("\n") : lines.join("\n");
}

/** `git status --short` and `git diff --stat` after the run, when the working directory is a git repo. */
export async function gitSummary(cwd: string, timeoutMs = GIT_TIMEOUT_MS): Promise<string | undefined> {
  if ((await git(cwd, ["rev-parse", "--is-inside-work-tree"], timeoutMs))?.trim() !== "true") return undefined;
  const [status, diff] = await Promise.all([git(cwd, ["status", "--short"], timeoutMs), git(cwd, ["diff", "--stat"], timeoutMs)]);
  return [
    "`git status --short`:",
    "```",
    status === null ? "(git status failed)" : capLines(status) || "(clean)",
    "```",
    "`git diff --stat`:",
    "```",
    diff === null ? "(git diff failed)" : capLines(diff) || "(no unstaged changes to tracked files)",
    "```",
  ].join("\n");
}

function elapsed(ms: number): string {
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
}

export function answerText(report: string, git: string | undefined, footer: { conversation?: string; model: string; ms: number }): string {
  return [
    report.trim() || "(Antigravity returned an empty report.)",
    ...(git ? ["", "---", git] : []),
    "",
    `— Antigravity CLI · conversation \`${footer.conversation ?? "unknown"}\` · model \`${footer.model}\` · ${elapsed(footer.ms)}`,
  ].join("\n");
}

function usageOf(result: AgyResult | undefined): RequestUsage | undefined {
  const u = result?.usage;
  if (!u || typeof u !== "object") return undefined;
  const n = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0);
  // agy's `input_tokens` already includes the cached reads (measured 2026-12-07: total_tokens =
  // input_tokens + output_tokens, 15665 + 62 = 15727), while Anthropic's `input_tokens` is the
  // uncached part beside `cache_read_input_tokens`; counted as agy gives them, a cached read would be
  // counted twice. Reasoning is billed as output, as Anthropic counts it.
  const cached = n(u.cache_read_tokens);
  return { input: Math.max(0, n(u.input_tokens) - cached), cached, output: n(u.output_tokens) + n(u.thinking_tokens) };
}

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function errorBody(type: string, message: string): string {
  return JSON.stringify({ type: "error", error: { type, message } });
}

export type AgyOutcome = {
  status: number;
  bytes: number;
  note: string;
  usage?: RequestUsage;
  stopReason?: string;
  messageId?: string;
  exhaustion?: ProviderExhaustion;
  /** This model's own quota is spent; the caller rests the model, not the connection. */
  modelUnavailable?: ModelUnavailable;
  /**
   * Set when nothing was written and the provider could not take the task at all (not signed in, quota
   * spent, agy missing): the caller may hand the turn to a fallback, or write `body` itself.
   */
  unwritten?: { status: number; body: string; headers: Record<string, string> };
  /** Unwritten because this delegate cannot take the turn at all (a tool loop, no task text): agy never ran. */
  declined?: true;
};

export type AntigravityCliOptions = {
  stallMs?: number;
  commitMs?: number;
  pingMs?: number;
  /** This router's listening port: a proxy variable pointing at it is not passed to agy. */
  routerPort?: number;
  /** Each git call of the summary (default 30 s). */
  gitTimeoutMs?: number;
};

export class AntigravityCliAdapter {
  readonly name: string;
  private readonly cfg: AntigravityCliProvider;
  private readonly log: Logger;
  private readonly stallMs: number;
  private readonly commitMs: number;
  private readonly pingMs: number;
  private readonly routerPort: number | undefined;
  private readonly gitTimeoutMs: number;
  /**
   * Claude Code conversation key → agy conversation id, so a SendMessage follow-up continues it.
   * Handed in by the caller so it outlives an adapter rebuilt by a config save.
   */
  private readonly conversations: Map<string, string>;

  constructor(name: string, cfg: AntigravityCliProvider, log: Logger, options: AntigravityCliOptions = {}, conversations = new Map<string, string>()) {
    this.name = name;
    this.cfg = cfg;
    this.log = log;
    this.conversations = conversations;
    this.stallMs = options.stallMs ?? AGY_STALL_MS;
    this.commitMs = options.commitMs ?? COMMIT_MS;
    this.pingMs = options.pingMs ?? PING_MS;
    this.routerPort = options.routerPort;
    this.gitTimeoutMs = options.gitTimeoutMs ?? GIT_TIMEOUT_MS;
  }

  private remember(key: string, id: string): void {
    this.conversations.delete(key);
    this.conversations.set(key, id);
    if (this.conversations.size > MAX_CONVERSATIONS) this.conversations.delete(this.conversations.keys().next().value!);
  }

  /** Nothing ran and nothing is written: the caller may offer the turn to a fallback, or write `body`. */
  private decline(status: number, type: string, message: string, note: string): AgyOutcome {
    const body = errorBody(type, message);
    return { status, bytes: 0, note, declined: true, unwritten: { status, body, headers: { "content-type": "application/json" } } };
  }

  /** Answer before anything ran: a request this delegate cannot take. Never a fallback. */
  private refuse(res: http.ServerResponse, status: number, type: string, message: string, note: string): AgyOutcome {
    const body = errorBody(type, message);
    res.writeHead(status, { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) }).end(body);
    return { status, bytes: Buffer.byteLength(body), note };
  }

  async handle(res: http.ServerResponse, requestPath: string, json: Record<string, unknown>, model: string, effort: string | undefined, options: { conversation?: string } = {}): Promise<AgyOutcome> {
    if (requestPath.startsWith("/v1/messages/count_tokens")) {
      // Nothing of the request reaches agy but the task; a rough count of it is honest enough.
      const task = extractTask(json.messages) ?? "";
      const body = JSON.stringify({ input_tokens: Math.ceil(task.length / 4) });
      res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) }).end(body);
      return { status: 200, bytes: Buffer.byteLength(body), note: "estimated" };
    }
    // A turn that answers tool calls is another model's agent loop in progress — a conventional
    // worker whose own provider gave out mid-task, now on a ladder rung that is this delegate. agy
    // never makes a tool call, so it cannot take that loop up. Declined unwritten, like a provider
    // that cannot answer: the proxy offers the turn to the ladder's next rung (red-team, 2026-12-07).
    const task = extractTask(json.messages);
    if (answersToolCalls(json.messages)) {
      return this.decline(400, "invalid_request_error", "Antigravity CLI delegate: this turn returns tool results to a model's tool calls, which an Antigravity task cannot continue; nothing was run.", "tool results, not a task");
    }
    if (!task) return this.decline(400, "invalid_request_error", "Antigravity CLI delegate: the newest user turn has no text to hand to Antigravity; nothing was run.", "no task text");
    const cwd = workingDirectory(json.system);
    let cwdOk = false;
    try { cwdOk = !!cwd && path.isAbsolute(cwd) && fs.statSync(cwd).isDirectory(); } catch { cwdOk = false; }
    if (!cwd || !cwdOk) {
      return this.refuse(res, 400, "invalid_request_error",
        cwd ? `Antigravity CLI delegate: the worker's working directory ${cwd} does not exist; the task was not run.` : "Antigravity CLI delegate: no working directory was found in the worker's environment block; the task was not run.",
        cwd ? "working directory missing" : "no working directory");
    }
    const cli = findAgy(this.cfg.cli);
    const choice = agyModelChoice(model, effort, this.cfg.models);
    const key = options.conversation;
    const known = key ? this.conversations.get(key) : undefined;
    const prompt = !known && laterTurn(json.messages)
      ? `(Note: this continues an earlier Antigravity task whose conversation is no longer available, so its context was lost. Work from the message below and the current state of the working directory.)\n\n${task}`
      : task;
    const args = agyArgs({ task: prompt, model: choice.model, ...(choice.effort ? { effort: choice.effort } : {}), ...(known ? { conversation: known } : {}) });
    const wantStream = json.stream === true;
    const messageId = `msg_${crypto.randomBytes(12).toString("hex")}`;
    const t0 = Date.now();

    let bytes = 0;
    let committed = false;
    let ping: NodeJS.Timeout | undefined;
    const write = (text: string): void => {
      if (res.writableEnded || res.destroyed) return;
      res.write(text);
      bytes += Buffer.byteLength(text);
    };
    const startMessage = (usage: RequestUsage | undefined): Record<string, unknown> => ({
      id: messageId, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: usage?.input ?? 0, output_tokens: 0, cache_read_input_tokens: usage?.cached ?? 0, cache_creation_input_tokens: 0 },
    });
    // The answer stays unwritten while a failure could still be a clean HTTP error. A task that runs
    // longer opens the stream and keeps it alive with pings, so Claude Code does not time out.
    const commit = (): void => {
      if (committed || !wantStream || res.headersSent || res.destroyed) return;
      committed = true;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      write(sse("message_start", { type: "message_start", message: startMessage(undefined) }));
      ping = setInterval(() => { if (mayPing(res)) write(sse("ping", { type: "ping" })); }, this.pingMs);
    };
    const commitTimer = wantStream ? setTimeout(commit, this.commitMs) : undefined;
    const controller = new AbortController();
    const onClose = (): void => { if (!res.writableEnded) controller.abort(); };
    res.on("close", onClose);

    this.log.info(`agy ${this.name}: start model=${choice.model}${choice.effort ? ` effort=${choice.effort}` : ""}${known ? ` conversation=${known}` : ""} cwd=${cwd}`);
    // The keepalive runs until the answer is written, not until agy exits: the git summary after the
    // run can take a while in a large repository, and a stream that goes quiet then times out.
    const stopKeepalive = (): void => {
      if (commitTimer) clearTimeout(commitTimer);
      if (ping) clearInterval(ping);
      res.off("close", onClose);
    };
    const run: AgyRun = cli
      ? await runAgy(cli, args, cwd, { stallMs: this.stallMs, signal: controller.signal, ...(this.routerPort !== undefined ? { routerPort: this.routerPort } : {}) })
      : { code: null, stderr: "", stalled: false, aborted: false, spawnError: Object.assign(new Error("agy not found"), { code: "ENOENT" }) };
    const ms = Date.now() - t0;
    const conversation = run.conversationId ?? (typeof run.result?.conversation_id === "string" && run.result.conversation_id ? run.result.conversation_id : undefined);
    if (run.aborted || controller.signal.aborted) {
      stopKeepalive();
      this.log.info(`agy ${this.name}: client left after ${elapsed(ms)}; task stopped`);
      return { status: 0, bytes, note: "client closed; agy stopped" };
    }

    const failure = classifyAgyFailure(run, this.stallMs, Date.now(), model);
    if (failure) {
      this.log.warn(`agy ${this.name}: ${failure.note} after ${elapsed(ms)}: ${redactErrorText(redactTokenLike(run.stderr.slice(-1000)), [], 300)}`);
      // Once agy has started the task it may have edited files or run commands, so the same
      // instruction must not run again — not by Claude Code's retry, not on the next rung. Only a
      // failure before that may be retried or handed on: agy missing, or a refusal (sign-in, quota,
      // rate limit) with nothing past `init` — tools run only after a model has answered, and an
      // answer is a step. A stall or a crash after `init` is not known to be harmless.
      const mayHaveRun = run.began === true && !(failure.unavailable && !run.stepped);
      // A conversation whose last turn failed is not one to continue: once agy has taken the turn
      // into it, the next follow-up starts a fresh conversation, told that the context was lost.
      if (key && run.began) this.conversations.delete(key);
      let type = failure.type;
      let message = failure.message;
      if (mayHaveRun) {
        const summary = await gitSummary(cwd, this.gitTimeoutMs);
        type = "api_error";
        message = `${failure.message} Antigravity had already started this task, so it may have partly run and changed files in ${cwd}. It is not retried and not handed to another model: check the working directory before asking for it again.${summary ? `\n\n${summary}` : ""}`;
      }
      stopKeepalive();
      const body = errorBody(type, message);
      const rest = failure.exhaustion ?? (failure.modelUnavailable?.reason === "quota_exhausted" ? failure.modelUnavailable : undefined);
      const headers: Record<string, string> = {
        "content-type": "application/json",
        ...(mayHaveRun ? { "x-should-retry": "false" } : {}),
        ...(rest ? { "x-should-retry": "false", "retry-after": String(Math.max(1, Math.ceil((rest.until - Date.now()) / 1000))) } : {}),
      };
      const note = `${failure.note}${mayHaveRun ? "; task had started, not retried" : ""}${conversation ? ` conversation=${conversation}` : ""}`;
      const scope = { ...(failure.exhaustion ? { exhaustion: failure.exhaustion } : {}), ...(failure.modelUnavailable ? { modelUnavailable: failure.modelUnavailable } : {}) };
      if (committed) {
        write(sse("error", JSON.parse(body)));
        if (!res.writableEnded) res.end();
        return { status: failure.status, bytes, note, ...scope };
      }
      if (failure.unavailable && !mayHaveRun) {
        return { status: failure.status, bytes: 0, note, ...scope, unwritten: { status: failure.status, body, headers } };
      }
      res.writeHead(failure.status, { ...headers, "content-length": String(Buffer.byteLength(body)) }).end(body);
      return { status: failure.status, bytes: Buffer.byteLength(body), note, ...scope };
    }

    // Remembered only now: a follow-up continues a conversation that finished, never one that failed.
    if (key && conversation) this.remember(key, conversation);
    const usage = usageOf(run.result);
    const text = answerText(run.result!.response ?? "", await gitSummary(cwd, this.gitTimeoutMs), { ...(conversation ? { conversation } : {}), model: choice.model, ms });
    stopKeepalive();
    const outUsage = { input_tokens: usage?.input ?? 0, output_tokens: usage?.output ?? 0, cache_read_input_tokens: usage?.cached ?? 0, cache_creation_input_tokens: 0 };
    if (wantStream) {
      if (!committed && !res.headersSent) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        write(sse("message_start", { type: "message_start", message: startMessage(usage) }));
      }
      write(sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
      write(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }));
      write(sse("content_block_stop", { type: "content_block_stop", index: 0 }));
      write(sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: outUsage }));
      write(sse("message_stop", { type: "message_stop" }));
      if (!res.writableEnded) res.end();
    } else {
      const body = JSON.stringify({ ...startMessage(usage), content: [{ type: "text", text }], stop_reason: "end_turn", usage: outUsage });
      res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) }).end(body);
      bytes = Buffer.byteLength(body);
    }
    this.log.info(`agy ${this.name}: done model=${choice.model} conversation=${conversation ?? "-"} in ${elapsed(ms)}`);
    return {
      status: 200,
      bytes,
      note: `agy ${elapsed(ms)} conversation=${conversation ?? "-"}${usage ? ` in=${usage.input} cached=${usage.cached} out=${usage.output}` : " usage unreported"}`,
      ...(usage ? { usage } : {}),
      stopReason: "end_turn",
      messageId,
    };
  }
}
