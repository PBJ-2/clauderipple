// What the phone's first screen says of a session without opening it (SessionSummary.board, boardV1).
import test from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { boardApproval, boardEnd, boardResult, BOARD_LIMITS, type BoardRequest } from "../src/board.ts";
import { clientFeatures, clientSessions } from "../src/client-compat.ts";
import type { DesktopProcess } from "../src/desktop.ts";
import { PermissionQueue } from "../src/permissions.ts";
import { APPROVAL_FRESH_MS } from "../src/mod-approval.ts";
import { ActivityStore } from "../src/activity-projection.ts";
import { pushContent } from "../src/push-content.ts";
import { APP_VIEW, type SessionBoard, type SessionSummary } from "../src/protocol.ts";
import { Sessions, type CanUseTool, type QueryFn, type SessionsOptions } from "../src/sessions.ts";
import { BridgeClient } from "../src/bridge-client.ts";
import { AppSessionDirectory } from "../src/app-session-directory.ts";
import type { AppDirectoryRow } from "../src/protocol.ts";
import { claudeAppData } from "./app-data.ts";
import { approval, bridgeFixture, bridgeId, environmentSession, line, tick } from "./bridge-fixture.ts";

// ---- the shaping --------------------------------------------------------------------------------

const ask = (tool: string, input: unknown, extra: Partial<BoardRequest> = {}): BoardRequest => ({ id: "p1", tool, summary: "one line", input, ...extra });
const shape = (tool: string, input: unknown) => boardApproval([ask(tool, input)])!;

test("each kind of request: a command, a question by its text, a plan, a session offer nobody can answer here", () => {
  assert.deepEqual(shape("Bash", { command: "npm test", description: "Run  the\ntests", timeout: 1000, run_in_background: true }),
    { id: "p1", tool: "Bash", kind: "tool", title: "Run the tests", detail: "npm test", whole: true, more: 0 });
  assert.deepEqual(shape("AskUserQuestion", { questions: [{ question: "Which one?" }, { question: "And then?" }] }),
    { id: "p1", tool: "AskUserQuestion", kind: "question", title: "Which one?", whole: false, more: 0 });
  assert.deepEqual(shape("AskUserQuestion", { questions: "broken" }), { id: "p1", tool: "AskUserQuestion", kind: "question", whole: false, more: 0 });
  assert.deepEqual(shape("ExitPlanMode", { plan: "1. Do it" }), { id: "p1", tool: "ExitPlanMode", kind: "plan", whole: false, more: 0 });
  const offer = boardApproval([ask("mcp__ccd_session__start_session", { initiation: "offer", title: "Next task" }, { summary: "Next task", atComputer: true })]);
  assert.deepEqual(offer, { id: "p1", tool: "mcp__ccd_session__start_session", kind: "question", title: "Next task", whole: false, more: 0 });
});

test("whole: exactly the inputs whose one field is all the person approves", () => {
  for (const [tool, input, detail] of [
    ["Bash", { command: "a\n\tb" }, "a\n\tb"],
    ["Bash", { command: "x".repeat(BOARD_LIMITS.detail) }, "x".repeat(BOARD_LIMITS.detail)],
    ["Bash", { command: Array(12).fill("x").join("\n") }, Array(12).fill("x").join("\n")],
    ["Bash", { command: "echo 한글 \u{1F600}" }, "echo 한글 \u{1F600}"],
    ["PowerShell", { command: "Get-ChildItem", description: "List files" }, "Get-ChildItem"],
    ["WebFetch", { url: "https://example.com/a", prompt: "Read it" }, "https://example.com/a"],
    ["WebSearch", { query: "weather" }, "weather"],
    ["Read", { file_path: "/etc/hosts", offset: 1, limit: 5 }, "/etc/hosts"],
  ] as const) assert.deepEqual([shape(tool, input).whole, shape(tool, input).detail], [true, detail], `${tool} ${JSON.stringify(input).slice(0, 60)}`);
});

test("not whole: too long, too many lines, a field that is not shown, or a tool whose input is more than a line", () => {
  const long = shape("Bash", { command: "x".repeat(BOARD_LIMITS.detail + 1) });
  assert.equal(long.whole, false);
  assert.equal(long.detail, "x".repeat(BOARD_LIMITS.detail - 1) + "…");
  // Never half a character at the cut.
  assert.equal(shape("Bash", { command: "x".repeat(BOARD_LIMITS.detail - 2) + "\u{1F600}yy" }).detail, "x".repeat(BOARD_LIMITS.detail - 2) + "…");
  for (const [tool, input] of [
    ["Bash", { command: Array(13).fill("x").join("\n") }],
    ["Bash", { command: "ls", dangerouslyDisableSandbox: true }],
    ["Bash", { command: "ls", description: { nested: true } }],
    ["Bash", { command: "  " }],
    ["Bash", { command: ["ls"] }],
    ["Bash", {}],
    ["Bash", null],
    ["WebFetch", { url: "https://example.com", headers: {} }],
    ["WebSearch", { query: "weather", allowed_domains: ["example.com"] }],
    ["Read", { file_path: "/a.pdf", pages: "1-5" }],
    ["constructor", { command: "ls" }],
  ] as const) assert.equal(shape(tool, input).whole, false, `${tool} ${JSON.stringify(input)}`);
  for (const tool of ["Edit", "Write", "Grep", "mcp__x__y"]) assert.deepEqual(shape(tool, { file_path: "/a", content: "secret" }), { id: "p1", tool, kind: "tool", detail: "one line", whole: false, more: 0 });
});

