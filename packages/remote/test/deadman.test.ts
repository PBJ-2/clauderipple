// The host side of the dead-man switch: when work is active the host renews its room's watch, and
// after two idle minutes it takes it away; the recovery notice is sent once per outage, and the
// expired-login notice once per occurrence, both to every native/web subscriber.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DesktopProblemAlert, RelayWatch, parseWakeTime } from "../src/watch.ts";
import type { WatchDeps } from "../src/watch.ts";
import { WATCH_RENEW_MS, WATCH_RENEW_SLOW_MS, WATCH_SETTLE_MS, WATCH_TICK_MS, WATCH_TOKENS_MAX, outageBody, recoveredBody } from "../src/protocol.ts";
import type { HostControlMsg } from "../src/protocol.ts";

const TOKENS = [
  { token: "ExpoPushToken[one]", lang: "ko" as const },
  { token: "ExpoPushToken[two]", lang: "en" as const },
];

/** `undefined` takes a dependency away (a computer that offers no such clock). */
function fakeWatch(overrides: { [K in keyof WatchDeps]?: WatchDeps[K] | undefined } = {}) {
  let now = 5_000_000;
  // A clock that stops in sleep (Linux) and the kernel's sleep record (macOS); `advance` is time awake.
  let mono = 1_000;
  let wakeRecord = 1_796_000_000_000;
  let active = true;
  const sent: HostControlMsg[] = [];
  const recovered: number[] = [];
  const watch = new RelayWatch({
    active: () => active,
    targets: () => TOKENS,
    host: "host-key",
    send: (msg) => { sent.push(msg); return true; },
    recover: (minutes) => { recovered.push(minutes); },
    now: () => now,
    monotonic: () => mono,
    lastWake: () => wakeRecord,
    ...overrides as Partial<WatchDeps>,
  });
  return {
    watch, sent, recovered,
    setActive: (next: boolean) => { active = next; },
    advance: (ms: number) => { now += ms; mono += ms; },
    /** Asleep for `ms`: wall time moves, the kernel stamps the sleep, and `monotonic` stops unless told it counts sleep (macOS). */
    sleep: (ms: number, monoCountsSleep = false) => { now += ms; if (monoCountsSleep) mono += ms; wakeRecord += 1_000; },
    /** The wall clock is set forward by `ms` (an NTP correction): no clock but the calendar moves. */
    step: (ms: number) => { now += ms; },
    now: () => now,
    tick: () => watch.tick(),
  };
}

test("while work is active the watch is sent and renewed each minute; idle work takes it away at once", () => {
  const f = fakeWatch();
  f.tick();
  assert.deepEqual(f.sent, [{ t: "watch", tokens: TOKENS, host: "host-key" }]);
  f.advance(WATCH_RENEW_MS - 1_000);
  f.tick();
  assert.equal(f.sent.length, 1, "no renewal before the interval");
  f.advance(1_000);
  f.tick();
  assert.equal(f.sent.length, 2, "renewed at the interval");
  assert.deepEqual(f.sent[1], f.sent[0]);

  // `active` is Sessions.workActive, which itself stays true for two idle minutes after a run.
  f.setActive(false);
  f.tick();
  assert.deepEqual(f.sent.at(-1), { t: "unwatch" }, "idle work takes the watch away");
  // The timer keeps ticking while the computer is awake (a gap would read as sleep).
  for (let elapsed = 0; elapsed < WATCH_RENEW_MS * 3; elapsed += WATCH_TICK_MS) { f.advance(WATCH_TICK_MS); f.tick(); }
  assert.equal(f.sent.length, 3, "nothing more is sent until work starts again");

  f.setActive(true);
  f.tick();
  assert.deepEqual(f.sent.at(-1), f.sent[0], "work re-arms the watch immediately");
});

