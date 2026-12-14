import { test } from "node:test";
import { readLogged } from "./logged.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { OpenAiIngress } from "../src/ingress/server.ts";
import { Logger } from "../src/log.ts";
import { ClaudeAccountAuthPool } from "../src/providers/anthropic-account-pool.ts";
import { saveClaudeOAuthAccount } from "../src/providers/anthropic-accounts.ts";
import { ClaudeCodeAuthStore, ClaudeCodeCredentialStore } from "../src/providers/anthropic.ts";
import { ObservedClaudeCodeAuth } from "../src/providers/anthropic-observed.ts";
import { RequestLog } from "../src/requestlog.ts";
import type { Config } from "../src/config.ts";

const noClaudeCodeCredentialReaders = { keychain: () => null, credentialsFile: () => null };
const seen: { headers: http.IncomingHttpHeaders; body: Record<string, unknown> }[] = [];
let upstreamStopReason = "end_turn";
let upstreamTool: "function" | "custom" | null = null;
let upstreamInterrupted = false;
let onTerminalUpstreamClose: (() => void) | undefined;
const upstream = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => {
    seen.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> });
    const body = seen.at(-1)!.body;
    // A tool block instead of the text one: its arguments are whole, or (when the turn is cut) end mid-string.
    const toolBlock = upstreamTool === null ? null : upstreamTool === "custom" ? { name: "apply_patch", whole: { input: "patch" }, partial: '{"input":"*** Begin' } : { name: "Read", whole: { path: "a.ts" }, partial: '{"path":' };
    const cut = upstreamStopReason === "max_tokens" || upstreamStopReason === "model_context_window_exceeded";
    if (body.stream === true || upstreamInterrupted) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const blockEvents = toolBlock
        ? [
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: toolBlock.name, input: {} } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: cut ? toolBlock.partial : JSON.stringify(toolBlock.whole) } })}\n\n`,
        ]
        : [
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
        ];
      const payload = [
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":12,"cache_read_input_tokens":8,"output_tokens":0}}}\n\n',
        ...blockEvents,
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: upstreamStopReason }, usage: { input_tokens: 12, cache_read_input_tokens: 8, output_tokens: 2 } })}\n\n`,
        ...(upstreamInterrupted ? [] : ['event: message_stop\ndata: {"type":"message_stop"}\n\n']),
      ].join("");
      if (onTerminalUpstreamClose) {
        const closed = onTerminalUpstreamClose;
        res.once("close", closed);
        res.write(payload);
      } else res.end(payload);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", content: [toolBlock ? { type: "tool_use", id: "toolu_1", name: toolBlock.name, input: toolBlock.whole } : { type: "text", text: "ok" }], stop_reason: upstreamStopReason, usage: { input_tokens: 12, cache_read_input_tokens: 8, output_tokens: 2 } }));
  });
});

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as { port: number }).port;
}

const upstreamPort = await listen(upstream);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "cr-ingress-"));
const config: Config = {
  listen: { host: "127.0.0.1", port: 30000, openaiPort: 0 },
  upstream: "api.anthropic.com",
  providers: { local: { type: "anthropic-compatible", url: `http://127.0.0.1:${upstreamPort}`, headers: { "x-api-key": "upstream-key" } } },
  routes: { "claude-sonnet-5": { provider: "local", model: "claude-sonnet-5" } },
  direct: [], aliases: {}, effortClamp: { ultra: "max" }, cli: { extraModels: [] }, health: { maxConsecutiveUpstreamFailures: 20 }, log: { maxBytes: 1e6, keep: 1 },
};
const log = new Logger(null, 1e9, 0, false);
const requests = new RequestLog(path.join(root, "requests.jsonl"));
const ingress = new OpenAiIngress({ config: () => config, log, requests, claudeCodeCredentialReaders: noClaudeCodeCredentialReaders });
const ingressPort = await ingress.listen();

