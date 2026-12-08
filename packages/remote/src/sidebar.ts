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
/**
 * `unread`: the app's unread dot, read from its Local Storage, unless `unreadDeferred`: then the app's unread set was not
 * read for this row when the snapshot was made (the directory gave its state, SidebarOptions.deferUnread) and `unread`
 * holds only whether the row could be unread (not focused since its last activity); `unreadOf` reads the set if asked.
 */
export interface SidebarSession { cliSessionId: string; sessionId: string; title: string; unread: boolean; unreadDeferred?: true; archived: boolean; hidden?: boolean; group: string; order: number; activity: number; created: number;
  /** CLI ids this app session held before (its `priorCliSessionIds`: a /clear in place, a resume), oldest first, capped at the newest few. */
  prior: string[];
  /** The row names no CLI id now (`cliSessionId` is empty): its conversation was cleared and the next one has not started. */
  cleared?: true }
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

/**
 * A Claude app session's summary as its fresh directory row says it (phase 3, packages 3–4; owner decision 2026-12-08):
 * the row is the word for the title, the list status (the app's mark: needs_input, failed, working, unread, idle), the
 * archive flag, the pin and the group. The phone's buckets (web/sidebar.ts sessionGroup) follow the mark:
 *   - needs_input: waiting (the app asks the person something, an approval or a question)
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
  if (mark === "needs_input" || mark === "failed") {
    out.state = mark === "failed" ? "error" : "waiting";
    if (s.background) out.background = false;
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
export interface SidebarSnapshot { groups: { name: string; sessions: string[] }[]; sessions: Map<string, SidebarSession>; superseded: Set<string>; cleared: Map<string, SidebarSession> }
/**
 * `deferUnread`: the app sessions whose list state the app's directory gives now (sessions.ts appAuthority): the app's
 * unread set (Local Storage, a LevelDB read) is not read for them when a snapshot is made, only if a caller asks for one
 * of theirs after all (`unreadOf`), so a snapshot whose rows the directory all gives reads none of it.
 */
export interface SidebarOptions { root?: string; now?: () => number; onError?: (error: unknown) => void; deferUnread?: (appSessionId: string) => boolean }

/** Verified on Windows with bundled CLI 2.1.304: app data moved out of Roaming/Claude.
 * Enable only a single on-disk layout we recognize, never a guessed AppData path. */
export function windowsSidebarRoot(localAppData = process.env.LOCALAPPDATA): string | undefined {
  return windowsDesktopRoot(localAppData);
}

