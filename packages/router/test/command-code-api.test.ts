import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { Logger } from "../src/log.ts";
import { cliVersion, commandCodeEffort, handleCommandCodeApi, toGenerateParams } from "../src/providers/command-code/api.ts";
import { STOP_USAGE_GRACE } from "../src/providers/openai/index.ts";
import { redactorFor } from "../src/providers/command-code/shared.ts";
import type { AnthropicRequest } from "../src/providers/chatgpt/translate.ts";
import { catalogFile } from "../src/providers/command-code/catalog.ts";

const model = "z-ai/glm-5.3-flash";
const toolName = "mcp__oracle__get.code";
const tool = { name: toolName, description: "Read the code", input_schema: { type: "object", properties: { label: { type: "string" } } } };
const KEY = "user_test_key_0123456789";

type Seen = { headers: http.IncomingHttpHeaders; body: { params: { model: string; messages: unknown[]; tools: { name: string }[]; system: unknown[]; tool_choice?: unknown }; config: unknown } };

/** A fake Command Code API that answers each request with the next scripted reply. */
async function fixture(t: TestContext, replies: ((seen: Seen) => { status?: number; lines?: unknown[]; raw?: string; hang?: boolean })[], opts: { key?: boolean; zdr?: boolean; zdrEnv?: string; catalog?: unknown[] } = {}) {
  const saved = process.env.COMMAND_CODE_API_KEY;
  delete process.env.COMMAND_CODE_API_KEY;
  t.after(() => { if (saved !== undefined) process.env.COMMAND_CODE_API_KEY = saved; });
  const savedZdr = process.env.CMD_ZDR;
  if (opts.zdrEnv === undefined) delete process.env.CMD_ZDR;
  else process.env.CMD_ZDR = opts.zdrEnv;
  t.after(() => {
    if (savedZdr === undefined) delete process.env.CMD_ZDR;
    else process.env.CMD_ZDR = savedZdr;
  });
  const home = await mkdtemp(join(tmpdir(), "clauderipple-command-code-api-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  if (opts.key !== false) await writeFile(join(home, "auth.json"), JSON.stringify({ apiKey: KEY, userId: "u" }));
  if (opts.zdr !== undefined) await writeFile(join(home, "zero-data-retention.json"), JSON.stringify({ enabled: opts.zdr }));
  if (opts.catalog) {
    await mkdir(dirname(catalogFile(home)), { recursive: true });
    await writeFile(catalogFile(home), JSON.stringify({ body: { data: opts.catalog } }));
  }
  const seen: Seen[] = [];
  const upstream = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => {
      assert.equal(req.url, "/alpha/generate");
      const entry = { headers: req.headers, body: JSON.parse(body) as Seen["body"] };
      seen.push(entry);
      const reply = replies[seen.length - 1]!(entry);
      const status = reply.status ?? 200;
      res.writeHead(status, { "content-type": status === 200 ? "application/x-ndjson" : "application/json" });
      const payload = reply.raw ?? (reply.lines ?? []).map((line) => JSON.stringify(line) + "\n").join("");
      // A reply that hangs sends what it has and then goes silent, the stream left open.
      if (reply.hang) res.write(payload);
      else res.end(payload);
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });
  const up = upstream.address();
  assert(up && typeof up !== "string");
  const cfg = { type: "command-code" as const, url: `http://127.0.0.1:${up.port}` };

  const outcomes: Awaited<ReturnType<typeof handleCommandCodeApi>>[] = [];
  const front = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => {
      void handleCommandCodeApi(res, req.url!, JSON.parse(body) as AnthropicRequest, model, "command-code", cfg, new Logger(null, 1e6, 1, false), "turn", { home })
        .then((outcome) => outcomes.push(outcome));
    });
  });
  await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
  t.after(() => { front.close(); front.closeAllConnections(); });
  const address = front.address();
  assert(address && typeof address !== "string");
  const send = (req: Partial<AnthropicRequest> = {}, url = "/v1/messages") => fetch(`http://127.0.0.1:${address.port}${url}`, {
    method: "POST",
    body: JSON.stringify({ model, metadata: { user_id: "user_abc_session_1" }, messages: [{ role: "user", content: "Call the oracle" }], tools: [tool], ...req }),
  });
  return { send, seen, outcomes };
}

