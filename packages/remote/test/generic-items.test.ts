// Update tolerance (genericItemsV1): a transcript record of a kind the host does not know shows as a plain generic item
// instead of vanishing, private records stay out, nothing unsafe travels, and a broken known record does not stop the rest.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DesktopSessions, transcriptEvents } from "../src/desktop.ts";
import { summarize } from "../src/sessions.ts";
import { clientEvent } from "../src/client-compat.ts";
import { genericBlocks } from "../src/generic-items.ts";
import { GENERIC_DETAIL_CHARS, GENERIC_PREVIEW_CHARS, type ClientFeature, type EventBody, type SessionEvent } from "../src/protocol.ts";
import { reduce, timelineItems } from "../web/timeline.ts";
import { setLang } from "../web/i18n.ts";
import * as V from "../web/views.ts";
import type { UI } from "../web/views.ts";

const id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const line = (value: unknown): string => JSON.stringify(value);
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const convert = (value: unknown): EventBody[] => transcriptEvents(line(value), "/synthetic/project", summarize).bodies;
const strip = (bodies: EventBody[]): EventBody[] => bodies.map(({ src: _src, srcHash: _hash, ...body }) => body as EventBody);

test("an unfamiliar record becomes one generic item; a plain system message shows its words", () => {
  assert.deepEqual(strip(convert({ type: "brand-new-row", uuid: uuid(1), parentUuid: uuid(0), payload: { secret: "x" } })),
    [{ kind: "generic_item", sourceKind: "brand-new-row", sourceId: uuid(1), scope: "main", visibility: "unknown" }]);
  assert.deepEqual(strip(convert({ type: "system", subtype: "future_banner", uuid: uuid(2), level: "info", content: "Context was trimmed to fit." })),
    [{ kind: "generic_item", sourceKind: "system:future_banner", sourceId: uuid(2), scope: "main", visibility: "visible", preview: "Context was trimmed to fit." }]);
  // A system line with no plain content says nothing a person reads: its kind only.
  assert.deepEqual(strip(convert({ type: "system", subtype: "future_state", uuid: uuid(3), data: { a: 1 } })),
    [{ kind: "generic_item", sourceKind: "system:future_state", sourceId: uuid(3), scope: "main", visibility: "unknown" }]);
  // An unknown block of an assistant message stands beside the message's own words and calls, which convert as before.
  const bodies = strip(convert({ type: "assistant", uuid: uuid(4), message: { id: "m4", model: "m", content: [
    { type: "text", text: "Here is the answer" }, { type: "future_card", text: "Card title", signature: "sig-should-not-travel", data: "QUJD" },
    { type: "future_widget", payload: { html: "<b>x</b>" } }, { type: "tool_use", id: "t4", name: "Read", input: { file_path: "/synthetic/project/a.ts" } }] } }));
  assert.deepEqual(bodies.map(b => b.kind), ["generic_item", "generic_item", "assistant"]);
  assert.deepEqual(bodies[0], { kind: "generic_item", sourceKind: "assistant.block:future_card", sourceId: `${uuid(4)}#1`, scope: "main", visibility: "visible", preview: "Card title" });
  assert.deepEqual(bodies[1], { kind: "generic_item", sourceKind: "assistant.block:future_widget", sourceId: `${uuid(4)}#2`, scope: "main", visibility: "unknown" });
  const answer = bodies[2];
  assert.ok(answer?.kind === "assistant");
  assert.equal(answer.text, "Here is the answer");
  assert.deepEqual(answer.tools.map(tool => tool.id), ["t4"]);
  assert.ok(!JSON.stringify(bodies).includes("sig-should-not-travel") && !JSON.stringify(bodies).includes("QUJD") && !JSON.stringify(bodies).includes("<b>"));
});