async function call(pathname: string, body?: unknown, port = ingressPort): Promise<{ status: number; text: string }> {
  const data = body === undefined ? undefined : JSON.stringify(body);
  return await new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: pathname, method: body === undefined ? "GET" : "POST", headers: { authorization: "Bearer local", ...(data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {}) } }, (res) => {
      let text = "";
      res.on("data", (chunk: Buffer) => { text += chunk.toString("utf8"); });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      res.on("error", reject);
    });
    req.on("error", reject);
    if (data) req.end(data); else req.end();
  });
}

const input = { model: "claude-sonnet-5", instructions: "system", input: "say ok", max_output_tokens: 16 };

test("models endpoint lists mapped IDs", async () => {
  const response = await call("/v1/models");
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.text).data.map((model: { id: string }) => model.id), ["claude-sonnet-5"]);
});

test("Responses non-stream and stream traverse fake Anthropic-compatible provider", async () => {
  const nonstream = await call("/v1/responses", input);
  assert.equal(nonstream.status, 200);
  assert.equal(JSON.parse(nonstream.text).output[0].content[0].text, "ok");
  const stream = await call("/v1/responses", { ...input, stream: true });
  assert.equal(stream.status, 200);
  assert.match(stream.text, /event: response\.output_text\.delta/);
  assert.match(stream.text, /"cached_tokens":8/);
  assert.equal(seen.at(-1)?.headers.authorization, undefined, "local client bearer token is never forwarded");
  assert.equal(seen.at(-1)?.headers["x-api-key"], "upstream-key");
});

// Issue #104: this is the body Codex sends for /compact against a Claude model (transcript, then the
// remote-compaction control item). Anthropic refuses it when it arrives with an assistant last turn.
test("Codex /compact body reaches the provider ending with a user message", async () => {
  const response = await call("/v1/responses", {
    model: "claude-sonnet-5",
    instructions: "system",
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "add a test" }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "I added it." }] },
      { type: "compaction_trigger" },
    ],
    max_output_tokens: 16,
  });
  assert.equal(response.status, 200);
  const messages = seen.at(-1)?.body.messages as { role: string }[];
  assert.equal(messages.at(-2)?.role, "assistant", "the transcript is unchanged");
  assert.equal(messages.at(-1)?.role, "user");
});

for (const stream of [true, false]) {
  test(`Codex compaction round trip restores summary (${stream ? "stream" : "JSON"})`, async () => {
    const response = await call("/v1/responses", {
      ...input, stream,
      input: [
        { type: "message", role: "user", content: "add a test" },
        { type: "message", role: "assistant", content: "I added it." },
        { type: "compaction_trigger" },
      ],
    });
    assert.equal(response.status, 200);
    let output: Record<string, unknown>[];
    if (stream) {
      const events = response.text.split("\n").filter((line) => line.startsWith("data: "))
        .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
      const done = events.filter((event) => event.type === "response.output_item.done");
      assert.equal(done.length, 1);
      const item = done[0]!.item as Record<string, unknown>;
      assert.equal(item.type, "compaction");
      assert.deepEqual(events.map((event) => event.type), [
        "response.created", "response.output_item.added", "response.output_item.done", "response.completed",
      ]);
      assert.deepEqual(events[1]!.item, item);
      output = (events.at(-1)!.response as { output: Record<string, unknown>[] }).output;
      assert.deepEqual(output, [item]);
    } else {
      output = (JSON.parse(response.text) as { output: Record<string, unknown>[] }).output;
    }
    assert.equal(output.length, 1);
    assert.equal(output[0]!.type, "compaction");
    assert.equal(typeof output[0]!.encrypted_content, "string");
    const next = await call("/v1/responses", {
      ...input, input: [...output, { type: "message", role: "user", content: "continue" }],
    });
    assert.equal(next.status, 200);
    assert.deepEqual(seen.at(-1)!.body.messages, [
      { role: "user", content: [{ type: "text", text: "Summary of the earlier conversation: ok" }] },
      { role: "user", content: [{ type: "text", text: "continue", cache_control: { type: "ephemeral" } }] },
    ]);
    assert.equal(JSON.parse(next.text).output[0].type, "message", "ordinary turns stay ordinary");
  });
}

