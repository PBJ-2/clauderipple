// Which agy session holds which Claude Code conversation, kept on disk so a router restart resumes
// it (ARCHITECTURE §4d-iii). One small JSON file, owner-only (0600 in a 0700 directory), written
// whole and renamed into place.
//
// `historyDigest` is the digest of the conversation as Claude Code will send it back after the last
// turn the router finished on that session. It is cleared (`null`) before any prompt is sent and set
// again only after the turn succeeded, so a crash, a cancel or a failure mid-turn leaves a record
// that never matches: the next turn replays instead of continuing past an unacknowledged reply.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CompactionMark } from "./transcript.ts";

export type Binding = {
  agySessionId: string;
  cwd: string;
  /** The model the agy session was last set to; a turn on another model switches the same session (`configure`). */
  model: string;
  historyDigest: string | null;
  /** agy's last reported context use (`usage_update.used`), for the next turn's opening estimate. */
  used?: number;
  /** The normaliser version `historyDigest` was made under (transcript.ts `NORMALISER_VERSION`); absent = 1. */
  normaliser?: number;
  /**
   * Set when a prompted turn was cut (cancelled, failed, stopped): the digest of its conversation up to
   * its own message, without replies. Only Claude Code's resume note continues the session from it.
   */
  interrupted?: string;
  /**
   * Beside `interrupted`, for a turn cut while it answered a plain message of the person's: the digest of
   * its history and its message's blocks (transcript.ts `cutOf`). Claude Code's "send now" resend of that
   * message with the person's queued words joined on continues the session with only those words.
   */
  cut?: { history: string; blocks: string[] };
  /**
   * Set when a Claude Code session forked from the one this record was made for took it over (`forkedRecord`) and
   * that one's last turn was cut (it had `interrupted`, which the fork drops): the fork's first turn, told as any
   * rewind is, names that cut turn among what is withdrawn. Kept by the fork's claim and gone only once agy took that turn's prompt in, so a turn cut before then is told it again.
   */
  cutBefore?: true;
  /**
   * Beside `interrupted`, for a turn that failed on the router's side after agy took it in and started work
   * (agy silent past the watchdog, its process lost): the request Claude Code would resend (`messagesHash`),
   * when (`at`, for the adapter's `retryWindowMs`), why in the router's words, and the tools agy had started.
   * That resend continues this session, told what already ran, never handed the task again and never
   * refused 409 (2026-12-15, TabRipple). Only within the adapter's `retryWindowMs` of `at`. A new turn's claim
   * drops it; the resend's own continuation carries it until it ends normally, and a continuation that fails
   * keeps it, stamped anew with what it started added.
   */
  resend?: { hash: string; at: number; why: string; started: string[] };
  /**
   * Google refused a file this session's conversation holds ("the file or media data is empty, corrupted, or
   * malformed": a password-protected PDF agy opened). agy sends the file again with every later prompt, so the
   * session answers nothing any more (2026-12-23: ten turns in a row, "뭐야" too; agy's own app dies the same
   * way). The next turn goes on in a fork of it taken at `good`, before the file, or, without one, replays into
   * a fresh session. `files`: what agy had opened, by its own titles; `ran`: the changes the lost turn started.
   */
  mediaRefused?: { files: string[]; ran: string[] };
  /**
   * Where the last turn that ended normally ended: agy's step (the `messageId` of its last words), and the
   * conversation it held there (`notes`: the notifications it had been told). Not kept across agy's own compaction.
   */
  good?: { step: string; history: string; chain: string[]; normaliser: number; notes?: string[] };
  /** agy's own title for the main session's conversation, which answers Claude Code's title request. */
  title?: string;
  /**
   * The chain digests (transcript.ts `chainTail`) of the last prefixes of the history `historyDigest`
   * covers, shortest first: a compaction request summarising a prefix of it runs in this session.
   */
  chain?: string[];
  /** agy compacted this session for Claude Code's compaction: the compacted conversation continues it. */
  compacted?: CompactionMark;
  /**
   * The session began with a replay: the chain digest of the conversation its first prompt held (the
   * history before that turn and its message), which agy got as ONE prompt of its own. A partial
   * compaction whose end lies in that prompt cannot be named in agy's terms (`cutInOpening`).
   * Null: the session began without one (a conversation's first turn). Absent: a record written before
   * this field, which cannot say; a partial compaction of it is written from the transcript.
   */
  opening?: string | null;
  /**
   * The id of agy's question card this session's turn left open (`toolu_agyq_…`), until it is answered
   * or another turn claims the session: an answer carrying it resumes this session even when Claude
   * Code's history no longer matches (it compacted meanwhile) and the router restarted.
   */
  question?: string;
  /**
   * agy's calls of the Claude app's tools (`toolu_agyr_…`, relay.ts) whose result agy has not
   * demonstrably received (§4d-iii "App tools", "Open results"): from the moment the call goes out to
   * Claude Code until agy, written the result, sends another protocol message for the session (or its
   * turn ends normally), or takes in a prompt that told it. `real`: the Claude Code tool; `told`: the
   * result in the router's words, once Claude Code gave it (`relayResultLine`). The next run of agy in
   * the conversation, whatever its kind, tells these first.
   */
  relayOpen?: { id: string; real?: string; told?: string }[];
  /**
   * The Write of agy's plan into Claude Code's plan file that this session's turn sent (`toolu_agyp_…`)
   * and that file: its result arriving after the turn is gone (a router restart, a connection dropped
   * before the approval card went out) still leads to the plan approval card.
   */
  planWrite?: { id: string; file: string };
  /**
   * The question cards whose answers this session's last turn took: a retry of the request that
   * brought one (its response was lost) is never handed to agy again, also after a router restart.
   */
  answered?: string[];
  /**
   * `messagesHash` of each request whose answer this session's last turn took, beside `answered`: the
   * same request resent unchanged is a resend even when it carries the person's words too (those make
   * a request with other messages a new turn, never this one).
   */
  answeredBy?: string[];
  /**
   * When each of `answeredBy`'s requests was taken in, or its turn ended, by hash: the same request is a
   * retry only within the adapter's `retryWindowMs` of it. A hash with no time (a record from before
   * 2026-12-11) is no retry.
   */
  answeredAt?: Record<string, number>;
  /**
   * The person's instruction files (CLAUDE.md and the like) this agy session was told: path →
   * `instructionDigest` of the content. A continued session is told only files new or changed since;
   * absent (a record from before 2026-12-10), the next turn tells it all of them.
   */
  instructions?: Record<string, string>;
  /**
   * The person's mid-turn messages this session's turn steered in (§4d-iii "Steering") that agy has not
   * demonstrably received: from the moment the steer goes out until agy shows it has it (or the turn
   * ends normally). `text`: the words handed agy; `images`: `imageKey` of each image, found again in
   * the request that continues the session. A session continued after a cut (a resume note, a "send
   * now" resend) is told them first; a new claim drops them (a replay's history tells them). `cards`:
   * the router's cards whose results brought it (a steer point's above all); a retry of that result
   * hands agy the words as its task, so they are not told again beside it.
   *
   * `notes`: the entry is Claude Code's notifications that came beside a card's result (index.ts
   * `notificationsBeside`), not the person's words: `text` is the router's words for them, told as they are
   * (never as the person's), and `notes` their keys, kept on `notes` below once agy has them. Claude Code
   * never sends them again, so a turn that could not tell them (its card withdrawn, its mode refused, a cut)
   * leaves them here for the session that continues (red-team round 2, 2026-12-11: they were lost).
   */
  steerPending?: { id: string; text: string; images: string[]; cards?: string[]; notes?: string[] }[];
  /**
   * The task ids of Claude Code's background-work notifications this session was told as a turn of their
   * own (transcript.ts `notificationTurn`), the latest 64: the same notifications again run nothing.
   */
  notes?: string[];
  lastUsed: number;
};

