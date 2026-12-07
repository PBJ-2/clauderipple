// The Antigravity CLI delegate (ARCHITECTURE §4d-iii), driven against a fake `agy` that records how
// it was started and plays one scenario. The real CLI is never run here.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  AntigravityCliAdapter,
  agyArgs,
  agyEnvironment,
  agyModelChoice,
  extractTask,
  parseAgyModels,
  workingDirectory,
} from "../src/providers/antigravity-cli/index.ts";
import { Logger } from "../src/log.ts";
import { DEFAULTS, validate, type ProviderModel } from "../src/config.ts";
import { probeAntigravityCli } from "../src/admin.ts";
import { decide, resolve } from "../src/routing.ts";
import { syncAgentFiles } from "../src/agents.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cr-agy-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
let counter = 0;

type Call = { args: string[]; cwd: string; env: Record<string, string>; pid: number; at: number };

/** A fake `agy`: records argv, cwd, env and pid to calls.jsonl, then runs `body` (an ES module fragment). */
function fakeAgy(body: string): { cli: string; calls: () => Call[]; dir: string } {
  const dir = path.join(root, `fake-${++counter}`);
  fs.mkdirSync(dir);
  const record = path.join(dir, "calls.jsonl");
  fs.writeFileSync(path.join(dir, "agy.mjs"), [
    'import fs from "node:fs";',
    `fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), env: process.env, pid: process.pid, at: Date.now() }) + "\\n");`,
    "const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');",
    "const sleep = (ms) => new Promise((r) => setTimeout(r, ms));",
    body,
  ].join("\n"));
  const cli = path.join(dir, "agy");
  fs.writeFileSync(cli, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(dir, "agy.mjs"))} "$@"\n`, { mode: 0o755 });
  return { cli, dir, calls: () => fs.existsSync(record) ? fs.readFileSync(record, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Call) : [] };
}

// The shape agy 1.5.25 prints with `--output-format stream-json`, measured on a real run (2026-12-07).
const SUCCESS = `
out({ event: "init", conversation_id: "conv-1", init: { model: "gemini-4-hydrogen-high", cwd: process.cwd(), tools: [] } });
out({ event: "step_update", step_update: { conversation_id: "conv-1", step_index: 0, state: "DONE", step_type: "user_input" } });
out({ event: "step_update", step_update: { conversation_id: "conv-1", step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "Did " } });
out({ event: "result", result: { conversation_id: "conv-1", status: "SUCCESS", response: "Did the task.", duration_seconds: 1.9, num_turns: 1, usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: 40, total_tokens: 125 } } });
`;

function workdir(): string {
  const dir = path.join(root, `work-${++counter}`);
  fs.mkdirSync(dir);
  return dir;
}

const MODELS: ProviderModel[] = [{ id: "agy-gemini-4-hydrogen", name: "Gemini 4 Hydrogen", effortLevels: ["low", "medium", "high", "xhigh"] }, { id: "agy-gemini-pro-orchestrator", name: "Orchestrator (Carbon)" }];

function request(cwd: string | null, messages: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "agy-gemini-4-hydrogen",
    max_tokens: 32000,
    system: [{ type: "text", text: "You are Claude Code. SECRET-SYSTEM-PROMPT." }, ...(cwd ? [{ type: "text", text: `Notes:\n - Primary working directory: ${cwd}\n - Is a git repository: true` }] : [])],
    tools: [{ name: "SECRET_TOOL_DEFINITION", input_schema: { type: "object" } }],
    messages,
    ...extra,
  };
}

type Served = { status: number; headers: http.IncomingHttpHeaders; text: string; outcome: Awaited<ReturnType<AntigravityCliAdapter["handle"]>> };

/** One request through the adapter, over a real HTTP response. */
async function serve(adapter: AntigravityCliAdapter, json: Record<string, unknown>, opts: { effort?: string; conversation?: string; abortAfterMs?: number; model?: string } = {}): Promise<Served> {
  let outcome!: Served["outcome"];
  let done!: () => void;
  const handled = new Promise<void>((resolve) => { done = resolve; });
  const server = http.createServer((req, res) => {
    req.resume();
    void adapter.handle(res, "/v1/messages", json, opts.model ?? String(json.model), opts.effort, opts.conversation ? { conversation: opts.conversation } : {}).then((o) => {
      // An unwritten answer is the caller's to write (the proxy may fall back first); here it is written as is.
      if (o.unwritten && !res.headersSent) res.writeHead(o.unwritten.status, o.unwritten.headers).end(o.unwritten.body);
      outcome = o;
      done();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  try {
    const controller = new AbortController();
    if (opts.abortAfterMs !== undefined) setTimeout(() => controller.abort(), opts.abortAfterMs);
    let status = 0;
    let headers: http.IncomingHttpHeaders = {};
    let text = "";
    try {
      const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: "POST", body: "{}", signal: controller.signal });
      status = response.status;
      headers = Object.fromEntries(response.headers);
      text = await response.text();
    } catch { /* aborted on purpose */ }
    await handled;
    return { status, headers, text, outcome };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

const log = new Logger(null, 1e6, 1, false);
const adapter = (cli: string, options: ConstructorParameters<typeof AntigravityCliAdapter>[3] = {}, conversations?: Map<string, string>) =>
  new AntigravityCliAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, log, options, conversations);

/** The assembled text of an SSE or JSON answer. */
function answer(text: string): string {
  if (!text.startsWith("event:")) return ((JSON.parse(text) as { content: { text: string }[] }).content[0]!.text);
  return text.split("\n\n").filter((frame) => frame.includes("text_delta")).map((frame) => (JSON.parse(frame.split("\ndata: ")[1]!) as { delta: { text: string } }).delta.text).join("");
}

// ---- Units -------------------------------------------------------------------------------------

test("agy models collapse into one agy- worker per model with its effort variants, Claude's included", () => {
  const listed = "Fetching available models...\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\ngemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)\ngemini-pro-orchestrator\tOrchestrator (Carbon)\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\nclaude-opus-5-5-medium\tClaude Opus 5.5 (Medium)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\nclaude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)\n";
  assert.deepEqual(parseAgyModels(listed), [
    { id: "agy-gemini-4-hydrogen", name: "Gemini 4 Hydrogen", effortLevels: ["low", "high", "xhigh"] },
    { id: "agy-gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
    { id: "agy-claude-opus-5-5", name: "Claude Opus 5.5", effortLevels: ["low", "medium", "high"] },
    { id: "agy-claude-sonnet-5-5", name: "Claude Sonnet 5.5", effortLevels: ["high"] },
  ]);
});

test("the model and effort agy is given: agy's own id, the variant for a listed level, --effort for a model without variants", () => {
  assert.deepEqual(agyModelChoice("agy-gemini-4-hydrogen", "xhigh", MODELS), { model: "gemini-4-hydrogen-xhigh" });
  assert.deepEqual(agyModelChoice("agy-gemini-4-hydrogen", "max", MODELS), { model: "gemini-4-hydrogen-xhigh" }, "clamped to the nearest listed variant");
  assert.deepEqual(agyModelChoice("agy-gemini-4-hydrogen", undefined, MODELS), { model: "gemini-4-hydrogen-high" });
  assert.deepEqual(agyModelChoice("agy-gemini-pro-orchestrator", "medium", MODELS), { model: "gemini-pro-orchestrator", effort: "medium" });
  assert.deepEqual(agyModelChoice("agy-gemini-pro-orchestrator", undefined, MODELS), { model: "gemini-pro-orchestrator" });
  assert.deepEqual(agyModelChoice("agy-claude-opus-5-5", "xhigh", [{ id: "agy-claude-opus-5-5", effortLevels: ["low", "medium", "high"] }]), { model: "claude-opus-5-5-high" });
  const args = agyArgs({ task: "--not an option", model: "m", effort: "high", conversation: "c-1" });
  assert.deepEqual(args.slice(0, -2), ["--output-format", "stream-json", "--mode", "auto", "--model", "m", "--effort", "high", "--conversation", "c-1", "--print-timeout", "0"]);
  assert.deepEqual(args.slice(-2), ["-p", "Task:\n--not an option"], "the prompt is last and cannot be read as an option");
  assert.ok(!args.includes("--dangerously-skip-permissions"));
});

test("the task is the newest user turn's text, without reminders, the routing marker or the ladder line", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "<system-reminder>CLAUDE.md contents</system-reminder>" }, { type: "text", text: "<!-- clauderipple-ladder %7B%7D -->\n[[ripple: gemini-4-hydrogen@xhigh]]\nFix the bug in a.ts." }] },
    { role: "assistant", content: [{ type: "text", text: "done" }] },
    { role: "user", content: "[[ripple: gemini-4-hydrogen]] Now also add a test.<system-reminder>x</system-reminder>" },
  ];
  assert.equal(extractTask(messages), "Now also add a test.");
  assert.equal(extractTask(messages.slice(0, 1)), "Fix the bug in a.ts.");
  assert.equal(extractTask([{ role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "y" }] }]), undefined);
});

test("the working directory comes from the environment block, in either spelling", () => {
  assert.equal(workingDirectory([{ type: "text", text: "a\n - Primary working directory: /w/one\n - Platform: darwin" }]), "/w/one");
  assert.equal(workingDirectory("<env>\nWorking directory: /w/two\n</env>"), "/w/two");
  assert.equal(workingDirectory("nothing here"), undefined);
});

test("a custom agent prompt that names another checkout does not move the task out of the worker's environment block", () => {
  const agentPrompt = "You review code. The main checkout is described like this:\n - Primary working directory: /repo/main\nNever edit it.";
  const environment = "# Environment\nYou have been invoked in the following environment: \n - Primary working directory: /repo/.claude/worktrees/agent-1\n - Is a git repository: true";
  assert.equal(workingDirectory([{ type: "text", text: "You are Claude Code." }, { type: "text", text: agentPrompt }, { type: "text", text: environment }]), "/repo/.claude/worktrees/agent-1");
  assert.equal(workingDirectory(`${agentPrompt.replace("Primary working", "Working")}\n<env>\nWorking directory: /w/env\n</env>`), "/w/env");
  // With no environment heading at all, the last such line is Claude Code's, not the prompt's.
  assert.equal(workingDirectory(`${agentPrompt}\n\n - Primary working directory: /w/last`), "/w/last");
});

test("agy gets the router's environment for its builds, less credentials and a proxy pointing at the router", () => {
  const kept = {
    PATH: "/bin", Path: "C:\\x", HOME: "/h", LC_ALL: "C", AGY_DEBUG: "1", ANTIGRAVITY_HOME: "/a",
    JAVA_HOME: "/jdk", NVM_DIR: "/nvm", CARGO_HOME: "/cargo", GOPATH: "/go", ANDROID_HOME: "/android", npm_config_cache: "/npm",
    HTTPS_PROXY: "http://corp-proxy:3128", http_proxy: "http://127.0.0.1:7890", NO_PROXY: "localhost", NODE_EXTRA_CA_CERTS: "/ca.pem",
  };
  const denied = {
    ANTHROPIC_API_KEY: "sk-ant-x", ANTHROPIC_AUTH_TOKEN: "t", ANTHROPIC_BASE_URL: "http://127.0.0.1:8791", OPENAI_API_KEY: "k", OPENAI_ORG_ID: "o",
    GEMINI_API_KEY: "g", GOOGLE_API_KEY: "g", COMMAND_CODE_API_KEY: "c", CLAUDE_CODE_OAUTH_TOKEN: "o", GITHUB_TOKEN: "gh",
    DEEPSEEK_API_KEY: "d", SOME_SECRET: "s", DB_PASSWORD: "p", my_service_apikey: "a",
    CLAUDERIPPLE_HOME: "/cr", CLAUDERIPPLE_ANTIGRAVITY_USER_AGENT: "ua",
    ALL_PROXY: "http://localhost:8791",
  };
  const env = agyEnvironment({ ...kept, ...denied, HTTPS_PROXY: kept.HTTPS_PROXY }, 8791);
  assert.deepEqual(Object.keys(env).sort(), Object.keys(kept).sort());
  // A proxy variable naming the router's own port is dropped; another port on loopback is the user's.
  assert.equal(agyEnvironment({ HTTPS_PROXY: "http://127.0.0.1:8791" }, 8791).HTTPS_PROXY, undefined);
  assert.equal(agyEnvironment({ https_proxy: "127.0.0.1:8791" }, 8791).https_proxy, undefined);
  assert.equal(agyEnvironment({ HTTPS_PROXY: "http://127.0.0.1:8791" }, 9000).HTTPS_PROXY, "http://127.0.0.1:8791");
});

// ---- Runs against a fake agy -------------------------------------------------------------------

test("a worker turn runs one agy task in its working directory and answers one end_turn text message", async () => {
  const fake = fakeAgy(SUCCESS);
  const cwd = workdir();
  process.env.ANTHROPIC_API_KEY_TEST_LEAK = "sk-ant-must-not-leak";
  process.env.AGY_TEST_PASSTHROUGH = "yes";
  process.env.CR_TEST_JAVA_HOME = "/jdk";
  try {
    const served = await serve(adapter(fake.cli), request(cwd, [{ role: "user", content: "[[ripple: agy-gemini-4-hydrogen@xhigh]]\nWrite the report." }], { stream: true }), { effort: "xhigh", conversation: "k1" });
    assert.equal(served.status, 200);
    assert.match(served.text, /"stop_reason":"end_turn"/);
    assert.doesNotMatch(served.text, /tool_use/);
    const text = answer(served.text);
    assert.match(text, /^Did the task\./);
    assert.match(text, /conversation `conv-1` · model `gemini-4-hydrogen-xhigh`/);
    assert.doesNotMatch(text, /git status/, "not a git repo: no git summary");
    // agy's input_tokens is the uncached part beside cache_read_tokens (measured: a real task reported
    // more cached reads than input), so both pass through as given; thinking counts as output.
    assert.deepEqual(served.outcome.usage, { input: 100, cached: 40, output: 25 });
    assert.match(served.text, /"usage":\{"input_tokens":100,"output_tokens":25,"cache_read_input_tokens":40,/);
    const [call] = fake.calls();
    assert.equal(fs.realpathSync(call!.cwd), fs.realpathSync(cwd));
    assert.deepEqual(call!.args.slice(-2), ["-p", "Write the report."]);
    assert.ok(call!.args.includes("gemini-4-hydrogen-xhigh"));
    assert.ok(!call!.args.includes("--conversation"));
    assert.ok(!call!.args.join(" ").includes("SECRET"), "Claude Code's system prompt and tools are not passed");
    assert.equal(call!.env.ANTHROPIC_API_KEY_TEST_LEAK, undefined);
    assert.equal(call!.env.AGY_TEST_PASSTHROUGH, "yes");
    assert.equal(call!.env.CR_TEST_JAVA_HOME, "/jdk", "a build tool's variable reaches agy's commands");
  } finally {
    delete process.env.ANTHROPIC_API_KEY_TEST_LEAK;
    delete process.env.AGY_TEST_PASSTHROUGH;
    delete process.env.CR_TEST_JAVA_HOME;
  }
});

test("a SendMessage follow-up continues the same agy conversation; a lost id starts fresh with a note", async () => {
  const fake = fakeAgy(SUCCESS);
  const cwd = workdir();
  const conversations = new Map<string, string>();
  await serve(adapter(fake.cli, {}, conversations), request(cwd, [{ role: "user", content: "First brief." }]), { conversation: "k2" });
  const followUp = [{ role: "user", content: "First brief." }, { role: "assistant", content: [{ type: "text", text: "Did the task." }] }, { role: "user", content: "Second message." }];
  await serve(adapter(fake.cli, {}, conversations), request(cwd, followUp), { conversation: "k2" });
  const [, second] = fake.calls();
  assert.deepEqual(second!.args.slice(second!.args.indexOf("--conversation"), second!.args.indexOf("--conversation") + 2), ["--conversation", "conv-1"]);
  assert.equal(second!.args.at(-1), "Second message.");
  // Another worker conversation, and one whose id is gone (a fresh map), get neither.
  await serve(adapter(fake.cli), request(cwd, followUp), { conversation: "k3" });
  const third = fake.calls()[2]!;
  assert.ok(!third.args.includes("--conversation"));
  assert.match(third.args.at(-1)!, /context was lost[\s\S]*Second message\.$/);
});

test("a follow-up that fails after agy started forgets the conversation, so the next one starts fresh with the note", async () => {
  const conversations = new Map<string, string>([["k4", "conv-old"]]);
  const cwd = workdir();
  const followUp = [{ role: "user", content: "First brief." }, { role: "assistant", content: [{ type: "text", text: "Did the task." }] }, { role: "user", content: "Second message." }];
  const failing = fakeAgy(`out({ event: "init", conversation_id: "conv-old" }); process.stderr.write("internal failure\\n"); process.exit(2);`);
  const failed = await serve(adapter(failing.cli, {}, conversations), request(cwd, followUp), { conversation: "k4" });
  assert.equal(failed.status, 502);
  assert.ok(failing.calls()[0]!.args.includes("conv-old"), "the failed follow-up did resume the conversation");
  assert.equal(conversations.has("k4"), false, "a conversation whose last turn failed is not resumed");
  const fake = fakeAgy(SUCCESS);
  const third = [...followUp, { role: "assistant", content: [{ type: "text", text: "error" }] }, { role: "user", content: "Third message." }];
  await serve(adapter(fake.cli, {}, conversations), request(cwd, third), { conversation: "k4" });
  const [call] = fake.calls();
  assert.ok(!call!.args.includes("--conversation"));
  assert.match(call!.args.at(-1)!, /context was lost[\s\S]*Third message\.$/);
  // A refusal before agy started (not signed in) leaves the conversation as it was.
  conversations.set("k5", "conv-keep");
  const signedOut = fakeAgy(`process.stderr.write("You are currently not signed in.\\n"); process.exit(1);`);
  await serve(adapter(signedOut.cli, {}, conversations), request(cwd, followUp), { conversation: "k5" });
  assert.equal(conversations.get("k5"), "conv-keep");
});

test("in a git repo the answer adds git status --short and git diff --stat taken after the run", async () => {
  const cwd = workdir();
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" });
  git("init", "-q");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
  fs.writeFileSync(path.join(cwd, "a.txt"), "one\n");
  git("add", "a.txt");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "a");
  const fake = fakeAgy(`fs.writeFileSync("a.txt", "one\\ntwo\\n"); fs.writeFileSync("b.txt", "new\\n");\n${SUCCESS}`);
  const served = await serve(adapter(fake.cli), request(cwd, [{ role: "user", content: "Edit." }]));
  const text = answer(served.text);
  assert.match(text, /`git status --short`:\n```\n M a\.txt\n\?\? b\.txt\n```/);
  assert.match(text, /`git diff --stat`:\n```\n a\.txt \| 1 \+\n 1 file changed, 1 insertion\(\+\)\n```/);
});

/** Runs `fn` with a fake `git` first on PATH (a shell script body), then restores PATH. */
async function withFakeGit<T>(body: string, fn: () => Promise<T>): Promise<T> {
  const dir = path.join(root, `git-${++counter}`);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "git"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${saved}`;
  try {
    return await fn();
  } finally {
    process.env.PATH = saved;
  }
}