test("not whole: characters that hide or reorder part of the command, in it or in its description", () => {
  for (const code of [0x00, 0x07, 0x08, 0x0d, 0x1b, 0x7f, 0x85, 0x9b, 0xad, 0x34f, 0x61c, 0x115f, 0x180e, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202e, 0x2060, 0x2066, 0x2069, 0x3164, 0xfeff, 0xd800, 0xe0041]) {
    const char = String.fromCodePoint(code);
    const name = `U+${code.toString(16)}`;
    assert.equal(shape("Bash", { command: `ls ${char} -la` }).whole, false, name);
    const described = shape("Bash", { command: "ls", description: `List${char}files` });
    assert.equal(described.whole, false, `description ${name}`);
    assert.ok(!described.title?.includes(char), `title ${name}`);
  }
});

test("the oldest request is shown and the others are counted", () => {
  assert.equal(boardApproval([]), undefined);
  const board = boardApproval([ask("Bash", { command: "first" }), ask("Edit", {}, { id: "p2" }), ask("Bash", { command: "third" }, { id: "p3" })])!;
  assert.deepEqual([board.id, board.detail, board.more], ["p1", "first", 2]);
  assert.equal(shape("Bash", { command: "ls", description: "d".repeat(300) }).title?.length, BOARD_LIMITS.title);
});

const reply = (label: string) => ({ label, message: `${label}!` });
test("a closing box with 0, 1 and 2 replies; an answer only without one; an error only for a failure", () => {
  for (const replies of [[], [reply("Yes")], [reply("Yes"), reply("No")]]) {
    assert.deepEqual(boardResult({ wrap: { recap: "Done.", ask: replies.length ? "Go on?" : "", blocked: replies.length > 1, replies }, answer: "words", error: "" }, false),
      { wrap: { recap: "Done.", ...(replies.length ? { ask: "Go on?" } : {}), ...(replies.length > 1 ? { blocked: true } : {}), replies } });
  }
  assert.deepEqual(boardResult({ wrap: { recap: "", ask: "", blocked: false, replies: [] }, answer: "words", error: "" }, false), { answer: "words" }, "an empty box is none");
  assert.deepEqual(boardResult({ wrap: null, answer: "words", error: "Overloaded" }, true), { error: "Overloaded" });
  assert.deepEqual(boardResult({ wrap: null, answer: "words", error: "Overloaded" }, false), { answer: "words" });
  assert.deepEqual(boardResult({ wrap: null, answer: "words", error: "" }, true), { answer: "words" });
  assert.deepEqual(boardResult({ wrap: null, answer: "API Error: 500", error: "API Error: 500", failed: true }, false), { error: "API Error: 500" }, "its own record says that it failed");
  assert.equal(boardResult({ wrap: null, answer: "", error: "" }, true), undefined);
  assert.equal(boardResult(undefined, false), undefined);
});

test("the first words of an answer leave out Markdown's marks and nothing of a name", () => {
  const words = (answer: string) => boardEnd({ wrap: null, answer, error: "" }).answer;
  assert.equal(words("**Fixed** `src/my_file.ts` and _ran_ `npm run test_unit` in *CI*, ~~twice~~."), "Fixed src/my_file.ts and ran npm run test_unit in CI, twice.");
  assert.equal(words("src/my_file.ts, a_b_c and 2*3*4"), "src/my_file.ts, a_b_c and 2*3*4", "a mark inside a word is a letter of it");
  assert.equal(words("**굵게**는 되고\n- `my_file`을 [고침_완료](https://example.com/a_b)\n\n```ts\nconst a_b = 1;\n```"), "굵게는 되고 my_file을 고침_완료 const a_b = 1;");
  assert.equal(words("**bold\nover two lines** and `open"), "bold over two lines and open");
});

