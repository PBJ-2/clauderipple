import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import test, { type TestContext } from "node:test";
import { CertStore } from "../src/certs.ts";
import { DEFAULTS, providerFor, validate, type Config } from "../src/config.ts";
import { UpstreamHealth } from "../src/health.ts";
import { Logger } from "../src/log.ts";
import { Proxy } from "../src/proxy.ts";
import { commandCodeCliRuntime, commandCodeExecutable, handleCommandCode, killCommandCodeTree, listCommandCodeModels, windowsBatchCommand } from "../src/providers/command-code/index.ts";
import { handleCommandCodeProvider, probeCommandCodeProvider } from "../src/providers/command-code/provider.ts";
import { STOP_USAGE_GRACE } from "../src/providers/openai/index.ts";
import type { AnthropicRequest } from "../src/providers/chatgpt/translate.ts";
import { RequestLog } from "../src/requestlog.ts";
import { createCa } from "../src/x509.ts";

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
      void handleCommandCode(req, res, req.url!, JSON.parse(body) as AnthropicRequest, model, "command-code", { type: "command-code", transport: "cli", cli }, new Logger(null, 1e6, 1, false), "turn");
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
      req.on("end", () => { void handleCommandCode(req, res, req.url!, JSON.parse(body) as AnthropicRequest, target, "command-code", cfg, new Logger(null, 1e6, 1, false), "turn"); });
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

test("Command Code CLI: mid-stream drop emits overloaded_error (529), supports cacheWriteTokens and stop_sequences", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "clauderipple-command-code-stream-"));
  // Windows runs npm's `.cmd` launcher, which cannot pass fd 3: the payload is a file named in the environment.
  const script = join(dir, process.platform === "win32" ? "commandcode.cjs" : "commandcode");
  const cli = process.platform === "win32" ? join(dir, "commandcode.cmd") : script;
  const modeFile = join(dir, "mode");
  t.after(() => rm(dir, { recursive: true, force: true }));
  if (process.platform === "win32") await writeFile(cli, `@"${process.execPath}" "${script}" %*\r\n`);
  await writeFile(script, `#!${process.execPath}
const { readFileSync } = require("node:fs");
JSON.parse(readFileSync(process.env.CLAUDERIPPLE_COMMAND_CODE_INPUT || 3, "utf8"));
const mode =readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
const model = process.argv[process.argv.indexOf("--model") + 1];
const send = (d) => process.stdout.write(JSON.stringify(d) + "\\n");
const ev = (type, data) => send({ type: "event", event: { type, ...data } });
send({ type: "clauderipple_ready", tools: [] });
ev("model_request_start", { model });
if (mode === "drop") {
  ev("text_delta", { delta: "half" });
  process.exit(1);
}
if (mode === "stop") {
  ev("text_delta", { delta: "keep</blo" });
  setTimeout(() => ev("text_delta", { delta: "ck>tail" }), 20);
  setTimeout(() => {
    ev("model_request_end", { model, stopReason: "stop", usage: { inputTokens: 10, outputTokens: 2 } });
    ev("message_end", { content: [{ type: "text", text: "keep</block>tail" }] });
    send({ type: "result", subtype: "success", stopReason: "end_turn", finalText: "keep</block>tail" });
  }, 50);
  return;
}
ev("text_delta", { delta: "ok" });
ev("model_request_end", { model, stopReason: "end_turn", usage: { inputTokens: 80, outputTokens: 12, cacheReadTokens: 20, cacheWriteTokens: 15 } });
ev("message_end", { content: [{ type: "text", text: "ok" }] });
send({ type: "result", subtype: "success", stopReason: "end_turn", finalText: "ok" });
`, { mode: 0o700 });

  const cfg = { type: "command-code" as const, transport: "cli" as const, cli };
  const outcomes: Awaited<ReturnType<typeof handleCommandCode>>[] = [];
  let waitOutcome: (() => void) | undefined;
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => { body += c; });
    req.on("end", () => {
      void handleCommandCode(req, res, req.url!, JSON.parse(body) as AnthropicRequest, model, "command-code", cfg, new Logger(null, 1e6, 1, false), "turn")
        .then((o) => {
          outcomes.push(o);
          waitOutcome?.();
        });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const addr = server.address();
  assert(addr && typeof addr !== "string");

  await writeFile(modeFile, "drop");
  let nextDone = new Promise<void>((r) => { waitOutcome = r; });
  const dropRes = await fetch(`http://127.0.0.1:${addr.port}/v1/messages`, {
    method: "POST",
    body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "hi" }] }),
  });
  const dropSse = await dropRes.text();
  await nextDone;
  assert.match(dropSse, /overloaded_error/);
  assert.doesNotMatch(dropSse, /api_error/);
  assert.equal(outcomes[0]!.status, 529);

  await writeFile(modeFile, "stop");
  nextDone = new Promise<void>((r) => { waitOutcome = r; });
  const stopRes = await fetch(`http://127.0.0.1:${addr.port}/v1/messages`, {
    method: "POST",
    body: JSON.stringify({ model, stream: true, stop_sequences: ["</block>"], messages: [{ role: "user", content: "hi" }] }),
  });
  const stopSse = await stopRes.text();
  await nextDone;
  const stopText = stopSse.split("\n\n").flatMap((frame) => {
    const line = frame.split("\n").find((l) => l.startsWith("data:"));
    if (!line) return [];
    const parsed = JSON.parse(line.slice(5).trim()) as { type?: string; delta?: { type?: string; text?: string } };
    return parsed.type === "content_block_delta" && parsed.delta?.type === "text_delta" ? [parsed.delta.text ?? ""] : [];
  }).join("");
  assert.equal(stopText, "keep");
  assert.doesNotMatch(stopSse, /tail/);
  assert.match(stopSse, /"stop_reason":"stop_sequence"/);
  assert.match(stopSse, /"stop_sequence":"<\/block>"/);

  await writeFile(modeFile, "cache");
  nextDone = new Promise<void>((r) => { waitOutcome = r; });
  const cacheRes = await fetch(`http://127.0.0.1:${addr.port}/v1/messages`, {
    method: "POST",
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(cacheRes.status, 200);
  const cacheJson = await cacheRes.json() as { usage: { input_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number; output_tokens: number } };
  await nextDone;
  assert.deepEqual(cacheJson.usage, { input_tokens: 45, cache_read_input_tokens: 20, cache_creation_input_tokens: 15, output_tokens: 12 });
  assert.equal(outcomes.at(-1)!.usage?.cacheWrite, 15);
});