test("the stream is kept alive while a slow git summary is taken after the run", async () => {
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const fake = fakeAgy(SUCCESS);
  const served = await withFakeGit(`sleep 1\nexec ${JSON.stringify(realGit)} "$@"`, () =>
    serve(adapter(fake.cli, { commitMs: 20, pingMs: 100 }), request(workdir(), [{ role: "user", content: "x" }], { stream: true })));
  assert.equal(served.status, 200);
  assert.match(answer(served.text), /^Did the task\./);
  const pings = served.text.split("event: ping").length - 1;
  assert.ok(pings >= 6, `${pings} pings: the keepalive stopped when agy exited, not when the answer was written`);
});

test("a git that leaves a process holding its pipes is cut off at the deadline, and the answer still comes", async () => {
  const fake = fakeAgy(SUCCESS);
  const t0 = Date.now();
  let helper = 0;
  const pidFile = path.join(root, `git-helper-${++counter}.pid`);
  const served = await withFakeGit(`sleep 60 &\necho $! > ${JSON.stringify(pidFile)}\necho true`, () =>
    serve(adapter(fake.cli, { gitTimeoutMs: 500 }), request(workdir(), [{ role: "user", content: "x" }])));
  try {
    helper = Number(fs.readFileSync(pidFile, "utf8"));
    assert.equal(served.status, 200);
    assert.match(answer(served.text), /^Did the task\./);
    assert.ok(Date.now() - t0 < 10_000, `answered after ${Date.now() - t0} ms`);
    await new Promise((r) => setTimeout(r, 200));
    assert.throws(() => process.kill(helper, 0), "the process git left was stopped with it");
  } finally {
    try { if (helper) process.kill(helper, "SIGKILL"); } catch { /* gone */ }
  }
});

