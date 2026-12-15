// End-to-end through the adapter with a fake Codex backend: verifies headers, the request we
// send, SSE parsing over real HTTP, streaming translation, non-streaming assembly and error mapping.
import { test } from "node:test";
import { readLogged } from "./logged.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { ChatGptAdapter, rateLimitsFromHeaders, rateLimitsFromUsage, streamHold } from "../src/providers/chatgpt/index.ts";
import { saveChatGptAccount, updateChatGptAccount } from "../src/providers/chatgpt/accounts.ts";
import { Logger } from "../src/log.ts";
import { decodeEnvelope, encodeEnvelope } from "../src/reasoning.ts";
import type { AnthropicRequest } from "../src/providers/chatgpt/translate.ts";
import { requestKind } from "../src/routing.ts";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-gpt-"));
fs.writeFileSync(path.join(home, "chatgpt-auth.json"), JSON.stringify({ accessToken: "tok_test", accountId: "acct_test", expiresAt: Date.now() + 3600_000, source: "own" }));

type Seen = { headers: http.IncomingHttpHeaders; body: Record<string, unknown>; path: string };
const seen: Seen[] = [];
let mode: "stream" | "search" | "image" | "image-refused" | "error429" | "capacity429" | "sse-error" | "cut-off" | "done-text" | "done-tool" | "done-complete" | "cancel-stream" | "context-error" | "slow-first-item" | "sealed" | "refuse-reasoning" = "stream";
// Active quota lookup (GET /wham/usage): its own mode so it can be exercised independently.
let usageMode: "ok" | "unauthorized" | "no-window" = "ok";
let usageHits = 0;
const usageAuth: string[] = [];
let usageDelayMs = 0;
let turnStates = 0;
let capacityRetryAfter: string | undefined;
const usageBody = {
  plan_type: "prolite",
  rate_limit: {
    allowed: true,
    primary_window: { used_percent: 40, limit_window_seconds: 604800, reset_after_seconds: 559014, reset_at: 1790432598 },
    secondary_window: null,
  },
};

const sse = (evs: Record<string, unknown>[]): string => evs.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
const happy = [
  { type: "codex.rate_limits", plan_type: "prolite", rate_limits: { primary: { used_percent: 42 } } },
  { type: "response.created", response: { id: "resp_x" } },
  { type: "response.output_item.added", item: { type: "message", id: "m1" } },
  { type: "response.output_text.delta", delta: "Hi", item_id: "m1" },
  { type: "response.output_item.done", item: { type: "message", id: "m1" } },
  { type: "response.output_item.added", item: { type: "function_call", id: "fc1", call_id: "call_1", name: "Read", arguments: "" } },
  { type: "response.function_call_arguments.delta", delta: '{"file_path":"a"}', item_id: "fc1" },
  { type: "response.function_call_arguments.done", arguments: '{"file_path":"a"}', item_id: "fc1" },
  { type: "response.output_item.done", item: { type: "function_call", id: "fc1" } },
  { type: "response.completed", response: { id: "resp_x", usage: { input_tokens: 500, input_tokens_details: { cached_tokens: 450 }, output_tokens: 7 } } },
];

