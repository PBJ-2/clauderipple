// Which proxy the router's own outbound connections use: the saved setting, else the process's
// standard variables, never the router itself, never a scheme the agent cannot speak.
import { test } from "node:test";
import assert from "node:assert/strict";

import { proxyNodeProblem, fetchVia, dialedProxy, isLoopbackHost, parseProxyUrl, proxiedAgent, proxyKey, redactUrlCredentials, upstreamProxyEnv } from "../src/upstream-proxy.ts";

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

test("the standard variables are ignored unless the process opts in", () => {
  assert.equal(upstreamProxyEnv(undefined, { HTTPS_PROXY: "http://env.test:2", ALL_PROXY: "http://all.test:9" }, OWN), undefined);
  assert.equal(upstreamProxyEnv(undefined, { CLAUDERIPPLE_PROXY_FROM_ENV: "0", HTTPS_PROXY: "http://env.test:2" }, OWN), undefined);
});

test("with the opt-in and no saved setting the standard variables apply, lower case first", () => {
  const got = upstreamProxyEnv(undefined, { CLAUDERIPPLE_PROXY_FROM_ENV: "1", HTTPS_PROXY: "http://upper.test:1", https_proxy: "http://lower.test:2", HTTP_PROXY: "http://plain.test:3" }, OWN);
  assert.equal(got?.HTTPS_PROXY, "http://lower.test:2");
  assert.equal(got?.HTTP_PROXY, "http://plain.test:3");
});

test("ALL_PROXY fills what the specific variables leave out", () => {
  const got = upstreamProxyEnv(undefined, { CLAUDERIPPLE_PROXY_FROM_ENV: "1", ALL_PROXY: "http://all.test:9" }, OWN);
  assert.equal(got?.HTTPS_PROXY, "http://all.test:9");
  assert.equal(got?.HTTP_PROXY, "http://all.test:9");
});

test("a proxy that is the router itself is ignored, so upstream traffic cannot loop", () => {
  for (const value of ["http://127.0.0.1:8790", "http://localhost:8791", "http://[::1]:8792"]) {
    assert.equal(upstreamProxyEnv(undefined, { CLAUDERIPPLE_PROXY_FROM_ENV: "1", HTTPS_PROXY: value }, OWN), undefined, value);
  }
  // Another loopback port is a real local proxy (Clash and the like), not the router.
  assert.equal(upstreamProxyEnv(undefined, { CLAUDERIPPLE_PROXY_FROM_ENV: "1", HTTPS_PROXY: "http://127.0.0.1:7000" }, OWN)?.HTTPS_PROXY, "http://127.0.0.1:7000");
});

