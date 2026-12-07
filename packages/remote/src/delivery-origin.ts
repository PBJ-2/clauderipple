// A user line another Claude app session delivered: who sent it and how that session relates to this one, from the
// engine's structured `origin` and the app's own session records only. Pure; desktop.ts reads the line and the records.
//
// Shapes pinned from this computer's transcripts and app records (read only, 2026-12-08):
// - a user line, `isMeta: true`, `origin: { kind: "peer", from: "local_<uuid>", name?, body?, hostInjected, fromMode }`,
//   its content the engine's wrapper ("Another Claude session sent a message: <cross-session-message from=… from-name=…>
//   <body></cross-session-message> …instructions to the model…");
// - a `queued_command` attachment (it arrived mid-turn), `attachment.origin: { kind: "peer", from: "uds:<socket>",
//   fromSession: "local_<uuid>", name, body, msg_id, verifiedLocal, verifiedPeerPid }`, its prompt the same wrapper;
// - the app record `claude-code-sessions/<account>/<scope>/local_<uuid>.json` of a session another one started:
//   `spawnedFrom: { sessionId: "local_<parent uuid>", taskId, title?, sideSession, … }` (the app's parent_session_id),
//   kept after the person moves it to the top level, which sets `lineageDetached: true`.
import type { Delivery } from "./protocol.ts";

type RecordValue = Record<string, unknown>;
const APP_ID = /^local_[\w-]{1,94}$/;
const TITLE_CHARS = 160;
/** The wrapper's own element around the sender's words. */
const WRAPPED = /<cross-session-message\b[^>]*>\r?\n?([\s\S]*?)\r?\n?<\/cross-session-message>/;

export interface PeerMessage {
  /** the sender's app session id (`local_…`), when the engine named it */
  senderAppId?: string;
  /** the sender's title as the engine recorded it */
  title?: string;
  /** what the sender wrote: the engine's `body`, else the inside of its wrapper; never the instructions around it */
  body: string;
}

const object = (value: unknown): RecordValue | null => value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : null;

/** The message another session sent, when `origin` is the engine's structured peer origin; null for anything else. */
export function peerMessage(origin: unknown, wrapped: string): PeerMessage | null {
  const o = object(origin);
  if (o?.kind !== "peer") return null;
  const sender = [o.fromSession, o.from].find((value): value is string => typeof value === "string" && APP_ID.test(value));
  // A worker's message (`from` and `senderTaskId` its task id, seen 2026-12-08) is not another session's: the app
  // labels those apart, so it is left as it was (not drawn) rather than called a session's message.
  if (!sender && typeof o.senderTaskId === "string") return null;
  const title = typeof o.name === "string" ? o.name.trim().replace(/\s+/g, " ").slice(0, TITLE_CHARS) : "";
  const body = typeof o.body === "string" ? o.body : WRAPPED.exec(wrapped)?.[1] ?? "";
  return { ...(sender ? { senderAppId: sender } : {}), ...(title ? { title } : {}), body: body.trim() };
}

/** What the app's record of the sender says about where it came from. */
export interface SenderRecord { spawnedFrom: string | undefined; detached: boolean }

/**
 * How the sender relates to the receiving session. `nested` only when the sender's own app record names the receiving
 * app session as the one that started it (and it was not moved to the top level since); `peer` for any other named
 * sender; `unknown` without one. `settled`: false while a record that could still make it `nested` is not readable
 * (the receiver's app id, or the sender's record), so the caller may ask again later.
 */
export function deliveryRelationship(senderAppId: string | undefined, receiverAppId: string | undefined, sender: SenderRecord | undefined): { relationship: Delivery["relationship"]; settled: boolean } {
  if (!senderAppId) return { relationship: "unknown", settled: true };
  if (!receiverAppId || !sender) return { relationship: "peer", settled: false };
  return { relationship: sender.spawnedFrom === receiverAppId && !sender.detached ? "nested" : "peer", settled: true };
}
