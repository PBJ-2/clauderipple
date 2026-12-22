// Wire protocol between ripple-host and the phone client. Types and constants only, no
// imports: the host also serves this file to the browser (as /src/protocol.ts), so both ends
// read the same numbers.
//
// Every session has an append-only event log. An event's `seq` counts from 1 inside one
// `epoch`; a new epoch means the log was replaced (never happens in normal operation) and a
// client must drop what it holds for that session. A client that reconnects asks for
// everything after the last `seq` it has, so a re-attach is cheap and idempotent.

/** Largest WebSocket frame either side sends, in bytes of UTF-8 JSON (Paseo #2610: 8 MB killed the socket). */
export const FRAME_CAP = 256 * 1024;
/**
 * A host frame over FRAME_CAP is split for a client that advertised `chunkedFrames`: a `chunk`
 * frame carries one slice of the original frame's UTF-8 bytes, base64, and the shared Link joins
 * them and hands the whole JSON text to the normal handling. The original bytes are never cut,
 * escaped or rewritten, so a queue, edit answer or session list arrives exactly as it was built.
 * Chunks are only ever sent to a client that asked; every other client keeps the one-frame wire.
 *
 * The size cap is fixed so a broken or hostile sender cannot grow the phone's memory without
 * bound: past it the host takes today's `too_large` path instead of chunking.
 */
export const CHUNK_MESSAGE_MAX = 16 * 1024 * 1024;
/** Bytes a chunk frame spends on keys, its id, index and numbers, before the base64 payload. */
export const CHUNK_OVERHEAD = 1024;
/** Payload bytes per chunk: the largest base64 that still leaves FRAME_CAP room for the envelope. */
export const CHUNK_DATA_BYTES = Math.floor((FRAME_CAP - CHUNK_OVERHEAD) / 4) * 3;
/** A partial assembly with no chunk for this long is dropped; the link then reconnects. */
export const CHUNK_TIMEOUT_MS = 30_000;

/** A string field longer than this is moved out of the event into a blob fetched on demand. */
export const INLINE_CAP = 32 * 1024;
/** Client pings this often; either side calls the link stale after STALE_MS of silence. */
export const PING_MS = 10_000;
export const STALE_MS = 30_000;
/**
 * The end-to-end check and presence cadence a client uses once the host advertises
 * `capabilities.slowHeartbeat`. Through the relay it is what lets the room hibernate: every
 * forwarded frame wakes the Durable Object, and a phone idle on screen should not send one
 * every PING_MS. The relay's own plain "ping" (answered by the runtime, not the object) stays
 * at PING_MS.
 */
export const SLOW_PING_MS = 60_000;
/** The host gives a slow-cadence client three beats of silence before calling it gone (3 × 60 s). */
export const SLOW_STALE_MS = 3 * SLOW_PING_MS;
/** Reconnect backoff is min(BACKOFF_CAP_MS, attempt × 1 s) and never stops. */
export const BACKOFF_CAP_MS = 30_000;
/**
 * While the app or page is hidden, a link that cannot reach its host retries this rarely: nobody
 * is looking, and every attempt at an offline host wakes the relay room (accept, then close 4404).
 * Coming to the front, a network change or the retry button still reconnect at once.
 */
export const HIDDEN_RETRY_MS = 10 * 60_000;
/** A socket that opens but is not ready (relay hello, host ready) within this is abandoned. */
export const READY_MS = 8_000;
/** Largest frame the relay forwards: an encrypted FRAME_CAP frame (16-byte tag) with room to spare. */
export const RELAY_FRAME_CAP = FRAME_CAP + 1024;

/**
 * The relay's own words (plain text frames; everything else it forwards untouched, encrypted):
 *   to the host's control socket: {"relay":"hello"} once accepted, {"relay":"connect","conn":id} per phone;
 *   to a phone: {"relay":"open"} once the host's data socket for it is there.
 * `firedAt` on a separate `fired` frame says the room's dead-man switch alerted the phone while
 * this host was away (epoch ms); the host sends the recovery notice and answers
 * {"t":"cleared","firedAt"} on the same socket. It follows the hello, so the hello frame keeps its
 * shape for hosts that predate the switch.
 * The host pings its control socket with the text "ping" and the relay answers "pong"; a phone may
 * do the same on its socket. `liveness` on the open frame says this relay answers that plain ping
 * itself (without waking the room). An older relay leaves it out, and a phone must not send one
 * then: that relay would forward it to the host, whose channel expects sealed bytes only.
 */
export type RelayMsg = { relay: "hello"; watchPing?: true } | { relay: "fired"; firedAt: number } | { relay: "connect"; conn: string } | { relay: "open"; liveness?: true };

/**
 * The host → relay control frames on the host's authenticated control socket, beside "ping".
 * The room only ever reads these; the host sends no free text — `watch` carries Expo tokens and a
 * language per device, and the copy is built at the relay from OUTAGE_COPY. Renewals keep the
 * room's dead-man alarm moving; `unwatch` takes it away. See WATCH_* below.
 */
export type HostControlMsg =
  | { t: "watch"; tokens: { token: string; lang: "ko" | "en" }[]; host: string;
      /** Only sent after the relay's hello said `watchPing`: the room may judge this host by its
       * control-socket pings (WATCH_SILENT_MS) instead of by renewals, so renewals are sparse. */
      ping?: true }
  | { t: "unwatch" }
  /** The host has sent the recovery notice for this outage; the room forgets `firedAt`. */
  | { t: "cleared"; firedAt: number };

/**
 * Dead-man switch between the host and its room while work is active (relay/room.ts, src/watch.ts).
 * The host renews `watch` this often; `WATCH_IDLE_MS` without work sends `unwatch`; the room's alarm
 * fires `WATCH_ALARM_MS` after the last renewal, far enough beyond both to survive a host restart
 * (a new process clears a stale watch) or one late timer. Only native Expo devices are watched: web
 * push needs VAPID signing on the sender, and the relay holds no key.
 */
export const WATCH_TICK_MS = 10_000;
export const WATCH_RENEW_MS = 60_000;
export const WATCH_IDLE_MS = 120_000;
export const WATCH_ALARM_MS = 180_000;
/**
 * A Claude app turn that ended on a blocked question keeps the watch armed this long after it was
 * asked, not until someone answers: two questions left unanswered since 2026-11-25 and 11-28 kept
 * `workActive` true for days, so every closed lid and every night of dark wakes pushed
 * "disconnected" while nothing ran (2026-12-03..07).
 */
export const WATCH_QUESTION_MS = 30 * 60_000;
/**
 * Ping-judged watch (the hello's `watchPing`, the watch's `ping`): the room alerts once the host's
 * newest control socket has been silent this long, instead of 180 s after the last renewal. The
 * host's pings are answered by the runtime without waking the room, and a ping every 10 s says
 * more about the host than a renewal every 60 s did; the old rule fired 120-180 s after the host
 * vanished, this one fires about 140-150 s after it (the alarm re-arms at lastPing + this, so it
 * lands as soon as the silence is long enough, never earlier). Renewals then only carry token
 * changes and a resync, WATCH_RENEW_SLOW_MS apart.
 */
