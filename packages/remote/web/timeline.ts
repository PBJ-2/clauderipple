// Events → what the timeline shows. Pure, so the same reduction runs in tests and in the app.
import type { ActivityFrame, ArtifactRef, Delivery, PermissionContent, RuleStatus, Effort, Figures, ImagePart, SessionActivity, SessionFile, SessionEvent, SessionState, Text, ToolActivity, ToolCall } from "../src/protocol.ts";
import { WRAP_TOOL, wrapUpFields, type WrapUpReply } from "../src/wrap-up.ts";
import { stringField, toolInput, type FinishedAgent } from "../src/tool-details.ts";
import { settingsOutcome } from "../src/settings-notice.ts";

/**
 * A call's live state (activityV1) beside its transcript row: running, or how it ended and how long it took. Absent
 * on an older host, and for a call whose turn is over without the host having seen it end (no clock runs then).
 * `result` stays the transcript's: a call that ended before its result row arrived has `live` and no `result` yet.
 */
export interface LiveCall { state: ToolActivity["state"]; reason?: "denied"; startedAt?: number; endedAt?: number; durationMs?: number }
export interface ToolView extends ToolCall { result?: { ok: boolean; text: Text; images?: ImagePart[]; files?: SessionFile[]; artifact?: ArtifactRef }; live?: LiveCall }

/**
 * A session command the person sent, drawn as what it does rather than as their words: compaction,
 * a fresh conversation, and rewinding to an earlier point are things that happen to the session,
 * not messages in it. The state is what is known — the turn it started has not finished, finished,
 * or failed. Nothing here can be pressed: the file-level undo a rewind implies is designed apart.
 */
export type ControlCommand = "compact" | "clear" | "rewind";

/** The command a message holds, when the whole message is one, or null for ordinary words. */
export function controlCommand(text: string): ControlCommand | null {
  const value = text.trim().toLowerCase();
  if (value === "/compact") return "compact";
  if (value === "/clear") return "clear";
  if (value === "/rewind") return "rewind";
  return null;
}

export type Item =
  | { type: "user"; key: string; ver: string; text: string; images?: ImagePart[]; files?: SessionFile[]; at: number; queued?: "pending" | "sending" | "waiting" | "uploading" | "failed"; /** the host refused it, in the host's own words: it will not go out by itself */ error?: string;
      /** a message the phone is still holding: its photos as they are on the phone, its upload's chunks so far, and the phone's id for it */
      clientMsgId?: string; previews?: string[]; progress?: { sent: number; total: number };
      /** another Claude app session sent it (see SessionEvent user): drawn as a label above the words */
      delivery?: Delivery }
  /** A record of a kind the host does not know (genericItemsV1): its words as plain text, `detail` to expand; one
   * that is not `visible` shows only its kind. Keyed by its record, so a later copy of it replaces it. */
  | { type: "generic"; key: string; ver: string; sourceKind: string; visibility: "visible" | "unknown" | "diagnostic"; preview?: string; detail?: Text; at: number }
  | { type: "control"; key: string; ver: string; command: ControlCommand; state: "running" | "done" | "failed"; at: number }
  | { type: "assistant"; key: string; ver: string; text: Text; images?: ImagePart[]; files?: SessionFile[]; streaming: boolean; tools: ToolView[]; model: string; at: number }
  | { type: "thinking"; key: string; ver: string; text: Text; streaming: boolean; msg: string; at: number }
  | { type: "subagent"; key: string; ver: string; toolUseId: string; sub: string; description: string; model: string | null; /** what to show for `model`; see SessionEvent subagent */ modelLabel?: string; /** the effort the worker ran at, when its record says so */ effort?: string; status: "running" | "done" | "failed" | "stopped"; steps: number;
      /** started in the background (see SessionEvent subagent) */ background?: true;
      /** Each time a notice told that it ended, and where in the conversation: how many items stood before the event. A background worker's end is a notice that arrives later, in whichever group is open then, and the app tells it again each time the worker stops. */ ends?: { at: number; status: "done" | "failed" | "stopped" }[] }
  | (PermissionContent & { type: "permission"; key: string; ver: string; id: string; tool: string; title: string; summary: string; input: Text; canAlways: boolean; decision: null | "allow" | "allow_always" | "deny" | "expired"; ruleStatus?: RuleStatus; reason?: string; at: number })
  | { type: "result"; key: string; ver: string; ok: boolean; error?: string; ms: number; model: string; effort: Effort | null; /** which finished turn this is, when the conversation's first page is loaded; absent otherwise */ turn?: number }
  | { type: "notice"; key: string; ver: string; code: string; text?: string }
  | { type: "start"; key: string; ver: string };

export interface SessionView {
  items: Item[];
  state: SessionState | null;
  figures: Figures | null;
  model: string | null;
  effort: Effort | null;
  /** open permission requests, oldest first */
  open: Extract<Item, { type: "permission" }>[];
  /** when the current turn began, for the "working for" line */
  turnStartedAt: number | null;
  lastSeq: number;
  /** The time of the newest event the log showed while no turn ran (or before any state was known):
   * anything older belongs to a turn that has ended (timelineItems holds a closing box until then). */
  settledAt?: number | null;
}

/** A message this phone is holding for the host. `error` is the host's reason for refusing it: the
 * words stay, and it is not sent again on its own until the person retries or takes them back. */
/** `waiting`: the host took the message into its queue, so it is not running yet (it is not "sending"). */
export interface Outgoing { clientMsgId: string; text: string; at: number; state: "pending" | "sending" | "waiting" | "uploading" | "failed"; error?: string;
  /** photos as the phone draws them, and how many of the upload's chunks have gone (of `total`) */
  previews?: string[]; sent?: number; total?: number }

