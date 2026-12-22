// One HTTP server: the PWA's files, and one WebSocket that carries everything else. Keeping all
// traffic on the socket is the relay seam: a relay later forwards this one stream (encrypted)
// and nothing about the app changes.
import fs from "node:fs";
import http from "node:http";
import module from "node:module";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import { tokenMatches } from "./config.ts";
import { clientEvent, clientEvents, clientFeatures, undrawn, clientSessions, settingsResponse } from "./client-compat.ts";
import { chunkFrames } from "./chunks.ts";
import type { Phone } from "./local-control.ts";
import { browse, macConsent, makeFolder, recentFolders } from "./folders.ts";
import { listSessionFolder, readSessionFolderFile } from "./session-folder.ts";
import type { RecentSource } from "./folders.ts";
import { diffScope, diffView } from "./diff.ts";
import { gitInfo } from "./worktree.ts";
import { ATTACHMENT_CAP, CHUNK_MESSAGE_MAX, FRAME_CAP, PING_MS, SLOW_STALE_MS, STALE_MS } from "./protocol.ts";
import type { BlobChunk, ClientMsg, EngineCompatibility, HostInfo, HostMsg, ProviderGroup, ReqOp, RippleStatus, SessionActivity, SessionEvent, SessionSummary, ToolActivity } from "./protocol.ts";
import { SEEN_MS, SLOW_VISIBLE_MS, VISIBLE_MS } from "./push.ts";
import type { Notifier } from "./push.ts";
import { OutcomeUnknownError } from "./receipts.ts";
import { WithdrawnError } from "./queue.ts";
import { rippleStatus } from "./router.ts";
import type { RouterClient } from "./router.ts";
import type { Sessions } from "./sessions.ts";
import type { ActivityChange, ActivityStore } from "./activity-projection.ts";

/** Stop writing to a client whose socket has this much queued; its pump resumes when it drains. */
const HIGH_WATER = 1024 * 1024;
/** A reconnecting client further behind than this many bytes of events gets the tail instead of a replay, marked as a
 * continuation of its epoch (`tail.keepThrough`) so it keeps its rows. It was 4 frames (~1 MB), and the phone replaced
 * its whole history with the tail: the rows above and the reading place vanished (2026-12-18). */
const CATCHUP_BYTES = 4 * 1024 * 1024;
/** Ordinary events wait this long for company, so a burst of them is one `events` frame, not one per event. */
const BATCH_MS = 80;
/** Sent at once, with nothing held back: a permission request the phone must answer, and the decision that clears it. */
const URGENT_EVENTS: ReadonlySet<SessionEvent["kind"]> = new Set(["permission", "permission_decided"]);
/** A failure's machine code for the phone (`desktop_busy`, `desktop_approval_local`, `settings_blocked`, ...), or undefined: other codes are internal. */
const machineCode = (e: unknown): string | undefined => {
  const code = (e as { code?: unknown }).code;
  return typeof code === "string" && (code.startsWith("desktop_") || code === "settings_blocked") ? code : undefined;
};
/** `/api/limits` makes the router read each provider's quota; once a minute is plenty for percentages. */
const LIMITS_MS = 60_000;
const BLOB_CHUNK_CHARS = 60_000;
/** A session's status line goes to list watchers at most this often; the newest one always follows (activityV1). */
const ACTIVITY_LIST_MS = 100;
/** Held activity waits behind open event windows (BATCH_MS each) at most this long. */
const ACTIVITY_HOLD_MS = 1_000;

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".ts": "text/javascript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json",
};

export const CSP = "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'";
const require = module.createRequire(import.meta.url);
/** Published path → file, for what the PWA loads from outside web/. The relay's build serves the same paths. */
export const SHARED: Record<string, (pkgDir: string) => string> = {
  "src/protocol.ts": (pkg) => path.join(pkg, "src", "protocol.ts"),
  "src/chunks.ts": (pkg) => path.join(pkg, "src", "chunks.ts"),
  "src/tool-details.ts": (pkg) => path.join(pkg, "src", "tool-details.ts"),
  "src/wrap-up.ts": (pkg) => path.join(pkg, "src", "wrap-up.ts"),
  "src/settings-notice.ts": (pkg) => path.join(pkg, "src", "settings-notice.ts"),
  "src/e2ee.ts": (pkg) => path.join(pkg, "src", "e2ee.ts"),
  "vendor/nacl-fast.min.js": () => require.resolve("tweetnacl/nacl-fast.min.js"),
};

export interface ServerOptions {
  listen: string;
  port: number;
  token: string;
  webDir: string;
  sessions: Sessions;
  /** `limits` and `modSettings` feed `HostInfo.ripple`; a router without them just leaves it out.
   * `setEffortAuto` is the one write a phone may ask for (`op: "effort_auto"`). */
  router: Pick<RouterClient, "models" | "status"> & Partial<Pick<RouterClient, "limits" | "modSettings" | "setEffortAuto">>;
  hostName: string;
  version: string;
  recentCli: () => Promise<RecentSource[]>;
  log?: (line: string) => void;
  push?: Pick<Notifier, "subscribe" | "unsubscribe"> & { publicKey: string };
  expoPush?: { subscribe(clientId: string, token: string, lang: "ko" | "en", platform?: "ios" | "android", key?: string): void; unsubscribe(clientId: string): void };
  local?: { handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> };
  pushDevices?: () => string[];
  clearPush?: () => void;
  now?: () => number;
  /** Live activity (activityV1, activity-projection.ts): the status line each listed session carries, and what an attach starts from. */
  activity?: Pick<ActivityStore, "activity" | "snapshot">;
}

/**
 * A phone connection: a `ws` socket on the direct path, or a decrypted channel through the relay
 * (relay.ts). Both carry the same JSON frames, so everything below is the same for either.
 */
export interface Peer {
  readonly readyState: number;
  readonly OPEN: number;
  readonly bufferedAmount: number;
  send(text: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: "message" | "close" | "error", fn: (data?: unknown) => void): unknown;
}

interface Client {
  ws: Peer;
  authed: boolean;
  /** the phone's own id from hello: one push subscription per device */
  clientId: string;
  /** when the socket (direct or relayed channel) opened, for the `[ready]` timing */
  openedAt: number;
  /** last time this client said the app is visible; 0 once it said hidden */
  visibleAt: number;
  lastRx: number;
  /** session → log epoch and last seq sent to this client */
  attached: Map<string, { epoch: string; seq: number }>;
  pumping: Set<string>;
  /** session → a tail waiting for the socket to drain, and the continuation it was asked to be (`sendTail`'s keepThrough), kept with the epoch it was asked for */
  pendingTail: Map<string, { epoch: string; keepThrough?: number }>;
  retries: Map<string, ReturnType<typeof setTimeout>>;
  /** session → the timer of the window holding its ordinary events (BATCH_MS) */
  batches: Map<string, ReturnType<typeof setTimeout>>;
  /** The session list waiting for a backed-up connection to drain. */
  sessionsRetry: ReturnType<typeof setTimeout> | null;
  features: ReturnType<typeof clientFeatures>;
  /** Live activity held back while the connection is backed up (or its transcript is still owed): per session, the
   * newest state of each changed row, and whether the client's rows are to be replaced (`reset`). Sent once it drains. */
  activityOut?: Map<string, { tools: Map<string, ToolActivity>; reset: boolean }>;
  activityRetry?: ReturnType<typeof setTimeout> | null;
  /** when the oldest activity still held was held */
  activityHeldAt?: number;
  /** per session, the status line the last activity frame sent to this client carried (lineKey) */
  activityLines?: Map<string, string>;
}

/** A status line as a client holds it: everything but the time it was read at (`at`), which every read renews. */
function lineKey(activity: SessionActivity | null): string {
  if (!activity) return "null";
  const { at: _at, ...line } = activity;
  return JSON.stringify(line);
}

export class HostServer {
  private opts: ServerOptions;
  private http: http.Server;
  private wss: WebSocketServer;
  private clients = new Set<Client>();
  private localHttp: http.Server | null = null;
  private refreshing = false;
  private handling = 0;