test("Command Code CLI turn settles on its deadline and on a stop match while a leftover child holds stdout", { skip: process.platform === "win32", timeout: 20_000 }, async (t) => {
  // A Windows `.cmd` shim killed without its tree leaves the CLI holding stdout. Here the injected kill
  // ends only the launched process, and its own `sleep` child keeps the pipe open the same way.
  const dir = await mkdtemp(join(tmpdir(), "clauderipple-command-code-tree-"));
  const cli = join(dir, "commandcode");
  const modeFile = join(dir, "mode");
  const pidFile = join(dir, "pids");
  const grandchildren: number[] = [];
  t.after(async () => {
    for (const pid of grandchildren) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(cli, `#!${process.execPath}
const { readFileSync, appendFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
JSON.parse(readFileSync(3, "utf8"));
const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
const model = process.argv[process.argv.indexOf("--model") + 1];
const holder = spawn("sleep", ["30"], { stdio: ["ignore", "inherit", "ignore"] });
appendFileSync(${JSON.stringify(pidFile)}, holder.pid + "\\n");
const send = (d) => process.stdout.write(JSON.stringify(d) + "\\n");
const ev = (type, data) => send({ type: "event", event: { type, ...data } });
send({ type: "clauderipple_ready", tools: [] });
ev("model_request_start", { model });
ev("text_delta", { delta: mode === "stop" ? "keep</block>tail" : "partial" });
setInterval(() => {}, 1000);
`, { mode: 0o700 });

  const runtime = { ...commandCodeCliRuntime };
  t.after(() => { Object.assign(commandCodeCliRuntime, runtime); });
  const killed: NodeJS.Signals[] = [];
  commandCodeCliRuntime.killTree = (child, signal) => { killed.push(signal); child.kill("SIGKILL"); };

  const cfg = { type: "command-code" as const, transport: "cli" as const, cli };
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => { body += c; });
    req.on("end", () => {
      void handleCommandCode(req, res, req.url!, JSON.parse(body) as AnthropicRequest, model, "command-code", cfg, new Logger(null, 1e6, 1, false), "turn");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const send = (extra: Record<string, unknown>) => fetch(`http://127.0.0.1:${addr.port}/v1/messages`, {
    method: "POST",
    body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "hi" }], ...extra }),
  });
  const trackPids = async () => {
    for (const pid of (await readFile(pidFile, "utf8")).split("\n").filter(Boolean).map(Number)) {
      if (!grandchildren.includes(pid)) grandchildren.push(pid);
    }
  };

  await writeFile(modeFile, "hang");
  commandCodeCliRuntime.timeoutMs = 300;
  const hung = await (await send({})).text();
  await trackPids();
  assert.match(hung, /overloaded_error/);
  assert.match(hung, /timed out/);
  assert.equal(killed[0], "SIGKILL");
  killed.length = 0;

  await writeFile(modeFile, "stop");
  commandCodeCliRuntime.timeoutMs = 60_000;
  const stopped = await (await send({ stop_sequences: ["</block>"] })).text();
  await trackPids();
  assert.match(stopped, /"stop_reason":"stop_sequence"/);
  assert.doesNotMatch(stopped, /tail/);
  assert.equal(killed[0], "SIGTERM");
});

