// Claude Code's compaction while an Antigravity agent turn has a task card out (ARCHITECTURE §4d-iii
// "Compaction", "Task list"). The incident of 2026-12-10 (session 23f5de54, agy-gemini-4-carbon): the
// app's update_plan card was out and agy worked on with two delegated workers; Claude Code compacted
// (493k reported for agy's 273k), was told agy's whole context again on the next response and compacted
// a second time at once; the request after that, the summary alone, withdrew the card as "a new
// message", cancelled agy's turn and its workers, and the next turn replayed into a fresh session.
// Driven against the scripted ACP agent (fixtures/agy-acp.mjs). The real CLI is never run here.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AgyPool, AntigravityAgentAdapter, WorkerBridge, type AgentRequest, type AgentTimings } from "../src/providers/antigravity-cli/index.ts";
import { isTaskToolId, PLAN_TOOL } from "../src/providers/antigravity-cli/cards.ts";
import { BindingStore, bindingsFile, conversationKey } from "../src/providers/antigravity-cli/bindings.ts";
import { compactionContinuation } from "../src/providers/antigravity-cli/transcript.ts";
import { Logger } from "../src/log.ts";
import { installFakeAgy } from "./fixtures/fake-agy.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cr-agy-compact-card-"));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
let counter = 0;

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
  process.env.RIPPLE_TEST_AGY_CONVERSATIONS = conversationsDir;
  delete process.env.RIPPLE_TEST_AGY_REQUIRE_LOGIN;
});

type LogEntry = { pid: number; method?: string; sessionId?: string; prompt?: string; workerResult?: string; planWorkerDone?: boolean };
const agyLog = (): LogEntry[] => fs.existsSync(path.join(state, "log.jsonl")) ? fs.readFileSync(path.join(state, "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as LogEntry) : [];
const prompts = (): LogEntry[] => agyLog().filter((e) => e.prompt !== undefined);

function workdir(): string {
  const dir = path.join(root, `work-${++counter}`);
  fs.mkdirSync(dir);
  return dir;
}

const FAST: Partial<AgentTimings> = { holdMs: 5_000, pingMs: 1_000, settleMs: 400, watchdogMs: 5_000, idleMs: 60_000, maxIdle: 8, taskCardGapMs: 0 };
const log = new Logger(null, 1e6, 1, false);

function rig(timings: Partial<AgentTimings> = {}, workers?: WorkerBridge) {
  const full = { ...FAST, ...timings };
  const store = new BindingStore(bindingsFile(home));
  const pool = new AgyPool(store, { idleMs: full.idleMs!, maxIdle: full.maxIdle! });
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: [{ id: "agy-gemini-4-neon" }] }, log, pool, { timings: full, conversations: conversationsDir, ...(workers ? { workers } : {}) });
  return { adapter, pool, store };
}

const MAIN = conversationKey("agy", "main\0s-1");
// The desktop app's task list tool, as its request offers it (only the name matters here).
const UPDATE_PLAN_TOOL_DEF = { name: PLAN_TOOL, description: "Keep the task list the app shows under your latest message.", input_schema: { type: "object" } };

function request(cwd: string, messages: unknown[]): Record<string, unknown> {
  return {
    model: "agy-gemini-4-neon",
    max_tokens: 32000,
    stream: true,
    system: [{ type: "text", text: "You are Claude Code. SECRET-SYSTEM-PROMPT." }, { type: "text", text: `# Environment\n - Primary working directory: ${cwd}\n - Is a git repository: false` }],
    tools: [{ name: "SECRET_TOOL_DEFINITION", input_schema: { type: "object" } }, UPDATE_PLAN_TOOL_DEF],
    messages,
  };
}

type Outcome = Awaited<ReturnType<AntigravityAgentAdapter["handle"]>>;
type Served = { status: number; text: string; outcome: Outcome };