/** Stay awake for `ms`, ticking as the real timer does. */
function awake(f: ReturnType<typeof fakeWatch>, ms: number): void {
  for (let elapsed = 0; elapsed < ms; elapsed += WATCH_TICK_MS) { f.advance(WATCH_TICK_MS); f.tick(); }
}

test("a night of dark wakes is one outage: no re-arming and no recovery notice until the computer stays awake", () => {
  const f = fakeWatch();
  f.tick();
  assert.equal(f.sent.at(-1)?.t, "watch", "work arms the watch before the lid closes");

  // Asleep for 15 minutes; the room alerted 3 minutes in. A dark wake reconnects for 45 seconds.
  f.advance(15 * 60_000);
  const firedAt = f.now() - 12 * 60_000;
  f.tick();
  f.watch.hello(firedAt);
  assert.deepEqual(f.recovered, [], "no 'connected again' during a dark wake");
  assert.equal(f.sent.filter((m) => m.t === "cleared").length, 0, "the room keeps firedAt, so it cannot alert again");
  assert.equal(f.sent.at(-1)?.t, "unwatch", "a just-woken computer is not trusted with a watch");
  // The room answers every watch/unwatch with `fired`; the host must not answer back each time.
  const before = f.sent.length;
  f.watch.hello(firedAt);
  f.watch.hello(firedAt);
  assert.equal(f.sent.length, before, "no frame echoes back to a repeated fired");
  awake(f, 40_000);
  assert.equal(f.sent.filter((m) => m.t === "watch").length, 1, "still no watch during the dark wake");

  // Asleep again; the next dark wake hears the same outage.
  f.advance(14 * 60_000);
  f.tick();
  f.watch.hello(firedAt);
  assert.deepEqual(f.recovered, []);
  assert.equal(f.sent.filter((m) => m.t === "watch").length, 1);

  // Really back: once it has stayed awake WATCH_SETTLE_MS, one notice, one clear, and work re-arms.
  awake(f, WATCH_SETTLE_MS);
  assert.equal(f.recovered.length, 1, "one 'connected again' for the whole night");
  assert.ok(f.recovered[0]! >= 29, "the minutes count from the alert to the real return");
  assert.deepEqual(f.sent.filter((m) => m.t === "cleared"), [{ t: "cleared", firedAt }]);
  assert.equal(f.sent.at(-1)?.t, "watch", "work re-arms once the computer is settled");
  awake(f, WATCH_RENEW_MS);
  assert.equal(f.recovered.length, 1, "never twice");
});

test("a computer that settles while the relay is down keeps the recovery notice for the reconnect", () => {
  let open = true;
  const f = fakeWatch({ send: (msg) => { if (open) f.sent.push(msg); return open; } });
  f.tick();
  f.advance(15 * 60_000);
  const firedAt = f.now() - 12 * 60_000;
  f.tick();
  f.watch.hello(firedAt);
  open = false;
  awake(f, WATCH_SETTLE_MS * 2);
  assert.deepEqual(f.recovered, [], "nothing is pushed or marked reported while offline");
  open = true;
  f.watch.hello(firedAt);
  assert.equal(f.recovered.length, 1, "the room's fired on reconnect delivers it");
  assert.deepEqual(f.sent.filter((m) => m.t === "cleared"), [{ t: "cleared", firedAt }]);
});

test("a short sleep with work active does not re-arm the watch on a dark wake", () => {
  const f = fakeWatch();
  f.tick();
  f.advance(150_000);
  f.tick();
  assert.deepEqual(f.sent.at(-1), { t: "unwatch" }, "the watch from before the sleep is taken away");
  awake(f, WATCH_SETTLE_MS - WATCH_TICK_MS);
  assert.equal(f.sent.filter((m) => m.t === "watch").length, 1, "not re-armed before the computer settles");
  awake(f, WATCH_TICK_MS);
  assert.equal(f.sent.at(-1)?.t, "watch", "re-armed once settled");
});