test("Command Code CLI turn aborted while it is set up starts no CLI and still settles", { skip: process.platform === "win32", timeout: 20_000 }, async (t) => {
  // The abort fires before the spawn (here the deadline, during the work-directory and executable
  // lookups; on Windows also a client leaving while the bridge input file is written). Spawning then
  // closed the reader before the loop began, and the turn stayed pending with its work directory kept.
  const dir = await mkdtemp(join(tmpdir(), "clauderipple-command-code-early-abort-"));
  const cli = join(dir, "commandcode");
  const marker = join(dir, "started");
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(cli, `#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(marker)}, "1");
setInterval(() => {}, 1000);
`, { mode: 0o700 });
  const runtime = { ...commandCodeCliRuntime };
  t.after(() => { Object.assign(commandCodeCliRuntime, runtime); });
  commandCodeCliRuntime.timeoutMs = 0;

  const cfg = { type: "command-code" as const, transport: "cli" as const, cli };
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => { body += c; });
    req.on("end", () => {
      void handleCommandCode(req, res, req.url!, JSON.parse(body) as AnthropicRequest, model, "command-code", cfg, new Logger(null, 1e6, 1, false), "turn");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const response = await fetch(`http://127.0.0.1:${addr.port}/v1/messages`, {
    method: "POST",
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(response.status, 529);
  assert.match(await response.text(), /timed out/);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(fsSync.existsSync(marker), false);
});

test("Command Code kills the whole Windows process tree with taskkill and falls back to the shell", () => {
  const calls: { file: string; args: readonly string[] }[] = [];
  const kills: (NodeJS.Signals | number | undefined)[] = [];
  const child = { pid: 4242, exitCode: null, signalCode: null, kill: (s?: NodeJS.Signals | number) => { kills.push(s); return true; } } as unknown as ChildProcess;
  killCommandCodeTree(child, "SIGTERM", "win32", (file, args, _opts, done) => { calls.push({ file, args }); done(null); });
  assert.deepEqual(calls, [{ file: "taskkill", args: ["/pid", "4242", "/T", "/F"] }]);
  assert.deepEqual(kills, []);
  killCommandCodeTree(child, "SIGTERM", "win32", (_file, _args, _opts, done) => done(new Error("access denied")));
  assert.deepEqual(kills, ["SIGKILL"]);
  killCommandCodeTree(child, "SIGTERM", "darwin", () => assert.fail("taskkill is Windows-only"));
  assert.deepEqual(kills, ["SIGKILL", "SIGTERM"]);
});

test("Command Code Windows shim discovery prefers .cmd/.bat/.exe over POSIX script and rejects metacharacters", async () => {
  const present = new Set(["C:\\Users\\kjm\\AppData\\Roaming\\npm\\commandcode", "C:\\Users\\kjm\\AppData\\Roaming\\npm\\commandcode.cmd"]);
  const found = await commandCodeExecutable("commandcode", {
    platform: "win32",
    pathValue: "C:\\Windows\\System32",
    env: { APPDATA: "C:\\Users\\kjm\\AppData\\Roaming" } as NodeJS.ProcessEnv,
    isExecutableFile: async (p) => present.has(p),
  });
  assert.equal(found, "C:\\Users\\kjm\\AppData\\Roaming\\npm\\commandcode.cmd");
  assert.throws(() => windowsBatchCommand("C:\\npm\\commandcode.cmd", ["ok", "bad&whoami"]), /Unsafe character/);
});

test("Command Code mod reads temporary bridge input file when CLAUDERIPPLE_COMMAND_CODE_INPUT is set and deletes it", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "clauderipple-cc-mod-file-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const inputFile = join(dir, "bridge-input.json");
  await writeFile(inputFile, JSON.stringify({ system: "sys", messages: [], tools: [{ name: "ripple_bash", description: "run", input_schema: { type: "object" } }] }));
  const prev = process.env.CLAUDERIPPLE_COMMAND_CODE_INPUT;
  process.env.CLAUDERIPPLE_COMMAND_CODE_INPUT = inputFile;
  t.after(() => {
    if (prev === undefined) delete process.env.CLAUDERIPPLE_COMMAND_CODE_INPUT;
    else process.env.CLAUDERIPPLE_COMMAND_CODE_INPUT = prev;
  });

  const mod = (await import("../src/providers/command-code/mod.ts")).default;
  let readyOut: unknown;
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string) => { readyOut = JSON.parse(String(chunk)); return true; }) as typeof process.stdout.write;
  t.after(() => { process.stdout.write = origWrite; });

  const added: string[] = [];
  let hooks: { onSessionStart: () => void; beforeModelRequest: () => void } | undefined;
  mod({
    addTool: (entry) => added.push(entry.schema.name),
    setActiveTools: () => {},
    getActiveTools: () => added,
    hooks: (h) => { hooks = h; },
  });
  hooks!.onSessionStart();
  hooks!.beforeModelRequest();
  assert.deepEqual(readyOut, { type: "clauderipple_ready", tools: ["ripple_bash"] });
  assert.equal(fsSync.existsSync(inputFile), false);
});

