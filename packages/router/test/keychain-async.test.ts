import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ClaudeAccountAuthPool } from "../src/providers/anthropic-account-pool.ts";
import { saveClaudeOAuthAccount } from "../src/providers/anthropic-accounts.ts";
import { ClaudeCodeCredentialStore, type ClaudeCodeCredentialReaders } from "../src/providers/anthropic.ts";

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const login = (token: string, expiresAt: number): string => JSON.stringify({ claudeAiOauth: { accessToken: token, expiresAt } });

function rig(options: { keychain: () => Promise<string | null>; file?: string | null }) {
  let now = 1_000_000;
  const calls = { keychain: 0, file: 0 };
  const readers: ClaudeCodeCredentialReaders = {
    keychain: () => { throw new Error("the synchronous Keychain reader must never run"); },
    credentialsFile: () => { calls.file++; return options.file ?? null; },
    keychainAsync: () => { calls.keychain++; return options.keychain(); },
  };
  const store = new ClaudeCodeCredentialStore(readers, () => now);
  return { store, calls, advance: (ms: number) => { now += ms; } };
}

test("a slow Keychain read never holds the loop: get answers at once and the loop keeps turning", async () => {
  const r = rig({ keychain: async () => { await delay(150); return login("tok-1", 9_999_999); } });
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 5);
  const started = performance.now();
  const first = r.store.get();
  assert.ok(performance.now() - started < 20, "get() did not wait for the Keychain");
  assert.ok(first instanceof Error, "before the first read has finished, there is no answer yet");
  await r.store.ready();
  clearInterval(timer);
  assert.ok(ticks >= 10, `the loop kept running during the read (${ticks} ticks)`);
  const second = r.store.get();
  assert.ok(!(second instanceof Error) && second.accessToken === "tok-1");
});

test("concurrent callers share one read", async () => {
  const r = rig({ keychain: async () => { await delay(30); return login("tok-1", 9_999_999); } });
  r.store.get();
  r.store.get();
  await Promise.all([r.store.ready(), r.store.ready()]);
  r.store.get();
  assert.equal(r.calls.keychain, 1);
});

test("a stale cache answers with what it holds while one background read renews it", async () => {
  let token = "tok-old";
  const r = rig({ keychain: async () => { await delay(20); return login(token, 9_999_999); } });
  await r.store.ready();
  assert.equal((r.store.get() as { accessToken: string }).accessToken, "tok-old");
  token = "tok-new";
  r.advance(61_000); // past the 60 s cache
  const during = r.store.get();
  assert.equal((during as { accessToken: string }).accessToken, "tok-old", "served from the cache while the read runs");
  r.store.get();
  assert.equal(r.calls.keychain, 2, "one renewal, shared");
  await delay(60);
  assert.equal((r.store.get() as { accessToken: string }).accessToken, "tok-new");
});

test("precedence and expiry are unchanged: the Keychain, then the credential file; an expired token is an error", async () => {
  const keychainFirst = rig({ keychain: async () => login("from-keychain", 9_999_999), file: login("from-file", 9_999_999) });
  await keychainFirst.store.ready();
  assert.equal((keychainFirst.store.get() as { accessToken: string }).accessToken, "from-keychain");
  assert.equal(keychainFirst.store.describeSource(), "keychain");
  assert.equal(keychainFirst.calls.file, 0, "the file is not read when the Keychain answered");

  const fileFallback = rig({ keychain: async () => "not json", file: login("from-file", 9_999_999) });
  await fileFallback.store.ready();
  assert.equal((fileFallback.store.get() as { accessToken: string }).accessToken, "from-file");
  assert.equal(fileFallback.store.describeSource(), "credentials-file");

  const expired = rig({ keychain: async () => login("old", 1_000_500) });
  await expired.store.ready();
  expired.advance(1_000);
  const result = expired.store.get();
  assert.ok(result instanceof Error && /expired/.test(result.message));

  const none = rig({ keychain: async () => null });
  await none.store.ready();
  const missing = none.store.get();
  assert.ok(missing instanceof Error && /unavailable/.test(missing.message));
});

test("a failing read is a missing login, and invalidate drops a read that began before it", async () => {
  const failing = rig({ keychain: async () => { throw new Error("locked"); } });
  await failing.store.ready();
  assert.ok(failing.store.get() instanceof Error);

  let token = "before";
  const r = rig({ keychain: async () => { const mine = token; await delay(30); return login(mine, 9_999_999); } });
  const pending = r.store.ready();
  token = "after";
  r.store.invalidate();
  await pending;
  const stale = r.store.get(); // starts a read after the invalidation
  assert.ok(stale instanceof Error, "the read that began before invalidate() put nothing back");
  await r.store.ready();
  await delay(60);
  assert.equal((r.store.get() as { accessToken: string }).accessToken, "after");
});