/**
 * What a reduction has built so far. `reduce` makes one and folds every event into it; a screen that
 * receives events in batches keeps one (see IncrementalTimeline) and folds only the new ones, so a
 * streamed answer does not cost a pass over the whole history per batch. Items are replaced, never
 * edited, once they are in `items`, so a view taken earlier keeps meaning what it meant.
 */
interface Fold {
  atStart: boolean;
  items: Item[];
  byKey: Map<string, number>;
  toolOwner: Map<string, { item: number; tool: number }>;
  seenUser: Set<string>;
  state: SessionState | null;
  figures: Figures | null;
  model: string | null;
  effort: Effort | null;
  turnStartedAt: number | null;
  lastSeq: number;
  /** A main response has one current text/thinking segment, independent of turn activity. */
  streamingKey: string | null;
  streamingSince: number;
  /** The session commands still waiting for their turn to end, as item indexes. */
  awaiting: number[];
  /** How many turns have finished. Turns are numbered only when the conversation's first page is
   * loaded (atStart), so a scrolled window does not claim to be the whole story. */
  turns: number;
  /** See SessionView.settledAt. */
  settledAt: number | null;
}

function newFold(atStart: boolean): Fold {
  return {
    atStart, items: atStart ? [{ type: "start", key: "start", ver: "1" }] : [], byKey: new Map(atStart ? [["start", 0]] : []),
    toolOwner: new Map(), seenUser: new Set(), state: null, figures: null, model: null, effort: null, turnStartedAt: null, lastSeq: 0,
    streamingKey: null, streamingSince: 0, awaiting: [], turns: 0, settledAt: null,
  };
}

