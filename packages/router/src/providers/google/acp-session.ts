import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import type { NewSessionRequest, NewSessionResponse, ResumeSessionResponse, SessionConfigOption, SessionNotification } from "@agentclientprotocol/sdk";
import { VERSION } from "../../version.ts";
import type { ProviderModel } from "../../config.ts";
import { redactErrorText, redactTokenLike } from "../../redact.ts";
import type { openToolBridge } from "./acp-tools.ts";
import { knownContextWindow } from "./antigravity.ts";

const AGENT = "clauderipple";
const AGENT_FILE = `---
name: clauderipple
description: Answer a conversation from ClaudeRipple using its supplied client tools.
mainAgent: true
subagent: false
tools: [send_message]
---
Answer the latest user turn using the supplied instructions and conversation history.
The client provides any available tools through MCP. Use those tools for actions in the user's workspace.
`;

export function findAgy(): string | undefined {
  const exe = process.platform === "win32" ? "agy.exe" : "agy";
  const dirs = [...(process.env.PATH ?? "").split(path.delimiter), path.join(os.homedir(), ".local", "bin"), path.join(os.homedir(), ".gemini", "bin")];
  if (process.platform === "win32" && process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, "agy", "bin"));
  return dirs.filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, exe)).find(file => {
    try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
  });
}

// agy gets only what a CLI needs to find itself, its login and the network on macOS, Windows and
// Linux, never the router's other credentials (an env-backed Anthropic key, provider keys).
// Matched case-insensitively: Windows spells the same variable `Path` or `PATH`.
// Mutable only so tests can pass their own switches through to the fake agy.
export const agyEnvironmentNames = [
  "PATH", "PATHEXT", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "USER", "USERNAME", "LOGNAME", "SHELL",
  "LANG", "LANGUAGE", "TZ", "TERM", "TMPDIR", "TMP", "TEMP",
  "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC",
  "DBUS_SESSION_BUS_ADDRESS",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
];
const AGY_ENVIRONMENT_PREFIXES = ["LC_", "XDG_", "ANTIGRAVITY_", "AGY_"];
export function agyEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const names = new Set(agyEnvironmentNames.map(name => name.toUpperCase()));
  return Object.fromEntries(Object.entries(env).filter(([name, value]) => {
    const upper = name.toUpperCase();
    return value !== undefined && (names.has(upper) || AGY_ENVIRONMENT_PREFIXES.some(prefix => upper.startsWith(prefix)));
  }));
}

export type Bridge = Awaited<ReturnType<typeof openToolBridge>>;
export async function createWorkspace(instructions: string, root?: string) {
  // The agent file carries the conversation's full system instructions: owner-only, in a private
  // directory (mkdtemp creates it 0700).
  const cwd = await fs.promises.mkdtemp(root ? path.join(root, "workspace-") : path.join(os.tmpdir(), "clauderipple-acp-"));
  try {
    const dir = path.join(cwd, ".agents", "agents", AGENT);
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.promises.writeFile(path.join(dir, "agent.md"), AGENT_FILE + "\n" + instructions, { mode: 0o600 });
    return cwd;
  } catch (error) {
    await removeWorkspace(cwd);
    throw error;
  }
}

export function removeWorkspace(cwd: string) {
  return fs.promises.rm(cwd, { recursive: true, force: true });
}

export class SessionUnavailable extends Error {}