const backend = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    if ((req.url ?? "").split("?")[0] === "/wham/usage") {
      usageHits += 1;
      usageAuth.push(String(req.headers.authorization ?? ""));
      const respond = (): void => {
        if (usageMode === "unauthorized") {
          res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ detail: "unauthorized" }));
        } else if (usageMode === "no-window") {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ plan_type: "prolite", rate_limit: { primary_window: null } }));
        } else {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(usageBody));
        }
      };
      if (usageDelayMs > 0) setTimeout(respond, usageDelayMs);
      else respond();
      return;
    }
    seen.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>, path: req.url ?? "" });
    if (mode === "image" || mode === "image-refused") {
      // The shape measured 2026-09-29: the image is an output item's base64 `result`; a refusal is prose alone.
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sse(mode === "image" ? [
        { type: "response.created", response: {} },
        { type: "response.output_item.done", item: { id: "ig_1", type: "image_generation_call", status: "completed", output_format: "png", quality: "low", size: "1536x1024", revised_prompt: "a boat", result: Buffer.from("PNGDATA").toString("base64") } },
        { type: "response.completed", response: { usage: { input_tokens: 2249, output_tokens: 75 } } },
      ] : [
        { type: "response.created", response: {} },
        { type: "response.output_text.delta", delta: "I can't make that." },
        { type: "response.completed", response: {} },
      ]));
      return;
    }
    if (mode === "search") {
      res.writeHead(200, { "content-type": "text/event-stream", "x-codex-primary-used-percent": "41" });
      res.end(sse([
        { type: "response.output_item.added", item: { id: "ws_1", type: "web_search_call", status: "in_progress" } },
        { type: "response.web_search_call.completed", item_id: "ws_1" },
        { type: "response.output_text.delta", delta: "Node 24.21.0 is current." },
        { type: "response.output_text.annotation.added", annotation: { type: "url_citation", title: "Node.js downloads", url: "https://nodejs.org/en/download/current" } },
        { type: "response.output_text.annotation.added", annotation: { type: "url_citation", title: "duplicate", url: "https://nodejs.org/en/download/current" } },
        { type: "response.completed", response: { tool_usage: { web_search: { num_requests: 1 } }, usage: { input_tokens: 100, output_tokens: 10 } } },
      ]));
      return;
    }
    if (mode === "error429") {
      res
        .writeHead(429, {
          "content-type": "application/json",
          "x-codex-plan-type": "prolite",
          "x-codex-primary-used-percent": "100",
          "x-codex-primary-window-minutes": "10080",
          "x-codex-primary-reset-after-seconds": "535755",
          "x-codex-secondary-used-percent": "0",
          "x-codex-secondary-window-minutes": "0",
        })
        .end(JSON.stringify({ error: { message: "The usage limit has been reached", type: "usage_limit_reached" } }));
      return;
    }
    if (mode === "capacity429") {
      // Measured 2026-11-30: the Codex edge out of capacity, carrying the same 100%-window headers
      // a quota refusal does. It cools briefly instead of parking until the weekly reset.
      res
        .writeHead(429, {
          "content-type": "application/json",
          ...(capacityRetryAfter !== undefined ? { "retry-after": capacityRetryAfter } : {}),
          "x-codex-plan-type": "prolite",
          "x-codex-primary-used-percent": "100",
          "x-codex-primary-window-minutes": "10080",
          "x-codex-primary-reset-after-seconds": "535755",
        })
        .end(JSON.stringify({ error: { type: "rate_limit_error", code: "turn_rate_limit_exceeded", message: "Codex is at capacity, please try again later" } }));
      return;
    }
    // The backend refusing the sealed reasoning it was handed back (another account, another model).
    if (mode === "refuse-reasoning" && JSON.stringify(seen.at(-1)!.body).includes("encrypted_content")) {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Invalid value for 'input[1].encrypted_content': not produced by this model" } }));
      return;
    }
    // Every real answer carries the backend's opaque turn token; count them so a test can tell
    // which one the adapter echoed.
    turnStates += 1;
    res.writeHead(200, { "content-type": "text/event-stream", "x-codex-turn-state": `ts-${turnStates}` });
    if (mode === "context-error") {
      res.end(sse([{ type: "response.created", response: {} }, { type: "response.failed", response: { error: { code: "context_length_exceeded", message: "Your input exceeds the context window of this model. Please adjust your input and try again." } } }]));
      return;
    }
    if (mode === "sse-error") {
      res.end(sse([{ type: "response.created", response: {} }, { type: "error", error: { code: "server_is_overloaded", message: "overloaded" } }]));
      return;
    }
    if (mode === "slow-first-item") {
      // Headers and response.created at once, the first item only after the hold has run out.
      res.write(sse([{ type: "response.created", response: {} }]));
      setTimeout(() => res.end(sse(happy.slice(2))), 400);
      return;
    }
    if (mode === "cancel-stream") {
      res.write(sse(happy.slice(0, 4)));
      return;
    }
    if (mode === "done-text" || mode === "done-tool" || mode === "done-complete") {
      const events = mode === "done-text" ? happy.slice(0, 4) : mode === "done-tool" ? happy.slice(0, 6) : happy;
      res.end(sse(events) + "data: [DONE]\n\n");
      return;
    }
    if (mode === "cut-off") {
      res.end(sse([{ type: "response.created", response: {} }, { type: "response.output_text.delta", delta: "Hal" }]));
      return;
    }
    if (mode === "sealed") {
      res.end(sse([
        { type: "response.created", response: { id: "resp_x" } },
        { type: "response.output_item.added", item: { type: "reasoning", id: "rs_1" } },
        { type: "response.reasoning_summary_text.delta", delta: "thinking…", item_id: "rs_1" },
        { type: "response.output_item.done", item: { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "gAAAAsealed" } },
        ...happy.slice(5),
      ]));
      return;
    }
    const body = sse(happy);
    // deliver in awkward chunk boundaries to exercise the parser
    let i = 0;
    const step = (): void => {
      if (i >= body.length) return void res.end();
      const n = 37 + ((i * 7) % 50);
      res.write(body.slice(i, i + n));
      i += n;
      setTimeout(step, 1);
    };
    step();
  });
});

