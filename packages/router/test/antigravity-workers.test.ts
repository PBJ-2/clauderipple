// Antigravity main-session worker delegation bridge (`workers.ts`, `session.ts`, `index.ts`, `admin.ts`).
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  AgyPool,
  AntigravityAgentAdapter,
  WorkerBridge,
  attachmentsDirOf,
  saveDocuments,
  eagerDelegation,
  eagerDelegationPrompt,
  extractTask,
  isWorkerMcpPermission,
  openWorkerMcp,
  type AgentRequest,
  type AgentTimings,
  type WorkerJobOffer,
} from "../src/providers/antigravity-cli/index.ts";
import { BindingStore, bindingsFile } from "../src/providers/antigravity-cli/bindings.ts";
import { workerNoticeOf } from "../src/providers/antigravity-cli/transcript.ts";
import { startAdmin } from "../src/admin.ts";
import { DEFAULTS, type ProviderModel } from "../src/config.ts";
import { Logger } from "../src/log.ts";
import { RequestLog } from "../src/requestlog.ts";
import { installFakeAgy } from "./fixtures/fake-agy.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cr-agy-wk-"));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

const cli = installFakeAgy(path.join(root, "bin"));

let counter = 0;
let state = "";
let home = "";
beforeEach(() => {
  state = path.join(root, `state-${++counter}`);
  home = path.join(root, `home-${counter}`);
  fs.mkdirSync(state);
  fs.mkdirSync(home);
  process.env.RIPPLE_TEST_AGY_STATE = state;
  delete process.env.RIPPLE_TEST_AGY_REQUIRE_LOGIN;
});

function workdir(): string {
  const dir = path.join(root, `work-${++counter}`);
  fs.mkdirSync(dir);
  return dir;
}

const MODELS: ProviderModel[] = [{ id: "agy-gemini-4-neon", effortLevels: ["low", "medium", "high", "xhigh"] }];
const FAST: Partial<AgentTimings> = { holdMs: 5_000, pingMs: 1_000, settleMs: 400, watchdogMs: 5_000, idleMs: 60_000, maxIdle: 8 };
const log = new Logger(null, 1e6, 1, false);

function makeRequest(cwd: string, text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "agy-gemini-4-neon",
    max_tokens: 32000,
    system: [{ type: "text", text: `# Environment\n - Primary working directory: ${cwd}\n - Is a git repository: false` }],
    messages: [{ role: "user", content: text }],
    ...extra,
  };
}

async function serve(adapter: AntigravityAgentAdapter, json: Record<string, unknown>, opts: { who?: AgentRequest; abortAfterMs?: number } = {}) {
  let outcome!: Awaited<ReturnType<AntigravityAgentAdapter["handle"]>>;
  let done!: () => void;
  const handled = new Promise<void>((r) => { done = r; });
  const server = http.createServer((req, res) => {
    req.resume();
    void adapter.handle(res, "/v1/messages", json, "agy-gemini-4-neon", "high", opts.who ?? { session: "sess-1" }).then((o) => {
      if (o.unwritten && !res.headersSent) res.writeHead(o.unwritten.status, o.unwritten.headers).end(o.unwritten.body);
      outcome = o;
      done();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  try {
    const controller = new AbortController();
    if (opts.abortAfterMs !== undefined) setTimeout(() => controller.abort(), opts.abortAfterMs);
    let body = "";
    try {
      const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: "POST", body: "{}", signal: controller.signal });
      body = await response.text();
    } catch { /* aborted */ }
    await handled;
    const text = body ? JSON.parse(body).content?.filter((b: { type: string }) => b.type === "text").map((b: { text: string }) => b.text).join("") ?? "" : "";
    return { text, outcome };
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

/** Fake mod loop polling `bridge.poll` and replying via `claim` + `complete`. */
function startFakeMod(
  bridge: WorkerBridge,
  session: string,
  handler: (job: WorkerJobOffer) => Promise<{ ok: boolean; status: "completed" | "failed" | "denied"; text: string; model?: string; agentId?: string }>,
) {
  const seen = new Set<string>();
  const timer = setInterval(() => {
    const { jobs } = bridge.poll(session);
    for (const job of jobs) {
      if (seen.has(job.jobId)) continue;
      seen.add(job.jobId);
      if (bridge.claim(job.jobId, session) !== "claimed") continue;
      void handler(job).then((out) => bridge.complete(job.jobId, session, out));
    }
  }, 15);
  return () => clearInterval(timer);
}

test("WorkerBridge lifecycle: poll, claim, complete, cancel, and no-mod grace timeout", async () => {
  const bridge = new WorkerBridge({ noModGraceMs: 80, claimTimeoutMs: 200 });
  try {
    // 1. No mod polling -> fails cleanly after noModGraceMs
    const noMod = await bridge.run("s-nomod", { description: "Quick check", task: "Check X" }, new AbortController().signal);
    assert.equal(noMod.ok, false);
    assert.equal(noMod.status, "failed");
    assert.match(noMod.text, /mod is not active/i);

    // 2. Poll -> claim -> complete happy path
    bridge.poll("s-ok");
    assert.equal(bridge.modAlive("s-ok"), true);
    const pending = bridge.run("s-ok", { description: "Audit auth", task: "Read auth.ts", tier: "hard", domain: "review" }, new AbortController().signal);
    const polled = bridge.poll("s-ok");
    assert.equal(polled.jobs.length, 1);
    const job = polled.jobs[0]!;
    assert.equal(bridge.claim(job.jobId, "wrong-session"), "missing");
    assert.equal(bridge.claim(job.jobId, "s-ok", { agentId: "ag-1", model: "gpt-6.1-sol@high" }), "claimed");
    assert.equal(bridge.claim(job.jobId, "s-ok"), "already");
    assert.equal(bridge.hasInflight("s-ok"), true);
    assert.equal(bridge.complete(job.jobId, "s-ok", { ok: true, status: "completed", text: "All clear." }), true);
    assert.equal(bridge.complete(job.jobId, "s-ok", { ok: true, status: "completed", text: "Duplicate" }), false);
    const result = await pending;
    assert.equal(result.ok, true);
    assert.equal(result.text, "All clear.");
    assert.equal(result.agentId, "ag-1");
    assert.equal(result.model, "gpt-6.1-sol@high");
    assert.equal(bridge.hasInflight("s-ok"), false);

    // 3. Abort cancels running job and reports cancelled id on next poll
    const ac = new AbortController();
    const cancelRun = bridge.run("s-ok", { description: "Long work", task: "Wait" }, ac.signal);
    const job2 = bridge.poll("s-ok").jobs[0]!;
    assert.equal(bridge.claim(job2.jobId, "s-ok"), "claimed");
    ac.abort();
    const cancelled = await cancelRun;
    assert.equal(cancelled.status, "cancelled");
    assert.deepEqual(bridge.poll("s-ok", [job2.jobId]).cancelled, [job2.jobId]);
  } finally {
    bridge.close();
  }
});

test("a worker that keeps making progress runs past 30 minutes; one silent for 30 minutes is stopped as stalled", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const bridge = new WorkerBridge({ claimTimeoutMs: 15_000 });
  try {
    const minute = 60_000;
    bridge.poll("s-long");
    const ended: { outcome?: { status: string; text: string } } = {};
    void bridge.run("s-long", { description: "Long build", task: "Build it" }, new AbortController().signal).then((o) => { ended.outcome = o; });
    const job = bridge.poll("s-long").jobs[0]!;
    assert.equal(bridge.claim(job.jobId, "s-long", { agentId: "ag-long" }), "claimed");
    // 45 minutes, a new tool call every 5 minutes (the mod's poll carries its tool-call count).
    for (let m = 0; m <= 45; m += 5) {
      bridge.poll("s-long", [job.jobId], new Map([[job.jobId, String(m)]]));
      t.mock.timers.tick(5 * minute);
      await Promise.resolve();
    }
    assert.equal(ended.outcome, undefined, "not cancelled at 50 minutes while it works");
    assert.equal(bridge.hasInflight("s-long"), true);
    // Then silence: the same count. The last progress was at minute 45 (the poll before the last tick).
    for (let m = 0; m < 24; m++) {
      bridge.poll("s-long", [job.jobId], new Map([[job.jobId, "45"]]));
      t.mock.timers.tick(minute);
      for (let k = 0; k < 5; k++) await Promise.resolve();
    }
    assert.equal(ended.outcome, undefined, "29 minutes of silence is not yet a stall");
    t.mock.timers.tick(2 * minute);
    for (let k = 0; k < 5; k++) await Promise.resolve();
    assert.ok(ended.outcome, "stopped once silent for 30 minutes");
    assert.equal((ended.outcome as { status: string; text: string }).status, "stopped");
    assert.match((ended.outcome as { status: string; text: string }).text, /stopped after 30 minutes with no progress/);
    assert.deepEqual(bridge.poll("s-long", [job.jobId]).cancelled, [job.jobId], "the mod is told to stop it");
  } finally {
    bridge.close();
  }
});

test("a worker routed to the Antigravity agent counts its router-side activity as progress: busy for an hour with no tool call in Claude Code, it is not stopped", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const bridge = new WorkerBridge({ claimTimeoutMs: 15_000 });
  try {
    const minute = 60_000;
    bridge.poll("s-agy");
    const ended: { outcome?: { status: string } } = {};
    void bridge.run("s-agy", { description: "Long agy work", task: "Build it" }, new AbortController().signal).then((o) => { ended.outcome = o; });
    const job = bridge.poll("s-agy").jobs[0]!;
    assert.equal(bridge.claim(job.jobId, "s-agy"), "claimed");
    // The mod names the agent once it spawned it; its tool count stays 0 (agy's tools never reach Claude Code).
    for (let m = 0; m < 60; m += 5) {
      bridge.poll("s-agy", [job.jobId], new Map([[job.jobId, "0"]]), new Map([[job.jobId, "ag-agy"]]));
      bridge.activity("s-agy", "ag-agy");
      // Another session's agent of the same id is not this worker's.
      bridge.activity("s-other", "ag-agy");
      t.mock.timers.tick(5 * minute);
      await Promise.resolve();
    }
    assert.equal(ended.outcome, undefined, "an hour of agy activity is progress");
    // Then agy goes quiet: stopped 30 minutes after its last activity.
    t.mock.timers.tick(31 * minute);
    for (let k = 0; k < 5; k++) await Promise.resolve();
    assert.equal((ended.outcome as { status: string } | undefined)?.status, "stopped");
  } finally {
    bridge.close();
  }
});

test("a worker turn on the Antigravity agent reports its activity to the bridge, by its session and agent id", async () => {
  const dir = workdir();
  const bridge = new WorkerBridge();
  const seen: string[] = [];
  bridge.activity = (session: string, agentId: string) => { seen.push(`${session}/${agentId}`); };
  const pool = new AgyPool(new BindingStore(bindingsFile(home)), { idleMs: 60_000, maxIdle: 8 });
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, log, pool, { timings: FAST, workers: bridge });
  try {
    const sub = await serve(adapter, makeRequest(dir, "hello"), { who: { session: "s-act", agentId: "ag-7", conversation: "c-sub" } });
    assert.equal(sub.outcome.status, 200);
    assert.ok(seen.length > 0 && seen.every((one) => one === "s-act/ag-7"), JSON.stringify(seen));
    // A main turn is no worker's.
    seen.length = 0;
    await serve(adapter, makeRequest(dir, "hello"), { who: { session: "s-act" } });
    assert.deepEqual(seen, []);
  } finally {
    await pool.close();
    bridge.close();
  }
});

test("openWorkerMcp rejects cross-origin/GET, validates schema, and executes single + parallel calls", async () => {
  const bridge = new WorkerBridge({ noModGraceMs: 200 });
  const mcp = await openWorkerMcp({ bridge, session: "s-mcp", cwd: "/work" });
  const stopMod = startFakeMod(bridge, "s-mcp", async (job) => ({
    ok: true,
    status: "completed",
    text: `ran:${job.description}:${job.tier ?? "default"}:${job.domain ?? "none"}:${job.cwd}`,
    model: "gpt-6.1-sol@high",
  }));
  try {
    // Reject GET and cross-origin
    const getRes = await fetch(mcp.config.url, { method: "GET" });
    assert.equal(getRes.status, 405);
    const corsRes = await fetch(mcp.config.url, { method: "POST", headers: { origin: "https://evil.example" }, body: "{}" });
    assert.equal(corsRes.status, 403);

    const rpc = async (method: string, params: Record<string, unknown> = {}) => {
      const r = await fetch(mcp.config.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      return r.json() as Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }>;
    };
    const init = await rpc("initialize");
    assert.match(String(init.result?.instructions ?? ""), /delegate_worker/);
    // Must not contain Claude Code system prompt wording.
    assert.doesNotMatch(String(init.result?.instructions ?? ""), /Claude Code/i);
    // agy's own subagents bypass the person's worker rules: the instructions say to delegate here only.
    assert.match(String(init.result?.instructions ?? ""), /^All delegation in this session goes through these tools: they follow the worker rules the person set\. Do not start subagents of your own \(`invoke_subagent`\)/);

    const bad = await rpc("tools/call", { name: "delegate_worker", arguments: { description: "", task: "x" } });
    assert.equal(bad.error?.code, -32602);

    const single = await rpc("tools/call", {
      name: "delegate_worker",
      arguments: { description: "Fix layout", task: "Adjust padding", tier: "light", domain: "ui" },
    });
    const content = (single.result?.content as { text: string }[])[0]!.text;
    assert.match(content, /ran:Fix layout:light:ui:\/work/);
    assert.match(content, /model: gpt-6\.1-sol@high/);
  } finally {
    stopMod();
    mcp.close();
    bridge.close();
  }
});

test("AntigravityAgentAdapter delegates single + parallel workers across warm turns and cold session/resume", async () => {
  const dir = workdir();
  const bridge = new WorkerBridge();
  const store = new BindingStore(bindingsFile(home));
  const pool = new AgyPool(store, { idleMs: 60_000, maxIdle: 8 });
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, log, pool, { timings: FAST, workers: bridge });

  const batches: number[] = [];
  const seen = new Set<string>();
  const modTimer = setInterval(() => {
    const { jobs } = bridge.poll("s-main");
    if (jobs.length) batches.push(jobs.length);
    for (const job of jobs) {
      if (seen.has(job.jobId)) continue;
      seen.add(job.jobId);
      if (bridge.claim(job.jobId, "s-main") !== "claimed") continue;
      setTimeout(() => {
        bridge.complete(job.jobId, "s-main", {
          ok: true,
          status: "completed",
          text: `REPORT(${job.description}|${job.tier}|${job.domain})`,
          model: "gpt-6.1-sol@high",
          agentId: `ag_${job.jobId.slice(-4)}`,
        });
      }, 20);
    }
  }, 15);

  try {
    // Turn 1: fresh session -> delegate_worker
    const t1 = await serve(adapter, makeRequest(dir, "delegate worker"), { who: { session: "s-main" } });
    assert.equal(t1.outcome.status, 200);
    // `wait_workers` is no longer offered (2026-12-11): agy ends its turn and hears reports as messages.
    assert.match(t1.text, /tools=delegate_worker,delegate_workers,stop_workers /);
    assert.match(t1.text, /REPORT\(Review patch\|standard\|review\)/);

    // Turn 2: warm session reuse -> delegate_workers runs 2 jobs concurrently in one poll batch
    const t2 = await serve(adapter, {
      ...makeRequest(dir, ""),
      messages: [
        { role: "user", content: "delegate worker" },
        { role: "assistant", content: t1.text },
        { role: "user", content: "delegate workers" },
      ],
    }, { who: { session: "s-main" } });
    assert.equal(t2.outcome.status, 200);
    assert.match(t2.text, /REPORT\(UI check\|light\|ui\)/);
    assert.match(t2.text, /REPORT\(API check\|hard\|backend\)/);
    assert.ok(batches.includes(2), `expected both parallel workers queued together, saw batches=${JSON.stringify(batches)}`);

    // Cold restart: close pool (kills agy + old MCP port), start fresh adapter/pool -> session/resume reconnects new MCP
    await pool.close();
    const pool2 = new AgyPool(new BindingStore(bindingsFile(home)), { idleMs: 60_000, maxIdle: 8 });
    const adapter2 = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, log, pool2, { timings: FAST, workers: bridge });
    try {
      const t3 = await serve(adapter2, {
        ...makeRequest(dir, ""),
        messages: [
          { role: "user", content: "delegate worker" },
          { role: "assistant", content: t1.text },
          { role: "user", content: "delegate workers" },
          { role: "assistant", content: t2.text },
          { role: "user", content: "delegate worker" },
        ],
      }, { who: { session: "s-main" } });
      assert.equal(t3.outcome.status, 200);
      assert.match(t3.outcome.note, /continuing resumed session/);
      assert.match(t3.text, /REPORT\(Review patch\|standard\|review\)/);
    } finally {
      await pool2.close();
    }
  } finally {
    clearInterval(modTimer);
    await pool.close();
    bridge.close();
  }
});

