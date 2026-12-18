// Claude's files are read-only. Group IDs refer to app sessionId, not cliSessionId.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { object } from "./bridge-client.ts";
import { SidebarStorage } from "./sidebar-storage.ts";
import { windowsDesktopRoot } from "./desktop-paths.ts";
import type { AppAuthority } from "./app-session-directory.ts";
import type { AppDirectoryRow, AppSection, Attention, SessionSummary } from "./protocol.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const number = (v: unknown): number => typeof v === "number" && Number.isFinite(v) ? v : 0;
const string = (v: unknown): string => typeof v === "string" ? v : "";
const array = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
export const UNGROUPED = "sidebar:ungrouped";
export const PHONE_GROUP = "sidebar:phone";
export interface SidebarSession { cliSessionId: string; sessionId: string; title: string; unread: boolean; archived: boolean; hidden?: boolean; group: string; order: number; activity: number; created: number;
  scheduledRun?: true;
  /** CLI ids this app session held before (its `priorCliSessionIds`: a /clear in place, a resume), oldest first, capped at the newest few. */
  prior: string[];
  /** The row names no CLI id now (`cliSessionId` is empty): its conversation was cleared and the next one has not started. */
  cleared?: true;
  /** Why the Claude app's sidebar never shows this row in any view, whatever its archive flag (DROP_REASONS). */
  dropped?: DropReason }
/**
 * Rows the Claude app writes a record for but its Code-tab sidebar never shows (Claude desktop, Dec 2026 build, read from
 * the app's own files and code; S3 list parity 2026-12-18):
 *   - side_chat: a side chat (/btw), `spawnedFrom.btw && spawnedFrom.sideSession && spawnedFrom.userFork` and not moved to top
 *     level (`lineageDetached`), the app's own predicate for list_sessions' `sideChat`. The sessions section keeps them out
 *     while its "Side chats" switch is off (list_sections `show_side_chats: false`, the default); they open in the side pane.
 *   - routine_run: a scheduled task's run that is not the one the Routines section stands on. That section lists one row per
 *     scheduled task (its display name), which opens the task's newest run (createdAt) among runs neither archived nor of a
 *     task deleted since; every other run, archived ones too, is reached from the task's run history, never as a row.
 *   - routine_deleted: a run of a scheduled task no longer in the scope's scheduled-tasks.json (the app's
 *     `scheduledTaskDeleted`); only when that file is readable, otherwise no task counts as deleted.
 *   - deleted: a record whose `deleted_<uuid>` tombstone the app wrote when the session was deleted (the record itself is
 *     normally gone too, and with it the row).
 *   - inactive: a row of the plain sessions section older than the sidebar's "last activity" filter (dframe-store
 *     `codeActivityDays`, 0 = all), unless pinned.
 */
export type DropReason = "side_chat" | "routine_run" | "routine_deleted" | "deleted" | "inactive";
/** The app's side-chat predicate (list_sessions `sideChat`): a /btw fork not moved to top level. */
export function isSideChat(record: Record<string, unknown>): boolean {
  const from = object(record.spawnedFrom);
  return !!from && from.btw === true && from.sideSession === true && from.userFork === true && record.lineageDetached !== true;
}
/**
 * How long a session the host runs itself (an SDK session the Claude app never took over, so no sidebar row names it)
 * stays listed on a Mac whose app has a sidebar: while it works or waits, and this long after its last activity. The PC
 * never shows it; the phone that started it keeps it for the day it is in use.
 */
export const HOST_ONLY_LISTED_MS = 24 * 60 * 60 * 1000;
/** How long a record the Claude app is starting may be listed before a row of the app's names it (awaitsAppRow). */
export const APP_ROW_WAIT_MS = 10 * 60_000;
/**
 * Whether a host record the Claude app is starting (`starting`: an environment start or a desktop-first create) may be
 * listed before any row of the app's names it: until the app names its conversation (`named`), and for APP_ROW_WAIT_MS
 * after it began. One whose app session was deleted later is not (S3 list parity: one had stood in the list for 52 days).
 */
