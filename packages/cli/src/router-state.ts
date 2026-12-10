// Which installation is answering on an admin port, and which process it is.
//
// A port and a version string are not identity: two installations on one account can be configured
// for the same admin port, and any HTTP server answering `/api/status` with a version would look
// like "our router". The router reports the installation id and pid it captured when it started;
// a response counts as this installation's only when that id matches the id in our home *and* the
// pid is the very process the supervisor would act on. A direct router of the same home holding
// the port therefore does not authorize touching the supervised job (B01/D6, 2026-10-25).
//
// A router from before the id existed (0.12.14 and earlier) reports neither. It is accepted as
// this installation's only with the two pieces of evidence it can give: `home` is this home, and
// the process listening on this home's admin port is exactly the pid the supervisor would act on.
// Without both, the answer stays "other", so the upgrade path cannot be used to touch a stranger.
// Nothing here signals a process.

import { execFileSync } from "node:child_process";
import path from "node:path";
import { ConfigStore, homeDir } from "../../router/src/config.ts";
import { adminPort } from "../../router/src/admin.ts";
import { ensureInstallationId, readInstallationId } from "../../router/src/installation-id.ts";
import { AGY_TURN_ENV } from "../../router/src/restart-wait.ts";
import { sameHome } from "./ownership.ts";
import { runtime } from "./runtime.ts";

/**
 * "absent": nothing answers; "other": something answers but is not provably this installation's;
 * "unsupervised": this installation's own router (its installation id matches) answers, but it is
 * not the process the caller would act on — it runs outside the supervisor, or `expectedPid` is
 * null because the supervisor has no process. Only the id proves it, so it may be asked to drain
 * (with the id header) and replaced, but never signalled.
 */
export type RouterIdentity = "ours" | "other" | "absent" | "unsupervised";

/** One status read. Injected in tests so no server or child process is needed. */
export type StatusProbe = (url: string, timeoutMs: number) => Record<string, unknown> | null;

/** The pids listening on a local TCP port; null when that cannot be determined, [] when none do. */
export type ListenPids = (port: number) => number[] | null;

/** The identity of whatever answered, plus the pid it claimed. */
export type RouterProbe = { state: RouterIdentity; pid: number | null };

/** How long "absent" is waited out. Injected in tests so no test sleeps through a budget. */
export type IdentityWait = { budgetMs?: number; pollMs?: number; now?: () => number; sleep?: (ms: number) => void };

/** This installation's admin API, from its own config. */
export function adminUrl(home: string = homeDir()): string {
  const cfg = new ConfigStore(path.join(home, "config.json")).get();
  return `http://127.0.0.1:${adminPort(cfg)}`;
}

function quiet(command: string, args: string[]): string | null {
  try {
    // On 2026-10-29, PowerShell took over 5 s to start at full CPU, and null made restart reject its own router.
    return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000, windowsHide: true });
  } catch {
    return null;
  }
}

/**
 * The processes listening on `port`, with the tool each platform has. Only a read: no signal, no
 * connection. An unreadable answer is null, never "nothing listens" — the two differ for ownership.
 */