test("background workers (2026-12-11): agy ends its turn while two run; both reports come back as one notification turn in the same agy session, across a router restart", async () => {
  const dir = workdir();
  const file = path.join(home, "antigravity-agent", "workers.json");
  const bridge = new WorkerBridge({ file });
  const timings: Partial<AgentTimings> = { ...FAST, delegateWaitMs: 50 };
  const pool = new AgyPool(new BindingStore(bindingsFile(home)), { idleMs: 60_000, maxIdle: 8 });
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, log, pool, { timings, workers: bridge });
  const who = { session: "s-bg" };
  // The mod claims both workers and keeps them running past agy's turn.
  const claimed: string[] = [];
  const mod = setInterval(() => {
    for (const job of bridge.poll("s-bg").jobs) if (bridge.claim(job.jobId, "s-bg") === "claimed") claimed.push(job.jobId);
  }, 15);
  const first = [{ role: "user", content: "delegate workers" }];
  let t1: Awaited<ReturnType<typeof serve>>;
  try {
    t1 = await serve(adapter, { ...makeRequest(dir, ""), messages: first }, { who });
    assert.equal(t1.outcome.status, 200);
    assert.match(t1.text, /\[UI check\] \(status: running/);
    assert.match(t1.text, /its report will come to you as a new message when it finishes/i);
    assert.match(t1.text, /end your turn now/);
    assert.doesNotMatch(t1.text, /wait_workers/);
    assert.equal(claimed.length, 2);
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(bridge.hasInflight("s-bg"), "agy's turn ended; the workers run on");
    assert.deepEqual(bridge.poll("s-bg").cancelled, []);
  } finally {
    clearInterval(mod);
    await pool.close();
    bridge.close();
  }
  // The router restarts while they run; they finish (in Claude Code) and post to the new router.
  const bridge2 = new WorkerBridge({ file });
  const pool2 = new AgyPool(new BindingStore(bindingsFile(home)), { idleMs: 60_000, maxIdle: 8 });
  const adapter2 = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, log, pool2, { timings, workers: bridge2 });
  try {
    assert.ok(bridge2.hasInflight("s-bg"), "the restarted router still waits for both");
    assert.equal(bridge2.complete(claimed[0]!, "s-bg", { ok: true, status: "completed", text: "UI is fine" }), true);
    // Busy (a turn of the session runs): no notification turn yet, the report waits.
    bridge2.setBusy("s-bg", true);
    assert.equal(bridge2.complete(claimed[1]!, "s-bg", { ok: false, status: "failed", text: "API broke" }), true);
    const busy = bridge2.poll("s-bg");
    assert.equal(busy.deliver, undefined);
    assert.equal(busy.waiting, true);
    bridge2.setBusy("s-bg", false);
    // Idle: both reports are one notification for the mod to submit.
    const offered = bridge2.poll("s-bg").deliver!;
    assert.ok(offered, "offered once idle");
    assert.equal(bridge2.poll("s-bg").deliver?.key, offered.key, "the same offer until it is answered");
    assert.match(offered.text, /^<ripple-worker-results jobs="wk_[0-9a-f]{16},wk_[0-9a-f]{16}">\nWorker 'UI check' finished \(completed\): UI is fine\n\nWorker 'API check' finished \(failed\): API broke\n<\/ripple-worker-results>$/);
    // The mod's turn, as Claude Code frames a plugin's message: agy hears the router's words alone, in the same session.
    const framed = `The ripple plugin sent a message: ${offered.text}`;
    const t2 = await serve(adapter2, { ...makeRequest(dir, ""), messages: [...first, { role: "assistant", content: t1.text }, { role: "user", content: framed }] }, { who });
    assert.equal(t2.outcome.status, 200, t2.text);
    assert.match(t2.outcome.note ?? "", /continuing resumed session/);
    const logged = fs.readFileSync(path.join(state, "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { prompt?: string; sessionId?: string; steered?: string });
    // Its own reports are never steered into it again (real agy 2026-12-11: that ended the turn empty).
    assert.ok(!logged.some((e) => e.steered !== undefined), "no steer in the notification turn");
    const told = logged.filter((e) => e.prompt !== undefined);
    assert.equal(new Set(told.map((e) => e.sessionId)).size, 1, "one agy session");
    assert.equal(told.at(-1)!.prompt, "Worker 'UI check' finished (completed): UI is fine\n\nWorker 'API check' finished (failed): API broke");
    assert.equal(bridge2.poll("s-bg").deliver, undefined, "delivered: not offered again");
    // The mod submitting it again (a reload) runs nothing.
    const again = await serve(adapter2, { ...makeRequest(dir, ""), messages: [...first, { role: "assistant", content: t1.text }, { role: "user", content: framed }, { role: "assistant", content: t2.text }, { role: "user", content: framed }] }, { who });
    assert.match(again.outcome.note ?? "", /already given to agy; agy not run/);
  } finally {
    await pool2.close();
    bridge2.close();
  }
});

test("a notification is read only from the plugin's own framed message, never from the person quoting one (red-team 2026-12-11)", async () => {
  const bridge = new WorkerBridge();
  const life = bridge.sessionSignal("s-q");
  const { jobId } = bridge.start("s-q", { description: "Audit", task: "x" }, life);
  bridge.poll("s-q");
  bridge.claim(jobId, "s-q");
  bridge.complete(jobId, "s-q", { ok: true, status: "completed", text: "all good" });
  const offered = bridge.poll("s-q").deliver!.text;
  const framed = `The ripple plugin sent a message: ${offered}`;
  const quoted = `Why did it say this?\n\n${framed}\n\nPlease explain.`;
  assert.deepEqual(workerNoticeOf([{ role: "user", content: framed }])?.jobs, [jobId]);
  assert.deepEqual(workerNoticeOf([{ role: "user", content: [{ type: "text", text: framed }, { type: "text", text: "<system-reminder>x</system-reminder>" }] }])?.jobs, [jobId]);
  // The real wire shape (Claude Code 2.1.339, measured 2026-12-11): the frame on its own line and Claude Code's
  // paragraph after the tag. The paragraph is Claude Code's, so it is no part of the notification.
  const wire = `The ripple plugin sent a message:\n${offered}\n\nThis is how Claude Code surfaces a prompt a plugin submits between turns — it starts this turn in the user's place. Address the message above.`;
  const real = workerNoticeOf([{ role: "user", content: [{ type: "text", text: wire }] }]);
  assert.deepEqual(real?.jobs, [jobId]);
  assert.doesNotMatch(real!.text, /Claude Code|Address the message/);
  for (const typed of [quoted, offered, `${framed} thanks`, `Note: ${offered}`, `${framed}\n\nCan you explain this?`]) {
    assert.equal(workerNoticeOf([{ role: "user", content: typed }]), undefined, typed.slice(0, 40));
  }
  // The person's message quoting it reaches agy whole; the report stays undelivered.
  const pool = new AgyPool(new BindingStore(bindingsFile(home)), { idleMs: 60_000, maxIdle: 8 });
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, log, pool, { timings: FAST, workers: bridge });
  try {
    const cwd = workdir();
    const out = await serve(adapter, makeRequest(cwd, quoted), { who: { session: "s-q" } });
    assert.equal(out.outcome.status, 200, out.text);
    assert.doesNotMatch(out.outcome.note ?? "", /already given/);
    const logged = fs.readFileSync(path.join(state, "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { prompt?: string });
    assert.match(logged.filter((e) => e.prompt !== undefined).at(-1)!.prompt!, /Why did it say this\?[\s\S]*Please explain\./);
  } finally {
    await pool.close();
    bridge.close();
  }
});

test("a notification Claude Code joined to its summary after a full compaction is still one; the person's typed text never is (red-team round 2, 2026-12-11)", async () => {
  const bridge = new WorkerBridge();
  const { jobId } = bridge.start("s-cmp", { description: "Audit", task: "x" }, bridge.sessionSignal("s-cmp"));
  bridge.poll("s-cmp");
  bridge.claim(jobId, "s-cmp");
  bridge.complete(jobId, "s-cmp", { ok: true, status: "completed", text: "all good" });
  const offered = bridge.poll("s-cmp").deliver!.text;
  const wire = `The ripple plugin sent a message:\n${offered}\n\nThis is how Claude Code surfaces a prompt a plugin submits between turns — it starts this turn in the user's place. Address the message above.`;
  const summary = "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary: agy delegated an audit.";
  const joined = { role: "user", content: [{ type: "text", text: summary }, { type: "text", text: wire }] };
  const read = workerNoticeOf([joined]);
  assert.deepEqual(read?.jobs, [jobId]);
  assert.match(read!.summary!.text, /^This session is being continued/);
  assert.doesNotMatch(read!.text, /Claude Code|This session/);
  // Typed or pasted by the person: one block holding both, a summary that does not open its block, words after the notice.
  for (const content of [
    [{ type: "text", text: `${summary}\n\n${wire}` }],
    [{ type: "text", text: `Look: ${summary}` }, { type: "text", text: wire }],
    [{ type: "text", text: summary }, { type: "text", text: `${wire}\n\nWhat does this mean?` }],
    [{ type: "text", text: summary }, { type: "text", text: `Please read: ${wire}` }],
  ]) assert.equal(workerNoticeOf([{ role: "user", content }]), undefined, JSON.stringify(content).slice(0, 80));
  // On agy, after Claude compacted the conversation: agy is told the summary and the router's words for the report.
  const pool = new AgyPool(new BindingStore(bindingsFile(home)), { idleMs: 60_000, maxIdle: 8 });
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, log, pool, { timings: FAST, workers: bridge });
  try {
    const cwd = workdir();
    const first = await serve(adapter, makeRequest(cwd, "hello"), { who: { session: "s-cmp" } });
    assert.equal(first.outcome.status, 200, first.text);
    const out = await serve(adapter, { ...makeRequest(cwd, ""), messages: [joined] }, { who: { session: "s-cmp" } });
    assert.equal(out.outcome.status, 200, out.text);
    const told = fs.readFileSync(path.join(state, "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { prompt?: string }).filter((e) => e.prompt !== undefined).at(-1)!.prompt!;
    assert.match(told, /agy delegated an audit\.[\s\S]*Worker 'Audit' finished \(completed\): all good$/);
    assert.doesNotMatch(told, /The ripple plugin sent a message|This is how Claude Code|ripple-worker-results/);
    assert.equal(bridge.noticeFor("s-cmp", [jobId]), undefined, "agy has the report");
  } finally {
    await pool.close();
    bridge.close();
  }
});

test("a notification joined to Claude Code's summary keeps the summary ahead of the reports when agy cannot reopen its session and the conversation replays (red-team round 3, 2026-12-11)", async () => {
  const bridge = new WorkerBridge();
  const { jobId } = bridge.start("s-lost", { description: "Audit", task: "x" }, bridge.sessionSignal("s-lost"));
  bridge.poll("s-lost");
  bridge.claim(jobId, "s-lost");
  bridge.complete(jobId, "s-lost", { ok: true, status: "completed", text: "all good" });
  const offered = bridge.poll("s-lost").deliver!.text;
  const wire = `The ripple plugin sent a message:\n${offered}\n\nThis is how Claude Code surfaces a prompt a plugin submits between turns — it starts this turn in the user's place. Address the message above.`;
  const summary = "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary: agy delegated an audit.";
  const joined = { role: "user", content: [{ type: "text", text: summary }, { type: "text", text: wire }] };
  const cwd = workdir();
  const store = new BindingStore(bindingsFile(home));
  const pool = new AgyPool(store, { idleMs: 60_000, maxIdle: 8 });
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, log, pool, { timings: FAST, workers: bridge });
  let first: Awaited<ReturnType<typeof serve>>;
  try {
    first = await serve(adapter, makeRequest(cwd, "hello"), { who: { session: "s-lost" } });
    assert.equal(first.outcome.status, 200, first.text);
  } finally {
    await pool.close();
  }
  // agy no longer has the session (a restart, then resume and load both refused): the conversation replays fresh.
  const logged = () => fs.readFileSync(path.join(state, "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { prompt?: string; sessionId?: string });
  const lostId = logged().filter((e) => e.prompt !== undefined).at(-1)!.sessionId!;
  fs.writeFileSync(path.join(state, `lose-${lostId}`), "");
  const pool2 = new AgyPool(new BindingStore(bindingsFile(home)), { idleMs: 60_000, maxIdle: 8 });
  const adapter2 = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, log, pool2, { timings: FAST, workers: bridge });
  try {
    const out = await serve(adapter2, { ...makeRequest(cwd, ""), messages: [joined] }, { who: { session: "s-lost" } });
    assert.equal(out.outcome.status, 200, out.text);
    assert.match(out.outcome.note ?? "", /replaying/);
    const told = logged().filter((e) => e.prompt !== undefined).at(-1)!;
    assert.notEqual(told.sessionId, lostId, "a fresh session");
    assert.match(told.prompt!, /agy delegated an audit\.[\s\S]*Worker 'Audit' finished \(completed\): all good/, "the summary, then the report");
    assert.doesNotMatch(told.prompt!, /The ripple plugin sent a message|This is how Claude Code|ripple-worker-results/);
    assert.equal(bridge.noticeFor("s-lost", [jobId]), undefined, "agy has the report");
  } finally {
    await pool2.close();
    bridge.close();
  }
});

test("the session's end cancels its workers and drops its undelivered reports; a turn's end does not", async () => {
  const bridge = new WorkerBridge();
  const life = bridge.sessionSignal("s-end");
  const { jobId } = bridge.start("s-end", { description: "Long", task: "x" }, life);
  const { jobId: done } = bridge.start("s-end", { description: "Quick", task: "y" }, life);
  bridge.poll("s-end");
  assert.equal(bridge.claim(jobId, "s-end"), "claimed");
  assert.equal(bridge.claim(done, "s-end"), "claimed");
  bridge.complete(done, "s-end", { ok: true, status: "completed", text: "ok" });
  assert.ok(bridge.poll("s-end").deliver);
  assert.equal(bridge.endSession("s-end"), 1);
  const after = bridge.poll("s-end", [jobId]);
  assert.deepEqual(after.cancelled, [jobId]);
  assert.equal(after.deliver, undefined);
  assert.equal(bridge.hasInflight("s-end"), false);
  bridge.close();
});

test("Plan mode denies edit tools while allowing ripple worker MCP; subagents and compactions never get worker MCP", async () => {
  const dir = workdir();
  const bridge = new WorkerBridge();
  const pool = new AgyPool(new BindingStore(bindingsFile(home)), { idleMs: 60_000, maxIdle: 8 });
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, log, pool, { timings: FAST, workers: bridge });
  const stopMod = startFakeMod(bridge, "s-plan", async (job) => ({ ok: true, status: "completed", text: `PLAN_OK:${job.description}` }));

  try {
    // Plan mode turn: edit permission denied (`no`), worker MCP allowed (`yes`)
    const planReq = makeRequest(dir, "delegate plan", {
      system: [
        { type: "text", text: `# Environment\n - Primary working directory: ${dir}` },
        { type: "text", text: "Plan mode is active. The user indicated that they do not want you to execute yet." },
      ],
    });
    const planRes = await serve(adapter, planReq, { who: { session: "s-plan" } });
    assert.equal(planRes.outcome.status, 200);
    assert.match(planRes.text, /edit=no/);
    assert.match(planRes.text, /PLAN_OK:Review patch/);

    // Subagent turn: NO MCP attached
    const subRes = await serve(adapter, makeRequest(dir, "delegate worker"), { who: { session: "s-plan", agentId: "sub-1", conversation: "c-sub" } });
    assert.equal(subRes.outcome.status, 200);
    assert.equal(subRes.text, "NO_MCP");

    // Compaction turn: NO MCP attached (the person's /compact argument is the scripted agent's scenario:
    // it is the one part of Claude Code's instruction agy is given, and it comes last).
    const compRes = await serve(adapter, makeRequest(dir, "Summarise.\n\nAdditional Instructions:\ndelegate worker"), { who: { session: "s-plan", compaction: true } });
    assert.equal(compRes.outcome.status, 200);
    // The scripted answer holds no <summary> block, so agy is asked once more for the note (no MCP either time);
    // Claude Code gets the second answer alone.
    assert.equal(compRes.text, "NO_MCP");
  } finally {
    stopMod();
    await pool.close();
    bridge.close();
  }
});

test("Watchdog does not abort a turn while a delegated worker is actively running", async () => {
  const dir = workdir();
  const bridge = new WorkerBridge();
  const pool = new AgyPool(new BindingStore(bindingsFile(home)), { idleMs: 60_000, maxIdle: 8 });
  // Very short 150ms watchdog; worker runs 350ms (> 2x watchdogMs)
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, log, pool, {
    timings: { ...FAST, watchdogMs: 150 },
    workers: bridge,
  });
  const stopMod = startFakeMod(bridge, "s-slow", async () => {
    await new Promise((r) => setTimeout(r, 350));
    return { ok: true, status: "completed", text: "LONG_WORKER_DONE" };
  });
  try {
    const res = await serve(adapter, makeRequest(dir, "delegate worker"), { who: { session: "s-slow" } });
    assert.equal(res.outcome.status, 200);
    assert.match(res.text, /LONG_WORKER_DONE/);
  } finally {
    stopMod();
    await pool.close();
    bridge.close();
  }
});

test("Admin /api/mod/worker-jobs endpoints validate requests, enforce same-origin, and bridge results", async () => {
  const bridge = new WorkerBridge();
  const admin = await startAdmin({
    config: () => ({ ...DEFAULTS, admin: { ...DEFAULTS.admin, port: 0 } }),
    configErrors: () => [],
    configFile: path.join(home, "config.json"),
    log,
    stats: () => ({ inFlight: 0, messagesInFlight: 0, started: Date.now(), completed: 0, failed: 0 }),
    health: () => 0,
    version: "0.0.0-test",
    requests: new RequestLog(path.join(home, "logs", "requests.jsonl")),
    workerBridge: bridge,
  });
  const base = `http://127.0.0.1:${admin.port}`;
  try {
    // Cross-site blocked
    const cross = await fetch(`${base}/api/mod/worker-jobs?session=s1`, { headers: { "sec-fetch-site": "cross-site" } });
    assert.equal(cross.status, 403);

    // Invalid session -> 400
    const badPoll = await fetch(`${base}/api/mod/worker-jobs`);
    assert.equal(badPoll.status, 400);

    // Enqueue -> poll -> claim -> result
    const running = bridge.run("s1", { description: "Check tests", task: "Run suite" }, new AbortController().signal);
    const pollRes = await fetch(`${base}/api/mod/worker-jobs?session=s1`);
    assert.equal(pollRes.status, 200);
    const pollData = await pollRes.json() as { jobs: WorkerJobOffer[]; cancelled: string[] };
    assert.equal(pollData.jobs.length, 1);
    const jobId = pollData.jobs[0]!.jobId;

    const claim1 = await fetch(`${base}/api/mod/worker-jobs/claim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jobId, session: "s1" }),
    });
    assert.equal(claim1.status, 200);
    // A newer mod's progress marks: `<jobId>:<tool-call count>`; anything else is refused.
    assert.equal((await fetch(`${base}/api/mod/worker-jobs?session=s1&active=${jobId}&progress=${jobId}:12`)).status, 200);
    assert.equal((await fetch(`${base}/api/mod/worker-jobs?session=s1&progress=${jobId}:x`)).status, 400);
    assert.equal((await fetch(`${base}/api/mod/worker-jobs?session=s1&progress=nope:1`)).status, 400);
    // A newer mod's agents (`<jobId>:<agent id>`) are read into the bridge; an unreadable item is skipped, never refused.
    const polls: unknown[] = [];
    const poll = bridge.poll.bind(bridge);
    bridge.poll = (...args: Parameters<WorkerBridge["poll"]>) => { polls.push([...(args[3] ?? new Map())]); return poll(...args); };
    assert.equal((await fetch(`${base}/api/mod/worker-jobs?session=s1&active=${jobId}&agents=${jobId}:ag-9,bad:item`)).status, 200);
    bridge.poll = poll;
    assert.deepEqual(polls, [[[jobId, "ag-9"]]]);
    const claim2 = await fetch(`${base}/api/mod/worker-jobs/claim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jobId, session: "s1" }),
    });
    assert.equal(claim2.status, 409);

    const resPost = await fetch(`${base}/api/mod/worker-jobs/result`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jobId, session: "s1", ok: true, status: "completed", text: "Suite green", model: "gpt-6.1-sol@high" }),
    });
    assert.equal(resPost.status, 200);
    const outcome = await running;
    assert.equal(outcome.ok, true);
    assert.equal(outcome.text, "Suite green");
    assert.equal(outcome.model, "gpt-6.1-sol@high");
    // A later report of the same agent (it woke when background work of its own ended) is accepted and given to
    // agy as a report of its own; one from another agent, or another session, is not (2026-12-11).
    const later = (body: Record<string, unknown>) => fetch(`${base}/api/mod/worker-jobs/result`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jobId, ok: true, status: "completed", ...body }) });
    assert.equal((await later({ session: "s1", text: "Not mine", agentId: "ag-other", followUp: 1 })).status, 409);
    assert.equal((await later({ session: "s2", text: "Wrong session", agentId: "ag-9", followUp: 1 })).status, 409);
    // The mod's retry of the original report (its answer lost) is no later report: 409, nothing told
    // (red-team 2026-12-11: it was told again as a later one).
    assert.equal((await later({ session: "s1", text: "Suite green", agentId: "ag-9" })).status, 409);
    assert.equal((await later({ session: "s1", text: "Build finished: APK at out/app.apk", agentId: "ag-9", followUp: 1 })).status, 200);
    // The same follow-up again (the mod's retry after a lost answer): acknowledged, told once.
    assert.equal((await later({ session: "s1", text: "Build finished: APK at out/app.apk", agentId: "ag-9", followUp: 1 })).status, 200);
    const told = bridge.poll("s1").deliver?.text ?? "";
    assert.match(told, /Worker 'Check tests' sent a later report after its earlier one \(completed\): Build finished: APK at out\/app\.apk/);
    assert.equal(told.match(/sent a later report/g)?.length, 1, told);
    assert.doesNotMatch(told, /Not mine|Wrong session|Suite green/);
    // An interim report for a job no longer running is refused.
    assert.equal((await later({ session: "s1", text: "Waiting.", agentId: "ag-9", interim: true })).status, 409);
    // The session's end keeps the documents staged for agy in it: Resume switching ends a session the person
    // comes back to (red-team round 2, 2026-12-11). They go a week after their last use.
    const ending = `s-end-${process.pid}-${Date.now()}`;
    const [staged] = saveDocuments([{ mediaType: "application/pdf", data: Buffer.from("%PDF-1.4 end") }], ending);
    assert.ok(fs.existsSync(staged!));
    const end = await fetch(`${base}/api/mod/worker-jobs/end`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session: ending }) });
    assert.equal(end.status, 200);
    assert.ok(fs.existsSync(staged!), "kept past the session's end");
    fs.rmSync(attachmentsDirOf(ending), { recursive: true, force: true });
  } finally {
    admin.close();
    bridge.close();
  }
});

