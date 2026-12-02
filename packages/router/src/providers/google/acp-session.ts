import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import type { ClientContext, NewSessionRequest, NewSessionResponse, SessionConfigOption, SessionNotification } from "@agentclientprotocol/sdk";
import { VERSION } from "../../version.ts";
import type { ProviderModel } from "../../config.ts";
import { redactErrorText, redactTokenLike } from "../../redact.ts";
import type { openToolBridge } from "./acp-tools.ts";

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

export type Bridge = Awaited<ReturnType<typeof openToolBridge>>;
type SessionWork<T> = (agent: ClientContext, session: NewSessionResponse) => Promise<T>;

export async function withSession<T>(instructions: string, signal: AbortSignal, bridge: Bridge | undefined, update: (event: SessionNotification) => void, work: SessionWork<T>): Promise<T> {
  const { ClientApp, ndJsonStream, PROTOCOL_VERSION } = await import("@agentclientprotocol/sdk");
  signal.throwIfAborted();
  const cli = findAgy();
  if (!cli) throw new MissingAgyError("Install Antigravity CLI (agy) on the router host, then run agy acp --login.");
  const cwd = await fs.promises.mkdtemp(path.join(os.tmpdir(), "clauderipple-acp-"));
  try {
    const dir = path.join(cwd, ".agents", "agents", AGENT);
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(path.join(dir, "agent.md"), AGENT_FILE + "\n" + instructions);
    const child = spawn(cli, ["acp", "--agent", AGENT, "--sandbox", "--include-default-customizations=false", ...(bridge ? ["--process-per-session"] : [])], {
      cwd, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
    });
    const app = new ClientApp()
      .onRequest("session/request_permission", ({ params }) => {
        const option = bridge?.allows(params.toolCall.title) && params.options.find(o => o.kind === "allow_once");
        return { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } };
      })
      .onNotification("session/update", ({ params }) => update(params));
    const conn = app.connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
    const abort = () => conn.close(signal.reason);
    const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
    child.once("error", err => conn.close(err));
    child.stdin.on("error", err => conn.close(err));
    signal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      const init = await conn.agent.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: AGENT, version: VERSION } });
      if (init.protocolVersion !== PROTOCOL_VERSION) throw new Error("Unsupported Antigravity ACP protocol version.");
      const session = await conn.agent.request<NewSessionResponse, NewSessionRequest>("session/new", { cwd, mcpServers: bridge ? [bridge.mcp] : [] });
      return await work(conn.agent, session);
    } finally {
      signal.removeEventListener("abort", abort);
      conn.close();
      child.stdin.end();
      child.kill();
      const force = setTimeout(() => child.kill("SIGKILL"), 1500);
      try { await closed; } finally { clearTimeout(force); }
    }
  } finally {
    await fs.promises.rm(cwd, { recursive: true, force: true });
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

export function errorDetail(error: unknown) {
  if (isAcpAuthError(error)) return "Antigravity authentication required. Run agy acp --login on the router host.";
  return error instanceof Error ? redactErrorText(redactTokenLike(error.message)) : "Antigravity ACP request failed";
}

async function readAcpModels() {
  try {
    const models = await withSession("", AbortSignal.timeout(30_000), undefined, () => {}, async (_, session) => {
      const model = selector(session.configOptions, "model");
      if (!model?.values.length) throw new Error("Antigravity ACP did not advertise a model selector. Check your agy version and login.");
      const effort = selector(session.configOptions, "thought_level");
      return model.values.map((v): ProviderModel => ({ id: v.value, name: v.name, ...(v.value === model.current ? { effortLevels: effort?.values.map(e => e.value) ?? [] } : {}) }));
    });
    return { ok: true, auth: "ok", models };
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
