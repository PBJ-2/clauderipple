// Which Google account agy is signed in to, and whether the router's live agy processes still run on
// it (ARCHITECTURE §4d-iii "agy signed in to another account").
//
// agy reads its sign-in once, at process start (`keyringAuth: loaded unified token`, then
// `applyAuthResult: email=…` in the process's own log), and keeps it in memory. On 2026-12-17 the owner
// signed agy into another account at 17:18:04 KST; the router's warm `agy acp` processes (started 16:29,
// 17:01, 17:07) kept the old one and every turn failed with 429 "Individual quota reached" on it.
//
// Detection is event-driven only, and only while the pool holds a process (`arm` / `disarm`):
// - macOS keeps agy's sign-in in the login keychain (service `gemini`, account `antigravity-unified`,
//   in `~/Library/Keychains/login.keychain-db`). The folder is watched; an event is debounced and then
//   the item's metadata is read once (`security find-generic-password` without `-g`/`-w`: attributes
//   only, never the secret). Its `cdat`/`mdat` change on a sign-in (mdat 17:18:04 on 2026-12-17) but
//   also on agy's hourly token refresh (measured: a refresh at 16:34:19 by process 18127 re-created the
//   item, cdat 16:34:19, and rewrote `antigravity-oauth-token-unified`), so a changed stamp alone never
//   retires anything: it only asks which account is signed in now.
// - The account now: one `agy --log-file <tmp> usage --output-format json` (about 3.5 s, no session,
//   no tokens; the same subcommand usage.ts runs), whose log names the account
//   (`applyAuthResult: email=`). The address is kept only as a hash, never logged.
// - Each process's account: its own log, `<home>/.gemini/antigravity-cli/log/acp-server-<time>-<pid>.log`
//   (the pid is the `agy acp` process's own; checked against the live processes 2026-12-17).
// A process whose account is known and differs from the account now is retired by the pool exactly like
// one whose binary was replaced. Anything unknown (no log, a failed read, a missed event, another
// platform) retires nothing: the behaviour before.

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** The keychain item's creation and modification times (`cdat/mdat`), undefined when not found. */
export function parseKeychainStamp(text: string): string | undefined {
  const time = (name: string) => new RegExp(`"${name}"<timedate>=\\S*\\s+"(\\d{14}Z)`).exec(text)?.[1];
  const cdat = time("cdat");
  const mdat = time("mdat");
  return cdat || mdat ? `${cdat ?? "?"}/${mdat ?? "?"}` : undefined;
}

/** The account an agy log says the process signed in as (hashed), undefined when it does not say. */
export function parseLoginAccount(log: string): string | undefined {
  const email = /applyAuthResult: email=([^,\s]+)/.exec(log)?.[1];
  return email ? accountHash(email) : undefined;
}

export function accountHash(email: string): string {
  return createHash("sha256").update(email.trim().toLowerCase()).digest("hex").slice(0, 16);
}

/** What the watcher needs to know of a live process. */
export type LoginProcess = { readonly child: { readonly pid?: number | undefined }; readonly home: string; readonly startedAt: number; readonly alive: boolean };

/** How the agy that is signed in now is asked (`probe`): its executable and the environment it runs in. */
export type LoginLaunch = { cli: string; env: NodeJS.ProcessEnv };

/** The side effects, injected in tests. */
export type LoginDeps = {
  /** Watch for a sign-in's write; undefined where nothing can be watched (that platform: no detection). */
  watch(onEvent: () => void): { close(): void } | undefined;
  /** The sign-in's stamp now (`parseKeychainStamp`), undefined when it cannot be read. */
  stamp(): Promise<string | undefined>;
  /** The account signed in now (hashed), undefined when it cannot be told. */
  probe(launch: LoginLaunch): Promise<string | undefined>;
  /** The account a process signed in as at its start (hashed), undefined when its log does not tell (yet). */
  account(process: LoginProcess): string | undefined;
  debounceMs: number;
};

const KEYCHAIN_SERVICE = "gemini";
const KEYCHAIN_ACCOUNT = "antigravity-unified";
const PROBE_TIMEOUT_MS = 20_000;
const LOG_HEAD_BYTES = 256 * 1024;