test("a notification the engine holds is not offered again until it is dropped, nor once read, whatever model ran it; an agy turn reading it still tells agy (red-team 2026-12-11, round 2)", async () => {
  const bridge = new WorkerBridge({ offerAgainMs: 0 });
  const admin = await startAdmin({
    config: () => ({ ...DEFAULTS, admin: { ...DEFAULTS.admin, port: 0 } }),
    configErrors: () => [],
    configFile: path.join(home, "config.json"),
    log,
    stats: () => ({ inFlight: 0, messagesInFlight: 0, started: Date.now(), completed: 0, failed: 0 }),
    health: () => 0,
    version: "0.0.0-test",
    requests: new RequestLog(path.join(home, "logs", "requests.jsonl")),
    workerBridge: bridge,
  });
  const base = `http://127.0.0.1:${admin.port}`;
  const finish = (session: string, description: string): string => {
    const { jobId } = bridge.start(session, { description, task: "x" }, bridge.sessionSignal(session));
    bridge.poll(session);
    bridge.claim(jobId, session);
    bridge.complete(jobId, session, { ok: true, status: "completed", text: `REPORT:${description}` });
    return jobId;
  };
  const ack = (session: string, jobs: unknown) => fetch(`${base}/api/mod/worker-jobs/delivered`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session, jobs }) });
  const pool = new AgyPool(new BindingStore(bindingsFile(home)), { idleMs: 60_000, maxIdle: 8 });
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, log, pool, { timings: FAST, workers: bridge });
  try {
    // agy delegated; the person switched to Claude; the worker finished. The mod's submit ran on Claude.
    const onClaude = finish("s-sw", "Audit");
    const offered = bridge.poll("s-sw").deliver!;
    assert.ok(offered);
    assert.equal((await ack("s-sw", ["nope"])).status, 400);
    assert.equal((await ack("s-sw", [onClaude])).status, 200);
    // While the engine holds it, not offered again, not under a new key either (offerAgainMs 0).
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(bridge.poll("s-sw", [], new Map(), new Map(), [onClaude]).deliver, undefined);
    assert.equal(bridge.poll("s-sw", [], new Map(), new Map(), [onClaude]).waiting, undefined);
    assert.equal(bridge.dueForSteer("s-sw"), undefined, "not steered into a later agy turn either");
    // Accepted is not read: the engine dropped it from its queue (an Esc), the mod no longer holds it, offered again.
    assert.ok(bridge.poll("s-sw", [], new Map(), new Map(), []).deliver);
    // Read once a request carries it (the proxy's word, whatever model answers): never offered again.
    bridge.submitted("s-sw", [onClaude]);
    assert.equal(bridge.poll("s-sw", [], new Map(), new Map(), []).deliver, undefined);

    // On agy: the engine took the mod's message (acknowledged), then agy's turn reads it and is told the report.
    const onAgy = finish("s-agy", "Review");
    const text = bridge.poll("s-agy").deliver!.text;
    assert.equal((await ack("s-agy", [onAgy])).status, 200);
    const cwd = workdir();
    const out = await serve(adapter, makeRequest(cwd, `The ripple plugin sent a message: ${text}`), { who: { session: "s-agy" } });
    assert.equal(out.outcome.status, 200, out.text);
    assert.doesNotMatch(out.outcome.note ?? "", /already given/);
    const logged = fs.readFileSync(path.join(state, "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { prompt?: string });
    assert.match(logged.filter((e) => e.prompt !== undefined).at(-1)!.prompt!, /Worker 'Review' finished \(completed\): REPORT:Review/);
    assert.equal(bridge.noticeFor("s-agy", [onAgy]), undefined, "delivered once agy took it in");
  } finally {
    await pool.close();
    admin.close();
    bridge.close();
  }
});