export async function openSession(cwd: string, signal: AbortSignal, bridge: Bridge | undefined, update: (event: SessionNotification) => void, previousId?: string) {
  const { ClientApp, ndJsonStream, PROTOCOL_VERSION } = await import("@agentclientprotocol/sdk");
  signal.throwIfAborted();
  const cli = findAgy();
  if (!cli) throw new MissingAgyError("Install Antigravity CLI (agy) on the router host, then run agy acp --login.");
  const child = spawn(cli, ["acp", "--agent", AGENT, "--sandbox", "--include-default-customizations=false", ...(bridge ? ["--process-per-session"] : [])], {
    cwd, env: agyEnvironment(), windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
  });
  const app = new ClientApp()
    .onRequest("session/request_permission", ({ params }) => {
      const option = bridge?.allows(params.toolCall.title) && params.options.find(o => o.kind === "allow_once");
      return { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } };
    })
    .onNotification("session/update", ({ params }) => update(params));
  const conn = app.connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  child.once("error", err => conn.close(err));
  child.stdin.on("error", err => conn.close(err));
  function close() {
    conn.close();
    child.stdin.end();
    child.kill();
    const force = setTimeout(() => child.kill("SIGKILL"), 1500);
    return closed.finally(() => clearTimeout(force));
  }
  const abort = () => conn.close(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    const init = await conn.agent.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: AGENT, version: VERSION } });
    if (init.protocolVersion !== PROTOCOL_VERSION) throw new Error("Unsupported Antigravity ACP protocol version.");
    const params = { cwd, mcpServers: bridge ? [bridge.mcp] : [] };
    let session: NewSessionResponse;
    if (previousId) {
      // Some agents implement only load; its replayed notifications arrive
      // before a new prompt exists and must never reach the HTTP client.
      const methods: string[] = [];
      if (init.agentCapabilities?.loadSession) methods.push("session/load");
      if (init.agentCapabilities?.sessionCapabilities?.resume) methods.push("session/resume");
      let restored: ResumeSessionResponse | undefined;
      for (const method of methods) {
        try {
          restored = await conn.agent.request<ResumeSessionResponse, typeof params & { sessionId: string }>(method, { ...params, sessionId: previousId }, { cancellationSignal: AbortSignal.timeout(15_000), stopWaitingOnCancel: true });
          break;
        } catch (error) {
          signal.throwIfAborted();
          if (isAcpAuthError(error) || rateLimitEvidence(error)) throw error;
        }
      }
      if (!restored) throw new SessionUnavailable("Could not reopen the ACP session");
      session = { ...restored, sessionId: previousId };
    } else {
      session = await conn.agent.request<NewSessionResponse, NewSessionRequest>("session/new", params);
    }
    async function release(completed = false) {
      if (completed && init.agentCapabilities?.sessionCapabilities?.close && !conn.signal.aborted) {
        try {
          await conn.agent.request("session/close", { sessionId: session.sessionId }, {
            cancellationSignal: AbortSignal.timeout(1500), stopWaitingOnCancel: true,
          });
        } catch { /* still release the process if it has already gone away */ }
      }
      await close();
    }
    return { agent: conn.agent, session, signal: conn.signal, close: release };
  } catch (error) {
    await close();
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export function selector(options: SessionConfigOption[] | null | undefined, category: string) {
  const entry = options?.find(option => option.category === category || option.id === category);
  if (entry?.type !== "select") return;
  return { id: entry.id, current: entry.currentValue, values: entry.options.flatMap(o => "group" in o ? o.options : [o]) };
}

class MissingAgyError extends Error {}

export function isAcpAuthError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === -32000;
}

// Some ACP servers nest the Google Status (and RetryInfo) in JSON-RPC error.data.
// Only the redacted diagnostic is returned to clients or logs.
export function rateLimitEvidence(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "number") return;
  const details = "data" in error ? JSON.stringify(error.data) ?? "" : "";
  const evidence = error.message + " " + details;
  if (error.code === 429 || /\b(?:RESOURCE_EXHAUSTED|QUOTA_EXHAUSTED|rate limit exceeded|quota exceeded)\b/i.test(evidence) || /"code"\s*:\s*429\b/.test(details)) return evidence;
}

export function errorDetail(error: unknown) {
  if (isAcpAuthError(error)) return "Antigravity authentication required. Run agy acp --login on the router host.";
  return error instanceof Error ? redactErrorText(redactTokenLike(error.message)) : "Antigravity ACP request failed";
}

/** How long the probe waits after a model switch for agy's context-window report. Mutable for tests. */
export const acpProbeTiming = { settleMs: 200 };

/**
 * The model selector lists no context window. agy reports the selected model's as a
 * `usage_update` (`size`) after opening a session and again after a switch that changes it (never
 * for an unchanged one; measured with agy 1.5.26). So the probe walks the selector and reads each
 * model's window from what agy says; a model it does not report for keeps the previous size only
 * once one is known, otherwise it is left to the known-model table.
 */