async function serve(adapter: AntigravityAgentAdapter, json: Record<string, unknown>, who: AgentRequest = { session: "s-1" }): Promise<Served> {
  let outcome!: Outcome;
  let done!: () => void;
  const handled = new Promise<void>((r) => { done = r; });
  const server = http.createServer((req, res) => {
    req.resume();
    void adapter.handle(res, "/v1/messages", json, String(json.model), undefined, who).then((o) => {
      if (o.unwritten && !res.headersSent) res.writeHead(o.unwritten.status, o.unwritten.headers).end(o.unwritten.body);
      outcome = o;
      done();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: "POST", body: "{}" });
    const text = await response.text();
    await handled;
    return { status: response.status, text, outcome };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

type Frame = { event: string; data: Record<string, unknown> };
const frames = (text: string): Frame[] => text.split("\n\n").filter(Boolean).map((frame) => ({
  event: /^event: (.+)$/m.exec(frame)?.[1] ?? "", data: JSON.parse(/^data: (.+)$/m.exec(frame)?.[1] ?? "{}") as Record<string, unknown>,
}));
const answer = (text: string): string => frames(text).filter((f) => f.event === "content_block_delta" && (f.data.delta as { type: string }).type === "text_delta").map((f) => (f.data.delta as { text: string }).text).join("");
const stopReason = (text: string): unknown => (frames(text).find((f) => f.event === "message_delta")?.data.delta as { stop_reason?: unknown } | undefined)?.stop_reason;
type Usage = { input_tokens: number; cache_read_input_tokens: number; output_tokens: number };
/** The usage Claude Code records for a response: message_start's, with message_delta's non-zero fields over it (as its transcript shows). */
function recorded(text: string): Usage {
  const start = (frames(text).find((f) => f.event === "message_start")?.data.message as { usage: Usage }).usage;
  const delta = frames(text).find((f) => f.event === "message_delta")?.data.usage as Usage;
  const pick = (key: keyof Usage): number => delta[key] ? delta[key] : start[key];
  return { input_tokens: pick("input_tokens"), cache_read_input_tokens: pick("cache_read_input_tokens"), output_tokens: pick("output_tokens") };
}
const contextOf = (usage: Usage): number => usage.input_tokens + usage.cache_read_input_tokens + usage.output_tokens;
type Use = { id: string; name: string; input: Record<string, unknown> };
function toolUses(text: string): Use[] {
  const out: Use[] = [];
  let open: { id: string; name: string; json: string } | undefined;
  for (const f of frames(text)) {
    const block = f.data.content_block as { type: string; id?: string; name?: string } | undefined;
    if (f.event === "content_block_start" && block?.type === "tool_use") open = { id: block.id!, name: block.name!, json: "" };
    else if (f.event === "content_block_delta" && open && (f.data.delta as { type: string }).type === "input_json_delta") open.json += (f.data.delta as { partial_json: string }).partial_json;
    else if (f.event === "content_block_stop" && open) {
      out.push({ id: open.id, name: open.name, input: JSON.parse(open.json || "{}") as Record<string, unknown> });
      open = undefined;
    }
  }
  return out;
}
const cardMessage = (text: string) => ({ role: "assistant", content: [...(answer(text) ? [{ type: "text", text: answer(text) }] : []), ...toolUses(text).map((use) => ({ type: "tool_use", ...use }))] });
const shown = (text: string) => ({ role: "user", content: toolUses(text).map((use) => ({ type: "tool_result", tool_use_id: use.id, content: [{ type: "text", text: "Plan shown (2 steps)." }] })) });
const user = (text: string) => ({ role: "user", content: [{ type: "text", text: "<system-reminder>CLAUDE.md here</system-reminder>" }, { type: "text", text }] });
const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const COMPACT_INSTRUCTION = "CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\nYour task is to create a detailed summary of the conversation so far, paying close attention to the user's explicit requests and your previous actions.\n\nREMINDER: Do NOT call any tools. Respond with plain text only.";
/** Claude Code 2.1.341's summary message after a compaction that kept nothing, as it continues a running turn. */
const SUMMARY = "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary:\n1. The person asked for a master plan and reviews.\n\nContinue the conversation from where it left off without asking the user any further questions. Resume directly — do not acknowledge the summary, do not recap what was happening, do not preface with \"I'll continue\" or similar. Pick up the last task as if the break never happened.";
/** The request after it: reminders, then the summary, alone. */
const afterCompaction = () => ({ role: "user", content: [{ type: "text", text: "<system-reminder>CLAUDE.md here</system-reminder>" }, { type: "text", text: SUMMARY }] });

const waitFor = async (check: () => boolean, ms = 4_000): Promise<void> => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
};

/** The mod: claims each worker job and finishes it `ms` later; what it was told to cancel is kept. */
function mod(bridge: WorkerBridge, ms: number) {
  const seen = new Set<string>();
  const cancelled: string[] = [];
  const completed: boolean[] = [];
  const timer = setInterval(() => {
    const polled = bridge.poll("s-1");
    cancelled.push(...polled.cancelled);
    for (const job of polled.jobs) {
      if (seen.has(job.jobId) || bridge.claim(job.jobId, "s-1") !== "claimed") continue;
      seen.add(job.jobId);
      setTimeout(() => { completed.push(bridge.complete(job.jobId, "s-1", { ok: true, status: "completed", text: "WORKER_DONE" })); }, ms);
    }
  }, 15);
  return { seen, cancelled, completed, stop: () => clearInterval(timer) };
}

test("the request after a compaction is recognised only when it is Claude Code's summary alone", () => {
  assert.equal(compactionContinuation([afterCompaction()]), true);
  assert.equal(compactionContinuation([{ role: "user", content: SUMMARY }]), true, "a plain string message too");
  // The person's words joined on after the summary are a new message of theirs.
  assert.equal(compactionContinuation([{ role: "user", content: [{ type: "text", text: SUMMARY }, { type: "text", text: "now do X" }] }]), false);
  // A summary in the history (a compaction that kept messages) with a later message is not this.
  assert.equal(compactionContinuation([user(SUMMARY), assistant("ok"), user("go on")]), false);
  assert.equal(compactionContinuation([user("hello")]), false);
});

test("a response that hands agy nothing new still says one fresh input token, so Claude Code never adds the start's estimate to the cache read", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    let messages: unknown[] = [user("task list")];
    const served: Served[] = [];
    for (let i = 0; i < 8; i++) {
      const one = await serve(adapter, request(cwd, messages));
      served.push(one);
      if (stopReason(one.text) !== "tool_use") break;
      messages = [...messages, cardMessage(one.text), shown(one.text)];
    }
    assert.ok(served.length > 1);
    for (const one of served.slice(1)) {
      const delta = frames(one.text).find((f) => f.event === "message_delta")?.data.usage as Usage;
      assert.ok(delta.input_tokens >= 1, `a continuation says a fresh input token: ${JSON.stringify(delta)}`);
      const start = (frames(one.text).find((f) => f.event === "message_start")?.data.message as { usage: Usage }).usage;
      // What Claude Code records is the context, never the start's estimate on top of it.
      assert.ok(contextOf(recorded(one.text)) <= Math.max(start.input_tokens, delta.input_tokens + delta.cache_read_input_tokens) + delta.output_tokens + 1, one.text);
    }
  } finally {
    await pool.close();
  }
});