export const WATCH_SILENT_MS = 150_000;
export const WATCH_RENEW_SLOW_MS = 30 * 60_000;
/**
 * A re-armed alarm never comes sooner than this, whatever the ping age says (clock slack must not
 * make the alarm spin).
 */
export const WATCH_REARM_MIN_MS = 5_000;
/**
 * A sleeping laptop wakes in the dark for under a minute every few minutes (network upkeep, mail,
 * Power Nap) and sleeps again. A tick that comes this late means the computer was asleep; until it
 * has stayed awake for WATCH_SETTLE_MS the host neither arms the watch nor sends the recovery
 * notice, so a night of dark wakes is one "disconnected" push and one "connected again" push when
 * the computer is really back, not a pair every quarter hour.
 */
export const WATCH_WAKE_GAP_MS = 90_000;
export const WATCH_SETTLE_MS = 120_000;
/**
 * The long gap alone misses a closed lid's chain of ~45 s dark wakes with 5-15 s sleeps between
 * them, so the host also reads the kernel's sleep record (macOS) and compares wall time with a clock
 * that stops in sleep (Linux): wall time this far ahead of it is a sleep (src/watch.ts `clock`).
 */
export const WATCH_SLEEP_SKEW_MS = 5_000;
/** The room keeps at most this many Expo tokens per host. */
export const WATCH_TOKENS_MAX = 10;
/** The relay's own pushes live about an hour: the outage is long past by the time they are stale. */
export const WATCH_TTL_S = 3600;
/** Expo's push endpoint. The relay sends nowhere else. */
export const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
/** The one Expo token shape (shared by ExpoNotifier and the relay). */
export const EXPO_TOKEN_RE = /^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]+\]$/;

/**
 * The fixed words of the host-wide pushes (no session; no conversation text). They live here so
 * the host and the relay read one copy: the relay builds the disconnect notice itself from `lang`,
 * and the host builds the recovery and login notices. `{n}` is whole minutes, at least one.
 */
export const OUTAGE_COPY = {
  disconnected: {
    ko: "PC와의 연결이 끊어졌습니다. 진행 중이던 작업이 중단되었을 수 있으니 PC의 네트워크와 전원 상태를 확인해 주세요.",
    en: "The PC has disconnected. Work in progress may have stopped; check the PC’s network and power.",
  },
  recovered: {
    ko: "PC가 다시 연결되었습니다. 약 {n}분 동안 연결이 끊어져 있었습니다.",
    en: "The PC is connected again. It was disconnected for about {n} minute(s).",
  },
  loginExpired: {
    ko: "PC의 Claude 로그인이 만료되어 작업을 계속 진행할 수 없습니다. PC에서 다시 로그인해 주세요.",
    en: "The PC’s Claude login has expired, so the work cannot continue. Please sign in again on the PC.",
  },
} as const;

/** Whole minutes of an outage, never below one. */
export const outageMinutes = (ms: number): number => Math.max(1, Math.round(Math.max(0, ms) / 60_000));

export function outageBody(kind: "disconnected" | "loginExpired", lang: "ko" | "en"): string {
  return OUTAGE_COPY[kind][lang];
}

export function recoveredBody(lang: "ko" | "en", minutes: number): string {
  return OUTAGE_COPY.recovered[lang]
    .replace("{n}", String(minutes))
    .replace("minute(s)", minutes === 1 ? "minute" : "minutes");
}
/** Close codes the relay uses. `stale`: the host's control socket sent no ping for HOST_SILENT_MS. */
export const RELAY_CLOSE = { badRequest: 4400, badSecret: 4401, hostOffline: 4404, stale: 4408, replaced: 4409, peerGone: 4410, tooBig: 1009 } as const;
/**
 * The relay routes phones only to the host's newest control socket, and only while that socket
 * pinged within this long (PING_MS cadence; a missed ping or two is not a verdict).
 */
export const HOST_SILENT_MS = STALE_MS + PING_MS;

export const PERMISSION_MODES = ["plan", "default", "acceptEdits", "auto", "bypassPermissions"] as const;
export type PermissionMode = typeof PERMISSION_MODES[number];
export interface Question { question: string; header: string; options: { label: string; description: string }[]; multiSelect: boolean }
export interface PermissionContent { requestKind?: "tool" | "plan" | "question"; questions?: Question[]; alwaysAllow?: { scope: "session"; summary: string } }
export type RuleStatus = "sent" | "confirmed" | "unknown";
/** Only worker-confirmed values are included; a transport acknowledgement is not application. */
export interface SettingsResult {
  status: "applied" | "partial" | "unknown";
  model?: string;
  effort?: Effort | null;
  permissionMode?: PermissionMode;
  /** Requested model/effort waiting for a safe SDK restart; values above remain in force. */
  pending?: { model: string; effort: Effort | null };
  errors?: { model?: string; effort?: string; permissionMode?: string };
}
export interface SessionControls { model: boolean; effort: boolean; permissionModes: PermissionMode[] }

export type Effort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";

export type SessionState =
  | "starting" // query spawned, no answer yet
  | "running" // model or tool working
  | "waiting" // a permission request is open
  | "idle" // turn finished, ready for the next message
  | "stopped" // no live query (host restarted, or closed); the next message resumes it
  | "error"; // last turn ended in an error; the next message retries

/** How a new session branches the folder it starts in. */
export type Isolation = "local" | "worktree";

/**
 * Why a session wants the person's eye. The phone clears it when it opens that session, except
 * `permission`, which clears only when the approval itself is answered (a phone can look and leave).
 * `question` is a Claude app turn that stopped on its wrap_up's question and waits for the answer;
 * a client that does not know it must read it as an attention it can clear, never fail on it.
 */
export type AttentionReason = "permission" | "failed" | "finished" | "question";
export interface Attention { reason: AttentionReason; at: number;
  /** The person's own "mark unread", not a turn ending: on a Claude app session it stands until they open the
   * session, whatever the app's unread dot says. Absent on older hosts. */
  marked?: true }

/** A string moved out of an event (INLINE_CAP); the client fetches `/api/blob/<session>/<id>`. */
export interface BlobRef { blob: string; bytes: number; preview: string }
export type Text = string | BlobRef;

/** Image bytes are base64 in the existing chunked blob transport, never in an event. */
export interface ImagePart { type: "image"; blob?: string; mediaType: string; width?: number; height?: number }
export interface SessionFile { id: string; name: string; mediaType: string; bytes: number; status: "ready" | "blocked" | "missing" | "too_large"; blob?: string }
export interface MessageImages { images?: ImagePart[]; files?: SessionFile[] }
export const SESSION_FILE_TOTAL = 32 * 1024 * 1024;
export const SESSION_FILE_NAME = 160;
export const ATTACHMENT_CAP = 8 * 1024 * 1024;
export const ATTACHMENT_COUNT = 8;
export interface Attachment { blob: string; name: string; mediaType: string }
export type SendBehavior = "steer" | "interrupt";
export function defaultEffort(efforts: Effort[]): Effort | null { return efforts.includes("high") ? "high" : efforts[0] ?? null; }