/**
 * A closed lid on 2026-12-04 00:10-00:28 (pmset): dark wakes of ~45 s with 7-12 s sleeps between
 * them, never a tick gap near WATCH_WAKE_GAP_MS. `only` says which sleep test the computer offers.
 */
function darkWakeChain(only: "kernel" | "monotonic") {
  const f = fakeWatch(only === "kernel" ? { monotonic: undefined } : { lastWake: undefined });
  f.tick();
  assert.equal(f.sent.at(-1)?.t, "watch", "work arms the watch before the lid closes");
  f.sleep(15 * 60_000, only === "kernel");
  const firedAt = f.now() - 12 * 60_000;
  f.tick();
  f.watch.hello(firedAt);
  // Twelve minutes of the chain: far past WATCH_SETTLE_MS of wall time since the first wake.
  for (let cycle = 0; cycle < 13; cycle++) {
    awake(f, 40_000);
    f.sleep(10_000, only === "kernel");
    f.tick();
  }
  assert.deepEqual(f.recovered, [], "no 'connected again' inside a chain of dark wakes");
  assert.equal(f.sent.filter((m) => m.t === "cleared").length, 0, "the room keeps firedAt, so it cannot alert again");
  assert.equal(f.sent.filter((m) => m.t === "watch").length, 1, "never re-armed inside the chain");
  // Opened and left awake: one notice, one clear, and work re-arms.
  awake(f, WATCH_SETTLE_MS);
  assert.equal(f.recovered.length, 1);
  assert.deepEqual(f.sent.filter((m) => m.t === "cleared"), [{ t: "cleared", firedAt }]);
  assert.equal(f.sent.at(-1)?.t, "watch");
}

test("a closed lid's dark wakes under 90 s apart never settle the host (macOS: the kernel's sleep record)", () => darkWakeChain("kernel"));
test("a closed lid's dark wakes under 90 s apart never settle the host (Linux: a clock that stops in sleep)", () => darkWakeChain("monotonic"));

test("a late timer without a sleep is not a wake, so real work keeps its watch armed", () => {
  const f = fakeWatch();
  f.tick();
  // A blocked event loop: the tick comes 20 s late, but no clock says the computer slept.
  f.advance(30_000);
  f.tick();
  // Then half an hour of steady work: the watch is renewed and never taken away, so a host that
  // vanishes now (a dead battery, a crash, a lost network) is still reported by the room.
  awake(f, 30 * 60_000);
  assert.equal(f.sent.filter((m) => m.t === "unwatch").length, 0);
  assert.ok(f.sent.filter((m) => m.t === "watch").length > 20);
  assert.equal(f.sent.at(-1)?.t, "watch");
});

test("a sleep the OS announces takes the watch away at once, and nothing re-arms it until the computer settles", async () => {
  const f = fakeWatch();
  f.tick();
  assert.equal(f.sent.at(-1)?.t, "watch", "work (or its idle tail) has the watch armed when the lid closes");
  assert.equal(await f.watch.sleeping(), true);
  assert.deepEqual(f.sent.at(-1), { t: "unwatch" }, "the room holds no watch while the computer sleeps");
  // A sleep that was called off: the computer stays awake, and work re-arms only once it settles.
  awake(f, WATCH_SETTLE_MS - WATCH_TICK_MS);
  assert.equal(f.sent.filter((m) => m.t === "watch").length, 1);
  awake(f, WATCH_TICK_MS);
  assert.equal(f.sent.at(-1)?.t, "watch");
  // With the socket closed it says so, and the watch stays as the room last heard it.
  const closed = fakeWatch({ send: () => false });
  assert.equal(await closed.watch.sleeping(), false);
});