test("a compaction that keeps the task card and its result: the turn goes on in its session, and Claude Code is told the compacted size, not agy's", async () => {
  const { adapter, pool, store } = rig();
  const cwd = workdir();
  try {
    const first = user("task list then build");
    const card = await serve(adapter, request(cwd, [first]));
    assert.equal(stopReason(card.text), "tool_use", card.text);
    const agySession = store.get(MAIN)!.agySessionId;
    const compact = await serve(adapter, request(cwd, [first, cardMessage(card.text), shown(card.text), user(COMPACT_INSTRUCTION)]), { session: "s-1", compaction: true });
    assert.equal(compact.status, 200);
    // The compaction kept the most recent messages verbatim (the incident's first compaction): the card and its result.
    let messages: unknown[] = [user(SUMMARY), cardMessage(card.text), shown(card.text)];
    let last = await serve(adapter, request(cwd, messages));
    assert.match(last.outcome.note!, new RegExp(`session=${agySession}`));
    for (let i = 0; i < 6 && stopReason(last.text) === "tool_use"; i++) {
      assert.ok(contextOf(recorded(last.text)) < 20_000, JSON.stringify(recorded(last.text)));
      messages = [...messages, cardMessage(last.text), shown(last.text)];
      last = await serve(adapter, request(cwd, messages));
    }
    assert.equal(stopReason(last.text), "end_turn");
    assert.ok(contextOf(recorded(last.text)) < 20_000, JSON.stringify(recorded(last.text)));
    assert.equal(prompts().filter((e) => e.prompt === "/compact" && e.sessionId === agySession).length, 1, "agy's owed /compact ran in its session");
    assert.ok(!agyLog().some((e) => e.method === "session/cancel"));
    const next = await serve(adapter, request(cwd, [...messages, assistant(answer(last.text)), user("hello again")]));
    assert.match(next.outcome.note!, /continuing warm session/);
  } finally {
    await pool.close();
  }
});