/**
 * A conversation's key: the provider and Claude Code's own identity of the conversation. The model is
 * not part of it (2026-12-10): a model or effort switch mid-conversation sets the new model on the
 * same agy session (`session/set_config_option`) instead of replaying into a new one.
 */
export function conversationKey(provider: string, conversation: string): string {
  return crypto.createHash("sha256").update(JSON.stringify([provider, conversation])).digest("hex").slice(0, 40);
}

/** A binding nobody used for this long is forgotten; its conversation replays into a fresh session. */
export const BINDING_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

/** One file for every Antigravity agent provider of this router: each key already names its provider. */
export function bindingsFile(home: string): string {
  return path.join(home, "antigravity-agent", "bindings.json");
}

/**
 * The key a conversation's record had before 2026-12-10, per model: the provider, the model and the
 * conversation. Read only to carry such a record over to its `conversationKey` (`BindingStore.adopt`).
 */
export function legacyBindingKey(provider: string, model: string, conversation: string): string {
  return crypto.createHash("sha256").update(JSON.stringify([provider, model, conversation])).digest("hex").slice(0, 40);
}

export class BindingStore {
  private readonly file: string;
  private entries: Map<string, Binding> | undefined;
  private readonly warn: (message: string) => void;
  /** Keys whose claim could not be written: never continued again in this process. */
  private readonly unusable = new Set<string>();

  constructor(file: string, warn: (message: string) => void = () => {}) {
    this.file = file;
    this.warn = warn;
  }