// A turn that can wait must not send a token Claude Code has since replaced: ready() is also the wait
// for the reread a stale snapshot is due, not only for the first read.
test("ready() waits for the reread a stale cache is due, so the turn sees the refreshed login", async () => {
  let token = "tok-old";
  const r = rig({ keychain: async () => { await delay(20); return login(token, 9_999_999); } });
  await r.store.ready();
  token = "tok-new";
  r.advance(61_000);
  await r.store.ready();
  assert.equal((r.store.get() as { accessToken: string }).accessToken, "tok-new");
  assert.equal(r.calls.keychain, 2, "the reread is shared with the one get() would start");

  const before = r.calls.keychain;
  await r.store.ready();
  assert.equal(r.calls.keychain, before, "a fresh cache is not read again");
});

test("a turn answered by an expired Keychain snapshot waits for the refreshed login instead of a false 401", async () => {
  let now = 1_000_000;
  let token = login("tok-expired", 1_000_500);
  const readers: ClaudeCodeCredentialReaders = {
    keychain: () => null,
    credentialsFile: () => null,
    keychainAsync: async () => { await delay(20); return token; },
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-keychain-stale-"));
  try {
    const pool = new ClaudeAccountAuthPool({ home: dir, now: () => now, env: {}, credentialReaders: readers, log: { info: () => {}, warn: () => {} } });
    assert.equal((await pool.credentials()).length, 1, "the first read is waited for");
    now += 61_000; // the snapshot has expired and is stale; Claude Code has refreshed it since
    token = login("tok-refreshed", now + 3_600_000);
    const credentials = await pool.credentials();
    assert.equal(credentials.length, 1, "the reread is waited for: no `login expired`");
    assert.equal(credentials[0]!.headers.authorization, "Bearer tok-refreshed");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// Stored accounts do not make the Keychain's token any fresher: the turn waits for the due reread all
// the same, and is not answered with the replaced token (round-2 review).
test("a turn waits for the due Keychain reread even when stored accounts could answer it", async () => {
  let now = 1_000_000;
  let token = login("tok-old", now + 10_000_000);
  let reads = 0;
  const readers: ClaudeCodeCredentialReaders = {
    keychain: () => null,
    credentialsFile: () => null,
    keychainAsync: async () => { reads++; await delay(20); return token; },
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-keychain-stored-"));
  try {
    saveClaudeOAuthAccount(dir, { accessToken: "stored-access", refreshToken: "stored-refresh", expiresAt: now + 10_000_000, accountId: "stored-id" });
    const pool = new ClaudeAccountAuthPool({ home: dir, now: () => now, env: {}, credentialReaders: readers, log: { info: () => {}, warn: () => {} } });
    const first = await pool.credentials();
    assert.ok(first.some((credential) => credential.headers.authorization === "Bearer tok-old"), "the first read is waited for");
    const before = reads;
    await pool.credentials();
    assert.equal(reads, before, "within the cache period an ordinary turn does not read or wait");
    now += 61_000;
    token = login("tok-new", now + 10_000_000);
    const second = await pool.credentials();
    assert.ok(second.some((credential) => credential.headers.authorization === "Bearer tok-new"), "the due reread is waited for");
    assert.ok(!second.some((credential) => credential.headers.authorization === "Bearer tok-old"), "the replaced token is not sent");
    assert.equal(reads, before + 1, "one shared read for the period");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// Claude Code renews the Keychain item before the token lapses. A cached token that expires inside the
// 60 s cache period must trigger the reread, not answer "no credential" until the period ends.
test("a reread that still finds an expired token is not repeated within the cache period", async () => {
  const r = rig({ keychain: async () => { await delay(5); return login("tok-short", 1_000_000 + 20_000); } });
  await r.store.ready();
  assert.equal((r.store.get() as { accessToken: string }).accessToken, "tok-short");
  r.advance(25_000); // past the token's expiry, inside the 60 s period
  await r.store.ready();
  assert.equal(r.calls.keychain, 2, "the expiry made a reread due");
  assert.ok(r.store.get() instanceof Error, "Claude Code has not renewed it: expired");
  await r.store.ready();
  r.store.get();
  assert.equal(r.calls.keychain, 2, "not read again for every call until the period ends");
});

test("a token that expires inside the cache period makes ready() wait for the renewed one", async () => {
  let token = login("tok-short", 1_000_000 + 20_000);
  const r = rig({ keychain: async () => { await delay(5); return token; } });
  await r.store.ready();
  token = login("tok-renewed", 1_000_000 + 7_200_000);
  r.advance(25_000);
  await r.store.ready();
  assert.equal((r.store.get() as { accessToken: string }).accessToken, "tok-renewed");
});