test("no working directory, or one that does not exist: refused, nothing runs", async () => {
  const fake = fakeAgy(SUCCESS);
  const none = await serve(adapter(fake.cli), request(null, [{ role: "user", content: "x" }]));
  assert.equal(none.status, 400);
  assert.match(none.text, /no working directory/);
  const gone = await serve(adapter(fake.cli), request(path.join(root, "missing"), [{ role: "user", content: "x" }]));
  assert.equal(gone.status, 400);
  assert.match(gone.text, /does not exist/);
  assert.equal(fake.calls().length, 0);
});

test("not signed in: nothing written, a 401 that says how to sign in, offered to a fallback", async () => {
  const fake = fakeAgy(`process.stderr.write("Welcome back! You are currently not signed in.\\n"); process.exit(1);`);
  const served = await serve(adapter(fake.cli), request(workdir(), [{ role: "user", content: "x" }], { stream: true }));
  assert.equal(served.outcome.status, 401);
  assert.ok(served.outcome.unwritten, "left unwritten for the caller's fallback");
  assert.match(served.outcome.unwritten!.body, /run `agy` once on the router host to sign in/);
});

test("one model's quota spent: an unwritten 429 that rests that model only, so the ladder falls back", async () => {
  const fake = fakeAgy(`process.stderr.write('AGY_ERROR: {"short_error":"You have exhausted your quota on this model.","model":"gemini-4-hydrogen-high"}\\n'); out({ type: "result", status: "ERROR", finished_reason: "error", response: "" }); process.exit(3);`);
  const served = await serve(adapter(fake.cli), request(workdir(), [{ role: "user", content: "x" }]));
  assert.equal(served.outcome.status, 429);
  assert.equal(served.outcome.modelUnavailable?.reason, "quota_exhausted");
  assert.equal(served.outcome.exhaustion, undefined, "the connection's other models are not rested");
  assert.equal(served.outcome.unwritten?.headers["x-should-retry"], "false");
  assert.match(served.outcome.unwritten!.body, /rate_limit_error/);
});