test("foreign compaction is logged once without leaking its opaque content", async () => {
  const warnings: string[] = [];
  const warn = log.warn;
  log.warn = (message: string) => { warnings.push(message); };
  try {
    const response = await call("/v1/responses", { ...input, input: [
      { type: "compaction", encrypted_content: "foreign-opaque-content" },
      { type: "message", role: "user", content: "continue" },
    ] });
    assert.equal(response.status, 200);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /ignored foreign compaction/);
    assert.ok(!warnings[0]!.includes("foreign-opaque-content"));
    assert.deepEqual(seen.at(-1)!.body.messages, [
      { role: "user", content: [{ type: "text", text: "continue", cache_control: { type: "ephemeral" } }] },
    ]);
  } finally {
    log.warn = warn;
  }
});

test("truncated compaction fails over HTTP without a successful compaction response", async () => {
  upstreamStopReason = "max_tokens";
  try {
    const body = { ...input, input: [{ type: "compaction_trigger" }] };
    const response = await call("/v1/responses", body);
    assert.equal(response.status, 502);
    assert.equal(JSON.parse(response.text).output, undefined);
    assert.match(response.text, /Compaction did not finish/);
    await assert.rejects(call("/v1/responses", { ...body, stream: true }), /aborted|socket hang up/);
    assert.equal(requests.list(1)[0]?.status, 502);
  } finally {
    upstreamStopReason = "end_turn";
  }
});

test("Chat Completions non-stream and stream traverse same provider", async () => {
  const body = { model: "claude-sonnet-5", messages: [{ role: "user", content: "say ok" }], tools: [{ type: "function", function: { name: "Read", description: "read", parameters: { type: "object" } } }] };
  const nonstream = await call("/v1/chat/completions", body);
  assert.equal(nonstream.status, 200);
  assert.equal(JSON.parse(nonstream.text).choices[0].message.content, "ok");
  const stream = await call("/v1/chat/completions", { ...body, stream: true });
  assert.equal(stream.status, 200);
  assert.match(stream.text, /data: \[DONE\]/);
  assert.match(stream.text, /"content":"ok"/);
  assert.equal((seen.at(-1)?.body.tools as { name?: string }[] | undefined)?.[0]?.name, "Read");
  assert.equal(requests.list(10)[0]?.note, "openai-ingress chat");
});

for (const reason of ["max_tokens", "model_context_window_exceeded"]) for (const chat of [false, true]) for (const stream of [false, true]) {
  test(`${reason} is incomplete without changing HTTP success (${chat ? "Chat" : "Responses"}, ${stream ? "stream" : "JSON"})`, async () => {
    upstreamStopReason = reason;
    try {
      const response = await call(chat ? "/v1/chat/completions" : "/v1/responses", chat
        ? { model: "claude-sonnet-5", messages: [{ role: "user", content: "go" }], stream }
        : { ...input, stream });
      assert.equal(response.status, 200);
      if (chat) {
        if (stream) {
          assert.match(response.text, /"finish_reason":"length"/);
          assert.equal(response.text.match(/data: \[DONE\]/g)?.length, 1);
        } else assert.equal(JSON.parse(response.text).choices[0].finish_reason, "length");
      } else {
        const terminal = stream
          ? response.text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6))).at(-1).response
          : JSON.parse(response.text);
        assert.equal(terminal.status, "incomplete");
        assert.deepEqual(terminal.incomplete_details, { reason: "max_output_tokens" });
        if (stream) {
          assert.match(response.text, /event: response\.incomplete/);
          assert.doesNotMatch(response.text, /event: response\.completed/);
        }
      }
      assert.equal(requests.list(1)[0]?.status, 200);
      // Issue #191: the log names what Anthropic said, not an inference from the output.
      assert.equal(requests.list(1)[0]?.stopReason, reason, "the log keeps the real reason");
    } finally {
      upstreamStopReason = "end_turn";
    }
  });
}