/** Fold events (ascending seq, past everything already folded; gaps allowed, duplicates ignored) into `fold`. */
function foldEvents(fold: Fold, events: readonly SessionEvent[]): void {
  const { items, byKey, toolOwner, seenUser, atStart } = fold;
  let { state, figures, model, effort, turnStartedAt, lastSeq, streamingKey, awaiting, turns, settledAt } = fold;
  const finishStream = (): void => {
    if (streamingKey === null) return;
    const index = byKey.get(streamingKey);
    const item = index === undefined ? undefined : items[index];
    if (index !== undefined && (item?.type === "assistant" || item?.type === "thinking")) items[index] = { ...item, streaming: false, ver: `${item.ver}s` };
    streamingKey = null;
  };
  /** The commands that started the turn now ending are answered by its end, each in its own words. */
  const settleCommands = (ok: boolean): void => {
    for (const index of awaiting) {
      const item = items[index];
      if (item?.type === "control" && item.state === "running") items[index] = { ...item, state: ok ? "done" : "failed", ver: `${item.ver}:${ok ? "ok" : "no"}` };
    }
    awaiting = [];
  };
  const put = (item: Item): void => {
    if (item.type === "assistant" || item.type === "thinking") {
      if (item.streaming && streamingKey !== item.key) fold.streamingSince = lastSeq;
      if (streamingKey !== item.key || !item.streaming) finishStream();
      streamingKey = item.streaming ? item.key : null;
    }
    const at = byKey.get(item.key);
    if (at === undefined) { byKey.set(item.key, items.length); items.push(item); }
    else items[at] = item;
  };
  /**
   * A thinking, narration or late answer final. It touches only its own message's rows: its own row, the streamed
   * thinking row of the block (`replaces`, which a narration takes the slot of, so it stands where it was
   * written and not below the answer that streamed after it), or a new row. It never ends another
   * message's live row, and a new row goes before a live row at the tail rather than after it, because
   * only a thinking row at the tail is shown as live (a final arriving late, after the next message
   * began streaming, would otherwise hide that message's thinking).
   */
  const putFinal = (item: Item, replaces?: string): void => {
    const own = byKey.get(item.key) ?? (replaces === undefined ? undefined : byKey.get(replaces));
    if (own !== undefined) {
      if (items[own]?.key === streamingKey) streamingKey = null;
      if (replaces !== undefined && byKey.get(replaces) === own) byKey.delete(replaces);
      items[own] = item;
      byKey.set(item.key, own);
      return;
    }
    const live = streamingKey === null ? undefined : byKey.get(streamingKey);
    if (live === undefined || live !== items.length - 1) { byKey.set(item.key, items.length); items.push(item); return; }
    const shifted = items[live]!;
    items.splice(live, 0, item);
    byKey.set(item.key, live);
    byKey.set(streamingKey!, live + 1);
    if (shifted.type === "assistant") for (const [id, owner] of toolOwner) if (owner.item === live) toolOwner.set(id, { ...owner, item: live + 1 });
  };
  for (const e of events) {
    if (e.seq <= lastSeq) continue;
    lastSeq = e.seq;
    switch (e.kind) {
      case "user":
        // A message the host took back without running it (its words wait in the queue) is an empty one: not drawn.
        if (!e.text && !e.images?.length && !e.files?.length) break;
        finishStream();
        seenUser.add(e.clientMsgId);
        // The app counts "working for" from the person's message; Mac sessions have no turn event to say so.
        turnStartedAt = e.at;
        // A session command is a thing that happens to the conversation, not a message in it.
        {
          // Another session's words are a message to this one, never this person's session command.
          const command = e.delivery ? null : controlCommand(e.text);
          if (command) {
            awaiting.push(items.length);
            put({ type: "control", key: `c${e.clientMsgId}`, ver: `u${e.seq}`, command, state: "running", at: e.at });
            break;
          }
        }
        put({ type: "user", key: `u${e.clientMsgId}`, ver: `u${e.seq}`, text: e.text, ...(e.images ? { images: e.images } : {}), ...(e.files ? { files: e.files } : {}), ...(e.delivery ? { delivery: e.delivery } : {}), at: e.at });
        break;
      case "delivery_update": {
        // A delivered message's sender settled after it was shown: its row's label changes. Not a message: it starts
        // no turn and ends no stream, and without its row loaded (an older page) there is nothing to change.
        const at = byKey.get(`u${e.clientMsgId}`);
        const shown = at === undefined ? undefined : items[at];
        if (shown?.type === "user" && shown.delivery) items[at!] = { ...shown, delivery: e.delivery, ver: `${shown.ver}:${e.delivery.relationship}${e.seq}` };
        break;
      }
      case "generic_item":
        put({ type: "generic", key: e.sourceId ? `x${e.sourceId}` : `x#${e.seq}`, ver: `x${e.seq}`, sourceKind: e.sourceKind, visibility: e.visibility,
          ...(e.preview ? { preview: e.preview } : {}), ...(e.detail !== undefined ? { detail: e.detail } : {}), at: e.at });
        break;
      case "turn":
        finishStream();
        model = e.model; effort = e.effort; turnStartedAt = e.at;
        break;
      case "thinking": {
        const key = `h${e.msg}:${e.block}`;
        const prev = byKey.has(key) ? items[byKey.get(key)!] : undefined;
        const text = e.delta ? (prev?.type === "thinking" && typeof prev.text === "string" ? prev.text : "") + (typeof e.text === "string" ? e.text : e.text.preview) : e.text;
        const item: Item = { type: "thinking", key, ver: `h${e.seq}`, msg: e.msg, text, streaming: e.delta === true, at: e.at };
        if (e.delta) put(item); else putFinal(item);
        break;
      }
      case "narration": {
        // A progress sentence between tool calls is the model's words, drawn where it wrote them: the
        // tool runs on either side stay separate, and the thinking that streamed here is this row, no longer live.
        putFinal({ type: "assistant", key: `n${e.msg}:${e.block}`, ver: `n${e.seq}`, text: e.text, streaming: false, tools: [], model: model ?? "", at: e.at }, `h${e.msg}:${e.block}`);
        break;
      }
      case "delta": {
        const key = `a${e.msg}`;
        const prev = byKey.has(key) ? items[byKey.get(key)!] : undefined;
        const text = (prev?.type === "assistant" && typeof prev.text === "string" ? prev.text : "") + e.text;
        put({ type: "assistant", key, ver: `d${e.seq}`, text, streaming: true, tools: prev?.type === "assistant" ? prev.tools : [], model: model ?? "", at: e.at });
        break;
      }
      case "assistant": {
        const key = `a${e.msg}`;
        const previous = byKey.has(key) ? items[byKey.get(key)!] : undefined;
        const results = new Map(previous?.type === "assistant" ? previous.tools.map(tc => [tc.id, tc.result]) : []);
        const tools: ToolView[] = e.tools.map(tc => ({ ...tc, ...(results.get(tc.id) ? { result: results.get(tc.id)! } : {}) }));
        // The transcript can confirm an earlier answer after another row has started streaming.
        // Replace the known row only; a genuinely new answer still ends the preceding progress.
        // A fresh tail omits superseded deltas, so there may be no previous row in this copy.
        const late = streamingKey !== null && e.streamedFrom !== undefined && e.streamedFrom < fold.streamingSince;
        const write = previous || late ? putFinal : put;
        write({ type: "assistant", key, ver: `f${e.seq}`, text: e.text, ...(e.images ? { images: e.images } : {}), ...(e.files ? { files: e.files } : {}), streaming: false, tools, model: e.model, at: e.at });
        const idx = byKey.get(key)!;
        tools.forEach((tc, i) => toolOwner.set(tc.id, { item: idx, tool: i }));
        break;
      }
      case "tool_result": {
        const owner = toolOwner.get(e.toolUseId);
        const item = owner ? items[owner.item] : undefined;
        if (owner && item?.type === "assistant") {
          const tools = item.tools.slice();
          // An artifact's title is its one-liner: the call itself only knows a description.
          tools[owner.tool] = { ...tools[owner.tool]!, ...(e.artifact ? { summary: e.artifact.title } : {}), result: { ok: e.ok, text: e.text, ...(e.images ? { images: e.images } : {}), ...(e.files ? { files: e.files } : {}), ...(e.artifact ? { artifact: e.artifact } : {}) } };
          items[owner.item] = { ...item, tools, ver: `${item.ver}r${e.seq}` };
        }
        break;
      }
      case "subagent": {
        // A later event that does not name the effort keeps the one already recorded for this worker.
        const previous = byKey.has(`s${e.toolUseId}`) ? items[byKey.get(`s${e.toolUseId}`)!] : undefined;
        const effort = e.effort ?? (previous?.type === "subagent" ? previous.effort : undefined);
        const background = e.background ?? (previous?.type === "subagent" ? previous.background : undefined);
        const ends = previous?.type === "subagent" ? previous.ends : undefined;
        const told = e.status === "running" ? ends : [...ends ?? [], { at: items.length, status: e.status }];
        put({ type: "subagent", key: `s${e.toolUseId}`, ver: `${e.seq}`, toolUseId: e.toolUseId, sub: e.sub, description: e.description, model: e.model, ...(e.modelLabel ? { modelLabel: e.modelLabel } : {}), ...(effort ? { effort } : {}), ...(background ? { background } : {}), ...(told ? { ends: told } : {}), status: e.status, steps: e.steps });
        break;
      }
      case "permission":
        finishStream();
        put({ type: "permission", key: `p${e.id}`, ver: `${e.seq}`, id: e.id, tool: e.tool, title: e.title, summary: e.summary, input: e.input, canAlways: e.canAlways, ...(e.alwaysAllow ? { alwaysAllow: e.alwaysAllow } : {}), ...(e.requestKind ? { requestKind: e.requestKind } : {}), ...(e.questions ? { questions: e.questions } : {}), decision: null, at: e.at });
        break;
      case "permission_decided": {
        const at = byKey.get(`p${e.id}`);
        const item = at === undefined ? undefined : items[at];
        if (item?.type === "permission") items[at!] = { ...item, decision: e.decision, ...(e.ruleStatus ? { ruleStatus: e.ruleStatus } : {}), ...(e.reason ? { reason: e.reason } : {}), ver: `${item.ver}d${e.seq}` };
        break;
      }
      case "result": {
        // A queued next turn can already be running in the final snapshot.
        // Completion belongs to this point in the log, not only to the final state.
        finishStream();
        turns++;
        const turn = atStart ? turns : undefined;
        put({ type: "result", key: `r${e.seq}`, ver: "1", ok: e.ok, ...(e.error ? { error: e.error } : {}), ms: e.ms, model: model ?? "", effort, ...(turn === undefined ? {} : { turn }) });
        settleCommands(e.ok);
        turnStartedAt = null;
        break;
      }
      case "state":
        state = e.state;
        if (state !== "running" && state !== "starting") finishStream();
        // Idle ends a Mac session's turn (it has no result event); "stopped" is a host restart's blip, not an end.
        // A host-run turn's result settled its commands already, so only a Claude app turn's are left here.
        if (e.state === "idle" || e.state === "error") { turnStartedAt = null; settleCommands(e.state === "idle"); }
        else if (e.state === "running" && turnStartedAt === null) turnStartedAt = e.at;
        break;
      case "figures":
        figures = e.figures;
        break;
      case "settings": {
        // One durable row per operation: a late answer replaces its earlier unknown result.
        // A pending answer names what will apply, not the values it leaves in force until then.
        const outcome = settingsOutcome(e);
        const values = outcome === "pending" && e.pending ? e.pending : e;
        put({ type: "notice", key: `settings:${e.reqId}`, ver: `${e.seq}`, code: `settings_${outcome}`,
          text: [values.model, values.effort, e.permissionMode, ...Object.values(e.errors ?? {})].filter(Boolean).join(" · ") });
        break;
      }
      case "notice":
        if (e.code === "interrupted" || e.code === "host_restarted") finishStream();
        put({ type: "notice", key: `n${e.seq}`, ver: "1", code: e.code, ...(e.text ? { text: e.text } : {}) });
        break;
    }
    if (state !== "running" && state !== "starting" && state !== "waiting") settledAt = e.at;
  }
  Object.assign(fold, { state, figures, model, effort, turnStartedAt, lastSeq, streamingKey, awaiting, turns, settledAt });
}

