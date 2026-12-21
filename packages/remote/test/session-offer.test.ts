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

// Long enough that a loaded machine running every test file at once still asserts "before the grace" in time.
const GRACE = 250;
const pastGrace = () => new Promise(resolve => setTimeout(resolve, GRACE * 3));
/** The offer's call as the transcript writes it before the person picks: the call alone, no result yet. */
function offerCall(file: string, toolUseId: string, uuid: string): void {
  fs.appendFileSync(file, line({ type: "assistant", uuid: `${uuid}-a`, message: { model: "claude-opus-5-5", content: [{ type: "tool_use", id: toolUseId, name: START, input: offerInput }] } }));
}
function offerResult(file: string, toolUseId: string, result: unknown, uuid: string): void {
  fs.appendFileSync(file, line({ type: "user", uuid: `${uuid}-r`, toolUseResult: result, message: { content: [{ type: "tool_result", tool_use_id: toolUseId, content: result }] } }));
}
function pushed(events: { kind: string }[]) { return events.filter(e => e.kind === "permission"); }

test("an offer the app answers with no card (its setting) within the grace is neither carded nor pushed", async t => {
  const seen: { kind: string }[] = [];
  const f = bridgeFixture(t, { offerGraceMs: GRACE, onEvent: (_id, event) => { if (event) seen.push(event); } });
  f.sessions.log(bridgeId);
  await tick(); await tick();
  // The MAMBO case (2026-12-21): the call, its "No card was shown" result 23 ms later, then Remote Control's late
  // request for it and the app's withdrawal of that request.
  offerCall(f.file, "toolu_nocard", "nocard");
  f.advance();
  await f.sessions.pollDesktop();
  offerResult(f.file, "toolu_nocard", NO_CARD, "nocard");
  f.emit(offerRequest("offer-1", "toolu_nocard"));
  await tick();
  f.emit({ type: "control_cancel_request", request_id: "offer-1" });
  await pastGrace();
  assert.equal(f.permissions.pending(bridgeId).length, 0);
  assert.ok(!f.sessions.log(bridgeId).tail().events.some(e => e.kind === "permission"));
  assert.equal(pushed(seen).length, 0, "no push");
  // A replay that still lists the request cards nothing either.
  f.history.push({ source: "worker", payload: offerRequest("offer-1", "toolu_nocard") });
  await f.sessions.syncBridge(bridgeId);
  await pastGrace();
  assert.equal(f.permissions.pending(bridgeId).length, 0);
  assert.equal(f.sessions.summaryOf(bridgeId)?.pending ?? 0, 0);
});

test("an offer whose call outlasts the grace is carded and pushed by its title, refuses a phone answer, and closes with its result", async t => {
  const seen: { kind: string }[] = [];
  const f = bridgeFixture(t, { offerGraceMs: GRACE, onEvent: (_id, event) => { if (event) seen.push(event); } });
  f.sessions.log(bridgeId);
  await tick(); await tick();
  offerCall(f.file, "toolu_real", "real");
  f.advance();
  await f.sessions.pollDesktop();
  // Remote Control's request for the same call, settled by the app's policy: it adds no second card.
  f.emit(offerRequest("offer-real", "toolu_real"));
  await tick();
  f.emit({ type: "control_cancel_request", request_id: "offer-real" });
  await tick();
  assert.equal(f.permissions.pending(bridgeId).length, 0, "nothing before the grace has passed");
  await pastGrace();
  const cards = f.permissions.pending(bridgeId);
  assert.equal(cards.length, 1, "one card for the call");
  const card = cards[0]!;
  assert.equal(card.summary, TITLE);
  assert.equal(f.sessions.summaryOf(bridgeId)?.pending, 1, "the session shows it waits");
  const event = pushed(seen);
  assert.equal(event.length, 1, "one push");
  assert.equal(event[0]!.kind === "permission" && "summary" in event[0]! && event[0].summary, TITLE);
  const context = await f.sessions.pushContext(bridgeId, event[0] as never);
  assert.equal(context.offer, true);
  assert.equal(pushContent(event[0] as never, "ko", context, "").body, `답변이 필요합니다 · ${TITLE}`);
  assert.equal(pushContent(event[0] as never, "en", context, "").body, `Answer needed · ${TITLE}`);
  // The phone cannot pick for the person: both answers are refused, nothing is posted, and the card stays.
  for (const decision of ["allow", "deny"] as const) assert.throws(() => f.sessions.decide(bridgeId, card.id, decision), /새 세션 제안이 컴퓨터의 Claude 앱에 표시되었습니다/);
  assert.equal(f.posts.filter(post => post.type === "control_response").length, 0);
  assert.equal(f.permissions.get(card.id)?.state, "pending");
  // The person picked at the Mac: the call's result closes the card.
  offerResult(f.file, "toolu_real", DO_IT_HERE, "real");
  f.advance();
  await f.sessions.pollDesktop();
  await tick();
  assert.equal(f.permissions.pending(bridgeId).length, 0);
  const decided = f.sessions.log(bridgeId).tail().events.find(e => e.kind === "permission_decided" && e.id === card.id);
  assert.equal(decided?.kind === "permission_decided" && decided.decision, "expired");
  // Neither a replay of Remote Control's request nor another read of the transcript brings it back.
  f.history.push({ source: "worker", payload: offerRequest("offer-real", "toolu_real") });
  await f.sessions.syncBridge(bridgeId);
  f.advance();
  await f.sessions.pollDesktop();
  await pastGrace();
  assert.equal(f.permissions.pending(bridgeId).length, 0);
  assert.equal(pushed(seen).length, 1, "no second push");
});