  private load(): Map<string, Binding> {
    if (this.entries) return this.entries;
    const entries = new Map<string, Binding>();
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8")) as Record<string, Binding>;
      const now = Date.now();
      for (const [key, value] of Object.entries(raw ?? {})) {
        if (!value || typeof value.agySessionId !== "string" || typeof value.cwd !== "string" || typeof value.model !== "string") continue;
        if (typeof value.lastUsed !== "number" || value.lastUsed < now - BINDING_MAX_AGE_MS) continue;
        entries.set(key, { ...value, historyDigest: typeof value.historyDigest === "string" ? value.historyDigest : null });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.warn(`Antigravity agent bindings unreadable; starting empty (${(error as Error).message})`);
    }
    this.entries = entries;
    return entries;
  }

  /** The record for `key`; none for one marked unusable (`markUnusable`) or unused for `BINDING_MAX_AGE_MS`. */
  get(key: string): Binding | undefined {
    if (this.unusable.has(key)) return undefined;
    const entries = this.load();
    const binding = entries.get(key);
    if (binding && binding.lastUsed < Date.now() - BINDING_MAX_AGE_MS) {
      // A router that ran for a week without writing still forgets it.
      entries.delete(key);
      return undefined;
    }
    return binding;
  }

  /**
   * Write `binding` for `key`, synchronously: a claim must be on disk before the prompt goes out.
   * False when the file could not be written (the record is kept in memory only).
   */
  set(key: string, binding: Binding): boolean {
    const entries = this.load();
    entries.set(key, binding);
    return this.persist();
  }

  /**
   * Carry a conversation's records kept under per-model keys (`legacyBindingKey`, before 2026-12-10)
   * over to `key`: the newest becomes `key`'s record, and all of them leave. Nothing happens when `key`
   * already has a record or none of `legacy` does. Kept in memory until the next write.
   */
  adopt(key: string, legacy: readonly string[]): void {
    const entries = this.load();
    if (entries.has(key)) return;
    let newest: Binding | undefined;
    for (const old of legacy) {
      const binding = entries.get(old);
      if (!binding) continue;
      if (!newest || binding.lastUsed > newest.lastUsed) newest = binding;
      entries.delete(old);
    }
    if (newest) entries.set(key, newest);
  }

  /**
   * Move `from`'s record to `to`, in one write: a Claude Code session forked from another (the person
   * edited a message and resent it) takes over its parent's agy session. A move, never a copy, so two
   * Claude Code conversations never steer one agy session. `rewrite` makes the record the fork holds
   * from the parent's. False, and nothing changed, when `from` has no usable record, `to` already has
   * one, or the file could not be written.
   */
  move(from: string, to: string, rewrite: (record: Binding) => Binding = (record) => record): boolean {
    if (from === to || this.unusable.has(from) || this.unusable.has(to)) return false;
    const entries = this.load();
    const record = entries.get(from);
    if (!record || entries.has(to)) return false;
    entries.set(to, { ...rewrite(record), lastUsed: Date.now() });
    entries.delete(from);
    if (this.persist()) return true;
    entries.delete(to);
    entries.set(from, record);
    return false;
  }

  /**
   * Write `key`'s record back as it is (only `lastUsed` moves): whether a claim could be saved now,
   * asked before a bound session is continued without clearing its digest. A turn whose setup then
   * fails before its prompt leaves the conversation continuable (2026-12-09 review). False when the
   * file could not be written.
   */
  touch(key: string): boolean {
    const entries = this.load();
    const current = entries.get(key);
    if (!current) return false;
    entries.set(key, { ...current, lastUsed: Date.now() });
    return this.persist();
  }

  /**
   * Change an existing record only while it still names `agySessionId` (a newer session may have taken
   * the key). A field given as `undefined` is removed.
   */
  update(key: string, agySessionId: string, change: { [K in keyof Binding]?: Binding[K] | undefined }): boolean {
    if (this.unusable.has(key)) return false;
    const entries = this.load();
    const current = entries.get(key);
    if (!current || current.agySessionId !== agySessionId) return false;
    const next: Record<string, unknown> = { ...current, ...change, lastUsed: Date.now() };
    for (const field of Object.keys(change)) if (next[field] === undefined) delete next[field];
    entries.set(key, next as Binding);
    this.persist();
    return true;
  }

  /**
   * Never continue `key`'s session again in this process: its claim could not be written, so the file
   * may still hold a digest that matches a turn the session went on past. Kept in memory only; the
   * conversation replays into fresh sessions from then on. False when it already was.
   */
  markUnusable(key: string): boolean {
    if (this.unusable.has(key)) return false;
    this.unusable.add(key);
    return true;
  }

  private persist(): boolean {
    const entries = this.load();
    const now = Date.now();
    for (const [key, value] of entries) if (value.lastUsed < now - BINDING_MAX_AGE_MS) entries.delete(key);
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(entries)), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
      return true;
    } catch (error) {
      // A read-only home still serves turns, each replayed into a fresh session (see `markUnusable`).
      this.warn(`Antigravity agent bindings not saved: ${(error as Error).message}`);
      return false;
    }
  }
}
