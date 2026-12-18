// A closed proxy program is not a stuck upstream. Its refused connections must not count toward the
// router's health verdict: the connectivity check goes round the proxy, finds the network fine, and
// would take the whole router down (PR review, 2026-12-14). The same refusal from the upstream
// itself still counts.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";

import { CertStore } from "../src/certs.ts";
import { DEFAULTS, type Config } from "../src/config.ts";
import { UpstreamHealth } from "../src/health.ts";
import { Logger } from "../src/log.ts";
import { Proxy } from "../src/proxy.ts";
import { RequestLog } from "../src/requestlog.ts";
import { createCa } from "../src/x509.ts";

/** A port nothing listens on: connecting to it is refused. */
function closedPort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

async function rig(patch: Partial<Config>, upstreamPort: number, host = "localhost", seams: { proxyTunnelTimeoutMs?: number } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-dead-proxy-"));
  const ca = createCa({ cn: "clauderipple dead proxy test" });
  fs.writeFileSync(path.join(home, "ca.pem"), ca.certPem);
  fs.writeFileSync(path.join(home, "ca.key"), ca.keyPem);
  const proxyPort = await closedPort();
  const cfg: Config = { ...DEFAULTS, upstream: host, listen: { host: "127.0.0.1", port: proxyPort }, providers: {}, routes: {}, direct: [], ...patch };
  const health = new UpstreamHealth(() => 100, () => {});
  const counted: string[] = [];
  const failure = health.failure.bind(health);
  health.failure = (e: unknown) => { counted.push((e as NodeJS.ErrnoException).code ?? "?"); failure(e); };
  const log = new Logger(path.join(home, "router.log"), 1e6, 1, false);
  const requests = new RequestLog(path.join(home, "requests.jsonl"));
  const proxy = new Proxy({
    config: () => cfg,
    log,
    certs: new CertStore(home),
    health,
    home,
    requests,
    upstreamPort,
    ...seams,
  });
  await proxy.listen();
  /** One bootstrap request through the router: the status it was answered with, and the answer's first bytes. */
  const exchange = async (): Promise<{ status: number; text: string }> => {
    const socket = net.connect(proxyPort, "127.0.0.1");
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`);
    await new Promise<void>((resolve) => socket.once("data", resolve));
    const secure = tls.connect({ socket, servername: host, ca: ca.certPem });
    await new Promise<void>((resolve) => secure.once("secureConnect", resolve));
    secure.write(`GET /api/bootstrap HTTP/1.1\r\nHost: ${host}\r\ncontent-length: 0\r\n\r\n`);
    const first = await new Promise<Buffer>((resolve) => secure.once("data", resolve));
    secure.destroy();
    const text = first.toString("latin1");
    return { status: Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0), text };
  };
  return {
    send: async () => (await exchange()).status,
    exchange,
    /** What the router wrote to its own log and request log so far. */
    written: async () => {
      await Promise.all([log.flush(), requests.flush()]);
      return fs.readdirSync(home).filter((name) => /\.(log|jsonl)$/.test(name)).map((name) => fs.readFileSync(path.join(home, name), "utf8")).join("\n");
    },
    counted: () => counted,
    stop: () => {
      proxy.close();
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

test("a refused connection to the saved proxy is not counted against the upstream", async () => {
  const dead = await closedPort();
  // Not localhost: loopback hosts always bypass the proxy, and this request must go through it.
  const r = await rig({ upstreamProxy: `http://127.0.0.1:${dead}` }, 443, "upstream.test");
  try {
    assert.equal(await r.send(), 502, "the request still fails, with the proxy named in the error");
    assert.deepEqual(r.counted(), [], "but it says nothing about the upstream's health");
  } finally {
    r.stop();
  }
});

test("the same refusal from the upstream itself is still counted", async () => {
  const dead = await closedPort();
  const r = await rig({}, dead);
  try {
    assert.equal(await r.send(), 502);
    assert.deepEqual(r.counted(), ["ECONNREFUSED"]);
  } finally {
    r.stop();
  }
});

test("an unresolvable proxy host (off the corporate network) is not counted against the upstream", async () => {
  const r = await rig({ upstreamProxy: "http://proxy.invalid:3128" }, 443, "upstream.test");
  try {
    assert.equal(await r.send(), 502);
    assert.deepEqual(r.counted(), [], "ENOTFOUND for the proxy says nothing about the upstream");
  } finally {
    r.stop();
  }
});

test("a host the proxy is bypassed for still counts its own refusal, even on the proxy's port", async () => {
  // The proxy listens on the very port the upstream refuses on, which once hid the upstream's refusal.
  // localhost is never proxied, so this connection is direct and its refusal is the upstream's.
  const dead = await closedPort();
  const r = await rig({ upstreamProxy: `http://proxy.invalid:${dead}` }, dead);
  try {
    assert.equal(await r.send(), 502);
    assert.deepEqual(r.counted(), ["ECONNREFUSED"]);
  } finally {
    r.stop();
  }
});

test("a proxy's password is in neither the client's 502 nor the router's logs", async () => {
  // An authenticating proxy that turns the router's credentials down: Node's tunnel error then names
  // the proxy by its whole URL, user:password included.
  const refusing = net.createServer((socket) => {
    socket.once("data", () => socket.end("HTTP/1.1 407 Proxy Authentication Required\r\ncontent-length: 0\r\n\r\n"));
  });
  await new Promise<void>((resolve) => refusing.listen(0, "127.0.0.1", resolve));
  const port = (refusing.address() as net.AddressInfo).port;
  const r = await rig({ upstreamProxy: `http://user:s3cret@127.0.0.1:${port}` }, 443, "upstream.test");
  try {
    const answer = await r.exchange();
    assert.equal(answer.status, 502);
    assert.match(answer.text, /407/, "the refusal itself is still reported");
    assert.match(answer.text, new RegExp(`http://127\\.0\\.0\\.1:${port}`), "and the proxy is still named");
    assert.doesNotMatch(answer.text, /s3cret|user:/);
    const written = await r.written();
    assert.match(written, /407/);
    assert.doesNotMatch(written, /s3cret/);
  } finally {
    r.stop();
    refusing.close();
  }
});

test("a proxy that takes the connection and never answers CONNECT fails the turn in bounded time", async () => {
  const silent = net.createServer(() => { /* reads the CONNECT and says nothing */ });
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const r = await rig({ upstreamProxy: `http://127.0.0.1:${(silent.address() as net.AddressInfo).port}` }, 443, "upstream.test", { proxyTunnelTimeoutMs: 300 });
  try {
    const started = Date.now();
    const answer = await r.exchange();
    assert.equal(answer.status, 502);
    assert.match(answer.text, /tunnel timed out/);
    assert.ok(Date.now() - started < 5_000, "answered at the deadline, not when the client gives up");
    assert.deepEqual(r.counted(), [], "the proxy's silence is not the upstream's");
  } finally {
    r.stop();
    silent.close();
  }
});