export function awaitsAppRow(r: { starting: boolean; named: boolean; createdAt: number }, now: number): boolean {
  return r.starting && (!r.named || now - r.createdAt < APP_ROW_WAIT_MS);
}
/** How many earlier CLI ids a row names to the phone: the phone only needs the id it has open, and that is the newest or near it. */
const PRIOR_CAP = 8;
/**
 * How long the host's own "a turn finished" mark stands on a session the Claude app lists but does not (yet) count
 * unread. The app writes its unread set to Local Storage late (a few seconds), and a just-finished turn should not
 * flicker to done and back meanwhile; after this the app's dot alone says whether it waits for review.
 */
export const APP_UNREAD_GRACE_MS = 15_000;

/**
 * The attention a session the Claude app lists carries to the phone. Whether a finished turn still waits for review
 * is the app's call (its unread dot), not the host's: a session read on the PC was left "review" on the phone until
 * the phone opened it, some for 28 days (2026-12-08; the owner's rule of 2026-10-25: the phone and the PC sort by
 * one standard). A finished mark stands only while the app counts the session unread, while it is fresh enough
 * that the app may not have written its dot yet, or when the person marked it unread on the phone themselves.
 * Every other reason (an approval, a failure, a question) is the host's to say.
 */
export function appAttention(attention: Attention | null | undefined, row: Pick<SidebarSession, "unread">, now: number): Attention | null {
  if (!attention) return null;
  if (attention.reason !== "finished" || attention.marked || row.unread) return attention;
  return now - attention.at < APP_UNREAD_GRACE_MS ? attention : null;
}

/**
 * The list group a Claude app row is filed under, in the summary's words (as DesktopSidebar's own sections name them):
 * pinned (unless the person hid the pinned section), the section its group is (routines, the plain sessions section or a
 * manual one, by its own name), or ungrouped. A group the sections do not list is named as the row names it.
 */
export function appGroup(row: Pick<AppDirectoryRow, "pinned" | "group">, sections: readonly AppSection[]): string {
  if (row.pinned && !sections.some(section => section.kind === "pinned" && section.shown === false)) return "sidebar:pinned";
  if (!row.group) return UNGROUPED;
  const section = sections.find(candidate => candidate.id === row.group!.id);
  if (section?.kind === "routines") return "sidebar:routines";
  if (section?.kind === "sessions") return UNGROUPED;
  if (section?.kind === "pinned") return "sidebar:pinned";
  return section?.name || row.group.name || UNGROUPED;
}

/** A session the host runs itself is in use while it works, waits on the person, or has been active lately. */
function inUse(s: SessionSummary, now: number): boolean {
  return s.state === "running" || s.state === "starting" || s.state === "waiting" || s.pending > 0 || !!s.queue?.length ||
    s.attention?.reason === "permission" || now - Math.max(s.updatedAt, s.createdAt) < HOST_ONLY_LISTED_MS;
}

/** A session that works now or waits on the person: a turn starting or running, an approval, or a question. */
const engaged = (s: SessionSummary): boolean => s.state === "running" || s.state === "starting" || s.state === "waiting" || s.pending > 0 ||
  s.attention?.reason === "permission" || s.attention?.reason === "question";

/** Whether the engine or the host says a permission request is open: a registry or bridge state of waiting, an approval the host holds. */
const approvalOpen = (s: Pick<SessionSummary, "state" | "pending" | "attention">): boolean => s.state === "waiting" || s.pending > 0 || s.attention?.reason === "permission";

