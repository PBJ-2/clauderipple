// agy's own subagents (ARCHITECTURE §4d-iii "Native subagents"): refused by the guard unless the
// provider allows them, and then listed for the mod's agents panel from agy's brain folder. Driven
// against the scripted ACP agent (fixtures/agy-acp.mjs) and fixture brain folders shaped as agy 1.5.28
// wrote them (measured 2026-12-10). The real CLI is never run here.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgyPool, AntigravityAgentAdapter, eagerDelegationPrompt, WorkerBridge, type AgentRequest } from "../src/providers/antigravity-cli/index.ts";
import { BindingStore, bindingsFile } from "../src/providers/antigravity-cli/bindings.ts";
import { guardDir, guardHooks, soloGuardDir } from "../src/providers/antigravity-cli/guard.ts";
import { NativeSubagentWatch, splitAgyModel } from "../src/providers/antigravity-cli/native-subagents.ts";
import { workerMcpInstructions, workerMcpTools } from "../src/providers/antigravity-cli/workers.ts";
import { startAdmin } from "../src/admin.ts";
import { DEFAULTS, validate, type AntigravityCliProvider, type ProviderModel } from "../src/config.ts";
import { Logger } from "../src/log.ts";
import { RequestLog } from "../src/requestlog.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cr-agy-native-"));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
let counter = 0;

const bin = path.join(root, "bin");
fs.mkdirSync(bin);
const cli = path.join(bin, "agy");
fs.copyFileSync(fileURLToPath(new URL("./fixtures/agy-acp.mjs", import.meta.url)), cli);
fs.chmodSync(cli, 0o700);

let state = "";
let home = "";
let brain = "";
const conversationsDir = path.join(root, "conversations");
beforeEach(() => {
  state = path.join(root, `state-${++counter}`);
  home = path.join(root, `home-${counter}`);
  brain = path.join(root, `brain-${counter}`);
  fs.mkdirSync(state);
  fs.mkdirSync(home);
  fs.mkdirSync(brain);
  process.env.RIPPLE_TEST_AGY_STATE = state;
  process.env.RIPPLE_TEST_AGY_CONVERSATIONS = conversationsDir;
  delete process.env.RIPPLE_TEST_AGY_REQUIRE_LOGIN;
});

