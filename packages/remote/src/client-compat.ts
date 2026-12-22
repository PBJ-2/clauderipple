// Downgrade at the connection boundary only: logs and other clients retain the full truth.
import { handoffUnavailableText } from "./handoff.ts";
import { APP_VIEW, LEGACY_LAST_SEQ, CLIENT_FEATURES, type ClientFeature, type HostMsg, type SessionEvent, type SessionSummary, type SettingsResult } from "./protocol.ts";

export function clientFeatures(value: unknown): Set<ClientFeature> {
  return new Set(CLIENT_FEATURES.filter(feature => Array.isArray(value) && value.includes(feature)));
}

/**
 * Delivery records (deliveryV1) and gated desktop progress (liveThinkingV1) are not
 * sent to it at all (see `clientEvents`), so they do not take a slot in its bounded event cache and push rows it does
 * draw out to an older page.
 */
export function undrawn(event: SessionEvent, features: ReadonlySet<ClientFeature>): boolean {
  if (event.kind === "thinking" && event.desktopLive) return !features.has("liveThinkingV1");
  return (event.kind === "user" && !!event.delivery || event.kind === "delivery_update") && !features.has("deliveryV1");
}

/**
 * The events of a frame for one client. An app without deliveryV1 gets no line it does not draw: its replay then has
 * a gap in `seq`, which it already meets (a streamed delta its message later replaced is skipped the same way), and the
 * host's own cursor for it follows the log, not the frame, so a reconnect resumes from the last line it drew.
 */
export function clientEvents(events: readonly SessionEvent[], features: ReadonlySet<ClientFeature>): SessionEvent[] {
  return events.filter(event => !undrawn(event, features)).map(event => clientEvent(event, features));
}

export function clientEvent(event: SessionEvent, features: ReadonlySet<ClientFeature>): SessionEvent {
  if (event.kind === "thinking" && event.desktopLive) {
    // A single-event projection must not leak a gated payload either. Whole frames omit it below.
    if (undrawn(event, features)) return { kind: "delivery_update", clientMsgId: "", delivery: { kind: "peer", relationship: "unknown" }, seq: event.seq, at: event.at };
    const { desktopLive: _, ...visible } = event;
    return visible;
  }
  let next = event;
  // An app without genericItemsV1 shows a visible record's words as the one notice it draws as plain text, in the
  // same place (seq and at kept: no gap in its replay); a record with nothing to show goes as it is, a kind its
  // timeline does not draw.
  // An app without deliveryV1 never had these lines (a delivered message was a meta line the host dropped), and would
  // draw one as the person's own bubble. A frame to it leaves them out (`clientEvents`); a single event that reaches
  // here anyway goes as an update its timeline does not draw (the same seq and at), with nothing of the sender in it.
  if (undrawn(event, features)) {
    return { kind: "delivery_update", clientMsgId: (event as { clientMsgId: string }).clientMsgId, delivery: { kind: "peer", relationship: "unknown" }, seq: event.seq, at: event.at };
  }
  if (event.kind === "generic_item" && !features.has("genericItemsV1")) {
    if (event.visibility !== "visible" || !event.preview) return event;
    return { kind: "notice", code: "desktop_settings_failed", text: event.preview, seq: event.seq, at: event.at };
  }
  if (!features.has("scopedAlways")) {
    if (event.kind === "permission") {
      const { alwaysAllow: _scope, ...card } = event;
      next = { ...card, canAlways: false };
    } else if (event.kind === "permission_decided" && event.decision === "allow_always") {
      next = { ...event, decision: "allow" };
    }
  }
  // An older app renders an unknown notice code as its key; "{text}" is the one code it can show.
  if (event.kind === "notice" && event.code === "desktop_handoff_unavailable" && !features.has("handoffUnavailableNotice")) {
    next = { ...event, code: "desktop_settings_failed", text: handoffUnavailableText() };
  }
  if (features.has("sessionFiles")) return next;
  // Message-level files come from image references, including ones without an extension or trusted MIME.
  const placeholders = (event.files ?? []).filter(file => file.status !== "ready")
    .map(() => ({ type: "image" as const, mediaType: "image/png" }));
  if (!placeholders.length) return next;
  // Replace unsupported metadata instead of inflating a page beyond the event log's frame budget.
  const { files: _files, ...legacy } = next;
  return { ...legacy, images: [...(next.images ?? []), ...placeholders] };
}

/**
 * A client that does not announce `activityV1` never gets the `activity` field (nor an `activity` frame: server.ts sends
 * those only to clients that asked). An app that does not announce `queueSending` draws every listed queue item with Edit, Remove and Send Now, so an item
 * that is running now (`sending`), or a steer the engine holds for the turn's end (`modHeld`), is left out of its list:
 * it sees the queue as it was before such items were listed. One that announces `appStateV1` gets each Claude app
 * session's APP_VIEW (as the app's fresh row says it, with `stateSource` and `stateObservedAt`); one that does not gets
 * the file-based summary. `board` goes only to a client that announces `boardV1`. In both lists a routine's automatic completion belongs to its run history, not the review queue.
 */
export function clientSessions(sessions: SessionSummary[], features: ReadonlySet<ClientFeature>): SessionSummary[] {
  // The view is the session's whole summary but for the status line the server adds after listing (server.ts listed).
  const appState = features.has("appStateV1");
  const sourced = sessions.map(session => {
    const view = appState ? session[APP_VIEW] : undefined;
    const shown = view && session.activity ? { ...view, activity: session.activity } : view ?? session;
    if (!shown.scheduledRun) return shown;
    // Desktop keeps its unread dot on each run under Routines. The phone flattens those runs into the
    // conversation list. Project only the passive completion, never change the host's push or read records.
    const { scheduledRun: _, ...run } = shown;
    if ((run.state === "idle" || run.state === "stopped") && !run.background && !run.pending && !run.attention?.marked) {
      if (run.unread) run.unread = false;
      if (run.attention?.reason === "finished") run.attention = null;
      // Nothing of it is left to read: no end to show either.
      if (!run.attention) delete run.board;
    }
    return run;
  });
  // The live status line (activityV1) is new: a client that did not ask gets the summary it always had.
  const listed = features.has("activityV1") ? sourced : sourced.map(session => {
    if (!session.activity) return session;
    const { activity: _, ...rest } = session;
    return rest;
  });
  const boarded = features.has("boardV1") ? listed : listed.map(session => {
    if (!session.board) return session;
    const { board: _, ...rest } = session;
    return rest;
  });
  const timed = features.has("liveThinkingV1") ? boarded : boarded.map(session => {
    const lastSeq = session[LEGACY_LAST_SEQ];
    return lastSeq === undefined ? session : { ...session, lastSeq };
  });
  if (features.has("queueSending")) return timed;
  return timed.map(session => {
    if (!session.queue?.some(item => item.sending || item.modHeld)) return session;
    const { queue, ...rest } = session;
    const waiting = queue.filter(item => !item.sending && !item.modHeld);
    return waiting.length ? { ...rest, queue: waiting } : rest;
  });
}

export function settingsResponse(reqId: string, result: SettingsResult, features: ReadonlySet<ClientFeature>): HostMsg {
  if (features.has("settingsResult") || result.status === "applied") return { t: "res", reqId, ok: true, data: result };
  const detail = Object.values(result.errors ?? {}).filter(Boolean).join("; ");
  const message = result.status === "partial" ? "일부 설정을 적용하지 못했습니다." : "설정 적용 여부를 확인할 수 없습니다.";
  return { t: "res", reqId, ok: false, error: detail ? `${message} ${detail}` : message };
}
