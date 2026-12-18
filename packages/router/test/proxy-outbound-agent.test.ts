// The proxy the router's own agents use follows the saved setting: the same setting reuses an
// agent, a changed one builds a new one, and one that is the router itself is never used.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CertStore } from "../src/certs.ts";
import { DEFAULTS, type Config } from "../src/config.ts";
import { UpstreamHealth } from "../src/health.ts";
import { Logger } from "../src/log.ts";
import { Proxy } from "../src/proxy.ts";
import { RequestLog } from "../src/requestlog.ts";
import { createCa } from "../src/x509.ts";

type Inside = {
  outboundProxy(): { HTTPS_PROXY?: string } | undefined;
  upstreamAgent: object;
  agentFor(provider: string, protocol: "https:"): object;
};

function rig(initial: Partial<Config>) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-outbound-agent-"));
  const ca = createCa({ cn: "clauderipple outbound agent test" });
  fs.writeFileSync(path.join(home, "ca.pem"), ca.certPem);
  fs.writeFileSync(path.join(home, "ca.key"), ca.keyPem);
  let cfg: Config = { ...DEFAULTS, listen: { host: "127.0.0.1", port: 18790 }, ...initial };
  const proxy = new Proxy({
    config: () => cfg,
    log: new Logger(path.join(home, "router.log"), 1e6, 1, false),
    certs: new CertStore(home),
    health: new UpstreamHealth(() => 100, () => {}),
    home,
    requests: new RequestLog(path.join(home, "requests.jsonl")),
  });
  return {
    inside: proxy as unknown as Inside,
    set: (patch: Partial<Config>) => { cfg = { ...cfg, ...patch }; },
    done: () => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  };
}

// The process's own proxy variables would otherwise leak into these cases.
const SAVED = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"].map((name) => [name, process.env[name]] as const);
function withCleanEnv<T>(body: () => T): T {
  for (const [name] of SAVED) delete process.env[name];
  try { return body(); } finally { for (const [name, value] of SAVED) if (value !== undefined) process.env[name] = value; }
}

test("the saved proxy reaches the agents, and without one the connection is direct", () => withCleanEnv(() => {
  const r = rig({});
  try {
    assert.equal(r.inside.outboundProxy(), undefined);
    r.set({ upstreamProxy: "http://proxy.test:3128" });
    assert.equal(r.inside.outboundProxy()?.HTTPS_PROXY, "http://proxy.test:3128");
  } finally { r.done(); }
}));

test("the same setting reuses an agent and a changed one builds a new one", () => withCleanEnv(() => {
  const r = rig({ upstreamProxy: "http://a.test:1" });
  try {
    const first = r.inside.upstreamAgent;
    assert.equal(r.inside.upstreamAgent, first, "unchanged setting: same agent");
    const providerFirst = r.inside.agentFor("deepseek", "https:");
    assert.equal(r.inside.agentFor("deepseek", "https:"), providerFirst);
    r.set({ upstreamProxy: "http://b.test:2" });
    assert.notEqual(r.inside.upstreamAgent, first, "changed setting: new upstream agent");
    assert.notEqual(r.inside.agentFor("deepseek", "https:"), providerFirst, "changed setting: new provider agent");
  } finally { r.done(); }
}));

test("a proxy that is the router's own listener is ignored", () => withCleanEnv(() => {
  const r = rig({ upstreamProxy: "http://127.0.0.1:18790" });
  try {
    assert.equal(r.inside.outboundProxy(), undefined);
  } finally { r.done(); }
}));

test("a plain-http provider reached through an authenticating proxy is named in the request line, with the proxy's credentials", async () => {
  const net = await import("node:net");
  const tls = await import("node:tls");
  const http = await import("node:http");
  // A forward proxy for plain http: it answers itself, noting the request line and the credentials it got.
  let line = "";
  let auth: string | undefined;
  const forward = http.createServer((req, res) => {
    line = `${req.method} ${req.url}`;
    auth = req.headers["proxy-authorization"];
    req.resume();
    req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", content: [], model: "x", usage: {} })));
  });
  await new Promise<void>((resolve) => forward.listen(0, "127.0.0.1", resolve));
  const listenPort = await new Promise<number>((resolve) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => { const { port } = probe.address() as { port: number }; probe.close(() => resolve(port)); });
  });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-outbound-plain-"));
  const ca = createCa({ cn: "clauderipple outbound plain test" });
  fs.writeFileSync(path.join(home, "ca.pem"), ca.certPem);
  fs.writeFileSync(path.join(home, "ca.key"), ca.keyPem);
  const cfg: Config = {
    ...DEFAULTS,
    listen: { host: "127.0.0.1", port: listenPort },
    upstreamProxy: `http://us%40er:p%40ss@127.0.0.1:${(forward.address() as { port: number }).port}`,
    providers: { relay: { type: "anthropic-compatible", url: "http://relay.test:8080/anthropic", headers: { "x-api-key": "k" } } },
    routes: { "claude-opus-4-8": { provider: "relay", model: "some-model" } },
    direct: [],
  };
  const proxy = new Proxy({
    config: () => cfg,
    log: new Logger(path.join(home, "router.log"), 1e6, 1, false),
    certs: new CertStore(home),
    health: new UpstreamHealth(() => 100, () => {}),
    home,
    requests: new RequestLog(path.join(home, "requests.jsonl")),
  });
  // The saved setting wins over any proxy variable of this process, so no clean environment is needed.
  await proxy.listen();
  try {
    const socket = net.connect(listenPort, "127.0.0.1");
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.write("CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n");
    await new Promise<void>((resolve) => socket.once("data", () => resolve()));
    const secure = tls.connect({ socket, servername: "api.anthropic.com", ca: ca.certPem });
    await new Promise<void>((resolve) => secure.once("secureConnect", resolve));
    const body = JSON.stringify({ model: "claude-opus-4-8", max_tokens: 1, messages: [{ role: "user", content: "hi" }] });
    secure.write(`POST /v1/messages HTTP/1.1\r\nHost: api.anthropic.com\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    const first = await new Promise<Buffer>((resolve) => secure.once("data", resolve));
    secure.destroy();
    assert.match(first.toString("latin1"), /^HTTP\/1\.1 200/);
    assert.equal(line, "POST http://relay.test:8080/anthropic/v1/messages");
    assert.equal(auth, `Basic ${Buffer.from("us@er:p@ss").toString("base64")}`);
  } finally {
    proxy.close();
    forward.closeAllConnections();
    forward.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