test("a sleep announcement says the watch is gone only once the unwatch has left the host", async () => {
  // Queued on an open socket, but still in its send buffer at the deadline: the network may stop
  // before the relay hears it, so the answer must not claim it was taken away.
  const waited: number[] = [];
  const stuck = fakeWatch({ flushed: async (ms) => { waited.push(ms); return false; } });
  stuck.tick();
  assert.equal(await stuck.watch.sleeping(), false);
  assert.deepEqual(stuck.sent.at(-1), { t: "unwatch" }, "the frame was still sent");
  assert.deepEqual(waited, [1_000], "waits at most a second, inside the tray's 1.5 s timeout");
  const drained = fakeWatch({ flushed: async () => true });
  drained.tick();
  assert.equal(await drained.watch.sleeping(), true);
  const broken = fakeWatch({ flushed: async () => { throw new Error("socket gone"); } });
  broken.tick();
  assert.equal(await broken.watch.sleeping(), false);
});

test("a forward wall-clock step during a turn is not a sleep where the kernel keeps a sleep record", () => {
  const f = fakeWatch();
  f.tick();
  assert.equal(f.sent.at(-1)?.t, "watch");
  // NTP sets the calendar 10 s forward between two ticks; the kernel's sleep record does not move.
  f.advance(WATCH_TICK_MS);
  f.step(10_000);
  f.tick();
  awake(f, WATCH_RENEW_MS);
  assert.equal(f.sent.filter((m) => m.t === "unwatch").length, 0, "the watch stays armed through the correction");
  assert.equal(f.sent.at(-1)?.t, "watch");
  // Without a kernel record (Linux) the same skew is still how a sleep is seen.
  const linux = fakeWatch({ lastWake: undefined });
  linux.tick();
  linux.sleep(20_000);
  linux.tick();
  assert.deepEqual(linux.sent.at(-1), { t: "unwatch" });
});

test("a lid opened and used re-arms the watch at once; a dark wake with no input keeps the hold (macOS)", () => {
  let inputAt = 0;
  const f = fakeWatch({ userIdle: () => f.now() - inputAt });
  inputAt = f.now();
  f.tick();
  assert.equal(f.sent.at(-1)?.t, "watch", "a long turn has the watch armed");
  // The lid closes for 20 s; the wake is seen on the next tick, and nobody has touched anything yet.
  f.sleep(20_000, true);
  f.tick();
  assert.deepEqual(f.sent.at(-1), { t: "unwatch" });
  // The relay's socket comes back while the room is still holding an outage from before.
  const firedAt = f.now() - 60_000;
  f.watch.hello(firedAt);
  assert.deepEqual(f.recovered, [], "nothing said before anyone is seen at the computer");
  // The person types: the next tick trusts the wake, re-arms, and says the outage is over once.
  f.advance(3_000);
  inputAt = f.now();
  f.advance(WATCH_TICK_MS - 3_000);
  f.tick();
  assert.equal(f.recovered.length, 1);
  assert.deepEqual(f.sent.filter((m) => m.t === "cleared"), [{ t: "cleared", firedAt }]);
  assert.equal(f.sent.at(-1)?.t, "watch", "re-armed long before WATCH_SETTLE_MS, so a Wi-Fi drop now is reported");

  // A dark wake: the lid stays shut, the last input is from before the sleep, so the hold stays.
  f.sleep(10 * 60_000, true);
  f.tick();
  assert.deepEqual(f.sent.at(-1), { t: "unwatch" });
  awake(f, WATCH_SETTLE_MS - WATCH_TICK_MS);
  assert.deepEqual(f.sent.at(-1), { t: "unwatch" }, "no input since the wake: not re-armed inside the hold");
  awake(f, WATCH_TICK_MS);
  assert.equal(f.sent.at(-1)?.t, "watch", "re-armed once settled, as before");
});