/** A page an `Artifact` tool call published (Claude app sessions). Only an `https://claude.ai/` address travels; older apps ignore the field. */
export interface ArtifactRef { title: string; url: string; icon?: string; version?: number }

export interface ToolCall { id: string; name: string; files?: SessionFile[]; /** one line a person reads: a command, a path */ summary: string; input?: Text; /** Computed before a large input becomes a blob. Counts describe supplied edits, not unseen file context. */ changes?: { added: number; removed: number } }

export type EventBody = MessageImages & {
  /** The uuid of the transcript line this event was converted from (Claude app tails only). The log
   * keeps every fingerprint already emitted per line, so a line Remote Control re-appends under the
   * same uuid after a reconnect is not emitted again (issue #126, 2026-11-05). Host-originated events
   * have none. */
  src?: string;
  /** Fingerprint of that line's event-bearing content: a line rewritten under the same uuid with a
   * different message still emits, as it did before #126. */
  srcHash?: number;
} & (
  /** `delivery`: the message was delivered from another Claude app session (see Delivery); absent for the person's own
   * words and on older hosts. A delivered message is the sender's words as plain text: never images or files, and
   * never matched to a message the phone sent. Sent only to a client that announces `deliveryV1` (client-compat.ts). */
  | { kind: "user"; text: string; clientMsgId: string; delivery?: Delivery }
  /** A delivered message's `delivery` as the app's records tell it now (the sender's record came after the message):
   * it patches the user row with this clientMsgId when that row is present and is ignored otherwise. It is not a
   * message: it starts no turn and ends no stream. Sent only to a client that announces `deliveryV1`. */
  | { kind: "delivery_update"; clientMsgId: string; delivery: Delivery }
  | { kind: "turn"; model: string; effort: Effort | null }
  /** Streamed text, coalesced by the host (~80 ms). Superseded by the `assistant` event with the same `msg`. */
  | { kind: "delta"; msg: string; text: string }
  /** One thinking block; deltas append, a final block replaces them (never expose signatures). */
  | { kind: "thinking"; msg: string; block: number; text: Text; delta?: boolean; desktopLive?: true }
  /** A progress sentence the model wrote between tools: shown, unlike thinking. Its signature never travels. */
  | { kind: "narration"; msg: string; block: number; text: Text }
  /** A late answer can outlive its deltas on replay. Its original seq orders it against newer live progress. */
  | { kind: "assistant"; msg: string; model: string; text: Text; tools: ToolCall[]; streamedFrom?: number }
  | { kind: "tool_result"; toolUseId: string; ok: boolean; text: Text; /** the published page of an `Artifact` call; absent on older hosts and for every other tool */ artifact?: ArtifactRef }
  /** A subagent ran; its own log is `sub` and loads only when asked (Paseo #5820). */
  | { kind: "subagent"; toolUseId: string; sub: string; description: string; model: string | null; /** what to show for `model`: a pinned worker's `<provider>#<pin>:<model>` as "Opus 5.5 · account"; absent on older hosts */ modelLabel?: string; /** the effort the worker ran at, when its record says so */ effort?: string; /** the worker was started in the background (its launch result said so, or the call asked for it): its end arrives as a notification in a later group, not at its call. Absent on older hosts and for synchronous workers. */ background?: true; status: "running" | "done" | "failed" | "stopped"; steps: number }
  | ({ kind: "permission"; id: string; tool: string; title: string; summary: string; input: Text; canAlways: boolean } & PermissionContent)
  | { kind: "background"; tasks: BackgroundTask[]; known: boolean }
  | { kind: "mode"; mode: PermissionMode }
  | { kind: "permission_decided"; id: string; decision: "allow" | "allow_always" | "deny" | "expired"; reason?: string; ruleStatus?: RuleStatus }
  | ({ kind: "settings"; reqId: string } & SettingsResult)
  | { kind: "result"; ok: boolean; error?: string; ms: number; turns: number }
  | { kind: "state"; state: SessionState; detail?: string }
  | { kind: "figures"; figures: Figures }
  | { kind: "notice"; code: NoticeCode; text?: string }
  | GenericItemBody);

/**
 * A transcript record of a kind this host does not know (genericItemsV1), so an engine update shows something rather
 * than nothing. Only allowlisted parts travel: the record's kind and id, and visible text cut to GENERIC_PREVIEW_CHARS
 * (and GENERIC_DETAIL_CHARS), credentials masked. `visible`: the record says it is shown (its preview is its words);
 * `unknown`: nothing says whether it is shown, so only its kind travels; `diagnostic`: a known kind whose shape could
 * not be read (`detail` says why, never the record's content). A client without the feature gets a plain notice for a
 * visible one (client-compat.ts); an older timeline ignores the kind.
 */
export interface GenericItemBody {
  kind: "generic_item";
  /** the record's own kind, e.g. `system:new_subtype` or `assistant.block:new_block` ([\w.:-], at most 64 characters) */
  sourceKind: string;
  /** the transcript line's uuid, when it has one: the item's identity, so a later copy replaces it */
  sourceId?: string;
  scope: "main" | "sidechain";
  visibility: "visible" | "unknown" | "diagnostic";
  preview?: string;
  detail?: Text;
}
export const GENERIC_PREVIEW_CHARS = 280;
export const GENERIC_DETAIL_CHARS = 4000;

/**
 * Where a user line came from when another Claude app session sent it (the engine's structured `origin` of kind `peer`,
 * never the message's words). `nested`: the sender's app record names this session as the one that started it;
 * `peer`: a sender is named but is not this session's child (or its record is not readable yet: a later update may
 * say `nested` for the same message); `unknown`: no structured sender. `senderPublicId`: the sender's session as this
 * host lists it, only when it does.
 */
export interface Delivery { kind: "peer"; senderAppId?: string; senderPublicId?: string; title?: string; relationship: "nested" | "peer" | "unknown" }

export type NoticeCode = "host_restarted" | "interrupted" | "api_retry" | "router_down" | "model_changed" | "resumed" | "desktop_open" | "desktop_resumed" | "desktop_bridge" | "desktop_blocked" | "desktop_handoff" | "desktop_handoff_unavailable" | "desktop_handoff_requested" | "desktop_handoff_retry" | "desktop_handoff_failed" | "desktop_handoff_login" | "desktop_settings_failed" | "desktop_approval";

export type SessionEvent = EventBody & { seq: number; at: number };

/**
 * A push-worthy moment on a Mac session the host is not tailing: a turn finished (ok/failed), a turn
 * closed on a question the person must answer, or an approval is waiting. It goes to the pushes only,
 * never into a session log, so it carries just what they read — a bridged session's own
 * result/permission events carry the rest.
 */
