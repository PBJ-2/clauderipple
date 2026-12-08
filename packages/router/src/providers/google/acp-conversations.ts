// A checkpoint is the exact Messages transcript the client saw. In particular the
// assistant's generated tool_use id is part of it: sibling calls cannot claim it.
import fs from "node:fs";
import path from "node:path";
import { AcpCheckpoints, checkpointExpired, expireCheckpoints, type SavedSession } from "./acp-checkpoints.ts";
import { createHash } from "node:crypto";
import type { ContentBlock, PromptResponse } from "@agentclientprotocol/sdk";
import type { AnthropicMessage } from "../chatgpt/translate.ts";
import { createWorkspace, openSession, removeWorkspace, SessionUnavailable, type Bridge } from "./acp-session.ts";
import { openToolBridge, type ClientToolCall } from "./acp-tools.ts";
import type { FunctionDeclaration } from "./translate.ts";

export function digest(value: unknown): string {
  const json = JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
  return createHash("sha256").update(json).digest("hex");
}

export function historyKey(scope: string, history: AnthropicMessage[]): string {
  const messages = history.map(({ role, content }) => {
    const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
    return [role, blocks.map(block => {
      const copy = { ...block } as Record<string, unknown>;
      delete copy.cache_control;
      return copy;
    })];
  });
  return digest([scope, messages]);
}

type TurnEvent = { text: string } | { call: ClientToolCall } | { answer: PromptResponse } | { error: unknown };

// The ACP prompt outlives the HTTP response that reports tool_use. Keep events
// ordered even when several MCP calls arrive while the client is executing one.
export class AcpTurn {
  private events: TurnEvent[] = [];
  private wake = Promise.withResolvers<void>();
  push(event: TurnEvent) {
    this.events.push(event);
    this.wake.resolve();
  }
  async next(): Promise<TurnEvent> {
    while (!this.events.length) await this.wake.promise;
    const event = this.events.shift()!;
    if (!this.events.length) this.wake = Promise.withResolvers<void>();
    return event;
  }
}

// An idle worker may still be acknowledging session/close when a new HTTP
// request claims its checkpoint, including after an adapter config refresh.
const closingWorkspaces = new Map<string, Promise<void>>();
type Transport = Awaited<ReturnType<typeof openSession>>;
export class AcpConversation {
  readonly lifetime = new AbortController();
  connection: Transport | undefined;
  bridge: Bridge | undefined;
  cwd: string | undefined;
  sessionId: string | undefined;
  turn: AcpTurn | undefined;
  waiting: { id: string; call: ClientToolCall } | undefined;
  checkpoint: string | undefined;
  saved: SavedSession | undefined;
  expiry: NodeJS.Timeout | undefined;
  private toolSchema: string;
  queuedUser: ContentBlock[] = [];

  constructor(instructions: string, tools: FunctionDeclaration[], root?: string) {
    this.instructions = instructions;
    this.tools = tools;
    this.root = root;
    this.toolSchema = digest(tools);
  }
  private readonly root: string | undefined;
  private readonly instructions: string;
  private tools: FunctionDeclaration[];

  private opening: Promise<Transport> | undefined;
  private cleanup: Promise<void> | undefined;

  async configureTools(tools: FunctionDeclaration[], allowed: string[]) {
    const schema = digest(tools);
    if (schema === this.toolSchema) return allowed;
    if (this.waiting) {
      // The blocked MCP call belongs to this bridge. While it finishes, expose
      // only tools whose current contract still matches what the agent saw.
      const active = new Map(this.tools.map(tool => [tool.name, digest(tool)]));
      return tools.filter(tool => allowed.includes(tool.name) && active.get(tool.name) === digest(tool)).map(tool => tool.name);
    }
    await this.disconnect(true);
    this.bridge?.close();
    this.bridge = undefined;
    this.tools = tools;
    this.toolSchema = schema;
    return allowed;
  }

  connect(signal: AbortSignal) {
    this.opening = this.open(signal).finally(() => { this.opening = undefined; });
    return this.opening;
  }