/** The real side effects: macOS only (elsewhere `watch` gives nothing, so nothing is ever retired). */
export function systemLoginDeps(): LoginDeps {
  return {
    debounceMs: 1_000,
    watch(onEvent) {
      if (process.platform !== "darwin") return undefined;
      // The folder, not the file: a database replaced by rename would leave a file watch on the old one.
      const dir = path.join(os.homedir(), "Library", "Keychains");
      try {
        const watcher = fs.watch(dir, { persistent: false }, (_event, name) => {
          if (!name || String(name).startsWith("login.keychain")) onEvent();
        });
        watcher.on("error", () => watcher.close());
        return watcher;
      } catch {
        return undefined;
      }
    },
    stamp() {
      return new Promise((resolve) => {
        // Attributes only: no `-g`/`-w`, so the secret is never printed.
        execFile("/usr/bin/security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT], { timeout: 5_000, windowsHide: true }, (error, stdout) => {
          resolve(error ? undefined : parseKeychainStamp(String(stdout)));
        });
      });
    },
    probe({ cli, env }) {
      const file = path.join(os.tmpdir(), `clauderipple-agy-login-${randomUUID()}.log`);
      return new Promise((resolve) => {
        execFile(cli, ["--log-file", file, "usage", "--output-format", "json"], { timeout: PROBE_TIMEOUT_MS, cwd: os.tmpdir(), env, windowsHide: true, maxBuffer: 1024 * 1024 }, () => {
          let account: string | undefined;
          try { account = parseLoginAccount(fs.readFileSync(file, "utf8")); } catch { /* no log: unknown */ }
          fs.rm(file, { force: true }, () => {});
          resolve(account);
        });
      });
    },
    account({ child, home, startedAt }) {
      if (!child.pid) return undefined;
      const dir = path.join(home, ".gemini", "antigravity-cli", "log");
      try {
        const suffix = `-${child.pid}.log`;
        for (const name of fs.readdirSync(dir)) {
          if (!name.startsWith("acp-server-") || !name.endsWith(suffix)) continue;
          const file = path.join(dir, name);
          // A recycled pid's older log is not this process's.
          const stat = fs.statSync(file);
          if ((stat.birthtimeMs || stat.mtimeMs) < startedAt - 2_000) continue;
          const fd = fs.openSync(file, "r");
          try {
            const buffer = Buffer.alloc(Math.min(stat.size, LOG_HEAD_BYTES));
            const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
            const account = parseLoginAccount(buffer.subarray(0, read).toString("utf8"));
            if (account) return account;
          } finally {
            fs.closeSync(fd);
          }
        }
      } catch { /* no log folder: unknown */ }
      return undefined;
    },
  };
}

/**
 * Tells which live agy processes run on an account agy is no longer signed in to. Armed by the pool
 * while it holds a process; `onChanged` is called once a sign-in change is known, so the pool can retire
 * the idle ones at once.
 */
export class AgyLogin {
  private readonly deps: LoginDeps;
  private watcher: { close(): void } | undefined;
  private timer: NodeJS.Timeout | undefined;
  private launch: LoginLaunch | undefined;
  private onChanged: (() => void) | undefined;
  /** The stamp last read; a different one asks for the account now. */
  private stamp: string | undefined;
  /** The account signed in now, as last probed (hashed). */
  private current: string | undefined;
  /**
   * Set while a changed stamp waits for its probe (and the one extra round `check` may run): a turn waits
   * for it (`whenChecked`) before it is handed a warm process, so it learns of a confirmed account switch
   * but a token refresh never costs a process. Nothing is retired on a pending check alone.
   */
  private pending: PromiseWithResolvers<void> | undefined;
  private busy = false;
  private again = false;
  /** Each process's account, once its log told it. */
  private readonly accounts = new WeakMap<LoginProcess, string>();
  /** The last check, for tests. */
  settled: Promise<void> = Promise.resolve();

  constructor(deps: LoginDeps = systemLoginDeps()) {
    this.deps = deps;
  }

