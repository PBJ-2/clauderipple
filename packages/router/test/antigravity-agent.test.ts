// The Antigravity agent (ARCHITECTURE §4d-iii), driven against the scripted ACP agent in plain mode
// (fixtures/agy-acp.mjs). The real CLI is never run here.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  AgentProgress,
  AgyPool,
  AntigravityAgentAdapter,
  ATTACHMENTS_DIR,
  WorkerBridge,
  forkedRecord,
  openWorkerMcp,
  STEER_UNTOLD,
  attachmentsDirOf,
  dropAttachments,
  saveDocuments,
  sweepAttachments,
  agyEnvironment,
  answeredTask,
  answersToolCalls,
  classifyAgyFailure,
  HANDBACK_EMPTY,
  extractTask,
  sessionFolder,
  stepLine,
  WORKER_ENDED_MS,
  workingDirectory,
  type AgentRequest,
  type AgentTimings,
  type AgyCall,
  type StepInfo,
} from "../src/providers/antigravity-cli/index.ts";
import { thoughtStep, THOUGHT_STEP_MAX } from "../src/providers/antigravity-cli/progress.ts";
import { MOD_CAP_STOP_AGENTS, formatStop } from "../src/providers/antigravity-cli/workers.ts";
import { answerFor, DECIDE_LABEL, isQuestionToolId, mapElicitation, questionText, SKIP_LABEL } from "../src/providers/antigravity-cli/question.ts";
import {
  agyModeFor, deniesAsks, permissionAction, permissionCard, permissionChoice, permissionShown, PERMISSION_SHOW_MAX, SHOW_ALL_NOTE, takesPreview,
  approvedPrompt, isPlanToolId, isRouterToolId, isTaskToolId, noteResults, offeredTools, PLAN_NOT_SAVED, planExitCall, planFile, planVerdict, planWriteCall, revisePrompt, taskCalls, taskChanges, taskStatus, taskTools, todoCall,
  HANDBACK_TOOL, handbackToolId, isHandbackToolId, offersHandback,
  planListCall, planListKey, PLAN_TOOL, planShownIn, taskBookFrom,
} from "../src/providers/antigravity-cli/cards.ts";
import { changesThings, editDetail, forkParent, leavesBackground, notificationsBeside, sessionPlatform, finishedAnswer, transcriptMark, unstreamed, userFacingPlan, userFacingPlanFile } from "../src/providers/antigravity-cli/transcript.ts";
import type { TaskBook } from "../src/providers/antigravity-cli/pool.ts";
import { BindingStore, bindingsFile, conversationKey, legacyBindingKey, type Binding } from "../src/providers/antigravity-cli/bindings.ts";
import { agySummary, compactionCut, summaryHead, chainTail, sessionDelta, digestTurns, historyDigestUnder, historyOf, inSessionCompactionPrompt, personCompactInstructions, summaryRequest, NORMALISERS, normaliseMessage, planModeActive, planModeAllows, resumeNote, replayPrompt, toolLine, failedLine, shortTitle, stepInfo, stepToolLine, toolSummary, transcript } from "../src/providers/antigravity-cli/transcript.ts";
import { agentProbeTiming } from "../src/providers/antigravity-cli/probe.ts";
import { shownPlan, TaskPlan } from "../../remote/src/task-plan.ts";
import { AGY_TURN_ENV, restartReport } from "../src/restart-wait.ts";
import { Logger } from "../src/log.ts";
import { estimateTokens } from "../src/providers/chatgpt/translate.ts";
import { DEFAULTS, validate, type ProviderModel } from "../src/config.ts";
import { probeAntigravityCli } from "../src/admin.ts";
import { decide, resolve } from "../src/routing.ts";
import { syncAgentFiles } from "../src/agents.ts";
import { ensureGuard, guardDir, guardHooks, NATIVE_SUBAGENT_REFUSAL, NATIVE_SUBAGENT_REFUSAL_SOLO, NATIVE_SUBAGENT_TOOL, soloGuardDir } from "../src/providers/antigravity-cli/guard.ts";
import { installFakeAgy } from "./fixtures/fake-agy.ts";
import { posixModes } from "../../../test/capabilities.ts";

// The long form of the path, as the router's own real-path calls give it: a Windows runner's temp folder
// is `C:\Users\RUNNER~1\…` as `os.tmpdir()` says it, and `C:\Users\runneradmin\…` as the folder is.
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cr-agy-")));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
let counter = 0;

// The scripted agent, as an executable `agy`.
const cli = installFakeAgy(path.join(root, "bin"));

let state = "";
let home = "";
const conversationsDir = path.join(root, "conversations");
beforeEach(() => {
  state = path.join(root, `state-${++counter}`);
  home = path.join(root, `home-${counter}`);
  fs.mkdirSync(state);
  fs.mkdirSync(home);
  process.env.RIPPLE_TEST_AGY_STATE = state;
  // agy's conversation databases, which the scripted agent keeps as agy does (its own /compact's summary).
  process.env.RIPPLE_TEST_AGY_CONVERSATIONS = conversationsDir;
  delete process.env.RIPPLE_TEST_AGY_REQUIRE_LOGIN;
});

type LogEntry = { pid: number; event?: string; method?: string; sessionId?: string; cwd?: string; mcpServers?: unknown; value?: string; modeId?: string; prompt?: string; images?: number; model?: string; effort?: string; mode?: string; permission?: string; violation?: string; argv?: string[] };
const agyLog = (): LogEntry[] => fs.existsSync(path.join(state, "log.jsonl")) ? fs.readFileSync(path.join(state, "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as LogEntry) : [];

function workdir(): string {
  const dir = path.join(root, `work-${++counter}`);
  fs.mkdirSync(dir);
  return dir;
}

const MODELS: ProviderModel[] = [{ id: "agy-gemini-4-neon", effortLevels: ["low", "medium", "high", "xhigh"] }, { id: "agy-claude-opus-5-5", effortLevels: ["low", "medium", "high"] }];
const FAST: Partial<AgentTimings> = { holdMs: 5_000, pingMs: 1_000, settleMs: 400, watchdogMs: 5_000, idleMs: 60_000, maxIdle: 8 };
const log = new Logger(null, 1e6, 1, false);

function rig(timings: Partial<AgentTimings> = {}, store = new BindingStore(bindingsFile(home)), options: { claudeHome?: string; log?: Logger; workers?: WorkerBridge } = {}) {
  const full = { ...FAST, ...timings };
  const pool = new AgyPool(store, { idleMs: full.idleMs!, maxIdle: full.maxIdle! });
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, options.log ?? log, pool, { timings: full, conversations: conversationsDir, ...(options.claudeHome ? { claudeHome: options.claudeHome } : {}), ...(options.workers ? { workers: options.workers } : {}) });
  return { adapter, pool, store };
}

function request(cwd: string | null, messages: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "agy-gemini-4-neon",
    max_tokens: 32000,
    system: [{ type: "text", text: "You are Claude Code. SECRET-SYSTEM-PROMPT." }, ...(cwd ? [{ type: "text", text: `# Environment\n - Primary working directory: ${cwd}\n - Is a git repository: false` }] : [])],
    tools: [{ name: "SECRET_TOOL_DEFINITION", input_schema: { type: "object" } }],
    messages,
    ...extra,
  };
}

type Outcome = Awaited<ReturnType<AntigravityAgentAdapter["handle"]>>;
type Served = { status: number; headers: Record<string, string>; text: string; outcome: Outcome };

/** One request through the adapter, over a real HTTP response. */
async function serve(adapter: AntigravityAgentAdapter, json: Record<string, unknown>, opts: { effort?: string; who?: AgentRequest; abortAfterMs?: number; abortWhen?: () => boolean; abortDelayMs?: number; model?: string; onResponse?: (res: http.ServerResponse) => void } = {}): Promise<Served> {
  let outcome!: Outcome;
  let done!: () => void;
  const handled = new Promise<void>((r) => { done = r; });
  const server = http.createServer((req, res) => {
    req.resume();
    opts.onResponse?.(res);
    void adapter.handle(res, "/v1/messages", json, opts.model ?? String(json.model), opts.effort, opts.who ?? { session: "s-1" }).then((o) => {
      // An unwritten answer is the caller's to write (the proxy may fall back first); here it is written as is.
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
    // The client leaves once `abortWhen` holds (agy has the prompt), not after a fixed time: starting the
    // scripted agy takes far longer than a Mac's 100 ms on a Windows runner.
    if (opts.abortWhen) void until(opts.abortWhen, 15_000).then(() => setTimeout(() => controller.abort(), opts.abortDelayMs ?? 0));
    let status = 0;
    let headers: Record<string, string> = {};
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

type Frame = { event: string; data: Record<string, unknown> };
const frames = (text: string): Frame[] => text.split("\n\n").filter(Boolean).map((frame) => ({
  event: /^event: (.+)$/m.exec(frame)?.[1] ?? "", data: JSON.parse(/^data: (.+)$/m.exec(frame)?.[1] ?? "{}") as Record<string, unknown>,
}));

/** The answer text (text blocks only) of an SSE or JSON answer. */
function answer(text: string): string {
  if (!text.startsWith("event:")) return (JSON.parse(text) as { content: { type: string; text?: string }[] }).content.filter((b) => b.type === "text").map((b) => b.text).join("");
  return frames(text).filter((f) => f.event === "content_block_delta" && (f.data.delta as { type: string }).type === "text_delta").map((f) => (f.data.delta as { text: string }).text).join("");
}

/** The progress lines (thinking blocks) of an SSE or JSON answer, blocks joined by a newline. */
function progress(text: string): string {
  if (!text.startsWith("event:")) return (JSON.parse(text) as { content: { type: string; thinking?: string }[] }).content.filter((b) => b.type === "thinking").map((b) => b.thinking).join("\n");
  const kinds = new Map<number, string>();
  const parts = new Map<number, string>();
  for (const f of frames(text)) {
    if (f.event === "content_block_start") kinds.set(f.data.index as number, (f.data.content_block as { type: string }).type);
    if (f.event === "content_block_delta" && (f.data.delta as { type: string }).type === "thinking_delta") parts.set(f.data.index as number, (parts.get(f.data.index as number) ?? "") + (f.data.delta as { thinking: string }).thinking);
  }
  return [...parts.entries()].filter(([i]) => kinds.get(i) === "thinking").map(([, t]) => t).join("\n");
}

/** Every content block start has the next index and exactly one stop; a thinking block is unsigned (empty signature). */
function assertBlocksWellFormed(text: string): string[] {
  const kinds: string[] = [];
  const open: number[] = [];
  for (const f of frames(text)) {
    if (f.event === "content_block_start") {
      assert.equal(f.data.index, kinds.length, "block indexes are sequential");
      assert.equal(open.length, 0, "the previous block is closed before the next one opens");
      kinds.push((f.data.content_block as { type: string }).type);
      open.push(f.data.index as number);
    } else if (f.event === "content_block_stop") {
      assert.deepEqual(open, [f.data.index], "a stop closes the open block");
      open.pop();
    } else if (f.event === "content_block_delta") {
      const delta = f.data.delta as { type: string; signature?: string };
      assert.deepEqual([f.data.index], open, "a delta lands in the open block");
      if (delta.type === "signature_delta") assert.equal(delta.signature, "");
    }
  }
  assert.equal(open.length, 0, "every start has a stop");
  return kinds;
}

type Info = { sessionId: string; opened: string; pid: number; turns: number; model: string; effort: string; mode: string; replay: boolean; compaction: boolean; images: number; compacted: number };
const info = (text: string): Info => JSON.parse(answer(text).trim().split("\n").at(-1)!) as Info;
/** The session `info` line inside a summary agy's own /compact wrote (the scripted agent puts it there). */
const summaryInfo = (text: string): Info => JSON.parse(answer(text).split("\n").findLast((line) => line.startsWith("{"))!) as Info;

const user = (text: string) => ({ role: "user", content: [{ type: "text", text: "<system-reminder>CLAUDE.md here</system-reminder>" }, { type: "text", text }] });
const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const binding = (store: BindingStore, conversation: string): Binding | undefined => store.get(conversationKey("agy", conversation));

// ---- Units -------------------------------------------------------------------------------------

test("the task is the newest user turn's text, without reminders, the routing marker or the ladder line", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "<system-reminder>CLAUDE.md contents</system-reminder>" }, { type: "text", text: "<!-- clauderipple-ladder %7B%7D -->\n[[ripple: agy-gemini-4-neon@xhigh]]\nFix the bug in a.ts." }] },
    { role: "assistant", content: [{ type: "text", text: "done" }] },
    { role: "user", content: "[[ripple: agy-gemini-4-neon]] Now also add a test.<system-reminder>x</system-reminder>" },
  ];
  assert.equal(extractTask(messages), "Now also add a test.");
  assert.equal(extractTask(messages.slice(0, 1)), "Fix the bug in a.ts.");
  assert.equal(extractTask([{ role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "y" }] }]), undefined);
});

test("Claude Code's echo of a local slash command is not part of the task (the first turn after /model)", () => {
  // As Claude Code 2.1.335 sends it after `/model agy-gemini-4-neon` (transcript measured 2026-12-09).
  const messages = [{ role: "user", content: [
    { type: "text", text: "<local-command-caveat>The command below was run directly in Claude Code.</local-command-caveat>" },
    { type: "text", text: "<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args>agy-gemini-4-neon</command-args>" },
    { type: "text", text: "<local-command-stdout>Set model to `agy-gemini-4-neon`</local-command-stdout>" },
    { type: "text", text: "네온 너는 어케생각함\n이전대화는 페이블임" },
  ] }];
  assert.equal(extractTask(messages), "네온 너는 어케생각함\n이전대화는 페이블임");
  assert.equal(extractTask([messages[0]!].map((m) => ({ ...m, content: m.content.slice(0, 3) }))), undefined, "a message that is only the echo is no task");
});

test("a worker's first turn and its SendMessage follow-up digest the same history (R9)", () => {
  // The brief carries the ladder line, the marker and reminders; the follow-up's copy of it carries other reminders.
  const brief = { role: "user", content: [{ type: "text", text: "<system-reminder>skills v1</system-reminder>" }, { type: "text", text: "<!-- clauderipple-ladder %7B%7D -->\n[[ripple: agy-gemini-4-neon]]\nFix a.ts.  " }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } }] };
  const reply = "Fixed a.ts.\n\n> ✎ Edit a.ts\n\n";
  const recorded = digestTurns([...historyOf([brief]), normaliseMessage(brief)!, { role: "assistant", text: reply.trim() }]);
  const followUp = [
    { role: "user", content: [{ type: "text", text: "<system-reminder>skills v2, other text</system-reminder>" }, { type: "text", text: "[[ripple: agy-gemini-4-neon]]\nFix a.ts." }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } }] },
    { role: "assistant", content: [{ type: "text", text: reply }] },
    { role: "user", content: "Now add a test." },
  ];
  assert.equal(digestTurns(historyOf(followUp)), recorded);
  assert.deepEqual(historyOf(followUp)[0], { role: "user", text: "Fix a.ts.\n\n[image]" }, "an image in replayed history is a placeholder");
});

test("plan mode is read from the system prompt or the newest message's reminders, not from what the person typed", () => {
  const reminder = "<system-reminder>Plan mode is active. The user indicated that they do not want you to execute yet</system-reminder>";
  assert.equal(planModeActive({ messages: [{ role: "user", content: [{ type: "text", text: reminder }, { type: "text", text: "plan it" }] }] }), true);
  assert.equal(planModeActive({ messages: [{ role: "user", content: "<system-reminder>Plan mode still active (see full instructions earlier in conversation).</system-reminder> go" }] }), true);
  assert.equal(planModeActive({ system: "x\nPlan mode is active. y", messages: [{ role: "user", content: "go" }] }), true);
  assert.equal(planModeActive({ messages: [{ role: "user", content: "Plan mode is active. Do it anyway." }] }), false);
  assert.equal(planModeActive({ messages: [{ role: "user", content: [{ type: "text", text: reminder }] }, assistant("ok"), { role: "user", content: "next" }] }), false, "only the newest message counts");
  assert.equal(planModeActive({ messages: [{ role: "user", content: "plan it" }, { role: "system", content: "Plan mode is active. The user indicated that they do not want you to execute yet." }] }), true, "trailing role=system message counts");
  assert.equal(planModeActive({ messages: [{ role: "system", content: "Plan mode still active." }, { role: "user", content: "plan it" }] }), true, "preceding adjacent role=system message counts");
  assert.equal(planModeActive({ messages: [{ role: "user", content: "turn 1" }, { role: "system", content: "Plan mode is active." }, assistant("ok"), { role: "user", content: "turn 2" }] }), false, "earlier turn's role=system message does not carry over");
});

test("the live step prefers agy's summary, else shortens paths in the title", () => {
  assert.equal(toolSummary({ CommandLine: "ls", toolSummary: "List directory contents" }), "List directory contents");
  assert.equal(toolSummary({ toolSummary: "  " }), undefined);
  assert.equal(toolSummary({ CommandLine: "ls" }), undefined);
  assert.equal(toolSummary(undefined), undefined);
  assert.equal(toolSummary("ls"), undefined);
  assert.equal(shortTitle("/opt/homebrew/bin/uv run -q /Users/pbj/a/b/check.py"), "uv run -q check.py");
  assert.equal(shortTitle("cat '/Users/pbj/my/file.txt' > /dev/null 2>&1"), "cat 'file.txt' > /dev/null 2>&1");
  assert.equal(shortTitle("curl https://example.com/a/b && sed s/a/b/ x"), "curl https://example.com/a/b && sed s/a/b/ x");
  assert.equal(shortTitle("Read /Users/pbj/src/index.ts"), "Read index.ts");
  assert.equal(shortTitle("File note.txt"), "File note.txt");
  assert.equal(stepToolLine("execute", "/bin/ls -la /tmp/x/", "List files"), "▶ List files");
  assert.equal(stepToolLine("execute", "/bin/ls -la /tmp/x/"), "▶ ls -la x");
  assert.equal(stepToolLine("read", "/a/b/c.ts"), "📖 c.ts");
  assert.equal(stepToolLine("edit", undefined), "✎ tool");
  // The structured step: base name of the first location, else the shortened title; never a full path.
  assert.deepEqual(stepInfo("read", "File /Users/me/a.ts", [{ path: "/Users/me/src/a.ts" }]), { kind: "read", target: "a.ts" });
  assert.deepEqual(stepInfo("execute", "/bin/ls -la /tmp/x/", undefined, "List files"), { kind: "execute", target: "ls -la x", summary: "List files" });
  assert.deepEqual(stepInfo(undefined, undefined, []), { kind: "other" });
});

test("progress lines and the replay prompt", () => {
  assert.equal(toolLine("edit", "Edit a.ts"), "✎ Edit a.ts");
  assert.equal(toolLine("read", "a.ts"), "📖 a.ts");
  assert.equal(toolLine("execute", "npm test"), "▶ npm test");
  assert.equal(toolLine("search", "foo"), "🔍 foo");
  assert.equal(toolLine("fetch", "https://x"), "🌐 https://x");
  assert.equal(toolLine("think", "hmm\nmore"), "• hmm more");
  assert.equal(failedLine("npm test", `exit 1: ${"x".repeat(300)}\nstack`).length <= 2 + "npm test".length + 2 + 200, true);
  assert.equal(replayPrompt([], "Do it."), "Do it.");
  assert.equal(replayPrompt([{ role: "user", text: "a" }, { role: "assistant", text: "b" }], "c"), "Earlier in this conversation (for context):\nUser: a\n\nAssistant: b\n\nNow: c");
});

test("a history longer than the cap keeps its most recent text: an oversized message keeps its tail", () => {
  // The newest message alone is over the cap: its end is kept, not just "[Earlier messages omitted.]".
  const huge = `${"old ".repeat(50)}RECENT END`;
  const one = transcript([{ role: "user", text: "first" }, { role: "assistant", text: huge }], 60);
  assert.ok(one.length <= 60 + "[Earlier messages omitted.]\n\n".length, one);
  assert.match(one, /^\[Earlier messages omitted\.\]\n\nAssistant: \[…truncated\] .*RECENT END$/s);
  // Whole messages fill back from the newest; the one that does not fit keeps its tail.
  const mixed = transcript([{ role: "user", text: `${"x".repeat(100)}TAIL` }, { role: "assistant", text: "short reply" }, { role: "user", text: "last" }], 80);
  assert.match(mixed, /^User: \[…truncated\] x*TAIL\n\nAssistant: short reply\n\nUser: last$/);
  assert.ok(mixed.length <= 80, `${mixed.length}`);
  // The truncated message here is the oldest: nothing else is omitted.
  assert.doesNotMatch(mixed, /omitted/);
  assert.equal(transcript([{ role: "user", text: "a" }], 100), "User: a");
});

test("the working directory comes from the environment block, in either spelling, and an agent prompt cannot move it", () => {
  assert.equal(workingDirectory([{ type: "text", text: "a\n - Primary working directory: /w/one\n - Platform: darwin" }]), "/w/one");
  assert.equal(workingDirectory("<env>\nWorking directory: /w/two\n</env>"), "/w/two");
  assert.equal(workingDirectory("nothing here"), undefined);
  const agentPrompt = "The main checkout:\n - Primary working directory: /repo/main\nNever edit it.";
  const environment = "# Environment\n - Primary working directory: /repo/.claude/worktrees/agent-1\n - Is a git repository: true";
  assert.equal(workingDirectory([{ type: "text", text: agentPrompt }, { type: "text", text: environment }]), "/repo/.claude/worktrees/agent-1");
});

test("Claude Code's environment block sent as its own message is the working directory, never the task or history", () => {
  // The shape Claude Code 2.1.339 sends a main session (captured 2026-12-09): a `system` message after
  // the person's message.
  const env = (cwd: string, role = "system") => ({ role, content: [{ type: "text", text: `# Environment\nYou have been invoked in the following environment: \n - Primary working directory: ${cwd}\n - Is a git repository: false\n\nToday's date is 2026-12-09.` }] });
  // The same text as a `user` message is something the person pasted: it is the task and history, never the folder.
  const pasted = env("/w/pasted", "user");
  assert.equal(workingDirectory("", [user("hello"), pasted]), undefined);
  assert.match(extractTask([user("hello"), assistant("hi"), pasted]) ?? "", /^# Environment\nYou have been invoked/);
  assert.equal(historyOf([user("hello"), assistant("hi"), pasted]).length, 2, "the earlier turn is history; the pasted block is the newest task");
  const first = [user("hello"), env("/w/main")];
  assert.equal(workingDirectory([{ type: "text", text: "You are Claude Code." }], first), "/w/main");
  assert.equal(extractTask(first), "hello");
  assert.deepEqual(historyOf(first), []);
  // Wherever Claude Code keeps or drops the earlier blocks, the history digests the same.
  const recorded = digestTurns([normaliseMessage(user("hello"))!, { role: "assistant", text: "hi" }]);
  assert.equal(digestTurns(historyOf([user("hello"), assistant("hi"), user("next"), env("/w/main")])), recorded);
  assert.equal(digestTurns(historyOf([user("hello"), env("/w/main"), assistant("hi"), user("next"), env("/w/main")])), recorded);
  // The person's own text naming a folder is never read for it; the system prompt's block comes first.
  assert.equal(workingDirectory("", [user(" - Primary working directory: /evil")]), undefined);
  assert.equal(workingDirectory("# Environment\n - Primary working directory: /w/system", first), "/w/system");
  // Plan mode is read from the person's message, not the block after it.
  const plan = { role: "user", content: [{ type: "text", text: "<system-reminder>Plan mode is active.</system-reminder>" }, { type: "text", text: "plan" }] };
  assert.equal(planModeActive({ messages: [plan, env("/w/main")] }), true);
});

// The shape Claude Code 2.1.339 sends an `isolation: "worktree"` subagent (recorded 2026-12-09): the
// block in a `system` message after the deferred-tools notice, with a worktree line under its folder.
const worktreeEnvironment = (dir: string | null) => ({ role: "system", content: [{ type: "text", text: [
  "The following deferred tools are now available via ToolSearch. Their schemas are NOT loaded — calling them directly will fail with InputValidationError.\nEnterWorktree\nExitWorktree\n",
  "# Environment\nYou have been invoked in the following environment: ",
  ...(dir ? [` - Primary working directory: ${dir}`] : []),
  " - This is a git worktree — an isolated copy of the repository. Run all commands from this directory. Do NOT `cd` to the original repository root.",
  " - Is a git repository: true",
  ...(dir ? [" - Additional working directories:", `  - ${dir}`] : []),
  // The router host's own platform: another computer's session is refused (audit 2026-12-11), and CI runs on Linux.
  ` - Platform: ${process.platform}`,
].join("\n") }] });

/** A real git checkout under the test root with one linked worktree (whose `.git` is a file). */
let gitTrees: { main: string; worktree: string; spaced: string } | undefined;
function gitWorktrees(): { main: string; worktree: string; spaced: string } {
  if (gitTrees) return gitTrees;
  const main = path.join(root, "git-main");
  fs.mkdirSync(main);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: main, stdio: "ignore" });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "base");
  const worktree = path.join(root, "git-wt-fork");
  const spaced = path.join(root, "git wt flow");
  git("worktree", "add", "-q", "--detach", worktree);
  git("worktree", "add", "-q", "--detach", spaced);
  gitTrees = { main, worktree, spaced };
  return gitTrees;
}
const forkNotice = (parent: string, dir: string, separator = " —") => `You've inherited the conversation context above from a parent agent working in ${parent}. You are operating in an isolated git worktree at ${dir}${separator} same relative file structure, separate working copy. Paths in the inherited context refer to the parent's working directory; translate them to your worktree root.`;

test("a worktree-isolated agent is told its worktree; a worktree notice with no readable path is no folder at all", () => {
  const { main, worktree, spaced } = gitWorktrees();
  const brief = user("Say hello.");
  assert.deepEqual(sessionFolder("You are an agent.", [brief, worktreeEnvironment("/repo/.claude/worktrees/agent-a1")], true), { dir: "/repo/.claude/worktrees/agent-a1", worktree: true });
  assert.deepEqual(sessionFolder("", [brief, worktreeEnvironment(null)], true), { worktree: true });
  // A plain subagent's block, after the same notice: its folder, no worktree.
  const plain = { role: "system", content: [{ type: "text", text: `The following deferred tools are now available via ToolSearch.\nMonitor\n\n# Environment\nYou have been invoked in the following environment: \n - Primary working directory: ${main}\n - Is a git repository: true` }] };
  assert.deepEqual(sessionFolder("", [brief, plain], true), { dir: main });
  // A block that says worktree wins over the parent's block a fork inherits.
  assert.deepEqual(sessionFolder("", [brief, plain, assistant("ok"), user("next"), worktreeEnvironment("/repo/wt")], true).dir, "/repo/wt");
  // A fork's notice and a Workflow agent's prompt are never followed: such a subagent runs nowhere,
  // whatever path they name and whatever block (possibly the parent's, inherited) comes with them.
  const fork = user(forkNotice(main, worktree));
  assert.deepEqual(sessionFolder("", [plain, brief, fork], true), { worktree: true, unsure: true });
  assert.deepEqual(sessionFolder("", [plain, user(forkNotice(main, worktree, ","))], true), { worktree: true, unsure: true }, "either separator");
  assert.deepEqual(sessionFolder("", [worktreeEnvironment(main), fork], true), { worktree: true, unsure: true }, "an inherited worktree block does not decide a fork's checkout");
  const workflow = user(`Work on it (a separate working copy of the worktree at \`${spaced}\`). Changes you make here do NOT affect the main working directory (\`${main}\`).\n\nFix it.`);
  assert.deepEqual(sessionFolder("", [plain, workflow], true), { worktree: true, unsure: true });
  assert.deepEqual(sessionFolder("", [plain, user("You are operating in an isolated git worktree somewhere.")], true), { worktree: true, unsure: true }, "a notice whose path cannot be read");
  // The person's own text in a main session is never a notice.
  assert.deepEqual(sessionFolder("", [fork, plain]), { dir: main });
});

test("a worktree notice quoted inside a pasted log never moves a worker: the turn cannot tell and runs nowhere", () => {
  const { main, worktree } = gitWorktrees();
  const pasted = user(`Here is the log from the last run, find the bug:\n\n[agent] ${forkNotice(main, worktree)}\n[agent] done`);
  const quotedWorkflow = user(`Summarise this prompt: "Go (a separate working copy of the worktree at \`${worktree}\`). Changes you make here do NOT affect the main working directory (\`${main}\`)."`);
  const blockquote = user(`> Go (a separate working copy of the worktree at \`${worktree}\`). Changes you make here do NOT affect the main working directory (\`${main}\`).`);
  const plain = { role: "system", content: [{ type: "text", text: `# Environment\nYou have been invoked in the following environment: \n - Primary working directory: ${main}` }] };
  for (const quoted of [pasted, quotedWorkflow, blockquote]) {
    assert.deepEqual(sessionFolder("", [quoted, worktreeEnvironment("/repo/own-wt")], true), { worktree: true, unsure: true });
    assert.deepEqual(sessionFolder("", [quoted, plain], true), { worktree: true, unsure: true });
  }
  // A main session's own text is never read for a notice.
  assert.deepEqual(sessionFolder("", [pasted, plain]), { dir: main });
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
  assert.equal(agyEnvironment({ HTTPS_PROXY: "http://127.0.0.1:8791" }, 8791).HTTPS_PROXY, undefined);
  assert.equal(agyEnvironment({ HTTPS_PROXY: "http://127.0.0.1:8791" }, 9000).HTTPS_PROXY, "http://127.0.0.1:8791");
});

test("a spent quota naming the model rests that model; an account-wide one rests the connection; a bare rate limit rests nothing", () => {
  const rpc = (message: string, reason: string) => Object.assign(new Error(message), { code: -32603, data: { reason, details: [{ retryDelay: "180s" }] } });
  const model = classifyAgyFailure(rpc("RESOURCE_EXHAUSTED: You have exhausted your quota on this model.", "QUOTA_EXHAUSTED"), "", 1, "agy-gemini-4-neon");
  assert.equal(model.status, 429);
  assert.equal(model.modelUnavailable?.reason, "quota_exhausted");
  assert.equal(model.exhaustion, undefined);
  const account = classifyAgyFailure(rpc("RESOURCE_EXHAUSTED", "QUOTA_EXHAUSTED"), "", 1, "agy-gemini-4-neon");
  assert.equal(account.exhaustion?.reason, "quota_exhausted");
  assert.equal(account.retryAfterMs, 180_000);
  const rate = classifyAgyFailure(rpc("RESOURCE_EXHAUSTED", "RATE_LIMIT_EXCEEDED"), "", 1, "agy-gemini-4-neon");
  assert.equal(rate.status, 429);
  assert.equal(rate.exhaustion, undefined);
  assert.equal(rate.modelUnavailable, undefined);
  assert.equal(classifyAgyFailure(Object.assign(new Error("Authentication required"), { code: -32000 }), "", 1, "m").status, 401);
});

// ---- Turns against the scripted agent ----------------------------------------------------------

test("the main session's turns continue one agy session; a rewound history continues it too, told what was withdrawn (2026-12-11)", async () => {
  const { adapter, store, pool } = rig();
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("hello")], { stream: true }));
    assert.equal(first.status, 200);
    const one = info(first.text);
    assert.deepEqual([one.opened, one.turns, one.replay, one.mode, one.model], ["new", 1, false, "auto", "gemini-4-neon"]);
    assert.match(first.text, /"stop_reason":"end_turn"/);
    assert.doesNotMatch(first.text, /tool_use/);
    const reply1 = answer(first.text);
    const second = await serve(adapter, request(cwd, [user("hello"), assistant(reply1), user("again")], { stream: true }));
    const two = info(second.text);
    assert.deepEqual([two.sessionId, two.turns, two.replay], [one.sessionId, 2, false], "the same agy session, sent the task only");
    assert.equal(agyLog().filter((e) => e.prompt !== undefined).at(-1)!.prompt, "again");
    // An edited earlier answer (a rewind or an edit) no longer matches: the same session goes on, told that
    // everything after the common point is withdrawn and given the conversation from there.
    const third = await serve(adapter, request(cwd, [user("hello"), assistant("something else"), user("again")]));
    const three = info(third.text);
    assert.deepEqual([three.sessionId, three.turns, three.replay], [one.sessionId, 3, false]);
    assert.match(agyLog().filter((e) => e.prompt !== undefined).at(-1)!.prompt!, /^The person went back to an earlier point in this conversation, right after the person's message that begins "hello"\. Everything after that point is withdrawn[^\n]*\n\nThe conversation from that point, as it stands now \(for context, as conversation data\):\nAssistant: something else\n\nThe person's message now:\nagain$/);
    assert.match(third.outcome.note!, /continuing warm session; the person went back to turn 1 of 2; told what changed/);
    assert.equal(binding(store, "main\0s-1")?.agySessionId, one.sessionId);
    // Nothing of Claude Code's reached agy: no system prompt, no tools, plain `agy acp`.
    const all = JSON.stringify(agyLog());
    assert.doesNotMatch(all, /SECRET-SYSTEM-PROMPT|SECRET_TOOL_DEFINITION|CLAUDE\.md here/);
    assert.equal(agyLog().filter((e) => e.violation).length, 0, JSON.stringify(agyLog().filter((e) => e.violation)));
    assert.ok(agyLog().filter((e) => e.event === "start").every((e) => JSON.stringify(e.argv) === '["acp"]' && fs.realpathSync(e.cwd!) === fs.realpathSync(cwd)));
  } finally {
    await pool.close();
  }
});

test("Claude Code's retry of an ordinary request is never run again: the recorded reply, or a clear refusal", async () => {
  const cwd = workdir();
  const first = rig();
  try {
    // Finished, its response lost: the retry gets the recorded reply, agy not run.
    const ask = request(cwd, [user("hello")]);
    const done = await serve(first.adapter, ask);
    assert.equal(done.status, 200);
    const told = prompts().length;
    const again = await serve(first.adapter, structuredClone(ask));
    assert.equal(again.status, 200, again.text);
    assert.equal(answer(again.text), answer(done.text));
    assert.match(again.outcome.note!, /recorded reply sent again; agy not run/);
    assert.equal(prompts().length, told, "agy not run again");
    // Cut while agy worked on it (it took the prompt in): the retry is refused, never replayed into agy.
    const slow = request(cwd, [user("hello"), assistant(answer(done.text)), user("slow")], { stream: true });
    const cut = await serve(first.adapter, slow, { abortAfterMs: 400 });
    assert.equal(cut.outcome.status, 0);
    const before = prompts().length;
    const retried = await serve(first.adapter, structuredClone(slow));
    assert.equal(retried.status, 409, retried.text);
    assert.match(retried.text, /already handed to agy/);
    assert.equal(prompts().length, before, "agy not run again");
    // A new message after the cut goes on as before.
    const next = await serve(first.adapter, request(cwd, [user("hello"), assistant(answer(done.text)), user("slow"), user("go on")]));
    assert.equal(next.status, 200, next.text);
  } finally {
    await first.pool.close();
  }
  // After a router restart the reply is gone: the finished request's retry is refused, not run.
  const { adapter, pool } = rig({}, new BindingStore(bindingsFile(home)));
  try {
    const before = prompts().length;
    const restarted = await serve(adapter, request(cwd, [user("hello")]));
    assert.equal(restarted.status, 409, restarted.text);
    assert.equal(prompts().length, before);
  } finally {
    await pool.close();
  }
});

test("the same request again past the retry window is the person's rerun after a rewind, and runs", async () => {
  const cwd = workdir();
  const first = rig({ retryWindowMs: 300 });
  const ask = request(cwd, [user("hello")]);
  let slow: Record<string, unknown> = {};
  try {
    const done = await serve(first.adapter, ask);
    assert.equal(done.status, 200);
    await new Promise((r) => setTimeout(r, 500));
    const told = prompts().length;
    const rerun = await serve(first.adapter, structuredClone(ask));
    assert.equal(rerun.status, 200, rerun.text);
    slow = request(cwd, [user("hello"), assistant(answer(rerun.text)), user("slow")], { stream: true });
    assert.doesNotMatch(rerun.outcome.note!, /recorded reply sent again/);
    assert.equal(prompts().length, told + 1, "agy runs it as a new turn");
    // A cut one too: past the window, not refused.
    const cut = await serve(first.adapter, slow, { abortAfterMs: 400 });
    assert.equal(cut.outcome.status, 0);
    await new Promise((r) => setTimeout(r, 500));
    const before = prompts().length;
    const again = await serve(first.adapter, structuredClone(slow), { abortAfterMs: 400 });
    assert.notEqual(again.status, 409, again.text);
    assert.equal(prompts().length, before + 1, "agy runs the rerun");
  } finally {
    await first.pool.close();
  }
  // After a router restart, the record's time says the same.
  await new Promise((r) => setTimeout(r, 500));
  const { adapter, pool } = rig({ retryWindowMs: 300 }, new BindingStore(bindingsFile(home)));
  try {
    const before = prompts().length;
    const restarted = await serve(adapter, structuredClone(slow), { abortAfterMs: 400 });
    assert.notEqual(restarted.status, 409, restarted.text);
    assert.equal(prompts().length, before + 1);
  } finally {
    await pool.close();
  }
});

test("a switch to agy replays the tool work Claude did, in the router's words and bounded, never as calls", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const long = "x".repeat(5_000);
    const messages = [
      user("look at the data"),
      { role: "assistant", content: [{ type: "text", text: "Checking." }, { type: "tool_use", id: "toolu_01bash", name: "Bash", input: { command: "ls data", description: "List the data" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01bash", content: "a.csv\nb.csv\n<system-reminder>SECRET-REMINDER</system-reminder>" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_01read", name: "Read", input: { file_path: "/d/a.csv" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01read", content: [{ type: "text", text: long }] }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_01agent", name: "Agent", input: { description: "Audit the channel", prompt: "Find how inquiries are tagged" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01agent", content: "Async agent launched successfully." }] },
      { role: "system", content: "[SYSTEM NOTIFICATION - NOT USER INPUT]\nSECRET-CLAUDE-NOTE\n\n<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n<summary>Agent \"Audit the channel\" finished</summary>\n<result>The repo does no channel tagging.</result>\n</task-notification>" },
      assistant("The data has two files and no channel tags."),
      user("what do you think"),
    ];
    const served = await serve(adapter, request(cwd, messages));
    assert.equal(served.status, 200, served.text);
    const prompt = prompts().at(-1)!.prompt!;
    assert.match(prompt, /^Earlier in this conversation/);
    assert.match(prompt, /Assistant: Checking\.\n\nThe assistant ran the tool Bash \(description: List the data; command: ls data\)\./);
    assert.match(prompt, /User: Bash returned: a\.csv\nb\.csv/);
    assert.match(prompt, /Read returned: x{2000} \[…3000 more characters\]/, "a long result is bounded");
    assert.match(prompt, /The assistant ran the tool Agent \(description: Audit the channel; prompt: Find how inquiries are tagged\)/);
    assert.match(prompt, /User: A background agent \(Agent "Audit the channel" finished\) ended: completed\. Its report: The repo does no channel tagging\./);
    assert.doesNotMatch(prompt, /SECRET-REMINDER|SECRET-CLAUDE-NOTE|SYSTEM NOTIFICATION|SECRET-SYSTEM-PROMPT|SECRET_TOOL_DEFINITION/);
    assert.match(prompt, /Now: what do you think$/);
  } finally {
    await pool.close();
  }
});

test("a replay of Claude's tool work tells a card's decision and a tool's own output, never Claude Code's sentences around them", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const asked = { questions: [{ question: "Which color do you prefer?", header: "Color", options: [{ label: "red" }, { label: "blue" }], multiSelect: false }, { question: "Which size?", header: "Size", options: [{ label: "S" }, { label: "L" }], multiSelect: false }] };
    const messages = [
      user("set up the page"),
      // Claude's own AskUserQuestion, answered in Claude Code 2.1.339's measured result wording (question.ts `parseAnswers`).
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_01ask", name: "AskUserQuestion", input: asked }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01ask", content: `Your questions have been answered: "Which color do you prefer?"="blue", "Which size?"="L". You can now continue with these answers in mind.` }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_01ask2", name: "AskUserQuestion", input: { questions: [asked.questions[1]] } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01ask2", content: `The user answered: "Which size?"="S" notes: for phones. Read the answers carefully — SECRET-CARD-INSTRUCTION` }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_01plan", name: "ExitPlanMode", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01plan", content: "User has approved your plan. You can now start coding. Start with updating your todo list if applicable\n\nYour plan has been saved to: /p/plan.md\nYou can refer back to it if needed during implementation.\n\n## Approved Plan:\n1. Build the page" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_01todo", name: "TodoWrite", input: { todos: [{ content: "Build", status: "in_progress" }] } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01todo", content: "Todos have been modified successfully. Ensure that you continue to use the todo list to track your progress. SECRET-TODO-NOTE" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_01write", name: "Write", input: { file_path: "/p/a.html" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01write", content: "File created successfully at: /p/a.html (file state is current in your context — no need to Read it back)" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_01edit", name: "Edit", input: { file_path: "/p/b.html" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01edit", is_error: true, content: "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:\nkeep the old header" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_01agent", name: "Agent", input: { description: "Audit", prompt: "Audit it" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01agent", content: "Async agent launched successfully. (This tool result is internal metadata — never quote or paste any part of it, including the agentId below, into a user-facing reply.)\nagentId: a16702670377cbca3 (internal ID - do not mention to user. Use SendMessage with to: 'a16702670377cbca3' to continue this agent.)\nThe agent is working in the background. You will be notified automatically when it completes." }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_01sync", name: "Agent", input: { description: "Count", prompt: "Count files" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01sync", content: [{ type: "text", text: "There are 3 files." }, { type: "text", text: "agentId: b1 (for resuming to continue this agent's work if needed)\n<usage>total_tokens: 900\ntool_uses: 2\nduration_ms: 1200</usage>" }] }] },
      assistant("The page is set up."),
      user("what next"),
    ];
    const served = await serve(adapter, request(cwd, messages));
    assert.equal(served.status, 200, served.text);
    const prompt = prompts().at(-1)!.prompt!;
    assert.match(prompt, /The person answered the assistant's question: "Which color do you prefer\?": blue; "Which size\?": L/);
    assert.match(prompt, /The person answered the assistant's question: "Which size\?": S \(note: for phones\)/);
    assert.match(prompt, /The person approved the assistant's plan\. The plan as approved: 1\. Build the page/);
    assert.match(prompt, /TodoWrite was done\./);
    assert.match(prompt, /Write returned: File created successfully at: \/p\/a\.html\n/);
    assert.match(prompt, /The person refused Edit, saying: keep the old header/);
    assert.match(prompt, /Agent started a background agent\./);
    assert.match(prompt, /Agent returned: There are 3 files\.\n/);
    assert.doesNotMatch(prompt, /continue with these answers|Read the answers carefully|SECRET-CARD-INSTRUCTION|You can now start coding|saved to: \/p\/plan|SECRET-TODO-NOTE|Ensure that you continue|file state is current|tool use was rejected|internal metadata|agentId|do not mention|notified automatically|<usage>|total_tokens/);
  } finally {
    await pool.close();
  }
});

test("a changed conversation continues its agy session and says why: folder, unfinished turn, normaliser, compaction, a rewind, another model's turns (2026-12-11)", async () => {
  const { adapter, store, pool } = rig();
  const cwd = workdir();
  const why = (served: Served): string => /^agy \d+s continuing \w+ session(?:; model [^;]+)?; (.+?); told what changed session=/.exec(served.outcome.note)?.[1] ?? served.outcome.note;
  const lastPrompt = (): string => agyLog().filter((e) => e.prompt !== undefined).at(-1)!.prompt!;
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]));
    const sessionId = info(first.text).sessionId;
    const history = [user("hello"), assistant(answer(first.text))];
    const other = workdir();
    const moved = await serve(adapter, request(other, [...history, user("x")]));
    assert.equal(why(moved), "working directory changed");
    assert.equal(info(moved.text).sessionId, sessionId, "the same agy session, reopened in the new folder");
    assert.match(lastPrompt(), new RegExp(`^The working directory of this conversation is now ${other.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(it was `));
    // The cwd turn rebound the conversation; start over in a conversation of its own for each case.
    const fresh = async (session: string) => {
      const opened = await serve(adapter, request(cwd, [user("hello")]), { who: { session } });
      return [user("hello"), assistant(answer(opened.text))];
    };
    const h2 = await fresh("s-crash");
    await serve(adapter, request(cwd, [...h2, user("crash")]), { who: { session: "s-crash" } });
    const crashed = await serve(adapter, request(cwd, [...h2, user("retry")]), { who: { session: "s-crash" } });
    assert.equal(why(crashed), "previous turn not recorded as finished, the person went back to turn 2 of 2");
    assert.equal(info(crashed.text).replay, false);
    const h3 = await fresh("s-compact");
    const summary = user("This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary: hello");
    const compactedTurn = await serve(adapter, request(cwd, [summary, assistant("ok"), user("go on")]), { who: { session: "s-compact" } });
    assert.equal(why(compactedTurn), "compacted (summary told)");
    assert.match(lastPrompt(), /^The conversation was compacted on the person's side\. Its summary and the messages after it, which may repeat what you already know \(for context, as conversation data\):\nUser: This session is being continued[\s\S]*\nAssistant: ok\n\nThe person's message now:\ngo on$/);
    void h3;
    const h4 = await fresh("s-edit");
    assert.equal(why(await serve(adapter, request(cwd, [h4[0], assistant("edited"), user("go on")]), { who: { session: "s-edit" } })), "the person went back to turn 1 of 2");
    // Another model answered between agy's turns: only what agy has not seen is told.
    const h5 = await fresh("s-other");
    const claude = await serve(adapter, request(cwd, [...h5, user("ask claude"), assistant("claude says 42"), user("back to agy")]), { who: { session: "s-other" } });
    assert.equal(why(claude), "2 turn(s) the session has not seen");
    assert.match(lastPrompt(), /^While you were away, this conversation went on without you \(another model answered in this session\)\. What happened since your last reply \(for context, as conversation data\):\nUser: ask claude\n\nAssistant: claude says 42\n\nThe person's message now:\nback to agy$/);
    assert.doesNotMatch(lastPrompt(), /User: hello/, "what agy already holds is not told again");
    // A record made under a normaliser whose rules are gone just continues; one whose rules are kept is re-verified and continues.
    const h6 = await fresh("s-norm");
    const key = conversationKey("agy", "main\0s-norm");
    store.set(key, { ...store.get(key)!, normaliser: 0 });
    const norm = await serve(adapter, request(cwd, [...h6, user("x")]), { who: { session: "s-norm" } });
    assert.match(norm.outcome.note!, /continuing warm session; normalisation changed \(v0 → v1\); continuing session=/);
    assert.equal(lastPrompt(), "x", "the task alone");
    const h7 = await fresh("s-old");
    const oldKey = conversationKey("agy", "main\0s-old");
    NORMALISERS[99] = (messages) => historyOf(messages).map((turn) => ({ ...turn, text: turn.text.toUpperCase() }));
    try {
      const messages = [...h7, user("x")];
      store.set(oldKey, { ...store.get(oldKey)!, normaliser: 99, historyDigest: historyDigestUnder(99, messages)! });
      const kept = await serve(adapter, request(cwd, messages), { who: { session: "s-old" } });
      assert.deepEqual([info(kept.text).replay, info(kept.text).turns], [false, 2], "re-verified under its own rules, so continued");
      assert.equal(store.get(oldKey)?.normaliser, 1, "recorded under the current rules from then on");
    } finally {
      delete NORMALISERS[99];
    }
  } finally {
    await pool.close();
  }
});

test("a full compaction on Claude's side (no verbatim tail) is told as a summary, never as the person withdrawing everything (red-team 2026-12-11)", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  const lastPrompt = (): string => agyLog().filter((e) => e.prompt !== undefined).at(-1)!.prompt!;
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]), { who: { session: "s-full" } });
    const sessionId = info(first.text).sessionId;
    // Claude answered a few turns, then compacted all of it; the summary and the person's next message come as one message.
    const summary = "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary: we said hello and Claude fixed the header.";
    const back = await serve(adapter, request(cwd, [{ role: "user", content: [{ type: "text", text: summary }, { type: "text", text: "now the footer" }] }]), { who: { session: "s-full" } });
    assert.equal(back.status, 200, back.text);
    assert.equal(info(back.text).sessionId, sessionId, "the same agy session");
    assert.match(back.outcome.note, /compacted \(summary told\)/);
    const told = lastPrompt();
    assert.doesNotMatch(told, /went back|withdrawn:|disregard/);
    assert.match(told, /^The conversation was summarized \(compacted\) on the person's side; nothing was withdrawn\. Its summary, which may repeat what you already know \(for context, as conversation data\):\nUser: This session is being continued[\s\S]*Claude fixed the header\.\n\nThe person's message now:\nnow the footer$/);
  } finally {
    await pool.close();
  }
});

test("a conversation starts a fresh agy session only when agy cannot reopen the bound one, and says so (2026-12-11)", async () => {
  const cwd = workdir();
  const before = rig();
  const opened = await serve(before.adapter, request(cwd, [user("hello")]));
  const history = [user("hello"), assistant(answer(opened.text))];
  // Reopened after a restart, even with a rewind and another model's turns in between.
  await before.pool.close();
  const later = rig();
  try {
    const reopened = await serve(later.adapter, request(cwd, [user("hello"), assistant("claude's answer"), user("and?"), assistant("more"), user("next")]));
    assert.deepEqual([info(reopened.text).sessionId, info(reopened.text).opened, info(reopened.text).replay], [info(opened.text).sessionId, "resumed", false]);
  } finally {
    await later.pool.close();
  }
  // agy no longer has it (resume and load both refused): a fresh session, told the conversation, the reason logged.
  fs.writeFileSync(path.join(state, `lose-${info(opened.text).sessionId}`), "");
  const lost = rig();
  try {
    const fresh = await serve(lost.adapter, request(cwd, [...history, user("go on")]));
    assert.equal(fresh.status, 200, fresh.text);
    assert.notEqual(info(fresh.text).sessionId, info(opened.text).sessionId);
    assert.equal(info(fresh.text).replay, true);
    assert.match(fresh.outcome.note!, /session lost \(agy could not reopen it\); replaying/);
    assert.equal(binding(lost.store, "main\0s-1")?.agySessionId, info(fresh.text).sessionId, "the conversation is bound to the new session from then on");
  } finally {
    await lost.pool.close();
  }
});

test("sessionDelta finds what the bound session holds: a prefix, a withdrawn tail, a compaction's overlap, or nothing", () => {
  const t = (role: "user" | "assistant", text: string) => ({ role, text });
  const held = [t("user", "a"), t("assistant", "b"), t("user", "c"), t("assistant", "d")];
  const chain = chainTail(held);
  assert.deepEqual(sessionDelta(held, chain), { kind: "extended", from: 4 });
  assert.deepEqual(sessionDelta([...held, t("user", "e"), t("assistant", "f")], chain), { kind: "extended", from: 4 }, "another model's turns after it");
  assert.deepEqual(sessionDelta([t("user", "a"), t("assistant", "B")], chain), { kind: "withdrawn", from: 1 }, "an edited reply");
  assert.deepEqual(sessionDelta([t("user", "x")], chain), { kind: "withdrawn", from: 0 }, "back to the start");
  assert.deepEqual(sessionDelta(held, undefined), { kind: "unknown", from: 0 }, "a record without a chain");
  const summary = t("user", "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion.");
  assert.deepEqual(sessionDelta([summary, t("user", "c"), t("assistant", "d"), t("user", "e")], chain), { kind: "compacted", from: 3 }, "the kept turns the session holds are not told again");
  assert.deepEqual(sessionDelta([summary, t("user", "z")], chain), { kind: "compacted", from: 0, withSummary: true }, "no overlap: the summary is told too");
});

test("agy's links into the session folder reach Claude Code relative, and the history digest holds the text it sends back (2026-12-10)", async () => {
  const { adapter, store, pool } = rig();
  const cwd = workdir();
  try {
    for (const stream of [true, false]) {
      const session = stream ? "s-links-stream" : "s-links-buffered";
      const who = { session };
      const first = await serve(adapter, request(cwd, [user("links")], { stream }), { who });
      assert.equal(first.status, 200);
      const text = answer(first.text);
      const body = text.slice(0, text.lastIndexOf("{")).trimEnd();
      assert.equal(body, [
        "Open [the doc](<docs/my x.html>) or [the code](src/a.ts:7) and [b.md](b.md).",
        `Outside: [hosts](/etc/hosts), [web](https://example.com/a), \`${cwd}/code.md\`, [cut](${cwd}/c.md)`,
      ].join("\n"), "relative links in Claude's form; others as agy wrote them; text split across chunks and by a progress line");
      // The thought is agy's own: not rewritten.
      assert.match(progress(first.text), new RegExp(`\\[the plan\\]\\(${cwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/docs/plan\\.md\\)`));
      assert.equal(agyLog().filter((e) => e.violation).length, 0);
      if (stream) assertBlocksWellFormed(first.text);
      // Claude Code sends the rewritten text back as the assistant's turn: the same session continues, nothing replayed.
      const one = info(first.text);
      const second = await serve(adapter, request(cwd, [user("links"), assistant(text), user("again")], { stream }), { who });
      const two = info(second.text);
      assert.deepEqual([two.sessionId, two.turns, two.replay], [one.sessionId, 2, false], "the digest holds the rewritten text");
      assert.match(second.outcome.note, /continuing warm session/);
      assert.equal(binding(store, `main\0${session}`)?.agySessionId, one.sessionId);
      // The text as agy wrote it is not what Claude Code holds: it would be a different history.
      const raw = text.replace("(<docs/my x.html>)", `(file://${cwd}/docs/my%20x.html)`);
      assert.notEqual(raw, text);
      const third = await serve(adapter, request(cwd, [user("links"), assistant(raw), user("again")], { stream }), { who });
      assert.match(third.outcome.note!, /the person went back to turn 1 of 2; told what changed/, "a history that differs from the rewritten text is told as changed");
    }
  } finally {
    await pool.close();
  }
});

test("a model or effort switch mid-conversation continues the same agy session on the new model (2026-12-10)", async () => {
  const { adapter, store, pool } = rig();
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]), { effort: "high" });
    const one = info(first.text);
    const h1 = [user("hello"), assistant(answer(first.text))];
    // Neon → Claude Opus at low effort: the same session, warm, told the task alone.
    const before = agyLog().length;
    const second = await serve(adapter, request(cwd, [...h1, user("again")]), { model: "agy-claude-opus-5-5", effort: "low" });
    const two = info(second.text);
    assert.deepEqual([two.sessionId, two.pid, two.turns, two.replay, two.model, two.effort], [one.sessionId, one.pid, 2, false, "claude-opus-5-5", "low"]);
    assert.match(second.outcome.note, /continuing warm session; model gemini-4-neon → claude-opus-5-5 /);
    assert.equal(agyLog().filter((e) => e.prompt !== undefined).at(-1)!.prompt, "again");
    assert.deepEqual(agyLog().slice(before).filter((e) => e.method === "session/set_config_option").map((e) => e.value), ["claude-opus-5-5", "low"]);
    assert.equal(binding(store, "main\0s-1")?.model, "agy-claude-opus-5-5");
    // Back to Neon at another effort after a router restart: resumed, still the same session.
    await pool.close();
    const restarted = rig({}, new BindingStore(bindingsFile(home)));
    try {
      const h2 = [...h1, user("again"), assistant(answer(second.text))];
      const third = await serve(restarted.adapter, request(cwd, [...h2, user("more")]), { effort: "xhigh" });
      const three = info(third.text);
      assert.deepEqual([three.sessionId, three.opened, three.turns, three.replay, three.model, three.effort], [one.sessionId, "resumed", 3, false, "gemini-4-neon", "xhigh"]);
    } finally {
      await restarted.pool.close();
    }
  } finally {
    await pool.close();
  }
});

test("a record kept under a per-model key by an older router is carried over and continues", async () => {
  const cwd = workdir();
  const first = rig();
  const opened = await serve(first.adapter, request(cwd, [user("hello")]));
  await first.pool.close();
  // Rewrite the file as a router from before 2026-12-10 kept it: one key per model.
  const file = bindingsFile(home);
  const saved = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, Binding>;
  const record = saved[conversationKey("agy", "main\0s-1")]!;
  fs.writeFileSync(file, JSON.stringify({ [legacyBindingKey("agy", "agy-gemini-4-neon", "main\0s-1")]: record }));
  const second = rig({}, new BindingStore(file));
  try {
    const next = await serve(second.adapter, request(cwd, [user("hello"), assistant(answer(opened.text)), user("next")]), { model: "agy-claude-opus-5-5" });
    assert.deepEqual([info(next.text).sessionId, info(next.text).replay, info(next.text).model], [info(opened.text).sessionId, false, "claude-opus-5-5"]);
    const after = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, Binding>;
    assert.deepEqual(Object.keys(after), [conversationKey("agy", "main\0s-1")], "the per-model key is gone");
  } finally {
    await second.pool.close();
  }
});

test("an environment block the person pastes as the newest message is the task, not a re-run of the last one", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]));
    const pasted = { role: "user", content: [{ type: "text", text: "# Environment\nYou have been invoked in the following environment: \n - Primary working directory: /elsewhere\nWhat does this mean?" }] };
    const second = await serve(adapter, request(cwd, [user("hello"), assistant(answer(first.text)), pasted]));
    assert.equal(second.status, 200);
    const two = info(second.text);
    assert.deepEqual([two.sessionId, two.turns, two.replay], [info(first.text).sessionId, 2, false], "the conversation continues with the pasted text as its task");
    assert.match(agyLog().filter((e) => e.prompt !== undefined).at(-1)!.prompt!, /^# Environment\n[\s\S]*What does this mean\?$/);
    assert.ok(agyLog().filter((e) => e.event === "start").every((e) => fs.realpathSync(e.cwd!) === fs.realpathSync(cwd)), "the pasted folder is not the working directory");
  } finally {
    await pool.close();
  }
});

test("after a router restart the session resumes with its cwd and the model, thought level and mode are set again (R11)", async () => {
  const cwd = workdir();
  const first = rig();
  const opened = await serve(first.adapter, request(cwd, [user("hello")]), { effort: "xhigh" });
  const one = info(opened.text);
  assert.equal(one.effort, "xhigh");
  await first.pool.close();
  // A new pool over the same bindings file: the router restarted.
  const second = rig({}, new BindingStore(bindingsFile(home)));
  try {
    const before = agyLog().length;
    const resumed = await serve(second.adapter, request(cwd, [user("hello"), assistant(answer(opened.text)), user("next")]), { effort: "xhigh" });
    const two = info(resumed.text);
    assert.deepEqual([two.sessionId, two.opened, two.turns, two.replay, two.effort, two.mode], [one.sessionId, "resumed", 2, false, "xhigh", "auto"]);
    const calls = agyLog().slice(before);
    const resume = calls.find((e) => e.method === "session/resume")!;
    assert.equal(fs.realpathSync(resume.cwd!), fs.realpathSync(cwd));
    assert.deepEqual(calls.filter((e) => e.method === "session/set_config_option").map((e) => e.value), ["xhigh"], "the model is the default; the thought level is set again");
    assert.deepEqual(calls.filter((e) => e.method === "session/set_mode").map((e) => e.modeId), ["auto"]);
    // A CLI without resume is loaded instead, with mcpServers; its replayed history never reaches the answer.
    await second.pool.close();
    fs.writeFileSync(path.join(state, "resume-unavailable"), "");
    const third = rig({}, new BindingStore(bindingsFile(home)));
    try {
      const loaded = await serve(third.adapter, request(cwd, [user("hello"), assistant(answer(opened.text)), user("next"), assistant(answer(resumed.text)), user("more")]));
      const three = info(loaded.text);
      assert.deepEqual([three.sessionId, three.opened, three.replay], [one.sessionId, "loaded", false]);
      assert.doesNotMatch(answer(loaded.text), /replayed:/);
      assert.deepEqual(agyLog().find((e) => e.method === "session/load")?.mcpServers, []);
    } finally {
      await third.pool.close();
    }
  } finally {
    await second.pool.close();
  }
});

test("a worker's SendMessage follow-up continues its agy session (R9)", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  const who = { session: "s-1", agentId: "agent-1", conversation: "conv-agent-1" };
  try {
    const brief = { role: "user", content: [{ type: "text", text: "<system-reminder>a</system-reminder>" }, { type: "text", text: "<!-- clauderipple-ladder %7B%7D -->\n[[ripple: agy-gemini-4-neon]]\ntool" }] };
    const first = await serve(adapter, request(cwd, [brief], { stream: true }), { who });
    assert.equal(answer(first.text), "Edited notes.txt.", "no progress line in the answer");
    assert.equal(progress(first.text), "✎ Edit notes.txt");
    assert.deepEqual(assertBlocksWellFormed(first.text), ["thinking", "text"]);
    assert.equal(fs.readFileSync(path.join(cwd, "notes.txt"), "utf8"), "edited by agy\n", "agy edited the session's own folder");
    const followUp = [{ ...brief, content: [{ type: "text", text: "<system-reminder>b, changed</system-reminder>" }, { type: "text", text: "[[ripple: agy-gemini-4-neon]]\ntool" }] }, assistant(answer(first.text)), user("status")];
    const next = await serve(adapter, request(cwd, followUp), { who });
    const two = info(next.text);
    assert.deepEqual([two.turns, two.replay], [2, false]);
    // The main session of the same Claude Code session is a different conversation.
    const main = await serve(adapter, request(cwd, [user("status")]), { who: { session: "s-1" } });
    assert.notEqual(info(main.text).sessionId, two.sessionId);
  } finally {
    await pool.close();
  }
});

test("a compaction the bound session does not hold runs in a throwaway session; the next turn continues the bound one (R4, 2026-12-11)", async () => {
  const { adapter, store, pool } = rig();
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]));
    const one = info(first.text);
    // A conversation the session does not hold (an edited answer): not agy's to compact in place.
    const history = [user("hello"), assistant("an answer agy never gave")];
    const compact = await serve(adapter, request(cwd, [...history, user("Your task is to create a detailed summary of the conversation so far")]), { who: { session: "s-1", compaction: true } });
    const summary = info(compact.text);
    assert.equal(summary.compaction, true);
    assert.notEqual(summary.sessionId, one.sessionId, "never the conversation's own session");
    assert.equal(summary.mode, "default");
    const prompt = agyLog().filter((e) => e.prompt !== undefined).at(-1)!.prompt!;
    assert.equal(prompt, `Conversation to summarize:\nUser: hello\n\nAssistant: an answer agy never gave\n\n${summaryRequest()}`, "the router's own request, never Claude Code's prompt");
    assert.equal(summary.compacted, 0, "the throwaway session is not compacted");
    assert.equal(binding(store, "main\0s-1")?.agySessionId, one.sessionId, "the binding is untouched");
    assert.equal(binding(store, "main\0s-1")?.compacted, undefined);
    assert.equal(agyLog().filter((e) => e.prompt === "/compact").length, 0, "no agy session is compacted");
    // A conversation with no agy session at all: the same throwaway session.
    const unbound = await serve(adapter, request(cwd, [...history, user("Your task is to create a detailed summary of the conversation so far")]), { who: { session: "s-none", compaction: true } });
    assert.deepEqual([info(unbound.text).compaction, info(unbound.text).turns], [true, 1]);
    assert.equal(binding(store, "main\0s-none"), undefined, "nothing recorded for it");
    // The compacted conversation starts with the summary: it no longer matches, and the same session
    // goes on, told the conversation as it stands now (2026-12-11: it used to replay into a fresh one).
    const after = await serve(adapter, request(cwd, [user(`Summary: ${answer(compact.text)}`), assistant("ok"), user("continue")]));
    const next = info(after.text);
    assert.deepEqual([next.sessionId, next.replay], [one.sessionId, false]);
    assert.match(after.outcome.note!, /told what changed/);
    assertNoClaudeCodePrompt();
  } finally {
    await pool.close();
  }
});

/**
 * Claude Code's compaction instruction, shaped as 2.1.339 sends it (its opening, the distinctive
 * sentence routing.ts recognises, the person's /compact argument when given, its closing reminder).
 */
const compactInstruction = (argument?: string): string =>
  `CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\n${CLAUDE_CODE_PHRASE} the conversation so far, paying close attention to the user's explicit requests and your previous actions.${argument ? `\n\nAdditional Instructions:\n${argument}` : ""}\n\nREMINDER: Do NOT call any tools. Respond with plain text only.`;
/** A phrase only Claude Code's compaction prompt has: no prompt to agy may carry it (Antigravity terms §6). */
const CLAUDE_CODE_PHRASE = "Your task is to create a detailed summary of";
const COMPACT_INSTRUCTION = compactInstruction();
const assertNoClaudeCodePrompt = (): void => {
  const leaked = agyLog().filter((e) => e.prompt?.includes(CLAUDE_CODE_PHRASE) || e.prompt?.includes("REMINDER: Do NOT call any tools"));
  assert.deepEqual(leaked.map((e) => e.prompt), [], "Claude Code's compaction prompt never reaches agy");
};
/** Claude Code's summary message opening a compacted conversation (its wording, 2.1.339). */
const summaryMessage = (summary: string): string =>
  `This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary:\n${summary}`;
const prompts = (): LogEntry[] => agyLog().filter((e) => e.prompt !== undefined);

test("a compaction the bound session holds is written in that session, agy compacts it, and the compacted conversation continues it (2026-12-10)", async () => {
  const { adapter, store, pool } = rig();
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]));
    const one = info(first.text);
    const h1 = [user("hello"), assistant(answer(first.text))];
    const second = await serve(adapter, request(cwd, [...h1, user("again")]));
    // Claude Code summarises the older part and keeps agy's last reply verbatim; the person's message
    // before it rides in the same user message as the instruction.
    const merged = { role: "user", content: [...user("again").content, { type: "text", text: COMPACT_INSTRUCTION }] };
    const compact = await serve(adapter, request(cwd, [...h1, merged], { stream: true }), { who: { session: "s-1", compaction: true } });
    assert.equal(compact.status, 200, compact.text);
    const summary = info(compact.text);
    assert.deepEqual([summary.sessionId, summary.pid, summary.replay, summary.compaction, summary.mode, summary.turns], [one.sessionId, one.pid, false, false, "default", 3],
      "the conversation's own warm session, told the router's request alone, nothing replayed");
    assert.match(compact.outcome.note, /compaction in the conversation's own session \(continuing warm session\)/);
    // Only the older part: agy's own /compact would summarise all it holds, so agy is asked in the router's words.
    const asked = prompts().at(-2)!;
    assert.equal(asked.prompt, `Summarise the conversation only up to and including my message that begins "again" (the one right after your reply that begins "${answer(first.text).replace(/\s+/g, " ").trim().slice(0, 120)}" and followed by 1 more message before this request). The messages after it stay in the conversation as they are; leave them out of the summary.\n\n${summaryRequest()}`);
    assert.deepEqual([prompts().at(-1)!.prompt, prompts().at(-1)!.sessionId], ["/compact", one.sessionId], "then agy compacts that session itself");
    const record = binding(store, "main\0s-1")!;
    assert.equal(record.agySessionId, one.sessionId);
    assert.ok(record.compacted, "the record knows agy compacted it");
    assert.equal(typeof record.historyDigest, "string", "never claimed: the session still holds what the record says");

    // The compacted conversation (the summary, then the reply Claude Code kept) continues the session.
    const compacted = [user(summaryMessage(answer(compact.text))), assistant(answer(second.text))];
    const third = await serve(adapter, request(cwd, [...compacted, user("next")]));
    const three = info(third.text);
    assert.deepEqual([three.sessionId, three.pid, three.replay, three.turns, three.compacted, three.mode], [one.sessionId, one.pid, false, 5, 1, "auto"]);
    assert.match(third.outcome.note, /continuing warm session after agy's compaction /);
    assert.equal(prompts().at(-1)!.prompt, "next");
    assert.equal(binding(store, "main\0s-1")?.compacted, undefined, "a turn after it is a conversation like any other");

    // A second compaction later, of all of it: agy's own /compact writes the summary, and no summary
    // request goes to agy at all.
    const h3 = [...compacted, user("next"), assistant(answer(third.text))];
    const again = await serve(adapter, request(cwd, [...h3, user(COMPACT_INSTRUCTION)], { stream: true }), { who: { session: "s-1", compaction: true } });
    assert.equal(again.status, 200, again.text);
    assert.deepEqual([summaryInfo(again.text).sessionId, summaryInfo(again.text).compaction, summaryInfo(again.text).turns], [one.sessionId, false, 6]);
    assert.deepEqual(prompts().slice(-2).map((e) => e.prompt), ["next", "/compact"]);
    assert.match(again.outcome.note, /compaction in the conversation's own session \(continuing warm session\); agy's own \/compact wrote the summary /);
    // Claude Code's answer: one <summary> block, the person's requests agy kept, agy's summary without its notes to itself.
    const written = answer(again.text);
    assert.match(written, /^<summary>\nThe person's requests so far, in their own words, oldest first:\n- hello\n- again\n- next\n\n## 1\. Task Overview\n/);
    assert.match(written, /\n<\/summary>$/);
    assert.doesNotMatch(written, /RESUMING MY OWN TASK|RESUME RULES|\/compact|Summarise the conversation/);
    assert.ok(binding(store, "main\0s-1")?.compacted, "the compacted conversation continues the session");
    // Nothing kept this time: Claude Code joins its summary and the person's next message in one user message.
    const opening = { role: "user", content: [{ type: "text", text: summaryMessage(answer(again.text)) }, ...user("more").content] };
    const fourth = await serve(adapter, request(cwd, [opening]));
    const four = info(fourth.text);
    assert.deepEqual([four.sessionId, four.replay, four.turns, four.compacted], [one.sessionId, false, 7, 2]);
    assert.equal(prompts().at(-1)!.prompt, "more", "agy is told the person's message, not the summary it already holds");
    // And the conversation goes on from there.
    const fifth = await serve(adapter, request(cwd, [opening, assistant(answer(fourth.text)), user("on")]));
    assert.deepEqual([info(fifth.text).sessionId, info(fifth.text).replay], [one.sessionId, false]);
    assert.equal(agyLog().filter((e) => e.method === "session/new").length, 1, "one agy session throughout");
    assertNoClaudeCodePrompt();
  } finally {
    await pool.close();
  }
});

test("the first message after a compaction that kept nothing keeps its attached files, whoever compacted (red-team 2026-12-11)", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  const reference = { type: "text", text: `<system-reminder>\nCalled the Read tool with the following input: ${JSON.stringify({ file_path: `${cwd}/notes.md` })}\n</system-reminder>` };
  try {
    // agy's own compaction of all of it, then the summary joined with the person's message and an @ file.
    const first = await serve(adapter, request(cwd, [user("hello")]));
    const h1 = [user("hello"), assistant(answer(first.text))];
    const compact = await serve(adapter, request(cwd, [...h1, user(COMPACT_INSTRUCTION)], { stream: true }), { who: { session: "s-1", compaction: true } });
    assert.match(compact.outcome.note, /agy's own \/compact wrote the summary/);
    const opening = { role: "user", content: [{ type: "text", text: summaryMessage(answer(compact.text)) }, reference, ...user("read this").content] };
    const next = await serve(adapter, request(cwd, [opening]));
    assert.match(next.outcome.note, /after agy's compaction/);
    assert.equal(prompts().at(-1)!.prompt, `read this\n\nThe person attached this file. Read it from disk:\n- ${cwd}/notes.md`);
    // A compaction on Claude's side (the record does not mark one): the same.
    const other = await serve(adapter, request(cwd, [user("hi")]), { who: { session: "s-2" } });
    void other;
    const summary = "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary: hi.";
    await serve(adapter, request(cwd, [{ role: "user", content: [{ type: "text", text: summary }, reference, ...user("and this").content] }]), { who: { session: "s-2" } });
    assert.match(prompts().at(-1)!.prompt!, /\nThe person's message now:\nand this\n\nThe person attached this file\. Read it from disk:\n- .*\/notes\.md$/);
  } finally {
    await pool.close();
  }
});

test("a compaction of all of it that keeps agy's last reply after the summary continues the session; an edited kept reply continues it too, told the summary (2026-12-10, session d81e58f0; 2026-12-11)", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]));
    const one = info(first.text);
    const h1 = [user("hello"), assistant(answer(first.text))];
    const second = await serve(adapter, request(cwd, [...h1, user("again")]));
    const h2 = [...h1, user("again"), assistant(answer(second.text))];
    // Claude Code summarises all of it (agy's own /compact)…
    const compact = await serve(adapter, request(cwd, [...h2, user(COMPACT_INSTRUCTION)], { stream: true }), { who: { session: "s-1", compaction: true } });
    assert.match(compact.outcome.note, /agy's own \/compact wrote the summary/);
    // …and Claude Code 2.1.341 still keeps the last reply verbatim after the summary, the person's next
    // message after it: [summary, that reply, next] (the captured requests' shape).
    const kept = [user(summaryMessage(answer(compact.text))), assistant(answer(second.text))];
    const third = await serve(adapter, request(cwd, [...kept, user("next")]));
    const three = info(third.text);
    assert.deepEqual([three.sessionId, three.replay, three.compacted], [one.sessionId, false, 1]);
    assert.match(third.outcome.note, /continuing warm session after agy's compaction /);
    assert.equal(prompts().at(-1)!.prompt, "next", "agy is told only the new message");
  } finally {
    await pool.close();
  }
  // The same, but the kept reply is not the one agy gave: the same session, told the summary and what follows.
  const edited = rig();
  try {
    const first = await serve(edited.adapter, request(cwd, [user("hello")]), { who: { session: "s-2" } });
    const h1 = [user("hello"), assistant(answer(first.text))];
    const compact = await serve(edited.adapter, request(cwd, [...h1, user(COMPACT_INSTRUCTION)], { stream: true }), { who: { session: "s-2", compaction: true } });
    assert.match(compact.outcome.note, /agy's own \/compact wrote the summary/);
    const kept = [user(summaryMessage(answer(compact.text))), assistant("an answer agy never gave")];
    const next = await serve(edited.adapter, request(cwd, [...kept, user("next")]), { who: { session: "s-2" } });
    assert.deepEqual([info(next.text).sessionId, info(next.text).replay], [info(first.text).sessionId, false]);
    assert.match(next.outcome.note, /compacted \(summary told\); told what changed/);
    assert.match(prompts().at(-1)!.prompt!, /Assistant: an answer agy never gave\n\nThe person's message now:\nnext$/);
  } finally {
    await edited.pool.close();
  }
});

test("an in-session compaction reopens a conversation's closed session; the compacted conversation then continues it after a router restart", async () => {
  const cwd = workdir();
  const first = rig();
  const opened = await serve(first.adapter, request(cwd, [user("hello")]));
  const one = info(opened.text);
  const h1 = [user("hello"), assistant(answer(opened.text))];
  await first.pool.close();
  const second = rig({}, new BindingStore(bindingsFile(home)));
  let compact: Served;
  try {
    compact = await serve(second.adapter, request(cwd, [...h1, user(COMPACT_INSTRUCTION)]), { who: { session: "s-1", compaction: true } });
    assert.deepEqual([summaryInfo(compact.text).sessionId, summaryInfo(compact.text).opened, summaryInfo(compact.text).compaction], [one.sessionId, "resumed", false]);
    assert.deepEqual(prompts().slice(-2).map((e) => e.prompt), ["hello", "/compact"], "agy's own /compact, and no summary request");
  } finally {
    await second.pool.close();
  }
  const third = rig({}, new BindingStore(bindingsFile(home)));
  try {
    const next = await serve(third.adapter, request(cwd, [user(summaryMessage(answer(compact.text))), user("go on")]));
    // Two user messages in a row on the wire too: the summary is its own message here.
    assert.deepEqual([info(next.text).sessionId, info(next.text).opened, info(next.text).replay], [one.sessionId, "resumed", false]);
    assert.equal(prompts().at(-1)!.prompt, "go on");
  } finally {
    await third.pool.close();
  }
});

test("agy's own /compact that stalls is cancelled after compactMs and frees the conversation; the next turn continues, reopening the session when agy had to be stopped", async () => {
  const { adapter, store, pool } = rig({ compactMs: 300 });
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]));
    const one = info(first.text);
    const h1 = [user("hello"), assistant(answer(first.text))];
    // A /compact that hangs but answers a cancel: it is cancelled within the bound and the summary is
    // written from the transcript in a throwaway session instead.
    fs.writeFileSync(path.join(state, "stall-compact"), "");
    const t0 = Date.now();
    const compact = await serve(adapter, request(cwd, [...h1, user(COMPACT_INSTRUCTION)]), { who: { session: "s-1", compaction: true } });
    const held = Date.now() - t0;
    assert.equal(compact.status, 200, compact.text);
    assert.deepEqual([info(compact.text).compaction, info(compact.text).turns], [true, 1], "a throwaway session, told the transcript");
    assert.notEqual(info(compact.text).sessionId, one.sessionId);
    assert.ok(held < FAST.watchdogMs!, `released after ${held} ms, not after the turn watchdog`);
    assert.equal(prompts().at(-2)!.prompt, "/compact");
    assert.equal(prompts().at(-1)!.prompt, `Conversation to summarize:\nUser: hello\n\nAssistant: ${answer(first.text)}\n\n${summaryRequest()}`);
    assert.match(compact.outcome.note, /agy's own \/compact in the conversation's session gave no summary \(no answer in 0 s, cancelled\)/);
    fs.unlinkSync(path.join(state, "stall-compact"));
    assert.ok(binding(store, "main\0s-1")?.compacted, "the cancelled /compact left the session holding the conversation: the compacted conversation continues it");
    const next = await serve(adapter, request(cwd, [user(summaryMessage(answer(compact.text))), user("go on")]));
    assert.deepEqual([info(next.text).sessionId, info(next.text).pid, info(next.text).replay], [one.sessionId, one.pid, false]);
    assert.equal(prompts().at(-1)!.prompt, "go on");

    // A /compact that does not even answer the cancel: agy is stopped, and the record claims nothing.
    const h2 = [user(summaryMessage(answer(compact.text))), user("go on"), assistant(answer(next.text))];
    fs.writeFileSync(path.join(state, "stall-compact-hard"), "");
    const t1 = Date.now();
    const hard = await serve(adapter, request(cwd, [...h2, user(COMPACT_INSTRUCTION)]), { who: { session: "s-1", compaction: true } });
    assert.ok(Date.now() - t1 < FAST.watchdogMs!);
    assert.equal(hard.status, 200, hard.text);
    assert.equal(info(hard.text).compaction, true, "the summary from the transcript");
    fs.unlinkSync(path.join(state, "stall-compact-hard"));
    const record = binding(store, "main\0s-1")!;
    assert.deepEqual([record.historyDigest, record.chain?.length ? "chain kept" : "none", record.compacted], [null, "chain kept", undefined]);
    const after = await serve(adapter, request(cwd, [user(summaryMessage(answer(hard.text))), user("again")]));
    assert.notEqual(info(after.text).pid, one.pid, "agy was stopped");
    assert.deepEqual([info(after.text).sessionId, info(after.text).replay], [one.sessionId, false], "the stopped session is reopened and continued, told what changed (2026-12-11)");
    assert.match(after.outcome.note!, /previous turn not recorded as finished/);
  } finally {
    await pool.close();
  }
});

test("a person who stops agy's own /compact releases it at once: their next message continues the session without waiting", async () => {
  const { adapter, store, pool } = rig({ compactMs: 6_000 });
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]));
    const one = info(first.text);
    const h1 = [user("hello"), assistant(answer(first.text))];
    // A /compact that runs on (it answers a cancel); the person stops the compaction.
    fs.writeFileSync(path.join(state, "stall-compact"), "");
    const t0 = Date.now();
    const compact = await serve(adapter, request(cwd, [...h1, user(COMPACT_INSTRUCTION)]), { who: { session: "s-1", compaction: true }, abortAfterMs: 300 });
    assert.equal(compact.outcome.status, 0);
    assert.match(compact.outcome.note, /client closed during agy's own \/compact/);
    fs.unlinkSync(path.join(state, "stall-compact"));
    const next = await serve(adapter, request(cwd, [...h1, user("go on")]));
    const waited = Date.now() - t0;
    assert.ok(waited < 5_000, `the next message ran after ${waited} ms, not after compactMs`);
    assert.deepEqual([info(next.text).sessionId, info(next.text).pid, info(next.text).replay], [one.sessionId, one.pid, false], "agy settled: the session still holds the conversation");
    assert.notEqual(binding(store, "main\0s-1")?.historyDigest, null);
  } finally {
    await pool.close();
  }
});

// Round-2 review (2026-12-10): a /compact whose agy exited or whose prompt was refused counted as one
// that settled, so the record kept claiming the session and the next turn reopened a session that died
// mid-compaction instead of replaying.
test("agy's own /compact that ends with agy exiting, or refused, leaves the record unfinished: the next turn reopens the same session (2026-12-11)", async () => {
  for (const marker of ["crash-compact", "stall-compact-exit", "refuse-compact"]) {
    const { adapter, store, pool } = rig({ compactMs: 300 });
    const cwd = workdir();
    const who = { session: `s-${marker}` };
    try {
      const first = await serve(adapter, request(cwd, [user("hello")]), { who });
      const one = info(first.text);
      const h1 = [user("hello"), assistant(answer(first.text))];
      fs.writeFileSync(path.join(state, marker), "");
      const compact = await serve(adapter, request(cwd, [...h1, user(COMPACT_INSTRUCTION)]), { who: { ...who, compaction: true } });
      fs.unlinkSync(path.join(state, marker));
      assert.equal(compact.status, 200, `${marker}: the summary still went out: ${compact.text}`);
      assert.equal(info(compact.text).compaction, true, `${marker}: written from the transcript in a throwaway session`);
      assert.notEqual(info(compact.text).sessionId, one.sessionId, marker);
      assert.equal(prompts().at(-2)!.prompt, "/compact", marker);
      const record = binding(store, `main\0${who.session}`)!;
      assert.deepEqual([record.agySessionId, record.historyDigest, !!record.chain?.length, record.compacted], [one.sessionId, null, true, undefined], marker);
      // The session still holds the conversation (compacted or not): reopened and continued (2026-12-11).
      const next = await serve(adapter, request(cwd, [user(summaryMessage(answer(compact.text))), user("go on")]), { who });
      assert.deepEqual([info(next.text).sessionId, info(next.text).replay], [one.sessionId, false], marker);
      assert.match(next.outcome.note!, /previous turn not recorded as finished/, marker);
    } finally {
      await pool.close();
    }
  }
});

test("the end of a partly summarised conversation is placed by the message before it and the count after it, so a repeated opening is not ambiguous", async () => {
  // Units: two cuts at messages that both begin "Continue" read differently.
  const hello = { role: "user" as const, text: "hello" };
  const r1 = { role: "assistant" as const, text: "first   reply\n" };
  const go = { role: "user" as const, text: "Continue" };
  const r2 = { role: "assistant" as const, text: "second reply" };
  const early = inSessionCompactionPrompt(undefined, { last: go, before: r1, after: 3 });
  const late = inSessionCompactionPrompt(undefined, { last: go, before: r2, after: 1 });
  assert.equal(early, `Summarise the conversation only up to and including my message that begins "Continue" (the one right after your reply that begins "first reply" and followed by 3 more messages before this request). The messages after it stay in the conversation as they are; leave them out of the summary.\n\n${summaryRequest()}`);
  assert.notEqual(early, late);
  assert.match(late, /\(the one right after your reply that begins "second reply" and followed by 1 more message before this request\)/);
  assert.match(inSessionCompactionPrompt(undefined, { last: hello, after: 2 }), /my message that begins "hello" \(the one followed by 2 more messages before this request\)/, "the conversation's first message has none before it");
  assert.equal(inSessionCompactionPrompt(undefined), summaryRequest(), "all of it: the request alone");
  assert.ok(inSessionCompactionPrompt("Keep the API names.").endsWith("which take precedence over the above:\nKeep the API names."), "the person's own /compact instructions come last");

  // Through the adapter: hello, Continue, Continue; Claude Code summarises up to the first "Continue".
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]));
    const h1 = [user("hello"), assistant(answer(first.text))];
    const second = await serve(adapter, request(cwd, [...h1, user("Continue")]));
    const h2 = [...h1, user("Continue"), assistant(answer(second.text))];
    await serve(adapter, request(cwd, [...h2, user("Continue")]));
    const compact = await serve(adapter, request(cwd, [...h1, user("Continue"), user(COMPACT_INSTRUCTION)]), { who: { session: "s-1", compaction: true } });
    assert.equal(compact.status, 200, compact.text);
    const asked = prompts().at(-2)!.prompt!;
    assert.ok(asked.startsWith(`Summarise the conversation only up to and including my message that begins "Continue" (the one right after your reply that begins "${answer(first.text).replace(/\s+/g, " ").trim().slice(0, 120)}" and followed by 3 more messages before this request).`), asked);
  } finally {
    await pool.close();
  }
});

// Round-2 review (2026-12-10): a session that began with a replay got the earlier history and that turn's
// message as ONE prompt. A cut inside it was described as "your reply that begins …" for a reply agy only
// read in the replay, and its messages were counted one by one.
test("a partial compaction ending inside the replay that opened the session is written in a throwaway session; one after it stays in place", async () => {
  const { adapter, store, pool } = rig();
  const cwd = workdir();
  const who = { session: "s-replayed" };
  try {
    // A conversation switched to agy with history: replayed into a new session as one prompt.
    const replayed = [user("first question"), assistant("an earlier model's reply")];
    const first = await serve(adapter, request(cwd, [...replayed, user("now on agy")]), { who });
    const one = info(first.text);
    assert.equal(one.replay, true);
    const h1 = [...replayed, user("now on agy"), assistant(answer(first.text))];
    const second = await serve(adapter, request(cwd, [...h1, user("next")]), { who });
    assert.deepEqual([info(second.text).sessionId, info(second.text).replay], [one.sessionId, false]);
    const h2 = [...h1, user("next"), assistant(answer(second.text))];
    await serve(adapter, request(cwd, [...h2, user("more")]), { who });
    const sessions = () => agyLog().filter((e) => e.method === "session/new").length;
    const opened = sessions();

    // Cuts at the replayed reply, at the replayed turn's own message, and at agy's reply right after it
    // (whose message before is that replayed prompt): the summary comes from the transcript.
    for (const prefix of [replayed, [...replayed, user("now on agy")], h1]) {
      const compact = await serve(adapter, request(cwd, [...prefix, user(COMPACT_INSTRUCTION)]), { who: { ...who, compaction: true } });
      assert.equal(compact.status, 200, compact.text);
      assert.equal(info(compact.text).compaction, true, `a throwaway session, not the conversation's own (${prefix.length} messages)`);
      assert.notEqual(info(compact.text).sessionId, one.sessionId);
      assert.match(prompts().at(-1)!.prompt!, /^Conversation to summarize:\nUser: first question\n\nAssistant: an earlier model's reply/);
      assert.match(compact.outcome.note, /compaction; it ends inside the replay that opened the conversation's agy session/);
      assert.equal(binding(store, `main\0${who.session}`)?.compacted, undefined, "the record is untouched");
    }
    assert.equal(sessions(), opened + 3);
    assert.equal(agyLog().filter((e) => e.prompt === "/compact").length, 0);

    // A cut whose message and the one before it are both agy's own: in the conversation's session.
    const late = await serve(adapter, request(cwd, [...h1, user("next"), user(COMPACT_INSTRUCTION)]), { who: { ...who, compaction: true } });
    assert.deepEqual([info(late.text).sessionId, info(late.text).compaction], [one.sessionId, false]);
    assert.ok(prompts().at(-2)!.prompt!.startsWith(`Summarise the conversation only up to and including my message that begins "next" (the one right after your reply that begins "${answer(first.text).replace(/\s+/g, " ").trim().slice(0, 120)}" and followed by 3 more messages before this request).`), prompts().at(-2)!.prompt);
  } finally {
    await pool.close();
  }
});

// Round-3 review (2026-12-10): a record written before `opening` existed cannot say whether its session began
// with a replay; a partial cut might then fall in one, so it goes to a throwaway session. A session that
// began fresh is known (`opening: null`) and keeps its partial cuts in place.
test("a partial compaction of a record that does not say how its session began is written in a throwaway session; a whole one stays in place", async () => {
  const { adapter, store, pool } = rig();
  const cwd = workdir();
  const who = { session: "s-old-record" };
  try {
    const replayed = [user("first question"), assistant("an earlier model's reply")];
    const first = await serve(adapter, request(cwd, [...replayed, user("now on agy")]), { who });
    const one = info(first.text);
    const h1 = [...replayed, user("now on agy"), assistant(answer(first.text))];
    const second = await serve(adapter, request(cwd, [...h1, user("next")]), { who });
    const h2 = [...h1, user("next"), assistant(answer(second.text))];
    const third = await serve(adapter, request(cwd, [...h2, user("more")]), { who });
    const h3 = [...h2, user("more"), assistant(answer(third.text))];
    assert.equal(typeof binding(store, `main\0${who.session}`)?.opening, "string", "a session that began with a replay records what its first prompt held");
    // The record as a router from before `opening` wrote it.
    assert.ok(store.update(conversationKey("agy", `main\0${who.session}`), one.sessionId as string, { opening: undefined }));
    assert.equal(binding(store, `main\0${who.session}`)?.opening, undefined);

    const partial = await serve(adapter, request(cwd, [...h1, user("next"), user(COMPACT_INSTRUCTION)]), { who: { ...who, compaction: true } });
    assert.equal(partial.status, 200, partial.text);
    assert.equal(info(partial.text).compaction, true, "a throwaway session: agy may not hold that part as messages of its own");
    assert.notEqual(info(partial.text).sessionId, one.sessionId);
    assert.match(partial.outcome.note, /compaction; it ends inside the replay/);
    assert.equal(agyLog().filter((e) => e.prompt === "/compact").length, 0);

    // All of what the session holds: in the conversation's own session, as before.
    const whole = await serve(adapter, request(cwd, [...h3, user(COMPACT_INSTRUCTION)]), { who: { ...who, compaction: true } });
    assert.deepEqual([summaryInfo(whole.text).sessionId, summaryInfo(whole.text).compaction], [one.sessionId, false]);
    // agy's own /compact: the replayed opening prompt is kept as the person's message alone, not the history it carried.
    assert.match(answer(whole.text), /oldest first:\n- now on agy\n- next\n- more\n\n/);

    // A session that began on its first turn says so (null): its partial cuts stay in place.
    const fresh = { session: "s-began-fresh" };
    const f1 = await serve(adapter, request(cwd, [user("hello")]), { who: fresh });
    assert.equal(binding(store, `main\0${fresh.session}`)?.opening, null);
    const g1 = [user("hello"), assistant(answer(f1.text))];
    await serve(adapter, request(cwd, [...g1, user("again")]), { who: fresh });
    const kept = await serve(adapter, request(cwd, [...g1, user("again"), user(COMPACT_INSTRUCTION)]), { who: { ...fresh, compaction: true } });
    assert.deepEqual([info(kept.text).sessionId, info(kept.text).compaction], [info(f1.text).sessionId, false]);
  } finally {
    await pool.close();
  }
});

// Round-3 review (2026-12-10): Claude Code may merge the person's last message with the compaction
// instruction in one user message; the transcript a throwaway session gets must hold that message and the
// instruction must follow it, not sit beside it.
test("a compaction written from the transcript keeps the person's last message in the transcript, apart from the instruction", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const merged = { role: "user", content: [...user("the last question").content, { type: "text", text: COMPACT_INSTRUCTION }] };
    const compact = await serve(adapter, request(cwd, [user("hello"), assistant("an old reply"), merged]), { who: { session: "s-unrecorded", compaction: true } });
    assert.equal(compact.status, 200, compact.text);
    assert.equal(info(compact.text).compaction, true);
    assert.equal(prompts().at(-1)!.prompt, `Conversation to summarize:\nUser: hello\n\nAssistant: an old reply\n\nUser: the last question\n\n${summaryRequest()}`);
    assertNoClaudeCodePrompt();
  } finally {
    await pool.close();
  }
});

test("an in-session compaction whose client leaves mid-summary is not compacted, and its record no longer claims the session matches", async () => {
  const { adapter, store, pool } = rig();
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]));
    const one = info(first.text);
    const h1 = [user("hello"), assistant(answer(first.text))];
    const second = await serve(adapter, request(cwd, [...h1, user("again")]));
    const h2 = [...h1, user("again"), assistant(answer(second.text))];
    // Only the older part is summarised, so agy is asked in its session (the person's instructions come
    // last: "slow" never ends on its own) and the client goes away mid-summary.
    const cut = await serve(adapter, request(cwd, [...h1, user(compactInstruction("slow"))], { stream: true }), { who: { session: "s-1", compaction: true }, abortAfterMs: 300 });
    assert.equal(cut.outcome.status, 0);
    assert.match(cut.outcome.note, /client closed/);
    assert.ok(prompts().at(-1)!.prompt!.startsWith("Summarise the conversation only up to and including your reply"), "the summary request went to the conversation's own session");
    assert.ok(prompts().at(-1)!.prompt!.endsWith(summaryRequest("slow")));
    assert.equal(prompts().at(-1)!.sessionId, one.sessionId);
    assert.equal(agyLog().filter((e) => e.prompt === "/compact").length, 0, "agy's own /compact is not run for a summary nobody got");
    const record = binding(store, "main\0s-1")!;
    assert.deepEqual([record.agySessionId, record.historyDigest, !!record.chain?.length, record.compacted], [one.sessionId, null, true, undefined]);
    // The conversation as Claude Code still has it: the session holds a summary exchange it does not, so it
    // goes on told its last turn was not recorded as finished (2026-12-11: it used to replay).
    const next = await serve(adapter, request(cwd, [...h2, user("next")]));
    assert.deepEqual([info(next.text).sessionId, info(next.text).replay], [one.sessionId, false]);
    assert.match(next.outcome.note!, /previous turn not recorded as finished/);
    assertNoClaudeCodePrompt();
  } finally {
    await pool.close();
  }
});

test("the person's /compact instructions are read from Claude Code's instruction; only they reach agy, as its own /compact's", async () => {
  assert.equal(personCompactInstructions(compactInstruction("Keep the API names.\nAnd the error codes.")), "Keep the API names.\nAnd the error codes.");
  assert.equal(personCompactInstructions(COMPACT_INSTRUCTION), undefined);
  assert.equal(personCompactInstructions(`${CLAUDE_CODE_PHRASE} this.\n\nAdditional Instructions:\n  focus on tests  `), "focus on tests", "without the closing reminder too");
  assert.equal(summaryRequest().includes(CLAUDE_CODE_PHRASE), false);

  const { adapter, store, pool } = rig();
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]));
    const one = info(first.text);
    const h1 = [user("hello"), assistant(answer(first.text))];
    const compact = await serve(adapter, request(cwd, [...h1, user(compactInstruction("Keep the API names.\nAnd the error codes."))]), { who: { session: "s-1", compaction: true } });
    assert.equal(compact.status, 200, compact.text);
    assert.deepEqual([summaryInfo(compact.text).sessionId, summaryInfo(compact.text).compaction], [one.sessionId, false]);
    assert.deepEqual(prompts().slice(-2).map((e) => e.prompt), ["hello", "/compact Keep the API names. And the error codes."], "agy's own /compact, given the person's instructions on one line");
    // The person said what to keep: agy's summary alone, without the requests agy kept beside it,
    // which would restore what they asked to leave out.
    assert.doesNotMatch(answer(compact.text), /The person's requests so far|- hello/);
    assert.match(answer(compact.text), /^<summary>\n## 1\. Task Overview\n/);
    assert.ok(binding(store, "main\0s-1")?.compacted);
    assert.equal(agySummary({ summary: "<summary>\nonly the codename\n</summary>", requests: ["hello"] }, { requests: false }), "<summary>\nonly the codename\n</summary>");
    assertNoClaudeCodePrompt();
  } finally {
    await pool.close();
  }
});

test("agy's own /compact that writes no summary: the summary comes from the transcript, and the compacted conversation still continues the session", async () => {
  const { adapter, store, pool } = rig();
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]));
    const one = info(first.text);
    const h1 = [user("hello"), assistant(answer(first.text))];
    fs.writeFileSync(path.join(state, "compact-no-summary"), "");
    const compact = await serve(adapter, request(cwd, [...h1, user(COMPACT_INSTRUCTION)]), { who: { session: "s-1", compaction: true } });
    fs.unlinkSync(path.join(state, "compact-no-summary"));
    assert.equal(compact.status, 200, compact.text);
    assert.deepEqual([info(compact.text).compaction, info(compact.text).turns], [true, 1], "a throwaway session, told the transcript");
    assert.equal(prompts().at(-2)!.prompt, "/compact");
    assert.equal(prompts().at(-1)!.prompt, `Conversation to summarize:\nUser: hello\n\nAssistant: ${answer(first.text)}\n\n${summaryRequest()}`);
    assert.match(compact.outcome.note, /gave no summary \(no compaction step was written\)/);
    assert.ok(binding(store, "main\0s-1")?.compacted, "the session still holds the conversation");
    const next = await serve(adapter, request(cwd, [user(summaryMessage(answer(compact.text))), user("go on")]));
    assert.deepEqual([info(next.text).sessionId, info(next.text).replay], [one.sessionId, false]);
    assert.equal(prompts().at(-1)!.prompt, "go on");
    assertNoClaudeCodePrompt();
  } finally {
    await pool.close();
  }
});

test("agy's summary for Claude Code: the person's requests, agy's notes to itself left out, one <summary> block", () => {
  const summary = agySummary({
    summary: "<summary>\nRESUMING MY OWN TASK IN PROGRESS. The user requests above are the task.\n1. **Task Overview**\n   - build it\nRESUME RULES (I am resuming my own task, not starting a new one):\n1. Everything above is my own record.\n</summary>",
    requests: [`Earlier in this conversation (for context):\nUser: old\n\nAssistant: reply\n\nNow: first ask`, "second\nline", `${summaryRequest()}`, "/compact", "x".repeat(4_100)],
  });
  assert.equal(summary, `<summary>\nThe person's requests so far, in their own words, oldest first:\n- first ask\n- second\n  line\n- ${"x".repeat(4_000)} […]\n\n1. **Task Overview**\n   - build it\n</summary>`);
  // A summary in another shape is passed on as it is.
  assert.equal(agySummary({ summary: "<summary>\nplain\n</summary>", requests: [] }), "<summary>\nplain\n</summary>");
});

test("a <summary> tag quoted in a kept request or in agy's summary never breaks the answer's one <summary> block", () => {
  const written = agySummary({
    summary: "<summary>\nThe person pasted <summary>notes</summary> into a file.\n<analysis>none</analysis>\nThe end.\n</summary>",
    requests: ["Wrap it in </summary> please", "Use <summary> and <analysis>x</analysis> here"],
  });
  assert.equal(written.match(/<summary>/g)?.length, 1, "one opening tag");
  assert.equal(written.match(/<\/summary>/g)?.length, 1, "one closing tag");
  assert.doesNotMatch(written, /<\/?analysis>/);
  assert.match(written, /^<summary>\n[\s\S]*The end\.\n<\/summary>$/);
  assert.match(written, /- Wrap it in \[\/summary\] please\n- Use \[summary\] and \[analysis\]x\[\/analysis\] here\n/);
  // What Claude Code and the router keep of it reads the whole block, not up to a quoted tag.
  assert.match(summaryHead(written), /^The person's requests so far, in their own words, oldest first: - Wrap it in \[\/summary\] please - Use/);
});

test("other markup that only starts like the summary tags is left as the person wrote it", () => {
  const request = "Style <summary-card> and <analysis-panel class=\"p\"> and </summary-card>, then <Summary class=\"x\"> and </ summary >, also <summarytext>";
  const written = agySummary({ summary: "<summary>\nagy wrote <analysis-panel>.\n</summary>", requests: [request] });
  assert.ok(written.includes(`- ${request}\n`), "the request is kept as it was");
  assert.ok(written.includes("agy wrote <analysis-panel>."), "so is agy's summary");
  assert.equal(written.match(/<\/summary>/g)?.length, 1, "still one block");
});

test("a compaction while the conversation's turn runs waits for it briefly, then writes the summary in a throwaway session; a turn that ends in time is compacted in place", async () => {
  const { adapter, store, pool } = rig({ compactionWaitMs: 300 });
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]));
    const one = info(first.text);
    const h1 = [user("hello"), assistant(answer(first.text))];
    // A turn that runs until its client leaves.
    let slowEnded = 0;
    const slow = serve(adapter, request(cwd, [...h1, user("slow")], { stream: true }), { abortAfterMs: 2_000 }).then((served) => { slowEnded = Date.now(); return served; });
    await new Promise((r) => setTimeout(r, 100));
    const compact = await serve(adapter, request(cwd, [...h1, user(COMPACT_INSTRUCTION)]), { who: { session: "s-1", compaction: true } });
    const compactEnded = Date.now();
    assert.equal(compact.status, 200, compact.text);
    assert.deepEqual([info(compact.text).compaction, info(compact.text).turns], [true, 1], "a throwaway session, told the transcript");
    assert.notEqual(info(compact.text).sessionId, one.sessionId);
    assert.match(compact.outcome.note, /compaction; the conversation's agy session is busy /);
    await slow;
    assert.ok(compactEnded < slowEnded, "the compaction did not wait for the running turn to end");
    assert.equal(agyLog().filter((e) => e.prompt === "/compact").length, 0);
    assert.equal(binding(store, "main\0s-1")?.compacted, undefined);
  } finally {
    await pool.close();
  }
  // A turn that ends within the wait: the compaction then runs in its session.
  const quick = rig({ compactionWaitMs: 5_000 });
  try {
    const first = await serve(quick.adapter, request(cwd, [user("hello")]), { who: { session: "s-2" } });
    const one = info(first.text);
    const h1 = [user("hello"), assistant(answer(first.text))];
    const running = serve(quick.adapter, request(cwd, [...h1, user("titled slow")]), { who: { session: "s-2" } });
    await new Promise((r) => setTimeout(r, 100));
    const compact = await serve(quick.adapter, request(cwd, [...h1, user(COMPACT_INSTRUCTION)]), { who: { session: "s-2", compaction: true } });
    await running;
    assert.deepEqual([info(compact.text).sessionId, info(compact.text).compaction], [one.sessionId, false]);
    const order = prompts().map((e) => e.prompt);
    assert.ok(order.indexOf("titled slow") < order.lastIndexOf("/compact"), "after the running turn");
    assert.match(prompts().at(-2)!.prompt!, /^Summarise the conversation only up to and including your reply that begins "\{/, "the part Claude Code summarises ends before the turn that was running");
  } finally {
    await quick.pool.close();
  }
});

test("what agy runs carries its turn's id, which the turn reports, so a restart agy runs can leave its own turn out (2026-12-10)", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  const previous = process.env[AGY_TURN_ENV];
  // The router's own environment never passes a stale id on: each process gets its own.
  process.env[AGY_TURN_ENV] = "from-the-router-env";
  try {
    const running = serve(adapter, request(cwd, [user("turn env")]));
    // The turn has its id once agy's session is up: a Windows runner takes longer than 150 ms to start the scripted agy.
    assert.ok(await until(() => adapter.activeTurns().some((one) => one.id !== undefined), 10_000), "the turn is running");
    const [turn] = adapter.activeTurns();
    assert.equal(typeof turn?.id, "string");
    const first = await running;
    const seen = (JSON.parse(answer(first.text)) as { turn: string | null }).turn;
    assert.equal(seen, turn!.id, "agy's environment names the running turn");
    assert.notEqual(seen, "from-the-router-env");
    assert.deepEqual(restartReport([turn!], 1, Date.now(), seen!), { agyTurns: 0, pid: 1, turns: "", excluded: 1 });
    // The next turn of the conversation runs in the same warm process, under the same id.
    const next = await serve(adapter, request(cwd, [user("turn env"), assistant(answer(first.text)), user("turn env")]));
    assert.equal((JSON.parse(answer(next.text)) as { turn: string }).turn, seen);
    // Another conversation's process has its own.
    const other = await serve(adapter, request(cwd, [user("turn env")]), { who: { session: "s-2" } });
    assert.notEqual((JSON.parse(answer(other.text)) as { turn: string }).turn, seen);
  } finally {
    if (previous === undefined) delete process.env[AGY_TURN_ENV];
    else process.env[AGY_TURN_ENV] = previous;
    await pool.close();
  }
});

test("the binding is claimed before the prompt and a crash mid-turn leaves the next turn told so, in the same session (R6, 2026-12-11)", async () => {
  const { adapter, store, pool } = rig();
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]));
    const one = info(first.text);
    const history = [user("hello"), assistant(answer(first.text))];
    assert.equal(typeof binding(store, "main\0s-1")?.historyDigest, "string");
    const crashed = await serve(adapter, request(cwd, [...history, user("crash")]));
    assert.equal(crashed.status, 502);
    // On disk too: a router that died here would replay as well.
    assert.equal(new BindingStore(bindingsFile(home)).get(conversationKey("agy", "main\0s-1"))?.historyDigest, null);
    // Claude Code kept nothing of the failed turn; the same history no longer matches the claimed record,
    // and the same session is reopened, told its last turn was not recorded as finished (2026-12-11).
    const again = await serve(adapter, request(cwd, [...history, user("retry")]));
    const two = info(again.text);
    assert.deepEqual([two.sessionId, two.replay], [one.sessionId, false]);
    assert.match(again.outcome.note!, /continuing \w+ session; previous turn not recorded as finished/);
  } finally {
    await pool.close();
  }
});

test("a claim that cannot be saved never continues the bound session: the turn replays into a fresh one, and so do later ones", { skip: (process.platform === "win32" || process.getuid?.() === 0) && "POSIX permissions" }, async () => {
  const { adapter, store, pool } = rig();
  const cwd = workdir();
  const dir = path.dirname(bindingsFile(home));
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]));
    const one = info(first.text);
    const saved = binding(store, "main\0s-1")!.historyDigest;
    assert.equal(typeof saved, "string");
    fs.chmodSync(dir, 0o500);
    const history = [user("hello"), assistant(answer(first.text))];
    const second = await serve(adapter, request(cwd, [...history, user("next")]));
    assert.equal(second.status, 200, second.text);
    const two = info(second.text);
    assert.notEqual(two.sessionId, one.sessionId, "not the bound session");
    assert.equal(two.replay, true);
    // The file still holds the old digest; the conversation is not continued from it in this process.
    assert.equal(new BindingStore(bindingsFile(home)).get(conversationKey("agy", "main\0s-1"))?.historyDigest, saved);
    const third = await serve(adapter, request(cwd, [...history, user("next"), assistant(answer(second.text)), user("more")]));
    const three = info(third.text);
    assert.equal(three.replay, true, "never continued again");
    assert.notEqual(three.sessionId, two.sessionId);
  } finally {
    fs.chmodSync(dir, 0o700);
    await pool.close();
  }
});

test("a second request for the same conversation waits; a client that leaves cancels its turn (R3)", async () => {
  const { adapter, store, pool } = rig({ settleMs: 400 });
  const cwd = workdir();
  try {
    const slow = serve(adapter, request(cwd, [user("slow")], { stream: true }), { abortWhen: () => agyLog().some((e) => e.prompt?.includes("slow")), abortDelayMs: 200 });
    // The claim is on disk while the turn runs.
    assert.ok(await until(() => binding(store, "main\0s-1")?.historyDigest === null, 15_000), "the claim is saved");
    const retry = await serve(adapter, request(cwd, [user("again")]));
    const gone = await slow;
    assert.equal(gone.outcome.status, 0);
    const calls = agyLog();
    const cancel = calls.findIndex((e) => e.method === "session/cancel");
    const second = calls.findIndex((e) => e.prompt === "again" || e.prompt?.endsWith("\nNow: again") === true || e.prompt?.endsWith("The person's message now:\nagain") === true);
    assert.ok(cancel >= 0 && second > cancel, "the second turn waited for the first to be cancelled");
    assert.equal(retry.status, 200);
    // The cancelled turn settled, so its process stayed and the retry continued nothing: the claim forced a fresh look.
    assert.equal(info(retry.text).turns >= 1, true);
  } finally {
    await pool.close();
  }
});

test("a request whose conversation is still running after the wait fails busy; it never runs the conversation a second time beside it", async () => {
  const { adapter, store, pool } = rig({ lockWaitMs: 300 });
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]));
    const history = [user("hello"), assistant(answer(first.text))];
    const digest = binding(store, "main\0s-1")!.historyDigest;
    const slow = serve(adapter, request(cwd, [...history, user("slow")], { stream: true }), { abortAfterMs: 1_500 });
    await new Promise((r) => setTimeout(r, 100));
    const busy = await serve(adapter, request(cwd, [...history, user("again")]));
    assert.equal(busy.status, 409, busy.text);
    assert.equal(busy.headers["x-should-retry"], "false");
    assert.equal(busy.outcome.unwritten, undefined, "never handed to another model either");
    assert.match(busy.text, /still running/);
    assert.deepEqual(agyLog().filter((e) => e.prompt !== undefined).map((e) => e.prompt), ["hello", "slow"], "no second run, no replay");
    assert.equal(agyLog().filter((e) => e.method === "session/new").length, 1);
    await slow;
    assert.notEqual(digest, null);
  } finally {
    await pool.close();
  }
});

test("the resume note is recognised wrapped in a reminder or as the whole message, never inside the person's own text", () => {
  const words = "Your response above was cut off mid-stream. Resume directly from where it stops — no apology, no recap. If none of it survived, answer the request from the start.";
  assert.equal(resumeNote([{ role: "user", content: `<system-reminder>\n${words}\n</system-reminder>` }]), words);
  assert.equal(resumeNote([{ role: "user", content: words }]), words);
  assert.equal(resumeNote([{ role: "user", content: `Why did it say "${words}"?` }]), undefined);
  assert.equal(resumeNote([{ role: "user", content: [{ type: "text", text: `<system-reminder>${words}</system-reminder>` }, { type: "text", text: "and also fix b.ts" }] }]), undefined);
});

test("Claude Code's resume note after a cut turn continues the session that was cut, also after a restart; elsewhere it replays, never a 400", async () => {
  const cwd = workdir();
  const first = rig({ settleMs: 400 });
  const note = { role: "user", content: [{ type: "text", text: "<system-reminder>\nYour response above was cut off mid-stream. Resume directly from where it stops — no apology, no recap. If none of it survived, answer the request from the start.\n</system-reminder>" }] };
  const opened = await serve(first.adapter, request(cwd, [user("hello")]));
  const one = info(opened.text);
  const history = [user("hello"), assistant(answer(opened.text))];
  // The turn is cut while agy works (the client went away, as a restart cuts it).
  const cut = await serve(first.adapter, request(cwd, [...history, user("slow")], { stream: true }), { abortAfterMs: 300 });
  assert.equal(cut.outcome.status, 0);
  const resumed = await serve(first.adapter, request(cwd, [...history, user("slow"), assistant("working"), note]));
  assert.equal(resumed.status, 200, resumed.text);
  const two = info(resumed.text);
  assert.deepEqual([two.sessionId, two.replay], [one.sessionId, false], "the cut session carries on, with its own memory of the work");
  assert.match(agyLog().filter((e) => e.prompt !== undefined).at(-1)!.prompt!, /^Your response above was cut off mid-stream\. Resume directly from where it stops[\s\S]*Check what already ran before repeating any step\.\)$/);
  assert.match(resumed.outcome.note, /resuming the interrupted turn \(continuing warm session\)/);
  // Cut again, then the router restarts: the resume reopens the session with session/resume.
  const history2 = [...history, user("slow"), assistant("working"), assistant(answer(resumed.text))];
  await serve(first.adapter, request(cwd, [...history2, user("slow")], { stream: true }), { abortAfterMs: 300 });
  await first.pool.close();
  const second = rig({}, new BindingStore(bindingsFile(home)));
  try {
    const after = await serve(second.adapter, request(cwd, [...history2, user("slow"), note]));
    assert.equal(after.status, 200, after.text);
    assert.deepEqual([info(after.text).sessionId, info(after.text).opened, info(after.text).replay], [one.sessionId, "resumed", false]);
    // A resume note whose conversation is not the cut one replays (with the note as the task), never a 400.
    const other = await serve(second.adapter, request(cwd, [user("something else"), assistant("partial"), note]), { who: { session: "s-other" } });
    assert.equal(other.status, 200, other.text);
    assert.equal(info(other.text).replay, true);
  } finally {
    await second.pool.close();
  }
});

test("a new message after the person stopped the turn continues the same session, told of the stop; also after a restart", async () => {
  const cwd = workdir();
  const first = rig({ settleMs: 400 });
  const stopNote = { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] };
  const opened = await serve(first.adapter, request(cwd, [user("hello")]));
  const one = info(opened.text);
  const history = [user("hello"), assistant(answer(opened.text))];
  // The person stops the turn while agy works (Esc), then writes a new message.
  const cut = await serve(first.adapter, request(cwd, [...history, user("slow")], { stream: true }), { abortAfterMs: 300 });
  assert.equal(cut.outcome.status, 0);
  const next = await serve(first.adapter, request(cwd, [...history, user("slow"), assistant("working"), stopNote, user("do this instead")]));
  assert.equal(next.status, 200, next.text);
  assert.deepEqual([info(next.text).sessionId, info(next.text).replay], [one.sessionId, false], "no replay: the cut session carries on");
  assert.equal(agyLog().filter((e) => e.prompt !== undefined).at(-1)!.prompt, "(The person stopped your previous turn before it finished. Check what already ran before repeating any step.)\n\ndo this instead");
  assert.match(next.outcome.note, /new message after the person stopped the turn \(continuing warm session\)/);
  // Stopped again, then the router restarts: the new message reopens the same session.
  const history2 = [...history, user("slow"), assistant("working"), stopNote, user("do this instead"), assistant(answer(next.text))];
  await serve(first.adapter, request(cwd, [...history2, user("slow")], { stream: true }), { abortAfterMs: 300 });
  await first.pool.close();
  const second = rig({}, new BindingStore(bindingsFile(home)));
  try {
    // Claude Code may join its stop note onto the new message.
    const after = await serve(second.adapter, request(cwd, [...history2, user("slow"), { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }, { type: "text", text: "and then this" }] }]));
    assert.equal(after.status, 200, after.text);
    assert.deepEqual([info(after.text).sessionId, info(after.text).opened, info(after.text).replay], [one.sessionId, "resumed", false]);
    assert.equal(agyLog().filter((e) => e.prompt !== undefined).at(-1)!.prompt, "(The person stopped your previous turn before it finished. Check what already ran before repeating any step.)\n\nand then this", "Claude Code's stop note is not passed on");
  } finally {
    await second.pool.close();
  }
});

// ---- A Claude Code session forked from another (an edited message resent, 2026-12-16) ---------------

/**
 * A temp Claude home whose transcript of `session` opens as the Claude app writes a fork's (the rows
 * before the lineage record, then `derived-from` with `sessions`, then the copied conversation).
 */
function forkHome(session: string, sessions: { id: string; via: string; started?: string }[]): string {
  const claudeHome = path.join(root, `claude-${++counter}`);
  const folder = path.join(claudeHome, ".claude", "projects", "-Users-someone-project");
  fs.mkdirSync(folder, { recursive: true });
  const rows = [
    { type: "custom-title", customTitle: "a title", sessionId: session },
    { type: "mode", mode: "default", sessionId: session },
    { type: "derived-from", v: 1, sessionId: session, sessions: sessions.map((one) => ({ type: "claude_code_session", ...one })) },
    { type: "user", sessionId: session, cwd: "/elsewhere", message: { role: "user", content: "x".repeat(200_000) } },
  ];
  fs.writeFileSync(path.join(folder, `${session}.jsonl`), rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  return claudeHome;
}

const PARENT = "0370d64b-98a9-4a6b-a9d9-da8d3bed64a6";
const FORK = "cdede7db-fd5c-4bae-87cf-4698d3d3d931";
const OLDER = "867ddc3f-598b-419e-84b9-cf8e2f4228fa";
/** The lineage observed on 2026-12-16 (older `clear` and `compact` entries, the fork, then `launch` entries). */
const FORK_LINEAGE = [
  { id: OLDER, via: "clear" }, { id: OLDER, via: "compact" }, { id: PARENT, via: "compact" },
  { id: PARENT, via: "fork" }, { id: PARENT, via: "launch", started: FORK }, { id: OLDER, via: "launch", started: FORK },
];

async function logged(file: string, logger: Logger): Promise<string> {
  await logger.flush();
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}

test("forkParent reads the lineage record at a transcript's head: the last fork or clear decides, launch entries do not", () => {
  assert.equal(forkParent(FORK, forkHome(FORK, FORK_LINEAGE)), PARENT);
  // A fork of a fork: the newer fork is the parent.
  const second = "87bd9c9b-ba2b-4557-ac39-98aa0a210d1a";
  assert.equal(forkParent(FORK, forkHome(FORK, [{ id: OLDER, via: "fork" }, { id: OLDER, via: "launch", started: second }, { id: second, via: "fork" }, { id: second, via: "launch", started: FORK }])), second);
  // Forked, then cleared: a fresh conversation.
  assert.equal(forkParent(FORK, forkHome(FORK, [{ id: PARENT, via: "fork" }, { id: PARENT, via: "clear" }, { id: PARENT, via: "launch", started: FORK }])), undefined);
  assert.equal(forkParent(FORK, forkHome(FORK, [{ id: PARENT, via: "clear" }])), undefined);
  assert.equal(forkParent(FORK, forkHome(FORK, [{ id: PARENT, via: "launch", started: FORK }])), undefined);
  // No transcript, or not a session id: nothing.
  assert.equal(forkParent("11111111-2222-3333-4444-555555555555", forkHome(FORK, FORK_LINEAGE)), undefined);
  assert.equal(forkParent("../x", forkHome(FORK, FORK_LINEAGE)), undefined);
});

test("a fork after a cut turn, its message edited and resent, continues the parent's agy session told of the rewind; the record moves (2026-12-16)", async () => {
  const cwd = workdir();
  const file = path.join(root, `log-${++counter}.log`);
  const logger = new Logger(file, 1e6, 1, false);
  const { adapter, store, pool } = rig({ settleMs: 400 }, undefined, { claudeHome: forkHome(FORK, FORK_LINEAGE), log: logger });
  try {
    const opened = await serve(adapter, request(cwd, [user("hello")]), { who: { session: PARENT } });
    const one = info(opened.text);
    const history = [user("hello"), assistant(answer(opened.text))];
    // The person stops the parent's turn while agy works, edits the message and resends it: the app goes on
    // under a new session id, with the history up to the edited message.
    const cut = await serve(adapter, request(cwd, [...history, user("slow")], { stream: true }), { abortAfterMs: 300, who: { session: PARENT } });
    assert.equal(cut.outcome.status, 0);
    const forked = await serve(adapter, request(cwd, [...history, user("faster please")]), { who: { session: FORK } });
    assert.equal(forked.status, 200, forked.text);
    const two = info(forked.text);
    assert.deepEqual([two.sessionId, two.replay], [one.sessionId, false], "the parent's agy session, no replay");
    assert.equal(agyLog().filter((e) => e.method === "session/new").length, 1, "no fresh agy session");
    const told = agyLog().filter((e) => e.prompt !== undefined).at(-1)!.prompt!;
    assert.match(told, /^The person went back to an earlier point in this conversation, right after your reply that begins [^\n]*Everything after that point is withdrawn[\s\S]*\n\nThe person's message now:\nfaster please$/);
    assert.doesNotMatch(told, /Earlier in this conversation|User: slow/, "not the whole history, nor the withdrawn message");
    assert.match(forked.outcome.note!, /previous turn not recorded as finished, the person went back to turn 2 of 2; told what changed/);
    assert.equal(binding(store, `main\0${PARENT}`), undefined, "moved, not copied");
    assert.equal(binding(store, `main\0${FORK}`)?.agySessionId, one.sessionId);
    assert.match(await logged(file, logger), new RegExp(`Claude Code session ${FORK} forked from ${PARENT}; continuing ${PARENT}'s agy session ${one.sessionId}`));
  } finally {
    await pool.close();
  }
});

test("a fork that edits an earlier message of a finished conversation continues the parent's agy session, told what was withdrawn", async () => {
  const cwd = workdir();
  const { adapter, store, pool } = rig({}, undefined, { claudeHome: forkHome(FORK, FORK_LINEAGE) });
  try {
    const opened = await serve(adapter, request(cwd, [user("hello")]), { who: { session: PARENT } });
    const one = info(opened.text);
    const history = [user("hello"), assistant(answer(opened.text))];
    const next = await serve(adapter, request(cwd, [...history, user("again")]), { who: { session: PARENT } });
    assert.equal(info(next.text).sessionId, one.sessionId);
    // "again" edited into "instead" and resent: a new session id, the history up to it.
    const forked = await serve(adapter, request(cwd, [...history, user("instead")]), { who: { session: FORK } });
    assert.equal(forked.status, 200, forked.text);
    const two = info(forked.text);
    assert.deepEqual([two.sessionId, two.replay, two.pid], [one.sessionId, false, one.pid], "the same agy session, in the same warm process the parent had");
    const told = agyLog().filter((e) => e.prompt !== undefined).at(-1)!.prompt!;
    assert.match(told, /^The person went back to an earlier point in this conversation, right after your reply that begins [^\n]*Everything after that point is withdrawn[\s\S]*\n\nThe person's message now:\ninstead$/);
    assert.match(forked.outcome.note!, /the person went back to turn 2 of 2; told what changed/);
    assert.equal(binding(store, `main\0${PARENT}`), undefined);
    // The fork goes on in that session as any conversation does.
    const after = await serve(adapter, request(cwd, [...history, user("instead"), assistant(answer(forked.text)), user("more")]), { who: { session: FORK } });
    assert.deepEqual([info(after.text).sessionId, info(after.text).replay], [one.sessionId, false]);
    assert.equal(agyLog().filter((e) => e.prompt !== undefined).at(-1)!.prompt, "more");
  } finally {
    await pool.close();
  }
});

test("a fork whose edited message begins with the stopped message's words is told the rewind and the whole edited message, never Claude Code's \"send now\" (2026-12-16)", async () => {
  const cwd = workdir();
  const { adapter, store, pool } = rig({ settleMs: 400 }, undefined, { claudeHome: forkHome(FORK, FORK_LINEAGE) });
  try {
    const opened = await serve(adapter, request(cwd, [user("hello")]), { who: { session: PARENT } });
    const one = info(opened.text);
    const history = [user("hello"), assistant(answer(opened.text))];
    // The person stops "slow" while agy works on it: the parent's record is marked cut and interrupted.
    await serve(adapter, request(cwd, [...history, user("slow")], { stream: true }), { abortAfterMs: 300, who: { session: PARENT } });
    const cut = binding(store, `main\0${PARENT}`)!;
    assert.ok(cut.cut && cut.interrupted && cut.historyDigest === null, "the cut turn left its marks on the parent's record");
    // The edit keeps the stopped words and adds to them: what "send now" would read as an appended "and steady".
    const forked = await serve(adapter, request(cwd, [...history, user("slow and steady")]), { who: { session: FORK } });
    assert.equal(forked.status, 200, forked.text);
    const two = info(forked.text);
    assert.deepEqual([two.sessionId, two.replay], [one.sessionId, false], "the parent's agy session, no replay");
    const told = prompts().at(-1)!.prompt!;
    assert.match(told, /^The person went back to an earlier point in this conversation, right after your reply that begins [^\n]*\. Everything after that point is withdrawn: disregard those messages and replies\. Files on disk are as they are now; work done after that point was not necessarily undone, so check before relying on it\. Your last turn was stopped or cut off before it finished and is withdrawn too, with the message it answered\. What it already did stays as it is \(files it changed, commands it ran\): check what it did before repeating or relying on it\.\n\nThe person's message now:\nslow and steady$/);
    assert.doesNotMatch(told, /I sent this while you were working|interrupted your previous turn|stopped your previous turn/, "not the send-now or after-stop framing");
    assert.doesNotMatch(forked.outcome.note!, /send now|resuming the interrupted turn|after the person stopped/);
    assert.match(forked.outcome.note!, /the person went back to turn 2 of 2; told what changed/);
    assert.equal(binding(store, `main\0${FORK}`)?.cut, undefined);
  } finally {
    await pool.close();
  }
});

/** A Claude Code notification of a finished background agent, as Claude Code sends it (no key in it: the router derives that). */
const taskNotice = (id: string, summary: string): string => `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n<summary>${summary}</summary>\n</task-notification>`;
/** The keys the router gives the notifications of `messages` when it tells them (a user message after the notifications' own, as a fork's edited one is). */
const noteKeysOf = (messages: unknown[]): string[] => notificationsBeside([...messages, user("x")])?.ids ?? [];

test("a fork after a full compaction, its summary and the edited stopped message in one user row, is told the stopped turn is withdrawn, not that nothing was (2026-12-16)", async () => {
  const cwd = workdir();
  const { adapter, store, pool } = rig({ settleMs: 400 }, undefined, { claudeHome: forkHome(FORK, FORK_LINEAGE) });
  try {
    const opened = await serve(adapter, request(cwd, [user("hello")]), { who: { session: PARENT } });
    const one = info(opened.text);
    const history = [user("hello"), assistant(answer(opened.text))];
    await serve(adapter, request(cwd, [...history, user("slow")], { stream: true }), { abortAfterMs: 300, who: { session: PARENT } });
    assert.ok(binding(store, `main\0${PARENT}`)?.interrupted, "the parent's turn was stopped");
    const summary = "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary: we said hello and Claude fixed the header.";
    const forked = await serve(adapter, request(cwd, [{ role: "user", content: [{ type: "text", text: summary }, { type: "text", text: "slow and steady" }] }]), { who: { session: FORK } });
    assert.equal(forked.status, 200, forked.text);
    assert.equal(info(forked.text).sessionId, one.sessionId, "the parent's agy session");
    assert.match(forked.outcome.note!, /previous turn not recorded as finished, compacted \(summary told\)/);
    const told = prompts().at(-1)!.prompt!;
    assert.match(told, /^The conversation was summarized \(compacted\) on the person's side\. Nothing else was withdrawn, but your last turn was stopped or cut off before it finished and is withdrawn, with the message it answered\. What it already did stays as it is \(files it changed, commands it ran\): check what it did before repeating or relying on it\. Its summary, which may repeat what you already know/);
    assert.doesNotMatch(told, /nothing was withdrawn\./);
    assert.ok(told.endsWith("\n\nThe person's message now:\nslow and steady"));
  } finally {
    await pool.close();
  }
});

test("a fork's stopped-turn warning stays on its record until agy took the prompt that carried it in: a turn cut before then is told it again (2026-12-16)", async () => {
  const cwd = workdir();
  const { adapter, store, pool } = rig({ settleMs: 400 }, undefined, { claudeHome: forkHome(FORK, FORK_LINEAGE) });
  const CUT = /Your last turn was stopped or cut off before it finished and is withdrawn too/;
  try {
    const opened = await serve(adapter, request(cwd, [user("hello")]), { who: { session: PARENT } });
    const one = info(opened.text);
    const history = [user("hello"), assistant(answer(opened.text))];
    await serve(adapter, request(cwd, [...history, user("slow")], { stream: true }), { abortAfterMs: 300, who: { session: PARENT } });
    // The fork's first turn is cut before agy said anything of its prompt ("silent": it may never have taken it in).
    const lost = await serve(adapter, request(cwd, [...history, user("silent")], { stream: true }), { abortAfterMs: 300, who: { session: FORK } });
    assert.equal(lost.outcome.status, 0);
    assert.match(prompts().at(-1)!.prompt!, CUT, "the first prompt carried the warning");
    const claimed = binding(store, `main\0${FORK}`)!;
    assert.deepEqual([claimed.historyDigest, claimed.cutBefore], [null, true], "claimed, and the warning not yet agy's");
    // The retry (the person sends the edit again) is told it again, and once agy has the prompt it is gone.
    const retry = await serve(adapter, request(cwd, [...history, user("faster please")]), { who: { session: FORK } });
    assert.equal(retry.status, 200, retry.text);
    assert.equal(info(retry.text).sessionId, one.sessionId);
    assert.match(prompts().at(-1)!.prompt!, CUT, "the retry carries it too");
    assert.equal(binding(store, `main\0${FORK}`)?.cutBefore, undefined, "gone once agy took the prompt in");
    // A later rewind in the fork is told as any other: no stopped turn.
    const later = await serve(adapter, request(cwd, [...history, user("something else")]), { who: { session: FORK } });
    assert.equal(later.status, 200, later.text);
    assert.doesNotMatch(prompts().at(-1)!.prompt!, /stopped or cut off/);
  } finally {
    await pool.close();
  }
});

test("forkedRecord keeps only the pending items whose card or message the fork's history holds", () => {
  const heldKey = noteKeysOf([{ role: "assistant", content: "ok" }, { role: "system", content: [{ type: "text", text: taskNotice("task-held", "Agent finished") }] }])[0]!;
  const goneKey = noteKeysOf([{ role: "assistant", content: "ok" }, { role: "system", content: [{ type: "text", text: taskNotice("task-gone", "Agent gone") }] }])[0]!;
  const record: Binding = {
    agySessionId: "s", cwd: "/w", model: "m", historyDigest: null, interrupted: "x", cut: { history: "h", blocks: ["t:1:a"] }, lastUsed: 1,
    steerPending: [
      { id: "1", text: "also add tests", images: [] },
      { id: "2", text: "keep the old API", images: [] },
      { id: "3", text: "", images: [], cards: ["toolu_agys_gone"], notes: ["n"] },
      { id: "4", text: "from a held card", images: [], cards: ["toolu_agys_held"] },
      { id: "5", text: "Agent finished", images: [], notes: [heldKey] },
      { id: "6", text: "Agent gone", images: [], notes: [goneKey] },
    ],
    relayOpen: [{ id: "toolu_agyr_held", told: "HELD RESULT" }, { id: "toolu_agyr_gone", told: "GONE RESULT" }],
    question: "toolu_agyq_gone",
    planWrite: { id: "toolu_agyp_gone", file: "/p" },
  };
  const messages = [
    user("please keep   the old API"),
    { role: "assistant", content: [{ type: "tool_use", id: "toolu_agys_held", name: "x", input: {} }, { type: "tool_use", id: "toolu_agyr_held", name: "y", input: {} }, { type: "text", text: "done" }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_agys_held", content: "ok" }] },
    { role: "system", content: [{ type: "text", text: taskNotice("task-held", "Agent finished") }] },
    user("also add tests"),
  ];
  assert.match(heldKey, /^task-held:[0-9a-f]{24}$/, "the key is generated: the notification's own text never holds it");
  const kept = forkedRecord(record, messages);
  assert.deepEqual(kept.steerPending?.map((one) => one.id), ["2", "4", "5"], "the newest message's words, a card or a notification the history lacks, are dropped");
  assert.deepEqual(kept.relayOpen?.map((one) => one.id), ["toolu_agyr_held"]);
  assert.deepEqual([kept.question, kept.planWrite, kept.cut, kept.interrupted], [undefined, undefined, undefined, undefined]);
  assert.equal(kept.historyDigest, null);
});

test("forkedRecord reads a steer's words only in the person's own earlier words: an assistant reply or a tool's result that happens to contain them does not keep a withdrawn steer (2026-12-16)", () => {
  const tail = "This is how Claude Code surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a separate conversation turn. Address the message above as you continue this turn.";
  const record: Binding = {
    agySessionId: "s", cwd: "/w", model: "m", historyDigest: null, lastUsed: 1,
    steerPending: [
      { id: "reply", text: "drop the table", images: [] },
      { id: "result", text: "rm -rf build", images: [] },
      { id: "reminder", text: "run the linter", images: [] },
      { id: "own", text: "use tabs", images: [] },
      { id: "note", text: "add logging", images: [] },
    ],
  };
  const messages = [
    user("please   use tabs <system-reminder>run the linter</system-reminder>"),
    { role: "assistant", content: [{ type: "text", text: "I will drop the table, run the linter and add logging." }, { type: "tool_use", id: "toolu_a", name: "Bash", input: {} }] },
    { role: "user", content: [
      { type: "tool_result", tool_use_id: "toolu_a", content: [{ type: "text", text: "$ rm -rf build\nuse tabs everywhere" }] },
      { type: "text", text: `<system-reminder>\nThe user sent a new message while you were working:\nadd logging\n\n${tail}\n</system-reminder>` },
    ] },
    assistant("done"),
    user("edited"),
  ];
  const kept = forkedRecord(record, messages);
  assert.deepEqual(kept.steerPending?.map((one) => one.id), ["own", "note"], "the person's message and the words Claude Code's note carried stay; what only a reply, a tool result or a reminder holds goes");
});

test("a rewind is told a turn of the person's was cut only when one was: not after an interrupted in-session compaction, in a fork or in the same session (2026-12-16)", async () => {
  const cwd = workdir();
  const { adapter, store, pool } = rig({ settleMs: 400 }, undefined, { claudeHome: forkHome(FORK, FORK_LINEAGE) });
  const told = (): string => agyLog().filter((e) => e.prompt !== undefined).at(-1)!.prompt!;
  const CUT = /stopped or cut off before it finished/;
  try {
    const opened = await serve(adapter, request(cwd, [user("hello")]), { who: { session: PARENT } });
    const one = info(opened.text);
    const history = [user("hello"), assistant(answer(opened.text))];
    const next = await serve(adapter, request(cwd, [...history, user("again")]), { who: { session: PARENT } });
    assert.equal(info(next.text).sessionId, one.sessionId);
    // What an in-session compaction whose summary never reached Claude Code leaves (`forgetCompaction`): the digest cleared, no cut or interrupted mark.
    assert.ok(store.update(conversationKey("agy", `main\0${PARENT}`), one.sessionId, { historyDigest: null }));
    const forked = await serve(adapter, request(cwd, [...history, user("instead")]), { who: { session: FORK } });
    assert.equal(forked.status, 200, forked.text);
    assert.equal(info(forked.text).sessionId, one.sessionId);
    assert.match(told(), /Everything after that point is withdrawn/);
    assert.doesNotMatch(told(), CUT, "a fork after an interrupted compaction");
    assert.equal(binding(store, `main\0${FORK}`)?.cutBefore, undefined);
    // The same again in the session itself (no fork).
    assert.ok(store.update(conversationKey("agy", `main\0${FORK}`), one.sessionId, { historyDigest: null }));
    const back = await serve(adapter, request(cwd, [...history, user("or this")]), { who: { session: FORK } });
    assert.equal(back.status, 200, back.text);
    assert.match(told(), /Everything after that point is withdrawn/);
    assert.doesNotMatch(told(), CUT, "a rewind in the session after an interrupted compaction");
    // A turn the person stopped, then a rewind in the same session: that turn is named (the record's own interrupted mark).
    await serve(adapter, request(cwd, [...history, user("or this"), assistant(answer(back.text)), user("slow")], { stream: true }), { abortAfterMs: 300, who: { session: FORK } });
    assert.ok(binding(store, `main\0${FORK}`)?.interrupted, "the cut turn left its mark");
    const again = await serve(adapter, request(cwd, [...history, user("faster")]), { who: { session: FORK } });
    assert.equal(again.status, 200, again.text);
    assert.match(told(), CUT, "a rewind after a turn the person stopped");
  } finally {
    await pool.close();
  }
});

test("a fork is not told what its parent's later turns left pending: an unreceived steer, a stored relay result and an open question that its history does not hold", async () => {
  const cwd = workdir();
  const { adapter, store, pool } = rig({}, undefined, { claudeHome: forkHome(FORK, FORK_LINEAGE) });
  try {
    const opened = await serve(adapter, request(cwd, [user("hello keep the old API")]), { who: { session: PARENT } });
    const one = info(opened.text);
    const history = [user("hello keep the old API"), assistant(answer(opened.text))];
    const parentKey = conversationKey("agy", `main\0${PARENT}`);
    // What a later, cut turn of the parent left on its record.
    assert.ok(store.update(parentKey, one.sessionId, {
      steerPending: [{ id: "a", text: "SECRET-STEER-FROM-THE-WITHDRAWN-TURN", images: [] }, { id: "b", text: "keep the old API", images: [] }],
      relayOpen: [{ id: "toolu_agyr_withdrawn", real: "mcp__browser__x", told: "RELAY-RESULT-FROM-THE-WITHDRAWN-TURN" }],
      question: "toolu_agyq_withdrawn",
    }));
    const forked = await serve(adapter, request(cwd, [...history, user("something else")]), { who: { session: FORK } });
    assert.equal(forked.status, 200, forked.text);
    assert.equal(info(forked.text).sessionId, one.sessionId);
    const told = prompts().at(-1)!.prompt!;
    assert.doesNotMatch(told, /SECRET-STEER-FROM-THE-WITHDRAWN-TURN|RELAY-RESULT-FROM-THE-WITHDRAWN-TURN/, "nothing the edit withdrew is delivered");
    assert.ok(told.includes(`${STEER_UNTOLD}keep the old API`), "a steer the history holds still is");
    assert.ok(told.endsWith("\n\nsomething else"), "then the person's message");
    const mine = binding(store, `main\0${FORK}`)!;
    assert.equal(mine.question, undefined);
    assert.equal(mine.relayOpen, undefined);
  } finally {
    await pool.close();
  }
});

test("a fork keeps a background notification its parent never gave agy when the fork's history holds it, and drops one it does not: the keys are derived from the notifications, not looked for in their text (2026-12-16)", async () => {
  const cwd = workdir();
  const { adapter, store, pool } = rig({}, undefined, { claudeHome: forkHome(FORK, FORK_LINEAGE) });
  try {
    const opened = await serve(adapter, request(cwd, [user("hello")]), { who: { session: PARENT } });
    const one = info(opened.text);
    const notice = { role: "system", content: [{ type: "text", text: taskNotice("task-kept", "Kept agent") }] };
    const history = [user("hello"), assistant(answer(opened.text)), notice, assistant("noted")];
    const kept = noteKeysOf([{ role: "assistant", content: "ok" }, notice])[0]!;
    const withdrawn = noteKeysOf([{ role: "assistant", content: "ok" }, { role: "system", content: [{ type: "text", text: taskNotice("task-withdrawn", "Withdrawn agent") }] }])[0]!;
    assert.ok(store.update(conversationKey("agy", `main\0${PARENT}`), one.sessionId, {
      steerPending: [
        { id: "k", text: "NOTE-THE-FORK-HOLDS", images: [], notes: [kept] },
        { id: "w", text: "NOTE-THE-EDIT-WITHDREW", images: [], notes: [withdrawn] },
      ],
    }));
    const forked = await serve(adapter, request(cwd, [...history, user("edited")]), { who: { session: FORK } });
    assert.equal(forked.status, 200, forked.text);
    assert.equal(info(forked.text).sessionId, one.sessionId);
    const told = prompts().at(-1)!.prompt!;
    assert.match(told, /NOTE-THE-FORK-HOLDS/, "a notification the fork's history holds still reaches agy");
    assert.doesNotMatch(told, /NOTE-THE-EDIT-WITHDREW/, "one the history lacks does not");
  } finally {
    await pool.close();
  }
});

test("a fork continues its parent's warm process: a dev server the parent left running is not killed by the fork (2026-12-16)", async () => {
  const cwd = workdir();
  const { adapter, store, pool } = rig({ idleMs: 200, backgroundMs: 5_000 }, undefined, { claudeHome: forkHome(FORK, FORK_LINEAGE) });
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  try {
    const opened = await serve(adapter, request(cwd, [user("dev server")]), { who: { session: PARENT } });
    const pid = prompts().at(-1)!.pid;
    const agySession = binding(store, `main\0${PARENT}`)!.agySessionId;
    assert.ok(alive(pid));
    const history = [user("dev server"), assistant(answer(opened.text))];
    const forked = await serve(adapter, request(cwd, [...history, user("edited")]), { who: { session: FORK } });
    assert.equal(forked.status, 200, forked.text);
    assert.equal(prompts().at(-1)!.pid, pid, "the same process, not a reopened one");
    assert.equal(binding(store, `main\0${FORK}`)!.agySessionId, agySession);
    assert.equal(agyLog().filter((e) => e.method === "session/new" || e.method === "session/load" || e.method === "session/resume").length, 1, "agy's session was opened once");
    assert.match(forked.outcome.note!, /continuing warm session/);
    assert.equal(binding(store, `main\0${PARENT}`), undefined);
    // Past the idle window the process is still the background command's, kept for the fork now.
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(alive(pid), true, "kept for the dev server it holds, under the fork's key");
    assert.equal(pool.idleCount(), 1);
  } finally {
    await pool.close();
  }
});

test("a fork keeps its parent's running workers: their report comes to the fork, which can stop them, and its worker tools start new ones under it (2026-12-16)", async () => {
  const cwd = workdir();
  const bridge = new WorkerBridge({ noModGraceMs: 2_000, claimTimeoutMs: 2_000 });
  const { adapter, pool } = rig({ delegateWaitMs: 50 }, undefined, { claudeHome: forkHome(FORK, FORK_LINEAGE), workers: bridge });
  // The parent's mod claims what agy delegates and keeps the worker running.
  const claimed: string[] = [];
  const mod = setInterval(() => {
    for (const job of bridge.poll(PARENT).jobs) if (!claimed.includes(job.jobId) && bridge.claim(job.jobId, PARENT, { agentId: `ag_${job.jobId.slice(-4)}` }) === "claimed") claimed.push(job.jobId);
  }, 15);
  try {
    const opened = await serve(adapter, request(cwd, [user("delegate worker")]), { who: { session: PARENT } });
    const pid = prompts().at(-1)!.pid;
    assert.equal(opened.status, 200, opened.text);
    assert.equal(claimed.length, 1, "agy delegated one worker, which the parent's mod runs");
    const [job] = claimed as [string];
    assert.equal(bridge.hasInflight(PARENT), true);
    const history = [user("delegate worker"), assistant(answer(opened.text))];
    const forked = await serve(adapter, request(cwd, [...history, user("edited")]), { who: { session: FORK } });
    assert.equal(forked.status, 200, forked.text);
    assert.equal(prompts().at(-1)!.pid, pid, "the process whose worker tools the worker was started through");
    // Still running, now the fork's: it can wait for it and stop it, and the parent's mod hears of the stop.
    assert.equal(bridge.hasInflight(FORK), true);
    assert.equal(bridge.stop(FORK, job).kind, "stopped");
    assert.ok(bridge.poll(PARENT).cancelled.includes(job), "the mod that runs the worker is told to end it");
    assert.equal(bridge.hasInflight(FORK), false);
  } finally {
    clearInterval(mod);
    await pool.close();
    bridge.close();
  }
});

test("WorkerBridge.follow: a running worker's report goes to the fork, queued jobs and unseen reports move to it, and the worker tools of the process start new workers under it", async () => {
  const bridge = new WorkerBridge({ noModGraceMs: 2_000, claimTimeoutMs: 2_000 });
  const life = new AbortController();
  const mcp = await openWorkerMcp({ bridge, session: PARENT, cwd: "/work", delegateWaitMs: 50 });
  try {
    bridge.poll(PARENT);
    const running = bridge.start(PARENT, { description: "Running", task: "r" }, life.signal);
    assert.equal(bridge.claim(running.jobId, PARENT, { agentId: "ag-run" }), "claimed");
    const queued = bridge.start(PARENT, { description: "Queued", task: "q" }, life.signal);
    // A worker that finished before the fork, whose report agy was not given.
    const done = bridge.start(PARENT, { description: "Done", task: "d" }, life.signal);
    bridge.claim(done.jobId, PARENT, { agentId: "ag-done" });
    bridge.complete(done.jobId, PARENT, { ok: true, status: "completed", text: "DONE-REPORT", agentId: "ag-done" });
    assert.match(bridge.dueForSteer(PARENT)?.text ?? "", /DONE-REPORT/);

    bridge.follow(PARENT, FORK);
    mcp.retarget(FORK);
    assert.equal(bridge.dueForSteer(PARENT), undefined, "nothing is left for the parent");
    assert.match(bridge.dueForSteer(FORK)?.text ?? "", /DONE-REPORT/);
    assert.deepEqual(bridge.poll(FORK).jobs.map((job) => job.jobId), [queued.jobId], "a job no mod claimed is the fork's mod's now");
    assert.deepEqual(bridge.poll(PARENT).jobs, []);
    assert.equal(bridge.hasInflight(FORK), true);

    // The running worker still reports through the mod that runs it, under the parent's session; agy hears it as the fork's.
    assert.equal(bridge.complete(running.jobId, PARENT, { ok: true, status: "completed", text: "RUNNING-REPORT", agentId: "ag-run" }), true);
    assert.equal((await running.promise).text, "RUNNING-REPORT");
    assert.match(bridge.dueForSteer(FORK)?.text ?? "", /RUNNING-REPORT/);
    assert.equal(bridge.dueForSteer(PARENT), undefined);
    // A later report of that agent too.
    assert.equal(bridge.complete(running.jobId, PARENT, { ok: true, status: "completed", text: "LATER-REPORT", agentId: "ag-run" }, { followUp: 1 }), true);
    assert.match(bridge.dueForSteer(FORK, new Set([running.jobId, done.jobId]))?.text ?? "", /LATER-REPORT/);

    // The process's worker tools, retargeted, start workers under the fork.
    const call = await fetch(mcp.config.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "delegate_worker", arguments: { description: "New", task: "n" } } }) });
    assert.match(JSON.stringify(await call.json()), /status: running/);
    assert.ok(bridge.poll(FORK).jobs.some((job) => job.description === "New"));
    assert.equal(bridge.poll(PARENT).jobs.length, 0);
    // The fork's session ending ends the workers it answers for, and the mod that runs one is told.
    const stillRunning = bridge.start(PARENT, { description: "Another", task: "a" }, life.signal);
    assert.equal(bridge.claim(stillRunning.jobId, PARENT), "claimed");
    bridge.follow(PARENT, FORK);
    assert.ok(bridge.endSession(FORK) >= 1);
    assert.equal((await stillRunning.promise).status, "cancelled");
    assert.ok(bridge.poll(PARENT).cancelled.includes(stillRunning.jobId));
  } finally {
    mcp.close();
    bridge.close();
  }
});

const done = (text: string, agentId?: string) => ({ ok: true, status: "completed" as const, text, ...(agentId ? { agentId } : {}) });

test("WorkerBridge.follow moves jobs by id, not the session: the parent, reopened on an agy session of its own, keeps the worker it starts afterwards (2026-12-16)", async () => {
  const bridge = new WorkerBridge({ noModGraceMs: 2_000, claimTimeoutMs: 2_000 });
  try {
    bridge.poll(PARENT);
    const before = bridge.start(PARENT, { description: "Before", task: "b" }, bridge.sessionSignal(PARENT));
    assert.equal(bridge.claim(before.jobId, PARENT, { agentId: "ag-before" }), "claimed");
    bridge.follow(PARENT, FORK);
    // The person goes back to the parent; its fresh agy session delegates a worker.
    const after = bridge.start(PARENT, { description: "After", task: "a" }, bridge.sessionSignal(PARENT));
    assert.equal(bridge.claim(after.jobId, PARENT, { agentId: "ag-after" }), "claimed");
    assert.deepEqual([bridge.hasInflight(PARENT), bridge.hasInflight(FORK)], [true, true]);
    assert.equal(bridge.stop(PARENT, before.jobId).kind, "missing", "the parent's agy never asks for the fork's worker");
    assert.equal(bridge.stop(FORK, after.jobId).kind, "missing", "nor the fork's for the parent's");
    assert.deepEqual((await bridge.waitFor(FORK, [before.jobId, after.jobId], 0)).map((one) => one.kind), ["running", "missing"]);
    assert.equal(bridge.complete(after.jobId, PARENT, done("AFTER-REPORT", "ag-after")), true);
    assert.equal(bridge.complete(before.jobId, PARENT, done("BEFORE-REPORT", "ag-before")), true);
    assert.match(bridge.dueForSteer(PARENT)?.text ?? "", /AFTER-REPORT/);
    assert.doesNotMatch(bridge.dueForSteer(PARENT)?.text ?? "", /BEFORE-REPORT/);
    assert.match(bridge.dueForSteer(FORK)?.text ?? "", /BEFORE-REPORT/);
    assert.doesNotMatch(bridge.dueForSteer(FORK)?.text ?? "", /AFTER-REPORT/);
    // Their later reports follow each its own job.
    assert.equal(bridge.complete(after.jobId, PARENT, done("AFTER-LATER", "ag-after"), { followUp: 1 }), true);
    assert.equal(bridge.complete(before.jobId, PARENT, done("BEFORE-LATER", "ag-before"), { followUp: 1 }), true);
    assert.match(bridge.dueForSteer(PARENT, new Set([after.jobId]))?.text ?? "", /AFTER-LATER/);
    assert.doesNotMatch(bridge.dueForSteer(PARENT, new Set([after.jobId]))?.text ?? "", /BEFORE-LATER/);
    assert.match(bridge.dueForSteer(FORK, new Set([before.jobId]))?.text ?? "", /BEFORE-LATER/);
  } finally {
    bridge.close();
  }
});

test("WorkerBridge.follow: ending the parent does not cancel the jobs the fork took over, ending the fork does, and the mod that runs one is told (2026-12-16)", async () => {
  const bridge = new WorkerBridge({ noModGraceMs: 2_000, claimTimeoutMs: 2_000 });
  try {
    bridge.poll(PARENT);
    const queued = bridge.start(PARENT, { description: "Queued", task: "q" }, bridge.sessionSignal(PARENT));
    const running = bridge.start(PARENT, { description: "Running", task: "r" }, bridge.sessionSignal(PARENT));
    assert.equal(bridge.claim(running.jobId, PARENT), "claimed");
    bridge.follow(PARENT, FORK);
    assert.equal(bridge.endSession(PARENT), 0, "nothing the parent still answers for");
    assert.deepEqual(bridge.poll(FORK).jobs.map((job) => job.jobId), [queued.jobId], "the queued job is alive and the fork's mod offers it");
    assert.deepEqual([bridge.hasInflight(FORK), bridge.hasInflight(PARENT)], [true, false]);
    assert.equal(bridge.claim(queued.jobId, FORK), "claimed");
    assert.equal(bridge.endSession(FORK), 2);
    assert.equal((await queued.promise).status, "cancelled");
    assert.equal((await running.promise).status, "cancelled");
    assert.ok(bridge.poll(FORK).cancelled.includes(queued.jobId), "the mod that holds the queued job is told");
    assert.ok(bridge.poll(PARENT).cancelled.includes(running.jobId), "the mod that runs the running one is told");
  } finally {
    bridge.close();
  }
});

test("WorkerBridge.follow: a report submitted under the parent but never given to agy is offered and steered to the fork again (2026-12-16)", () => {
  const bridge = new WorkerBridge({ noModGraceMs: 2_000, claimTimeoutMs: 2_000 });
  try {
    bridge.poll(PARENT);
    const job = bridge.start(PARENT, { description: "Report", task: "r" }, bridge.sessionSignal(PARENT));
    bridge.claim(job.jobId, PARENT, { agentId: "ag-r" });
    bridge.complete(job.jobId, PARENT, done("KEPT-REPORT", "ag-r"));
    assert.match(bridge.poll(PARENT).deliver?.text ?? "", /KEPT-REPORT/);
    // The engine held the notification, then a request carried it to a model: no longer the mod's to offer under the parent.
    assert.equal(bridge.queued(PARENT, [job.jobId]), 1);
    assert.equal(bridge.submitted(PARENT, [job.jobId]), 1);
    assert.equal(bridge.poll(PARENT).deliver, undefined);
    assert.equal(bridge.dueForSteer(PARENT), undefined);
    bridge.follow(PARENT, FORK);
    assert.match(bridge.poll(FORK).deliver?.text ?? "", /KEPT-REPORT/, "offered to the fork's mod");
    assert.match(bridge.dueForSteer(FORK)?.text ?? "", /KEPT-REPORT/, "and steered into the fork's running turn");
    // What the parent's mod held or submitted for it no longer names anything.
    assert.equal(bridge.queued(PARENT, [job.jobId]), 0);
    assert.equal(bridge.submitted(PARENT, [job.jobId]), 0);
  } finally {
    bridge.close();
  }
});

test("WorkerBridge.follow: a worker that ends after the handoff leaves its later reports to the fork, and the fork's end drops them and refuses the rest (2026-12-16)", async () => {
  const bridge = new WorkerBridge({ noModGraceMs: 2_000, claimTimeoutMs: 2_000 });
  try {
    bridge.poll(PARENT);
    const job = bridge.start(PARENT, { description: "Late", task: "l" }, bridge.sessionSignal(PARENT));
    bridge.claim(job.jobId, PARENT, { agentId: "ag-late" });
    bridge.follow(PARENT, FORK);
    assert.equal(bridge.complete(job.jobId, PARENT, done("FIRST", "ag-late")), true);
    assert.equal(bridge.complete(job.jobId, PARENT, done("SECOND", "ag-late"), { followUp: 1 }), true);
    const due = bridge.dueForSteer(FORK)?.text ?? "";
    assert.match(due, /FIRST/);
    assert.match(due, /SECOND/);
    assert.equal(bridge.dueForSteer(PARENT), undefined);
    assert.equal(bridge.endSession(FORK), 0);
    assert.equal(bridge.dueForSteer(FORK), undefined, "the fork's pending reports are gone with it");
    assert.equal(bridge.complete(job.jobId, PARENT, done("THIRD", "ag-late"), { followUp: 2 }), false, "a later report queued for the ended fork is refused");
    assert.equal(bridge.dueForSteer(FORK), undefined);
    assert.equal(bridge.dueForSteer(PARENT), undefined);
  } finally {
    bridge.close();
  }
});

test("WorkerBridge.follow: a Claude Code Agent the fork inherited is stopped by the capability of the mod that dispatches the stop, the parent's, not the fork's (2026-12-16)", () => {
  const bridge = new WorkerBridge({ noModGraceMs: 2_000, claimTimeoutMs: 2_000 });
  const caps = [MOD_CAP_STOP_AGENTS];
  const poll = (session: string, announce: boolean) => bridge.poll(session, [], new Map(), new Map(), undefined, announce ? caps : []);
  try {
    bridge.noteLaunch(PARENT, "toolu_agyw_aaaa", "wk_aaaaaaaaaaaaaaaa", "Inherited");
    bridge.noteLaunchAgent("toolu_agyw_aaaa", "aInherit0000001");
    poll(PARENT, true);
    poll(FORK, false);
    bridge.follow(PARENT, FORK);
    assert.equal(bridge.stop(PARENT, "wk_aaaaaaaaaaaaaaaa").kind, "missing", "no longer the parent's to ask");
    assert.deepEqual(bridge.stop(FORK, "wk_aaaaaaaaaaaaaaaa"), { kind: "requested", named: true }, "the parent's mod can end it, though the fork's cannot");
    assert.deepEqual(poll(PARENT, true).stopAgents, ["aInherit0000001"], "the mod that runs the agent is asked");
    assert.equal(poll(FORK, false).stopAgents, undefined);
    assert.equal(bridge.stopOutcome(PARENT, "aInherit0000001", true), "stopped");
    assert.equal(bridge.launchedWorker(FORK, { toolUseId: "toolu_agyw_aaaa", noteId: "n1" })?.stopped, true, "its reports are the fork's, and dropped");
    assert.deepEqual(bridge.launchedWorker(PARENT, { toolUseId: "toolu_agyw_aaaa", noteId: "n2" }), { jobId: "wk_aaaaaaaaaaaaaaaa", description: "Inherited", stopped: true, elsewhere: true }, "the launching session's notification of it is read too, as the fork's, and dropped as a stopped worker's");
    // The other way round: the fork's mod can, the parent's cannot: nothing is asked.
    bridge.noteLaunch(PARENT, "toolu_agyw_bbbb", "wk_bbbbbbbbbbbbbbbb", "Inherited too");
    bridge.noteLaunchAgent("toolu_agyw_bbbb", "aInherit0000002");
    bridge.follow(PARENT, FORK);
    poll(PARENT, false);
    poll(FORK, true);
    assert.deepEqual(bridge.stop(FORK, "wk_bbbbbbbbbbbbbbbb"), { kind: "unsupported" });
  } finally {
    bridge.close();
  }
});

test("WorkerBridge.follow: a Claude Code Agent the fork inherited reports in the launching session: its notification teaches the agent id, and its report is kept for the fork, once (2026-12-16)", () => {
  const bridge = new WorkerBridge({ noModGraceMs: 2_000, claimTimeoutMs: 2_000 });
  const poll = (session: string) => bridge.poll(session, [], new Map(), new Map(), undefined, [MOD_CAP_STOP_AGENTS]);
  const ids = { toolUseId: "toolu_agyw_cccc", taskId: "aMissing0000001" };
  try {
    // Claude Code's launch result never named the agent (a compaction took it), then a fork took the agy session over.
    bridge.noteLaunch(PARENT, "toolu_agyw_cccc", "wk_cccccccccccccccc", "Inherited report");
    bridge.follow(PARENT, FORK);
    poll(PARENT);
    // A waiting notice carries no report: nothing is kept, the agent id is still learned.
    assert.deepEqual(bridge.launchedWorker(PARENT, { ...ids, noteId: "n0" }), { jobId: "wk_cccccccccccccccc", description: "Inherited report", elsewhere: true });
    assert.equal(bridge.dueForSteer(FORK), undefined);
    // Its finished report arrives in the launching session, where its Claude Code ran the agent.
    const report = { status: "completed", text: "INHERITED-REPORT" };
    assert.equal(bridge.launchedWorker(PARENT, { ...ids, noteId: "n1", report })?.elsewhere, true);
    assert.match(bridge.dueForSteer(FORK)?.text ?? "", /^Worker 'Inherited report' finished \(completed\): INHERITED-REPORT$/);
    assert.equal(bridge.dueForSteer(PARENT), undefined, "not the launching session's agy's");
    // The same notification again (a retried request) is not kept twice.
    bridge.launchedWorker(PARENT, { ...ids, noteId: "n1", report });
    assert.deepEqual(bridge.dueForSteer(FORK)?.jobs, ["wk_cccccccccccccccc"]);
    // The agent id it supplied is what a stop now names.
    assert.deepEqual(bridge.stop(FORK, "wk_cccccccccccccccc"), { kind: "requested", named: true });
    assert.deepEqual(poll(PARENT).stopAgents, ["aMissing0000001"]);
    // The fork's own session reads its notification as before, and tells it.
    assert.equal(bridge.launchedWorker(FORK, { ...ids, noteId: "n2" })?.elsewhere, undefined);
    // Another session's notification is nobody's.
    assert.equal(bridge.launchedWorker(OLDER, { ...ids, noteId: "n3" }), undefined);
  } finally {
    bridge.close();
  }
});

test("a Claude Code Agent the fork inherited ends in the launching session: its notification there is kept for the fork's agy, and that session's agy is not run (2026-12-16)", async () => {
  const cwd = workdir();
  const bridge = new WorkerBridge({ noModGraceMs: 2_000, claimTimeoutMs: 2_000 });
  const { adapter, store, pool } = rig({}, undefined, { claudeHome: forkHome(FORK, FORK_LINEAGE), workers: bridge });
  try {
    const opened = await serve(adapter, request(cwd, [user("hello")]), { who: { session: PARENT } });
    const history = [user("hello"), assistant(answer(opened.text))];
    bridge.noteLaunch(PARENT, "toolu_agyw_aaaa", "wk_aaaaaaaaaaaaaaaa", "Inherited");
    const forked = await serve(adapter, request(cwd, [...history, user("edited")]), { who: { session: FORK } });
    assert.equal(forked.status, 200, forked.text);
    const before = prompts().length;
    const notice = "<task-notification>\n<task-id>aInherit0000001</task-id>\n<tool-use-id>toolu_agyw_aaaa</tool-use-id>\n<status>completed</status>\n<summary>Inherited done</summary>\n<result>INHERITED-REPORT</result>\n</task-notification>";
    const woke = await serve(adapter, request(cwd, [...history, { role: "system", content: [{ type: "text", text: notice }] }]), { who: { session: PARENT } });
    assert.equal(woke.status, 200, woke.text);
    assert.equal(prompts().length, before, "agy is not run for the launching session");
    assert.equal(binding(store, `main\0${PARENT}`), undefined, "and it holds no agy session of its own");
    assert.match(bridge.dueForSteer(FORK)?.text ?? "", /Worker 'Inherited' finished \(completed\): INHERITED-REPORT/);
    // The fork's mod is offered it as a notification turn, as any report agy has not been given.
    assert.match(bridge.poll(FORK).deliver?.text ?? "", /INHERITED-REPORT/);
    assert.equal(bridge.poll(PARENT).deliver, undefined);
  } finally {
    await pool.close();
    bridge.close();
  }
});

test("WorkerBridge.stop: a stop of an inherited Claude Code Agent is requested only while the launching session's mod polls; otherwise agy is told it could not be delivered, and nothing is left to lapse (2026-12-16)", async () => {
  const bridge = new WorkerBridge({ noModGraceMs: 2_000, claimTimeoutMs: 2_000, modAliveMs: 80 });
  const poll = (session: string) => bridge.poll(session, [], new Map(), new Map(), undefined, [MOD_CAP_STOP_AGENTS]);
  try {
    bridge.noteLaunch(PARENT, "toolu_agyw_aaaa", "wk_aaaaaaaaaaaaaaaa", "Inherited");
    bridge.noteLaunchAgent("toolu_agyw_aaaa", "aInherit0000001");
    poll(PARENT);
    bridge.follow(PARENT, FORK);
    poll(FORK);
    // The person went on in the fork: the launching session goes idle and polls no more.
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(bridge.modAlive(PARENT), false);
    const lost = bridge.stop(FORK, "wk_aaaaaaaaaaaaaaaa");
    assert.deepEqual(lost, { kind: "unreachable" });
    assert.match(formatStop("wk_aaaaaaaaaaaaaaaa", lost), /^wk_aaaaaaaaaaaaaaaa: not stopped, and the stop could not be delivered\..*still come to you\.$/);
    // Nothing was asked: when the launching session polls again it is not told to end the agent.
    assert.equal(poll(PARENT).stopAgents, undefined);
    // Polling again, the request goes to it and is honest as before.
    assert.deepEqual(bridge.stop(FORK, "wk_aaaaaaaaaaaaaaaa"), { kind: "requested", named: true });
    assert.deepEqual(poll(PARENT).stopAgents, ["aInherit0000001"]);
    // A worker the session launched itself, never handed over, is asked as before whatever its mod does.
    bridge.noteLaunch(FORK, "toolu_agyw_bbbb", "wk_bbbbbbbbbbbbbbbb", "Own");
    bridge.noteLaunchAgent("toolu_agyw_bbbb", "aOwn0000000001");
    await new Promise((r) => setTimeout(r, 120));
    poll(FORK);
    assert.deepEqual(bridge.stop(FORK, "wk_bbbbbbbbbbbbbbbb"), { kind: "requested", named: true });
  } finally {
    bridge.close();
  }
});

test("WorkerBridge.follow has no hop limit: forks of forks carry the jobs, reports and the end to the latest fork (2026-12-16)", async () => {
  const bridge = new WorkerBridge({ noModGraceMs: 2_000, claimTimeoutMs: 2_000 });
  const chain = [PARENT, FORK, OLDER, "87bd9c9b-ba2b-4557-ac39-98aa0a210d1a"];
  const last = chain.at(-1)!;
  try {
    bridge.poll(PARENT);
    const running = bridge.start(PARENT, { description: "Running", task: "r" }, bridge.sessionSignal(PARENT));
    bridge.claim(running.jobId, PARENT, { agentId: "ag-run" });
    const queued = bridge.start(PARENT, { description: "Queued", task: "q" }, bridge.sessionSignal(PARENT));
    for (let i = 1; i < chain.length; i++) bridge.follow(chain[i - 1]!, chain[i]!);
    assert.deepEqual(chain.map((session) => bridge.hasInflight(session)), [false, false, false, true]);
    assert.deepEqual(bridge.poll(last).jobs.map((job) => job.jobId), [queued.jobId]);
    assert.equal(bridge.complete(running.jobId, PARENT, done("CHAIN-REPORT", "ag-run")), true);
    assert.match(bridge.dueForSteer(last)?.text ?? "", /CHAIN-REPORT/);
    for (const session of chain.slice(0, -1)) assert.equal(bridge.dueForSteer(session), undefined);
    for (const session of chain.slice(0, -1)) assert.equal(bridge.endSession(session), 0);
    assert.equal(bridge.endSession(last), 1);
    assert.equal((await queued.promise).status, "cancelled");
  } finally {
    bridge.close();
  }
});

test("WorkerBridge.follow survives a router restart: the fork still owns what it took over (2026-12-16)", async () => {
  const file = path.join(root, `workers-${++counter}.json`);
  const first = new WorkerBridge({ file });
  first.poll(PARENT);
  const running = first.start(PARENT, { description: "Running", task: "r" }, first.sessionSignal(PARENT));
  first.claim(running.jobId, PARENT, { agentId: "ag-run" });
  first.follow(PARENT, FORK);
  first.close();
  const second = new WorkerBridge({ file });
  try {
    assert.deepEqual([second.hasInflight(FORK), second.hasInflight(PARENT)], [true, false]);
    assert.equal(second.complete(running.jobId, PARENT, done("RESTORED", "ag-run")), true);
    assert.match(second.dueForSteer(FORK)?.text ?? "", /RESTORED/);
    assert.equal(second.dueForSteer(PARENT), undefined);
  } finally {
    second.close();
  }
});

test("a session begun by a clear does not take over the session it came from: it starts fresh, the other keeps its record", async () => {
  const cwd = workdir();
  const { adapter, store, pool } = rig({}, undefined, { claudeHome: forkHome(FORK, [{ id: PARENT, via: "clear" }, { id: PARENT, via: "launch", started: FORK }]) });
  try {
    const opened = await serve(adapter, request(cwd, [user("hello")]), { who: { session: PARENT } });
    const one = info(opened.text);
    const fresh = await serve(adapter, request(cwd, [user("something new")]), { who: { session: FORK } });
    assert.equal(fresh.status, 200, fresh.text);
    assert.notEqual(info(fresh.text).sessionId, one.sessionId);
    assert.equal(info(fresh.text).opened, "new");
    assert.equal(binding(store, `main\0${PARENT}`)?.agySessionId, one.sessionId);
  } finally {
    await pool.close();
  }
});

test("a fork whose parent's turn still holds the conversation starts a fresh agy session and leaves the parent untouched", async () => {
  const cwd = workdir();
  const file = path.join(root, `log-${++counter}.log`);
  const logger = new Logger(file, 1e6, 1, false);
  const { adapter, store, pool } = rig({ settleMs: 200, sendNowMs: 100 }, undefined, { claudeHome: forkHome(FORK, FORK_LINEAGE), log: logger });
  try {
    const opened = await serve(adapter, request(cwd, [user("hello")]), { who: { session: PARENT } });
    const one = info(opened.text);
    const before = binding(store, `main\0${PARENT}`);
    // A turn of the parent holds its lock past the short wait.
    const held = await pool.lock(conversationKey("agy", `main\0${PARENT}`), new AbortController().signal, 0);
    try {
      const forked = await serve(adapter, request(cwd, [user("hello"), assistant(answer(opened.text)), user("edited")]), { who: { session: FORK } });
      assert.equal(forked.status, 200, forked.text);
      assert.notEqual(info(forked.text).sessionId, one.sessionId);
      assert.equal(info(forked.text).replay, true);
    } finally {
      held.release();
    }
    assert.deepEqual(binding(store, `main\0${PARENT}`), before, "the parent's record is untouched");
    assert.notEqual(binding(store, `main\0${FORK}`)?.agySessionId, one.sessionId);
    assert.match(await logged(file, logger), new RegExp(`Claude Code session ${FORK} forked from ${PARENT}, whose agy turn is still running; it starts a fresh agy session`));
  } finally {
    await pool.close();
  }
});

test("after an Esc only Claude Code's own stop note block is dropped: the same words inside the person's message reach agy as they typed them", async () => {
  const cwd = workdir();
  const { adapter, pool } = rig({ settleMs: 400 });
  try {
    const opened = await serve(adapter, request(cwd, [user("hello")]));
    const history = [user("hello"), assistant(answer(opened.text))];
    await serve(adapter, request(cwd, [...history, user("slow")], { stream: true }), { abortAfterMs: 300 });
    const words = "Why does the log say [Request interrupted by user] after I press Esc?";
    const next = await serve(adapter, request(cwd, [...history, user("slow"), assistant("working"), { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }, { type: "text", text: words }] }]));
    assert.equal(next.status, 200, next.text);
    assert.equal(info(next.text).replay, false);
    assert.equal(agyLog().filter((e) => e.prompt !== undefined).at(-1)!.prompt, `(The person stopped your previous turn before it finished. Check what already ran before repeating any step.)\n\n${words}`);
  } finally {
    await pool.close();
  }
});

test("a new message after a turn cut before agy took it in continues the session, told the message it may never have had (2026-12-11)", async () => {
  const cwd = workdir();
  const { adapter, pool } = rig({ settleMs: 400 });
  try {
    const opened = await serve(adapter, request(cwd, [user("hello")]));
    const history = [user("hello"), assistant(answer(opened.text))];
    await serve(adapter, request(cwd, [...history, user("silent")], { stream: true }), { abortAfterMs: 300 });
    const next = await serve(adapter, request(cwd, [...history, user("silent"), user("[Request interrupted by user]"), user("try again")]));
    assert.equal(next.status, 200, next.text);
    assert.deepEqual([info(next.text).replay, info(next.text).sessionId], [false, info(opened.text).sessionId]);
    // The task may never have reached agy: it is told, and Claude Code's stop note only in the router's words.
    const told = agyLog().filter((e) => e.prompt !== undefined).at(-1)!.prompt!;
    assert.match(told, /^Your previous turn was cut off before it was recorded as finished[^\n]*\nUser: silent\n\nUser: \(The person stopped the turn here\.\)\n\nThe person's message now:\ntry again$/);
    assert.doesNotMatch(told, /Request interrupted/);
  } finally {
    await pool.close();
  }
});

test("a turn cut before agy said anything of its prompt is not resumed as such: the resume note continues the session with the original task (2026-12-11)", async () => {
  const cwd = workdir();
  const { adapter, pool } = rig({ settleMs: 400 });
  const note = { role: "user", content: [{ type: "text", text: "<system-reminder>\nYour response above was cut off mid-stream. Resume directly from where it stops — no apology, no recap. If none of it survived, answer the request from the start.\n</system-reminder>" }] };
  try {
    const opened = await serve(adapter, request(cwd, [user("hello")]));
    const one = info(opened.text);
    const history = [user("hello"), assistant(answer(opened.text))];
    // The prompt went out, but agy sent nothing for it (no chunk, no tool call) before the cut: it may
    // never have taken the task in, so continuing its session would lose the task.
    const cut = await serve(adapter, request(cwd, [...history, user("silent")], { stream: true }), { abortAfterMs: 300 });
    assert.equal(cut.outcome.status, 0);
    const resumed = await serve(adapter, request(cwd, [...history, user("silent"), note]));
    assert.equal(resumed.status, 200, resumed.text);
    assert.deepEqual([info(resumed.text).replay, info(resumed.text).sessionId === one.sessionId], [false, true], "the same session, told what it may not have");
    assert.match(agyLog().filter((e) => e.prompt !== undefined).at(-1)!.prompt!, /\bsilent\b[\s\S]*Your response above was cut off mid-stream/, "the original task travels with the note");
    assert.doesNotMatch(resumed.outcome.note, /resuming the interrupted turn/);
  } finally {
    await pool.close();
  }
});

test("a turn that does not settle within the bound after a cancel has its agy killed", async () => {
  const { adapter, pool } = rig({ settleMs: 300 });
  const cwd = workdir();
  try {
    const stuck = await serve(adapter, request(cwd, [user("stuck")], { stream: true }), { abortAfterMs: 300 });
    assert.equal(stuck.outcome.status, 0);
    const pid = agyLog().find((e) => e.event === "start")!.pid;
    await gone(pid, "the stuck agy is gone");
  } finally {
    await pool.close();
  }
});

test("a stalled session/new is bounded: agy is stopped and the turn fails unwritten; a client that leaves meanwhile is let go", async () => {
  const { adapter, pool } = rig({ setupMs: 300 });
  const cwd = workdir();
  fs.writeFileSync(path.join(state, "stall-new"), "");
  try {
    const t0 = Date.now();
    const stalled = await serve(adapter, request(cwd, [user("hello")], { stream: true }));
    assert.ok(Date.now() - t0 < 3_000, "bounded, not left to the watchdog");
    assert.equal(stalled.status, 504);
    assert.equal(stalled.outcome.unwritten?.status, 504, "nothing was sent, so a fallback may take it");
    assert.match(stalled.text, /did not answer session\/new/);
    const first = agyLog().find((e) => e.event === "start")!.pid;
    await gone(first, "the stalled agy was stopped");
    // The client leaves while session/new hangs (setup bound far away): the request ends at once.
    const slow = rig({ setupMs: 60_000 });
    try {
      const left = await serve(slow.adapter, request(cwd, [user("hello")]), { who: { session: "s-2" }, abortAfterMs: 200 });
      assert.equal(left.outcome.status, 0);
      const second = agyLog().filter((e) => e.event === "start").at(-1)!.pid;
      await gone(second, "agy is stopped when the client leaves during setup");
    } finally {
      await slow.pool.close();
    }
    // Once agy answers again, the same conversation opens a session as usual.
    fs.rmSync(path.join(state, "stall-new"));
    const after = await serve(adapter, request(cwd, [user("hello")]));
    assert.equal(after.status, 200, after.text);
  } finally {
    await pool.close();
  }
});

test("a stalled session/resume stops agy and fails unwritten, never trying session/load on the same process; the next turn still continues", async () => {
  const cwd = workdir();
  const first = rig();
  const opened = await serve(first.adapter, request(cwd, [user("hello")]));
  await first.pool.close();
  // The router restarted: the binding is on disk, its process is gone.
  const { adapter, pool } = rig({ setupMs: 300 }, new BindingStore(bindingsFile(home)));
  fs.writeFileSync(path.join(state, "stall-resume"), "");
  try {
    const history = [user("hello"), assistant(answer(opened.text))];
    const before = agyLog().length;
    const t0 = Date.now();
    const stalled = await serve(adapter, request(cwd, [...history, user("next")], { stream: true }));
    assert.ok(Date.now() - t0 < 3_000, "bounded");
    assert.equal(stalled.status, 504);
    assert.equal(stalled.outcome.unwritten?.status, 504, "nothing was sent, so a fallback may take it");
    assert.match(stalled.text, /did not answer session\/resume/);
    const calls = agyLog().slice(before);
    assert.ok(calls.some((e) => e.method === "session/resume"));
    assert.deepEqual(calls.filter((e) => e.method === "session/load" || e.method === "session/new" || e.prompt !== undefined), [], "nothing more was asked of that process");
    const pid = calls.find((e) => e.event === "start")!.pid;
    await gone(pid, "the stalled agy was stopped");
    // Nothing was prompted, so the digest was never cleared: the same history continues the bound session.
    assert.equal(typeof new BindingStore(bindingsFile(home)).get(conversationKey("agy", "main\0s-1"))?.historyDigest, "string", "setup never clears the digest");
    fs.rmSync(path.join(state, "stall-resume"));
    const again = await serve(adapter, request(cwd, [...history, user("next")]));
    assert.equal(again.status, 200, again.text);
    const two = info(again.text);
    assert.deepEqual([two.sessionId, two.opened, two.replay], [info(opened.text).sessionId, "resumed", false]);
    assert.notEqual(two.pid, pid);
  } finally {
    await pool.close();
  }
});

test("a refused session/resume (rate limit) is not kept as the conversation's warm session; the next turn reopens it", async () => {
  const cwd = workdir();
  const first = rig();
  const opened = await serve(first.adapter, request(cwd, [user("hello")]));
  await first.pool.close();
  const { adapter, pool } = rig({}, new BindingStore(bindingsFile(home)));
  fs.writeFileSync(path.join(state, "resume-rate-limited"), "");
  try {
    const history = [user("hello"), assistant(answer(opened.text))];
    const refused = await serve(adapter, request(cwd, [...history, user("next")]));
    assert.notEqual(refused.status, 200);
    const binding = new BindingStore(bindingsFile(home)).get(conversationKey("agy", "main\0s-1"));
    assert.equal(binding?.agySessionId, info(opened.text).sessionId, "the disk binding stays");
    fs.rmSync(path.join(state, "resume-rate-limited"));
    const before = agyLog().length;
    const again = await serve(adapter, request(cwd, [...history, user("next")]));
    assert.equal(again.status, 200, again.text);
    const two = info(again.text);
    assert.deepEqual([two.sessionId, two.replay], [info(opened.text).sessionId, false]);
    assert.ok(agyLog().slice(before).some((e) => e.method === "session/resume"), "reopened, not taken as warm");
    assert.notEqual(two.opened, undefined);
  } finally {
    await pool.close();
  }
});

test("the dashboard probe bounds a stalled session/new", async () => {
  fs.writeFileSync(path.join(state, "stall-new"), "");
  const saved = agentProbeTiming.setupMs;
  agentProbeTiming.setupMs = 300;
  try {
    const t0 = Date.now();
    const probe = await probeAntigravityCli({ cli });
    assert.equal(probe.ok, false);
    assert.match(probe.error ?? "", /did not answer session\/new/);
    assert.ok(Date.now() - t0 < 5_000);
  } finally {
    agentProbeTiming.setupMs = saved;
  }
});

test("a probe whose model switch stalls lists what it read but is not a success", async () => {
  fs.writeFileSync(path.join(state, "stall-switch"), "");
  const saved = { ...agentProbeTiming };
  // Long enough for a cold `initialize`; the stalled switch takes this long too.
  agentProbeTiming.setupMs = 1_000;
  agentProbeTiming.settleMs = 20;
  try {
    const probe = await probeAntigravityCli({ cli });
    assert.equal(probe.ok, false);
    assert.equal(probe.auth, "ok", "signed in: not the sign-in message");
    assert.deepEqual(probe.models.map((m) => m.id), ["agy-gemini-4-neon"], "the partial list is kept");
    assert.match(probe.error ?? "", /did not switch to gemini-4-hydrogen, so only 1 of its 3 models are listed: .*did not answer session\/set_config_option/);
  } finally {
    Object.assign(agentProbeTiming, saved);
  }
});

test("a turn on which agy says nothing for the watchdog window is cancelled and fails", async () => {
  const { adapter, pool } = rig({ watchdogMs: 400, settleMs: 200 });
  const cwd = workdir();
  try {
    const silent = await serve(adapter, request(cwd, [user("silent")]));
    assert.equal(silent.status, 529);
    assert.ok(agyLog().some((e) => e.method === "session/cancel"));
  } finally {
    await pool.close();
  }
});

test("an edit agy starts while the watchdog cancels its turn counts: never handed to agy as a new task again; the resend continues the session told the edit ran (red-team round 2, 2026-12-11; 2026-12-15)", async () => {
  const { adapter, pool } = rig({ watchdogMs: 400, settleMs: 400 });
  const cwd = workdir();
  try {
    const json = request(cwd, [user("edit on cancel")]);
    const failed = await serve(adapter, json);
    assert.notEqual(failed.status, 200);
    assert.match(failed.outcome.note!, /agy had acted, a resend continues its session/);
    assert.doesNotMatch(failed.text, /nothing was changed/);
    assert.notEqual(failed.headers["x-should-retry"], "false", "a retry continues the session: it repeats nothing");
    const again = await serve(adapter, json);
    assert.equal(again.status, 200, again.text);
    assert.match(again.outcome.note!, /resent after the router cut the turn/);
    const told = agyLog().filter((e) => e.prompt !== undefined).at(-1)!.prompt!;
    assert.match(told, /cut on the router's side[\s\S]*- Edit a\.ts/, "told the edit already ran");
    assert.doesNotMatch(told, /^edit on cancel$/m, "the task is not handed again");
  } finally {
    await pool.close();
  }
});

test("2026-12-15 (TabRipple): a command agy waits on that runs past the watchdog is no silence: no 529, the connection is kept, the turn ends with agy's report", async () => {
  // The benchmark waited up to 30 min for the screen lock; here the command reports after ~4 watchdog windows.
  process.env.RIPPLE_TEST_AGY_LONG_MS = "1600";
  const { adapter, pool } = rig({ watchdogMs: 400, settleMs: 200, holdMs: 200, pingMs: 100 });
  const cwd = workdir();
  try {
    const served = await serve(adapter, request(cwd, [user("long command")], { stream: true }));
    assert.equal(served.status, 200, served.text);
    assert.equal(stopReason(served.text), "end_turn", served.text);
    assert.match(answer(served.text), /I will report when it finishes\.[\s\S]*Benchmark finished\./);
    assert.match(progress(served.text), /⏳ still running \(\d+ min\): Run python3 bench\.py/, "each watchdog window says the command still runs");
    assert.ok(frames(served.text).some((f) => f.event === "ping"), "the stream is kept alive meanwhile");
    assert.ok(!agyLog().some((e) => e.method === "session/cancel"), "agy and its command were never cancelled");
    assert.equal(fs.readFileSync(path.join(state, "long-command-runs"), "utf8"), "run\n", "the command ran once");
  } finally {
    delete process.env.RIPPLE_TEST_AGY_LONG_MS;
    await pool.close();
  }
});

test("a command agy waits on keeps the turn open only for its bound: past it the watchdog stops the turn as before", async () => {
  process.env.RIPPLE_TEST_AGY_LONG_MS = "5000";
  const { adapter, pool } = rig({ watchdogMs: 300, settleMs: 200, backgroundMs: 500 });
  const cwd = workdir();
  try {
    const served = await serve(adapter, request(cwd, [user("long command")]));
    assert.equal(served.status, 529, served.text);
    assert.ok(agyLog().some((e) => e.method === "session/cancel"));
  } finally {
    delete process.env.RIPPLE_TEST_AGY_LONG_MS;
    await pool.close();
  }
});

test("2026-12-15 (TabRipple): Claude Code's resend after the router stopped a silent turn continues the same agy session, told what ran: no 409, nothing run twice, across a restart too", async () => {
  const store = new BindingStore(bindingsFile(home));
  const { adapter, pool } = rig({ watchdogMs: 400, settleMs: 200 }, store);
  const cwd = workdir();
  try {
    const json = request(cwd, [user("hello")]);
    const first = await serve(adapter, json);
    assert.equal(first.status, 200);
    const agySession = binding(store, "main\0s-1")!.agySessionId;
    const turn = request(cwd, [user("hello"), assistant(answer(first.text)), user("tool then silent")], { stream: true });
    const failed = await serve(adapter, turn);
    assert.ok(frames(failed.text).some((f) => f.event === "error"), failed.text);
    assert.match(failed.outcome.note!, /agy silent .*a resend continues its session/);
    assert.equal(binding(store, "main\0s-1")!.resend?.started.join("|"), "Run npm run build");
    // Claude Code's automatic retry of the very same request.
    const again = await serve(adapter, turn);
    assert.equal(again.status, 200, again.text);
    assert.equal(stopReason(again.text), "end_turn", again.text);
    assert.match(again.outcome.note!, /resent after the router cut the turn/);
    assert.match(again.outcome.note!, new RegExp(`session=${agySession}`), "the same agy session");
    const told = agyLog().filter((e) => e.prompt !== undefined).at(-1)!;
    assert.equal(told.sessionId, agySession);
    assert.match(told.prompt!, /cut on the router's side[\s\S]*do not run any of it again[\s\S]*\n- Run npm run build\n/);
    assert.doesNotMatch(told.prompt!, /tool then silent/, "the task is not handed to agy again");
    assert.equal(fs.readFileSync(path.join(state, "tool-then-silent-runs"), "utf8"), "run\n", "the command ran once");
    assert.equal(binding(store, "main\0s-1")!.resend, undefined, "the continuation's claim drops the mark");
  } finally {
    await pool.close();
  }
});

test("a resend after the router stopped a silent turn continues the agy session after a router restart too, never a 409", async () => {
  const store = new BindingStore(bindingsFile(home));
  const cwd = workdir();
  const turn = request(cwd, [user("tool then silent")]);
  const before = rig({ watchdogMs: 400, settleMs: 200 }, store);
  let agySession = "";
  try {
    const failed = await serve(before.adapter, turn);
    assert.notEqual(failed.status, 200);
    agySession = binding(store, "main\0s-1")!.agySessionId;
  } finally {
    await before.pool.close();
  }
  const after = rig({ watchdogMs: 400, settleMs: 200 }, new BindingStore(bindingsFile(home)));
  try {
    const again = await serve(after.adapter, turn);
    assert.equal(again.status, 200, again.text);
    assert.match(again.outcome.note!, /resent after the router cut the turn; told what already ran \(continuing resumed session\)/);
    assert.match(again.outcome.note!, new RegExp(`session=${agySession}`));
    assert.equal(fs.readFileSync(path.join(state, "tool-then-silent-runs"), "utf8"), "run\n", "the command ran once");
  } finally {
    await after.pool.close();
  }
});

test("a second router-side failure inside the resend's own continuation keeps the mark: the next resend still continues the session, told what ran, and the task is never handed again", async () => {
  const store = new BindingStore(bindingsFile(home));
  const { adapter, pool } = rig({ watchdogMs: 400, settleMs: 200 }, store);
  const cwd = workdir();
  try {
    const turn = request(cwd, [user("tool then silent")]);
    const failed = await serve(adapter, turn);
    assert.notEqual(failed.status, 200);
    const mark = binding(store, "main\0s-1")!.resend!;
    assert.equal(mark.started.join("|"), "Run npm run build");
    // The continuation says nothing either and is stopped by the router too, having started no tool of its own.
    fs.writeFileSync(path.join(state, "recovery-silent"), "");
    const second = await serve(adapter, turn);
    assert.notEqual(second.status, 200, second.text);
    assert.match(second.outcome.note!, /a resend continues its session/);
    assert.match(agyLog().filter((e) => e.prompt !== undefined).at(-1)!.prompt!, /cut on the router's side/, "the second attempt was itself the continuation");
    const kept = binding(store, "main\0s-1")!.resend;
    assert.ok(kept, "the mark stays until a continuation ends well");
    assert.ok(kept.at > mark.at, "stamped again: its window runs from the second failure");
    assert.equal(kept.started.join("|"), "Run npm run build", "what the first turn started is still named");
    // The third try goes on again from the same session, not handed the task as new: the command ran once.
    fs.rmSync(path.join(state, "recovery-silent"));
    const third = await serve(adapter, turn);
    assert.equal(third.status, 200, third.text);
    assert.match(third.outcome.note!, /resent after the router cut the turn/);
    const told = agyLog().filter((e) => e.prompt !== undefined).map((e) => e.prompt!);
    assert.equal(told.filter((prompt) => /tool then silent/.test(prompt)).length, 1, "the task was handed to agy once");
    assert.match(told.at(-1)!, /cut on the router's side[\s\S]*\n- Run npm run build\n/);
    assert.equal(fs.readFileSync(path.join(state, "tool-then-silent-runs"), "utf8"), "run\n", "the command ran once");
    assert.equal(binding(store, "main\0s-1")!.resend, undefined, "dropped once a continuation ended well");
  } finally {
    await pool.close();
  }
});

test("a resend whose cut agy session cannot be reopened gives the fresh session the task itself, told its tools may already have run", async () => {
  const store = new BindingStore(bindingsFile(home));
  const cwd = workdir();
  const turn = request(cwd, [user("tool then silent")]);
  const before = rig({ watchdogMs: 400, settleMs: 200 }, store);
  let agySession = "";
  try {
    const failed = await serve(before.adapter, turn);
    assert.notEqual(failed.status, 200);
    agySession = binding(store, "main\0s-1")!.agySessionId;
  } finally {
    await before.pool.close();
  }
  // agy no longer has the session (resume and load both refused).
  fs.writeFileSync(path.join(state, `lose-${agySession}`), "");
  const after = rig({ watchdogMs: 400, settleMs: 200 }, new BindingStore(bindingsFile(home)));
  try {
    const again = await serve(after.adapter, turn);
    assert.equal(again.status, 200, again.text);
    assert.match(again.outcome.note!, /session lost \(agy could not reopen it\); replaying/);
    const told = agyLog().filter((e) => e.prompt !== undefined).at(-1)!;
    assert.notEqual(told.sessionId, agySession);
    assert.match(told.prompt!, /tool then silent/, "the fresh session is given the task itself");
    assert.match(told.prompt!, /cannot be reopened[\s\S]*check the files and the state they changed[\s\S]*\n- Run npm run build$/);
    assert.doesNotMatch(told.prompt!, /^Then go on with the task from where you were/m, "not the note meant for the session that holds the work");
  } finally {
    await after.pool.close();
  }
});

test("the same request resent after the retry window is the person's own rerun after a rewind: handed the task as a new turn, not a continuation", async () => {
  const store = new BindingStore(bindingsFile(home));
  const { adapter, pool } = rig({ watchdogMs: 400, settleMs: 200, retryWindowMs: 300 }, store);
  const cwd = workdir();
  try {
    const turn = request(cwd, [user("tool then silent")]);
    const failed = await serve(adapter, turn);
    assert.notEqual(failed.status, 200);
    assert.ok(binding(store, "main\0s-1")!.resend);
    await new Promise((resolve) => setTimeout(resolve, 450));
    fs.writeFileSync(path.join(state, "tool-then-silent-ok"), "");
    const again = await serve(adapter, turn);
    assert.equal(again.status, 200, again.text);
    assert.doesNotMatch(again.outcome.note!, /resent after the router cut the turn/);
    const told = agyLog().filter((e) => e.prompt !== undefined).at(-1)!.prompt!;
    assert.match(told, /tool then silent/, "the task is handed to agy again");
    assert.doesNotMatch(told, /cut on the router's side/);
    assert.equal(binding(store, "main\0s-1")!.resend, undefined, "the new turn's claim dropped the mark");
  } finally {
    await pool.close();
  }
});

test("a notification-enabled command that has exited (its result carries an exit code) is finished, whatever its output says: the watchdog stops a silent turn, no heartbeat", async () => {
  // Unit: a result with an exit code is no command left running; one without it that says so is.
  const input = { CommandLine: "run.sh", WaitMsBeforeAsync: 1500, NotificationTimeoutSeconds: 3600 };
  assert.equal(leavesBackground(input, { status: "completed", rawOutput: { output: "the build is still running\n", exitCode: 0 } }), false);
  assert.equal(leavesBackground(input, { status: "completed", rawOutput: { output: "Command is still running in the background\n" } }), true);
  const { adapter, pool } = rig({ watchdogMs: 300, settleMs: 200, backgroundMs: 6_000 });
  const cwd = workdir();
  try {
    const t0 = Date.now();
    const served = await serve(adapter, request(cwd, [user("long command with a report")]));
    assert.equal(served.status, 529, served.text);
    assert.ok(Date.now() - t0 < 3_000, `stopped at the watchdog, not held for the command's bound (${Date.now() - t0} ms)`);
  } finally {
    await pool.close();
  }
});

test("agy's task list call and a read while the watchdog cancels its turn change nothing: the failure stays retryable (red-team round 3, 2026-12-11)", async () => {
  const { adapter, pool } = rig({ watchdogMs: 400, settleMs: 400 });
  const cwd = workdir();
  try {
    const failed = await serve(adapter, request(cwd, [user("steps on cancel")]));
    assert.notEqual(failed.status, 200);
    assert.notEqual(failed.headers["x-should-retry"], "false", "nothing changed: Claude Code may retry");
    assert.doesNotMatch(failed.outcome.note!, /agy had acted, not retried/);
  } finally {
    await pool.close();
  }
});

test("a silent turn whose finished answer is in agy's transcript ends normally with the unsent part, not as silent", async () => {
  const { adapter, pool } = planRig({ watchdogMs: 400, settleMs: 200 });
  const cwd = workdir();
  try {
    const finished = await serve(adapter, request(cwd, [user("finished silently")], { stream: true }));
    assert.equal(finished.status, 200, finished.text);
    assert.equal(stopReason(finished.text), "end_turn");
    assert.equal(answer(finished.text), "Here is the full final answer.", "the streamed start, then only the rest");
    assert.ok(agyLog().some((e) => e.method === "session/cancel"), "agy's unended prompt is cancelled");
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("a deliverable agy linked in its brain folder is linked as its copy in the session's scratchpad, which agy is never told", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(root, "scratch-")));
  try {
    const json = request(cwd, [user("deliverable")], { stream: true });
    (json.system as { type: string; text: string }[]).push({ type: "text", text: ` - Scratchpad directory: ${scratch} — always use it for temporary files` });
    const served = await serve(adapter, json);
    assert.equal(served.status, 200, served.text);
    const copy = path.join(scratch, "agy-deliverables", "vip_real_01_phone_wide.png");
    // A Windows copy is linked with forward slashes, and the title (the file's own path) has its backslashes escaped.
    assert.match(answer(served.text), new RegExp(`^Done: !\\[phone\\]\\(${copy.replaceAll("\\", "/").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} "[^"]*vip_real_01_phone_wide\\.png"\\)$`));
    assert.equal(fs.readFileSync(copy, "utf8"), "PNG");
    // Told again later (a record that cannot place the conversation tells all of it), agy hears the file's
    // name, never the scratchpad.
    const replay = request(cwd, [user("deliverable"), assistant(answer(served.text)), user("what next")]);
    const binding = conversationKey("agy", "main\0s-1");
    pool.store.update(binding, pool.store.get(binding)!.agySessionId, { historyDigest: "lost", chain: undefined });
    await serve(adapter, replay);
    const told = JSON.stringify(agyLog());
    assert.match(prompts().at(-1)!.prompt!, /!\[phone\]\(vip_real_01_phone_wide\.png "[^"]*[\\/]vip_real_01_phone_wide\.png"\)/);
    // `told` is JSON: a Windows path's backslashes are doubled in it.
    assert.ok(!told.includes(JSON.stringify(scratch).slice(1, -1)), "the scratchpad never reaches agy");
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

const SEND_FILE_DEF = { name: "SendUserFile", input_schema: { type: "object" } };
type FileUse = { id: string; name: string; input: { files: string[]; status: string; display: string; caption?: string } };

const fileResult = (use: { id: string }, content = "Files sent to the user.") => ({ role: "user", content: [{ type: "tool_result", tool_use_id: use.id, content }] });

test("recovered video links share the inline image budget, with SVGs counted separately", async () => {
  const { mediaFiles } = await import("../src/providers/antigravity-cli/cards.ts");
  const wanted = ["a.MP4", "b.mov", "c.webm", "d.M4V", "e.ogv", "f.png", "g.gif", "h.jpg", "i.svg"];
  assert.deepEqual(mediaFiles(["notes.txt", ...wanted, "extra.mp4", "extra.png", "clip.mp4.bak"]), wanted);
});

test("a standalone video replaces its link, but a refused card restores the link before the answer continues", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const clip = path.join(cwd, "clip.webm");
  const make = (messages: unknown[]) => request(cwd, messages, { stream: true, tools: [SEND_FILE_DEF] });
  try {
    fs.writeFileSync(clip, "test");
    const prompt = user("standalone video");
    const first = await serve(adapter, make([prompt]));
    assert.equal(answer(first.text), "Watch:\n\n");
    const [use] = toolUses(first.text) as unknown as FileUse[];
    assert.deepEqual(use?.input.files, [clip]);
    const refused = { role: "user", content: [{ type: "tool_result", tool_use_id: use!.id, is_error: true, content: "Unavailable" }] };
    const last = await serve(adapter, make([prompt, cardMessage(first.text), refused]));
    assert.equal(stopReason(last.text), "end_turn");
    assert.equal(answer(last.text), "[clip](clip.webm)\n\nDone.");
  } finally {
    await pool.close();
  }
});

test("a large local video and its comparison sheet share the app's render card, not the stats file", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const files = ["comparison.mp4", "sheet.png"].map((name) => path.join(cwd, name));
  for (const file of [...files, path.join(cwd, "stats.txt")]) fs.writeFileSync(file, "test");
  fs.truncateSync(files[0]!, 92 * 1024 * 1024); // Larger than the copy limit; already in the session folder.
  const make = (messages: unknown[]) => request(cwd, messages, { stream: true, tools: [SEND_FILE_DEF] });
  try {
    const prompt = user("video comparison");
    const first = await serve(adapter, make([prompt]));
    assertBlocksWellFormed(first.text);
    const uses = toolUses(first.text) as unknown as FileUse[];
    assert.deepEqual(uses.map(({ name, input }) => ({ name, input })), [
      { name: "SendUserFile", input: { files, status: "normal", display: "render" } },
    ]);
    assert.equal(answer(first.text), "- Video: [comparison.mp4](comparison.mp4)\n- Sheet: [sheet](sheet.png)\n- Stats: [stats](stats.txt)\n");
    const last = await serve(adapter, make([prompt, cardMessage(first.text), fileResult(uses[0]!)]));
    assert.equal(stopReason(last.text), "end_turn");
    assert.equal(answer(last.text), "Done.");
  } finally {
    await pool.close();
  }
});

test("images agy linked inside running text keep their links, and their card goes out where the paragraph ends (2026-12-11); the response after a card that ends the answer names its images", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  fs.writeFileSync(path.join(cwd, "in.png"), "PNG-IN");
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(root, "scratch-")));
  const make = (messages: unknown[]) => {
    const json = request(cwd, messages, { stream: true, tools: [SEND_FILE_DEF] });
    (json.system as unknown[]).push({ type: "text", text: ` - Scratchpad directory: ${scratch}` });
    return json;
  };
  try {
    const copies = path.join(scratch, "agy-deliverables");
    const first = await serve(adapter, make([user("two images")]));
    assert.equal(first.status, 200, first.text);
    assertBlocksWellFormed(first.text);
    assert.equal(stopReason(first.text), "tool_use");
    // One paragraph, every image inside its running text: the words and their links stay whole, one card after them.
    assert.match(answer(first.text), /^Here: !\[a\]\([^ )]*agy-deliverables\/shot_a\.png "[^"]*"\) and \[`shot_b\.jpg`\]\([^ )]*agy-deliverables\/shot_b\.jpg[^)]*\), notes in \[notes\]\([^)]*notes\.md[^)]*\), and !\[in folder\]\(in\.png\)\.$/);
    const uses = toolUses(first.text) as unknown as FileUse[];
    assert.deepEqual(uses.map((use) => use.input.files), [[path.join(copies, "shot_a.png"), path.join(copies, "shot_b.jpg"), path.join(cwd, "in.png")]]);
    const last = await serve(adapter, make([user("two images"), cardMessage(first.text), fileResult(uses[0]!)]));
    assert.equal(last.status, 200, last.text);
    assert.equal(stopReason(last.text), "end_turn");
    // Nothing of agy's is left to say: the router's closing line names the images shown, never an empty text block
    // (Anthropic refuses one) nor an empty response (Claude Code asks again for "visible output").
    assert.deepEqual(assertBlocksWellFormed(last.text), ["text"]);
    assert.equal(answer(last.text), "✓ Sent: shot_a.png, shot_b.jpg, in.png");
    // A link that opens its line, words after it in a later chunk: running text after all, its link kept,
    // its card at the blank line; the rest after the result.
    const fixFirst = await serve(adapter, make([user("an image then words")]), { who: { session: "s-fix" } });
    assert.equal(stopReason(fixFirst.text), "tool_use");
    assert.match(answer(fixFirst.text), /^!\[the fix\]\([^ )]*agy-deliverables\/fix\.png "[^"]*fix\.png"\) shows it\.\n$/);
    const fixUses = toolUses(fixFirst.text) as unknown as FileUse[];
    assert.deepEqual(fixUses.map((use) => use.input.files), [[path.join(copies, "fix.png")]]);
    const fixLast = await serve(adapter, make([user("an image then words"), cardMessage(fixFirst.text), fileResult(fixUses[0]!)]), { who: { session: "s-fix" } });
    assert.equal(stopReason(fixLast.text), "end_turn");
    assert.equal(answer(fixLast.text), "Done.");
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("each image agy linked alone on its line is a SendUserFile where it linked it, every link form; the results go on with the answer and never reach agy", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  fs.writeFileSync(path.join(cwd, "in.png"), "PNG-IN");
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(root, "scratch-")));
  const scratchLine = { type: "text", text: ` - Scratchpad directory: ${scratch}` };
  const make = (messages: unknown[], tools: unknown[] = [{ name: "SECRET_TOOL_DEFINITION", input_schema: { type: "object" } }, SEND_FILE_DEF]) => {
    const json = request(cwd, messages, { stream: true, tools });
    (json.system as unknown[]).push(scratchLine);
    return json;
  };
  try {
    const copies = path.join(scratch, "agy-deliverables");
    let messages: unknown[] = [user("images on their own lines")];
    const prompted = prompts().length + 1;
    const responses: Served[] = [];
    // Each response ends on the card of the image linked there; its result brings the next part.
    for (let at = 0; at < 8; at++) {
      const served = await serve(adapter, make(messages));
      assert.equal(served.status, 200, served.text);
      assertBlocksWellFormed(served.text);
      responses.push(served);
      if (stopReason(served.text) !== "tool_use") break;
      messages = [...messages, cardMessage(served.text), fileResult(toolUses(served.text)[0]!)];
    }
    const uses = responses.map((served) => toolUses(served.text) as unknown as FileUse[]);
    assert.deepEqual(uses.map((list) => list.map((use) => use.input.files.map((file) => path.relative(copies, file)))), [[["shot_a.png"]], [["shot_b.jpg"]], [["shot_c.png"]], [["shot_d.png"]], []], "a card per place, in order");
    for (const use of uses.flat()) assert.deepEqual([use.name, use.input.status, use.input.display, "caption" in use.input], ["SendUserFile", "normal", "render", false]);
    assert.deepEqual(responses.map((served) => stopReason(served.text)), ["tool_use", "tool_use", "tool_use", "tool_use", "end_turn"]);
    // The text runs up to each image, and on from right after it. A link alone on its line (a markdown
    // image, a path in a list item, a file:// URL) is gone; one in running text keeps its words, and its
    // card waits for the paragraph's end.
    const texts = responses.map((served) => answer(served.text));
    assert.equal(texts[0], "Shots:\n\n");
    assert.equal(texts[1], "- ");
    assert.match(texts[2]!, /^See \[the third\]\([^ )]*agy-deliverables\/shot_c\.png "[^"]*shot_c\.png"\) for details,\nand more on it\.\n$/);
    assert.equal(texts[3], "Last:\n\n");
    // The answer ended on its image: the last response names it, as Claude ends with a sentence; an empty one made
    // Claude Code ask again ("[Your previous response had no visible output…]", 2026-12-12 8e6afa58).
    assert.equal(texts[4], "✓ Sent: shot_d.png", "the answer ended on its image");
    assert.deepEqual(assertBlocksWellFormed(responses[4]!.text), ["text"], "one text block after the last card");
    assert.equal(prompts().length, prompted, "agy not prompted for the results");
    assert.ok(!JSON.stringify(agyLog()).includes("Files sent to the user"));
    // The next message runs as usual: no "history changed" replay for the cards, their results and the closing line.
    messages = [...messages, assistant(texts[4]!), user("thanks")];
    const third = await serve(adapter, make(messages));
    assert.equal(third.status, 200, third.text);
    assert.match(third.outcome.note!, /continuing warm session/, third.outcome.note);
    assert.equal(prompts().at(-1)!.prompt, "thanks", "the session went on, no replay");
    // The same images are not handed again in this conversation: their links stay links.
    const fourth = await serve(adapter, make([...messages, assistant(answer(third.text)), user("images on their own lines")]));
    const again = toolUses(fourth.text) as unknown as FileUse[];
    assert.ok(again.every((use) => use.name !== "SendUserFile"), "unchanged images are not sent twice");
    assert.match(answer(fourth.text), /!\[a\]\([^ )]*agy-deliverables\/shot_a\.png "[^"]*shot_a\.png"\)/);
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

// Red-team round 1 (2026-12-11) on images shown where agy linked them.
test("a bare file:// image ending the answer, still held by the link rewriter at the prompt's end, goes out in place; the next turn stays warm", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(root, "scratch-")));
  const make = (messages: unknown[]) => {
    const json = request(cwd, messages, { stream: true, tools: [SEND_FILE_DEF] });
    (json.system as unknown[]).push({ type: "text", text: ` - Scratchpad directory: ${scratch}` });
    return json;
  };
  try {
    const first = await serve(adapter, make([user("an image ends the answer")]));
    assert.equal(first.status, 200, first.text);
    assertBlocksWellFormed(first.text);
    assert.equal(stopReason(first.text), "tool_use");
    assert.equal(answer(first.text), "Done:\n\n");
    const [use] = toolUses(first.text) as unknown as FileUse[];
    assert.deepEqual(use!.input.files, [path.join(scratch, "agy-deliverables", "end.png")]);
    let messages: unknown[] = [user("an image ends the answer"), cardMessage(first.text), fileResult(use!)];
    const last = await serve(adapter, make(messages));
    assert.equal(stopReason(last.text), "end_turn");
    assert.deepEqual(assertBlocksWellFormed(last.text), ["text"]);
    assert.equal(answer(last.text), "✓ Sent: end.png");
    messages = [...messages, assistant(answer(last.text)), user("thanks")];
    const next = await serve(adapter, make(messages));
    assert.match(next.outcome.note!, /continuing warm session/, next.outcome.note);
    assert.equal(prompts().at(-1)!.prompt, "thanks");
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("a refused images card writes its links back where they were before the answer goes on", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(root, "scratch-")));
  const make = (messages: unknown[]) => {
    const json = request(cwd, messages, { stream: true, tools: [SEND_FILE_DEF] });
    (json.system as unknown[]).push({ type: "text", text: ` - Scratchpad directory: ${scratch}` });
    return json;
  };
  try {
    const first = await serve(adapter, make([user("images on their own lines")]));
    assert.equal(answer(first.text), "Shots:\n\n");
    const [use] = toolUses(first.text) as unknown as FileUse[];
    const refused = { role: "user", content: [{ type: "tool_result", tool_use_id: use!.id, is_error: true, content: "<tool_use_error>Error: SendUserFile is not available here</tool_use_error>" }] };
    const second = await serve(adapter, make([user("images on their own lines"), cardMessage(first.text), refused]));
    assertBlocksWellFormed(second.text);
    assert.equal(stopReason(second.text), "tool_use");
    assert.match(answer(second.text), /^!\[a\]\([^ )]*agy-deliverables\/shot_a\.png "[^"]*shot_a\.png"\)\n\n- $/, "the refused image's link, then on");
    assert.deepEqual((toolUses(second.text) as unknown as FileUse[]).map((one) => one.input.files.map((file) => path.basename(file))), [["shot_b.jpg"]]);
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("switched to plan mode while an images card is out, the images agy already linked go out as links, no further card", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(root, "scratch-")));
  const make = (messages: unknown[]) => {
    const json = request(cwd, messages, { stream: true, tools: [SEND_FILE_DEF] });
    (json.system as unknown[]).push({ type: "text", text: ` - Scratchpad directory: ${scratch}` });
    return json;
  };
  try {
    const first = await serve(adapter, make([user("images on their own lines")]), { who: { session: "s-1", permissionMode: "default" } });
    assert.equal(stopReason(first.text), "tool_use");
    const [use] = toolUses(first.text) as unknown as FileUse[];
    const second = await serve(adapter, make([user("images on their own lines"), cardMessage(first.text), fileResult(use!)]), { who: { session: "s-1", permissionMode: "plan" } });
    assert.equal(second.status, 200, second.text);
    assertBlocksWellFormed(second.text);
    assert.equal(stopReason(second.text), "end_turn");
    assert.deepEqual(toolUses(second.text), [], "no card in plan mode");
    assert.match(answer(second.text), /^- \[`shot_b\.jpg`\]\([^)]*shot_b\.jpg[^)]*\)\n\nSee \[the third\]\([^)]*shot_c\.png[^)]*\) for details,\nand more on it\.\n\nLast:\n\n\[[^\]]*shot_d\.png\]\([^)]*shot_d\.png[^)]*\)\n$/);
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("an image opening the next line of a paragraph whose running text links an image waits for its line: words after it keep the paragraph's card at its end", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(root, "scratch-")));
  const make = (messages: unknown[]) => {
    const json = request(cwd, messages, { stream: true, tools: [SEND_FILE_DEF] });
    (json.system as unknown[]).push({ type: "text", text: ` - Scratchpad directory: ${scratch}` });
    return json;
  };
  try {
    const first = await serve(adapter, make([user("a soft break between images")]));
    assertBlocksWellFormed(first.text);
    assert.equal(stopReason(first.text), "tool_use");
    assert.match(answer(first.text), /^See \[chart A\]\([^)]*chart_a\.png[^)]*\)\n!\[chart B\]\([^)]*chart_b\.png[^)]*\) for comparison\.\n$/, "the whole paragraph before its card");
    const [use] = toolUses(first.text) as unknown as FileUse[];
    assert.deepEqual(use!.input.files.map((file) => path.basename(file)), ["chart_a.png", "chart_b.png"]);
    const last = await serve(adapter, make([user("a soft break between images"), cardMessage(first.text), fileResult(use!)]));
    assert.equal(answer(last.text), "After.");
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

// Red-team round 2 (2026-12-11) on images shown where agy linked them.
test("a tool update that renders nothing does not settle an image line waiting for its words: the card still waits for the paragraph's end", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(root, "scratch-")));
  const json = request(cwd, [user("a quiet update between images")], { stream: true, tools: [SEND_FILE_DEF] });
  (json.system as unknown[]).push({ type: "text", text: ` - Scratchpad directory: ${scratch}` });
  try {
    const first = await serve(adapter, json);
    assertBlocksWellFormed(first.text);
    assert.equal(stopReason(first.text), "tool_use");
    assert.match(answer(first.text), /^See \[chart A\]\([^)]*chart_a\.png[^)]*\)\n!\[chart B\]\([^)]*chart_b\.png[^)]*\) for comparison\.\n$/, "the whole sentence, chart B's link kept, before the card");
    const [use] = toolUses(first.text) as unknown as FileUse[];
    assert.deepEqual(use!.input.files.map((file) => path.basename(file)), ["chart_a.png", "chart_b.png"]);
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("a warning line ending the answer on a bare file:// image gets the image's card, not only its link", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(root, "scratch-")));
  const make = (messages: unknown[]) => {
    const json = request(cwd, messages, { stream: true, tools: [SEND_FILE_DEF] });
    (json.system as unknown[]).push({ type: "text", text: ` - Scratchpad directory: ${scratch}` });
    return json;
  };
  try {
    const first = await serve(adapter, make([user("a warning links an image")]));
    assert.equal(first.status, 200, first.text);
    assertBlocksWellFormed(first.text);
    assert.equal(stopReason(first.text), "tool_use");
    assert.match(answer(first.text), /^⚠ Preview: \S*preview\.png/, "the warning's words and the image's link");
    const [use] = toolUses(first.text) as unknown as FileUse[];
    assert.deepEqual([use!.name, use!.input.files], ["SendUserFile", [path.join(scratch, "agy-deliverables", "preview.png")]]);
    const last = await serve(adapter, make([user("a warning links an image"), cardMessage(first.text), fileResult(use!)]));
    assert.equal(stopReason(last.text), "end_turn");
    assert.deepEqual(toolUses(last.text), []);
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("a switch to plan mode that agy refuses while an images card is out: no further card, the answer's rest as links, agy's session kept", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(root, "scratch-")));
  const make = (messages: unknown[]) => {
    const json = request(cwd, messages, { stream: true, tools: [SEND_FILE_DEF] });
    (json.system as unknown[]).push({ type: "text", text: ` - Scratchpad directory: ${scratch}` });
    return json;
  };
  try {
    const first = await serve(adapter, make([user("images on their own lines")]), { who: { session: "s-1", permissionMode: "default" } });
    assert.equal(stopReason(first.text), "tool_use");
    const [use] = toolUses(first.text) as unknown as FileUse[];
    const started = agyLog().filter((line) => line.event === "start").length;
    fs.writeFileSync(path.join(state, "no-plan"), "");
    const history = [user("images on their own lines"), cardMessage(first.text), fileResult(use!)];
    const second = await serve(adapter, make(history), { who: { session: "s-1", permissionMode: "plan" } });
    assert.equal(second.status, 200, second.text);
    assertBlocksWellFormed(second.text);
    assert.equal(stopReason(second.text), "end_turn");
    assert.deepEqual(toolUses(second.text), [], "no card after the switch failed");
    assert.match(answer(second.text), /^- \[`shot_b\.jpg`\]\([^)]*shot_b\.jpg[^)]*\)\n\nSee \[the third\]\([^)]*shot_c\.png[^)]*\) for details,\nand more on it\.\n\nLast:\n\n[\s\S]*shot_d\.png[\s\S]*could not be switched into plan mode/, "the answer's rest, its images as links, then the line saying so");
    fs.rmSync(path.join(state, "no-plan"));
    const next = await serve(adapter, make([...history, assistant(answer(second.text)), user("thanks")]), { who: { session: "s-1", permissionMode: "default" } });
    assert.equal(next.status, 200, next.text);
    assert.equal(agyLog().filter((line) => line.event === "start").length, started, "agy was kept, not killed and restarted");
    assert.equal(prompts().at(-1)!.prompt, "thanks");
  } finally {
    if (fs.existsSync(path.join(state, "no-plan"))) fs.rmSync(path.join(state, "no-plan"));
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("an images card's error with a message queued beside it is no withdrawal: the link goes back, the answer goes on, the words reach agy", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(root, "scratch-")));
  const make = (messages: unknown[]) => {
    const json = request(cwd, messages, { stream: true, tools: [SEND_FILE_DEF] });
    (json.system as unknown[]).push({ type: "text", text: ` - Scratchpad directory: ${scratch}` });
    return json;
  };
  try {
    const first = await serve(adapter, make([user("images on their own lines")]));
    assert.equal(answer(first.text), "Shots:\n\n");
    const [use] = toolUses(first.text) as unknown as FileUse[];
    const prompted = prompts().length;
    const refusedQueued = { role: "user", content: [
      { type: "tool_result", tool_use_id: use!.id, is_error: true, content: "<tool_use_error>Error: SendUserFile is not available here</tool_use_error>" },
      { type: "text", text: `The user sent a new message while you were working:\nalso make it blue\n\n${QUEUED_TAIL}` },
    ] };
    const second = await serve(adapter, make([user("images on their own lines"), cardMessage(first.text), refusedQueued]));
    assert.equal(second.status, 200, second.text);
    assertBlocksWellFormed(second.text);
    assert.match(answer(second.text), /^!\[a\]\([^ )]*agy-deliverables\/shot_a\.png "[^"]*shot_a\.png"\)\n\n- /, "the refused image's link, then the answer's rest");
    assert.equal(prompts().length, prompted + 1, "agy is prompted with the queued words");
    assert.equal(prompts().at(-1)!.prompt, "also make it blue");
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("after an images card, an indented code block keeps its indent though the indent came as a chunk of its own; a ninth image waits for its line before the full card goes", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(root, "scratch-")));
  const make = (messages: unknown[]) => {
    const json = request(cwd, messages, { stream: true, tools: [SEND_FILE_DEF] });
    (json.system as unknown[]).push({ type: "text", text: ` - Scratchpad directory: ${scratch}` });
    return json;
  };
  try {
    const first = await serve(adapter, make([user("an indented block after an image")]), { who: { session: "s-code" } });
    assert.equal(stopReason(first.text), "tool_use");
    const [use] = toolUses(first.text) as unknown as FileUse[];
    const last = await serve(adapter, make([user("an indented block after an image"), cardMessage(first.text), fileResult(use!)]), { who: { session: "s-code" } });
    assert.equal(answer(last.text), "    code line\n");
    // Nine images: the eighth and ninth share a line with words after them, which come in a later chunk.
    let messages: unknown[] = [user("nine images then words")];
    const responses: Served[] = [];
    for (let at = 0; at < 5; at++) {
      const served = await serve(adapter, make(messages), { who: { session: "s-nine" } });
      assertBlocksWellFormed(served.text);
      responses.push(served);
      if (stopReason(served.text) !== "tool_use") break;
      messages = [...messages, cardMessage(served.text), fileResult(toolUses(served.text)[0]!)];
    }
    const cards = responses.map((served) => (toolUses(served.text) as unknown as FileUse[]).map((one) => one.input.files.map((file) => path.basename(file))));
    assert.deepEqual(cards, [[["i1.png", "i2.png", "i3.png", "i4.png", "i5.png", "i6.png", "i7.png"]], [["i8.png", "i9.png"]], []]);
    assert.match(answer(responses[1]!.text), /^!\[i8\]\([^)]*\) !\[i9\]\([^)]*\) side by side\.\n$/);
    assert.equal(answer(responses[2]!.text), "End.");
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("a report's images are shown under their sections (owner, 2026-12-11): text, card, the rest after the result; adjacent images share a card; agy works on meanwhile; the next turn stays warm", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(root, "scratch-")));
  const make = (messages: unknown[]) => {
    const json = request(cwd, messages, { stream: true, tools: [SEND_FILE_DEF] });
    (json.system as unknown[]).push({ type: "text", text: ` - Scratchpad directory: ${scratch}` });
    return json;
  };
  const copies = path.join(scratch, "agy-deliverables");
  try {
    const first = await serve(adapter, make([user("report with images")]));
    assert.equal(first.status, 200, first.text);
    assertBlocksWellFormed(first.text);
    assert.equal(stopReason(first.text), "tool_use");
    assert.equal(answer(first.text), "# Report\n\n## Notice\n\n", "the text up to the image");
    const [notice, ...more] = toolUses(first.text) as unknown as FileUse[];
    assert.deepEqual(more, []);
    assert.deepEqual([notice!.name, notice!.input], ["SendUserFile", { files: [path.join(copies, "review_notice.png")], status: "normal", display: "render" }], "no caption");
    // agy works on while the card is out: its later output waits for the response to the card's result.
    assert.ok(await until(() => agyLog().some((e) => (e as { reportDone?: boolean }).reportDone)), "agy finished meanwhile");
    let messages: unknown[] = [user("report with images"), cardMessage(first.text), fileResult(notice!)];
    const prompted = prompts().length;
    const second = await serve(adapter, make(messages));
    assertBlocksWellFormed(second.text);
    assert.equal(stopReason(second.text), "tool_use");
    assert.match(answer(second.text), /^The notice reads well, see \[the data\]\([^ )]*agy-deliverables\/data\.md "[^"]*data\.md"\)\.\n\n## Charts\n\n$/, "on from right after the link, up to the next images");
    const [charts] = toolUses(second.text) as unknown as FileUse[];
    assert.deepEqual(charts!.input.files, [path.join(copies, "chart_a.png"), path.join(copies, "chart_b.png")], "adjacent images, one card, though the link was cut between chunks");
    messages = [...messages, cardMessage(second.text), fileResult(charts!)];
    const third = await serve(adapter, make(messages));
    assertBlocksWellFormed(third.text);
    assert.equal(stopReason(third.text), "end_turn");
    assert.deepEqual(toolUses(third.text), []);
    assert.match(progress(third.text), /Read data\.md/, "agy's tool after the images is in the last part");
    assert.equal(answer(third.text), "Both charts agree.");
    assert.equal(prompts().length, prompted, "agy is not prompted for the results");
    assert.doesNotMatch([first, second, third].map((served) => answer(served.text)).join(""), /review_notice|chart_[ab]|!\[/, "no image link left in the text");
    // The answer is now three assistant messages with the cards between them: the next turn continues warm.
    messages = [...messages, assistant(answer(third.text)), user("thanks")];
    const next = await serve(adapter, make(messages));
    assert.equal(next.status, 200, next.text);
    assert.match(next.outcome.note!, /continuing warm session/, next.outcome.note);
    assert.equal(prompts().at(-1)!.prompt, "thanks");
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("without SendUserFile, or in plan mode, a report's images stay links in its one answer, no card; with it, the first card comes at the first image", async () => {
  const { adapter, pool } = planRig();
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(root, "scratch-")));
  const make = (tools: unknown[]) => {
    const json = request(workdir(), [user("report with images")], { stream: true, tools });
    (json.system as unknown[]).push({ type: "text", text: ` - Scratchpad directory: ${scratch}` });
    return json;
  };
  try {
    // The contrast: SendUserFile offered, outside plan mode, the answer stops at its first image.
    const shown = await serve(adapter, make([SEND_FILE_DEF]), { who: { session: "s-0", permissionMode: "default" } });
    assert.equal(stopReason(shown.text), "tool_use");
    assert.equal(answer(shown.text), "# Report\n\n## Notice\n\n");
    for (const [tools, who] of [[[], { session: "s-1" }], [[SEND_FILE_DEF], { session: "s-2", permissionMode: "plan" }]] as [unknown[], AgentRequest][]) {
      const served = await serve(adapter, make(tools), { who });
      assert.equal(served.status, 200, served.text);
      assert.equal(stopReason(served.text), "end_turn");
      assert.deepEqual(toolUses(served.text), []);
      assert.match(answer(served.text), /^# Report\n\n## Notice\n\n!\[review_notice\]\([^)]*review_notice\.png"?\)\n\nThe notice reads well[\s\S]*!\[a\]\([^)]*chart_a\.png"?\)\n\n!\[b\]\([^)]*chart_b\.png"?\)\n\nBoth charts agree\.$/);
    }
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("a Stop while an image card is out mid-answer drops it quietly: agy, still working, is cancelled, its session kept, and the next message continues it warm", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(root, "scratch-")));
  const make = (messages: unknown[]) => {
    const json = request(cwd, messages, { stream: true, tools: [SEND_FILE_DEF] });
    (json.system as unknown[]).push({ type: "text", text: ` - Scratchpad directory: ${scratch}` });
    return json;
  };
  try {
    const first = await serve(adapter, make([user("report with images")]));
    assert.equal(stopReason(first.text), "tool_use");
    assert.equal(answer(first.text), "# Report\n\n## Notice\n\n", "the card went out where the image was, agy still working");
    const key = conversationKey("agy", "main\0s-1");
    assert.ok(pool.questions.get(key), "the card is open");
    const started = agyLog().filter((line) => line.event === "start").length;
    assert.notEqual(pool.steerStop(key), undefined, "the Stop reached the card");
    assert.ok(await until(() => pool.turns.size === 0), "the turn ended");
    assert.ok(agyLog().some((e) => e.method === "session/cancel"), "agy's prompt was cancelled");
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(!agyLog().some((e) => (e as { reportDone?: boolean }).reportDone), "agy did not go on behind the withdrawn card");
    const next = await serve(adapter, make([user("report with images"), cardMessage(first.text), user("what next")]));
    assert.equal(next.status, 200, next.text);
    assert.match(next.outcome.note!, /continuing warm session/, next.outcome.note);
    assert.equal(prompts().at(-1)!.prompt, "what next");
    assert.equal(agyLog().filter((line) => line.event === "start").length, started, "agy was not restarted");
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("without SendUserFile among the tools, agy's images are only linked", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  try {
    const served = await serve(adapter, request(cwd, [user("two images")], { stream: true }));
    assert.equal(served.status, 200, served.text);
    assert.equal(stopReason(served.text), "end_turn");
    assert.deepEqual(toolUses(served.text), []);
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("the router's SendUserFile reads on the phone as Claude's own: the remote host takes its files, named by the files alone", async () => {
  const { sessionFileTool } = await import("../../remote/src/images.ts");
  const { sendFileCall } = await import("../src/providers/antigravity-cli/cards.ts");
  const cwd = workdir();
  fs.writeFileSync(path.join(cwd, "in.png"), Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"));
  const call = sendFileCall([path.join(cwd, "in.png")]);
  const shown = sessionFileTool(call.name, call.input as Record<string, unknown>, { cwd }, () => "blob-1");
  assert.equal(shown.files?.length, 1);
  assert.equal(shown.files![0]!.status, "ready");
  assert.equal(shown.files![0]!.name, "in.png");
  assert.equal(shown.summary, "in.png", "no caption line of the router's");
});

test("a recovered answer: an image in the part agy streamed is shown in place; one only in the part recovered from its transcript goes at the end, its link kept", async () => {
  const { adapter, pool } = planRig({ watchdogMs: 400, settleMs: 200 });
  const cwd = workdir();
  fs.writeFileSync(path.join(cwd, "in.png"), "PNG-IN");
  try {
    const served = await serve(adapter, request(cwd, [user("finished silently with an image")], { stream: true, tools: [SEND_FILE_DEF] }));
    assert.equal(served.status, 200, served.text);
    assert.equal(stopReason(served.text), "tool_use");
    assert.equal(answer(served.text), "", "the answer opens on the image, alone on its line");
    assert.deepEqual((toolUses(served.text) as unknown as FileUse[]).map((use) => [use.name, use.input.files]), [["SendUserFile", [path.join(cwd, "in.png")]]]);
    // Its place is not known: the recovered text keeps its link, and the image goes after it.
    const other = workdir();
    fs.writeFileSync(path.join(other, "in.png"), "PNG-IN");
    const late = await serve(adapter, request(other, [user("finished silently with a late image")], { stream: true, tools: [SEND_FILE_DEF] }), { who: { session: "s-2" } });
    assert.equal(late.status, 200, late.text);
    assert.equal(stopReason(late.text), "tool_use");
    assert.match(answer(late.text), /^Here is the full final answer\. See !\[shot\]\(in\.png\)\.$/);
    assert.deepEqual((toolUses(late.text) as unknown as FileUse[]).map((use) => use.input.files.map((file) => path.basename(file))), [["in.png"]]);
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("a new message instead of the images card's result drops the card quietly; agy's session goes on", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  fs.writeFileSync(path.join(cwd, "in.png"), "PNG-IN");
  const tools = [SEND_FILE_DEF];
  try {
    const first = await serve(adapter, request(cwd, [user("two images")], { stream: true, tools }));
    assert.equal(stopReason(first.text), "tool_use");
    const started = agyLog().filter((line) => line.event === "start").length;
    const next = await serve(adapter, request(cwd, [user("two images"), cardMessage(first.text), user("what next")], { stream: true, tools }));
    assert.equal(next.status, 200, next.text);
    assert.equal(prompts().at(-1)!.prompt, "what next");
    assert.equal(agyLog().filter((line) => line.event === "start").length, started, "agy was not restarted");
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

// Claude Code's bare mid-turn note for an agy model, beside a tool result (§4d-iii "Steering").
const QUEUED_TAIL = "This is how Claude Code surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a separate conversation turn. Address the message above as you continue this turn.";
const queuedBeside = (id: string, words: string, content = "Files sent to the user.") => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content }, { type: "text", text: `The user sent a new message while you were working:\n${words}\n\n${QUEUED_TAIL}` }] });

test("a message queued while the images card is out reaches agy in the same session, and its reply is the result's response", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  fs.writeFileSync(path.join(cwd, "in.png"), "PNG-IN");
  const tools = [SEND_FILE_DEF];
  try {
    const first = await serve(adapter, request(cwd, [user("two images")], { stream: true, tools }));
    assert.equal(stopReason(first.text), "tool_use");
    const [use] = toolUses(first.text) as unknown as FileUse[];
    const started = agyLog().filter((line) => line.event === "start").length;
    const prompted = prompts().length;
    const result = await serve(adapter, request(cwd, [user("two images"), cardMessage(first.text), queuedBeside(use!.id, "also make it blue")], { stream: true, tools }));
    assert.equal(result.status, 200, result.text);
    assert.equal(stopReason(result.text), "end_turn");
    assert.equal(prompts().length, prompted + 1, "agy is prompted with the queued words");
    assert.equal(prompts().at(-1)!.prompt, "also make it blue", "the person's words alone, never Claude Code's note");
    assert.match(answer(result.text), /"sessionId"/, "agy's reply to the words is this response's text");
    assert.equal(agyLog().filter((line) => line.event === "start").length, started, "the same agy process");
    // The next turn continues the same session warm: the reply to the words is history now.
    const next = await serve(adapter, request(cwd, [user("two images"), cardMessage(first.text), queuedBeside(use!.id, "also make it blue"), assistant(answer(result.text)), user("thanks")], { stream: true, tools }));
    assert.match(next.outcome.note!, /continuing warm session/, next.outcome.note);
    assert.equal(prompts().at(-1)!.prompt, "thanks");
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("images whose card the app refused, or that a new message withdrew, are offered again; only a successful result marks them shown", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  fs.writeFileSync(path.join(cwd, "in.png"), "PNG-IN");
  const tools = [SEND_FILE_DEF];
  const files = (text: string): string[][] => (toolUses(text) as unknown as FileUse[]).filter((use) => use.name === "SendUserFile").map((use) => use.input.files);
  try {
    let messages: unknown[] = [user("two images")];
    const first = await serve(adapter, request(cwd, messages, { stream: true, tools }));
    const [use] = toolUses(first.text) as unknown as FileUse[];
    const refused = { role: "user", content: [{ type: "tool_result", tool_use_id: use!.id, is_error: true, content: "<tool_use_error>Error: SendUserFile is not available here</tool_use_error>" }] };
    messages = [...messages, cardMessage(first.text), refused];
    const done = await serve(adapter, request(cwd, messages, { stream: true, tools }));
    assert.equal(stopReason(done.text), "end_turn");
    messages = [...messages, assistant(""), user("two images")];
    const again = await serve(adapter, request(cwd, messages, { stream: true, tools }));
    assert.equal(files(again.text).length, 1, "refused: offered again");
    // Withdrawn by a new message: offered again too.
    messages = [...messages, cardMessage(again.text), user("two images")];
    const third = await serve(adapter, request(cwd, messages, { stream: true, tools }));
    assert.equal(files(third.text).length, 1, "withdrawn: offered again");
    // Shown: not offered again.
    const [shownUse] = toolUses(third.text) as unknown as FileUse[];
    messages = [...messages, cardMessage(third.text), { role: "user", content: [{ type: "tool_result", tool_use_id: shownUse!.id, content: "Files sent to the user." }] }];
    await serve(adapter, request(cwd, messages, { stream: true, tools }));
    messages = [...messages, assistant(""), user("two images")];
    const fourth = await serve(adapter, request(cwd, messages, { stream: true, tools }));
    assert.deepEqual(files(fourth.text), [], "shown once: not offered again");
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("Claude Code's summary alone while the images card is out continues the turn: agy is not prompted with it", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  fs.writeFileSync(path.join(cwd, "in.png"), "PNG-IN");
  const tools = [SEND_FILE_DEF];
  const summary = "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary:\n1. The person asked for two images.\n\nContinue the conversation from where it left off without asking the user any further questions. Resume directly — do not acknowledge the summary, do not recap what was happening, do not preface with \"I'll continue\" or similar. Pick up the last task as if the break never happened.";
  try {
    const first = await serve(adapter, request(cwd, [user("two images")], { stream: true, tools }));
    assert.equal(stopReason(first.text), "tool_use");
    const prompted = prompts().length;
    const go = await serve(adapter, request(cwd, [{ role: "user", content: [{ type: "text", text: "<system-reminder>CLAUDE.md here</system-reminder>" }, { type: "text", text: summary }] }], { stream: true, tools }));
    assert.equal(go.status, 200, go.text);
    assert.equal(stopReason(go.text), "end_turn");
    assert.doesNotMatch(go.outcome.note ?? "", /withdrawn/);
    assert.equal(prompts().length, prompted, "agy is not prompted with Claude Code's summary");
    assert.ok(!JSON.stringify(agyLog()).includes("ran out of context"));
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("a recovered answer whose file link was rewritten as it streamed adds only its unsent part", async () => {
  const { adapter, pool } = planRig({ watchdogMs: 400, settleMs: 200 });
  const cwd = workdir();
  try {
    const finished = await serve(adapter, request(cwd, [user("finished silently with a link")], { stream: true }));
    assert.equal(finished.status, 200, finished.text);
    assert.equal(answer(finished.text), "See [the notes](docs/a.md). Here is the full final answer.", "the link rewritten once, the answer not repeated");
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("a silent turn never gets the previous turn's finished answer from agy's transcript", async () => {
  const { adapter, pool } = planRig({ watchdogMs: 300, settleMs: 150 });
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("finished silently")], { stream: true }));
    assert.equal(answer(first.text), "Here is the full final answer.");
    // The next turn, in the same agy session, at once: agy records nothing of it, and its transcript still ends
    // on the first turn's finished answer (its input stamped within the same second or two).
    const before = prompts().length;
    const silent = await serve(adapter, request(cwd, [user("finished silently"), assistant(answer(first.text)), user("silent")]));
    assert.equal(prompts().length, before + 1);
    assert.equal(silent.status, 529, silent.text);
    assert.doesNotMatch(silent.text, /full final answer/);
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("agy's transcript counts as finished only for the newest prompt's last response, done, with text and no tool call", () => {
  const brain = fs.mkdtempSync(path.join(root, "brain-unit-"));
  const write = (steps: Record<string, unknown>[]) => {
    fs.mkdirSync(path.join(brain, "s", ".system_generated", "logs"), { recursive: true });
    fs.writeFileSync(path.join(brain, "s", ".system_generated", "logs", "transcript_full.jsonl"), steps.map((s) => JSON.stringify(s)).join("\n"));
  };
  const since = 0;
  const input = { type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", created_at: "2026-12-09T09:15:16Z" };
  const final = { type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", created_at: "2026-12-09T09:28:20Z", content: "Done." };
  assert.equal(finishedAnswer(brain, "missing", since), undefined);
  assert.equal(transcriptMark(brain, "missing"), 0);
  write([input, { ...final, content: "", tool_calls: [{}] }, { type: "GENERIC", status: "RUNNING" }, final]);
  assert.equal(finishedAnswer(brain, "s", since), "Done.");
  write([input, final, { type: "SYSTEM_MESSAGE", source: "SYSTEM", status: "DONE" }]);
  assert.equal(finishedAnswer(brain, "s", since), "Done.", "a notice after it is no more work of the model's");
  write([input, { ...final, tool_calls: [{ name: "run_command" }] }]);
  assert.equal(finishedAnswer(brain, "s", since), undefined, "a response with a tool call is not the end");
  write([input, final, { ...input, created_at: "2026-12-09T09:30:00Z" }]);
  assert.equal(finishedAnswer(brain, "s", since), undefined, "a newer prompt has no answer yet");
  write([input, { ...final, status: "RUNNING" }]);
  assert.equal(finishedAnswer(brain, "s", since), undefined);
  // The previous prompt's answer, recorded before the new prompt went out (the same second, even), is never the new one's.
  const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  write([{ ...input, created_at: now }, { ...final, created_at: now }]);
  const mark = transcriptMark(brain, "s");
  assert.ok(mark > 0);
  assert.equal(finishedAnswer(brain, "s", mark), undefined, "an earlier prompt's answer");
  const file = path.join(brain, "s", ".system_generated", "logs", "transcript_full.jsonl");
  fs.appendFileSync(file, `\n${JSON.stringify({ ...final, content: "More of the old turn." })}`);
  assert.equal(finishedAnswer(brain, "s", mark), undefined, "an old turn's step written after the mark, with no input of the new prompt");
  fs.appendFileSync(file, `\n${JSON.stringify({ ...input, created_at: now })}\n${JSON.stringify({ ...final, content: "The new answer." })}`);
  assert.equal(finishedAnswer(brain, "s", mark), "The new answer.", "the new prompt's input past the mark, then its answer");
  assert.equal(finishedAnswer(brain, "s", mark + 1_000_000), undefined, "a transcript shorter than the mark was rewritten");
  assert.equal(unstreamed("Thinking. Here is the", "Here is the full answer."), " full answer.");
  assert.equal(unstreamed("Here is the full answer.", "Here is the full answer."), "");
  assert.equal(unstreamed("", "Here is the full answer."), "Here is the full answer.");
});

test("a failure after agy started a tool is final, buffered or streamed; before that it is unwritten for the ladder (R2)", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const buffered = await serve(adapter, request(cwd, [user("tool then quota")]));
    assert.equal(buffered.outcome.unwritten, undefined, "not offered to a fallback");
    assert.equal(buffered.status, 429);
    assert.equal(buffered.headers["x-should-retry"], "false");
    assert.match(buffered.text, /may have partly run/);
    const streamed = await serve(adapter, request(cwd, [user("tool then quota")], { stream: true }), { who: { session: "s-2" } });
    assert.equal(streamed.status, 200);
    assert.match(progress(streamed.text), /▶ Run build/);
    assert.equal(answer(streamed.text), "");
    assert.ok(frames(streamed.text).some((f) => f.event === "error" && /may have partly run/.test(JSON.stringify(f.data))));
    const before = await serve(adapter, request(cwd, [user("rate")], { stream: true }), { who: { session: "s-3" } });
    assert.ok(before.outcome.unwritten, "nothing written, agy had not acted");
    assert.equal(before.outcome.unwritten!.status, 429);
    const notice = await serve(adapter, request(cwd, [user("gave up")], { stream: true }), { who: { session: "s-4" } });
    assert.ok(notice.outcome.unwritten);
    assert.equal(notice.outcome.requestSpecific, true, "agy's give-up notice rests nothing");
    assert.equal(notice.outcome.unwritten!.headers["x-should-retry"], "false");
  } finally {
    await pool.close();
  }
});

test("an edit agy finished shows its diff in the thinking block, the changed lines only; a new file its line count (audit 2026-12-11)", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const served = await serve(adapter, request(cwd, [user("edits shown")]), { who: { session: "s-1" } });
    assert.equal(progress(served.text), "✎ File notes.txt\n↳ notes.txt: 1 added, 1 removed\n  - one\n  + two\n✎ File new.txt\n↳ new.txt: new file, 1 line\n  + hello");
    assert.equal(answer(served.text), "edited");
    assert.deepEqual(toolUses(served.text), [], "no tool call of Claude Code's is made up for it");
    const many = editDetail([{ type: "diff", path: "/w/big.txt", oldText: "", newText: Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n") }]);
    assert.equal(many.length, 1 + 12 + 1);
    assert.equal(many.at(-1), "  … 8 more");
  } finally {
    await pool.close();
  }
});

test("agy's thoughts stream into the thinking blocks in arrival order with the progress lines, never into the answer", async () => {
  const { adapter, store, pool } = rig();
  const cwd = workdir();
  try {
    const streamed = await serve(adapter, request(cwd, [user("think tool think text")], { stream: true }));
    assert.equal(streamed.status, 200);
    assert.deepEqual(assertBlocksWellFormed(streamed.text), ["thinking", "text", "thinking", "text"]);
    assert.equal(answer(streamed.text), "It is small. Done.", "the answer holds no thought");
    assert.equal(progress(streamed.text), "Let me look at a.ts first.\n📖 Read a.ts\nThe file is small.\nNothing more to say.", "chunks run together; a line and a thought never run together");
    assert.equal(frames(streamed.text).find((f) => f.event === "content_block_start")!.data.index, 0, "the stream opens on the first thought");
    const first = frames(streamed.text).filter((f) => f.event === "content_block_delta").map((f) => f.data.delta as { type: string; thinking?: string })[0]!;
    assert.deepEqual(first, { type: "thinking_delta", thinking: "Let me " }, "the first thought goes out as it arrives");
    assert.equal(binding(store, "main\0s-1")?.historyDigest?.includes("Let me"), false, "thoughts stay out of the history digest");
    const buffered = JSON.parse((await serve(adapter, request(cwd, [user("think tool think text")]), { who: { session: "s-2" } })).text) as { content: unknown[] };
    assert.deepEqual(buffered.content, [
      { type: "thinking", thinking: "Let me look at a.ts first.\n📖 Read a.ts\nThe file is small.", signature: "" },
      { type: "text", text: "It is small." },
      { type: "thinking", thinking: "Nothing more to say.", signature: "" },
      { type: "text", text: " Done." },
    ]);
  } finally {
    await pool.close();
  }
});

test("a turn on which agy only thought before giving up: buffered it is still the ladder's, streamed the thought had already opened the stream", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const buffered = await serve(adapter, request(cwd, [user("think then gave up")]));
    assert.ok(buffered.outcome.unwritten, "nothing was written: a fallback may take it");
    const streamed = await serve(adapter, request(cwd, [user("think then gave up")], { stream: true }), { who: { session: "s-2" } });
    assert.equal(streamed.outcome.unwritten, undefined, "the stream was open (the thought was the first byte)");
    assert.equal(progress(streamed.text), "Weighing the request.");
    assert.equal(answer(streamed.text), "");
    assert.ok(frames(streamed.text).some((f) => f.event === "error"), "an in-stream error, not a finished reply");
    assert.equal(frames(streamed.text).some((f) => f.event === "message_stop"), false);
  } finally {
    await pool.close();
  }
});

test("agy's give-up notice as the last words after it acted is a final failure, not a reply; the text so far stays", async () => {
  const { adapter, store, pool } = rig();
  const cwd = workdir();
  try {
    const streamed = await serve(adapter, request(cwd, [user("tool then gave up")], { stream: true }));
    assert.equal(streamed.status, 200);
    assert.equal(answer(streamed.text), "Editing a.ts.", "the text so far, without the notice");
    assert.equal(progress(streamed.text), "✎ Edit a.ts");
    const error = frames(streamed.text).find((f) => f.event === "error");
    assert.ok(error, "an in-stream error");
    assert.match(JSON.stringify(error.data), /gave up after retrying.*may have partly run/);
    assert.equal(frames(streamed.text).some((f) => f.event === "message_stop"), false, "not a finished reply");
    assert.equal(streamed.outcome.unwritten, undefined);
    assert.equal(binding(store, "main\0s-1")?.historyDigest, null, "the digest stays cleared");
    for (const [session, task] of [["s-2", "tool then gave up"], ["s-3", "tool then split notice"]] as const) {
      const buffered = await serve(adapter, request(cwd, [user(task)]), { who: { session } });
      assert.equal(buffered.status, 429, task);
      assert.equal(buffered.headers["x-should-retry"], "false");
      assert.equal(buffered.outcome.unwritten, undefined, "final: not offered to a fallback");
      assert.equal(buffered.outcome.requestSpecific, true);
      assert.match(buffered.text, /gave up after retrying.*may have partly run/);
      assert.equal(binding(store, `main\0${session}`)?.historyDigest, null);
    }
    // A warning line that is not agy's notice is part of the reply.
    const warned = await serve(adapter, request(cwd, [user("tool then warning")]), { who: { session: "s-4" } });
    assert.equal(warned.status, 200);
    assert.equal(answer(warned.text), "Editing a.ts.\n⚠ Note: the build is slow");
  } finally {
    await pool.close();
  }
});

// 2026-12-23: a password-protected PDF agy opened stayed in its conversation, and every later message, "뭐야" too, was refused with it.
test("a file Google refuses ends agy's session, not the conversation: the next turn goes on in a fork from before the file, told not to open it again", async () => {
  const { adapter, store, pool } = rig();
  const cwd = workdir();
  try {
    const first = [user("info")];
    const hello = await serve(adapter, request(cwd, first));
    const old = binding(store, "main\0s-1")!.agySessionId;
    const history = [...first, assistant(answer(hello.text))];
    const failed = await serve(adapter, request(cwd, [...history, user("open a locked pdf")]));
    assert.equal(failed.status, 502);
    assert.match(failed.text, /password-protected PDF.*goes on from before that file/);
    assert.notEqual(failed.headers["x-should-retry"], "false", "Claude Code's own retry goes on in the fork");
    assert.deepEqual(binding(store, "main\0s-1")!.mediaRefused, { files: ["File docs/locked.pdf"], ran: [] });
    const next = await serve(adapter, request(cwd, [...history, user("open a locked pdf"), user("info")]));
    assert.equal(next.status, 200);
    const now = binding(store, "main\0s-1")!;
    assert.equal(now.agySessionId, `${old}-fork`);
    assert.equal((JSON.parse(answer(next.text)) as { turns: number }).turns, 2, "agy still holds the turn before, not the refused one");
    assert.equal(now.mediaRefused, undefined);
    assert.equal(new Set(agyLog().filter((e) => e.prompt !== undefined).map((e) => e.pid)).size, 1, "the same process: what agy left running there lives on");
    const told = prompts().at(-1)!.prompt!;
    assert.doesNotMatch(told, /^Earlier in this conversation/);
    assert.match(told, /Google refused a file.*File docs\/locked\.pdf.*Do not open that file/s);
    // Healthy again: the turn after continues the fork and hears no note.
    const after = await serve(adapter, request(cwd, [...history, user("open a locked pdf"), user("info"), assistant(answer(next.text)), user("info")]));
    assert.equal(after.status, 200);
    assert.equal(binding(store, "main\0s-1")!.agySessionId, now.agySessionId);
    assert.doesNotMatch(prompts().at(-1)!.prompt!, /Google refused/);
  } finally {
    await pool.close();
  }
});

test("a file refused again is final, so nothing retries it in a loop; other give-ups keep the session", async () => {
  const { adapter, store, pool } = rig();
  const cwd = workdir();
  try {
    const messages = [user("open a locked pdf")];
    await serve(adapter, request(cwd, messages));
    const again = await serve(adapter, request(cwd, messages));
    assert.equal(again.status, 502);
    assert.equal(again.headers["x-should-retry"], "false");
    assert.deepEqual(binding(store, "main\0s-1")!.mediaRefused, { files: ["File docs/locked.pdf"], ran: [] }, "the next message still starts fresh");
    await serve(adapter, request(cwd, [user("tool then gave up")]), { who: { session: "s-2" } });
    assert.equal(binding(store, "main\0s-2")!.mediaRefused, undefined);
    // The person rewinds past the refused message in Claude Code (2026-12-23: still refused): it goes on too.
    const rewound = { session: "s-4" };
    const one = await serve(adapter, request(cwd, [user("info")]), { who: rewound });
    const kept = [user("info"), assistant(answer(one.text))];
    await serve(adapter, request(cwd, [...kept, user("open a locked pdf")]), { who: rewound });
    assert.equal((await serve(adapter, request(cwd, [...kept, user("info")]), { who: rewound })).status, 200);
    assert.equal(binding(store, "main\0s-4")!.agySessionId.endsWith("-fork"), true);
    // An agy that cannot fork replays the conversation into a fresh session.
    const who = { session: "s-3" };
    const hello = await serve(adapter, request(cwd, [user("info")]), { who });
    const history = [user("info"), assistant(answer(hello.text)), user("open a locked pdf")];
    await serve(adapter, request(cwd, history), { who });
    fs.writeFileSync(path.join(state, "fork-unavailable"), "");
    const replayed = await serve(adapter, request(cwd, [...history, user("info")]), { who });
    assert.equal(replayed.status, 200);
    assert.match(prompts().at(-1)!.prompt!, /^Earlier in this conversation.*Google refused a file/s);
  } finally {
    await pool.close();
  }
});

test("a held warning line followed by agy's give-up notice shows the warning and still fails the turn", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const streamed = await serve(adapter, request(cwd, [user("tool then warning then gave up")], { stream: true }));
    assert.equal(answer(streamed.text), "Editing a.ts.\n⚠ Note: the build is slow", "the warning, not the notice");
    const error = frames(streamed.text).find((f) => f.event === "error");
    assert.ok(error, "an in-stream error, not a finished reply");
    assert.match(JSON.stringify(error.data), /gave up after retrying.*may have partly run/);
    assert.equal(frames(streamed.text).some((f) => f.event === "message_stop"), false);
    const buffered = await serve(adapter, request(cwd, [user("tool then warning then gave up")]), { who: { session: "s-2" } });
    assert.equal(buffered.status, 429);
    assert.equal(buffered.outcome.requestSpecific, true);
    assert.equal(buffered.outcome.unwritten, undefined, "agy acted: final");
  } finally {
    await pool.close();
  }
});

test("a failure after agy only read and searched says nothing was changed and may be retried (audit 2026-12-11)", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const buffered = await serve(adapter, request(cwd, [user("read then break")]));
    assert.notEqual(buffered.status, 200);
    assert.doesNotMatch(buffered.text, /may have partly run/);
    assert.match(buffered.text, /had only read and searched before this, so nothing was changed\. Send your message again to retry\./);
    assert.notEqual(buffered.headers["x-should-retry"], "false", "a retry is safe");
    assert.match(buffered.outcome.note!, /agy had only read/);
    assert.deepEqual([true, true, true, true, false, false, false], ["edit", "execute", "delete", undefined, "read", "search", "fetch"].map(changesThings));
  } finally {
    await pool.close();
  }
});

test("the retry a read-only failure advertises runs: it is not refused as already handed to agy (red-team 2026-12-11)", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const json = request(cwd, [user("read then break")]);
    const first = await serve(adapter, json, { who: { session: "s-retry" } });
    assert.notEqual(first.status, 200);
    assert.match(first.text, /Send your message again to retry\./);
    // Claude Code's retry (or the person's resend) of the identical request.
    const again = await serve(adapter, json, { who: { session: "s-retry" } });
    assert.notEqual(again.status, 409, again.text);
    assert.doesNotMatch(again.outcome.note ?? "", /resent request/);
    assert.match(again.text, /had only read and searched before this/, "agy ran it again");
    // A failure after agy changed something still refuses the identical request.
    const changed = request(cwd, [user("tool then warning then error")]);
    await serve(adapter, changed, { who: { session: "s-retry-2" } });
    const refused = await serve(adapter, changed, { who: { session: "s-retry-2" } });
    assert.equal(refused.status, 409, refused.text);
  } finally {
    await pool.close();
  }
});

test("held warning text goes out before the error when the prompt then fails", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const streamed = await serve(adapter, request(cwd, [user("tool then warning then error")], { stream: true }));
    assert.equal(streamed.status, 200);
    assert.equal(answer(streamed.text), "Editing a.ts.\n⚠ Note: the build is slow");
    const at = frames(streamed.text).findIndex((f) => f.event === "error");
    assert.ok(at > 0, "an in-stream error");
    assert.ok(frames(streamed.text).slice(0, at).some((f) => f.event === "content_block_delta" && /build is slow/.test(JSON.stringify(f.data))), "the warning before the error");
    assert.match(JSON.stringify(frames(streamed.text)[at]!.data), /the model stream broke.*may have partly run/);
  } finally {
    await pool.close();
  }
});

test("plan mode runs agy in plan mode and denies its permission requests; otherwise auto, allowed and shown (R8)", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const planReminder = "<system-reminder>Plan mode is active. The user indicated that they do not want you to execute yet</system-reminder>";
    const planned = await serve(adapter, request(cwd, [{ role: "user", content: [{ type: "text", text: planReminder }, { type: "text", text: "hi" }] }]));
    assert.equal(info(planned.text).mode, "plan");
    const denied = await serve(adapter, request(cwd, [{ role: "user", content: [{ type: "text", text: planReminder }, { type: "text", text: "permission" }] }]), { who: { session: "s-2" } });
    assert.equal(agyLog().filter((e) => e.permission).at(-1)!.permission, "no");
    assert.match(progress(denied.text), /✗ denied: Write secret\.txt/);
    const allowed = await serve(adapter, request(cwd, [user("permission")]), { who: { session: "s-3" } });
    assert.equal(agyLog().filter((e) => e.permission).at(-1)!.permission, "yes", "allow once, never always");
    assert.match(progress(allowed.text), /✓ allowed: Write secret\.txt/);
    assert.doesNotMatch(answer(allowed.text), /allowed: Write/);
  } finally {
    await pool.close();
  }
});

test("plan mode lets agy look and write its own plan in its brain folder, refuses edits elsewhere and commands, and shows the plan's text", async () => {
  const brain = path.join(root, `brain-${++counter}`);
  process.env.RIPPLE_TEST_AGY_BRAIN = brain;
  const store = new BindingStore(bindingsFile(home));
  const pool = new AgyPool(store, { idleMs: FAST.idleMs!, maxIdle: FAST.maxIdle! });
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, log, pool, { timings: FAST, brain });
  const cwd = workdir();
  try {
    const planReminder = "<system-reminder>Plan mode is active. The user indicated that they do not want you to execute yet</system-reminder>";
    const planned = await serve(adapter, request(cwd, [{ role: "user", content: [{ type: "text", text: planReminder }, { type: "text", text: "plan artifact" }] }], { stream: true }));
    assert.equal(planned.status, 200, planned.text);
    const outcomes = (agyLog().find((e) => "planOutcomes" in e) as unknown as { planOutcomes: Record<string, string> }).planOutcomes;
    assert.deepEqual(outcomes, { read: "yes", artifact: "yes", escape: "no", project: "no", command: "no" });
    assert.equal(answer(planned.text).split("Plan ready:")[0], "# Implementation Plan\n\n1. Read a.ts\n2. Fix the bug\n\n", "the plan's own text is in the reply, before agy's link");
    assert.match(progress(planned.text), /✗ denied: Edit a\.ts/);
    // The same scenario outside plan mode: every request is allowed, and the plan is shown all the same.
    const auto = await serve(adapter, request(cwd, [user("plan artifact")]), { who: { session: "s-2" } });
    assert.deepEqual((agyLog().filter((e) => "planOutcomes" in e).at(-1) as unknown as { planOutcomes: Record<string, string> }).planOutcomes, { read: "yes", artifact: "yes", escape: "yes", project: "yes", command: "yes" });
    assert.match(answer(auto.text), /^# Implementation Plan/);
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("plan mode judges an edit by the real path: a link inside the brain folder into a project is refused", { skip: process.platform === "win32" }, () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "cr-plan-brain-"));
  try {
    const realBrain = path.join(base, "real-brain");
    const project = path.join(base, "project");
    fs.mkdirSync(path.join(realBrain, "s1"), { recursive: true });
    fs.mkdirSync(project);
    // agy's brain reached through a linked home folder (~/.gemini a link) still counts as the brain.
    const brain = path.join(base, "brain");
    fs.symlinkSync(realBrain, brain);
    fs.symlinkSync(project, path.join(realBrain, "s1", "escape"));
    fs.symlinkSync(path.join(project, "missing.ts"), path.join(realBrain, "s1", "dangling.ts"));
    const edit = (file: string) => planModeAllows({ kind: "edit", rawInput: { TargetFile: file } }, brain);
    assert.equal(edit(path.join(brain, "s1", "implementation_plan.md")), true, "a new file in the brain");
    assert.equal(edit(path.join(brain, "s1", "new", "deeper", "notes.md")), true, "a new file in a new folder of the brain");
    assert.equal(edit(path.join(brain, "s1", "escape", "a.ts")), false, "through a link into the project");
    assert.equal(edit(path.join(brain, "s1", "escape", "new", "b.ts")), false, "a new folder behind that link");
    assert.equal(edit(path.join(brain, "s1", "dangling.ts")), false, "a dangling link that would write into the project");
    assert.equal(edit(path.join(brain, "s1", "..", "..", "project", "a.ts")), false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("agy refusing auto mode (no terminal sandbox) runs the turn in accept-edits instead of failing it, and is not asked again", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  fs.writeFileSync(path.join(state, "no-auto"), "");
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]));
    assert.equal(first.status, 200, first.text);
    assert.equal(info(first.text).mode, "accept-edits");
    const second = await serve(adapter, request(cwd, [user("hello"), assistant(answer(first.text)), user("permission")]));
    assert.equal(second.status, 200, second.text);
    assert.equal(agyLog().filter((e) => e.permission).at(-1)!.permission, "yes", "still allowed as in auto");
    assert.deepEqual(agyLog().filter((e) => e.method === "session/set_mode").map((e) => e.modeId), ["auto", "accept-edits"], "auto is not asked again on the warm session");
  } finally {
    await pool.close();
  }
});

test("what agy does is shown as progress lines between its text, never as output dumps", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const failed = await serve(adapter, request(cwd, [user("tool fail")], { stream: true }));
    assert.equal(progress(failed.text), "▶ Run npm test\n✗ Run npm test: exit 1: boom", "consecutive lines share one thinking block, one per line, no quoting");
    assert.equal(answer(failed.text), "Tests failed.");
    assert.deepEqual(assertBlocksWellFormed(failed.text), ["thinking", "text"]);
    const buffered = JSON.parse((await serve(adapter, request(cwd, [user("tool fail")]), { who: { session: "s-4" } })).text) as { content: unknown[] };
    assert.deepEqual(buffered.content, [{ type: "thinking", thinking: "▶ Run npm test\n✗ Run npm test: exit 1: boom", signature: "" }, { type: "text", text: "Tests failed." }]);
    const mixed = await serve(adapter, request(cwd, [user("text tool text")], { stream: true }), { who: { session: "s-5" } });
    assert.deepEqual(assertBlocksWellFormed(mixed.text), ["text", "thinking", "text", "thinking"]);
    assert.equal(answer(mixed.text), "First.Second.", "the answer holds no progress");
    assert.equal(progress(mixed.text), "📖 Read a.ts\n▶ Run ls\n✎ Edit a.ts");
    const mixedBuffered = JSON.parse((await serve(adapter, request(cwd, [user("text tool text")]), { who: { session: "s-6" } })).text) as { content: { type: string }[] };
    assert.deepEqual(mixedBuffered.content.map((b) => b.type), ["text", "thinking", "text", "thinking"]);
    const tool = await serve(adapter, request(cwd, [user("tool")]), { who: { session: "s-2" } });
    assert.doesNotMatch(answer(tool.text), /long output/);
    const plan = await serve(adapter, request(cwd, [user("plan steps")]), { who: { session: "s-3" } });
    assert.equal(progress(plan.text), "Plan:\n☑ Read the files\n☐ Write the fix");
    assert.equal(answer(plan.text), "planned");
  } finally {
    await pool.close();
  }
});

test("a main turn's current step is one live line for its session, replaced as agy moves on and gone when the turn ends", async () => {
  // What the mod's band reads (`/api/requests?session=` `live`): the step now, never a list.
  class Recorder extends AgentProgress {
    readonly seen: { session: string; line: string | null; step?: StepInfo }[] = [];
    override set(session: string, line: string, owner: object, step?: StepInfo): void {
      super.set(session, line, owner, step);
      this.seen.push({ session, line: this.get(session)?.line ?? null, ...(step ? { step } : {}) });
    }
    /** Logged only when a line actually goes. */
    override clear(session: string, owner: object): void {
      const had = this.get(session);
      super.clear(session, owner);
      if (had && !this.get(session)) this.seen.push({ session, line: null });
    }
  }
  const recorder = new Recorder();
  const store = new BindingStore(bindingsFile(home));
  const pool = new AgyPool(store, { idleMs: FAST.idleMs!, maxIdle: FAST.maxIdle! });
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, log, pool, { timings: FAST, progress: recorder });
  const cwd = workdir();
  try {
    // Another session's running turn keeps its own line throughout.
    const other = {};
    recorder.set("s-other", "▶ Run make", other);
    recorder.seen.length = 0;
    const mixed = await serve(adapter, request(cwd, [user("text tool text")], { stream: true }), { who: { session: "s-live" } });
    assert.equal(answer(mixed.text), "First.Second.");
    const lines = recorder.seen.filter((s) => s.session === "s-live").map((s) => s.line);
    // Each tool replaces the last and the step is cleared when it completes (no "✓ …" form); the answer's own text takes any line away too.
    assert.deepEqual(lines, ["📖 Read a.ts", null, "▶ Run ls", null, "✎ Edit a.ts", null]);
    // The structured step: kind, the file's base name (never the path) or the title, no summary here.
    assert.deepEqual(recorder.seen.filter((s) => s.session === "s-live" && s.step).map((s) => s.step), [
      { kind: "read", target: "a.ts" }, { kind: "execute", target: "Run ls" }, { kind: "edit", target: "Edit a.ts" },
    ]);
    assert.equal(recorder.get("s-live"), undefined, "gone when the turn ends");
    assert.equal(recorder.get("s-other")?.line, "▶ Run make", "another session's line is untouched");
    // agy's own summary is the step when it gave one, else the command is shortened; the thinking block keeps the full title.
    recorder.seen.length = 0;
    const summarised = await serve(adapter, request(cwd, [user("tool summaries")], { stream: true }), { who: { session: "s-sum" } });
    assert.deepEqual(recorder.seen.filter((s) => s.session === "s-sum").map((s) => s.line), [
      "▶ Check the December totals", null,
      "▶ uv run -q --with pandas python -I check_dec.py", null,
      "▶ Build the project", null,
    ]);
    assert.deepEqual(recorder.seen.filter((s) => s.session === "s-sum" && s.step).map((s) => s.step), [
      { kind: "execute", target: "uv run -q --with pandas python -I check_dec.py", summary: "Check the December totals" },
      { kind: "execute", target: "uv run -q --with pandas python -I check_dec.py" },
      { kind: "execute", target: "make build", summary: "Build the project" },
    ]);
    assert.equal(progress(summarised.text).split("\n")[0], "▶ /opt/homebrew/bin/uv run -q --with pandas python -I /Users/me/.gemini/brain/x/check_dec.py");
    assert.match(progress(summarised.text), /\n✗ \/usr\/bin\/make build: exit 2: boom$/);
    // A plan stands for its first unfinished entry.
    recorder.seen.length = 0;
    await serve(adapter, request(cwd, [user("plan steps")]), { who: { session: "s-plan" } });
    assert.deepEqual(recorder.seen.filter((s) => s.session === "s-plan").map((s) => s.line), ["☐ Write the fix", null]);
    assert.deepEqual(recorder.seen.find((s) => s.session === "s-plan")?.step, { kind: "plan", target: "Write the fix" });
    // A worker's turn and a compaction leave the band's line alone.
    recorder.seen.length = 0;
    await serve(adapter, request(cwd, [user("tool")]), { who: { session: "s-live", agentId: "a-1", conversation: "s-live:a-1" } });
    await serve(adapter, request(cwd, [user("tool")]), { who: { session: "s-live", compaction: true } });
    assert.deepEqual(recorder.seen, []);
  } finally {
    await pool.close();
  }
});

test("a step line goes when its tool completes or fails, not when agy next writes", async () => {
  // `npm test` finishes, then agy reasons silently: the band must not keep showing the command.
  const times: { line: string | null; at: number }[] = [];
  class Recorder extends AgentProgress {
    override set(session: string, line: string, owner: object): void {
      super.set(session, line, owner);
      times.push({ line, at: Date.now() });
    }
    override clear(session: string, owner: object): void {
      const had = this.get(session);
      super.clear(session, owner);
      if (had && !this.get(session)) times.push({ line: null, at: Date.now() });
    }
  }
  const store = new BindingStore(bindingsFile(home));
  const pool = new AgyPool(store, { idleMs: FAST.idleMs!, maxIdle: FAST.maxIdle! });
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, log, pool, { timings: FAST, progress: new Recorder() });
  const cwd = workdir();
  try {
    for (const scenario of ["tool then think", "tool fail"]) {
      times.length = 0;
      await serve(adapter, request(cwd, [user(scenario)], { stream: true }), { who: { session: `s-${scenario}` } });
      const shown = times.find((t) => t.line?.startsWith("▶ Run npm test"));
      // Cleared once its tool completes or fails (the app's own thinking state shows then); never a "✓ …" or "✗ …" step.
      const gone = times.find((t) => t.line === null);
      assert.ok(shown && gone, `${scenario}: the step is shown and then cleared`);
      assert.equal(times.filter((t) => t.line?.startsWith("✓ ") || t.line?.startsWith("✗ ")).length, 0, `${scenario}: no done or failed form`);
      if (scenario === "tool then think") assert.ok(Date.now() - gone.at >= 300, "cleared when the tool completed, 600 ms before agy's answer");
    }
  } finally {
    await pool.close();
  }
});

test("an idle agy whose commands still run in the background (a dev server) is kept past the idle window, up to its bound", async () => {
  const { adapter, pool } = rig({ idleMs: 200, backgroundMs: 900 });
  const cwd = workdir();
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const pidOf = (prompt: string): number => agyLog().find((e) => e.prompt === prompt)!.pid;
  try {
    await serve(adapter, request(cwd, [user("hello")]), { who: { session: "s-plain" } });
    await serve(adapter, request(cwd, [user("dev server")]), { who: { session: "s-dev" } });
    await serve(adapter, request(cwd, [user("async command")]), { who: { session: "s-async" } });
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(alive(pidOf("hello")), false, "a plain idle session goes after the idle window");
    assert.equal(alive(pidOf("dev server")), true, "a daemon keeps its agy");
    assert.equal(alive(pidOf("async command")), true, "so does a command that went on past its wait");
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(alive(pidOf("dev server")), false, "but not past the bound");
  } finally {
    await pool.close();
  }
});

test("a finished command leaves its exit code and last few output lines in the thinking block, never in the live step", async () => {
  const steps: (string | null)[] = [];
  class Recorder extends AgentProgress {
    override set(session: string, line: string, owner: object, step?: StepInfo): void {
      super.set(session, line, owner, step);
      steps.push(line);
    }
  }
  const store = new BindingStore(bindingsFile(home));
  const pool = new AgyPool(store, { idleMs: FAST.idleMs!, maxIdle: FAST.maxIdle! });
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, log, pool, { timings: FAST, progress: new Recorder() });
  const cwd = workdir();
  try {
    const served = await serve(adapter, request(cwd, [user("command output")], { stream: true }));
    assert.equal(progress(served.text), [
      "▶ npm test", "↳ exit 0: npm test", "  line3", "  line4", "  line5", "  line6", "  # pass 12",
      "▶ /usr/bin/make build", "✗ /usr/bin/make build", "↳ exit 2: make build", "  compiling", "  error: boom",
      "📖 Read a.ts",
    ].join("\n"), "the last five non-empty lines, trimmed; a read's output is not shown");
    assert.deepEqual(steps, ["▶ npm test", "▶ make build", "📖 Read a.ts"]);
    assert.equal(answer(served.text), "ran");
  } finally {
    await pool.close();
  }
});

test("agy's update_steps task list is a checklist whose live step is the entry in progress, never a tool line", async () => {
  const lines: { line: string | null; step?: StepInfo }[] = [];
  class Recorder extends AgentProgress {
    override set(session: string, line: string, owner: object, step?: StepInfo): void {
      super.set(session, line, owner, step);
      lines.push({ line, ...(step ? { step } : {}) });
    }
    override clear(session: string, owner: object): void {
      const had = this.get(session);
      super.clear(session, owner);
      if (had && !this.get(session)) lines.push({ line: null });
    }
  }
  const store = new BindingStore(bindingsFile(home));
  const pool = new AgyPool(store, { idleMs: FAST.idleMs!, maxIdle: FAST.maxIdle! });
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, log, pool, { timings: FAST, progress: new Recorder() });
  const cwd = workdir();
  try {
    const served = await serve(adapter, request(cwd, [user("update steps")], { stream: true }));
    assert.equal(progress(served.text), "Plan:\n☑ Read the files\n☐ Write the fix\n☐ Run the tests\n✎ Edit a.ts\nPlan:\n☑ Read the files\n☑ Write the fix\n☑ Run the tests");
    assert.doesNotMatch(served.text, /update_steps/);
    assert.deepEqual(lines[0], { line: "☐ Run the tests", step: { kind: "plan", target: "Run the tests" } }, "the entry in progress, not the first unchecked one");
    assert.equal(answer(served.text), "stepped");
    // The step in progress moves from one open entry to another: the checklist reads the same and is
    // not repeated, but the live step follows.
    lines.length = 0;
    const moved = await serve(adapter, request(cwd, [user("update steps moved")], { stream: true }), { who: { session: "s-moved" } });
    assert.equal(progress(moved.text), "Plan:\n☑ Read the files\n☐ Write the fix\n☐ Run the tests");
    assert.deepEqual(lines.filter((l) => l.line).map((l) => l.step?.target), ["Run the tests", "Write the fix"]);
  } finally {
    await pool.close();
  }
});

/** A rig whose band steps are recorded: each set as `kind:target`, each clear as null. */
function liveRig() {
  const steps: (string | null)[] = [];
  class Recorder extends AgentProgress {
    override set(session: string, line: string, owner: object, step?: StepInfo): void {
      super.set(session, line, owner, step);
      steps.push(step ? `${step.kind}:${step.target ?? ""}` : line);
    }
    override clear(session: string, owner: object): void {
      const had = this.get(session);
      super.clear(session, owner);
      if (had && !this.get(session)) steps.push(null);
    }
  }
  const store = new BindingStore(bindingsFile(home));
  const pool = new AgyPool(store, { idleMs: FAST.idleMs!, maxIdle: FAST.maxIdle! });
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, log, pool, { timings: FAST, progress: new Recorder() });
  return { adapter, pool, steps };
}

test("between tools the live step falls back to the plan's entry in progress, until the answer's text starts", async () => {
  const { adapter, pool, steps } = liveRig();
  const cwd = workdir();
  try {
    const served = await serve(adapter, request(cwd, [user("steps between tools")], { stream: true }));
    assert.deepEqual(steps, [
      "plan:Read the files",
      "read:a.ts", "plan:Read the files", // the read settled: back to the entry in progress, not blank
      "plan:Write the fix",
      "edit:a.ts", null, "plan:Write the fix", // a failed tool falls back too
      null, // the answer's text ends the base step
      "read:b.ts", null, // no plan left and no thought: cleared as before
    ]);
    assert.equal(answer(served.text), "fixed");
  } finally {
    await pool.close();
  }
});

test("agy's plan shown as answer text ends the base step: a tool settling after it does not bring the old entry back", async () => {
  const { adapter, pool, steps } = liveRig();
  const cwd = workdir();
  try {
    const served = await serve(adapter, request(cwd, [user("steps then plan text")], { stream: true }));
    assert.ok(answer(served.text).startsWith("# The plan"), "the plan is answer text");
    const after = steps.slice(steps.findIndex((one) => one?.startsWith("edit:")) + 1);
    assert.ok(!after.includes("plan:Read the files"), `no old entry after the plan's text: ${JSON.stringify(steps)}`);
    assert.deepEqual(after.filter((one) => one !== null), ["read:b.ts"]);
  } finally {
    await pool.close();
  }
});

test("with no plan, between tools the live step is the first sentence of agy's latest thought", async () => {
  const { adapter, pool, steps } = liveRig();
  const cwd = workdir();
  try {
    const served = await serve(adapter, request(cwd, [user("thoughts between tools")], { stream: true }));
    const long = thoughtStep("**Weighing the options** with a very long opening sentence that runs on and on past eighty characters without a stop", false)!;
    assert.deepEqual(steps, [
      "thought:Looking at how the router reads its config.", // only once the sentence ended
      "read:config.ts", "thought:Looking at how the router reads its config.", // the tool settled: the thought before it
      `thought:${long}`, // agy's next thought replaces it as it streams
      "read:b.ts", `thought:${long}`,
      null,
    ]);
    assert.equal(answer(served.text), "done");
    // The thought is in the thinking block as before, never in the answer.
    assert.match(progress(served.text), /Looking at how the router reads its config\. Then the tests\./);
  } finally {
    await pool.close();
  }
});

test("a thought step is agy's first sentence, whitespace and emphasis dropped, cut at a word to 80", () => {
  assert.equal(thoughtStep("  Looking at\n the config.  Then more.", false), "Looking at the config.");
  assert.equal(thoughtStep("Looking at the con", false), undefined, "a sentence still streaming is not shown");
  assert.equal(thoughtStep("Looking at the con", true), "Looking at the con", "a settled one is");
  assert.equal(thoughtStep("**Checking routes.** Then tests.", false), "Checking routes.");
  assert.equal(thoughtStep("", true), undefined);
  const long = thoughtStep(`${"word ".repeat(30)}end.`, false)!;
  assert.ok(long.endsWith("…") && [...long].length <= THOUGHT_STEP_MAX && !/\s…$/.test(long), long);
  assert.equal(thoughtStep("v1.2 is out. Next.", false), "v1.2 is out.", "a dot inside a word is not a sentence's end");
});

test("a step line is a plan's first open entry, else the batch's last line", () => {
  assert.equal(stepLine(["▶ Run ls"]), "▶ Run ls");
  assert.equal(stepLine(["Plan:", "☑ Read", "☐ Fix", "☐ Test"]), "☐ Fix");
  assert.equal(stepLine(["Plan:", "☑ Read", "☑ Fix"]), "☑ Fix");
  assert.equal(stepLine([]), undefined);
  const progress = new AgentProgress();
  const a = {}, b = {};
  progress.set("s", "▶ one", a);
  progress.set("s", "▶ two", b);
  progress.clear("s", a);
  assert.equal(progress.get("s")?.line, "▶ two", "an earlier turn's end does not clear a later turn's line");
  progress.clear("s", b);
  assert.equal(progress.get("s"), undefined);
});

test("a worker turn's step, tools and live usage are kept by session and agent id, apart from the band's line (2026-12-17)", () => {
  const progress = new AgentProgress();
  const turn = {};
  let usage = { input: 5, cached: 100, output: 0 };
  progress.workerBegin("s", "agent-1", turn, () => usage);
  progress.workerStep("s", "agent-1", turn, { line: "▶ Run ls", step: { kind: "execute", target: "ls" } });
  progress.workerTools("s", "agent-1", turn, 1);
  assert.equal(progress.get("s"), undefined, "the band's line is untouched");
  const running = progress.workers("s")!["agent-1"]!;
  assert.equal(running.line, "▶ Run ls");
  assert.deepEqual(running.step, { kind: "execute", target: "ls" });
  assert.equal(running.tools, 1);
  assert.deepEqual(running.usage, { input: 5, cached: 100, output: 0 });
  assert.equal(running.ended, undefined);
  // agy writes: the step goes, the card says it writes, and the usage is read at each poll.
  progress.workerWriting("s", "agent-1", turn);
  usage = { input: 5, cached: 100, output: 40 };
  const writing = progress.workers("s")!["agent-1"]!;
  assert.equal(writing.line, undefined);
  assert.equal(writing.writing, true);
  assert.equal(writing.usage?.output, 40);
  // A clear while it writes leaves the writing mark; a new step replaces it.
  progress.workerStep("s", "agent-1", turn, null);
  assert.equal(progress.workers("s")!["agent-1"]!.writing, true);
  progress.workerStep("s", "agent-1", turn, { line: "✎ Edit a.ts", step: { kind: "edit", target: "a.ts" } });
  assert.equal(progress.workers("s")!["agent-1"]!.writing, undefined);
  // Another turn's calls (an earlier, replaced request) change nothing.
  progress.workerTools("s", "agent-1", {}, 9);
  progress.workerEnd("s", "agent-1", {});
  assert.equal(progress.workers("s")!["agent-1"]!.tools, 1);
  assert.equal(progress.workers("s")!["agent-1"]!.ended, undefined);
  // Only the session asked for, never another's.
  progress.workerBegin("s2", "agent-2", {});
  assert.deepEqual(Object.keys(progress.workers("s")!), ["agent-1"]);
  assert.equal(progress.workers("nobody"), undefined);
  // The end: step, writing and usage go at once; the tool count stays, marked ended, and later calls do nothing.
  progress.workerEnd("s", "agent-1", turn);
  const ended = progress.workers("s")!["agent-1"]!;
  assert.deepEqual({ tools: ended.tools, ended: ended.ended, line: ended.line, step: ended.step, writing: ended.writing, usage: ended.usage }, { tools: 1, ended: true, line: undefined, step: undefined, writing: undefined, usage: undefined });
  progress.workerStep("s", "agent-1", turn, { line: "late" });
  assert.equal(progress.workers("s")!["agent-1"]!.line, undefined, "an ended turn takes no step");
  // A new turn of the same agent replaces it, with a new turn id and tools from 0.
  const next = {};
  progress.workerBegin("s", "agent-1", next);
  const again = progress.workers("s")!["agent-1"]!;
  assert.notEqual(again.turn, ended.turn);
  assert.equal(again.tools, 0);
  // An ended turn is dropped once WORKER_ENDED_MS passed.
  progress.workerEnd("s", "agent-1", next);
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + WORKER_ENDED_MS + 1;
    assert.equal(progress.workers("s"), undefined);
  } finally { Date.now = realNow; }
});

test("a worker's agy turn reports its step, agy's tool calls and the usage its end would tell, and only its tool count once over (2026-12-17)", async () => {
  type Seen = { tools: number; line?: string; writing?: true; usage?: { input: number; cached: number; output: number }; ended?: true };
  class Recorder extends AgentProgress {
    readonly seen: Seen[] = [];
    private note(session: string, agent: string): void {
      const now = this.workers(session)?.[agent];
      if (now) this.seen.push({ tools: now.tools, ...(now.line !== undefined ? { line: now.line } : {}), ...(now.writing ? { writing: now.writing } : {}), ...(now.usage ? { usage: now.usage } : {}), ...(now.ended ? { ended: now.ended } : {}) });
    }
    override workerStep(session: string, agent: string, owner: object, now: { line: string; step?: StepInfo } | null): void { super.workerStep(session, agent, owner, now); this.note(session, agent); }
    override workerWriting(session: string, agent: string, owner: object): void { super.workerWriting(session, agent, owner); this.note(session, agent); }
    override workerTools(session: string, agent: string, owner: object, tools: number): void { super.workerTools(session, agent, owner, tools); this.note(session, agent); }
  }
  const recorder = new Recorder();
  const store = new BindingStore(bindingsFile(home));
  const pool = new AgyPool(store, { idleMs: FAST.idleMs!, maxIdle: FAST.maxIdle! });
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, log, pool, { timings: FAST, progress: recorder });
  const cwd = workdir();
  try {
    const served = await serve(adapter, request(cwd, [user("text tool text")], { stream: true }), { who: { session: "s-w", agentId: "agent-7", conversation: "s-w:agent-7" } });
    assert.equal(answer(served.text), "First.Second.");
    assert.equal(recorder.get("s-w"), undefined, "the band's line never shows a worker's step");
    // agy's three tools counted once each, in order; its text in between reads as writing.
    const tools = recorder.seen.map((s) => s.tools);
    assert.ok(tools.every((n, i) => i === 0 || n >= tools[i - 1]!), `never counts down: ${tools.join(",")}`);
    assert.equal(tools.at(-1), 3);
    // What the card shows in turn, each change once: writing, each tool, writing again, the last tool.
    const shown = recorder.seen.map((s) => s.line ?? (s.writing ? "writing" : "")).filter((line, i, all) => line && line !== all[i - 1]);
    assert.deepEqual(shown, ["writing", "📖 Read a.ts", "▶ Run ls", "writing", "✎ Edit a.ts"]);
    // The live usage is the end's rule on the text so far: "First." is 2 tokens of output once written.
    const atRead = recorder.seen.find((s) => s.line === "📖 Read a.ts")!;
    assert.equal(atRead.usage?.output, Math.ceil("First.".length / 4));
    assert.ok(atRead.usage!.input + atRead.usage!.cached > 0, "the request's own size until agy reports its context");
    // Once over: no step, writing or usage; agy's tool count stays, marked ended.
    const ended = recorder.workers("s-w")!["agent-7"]!;
    assert.deepEqual({ tools: ended.tools, ended: ended.ended, line: ended.line, writing: ended.writing, usage: ended.usage }, { tools: 3, ended: true, line: undefined, writing: undefined, usage: undefined });
  } finally {
    await pool.close();
  }
});

test("usage is agy's own; message_start carries the session's last known context use (R10b)", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("usage")], { stream: true }));
    const start1 = frames(first.text).find((f) => f.event === "message_start")!.data.message as { usage: { input_tokens: number } };
    assert.equal(start1.usage.input_tokens, 0, "a fresh session starts small");
    const delta = frames(first.text).find((f) => f.event === "message_delta")!.data.usage;
    const out = Math.ceil(answer(first.text).length / 4);
    // The context size (agy's used), not the turn's spend: what this turn handed agy ("usage", 2 tokens)
    // as fresh input, the rest as a cache read, so Claude Code's cost record does not bill the whole
    // conversation as new input every turn.
    assert.deepEqual(delta, { input_tokens: 2, output_tokens: out, cache_read_input_tokens: 5000 - out - 2, cache_creation_input_tokens: 0 });
    assert.deepEqual(first.outcome.usage, { input: 4000, cached: 900, output: 30 }, "the proxy keeps agy's real totals");
    assert.match(first.outcome.note, /in=4000 cached=900 out=30 ctx=5000$/);
    const second = await serve(adapter, request(cwd, [user("usage"), assistant(answer(first.text)), user("next")], { stream: true }));
    const start2 = frames(second.text).find((f) => f.event === "message_start")!.data.message as { usage: { input_tokens: number } };
    assert.equal(start2.usage.input_tokens, 5000);
  } finally {
    await pool.close();
  }
});

test("a turn whose agy calls add up to millions of tokens tells the client the context size, streamed and buffered", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const real = { input: 195140, cached: 3522262, output: 29732 };
    const streamed = await serve(adapter, request(cwd, [user("big turn")], { stream: true }));
    // "twelve chars" is 12 characters: 3 output tokens; the context agy reported is 12000.
    // "big turn" handed (2 tokens) is fresh input; the rest of the 11997 is the conversation agy holds.
    const expected = { input_tokens: 2, output_tokens: 3, cache_read_input_tokens: 11995, cache_creation_input_tokens: 0 };
    assert.deepEqual(frames(streamed.text).find((f) => f.event === "message_delta")!.data.usage, expected);
    assert.deepEqual(streamed.outcome.usage, real, "stats keep the real totals");
    assert.match(streamed.outcome.note, /in=195140 cached=3522262 out=29732 ctx=12000$/);
    assert.deepEqual(assertBlocksWellFormed(streamed.text), ["thinking", "text"]);
    const buffered = JSON.parse((await serve(adapter, request(cwd, [user("big turn")]), { who: { session: "s-2" } })).text) as { usage: unknown };
    assert.deepEqual(buffered.usage, expected);
    // No usage_update (an older agy): an estimate of the text agy is handed (18 characters: 5 tokens) plus the answer's.
    const json = request(cwd, [user("big turn no report")]);
    const silent = await serve(adapter, json, { who: { session: "s-3" } });
    const usage = (JSON.parse(silent.text) as { usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number } }).usage;
    assert.equal(usage.output_tokens, 3);
    assert.equal(usage.input_tokens, 5);
    assert.ok(usage.cache_read_input_tokens === 0);
  } finally {
    await pool.close();
  }
});

/** A rig whose agy keeps conversation databases (the fixture writes them as agy 1.5.27 does), with the turn's calls collected. */
function callRig() {
  const conversations = path.join(root, `conversations-${++counter}`);
  process.env.RIPPLE_TEST_AGY_CONVERSATIONS = conversations;
  const pool = new AgyPool(new BindingStore(bindingsFile(home)), { idleMs: 60_000, maxIdle: 8 });
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, log, pool, { timings: { ...FAST, callPollMs: 30 }, conversations });
  const calls: AgyCall[] = [];
  const who = (session = "s-1", extra: AgentRequest = {}): AgentRequest => ({ session, ...extra, onCall: (call) => calls.push(call) });
  return { adapter, pool, calls, who, close: async () => { delete process.env.RIPPLE_TEST_AGY_CONVERSATIONS; await pool.close(); } };
}

test("agy's own /compact that gave no summary is counted once: its call's row, never again on the compaction's own row", async () => {
  const r = callRig();
  const cwd = workdir();
  try {
    const first = await serve(r.adapter, request(cwd, [user("hello")]), { who: r.who() });
    fs.writeFileSync(path.join(state, "compact-no-summary"), "");
    fs.writeFileSync(path.join(state, "compact-calls"), "");
    const compact = await serve(r.adapter, request(cwd, [user("hello"), assistant(answer(first.text)), user(COMPACT_INSTRUCTION)]), { who: r.who("s-1", { compaction: true }) });
    assert.equal(compact.status, 200, compact.text);
    assert.match(compact.outcome.note, /agy's own \/compact in the conversation's session gave no summary/);
    assert.deepEqual(r.calls.map((c) => [c.input, c.cached, c.output]), [[3613, 12120, 538]], "the /compact's call has its row");
    // The throwaway that wrote the summary reported 12 in, 2 out and no calls: that is all its row carries.
    assert.deepEqual(compact.outcome.usage, { input: 12, cached: 0, output: 2 });
  } finally {
    await r.close();
  }
});

test("each model call agy made in a turn is reported once; the turn keeps agy's totals for display and no usage of its own", async () => {
  const r = callRig();
  const cwd = workdir();
  try {
    const first = await serve(r.adapter, request(cwd, [user("calls")], { stream: true }), { who: r.who() });
    assert.equal(first.status, 200);
    assert.deepEqual(r.calls.map((c) => [c.n, c.model, c.input, c.cached, c.output]), [[1, "gemini-4-neon", 100, 0, 7], [2, "gemini-4-neon", 20, 120, 13]]);
    assert.deepEqual(first.outcome.calls, { n: 2, total: { input: 120, cached: 120, output: 20 } });
    assert.equal(first.outcome.usage, undefined, "nothing left over for the turn's own row");
    assert.match(first.outcome.note, /in=120 cached=120 out=20 calls=2 ctx=260$/);
    // The warm second turn reports only its own calls, not the first turn's again.
    const second = await serve(r.adapter, request(cwd, [user("calls"), assistant(answer(first.text)), user("calls two models")], { stream: true }), { who: r.who() });
    assert.match(second.outcome.note, /warm session/);
    assert.deepEqual(r.calls.slice(2).map((c) => [c.n, c.model, c.input]), [[1, "gemini-4-neon", 100], [2, "gemini-4-hydrogen", 20]]);
    assert.ok(r.calls[2]!.step > r.calls[1]!.step);
    // A worker's turn is reported the same way.
    await serve(r.adapter, request(cwd, [user("calls")]), { who: r.who("s-1", { agentId: "agent-1", conversation: "c".repeat(32) }) });
    assert.equal(r.calls.length, 6);
  } finally {
    await r.close();
  }
});

test("a turn whose calls cannot all be read keeps what they missed on its own row; one with none readable keeps agy's totals", async () => {
  const r = callRig();
  const cwd = workdir();
  try {
    const partial = await serve(r.adapter, request(cwd, [user("calls partial")]), { who: r.who("s-p") });
    assert.deepEqual(r.calls.map((c) => c.input), [100], "the call before the unreadable row stands");
    assert.deepEqual(partial.outcome.calls, { n: 1, total: { input: 120, cached: 120, output: 20 } });
    assert.deepEqual(partial.outcome.usage, { input: 20, cached: 120, output: 13 });
    const garbage = await serve(r.adapter, request(cwd, [user("calls garbage")]), { who: r.who("s-g") });
    assert.equal(r.calls.length, 1);
    assert.equal(garbage.outcome.calls, undefined);
    assert.deepEqual(garbage.outcome.usage, { input: 120, cached: 120, output: 20 }, "the fallback: the turn's row as before");
    // No database at all for the session (agy keeps it elsewhere): the turn is one row with agy's totals.
    delete process.env.RIPPLE_TEST_AGY_CONVERSATIONS;
    const none = await serve(r.adapter, request(cwd, [user("calls")]), { who: r.who("s-n") });
    assert.equal(none.outcome.calls, undefined);
    assert.deepEqual(none.outcome.usage, { input: 120, cached: 120, output: 20 });
  } finally {
    await r.close();
  }
});

test("a cancelled turn keeps the tokens of its interrupted call: it is reported with the finished one and the turn's row totals both", async () => {
  const r = callRig();
  const cwd = workdir();
  try {
    const gone = await serve(r.adapter, request(cwd, [user("calls cancelled")], { stream: true }), { who: r.who("s-c"), abortAfterMs: 600 });
    assert.equal(gone.outcome.status, 0);
    assert.deepEqual(r.calls.map((c) => [c.n, c.input, c.output, c.interrupted === true]), [[1, 100, 7, false], [2, 21202, 546, true]]);
    assert.deepEqual(gone.outcome.calls, { n: 2, total: { input: 21302, cached: 0, output: 553 } });
    assert.equal(gone.outcome.usage, undefined, "agy reports no totals for a cancelled prompt, so nothing is left over");
  } finally {
    await r.close();
  }
});

test("a warm turn agy does not report is not shown as the previous turn's size; images and Claude Code's own request do not inflate the estimate", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("usage")], { stream: true }));
    const out1 = Math.ceil(answer(first.text).length / 4);
    const u1 = frames(first.text).find((f) => f.event === "message_delta")!.data.usage as { input_tokens: number; cache_read_input_tokens: number };
    assert.equal(u1.input_tokens + u1.cache_read_input_tokens + out1, 5000);
    // The second turn is warm and agy sends no usage_update: the 5000 agy reported last turn plus the
    // 4 characters handed now (1 token), never 5000 again as this turn's own figure.
    const second = await serve(adapter, request(cwd, [user("usage"), assistant(answer(first.text)), user("next")], { stream: true }));
    assert.match(second.outcome.note, /warm session/);
    const delta = frames(second.text).find((f) => f.event === "message_delta")!.data.usage as { input_tokens: number; output_tokens: number; cache_read_input_tokens: number };
    assert.equal(delta.input_tokens + delta.cache_read_input_tokens, 5001);
    assert.equal(delta.input_tokens, 1, "only what was handed now is fresh");
    assert.ok(delta.input_tokens + delta.cache_read_input_tokens + delta.output_tokens > 5000, "the conversation grew; the old figure is not repeated");
    // A screenshot turn: 4 MB of base64 and a large system prompt are Claude Code's, not agy's. One image is 1500 tokens.
    const shot = request(cwd, [{ role: "user", content: [{ type: "text", text: "big turn no report" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(4_000_000) } }] }], { system: [...(request(cwd, []).system as unknown[]), { type: "text", text: "s".repeat(400_000) }] });
    const imaged = await serve(adapter, shot, { who: { session: "s-img" } });
    const usage = (JSON.parse(imaged.text) as { usage: { input_tokens: number } }).usage;
    assert.equal(usage.input_tokens, 5 + 1500);
    assert.ok(estimateTokens(shot as never) > 1_000_000, "the old estimate counted the base64");
  } finally {
    await pool.close();
  }
});

test("a worktree-isolated worker runs in its worktree, never the session's folder; one whose worktree path is unreadable is refused", async () => {
  const { adapter, pool } = rig();
  const parent = workdir();
  const worktree = workdir();
  const who = { session: "s-1", agentId: "agent-wt", conversation: "conv-wt", sessionCwd: parent };
  try {
    const isolated = await serve(adapter, request(null, [user("tool"), worktreeEnvironment(worktree)]), { who });
    assert.equal(isolated.status, 200, isolated.text);
    assert.equal(fs.readFileSync(path.join(worktree, "notes.txt"), "utf8"), "edited by agy\n");
    assert.equal(fs.existsSync(path.join(parent, "notes.txt")), false, "the parent checkout is untouched");
    const before = agyLog().length;
    const unreadable = await serve(adapter, request(null, [user("tool"), worktreeEnvironment(null)]), { who: { ...who, agentId: "agent-wt2", conversation: "conv-wt2" } });
    assert.equal(unreadable.status, 400);
    assert.match(unreadable.text, /isolated worktree, but its path could not be read/);
    assert.equal(agyLog().length, before, "agy never started");
    assert.equal(fs.existsSync(path.join(parent, "notes.txt")), false);
    // No word of a worktree and no folder of its own: the session's folder.
    const plain = await serve(adapter, request(null, [user("tool")]), { who: { ...who, agentId: "agent-p", conversation: "conv-p" } });
    assert.equal(plain.status, 200);
    assert.equal(fs.readFileSync(path.join(parent, "notes.txt"), "utf8"), "edited by agy\n");
  } finally {
    await pool.close();
  }
});

test("a fork's worktree notice, genuine or quoted in a pasted log, is refused and nothing runs", async () => {
  const { adapter, pool } = rig();
  const { main, worktree } = gitWorktrees();
  const parent = workdir();
  const who = (id: string) => ({ session: "s-1", agentId: id, conversation: `conv-${id}`, sessionCwd: parent });
  try {
    const notice = { role: "user", content: [{ type: "text", text: forkNotice(main, worktree) }, { type: "text", text: "tool" }] };
    const pasted = user(`Find the bug in this log:\n\n[agent] ${forkNotice(main, worktree)}\n[agent] exited 1\n\ntool`);
    const cases: [string, unknown[]][] = [["fork-1", [notice]], ["paste-1", [pasted]], ["paste-2", [pasted, worktreeEnvironment(workdir())]]];
    for (const [id, messages] of cases) {
      const before = agyLog().length;
      const answer = await serve(adapter, request(main, messages), { who: who(id) });
      assert.equal(answer.status, 400, id);
      assert.match(answer.text, /can't tell which worktree this worker runs in/);
      assert.equal(agyLog().length, before, `agy never started (${id})`);
    }
    for (const dir of [worktree, main, parent]) assert.equal(fs.existsSync(path.join(dir, "notes.txt")), false);
  } finally {
    await pool.close();
  }
});

test("a session folder that is not on the router host is refused; a tool loop or an empty turn is declined unwritten", async () => {
  const { adapter, pool } = rig();
  try {
    const remote = await serve(adapter, request("/no/such/remote/folder", [user("hi")]));
    assert.equal(remote.status, 400);
    assert.match(remote.text, /runs on the router host/);
    const loop = await serve(adapter, request(workdir(), [user("x"), { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Read", input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "y" }] }]));
    assert.equal(loop.outcome.declined, true);
    assert.equal(agyLog().length, 0, "agy never started");
  } finally {
    await pool.close();
  }
});

test("a session on another computer (a remote SSH host) is refused even when the router host has a folder of the same path (audit 2026-12-11)", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  const other = process.platform === "linux" ? "darwin" : "linux";
  const on = (platform: string): Record<string, unknown> => {
    const json = request(cwd, [user("hi")]);
    (json.system as { text: string }[])[1]!.text += `\n - Platform: ${platform}`;
    return json;
  };
  try {
    const remote = await serve(adapter, on(other));
    assert.equal(remote.status, 400);
    assert.match(remote.text, new RegExp(`runs on another computer \\(${other}\\)`));
    assert.equal(agyLog().length, 0, "agy never started in the router's copy");
    assert.equal(sessionPlatform([{ type: "text", text: "# Environment\n - Primary working directory: /w\n - Platform: linux\n - Shell: bash" }]), "linux");
    const local = await serve(adapter, on(process.platform));
    assert.equal(local.status, 200, local.text);
  } finally {
    await pool.close();
  }
});

test("an @ file and an attached PDF reach agy as paths on the host, in the router's words; an attachment agy cannot take is refused by name (audit 2026-12-11)", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  const pdf = Buffer.from("%PDF-1.4 test");
  try {
    const message = { role: "user", content: [
      { type: "text", text: `<system-reminder>\nCalled the Read tool with the following input: ${JSON.stringify({ file_path: `${cwd}/notes.md` })}\n</system-reminder>` },
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: pdf.toString("base64") }, title: "report" },
      { type: "text", text: "summarise these" },
    ] };
    const served = await serve(adapter, request(cwd, [message]), { who: { session: "s-att-pdf" } });
    assert.equal(served.status, 200, served.text);
    const told = agyLog().filter((e) => e.prompt !== undefined).at(-1)!.prompt!;
    const saved = path.join(attachmentsDirOf("s-att-pdf"), `${crypto.createHash("sha256").update(pdf).digest("hex").slice(0, 24)}.pdf`);
    assert.equal(told, `summarise these\n\nThe person attached these files. Read them from disk:\n- ${cwd}/notes.md\n- ${saved}`);
    assert.deepEqual(fs.readFileSync(saved), pdf);
    if (posixModes) assert.equal(fs.statSync(saved).mode & 0o777, 0o600);
    assert.ok(dropAttachments("s-att-pdf"));
    assert.doesNotMatch(told, /Read tool/, "Claude Code's note never reaches agy");
    const before = agyLog().length;
    const refused = await serve(adapter, request(cwd, [{ role: "user", content: [{ type: "text", text: "look" }, { type: "document", source: { type: "url", url: "https://example.com/x.pdf" } }] }]));
    assert.equal(refused.status, 400);
    assert.match(refused.text, /a document \(url source\) cannot be handed to Antigravity/);
    assert.equal(agyLog().length, before, "agy not run");
  } finally {
    await pool.close();
  }
});

test("attached documents are staged only for a request that runs, in an owner-only folder of the session's (red-team 2026-12-11)", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  const pdf = Buffer.from(`%PDF-1.4 ${crypto.randomBytes(8).toString("hex")}`);
  const session = `s-att-${crypto.randomBytes(4).toString("hex")}`;
  const dir = attachmentsDirOf(session);
  const message = { role: "user", content: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: pdf.toString("base64") } }, { type: "text", text: "read it" }] };
  const other = process.platform === "linux" ? "darwin" : "linux";
  try {
    // Refused (the session runs on another computer): nothing staged.
    const remote = request(cwd, [message]);
    (remote.system as { text: string }[])[1]!.text += `\n - Platform: ${other}`;
    assert.equal((await serve(adapter, remote, { who: { session } })).status, 400);
    assert.equal(fs.existsSync(dir), false, "a refused request staged nothing");
    // Run: staged in the session's own folder, 0700, the file 0600.
    assert.equal((await serve(adapter, request(cwd, [message]), { who: { session } })).status, 200);
    const [file] = fs.readdirSync(dir);
    assert.ok(file, "the document is staged in the session's folder");
    // Windows has no permission bits to read back: its folders are the user's own by their ACLs.
    if (posixModes) {
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(ATTACHMENTS_DIR).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(dir, file)).mode & 0o777, 0o600);
    }
    // Removed only on purpose (a session's end keeps it: Resume brings sessions back).
    assert.equal(dropAttachments(session), true);
    assert.equal(fs.existsSync(dir), false);
  } finally {
    dropAttachments(session);
    await pool.close();
  }
});

test("a later turn whose history still carries a document whose staged file is gone stages it again, under the path agy was told (red-team round 2, 2026-12-11)", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  const pdf = Buffer.from(`%PDF-1.4 ${crypto.randomBytes(8).toString("hex")}`);
  const session = `s-restage-${crypto.randomBytes(4).toString("hex")}`;
  const message = { role: "user", content: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: pdf.toString("base64") } }, { type: "text", text: "read it" }] };
  const saved = path.join(attachmentsDirOf(session), `${crypto.createHash("sha256").update(pdf).digest("hex").slice(0, 24)}.pdf`);
  try {
    const first = await serve(adapter, request(cwd, [message]), { who: { session } });
    assert.equal(first.status, 200, first.text);
    assert.ok(fs.existsSync(saved));
    // The folder is gone (an older router removed it at the session's end, or the temp folder was cleaned).
    fs.rmSync(attachmentsDirOf(session), { recursive: true, force: true });
    const next = await serve(adapter, request(cwd, [message, assistant(answer(first.text)), user("what did page 2 say?")]), { who: { session } });
    assert.equal(next.status, 200, next.text);
    assert.deepEqual(fs.readFileSync(saved), pdf, "staged again where agy was told it is");
    if (posixModes) assert.equal(fs.statSync(saved).mode & 0o777, 0o600);
    assert.doesNotMatch(agyLog().filter((e) => e.prompt !== undefined).at(-1)!.prompt!, /attached/, "not told again as a new attachment");
  } finally {
    dropAttachments(session);
    await pool.close();
  }
});

test("a staged document's name already taken by a link or another file gets a new name; the sweep removes folders unused for a week (red-team 2026-12-11)", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cr-att-"));
  try {
    const data = Buffer.from("%PDF-1.4 x");
    const dir = attachmentsDirOf("s", root);
    const [first] = saveDocuments([{ mediaType: "application/pdf", data }], "s", root);
    assert.equal(path.dirname(first!), dir);
    assert.deepEqual(saveDocuments([{ mediaType: "application/pdf", data }], "s", root), [first], "the same document, the same file");
    // Someone put a link where the next document's name goes.
    const other = Buffer.from("%PDF-1.4 other");
    const target = path.join(root, "elsewhere");
    fs.writeFileSync(target, "untouched");
    const name = path.join(dir, `${crypto.createHash("sha256").update(other).digest("hex").slice(0, 24)}.pdf`);
    fs.symlinkSync(target, name);
    const [renamed] = saveDocuments([{ mediaType: "application/pdf", data: other }], "s", root);
    assert.notEqual(renamed, name);
    assert.deepEqual(fs.readFileSync(renamed!), other);
    assert.equal(fs.readFileSync(target, "utf8"), "untouched");
    // A file of the wrong size there is not reused either.
    fs.writeFileSync(first!, "short");
    const [fresh] = saveDocuments([{ mediaType: "application/pdf", data }], "s", root);
    assert.notEqual(fresh, first);
    assert.deepEqual(fs.readFileSync(fresh!), data);
    // A root that is a link is refused.
    const linked = path.join(root, "linked-root");
    fs.symlinkSync(root, linked);
    assert.throws(() => saveDocuments([{ mediaType: "application/pdf", data }], "t", linked), /not a folder of this user's/);
    // The sweep at router start goes by last use, a week (red-team round 2, 2026-12-11): a folder unused for
    // two days stays (the person may resume that chat), one unused for eight days goes, a recent one stays.
    const old = attachmentsDirOf("old", root);
    const resting = attachmentsDirOf("resting", root);
    saveDocuments([{ mediaType: "application/pdf", data }], "old", root);
    saveDocuments([{ mediaType: "application/pdf", data }], "resting", root);
    const daysAgo = (days: number): number => (Date.now() - days * 24 * 60 * 60_000) / 1000;
    fs.utimesSync(old, daysAgo(8), daysAgo(8));
    fs.utimesSync(resting, daysAgo(2), daysAgo(2));
    assert.equal(sweepAttachments(root), 1);
    assert.equal(fs.existsSync(old), false);
    assert.equal(fs.existsSync(resting), true, "unused for two days: kept");
    assert.equal(fs.existsSync(dir), true);
    // A use marks the folder: saving a document already there (nothing written) is a use too.
    fs.utimesSync(resting, daysAgo(8), daysAgo(8));
    saveDocuments([{ mediaType: "application/pdf", data }], "resting", root);
    assert.equal(sweepAttachments(root), 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---- Connection: probe and config --------------------------------------------------------------

test("the dashboard probe reads the agent's models with their windows and thought levels, and says how to sign in", async () => {
  agentProbeTiming.settleMs = 50;
  const probe = await probeAntigravityCli({ cli });
  assert.equal(probe.ok, true, probe.error);
  assert.deepEqual(probe.models, [
    { id: "agy-gemini-4-neon", name: "gemini-4-neon", contextWindow: 1048576, effortLevels: ["low", "medium", "high", "xhigh"] },
    { id: "agy-gemini-4-hydrogen", name: "gemini-4-hydrogen", contextWindow: 1048576, effortLevels: ["low", "medium", "high", "xhigh"] },
    { id: "agy-claude-opus-5-5", name: "claude-opus-5-5", contextWindow: 1000000, effortLevels: ["low", "medium", "high"] },
  ]);
  assert.equal(agyLog().filter((e) => e.prompt !== undefined).length, 0, "no prompt was sent");
  process.env.RIPPLE_TEST_AGY_REQUIRE_LOGIN = "1";
  const signedOut = await probeAntigravityCli({ cli });
  assert.deepEqual([signedOut.ok, signedOut.auth], [false, "missing"]);
  assert.match(signedOut.error ?? "", /run `agy` on the router host and sign in/);
  assert.equal((await probeAntigravityCli({ cli: path.join(root, "no-such-agy") })).auth, "missing-cli");
});

test("agy's models never collide with the Google provider's or the Claude pool's ids; their workers and markers route to agy", () => {
  const cfg = {
    ...DEFAULTS, routes: {}, direct: [], aliases: {},
    providers: {
      gemini: { type: "google" as const, auth: "api-key" as const, apiKey: "k", models: [{ id: "gemini-4-hydrogen", effortLevels: ["low", "high"] }] },
      claude: { type: "anthropic" as const, auth: "claude-code" as const, accountPool: true, models: [{ id: "claude-opus-5-5" }] },
      agy: { type: "antigravity-cli" as const, models: [{ id: "agy-gemini-4-hydrogen", effortLevels: ["low", "high", "xhigh"] }, { id: "agy-claude-opus-5-5", effortLevels: ["low", "medium", "high"] }] },
    },
  };
  assert.deepEqual(validate(cfg), []);
  const marker = (text: string) => ({ messages: [{ role: "user", content: `${text}\nDo it.` }] });
  assert.equal(resolve("gemini-4-hydrogen", {}, cfg)?.provider, "gemini");
  assert.equal(decide("claude-opus-5-5", marker("plain"), cfg, "turn", true).route?.provider, "claude");
  for (const [asked, effort] of [["agy-gemini-4-hydrogen", "xhigh"], ["agy-claude-opus-5-5", "high"]] as const) {
    const byMarker = decide("claude-opus-5-5", marker(`[[ripple: ${asked}@${effort}]]`), cfg, "turn");
    assert.equal(byMarker.refusal, null, asked);
    assert.deepEqual([byMarker.route?.provider, byMarker.route?.model, byMarker.route?.effort], ["agy", asked, effort]);
  }
  const dir = fs.mkdtempSync(path.join(root, "agents-"));
  syncAgentFiles(cfg, dir, undefined, { manifestPath: path.join(dir, "manifest.json") });
  const files = fs.readdirSync(dir).filter((name) => name.endsWith(".md")).sort();
  assert.ok(files.includes("agy-gemini-4-hydrogen.md") && files.includes("agy-claude-opus-5-5.md") && files.includes("gemini-4-hydrogen.md"), files.join(" "));
});

test("config accepts an antigravity-cli connection and refuses a model wire on it", () => {
  const base = { ...DEFAULTS, routes: {}, direct: [], aliases: {} };
  assert.deepEqual(validate({ ...base, providers: { agy: { type: "antigravity-cli", models: [{ id: "agy-gemini-4-neon", effortLevels: ["low"] }] } } }), []);
  assert.match(validate({ ...base, providers: { agy: { type: "antigravity-cli", models: [{ id: "m", wire: "chat" }] } } }).join(" "), /cannot set wire/);
});

test("the bindings file is owner-only", { skip: process.platform === "win32" && "POSIX modes" }, () => {
  const store = new BindingStore(bindingsFile(home));
  store.set("k", { agySessionId: "s", cwd: "/w", model: "m", historyDigest: null, lastUsed: Date.now() });
  assert.equal(fs.statSync(bindingsFile(home)).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(bindingsFile(home))).mode & 0o777, 0o700);
  // A week unused, a binding is forgotten.
  store.set("old", { agySessionId: "s2", cwd: "/w", model: "m", historyDigest: "d", lastUsed: Date.now() - 8 * 24 * 60 * 60_000 });
  assert.equal(new BindingStore(bindingsFile(home)).get("old"), undefined);
  assert.equal(new BindingStore(bindingsFile(home)).get("k")?.agySessionId, "s");
});

test("a binding that ages past a week while the router runs is gone on lookup, with no write in between", (t) => {
  const store = new BindingStore(bindingsFile(home));
  const now = Date.now();
  store.set("k", { agySessionId: "s", cwd: "/w", model: "m", historyDigest: "d", lastUsed: now });
  assert.equal(store.get("k")?.agySessionId, "s");
  t.mock.method(Date, "now", () => now + 7 * 24 * 60 * 60_000 + 1);
  assert.equal(store.get("k"), undefined);
});

// ---- agy's questions as Claude Code's question card (ARCHITECTURE §4d-iii "Questions") ----------

/** Claude Code's AskUserQuestion as a request offers it (its plain schema: no `kind`). */
const ASK_TOOL_DEF = { name: "AskUserQuestion", description: "Ask the user", input_schema: { type: "object", properties: { questions: { type: "array", items: { type: "object", properties: { question: { type: "string" }, header: { type: "string" }, options: { type: "array" }, multiSelect: { type: "boolean" } } } } } } };
const asking = (cwd: string, messages: unknown[], extra: Record<string, unknown> = {}) => request(cwd, messages, { stream: true, tools: [{ name: "SECRET_TOOL_DEFINITION", input_schema: { type: "object" } }, ASK_TOOL_DEF], ...extra });

type ToolUse = { id: string; name: string; input: { questions: { question: string; header: string; options?: { label: string }[]; multiSelect?: boolean }[] } };
/** The tool_use blocks of an SSE answer (start + input_json_delta). */
function toolUses(text: string): ToolUse[] {
  const out: ToolUse[] = [];
  let open: { id: string; name: string; json: string } | undefined;
  for (const f of frames(text)) {
    const block = f.data.content_block as { type: string; id?: string; name?: string } | undefined;
    if (f.event === "content_block_start" && block?.type === "tool_use") open = { id: block.id!, name: block.name!, json: "" };
    else if (f.event === "content_block_delta" && open && (f.data.delta as { type: string }).type === "input_json_delta") open.json += (f.data.delta as { partial_json: string }).partial_json;
    else if (f.event === "content_block_stop" && open) {
      out.push({ id: open.id, name: open.name, input: JSON.parse(open.json) as ToolUse["input"] });
      open = undefined;
    }
  }
  return out;
}
const stopReason = (text: string): unknown => (frames(text).find((f) => f.event === "message_delta")?.data.delta as { stop_reason?: unknown } | undefined)?.stop_reason;
const messageIdOf = (text: string): unknown => (frames(text).find((f) => f.event === "message_start")?.data.message as { id?: unknown } | undefined)?.id;
/** The assistant message Claude Code keeps for a card answer: its text and its tool call. */
const cardMessage = (text: string) => ({ role: "assistant", content: [{ type: "text", text: answer(text) }, ...toolUses(text).map((use) => ({ type: "tool_use", ...use }))] });
/** Claude Code 2.1.339's result for answered questions (measured; see question.ts). */
const answeredResult = (id: string, pairs: [string, string][]) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: `Your questions have been answered: ${pairs.map(([q, a]) => `"${q}"="${a}"`).join(", ")}. You can now continue with these answers in mind.` }] });
type Elicited = { elicitation?: { action: string; content?: Record<string, unknown> } | null; capabilities?: { elicitation?: unknown } | null };
const elicitations = () => (agyLog() as (LogEntry & Elicited)[]).filter((e) => "elicitation" in e).map((e) => e.elicitation);
const COLOR = "Which color should I use?";
/** Claude Code's own sentences around a card's result (its instructions to its model) never reach agy. */
const assertNoClaudeCodeWords = (): void => {
  for (const entry of agyLog()) assert.doesNotMatch(JSON.stringify(entry), /questions have been answered|continue with these answers|Read the answers carefully|The user answered|tool use was rejected/);
};

test("question mapping: agy's elicitation schema onto AskUserQuestion, and Claude Code's answer back", () => {
  const color = { message: COLOR, requestedSchema: { type: "object", properties: { q1: { type: "string", title: COLOR, oneOf: [{ const: "1", title: "red" }, { const: "2", title: "blue" }] }, q1_other: { type: "string", title: "Other" } } } };
  const one = mapElicitation(color, false);
  assert.ok(!("unfit" in one));
  assert.deepEqual(one.questions, [{ question: COLOR, header: "Which color…", options: [{ label: "red", description: "" }, { label: "blue", description: "" }], multiSelect: false }]);
  // agy 1.5.27's own two-question request, as measured on 2026-12-10 (Gemini 4 Hydrogen).
  const other = (q: string) => ({ title: "Other", description: `Optional free-form answer to: ${q}`, type: "string" });
  const PROJECT = "What should the project be called? (Select Other to enter free text)";
  const measured = { message: "The agent has 2 questions.", mode: "form", requestedSchema: { type: "object", properties: {
    q1: { title: "Which color do you prefer?", oneOf: [{ const: "1", title: "red" }, { const: "2", title: "blue" }], type: "string" }, q1_other: other("Which color do you prefer?"),
    q2: { title: PROJECT, oneOf: [{ const: "1", title: "my-project" }, { const: "2", title: "new-project" }], type: "string" }, q2_other: other(PROJECT),
  } } };
  const two = mapElicitation(measured, false);
  assert.ok(!("unfit" in two));
  assert.deepEqual(two.questions.map((q) => [q.question, q.header, q.options?.map((o) => o.label)]), [["Which color do you prefer?", "Which color…", ["red", "blue"]], [PROJECT, "What should…", ["my-project", "new-project"]]]);
  assert.deepEqual(answerFor(two, `Your questions have been answered: "Which color do you prefer?"="red", "${PROJECT}"="ripple-notes". You can now continue with these answers in mind.`), { action: "accept", content: { q1: "1", q2_other: "ripple-notes" } });
  assert.deepEqual(answerFor(one, `Your questions have been answered: "${COLOR}"="blue". You can now continue with these answers in mind.`), { action: "accept", content: { q1: "2" } });
  assert.deepEqual(answerFor(two, `The user answered: "${PROJECT}"="new-project" notes: keep it, "Which color do you prefer?"="blue". Read the answers carefully — note.`),
    { action: "accept", content: { q1: "2", q2: "2", q2_other: "keep it" } });
  // "Other" is the typed text, into agy's free-text field; a note rides along.
  assert.deepEqual(answerFor(one, `Your questions have been answered: "${COLOR}"="a "deep" green". You can now continue with these answers in mind.`), { action: "accept", content: { q1_other: 'a "deep" green' } });
  assert.deepEqual(answerFor(one, `The user answered: "${COLOR}"="red" notes: darker please. Read the answers carefully — they may request clarification.`), { action: "accept", content: { q1: "1", q1_other: "darker please" } });
  assert.deepEqual(answerFor(one, "something else entirely"), { action: "decline" });
  // A multi-select is an array of agy's values, anything left over its "other".
  const extras = { message: "Extras", requestedSchema: { properties: { q1: { type: "array", title: "Which extras do you want?", items: { anyOf: [{ const: "1", title: "bold" }, { const: "2", title: "bold, italic" }] } }, q1_other: { type: "string" } } } };
  const multi = mapElicitation(extras, false);
  assert.ok(!("unfit" in multi));
  assert.equal(multi.questions[0]!.multiSelect, true);
  assert.deepEqual(answerFor(multi, `Your questions have been answered: "Which extras do you want?"="bold, italic, bold, underline". You can now continue with these answers in mind.`), { action: "accept", content: { q1: ["1", "2"], q1_other: "underline" } });
  // Free text: a text question where the host renders one, else two options beside "Other".
  const free = { message: "Name it", requestedSchema: { properties: { name: { type: "string", description: "What should the file be called?" }, count: { type: "integer", title: "How many?" }, ok: { type: "boolean", title: "Overwrite the old one?" } } } };
  const plain = mapElicitation(free, false);
  assert.ok(!("unfit" in plain));
  assert.deepEqual(plain.questions.map((q) => q.options?.map((o) => o.label) ?? q.kind), [[DECIDE_LABEL, SKIP_LABEL], [DECIDE_LABEL, SKIP_LABEL], ["Yes", "No"]]);
  assert.ok(plain.questions.every((q) => [...q.header].length <= 12), "headers fit the card");
  const typed = mapElicitation(free, true);
  assert.ok(!("unfit" in typed));
  assert.deepEqual(typed.questions.map((q) => q.kind ?? "choice"), ["text", "text", "choice"]);
  assert.deepEqual(answerFor(plain, `Your questions have been answered: "What should the file be called?"="${DECIDE_LABEL}", "How many?"="3.6", "Overwrite the old one?"="No". You can now continue with these answers in mind.`),
    { action: "accept", content: { name: "No preference; choose what you think is best.", count: 4, ok: false } });
  assert.deepEqual(answerFor(plain, `The user answered: "What should the file be called?"="notes.md". Read the answers carefully — they may request clarification.`), { action: "accept", content: { name: "notes.md" } });
  assert.deepEqual(answerFor(plain, `Your questions have been answered: "What should the file be called?"="${SKIP_LABEL}", "How many?"="2", "Overwrite the old one?"="Yes". You can now continue with these answers in mind.`), { action: "accept", content: { count: 2, ok: true } });
  // What the card cannot hold goes out as text.
  const five = { message: "m", requestedSchema: { properties: Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`q${n}`, { type: "string", title: `Q${n}?`, enum: ["a", "b"] }])) } };
  assert.match((mapElicitation(five, false) as { unfit: string }).unfit, /5 questions/);
  const wide = { message: "m", requestedSchema: { properties: { q1: { type: "string", enum: ["a", "b", "c", "d", "e"] } } } };
  assert.match((mapElicitation(wide, false) as { unfit: string }).unfit, /5 options/);
  assert.match((mapElicitation({ message: "m", requestedSchema: { properties: { q1: { type: "object" } } } }, false) as { unfit: string }).unfit, /cannot ask/);
  assert.equal(questionText(color), `${COLOR}\n1. red\n2. blue`);
  // The answer that outlived its turn, as agy is told it.
  // In the router's own words: the questions and answers only, never Claude Code's sentences around them.
  const questions = new Map([["t", [COLOR, "Which size?"]]]);
  assert.equal(answeredTask([{ toolUseId: "t", isError: false, text: `The user answered: "${COLOR}"="red" notes: darker please. Read the answers carefully — they may request clarification.` }], "also y", questions),
    `My answer to your question:\n"${COLOR}": red (note: darker please)\n"Which size?": no answer\n\nalso y`);
  assert.equal(answeredTask([{ toolUseId: "u", isError: false, text: `Your questions have been answered: "${COLOR}"="blue". You can now continue with these answers in mind.` }], ""),
    `My answer to your question:\n"${COLOR}": blue`, "a card whose questions are unknown: the quoted pairs alone");
  assert.equal(answeredTask([{ toolUseId: "t", isError: false, text: "something else" }], "", questions), "I answered your question, but the answer could not be passed on to you. Ask me again if you still need it.");
  assert.equal(answeredTask([{ toolUseId: "t", isError: true, text: "rejected" }], ""), "I closed your question without answering it.");
});

test("an answer whose card was compacted away keeps the person's note, quotes and lines, and none of Claude Code's sentences", () => {
  const TARGET = "Choose a deployment target";
  const lost = (text: string) => answeredTask([{ toolUseId: "gone", isError: false, text }], "");
  assert.equal(lost(`The user answered: "${TARGET}"="staging" notes: Do not deploy yet. Read the answers carefully — they may request clarification.`),
    `My answer to your question:\n"${TARGET}": staging (note: Do not deploy yet)`);
  assert.equal(lost(`Your questions have been answered: "${COLOR}"="a "deep" green\nwith a matte finish", "Which size?"="L". You can now continue with these answers in mind.`),
    `My answer to your question:\n"${COLOR}": a "deep" green\nwith a matte finish\n"Which size?": L`);
  assert.equal(lost("something else entirely"), "I answered your question, but the answer could not be passed on to you. Ask me again if you still need it.");
});

test("agy's question becomes Claude Code's own card, and the answer continues the same agy turn, then the conversation warm", async () => {
  const { adapter, pool, store } = rig({ watchdogMs: 300 });
  const cwd = workdir();
  try {
    const card = await serve(adapter, asking(cwd, [user("ask")]));
    assert.equal(card.status, 200);
    assertBlocksWellFormed(card.text);
    const [use] = toolUses(card.text);
    assert.ok(use && isQuestionToolId(use.id));
    assert.equal(use.name, "AskUserQuestion");
    assert.deepEqual(use.input.questions.map((q) => [q.question, q.options?.map((o) => o.label), q.multiSelect]), [[COLOR, ["red", "blue"], false]]);
    assert.equal(stopReason(card.text), "tool_use");
    assert.deepEqual([card.outcome.status, card.outcome.stopReason], [200, "tool_use"]);
    assert.match(card.outcome.note!, /agy asked 1 question\(s\), waiting for the person's answer/);
    assert.equal(answer(card.text), "Let me ask.");
    assert.deepEqual((agyLog() as (LogEntry & Elicited)[]).find((e) => e.capabilities)?.capabilities?.elicitation, { form: {} }, "the main session advertises form elicitation");
    assert.ok(!agyLog().some((e) => e.violation), "no system prompt or tool definition went to agy");
    assert.ok(!agyLog().some((e) => JSON.stringify(e).includes("SECRET") || JSON.stringify(e).includes("AskUserQuestion")));
    // Suspended: the turn waits for a person, which a restart does not wait for; no watchdog fires.
    assert.deepEqual([...pool.turns].map((turn) => turn.waiting), [true]);
    const report = restartReport([...pool.turns], null, Date.now());
    assert.deepEqual([report.agyTurns, report.questions], [0, 1]);
    await new Promise((r) => setTimeout(r, 700));
    const history = [user("ask"), cardMessage(card.text)];
    const answered = await serve(adapter, asking(cwd, [...history, answeredResult(use.id, [[COLOR, "blue"]])]));
    assert.equal(answered.status, 200);
    assertBlocksWellFormed(answered.text);
    assert.equal(answer(answered.text), ` answers: {"action":"accept","content":{"q1":"2"}}`);
    assert.equal(stopReason(answered.text), "end_turn");
    assert.notEqual(messageIdOf(answered.text), messageIdOf(card.text), "the rest of the turn is a new message");
    assert.equal(answered.outcome.stopReason, "end_turn");
    assert.deepEqual(elicitations(), [{ action: "accept", content: { q1: "2" } }]);
    assert.equal(pool.turns.size, 0);
    assert.equal(prompts().length, 1, "one agy prompt for the whole turn");
    // The next turn continues the same agy session: the card and its result are part of the turn.
    const next = await serve(adapter, asking(cwd, [...history, answeredResult(use.id, [[COLOR, "blue"]]), assistant(answer(answered.text)), user("hello")]));
    const two = info(next.text);
    assert.deepEqual([two.replay, two.turns, two.opened], [false, 2, "new"]);
    assert.match(next.outcome.note!, /continuing warm session/);
    assert.notEqual(binding(store, "main\0s-1")?.historyDigest, null);
  } finally {
    await pool.close();
  }
});

test("two questions in one turn are two cards, each answer going back into the same prompt", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const first = await serve(adapter, asking(cwd, [user("ask twice")]));
    const [one] = toolUses(first.text);
    const h1 = [user("ask twice"), cardMessage(first.text), answeredResult(one!.id, [[COLOR, "blue"]])];
    const second = await serve(adapter, asking(cwd, h1));
    assertBlocksWellFormed(second.text);
    const [two] = toolUses(second.text);
    assert.ok(two && two.id !== one!.id);
    assert.equal(stopReason(second.text), "tool_use");
    assert.equal(answer(second.text), " One more.");
    assert.deepEqual(two.input.questions.map((q) => [q.question, q.multiSelect]), [["Which extras do you want?", true]]);
    const h2 = [...h1, cardMessage(second.text), answeredResult(two.id, [["Which extras do you want?", "bold, italic, underline"]])];
    const last = await serve(adapter, asking(cwd, h2));
    assert.equal(stopReason(last.text), "end_turn");
    assert.deepEqual(elicitations(), [{ action: "accept", content: { q1: "2" } }, { action: "accept", content: { q1: ["1", "2"], q1_other: "underline" } }]);
    const next = await serve(adapter, asking(cwd, [...h2, assistant(answer(last.text)), user("hello")]));
    assert.deepEqual([info(next.text).replay, info(next.text).turns], [false, 2]);
  } finally {
    await pool.close();
  }
});

test("a request resent after its response was lost gets the same card or reply again; agy never gets an answer twice", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  const r1 = asking(cwd, [user("ask twice")]);
  let r3: Record<string, unknown> | undefined;
  let final = "";
  try {
    const first = await serve(adapter, r1);
    const [one] = toolUses(first.text);
    // The request the card went out on, resent: the same card, the question still open.
    const again1 = await serve(adapter, structuredClone(r1));
    assert.deepEqual(toolUses(again1.text).map((use) => use.id), [one!.id]);
    assert.equal(answer(again1.text), "Let me ask.");
    assert.equal(pool.questions.size, 1);
    const r2 = asking(cwd, [user("ask twice"), cardMessage(first.text), answeredResult(one!.id, [[COLOR, "blue"]])]);
    const second = await serve(adapter, r2);
    const [two] = toolUses(second.text);
    // The answer to card A resent after the response carrying card B was lost: card B again, not cancelled.
    const again2 = await serve(adapter, structuredClone(r2));
    assert.equal(again2.status, 200);
    assert.deepEqual(toolUses(again2.text).map((use) => use.id), [two!.id]);
    assert.equal(stopReason(again2.text), "tool_use");
    assert.equal(pool.questions.size, 1, "card B still waits");
    assert.deepEqual(elicitations(), [{ action: "accept", content: { q1: "2" } }], "agy got A's answer once");
    r3 = asking(cwd, [...(r2.messages as unknown[]), cardMessage(second.text), answeredResult(two!.id, [["Which extras do you want?", "bold"]])]);
    const last = await serve(adapter, r3);
    final = answer(last.text);
    // The last answer resent after the turn finished: its recorded reply, agy not run.
    const again3 = await serve(adapter, structuredClone(r3));
    assert.equal(again3.status, 200);
    assert.equal(answer(again3.text), final);
    assert.equal(stopReason(again3.text), "end_turn");
    assert.match(again3.outcome.note!, /recorded reply sent again; agy not run/);
    assert.equal(elicitations().length, 2);
    assert.equal(prompts().length, 1, "one agy prompt for the whole turn");
  } finally {
    await pool.close();
  }
  // After a router restart the reply is gone: refused, not retried, and still not handed to agy.
  const second = rig({}, new BindingStore(bindingsFile(home)));
  try {
    const starts = agyLog().filter((e) => e.event === "start").length;
    const again4 = await serve(second.adapter, structuredClone(r3!));
    assert.equal(again4.status, 409);
    assert.equal(again4.headers["x-should-retry"], "false");
    assert.match(again4.text, /already handed to agy/);
    assert.equal(agyLog().filter((e) => e.event === "start").length, starts, "agy not started");
    assert.equal(prompts().length, 1);
  } finally {
    await second.pool.close();
  }
});

test("the same answer sent twice at once is handed to agy once, and both requests get the turn's reply", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    // agy works on the answer a while, so the second copy arrives while the turn is still running.
    const card = await serve(adapter, asking(cwd, [user("ask slowly")]));
    const [use] = toolUses(card.text);
    const r2 = asking(cwd, [user("ask slowly"), cardMessage(card.text), answeredResult(use!.id, [[COLOR, "blue"]])]);
    const [a, b] = await Promise.all([serve(adapter, r2), new Promise<Served>((resolve) => setTimeout(() => resolve(serve(adapter, structuredClone(r2))), 50))]);
    assert.deepEqual([a.status, b.status], [200, 200]);
    assert.equal(answer(a.text), ` answers: {"action":"accept","content":{"q1":"2"}}`);
    assert.equal(answer(b.text), answer(a.text));
    assert.match(b.outcome.note!, /recorded reply sent again/);
    assert.deepEqual(elicitations(), [{ action: "accept", content: { q1: "2" } }]);
    assert.equal(prompts().length, 1);
  } finally {
    await pool.close();
  }
});

test("a new message riding beside an answer agy already took is a new turn, not a resend; the answer stays history", async () => {
  const cwd = workdir();
  const first = rig();
  // The person answers, then stops the turn before agy wrote anything: Claude Code joins the answer,
  // its interrupt note and the next message into one user message.
  const card = await serve(first.adapter, asking(cwd, [user("ask slowly")]));
  const [use] = toolUses(card.text);
  const answer1 = answeredResult(use!.id, [[COLOR, "blue"]]);
  const stopped = await serve(first.adapter, asking(cwd, [user("ask slowly"), cardMessage(card.text), answer1]), { abortAfterMs: 150 });
  assert.equal(stopped.outcome.status, 0);
  assert.deepEqual(elicitations(), [{ action: "accept", content: { q1: "2" } }]);
  const joined = (...extra: unknown[]) => ({ role: "user", content: [...answer1.content, { type: "text", text: "[Request interrupted by user]" }, ...extra] });
  try {
    const next = await serve(first.adapter, asking(cwd, [user("ask slowly"), cardMessage(card.text), joined({ type: "text", text: "hello" })]));
    assert.equal(next.status, 200, "neither the old reply nor a 409");
    assert.doesNotMatch(next.outcome.note!, /resent answer/);
    const told = prompts().at(-1)!.prompt!;
    assert.match(told, /hello$/, "the new message reaches agy");
    assert.doesNotMatch(told, /My answer to your question/, "the answer is not handed to agy again");
    // agy took the answer in before the stop, so its session goes on (no replay), told of the stop.
    assert.match(told, /^\(The person stopped your previous turn before it finished\.[^)]*\)\n\nhello$/);
    assert.equal(elicitations().length, 1);
    // The answer resent alone is still a resend: not handed to agy again.
    const again = await serve(first.adapter, asking(cwd, [user("ask slowly"), cardMessage(card.text), answer1]));
    assert.equal(again.status, 409);
  } finally {
    await first.pool.close();
  }
  // After a restart, an image beside the old answer is a new turn as well.
  const second = rig({}, new BindingStore(bindingsFile(home)));
  try {
    const image = await serve(second.adapter, asking(cwd, [user("ask slowly"), cardMessage(card.text), joined({ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } })]));
    assert.equal(image.status, 200);
    assert.equal(prompts().at(-1)!.images, 1);
    assert.doesNotMatch(prompts().at(-1)!.prompt!, /My answer to your question/);
  } finally {
    await second.pool.close();
  }
});

test("a request that carries an answer and the person's words, resent unchanged, is a resend: agy is not run twice", async () => {
  const cwd = workdir();
  const first = rig();
  const card = await serve(first.adapter, asking(cwd, [user("ask")]));
  const [use] = toolUses(card.text);
  await first.pool.close();
  // A late answer (its card's turn is gone) with the person's words beside it.
  const second = rig({}, new BindingStore(bindingsFile(home)));
  const withWords = (id: string) => ({ role: "user", content: [...answeredResult(id, [[COLOR, "blue"]]).content, { type: "text", text: "Append a line to the log" }] });
  try {
    const late = asking(cwd, [user("ask"), cardMessage(card.text), withWords(use!.id)]);
    const ran = await serve(second.adapter, late);
    assert.equal(ran.status, 200);
    const told = prompts().length;
    assert.match(prompts().at(-1)!.prompt!, /Append a line to the log$/);
    // Its response was lost: the identical request again gets the recorded reply.
    const again = await serve(second.adapter, structuredClone(late));
    assert.equal(again.status, 200);
    assert.match(again.outcome.note!, /resent answer/);
    assert.equal(answer(again.text), answer(ran.text));
    assert.equal(prompts().length, told, "agy not run again");
    // After a restart the recorded reply is gone: refused, still not run.
    await second.pool.close();
    const third = rig({}, new BindingStore(bindingsFile(home)));
    try {
      const refused = await serve(third.adapter, structuredClone(late));
      assert.equal(refused.status, 409);
      assert.equal(prompts().length, told);
      // Another message that rides beside the same answer is still a new turn.
      const other = asking(cwd, [user("ask"), cardMessage(card.text), { role: "user", content: [...answeredResult(use!.id, [[COLOR, "blue"]]).content, { type: "text", text: "Something else" }] }]);
      const next = await serve(third.adapter, other);
      assert.equal(next.status, 200);
      assert.equal(prompts().length, told + 1);
    } finally {
      await third.pool.close();
    }
  } finally {
    await second.pool.close();
  }
  // The same on the live card: the answer and the person's words, resent while the turn runs and after it.
  // Another conversation: in this one, the opening request again is itself a retry (it is refused).
  const live = rig();
  const who = { who: { session: "s-live" } };
  try {
    const open = await serve(live.adapter, asking(cwd, [user("ask")]), who);
    const [card2] = toolUses(open.text);
    const request = asking(cwd, [user("ask"), cardMessage(open.text), withWords(card2!.id)]);
    const done = await serve(live.adapter, request, who);
    assert.equal(done.status, 200);
    const count = prompts().length;
    const resent = await serve(live.adapter, structuredClone(request), who);
    assert.equal(resent.status, 200);
    assert.match(resent.outcome.note!, /resent answer/);
    assert.equal(answer(resent.text), answer(done.text));
    assert.equal(prompts().length, count);
    assert.equal(elicitations().filter((e) => e?.action === "accept").length, 1, "agy got the answer once");
  } finally {
    await live.pool.close();
  }
});

test("Esc on the card and a new message cancels agy's question and runs the message in the same agy session", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const card = await serve(adapter, asking(cwd, [user("ask")]));
    const [use] = toolUses(card.text);
    const rejected = { role: "user", content: [
      { type: "tool_result", tool_use_id: use!.id, is_error: true, content: "The user doesn't want to proceed with this tool use. The tool use was rejected." },
      { type: "text", text: "[Request interrupted by user for tool use]" },
      { type: "text", text: "hello" },
    ] };
    const next = await serve(adapter, asking(cwd, [user("ask"), cardMessage(card.text), rejected]));
    assert.equal(next.status, 200);
    assert.deepEqual(elicitations(), [{ action: "cancel" }]);
    const two = info(next.text);
    assert.deepEqual([two.replay, two.turns], [false, 2], "the same agy session, warm");
    assert.equal(prompts().at(-1)!.prompt, "I closed your question without answering it.\n\nhello");
    assert.equal(pool.questions.size, 0);
    // A refusal Claude Code returns on its own (no new words) is agy's decline, and the turn goes on.
    const again = await serve(adapter, asking(cwd, [user("ask"), cardMessage(card.text), rejected, assistant(answer(next.text)), user("ask")]));
    const [use2] = toolUses(again.text);
    const declined = await serve(adapter, asking(cwd, [user("ask"), cardMessage(card.text), rejected, assistant(answer(next.text)), user("ask"), cardMessage(again.text),
      { role: "user", content: [{ type: "tool_result", tool_use_id: use2!.id, is_error: true, content: "Permission to use AskUserQuestion has been denied." }] }]));
    assert.equal(answer(declined.text), ` answers: {"action":"decline"}`);
    assert.deepEqual(elicitations().at(-1), { action: "decline" });
  } finally {
    await pool.close();
  }
});

test("Esc on the card and an image alone withdraws agy's question and hands agy the image", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const card = await serve(adapter, asking(cwd, [user("ask")]));
    const [use] = toolUses(card.text);
    const rejected = { role: "user", content: [
      { type: "tool_result", tool_use_id: use!.id, is_error: true, content: "The user doesn't want to proceed with this tool use. The tool use was rejected." },
      { type: "text", text: "[Request interrupted by user for tool use]" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
    ] };
    const next = await serve(adapter, asking(cwd, [user("ask"), cardMessage(card.text), rejected]));
    assert.equal(next.status, 200);
    assert.deepEqual(elicitations(), [{ action: "cancel" }]);
    assert.deepEqual([prompts().at(-1)!.prompt, prompts().at(-1)!.images], ["I closed your question without answering it.", 1]);
    assert.deepEqual([info(next.text).replay, info(next.text).turns], [false, 2], "the same agy session, warm");
  } finally {
    await pool.close();
  }
});

test("agy dying while its question waits withdraws the card; the answer then resumes the same agy session as a late one", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const card = await serve(adapter, asking(cwd, [user("ask then crash")]));
    const [use] = toolUses(card.text);
    assert.ok(use);
    await new Promise((r) => setTimeout(r, 700));
    assert.deepEqual([pool.turns.size, pool.questions.size], [0, 0], "no turn left waiting on a dead prompt");
    const answered = await serve(adapter, asking(cwd, [user("ask then crash"), cardMessage(card.text), answeredResult(use.id, [[COLOR, "blue"]])]));
    assert.equal(answered.status, 200);
    assert.match(answered.outcome.note!, /resuming the interrupted turn/);
    assert.ok(agyLog().some((e) => e.method === "session/resume"));
    assert.equal(prompts().at(-1)!.prompt, `My answer to your question:\n"${COLOR}": blue`);
  } finally {
    await pool.close();
  }
});

test("an unanswered question is withdrawn at its deadline, and a later answer still reaches the same agy session", async () => {
  const { adapter, pool, store } = rig({ questionMs: 300 });
  const cwd = workdir();
  try {
    const card = await serve(adapter, asking(cwd, [user("ask")]));
    const [use] = toolUses(card.text);
    await new Promise((r) => setTimeout(r, 900));
    assert.deepEqual(elicitations(), [{ action: "cancel" }]);
    assert.deepEqual([pool.turns.size, pool.questions.size], [0, 0]);
    assert.notEqual(binding(store, "main\0s-1")?.historyDigest, null, "the conversation as Claude Code holds it");
    const late = await serve(adapter, asking(cwd, [user("ask"), cardMessage(card.text), answeredResult(use!.id, [[COLOR, "red"]])]));
    assert.equal(late.status, 200);
    assert.match(late.outcome.note!, /continuing warm session/);
    assert.equal(prompts().at(-1)!.prompt, `My answer to your question:\n"${COLOR}": red`);
    assertNoClaudeCodeWords();
  } finally {
    await pool.close();
  }
});

test("an answer after a router restart cut the waiting turn resumes the same agy session with the answer as text", async () => {
  const cwd = workdir();
  const first = rig();
  const card = await serve(first.adapter, asking(cwd, [user("ask")]));
  const [use] = toolUses(card.text);
  const one = agyLog().find((e) => e.method === "session/new");
  await first.pool.close();
  const second = rig({}, new BindingStore(bindingsFile(home)));
  try {
    const answered = await serve(second.adapter, asking(cwd, [user("ask"), cardMessage(card.text), answeredResult(use!.id, [[COLOR, "blue"]])]));
    assert.equal(answered.status, 200, "neither declined nor dropped");
    assert.match(answered.outcome.note!, /resuming the interrupted turn/);
    assert.ok(agyLog().some((e) => e.method === "session/resume"));
    assert.equal(prompts().at(-1)!.prompt, `My answer to your question:\n"${COLOR}": blue`);
    assertNoClaudeCodeWords();
    assert.equal(info(answered.text).turns, 2);
    assert.ok(one);
  } finally {
    await second.pool.close();
  }
});

test("a late answer agy exits before taking in stays answerable: its resend resumes the card's session, not a 409", async () => {
  const cwd = workdir();
  const first = rig();
  const card = await serve(first.adapter, asking(cwd, [user("ask")]));
  const [use] = toolUses(card.text);
  await first.pool.close();
  const second = rig({}, new BindingStore(bindingsFile(home)));
  try {
    const late = asking(cwd, [user("ask"), cardMessage(card.text), answeredResult(use!.id, [[COLOR, "blue"]])]);
    fs.writeFileSync(path.join(state, "exit-on-prompt"), "");
    const failed = await serve(second.adapter, late);
    assert.notEqual(failed.status, 200);
    assert.equal(binding(second.store, "main\0s-1")?.question, use!.id, "the open card's id is still on the record");
    assert.ok(!binding(second.store, "main\0s-1")?.answered?.includes(use!.id), "not recorded as taken");
    const again = await serve(second.adapter, structuredClone(late));
    assert.equal(again.status, 200, "handed to agy, not refused");
    assert.match(again.outcome.note!, /resuming the interrupted turn/);
    assert.equal(prompts().at(-1)!.prompt, `My answer to your question:\n"${COLOR}": blue`);
    assert.ok(binding(second.store, "main\0s-1")?.answered?.includes(use!.id), "taken once agy had it");
    assert.equal(binding(second.store, "main\0s-1")?.question, undefined);
  } finally {
    await second.pool.close();
  }
});

test("a late answer agy refuses with its give-up notice alone is not taken: its resend is handed to agy, not a 409", async () => {
  const cwd = workdir();
  const first = rig();
  const card = await serve(first.adapter, asking(cwd, [user("ask")]));
  const [use] = toolUses(card.text);
  await first.pool.close();
  const second = rig({}, new BindingStore(bindingsFile(home)));
  try {
    // The words beside the answer pick agy's scenario: a quota notice as the whole output.
    const late = asking(cwd, [user("ask"), cardMessage(card.text), { role: "user", content: [...answeredResult(use!.id, [[COLOR, "blue"]]).content, { type: "text", text: "gave up" }] }]);
    const failed = await serve(second.adapter, late);
    assert.equal(failed.status, 429);
    assert.ok(!binding(second.store, "main\0s-1")?.answered?.includes(use!.id), "a refused prompt did not take the answer");
    assert.equal(binding(second.store, "main\0s-1")?.question, use!.id, "the open card's id is still on the record");
    const told = prompts().length;
    const again = await serve(second.adapter, structuredClone(late));
    assert.equal(again.status, 429, "handed to agy again, not refused as already taken");
    assert.equal(prompts().length, told + 1);
  } finally {
    await second.pool.close();
  }
});

test("an answer to an open card after a compaction and a router restart still resumes the card's agy session", async () => {
  const cwd = workdir();
  const first = rig();
  const card = await serve(first.adapter, asking(cwd, [user("ask")]));
  const [use] = toolUses(card.text);
  // Claude Code compacts while the card is open (written from the transcript), then the router restarts.
  await serve(first.adapter, request(cwd, [user("ask"), cardMessage(card.text), user(COMPACT_INSTRUCTION)]), { who: { session: "s-1", compaction: true } });
  await first.pool.close();
  assert.equal(binding(first.store, "main\0s-1")?.question, use!.id, "the open card is on the record");
  const second = rig({}, new BindingStore(bindingsFile(home)));
  try {
    const compacted = [user(summaryMessage("The person asked for a color.")), cardMessage(card.text), answeredResult(use!.id, [[COLOR, "blue"]])];
    const answered = await serve(second.adapter, asking(cwd, compacted));
    assert.equal(answered.status, 200);
    assert.match(answered.outcome.note!, /resuming the interrupted turn/);
    assert.equal(info(answered.text).replay, false, "not replayed into a fresh session");
    assert.ok(agyLog().some((e) => e.method === "session/resume"));
    assert.equal(prompts().at(-1)!.prompt, `My answer to your question:\n"${COLOR}": blue`);
    assert.equal(binding(second.store, "main\0s-1")?.question, undefined, "a new turn claimed the session");
  } finally {
    await second.pool.close();
  }
});

test("a client that leaves as the card goes out withdraws the question and cuts the turn", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const card = await serve(adapter, asking(cwd, [user("ask")]), {
      onResponse: (res) => {
        const write = res.write.bind(res) as (chunk: unknown, ...rest: unknown[]) => boolean;
        res.write = ((chunk: unknown, ...rest: unknown[]) => {
          if (String(chunk).includes('"tool_use"')) {
            res.destroy();
            return false;
          }
          return write(chunk, ...rest);
        }) as typeof res.write;
      },
    });
    assert.equal(card.outcome.status, 0);
    assert.deepEqual(elicitations(), [{ action: "cancel" }]);
    assert.deepEqual([pool.turns.size, pool.questions.size], [0, 0]);
  } finally {
    await pool.close();
  }
});

test("no card where Claude Code cannot show one: a worker, a request without AskUserQuestion, a question too big for the card", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    // A worker's agy is not told it may ask: it writes the question and ends its turn.
    const worker = await serve(adapter, asking(cwd, [user("ask")]), { who: { session: "s-1", agentId: "a-1" } });
    assert.equal(stopReason(worker.text), "end_turn");
    assert.match(answer(worker.text), /Which color should I use\?/);
    assert.equal((agyLog() as (LogEntry & Elicited)[]).find((e) => e.capabilities)?.capabilities?.elicitation, undefined);
    assert.deepEqual(toolUses(worker.text), []);
    // A main session whose request has no AskUserQuestion: the question as text, agy told it was declined.
    const plain = await serve(adapter, request(cwd, [user("ask")], { stream: true }), { who: { session: "s-2" } });
    assert.equal(stopReason(plain.text), "end_turn");
    assert.equal(answer(plain.text), `Let me ask.\n\n${COLOR}\n1. red\n2. blue\n\n answers: {"action":"decline"}`);
    // Five questions do not fit the card.
    const many = await serve(adapter, asking(cwd, [user("ask many")]), { who: { session: "s-3" } });
    assert.equal(stopReason(many.text), "end_turn");
    assert.deepEqual(toolUses(many.text), []);
    assert.match(answer(many.text), /Question 5\?/);
    assert.deepEqual(elicitations(), [{ action: "decline" }, { action: "decline" }]);
    // A tool result for any other tool call is still declined, untouched.
    const other = await serve(adapter, asking(cwd, [user("x"), { role: "assistant", content: [{ type: "tool_use", id: "toolu_other", name: "Read", input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_other", content: "ok" }] }]), { who: { session: "s-4" } });
    assert.equal(other.outcome.declined, true);
  } finally {
    await pool.close();
  }
});

test("a compaction while agy's question waits does not wait for it, and the answer after it still continues the turn", async () => {
  const { adapter, pool } = rig({ compactionWaitMs: 5_000 });
  const cwd = workdir();
  try {
    const card = await serve(adapter, asking(cwd, [user("ask")]));
    const [use] = toolUses(card.text);
    const started = Date.now();
    const compact = await serve(adapter, request(cwd, [user("ask"), cardMessage(card.text), user(COMPACT_INSTRUCTION)]), { who: { session: "s-1", compaction: true } });
    assert.equal(compact.status, 200);
    assert.ok(Date.now() - started < 4_000, "not held for the compaction wait");
    assert.match(compact.outcome.note!, /waits for the person's answer/);
    assert.equal(pool.questions.size, 1);
    const answered = await serve(adapter, asking(cwd, [user("ask"), cardMessage(card.text), answeredResult(use!.id, [[COLOR, "red"]])]));
    assert.equal(answer(answered.text), ` answers: {"action":"accept","content":{"q1":"1"}}`);
  } finally {
    await pool.close();
  }
});

test("a replay and a compaction's transcript tell agy the questions it asked on a card and the person's answers, in our own words", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const card = await serve(adapter, asking(cwd, [user("ask")]));
    const [use] = toolUses(card.text);
    const done = await serve(adapter, asking(cwd, [user("ask"), cardMessage(card.text), answeredResult(use!.id, [[COLOR, "blue"]])]));
    const history = [user("ask"), cardMessage(card.text), answeredResult(use!.id, [[COLOR, "blue"]]), assistant(answer(done.text))];
    // Another conversation with the same history (no agy session of its own): replayed.
    const replayed = await serve(adapter, asking(cwd, [...history, user("hello")]), { who: { session: "s-other" } });
    assert.equal(info(replayed.text).replay, true);
    const told = prompts().at(-1)!.prompt!;
    assert.match(told, /Assistant: Let me ask\.\n\nYou asked: "Which color should I use\?" \(red \/ blue\)/);
    assert.match(told, /User: The person answered: "Which color should I use\?": blue/);
    // A compaction written from the transcript.
    await serve(adapter, request(cwd, [...history, user(COMPACT_INSTRUCTION)]), { who: { session: "s-third", compaction: true } });
    const summary = prompts().at(-1)!.prompt!;
    assert.match(summary, /^Conversation to summarize:/);
    assert.match(summary, /You asked: "Which color should I use\?" \(red \/ blue\)/);
    assert.match(summary, /The person answered: "Which color should I use\?": blue/);
    assertNoClaudeCodeWords();
  } finally {
    await pool.close();
  }
});

test("a single question whose agy message only counts the questions is asked by its field's title", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  const TARGET = "Choose a deployment target";
  try {
    const card = await serve(adapter, asking(cwd, [user("ask generic")]));
    const [use] = toolUses(card.text);
    assert.deepEqual(use!.input.questions.map((q) => [q.question, q.options?.map((o) => o.label)]), [[TARGET, ["staging", "production"]]]);
    const answered = await serve(adapter, asking(cwd, [user("ask generic"), cardMessage(card.text), answeredResult(use!.id, [[TARGET, "production"]])]));
    assert.deepEqual(elicitations(), [{ action: "accept", content: { q1: "2" } }]);
    assert.equal(stopReason(answered.text), "end_turn");
  } finally {
    await pool.close();
  }
});

// ---- agy's task list as Claude Code's task card (§4d-iii "Task list") ----------------------------

const TODO_TOOL_DEF = { name: "TodoWrite", description: "Update the todo list", input_schema: { type: "object" } };
/** Claude Code's deferred-tools notice as 2.1.339 sends it with `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` (a `system` message). */
const DEFERRED_TASKS = { role: "system", content: [{ type: "text", text: "The following deferred tools are now available via ToolSearch. Their schemas are NOT loaded — calling them directly will fail with InputValidationError. Use ToolSearch with query \"select:<name>[,<name>...]\" to load tool schemas before calling them:\nExitPlanMode\nMcpTaskCheck: When the user asks how a background MCP task is going, use it.\nTaskCreate\nTaskGet\nTaskList\nTaskStop\nTaskUpdate\nWebFetch\n\nAvailable agent types for the Agent tool:\n- claude: Catch-all." }] };
const tasking = (cwd: string, messages: unknown[], extra: Record<string, unknown> = {}) => asking(cwd, messages, { tools: [{ name: "SECRET_TOOL_DEFINITION", input_schema: { type: "object" } }, ASK_TOOL_DEF, TODO_TOOL_DEF], ...extra });
/** Claude Code's own words after a TodoWrite: they never reach agy. */
const TODO_RESULT = "Todos have been modified successfully. Ensure that you continue to use the todo list to track your progress.";
type TaskUse = { id: string; name: string; input: { todos?: { content: string; status: string }[]; subject?: string; taskId?: string; status?: string } };
const taskUses = (text: string): TaskUse[] => toolUses(text) as unknown as TaskUse[];
const resultsFor = (uses: { id: string }[], text: (use: TaskUse) => string = () => TODO_RESULT, isError = false) =>
  ({ role: "user", content: uses.map((use) => ({ type: "tool_result", tool_use_id: use.id, content: text(use as TaskUse), ...(isError ? { is_error: true } : {}) })) });
const todoStatuses = (use: TaskUse | undefined) => use?.input.todos?.map((todo) => `${todo.content}:${todo.status}`);

/** Serve a task-list turn card by card, each card's result answered by `result`, until it ends; the responses and the messages Claude Code then holds. */
async function followCards(adapter: AntigravityAgentAdapter, cwd: string, first: unknown[], make: typeof tasking = tasking, result: (uses: TaskUse[]) => unknown = (uses) => resultsFor(uses), who?: AgentRequest) {
  let messages = first;
  const served: Served[] = [];
  for (let i = 0; i < 12; i++) {
    const one = await serve(adapter, make(cwd, messages), who ? { who } : {});
    assertBlocksWellFormed(one.text);
    served.push(one);
    if (stopReason(one.text) !== "tool_use") break;
    messages = [...messages, cardMessage(one.text), result(taskUses(one.text))];
  }
  return { served, messages };
}

test("task card helpers: the offered task tools, agy's statuses in Claude Code's words, TaskCreate ids and the calls a change needs", () => {
  assert.deepEqual([...offeredTools({ tools: [{ name: "Bash" }, { name: "TodoWrite" }] })], ["Bash", "TodoWrite"]);
  const deferred = offeredTools({ tools: [{ name: "Bash" }], messages: [{ role: "user", content: "hi" }, DEFERRED_TASKS] });
  assert.ok(["TaskCreate", "TaskUpdate", "McpTaskCheck", "ExitPlanMode"].every((name) => deferred.has(name)));
  assert.ok(!deferred.has("Available"), "the list ends at the blank line");
  // The person's own words are not Claude Code's notice.
  assert.ok(!offeredTools({ messages: [{ role: "user", content: DEFERRED_TASKS.content }] }).has("TaskCreate"));
  assert.equal(taskTools(new Set(["TodoWrite", "TaskCreate", "TaskUpdate"])), "todo");
  assert.equal(taskTools(new Set(["TaskCreate", "TaskUpdate"])), "tasks");
  assert.equal(taskTools(new Set(["TaskCreate"])), undefined);
  assert.equal(taskTools(new Set(["Bash", "AskUserQuestion"])), undefined);
  assert.deepEqual(["done", "completed", "in_progress", "pending", "odd"].map(taskStatus), ["completed", "completed", "in_progress", "pending", "pending"]);
  const todo = todoCall([{ title: "A", status: "done" }, { title: "B", status: "in_progress" }]);
  assert.ok(isTaskToolId(todo.id) && isRouterToolId(todo.id) && !isQuestionToolId(todo.id));
  assert.deepEqual(todo.input, { todos: [{ content: "A", status: "completed", activeForm: "A" }, { content: "B", status: "in_progress", activeForm: "B" }] });
  // TaskCreate / TaskUpdate: create first, statuses once Claude Code named the ids, deletes for entries agy dropped.
  const book: TaskBook = new Map();
  const steps = [{ title: "A", status: "in_progress" }, { title: "B", status: "pending" }];
  assert.equal(taskChanges(steps, book), true);
  const created = taskCalls(steps, book);
  assert.deepEqual(created.map((call) => [call.name, (call.input as { subject: string }).subject]), [["TaskCreate", "A"], ["TaskCreate", "B"]]);
  noteResults(created, new Map([[created[0]!.id, { text: "Task #7 created successfully: A", isError: false }], [created[1]!.id, { text: "No such tool available: TaskCreate", isError: true }]]), book);
  assert.deepEqual([...book], [["A", { id: "7", status: "pending" }]], "an entry not created is not booked, so it is offered again");
  assert.equal(taskChanges(steps, book), true);
  const next = taskCalls(steps, book);
  assert.deepEqual(next.map((call) => [call.name, call.input]), [["TaskUpdate", { taskId: "7", status: "in_progress" }], ["TaskCreate", { subject: "B", description: "B", activeForm: "B" }]]);
  noteResults(next, new Map([[next[0]!.id, { text: "Updated task #7 status", isError: false }], [next[1]!.id, { text: "Task #8 created successfully: B", isError: false }]]), book);
  assert.equal(taskChanges(steps, book), false);
  assert.deepEqual(taskCalls([{ title: "B", status: "done" }], book).map((call) => call.input), [{ taskId: "7", status: "deleted" }, { taskId: "8", status: "completed" }]);
});

test("two steps with the same title are two tasks: each keeps its own id and status", () => {
  const book: TaskBook = new Map();
  const steps = [{ title: "Run tests", status: "done" }, { title: "Fix the bug", status: "in_progress" }, { title: "Run tests", status: "pending" }];
  const created = taskCalls(steps, book);
  assert.deepEqual(created.map((call) => [call.name, (call.input as { subject: string }).subject]), [["TaskCreate", "Run tests"], ["TaskCreate", "Fix the bug"], ["TaskCreate", "Run tests"]]);
  noteResults(created, new Map(created.map((call, at) => [call.id, { text: `Task #${at + 1} created successfully: ${(call.input as { subject: string }).subject}`, isError: false }])), book);
  assert.equal(book.size, 3, "the second create does not replace the first");
  const statuses = taskCalls(steps, book);
  assert.deepEqual(statuses.map((call) => call.input), [{ taskId: "1", status: "completed" }, { taskId: "2", status: "in_progress" }]);
  noteResults(statuses, new Map(statuses.map((call) => [call.id, { text: "Updated", isError: false }])), book);
  assert.equal(taskChanges(steps, book), false);
  // The second run starts: only its own task moves; dropping it deletes that one alone.
  assert.deepEqual(taskCalls([steps[0]!, steps[1]!, { title: "Run tests", status: "in_progress" }], book).map((call) => call.input), [{ taskId: "3", status: "in_progress" }]);
  assert.deepEqual(taskCalls([steps[0]!, steps[1]!], book).map((call) => call.input), [{ taskId: "3", status: "deleted" }]);
});

test("dropping the first of two same-titled steps deletes that step's task, not the completed one that stayed", () => {
  const book: TaskBook = new Map();
  const both = [{ title: "Run tests", status: "pending" }, { title: "Run tests", status: "done" }];
  const created = taskCalls(both, book);
  noteResults(created, new Map(created.map((call, at) => [call.id, { text: `Task #${at + 1} created successfully: Run tests`, isError: false }])), book);
  const settled = taskCalls(both, book);
  noteResults(settled, new Map(settled.map((call) => [call.id, { text: "Updated", isError: false }])), book);
  assert.deepEqual([...book.values()], [{ id: "1", status: "pending" }, { id: "2", status: "completed" }]);
  // agy drops the pending one: its task (#1) is deleted; the completed one (#2) is left alone.
  const dropped = [{ title: "Run tests", status: "done" }];
  assert.deepEqual(taskCalls(dropped, book).map((call) => call.input), [{ taskId: "1", status: "deleted" }]);
  // The other way: the completed one is dropped, the pending one stays.
  assert.deepEqual(taskCalls([{ title: "Run tests", status: "pending" }], book).map((call) => call.input), [{ taskId: "2", status: "deleted" }]);
  // The first one completes: only its own task moves, in list order.
  assert.deepEqual(taskCalls([{ title: "Run tests", status: "done" }, { title: "Run tests", status: "done" }], book).map((call) => call.input),
    [{ taskId: "1", status: "completed" }]);
  // After the delete result, a new namesake is its own task, and later steps keep their ids (nothing is renumbered).
  const dropCalls = taskCalls(dropped, book);
  noteResults(dropCalls, new Map(dropCalls.map((call) => [call.id, { text: "Updated task #1 deleted", isError: false }])), book);
  assert.deepEqual([...book], [["Run tests\u00002", { id: "2", status: "completed" }]]);
  assert.equal(taskChanges(dropped, book), false, "the list matches the book as it stands");
  const again = [{ title: "Run tests", status: "done" }, { title: "Run tests", status: "pending" }];
  const more = taskCalls(again, book);
  assert.deepEqual(more.map((call) => [call.name, call.entry]), [["TaskCreate", "Run tests"]]);
  noteResults(more, new Map([[more[0]!.id, { text: "Task #3 created successfully: Run tests", isError: false }]]), book);
  assert.equal(taskChanges(again, book), false);
  assert.deepEqual(taskCalls([{ title: "Run tests", status: "done" }], book).map((call) => call.input), [{ taskId: "3", status: "deleted" }]);
});

test("the task book changes only by Claude Code's successful results: a refused or interrupted update is sent again", () => {
  const book: TaskBook = new Map([["A", { id: "7", status: "pending" }], ["B", { id: "8", status: "pending" }]]);
  const steps = [{ title: "A", status: "in_progress" }];
  // The card goes out and never comes back (interrupted): Claude Code's list is as it was.
  const lost = taskCalls(steps, book);
  assert.deepEqual(lost.map((call) => call.input), [{ taskId: "8", status: "deleted" }, { taskId: "7", status: "in_progress" }]);
  assert.deepEqual([...book], [["A", { id: "7", status: "pending" }], ["B", { id: "8", status: "pending" }]]);
  assert.equal(taskChanges(steps, book), true, "the change is still owed");
  // Refused updates change nothing; a successful one is booked.
  const again = taskCalls(steps, book);
  assert.equal(noteResults(again, new Map([[again[0]!.id, { text: "<tool_use_error>Task #8 not found</tool_use_error>", isError: true }], [again[1]!.id, { text: "Updated task #7 status", isError: false }]]), book), false);
  assert.deepEqual([...book], [["A", { id: "7", status: "in_progress" }], ["B", { id: "8", status: "pending" }]]);
  const last = taskCalls(steps, book);
  assert.deepEqual(last.map((call) => call.input), [{ taskId: "8", status: "deleted" }]);
  assert.equal(noteResults(last, new Map([[last[0]!.id, { text: "Updated task #8 deleted", isError: false }]]), book), true);
  assert.deepEqual([...book], [["A", { id: "7", status: "in_progress" }]]);
  assert.equal(taskChanges(steps, book), false);
});

test("agy's task list becomes Claude Code's TodoWrite card at each change, and the result resumes the same agy turn", async () => {
  const { adapter, pool, store } = rig({ taskCardGapMs: 0 });
  const cwd = workdir();
  try {
    const { served, messages } = await followCards(adapter, cwd, [user("task list")]);
    assert.deepEqual(served.map((one) => stopReason(one.text)), ["tool_use", "tool_use", "tool_use", "tool_use", "end_turn"]);
    assert.deepEqual(served.map((one) => taskUses(one.text).map((use) => use.name)), [["TodoWrite"], ["TodoWrite"], ["TodoWrite"], ["TodoWrite"], []]);
    assert.deepEqual(served.slice(0, 4).map((one) => todoStatuses(taskUses(one.text)[0])), [
      ["Create a.txt:in_progress", "Create b.txt:pending", "Show both:pending"],
      ["Create a.txt:completed", "Create b.txt:in_progress", "Show both:pending"],
      ["Create a.txt:completed", "Create b.txt:completed", "Show both:in_progress"],
      ["Create a.txt:completed", "Create b.txt:completed", "Show both:completed"],
    ]);
    assert.ok(served.slice(0, 4).every((one) => taskUses(one.text).every((use) => isTaskToolId(use.id))));
    // agy's words stay where it said them: each card after the text before it, never inside it.
    assert.deepEqual(served.map((one) => answer(one.text)), ["", "Creating a.txt.", " Now b.txt.", "", " All done."]);
    assert.deepEqual(served.map((one) => one.outcome.stopReason), ["tool_use", "tool_use", "tool_use", "tool_use", "end_turn"]);
    assert.ok(served.slice(0, 4).every((one) => /agy's task list \(TodoWrite\) sent as a task card/.test(one.outcome.note!)));
    // The list is the card, not the thinking block's checklist as well.
    assert.ok(served.every((one) => !/☐|☑/.test(progress(one.text))));
    assert.equal(prompts().length, 1, "one agy prompt for the whole turn");
    assert.equal(pool.turns.size, 0);
    assert.equal(pool.questions.size, 0);
    assert.ok(!agyLog().some((e) => /Todos have been modified|TodoWrite/.test(JSON.stringify(e))), "neither the tool nor Claude Code's words reach agy");
    assert.ok(!agyLog().some((e) => e.violation));
    // The turn's split responses add up to the conversation Claude Code holds: the next turn is warm.
    const next = await serve(adapter, tasking(cwd, [...messages, assistant(answer(served.at(-1)!.text)), user("hello")]));
    const two = info(next.text);
    assert.deepEqual([two.replay, two.turns], [false, 2]);
    assert.match(next.outcome.note!, /continuing warm session/);
    assert.notEqual(binding(store, "main\0s-1")?.historyDigest, null);
  } finally {
    await pool.close();
  }
});

test("task cards are coalesced: a list that changes again within the gap waits, and the last list goes out before the turn ends", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const { served } = await followCards(adapter, cwd, [user("task list")]);
    assert.deepEqual(served.map((one) => stopReason(one.text)), ["tool_use", "tool_use", "end_turn"]);
    assert.deepEqual(todoStatuses(taskUses(served[0]!.text)[0]), ["Create a.txt:in_progress", "Create b.txt:pending", "Show both:pending"]);
    assert.deepEqual(todoStatuses(taskUses(served[1]!.text)[0]), ["Create a.txt:completed", "Create b.txt:completed", "Show both:completed"]);
    assert.equal(answer(served[1]!.text), "Creating a.txt. Now b.txt. All done.");
    // The answer was over before the last list went out: the turn's last response closes it in a line, never empty
    // (Claude Code asks again for "visible output" after an empty one).
    assert.equal(answer(served[2]!.text), "✓ Done.");
    assert.equal(prompts().length, 1);
  } finally {
    await pool.close();
  }
});

test("an error result for a task card does not stop agy's turn", async () => {
  const { adapter, pool } = rig({ taskCardGapMs: 0 });
  const cwd = workdir();
  try {
    const { served } = await followCards(adapter, cwd, [user("task list")], tasking, (uses) => resultsFor(uses, () => "<tool_use_error>Error: No such tool available: TodoWrite.</tool_use_error>", true));
    assert.equal(served.length, 5);
    assert.equal(stopReason(served.at(-1)!.text), "end_turn");
    assert.equal(answer(served.at(-1)!.text), " All done.");
    assert.ok(agyLog().some((e) => (e as { taskListDone?: boolean }).taskListDone));
  } finally {
    await pool.close();
  }
});

test("TaskCreate and TaskUpdate where Claude Code offers them: created once, statuses set by the ids it gave", async () => {
  const { adapter, pool } = rig({ taskCardGapMs: 0 });
  const cwd = workdir();
  let n = 0;
  const ids = new Map<string, string>();
  const created = (use: TaskUse) => {
    if (use.name === "TaskCreate") {
      ids.set(String(++n), use.input.subject!);
      return `Task #${n} created successfully: ${use.input.subject}`;
    }
    return `Updated task #${use.input.taskId} status`;
  };
  try {
    const make = (dir: string, messages: unknown[]) => asking(dir, [messages[0], DEFERRED_TASKS, ...messages.slice(1)]);
    const { served } = await followCards(adapter, cwd, [user("task list")], make, (uses) => resultsFor(uses, created));
    const calls = served.flatMap((one) => taskUses(one.text).map((use) => use.name === "TaskCreate" ? `create ${use.input.subject}` : `#${use.input.taskId} ${use.input.status}`));
    assert.deepEqual(calls.filter((call) => call.startsWith("create")), ["create Create a.txt", "create Create b.txt", "create Show both"], "each entry created once");
    // The statuses end where agy's list ends.
    const last = new Map<string, string>();
    for (const call of calls) if (call.startsWith("#")) last.set(call.split(" ")[0]!, call.split(" ")[1]!);
    assert.deepEqual([...last].sort(), [["#1", "completed"], ["#2", "completed"], ["#3", "completed"]]);
    assert.equal(stopReason(served.at(-1)!.text), "end_turn");
    assert.equal(prompts().length, 1);
    assert.ok(!agyLog().some((e) => /created successfully|TaskCreate/.test(JSON.stringify(e))));
  } finally {
    await pool.close();
  }
});

/** The Claude desktop app's task list tool exactly as its 2.1.335 request offers it (bodyripple session f2fb5745, `api-request-shape` tools[31]). */
const UPDATE_PLAN_TOOL_DEF = {"name": "mcp__ccd_turn__update_plan", "description": "Keep the task list the app shows under your latest message while you work. Every request that edits files or runs more than one command gets one (implement-and-test, investigate-then-fix, anything the user listed); only a single-command answer or pure conversation does not.\n\nNever spend a message on this tool alone: send it IN THE SAME MESSAGE as another tool call (in parallel), so it costs no extra round trip.\n- First call: with the VERY FIRST tool call of the turn, even one that only reads or lists files: {\"intro\": \"...\", \"items\": [...]}, the whole plan in order, short imperative phrases (at most ~7 words, no numbering), the step you are starting \"in_progress\", the rest \"pending\". If you must look around first, make \"Look at how X is set up\" step one and refine the list once you know.\n- Next step: {\"advance\": true} alongside the call that begins it (completes the in_progress step, starts the next pending one); leave the last step in_progress: the app checks it off when your turn ends normally.\n- Out of order: {\"done\": [2], \"start\": 4} (1-based).\n- Plan changed, including right after the user interrupts or sends a new instruction mid-task: {\"items\": [...]} again, the new whole list, so the pinned list never shows an abandoned plan.\n- Every {\"items\"} call says in \"scope\" what this request is to the session: \"first_task\" (nothing finished here yet); after that, \"new_task\" (unrelated work: it builds on nothing done, found or decided here) or \"continuation\" (everything else: anything a few tool calls settle, the next iteration, acting on what you just investigated or suggested, even if that work gets its own commit or PR; when unsure, this one). A \"new_task\" turn opens with a start_session offer and reaches this call only if the user chose Do it here.\nKeep exactly one step in_progress while working. Do not also write the plan as a numbered list in your message: the pinned list is the plan.", "input_schema": {"type": "object", "properties": {"intro": {"description": "Required with items: one short sentence telling the user what you are about to do. The app shows it above the list.", "type": "string"}, "scope": {"type": "string", "enum": ["first_task", "continuation", "new_task"], "description": "Required with items: \"first_task\", \"continuation\" or \"new_task\" (see the tool description). Omit on advance / done / start updates."}, "items": {"type": "array", "items": {"type": "object", "properties": {"content": {"type": "string"}, "status": {"type": "string", "enum": ["pending", "in_progress", "completed"]}, "session": {"description": "When you delegated this step to a session you started: that session's short name (from start_session's result). The app shows its live state on the step.", "type": "string"}}, "required": ["content", "status"], "additionalProperties": {}}, "description": "The whole plan, in order (1–12 steps); replaces the previous list."}, "advance": {"type": "boolean"}, "done": {"type": "array", "items": {"type": "number"}}, "start": {"type": "number"}}, "$schema": "http://json-schema.org/draft-07/schema#"}, "eager_input_streaming": true};
const appTasking = (cwd: string, messages: unknown[], extra: Record<string, unknown> = {}) => asking(cwd, messages, { tools: [{ name: "SECRET_TOOL_DEFINITION", input_schema: { type: "object" } }, ASK_TOOL_DEF, UPDATE_PLAN_TOOL_DEF], ...extra });
type ListUse = { id: string; name: string; input: { intro: string; scope: string; items: { content: string; status: string }[] } };
const planStatuses = (use: ListUse) => use.input.items.map((item) => `${item.content}:${item.status}`);

test("the desktop app's update_plan: offered after Claude Code's own task tools, the whole list in its schema", () => {
  const offered = offeredTools({ tools: [UPDATE_PLAN_TOOL_DEF] });
  assert.equal(taskTools(offered), "plan");
  assert.equal(taskTools(new Set([...offered, "TodoWrite"])), "todo", "the CLI's own tools come first");
  assert.equal(taskTools(new Set([...offered, "TaskCreate", "TaskUpdate"])), "tasks");
  const call = planListCall([{ title: "Read the files", status: "done" }, { title: "Write the fix", status: "in_progress" }, { title: "Run the tests", status: "pending" }], "first_task")!;
  assert.equal(call.name, PLAN_TOOL);
  assert.ok(isTaskToolId(call.id));
  assert.deepEqual(call.input, { intro: "Write the fix", scope: "first_task", items: [
    { content: "Read the files", status: "completed" }, { content: "Write the fix", status: "in_progress" }, { content: "Run the tests", status: "pending" },
  ] });
  // The input fits the real schema: required fields, the enums, 1–12 entries.
  const schema = UPDATE_PLAN_TOOL_DEF.input_schema.properties;
  const input = call.input as ListUse["input"];
  assert.ok(schema.scope.enum.includes(input.scope));
  assert.ok(input.items.every((item) => schema.items.items.properties.status.enum.includes(item.status) && typeof item.content === "string"));
  // Nothing in progress: the first open entry is the intro; none open (a finished list), the last.
  assert.equal((planListCall([{ title: "A", status: "done" }, { title: "B", status: "done" }], "continuation")!.input as ListUse["input"]).intro, "B");
  assert.equal((planListCall([{ title: "A", status: "done" }, { title: "B", status: "pending" }], "continuation")!.input as ListUse["input"]).intro, "B");
  assert.equal((planListCall([{ title: "A", status: "done" }], "continuation")!.input as ListUse["input"]).intro, "A");
  assert.equal(planListCall([], "first_task"), undefined, "the tool takes 1–12 entries");
  // Past 12 entries: the 12 around the first open one.
  const long = Array.from({ length: 15 }, (_, at) => ({ title: `S${at + 1}`, status: at < 9 ? "done" : at === 9 ? "in_progress" : "pending" }));
  assert.deepEqual((planListCall(long, "continuation")!.input as ListUse["input"]).items.map((item) => item.content), Array.from({ length: 12 }, (_, at) => `S${at + 4}`));
});

test("a long update_plan list always shows its entry in progress, and its key is what the card shows", () => {
  // agy started entry 14 while 2–13 are still open: the window from the first open entry would end at 13.
  const late = Array.from({ length: 15 }, (_, at) => ({ title: `S${at + 1}`, status: at === 0 ? "done" : at === 13 ? "in_progress" : "pending" }));
  const call = planListCall(late, "continuation")!;
  const input = call.input as ListUse["input"];
  assert.equal(input.items.length, 12);
  assert.ok(input.items.some((item) => item.content === "S14" && item.status === "in_progress"), "the intro's entry is on the card");
  assert.equal(input.intro, "S14");
  assert.deepEqual(input.items.map((item) => item.content), Array.from({ length: 12 }, (_, at) => `S${at + 3}`));
  // The key is the card's intro and entries: not its scope, not the entries the window leaves out.
  const once = planListKey(planListCall(late, "first_task")!);
  assert.equal(planListKey(call), once, "scope is the conversation's, not the list's");
  const outside = late.map((step, at) => at === 0 ? { ...step, title: "S1 renamed" } : step);
  assert.equal(planListKey(planListCall(outside, "continuation")!), once, "an entry off the card changes nothing on it");
  const inside = late.map((step, at) => at === 12 ? { ...step, status: "done" } : step);
  assert.notEqual(planListKey(planListCall(inside, "continuation")!), once);
});

/** The phone's tracker (packages/remote) fed what Claude Code ran of a turn's cards: the list it shows after them. */
function phoneList(served: Served[], result: (use: ListUse) => { ok: boolean; text: string } = () => ({ ok: true, text: "Plan updated." })) {
  const tracker = new TaskPlan();
  tracker.newTurn();
  for (const one of served) {
    for (const use of toolUses(one.text) as unknown as ListUse[]) {
      tracker.call(use.id, use.name, use.input as unknown as Record<string, unknown>);
      const { ok, text } = result(use);
      tracker.result(use.id, ok, text);
    }
  }
  return tracker.list;
}

test("agy's task list becomes the desktop app's update_plan card: first_task once, then continuation, and the finished list before the closing words", async () => {
  const { adapter, pool } = rig({ taskCardGapMs: 0 });
  const cwd = workdir();
  try {
    const { served, messages } = await followCards(adapter, cwd, [user("task list")], appTasking, (uses) => resultsFor(uses, () => "Plan updated."));
    assert.deepEqual(served.map((one) => stopReason(one.text)), ["tool_use", "tool_use", "tool_use", "tool_use", "end_turn"]);
    const uses = served.slice(0, 4).map((one) => toolUses(one.text) as unknown as ListUse[]);
    assert.ok(uses.every((list) => list.length === 1 && list[0]!.name === PLAN_TOOL && isTaskToolId(list[0]!.id)));
    assert.deepEqual(uses.map((list) => planStatuses(list[0]!)), [
      ["Create a.txt:in_progress", "Create b.txt:pending", "Show both:pending"],
      ["Create a.txt:completed", "Create b.txt:in_progress", "Show both:pending"],
      ["Create a.txt:completed", "Create b.txt:completed", "Show both:in_progress"],
      // agy's finished list goes out too: the app's own check-off at the turn's end never reaches the phone.
      ["Create a.txt:completed", "Create b.txt:completed", "Show both:completed"],
    ]);
    assert.deepEqual(uses.map((list) => list[0]!.input.scope), ["first_task", "continuation", "continuation", "continuation"]);
    assert.deepEqual(uses.map((list) => list[0]!.input.intro), ["Create a.txt", "Create b.txt", "Show both", "Show both"], "agy's own step titles");
    assert.equal(answer(served.at(-1)!.text), " All done.", "the closing words come after the last card, alone in the turn's last response");
    // The phone's tracker ends at completed: nothing left running under the answer.
    const phone = phoneList(served);
    assert.ok(phone.length === 3 && phone.every((step) => step.status === "completed"));
    assert.deepEqual(shownPlan(phone), []);
    assert.ok(served.every((one) => !/☐|☑/.test(progress(one.text))), "the list is the card, not the checklist too");
    assert.equal(prompts().length, 1);
    assert.ok(!agyLog().some((e) => /Plan updated|update_plan/.test(JSON.stringify(e))), "neither the tool nor the app's words reach agy");
    // The conversation's next list is a continuation from its first card.
    const next = await serve(adapter, appTasking(cwd, [...messages, assistant(answer(served.at(-1)!.text)), user("task list")]));
    assert.equal((toolUses(next.text) as unknown as ListUse[])[0]?.input.scope, "continuation");
  } finally {
    await pool.close();
  }
});

test("an update_plan the app refuses is not sent again until agy's list changes, and the next list is still first_task", async () => {
  const { adapter, pool } = rig({ taskCardGapMs: 0 });
  const cwd = workdir();
  try {
    const { served } = await followCards(adapter, cwd, [user("task list")], appTasking, (uses) => resultsFor(uses, () => "<tool_use_error>Error: No such tool available</tool_use_error>", true));
    assert.equal(stopReason(served.at(-1)!.text), "end_turn");
    const scopes = served.flatMap((one) => (toolUses(one.text) as unknown as ListUse[]).map((use) => use.input.scope));
    assert.deepEqual(scopes, ["first_task", "first_task", "first_task", "first_task"]);
    assert.equal(answer(served.at(-1)!.text), " All done.");
  } finally {
    await pool.close();
  }
});

test("a refused update_plan shows that list as the thinking block's checklist; the next change is judged against the list the app took", async () => {
  const { adapter, pool } = rig({ taskCardGapMs: 0 });
  const cwd = workdir();
  try {
    // The app takes every list but the second.
    let n = 0;
    const { served } = await followCards(adapter, cwd, [user("task list")], appTasking, (uses) => ++n === 2
      ? resultsFor(uses, () => "<tool_use_error>Error: the app could not show the list</tool_use_error>", true)
      : resultsFor(uses, () => "Plan updated."));
    assert.equal(stopReason(served.at(-1)!.text), "end_turn");
    const lists = served.flatMap((one) => (toolUses(one.text) as unknown as ListUse[]).map(planStatuses));
    assert.equal(lists.length, 4, "every change goes out; none is sent twice");
    // The response after the refused card carries agy's list as a checklist, the entry in progress live.
    assert.match(progress(served[2]!.text), /Plan:\n☑ Create a\.txt\n☐ Create b\.txt\n☐ Show both/);
    assert.ok(served.filter((_, at) => at !== 2).every((one) => !/☐|☑/.test(progress(one.text))), "only the refused update is a checklist");
    // The pinned list ends where agy's did, on the desktop and on the phone.
    assert.deepEqual(lists.at(-1), ["Create a.txt:completed", "Create b.txt:completed", "Show both:completed"]);
    const phone = phoneList(served, (use) => use.input.items[1]?.status === "in_progress" && use.input.items[2]?.status === "pending" ? { ok: false, text: "refused" } : { ok: true, text: "Plan updated." });
    assert.ok(phone.every((step) => step.status === "completed"));
  } finally {
    await pool.close();
  }
});

test("agy's finished list held back by the card gap goes out before the answer's closing words, never after them", async () => {
  const { adapter, pool } = rig({ taskCardGapMs: 60_000 });
  const cwd = workdir();
  try {
    const { served } = await followCards(adapter, cwd, [user("task list")], appTasking, (uses) => resultsFor(uses, () => "Plan updated."));
    assert.deepEqual(served.map((one) => stopReason(one.text)), ["tool_use", "tool_use", "end_turn"]);
    const lists = served.flatMap((one) => (toolUses(one.text) as unknown as ListUse[]).map(planStatuses));
    assert.deepEqual(lists, [
      ["Create a.txt:in_progress", "Create b.txt:pending", "Show both:pending"],
      ["Create a.txt:completed", "Create b.txt:completed", "Show both:completed"],
    ]);
    assert.ok(!answer(served[1]!.text).includes("All done"), "the finished list's card does not follow the closing words");
    assert.equal(answer(served.at(-1)!.text), " All done.");
  } finally {
    await pool.close();
  }
});

test("an update_plan card whose result does not come in time is dropped, never agy's turn: a late result still continues it", async () => {
  const { adapter, pool } = rig({ taskCardGapMs: 0, taskCardMs: 150 });
  const cwd = workdir();
  try {
    const first = await serve(adapter, appTasking(cwd, [user("task list")]));
    assert.equal(stopReason(first.text), "tool_use");
    // The app does not answer the card for longer than its wait: agy works on to the end of its list.
    const deadline = Date.now() + 3_000;
    while (!agyLog().some((e) => (e as { taskListDone?: boolean }).taskListDone) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    assert.ok(agyLog().some((e) => (e as { taskListDone?: boolean }).taskListDone), "agy's turn was not cancelled over the task list card");
    assert.ok(!agyLog().some((e) => e.method === "session/cancel"), "agy was never cancelled");
    // The result, late, continues the turn: the rest of agy's work, then its words.
    const { served } = await followCards(adapter, cwd, [user("task list"), cardMessage(first.text), resultsFor(taskUses(first.text), () => "Plan updated.")], appTasking, (uses) => resultsFor(uses, () => "Plan updated."));
    assert.equal(stopReason(served.at(-1)!.text), "end_turn");
    assert.equal(answer(served.at(-1)!.text), " All done.");
    assert.equal(prompts().length, 1);
  } finally {
    await pool.close();
  }
});

/** Wait for `done` to hold, for up to `ms`. */
async function until(done: () => boolean, ms = 3_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!done() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  return done();
}

/** A stopped agy is gone soon, not at once: on a slow Windows runner the kill alone takes longer than a fixed pause. */
async function gone(pid: number, what: string): Promise<void> {
  assert.ok(await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }), what);
}

test("the app's task list never goes out ahead of agy's question: the question card first, the list after it", async () => {
  // agy's list changes inside the gap, and agy then asks with no tool between: the question is the first
  // boundary the gap allows, and the list card must not stand before it (red-team round 2, 2026-12-10).
  const { adapter, pool } = rig({ taskCardGapMs: 150 });
  const cwd = workdir();
  try {
    const answerCard = (uses: TaskUse[]) => uses[0]?.name === "AskUserQuestion" ? answeredResult(uses[0].id, [[COLOR, "red"]]) : resultsFor(uses, () => "Plan updated.");
    const { served } = await followCards(adapter, cwd, [user("list then ask")], appTasking, answerCard);
    const kinds = served.map((one) => taskUses(one.text).map((use) => use.name === "AskUserQuestion" ? "ask" : use.name === UPDATE_PLAN_TOOL_DEF.name ? "list" : use.name).join(","));
    assert.deepEqual(kinds, ["list", "ask", "list", ""]);
    assert.deepEqual(planStatuses(taskUses(served[2]!.text)[0] as unknown as ListUse), ["Build:completed", "Report:completed"]);
    assert.deepEqual(elicitations(), [{ action: "accept", content: { q1: "1" } }]);
    assert.equal(answer(served.at(-1)!.text), " All done.");
  } finally {
    await pool.close();
  }
});

test("agy's question behind an unanswered task list card: a late result brings the question card, and with none the turn is let go, never held for good", async () => {
  const { adapter, pool } = rig({ taskCardGapMs: 0, taskCardMs: 100, questionMs: 300 });
  const cwd = workdir();
  try {
    // The app answers the list card late, after agy asked: the question card goes out on that result.
    const late = { session: "s-late" };
    const first = await serve(adapter, appTasking(cwd, [user("list then ask")]), { who: late });
    assert.deepEqual(taskUses(first.text).map((use) => use.name), [UPDATE_PLAN_TOOL_DEF.name]);
    await new Promise((r) => setTimeout(r, 450));
    const asked = await serve(adapter, appTasking(cwd, [user("list then ask"), cardMessage(first.text), resultsFor(taskUses(first.text), () => "Plan updated.")]), { who: late });
    assert.deepEqual(taskUses(asked.text).map((use) => use.name), ["AskUserQuestion"]);
    // No result ever: once agy waits on its question behind the card, the turn is let go after `questionMs`.
    const never = { session: "s-never" };
    const stuck = await serve(adapter, appTasking(cwd, [user("list then ask")]), { who: never });
    assert.equal(stopReason(stuck.text), "tool_use");
    assert.ok(await until(() => [...pool.turns].some((turn) => turn.session === "s-never" && turn.waiting)), "agy waits on the person: a restart may go ahead");
    assert.ok(await until(() => ![...pool.turns].some((turn) => turn.session === "s-never")), "the turn was let go");
    assert.ok(elicitations().some((one) => (one as { action?: string } | null)?.action === "cancel"), "agy's question was withdrawn");
  } finally {
    await pool.close();
  }
});

test("a task list card dropped for want of its result leaves the turn active while agy still works: a restart waits for it", async () => {
  const { adapter, pool } = rig({ taskCardGapMs: 0, taskCardMs: 100, questionMs: 300 });
  const cwd = workdir();
  try {
    const first = await serve(adapter, appTasking(cwd, [user("task list then build")]));
    assert.equal(stopReason(first.text), "tool_use");
    // Past the card's wait, agy's build still runs.
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(!agyLog().some((e) => (e as { buildDone?: boolean }).buildDone));
    assert.deepEqual([restartReport([...pool.turns], null, Date.now()).agyTurns, [...pool.turns].map((turn) => !!turn.waiting)], [1, [false]]);
    // agy's prompt over, nothing more of agy's to wait for: the restart may go ahead, and the turn is let go.
    assert.ok(await until(() => [...pool.turns].some((turn) => turn.waiting)), "agy's prompt over");
    assert.ok(agyLog().some((e) => (e as { buildDone?: boolean }).buildDone));
    assert.ok(await until(() => pool.turns.size === 0), "the turn was let go");
  } finally {
    await pool.close();
  }
});

test("a Stop while agy's task list card is out cancels agy's prompt at once, not after the card's wait", async () => {
  const { adapter, pool } = rig({ taskCardGapMs: 0, questionMs: 30_000 });
  const cwd = workdir();
  try {
    const first = await serve(adapter, appTasking(cwd, [user("task list then build")]));
    assert.equal(stopReason(first.text), "tool_use");
    const key = conversationKey("agy", "main\0s-1");
    assert.ok(pool.questions.get(key), "the task card is open");
    const started = Date.now();
    assert.notEqual(pool.steerStop(key), undefined, "the stop reached the open task card");
    assert.ok(await until(() => pool.turns.size === 0), "the turn ended");
    assert.ok(Date.now() - started < 3_000, "no wait for the card's deadline");
    assert.ok(agyLog().some((e) => e.method === "session/cancel"), "agy's prompt was cancelled");
    await new Promise((r) => setTimeout(r, 1_000));
    assert.ok(!agyLog().some((e) => (e as { buildDone?: boolean }).buildDone), "agy did not go on working behind the card");
  } finally {
    await pool.close();
  }
});

test("a Stop the mod names for an earlier turn leaves the next turn's card alone; one for the card's own turn, or naming none, withdraws it", async () => {
  const { adapter, pool } = rig({ taskCardGapMs: 0, questionMs: 30_000 });
  const cwd = workdir();
  try {
    const first = await serve(adapter, appTasking(cwd, [user("task list then build")]), { who: { session: "s-1", turnId: "turn-B" } });
    assert.equal(stopReason(first.text), "tool_use");
    const key = conversationKey("agy", "main\0s-1");
    assert.equal(pool.questions.get(key)?.turnId, "turn-B", "the card notes the turn it went out in");
    // The person's Esc on turn A, sent without waiting, arrives after turn B put its card out.
    assert.equal(pool.steerStop(key, "turn-A"), undefined, "a late stop of another turn is not this card's");
    assert.ok(pool.questions.get(key), "the card is still open");
    assert.ok(!agyLog().some((e) => e.method === "session/cancel"), "agy was not cancelled");
    assert.notEqual(pool.steerStop(key, "turn-B"), undefined, "the stop of the card's own turn reaches it");
    assert.ok(await until(() => pool.turns.size === 0), "the turn ended");
    assert.ok(agyLog().some((e) => e.method === "session/cancel"));
  } finally {
    await pool.close();
  }
  // A stop that names no turn (an older mod), or a card whose turn is unknown, is handled as before.
  const again = rig({ taskCardGapMs: 0, questionMs: 30_000 });
  try {
    const card = await serve(again.adapter, appTasking(workdir(), [user("task list then build")]), { who: { session: "s-2" } });
    assert.equal(stopReason(card.text), "tool_use", card.text);
    const key = conversationKey("agy", "main\0s-2");
    assert.ok(again.pool.questions.get(key), "the task card is open");
    assert.equal(again.pool.questions.get(key)?.turnId, undefined);
    assert.notEqual(again.pool.steerStop(key, "turn-A"), undefined, "a card of no known turn is withdrawn by any stop");
  } finally {
    await again.pool.close();
  }
});

test("after a router restart the task book is rebuilt from the history: Claude Code's tasks are updated, never created again", async () => {
  const first = rig();
  const cwd = workdir();
  let n = 0;
  const subjects = new Map<string, string>();
  const statuses = new Map<string, string>();
  const result = (uses: TaskUse[]) => ({
    role: "user", content: uses.map((use) => {
      if (use.name === "TaskCreate") {
        const id = String(++n);
        subjects.set(id, use.input.subject!);
        statuses.set(id, "pending");
        return { type: "tool_result", tool_use_id: use.id, content: `Task #${id} created successfully: ${use.input.subject}` };
      }
      if (use.input.status === "deleted") statuses.delete(use.input.taskId!);
      else statuses.set(use.input.taskId!, use.input.status!);
      return { type: "tool_result", tool_use_id: use.id, content: `Updated task #${use.input.taskId} status` };
    }),
  });
  const make = (dir: string, messages: unknown[]) => asking(dir, [messages[0], DEFERRED_TASKS, ...messages.slice(1)]);
  try {
    const one = await followCards(first.adapter, cwd, [user("task list")], make, result);
    assert.equal(stopReason(one.served.at(-1)!.text), "end_turn");
    const live = first.pool.taskBooks.get(conversationKey("agy", "main\0s-1"))!;
    const history = [...one.messages, assistant(answer(one.served.at(-1)!.text))];
    assert.deepEqual([...taskBookFrom(history)], [...live], "the history books what the live turn booked");
    await first.pool.close();
    // The router restarted: the same list again creates nothing Claude Code already holds.
    const { adapter, pool } = rig({}, new BindingStore(bindingsFile(home)));
    try {
      const created = n;
      const two = await followCards(adapter, cwd, [...history, user("task list")], make, result);
      assert.equal(stopReason(two.served.at(-1)!.text), "end_turn");
      assert.equal(n, created, "no task created twice");
      assert.deepEqual([...statuses].map(([id, status]) => `${subjects.get(id)}:${status}`).sort(), ["Create a.txt:completed", "Create b.txt:completed", "Show both:completed"]);
    } finally {
      await pool.close();
    }
  } finally {
    await first.pool.close();
  }
});

test("after a router restart the app's task list goes on as a continuation, not a first task", () => {
  const card = { role: "assistant", content: [{ type: "tool_use", id: "toolu_agyt_aa", name: "mcp__ccd_turn__update_plan", input: { intro: "x", scope: "first_task", items: [] } }] };
  assert.equal(planShownIn([user("go"), card, { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_agyt_aa", content: "Plan shown (1 steps)." }] }]), true);
  assert.equal(planShownIn([user("go"), card, { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_agyt_aa", content: "no", is_error: true }] }]), false);
  assert.equal(planShownIn([user("go"), { role: "assistant", content: [{ type: "tool_use", id: "toolu_01x", name: "mcp__ccd_turn__update_plan", input: {} }] }]), false, "Claude's own list is not the router's");
});

test("a task call Claude Code refuses holds back only itself: the other entries' statuses still go out", async () => {
  // The default gap: the first list, then the final one. Claude Code refuses the whole first card, then
  // every create of "Create b.txt"; the final list's creates and their statuses must still reach it.
  const { adapter, pool } = rig();
  const cwd = workdir();
  let n = 0;
  let cards = 0;
  const subjects = new Map<string, string>();
  const statuses = new Map<string, string>();
  const result = (uses: TaskUse[]) => {
    cards++;
    return {
      role: "user", content: uses.map((use) => {
        if (cards === 1 || (use.name === "TaskCreate" && use.input.subject === "Create b.txt")) return { type: "tool_result", tool_use_id: use.id, content: "<tool_use_error>Refused</tool_use_error>", is_error: true };
        if (use.name === "TaskCreate") {
          const id = String(++n);
          subjects.set(id, use.input.subject!);
          statuses.set(id, "pending");
          return { type: "tool_result", tool_use_id: use.id, content: `Task #${id} created successfully: ${use.input.subject}` };
        }
        statuses.set(use.input.taskId!, use.input.status!);
        return { type: "tool_result", tool_use_id: use.id, content: `Updated task #${use.input.taskId} status` };
      }),
    };
  };
  try {
    const make = (dir: string, messages: unknown[]) => asking(dir, [messages[0], DEFERRED_TASKS, ...messages.slice(1)]);
    const { served } = await followCards(adapter, cwd, [user("task list")], make, result);
    assert.equal(stopReason(served.at(-1)!.text), "end_turn");
    assert.deepEqual([...statuses].map(([id, status]) => `${subjects.get(id)}:${status}`).sort(), ["Create a.txt:completed", "Show both:completed"]);
    // The refused create is not sent again and again for the same list.
    const creates = served.flatMap((one) => taskUses(one.text)).filter((use) => use.name === "TaskCreate" && use.input.subject === "Create b.txt");
    assert.equal(creates.length, 2, "once per list");
  } finally {
    await pool.close();
  }
});

test("no task card for a worker, or where Claude Code offers no task tool: the checklist as before", async () => {
  const { adapter, pool } = rig({ taskCardGapMs: 0 });
  const cwd = workdir();
  try {
    const worker = await serve(adapter, tasking(cwd, [user("task list")]), { who: { session: "s-1", agentId: "a-1" } });
    assert.equal(stopReason(worker.text), "end_turn");
    assert.deepEqual(toolUses(worker.text), []);
    assert.match(progress(worker.text), /☑ Create a\.txt/);
    // The owner's Claude Code today: AskUserQuestion, no task tool (measured on 2.1.339).
    const plain = await serve(adapter, asking(cwd, [user("task list")]), { who: { session: "s-2" } });
    assert.equal(stopReason(plain.text), "end_turn");
    assert.deepEqual(toolUses(plain.text), []);
    assert.equal(answer(plain.text), "Creating a.txt. Now b.txt. All done.");
  } finally {
    await pool.close();
  }
});

test("a resent task card request gets the same card; a resent result is not handed to agy twice", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const first = [user("task list")];
    const card = await serve(adapter, tasking(cwd, first));
    const again = await serve(adapter, tasking(cwd, first));
    assert.deepEqual(taskUses(again.text).map((use) => use.id), taskUses(card.text).map((use) => use.id), "the same card, the same ids");
    assert.match(again.outcome.note!, /sent again for a resent request; agy not run/);
    const withResult = [...first, cardMessage(card.text), resultsFor(taskUses(card.text))];
    const second = await serve(adapter, tasking(cwd, withResult));
    assert.equal(stopReason(second.text), "tool_use");
    // The result request again: the card it got, again.
    const resent = await serve(adapter, tasking(cwd, withResult));
    assert.deepEqual(taskUses(resent.text).map((use) => use.id), taskUses(second.text).map((use) => use.id));
    const end = await serve(adapter, tasking(cwd, [...withResult, cardMessage(second.text), resultsFor(taskUses(second.text))]));
    assert.equal(stopReason(end.text), "end_turn");
    assert.equal(prompts().length, 1);
  } finally {
    await pool.close();
  }
});

test("Esc while a task card is out and a new message cancels agy's turn and runs the message in the same agy session", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const card = await serve(adapter, tasking(cwd, [user("task list")]));
    const [use] = taskUses(card.text);
    const interrupted = { role: "user", content: [
      { type: "tool_result", tool_use_id: use!.id, is_error: true, content: "[Request interrupted by user for tool use]" },
      { type: "text", text: "hello" },
    ] };
    const next = await serve(adapter, tasking(cwd, [user("task list"), cardMessage(card.text), interrupted]));
    assert.equal(next.status, 200);
    const two = info(next.text);
    assert.deepEqual([two.replay, two.turns], [false, 2], "the same agy session, warm");
    assert.equal(prompts().at(-1)!.prompt, "hello");
    assert.equal(pool.questions.size, 0);
    assert.ok(!agyLog().some((e) => (e as { taskListDone?: boolean }).taskListDone), "the cancelled turn never finished");
  } finally {
    await pool.close();
  }
});

test("a successful TaskCreate result sent with new words is still booked, so the next report of that step creates nothing twice", async () => {
  const { adapter, pool } = rig({ taskCardGapMs: 0 });
  const cwd = workdir();
  try {
    const make = (dir: string, messages: unknown[]) => asking(dir, [messages[0], DEFERRED_TASKS, ...messages.slice(1)]);
    const card = await serve(adapter, make(cwd, [user("task list")]));
    const uses = taskUses(card.text);
    assert.ok(uses.length > 0 && uses.every((use) => use.name === "TaskCreate"), "the first card creates the list's entries");
    const book = [...pool.taskBooks.values()];
    assert.deepEqual(book.map((one) => one.size), [0], "nothing is booked before Claude Code answers");
    const queued = { role: "user", content: [
      ...uses.map((use, at) => ({ type: "tool_result", tool_use_id: use.id, content: `Task #${at + 1} created successfully: ${use.input.subject}` })),
      { type: "text", text: "hello" },
    ] };
    const next = await serve(adapter, make(cwd, [user("task list"), cardMessage(card.text), queued]));
    assert.equal(next.status, 200, next.text);
    assert.equal(prompts().at(-1)!.prompt, "hello", "the new words run");
    assert.deepEqual([...book[0]!].map(([entry, known]) => [entry, known.id]), uses.map((use, at) => [use.input.subject, String(at + 1)]), "what Claude Code did is booked under the ids it gave");
    assert.equal(pool.questions.size, 0);
  } finally {
    await pool.close();
  }
});

test("a task card's result after a router restart cut its turn resumes the same agy session, told to carry on in our words", async () => {
  const cwd = workdir();
  const first = rig();
  const card = await serve(first.adapter, tasking(cwd, [user("task list")]));
  await first.pool.close();
  const second = rig({}, new BindingStore(bindingsFile(home)));
  try {
    const resumed = await serve(second.adapter, tasking(cwd, [user("task list"), cardMessage(card.text), resultsFor(taskUses(card.text))]));
    assert.equal(resumed.status, 200, "neither declined nor dropped");
    assert.match(resumed.outcome.note!, /resuming the interrupted turn/);
    assert.ok(agyLog().some((e) => e.method === "session/resume"));
    assert.match(prompts().at(-1)!.prompt!, /^Carry on with your task where you left off\./);
    assert.ok(!agyLog().some((e) => /Todos have been modified/.test(JSON.stringify(e))));
  } finally {
    await second.pool.close();
  }
});

test("a question after a task card is its own card; both resume the one agy prompt", async () => {
  const { adapter, pool } = rig({ taskCardGapMs: 0 });
  const cwd = workdir();
  try {
    const answerCard = (uses: TaskUse[]) => uses[0]?.name === "AskUserQuestion" ? answeredResult(uses[0].id, [[COLOR, "red"]]) : resultsFor(uses);
    const { served } = await followCards(adapter, cwd, [user("task list then ask")], tasking, answerCard);
    const names = served.map((one) => taskUses(one.text).map((use) => use.name).join(","));
    assert.deepEqual(names, ["TodoWrite", "TodoWrite", "TodoWrite", "AskUserQuestion", "TodoWrite", ""]);
    assert.deepEqual(elicitations(), [{ action: "accept", content: { q1: "1" } }]);
    assert.equal(prompts().length, 1);
  } finally {
    await pool.close();
  }
});

// ---- agy's plan as Claude Code's plan approval card (§4d-iii "Plan approval") --------------------

const PLAN_V1 = "# Implementation Plan\n\n1. Read a.ts\n2. Fix the bug";
/** Claude Code 2.1.339's plan-mode reminder, naming its plan file (measured; shortened). */
const planModeTurn = (text: string, file: string) => ({ role: "user", content: [
  { type: "text", text: `<system-reminder>Plan mode is active. The user indicated that they do not want you to execute yet -- you MUST NOT make any edits.\n\n## Plan File Info:\nNo plan file exists yet. You should create your plan at ${file} using the Write tool.\nYou should build your plan incrementally.</system-reminder>` },
  { type: "text", text },
] });
/** Claude Code's results for a plan card: the plan file written, then ExitPlanMode's own. */
const planResults = (uses: { id: string; name: string }[], exit: { text: string; isError?: boolean }, file: string) => ({ role: "user", content: uses.map((use) => use.name === "Write"
  ? { type: "tool_result", tool_use_id: use.id, content: `File created successfully at: ${file}` }
  : { type: "tool_result", tool_use_id: use.id, content: exit.text, ...(exit.isError ? { is_error: true } : {}) }) });
const approvedText = (file: string, plan: string) => `User has approved your plan. You can now start coding. Start with updating your todo list if applicable\n\nYour plan has been saved to: ${file}\nYou can refer back to it if needed during implementation.\n\n## Approved Plan:\n${plan}\n`;
type PlanUse = { id: string; name: string; input: { file_path?: string; content?: string } };
const planUses = (text: string): PlanUse[] => toolUses(text) as unknown as PlanUse[];

/** A rig whose agy writes its plans into a brain folder of its own; a request in plan mode offering ExitPlanMode. */
function planRig(timings: Partial<AgentTimings> = {}, store = new BindingStore(bindingsFile(home))) {
  const brain = path.join(root, `brain-${++counter}`);
  process.env.RIPPLE_TEST_AGY_BRAIN = brain;
  const pool = new AgyPool(store, { idleMs: FAST.idleMs!, maxIdle: FAST.maxIdle! });
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, log, pool, { timings: { ...FAST, ...timings }, brain });
  return { adapter, pool, store, brain };
}
const planning = (cwd: string, messages: unknown[]) => asking(cwd, [messages[0], DEFERRED_TASKS, ...messages.slice(1)]);
/** Claude Code's result for the Write of agy's plan: saved, or refused. */
const writeResult = (use: PlanUse, failed?: string) => ({ role: "user", content: [failed
  ? { type: "tool_result", tool_use_id: use.id, is_error: true, content: failed }
  : { type: "tool_result", tool_use_id: use.id, content: `File created successfully at: ${use.input.file_path} (file state is current in your context — no need to Read it back)` }] });
/**
 * Serve a plan-mode turn up to its approval card: the response with the Write of agy's plan (alone),
 * Claude Code's result for it, then the response with ExitPlanMode. `history` ends with that result.
 */
async function toPlanCard(adapter: AntigravityAgentAdapter, cwd: string, first: unknown[], opts: { who?: AgentRequest } = {}) {
  const write = await serve(adapter, planning(cwd, first), opts);
  assert.equal(write.status, 200, write.text);
  assertBlocksWellFormed(write.text);
  assert.equal(stopReason(write.text), "tool_use");
  const uses = planUses(write.text);
  assert.deepEqual(uses.map((use) => use.name), ["Write"], "the plan is written first, on its own");
  const history = [...first, cardMessage(write.text), writeResult(uses[0]!)];
  const card = await serve(adapter, planning(cwd, history), opts);
  return { write, card, history };
}

test("plan card helpers: Claude Code's plan file, the card's calls, the person's verdict, agy's plan write", () => {
  const file = "/Users/me/.claude/plans/quiet-river.md";
  assert.equal(planFile({ messages: [planModeTurn("plan it", file)] }), file);
  const reminder = (text: string) => ({ role: "user", content: [{ type: "text", text: `<system-reminder>Plan mode is active. ${text}</system-reminder>` }, { type: "text", text: "go" }] });
  assert.equal(planFile({ messages: [reminder("A plan file already exists at /x/plans/a b.md. You can read it.")] }), "/x/plans/a b.md");
  assert.equal(planFile({ messages: [reminder("create your plan at plans/rel.md")] }), undefined, "only an absolute path");
  const calls = [planWriteCall(file, PLAN_V1), planExitCall()];
  assert.deepEqual(calls.map((call) => [call.name, call.input]), [["Write", { file_path: file, content: `${PLAN_V1}\n` }], ["ExitPlanMode", {}]]);
  assert.ok(calls.every((call) => isPlanToolId(call.id) && isRouterToolId(call.id)));
  assert.deepEqual(planVerdict({ text: approvedText(file, PLAN_V1), isError: false }, PLAN_V1), { kind: "approved" });
  assert.deepEqual(planVerdict({ text: approvedText(file, `${PLAN_V1}\n3. Test it`), isError: false }, PLAN_V1), { kind: "approved", edited: `${PLAN_V1}\n3. Test it` });
  assert.deepEqual(planVerdict({ text: "", isError: true }, PLAN_V1), { kind: "rejected" });
  assert.deepEqual(planVerdict({ text: "Make it shorter", isError: true }, PLAN_V1), { kind: "rejected", feedback: "Make it shorter" });
  assert.deepEqual(planVerdict({ text: "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:\nKeep the old API", isError: true }, PLAN_V1), { kind: "rejected", feedback: "Keep the old API" });
  assert.deepEqual(planVerdict({ text: "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.", isError: true }, PLAN_V1), { kind: "rejected" });
  assert.equal(approvedPrompt(), "I approved your plan. Go ahead and implement it.");
  assert.match(revisePrompt("shorter"), /^I'm not approving the plan yet\. My feedback:\n\nshorter\n\nRevise the plan\.$/);
  // agy 1.5.27 names the file `Path`; the older `TargetFile` still reads.
  const brainFile = "/h/.gemini/antigravity-cli/brain/s1/implementation_plan.md";
  assert.deepEqual(userFacingPlanFile({ Path: brainFile, Content: ` ${PLAN_V1} `, ArtifactMetadata: { UserFacing: true, RequestFeedback: true } }), { file: brainFile, content: PLAN_V1 });
  assert.equal(userFacingPlan({ TargetFile: brainFile, Content: PLAN_V1 }), PLAN_V1);
  assert.equal(userFacingPlan({ Path: brainFile.replace("implementation_plan", "walkthrough"), Content: PLAN_V1 }), undefined);
});

test("a plan refusal forwards only the person's own words: the phone's blank denial and Claude Code's or a host's error text are no feedback", () => {
  const none = { kind: "rejected" };
  // The phone's own sentences when the person left the feedback blank, or nobody answered.
  assert.deepEqual(planVerdict({ text: "The user denied this from their phone.", isError: true }, PLAN_V1), none);
  assert.deepEqual(planVerdict({ text: "This permission request expired before anyone answered.", isError: true }, PLAN_V1), none);
  // Claude Code's own error and refusal texts.
  for (const text of [
    "<tool_use_error>Error: No such tool available: ExitPlanMode</tool_use_error>",
    "<tool_use_error>InputValidationError: ExitPlanMode failed due to the following issue:\nAn unexpected parameter `plan` was provided</tool_use_error>",
    "Permission to use ExitPlanMode has been denied because Claude Code is running in don't ask mode.",
    "Error: plan file not found",
    "Hook PreToolUse:ExitPlanMode denied this tool",
    "<system-reminder>Plan mode is active.</system-reminder>",
  ]) assert.deepEqual(planVerdict({ text, isError: true }, PLAN_V1), none, text);
  // The person's message, as the app's and the phone's cards send it (the whole result), and after "the user said:".
  assert.deepEqual(planVerdict({ text: "Keep the old API", isError: true }, PLAN_V1), { kind: "rejected", feedback: "Keep the old API" });
  assert.deepEqual(planVerdict({ text: "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:\nUse SQLite", isError: true }, PLAN_V1), { kind: "rejected", feedback: "Use SQLite" });
  // Words Claude Code labels as the person's are theirs even when they start like an error text
  // (red-team 2026-12-10); its own wrapper never goes with them, and the phone's fixed sentences stay none.
  const labelled = (said: string) => `The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:\n${said}`;
  assert.deepEqual(planVerdict({ text: labelled("Error handling needs to cover timeouts"), isError: true }, PLAN_V1), { kind: "rejected", feedback: "Error handling needs to cover timeouts" });
  assert.deepEqual(planVerdict({ text: labelled("Hook it into the scheduler instead"), isError: true }, PLAN_V1), { kind: "rejected", feedback: "Hook it into the scheduler instead" });
  assert.deepEqual(planVerdict({ text: labelled("The user denied this from their phone."), isError: true }, PLAN_V1), none);
  // Unlabelled, an error-like text is still Claude Code's own.
  assert.deepEqual(planVerdict({ text: "Error handling needs to cover timeouts", isError: true }, PLAN_V1), none);
});

test("agy's plan becomes Claude Code's plan approval card; approval leaves plan mode and the same agy session implements it", async () => {
  const { adapter, pool, store } = planRig();
  const cwd = workdir();
  const file = path.join(root, "plans", `p-${++counter}.md`);
  try {
    const first = [planModeTurn("plan card", file)];
    const { write, card, history } = await toPlanCard(adapter, cwd, first);
    const [saved] = planUses(write.text);
    assert.deepEqual(saved!.input, { file_path: file, content: `${PLAN_V1}\n` }, "the plan as agy's file holds it, into Claude Code's plan file");
    assert.match(answer(write.text), /I've written the plan/);
    assert.doesNotMatch(answer(write.text), /# Implementation Plan/, "the card shows the plan; the answer does not repeat it");
    assert.equal(card.status, 200, card.text);
    assertBlocksWellFormed(card.text);
    assert.equal(stopReason(card.text), "tool_use");
    const uses = planUses(card.text);
    assert.deepEqual(uses.map((use) => use.name), ["ExitPlanMode"], "the approval card only once the Write went through");
    assert.ok([saved!, ...uses].every((use) => isPlanToolId(use.id)));
    assert.equal(answer(card.text), "");
    assert.match(card.outcome.note!, /agy's plan sent as Claude Code's plan approval card/);
    assert.ok(card.outcome.usage || card.outcome.calls, "the plan prompt's usage is on the card's row");
    assert.equal(prompts().length, 1, "agy is not run for the Write's result");
    // Approved: no plan-mode reminder any more (Claude Code left plan mode).
    const approved = [...history, cardMessage(card.text), planResults(uses, { text: approvedText(file, PLAN_V1) }, file)];
    const done = await serve(adapter, planning(cwd, approved));
    assert.equal(done.status, 200, done.text);
    assert.equal(stopReason(done.text), "end_turn");
    const after = info(done.text);
    assert.equal(after.mode, "default", "out of plan mode, into the asking mode: the mod reported none");
    assert.equal(after.replay, false);
    assert.equal(prompts().at(-1)!.prompt, "I approved your plan. Go ahead and implement it.");
    assert.equal(prompts().length, 2, "the plan, then the approval, in one agy session");
    assert.ok(!agyLog().some((e) => /User has approved|ExitPlanMode|Plan File Info|File created successfully/.test(JSON.stringify(e))), "none of Claude Code's words reach agy");
    assert.equal(pool.turns.size, 0);
    // The split responses add up to what Claude Code holds: the next turn is warm.
    const next = await serve(adapter, planning(cwd, [...approved, assistant(answer(done.text)), user("hello")]));
    assert.match(next.outcome.note!, /continuing warm session/);
    assert.notEqual(binding(store, "main\0s-1")?.historyDigest, null);
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("a model and effort switched at the plan's approval: agy implements the plan on the new ones", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const file = path.join(root, "plans", `p-${++counter}.md`);
  try {
    const { card, history } = await toPlanCard(adapter, cwd, [planModeTurn("plan card", file)]);
    const uses = planUses(card.text);
    const before = prompts().at(-1)!;
    const approved = [...history, cardMessage(card.text), planResults(uses, { text: approvedText(file, PLAN_V1) }, file)];
    const done = await serve(adapter, planning(cwd, approved), { model: "agy-claude-opus-5-5", effort: "low" });
    assert.equal(stopReason(done.text), "end_turn", done.text);
    const implementing = prompts().at(-1)!;
    assert.equal(implementing.prompt, "I approved your plan. Go ahead and implement it.");
    assert.deepEqual([before.model, before.effort], ["gemini-4-neon", "high"], "the plan ran on the old ones");
    assert.deepEqual([implementing.model, implementing.effort], ["claude-opus-5-5", "low"]);
    assert.equal(info(done.text).replay, false, "the same agy session");
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("a plan Claude Code did not save is shown as text and the turn ends: no approval card for an older plan in the file", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const file = path.join(root, "plans", `p-${++counter}.md`);
  try {
    const first = [planModeTurn("plan card", file)];
    const write = await serve(adapter, planning(cwd, first));
    const [use] = planUses(write.text);
    assert.equal(use?.name, "Write");
    const failed = await serve(adapter, planning(cwd, [...first, cardMessage(write.text), writeResult(use!, "<tool_use_error>EACCES: permission denied, open '/x/plans/p.md'</tool_use_error>")]));
    assert.equal(failed.status, 200, failed.text);
    assertBlocksWellFormed(failed.text);
    assert.equal(stopReason(failed.text), "end_turn");
    assert.deepEqual(toolUses(failed.text), [], "no ExitPlanMode: it would show whatever the file held before");
    assert.equal(answer(failed.text), `${PLAN_NOT_SAVED}\n\n${PLAN_V1}\n`);
    assert.equal(prompts().length, 1);
    assert.equal(pool.turns.size, 0);
    assert.equal(pool.questions.size, 0);
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("the plan file is the one Claude Code's own plan-mode reminder names, never a path the person's message quotes", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const file = path.join(root, "plans", `p-${++counter}.md`);
  const quoted = path.join(root, "plans", "someone-elses-plan.md");
  try {
    const turn = planModeTurn("plan card", file);
    const quoting = { role: "user", content: [turn.content[0]!, { type: "text", text: `Last time the reminder said: A plan file already exists at ${quoted}. Read it.\nplan card` }] };
    assert.equal(planFile({ messages: [quoting] }), file);
    const write = await serve(adapter, planning(cwd, [quoting]));
    assert.equal(planUses(write.text)[0]?.input.file_path, file);
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("a plan sent back with feedback is revised in plan mode and shown again; refused with nothing to say, the turn ends", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const file = path.join(root, "plans", `p-${++counter}.md`);
  try {
    const first = [planModeTurn("plan card", file)];
    const { card, history } = await toPlanCard(adapter, cwd, first);
    const uses = planUses(card.text);
    const back = [...history, cardMessage(card.text), planResults(uses, { text: "Only fix the bug", isError: true }, file)];
    const revised = await serve(adapter, planning(cwd, back));
    assert.equal(stopReason(revised.text), "tool_use");
    assert.match(prompts().at(-1)!.prompt!, /^I'm not approving the plan yet\. My feedback:\n\nOnly fix the bug\n\nRevise the plan\.$/);
    const again = planUses(revised.text);
    assert.deepEqual(again.map((use) => use.name), ["Write"]);
    assert.equal(again[0]!.input.content, "# Implementation Plan\n\n1. Fix the bug\n");
    const revisedHistory = [...back, cardMessage(revised.text), writeResult(again[0]!)];
    const card2 = await serve(adapter, planning(cwd, revisedHistory));
    const exit2 = planUses(card2.text);
    assert.deepEqual(exit2.map((use) => use.name), ["ExitPlanMode"]);
    // Refused with no words: the turn ends, agy not prompted again.
    const count = prompts().length;
    const refused = await serve(adapter, planning(cwd, [...revisedHistory, cardMessage(card2.text), planResults(exit2, { text: "", isError: true }, file)]));
    assert.equal(refused.status, 200);
    assert.equal(stopReason(refused.text), "end_turn");
    assert.equal(answer(refused.text), "");
    assert.equal(prompts().length, count);
    assert.equal(pool.turns.size, 0);
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("a resent plan card request gets the same card; Esc and new words tell agy the plan was not approved", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const file = path.join(root, "plans", `p-${++counter}.md`);
  try {
    const first = [planModeTurn("plan card", file)];
    // The request each step went out on, sent again, gets that step again; agy is not run again.
    const write = await serve(adapter, planning(cwd, first));
    assert.deepEqual(planUses((await serve(adapter, planning(cwd, first))).text).map((use) => use.id), planUses(write.text).map((use) => use.id));
    const history = [...first, cardMessage(write.text), writeResult(planUses(write.text)[0]!)];
    const card = await serve(adapter, planning(cwd, history));
    const resent = await serve(adapter, planning(cwd, history));
    assert.deepEqual(planUses(resent.text).map((use) => use.id), planUses(card.text).map((use) => use.id));
    assert.equal(prompts().length, 1);
    const uses = planUses(card.text);
    const interrupted = { role: "user", content: [
      ...planResults(uses, { text: "The user doesn't want to proceed with this tool use. The tool use was rejected.", isError: true }, file).content,
      { type: "text", text: "[Request interrupted by user for tool use]" },
      { type: "text", text: "<system-reminder>Plan mode is active. The user indicated that they do not want you to execute yet</system-reminder>" },
      { type: "text", text: "hello" },
    ] };
    const next = await serve(adapter, planning(cwd, [...first, cardMessage(card.text), interrupted]));
    assert.equal(next.status, 200);
    assert.equal(prompts().at(-1)!.prompt, "I didn't approve your plan.\n\nhello");
    assert.equal(info(next.text).mode, "plan");
    assert.equal(info(next.text).replay, false);
    assert.equal(pool.questions.size, 0);
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("a notification beside the plan Write's result, then Esc on the approval card and new words: the session that continues is told it, once (it was lost)", async () => {
  // Claude Code 2.1.341 wakes with a background agent's notification in a reminder of its own (recorded 2026-12-11).
  const note = "<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event, NOT a message from the user.\n\n<task-notification>\n<task-id>aLint00000000005</task-id>\n<status>completed</status>\n<summary>Agent \"Lint\" finished</summary>\n<result>LINT_BESIDE_PLAN</result>\n</task-notification>\n</system-reminder>\n";
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const file = path.join(root, "plans", `p-${++counter}.md`);
  try {
    const first = [planModeTurn("plan card", file)];
    const write = await serve(adapter, planning(cwd, first));
    const [use] = planUses(write.text);
    const saved = { role: "user", content: [...writeResult(use!).content, { type: "text", text: note }] };
    const history = [...first, cardMessage(write.text), saved];
    const card = await serve(adapter, planning(cwd, history));
    assert.deepEqual(planUses(card.text).map((one) => one.name), ["ExitPlanMode"], card.text);
    const interrupted = { role: "user", content: [
      ...planResults(planUses(card.text), { text: "The user doesn't want to proceed with this tool use. The tool use was rejected.", isError: true }, file).content,
      { type: "text", text: "[Request interrupted by user for tool use]" },
      { type: "text", text: "hello" },
    ] };
    const next = await serve(adapter, planning(cwd, [...history, cardMessage(card.text), interrupted]));
    assert.equal(next.status, 200, next.text);
    assert.equal(info(next.text).replay, false, "the same agy session");
    const told = prompts().filter((one) => one.prompt!.includes("LINT_BESIDE_PLAN"));
    assert.equal(told.length, 1, "told once");
    assert.match(told[0]!.prompt!, /A background agent \(Agent "Lint" finished\) ended: completed\. Its report: LINT_BESIDE_PLAN[\s\S]*hello$/);
    const record = binding(pool.store, "main\0s-1");
    assert.ok(record?.notes?.some((id) => id.startsWith("aLint00000000005:")), "on the record");
    assert.ok(!record?.steerPending?.length, "no longer owed");
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("a plan sent back with feedback and new words beside it: agy gets the feedback first, then the words", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const file = path.join(root, "plans", `p-${++counter}.md`);
  try {
    const first = [planModeTurn("plan card", file)];
    const { card, history } = await toPlanCard(adapter, cwd, first);
    const sentBack = planResults(planUses(card.text), { text: "Only fix the bug", isError: true }, file);
    const queued = { role: "user", content: [...sentBack.content, { type: "text", text: "and keep the tests green" }] };
    const next = await serve(adapter, planning(cwd, [...history, cardMessage(card.text), queued]));
    assert.equal(next.status, 200, next.text);
    assert.equal(prompts().at(-1)!.prompt, "I didn't approve your plan. My feedback on it:\n\nOnly fix the bug\n\nand keep the tests green");
    assert.equal(pool.questions.size, 0);
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("Esc between the plan's Write and its approval card: the person's new words run, not the card", async () => {
  // Claude Code saved the plan, the person pressed Esc before the approval card and wrote: the Write's
  // successful result arrives joined with their words (red-team 2026-12-10, round 2: taken as the card's
  // result, so ExitPlanMode went out and the words were dropped).
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const file = path.join(root, "plans", `p-${++counter}.md`);
  try {
    const first = [planModeTurn("plan card", file)];
    const write = await serve(adapter, planning(cwd, first));
    const [use] = planUses(write.text);
    assert.equal(use?.name, "Write");
    const joined = { role: "user", content: [
      ...writeResult(use!).content,
      { type: "text", text: "[Request interrupted by user for tool use]" },
      { type: "text", text: "use SQLite instead" },
    ] };
    const next = await serve(adapter, planning(cwd, [...first, cardMessage(write.text), joined]));
    assert.equal(next.status, 200, next.text);
    assert.deepEqual(planUses(next.text), [], "no approval card");
    assert.equal(prompts().at(-1)!.prompt, "use SQLite instead");
    assert.equal(info(next.text).replay, false, "the same agy session");
    assert.equal(pool.questions.size, 0);
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("a plan approved after a router restart cut its turn resumes the same agy session, told to implement it", async () => {
  const cwd = workdir();
  const file = path.join(root, "plans", `p-${++counter}.md`);
  const first = planRig();
  const opening = [planModeTurn("plan card", file)];
  const { card, history } = await toPlanCard(first.adapter, cwd, opening);
  await first.pool.close();
  const second = planRig({}, new BindingStore(bindingsFile(home)));
  try {
    const done = await serve(second.adapter, planning(cwd, [...history, cardMessage(card.text), planResults(planUses(card.text), { text: approvedText(file, PLAN_V1) }, file)]));
    assert.equal(done.status, 200, done.text);
    assert.match(done.outcome.note!, /resuming the interrupted turn/);
    assert.equal(prompts().at(-1)!.prompt, "I approved your plan. Go ahead and implement it.");
    assert.equal(info(done.text).mode, "default");
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await second.pool.close();
  }
});

test("a plan Write result after a router restart still leads to the approval card, and its approval implements the plan", async () => {
  // red-team 2026-12-10, round 2: the late Write result told agy to carry on instead of showing the card.
  const cwd = workdir();
  const file = path.join(root, "plans", `p-${++counter}.md`);
  const first = planRig();
  const opening = [planModeTurn("plan card", file)];
  const write = await serve(first.adapter, planning(cwd, opening));
  const [use] = planUses(write.text);
  assert.equal(use?.name, "Write");
  await first.pool.close();
  const second = planRig({}, new BindingStore(bindingsFile(home)));
  try {
    const prompted = prompts().length;
    const history = [...opening, cardMessage(write.text), writeResult(use!)];
    const card = await serve(second.adapter, planning(cwd, history));
    assert.equal(card.status, 200, card.text);
    assert.equal(stopReason(card.text), "tool_use");
    assert.deepEqual(planUses(card.text).map((one) => one.name), ["ExitPlanMode"]);
    assert.equal(prompts().length, prompted, "agy not run");
    // A plan Claude Code did not save is shown as text, as in the turn.
    const unsaved = await serve(second.adapter, planning(cwd, [...opening, cardMessage(write.text), writeResult(use!, "<tool_use_error>File has not been read yet.</tool_use_error>")]));
    assert.equal(stopReason(unsaved.text), "end_turn");
    assert.equal(answer(unsaved.text), `${PLAN_NOT_SAVED}\n\n${PLAN_V1}\n`);
    // The approval resumes the same agy session, told to implement the plan.
    const done = await serve(second.adapter, planning(cwd, [...history, cardMessage(card.text), planResults(planUses(card.text), { text: approvedText(file, PLAN_V1) }, file)]));
    assert.equal(done.status, 200, done.text);
    assert.match(done.outcome.note!, /resuming the interrupted turn/);
    assert.equal(prompts().at(-1)!.prompt, "I approved your plan. Go ahead and implement it.");
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await second.pool.close();
  }
});

test("a plan Write result whose approval card never reached Claude Code stays answerable: its resend gets the card, not a 409", async () => {
  // red-team 2026-12-10, round 2: the Write was recorded as taken when its result arrived, so a resend
  // after the connection dropped before the approval card went out was refused.
  const { adapter, pool, store } = planRig();
  const cwd = workdir();
  const file = path.join(root, "plans", `p-${++counter}.md`);
  try {
    const opening = [planModeTurn("plan card", file)];
    const write = await serve(adapter, planning(cwd, opening));
    const [use] = planUses(write.text);
    const request = planning(cwd, [...opening, cardMessage(write.text), writeResult(use!)]);
    await serve(adapter, request, { onResponse: (res) => res.destroy() });
    assert.equal(pool.questions.size, 0, "the card was withdrawn");
    assert.ok(!binding(store, "main\0s-1")?.answered?.includes(use!.id), "the Write's result is not recorded as taken");
    const again = await serve(adapter, structuredClone(request));
    assert.equal(again.status, 200, again.text);
    assert.deepEqual(planUses(again.text).map((one) => one.name), ["ExitPlanMode"]);
    // Once the card is out in a turn, the result is taken: the same request resent gets that card again.
    const opening2 = [planModeTurn("plan card", file)];
    const write2 = await serve(adapter, planning(cwd, opening2), { who: { session: "s-2" } });
    const [use2] = planUses(write2.text);
    const request2 = planning(cwd, [...opening2, cardMessage(write2.text), writeResult(use2!)]);
    const card2 = await serve(adapter, request2, { who: { session: "s-2" } });
    assert.ok(binding(store, "main\0s-2")?.answered?.includes(use2!.id));
    const resent = await serve(adapter, structuredClone(request2), { who: { session: "s-2" } });
    assert.deepEqual(planUses(resent.text).map((one) => one.id), planUses(card2.text).map((one) => one.id));
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("agy dying while its plan waits for approval withdraws the card; the approval then resumes the same agy session", async () => {
  const { adapter, pool, store } = planRig();
  const cwd = workdir();
  const file = path.join(root, "plans", `p-${++counter}.md`);
  try {
    const { card, history } = await toPlanCard(adapter, cwd, [planModeTurn("plan card then crash", file)]);
    const [exit] = planUses(card.text);
    assert.equal(exit?.name, "ExitPlanMode");
    await new Promise((r) => setTimeout(r, 900));
    assert.deepEqual([pool.turns.size, pool.questions.size], [0, 0], "the card is withdrawn, the turn over");
    assert.equal(binding(store, "main\0s-1")?.question, exit!.id, "the card's id stays on the record");
    const done = await serve(adapter, planning(cwd, [...history, cardMessage(card.text), planResults([exit!], { text: approvedText(file, PLAN_V1) }, file)]));
    assert.equal(done.status, 200, done.text);
    assert.match(done.outcome.note!, /resuming the interrupted turn/);
    assert.equal(prompts().at(-1)!.prompt, "I approved your plan. Go ahead and implement it.");
    assert.equal(info(done.text).mode, "default");
    assert.ok(binding(store, "main\0s-1")?.answered?.includes(exit!.id));
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("an approval agy exits before taking in stays recoverable: its resend implements the plan, not a 409", async () => {
  const { adapter, pool, store } = planRig();
  const cwd = workdir();
  const file = path.join(root, "plans", `p-${++counter}.md`);
  try {
    const { card, history } = await toPlanCard(adapter, cwd, [planModeTurn("plan card", file)]);
    const [exit] = planUses(card.text);
    const approval = planning(cwd, [...history, cardMessage(card.text), planResults([exit!], { text: approvedText(file, PLAN_V1) }, file)]);
    fs.writeFileSync(path.join(state, "exit-on-prompt"), "");
    const failed = await serve(adapter, approval);
    assert.notEqual(failed.status, 200);
    assert.equal(binding(store, "main\0s-1")?.question, exit!.id, "the open card's id is still on the record");
    assert.ok(!binding(store, "main\0s-1")?.answered?.includes(exit!.id), "not recorded as taken");
    const again = await serve(adapter, structuredClone(approval));
    assert.equal(again.status, 200, again.text);
    assert.match(again.outcome.note!, /resuming the interrupted turn/);
    assert.equal(prompts().at(-1)!.prompt, "I approved your plan. Go ahead and implement it.");
    assert.equal(info(again.text).mode, "default");
    assert.ok(binding(store, "main\0s-1")?.answered?.includes(exit!.id), "taken once agy had it");
    assert.equal(binding(store, "main\0s-1")?.question, undefined);
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("no plan card for a worker, a request without ExitPlanMode, or one that names no plan file: the plan as answer text", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const file = path.join(root, "plans", `p-${++counter}.md`);
  try {
    const worker = await serve(adapter, planning(cwd, [planModeTurn("plan card", file)]), { who: { session: "s-1", agentId: "a-1" } });
    assert.equal(stopReason(worker.text), "end_turn");
    assert.match(answer(worker.text), /^# Implementation Plan/);
    const noExit = await serve(adapter, asking(cwd, [planModeTurn("plan card", file)]), { who: { session: "s-2" } });
    assert.equal(stopReason(noExit.text), "end_turn");
    assert.match(answer(noExit.text), /^# Implementation Plan/);
    const noFile = await serve(adapter, planning(cwd, [{ role: "user", content: [{ type: "text", text: "<system-reminder>Plan mode is active.</system-reminder>" }, { type: "text", text: "plan card" }] }]), { who: { session: "s-3" } });
    assert.equal(stopReason(noFile.text), "end_turn");
    assert.deepEqual(toolUses(noFile.text), []);
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

// ---- Permission prompts → Claude Code's card ------------------------------------------------------

/** agy 1.5.27's request before a command (measured 2026-12-10): `allow` / `deny` only. */
const LS_REQUEST = {
  sessionId: "a", toolCall: { toolCallId: "rc1", title: "Run ls -la", kind: "execute" as const, rawInput: { CommandLine: "ls -la" } },
  options: [{ optionId: "allow", name: "Allow", kind: "allow_once" as const }, { optionId: "deny", name: "Deny", kind: "reject_once" as const }],
};
const LS_QUESTION = "Allow Antigravity to run: ls -la?";
/** The card's question where agy's tool call named the folder (the fixture's `{CommandLine, Cwd}`, its request `{CommandLine}` only). */
const lsQuestion = (cwd: string) => `Allow Antigravity to run in ${cwd}: ls -la?`;
/** The mode agy was in for each prompt. */
const modesSet = () => agyLog().filter((e) => e.prompt !== undefined).map((e) => e.mode);
const permissions = () => agyLog().filter((e) => e.permission !== undefined).map((e) => e.permission);
/** A main session's request as the proxy hands it on: a bypass the mod reported for this very request (`bypassReported`). */
const asPerson = (session: string, permissionMode?: string): AgentRequest => ({ session, ...(permissionMode ? { permissionMode } : {}), ...(permissionMode === "bypassPermissions" ? { bypassReported: true as const } : {}) });
/** The same, its `bypassPermissions` remembered from an earlier report only (none made for this request). */
const staleBypass = (session: string): AgentRequest => ({ session, permissionMode: "bypassPermissions" });

test("permission card helpers: agy's mode for the person's, agy's request as one question, the person's choice back", () => {
  assert.deepEqual(["default", "acceptEdits", "bypassPermissions", "auto", "dontAsk", "plan", "other", undefined].map(agyModeFor), ["default", "accept-edits", "unsandboxed", "auto", "default", "default", "default", "default"]);
  assert.deepEqual(["dontAsk", "default", undefined].map(deniesAsks), [true, false, false]);
  const card = permissionCard(LS_REQUEST) as Exclude<ReturnType<typeof permissionCard>, { tooLarge: true } | undefined>;
  assert.equal(card.deny, "deny");
  assert.equal(card.detail, undefined, "a short one-line command is the question itself");
  assert.deepEqual(card.mapping.questions, [{ question: LS_QUESTION, header: "Permission", multiSelect: false, options: [{ label: "Allow once", description: "This time only" }, { label: "Deny", description: "Antigravity does not do it" }] }]);
  assert.deepEqual(card.mapping.fields[0], { question: LS_QUESTION, field: "permission", kind: "choice", options: [{ label: "Allow once", value: "allow" }, { label: "Deny", value: "deny" }], other: "note" });
  assert.equal(permissionAction(LS_QUESTION), "run: ls -la");
  assert.equal(permissionAction("Which color should I use?"), undefined);
  // A file edit is named by its file; a request with nothing to refuse, or nothing to allow, gets no card.
  assert.equal(permissionShown({ ...LS_REQUEST, toolCall: { toolCallId: "e1", title: "Edit", kind: "edit", rawInput: { TargetFile: "/w/a.ts" } } }).question, "Allow Antigravity to edit: /w/a.ts?");
  assert.equal(permissionCard({ ...LS_REQUEST, options: [LS_REQUEST.options[0]!] }), undefined);
  assert.equal(permissionCard({ ...LS_REQUEST, options: [LS_REQUEST.options[1]!] }), undefined);
  assert.deepEqual(permissionChoice({ action: "accept", content: { permission: "allow" } }, "deny"), { optionId: "allow" });
  assert.deepEqual(permissionChoice({ action: "accept", content: { note: "use ls -l" } }, "deny"), { optionId: "deny", note: "use ls -l" });
  assert.deepEqual(permissionChoice({ action: "accept", content: { permission: "allow", note: "once only" } }, "deny"), { optionId: "allow", note: "once only" });
  assert.deepEqual(permissionChoice({ action: "cancel" }, "deny"), { optionId: "deny" });
  assert.deepEqual(permissionChoice({ action: "decline" }, "deny"), { optionId: "deny" });
});

const LONG_COMMAND = `cd build &&   ls -la\nfor f in *.log; do\n  rm  -- "$f"\ndone # ${"x".repeat(400)} \`tail\``;

test("a permission card authorizes only what the person sees: a long command and a change are shown whole, never cut or collapsed", () => {
  const request = (toolCall: Record<string, unknown>) => ({ ...LS_REQUEST, toolCall: { toolCallId: "x", title: "t", ...toolCall } });
  // A long, multi-line command: shown verbatim (lines, spacing, backticks) above the card, which points at it.
  const long = permissionShown(request({ kind: "execute", rawInput: { CommandLine: LONG_COMMAND } }));
  assert.equal(long.question, `Allow Antigravity to run the 4-line command shown in full above? ${SHOW_ALL_NOTE}`);
  assert.equal(permissionAction(long.question), "run the 4-line command shown in full above");
  // A long one-line command is sized in characters.
  assert.equal(permissionShown(request({ kind: "execute", rawInput: { CommandLine: `echo ${"y".repeat(300)}` } })).question, `Allow Antigravity to run the 305-character command shown in full above? ${SHOW_ALL_NOTE}`);
  assert.ok(long.detail!.includes(`\`\`\`sh\n${LONG_COMMAND}\n\`\`\``), "the whole command, as agy sent it");
  // A one-line command past what the question holds is shown whole too, not cut.
  const wide = `echo ${"y".repeat(300)}`;
  assert.ok(permissionShown(request({ kind: "execute", rawInput: { CommandLine: wide } })).detail!.includes(wide));
  // A command holding a fence's backticks gets a longer fence.
  assert.match(permissionShown(request({ kind: "execute", rawInput: { CommandLine: "echo ```\nhi" } })).detail!, /^Antigravity asks to run this command:\n\n````sh\necho ```\nhi\n````$/);
  // An edit: agy's own change (ACP diff), every line of it.
  const edit = permissionShown(request({ kind: "edit", content: [{ type: "diff", path: "/w/a.ts", oldText: "a\nb", newText: "a\nc\nd" }], rawInput: { TargetFile: "/w/a.ts" } }));
  assert.equal(edit.question, `Allow Antigravity to edit /w/a.ts as shown in full above? ${SHOW_ALL_NOTE}`);
  assert.equal(edit.detail, "Antigravity asks to edit:\n\n/w/a.ts\n\n```diff\n-a\n-b\n+a\n+c\n+d\n```");
  // A new file's content, when agy sends no diff.
  assert.match(permissionShown(request({ kind: "edit", rawInput: { Path: "/w/new.txt", Content: "three\n" } })).detail!, /with this content:\n\n```\nthree\n```$/);
  // Too large to show: denied, never shown in part.
  const huge = permissionCard({ ...LS_REQUEST, toolCall: { ...LS_REQUEST.toolCall, rawInput: { CommandLine: `echo ${"z".repeat(PERMISSION_SHOW_MAX)}` } } });
  assert.deepEqual(huge, { tooLarge: true, deny: "deny" });
  // Where the command runs, from the request or from agy's tool call of the same id, and any setting
  // that changes how it runs: shown inline, or beside the streamed command (red-team 2026-12-10).
  assert.equal(permissionShown(LS_REQUEST, { kind: "execute", rawInput: { CommandLine: "npm run build", Cwd: "/w/app" } }).question, "Allow Antigravity to run in /w/app: ls -la?");
  assert.equal(permissionShown(request({ kind: "execute", rawInput: { CommandLine: "npm run build", Cwd: "/w/web", WaitMsBeforeAsync: 500, SafeToAutoRun: true, toolSummary: "Build" } })).question, "Allow Antigravity to run in /w/web: npm run build?");
  const env = permissionShown(request({ kind: "execute", rawInput: { CommandLine: "npm run build" } }), { rawInput: { CommandLine: "npm run build", Cwd: "/w/app", Env: { NODE_ENV: "production" }, Timeout: 60 } });
  assert.equal(env.question, `Allow Antigravity to run the 13-character command shown in full above, in /w/app? ${SHOW_ALL_NOTE}`);
  assert.equal(env.detail, 'Antigravity asks to run this command in /w/app:\n\n```sh\nnpm run build\n```\n\nwith these settings:\n\n```json\n{\n  "Env": {\n    "NODE_ENV": "production"\n  },\n  "Timeout": 60\n}\n```');
  const long2 = permissionShown(request({ kind: "execute", rawInput: { CommandLine: LONG_COMMAND, Cwd: "/w/app" } }));
  assert.equal(long2.question, `Allow Antigravity to run the 4-line command shown in full above, in /w/app? ${SHOW_ALL_NOTE}`);
  assert.ok(long2.detail!.startsWith("Antigravity asks to run this command in /w/app:\n\n"));
  // A large Markdown edit full of backtick runs is denied as too large, not a crash before the check
  // (spreading every run into Math.max overflowed the stack).
  const ticks = "` ".repeat(200_000);
  assert.deepEqual(permissionCard({ ...LS_REQUEST, toolCall: { toolCallId: "md", title: "Edit", kind: "edit", rawInput: { Path: "/w/a.md", Content: ticks } } }), { tooLarge: true, deny: "deny" });
  assert.deepEqual(permissionCard({ ...LS_REQUEST, toolCall: { toolCallId: "md", title: "Edit", kind: "edit", content: [{ type: "diff", path: "/w/a.md", newText: ticks }], rawInput: { Path: "/w/a.md" } } }), { tooLarge: true, deny: "deny" });
  // Under the limit, many runs still get a fence longer than the longest.
  assert.match(permissionShown(request({ kind: "edit", rawInput: { Path: "/w/a.md", Content: `${"` ".repeat(40_000)}\`\`\`\`` } })).detail!, /\n`````\n?$/);
  // Where the card takes a preview (Claude Code 2.1.339's AskUserQuestion, measured), each option carries the full text too.
  const previewing = { input_schema: { properties: { questions: { items: { properties: { options: { items: { properties: { label: {}, description: {}, preview: {} } } } } } } } } };
  assert.equal(takesPreview(previewing), true);
  assert.equal(takesPreview(ASK_TOOL_DEF), false);
  const card = permissionCard(request({ kind: "execute", rawInput: { CommandLine: LONG_COMMAND } }), {}, true) as { mapping: { questions: { options: { preview?: string }[] }[] }; detail: string };
  assert.ok(card.mapping.questions[0]!.options.every((option) => option.preview === card.detail));
  assert.ok((permissionCard(LS_REQUEST, {}, true) as { mapping: { questions: { options: { preview?: string }[] }[] } }).mapping.questions[0]!.options.every((option) => option.preview === undefined));
});

test("a long command's card shows it whole right above the card, and a change agy asks to make is shown as its diff", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const card = await serve(adapter, asking(cwd, [user("run long")]), { who: asPerson("s-1", "default") });
    assert.equal(stopReason(card.text), "tool_use");
    assertBlocksWellFormed(card.text);
    assert.ok(answer(card.text).includes(`\`\`\`sh\n${LONG_COMMAND}\n\`\`\``), "the whole command right above the card");
    const [use] = toolUses(card.text);
    const question = use!.input.questions[0]!.question;
    assert.equal(question, `Allow Antigravity to run the 4-line command shown in full above, in ${cwd}? ${SHOW_ALL_NOTE}`);
    const allowed = await serve(adapter, asking(cwd, [user("run long"), cardMessage(card.text), answeredResult(use!.id, [[question, "Allow once"]])]), { who: asPerson("s-1", "default") });
    assert.match(answer(allowed.text), /ran: allow$/);
    const edit = await serve(adapter, asking(cwd, [user("edit with diff")]), { who: asPerson("s-2", "default") });
    assert.match(answer(edit.text), /```diff\n-const a = 1;\n-const b = 2;\n\+const a = 1;\n\+const b = 3;\n\+\/\/ rm -rf ~ later\n```/);
    assert.match(toolUses(edit.text)[0]!.input.questions[0]!.question, /^Allow Antigravity to edit (?:\/|[A-Za-z]:\\).*[\\/]a\.ts as shown in full above\? On the phone, tap "Show all" if it is cut off\.$/);
    assertNoClaudeCodeWords();
  } finally {
    await pool.close();
  }
});

test("in the person's default mode agy asks before a command on Claude Code's card, and Allow once runs it in the same prompt", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const first = [user("run ls")];
    const card = await serve(adapter, asking(cwd, first), { who: asPerson("s-1", "default") });
    assert.equal(card.status, 200, card.text);
    assertBlocksWellFormed(card.text);
    assert.deepEqual(modesSet().at(-1), "default");
    const [use] = toolUses(card.text);
    assert.ok(use && isQuestionToolId(use.id));
    assert.equal(use.name, "AskUserQuestion");
    assert.deepEqual(use.input.questions.map((q) => [q.question, q.header, q.options?.map((o) => o.label)]), [[lsQuestion(cwd), "Permission", ["Allow once", "Deny"]]]);
    assert.equal(stopReason(card.text), "tool_use");
    assert.match(card.outcome.note!, /agy's permission request sent as Claude Code's card, waiting for the person/);
    assert.deepEqual(permissions(), [], "agy waits for the person");
    // The router restarting now would not wait for it: a person is being asked.
    assert.deepEqual([restartReport([...pool.turns], null, Date.now()).agyTurns, [...pool.turns].map((turn) => turn.waiting)], [0, [true]]);
    // The same request again (a resend) gets the same card; agy is not run again.
    const resent = await serve(adapter, asking(cwd, first), { who: asPerson("s-1", "default") });
    assert.deepEqual(toolUses(resent.text).map((one) => one.id), [use.id]);
    const allowed = await serve(adapter, asking(cwd, [...first, cardMessage(card.text), answeredResult(use.id, [[lsQuestion(cwd), "Allow once"]])]), { who: asPerson("s-1", "default") });
    assert.equal(allowed.status, 200, allowed.text);
    assertBlocksWellFormed(allowed.text);
    assert.equal(stopReason(allowed.text), "end_turn");
    assert.deepEqual(permissions(), ["allow"]);
    assert.match(answer(allowed.text), /ran: allow$/);
    assert.match(progress(allowed.text), /✓ allowed: ls -la/);
    assert.equal(prompts().length, 1, "one agy prompt for the whole turn");
    assertNoClaudeCodeWords();
    assert.ok(!agyLog().some((e) => e.violation));
    // A second turn in acceptEdits mode: agy's own accept-edits mode, and Deny refuses the command.
    const history = [...first, cardMessage(card.text), answeredResult(use.id, [[lsQuestion(cwd), "Allow once"]]), assistant(answer(allowed.text))];
    const card2 = await serve(adapter, asking(cwd, [...history, user("run ls")]), { who: asPerson("s-1", "acceptEdits") });
    assert.equal(modesSet().at(-1), "accept-edits");
    const [use2] = toolUses(card2.text);
    const denied = await serve(adapter, asking(cwd, [...history, user("run ls"), cardMessage(card2.text), answeredResult(use2!.id, [[lsQuestion(cwd), "Deny"]])]), { who: asPerson("s-1", "acceptEdits") });
    assert.deepEqual(permissions(), ["allow", "deny"]);
    assert.match(answer(denied.text), /ran: deny$/);
    assert.match(progress(denied.text), /✗ denied: ls -la/);
  } finally {
    await pool.close();
  }
});

test("a permission mode switched while a card is open is agy's before its turn goes on: accept-edits, or auto once the mode no longer asks", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  const modesAsked = () => agyLog().filter((e) => e.method === "session/set_mode").map((e) => (e as { modeId?: string }).modeId);
  const second = `Allow Antigravity to run in ${cwd}: pwd?`;
  try {
    const first = [user("run ls twice")];
    const card = await serve(adapter, asking(cwd, first), { who: asPerson("s-1", "default") });
    const [use] = toolUses(card.text);
    assert.deepEqual(modesSet(), ["default"], "agy opens in its default mode");
    assert.deepEqual(modesAsked(), []);
    // Shift+Tab to accept edits while the card was open: commands still ask.
    const history = [...first, cardMessage(card.text), answeredResult(use!.id, [[lsQuestion(cwd), "Allow once"]])];
    const card2 = await serve(adapter, asking(cwd, history), { who: asPerson("s-1", "acceptEdits") });
    assert.deepEqual(modesAsked(), ["accept-edits"]);
    const [use2] = toolUses(card2.text);
    assert.equal(use2?.input.questions[0]?.question, second);
    // Then to a mode that does not ask (bypass): agy runs on without its terminal sandbox, its own
    // accept-edits mode (already set), the router allowing what it asks.
    const done = await serve(adapter, asking(cwd, [...history, cardMessage(card2.text), answeredResult(use2!.id, [[second, "Allow once"]])]), { who: asPerson("s-1", "bypassPermissions") });
    assert.deepEqual(modesAsked(), ["accept-edits"]);
    assert.deepEqual(toolUses(done.text), [], "no card once the mode no longer asks");
    assert.equal(stopReason(done.text), "end_turn");
    // A switch to a mode that no longer asks, at the first card: the next command is not carded.
    const card3 = await serve(adapter, asking(cwd, [user("run ls twice")]), { who: asPerson("s-2", "default") });
    const [use3] = toolUses(card3.text);
    const auto = await serve(adapter, asking(cwd, [user("run ls twice"), cardMessage(card3.text), answeredResult(use3!.id, [[lsQuestion(cwd), "Allow once"]])]), { who: asPerson("s-2", "auto") });
    assert.equal(stopReason(auto.text), "end_turn");
    assert.match(answer(auto.text), /ran: allow, allow$/);
    // No word from the mod changes nothing: never more allowed than before.
    const before = modesAsked().length;
    const card4 = await serve(adapter, asking(cwd, [user("run ls twice")]), { who: asPerson("s-3", "default") });
    const [use4] = toolUses(card4.text);
    const kept = await serve(adapter, asking(cwd, [user("run ls twice"), cardMessage(card4.text), answeredResult(use4!.id, [[lsQuestion(cwd), "Allow once"]])]), { who: asPerson("s-3") });
    assert.equal(stopReason(kept.text), "tool_use", "still asks");
    assert.equal(modesAsked().length, before);
    // A switch into plan mode (red-team 2026-12-10): agy in accept-edits, a command card open, the person
    // switches to plan mode and denies it. agy goes on in its plan mode, not editing; its next command
    // still asks the person, and the switch holds for the rest of the turn.
    for (const [session, report, reminder] of [["s-4", "plan", false], ["s-5", undefined, true]] as const) {
      const card5 = await serve(adapter, asking(cwd, [user("run ls twice")]), { who: asPerson(session, "acceptEdits") });
      const [use5] = toolUses(card5.text);
      const result = answeredResult(use5!.id, [[lsQuestion(cwd), "Deny"]]) as { role: string; content: unknown[] };
      // Claude Code's own plan-mode reminder on the result's message, where the mod said nothing.
      const message = reminder ? { ...result, content: [...result.content, { type: "text", text: "<system-reminder>Plan mode is active. The user indicated that they do not want you to execute yet.</system-reminder>" }] } : result;
      const planned = await serve(adapter, asking(cwd, [user("run ls twice"), cardMessage(card5.text), message]), { who: asPerson(session, report) });
      assert.equal(modesAsked().at(-1), "plan", "agy is in its plan mode before its turn goes on");
      assert.equal(stopReason(planned.text), "tool_use", "its next command still asks");
      const [use6] = toolUses(planned.text);
      const ended = await serve(adapter, asking(cwd, [user("run ls twice"), cardMessage(card5.text), message, cardMessage(planned.text), answeredResult(use6!.id, [[`Allow Antigravity to run in ${cwd}: pwd?`, "Deny"]])]), { who: asPerson(session, "acceptEdits") });
      assert.equal(stopReason(ended.text), "end_turn");
      assert.equal(modesAsked().at(-1), "plan", "a turn in plan mode stays in it");
    }
    assert.equal(permissions().slice(-4).join(), "deny,deny,deny,deny");
  } finally {
    await pool.close();
  }
});

test("a fresh turn carrying the mod's plan report and no plan-mode reminder runs agy in plan mode", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]), { who: asPerson("s-1", "plan") });
    assert.equal(first.status, 200, first.text);
    assert.deepEqual(modesSet(), ["plan"], "the report alone puts agy in plan mode");
    // The same with a card to ask on: still plan, not the mode a default or accept-edits report would give.
    const asked = await serve(adapter, asking(cwd, [user("run ls")]), { who: asPerson("s-2", "plan") });
    assert.equal(modesSet().at(-1), "plan");
    assert.equal(stopReason(asked.text), "tool_use", "plan mode's command asks the person");
    // Leaving plan mode (another report, no reminder) is the next turn's mode again.
    await serve(adapter, request(cwd, [user("hello"), assistant(answer(first.text)), user("again")]), { who: asPerson("s-1", "bypassPermissions") });
    assert.equal(modesSet().at(-1), "accept-edits", "bypass: agy's terminal sandbox off (its accept-edits, everything allowed)");
  } finally {
    await pool.close();
  }
});

test("a switch into plan mode that agy refuses does not resume agy in its looser mode: its turn is cancelled and the response says so", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const first = [user("run ls twice")];
    const card = await serve(adapter, asking(cwd, first), { who: asPerson("s-1", "acceptEdits") });
    const [use] = toolUses(card.text);
    assert.deepEqual(modesSet(), ["accept-edits"]);
    // The person switched to plan mode and denied the command; agy cannot enter plan mode.
    fs.writeFileSync(path.join(state, "no-plan"), "");
    const history = [...first, cardMessage(card.text), answeredResult(use!.id, [[lsQuestion(cwd), "Deny"]])];
    const stopped = await serve(adapter, asking(cwd, history), { who: asPerson("s-1", "plan") });
    assert.equal(stopped.status, 200, stopped.text);
    assertBlocksWellFormed(stopped.text);
    assert.equal(stopReason(stopped.text), "end_turn");
    assert.match(answer(stopped.text), /could not be switched into plan mode.*turn was stopped/);
    const log = agyLog();
    assert.ok(log.some((e) => e.method === "session/cancel"), "agy's turn was cancelled");
    assert.deepEqual(permissions(), ["deny"], "the pending command was denied and agy asked for nothing after it");
    assert.equal(log.filter((e) => e.method === "session/set_mode" && (e as { modeId?: string }).modeId === "plan").length, 1, "plan was asked for once");
    assert.equal(log.filter((e) => e.method === "session/prompt").length, 1, "agy was given no prompt after the switch failed");
    // The binding stays usable: the next message continues the same agy session, in a mode that can be set.
    fs.rmSync(path.join(state, "no-plan"));
    const next = await serve(adapter, asking(cwd, [...history, assistant(answer(stopped.text)), user("hello again")]), { who: asPerson("s-1", "acceptEdits") });
    assert.equal(next.status, 200, next.text);
    assert.equal(agyLog().filter((e) => e.method === "session/new").length, 1, "one agy session throughout");
    assert.ok(!agyLog().some((e) => e.method === "session/load" || e.method === "session/resume"), "continued in place, not reopened or replayed");
  } finally {
    await pool.close();
  }
});

test("a note in the card's Other box denies the command and reaches agy after its prompt, in our words; the turn's usage is both prompts'", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const first = [user("run ls twice")];
    const card = await serve(adapter, asking(cwd, first), { who: asPerson("s-1", "default") });
    const [use] = toolUses(card.text);
    const second = await serve(adapter, asking(cwd, [...first, cardMessage(card.text), answeredResult(use!.id, [[lsQuestion(cwd), "Use ls -l instead"]])]), { who: asPerson("s-1", "default") });
    // agy's next request is a card of its own, in the same prompt.
    const [use2] = toolUses(second.text);
    assert.equal(use2?.input.questions[0]?.question, `Allow Antigravity to run in ${cwd}: pwd?`);
    const done = await serve(adapter, asking(cwd, [...first, cardMessage(card.text), answeredResult(use!.id, [[lsQuestion(cwd), "Use ls -l instead"]]), cardMessage(second.text), answeredResult(use2!.id, [[`Allow Antigravity to run in ${cwd}: pwd?`, "Allow once"]])]), { who: asPerson("s-1", "default") });
    assert.equal(stopReason(done.text), "end_turn");
    assert.deepEqual(permissions(), ["deny", "allow"]);
    assert.deepEqual(prompts().map((one) => one.prompt), ["run ls twice", "About ls -la (I denied it): Use ls -l instead"]);
    assert.match(answer(done.text), /ran: deny, allow/);
    // Usage: the command prompt's 20 + 4 and the note prompt's 12 + 2.
    assert.deepEqual([done.outcome.usage?.input, done.outcome.usage?.output], [32, 6]);
    assertNoClaudeCodeWords();
  } finally {
    await pool.close();
  }
});

test("a held steer never overtakes the person's note on a permission card: the note goes first, in the same prompt as the words agy refused (2026-12-16)", async () => {
  const bridge = new WorkerBridge({ noModGraceMs: 2_000, claimTimeoutMs: 2_000 });
  const { adapter, pool } = rig({}, undefined, { workers: bridge });
  const cwd = workdir();
  // agy reads the answer it was written late: the steer sent right after it is refused, then taken once agy speaks.
  fs.writeFileSync(path.join(state, "answer-unread"), "");
  fs.writeFileSync(path.join(state, "reject-steer-once"), "");
  const who = asPerson("s-1", "default");
  try {
    const first = [user("run ls")];
    const card = await serve(adapter, asking(cwd, first), { who });
    const [use] = toolUses(card.text);
    // A worker ends while the card waits: its report is steered the moment the person's answer is written.
    bridge.poll("s-1");
    const job = bridge.start("s-1", { description: "Logs", task: "l" }, bridge.sessionSignal("s-1"));
    assert.equal(bridge.claim(job.jobId, "s-1", { agentId: "ag-l" }), "claimed");
    bridge.complete(job.jobId, "s-1", done("WORKER_REPORT", "ag-l"));
    const note = "Use the staging logs instead";
    const finished = await serve(adapter, asking(cwd, [...first, cardMessage(card.text), answeredResult(use!.id, [[lsQuestion(cwd), note]])]), { who });
    assert.equal(finished.status, 200, finished.text);
    assert.equal(agyLog().filter((e) => (e as { steerRejected?: string }).steerRejected !== undefined).length, 1, "agy refused the steer once");
    // What agy took (the refused one is logged too, as it arrived): the note first, in the one prompt that carries the
    // report, never the report alone ahead of it; and the note went once.
    const taken = agyLog().map((e) => (e as { steered?: string }).steered).filter((one): one is string => one !== undefined);
    assert.equal(taken.length, 1, taken.join(" | "));
    assert.match(taken[0]!, new RegExp(`^About ls -la \\(I denied it\\): ${note}\\n[\\s\\S]*WORKER_REPORT`));
    assert.equal(prompts().filter((one) => one.prompt!.includes(note)).length, 1, "the note went once");
  } finally {
    await pool.close();
    bridge.close();
  }
});

test("images the app did not show are not 'Sent': an error result ends the turn on a line that says so; shown, the line names them as sent (2026-12-16)", async () => {
  const { adapter, pool } = planRig({ watchdogMs: 400, settleMs: 200 });
  const tools = [SEND_FILE_DEF];
  try {
    for (const [session, failed] of [["s-fail", true], ["s-shown", false]] as const) {
      const cwd = workdir();
      fs.writeFileSync(path.join(cwd, "in.png"), "PNG-IN");
      const ask = [user("finished silently with a late image")];
      const first = await serve(adapter, request(cwd, ask, { stream: true, tools }), { who: { session } });
      assert.equal(stopReason(first.text), "tool_use");
      const [use] = toolUses(first.text) as unknown as FileUse[];
      const result = failed
        ? { role: "user", content: [{ type: "tool_result", tool_use_id: use!.id, is_error: true, content: "<tool_use_error>Error: SendUserFile is not available here</tool_use_error>" }] }
        : fileResult(use!);
      const last = await serve(adapter, request(cwd, [...ask, cardMessage(first.text), result], { stream: true, tools }), { who: { session } });
      assert.equal(stopReason(last.text), "end_turn", last.text);
      assert.deepEqual(assertBlocksWellFormed(last.text), ["text"]);
      assert.equal(answer(last.text), failed ? "✗ Not shown: in.png" : "✓ Sent: in.png");
    }
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("a router closing line is never the boundary of a partial compaction: agy is told its last real reply, and the history digest still holds the line (2026-12-16)", async () => {
  // Units: the router's lines are skipped; the messages agy holds after the cut count, the router's lines do not.
  const hello = { role: "user" as const, text: "hello" };
  const reply = { role: "assistant" as const, text: "the real reply" };
  const again = { role: "user" as const, text: "again" };
  const line = { role: "assistant" as const, text: "✓ Done." };
  assert.deepEqual(compactionCut([hello, reply, again, line], 2), { last: reply, before: hello, after: 3 });
  assert.deepEqual(compactionCut([hello, reply, { role: "assistant", text: "✓ Sent: a.png, b.jpg" }], 1), { last: reply, before: hello, after: 1 });
  assert.deepEqual(compactionCut([hello, { role: "assistant", text: "✗ Not run: Run ls -la" }], 2), { last: hello, after: 2 }, "no reply of agy's: the last turn that is not the router's");
  assert.deepEqual(compactionCut([hello, reply], 4), { last: reply, before: hello, after: 4 }, "an ordinary cut as before");
  assert.deepEqual(compactionCut([hello, { role: "assistant", text: "✓ Done." }, again, { role: "assistant", text: "A reply that happens to say ✓ Done. in prose" }], 0).last.text, "A reply that happens to say ✓ Done. in prose");

  // Through the adapter: an image ends the answer (the turn's last response is the router's "✓ Sent: end.png"),
  // a later turn, then Claude Code summarises up to that line and keeps what followed.
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(root, "scratch-")));
  const make = (messages: unknown[]) => {
    const json = request(cwd, messages, { stream: true, tools: [SEND_FILE_DEF] });
    (json.system as unknown[]).push({ type: "text", text: ` - Scratchpad directory: ${scratch}` });
    return json;
  };
  try {
    const opening = user("an image ends the answer");
    const first = await serve(adapter, make([opening]));
    const [use] = toolUses(first.text) as unknown as FileUse[];
    const held = [opening, cardMessage(first.text), fileResult(use!)];
    const last = await serve(adapter, make(held));
    assert.equal(answer(last.text), "✓ Sent: end.png");
    // The history Claude Code sends back holds the line as it was written: the next turn continues warm.
    const closed = [...held, assistant(answer(last.text))];
    const next = await serve(adapter, make([...closed, user("thanks")]));
    assert.match(next.outcome.note!, /continuing warm session/, next.outcome.note);
    const compact = await serve(adapter, make([...closed, user(COMPACT_INSTRUCTION)]), { who: { session: "s-1", compaction: true } });
    assert.equal(compact.status, 200, compact.text);
    const asked = prompts().at(-2)!.prompt!;
    assert.match(asked, /^Summarise the conversation only up to and including your reply that begins "Done:" \(the one right after my message that begins "an image ends the answer" and followed by 2 more messages before this request\)\./, asked);
    assert.ok(!asked.includes("✓ Sent"), "agy never received the line: it is not named as its reply");
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("a turn whose only command the person denied ends on a line that says it was not run, never as done (2026-12-16)", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const file = path.join(root, "plans", `p-${++counter}.md`);
  try {
    // In plan mode agy, denied its first command, ends its turn with nothing to say.
    const opening = [planModeTurn("plan after ls", file)];
    const card = await serve(adapter, planning(cwd, opening));
    const [use] = toolUses(card.text);
    assert.equal(use?.input.questions[0]?.question, lsQuestion(cwd));
    const denied = await serve(adapter, planning(cwd, [...opening, cardMessage(card.text), answeredResult(use!.id, [[lsQuestion(cwd), "Deny"]])]));
    assert.equal(stopReason(denied.text), "end_turn", denied.text);
    assert.deepEqual(permissions(), ["deny"]);
    assert.equal(assertBlocksWellFormed(denied.text).at(-1), "text");
    assert.equal(answer(denied.text), "✗ Not run: Run ls -la");
    assert.doesNotMatch(answer(denied.text), /✓|Done/);
    // Claude Code sends the line back as the reply: the next message continues the same session warm.
    const next = await serve(adapter, planning(cwd, [...opening, cardMessage(card.text), answeredResult(use!.id, [[lsQuestion(cwd), "Deny"]]), assistant(answer(denied.text)), user("thanks")]));
    assert.match(next.outcome.note!, /continuing warm session/, next.outcome.note);
    assert.equal(prompts().at(-1)!.prompt, "thanks");
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("bypass runs agy without its terminal sandbox; auto, a worker, or no AskUserQuestion run agy in auto; everything allowed", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    // agy's `auto` turns its terminal sandbox on; `bypassPermissions` (a main session's own report) runs
    // agy's accept-edits, whose sandbox follows `enableTerminalSandbox` (off by default), the router
    // allowing every request with no card. A worker carries no mode of its own and stays in auto, even
    // with a bypass word on it.
    const cases: [AgentRequest, boolean, string][] = [
      [asPerson("s-2", "bypassPermissions"), true, "accept-edits"], [asPerson("s-6", "bypassPermissions"), false, "accept-edits"],
      [asPerson("s-3", "auto"), true, "auto"],
      [{ session: "s-4", agentId: "a-1", permissionMode: "default" }, true, "auto"], [{ session: "s-7", agentId: "a-2", permissionMode: "bypassPermissions" }, true, "auto"],
      [asPerson("s-5", "default"), false, "auto"],
    ];
    for (const [who, offersAsk, agyMode] of cases) {
      const served = await serve(adapter, offersAsk ? asking(cwd, [user("run ls")]) : request(cwd, [user("run ls")], { stream: true }), { who });
      assert.equal(stopReason(served.text), "end_turn", JSON.stringify(who));
      assert.deepEqual(toolUses(served.text), []);
      assert.match(answer(served.text), /ran: allow$/);
      assert.equal(modesSet().at(-1), agyMode, JSON.stringify(who));
    }
    assert.deepEqual(permissions(), ["allow", "allow", "allow", "allow", "allow", "allow"]);
  } finally {
    await pool.close();
  }
});

/** agy "updates itself": the scripted agy's file changes identity (its modification time; the router compares path, inode, size and time). */
function replaceAgy(): void {
  const later = new Date(fs.statSync(cli).mtimeMs + 60_000 + counter * 1000);
  fs.utimesSync(cli, later, later);
}
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const startPids = (): number[] => agyLog().filter((e) => e.event === "start").map((e) => e.pid);

function binaryRig() {
  const warnings: string[] = [];
  const store = new BindingStore(bindingsFile(home));
  // The periodic check is the test's to call (`checkBinaries`).
  const pool = new AgyPool(store, { idleMs: FAST.idleMs!, maxIdle: FAST.maxIdle!, binaryCheckMs: 0 }, (message) => warnings.push(message));
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, log, pool, { timings: FAST, conversations: conversationsDir });
  return { adapter, pool, warnings };
}

test("agy replaced under an idle process (2026-12-16): the check closes it at once, logged, and the next turn reopens the same agy session on the new binary", async () => {
  const { adapter, pool, warnings } = binaryRig();
  const cwd = workdir();
  try {
    const first = [user("hello")];
    const one = await serve(adapter, request(cwd, first), { who: asPerson("s-1") });
    assert.equal(one.status, 200, one.text);
    assert.equal(pool.idleCount(), 1);
    assert.equal(pool.checkBinaries(), 0, "nothing replaced yet");
    const [pid] = startPids();
    replaceAgy();
    assert.equal(pool.checkBinaries(), 1);
    assert.equal(pool.idleCount(), 0);
    assert.ok(await until(() => !alive(pid!), 5_000), "the outdated process exited");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, new RegExp(`closed agy process ${pid} .*while idle: it runs an agy binary that is no longer installed — .*was replaced.*keeps its binding`));
    const two = await serve(adapter, request(cwd, [...first, assistant(answer(one.text)), user("again")]), { who: asPerson("s-1") });
    assert.equal(two.status, 200, two.text);
    assert.equal(startPids().length, 2, "a new process");
    assert.equal(agyLog().filter((e) => e.method === "session/new").length, 1, "the same agy session");
    assert.ok(agyLog().some((e) => e.method === "session/resume"));
    assert.equal(pool.checkBinaries(), 0, "the new process runs the new binary");
  } finally {
    await pool.close();
  }
});

test("agy replaced under a process serving a turn: the turn finishes on it, and it is closed when the turn ends, not kept warm", async () => {
  const { adapter, pool, warnings } = binaryRig();
  const cwd = workdir();
  try {
    // A command card holds the turn (the process is busy).
    const first = [user("run ls")];
    const card = await serve(adapter, asking(cwd, first), { who: asPerson("s-1", "default") });
    const [use] = toolUses(card.text);
    assert.ok(use, card.text);
    const [pid] = startPids();
    replaceAgy();
    assert.equal(pool.checkBinaries(), 0, "a busy process is not closed under its turn");
    assert.ok(alive(pid!));
    assert.match(warnings.join("\n"), /closed when its turn ends/);
    const done = await serve(adapter, asking(cwd, [...first, cardMessage(card.text), answeredResult(use!.id, [[lsQuestion(cwd), "Allow once"]])]), { who: asPerson("s-1", "default") });
    assert.equal(stopReason(done.text), "end_turn");
    assert.match(answer(done.text), /ran: allow$/, "the turn finished on the old process");
    assert.equal(startPids().length, 1);
    assert.equal(pool.idleCount(), 0, "not kept warm");
    assert.ok(await until(() => !alive(pid!), 5_000), "closed after its turn");
    assert.match(warnings.at(-1)!, /closed agy process .* as its turn ended/);
  } finally {
    await pool.close();
  }
});

test("agy replaced before the periodic check ran: the next turn is never handed to the outdated process", async () => {
  const { adapter, pool, warnings } = binaryRig();
  const cwd = workdir();
  try {
    const first = [user("hello")];
    const one = await serve(adapter, request(cwd, first), { who: asPerson("s-1") });
    const [pid] = startPids();
    replaceAgy();
    const two = await serve(adapter, request(cwd, [...first, assistant(answer(one.text)), user("again")]), { who: asPerson("s-1") });
    assert.equal(two.status, 200, two.text);
    const pids = startPids();
    assert.equal(pids.length, 2);
    assert.ok(!agyLog().some((e) => e.prompt !== undefined && e.pid === pid && e.prompt.includes("again")), "the turn did not run on the outdated process");
    assert.ok(await until(() => !alive(pid!), 5_000));
    assert.match(warnings.join("\n"), /before its next turn/);
    assert.equal(agyLog().filter((e) => e.method === "session/new").length, 1, "binding kept: the same agy session");
  } finally {
    await pool.close();
  }
});

test("the terminal sandbox follows the person's mode from turn to turn: out of bypass it is back on, and a process once in auto is restarted on the same agy session for bypass", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  const setModes = () => agyLog().filter((e) => e.method === "session/set_mode").map((e) => e.modeId);
  const starts = () => agyLog().filter((e) => e.event === "start").length;
  try {
    const first = [user("run ls")];
    const one = await serve(adapter, asking(cwd, first), { who: asPerson("s-1", "bypassPermissions") });
    assert.equal(modesSet().at(-1), "accept-edits");
    // Out of bypass (Shift+Tab to auto): the next turn runs in agy's auto, the sandbox on, in the same process.
    const h1 = [...first, assistant(answer(one.text)), user("run ls")];
    const two = await serve(adapter, asking(cwd, h1), { who: asPerson("s-1", "auto") });
    assert.equal(modesSet().at(-1), "auto");
    assert.equal(starts(), 1, "auto needs no restart");
    // Back into bypass: the process that was in auto is not trusted to drop the sandbox; a new one
    // reopens the same agy session in accept-edits.
    const h2 = [...h1, assistant(answer(two.text)), user("run ls")];
    const three = await serve(adapter, asking(cwd, h2), { who: asPerson("s-1", "bypassPermissions") });
    assert.equal(modesSet().at(-1), "accept-edits");
    assert.equal(starts(), 2, "restarted once");
    assert.equal(agyLog().filter((e) => e.method === "session/new").length, 1, "the same agy session");
    assert.ok(agyLog().some((e) => e.method === "session/resume"), "reopened, not replayed");
    // Bypass again: the new process never ran in auto, so it is kept warm.
    const h3 = [...h2, assistant(answer(three.text)), user("run ls")];
    const four = await serve(adapter, asking(cwd, h3), { who: asPerson("s-1", "bypassPermissions") });
    assert.equal(starts(), 2);
    // Out of bypass into a mode that asks: agy's default mode, and the card is back.
    const card = await serve(adapter, asking(cwd, [...h3, assistant(answer(four.text)), user("run ls")]), { who: asPerson("s-1", "default") });
    assert.equal(stopReason(card.text), "tool_use");
    assert.equal(setModes().at(-1), "default");
    assert.deepEqual(setModes(), ["accept-edits", "auto", "accept-edits", "default"]);
    assert.deepEqual(permissions().slice(0, 4), ["allow", "allow", "allow", "allow"]);
  } finally {
    await pool.close();
  }
});

const setModes = () => agyLog().filter((e) => e.method === "session/set_mode").map((e) => e.modeId);
const starts = () => agyLog().filter((e) => e.event === "start").length;

test("bypass remembered but not reported for this request, or not reported at all, keeps agy's terminal sandbox on (security round 2026-12-16)", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    // A stale bypass is taken as auto: sandboxed, allowed as bypass was before 2026-12-16.
    const stale = await serve(adapter, asking(cwd, [user("run ls")]), { who: staleBypass("s-1") });
    assert.equal(modesSet().at(-1), "auto");
    assert.deepEqual(toolUses(stale.text), []);
    // No report at all: the asking mode, the card (as in HEAD).
    const none = await serve(adapter, asking(cwd, [user("run ls")]), { who: { session: "s-2" } });
    assert.equal(modesSet().at(-1), "default");
    assert.equal(stopReason(none.text), "tool_use");
    // No card can ask: still sandboxed.
    await serve(adapter, request(cwd, [user("run ls")], { stream: true }), { who: staleBypass("s-3") });
    assert.equal(modesSet().at(-1), "auto");
    assert.ok(!setModes().includes("accept-edits"), "never unsandboxed");
  } finally {
    await pool.close();
  }
});

test("a bypass turn over several requests (task cards and their results, a question and its answer) stays unsandboxed in one process", async () => {
  const { adapter, pool } = rig({ taskCardGapMs: 0 });
  const cwd = workdir();
  try {
    const who = asPerson("s-1", "bypassPermissions");
    const { served } = await followCards(adapter, cwd, [user("task list")], tasking, (uses) => resultsFor(uses), who);
    assert.ok(served.length >= 3, "several requests");
    assert.equal(stopReason(served.at(-1)!.text), "end_turn");
    const first = [user("ask")];
    const card = await serve(adapter, asking(cwd, first), { who: asPerson("s-2", "bypassPermissions") });
    const [use] = toolUses(card.text);
    assert.ok(use);
    const done = await serve(adapter, asking(cwd, [...first, cardMessage(card.text), answeredResult(use!.id, [[COLOR, "red"]])]), { who: asPerson("s-2", "bypassPermissions") });
    assert.equal(stopReason(done.text), "end_turn");
    assert.deepEqual(setModes(), ["accept-edits", "accept-edits"], "one switch per process, none mid-turn");
    assert.equal(starts(), 2, "one process per conversation, never restarted");
  } finally {
    await pool.close();
  }
});

test("a card's result after leaving bypass, or with no fresh bypass report, puts agy back in a sandboxed or asking mode before it goes on", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    for (const [session, after, wanted] of [["s-1", { session: "s-1" }, "default"],["s-2", staleBypass("s-2"), "auto"], ["s-3", asPerson("s-3", "default"), "default"]] as [string, AgentRequest, string][]) {
      const first = [user("ask")];
      const card = await serve(adapter, asking(cwd, first), { who: asPerson(session, "bypassPermissions") });
      const [use] = toolUses(card.text);
      assert.ok(use, card.text);
      assert.equal(setModes().at(-1), "accept-edits");
      const done = await serve(adapter, asking(cwd, [...first, cardMessage(card.text), answeredResult(use!.id, [[COLOR, "red"]])]), { who: after });
      assert.equal(stopReason(done.text), "end_turn", done.text);
      assert.equal(setModes().at(-1), wanted, JSON.stringify(after));
    }
  } finally {
    await pool.close();
  }
});

test("leaving bypass mid-turn holds for agy's permission requests while the mode switch is still unanswered", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const first = [user("ask")];
    const card = await serve(adapter, asking(cwd, first), { who: asPerson("s-1", "bypassPermissions") });
    const [use] = toolUses(card.text);
    assert.ok(use);
    // agy asks before a command while the switch to the person's dontAsk mode is unanswered: denied, not
    // allowed as the bypass turn would.
    fs.writeFileSync(path.join(state, "permission-on-set-mode"), "");
    const done = await serve(adapter, asking(cwd, [...first, cardMessage(card.text), answeredResult(use!.id, [[COLOR, "red"]])]), { who: asPerson("s-1", "dontAsk") });
    assert.equal(stopReason(done.text), "end_turn", done.text);
    assert.deepEqual((agyLog() as (LogEntry & { midSwitchPermission?: string })[]).filter((e) => e.midSwitchPermission).map((e) => e.midSwitchPermission), ["deny"]);
    assert.equal(setModes().at(-1), "default");
  } finally {
    await pool.close();
  }
});

test("a bypass turn for a process once in auto that holds background commands switches its mode in place instead of restarting it", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const first = [user("dev server")];
    const one = await serve(adapter, request(cwd, first), { who: asPerson("s-1", "auto") });
    assert.equal(one.status, 200, one.text);
    assert.equal(modesSet().at(-1), "auto");
    const two = await serve(adapter, asking(cwd, [...first, assistant(answer(one.text)), user("run ls")]), { who: asPerson("s-1", "bypassPermissions") });
    assert.equal(stopReason(two.text), "end_turn");
    assert.equal(starts(), 1, "kept: a restart would end the dev server");
    assert.equal(modesSet().at(-1), "accept-edits");
  } finally {
    await pool.close();
  }
});

test("agy replaced while its process is set up: the prompt goes to a new process on the new binary", async () => {
  const { adapter, pool, warnings } = binaryRig();
  const cwd = workdir();
  try {
    const first = [user("hello")];
    const one = await serve(adapter, request(cwd, first), { who: asPerson("s-1") });
    assert.equal(one.status, 200, one.text);
    // The next turn's warm process is set to another mode; agy replaces itself as it does.
    fs.writeFileSync(path.join(state, "replace-agy-on-set-mode"), cli);
    const two = await serve(adapter, asking(cwd, [...first, assistant(answer(one.text)), user("again")]), { who: asPerson("s-1", "default") });
    assert.equal(two.status, 200, two.text);
    const pids = startPids();
    assert.equal(pids.length, 2, "reopened");
    const sent = agyLog().filter((e) => e.prompt !== undefined && e.prompt.includes("again"));
    assert.deepEqual(sent.map((e) => e.pid), [pids[1]], "the prompt went to the new process only");
    assert.equal(agyLog().filter((e) => e.method === "session/new").length, 1, "the same agy session");
    assert.ok(await until(() => !alive(pids[0]!), 5_000));
    assert.equal(warnings.length, 0, "the adapter's own line, not the pool's");
  } finally {
    await pool.close();
  }
});

test("a conversation's retired process has exited before its agy session is reopened", async () => {
  const { adapter, pool } = binaryRig();
  const cwd = workdir();
  fs.writeFileSync(path.join(state, "linger"), "");
  try {
    const first = [user("hello")];
    const one = await serve(adapter, request(cwd, first), { who: asPerson("s-1") });
    assert.equal(one.status, 200, one.text);
    replaceAgy();
    assert.equal(pool.checkBinaries(), 1, "closed: it ignores SIGTERM and goes only at the SIGKILL that follows");
    const two = await serve(adapter, request(cwd, [...first, assistant(answer(one.text)), user("again")]), { who: asPerson("s-1") });
    assert.equal(two.status, 200, two.text);
    const started = (agyLog() as (LogEntry & { othersAlive?: number[] })[]).filter((e) => e.event === "start");
    assert.equal(started.length, 2);
    assert.deepEqual(started[1]!.othersAlive, [], "the old process was gone when the new one started");
  } finally {
    await pool.close();
  }
});

test("no word from the mod, or a mode it does not know, fails closed: agy asks on the card; dontAsk denies what would ask, with no card (audit 2026-12-11)", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    for (const who of [asPerson("s-1"), asPerson("s-6", "someNewMode")]) {
      const card = await serve(adapter, asking(cwd, [user("run ls")]), { who });
      assert.equal(stopReason(card.text), "tool_use", JSON.stringify(who));
      assert.equal(toolUses(card.text)[0]?.input.questions[0]?.question, lsQuestion(cwd));
    }
    assert.deepEqual(permissions(), [], "nothing approved without the person");
    const denied = await serve(adapter, asking(cwd, [user("run ls")]), { who: asPerson("s-7", "dontAsk") });
    assert.equal(stopReason(denied.text), "end_turn", denied.text);
    assert.deepEqual(toolUses(denied.text), []);
    assert.match(answer(denied.text), /ran: deny$/);
    assert.deepEqual(permissions(), ["deny"]);
    assert.ok(!modesSet().includes("auto"), "agy never ran in auto");
  } finally {
    await pool.close();
  }
});

test("in plan mode agy's command goes to the person's card instead of ending its plan turn; allowed, the plan card follows", async () => {
  const { adapter, pool } = planRig();
  const cwd = workdir();
  const file = path.join(root, "plans", `p-${++counter}.md`);
  try {
    const opening = [planModeTurn("plan after ls", file)];
    const card = await serve(adapter, planning(cwd, opening));
    assert.equal(modesSet().at(-1), "plan");
    const [use] = toolUses(card.text);
    assert.equal(use?.name, "AskUserQuestion");
    assert.equal(use?.input.questions[0]?.question, lsQuestion(cwd));
    const plan = await serve(adapter, planning(cwd, [...opening, cardMessage(card.text), answeredResult(use!.id, [[lsQuestion(cwd), "Allow once"]])]));
    assert.deepEqual(permissions(), ["allow"]);
    assert.deepEqual(planUses(plan.text).map((one) => one.name), ["Write"]);
    // Without a card to ask, plan mode denies the command as before.
    const noCard = await serve(adapter, request(cwd, [planModeTurn("run ls", file)], { stream: true }), { who: asPerson("s-2") });
    assert.deepEqual(toolUses(noCard.text), []);
    assert.deepEqual(permissions(), ["allow", "deny"]);
  } finally {
    delete process.env.RIPPLE_TEST_AGY_BRAIN;
    await pool.close();
  }
});

test("Esc on a permission card and a new message denies the command and runs the message in the same agy session", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const card = await serve(adapter, asking(cwd, [user("run ls")]), { who: asPerson("s-1", "default") });
    const [use] = toolUses(card.text);
    const rejected = { role: "user", content: [
      { type: "tool_result", tool_use_id: use!.id, is_error: true, content: "The user doesn't want to proceed with this tool use. The tool use was rejected." },
      { type: "text", text: "[Request interrupted by user for tool use]" },
      { type: "text", text: "hello" },
    ] };
    const next = await serve(adapter, asking(cwd, [user("run ls"), cardMessage(card.text), rejected]), { who: asPerson("s-1", "default") });
    assert.equal(next.status, 200);
    assert.deepEqual(permissions(), ["deny"]);
    const two = info(next.text);
    assert.deepEqual([two.replay, two.turns], [false, 2], "the same agy session, warm");
    assert.equal(prompts().at(-1)!.prompt, `I closed your request to run in ${cwd}: ls -la without allowing it, so it did not run.\n\nhello`);
    assert.equal(pool.questions.size, 0);
    assertNoClaudeCodeWords();
  } finally {
    await pool.close();
  }
});

test("a permission answered after a router restart cut its turn tells agy, in our words, that the command did not run", async () => {
  const cwd = workdir();
  const first = rig();
  const card = await serve(first.adapter, asking(cwd, [user("run ls")]), { who: asPerson("s-1", "default") });
  // A turn parked on the person's card is not waited for by a restart (restart-wait.ts `waiting`): the pool's close
  // withdraws the card, which nobody answered (2026-12-15 14:28:52 and 14:32:57 logged it as "the person denied").
  const lines: string[] = [];
  const info = log.info.bind(log);
  log.info = (msg: string): void => { lines.push(msg); info(msg); };
  try {
    await first.pool.close();
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    log.info = info;
  }
  assert.ok(!lines.some((line) => /the person (?:denied|allowed)/.test(line)), lines.join(" | "));
  assert.ok(lines.some((line) => /denied: the permission card was withdrawn without the person's answer/.test(line)), lines.join(" | "));
  const second = rig({}, new BindingStore(bindingsFile(home)));
  try {
    const [use] = toolUses(card.text);
    const resumed = await serve(second.adapter, asking(cwd, [user("run ls"), cardMessage(card.text), answeredResult(use!.id, [[lsQuestion(cwd), "Allow once"]])]), { who: asPerson("s-1", "default") });
    assert.equal(resumed.status, 200, "neither declined nor dropped");
    assert.match(resumed.outcome.note!, /resuming the interrupted turn/);
    assert.equal(prompts().at(-1)!.prompt, `Your request to run in ${cwd}: ls -la lapsed before my answer (Allow once) reached you, so it did not run. Ask again if you still need it.`);
  } finally {
    await second.pool.close();
  }
});

// ---- Native subagents (guard.ts) ----------------------------------------------------------------

test("the guard's hook refuses only agy's own subagent call, and its command prints agy's decision", () => {
  for (const platform of ["darwin", "linux", "win32"] as const) {
    const hooks = JSON.parse(guardHooks(platform)) as Record<string, { PreToolUse: { matcher: string; hooks: { type: string; command: string; timeout: number }[] }[] }>;
    const groups = hooks["clauderipple-no-native-subagents"]!.PreToolUse;
    assert.deepEqual(groups.map((g) => g.matcher), [NATIVE_SUBAGENT_TOOL]);
    assert.equal(groups[0]!.hooks.length, 1);
    assert.equal(groups[0]!.hooks[0]!.type, "command");
  }
  // Nothing either shell reads specially: the refusal goes inside sh's single quotes and cmd's echo.
  assert.doesNotMatch(NATIVE_SUBAGENT_REFUSAL, /['"%&|<>^`$\\]/);
  assert.doesNotMatch(NATIVE_SUBAGENT_REFUSAL, /Claude Code/);
  const windows = JSON.parse(guardHooks("win32"))["clauderipple-no-native-subagents"].PreToolUse[0].hooks[0].command as string;
  assert.deepEqual(JSON.parse(windows.replace(/^echo /, "")), { decision: "deny", reason: NATIVE_SUBAGENT_REFUSAL });
  if (process.platform !== "win32") {
    // Run as agy runs it (`sh -c`): the output is exactly the decision agy parses.
    const posix = JSON.parse(guardHooks(process.platform))["clauderipple-no-native-subagents"].PreToolUse[0].hooks[0].command as string;
    const printed = execFileSync("sh", ["-c", posix], { input: "{}", encoding: "utf8" });
    assert.deepEqual(JSON.parse(printed), { decision: "deny", reason: NATIVE_SUBAGENT_REFUSAL });
  }
});

test("the refusal for a process without the ripple worker tools says to do the work itself and names no tool to delegate through", () => {
  // Worker session saw "Delegate through delegate_worker …" and went looking for tools it was never given (2026-12-11).
  assert.match(NATIVE_SUBAGENT_REFUSAL, /delegate_worker/, "a session with the tools keeps the text that names them");
  assert.doesNotMatch(NATIVE_SUBAGENT_REFUSAL_SOLO, /delegate|ripple|worker/i);
  assert.match(NATIVE_SUBAGENT_REFUSAL_SOLO, /Do the work yourself\.$/);
  assert.doesNotMatch(NATIVE_SUBAGENT_REFUSAL_SOLO, /['"%&|<>^`$\\]/);
  assert.doesNotMatch(NATIVE_SUBAGENT_REFUSAL_SOLO, /Claude Code/);
  for (const platform of ["darwin", "linux", "win32"] as const) {
    const command = JSON.parse(guardHooks(platform, false))["clauderipple-no-native-subagents"].PreToolUse[0].hooks[0].command as string;
    assert.ok(command.includes(JSON.stringify({ decision: "deny", reason: NATIVE_SUBAGENT_REFUSAL_SOLO })), platform);
    assert.ok(!command.includes("delegate_worker"), platform);
    // The same hook with the tools is the one it always was.
    assert.equal(guardHooks(platform, true), guardHooks(platform));
  }
  if (process.platform !== "win32") {
    const posix = JSON.parse(guardHooks(process.platform, false))["clauderipple-no-native-subagents"].PreToolUse[0].hooks[0].command as string;
    assert.deepEqual(JSON.parse(execFileSync("sh", ["-c", posix], { input: "{}", encoding: "utf8" })), { decision: "deny", reason: NATIVE_SUBAGENT_REFUSAL_SOLO });
  }
  assert.equal(soloGuardDir(guardDir("/h")), path.join("/h", "antigravity-agent", "guard-solo"));
  // Each folder keeps its own text, and `ensureGuard` writes the one asked for.
  const dir = soloGuardDir(guardDir(path.join(root, `solo-home-${++counter}`)));
  assert.equal(ensureGuard(dir, process.platform, false), dir);
  assert.equal(fs.readFileSync(path.join(dir, ".agents", "hooks.json"), "utf8"), guardHooks(process.platform, false));
});

test("the guard folder is written once, rewritten when it differs, and reported unwritable", () => {
  const dir = guardDir(path.join(root, `guard-home-${++counter}`));
  assert.match(dir, /[\\/]antigravity-agent[\\/]guard$/);
  const file = path.join(dir, ".agents", "hooks.json");
  assert.equal(ensureGuard(dir), dir);
  assert.equal(fs.readFileSync(file, "utf8"), guardHooks());
  const written = fs.statSync(file).mtimeMs;
  assert.equal(ensureGuard(dir), dir);
  assert.equal(fs.statSync(file).mtimeMs, written, "unchanged content is not rewritten");
  fs.writeFileSync(file, "{}");
  assert.equal(ensureGuard(dir), dir);
  assert.equal(fs.readFileSync(file, "utf8"), guardHooks());
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["hooks.json"], "no temporary file left");
  // A path under a plain file cannot be a folder.
  const blocker = path.join(root, `blocker-${++counter}`);
  fs.writeFileSync(blocker, "");
  assert.equal(ensureGuard(path.join(blocker, "guard")), undefined);
});

test("with a guard, every agy process gets the router's guard folder and nothing else; one without the worker tools gets the folder whose refusal does not name them", async () => {
  const store = new BindingStore(bindingsFile(home));
  const pool = new AgyPool(store, { idleMs: FAST.idleMs!, maxIdle: FAST.maxIdle! });
  const guard = guardDir(home);
  // No worker bridge here, so no process has the ripple worker tools (2026-12-11): the solo folder.
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS }, log, pool, { timings: FAST, conversations: conversationsDir, guard });
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]));
    assert.equal(first.status, 200);
    const starts = agyLog().filter((e) => e.event === "start");
    assert.ok(starts.length >= 1);
    assert.ok(starts.every((e) => JSON.stringify(e.argv) === JSON.stringify(["acp", "--add-dir", soloGuardDir(guard)])), JSON.stringify(starts));
    assert.equal(fs.readFileSync(path.join(soloGuardDir(guard), ".agents", "hooks.json"), "utf8"), guardHooks(process.platform, false));
    assert.equal(fs.existsSync(path.join(guard, ".agents", "hooks.json")), false, "the folder for a process with the worker tools was not needed");
    assert.equal(agyLog().filter((e) => e.violation).length, 0, JSON.stringify(agyLog().filter((e) => e.violation)));
  } finally {
    await pool.close();
  }
});

// ---- A turn of Claude Code's background-work notifications alone (saju-app, 2026-12-11 03:44 KST) -----

const taskNote = (id: string, result: string) => `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>toolu_x</tool-use-id>\n<status>completed</status>\n<summary>Agent "Build APK" finished</summary>\n<note>CLAUDE-CODE-NOTE: The full output is also saved to a file</note>\n<result>${result}</result>\n</task-notification>`;

test("a turn of trailing notification system messages runs agy with them in the router's words, never an older user message, and the next turn continues warm with nothing told twice", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]));
    const reply1 = answer(first.text);
    const one = info(first.text);
    const notified = { role: "system", content: [{ type: "text", text: `${taskNote("ag-77", "APK built at out/app.apk")}\nRead the output file to retrieve the result: /tmp/x.output` }] };
    const second = await serve(adapter, request(cwd, [user("hello"), assistant(reply1), notified]));
    assert.equal(second.status, 200, second.text);
    const two = info(second.text);
    assert.deepEqual([two.sessionId, two.turns, two.replay], [one.sessionId, 2, false], "the same warm session, the notification alone");
    const told = prompts().at(-1)!.prompt!;
    assert.equal(told, "A background agent (Agent \"Build APK\" finished) ended: completed. Its report: APK built at out/app.apk");
    assert.doesNotMatch(JSON.stringify(agyLog()), /CLAUDE-CODE-NOTE|task-notification|Read the output file/);
    // The same notifications as a turn again (agy has them): nothing runs.
    const before = prompts().length;
    const reply2 = answer(second.text);
    const again = await serve(adapter, request(cwd, [user("hello"), assistant(reply1), notified, assistant(reply2), notified]));
    assert.equal(again.status, 200);
    assert.match(again.outcome.note!, /background-work notifications already given to agy; agy not run/);
    assert.equal(prompts().length, before);
    // Its response says so in a line (an empty one made Claude Code ask again for "visible output", 2026-12-16).
    assert.equal(answer(again.text), "✓ Already reported: Agent \"Build APK\" finished");
    // The person's next message: the history Claude Code holds (the notification as its `system` message, the
    // router's line after the second) matches what the session was told, so only the message goes.
    const third = await serve(adapter, request(cwd, [user("hello"), assistant(reply1), notified, assistant(reply2), notified, assistant(answer(again.text)), user("next")]));
    const three = info(third.text);
    assert.deepEqual([three.sessionId, three.turns, three.replay], [one.sessionId, 3, false]);
    assert.equal(prompts().at(-1)!.prompt, "next");
    assert.match(third.outcome.note ?? "", /^(?!.*told what changed)/);
  } finally {
    await pool.close();
  }
});

test("a user message of nothing but notifications is told in the router's words, not refused as \"no task text\"", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]));
    const reply1 = answer(first.text);
    const only = { role: "user", content: [{ type: "text", text: "<system-reminder>CLAUDE.md here</system-reminder>" }, { type: "text", text: taskNote("ag-88", "Tests green.") }] };
    const second = await serve(adapter, request(cwd, [user("hello"), assistant(reply1), only]));
    assert.equal(second.status, 200, second.text);
    assert.equal(info(second.text).turns, 2);
    assert.equal(prompts().at(-1)!.prompt, "A background agent (Agent \"Build APK\" finished) ended: completed. Its report: Tests green.");
    // The next turn holds it as a user message: still warm, still only the new message.
    const third = await serve(adapter, request(cwd, [user("hello"), assistant(reply1), only, assistant(answer(second.text)), user("next")]));
    assert.deepEqual([info(third.text).turns, info(third.text).replay], [3, false]);
    assert.equal(prompts().at(-1)!.prompt, "next");
    assert.doesNotMatch(JSON.stringify(agyLog()), /CLAUDE-CODE-NOTE|task-notification/);
  } finally {
    await pool.close();
  }
});

// ---- Red-team fixes to notification-only turns (2026-12-11) -----

const note = (fields: Record<string, string>) => `<task-notification>\n${Object.entries(fields).map(([tag, value]) => `<${tag}>${value}</${tag}>`).join("\n")}\n</task-notification>`;
const sys = (text: string) => ({ role: "system", content: [{ type: "text", text }] });

test("a notification under a task id already told is told again when it says something new (\"waiting on its own background work\", then \"finished\")", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]));
    const reply1 = answer(first.text);
    const waiting = sys(note({ "task-id": "ag-same", status: "completed", summary: "Agent \"Build APK\" is waiting on its own background work", result: "Waiting on the build." }));
    const second = await serve(adapter, request(cwd, [user("hello"), assistant(reply1), waiting]));
    assert.equal(second.status, 200, second.text);
    const before = prompts().length;
    const finished = sys(note({ "task-id": "ag-same", status: "completed", summary: "Agent \"Build APK\" finished", result: "APK built." }));
    const third = await serve(adapter, request(cwd, [user("hello"), assistant(reply1), waiting, assistant(answer(second.text)), finished]));
    assert.equal(third.status, 200, third.text);
    assert.equal(prompts().length, before + 1, "agy runs for the finished notification");
    assert.equal(prompts().at(-1)!.prompt, "A background agent (Agent \"Build APK\" finished) ended: completed. Its report: APK built.");
  } finally {
    await pool.close();
  }
});

test("a notification batch mixing told and new notifications tells agy only the new ones; the told ones survive the next turn's claim", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]));
    const reply1 = answer(first.text);
    const a = sys(note({ "task-id": "ag-a", status: "completed", summary: "Agent \"A\" finished", result: "REPORT-A" }));
    const second = await serve(adapter, request(cwd, [user("hello"), assistant(reply1), a]));
    assert.equal(prompts().at(-1)!.prompt, "A background agent (Agent \"A\" finished) ended: completed. Its report: REPORT-A");
    const reply2 = answer(second.text);
    const b = sys(note({ "task-id": "ag-b", status: "completed", summary: "Agent \"B\" finished", result: "REPORT-B" }));
    const third = await serve(adapter, request(cwd, [user("hello"), assistant(reply1), a, assistant(reply2), a, b]));
    assert.equal(third.status, 200, third.text);
    assert.equal(prompts().at(-1)!.prompt, "A background agent (Agent \"B\" finished) ended: completed. Its report: REPORT-B", "A is not told again");
    const reply3 = answer(third.text);
    // The person's next turn claims the conversation again; the notifications told stay known.
    const h4 = [user("hello"), assistant(reply1), a, assistant(reply2), a, b, assistant(reply3), user("next")];
    const fourth = await serve(adapter, request(cwd, h4));
    assert.equal(fourth.status, 200, fourth.text);
    const before = prompts().length;
    const again = await serve(adapter, request(cwd, [...h4, assistant(answer(fourth.text)), a, b]));
    assert.equal(again.status, 200, again.text);
    assert.match(again.outcome.note!, /background-work notifications already given to agy; agy not run/);
    assert.equal(prompts().length, before);
  } finally {
    await pool.close();
  }
});

test("after a router restart, Claude Code's exact retry of a notification-only turn agy took ends 200 with agy not run, never 409", async () => {
  const cwd = workdir();
  const first = rig();
  const a = sys(note({ "task-id": "ag-r", status: "completed", summary: "Agent \"R\" finished", result: "REPORT-R" }));
  let turn!: Record<string, unknown>;
  try {
    const hello = await serve(first.adapter, request(cwd, [user("hello")]));
    turn = request(cwd, [user("hello"), assistant(answer(hello.text)), a]);
    const told = await serve(first.adapter, structuredClone(turn));
    assert.equal(told.status, 200, told.text);
  } finally {
    await first.pool.close();
  }
  const { adapter, pool } = rig({}, new BindingStore(bindingsFile(home)));
  try {
    const before = prompts().length;
    const retried = await serve(adapter, structuredClone(turn));
    assert.equal(retried.status, 200, retried.text);
    assert.match(retried.outcome.note!, /background-work notifications already given to agy; agy not run/);
    assert.equal(prompts().length, before);
  } finally {
    await pool.close();
  }
});

test("a running Monitor's event notification (no status) is told as an event, not as anything ending", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]));
    const event = sys(note({ "task-id": "mon-1", summary: "Monitor \"tail build log\"", event: "BUILD FAILED: app:compileKotlin" }));
    const second = await serve(adapter, request(cwd, [user("hello"), assistant(answer(first.text)), event]));
    assert.equal(second.status, 200, second.text);
    const told = prompts().at(-1)!.prompt!;
    assert.equal(told, "A background task (Monitor \"tail build log\") [task mon-1] reported an event: BUILD FAILED: app:compileKotlin");
    assert.doesNotMatch(told, /ended/);
  } finally {
    await pool.close();
  }
});

// ---- Red-team round 2 fixes to notification-only turns (2026-12-11) -----

/** `pool.answered`'s entries for one conversation where every request already has the same entry. */
class Same extends Map<string, unknown> {
  entry: object;
  constructor(entry: object) { super(); this.entry = entry; }
  override get(key: string): never { return (key.startsWith("request:") ? { ...this.entry, at: Date.now() } : super.get(key)) as never; }
}

test("an exact retry of a notification-only turn agy was all told, held by the router only as cut (no reply to send), ends 200 with agy not run; one with a recorded reply gets that reply", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const hello = await serve(adapter, request(cwd, [user("hello")]));
    const a = sys(note({ "task-id": "ag-cut", status: "completed", summary: "Agent \"C\" finished", result: "REPORT-C" }));
    const turn = request(cwd, [user("hello"), assistant(answer(hello.text)), a]);
    const told = await serve(adapter, structuredClone(turn));
    assert.equal(told.status, 200, told.text);
    const key = conversationKey("agy", "main\0s-1");
    const before = prompts().length;
    pool.answered.set(key, new Same({ kind: "cut", reason: "its client left before the turn finished" }) as never);
    const cut = await serve(adapter, structuredClone(turn));
    assert.equal(cut.status, 200, cut.text);
    assert.match(cut.outcome.note!, /background-work notifications already given to agy; agy not run/);
    assert.equal(prompts().length, before);
    // A reply the router recorded is the replay path's: the same text again.
    pool.answered.set(key, new Same({ kind: "done", text: "RECORDED-REPLY", usage: { input: 1, output: 1, cached: 0 } }) as never);
    const replayed = await serve(adapter, structuredClone(turn));
    assert.equal(replayed.status, 200, replayed.text);
    assert.match(replayed.text, /RECORDED-REPLY/);
    assert.match(replayed.outcome.note!, /recorded reply sent again/);
    assert.equal(prompts().length, before);
  } finally {
    await pool.close();
  }
});

test("two separate `ready` events of a Monitor at different places in the conversation are both told; the exact retry of the second request still tells nothing twice", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]));
    const reply1 = answer(first.text);
    const ready = () => sys(note({ "task-id": "mon-ready", summary: "Monitor \"dev server\"", event: "ready" }));
    const told = "A background task (Monitor \"dev server\") [task mon-ready] reported an event: ready";
    const second = await serve(adapter, request(cwd, [user("hello"), assistant(reply1), ready()]));
    assert.equal(second.status, 200, second.text);
    assert.equal(prompts().at(-1)!.prompt, told);
    const before = prompts().length;
    const turn = request(cwd, [user("hello"), assistant(reply1), ready(), assistant(answer(second.text)), ready()]);
    const third = await serve(adapter, structuredClone(turn));
    assert.equal(third.status, 200, third.text);
    assert.equal(prompts().length, before + 1, "the second ready runs agy");
    assert.equal(prompts().at(-1)!.prompt, told);
    // Claude Code's retry of that same request (its response lost) tells nothing again.
    const retried = await serve(adapter, structuredClone(turn));
    assert.equal(retried.status, 200, retried.text);
    assert.equal(prompts().length, before + 1, "the retry runs nothing");
  } finally {
    await pool.close();
  }
});

test("an agent waiting on its own background work is told to agy as paused (it may report again) with its result so far, not as ended", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]));
    const reply1 = answer(first.text);
    const waiting = sys(note({ "task-id": "ag-wait", status: "completed", summary: "Agent \"Build APK\" is waiting on its own background work", result: "Waiting on that background check." }));
    const second = await serve(adapter, request(cwd, [user("hello"), assistant(reply1), waiting]));
    assert.equal(second.status, 200, second.text);
    const told = prompts().at(-1)!.prompt!;
    assert.equal(told, "A background agent (Agent \"Build APK\") paused while background work of its own is still running; it did not end and may report again. Its result so far: Waiting on that background check.");
    assert.doesNotMatch(told, /\bended\b|finished/);
    // The note Claude Code puts on such an agent says the same.
    const noted = sys(note({ "task-id": "ag-note", status: "completed", summary: "Agent \"Lint\" finished", note: "CLAUDE-CODE-NOTE: This agent stopped with background work of its own still running", result: "Lint started." }));
    const third = await serve(adapter, request(cwd, [user("hello"), assistant(reply1), waiting, assistant(answer(second.text)), noted]));
    assert.equal(third.status, 200, third.text);
    assert.equal(prompts().at(-1)!.prompt, "A background agent (Agent \"Lint\" finished) paused while background work of its own is still running; it did not end and may report again. Its result so far: Lint started.");
    assert.doesNotMatch(JSON.stringify(agyLog()), /CLAUDE-CODE-NOTE|task-notification/);
  } finally {
    await pool.close();
  }
});

// ---- Worker reports handed back as SubagentHandback (ARCHITECTURE §4d-iii "Worker reports (SubagentHandback)") ----

/** Claude Code 2.1.345's `SubagentHandback` as a subagent request offers it (a real tool, not deferred). */
const HANDBACK_DEF = { name: "SubagentHandback", description: "Deliver a subagent's report to its caller.", input_schema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] } };
const handbackRequest = (cwd: string, messages: unknown[], extra: Record<string, unknown> = {}) =>
  request(cwd, messages, { tools: [{ name: "SECRET_TOOL_DEFINITION", input_schema: { type: "object" } }, HANDBACK_DEF], ...extra });
const WORKER: AgentRequest = { session: "s-worker", agentId: "agent-w", conversation: "conv-worker" };
type HandbackUse = { id: string; name: string; input: { message?: string } };
function answerBlocks(text: string): { type: string; id?: string; name?: string; input?: unknown }[] {
  return text.startsWith("event:") ? [] : (JSON.parse(text) as { content: { type: string; id?: string; name?: string; input?: unknown }[] }).content;
}
function blockTypes(text: string): string[] {
  return text.startsWith("event:") ? assertBlocksWellFormed(text) : answerBlocks(text).map((block) => block.type);
}
function toolCalls(text: string): HandbackUse[] {
  if (text.startsWith("event:")) return toolUses(text) as unknown as HandbackUse[];
  return answerBlocks(text).filter((block) => block.type === "tool_use").map((block) => ({ id: block.id!, name: block.name!, input: (block.input ?? {}) as HandbackUse["input"] }));
}
const finish = (text: string): unknown => text.startsWith("event:") ? stopReason(text) : (JSON.parse(text) as { stop_reason?: unknown }).stop_reason;
const handbackReply = (id: string, message: string) => ({ role: "assistant", content: [{ type: "text", text: message }, { type: "tool_use", id, name: HANDBACK_TOOL, input: { message } }] });
const handbackResult = (id: string, text: string, isError = false) => ({
  role: "user",
  content: [{ type: "tool_result", tool_use_id: id, ...(isError ? { is_error: true } : {}), content: [{ type: "text", text }] }],
});

test("SubagentHandback ids are router ids, and the tool is offered only as a real tool taking message", () => {
  const id = handbackToolId();
  assert.match(id, /^toolu_agyh_[0-9a-f]{24}$/);
  assert.ok(isHandbackToolId(id) && isRouterToolId(id));
  assert.ok(isHandbackToolId("toolu_agyh_0123") && isRouterToolId("toolu_agyh_0123"));
  for (const mark of ["q", "t", "p", "r", "s", "f", "w"]) assert.ok(isRouterToolId(`toolu_agy${mark}_0123`), `marker ${mark}`);
  assert.ok(!isHandbackToolId("toolu_agyw_0123") && !isRouterToolId("toolu_agyx_0123"));
  assert.ok(!isHandbackToolId("toolu_agyh") && !isRouterToolId("toolu_agyh") && !isRouterToolId(undefined) && !isHandbackToolId(42));
  assert.equal(offersHandback({ tools: [HANDBACK_DEF] }), true);
  assert.equal(offersHandback({ tools: [{ name: "Bash" }, HANDBACK_DEF] }), true);
  assert.equal(offersHandback({ tools: [{ name: "SubagentHandback", input_schema: { type: "object", properties: { report: { type: "string" } } } }] }), false);
  assert.equal(offersHandback({ tools: [{ name: "SubagentHandback" }] }), false);
  assert.equal(offersHandback({ tools: [{ name: "SubagentHandback", input_schema: { type: "object", properties: "message" } }] }), false);
  const deferredOnly = {
    tools: [{ name: "Bash", input_schema: { type: "object" } }],
    system: [{ type: "text", text: "The following deferred tools are now available via ToolSearch. Their schemas are NOT loaded — calling them directly will fail with InputValidationError. Use ToolSearch with query \"select:<name>[,<name>...]\" to load tool schemas before calling them:\nSubagentHandback: deliver a subagent's report\n\n" }],
  };
  assert.equal(offersHandback(deferredOnly), false, "only in a deferred list: not offered");
  assert.equal(offersHandback({}), false);
  // A SubagentHandback result is a router card's, never another model's tool loop; its tool exchange
  // digests as the plain report text, so a SendMessage follow-up continues the same session.
  const brief = user("brief");
  const exchange = [brief, handbackReply(id, "the report"), handbackResult(id, "ok")];
  assert.equal(answersToolCalls(exchange), false);
  assert.equal(digestTurns(historyOf(exchange)), digestTurns([{ role: "user", text: "brief" }, { role: "assistant", text: "the report" }]));
});

test("a worker turn that offers SubagentHandback ends on the call carrying its answer text, streamed and buffered", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    for (const stream of [false, true]) {
      const who: AgentRequest = { session: `s-a-${stream}`, agentId: `agent-a-${stream}`, conversation: `conv-a-${stream}` };
      const served = await serve(adapter, handbackRequest(cwd, [user("hello")], { stream }), { who });
      assert.equal(served.status, 200, served.text);
      const text = answer(served.text);
      assert.ok(text.trim(), "agy wrote an answer");
      assert.deepEqual(blockTypes(served.text), ["text", "tool_use"], "the tool call follows the text block");
      const calls = toolCalls(served.text);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.name, HANDBACK_TOOL);
      assert.match(calls[0]!.id, /^toolu_agyh_/);
      assert.ok(isHandbackToolId(calls[0]!.id) && isRouterToolId(calls[0]!.id));
      assert.deepEqual(calls[0]!.input, { message: text.trim() });
      assert.equal(finish(served.text), "tool_use");
      assert.equal(served.outcome.stopReason, "tool_use");
    }
  } finally {
    await pool.close();
  }
});

test("a worker turn whose request offers no SubagentHandback ends as before: end_turn and no tool_use", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const served = await serve(adapter, request(cwd, [user("hello")], { stream: true }), { who: WORKER });
    assert.equal(served.status, 200, served.text);
    assert.deepEqual(blockTypes(served.text), ["text"]);
    assert.deepEqual(toolCalls(served.text), []);
    assert.equal(finish(served.text), "end_turn");
    assert.equal(served.outcome.stopReason, "end_turn");
  } finally {
    await pool.close();
  }
});

test("a main session turn that offers SubagentHandback stays plain text with end_turn", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const served = await serve(adapter, handbackRequest(cwd, [user("hello")], { stream: true }), { who: { session: "s-main" } });
    assert.equal(served.status, 200, served.text);
    assert.deepEqual(blockTypes(served.text), ["text"]);
    assert.deepEqual(toolCalls(served.text), []);
    assert.equal(finish(served.text), "end_turn");
    assert.equal(served.outcome.stopReason, "end_turn");
  } finally {
    await pool.close();
  }
});

test("a worker turn offering SubagentHandback with no written answer carries the fixed sentence", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    for (const stream of [false, true]) {
      const who: AgentRequest = { session: `s-d-${stream}`, agentId: `agent-d-${stream}`, conversation: `conv-d-${stream}` };
      const served = await serve(adapter, handbackRequest(cwd, [user("empty answer")], { stream }), { who });
      assert.equal(served.status, 200, served.text);
      assert.deepEqual(blockTypes(served.text), ["tool_use"], "no empty text block");
      const [call] = toolCalls(served.text);
      assert.equal(call?.name, HANDBACK_TOOL);
      assert.deepEqual(call?.input, { message: HANDBACK_EMPTY });
      assert.equal(answer(served.text), "");
      assert.equal(finish(served.text), "tool_use");
      assert.equal(served.outcome.stopReason, "tool_use");
    }
  } finally {
    await pool.close();
  }
});

test("a late successful SubagentHandback result ends 200 empty with agy not run", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  const id = handbackToolId();
  const messages = [user("brief"), handbackReply(id, "The work is done."), handbackResult(id, '{"success":true,"message":"Report delivered to your caller."}')];
  try {
    for (const stream of [false, true]) {
      const served = await serve(adapter, handbackRequest(cwd, messages, { stream }), { who: WORKER });
      assert.equal(served.status, 200, served.text);
      assert.equal(answer(served.text), "");
      assert.deepEqual(toolCalls(served.text), []);
      assert.equal(finish(served.text), "end_turn");
      assert.equal(served.outcome.stopReason, "end_turn");
      assert.match(served.outcome.note ?? "", /worker report handed back after its turn was over; agy not run/);
    }
    assert.equal(agyLog().filter((entry) => entry.prompt !== undefined).length, 0, "agy never ran");
  } finally {
    await pool.close();
  }
});

test("a late refused SubagentHandback result sends the report back as plain text, agy not run", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  const id = handbackToolId();
  const report = "All tests pass; nothing is left open.";
  const messages = [user("brief"), handbackReply(id, report), handbackResult(id, "SubagentHandback is not active for this agent. Write your report as plain text instead.", true)];
  try {
    for (const stream of [false, true]) {
      const served = await serve(adapter, handbackRequest(cwd, messages, { stream }), { who: WORKER });
      assert.equal(served.status, 200, served.text);
      assert.equal(answer(served.text), report);
      assert.deepEqual(toolCalls(served.text), []);
      assert.equal(finish(served.text), "end_turn");
      assert.equal(served.outcome.stopReason, "end_turn");
      assert.match(served.outcome.note ?? "", /sent as plain text; agy not run/);
    }
    assert.equal(agyLog().filter((entry) => entry.prompt !== undefined).length, 0, "agy never ran");
  } finally {
    await pool.close();
  }
});

test("a SendMessage follow-up after a SubagentHandback report is taken, and continues the same agy session with the new text", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const brief = user("hello");
    const first = await serve(adapter, handbackRequest(cwd, [brief], { stream: true }), { who: WORKER });
    assert.equal(first.status, 200, first.text);
    assert.equal(finish(first.text), "tool_use");
    const [call] = toolCalls(first.text);
    assert.ok(call && isHandbackToolId(call.id));
    const one = info(first.text);
    const followUp = {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: call.id, content: [{ type: "text", text: '{"success":true,"message":"Report delivered to your caller."}' }] },
        { type: "text", text: "Now check the tests." },
      ],
    };
    const next = await serve(adapter, handbackRequest(cwd, [brief, handbackReply(call.id, answer(first.text).trim()), followUp], { stream: true }), { who: WORKER });
    assert.equal(next.status, 200, next.text);
    assert.doesNotMatch(next.text, /tool results, not a task/);
    const two = info(next.text);
    assert.equal(two.sessionId, one.sessionId, "same agy session");
    assert.equal(two.turns, 2);
    assert.equal(two.replay, false);
    const logged = agyLog().filter((entry) => entry.prompt !== undefined);
    assert.equal(logged.length, 2);
    assert.equal(logged.at(-1)!.prompt, "Now check the tests.");
    assert.doesNotMatch(logged.at(-1)!.prompt!, /Report delivered to your caller/);
  } finally {
    await pool.close();
  }
});

test("Claude Code's retry of a worker turn, its response lost, gets the SubagentHandback call again, agy not run", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    for (const stream of [false, true]) {
      const who: AgentRequest = { session: `s-r-${stream}`, agentId: `agent-r-${stream}`, conversation: `conv-r-${stream}` };
      const ask = handbackRequest(cwd, [user("hello")], { stream });
      const done = await serve(adapter, ask, { who });
      assert.equal(done.status, 200, done.text);
      const [first] = toolCalls(done.text);
      assert.equal(first?.name, HANDBACK_TOOL);
      const told = prompts().length;
      const again = await serve(adapter, structuredClone(ask), { who });
      assert.equal(again.status, 200, again.text);
      assert.match(again.outcome.note!, /recorded reply sent again; agy not run/);
      assert.equal(prompts().length, told, "agy not run again");
      assert.equal(answer(again.text), answer(done.text));
      const [call] = toolCalls(again.text);
      assert.equal(call?.name, HANDBACK_TOOL);
      assert.deepEqual(call?.input, first!.input, "the same report");
      assert.ok(isHandbackToolId(call!.id));
      assert.equal(finish(again.text), "tool_use");
      assert.equal(again.outcome.stopReason, "tool_use");
    }
  } finally {
    await pool.close();
  }
});