test("what is kept of an end is already cut: plain first words and one line of error", () => {
  const end = boardEnd({ wrap: null, answer: `## Title\n**bold** ${"w".repeat(400)}`, error: `line one\nline ${"e".repeat(400)}` });
  assert.ok(end.answer.startsWith("Title bold w") && end.answer.endsWith("…"));
  assert.equal(Array.from(end.answer).length, BOARD_LIMITS.answer);
  assert.ok(end.error.startsWith("line one line e"));
  assert.equal(end.error.length, BOARD_LIMITS.error);
});

// ---- on the listed sessions -----------------------------------------------------------------------

const settle = async () => { for (let i = 0; i < 6; i++) await tick(); };
const boardOf = (sessions: Sessions, id = bridgeId): SessionBoard | undefined => sessions.list().find(s => s.id === id)?.board;
const said = (text: string, uuid: string) => ({ type: "assistant", uuid, message: { id: `m-${uuid}`, model: "test", content: [{ type: "text", text }] } });
const closing = (input: Record<string, unknown>, id = "toolu-wrap") => ({ type: "assistant", uuid: `a-${id}`, message: { id: `m-${id}`, model: "test", content: [{ type: "tool_use", id, name: "mcp__ccd_turn__wrap_up", input }] } });
const human = (content: string, uuid: string) => ({ type: "user", uuid, message: { content } });

test("a Remote Control session: its approvals oldest first, gone once decided, and never in a push", async t => {
  const f = bridgeFixture(t);
  f.sessions.log(bridgeId);
  await settle();
  assert.equal(boardOf(f.sessions), undefined, "a quiet session says nothing");
  f.emit(approval("one", { input: { command: "npm test", description: "Run the tests" } }));
  await settle();
  const first = boardOf(f.sessions)!.approval!;
  assert.deepEqual(first, { id: f.permissions.pending(bridgeId)[0]!.id, tool: "Bash", kind: "tool", title: "Run the tests", detail: "npm test", whole: true, more: 0 });
  const sent = f.onSessions();
  f.setNow(f.now() + 10);
  f.emit(approval("two", { tool_name: "Edit", input: { file_path: "/x/a.ts", old_string: "a", new_string: "b" } }));
  await settle();
  assert.ok(f.onSessions() > sent, "a second request of a waiting session changes only the board, and is sent");
  assert.deepEqual([boardOf(f.sessions)!.approval!.id, boardOf(f.sessions)!.approval!.more], [first.id, 1]);
  assert.equal(await f.sessions.decide(bridgeId, first.id, "allow"), true);
  await settle();
  const second = boardOf(f.sessions)!.approval!;
  assert.deepEqual([second.tool, second.kind, second.whole, second.more], ["Edit", "tool", false, 0]);
  const context = await f.sessions.pushContext(bridgeId, { kind: "permission" });
  assert.ok(!("board" in context) && !JSON.stringify(pushContent({ kind: "permission" }, "en", context, "x")).includes("npm test"));
  assert.equal(await f.sessions.decide(bridgeId, second.id, "deny"), true);
  await settle();
  assert.equal(boardOf(f.sessions), undefined);
});