  private async open(signal: AbortSignal) {
    if (this.cwd) await closingWorkspaces.get(this.cwd);
    signal.throwIfAborted();
    if (this.connection && !this.connection.signal.aborted) return this.connection;
    if (this.connection) await this.disconnect();
    if (this.waiting) throw new SessionUnavailable("Lost the ACP prompt waiting for a tool");
    this.cwd ??= await createWorkspace(this.instructions, this.root);
    signal.throwIfAborted();
    if (!this.bridge && this.tools.length) {
      this.bridge = await openToolBridge(this.tools, call => {
        if (this.turn) this.turn.push({ call });
        else call.reply({ type: "tool_result", tool_use_id: "", content: "No active client turn.", is_error: true });
      });
    }
    const conn = await openSession(this.cwd, signal, this.bridge, ({ sessionId, update }) => {
      if (sessionId === this.sessionId && update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") this.turn?.push({ text: update.content.text });
    }, this.sessionId);
    this.sessionId = conn.session.sessionId;
    this.connection = conn;
    signal.throwIfAborted();
    return conn;
  }

  prompt(prompt: ContentBlock[]) {
    const turn = new AcpTurn();
    this.turn = turn;
    this.connection!.agent.request("session/prompt", { sessionId: this.sessionId!, prompt })
      .then(answer => turn.push({ answer }), error => turn.push({ error }));
    return turn;
  }

  async disconnect(completed = false) {
    const conn = this.connection;
    this.connection = undefined;
    await conn?.close(completed);
  }

  dispose(preserveWorkspace = false) {
    if (this.cleanup) return this.cleanup;
    const cwd = this.cwd;
    this.cleanup = this.release(preserveWorkspace);
    if (cwd) {
      const cleanup = this.cleanup.finally(() => {
        if (closingWorkspaces.get(cwd) === cleanup) closingWorkspaces.delete(cwd);
      });
      this.cleanup = cleanup;
      closingWorkspaces.set(cwd, cleanup);
    }
    return this.cleanup;
  }

  private async release(preserveWorkspace: boolean) {
    clearTimeout(this.expiry);
    this.lifetime.abort(new Error("ACP session closed"));
    this.turn?.push({ error: this.lifetime.signal.reason });
    this.turn = undefined;
    this.waiting = undefined;
    await this.opening?.catch(() => {});
    await this.disconnect(preserveWorkspace);
    this.bridge?.close();
    if (this.cwd && !preserveWorkspace) await removeWorkspace(this.cwd);
  }
}

// Keep a limited number of idle workers warm. A completed session that goes
// cold keeps its private workspace and id for resume/load. A blocked MCP call
// belongs to its live worker and cannot be resumed after that worker exits.
const IDLE_MS = 10 * 60_000;
const acpRoot = (home: string) => path.join(home, "acp-sessions");
/** Where a provider's ACP workspaces and checkpoints live. */
export const acpSessionsDirectory = (home: string, provider: string) => path.join(acpRoot(home), digest(provider));
/** Delete a removed provider's workspaces, checkpoints and the system instructions they hold. */
export function removeAcpSessions(home: string, provider: string) {
  return fs.promises.rm(acpSessionsDirectory(home, provider), { recursive: true, force: true });
}
/** At start: delete what providers removed while the router was down left behind. */
export async function pruneAcpSessions(home: string, providers: string[]) {
  const keep = new Set(providers.map(provider => digest(provider)));
  const entries = await fs.promises.readdir(acpRoot(home)).catch(() => [] as string[]);
  await Promise.all(entries.filter(entry => /^[0-9a-f]{64}$/.test(entry) && !keep.has(entry))
    .map(entry => fs.promises.rm(path.join(acpRoot(home), entry), { recursive: true, force: true })));
}
/** At start and periodically: delete the expired checkpoints of configured providers, used or not. */
export async function expireAcpSessions(home: string, providers: string[]) {
  await Promise.all(providers.map(provider => expireCheckpoints(acpSessionsDirectory(home, provider))));
}
export class AcpConversations {
  private readonly all = new Set<AcpConversation>();
  private store: AcpCheckpoints | undefined;
  private readonly directory: string;
  private readonly warn: (message: string) => void;
  private restored: Map<string, SavedSession> | undefined;
  /** "purge": the provider was removed, so its workspaces go, each live worker's once it has. */
  private closing: false | "retire" | "purge" = false;
  constructor(home: string, provider: string, warn: (message: string) => void) {
    this.warn = warn;
    this.directory = acpSessionsDirectory(home, provider);
  }
  private init() {
    if (!this.restored) {
      const store = new AcpCheckpoints(this.directory);
      try {
        this.restored = store.read();
        this.store = store;
      } catch { this.restored = new Map(); } // A read-only home can still keep live sessions.
    }
    // A long-running router expires checkpoints too, not only the next start's read().
    const now = Date.now();
    for (const [cwd, saved] of this.restored) {
      if (!checkpointExpired(saved, now)) continue;
      this.restored.delete(cwd);
      void removeWorkspace(cwd).catch(() => this.warn("ACP checkpoint cleanup failed"));
    }
  }
  canWaitForTool() {
    return [...this.all].filter(session => session.waiting).length < 32;
  }
  take(key: string, instructions: string, tools: FunctionDeclaration[], resultId?: string) {
    this.init();
    const matches = [...this.all].filter(c => c.checkpoint === key && c.waiting?.id === resultId);
    const cold = resultId ? [] : [...this.restored!].filter(([, c]) => c.key === key);
    if (matches.length + cold.length !== 1) return undefined;
    let session = matches[0];
    if (!session) {
      const [cwd, data] = cold[0]!;
      this.restored!.delete(cwd);
      try { this.store!.claim(cwd, key); } catch { return undefined; }
      session = this.create(instructions, tools);
      session.cwd = cwd;
      session.sessionId = data.sessionId;
    } else if (session.saved) {
      try { this.store!.claim(session.cwd!, key); } catch {
        this.all.delete(session);
        void session.dispose(true).catch(() => this.warn("ACP worker cleanup failed"));
        return undefined;
      }
      session.saved = undefined;
    }
    clearTimeout(session.expiry);
    session.checkpoint = undefined;
    return session;
  }
  create(instructions: string, tools: FunctionDeclaration[]) {
    this.init();
    const session = new AcpConversation(instructions, tools, this.store?.root);
    this.all.add(session);
    return session;
  }
  park(session: AcpConversation, key: string) {
    if (!this.all.has(session)) return;
    if (!session.waiting && this.store && session.cwd && session.sessionId) {
      try {
        const data = { sessionId: session.sessionId, key, at: Date.now() };
        this.store.save(session.cwd, data);
        session.saved = data;
      } catch { /* the live worker can still serve the next request */ }
    }
    // Insertion order is the idle eviction order. Never evict an active request.
    this.all.delete(session);
    this.all.add(session);
    session.checkpoint = key;
    if (this.closing) {
      this.retire(session);
      return;
    }
    if (session.waiting) {
      // An approval or a long-running client tool can outlive the warm-worker
      // window. Keep its original prompt until the MCP connection actually ends.
      const pending = session.waiting.call;
      const lost = () => {
        if (session.checkpoint && session.waiting?.call === pending) this.retire(session);
      };
      if (pending.signal.aborted) lost();
      else pending.signal.addEventListener("abort", lost, { once: true });
      return;
    }
    session.expiry = setTimeout(() => this.retire(session), IDLE_MS).unref();
    const idle = [...this.all].filter(c => c.checkpoint && !c.waiting);
    if (idle.length > 8) this.retire(idle[0]!);
  }
  private retire(session: AcpConversation) {
    const keep = !!session.saved && this.closing !== "purge";
    if (keep && session.cwd) this.restored!.set(session.cwd, session.saved!);
    void this.dispose(session, keep).catch(() => this.warn("ACP worker cleanup failed"));
  }
  drop(session: AcpConversation) {
    // This runs from the response's finally block: cleanup must not replace its outcome.
    return this.dispose(session, false).catch(() => this.warn("ACP workspace cleanup failed; response preserved"));
  }
  private dispose(session: AcpConversation, preserveWorkspace: boolean) {
    this.all.delete(session);
    return session.dispose(preserveWorkspace);
  }
  /**
   * Retire these workers without cutting a reply: idle ones go now, a worker serving a request when
   * that request ends. `purge` (the provider was removed) also deletes every workspace and
   * checkpoint it had: those no worker holds now, and each worker's own as it is retired. Nothing
   * is deleted by directory later, because the provider can come back under the same name meanwhile
   * and a newer adapter's workspaces would share it. `close` is for shutdown, after the drain.
   */
  closeWhenIdle(purge = false) {
    const purging = purge && this.closing !== "purge";
    if (this.closing !== "purge") this.closing = purge ? "purge" : "retire";
    const held = new Set([...this.all].map(session => session.cwd));
    for (const session of [...this.all]) if (session.checkpoint) this.retire(session);
    if (purging) this.purgeUnheld(held);
  }
  private purgeUnheld(held: Set<string | undefined>) {
    this.restored = new Map();
    let entries: string[];
    try { entries = fs.readdirSync(this.directory); } catch { return; }
    for (const entry of entries) {
      const cwd = path.join(this.directory, entry);
      if (held.has(cwd)) continue;
      // A worker retired to a checkpoint may still be acknowledging session/close in it.
      void Promise.resolve(closingWorkspaces.get(cwd)).catch(() => {})
        .then(() => fs.promises.rm(cwd, { recursive: true, force: true }))
        .catch(() => this.warn("ACP session cleanup failed"));
    }
  }
  async close() {
    const all = [...this.all];
    this.all.clear();
    await Promise.all(all.map(session => session.dispose(!!session.saved)));
  }
}
