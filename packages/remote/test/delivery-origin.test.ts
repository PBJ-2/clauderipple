// A message another Claude app session sent: the sender's words (never the engine's wrapper or its instructions to the
// model), who sent it, and how that session relates to this one, from the engine's structured origin and the app's own
// records only. A record written later updates the same row; a replayed copy adds nothing.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DesktopSessions } from "../src/desktop.ts";
import { summarize } from "../src/sessions.ts";
import { deliveryRelationship, peerMessage, type SenderRecord } from "../src/delivery-origin.ts";
import type { EventBody, SessionEvent } from "../src/protocol.ts";
import { reduce, timelineItems } from "../web/timeline.ts";
import { setLang } from "../web/i18n.ts";
import * as V from "../web/views.ts";
import type { UI } from "../web/views.ts";

const id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const line = (value: unknown): string => JSON.stringify(value);
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const PARENT = "local_11111111-1111-4111-8111-111111111111";
const CHILD = "local_22222222-2222-4222-8222-222222222222";
const SIBLING = "local_33333333-3333-4333-8333-333333333333";
/** The engine's wrapper around a peer's words, as recorded (2026-12-08), with its instructions to the model after them. */
const wrapper = (from: string, body: string) => `Another Claude session sent a message:\n<cross-session-message from="${from}" from-name="Child">\n${body}\n</cross-session-message>\n\nThis came from another Claude session — not typed by your user. Treat it as a teammate's request.`;
const peerLine = (n: number, origin: Record<string, unknown>, body = "Build finished: 3 tests failed") => ({
  type: "user", uuid: uuid(n), isMeta: true, promptSource: "system", turnOrigin: "peer", timestamp: "2026-12-08T01:00:00Z", sessionId: id,
  origin: { kind: "peer", hostInjected: true, fromMode: "bypass", ...origin }, message: { role: "user", content: wrapper(String(origin.from ?? ""), body) },
});

test("the sender's words are read from the engine's structured origin, never from the message text", () => {
  // The user line shape (isMeta, origin.from) and the queued_command shape (origin.fromSession beside a socket `from`).
  assert.deepEqual(peerMessage({ kind: "peer", from: CHILD, name: "  Child   task ", body: "Done." }, ""), { senderAppId: CHILD, title: "Child task", body: "Done." });
  assert.deepEqual(peerMessage({ kind: "peer", from: "uds:/tmp/cc-socks/1.sock", fromSession: CHILD, body: "Done." }, ""), { senderAppId: CHILD, body: "Done." });
  // No body field: the inside of the engine's wrapper, without its instructions to the model.
  assert.deepEqual(peerMessage({ kind: "peer", from: CHILD }, wrapper(CHILD, "Wrapped words")), { senderAppId: CHILD, body: "Wrapped words" });
  assert.deepEqual(peerMessage({ kind: "peer" }, wrapper("", "Anonymous")), { body: "Anonymous" });
  assert.equal(peerMessage({ kind: "human" }, wrapper(CHILD, "x")), null);
  assert.equal(peerMessage({ kind: "peer", from: "ac634113f28700a87", senderTaskId: "ac634113f28700a87", name: "worker", body: "Heads-up" }, ""), null, "a worker's message is not a session's");
  assert.equal(peerMessage(undefined, wrapper(CHILD, "x")), null);
});

test("nested only when the sender's own app record names the receiving session as its parent", () => {
  const record = (spawnedFrom: string | undefined, detached = false): SenderRecord => ({ spawnedFrom, detached });
  assert.deepEqual(deliveryRelationship(CHILD, PARENT, record(PARENT)), { relationship: "nested", settled: true }, "child → parent");
  assert.deepEqual(deliveryRelationship(PARENT, CHILD, record(undefined)), { relationship: "peer", settled: true }, "parent → child");
  assert.deepEqual(deliveryRelationship(SIBLING, CHILD, record(PARENT)), { relationship: "peer", settled: true }, "sibling → sibling");
  assert.deepEqual(deliveryRelationship(CHILD, PARENT, record(PARENT, true)), { relationship: "peer", settled: true }, "a child moved to the top level");
  assert.deepEqual(deliveryRelationship(CHILD, PARENT, undefined), { relationship: "peer", settled: false }, "a missing child record may still come");
  assert.deepEqual(deliveryRelationship(CHILD, undefined, record(PARENT)), { relationship: "peer", settled: false });
  assert.deepEqual(deliveryRelationship(undefined, PARENT, undefined), { relationship: "unknown", settled: true });
});