test("known private, bookkeeping and engine-context records stay out, including unknown attachments", () => {
  const out = [
    { type: "data-flow-records", sessionId: id, records: [] }, { type: "api-request", sessionId: id, params: {} }, { type: "cost-state", totalCostUSD: 1 },
    { type: "custom-title", customTitle: "t" }, { type: "file-history-snapshot", messageId: "m", snapshot: {} }, { type: "queue-operation", operation: "enqueue", content: "x" },
    { type: "bridge-session", bridgeSessionId: "cse_1" }, { type: "last-prompt", lastPrompt: "p" }, { type: "mode", mode: "auto" },
    // Attachments are context the engine hands the model (rendered as system/user prompt text), known or not.
    { type: "attachment", uuid: uuid(10), attachment: { type: "hook_additional_context", content: ["hidden"] }, rendered: [{ content: "<system>hidden</system>" }], renderedRole: "system" },
    { type: "attachment", uuid: uuid(11), attachment: { type: "future_attachment", text: "private prompt" }, rendered: [{ content: "<system>private prompt</system>" }] },
    { type: "attachment", uuid: uuid(12), attachment: { type: "thinking_drop", blockHashes: ["h"] } },
    // Known system lines the host leaves out, an unknown kind without a uuid (bookkeeping), and a meta line.
    { type: "system", subtype: "stop_hook_summary", uuid: uuid(13), hookInfos: [] }, { type: "system", subtype: "api_error", uuid: uuid(14), level: "error", error: {} },
    { type: "system", subtype: "compact_boundary", uuid: uuid(15), content: "Conversation compacted", level: "info" },
    { type: "future-ledger", sessionId: id, entries: [1, 2] }, { type: "future-row", uuid: uuid(16), isMeta: true, content: "hidden" },
    { type: "system", subtype: "future_meta", uuid: uuid(17), isMeta: true, level: "info", content: "hidden" },
    // A worker's line in the main transcript is skipped before conversion, as before.
    { type: "future-row", uuid: uuid(18), isSidechain: true },
  ];
  for (const record of out) assert.deepEqual(convert(record), [], JSON.stringify(record).slice(0, 80));
});

test("only visible words travel, terminal escapes and credentials removed, cut to the bounds", () => {
  const secret = "sk-ant-api03-" + "A".repeat(40);
  const long = `\u001b[31mWarning\u001b[0m: api_key=${secret} password: "hunter2" ` + "word ".repeat(2000);
  const [item] = strip(convert({ type: "system", subtype: "future_warning", uuid: uuid(20), level: "warning", content: long, token: "raw-token-field" }));
  assert.ok(item?.kind === "generic_item");
  assert.equal(item.visibility, "visible");
  assert.ok(item.preview!.startsWith("Warning: api_key="), item.preview);
  assert.ok(item.preview!.length <= GENERIC_PREVIEW_CHARS);
  assert.ok(typeof item.detail === "string" && item.detail.length <= GENERIC_DETAIL_CHARS);
  const all = JSON.stringify(item);
  for (const leaked of [secret, "hunter2", "raw-token-field", "\u001b"]) assert.ok(!all.includes(leaked), `${JSON.stringify(leaked)} must not travel`);
  // A kind is an identifier, never markup or a sentence.
  const [odd] = strip(convert({ type: "<img src=x onerror=alert(1)>" + "z".repeat(100), uuid: uuid(21) }));
  assert.ok(odd?.kind === "generic_item");
  assert.match(odd.sourceKind, /^[\w.:-]{1,64}$/);
});

