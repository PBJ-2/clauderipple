// Rows the phone already drew keep their key and their place as later events arrive (2026-12-01,
// measured on two Claude app sessions' logs: a background worker's end row was replaced by the next
// call's group, and the closing box was pushed down by the words that followed it).
import test from "node:test";
import assert from "node:assert/strict";
import { reduce, timelineItems } from "../web/timeline.ts";
import type { EventBody, SessionEvent } from "../src/protocol.ts";

const sequence = (bodies: EventBody[]): SessionEvent[] => bodies.map((body, i) => ({ ...body, seq: i + 1, at: 1_000 + i * 10 } as SessionEvent));
const call = (msg: string, id: string, name: string, input: unknown = {}): EventBody => ({ kind: "assistant", msg, model: "m", text: "", tools: [{ id, name, summary: name, input: JSON.stringify(input) }] });
const say = (msg: string, text: string): EventBody => ({ kind: "assistant", msg, model: "m", text, tools: [] });
const rowsAt = (events: SessionEvent[], n: number) => timelineItems(reduce(events.slice(0, n))).map(row => row.key);

/** Every prefix of `events` keeps the rows of the one before it in the same order, with the same keys. */
function assertStable(events: SessionEvent[]): void {
  let before: string[] = [];
  for (let n = 1; n <= events.length; n++) {
    const after = rowsAt(events, n);
    const kept = before.filter(key => after.includes(key));
    assert.deepEqual(kept, before, `after seq ${n}, a row drawn before vanished: ${before.filter(key => !after.includes(key)).join()}`);
    assert.deepEqual(after.filter(key => before.includes(key)), kept, `after seq ${n}, rows changed order`);
    before = after;
  }
}

test("a background worker's end that no group took stays its own row when the next call comes", () => {
  const events = sequence([
    { kind: "state", state: "running" },
    // The host writes a worker's start before its call (desktop.ts transcriptEvents), as one line's events.
    { kind: "subagent", toolUseId: "agent-1", sub: "sub-agent-1", description: "review", model: null, status: "running", steps: 0, background: true },
    call("m1", "agent-1", "Agent", { description: "review", prompt: "go", run_in_background: true }),
    say("m2", "I started a review."),
    { kind: "tool_result", toolUseId: "agent-1", ok: true, text: "done" },
    { kind: "subagent", toolUseId: "agent-1", sub: "sub-agent-1", description: "review", model: null, status: "done", steps: 3, background: true },
    // The next step is a call with no words before it (each Claude app line holds one block).
    call("m3", "bash-1", "Bash", { command: "ls" }),
    say("m4", "The review is back."),
  ]);
  assertStable(events);
  const rows = timelineItems(reduce(events));
  const end = rows.find(row => row.type === "toolGroup" && row.key.endsWith(":end0"));
  assert.ok(end?.type === "toolGroup" && end.finished?.length === 1, "the end keeps its own row");
  assert.deepEqual(rows.map(row => row.type), ["toolGroup", "assistant", "toolGroup", "toolGroup", "assistant"]);
});

test("the closing box waits for its turn to end, then stays where it was drawn when the next turn starts", () => {
  const box = call("w", "wrap-1", "mcp__ccd_turn__wrap_up", { recap: "Done.", ask: "Ship it?", actions: [{ label: "Ship" }] });
  const events = sequence([
    { kind: "state", state: "running" },
    call("m1", "bash-1", "Bash"),
    box,
    say("m2", "Here is the summary."),
    { kind: "state", state: "idle" },
    { kind: "state", state: "running" },
    call("m3", "bash-2", "Bash"),
  ]);
  assertStable(events);
  assert.deepEqual(timelineItems(reduce(events.slice(0, 4))).map(row => row.type), ["toolGroup", "assistant"], "no box while its turn runs");
  assert.deepEqual(timelineItems(reduce(events.slice(0, 5))).map(row => row.type), ["toolGroup", "assistant", "wrapUp"], "drawn under the closing words when the turn ends");
  assert.deepEqual(timelineItems(reduce(events.slice(0, 6))).map(row => row.type), ["toolGroup", "assistant", "wrapUp"], "a new turn does not take it back");
  // A caller that does not say when the turn ended (an older screen) draws the box at once, as before.
  const view = reduce(events.slice(0, 3));
  assert.equal(timelineItems({ items: view.items, state: view.state }).at(-1)?.type, "wrapUp");
});

test("a box whose call arrived after the turn already read as ended is drawn at once", () => {
  const events = sequence([
    { kind: "state", state: "idle" },
    call("w", "wrap-1", "mcp__ccd_turn__wrap_up", { recap: "Done.", ask: "Ship it?", actions: [{ label: "Ship" }] }),
    { kind: "state", state: "running" },
  ]);
  assertStable(events);
  assert.equal(timelineItems(reduce(events)).at(-1)?.type, "wrapUp");
});

test("streamed words grow in their row and the finished message replaces it in place", () => {
  const events = sequence([
    { kind: "state", state: "running" },
    call("m1", "bash-1", "Bash"),
    { kind: "delta", msg: "msg_2:0", text: "Half" },
    { kind: "delta", msg: "msg_2:0", text: " an answer" },
    say("msg_2:0", "Half an answer"),
    call("m3", "bash-2", "Bash"),
  ]);
  assertStable(events);
  const answers = timelineItems(reduce(events)).filter(row => row.type === "assistant");
  assert.equal(answers.length, 1);
  assert.equal(answers[0]?.type === "assistant" && answers[0].text, "Half an answer");
});