const finish = (reason: string, raw: string, usage = { inputTokens: 100, outputTokens: 5, inputTokenDetails: { cacheReadTokens: 90 } }) =>
  ({ type: "finish", finishReason: reason, rawFinishReason: raw, totalUsage: usage });

test("Command Code API: tool call streams back under Claude Code's tool name and the result replays", async (t) => {
  const { send, seen } = await fixture(t, [
    (s) => {
      const name = s.body.params.tools[0]!.name;
      return { lines: [
        { type: "start" }, { type: "reasoning-delta", text: "thinking" },
        { type: "tool-input-start", id: "call_1", toolName: name },
        { type: "tool-call", toolCallId: "call_1", toolName: name, input: { label: "blue" } },
        finish("tool-calls", "tool_calls"),
      ] };
    },
    () => ({ lines: [{ type: "text-delta", text: "code_from_claude" }, finish("stop", "stop")] }),
  ], { zdr: true });
  const first = await send({ stream: true, system: "You are Claude Code." });
  assert.equal(first.status, 200);
  const frames = await first.text();
  assert.match(frames, /"name":"mcp__oracle__get\.code"/);
  assert.match(frames, /"id":"call_1"/);
  assert.match(frames, /"stop_reason":"tool_use"/);
  assert.match(frames, /"cache_read_input_tokens":90/);

  const [request] = seen;
  assert.equal(request!.headers.authorization, `Bearer ${KEY}`);
  assert.equal(request!.headers["x-cmd-zdr"], "1");
  assert.match(String(request!.headers["x-session-id"]), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.ok(request!.headers["x-command-code-version"]);
  assert.match(request!.body.params.tools[0]!.name, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(request!.body.params.system, [{ type: "text", text: (request!.body.params.system[0] as { text: string }).text, cache_control: { type: "ephemeral" } }]);
  assert.match((request!.body.params.system[0] as { text: string }).text, /You are Claude Code\./);

  const second = await send({ messages: [
    { role: "user", content: "Call the oracle" },
    { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: toolName, input: { label: "blue" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "code_from_claude" }, { type: "text", text: "<system-reminder>x</system-reminder>" }] },
  ] });
  assert.equal(second.status, 200);
  assert.deepEqual((await second.json() as { content: unknown }).content, [{ type: "text", text: "code_from_claude" }]);
  // Same conversation, same session: Command Code keeps it on one upstream and its cache.
  assert.equal(seen[1]!.headers["x-session-id"], request!.headers["x-session-id"]);
  const wireName = request!.body.params.tools[0]!.name;
  assert.deepEqual(seen[1]!.body.params.messages, [
    { role: "user", content: [{ type: "text", text: "Call the oracle" }] },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "call_1", toolName: wireName, input: { label: "blue" } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "call_1", toolName: wireName, output: { type: "text", value: "code_from_claude" } }] },
    { role: "user", content: [{ type: "text", text: "<system-reminder>x</system-reminder>" }] },
  ]);
});

test("Command Code API: CMD_ZDR=1 sends the ZDR header without a config file", async (t) => {
  const { send, seen } = await fixture(t, [() => ({ lines: [finish("stop", "stop")] })], { zdrEnv: "1" });
  const response = await send();
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(seen[0]!.headers["x-cmd-zdr"], "1");
});

test("Command Code API: CMD_ZDR=1 enforces ZDR even when disabled in the file", async (t) => {
  const { send, seen } = await fixture(t, [() => ({ lines: [finish("stop", "stop")] })], { zdr: false, zdrEnv: "1" });
  const response = await send();
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(seen[0]!.headers["x-cmd-zdr"], "1");
});