/**
 * A Claude app session's summary as its fresh directory row says it (phase 3, package 3; owner decision 2026-12-08):
 * the row is the word for the title, the list status (the app's mark: needs_input, failed, working, unread, idle), the
 * archive flag, the pin and the group. The phone's buckets (web/sidebar.ts sessionGroup) follow the mark:
 *   - needs_input: waiting where the engine or the host says a permission request is open (registry or bridge state
 *     waiting, `pending`, a held approval); else the session keeps the state the files give and the row asks for an
 *     answer (attention `question`): the mark also stands for the app's own question after a reply, which no approval
 *     answers and the phone's reply does not clear (2026-12-11)
 *   - failed: error
 *   - working: running, or the main turn idle with `background` when the registry confirms only background work runs
 *     (the mark covers both, design §2: whether the main turn runs is the engine's to say, not the row's)
 *   - unread (검토 대기) / idle: neither running, waiting nor failed; `unread` is the app's dot
 * The person's own "mark unread" (`attention.marked`, 4ac346c9) stands on any mark, as does an approval the host holds
 * (`pending`, and the caller's waiting()): those are the host's, not the row's. Every other attention (a finished turn, a
 * failure, a wrap_up question) is the row's to say, so it is not shown. The host's archive flag (the phone's own archive)
 * stays on beside the app's. A field the summary does not carry is not added unless the row says something there, so a
 * row that agrees with the files leaves the same summary, key for key.
 */
export function appRowSummary(s: SessionSummary, authority: AppAuthority): SessionSummary {
  const { row, mark } = authority;
  const out: SessionSummary = { ...s, title: row.title?.trim() || s.title };
  if (row.archived) out.archived = true;
  out.group = appGroup(row, authority.sections);
  const held = s.attention;
  if (held !== undefined) out.attention = held && (held.marked || held.reason === "permission") ? held : null;
  if (mark === "unread" || s.unread !== undefined) out.unread = mark === "unread";
  if (mark === "failed" || mark === "needs_input" && approvalOpen(s)) {
    out.state = mark === "failed" ? "error" : "waiting";
    if (s.background) out.background = false;
  } else if (mark === "needs_input") {
    // The mark says "an approval or a question waits for the user" (list_sessions' own words), and the app also sets it
    // for its `standingAsk`: the last reply was a question, which stays standing after the phone answered it (the app
    // clears it only for an answer typed there), through idle and running turns alike (ccdfa6cd, 2026-12-11: bypass
    // permissions, no approval ever asked). Without an approval the engine or the host knows of, the session is what the
    // files say it is (a running turn runs) and the row asks for an answer; "waiting" would read as an approval.
    out.attention = held?.marked ? held : { reason: "question", at: row.activityAt ?? s.updatedAt };
  } else if (mark === "working") {
    const main = s.state === "running" || s.state === "starting";
    const background = !!s.background && (s.state === "idle" || s.state === "stopped");
    if (!main && !background) { out.state = "running"; if (s.background) out.background = false; }
  } else {
    if (s.state === "running" || s.state === "starting" || s.state === "waiting" || s.state === "error") out.state = "idle";
    if (s.background) out.background = false;
  }
  return out;
}
/**
 * `superseded`: CLI session ids an app session has moved on from (resume, compact, handoff); its row is the one that lists.
 * `cleared`: the rows of app sessions that name no CLI id right now (a /clear in the Code tab, before the next turn starts
 * the new CLI: experiment 1b), by each id they left. The row is still the app session's: only the host's own record of
 * it may stand for it until the new CLI exists (the cleared conversation itself is never listed as the session).
 */
export interface SidebarSnapshot { groups: { name: string; sessions: string[] }[]; sessions: Map<string, SidebarSession>; superseded: Set<string>; cleared: Map<string, SidebarSession>;
  /** How many app records each rule kept out of every view (DropReason), for the host's status and the parity report. */
  dropped?: Partial<Record<DropReason, number>> }
export interface SidebarOptions { root?: string; now?: () => number; onError?: (error: unknown) => void }

/** Verified on Windows with bundled CLI 2.1.304: app data moved out of Roaming/Claude.
 * Enable only a single on-disk layout we recognize, never a guessed AppData path. */
export function windowsSidebarRoot(localAppData = process.env.LOCALAPPDATA): string | undefined {
  return windowsDesktopRoot(localAppData);
}