type LogEntry = { event?: string; method?: string; sessionId?: string; mcpServers?: { url: string }[]; argv?: string[]; prompt?: string };
const agyLog = (): LogEntry[] => fs.existsSync(path.join(state, "log.jsonl")) ? fs.readFileSync(path.join(state, "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as LogEntry) : [];

const MODELS: ProviderModel[] = [{ id: "agy-gemini-4-neon", effortLevels: ["low", "medium", "high", "xhigh"] }];
const log = new Logger(null, 1e6, 1, false);

function workdir(): string {
  const dir = path.join(root, `work-${++counter}`);
  fs.mkdirSync(dir);
  return dir;
}

function request(cwd: string, text: string): Record<string, unknown> {
  return {
    model: "agy-gemini-4-neon",
    max_tokens: 32000,
    system: [{ type: "text", text: `# Environment\n - Primary working directory: ${cwd}\n - Is a git repository: false` }],
    messages: [{ role: "user", content: [{ type: "text", text }] }],
  };
}

async function serve(adapter: AntigravityAgentAdapter, json: Record<string, unknown>, who: AgentRequest = { session: "s-1" }): Promise<{ status: number; text: string }> {
  let done!: () => void;
  const handled = new Promise<void>((r) => { done = r; });
  const server = http.createServer((req, res) => {
    req.resume();
    void adapter.handle(res, "/v1/messages", json, String(json.model), undefined, who).then((o) => {
      if (o.unwritten && !res.headersSent) res.writeHead(o.unwritten.status, o.unwritten.headers).end(o.unwritten.body);
      done();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: "POST", body: "{}" });
    const text = await response.text();
    await handled;
    return { status: response.status, text };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

function rig(cfg: Partial<AntigravityCliProvider>) {
  const pool = new AgyPool(new BindingStore(bindingsFile(home)), { idleMs: 60_000, maxIdle: 8 });
  const workers = new WorkerBridge();
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS, ...cfg }, log, pool, {
    timings: { holdMs: 5_000, pingMs: 1_000, settleMs: 400, watchdogMs: 5_000 }, conversations: conversationsDir, guard: guardDir(home), workers, brain,
  });
  return { adapter, pool, workers };
}

// ---- Fixture brain folders, as agy 1.5.28 writes them -------------------------------------------

const PARENT = "11111111-2222-4333-8444-555555555555";
const CHILD = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const OTHER = "99999999-8888-4777-8666-555555555555";

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function spawnChild(parent: string, child: string, role: string): void {
  writeJson(path.join(brain, parent, ".system_generated", "subagents", `${child}.json`), {
    conversationId: child, subagentDescriptor: { typeName: "self", role }, state: "SUBAGENT_STATE_ALIVE", spawnStepIndex: 2, workspaceUris: ["file:///work"],
  });
}

function step(child: string, line: Record<string, unknown>): void {
  const file = path.join(brain, child, ".system_generated", "logs", "transcript_full.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(line) + "\n");
}

function message(parent: string, id: string, body: Record<string, unknown>): void {
  writeJson(path.join(brain, parent, ".system_generated", "messages", `${id}.json`), { id, recipient: parent, priority: "MESSAGE_PRIORITY_HIGH", ...body });
}

const FIRST = { step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-12-10T14:46:45Z", content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-10T14:46:45Z sender=${PARENT} priority=MESSAGE_PRIORITY_HIGH content=Count the lines of a.txt.\n</SYSTEM_MESSAGE>` };
const CALL = { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-10T14:46:46Z", model: "gemini-4-hydrogen-low", input_tokens: 15059, output_tokens: 80, tool_calls: [{ name: "view_file", args: { AbsolutePath: "/work/a.txt", toolSummary: "Reading a.txt" } }] };
const RESULT = { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-12-10T14:46:47Z", content: "1: alpha\n2: beta\n3: gamma" };
const SEND = { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-10T14:46:48Z", model: "gemini-4-hydrogen-low", tool_calls: [{ name: "send_message", args: { Message: "a.txt: 3 lines", Recipient: PARENT, toolSummary: "Reporting to parent" } }] };
const IDLE = { step_index: 5, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-10T14:46:49Z", model: "gemini-4-hydrogen-low", content: "Reported line counts to parent." };

// ---- The watch over agy's files ------------------------------------------------------------------

test("a native subagent reads as running from its spawn record and transcript, then done with its report", () => {
  const watch = new NativeSubagentWatch();
  assert.deepEqual(watch.list("s-1"), []);
  watch.note("s-1", PARENT, "agy", brain);
  // Noted before agy wrote the spawn record: nothing yet.
  assert.deepEqual(watch.list("s-1"), []);
  spawnChild(PARENT, CHILD, "File Counter");
  step(CHILD, FIRST);
  step(CHILD, CALL);
  let [rec] = watch.list("s-1");
  assert.equal(rec?.state, "running");
  assert.equal(rec?.role, "File Counter");
  assert.equal(rec?.typeName, "self");
  assert.equal(rec?.model, "gemini-4-hydrogen");
  assert.equal(rec?.effort, "low");
  assert.equal(rec?.step, "Reading a.txt");
  assert.equal(rec?.tools, 1);
  assert.equal(rec?.prompt, "Count the lines of a.txt.");
  assert.equal(rec?.provider, "agy");
  assert.equal(rec?.parent, PARENT);
  assert.equal(rec?.endedAt, undefined);
  // Its next steps are read from where the last read stopped; its message to the parent is its report.
  step(CHILD, RESULT);
  step(CHILD, SEND);
  message(PARENT, "m1", { sender: CHILD, timestamp: "2026-12-10T14:46:48.5Z", content: "a.txt: 3 lines" });
  [rec] = watch.list("s-1");
  assert.equal(rec?.state, "running");
  assert.equal(rec?.step, "Reporting to parent");
  assert.equal(rec?.tools, 2);
  step(CHILD, IDLE);
  [rec] = watch.list("s-1");
  assert.equal(rec?.state, "done");
  assert.equal(rec?.step, undefined);
  assert.equal(rec?.report, "a.txt: 3 lines");
  assert.ok(rec!.endedAt! >= rec!.startedAt);
  // Another Claude Code session sees none of it.
  assert.deepEqual(watch.list("s-2"), []);
});

test("agy's idle notice is the report of a child that sent no message; a cancel or a process end stops a running one", () => {
  const watch = new NativeSubagentWatch();
  watch.note("s-1", PARENT, "agy", brain);
  spawnChild(PARENT, CHILD, "Line Reader");
  step(CHILD, FIRST);
  step(CHILD, { ...IDLE, content: "alpha" });
  message(PARENT, "m1", { sender: "system", timestamp: "2026-12-10T14:46:50Z", hideFromUser: true, content: `Subagent ${CHILD} has gone idle. This was the subagent's most recent response: alpha`, sourceMetadata: { conversationId: CHILD } });
  spawnChild(PARENT, OTHER, "Sleeper");
  step(OTHER, FIRST);
  step(OTHER, CALL);
  const byRole = () => Object.fromEntries(watch.list("s-1").map((r) => [r.role, r]));
  assert.equal(byRole()["Line Reader"]?.state, "done");
  assert.equal(byRole()["Line Reader"]?.report, "alpha");
  assert.equal(byRole()["Sleeper"]?.state, "running");
  // agy's force-cancel notice, after the running child's last step.
  message(PARENT, "m2", { sender: "system", timestamp: new Date(Date.now() + 1000).toISOString(), content: "[Notice] All your subagents and background tasks have been stopped due to user force cancellation." });
  assert.equal(byRole()["Sleeper"]?.state, "stopped");
  assert.equal(byRole()["Line Reader"]?.state, "done");

  // The agy process ended: its children ran in it.
  const second = new NativeSubagentWatch();
  const parent2 = "22222222-2222-4333-8444-555555555555";
  const child2 = "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  second.note("s-1", parent2, "agy", brain);
  spawnChild(parent2, child2, "Worker");
  step(child2, FIRST);
  assert.equal(second.list("s-1")[0]?.state, "running");
  second.ended(parent2, Date.now() + 1000);
  assert.equal(second.list("s-1")[0]?.state, "stopped");
  // A turn that starts a subagent again in the same session reopens it.
  second.note("s-1", parent2, "agy", brain);
  assert.equal(second.list("s-1")[0]?.state, "running");
});

test("a stop notice from before a child was spawned does not mark it stopped", () => {
  const watch = new NativeSubagentWatch();
  watch.note("s-1", PARENT, "agy", brain);
  // The person stopped the previous turn (agy's notice), and the next turn spawned a child at once.
  message(PARENT, "m-old", { sender: "system", timestamp: new Date(Date.now() - 500).toISOString(), content: "[Notice] All your subagents and background tasks have been stopped due to user force cancellation." });
  spawnChild(PARENT, CHILD, "Fresh");
  step(CHILD, FIRST);
  step(CHILD, CALL);
  assert.equal(watch.list("s-1")[0]?.state, "running", "the old notice is not this child's");
  // A notice after it stops it.
  message(PARENT, "m-new", { sender: "system", timestamp: new Date(Date.now() + 1000).toISOString(), content: "[Notice] All your subagents and background tasks have been stopped due to user force cancellation." });
  assert.equal(watch.list("s-1")[0]?.state, "stopped");
});

test("finished children are not read again each poll, and past the newest 24 a finished one is read once, then not again", () => {
  const watch = new NativeSubagentWatch();
  watch.note("s-1", PARENT, "agy", brain);
  const base = Date.now() / 1000 - 1000;
  const ids: string[] = [];
  for (let i = 0; i < 26; i++) {
    const id = `cccccccc-cccc-4ccc-8ccc-${String(i).padStart(12, "0")}`;
    ids.push(id);
    spawnChild(PARENT, id, `Child ${i}`);
    fs.utimesSync(path.join(brain, PARENT, ".system_generated", "subagents", `${id}.json`), base + i, base + i);
    step(id, FIRST);
    step(id, { ...IDLE, content: `report ${i}` });
    // Ended long ago: no report is still to come from the parent's messages.
    fs.utimesSync(path.join(brain, id, ".system_generated", "logs", "transcript_full.jsonl"), base + i, base + i);
  }
  const reads: string[] = [];
  const original = fs.readFileSync;
  (fs as { readFileSync: typeof fs.readFileSync }).readFileSync = ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    reads.push(String(file));
    return (original as (...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof fs.readFileSync;
  try {
    const first = watch.list("s-1");
    assert.equal(first.length, 24);
    assert.ok(first.every((rec) => rec.state === "done"));
    assert.ok(!first.some((rec) => rec.id === ids[0] || rec.id === ids[1]), "the two oldest finished are not listed");
    const spawnReads = reads.filter((file) => file.includes(`${path.sep}subagents${path.sep}`));
    assert.equal(spawnReads.length, 26, "each spawn record is read once, to learn whether it runs");
    reads.length = 0;
    const second = watch.list("s-1");
    assert.deepEqual(second, first);
    assert.deepEqual(reads, [], "a finished child's records are not read again, listed or not");
    // Woken again (its transcript grew): read again.
    step(ids[25]!, { ...CALL, step_index: 6 });
    const third = watch.list("s-1");
    assert.equal(third.find((rec) => rec.id === ids[25])?.state, "running");
  } finally {
    (fs as { readFileSync: typeof fs.readFileSync }).readFileSync = original;
  }
});

test("a running child older than the newest 24 is still listed: only finished ones are capped", () => {
  const watch = new NativeSubagentWatch();
  const parent = "33333333-2222-4333-8444-555555555555";
  watch.note("s-1", parent, "agy", brain);
  const base = Date.now() / 1000 - 1000;
  const ids: string[] = [];
  for (let i = 0; i < 30; i++) {
    const id = `dddddddd-dddd-4ddd-8ddd-${String(i).padStart(12, "0")}`;
    ids.push(id);
    spawnChild(parent, id, `Child ${i}`);
    fs.utimesSync(path.join(brain, parent, ".system_generated", "subagents", `${id}.json`), base + i, base + i);
    step(id, FIRST);
    // The two oldest still run (a long build); the rest finished long ago.
    if (i >= 2) {
      step(id, { ...IDLE, content: `report ${i}` });
      fs.utimesSync(path.join(brain, id, ".system_generated", "logs", "transcript_full.jsonl"), base + i, base + i);
    } else step(id, CALL);
  }
  for (let poll = 0; poll < 2; poll++) {
    const listed = watch.list("s-1");
    assert.equal(listed.length, 24);
    const running = listed.filter((rec) => rec.state === "running").map((rec) => rec.id).sort();
    assert.deepEqual(running, [ids[0], ids[1]], "both running children listed");
    assert.ok(listed.some((rec) => rec.id === ids[29]) && !listed.some((rec) => rec.id === ids[7]), "the newest 22 finished fill the rest");
  }
});

test("a child's report from its own last words is not kept as final while the parent's message about it may still come", () => {
  const watch = new NativeSubagentWatch();
  const parent = "44444444-2222-4333-8444-555555555555";
  const child = "eeeeeeee-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  watch.note("s-1", parent, "agy", brain);
  spawnChild(parent, child, "Reporter");
  step(child, FIRST);
  step(child, { ...IDLE, content: "my last words" });
  assert.equal(watch.list("s-1")[0]?.report, "my last words", "the fallback while nothing else is there");
  // agy writes the child's message a moment after its last step.
  message(parent, "m1", { sender: child, timestamp: new Date().toISOString(), content: "the real report" });
  assert.equal(watch.list("s-1")[0]?.report, "the real report");
});

test("agy's model ids split from their thought level", () => {
  assert.deepEqual(splitAgyModel("gemini-4-hydrogen-low"), { model: "gemini-4-hydrogen", effort: "low" });
  assert.deepEqual(splitAgyModel("gemini-4-neon-xhigh"), { model: "gemini-4-neon", effort: "xhigh" });
  assert.deepEqual(splitAgyModel("gemini-pro-orchestrator"), { model: "gemini-pro-orchestrator" });
});

// ---- What agy is told ----------------------------------------------------------------------------

test("off, agy is told its own subagents are refused; on, that they are allowed but the person's workers come first", () => {
  assert.match(workerMcpInstructions(), /^All delegation in this session goes through these tools: .* Do not start subagents of your own \(`invoke_subagent`\); they are refused here\./);
  assert.equal(workerMcpInstructions(false), workerMcpInstructions());
  const on = workerMcpInstructions(true);
  assert.match(on, /^Delegate through these tools first: they follow the worker rules the person set\. Your own subagents \(`invoke_subagent`\) are allowed in this session; start them only when the person asks for them\./);
  assert.doesNotMatch(on, /refused/);
  assert.equal(on.split("\n").slice(1).join("\n"), workerMcpInstructions().split("\n").slice(1).join("\n"));

  const off = workerMcpTools().map((tool) => String(tool.description));
  assert.ok(off.some((d) => d.includes("Use this, not a subagent of your own")));
  const allowed = workerMcpTools(true).map((tool) => String(tool.description));
  assert.ok(allowed.some((d) => d.includes("Prefer this to a subagent of your own")));
  assert.ok(allowed.some((d) => d.includes("Prefer this to subagents of your own")));
  assert.ok(allowed.every((d) => !/Use this, not/.test(d)));

  assert.match(eagerDelegationPrompt({}), /Delegate only through these tools: they follow the worker rules the person set\. Do not start subagents of your own\.\]$/);
  assert.equal(eagerDelegationPrompt({}, false), eagerDelegationPrompt({}));
  assert.match(eagerDelegationPrompt({ mode: "Burn GPT" }, true), /^\[ClaudeRipple mode Burn GPT: the person wants you to delegate\. .*Delegate through these tools first: they follow the worker rules the person set\. Start subagents of your own only when the person asks for them\.\]$/);
});

test("the setting is a boolean in config", () => {
  const with_ = (value: unknown) => validate({ ...DEFAULTS, providers: { agy: { type: "antigravity-cli", nativeSubagents: value } as unknown as AntigravityCliProvider } });
  assert.deepEqual(with_(true), []);
  assert.deepEqual(with_(false), []);
  assert.ok(with_("yes").some((e) => e.includes("nativeSubagents")));
});

// ---- Through the adapter ------------------------------------------------------------------------

async function mcpInstructions(url: string): Promise<string> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) });
  return String(((await r.json()) as { result?: { instructions?: string } }).result?.instructions ?? "");
}

for (const setting of [undefined, false] as const) {
  test(`setting ${setting === undefined ? "absent" : "off"}: agy starts with the guard, is told subagents are refused, and nothing is listed`, async () => {
    const { adapter, pool, workers } = rig(setting === undefined ? {} : { nativeSubagents: setting });
    try {
      const served = await serve(adapter, request(workdir(), "native subagent"));
      assert.equal(served.status, 200);
      const starts = agyLog().filter((e) => e.event === "start");
      assert.ok(starts.length >= 1);
      assert.ok(starts.every((e) => JSON.stringify(e.argv) === JSON.stringify(["acp", "--add-dir", guardDir(home)])), JSON.stringify(starts));
      assert.equal(fs.readFileSync(path.join(guardDir(home), ".agents", "hooks.json"), "utf8"), guardHooks());
      const server = agyLog().find((e) => e.method === "session/new")?.mcpServers?.[0];
      assert.ok(server);
      assert.match(await mcpInstructions(server.url), /they are refused here/);
      assert.equal(workers.native.has("s-1"), false);
    } finally {
      await pool.close();
    }
  });
}

test("a worker's agy (no ripple worker tools) is refused its own subagents with 'do the work yourself'; a main session keeps the text naming the tools", async () => {
  const { adapter, pool } = rig({});
  try {
    assert.equal((await serve(adapter, request(workdir(), "native subagent"), { session: "s-1", agentId: "agent-9" })).status, 200);
    const workerGuard = soloGuardDir(guardDir(home));
    assert.deepEqual(agyLog().filter((e) => e.event === "start").map((e) => e.argv), [["acp", "--add-dir", workerGuard]]);
    const workerHook = fs.readFileSync(path.join(workerGuard, ".agents", "hooks.json"), "utf8");
    assert.equal(workerHook, guardHooks(process.platform, false));
    assert.match(workerHook, /Do the work yourself\./);
    assert.doesNotMatch(workerHook, /delegate_worker|ripple tools|delegate_workers/);
    // The worker has no ripple MCP server to be told anything by.
    assert.deepEqual(agyLog().find((e) => e.method === "session/new")?.mcpServers ?? [], []);

    assert.equal((await serve(adapter, request(workdir(), "native subagent"), { session: "s-2" })).status, 200);
    const starts = agyLog().filter((e) => e.event === "start").map((e) => e.argv);
    assert.deepEqual(starts[1], ["acp", "--add-dir", guardDir(home)]);
    const mainHook = fs.readFileSync(path.join(guardDir(home), ".agents", "hooks.json"), "utf8");
    assert.equal(mainHook, guardHooks());
    assert.match(mainHook, /delegate_worker/);
  } finally {
    await pool.close();
  }
});

test("setting on: no guard, the call runs, agy is told it is allowed, and the panel record comes from agy's brain folder", async () => {
  const { adapter, pool, workers } = rig({ nativeSubagents: true });
  try {
    const served = await serve(adapter, request(workdir(), "native subagent"));
    assert.equal(served.status, 200);
    assert.match(served.text, /The subagent reported 3 lines\./);
    const starts = agyLog().filter((e) => e.event === "start");
    assert.ok(starts.length >= 1);
    assert.ok(starts.every((e) => JSON.stringify(e.argv) === JSON.stringify(["acp"])), JSON.stringify(starts));
    assert.equal(fs.existsSync(path.join(guardDir(home), ".agents", "hooks.json")), false);
    const server = agyLog().find((e) => e.method === "session/new")?.mcpServers?.[0];
    assert.ok(server);
    const told = await mcpInstructions(server.url);
    assert.match(told, /are allowed in this session/);
    assert.doesNotMatch(told, /refused/);

    // The turn noted agy's session for the panel; agy's files say what its subagent did.
    const parent = agyLog().find((e) => e.method === "session/prompt")?.sessionId;
    assert.ok(parent);
    assert.equal(workers.native.has("s-1"), true);
    spawnChild(parent, CHILD, "File Counter");
    step(CHILD, { ...FIRST, content: FIRST.content.replace(PARENT, parent) });
    step(CHILD, CALL);
    step(CHILD, IDLE);
    message(parent, "m1", { sender: CHILD, timestamp: "2026-12-10T14:46:48.5Z", content: "a.txt: 3 lines" });

    // The mod reads it with its poll.
    const admin = await startAdmin({
      config: () => ({ ...DEFAULTS, admin: { ...DEFAULTS.admin, port: 0 } }),
      configErrors: () => [],
      configFile: path.join(home, "config.json"),
      log,
      stats: () => ({ inFlight: 0, messagesInFlight: 0, started: Date.now(), completed: 0, failed: 0 }),
      health: () => 0,
      version: "0.0.0-test",
      requests: new RequestLog(path.join(home, "logs", "requests.jsonl")),
      workerBridge: workers,
    });
    try {
      const polled = await (await fetch(`http://127.0.0.1:${admin.port}/api/mod/worker-jobs?session=s-1`)).json() as { jobs: unknown[]; native?: Record<string, unknown>[] };
      assert.deepEqual(polled.jobs, []);
      assert.equal(polled.native?.length, 1);
      assert.deepEqual({ ...polled.native![0], startedAt: 0, endedAt: 0 }, {
        id: CHILD, parent, provider: "agy", role: "File Counter", typeName: "self", model: "gemini-4-hydrogen", effort: "low",
        state: "done", startedAt: 0, endedAt: 0, tools: 1, prompt: "Count the lines of a.txt.", report: "a.txt: 3 lines",
      });
      // Another session's poll carries no `native` at all.
      const other = await (await fetch(`http://127.0.0.1:${admin.port}/api/mod/worker-jobs?session=s-2`)).json() as Record<string, unknown>;
      assert.equal("native" in other, false);
    } finally {
      await admin.close();
    }
  } finally {
    await pool.close();
  }
});

test("a warm agy process started under the other setting is restarted to follow it", async () => {
  const pool = new AgyPool(new BindingStore(bindingsFile(home)), { idleMs: 60_000, maxIdle: 8 });
  const workers = new WorkerBridge();
  const make = (nativeSubagents: boolean) => new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS, nativeSubagents }, log, pool, {
    timings: { holdMs: 5_000, pingMs: 1_000, settleMs: 400, watchdogMs: 5_000 }, conversations: conversationsDir, guard: guardDir(home), workers, brain,
  });
  const cwd = workdir();
  const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
  const said = (text: string) => (JSON.parse(text) as { content: { type: string; text?: string }[] }).content.filter((b) => b.type === "text").map((b) => b.text).join("");
  const next = (history: unknown[]) => ({ ...request(cwd, ""), messages: history });
  try {
    const one = await serve(make(false), request(cwd, "hello"));
    assert.equal(one.status, 200);
    // The same setting: the warm process goes on.
    const history = [user("hello"), { role: "assistant", content: [{ type: "text", text: said(one.text) }] }, user("again")];
    const two = await serve(make(false), next(history));
    assert.equal(two.status, 200);
    assert.equal(agyLog().filter((e) => e.event === "start").length, 1);
    // The setting turned on: the conversation's session is reopened in a process without the guard.
    const three = await serve(make(true), next([...history, { role: "assistant", content: [{ type: "text", text: said(two.text) }] }, user("and again")]));
    assert.equal(three.status, 200);
    const starts = agyLog().filter((e) => e.event === "start");
    assert.equal(starts.length, 2, JSON.stringify(starts));
    assert.deepEqual(starts[0]?.argv, ["acp", "--add-dir", guardDir(home)]);
    assert.deepEqual(starts[1]?.argv, ["acp"]);
    assert.ok(agyLog().some((e) => e.method === "session/resume" || e.method === "session/load"), "the session was reopened, not replayed");
    assert.equal(agyLog().filter((e) => e.method === "session/new").length, 1);
  } finally {
    await pool.close();
  }
});
