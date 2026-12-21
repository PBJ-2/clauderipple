import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { approval, bridgeFixture, bridgeId, line, tick } from "./bridge-fixture.ts";
import { isSessionOffer, summarize } from "../src/sessions.ts";
import { pushContent } from "../src/push-content.ts";

const START = "mcp__ccd_session__start_session";
const TITLE = "맘보 바리스타 목업(PC·MO) SEO 점검";
// The input the model sends for an offer (2026-12-21 transcript): `initiation` comes first, the title after it.
const offerInput = { initiation: "offer", title: TITLE };
const offerRequest = (requestId: string, toolUseId = `tool-${requestId}`) => ({
  type: "control_request", request_id: requestId,
  request: { subtype: "can_use_tool", tool_name: START, tool_use_id: toolUseId, input: offerInput },
});
// Results the Claude app returned for an offer, as local transcripts hold them (2026-10-27, 2026-10-24, 2026-12-21).
const DO_IT_HERE = [{ type: "text", text: "The user chose \"Do it here\" (task_id: task_33e0fb3a): do the task in this session now, as usual — update_plan (scope \"new_task\") with your first tool call, then the work." }];
const NEW_SESSION = [{ type: "text", text: "The user chose \"New session\" — the session is already opening for \"클라우드 세션 PR #1(먼저 고칠 10건) 검수\" (task_id: task_1e583a98). Write its brief now: call start_session once more with exactly proposal_id \"task_1e583a98\", prompt and background." }];
const NO_CARD = [{ type: "text", text: "No card was shown: the user's setting keeps new tasks in the session they were asked in. Do the task in this session as usual — update_plan (scope \"new_task\") with your first tool call, then the work." }];

/** The call and its result as the transcript writes them. */
function call(file: string, toolUseId: string, name: string, input: Record<string, unknown>, result: unknown, uuid: string): void {
  fs.appendFileSync(file, line({ type: "assistant", uuid: `${uuid}-a`, message: { model: "claude-opus-5-5", content: [{ type: "tool_use", id: toolUseId, name, input }] } })
    + line({ type: "user", uuid: `${uuid}-r`, toolUseResult: result, message: { content: [{ type: "tool_result", tool_use_id: toolUseId, content: result }] } }));
}

test("a start_session call reads as its title, never as an enum value", () => {
  assert.equal(summarize(START, offerInput, ""), TITLE);
  assert.equal(summarize(START, { initiation: "offer", context: "fork", target: "local", prompt: "Check the mockups\nin detail" }, ""), "Check the mockups");
  assert.equal(summarize(START, { initiation: "offer" }, ""), "");
  assert.equal(isSessionOffer(START, offerInput), true);
  assert.equal(isSessionOffer(START, { initiation: "user_asked", title: TITLE }), false);
  assert.equal(isSessionOffer("Bash", offerInput), false);
});

test("an offer's push reads as an answer needed with its title; any start_session push names its title", () => {
  assert.equal(pushContent({ kind: "permission" }, "ko", { tool: START, summary: TITLE, offer: true }, "").body, `답변이 필요합니다 · ${TITLE}`);
  assert.equal(pushContent({ kind: "permission" }, "en", { tool: START, summary: TITLE, offer: true }, "").body, `Answer needed · ${TITLE}`);
  const plain = pushContent({ kind: "permission" }, "ko", { tool: START, summary: summarize(START, offerInput, "") }, "").body;
  assert.equal(plain, `승인 요청 · 새 세션 시작: ${TITLE}`);
  assert.ok(!plain.includes("offer"));
});