test("Command Code API: CMD_ZDR=0 does not enable ZDR or disable the file opt-in", async (t) => {
  for (const zdr of [false, true]) {
    await t.test(`file opt-in ${zdr}`, async (t) => {
      const { send, seen } = await fixture(t, [() => ({ lines: [finish("stop", "stop")] })], { zdr, zdrEnv: "0" });
      const response = await send();
      assert.equal(response.status, 200);
      await response.text();
      assert.equal(seen[0]!.headers["x-cmd-zdr"], zdr ? "1" : undefined);
    });
  }
});

test("Command Code API: a stream without a finish event is an error, not a final answer", async (t) => {
  const { send, outcomes } = await fixture(t, [() => ({ lines: [{ type: "text-delta", text: "half an ans" }] })]);
  const response = await send({ stream: true });
  const frames = await response.text();
  assert.match(frames, /event: error/);
  assert.match(frames, /overloaded_error/);
  assert.doesNotMatch(frames, /message_stop/);
  assert.equal(outcomes[0]!.status, 529);
});

test("Command Code API: a mid-stream error event ends the turn with that error", async (t) => {
  const { send } = await fixture(t, [() => ({ lines: [{ type: "text-delta", text: "a" }, { type: "error", error: { message: "insufficient credits", statusCode: 402 } }] })]);
  const response = await send({});
  assert.equal(response.status, 502);
  assert.match(await response.text(), /insufficient credits/);
});

test("Command Code API: upstream refusals map to Anthropic errors without echoing the key", async (t) => {
  const { send, outcomes } = await fixture(t, [
    () => ({ status: 401, raw: JSON.stringify({ success: false, error: { code: "UNAUTHORIZED", status: 401, message: `Invalid token ${KEY}` } }) }),
    () => ({ status: 429, raw: JSON.stringify({ success: false, error: { code: "RATE_LIMITED", status: 429, message: "slow down" } }) }),
  ]);
  const auth = await send({});
  assert.equal(auth.status, 401);
  const authText = await auth.text();
  assert.match(authText, /authentication_error/);
  assert.match(authText, /commandcode login/);
  assert.doesNotMatch(authText, new RegExp(KEY));
  const limited = await send({});
  assert.equal(limited.status, 429);
  assert.equal(outcomes[1]!.upstreamStatus, 429);
});

test("Command Code API: no saved key answers 401 without calling upstream", async (t) => {
  const { send, seen, outcomes } = await fixture(t, [], { key: false });
  const response = await send({});
  assert.equal(response.status, 401);
  assert.match(await response.text(), /commandcode login/);
  assert.equal(seen.length, 0);
  assert.equal(outcomes[0]!.upstreamCalled, false);
});

test("Command Code API: count_tokens is answered locally", async (t) => {
  const { send, seen } = await fixture(t, []);
  const response = await send({}, "/v1/messages/count_tokens");
  assert.equal(response.status, 200);
  assert.ok((await response.json() as { input_tokens: number }).input_tokens > 0);
  assert.equal(seen.length, 0);
});

test("Command Code API: params carry tool_choice, images, error results, and only this model's reasoning", () => {
  const env = { p: "command-code", m: model };
  const { params } = toGenerateParams({
    model,
    tools: [tool, { type: "web_search_20250305", name: "web_search" }],
    tool_choice: { type: "tool", name: toolName, disable_parallel_tool_use: true },
    messages: [
      { role: "user", content: [{ type: "text", text: "look" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "foreign", signature: "not-ours" }, { type: "tool_use", id: "c1", name: toolName, input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", is_error: true, content: [{ type: "text", text: "boom" }] }] },
    ],
  }, env, "turn");
  assert.equal(params.tools.length, 1);
  const wire = params.tools[0]!.name;
  assert.deepEqual(params.tool_choice, { type: "tool", name: wire, disable_parallel_tool_use: true });
  assert.deepEqual(params.messages, [
    { role: "user", content: [{ type: "text", text: "look" }, { type: "image", image: "data:image/png;base64,AAAA", mimeType: "image/png" }] },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: wire, input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: wire, output: { type: "error-text", value: "boom" } }] },
  ]);
  assert.equal(toGenerateParams({ model, tools: [tool], tool_choice: { type: "none" }, messages: [{ role: "user", content: "hi" }] }, env, "turn").params.tools.length, 0);
});