test("a model-scoped quota refusal rests only the model even when the words that say so are not the shown summary", async () => {
  // The shown detail is the short error, which says nothing of scope; agy's stderr says "on this model".
  const elsewhere = fakeAgy(`process.stderr.write("You have exhausted your quota on this model.\\n"); process.stderr.write('AGY_ERROR: {"short_error":"Quota exceeded.","model":"gemini-4-hydrogen-high"}\\n'); process.exit(3);`);
  const first = await serve(adapter(elsewhere.cli), request(workdir(), [{ role: "user", content: "x" }]));
  assert.equal(first.outcome.modelUnavailable?.reason, "quota_exhausted");
  assert.equal(first.outcome.exhaustion, undefined, "the connection's other models are not rested");
  // A long message whose scope comes past the shown summary's 300 characters.
  const long = fakeAgy(`process.stderr.write("You have exhausted your quota. ${"Details follow. ".repeat(30)}This limit applies on this model only.\\n"); process.exit(3);`);
  const second = await serve(adapter(long.cli), request(workdir(), [{ role: "user", content: "x" }]));
  assert.equal(second.outcome.modelUnavailable?.reason, "quota_exhausted");
  assert.equal(second.outcome.exhaustion, undefined);
});

test("the account's quota spent: the whole connection rests", async () => {
  // The AGY_ERROR JSON carries a `model` field; only agy's words decide the scope.
  const fake = fakeAgy(`process.stderr.write('AGY_ERROR: {"short_error":"You have exhausted your quota.","model":"gemini-4-hydrogen-high"}\\n'); process.exit(3);`);
  const served = await serve(adapter(fake.cli), request(workdir(), [{ role: "user", content: "x" }]));
  assert.equal(served.outcome.exhaustion?.reason, "quota_exhausted");
  assert.equal(served.outcome.modelUnavailable, undefined);
});