export class DesktopSidebar {
  private root: string;
  private storage: SidebarStorage;
  private cache = new Map<string, { stamp: string; value: unknown }>();
  private at = -Infinity;
  private current: SidebarSnapshot = { groups: [], sessions: new Map(), superseded: new Set(), cleared: new Map() };
  /** When the snapshot in use was read from the files; null before the first read that worked. */
  private readTime: number | null = null;
  /** The app's unread set as read for the current snapshot (null: not read for it yet), and the last one read at all. */
  private unreadIds: Set<string> | null = null;
  private lastUnreadIds = new Set<string>();
  private opts: SidebarOptions;
  constructor(opts: SidebarOptions = {}) {
    this.opts = opts;
    this.root = opts.root ?? path.join(os.homedir(), "Library", "Application Support", "Claude");
    this.storage = new SidebarStorage(path.join(this.root, "Local Storage", "leveldb"));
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
    // Read for this snapshot when a row needs it (any row the directory does not give), at most once.
    this.unreadIds = null;
    const result: SidebarSnapshot = { groups: [], sessions: new Map(), superseded: new Set(), cleared: new Map() };
    for (const scope of scopeKeys) this.scope(scope, object(scopes?.[scope]), object(sections?.[scope]), epitaxy, result);
    this.current = result; this.at = now; this.readTime = now; return result;
  }
  /** The app's unread set (Local Storage), read once per snapshot. */
  private unreadSet(): Set<string> {
    if (this.unreadIds) return this.unreadIds;
    const unreadState = object(object(this.storage.read("epitaxy-unread-v1"))?.state);
    this.unreadIds = new Set(array(unreadState?.unreadIds).filter((v): v is string => typeof v === "string"));
    this.lastUnreadIds = this.unreadIds;
    return this.unreadIds;
  }
  /**
   * A row's unread dot. A row whose dot was deferred (SidebarOptions.deferUnread) and could be unread reads the app's
   * unread set now; a read that fails then is said through onError (as `read` says it) and the set read last stands.
   */
  unreadOf(row: SidebarSession): boolean {
    if (!row.unreadDeferred || !row.unread) return row.unread;
    try { return this.unreadSet().has(row.sessionId); }
    catch (error) {
      if (!this.opts.onError) throw error;
      this.opts.onError(error);
      this.unreadIds = this.lastUnreadIds;
      return this.lastUnreadIds.has(row.sessionId);
    }
  }
  /** When the snapshot in use was read from the app's files (host clock), or null before one was. */
  snapshotAt(): number | null { return this.readTime; }
  private scope(scope: string, groups: Record<string, unknown> | null, layout: Record<string, unknown> | null, prefs: Record<string, unknown> | null, result: SidebarSnapshot): void {
    const dir = path.join(this.root, "claude-code-sessions", scope);
    let names: string[];
    try { names = fs.readdirSync(dir); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    const archiveIndex = object(this.json(path.join(dir, "archived-sessions.idx")));
    const archived = new Set(array(archiveIndex?.archived).filter((v): v is string => typeof v === "string"));
    const assignments = object(groups?.assignments), orders = object(groups?.order);
    const manual = array(groups?.groups).map(object).filter(g => g && typeof g.id === "string");
    const rows: SidebarSession[] = [];
    for (const name of names.filter(n => /^local_[0-9a-f-]+\.json$/i.test(n))) {
      const v = object(this.json(path.join(dir, name)));
      if (!v) continue;
      // The ids a session left are left even while it names none: after a /clear in the Code tab the row holds no CLI
      // id until the next turn starts one (experiment 1b), and the id it cleared is a finished conversation, not this row.
      for (const prior of array(v.priorCliSessionIds)) if (typeof prior === "string" && UUID.test(prior)) result.superseded.add(prior);
      const cleared = !UUID.test(string(v.cliSessionId));
      if (cleared && !array(v.priorCliSessionIds).some(p => typeof p === "string" && UUID.test(p))) continue;
      const sessionId = string(v.sessionId) || name.slice(0, -5), group = string(assignments?.[`code:${sessionId}`]);
      const routine = typeof v.scheduledTaskId === "string" && v.scheduledTaskId.length > 0;
      // The app persists its unread set to Local Storage late; a session focused in the app after
      // its last activity is read even while the stored set still lists it (2026-10-13: 데이리플
      // showed yellow on the phone while the Mac, which had it open, showed it working).
      const focused = number(v.lastFocusedAt), active = number(v.lastActivityAt);
      const seen = focused > 0 && active > 0 && focused >= active;
      // A row the directory gives keeps only whether it could be unread; the app's unread set is read for it if asked.
      const deferred = !seen && this.opts.deferUnread?.(sessionId) === true;
      rows.push({ cliSessionId: cleared ? "" : string(v.cliSessionId), sessionId, title: string(v.title), unread: !seen && (deferred || this.unreadSet().has(sessionId)), ...(deferred ? { unreadDeferred: true as const } : {}),
        archived: v.isArchived === true || archived.has(sessionId), group: routine ? "routines" : manual.some(g => g?.id === group) ? group : "sessions",
        order: 0, activity: number(v.lastActivityAt) || number(v.createdAt), created: number(v.createdAt),
        prior: array(v.priorCliSessionIds).filter((p): p is string => typeof p === "string" && UUID.test(p) && p !== string(v.cliSessionId)).slice(-PRIOR_CAP),
        ...(cleared ? { cleared: true as const } : {}) });
    }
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
      const selected = rows.filter(r => !r.archived && !consumed.has(r.sessionId) && (r.cleared || !result.sessions.has(r.cliSessionId)) && (section.kind === "pinned" ? pinned.has(r.sessionId) : r.group === id || members.has(`code:${r.sessionId}`)));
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
    // Archived rows must reach the phone's archive; hidden sections are a separate exclusion.
    for (const r of rows) if (!consumed.has(r.sessionId) && (r.cleared || !result.sessions.has(r.cliSessionId))) place({ ...r, ...(!r.archived ? { hidden: true } : {}) });
  }
  /** The activity time of a row the app still lists as unread, for a phone that has just read it;
   * undefined when the app already counts it read (focused since) or does not list it at all. */
  unreadActivity(cliId: string): number | undefined {
    const row = this.read().sessions.get(cliId);
    return row && this.unreadOf(row) ? row.activity : undefined;
  }

  /** `superseded`: CLI ids the host knows an app session moved on from (a /clear in place it ran), on top of the app's own. */
  /** `standsFor`: whether this session is the host's record of an app session, which stands for its row while the row is cleared. */
  /**
   * `fromApp`: the fresh directory row that gives this app session's title, list status, archive flag, pin and group
   * (sessions.ts appAuthority, which applies it to the whole summary after). For such a row this snapshot's row is used for
   * what it is (the row's membership, its order, its ids and dates), never for those fields: the app's unread set is not
   * read for it, nor its title, archive flag or group taken. The keys stand where they always do.
   */
  join(sessions: SessionSummary[], cliId: (id: string) => string, pendingAppSession: (id: string) => boolean = () => false, superseded: ReadonlySet<string> = new Set(),
    standsFor: (id: string) => boolean = () => false, fromApp: (s: SessionSummary, appSessionId: string) => AppAuthority | undefined = () => undefined): SessionSummary[] {
    const sidebar = this.read(), now = (this.opts.now ?? Date.now)();
    if (!sidebar.groups.length) return sessions;
    return sessions.flatMap(s => {
      // After a /clear in the Code tab and before the next turn, the app's row names no CLI id: the record that follows
      // the app session keeps its row (the person sees the session, never zero rows), while a bare transcript of the
      // conversation it left is not listed as the session (c8cf8856).
      const row = sidebar.sessions.get(cliId(s.id)) ?? (standsFor(s.id) ? sidebar.cleared.get(cliId(s.id)) : undefined);
      if (row?.hidden) return [];
      // The host keeps one record per CLI session id; an app session that has moved on from one
      // (2026-10-13: 클로드리플 and 클로드리플2 each listed twice, the old half stuck at "42 min").
      // A /clear moves on without naming the old id (2026-10-23: 맘보2 twice, the old half at "1 hour"):
      // an app session's record that no app session holds now is not in the app's sidebar either.
      if (!row && (sidebar.superseded.has(cliId(s.id)) || superseded.has(cliId(s.id)) || s.desktopBridge && !pendingAppSession(s.id))) return [];
      if (!row) return [{ ...s, group: s.origin === "desktop" ? UNGROUPED : PHONE_GROUP }];
      // The app's own record of the ids this conversation moved on from: a /clear typed in the Code tab
      // names no one to the host, so this is how the phone that has an old id open learns where it went.
      const supersedes = [...new Set([...(s.supersedes ?? []), ...row.prior])];
      // A record's row is the app session's too: a `#local_…` link in a conversation finds it by the app's id.
      const appSessionId = s.appSessionId ?? (row.sessionId.startsWith("local_") ? row.sessionId : undefined);
      const app = appSessionId ? fromApp(s, appSessionId) : undefined;
      if (app) {
        return [{ ...s, ...(appSessionId ? { appSessionId } : {}), ...(supersedes.length ? { supersedes } : {}), ...(app.row.archived ? { archived: true } : {}),
          title: s.title, unread: app.mark === "unread", group: appGroup(app.row, app.sections), order: row.order, updatedAt: row.activity }];
      }
      const unread = this.unreadOf(row);
      const attention = s.attention === undefined ? {} : { attention: appAttention(s.attention, { unread }, now) };
      return [{ ...s, ...(appSessionId ? { appSessionId } : {}), ...(supersedes.length ? { supersedes } : {}), ...(row.archived ? { archived: true } : {}), ...attention, title: row.title.trim() || s.title, unread, group: row.group, order: row.order, updatedAt: row.activity }];
    });
  }
}
