// The CLI bootstrap is edited on its way through, so it is read whole. A 403 is read ahead of the
// forward (its meaning is in its body); the bootstrap edit must then use that body instead of waiting
// for an end that has already happened, which left the probe and the picker switch to time out.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import https from "node:https";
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
import { createCa, createLeaf } from "../src/x509.ts";

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}


async function rig() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-bootstrap-403-"));
  const ca = createCa({ cn: "clauderipple bootstrap 403 test" });
  const leaf = createLeaf({ host: "localhost", caCertPem: ca.certPem, caKeyPem: ca.keyPem });
  fs.writeFileSync(path.join(home, "ca.pem"), ca.certPem);
  fs.writeFileSync(path.join(home, "ca.key"), ca.keyPem);
  const refusal = JSON.stringify({ error: { type: "forbidden", message: "Request not allowed" } });
  const upstream = https.createServer({ cert: leaf.certPem, key: leaf.keyPem }, (req, res) => {
    req.resume();
    req.on("end", () => res.writeHead(403, { "content-type": "application/json" }).end(refusal));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = (upstream.address() as net.AddressInfo).port;
  const proxyPort = await freePort();
  const cfg: Config = { ...DEFAULTS, upstream: "localhost", listen: { host: "127.0.0.1", port: proxyPort }, providers: {}, routes: {}, direct: [] };
  const proxy = new Proxy({
    config: () => cfg,
    log: new Logger(path.join(home, "router.log"), 1e6, 1, false),
    certs: new CertStore(home),
    health: new UpstreamHealth(() => 100, () => {}),
    home,
    requests: new RequestLog(path.join(home, "requests.jsonl")),
    upstreamPort,
    upstreamAgent: new https.Agent({ ca: ca.certPem, keepAlive: true, maxSockets: 1 }),
  });
  await proxy.listen();
  const get = async (): Promise<{ status: number; body: string }> => {
    const socket = net.connect(proxyPort, "127.0.0.1");
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.write("CONNECT localhost:443 HTTP/1.1\r\nHost: localhost:443\r\n\r\n");
    await new Promise<void>((resolve) => socket.once("data", resolve));
    const secure = tls.connect({ socket, servername: "localhost", ca: ca.certPem });
    await new Promise<void>((resolve) => secure.once("secureConnect", resolve));
    secure.write("GET /api/claude_cli/bootstrap HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
    let text = "";
    secure.setEncoding("latin1");
    await new Promise<void>((resolve) => { secure.on("data", (c: string) => { text += c; }); secure.on("close", () => resolve()); secure.on("error", () => resolve()); });
    return { status: Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0), body: text.split("\r\n\r\n").slice(1).join("") };
  };
  return {
    get,
    refusal,
    stop: async () => {
      proxy.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

test("a 403 on the CLI bootstrap is answered with its own body, not left to time out", { timeout: 15_000 }, async () => {
  const r = await rig();
  try {
    const got = await r.get();
    assert.equal(got.status, 403);
    assert.equal(got.body, r.refusal);
  } finally {
    await r.stop();
  }
});