test("Command Code default Provider API routes /messages & /chat/completions with Studio key only", async (t) => {
  const savedKey = process.env.COMMAND_CODE_API_KEY;
  delete process.env.COMMAND_CODE_API_KEY;
  t.after(() => { if (savedKey !== undefined) process.env.COMMAND_CODE_API_KEY = savedKey; });

  const home = await mkdtemp(join(tmpdir(), "clauderipple-cc-provider-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  // Write a distractor CLI auth key and enable ZDR; Provider API must NOT read auth.json!
  await writeFile(join(home, "auth.json"), JSON.stringify({ apiKey: "cli_key_must_not_be_sent" }));
  await writeFile(join(home, "zero-data-retention.json"), JSON.stringify({ enabled: true }));

  const requests: { url: string; auth: string | undefined; zdr: string | undefined; body: Record<string, unknown> }[] = [];
  const upstream = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => { body += c; });
    req.on("end", () => {
      requests.push({
        url: req.url!,
        auth: req.headers.authorization,
        zdr: req.headers["x-cmd-zdr"] as string | undefined,
        body: body ? JSON.parse(body) as Record<string, unknown> : {},
      });
      if (req.url === "/provider/v1/models") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          data: [
            { id: "claude-sonnet-4-6", supported_endpoints: ["/messages"] },
            { id: "gpt-5.4", supported_endpoints: ["/chat/completions", "/responses"] },
          ],
        }));
        return;
      }
      if (req.url === "/provider/v1/messages") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_cc_1", usage: { input_tokens: 12, cache_creation_input_tokens: 9 } } })}\n\n`);
        res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "claude ok" } })}\n\n`);
        res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`);
        res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "stop_sequence", stop_sequence: "</block>" }, usage: { output_tokens: 4 } })}\n\n`);
        res.end(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "gpt ok" } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 3 } })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });
  const up = upstream.address();
  assert(up && typeof up !== "string");

  const cfg = {
    type: "command-code" as const,
    apiKey: "cmd_studio_secret",
    url: `http://127.0.0.1:${up.port}`,
    models: [
      { id: "claude-sonnet-4-6", wire: "anthropic" as const, effortLevels: ["low", "high", "max"] },
      { id: "gpt-5.4", wire: "chat" as const, effortLevels: ["low", "high"] },
    ],
  };

  // Validate config helpers (`providerFor` and `validate`).
  assert.equal(providerFor(cfg, "claude-sonnet-4-6").type, "command-code");
  assert.deepEqual(validate({ ...DEFAULTS, providers: { cc: cfg }, routes: {}, direct: [] }), []);
  assert.ok(validate({ ...DEFAULTS, providers: { cc: { ...cfg, apiKey: "bad\nkey" } }, routes: {}, direct: [] }).some((e) => /apiKey/.test(e)));
  assert.ok(validate({ ...DEFAULTS, providers: { cc: { ...cfg, models: [{ id: "m", wire: "google" }] } }, routes: {}, direct: [] }).length > 0);

  // Probe discovers wires & validates key without reading auth.json.
  const probe = await probeCommandCodeProvider({ url: cfg.url, apiKey: cfg.apiKey, home });
  assert.equal(probe.ok, true);
  assert.equal(probe.models.find((m) => m.id === "claude-sonnet-4-6")?.wire, "anthropic");
  assert.equal(probe.models.find((m) => m.id === "gpt-5.4")?.wire, "chat");

  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => { body += c; });
    req.on("end", () => {
      const parsed = JSON.parse(body) as AnthropicRequest;
      void handleCommandCodeProvider(req, res, req.url!, parsed, parsed.model, "command-code", cfg, new Logger(null, 1e6, 1, false), "turn", { home });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const addr = server.address();
  assert(addr && typeof addr !== "string");

  // Unconfigured key fails closed with 401 and ignores ~/.commandcode/auth.json!
  const noKeyRes = await (async () => {
    const bareServer = http.createServer((req, res) => {
      let b = "";
      req.setEncoding("utf8");
      req.on("data", (c: string) => { b += c; });
      req.on("end", () => {
        const parsed = JSON.parse(b) as AnthropicRequest;
        void handleCommandCode(req, res, req.url!, parsed, parsed.model, "command-code", { type: "command-code", url: cfg.url }, new Logger(null, 1e6, 1, false), "turn");
      });
    });
    await new Promise<void>((r) => bareServer.listen(0, "127.0.0.1", r));
    try {
      const a = bareServer.address();
      assert(a && typeof a !== "string");
      return await fetch(`http://127.0.0.1:${a.port}/v1/messages`, {
        method: "POST",
        body: JSON.stringify({ model: "gpt-5.4", messages: [{ role: "user", content: "hi" }] }),
      });
    } finally {
      bareServer.close();
      bareServer.closeAllConnections();
    }
  })();
  assert.equal(noKeyRes.status, 401);

  // Anthropic model routes to /provider/v1/messages with Studio key, ZDR, and stop_sequences preserved.
  const claudeRes = await fetch(`http://127.0.0.1:${addr.port}/v1/messages`, {
    method: "POST",
    body: JSON.stringify({
      model: "claude-sonnet-4-6",
      stream: true,
      stop_sequences: ["</block>"],
      messages: [
        { role: "assistant", content: [{ type: "thinking", thinking: "unsigned", signature: "" }, { type: "text", text: "prev" }] },
        { role: "user", content: "hi" },
      ],
    }),
  });
  const claudeSse = await claudeRes.text();
  assert.match(claudeSse, /claude ok/);
  assert.match(claudeSse, /message_stop/);
  const msgReq = requests.filter((r) => r.url === "/provider/v1/messages").at(-1)!;
  assert.equal(msgReq.auth, "Bearer cmd_studio_secret");
  assert.equal(msgReq.zdr, "1");
  assert.deepEqual(msgReq.body.stop_sequences, ["</block>"]);

  // Chat model routes to /provider/v1/chat/completions with Studio key and ZDR.
  const gptRes = await fetch(`http://127.0.0.1:${addr.port}/v1/messages`, {
    method: "POST",
    body: JSON.stringify({ model: "gpt-5.4", stream: true, stop_sequences: ["</block>"], messages: [{ role: "user", content: "hi" }] }),
  });
  const gptSse = await gptRes.text();
  assert.match(gptSse, /gpt ok/);
  const chatReq = requests.filter((r) => r.url === "/provider/v1/chat/completions").at(-1)!;
  assert.equal(chatReq.auth, "Bearer cmd_studio_secret");
  assert.equal(chatReq.zdr, "1");
  assert.deepEqual(chatReq.body.stop, ["</block>"]);
});