/** What the folded events and the unacknowledged messages show. The fold itself is not touched. */
function viewOf(fold: Fold, outbox: readonly Outgoing[], deferUnknownStream = false): SessionView {
  const items = fold.items.slice();
  const added = new Map<string, number>();
  for (const o of outbox) {
    if (fold.seenUser.has(o.clientMsgId)) continue;
    // The version carries the upload's progress too, so a row redraws as its chunks go.
    const item: Item = { type: "user", key: `u${o.clientMsgId}`, ver: `${o.state}${o.sent ?? ""}/${o.total ?? ""}${o.error ? `:${o.error}` : ""}`, text: o.text, at: o.at, queued: o.state, clientMsgId: o.clientMsgId,
      ...(o.error ? { error: o.error } : {}), ...(o.previews?.length ? { previews: o.previews } : {}), ...(o.sent !== undefined ? { progress: { sent: o.sent, total: o.total ?? 0 } } : {}) };
    const at = fold.byKey.get(item.key) ?? added.get(item.key);
    if (at === undefined) { added.set(item.key, items.length); items.push(item); }
    else items[at] = item;
  }
  // A partial page may start inside a turn. Mobile checks the current host summary separately.
  // Only defer the projection, never promote a final or change the state of the reusable fold.
  const defer = deferUnknownStream && !fold.atStart && fold.state === null;
  if (!defer && fold.state !== "running" && fold.state !== "starting" && fold.streamingKey !== null) {
    const index = fold.byKey.get(fold.streamingKey);
    const item = index === undefined ? undefined : items[index];
    if (index !== undefined && (item?.type === "assistant" || item?.type === "thinking")) items[index] = { ...item, streaming: false, ver: `${item.ver}s` };
  }
  const open = items.filter((i): i is Extract<Item, { type: "permission" }> => i.type === "permission" && i.decision === null);
  return { items, state: fold.state, figures: fold.figures, model: fold.model, effort: fold.effort, open, turnStartedAt: fold.turnStartedAt, lastSeq: fold.lastSeq, settledAt: fold.settledAt };
}

/**
 * Reduce a session's loaded events (ascending seq; gaps allowed, duplicates ignored) and the
 * messages this phone has not seen acknowledged yet.
 */
export function reduce(events: readonly SessionEvent[], outbox: readonly Outgoing[] = [], atStart = false): SessionView {
  const fold = newFold(atStart);
  foldEvents(fold, events);
  return viewOf(fold, outbox);
}

/**
 * `reduce` for a screen that gets its events in batches: the same view for the same inputs, but
 * only the events past the ones already folded are folded again. A list that is not an extension of
 * the last one (an older page prepended, an event replaced, another session, a changed `atStart`)
 * starts over, so the answer never differs from `reduce`'s.
 */
export class IncrementalTimeline {
  private fold: Fold | null = null;
  private seen: readonly SessionEvent[] = [];
  view(events: readonly SessionEvent[], outbox: readonly Outgoing[] = [], atStart = false, deferUnknownStream = false): SessionView {
    let fold = this.fold;
    if (!fold || fold.atStart !== atStart || !extendsList(this.seen, events)) { fold = this.fold = newFold(atStart); this.seen = []; }
    if (events.length > this.seen.length) foldEvents(fold, this.seen.length ? events.slice(this.seen.length) : events);
    this.seen = events;
    return viewOf(fold, outbox, deferUnknownStream);
  }
}