test("a refusal after agy took a step is final: nothing handed on, no retry, git status listed, no conversation kept", async () => {
  const cwd = workdir();
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" });
  git("init", "-q");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
  const fake = fakeAgy(`out({ event: "init", conversation_id: "conv-q" }); out({ event: "step_update", step_update: { conversation_id: "conv-q", step_index: 1, step_type: "tool_call" } }); fs.writeFileSync("half.txt", "x"); process.stderr.write("You have exhausted your quota.\\n"); process.exit(3);`);
  const conversations = new Map<string, string>();
  const served = await serve(adapter(fake.cli, {}, conversations), request(cwd, [{ role: "user", content: "Edit." }]), { conversation: "kq" });
  assert.equal(served.outcome.unwritten, undefined, "not offered to a fallback: it may have edited the folder");
  assert.equal(served.status, 429);
  assert.equal(served.headers["x-should-retry"], "false");
  assert.match(served.text, /may have partly run/);
  assert.match(served.text, /\?\? half\.txt/, "the error lists git status");
  assert.equal(conversations.size, 0, "a failed task's conversation is not continued");
  // The same refusal with nothing past `init` ran nothing, and is handed on.
  const early = fakeAgy(`out({ event: "init", conversation_id: "conv-e" }); process.stderr.write("You have exhausted your quota.\\n"); process.exit(3);`);
  const handed = await serve(adapter(early.cli), request(workdir(), [{ role: "user", content: "x" }]));
  assert.ok(handed.outcome.unwritten, "a refusal before any step may fall back");
});

