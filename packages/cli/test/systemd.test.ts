import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { renderUnit, unitName, unitPath, unitOwnership, installAgent, startAgent, restartAgent, stopAgent, removeAgent, agentState } from "../src/systemd.ts";
import { desktopClaudeCodeDirs, latestDesktopClaude } from "../src/claude-auth.ts";
import { configLibraryDir } from "../src/picker.ts";
import { probeForeign, probeListening, probeRestart, readRestartState, waitForAgyTurns } from "../src/router-state.ts";
import { restartRouter } from "../src/supervisor.ts";

const cli = path.resolve(import.meta.dirname, "../src/index.ts");
// A parent can spoof process.platform for cross-platform tests, but execFile starts a native
// child: on macOS that would run the real launchd installer against the user's live agent.
const notLinux = os.type() !== "Linux";
const onWindows = process.platform === "win32";

/** Runs `fn` with XDG_CONFIG_HOME in a scratch dir and a fake `systemctl` first on PATH, then puts everything back. */
async function withFakeSystemd(script: string, fn: (ctx: { root: string; calls: () => string[][] }) => Promise<void> | void): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cr-systemd-"));
  const keys = ["XDG_CONFIG_HOME", "CLAUDERIPPLE_SYSTEMD_UNIT", "PATH", "CR_TEST_CALLS", "CR_TEST_STATE"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "systemctl"), `#!${process.execPath}\n${script}`, { mode: 0o755 });
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  process.env.CR_TEST_CALLS = path.join(root, "calls.jsonl");
  process.env.CR_TEST_STATE = path.join(root, "state");
  process.env.PATH = `${bin}${path.delimiter}${saved.PATH ?? ""}`;
  delete process.env.CLAUDERIPPLE_SYSTEMD_UNIT;
  try {
    const calls = () =>
      fs.existsSync(process.env.CR_TEST_CALLS!)
        ? fs.readFileSync(process.env.CR_TEST_CALLS!, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[])
        : [];
    await fn({ root, calls });
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

// A user manager that records every call and keeps "active" in a state file.
const WORKING_SYSTEMCTL = `const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CR_TEST_CALLS, JSON.stringify(args) + "\\n");
if (args[0] !== "--user") process.exit(90);
const up = fs.existsSync(process.env.CR_TEST_STATE);
if (args[1] === "show") console.log(args.includes("--property=MainPID") ? (up ? "4242" : "0") : up ? "active" : "inactive");
if (args[1] === "start" || args[1] === "restart") fs.writeFileSync(process.env.CR_TEST_STATE, "up");
if (args[1] === "stop" || args[1] === "disable") fs.rmSync(process.env.CR_TEST_STATE, { force: true });
`;

test("the unit keeps arguments intact and escapes what systemd would expand", () => {
  const unit = renderUnit({ program: "/opt/Claude Ripple/node", args: ['/tmp/100%/$USER/q".ts'], home: "/tmp/state dir", env: { ELECTRON_RUN_AS_NODE: "1" } });
  // %U is a specifier and $USER an environment substitution in ExecStart; both must reach the router literally.
  assert.ok(unit.includes('ExecStart="/opt/Claude Ripple/node" "/tmp/100%%/$$USER/q\\".ts"'), unit);
  assert.match(unit, /^Environment="CLAUDERIPPLE_HOME=\/tmp\/state dir"$/m);
  assert.match(unit, /^Environment="ELECTRON_RUN_AS_NODE=1"$/m);
  assert.throws(() => renderUnit({ program: "node", home: "/tmp" }), /absolute/);
  assert.throws(() => renderUnit({ program: "/node", home: "/tmp\nExecStart=/evil" }), /newlines/);
  assert.throws(() => renderUnit({ program: "/node", home: "/tmp", env: { "A B": "1" } }), /environment name/);
});

test("the unit restarts a self-exit forever and gives SIGTERM the whole drain", () => {
  const unit = renderUnit({ program: "/usr/bin/node", home: "/tmp" });
  assert.match(unit, /^Restart=always$/m);
  assert.match(unit, /^RestartSec=2$/m);
  assert.match(unit, /^StartLimitIntervalSec=0$/m);
  assert.match(unit, /^KillMode=mixed$/m);
  // The router drains for up to 90s on SIGTERM (ARCHITECTURE §5); systemd's default is 90s flat.
  assert.match(unit, /^TimeoutStopSec=120$/m);
  assert.match(unit, /^WantedBy=default.target$/m);
});

test("the unit name override cannot leave the user unit directory", () => {
  const saved = process.env.CLAUDERIPPLE_SYSTEMD_UNIT;
  try {
    process.env.CLAUDERIPPLE_SYSTEMD_UNIT = "../foreign.service";
    assert.throws(unitName, /invalid/);
  } finally {
    if (saved === undefined) delete process.env.CLAUDERIPPLE_SYSTEMD_UNIT;
    else process.env.CLAUDERIPPLE_SYSTEMD_UNIT = saved;
  }
});

test("per-user lifecycle: start is idempotent, restart is one systemctl restart, uninstall removes the unit", { skip: onWindows }, () =>
  withFakeSystemd(WORKING_SYSTEMCTL, ({ calls }) => {
    const file = installAgent({ program: process.execPath, args: ["/tmp/router.ts"], home: "/tmp/home" });
    assert.equal(file, unitPath());
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(agentState(), "loaded");
    assert.equal(startAgent("/tmp/home"), "started");
    assert.equal(startAgent("/tmp/home"), "already-running");
    // A running unit is only stopped when its own id proves it is this installation's.
    const ours = () => "ours" as const;
    assert.equal(restartAgent("/tmp/home", {}, undefined, ours), "drained");
    assert.equal(stopAgent("/tmp/home", {}, undefined, ours), "stopped");
    assert.equal(removeAgent("/tmp/home", undefined, ours), "removed");
    assert.equal(fs.existsSync(file), false);
    assert.equal(removeAgent("/tmp/home"), "absent");
    const verbs = calls().map((a) => a.slice(1).join(" "));
    assert.ok(calls().every((a) => a[0] === "--user"), "never the system manager");
    assert.equal(verbs.filter((v) => v === "start clauderipple.service").length, 1);
    assert.ok(verbs.includes("enable clauderipple.service"));
    assert.ok(verbs.includes("disable --now clauderipple.service"));
  }));

test("install refuses to overwrite a unit that is not ClaudeRipple's", { skip: onWindows }, () =>
  withFakeSystemd(WORKING_SYSTEMCTL, () => {
    fs.mkdirSync(path.dirname(unitPath()), { recursive: true });
    fs.writeFileSync(unitPath(), "[Unit]\nDescription=something else\n");
    assert.throws(() => installAgent({ program: process.execPath, home: "/tmp/home" }), /not ClaudeRipple's/);
    assert.equal(fs.readFileSync(unitPath(), "utf8"), "[Unit]\nDescription=something else\n");
  }));

test("an unreadable unit is unknown, so install refuses to replace it", { skip: onWindows }, () =>
  withFakeSystemd(WORKING_SYSTEMCTL, () => {
    fs.mkdirSync(path.dirname(unitPath()), { recursive: true });
    fs.writeFileSync(unitPath(), renderUnit({ program: process.execPath, home: "/tmp/other" }), { mode: 0o600 });
    fs.chmodSync(unitPath(), 0o000);
    try {
      assert.deepEqual(unitOwnership("/tmp/home"), { state: "unknown", home: null });
      assert.throws(() => installAgent({ program: process.execPath, home: "/tmp/home" }, () => ({ ok: true, out: "" })), /EACCES|읽지 못해/);
    } finally {
      fs.chmodSync(unitPath(), 0o600);
      fs.rmSync(unitPath(), { force: true });
    }
  }));

test("the replacement is waited for before its identity is judged", { skip: onWindows }, () =>
  // The same race as launchd's 2026-10-26 report: `systemctl restart` returns before the new
  // MainPID has opened its admin port, so a single probe answered "absent".
  withFakeSystemd(WORKING_SYSTEMCTL, () => {
    installAgent({ program: process.execPath, args: ["/tmp/router.ts"], home: "/tmp/home" });
    assert.equal(startAgent("/tmp/home"), "started");
    const restartWith = (answers: Array<"ours" | "other" | "absent">, budgetMs: number) => {
      const pending = [...answers];
      let clock = 0;
      return restartAgent("/tmp/home", { identityWait: { budgetMs, pollMs: 10, now: () => clock, sleep: (ms) => { clock += ms; } } }, undefined, () => (pending.length > 1 ? pending.shift()! : pending[0]!));
    };
    // "ours" before the drain, then the successor is still starting, then it answers.
    assert.equal(restartWith(["ours", "absent", "absent", "ours"], 1_000), "drained");
    assert.equal(restartWith(["ours", "absent"], 20), "identity-unknown");
    assert.equal(restartWith(["ours", "other", "ours"], 1_000), "other-installation");
  }));

// ---- `clauderipple restart` waits for Antigravity agent turns itself (2026-12-10) -------------
//
// The router drains at once on any shutdown request (installers stop it on their own deadline), so the
// restart command waits for agy turns before it asks, and without holding the service lock: a
// waiting restart once held it and a `restart --force` meanwhile failed with ELOCKED.

/** A virtual clock for the wait: its sleeps advance time, the test never sleeps. */
const virtualWait = () => {
  let clock = 0;
  return { now: () => clock, sleep: (ms: number) => { clock += ms; } };
};

test("restart waits for agy turns before systemd restarts the unit, and a restart --force during that wait is not locked out", { skip: onWindows }, () =>
  withFakeSystemd(WORKING_SYSTEMCTL, ({ calls }) => {
    installAgent({ program: process.execPath, args: ["/tmp/router.ts"], home: "/tmp/home" });
    assert.equal(startAgent("/tmp/home"), "started");
    const ours = () => "ours" as const;
    const restarts = () => calls().filter((a) => a[1] === "restart").length;
    const turns = [2, 1, 0];
    const said: string[] = [];
    let forced: string | undefined;
    const state = () => {
      const n = turns.length > 1 ? turns.shift()! : turns[0]!;
      if (n === 2) {
        // Nothing restarted while turns ran; and a `restart --force` from another terminal now gets the lock.
        assert.equal(restarts(), 0);
        forced = restartRouter({ force: true }, { restart: () => restartAgent("/tmp/home", {}, undefined, ours) });
      }
      return { agyTurns: n, pid: null, turns: n ? "main a1b2c3d4 3m12s" : "" };
    };
    const result = restartRouter({ onProgress: (m) => said.push(m) }, { readState: state, restart: () => restartAgent("/tmp/home", {}, undefined, ours), agyWait: virtualWait() });
    assert.equal(forced, "drained", "the forced restart ran during the wait");
    assert.equal(result, "drained");
    assert.equal(restarts(), 2);
    assert.match(said[0]!, /^waiting for 2 Antigravity agent turn\(s\) to finish before restarting… 0s \(up to 30 min: main a1b2c3d4 3m12s; `clauderipple restart --force` restarts now\)$/);
  }));

test("a restart whose router was replaced while it waited does not restart again; --force never waits", () => {
  let restarted = 0;
  const restart = () => { restarted++; return "drained" as const; };
  const pids = [111, 111, 222];
  const said: string[] = [];
  const replaced = restartRouter({ onProgress: (m) => said.push(m) }, { readState: () => ({ agyTurns: 1, pid: pids.shift() ?? 222, turns: "" }), restart, agyWait: virtualWait() });
  assert.equal(replaced, "replaced");
  assert.equal(restarted, 0);
  assert.match(said.at(-1)!, /replaced meanwhile/);
  let looked = 0;
  assert.equal(restartRouter({ force: true }, { readState: () => { looked++; return { agyTurns: 3, pid: 1, turns: "" }; }, restart }), "drained");
  assert.equal(looked, 0, "--force restarts at once");
});

// A look that fails (a timeout, a refused connection) is not "no agy turn": one such look once ended the
// wait and restarted into a live turn.
const turnsSeq = (seq: Array<number | null | "unsupported">) => () => {
  const next = seq.length > 1 ? seq.shift()! : seq[0]!;
  return typeof next === "number" ? { agyTurns: next, pid: 7, turns: "" } : next;
};

test("a failed look does not end the wait for agy turns: it looks again", () => {
  let restarted = 0;
  let looks = 0;
  const seq = turnsSeq([1, null, 1, 0]);
  const result = restartRouter({}, { readState: () => { looks++; return seq(); }, restart: () => { restarted++; return "drained"; }, agyWait: { ...virtualWait(), answers: () => true } });
  assert.equal(result, "drained");
  assert.equal(looks, 4, "the failed look was followed by more, not by the restart");
  assert.equal(restarted, 1);
});

test("looks that keep failing while the router answers end the wait without a restart, saying so", () => {
  let restarted = 0;
  const said: string[] = [];
  const result = restartRouter({ onProgress: (m) => said.push(m) }, { readState: turnsSeq([2, null]), restart: () => { restarted++; return "drained"; }, agyWait: { ...virtualWait(), answers: () => true } });
  assert.equal(result, "agy-unreadable");
  assert.equal(restarted, 0, "never restarted into the turns it last saw");
  assert.match(said.at(-1)!, /^could not read the router's Antigravity agent turns 4 times in a row \(2 were running\); not restarting, so as not to cut them\. `clauderipple restart --force` restarts anyway$/);
});

test("a router that is truly down is restarted without waiting; one that cannot report agy turns is not restarted", () => {
  let restarted = 0;
  const restart = () => { restarted++; return "drained" as const; };
  const said: string[] = [];
  assert.equal(restartRouter({ onProgress: (m) => said.push(m) }, { readState: turnsSeq([null]), restart, agyWait: { ...virtualWait(), answers: () => false } }), "drained");
  assert.match(said.at(-1)!, /^the router does not answer; restarting$/);
  assert.equal(restartRouter({ onProgress: (m) => said.push(m) }, { readState: turnsSeq(["unsupported"]), restart, agyWait: virtualWait() }), "agy-unsupported");
  assert.match(said.at(-1)!, /^the running router \(an older version\) cannot report its Antigravity agent turns; not restarting, so as not to cut one\. Run `clauderipple restart --force` when no Antigravity agent turn is running$/);
  assert.equal(restarted, 1, "the router that cannot say was left running");
});

test("a look at /api/restart tells an older router (404) from a failed look", async () => {
  // The probe blocks this process while its child asks, so the router stand-in is a process of its own.
  const routerCode = `require("node:http").createServer((req, res) => {
    if (req.url === "/old/api/restart") { res.writeHead(404).end(); return; }
    if (req.url === "/broken/api/restart") { res.writeHead(500).end(); return; }
    // 0.12.75 answers any unknown GET with its dashboard page.
    if (req.url === "/dashboard/api/restart") { res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>ClaudeRipple</title>"); return; }
    if (req.url === "/list/api/restart") { res.writeHead(200, { "content-type": "application/json" }).end("[1]"); return; }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ agyTurns: 1, pid: 99, turns: "main 5s" }));
  }).listen(0, "127.0.0.1", function () { console.log(this.address().port); });`;
  const { spawn } = await import("node:child_process");
  const router = spawn(process.execPath, ["-e", routerCode], { stdio: ["ignore", "pipe", "ignore"] });
  try {
    const port = await new Promise<number>((resolve) => router.stdout.once("data", (chunk: Buffer) => resolve(Number(String(chunk).trim()))));
    const look = (p: string) => probeRestart(`http://127.0.0.1:${port}${p}/api/restart`, 3_000);
    assert.deepEqual(look(""), { agyTurns: 1, pid: 99, turns: "main 5s" });
    assert.equal(look("/old"), "missing");
    assert.equal(look("/broken"), null);
    assert.equal(look("/dashboard"), "missing", "a 200 that is not JSON is a router without the endpoint, not a failed look");
    assert.equal(look("/list"), "missing");
  } finally {
    router.kill();
  }
  const closed = net.createServer();
  await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const gone = (closed.address() as net.AddressInfo).port;
  await new Promise((resolve) => closed.close(resolve));
  assert.equal(probeRestart(`http://127.0.0.1:${gone}/api/restart`, 500), null, "nothing answers: a failed look, not an older router");
});

test("a restart agy runs asks the router to leave its own turn out, waits only for the others, and says the restart cuts it", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-restart-self-"));
  try {
    const urls: string[] = [];
    const look = (report: Record<string, unknown>) => (url: string) => { urls.push(url); return report; };
    assert.deepEqual(readRestartState(home, look({ agyTurns: 0, pid: 5, turns: "", excluded: 1 }), "turn/1"), { agyTurns: 0, pid: 5, turns: "", self: true });
    assert.match(urls.at(-1)!, /\/api\/restart\?exclude=turn%2F1$/);
    assert.deepEqual(readRestartState(home, look({ agyTurns: 1, pid: 5, turns: "main 3s", excluded: 0 }), "turn-1"), { agyTurns: 1, pid: 5, turns: "main 3s" }, "its turn already ended");
    readRestartState(home, look({ agyTurns: 0, pid: 5, turns: "" }), undefined);
    assert.match(urls.at(-1)!, /\/api\/restart$/, "outside agy no exclude is sent");
    // The variable agy's processes carry is what it reads by default.
    const previous = process.env.CLAUDERIPPLE_AGY_TURN;
    process.env.CLAUDERIPPLE_AGY_TURN = "turn-env";
    try {
      readRestartState(home, look({ agyTurns: 0, pid: 5, turns: "", excluded: 1 }));
      assert.match(urls.at(-1)!, /\?exclude=turn-env$/);
    } finally {
      if (previous === undefined) delete process.env.CLAUDERIPPLE_AGY_TURN;
      else process.env.CLAUDERIPPLE_AGY_TURN = previous;
    }
    // Another turn runs, then ends: the restart waits for it alone, then restarts, having said once that it cuts its own.
    const said: string[] = [];
    const looks = [{ agyTurns: 1, pid: 5, turns: "worker 40s", excluded: 1 }, { agyTurns: 1, pid: 5, turns: "worker 42s", excluded: 1 }, { agyTurns: 0, pid: 5, turns: "", excluded: 1 }];
    let restarted = 0;
    const result = restartRouter({ onProgress: (m) => said.push(m), home }, {
      readState: () => readRestartState(home, () => looks.shift()!, "turn-1"),
      restart: () => { restarted++; return "drained"; },
      agyWait: virtualWait(),
    });
    assert.deepEqual([result, restarted, looks.length], ["drained", 1, 0]);
    assert.equal(said.filter((m) => /runs inside an Antigravity agent turn/.test(m)).length, 1);
    assert.match(said[0]!, /^this restart runs inside an Antigravity agent turn: it does not wait for that turn, which the restart cuts; it waits for the others$/);
    assert.ok(said.some((m) => /waiting for 1 Antigravity agent turn\(s\).*worker 40s/.test(m)));
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("an older router's 404 or unrecognised 200 is asked its model calls in progress instead; only a failed look is retried", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-restart-look-"));
  try {
    // /api/status of a 0.12.75 router: an Antigravity agent provider, and its proxy's calls in progress.
    const status = (inFlight: unknown, providers: Record<string, unknown> = { agy: { type: "antigravity-cli", url: "/usr/local/bin/agy" } }) =>
      (url: string) => { assert.match(url, /\/api\/status$/); return { version: "0.12.75", pid: 41, providers, stats: { inFlight: 3, messagesInFlight: inFlight, started: 9 } }; };
    const legacy = { agyTurns: 2, pid: 41, turns: "", legacy: true };
    assert.deepEqual(readRestartState(home, () => "missing", undefined, status(2)), legacy);
    assert.deepEqual(readRestartState(home, () => ({ ok: true }), undefined, status(2)), legacy, "JSON that is not the report");
    assert.deepEqual(readRestartState(home, () => ({ agyTurns: "2" }), undefined, status(2)), legacy);
    assert.deepEqual(readRestartState(home, () => "missing", undefined, status(5, { claude: { type: "anthropic" }, gpt: { type: "chatgpt" } })), { agyTurns: 5, pid: 41, turns: "", legacy: true },
      "calls in progress are waited for even with no Antigravity agent provider listed: one removed in the dashboard leaves its turn running");
    assert.deepEqual(readRestartState(home, () => "missing", undefined, status(0, { claude: { type: "anthropic" } })), { agyTurns: 0, pid: 41, turns: "", legacy: true });
    assert.deepEqual(readRestartState(home, () => "missing", undefined, status(undefined, { claude: { type: "anthropic" } })), { agyTurns: 0, pid: 41, turns: "", legacy: true },
      "no count and no Antigravity agent provider: a router older than the count, which never ran an agy turn");
    assert.deepEqual(readRestartState(home, () => "missing", undefined, status(1, { acp: { type: "google", url: "agy acp" } })), { agyTurns: 1, pid: 41, turns: "", legacy: true }, "the retired agy acp route ran turns too");
    assert.equal(readRestartState(home, () => "missing", undefined, status(undefined)), "unsupported", "a status without the count cannot say");
    assert.equal(readRestartState(home, () => "missing", undefined, () => null, () => false), "legacy-unknown", "an older router's status that does not answer: its calls are unknown");
    assert.equal(readRestartState(home, () => null, undefined, () => { throw new Error("not asked"); }), null, "no answer stays a failed look");
    assert.deepEqual(readRestartState(home, () => ({ agyTurns: 0, pid: 5, turns: "" }), undefined, () => { throw new Error("not asked"); }), { agyTurns: 0, pid: 5, turns: "" });
    // The whole restart against a router that answers the dashboard page: it waits for the calls, then restarts.
    const said: string[] = [];
    let restarted = 0;
    const counts = [2, 1, 0];
    const result = restartRouter({ onProgress: (m) => said.push(m), home }, {
      readState: () => readRestartState(home, () => "missing", undefined, status(counts.shift())),
      restart: () => { restarted++; return "drained"; },
      agyWait: virtualWait(),
    });
    assert.deepEqual([result, restarted, counts.length], ["drained", 1, 0]);
    assert.equal(said[0], "the running router (an older version) does not report its Antigravity agent turns on their own; waiting for every model call it is serving instead");
    assert.match(said[1]!, /^waiting for 2 model call\(s\) in progress to finish before restarting… 0s \(up to 30 min; `clauderipple restart --force` restarts now\)$/);
    assert.doesNotMatch(said.join("\n"), /could not read/);
    // Calls that never end: the cap restarts, saying what it may cut.
    const capped: string[] = [];
    assert.equal(waitForAgyTurns(() => readRestartState(home, () => "missing", undefined, status(1)), { onProgress: (m) => capped.push(m), waitMs: 60_000, ...virtualWait() }), "cap");
    assert.equal(capped.at(-1), "1 model call(s) still in progress after 1 min; restarting now, which cuts any Antigravity agent turn among them");
    // A status without the count: not restarted.
    const refused = restartRouter({ onProgress: (m) => said.push(m), home }, {
      readState: () => readRestartState(home, () => "missing", undefined, status(undefined)),
      restart: () => { restarted++; return "drained"; },
      agyWait: virtualWait(),
    });
    assert.deepEqual([refused, restarted], ["agy-unsupported", 1]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// Round-2 review (2026-12-10): an older router's /api/status can take longer than the 3 s look. Those
// looks counted as failures, and the status timing out once more read as "down", so the restart went
// ahead into the turn the router was serving.
test("an older router whose model calls cannot be read is looked at again until the cap, then not restarted; only a refused connection is down", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-restart-legacy-unknown-"));
  try {
    const statusSeq = (seq: Array<number | null>) => (url: string) => {
      assert.match(url, /\/api\/status$/);
      const next = seq.length > 1 ? seq.shift()! : seq[0]!;
      return next === null ? null : { version: "0.12.75", pid: 41, providers: {}, stats: { messagesInFlight: next } };
    };
    const legacyLook = (seq: Array<number | null>) => { const status = statusSeq(seq); return () => readRestartState(home, () => "missing", undefined, status, () => false); };
    // Calls in progress, then six looks the status does not answer in time, then none: restarted once they end.
    let restarted = 0;
    const restart = () => { restarted++; return "drained" as const; };
    const said: string[] = [];
    let asked = 0;
    const waited = restartRouter({ onProgress: (m) => said.push(m), home }, {
      readState: legacyLook([1, null, null, null, null, null, null, 0]),
      restart,
      agyWait: { ...virtualWait(), answers: () => { asked++; return true; } },
    });
    assert.deepEqual([waited, restarted], ["drained", 1]);
    assert.equal(asked, 2, "asked whether it still takes connections after every third unknown look");
    assert.ok(said.some((m) => /^could not read the running router's \(an older version\) model calls in progress; looking again… \d+s \(up to 30 min; `clauderipple restart --force` restarts now\)$/.test(m)), said.join("\n"));
    // The /api/restart look failing as well, once the router is known to be an older one, is unknown too.
    const mixed = [{ agyTurns: 1, pid: 41, turns: "", legacy: true as const }, null, null, null, null, { agyTurns: 0, pid: 41, turns: "", legacy: true as const }];
    assert.equal(restartRouter({ home }, { readState: () => mixed.shift()!, restart, agyWait: { ...virtualWait(), answers: () => true } }), "drained");
    assert.equal(restarted, 2);
    // Unknown until the cap: not restarted, with the --force advice.
    const capped: string[] = [];
    const refused = restartRouter({ onProgress: (m) => capped.push(m), home }, { readState: legacyLook([2, null]), restart, agyWait: { ...virtualWait(), answers: () => true } });
    assert.deepEqual([refused, restarted], ["agy-unreadable", 2]);
    assert.equal(capped.at(-1), "could not read the running router's (an older version) model calls in progress for 30 min (2 were in progress); not restarting, so as not to cut an Antigravity agent turn. `clauderipple restart --force` restarts anyway");
    // A router that refuses connections runs nothing: restarted.
    assert.equal(restartRouter({ home }, { readState: legacyLook([1, null]), restart, agyWait: { ...virtualWait(), answers: () => false } }), "drained");
    assert.equal(restarted, 3);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("whether the router still answers: a status that times out still does, only a refused connection does not; restart uses that", async () => {
  const { spawn } = await import("node:child_process");
  // A router stand-in that takes the connection and never answers (an older router's slow status).
  const router = spawn(process.execPath, ["-e", `require("node:http").createServer(() => {}).listen(0, "127.0.0.1", function () { console.log(this.address().port); });`], { stdio: ["ignore", "pipe", "ignore"] });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-restart-listening-"));
  try {
    const port = await new Promise<number>((resolve) => router.stdout.once("data", (chunk: Buffer) => resolve(Number(String(chunk).trim()))));
    assert.equal(probeListening(`http://127.0.0.1:${port}/api/status`, 300), true, "slow, not down");
    const closed = net.createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const gone = (closed.address() as net.AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    assert.equal(probeListening(`http://127.0.0.1:${gone}/api/status`, 300), false, "nothing listens");
    // The whole restart against it: its calls cannot be read and it never answers its status, yet it is
    // not taken for down (the default `answers` probe, on this home's admin port).
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ admin: { port } }));
    let restarted = 0;
    const result = restartRouter({ home }, {
      readState: () => "legacy-unknown",
      restart: () => { restarted++; return "drained"; },
      agyWait: { ...virtualWait(), waitMs: 40_000, pollMs: 20_000 },
    });
    assert.deepEqual([result, restarted], ["agy-unreadable", 0]);
  } finally {
    router.kill();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// Red team, 2026-12-10: the router was stopped and another service held the admin port, answering 404 on
// /api/restart and /api/status. That read as an older router whose calls cannot be read, so the restart
// waited 30 minutes and refused.
test("a service that is not the router on the admin port is named at once, not waited on for 30 minutes", async () => {
  const { spawn } = await import("node:child_process");
  const code = `require("node:http").createServer((req, res) => {
    if (req.url === "/page/api/status") { res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>other</title>"); return; }
    if (req.url === "/json/api/status") { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true })); return; }
    if (req.url === "/busy/api/status") { res.writeHead(503).end(); return; }
    if (req.url === "/router/api/status") { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ version: "0.12.75", pid: 41, providers: {}, stats: { messagesInFlight: 1 } })); return; }
    if (req.url === "/home/api/status") { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ home: "/x" })); return; }
    res.writeHead(404).end();
  }).listen(0, "127.0.0.1", function () { console.log(this.address().port); });`;
  const router = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "ignore"] });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-restart-foreign-"));
  try {
    const port = await new Promise<number>((resolve) => router.stdout.once("data", (chunk: Buffer) => resolve(Number(String(chunk).trim()))));
    const at = (p: string) => `http://127.0.0.1:${port}${p}/api/status`;
    assert.equal(probeForeign(at(""), 3_000), true, "404");
    assert.equal(probeForeign(at("/page"), 3_000), true, "a 200 that is not JSON");
    assert.equal(probeForeign(at("/json"), 3_000), true, "JSON without a router's fields");
    assert.equal(probeForeign(at("/busy"), 3_000), false, "an error status is a failed look, not a stranger");
    assert.equal(probeForeign(at("/router"), 3_000), false, "an older router's status");
    assert.equal(probeForeign(at("/home"), 3_000), false);
    const closed = net.createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const gone = (closed.address() as net.AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    assert.equal(probeForeign(at("").replace(String(port), String(gone)), 3_000), false, "refused");
    // The whole restart, with the real probes against this home's admin port: not waited on, not restarted.
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ admin: { port } }));
    let restarted = 0;
    const said: string[] = [];
    let slept = 0;
    const result = restartRouter({ home, onProgress: (m) => said.push(m) }, {
      readState: () => readRestartState(home, () => "missing", undefined),
      restart: () => { restarted++; return "drained"; },
      agyWait: { ...virtualWait(), sleep: () => { slept++; } },
    });
    assert.deepEqual([result, restarted, slept], ["foreign-port", 0, 0]);
    assert.equal(said.length, 1);
    assert.match(said[0]!, /^the admin port is held by something that is not the ClaudeRipple router/);
    // A status that is JSON but not a router's, with the router's restart look answering "missing" as well.
    assert.equal(readRestartState(home, () => "missing", undefined, () => ({ ok: true })), "foreign");
    assert.equal(readRestartState(home, () => "missing", undefined, () => ({ installId: null, pid: null })) !== "foreign", true, "a router that reports no identity yet is still a router");
    // A router that really is older keeps its wait: its status is JSON with its fields.
    assert.deepEqual(readRestartState(home, () => "missing", undefined, () => ({ version: "0.12.75", pid: 41, providers: {}, stats: { messagesInFlight: 2 } })), { agyTurns: 2, pid: 41, turns: "", legacy: true });
  } finally {
    router.kill();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("an older router unreadable up to the cap that has exited by then is down, not unreadable", () => {
  // It refuses connections only once the cap has passed, so only the look at the deadline can see it.
  let clock = 0;
  const wait = { now: () => clock, sleep: (ms: number) => { clock += ms; } };
  const said: string[] = [];
  const end = waitForAgyTurns(() => "legacy-unknown", { onProgress: (m) => said.push(m), waitMs: 60_000, pollMs: 6_000, ...wait, answers: () => clock < 60_000 });
  assert.equal(end, "down");
  assert.match(said.at(-1)!, /^the router does not answer; restarting$/);
  // Still answering at the deadline: unreadable, as before.
  clock = 0;
  assert.equal(waitForAgyTurns(() => "legacy-unknown", { waitMs: 60_000, pollMs: 6_000, ...wait, answers: () => true }), "unreadable");
});

test("the wait for agy turns ends at its cap and then restarts, saying it cuts them", () => {
  const said: string[] = [];
  assert.equal(waitForAgyTurns(() => ({ agyTurns: 1, pid: 7, turns: "" }), { onProgress: (m) => said.push(m), waitMs: 60_000, ...virtualWait() }), "cap");
  assert.match(said.at(-1)!, /^1 Antigravity agent turn\(s\) still running after 1 min; restarting now, which cuts them$/);
});

test("Linux finds the Desktop-cached CLI and the Config Library under XDG_CONFIG_HOME", { skip: notLinux }, () =>
  withFakeSystemd(WORKING_SYSTEMCTL, ({ root }) => {
    const config = path.join(root, "config");
    assert.equal(unitPath(), path.join(config, "systemd", "user", "clauderipple.service"));
    assert.equal(configLibraryDir(), path.join(config, "Claude-3p", "configLibrary"));
    const [dir] = desktopClaudeCodeDirs();
    assert.equal(dir, path.join(config, "Claude", "claude-code"));
    for (const v of ["2.1.9", "2.1.280"]) {
      fs.mkdirSync(path.join(dir!, v), { recursive: true });
      fs.writeFileSync(path.join(dir!, v, "claude"), "", { mode: 0o755 });
    }
    assert.equal(latestDesktopClaude(), path.join(dir!, "2.1.280", "claude"));
  }));

async function freePort(): Promise<number> {
  const s = net.createServer().listen(0, "127.0.0.1");
  await new Promise((r) => s.once("listening", r));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}

/** Runs `clauderipple install` against scratch state; resolves with the exit code and output. */
async function runInstall(root: string, settings: string, port: number): Promise<{ code: number; out: string }> {
  if (notLinux) throw new Error("systemd install tests require a Linux host; refusing to touch the native supervisor");
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDERIPPLE_HOME: path.join(root, "ripple"), CLAUDE_SETTINGS_PATH: settings, CLAUDERIPPLE_LAUNCHER_DIR: path.join(root, "launcher") };
  delete env.NODE_OPTIONS;
  try {
    const r = await promisify(execFile)(process.execPath, [cli, "install", "--port", String(port)], { env, timeout: 60_000 });
    return { code: 0, out: r.stdout + r.stderr };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string };
    return { code: err.code ?? -1, out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
  }
}

const ORIGINAL_SETTINGS = '{"env":{"KEEP_ME":"keep"},"model":"opus"}\n';

test("a non-Linux host cannot launch the systemd installer", { skip: !notLinux }, async () => {
  await assert.rejects(runInstall("/unused", "/unused/settings.json", 1), /require a Linux host/);
});

test("no user manager: install fails before registering anything and settings.json is untouched", { skip: notLinux }, () =>
  withFakeSystemd(`process.stderr.write("Failed to connect to bus: No medium found\\n"); process.exit(1);`, async ({ root }) => {
    const settings = path.join(root, "settings.json");
    fs.writeFileSync(settings, ORIGINAL_SETTINGS);
    const r = await runInstall(root, settings, await freePort());
    assert.notEqual(r.code, 0, r.out);
    assert.match(r.out, /No medium found/);
    assert.equal(fs.readFileSync(settings, "utf8"), ORIGINAL_SETTINGS);
    assert.equal(fs.existsSync(unitPath()), false);
  }));

test("router never answers: install exits 1 and leaves settings.json exactly as it was", { skip: notLinux, timeout: 60_000 }, () =>
  // The fake manager "starts" the service without running anything, so the probe finds nothing listening.
  withFakeSystemd(WORKING_SYSTEMCTL, async ({ root }) => {
    const settings = path.join(root, "settings.json");
    fs.writeFileSync(settings, ORIGINAL_SETTINGS);
    const r = await runInstall(root, settings, await freePort());
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /probe failed/);
    assert.match(r.out, /was left as it was/);
    assert.equal(fs.readFileSync(settings, "utf8"), ORIGINAL_SETTINGS);
    assert.equal(fs.readdirSync(root).filter((f) => f.includes(".bak-clauderipple")).length, 0, "not even a backup was needed");
  }));