test("a Remote Control request for a session offer is not carded as an approval the phone answers", async t => {
  const f = bridgeFixture(t);
  f.sessions.log(bridgeId);
  await tick(); await tick();
  f.emit(offerRequest("offer-1"));
  await tick();
  assert.equal(f.permissions.pending(bridgeId).length, 0);
  assert.ok(!f.sessions.log(bridgeId).tail().events.some(e => e.kind === "permission"));
  // A replay that still lists it (the app never records its own answer there) cards nothing either.
  f.history.push({ source: "worker", payload: offerRequest("offer-1") });
  await f.sessions.syncBridge(bridgeId);
  assert.equal(f.permissions.pending(bridgeId).length, 0);
  assert.equal(f.sessions.summaryOf(bridgeId)?.pending ?? 0, 0);
});

test("the offer's row reads its title, and its result in either form ends it", async t => {
  const f = bridgeFixture(t);
  f.sessions.log(bridgeId);
  await tick(); await tick();
  for (const [id, result] of [["toolu_here", DO_IT_HERE], ["toolu_new", NEW_SESSION], ["toolu_none", NO_CARD]] as const) {
    f.emit(offerRequest(`r-${id}`, id));
    await tick();
    call(f.file, id, START, offerInput, result, id);
    f.advance();
    await f.sessions.pollDesktop();
    const events = f.sessions.log(bridgeId).tail().events;
    const row = events.flatMap(e => e.kind === "assistant" ? e.tools : []).find(tool => tool.id === id);
    assert.equal(row?.summary, TITLE);
    assert.ok(events.some(e => e.kind === "tool_result" && e.toolUseId === id));
  }
  assert.equal(f.permissions.pending(bridgeId).length, 0);
  assert.ok(!f.sessions.log(bridgeId).tail().events.some(e => e.kind === "permission"));
});

for (const [name, result] of [["Do it here", DO_IT_HERE], ["New session", NEW_SESSION]] as const) {
  test(`a card the Mac settled closes once the transcript shows the call's result ("${name}")`, async t => {
    const f = bridgeFixture(t);
    f.sessions.log(bridgeId);
    await tick(); await tick();
    // A request Remote Control relayed and the app answered without ever recording the answer there.
    f.emit(approval("held", { tool_name: START, tool_use_id: "toolu_held", input: { initiation: "user_asked", title: TITLE, prompt: "Check the mockups" } }));
    await tick();
    const pending = f.permissions.pending(bridgeId)[0];
    assert.ok(pending, "the request was carded");
    assert.equal(pending.summary, TITLE);
    call(f.file, "toolu_held", START, { initiation: "user_asked", title: TITLE }, result, "held");
    f.advance();
    await f.sessions.pollDesktop();
    await tick();
    assert.equal(f.permissions.pending(bridgeId).length, 0);
    const decided = f.sessions.log(bridgeId).tail().events.find(e => e.kind === "permission_decided" && e.id === pending.id);
    assert.equal(decided?.kind === "permission_decided" && decided.decision, "expired");
    // A replay that still lists the request does not bring the card back.
    f.history.push({ source: "worker", payload: approval("held", { tool_name: START, tool_use_id: "toolu_held", input: { initiation: "user_asked", title: TITLE } }) });
    await f.sessions.syncBridge(bridgeId);
    assert.equal(f.permissions.pending(bridgeId).length, 0);
  });
}

test("a request whose call already has its result in the log is not carded", async t => {
  const f = bridgeFixture(t);
  f.sessions.log(bridgeId);
  await tick(); await tick();
  call(f.file, "tool-late", "Bash", { command: "true" }, "ok", "late");
  f.advance();
  await f.sessions.pollDesktop();
  f.emit(approval("late"));
  await tick();
  assert.equal(f.permissions.pending(bridgeId).length, 0);
});

test("a list-only session's push names the newest open request, and an offer as an answer needed", async t => {
  const f = bridgeFixture(t);
  f.sessions.log(bridgeId);
  await tick(); await tick();
  // An older request the app answered stays listed open; the offer came after it.
  f.history.push({ source: "worker", payload: approval("old") }, { source: "worker", payload: offerRequest("offer-2") });
  const context = await f.sessions.pushContext(bridgeId, { kind: "permission" });
  assert.equal(context.tool, START);
  assert.equal(context.summary, TITLE);
  assert.equal(context.offer, true);
  assert.equal(pushContent({ kind: "permission" }, "ko", context, "").body, `답변이 필요합니다 · ${TITLE}`);
});