test("an offer Remote Control relays before the transcript shows its call is carded once its grace passes", async t => {
  const f = bridgeFixture(t, { offerGraceMs: GRACE });
  f.sessions.log(bridgeId);
  await tick(); await tick();
  f.emit(offerRequest("offer-first", "toolu_first"));
  await tick();
  await pastGrace();
  assert.equal(f.permissions.pending(bridgeId).length, 1);
  assert.equal(f.permissions.pending(bridgeId)[0]!.summary, TITLE);
});

test("the offer's row reads its title, and its result in either form ends it", async t => {
  const f = bridgeFixture(t, { offerGraceMs: GRACE });
  f.sessions.log(bridgeId);
  await tick(); await tick();
  for (const [id, result] of [["toolu_here", DO_IT_HERE], ["toolu_new", NEW_SESSION], ["toolu_none", NO_CARD]] as const) {
    call(f.file, id, START, offerInput, result, id);
    f.advance();
    await f.sessions.pollDesktop();
    const events = f.sessions.log(bridgeId).tail().events;
    const row = events.flatMap(e => e.kind === "assistant" ? e.tools : []).find(tool => tool.id === id);
    assert.equal(row?.summary, TITLE);
    assert.ok(events.some(e => e.kind === "tool_result" && e.toolUseId === id));
  }
  await pastGrace();
  assert.equal(f.permissions.pending(bridgeId).length, 0);
  assert.ok(!f.sessions.log(bridgeId).tail().events.some(e => e.kind === "permission"));
});

test("an offer left open by a CLI that is gone is not carded", async t => {
  const f = bridgeFixture(t, { offerGraceMs: GRACE });
  f.sessions.log(bridgeId);
  await tick(); await tick();
  offerCall(f.file, "toolu_orphan", "orphan");
  f.advance();
  await f.sessions.pollDesktop();
  f.registry.delete(bridgeId);
  await pastGrace();
  assert.equal(f.permissions.pending(bridgeId).length, 0);
});

type Internals = { records: Map<string, { id: string; sdkSessionId: string | null; desktopBridge?: boolean; desktopLaunch?: unknown }>; rebaseDesktop(r: unknown): void; bridgeFailure(id: string, error: unknown): void; closeBridge(id: string): void;
  mergeLaunchChild(r: unknown, other: unknown, cli: string): boolean; successor(id: string): string | undefined; desktop: { tail: (...args: unknown[]) => number; tailUnread: (id: string) => boolean } };
const internals = (f: { sessions: unknown }) => f.sessions as unknown as Internals;
/** A fixture whose session already holds an open offer card (its call outlasted the grace). */
async function cardedOffer(t: import("node:test").TestContext, opts: Parameters<typeof bridgeFixture>[1] = {}) {
  const f = bridgeFixture(t, { offerGraceMs: GRACE, ...opts });
  f.sessions.log(bridgeId);
  await tick(); await tick();
  offerCall(f.file, "toolu_card", "card");
  f.advance();
  await f.sessions.pollDesktop();
  await pastGrace();
  const card = f.permissions.pending(bridgeId)[0];
  assert.ok(card, "the offer is carded");
  return { f, card };
}