test("Command Code API: effort is clamped to the model's saved ladder, and omitted without one", () => {
  const cfg = { type: "command-code" as const, models: [
    { id: "deepseek/deepseek-v4-flash", effortLevels: ["off", "high", "max"] },
    { id: "moonshotai/kimi-k2.6", effortLevels: [] },
    { id: "z-ai/glm-5.3-flash", effortLevels: ["low", "high", "max"] },
  ] };
  assert.equal(commandCodeEffort("low", cfg, "deepseek/deepseek-v4-flash"), "high");
  assert.equal(commandCodeEffort("xhigh", cfg, "deepseek/deepseek-v4-flash"), "max");
  assert.equal(commandCodeEffort("medium", cfg, "z-ai/glm-5.3-flash"), "high");
  assert.equal(commandCodeEffort("low", cfg, "z-ai/glm-5.3-flash"), "low");
  assert.equal(commandCodeEffort("high", cfg, "moonshotai/kimi-k2.6"), undefined);
  assert.equal(commandCodeEffort("high", cfg, "unsaved/model"), undefined);
  assert.equal(commandCodeEffort(undefined, cfg, "z-ai/glm-5.3-flash"), undefined);

  const env = { p: "command-code", m: "z-ai/glm-5.3-flash" };
  const req = { model: env.m, messages: [{ role: "user", content: "hi" }] };
  assert.equal(toGenerateParams(req, env, "turn", "high").params.reasoning_effort, "high");
  assert.equal("reasoning_effort" in toGenerateParams(req, env, "turn").params, false);
});

test("Command Code API: the model goes out with the catalog's own spelling", async (t) => {
  const { send, seen } = await fixture(t, [() => ({ lines: [{ type: "text-delta", text: "ok" }, finish("stop", "stop")] })], {
    catalog: [{ id: "Z-AI/GLM-5.3-Flash", reasoningEfforts: ["low", "high", "max"] }],
  });
  const response = await send({});
  assert.equal(response.status, 200);
  assert.equal(seen[0]!.body.params.model, "Z-AI/GLM-5.3-Flash");
  // Claude Code still sees the id it asked for.
  assert.equal((await response.json() as { model: string }).model, model);
});

test("Command Code API: normalized finishReason wins over rawFinishReason and non-completion finishes fail", async (t) => {
  const { send } = await fixture(t, [
    () => ({ lines: [{ type: "text-delta", text: "cap" }, finish("length", "STOP")] }),
    () => ({ lines: [{ type: "text-delta", text: "err" }, finish("error", "STOP")] }),
    () => ({ lines: [{ type: "text-delta", text: "oth" }, finish("other", "STOP")] }),
  ]);
  const maxed = await send({});
  assert.equal(maxed.status, 200);
  assert.equal((await maxed.json() as { stop_reason: string }).stop_reason, "max_tokens");

  const errTurn = await send({ stream: true });
  const errSse = await errTurn.text();
  assert.match(errSse, /event: error/);
  assert.match(errSse, /overloaded_error/);
  assert.doesNotMatch(errSse, /message_stop/);

  const otherTurn = await send({ stream: true });
  const otherSse = await otherTurn.text();
  assert.match(otherSse, /event: error/);
  assert.doesNotMatch(otherSse, /message_stop/);
});

