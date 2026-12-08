// The Claude app's own session directory, as the app sessions' mods report it (phase 3, appStateV1; design:
// QA-data paseo-parity-2026-12-08/phase-3-design.md §2–§3). Packages 3–5: a fresh row (`authority`) is what the host says
// of its app session's title, list status, archive flag, pin and group; without one the host's file-based projection
// stands. The app-side send guards never weigh it (the row trails the app's process registry by a second or two): every
// control works through today's paths.
//
// Two producers, disjoint facts (design §3.2):
//   - E, from every app session's mod (`hello`, every few seconds): which app session it is, the CLI id its conversation
//     has now and its generation. One record per app session id: a /clear moves the record's binding to the new CLI id
//     (the binding generation counts up and the old id is kept as an alias), never a second record.
//   - D, from one mod per scope, the holder of the host's reporter lease (`report`): the app's list (list_sessions, its
//     own get_session, list_sections). The host grants the lease to the first mod that asks while none is held, renews
//     it on the holder's hellos and lets it go after MISSED_BEATS missed ones; a report under any other lease is refused.
//
// Reports are sequenced per lease: a repeat or an older one is ignored, a delta after a gap is refused until the next
// full (the mod sends one). A row a delta leaves out is unchanged, unless the delta names it `absent` (no longer in the
// list); a row absent or missing from a full is not current, never gone (the list is capped and has no cursor), so
// nothing here deletes a record on the strength of a list.
//
// Package 2 (shadow): what was last accepted is kept on disk (`app-directory.json`, the host's last-known cache) and
// read back at start as restored, never fresh; the host's own aliases (the app's sidebar rows, the records that follow
// them, ids folded by converge) are imported once; and the host's list as Sessions.list() projects it is compared with
// the directory (`observeList`): mismatch counts by category and age only, in the host status and one bounded log line.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { APPSTATE_SECTIONS_MAX, validAppRow, validAppSection } from "./desktop-observation.ts";
import type { AppStateHost } from "./local-control.ts";
import type { AppDirectoryRow, AppMark, AppSection, AppStateHello, AppStateReport, SessionSummary } from "./protocol.ts";

/** The mods' hello cadence the host expects (desktop-state.ts APPSTATE_BEAT_MS), and how many may be missed. */
export const APPSTATE_BEAT_MS = 5_000;
export const MISSED_BEATS = 3;
/** A report older than this is no current observation, even while its lease stands (the idle cadence is 20 s ± 20%). */
export const REPORT_FRESH_MS = 90_000;
/**
 * One scope until the host can tell desktop profiles apart (design §3.1 wants paired host + desktop account + adapter
 * version; the mod cannot name the account without guessing from optional identity fields, so it does not).
 * Known gap (design NOT-NOW 5): a switch of the desktop account keeps reporting into this one scope, so the last-known
 * cache and the records can mix two accounts' sessions. What a phone sees is held to `authority`'s invariant instead: only
 * a row in the current lease holder's own latest baseline is ever shown, so a row of another account's cache, of a lease
 * before, or read back after a restart is never one.
 */
export const DEFAULT_SCOPE = "desktop";
/** Records kept per scope; past it the one observed longest ago goes (never the one being added). */
const RECORDS_MAX = 2_000;
/** Earlier CLI ids (and host record ids) kept per app session. */
const ALIASES_MAX = 16;
const CACHE_SCHEMA = 1;
/** Writes of the cache are put off this long, so a burst of reports is one write. */
const SAVE_DELAY_MS = 2_000;
/** The shadow comparison runs at most this often (on the list the host projects anyway; it never asks for one). */
export const SHADOW_EVERY_MS = 5_000;
/** Its log line, when the counts changed, at most this often. */
const SHADOW_LOG_MS = 60_000;
export type ShadowCategory = "title" | "state" | "unread" | "archived" | "pinned" | "missingInDirectory" | "missingInList" | "duplicateInList";
/** How long a mismatch has stood: a transient one (the two sources read moments apart) apart from a lasting one. */
export type ShadowAge = "<10s" | "<1m" | "<10m" | ">=10m";
const AGES: readonly [number, ShadowAge][] = [[10_000, "<10s"], [60_000, "<1m"], [600_000, "<10m"]];
const ageOf = (ms: number): ShadowAge => AGES.find(([limit]) => ms < limit)?.[1] ?? ">=10m";
/** The log line's fixed order. */
const CATEGORIES: readonly ShadowCategory[] = ["title", "state", "unread", "archived", "pinned", "missingInDirectory", "missingInList", "duplicateInList"];
const AGES_SHOWN: readonly ShadowAge[] = ["<10s", "<1m", "<10m", ">=10m"];
/** The mark buckets both lists can say, the phone's attention groups as the app's sidebar dots. */
type Bucket = "needs_input" | "failed" | "working" | "idle";