export type AlertBody = { kind: "permission" } | { kind: "result"; ok: boolean }
  /** A Claude app turn that closed on its wrap_up: `ask` is the question, and `blocked` says the
   * session does not go on until the person answers it. */
  | { kind: "question"; ask: string; blocked: boolean };
/** What a push reads: a real log event, or an alert for a Mac session the host does not tail. */
export type PushEvent = EventBody | AlertBody;

/** The mod's figures, as the phone shows them under the header. Null means "not known", never zero. */
export interface Figures {
  effort: Effort | null;
  /** cache read / all input of this session's main-model requests, 0–100 */
  cachePct: number | null;
  /** last request's input / the model's window, 0–100 */
  contextPct: number | null;
  /** Claude subscription 5-hour window used, 0–100 */
  fiveHourPct: number | null;
  fiveHourResetAt: number | null;
  /** model → requests, for every model other than the session's own that served this session */
  workers: { model: string; provider: string; requests: number }[];
  /** last request's input tokens and the window they are read against; absent on older hosts */
  contextTokens?: number | null;
  contextWindow?: number | null;
  /** where the session's latest main-model request went; null when the router has none; absent on older hosts */
  route?: { model: string; provider: string; ok: boolean; status: number | null } | null;
  at: number;
}

/** One provider window from the router's /api/limits, as the desktop band's limits row shows it. */
export interface RippleLimit {
  /** router provider name, e.g. "anthropic", "chatgpt"; `title` is what the band heads it with */
  provider: string;
  title: string;
  /** account label when a provider pools several; absent for one */
  account?: string;
  kind: "five_hour" | "seven_day" | "scoped" | "window";
  /** the router's own label for scoped/other windows; null for five_hour/seven_day */
  label: string | null;
  usedPct: number;
  windowMinutes: number | null;
  /** epoch ms; null when the router gave none */
  resetAt: number | null;
}

/** What the ClaudeRipple mod is set to on this Mac, host-wide (it is not per session). */
export interface RippleStatus {
  /** the active operating mode from mod settings; null when none is active */
  mode: { id: string; name: string; since: number | null } | null;
  /** automatic effort on, and the range it is held in */
  effortAuto: boolean;
  effortFloor: Effort | null;
  effortCeiling: Effort | null;
  /** every provider window with a reset still ahead, Claude first */
  limits: RippleLimit[];
  at: number;
}

/**
 * A listed summary's `appStateV1` projection, kept beside it by the host (Sessions.list) and swapped in for a client that
 * announces the feature (client-compat.ts clientSessions). A symbol key: JSON leaves it out, so it never goes on the wire
 * by itself, and a client that does not announce the feature gets the summary as it always did.
 */
export const APP_VIEW: unique symbol = Symbol("appStateV1 view");

/** Host-only seq before a run of progress that an older timeline cannot display. */
export const LEGACY_LAST_SEQ: unique symbol = Symbol("legacy last seq");

/**
 * What a phone's first screen says of a session without opening it (client feature `boardV1`). Only on sessions that
 * wait for the person or have an end nobody has read; it goes once they answer, send, mark read or done, or a new turn starts.
 */
export interface SessionBoard {
  /** The oldest open request `decide` takes from the phone (or a session offer, which only the computer can answer). */
  approval?: {
    /** What `decide` takes. */
    id: string;
    kind: "tool" | "question" | "plan";
    tool: string;
    /** The call's own description, or the question's text; one line, at most 200 characters. */
    title?: string;
    /** The exact command, URL, query or path (another tool's one-line summary); never shortened when `whole`. */
    detail?: string;
    /** `detail` is everything the person would approve: only then may the phone offer Approve without the conversation. */
    whole: boolean;
    /** Other open requests of this session. */
    more: number;
  };
  /** The closing box (wrap_up) of the latest turn. */
  wrap?: { recap: string; ask?: string; blocked?: boolean; replies: { label: string; message: string }[] };
  /** No closing box: the last answer's first words, plain text, at most 240 characters. */
  answer?: string;
  /** Why the last turn failed, at most 200 characters. */
  error?: string;
}

export interface SessionSummary {
  id: string;
  origin?: "host" | "desktop";
  readOnly?: boolean;
  /** A Claude Code CLI alive outside the Claude app (a terminal, Paseo) holds this session: it is
   * `readOnly` for good reason, so a client must not turn it replyable (issue #171). */
  ownedExternally?: true;
  /** Desktop sessions: the Claude app's own session id (`local_…`), so a `#local_…` link in a
   * conversation can find this session. Absent on older hosts and for host-created sessions. */
  appSessionId?: string;
  /** Desktop sessions: the CLI ids the Claude app moved this conversation on from by a /clear in place (the
   * old transcripts are no longer listed). Absent on older hosts and when nothing was moved to this session. */
  supersedes?: string[];
  title: string;
  /** Desktop sidebar metadata; absent on older hosts. */
  unread?: boolean;
  group?: string;
  order?: number;
  cwd: string;
  model: string;
  effort: Effort | null;
  /** Absent means unknown, including a desktop handoff whose mode the host cannot confirm. */
  permissionMode?: PermissionMode;
  /** Requested model/effort not yet in force while background work prevents restart. */
  pendingSettings?: SettingsResult["pending"];
  /** Absent on older hosts: controls must stay disabled. Values above describe the next turn. */
  controls?: SessionControls;
  state: SessionState;
  /** Main-turn state is authoritative for desktop Remote Control sessions. */
  desktopBridge?: boolean;
  /** Running background workers/shells, separate from the main turn. */
  tasks?: number;
  /** Desktop sessions: when the running main turn began, from the person's message in the transcript.
   * The phone's event window may not reach back that far. Null when unknown; absent on older hosts. */
  turnStartedAt?: number | null;
  /** What those background tasks are, oldest first; absent on older hosts. */
  taskList?: BackgroundTask[];
  taskHistory?: BackgroundTask[];
  /** False/absent means transcript observations only, not a complete inventory of PR/CI subscriptions. */
  backgroundKnown?: boolean;
  activityAt?: number | null;
  /** Confirmed tasks from update_plan, TodoWrite and TaskCreate/Update/List, in order.
   * Session-scoped tasks survive turn completion; Code's per-turn plan clears on a new human turn. */
  plan?: PlanStep[];
  /** The main turn is idle but background work (subagents, shells) still runs: the app's dark blink. */
  background?: boolean;
  /** open permission requests */
  pending: number;
  /** Messages the phone queued, oldest first; the host sends each when the turn before it ends.
   * Absent when empty and on older hosts (HostInfo.queue says the host keeps them). */
  queue?: QueuedMessage[];
  /** The phone's Stop paused the queue (or its head failed): nothing goes until a send or resume. */
  queueHeld?: boolean;
  /** Client message ids that left this queue by removal or edit (never by delivery), newest last, for ten minutes:
   * a phone that drew a bubble for one of them takes it back. Absent when none. */
  withdrawn?: string[];
  /** Client message ids of slash commands (a /clear in place included) the Claude app ran through the mod, newest
   * last, for ten minutes. They leave no line in the conversation to match, so a phone drops its bubble for one
   * (the Claude app shows nothing for them either). Absent when none and on older hosts. */
  ran?: string[];
  /** A session the phone created in the Claude app (desktop-first create): `starting` before the app started it,
   * `started` once it did (its row not yet following the app's), `ready` once it does, `failed` when the app refused
   * or the host restarted before it was offered, `unknown` when nobody can tell whether the app started one (look in
   * the Claude app; it is never started again). `nested`: the app keeps it under the session that started it. Absent
   * for every other session and on older hosts. A client keeps the composer's input off until `ready`. */
  desktopCreate?: { phase: "starting" | "started" | "ready" | "failed" | "unknown"; nested?: true };
  /** What the main turn is doing right now, as the session's own mod observed it (`activityV1`); absent when no
   * turn is observed, on older hosts and for a client that did not announce `activityV1`. */
  activity?: SessionActivity;
  /** The host's archive flag: an archived session leaves the default list but is never deleted
   * (transcripts and files stay). Absent on older hosts. */
  archived?: boolean;
  /** The Claude app's own sidebar line for this session: the first sentence of the last wrap_up's
   * recap (≤200 characters). Cleared when the person sends a new message, since the next turn is
   * already under way. Claude app sessions only; absent on older hosts and for host sessions. */
  status?: string;
  /** The session wants the person's eye; the phone's `seen` clears all but a permission request.
   * Absent on older hosts; null means nothing is waiting. */
  attention?: Attention | null;
  /** What this session waits for, or how its unread turn ended (`boardV1`). Absent when it neither waits nor has an
   * unread end, when nothing is known of either, on older hosts and for a client that did not announce `boardV1`. */
  board?: SessionBoard;
  /** Claude app sessions, `appStateV1` clients only: where the title, list status (state, unread, attention), archive
   * flag, pin and group came from. `app`: the Claude app's own row, reported fresh by an app session's mod. `files`: the
   * app's files as the host read them, because no fresh row stands for this session (the app closed, no mod or an
   * older one, a row beyond the app's capped list, a reporter gone quiet). Absent for every other session. */
  stateSource?: "app" | "files";
  /** When the Claude app last confirmed this session's state (host clock, ms, rounded down to the minute): for `app` the
   * latest report its row stands in; for `files` the last time it had a fresh row (kept across host restarts), absent if
   * it never had one. It moves only when the app reports, never by itself. A client shows the age of `files` state from
   * it ("the Claude app last confirmed this N min ago"). */
  stateObservedAt?: number;
  /** Host-internal, never sent: what an `appStateV1` client gets in place of this summary (APP_VIEW). */
  [APP_VIEW]?: SessionSummary;
  /** Host-only: this is a scheduled run, independent of its current section or pin. Removed by clientSessions. */
  scheduledRun?: true;
  [LEGACY_LAST_SEQ]?: number;
  createdAt: number;
  updatedAt: number;
  lastSeq: number;
  epoch: string;
}