const log = new Logger(null, 1e9, 0, false);
let adapter: ChatGptAdapter;
let handled: ReturnType<ChatGptAdapter["handle"]>;
const front = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    const json = JSON.parse(Buffer.concat(chunks).toString()) as AnthropicRequest;
    const requestPath = (req.url ?? "/v1/messages").split("?")[0] ?? "/v1/messages";
    handled = adapter.handle(req, res, req.url ?? "/v1/messages", json, "gpt-5.6-terra", "high", { kind: requestKind(json, requestPath) });
  });
});

async function listen(s: http.Server): Promise<number> {
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  return (s.address() as { port: number }).port;
}

const backendPort = await listen(backend);
const frontPort = await listen(front);
adapter = new ChatGptAdapter("chatgpt", { type: "chatgpt", auth: "own", url: `http://127.0.0.1:${backendPort}`, instructionsAppend: "Be brief." }, home, log);

function call(body: unknown, p = "/v1/messages"): Promise<{ status: number; text: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: "127.0.0.1", port: frontPort, method: "POST", path: p, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) } }, (res) => {
      let text = "";
      res.on("data", (c: Buffer) => (text += c.toString()));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text, headers: res.headers }));
    });
    req.on("error", reject);
    req.end(data);
  });
}

const request: AnthropicRequest = { model: "claude-opus-4-6", stream: true, system: "sys", messages: [{ role: "user", content: "read a" }], tools: [{ name: "Read", input_schema: { type: "object" } }] };

test("streaming: headers, request body, and translated Anthropic SSE", async () => {
  mode = "stream";
  const r = await call(request);
  assert.equal(r.status, 200);
  assert.equal(r.headers["content-type"], "text/event-stream");
  const s = seen.at(-1)!;
  assert.equal(s.path, "/codex/responses");
  assert.equal(s.headers.authorization, "Bearer tok_test");
  assert.equal(s.headers["chatgpt-account-id"], "acct_test");
  assert.equal(s.headers["openai-beta"], "responses=experimental");
  assert.equal(s.headers.originator, "codex_cli_rs");
  // The conversation's identity rides in the headers the Codex CLI uses; the backend keys the
  // prompt cache on it (2026-09-20). All four name the same conversation as the body does.
  assert.equal(s.headers["session-id"], s.body.prompt_cache_key);
  assert.equal(s.headers["thread-id"], s.body.prompt_cache_key);
  assert.equal(s.headers["x-client-request-id"], s.body.prompt_cache_key);
  assert.equal(s.headers["x-codex-window-id"], `${s.body.prompt_cache_key}:0`);
  assert.equal((s.body.client_metadata as { session_id: string }).session_id, s.body.prompt_cache_key);
  assert.equal(s.body.model, "gpt-5.6-terra");
  assert.equal(s.body.stream, true);
  assert.equal(s.body.store, false);
  assert.ok(String(s.body.instructions).endsWith("Be brief."));
  assert.deepEqual(s.body.reasoning, { effort: "high", summary: "auto" });
  const events = r.text.split("\n\n").filter(Boolean).map((f) => f.split("\n")[0]!.replace("event: ", ""));
  assert.equal(events[0], "message_start");
  assert.deepEqual(events.slice(-2), ["message_delta", "message_stop"]);
  assert.ok(r.text.includes('"text_delta","text":"Hi"'));
  assert.ok(r.text.includes('"partial_json":"{\\"file_path\\":\\"a\\"}"'));
  assert.ok(r.text.includes('"cache_read_input_tokens":450'));
  assert.equal(adapter.lastRateLimits?.plan_type, "prolite");
});

test("an Auto mode classifier's Responses instructions stay exactly as sent", async () => {
  mode = "stream";
  const system = "You are a security monitor for autonomous AI coding agents.\n\nJudge this action.";
  const classifier: AnthropicRequest = { model: "claude-haiku-5-5", stream: true, system, messages: [{ role: "user", content: "check" }] };
  const response = await call(classifier);
  assert.equal(response.status, 200);
  assert.equal(seen.at(-1)?.body.instructions, system);
});

test("hosted web search sends the measured Responses tool and extracts cited results", async () => {
  mode = "search";
  const outcome = await adapter.webSearch("gpt-5.6-terra", 5).search({
    query: "latest Node.js 24 release",
    allowedDomains: ["nodejs.org"],
  });
  const s = seen.at(-1)!;
  assert.equal(s.path, "/codex/responses");
  assert.equal(s.headers.authorization, "Bearer tok_test");
  assert.equal(s.body.tool_choice, "required");
  assert.deepEqual(s.body.tools, [{
    type: "web_search",
    search_context_size: "low",
    external_web_access: true,
    filters: { allowed_domains: ["nodejs.org"] },
  }]);
  assert.deepEqual(outcome.hits, [{ title: "Node.js downloads", url: "https://nodejs.org/en/download/current" }]);
  assert.equal(outcome.text, "Node 24.21.0 is current.");
  // The search spends the account's quota, so the tokens it read travel with the outcome.
  assert.deepEqual(outcome.usage, { input: 100, cached: 0, output: 10 });
});

