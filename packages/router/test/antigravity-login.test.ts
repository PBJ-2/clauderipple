// agy signed in to another account under the router's live agy processes (2026-12-17): the pool retires
// those started on the old account, as it does those whose binary was replaced (login.ts, pool.ts). The
// keychain, agy and its logs are never touched here: the watcher's side effects are injected.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AgyPool } from "../src/providers/antigravity-cli/pool.ts";
import { AgyLogin, accountHash, parseKeychainStamp, parseLoginAccount, type LoginDeps, type LoginProcess } from "../src/providers/antigravity-cli/login.ts";
import type { AgySession } from "../src/providers/antigravity-cli/session.ts";
import type { BindingStore } from "../src/providers/antigravity-cli/bindings.ts";

// `security find-generic-password -s gemini -a antigravity-unified` (no -g/-w: attributes only), as
// captured on 2026-12-17 after the owner's sign-in at 17:18:04 KST.
const CAPTURED = `keychain: "/Users/someone/Library/Keychains/login.keychain-db"
version: 512
class: "genp"
attributes:
    0x00000007 <blob>="gemini"
    0x00000008 <blob>=<NULL>
    "acct"<blob>="antigravity-unified"
    "cdat"<timedate>=0x32303236313231373037333431395A00  "20261217073419Z\\000"
    "crtr"<uint32>=<NULL>
    "mdat"<timedate>=0x32303236313231373038313830345A00  "20261217081804Z\\000"
    "svce"<blob>="gemini"
    "type"<uint32>=<NULL>
`;

test("the keychain stamp is the item's creation and modification times; nothing found is no stamp", () => {
  assert.equal(parseKeychainStamp(CAPTURED), "20261217073419Z/20261217081804Z");
  assert.equal(parseKeychainStamp("security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain."), undefined);
  assert.equal(parseKeychainStamp(""), undefined);
});

test("the account is read from agy's log line and kept only as a hash", () => {
  const log = "I1217 17:21:52.006114       1 server_oauth.go:382] applyAuthResult: email=someone@example.com, authMethod=consumer, quotaProject=\n";
  assert.equal(parseLoginAccount(log), accountHash("someone@example.com"));
  assert.notEqual(parseLoginAccount(log), parseLoginAccount(log.replace("someone", "other")));
  assert.doesNotMatch(parseLoginAccount(log)!, /@/);
  assert.equal(parseLoginAccount("I1217 keyring.go:51] keyringAuth: loaded unified token"), undefined);
});

type Fake = AgySession & { killed: boolean; closed: boolean };
let pids = 1000;
function fakeSession(started = Date.now() - 60_000): Fake {
  const session = {
    child: { pid: ++pids }, sessionId: `s-${pids}`, alive: true, backgroundUntil: 0, home: "/nowhere", startedAt: started,
    cli: "/fake/agy", env: {}, killed: false, closed: false, exit: Promise.resolve(),
    outdated: () => undefined,
    kill() { session.killed = true; session.alive = false; },
    async close() { session.closed = true; session.alive = false; },
  };
  return session as unknown as Fake;
}

/** The watcher with every side effect scripted: one watch, a stamp, a probe answer, each process's account. */
function rig() {
  const state = {
    stamp: "A" as string | undefined,
    current: "old" as string | undefined | Promise<string | undefined>,
    accounts: new Map<number, string | undefined>(),
    probes: 0, stamps: 0, watching: 0, closedWatches: 0,
    fire: (() => {}) as () => void,
    /** A stamp that is different at every read (a token refreshed over and over). */
    moving: undefined as (() => string) | undefined,
  };
  const deps: LoginDeps = {
    debounceMs: 0,
    watch(onEvent) { state.watching++; state.fire = onEvent; return { close: () => { state.closedWatches++; } }; },
    async stamp() { state.stamps++; return state.moving ? state.moving() : state.stamp; },
    async probe() { state.probes++; return state.current; },
    account(process: LoginProcess) { return state.accounts.get(process.child.pid!); },
  };
  const login = new AgyLogin(deps);
  const warnings: string[] = [];
  const pool = new AgyPool({} as BindingStore, { idleMs: 60_000, maxIdle: 8, binaryCheckMs: 0 }, (m) => warnings.push(m), login);
  /** A sign-in write: the watched file fires, the debounced check runs. */
  const signIn = async (stamp: string, current: string | undefined | Promise<string | undefined>) => {
    state.stamp = stamp;
    state.current = current;
    state.fire();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await login.settled;
  };
  const warm = (key: string, account: string | undefined) => {
    const session = fakeSession();
    state.accounts.set(session.child.pid!, account);
    pool.adopt(key, session);
    pool.done(key, session);
    return session;
  };
  return { state, login, pool, warnings, signIn, warm };
}