test("a task failure is answered as an error with agy's words, token-like text redacted", async () => {
  const fake = fakeAgy(`process.stderr.write("boom: token=abcdefghijklmnopqrstuvwxyz0123456789\\n"); process.exit(1);`);
  const served = await serve(adapter(fake.cli), request(workdir(), [{ role: "user", content: "x" }]));
  assert.equal(served.status, 502);
  assert.equal(served.outcome.unwritten, undefined, "a failed task is not re-run elsewhere");
  assert.match(served.text, /Antigravity CLI failed \(exit 1\)/);
  assert.doesNotMatch(served.text, /abcdefghijklmnop/);
});

test("a silent agy is stopped after the stall window; once it had started, the failure is final", async () => {
  const fake = fakeAgy(`out({ type: "init", conversation_id: "conv-s" }); setInterval(() => {}, 1000);`);
  const served = await serve(adapter(fake.cli, { stallMs: 400 }), request(workdir(), [{ role: "user", content: "x" }]));
  assert.equal(served.status, 529);
  assert.equal(served.headers["x-should-retry"], "false", "Claude Code must not run the same instruction again");
  assert.match(served.text, /may have partly run/);
  assert.equal(served.outcome.unwritten, undefined);
  const pid = fake.calls()[0]!.pid;
  await new Promise((r) => setTimeout(r, 200));
  assert.throws(() => process.kill(pid, 0), "the stalled process was killed");
});

test("a long task that keeps reporting steps is not stopped, and the open stream is kept alive with pings", async () => {
  const fake = fakeAgy(`out({ type: "init", conversation_id: "conv-l" }); for (let i = 0; i < 8; i++) { await sleep(100); out({ type: "step_update", step_type: "tool" }); }\n${SUCCESS.replace(/conv-1/g, "conv-l")}`);
  const served = await serve(adapter(fake.cli, { stallMs: 400, commitMs: 50, pingMs: 100 }), request(workdir(), [{ role: "user", content: "x" }], { stream: true }));
  assert.equal(served.status, 200);
  assert.match(served.text, /^event: message_start/);
  assert.match(served.text, /event: ping/);
  assert.match(answer(served.text), /^Did the task\./);
  assert.match(served.text, /"stop_reason":"end_turn"/);
});

