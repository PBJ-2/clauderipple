// Ultrafast is decided from the catalogue of the account a turn is actually sent with. Accounts
// on different plans are served different catalogues (Pro $500 lists `ultrafast` for GPT-6.2 Astra,
// Pro $200 does not), so a tier map read with the preferred account is wrong for a worker pinned to
// another one, and for a turn that moves to the next account after a refusal.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Logger } from "../src/log.ts";
import { ChatGptAdapter, type ChatGptOutcome } from "../src/providers/chatgpt/index.ts";
import { saveChatGptAccount } from "../src/providers/chatgpt/accounts.ts";
import { latestCodexVersion } from "../src/providers/chatgpt/catalog.ts";
import type { AnthropicRequest } from "../src/providers/chatgpt/translate.ts";

// The catalogue read asks the npm registry for the newest Codex version; its one-day cache is
// seeded here so no test touches the network.
await latestCodexVersion((async () => new Response('{"version":"0.170.0"}')) as unknown as typeof fetch);

const MODEL = "gpt-6.2-astra";
const catalogue = (tiers: string[]) => ({ models: [{ slug: MODEL, display_name: "GPT-6.2 Astra", visibility: "list", context_window: 272000, service_tiers: tiers.map((id) => ({ id })) }] });
const PRO_200 = catalogue(["priority"]);
const PRO_500 = catalogue(["priority", "ultrafast"]);
const sse = (events: object[]) => events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
const answer = sse([
  { type: "response.output_text.delta", delta: "answer" },
  { type: "response.completed", response: { service_tier: "default", usage: { input_tokens: 10, output_tokens: 2 } } },
]);

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return (server.address() as { port: number }).port;
}

/**
 * Two stored accounts, `a` first in the order (the one side calls such as the catalogue read
 * use) and `b`, each served its own catalogue. `turn(pin?)` runs one turn through `handle`.
 */
async function rig(t: TestContext, catalogues: { a: unknown; b: unknown }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-ultrafast-account-"));
  const grant = (token: string, accountId: string) => ({ accessToken: token, refreshToken: `rt-${token}`, accountId, expiresAt: Date.now() + 3_600_000 });
  const a = saveChatGptAccount(home, grant("tok-a", "acct-a"));
  const b = saveChatGptAccount(home, grant("tok-b", "acct-b"));
  const byToken: Record<string, unknown> = { "Bearer tok-a": catalogues.a, "Bearer tok-b": catalogues.b };
  const catalogueReads: string[] = [];
  const sent: { auth: string; tier: unknown }[] = [];
  const refuse = new Set<string>();
  const backend = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const auth = String(req.headers.authorization ?? "");
      if (req.method === "GET" && req.url?.startsWith("/codex/models")) {
        catalogueReads.push(auth);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(byToken[auth] ?? {}));
        return;
      }
      sent.push({ auth, tier: (JSON.parse(Buffer.concat(chunks).toString()) as { service_tier?: unknown }).service_tier });
      if (refuse.has(auth)) {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "300" }).end('{"error":{"type":"usage_limit_reached"}}');
        return;
      }
      // Like the backend measured 2026-11-24: a tier the account does not have is not refused, it is
      // served at another speed. Nothing in the answer tells the router it asked for the wrong tier.
      res.writeHead(200, { "content-type": "text/event-stream" }).end(answer);
    });
  });
  const backendPort = await listen(backend);
  const adapter = new ChatGptAdapter("gpt", { type: "chatgpt", auth: "own", url: `http://127.0.0.1:${backendPort}`, fast: { main: true }, ultrafast: { main: true } }, home, new Logger(null, 1e9, 0, false));
  const outcomes: ChatGptOutcome[] = [];
  const front = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const json = JSON.parse(Buffer.concat(chunks).toString()) as AnthropicRequest;
      const pin = req.headers["x-test-pin"];
      void adapter.handle(req, res, "/v1/messages", json, MODEL, "high", typeof pin === "string" ? { accountPin: pin } : {}).then((outcome) => outcomes.push(outcome));
    });
  });
  const frontPort = await listen(front);
  t.after(async () => {
    await Promise.all([backend, front].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    fs.rmSync(home, { recursive: true, force: true });
  });
  let turns = 0;
  const turn = async (pin?: string): Promise<ChatGptOutcome> => {
    const body = JSON.stringify({ model: "claude-opus-4-6", stream: false, messages: [{ role: "user", content: `turn ${++turns}` }] });
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: frontPort, method: "POST", path: "/v1/messages", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...(pin ? { "x-test-pin": pin } : {}) } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      req.on("error", reject);
      req.end(body);
    });
    assert.equal(status, 200);
    for (let i = 0; i < 100 && outcomes.length < turns; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    return outcomes[turns - 1]!;
  };
  /**
   * Waits (a second at most) for a catalogue read made with that account, then a moment more for
   * the adapter to take in the answer; whether one came is the caller's to assert.
   */
  const readWith = async (token: string): Promise<boolean> => {
    for (let i = 0; i < 100 && !catalogueReads.includes(`Bearer ${token}`); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 50));
    return catalogueReads.includes(`Bearer ${token}`);
  };
  return { adapter, a, b, pinA: a.id.slice(0, 8), pinB: b.id.slice(0, 8), sent, catalogueReads, refuse, turn, readWith };
}

