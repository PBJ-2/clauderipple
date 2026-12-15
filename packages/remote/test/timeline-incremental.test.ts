// The incremental reduction must be the full reduction, whatever the batches: a screen that folds
// only the new events of each batch shows exactly what `reduce` over everything would show.
import test from "node:test";
import assert from "node:assert/strict";
import { IncrementalTimeline, reduce, timelineItems, type Outgoing } from "../web/timeline.ts";
import type { EventBody, SessionEvent, ToolCall } from "../src/protocol.ts";

test("deferring a partial page's state does not change the web projection or revive a finished row", () => {
  const timeline = new IncrementalTimeline();
  const first: SessionEvent = { kind: "delta", seq: 12, at: 12, msg: "a", text: "pending" };
  const items = [first];
  const active = (events: SessionEvent[], partial: boolean, defer: boolean) =>
    timeline.view(events, [], !partial, defer).items.some(item => item.type === "assistant" && item.streaming);
  assert.equal(active(items, true, true), true);
  assert.deepEqual(timeline.view(items), reduce(items));
  assert.equal(active(items, true, false), false);
  assert.equal(active(items, true, true), true);
  assert.equal(active(items, false, true), false);
  assert.equal(active([...items, { kind: "result", seq: 13, at: 13, ok: true, ms: 1, turns: 1 }], true, true), false);
});

/** A small deterministic generator (mulberry32), so a failing seed can be replayed. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Events that reuse a few message, tool, worker and permission ids, so streams, results, decisions and replacements meet. */
function stream(rand: () => number, length: number): SessionEvent[] {
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
  const msgs = ["m1", "m2", "m3"], tools = ["t1", "t2", "t3", "t4"], subs = ["w1", "w2"], perms = ["p1", "p2"];
  // A message always carries the same calls, as the host's does; a result may name any call, even one not drawn yet.
  const calls: Record<string, ToolCall[]> = {
    m1: [{ id: "t1", name: "Read", summary: "a file", input: "{}" }],
    m2: [{ id: "t2", name: "Bash", summary: "tests", input: "" }, { id: "t3", name: "mcp__ccd_session__mark_chapter", summary: "", input: "{\"title\":\"T\"}" }],
    m3: [{ id: "t4", name: "Agent", summary: "worker", input: "{}" }],
  };
  const events: SessionEvent[] = [];
  let seq = 0;
  for (let i = 0; i < length; i++) {
    seq += rand() < 0.1 ? 3 : 1;
    const msg = pick(msgs);
    const roll = rand();
    let body: EventBody;
    if (roll < 0.08) body = { kind: "user", text: pick(["hello", "", "/compact", "/clear", "more please"]), clientMsgId: pick(["c1", "c2", "c3", "c4"]) };
    else if (roll < 0.13) body = { kind: "turn", model: pick(["a", "b"]), effort: pick(["low", "high", null] as const) };
    else if (roll < 0.2) body = { kind: "thinking", msg, block: Math.floor(rand() * 2), text: pick(["hm", "ok", ""]), ...(rand() < 0.6 ? { delta: true } : {}) };
    else if (roll < 0.25) body = { kind: "narration", msg, block: Math.floor(rand() * 2), text: "next step" };
    else if (roll < 0.45) body = { kind: "delta", msg, text: pick(["a", "bc", " word"]) };
    else if (roll < 0.55) body = { kind: "assistant", msg, model: "a", text: pick(["done", "", "answer"]), tools: calls[msg]! };
    else if (roll < 0.65) body = { kind: "tool_result", toolUseId: pick(tools), ok: rand() < 0.8, text: "out" };
    else if (roll < 0.7) body = { kind: "subagent", toolUseId: pick(tools), sub: pick(subs), description: "d", model: null, status: pick(["running", "done", "failed", "stopped"] as const), steps: i, ...(rand() < 0.3 ? { background: true as const } : {}) };
    else if (roll < 0.76) body = { kind: "permission", id: pick(perms), tool: "Bash", title: "t", summary: "s", input: "i", canAlways: false };
    else if (roll < 0.81) body = { kind: "permission_decided", id: pick(perms), decision: pick(["allow", "deny"] as const) };
    else if (roll < 0.87) body = { kind: "result", ok: rand() < 0.8, ms: i, turns: 1 };
    else if (roll < 0.94) body = { kind: "state", state: pick(["running", "idle", "waiting", "starting", "error"] as const) };
    else if (roll < 0.97) body = { kind: "settings", reqId: pick(["r1", "r2"]), status: pick(["applied", "partial", "unknown"] as const) };
    else body = { kind: "notice", code: pick(["interrupted", "host_restarted", "resumed"] as const) };
    events.push({ ...body, seq, at: 1000 + i } as SessionEvent);
    // A repeated sequence number: the second copy must be ignored by both.
    if (rand() < 0.04) events.push({ ...events.at(-1)!, text: "replayed" } as SessionEvent);
  }
  return events;
}