test("a stream already open reports a later failure as an SSE error", async () => {
  const fake = fakeAgy(`await sleep(200); process.stderr.write("internal failure\\n"); process.exit(2);`);
  const served = await serve(adapter(fake.cli, { commitMs: 50, pingMs: 1000 }), request(workdir(), [{ role: "user", content: "x" }], { stream: true }));
  assert.equal(served.status, 200);
  assert.match(served.text, /event: error\ndata: \{"type":"error","error":\{"type":"api_error"/);
  assert.equal(served.outcome.status, 502);
});

test("a worker that leaves stops its agy task", async () => {
  const fake = fakeAgy(`out({ type: "init" }); setInterval(() => out({ type: "step_update" }), 50);`);
  const served = await serve(adapter(fake.cli, { commitMs: 20 }), request(workdir(), [{ role: "user", content: "x" }], { stream: true }), { abortAfterMs: 1_500 });
  assert.equal(served.outcome.status, 0);
  const pid = fake.calls()[0]!.pid;
  await new Promise((r) => setTimeout(r, 200));
  assert.throws(() => process.kill(pid, 0), "the task's process was killed");
});

test("a process agy leaves running with its pipes does not hold the answer", async () => {
  // agy starts a background process that inherits stdout/stderr (a dev server, a watcher), then
  // finishes. Its pipes stay open as long as that process lives, so `close` never comes.
  const leftover = `const { spawn } = await import("node:child_process"); const bg = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: ["ignore", "inherit", "inherit"] }); bg.unref(); fs.writeFileSync("bg.pid", String(bg.pid));`;
  const cwd = workdir();
  const fake = fakeAgy(`${leftover}\n${SUCCESS}`);
  const t0 = Date.now();
  const served = await serve(adapter(fake.cli), request(cwd, [{ role: "user", content: "x" }]));
  const background = Number(fs.readFileSync(path.join(cwd, "bg.pid"), "utf8"));
  try {
    assert.equal(served.status, 200);
    assert.match(answer(served.text), /^Did the task\./);
    assert.ok(Date.now() - t0 < 5_000, `answered ${Date.now() - t0} ms after start, not when the background process ended`);
  } finally {
    try { process.kill(background, "SIGKILL"); } catch { /* gone */ }
  }
});

test("when agy exits, what it left running is stopped before the answer, so nothing changes files after it", { skip: process.platform === "win32" }, async () => {
  // A background command agy started keeps editing the folder after agy itself has finished.
  const cwd = workdir();
  const late = path.join(cwd, "late.txt");
  const writer = `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(late)}, "x"), 600); setTimeout(() => {}, 60000);`;
  const fake = fakeAgy(`const { spawn } = await import("node:child_process"); const bg = spawn(process.execPath, ["-e", ${JSON.stringify(writer)}], { stdio: "ignore" }); bg.unref(); fs.writeFileSync("bg.pid", String(bg.pid));\n${SUCCESS}`);
  const served = await serve(adapter(fake.cli), request(cwd, [{ role: "user", content: "x" }]));
  const background = Number(fs.readFileSync(path.join(cwd, "bg.pid"), "utf8"));
  try {
    assert.equal(served.status, 200);
    assert.match(answer(served.text), /^Did the task\./);
    assert.throws(() => process.kill(background, 0), "the process agy left was stopped by the time the answer came");
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(fs.existsSync(late), false, "nothing agy left behind changed the folder after the answer");
  } finally {
    try { process.kill(background, "SIGKILL"); } catch { /* gone */ }
  }
});

test("a stall stops agy's whole process group, the tools it started included", async () => {
  const cwd = workdir();
  const fake = fakeAgy(`const { spawn } = await import("node:child_process"); const bg = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" }); fs.writeFileSync("bg.pid", String(bg.pid)); out({ event: "init", conversation_id: "conv-g" }); setInterval(() => {}, 1000);`);
  const served = await serve(adapter(fake.cli, { stallMs: 400 }), request(cwd, [{ role: "user", content: "x" }]));
  const background = Number(fs.readFileSync(path.join(cwd, "bg.pid"), "utf8"));
  try {
    assert.notEqual(served.status, 200);
    await new Promise((r) => setTimeout(r, 300));
    assert.throws(() => process.kill(background, 0), "the tool agy started was stopped with it");
  } finally {
    try { process.kill(background, "SIGKILL"); } catch { /* gone */ }
  }
});

test("concurrent worker turns each run their own agy at the same time", async () => {
  const fake = fakeAgy(`await sleep(400);\n${SUCCESS}`);
  const a = adapter(fake.cli);
  await Promise.all([serve(a, request(workdir(), [{ role: "user", content: "one" }])), serve(a, request(workdir(), [{ role: "user", content: "two" }]))]);
  const [first, second] = fake.calls();
  assert.ok(Math.abs(first!.at - second!.at) < 350, "the second started before the first finished");
});

// ---- Connection: probe and config --------------------------------------------------------------

test("the dashboard probe lists agy's models, and says how to sign in when listing fails", async () => {
  const listing = fakeAgy(`if (process.argv[2] === "models") { process.stderr.write("Fetching available models...\\n"); process.stdout.write("gemini-4-neon-high\\tGemini 4 Neon (High)\\ngemini-4-neon-low\\tGemini 4 Neon (Low)\\n"); }`);
  assert.deepEqual(await probeAntigravityCli({ cli: listing.cli }), { ok: true, auth: "ok", models: [{ id: "agy-gemini-4-neon", name: "Gemini 4 Neon", effortLevels: ["low", "high"] }] });
  const signedOut = fakeAgy(`process.stderr.write("You are currently not signed in.\\n"); process.exit(1);`);
  const failed = await probeAntigravityCli({ cli: signedOut.cli });
  assert.equal(failed.ok, false);
  assert.equal(failed.auth, "missing");
  assert.match(failed.error ?? "", /run `agy` once on the router host to sign in/);
  assert.equal((await probeAntigravityCli({ cli: path.join(root, "no-such-agy") })).auth, "missing-cli");
});

test("agy's models never collide with the Google provider's or the Claude pool's ids; their workers and markers route to agy", () => {
  const listed = "gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\ngemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n";
  const cfg = {
    ...DEFAULTS, routes: {}, direct: [], aliases: {},
    providers: {
      gemini: { type: "google" as const, auth: "api-key" as const, apiKey: "k", models: [{ id: "gemini-4-hydrogen", effortLevels: ["low", "high"] }] },
      claude: { type: "anthropic" as const, auth: "claude-code" as const, accountPool: true, models: [{ id: "claude-opus-5-5" }] },
      agy: { type: "antigravity-cli" as const, models: parseAgyModels(listed) },
    },
  };
  assert.deepEqual(validate(cfg), []);
  const marker = (text: string) => ({ messages: [{ role: "user", content: `${text}\nDo it.` }] });
  // The Google provider's and the Claude pool's bare ids keep their owners.
  assert.equal(resolve("gemini-4-hydrogen", {}, cfg)?.provider, "gemini");
  assert.equal(decide("claude-opus-5-5", marker("plain"), cfg, "turn", true).route?.provider, "claude");
  assert.equal(decide("claude-opus-5-5", marker("[[ripple: claude-opus-5-5]]"), cfg, "turn", true).route?.provider, "claude");
  // agy's own ids route to agy, by model or by marker, and agy is handed its own id.
  for (const [asked, effort, sent] of [["agy-gemini-4-hydrogen", "xhigh", "gemini-4-hydrogen-xhigh"], ["agy-claude-opus-5-5", "high", "claude-opus-5-5-high"]] as const) {
    const byMarker = decide("claude-opus-5-5", marker(`[[ripple: ${asked}@${effort}]]`), cfg, "turn");
    assert.equal(byMarker.refusal, null, asked);
    assert.deepEqual([byMarker.route?.provider, byMarker.route?.model, byMarker.route?.effort], ["agy", asked, effort]);
    assert.equal(agyModelChoice(byMarker.route!.model, byMarker.route!.effort, cfg.providers.agy.models).model, sent);
  }
  // Each model gets its own unqualified worker named after its agy- id.
  const dir = fs.mkdtempSync(path.join(root, "agents-"));
  syncAgentFiles(cfg, dir, undefined, { manifestPath: path.join(dir, "manifest.json") });
  const files = fs.readdirSync(dir).filter((name) => name.endsWith(".md")).sort();
  assert.ok(files.includes("agy-gemini-4-hydrogen.md") && files.includes("agy-claude-opus-5-5.md") && files.includes("gemini-4-hydrogen.md"), files.join(" "));
  assert.match(fs.readFileSync(path.join(dir, "agy-gemini-4-hydrogen.md"), "utf8"), /^model: agy-gemini-4-hydrogen(?:@\w+)?$/m);
  assert.match(fs.readFileSync(path.join(dir, "gemini-4-hydrogen.md"), "utf8"), /^model: gemini-4-hydrogen(?:@\w+)?$/m);
});

test("config accepts an antigravity-cli connection and refuses a model wire on it", () => {
  const base = { ...DEFAULTS, routes: {}, direct: [], aliases: {} };
  assert.deepEqual(validate({ ...base, providers: { agy: { type: "antigravity-cli", models: [{ id: "gemini-4-neon", effortLevels: ["low"] }] } } }), []);
  assert.match(validate({ ...base, providers: { agy: { type: "antigravity-cli", models: [{ id: "m", wire: "chat" }] } } }).join(" "), /cannot set wire/);
});