test("a scheme the agent cannot speak is ignored rather than breaking every request", () => {
  assert.equal(upstreamProxyEnv(undefined, { CLAUDERIPPLE_PROXY_FROM_ENV: "1", ALL_PROXY: "socks5h://127.0.0.1:1080", HTTPS_PROXY: "socks5://x:1" }, OWN), undefined);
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

test("a request counts as proxied only when its own agent dials the proxy for that host", async () => {
  const https = await import("node:https");
  const env = upstreamProxyEnv("http://proxy.test:443", { NO_PROXY: "bypass.test,.corp.test,*.wild.test,10.0.0.1-10.0.0.9,ported.test:8443" }, OWN)!;
  const agent = proxiedAgent(new https.Agent({ proxyEnv: env }), env);
  assert.equal(dialedProxy(agent, "https:", "api.anthropic.com", 443), "http://proxy.test:443");
  assert.equal(dialedProxy(agent, "http:", "plain.test", 80), "http://proxy.test:443");
  for (const [host, port] of [["bypass.test", 443], ["a.corp.test", 443], ["x.wild.test", 443], ["10.0.0.5", 443], ["ported.test", 8443], ["localhost", 443], ["127.0.0.1", 443], ["[::1]", 443]] as const) {
    assert.equal(dialedProxy(agent, "https:", host, port), undefined, `${host}:${port} is dialled directly`);
  }
  assert.equal(dialedProxy(agent, "https:", "ported.test", 443), "http://proxy.test:443", "a port-scoped exemption is only for that port");
  assert.equal(dialedProxy(new https.Agent(), "https:", "api.anthropic.com", 443), undefined, "an agent built without a proxy dials direct");
  assert.equal(dialedProxy(undefined, "https:", "api.anthropic.com", 443), undefined);
  // The same verdict as Node's own, where this Node exposes it.
  const symbol = Object.getOwnPropertySymbols(agent).find((s) => String(s) === "Symbol(kProxyConfig)");
  const config = symbol ? (agent as unknown as Record<symbol, { shouldUseProxy(host: string, port: number): boolean }>)[symbol] : undefined;
  if (config) {
    for (const [host, port] of [["api.anthropic.com", 443], ["bypass.test", 443], ["a.corp.test", 443], ["x.wild.test", 443], ["10.0.0.5", 443], ["10.0.0.10", 443], ["ported.test", 8443], ["ported.test", 443]] as const) {
      assert.equal(dialedProxy(agent, "https:", host, port) !== undefined, config.shouldUseProxy(host, port), `${host}:${port}`);
    }
  }
});

test("every 127.x address counts as this machine, not just 127.0.0.1", () => {
  for (const host of ["localhost", "127.0.0.1", "127.0.0.2", "127.1.2.3", "[::1]", "::1"]) assert.equal(isLoopbackHost(host), true, host);
  for (const host of ["128.0.0.1", "example.com", "127.example.com"]) assert.equal(isLoopbackHost(host), host === "127.example.com", host);
});

test("fetchVia goes through the proxy, except to this machine", async () => {
  const http = await import("node:http");
  const seen: string[] = [];
  // A tunnelling proxy: it is asked to CONNECT to the target; refusing is enough to see who was asked.
  const proxy = http.createServer();
  proxy.on("connect", (req, socket) => { seen.push(req.url ?? ""); socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"); });
  const direct = http.createServer((_req, res) => res.end("direct"));
  await Promise.all([proxy, direct].map((server) => new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok))));
  try {
    const port = (server: typeof proxy) => (server.address() as { port: number }).port;
    const env = upstreamProxyEnv(`http://127.0.0.1:${port(proxy)}`, {}, OWN);
    await assert.rejects(fetchVia(env, "http://upstream.test/path", { signal: AbortSignal.timeout(3000) }));
    assert.deepEqual(seen, ["upstream.test:80"]);
    const local = await (await fetchVia(env, `http://127.0.0.1:${port(direct)}/`, {})).text();
    assert.equal(local, "direct");
    assert.equal(seen.length, 1, "a loopback target never reaches the proxy");
  } finally {
    proxy.closeAllConnections(); direct.closeAllConnections(); proxy.close(); direct.close();
  }
});

test("a Node that ignores the proxy option is refused rather than silently going direct", () => {
  for (const old of ["24.4.9", "24.0.0", "22.12.0", "20.0.0"]) assert.match(proxyNodeProblem(old) ?? "", /Node 24\.5 or newer/, old);
  for (const ok of ["24.5.0", "24.5.1", "24.10.0", "25.0.0", "26.9.0"]) assert.equal(proxyNodeProblem(ok), null, ok);
  // This test runs on a Node the project supports, so a saved proxy validates here.
  assert.equal(proxyNodeProblem(), null);
});

test("a proxy's credentials are taken out of any message that quotes its URL", () => {
  // Node 24.15's ERR_PROXY_TUNNEL message, as measured with an authenticating proxy answering 407.
  const tunnel = "Failed to establish tunnel to example.invalid:443 via http://user:s3cret@127.0.0.1:60719: HTTP/1.1 407 Proxy Authentication Required";
  assert.equal(redactUrlCredentials(tunnel), "Failed to establish tunnel to example.invalid:443 via http://127.0.0.1:60719: HTTP/1.1 407 Proxy Authentication Required");
  // The CLI quotes a foreign HTTPS_PROXY as written, a bare "@" in its password included.
  assert.equal(redactUrlCredentials("left HTTPS_PROXY=HTTPS://corp:p@ss@proxy.corp:8443/ (not ClaudeRipple's)"), "left HTTPS_PROXY=HTTPS://proxy.corp:8443/ (not ClaudeRipple's)");
  assert.equal(redactUrlCredentials("two: http://a:1@x.test and https://b@y.test/p?q=c@d"), "two: http://x.test and https://y.test/p?q=c@d");
  assert.equal(redactUrlCredentials("no URL here, user@example.com stays"), "no URL here, user@example.com stays");
});

test("fetchVia's failure through an authenticating proxy does not quote its password", async () => {
  const http = await import("node:http");
  const proxy = http.createServer();
  proxy.on("connect", (_req, socket) => { socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n"); });
  await new Promise<void>((ok) => proxy.listen(0, "127.0.0.1", ok));
  try {
    const env = upstreamProxyEnv(`http://user:s3cret@127.0.0.1:${(proxy.address() as { port: number }).port}`, {}, OWN);
    const error = await fetchVia(env, "https://upstream.test/", { signal: AbortSignal.timeout(3000) }).then(() => null, (e: Error) => e);
    assert.ok(error);
    const text = [error.message, (error.cause as Error | undefined)?.message ?? ""].join(" ");
    assert.doesNotMatch(text, /s3cret/);
  } finally {
    proxy.closeAllConnections(); proxy.close();
  }
});

test("a saved proxy reaches the agent normalised, since Node ignores an upper-case scheme or a space", () => {
  for (const saved of ["HTTP://Proxy.Test:3128", "  http://proxy.test:3128  ", "http://proxy.test:3128/"]) {
    const got = upstreamProxyEnv(saved, {}, OWN);
    assert.equal(got?.HTTPS_PROXY, "http://proxy.test:3128", saved);
    assert.equal(got?.HTTP_PROXY, "http://proxy.test:3128", saved);
  }
  // Credentials keep their percent-encoding: Node decodes them for the Proxy-Authorization header.
  assert.equal(upstreamProxyEnv("HTTPS://us%40er:p%40ss@Proxy.Test", {}, OWN)?.HTTPS_PROXY, "https://us%40er:p%40ss@proxy.test");
  assert.equal(upstreamProxyEnv(undefined, { CLAUDERIPPLE_PROXY_FROM_ENV: "1", HTTPS_PROXY: "HTTP://env.test:2" }, OWN)?.HTTPS_PROXY, "http://env.test:2");
});

test("a normalised proxy is the one Node's agent really dials", async () => {
  const https = await import("node:https");
  const net = await import("node:net");
  let asked = "";
  const proxy = net.createServer((socket) => socket.once("data", (chunk) => { asked = chunk.toString("latin1").split("\r\n")[0] ?? ""; socket.destroy(); }));
  await new Promise<void>((ok) => proxy.listen(0, "127.0.0.1", ok));
  try {
    const env = upstreamProxyEnv(`  HTTP://127.0.0.1:${(proxy.address() as { port: number }).port}  `, {}, OWN);
    const agent = new https.Agent({ proxyEnv: env! });
    await new Promise<void>((done) => {
      const request = https.request({ host: "upstream.test", port: 443, path: "/", agent });
      request.on("error", () => done());
      request.end();
    });
    assert.equal(asked, "CONNECT upstream.test:443 HTTP/1.1");
  } finally {
    proxy.close();
  }
});