test("an offer already open when the phone attaches is carded once after the grace, and one answered before it is not", async t => {
  const seen: { kind: string }[] = [];
  const f = bridgeFixture(t, { offerGraceMs: GRACE, onEvent: (_id, event) => { if (event) seen.push(event); } });
  // The transcript holds an open offer and an answered one before the host has a record of the session.
  offerCall(f.file, "toolu_open", "open");
  call(f.file, "toolu_done", START, offerInput, NO_CARD, "done");
  offerCall(f.file, "toolu_open2", "open2");
  f.sessions.log(bridgeId);
  await tick(); await tick();
  assert.ok(internals(f).records.get(bridgeId)?.desktopBridge, "the attach made a Remote Control record");
  assert.equal(f.permissions.pending(bridgeId).length, 0, "nothing before the grace has passed");
  // Another read of the transcript and Remote Control's relay of the same call add nothing.
  f.emit(offerRequest("offer-open", "toolu_open"));
  await tick();
  f.advance();
  await f.sessions.pollDesktop();
  await pastGrace();
  const cards = f.permissions.pending(bridgeId);
  assert.equal(cards.length, 2, "one card per open call, none for the answered one");
  assert.deepEqual(cards.map(card => card.summary), [TITLE, TITLE]);
  assert.equal(pushed(seen).length, 2);
  f.advance();
  await f.sessions.pollDesktop();
  await pastGrace();
  assert.equal(f.permissions.pending(bridgeId).length, 2, "no third card");
});

test("an offer open in a transcript a rebase imports is carded once", async t => {
  const f = bridgeFixture(t, { offerGraceMs: GRACE });
  f.sessions.log(bridgeId);
  await tick(); await tick();
  offerCall(f.file, "toolu_rebased", "rebased");
  // A record the host drove before the phone moved it to Remote Control: the rebuilt log's cursor ends past the call.
  const record = internals(f).records.get(bridgeId)!;
  record.desktopBridge = false;
  internals(f).rebaseDesktop(record);
  await pastGrace();
  assert.equal(f.permissions.pending(bridgeId).length, 1);
  assert.equal(f.permissions.pending(bridgeId)[0]!.summary, TITLE);
  f.advance();
  await f.sessions.pollDesktop();
  await pastGrace();
  assert.equal(f.permissions.pending(bridgeId).length, 1, "a later poll adds no second card");
});

test("a Remote Control failure or reconnect keeps an offer's card; only its result closes it", async t => {
  const { f, card } = await cardedOffer(t);
  internals(f).bridgeFailure(bridgeId, new Error("stream dropped"));
  assert.equal(f.permissions.get(card.id)?.state, "pending", "a failed stream does not take the card");
  f.advance();
  await f.sessions.pollDesktop(); // the stream reconnects
  await tick();
  internals(f).closeBridge(bridgeId);
  assert.equal(f.permissions.get(card.id)?.state, "pending", "a closed bridge does not either");
  // Remote Control off for the session: the poll closes the bridge for good, and the card still stands.
  delete f.registry.get(bridgeId)!.bridgeSessionId;
  f.advance();
  await f.sessions.pollDesktop();
  await tick();
  assert.equal(f.permissions.get(card.id)?.state, "pending");
  assert.ok(!f.sessions.log(bridgeId).tail().events.some(e => e.kind === "permission_decided" && e.id === card.id));
  offerResult(f.file, "toolu_card", DO_IT_HERE, "card");
  f.advance();
  await f.sessions.pollDesktop();
  await tick();
  assert.equal(f.permissions.get(card.id)?.state, "expired");
  assert.equal(f.permissions.pending(bridgeId).length, 0);
});

test("a process that exits without the offer's result closes its card, and the session's queue is not held by it", async t => {
  const { f, card } = await cardedOffer(t);
  assert.equal(f.sessions.summaryOf(bridgeId)?.pending, 1);
  f.registry.delete(bridgeId); // the Claude Code process is gone
  f.advance();
  await f.sessions.pollDesktop();
  await tick();
  assert.equal(f.permissions.get(card.id)?.state, "pending", "one poll that misses the process is not proof");
  f.advance();
  await f.sessions.pollDesktop();
  await tick();
  assert.equal(f.permissions.get(card.id)?.state, "expired");
  assert.equal(f.permissions.pending(bridgeId).length, 0, "nothing pending holds the queue (drainQueue waits on pending approvals)");
  assert.equal(f.sessions.summaryOf(bridgeId)?.pending, 0);
  assert.notEqual(f.sessions.summaryOf(bridgeId)?.state, "waiting");
  const decided = f.sessions.log(bridgeId).tail().events.find(e => e.kind === "permission_decided" && e.id === card.id);
  assert.equal(decided?.kind === "permission_decided" && decided.decision, "expired");
  // A late poll finds nothing to close again.
  f.advance();
  await f.sessions.pollDesktop();
  assert.equal(f.permissions.pending(bridgeId).length, 0);
});

