// Which proxy the router's own outbound connections use: the saved setting, else the process's
// standard variables, never the router itself, never a scheme the agent cannot speak.
import { test } from "node:test";
import assert from "node:assert/strict";

import { parseProxyUrl, proxyKey, upstreamProxyEnv } from "../src/upstream-proxy.ts";

const OWN = [8790, 8791, 8792];

test("with nothing set the connection is direct", () => {
  assert.equal(upstreamProxyEnv(undefined, {}, OWN), undefined);
});

test("the saved setting is used for both schemes", () => {
  const got = upstreamProxyEnv("http://proxy.test:3128", {}, OWN);
  assert.equal(got?.HTTPS_PROXY, "http://proxy.test:3128");
  assert.equal(got?.HTTP_PROXY, "http://proxy.test:3128");
});

test("the saved setting wins over the environment", () => {
  const got = upstreamProxyEnv("http://saved.test:1", { HTTPS_PROXY: "http://env.test:2" }, OWN);
  assert.equal(got?.HTTPS_PROXY, "http://saved.test:1");
});

test("without a saved setting the standard variables apply, lower case first", () => {
  const got = upstreamProxyEnv(undefined, { HTTPS_PROXY: "http://upper.test:1", https_proxy: "http://lower.test:2", HTTP_PROXY: "http://plain.test:3" }, OWN);
  assert.equal(got?.HTTPS_PROXY, "http://lower.test:2");
  assert.equal(got?.HTTP_PROXY, "http://plain.test:3");
});

test("ALL_PROXY fills what the specific variables leave out", () => {
  const got = upstreamProxyEnv(undefined, { ALL_PROXY: "http://all.test:9" }, OWN);
  assert.equal(got?.HTTPS_PROXY, "http://all.test:9");
  assert.equal(got?.HTTP_PROXY, "http://all.test:9");
});

test("a proxy that is the router itself is ignored, so upstream traffic cannot loop", () => {
  for (const value of ["http://127.0.0.1:8790", "http://localhost:8791", "http://[::1]:8792"]) {
    assert.equal(upstreamProxyEnv(undefined, { HTTPS_PROXY: value }, OWN), undefined, value);
  }
  // Another loopback port is a real local proxy (Clash and the like), not the router.
  assert.equal(upstreamProxyEnv(undefined, { HTTPS_PROXY: "http://127.0.0.1:7000" }, OWN)?.HTTPS_PROXY, "http://127.0.0.1:7000");
});

test("a scheme the agent cannot speak is ignored rather than breaking every request", () => {
  assert.equal(upstreamProxyEnv(undefined, { ALL_PROXY: "socks5h://127.0.0.1:1080", HTTPS_PROXY: "socks5://x:1" }, OWN), undefined);
});

test("loopback is always bypassed and the caller's NO_PROXY is kept", () => {
  const got = upstreamProxyEnv("http://proxy.test:1", { NO_PROXY: "corp.test, .internal" }, OWN);
  const bypass = (got?.NO_PROXY ?? "").split(",");
  for (const host of ["corp.test", ".internal", "localhost", "127.0.0.1", "::1"]) assert.ok(bypass.includes(host), host);
});

test("parseProxyUrl says why a value is refused", () => {
  assert.equal(parseProxyUrl("http://127.0.0.1:7897").ok, true);
  assert.equal(parseProxyUrl("https://user:pw@proxy.test").ok, true);
  const socks = parseProxyUrl("socks5://127.0.0.1:1080");
  assert.equal(socks.ok, false);
  assert.match(socks.ok ? "" : socks.reason, /not supported/);
  assert.equal(parseProxyUrl("not a url").ok, false);
});

test("equal settings give equal cache keys, and no proxy gives the empty key", () => {
  assert.equal(proxyKey(undefined), "");
  assert.equal(proxyKey(upstreamProxyEnv("http://a.test:1", {}, OWN)), proxyKey(upstreamProxyEnv("http://a.test:1", {}, OWN)));
  assert.notEqual(proxyKey(upstreamProxyEnv("http://a.test:1", {}, OWN)), proxyKey(upstreamProxyEnv("http://b.test:1", {}, OWN)));
});

import { DEFAULTS, validate, type Config } from "../src/config.ts";

test("validate accepts an http(s) proxy and says why it refuses the rest", () => {
  const check = (upstreamProxy: unknown): string[] => validate({ ...DEFAULTS, upstreamProxy } as Config).filter((e) => e.startsWith("upstreamProxy"));
  assert.deepEqual(check(undefined), []);
  assert.deepEqual(check("http://127.0.0.1:7897"), []);
  assert.deepEqual(check("https://user:pw@proxy.test:8443"), []);
  assert.match(check("socks5://127.0.0.1:1080")[0] ?? "", /not supported/);
  assert.match(check("not a url")[0] ?? "", /not a URL/);
  assert.match(check(42)[0] ?? "", /must be a string/);
});