  /** Watch while the pool holds a process. The first arm reads the stamp the processes started under. */
  arm(launch: LoginLaunch, onChanged: () => void): void {
    this.launch = launch;
    this.onChanged = onChanged;
    if (this.watcher) return;
    this.watcher = this.deps.watch(() => this.event());
    if (!this.watcher) return;
    this.settled = this.deps.stamp().then((stamp) => { if (this.watcher && stamp && this.stamp === undefined) this.stamp = stamp; }, () => {});
  }

  /** The pool is empty: nothing to retire, so nothing is watched. What was known is forgotten. */
  disarm(): void {
    this.watcher?.close();
    this.watcher = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.stamp = undefined;
    this.current = undefined;
    this.endPending();
  }

  get armed(): boolean {
    return this.watcher !== undefined;
  }

  private endPending(): void {
    const pending = this.pending;
    this.pending = undefined;
    pending?.resolve();
  }

  /**
   * Resolves at once when no changed stamp waits for its probe; else when the check has settled (its
   * verdict is then what `stale` answers from), at the latest after `maxMs`. A timeout is not an error:
   * the turn goes on and nothing is retired for it.
   */
  whenChecked(maxMs: number): Promise<void> {
    const pending = this.pending;
    if (!pending || !this.watcher) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, maxMs);
      timer.unref?.();
      void pending.promise.then(() => { clearTimeout(timer); resolve(); });
    });
  }

  private event(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = undefined; this.settled = this.check(); }, this.deps.debounceMs);
    this.timer.unref?.();
  }

  /** One read of the stamp; a changed one asks agy which account is signed in now. */
  private async check(): Promise<void> {
    if (this.busy) { this.again = true; return; }
    this.busy = true;
    /** The one extra round a stamp that moved under the probe may cost (the probe's own refresh moves it too). */
    let extra = false;
    try {
      do {
        this.again = false;
        const stamp = await this.deps.stamp().catch(() => undefined);
        if (!this.watcher || !stamp || stamp === this.stamp) continue;
        const previous = this.stamp;
        this.stamp = stamp;
        if (previous === undefined || !this.launch) continue;
        this.pending ??= Promise.withResolvers<void>();
        const account = await this.deps.probe(this.launch).catch(() => undefined);
        // Its own run may have refreshed the token: that write is not another change.
        const after = await this.deps.stamp().catch(() => undefined);
        if (!this.watcher) continue;
        if (!account) {
          // The account now cannot be told after a stamp change: nothing is known of it (no process is
          // retired on an answer that may be the old account's), and the change stays unchecked so the
          // next keychain event asks again.
          this.current = undefined;
          this.stamp = previous;
          continue;
        }
        if (after && after !== stamp) {
          // The stamp moved while the probe ran, perhaps a sign-in after the probe read its account: its
          // answer may be the old account's, so it is not published, and the moved stamp is not adopted as
          // checked. Asked once more now; past that round the next keychain event asks (the write that
          // moved it is one), so a sign-in is never taken for checked on an older answer.
          if (!extra) {
            extra = true;
            this.again = true;
          }
          continue;
        }
        if (after) this.stamp = after;
        const changed = this.current !== account;
        this.current = account;
        if (changed) this.onChanged?.();
      } while (this.again);
    } finally {
      this.busy = false;
      this.endPending();
    }
  }

  private accountOf(process: LoginProcess): string | undefined {
    let account = this.accounts.get(process);
    if (account) return account;
    account = this.deps.account(process);
    if (account) this.accounts.set(process, account);
    return account;
  }

  /**
   * Why `process` no longer runs on the account agy is signed in to, else undefined. Only a confirmed
   * verdict counts: a change not yet told apart from a token refresh retires nothing (a turn waits for it
   * instead, `whenChecked`).
   */
  stale(process: LoginProcess): string | undefined {
    if (!this.watcher || !process.alive) return undefined;
    if (!this.current) return undefined;
    const account = this.accountOf(process);
    return account && account !== this.current ? "agy is now signed in to another account" : undefined;
  }
}