async function readWindows(conn: Awaited<ReturnType<typeof openSession>>, model: NonNullable<ReturnType<typeof selector>>, reported: { size?: number }) {
  const settle = () => new Promise<void>(resolve => setTimeout(resolve, acpProbeTiming.settleMs));
  const windows = new Map<string, number>();
  await settle();
  if (reported.size) windows.set(String(model.current), reported.size);
  for (const value of model.values) {
    if (value.value === model.current) continue;
    try {
      await conn.agent.request("session/set_config_option", { sessionId: conn.session.sessionId, configId: model.id, value: value.value });
    } catch { break; }
    await settle();
    if (reported.size) windows.set(value.value, reported.size);
  }
  return windows;
}

async function readAcpModels() {
  try {
    const cwd = await createWorkspace("");
    try {
      const reported: { size?: number } = {};
      const conn = await openSession(cwd, AbortSignal.timeout(30_000), undefined, event => {
        const update = event.update;
        if (update.sessionUpdate === "usage_update" && Number.isFinite(update.size) && update.size > 0) reported.size = Math.floor(update.size);
      });
      try {
        const model = selector(conn.session.configOptions, "model");
        if (!model?.values.length) throw new Error("Antigravity ACP did not advertise a model selector. Check your agy version and login.");
        const effort = selector(conn.session.configOptions, "thought_level");
        const windows = await readWindows(conn, model, reported).catch(() => new Map<string, number>());
        const models = model.values.map((v): ProviderModel => {
          const contextWindow = windows.get(v.value) ?? knownContextWindow(v.value);
          return { id: v.value, name: v.name, ...(contextWindow ? { contextWindow } : {}), ...(v.value === model.current ? { effortLevels: effort?.values.map(e => e.value) ?? [] } : {}) };
        });
        return { ok: true, auth: "ok", models };
      } finally { await conn.close(); }
    } finally { await removeWorkspace(cwd); }
  } catch (error) {
    const errorCode = error instanceof MissingAgyError ? "agy_missing" : isAcpAuthError(error) ? "agy_login" : undefined;
    return { ok: false, auth: errorCode ? "missing" : "unreachable", models: [], error: errorDetail(error), errorCode };
  }
}

// All ACP providers use the same local CLI login. Coalesce dashboard polls and
// allow an explicit connection check to pick up a new login immediately.
let pendingProbe: ReturnType<typeof readAcpModels> | undefined;
let lastProbe: { at: number; result: Awaited<ReturnType<typeof readAcpModels>> } | undefined;
export async function probeAcp(refresh = true) {
  if (!refresh && lastProbe && Date.now() - lastProbe.at < 60_000) return lastProbe.result;
  pendingProbe ??= readAcpModels().then(result => {
    lastProbe = { at: Date.now(), result };
    return result;
  }).finally(() => { pendingProbe = undefined; });
  return pendingProbe;
}

/**
 * The last known probe result, never waiting for agy: provider status and mod options are polled
 * for every provider at once, and a CLI that stalls on startup must not hold the healthy ones for
 * the probe's 30 s. A missing or stale result (or `refresh`) starts a probe in the background.
 * `checking` marks an answer that is not current: until the first probe ends, and while a result
 * past its TTL is being checked again. A stale success is not reported as one (the CLI may have
 * lost its login since): it reads `auth: "checking"`, as the first probe does. A stale failure
 * keeps its reason.
 */
export function peekAcp(refresh = false): Awaited<ReturnType<typeof readAcpModels>> & { checking?: true } {
  const stale = !lastProbe || Date.now() - lastProbe.at >= 60_000;
  if (refresh || stale) void probeAcp(true);
  if (!lastProbe) return { ok: false, auth: "checking", models: [], checking: true };
  if (!stale) return lastProbe.result;
  return lastProbe.result.ok ? { ...lastProbe.result, ok: false, auth: "checking", checking: true } : { ...lastProbe.result, checking: true };
}