/**
 * A fresh row as the host may show it (AppSessionDirectory.authority): the row, its mark (one of the five the app's
 * sidebar shows), when the host received the latest report the row stands in (host clock), and the sidebar's sections as
 * last reported, for the row's group.
 */
export interface AppAuthority { row: AppDirectoryRow; mark: Exclude<AppMark, "unknown">; observedAt: number; sections: readonly AppSection[] }

/** What the host's own records tie to one app session, for the one-time import. */
export interface AliasEntry { app: string; cli: string[]; host: string[] }

/**
 * `cli` "": the app session has no current CLI (a /clear, before the next conversation is named). `restored`: read from
 * the last-known cache; no mod of this host run has named it, so it is never current, however recent its `at`.
 */
export interface Binding { producer: string; cli: string; generation: number; at: number; restored?: true }
export interface DirectoryRecord {
  scope: string;
  /** the app's session id (`local_…`) */
  app: string;
  /** the app's row as last reported (D) and when the host received it */
  row?: AppDirectoryRow;
  rowAt?: number;
  /** the baseline (full) the row was last confirmed in: a delta confirms only rows of the baseline it follows */
  rowBaseline?: number;
  /** the conversation this app session's own mod last named (E), and how many CLI ids it has moved through */
  binding?: Binding;
  bindingGeneration: number;
  /** CLI ids this app session held before (oldest first) */
  cliAliases: string[];
  /** host record ids that stood for this app session (imported once from Sessions: records, folds) */
  hostAliases: string[];
  /** read from the last-known cache at start and not observed since: never fresh */
  restored?: true;
  /** a delta said the list no longer holds it (beyond a capped list, or gone): kept, but no current observation */
  absent?: true;
  /**
   * When the app last confirmed this session's state: the latest report (host clock) its row stood in while `authority`
   * gave it. Kept through staleness and, with the cache, a restart: a phone shows the age of files-based state from it.
   */
  confirmedAt?: number;
}

interface Lease { id: string; producer: string; scope: string; grantedAt: number; renewedAt: number; seq: number; baseline: number }
/** `capped`, `complete`: of the latest report (a delta's too), and reset when a new lease is granted. */
interface ScopeState { records: Map<string, DirectoryRecord>; sections: AppSection[] | null; sectionsAt: number | null; reportAt: number | null; fullAt: number | null; baseline: number; capped: boolean; complete: boolean }

export interface DirectoryOptions {
  /** the last-known cache (host dir / app-directory.json); none: memory only */
  file?: string;
  now?: () => number;
  log?: (line: string) => void;
  /** whether a phone is connected now: the reporter reads every ~2 s then, every ~20 s otherwise */
  watching?: () => boolean;
  beatMs?: number;
  /** a fresh random token (epoch, lease); tests make them predictable */
  token?: () => string;
}

const token = (): string => randomBytes(9).toString("base64url");