test("a compaction beside a waiting card whose summary fails leaves no /compact owed: Claude Code still holds the whole conversation", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const first = user("task list then build");
    const card = await serve(adapter, request(cwd, [first]));
    assert.equal(stopReason(card.text), "tool_use", card.text);
    // The throwaway session that would write the summary cannot open (agy signed out meanwhile).
    process.env.RIPPLE_TEST_AGY_REQUIRE_LOGIN = "1";
    const compact = await serve(adapter, request(cwd, [first, cardMessage(card.text), shown(card.text), user(COMPACT_INSTRUCTION)]), { session: "s-1", compaction: true });
    delete process.env.RIPPLE_TEST_AGY_REQUIRE_LOGIN;
    assert.notEqual(compact.status, 200, compact.text);
    assert.equal(pool.compactOwed.has(MAIN), false, "no summary reached Claude Code, so nothing is owed");
  } finally {
    delete process.env.RIPPLE_TEST_AGY_REQUIRE_LOGIN;
    await pool.close();
  }
});

test("the 2026-12-10 incident: an autocompact while the app's task list card is out is one compaction; the turn and its workers go on, agy compacts its own context, and the next turn continues the session", async () => {
  const bridge = new WorkerBridge();
  const { adapter, pool, store } = rig({}, bridge);
  const cwd = workdir();
  // The worker runs well past both compactions.
  const worker = mod(bridge, 900);
  try {
    // The turn: agy's task list goes out as the app's update_plan card; agy works on and delegates a worker.
    const first = user("plan then worker");
    const card = await serve(adapter, request(cwd, [first]));
    assert.equal(stopReason(card.text), "tool_use", card.text);
    const [listUse] = toolUses(card.text);
    assert.ok(listUse && listUse.name === PLAN_TOOL && isTaskToolId(listUse.id));
    const agySession = store.get(MAIN)!.agySessionId;
    await waitFor(() => worker.seen.size === 1);
    // Claude Code took the card's result, then compacted before sending it.
    const held = [first, cardMessage(card.text), shown(card.text)];
    const compact = await serve(adapter, request(cwd, [...held, user(COMPACT_INSTRUCTION)]), { session: "s-1", compaction: true });
    assert.equal(compact.status, 200, compact.text);
    assert.match(compact.outcome.note!, /compaction; the conversation's agy turn works on past its task list card/);
    assert.ok(pool.compactOwed.has(MAIN), "agy's own /compact is owed");
    assert.ok(bridge.hasInflight("s-1"), "the compaction left the worker running");
    // The compaction kept nothing: the next request is the summary alone, no card result in it.
    const go = await serve(adapter, request(cwd, [afterCompaction()]));
    assert.equal(go.status, 200, go.text);
    assert.doesNotMatch(go.outcome.note!, /withdrawn|replaying/, go.outcome.note);
    assert.match(go.outcome.note!, new RegExp(`session=${agySession}`), "the same agy session goes on");
    assert.ok(!agyLog().some((e) => e.method === "session/cancel"), "agy's turn was never cancelled");
    assert.deepEqual(worker.cancelled, [], "no worker was cancelled");
    assert.equal(worker.completed[0], true, "the worker finished");
    assert.equal(agyLog().find((e) => e.workerResult !== undefined)?.workerResult?.includes("WORKER_DONE"), true, "agy got the worker's result");
    // agy's context is 300k, but Claude Code holds only the compacted request: it is told that, and no
    // second compaction follows.
    assert.ok(contextOf(recorded(go.text)) < 20_000, `told the compacted size, not agy's: ${JSON.stringify(recorded(go.text))}`);
    // The rest of the turn: its cards, then the closing words.
    let messages: unknown[] = [afterCompaction()];
    let last = go;
    for (let i = 0; i < 6 && stopReason(last.text) === "tool_use"; i++) {
      messages = [...messages, cardMessage(last.text), shown(last.text)];
      last = await serve(adapter, request(cwd, messages));
      assert.ok(contextOf(recorded(last.text)) < 20_000, `still the compacted size: ${JSON.stringify(recorded(last.text))}`);
    }
    assert.equal(stopReason(last.text), "end_turn");
    assert.match(answer(last.text), /All done\./);
    assert.ok(agyLog().some((e) => e.planWorkerDone));
    // With agy's prompt over, agy compacted its own context in the same session, once.
    const compacts = prompts().filter((e) => e.prompt === "/compact");
    assert.equal(compacts.length, 1, "agy's owed /compact ran once");
    assert.equal(compacts[0]!.sessionId, agySession);
    assert.equal(pool.compactOwed.has(MAIN), false);
    assert.equal(prompts().filter((e) => e.sessionId === agySession && e.prompt !== "/compact").length, 1, "agy was prompted once: no replay, no second task");
    // The next turn continues the same session warm: no replay.
    const next = await serve(adapter, request(cwd, [...messages, assistant(answer(last.text)), user("hello again")]));
    assert.match(next.outcome.note!, /continuing warm session/);
    assert.match(next.outcome.note!, new RegExp(`session=${agySession}`));
  } finally {
    worker.stop();
    await pool.close();
    bridge.close();
  }
});

test("2026-12-15/16 (TabRipple): agy starts on the work instead of the summary, and Claude Code compacts again while the same card is out: one summary, one owed /compact", async () => {
  const { adapter, pool, store } = rig();
  const cwd = workdir();
  try {
    const first = user("task list then build");
    const card = await serve(adapter, request(cwd, [first]));
    assert.equal(stopReason(card.text), "tool_use", card.text);
    const agySession = store.get(MAIN)!.agySessionId;
    // Told the transcript, agy reads a file and writes no summary; asked once more, it writes the note.
    fs.writeFileSync(path.join(state, "summary-works-first"), "");
    const compactJson = request(cwd, [first, cardMessage(card.text), shown(card.text), user(COMPACT_INSTRUCTION)]);
    const compact = await serve(adapter, compactJson, { session: "s-1", compaction: true });
    assert.equal(compact.status, 200, compact.text);
    assert.match(answer(compact.text), /<summary>[\s\S]*<\/summary>/, "Claude Code gets a summary it adopts");
    const summaryPrompts = () => prompts().filter((e) => /Write a handover note for this conversation\.|^That was not the handover note\./.test(e.prompt ?? ""));
    assert.equal(summaryPrompts().length, 2, "the summary request, then once more for the note alone");
    assert.equal(new Set(summaryPrompts().map((e) => e.sessionId)).size, 1, "both in the one throwaway session");
    assert.ok(summaryPrompts().every((e) => e.sessionId !== agySession), "never in the conversation's session while its turn holds it");
    assert.ok(pool.compactOwed.has(MAIN));
    // The same compaction again while the card is still out: the summary already given, agy not run.
    const again = await serve(adapter, compactJson, { session: "s-1", compaction: true });
    assert.equal(again.status, 200, again.text);
    assert.match(again.outcome.note!, /agy not run/);
    assert.equal(answer(again.text), answer(compact.text));
    assert.equal(summaryPrompts().length, 2, "no second summary");
    // The turn goes on and ends; agy's owed /compact runs once, in its own session.
    let messages: unknown[] = [user(SUMMARY), cardMessage(card.text), shown(card.text)];
    let last = await serve(adapter, request(cwd, messages));
    for (let i = 0; i < 6 && stopReason(last.text) === "tool_use"; i++) {
      assert.ok(contextOf(recorded(last.text)) < 20_000, JSON.stringify(recorded(last.text)));
      messages = [...messages, cardMessage(last.text), shown(last.text)];
      last = await serve(adapter, request(cwd, messages));
    }
    assert.equal(stopReason(last.text), "end_turn", last.text);
    const compacts = prompts().filter((e) => e.prompt === "/compact");
    assert.equal(compacts.length, 1, "agy's owed /compact ran once");
    assert.equal(compacts[0]!.sessionId, agySession);
  } finally {
    await pool.close();
  }
});

test("a summary that never holds a <summary> block owes nothing: Claude Code refuses it and keeps the whole conversation, so agy's context is not compacted for it", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const first = user("task list then build");
    const card = await serve(adapter, request(cwd, [first]));
    assert.equal(stopReason(card.text), "tool_use", card.text);
    fs.writeFileSync(path.join(state, "summary-works"), "");
    const compact = await serve(adapter, request(cwd, [first, cardMessage(card.text), shown(card.text), user(COMPACT_INSTRUCTION)]), { session: "s-1", compaction: true });
    fs.rmSync(path.join(state, "summary-works"));
    assert.doesNotMatch(answer(compact.text), /<summary>/);
    assert.equal(pool.compactOwed.has(MAIN), false, "no summary Claude Code adopts, so no /compact owed");
    // The turn goes on to its end: no /compact runs in agy's session.
    let messages: unknown[] = [first, cardMessage(card.text), shown(card.text)];
    let last = await serve(adapter, request(cwd, messages));
    for (let i = 0; i < 6 && stopReason(last.text) === "tool_use"; i++) {
      messages = [...messages, cardMessage(last.text), shown(last.text)];
      last = await serve(adapter, request(cwd, messages));
    }
    assert.equal(stopReason(last.text), "end_turn", last.text);
    assert.equal(prompts().filter((e) => e.prompt === "/compact").length, 0);
  } finally {
    delete process.env.RIPPLE_TEST_AGY_REQUIRE_LOGIN;
    await pool.close();
  }
});