/**
 * Live activity (`activityV1`): what a Claude app session's mod saw its engine do, pushed through the router
 * (`/api/phone-activity` → `/local/activity`) and folded by the host (src/activity-projection.ts). Engine events
 * establish the phase and the tool rows; the desktop's own spinner words enrich them only while that spinner is drawn
 * for the same turn (`caption.source: "desktopRender"`). Without them a client words the line itself from `phase` and
 * `tool` (`derived`), with the Claude app's tool verbs (tool-details.ts `activityLine`).
 *
 * Times are host epoch milliseconds; `at` is when the host built this value, so a client measures elapsed time
 * against `at` and its own receipt of the frame, never against its own clock alone.
 */
export type ActivityPhase = "requesting" | "thinking" | "responding" | "building" | "tool" | "idle";
export interface SessionActivity {
  turnId: string;
  phase: ActivityPhase;
  /** when the main turn started, as the mod saw it */
  startedAt: number;
  /** when the mod last saw this phase begin */
  phaseAt: number;
  /** the tool the phase is about (`building`: the call being written; `tool`: the newest running call) */
  tool?: { id: string; name: string; summary: string; meta: string; startedAt?: number };
  /** the desktop spinner's own words for this turn (`message ?? word`, no ellipsis), only while it is drawn */
  caption?: { text: string; source: "desktopRender" };
  /** the mod has not been heard from for a while: the phase may be over, so no clock should run on it */
  stale?: true;
  revision: number;
  at: number;
}
export type ToolActivityState = "running" | "done" | "error" | "interrupted";
/**
 * One tool call's live state. Keyed by `scope` + `id` (the call's tool_use_id): the transcript's own
 * `assistant.tools[]` row and `tool_result` event carry the same id, and a client merges the two (web/timeline.ts
 * `withToolActivity`), so the result text is never stored twice. `durationMs` is measured by the mod around the call.
 */
export interface ToolActivity {
  id: string;
  name: string;
  /** "main", or the subagent's id */
  scope: string;
  turnId?: string;
  state: ToolActivityState;
  /** `denied`: refused (a permission dialog, a hook) rather than failed while running */
  reason?: "denied";
  summary: string;
  /** what a running line says after the verb: a file name, a pattern, a command's description */
  meta: string;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
}
/** Host → attached `activityV1` clients: the session's live tool rows (`reset`: the whole set, replacing what the client holds). */
export interface ActivityFrame { t: "activity"; session: string; activity: SessionActivity | null; tools: ToolActivity[]; reset?: true; at: number }

/**
 * The Claude app's own session directory, reported by the Claude app sessions' mods (phase 3, `appStateV1`): mod →
 * router `/api/phone-appstate` → host `/local/appstate` (src/app-session-directory.ts). Two bodies, both `v: 1`:
 *   - `hello`, from every app session's mod every few seconds: its own conversation (E: the app session id, the CLI id
 *     `$.session.id()` answers now, the mod's conversation generation) and a request for the host's reporter lease.
 *     The host grants one lease per scope, renewed by the holder's hellos, expired after three missed ones.
 *   - `report`, from the lease holder only: the app's directory (D: list_sessions, get_session('self'),
 *     list_sections), under the host's epoch and the lease, sequenced per lease. `full` is a whole baseline; `delta`
 *     carries changed rows only (a row it leaves out is unchanged). A session missing from a full that is `capped` or
 *     not `complete` is unknown, never gone.
 * Only these fields travel: never the MCP text, a command, a credential, a transcript, a pid, a link or a mode.
 * For a client that announces `appStateV1`, a fresh row is the authority for its session's title, list status, archive
 * flag, pin and group (sessions.ts `appAuthority`); without one the host's file-based projection stands. Every other
 * client, the pushes and the send guards keep the file-based projection. The host also compares the two (shadow).
 */