test("Command Code API: post-finish socket truncation keeps completed turn without emitting error", async (t) => {
  const saved = process.env.COMMAND_CODE_API_KEY;
  delete process.env.COMMAND_CODE_API_KEY;
  t.after(() => { if (saved !== undefined) process.env.COMMAND_CODE_API_KEY = saved; });
  const home = await mkdtemp(join(tmpdir(), "clauderipple-command-code-reset-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(join(home, "auth.json"), JSON.stringify({ apiKey: KEY }));

  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/x-ndjson", "transfer-encoding": "chunked" });
    res.write(`${JSON.stringify({ type: "text-delta", text: "done answer" })}\n`);
    res.write(`${JSON.stringify(finish("stop", "stop"))}\n`);
    // Prematurely tear down the underlying socket without closing chunked terminator cleanly.
    setTimeout(() => { res.socket?.destroy(); }, 20);
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });
  const up = upstream.address();
  assert(up && typeof up !== "string");

  const outcomes: Awaited<ReturnType<typeof handleCommandCodeApi>>[] = [];
  const front = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => { body += c; });
    req.on("end", () => {
      void handleCommandCodeApi(res, req.url!, JSON.parse(body) as AnthropicRequest, model, "command-code", { type: "command-code", url: `http://127.0.0.1:${up.port}` }, new Logger(null, 1e6, 1, false), "turn", { home })
        .then((o) => outcomes.push(o));
    });
  });
  await new Promise<void>((r) => front.listen(0, "127.0.0.1", r));
  t.after(() => { front.close(); front.closeAllConnections(); });
  const addr = front.address();
  assert(addr && typeof addr !== "string");

  const response = await fetch(`http://127.0.0.1:${addr.port}/v1/messages`, {
    method: "POST",
    body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "hi" }] }),
  });
  const sse = await response.text();
  assert.match(sse, /done answer/);
  assert.match(sse, /event: message_stop/);
  assert.doesNotMatch(sse, /event: error/);
  assert.equal(outcomes[0]!.status, 200);
});