test("a known record whose shape breaks the conversion is a diagnostic, and the rest of the transcript still converts", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "generic-items-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const project = path.join(root, "projects", "project");
  fs.mkdirSync(project, { recursive: true });
  const broken = (tool: string, input: Record<string, unknown>, cwd: string): string => { if (tool === "Explode") throw new TypeError("boom: secret-in-message"); return summarize(tool, input, cwd); };
  const desktop = new DesktopSessions({ projects: path.join(root, "projects"), summarize: broken, excluded: () => new Set(), processes: () => "" });
  t.after(() => desktop.close());
  fs.writeFileSync(path.join(project, `${id}.jsonl`), [
    { type: "user", uuid: uuid(30), cwd: "/synthetic/project", timestamp: "2026-12-08T01:00:00Z", message: { content: "First" } },
    { type: "assistant", uuid: uuid(31), message: { id: "m31", model: "m", content: [{ type: "tool_use", id: "t31", name: "Explode", input: {} }] } },
    { type: "assistant", uuid: uuid(32), message: { id: "m32", model: "m", content: [{ type: "text", text: "Still here" }] } },
    { type: "user", uuid: uuid(33), message: { content: "Second" } },
  ].map(line).join("\n") + "\n");
  const events = desktop.log(id).tail().events;
  assert.deepEqual(events.map(e => e.kind), ["user", "generic_item", "assistant", "user"]);
  const diagnostic = events[1];
  assert.ok(diagnostic?.kind === "generic_item");
  assert.equal(diagnostic.visibility, "diagnostic");
  assert.equal(diagnostic.sourceKind, "assistant");
  assert.equal(diagnostic.sourceId, uuid(31));
  assert.equal(diagnostic.detail, "TypeError", "the error's name only, never its message or the record");
});

test("an app without genericItemsV1 gets a visible item as a plain notice in the same place; others as they are", () => {
  const visible: SessionEvent = { kind: "generic_item", sourceKind: "system:future_banner", sourceId: uuid(40), scope: "main", visibility: "visible", preview: "Context was trimmed.", detail: "Context was trimmed. More.", seq: 41, at: 1234 };
  const old = new Set<ClientFeature>(["activityV1"]);
  assert.deepEqual(clientEvent(visible, old), { kind: "notice", code: "desktop_settings_failed", text: "Context was trimmed.", seq: 41, at: 1234 });
  assert.equal(clientEvent(visible, new Set<ClientFeature>(["genericItemsV1"])), visible);
  // Nothing to show: it goes unchanged, under its seq (an older timeline folds past a kind it does not know).
  const kindOnly: SessionEvent = { kind: "generic_item", sourceKind: "brand-new-row", scope: "main", visibility: "unknown", seq: 42, at: 1300 };
  assert.equal(clientEvent(kindOnly, old), kindOnly);
  const view = reduce([{ kind: "user", text: "hi", clientMsgId: "m1", seq: 40, at: 1 }, clientEvent(visible, old), clientEvent(kindOnly, old)]);
  assert.equal(view.lastSeq, 42);
  assert.deepEqual(view.items.map(item => item.type), ["user", "notice", "generic"]);
});

test("the timeline draws a generic item as plain text with its detail behind a fold, keyed by its record", () => {
  setLang("en");
  const ui: UI = {
    now: 1_700_000_000_000, link: { state: "open", attempt: 0, nextAt: null, lastRx: 1, downSince: null },
    host: { name: "Mac", version: "t", routerOk: true }, home: "/Users/me", sessions: [], models: [], sheet: null,
    draft: { cwd: null, model: null, effort: null }, expanded: new Map(), workersOpen: false, permOpen: new Set(), toast: null, pins: [], folded: [], query: "", homeLimit: 40,
  };
  const view = reduce([
    { kind: "generic_item", sourceKind: "system:x", sourceId: uuid(50), scope: "main", visibility: "visible", preview: "<b>bold</b> words", detail: "<b>bold</b> words\nand more", seq: 1, at: 1 },
    { kind: "generic_item", sourceKind: "system:x", sourceId: uuid(50), scope: "main", visibility: "visible", preview: "<b>bold</b> words", detail: "<b>bold</b> words\nand more", seq: 2, at: 2 },
    { kind: "generic_item", sourceKind: "brand-new-row", scope: "main", visibility: "unknown", seq: 3, at: 3 },
  ]);
  assert.equal(view.items.length, 2, "a later copy of the same record replaces its row");
  const [words, kind] = timelineItems(view);
  const html = V.item(words!, ui);
  assert.match(html, /<details class="generic"/);
  assert.ok(html.includes("&lt;b&gt;bold&lt;/b&gt; words") && !html.includes("<b>"));
  assert.match(V.item(kind!, ui), /<code>brand-new-row<\/code>/);
});