test("a compaction while the same card is out whose summary prompt differs (the person's instruction files changed meanwhile) is no repeat: it gets a summary of its own, not the older one", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const first = user("task list then build");
    const card = await serve(adapter, request(cwd, [first]));
    assert.equal(stopReason(card.text), "tool_use", card.text);
    // The same turns every time; only the instruction file the first message carries differs (as a worker's
    // report that arrived meanwhile would change what the transcript tells, but not the turns).
    const withFile = (rule: string) => ({ role: "user", content: [{ type: "text", text: `<system-reminder>Contents of /tmp/project/CLAUDE.md:\n\n${rule}</system-reminder>` }, { type: "text", text: "task list then build" }] });
    const compactWith = (rule: string) => request(cwd, [withFile(rule), cardMessage(card.text), shown(card.text), user(COMPACT_INSTRUCTION)]);
    const summaryPrompts = () => prompts().filter((e) => /Write a handover note for this conversation\./.test(e.prompt ?? ""));
    const one = await serve(adapter, compactWith("Rule A"), { session: "s-1", compaction: true });
    assert.equal(one.status, 200, one.text);
    assert.equal(summaryPrompts().length, 1);
    // Exactly the same compaction again: the summary already given, agy not run.
    const same = await serve(adapter, compactWith("Rule A"), { session: "s-1", compaction: true });
    assert.match(same.outcome.note!, /agy not run/);
    assert.equal(summaryPrompts().length, 1);
    // The same turns, another prompt: agy writes it.
    const other = await serve(adapter, compactWith("Rule B"), { session: "s-1", compaction: true });
    assert.equal(other.status, 200, other.text);
    assert.doesNotMatch(other.outcome.note!, /agy not run/);
    assert.equal(summaryPrompts().length, 2, "a new summary for a compaction that differs");
    assert.match(summaryPrompts().at(-1)!.prompt!, /Rule B/);
  } finally {
    await pool.close();
  }
});

test("a first summary attempt that opens <summary> and never closes it is not joined to the second: Claude Code gets exactly one well-formed summary", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const first = user("task list then build");
    const card = await serve(adapter, request(cwd, [first]));
    assert.equal(stopReason(card.text), "tool_use", card.text);
    fs.writeFileSync(path.join(state, "summary-unclosed-first"), "");
    const compact = await serve(adapter, request(cwd, [first, cardMessage(card.text), shown(card.text), user(COMPACT_INSTRUCTION)]), { session: "s-1", compaction: true });
    assert.equal(compact.status, 200, compact.text);
    const text = answer(compact.text);
    assert.equal((text.match(/<summary>/g) ?? []).length, 1, text);
    assert.equal((text.match(/<\/summary>/g) ?? []).length, 1, text);
    assert.match(text, /^\s*<summary>\nThe handover note\.\n<\/summary>/);
    assert.doesNotMatch(text, /Half a note|Starting the note/, "nothing of the first attempt reaches Claude Code");
    assert.ok(pool.compactOwed.has(MAIN), "the second attempt is the summary Claude Code adopts");
  } finally {
    await pool.close();
  }
});