// ---- live activity (activityV1) ----------------------------------------------------------------------------------

/**
 * What a client holds of a session's live activity: the host's status line and its tool rows (keyed by scope and
 * call id), with the host time of the newest frame and when this client received it, so an elapsed time is the host's
 * own measure plus the time since receipt, never a difference against this device's clock.
 */
export interface LiveActivity { activity: SessionActivity | null; tools: ReadonlyMap<string, ToolActivity>; at: number; receivedAt: number }
const LIVE_TOOLS_KEPT = 300;
const liveKey = (row: Pick<ToolActivity, "scope" | "id">): string => `${row.scope}\u0000${row.id}`;

/**
 * Folds one `activity` frame. `reset` (an attach) replaces the rows; otherwise a row's newest state replaces the one
 * held, except that an ended call is never reopened by a late `running` (only an abort refines an error). A status line
 * of the same turn with an older revision does not replace a newer one.
 */
export function applyActivityFrame(prev: LiveActivity | undefined, frame: ActivityFrame, receivedAt: number): LiveActivity {
  const tools = new Map(frame.reset ? [] : prev?.tools ?? []);
  for (const row of frame.tools) {
    const key = liveKey(row);
    const old = tools.get(key);
    if (old && old.state !== "running") {
      if (row.state === "running") continue;
      if (row.state !== old.state && !(row.state === "interrupted" && old.state === "error")) continue;
    }
    tools.delete(key);
    tools.set(key, row);
  }
  while (tools.size > LIVE_TOOLS_KEPT) tools.delete(tools.keys().next().value!);
  const held = prev?.activity, next = frame.activity;
  const activity = held && next && held.turnId === next.turnId && next.revision < held.revision ? held : next;
  return { activity, tools, at: frame.at, receivedAt };
}

/** Milliseconds since `startedAt` (host time), measured against the host's clock at the frame and this client's since. */
export function liveElapsedMs(startedAt: number, live: Pick<LiveActivity, "at" | "receivedAt">, now: number): number {
  return Math.max(0, live.at - startedAt + Math.max(0, now - live.receivedAt));
}

/**
 * A worker's live rows: the scopes its rows carry (the mod scopes a worker's calls by the Agent call that started it;
 * the host's `sub-<id>` is accepted too) and whether it runs now (no clock runs on a worker that ended).
 */
export interface LiveScope { scopes: ReadonlySet<string>; running: boolean }
export function workerScope(worker: { toolUseId: string; sub: string; status: string }): LiveScope {
  return { scopes: new Set([worker.toolUseId, worker.sub]), running: worker.status === "running" };
}

const liveOf = (row: ToolActivity): LiveCall => ({ state: row.state, ...(row.reason ? { reason: row.reason } : {}), ...(row.startedAt !== undefined ? { startedAt: row.startedAt } : {}), ...(row.endedAt !== undefined ? { endedAt: row.endedAt } : {}), ...(row.durationMs !== undefined ? { durationMs: row.durationMs } : {}) });
const liveVer = (live: LiveCall | undefined): string => live ? `${live.state[0]}${live.durationMs ?? ""}` : "";

/**
 * The view with each main-loop call's live state merged into its transcript row by call id (the same key the row,
 * its result and the live state share, so expanding a row keeps working through its end and its result). A call the
 * transcript has not written yet, of the turn running now, is drawn as a row of its own at the end, under the key its
 * group will keep once the transcript has it (`g<call id>`). A call still `running` whose turn is not the one the
 * status line names is shown without a live state: no clock runs on a turn that is over. With `worker`, the same for a
 * worker's own conversation: its rows, live while it runs. Pure; the view is not touched.
 */
export function withToolActivity(view: SessionView, live: LiveActivity | undefined, worker?: LiveScope): SessionView {
  if (!live || !live.tools.size) return view;
  // A worker's view: its own rows (scoped by the Agent call that started it), live while the worker runs.
  const turn = worker ? null : live.activity && !live.activity.stale ? live.activity.turnId : null;
  const open = worker ? worker.running : turn !== null;
  const main = new Map<string, ToolActivity>();
  for (const row of live.tools.values()) if (worker ? worker.scopes.has(row.scope) : row.scope === "main") main.set(row.id, row);
  if (!main.size) return view;
  const current = (row: ToolActivity): boolean => worker ? worker.running : turn !== null && row.turnId === turn;
  const shown = (row: ToolActivity): boolean => row.state !== "running" || current(row);
  const owned = new Set<string>();
  const items: Item[] = view.items.map(item => {
    if (item.type !== "assistant" || !item.tools.length) return item;
    let changed = false;
    const tools = item.tools.map(tool => {
      owned.add(tool.id);
      const row = main.get(tool.id);
      if (!row || !shown(row)) return tool;
      changed = true;
      return { ...tool, live: liveOf(row) };
    });
    return changed ? { ...item, tools, ver: `${item.ver}:L${tools.map(tool => liveVer(tool.live)).join(",")}` } : item;
  });
  if (open) {
    for (const row of main.values()) {
      if (!current(row) || owned.has(row.id)) continue;
      const live = liveOf(row);
      items.push({ type: "assistant", key: `L${row.id}`, ver: `L${liveVer(live)}`, text: "", streaming: false, tools: [{ id: row.id, name: row.name, summary: row.summary, live }], model: view.model ?? "", at: row.startedAt ?? 0 });
    }
  }
  return { ...view, items };
}

/** `next` starts with exactly the events of `prev` (the same objects, in the same places). */
function extendsList(prev: readonly SessionEvent[], next: readonly SessionEvent[]): boolean {
  if (next === prev) return true;
  if (next.length < prev.length) return false;
  for (let i = 0; i < prev.length; i++) if (next[i] !== prev[i]) return false;
  return true;
}