test("the kernel's sleep record is read as sleep/wake times and only its change counts", () => {
  const text = "{ sec = 1796648171, usec = 264623 } Mon Dec  7 21:56:11 2026\n{ sec = 1796648171, usec = 393168 } Mon Dec  7 21:56:11 2026\n";
  assert.equal(parseWakeTime(text), 1796648171393);
  assert.equal(parseWakeTime(""), null);
  let record: number | null = null;
  const f = fakeWatch({ lastWake: () => record, monotonic: undefined });
  f.tick();
  awake(f, WATCH_SETTLE_MS);
  assert.equal(f.sent.filter((m) => m.t === "unwatch").length, 0, "an unreadable record changes nothing");
  record = 5;
  f.advance(WATCH_TICK_MS);
  f.tick();
  assert.equal(f.sent.filter((m) => m.t === "unwatch").length, 0, "the first reading is a baseline, not a wake");
  record = 6;
  f.advance(WATCH_TICK_MS);
  f.tick();
  assert.deepEqual(f.sent.at(-1), { t: "unwatch" }, "a new record is a sleep: the watch waits for the computer to settle");
});

test("an outage already reported is cleared at once, even on a dark wake", () => {
  const f = fakeWatch();
  f.tick();
  f.watch.hello(1_000_000);
  assert.deepEqual(f.recovered.length, 1);
  f.advance(10 * 60_000);
  f.tick();
  f.watch.hello(1_000_000);
  assert.equal(f.recovered.length, 1);
  assert.equal(f.sent.filter((m) => m.t === "cleared").length, 2, "the room is told again so it stops repeating");
});

test("a host that starts idle clears a stale watch left by its previous process", () => {
  const f = fakeWatch();
  f.setActive(false);
  f.tick();
  assert.deepEqual(f.sent, [{ t: "unwatch" }], "the first control frame always clears the room");
  f.tick();
  assert.equal(f.sent.length, 1);
});

test("with no native device there is nothing to watch, so no watch is left behind", () => {
  const f = fakeWatch({ targets: () => [] });
  f.tick();
  assert.deepEqual(f.sent, [{ t: "unwatch" }]);
  f.advance(WATCH_RENEW_MS);
  f.tick();
  assert.equal(f.sent.length, 1);
});

test("at most WATCH_TOKENS_MAX devices travel in a watch", () => {
  const many = Array.from({ length: WATCH_TOKENS_MAX + 3 }, (_, i) => ({ token: `ExpoPushToken[d${i}]`, lang: "ko" as const }));
  const f = fakeWatch({ targets: () => many });
  f.tick();
  const first = f.sent[0];
  assert.equal(first?.t, "watch");
  assert.equal(first?.t === "watch" ? first.tokens.length : 0, WATCH_TOKENS_MAX);
});

test("the recovery notice is sent once per outage with whole minutes, and is cleared with the room", () => {
  const f = fakeWatch();
  f.setActive(false);
  const firedAt = f.now() - 5 * 60_000 - 20_000;
  f.watch.hello(firedAt);
  assert.deepEqual(f.recovered, [5], "rounded to whole minutes");
  assert.deepEqual(f.sent.filter((m) => m.t === "cleared"), [{ t: "cleared", firedAt }]);
  assert.deepEqual(f.sent.at(-1), { t: "unwatch" }, "the idle hello also states that nothing is watched");
  // The room repeats the fired moment until its clear is heard: no second notice, but the clear goes again.
  f.watch.hello(firedAt);
  assert.deepEqual(f.recovered, [5]);
  assert.equal(f.sent.filter((m) => m.t === "cleared").length, 2);
  // A different outage is a new notice; under a minute still says one.
  const recent = f.now() - 5_000;
  f.watch.hello(recent);
  assert.deepEqual(f.recovered, [5, 1]);
});

