// What a restart owes the log files: every row of a finished turn on disk before the process goes
// (queued is not enough: the history is written off the loop), and a disk that stalls must not hold
// the exit past the time `clauderipple restart` waits for it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { flushWithin } from "../src/append-writer.ts";
import { CertStore } from "../src/certs.ts";
import { DEFAULTS, type Config } from "../src/config.ts";
import { UpstreamHealth } from "../src/health.ts";
import { OpenAiIngress } from "../src/ingress/server.ts";
import { Logger } from "../src/log.ts";
import { Proxy } from "../src/proxy.ts";
import { RequestLog, type RequestRecord } from "../src/requestlog.ts";

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "cr-shutdown-flush-"));
const stalled = (): Promise<void> => new Promise<void>(() => {});
const row = (n: number): RequestRecord => ({ id: `id-${n}`, at: new Date(1_700_000_000_000 + n).toISOString(), ms: 5, status: 200, ok: true, kind: "messages", source: "a", target: "b", provider: "p", stream: true });

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

function config(proxyPort: number, openaiPort?: number): Config {
  return { ...DEFAULTS, listen: { host: "127.0.0.1", port: proxyPort, ...(openaiPort !== undefined ? { openaiPort } : {}) }, providers: {}, routes: {}, direct: [] };
}

test("a finished turn's row queued by the ingress is in the file when its drain returns", async () => {
  const dir = tmp();
  const file = path.join(dir, "requests.jsonl");
  const requests = new RequestLog(file);
  const ingress = new OpenAiIngress({ config: () => config(0, 0), log: new Logger(null, 1e9, 0, false), requests, home: dir });
  try {
    await ingress.listen();
    // The turn finishes and hands its row over just before the drain: queued, not yet written.
    ingress.rows.write((record) => requests.add(record), row(1), undefined);
    await ingress.drain(1);
    const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    assert.match(text, /"id":"id-1"/, "the row is on disk, not only queued");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("flushWithin returns true once the writers are flushed, and false at its deadline when one stalls", async () => {
  let flushed = false;
  const slow = { flush: async () => { await new Promise((resolve) => setTimeout(resolve, 30)); flushed = true; } };
  assert.equal(await flushWithin(1_000, slow), true);
  assert.equal(flushed, true, "a write that is merely slow is waited for");

  const started = Date.now();
  assert.equal(await flushWithin(60, slow, { flush: stalled }), false);
  assert.ok(Date.now() - started < 500, "the stalled writer was not waited for");
});

test("a proxy drain whose log write stalls still returns within its flush bound", async () => {
  const dir = tmp();
  const ca = await import("../src/x509.ts").then((x509) => x509.createCa({ cn: "shutdown flush test" }));
  fs.writeFileSync(path.join(dir, "ca.pem"), ca.certPem);
  fs.writeFileSync(path.join(dir, "ca.key"), ca.keyPem);
  const requests = Object.assign(new RequestLog(path.join(dir, "requests.jsonl")), { flush: stalled });
  const logger = Object.assign(new Logger(path.join(dir, "router.log"), 1e6, 1, false), { flush: stalled });
  const port = await freePort();
  const proxy = new Proxy({
    config: () => config(port),
    log: logger,
    certs: new CertStore(dir),
    health: new UpstreamHealth(() => 100, () => {}),
    home: dir,
    requests,
    upstreamAgent: new https.Agent({ keepAlive: false }),
  });
  try {
    await proxy.listen();
    const started = Date.now();
    await proxy.drain(0, undefined, 80);
    assert.ok(Date.now() - started < 2_000, "the drain did not wait on a write that never finishes");
  } finally {
    proxy.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("an ingress drain whose history write stalls still returns within its flush bound", async () => {
  const dir = tmp();
  const requests = Object.assign(new RequestLog(path.join(dir, "requests.jsonl")), { flush: stalled });
  const ingress = new OpenAiIngress({ config: () => config(0, 0), log: new Logger(null, 1e9, 0, false), requests, home: dir });
  try {
    await ingress.listen();
    const started = Date.now();
    await ingress.drain(0, undefined, 80);
    assert.ok(Date.now() - started < 2_000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