export type ActivityRow = { type: "tool"; tool: ToolView } | (Extract<Item, { type: "subagent" }> & { call?: ToolView });
export type { FinishedAgent };
export interface ToolGroup {
  type: "toolGroup"; key: string; ver: string; rows: ActivityRow[];
  tools: number; workers: number; running: boolean; latest: string;
  /** Background workers whose end arrived while this group was the latest activity; absent on most groups. */
  finished?: FinishedAgent[];
}
/** A reply button in a turn's closing box: `label` on the button, `message` what a tap sends. */
export type { WrapUpReply };
/** The Code tab's closing box (its wrap_up tool): drawn only when the turn leaves the person a question. */
export interface WrapUp { type: "wrapUp"; key: string; ver: string; recap: string; ask: string; replies: WrapUpReply[]; blocked: boolean; answered: boolean }
/** The Code tab's chapter mark (its mark_chapter tool): a divider where the work moved to a new phase. */
export interface Chapter { type: "chapter"; key: string; ver: string; title: string; summary: string }
export type TimelineItem = Item | ToolGroup | WrapUp | Chapter;

/** A tool call that draws a "visualize" widget rather than doing work: `show_widget` or `…__show_widget`. */
export const isWidgetTool = (name: string): boolean => name === "show_widget" || name.endsWith("__show_widget");

/** The Claude app's tool that publishes a page (`claude.ai/artifact/…`). */
export const ARTIFACT_TOOL = "Artifact";

// The Claude app's Code-tab tools, which draw something of their own there (only its sessions call them).
const PLAN_TOOL = "mcp__ccd_turn__update_plan";
const CHAPTER_TOOL = "mcp__ccd_session__mark_chapter";

function inputOf(tool: ToolView): Record<string, unknown> | null {
  if (typeof tool.input !== "string") return null;
  try {
    const value: unknown = JSON.parse(tool.input);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; } // Untrusted model input.
}
const words = (value: unknown, max: number): string => typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
/** An assistant row that says or shows something of its own (not only calls). */
const hasWords = (item: Extract<Item, { type: "assistant" }>): boolean =>
  typeof item.text !== "string" || !!item.text.trim() || !!item.images?.length || !!item.files?.length || !!item.streaming;

/** The closing box a wrap_up call draws, with the Claude app's limits (wrap-up.ts, which the host
 * reads its pushes and status line from too); null when it has no question (the app draws no box
 * then), undefined when its input cannot be read (it stays a tool row). */
function wrapUpOf(tool: ToolView, ver: string): WrapUp | null | undefined {
  const input = inputOf(tool);
  if (!input) return undefined;
  const { recap, ask, replies, blocked } = wrapUpFields(input);
  if (!ask && !replies.length) return null;
  return { type: "wrapUp", key: `w${tool.id}`, ver, recap, ask, replies, blocked, answered: false };
}

/** The i18n key for a command's state word, shared by both clients. */
export const controlTextKey = (command: ControlCommand, state: Extract<Item, { type: "control" }>["state"]): string => `control.${command}.${state}`;

/** The tool a Code-tab session uses to hand the person files, with a caption. */
export const SEND_FILE_TOOL = "SendUserFile";
const IMAGE_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const isImage = (file: SessionFile): boolean => file.status === "ready" && !!file.blob && IMAGE_TYPES.has(file.mediaType);

/**
 * What a SendUserFile call says in the Claude app's Code tab: not a tool row but words. Its caption
 * is text, its pictures stand under it, and any other file (or one that could not be handed over) is a
 * file card; the call counts in no group. The app does this for a call that has not failed and has
 * a caption, or finished with files; any other call stays a row.
 */
function sentFiles(tool: ToolView): { caption: string; images: ImagePart[]; files: SessionFile[] } | null {
  if (tool.name !== SEND_FILE_TOOL || tool.result?.ok === false) return null;
  const caption = stringField(inputOf(tool), "caption");
  const files = tool.files ?? [];
  if (!caption.trim() && !(tool.result?.ok === true && files.length > 0)) return null;
  return { caption, images: files.filter(isImage).map((file): ImagePart => ({ type: "image", mediaType: file.mediaType, blob: file.blob! })), files: files.filter(file => !isImage(file)) };
}

/**
 * Drops items before `timelineItems` and keeps a background worker's `ends[].at` true: each `at` counts
 * the items that stood before the end event, so it moves back by the dropped items before it.
 */
export function dropItems<T extends { type: string }>(items: readonly T[], drop: (item: T, index: number) => boolean): T[] {
  const dropped = new Array<number>(items.length + 1).fill(0);
  items.forEach((item, i) => { dropped[i + 1] = dropped[i]! + (drop(item, i) ? 1 : 0); });
  const kept: T[] = [];
  items.forEach((item, i) => {
    if (dropped[i + 1]! !== dropped[i]!) return;
    const ends = item.type === "subagent" ? (item as unknown as Extract<Item, { type: "subagent" }>).ends : undefined;
    kept.push(ends?.some(end => dropped[Math.min(end.at, items.length)]! > 0)
      ? { ...item, ends: ends.map(end => ({ ...end, at: end.at - dropped[Math.min(end.at, items.length)]! })) }
      : item);
  });
  return kept;
}