test("a reported outage survives a host restart, so the same notice is not sent twice", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "watch-state-"));
  try {
    const stateFile = path.join(dir, "watch.json");
    const first = fakeWatch({ stateFile });
    first.setActive(false);
    first.watch.hello(1_000_000);
    assert.deepEqual(first.recovered, [67]);

    const second = fakeWatch({ stateFile });
    second.setActive(false);
    second.watch.hello(1_000_000);
    assert.deepEqual(second.recovered, [], "the new process remembers it already reported this outage");
    assert.ok(second.sent.some((m) => m.t === "cleared"));
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test("a fired frame is handled after the watch was taken away, so the recovery notice is not lost", () => {
  const f = fakeWatch();
  f.tick();
  f.setActive(false);
  f.tick();
  assert.deepEqual(f.sent.at(-1), { t: "unwatch" }, "the idle host dropped its watch on the same socket");
  // The room answers that unwatch with what it did while the computer slept. Nothing is being
  // watched now, but the notice still goes out — once — and the room is cleared.
  const firedAt = f.now() - 4 * 60_000;
  f.watch.hello(firedAt);
  assert.deepEqual(f.recovered, [4]);
  assert.ok(f.sent.some((m) => m.t === "cleared" && m.firedAt === firedAt), "the outage is acknowledged");
  assert.deepEqual(f.sent.at(-1), { t: "unwatch" }, "the idle hello states it again on the new socket");
  assert.equal(f.sent.filter((m) => m.t === "watch").length, 1, "an idle host does not re-arm");
  f.watch.hello(firedAt);
  assert.deepEqual(f.recovered, [4], "the same outage is not reported twice");
});

test("a hello while work is active renews the watch at once on the new socket", () => {
  const f = fakeWatch();
  f.tick();
  f.advance(WATCH_RENEW_MS / 2);
  f.watch.hello();
  assert.equal(f.sent.filter((m) => m.t === "watch").length, 2, "reconnected: renewed ahead of the interval");
});

test("a hello states the current state even when the host believes the room already heard it", () => {
  const f = fakeWatch();
  f.tick();
  assert.equal(f.sent.at(-1)?.t, "watch");
  f.setActive(false);
  f.tick();
  assert.deepEqual(f.sent.at(-1), { t: "unwatch" }, "the idle tick sent an unwatch on the old socket");
  // That send returned true, yet the socket died with the frame: the room still holds the watch.
  // The next control socket must be told outright, or an idle connected PC trips the alarm.
  f.watch.hello();
  assert.deepEqual(f.sent.at(-1), { t: "unwatch" }, "the new socket is told, not trusted");
  assert.equal(f.sent.filter((m) => m.t === "unwatch").length, 2);
  // And an active host re-sends its watch even though it believes its earlier one is still held.
  f.setActive(true);
  f.watch.hello();
  assert.deepEqual(f.sent.at(-1), f.sent[0], "the active hello renews the watch on the new socket");
});

test("against a relay that judges by pings, the watch carries the flag and renews rarely; a change of devices goes out at once", () => {
  let targets = TOKENS;
  const f = fakeWatch({ targets: () => targets });
  f.watch.hello(undefined, { watchPing: true });
  f.tick();
  const watches = (): HostControlMsg[] => f.sent.filter((m) => m.t === "watch");
  assert.deepEqual(watches().at(-1), { t: "watch", tokens: TOKENS, host: "host-key", ping: true });
  const first = watches().length;
  awake(f, WATCH_RENEW_SLOW_MS - WATCH_TICK_MS);
  assert.equal(watches().length, first, "no renewal for half an hour: the room follows the host's pings");
  targets = [TOKENS[0]!];
  awake(f, WATCH_TICK_MS);
  assert.equal(watches().length, first + 1, "a new device list is not held back for the slow renewal");
  assert.deepEqual((watches().at(-1) as { tokens: unknown }).tokens, [TOKENS[0]]);
  awake(f, WATCH_RENEW_SLOW_MS);
  assert.equal(watches().length, first + 2, "and the slow renewal still resyncs");
});

test("an older relay (its hello says nothing) keeps the minute and sends no flag; so does a relay that lost the capability", () => {
  const f = fakeWatch();
  f.watch.hello(undefined, { watchPing: false });
  f.tick();
  assert.deepEqual(f.sent.at(-1), { t: "watch", tokens: TOKENS, host: "host-key" }, "no `ping` for a relay that never promised it");
  awake(f, WATCH_RENEW_MS * 5);
  assert.equal(f.sent.filter((m) => m.t === "watch").length, 1 + 5, "renewed every minute as before");
  // The same host meets a relay that judges by pings on its next socket...
  f.watch.hello(undefined, { watchPing: true });
  assert.deepEqual(f.sent.at(-1), { t: "watch", tokens: TOKENS, host: "host-key", ping: true });
  // ...and then an older deploy again: the minute and the plain frame come back with that socket.
  f.watch.hello(undefined, { watchPing: false });
  assert.deepEqual(f.sent.at(-1), { t: "watch", tokens: TOKENS, host: "host-key" });
  const n = f.sent.length;
  awake(f, WATCH_RENEW_MS);
  assert.equal(f.sent.length, n + 1);
});

test("a `fired` frame does not change what the relay was understood to support", () => {
  const f = fakeWatch();
  f.watch.hello(undefined, { watchPing: true });
  f.watch.hello(Date.now() - 120_000); // the relay's `fired` frame carries no capabilities
  assert.equal((f.sent.filter((m) => m.t === "watch").at(-1) as { ping?: true }).ping, true);
});

test("the fixed Korean copy is the owner's, with whole minutes in the recovery line", () => {
  assert.equal(outageBody("disconnected", "ko"), "PC와의 연결이 끊어졌습니다. 진행 중이던 작업이 중단되었을 수 있으니 PC의 네트워크와 전원 상태를 확인해 주세요.");
  assert.equal(recoveredBody("ko", 1), "PC가 다시 연결되었습니다. 약 1분 동안 연결이 끊어져 있었습니다.");
  assert.equal(recoveredBody("ko", 12), "PC가 다시 연결되었습니다. 약 12분 동안 연결이 끊어져 있었습니다.");
  assert.equal(outageBody("loginExpired", "ko"), "PC의 Claude 로그인이 만료되어 작업을 계속 진행할 수 없습니다. PC에서 다시 로그인해 주세요.");
  assert.equal(recoveredBody("en", 1), "The PC is connected again. It was disconnected for about 1 minute.");
});

test("the expired-login notice goes out once each time the problem starts while work is active", () => {
  let active = true;
  let pushes = 0;
  const alert = new DesktopProblemAlert(() => active, () => { pushes++; });
  assert.equal(alert.update(null), false);
  assert.equal(alert.update("로그인이 만료되었습니다"), true);
  assert.equal(alert.update("로그인이 만료되었습니다"), false, "still the same occurrence");
  assert.equal(alert.update("another auth message"), false, "a changed message is the same occurrence");
  assert.equal(pushes, 1);
  alert.update(null);
  active = false;
  assert.equal(alert.update("로그인이 만료되었습니다"), false, "not while nothing is running");
  assert.equal(pushes, 1);
  active = true;
  alert.update(null);
  assert.equal(alert.update("로그인이 만료되었습니다"), true, "a new expiry after a clear is a new notice");
  assert.equal(pushes, 2);
});

test("a login problem first seen while idle notifies when work starts while it persists", () => {
  let active = false;
  let pushes = 0;
  const alert = new DesktopProblemAlert(() => active, () => { pushes++; });
  assert.equal(alert.update("로그인이 만료되었습니다"), false, "nothing is running: the notice waits");
  assert.equal(pushes, 0);
  // Work starts while the problem persists: the re-check on the session update notifies once.
  active = true;
  assert.equal(alert.update("로그인이 만료되었습니다"), true, "the first moment problem and work meet");
  assert.equal(alert.update("로그인이 만료되었습니다"), false, "later re-checks do not repeat it");
  assert.equal(alert.update("another auth message"), false, "a changed message is the same occurrence");
  assert.equal(pushes, 1);
  // A clear ends the occurrence, and the next problem is a new one.
  alert.update(null);
  assert.equal(alert.update("로그인이 만료되었습니다"), true);
  assert.equal(pushes, 2);
});