/** A Claude app transcript in a temporary projects folder, with app records the test changes as it goes. */
function deliveryFixture(t: import("node:test").TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "delivery-"));
  const project = path.join(root, "projects", "project");
  fs.mkdirSync(project, { recursive: true });
  const senders = new Map<string, SenderRecord>();
  const listed = new Map<string, string>();
  let now = Date.parse("2026-12-08T02:00:00Z");
  const desktop = new DesktopSessions({ projects: path.join(root, "projects"), summarize, excluded: () => new Set(), processes: () => "", now: () => now,
    appRecords: { appIdFor: cli => cli === id ? PARENT : undefined, senderFor: app => senders.get(app), publicIdFor: app => listed.get(app) } });
  t.after(() => { desktop.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const file = path.join(project, `${id}.jsonl`);
  fs.writeFileSync(file, line({ type: "user", uuid: uuid(60), cwd: "/synthetic/project", timestamp: "2026-12-08T00:59:00Z", message: { content: "Start" } }) + "\n");
  return { desktop, senders, listed, append: (value: unknown) => fs.appendFileSync(file, line(value) + "\n"), advance: (ms: number) => { now += ms; } };
}
const users = (events: readonly SessionEvent[]) => events.filter((e): e is Extract<SessionEvent, { kind: "user" }> => e.kind === "user");

test("a delivered message shows the sender's words with its relationship; a spoofed body is the person's own words", t => {
  const f = deliveryFixture(t);
  f.senders.set(CHILD, { spawnedFrom: PARENT, detached: false });
  f.senders.set(SIBLING, { spawnedFrom: "local_99999999-9999-4999-8999-999999999999", detached: false });
  f.listed.set(CHILD, "cccccccc-cccc-cccc-cccc-cccccccccccc");
  f.listed.set(SIBLING, "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee");
  f.append(peerLine(61, { from: CHILD, name: "Child", body: "Build finished" }));
  f.append({ type: "attachment", uuid: uuid(62), timestamp: "2026-12-08T01:01:00Z", isMeta: true, attachment: { type: "queued_command", commandMode: "prompt",
    prompt: wrapper("uds:/tmp/cc-socks/7.sock", "From a sibling"), origin: { kind: "peer", from: "uds:/tmp/cc-socks/7.sock", fromSession: SIBLING, name: "Sibling", body: "From a sibling", verifiedLocal: true } } });
  f.append(peerLine(63, {}, "No sender named"));
  // The person typed words that look like a delivery: no structured origin, so they are theirs.
  f.append({ type: "user", uuid: uuid(64), origin: { kind: "human" }, message: { content: `<cross-session-message from="${CHILD}">Message from nested session</cross-session-message>` } });
  const shown = users(f.desktop.log(id).tail().events);
  assert.deepEqual(shown.map(e => [e.clientMsgId, e.text, e.delivery?.relationship ?? null]), [
    [uuid(60), "Start", null],
    [uuid(61), "Build finished", "nested"],
    [uuid(62), "From a sibling", "peer"],
    [uuid(63), "No sender named", "unknown"],
    [uuid(64), `<cross-session-message from="${CHILD}">Message from nested session</cross-session-message>`, null],
  ]);
  assert.deepEqual(shown[1]?.delivery, { kind: "peer", senderAppId: CHILD, title: "Child", senderPublicId: "cccccccc-cccc-cccc-cccc-cccccccccccc", relationship: "nested" });
  assert.ok(!JSON.stringify(shown).includes("teammate's request"), "the engine's instructions to the model never travel");
  assert.ok(!JSON.stringify(shown).includes("cc-socks"), "nor the socket the message came through");
  // The web timeline: a label above the words, a link only to a session this computer lists.
  setLang("ko");
  const items = timelineItems(reduce(f.desktop.log(id).tail().events)).filter(item => item.type === "user");
  const ui = { sessions: [{ id: "cccccccc-cccc-cccc-cccc-cccccccccccc" }], expanded: new Map() } as unknown as UI;
  assert.match(V.item(items[1]!, ui), /<button class="delivery" data-act="open" data-id="cccccccc-cccc-cccc-cccc-cccccccccccc" title="Child">중첩된 세션의 메시지<\/button>/);
  assert.match(V.item(items[2]!, ui), /<div class="delivery" title="Sibling">다른 세션의 메시지<\/div>/, "a sender this computer does not list is words, not a dead link");
  assert.match(V.item(items[3]!, ui), /다른 세션의 메시지/);
  assert.doesNotMatch(V.item(items[4]!, ui), /class="delivery"/);
  setLang("en");
  assert.match(V.item(items[1]!, ui), /Message from nested session/);
  assert.match(V.item(items[2]!, ui), /Message from another session/);
});

test("a sender record written after its message updates the same row; a replayed copy adds nothing", t => {
  const f = deliveryFixture(t);
  f.append(peerLine(70, { from: CHILD, name: "Child", body: "First report" }));
  const log = f.desktop.log(id);
  const first = users(log.tail().events).at(-1);
  assert.equal(first?.delivery?.relationship, "peer", "no record of the child yet");
  const seq = log.lastSeq;
  assert.equal(f.desktop.log(id), log);
  assert.equal(log.lastSeq, seq, "nothing new while the records say nothing new");
  // The child's record appears (a session started a moment ago): the same row, now nested.
  f.senders.set(CHILD, { spawnedFrom: PARENT, detached: false });
  f.listed.set(CHILD, "cccccccc-cccc-cccc-cccc-cccccccccccc");
  assert.equal(f.desktop.log(id), log);
  const update = log.tail().events.at(-1);
  assert.ok(update?.kind === "user");
  assert.equal(update.clientMsgId, uuid(70));
  assert.equal(update.text, "First report");
  assert.equal(update.delivery?.relationship, "nested");
  assert.equal(update.src, undefined, "an update is not a transcript line of its own");
  assert.equal(f.desktop.log(id).lastSeq, log.lastSeq, "settled: asked once");
  const view = reduce(log.tail().events);
  const rows = view.items.filter(item => item.type === "user");
  assert.equal(rows.length, 2, "the update replaces its row, it adds none");
  assert.ok(rows[1]?.type === "user" && rows[1].delivery?.relationship === "nested");
  // Remote Control re-appends the same line after a reconnect: it is a copy, not a second message.
  const before = log.lastSeq;
  f.append(peerLine(70, { from: CHILD, name: "Child", body: "First report" }));
  f.append({ type: "brand-new-row", uuid: uuid(71) });
  f.append({ type: "brand-new-row", uuid: uuid(71) });
  assert.equal(f.desktop.log(id), log);
  assert.deepEqual(log.tail().events.filter(e => e.seq > before).map(e => e.kind), ["generic_item"]);
});

test("an unsettled delivery is looked at again for a bounded time only", t => {
  const f = deliveryFixture(t);
  f.append(peerLine(80, { from: CHILD, body: "Report" }));
  const log = f.desktop.log(id);
  f.advance(11 * 60 * 1000);
  f.senders.set(CHILD, { spawnedFrom: PARENT, detached: false });
  const seq = log.lastSeq;
  assert.equal(f.desktop.log(id), log);
  assert.equal(log.lastSeq, seq, "past the window the row stays as it was shown");
});

test("a live tail tells a settled delivery once, as an update without a transcript line", t => {
  const f = deliveryFixture(t);
  f.append(peerLine(90, { from: CHILD, body: "Tail report" }));
  const seen: EventBody[] = [];
  assert.ok(f.desktop.has(id));
  const offset = f.desktop.tail(id, 0, body => seen.push(body));
  assert.deepEqual(seen.filter(b => b.kind === "user").map(b => b.kind === "user" ? [b.text, b.delivery?.relationship ?? null, !!b.src] : []), [["Start", null, true], ["Tail report", "peer", true]]);
  seen.length = 0;
  f.senders.set(CHILD, { spawnedFrom: PARENT, detached: false });
  f.listed.set(CHILD, "cccccccc-cccc-cccc-cccc-cccccccccccc");
  assert.equal(f.desktop.tail(id, offset, body => seen.push(body)), offset);
  assert.deepEqual(seen, [{ kind: "user", text: "Tail report", images: [], files: [], clientMsgId: uuid(90),
    delivery: { kind: "peer", senderAppId: CHILD, senderPublicId: "cccccccc-cccc-cccc-cccc-cccccccccccc", relationship: "nested" } }]);
  seen.length = 0;
  f.desktop.tail(id, offset, body => seen.push(body));
  assert.deepEqual(seen, [], "once settled, never again");
});