export class AppSessionDirectory implements AppStateHost {
  /** this host process's id for the stream: a report under another epoch is from before a restart */
  readonly epoch: string;
  private readonly opts: DirectoryOptions;
  private readonly beatMs: number;
  private readonly leases = new Map<string, Lease>();
  private readonly scopes = new Map<string, ScopeState>();
  /** refused or ignored pushes, by kind (status counts only) */
  readonly counts = { superseded: 0, gap: 0, duplicate: 0, epoch: 0, duplicateCli: 0, staleHello: 0 };
  /** the host's own aliases were imported (persisted with the cache, so the import runs once) */
  private aliasesImported = false;
  /** ids two app sessions both claimed in the import: both mappings are kept */
  private disputed = 0;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private shadowAt = -Infinity;
  private shadowLoggedAt = -Infinity;
  private shadowLine = "";
  /** when each mismatch (app id + category) was first seen; dropped once it agrees again */
  private readonly mismatchSince = new Map<string, number>();
  private shadowResult: { comparedAgoAt: number; rows: number; compared: number; skippedStale: number; mismatches: Partial<Record<ShadowCategory, Partial<Record<ShadowAge, number>>>> } | null = null;

  constructor(opts: DirectoryOptions = {}) {
    this.opts = opts;
    this.beatMs = opts.beatMs ?? APPSTATE_BEAT_MS;
    this.epoch = (opts.token ?? token)();
    this.load();
  }

  // ---- the last-known cache ------------------------------------------------------------------

  /** Reads the cache once, at start: every record restored, none fresh. An unreadable cache is no cache. */
  private load(): void {
    if (!this.opts.file) return;
    let raw: unknown;
    try { raw = JSON.parse(fs.readFileSync(this.opts.file, "utf8")) as unknown; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.opts.log?.(`[app state] last-known cache unreadable; starting without it`);
      return;
    }
    const value = raw && typeof raw === "object" ? raw as { schema?: unknown; aliasesImported?: unknown; scopes?: unknown } : null;
    if (!value || value.schema !== CACHE_SCHEMA || !value.scopes || typeof value.scopes !== "object") return;
    this.aliasesImported = value.aliasesImported === true;
    const id = /^[\w-]{1,100}$/;
    const strings = (list: unknown, max: number): string[] => Array.isArray(list) ? list.filter((item): item is string => typeof item === "string" && item.length <= 200).slice(-max) : [];
    for (const [name, saved] of Object.entries(value.scopes as Record<string, unknown>)) {
      if (!id.test(name) || !saved || typeof saved !== "object") continue;
      const { records, sections } = saved as { records?: unknown; sections?: unknown };
      const state = this.scope(name);
      // Read back through the same allowlist the wire uses: a cache edited or cut by hand brings nothing else in.
      if (Array.isArray(sections) && sections.length <= APPSTATE_SECTIONS_MAX && sections.every(validAppSection)) state.sections = sections;
      for (const item of Array.isArray(records) ? records.slice(0, RECORDS_MAX) : []) {
        if (!item || typeof item !== "object") continue;
        const record = item as Partial<DirectoryRecord>;
        if (typeof record.app !== "string" || !id.test(record.app)) continue;
        const binding = record.binding;
        state.records.set(record.app, {
          scope: name, app: record.app, restored: true,
          ...(validAppRow(record.row) && record.row.id === record.app ? { row: record.row } : {}),
          ...(typeof record.rowAt === "number" ? { rowAt: record.rowAt } : {}),
          ...(typeof record.confirmedAt === "number" && Number.isFinite(record.confirmedAt) ? { confirmedAt: record.confirmedAt } : {}),
          // The last binding comes back as it was, marked restored: no mod named it in this run, so it is never current
          // (held() refuses it, however recent its date), and the same CLI naming it again moves nothing.
          ...(binding && typeof binding.cli === "string" && typeof binding.generation === "number" && typeof binding.at === "number"
            ? { binding: { producer: "", cli: binding.cli, generation: binding.generation, at: binding.at, restored: true as const } } : {}),
          bindingGeneration: typeof record.bindingGeneration === "number" ? record.bindingGeneration : 0,
          cliAliases: strings(record.cliAliases, ALIASES_MAX), hostAliases: strings(record.hostAliases, ALIASES_MAX),
        });
      }
    }
  }