test("one registry read that misses the process keeps an offer's card; two polls in a row that miss it close the card", async t => {
  const { f, card } = await cardedOffer(t);
  const process = f.registry.get(bridgeId)!;
  // A transient miss (the registry read mid-rewrite): the process is back by the next poll.
  f.registry.delete(bridgeId);
  f.advance();
  await f.sessions.pollDesktop();
  await tick();
  assert.equal(f.permissions.get(card.id)?.state, "pending", "one miss keeps the card");
  f.registry.set(bridgeId, process);
  f.advance();
  await f.sessions.pollDesktop();
  await tick();
  // The miss does not count toward a later one: a single miss again still keeps it.
  f.registry.delete(bridgeId);
  f.advance();
  await f.sessions.pollDesktop();
  await tick();
  assert.equal(f.permissions.get(card.id)?.state, "pending", "a miss after a sighting is a first miss again");
  // Missing on the next poll too: the process is gone.
  f.advance();
  await f.sessions.pollDesktop();
  await tick();
  assert.equal(f.permissions.get(card.id)?.state, "expired");
  assert.equal(f.permissions.pending(bridgeId).length, 0);
});

test("a launch child's row merged into its create's, with an offer card open, closes the card without a rejection or a write to the retired id", async t => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => { rejections.push(reason); };
  process.on("unhandledRejection", onRejection);
  t.after(() => { process.off("unhandledRejection", onRejection); });
  const { f, card } = await cardedOffer(t);
  const me = internals(f);
  const own = me.records.get(bridgeId)!;
  const createId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  // The create's row (desktop-first): no CLI id until the app's record of the child names it (adoptLaunches).
  const create: typeof own = { ...own, id: createId, sdkSessionId: null, desktopBridge: false, desktopLaunch: { launchId: "l-1", parent: "parent", phase: "started", at: 0, childAppId: "local_child" } };
  me.records.set(createId, create);
  assert.equal(me.mergeLaunchChild(create, own, bridgeId), true);
  // What adoptLaunches does next, in the same turn: the create's row takes the CLI id the merged row held.
  create.sdkSessionId = bridgeId;
  create.desktopBridge = true;
  await tick(); await tick();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(rejections, [], "no unhandled rejection");
  assert.equal(f.permissions.get(card.id)?.state, "expired", "the card closed with its row");
  assert.equal(f.permissions.pending(bridgeId).length, 0);
  assert.equal(me.successor(bridgeId), createId, "the merged row's id is retired and leads to the create's");
  // No end for the card written anywhere: the log under either id is the create's own.
  for (const id of [bridgeId, createId]) assert.ok(!f.sessions.log(id).readAfter(0).events.some(e => e.kind === "permission_decided" && e.id === card.id), `no permission_decided under ${id.slice(0, 8)}`);
});

test("a pending offer card keeps the session waiting through every poll, with no completion alert", async t => {
  const alerts: unknown[] = [];
  const { f, card } = await cardedOffer(t, { away: async () => true, onAlert: (_id, body) => { alerts.push(body); } });
  for (const status of ["idle", "busy", "idle"] as const) {
    f.registry.get(bridgeId)!.status = status; // the engine reports running or finished while the call is open
    f.status(status === "busy" ? "running" : "idle");
    f.advance();
    await f.sessions.pollDesktop();
    await tick();
    assert.equal(f.sessions.summaryOf(bridgeId)?.state, "waiting", `summary waits while the registry says ${status}`);
    assert.equal(f.sessions.list().find(s => s.id === bridgeId)?.state, "waiting");
  }
  await tick();
  assert.deepEqual(alerts, [], "no completion alert while the card is pending");
  assert.equal(f.permissions.get(card.id)?.state, "pending");
});