test("Command Code API: enforces stop_sequences locally, split across chunks, without sending stop upstream", async (t) => {
  const seenParams: { stop?: string[] }[] = [];
  // An upstream that honours `stop` strips the delimiter and finishes as a plain "stop"; the adapter
  // could then only answer end_turn. Sent nothing, it streams the delimiter and the filter finds it.
  const honouringStop = (params: { stop?: string[] }, text: string) => params.stop
    ? [{ type: "text-delta", text: text.slice(0, text.indexOf(params.stop[0]!)) }, finish("stop", "stop")]
    : [{ type: "text-delta", text }, finish("stop", "stop")];
  const { send, outcomes } = await fixture(t, [
    (s) => {
      seenParams.push(s.body.params as { stop?: string[] });
      return { lines: [
        { type: "text-delta", text: "<block>safe</blo" },
        { type: "text-delta", text: "ck>trailing text" },
        finish("stop", "stop"),
      ] };
    },
    (s) => {
      seenParams.push(s.body.params as { stop?: string[] });
      return { lines: honouringStop(s.body.params as { stop?: string[] }, "yes</block>nope") };
    },
  ]);

  const first = await send({ stream: true, stop_sequences: ["</block>"] });
  const sse = await first.text();
  assert.equal(seenParams[0]!.stop, undefined);
  assert.match(sse, /"stop_reason":"stop_sequence"/);
  assert.match(sse, /"stop_sequence":"<\/block>"/);
  const streamedText = sse.split("\n\n").flatMap((frame) => {
    const line = frame.split("\n").find((l) => l.startsWith("data:"));
    if (!line) return [];
    const parsed = JSON.parse(line.slice(5).trim()) as { type?: string; delta?: { type?: string; text?: string } };
    return parsed.type === "content_block_delta" && parsed.delta?.type === "text_delta" ? [parsed.delta.text ?? ""] : [];
  }).join("");
  assert.equal(streamedText, "<block>safe");
  assert.doesNotMatch(streamedText, /trailing text/);
  assert.equal(outcomes[0]!.status, 200);
  // The stream is read on past the stop to its finish record, so the turn's usage is recorded and sent.
  assert.deepEqual(outcomes[0]!.usage, { input: 10, output: 5, cached: 90 });
  assert.match(sse, /"usage":\{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":90/);

  const second = await send({ stop_sequences: ["</block>"] });
  assert.equal(second.status, 200);
  assert.equal(seenParams[1]!.stop, undefined);
  const body = await second.json() as { content: { text: string }[]; stop_reason: string; stop_sequence: string; usage: { output_tokens: number } };
  assert.equal(body.content[0]!.text, "yes");
  assert.equal(body.stop_reason, "stop_sequence");
  assert.equal(body.stop_sequence, "</block>");
  assert.equal(body.usage.output_tokens, 5);
  assert.deepEqual(outcomes[1]!.usage, { input: 10, output: 5, cached: 90 });
});

test("Command Code API: a stop match does not wait past the usage grace for a silent upstream", async (t) => {
  const saved = STOP_USAGE_GRACE.ms;
  STOP_USAGE_GRACE.ms = 150;
  t.after(() => { STOP_USAGE_GRACE.ms = saved; });
  const { send, outcomes } = await fixture(t, [
    () => ({ hang: true, lines: [{ type: "text-delta", text: "keep</block>tail" }] }),
    () => ({ hang: true, lines: [{ type: "text-delta", text: "yes</block>nope" }] }),
  ]);
  const started = Date.now();
  const sse = await (await send({ stream: true, stop_sequences: ["</block>"] })).text();
  assert(Date.now() - started < 3000, "the client was kept waiting on the silent upstream");
  assert.match(sse, /"stop_reason":"stop_sequence"/);
  assert.match(sse, /event: message_stop/);
  assert.doesNotMatch(sse, /event: error/);
  assert.equal(outcomes[0]!.status, 200);
  assert.equal(outcomes[0]!.stopReason, "stop_sequence");

  const body = await (await send({ stop_sequences: ["</block>"] })).json() as { content: { text: string }[]; stop_reason: string };
  assert.equal(body.content[0]!.text, "yes");
  assert.equal(body.stop_reason, "stop_sequence");
  assert.equal(outcomes[1]!.status, 200);
});

test("Command Code API: cacheWriteTokens flows into cache_creation_input_tokens and usage", async (t) => {
  const { send, outcomes } = await fixture(t, [
    () => ({ lines: [
      { type: "text-delta", text: "ok" },
      { type: "cache-write-tokens", cacheWriteTokens: 40 },
      { type: "finish", finishReason: "stop", rawFinishReason: "stop", totalUsage: { inputTokens: 100, outputTokens: 5, inputTokenDetails: { cacheReadTokens: 30, cacheWriteTokens: 40 } } },
    ] }),
  ]);
  const res = await send({});
  assert.equal(res.status, 200);
  const msg = await res.json() as { usage: { input_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number; output_tokens: number } };
  assert.deepEqual(msg.usage, { input_tokens: 30, output_tokens: 5, cache_read_input_tokens: 30, cache_creation_input_tokens: 40 });
  assert.equal(outcomes[0]!.usage?.cacheWrite, 40);
});

test("Command Code API: malformed key fails before fetch and redacts multiline secrets", async (t) => {
  const { send, seen, outcomes } = await fixture(t, []);
  const badKey = "user_secret_top\nbottom_token";
  process.env.COMMAND_CODE_API_KEY = badKey;
  const response = await send({});
  assert.equal(response.status, 401);
  const body = await response.text();
  assert.match(body, /HTTP header/);
  assert.doesNotMatch(body, /user_secret_top/);
  assert.doesNotMatch(body, /bottom_token/);
  assert.equal(seen.length, 0);
  assert.equal(outcomes[0]!.upstreamCalled, false);

  const redact = redactorFor([badKey]);
  assert.doesNotMatch(redact(`Invalid header "Bearer user_secret_top\nbottom_token"`), /user_secret_top/);
  assert.doesNotMatch(redact(`Collapsed "Bearer user_secret_top bottom_token"`), /bottom_token/);
});

test("Command Code API: cliVersion resolves package.json from Windows .cmd npm layout", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clauderipple-win-ver-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules", "command-code"), { recursive: true });
  await writeFile(join(root, "commandcode.cmd"), "@echo off\r\n");
  await writeFile(join(root, "node_modules", "command-code", "package.json"), JSON.stringify({ name: "command-code", version: "2.3.4" }));
  assert.equal(await cliVersion(join(root, "commandcode.cmd")), "2.3.4");
});