test("image generation sends the hosted tool with references and returns the decoded image", async () => {
  mode = "image";
  const image = await adapter.generateImage("gpt-5.6-terra", {
    prompt: "a paper boat",
    aspect: "square",
    background: "transparent",
    images: [{ mediaType: "image/png", data: "QUJD" }],
  });
  const s = seen.at(-1)!;
  assert.equal(s.path, "/codex/responses");
  assert.equal(s.body.tool_choice, "required");
  // The image tool reads an outer reasoning effort as its complexity and refuses it (issue #129).
  assert.equal("reasoning" in s.body, false);
  // No size or quality: the backend ignores both, so the shape travels in the prompt.
  assert.deepEqual(s.body.tools, [{ type: "image_generation", output_format: "png", background: "transparent" }]);
  const content = (s.body.input as { content: Record<string, unknown>[] }[])[0]!.content;
  assert.deepEqual(content, [
    { type: "input_text", text: "a paper boat\n\nCompose it as a square image." },
    { type: "input_image", image_url: "data:image/png;base64,QUJD" },
  ]);
  assert.equal(image.data.toString(), "PNGDATA");
  // The turn's usage comes from `response.completed`, converted like a translated turn's.
  assert.deepEqual(image.usage, { input: 2249, cached: 0, output: 75 });
  assert.deepEqual({ format: image.format, size: image.size, quality: image.quality, revisedPrompt: image.revisedPrompt }, { format: "png", size: "1536x1024", quality: "low", revisedPrompt: "a boat" });
});