  /** The cache is written a moment after a change (one write for a burst), atomically. */
  private scheduleSave(): void {
    if (!this.opts.file || this.saveTimer) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = null; this.flush(); }, SAVE_DELAY_MS);
    this.saveTimer.unref?.();
  }

  /** Writes the cache now (host shutdown, tests). Only allowlisted row fields are in it: what the report carried. */
  flush(): void {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    const file = this.opts.file;
    if (!file) return;
    const scopes: Record<string, unknown> = {};
    for (const [name, state] of this.scopes) {
      scopes[name] = {
        records: [...state.records.values()].map(record => ({
          app: record.app, ...(record.row ? { row: record.row, rowAt: record.rowAt } : {}), ...(record.confirmedAt !== undefined ? { confirmedAt: record.confirmedAt } : {}), bindingGeneration: record.bindingGeneration,
          cliAliases: record.cliAliases, hostAliases: record.hostAliases, ...(record.binding ? { binding: { cli: record.binding.cli, generation: record.binding.generation, at: record.binding.at } } : {}),
        })),
        ...(state.sections ? { sections: state.sections } : {}),
      };
    }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const temp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify({ schema: CACHE_SCHEMA, savedAt: this.now(), aliasesImported: this.aliasesImported, scopes }), { mode: 0o600 });
      fs.renameSync(temp, file);
    } catch (error) { this.opts.log?.(`[app state] last-known cache not written: ${(error as NodeJS.ErrnoException).code ?? "error"}`); }
  }

  // ---- aliases from the host's own records, once ------------------------------------------------

  /**
   * Takes the host's own app-session aliases once (Sessions.appAliases: the sidebar rows' CLI ids, the records that hold
   * them, the ids converge folded into those). Idempotent: merged, never replacing; the flag is written with the cache, so
   * a crash before the write imports again (to the same result). An id two app sessions claim stays with both (counted).
   * `null`: the host could not read the app's rows this time (a failed read, or nothing read yet): not imported, and
   * asked again later (`aliasesPending`). Returns how many app sessions it touched; 0 once imported.
   */
  importAliases(entries: readonly AliasEntry[] | null): number {
    if (this.aliasesImported || !entries) return 0;
    const owners = new Map<string, Set<string>>();
    for (const entry of entries) for (const id of [...entry.cli, ...entry.host]) owners.set(id, (owners.get(id) ?? new Set()).add(entry.app));
    this.disputed += [...owners.values()].filter(apps => apps.size > 1).length;
    let touched = 0;
    for (const entry of entries) {
      if (!/^[\w-]{1,100}$/.test(entry.app)) continue;
      const record = this.ensure(DEFAULT_SCOPE, entry.app);
      const merge = (into: string[], ids: readonly string[]): string[] => [...new Set([...into, ...ids.filter(id => id.length <= 200)])].slice(-ALIASES_MAX);
      record.cliAliases = merge(record.cliAliases, entry.cli.filter(id => id !== record.binding?.cli));
      record.hostAliases = merge(record.hostAliases, entry.host);
      touched++;
    }
    this.aliasesImported = true;
    this.flush();
    if (touched) this.opts.log?.(`[app state] imported the host's aliases for ${touched} app sessions${this.disputed ? ` (${this.disputed} ids claimed by two, both kept)` : ""}`);
    return touched;
  }

  /** Whether the one-time alias import is still to run (the host retries it until it has read the app's rows). */
  get aliasesPending(): boolean { return !this.aliasesImported; }

  private now(): number { return (this.opts.now ?? Date.now)(); }

  private scope(scope: string): ScopeState {
    let state = this.scopes.get(scope);
    if (!state) { state = { records: new Map(), sections: null, sectionsAt: null, reportAt: null, fullAt: null, baseline: 0, capped: false, complete: false }; this.scopes.set(scope, state); }
    return state;
  }

  private ensure(scope: string, app: string): DirectoryRecord {
    const records = this.scope(scope).records;
    let record = records.get(app);
    if (!record) {
      record = { scope, app, bindingGeneration: 0, cliAliases: [], hostAliases: [] };
      records.set(app, record);
      // The record being added has no date yet: it would be the oldest, so it is never the one to go.
      this.evict(records, app);
    }
    return record;
  }

  private evict(records: Map<string, DirectoryRecord>, keep: string): void {
    const at = (record: DirectoryRecord): number => record.rowAt ?? record.binding?.at ?? 0;
    while (records.size > RECORDS_MAX) {
      let oldest: DirectoryRecord | undefined;
      for (const record of records.values()) if (record.app !== keep && (!oldest || at(record) < at(oldest))) oldest = record;
      records.delete(oldest!.app);
    }
  }

  private alive(lease: Lease | undefined, now: number): lease is Lease {
    return !!lease && now - lease.renewedAt <= this.beatMs * MISSED_BEATS;
  }

  /** Whether a binding names a CLI id a mod of this host run says is current now. */
  private held(binding: Binding | undefined, now: number): boolean {
    return !!binding && !binding.restored && binding.cli !== "" && now - binding.at <= this.beatMs * MISSED_BEATS;
  }

  /**
   * A mod's hello: its conversation (E) and its claim to the scope's lease. A hello without an app session id is a mod
   * finding out whether the host takes these at all: it gets the epoch, and no lease (nothing to report from yet). A mod
   * that says it cannot report now (`eligible: false`) gets no lease, and lets go of one it holds for another to take.
   */
  hello(body: AppStateHello): { status: number; body: unknown } {
    const now = this.now();
    const scope = DEFAULT_SCOPE;
    const named = typeof body.app === "string";
    if (named) this.bind(scope, body as AppStateHello & { app: string }, now);
    const candidate = named && body.eligible !== false;
    let lease = this.leases.get(scope);
    if (named && !candidate && lease && lease.producer === body.producer) {
      this.leases.delete(scope);
      lease = undefined;
      this.opts.log?.(`[app state] reporter lease for ${scope} given up by mod ${body.producer.slice(0, 10)} (it cannot read the list)`);
    }
    if (candidate && !this.alive(lease, now)) {
      lease = { id: (this.opts.token ?? token)(), producer: body.producer, scope, grantedAt: now, renewedAt: now, seq: 0, baseline: 0 };
      this.leases.set(scope, lease);
      // What the old holder said of the list's completeness is not the new one's to stand on.
      const state = this.scope(scope);
      state.complete = false;
      state.capped = false;
      this.opts.log?.(`[app state] reporter lease for ${scope} granted to mod ${body.producer.slice(0, 10)}`);
    } else if (candidate && lease && lease.producer === body.producer) lease.renewedAt = now;
    const reporter = candidate && !!lease && lease.producer === body.producer;
    return { status: 200, body: {
      ok: true, epoch: this.epoch, reporter, ...(reporter ? { lease: lease!.id } : {}), watching: this.opts.watching?.() ?? false, beatMs: this.beatMs,
      ...(reporter && !lease!.baseline ? { needFull: true } : {}),
    } };
  }

  /**
   * The conversation a mod names becomes its app session's binding; a /clear moves it on and keeps the old CLI id. A hello
   * that names no current CLI (`noCli`) leaves the app session bound to none: the old id is an alias at once, and the
   * binding generation counts up when the next CLI id is named.
   */
  private bind(scope: string, body: AppStateHello & { app: string }, now: number): void {
    const records = this.scope(scope).records;
    const cli = body.noCli ? "" : body.cli!;
    // A CLI id another app session's own mod names now is not this one's to take: the first claim stands.
    for (const other of records.values()) {
      if (cli && other.app !== body.app && other.binding?.cli === cli && this.held(other.binding, now)) { this.counts.duplicateCli++; return; }
    }
    const record = this.ensure(scope, body.app);
    const was = record.binding;
    // The same mod's hello for an earlier generation (a late one) does not move the binding back.
    if (was && was.producer === body.producer && body.generation! < was.generation) { this.counts.staleHello++; return; }
    if (!was || was.cli !== cli) {
      // The CLI id this app session held last, whether it is bound now or was left by a /clear.
      const last = was?.cli || (was ? record.cliAliases.at(-1) : undefined);
      if (cli && cli !== last) record.bindingGeneration++;
      // The conversation it had before a noCli hello, named again: it is the binding, not an alias of it.
      if (cli && cli === last) record.cliAliases = record.cliAliases.filter(id => id !== cli);
      if (was?.cli && !record.cliAliases.includes(was.cli)) record.cliAliases = [...record.cliAliases, was.cli].slice(-ALIASES_MAX);
      this.scheduleSave();
    }
    record.binding = { producer: body.producer, cli, generation: body.generation!, at: now };
  }

  /** The lease holder's directory report: applied whole, or not at all. */
  report(body: AppStateReport): { status: number; body: unknown } {
    const now = this.now();
    if (body.epoch !== this.epoch) { this.counts.epoch++; return { status: 409, body: { error: "epoch", epoch: this.epoch } }; }
    const lease = [...this.leases.values()].find(held => held.id === body.lease);
    if (!lease || lease.producer !== body.producer || !this.alive(lease, now)) { this.counts.superseded++; return { status: 409, body: { error: "superseded" } }; }
    if (body.seq <= lease.seq) { this.counts.duplicate++; return { status: 200, body: { ok: true, duplicate: true } }; }
    if (body.mode === "delta" && (!lease.baseline || body.seq !== lease.seq + 1)) { this.counts.gap++; return { status: 409, body: { error: "gap", needFull: true } }; }
    const state = this.scope(lease.scope);
    lease.seq = body.seq;
    lease.renewedAt = now;
    if (body.mode === "full") lease.baseline = ++state.baseline;
    for (const row of body.rows) {
      const record = this.ensure(lease.scope, row.id);
      // The row as a whole is the newest observation: a field it leaves out is unknown now, not the old value.
      record.row = row;
      record.rowAt = now;
      record.rowBaseline = state.baseline;
      delete record.restored;
      delete record.absent;
    }
    // Rows this list no longer holds: kept as they were (a capped list has no cursor; nothing is deleted on a list's
    // strength), but no longer current observations.
    for (const id of body.absent ?? []) {
      const record = state.records.get(id);
      if (record) record.absent = true;
    }
    if (body.sections) { state.sections = body.sections; state.sectionsAt = now; }
    state.reportAt = now;
    if (body.mode === "full") state.fullAt = now;
    // Completeness is the latest report's own: a capped or cut delta after a whole full is not whole.
    state.capped = body.capped;
    state.complete = body.complete.rows && !body.capped;
    // Every row this report leaves standing as the app's word (a delta's unchanged rows too) is confirmed by it.
    for (const record of state.records.values()) if (this.authority(record.app, now)) record.confirmedAt = now;
    if (body.rows.length || body.sections) this.scheduleSave();
    return { status: 200, body: { ok: true } };
  }

  /**
   * Whether a record's row is a current observation: its scope's lease stands and has sent its baseline, a report came
   * recently, and the row was in the baseline the latest deltas follow (or changed since) and no delta has said it left
   * the list. A row only ever seen beyond a capped list is not, nor a row of the cache read at start.
   */
  fresh(record: DirectoryRecord, now = this.now()): boolean {
    const state = this.scopes.get(record.scope);
    return !!record.row && !record.restored && !record.absent && !!state && this.current(record.scope, state, now) && record.rowBaseline === state.baseline;
  }

  /**
   * The app's own word for one app session, or undefined when it has none to give now (packages 3–5). Invariant (design
   * NOT-NOW 5, the account scope gap): a row is given only while it is `fresh`: the scope's lease stands, its holder has
   * sent a baseline of its own and the scope's latest baseline is that one, a report came within REPORT_FRESH_MS, the row
   * was in that baseline (or a delta after it carried it), no delta since named it absent, and it was not read back from
   * the last-known cache. A row from before a host restart, from a lease before the current one, from another producer
   * or another account's earlier reports, or one beyond a capped list, is never given, so it never overrides the files.
   * A fresh row gives its session only when it can say what the list shows: a known mark (`state`, not absent or
   * `unknown`) and a group as reported (null for none, not absent). Otherwise the session is the files' whole, never
   * part the row's and part the files' (no per-field merging).
   */
  authority(app: string, now = this.now()): AppAuthority | undefined {
    const record = this.scopes.get(DEFAULT_SCOPE)?.records.get(app);
    if (!record?.row || !this.fresh(record, now)) return undefined;
    const row = record.row;
    if (row.id !== app || row.state === undefined || row.state === "unknown" || row.group === undefined) return undefined;
    const state = this.scopes.get(record.scope)!;
    // The row stands through every report since the one that carried it (a delta that leaves it out leaves it unchanged).
    return { row, mark: row.state, observedAt: state.reportAt!, sections: state.sections ?? [] };
  }

  /** When the app last confirmed this session's state (DirectoryRecord.confirmedAt), or undefined if it never has. */
  confirmedAt(app: string): number | undefined {
    return this.scopes.get(DEFAULT_SCOPE)?.records.get(app)?.confirmedAt;
  }

  /** Whether the scope's reports are current: its lease stands, has sent its own baseline, and reported recently. */
  private current(scope: string, state: ScopeState, now: number): boolean {
    const lease = this.leases.get(scope);
    // A new holder's lease has no baseline until its first full: the old holder's rows are not current under it.
    return this.alive(lease, now) && lease.baseline > 0 && lease.baseline === state.baseline && state.reportAt !== null && now - state.reportAt <= REPORT_FRESH_MS;
  }

  // ---- shadow comparison with the host's own list ------------------------------------------------

  /**
   * The list the host has just projected (Sessions.list(), for a phone or a push): compared with the directory at most
   * every SHADOW_EVERY_MS. It never asks for a list of its own, and it never changes one.
   */
  observeList(rows: readonly SessionSummary[]): void {
    const now = this.now();
    if (now - this.shadowAt < SHADOW_EVERY_MS) return;
    this.shadowAt = now;
    try { this.compare(rows, now); }
    catch (error) { this.opts.log?.(`[app state] shadow comparison failed: ${error instanceof Error ? error.name : "error"}`); }
  }

  /** The legacy row's mark, in the app's buckets. */
  private static legacyBucket(row: SessionSummary): Bucket {
    const reason = row.attention?.reason;
    if (reason === "permission" || reason === "question" || row.state === "waiting" || row.pending > 0) return "needs_input";
    if (reason === "failed" || row.state === "error") return "failed";
    if (row.state === "running" || row.state === "starting" || row.background) return "working";
    return "idle";
  }

  /** Counts where the directory and the host's list disagree about an app session, by category and how long it has. */
  private compare(rows: readonly SessionSummary[], now: number): void {
    const scope = DEFAULT_SCOPE;
    const state = this.scopes.get(scope);
    const seen = new Set<string>();
    const mismatched = new Set<string>();
    let compared = 0, skippedStale = 0;
    const mark = (app: string, category: ShadowCategory): void => { mismatched.add(`${app}\u0000${category}`); };
    for (const row of rows) {
      const app = row.appSessionId;
      if (!app) continue;
      // One app session, one row (design §4 package 2): a second row naming it is a mismatch of its own.
      if (seen.has(app)) { mark(app, "duplicateInList"); continue; }
      seen.add(app);
      const record = state?.records.get(app);
      if (!record?.row || !this.fresh(record, now)) {
        // Missing only counts against the current holder's latest report, when that one said it was whole; otherwise it
        // is merely not seen yet (a capped or cut report, a new holder before its first full, a reporter gone quiet).
        if (state?.complete && this.current(scope, state, now)) mark(app, "missingInDirectory");
        else skippedStale++;
        continue;
      }
      compared++;
      const dir = record.row;
      if (dir.title !== undefined && dir.title.trim() && dir.title.trim() !== row.title.trim()) mark(app, "title");
      if (dir.archived !== !!row.archived) mark(app, "archived");
      if (dir.pinned !== (row.group === "sidebar:pinned")) mark(app, "pinned");
      if (dir.state !== undefined && dir.state !== "unknown") {
        // The mark is one of five: working, failed or needs_input can stand over a latent unread the app does not show,
        // so unread is compared only where the mark says it either way.
        if ((dir.state === "idle" || dir.state === "unread") && (dir.state === "unread") !== !!row.unread) mark(app, "unread");
        const bucket: Bucket = dir.state === "unread" ? "idle" : dir.state;
        if (bucket !== AppSessionDirectory.legacyBucket(row)) mark(app, "state");
      }
    }
    // A current app row the host's list leaves out; a row filed in a section the person hid is left out on purpose.
    const hidden = new Set((state?.sections ?? []).filter(section => section.shown === false).map(section => section.id));
    for (const record of state?.records.values() ?? []) {
      if (seen.has(record.app) || !record.row || record.row.archived || record.row.sideChat || !this.fresh(record, now)) continue;
      if (record.row.group && hidden.has(record.row.group.id)) continue;
      mark(record.app, "missingInList");
    }
    for (const key of [...this.mismatchSince.keys()]) if (!mismatched.has(key)) this.mismatchSince.delete(key);
    const mismatches: Partial<Record<ShadowCategory, Partial<Record<ShadowAge, number>>>> = {};
    for (const key of mismatched) {
      if (!this.mismatchSince.has(key)) this.mismatchSince.set(key, now);
      const category = key.slice(key.indexOf("\u0000") + 1) as ShadowCategory;
      const age = ageOf(now - this.mismatchSince.get(key)!);
      const byAge = mismatches[category] ??= {};
      byAge[age] = (byAge[age] ?? 0) + 1;
    }
    this.shadowResult = { comparedAgoAt: now, rows: rows.length, compared, skippedStale, mismatches };
    // One line when the counts move, at most once a minute: categories and ages only.
    const line = CATEGORIES.filter(category => mismatches[category])
      .map(category => `${category} ${AGES_SHOWN.filter(age => mismatches[category]![age]).map(age => `${age}:${mismatches[category]![age]}`).join(",")}`).join("; ");
    if (line !== this.shadowLine && now - this.shadowLoggedAt >= SHADOW_LOG_MS) {
      this.shadowLine = line;
      this.shadowLoggedAt = now;
      this.opts.log?.(`[app state] shadow: ${compared} compared, ${skippedStale} not current; ${line || "no mismatch"}`);
    }
  }

  record(app: string, scope = DEFAULT_SCOPE): DirectoryRecord | undefined { return this.scopes.get(scope)?.records.get(app); }
  records(scope = DEFAULT_SCOPE): DirectoryRecord[] { return [...this.scopes.get(scope)?.records.values() ?? []]; }
  sections(scope = DEFAULT_SCOPE): AppSection[] | null { return this.scopes.get(scope)?.sections ?? null; }

  /** Counts only, for /local/status: no app id, title, folder or producer beyond a prefix. */
  status(): unknown {
    const now = this.now();
    const scopes: Record<string, unknown> = {};
    for (const [name, state] of this.scopes) {
      const lease = this.leases.get(name);
      const records = [...state.records.values()];
      scopes[name] = {
        reporter: lease ? { held: this.alive(lease, now), renewedAgoMs: now - lease.renewedAt, seq: lease.seq, baseline: lease.baseline > 0 } : null,
        records: records.length, rows: records.filter(record => record.row).length, fresh: records.filter(record => this.fresh(record, now)).length,
        restored: records.filter(record => record.restored).length,
        bound: records.filter(record => this.held(record.binding, now)).length,
        noCli: records.filter(record => record.binding && !record.binding.restored && record.binding.cli === "" && now - record.binding.at <= this.beatMs * MISSED_BEATS).length,
        capped: state.capped, complete: state.complete, sections: state.sections?.length ?? null,
        reportAgoMs: state.reportAt === null ? null : now - state.reportAt, fullAgoMs: state.fullAt === null ? null : now - state.fullAt,
      };
    }
    const shadow = this.shadowResult;
    return {
      epoch: this.epoch.slice(0, 6), scopes, refused: { ...this.counts }, aliases: { imported: this.aliasesImported, disputed: this.disputed },
      shadow: shadow ? { comparedAgoMs: now - shadow.comparedAgoAt, rows: shadow.rows, compared: shadow.compared, notCurrent: shadow.skippedStale, mismatches: shadow.mismatches } : null,
    };
  }
}