export class DesktopSidebar {
  private root: string;
  private storage: SidebarStorage;
  /** A second reader for the sidebar's own store (dframe-store): SidebarStorage keeps one key's value per file. */
  private store: SidebarStorage;
  private cache = new Map<string, { stamp: string; value: unknown }>();
  private at = -Infinity;
  private current: SidebarSnapshot = { groups: [], sessions: new Map(), superseded: new Set(), cleared: new Map() };
  private opts: SidebarOptions;
  constructor(opts: SidebarOptions = {}) {
    this.opts = opts;
    this.root = opts.root ?? path.join(os.homedir(), "Library", "Application Support", "Claude");
    this.storage = new SidebarStorage(path.join(this.root, "Local Storage", "leveldb"));
    this.store = new SidebarStorage(path.join(this.root, "Local Storage", "leveldb"));
  }
  private json(file: string): unknown {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile()) throw new Error("Non-regular desktop sidebar file");
      const stamp = `${stat.mtimeMs}:${stat.size}`, cached = this.cache.get(file);
      if (cached?.stamp === stamp) return cached.value;
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      let value: unknown;
      try { value = JSON.parse(fs.readFileSync(fd, "utf8")) as unknown; } finally { fs.closeSync(fd); }
      this.cache.set(file, { stamp, value }); return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.cache.delete(file); return null;
    }
  }
  /** `maxAge`: how old a snapshot may be (ms); a caller that met an id the app may have just named asks for a fresher one. */
  read(maxAge = 3000): SidebarSnapshot {
    const now = (this.opts.now ?? Date.now)();
    if (now - this.at < maxAge) return this.current;
    try { return this.refresh(now); }
    catch (error) {
      this.at = now;
      if (!this.opts.onError) throw error;
      this.opts.onError(error);
      return this.current;
    }
  }
  /**
   * A snapshot read from the files now, or null when the read failed (said through onError as `read` says it): never the
   * snapshot kept from before, and never the empty one this starts with. For a caller that must not take a stale read
   * for the app's rows.
   */
  readFresh(): SidebarSnapshot | null {
    const now = (this.opts.now ?? Date.now)();
    try { return this.refresh(now); }
    catch (error) {
      this.at = now;
      if (!this.opts.onError) throw error;
      this.opts.onError(error);
      return null;
    }
  }
  private refresh(now: number): SidebarSnapshot {
    // Publish atomically; a racing/invalid external file never replaces a good snapshot.
    const prefs = object(object(this.json(path.join(this.root, "claude_desktop_config.json")))?.preferences);
    const epitaxy = object(prefs?.epitaxyPrefs);
    const scopes = object(epitaxy?.["dframe-group-scopes"]);
    const sections = object(epitaxy?.["dframe-code-sections"]);
    const config = object(this.json(path.join(this.root, "config.json")));
    const account = string(config?.lastKnownAccountUuid);
    const scopeKeys = [...new Set([...Object.keys(scopes ?? {}), ...Object.keys(sections ?? {})])]
      .filter(k => k.split("/").every(v => UUID.test(v)) && k.split("/").length === 2 && (!account || k.startsWith(account + "/")));
    const unreadState = object(object(this.storage.read("epitaxy-unread-v1"))?.state);
    const unread = new Set(array(unreadState?.unreadIds).filter((v): v is string => typeof v === "string"));
    // The sidebar's "last activity" filter for the sessions section, in days (0 or absent: all).
    // An unreadable store is no filter: the rows stand as the other files say.
    let days = 0;
    try { const store = object(this.store.read("dframe-store")); days = number(object(store?.state)?.codeActivityDays ?? store?.codeActivityDays); } catch { days = 0; }
    const result: SidebarSnapshot = { groups: [], sessions: new Map(), superseded: new Set(), cleared: new Map(), dropped: {} };
    for (const scope of scopeKeys) this.scope(scope, object(scopes?.[scope]), object(sections?.[scope]), epitaxy, unread, result, days > 0 ? now - days * 86_400_000 : 0);
    this.current = result; this.at = now; return result;
  }
  private scope(scope: string, groups: Record<string, unknown> | null, layout: Record<string, unknown> | null, prefs: Record<string, unknown> | null, unread: Set<string>, result: SidebarSnapshot, activeSince = 0): void {
    const dir = path.join(this.root, "claude-code-sessions", scope);
    let names: string[];
    try { names = fs.readdirSync(dir); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    const archiveIndex = object(this.json(path.join(dir, "archived-sessions.idx")));
    const archived = new Set(array(archiveIndex?.archived).filter((v): v is string => typeof v === "string"));
    // The scheduled tasks that exist now (scheduled-tasks.json), by id with their display names; null when unreadable.
    const taskFile = object(this.json(path.join(dir, "scheduled-tasks.json")));
    const tasks = Array.isArray(taskFile?.scheduledTasks)
      ? new Map(array(taskFile.scheduledTasks).map(object).filter((t): t is Record<string, unknown> => !!t && typeof t.id === "string").map(t => [t.id as string, string(t.displayName)]))
      : null;
    const tombstones = new Set(names.filter(n => n.startsWith("deleted_")).map(n => n.slice(8)));
    const assignments = object(groups?.assignments), orders = object(groups?.order);
    const manual = array(groups?.groups).map(object).filter(g => g && typeof g.id === "string");
    const rows: SidebarSession[] = [];
    const runs: { task: string; row: SidebarSession }[] = [];
    for (const name of names.filter(n => /^local_[0-9a-f-]+\.json$/i.test(n))) {
      const v = object(this.json(path.join(dir, name)));
      if (!v) continue;
      const task = typeof v.scheduledTaskId === "string" && v.scheduledTaskId.length > 0 ? v.scheduledTaskId : "";
      const dropped: DropReason | undefined = tombstones.has(name.slice(6, -5)) ? "deleted" : isSideChat(v) ? "side_chat" : task && tasks && !tasks.has(task) ? "routine_deleted" : undefined;
      // The ids a session left are left even while it names none: after a /clear in the Code tab the row holds no CLI
      // id until the next turn starts one (experiment 1b), and the id it cleared is a finished conversation, not this row.
      for (const prior of array(v.priorCliSessionIds)) if (typeof prior === "string" && UUID.test(prior)) result.superseded.add(prior);
      const cleared = !UUID.test(string(v.cliSessionId));
      if (cleared && !array(v.priorCliSessionIds).some(p => typeof p === "string" && UUID.test(p))) continue;
      const sessionId = string(v.sessionId) || name.slice(0, -5), group = string(assignments?.[`code:${sessionId}`]);
      const routine = !!task;
      // The app persists its unread set to Local Storage late; a session focused in the app after
      // its last activity is read even while the stored set still lists it (2026-10-13: 데이리플
      // showed yellow on the phone while the Mac, which had it open, showed it working).
      const focused = number(v.lastFocusedAt), active = number(v.lastActivityAt);
      const seen = focused > 0 && active > 0 && focused >= active;
      rows.push({ cliSessionId: cleared ? "" : string(v.cliSessionId), sessionId, title: string(v.title), unread: unread.has(sessionId) && !seen,
        ...(routine ? { scheduledRun: true as const } : {}),
        archived: v.isArchived === true || archived.has(sessionId), group: routine ? "routines" : manual.some(g => g?.id === group) ? group : "sessions",
        order: 0, activity: number(v.lastActivityAt) || number(v.createdAt), created: number(v.createdAt),
        prior: array(v.priorCliSessionIds).filter((p): p is string => typeof p === "string" && UUID.test(p) && p !== string(v.cliSessionId)).slice(-PRIOR_CAP),
        ...(cleared ? { cleared: true as const } : {}), ...(dropped ? { dropped } : {}) });
      if (routine) runs.push({ task, row: rows.at(-1)! });
    }
    // The Routines section's one row per scheduled task: its newest run (createdAt) of those not archived and not dropped,
    // under the task's display name. Every other run is reached from the task's history, never as a row of its own.
    const newest = new Map<string, SidebarSession>();
    for (const { task, row } of runs) {
      if (row.archived || row.dropped) continue;
      const best = newest.get(task);
      if (!best || row.created > best.created || row.created === best.created && row.sessionId > best.sessionId) newest.set(task, row);
    }
    for (const { task, row } of runs) {
      if (row.dropped) continue;
      if (newest.get(task) !== row) { row.dropped = "routine_run"; continue; }
      const name = tasks?.get(task)?.trim();
      if (name) row.title = name;
    }
    // The sessions section's "last activity" filter (a pinned row shows in Pinned whatever its age).
    const starred = new Set(array(prefs?.["starred-local-code-sessions"]).filter((v): v is string => typeof v === "string"));
    if (activeSince > 0) for (const row of rows) if (!row.dropped && !row.scheduledRun && row.group === "sessions" && !starred.has(row.sessionId) && row.activity < activeSince) row.dropped = "inactive";
    for (const row of rows) if (row.dropped) result.dropped![row.dropped] = (result.dropped![row.dropped] ?? 0) + 1;
    // A cleared row is placed as any other (its group and order are the app session's), then filed by the ids it left.
    const place = (r: SidebarSession) => {
      if (!r.cleared) { result.sessions.set(r.cliSessionId, r); return; }
      for (const prior of r.prior) if (!result.cleared.has(prior)) result.cleared.set(prior, r);
    };
    const pinned = new Set(array(prefs?.["starred-local-code-sessions"]).filter((v): v is string => typeof v === "string"));
    const configured = array(layout?.sections).map(object).filter((v): v is Record<string, unknown> => v !== null);
    const sectionList: Record<string, unknown>[] = configured.length ? configured.sort((a, b) => number(a.order) - number(b.order)) :
      [...manual.map(g => ({ id: g?.id, kind: "manual", name: g?.name })), { id: "sessions", kind: "sessions", name: "" }];
    const consumed = new Set<string>();
    for (const section of sectionList) {
      if (section.shown === false) continue;
      const id = string(section.id), groupName = section.kind === "pinned" ? "sidebar:pinned" : section.kind === "routines" ? "sidebar:routines" : section.kind === "sessions" ? UNGROUPED : string(section.name);
      if (!groupName) continue;
      const members = new Set(array(section.members).filter((v): v is string => typeof v === "string"));
      const selected = rows.filter(r => !r.archived && !r.dropped && !consumed.has(r.sessionId) && (r.cleared || !result.sessions.has(r.cliSessionId)) && (section.kind === "pinned" ? pinned.has(r.sessionId) : r.group === id || members.has(`code:${r.sessionId}`)));
      const order = array(orders?.[id]);
      selected.sort((a, b) => {
        let delta: number;
        if (section.sortBy === "manual") {
          const rank = (r: SidebarSession) => { const i = order.indexOf(`code:${r.sessionId}`); return i < 0 ? Number.MAX_SAFE_INTEGER : i; };
          delta = rank(a) - rank(b);
        } else if (section.sortBy === "title" || section.sortBy === "name") delta = a.title.localeCompare(b.title);
        else if (section.sortBy === "created") delta = b.created - a.created;
        else delta = b.activity - a.activity;
        return (section.ascending === true ? -delta : delta) || a.sessionId.localeCompare(b.sessionId);
      });
      const group = { name: groupName, sessions: selected.flatMap(r => r.cleared ? [] : [r.cliSessionId]) };
      result.groups.push(group);
      selected.forEach((r, order) => { consumed.add(r.sessionId); place({ ...r, group: groupName, order }); });
    }
    // Archived rows must reach the phone's archive; hidden sections are a separate exclusion. A dropped row is in no view
    // of the app's sidebar, its archive included: hidden either way.
    for (const r of rows) if (!consumed.has(r.sessionId) && (r.cleared || !result.sessions.has(r.cliSessionId))) place({ ...r, ...(!r.archived || r.dropped ? { hidden: true } : {}) });
  }
  /** The activity time of a row the app still lists as unread, for a phone that has just read it;
   * undefined when the app already counts it read (focused since) or does not list it at all. */
  unreadActivity(cliId: string): number | undefined {
    const row = this.read().sessions.get(cliId);
    return row?.unread ? row.activity : undefined;
  }

  /** `superseded`: CLI ids the host knows an app session moved on from (a /clear in place it ran), on top of the app's own. */
  /** `standsFor`: whether this session is the host's record of an app session, which stands for its row while the row is cleared. */
  join(sessions: SessionSummary[], cliId: (id: string) => string, pendingAppSession: (id: string) => boolean = () => false, superseded: ReadonlySet<string> = new Set(),
    standsFor: (id: string) => boolean = () => false): SessionSummary[] {
    const sidebar = this.read(), now = (this.opts.now ?? Date.now)();
    if (!sidebar.groups.length) return sessions;
    return sessions.flatMap(s => {
      // After a /clear in the Code tab and before the next turn, the app's row names no CLI id: the record that follows
      // the app session keeps its row (the person sees the session, never zero rows), while a bare transcript of the
      // conversation it left is not listed as the session (c8cf8856).
      const found = sidebar.sessions.get(cliId(s.id)) ?? (standsFor(s.id) ? sidebar.cleared.get(cliId(s.id)) : undefined);
      // A row the list rules fold away (an older scheduled run, a row past the activity filter) still shows while it
      // works or asks the person for something: hiding it would leave an approval nobody can see (red team 2026-12-18).
      // It is filed where it would stand without the rule. A side chat, a tombstone, an archived row stay out.
      const kept = found?.hidden && !found.archived && (found.dropped === "routine_run" || found.dropped === "inactive") && engaged(s);
      const row = kept ? { ...found, hidden: false, group: found.dropped === "routine_run" ? "sidebar:routines" : UNGROUPED } : found;
      if (row?.hidden) return [];
      // The host keeps one record per CLI session id; an app session that has moved on from one
      // (2026-10-13: 클로드리플 and 클로드리플2 each listed twice, the old half stuck at "42 min").
      // A /clear moves on without naming the old id (2026-10-23: 맘보2 twice, the old half at "1 hour"):
      // an app session's record that no app session holds now is not in the app's sidebar either.
      if (!row && (sidebar.superseded.has(cliId(s.id)) || superseded.has(cliId(s.id)) || s.desktopBridge && !pendingAppSession(s.id))) return [];
      // A session the host runs itself, which no row of the app names (an SDK session the app never took over): the PC
      // never shows it, so it is listed only while it is in use (HOST_ONLY_LISTED_MS). A transcript the app does not
      // name is not listed either (desktop.ts lists only the ids the app names, a CLI alive outside it, or one just named).
      if (!row && s.origin !== "desktop" && !inUse(s, now)) return [];
      if (!row) return [{ ...s, group: s.origin === "desktop" ? UNGROUPED : PHONE_GROUP }];
      // The app's own record of the ids this conversation moved on from: a /clear typed in the Code tab
      // names no one to the host, so this is how the phone that has an old id open learns where it went.
      const supersedes = [...new Set([...(s.supersedes ?? []), ...row.prior])];
      // A record's row is the app session's too: a `#local_…` link in a conversation finds it by the app's id.
      const appSessionId = s.appSessionId ?? (row.sessionId.startsWith("local_") ? row.sessionId : undefined);
      const attention = s.attention === undefined ? {} : { attention: appAttention(s.attention, row, now) };
      return [{ ...s, ...(row.scheduledRun ? { scheduledRun: true as const } : {}), ...(appSessionId ? { appSessionId } : {}), ...(supersedes.length ? { supersedes } : {}), ...(row.archived ? { archived: true } : {}), ...attention, title: row.title.trim() || s.title, unread: row.unread, group: row.group, order: row.order, updatedAt: row.activity }];
    });
  }
}