test("nothing is watched while the pool holds no process, and the watch ends when the last one goes", async () => {
  const { state, login, pool, warm } = rig();
  assert.equal(login.armed, false);
  assert.equal(state.watching, 0);
  const session = warm("k1", "old");
  await login.settled;
  assert.equal(login.armed, true);
  assert.equal(state.watching, 1);
  assert.equal(pool.take("k1"), session);
  pool.kill("k1", session);
  assert.equal(login.armed, false);
  assert.equal(state.closedWatches, 1);
  assert.equal(state.probes, 0, "no event, no probe");
  await pool.close();
});

test("a sign-in to another account closes an idle process at once, logged without the address; its binding is kept", async () => {
  const { pool, warnings, signIn, warm } = rig();
  const session = warm("k1", "hash-of-first");
  await signIn("B", "hash-of-second");
  assert.equal(session.closed, true);
  assert.equal(pool.idleCount(), 0);
  assert.equal(pool.take("k1"), undefined, "the next turn reopens the conversation in a new process");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, new RegExp(`closed agy process ${session.child.pid} .*while idle: it runs on an agy sign-in that is no longer current — agy is now signed in to another account.*keeps its binding`));
  assert.doesNotMatch(warnings[0]!, /@|hash-of/, "no account named");
  await pool.close();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a token refresh being checked kills nothing: a turn waits for the probe, then goes to the warm process", async () => {
  const { pool, warnings, signIn, warm } = rig();
  await pool.loginSettled(10_000); // nothing pending (not even armed): no wait at all
  const session = warm("k1", "old");
  await pool.loginSettled(10_000);
  let answer: (account: string) => void = () => {};
  const pending = new Promise<string>((resolve) => { answer = resolve; });
  const check = signIn("B", pending);
  await sleep(15);
  let settled = false;
  const waited = pool.loginSettled(10_000).then(() => { settled = true; });
  await sleep(15);
  assert.equal(settled, false, "the turn waits while the probe runs");
  assert.equal(session.killed || session.closed, false, "a pending check retires nothing");
  answer("old"); // a refresh: the account is the same
  await check;
  await waited;
  assert.equal(settled, true);
  assert.equal(pool.take("k1"), session, "handed the warm process");
  assert.equal(session.killed || session.closed, false);
  assert.deepEqual(warnings, []);
  await pool.close();
});

test("a check that outlasts the wait hands the turn on normally: nothing is killed for it", async () => {
  const { pool, warnings, signIn, warm } = rig();
  const session = warm("k1", "old");
  await sleep(5);
  let answer: (account: string) => void = () => {};
  const pending = new Promise<string>((resolve) => { answer = resolve; });
  const check = signIn("B", pending);
  await sleep(15);
  const started = Date.now();
  await pool.loginSettled(30);
  assert.ok(Date.now() - started < 1_000, "bounded by maxMs");
  assert.equal(pool.take("k1"), session, "the turn goes to the warm process as it is");
  assert.equal(session.killed || session.closed, false);
  assert.deepEqual(warnings, []);
  answer("old");
  await check;
  await pool.close();
});

test("a switch confirmed after a turn took its process is seen by the adapter's recheck, by its cause", async () => {
  const { state, pool, signIn, warm } = rig();
  const session = warm("k1", "old");
  assert.equal(pool.take("k1"), session);
  assert.equal(pool.stale(session), undefined, "nothing changed yet");
  // The switch lands while the process is being set up (`configure`).
  await signIn("B", "new");
  const verdict = pool.stale(session);
  assert.equal(verdict?.login, true);
  assert.match(verdict!.reason, /another account/);
  // A replaced binary keeps its own cause (checked first).
  (session as unknown as { outdated: () => string }).outdated = () => "agy was replaced";
  assert.deepEqual(pool.stale(session), { reason: "agy was replaced", login: false });
  assert.equal(state.probes, 1);
  await pool.close();
});

