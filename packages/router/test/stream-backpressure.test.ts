import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import net from "node:net";
import { OpenAiCompatibleAdapter } from "../src/providers/openai/index.ts";
import { Logger } from "../src/log.ts";
import { backpressured, drained, mayPing } from "../src/providers/stream-writer.ts";
import type { AnthropicRequest } from "../src/providers/chatgpt/translate.ts";

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

class FakeRes extends EventEmitter {
  writableNeedDrain = false;
  writableEnded = false;
  destroyed = false;
}

test("drained waits for drain, and for close or error so a client that left frees the loop", async () => {
  for (const event of ["drain", "close", "error"]) {
    const res = new FakeRes();
    res.writableNeedDrain = true;
    let released = false;
    const waiting = drained(res as never).then(() => { released = true; });
    await delay(5);
    assert.equal(released, false, "held while the client is not reading");
    res.emit(event);
    await waiting;
    assert.equal(res.listenerCount("drain") + res.listenerCount("close") + res.listenerCount("error"), 0, "no listener is left behind");
  }
  const idle = new FakeRes();
  await drained(idle as never);
});

test("a keepalive is skipped while the client is backpressured, and after the response ended", () => {
  const res = new FakeRes();
  assert.equal(mayPing(res as never), true);
  res.writableNeedDrain = true;
  assert.equal(mayPing(res as never), false);
  assert.equal(backpressured(res as never), true);
  res.writableNeedDrain = false;
  res.writableEnded = true;
  assert.equal(mayPing(res as never), false);
});

// An OpenAI-compatible vendor that streams text for as long as its socket takes writes, counting what it sent.
const CHUNK = "x".repeat(16 * 1024);
const EVENTS = 1500;
let sent = 0;
const upstream = http.createServer((req, res) => {
  req.resume();
  req.on("end", async () => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (let i = 0; i < EVENTS; i++) {
      const ok = res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: CHUNK }, finish_reason: null }] })}\n\n`);
      sent++;
      // Node buffers what the socket cannot take; stop at a drain so `sent` counts only what could move.
      if (!ok) await new Promise<void>((resolve) => res.once("drain", resolve));
    }
    res.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
});
await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
const upstreamPort = (upstream.address() as net.AddressInfo).port;

const adapter = new OpenAiCompatibleAdapter("fake", { type: "openai-compatible", url: `http://127.0.0.1:${upstreamPort}/v1`, caps: { reasoning: "none" } as never }, new Logger(null, 1e6, 1, false));
const front = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    const json: AnthropicRequest = { model: "claude", stream: true, messages: [{ role: "user", content: "go" }] };
    void adapter.handle(req, res, "/v1/messages", json, "vendor", "high", undefined, { kind: "turn" });
  });
});
await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
const frontPort = (front.address() as net.AddressInfo).port;

test("a client that stops reading pauses the upstream read; resuming it delivers the whole stream", async () => {
  sent = 0;
  const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: frontPort, method: "POST", path: "/v1/messages", headers: { "content-type": "application/json", "content-length": "2" } }, resolve);
    req.on("error", reject);
    req.end("{}");
  });
  response.pause(); // the consumer is slow: it takes nothing
  await delay(800);
  const whileStalled = sent;
  // Socket buffers on three hops (upstream out, our read, client in) hold some megabytes; the stream is 24 MB, since Linux CI runners buffer about 7 MB (456 of 600 events, 2026-12-11).
  assert.ok(whileStalled < EVENTS * 0.7, `the upstream was read ${whileStalled} of ${EVENTS} events while nobody was reading`);
  await delay(300);
  assert.equal(sent, whileStalled, "and it stays where it is: no read goes on behind a stalled client");

  let text = "";
  response.setEncoding("utf8");
  response.on("data", (piece: string) => { text += piece; });
  response.resume();
  await new Promise<void>((resolve) => response.on("end", resolve));
  assert.equal(sent, EVENTS);
  assert.equal((text.match(/"type":"text_delta"/g) ?? []).length > 0, true);
  assert.ok(text.includes("message_stop"), "the stream ends properly once the client reads again");
  assert.ok(text.length > EVENTS * CHUNK.length, "every byte the vendor sent reached the client");
});

test("teardown", () => {
  upstream.close();
  front.close();
  upstream.closeAllConnections();
  front.closeAllConnections();
});