test("a phone approval the Mac ran before the POST returned ends approved, not expired", async t => {
  const f = bridgeFixture(t);
  f.sessions.log(bridgeId);
  await tick(); await tick();
  f.emit(approval("fast"));
  await tick();
  const pending = f.permissions.pending(bridgeId)[0];
  assert.ok(pending, "the request was carded");
  // The POST is held while the desktop runs the (fast) command and writes its result.
  const bridge = (f.sessions as unknown as { bridge: { post: (...args: unknown[]) => Promise<unknown> } }).bridge;
  const post = bridge.post.bind(bridge);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  bridge.post = async (...args: unknown[]) => { await gate; return post(...args); };
  const answer = f.sessions.decide(bridgeId, pending.id, "allow");
  await tick();
  call(f.file, "tool-fast", "Bash", { command: "true" }, "ok", "fast");
  f.advance();
  await f.sessions.pollDesktop();
  await tick();
  assert.equal(f.permissions.get(pending.id)?.state, "pending", "the in-flight decision is not pre-empted by the transcript");
  release();
  assert.equal(await answer, true);
  await tick();
  assert.equal(f.permissions.get(pending.id)?.state, "allow");
  const decided = f.sessions.log(bridgeId).tail().events.find(e => e.kind === "permission_decided" && e.id === pending.id);
  assert.equal(decided?.kind === "permission_decided" && decided.decision, "allow");
  assert.equal(f.permissions.pending(bridgeId).length, 0);
});

test("an in-flight phone answer that fails leaves the ended call's card expired, not stuck", async t => {
  const f = bridgeFixture(t);
  f.sessions.log(bridgeId);
  await tick(); await tick();
  f.emit(approval("failing"));
  await tick();
  const pending = f.permissions.pending(bridgeId)[0];
  assert.ok(pending);
  const bridge = (f.sessions as unknown as { bridge: { post: (...args: unknown[]) => Promise<unknown> } }).bridge;
  let fail!: () => void;
  const gate = new Promise<void>((_, reject) => { fail = () => reject(new Error("offline")); });
  bridge.post = async () => { await gate; };
  const answer = f.sessions.decide(bridgeId, pending.id, "allow");
  void Promise.resolve(answer).catch(() => {});
  await tick();
  call(f.file, "tool-failing", "Bash", { command: "true" }, "ok", "failing");
  f.advance();
  await f.sessions.pollDesktop();
  fail();
  await Promise.resolve(answer).catch(() => {});
  await tick(); await tick();
  assert.equal(f.permissions.pending(bridgeId).length, 0);
  assert.equal(f.permissions.get(pending.id)?.state, "expired");
});

test("a request whose result is older than the log's newest page, and not warm in memory, is not carded", async t => {
  const f = bridgeFixture(t);
  f.sessions.log(bridgeId);
  await tick(); await tick();
  call(f.file, "tool-ancient", "Bash", { command: "true" }, "ok", "ancient");
  f.advance();
  await f.sessions.pollDesktop();
  const log = f.sessions.log(bridgeId);
  // Push the result out of the newest page.
  for (let i = 0; i < 40 && !log.tail().hasOlder; i++) log.append({ kind: "notice", code: "interrupted", detail: "x".repeat(60_000) } as never);
  const page = log.tail();
  assert.ok(page.hasOlder, "the log has older pages");
  assert.ok(!page.events.some(e => e.kind === "tool_result" && e.toolUseId === "tool-ancient"), "the result is not on the newest page");
  assert.ok(log.hasResult("tool-ancient"));
  (f.sessions as unknown as { endedCalls: Set<string> }).endedCalls.clear();
  f.emit(approval("ancient"));
  await tick();
  assert.equal(f.permissions.pending(bridgeId).length, 0);
});