export const listenPids: ListenPids = (port) => {
  const found = new Set<number>();
  const collect = (text: string | null, pattern: RegExp): boolean => {
    if (text === null) return false;
    for (const match of text.matchAll(pattern)) {
      const pid = Number(match[1]);
      if (Number.isSafeInteger(pid) && pid > 0) found.add(pid);
    }
    return true;
  };
  if (process.platform === "win32") {
    const out = quiet("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction Stop | Select-Object -ExpandProperty OwningProcess) -join "\`n"`]);
    return collect(out, /(\d+)/g) ? [...found] : null;
  }
  if (process.platform === "linux") {
    // `ss` is iproute2; a container without it falls back to lsof, and without either the answer
    // is unknown rather than "nothing listens".
    if (collect(quiet("ss", ["-ltnp", `sport = :${port}`]), /pid=(\d+)/g)) return [...found];
    return collect(quiet("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]), /^(\d+)$/gm) ? [...found] : null;
  }
  return collect(quiet("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]), /^(\d+)$/gm) ? [...found] : null;
};

/**
 * The real probe runs in a child process, so a hung admin API cannot hold the CLI: it prints the
 * parsed status and exits, and anything else (refusal, timeout, non-JSON) reads as no answer.
 */
export function probeStatus(url: string, timeoutMs: number): Record<string, unknown> | null {
  try {
    const rt = runtime();
    const script = `fetch(${JSON.stringify(url)}, {signal: AbortSignal.timeout(${timeoutMs})}).then(async r => { if (!r.ok) process.exit(1); const s = await r.json(); process.stdout.write(JSON.stringify(s)); }).catch(() => process.exit(1));`;
    const out = execFileSync(rt.node, ["-e", script], { env: { ...process.env, ...rt.env }, stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: timeoutMs + 1_000 }).toString();
    const parsed = JSON.parse(out) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * This installation's id if it has one, creating it on first use: an upgrade that did not re-run
 * `install` still gets an id, and a router of the new version reports it on the next request.
 */
function ownInstallationId(home: string): string | null {
  const existing = readInstallationId(home);
  if (existing) return existing;
  try {
    return ensureInstallationId(home);
  } catch {
    return null;
  }
}

/**
 * Identifies the responder. `expectedPid` is the process the caller would act on (the supervisor's
 * job/unit pid, or the router under the registered task); when given, a responder with any other
 * pid is not `"ours"`: with a matching installation id it is `"unsupervised"` (this installation's,
 * outside the supervisor), otherwise `"other"`. Pass `null` when the caller has no such process: a
 * responder then cannot authorize signalling or removing anything, but a matching id still marks it
 * `"unsupervised"` so the caller can say so and ask it to drain.
 *
 * A status from before the id existed is `"ours"` only when it reports this home and the listener
 * on this home's admin port is exactly `expectedPid`. Otherwise `"other"`.
 */
export function probeRouter(home: string = homeDir(), opts: { probe?: StatusProbe; timeoutMs?: number; expectedPid?: number | null; listenPids?: ListenPids } = {}): RouterProbe {
  const status = (opts.probe ?? probeStatus)(`${adminUrl(home)}/api/status`, opts.timeoutMs ?? 3_000);
  if (status === null) return { state: "absent", pid: null };
  const pid = Number(status.pid);
  const answeredPid = Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  // An upgrade that has not re-run `install` still gets an id here, so a router of the new
  // version can report it on its next request.
  const expected = ownInstallationId(home);
  // The key absent, not null: a router that reports null is the current version and has no identity.
  if (!("installId" in status)) {
    if (typeof status.home !== "string" || !sameHome(status.home, home)) return { state: "other", pid: answeredPid };
    if (opts.expectedPid === undefined || opts.expectedPid === null) return { state: "other", pid: answeredPid };
    const port = Number(new URL(adminUrl(home)).port);
    const listeners = (opts.listenPids ?? listenPids)(port);
    if (listeners === null || !listeners.includes(opts.expectedPid)) return { state: "other", pid: answeredPid };
    return { state: "ours", pid: opts.expectedPid };
  }
  // No id of our own, no instance pid, or another id: nothing can be proven, so never "ours".
  if (!expected) return { state: "other", pid: answeredPid };
  if (typeof status.installId !== "string" || status.installId !== expected) return { state: "other", pid: answeredPid };
  if (answeredPid === null) return { state: "other", pid: null };
  // The id is this installation's, so this is not a stranger: a different pid (or none expected) only
  // means the supervisor is not what runs it (reported 2026-11-17, Windows: a router left running
  // after its task's launcher was gone read as "another installation").
  if (opts.expectedPid !== undefined && opts.expectedPid !== answeredPid) return { state: "unsupervised", pid: answeredPid };
  return { state: "ours", pid: answeredPid };
}

/** Convenience for callers that only need the state. */
export function routerIdentity(home: string = homeDir(), opts: { probe?: StatusProbe; timeoutMs?: number; expectedPid?: number | null; listenPids?: ListenPids } = {}): RouterIdentity {
  return probeRouter(home, opts).state;
}

/** What every supervisor's restart takes. */
export type RestartOptions = {
  waitMs?: number;
  onProgress?: (msg: string) => void;
  identityWait?: IdentityWait;
};

/**
 * What the router says of its Antigravity agent turns (`GET /api/restart`, ARCHITECTURE §4d-iii
 * "Restarts"): how many run, which process answers (null when it does not say), and the turns as
 * one phrase.
 */
export type RestartState = {
  agyTurns: number; pid: number | null; turns: string;
  /**
   * This restart runs inside an agy turn (`AGY_TURN_ENV`) that is still running: the router left it out
   * of `agyTurns`, and the restart will cut it.
   */
  self?: true;
  /**
   * A router from before `GET /api/restart` (0.12.75 and earlier): `agyTurns` is every model call it is
   * serving (`legacyRestartState`), which holds each of its agy turns and may hold others.
   */
  legacy?: true;
};

/**
 * One look at the router's turns: the state; "unsupported" when the router reports neither its turns
 * (`GET /api/restart`) nor the model calls in progress that hold them (`legacyRestartState`);
 * "legacy-unknown" when a router from before `GET /api/restart` was asked its model calls in progress
 * and did not answer (an older router's `/api/status` can take longer than the look's deadline);
 * "foreign" when what holds the admin port answers `/api/status` as something that is not a ClaudeRipple
 * router (404, not JSON, or JSON without a router's fields); null when the look failed (no answer, a
 * timeout, an error status).
 */
export type RestartLook = RestartState | "unsupported" | "legacy-unknown" | "foreign" | null;

/**
 * One read of the restart endpoint, in a child process like probeStatus; "missing" when the router has
 * no such endpoint (404, or a 200 that is not JSON). Injected in tests.
 */
export type RestartProbe = (url: string, timeoutMs: number) => Record<string, unknown> | "missing" | null;

/** Exit code of the probe child for a router without the endpoint. */
const MISSING_EXIT = 3;

export const probeRestart: RestartProbe = (url, timeoutMs) => {
  try {
    const rt = runtime();
    // A router from before the endpoint answers 404, or 200 with its dashboard page (0.12.75 serves the
    // dashboard for any unknown GET): neither is a failed look, and neither reports turns.
    const script = `fetch(${JSON.stringify(url)}, {signal: AbortSignal.timeout(${timeoutMs})}).then(async r => { if (r.status === 404) process.exit(${MISSING_EXIT}); if (!r.ok) process.exit(1); const text = await r.text(); let s; try { s = JSON.parse(text); } catch { process.exit(${MISSING_EXIT}); } process.stdout.write(JSON.stringify(s)); }).catch(() => process.exit(1));`;
    const out = execFileSync(rt.node, ["-e", script], { env: { ...process.env, ...rt.env }, stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: timeoutMs + 1_000 }).toString();
    const parsed = JSON.parse(out) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : "missing";
  } catch (error) {
    return (error as { status?: unknown }).status === MISSING_EXIT ? "missing" : null;
  }
};

/**
 * Whether a parsed `/api/status` is a ClaudeRipple router's: it reports its installation id (0.12.15 and
 * later; `probeRouter` reads the same key) or its home (older), or the stats and providers every router
 * reports. Any other JSON object is some other service's.
 */
export function isRouterStatus(status: Record<string, unknown>): boolean {
  const object = (v: unknown): boolean => v !== null && typeof v === "object" && !Array.isArray(v);
  return "installId" in status || typeof status.home === "string" || (object(status.stats) && object(status.providers));
}

/** Exit code of the foreign probe's child for an answer that is not a router's. */
const FOREIGN_EXIT = 5;

/**
 * Whether what answers at `url` (`/api/status`) is plainly not a ClaudeRipple router: a 404, a 200 that is
 * not JSON, or JSON that is not a router's status. A refusal, a timeout, an error status or any other
 * failure is false: a router that is slow or busy is still a router. In a child process like probeStatus.
 * Injected in tests.
 */
export type ForeignProbe = (url: string, timeoutMs: number) => boolean;

export const probeForeign: ForeignProbe = (url, timeoutMs) => {
  try {
    const rt = runtime();
    // The router's own identity check, repeated in the child: a status without any of these is not one.
    const script = `fetch(${JSON.stringify(url)}, {signal: AbortSignal.timeout(${timeoutMs})}).then(async r => { if (r.status === 404) process.exit(${FOREIGN_EXIT}); if (!r.ok) process.exit(1); const text = await r.text(); let s; try { s = JSON.parse(text); } catch { process.exit(${FOREIGN_EXIT}); } const o = (v) => v !== null && typeof v === "object" && !Array.isArray(v); if (!o(s) || !("installId" in s || typeof s.home === "string" || (o(s.stats) && o(s.providers)))) process.exit(${FOREIGN_EXIT}); process.exit(0); }).catch(() => process.exit(1));`;
    execFileSync(rt.node, ["-e", script], { env: { ...process.env, ...rt.env }, stdio: "ignore", windowsHide: true, timeout: timeoutMs + 1_000 });
    return false;
  } catch (error) {
    return (error as { status?: unknown }).status === FOREIGN_EXIT;
  }
};

/** Exit code of the connect probe's child for a refused connection. */
const REFUSED_EXIT = 4;

/**
 * Whether anything still takes connections at `url`: false only when the connection is refused (nothing
 * listens on the port). A timeout, an error status or any other failure is true: a router whose admin
 * API is slow or hung is still running, and so may still be serving a turn. In a child process like
 * probeStatus.
 */
export function probeListening(url: string, timeoutMs: number): boolean {
  try {
    const rt = runtime();
    const script = `const refused = (e) => [e?.cause, ...(e?.cause?.errors ?? [])].some((c) => c?.code === "ECONNREFUSED"); fetch(${JSON.stringify(url)}, {signal: AbortSignal.timeout(${timeoutMs})}).then(() => process.exit(0), (e) => process.exit(refused(e) ? ${REFUSED_EXIT} : 0));`;
    execFileSync(rt.node, ["-e", script], { env: { ...process.env, ...rt.env }, stdio: "ignore", windowsHide: true, timeout: timeoutMs + 1_000 });
    return true;
  } catch (error) {
    return (error as { status?: unknown }).status !== REFUSED_EXIT;
  }
}

/**
 * `exclude`: the agy turn this restart runs in, when agy runs it (`AGY_TURN_ENV`, set by the router on
 * every agy process): the router leaves that turn out, since the restart cuts it.
 */
export function readRestartState(home: string = homeDir(), probe: RestartProbe = probeRestart, exclude: string | undefined = process.env[AGY_TURN_ENV] || undefined, status: StatusProbe = probeStatus, foreign: ForeignProbe = probeForeign): RestartLook {
  const state = probe(`${adminUrl(home)}/api/restart${exclude ? `?exclude=${encodeURIComponent(exclude)}` : ""}`, 3_000);
  if (!state) return null;
  // A 200 that is not the router's report of its turns: a router from before the endpoint, asked what
  // it can say instead.
  if (state === "missing" || typeof state.agyTurns !== "number") return legacyRestartState(home, status, foreign);
  const pid = Number(state.pid);
  const base = { pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null, turns: typeof state.turns === "string" ? state.turns : "" };
  return { agyTurns: state.agyTurns, ...base, ...(typeof state.excluded === "number" && state.excluded > 0 ? { self: true as const } : {}) };
}

/**
 * What a router from before `GET /api/restart` (0.12.75 and earlier) says that a restart can wait on:
 * its `/api/status` `stats.messagesInFlight`, the `/v1/messages` calls its proxy is serving. An agy turn
 * is one such call from its start to its end, and OpenAI ingress refuses the Antigravity agent, so the
 * count holds every agy turn: waiting for it to reach 0 never cuts one, though it also waits for other
 * models' calls. A positive count is waited for whatever providers the status lists: a provider removed
 * in the dashboard leaves the agy turn it was serving running. Without the count, a status listing no
 * Antigravity agent provider (`antigravity-cli`, or the retired `agy acp` route) is 0: the count
 * (2026-09-11) is older than the agent (2026-12-07), so such a router never ran an agy turn; one that
 * lists one is "unsupported". "legacy-unknown" when the status did not answer (a timeout, a failure).
 */
export function legacyRestartState(home: string = homeDir(), probe: StatusProbe = probeStatus, foreign: ForeignProbe = probeForeign): RestartLook {
  const url = `${adminUrl(home)}/api/status`;
  const status = probe(url, 3_000);
  // Another service on the port answers `/api/restart` with a 404 as an older router does, so the status
  // says which this is: a router's status always carries its fields, and a 404 or a page never does.
  if (!status) return foreign(url, 3_000) ? "foreign" : "legacy-unknown";
  if (!isRouterStatus(status)) return "foreign";
  const pidNumber = Number(status.pid);
  const pid = Number.isSafeInteger(pidNumber) && pidNumber > 0 ? pidNumber : null;
  const inFlight = (status.stats as { messagesInFlight?: unknown } | undefined)?.messagesInFlight;
  if (typeof inFlight === "number" && Number.isFinite(inFlight)) return { agyTurns: Math.max(0, inFlight), pid, turns: "", legacy: true };
  const providers = status.providers !== null && typeof status.providers === "object" ? Object.values(status.providers as Record<string, unknown>) : undefined;
  const agy = providers === undefined || providers.some((p) => {
    const provider = p as { type?: unknown; url?: unknown } | null;
    return provider?.type === "antigravity-cli" || provider?.url === "agy acp";
  });
  return agy ? "unsupported" : { agyTurns: 0, pid, turns: "", legacy: true };
}

/** The longest `clauderipple restart` waits for Antigravity agent turns before it restarts anyway. */
export const AGY_WAIT_MS = 30 * 60_000;
/** Failed looks in a row after which the wait stops looking (a router that is down, or hung). */
export const AGY_LOOK_FAILURES = 3;

/**
 * How a wait for Antigravity agent turns ended. "clear": none runs; "cap": AGY_WAIT_MS passed with
 * turns still running; "replaced": the router that had them is no longer the one answering (another
 * restart replaced it meanwhile); "unsupported": a router that reports neither its turns nor the model
 * calls that hold them, so a restart could cut a live turn (the caller does not restart; `--force`
 * does); "foreign": something that is not a ClaudeRipple router holds the admin port (nothing to wait on,
 * and a restart would not free the port); "down": the looks kept failing and nothing answers the router's status either; "unreadable":
 * the looks kept failing while the router still answers, so a restart could cut a live turn.
 */
export type AgyWaitEnd = "clear" | "cap" | "replaced" | "unsupported" | "down" | "unreadable" | "foreign";

export type AgyWaitOptions = {
  onProgress?: (msg: string) => void;
  waitMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => void;
  /**
   * Whether the router still takes connections (`probeListening`: false only when the connection is
   * refused; a timeout is true), asked once the looks have failed AGY_LOOK_FAILURES times in a row.
   */
  answers?: () => boolean;
};

/**
 * Before a restart asks the router to drain: while the router reports Antigravity agent turns in
 * progress, wait (up to AGY_WAIT_MS), saying how many every few seconds. The router itself drains at
 * once on any shutdown request, because installers stop it on a deadline of their own; this wait is
 * the restart command's alone, and it holds no service lock, so a `restart --force` (or any other
 * service operation) runs meanwhile. A turn that starts after the last look is cut by the drain.
 *
 * A failed look is not "no turn": it is looked at again, and after AGY_LOOK_FAILURES in a row the
 * wait ends "down" when the router refuses connections (nothing listens; the restart then brings it
 * back) and "unreadable" otherwise (the caller does not restart; `--force` does).
 *
 * A router from before `GET /api/restart` (once a look has shown one, or "legacy-unknown") whose model
 * calls in progress cannot be read is not "none" either: an older router's `/api/status` can take longer
 * than a look's deadline while it serves a turn. It is looked at again until AGY_WAIT_MS, ending "down"
 * only when it refuses connections, and "unreadable" if it is still unknown at the cap.
 */
export function waitForAgyTurns(readState: () => RestartLook, opts: AgyWaitOptions = {}): AgyWaitEnd {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
  const waitMs = opts.waitMs ?? AGY_WAIT_MS;
  const pollMs = opts.pollMs ?? 2_000;
  const minutes = Math.round(waitMs / 60_000);
  const t0 = now();
  let lastTick = -1;
  let firstPid: number | null | undefined;
  let failures = 0;
  let seen = 0;
  let toldSelf = false;
  let toldLegacy = false;
  /** The router answering is one from before `GET /api/restart`: a failed look at it is "legacy-unknown". */
  let legacy = false;
  let next: RestartLook | undefined;
  for (;;) {
    const state = next !== undefined ? next : readState();
    next = undefined;
    if (state === "unsupported") {
      // The previous behaviour, restarting at once, cut whatever agy turn ran (the drain gives it 90 s).
      opts.onProgress?.("the running router (an older version) cannot report its Antigravity agent turns; not restarting, so as not to cut one. Run `clauderipple restart --force` when no Antigravity agent turn is running");
      return "unsupported";
    }
    if (state === "foreign") {
      opts.onProgress?.("the admin port is held by something that is not the ClaudeRipple router (its /api/status is not a router's); not restarting. Free the port or change `admin.port` in config.json, then run `clauderipple start`");
      return "foreign";
    }
    if (state === "legacy-unknown" || (state === null && legacy)) {
      // Round-2 review, 2026-12-10: these looks counted as failures, and the router's status timing out
      // as well then read as "down" and restarted it into the turns it was serving.
      legacy = true;
      if (++failures % AGY_LOOK_FAILURES === 0 && !(opts.answers?.() ?? true)) {
        opts.onProgress?.("the router does not answer; restarting");
        return "down";
      }
      const elapsed = now() - t0;
      if (elapsed >= waitMs) {
        // The router may have exited since the last look that was asked: refused now is down, not unreadable.
        if (!(opts.answers?.() ?? true)) {
          opts.onProgress?.("the router does not answer; restarting");
          return "down";
        }
        opts.onProgress?.(`could not read the running router's (an older version) model calls in progress for ${minutes} min${seen ? ` (${seen} were in progress)` : ""}; not restarting, so as not to cut an Antigravity agent turn. \`clauderipple restart --force\` restarts anyway`);
        return "unreadable";
      }
      const s = Math.floor(elapsed / 1000);
      if (lastTick < 0 || s - lastTick >= 5) {
        lastTick = s;
        opts.onProgress?.(`could not read the running router's (an older version) model calls in progress; looking again… ${s}s (up to ${minutes} min; \`clauderipple restart --force\` restarts now)`);
      }
      sleep(Math.min(pollMs, waitMs - elapsed));
      continue;
    }
    if (state === null) {
      if (++failures >= AGY_LOOK_FAILURES) {
        if (!(opts.answers?.() ?? true)) {
          opts.onProgress?.("the router does not answer; restarting");
          return "down";
        }
        // It answers now: a router that was just relaunched (another restart) has only now come up.
        const again = readState();
        if (again !== null) {
          next = again;
          continue;
        }
        opts.onProgress?.(`could not read the router's Antigravity agent turns ${failures + 1} times in a row${seen ? ` (${seen} were running)` : ""}; not restarting, so as not to cut them. \`clauderipple restart --force\` restarts anyway`);
        return "unreadable";
      }
      sleep(pollMs);
      continue;
    }
    failures = 0;
    if (state.legacy) legacy = true;
    const turns = state.agyTurns;
    if (state.self && !toldSelf) {
      toldSelf = true;
      opts.onProgress?.(`this restart runs inside an Antigravity agent turn: it does not wait for that turn, which the restart cuts${turns > 0 ? "; it waits for the others" : ""}`);
    }
    if (firstPid === undefined) firstPid = state.pid;
    if (firstPid && state.pid && state.pid !== firstPid) {
      opts.onProgress?.("the router was replaced meanwhile (another restart); not restarting it again");
      return "replaced";
    }
    if (turns <= 0) return "clear";
    seen = turns;
    if (state.legacy && !toldLegacy) {
      toldLegacy = true;
      opts.onProgress?.("the running router (an older version) does not report its Antigravity agent turns on their own; waiting for every model call it is serving instead");
    }
    const elapsed = now() - t0;
    if (elapsed >= waitMs) {
      opts.onProgress?.(state.legacy
        ? `${turns} model call(s) still in progress after ${minutes} min; restarting now, which cuts any Antigravity agent turn among them`
        : `${turns} Antigravity agent turn(s) still running after ${minutes} min; restarting now, which cuts them`);
      return "cap";
    }
    const s = Math.floor(elapsed / 1000);
    if (lastTick < 0 || s - lastTick >= 5) {
      lastTick = s;
      opts.onProgress?.(state.legacy
        ? `waiting for ${turns} model call(s) in progress to finish before restarting… ${s}s (up to ${minutes} min; \`clauderipple restart --force\` restarts now)`
        : `waiting for ${turns} Antigravity agent turn(s) to finish before restarting… ${s}s (up to ${minutes} min${state?.turns ? `: ${state.turns}` : ""}; \`clauderipple restart --force\` restarts now)`);
    }
    sleep(Math.min(pollMs, waitMs - elapsed));
  }
}

/** How long a just-started process is given to answer before its "absent" stands. */
const IDENTITY_BUDGET_MS = 15_000;

/**
 * The identity of a process the supervisor has just (re)started, waited for.
 *
 * A relaunched router needs a moment before it opens its admin port, and a probe in that gap sees
 * "absent". One probe there made `clauderipple restart` report a healthy restart as "! not
 * restarted: the running instance could not be verified as this installation's" (2026-10-26 10:29:
 * pid 31308 drained, launchd started 37683, which later answered with this installation's id). So
 * "absent" is retried until the budget ends, while "ours" and "other" answer at once. `reread` is
 * asked between rounds because a supervisor can start the process again: the pid running then is
 * the pid judged, and it is the one returned. Waiting never turns an answer into "ours" — when
 * nothing answers within the budget the "absent" stands and the caller still refuses.
 */
export function awaitIdentity(
  identity: (expectedPid: number | null) => RouterIdentity,
  pid: number | null,
  reread: () => number | null = () => pid,
  wait: IdentityWait = {},
): RouterProbe {
  const now = wait.now ?? Date.now;
  const sleep = wait.sleep ?? ((ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
  const deadline = now() + (wait.budgetMs ?? IDENTITY_BUDGET_MS);
  let current = pid;
  let state = identity(current);
  while (state === "absent" && now() < deadline) {
    sleep(wait.pollMs ?? 250);
    const next = reread();
    if (next !== null) current = next;
    state = identity(current);
  }
  return { state, pid: current };
}