  /** Atomic on the host's event loop: no accepted command or queued turn can race this reservation. */
  prepareRefresh(): boolean {
    if (this.refreshing || this.handling || !this.opts.sessions.prepareRefresh()) return false;
    this.refreshing = true;
    return true;
  }
  private lastSeen = new Map<string, number>();

  phones(): Phone[] {
    const push = new Set(this.opts.pushDevices?.() ?? []);
    const phones = new Map<string, Phone>([...push].map(clientId => [clientId, { clientId, connected: false, lastSeen: this.lastSeen.get(clientId) ?? null, push: true }]));
    for (const c of this.clients) {
      if (!c.authed || !c.clientId || c.ws.readyState !== c.ws.OPEN) continue;
      const prior = phones.get(c.clientId);
      phones.set(c.clientId, { clientId: c.clientId, connected: true, lastSeen: Math.max(prior?.lastSeen ?? 0, c.lastRx), push: push.has(c.clientId) });
    }
    return [...phones.values()];
  }

  rotateToken(token: string): void {
    this.opts.token = token;
    for (const c of this.clients) {
      if (!c.authed) continue;
      c.authed = false;
      c.attached.clear();
      c.ws.terminate();
      this.clients.delete(c);
    }
    this.syncWatches();
    this.uploads.clear();
    this.seenAt.clear();
    this.lastSeen.clear();
    this.opts.clearPush?.();
  }
  private stripped = new Map<string, { mtime: number; body: string }>();
  private models: { at: number; data: ProviderGroup[] } | null = null;
  private uploads = new Map<string, { data: string; at: number }>();
  private hostInfo: HostInfo;
  private limitsBody: unknown = null;
  private limitsAt = -Infinity;
  private timers: ReturnType<typeof setInterval>[] = [];
  private sessionsTimer: ReturnType<typeof setTimeout> | null = null;
  /** session → last time a connected phone looked at it (attach, or visible presence while
   * attached). Push goes out only when nobody looked in the last SEEN_MS (Paseo's
   * agent-attention-policy PRESENCE_THRESHOLD_MS, 180 s). */
  private seenAt = new Map<string, number>();