test("a failed transcript re-read at the grace's end does not card; a later successful read cards an offer still open", async t => {
  const seen: { kind: string }[] = [];
  const f = bridgeFixture(t, { offerGraceMs: GRACE, onEvent: (_id, event) => { if (event) seen.push(event); } });
  f.sessions.log(bridgeId);
  await tick(); await tick();
  const desktop = internals(f).desktop;
  const real = desktop.tail.bind(desktop);
  let failing = false;
  desktop.tail = (...args: unknown[]) => { if (failing) throw new Error("transcript read failed"); return real(...args); };
  offerCall(f.file, "toolu_unread", "unread");
  f.advance();
  await f.sessions.pollDesktop(); // the call is seen
  failing = true;
  await pastGrace(); // the grace ends, and its one retry too, on failed reads
  assert.equal(f.permissions.pending(bridgeId).length, 0, "no card on a read that failed");
  assert.equal(pushed(seen).length, 0, "and no push");
  failing = false;
  f.advance();
  await f.sessions.pollDesktop(); // a read succeeds: the offer is asked again
  await pastGrace();
  assert.equal(f.permissions.pending(bridgeId).length, 1, "still open: carded now");
  assert.equal(pushed(seen).length, 1);
});

test("a card-less offer whose result sat in the unread transcript is never carded after the read recovers", async t => {
  const seen: { kind: string }[] = [];
  const f = bridgeFixture(t, { offerGraceMs: GRACE, onEvent: (_id, event) => { if (event) seen.push(event); } });
  f.sessions.log(bridgeId);
  await tick(); await tick();
  const desktop = internals(f).desktop;
  const real = desktop.tail.bind(desktop);
  let failing = false;
  desktop.tail = (...args: unknown[]) => { if (failing) throw new Error("transcript read failed"); return real(...args); };
  offerCall(f.file, "toolu_late", "late");
  f.advance();
  await f.sessions.pollDesktop();
  failing = true;
  offerResult(f.file, "toolu_late", NO_CARD, "late"); // written, but the reads fail
  await pastGrace();
  failing = false;
  f.advance();
  await f.sessions.pollDesktop();
  await pastGrace();
  assert.equal(f.permissions.pending(bridgeId).length, 0);
  assert.equal(pushed(seen).length, 0);
});

test("a tail that returns without reading at the grace's end does not card an offer whose result is on disk; a later read decides", async t => {
  const seen: { kind: string }[] = [];
  const f = bridgeFixture(t, { offerGraceMs: GRACE, onEvent: (_id, event) => { if (event) seen.push(event); } });
  f.sessions.log(bridgeId);
  await tick(); await tick();
  const desktop = internals(f).desktop;
  const real = desktop.tail.bind(desktop);
  const realUnread = desktop.tailUnread.bind(desktop);
  // The tail's own non-reads: the transcript source is not there, or the restart seed is still being read. It returns
  // the cursor it was given, with no error.
  let unread = false;
  desktop.tail = (...args: unknown[]) => unread ? args[1] as number : real(...args);
  desktop.tailUnread = (id: string) => unread || realUnread(id);
  offerCall(f.file, "toolu_seeding", "seeding");
  f.advance();
  await f.sessions.pollDesktop(); // the call is seen
  unread = true;
  offerResult(f.file, "toolu_seeding", NO_CARD, "seeding"); // on disk, not yet read
  await pastGrace();
  assert.equal(f.permissions.pending(bridgeId).length, 0, "no card on a tail that did not read");
  assert.equal(pushed(seen).length, 0, "and no push");
  f.advance();
  await f.sessions.pollDesktop(); // still unread: nothing starts over
  await pastGrace();
  assert.equal(f.permissions.pending(bridgeId).length, 0);
  unread = false;
  f.advance();
  await f.sessions.pollDesktop(); // the read happens: the result is there
  await pastGrace();
  assert.equal(f.permissions.pending(bridgeId).length, 0, "the result ended the offer");
  assert.equal(pushed(seen).length, 0);
});

test("an offer still open once an unread tail recovers is carded", async t => {
  const seen: { kind: string }[] = [];
  const f = bridgeFixture(t, { offerGraceMs: GRACE, onEvent: (_id, event) => { if (event) seen.push(event); } });
  f.sessions.log(bridgeId);
  await tick(); await tick();
  const desktop = internals(f).desktop;
  const real = desktop.tail.bind(desktop);
  const realUnread = desktop.tailUnread.bind(desktop);
  let unread = false;
  desktop.tail = (...args: unknown[]) => unread ? args[1] as number : real(...args);
  desktop.tailUnread = (id: string) => unread || realUnread(id);
  offerCall(f.file, "toolu_open_unread", "open-unread");
  f.advance();
  await f.sessions.pollDesktop();
  unread = true;
  await pastGrace();
  assert.equal(f.permissions.pending(bridgeId).length, 0);
  unread = false;
  f.advance();
  await f.sessions.pollDesktop();
  await pastGrace();
  assert.equal(f.permissions.pending(bridgeId).length, 1);
  assert.equal(pushed(seen).length, 1);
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