/** Presentation only: text, permissions and turn boundaries separate consecutive activity. */
export function timelineItems(view: Pick<SessionView, "items" | "state" | "settledAt">): TimelineItem[] {
  const result: TimelineItem[] = [];
  const workers = new Map(view.items.flatMap(i => i.type === "subagent" ? [[i.toolUseId, i] as const] : []));
  const calls = new Map(view.items.flatMap(i => i.type === "assistant" ? i.tools.map(t => [t.id, t] as const) : []));
  const owned = new Set(calls.keys());
  // A background worker's end is a notice that arrives later, wherever the conversation is then: it
  // is counted by the group that is open at that point, in the order the notices arrived. With no
  // group open it is a row of its own, and stays one: drawn last, it was already on screen, so a call
  // that comes after it must not take it into a new row of another key (2026-12-01, measured: the row
  // vanished under the next group 61 times in one day's session).
  const ends = new Map<number, FinishedAgent[]>();
  // Which notice of its worker each end is: a worker may tell its end again, and each row needs its own key.
  const nthOf = new WeakMap<FinishedAgent, number>();
  for (const item of view.items) {
    if (item.type !== "subagent" || !item.ends?.length) continue;
    const call = calls.get(item.toolUseId);
    if (item.background !== true && !(call && inputOf(call)?.run_in_background === true)) continue;
    item.ends.forEach((end, nth) => {
      const finished: FinishedAgent = { id: item.toolUseId, status: end.status, description: item.description };
      nthOf.set(finished, nth);
      ends.set(end.at, [...ends.get(end.at) ?? [], finished]);
    });
  }
  const arrivals = [...ends.keys()].sort((a, b) => a - b);
  let next = 0;
  let held: FinishedAgent[] = [];
  let group: ToolGroup | null = null;
  const note = (group: ToolGroup, ends: FinishedAgent[]): void => {
    group.finished = [...group.finished ?? [], ...ends];
    group.ver += ends.map(end => `:${end.id}${end.status}`).join("");
  };
  const arrive = (index: number): void => {
    while (next < arrivals.length && arrivals[next]! <= index) {
      const list = ends.get(arrivals[next++]!)!;
      if (group) note(group, list); else held.push(...list);
    }
  };
  // The notices no group took: they head a row of their own (no calls in it), so the end is not lost.
  const flushHeld = (): void => {
    if (!held.length) return;
    const own: ToolGroup = { type: "toolGroup", key: `g${held[0]!.id}:end${nthOf.get(held[0]!) ?? 0}`, ver: "", rows: [], tools: 0, workers: 0, running: false, latest: held[0]!.description };
    note(own, held);
    held = [];
    group = null;
    result.push(own);
  };
  const add = (row: ActivityRow, key: string, ver: string): void => {
    if (!group) {
      flushHeld();
      group = { type: "toolGroup", key: `g${key}`, ver: "", rows: [], tools: 0, workers: 0, running: false, latest: "" };
      result.push(group);
    }
    group.rows.push(row);
    group.ver += ver;
    if (row.type === "tool") {
      if (row.tool.name === "Agent" || row.tool.name === "Task") group.workers++;
      else group.tools++;
      group.latest = row.tool.summary || row.tool.name;
    }
    else { group.workers++; group.latest = row.description; }
  };
  // The closing box sits under whatever the turn says after it, as in the Claude app: it is held until
  // the turn ends (its result, or the person's next message), or until more work follows its closing
  // words. A Claude app transcript has no result line, and the next turn may start without a message of
  // the person's (a notification, a side session's report): that turn comes after the box (2026-12-01,
  // a box answered long before sat under three later turns).
  let wrap: WrapUp | null = null;
  let wrapSaid = false;
  /** The API message whose words closed the turn: its next text block (a Claude app line per block,
   * keyed `<message>:<block>`) is more of the same answer, not a later turn. */
  let wrapSaidBy = "";
  const messageOf = (item: { key: string }): string => item.key.slice(1).replace(/:\d+$/, "");
  /** When the call that drew the waiting box arrived. */
  let wrapAt = 0;
  const flushWrap = (): void => { flushHeld(); wrapSaid = false; if (wrap) { group = null; result.push(wrap); wrap = null; } };
  for (const [index, item] of view.items.entries()) {
    arrive(index);
    if (item.type === "subagent") {
      if (!owned.has(item.toolUseId)) add(item, item.key, item.ver);
      continue;
    }
    if (item.type === "assistant") {
      if (wrap && wrapSaid && messageOf(item) !== wrapSaidBy && (hasWords(item) || item.tools.some(tool => tool.name !== PLAN_TOOL && tool.name !== WRAP_TOOL))) flushWrap();
      // The host adds what a SendUserFile hands over to the message's own images and files; they belong
      // to the call's words, below, not to the message's text.
      const sent = new Map(item.tools.flatMap(tool => { const spoken = sentFiles(tool); return spoken ? [[tool.id, spoken] as const] : []; }));
      const own = [...sent.values()];
      const blobs = new Set(own.flatMap(spoken => spoken.images.map(image => image.blob)));
      const ids = new Set(own.flatMap(spoken => spoken.files.map(file => file.id)));
      const images = sent.size ? item.images?.filter(image => !image.blob || !blobs.has(image.blob)) : item.images;
      const files = sent.size ? item.files?.filter(file => !ids.has(file.id)) : item.files;
      if (typeof item.text !== "string" || item.text.trim() || images?.length || files?.length || item.streaming) {
        // An end no group took is told first: it arrived before these words.
        flushHeld();
        group = null;
        result.push({ ...item, ...(images ? { images } : {}), ...(files ? { files } : {}), tools: [] });
        // A progress sentence (narration, key "n…") is not the closing words: the answer still follows it.
        if (wrap && !item.key.startsWith("n")) { wrapSaid = true; wrapSaidBy = messageOf(item); }
      }
      for (const tool of item.tools) {
        const spoken = sent.get(tool.id);
        if (spoken) {
          flushHeld();
          group = null;
          result.push({ ...item, key: `${item.key}:${tool.id}`, ver: `${item.ver}:${tool.id}`, text: spoken.caption, images: spoken.images, files: spoken.files, streaming: false, tools: [] });
          continue;
        }
        // The dock shows the task list; the closing box and chapters draw themselves.
        if (tool.name === PLAN_TOOL) continue;
        if (tool.name === WRAP_TOOL) {
          const box = wrapUpOf(tool, item.ver);
          if (box !== undefined) { if (box) { if (wrap) flushWrap(); wrap = box; wrapSaid = false; wrapAt = item.at; } continue; }
        }
        const chapter = tool.name === CHAPTER_TOOL ? inputOf(tool) : null;
        if (chapter && words(chapter.title, 80)) {
          flushHeld();
          group = null;
          result.push({ type: "chapter", key: `c${tool.id}`, ver: item.ver, title: words(chapter.title, 80), summary: words(chapter.summary, 300) });
          continue;
        }
        // A widget is something to look at, not activity: it stands on its own instead of folding away.
        // An artifact is a page to open, so it stands on its own too (its card shows once the result names the page).
        if (isWidgetTool(tool.name) || tool.name === ARTIFACT_TOOL) {
          flushHeld();
          group = null;
          result.push({ ...item, key: `${item.key}:${tool.id}`, text: "", images: [], files: [], streaming: false, tools: [tool] });
          continue;
        }
        const worker = workers.get(tool.id);
        if (worker) add({ ...worker, call: tool }, worker.key, `${worker.ver}:${item.ver}`);
        else add({ type: "tool", tool }, tool.id, item.ver);
      }
      continue;
    }
    // As in the Claude app's default view, thinking is not drawn and does not split a run (most of it
    // has its text withheld anyway). Narration is not thinking at this point: it became an assistant
    // row above. Only thinking still streaming at the very end shows, as a live line.
    if (item.type === "thinking") continue;
    if (item.type === "user" || item.type === "result" || item.type === "control") flushWrap();
    flushHeld();
    group = null;
    result.push(item);
  }
  arrive(view.items.length);
  // A box still waiting at the end is drawn once its turn has ended, not before: the turn's closing
  // words come after the call that draws it, and would land above a box already on screen (2026-12-01,
  // measured: each such box was pushed down by the words that followed). The end is read from the log
  // (settledAt), not from the session's state now, so a drawn box stays drawn when the next turn starts.
  // A view that does not say (settledAt undefined) draws it at once, as before.
  if (wrap && view.settledAt !== undefined && (view.settledAt === null || view.settledAt < wrapAt)) { flushHeld(); wrap = null; }
  flushWrap();
  // A box the person has answered (a message of theirs follows it) keeps its words but not its buttons;
  // so does one a later box replaced (the Claude app asks only its latest question).
  let answered = false;
  for (let i = result.length - 1; i >= 0; i--) {
    const it = result[i]!;
    // Only the person's own message answers it: another session's message is not their reply.
    if (it.type === "user" && !it.delivery) answered = true;
    else if (it.type === "wrapUp") {
      if (answered) result[i] = { ...it, answered: true, ver: `${it.ver}a` };
      answered = true;
    }
  }
  const tail = view.items.at(-1);
  if (tail?.type === "thinking" && tail.streaming) result.push(tail);
  // Only the final activity run of the active turn spins, even between tool results.
  const last = result.at(-1);
  if (last?.type === "toolGroup" && last.rows.length > 0 && (view.state === "running" || view.state === "starting" || view.state === "waiting")) {
    last.running = true;
    last.ver += "running";
  }
  return result;
}