test("a known record of the wrong shape says so as a diagnostic instead of vanishing", () => {
  const assistant = strip(convert({ type: "assistant", uuid: uuid(60), message: { id: "m60", model: "m", content: "a plain string, not a block list" } }));
  assert.deepEqual(assistant, [{ kind: "generic_item", sourceKind: "assistant", sourceId: uuid(60), scope: "main", visibility: "diagnostic", detail: "unexpected shape" }]);
  assert.deepEqual(strip(convert({ type: "assistant", uuid: uuid(61) })).map(b => b.kind === "generic_item" ? b.visibility : b.kind), ["diagnostic"]);
  const turn = strip(convert({ type: "system", subtype: "turn_duration", uuid: uuid(62), durationMs: "1200" }));
  assert.deepEqual(turn, [{ kind: "generic_item", sourceKind: "system:turn_duration", sourceId: uuid(62), scope: "main", visibility: "diagnostic", detail: "unexpected shape" }]);
  assert.ok(!JSON.stringify(assistant).includes("plain string"), "never the record's content");
  // A meta line is never drawn: the filter comes before the shape is judged, so a misshapen one says nothing.
  assert.deepEqual(convert({ type: "assistant", uuid: uuid(64), isMeta: true, message: { id: "m64", model: "m", content: "a plain string" } }), []);
  assert.deepEqual(convert({ type: "assistant", uuid: uuid(65), isMeta: true }), []);
  assert.deepEqual(convert({ type: "system", subtype: "turn_duration", uuid: uuid(66), isMeta: true, durationMs: "1200" }), []);
  // The right shapes convert as before.
  assert.deepEqual(strip(convert({ type: "system", subtype: "turn_duration", uuid: uuid(63), durationMs: 1200 })), [{ kind: "result", ok: true, ms: 1200, turns: 1 }]);
});

test("unfamiliar blocks are keyed by their own id, else by their place in the whole message across payloads", () => {
  const first = genericBlocks([{ type: "future_card", text: "One" }], "msg_1", false, 0);
  const second = genericBlocks([{ type: "future_card", text: "Two" }], "msg_1", false, 1);
  assert.deepEqual([first[0]?.sourceId, second[0]?.sourceId], ["msg_1#0", "msg_1#1"], "two SDK payloads of one message do not collide");
  assert.equal(genericBlocks([{ type: "future_card", id: "blk_42", text: "Own id" }], "msg_1")[0]?.sourceId, "blk_42");
  assert.equal(genericBlocks([{ type: "future_card", id: "not an id!", text: "x" }], "msg_1", false, 3)[0]?.sourceId, "msg_1#3", "an id that may not travel is not used");
});

test("a banner rewritten under the same uuid is a new version; bookkeeping alone is not", () => {
  const hash = (value: unknown): number | undefined => transcriptEvents(line(value), "/synthetic/project", summarize).srcHash;
  const banner = { type: "system", subtype: "future_banner", uuid: uuid(70), level: "info", content: "First words" };
  assert.notEqual(hash(banner), hash({ ...banner, content: "Second words" }));
  // The level only decides whether the words are drawn: a rewrite of the level alone draws the same notice, so it is
  // not a second one (an app that keys its rows by seq would show it twice).
  assert.equal(hash(banner), hash({ ...banner, level: "warning" }));
  assert.notEqual(hash(banner), hash({ ...banner, level: undefined }), "without a level the words are not drawn at all");
  assert.equal(hash(banner), hash({ ...banner, cwd: "/elsewhere", gitBranch: "other" }));
});