test("a worker pinned to a Pro $500 account gets Ultrafast when the preferred account's plan lacks it", async (t) => {
  const r = await rig(t, { a: PRO_200, b: PRO_500 });
  // The router's own read (startup, every two hours, the dashboard) goes out with the preferred account.
  await r.adapter.fetchModels();
  await r.readWith("tok-b");
  const pinned = await r.turn(r.pinB);
  assert.deepEqual(r.sent.at(-1), { auth: "Bearer tok-b", tier: "ultrafast" }, "the pinned account lists the tier for this model");
  assert.equal(pinned.requestedTier, "ultrafast");
  assert.match(pinned.note!, / ultrafast$/);
  const preferred = await r.turn();
  assert.deepEqual(r.sent.at(-1), { auth: "Bearer tok-a", tier: "priority" }, "the preferred account does not, so its turn falls back to Fast");
  assert.equal(preferred.requestedTier, "priority");
  assert.deepEqual([...new Set(r.catalogueReads)].sort(), ["Bearer tok-a", "Bearer tok-b"], "with Ultrafast on, the router's read covers every signed-in account, so a pinned worker's first turn is right too");
});

test("a worker pinned to an account without Ultrafast is not sent the tier the preferred account has", async (t) => {
  const r = await rig(t, { a: PRO_500, b: PRO_200 });
  await r.adapter.fetchModels();
  await r.readWith("tok-b");
  const pinned = await r.turn(r.pinB);
  assert.deepEqual(r.sent.at(-1), { auth: "Bearer tok-b", tier: "priority" });
  assert.equal(pinned.requestedTier, "priority");
  await r.turn();
  assert.deepEqual(r.sent.at(-1), { auth: "Bearer tok-a", tier: "ultrafast" });
});

test("an account whose catalogue has not been read goes out on Fast once, and its own read decides its next turns", async (t) => {
  // No router read at all: the first turn is the first time this adapter needs a tier.
  const r = await rig(t, { a: PRO_200, b: PRO_500 });
  await r.turn(r.pinB);
  assert.deepEqual(r.sent.at(-1), { auth: "Bearer tok-b", tier: "priority" }, "an unread catalogue is not eligibility");
  await r.readWith("tok-b");
  await r.turn(r.pinB);
  assert.deepEqual(r.sent.at(-1), { auth: "Bearer tok-b", tier: "ultrafast" }, "the turn started a read with the account it was sent with, and that read decides");
  assert.deepEqual(r.catalogueReads, ["Bearer tok-b"], "and with that account only");
});

test("a turn that moves to the next account is sent with that account's tier", async (t) => {
  const r = await rig(t, { a: PRO_200, b: PRO_500 });
  await r.adapter.fetchModels();
  await r.readWith("tok-b");
  r.refuse.add("Bearer tok-b");
  const moved = await r.turn(r.pinB);
  assert.deepEqual(r.sent.slice(-2), [{ auth: "Bearer tok-b", tier: "ultrafast" }, { auth: "Bearer tok-a", tier: "priority" }], "the pin first with its tier, then the pool's account with its own");
  assert.equal(moved.account, r.a.id);
  assert.equal(moved.requestedTier, "priority", "the tier recorded is the one the answering account was sent");
});
