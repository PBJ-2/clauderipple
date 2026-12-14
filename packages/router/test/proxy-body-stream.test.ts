// A large body for anything but /v1/messages is piped to the upstream as it arrives, not collected whole
// first; a small one, and every /v1/messages request, is still collected (the sent-twice paths need it).
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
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

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

type Seen = { method: string; path: string; headers: Record<string, string | string[] | undefined>; bytes: number; hash: string; startedAtBytes: number; done: boolean };

async function rig() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-body-stream-"));
  const ca = createCa({ cn: "clauderipple body stream test" });
  const leaf = createLeaf({ host: "localhost", caCertPem: ca.certPem, caKeyPem: ca.keyPem });
  fs.writeFileSync(path.join(home, "ca.pem"), ca.certPem);
  fs.writeFileSync(path.join(home, "ca.key"), ca.keyPem);

  const seen: Seen[] = [];
  const upstream = https.createServer({ cert: leaf.certPem, key: leaf.keyPem }, (req, res) => {
    const entry: Seen = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, bytes: 0, hash: "", startedAtBytes: 0, done: false };
    seen.push(entry);
    const hash = crypto.createHash("sha256");
    req.on("data", (chunk: Buffer) => { entry.bytes += chunk.length; hash.update(chunk); });
    req.on("end", () => {
      entry.hash = hash.digest("hex");
      entry.done = true;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ bytes: entry.bytes }));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = (upstream.address() as net.AddressInfo).port;

  const proxyPort = await freePort();
  const cfg: Config = { ...DEFAULTS, upstream: "localhost", listen: { host: "127.0.0.1", port: proxyPort }, providers: {}, routes: {}, direct: [] };
  const logger = new Logger(path.join(home, "router.log"), 1e6, 1, false);
  const proxy = new Proxy({
    config: () => cfg,
    log: logger,
    certs: new CertStore(home),
    health: new UpstreamHealth(() => 100, () => {}),
    home,
    requests: new RequestLog(path.join(home, "requests.jsonl")),
    upstreamPort,
    upstreamAgent: new https.Agent({ ca: ca.certPem, keepAlive: false }),
  });
  await proxy.listen();

  const connect = async (): Promise<tls.TLSSocket> => {
    const socket = net.connect(proxyPort, "127.0.0.1");
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.write("CONNECT localhost:443 HTTP/1.1\r\nHost: localhost:443\r\n\r\n");
    await new Promise<void>((resolve) => socket.once("data", resolve));
    const secure = tls.connect({ socket, servername: "localhost", ca: ca.certPem });
    await new Promise<void>((resolve) => secure.once("secureConnect", resolve));
    return secure;
  };
  const readResponse = (secure: tls.TLSSocket): Promise<string> => new Promise((resolve) => {
    let text = "";
    secure.on("data", (chunk: Buffer) => {
      text += chunk.toString("latin1");
      if (/\r\n\r\n[\s\S]*\}/.test(text) && text.includes('"bytes"')) resolve(text);
    });
  });

  return {
    seen, proxy, connect, readResponse, home,
    log: async (): Promise<string> => { await logger.flush(); return fs.readFileSync(path.join(home, "router.log"), "utf8"); },
    stop: async () => {
      proxy.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

test("a large upload is on its way to the upstream before the client has finished sending it", async () => {
  const r = await rig();
  try {
    const total = 2 * 1024 * 1024;
    const body = crypto.randomBytes(total);
    const secure = await r.connect();
    secure.write(`POST /api/upload HTTP/1.1\r\nHost: localhost\r\ncontent-type: application/octet-stream\r\ncontent-length: ${total}\r\n\r\n`);
    secure.write(body.subarray(0, total / 2));
    await delay(300);
    assert.equal(r.seen.length, 1, "the upstream has the request while the client is still sending");
    assert.ok(r.seen[0]!.bytes > 0 && !r.seen[0]!.done, `${r.seen[0]!.bytes} bytes arrived and the rest is still to come`);
    secure.write(body.subarray(total / 2));
    const response = await r.readResponse(secure);
    assert.match(response, /^HTTP\/1\.1 200/);
    assert.equal(r.seen[0]!.bytes, total);
    assert.equal(r.seen[0]!.hash, crypto.createHash("sha256").update(body).digest("hex"), "every byte, unchanged");
    assert.equal(r.seen[0]!.headers["content-length"], String(total), "the client's own length is kept");
    secure.destroy();
  } finally { await r.stop(); }
});

test("a chunked upload of unknown length is piped and arrives whole", async () => {
  const r = await rig();
  try {
    const parts = [crypto.randomBytes(40_000), crypto.randomBytes(70_000), crypto.randomBytes(5)];
    const secure = await r.connect();
    secure.write("POST /api/upload HTTP/1.1\r\nHost: localhost\r\ntransfer-encoding: chunked\r\n\r\n");
    for (const part of parts) {
      secure.write(`${part.length.toString(16)}\r\n`);
      secure.write(part);
      secure.write("\r\n");
      await delay(20);
    }
    assert.equal(r.seen.length, 1, "forwarded before the last chunk");
    secure.write("0\r\n\r\n");
    const response = await r.readResponse(secure);
    assert.match(response, /^HTTP\/1\.1 200/);
    assert.equal(r.seen[0]!.hash, crypto.createHash("sha256").update(Buffer.concat(parts)).digest("hex"));
    secure.destroy();
  } finally { await r.stop(); }
});

test("a small body is collected as before, and a /v1/messages body is never piped", async () => {
  const r = await rig();
  try {
    const small = await r.connect();
    small.write("POST /api/small HTTP/1.1\r\nHost: localhost\r\ncontent-length: 10\r\n\r\n01234");
    await delay(200);
    assert.equal(r.seen.length, 0, "nothing is sent before the whole small body is in");
    small.write("56789");
    assert.match(await r.readResponse(small), /^HTTP\/1\.1 200/);
    assert.equal(r.seen[0]!.bytes, 10);
    small.destroy();

    const big = Buffer.from(JSON.stringify({ model: "claude-opus-4-8", messages: [{ role: "user", content: "x".repeat(600 * 1024) }] }));
    const messages = await r.connect();
    messages.write(`POST /v1/messages HTTP/1.1\r\nHost: localhost\r\ncontent-type: application/json\r\ncontent-length: ${big.length}\r\n\r\n`);
    messages.write(big.subarray(0, big.length / 2));
    await delay(200);
    assert.equal(r.seen.length, 1, "no new upstream request for the half-sent /v1/messages body");
    messages.write(big.subarray(big.length / 2));
    assert.match(await r.readResponse(messages), /^HTTP\/1\.1 200/);
    assert.equal(r.seen[1]!.bytes, big.length);
    messages.destroy();
  } finally { await r.stop(); }
});

test("a client that leaves mid-upload leaves no request open", async () => {
  const r = await rig();
  try {
    const secure = await r.connect();
    secure.write("POST /api/upload HTTP/1.1\r\nHost: localhost\r\ncontent-length: 5000000\r\n\r\n");
    secure.write(crypto.randomBytes(300_000));
    await delay(200);
    assert.equal(r.proxy.stats.inFlight, 1);
    secure.destroy();
    for (let waited = 0; r.proxy.stats.inFlight > 0 && waited < 2_000; waited += 20) await delay(20);
    assert.equal(r.proxy.stats.inFlight, 0, "the request was closed out");
  } finally { await r.stop(); }
});

const MIB = 1024 * 1024;

test("a body that declares more than the 64 MiB cap is refused before any of it is sent upstream", async () => {
  const r = await rig();
  try {
    const secure = await r.connect();
    secure.write(`POST /v1/files HTTP/1.1\r\nHost: localhost\r\ncontent-type: application/octet-stream\r\ncontent-length: ${70 * MIB}\r\n\r\n`);
    secure.write(Buffer.alloc(300_000));
    const response = await new Promise<string>((resolve) => {
      let text = "";
      secure.on("data", (chunk: Buffer) => { text += chunk.toString("latin1"); if (text.includes("\r\n\r\n")) resolve(text); });
      secure.on("close", () => resolve(text));
    });
    assert.match(response, /^HTTP\/1\.1 400/, "main's status for a body over the cap");
    await delay(100);
    assert.equal(r.seen.length, 0, "no part of it reached the upstream");
    assert.match(await r.log(), /body too large/);
    secure.destroy();
  } finally { await r.stop(); }
});

test("a chunked body that crosses the cap is the local limit, not a 502 from the upstream", async () => {
  const r = await rig();
  try {
    const secure = await r.connect();
    const answer = new Promise<string>((resolve) => {
      let text = "";
      secure.on("data", (chunk: Buffer) => { text += chunk.toString("latin1"); if (text.includes("\r\n\r\n")) resolve(text); });
      secure.on("close", () => resolve(text));
      secure.on("error", () => resolve(text));
    });
    secure.write("POST /v1/files HTTP/1.1\r\nHost: localhost\r\ntransfer-encoding: chunked\r\n\r\n");
    const part = Buffer.alloc(MIB);
    for (let i = 0; i < 66 && !secure.destroyed; i++) {
      secure.write(`${part.length.toString(16)}\r\n`);
      if (!secure.write(part)) await new Promise<void>((resolve) => secure.once("drain", resolve));
      secure.write("\r\n");
    }
    const response = await answer;
    assert.match(response, /^HTTP\/1\.1 400/, `the local limit, not 502: ${response.slice(0, 80)}`);
    const log = await r.log();
    assert.match(log, /body too large/);
    assert.doesNotMatch(log, /upstream error/, "not reported as the upstream's failure");
    secure.destroy();
  } finally { await r.stop(); }
});