test("image generation that comes back as prose alone fails with that prose", async () => {
  mode = "image-refused";
  await assert.rejects(() => adapter.generateImage("gpt-5.6-terra", { prompt: "x" }), /no image returned: I can't make that\./);
});

test("hosted web search refuses a domain exclusion it cannot enforce", async () => {
  const before = seen.length;
  await assert.rejects(
    () => adapter.webSearch("gpt-5.6-terra").search({ query: "x", blockedDomains: ["example.com"] }),
    /does not support blocked_domains/,
  );
  assert.equal(seen.length, before, "nothing sent upstream");
});

test("non-streaming: assembled message", async () => {
  mode = "stream";
  const r = await call({ ...request, stream: false });
  assert.equal(r.status, 200);
  const j = JSON.parse(r.text) as { content: { type: string }[]; stop_reason: string; usage: { input_tokens: number } };
  assert.deepEqual(j.content.map((c) => c.type), ["text", "tool_use"]);
  assert.equal(j.stop_reason, "tool_use");
  assert.equal(j.usage.input_tokens, 50);
});

test("count_tokens is answered locally", async () => {
  const before = seen.length;
  const r = await call(request, "/v1/messages/count_tokens");
  assert.equal(r.status, 200);
  assert.ok(JSON.parse(r.text).input_tokens > 0);
  assert.equal(seen.length, before, "no upstream call");
});

test("HTTP 429 upstream → Anthropic rate_limit_error 429", async () => {
  mode = "error429";
  const r = await call(request);
  assert.equal(r.status, 429);
  assert.equal(JSON.parse(r.text).error.type, "rate_limit_error");
  // quota snapshot comes from x-codex-* headers even on an error response
  const q = adapter.lastRateLimits as { plan_type: string; rate_limits: { primary: Record<string, number>; secondary: unknown } };
  assert.equal(q.plan_type, "prolite");
  assert.equal(q.rate_limits.primary.used_percent, 100);
  assert.equal(q.rate_limits.primary.window_minutes, 10080);
  assert.equal(q.rate_limits.primary.reset_after_seconds, 535755);
  assert.equal(q.rate_limits.secondary, null); // zero-minute window = not a real window
  // The only account is now out until its window resets: the next turn is answered here, without
  // asking the backend again, and says when to come back.
  const before = seen.length;
  const again = await call(request);
  assert.equal(again.status, 429);
  assert.equal(seen.length, before, "a resting account is not sent the turn");
  assert.ok(Number(again.headers["retry-after"]) > 0);
  assert.equal(adapter.accountStatus()[0]?.state, "cooling");
  adapter.clearCooldown("legacy");
});

test("a capacity refusal from the Codex edge → short Retry-After-capped cooldown without recording the 100% quota window", async () => {
  try {
    // Give the account a normal 40% quota snapshot first so we can verify capacity 429 does not overwrite it with 100%.
    usageMode = "ok";
    await adapter.fetchRateLimits();

    mode = "capacity429";
    capacityRetryAfter = undefined;
    const before = seen.length;
    const r = await call(request);
    assert.equal(r.status, 429);
    assert.equal(seen.length, before + 1, "one upstream attempt, no 10-attempt transient retry ladder");
    assert.equal(r.headers["x-should-retry"], undefined);
    assert.equal(r.headers["retry-after"], "10", "defaults to 10s rather than the 535755s plan reset");
    const status = adapter.accountStatus()[0];
    assert.equal(status?.state, "cooling", "steps aside so another account or fallback can take over");
    assert.ok((status?.cooldownSeconds ?? 0) > 0 && (status?.cooldownSeconds ?? 0) <= 10);
    assert.equal(adapter.hasUsable(), false);
    const quota = status?.quota as { rate_limits?: { primary?: { used_percent?: number } } } | null;
    assert.equal(quota?.rate_limits?.primary?.used_percent, 40, "capacity 429's 100% headers are not recorded");

    adapter.clearCooldown("legacy");
    capacityRetryAfter = "205";
    const beforeCapped = seen.length;
    const capped = await call(request);
    assert.equal(capped.status, 429);
    assert.equal(seen.length, beforeCapped + 1, "one upstream attempt even with Retry-After: 205");
    assert.equal(capped.headers["retry-after"], "60", "Retry-After is capped at 60s");
    const cappedStatus = adapter.accountStatus()[0];
    assert.equal(cappedStatus?.state, "cooling");
    assert.ok((cappedStatus?.cooldownSeconds ?? 0) > 0 && (cappedStatus?.cooldownSeconds ?? 0) <= 60);
  } finally {
    capacityRetryAfter = undefined;
    adapter.clearCooldown("legacy");
  }
});

test("a usage lookup that finds room ends a usage-limit cooldown (limit reset or plan topped up)", async () => {
  mode = "error429";
  await call(request);
  assert.equal(adapter.accountStatus()[0]?.state, "cooling");
  mode = "stream";
  usageMode = "ok"; // primary window at 40%
  await adapter.fetchRateLimits();
  assert.equal(adapter.accountStatus()[0]?.state, "ready");
  assert.equal(adapter.hasUsable(), true);
});

test("rateLimitsFromHeaders: missing headers → null", () => {
  assert.equal(rateLimitsFromHeaders(new Headers({ "content-type": "text/event-stream" })), null);
});

test("credits are read from the headers (Python-style booleans) and from /wham/usage", () => {
  const fromHeaders = rateLimitsFromHeaders(new Headers({
    "x-codex-primary-used-percent": "100",
    "x-codex-credits-has-credits": "True",
    "x-codex-credits-unlimited": "False",
    "x-codex-credits-balance": "1250",
  }));
  assert.deepEqual(fromHeaders?.credits, { has_credits: true, unlimited: false, balance: "1250" });
  assert.equal(rateLimitsFromHeaders(new Headers({ "x-codex-primary-used-percent": "100" }))?.credits, undefined);
  const fromUsage = rateLimitsFromUsage({
    rate_limit: { primary_window: { used_percent: 100 } },
    credits: { has_credits: false, unlimited: false, overage_limit_reached: false, balance: "0" },
  });
  assert.deepEqual(fromUsage?.credits, { has_credits: false, unlimited: false, balance: "0", overage_limit_reached: false });
});

// The backend closing without response.completed used to be finished as end_turn with what had
// arrived, which the client took as the model's final answer (gpt-6-astra, 12 empty turns).
test("a stream cut off before response.completed → retryable overloaded_error, not end_turn", async () => {
  mode = "cut-off";
  const streamed = await call(request);
  assert.match(streamed.text, /"type":"overloaded_error"/);
  assert.doesNotMatch(streamed.text, /message_stop/);
  const whole = await call({ ...request, stream: false });
  assert.equal(whole.status, 529);
  assert.equal(JSON.parse(whole.text).error.type, "overloaded_error");
});

for (const fragment of ["done-text", "done-tool"] as const) {
  test(fragment + ": [DONE] cannot complete a partial Responses turn", async () => {
    mode = fragment;
    const before = seen.length;
    const streamed = await call(request);
    const whole = await call({ ...request, stream: false });
    assert.equal(seen.length - before, 2, "the adapter never replays a partial turn");
    assert.deepEqual([streamed.text.includes('"type":"overloaded_error"'), streamed.text.includes("message_stop"), whole.status], [true, false, 529]);
    assert.equal(JSON.parse(whole.text).error.type, "overloaded_error");
  });
}

test("a completed Responses turn followed by [DONE] finishes exactly once", async () => {
  mode = "done-complete";
  const streamed = await call(request);
  assert.equal(streamed.text.match(/event: message_stop/g)?.length, 1);
  assert.match(streamed.text, /"stop_reason":"tool_use"/);
  assert.match(streamed.text, /"cache_read_input_tokens":450/);
  assert.doesNotMatch(streamed.text, /event: error/);
});

test("a client cancelling mid-answer does not log a successful turn", { timeout: 4000 }, async () => {
  mode = "cancel-stream";
  const controller = new AbortController();
  const response = await fetch(`http://127.0.0.1:${frontPort}/v1/messages`, { method: "POST", body: JSON.stringify(request), signal: controller.signal });
  const reader = response.body!.getReader();
  try {
    let text = "";
    while (!text.includes("text_delta")) {
      const part = await reader.read();
      assert.equal(part.done, false);
      text += new TextDecoder().decode(part.value);
    }
  } finally { controller.abort(); }
  const outcome = await handled;
  assert.equal(outcome.status, 0);
  assert.equal(outcome.note, "client closed");
});

test("SSE error event → streamed Anthropic error event", async () => {
  mode = "sse-error";
  const r = await call(request);
  assert.equal(r.status, 200);
  assert.ok(r.text.includes("event: error"));
  assert.ok(r.text.includes("overloaded_error"));
});

test("context overflow is HTTP 400 before streaming starts, so Claude can compact instead of retrying", async () => {
  mode = "context-error";
  for (const stream of [true, false]) {
    const r = await call({ ...request, stream });
    assert.equal(r.status, 400);
    const error = JSON.parse(r.text).error;
    assert.equal(error.type, "invalid_request_error");
    assert.match(error.message, /prompt is too long/i);
    assert.match(error.message, /context window/i);
  }
});

test("fetchRateLimits: active lookup maps /wham/usage to the header shape and updates the snapshot", async () => {
  mode = "stream";
  usageMode = "ok";
  usageHits = 0;
  const before = adapter.lastRateLimits;
  const out = await adapter.fetchRateLimits();
  assert.equal(usageHits, 1);
  assert.equal(usageAuth[0], "Bearer tok_test");
  // Same shape as rateLimitsFromHeaders, so /api/status and the GUI read one thing either way.
  assert.equal(out?.type, "codex.rate_limits");
  assert.equal(out?.plan_type, "prolite");
  const rl = out?.rate_limits as { primary: Record<string, number>; secondary: unknown };
  assert.equal(rl.primary.used_percent, 40);
  assert.equal(rl.primary.window_minutes, 10080); // 604800s reported as seconds, surfaced as minutes
  assert.equal(rl.primary.reset_after_seconds, 559014);
  assert.equal(rl.primary.reset_at, 1790432598);
  assert.equal(rl.secondary, null);
  assert.equal(typeof out?.at, "number");
  assert.notEqual(out, before);
  assert.equal(adapter.lastRateLimits, out, "snapshot updated in place");
});

test("fetchRateLimits: 401 → null, snapshot unchanged, and the cached credential is dropped", async () => {
  usageMode = "ok";
  const good = await adapter.fetchRateLimits();
  assert.ok(good);
  usageMode = "unauthorized";
  usageHits = 0;
  const out = await adapter.fetchRateLimits();
  assert.equal(out, null);
  assert.equal(usageHits, 1);
  assert.equal(adapter.lastRateLimits, good, "a failed lookup never clears the last good snapshot");
});

test("fetchRateLimits: a body with no primary window → null", async () => {
  usageMode = "no-window";
  assert.equal(await adapter.fetchRateLimits(), null);
});

test("fetchRateLimits: concurrent callers share one in-flight request", async () => {
  usageMode = "ok";
  usageHits = 0;
  usageDelayMs = 40;
  const [a, b, c] = await Promise.all([adapter.fetchRateLimits(), adapter.fetchRateLimits(), adapter.fetchRateLimits()]);
  usageDelayMs = 0;
  assert.equal(usageHits, 1, "three concurrent lookups → one upstream call");
  assert.equal(a, b);
  assert.equal(b, c);
});

test("rateLimitsFromUsage: secondary counts only with a real window", () => {
  const withSecondary = rateLimitsFromUsage({
    plan_type: "pro",
    rate_limit: {
      primary_window: { used_percent: 5, limit_window_seconds: 18000 },
      secondary_window: { used_percent: 1, limit_window_seconds: 0 },
    },
  }) as { rate_limits: { secondary: unknown } };
  assert.equal(withSecondary.rate_limits.secondary, null, "zero-length secondary is not a window");
  assert.equal(rateLimitsFromUsage({ rate_limit: { primary_window: null } }), null);
});

// 2026-09-20: five byte-identical-prefix turns 3–6s apart all came back `cached_tokens: 0` once the
// backend started keying cache affinity on `x-codex-turn-state`. The Codex CLI echoes the token
// from the previous answer; so does the adapter now, per conversation.
test("x-codex-turn-state from the last answer is sent back on the conversation's next turn", async () => {
  mode = "stream";
  // Real conversations carry metadata; without it a one-message request shares the side-request
  // class key (see conversationKey) and would inherit whatever token that class saw last.
  const convA: AnthropicRequest = { ...request, metadata: { user_id: "u-turn-state" }, messages: [{ role: "user", content: "turn-state conversation A" }] };
  const convB: AnthropicRequest = { ...request, metadata: { user_id: "u-turn-state" }, messages: [{ role: "user", content: "turn-state conversation B" }] };
  await call(convA);
  const first = seen.at(-1)!;
  assert.equal(first.headers["x-codex-turn-state"], undefined, "nothing to echo on a conversation's first turn");
  const issued = `ts-${turnStates}`;
  await call({ ...convA, messages: [...convA.messages, { role: "assistant", content: "ok" }, { role: "user", content: "go on" }] });
  assert.equal(seen.at(-1)!.headers["x-codex-turn-state"], issued, "the token the backend issued last time comes back");
  await call(convB);
  assert.equal(seen.at(-1)!.headers["x-codex-turn-state"], undefined, "another conversation does not borrow it");
  const issuedA2 = `ts-${turnStates - 1}`;
  await call({ ...convA, messages: [...convA.messages, { role: "assistant", content: "ok" }, { role: "user", content: "and more" }] });
  assert.equal(seen.at(-1)!.headers["x-codex-turn-state"], issuedA2, "each answer replaces the token for its conversation");
});

test("a stream whose first item is slow still opens once the hold runs out, and then answers in full", async () => {
  mode = "slow-first-item";
  const saved = streamHold.ms;
  streamHold.ms = 100;
  try {
    const started = Date.now();
    const { headersAt, status, text } = await new Promise<{ headersAt: number; status: number; text: string }>((resolve, reject) => {
      const data = JSON.stringify({ ...request, stream: true });
      const req = http.request({ host: "127.0.0.1", port: frontPort, method: "POST", path: "/v1/messages", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) } }, (res) => {
        const headersAt = Date.now() - started;
        let text = "";
        res.on("data", (c: Buffer) => (text += c.toString()));
        res.on("end", () => resolve({ headersAt, status: res.statusCode ?? 0, text }));
      });
      req.on("error", reject);
      req.end(data);
    });
    assert.equal(status, 200);
    assert.ok(headersAt < 380, `headers came at ${headersAt}ms, before the first item`);
    assert.equal((text.match(/event: message_start/g) ?? []).length, 1, "message_start is sent once");
    assert.match(text, /event: message_stop/);
  } finally {
    streamHold.ms = saved;
  }
});