const toolDeclarations = [{ type: "function", name: "Read", parameters: { type: "object" } }, { type: "custom", name: "apply_patch" }];
const sseEvents = (text: string): Record<string, any>[] => text.split("\n").filter((line) => line.startsWith("data: ") && line !== "data: [DONE]").map((line) => JSON.parse(line.slice(6)));

for (const reason of ["max_tokens", "model_context_window_exceeded", "tool_use"]) for (const kind of ["function", "custom"] as const) for (const stream of [false, true]) {
  test(`a tool call ${reason === "tool_use" ? "that finished stays a completed call" : `cut by ${reason} is never a completed call`} (Responses ${kind}, ${stream ? "stream" : "JSON"})`, async () => {
    upstreamStopReason = reason;
    upstreamTool = kind;
    try {
      const response = await call("/v1/responses", { ...input, tools: toolDeclarations, stream });
      assert.equal(response.status, 200);
      const cut = reason !== "tool_use";
      const terminal = stream ? sseEvents(response.text).at(-1)!.response : JSON.parse(response.text);
      assert.equal(terminal.status, cut ? "incomplete" : "completed");
      assert.equal(terminal.output.length, 1);
      assert.equal(terminal.output[0].type, kind === "custom" ? "custom_tool_call" : "function_call");
      assert.equal(terminal.output[0].status, cut ? "incomplete" : "completed");
      if (stream) {
        const types = sseEvents(response.text).map((event) => event.type);
        assert.equal(types.at(-1), cut ? "response.incomplete" : "response.completed");
        for (const done of ["response.output_item.done", kind === "custom" ? "response.custom_tool_call_input.done" : "response.function_call_arguments.done"]) {
          assert.equal(types.includes(done), !cut, `${done} is sent only for a finished call`);
        }
        if (!cut) assert.equal(sseEvents(response.text).find((event) => event.type === "response.output_item.done")!.item.status, "completed");
      }
      assert.equal(requests.list(1)[0]?.status, 200);
    } finally {
      upstreamStopReason = "end_turn";
      upstreamTool = null;
    }
  });
}

for (const reason of ["max_tokens", "model_context_window_exceeded", "tool_use"]) for (const stream of [false, true]) {
  test(`Chat: a tool call ${reason === "tool_use" ? "that finished is a tool_call" : `cut by ${reason} keeps finish_reason length`} (${stream ? "stream" : "JSON"})`, async () => {
    upstreamStopReason = reason;
    upstreamTool = "function";
    try {
      const cut = reason !== "tool_use";
      const response = await call("/v1/chat/completions", { model: "claude-sonnet-5", messages: [{ role: "user", content: "go" }], tools: [{ type: "function", function: { name: "Read", parameters: { type: "object" } } }], stream });
      assert.equal(response.status, 200);
      if (stream) {
        const chunks = sseEvents(response.text);
        assert.equal(chunks.at(-1)!.choices[0].finish_reason, cut ? "length" : "tool_calls");
        assert.equal(response.text.match(/data: \[DONE\]/g)?.length, 1);
      } else {
        const choice = JSON.parse(response.text).choices[0];
        assert.equal(choice.finish_reason, cut ? "length" : "tool_calls");
        if (cut) assert.equal(choice.message.tool_calls, undefined, "partial arguments are not offered as a call");
        else assert.equal(choice.message.tool_calls.length, 1);
      }
    } finally {
      upstreamStopReason = "end_turn";
      upstreamTool = null;
    }
  });
}

for (const chat of [false, true]) for (const stream of [false, true]) {
  test(`a finished answer is logged end_turn (${chat ? "Chat" : "Responses"}, ${stream ? "stream" : "JSON"})`, async () => {
    const response = await call(chat ? "/v1/chat/completions" : "/v1/responses", chat
      ? { model: "claude-sonnet-5", messages: [{ role: "user", content: "go" }], stream }
      : { ...input, stream });
    assert.equal(response.status, 200);
    assert.equal(requests.list(1)[0]?.stopReason, "end_turn");
  });
}