test("a wait_workers response lost on its way to agy does not use up the report: the retry gets it", async () => {
  const bridge = new WorkerBridge({ noModGraceMs: 200 });
  const mcp = await openWorkerMcp({ bridge, session: "s-lost", cwd: "/work", waitMs: 2_000 });
  const turn = new AbortController();
  mcp.setTurn({ signal: turn.signal });
  let finish!: () => void;
  const finished = new Promise<void>((r) => { finish = r; });
  const stopMod = startFakeMod(bridge, "s-lost", async (job) => {
    await finished;
    return { ok: true, status: "completed", text: `REPORT:${job.description}` };
  });
  const rpc = async (params: Record<string, unknown>, signal?: AbortSignal) => {
    const r = await fetch(mcp.config.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }), ...(signal ? { signal } : {}) });
    return r.json() as Promise<{ result?: { content?: { text: string }[]; isError?: boolean } }>;
  };
  try {
    const started = bridge.start("s-lost", { description: "Audit", task: "Audit it" }, turn.signal);
    // agy's wait call goes away just as the worker finishes: its response is never read.
    const lost = new AbortController();
    const first = rpc({ name: "wait_workers", arguments: { job_ids: [started.jobId] } }, lost.signal).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 50));
    finish();
    await started.promise;
    lost.abort();
    await first;
    const retried = await rpc({ name: "wait_workers", arguments: { job_ids: [started.jobId] } });
    assert.equal(retried.result?.isError, false);
    assert.match(retried.result?.content?.[0]?.text ?? "", /REPORT:Audit/);
  } finally {
    stopMod();
    mcp.close();
    bridge.close();
  }
});

test("a report that finishes while agy waits on another is on disk at once, and an Esc or a restart leaves it for the notification (red-team 2026-12-11)", async () => {
  const file = path.join(home, "workers.json");
  const bridge = new WorkerBridge({ noModGraceMs: 2_000, file });
  const mcp = await openWorkerMcp({ bridge, session: "s-esc", cwd: "/work", waitMs: 5_000, delegateWaitMs: 5_000 });
  const turn = new AbortController();
  mcp.setTurn({ signal: turn.signal });
  let releaseB!: () => void;
  const bDone = new Promise<void>((r) => { releaseB = r; });
  const stopMod = startFakeMod(bridge, "s-esc", async (job) => {
    if (job.description === "B") await bDone;
    return { ok: true, status: "completed", text: `REPORT:${job.description}` };
  });
  const call = fetch(mcp.config.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "delegate_workers", arguments: { workers: [{ description: "A", task: "a" }, { description: "B", task: "b" }] } } }) })
    .then((r) => r.json() as Promise<{ result?: { content?: { text: string }[] } }>);
  try {
    // A finishes while agy's call still waits on B.
    const until = Date.now() + 3_000;
    while (Date.now() < until && !fs.existsSync(file)) await new Promise((r) => setTimeout(r, 10));
    let kept: { undelivered?: { jobId: string; description: string }[] } = {};
    while (Date.now() < until) {
      kept = JSON.parse(fs.readFileSync(file, "utf8"));
      if (kept.undelivered?.some((item) => item.description === "A")) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(kept.undelivered?.some((item) => item.description === "A"), "A's report is on disk while the wait is on");
    assert.equal(bridge.poll("s-esc").deliver, undefined, "not offered while the wait that will return it is on");
    // A router restart now: the next router offers A.
    fs.copyFileSync(file, `${file}.copy`);
    const next = new WorkerBridge({ file: `${file}.copy` });
    assert.match(next.poll("s-esc").deliver?.text ?? "", /Worker 'A' finished \(completed\): REPORT:A/);
    next.close();
    // The person presses Esc: the wait ends, its answer may go out, but agy's turn is over; A is for the notification.
    turn.abort(new Error("the person stopped the turn"));
    await call;
    assert.match(bridge.poll("s-esc").deliver?.text ?? "", /Worker 'A' finished \(completed\): REPORT:A/);
    // A wait whose answer goes out in a turn still on hands its reports over.
    const jobB = JSON.parse(fs.readFileSync(file, "utf8")).jobs?.[0]?.offer?.jobId as string | undefined;
    assert.ok(jobB, "B still runs");
    releaseB();
    const untilB = Date.now() + 2_000;
    while (bridge.hasInflight("s-esc") && Date.now() < untilB) await new Promise((r) => setTimeout(r, 10));
    const turn2 = new AbortController();
    mcp.setTurn({ signal: turn2.signal });
    {
      const waited = await fetch(mcp.config.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "wait_workers", arguments: { job_ids: [jobB] } } }) })
        .then((r) => r.json() as Promise<{ result?: { content?: { text: string }[] } }>);
      assert.match(waited.result?.content?.[0]?.text ?? "", /REPORT:B/);
    }
    const offered = bridge.poll("s-esc").deliver?.text ?? "";
    assert.match(offered, /Worker 'A'/);
    assert.doesNotMatch(offered, /Worker 'B'/, "B was handed over by the wait");
  } finally {
    stopMod();
    mcp.close();
    bridge.close();
  }
});

test("isWorkerMcpPermission matches only ripple worker MCP calls", () => {
  assert.equal(isWorkerMcpPermission({
    sessionId: "s",
    options: [],
    toolCall: { toolCallId: "1", title: "MCP Tool delegate_worker", rawInput: { ServerName: "ripple", ToolName: "delegate_worker" } },
  }), true);
  assert.equal(isWorkerMcpPermission({
    sessionId: "s",
    options: [],
    toolCall: { toolCallId: "2", title: "MCP Tool delegate_workers", rawInput: { ServerName: "ripple", ToolName: "delegate_workers" } },
  }), true);
  assert.equal(isWorkerMcpPermission({
    sessionId: "s",
    options: [],
    toolCall: { toolCallId: "2b", title: "MCP Tool wait_workers", rawInput: { ServerName: "ripple", ToolName: "wait_workers" } },
  }), true);
  assert.equal(isWorkerMcpPermission({
    sessionId: "s",
    options: [],
    toolCall: { toolCallId: "3", title: "Write secret.txt", rawInput: { Path: "/etc/hosts" } },
  }), false);
});

