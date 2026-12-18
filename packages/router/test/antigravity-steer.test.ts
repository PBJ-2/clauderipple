// The person's mid-turn messages on an Antigravity agent turn (ARCHITECTURE §4d-iii "Steering"):
// steer points, Claude Code's "send now" resend, and what reaches agy of them. Driven against the
// scripted ACP agent in plain mode (fixtures/agy-acp.mjs), which models agy 1.5.28's steering as
// measured on 2026-12-10. The real CLI is never run here.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AgyPool, AntigravityAgentAdapter, sendNowTask, WorkerBridge, type AgentRequest, type AgentTimings } from "../src/providers/antigravity-cli/index.ts";
import { isRouterToolId, isSteerToolId, STEER_TOOL } from "../src/providers/antigravity-cli/cards.ts";
import { BindingStore, bindingsFile, conversationKey } from "../src/providers/antigravity-cli/bindings.ts";
import { addedAfter, cutOf, digestTurns, historyOf, personText, queuedWords, shownHistory, userText, withQueuedNotes } from "../src/providers/antigravity-cli/transcript.ts";
import { Logger } from "../src/log.ts";
import { installFakeAgy } from "./fixtures/fake-agy.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cr-agy-steer-"));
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

type LogEntry = { pid: number; method?: string; sessionId?: string; prompt?: string; images?: number; steered?: string; steerRejected?: string; violation?: string };
const agyLog = (): LogEntry[] => fs.existsSync(path.join(state, "log.jsonl")) ? fs.readFileSync(path.join(state, "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as LogEntry) : [];
const prompts = (): LogEntry[] => agyLog().filter((e) => e.prompt !== undefined);

function workdir(): string {
  const dir = path.join(root, `work-${++counter}`);
  fs.mkdirSync(dir);
  return dir;
}

const FAST: Partial<AgentTimings> = { holdMs: 5_000, pingMs: 1_000, settleMs: 400, watchdogMs: 5_000, idleMs: 60_000, maxIdle: 8, steerMs: 5_000, sendNowMs: 3_000 };
const log = new Logger(null, 1e6, 1, false);

function rig(timings: Partial<AgentTimings> = {}, workers?: WorkerBridge) {
  const full = { ...FAST, ...timings };
  const store = new BindingStore(bindingsFile(home));
  const pool = new AgyPool(store, { idleMs: full.idleMs!, maxIdle: full.maxIdle! });
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: [{ id: "agy-gemini-4-neon" }] }, log, pool, { timings: full, conversations: conversationsDir, ...(workers ? { workers } : {}) });
  return { adapter, pool, store };
}

const MAIN = conversationKey("agy", "main\0s-1");
const ASK_TOOL_DEF = { name: "AskUserQuestion", description: "Ask the user", input_schema: { type: "object" } };
const TODO_TOOL_DEF = { name: "TodoWrite", description: "Todos", input_schema: { type: "object" } };

function request(cwd: string, messages: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "agy-gemini-4-neon",
    max_tokens: 32000,
    stream: true,
    system: [{ type: "text", text: "You are Claude Code. SECRET-SYSTEM-PROMPT." }, { type: "text", text: `# Environment\n - Primary working directory: ${cwd}\n - Is a git repository: false` }],
    tools: [{ name: "SECRET_TOOL_DEFINITION", input_schema: { type: "object" } }, ASK_TOOL_DEF, TODO_TOOL_DEF],
    messages,
    ...extra,
  };
}

type Outcome = Awaited<ReturnType<AntigravityAgentAdapter["handle"]>>;
type Served = { status: number; text: string; outcome: Outcome };

async function serve(adapter: AntigravityAgentAdapter, json: Record<string, unknown>, opts: { who?: AgentRequest; abortAfterMs?: number; abortWhen?: () => boolean; abortDelayMs?: number; onStarted?: () => void } = {}): Promise<Served> {
  let outcome!: Outcome;
  let done!: () => void;
  const handled = new Promise<void>((r) => { done = r; });
  const server = http.createServer((req, res) => {
    req.resume();
    void adapter.handle(res, "/v1/messages", json, String(json.model), undefined, opts.who ?? { session: "s-1" }).then((o) => {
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
    // The client leaves once `abortWhen` holds, not after a fixed time: the scripted agy takes far longer
    // than a Mac's 100 ms to start on a Windows runner.
    if (opts.abortWhen) {
      void (async () => { await waitFor(opts.abortWhen!, 15_000).catch(() => {}); setTimeout(() => controller.abort(), opts.abortDelayMs ?? 0); })();
    }
    let status = 0;
    let text = "";
    try {
      const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: "POST", body: "{}", signal: controller.signal });
      status = response.status;
      opts.onStarted?.();
      text = await response.text();
    } catch { /* aborted on purpose */ }
    await handled;
    return { status, text, outcome };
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
/** The usage a response reports to Claude Code (its message_delta). */
const usageOf = (text: string): { input_tokens: number; cache_read_input_tokens: number; output_tokens: number } =>
  frames(text).find((f) => f.event === "message_delta")?.data.usage as { input_tokens: number; cache_read_input_tokens: number; output_tokens: number };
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
const user = (text: string) => ({ role: "user", content: [{ type: "text", text: "<system-reminder>CLAUDE.md here</system-reminder>" }, { type: "text", text }] });
const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const IMAGE = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" } };

// Claude Code's own wrapper around a mid-turn message (measured 2026-12-10, Claude Code 2.1.335 and 2.1.339).
const CLAUDE_TAIL = "This is how Claude Code surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a separate conversation turn. Address the message above as you continue this turn.";
const wrapped = (words: string): string => `<system-reminder>\nThe user sent a new message while you were working:\n${words}\n\n${CLAUDE_TAIL}\n</system-reminder>`;
/** A steer point's result as Claude Code sends it: text only, the message inside the result's content. */
const steerResult = (id: string, words: string) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: `ok\n\n${wrapped(words)}` }] });
/** With an image: the result, the wrapper as a text block, the image after it. */
const steerResultImage = (id: string, words: string) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }, { type: "text", text: wrapped(words) }, IMAGE] });
// The bare form Claude Code 2.1.339 sends for an agy model (measured 2026-12-10 through the repo proxy and real agy): no reminder tags, a text block of its own after the result.
const bare = (words: string): string => `The user sent a new message while you were working:\n${words}\n\n${CLAUDE_TAIL}`;
const steerResultBare = (id: string, words: string, image = false) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }, { type: "text", text: bare(words), cache_control: { type: "ephemeral" } }, ...(image ? [IMAGE] : [])] });

/** None of Claude Code's own words, nor the do-nothing tool's result, ever reach agy. */
function assertNoClaudeText(): void {
  for (const entry of agyLog()) {
    const said = JSON.stringify([entry.prompt ?? "", entry.steered ?? ""]);
    assert.ok(!/while you were working:|surfaces messages|Claude Code|system-reminder|"ok\b/.test(said), `agy was told Claude Code's text: ${said}`);
  }
  assert.ok(!agyLog().some((e) => e.violation));
}

/** The client of a cold turn leaves a moment after agy has the prompt (starting the scripted agy takes longer on Windows than any fixed wait). */
const afterPrompt = { abortWhen: () => agyLog().some((e) => e.prompt !== undefined), abortDelayMs: 200 };

const waitFor = async (check: () => boolean, ms = 3_000): Promise<void> => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
};

/** Serve a "slow" turn whose agy keeps working, and signal a mid-turn message once it streams: its steer point response. */
async function steerPoint(adapter: AntigravityAgentAdapter, pool: AgyPool, cwd: string, first = user("slow")): Promise<{ point: Served; id: string; messages: unknown[] }> {
  const point = await serve(adapter, request(cwd, [first]), { onStarted: () => { setTimeout(() => assert.equal(pool.steerSignal(MAIN), true), 100); } });
  assert.equal(stopReason(point.text), "tool_use", point.text);
  const uses = toolUses(point.text);
  assert.equal(uses.length, 1);
  assert.equal(uses[0]!.name, STEER_TOOL);
  assert.ok(isSteerToolId(uses[0]!.id) && isRouterToolId(uses[0]!.id));
  assert.match(point.outcome.note!, /a steer point for the person's queued message sent/);
  return { point, id: uses[0]!.id, messages: [first, cardMessage(point.text)] };
}

test("a steer signal naming an earlier Claude Code turn opens no steer point in the running one; one naming it does", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    let late: boolean | undefined;
    // The turn streams for 300 ms; the signal of the turn before it arrives 100 ms in.
    const quiet = await serve(adapter, request(cwd, [user("turn env")]), { who: { session: "s-1", turnId: "turn-2" }, onStarted: () => { setTimeout(() => { late = pool.steerSignal(MAIN, "turn-1"); }, 100); } });
    assert.equal(late, false, "the late signal is not this turn's");
    assert.equal(stopReason(quiet.text), "end_turn", quiet.text);
    assert.deepEqual(toolUses(quiet.text), []);
    let heard: boolean | undefined;
    const point = await serve(adapter, request(cwd, [user("turn env"), assistant(answer(quiet.text)), user("slow")]), { who: { session: "s-1", turnId: "turn-3" }, onStarted: () => { setTimeout(() => { heard = pool.steerSignal(MAIN, "turn-3"); }, 100); } });
    assert.equal(heard, true);
    assert.equal(stopReason(point.text), "tool_use", point.text);
  } finally {
    await pool.close();
  }
});