export type AppMark = "needs_input" | "failed" | "working" | "unread" | "idle" | "unknown";
export interface AppDirectoryRow {
  /** the app's session id (`local_…`) */
  id: string;
  title?: string;
  cwd?: string;
  archived: boolean;
  activityAt?: number;
  /** the sidebar row's mark; absent when the app could not say (and once archived) */
  state?: AppMark;
  /** absent: unknown (groups not reported yet); null: ungrouped */
  group?: { id: string; name: string } | null;
  pinned: boolean;
  nestedUnder?: string;
  sideChat?: true;
  running?: boolean;
  live?: boolean;
}
export interface AppSection { id: string; kind: "pinned" | "routines" | "sessions" | "manual" | "other"; name: string; order: number; collapsed?: boolean; shown?: boolean; count?: number }
export interface AppStateHello {
  v: 1;
  kind: "hello";
  /** one id per mod instance (a CLI process) */
  producer: string;
  /** this conversation's app session id (get_session('self').sessionId), and its CLI id and generation now; all three
   * absent in a mod's first hello, which only asks whether the host takes these (it reads nothing of the app before) */
  app?: string;
  cli?: string;
  generation?: number;
  /** in place of `cli`: this app session has no current CLI (its conversation ended, a /clear, and the engine names no
   * next one yet, or the CLI id moved and is not bound again yet) */
  noCli?: true;
  /** false: this mod cannot report the directory now (its list read is turned off or stuck); it takes no lease, and a
   * lease it holds is let go at once for another mod to take */
  eligible?: false;
  /** the lease this producer holds, and the host epoch it was granted under */
  lease?: string;
  epoch?: string;
}
export interface AppStateReport {
  v: 1;
  kind: "report";
  producer: string;
  epoch: string;
  lease: string;
  /** counts up per lease from 1; a delta after a gap is refused until the next full */
  seq: number;
  mode: "full" | "delta";
  /** the mod's clock when the list read began (this computer's clock: display only, the host dates by receipt) */
  observedAt: number;
  /** the list came back as long as asked: sessions beyond it may exist */
  capped: boolean;
  limit: number;
  /** whether every row and the sections were read in this observation */
  complete: { rows: boolean; sections: boolean };
  rows: AppDirectoryRow[];
  /** delta only: ids the stream carried before that this list no longer holds (beyond a capped list, or gone; not a
   * deletion): no longer current observations */
  absent?: string[];
  /** the sidebar's sections, in order; absent: not read this time (unchanged) */
  sections?: AppSection[];
}
export type AppStatePush = AppStateHello | AppStateReport;

export interface BackgroundTask {
  id: string; kind: "agent" | "shell" | "monitor" | "schedule" | "subscription" | "other"; label: string; startedAt: number | null;
  sub?: string; state?: "running" | "done" | "failed" | "stopped" | "unknown";
  command?: string; schedule?: string; nextAt?: number; endedAt?: number; category?: string;
  /** a schedule kept on disk, which outlives the process that made it (CronCreate's `durable`) */
  durable?: true;
  /** a worker's model, as its card in the conversation names it */
  model?: string;
  /** what to show for `model` (a pinned worker's id as "Opus 5.5 · account"); absent on older hosts, then `workerModelLabel(model)` */
  modelLabel?: string;
  /** a worker's effort (e.g. "high"), when its record says so; never guessed */
  effort?: string;
}
export interface PlanStep { id?: string; text: string; status: "pending" | "in_progress" | "completed" }

/**
 * One queued message as the phone shows it; `id` is the phone's clientMsgId.
 * `error` is a real failure (queueHeld needs the person to resume). `wait` is a pre-send obstacle
 * that clears by itself, as a machine code: `desktop_busy` (the Claude app is running a turn here)
 * or `desktop_waiting` (the app's Remote Control must be on or the session closed), `stopped` (a Stop
 * stands in the Claude app session: the engine takes nothing from the mod until someone types there, or a
 * later delivery shows it lifted) or `mod_unhealthy` (the session's mod failed several messages in a row:
 * nothing more is handed to it until it delivers one or reconnects). Phones word it themselves; an app that
 * does not know a code shows the row with no reason. A host from before this field put the sentence in `error` instead.
 * `sending`: the Claude app's mod has taken the message, or its dispatch to the app is in flight, and it is
 * running now. It is no longer waiting (and can no longer be edited or taken back); it leaves the list once its
 * turn has it. Only a client that announces the `queueSending` feature is sent such items; older apps draw every
 * listed item with Edit, Remove and Send Now, so they get the list without them.
 * `modHeld`: a steer the mod has taken that the engine holds until the running turn ends. It is listed as waiting
 * (`wait: "desktop_busy"`, no `sending`) yet is as much the mod's as a `sending` item: Edit, Remove and Send Now on
 * it are refused. Like `sending` items, only a `queueSending` client is sent it.
 */
export interface QueuedMessage { id: string; text: string; attachments: number; at: number; error?: string; wait?: "desktop_busy" | "desktop_waiting" | "stopped" | "mod_unhealthy"; sending?: true; modHeld?: true }

export interface ModelOption { model: string; name: string; provider: string; efforts: Effort[]; usable: boolean }
export interface ProviderGroup { provider: string; label: string; usable: boolean; models: ModelOption[] }

export interface FolderEntry { path: string; name: string; lastUsed?: number; model?: string }
/** One row in a session folder's read-only listing; `path` is relative to the session folder. */
export interface SessionFolderEntry { name: string; path: string; dir: boolean; bytes: number | null; /** a symlink that leads outside the folder: shown, not opened */ blocked?: boolean }
export interface FolderListing { path: string; parent: string | null; entries: SessionFolderEntry[]; truncated: boolean }
/** One small file from a session folder, base64. Larger files are refused, never truncated. */
export interface FolderFile { path: string; name: string; mediaType: string; bytes: number; data: string }

/** How far the Claude app's plugin API (the declarations it writes for mods) moved from what the mod was reviewed against. */
export type EngineCompatibilitySeverity = "cosmetic" | "additive" | "breaking";
/**
 * `engineCompatibility`: the host's own check of the installed engine declarations against the
 * reviewed snapshot (src/engine-contract.ts). Read-only and advisory: nothing here changes what the
 * host does by itself. Hashes are shortened and no path or file text travels; `symbols` names the
 * consumed API that moved. `action` is a code for the phone to word: none | warn-once | review-soon |
 * review | recheck.
 */
export interface EngineCompatibility {
  status: "matches" | "changed" | "not-checked";
  checkedAt: number;
  severity?: EngineCompatibilitySeverity;
  /** why status is not-checked: missing | unreadable | partial | unstable | compiler-unavailable | snapshot-unavailable */
  reason?: string;
  /** the Claude Code version that wrote the installed declarations, and the one the snapshot was reviewed on */
  appVersion?: string;
  reviewedAppVersion?: string;
  /** the reviewed file's hash and the installed one's, first 12 hex digits */
  oldHash?: string;
  newHash?: string;
  reviewedHash?: string;
  symbols?: string[];
  action: string;
}

/**
 * `desktopProblem`: why sends, approvals and live state for Claude app (Mac) sessions cannot work
 * right now — this Mac's Claude login, in the host's words — absent when they can.
 */