test("Command Code Provider API enforces stop_sequences for a Responses model", async (t) => {
  const savedKey = process.env.COMMAND_CODE_API_KEY;
  delete process.env.COMMAND_CODE_API_KEY;
  t.after(() => { if (savedKey !== undefined) process.env.COMMAND_CODE_API_KEY = savedKey; });
  const home = await mkdtemp(join(tmpdir(), "clauderipple-cc-responses-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const bodies: Record<string, unknown>[] = [];
  const upstream = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => { body += c; });
    req.on("end", () => {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      bodies.push(parsed);
      const input = JSON.stringify(parsed.input);
      const annotation = { type: "response.output_text.annotation.added", item_id: "msg_1", output_index: 0, content_index: 0, annotation_index: 0, annotation: { type: "url_citation", url: "https://example.com" } };
      const deltas: (string | Record<string, unknown>)[] = input.includes("split") ? ["a</bl", "x"]
        : input.includes("annotated") ? ["keep</bl", annotation, "ock>tail"]
        : ["keep</bl", "ock>tail"];
      const send = (data: Record<string, unknown>) => res.write(`data: ${JSON.stringify(data)}\n\n`);
      res.writeHead(200, { "content-type": "text/event-stream" });
      send({ type: "response.output_item.added", output_index: 0, item: { id: "msg_1", type: "message" } });
      for (const delta of deltas) send(typeof delta === "string" ? { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, delta } : delta);
      // A silent upstream: past the stop it neither completes nor closes.
      if (input.includes("silent")) return;
      send({ type: "response.output_item.done", output_index: 0, item: { id: "msg_1", type: "message" } });
      send({ type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 4 } } });
      res.end();
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });
  const up = upstream.address();
  assert(up && typeof up !== "string");
  const cfg = { type: "command-code" as const, apiKey: "cmd_studio_secret", url: `http://127.0.0.1:${up.port}`, models: [{ id: "gpt-5.4-pro", wire: "responses" as const }] };

  const outcomes: Awaited<ReturnType<typeof handleCommandCodeProvider>>[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => { body += c; });
    req.on("end", () => {
      void handleCommandCodeProvider(req, res, req.url!, JSON.parse(body) as AnthropicRequest, "gpt-5.4-pro", "command-code", cfg, new Logger(null, 1e6, 1, false), "turn", { home })
        .then((outcome) => outcomes.push(outcome));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const ask = (content: string, stream: boolean) => fetch(`http://127.0.0.1:${addr.port}/v1/messages`, {
    method: "POST",
    body: JSON.stringify({ model: "gpt-5.4-pro", stream, stop_sequences: ["</block>"], messages: [{ role: "user", content }] }),
  });

  const sse = await (await ask("hi", true)).text();
  const text = sse.split("\n\n").flatMap((frame) => {
    const line = frame.split("\n").find((l) => l.startsWith("data:"));
    const parsed = line ? JSON.parse(line.slice(5)) as { type?: string; delta?: { type?: string; text?: string } } : {};
    return parsed.type === "content_block_delta" && parsed.delta?.type === "text_delta" ? [parsed.delta.text ?? ""] : [];
  }).join("");
  assert.equal(text, "keep");
  assert.match(sse, /"stop_reason":"stop_sequence"/);
  assert.match(sse, /"stop_sequence":"<\/block>"/);
  assert.equal("stop" in bodies[0]!, false);
  // The stream is read on past the stop to response.completed, so the turn's usage is recorded and sent.
  assert.match(sse, /"usage":\{"input_tokens":10,"output_tokens":4/);
  assert.deepEqual(outcomes[0]!.usage, { input: 10, cached: 0, output: 4 });

  // A partial match that never completes is handed over whole when the item ends.
  const whole = await (await ask("split", false)).json() as { content: { text: string }[]; stop_reason: string; stop_sequence: string | null };
  assert.deepEqual(whole.content.map((block) => block.text), ["a</blx"]);
  assert.equal(whole.stop_reason, "end_turn");
  assert.equal(whole.stop_sequence, null);

  // An annotation event between the two halves of the delimiter is metadata: the split is still found.
  const annotated = await (await ask("annotated", false)).json() as { content: { text: string }[]; stop_reason: string; stop_sequence: string | null };
  assert.deepEqual(annotated.content.map((block) => block.text), ["keep"]);
  assert.equal(annotated.stop_reason, "stop_sequence");
  assert.equal(annotated.stop_sequence, "</block>");

  // An upstream that goes silent after the match is waited on for the usage only for the grace period.
  const savedGrace = STOP_USAGE_GRACE.ms;
  STOP_USAGE_GRACE.ms = 150;
  t.after(() => { STOP_USAGE_GRACE.ms = savedGrace; });
  const started = Date.now();
  const silentSse = await (await ask("silent", true)).text();
  assert(Date.now() - started < 3000, "the client was kept waiting on the silent upstream");
  assert.match(silentSse, /"stop_reason":"stop_sequence"/);
  assert.match(silentSse, /event: message_stop/);
  assert.doesNotMatch(silentSse, /event: error/);
  assert.equal(outcomes.at(-1)!.status, 200);
});

test("Command Code failover: Proxy records outcomes so a 429 primary falls back on the next turn", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "clauderipple-cc-proxy-failover-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const ca = createCa({ cn: "clauderipple test" });
  fsSync.writeFileSync(join(home, "ca.pem"), ca.certPem);
  fsSync.writeFileSync(join(home, "ca.key"), ca.keyPem);

  let ccCalls = 0;
  const ccUp = http.createServer((_req, res) => {
    ccCalls++;
    res.writeHead(429, { "content-type": "application/json", "retry-after": "60" });
    res.end(JSON.stringify({ error: { message: "quota exceeded" } }));
  });
  let fbCalls = 0;
  const fbUp = http.createServer((_req, res) => {
    fbCalls++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "fallback answered" } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((r) => ccUp.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => fbUp.listen(0, "127.0.0.1", r));
  t.after(() => { ccUp.close(); ccUp.closeAllConnections(); fbUp.close(); fbUp.closeAllConnections(); });
  const ccPort = (ccUp.address() as net.AddressInfo).port;
  const fbPort = (fbUp.address() as net.AddressInfo).port;

  const probe = net.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const proxyPort = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));

  const cfg: Config = {
    ...DEFAULTS,
    listen: { host: "127.0.0.1", port: proxyPort },
    providers: {
      cc: { type: "command-code", apiKey: "cmd_test", url: `http://127.0.0.1:${ccPort}`, models: [{ id: "gpt-5.4", wire: "chat" }] },
      fb: { type: "openai-compatible", url: `http://127.0.0.1:${fbPort}/v1`, headers: { authorization: "Bearer fb" }, models: [{ id: "fb-model" }] },
    },
    routes: {
      "claude-opus-4-8": {
        provider: "cc",
        model: "gpt-5.4",
        fallbacks: [{ provider: "fb", model: "fb-model" }],
      },
    },
    direct: [],
  };
  const proxy = new Proxy({
    config: () => cfg,
    log: new Logger(join(home, "router.log"), 1e6, 1, false),
    certs: new CertStore(home),
    health: new UpstreamHealth(() => 100, () => {}),
    home,
    requests: new RequestLog(join(home, "requests.jsonl")),
    claudeCodeCredentialReaders: { keychain: () => null, credentialsFile: () => null },
  });
  await proxy.listen();
  t.after(() => { proxy.close(); });

  const sendTurn = async () => {
    const sock = net.connect(proxyPort, "127.0.0.1");
    await new Promise<void>((r) => sock.once("connect", () => r()));
    sock.write("CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n");
    await new Promise<void>((r) => sock.once("data", () => r()));
    const secure = tls.connect({ socket: sock, servername: "api.anthropic.com", ca: ca.certPem });
    await new Promise<void>((r) => secure.once("secureConnect", () => r()));
    const body = JSON.stringify({ model: "claude-opus-4-8", max_tokens: 16, messages: [{ role: "user", content: "hi" }] });
    secure.write(`POST /v1/messages HTTP/1.1\r\nHost: api.anthropic.com\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
    const chunks: Buffer[] = [];
    for await (const chunk of secure) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  };

  const first = await sendTurn();
  assert.match(first, /HTTP\/1\.1 429/);
  assert.equal(ccCalls, 1);

  const second = await sendTurn();
  assert.match(second, /HTTP\/1\.1 200/);
  assert.match(second, /fallback answered/);
  assert.equal(ccCalls, 1);
  assert.equal(fbCalls, 1);
});