// ---- Units -------------------------------------------------------------------------------------

test("only the person's words between Claude Code's fixed sentences are read, and an unclosed wrapper reads as nothing", () => {
  assert.deepEqual(queuedWords([steerResult("toolu_agys_1", "also check b")]), { text: "also check b", images: [] });
  const image = queuedWords([steerResultImage("toolu_agys_1", "look at this")]);
  assert.equal(image?.text, "look at this");
  assert.equal(image?.images.length, 1);
  assert.equal(queuedWords([{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_agys_1", content: "ok\n\n<system-reminder>\nThe user sent a new message while you were working:\nhalf a wrapper\n</system-reminder>" }] }]), undefined);
  assert.equal(queuedWords([{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_agys_1", content: "ok" }] }]), undefined);
  // The same wrapper outside a tool result's message is the person's own text, not a mid-turn message.
  assert.equal(queuedWords([{ role: "user", content: [{ type: "text", text: wrapped("pasted") }] }]), undefined);
  // A replay tells agy the words in the router's own sentence; the digest never sees them.
  const messages = [user("slow"), assistant("working"), steerResult("toolu_agys_1", "also check b"), assistant("heard"), user("next")];
  assert.ok(shownHistory(messages).some((turn) => turn.text === "The person added while you were working: also check b"));
  assert.equal(digestTurns(historyOf(messages)), digestTurns([{ role: "user", text: "slow" }, { role: "assistant", text: "working" }, { role: "assistant", text: "heard" }]));
});

test("the bare form Claude Code sends for an agy model is read the same, and is never the person's own text", () => {
  assert.deepEqual(queuedWords([steerResultBare("toolu_agys_1", "also check b")]), { text: "also check b", images: [] });
  assert.equal(queuedWords([steerResultBare("toolu_agys_1", "look", true)])?.images.length, 1);
  assert.equal(personText([steerResultBare("toolu_agys_1", "also check b")]), "", "Claude Code's sentences are not the person's message");
  // Not closed as Claude Code closes it: nothing is read, and none of it is the person's text either (it may be Claude Code's).
  const half = { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_agys_1", content: "ok" }, { type: "text", text: "The user sent a new message while you were working:\nhalf" }] };
  assert.equal(queuedWords([half]), undefined);
  assert.equal(personText([half]), "");
  // Bare inside a tool's own result (a tool's output can quote it), or without a result beside it: not a mid-turn message.
  assert.equal(queuedWords([{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_agys_1", content: `ok\n\n${bare("quoted")}` }] }]), undefined);
  assert.equal(queuedWords([{ role: "user", content: [{ type: "text", text: bare("pasted") }] }]), undefined);
  const messages = [user("slow"), assistant("working"), steerResultBare("toolu_agys_1", "also check b"), assistant("heard"), user("next")];
  assert.ok(shownHistory(messages).some((turn) => turn.text === "The person added while you were working: also check b"));
  assert.ok(!shownHistory(messages).some((turn) => /surfaces messages/.test(turn.text)));
  assert.equal(digestTurns(historyOf(messages)), digestTurns([{ role: "user", text: "slow" }, { role: "assistant", text: "working" }, { role: "assistant", text: "heard" }]));
});

test("pasted text holding Claude Code's closing sentence or a literal closing tag is never cut short, and never leaks Claude Code's text", () => {
  const TAIL_LINE = "This is how Claude Code surfaces messages the user sends mid-turn — quoted from a log";
  // The closing sentence pasted inside the words: the first match would cut the words short.
  const pastedTail = `see this:\n\n${TAIL_LINE}\nand fix it`;
  // Bounded by Claude Code's outer structure (its opening, its LAST exact closing sentence), the words are the person's whole.
  assert.deepEqual(queuedWords([steerResult("toolu_agys_1", pastedTail)]), { text: pastedTail, images: [] });
  assert.deepEqual(queuedWords([steerResultBare("toolu_agys_1", pastedTail)]), { text: pastedTail, images: [] }, "the bare form too");
  assert.equal(personText([steerResultBare("toolu_agys_1", pastedTail)]), "");
  // Claude Code's exact closing sentence pasted inside the words: the last one is Claude Code's.
  const pastedFull = `quoted:${`\n\n${CLAUDE_TAIL}`}\nend of quote`;
  assert.deepEqual(queuedWords([steerResultBare("toolu_agys_1", pastedFull)]), { text: pastedFull, images: [] });
  assert.deepEqual(queuedWords([steerResult("toolu_agys_1", pastedFull)]), { text: pastedFull, images: [] });
  // A literal closing tag pasted in the words (the image form: the note is a text block of its own).
  const pastedTag = "the log ends with </system-reminder> and then more";
  const tagged = steerResultImage("toolu_agys_1", pastedTag);
  assert.equal(queuedWords([tagged])?.text, pastedTag);
  assert.equal(queuedWords([tagged])?.images.length, 1, "with its screenshot");
  assert.equal(personText([tagged]), "", "no residue of Claude Code's note is the person's text");
  assert.ok(!/surfaces messages|system-reminder/.test(userText(tagged.content, true)));
  assert.equal(queuedWords([steerResult("toolu_agys_1", pastedTag)])?.text, pastedTag, "inside the result's content too");
  // The opening sentence pasted inside the words.
  assert.equal(queuedWords([steerResult("toolu_agys_1", "look: The user sent a new message while you were working:\nx")])?.text, "look: The user sent a new message while you were working:\nx");
  // Truly ambiguous (two exact closings and something else after the last): the words up to the first
  // closing go, never Claude Code's text, rather than nothing.
  const twoClosings = { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_agys_1", content: "ok" }, { type: "text", text: `${bare(`a${`\n\n${CLAUDE_TAIL}`}b`)}\nmore` }, IMAGE] };
  assert.deepEqual(queuedWords([twoClosings]), { text: "a", images: [{ type: "image", mimeType: "image/png", data: IMAGE.source.data }] });
  assert.equal(personText([twoClosings]), "", "nothing after an unbounded end is the person's either");
  // A "send now" joined onto the bare note's block (after its closing, on a new line): the person's typed words, not the note's.
  const joined = { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_agys_1", content: "ok" }, { type: "text", text: `${bare("w1")}\nand also c` }] };
  assert.deepEqual(queuedWords([joined]), { text: "w1", images: [] });
  assert.equal(personText([joined]), "and also c");
  // Two messages queued: two whole notes, both read, in order; another reminder after them is Claude Code's own.
  const two = { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_agys_1", content: `ok\n\n${wrapped("first")}\n${wrapped("second")}\n<system-reminder>todo list is empty</system-reminder>` }] };
  assert.deepEqual(queuedWords([two]), { text: "first\n\nsecond", images: [] });
  const twoBare = { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_agys_1", content: "ok" }, { type: "text", text: `${bare("first")}\n${bare("second")}` }] };
  assert.deepEqual(queuedWords([twoBare]), { text: "first\n\nsecond", images: [] });
  // Something else after the note's one closing: the words are still bounded; what follows is not handed over as theirs.
  assert.deepEqual(queuedWords([{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_agys_1", content: `ok\n\n${wrapped("w")}\ntrailing words` }] }]), { text: "w", images: [] });
});

test("a \"send now\" resend is the cut message with the queued words joined on: as more blocks, or onto its last text", () => {
  const cut = cutOf([user("fix the bug")])!;
  assert.ok(cut.length === 1);
  assert.deepEqual(addedAfter(cut, [{ role: "user", content: [...user("fix the bug").content, { type: "text", text: "also b" }, IMAGE] }]), { text: "also b", images: [{ type: "image", mimeType: "image/png", data: IMAGE.source.data }] });
  assert.deepEqual(addedAfter(cut, [user("fix the bug\n\nalso b")]), { text: "also b", images: [] });
  assert.equal(addedAfter(cut, [user("fix the bug")]), undefined, "nothing added");
  assert.equal(addedAfter(cut, [user("fix the bus and more")]), undefined, "another message");
  assert.equal(addedAfter(cut, [{ role: "user", content: [...user("fix the bug").content, { type: "text", text: "[Request interrupted by user]" }, { type: "text", text: "b" }] }]), undefined, "an Esc, not a resend");
  assert.equal(cutOf([{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01abc", content: "x" }] }]), undefined, "another tool's result is never a cut message");
  // A steer point's result request is one: a second "send now" resends it with the new words joined on.
  const steered = cutOf([steerResult("toolu_agys_1", "x")])!;
  assert.deepEqual(addedAfter(steered, [{ role: "user", content: [...steerResult("toolu_agys_1", "x").content, { type: "text", text: "and c" }] }]), { text: "and c", images: [] });
  assert.equal(addedAfter(steered, [{ role: "user", content: [...steerResult("toolu_agys_1", "x").content, { type: "tool_result", tool_use_id: "toolu_agys_2", content: "ok" }] }]), undefined, "another result is no addition");
  assert.equal(addedAfter(steered, [{ role: "user", content: [...steerResult("toolu_agys_2", "x").content, { type: "text", text: "and c" }] }]), undefined, "another point's result");
  assert.match(sendNowTask("also b"), /^also b\n\n\(I sent this while you were working/);
});

// ---- Steer points ------------------------------------------------------------------------------

test("a mid-turn message opens a steer point; its result's words go to agy's running prompt, and the next turn continues warm", async () => {
  const { adapter, pool, store } = rig();
  const cwd = workdir();
  try {
    const { point, id, messages } = await steerPoint(adapter, pool, cwd);
    assert.equal(answer(point.text), "working");
    const result = steerResult(id, "also check b");
    const rest = await serve(adapter, request(cwd, [...messages, result]));
    assert.equal(stopReason(rest.text), "end_turn", rest.text);
    assert.equal(answer(rest.text), "heard: also check b");
    assert.deepEqual(agyLog().filter((e) => e.steered !== undefined).map((e) => e.steered), ["also check b"]);
    assert.equal(prompts().length, 2, "the task, then the steer into the same running turn");
    assert.equal(new Set(prompts().map((e) => e.sessionId)).size, 1);
    assert.match(rest.outcome.note!, /after a steer point/);
    // Both prompts' usage: the first ended at once with its own (10 in, 1 out), the steer's is 5 in, 2 out.
    assert.match(rest.outcome.note!, /in=15 cached=0 out=3/);
    assertNoClaudeText();
    assert.equal(pool.turns.size, 0);
    // The steered message is one more user entry in Claude Code's history: the digest matches it.
    const next = await serve(adapter, request(cwd, [...messages, result, assistant(answer(rest.text)), user("hello")]));
    assert.match(next.outcome.note!, /continuing warm session/);
    assert.notEqual(store.get(MAIN)?.historyDigest, null);
  } finally {
    await pool.close();
  }
});

test("the bare form (an agy model's): the words steer agy's running prompt, none of Claude Code's sentences reach it, and the next turn continues warm", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const { id, messages } = await steerPoint(adapter, pool, cwd);
    const result = steerResultBare(id, "also check b", true);
    const rest = await serve(adapter, request(cwd, [...messages, result]));
    assert.equal(stopReason(rest.text), "end_turn", rest.text);
    assert.equal(answer(rest.text), "heard: also check b +1 image(s)");
    assert.equal(prompts().length, 2, "the task, then the steer into the same running turn: no withdrawal");
    assert.equal(new Set(prompts().map((e) => e.sessionId)).size, 1);
    assertNoClaudeText();
    const next = await serve(adapter, request(cwd, [...messages, result, assistant(answer(rest.text)), user("hello")]));
    assert.match(next.outcome.note!, /continuing warm session/);
    assertNoClaudeText();
  } finally {
    await pool.close();
  }
});

test("usage: a steer's response reports the steer alone as fresh input, never the turn's prompt again", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const task = `${"x".repeat(800)}\nslow`;
    const { point, id, messages } = await steerPoint(adapter, pool, cwd, user(task));
    // The steer point's response handed agy the prompt: that is its fresh input (agy reports no context here).
    assert.equal(usageOf(point.text).input_tokens, Math.ceil(task.length / 4));
    const rest = await serve(adapter, request(cwd, [...messages, steerResult(id, "also check b")]));
    assert.equal(stopReason(rest.text), "end_turn", rest.text);
    const usage = usageOf(rest.text);
    assert.equal(usage.input_tokens, Math.ceil("also check b".length / 4), "only the steered words are new");
    // The conversation's size still counts both: the rest is told as a cache read.
    assert.equal(usage.input_tokens + usage.cache_read_input_tokens, Math.ceil(task.length / 4) + Math.ceil("also check b".length / 4));
  } finally {
    await pool.close();
  }
});

test("a mid-turn message with an image: the words and the image go to agy, and the next turn still continues warm", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const { id, messages } = await steerPoint(adapter, pool, cwd);
    const result = steerResultImage(id, "look at this");
    const rest = await serve(adapter, request(cwd, [...messages, result]));
    assert.equal(answer(rest.text), "heard: look at this +1 image(s)");
    assert.deepEqual(agyLog().filter((e) => e.steered !== undefined).map((e) => [e.steered, e.images]), [["look at this", 1]]);
    assertNoClaudeText();
    const next = await serve(adapter, request(cwd, [...messages, result, assistant(answer(rest.text)), user("hello")]));
    assert.match(next.outcome.note!, /continuing warm session/);
  } finally {
    await pool.close();
  }
});

test("a second message queued while the steer point is out opens another point once the first is delivered", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const { id, messages } = await steerPoint(adapter, pool, cwd);
    // The person queues another message after the point went out: it may be too late for that point's result.
    assert.equal(pool.steerSignal(MAIN), true);
    const first = steerResult(id, "still working");
    const again = await serve(adapter, request(cwd, [...messages, first]));
    assert.equal(stopReason(again.text), "tool_use", again.text);
    const [second] = toolUses(again.text);
    assert.equal(second?.name, STEER_TOOL);
    const rest = await serve(adapter, request(cwd, [...messages, first, cardMessage(again.text), steerResult(second!.id, "and c")]));
    assert.equal(stopReason(rest.text), "end_turn", rest.text);
    assert.deepEqual(agyLog().filter((e) => e.steered !== undefined).map((e) => e.steered), ["still working", "and c"]);
    assert.equal(new Set(prompts().map((e) => e.sessionId)).size, 1);
    assertNoClaudeText();
  } finally {
    await pool.close();
  }
});

test("a steer point whose result carries nothing readable hands agy nothing; the turn goes on", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const { id, messages } = await steerPoint(adapter, pool, cwd, user("tool then think"));
    const broken = { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok\n\n<system-reminder>\nThe user sent a new message while you were working:\nhalf\n</system-reminder>" }] };
    const rest = await serve(adapter, request(cwd, [...messages, broken]));
    assert.equal(stopReason(rest.text), "end_turn");
    assert.equal(agyLog().filter((e) => e.steered !== undefined).length, 0);
    assert.equal(prompts().length, 1);
    assertNoClaudeText();
  } finally {
    await pool.close();
  }
});

test("a pasted closing tag and a screenshot in a mid-turn message: agy gets the person's whole words and the image, none of Claude Code's text; a replay too", async () => {
  const { adapter, pool, store } = rig();
  const cwd = workdir();
  const PASTE = "the log ends with </system-reminder> and then more";
  try {
    const { id, messages } = await steerPoint(adapter, pool, cwd);
    const result = steerResultImage(id, PASTE);
    const rest = await serve(adapter, request(cwd, [...messages, result]));
    assert.equal(stopReason(rest.text), "end_turn", rest.text);
    assert.deepEqual(agyLog().filter((e) => e.steered !== undefined).map((e) => [e.steered, e.images]), [[PASTE, 1]]);
    assert.ok(!agyLog().some((e) => /while you were working:|surfaces messages|Claude Code|<system-reminder>/.test(`${e.prompt ?? ""}${e.steered ?? ""}`)));
    // A conversation told again (a record that cannot place it tells all of it, 2026-12-11) tells the words
    // and hands the screenshot again.
    store.update(MAIN, store.get(MAIN)!.agySessionId, { historyDigest: "lost", chain: undefined });
    const replayed = await serve(adapter, request(cwd, [...messages, result, assistant(answer(rest.text)), user("go on")]));
    assert.equal(stopReason(replayed.text), "end_turn", replayed.text);
    const told = prompts().at(-1)!;
    assert.match(told.prompt ?? "", /The person added while you were working: the log ends with <\/system-reminder> and then more/);
    assert.equal(told.images, 1);
  } finally {
    await pool.close();
  }
});

test("agy exits as the steer arrives: the result's resend resumes the session with the words, never a 409", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const { id, messages } = await steerPoint(adapter, pool, cwd);
    fs.writeFileSync(path.join(state, "exit-on-prompt"), "");
    const result = steerResult(id, "w1 words");
    const failed = await serve(adapter, request(cwd, [...messages, result]));
    assert.ok(!fs.existsSync(path.join(state, "exit-on-prompt")), "agy exited on the steer");
    // Claude Code sends the same request again (a retry): the steer never reached agy, so it is delivered now.
    const again = await serve(adapter, request(cwd, [...messages, result]));
    assert.notEqual(again.status, 409, `${again.status} ${again.text}`);
    assert.equal(stopReason(again.text), "end_turn", again.text);
    assert.ok(prompts().some((e) => (e.prompt ?? "").includes("w1 words") && e.steered === undefined), "the words reach the resumed agy as a prompt");
    assert.ok(failed.status !== 409);
    assertNoClaudeText();
  } finally {
    await pool.close();
  }
});

test("a cut after an image steer: Claude Code's resume continues the session warm, and a replay carries the image", async () => {
  const { adapter, pool, store } = rig();
  const cwd = workdir();
  try {
    const { id, messages } = await steerPoint(adapter, pool, cwd);
    const result = steerResultImage(id, "still working");
    const cut = await serve(adapter, request(cwd, [...messages, result]), { abortAfterMs: 400 });
    assert.equal(cut.outcome.status, 0);
    await waitFor(() => pool.turns.size === 0, 8_000);
    assert.equal(agyLog().filter((e) => e.steered !== undefined).at(-1)?.images, 1, "the image went with the steer");
    const resumeMsg = { role: "user", content: [{ type: "text", text: "Your response above was cut off mid-stream. Continue from where you left off." }] };
    const resumed = await serve(adapter, request(cwd, [...messages, result, assistant("still working"), resumeMsg]));
    assert.match(resumed.outcome.note!, /continuing warm session/, resumed.outcome.note);
    assert.ok(!prompts().some((e) => /^Earlier in this conversation/.test(e.prompt ?? "")), "no replay");
    // Told again (a record that cannot place the conversation tells all of it), agy still gets the image
    // the person sent mid-turn.
    store.update(MAIN, store.get(MAIN)!.agySessionId, { historyDigest: "lost", interrupted: undefined, cut: undefined, chain: undefined });
    const replayed = await serve(adapter, request(cwd, [...messages, result, assistant("still working"), user("go on")]));
    assert.equal(stopReason(replayed.text), "end_turn", replayed.text);
    const told = prompts().at(-1)!;
    assert.match(told.prompt ?? "", /^This conversation changed at a point your session cannot be matched to/);
    assert.match(told.prompt ?? "", /The person added while you were working: still working/);
    assert.equal(told.images, 1, "the steer's image is in the replay");
  } finally {
    await pool.close();
  }
});

test("Esc while the steered prompt runs cancels agy as before", async () => {
  const { adapter, pool, store } = rig();
  const cwd = workdir();
  try {
    const { id, messages } = await steerPoint(adapter, pool, cwd);
    const gone = await serve(adapter, request(cwd, [...messages, steerResult(id, "still working")]), { abortAfterMs: 300, onStarted: () => { void pool.steerStop(MAIN); } });
    assert.equal(gone.outcome.status, 0);
    assert.ok(agyLog().some((e) => e.method === "session/cancel"));
    await waitFor(() => pool.turns.size === 0);
    assert.equal(store.get(MAIN)?.historyDigest, null, "the cut turn's record claims nothing");
  } finally {
    await pool.close();
  }
});

test("a Stop while a steer point is out cancels agy at once, not at the point's deadline", async () => {
  const { adapter, pool, store } = rig({ steerMs: 30_000 });
  const cwd = workdir();
  try {
    const { point } = await steerPoint(adapter, pool, cwd);
    assert.equal(pool.questions.get(MAIN)?.steerPoint, true);
    const started = Date.now();
    assert.notEqual(pool.steerStop(MAIN), undefined, "the stop reached the open steer point");
    await waitFor(() => pool.turns.size === 0);
    assert.ok(Date.now() - started < 3_000, "no wait for the steer point's deadline");
    assert.ok(agyLog().some((e) => e.method === "session/cancel"));
    // Withdrawn as at its deadline: the conversation as Claude Code holds it continues the session.
    const next = await serve(adapter, request(cwd, [user("slow"), assistant(answer(point.text)), user("hello")]));
    assert.match(next.outcome.note!, /continuing warm session/, next.outcome.note);
    assert.notEqual(store.get(MAIN)?.historyDigest, null);
  } finally {
    await pool.close();
  }
});

test("a steer point Claude Code never answers is withdrawn after its wait and agy's turn cancelled", async () => {
  const { adapter, pool, store } = rig({ steerMs: 300 });
  const cwd = workdir();
  try {
    const { point } = await steerPoint(adapter, pool, cwd);
    await waitFor(() => pool.turns.size === 0);
    assert.ok(agyLog().some((e) => e.method === "session/cancel"));
    // Withdrawn like a task card: the conversation as Claude Code holds it continues the session.
    const next = await serve(adapter, request(cwd, [user("slow"), assistant(answer(point.text)), user("hello")]));
    assert.match(next.outcome.note!, /continuing warm session/, next.outcome.note);
    assert.notEqual(store.get(MAIN)?.historyDigest, null);
  } finally {
    await pool.close();
  }
});

test("agy refusing the steer while its prompt runs: the words go to agy once that prompt ends, in the same response", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  fs.writeFileSync(path.join(state, "reject-steer"), "");
  try {
    const { id, messages } = await steerPoint(adapter, pool, cwd);
    const rest = await serve(adapter, request(cwd, [...messages, steerResult(id, "also check b")]));
    assert.equal(stopReason(rest.text), "end_turn", rest.text);
    assert.match(answer(rest.text), /^ first prompt finished\.\{/);
    assert.deepEqual(agyLog().filter((e) => e.steerRejected !== undefined).map((e) => e.steerRejected), ["also check b"]);
    assert.deepEqual(prompts().map((e) => e.prompt), ["slow", "also check b", "also check b"], "refused, then prompted once the first ended");
    assertNoClaudeText();
  } finally {
    await pool.close();
  }
});

test("agy refusing the steer while an answer waits unread: the words reach the running prompt once agy next speaks, once", async () => {
  // 2026-12-15 13:40:31: a notification steered the moment the person's answer was written was refused ("the running
  // prompt is waiting for a permission or question answer") and held for the prompt's end, which a watchdog cut first.
  const { adapter, pool } = rig();
  const cwd = workdir();
  fs.writeFileSync(path.join(state, "reject-steer-once"), "");
  try {
    const { id, messages } = await steerPoint(adapter, pool, cwd);
    const rest = await serve(adapter, request(cwd, [...messages, steerResult(id, "also check b")]));
    assert.equal(stopReason(rest.text), "end_turn", rest.text);
    assert.deepEqual(agyLog().filter((e) => e.steerRejected !== undefined).map((e) => e.steerRejected), ["also check b"]);
    // Taken mid-prompt (a steer of the running prompt), not prompted after its end.
    assert.deepEqual(agyLog().filter((e) => e.steered !== undefined).map((e) => e.steered), ["also check b"]);
    assert.deepEqual(prompts().map((e) => e.prompt), ["slow", "also check b", "also check b"], "refused once, then taken once");
    assert.match(answer(rest.text), /\(answer read\)heard: also check b/);
    assertNoClaudeText();
  } finally {
    await pool.close();
  }
});

test("a task card's result with a mid-turn message: the card's result is booked and the words steer agy", async () => {
  const { adapter, pool } = rig({ taskCardGapMs: 0 });
  const cwd = workdir();
  try {
    // "task list then steer": agy stays at its last step until the steer reaches it (the plain "task list"
    // ended after a few timers, which a slow machine's second request could miss: it raced).
    const card = await serve(adapter, request(cwd, [user("task list then steer")]));
    const [use] = toolUses(card.text);
    assert.equal(use?.name, "TodoWrite");
    const result = { role: "user", content: [{ type: "tool_result", tool_use_id: use!.id, content: `Todos have been modified successfully.\n\n${wrapped("also check b")}` }] };
    const rest = await serve(adapter, request(cwd, [user("task list then steer"), cardMessage(card.text), result]));
    assert.equal(rest.status, 200);
    assert.deepEqual(agyLog().filter((e) => e.steered !== undefined).map((e) => e.steered), ["also check b"]);
    assert.match(answer(rest.text), /heard: also check b/);
    assertNoClaudeText();
    assert.equal(pool.questions.size, 0);
  } finally {
    await pool.close();
  }
});

test("agy's question answered with a mid-turn message beside it: agy gets the answer, then the words; refused, the words are a new message", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  const COLOR = "Which color should I use?";
  try {
    const card = await serve(adapter, request(cwd, [user("ask")]));
    const [use] = toolUses(card.text);
    assert.equal(use?.name, "AskUserQuestion");
    const result = { role: "user", content: [{ type: "tool_result", tool_use_id: use!.id, content: `Your questions have been answered: "${COLOR}"="blue". You can now continue with these answers in mind.\n\n${wrapped("and make it bold")}` }] };
    const rest = await serve(adapter, request(cwd, [user("ask"), cardMessage(card.text), result]));
    assert.equal(stopReason(rest.text), "end_turn", rest.text);
    // The answer reached agy's question first; the words then went into the same turn.
    const told = agyLog() as (LogEntry & { elicitation?: { action: string } })[];
    assert.deepEqual(told.filter((e) => "elicitation" in e).map((e) => e.elicitation?.action), ["accept"]);
    assert.equal(answer(rest.text), "heard: and make it bold");
    assertNoClaudeText();

    // A refused card with a mid-turn message: the card is withdrawn, and the words run as the person's next message.
    const before = [user("ask"), cardMessage(card.text), result, assistant(answer(rest.text)), user("ask")];
    const again = await serve(adapter, request(cwd, before));
    const [second] = toolUses(again.text);
    assert.equal(second?.name, "AskUserQuestion", again.text);
    const refused = { role: "user", content: [{ type: "tool_result", tool_use_id: second!.id, is_error: true, content: `The user doesn't want to proceed with this tool use.\n\n${wrapped("never mind, do c")}` }] };
    const next = await serve(adapter, request(cwd, [...before, cardMessage(again.text), refused]));
    assert.equal(next.status, 200);
    assert.equal(prompts().at(-1)!.prompt, "I closed your question without answering it.\n\nnever mind, do c", "the refusal in the router's words, then the person's");
    assert.match(next.outcome.note!, /continuing warm session/);
    assertNoClaudeText();
  } finally {
    await pool.close();
  }
});

test("a worker's turn opens no steer point: the mod's signal names the main conversation only", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const who = { session: "s-1", agentId: "worker-1", conversation: "w-1" };
    let heard: boolean | undefined;
    const done = await serve(adapter, request(cwd, [user("tool then think")]), { who, onStarted: () => { heard = pool.steerSignal(MAIN); } });
    assert.equal(heard, false, "no main turn runs to hear it");
    assert.equal(stopReason(done.text), "end_turn");
    assert.equal(toolUses(done.text).length, 0);
  } finally {
    await pool.close();
  }
});

// ---- "Send now" ---------------------------------------------------------------------------------

/** A message the person queued during the running turn whose steer point could not go out (an older router, a card open). */
const queuedEarlier = (pool: AgyPool): void => {
  (pool as unknown as { steers: Map<string, { at: number; count: number; covered: number }> }).steers.set(MAIN, { at: Date.now(), count: 1, covered: 1 });
};

test("a \"send now\" hold is not receipt: updated instruction files agy never took in are not recorded as heard (red-team round 2, 2026-12-11)", async () => {
  const { adapter, pool, store } = rig();
  const cwd = workdir();
  const files = (rule: string) => ({ role: "user", content: [{ type: "text", text: `<system-reminder>\nCodebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.\n\nContents of /work/app/CLAUDE.md (project instructions, checked into the codebase):\n\n${rule}\n</system-reminder>` }, { type: "text", text: "hello" }] });
  try {
    const one = await serve(adapter, request(cwd, [files("RULE: mango")], { stream: false }));
    assert.equal(one.status, 200, one.text);
    const heard = store.get(MAIN)?.instructions;
    assert.ok(heard, "the first turn's files are recorded");
    // The person edits the file; the next turn's agy says nothing before the client leaves with a message queued.
    const edited = files("RULE: papaya");
    setTimeout(() => queuedEarlier(pool), 150);
    const left = await serve(adapter, request(cwd, [edited, assistant("hi"), user("silent")]), afterPrompt);
    assert.match(left.outcome.note!, /waiting for Claude Code's "send now" resend/);
    assert.deepEqual(store.get(MAIN)?.instructions, heard, "held, not taken in: the record still holds what agy heard");
  } finally {
    await pool.close();
  }
});

test("\"send now\" while agy works: the resend's added words steer the same running prompt; no replay, no cancel", async () => {
  const { adapter, pool, store } = rig();
  const cwd = workdir();
  try {
    const left = await serve(adapter, request(cwd, [user("slow")]), { ...afterPrompt, onStarted: () => queuedEarlier(pool) });
    assert.equal(left.outcome.status, 0);
    assert.match(left.outcome.note!, /waiting for Claude Code's "send now" resend/);
    const merged = { role: "user", content: [...user("slow").content, { type: "text", text: "also do b" }] };
    const resent = await serve(adapter, request(cwd, [merged]));
    assert.equal(stopReason(resent.text), "end_turn", resent.text);
    assert.equal(answer(resent.text), "heard: also do b");
    assert.match(resent.outcome.note!, /after "send now"/);
    assert.ok(!agyLog().some((e) => e.method === "session/cancel"), "agy was never cancelled");
    assert.deepEqual(prompts().map((e) => e.prompt), ["slow", "also do b"]);
    assertNoClaudeText();
    const next = await serve(adapter, request(cwd, [merged, assistant(answer(resent.text)), user("hello")]));
    assert.match(next.outcome.note!, /continuing warm session/);
    assert.notEqual(store.get(MAIN)?.historyDigest, null);
  } finally {
    await pool.close();
  }
});

test("the person's message ends agy's wait for its workers at once: the workers run on and their reports come later as a message", async () => {
  const bridge = new WorkerBridge();
  const { adapter, pool } = rig({}, bridge);
  const cwd = workdir();
  const cancelled: string[] = [];
  const claimed: string[] = [];
  // The mod: claims each worker and leaves it running until the test finishes it.
  const mod = setInterval(() => {
    const polled = bridge.poll("s-1");
    cancelled.push(...polled.cancelled);
    for (const job of polled.jobs) if (bridge.claim(job.jobId, "s-1") === "claimed") claimed.push(job.jobId);
  }, 15);
  try {
    const { id, messages } = await steerPoint(adapter, pool, cwd, user("delegate workers then steer"));
    await waitFor(() => claimed.length === 2);
    const t0 = Date.now();
    const served = serve(adapter, request(cwd, [...messages, steerResult(id, "also check b")]), { abortAfterMs: 10_000 });
    const told = (): string[] => agyLog().map((e) => (e as { toolResult?: string }).toolResult).filter((t): t is string => !!t);
    const heard = await waitFor(() => agyLog().some((e) => (e as { steered?: string }).steered !== undefined), 5_000).then(() => true, () => false);
    assert.ok(heard && Date.now() - t0 < 3_000, `agy heard the person at once (${Date.now() - t0} ms), not after the wait's 150 s`);
    assert.equal(told().length, 1);
    assert.equal(told()[0]!.match(/status: running/g)?.length, 2, told()[0]);
    assert.match(told()[0]!, /The person has sent you a message; it comes next/);
    assert.doesNotMatch(told()[0]!, /wait_workers/);
    // agy answers the person and ends its turn; the workers were never touched and run on.
    const rest = await served;
    assert.equal(stopReason(rest.text), "end_turn", rest.text);
    assert.match(answer(rest.text), /heard: also check b/);
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(cancelled, []);
    // They finish now: their reports are the mod's notification to submit, one message for both.
    for (const job of claimed) assert.equal(bridge.complete(job, "s-1", { ok: true, status: "completed", text: `REPORT ${job}` }), true);
    const offered = bridge.poll("s-1").deliver;
    assert.ok(offered, "the reports are offered as a notification");
    for (const job of claimed) assert.match(offered.text, new RegExp(`REPORT ${job}`));
    assert.equal(new Set(prompts().map((e) => e.sessionId)).size, 1, "the words reached the same agy session");
  } finally {
    clearInterval(mod);
    await pool.close();
    bridge.close();
  }
});

test("\"send now\" keeps the turn's delegated workers: the hold does not cancel them, and the resent turn goes on with them", async () => {
  const bridge = new WorkerBridge();
  const { adapter, pool } = rig({ sendNowMs: 3_000 }, bridge);
  const cwd = workdir();
  let completed: boolean | undefined;
  const cancelled: string[] = [];
  const seen = new Set<string>();
  // The mod: claims the worker and finishes it 700 ms later, well after the client left and came back.
  const mod = setInterval(() => {
    const polled = bridge.poll("s-1");
    cancelled.push(...polled.cancelled);
    for (const job of polled.jobs) {
      if (seen.has(job.jobId) || bridge.claim(job.jobId, "s-1") !== "claimed") continue;
      seen.add(job.jobId);
      setTimeout(() => { completed = bridge.complete(job.jobId, "s-1", { ok: true, status: "completed", text: "WORKER_DONE" }); }, 700);
    }
  }, 15);
  try {
    queuedEarlier(pool);
    const first = user("delegate worker");
    const left = await serve(adapter, request(cwd, [first]), { abortWhen: () => seen.size > 0, abortDelayMs: 100 });
    assert.match(left.outcome.note!, /waiting for Claude Code's "send now" resend/);
    assert.equal(seen.size, 1, "the worker was running when the client left");
    assert.ok(bridge.hasInflight("s-1"), "the hold left the worker running");
    // The resend steers agy's running prompt, which keeps working; the worker finishes meanwhile.
    const merged = { role: "user", content: [...first.content, { type: "text", text: "still working" }] };
    await serve(adapter, request(cwd, [merged]), { abortAfterMs: 1_200 });
    assert.equal(completed, true, "the worker finished: it was never cancelled");
    assert.deepEqual(cancelled, []);
    // The person's words freed agy's wait; the worker ending after that is told into the running prompt
    // as a steer, in the router's words (2026-12-11), as Claude hears of a background agent's end.
    assert.deepEqual(agyLog().filter((e) => e.steered !== undefined).map((e) => e.steered), ["still working", "Worker 'Review patch' finished (completed): WORKER_DONE"]);
    assert.ok(!agyLog().some((e) => e.method === "session/cancel"), "agy was not cancelled by the resend");
    await waitFor(() => bridge.dueForSteer("s-1") === undefined);
    await pool.steerStop(MAIN);
    await waitFor(() => pool.turns.size === 0);
  } finally {
    clearInterval(mod);
    await pool.close();
    bridge.close();
  }
});

test("a second \"send now\" after a steer: the resent result request continues the running prompt with only what it added", async () => {
  const { adapter, pool, store } = rig();
  const cwd = workdir();
  try {
    const { id, messages } = await steerPoint(adapter, pool, cwd);
    const result = steerResult(id, "still working");
    // The person queues another message and presses "send now": Claude Code aborts the steer's result request...
    const left = await serve(adapter, request(cwd, [...messages, result]), { abortAfterMs: 300 });
    assert.match(left.outcome.note!, /waiting for Claude Code's "send now" resend/, left.outcome.note);
    // ...and sends it again with the new words joined on.
    const merged = { role: "user", content: [...result.content, { type: "text", text: "and also c" }] };
    const resent = await serve(adapter, request(cwd, [...messages, merged]));
    assert.equal(stopReason(resent.text), "end_turn", resent.text);
    assert.match(resent.outcome.note!, /after "send now"/);
    assert.deepEqual(agyLog().filter((e) => e.steered !== undefined).map((e) => e.steered), ["still working", "and also c"]);
    assert.equal(new Set(prompts().map((e) => e.sessionId)).size, 1, "one agy session");
    assert.ok(!agyLog().some((e) => e.method === "session/cancel"), "agy was never cancelled");
    assert.ok(!prompts().some((e) => /^Earlier in this conversation/.test(e.prompt ?? "")), "no replay");
    assertNoClaudeText();
    const next = await serve(adapter, request(cwd, [...messages, merged, assistant(answer(resent.text)), user("hello")]));
    assert.match(next.outcome.note!, /continuing warm session/, next.outcome.note);
    assert.notEqual(store.get(MAIN)?.historyDigest, null);
  } finally {
    await pool.close();
  }
});

test("\"send now\" while the steer point waits: the result with the new words joined on steers both, never a new message", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const { id, messages } = await steerPoint(adapter, pool, cwd);
    // The result request was aborted before the router had it; it comes once, with the new words joined on.
    const merged = { role: "user", content: [...steerResultBare(id, "w1").content, { type: "text", text: "and also c" }] };
    const rest = await serve(adapter, request(cwd, [...messages, merged]));
    assert.equal(stopReason(rest.text), "end_turn", rest.text);
    assert.deepEqual(agyLog().filter((e) => e.steered !== undefined).map((e) => e.steered), ["w1\n\nand also c"]);
    assert.equal(prompts().length, 2, "the task, then one steer: no withdrawal, no new message");
    assertNoClaudeText();
  } finally {
    await pool.close();
  }
});

test("Esc with a message queued: the mod's stop lets the held turn go at once, and agy is cancelled as before", async () => {
  const { adapter, pool, store } = rig({ sendNowMs: 10_000 });
  const cwd = workdir();
  try {
    const started = Date.now();
    await serve(adapter, request(cwd, [user("slow")]), { ...afterPrompt, onStarted: () => queuedEarlier(pool) });
    assert.equal(pool.questions.get(MAIN)?.held, true);
    await pool.steerStop(MAIN);
    await waitFor(() => pool.turns.size === 0);
    assert.ok(Date.now() - started < 5_000, "no wait for the grace");
    assert.ok(agyLog().some((e) => e.method === "session/cancel"));
    assert.equal(store.get(MAIN)?.historyDigest, null);
  } finally {
    await pool.close();
  }
});

test("a new message other than the resend lets the held turn go, and runs as before", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    await serve(adapter, request(cwd, [user("slow")]), { ...afterPrompt, onStarted: () => queuedEarlier(pool) });
    const other = await serve(adapter, request(cwd, [user("slow"), user("something else")]));
    assert.equal(other.status, 200);
    assert.ok(agyLog().some((e) => e.method === "session/cancel"));
    assert.equal(agyLog().filter((e) => e.steered !== undefined).length, 0);
  } finally {
    await pool.close();
  }
});

test("\"send now\" after the turn was cut: the same session continues with only the added words, never a replay", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    // No queued message known to the router (an older mod): the turn is cancelled as before.
    const left = await serve(adapter, request(cwd, [user("slow")]), afterPrompt);
    assert.equal(left.outcome.status, 0);
    await waitFor(() => pool.turns.size === 0);
    const merged = { role: "user", content: [...user("slow").content, { type: "text", text: "also do b" }, IMAGE] };
    const resent = await serve(adapter, request(cwd, [merged]));
    assert.equal(resent.status, 200, resent.text);
    assert.match(resent.outcome.note!, /"send now" resend of the interrupted turn/);
    const last = prompts().at(-1)!;
    assert.equal(last.prompt, sendNowTask("also do b"));
    assert.equal(last.images, 1);
    assert.equal(new Set(prompts().map((e) => e.sessionId)).size, 1, "the same agy session");
    assert.ok(!prompts().some((e) => /^Earlier in this conversation/.test(e.prompt ?? "")), "no replay");
    assertNoClaudeText();
  } finally {
    await pool.close();
  }
});

// ---- Red-team round 2 (2026-12-10) -------------------------------------------------------------

const RESUME_NOTE = { role: "user", content: [{ type: "text", text: "Your response above was cut off mid-stream. Continue from where you left off." }] };

test("a steer agy refused as busy, then the stream dropped: Claude Code's warm resume tells agy the words, not only \"resume\"", async () => {
  const { adapter, pool, store } = rig();
  const cwd = workdir();
  fs.writeFileSync(path.join(state, "reject-steer"), "");
  try {
    const { id, messages } = await steerPoint(adapter, pool, cwd);
    const result = steerResultImage(id, "also check b");
    // agy refuses the steer at once; the client leaves before the prompt it followed ends.
    await serve(adapter, request(cwd, [...messages, result]), { abortAfterMs: 100 });
    await pool.steerStop(MAIN);
    await waitFor(() => pool.turns.size === 0, 8_000);
    fs.rmSync(path.join(state, "reject-steer"), { force: true });
    assert.deepEqual(agyLog().filter((e) => e.steerRejected !== undefined).map((e) => e.steerRejected), ["also check b"]);
    assert.equal(prompts().filter((e) => e.prompt === "also check b").length, 1, "only the refused prompt: never prompted again before the cut");
    const resumed = await serve(adapter, request(cwd, [...messages, result, RESUME_NOTE]));
    assert.match(resumed.outcome.note!, /resuming the interrupted turn \(continuing warm session/, resumed.outcome.note);
    const told = prompts().at(-1)!;
    assert.match(told.prompt ?? "", /did not reach you before your turn was interrupted\): also check b/, told.prompt);
    assert.equal(told.images, 1, "with the steer's image");
    assertNoClaudeText();
    // Told once: the next resume after this turn tells it no more.
    assert.equal(store.get(MAIN)?.steerPending, undefined);
  } finally {
    await pool.close();
  }
});

test("a second \"send now\" joined onto the bare note's block after the first steer was received: continues the turn, never a 409", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const { id, messages } = await steerPoint(adapter, pool, cwd);
    const result = steerResultBare(id, "still working");
    const left = await serve(adapter, request(cwd, [...messages, result]), { abortAfterMs: 300 });
    assert.match(left.outcome.note!, /waiting for Claude Code's "send now" resend/, left.outcome.note);
    // Claude Code joins the new words onto the note's own text block, on a new line.
    const merged = { role: "user", content: [result.content[0], { ...result.content[1], text: `${(result.content[1] as { text: string }).text}\nand also c` }] };
    const resent = await serve(adapter, request(cwd, [...messages, merged]));
    assert.notEqual(resent.status, 409, resent.text);
    assert.equal(stopReason(resent.text), "end_turn", resent.text);
    assert.deepEqual(agyLog().filter((e) => e.steered !== undefined).map((e) => e.steered), ["still working", "and also c"]);
    assert.ok(!agyLog().some((e) => e.method === "session/cancel"), "agy was never cancelled");
    assertNoClaudeText();
  } finally {
    await pool.close();
  }
});

test("a second steer point opened before agy's refusal of the first steer was read: both messages still reach agy", async () => {
  const { adapter, pool } = rig({ watchdogMs: 3_000 });
  const cwd = workdir();
  fs.writeFileSync(path.join(state, "reject-steer"), "");
  try {
    const { id, messages } = await steerPoint(adapter, pool, cwd);
    // Another message is queued while the point is out: its signal is read before the refusal of the first steer.
    assert.equal(pool.steerSignal(MAIN), true);
    const first = steerResult(id, "w1 words");
    const again = await serve(adapter, request(cwd, [...messages, first]));
    assert.equal(stopReason(again.text), "tool_use", again.text);
    const [second] = toolUses(again.text);
    assert.equal(second?.name, STEER_TOOL);
    const rest = await serve(adapter, request(cwd, [...messages, first, cardMessage(again.text), steerResult(second!.id, "w2 words")]));
    assert.equal(stopReason(rest.text), "end_turn", rest.text);
    // Every prompt is logged, refused or not: each message is in more prompts than agy refused.
    const sent = prompts().map((e) => e.prompt ?? "");
    const rejected = agyLog().filter((e) => e.steerRejected !== undefined).map((e) => e.steerRejected ?? "");
    for (const words of ["w1 words", "w2 words"]) {
      assert.ok(sent.filter((p) => p.includes(words)).length > rejected.filter((p) => p.includes(words)).length, `${words} lost: ${JSON.stringify({ sent, rejected })}`);
    }
    // In order: w1 comes before w2 in the prompt that carries both, or in an earlier prompt.
    const firstTaken = (words: string): number => sent.findIndex((p, i) => p.includes(words) && sent.slice(0, i + 1).filter((q) => q.includes(words)).length > rejected.filter((q) => q.includes(words)).length);
    assert.ok(firstTaken("w1 words") >= 0 && firstTaken("w2 words") >= 0);
    assertNoClaudeText();
  } finally {
    await pool.close();
  }
});

test("a steer agy took and then failed: a later turn's first message does not mark it received", async () => {
  const { adapter, pool, store } = rig();
  const cwd = workdir();
  try {
    const { id, messages } = await steerPoint(adapter, pool, cwd);
    fs.writeFileSync(path.join(state, "fail-steer"), "");
    const result = steerResult(id, "also check b");
    const failed = await serve(adapter, request(cwd, [...messages, result]));
    assert.ok(failed.status >= 400 || /error/.test(failed.text), failed.text);
    assert.deepEqual(agyLog().filter((e) => (e as { steerFailed?: string }).steerFailed !== undefined).map((e) => (e as { steerFailed?: string }).steerFailed), ["also check b"]);
    await waitFor(() => pool.turns.size === 0);
    fs.rmSync(path.join(state, "fail-next"), { force: true });
    // The conversation goes on in the same agy session (Claude Code's resume note).
    const resumed = await serve(adapter, request(cwd, [...messages, result, RESUME_NOTE]));
    assert.equal(stopReason(resumed.text), "end_turn", resumed.text);
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(!(store.get(MAIN)?.answered ?? []).includes(id), "the failed steer's result was never recorded as received");
  } finally {
    await pool.close();
  }
});

test("an image-only \"send now\" while the steer point waits: the image goes to agy", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const { id, messages } = await steerPoint(adapter, pool, cwd);
    const merged = { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }, IMAGE] };
    const rest = await serve(adapter, request(cwd, [...messages, merged]));
    assert.equal(stopReason(rest.text), "end_turn", rest.text);
    assert.deepEqual(agyLog().filter((e) => e.steered !== undefined).map((e) => [e.steered, e.images]), [["", 1]]);
    assertNoClaudeText();
  } finally {
    await pool.close();
  }
});

test("a replay hands agy the screenshot an unwrapped \"send now\" delivered", async () => {
  const { adapter, pool, store } = rig();
  const cwd = workdir();
  try {
    await serve(adapter, request(cwd, [user("slow")]), { ...afterPrompt, onStarted: () => queuedEarlier(pool) });
    const merged = { role: "user", content: [...user("slow").content, { type: "text", text: "also do b" }, IMAGE] };
    const resent = await serve(adapter, request(cwd, [merged]));
    assert.equal(stopReason(resent.text), "end_turn", resent.text);
    assert.deepEqual(agyLog().filter((e) => e.steered !== undefined).map((e) => [e.steered, e.images]), [["also do b", 1]]);
    store.update(MAIN, store.get(MAIN)!.agySessionId, { historyDigest: "lost", chain: undefined });
    const replayed = await serve(adapter, request(cwd, [merged, assistant(answer(resent.text)), user("go on")]));
    assert.equal(stopReason(replayed.text), "end_turn", replayed.text);
    const told = prompts().at(-1)!;
    assert.match(told.prompt ?? "", /^This conversation changed at a point your session cannot be matched to/);
    assert.equal(told.images, 1, "the screenshot is in the replay");
  } finally {
    await pool.close();
  }
});

// ---- Red-team round 3 (2026-12-10) -------------------------------------------------------------

test("a steer agy refused as busy, then the stream dropped: Claude Code's retry of the steer point's result tells agy the words once", async () => {
  const { adapter, pool, store } = rig();
  const cwd = workdir();
  fs.writeFileSync(path.join(state, "reject-steer"), "");
  try {
    const { id, messages } = await steerPoint(adapter, pool, cwd);
    const result = steerResultImage(id, "also check b");
    await serve(adapter, request(cwd, [...messages, result]), { abortAfterMs: 100 });
    await pool.steerStop(MAIN);
    await waitFor(() => pool.turns.size === 0, 8_000);
    fs.rmSync(path.join(state, "reject-steer"), { force: true });
    assert.equal(store.get(MAIN)?.steerPending?.length, 1);
    // Claude Code never had an answer to that request: it sends the same result again.
    const retried = await serve(adapter, request(cwd, [...messages, result]));
    assert.equal(stopReason(retried.text), "end_turn", retried.text);
    const told = prompts().at(-1)!;
    assert.equal((told.prompt ?? "").split("also check b").length - 1, 1, `the words once: ${told.prompt}`);
    assert.equal(told.images, 1, "the screenshot once");
    assert.equal(new Set(prompts().map((e) => e.sessionId)).size, 1, "the same agy session");
    assertNoClaudeText();
    assert.equal(store.get(MAIN)?.steerPending, undefined);
  } finally {
    await pool.close();
  }
});

test("a steer agy took and then failed with an error that is not a busy refusal is never prompted again", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const { id, messages } = await steerPoint(adapter, pool, cwd);
    fs.writeFileSync(path.join(state, "fail-steer"), "");
    const failed = await serve(adapter, request(cwd, [...messages, steerResult(id, "also check b")]));
    assert.ok(failed.status >= 400 || /error/.test(failed.text), failed.text);
    await waitFor(() => pool.turns.size === 0);
    assert.equal(prompts().filter((e) => e.prompt === "also check b").length, 1, "agy had it once: never resent");
  } finally {
    await pool.close();
  }
});

test("a steer agy refused as busy just after its other prompt ended is still prompted again, once", async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const { id, messages } = await steerPoint(adapter, pool, cwd);
    fs.writeFileSync(path.join(state, "reject-steer-late"), "");
    const rest = await serve(adapter, request(cwd, [...messages, steerResult(id, "also check b")]));
    assert.equal(stopReason(rest.text), "end_turn", rest.text);
    assert.deepEqual(agyLog().filter((e) => e.steerRejected !== undefined).map((e) => e.steerRejected), ["also check b"]);
    assert.equal(prompts().filter((e) => e.prompt === "also check b").length, 2, "refused, then prompted again");
    assertNoClaudeText();
  } finally {
    await pool.close();
  }
});

test("two busy refusals around an accepted steer: the turn ends with the accepted steer's end, and every message reaches agy", async () => {
  const { adapter, pool } = rig({ watchdogMs: 3_000 });
  const cwd = workdir();
  // The first prompt runs on for 3 s after agy refuses a steer.
  fs.writeFileSync(path.join(state, "reject-steer"), "3000");
  try {
    const { id, messages } = await steerPoint(adapter, pool, cwd);
    // Refused (#2); its refusal is read before the next message's signal opens another point.
    // (Timed from the request: its response opens only with what it writes, the steer point.)
    const signals: boolean[] = [];
    const signalLater = (): void => { setTimeout(() => signals.push(pool.steerSignal(MAIN)), 300); };
    const first = steerResult(id, "w1 words");
    signalLater();
    const p2 = await serve(adapter, request(cwd, [...messages, first]));
    assert.equal(stopReason(p2.text), "tool_use", p2.text);
    const [second] = toolUses(p2.text);
    assert.equal(second?.name, STEER_TOOL);
    // agy takes the next steer, which carries w1 too; it keeps working ("still working").
    fs.rmSync(path.join(state, "reject-steer"));
    const history2 = [...messages, first, cardMessage(p2.text), steerResult(second!.id, "still working")];
    signalLater();
    const p3 = await serve(adapter, request(cwd, history2));
    assert.equal(stopReason(p3.text), "tool_use", p3.text);
    assert.deepEqual(signals, [true, true]);
    const [third] = toolUses(p3.text);
    assert.equal(third?.name, STEER_TOOL);
    // Refused again while the accepted steer runs; that prompt then ends on its own.
    fs.writeFileSync(path.join(state, "reject-steer"), "300");
    const rest = await serve(adapter, request(cwd, [...history2, cardMessage(p3.text), steerResult(third!.id, "w3 words")]));
    assert.equal(stopReason(rest.text), "end_turn", rest.text);
    assert.match(answer(rest.text), /first prompt finished\./);
    const sent = prompts().map((e) => e.prompt ?? "");
    const rejected = agyLog().filter((e) => e.steerRejected !== undefined).map((e) => e.steerRejected ?? "");
    for (const words of ["w1 words", "still working", "w3 words"]) {
      assert.ok(sent.filter((p) => p.includes(words)).length > rejected.filter((p) => p.includes(words)).length, `${words} lost: ${JSON.stringify({ sent, rejected })}`);
    }
    assertNoClaudeText();
  } finally {
    await pool.close();
  }
});

test("a notification of a worker the bridge delegated, reaching the chat, is told to agy, never dropped as given (red-team 2026-12-11)", async () => {
  const bridge = new WorkerBridge();
  const { adapter, pool } = rig({}, bridge);
  const cwd = workdir();
  try {
    const first = await serve(adapter, request(cwd, [user("hello")]));
    assert.equal(first.status, 200, first.text);
    // The bridge ran a worker as agent ag-bridged and agy had its report.
    bridge.poll("s-1");
    const { jobId } = bridge.start("s-1", { description: "Build APK", task: "Build it" }, new AbortController().signal);
    assert.equal(bridge.claim(jobId, "s-1", { agentId: "ag-bridged" }), "claimed");
    assert.equal(bridge.complete(jobId, "s-1", { ok: true, status: "completed", text: "Waiting.", agentId: "ag-bridged" }), true);
    bridge.delivered("s-1", [jobId]);
    // The mod had forgotten it (its cap), so its later report reached the chat as Claude Code's notification.
    const before = prompts().length;
    const leaked = { role: "system", content: [{ type: "text", text: "<task-notification>\n<task-id>ag-bridged</task-id>\n<status>completed</status>\n<summary>Agent \"Build APK\" finished</summary>\n<result>APK built.</result>\n</task-notification>" }] };
    const second = await serve(adapter, request(cwd, [user("hello"), assistant(answer(first.text)), leaked]));
    assert.equal(second.status, 200, second.text);
    assert.equal(prompts().length, before + 1, "agy is told it");
    assert.match(prompts().at(-1)!.prompt!, /APK built\./);
  } finally {
    await pool.close();
    bridge.close();
  }
});

test('desktop SDK system notes after a steer result reach the running agent in order and remain in replay', async () => {
  const { adapter, pool } = rig();
  const cwd = workdir();
  try {
    const { id, messages } = await steerPoint(adapter, pool, cwd);
    const result = { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] };
    const system = { role: 'system', content: [{ type: 'text', text: `${bare('one')}\n\n${bare('two')}` }, { type: 'text', text: 'PRIVATE SYSTEM TEXT' }] };
    const rows = [...messages, result, system];
    const rest = await serve(adapter, request(cwd, rows));
    assert.equal(answer(rest.text), 'heard: one\n\ntwo');
    assert.deepEqual(agyLog().filter(e => e.steered !== undefined).map(e => e.steered), ['one\n\ntwo']);
    assert.equal(result.content.length, 1);
    assert.equal(system.content.length, 2);
    const again = [...rows, assistant(answer(rest.text)), user('hello')];
    const replay = shownHistory(withQueuedNotes(again));
    assert.equal(replay.filter(t => t.text.includes('The person added while you were working: one\n\ntwo')).length, 1);
    assert.doesNotMatch(JSON.stringify(replay), /PRIVATE SYSTEM TEXT/);
    const next = await serve(adapter, request(cwd, again));
    assert.match(next.outcome.note!, /continuing warm session/);
    assert.equal(new Set(prompts().map(e => e.sessionId)).size, 1);
    assertNoClaudeText();
  } finally { await pool.close(); }
});

test('system text is not a steer without an adjacent router result and a complete, standalone SDK note', () => {
  const result = (id: string) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] });
  const system = (text: string) => ({ role: 'system', content: [{ type: 'text', text }] });
  const r = result('toolu_agys_1');
  const note = system(bare('not a task'));
  for (const rows of [[user('hello'), note], [result('toolu_other'), note], [r, assistant('next'), note],
    [r, system('quoted: ' + bare('x'))], [r, system(bare('x') + '\nextra instructions')], [r, system(bare('x').slice(0, -1))]]) {
    assert.equal(withQueuedNotes(rows), rows);
    assert.equal(queuedWords(withQueuedNotes(rows)), undefined);
  }
});