test("a stop reason the upstream names is logged as it is, tool_use included", async () => {
  for (const reason of ["tool_use", "stop_sequence"]) {
    upstreamStopReason = reason;
    try {
      for (const stream of [false, true]) {
        const response = await call("/v1/responses", { ...input, stream });
        assert.equal(response.status, 200);
        assert.equal(requests.list(1)[0]?.stopReason, reason);
      }
    } finally {
      upstreamStopReason = "end_turn";
    }
  }
});

test("a native Claude turn without a ceiling gets the model's own maximum, else 32000; a given ceiling is kept (issue #191)", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-ingress-ceiling-"));
  const sent: Record<string, unknown>[] = [];
  const native = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      sent.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "msg_native", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  const nativePort = await listen(native);
  const observed = new ObservedClaudeCodeAuth();
  observed.observe(["authorization", "Bearer ingress-login", "anthropic-version", "2023-06-01"]);
  const nativeConfig: Config = {
    ...config,
    providers: { claude: { type: "anthropic", auth: "claude-code", accountPool: true, models: [{ id: "claude-sonnet-5" }] } },
    routes: { "claude-sonnet-5": { provider: "claude", model: "claude-sonnet-5" } },
  };
  let catalog: { id: string; maxOutputTokens?: number }[] | null = [{ id: "claude-sonnet-5", maxOutputTokens: 128000 }];
  const nativeIngress = new OpenAiIngress({ config: () => nativeConfig, log, requests, home, observedClaudeCodeAuth: observed, claudeCodeCredentialReaders: noClaudeCodeCredentialReaders, nativeUpstream: `http://127.0.0.1:${nativePort}`, claudeModels: () => catalog });
  const nativeIngressPort = await nativeIngress.listen();
  try {
    const omitted = { model: "claude-sonnet-5", instructions: "system", input: "say ok" };
    await call("/v1/responses", omitted, nativeIngressPort);
    assert.equal(sent.at(-1)!.max_tokens, 128000, "catalog value");
    await call("/v1/responses", { ...omitted, stream: true }, nativeIngressPort);
    assert.equal(sent.at(-1)!.max_tokens, 128000, "streaming alike");
    await call("/v1/chat/completions", { model: "claude-sonnet-5", messages: [{ role: "user", content: "go" }] }, nativeIngressPort);
    assert.equal(sent.at(-1)!.max_tokens, 128000, "Chat Completions alike");
    await call("/v1/responses", { ...omitted, max_output_tokens: 32768 }, nativeIngressPort);
    assert.equal(sent.at(-1)!.max_tokens, 32768, "a given ceiling is kept");
    catalog = null;
    await call("/v1/responses", omitted, nativeIngressPort);
    assert.equal(sent.at(-1)!.max_tokens, 32000, "catalog not loaded yet");
    catalog = [{ id: "claude-sonnet-5" }];
    await call("/v1/responses", omitted, nativeIngressPort);
    assert.equal(sent.at(-1)!.max_tokens, 32000, "field absent");
    // The provider's own model entry (stored by its API-key probe) wins over the login's list.
    nativeConfig.providers.claude = { type: "anthropic", auth: "claude-code", accountPool: true, models: [{ id: "claude-sonnet-5", maxOutputTokens: 64000 }] };
    catalog = [{ id: "claude-sonnet-5", maxOutputTokens: 128000 }];
    await call("/v1/responses", omitted, nativeIngressPort);
    assert.equal(sent.at(-1)!.max_tokens, 64000, "the provider's own entry first");
    // A dated id finds the entry stored undated, and the other way round.
    await call("/v1/responses", { ...omitted, model: "claude-sonnet-5-20260101" }, nativeIngressPort);
    assert.equal(sent.at(-1)!.max_tokens, 64000, "dated request id, undated entry");
    nativeConfig.providers.claude = { type: "anthropic", auth: "claude-code", accountPool: true, models: [{ id: "claude-sonnet-5-20260101" }] };
    nativeConfig.routes["claude-sonnet-5"] = { provider: "claude", model: "claude-sonnet-5-20260101" };
    await call("/v1/responses", omitted, nativeIngressPort);
    assert.equal(sent.at(-1)!.max_tokens, 128000, "dated route id finds the undated catalog entry");
    await call("/v1/responses", omitted, ingressPort);
    assert.equal(seen.at(-1)!.body.max_tokens, 16384, "a non-Claude target keeps 16384");
  } finally {
    await nativeIngress.drain(1);
    await new Promise<void>((resolve) => native.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

for (const chat of [false, true]) {
  test(`closing after the incomplete terminal event is not an abort (${chat ? "Chat" : "Responses"})`, { timeout: 5000 }, async () => {
    upstreamStopReason = "max_tokens";
    const closed = new Promise<void>((resolve) => { onTerminalUpstreamClose = resolve; });
    try {
      const body = JSON.stringify(chat ? { model: "claude-sonnet-5", messages: [{ role: "user", content: "go" }], stream: true } : { ...input, stream: true });
      await new Promise<void>((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port: ingressPort, path: chat ? "/v1/chat/completions" : "/v1/responses", method: "POST", headers: { "content-type": "application/json" } }, (res) => {
          let received = "";
          res.on("data", (chunk: Buffer) => {
            received += chunk.toString("utf8");
            if (received.includes(chat ? "data: [DONE]" : "event: response.incomplete")) {
              res.destroy();
              resolve();
            }
          });
          res.on("error", reject);
        });
        req.on("error", reject);
        req.end(body);
      });
      await closed;
      assert.equal(requests.list(1)[0]?.status, 200);
      assert.match(requests.list(1)[0]?.note ?? "", /client closed after completion/);
    } finally {
      upstreamStopReason = "end_turn";
      onTerminalUpstreamClose = undefined;
    }
  });
}

for (const chat of [false, true]) for (const stream of [false, true]) {
  test(`upstream EOF without message_stop fails visibly (${chat ? "Chat" : "Responses"}, ${stream ? "stream" : "JSON"})`, async () => {
    upstreamInterrupted = true;
    try {
      const body = chat ? { model: "claude-sonnet-5", messages: [{ role: "user", content: "go" }], stream } : { ...input, stream };
      const result = call(chat ? "/v1/chat/completions" : "/v1/responses", body);
      if (stream) await assert.rejects(result, /aborted|socket hang up/);
      else {
        const response = await result;
        assert.equal(response.status, 502);
        assert.match(response.text, /ended before message_stop/);
      }
      assert.equal(requests.list(1)[0]?.status, 502);
    } finally {
      upstreamInterrupted = false;
    }
  });
}

test("Responses reject previous_response_id to remain stateless", async () => {
  const response = await call("/v1/responses", { ...input, previous_response_id: "resp_old" });
  assert.equal(response.status, 400);
  assert.match(response.text, /previous_response_id unsupported/);
});

test("an ingress turn on the current Claude login snapshots that login's email", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-ingress-current-"));
  const nativeSeen: http.IncomingHttpHeaders[] = [];
  const native = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      nativeSeen.push(req.headers);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "msg_native", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  const nativePort = await listen(native);
  const observed = new ObservedClaudeCodeAuth();
  observed.observe(["authorization", "Bearer ingress-login", "anthropic-version", "2023-06-01"]);
  const nativeConfig: Config = {
    ...config,
    providers: { claude: { type: "anthropic", auth: "claude-code", accountPool: true, models: [{ id: "claude-sonnet-5" }] } },
    routes: { "claude-sonnet-5": { provider: "claude", model: "claude-sonnet-5" } },
  };
  const nativeIngress = new OpenAiIngress({ config: () => nativeConfig, log, requests, home, observedClaudeCodeAuth: observed, claudeCodeCredentialReaders: noClaudeCodeCredentialReaders, nativeUpstream: `http://127.0.0.1:${nativePort}`, claudeIdentity: async () => ({ email: "ingress@example.test" }) });
  const nativeIngressPort = await nativeIngress.listen();
  try {
    const response = await call("/v1/responses", input, nativeIngressPort);
    assert.equal(response.status, 200);
    assert.equal(nativeSeen[0]!.authorization, "Bearer ingress-login");
    const row = requests.list(1)[0]!;
    assert.equal(row.account, "current");
    assert.equal(row.accountEmail, "ingress@example.test");
    assert.doesNotMatch(JSON.stringify(row), /ingress-login/, "no token in the row");
  } finally {
    await nativeIngress.drain(1);
    await new Promise<void>((resolve) => native.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("an ingress turn looks up the email of the login it was answered with", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-ingress-answered-"));
  const own = new RequestLog(path.join(home, "requests.jsonl"));
  const native = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "msg_native", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  const nativePort = await listen(native);
  const observed = new ObservedClaudeCodeAuth();
  observed.observe(["authorization", "Bearer ingress-login", "anthropic-version", "2023-06-01"]);
  const nativeConfig: Config = {
    ...config,
    providers: { claude: { type: "anthropic", auth: "claude-code", accountPool: true, models: [{ id: "claude-sonnet-5" }] } },
    routes: { "claude-sonnet-5": { provider: "claude", model: "claude-sonnet-5" } },
  };
  const looked: (string | undefined)[] = [];
  const nativeIngress = new OpenAiIngress({ config: () => nativeConfig, log, requests: own, home, observedClaudeCodeAuth: observed, claudeCodeCredentialReaders: noClaudeCodeCredentialReaders, nativeUpstream: `http://127.0.0.1:${nativePort}`, claudeIdentity: async (headers) => {
    looked.push(headers.authorization);
    return { email: "answered@example.test" };
  } });
  const nativeIngressPort = await nativeIngress.listen();
  try {
    const response = await call("/v1/responses", input, nativeIngressPort);
    assert.equal(response.status, 200);
    assert.deepEqual(looked, ["Bearer ingress-login"], "the lookup is for the token that answered");
    // The row takes the email once its lookup answers; a drain waits for that write.
    await nativeIngress.drain(1_000);
    assert.equal(own.list(1)[0]!.accountEmail, "answered@example.test");
  } finally {
    await nativeIngress.drain(1);
    await new Promise<void>((resolve) => native.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("an ingress turn on the current Claude login is on disk when the ingress drains, even if its email never comes", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-ingress-drain-row-"));
  const own = new RequestLog(path.join(home, "requests.jsonl"));
  const native = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "msg_native", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  const nativePort = await listen(native);
  const observed = new ObservedClaudeCodeAuth();
  observed.observe(["authorization", "Bearer ingress-login", "anthropic-version", "2023-06-01"]);
  const nativeConfig: Config = {
    ...config,
    providers: { claude: { type: "anthropic", auth: "claude-code", accountPool: true, models: [{ id: "claude-sonnet-5" }] } },
    routes: { "claude-sonnet-5": { provider: "claude", model: "claude-sonnet-5" } },
  };
  // The lookup never answers: the row waits for it, and only a drain that waits for that row keeps it.
  const nativeIngress = new OpenAiIngress({ config: () => nativeConfig, log, requests: own, home, observedClaudeCodeAuth: observed, claudeCodeCredentialReaders: noClaudeCodeCredentialReaders, nativeUpstream: `http://127.0.0.1:${nativePort}`, claudeIdentity: () => new Promise(() => {}) });
  const nativeIngressPort = await nativeIngress.listen();
  try {
    const response = await call("/v1/responses", input, nativeIngressPort);
    assert.equal(response.status, 200);
    await nativeIngress.drain(5_000);
    const onDisk = (await readLogged(path.join(home, "requests.jsonl"))).trim().split("\n").map((line) => JSON.parse(line) as { account?: string; accountEmail?: string; ok: boolean });
    const row = onDisk.find((record) => record.account === "current");
    assert.ok(row, "the row is written before the drain ends");
    assert.equal(row.ok, true);
    assert.equal(row.accountEmail, undefined, "an unanswered lookup names nobody");
  } finally {
    await new Promise<void>((resolve) => native.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("native ingress uses one added Claude account without enabling failover", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-ingress-claude-account-"));
  const nativeSeen: http.IncomingHttpHeaders[] = [];
  const native = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      nativeSeen.push(req.headers);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "msg_native", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  const nativePort = await listen(native);
  const account = saveClaudeOAuthAccount(home, { accessToken: "added-access", refreshToken: "added-refresh", expiresAt: Date.now() + 3_600_000, accountId: "added-account" });
  const now = Date.now;
  const noCurrent = new ClaudeCodeAuthStore(new ClaudeCodeCredentialStore(() => null, now), { home, env: {}, now });
  const claudeAccounts = new ClaudeAccountAuthPool({ home, current: noCurrent, log });
  const nativeConfig: Config = {
    ...config,
    providers: { claude: { type: "anthropic", auth: "claude-code", accountPool: true, models: [{ id: "claude-sonnet-5" }] } },
    routes: { "claude-sonnet-5": { provider: "claude", model: "claude-sonnet-5" } },
  };
  const nativeIngress = new OpenAiIngress({ config: () => nativeConfig, log, requests, home, claudeAccounts, nativeUpstream: `http://127.0.0.1:${nativePort}` });
  const nativeIngressPort = await nativeIngress.listen();
  try {
    const response = await call("/v1/responses", input, nativeIngressPort);
    assert.equal(response.status, 200);
    assert.equal(nativeSeen.length, 1);
    assert.equal(nativeSeen[0]!.authorization, "Bearer added-access");
    assert.equal(requests.list(1)[0]!.account, account.id);
  } finally {
    await nativeIngress.drain(1);
    await new Promise<void>((resolve) => native.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// The Keychain read a turn waits for can take seconds. A client that leaves in it has already had its
// close handled; the upstream request's own close listener would be installed after that, so without a
// check the POST still went out after the turn was recorded as cancelled (499).
test("an ingress turn whose client leaves during the Keychain read is not sent upstream", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-ingress-left-"));
  const nativeSeen: http.IncomingHttpHeaders[] = [];
  const native = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      nativeSeen.push(req.headers);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "msg_native", type: "message", role: "assistant", content: [], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  const nativePort = await listen(native);
  const login = JSON.stringify({ claudeAiOauth: { accessToken: "keychain-token", expiresAt: Date.now() + 3_600_000 } });
  const readers = { keychain: () => null, credentialsFile: () => null, keychainAsync: async () => { await new Promise((resolve) => setTimeout(resolve, 400)); return login; } };
  const nativeConfig: Config = {
    ...config,
    providers: { claude: { type: "anthropic", auth: "claude-code", accountPool: true, models: [{ id: "claude-sonnet-5" }] } },
    routes: { "claude-sonnet-5": { provider: "claude", model: "claude-sonnet-5" } },
  };
  const nativeIngress = new OpenAiIngress({ config: () => nativeConfig, log, requests, home, claudeCodeCredentialReaders: readers, nativeUpstream: `http://127.0.0.1:${nativePort}` });
  const nativeIngressPort = await nativeIngress.listen();
  try {
    const data = JSON.stringify(input);
    const req = http.request({ host: "127.0.0.1", port: nativeIngressPort, path: "/v1/responses", method: "POST", headers: { authorization: "Bearer local", "content-type": "application/json", "content-length": Buffer.byteLength(data) } });
    req.on("error", () => {});
    req.end(data);
    await new Promise((resolve) => setTimeout(resolve, 100));
    req.destroy();
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(nativeSeen.length, 0, "nothing reached the upstream for a turn nobody waits for");
    assert.equal(requests.list(1)[0]!.status, 499);
  } finally {
    await nativeIngress.drain(1);
    await new Promise<void>((resolve) => native.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("cleanup", async () => {
  await ingress.drain(1);
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