export type WorkerItem = Extract<ActivityRow, { type: "subagent" }>;

/** Resolve within the conversation that launched the worker, retaining the full launch input. */
export function workerFor(items: readonly TimelineItem[], sub: string, label: string, status: WorkerItem["status"] = "running"): WorkerItem {
  for (const item of items) {
    if (item.type === "subagent" && item.sub === sub) return item.status === "running" && status !== "running" ? { ...item, status } : item;
    if (item.type === "toolGroup") for (const row of item.rows) if (row.type === "subagent" && row.sub === sub) return row.status === "running" && status !== "running" ? { ...row, status } : row;
  }
  return { type: "subagent", key: `s${sub}`, ver: "0", toolUseId: sub, sub, description: label, model: null, status, steps: 0 };
}

/** Labels are not instructions; a later follow-up must not replace the worker's actual launch prompt. */
export function workerPrompt(input: string): string { return stringField(toolInput(input), "prompt"); }
/** `live`/`scope`: the session's live rows (activityV1) and the worker's share of them, merged as the main view's are. */
export function workerConversationItems(events: readonly SessionEvent[], prompt: string, live?: LiveActivity, scope?: LiveScope): TimelineItem[] {
  const items = timelineItems(scope ? withToolActivity(reduce(events), live, scope) : reduce(events));
  const first = items.find(item => item.type === "user" || item.type === "assistant" || item.type === "toolGroup");
  if (first?.type === "user" || !prompt.trim()) return items;
  return [{ type: "user", key: "worker-prompt", ver: prompt, text: prompt, at: 0 }, ...items];
}

/** Merge a page into a sorted event list without duplicates (pages may overlap after a reconnect). */
export function mergeEvents(into: SessionEvent[], page: readonly SessionEvent[]): SessionEvent[] {
  if (page.length === 0) return into;
  const first = page[0]!.seq;
  const last = page[page.length - 1]!.seq;
  const head = into.length ? into[0]!.seq : Infinity;
  const tail = into.length ? into[into.length - 1]!.seq : -Infinity;
  if (first > tail) return into.concat(page);
  if (last < head) return page.concat(into);
  const map = new Map<number, SessionEvent>();
  for (const e of into) map.set(e.seq, e);
  for (const e of page) map.set(e.seq, e);
  return Array.from(map.values()).sort((a, b) => a.seq - b.seq);
}