// ---- reasoning replay through the Codex adapter (reasoning.ts) ----------------------------------

// The backend's sealed reasoning is handed to the client in a carrier block, and that block comes
// back on the next turn in the position the CLI replays it — beside the call it describes, which is
// the position the wire expects it in (native behaviour). One round trip proves the loop closes.
test("a sealed reasoning item is carried to the client and replayed on the next turn", async () => {
  mode = "sealed";
  const first = await call({ ...request, stream: false });
  assert.equal(first.status, 200);
  assert.deepEqual(seen.at(-1)?.body.include, ["reasoning.encrypted_content"], "asked for from the first turn, or nothing is ever sealed");
  const message = JSON.parse(first.text) as { content: { type: string; thinking?: string; signature?: string }[] };
  const carried = message.content.find((b) => b.type === "thinking")!;
  assert.equal(carried.thinking, "thinking…");
  assert.deepEqual(decodeEnvelope(carried.signature), {
    w: "responses",
    p: "chatgpt",
    m: "gpt-5.6-terra",
    r: { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "gAAAAsealed" },
  });

  const second = await call({
    ...request,
    stream: false,
    messages: [
      { role: "user", content: "read a" },
      { role: "assistant", content: [carried, { type: "tool_use", id: "call_1", name: "Read", input: { file_path: "a.ts" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "x" }] },
    ],
  });
  assert.equal(second.status, 200);
  const replayed = seen.at(-1)!.body as { include?: unknown; input: unknown[] };
  assert.deepEqual(replayed.include, ["reasoning.encrypted_content"]);
  assert.deepEqual(replayed.input[1], { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "gAAAAsealed" });
  assert.deepEqual(replayed.input[2], { type: "function_call", call_id: "call_1", name: "Read", arguments: '{"file_path":"a.ts"}' });
});

// A sealed blob is only valid where it was minted: when the backend refuses the one carried back —
// the conversation moved accounts, or the model is not the model any more — the turn is asked again
// without it rather than answered with an error the user cannot act on (reasoning.ts).
test("a refusal naming the replayed reasoning is retried once without it", async () => {
  mode = "refuse-reasoning";
  const carried = { type: "thinking", thinking: "", signature: encodeEnvelope({ w: "responses", p: "chatgpt", m: "gpt-5.6-terra", r: { type: "reasoning", encrypted_content: "gAAAAsealed" } }) };
  const response = await call({
    ...request,
    stream: false,
    messages: [
      { role: "user", content: "read a" },
      { role: "assistant", content: [carried, { type: "tool_use", id: "call_1", name: "Read", input: { file_path: "a.ts" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "x" }] },
    ],
  });
  assert.equal(response.status, 200, "the retry answered, the refusal did not reach the user");
  const attempts = seen.slice(-2).map((s) => JSON.stringify(s.body).includes("encrypted_content"));
  assert.deepEqual(attempts, [true, false], "the second ask carried no reasoning");
});

// A pinned worker names a stored account on its route; the adapter must use it before its usual
// order, fall back when it cannot, and keep honouring it first on an in-turn retry.
test("a pinned ChatGPT worker runs on its stored account, falling back in the ordinary order", async (t) => {
  const pinnedHome = fs.mkdtempSync(path.join(os.tmpdir(), "cr-gpt-pinned-"));
  t.after(() => fs.rmSync(pinnedHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const grant = (token: string, accountId: string) => ({ accessToken: token, refreshToken: `rt-${token}`, accountId, expiresAt: Date.now() + 3_600_000 });
  const a = saveChatGptAccount(pinnedHome, grant("tok-a", "acct-a"));
  const b = saveChatGptAccount(pinnedHome, grant("tok-b", "acct-b"));

  const auths: string[] = [];
  let refuseB = false;
  const pinnedBackend = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const authorization = String(req.headers.authorization ?? "");
      auths.push(authorization);
      if (refuseB && authorization === "Bearer tok-b") {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "300" }).end("{}");
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sse(happy));
    });
  });
  await listen(pinnedBackend);
  const port = (pinnedBackend.address() as { port: number }).port;
  const pinnedLog = new Logger(path.join(pinnedHome, "router.log"), 1_000_000, 1, false);
  const pinnedAdapter = new ChatGptAdapter("chatgpt", { type: "chatgpt", auth: "own", url: `http://127.0.0.1:${port}` }, pinnedHome, pinnedLog);
  const ask = (pin: string) => pinnedAdapter.sendToAnAccount({
    conversation: "pinned-chatgpt",
    accountPin: pin,
    path: "/codex/responses",
    body: "{}",
    signal: new AbortController().signal,
    headers: () => ({}),
  });
  const pinB = b.id.slice(0, 8);
  try {
    const sent = await ask(pinB);
    assert.ok(sent.kind === "ok", "the turn answered");
    assert.equal(sent.credential.ownerId, b.id, "the pin wins over the configured order");
    assert.equal(auths.at(-1), "Bearer tok-b");
    await sent.upstream.body?.cancel().catch(() => {});
    assert.match(await readLogged(path.join(pinnedHome, "router.log")), new RegExp(`account-pin ${pinB}`), "the log names the pinned account");

    updateChatGptAccount(pinnedHome, b.id, { paused: true });
    const fallback = await ask(pinB);
    assert.ok(fallback.kind === "ok");
    assert.equal(fallback.credential.ownerId, a.id, "a paused pin falls back to the pool order");
    await fallback.upstream.body?.cancel().catch(() => {});
    assert.match(await readLogged(path.join(pinnedHome, "router.log")), new RegExp(`account-pin fallback ${pinB} → ${a.id.slice(0, 8)}`));

    // The pin first, then the ordinary order when it refuses: the retry is not the pin's fallback.
    updateChatGptAccount(pinnedHome, b.id, { paused: false });
    refuseB = true;
    auths.length = 0;
    const retried = await ask(pinB);
    assert.ok(retried.kind === "ok");
    assert.equal(retried.credential.ownerId, a.id);
    assert.deepEqual(auths, ["Bearer tok-b", "Bearer tok-a"], "the pin answered first; the retry used the pool");
    await retried.upstream.body?.cancel().catch(() => {});
  } finally {
    pinnedBackend.close();
  }
});

test("cleanup", () => {
  backend.close();
  front.close();
});