export interface HostInfo { name: string; version: string; routerOk: boolean; routerProblem?: string; desktopProblem?: string;
  /** The host keeps queued messages (ReqOp enqueue/queue_*); an older host leaves the queue to the phone. */
  queue?: boolean;
  capabilities?: { sessionFiles: boolean;
    /** read-only session folder listing and small-file reads */ folderFiles?: boolean;
    /** `op: "diff"` takes a `scope`, so the diff pane can switch between uncommitted work and the
     * branch. Absent on an older host, which always answers with its own order. */
    diffScope?: boolean;
    /** `op: "effort_auto"` can write the mod's host-wide automatic effort. Absent on an older
     * host: phones must leave the Auto option out then. */
    effortAuto?: boolean;
    /** This host reads a client's `slowHeartbeat` feature and sizes its stale/visible windows for
     * the SLOW_PING_MS cadence. Absent on an older host: clients keep PING_MS. */
    slowHeartbeat?: boolean;
    /** The host takes `t: "done"` (Sessions.markDone). Absent on an older host: phones leave "mark done" out. */
    markDoneV1?: boolean;
    /** The host takes `op: "side_chat"`. Absent on an older host: phones leave side chat out. */
    sideChatV1?: boolean;
    /** The host sends `SessionSummary.board` to a client that announces `boardV1`, and takes that client's `seen` with
     * `explicit: true` for a session it is not attached to. Absent on an older host. */
    boardV1?: boolean };
  /** the mod's mode, effort range and provider limits; absent on older hosts or when the router is down */
  ripple?: RippleStatus;
  /** the host's drift check of the engine's plugin API; absent on older hosts. Old apps ignore it. */
  engineCompatibility?: EngineCompatibility }

// ---- client → host --------------------------------------------------------------------

/**
 * liveThinkingV1: this client can replace streamed progress with narration in place. Until opted in, only
 * Antigravity desktop progress and SDK progress stream to it. The log's desktopLive marker stays on the host.
 * Per-connection opt-in. Missing/non-array lists mean no features; unknown entries are ignored. `appStateV1` (the Claude
 * app's own directory as the mods report it): a client that announces it gets each Claude app session as the app's fresh
 * row says it, with `stateSource` and `stateObservedAt`; one that does not gets the file-based summaries it always had.
 * `boardV1`: the client draws `SessionSummary.board` and may send an explicit `seen`.
 */
export const CLIENT_FEATURES = ["settingsResult", "scopedAlways", "sessionFiles", "chunkedFrames", "folderFiles", "slowHeartbeat", "handoffUnavailableNotice", "queueSending", "activityV1", "genericItemsV1", "deliveryV1", "appStateV1", "liveThinkingV1", "boardV1"] as const;
export type ClientFeature = typeof CLIENT_FEATURES[number];

export type ClientMsg =
  | { t: "hello"; token: string; clientId: string; features?: ClientFeature[] }
  | { t: "ping"; n: number }
  /** `afterSeq` 0 or absent with no epoch: send the tail page. */
  | { t: "attach"; session: string; epoch?: string; afterSeq?: number }
  | { t: "detach"; session: string }
  /** The cursor belongs to epoch; omitted by older clients. */
  | { t: "history"; session: string; beforeSeq: number; reqId: string; epoch?: string }
  /** `text` empty: the session is made and waits, nothing goes to Claude. `hint` then names it (its title, and the branch of a work-space copy) while the
   * first message, photos and files, follows as an ordinary `send` once they are uploaded to the new session. An older host ignores `hint`. */
  | { t: "create"; clientMsgId: string; cwd: string; model: string; effort: Effort | null; text: string; hint?: string; permissionMode?: PermissionMode; isolation?: Isolation; baseBranch?: string }
  /** The phone is looking at this session now; clears its attention (a permission request stays). Taken only
   * while the session is attached and the app visible, unless `explicit`: the person marked a listed session read without
   * opening it (`boardV1` clients). Neither answers anything. */
  | { t: "seen"; session: string; explicit?: boolean }
  /** Archive/unarchive: a flag only, the session's transcripts and files stay. */
  | { t: "archive"; session: string; archived: boolean }
  /** "Mark unread": put the attention back, guessed from what the session is doing now. */
  | { t: "unread"; session: string }
  /** "Mark done" (host capability `markDoneV1`): a failed, unread or answered-question session reads as done until its
   * next activity. A live permission request or question is refused (`error` code "done"). */
  | { t: "done"; session: string }
  | { t: "set_mode"; reqId: string; sessionId: string; mode: PermissionMode }
  | { t: "send"; session: string; clientMsgId: string; text: string; behavior?: SendBehavior; attachments?: Attachment[]; /** Phone epoch ms, diagnostics only. */ sentAt?: number }
  | { t: "decide"; session: string; id: string; decision: "allow" | "allow_always" | "deny"; reqId?: string; message?: string; answers?: Record<string, string> }
  | { t: "interrupt"; session: string; reqId?: string }
  | { t: "set_model"; session: string; model: string; effort: Effort | null; reqId?: string }
  /** The app is in front (visible) or not. Sent on change and every PING_MS while visible; the host pushes only when nobody is looking. */
  | { t: "presence"; visible: boolean }
  /** Request/response over the same socket, so a relay later forwards one stream and nothing else. */
  | { t: "req"; reqId: string; op: ReqOp };

export type ReqOp =
  | { op: "models" }
  /** The mod's host-wide automatic effort on this Mac. Answers `{ effortAuto: boolean }` with the
   * value now stored; every phone hears the new state at once through the usual `host` frame. */
  | { op: "effort_auto"; on: boolean }
  | { op: "upload"; session: string; uploadId: string; offset: number; data: string; done: boolean }
  | { op: "folders" }
  | { op: "browse"; path?: string; hidden?: boolean }
  /** Make a folder directly inside `parent`; `name` is one path segment, validated on the host. */
  | { op: "mkdir"; parent: string; name: string }
  /** What a folder's git situation is, for the new-session isolation choice. */
  | { op: "git"; path: string }
  | { op: "blob"; session: string; id: string; offset?: number }
  | { op: "sub"; session: string; sub: string; afterSeq?: number }
  /** What changed in this session's own folder; the host reads the folder from the session, never
   * from the phone. Read-only: a scope, a base branch, and one patch per file (see DiffView).
   * `scope` picks the comparison (`auto` is the host's own order); hosts that do not know it answer
   * as `auto`, and the answer's own `scope` is what was actually shown. */
  | { op: "diff"; session: string; scope?: DiffScope }
  /** Slash command names (no "/") the session accepts, for the composer's "/" menu. */
  | { op: "commands"; session: string }
  /** Read-only listing of a session folder; `path` is relative to it. */
  | { op: "folder_list"; session: string; path?: string }
  /** One small file from that listing, base64; refuses anything larger. */
  | { op: "folder_file"; session: string; path: string }
  /** Queue a message for when the running turn ends; attachments are uploads, as for `send`. A
   * session that is not busy takes it at once. Answers `{ queued: true }`; a resent id is a no-op. */
  | { op: "enqueue"; session: string; clientMsgId: string; text: string; attachments?: Attachment[] }
  /** Take a queued message out: returns { text, attachments: Attachment[] } for editing. */
  | { op: "queue_remove"; session: string; id: string }
  /** Send a queued message now, into the running turn like a steer; un-holds the queue. */
  | { op: "queue_send"; session: string; id: string; /** Stop the Claude app's running turn first (needs the mod), then send. Absent: a busy session answers `desktop_busy`. */ interrupt?: boolean }
  /** Let a held queue go on by itself again. */
  | { op: "queue_resume"; session: string }
  /** The host's VAPID public key (base64url), for PushManager.subscribe's applicationServerKey. */
  | { op: "push_key" }
  | { op: "push_subscribe"; subscription: PushSubscriptionJSON; lang: "ko" | "en" }
  | { op: "push_unsubscribe" }
  /** Optional native push key travels inside the authenticated E2EE channel, never via Expo. */
  | { op: "expo_push_subscribe"; token: string; lang: "ko" | "en"; platform?: "ios" | "android"; key?: string }
  | { op: "expo_push_unsubscribe" }
  /** Side chat (host capability `sideChatV1`): ask about `session` without adding to its conversation. The host forks
   * the conversation into a session of its own, never listed, and answers `{ session }`, which the phone attaches to;
   * follow-ups are ordinary `send`s to it. A resent `clientMsgId` answers the same side chat. */
  | { op: "side_chat"; session: string; clientMsgId: string; text: string };

