import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Logger } from "../src/log.ts";
import { handleCommandCode, listCommandCodeModels } from "../src/providers/command-code/index.ts";
import type { AnthropicRequest } from "../src/providers/chatgpt/translate.ts";

const model = "deepseek/deepseek-v4.1-flash";
const name = "mcp__oracle__get_code";
const syntheticTool = { name, description: "Read the code", input_schema: { type: "object" } };

async function fixture(t: TestContext, blocked: boolean) {
  const dir = await mkdtemp(join(tmpdir(), "clauderipple-command-code-test-"));
  const cli = join(dir, "commandcode");
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(cli, `#!${process.execPath}
const { readFileSync } = require("node:fs");
const input = JSON.parse(readFileSync(3, "utf8"));
const model = process.argv[process.argv.indexOf("--model") + 1];
const send = (data) => console.log(JSON.stringify(data));
const event = (type, data) => send({type: "event", event: { type, ...data }});
send({ type: "clauderipple_ready", tools: input.tools.map(tool => tool.name) });
event("model_request_start", { model });
const last = input.messages.at(-1)?.content[0];
const result = last?.type === "tool_result" ? last : undefined;
if (result) {
  const call = input.messages.at(-2).content.find(block => block.type === "tool_use");
  if (call.id !== result.tool_use_id || call.name !== input.tools[0].name) process.exit(2);
  const text = result.content[0].text;
  event("text_delta", { delta: text });
  event("model_request_end", { model, stopReason: "stop", usage: {inputTokens: 42, outputTokens: 2} });
  event("message_end", { content: [{ type: "text", text }] });
  send({ type: "result", subtype: "success", stopReason: "end_turn", finalText: text });
} else {
  const name = input.tools[0].name;
  const id = "call_from_command_code";
  const args = { label: "blue" };
  event("model_request_end", { model, stopReason: "tool_calls", usage: {inputTokens: 40, outputTokens: 1} });
  event("message_end", { content: [{ type: "tool_use", name, id, input: args }] });
  if (${blocked}) event("tool_hook_blocked", { toolCallId: id, toolName: name });
  send({ type: "result", subtype: "success", stopReason: "terminate", finalText: "" });
  process.exitCode = 9;
}
`, { mode: 0o700 });
  const server = http.createServer((req, res) => {
    req.setEncoding("utf8");
    let body = "";
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => {
      void handleCommandCode(res, req.url!, JSON.parse(body) as AnthropicRequest, model, "command-code", { type: "command-code", transport: "cli", cli }, new Logger(null, 1e6, 1, false), "turn");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert(address && typeof address !== "string");
  return (req: Partial<AnthropicRequest> = {}, url = "/v1/messages") => fetch(`http://127.0.0.1:${address.port}${url}`, {
    method: "POST",
    body: JSON.stringify({ model, messages: [{ role: "user", content: "Call the oracle" }], tools: [syntheticTool], ...req }),
  });
}

test("Command Code returns tool-only exit 9 and replays the Claude result with its original ID", { skip: process.platform === "win32" }, async (t) => {
  const send = await fixture(t, true);
  const first = await send({ stream: true });
  const frames = await first.text();
  assert.equal(first.status, 200);
  assert.match(frames, /"name":"mcp__oracle__get_code"/);
  assert.match(frames, /"stop_reason":"tool_use"/);
  assert.match(frames, /"id":"call_from_command_code"/);
  const second = await send({ messages: [
    { role: "user", content: "Call the oracle" },
    { role: "assistant", content: [{ type: "tool_use", id: "call_from_command_code", name, input: { label: "blue" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_from_command_code", content: "code_from_claude" }] },
  ] });
  assert.equal(second.status, 200);
  assert.deepEqual((await second.json() as { content: unknown }).content, [{ type: "text", text: "code_from_claude" }]);
});

test("Command Code never forwards a tool without its blocked event", { skip: process.platform === "win32" }, async (t) => {
  const send = await fixture(t, false);
  const response = await send({ stream: true });
  const frames = await response.text();
  assert.match(frames, /event: error/);
  assert.doesNotMatch(frames, /"type":"tool_use"/);
});

test("Command Code model discovery preserves CLI IDs and skips its decision-only section", { skip: process.platform === "win32" }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "clauderipple-command-code-catalog-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cli = join(dir, "commandcode");
  await writeFile(cli, `#!${process.execPath}
if (process.argv.slice(2).join(" ") !== "--list-models --no-auto-update") process.exit(2);
console.log("\\x1b[1mAvailable models  ·  3 models\\x1b[0m");
console.log("Open Source");
console.log("\\x1b[36mdeepseek/deepseek-v4.1-flash\\x1b[0m   default");
console.log("openai/gpt-5.6-sol                    general");
console.log("claude-sonnet-5                       Anthropic");
console.log("deepseek/deepseek-v4.1-flash         duplicate");
console.log("cmd --model deepseek/deepseek-v4.1-flash");
console.log("Decision models (headless only)");
console.log("typesafe/jev  returns probabilities");
`, { mode: 0o700 });
  const home = join(dir, "home");
  assert.deepEqual(await listCommandCodeModels(cli, home), [
    { id: "deepseek/deepseek-v4.1-flash" }, { id: "openai/gpt-5.6-sol" }, { id: "claude-sonnet-5" },
  ]);
  // The CLI's cached catalog adds each model's effort ladder; ids match whatever their case.
  const cache = join(home, "cache", "model-catalog", "v1");
  await mkdir(cache, { recursive: true });
  const file = `catalog-${createHash("sha256").update("https://api.commandcode.ai").digest("hex").slice(0, 16)}.json`;
  await writeFile(join(cache, file), JSON.stringify({ body: { data: [
    { id: "DeepSeek/DeepSeek-V4.1-Flash", name: "DeepSeek V4.1 Flash", display: { label: "DeepSeek V4.1 Flash (latest)" }, reasoningEfforts: ["off", "low", "high", "max"] },
    { id: "gpt-5.6-sol-x", name: "GPT-5.6 Sol", aliases: ["openai/gpt-5.6-sol"], reasoningEfforts: null },
  ] } }));
  // Display names come along, the catalog's label first: the ids alone differ only at their ends.
  assert.deepEqual(await listCommandCodeModels(cli, home), [
    { id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash (latest)", effortLevels: ["off", "low", "high", "max"] },
    { id: "openai/gpt-5.6-sol", name: "GPT-5.6 Sol", effortLevels: [] },
    { id: "claude-sonnet-5" },
  ]);
  await assert.rejects(listCommandCodeModels(join(dir, "missing")), /executable was not found/);
});

test("Command Code CLI gets --effort clamped to the model's ladder, and none without one", { skip: process.platform === "win32" }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "clauderipple-command-code-effort-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cli = join(dir, "commandcode");
  const argvFile = join(dir, "argv.json");
  await writeFile(cli, `#!${process.execPath}
const { readFileSync, writeFileSync } = require("node:fs");
const input = JSON.parse(readFileSync(3, "utf8"));
writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
const model = process.argv[process.argv.indexOf("--model") + 1];
const send = (data) => console.log(JSON.stringify(data));
const event = (type, data) => send({ type: "event", event: { type, ...data } });
send({ type: "clauderipple_ready", tools: input.tools.map(tool => tool.name) });
// The real CLI reports the catalog's spelling ("moonshotai/Kimi-K2.6"), not the id it was given.
event("model_request_start", { model: model.toUpperCase() });
event("text_delta", { delta: "ok" });
event("model_request_end", { model, stopReason: "stop", usage: { inputTokens: 5, outputTokens: 1 } });
event("message_end", { content: [{ type: "text", text: "ok" }] });
send({ type: "result", subtype: "success", stopReason: "end_turn", finalText: "ok" });
`, { mode: 0o700 });
  const cfg = { type: "command-code" as const, transport: "cli" as const, cli, models: [
    { id: "deepseek/deepseek-v4-flash", effortLevels: ["off", "high", "max"] },
    { id: "moonshotai/kimi-k2.6", effortLevels: [] },
  ] };
  const ask = async (target: string, effort?: string): Promise<string[]> => {
    const server = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { body += chunk; });
      req.on("end", () => { void handleCommandCode(res, req.url!, JSON.parse(body) as AnthropicRequest, target, "command-code", cfg, new Logger(null, 1e6, 1, false), "turn"); });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert(address && typeof address !== "string");
      const response = await fetch(`http://127.0.0.1:${address.port}/v1/messages`, { method: "POST", body: JSON.stringify({
        model: target, messages: [{ role: "user", content: "hi" }], ...(effort ? { output_config: { effort } } : {}),
      }) });
      assert.equal(response.status, 200);
      await response.text();
    } finally {
      server.close();
      server.closeAllConnections();
    }
    return JSON.parse(await readFile(argvFile, "utf8")) as string[];
  };
  const after = (argv: string[]) => argv.includes("--effort") ? argv[argv.indexOf("--effort") + 1] : undefined;
  // `low` is not on DeepSeek's ladder; the CLI would refuse it, so the nearest listed level goes.
  assert.equal(after(await ask("deepseek/deepseek-v4-flash", "low")), "high");
  assert.equal(after(await ask("deepseek/deepseek-v4-flash", "xhigh")), "max");
  // A model without effort, and a request without one, get no flag at all.
  assert.equal(after(await ask("moonshotai/kimi-k2.6", "high")), undefined);
  assert.equal(after(await ask("deepseek/deepseek-v4-flash")), undefined);
});