test("a session offer reads as a question for the computer, not as an approval", async t => {
  const f = bridgeFixture(t, { offerGraceMs: 20 });
  f.sessions.log(bridgeId);
  await settle();
  fs.appendFileSync(f.file, line({ type: "assistant", uuid: "offer", message: { model: "test", content: [{ type: "tool_use", id: "toolu_offer", name: "mcp__ccd_session__start_session", input: { initiation: "offer", title: "Check the docs" } }] } }));
  f.advance();
  await f.sessions.pollDesktop();
  for (let i = 0; i < 200 && !f.permissions.pending(bridgeId).length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  const id = f.permissions.pending(bridgeId)[0]!.id;
  assert.deepEqual(boardOf(f.sessions), { approval: { id, tool: "mcp__ccd_session__start_session", kind: "question", title: "Check the docs", whole: false, more: 0 } });
});

const idleBridge = () => new BridgeClient({ auth: () => ({ accessToken: "test", organizationUuid: "org", expiresAt: Date.now() + 60_000 }), fetch: async () => Response.json({ data: [], worker_status: "idle" }) });
const router = { status: async () => ({ ok: true, proxyEnv: {} }), figures: async () => { throw new Error("unused"); } } satisfies SessionsOptions["router"];
const MAC = "dddddddd-dddd-dddd-dddd-dddddddddddd";

/** A Claude app session the host only lists: a transcript and a registry entry. */
function listed(t: TestContext, lines: unknown[], extra: Partial<SessionsOptions> = {}, sidebar = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "board-"));
  const project = path.join(root, "projects", "project");
  fs.mkdirSync(project, { recursive: true });
  const file = path.join(project, `${MAC}.jsonl`);
  fs.writeFileSync(file, [{ ...human("Do it", "u1"), cwd: root }, ...lines].map(line).join(""));
  const registry = new Map<string, DesktopProcess>([[MAC, { sessionId: MAC, pid: 42, status: "busy" }]]);
  const permissions = PermissionQueue.open(path.join(root, "permissions.json"));
  const logs: string[] = [];
  let now = Date.now(), sent = 0;
  const sessions = new Sessions({ dir: path.join(root, "host"), now: () => now, desktopProjects: path.join(root, "projects"), desktopRegistry: () => registry, desktopProcesses: () => "",
    permissions, bridgeClient: idleBridge(), router, queryFn: () => { throw new Error("no SDK here"); }, log: text => logs.push(text), onEvent() {}, onSessions: () => { sent++; }, away: async () => true,
    ...(sidebar ? { desktopSidebar: { root: claudeAppData(t, MAC).root } } : {}), ...extra });
  t.after(async () => { sessions.shutdown(); await tick(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const poll = async () => { now += 4000; await sessions.pollDesktop(); await settle(); };
  return { sessions, permissions, logs, file, poll, sent: () => sent, now: () => now, advance: (ms: number) => { now += ms; },
    // Dated by the test's own clock, which runs ahead: a session's last activity is its transcript's time.
    write: (...more: unknown[]) => { now += 1000; fs.appendFileSync(file, more.map(line).join("")); fs.utimesSync(file, now / 1000, now / 1000); },
    status: (status: DesktopProcess["status"]) => { registry.get(MAC)!.status = status; },
    row: () => sessions.list().find(s => s.id === MAC)!, end: async () => { await poll(); registry.get(MAC)!.status = "idle"; await poll(); } };
}

test("a listed Claude app session: the closing box after its turn, gone when read, and back only with a newer end", async t => {
  const f = listed(t, [said("Long answer", "a1"), closing({ recap: "Fixed it.", ask: "Ship it?", actions: [{ label: "Ship", message: "Ship it now" }, { label: "Wait" }] })]);
  await f.poll();
  assert.equal(f.row().board, undefined, "a running turn has no end");
  const sent = f.sent();
  f.status("idle");
  await f.poll();
  assert.ok(f.sent() > sent);
  assert.equal(f.sessions.summaryOf(MAC)?.board, undefined, "what a push reads of a session carries no board");
  assert.deepEqual(f.row().board, { wrap: { recap: "Fixed it.", ask: "Ship it?", replies: [{ label: "Ship", message: "Ship it now" }, { label: "Wait", message: "Wait" }] } });
  f.sessions.markSeen(MAC);
  assert.equal(f.row().board, undefined, "read");
  f.sessions.markUnread(MAC);
  assert.equal(f.row().board?.wrap?.recap, "Fixed it.", "marked unread");
  f.sessions.markDone(MAC);
  assert.equal(f.row().board, undefined, "done");
  f.write(human("More", "u2"));
  f.status("busy");
  await f.poll();
  f.write(said("**Second** answer", "a2"));
  f.status("idle");
  await f.poll();
  assert.deepEqual(f.row().board, { answer: "Second answer" }, "the box of the turn before is not this one's");
});

test("the end is read once per change of the transcript, and never while the list is made", async t => {
  const f = listed(t, [said("Answer", "a1")]);
  const desktop = (f.sessions as unknown as { desktop: { wrapUp(id: string): unknown; pushContext(id: string): unknown } }).desktop;
  await f.end();
  assert.deepEqual(f.row().board, { answer: "Answer" });
  let reads = 0;
  for (const name of ["wrapUp", "pushContext"] as const) { const read = desktop[name].bind(desktop); desktop[name] = id => { reads++; return read(id); }; }
  for (let i = 0; i < 3; i++) { f.row(); await f.poll(); }
  assert.equal(reads, 0);
  f.write(said("Another", "a2"));
  f.row();
  assert.equal(reads, 0);
  const sent = f.sent();
  await f.poll();
  assert.deepEqual(f.row().board, { answer: "Another" });
  assert.ok(f.sent() > sent, "a change of the board alone is sent");
  assert.ok(!f.logs.some(text => /Answer|Another/.test(text)));
});

test("a message the person sends ends the board at once, and an unchanged transcript does not bring it back", async t => {
  const f = bridgeFixture(t);
  f.sessions.log(bridgeId);
  await settle();
  f.registry.get(bridgeId)!.status = "busy"; f.status("running"); f.advance();
  await f.sessions.pollDesktop(); f.advance(); await f.sessions.pollDesktop();
  fs.appendFileSync(f.file, line(human("Go", "u2")) + line(closing({ recap: "Fixed.", ask: "Next?", blocked: true })));
  f.advance(); await f.sessions.pollDesktop();
  assert.equal(boardOf(f.sessions), undefined);
  f.registry.get(bridgeId)!.status = "idle"; f.status("idle");
  for (let i = 0; i < 2; i++) { f.advance(); await f.sessions.pollDesktop(); await settle(); }
  assert.deepEqual(boardOf(f.sessions), { wrap: { recap: "Fixed.", ask: "Next?", blocked: true, replies: [] } });
  const sent = f.onSessions();
  (f.sessions as unknown as { personMessage(id: string): void }).personMessage(bridgeId);
  assert.ok(f.onSessions() > sent);
  assert.equal(boardOf(f.sessions), undefined);
  // Still marked unread by hand, and nothing newer was written: the answered box stays gone.
  f.sessions.markUnread(bridgeId);
  f.advance(); await f.sessions.pollDesktop();
  assert.equal(boardOf(f.sessions), undefined);
});

test("a message the bridge refused has answered nothing: the question and its replies stay", async t => {
  const f = bridgeFixture(t, { failSend: true });
  f.sessions.log(bridgeId);
  environmentSession(f);
  fs.appendFileSync(f.file, line(human("Go", "u2")) + line(closing({ recap: "Fixed.", ask: "Next?", actions: [{ label: "Go on" }] })));
  f.sessions.markUnread(bridgeId);
  f.advance(); await f.sessions.pollDesktop(); await settle();
  assert.equal(boardOf(f.sessions)?.wrap?.replies.length, 1);
  await assert.rejects(async () => f.sessions.send(bridgeId, "reply", "Go on"));
  assert.equal(boardOf(f.sessions)?.wrap?.replies.length, 1);
});

/** A phone's own session, driven by a script: each turn yields what `turn` gives for its number. */
function hosted(t: TestContext, turn: (n: number, ask: CanUseTool, signal: AbortSignal) => AsyncIterable<Record<string, unknown>>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "board-host-"));
  const permissions = PermissionQueue.open(path.join(dir, "permissions.json"));
  let sent = 0;
  const queryFn: QueryFn = params => ({
    async *[Symbol.asyncIterator]() { let n = 0; for await (const _ of params.prompt) yield* turn(++n, params.options.canUseTool as CanUseTool, (params.options.abortController as AbortController).signal); },
    interrupt: async () => {}, setModel: async () => {}, setPermissionMode: async () => {}, close() {},
  });
  const options: SessionsOptions = { dir: path.join(dir, "host"), router, permissions, queryFn, coalesceMs: 1, log() {}, onEvent() {}, onSessions: () => { sent++; } };
  const sessions = new Sessions(options);
  const all = [sessions];
  t.after(async () => { for (const one of all) { for (const s of one.list()) one.stop(s.id); } await settle(); for (const one of all) one.shutdown(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const until = async (done: () => boolean) => { for (let i = 0; i < 2000 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 5)); assert.ok(done()); };
  const create = () => sessions.create({ clientMsgId: "c1", cwd: dir, model: "test", effort: null, text: "Go" });
  const reopen = () => { sessions.shutdown(); const next = new Sessions({ ...options, permissions: PermissionQueue.open(path.join(dir, "permissions.json")) }); all[0] = next; next.recover(); return next; };
  return { sessions, permissions, until, create, reopen, sent: () => sent };
}
const text = (words: string, id: string, more: unknown[] = []) => ({ type: "assistant", parent_tool_use_id: null, message: { id, model: "test", content: [{ type: "text", text: words }, ...more] } });
const ok = { type: "result", subtype: "success", is_error: false, duration_ms: 1, num_turns: 1 };

test("a phone's own session: answer, closing box and failure from its own log, across a restart, and gone when it runs again", async t => {
  const gate = Promise.withResolvers<void>();
  const f = hosted(t, async function* (n) {
    if (n === 1) { yield text("First answer", "m1"); yield ok; }
    if (n === 2) { yield text("Words", "m2", [{ type: "tool_use", id: "w", name: "mcp__ccd_turn__wrap_up", input: { recap: "All done." } }]); yield ok; }
    if (n === 3) { yield text("Trying", "m3"); await gate.promise; yield { ...ok, subtype: "error", is_error: true, result: "The model is\noverloaded" }; }
  });
  const id = await f.create();
  await f.until(() => f.sessions.summaryOf(id)?.state === "idle");
  assert.deepEqual(boardOf(f.sessions, id), { answer: "First answer" });
  assert.equal(f.sessions.summaryOf(id)?.board, undefined, "what a push reads of a session carries no board");
  await f.sessions.send(id, "c2", "Again");
  assert.equal(boardOf(f.sessions, id), undefined);
  await f.until(() => f.sessions.summaryOf(id)?.state === "idle");
  assert.deepEqual(boardOf(f.sessions, id), { wrap: { recap: "All done.", replies: [] } });
  await f.sessions.send(id, "c3", "Again");
  await f.until(() => f.sessions.log(id).tail().events.some(e => e.kind === "assistant" && e.text === "Trying"));
  assert.equal(boardOf(f.sessions, id), undefined);
  gate.resolve();
  await f.until(() => f.sessions.summaryOf(id)?.state === "error");
  assert.deepEqual(boardOf(f.sessions, id), { error: "The model is overloaded" });
  const next = f.reopen();
  assert.deepEqual(boardOf(next, id), { error: "The model is overloaded" }, "the first list after a restart still says why");
  next.markSeen(id);
  assert.equal(boardOf(next, id), undefined);
});

test("two approvals at once in a phone's own session: the second is counted and sent", async t => {
  const f = hosted(t, async function* (_n, ask, signal) {
    const first = ask("Bash", { command: "one" }, { signal });
    await new Promise(resolve => setTimeout(resolve, 20));
    await Promise.all([first, ask("Bash", { command: "two" }, { signal })]);
    yield ok;
  });
  const id = await f.create();
  await f.until(() => f.permissions.pending(id).length === 1);
  const sent = f.sent();
  await f.until(() => f.permissions.pending(id).length === 2);
  assert.ok(f.sent() > sent);
  assert.deepEqual([boardOf(f.sessions, id)?.approval?.detail, boardOf(f.sessions, id)?.approval?.more], ["one", 1]);
  f.sessions.decide(id, boardOf(f.sessions, id)!.approval!.id, "allow");
  await settle();
  assert.deepEqual([boardOf(f.sessions, id)?.approval?.detail, boardOf(f.sessions, id)?.approval?.more], ["two", 0]);
});

test("an approval the mod holds is shown while the phone may answer it, and not once the Mac may have", async t => {
  const f = listed(t, []);
  await f.poll();
  const held = await f.sessions.modApprovalStart({ askId: "ask-1", session: MAC, tool: "Bash", input: { command: "git push" }, suggestions: [], title: "" });
  assert.equal(held.state, "hold");
  assert.equal(f.row().state, "waiting");
  assert.deepEqual([f.row().board?.approval?.detail, f.row().board?.approval?.whole], ["git push", true]);
  f.advance(APPROVAL_FRESH_MS);
  assert.equal(f.row().board, undefined, "the hook may have opened the Mac's dialog: decide() would refuse");
  assert.equal(f.row().state, "waiting");
});

test("the app-state view carries the board too, and only a client that asked gets it from either view", async t => {
  const directory = new AppSessionDirectory({});
  const lease = (directory.hello({ v: 1, kind: "hello", producer: "p", app: "local_reporter", cli: "cli", generation: 0 }).body as { lease: string }).lease;
  let seq = 0;
  const report = (state: NonNullable<AppDirectoryRow["state"]>) => directory.report({ v: 1, kind: "report", producer: "p", epoch: directory.epoch, lease, seq: ++seq, mode: "full", observedAt: 1, capped: false, limit: 200, complete: { rows: true, sections: true },
    rows: [{ id: `local_${MAC}`, title: "PC", archived: false, pinned: false, group: null, state }], sections: [{ id: "sessions", kind: "sessions", name: "", order: 0 }] });
  const f = listed(t, [said("Answer", "a1")], { appDirectory: directory }, true);
  await f.end();
  report("unread");
  await f.poll();
  assert.equal(f.row()[APP_VIEW]?.stateSource, "app");
  const phone = (...features: string[]): SessionSummary => clientSessions(f.sessions.list(), clientFeatures(features))[0]!;
  assert.equal(phone("appStateV1", "boardV1").attention, null, "the app's row says unread, not an attention");
  for (const features of [["boardV1"], ["appStateV1", "boardV1"]]) assert.deepEqual(phone(...features).board, { answer: "Answer" }, features.join());
  for (const features of [[], ["appStateV1"], ["activityV1", "queueSending", "liveThinkingV1"]]) assert.ok(!("board" in phone(...features)), features.join() || "none");
  report("working");
  assert.equal(phone("appStateV1", "boardV1").board, undefined);
  report("idle");
  assert.equal(phone("appStateV1", "boardV1").board, undefined, "read at the computer");
  // The app already lists the turn's end while the engine's file still says that it runs.
  f.write(said("Second answer", "a2"));
  f.status("busy");
  report("unread");
  await f.poll();
  assert.equal(phone("appStateV1", "boardV1").state, "idle");
  assert.deepEqual(phone("appStateV1", "boardV1").board, { answer: "Second answer" });
});

test("a routine's passive end carries no board, one that waits does", () => {
  const run = { id: "r", scheduledRun: true, state: "idle", pending: 0, unread: true, attention: { reason: "finished", at: 1 }, board: { answer: "x" } } as unknown as SessionSummary;
  assert.equal(clientSessions([run], clientFeatures(["boardV1"]))[0]!.board, undefined);
  const waits = { ...run, state: "waiting", pending: 1, attention: null, board: { approval: { id: "p" } } } as unknown as SessionSummary;
  assert.ok(clientSessions([waits], clientFeatures(["boardV1"]))[0]!.board);
});

// ---- what the end is read from ------------------------------------------------------------------

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
const dated = <T extends object>(value: T, seconds: number) => ({ ...value, timestamp: at(seconds) });
const apiError = { type: "assistant", uuid: "api", isApiErrorMessage: true, message: { id: "m-api", model: "<synthetic>", content: [{ type: "text", text: "API Error: 500" }] } };
const personMessage = (sessions: Sessions) => (sessions as unknown as { personMessage(id: string): void }).personMessage(MAC);

test("earlier turns a reconnect appended again do not take the newest end's place, nor bring an answered one back", async t => {
  const old = [dated(human("Do it", "u1"), 1), dated(said("Old words.", "a1"), 2), dated(closing({ recap: "Old.", ask: "Old question?", blocked: true }), 3), dated(apiError, 4)];
  const f = listed(t, [...old, dated(human("Yes", "u2"), 5), dated(said("Shipped.", "a2"), 6)]);
  await f.end();
  assert.deepEqual(f.row().board, { answer: "Shipped." });
  f.write({ type: "bridge-session" }, ...old.map(value => ({ ...value, slug: "moved" })));
  await f.poll();
  assert.deepEqual(f.row().board, { answer: "Shipped." }, "the answered question and its buttons stay gone");
  personMessage(f.sessions);
  f.sessions.markUnread(MAC);
  f.write(...old.map(value => ({ ...value, slug: "moved again" })));
  await f.poll();
  assert.equal(f.row().board, undefined, "answered, so the older turns say nothing either");
  f.write(dated(human("More", "u3"), 7), dated(said("More done.", "a3"), 8));
  await f.poll();
  assert.deepEqual(f.row().board, { answer: "More done." });
});

test("what a reconnect appended again before this computer first read the session is not its newest end", async t => {
  const old = [dated(human("Publish?", "u1b"), 1), dated(closing({ recap: "Old.", ask: "Publish now?", actions: [{ label: "Publish", message: "Publish it" }] }), 3), dated(apiError, 4)];
  const f = listed(t, [...old, dated(human("Yes", "u2"), 5), dated(said("Shipped.", "a2"), 6), ...old.map(value => ({ ...value, slug: "moved" }))]);
  await f.end();
  assert.deepEqual(f.row().board, { answer: "Shipped." });
});

test("a copied turn whose prompt was first written above what is read back takes nothing from the answer", async t => {
  const long = Array.from({ length: 200 }, (_, i) => ({ type: "attachment", uuid: `long-${i}`, timestamp: at(10), attachment: { type: "file", text: "x".repeat(2000) } }));
  const asked = dated(human("Do it all", "u2"), 5), answered = dated(said("All done.", "a2"), 12);
  const f = listed(t, [asked, ...long, answered, { type: "bridge-session" }, asked, answered]);
  await f.end();
  assert.deepEqual(f.row().board, { answer: "All done." });
  // One typed as long ago, but new: a turn follows it.
  f.write(dated(human("Typed long ago", "u3"), 6), dated(said("And that.", "a3"), 14));
  await f.poll();
  assert.deepEqual(f.row().board, { answer: "And that." });
});

test("a turn the API failed says so on the board, whatever the list calls its end", async t => {
  const f = listed(t, [said("Working on it.", "a1"), apiError]);
  await f.end();
  assert.equal(f.row().attention?.reason, "finished");
  assert.deepEqual(f.row().board, { error: "API Error: 500" });
});

test("a worker's report does not take away an answer nobody has read", async t => {
  const f = listed(t, [said("The plan is ready.", "a1")]);
  await f.end();
  f.write(human("<task-notification><task-id>w</task-id><status>completed</status></task-notification>", "n1"));
  await f.poll();
  assert.deepEqual(f.row().board, { answer: "The plan is ready." });
  f.write(said("The worker is done too.", "a2"));
  await f.poll();
  assert.deepEqual(f.row().board, { answer: "The worker is done too." });
});

test("a message delivered long after it was typed still ends the question before it", async t => {
  const filler = Array.from({ length: 200 }, (_, i) => ({ type: "attachment", uuid: `filler-${i}`, timestamp: at(10), attachment: { type: "file", text: "x".repeat(2000) } }));
  const f = listed(t, [...filler, dated(closing({ recap: "Done.", ask: "Next?" }), 20)]);
  await f.end();
  assert.equal(f.row().board?.wrap?.ask, "Next?");
  f.write(dated(human("Typed during the turn", "u2"), 5));
  await f.poll();
  assert.equal(f.row().board, undefined);
});

test("bookkeeping written after the person answered does not bring the answered end back", async t => {
  const f = listed(t, [dated(said("Answer.", "a1"), 2)]);
  await f.end();
  personMessage(f.sessions);
  f.sessions.markUnread(MAC);
  f.write({ type: "bridge-session" });
  await f.poll();
  assert.equal(f.row().board, undefined);
});

test("two turns that end in the same words are two ends", async t => {
  const f = listed(t, [dated(said("Done.", "a1"), 2)]);
  await f.end();
  f.write(dated(human("Again", "u2"), 3), dated(said("Done.", "a2"), 4));
  personMessage(f.sessions);
  assert.deepEqual(f.row().board, { answer: "Done." }, "the acknowledgement came after the second answer was written");
  await f.poll();
  assert.deepEqual(f.row().board, { answer: "Done." });
});

test("a transcript replaced by a shorter one is read again", async t => {
  const f = listed(t, [said(`The first answer ${"and more of it ".repeat(20)}`, "a1")]);
  await f.end();
  assert.match(f.row().board!.answer!, /^The first answer/);
  fs.writeFileSync(f.file, line({ ...human("Do it", "u1"), cwd: path.dirname(f.file) }));
  f.write(said("Replaced.", "r1"));
  await f.poll();
  assert.deepEqual(f.row().board, { answer: "Replaced." });
});

test("an acknowledgement that comes after the answer is written does not hide that answer", async t => {
  const f = listed(t, [said("First.", "a1")]);
  await f.end();
  assert.deepEqual(f.row().board, { answer: "First." });
  f.write(human("Again", "u2"), said("Short.", "a2"));
  personMessage(f.sessions);
  assert.deepEqual(f.row().board, { answer: "Short." });
  await f.poll();
  assert.deepEqual(f.row().board, { answer: "Short." });
});

test("word that a message arrived, later than its answer and the poll that read it, leaves the answer", async t => {
  const f = listed(t, [dated(said("First.", "a1"), 2)]);
  await f.end();
  f.write(dated(human("Again", "u2"), 5), dated(said("Short.", "a2"), 6));
  await f.poll();
  const arrived = (sentAt: number) => (f.sessions as unknown as { personMessage(id: string, sentAt: number): void }).personMessage(MAC, sentAt);
  arrived(Date.parse(at(4)));
  assert.deepEqual(f.row().board, { answer: "Short." });
  arrived(Date.parse(at(7)));
  assert.equal(f.row().board, undefined, "one sent after it answers it");
  // A question it ended on is as new: it goes on waiting for the person.
  f.status("busy");
  f.write(dated(human("Go on", "u3"), 8), dated(closing({ recap: "Done.", ask: "Ship it?", blocked: true }), 9));
  await f.end();
  assert.equal(f.row().attention?.reason, "question");
  arrived(Date.parse(at(8)));
  assert.equal(f.row().attention?.reason, "question");
  assert.equal(f.row().board?.wrap?.ask, "Ship it?");
});

test("an acknowledgement with no end held marks nothing", async t => {
  const f = listed(t, [said("Answer.", "a1")]);
  await f.poll();
  personMessage(f.sessions);
  f.status("idle");
  await f.poll();
  assert.deepEqual(f.row().board, { answer: "Answer." });
});

test("an answered end stays answered while the cached size is behind the position it was marked at", async t => {
  const f = listed(t, [said("Answer.", "a1")]);
  await f.end();
  f.write({ type: "bridge-session" });
  personMessage(f.sessions);
  f.sessions.markUnread(MAC);
  assert.equal((f.sessions as unknown as { readEnd(id: string): boolean }).readEnd(MAC), false);
  assert.equal(f.row().board, undefined);
  await f.poll();
  assert.equal(f.row().board, undefined);
});

test("a short turn of a listed session, reported by the mod between two polls, shows its own end at once", async t => {
  const f = listed(t, [closing({ recap: "Before.", ask: "Ship it?" })]);
  await f.end();
  assert.equal(f.row().board?.wrap?.recap, "Before.");
  const store = new ActivityStore({ now: f.now, summarize: () => "", onChange() {} });
  let seq = 0;
  const report = (phase: "responding" | "idle") => {
    f.advance(4000);
    f.sessions.receiveActivity(store, { v: 1, session: MAC, producer: "mod", generation: 0, seq: ++seq, sentAt: f.now(), status: { turnId: "t2", phase, startedAt: f.now(), phaseAt: f.now() } });
  };
  f.write(human("Ship it", "u2"));
  report("responding");
  assert.equal(f.row().state, "running");
  f.write(closing({ recap: "Shipped.", ask: "Anything else?" }, "toolu-shipped"));
  const sent = f.sent();
  report("idle");
  assert.equal(f.row().state, "idle");
  assert.ok(f.sent() > sent);
  assert.deepEqual(f.row().board, { wrap: { recap: "Shipped.", ask: "Anything else?", replies: [] } });
});
