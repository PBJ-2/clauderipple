// Claude Desktop's session records are read-only; never infer a target from a prior CLI id.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { object } from "./bridge-client.ts";
import { settingsId } from "./settings-jobs.ts";
import type { SenderRecord } from "./delivery-origin.ts";

export interface AppSettings { appSessionId: string; model: string | undefined; effort: string | undefined }

/**
 * Where the app's record says a session works: its folder (`cwd`), the folder it started from (`originCwd`), whether
 * it has a worktree or branch of its own (or one set up to be made), whether it shares another session's checkout, and
 * whether it runs elsewhere (SSH, WSL). `spawnedFrom`: the app id of the session that started it, when one did. Read
 * only for a desktop-first create's parent and its child (desktop-create.ts).
 */
export interface AppPlace { cwd: string | undefined; originCwd: string | undefined; worktree: boolean; shared: boolean; remote: boolean; spawnedFrom: string | undefined }

interface ParsedRecord { cliSessionId: string; settings: AppSettings; place: AppPlace; sender: SenderRecord }
interface CachedFile { size: number; mtimeMs: number; ctimeMs: number; record: ParsedRecord | null }

export class DesktopSettings {
  private root: string;
  private at = -Infinity;
  private current = new Map<string, AppSettings>();
  private places = new Map<string, AppPlace>();
  /** By app session id: what each record says about the session that started it (delivery-origin.ts). */
  private senders = new Map<string, SenderRecord>();
  private files = new Map<string, CachedFile>();
  private now: () => number;
  constructor(root = path.join(os.homedir(), "Library", "Application Support", "Claude"), now: () => number = Date.now) {
    this.now = now;
    this.root = path.join(root, "claude-code-sessions");
  }

  appSessionIdFor(cliSessionId: string): string | undefined { return this.appSettingsFor(cliSessionId)?.appSessionId; }

  /**
   * The CLI id the app's own record for `appSessionId` names now, or undefined (no record yet, or no CLI id in it). A
   * child started a moment ago gets its record then: a miss reads the folder again, at most every 250 ms.
   */
  cliSessionIdFor(appSessionId: string): string | undefined {
    const find = (): string | undefined => [...this.current].find(([, settings]) => settings.appSessionId === appSessionId)?.[0];
    if (this.now() - this.at >= 3000) this.refresh();
    const found = find();
    if (found || this.now() - this.at < 250) return found;
    this.refresh();
    return find();
  }

  /** The app's record of where the session works (AppPlace), or undefined without one. */
  appPlaceFor(cliSessionId: string): AppPlace | undefined {
    if (this.now() - this.at >= 3000) this.refresh();
    const value = this.places.get(cliSessionId);
    return value && { ...value };
  }

  /**
   * The app's record for `cliSessionId` read from the folder now, bypassing the 3 s cache: its app session id and
   * place, or undefined when no record names it (none yet, one mid-write, or two naming it). For a decision that a
   * record written a moment ago must not miss (a pending launch's child: sessions.ts launchOwnsCli).
   */
  freshRecordFor(cliSessionId: string): { appSessionId: string; place: AppPlace } | undefined {
    this.refresh();
    const settings = this.current.get(cliSessionId);
    const place = this.places.get(cliSessionId);
    return settings && place ? { appSessionId: settings.appSessionId, place: { ...place } } : undefined;
  }

  /**
   * The app's record of session `appSessionId` as a message sender: the app session that started it and whether it was
   * moved to the top level since. Undefined without a record (none yet, one mid-write, or one naming no CLI id).
   */
  senderRecordFor(appSessionId: string): SenderRecord | undefined {
    if (this.now() - this.at >= 3000) this.refresh();
    const value = this.senders.get(appSessionId);
    return value && { ...value };
  }

  appSettingsFor(cliSessionId: string): AppSettings | undefined {
    if (this.now() - this.at >= 3000) this.refresh();
    const value = this.current.get(cliSessionId);
    return value && { ...value };
  }

  private directories(dir: string): string[] {
    try { return fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory() && settingsId(entry.name)).map(entry => path.join(dir, entry.name)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  }

  /** Parses one app record. `undefined`: it could not be read (retried on the next refresh);
   * `null`: it was read but names no usable CLI id (cached until the file changes). */
  private read(file: string, appSessionId: string): ParsedRecord | null | undefined {
    let raw: string;
    try {
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try { raw = fs.readFileSync(fd, "utf8"); } finally { fs.closeSync(fd); }
    } catch { return undefined; }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return null; }
    const row = object(parsed);
    if (!row || !settingsId(row.cliSessionId)) return null;
    if (row.sessionId !== undefined && row.sessionId !== appSessionId) return null;
    const text = (value: unknown): string | undefined => typeof value === "string" && value ? value : undefined;
    const place: AppPlace = { cwd: text(row.cwd), originCwd: text(row.originCwd), worktree: !!(row.worktreePath || row.branch || row.worktreeLazy),
      shared: object(row.spawnedFrom)?.sharedCheckout === true, remote: !!(row.sshConfig || row.wslConfig || row.remoteTarget), spawnedFrom: text(object(row.spawnedFrom)?.sessionId) };
    return { cliSessionId: row.cliSessionId, settings: { appSessionId, model: typeof row.model === "string" ? row.model : undefined, effort: typeof row.effort === "string" ? row.effort : undefined }, place,
      sender: { spawnedFrom: place.spawnedFrom, detached: row.lineageDetached === true } };
  }

  /** One record the app is mid-write on, or two records naming one CLI id, leaves that record (or id)
   * out rather than failing every lookup: an ambiguous id is never guessed at. The app keeps hundreds
   * of large records, so a file is read and parsed only when its stat changed (the stat is taken
   * before the read, so a write landing in between is seen as a change on the next refresh). */
  private refresh(): void {
    const next = new Map<string, AppSettings>();
    const places = new Map<string, AppPlace>();
    const senders = new Map<string, SenderRecord>();
    const ambiguous = new Set<string>();
    const seen = new Set<string>();
    for (const account of this.directories(this.root)) for (const scope of this.directories(account)) {
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(scope, { withFileTypes: true }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      for (const entry of entries) {
        if (!entry.isFile() || !/^local_[\w-]{1,94}\.json$/.test(entry.name)) continue;
        const file = path.join(scope, entry.name);
        let stat: fs.Stats;
        try { stat = fs.lstatSync(file); } catch { continue; }
        if (!stat.isFile()) continue; // lstat: a symlink is never followed, as with O_NOFOLLOW below.
        seen.add(file);
        let cached = this.files.get(file);
        if (!cached || cached.size !== stat.size || cached.mtimeMs !== stat.mtimeMs || cached.ctimeMs !== stat.ctimeMs) {
          const record = this.read(file, entry.name.slice(0, -5));
          if (record === undefined) { this.files.delete(file); continue; }
          cached = { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, record };
          this.files.set(file, cached);
        }
        if (!cached.record) continue;
        senders.set(cached.record.settings.appSessionId, cached.record.sender);
        if (next.has(cached.record.cliSessionId)) { ambiguous.add(cached.record.cliSessionId); continue; }
        next.set(cached.record.cliSessionId, cached.record.settings);
        places.set(cached.record.cliSessionId, cached.record.place);
      }
    }
    for (const file of this.files.keys()) if (!seen.has(file)) this.files.delete(file);
    for (const id of ambiguous) { next.delete(id); places.delete(id); }
    this.current = next; this.places = places; this.senders = senders; this.at = this.now();
  }
}