test("openWorkerMcp returns running job_ids at waitMs; a legacy wait_workers answers at once and never holds the turn (2026-12-11)", async () => {
  const bridge = new WorkerBridge({ noModGraceMs: 200 });
  const mcp = await openWorkerMcp({ bridge, session: "s-long", cwd: "/work", waitMs: 60 });
  const turn = new AbortController();
  mcp.setTurn({ signal: turn.signal });
  const stopMod = startFakeMod(bridge, "s-long", async (job) => {
    const delay = job.description === "Fast" ? 15 : 140;
    await new Promise((r) => setTimeout(r, delay));
    return { ok: true, status: "completed", text: `done:${job.description}`, model: "gpt-6.2-sol@high" };
  });
  const rpc = async (method: string, params: Record<string, unknown> = {}) => {
    const r = await fetch(mcp.config.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return r.json() as Promise<{ result?: { content?: { text: string }[]; isError?: boolean }; error?: { code: number; message: string } }>;
  };
  try {
    // 1. Start 2 workers (15ms fast, 140ms slow) with 60ms wait slice -> returns Fast completed + Slow running
    const first = await rpc("tools/call", {
      name: "delegate_workers",
      arguments: {
        workers: [
          { description: "Fast", task: "Quick check", tier: "light" },
          { description: "Slow", task: "Deep review", tier: "hard" },
        ],
      },
    });
    assert.equal(first.result?.isError, false);
    const firstText = first.result?.content?.[0]?.text ?? "";
    assert.match(firstText, /\[Fast\] \(status: completed/);
    assert.match(firstText, /done:Fast/);
    assert.match(firstText, /\[Slow\] \(status: running \| job_id: (wk_[0-9a-f]+)/);
    const jobId = /job_id: (wk_[0-9a-f]+)/.exec(firstText)![1]!;
    // Slow worker is STILL alive and NOT cancelled after the first MCP call returned
    assert.equal(bridge.hasInflight("s-long"), true);
    assert.deepEqual(bridge.poll("s-long", [jobId]).cancelled, []);

    // `wait_workers` is no longer listed (agy held its turn open on it: router.log 12-11 09:37:32/09:38:03).
    const listed = await rpc("tools/list");
    assert.deepEqual((listed.result as unknown as { tools: { name: string }[] }).tools.map((t) => t.name), ["delegate_worker", "delegate_workers", "stop_workers"]);
    // 2. A session that still calls it gets the state at once, told to end its turn: nothing waits.
    const t0 = Date.now();
    const early = await rpc("tools/call", { name: "wait_workers", arguments: { job_ids: [jobId] } });
    const earlyText = early.result?.content?.[0]?.text ?? "";
    assert.ok(Date.now() - t0 < 40, `answered at once (${Date.now() - t0} ms)`);
    assert.match(earlyText, /\[Slow\] \(status: running/);
    assert.match(earlyText, /end your turn now/);
    assert.doesNotMatch(earlyText, /wait_workers/);
    assert.equal(mcp.hasInflight(), false, "a running worker holds no call open");
    // Once it finished, the same call returns its report.
    const until = Date.now() + 2_000;
    while (bridge.hasInflight("s-long") && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
    const waited = await rpc("tools/call", { name: "wait_workers", arguments: { job_ids: [jobId] } });
    const waitedText = waited.result?.content?.[0]?.text ?? "";
    assert.equal(waited.result?.isError, false);
    assert.match(waitedText, /\[Slow\] \(status: completed/);
    assert.match(waitedText, /done:Slow/);
    assert.equal(bridge.hasInflight("s-long"), false);

    // 3. A retried wait for an already-reported job gets its report again (the first response may have
    // been lost on its way to agy); an unknown job_id reports missing cleanly.
    const again = await rpc("tools/call", { name: "wait_workers", arguments: { job_ids: [jobId] } });
    assert.equal(again.result?.isError, false);
    assert.match(again.result?.content?.[0]?.text ?? "", /done:Slow/);
    const missing = await rpc("tools/call", { name: "wait_workers", arguments: { job_ids: ["wk_0000000000000000"] } });
    assert.equal(missing.result?.isError, true);
    assert.match(missing.result?.content?.[0]?.text ?? "", /status: missing/);

    // 4. Worker that finishes during the gap between delegate_worker returning and wait_workers arriving is still collected
    const gapCall = await rpc("tools/call", { name: "delegate_worker", arguments: { description: "Slow", task: "Gap test", tier: "hard" } });
    const gapText = gapCall.result?.content?.[0]?.text ?? "";
    const gapId = /job_id: (wk_[0-9a-f]+)/.exec(gapText)![1]!;
    const untilGap = Date.now() + 2_000;
    while (bridge.hasInflight("s-long") && Date.now() < untilGap) await new Promise((r) => setTimeout(r, 10));
    const collected = await rpc("tools/call", { name: "wait_workers", arguments: { job_ids: [gapId] } });
    assert.equal(collected.result?.isError, false);
    assert.match(collected.result?.content?.[0]?.text ?? "", /done:Slow/);

    // 5. The turn's end leaves a running worker running (a background agent, 2026-12-11); the session's
    // end (the person's /clear, or the session closing) cancels it, reported in poll().cancelled.
    const abortCall = await rpc("tools/call", { name: "delegate_worker", arguments: { description: "Slow", task: "Abort test" } });
    const abortId = /job_id: (wk_[0-9a-f]+)/.exec(abortCall.result?.content?.[0]?.text ?? "")![1]!;
    turn.abort(new Error("turn ended"));
    assert.deepEqual(bridge.poll("s-long", [abortId]).cancelled, []);
    assert.equal(bridge.hasInflight("s-long"), true);
    assert.equal(bridge.endSession("s-long"), 1);
    assert.deepEqual(bridge.poll("s-long", [abortId]).cancelled, [abortId]);
  } finally {
    stopMod();
    mcp.close();
    bridge.close();
  }
});

test("eagerDelegation detects ClaudeRipple eager notes from reminder, system channel, or trailing context block without matching plain user text", () => {
  const baseNote = "ClaudeRipple: delegate everything except judgment and final review to ripple:auto.";
  const modeNote = "ClaudeRipple mode Burn GPT: delegate everything except judgment and final review to ripple:auto.";

  // 1. `<system-reminder>` on newest user message (Base + named mode)
  assert.deepEqual(
    eagerDelegation({ messages: [{ role: "user", content: [{ type: "text", text: "Fix auth.ts" }, { type: "text", text: `<system-reminder>${baseNote}</system-reminder>` }] }] }),
    {},
  );
  assert.deepEqual(
    eagerDelegation({ messages: [{ role: "user", content: [{ type: "text", text: `<system-reminder>\n${modeNote}\n</system-reminder>\nRefactor router` }] }] }),
    { mode: "Burn GPT" },
  );

  // 2. Trailing or preceding adjacent `role: "system"` message (Claude Code 2.1.339 system channel)
  assert.deepEqual(
    eagerDelegation({ messages: [{ role: "user", content: "Build feature" }, { role: "system", content: modeNote }] }),
    { mode: "Burn GPT" },
  );
  assert.deepEqual(
    eagerDelegation({ messages: [{ role: "system", content: baseNote }, { role: "user", content: "Build feature" }] }),
    {},
  );

  // 3. Standalone trailing unwrapped context block (index > 0) — detected AND stripped from extractTask
  const trailing = [{ role: "user", content: [{ type: "text", text: "Check tests" }, { type: "text", text: baseNote }] }];
  assert.deepEqual(eagerDelegation({ messages: trailing }), {});
  assert.equal(extractTask(trailing), "Check tests");

  // 4. Plain user-typed text does NOT trigger eager delegation and is NOT stripped
  assert.equal(eagerDelegation({ messages: [{ role: "user", content: baseNote }] }), undefined);
  assert.equal(extractTask([{ role: "user", content: baseNote }]), baseNote);
  assert.equal(eagerDelegation({ messages: [{ role: "user", content: [{ type: "text", text: baseNote }] }] }), undefined);

  // 5. Earlier turn's `role: "system"` message does NOT carry over once eager is turned off
  assert.equal(
    eagerDelegation({
      messages: [
        { role: "user", content: "turn 1" },
        { role: "system", content: baseNote },
        { role: "assistant", content: "done 1" },
        { role: "user", content: "turn 2" },
        { role: "system", content: "# Environment\nYou have been invoked in the following environment:\n - Primary working directory: /tmp" },
      ],
    }),
    undefined,
  );

  // Prompt formatting
  assert.equal(
    eagerDelegationPrompt({}),
    "[ClaudeRipple: the person wants you to delegate. Hand multi-file implementation, research across several files, mechanical edits and independent reviews to the ripple worker tools (`delegate_worker` for one task, `delegate_workers` for independent tasks in parallel), each with a self-contained brief and a check you can verify. Workers run in the background and each report comes to you as a new message: once they are under way, tell the person what is running and end your turn. Keep judgment, small edits and the final review of what the workers return for yourself. Do it yourself too when a handful of tool calls settle it, such as reading a log, a lookup whose place you know, a one-place change or a quick check: a worker costs a brief, a cold start and a wait, more than such work takes. Also keep work that rests on this conversation, such as a handoff document, a summary of this session or an answer about what was said or decided here: a worker sees only its brief, never this conversation. Delegate only through these tools: they follow the worker rules the person set. Do not start subagents of your own.]",
  );
  assert.equal(
    eagerDelegationPrompt({ mode: "Burn GPT" }),
    "[ClaudeRipple mode Burn GPT: the person wants you to delegate. Hand multi-file implementation, research across several files, mechanical edits and independent reviews to the ripple worker tools (`delegate_worker` for one task, `delegate_workers` for independent tasks in parallel), each with a self-contained brief and a check you can verify. Workers run in the background and each report comes to you as a new message: once they are under way, tell the person what is running and end your turn. Keep judgment, small edits and the final review of what the workers return for yourself. Do it yourself too when a handful of tool calls settle it, such as reading a log, a lookup whose place you know, a one-place change or a quick check: a worker costs a brief, a cold start and a wait, more than such work takes. Also keep work that rests on this conversation, such as a handoff document, a summary of this session or an answer about what was said or decided here: a worker sees only its brief, never this conversation. Delegate only through these tools: they follow the worker rules the person set. Do not start subagents of your own.]",
  );
});

/** The newest user message's first block exactly as the Claude app (2.1.335) sends it (bodyripple session f2fb5745, its first request). */
const HOOK_LABELLED_NOTE = "<system-reminder>\nprompt.submit hook additional context: ClaudeRipple: delegate everything except judgment and final review to ripple:auto.\n</system-reminder>";

test("eagerDelegation reads the note after Claude Code's hook label, in the base and the mode form", () => {
  const labelled = (note: string) => [{ role: "user", content: [{ type: "text", text: note }, { type: "text", text: "<system-reminder>\nAs you answer the user's questions, you can use the following context:\n</system-reminder>" }, { type: "text", text: "12월에 질문을 만들어서 등록하자" }] }];
  assert.deepEqual(eagerDelegation({ messages: labelled(HOOK_LABELLED_NOTE) }), {});
  assert.deepEqual(eagerDelegation({ messages: labelled(HOOK_LABELLED_NOTE.replace("ClaudeRipple:", "ClaudeRipple mode Burn GPT:")) }), { mode: "Burn GPT" });
  assert.deepEqual(eagerDelegation({ messages: labelled(HOOK_LABELLED_NOTE.replace("prompt.submit", "UserPromptSubmit")) }), {}, "another hook's label");
  assert.equal(extractTask(labelled(HOOK_LABELLED_NOTE)), "12월에 질문을 만들어서 등록하자", "the note is never the task");
  // A standalone context block with the label (no reminder around it) is detected and dropped too.
  const bare = [{ role: "user", content: [{ type: "text", text: "Check tests" }, { type: "text", text: "prompt.submit hook additional context: ClaudeRipple: delegate everything except judgment and final review to ripple:auto." }] }];
  assert.deepEqual(eagerDelegation({ messages: bare }), {});
  assert.equal(extractTask(bare), "Check tests");
  // The person's own words quoting the label are still not the note.
  assert.equal(eagerDelegation({ messages: [{ role: "user", content: "prompt.submit hook additional context: ClaudeRipple: delegate everything except judgment and final review to ripple:auto." }] }), undefined);
  assert.equal(eagerDelegation({ messages: [{ role: "user", content: [{ type: "text", text: "see: prompt.submit hook additional context: ClaudeRipple: delegate everything except judgment and final review to ripple:auto." }, { type: "text", text: "x" }] }] }), undefined);
});

test("a hook-labelled eager note reaches agy and the start line says eager=1", async () => {
  const dir = workdir();
  const bridge = new WorkerBridge();
  const lines: string[] = [];
  class Captured extends Logger {
    override line(level: "info" | "warn" | "error", msg: string): void {
      lines.push(msg);
    }
  }
  const pool = new AgyPool(new BindingStore(bindingsFile(home)), { idleMs: 60_000, maxIdle: 8 });
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, new Captured(null, 1e6, 1, false), pool, { timings: FAST, workers: bridge });
  try {
    const msg1 = { role: "user", content: [{ type: "text", text: HOOK_LABELLED_NOTE }, { type: "text", text: "Audit auth" }] };
    const r1 = await serve(adapter, makeRequest(dir, "", { messages: [msg1] }), { who: { session: "s-label" } });
    assert.equal(r1.outcome.status, 200);
    const r2 = await serve(adapter, makeRequest(dir, "", { messages: [msg1, { role: "assistant", content: r1.text }, { role: "user", content: "Follow up" }] }), { who: { session: "s-label" } });
    assert.equal(r2.outcome.status, 200);
    const starts = lines.filter((line) => /: start /.test(line));
    assert.equal(starts.length, 2);
    assert.match(starts[0]!, / eager=1 /);
    assert.doesNotMatch(starts[1]!, /eager=/);
    const prompts = fs.readFileSync(path.join(state, "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { prompt?: string }).filter((entry) => typeof entry.prompt === "string").map((entry) => entry.prompt!);
    assert.match(prompts[0]!, /^\[ClaudeRipple: the person wants you to delegate\./);
    assert.match(prompts[0]!, /Audit auth$/);
    assert.ok(!prompts[0]!.includes("hook additional context"), "Claude Code's label never reaches agy");
    assert.equal(prompts[1], "Follow up");
  } finally {
    await pool.close();
    bridge.close();
  }
});

test("Main session forwards eager delegation directive to agy, keeps warm continuity across toggles, and skips subagents", async () => {
  const dir = workdir();
  const bridge = new WorkerBridge();
  const pool = new AgyPool(new BindingStore(bindingsFile(home)), { idleMs: 60_000, maxIdle: 8 });
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, log, pool, {
    timings: FAST,
    workers: bridge,
  });
  const modeNote = "ClaudeRipple mode Burn GPT: delegate everything except judgment and final review to ripple:auto.";
  const readPrompts = () =>
    fs.readFileSync(path.join(state, "log.jsonl"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { prompt?: string })
      .filter((entry) => typeof entry.prompt === "string")
      .map((entry) => entry.prompt!);

  try {
    // Turn 1: Main session with eager Mode note -> agy receives orchestrator directive
    const msg1 = { role: "user", content: [{ type: "text", text: "Audit auth" }, { type: "text", text: `<system-reminder>${modeNote}</system-reminder>` }] };
    const r1 = await serve(adapter, makeRequest(dir, "", { messages: [msg1] }), { who: { session: "s-eager" } });
    assert.equal(r1.outcome.status, 200);
    const info1 = JSON.parse(r1.text) as { sessionId: string; turns: number; replay: boolean };

    // Turn 2: Eager turned OFF -> warm session continues with NO replay and NO directive
    const msg2 = { role: "user", content: "Follow up normally" };
    const r2 = await serve(
      adapter,
      makeRequest(dir, "", { messages: [msg1, { role: "assistant", content: r1.text }, msg2] }),
      { who: { session: "s-eager" } },
    );
    assert.equal(r2.outcome.status, 200);
    const info2 = JSON.parse(r2.text) as { sessionId: string; turns: number; replay: boolean };
    assert.equal(info2.sessionId, info1.sessionId);
    assert.equal(info2.turns, 2);
    assert.equal(info2.replay, false);

    // Subagent with eager note -> NO worker MCP attached, so NO directive prepended
    const rSub = await serve(
      adapter,
      makeRequest(dir, "", { messages: [msg1] }),
      { who: { session: "s-eager", agentId: "worker-1", conversation: "sub-1" } },
    );
    assert.equal(rSub.outcome.status, 200);

    const prompts = readPrompts();
    assert.equal(prompts.length, 3);
    assert.match(prompts[0]!, /^\[ClaudeRipple mode Burn GPT: the person wants you to delegate\. Hand multi-file implementation, research across several files, mechanical edits and independent reviews to the ripple worker tools/);
    assert.match(prompts[0]!, /Audit auth$/);
    assert.equal(prompts[1], "Follow up normally");
    assert.equal(prompts[2], "Audit auth");
  } finally {
    await pool.close();
    bridge.close();
  }
});

test("a worker's later report after its earlier one reaches agy once, across a router restart (saju-app, 2026-12-11 03:44 KST)", async () => {
  const file = path.join(home, "workers.json");
  const bridge = new WorkerBridge({ file });
  try {
    bridge.poll("s-late");
    const { jobId } = bridge.start("s-late", { description: "Build APK", task: "Build it" }, new AbortController().signal);
    assert.equal(bridge.claim(jobId, "s-late", { agentId: "ag-late" }), "claimed");
    assert.equal(bridge.complete(jobId, "s-late", { ok: true, status: "completed", text: "Waiting on that background check.", agentId: "ag-late" }), true);
    const first = bridge.poll("s-late").deliver!;
    assert.match(first.text, /Worker 'Build APK' finished \(completed\): Waiting on that background check\./);
    bridge.delivered("s-late", [jobId]);
    assert.equal(bridge.poll("s-late").deliver, undefined);
    // The worker woke when its build ended and reported again; the router restarts before agy hears of it.
    // Without `followUp` a report for a done job is a retried original: refused.
    assert.equal(bridge.complete(jobId, "s-late", { ok: true, status: "completed", text: "APK and AAB built.", agentId: "ag-late" }), false);
    assert.equal(bridge.complete(jobId, "s-late", { ok: true, status: "completed", text: "APK and AAB built.", agentId: "ag-late" }, { followUp: 1 }), true);
    bridge.close();
    const next = new WorkerBridge({ file });
    try {
      const offered = next.poll("s-late").deliver!;
      assert.match(offered.text, /^<ripple-worker-results jobs="wk_[0-9a-f]{16}">\nWorker 'Build APK' sent a later report after its earlier one \(completed\): APK and AAB built\.\n<\/ripple-worker-results>$/);
      const id = /jobs="(wk_[0-9a-f]{16})"/.exec(offered.text)![1]!;
      assert.notEqual(id, jobId, "under an id of its own");
      // A running agy turn would take it as a steer instead; here it is read once and not offered again.
      assert.deepEqual(next.noticeFor("s-late", [id])?.jobs, [id]);
      next.delivered("s-late", [id]);
      assert.equal(next.poll("s-late").deliver, undefined);
      // The mod's retry of that follow-up after the restart (the sequence number kept on disk): acknowledged, not told again.
      assert.equal(next.complete(jobId, "s-late", { ok: true, status: "completed", text: "APK and AAB built.", agentId: "ag-late" }, { followUp: 1 }), true);
      assert.equal(next.poll("s-late").deliver, undefined);
      // Still known after the restart: one more report is accepted, from that agent only.
      assert.equal(next.complete(jobId, "s-late", { ok: true, status: "completed", text: "x", agentId: "ag-else" }, { followUp: 2 }), false);
      assert.equal(next.complete(jobId, "s-late", { ok: true, status: "completed", text: "Signed.", agentId: "ag-late" }, { followUp: 2 }), true);
      assert.match(next.poll("s-late").deliver?.text ?? "", /sent a later report after its earlier one \(completed\): Signed\./);
      // The session's end forgets it.
      next.endSession("s-late");
      assert.equal(next.complete(jobId, "s-late", { ok: true, status: "completed", text: "y", agentId: "ag-late" }, { followUp: 3 }), false);
    } finally {
      next.close();
    }
  } finally {
    bridge.close();
  }
});

test("a delegated worker still running after the short wait returns running, agy's turn ends without cancelling it, and its report comes as a notification (2026-12-11)", async () => {
  const bridge = new WorkerBridge({ noModGraceMs: 500 });
  const mcp = await openWorkerMcp({ bridge, session: "s-bgw", cwd: "/work", delegateWaitMs: 50 });
  const turn = new AbortController();
  mcp.setTurn({ signal: turn.signal });
  let finish!: () => void;
  const finished = new Promise<void>((r) => { finish = r; });
  const stopMod = startFakeMod(bridge, "s-bgw", async (job) => {
    await finished;
    return { ok: true, status: "completed", text: `REPORT:${job.description}` };
  });
  try {
    const t0 = Date.now();
    const r = await fetch(mcp.config.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "delegate_worker", arguments: { description: "Slow build", task: "Build" } } }) });
    const text = ((await r.json()) as { result?: { content?: { text: string }[] } }).result?.content?.[0]?.text ?? "";
    assert.ok(Date.now() - t0 < 1_000, "only the short wait");
    assert.match(text, /\[Slow build\] \(status: running \| job_id: wk_/);
    assert.match(text, /end your turn now/);
    assert.doesNotMatch(text, /wait_workers/);
    assert.equal(mcp.hasInflight(), false, "no call holds agy's turn open");
    // agy's turn ends: the worker runs on.
    turn.abort(new Error("turn ended"));
    mcp.setTurn(undefined);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(bridge.poll("s-bgw").cancelled, []);
    assert.equal(bridge.hasInflight("s-bgw"), true);
    finish();
    const until = Date.now() + 2_000;
    while (bridge.hasInflight("s-bgw") && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
    assert.match(bridge.poll("s-bgw").deliver?.text ?? "", /Worker 'Slow build' finished \(completed\): REPORT:Slow build/);
  } finally {
    stopMod();
    mcp.close();
    bridge.close();
  }
});

test("an interim report settles nothing; a job then settled without a report of its own (stall, cancel) tells it, also across a restart (red-team 2026-12-11)", async () => {
  const file = path.join(home, "workers-interim.json");
  const bridge = new WorkerBridge({ file, stallMs: 300 });
  try {
    bridge.poll("s-int");
    const { jobId } = bridge.start("s-int", { description: "Build APK", task: "Build it" }, new AbortController().signal);
    assert.equal(bridge.claim(jobId, "s-int", { agentId: "ag-int" }), "claimed");
    assert.equal(bridge.complete(jobId, "s-int", { ok: true, status: "completed", text: "Waiting on that background check.", agentId: "ag-int" }, { interim: true }), true);
    assert.equal(bridge.hasInflight("s-int"), true, "still running");
    assert.equal(bridge.poll("s-int").deliver, undefined, "nothing told yet");
    // The router restarts; the interim text is kept with the job.
    bridge.close();
    const next = new WorkerBridge({ file, stallMs: 300 });
    try {
      next.poll("s-int");
      assert.equal(next.hasInflight("s-int"), true);
      // No progress: the stall settles it, and agy hears the interim report with the stop.
      const until = Date.now() + 3_000;
      while (next.hasInflight("s-int") && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
      const told = next.poll("s-int").deliver?.text ?? "";
      assert.match(told, /Worker 'Build APK' finished \(stopped\): Worker stopped after .* with no progress/);
      assert.match(told, /Its latest report, made while it still waited on background work of its own:\nWaiting on that background check\./);
      // A job cancelled after an interim report resolves with it too.
      const life = new AbortController();
      const second = next.start("s-int", { description: "Lint", task: "Lint it" }, life.signal);
      assert.equal(next.claim(second.jobId, "s-int", { agentId: "ag-int2" }), "claimed");
      assert.equal(next.complete(second.jobId, "s-int", { ok: true, status: "completed", text: "Lint running in the background.", agentId: "ag-int2" }, { interim: true }), true);
      life.abort();
      const outcome = await second.promise;
      assert.equal(outcome.status, "cancelled");
      assert.match(outcome.text, /Lint running in the background\./);
      // The job's own report supersedes an interim one: only the report is told.
      const third = next.start("s-int", { description: "Test", task: "Test it" }, new AbortController().signal);
      assert.equal(next.claim(third.jobId, "s-int", { agentId: "ag-int3" }), "claimed");
      assert.equal(next.complete(third.jobId, "s-int", { ok: true, status: "completed", text: "Tests running.", agentId: "ag-int3" }, { interim: true }), true);
      assert.equal(next.complete(third.jobId, "s-int", { ok: true, status: "completed", text: "Tests green.", agentId: "ag-int3" }), true);
      assert.equal((await third.promise).text, "Tests green.");
    } finally {
      next.close();
    }
  } finally {
    bridge.close();
  }
});

test("an interim report keeps the text with the highest sequence: an older one arriving after a newer one is ignored, also across a restart (red-team round 2, 2026-12-11)", async () => {
  const file = path.join(home, "workers-interim-seq.json");
  const bridge = new WorkerBridge({ file, stallMs: 60_000 });
  try {
    bridge.poll("s-seq");
    const life = new AbortController();
    const { jobId, promise } = bridge.start("s-seq", { description: "Build APK", task: "Build it" }, life.signal);
    assert.equal(bridge.claim(jobId, "s-seq", { agentId: "ag-seq" }), "claimed");
    const interim = (text: string, interimSeq?: number) => bridge.complete(jobId, "s-seq", { ok: true, status: "completed", text, agentId: "ag-seq" }, { interim: true, ...(interimSeq !== undefined ? { interimSeq } : {}) });
    assert.equal(interim("Second.", 2), true);
    // The first one's POST was slow and overtaken: acknowledged, never kept over the newer text.
    assert.equal(interim("First.", 1), true);
    assert.equal(interim("Second again.", 2), true, "the same number again (a retry) changes nothing");
    bridge.close();
    // The router restarts: the number is kept with the text.
    const next = new WorkerBridge({ file, stallMs: 300 });
    try {
      next.poll("s-seq");
      const again = (text: string, interimSeq: number) => next.complete(jobId, "s-seq", { ok: true, status: "completed", text, agentId: "ag-seq" }, { interim: true, interimSeq });
      assert.equal(again("Older.", 1), true);
      assert.equal(again("Third.", 3), true);
      assert.equal(again("Late.", 2), true);
      // No progress: the stall settles the job, and agy hears the interim text with the highest number.
      const until = Date.now() + 3_000;
      while (next.hasInflight("s-seq") && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
      const told = next.poll("s-seq").deliver?.text ?? "";
      assert.match(told, /Its latest report, made while it still waited on background work of its own:\nThird\./);
      assert.doesNotMatch(told, /Second|First|Older|Late/);
    } finally {
      next.close();
    }
    void promise;
    life.abort();
  } finally {
    bridge.close();
  }
});

test("stop_workers (2026-12-14): stops a queued or running worker of this session at once, tells agy no report, and the mod's next poll lists it cancelled", async () => {
  const bridge = new WorkerBridge();
  const mcp = await openWorkerMcp({ bridge, session: "s-stop", cwd: "/work" });
  const rpc = async (method: string, params: Record<string, unknown> = {}) => {
    const r = await fetch(mcp.config.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return r.json() as Promise<{ result?: { content?: { text: string }[]; isError?: boolean }; error?: { code: number; message: string } }>;
  };
  const stop = (job_ids: unknown) => rpc("tools/call", { name: "stop_workers", arguments: { job_ids } });
  try {
    const listed = (await rpc("tools/list")).result as unknown as { tools: { name: string; description: string }[] };
    const tool = listed.tools.find((t) => t.name === "stop_workers");
    assert.ok(tool);
    assert.match(tool.description, /report does not come/);
    assert.match(String((await rpc("initialize")).result && JSON.stringify((await rpc("initialize")).result)), /stop_workers/);

    const life = bridge.sessionSignal("s-stop");
    const { jobId: running } = bridge.start("s-stop", { description: "Run", task: "x" }, life);
    const { jobId: queued } = bridge.start("s-stop", { description: "Queue", task: "y" }, life);
    const { jobId: finished } = bridge.start("s-stop", { description: "Fin", task: "z" }, life);
    const { jobId: other } = bridge.start("s-other", { description: "Other", task: "o" }, bridge.sessionSignal("s-other"));
    assert.equal(bridge.claim(running, "s-stop", { agentId: "a-run" }), "claimed");
    assert.equal(bridge.claim(finished, "s-stop"), "claimed");
    bridge.complete(finished, "s-stop", { ok: true, status: "completed", text: "ok" });
    bridge.delivered("s-stop", [finished]);

    const t0 = Date.now();
    const answer = await stop([running, queued, finished, other, "wk_0000000000000000", running]);
    assert.ok(Date.now() - t0 < 100, "answers at once");
    assert.equal(answer.result?.isError, false);
    const lines = (answer.result?.content?.[0]?.text ?? "").split("\n");
    assert.equal(lines.length, 5, "a repeated id is told once");
    assert.match(lines[0]!, new RegExp(`${running}: stopped`));
    assert.match(lines[1]!, new RegExp(`${queued}: stopped`));
    assert.match(lines[2]!, new RegExp(`${finished}: already finished \\(completed\\)`));
    assert.match(lines[3]!, new RegExp(`${other}: not found`));
    assert.match(lines[4]!, /wk_0000000000000000: not found/);

    // The other session's job is untouched; the stopped ones are told to the mod and settled cancelled.
    assert.equal(bridge.hasInflight("s-other"), true);
    assert.equal(bridge.hasInflight("s-stop"), false);
    const polled = bridge.poll("s-stop", [running, queued]);
    assert.deepEqual([...polled.cancelled].sort(), [running, queued].sort());
    // No report or notice of a stop agy asked for ever comes to agy.
    assert.equal(polled.deliver, undefined);
    assert.equal(polled.waiting, undefined);
    // The worker's late report is refused, and stays unheard.
    assert.equal(bridge.complete(running, "s-stop", { ok: true, status: "completed", text: "late", agentId: "a-run" }), false);
    assert.equal(bridge.poll("s-stop").deliver, undefined);
    const again = await stop([running]);
    assert.match(again.result?.content?.[0]?.text ?? "", /already finished \(cancelled\)/);

    // Bad input.
    for (const bad of [undefined, [], "wk_x", [""], [1], Array.from({ length: 9 }, (_, i) => `wk_${i}`)]) {
      const r = await stop(bad);
      assert.equal(r.error?.code, -32602, JSON.stringify(bad));
    }
  } finally {
    await mcp.close();
    bridge.close();
  }
});

// ---- stop_workers, red-team 2026-12-14 (rounds 1 and 2): launched workers, stops kept over a restart, stops confirmed before reports are dropped ----

const CAN_STOP = ["stop-agents"];
/** The mod's poll as a mod that can end launched agents makes it (`caps=stop-agents`). */
const pollAs = (bridge: WorkerBridge, session: string, caps: readonly string[] = CAN_STOP) => bridge.poll(session, [], new Map(), new Map(), undefined, caps);
/** A notification of a launched worker, as the transcript names it to the bridge (`NotifiedWorker`). */
const noteOf = (noteId: string, ids: { taskId?: string; toolUseId?: string }) => ({ noteId, ...ids });

test("stop_workers on a worker started as a Claude Code agent: answered 'stop requested', never 'stopped'; its agent is named to the mod; its reports are told until the mod says its TaskStop ended it, and only the ones after that are dropped (round 2)", async () => {
  const bridge = new WorkerBridge({ cancelRetentionMs: 150 });
  const mcp = await openWorkerMcp({ bridge, session: "s-launch", cwd: "/work" });
  const rpc = async (method: string, params: Record<string, unknown> = {}) => {
    const r = await fetch(mcp.config.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return r.json() as Promise<{ result?: { content?: { text: string }[]; isError?: boolean } }>;
  };
  const stop = async (job_ids: string[]) => ((await rpc("tools/call", { name: "stop_workers", arguments: { job_ids } })).result?.content?.[0]?.text ?? "").split("\n");
  try {
    bridge.noteLaunch("s-launch", "toolu_agyw_aaaa", "wk_aaaaaaaaaaaaaaaa", "Known");
    bridge.noteLaunchAgent("toolu_agyw_aaaa", "aKnown0000000001");
    bridge.noteLaunch("s-other", "toolu_agyw_bbbb", "wk_bbbbbbbbbbbbbbbb", "Other");
    bridge.noteLaunchAgent("toolu_agyw_bbbb", "aOther0000000001");
    assert.equal(pollAs(bridge, "s-launch").stopAgents, undefined, "nothing to stop before a stop");
    pollAs(bridge, "s-other");

    // A report agy has seen before the stop (the worker paused with background work of its own).
    assert.equal(bridge.launchedWorker("s-launch", noteOf("aKnown0000000001:early", { taskId: "aKnown0000000001", toolUseId: "toolu_agyw_aaaa" }))?.stopped, undefined);

    const lines = await stop(["wk_aaaaaaaaaaaaaaaa", "wk_bbbbbbbbbbbbbbbb"]);
    assert.equal(lines[0], "wk_aaaaaaaaaaaaaaaa: stop requested; the app is ending this worker. Once it has, its report will not come. If the worker had already finished, its report still comes.");
    assert.doesNotMatch(lines[0]!, /: stopped/);
    assert.match(lines[1]!, /^wk_bbbbbbbbbbbbbbbb: not found/);
    assert.deepEqual(pollAs(bridge, "s-launch").stopAgents, ["aKnown0000000001"]);
    assert.equal(pollAs(bridge, "s-other").stopAgents, undefined, "another session's agent is never named");

    // Asked, not confirmed: nothing is dropped (the mod may not end it), whether by the call or by the agent id.
    assert.equal(bridge.launchedWorker("s-launch", noteOf("n-unconfirmed", { toolUseId: "toolu_agyw_aaaa" }))?.stopped, undefined);
    assert.equal(bridge.stopOutcome("s-other", "aKnown0000000001", true), "unknown", "another session's word never counts");
    assert.equal((await stop(["wk_aaaaaaaaaaaaaaaa"]))[0], lines[0], "asked again: still a request");

    // The mod says its TaskStop ended the agent: stopped, no longer listed, and what comes after is dropped.
    assert.equal(bridge.stopOutcome("s-launch", "aKnown0000000001", true), "stopped");
    assert.equal(pollAs(bridge, "s-launch").stopAgents, undefined);
    assert.equal((await stop(["wk_aaaaaaaaaaaaaaaa"]))[0], "wk_aaaaaaaaaaaaaaaa: stopped. Its report will not come.");
    assert.equal(bridge.launchedWorker("s-launch", noteOf("n-after", { toolUseId: "toolu_agyw_aaaa" }))?.stopped, true);
    assert.equal(bridge.launchedWorker("s-launch", noteOf("n-after2", { taskId: "aKnown0000000001" }))?.stopped, true);
    assert.equal(bridge.launchedWorker("s-other", noteOf("n-after", { toolUseId: "toolu_agyw_bbbb" }))?.stopped, undefined);
    // What agy could already have (read before the stop was confirmed) stays its own, in a replay or a compaction.
    assert.equal(bridge.launchedWorker("s-launch", noteOf("aKnown0000000001:early", { taskId: "aKnown0000000001" }))?.stopped, undefined);
    assert.equal(bridge.launchedWorker("s-launch", noteOf("n-unconfirmed", { toolUseId: "toolu_agyw_aaaa" }))?.stopped, undefined);
  } finally {
    await mcp.close();
    bridge.close();
  }
});

test("a stop the mod never answers lapses with its listing window, and asking again renews it (round 2)", async () => {
  const bridge = new WorkerBridge({ cancelRetentionMs: 60 });
  try {
    bridge.noteLaunch("s-lapse", "toolu_agyw_cccc", "wk_cccccccccccccccc", "Lapse");
    bridge.noteLaunchAgent("toolu_agyw_cccc", "aLapse0000000001");
    pollAs(bridge, "s-lapse");
    assert.deepEqual(bridge.stop("s-lapse", "wk_cccccccccccccccc"), { kind: "requested", named: true });
    assert.deepEqual(pollAs(bridge, "s-lapse").stopAgents, ["aLapse0000000001"]);
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(pollAs(bridge, "s-lapse").stopAgents, undefined, "listed for the window, then dropped");
    assert.equal(bridge.launchedWorker("s-lapse", noteOf("n1", { taskId: "aLapse0000000001" }))?.stopped, undefined, "never confirmed, never dropped");
    assert.deepEqual(bridge.stop("s-lapse", "wk_cccccccccccccccc"), { kind: "requested", named: true });
    assert.deepEqual(pollAs(bridge, "s-lapse").stopAgents, ["aLapse0000000001"], "asked again: listed again");
  } finally {
    bridge.close();
  }
});

test("a session whose mod does not announce stop-agents (an older one, kept by a running Claude session) cannot stop a launched worker: agy is told so, nothing changes, the reports still come (round 2)", async () => {
  const bridge = new WorkerBridge();
  const mcp = await openWorkerMcp({ bridge, session: "s-old", cwd: "/work" });
  const rpc = async (params: Record<string, unknown>) => {
    const r = await fetch(mcp.config.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }) });
    return ((await r.json()) as { result?: { content?: { text: string }[] } }).result?.content?.[0]?.text ?? "";
  };
  try {
    bridge.noteLaunch("s-old", "toolu_agyw_dddd", "wk_dddddddddddddddd", "Old");
    bridge.noteLaunchAgent("toolu_agyw_dddd", "aOld000000000001");
    // The older mod polls with no `caps`.
    bridge.poll("s-old");
    const said = await rpc({ name: "stop_workers", arguments: { job_ids: ["wk_dddddddddddddddd"] } });
    assert.equal(said, "wk_dddddddddddddddd: not stopped. This Claude session's ClaudeRipple mod cannot stop it until the Claude session is restarted. The worker keeps running and its report will still come to you.");
    assert.equal(bridge.poll("s-old").stopAgents, undefined, "no agent named: the old mod would ignore it");
    assert.equal(bridge.launchedWorker("s-old", noteOf("n1", { toolUseId: "toolu_agyw_dddd" }))?.stopped, undefined, "its reports are not dropped");
    // The mod's word of an outcome it never asked for changes nothing either.
    assert.equal(bridge.launchedWorker("s-old", noteOf("n2", { taskId: "aOld000000000001" }))?.stopped, undefined);
    // A session whose mod never polled the router: nothing to say it can.
    bridge.noteLaunch("s-quiet", "toolu_agyw_eeee", "wk_eeeeeeeeeeeeeeee", "Quiet");
    assert.deepEqual(bridge.stop("s-quiet", "wk_eeeeeeeeeeeeeeee"), { kind: "unsupported" });
    // A mod that can: the same worker is stopped on request.
    pollAs(bridge, "s-old");
    assert.deepEqual(bridge.stop("s-old", "wk_dddddddddddddddd"), { kind: "requested", named: true });
    // A bridged job is another path (a mod that stops the cancelled ids has always been able to): never "unsupported".
    const { jobId } = bridge.start("s-old", { description: "Bridged", task: "x" }, bridge.sessionSignal("s-old"));
    bridge.poll("s-old");
    assert.deepEqual(bridge.stop("s-old", jobId), { kind: "stopped" });
  } finally {
    await mcp.close();
    bridge.close();
  }
});

test("TaskStop that did not end the agent (denied, failed, or the agent had finished): the stop is unmarked, the worker's reports are told, and agy may ask again (round 2)", () => {
  const bridge = new WorkerBridge();
  try {
    bridge.noteLaunch("s-fail", "toolu_agyw_ffff", "wk_ffffffffffffffff", "Fails");
    bridge.noteLaunchAgent("toolu_agyw_ffff", "aFail00000000001");
    pollAs(bridge, "s-fail");
    assert.deepEqual(bridge.stop("s-fail", "wk_ffffffffffffffff"), { kind: "requested", named: true });
    assert.deepEqual(pollAs(bridge, "s-fail").stopAgents, ["aFail00000000001"]);
    assert.equal(bridge.stopOutcome("s-fail", "aFail00000000001", false), "failed");
    assert.equal(pollAs(bridge, "s-fail").stopAgents, undefined, "no longer asked of the mod");
    assert.equal(bridge.launchedWorker("s-fail", noteOf("n1", { toolUseId: "toolu_agyw_ffff" }))?.stopped, undefined, "its report is told");
    assert.equal(bridge.launchedWorker("s-fail", noteOf("n2", { taskId: "aFail00000000001" }))?.stopped, undefined);
    // Never claimed stopped meanwhile: asked again, it is a request again, and the mod may end it this time.
    assert.deepEqual(bridge.stop("s-fail", "wk_ffffffffffffffff"), { kind: "requested", named: true });
    assert.deepEqual(pollAs(bridge, "s-fail").stopAgents, ["aFail00000000001"]);
    assert.equal(bridge.stopOutcome("s-fail", "aFail00000000001", true), "stopped");
    assert.equal(bridge.stopOutcome("s-fail", "aNobody", false), "unknown");
    assert.equal(bridge.launchedWorker("s-fail", noteOf("n3", { taskId: "aFail00000000001" }))?.stopped, true);
  } finally {
    bridge.close();
  }
});

test("a worker stopped before Claude Code said which agent it started: the request is armed once the agent id is known, from its launch result or from a notification naming both the call and the agent (compaction before the launch result, round 2)", () => {
  const bridge = new WorkerBridge();
  try {
    pollAs(bridge, "s-late");
    bridge.noteLaunch("s-late", "toolu_agyw_cccc", "wk_cccccccccccccccc", "Late");
    assert.deepEqual(bridge.stop("s-late", "wk_cccccccccccccccc"), { kind: "requested", named: false });
    assert.equal(pollAs(bridge, "s-late").stopAgents, undefined, "no agent to name yet");
    bridge.noteLaunchAgent("toolu_agyw_cccc", "aLate00000000001");
    assert.deepEqual(pollAs(bridge, "s-late").stopAgents, ["aLate00000000001"]);

    // The launch result never reached the router (the app compacted first); a notification names the call and the agent.
    bridge.noteLaunch("s-late", "toolu_agyw_dddd", "wk_dddddddddddddddd", "Compacted");
    assert.deepEqual(bridge.stop("s-late", "wk_dddddddddddddddd"), { kind: "requested", named: false });
    assert.deepEqual(pollAs(bridge, "s-late").stopAgents, ["aLate00000000001"], "only the first so far");
    // The notification itself is told (nothing is confirmed): it is not discarded, and it teaches the agent id.
    assert.equal(bridge.launchedWorker("s-late", noteOf("n1", { toolUseId: "toolu_agyw_dddd", taskId: "aLate00000000002" }))?.stopped, undefined);
    assert.deepEqual(pollAs(bridge, "s-late").stopAgents?.sort(), ["aLate00000000001", "aLate00000000002"]);
    // An id that is no agent id is never learned.
    bridge.noteLaunch("s-late", "toolu_agyw_eeee", "wk_eeeeeeeeeeeeeeee", "Odd");
    assert.deepEqual(bridge.stop("s-late", "wk_eeeeeeeeeeeeeeee"), { kind: "requested", named: false });
    bridge.launchedWorker("s-late", noteOf("n2", { toolUseId: "toolu_agyw_eeee", taskId: "a b/../c" }));
    assert.equal(pollAs(bridge, "s-late").stopAgents?.length, 2);
    // A launch Claude Code refused has nothing to stop.
    bridge.noteLaunch("s-late", "toolu_agyw_ffff", "wk_ffffffffffffffff", "Refused");
    bridge.forgetLaunch("toolu_agyw_ffff");
    assert.deepEqual(bridge.stop("s-late", "wk_ffffffffffffffff"), { kind: "missing" });
  } finally {
    bridge.close();
  }
});

test("a stop accepted before a router restart is still the mod's to take after it: a bridged job's cancelled id, a launched worker's agent, what the mod confirmed and what was read before, within their windows only (round 2)", () => {
  const file = path.join(root, `restart-${++counter}`, "workers.json");
  const first = new WorkerBridge({ file });
  let second: WorkerBridge | undefined;
  let third: WorkerBridge | undefined;
  try {
    const life = first.sessionSignal("s-restart");
    const { jobId: running } = first.start("s-restart", { description: "Run", task: "x" }, life);
    const { jobId: queued } = first.start("s-restart", { description: "Queue", task: "y" }, life);
    assert.equal(first.claim(running, "s-restart", { agentId: "a-run" }), "claimed");
    first.noteLaunch("s-restart", "toolu_agyw_eeee", "wk_eeeeeeeeeeeeeeee", "Launched");
    first.noteLaunchAgent("toolu_agyw_eeee", "aLaunch000000001");
    first.noteLaunch("s-restart", "toolu_agyw_ffff", "wk_ffffffffffffffff", "Done");
    first.noteLaunchAgent("toolu_agyw_ffff", "aDone000000000001");
    pollAs(first, "s-restart");
    first.launchedWorker("s-restart", noteOf("n-before", { taskId: "aDone000000000001" }));
    assert.deepEqual(first.stop("s-restart", running), { kind: "stopped" });
    assert.deepEqual(first.stop("s-restart", queued), { kind: "stopped" });
    assert.deepEqual(first.stop("s-restart", "wk_eeeeeeeeeeeeeeee"), { kind: "requested", named: true });
    assert.deepEqual(first.stop("s-restart", "wk_ffffffffffffffff"), { kind: "requested", named: true });
    assert.equal(first.stopOutcome("s-restart", "aDone000000000001", true), "stopped");

    // The router goes down and a new one comes up (the first is closed after the second read the file).
    second = new WorkerBridge({ file });
    const polled = second.poll("s-restart", [running, queued]);
    assert.deepEqual([...polled.cancelled].sort(), [running, queued].sort(), "the mod still hears of the stopped jobs");
    assert.deepEqual(polled.stopAgents, ["aLaunch000000001"], "the confirmed one is not asked again");
    assert.equal(polled.deliver, undefined);
    assert.equal(second.hasInflight("s-restart"), false, "the stopped jobs are not live again");
    // A new router does not know the mod's capability until the mod's next poll announces it: it asks nothing of an unknown mod.
    second.noteLaunch("s-restart", "toolu_agyw_gggg", "wk_gggggggggggggggg", "New");
    assert.deepEqual(second.stop("s-restart", "wk_gggggggggggggggg"), { kind: "unsupported" });
    pollAs(second, "s-restart");
    assert.deepEqual(second.stop("s-restart", "wk_gggggggggggggggg"), { kind: "requested", named: false });
    assert.equal(second.launchedWorker("s-restart", noteOf("n-unconfirmed", { taskId: "aLaunch000000001" }))?.stopped, undefined, "asked, not confirmed: told");
    assert.equal(second.launchedWorker("s-restart", noteOf("n-after", { taskId: "aDone000000000001" }))?.stopped, true, "confirmed before the restart: dropped");
    assert.equal(second.launchedWorker("s-restart", noteOf("n-before", { taskId: "aDone000000000001" }))?.stopped, undefined, "read before the stop: stays");
    assert.equal(second.wasStopped(running, "s-restart"), true, "a bridged job agy stopped is still known as one");
    assert.equal(second.wasStopped(running, "s-other"), false);

    // A clean shutdown keeps them too.
    first.close();
    third = new WorkerBridge({ file });
    assert.deepEqual([...third.poll("s-restart").cancelled].sort(), [running, queued].sort());
    assert.equal(third.wasStopped(queued, "s-restart"), true);
    third.close();
    third = undefined;

    // Past the retention window the listing is not restored (the mod has had its time); what was stopped stays so.
    const saved = JSON.parse(fs.readFileSync(file, "utf8")) as { cancelled: { at: number }[]; launched: { stopAt?: number }[] };
    assert.equal(saved.cancelled.length, 2);
    for (const item of saved.cancelled) item.at -= 10 * 60_000;
    for (const item of saved.launched) if (item.stopAt) item.stopAt -= 10 * 60_000;
    fs.writeFileSync(file, JSON.stringify(saved));
    const old = new WorkerBridge({ file });
    const none = old.poll("s-restart");
    assert.deepEqual(none.cancelled, []);
    assert.equal(none.stopAgents, undefined);
    assert.equal(old.launchedWorker("s-restart", noteOf("n-late", { taskId: "aDone000000000001" }))?.stopped, true, "its reports are dropped as long as the worker is known");
    assert.equal(old.wasStopped(running, "s-restart"), true);
    old.close();
  } finally {
    third?.close();
    second?.close();
    first.close();
  }
});

test("admin: a report of a bridged job agy stopped is refused with `stopped` (its first, before the mod's poll said so, and its later ones); any other refusal says nothing of it; the poll's caps and the mod's word on a launched agent reach the bridge (round 2)", async () => {
  const bridge = new WorkerBridge();
  const admin = await startAdmin({
    config: () => ({ ...DEFAULTS, admin: { ...DEFAULTS.admin, port: 0 } }),
    configErrors: () => [],
    configFile: path.join(home, "config.json"),
    log,
    stats: () => ({ inFlight: 0, messagesInFlight: 0, started: Date.now(), completed: 0, failed: 0 }),
    health: () => 0,
    version: "0.0.0-test",
    requests: new RequestLog(path.join(home, "logs", "requests.jsonl")),
    workerBridge: bridge,
  });
  const base = `http://127.0.0.1:${admin.port}/api/mod/worker-jobs`;
  const post = (route: string, body: unknown) => fetch(`${base}/${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const body = async (r: Response) => ({ status: r.status, json: await r.json() as Record<string, unknown> });
  try {
    const { jobId } = bridge.start("s-adm", { description: "Run", task: "x" }, bridge.sessionSignal("s-adm"));
    bridge.poll("s-adm");
    assert.equal(bridge.claim(jobId, "s-adm", { agentId: "a-run" }), "claimed");
    assert.deepEqual(bridge.stop("s-adm", jobId), { kind: "stopped" });
    // The worker reported before the mod polled: refused as a stopped worker's, so the mod marks its bridge stopped.
    const report = { jobId, session: "s-adm", ok: true, status: "completed", text: "done", agentId: "a-run" };
    assert.deepEqual(await body(await post("result", report)), { status: 409, json: { ok: false, stopped: true } });
    assert.deepEqual(await body(await post("result", { ...report, followUp: 1 })), { status: 409, json: { ok: false, stopped: true } });
    assert.deepEqual(await body(await post("result", { ...report, session: "s-other" })), { status: 409, json: { ok: false } }, "not another session's");
    assert.deepEqual(await body(await post("result", { ...report, jobId: "wk_0000000000000000" })), { status: 409, json: { ok: false } }, "an unknown job says nothing of a stop");

    // The poll's caps decide whether a launched worker can be stopped.
    bridge.noteLaunch("s-adm", "toolu_agyw_aaaa", "wk_aaaaaaaaaaaaaaaa", "Launched");
    bridge.noteLaunchAgent("toolu_agyw_aaaa", "aAdm000000000001");
    assert.equal((await fetch(`${base}?session=s-adm`)).status, 200);
    assert.deepEqual(bridge.stop("s-adm", "wk_aaaaaaaaaaaaaaaa"), { kind: "unsupported" });
    assert.equal((await fetch(`${base}?session=s-adm&caps=${encodeURIComponent("stop-agents,Bad Cap")}`)).status, 200);
    assert.deepEqual(bridge.stop("s-adm", "wk_aaaaaaaaaaaaaaaa"), { kind: "requested", named: true });
    const listed = await (await fetch(`${base}?session=s-adm&caps=stop-agents`)).json() as { stopAgents?: string[] };
    assert.deepEqual(listed.stopAgents, ["aAdm000000000001"]);

    // The mod's word on its TaskStop.
    for (const bad of [{}, { session: "s-adm", agentId: "a b", ended: true }, { session: "s-adm", agentId: "aAdm000000000001" }, { session: "s-adm", agentId: "aAdm000000000001", ended: "yes" }]) {
      assert.equal((await post("stopped", bad)).status, 400, JSON.stringify(bad));
    }
    assert.deepEqual(await body(await post("stopped", { session: "s-adm", agentId: "aAdm000000000001", ended: false })), { status: 200, json: { outcome: "failed" } });
    assert.equal(bridge.poll("s-adm", [], new Map(), new Map(), undefined, CAN_STOP).stopAgents, undefined);
    assert.deepEqual(bridge.stop("s-adm", "wk_aaaaaaaaaaaaaaaa"), { kind: "requested", named: true });
    assert.deepEqual(await body(await post("stopped", { session: "s-adm", agentId: "aAdm000000000001", ended: true })), { status: 200, json: { outcome: "stopped" } });
    assert.deepEqual(bridge.stop("s-adm", "wk_aaaaaaaaaaaaaaaa"), { kind: "stopped" });
    assert.deepEqual(await body(await post("stopped", { session: "s-adm", agentId: "aNobody", ended: true })), { status: 200, json: { outcome: "unknown" } });
    assert.equal((await fetch(`${base}/stopped`)).status, 405);
  } finally {
    admin.close();
    bridge.close();
  }
});