  constructor(opts: ServerOptions) {
    this.opts = opts;
    const desktopProblem = opts.sessions.desktopProblem?.();
    const canWriteAuto = typeof opts.router.setEffortAuto === "function";
    this.hostInfo = { name: opts.hostName, version: opts.version, routerOk: true, queue: true,
      capabilities: { sessionFiles: true, folderFiles: true, diffScope: true, slowHeartbeat: true, markDoneV1: true, sideChatV1: true, boardV1: true, ...(canWriteAuto ? { effortAuto: true } : {}) },
      ...(desktopProblem ? { desktopProblem } : {}) };
    this.http = http.createServer((req, res) => this.serve(req, res));
    this.wss = new WebSocketServer({ noServer: true, maxPayload: FRAME_CAP });
    this.http.on("upgrade", (req, socket, head) => {
      if (new URL(req.url ?? "/", "http://x").pathname !== "/ws" || !this.sameOrigin(req)) { socket.destroy(); return; }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.connected(ws));
    });
  }

  /** A page on another origin in this machine's browser must not drive the socket, token or not. */
  private sameOrigin(req: http.IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (!origin) return true;
    try { return new URL(origin).host === req.headers.host; } catch { return false; }
  }

  /** True while a connected phone reported the app visible within its own window: then nobody needs a push. */
  someoneLooking(): boolean {
    const now = this.now();
    for (const c of this.clients) if (c.authed && c.visibleAt > 0 && now - c.visibleAt < this.visibleMs(c) && c.ws.readyState === c.ws.OPEN) return true;
    return false;
  }

  /** True while a connected phone looked at this session in the last SEEN_MS: then it needs no push. */
  sessionSeenRecently(session: string): boolean {
    return this.now() - (this.seenAt.get(session) ?? 0) < SEEN_MS;
  }

  /**
   * A client that understood the slow cadence (hello's `slowHeartbeat`) reports presence every
   * SLOW_PING_MS and is silent between checks, so its silence and its visibility get three beats
   * of room; every other client keeps the PING_MS-based windows.
   */
  private idleMs(c: Client): number { return c.features.has("slowHeartbeat") ? SLOW_STALE_MS : STALE_MS; }
  private visibleMs(c: Client): number { return c.features.has("slowHeartbeat") ? SLOW_VISIBLE_MS : VISIBLE_MS; }

  private markSeen(c: Client, session: string): void {
    if (!c.authed || c.visibleAt <= 0 || this.now() - c.visibleAt >= this.visibleMs(c)) return;
    this.seenAt.set(session, this.now());
    if (this.seenAt.size > 500) {
      const cutoff = this.now() - SEEN_MS;
      for (const [id, at] of this.seenAt) if (at < cutoff) this.seenAt.delete(id);
    }
  }

  private syncWatches(): void {
    const ids = new Set<string>();
    for (const c of this.clients) if (c.authed && c.ws.readyState === c.ws.OPEN) for (const id of c.attached.keys()) ids.add(id);
    this.opts.sessions.watchAttached(ids);
  }

  private now(): number { return (this.opts.now ?? Date.now)(); }

  private desktopTicks = 0;

  private pollDesktop(): void {
    // The desktop poll runs on its own timer even with no phone connected, so a Mac session that
    // finishes while nobody watches still appends its result — and the push for it goes out. Each
    // tick also asks Remote Control for every live Mac session's state over the network. Only
    // when no phone is looking AND none is attached may it slow to every fifth tick (15 s).
    // Hidden attached timelines still need the 3 s fallback when file notifications are lost.
    const attached = [...this.clients].some(c => c.authed && c.ws.readyState === c.ws.OPEN && c.attached.size > 0);
    if (!attached && !this.someoneLooking() && this.desktopTicks++ % 5 !== 0) return;
    void this.opts.sessions.pollDesktop().catch(error => {
      this.opts.log?.(`desktop poll failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.http.once("error", reject);
      this.http.listen(this.opts.port, this.opts.listen, () => {
        this.http.off("error", reject);
        this.timers.push(setInterval(() => this.reapStale(), PING_MS));
        this.timers.push(setInterval(() => void this.checkRouter(), 15_000));
        this.timers.push(setInterval(() => this.pollDesktop(), 3000));
        this.timers.push(setInterval(() => { if (!this.refreshing) this.opts.sessions.pollQueued(); }, 1000));
        // Attached sessions whose transcript watch is down: a 1 s tail instead of the 3 s poll (no-op with no phone).
        this.timers.push(setInterval(() => this.opts.sessions.tailUnwatched(), 1000));
        void this.checkRouter();
        resolve();
      });
    });
    // A specific LAN/Tailscale/IPv6 bind does not receive 127.0.0.1 traffic. Keep its public
    // interface unchanged and add only a loopback control listener on the same port.
    if (this.opts.local && this.opts.listen !== "127.0.0.1" && this.opts.listen !== "localhost" && this.opts.listen !== "0.0.0.0" && this.opts.listen !== "::") {
      const local = http.createServer((req, res) => {
        try {
          const pathname = new URL(req.url ?? "/", "http://local").pathname;
          if (!pathname.startsWith("/local/")) { res.writeHead(404).end(); return; }
        } catch { res.writeHead(400).end(); return; }
        this.serve(req, res);
      });
      this.localHttp = local;
      try {
        await new Promise<void>((resolve, reject) => {
          local.once("error", reject);
          local.listen(this.address().port, "127.0.0.1", () => { local.off("error", reject); resolve(); });
        });
      } catch (error) { await this.close(); throw error; }
    }
  }

  close(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    if (this.sessionsTimer) clearTimeout(this.sessionsTimer);
    this.sessionsTimer = null;
    // Events still held in a window go out before the sockets close. A phone that misses them replays by seq on reconnect.
    // The host shuts the sessions (and their logs) down first, so a flush can find its log closed: that window is
    // dropped here, never the shutdown — the events are on disk and replay on reconnect.
    for (const c of this.clients) for (const session of [...c.batches.keys()]) {
      try { this.pumpNow(c, session); } catch { /* log already closed; replayed by seq on reconnect */ }
    }
    for (const c of this.clients) { c.attached.clear(); c.ws.terminate(); }
    this.syncWatches();
    return Promise.all([this.http, this.localHttp].filter((server): server is http.Server => server !== null)
      .map(server => new Promise<void>(resolve => server.close(() => resolve())))).then(() => {});
  }

  address(): { port: number } { return this.http.address() as { port: number }; }

  // ---- session events in, frames out ---------------------------------------------------------

  /**
   * Called for every appended event: push it to every client attached to that session. An ordinary event waits
   * up to BATCH_MS, so a burst leaves as one frame. A permission request or decision, or a call that names no
   * event, goes now; whatever the window held goes first, because pump sends from the client's cursor in seq order.
   */
  onEvent(session: string, event?: SessionEvent, coalesced = false): void {
    const snapshot = this.opts.sessions.summaryOf(session)?.origin === "desktop";
    // Mod words have already waited for company, even when they share an RC key.
    const urgent = !event || coalesced || URGENT_EVENTS.has(event.kind);
    // A snapshot log keeps its epoch while the transcript only grows, so a phone already on that
    // epoch is sent just the new events; only a rebuilt snapshot (new epoch) restarts from its tail.
    let epoch: string | undefined;
    if (snapshot) { try { epoch = this.opts.sessions.log(session).epoch; } catch { /* attach below says why */ } }
    for (const c of this.clients) {
      if (!c.authed || !c.attached.has(session)) continue;
      if (snapshot && c.attached.get(session)?.epoch !== epoch) this.attach(c, session, undefined, undefined);
      else if (snapshot) { this.markSeen(c, session); if (urgent) this.pumpNow(c, session); else this.pumpLater(c, session); }
      else if (urgent) this.pumpNow(c, session);
      else this.pumpLater(c, session);
    }
  }

  /** Schedules one send of the session's unsent events at the end of its window (at most one window per client and session). */
  private pumpLater(c: Client, session: string): void {
    if (c.batches.has(session)) return;
    c.batches.set(session, setTimeout(() => {
      try { this.pumpNow(c, session); }
      catch (error) { this.opts.log?.(`pump ${session} dropped: ${error instanceof Error ? error.message : String(error)}`); this.detach(c, session); }
    }, BATCH_MS));
  }

  /** Cancels the session's window, if one is open, and sends everything the client is owed, in order. */
  private pumpNow(c: Client, session: string): void {
    const timer = c.batches.get(session);
    if (timer) clearTimeout(timer);
    c.batches.delete(session);
    this.pump(c, session);
    // Live activity held behind this window goes right after it, never before it.
    if (c.activityOut?.size) this.drainActivity(c);
  }

  /** Session list changed (state, pending count, a new one). Coalesced; lists are small but frequent. */
  onSessions(): void {
    // Which sessions are published may have changed (a section hidden, a record superseded): read it again.
    this.published = null;
    if (this.sessionsTimer) return;
    this.sessionsTimer = setTimeout(() => {
      this.sessionsTimer = null;
      const msg = this.sessionList();
      if (!msg) return;
      for (const c of this.clients) if (c.authed) this.sendSessions(c, msg);
    }, 150);
  }

  /**
   * Live activity changed for a session (activity-projection.ts). Its status line goes to every `activityV1` client, so a
   * list shows it with nobody attached (at most every ACTIVITY_LIST_MS per session, the newest always last); changed tool
   * rows go only to the clients attached to that session. An older client gets neither: its list and timeline are as before.
   */
  onActivity(session: string, change: ActivityChange): void {
    const source = this.opts.activity;
    if (!source) return;
    // A session the phone's list leaves out (a hidden sidebar section, a superseded record) tells nobody what it does;
    // a phone still attached to it is sent the whole set once it is listed again (resyncShown).
    if (!this.isPublished(session)) { this.missActivity(session); return; }
    // `reset`: the rows held were another conversation's (or process's): attached clients replace theirs with the set now.
    const rows = change.reset ? source.snapshot(session).tools : change.tools;
    if (rows.length || change.reset) {
      for (const c of this.clients) if (c.authed && c.features.has("activityV1") && c.attached.has(session)) this.sendActivity(c, session, rows, !!change.reset);
    }
    if (!change.summary) return;
    if (this.activityTimers.has(session)) return;
    const wait = Math.max(0, (this.activitySentAt.get(session) ?? 0) + ACTIVITY_LIST_MS - this.now());
    const flush = (): void => {
      this.activityTimers.delete(session);
      this.activitySentAt.set(session, this.now());
      if (this.activitySentAt.size > 500) this.activitySentAt.delete(this.activitySentAt.keys().next().value!);
      if (!this.isPublished(session)) return;
      // A client whose last frame of the session already carried this line (the rows frame an attached one was just
      // sent reads the line too) is not sent it again; one with a frame of it held gets the newest line when that goes.
      const line = lineKey(source.activity(session) ?? null);
      for (const c of this.clients) {
        if (!c.authed || !c.features.has("activityV1") || c.activityOut?.has(session)) continue;
        if (c.activityLines?.get(session) === line) continue;
        this.sendActivity(c, session, [], false);
      }
    };
    if (wait === 0) { this.activityTimers.set(session, null); flush(); return; }
    this.activityTimers.set(session, setTimeout(flush, wait));
  }
  private activityTimers = new Map<string, ReturnType<typeof setTimeout> | null>();
  private activitySentAt = new Map<string, number>();
  /** The ids of the list the phones are sent, as of `at` (read again when older than a second). */
  private published: { ids: ReadonlySet<string>; at: number } | null = null;

  /** Sessions whose activity was left unsent while they were not listed: attached clients hold rows that are behind. */
  private activityMissed = new Set<string>();

  private isPublished(session: string): boolean {
    if (!this.published || this.now() - this.published.at > 1_000) {
      try { this.publish(this.opts.sessions.list().map(s => s.id)); }
      catch { return false; }
    }
    return this.published!.ids.has(session);
  }

  private publish(ids: readonly string[]): void {
    this.published = { ids: new Set(ids), at: this.now() };
    if (!this.activityMissed.size) return;
    const shown = [...this.activityMissed].filter(session => this.published!.ids.has(session));
    if (!shown.length) return;
    for (const session of shown) this.activityMissed.delete(session);
    // After the list that shows them again has gone out (listed() is building it now).
    queueMicrotask(() => this.resyncShown(shown));
  }

  private missActivity(session: string): void {
    this.activityMissed.delete(session);
    this.activityMissed.add(session);
    if (this.activityMissed.size > 500) this.activityMissed.delete(this.activityMissed.keys().next().value!);
  }

  /**
   * Sessions listed again after activity was left unsent for them: a client still attached replaces its rows with the
   * host's whole set (a reset), never merging later changes into rows that missed some.
   */
  private resyncShown(sessions: readonly string[]): void {
    const source = this.opts.activity;
    if (!source) return;
    for (const session of sessions) {
      if (!this.isPublished(session)) { this.missActivity(session); continue; }
      const tools = source.snapshot(session).tools;
      for (const c of this.clients) if (c.authed && c.features.has("activityV1") && c.attached.has(session)) this.sendActivity(c, session, tools, true);
    }
  }

  /**
   * One activity frame for a client, its status line read now. Activity is the lowest priority on the wire: while the
   * socket is above its high-water mark, or the client is still owed transcript (a pump or tail waiting to drain), the
   * frame is held, coalesced to the newest state of each row per session, and sent only once that has drained, so it
   * never delays the conversation or an approval. Once a session has frames held, later ones join them (in order).
   */
  private sendActivity(c: Client, session: string, tools: readonly ToolActivity[], reset: boolean): void {
    if (c.ws.readyState !== c.ws.OPEN) return;
    const held = c.activityOut?.get(session);
    if (!held && !this.activityBlocked(c)) {
      this.activityFrame(c, session, tools, reset);
      return;
    }
    const out = c.activityOut ??= new Map();
    if (!out.size) c.activityHeldAt = this.now();
    const entry = reset || !held ? { tools: new Map<string, ToolActivity>(), reset: reset || false } : held;
    for (const row of tools) { const key = `${row.scope}\u0000${row.id}`; entry.tools.delete(key); entry.tools.set(key, row); }
    out.delete(session);
    out.set(session, entry);
    this.retryActivity(c);
  }

  /**
   * Transcript the client is owed goes first: a full socket, a pump or tail waiting to retry, or an event window still
   * open (its events are older than the activity). A window holds activity for at most ACTIVITY_HOLD_MS, so sessions
   * that keep streaming in turn never starve it (each window that closes sends what is held right after it: pumpNow).
   */
  private activityBlocked(c: Client): boolean {
    if (c.ws.bufferedAmount >= HIGH_WATER || c.retries.size > 0 || c.pendingTail.size > 0 || c.pumping.size > 0) return true;
    return c.batches.size > 0 && (!c.activityOut?.size || this.now() - (c.activityHeldAt ?? 0) < ACTIVITY_HOLD_MS);
  }

  private retryActivity(c: Client): void {
    if (c.activityRetry) return;
    c.activityRetry = setTimeout(() => { c.activityRetry = null; this.drainActivity(c); }, 200);
  }

  /**
   * Sends what is held, once nothing owed goes before it. Visibility and attachment are read again now, not as they
   * were when the frame was held: a session hidden meanwhile sends nothing, and one the client detached from meanwhile
   * sends only its status line (its rows are for attached clients).
   */
  private drainActivity(c: Client): void {
    const out = c.activityOut;
    if (!out?.size || c.ws.readyState !== c.ws.OPEN) return;
    for (const [session, entry] of out) {
      if (this.activityBlocked(c)) { this.retryActivity(c); return; }
      out.delete(session);
      if (!this.isPublished(session)) { if (c.attached.has(session)) this.missActivity(session); continue; }
      const attached = c.attached.has(session);
      this.activityFrame(c, session, attached ? [...entry.tools.values()] : [], attached && entry.reset);
    }
  }

  /** Sends one activity frame with the status line read now, and notes the line the client now holds. */
  private activityFrame(c: Client, session: string, tools: Iterable<ToolActivity>, reset: boolean): void {
    const activity = this.opts.activity?.activity(session) ?? null;
    this.send(c, { t: "activity", session, activity, tools: [...tools], ...(reset ? { reset: true as const } : {}), at: this.now() });
    const lines = c.activityLines ??= new Map();
    lines.delete(session);
    lines.set(session, lineKey(activity));
    if (lines.size > 500) lines.delete(lines.keys().next().value!);
  }

  /** The listed sessions, each with its live status line when one is observed (stripped for older clients by clientSessions). */
  private listed(): SessionSummary[] {
    const list = this.opts.sessions.list();
    this.publish(list.map(s => s.id));
    const source = this.opts.activity;
    if (!source) return list;
    return list.map(summary => { const activity = source.activity(summary.id); return activity ? { ...summary, activity } : summary; });
  }

  private sessionList(): Extract<HostMsg, { t: "sessions" }> | null {
    try {
      return { t: "sessions", sessions: this.listed(), groups: this.opts.sessions.groups() };
    } catch (error) {
      this.opts.log?.(`session list failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /** A backed-up connection gets the list once it drains, and then only the newest one: a list per
   * change would keep the buffer full and hold the conversation's own frames behind it. */
  private sendSessions(c: Client, msg: Extract<HostMsg, { t: "sessions" }>): void {
    if (c.ws.readyState !== c.ws.OPEN) return;
    if (c.ws.bufferedAmount >= HIGH_WATER) {
      c.sessionsRetry ??= setTimeout(() => {
        c.sessionsRetry = null;
        const latest = this.sessionList();
        if (latest) this.sendSessions(c, latest);
      }, 200);
    } else this.send(c, msg);
    // A rebase can replace the log without appending an event afterward, and a snapshot can grow under its
    // own epoch (a background worker's end is appended to its parent) with no onEvent call to announce it.
    for (const [id, cursor] of c.attached) {
      const summary = msg.sessions.find(session => session.id === id);
      if (summary?.epoch && (summary.epoch !== cursor.epoch || summary.lastSeq > cursor.seq)) this.pump(c, id);
    }
  }

  private pump(c: Client, session: string): void {
    if (c.pumping.has(session)) return;
    c.pumping.add(session);
    try {
      if (c.ws.readyState !== c.ws.OPEN || !c.attached.has(session)) return;
      const log = this.opts.sessions.log(session);
      for (;;) {
        const cursor = c.attached.get(session);
        if (!cursor) break;
        const pending = c.pendingTail.get(session);
        if (pending || cursor.epoch !== log.epoch) { this.sendTail(c, session, log, pending?.epoch === log.epoch ? pending.keepThrough : undefined); break; }
        if (cursor.seq >= log.lastSeq) break;
        if (c.ws.bufferedAmount >= HIGH_WATER) { this.retryPump(c, session); break; }
        const page = log.readAfter(cursor.seq, undefined, "real", c.features.has("liveThinkingV1"));
        // Skipped (superseded) deltas can leave a page empty; the cursor still moves to the end.
        const last = page.events.length ? page.events[page.events.length - 1]!.seq : log.lastSeq;
        c.attached.set(session, { epoch: log.epoch, seq: page.more ? last : Math.max(last, log.lastSeq) });
        if (page.events.length) this.send(c, { t: "events", session, epoch: log.epoch, events: page.events, more: page.more });
        if (!page.more) break;
      }
    } finally {
      c.pumping.delete(session);
    }
  }

  private attach(c: Client, session: string, epoch: string | undefined, afterSeq: number | undefined): void {
    this.attachLog(c, session, epoch, afterSeq);
    // After the log: the live rows a client holds are replaced by the host's whole set (a reconnect may have missed some).
    const source = this.opts.activity;
    if (source && c.features.has("activityV1") && c.attached.has(session)) {
      if (this.isPublished(session)) this.sendActivity(c, session, source.snapshot(session).tools, true);
      else this.missActivity(session);
    }
  }

  private attachLog(c: Client, session: string, epoch: string | undefined, afterSeq: number | undefined): void {
    // A record folded into another (one app session, one row) is never served under its old id, whatever is still on
    // disk under it (the old conversation's transcript): the phone is sent the list, whose row for the record that
    // stays names the old id in `supersedes`, so it follows there (its movedOn), and told the old id is gone.
    const successor = this.opts.sessions.successor(session);
    if (successor) {
      const list = this.sessionList();
      if (list) this.sendSessions(c, list);
      this.send(c, { t: "error", code: "no_session", message: "no such session", session });
      return;
    }
    if (!this.opts.sessions.has(session)) { this.send(c, { t: "error", code: "no_session", message: "no such session", session }); return; }
    this.markSeen(c, session);
    // A new attach supersedes a tail still waiting for the socket: it is asked for again below with its own cursor.
    c.pendingTail.delete(session);
    // A Mac session may already have approvals waiting from before this attach (or before the
    // host's Remote Control stream connected): fetch them so no approval card is missed.
    void this.opts.sessions.syncBridge(session).catch(error => {
      this.opts.log?.(`bridge sync failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    // Starts the background restatement of a refusal recorded under older rules; returns at once. What it
    // finds is served in place by the log's reads, and reaches this phone as a live event when appended.
    this.opts.sessions.repairFiles(session);
    const started = performance.now();
    // Optional calls: a test double of Sessions may not have them.
    const warm = this.opts.sessions.logWarm?.(session) ?? false;
    const log = this.opts.sessions.log(session);
    const opened = performance.now() - started;
    const kind = warm ? "warm" : this.opts.sessions.previewing?.(session) ? "cold-preview" : "cold";
    const report = (how: string, events: number, bytes: number) =>
      this.opts.log?.(`[attach] ${session} ${kind} ${Math.round(opened)}ms ${how} events=${events} bytes=${bytes} lastSeq=${log.lastSeq}`);
    c.attached.set(session, c.attached.get(session) ?? { epoch: log.epoch, seq: 0 });
    this.syncWatches();
    if (epoch === log.epoch && afterSeq !== undefined && afterSeq > 0 && afterSeq <= log.lastSeq) {
      // Resume by seq: the phone keeps its rows and is sent exactly what it missed, unless the gap is so large that
      // replaying it would be slower than a tail (which then says it continues the phone's epoch).
      const liveThinking = c.features.has("liveThinkingV1");
      const gap = log.bytesAfter(afterSeq, CATCHUP_BYTES, liveThinking);
      if (gap <= CATCHUP_BYTES) {
        let cursor = afterSeq;
        let hasVisible = false;
        for (;;) {
          const page = log.readAfter(cursor, undefined, "real", liveThinking);
          hasVisible ||= page.events.some(event => !undrawn(event, c.features));
          if (hasVisible || !page.more) break;
          cursor = page.events.length ? page.events[page.events.length - 1]!.seq : log.lastSeq;
        }
        c.attached.set(session, { epoch: log.epoch, seq: afterSeq });
        // Already up to date: say so, or a reader showing its own saved copy cannot tell that the
        // copy is the computer's current one until something new happens.
        if (!hasVisible) {
          c.attached.set(session, { epoch: log.epoch, seq: log.lastSeq });
          this.send(c, { t: "events", session, epoch: log.epoch, events: [], more: false });
          report("current", 0, 0);
          return;
        }
        this.pump(c, session);
        report(`resume from=${afterSeq}`, log.lastSeq - afterSeq, gap);
        return;
      }
      const sent = this.sendTail(c, session, log, afterSeq);
      report(`tail keepThrough=${afterSeq}`, sent.events, sent.bytes);
      return;
    }
    const sent = this.sendTail(c, session, log);
    report("tail", sent.events, sent.bytes);
  }

  private retryPump(c: Client, session: string): void {
    if (c.retries.has(session)) return;
    c.retries.set(session, setTimeout(() => {
      c.retries.delete(session);
      // Outside any socket handler: a session that cannot be read any more must not take the host down.
      try { this.pump(c, session); }
      catch (error) { this.opts.log?.(`pump ${session} dropped: ${error instanceof Error ? error.message : String(error)}`); this.detach(c, session); }
    }, 200));
  }

  /** The client is sent nothing more of this session: its cursor and any pump or window waiting for it go. */
  private detach(c: Client, session: string): void {
    c.attached.delete(session);
    c.pendingTail.delete(session);
    const retry = c.retries.get(session);
    if (retry) clearTimeout(retry);
    c.retries.delete(session);
    const batch = c.batches.get(session);
    if (batch) clearTimeout(batch);
    c.batches.delete(session);
  }

  /**
   * Record `from` was folded into another (Sessions.converge): phones attached to `from` are sent nothing more of it, and
   * no pump retry or event window for it fires later. The next list names `from` in that record's `supersedes`, so a
   * phone that had it open follows there and attaches to it.
   */
  retire(from: string): void {
    let changed = false;
    for (const c of this.clients) {
      if (!c.attached.has(from) && !c.retries.has(from) && !c.batches.has(from) && !c.pendingTail.has(from)) continue;
      this.detach(c, from);
      changed = true;
    }
    if (changed) this.syncWatches();
  }

  /**
   * The newest page. `keepThrough`: the phone resumed this epoch from that seq and the gap was too big to replay, so the
   * tail says it continues the phone's copy (the phone merges rather than replaces). Returns what was sent.
   */
  private sendTail(c: Client, session: string, log: ReturnType<Sessions["log"]>, keepThrough?: number): { events: number; bytes: number } {
    if (c.ws.readyState !== c.ws.OPEN || !c.attached.has(session)) return { events: 0, bytes: 0 };
    if (c.ws.bufferedAmount >= HIGH_WATER) {
      // Later (from pump) with the same continuation while the log still has the epoch it was asked for: the phone's
      // copy is that epoch's, so a plain tail would make it replace rows it still holds. A newer attach or another
      // epoch drops it (attachLog, pump).
      c.pendingTail.set(session, { epoch: log.epoch, ...(keepThrough !== undefined ? { keepThrough } : {}) });
      this.retryPump(c, session);
      return { events: 0, bytes: 0 };
    }
    c.pendingTail.delete(session);
    const liveThinking = c.features.has("liveThinkingV1");
    let tail = log.tail(undefined, liveThinking);
    // A full page of live progress can otherwise leave a legacy phone with no first seq to page from.
    for (let more = 0; more < 16 && tail.hasOlder && tail.events.length && tail.events.every(event => undrawn(event, c.features)); more++) tail = log.before(tail.events[0]!.seq, undefined, liveThinking);
    c.attached.set(session, { epoch: log.epoch, seq: log.lastSeq });
    // A preview of a big transcript's end has the rest of the conversation still being read: older pages exist.
    const hasOlder = tail.hasOlder || !!this.opts.sessions.previewing?.(session);
    const msg: HostMsg = { t: "events", session, epoch: log.epoch, events: tail.events, more: false, tail: { hasOlder, ...(keepThrough !== undefined ? { keepThrough } : {}) } };
    this.send(c, msg);
    return { events: tail.events.length, bytes: Buffer.byteLength(JSON.stringify(tail.events)) };
  }

  // ---- sockets --------------------------------------------------------------------------------

  /** A phone connected, directly or through the relay; it must say hello with the token within 10 s. */
  connected(ws: Peer): void {
    const c: Client = { ws, authed: false, clientId: "", openedAt: performance.now(), visibleAt: 0, lastRx: Date.now(), attached: new Map(), pumping: new Set(), pendingTail: new Map(), retries: new Map(), batches: new Map(), sessionsRetry: null, features: new Set() };
    this.clients.add(c);
    const helloTimer = setTimeout(() => { if (!c.authed) ws.close(4001, "hello"); }, 10_000);
    ws.on("message", (data) => {
      c.lastRx = Date.now();
      let msg: ClientMsg;
      try { msg = JSON.parse(String(data)) as ClientMsg; } catch { return; }
      this.handling++;
      void this.onClient(c, msg).catch((e: Error) => this.send(c, { t: "error", code: "internal", message: e.message }))
        .finally(() => { this.handling--; });
    });
    ws.on("close", () => {
      clearTimeout(helloTimer);
      for (const timer of c.retries.values()) clearTimeout(timer);
      c.retries.clear();
      for (const timer of c.batches.values()) clearTimeout(timer);
      c.batches.clear();
      c.pendingTail.clear();
      if (c.sessionsRetry) clearTimeout(c.sessionsRetry);
      c.sessionsRetry = null;
      if (c.activityRetry) clearTimeout(c.activityRetry);
      c.activityRetry = null;
      c.activityOut?.clear();
      if (c.authed && c.clientId) this.lastSeen.set(c.clientId, c.lastRx);
      this.clients.delete(c);
      this.syncWatches();
    });
    ws.on("error", () => { /* close follows */ });
  }

  private reapStale(): void {
    const now = Date.now();
    for (const c of this.clients) if (now - c.lastRx > this.idleMs(c)) c.ws.terminate();
  }

  private send(c: Client, msg: HostMsg): void {
    if (c.ws.readyState !== c.ws.OPEN) return;
    if (msg.t === "events" || msg.t === "history") {
      const events = clientEvents(msg.events, c.features);
      // A live batch of lines this client does not draw is nothing to send (the host's cursor for it moved already).
      if (msg.t === "events" && msg.events.length && !events.length && !msg.tail) return;
      msg = { ...msg, events };
    }
    if (msg.t === "ready" || msg.t === "sessions") msg = { ...msg, sessions: clientSessions(msg.sessions, c.features) };
    const text = JSON.stringify(msg);
    const bytes = Buffer.byteLength(text);
    if (bytes > FRAME_CAP) {
      // A client that asked for chunkedFrames gets the same frame in slices of its exact bytes, so
      // a big queue, edit answer or session list arrives whole; everyone else keeps the old wire.
      // Past CHUNK_MESSAGE_MAX the message is not chunked at all: the phone's memory stays bounded.
      if (c.features.has("chunkedFrames") && bytes <= CHUNK_MESSAGE_MAX) {
        for (const chunk of chunkFrames(text, randomUUID())) {
          if (c.ws.readyState !== c.ws.OPEN) return;
          c.ws.send(JSON.stringify(chunk));
        }
        return;
      }
      // The log caps events and pages, so this means a bug; say so rather than kill the socket (Paseo #2610).
      this.opts.log?.(`frame over cap dropped: ${msg.t} ${bytes} bytes`);
      if (msg.t !== "error") this.send(c, { t: "error", code: "too_large", message: `${msg.t} frame over ${FRAME_CAP} bytes` });
      return;
    }
    c.ws.send(text);
  }

  private async onClient(c: Client, msg: ClientMsg): Promise<void> {
    if (msg.t === "ping") { this.send(c, { t: "pong", n: msg.n }); return; }
    if (!c.authed) {
      if (msg.t === "hello" && tokenMatches(this.opts.token, msg.token)) {
        const clientId = typeof msg.clientId === "string" ? msg.clientId : "";
        if (clientId && !/^[A-Za-z0-9_-]{1,100}$/.test(clientId)) {
          this.send(c, { t: "denied", reason: "token" });
          c.ws.close(4003, "denied");
          return;
        }
        c.authed = true;
        c.clientId = clientId;
        c.features = clientFeatures(msg.features);
        const hello = performance.now();
        const sessions = this.listed();
        this.send(c, { t: "ready", host: this.hostInfo, sessions, groups: this.opts.sessions.groups() });
        const ready = performance.now();
        this.opts.log?.(`[ready] ${clientId ? clientId.slice(0, 8) : "-"} hello->ready ${Math.round(ready - hello)}ms open->ready ${Math.round(ready - c.openedAt)}ms sessions=${sessions.length}`);
      } else {
        this.send(c, { t: "denied", reason: "token" });
        c.ws.close(4003, "denied");
      }
      return;
    }
    if (this.refreshing) {
      if ("reqId" in msg && msg.reqId) this.send(c, { t: "res", reqId: msg.reqId, ok: false, error: "호스트 업데이트 중입니다. 잠시 후 다시 시도해 주세요." });
      else this.send(c, { t: "error", code: "host_updating", message: "호스트 업데이트 중입니다. 잠시 후 다시 시도해 주세요.", ...("clientMsgId" in msg ? { clientMsgId: msg.clientMsgId } : {}) });
      return;
    }
    const s = this.opts.sessions;
    switch (msg.t) {
      case "hello": return;
      case "attach": this.attach(c, msg.session, msg.epoch, msg.afterSeq); return;
      case "detach": {
        this.detach(c, msg.session);
        this.syncWatches();
        return;
      }
      case "seen":
        // "Mark as read" on a list row: the person's own act on a session they need not open, so it needs no attachment.
        if (msg.explicit === true && c.features.has("boardV1")) {
          if (s.list().some(session => session.id === msg.session)) s.markSeen(msg.session);
          return;
        }
        if (c.attached.has(msg.session) && c.visibleAt > 0 && this.now() - c.visibleAt < this.visibleMs(c) && s.has(msg.session)) s.markSeen(msg.session);
        return;
      case "archive":
        try { s.setArchived(msg.session, msg.archived === true); }
        catch (e) { this.send(c, { t: "error", code: "archive", message: (e as Error).message, session: msg.session }); }
        return;
      case "unread":
        try { s.markUnread(msg.session); }
        catch (e) { this.send(c, { t: "error", code: "unread", message: (e as Error).message, session: msg.session }); }
        return;
      case "done":
        try { s.markDone(msg.session); }
        catch (e) { this.send(c, { t: "error", code: "done", message: (e as Error).message, session: msg.session }); }
        return;
      case "history": {
        if (!s.has(msg.session)) return;
        const log = s.log(msg.session);
        const mismatch = msg.epoch !== undefined && msg.epoch !== log.epoch;
        const liveThinking = c.features.has("liveThinkingV1");
        let page = mismatch ? { events: [], hasOlder: false } : log.before(msg.beforeSeq, undefined, liveThinking);
        // A page of lines this client does not draw would read as "nothing older" to it: go on to the next one.
        for (let more = 0; more < 16 && page.hasOlder && page.events.length && page.events.every(event => undrawn(event, c.features)); more++) page = log.before(page.events[0]!.seq, undefined, liveThinking);
        this.send(c, { t: "history", session: msg.session, reqId: msg.reqId, epoch: log.epoch, events: page.events, hasOlder: page.hasOlder });
        // Reading can rebuild a desktop snapshot before its watcher notices, or extend it under its own
        // epoch (a finished background worker's `done`): notify every reader whose cursor is behind it,
        // even when the requester is an older client that did not send an epoch.
        const requesterCursor = c.attached.get(msg.session);
        for (const peer of this.clients) {
          const cursor = peer.attached.get(msg.session);
          if (peer.authed && cursor && (cursor.epoch !== log.epoch || log.lastSeq > cursor.seq)) this.pump(peer, msg.session);
        }
        if (mismatch && !requesterCursor) this.attach(c, msg.session, undefined, undefined);
        else if (mismatch && requesterCursor?.epoch === log.epoch) this.sendTail(c, msg.session, log);
        return;
      }
      case "create":
        try {
          const id = await s.create(msg);
          this.send(c, { t: "ack", clientMsgId: msg.clientMsgId, session: id });
        } catch (e) {
          if (e instanceof OutcomeUnknownError) {
            this.send(c, { t: "error", code: "outcome_unknown", message: e.message, clientMsgId: msg.clientMsgId });
          } else {
            this.send(c, { t: "error", code: "create", message: (e as Error).message, clientMsgId: msg.clientMsgId });
          }
        }
        return;
      case "send": {
        const session = typeof msg.session === "string" ? msg.session.slice(0, 8).replace(/[^\w-]/g, "_") : "?";
        const item = typeof msg.clientMsgId === "string" && /^[\w-]{1,100}$/.test(msg.clientMsgId) ? msg.clientMsgId : "?";
        this.opts.log?.(`[send] recv s=${session} item=${item} sentAt=${Number.isSafeInteger(msg.sentAt) ? msg.sentAt : "-"} at=${Date.now()}`);
        try {
          const desktop = s.list().some(session => session.id === msg.session && session.origin === "desktop");
          const id = await s.orderedSend(msg.session, msg.clientMsgId, msg.text, msg.attachments, msg.behavior);
          // A message the person sends after a Stop is them carrying on: the queue goes on after it, but not past
          // a message whose delivery is unknown (resumeAfterSend). `id` is the session the message went to (a
          // session the app moved on from answers at its new id).
          s.resumeAfterSend(id);
          // The message's own echo may sit in a window; it goes before the ack, so the phone never drops the
          // optimistic bubble before the real one has arrived.
          if (c.batches.has(id)) this.pumpNow(c, id);
          const queued = s.takeQueued(id, msg.clientMsgId);
          this.send(c, { t: "ack", clientMsgId: msg.clientMsgId, session: id, ...(queued ? { queued: true as const } : {}) });
          // A phone that has the conversation open reads it again from the source the message went to. One that sent from
          // its list (a reply on the first screen) looks at no conversation: attached to it, every sign that the app is in
          // front would count as a look at this session, and its end would push nothing (SEEN_MS).
          if (desktop && id === msg.session && c.attached.has(id)) this.attach(c, id, undefined, undefined);
        } catch (e) {
          if (e instanceof WithdrawnError) {
            // Taken back out of the queue by another phone, then resent by one that lost the answer. An ack, because an
            // app that does not know `withdrawn` stops its retry on any ack; an error would leave it a retry button.
            this.send(c, { t: "ack", clientMsgId: msg.clientMsgId, session: msg.session, withdrawn: true });
          } else if (e instanceof OutcomeUnknownError) {
            this.send(c, { t: "error", code: "outcome_unknown", message: e.message, clientMsgId: msg.clientMsgId, session: msg.session });
          } else {
            // A failure with a machine code of its own (`desktop_mod_offline`, `desktop_busy`) keeps it, as decide does.
            this.send(c, { t: "error", code: machineCode(e) ?? "send", message: (e as Error).message, clientMsgId: msg.clientMsgId, session: msg.session });
          }
        }
        return;
      }
      case "decide":
        try {
          if (msg.decision !== "allow" && msg.decision !== "allow_always" && msg.decision !== "deny") throw new Error("invalid decision");
          if (msg.decision === "allow_always" && !c.features.has("scopedAlways")) throw new Error("허용 범위를 확인하려면 앱을 업데이트해 주세요. 이번 요청만 허용할 수 있습니다.");
          if (!await s.decide(msg.session, msg.id, msg.decision, msg.message, msg.answers, msg.reqId)) throw new Error("이미 처리됨");
          if (msg.reqId) this.send(c, { t: "res", reqId: msg.reqId, ok: true, data: null });
        } catch (e) {
          const code = machineCode(e);
          if (msg.reqId) this.send(c, { t: "res", reqId: msg.reqId, ok: false, error: (e as Error).message, ...(code ? { code } : {}) });
          else this.send(c, { t: "error", code: code ?? "permission", message: (e as Error).message, session: msg.session });
        }
        return;
      case "set_mode":
        try {
          const data = await s.setMode(msg.sessionId, msg.mode, msg.reqId);
          this.send(c, settingsResponse(msg.reqId, data, c.features));
        } catch (e) {
          // A refusal with a code of its own (`settings_blocked`: Remote Control is off) keeps it; the phone shows the sentence.
          const code = machineCode(e);
          this.send(c, { t: "res", reqId: msg.reqId, ok: false, error: (e as Error).message, ...(code ? { code } : {}) });
        }
        return;
      case "interrupt":
      case "set_model":
        try {
          // Stop from the phone also pauses what it queued: the person decides what goes next.
          let data = null;
          if (msg.t === "interrupt") { s.holdQueue(msg.session); await s.interrupt(msg.session); }
          else data = await s.setModel(msg.session, msg.model, msg.effort, msg.reqId);
          if (msg.reqId) this.send(c, data ? settingsResponse(msg.reqId, data, c.features) : { t: "res", reqId: msg.reqId, ok: true, data });
          else if (data && data.status !== "applied" && !c.features.has("settingsResult")) {
            const response = settingsResponse("", data, c.features);
            if (response.t === "res" && !response.ok) this.send(c, { t: "error", code: msg.t, session: msg.session, message: response.error });
          }
        } catch (e) {
          // A model change refused for Remote Control being off says so with its own code (`settings_blocked`).
          const code = msg.t === "set_model" ? machineCode(e) : undefined;
          if (msg.reqId) this.send(c, { t: "res", reqId: msg.reqId, ok: false, error: (e as Error).message, ...(code ? { code } : {}) });
          else this.send(c, { t: "error", code: msg.t, session: msg.session, message: (e as Error).message });
        }
        return;
      case "presence": c.visibleAt = msg.visible === true ? this.now() : 0; if (msg.visible === true) for (const session of c.attached.keys()) this.markSeen(c, session); return;
      case "req":
        try {
          this.send(c, { t: "res", reqId: msg.reqId, ok: true, data: await this.request(msg.op, c) });
        } catch (e) {
          // A failure that names a machine code (a busy app session, a mod that is offline) keeps it for the phone.
          const code = machineCode(e);
          this.send(c, { t: "res", reqId: msg.reqId, ok: false, error: (e as Error).message, ...(code ? { code } : {}) });
        }
        return;
    }
  }

  private async request(op: ReqOp, c: Client): Promise<unknown> {
    const s = this.opts.sessions;
    switch (op.op) {
      case "upload": {
        if (!s.has(op.session) || !/^[\w-]{1,100}$/.test(op.uploadId) || typeof op.data !== "string" || op.data.length > BLOB_CHUNK_CHARS || /[^A-Za-z0-9+/=]/.test(op.data)) throw new Error("Invalid attachment chunk.");
        for (const [key, value] of this.uploads) if (this.now() - value.at > 300_000) this.uploads.delete(key);
        const key = `${c.clientId}/${op.session}/${op.uploadId}`;
        if (!this.uploads.has(key) && this.uploads.size >= 16) throw new Error("Too many unfinished uploads. Try again later.");
        const previous = op.offset === 0 ? "" : this.uploads.get(key)?.data;
        if (previous === undefined || previous.length !== op.offset) throw new Error("Upload offset mismatch. Retry the attachment.");
        const data = previous + op.data;
        if (data.length > Math.ceil(ATTACHMENT_CAP / 3) * 4) { this.uploads.delete(key); throw new Error("Attachment exceeds 8 MB."); }
        if (!op.done) { this.uploads.set(key, { data, at: this.now() }); return null; }
        this.uploads.delete(key);
        // Every chunk already passed the alphabet check. Scan for padding once, without a
        // repeated regex group (which overflows V8's stack on ordinary multi-MB uploads).
        const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
        const paddingAt = data.indexOf("=");
        const bytes = data.length / 4 * 3 - padding;
        if (!data || data.length % 4 !== 0 || (paddingAt !== -1 && paddingAt !== data.length - padding) || bytes > ATTACHMENT_CAP) throw new Error("Invalid attachment bytes.");
        return { blob: s.log(op.session).upload(data) };
      }
      case "models": {
        if (!this.models || Date.now() - this.models.at > 30_000) this.models = { at: Date.now(), data: await this.opts.router.models() };
        return this.models.data;
      }
      /** The Mac mod's host-wide setting, not a session's effort: it reaches the mod by its own
       * poll, and the phones hear the stored value at once through a fresh `ripple` read. */
      case "effort_auto": {
        const write = this.opts.router.setEffortAuto;
        if (typeof write !== "function") throw new Error("this host cannot change the Auto setting");
        if (typeof op.on !== "boolean") throw new Error("Invalid Auto setting.");
        const effortAuto = await write.call(this.opts.router, op.on);
        await this.checkRouter();
        return { effortAuto };
      }
      case "folders": {
        const cli = await this.opts.recentCli().catch(() => []);
        return recentFolders([...s.recentSources(), ...cli]);
      }
      case "browse": return browse(op.path, op.hidden ?? false);
      case "mkdir": return { path: await makeFolder(op.parent, op.name) };
      case "git": return macConsent(op.path, () => gitInfo(op.path));
      case "commands": return s.commands(op.session);
      /** Read-only, and only below the folder the session itself works in. The path from the phone
       * is resolved against that folder and must stay there after symlinks are resolved too. */
      case "folder_list": {
        const summary = s.summaryOf(op.session);
        if (!summary) throw new Error("no such session");
        if (op.path !== undefined && (typeof op.path !== "string" || op.path.length > 512)) throw new Error("Invalid folder path.");
        return macConsent(summary.cwd, () => listSessionFolder(summary.cwd, op.path), { wait: 2500 });
      }
      case "folder_file": {
        const summary = s.summaryOf(op.session);
        if (!summary) throw new Error("no such session");
        if (typeof op.path !== "string" || !op.path || op.path.length > 512) throw new Error("Invalid folder path.");
        return macConsent(summary.cwd, () => readSessionFolderFile(summary.cwd, op.path), { wait: 2500 });
      }
      case "enqueue":
        // A taken-back id is answered, not failed: an app that does not know `withdrawn` reads the reply as "handed over"
        // and stops (the same as for an id the queue already holds); an app that does drops its message without retrying.
        try { await s.enqueue(op.session, op.clientMsgId, op.text, op.attachments ?? []); }
        catch (e) { if (e instanceof WithdrawnError) return { queued: false, withdrawn: true }; throw e; }
        return { queued: true };
      case "queue_remove": return s.removeQueued(op.session, op.id);
      case "queue_send": return { session: await s.sendQueued(op.session, op.id, { interrupt: op.interrupt === true }) };
      case "queue_resume": s.resumeQueue(op.session); return null;
      case "side_chat": return { session: await s.sideChat(op.session, op.clientMsgId, op.text) };
      case "blob": {
        if (!s.has(op.session)) throw new Error("no such session");
        const offset = op.offset ?? 0;
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid blob offset.");
        let chunk: BlobChunk | null;
        try { chunk = s.blobChunk(op.session, op.id, offset, BLOB_CHUNK_CHARS); }
        catch (error) { if (error instanceof RangeError) throw new Error("Invalid blob offset."); throw error; }
        if (chunk === null) throw new Error("no such blob");
        return chunk;
      }
      case "sub": {
        const log = s.subLog(op.session, op.sub);
        if (!log) throw new Error("no such subagent");
        const page = log.readAfter(op.afterSeq ?? 0);
        return { ...page, events: page.events.map(event => clientEvent(event, c.features)) };
      }
      /** The folder comes from the session (its record's cwd; a Claude app session's summary),
       * never from the phone, so one connection can only ever read sessions it can already see. */
      case "diff": {
        const summary = s.summaryOf(op.session);
        if (!summary) throw new Error("no such session");
        return diffView(summary.cwd, { scope: diffScope(op.scope) });
      }
      case "expo_push_subscribe":
        if (!this.opts.expoPush) throw new Error("native push is off on this host");
        if (!c.clientId) throw new Error("no device id");
        this.opts.expoPush.subscribe(c.clientId, op.token, op.lang, op.platform, op.key);
        return { ok: true };
      case "expo_push_unsubscribe":
        if (c.clientId) this.opts.expoPush?.unsubscribe(c.clientId);
        return { ok: true };
      case "push_key":
        if (!this.opts.push) throw new Error("push is off on this host");
        return { publicKey: this.opts.push.publicKey };
      case "push_subscribe":
        if (!this.opts.push) throw new Error("push is off on this host");
        if (!c.clientId) throw new Error("no device id");
        this.opts.push.subscribe(c.clientId, op.subscription, op.lang);
        return { ok: true };
      case "push_unsubscribe":
        if (c.clientId) this.opts.push?.unsubscribe(c.clientId);
        return { ok: true };
    }
  }

  private async checkRouter(): Promise<void> {
    const st = await this.opts.router.status();
    const ripple = st.ok ? await this.readRipple() : undefined;
    // Copied only after the last await: a copy taken before it would put back a desktopProblem
    // that setDesktopProblem cleared (or drop one it set) while we waited (#121).
    const next: HostInfo = { ...this.hostInfo, routerOk: st.ok, ...(st.problem ? { routerProblem: st.problem } : {}) };
    if (!st.problem) delete next.routerProblem;
    if (ripple) next.ripple = ripple; else delete next.ripple;
    // `at` moves on every read; only a change a phone could see is worth a message.
    const shown = (r: RippleStatus | undefined): string => JSON.stringify(r && { ...r, at: 0 });
    if (next.routerOk === this.hostInfo.routerOk && next.routerProblem === this.hostInfo.routerProblem && shown(next.ripple) === shown(this.hostInfo.ripple)) return;
    this.setHostInfo(next);
  }

  /**
   * The mod's mode and effort range every check, the provider limits at most once a minute (the
   * router asks each provider's own API for them). A failed limits read keeps the last good body;
   * without mod settings there is nothing to say and `ripple` is left out.
   */
  private async readRipple(): Promise<RippleStatus | undefined> {
    const { limits, modSettings } = this.opts.router;
    if (!limits || !modSettings) return undefined;
    const now = (this.opts.now ?? Date.now)();
    if (now - this.limitsAt >= LIMITS_MS) {
      this.limitsAt = now;
      try { this.limitsBody = await limits.call(this.opts.router); } catch { /* keep the last good body */ }
    }
    try { return rippleStatus(this.limitsBody, await modSettings.call(this.opts.router), now); } catch { return undefined; }
  }

  /** Sessions says Claude app sessions became unreachable (the Mac's login) or reachable again. */
  setDesktopProblem(problem: string | null): void {
    if ((problem ?? undefined) === this.hostInfo.desktopProblem) return;
    const next: HostInfo = { ...this.hostInfo, ...(problem ? { desktopProblem: problem } : {}) };
    if (!problem) delete next.desktopProblem;
    this.setHostInfo(next);
  }

  /** The engine-contract check finished (host start, or the engine rewrote its declarations). Advisory; the phone only shows it. */
  setEngineCompatibility(info: EngineCompatibility | null): void {
    // `checkedAt` moves on every check; only a change a phone could see is worth a message.
    const shown = (value: EngineCompatibility | null | undefined): string => value ? JSON.stringify({ ...value, checkedAt: 0 }) : "";
    if (shown(info) === shown(this.hostInfo.engineCompatibility)) return;
    const next: HostInfo = { ...this.hostInfo, ...(info ? { engineCompatibility: info } : {}) };
    if (!info) delete next.engineCompatibility;
    this.setHostInfo(next);
  }

  private setHostInfo(next: HostInfo): void {
    this.hostInfo = next;
    for (const c of this.clients) if (c.authed) this.send(c, { t: "host", host: next });
  }

  // ---- the PWA --------------------------------------------------------------------------------

  /** Never throws: a malformed path is a 400, anything else unexpected a logged 500. */
  private serve(req: http.IncomingMessage, res: http.ServerResponse): void {
    try {
      this.serveInner(req, res);
    } catch (error) {
      this.opts.log?.(`http serve failed: ${error instanceof Error ? error.message : String(error)}`);
      try { res.writeHead(500).end(); } catch { /* the socket is already gone */ }
    }
  }

  private serveInner(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname.startsWith("/local/")) {
      if (!this.opts.local) { res.writeHead(404).end(); return; }
      void this.opts.local.handle(req, res).catch(() => {
        // Never log a local request, body or exception: pairing responses contain credentials.
        if (!res.headersSent) res.writeHead(500).end();
        else res.destroy();
      });
      return;
    }
    if (url.pathname === "/healthz") { res.writeHead(200, { "content-type": "application/json" }).end(`{"ok":true}`); return; }
    if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405).end(); return; }
    let rel: string;
    try {
      rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname).replace(/^\/+/, "");
    } catch { res.writeHead(400).end(); return; }
    if (rel.includes("\0")) { res.writeHead(400).end(); return; }
    // Files from outside web/ the client loads: the shared protocol and encryption, and tweetnacl.
    const shared = SHARED[rel];
    const file = shared ? shared(path.dirname(this.opts.webDir)) : path.resolve(this.opts.webDir, rel);
    const ext = path.extname(file);
    if ((!shared && !file.startsWith(this.opts.webDir + path.sep)) || !TYPES[ext]) { res.writeHead(404).end(); return; }
    let stat: fs.Stats;
    try { stat = fs.statSync(file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      res.writeHead(404).end();
      return;
    }
    let body: string | Buffer;
    if (ext === ".ts") {
      const hit = this.stripped.get(file);
      if (hit && hit.mtime === stat.mtimeMs) body = hit.body;
      else {
        // The client is TypeScript like the rest of the product; Node strips the types, no build step.
        body = module.stripTypeScriptTypes(fs.readFileSync(file, "utf8"), { mode: "strip" });
        this.stripped.set(file, { mtime: stat.mtimeMs, body });
      }
    } else body = fs.readFileSync(file);
    res.writeHead(200, {
      "content-type": TYPES[ext]!,
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      ...(ext === ".html" ? { "content-security-policy": CSP } : {}),
    });
    res.end(req.method === "HEAD" ? undefined : body);
  }
}
