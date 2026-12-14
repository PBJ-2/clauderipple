// Telling the phone host that this computer is about to sleep. While Claude works the host keeps a
// dead-man watch at the relay, and the relay pushes "PC disconnected" when the host goes silent. A
// closed lid is a sleep the person chose, but an asleep host cannot take its own watch away: 8 of
// 25 false pushes in five days (2026-12-03..07) were lids closed while the watch was armed. The OS
// says when it is going to sleep only to apps like this one, so the tray passes it on to the host's
// local control (`POST /local/sleeping`), which sends `unwatch` while the network still works.
//
// Electron's `suspend` is a real sleep only: a Mac kept awake with its lid closed (an external
// display, a sleep hold) never sends it, and keeps its alerts. Best effort: no host, no answer or a
// refused secret changes nothing, and the sleep is never held up for it.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_PORT = 8797;
/** The OS does not wait for us; a host that has not answered by then was not going to in time. */
const TIMEOUT_MS = 1_500;

export type SleepDeps = {
  /** The host's state folder (RIPPLE_REMOTE_HOME, else ~/.clauderipple/remote — remote/src/config.ts). */
  dir?: string;
  read?: (file: string) => string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
};

export function remoteHome(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  return env.RIPPLE_REMOTE_HOME ?? path.join(home, ".clauderipple", "remote");
}

/** True when the host answered that it took the watch away. Never throws. */
export async function tellHostSleeping(deps: SleepDeps = {}): Promise<boolean> {
  const read = deps.read ?? ((file: string) => fs.readFileSync(file, "utf8"));
  try {
    const dir = deps.dir ?? remoteHome();
    const secret = read(path.join(dir, "local.secret")).trim();
    if (!secret) return false;
    let port = DEFAULT_PORT;
    try {
      const stored = JSON.parse(read(path.join(dir, "host.json"))) as { port?: unknown };
      if (typeof stored.port === "number" && Number.isInteger(stored.port) && stored.port > 0) port = stored.port;
    } catch { /* the host's own default */ }
    const response = await (deps.fetch ?? fetch)(`http://127.0.0.1:${port}/local/sleeping`, {
      method: "POST", headers: { "x-ripple-local": secret }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) { await response.body?.cancel(); return false; }
    const body = await response.json() as { unwatched?: unknown };
    return body.unwatched === true;
  } catch {
    return false;
  }
}

/** Pass every OS sleep on to the host. `monitor` is Electron's powerMonitor (ready app only). */
export function watchSleep(monitor: { on(event: "suspend", listener: () => void): unknown }, tell: () => Promise<boolean> = tellHostSleeping): void {
  monitor.on("suspend", () => { void tell(); });
}