/** PushSubscription.toJSON() as the browser gives it. */
export interface PushSubscriptionJSON { endpoint: string; expirationTime?: number | null; keys: { p256dh: string; auth: string } }

export interface BrowseResult { path: string; parent: string | null; home: string; entries: FolderEntry[]; truncated: boolean }
/** A folder's git situation: whether it is inside a repo, that repo's root, its branch and local branches. */
export interface GitInfo { isRepo: boolean; root: string | null; branch: string | null; branches: string[] }
export interface BlobChunk { text: string; offset: number; next: number | null; bytes: number }
export interface SubPage { events: SessionEvent[]; more: boolean }

/**
 * The session folder's changes, for the phone's diff pane (the official app's diff view). The answer
 * to `op: "diff"`: which question the folder is asking (uncommitted work, or a branch ahead of its
 * base), what the base branch is, and one unified patch per changed file. A phone shows it as a
 * file list with each file's patch beneath; nothing here is fetched, checked out or written.
 */
export interface DiffView {
  /** `uncommitted`: the folder has work that is not committed — staged and unstaged changes against
   * HEAD plus untracked files, shown first so a mid-session thought is never hidden by a branch.
   * `branch`: the folder is clean and its current branch is ahead of the base branch, so the view
   * is merge-base..HEAD. `clean`: neither — the folder holds no change this session made. */
  scope: "uncommitted" | "branch" | "clean";
  /** The branch a `branch` view is measured against (`origin/main`, else `main`, else `master`);
   * null in every other scope. */
  base: string | null;
  /** The folder's current branch; null when it is not on one (detached HEAD). */
  branch: string | null;
  /** Changed files in git's order, untracked ones last; cut to the size limits below. */
  files: DiffFile[];
  /** Something was left out: more than 300 files, a patch past 200 KB, 2 MB of patches in all, or
   * more than one frame can carry. Counts in `files` are still complete. */
  truncated: boolean;
}

/** One changed file. `added`/`removed` come from git's numstat, before any truncation, so a cut
 * patch still says how big the change was. */
export interface DiffFile {
  /** path from the repository root, as git prints it */
  path: string;
  /** where the file was, for a rename */
  oldPath?: string;
  /** how it changed; `binary` is a file whose content cannot be a patch (a new binary is `binary`
   * rather than `untracked`, since there is nothing to show) */
  status: "added" | "modified" | "deleted" | "renamed" | "untracked" | "binary";
  /** lines added */
  added: number;
  /** lines removed */
  removed: number;
  /** the unified diff text; empty for binary files and for a file the limits cut away */
  patch: string;
  /** This file's patch is not all of it: a size limit, a deadline or the frame budget stopped it.
   * Absent when the patch (or its absence, for a binary) is complete. */
  cut?: boolean;
}

/** Which comparison a diff view makes. `auto` is the host's own order: uncommitted work first,
 * else the branch against its base. The other two ask for one of them, even when it is empty. */
export type DiffScope = "auto" | "uncommitted" | "branch";

// ---- host → client --------------------------------------------------------------------

/**
 * One slice of a host frame too large for FRAME_CAP, sent only to a client whose hello listed
 * `chunkedFrames`. `data` is base64 of the original frame's UTF-8 bytes at `index` of `total`;
 * `bytes` is the whole original length, the same on every slice. The shared Link assembles these
 * before any other handling (chunks.ts), so the app never sees this type.
 */
export interface ChunkFrame { t: "chunk"; id: string; index: number; total: number; bytes: number; data: string }

export type HostMsg =
  | ChunkFrame
  | { t: "ready"; host: HostInfo; sessions: SessionSummary[]; groups?: string[] | undefined }
  | { t: "pong"; n: number }
  | { t: "denied"; reason: "token" }
  /** Events after the client's seq. `more` means another frame follows at once. `tail` means older events exist before `events[0]`.
   * `tail.keepThrough` (optional; a reconnect whose gap was too big to replay): the tail is of the SAME epoch the phone
   * resumed with, and its rows up to that seq are still right. The phone merges by seq instead of replacing; the seqs
   * between `keepThrough` and `events[0].seq` were not sent, and `history` with `beforeSeq: events[0].seq` fills them. */
  | { t: "events"; session: string; epoch: string; events: SessionEvent[]; more: boolean; tail?: { hasOlder: boolean; keepThrough?: number } }
  /** Epoch actually read; absent on older hosts. A mismatched request gets no page and a fresh tail. */
  | { t: "history"; session: string; reqId: string; epoch?: string; events: SessionEvent[]; hasOlder: boolean }
  | { t: "sessions"; sessions: SessionSummary[]; groups?: string[] | undefined }
  | ActivityFrame
  | { t: "host"; host: HostInfo }
  /** `queued: true` when the host kept the message for later (the session was busy, or a Claude app
   * clear is under way) instead of delivering it now. Absent on older hosts and for delivered sends. */
  | { t: "ack"; clientMsgId: string; session: string; queued?: true; /** The id was taken back out of the queue (Remove or Edit, maybe on another phone): the host refused it and nothing ran. The phone drops the message and stops retrying. An older phone reads this as any ack. */ withdrawn?: true }
  | { t: "res"; reqId: string; ok: true; data: unknown }
  /** `code` is a machine code for failures a phone words itself (`desktop_busy`, `desktop_mod_offline`,
   * `desktop_approval_local`); `error` stays the readable text for every host and phone. */
  | { t: "res"; reqId: string; ok: false; error: string; code?: string }
  | { t: "error"; code: string; message: string; clientMsgId?: string; session?: string };
