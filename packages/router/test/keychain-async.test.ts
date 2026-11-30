import { test } from "node:test";
import assert from "node:assert/strict";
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