test("a probe that cannot tell the account after a stamp change retires nothing and leaves the change to be checked again", async () => {
  const { state, login, pool, warnings, signIn, warm } = rig();
  const old = warm("k1", "old");
  await signIn("B", "new"); // the switch is known: old is retired
  assert.equal(old.closed, true);
  const second = warm("k2", "new");
  // The next write is a real switch back, but the probe fails.
  await signIn("C", undefined);
  assert.equal(second.closed, false, "unknown: nothing retired");
  assert.equal(pool.take("k2"), second);
  pool.done("k2", second);
  const fresh = fakeSession(Date.now());
  state.accounts.set(fresh.child.pid!, "other");
  pool.adopt("k3", fresh);
  pool.done("k3", fresh);
  assert.equal(fresh.closed, false, "no stale `current` retires a fresh process");
  const probes = state.probes;
  // Another event with the same stamp C: not adopted as checked, so it asks again.
  state.current = "other";
  state.fire();
  await sleep(10);
  await login.settled;
  assert.equal(state.probes, probes + 1, "re-probed");
  assert.equal(second.closed, true, "now known: the process on the other account goes");
  assert.equal(fresh.closed, false);
  assert.equal(warnings.length, 2);
  await pool.close();
});

test("a sign-in between the probe and the stamp reread is checked once more and retires the old process", async () => {
  const { state, login, pool, signIn, warm } = rig();
  const session = warm("k1", "old");
  let answer: (account: string) => void = () => {};
  const pending = new Promise<string>((resolve) => { answer = resolve; });
  const check = signIn("B", pending);
  await sleep(15);
  assert.equal(state.probes, 1);
  // The probe read the old account; then the sign-in lands (stamp C) before the stamp is reread.
  state.stamp = "C";
  state.current = "new";
  answer("old");
  await check;
  await login.settled;
  assert.equal(state.probes, 2, "asked once more instead of adopting C as checked");
  assert.equal(session.closed, true);
  await pool.close();
});

test("a stamp that keeps moving under the probe costs one extra round, not a loop", async () => {
  const { state, login, pool, warm } = rig();
  warm("k1", "old");
  await login.settled;
  let n = 0;
  state.moving = () => `S${n++}`;
  state.current = "old";
  state.fire();
  await sleep(20);
  await login.settled;
  assert.equal(state.probes, 2, "one probe, one extra round");
  await pool.close();
});

test("a process serving a turn is not killed by a sign-in; it is closed when its turn ends", async () => {
  const { state, pool, warnings, signIn } = rig();
  const session = fakeSession();
  state.accounts.set(session.child.pid!, "old");
  pool.adopt("k1", session);
  await signIn("B", "new");
  assert.equal(session.killed || session.closed, false, "busy: left to finish its turn");
  assert.match(warnings.join("\n"), /runs on an agy sign-in that is no longer current .*closed when its turn ends/);
  pool.done("k1", session);
  assert.equal(session.closed, true);
  assert.equal(pool.idleCount(), 0, "not kept warm");
  assert.match(warnings.at(-1)!, /as its turn ended: it runs on an agy sign-in that is no longer current/);
  await pool.close();
});

test("a token refresh (the stamp changes, the account does not) retires nothing", async () => {
  const { state, pool, warnings, signIn, warm } = rig();
  const session = warm("k1", "old");
  await signIn("B", "old");
  assert.equal(state.probes, 1);
  assert.equal(session.closed, false);
  assert.equal(pool.take("k1"), session, "handed its next turn");
  pool.done("k1", session);
  // The same stamp again (another app wrote the keychain): no probe.
  await signIn("B", "old");
  assert.equal(state.probes, 1);
  assert.deepEqual(warnings, []);
  await pool.close();
});

test("whatever cannot be read retires nothing: the stamp, the account now, or the process's own account", async () => {
  {
    const { state, pool, warnings, signIn, warm } = rig();
    const session = warm("k1", "old");
    await signIn(undefined as unknown as string, "new");
    assert.equal(state.probes, 0, "no stamp: no probe");
    assert.equal(pool.take("k1"), session);
    assert.deepEqual(warnings, []);
    await pool.close();
  }
  {
    const { pool, warnings, signIn, warm } = rig();
    const session = warm("k1", "old");
    await signIn("B", undefined);
    assert.equal(pool.take("k1"), session, "the account now unknown");
    assert.deepEqual(warnings, []);
    await pool.close();
  }
  {
    const { pool, warnings, signIn, warm } = rig();
    const session = warm("k1", undefined);
    await signIn("B", "new");
    assert.equal(session.closed, false);
    assert.equal(pool.take("k1"), session, "the process's own account unknown (no log)");
    assert.deepEqual(warnings, []);
    await pool.close();
  }
});

test("a process started after the sign-in, on the new account, is kept; one on the old account in the same pool goes", async () => {
  const { state, pool, signIn, warm } = rig();
  const old = warm("k1", "old");
  await signIn("B", "new");
  const fresh = fakeSession(Date.now());
  state.accounts.set(fresh.child.pid!, "new");
  pool.adopt("k2", fresh);
  pool.done("k2", fresh);
  assert.equal(old.closed, true);
  assert.equal(pool.take("k2"), fresh);
  await pool.close();
});
