// The Claude app's own session directory, as the app sessions' mods report it (phase 3, appStateV1; design:
// QA-data paseo-parity-2026-12-08/phase-3-design.md §2–§3). Shadow only: nothing here changes what a phone sees, what is
// sent or which controls work. The host keeps today's file-based list; this module holds the app's own account beside it.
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
// full (the mod sends one). A row a delta leaves out is unchanged; a row missing from a full is unknown, never gone (the
// list is capped and has no cursor), so nothing here deletes a record on the strength of a list.
import { randomBytes } from "node:crypto";
import type { AppStateHost } from "./local-control.ts";
import type { AppDirectoryRow, AppSection, AppStateHello, AppStateReport } from "./protocol.ts";

/** The mods' hello cadence the host expects (desktop-state.ts APPSTATE_BEAT_MS), and how many may be missed. */
export const APPSTATE_BEAT_MS = 5_000;
export const MISSED_BEATS = 3;
/** A report older than this is no current observation, even while its lease stands (the idle cadence is 20 s ± 20%). */
export const REPORT_FRESH_MS = 90_000;
/**
 * One scope until the host can tell desktop profiles apart (design §3.1 wants paired host + desktop account + adapter
 * version; the mod cannot name the account without guessing from optional identity fields, so it does not).
 */
export const DEFAULT_SCOPE = "desktop";
/** Records kept per scope; past it the one observed longest ago goes. */
const RECORDS_MAX = 2_000;
/** Earlier CLI ids (and host record ids) kept per app session. */
const ALIASES_MAX = 16;

export interface Binding { producer: string; cli: string; generation: number; at: number }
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
}

interface Lease { id: string; producer: string; scope: string; grantedAt: number; renewedAt: number; seq: number; baseline: number }
interface ScopeState { records: Map<string, DirectoryRecord>; sections: AppSection[] | null; sectionsAt: number | null; reportAt: number | null; fullAt: number | null; baseline: number; capped: boolean; complete: boolean }

export interface DirectoryOptions {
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

  constructor(opts: DirectoryOptions = {}) {
    this.opts = opts;
    this.beatMs = opts.beatMs ?? APPSTATE_BEAT_MS;
    this.epoch = (opts.token ?? token)();
  }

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
      record = { scope, app, bindingGeneration: 0, cliAliases: [] };
      records.set(app, record);
      this.evict(records);
    }
    return record;
  }

  private evict(records: Map<string, DirectoryRecord>): void {
    while (records.size > RECORDS_MAX) {
      let oldest: DirectoryRecord | undefined;
      for (const record of records.values()) if (!oldest || (record.rowAt ?? record.binding?.at ?? 0) < (oldest.rowAt ?? oldest.binding?.at ?? 0)) oldest = record;
      records.delete(oldest!.app);
    }
  }

  private alive(lease: Lease | undefined, now: number): lease is Lease {
    return !!lease && now - lease.renewedAt <= this.beatMs * MISSED_BEATS;
  }

  /**
   * A mod's hello: its conversation (E) and its claim to the scope's lease. A hello without an app session id is a mod
   * finding out whether the host takes these at all: it gets the epoch, and no lease (nothing to report from yet).
   */
  hello(body: AppStateHello): { status: number; body: unknown } {
    const now = this.now();
    const scope = DEFAULT_SCOPE;
    const named = typeof body.app === "string";
    if (named) this.bind(scope, body as AppStateHello & { app: string }, now);
    let lease = this.leases.get(scope);
    if (named && !this.alive(lease, now)) {
      lease = { id: (this.opts.token ?? token)(), producer: body.producer, scope, grantedAt: now, renewedAt: now, seq: 0, baseline: 0 };
      this.leases.set(scope, lease);
      this.opts.log?.(`[app state] reporter lease for ${scope} granted to mod ${body.producer.slice(0, 10)}`);
    } else if (named && lease && lease.producer === body.producer) lease.renewedAt = now;
    const reporter = named && !!lease && lease.producer === body.producer;
    return { status: 200, body: {
      ok: true, epoch: this.epoch, reporter, ...(reporter ? { lease: lease!.id } : {}), watching: this.opts.watching?.() ?? false, beatMs: this.beatMs,
      ...(reporter && !lease!.baseline ? { needFull: true } : {}),
    } };
  }

  /** The conversation a mod names becomes its app session's binding; a /clear moves it on and keeps the old CLI id. */
  private bind(scope: string, body: AppStateHello & { app: string }, now: number): void {
    const records = this.scope(scope).records;
    // A CLI id another app session's own mod names now is not this one's to take: the first claim stands.
    for (const other of records.values()) {
      if (other.app !== body.app && other.binding && other.binding.cli === body.cli && now - other.binding.at <= this.beatMs * MISSED_BEATS) { this.counts.duplicateCli++; return; }
    }
    const record = this.ensure(scope, body.app);
    const was = record.binding;
    // The same mod's hello for an earlier generation (a late one) does not move the binding back.
    if (was && was.producer === body.producer && body.generation! < was.generation) { this.counts.staleHello++; return; }
    if (!was || was.cli !== body.cli) {
      record.bindingGeneration++;
      if (was?.cli && !record.cliAliases.includes(was.cli)) record.cliAliases = [...record.cliAliases, was.cli].slice(-ALIASES_MAX);
    }
    record.binding = { producer: body.producer, cli: body.cli!, generation: body.generation!, at: now };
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
    }
    if (body.sections) { state.sections = body.sections; state.sectionsAt = now; }
    state.reportAt = now;
    if (body.mode === "full") { state.fullAt = now; state.capped = body.capped; state.complete = body.complete.rows && !body.capped; }
    return { status: 200, body: { ok: true } };
  }

  /**
   * Whether a record's row is a current observation: its scope's lease stands, a report came recently, and the row was
   * in the baseline the latest deltas follow (or changed since). A row only ever seen beyond a capped list is not.
   */
  fresh(record: DirectoryRecord, now = this.now()): boolean {
    const state = this.scopes.get(record.scope);
    return !!record.row && !!state && this.alive(this.leases.get(record.scope), now) && state.reportAt !== null && now - state.reportAt <= REPORT_FRESH_MS
      && record.rowBaseline === state.baseline;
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
        bound: records.filter(record => record.binding && now - record.binding.at <= this.beatMs * MISSED_BEATS).length,
        capped: state.capped, complete: state.complete, sections: state.sections?.length ?? null,
        reportAgoMs: state.reportAt === null ? null : now - state.reportAt, fullAgoMs: state.fullAt === null ? null : now - state.fullAt,
      };
    }
    return { epoch: this.epoch.slice(0, 6), scopes, refused: { ...this.counts } };
  }
}