const outboxes: Outgoing[][] = [
  [],
  [{ clientMsgId: "c1", text: "queued", at: 5, state: "pending" }],
  [{ clientMsgId: "c9", text: "photo", at: 6, state: "uploading", sent: 1, total: 3, previews: ["file:///a"] }, { clientMsgId: "c9", text: "photo again", at: 7, state: "failed", error: "no" }],
];

test("incremental batches show exactly what the full reduction shows (property over random streams)", () => {
  for (let seed = 1; seed <= 150; seed++) {
    const rand = random(seed);
    const events = stream(rand, Math.floor(rand() * 70));
    const atStart = rand() < 0.5;
    const outbox = outboxes[seed % outboxes.length]!;
    const incremental = new IncrementalTimeline();
    for (let end = 0; end <= events.length;) {
      const prefix = events.slice(0, end);
      const view = incremental.view(prefix, outbox, atStart);
      const full = reduce(prefix, outbox, atStart);
      assert.deepEqual(view, full, `seed ${seed}, ${end} events`);
      assert.deepEqual(timelineItems(view), timelineItems(full), `seed ${seed}, ${end} events (timeline rows)`);
      if (end === events.length) break;
      end = Math.min(events.length, end + 1 + Math.floor(rand() * 6));
    }
  }
});

test("a list that is not an extension (an older page, a replaced event, another session) starts over", () => {
  for (let seed = 200; seed < 260; seed++) {
    const rand = random(seed);
    const events = stream(rand, 40);
    const incremental = new IncrementalTimeline();
    const half = Math.floor(events.length / 2);
    incremental.view(events.slice(half), [], false);
    // An older page lands in front: the later events are not simply followed by new ones.
    assert.deepEqual(incremental.view(events, [], false), reduce(events, [], false), `seed ${seed}: prepended page`);
    // The first page becomes complete: `atStart` changes the rows and the turn numbers.
    assert.deepEqual(incremental.view(events, [], true), reduce(events, [], true), `seed ${seed}: atStart`);
    // One event of the list is replaced by a new object with different content.
    const edited = events.map((e, i) => i === half ? { ...e, text: "edited", msg: "m1" } as SessionEvent : e);
    assert.deepEqual(incremental.view(edited, [], true), reduce(edited, [], true), `seed ${seed}: replaced event`);
    // Another conversation altogether.
    const other = stream(random(seed + 1000), 25);
    assert.deepEqual(incremental.view(other, [], true), reduce(other, [], true), `seed ${seed}: another session`);
    // And a shorter list than the last one.
    assert.deepEqual(incremental.view(other.slice(0, 5), [], true), reduce(other.slice(0, 5), [], true), `seed ${seed}: shorter`);
  }
});

test("a view already handed out does not change when later events are folded in", () => {
  const events: SessionEvent[] = [
    { kind: "state", state: "running", seq: 1, at: 1 },
    { kind: "delta", msg: "m", text: "Hel", seq: 2, at: 2 },
  ];
  const incremental = new IncrementalTimeline();
  const first = incremental.view(events, [], false);
  const frozen = JSON.stringify(first);
  incremental.view([...events, { kind: "delta", msg: "m", text: "lo", seq: 3, at: 3 }, { kind: "state", state: "idle", seq: 4, at: 4 }], [], false);
  assert.equal(JSON.stringify(first), frozen, "the earlier view still reads as it did");
  const streaming = first.items.find(i => i.type === "assistant");
  assert.ok(streaming?.type === "assistant" && streaming.streaming && streaming.text === "Hel");
});

test("the end of a turn settles a stream without touching the folded state (idle, then running again)", () => {
  const base: SessionEvent[] = [
    { kind: "state", state: "running", seq: 1, at: 1 },
    { kind: "delta", msg: "m", text: "Hi", seq: 2, at: 2 },
    { kind: "state", state: "idle", seq: 3, at: 3 },
  ];
  const incremental = new IncrementalTimeline();
  const settled = incremental.view(base, [], false);
  assert.equal(settled.items.find(i => i.type === "assistant" && i.streaming), undefined, "idle ends the stream");
  const more: SessionEvent[] = [...base, { kind: "state", state: "running", seq: 4, at: 4 }, { kind: "delta", msg: "m", text: "!", seq: 5, at: 5 }];
  assert.deepEqual(incremental.view(more, [], false), reduce(more, [], false));
});
