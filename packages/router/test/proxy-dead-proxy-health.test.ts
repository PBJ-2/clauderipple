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

async function rig(patch: Partial<Config>, upstreamPort: number, host = "localhost") {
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
  const proxy = new Proxy({
    config: () => cfg,
    log: new Logger(path.join(home, "router.log"), 1e6, 1, false),
    certs: new CertStore(home),
    health,
    home,
    requests: new RequestLog(path.join(home, "requests.jsonl")),
    upstreamPort,
  });
  await proxy.listen();
  /** One bootstrap request through the router, answered with the status it gave. */
  const send = async (): Promise<number> => {
    const socket = net.connect(proxyPort, "127.0.0.1");
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`);
    await new Promise<void>((resolve) => socket.once("data", resolve));
    const secure = tls.connect({ socket, servername: host, ca: ca.certPem });
    await new Promise<void>((resolve) => secure.once("secureConnect", resolve));
    secure.write(`GET /api/bootstrap HTTP/1.1\r\nHost: ${host}\r\ncontent-length: 0\r\n\r\n`);
    const first = await new Promise<Buffer>((resolve) => secure.once("data", resolve));
    secure.destroy();
    return Number(/^HTTP\/1\.1 (\d{3})/.exec(first.toString("latin1"))?.[1] ?? 0);
  };
  return {
    send,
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
