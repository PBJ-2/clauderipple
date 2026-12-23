#!/usr/bin/env node
// Scripted ACP agent. Two modes:
// - with `--agent` (the retired Google `antigravity-acp` route, proxy-google.test.ts): runs from the
//   route's isolated workspace with its custom agent file;
// - plain `agy acp` (the Antigravity agent, proxy-antigravity-agent.test.ts): runs in the session's
//   own folder, keeps its sessions in $RIPPLE_TEST_AGY_STATE so another process can resume them, and
//   logs every call there (`log.jsonl`). The prompt's last line picks a scenario (see `plainAgent`).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

// A file:// URL as agy writes it: `file:///C:/Users/me/a.md` on Windows (never `file://C:\Users\me\a.md`), `file:///tmp/a.md` elsewhere.
const fileUrl = (file) => `file://${/^[A-Za-z]:/.test(file) ? "/" : ""}${file.replace(/\\/g, "/")}`;

if (!process.argv.includes("--agent")) {
  await plainAgent();
  process.exit(0);
}

const reply = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
const sessionId = process.cwd().split(/[\\/]/).at(-1);
let opened;
function chunk(text) {
  console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } }));
}
let mcp, pending, parallel;
// RIPPLE_TEST_AGY_WINDOWS="report": a selector like agy's, which reports the selected model's context
// window as a usage_update after session/new and after a switch that changes it (never for an
// unchanged size). "silent": the same selector with no report at all (an older agy).
const windows = process.env.RIPPLE_TEST_AGY_WINDOWS;
const sizes = { "gemini-4-neon": 1048576, "gemini-4-hydrogen": 1048576, "claude-opus-5-5": 1000000, "claude-sonnet-5-5": 1000000, mystery: 777000 };
const configOptions = windows
  ? [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon", options: Object.keys(sizes).map(value => ({ value, name: value })) }]
  : [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "initial", options: [{ value: "gemini-acp", name: "Test Gemini" }, { value: "gemini-acp-2", name: "Test Gemini 2" }] }];
let selectedModel = "initial";
let reportedSize;
function reportWindow(model) {
  if (windows !== "report" || sizes[model] === reportedSize) return;
  reportedSize = sizes[model];
  console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "usage_update", used: 0, size: reportedSize } } }));
}
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  switch (method) {
    case "initialize":
      assert.deepEqual(params.clientCapabilities, {});
      // A CLI that stalls on startup: hold the handshake while the test's marker file exists.
      while (process.env.RIPPLE_TEST_AGY_STALL && fs.existsSync(process.env.RIPPLE_TEST_AGY_STALL)) await new Promise(r => setTimeout(r, 25));
      reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } });
      break;
    case "session/new":
      assert.equal(fs.realpathSync(params.cwd), process.cwd());
      assert.match(fs.readFileSync(".agents/agents/clauderipple/agent.md", "utf8"), /tools: \[send_message\]/);
      if (process.env.RIPPLE_TEST_AGY_REQUIRE_LOGIN === "1") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required" } }));
        break;
      }
      opened = "new";
      mcp = params.mcpServers[0];
      reply(id, { sessionId, configOptions });
      reportWindow("gemini-4-neon");
      break;
    case "session/load":
    case "session/resume":
      assert.equal(params.sessionId, sessionId);
      if (method === "session/load" && fs.existsSync("resume-only")) {
        fs.unlinkSync("resume-only");
        console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Load unavailable" } }));
      } else if (fs.existsSync("unrecoverable")) {
        console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32002, message: "Session not found" } }));
      } else {
        opened = method === "session/load" ? "loaded" : "resumed";
        if (opened === "loaded") chunk("replayed history must be ignored");
        reply(id, { configOptions });
      }
      break;
    case "session/set_config_option":
      assert.ok(windows ? params.value in sizes : ["gemini-acp", "gemini-acp-2"].includes(params.value));
      selectedModel = params.value;
      reply(id, { configOptions: [] });
      reportWindow(params.value);
      break;
    case "session/prompt":
      const scenario = params.prompt.at(-1)?.text;
      if (scenario?.startsWith("history ")) {
        chunk(JSON.stringify({ sessionId, opened, prompts: params.prompt.filter(p => p.text === "User:").length, corrected: params.prompt.some(p => p.text === "history correction") }));
        if (scenario === "history disconnect") fs.writeFileSync("resume-only", "");
        if (scenario === "history lose") fs.writeFileSync("unrecoverable", "");
        reply(id, { stopReason: "end_turn" });
        if (["history disconnect", "history lose"].includes(scenario)) process.stdout.write("", () => process.exit(0));
        break;
      }
      if (scenario === "stop" || scenario === "budget") {
        chunk("answer</bl");
        chunk("ock>EXTRA");
        // Never finish: a local stop has to release the session itself.
        break;
      }
      if (scenario === "slow quota") {
        // agy says nothing for a while, then reports the quota refusal.
        setTimeout(() => console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: "RESOURCE_EXHAUSTED", data: {
          reason: "QUOTA_EXHAUSTED", details: [{ retryDelay: "180s" }],
        } } })), 400);
        break;
      }
      if (scenario === "gave up" || scenario === "notice then text") {
        // agy 1.5.26 after its own retries: the refusal as one message chunk, then end_turn.
        chunk("\n⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota)");
        if (scenario === "notice then text") chunk(" and more");
        reply(id, { stopReason: "end_turn" });
        break;
      }
      if (scenario === "ladder") {
        // Only the first model gets agy's give-up notice; its sibling answers.
        if (selectedModel === "gemini-acp") chunk("\n⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota)");
        else chunk("second rung answered");
        reply(id, { stopReason: "end_turn" });
        break;
      }
      if (scenario === "notice with summary") {
        // One chunk that opens like the notice and goes on: a model reply, not agy giving up.
        chunk("⚠ RESOURCE_EXHAUSTED (code 429): x\nHere is the summary...");
        reply(id, { stopReason: "end_turn" });
        break;
      }
      if (scenario === "quota" || scenario === "rate") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: "RESOURCE_EXHAUSTED", data: {
          reason: scenario === "quota" ? "QUOTA_EXHAUSTED" : "RATE_LIMIT_EXCEEDED", details: [{ retryDelay: "180s" }],
        } } }));
        break;
      }
      if (scenario === "slow") {
        // Keep streaming for ~800 ms, then finish the reply.
        chunk("first ");
        let ticks = 0;
        const timer = setInterval(() => {
          if (++ticks < 16) return chunk(".");
          clearInterval(timer);
          chunk("second");
          reply(id, { stopReason: "end_turn" });
        }, 50);
        break;
      }
      if (scenario === "env") {
        chunk(JSON.stringify(Object.keys(process.env)));
        reply(id, { stopReason: "end_turn" });
        break;
      }
      if (scenario === "login") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required" } }));
        break;
      }
      if (["refusal", "drop", "complete", "max_tokens", "partial-stop"].includes(scenario)) {
        chunk(scenario === "partial-stop" ? "text</bl" : "partial");
        if (scenario !== "drop") reply(id, { stopReason: ["complete", "partial-stop"].includes(scenario) ? "end_turn" : scenario, usage: { cachedWriteTokens: 6 } });
        if (scenario === "drop" || scenario === "complete") process.stdout.write("", () => process.exit(1));
        break;
      }
      if (mcp) {
        pending = id;
        parallel = scenario === "parallel lookup";
        console.log(JSON.stringify({ jsonrpc: "2.0", id: 500, method: "session/request_permission", params: { sessionId, toolCall: { toolCallId: "test", title: "Run a shell command" }, options: [{ optionId: "yes", kind: "allow_once", name: "Allow" }] } }));
      } else {
        assert.match(JSON.stringify(params.prompt), /from-client/);
        chunk("done");
        reply(id, { stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 2 } });
      }
      break;
    default:
      assert.equal(id, 500);
      assert.ok(pending !== undefined);
      assert.equal(result.outcome.outcome, "cancelled");
      const rpc = (method, params = {}) => fetch(mcp.url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      const { result: { tools } } = await (await rpc("tools/list")).json();
      assert.deepEqual(tools.map(t => t.name), ["Lookup"]);
      if (parallel) {
        const results = await Promise.all(["left", "right"].map(async key => {
          const response = await (await rpc("tools/call", { name: "Lookup", arguments: { key } })).json();
          return [key, response.result];
        }));
        for (const [key, value] of results) {
          assert.equal(value.content[0].text, key);
          assert.equal(value.isError, key === "left");
        }
        chunk("both tools completed");
        reply(pending, { stopReason: "end_turn" });
        break;
      }
      const response = await (await rpc("tools/call", { name: "Lookup", arguments: { key: "abc" } })).json();
      if (response.result.content[0].text === "long") {
        // Longer than the client's max_tokens: the router's own cutoff stops the reply first.
        chunk("a long answer that runs past the budget");
        reply(pending, { stopReason: "end_turn" });
        break;
      }
      if (response.result.content[0].text === "limit") {
        chunk("cut short");
        reply(pending, { stopReason: "max_tokens" });
        break;
      }
      assert.equal(response.result.content[0].text, "from-client");
      chunk("done in original prompt");
      reply(pending, { stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 2 } });
  }
}

// ---- Plain `agy acp`: the Antigravity agent ------------------------------------------------------
//
// Shapes as agy 1.5.26 sends them: `session/new` → `{sessionId, configOptions:[model, thought_level,
// mode], modes}` then `usage_update {used, size}`; a restore resets model, thought level and mode to
// the defaults; `tool_call` / `tool_call_update` / `session/request_permission` / `usage_update` during
// a prompt; `session/cancel` is a notification the running prompt answers with `cancelled`.
// Scenarios, by the prompt's last line: "tool", "tool fail", "permission", "tool then quota",
// "quota", "model quota", "rate", "gave up", "neon gives up", "slow", "stuck", "silent", "crash",
// "plan steps", "usage", "calls", "calls live", "calls two models", "calls partial", "calls garbage", "calls cancelled",
// "ask", "ask twice", "ask many", "ask generic", "ask then crash", "ask slowly" (agy's question: `elicitation/create` when the client advertises it);
// "task list", "task list then ask", "task list then build", "list then ask" (agy's `update_steps` list as it works, paced);
// "plan card", "Revise the plan." (agy's plan step: its plan written into $RIPPLE_TEST_AGY_BRAIN, then end_turn);
// anything else answers one JSON line describing the session (`info`).
//
// With $RIPPLE_TEST_AGY_CONVERSATIONS set, each session also keeps a conversation database there as
// agy 1.5.27 does (`<session id>.db`: `steps` with a user-input row per prompt and one finished
// step_type 15 row per model call, its usage in protobuf `metadata`; `gen_metadata` naming the model).
// The bytes are synthesized here in the measured shape; no real conversation is copied.
// (Function declarations: the agent above starts before this part of the module is evaluated.)

function varint(n) {
  const out = [];
  let v = n;
  while (v >= 128) { out.push((v % 128) | 128); v = Math.floor(v / 128); }
  out.push(v);
  return out;
}
function field(n, value) {
  return typeof value === "number"
    ? [...varint(n * 8), ...varint(value)]
    : [...varint(n * 8 + 2), ...varint(value.length), ...value];
}
function proto(...fields) {
  return Uint8Array.from(fields.flat());
}
function stamp(ms) {
  return proto(field(1, Math.floor(ms / 1000)), field(2, (ms % 1000) * 1_000_000));
}
/** One finished model call's `steps.metadata`: start, end, usage (output = answer + thoughts) and its indexes. */
function stepMetadata({ step, gen, input, cached, answer, thoughts, startMs, endMs, output = answer + thoughts }) {
  return proto(
    field(1, stamp(startMs)), field(7, stamp(endMs)),
    field(9, proto(field(1, 1532), ...(input ? [field(2, input)] : []), field(3, output), ...(cached ? [field(5, cached)] : []), field(9, answer), field(10, thoughts))),
    field(20, proto(field(2, step), ...(gen ? [field(3, gen)] : []))),
  );
}
function genData(model) {
  return proto(field(1, proto(field(3, 1532), field(19, Uint8Array.from(Buffer.from(model))))));
}

async function conversationDb(id) {
  const dir = process.env.RIPPLE_TEST_AGY_CONVERSATIONS;
  if (!dir) return undefined;
  const { DatabaseSync } = await import("node:sqlite");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.db`);
  const use = (work) => {
    const db = new DatabaseSync(file);
    try {
      db.exec("PRAGMA journal_mode=WAL");
      db.exec("CREATE TABLE IF NOT EXISTS steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, metadata blob, step_payload blob, PRIMARY KEY (idx))");
      db.exec("CREATE TABLE IF NOT EXISTS gen_metadata (idx integer, data blob, size integer NOT NULL DEFAULT 0, PRIMARY KEY (idx))");
      return work(db);
    } finally {
      db.close();
    }
  };
  use(() => {});
  const next = (db, table) => (db.prepare(`SELECT MAX(idx) AS top FROM ${table}`).get().top ?? -1) + 1;
  return {
    userInput: () => use((db) => db.prepare("INSERT INTO steps (idx, step_type, status) VALUES (?, 14, 3)").run(next(db, "steps"))),
    /** One finished call; `metadata(step, gen, start, end)` replaces the measured bytes (a broken row). */
    call: ({ model, input = 0, cached = 0, answer = 0, thoughts = 0, ms = 400, metadata, status = 3 }) => use((db) => {
      const step = next(db, "steps");
      const gen = next(db, "gen_metadata");
      const endMs = Date.now();
      db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(gen, genData(model));
      db.prepare("INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, ?, ?)").run(step, status,
        metadata ? metadata(step, gen, endMs - ms, endMs) : stepMetadata({ step, gen, input, cached, answer, thoughts, startMs: endMs - ms, endMs }));
    }),
    /** A call still running: agy writes its row before it finishes. */
    running: () => use((db) => db.prepare("INSERT INTO steps (idx, step_type, status) VALUES (?, 15, 2)").run(next(db, "steps"))),
    /**
     * agy's `/compact` done: a finished step_type 23 whose payload holds, under field 30, the summary
     * (30.5) and the requests agy keeps (30.30, each {1: text}), as agy 1.5.27 writes it (measured
     * 2026-12-10; the summary's own text is synthesized here).
     */
    compaction: ({ summary, requests }) => use((db) => {
      const step = next(db, "steps");
      const text = (value) => Uint8Array.from(Buffer.from(value, "utf8"));
      const payload = proto(field(1, 23), field(30, proto(field(5, text(summary)), field(12, step), ...requests.map((request) => field(30, proto(field(1, text(request))))))));
      db.prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 23, 3, ?)").run(step, payload);
    }),
  };
}

async function plainAgent() {
  const state = process.env.RIPPLE_TEST_AGY_STATE;
  if (!state) throw new Error("RIPPLE_TEST_AGY_STATE is not set");
  fs.mkdirSync(path.join(state, "sessions"), { recursive: true });
  const log = (entry) => fs.appendFileSync(path.join(state, "log.jsonl"), JSON.stringify({ pid: process.pid, ...entry }) + "\n");
  const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const answer = (id, result) => send({ id, result });
  const fail = (id, error) => send({ id, error });
  // RIPPLE_TEST_AGY_ORCHESTRATORS: agy 1.5.28 also lists three Orchestrator models (no thought levels),
  // which the probe leaves out (model-policy.ts); "first" lists them before the others, and
  // RIPPLE_TEST_AGY_DEFAULT_MODEL makes one of them the model a new session opens on.
  const orchestrators = { "gemini-pro-orchestrator": 1048576, "gemini-pro-orchestrator-neon": 1048576, "gemini-pro-orchestrator-argon": 1048576 };
  const plain = { "gemini-4-neon": 1048576, "gemini-4-hydrogen": 1048576, "claude-opus-5-5": 1000000 };
  const withOrchestrators = process.env.RIPPLE_TEST_AGY_ORCHESTRATORS;
  const sizes = withOrchestrators === "first" ? { ...orchestrators, ...plain } : withOrchestrators ? { ...plain, ...orchestrators } : plain;
  const levels = (model) => (model.includes("orchestrator") ? [] : model.startsWith("claude") ? ["low", "medium", "high"] : ["low", "medium", "high", "xhigh"]);
  const file = (id) => path.join(state, "sessions", `${id}.json`);
  // The CLI's arguments. Started as `agy.exe` (a copy of node.exe preloading this file, fake-agy.ts),
  // node has resolved the first one ("acp") against the cwd into argv[1].
  const argv = process.env.RIPPLE_TEST_AGY_NODE_EXE ? [path.basename(process.argv[1] ?? ""), ...process.argv.slice(2)] : process.argv.slice(2);
  // "linger": a process slow to go (it ignores SIGTERM and outlives its input, until SIGKILL), and each start
  // logs which earlier agy processes of this test still run (`othersAlive`).
  if (fs.existsSync(path.join(state, "linger"))) {
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 60_000);
    const earlier = fs.existsSync(path.join(state, "log.jsonl")) ? fs.readFileSync(path.join(state, "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((e) => e.event === "start").map((e) => e.pid) : [];
    const othersAlive = earlier.filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });
    log({ event: "start", argv, cwd: process.cwd(), othersAlive });
  } else log({ event: "start", argv, cwd: process.cwd() });
  // `acp`, and only the router's own folders with `--add-dir`: its guard folder (guard.ts, `guard` for a
  // process with the worker tools, `guard-solo` for one without) holding its hook file, then the folder
  // of the person's Claude skills (skills.ts) holding `.agents/skills`.
  const args = argv;
  const addDirs = [];
  let flagsOk = args[0] === "acp";
  for (let i = 1; i < args.length; i += 2) {
    if (args[i] !== "--add-dir" || args[i + 1] === undefined) { flagsOk = false; break; }
    addDirs.push(args[i + 1]);
  }
  const guardOk = (dir) => /[\\/]antigravity-agent[\\/]guard(-solo)?$/.test(dir) && fs.existsSync(path.join(dir, ".agents", "hooks.json"));
  const skillsOk = (dir) => /[\\/]antigravity-agent[\\/]skills[\\/][0-9a-f]{16}$/.test(dir) && fs.existsSync(path.join(dir, ".agents", "skills"));
  const orderOk = addDirs.every((dir, i) => (i === 0 && guardOk(dir)) || (skillsOk(dir) && i === addDirs.length - 1)) && addDirs.length <= 2;
  if (!flagsOk || !orderOk) log({ violation: `flags ${args.join(" ")}` });

  let current; // { id, cwd, model, effort, mode, prompts, opened }
  const save = () => fs.writeFileSync(file(current.id), JSON.stringify({ cwd: current.cwd, prompts: current.prompts }));
  const options = () => [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: current.model, options: Object.keys(sizes).map((value) => ({ value, name: value })) },
    { id: "thought_level", name: "Thinking Level", category: "thought_level", type: "select", currentValue: current.effort, options: levels(current.model).map((value) => ({ value, name: value })) },
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: current.mode, options: ["default", "accept-edits", "auto", "plan"].map((value) => ({ value, name: value })) },
  ];
  const modes = () => ({ currentModeId: current.mode, availableModes: ["default", "accept-edits", "auto", "plan"].map((id) => ({ id, name: id })) });
  const update = (body) => send({ method: "session/update", params: { sessionId: current.id, update: body } });
  const chunk = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text }, messageId: `step-${current.prompts.length * 2 - 1}` });
  const thought = (text) => update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
  const fresh = (id, cwd, opened, prompts = [], mcpServers = []) => {
    current = { id, cwd, model: process.env.RIPPLE_TEST_AGY_DEFAULT_MODEL ?? "gemini-4-neon", effort: "high", mode: "default", prompts, opened, mcpServers };
  };
  let running; // { id, scenario, cancelled }
  const permissions = new Map();
  let nextRequest = 900;
  /** The client advertised `elicitation.form`: `ask_question` goes out as `elicitation/create` (agy 1.5.27). */
  let elicitation = false;

  for await (const line of readline.createInterface({ input: process.stdin })) {
    const message = JSON.parse(line);
    const { id, method, params } = message;
    if (method === undefined && permissions.has(id)) {
      const resolve = permissions.get(id);
      permissions.delete(id);
      resolve(message.result);
      continue;
    }
    if (method !== "session/update") log({ method, ...(params?.sessionId ? { sessionId: params.sessionId } : {}), ...(params?.cwd ? { cwd: params.cwd } : {}), ...(params && "mcpServers" in params ? { mcpServers: params.mcpServers } : {}), ...(params?.value !== undefined ? { value: params.value } : {}), ...(params?.modeId ? { modeId: params.modeId } : {}) });
    if ((params?._meta !== undefined && method !== "session/fork") || params?.systemPrompt !== undefined) log({ violation: `${method} carried _meta or a system prompt` });
    switch (method) {
      case "initialize":
        elicitation = !!params?.clientCapabilities?.elicitation?.form;
        log({ capabilities: params?.clientCapabilities ?? null });
        answer(id, { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { resume: {}, close: {}, load: {} } } });
        break;
      case "session/new":
        if (process.env.RIPPLE_TEST_AGY_REQUIRE_LOGIN === "1") {
          fail(id, { code: -32000, message: "Authentication required" });
          break;
        }
        // A CLI that hangs while opening a session: never answers while the marker file exists.
        if (fs.existsSync(path.join(state, "stall-new"))) break;
        fresh(`s-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, params.cwd, "new", [], Array.isArray(params.mcpServers) ? params.mcpServers : []);
        current.db = await conversationDb(current.id);
        save();
        answer(id, { sessionId: current.id, configOptions: options(), modes: modes() });
        update({ sessionUpdate: "usage_update", used: 0, size: sizes[current.model] });
        break;
      case "session/fork": {
        const saved = JSON.parse(fs.readFileSync(file(params.sessionId), "utf8"));
        const turns = (Number(/^step-(\d+)$/.exec(params._meta?.jetbrains?.air?.fork?.messageId ?? "")?.[1]) + 1) / 2;
        if (fs.existsSync(path.join(state, "fork-unavailable")) || !(turns <= saved.prompts.length)) {
          fail(id, { code: -32602, message: "Failed to fork session" });
          break;
        }
        fresh(`${params.sessionId}-fork`, params.cwd, "forked", saved.prompts.slice(0, turns), params.mcpServers);
        save();
        answer(id, { sessionId: current.id, configOptions: options(), modes: modes() });
        break;
      }
      case "session/resume":
      case "session/load": {
        const saved = fs.existsSync(file(params.sessionId)) ? JSON.parse(fs.readFileSync(file(params.sessionId), "utf8")) : undefined;
        if (!saved || fs.existsSync(path.join(state, `lose-${params.sessionId}`))) {
          fail(id, { code: -32002, message: "Session not found" });
          break;
        }
        if (typeof params.cwd !== "string" || (method === "session/load" && !Array.isArray(params.mcpServers))) {
          log({ violation: `${method} without its contract fields` });
        }
        // A CLI that hangs while resuming: never answers while the marker file exists.
        if (method === "session/resume" && fs.existsSync(path.join(state, "stall-resume"))) break;
        // A CLI whose account is rate limited: it refuses to reopen the session (not "not found").
        if (fs.existsSync(path.join(state, "resume-rate-limited"))) {
          fail(id, { code: -32603, message: "RESOURCE_EXHAUSTED", data: { reason: "RATE_LIMIT_EXCEEDED" } });
          break;
        }
        if (method === "session/resume" && fs.existsSync(path.join(state, "resume-unavailable"))) {
          fail(id, { code: -32601, message: "Method not found" });
          break;
        }
        fresh(params.sessionId, params.cwd, method === "session/resume" ? "resumed" : "loaded", saved.prompts, Array.isArray(params.mcpServers) ? params.mcpServers : []);
        current.db = await conversationDb(current.id);
        if (method === "session/load") for (const old of saved.prompts) chunk(`replayed: ${old}`);
        answer(id, { configOptions: options(), modes: modes() });
        break;
      }
      case "session/set_config_option": {
        // A CLI that hangs on a model switch: never answers while the marker file exists.
        if (params.configId === "model" && fs.existsSync(path.join(state, "stall-switch"))) break;
        if (params.configId === "model") {
          current.model = params.value;
          if (!levels(current.model).includes(current.effort)) current.effort = "high";
        } else if (params.configId === "thought_level") current.effort = params.value;
        else if (params.configId === "mode") current.mode = params.value;
        answer(id, { configOptions: options() });
        update({ sessionUpdate: "config_option_update", configOptions: options() });
        if (params.configId === "model") update({ sessionUpdate: "usage_update", used: 0, size: sizes[current.model] });
        break;
      }
      case "session/set_mode":
        // agy exits as its mode is changed (once: the marker file goes), e.g. mid-turn after a card's result.
        if (fs.existsSync(path.join(state, "exit-on-set-mode"))) {
          fs.rmSync(path.join(state, "exit-on-set-mode"));
          process.stdout.write("", () => process.exit(1));
          break;
        }
        // agy without the OS terminal sandbox refuses `auto` (seen once in nine live probes, 2026-12-09).
        if (params.modeId === "auto" && fs.existsSync(path.join(state, "no-auto"))) {
          fail(id, { code: -32603, message: "Auto mode is not available: it needs the OS terminal sandbox, which could not be started" });
          break;
        }
        if (params.modeId === "plan" && fs.existsSync(path.join(state, "no-plan"))) {
          fail(id, { code: -32603, message: "Plan mode is not available right now" });
          break;
        }
        // agy asks before a command while a mode switch is still unanswered (once: the marker file goes): the
        // router decides it by the mode it asked for, before agy confirms the switch.
        if (fs.existsSync(path.join(state, "permission-on-set-mode"))) {
          fs.rmSync(path.join(state, "permission-on-set-mode"));
          const reqId = nextRequest++;
          const modeId = params.modeId;
          permissions.set(reqId, (res) => {
            log({ midSwitchPermission: res?.outcome?.outcome === "selected" ? res.outcome.optionId : "cancelled" });
            current.mode = modeId;
            answer(id, {});
            update({ sessionUpdate: "current_mode_update", currentModeId: current.mode });
          });
          send({ id: reqId, method: "session/request_permission", params: { sessionId: current.id, toolCall: { toolCallId: "mid1", title: "Run echo mid", kind: "execute", rawInput: { CommandLine: "echo mid" } },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
          break;
        }
        // agy "updates itself" while the router sets its mode (once: the marker file names the binary to touch).
        if (fs.existsSync(path.join(state, "replace-agy-on-set-mode"))) {
          const binary = fs.readFileSync(path.join(state, "replace-agy-on-set-mode"), "utf8");
          fs.rmSync(path.join(state, "replace-agy-on-set-mode"));
          const later = new Date(fs.statSync(binary).mtimeMs + 3_600_000);
          fs.utimesSync(binary, later, later);
        }
        current.mode = params.modeId;
        answer(id, {});
        update({ sessionUpdate: "current_mode_update", currentModeId: current.mode });
        break;
      case "session/close":
        answer(id, {});
        break;
      case "session/cancel":
        if (running?.scenario === "exit on cancel") {
          process.stdout.write("", () => process.exit(1));
          break;
        }
        // "edit on cancel": silent until the cancel, then an edit starts (one already allowed) before the prompt ends.
        if (running?.scenario === "edit on cancel") {
          update({ sessionUpdate: "tool_call", toolCallId: "ec1", title: "Edit a.ts", kind: "edit", status: "in_progress" });
          update({ sessionUpdate: "tool_call_update", toolCallId: "ec1", kind: "edit", status: "completed" });
        }
        // "steps on cancel": silent until the cancel, then agy's task list call starts and completes (its
        // completion naming no tool and no list, as agy 1.5.27's does), and a read: nothing that changes things.
        if (running?.scenario === "steps on cancel") {
          update({ sessionUpdate: "tool_call", toolCallId: "sc1", title: "Run update_steps", kind: "other", status: "pending", rawInput: { steps: [{ title: "Read the files", status: "in_progress" }], toolSummary: "Update the task list" } });
          update({ sessionUpdate: "tool_call_update", toolCallId: "sc1", status: "completed" });
          update({ sessionUpdate: "tool_call", toolCallId: "sc2", title: "Read a.ts", kind: "read", status: "in_progress" });
          update({ sessionUpdate: "tool_call_update", toolCallId: "sc2", status: "completed" });
        }
        if (running && running.scenario !== "stuck") {
          running.cancelled = true;
          answer(running.id, { stopReason: "cancelled" });
          running = undefined;
        }
        break;
      case "session/prompt": {
        const texts = params.prompt.filter((block) => block.type === "text").map((block) => block.text);
        const images = params.prompt.filter((block) => block.type === "image").length;
        const text = texts.join("\n");
        current.prompts.push(text);
        save();
        log({ prompt: text, images, model: current.model, effort: current.effort, mode: current.mode, sessionId: current.id });
        // agy exits as a prompt arrives, before it reports anything of it (once: the marker file goes).
        if (fs.existsSync(path.join(state, "exit-on-prompt"))) {
          fs.rmSync(path.join(state, "exit-on-prompt"));
          process.stdout.write("", () => process.exit(1));
          break;
        }
        // A second prompt while one runs is a steer, as agy 1.5.28 takes it (measured 2026-12-10): the
        // running prompt ends at once (`end_turn`, its usage so far) and the new one carries the turn on;
        // a cancel then ends the new one. With "reject-steer" agy refuses it instead, and the running
        // prompt ends on its own a moment later (after the milliseconds the file holds, else 200).
        if (running && running.id !== id) {
          const first = running;
          // Inside a tool call agy has out (a blocking MCP call, "delegate workers then steer"), agy takes
          // the steer at its next step: once that call returns, then as below.
          if (first.inTool) {
            log({ steerWaits: text });
            first.steerWaits = true;
            void first.inTool.then(() => {
              if (running !== first) return;
              running = undefined;
              answer(first.id, { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 1 } });
              log({ steered: text, images });
              running = { id, scenario: "steered" };
              chunk(`heard: ${text}`);
              if (first.afterSteer) {
                void first.afterSteer(id);
                return;
              }
              setTimeout(() => {
                if (running?.id !== id) return;
                running = undefined;
                answer(id, { stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 2 } });
              }, 50);
            });
            break;
          }
          if (fs.existsSync(path.join(state, "reject-steer"))) {
            const wait = Number(fs.readFileSync(path.join(state, "reject-steer"), "utf8")) || 200;
            log({ steerRejected: text });
            fail(id, { code: -32603, message: "Internal error: a prompt is already running" });
            setTimeout(() => {
              if (running !== first) return;
              running = undefined;
              chunk(" first prompt finished.");
              answer(first.id, { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 1 } });
            }, wait);
            break;
          }
          // "reject-steer-once" (once): agy refuses the steer while its running prompt has an answer it has not read
          // yet, in the words agy used on 2026-12-15 13:40:31, then speaks (it read the answer) and takes the next.
          if (fs.existsSync(path.join(state, "reject-steer-once"))) {
            fs.rmSync(path.join(state, "reject-steer-once"));
            log({ steerRejected: text });
            fail(id, { code: -32603, message: `Can't add this prompt to session ${current.id}: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again` });
            setTimeout(() => { if (running === first) chunk(" (answer read)"); }, 100);
            break;
          }
          // "reject-steer-late" (once): the running prompt ends first, then agy refuses the steer as busy
          // all the same (it had not let go of the first yet).
          if (fs.existsSync(path.join(state, "reject-steer-late"))) {
            fs.rmSync(path.join(state, "reject-steer-late"));
            running = undefined;
            answer(first.id, { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 1 } });
            log({ steerRejected: text });
            setTimeout(() => fail(id, { code: -32603, message: "Internal error: a prompt is already running" }), 50);
            break;
          }
          // "fail-steer": agy takes the steer (the running prompt ends), then fails it without a word
          // with an error that is not a busy refusal: the turn fails with the steer never had.
          if (fs.existsSync(path.join(state, "fail-steer"))) {
            fs.rmSync(path.join(state, "fail-steer"));
            running = undefined;
            answer(first.id, { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 1 } });
            log({ steerFailed: text });
            setTimeout(() => fail(id, { code: -32603, message: "Internal error: the steer failed" }), 50);
            break;
          }
          running = undefined;
          answer(first.id, { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 1 } });
          log({ steered: text, images });
          running = { id, scenario: "steered" };
          const words = text.trim().split("\n").at(-1).trim();
          if (words === "still working") {
            chunk("still working");
            break;
          }
          chunk(`heard: ${text}${images ? ` +${images} image(s)` : ""}`);
          setTimeout(() => {
            if (running?.id !== id) return;
            running = undefined;
            answer(id, { stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 2 } });
          }, 50);
          break;
        }
        if (fs.existsSync(path.join(state, "fail-next"))) {
          fs.rmSync(path.join(state, "fail-next"));
          log({ promptFailed: text });
          fail(id, { code: -32603, message: "Internal error: the prompt failed" });
          break;
        }
        // Delay only the throwaway transcript summary, not the waiting conversation or its /compact.
        if (text.startsWith("Conversation to summarize:") && fs.existsSync(path.join(state, "slow-summary"))) {
          await new Promise((resolve) => setTimeout(resolve, 650));
        }
        // `/compact <instructions>` is agy's /compact too.
        const scenario = /^\/compact\b/.test(text) ? "/compact" : text.trim().split("\n").at(-1).trim();
        running = { id, scenario };
        current.db?.userInput();
        const done = (usage) => {
          if (!running || running.id !== id) return;
          running = undefined;
          answer(id, { stopReason: "end_turn", ...(usage ? { usage } : {}) });
        };
        const info = () => JSON.stringify({
          sessionId: current.id, opened: current.opened, pid: process.pid, turns: current.prompts.length, model: current.model, effort: current.effort,
          mode: current.mode, replay: text.startsWith("Earlier in this conversation"), compaction: text.startsWith("Conversation to summarize:"), images,
          compacted: current.prompts.filter((prompt) => /^\/compact\b/.test(prompt)).length,
        });
        const LOCKED_PDF = "\n⚠ INVALID_ARGUMENT (code 400): Unable to process input: the file or media data is empty, corrupted, or malformed.";
        if (current.lockedPdf) {
          chunk(LOCKED_PDF);
          done();
          return;
        }
        switch (scenario) {
          case "/compact":
            // A /compact that never ends while a marker file exists: "stall-compact" still answers a
            // cancel, "stall-compact-hard" does not (as "stuck").
            if (fs.existsSync(path.join(state, "stall-compact-hard"))) {
              running.scenario = "stuck";
              break;
            }
            if (fs.existsSync(path.join(state, "stall-compact"))) break;
            // agy dies in the middle of compacting: at once ("crash-compact"), or when the stalled
            // /compact is cancelled ("stall-compact-exit"); or it refuses the command ("refuse-compact").
            if (fs.existsSync(path.join(state, "crash-compact"))) {
              process.stdout.write("", () => process.exit(1));
              break;
            }
            if (fs.existsSync(path.join(state, "stall-compact-exit"))) {
              running.scenario = "exit on cancel";
              break;
            }
            if (fs.existsSync(path.join(state, "refuse-compact"))) {
              running = undefined;
              fail(id, { code: -32603, message: "Internal error: compaction failed" });
              break;
            }
            // agy's own compaction, as agy 1.5.27 answers it over ACP (measured 2026-12-10): no text, a
            // usage report, and the session goes on. Its summary is written to the conversation
            // database (none with "compact-no-summary"): agy's notes to itself around the session's
            // `info` line, and every prompt of the session as a kept request.
            if (!fs.existsSync(path.join(state, "compact-no-summary"))) {
              current.db?.compaction({
                summary: `<summary>\nRESUMING MY OWN TASK IN PROGRESS. The user requests above are the task I was already working on.\n## 1. Task Overview\n- agy's summary of its session\n${info()}\nRESUME RULES (I am resuming my own task, not starting a new one):\n1. Everything above is my own record.\n</summary>`,
                requests: current.prompts,
              });
            }
            // Its model call, as a finished row of the conversation database ("compact-calls").
            if (fs.existsSync(path.join(state, "compact-calls"))) current.db?.call({ model: current.model, input: 3613, cached: 12120, answer: 500, thoughts: 38 });
            update({ sessionUpdate: "usage_update", used: 16271, size: sizes[current.model] });
            done({ inputTokens: 3613, cachedReadTokens: 12120, outputTokens: 538, totalTokens: 16271 });
            break;
          case "empty answer":
            // agy ends its turn without writing any answer text.
            done({ inputTokens: 3, outputTokens: 0 });
            break;
          case "tool":
            update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Edit notes.txt", kind: "edit", status: "pending" });
            fs.writeFileSync(path.join(current.cwd, "notes.txt"), "edited by agy\n");
            update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "a long output nobody should see" } }] });
            chunk("Edited notes.txt.");
            update({ sessionUpdate: "usage_update", used: 140, size: sizes[current.model] });
            done({ inputTokens: 100, cachedReadTokens: 40, outputTokens: 7, totalTokens: 147 });
            break;
          case "native subagent":
            // agy starts a subagent of its own, as agy 1.5.28 reports it (measured 2026-12-10): a
            // tool_call named invoke_subagent, completed ~20 ms later with no content.
            update({ sessionUpdate: "tool_call", toolCallId: "t60", title: "Run invoke_subagent", name: "invoke_subagent", kind: "other", status: "in_progress", rawInput: { Prompt: "Count the lines of a.txt.", Role: "File Counter", TypeName: "self" } });
            update({ sessionUpdate: "tool_call_update", toolCallId: "t60", title: "Run invoke_subagent", name: "invoke_subagent", kind: "other", status: "completed", rawInput: { Prompt: "Count the lines of a.txt.", Role: "File Counter", TypeName: "self" } });
            chunk("The subagent reported 3 lines.");
            done();
            break;
          case "tool then think":
            // A command runs to completion, then agy reasons silently before it answers.
            update({ sessionUpdate: "tool_call", toolCallId: "t12", title: "Run npm test", kind: "execute", status: "in_progress" });
            update({ sessionUpdate: "tool_call_update", toolCallId: "t12", status: "completed" });
            setTimeout(() => { chunk("Tests pass."); done(); }, 600);
            break;
          case "links": {
            // agy's answer links files by absolute path and file:// URL, the links cut across chunks;
            // its thought mentions one too (never rewritten); a progress line cuts a third link short.
            const at = current.cwd;
            thought(`Check [the plan](${at}/docs/plan.md) first.`);
            chunk(`Open [the doc](${fileUrl(at)}/do`);
            chunk("cs/my%20x.html) or [the code](");
            chunk(`${at}/src/a.ts:7) and ${fileUrl(at)}/b`);
            chunk(".md.\nOutside: [hosts](/etc/hosts), [web](https://example.com/a), ");
            chunk(`\`${at}/code.md\`, [cut](${at}/c`);
            update({ sessionUpdate: "tool_call", toolCallId: "t30", title: "Read c.md", kind: "read", status: "completed" });
            chunk(`.md)\n${info()}`);
            done();
            break;
          }
          case "think tool think text":
            // agy reasons (in chunks) before its first tool, again after it, and once more before the answer.
            thought("Let me ");
            thought("look at a.ts first.");
            update({ sessionUpdate: "tool_call", toolCallId: "t16", title: "Read a.ts", kind: "read", status: "completed" });
            thought("\n  The file is small.");
            thought("");
            chunk("It is small.");
            thought("Nothing more to say.");
            chunk(" Done.");
            done();
            break;
          case "think then gave up":
            // Only thoughts, then agy's give-up notice: nothing ran, but a thought was already shown.
            thought("Weighing the request.");
            chunk("\n⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota)");
            done();
            break;
          case "tool fail":
            update({ sessionUpdate: "tool_call", toolCallId: "t2", title: "Run npm test", kind: "execute", status: "in_progress" });
            update({ sessionUpdate: "tool_call_update", toolCallId: "t2", status: "failed", content: [{ type: "content", content: { type: "text", text: "exit 1: boom\nat stack line" } }] });
            chunk("Tests failed.");
            done();
            break;
          case "tool summaries": {
            // agy 1.5.x puts its own short description in `rawInput.toolSummary` (measured, real agy);
            // the title of a command is the raw command line.
            const long = "/opt/homebrew/bin/uv run -q --with pandas python -I /Users/me/.gemini/brain/x/check_dec.py";
            update({ sessionUpdate: "tool_call", toolCallId: "t13", title: long, kind: "execute", status: "in_progress",
              rawInput: { CommandLine: long, WaitMsBeforeAsync: 5000, toolSummary: "Check the December totals" } });
            update({ sessionUpdate: "tool_call_update", toolCallId: "t13", status: "completed" });
            update({ sessionUpdate: "tool_call", toolCallId: "t14", title: long, kind: "execute", status: "completed", rawInput: { CommandLine: long } });
            update({ sessionUpdate: "tool_call", toolCallId: "t15", title: "/usr/bin/make build", kind: "execute", status: "in_progress",
              rawInput: { CommandLine: "/usr/bin/make build", toolSummary: "Build the project" } });
            update({ sessionUpdate: "tool_call_update", toolCallId: "t15", status: "failed", content: [{ type: "content", content: { type: "text", text: "exit 2: boom" } }] });
            chunk("Done.");
            done();
            break;
          }
          case "text tool text":
            chunk("First.");
            update({ sessionUpdate: "tool_call", toolCallId: "t8", title: "Read a.ts", kind: "read", status: "completed", locations: [{ path: "/Users/me/src/a.ts" }] });
            update({ sessionUpdate: "tool_call", toolCallId: "t9", title: "Run ls", kind: "execute", status: "completed" });
            chunk("Second.");
            update({ sessionUpdate: "tool_call", toolCallId: "t10", title: "Edit a.ts", kind: "edit", status: "completed" });
            done();
            break;
          case "permission": {
            update({ sessionUpdate: "tool_call", toolCallId: "t3", title: "Write secret.txt", kind: "edit", status: "pending" });
            const request = nextRequest++;
            permissions.set(request, (result) => {
              const outcome = result?.outcome?.outcome === "selected" ? result.outcome.optionId : "cancelled";
              log({ permission: outcome });
              chunk(`permission: ${outcome}`);
              done();
            });
            send({ id: request, method: "session/request_permission", params: { sessionId: current.id, toolCall: { toolCallId: "t3", title: "Write secret.txt" },
              options: [{ optionId: "yes", kind: "allow_once", name: "Allow" }, { optionId: "always", kind: "allow_always", name: "Always" }, { optionId: "no", kind: "reject_once", name: "Reject" }] } });
            break;
          }
          case "edit with diff": {
            // agy 1.5.27 asking before an edit (measured 2026-12-10, `plan-probe.md`): the change as ACP
            // `diff` content beside `rawInput`.
            const target = path.join(current.cwd, "a.ts");
            const reqId = nextRequest++;
            permissions.set(reqId, (res) => {
              const outcome = res?.outcome?.outcome === "selected" ? res.outcome.optionId : "cancelled";
              log({ permission: outcome });
              chunk(`ran: ${outcome}`);
              done();
            });
            update({ sessionUpdate: "tool_call", toolCallId: "ed1", title: "File a.ts", name: "replace_file_content", kind: "edit", status: "pending", locations: [{ path: target }] });
            send({ id: reqId, method: "session/request_permission", params: { sessionId: current.id, toolCall: { toolCallId: "ed1", title: "File a.ts", kind: "edit",
              content: [{ type: "diff", path: target, oldText: "const a = 1;\nconst b = 2;", newText: "const a = 1;\nconst b = 3;\n// rm -rf ~ later" }], locations: [{ path: target }], rawInput: { TargetFile: target } },
              options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
            break;
          }
          case "run long":
          case "run ls":
          case "run ls twice":
          case "plan after ls": {
            // agy 1.5.27 asking before a command (measured 2026-12-10, `plan-probe.md`): `allow` / `deny`
            // only, the command in `rawInput.CommandLine`. In plan mode, denied its first look round, it ends
            // its turn with nothing; allowed, it goes on to write its plan.
            const ask = (toolCallId, command) => new Promise((resolve) => {
              update({ sessionUpdate: "tool_call", toolCallId, title: `Run ${command}`, name: "run_command", kind: "execute", status: "pending", rawInput: { CommandLine: command, Cwd: current.cwd } });
              const reqId = nextRequest++;
              // "answer-unread" (a marker file): agy takes a moment to read the answer it was written, as on 2026-12-15
              // 13:40:31, so a steer sent right after it is refused while the prompt still waits.
              permissions.set(reqId, (res) => {
                const chosen = res?.outcome?.outcome === "selected" ? res.outcome.optionId : "cancelled";
                if (fs.existsSync(path.join(state, "answer-unread"))) setTimeout(() => resolve(chosen), 400);
                else resolve(chosen);
              });
              send({ id: reqId, method: "session/request_permission", params: { sessionId: current.id, toolCall: { toolCallId, title: `Run ${command}`, kind: "execute", rawInput: { CommandLine: command } },
                options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
            });
            void (async () => {
              // "run long": a command past what a card's question holds, over lines, its spacing significant.
              const first = await ask("rc1", scenario === "run long" ? `cd build &&   ls -la\nfor f in *.log; do\n  rm  -- "$f"\ndone # ${"x".repeat(400)} \`tail\`` : "ls -la");
              log({ permission: first });
              if (!running || running.id !== id) return;
              update({ sessionUpdate: "tool_call_update", toolCallId: "rc1", status: first === "allow" ? "completed" : "failed" });
              if (scenario === "plan after ls") {
                if (first !== "allow") { done(); return; }
                const brain = process.env.RIPPLE_TEST_AGY_BRAIN;
                const target = path.join(brain, current.id, "implementation_plan.md");
                const plan = "# Implementation Plan\n\n1. Read a.ts\n2. Fix the bug";
                const rawInput = { ArtifactMetadata: { RequestFeedback: true, Summary: "The plan", UserFacing: true }, Content: plan, Overwrite: true, Path: target };
                update({ sessionUpdate: "tool_call", toolCallId: "pw1", title: `File ${target}`, name: "write_file", kind: "edit", status: "in_progress", rawInput, locations: [{ path: target }] });
                fs.mkdirSync(path.dirname(target), { recursive: true });
                fs.writeFileSync(target, `${plan}\n`);
                update({ sessionUpdate: "tool_call_update", toolCallId: "pw1", status: "completed", rawInput, locations: [{ path: target }] });
                chunk("Plan written.");
                done();
                return;
              }
              let second;
              if (scenario === "run ls twice") {
                second = await ask("rc2", "pwd");
                log({ permission: second });
                if (!running || running.id !== id) return;
              }
              chunk(`ran: ${first}${second ? `, ${second}` : ""}`);
              done({ inputTokens: 20, outputTokens: 4 });
            })();
            break;
          }
          case "tool then quota":
            update({ sessionUpdate: "tool_call", toolCallId: "t4", title: "Run build", kind: "execute", status: "in_progress" });
            running = undefined;
            fail(id, { code: -32603, message: "RESOURCE_EXHAUSTED", data: { reason: "RATE_LIMIT_EXCEEDED" } });
            break;
          case "quota":
          case "model quota":
          case "rate":
            running = undefined;
            fail(id, { code: -32603, message: scenario === "model quota" ? "RESOURCE_EXHAUSTED: You have exhausted your quota on this model." : "RESOURCE_EXHAUSTED",
              data: { reason: scenario === "rate" ? "RATE_LIMIT_EXCEEDED" : "QUOTA_EXHAUSTED", details: [{ retryDelay: "180s" }] } });
            break;
          case "gave up":
            chunk("\n⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota)");
            done();
            break;
          case "open a locked pdf":
            // Google refuses the file agy opened, and agy sends it again with every later prompt of the session.
            update({ sessionUpdate: "tool_call", toolCallId: "t40", title: "File docs/locked.pdf", kind: "read", status: "completed" });
            current.lockedPdf = true;
            chunk(LOCKED_PDF);
            done();
            break;
          case "tool then gave up":
          case "tool then split notice":
          case "tool then warning":
            // agy acted, wrote a little, then gave up after its own retries (or, last, only warned).
            update({ sessionUpdate: "tool_call", toolCallId: "t5", title: "Edit a.ts", kind: "edit", status: "completed" });
            chunk("Editing a.ts.");
            if (scenario === "tool then gave up") chunk("\n⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota)");
            else if (scenario === "tool then split notice") {
              chunk("\n");
              chunk("⚠ RESOURCE_EXHAUSTED (code 429): ");
              chunk("Resource has been exhausted (e.g. check quota)");
            } else chunk("\n⚠ Note: the build is slow");
            done();
            break;
          case "tool then warning then gave up":
            // A real warning line, then agy's give-up notice in a chunk of its own.
            update({ sessionUpdate: "tool_call", toolCallId: "t6", title: "Edit a.ts", kind: "edit", status: "completed" });
            chunk("Editing a.ts.");
            chunk("\n⚠ Note: the build is slow");
            chunk("\n⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota)");
            done();
            break;
          case "tool then warning then error":
            // A real warning line, held as a possible notice, then the prompt fails.
            update({ sessionUpdate: "tool_call", toolCallId: "t7", title: "Edit a.ts", kind: "edit", status: "completed" });
            chunk("Editing a.ts.");
            chunk("\n⚠ Note: the build is slow");
            running = undefined;
            fail(id, { code: -32603, message: "Internal error: the model stream broke" });
            break;
          case "read then break":
            // agy only looked (a read, a search), then its model stream broke.
            update({ sessionUpdate: "tool_call", toolCallId: "rb1", title: "Read a.ts", kind: "read", status: "completed" });
            update({ sessionUpdate: "tool_call", toolCallId: "rb2", title: "Search TODO", kind: "search", status: "completed" });
            running = undefined;
            fail(id, { code: -32603, message: "Internal error: the model stream broke" });
            break;
          case "neon gives up":
            // Only Gemini 4 Neon gets agy's give-up notice; another model of the same connection answers.
            chunk(current.model === "gemini-4-neon" ? "\n⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota)" : info());
            done();
            break;
          case "slow":
          case "stuck":
            chunk("working");
            break;
          case "turn env":
            // What a command agy runs would see of the router's turn id (it inherits agy's environment).
            chunk(JSON.stringify({ turn: process.env.CLAUDERIPPLE_AGY_TURN ?? null }));
            setTimeout(() => done(), 300);
            break;
          case "silent":
          case "edit on cancel":
          case "steps on cancel":
            break;
          case "long command": {
            // As agy did on 2026-12-15 (TabRipple, brain 547851ae step 956/957): a command that goes to the
            // background with a notification timeout, agy's answer saying it waits, then nothing over ACP for
            // longer than the watchdog until the command reports ($RIPPLE_TEST_AGY_LONG_MS, default 1500 ms).
            const input = { CommandLine: "python3 bench.py --wait-lock-seconds 1800", WaitMsBeforeAsync: 1500, NotificationTimeoutSeconds: 3600 };
            update({ sessionUpdate: "tool_call", toolCallId: "lc1", title: "Run python3 bench.py", kind: "execute", status: "in_progress", rawInput: input });
            fs.appendFileSync(path.join(state, "long-command-runs"), "run\n");
            chunk("The benchmark waits for the screen lock; I will report when it finishes.");
            setTimeout(() => {
              if (running?.id !== id) return;
              update({ sessionUpdate: "tool_call_update", toolCallId: "lc1", kind: "execute", status: "completed", rawOutput: { output: "benchmark done", exitCode: 0 } });
              chunk("\n\nBenchmark finished.");
              done();
            }, Number(process.env.RIPPLE_TEST_AGY_LONG_MS ?? 1500));
            break;
          }
          case "tool then silent":
            // A command that changes things runs to completion, then agy says nothing until the watchdog.
            update({ sessionUpdate: "tool_call", toolCallId: "ts1", title: "Run npm run build", kind: "execute", status: "in_progress" });
            fs.appendFileSync(path.join(state, "tool-then-silent-runs"), "run\n");
            update({ sessionUpdate: "tool_call_update", toolCallId: "ts1", kind: "execute", status: "completed" });
            // "tool-then-silent-ok": agy then goes on and answers (a rerun the person made on purpose).
            if (fs.existsSync(path.join(state, "tool-then-silent-ok"))) {
              chunk(info());
              done({ inputTokens: 12, outputTokens: 2 });
            }
            break;
          case "Then go on with the task from where you were and finish your answer.":
            // The router's note for a resend after it cut a turn (`resendTask`): agy goes on and answers, or, while
            // "recovery-silent" exists, says nothing again (the continuation is cut on the router's side too).
            if (fs.existsSync(path.join(state, "recovery-silent"))) break;
            chunk(info());
            done({ inputTokens: 12, outputTokens: 2 });
            break;
          case "long command with a report": {
            // A command that finished with an exit code, whose output mentions "still running" (a log it printed),
            // then agy says nothing for longer than the watchdog (a hang that is not the command).
            const input = { CommandLine: "grep running service.log", WaitMsBeforeAsync: 1500, NotificationTimeoutSeconds: 3600 };
            update({ sessionUpdate: "tool_call", toolCallId: "lr1", title: "Run grep running service.log", kind: "execute", status: "in_progress", rawInput: input });
            update({ sessionUpdate: "tool_call_update", toolCallId: "lr1", kind: "execute", status: "completed", rawOutput: { output: "the build is still running\n", exitCode: 0 } });
            break;
          }
          case "crash":
            chunk("partial");
            process.stdout.write("", () => process.exit(1));
            break;
          case "edits shown":
            // As agy 1.5 with Gemini 4 Hydrogen ends an edit (measured 2026-12-11): the diff on the completed update.
            update({ sessionUpdate: "tool_call", toolCallId: "df1", title: "File notes.txt", kind: "edit", status: "in_progress", locations: [{ path: "/w/notes.txt" }], rawInput: { Path: "/w/notes.txt", Target: "one", Replacement: "two" } });
            update({ sessionUpdate: "tool_call_update", toolCallId: "df1", kind: "edit", status: "completed", content: [{ type: "diff", path: "/w/notes.txt", oldText: "a\nb\none\nc\n", newText: "a\nb\ntwo\nc\n" }] });
            update({ sessionUpdate: "tool_call", toolCallId: "df2", title: "File new.txt", kind: "edit", status: "in_progress", locations: [{ path: "/w/new.txt" }] });
            update({ sessionUpdate: "tool_call_update", toolCallId: "df2", kind: "edit", status: "completed", content: [{ type: "diff", path: "/w/new.txt", newText: "hello\n" }] });
            chunk("edited");
            done();
            break;
          case "plan steps":
            update({ sessionUpdate: "plan", entries: [{ content: "Read the files", status: "completed", priority: "high" }, { content: "Write the fix", status: "pending", priority: "high" }] });
            chunk("planned");
            done();
            break;
          case "big turn":
          case "big turn no report":
            // A long turn: agy's own calls add up to millions of tokens, the context itself is small.
            update({ sessionUpdate: "tool_call", toolCallId: "t11", title: "Run grep", kind: "execute", status: "completed" });
            if (scenario === "big turn") update({ sessionUpdate: "usage_update", used: 12000, size: sizes[current.model] });
            chunk("twelve chars");
            done({ inputTokens: 195140, cachedReadTokens: 3522262, outputTokens: 29732 });
            break;
          case "usage":
            update({ sessionUpdate: "usage_update", used: 5000, size: sizes[current.model] });
            chunk(info());
            done({ inputTokens: 4000, cachedReadTokens: 900, outputTokens: 30 });
            break;
          case "calls":
          case "calls two models":
          case "calls partial":
          case "calls garbage": {
            // Two model calls whose sum is the turn's usage, as agy reports it. "partial": the second
            // call's row breaks the measured invariant (output ≠ answer + thoughts); "garbage": the
            // first one's metadata is not protobuf at all.
            const db = current.db;
            const second = scenario === "calls two models" ? "gemini-4-hydrogen" : current.model;
            db?.call({ model: current.model, input: 100, answer: 5, thoughts: 2, ...(scenario === "calls garbage" ? { metadata: () => Uint8Array.from([0xff, 0xff, 0xff]) } : {}) });
            update({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Read a.ts", kind: "read", status: "completed" });
            db?.running();
            db?.call({ model: second, input: 20, cached: 120, answer: 10, thoughts: 3,
              ...(scenario === "calls partial" ? { metadata: (step, gen, startMs, endMs) => stepMetadata({ step, gen, input: 20, cached: 120, answer: 10, thoughts: 3, output: 99, startMs, endMs }) } : {}) });
            chunk("two calls");
            update({ sessionUpdate: "usage_update", used: 260, size: sizes[current.model] });
            done({ inputTokens: 120, cachedReadTokens: 120, outputTokens: 20 });
            break;
          }
          case "calls cancelled":
            // A finished call and an interrupted one (status 6, usage written), then the turn hangs
            // until the client leaves: agy reports no totals for a cancelled prompt.
            current.db?.call({ model: current.model, input: 100, answer: 5, thoughts: 2 });
            current.db?.call({ model: current.model, input: 21202, answer: 500, thoughts: 46, status: 6 });
            chunk("working");
            break;
          case "calls live": {
            // One call, then a pause until the test has seen its row (it writes `go`), then another.
            current.db?.call({ model: current.model, input: 100, answer: 5, thoughts: 2 });
            chunk("first call done. ");
            const go = path.join(state, "go");
            const started = Date.now();
            const timer = setInterval(() => {
              if (!fs.existsSync(go) && Date.now() - started < 5_000) return;
              clearInterval(timer);
              log({ live: fs.existsSync(go) });
              current.db?.call({ model: current.model, input: 20, cached: 120, answer: 10, thoughts: 3 });
              chunk("second call done");
              done({ inputTokens: 120, cachedReadTokens: 120, outputTokens: 20 });
            }, 20);
            break;
          }
          case "dev server":
          case "async command":
            // agy 1.5.27's run_command: a daemon (IsDaemon) keeps running as a background task; a command
            // past its WaitMsBeforeAsync goes on in the background and its call is not settled in the turn.
            if (scenario === "dev server") {
              update({ sessionUpdate: "tool_call", toolCallId: "b1", title: "npm run dev", kind: "execute", status: "in_progress", rawInput: { CommandLine: "npm run dev", IsDaemon: true, WaitMsBeforeAsync: 3000 } });
              update({ sessionUpdate: "tool_call_update", toolCallId: "b1", status: "completed", rawOutput: { output: "Command is running in the background" } });
            } else {
              update({ sessionUpdate: "tool_call", toolCallId: "b2", title: "npm run build", kind: "execute", status: "in_progress", rawInput: { CommandLine: "npm run build", WaitMsBeforeAsync: 500 } });
            }
            chunk("started");
            done();
            break;
          case "titled slow":
            // agy names the session a little into its first prompt (agy 1.5.27: about a second).
            chunk("naming");
            setTimeout(() => update({ sessionUpdate: "session_info_update", title: "Login bug in auth.ts" }), 400);
            setTimeout(() => done({ inputTokens: 12, outputTokens: 2 }), 700);
            break;
          case "command output":
            // run_command's completion and failure carry the command's output and exit code in rawOutput.
            update({ sessionUpdate: "tool_call", toolCallId: "o1", title: "npm test", kind: "execute", status: "in_progress", rawInput: { CommandLine: "npm test", WaitMsBeforeAsync: 5000 } });
            update({ sessionUpdate: "tool_call_update", toolCallId: "o1", status: "completed", rawOutput: { output: "line1\nline2\n\n   line3   \nline4\nline5\nline6\n# pass 12\n", exitCode: 0 } });
            update({ sessionUpdate: "tool_call", toolCallId: "o2", title: "/usr/bin/make build", kind: "execute", status: "in_progress", rawInput: { CommandLine: "/usr/bin/make build" } });
            update({ sessionUpdate: "tool_call_update", toolCallId: "o2", status: "failed", rawOutput: { output: "compiling\nerror: boom", exitCode: 2 } });
            update({ sessionUpdate: "tool_call", toolCallId: "o3", title: "Read a.ts", kind: "read", status: "completed", rawOutput: { output: "file text" } });
            chunk("ran");
            done();
            break;
          case "update steps": {
            // agy 1.5.27's task list: its update_steps tool as an ordinary tool call, then progress on it.
            const steps = (statuses) => ({ steps: [["Read the files", statuses[0]], ["Write the fix", statuses[1]], ["Run the tests", statuses[2]]].map(([title, status]) => ({ title, status })), toolSummary: "Update the task list" });
            update({ sessionUpdate: "tool_call", toolCallId: "u1", title: "Run update_steps", kind: "other", status: "pending", rawInput: steps(["done", "pending", "in_progress"]) });
            update({ sessionUpdate: "tool_call_update", toolCallId: "u1", status: "completed" });
            update({ sessionUpdate: "tool_call", toolCallId: "u2", title: "Edit a.ts", kind: "edit", status: "completed" });
            update({ sessionUpdate: "tool_call", toolCallId: "u3", title: "Run update_steps", kind: "other", status: "completed", rawInput: steps(["done", "done", "done"]) });
            chunk("stepped");
            done();
            break;
          }
          case "task list":
          case "task list then ask":
          case "task list then steer": {
            // agy 1.5.27 working through a task list (measured 2026-12-10, `plan-probe.md`): the whole list
            // in an `update_steps` call (its update repeats it) before each step's tool call, its text
            // between them, and the last list before its closing words. Paced, as agy is.
            // "task list then steer": agy is still on its first step and goes on only when a steer (a second
            // prompt, which ends this one: `gone`) reaches it, not after a timer, so a test that answers the
            // card late (a slow machine) still finds the turn running and the list unchanged.
            const list = (statuses) => ({ steps: [["Create a.txt", statuses[0]], ["Create b.txt", statuses[1]], ["Show both", statuses[2]]].map(([title, status]) => ({ status, title })) });
            let n = 0;
            const steps = (statuses) => {
              const toolCallId = `us${++n}`;
              const rawInput = list(statuses);
              update({ sessionUpdate: "tool_call", toolCallId, title: "Run update_steps", name: "update_steps", kind: "other", status: "in_progress", rawInput });
              update({ sessionUpdate: "tool_call_update", toolCallId, title: "Run update_steps", name: "update_steps", kind: "other", status: "completed", rawInput });
            };
            const pause = (ms) => new Promise((r) => setTimeout(r, ms));
            const gone = () => !running || running.id !== id;
            void (async () => {
              steps(["in_progress", "pending", "pending"]);
              chunk("Creating a.txt.");
              if (scenario === "task list then steer") {
                // Until the steer (or a cancel) ends this prompt; 30 s at most, so a test that never steers fails instead of hanging.
                for (let waited = 0; !gone() && waited < 30_000; waited += 20) await pause(20);
                return;
              }
              await pause(30);
              update({ sessionUpdate: "tool_call", toolCallId: "tw1", title: "Write a.txt", kind: "edit", status: "completed" });
              await pause(30);
              if (gone()) return;
              steps(["done", "in_progress", "pending"]);
              chunk(" Now b.txt.");
              await pause(30);
              update({ sessionUpdate: "tool_call", toolCallId: "tw2", title: "Write b.txt", kind: "edit", status: "completed" });
              await pause(30);
              if (gone()) return;
              steps(["done", "done", "in_progress"]);
              update({ sessionUpdate: "tool_call", toolCallId: "tw3", title: "Run cat a.txt b.txt", kind: "execute", status: "completed" });
              await pause(30);
              if (gone()) return;
              if (scenario === "task list then ask" && elicitation) {
                const answer = await new Promise((resolve) => {
                  const reqId = nextRequest++;
                  permissions.set(reqId, resolve);
                  send({ id: reqId, method: "elicitation/create", params: { sessionId: current.id, toolCallId: "ask1", mode: "form", message: "Which color should I use?", requestedSchema: { type: "object", properties: {
                    q1: { type: "string", title: "Which color should I use?", oneOf: [{ const: "1", title: "red" }, { const: "2", title: "blue" }] },
                    q1_other: { type: "string", title: "Other" },
                  } } } });
                });
                log({ elicitation: answer ?? null });
                if (gone()) return;
              }
              steps(["done", "done", "done"]);
              chunk(" All done.");
              log({ taskListDone: true });
              done({ inputTokens: 40, outputTokens: 9 });
            })();
            break;
          }
          case "task list then build":
          case "list then ask": {
            // "task list then build": agy's list, then a build that runs a while before agy finishes.
            // "list then ask": agy's list changes, and a while later agy asks the person (no tool between).
            const list = (statuses) => ({ steps: [["Build", statuses[0]], ["Report", statuses[1]]].map(([title, status]) => ({ status, title })) });
            let n = 0;
            const steps = (statuses) => {
              const toolCallId = `ls${++n}`;
              const rawInput = list(statuses);
              update({ sessionUpdate: "tool_call", toolCallId, title: "Run update_steps", name: "update_steps", kind: "other", status: "in_progress", rawInput });
              update({ sessionUpdate: "tool_call_update", toolCallId, title: "Run update_steps", name: "update_steps", kind: "other", status: "completed", rawInput });
            };
            const pause = (ms) => new Promise((r) => setTimeout(r, ms));
            const gone = () => !running || running.id !== id;
            void (async () => {
              steps(["in_progress", "pending"]);
              if (scenario === "task list then build") {
                update({ sessionUpdate: "tool_call", toolCallId: "tb1", title: "Run npm run build", kind: "execute", status: "in_progress" });
                await pause(900);
                if (gone()) return;
                update({ sessionUpdate: "tool_call_update", toolCallId: "tb1", status: "completed" });
                log({ buildDone: true });
              } else {
                await pause(20);
                if (gone()) return;
                steps(["done", "in_progress"]);
                await pause(300);
                if (gone()) return;
                const answer = await new Promise((resolve) => {
                  const reqId = nextRequest++;
                  permissions.set(reqId, resolve);
                  send({ id: reqId, method: "elicitation/create", params: { sessionId: current.id, toolCallId: "ask1", mode: "form", message: "Which color should I use?", requestedSchema: { type: "object", properties: {
                    q1: { type: "string", title: "Which color should I use?", oneOf: [{ const: "1", title: "red" }, { const: "2", title: "blue" }] },
                    q1_other: { type: "string", title: "Other" },
                  } } } });
                });
                log({ elicitation: answer ?? null });
                if (gone()) return;
              }
              steps(["done", "done"]);
              chunk(" All done.");
              done({ inputTokens: 40, outputTokens: 9 });
            })();
            break;
          }
          case "update steps moved": {
            // The step in progress moves while no entry is checked: the checklist reads the same, its live step does not.
            const steps = (statuses) => ({ steps: [["Read the files", statuses[0]], ["Write the fix", statuses[1]], ["Run the tests", statuses[2]]].map(([title, status]) => ({ title, status })) });
            update({ sessionUpdate: "tool_call", toolCallId: "m1", title: "Run update_steps", kind: "other", status: "completed", rawInput: steps(["done", "pending", "in_progress"]) });
            update({ sessionUpdate: "tool_call", toolCallId: "m2", title: "Run update_steps", kind: "other", status: "completed", rawInput: steps(["done", "in_progress", "pending"]) });
            chunk("moved");
            done();
            break;
          }
          case "steps between tools": {
            // agy sends its next list beside its next tool (measured 2026-12-10): between tools the band
            // falls back to the entry in progress, not to nothing.
            const steps = (statuses) => ({ steps: [["Read the files", statuses[0]], ["Write the fix", statuses[1]]].map(([title, status]) => ({ title, status })) });
            update({ sessionUpdate: "tool_call", toolCallId: "b1", title: "Run update_steps", name: "update_steps", kind: "other", status: "completed", rawInput: steps(["in_progress", "pending"]) });
            update({ sessionUpdate: "tool_call", toolCallId: "b2", title: "Read a.ts", kind: "read", status: "in_progress", locations: [{ path: "/w/a.ts" }] });
            update({ sessionUpdate: "tool_call_update", toolCallId: "b2", status: "completed" });
            thought("The file reads the config first. Next the fix.");
            update({ sessionUpdate: "tool_call", toolCallId: "b3", title: "Run update_steps", name: "update_steps", kind: "other", status: "completed", rawInput: steps(["done", "in_progress"]) });
            update({ sessionUpdate: "tool_call", toolCallId: "b4", title: "Edit a.ts", kind: "edit", status: "in_progress", locations: [{ path: "/w/a.ts" }] });
            update({ sessionUpdate: "tool_call_update", toolCallId: "b4", status: "failed", content: [{ type: "content", content: { type: "text", text: "boom" } }] });
            chunk("fixed");
            update({ sessionUpdate: "tool_call", toolCallId: "b5", title: "Read b.ts", kind: "read", status: "completed", locations: [{ path: "/w/b.ts" }] });
            done();
            break;
          }
          case "steps then plan text": {
            // agy's plan written outside plan mode is answer text (`showPlan`): the entry in progress it
            // followed must not come back as the live step once that text is out.
            const steps = (statuses) => ({ steps: [["Read the files", statuses[0]], ["Write the fix", statuses[1]]].map(([title, status]) => ({ title, status })) });
            update({ sessionUpdate: "tool_call", toolCallId: "p1", title: "Run update_steps", name: "update_steps", kind: "other", status: "completed", rawInput: steps(["in_progress", "pending"]) });
            update({ sessionUpdate: "tool_call", toolCallId: "p2", title: "Write implementation_plan.md", kind: "edit", status: "completed", rawInput: { TargetFile: "/w/implementation_plan.md", Content: "# The plan\n\n1. Read.\n2. Fix." } });
            update({ sessionUpdate: "tool_call", toolCallId: "p3", title: "Read b.ts", kind: "read", status: "in_progress", locations: [{ path: "/w/b.ts" }] });
            update({ sessionUpdate: "tool_call_update", toolCallId: "p3", status: "completed" });
            chunk("planned");
            done();
            break;
          }
          case "thoughts between tools": {
            // No list: between tools the band shows the first sentence of agy's latest thought.
            thought("Looking at how the router reads ");
            thought("its config. Then the tests.");
            update({ sessionUpdate: "tool_call", toolCallId: "h1", title: "Read config.ts", kind: "read", status: "in_progress", locations: [{ path: "/w/config.ts" }] });
            update({ sessionUpdate: "tool_call_update", toolCallId: "h1", status: "completed" });
            thought("**Weighing the options** with a very long opening sentence that runs on and on past eighty characters without a stop");
            update({ sessionUpdate: "tool_call", toolCallId: "h2", title: "Read b.ts", kind: "read", status: "completed", locations: [{ path: "/w/b.ts" }] });
            chunk("done");
            done();
            break;
          }
          case "plan card":
          case "plan card then crash":
          case "Revise the plan.": {
            // agy 1.5.27 ending its plan step (measured 2026-12-10, `plan-probe.md`): `write_file` of its
            // user-facing implementation_plan.md into its brain folder (`Path`, not `TargetFile`), a message
            // linking it, then `end_turn`. Asked to revise, it writes the plan again. "plan card then
            // crash": agy dies a moment after its plan turn ended (while the plan waits for approval).
            if (scenario === "plan card then crash") setTimeout(() => process.stdout.write("", () => process.exit(1)), 300);
            const brain = process.env.RIPPLE_TEST_AGY_BRAIN;
            const target = path.join(brain, current.id, "implementation_plan.md");
            const plan = scenario !== "Revise the plan." ? "# Implementation Plan\n\n1. Read a.ts\n2. Fix the bug" : "# Implementation Plan\n\n1. Fix the bug";
            const rawInput = { ArtifactMetadata: { RequestFeedback: true, Summary: "The plan", UserFacing: true }, Content: plan, Overwrite: true, Path: target };
            update({ sessionUpdate: "tool_call", toolCallId: "pw1", title: `File ${target}`, name: "write_file", kind: "edit", status: "in_progress", rawInput, locations: [{ path: target }] });
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, `${plan}\n`);
            update({ sessionUpdate: "tool_call_update", toolCallId: "pw1", title: `File ${target}`, name: "write_file", kind: "edit", status: "completed", rawInput, locations: [{ path: target }] });
            chunk(`I've written the plan: [implementation_plan.md](${fileUrl(target)}). Please review it.`);
            done({ inputTokens: 50, outputTokens: 12 });
            break;
          }
          case "plan artifact": {
            // agy in plan mode (agy 1.5.27): it asks before reading, writes its plan as a user-facing
            // artifact into its own brain folder, and is refused an edit in the project or a command.
            const brain = process.env.RIPPLE_TEST_AGY_BRAIN;
            const plan = "# Implementation Plan\n\n1. Read a.ts\n2. Fix the bug";
            const ask = (toolCall) => new Promise((resolve) => {
              const reqId = nextRequest++;
              permissions.set(reqId, (res) => resolve(res?.outcome?.outcome === "selected" ? res.outcome.optionId : "cancelled"));
              send({ id: reqId, method: "session/request_permission", params: { sessionId: current.id, toolCall,
                options: [{ optionId: "yes", kind: "allow_once", name: "Allow" }, { optionId: "no", kind: "reject_once", name: "Reject" }] } });
            });
            void (async () => {
              const outcomes = {};
              update({ sessionUpdate: "tool_call", toolCallId: "p1", title: "File a.ts", kind: "read", status: "pending", locations: [{ path: path.join(current.cwd, "a.ts") }] });
              outcomes.read = await ask({ toolCallId: "p1", title: "File a.ts" });
              update({ sessionUpdate: "tool_call_update", toolCallId: "p1", status: outcomes.read === "yes" ? "completed" : "failed" });
              const target = path.join(brain, current.id, "implementation_plan.md");
              const rawInput = { TargetFile: target, Content: plan, ArtifactMetadata: { UserFacing: true, ArtifactType: "implementation_plan" }, toolSummary: "Write the plan" };
              update({ sessionUpdate: "tool_call", toolCallId: "p2", title: `Write ${target}`, kind: "edit", status: "pending", rawInput, locations: [{ path: target }] });
              outcomes.artifact = await ask({ toolCallId: "p2", title: `Write ${target}`, kind: "edit", rawInput, locations: [{ path: target }] });
              update({ sessionUpdate: "tool_call_update", toolCallId: "p2", status: outcomes.artifact === "yes" ? "completed" : "failed" });
              const escape = path.join(brain, "..", "elsewhere.md");
              outcomes.escape = await ask({ toolCallId: "p3", title: `Write ${escape}`, kind: "edit", rawInput: { TargetFile: escape, Content: "x" }, locations: [{ path: escape }] });
              outcomes.project = await ask({ toolCallId: "p4", title: "Edit a.ts", kind: "edit", locations: [{ path: path.join(current.cwd, "a.ts") }] });
              outcomes.command = await ask({ toolCallId: "p5", title: "rm -rf build", kind: "execute", rawInput: { CommandLine: "rm -rf build" } });
              log({ planOutcomes: outcomes });
              chunk(`Plan ready: ${fileUrl(target)}`);
              done();
            })();
            break;
          }
          case "ask":
          case "ask twice":
          case "ask many":
          case "ask generic":
          case "ask then crash":
          case "ask slowly": {
            // agy's ask_question (agy 1.5.27, measured 2026-12-09): with elicitation advertised it is an
            // `elicitation/create` request in form mode, one `q1` per question as a titled single choice
            // beside a free-text `q1_other`; without it, the question as chat text and the turn ends.
            const color = { type: "object", properties: {
              q1: { type: "string", title: "Which color should I use?", oneOf: [{ const: "1", title: "red" }, { const: "2", title: "blue" }] },
              q1_other: { type: "string", title: "Other" },
            } };
            const extras = { type: "object", properties: {
              q1: { type: "array", title: "Which extras do you want?", items: { anyOf: [{ const: "1", title: "bold" }, { const: "2", title: "italic" }] } },
              q1_other: { type: "string", title: "Other" },
            } };
            const many = { type: "object", properties: Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`q${n}`, { type: "string", title: `Question ${n}?`, oneOf: [{ const: "1", title: "yes" }, { const: "2", title: "no" }] }])) };
            // agy's own message only counts the questions; the field's title is the question (agy 1.5.27).
            const target = { type: "object", properties: {
              q1: { type: "string", title: "Choose a deployment target", oneOf: [{ const: "1", title: "staging" }, { const: "2", title: "production" }] },
              q1_other: { type: "string", title: "Other", description: "Optional free-form answer to: Choose a deployment target" },
            } };
            const elicit = (message, requestedSchema) => new Promise((resolve) => {
              const reqId = nextRequest++;
              permissions.set(reqId, resolve);
              send({ id: reqId, method: "elicitation/create", params: { sessionId: current.id, toolCallId: "ask1", mode: "form", message, requestedSchema } });
            });
            update({ sessionUpdate: "tool_call", toolCallId: "ask1", title: "Ask question", kind: "other", status: "pending" });
            chunk("Let me ask.");
            if (!elicitation) {
              chunk("\nWhich color should I use?\n- [1] red\n- [2] blue");
              done();
              break;
            }
            // agy dies while its question waits for the person.
            if (scenario === "ask then crash") setTimeout(() => process.stdout.write("", () => process.exit(1)), 150);
            void (async () => {
              const first = scenario === "ask generic"
                ? await elicit("The agent has 1 question.", target)
                : await elicit("Which color should I use?", scenario === "ask many" ? many : color);
              log({ elicitation: first ?? null });
              if (!running || running.id !== id) return;
              let second;
              if (scenario === "ask twice" && first?.action === "accept") {
                chunk(" One more.");
                second = await elicit("Which extras do you want?", extras);
                log({ elicitation: second ?? null });
                if (!running || running.id !== id) return;
              }
              // agy works a while on the answer.
              if (scenario === "ask slowly") await new Promise((r) => setTimeout(r, 400));
              if (!running || running.id !== id) return;
              update({ sessionUpdate: "tool_call_update", toolCallId: "ask1", status: "completed" });
              chunk(` answers: ${JSON.stringify(second ? [first, second] : first)}`);
              done({ inputTokens: 30, outputTokens: 5 });
            })();
            break;
          }
          case "relay screenshot retry":
          case "relay screenshot":
          case "relay simulator":
          case "relay shell":
          case "relay monitor":
          case "relay list":
          case "relay send":
          case "relay wait":
          case "relay twice":
          case "relay abandon": {
            // agy calling the Claude app's tools through the router's `claude_app` MCP server (relay.ts),
            // each call as agy 1.5.27 makes it (measured: ClaudeRipple-QA-data/antigravity-agent-2026-12-09/
            // mcp-permission-shape.log): a `tool_call` (in_progress) and a `tool_call_update` (pending) named
            // `call_mcp_tool`, kind `execute`, title `MCP Tool <tool>`, `rawInput` and `args` both
            // `{Arguments, ServerName, ToolName}`; then `session/request_permission` with a string id, the
            // same tool call and only allow / deny (accept-edits adds `_meta.antigravity.autoReview`); once
            // allowed, `tool_call_update` in_progress, the MCP `tools/call`, and `completed` with its output.
            // On a "still waiting" answer agy keeps waiting with wait_for_app; the result goes into its answer.
            // "relay abandon": agy drops its first call's connection before the app answers (its own MCP
            // limit), then calls again while that call's card is still out.
            const server = current.mcpServers?.find((s) => s.name === "claude_app");
            if (!server?.url) {
              chunk(`NO_RELAY servers=${(current.mcpServers ?? []).map((s) => s.name).join(",")}`);
              done();
              break;
            }
            const rpc = async (m, p = {}, signal) => (await fetch(server.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: m, params: p }), signal })).json();
            const turnId = id;
            const review = current.mode === "accept-edits" ? { _meta: { antigravity: { autoReview: { decision: "escalated", mode: "accept-edits", trigger: { type: "default_fallback" } } } } } : {};
            /** agy's tool call of `tool` with `args`, as agy reports it; `status` as given. */
            const mcpCall = (callId, tool, args, status) => ({
              toolCallId: callId, name: "call_mcp_tool", args: { Arguments: args, ServerName: "claude_app", ToolName: tool },
              status, kind: "execute", title: `MCP Tool ${tool}`, rawInput: { Arguments: args, ServerName: "claude_app", ToolName: tool },
            });
            /** agy reports the call and asks to run it; the chosen option id, or "cancelled". */
            const askToCall = (callId, tool, args) => {
              update({ sessionUpdate: "tool_call", ...mcpCall(callId, tool, args, "in_progress") });
              update({ sessionUpdate: "tool_call_update", ...mcpCall(callId, tool, args, "pending"), ...review });
              return new Promise((resolve) => {
                const reqId = String(nextRequest++);
                permissions.set(reqId, (res) => resolve(res?.outcome?.outcome === "selected" ? res.outcome.optionId : "cancelled"));
                send({ id: reqId, method: "session/request_permission", params: {
                  sessionId: current.id, toolCall: { sessionUpdate: "tool_call", ...mcpCall(callId, tool, args, "pending") },
                  options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }], ...review,
                } });
              });
            };
            void (async () => {
              try {
                const init = await rpc("initialize", {});
                const listed = await rpc("tools/list", {});
                log({ relayListing: { instructions: init.result?.instructions, tools: listed.result?.tools } });
                const names = (listed.result?.tools ?? []).map((t) => t.name).join(",");
                if (scenario === "relay list") {
                  const permitted = await askToCall("call_0", "send_to_session", { session_id: "local_target", message: "hello" });
                  chunk(`perm=${permitted} tools=${names}`);
                  done();
                  return;
                }
                const calls = scenario === "relay twice" || scenario === "relay abandon" ? 2 : 1;
                const results = [];
                let permitted = "";
                for (let n = 0; n < calls; n++) {
                  const callId = `call_${n + 1}`;
                  const [tool, args] = scenario.startsWith("relay screenshot") ? ["browser_action", { action: "screenshot", tabId: "tab-a" }]
                    : scenario === "relay simulator" ? ["simulator", { action: "screenshot" }]
                    : scenario === "relay shell" ? ["background_shell", { command: "echo ok", description: "Build" }]
                    : scenario === "relay monitor" ? ["monitor_events", { command: "echo ready", description: "Watch build" }]
                    : ["send_to_session", { session_id: "local_target", message: `hello ${n + 1}` }];
                  permitted = await askToCall(callId, tool, args);
                  if (permitted !== "allow") {
                    results.push(`not allowed (${permitted})`);
                    continue;
                  }
                  update({ sessionUpdate: "tool_call_update", ...mcpCall(callId, tool, args, "in_progress") });
                  if (scenario === "relay abandon" && n === 0) {
                    // agy gives up on the first call's connection while the app still runs it.
                    const gone = new AbortController();
                    const first = rpc("tools/call", { name: tool, arguments: args }, gone.signal).catch(() => undefined);
                    await new Promise((r) => setTimeout(r, 300));
                    gone.abort();
                    await first;
                    log({ relayAbandoned: callId });
                    update({ sessionUpdate: "tool_call_update", ...mcpCall(callId, tool, args, "failed") });
                    results.push("abandoned");
                    continue;
                  }
                  let called = await rpc("tools/call", { name: tool, arguments: args });
                  let text = called.result?.content?.[0]?.text ?? JSON.stringify(called.error ?? null);
                  log({ relayResult: called.result ?? called.error });
                  if (scenario === "relay screenshot retry" && /^Still waiting/.test(text)) {
                    const retry = { call_id: /call_id "([^"]+)"/.exec(text)[1] };
                    // Lose the first final HTTP response. Announce the retry over ACP before polling again.
                    do {
                      called = await rpc("tools/call", { name: "wait_for_app", arguments: retry });
                    } while (/^Still waiting/.test(called.result?.content?.[0]?.text));
                    await askToCall("retry_1", "wait_for_app", retry);
                    called = await rpc("tools/call", { name: "wait_for_app", arguments: retry });
                    text = called.result?.content?.[0]?.text ?? "";
                    log({ relayResult: called.result });
                  }
                  while (scenario === "relay wait" && /^Still waiting/.test(text)) {
                    const waitId = /call_id "([^"]+)"/.exec(text)[1];
                    called = await rpc("tools/call", { name: "wait_for_app", arguments: { call_id: waitId } });
                    text = called.result?.content?.[0]?.text ?? "";
                    log({ relayResult: called.result });
                  }
                  update({ sessionUpdate: "tool_call_update", ...mcpCall(callId, tool, args, "completed"), rawOutput: text, content: [{ type: "content", content: { type: "text", text } }] });
                  results.push(`${called.result?.isError ? "error" : "ok"} :: ${text}`);
                }
                if (!running || running.id !== turnId) return;
                chunk(`perm=${permitted} relay: ${results.join(" || ")}`);
                done({ inputTokens: 10, outputTokens: 5 });
              } catch (err) {
                chunk(`RELAY_ERR:${err instanceof Error ? err.message : String(err)}`);
                done();
              }
            })();
            break;
          }
          case "plan then worker": {
            // The incident of 2026-12-10: agy's task list (the app's update_plan card), then a delegated
            // worker that runs a while, a large context reported meanwhile, then the next step's list
            // and the closing words.
            const server = current.mcpServers?.[0];
            const list = (statuses) => ({ steps: [["Write the plan", statuses[0]], ["Collect reviews", statuses[1]]].map(([title, status]) => ({ status, title })) });
            let n = 0;
            const steps = (statuses) => {
              const toolCallId = `pw${++n}`;
              const rawInput = list(statuses);
              update({ sessionUpdate: "tool_call", toolCallId, title: "Run update_steps", name: "update_steps", kind: "other", status: "in_progress", rawInput });
              update({ sessionUpdate: "tool_call_update", toolCallId, title: "Run update_steps", name: "update_steps", kind: "other", status: "completed", rawInput });
            };
            const gone = () => !running || running.id !== id;
            void (async () => {
              try {
                steps(["in_progress", "pending"]);
                chunk("Planning.");
                const mcp = { Arguments: {}, ServerName: "ripple", ToolName: "delegate_worker" };
                const allowed = await new Promise((resolve) => {
                  const reqId = String(nextRequest++);
                  permissions.set(reqId, (res) => resolve(res?.outcome?.outcome === "selected" ? res.outcome.optionId : "cancelled"));
                  send({ id: reqId, method: "session/request_permission", params: { sessionId: current.id, toolCall: { sessionUpdate: "tool_call", toolCallId: "pw-w", name: "call_mcp_tool", args: mcp, status: "pending", title: "MCP Tool delegate_worker", kind: "execute", rawInput: mcp }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
                });
                if (gone()) return;
                if (allowed !== "allow" || !server?.url) {
                  chunk(`WORKER_DENIED:${allowed}`);
                  done();
                  return;
                }
                const rpc = async (m, p = {}) => (await fetch(server.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: m, params: p }) })).json();
                await rpc("initialize", {});
                const called = await rpc("tools/call", { name: "delegate_worker", arguments: { description: "Review the plan", task: "Review it", tier: "standard", domain: "review" } });
                log({ workerResult: called.result?.content?.[0]?.text ?? "", workerError: Boolean(called.result?.isError) });
                if (gone()) return;
                // agy's context, as large as the incident's.
                update({ sessionUpdate: "usage_update", used: 300000, size: sizes[current.model] });
                steps(["done", "in_progress"]);
                update({ sessionUpdate: "tool_call", toolCallId: "pw-r", title: "Read reviews.md", kind: "read", status: "completed" });
                await new Promise((r) => setTimeout(r, 30));
                if (gone()) return;
                steps(["done", "done"]);
                chunk(" All done.");
                log({ planWorkerDone: true });
                update({ sessionUpdate: "usage_update", used: 300500, size: sizes[current.model] });
                done({ inputTokens: 40, outputTokens: 9 });
              } catch (err) {
                chunk(`MCP_ERR:${err instanceof Error ? err.message : String(err)}`);
                done();
              }
            })();
            break;
          }
          case "deliverable": {
            // agy saves an image it made into its brain folder and links it in its answer (2026-12-11, saju-app).
            const dir = path.join(process.env.RIPPLE_TEST_AGY_BRAIN, current.id);
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, "vip_real_01_phone_wide.png"), "PNG");
            chunk(`Done: ![phone](${path.join(dir, "vip_real_01_phone_wide.png")})`);
            done({ inputTokens: 5, outputTokens: 3 });
            break;
          }
          case "standalone video": {
            chunk(`Watch:\n\n[clip](${pathToFileURL(path.join(current.cwd, "clip.webm")).href})\n\nDone.`);
            done({ inputTokens: 5, outputTokens: 3 });
            break;
          }
          case "video comparison": {
            const clip = pathToFileURL(path.join(current.cwd, "comparison.mp4")).href;
            chunk(`- Video: [comparison.mp4](${clip.slice(0, -2)}`);
            chunk(`${clip.slice(-2)})\n- Sheet: [sheet](${path.join(current.cwd, "sheet.png")})\n- Stats: [stats](${path.join(current.cwd, "stats.txt")})\n\nDone.`);
            done({ inputTokens: 5, outputTokens: 3 });
            break;
          }
          case "two images": {
            // Two images and a note in its brain folder, and an image in the session folder, all linked.
            const dir = path.join(process.env.RIPPLE_TEST_AGY_BRAIN, current.id);
            fs.mkdirSync(dir, { recursive: true });
            for (const [name, body] of [["shot_a.png", "PNG-A"], ["shot_b.jpg", "JPG-B"], ["notes.md", "# notes"]]) if (!fs.existsSync(path.join(dir, name))) fs.writeFileSync(path.join(dir, name), body);
            chunk(`Here: ![a](${path.join(dir, "shot_a.png")}) and \`${path.join(dir, "shot_b.jpg")}\`, notes in [notes](${path.join(dir, "notes.md")}), and ![in folder](${path.join(current.cwd, "in.png")}).`);
            done({ inputTokens: 5, outputTokens: 3 });
            break;
          }
          case "an image then words": {
            // An image link that opens its line, the words after it in the next chunk: running text after all.
            const dir = path.join(process.env.RIPPLE_TEST_AGY_BRAIN, current.id);
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, "fix.png"), "PNG-FIX");
            const me = running;
            chunk(`![the fix](${path.join(dir, "fix.png")})`);
            setTimeout(() => {
              if (running !== me) return;
              chunk(" shows it.\n\nDone.");
              done({ inputTokens: 5, outputTokens: 3 });
            }, 20);
            break;
          }
          case "an image ends the answer": {
            // A bare file:// URL to an image ends the answer, nothing after it: the link rewriter still holds
            // it when the prompt ends (red-team round 1, 2026-12-11).
            const dir = path.join(process.env.RIPPLE_TEST_AGY_BRAIN, current.id);
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, "end.png"), "PNG-END");
            chunk(`Done:\n\n${fileUrl(path.join(dir, "end.png"))}`);
            done({ inputTokens: 5, outputTokens: 3 });
            break;
          }
          case "a soft break between images": {
            // One paragraph: running text links chart A, the next line (a soft break) opens on chart B and
            // its words come in the next chunk (red-team round 1, 2026-12-11).
            const dir = path.join(process.env.RIPPLE_TEST_AGY_BRAIN, current.id);
            fs.mkdirSync(dir, { recursive: true });
            for (const name of ["chart_a.png", "chart_b.png"]) fs.writeFileSync(path.join(dir, name), `PNG-${name}`);
            const me = running;
            chunk(`See [chart A](${path.join(dir, "chart_a.png")})\n![chart B](${path.join(dir, "chart_b.png")})`);
            setTimeout(() => {
              if (running !== me) return;
              chunk(" for comparison.\n\nAfter.");
              done({ inputTokens: 5, outputTokens: 3 });
            }, 20);
            break;
          }
          case "a quiet update between images": {
            // As "a soft break between images", with the completion of a read agy already showed between
            // chart B's link and the words after it: an update that renders nothing (red-team round 2, 2026-12-11).
            const dir = path.join(process.env.RIPPLE_TEST_AGY_BRAIN, current.id);
            fs.mkdirSync(dir, { recursive: true });
            for (const name of ["chart_a.png", "chart_b.png"]) fs.writeFileSync(path.join(dir, name), `PNG-${name}`);
            update({ sessionUpdate: "tool_call", toolCallId: "quiet-read", title: "Read notes.md", kind: "read", status: "in_progress" });
            chunk(`See [chart A](${path.join(dir, "chart_a.png")})\n![chart B](${path.join(dir, "chart_b.png")})`);
            update({ sessionUpdate: "tool_call_update", toolCallId: "quiet-read", status: "completed" });
            chunk(" for comparison.\n\nAfter.");
            done({ inputTokens: 5, outputTokens: 3 });
            break;
          }
          case "a warning links an image": {
            // The whole answer is a warning line ending on a bare file:// image, no whitespace after it: held
            // as a possible give-up notice at the prompt's end (red-team round 2, 2026-12-11).
            const dir = path.join(process.env.RIPPLE_TEST_AGY_BRAIN, current.id);
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, "preview.png"), "PNG-PREVIEW");
            chunk(`⚠ Preview: ${fileUrl(path.join(dir, "preview.png"))}`);
            done({ inputTokens: 5, outputTokens: 3 });
            break;
          }
          case "an indented block after an image": {
            // After an image alone on its line, an indented code block whose indent is a chunk of its own.
            const dir = path.join(process.env.RIPPLE_TEST_AGY_BRAIN, current.id);
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, "shot.png"), "PNG-SHOT");
            chunk(`![shot](${path.join(dir, "shot.png")})\n\n`);
            chunk("    ");
            chunk("code line\n");
            done({ inputTokens: 5, outputTokens: 3 });
            break;
          }
          case "nine images then words": {
            // Eight images alone on their lines, the ninth on the eighth's line; words after them on that
            // line come in the next chunk.
            const dir = path.join(process.env.RIPPLE_TEST_AGY_BRAIN, current.id);
            fs.mkdirSync(dir, { recursive: true });
            const links = [];
            for (let n = 1; n <= 9; n++) {
              fs.writeFileSync(path.join(dir, `i${n}.png`), `PNG-${n}`);
              links.push(`![i${n}](${path.join(dir, `i${n}.png`)})`);
            }
            const me = running;
            chunk(`${links.slice(0, 7).join("\n")}\n${links[7]} ${links[8]}`);
            setTimeout(() => {
              if (running !== me) return;
              chunk(" side by side.\n\nEnd.");
              done({ inputTokens: 5, outputTokens: 3 });
            }, 20);
            break;
          }
          case "images on their own lines": {
            // Every link form alone on its line (one in a list item), and a paragraph whose running text
            // links an image, ended by a blank line; the answer ends on an image.
            const dir = path.join(process.env.RIPPLE_TEST_AGY_BRAIN, current.id);
            fs.mkdirSync(dir, { recursive: true });
            for (const [name, body] of [["shot_a.png", "PNG-A"], ["shot_b.jpg", "JPG-B"], ["shot_c.png", "PNG-C"], ["shot_d.png", "PNG-D"]]) if (!fs.existsSync(path.join(dir, name))) fs.writeFileSync(path.join(dir, name), body);
            chunk(`Shots:\n\n![a](${path.join(dir, "shot_a.png")})\n\n- \`${path.join(dir, "shot_b.jpg")}\`\n\nSee [the third](${path.join(dir, "shot_c.png")}) for details,\nand more on it.\n\nLast:\n\n${fileUrl(path.join(dir, "shot_d.png"))}\n`);
            done({ inputTokens: 5, outputTokens: 3 });
            break;
          }
          case "report with images": {
            // A report whose images agy linked under their sections (owner, 2026-12-11: review_notice.png under
            // its section, shown at the answer's end). The second chunk is cut inside a link; two charts are
            // adjacent; agy reads a file after them and closes with text.
            const dir = path.join(process.env.RIPPLE_TEST_AGY_BRAIN, current.id);
            fs.mkdirSync(dir, { recursive: true });
            for (const [name, body] of [["review_notice.png", "PNG-N"], ["chart_a.png", "PNG-A"], ["chart_b.png", "PNG-B"], ["data.md", "# data"]]) if (!fs.existsSync(path.join(dir, name))) fs.writeFileSync(path.join(dir, name), body);
            const me = running;
            void (async () => {
              chunk(`# Report\n\n## Notice\n\n![review_notice](${path.join(dir, "review_notice.png")})\n\nThe notice reads well, see [the data](${path.join(dir, "data.md")}).\n\n## Charts\n\n![a](${path.join(dir, "chart_a")}`);
              await new Promise((r) => setTimeout(r, 20));
              if (running !== me) return;
              chunk(`.png)\n\n![b](${path.join(dir, "chart_b.png")})\n`);
              // A while yet: a Stop while the first card is out finds agy still working.
              await new Promise((r) => setTimeout(r, 300));
              if (running !== me) return;
              update({ sessionUpdate: "tool_call", toolCallId: "rep-read", title: "Read data.md", kind: "read", status: "completed" });
              chunk("\nBoth charts agree.");
              log({ reportDone: true });
              done({ inputTokens: 5, outputTokens: 3 });
            })();
            break;
          }
          case "finished silently":
          case "finished silently with a link":
          case "finished silently with an image":
          case "finished silently with a late image": {
            // agy records its finished answer in its brain transcript (a background task still RUNNING),
            // streams only its start, and never ends the prompt (2026-12-09, brain ac87b8e7 step 144).
            // "with a link": the answer opens with a link to a file in the session's folder, which the
            // router rewrites in what it streams.
            const logs = path.join(process.env.RIPPLE_TEST_AGY_BRAIN, current.id, ".system_generated", "logs");
            fs.mkdirSync(logs, { recursive: true });
            const at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
            const lead = scenario === "finished silently with a link" ? `See [the notes](${path.join(current.cwd, "docs", "a.md")}). `
              : scenario === "finished silently with an image" ? `![shot](${path.join(current.cwd, "in.png")})\n\n` : "";
            // "with a late image": the image is linked only in the part agy never streamed.
            const tail = scenario === "finished silently with a late image" ? ` See ![shot](${path.join(current.cwd, "in.png")}).` : "";
            const steps = [
              { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: at, content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` },
              { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: at, content: "", tool_calls: [{ name: "run_command" }] },
              { step_index: 2, source: "SYSTEM", type: "GENERIC", status: "RUNNING", created_at: at, content: "Tool is running as a background task with task id task-2" },
              { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: at, content: `${lead}Here is the full final answer.${tail}` },
            ];
            fs.writeFileSync(path.join(logs, "transcript_full.jsonl"), steps.map((step) => JSON.stringify(step)).join("\n") + "\n");
            chunk(`${lead}Here is the`);
            break;
          }
          case "delegate workers then steer": {
            // agy delegates two workers and is blocked in the call's short wait; a steer meanwhile waits for it.
            // Once it has the steer, agy answers the person and ends its turn: the workers run on in the
            // background and their reports come later as a message (2026-12-11: no `wait_workers`).
            const server = current.mcpServers?.[0];
            const me = running;
            let release;
            let text = "";
            const call = async (name, args) => {
              const res = await fetch(server.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
              return (await res.json()).result?.content?.[0]?.text ?? "";
            };
            me.inTool = new Promise((r) => { release = r; });
            me.afterSteer = async (steerId) => {
              if (running?.id !== steerId) return;
              running = undefined;
              answer(steerId, { stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 2 } });
            };
            void (async () => {
              text = await call("delegate_workers", { workers: [{ description: "UI check", task: "Check UI" }, { description: "API check", task: "Check API" }] });
              log({ toolResult: text });
              release();
              if (running === me && !me.steerWaits) {
                chunk(`workers: ${text}`);
                done({ inputTokens: 20, outputTokens: 10 });
              }
            })();
            break;
          }
          case "delegate worker":
          case "delegate workers":
          case "delegate workers then link":
          case "delegate plan": {
            const server = current.mcpServers?.[0];
            if (!server?.url) {
              chunk("NO_MCP");
              done();
              break;
            }
            const askPerm = (toolCall, options = [{ optionId: "yes", kind: "allow_once", name: "Allow" }, { optionId: "no", kind: "reject_once", name: "Reject" }]) => new Promise((resolve) => {
              // A string id, as agy 1.5.27 sends its permission requests (mcp-permission-shape.log).
              const reqId = String(nextRequest++);
              permissions.set(reqId, (res) => resolve(res?.outcome?.outcome === "selected" ? res.outcome.optionId : "cancelled"));
              send({
                id: reqId,
                method: "session/request_permission",
                params: {
                  sessionId: current.id,
                  toolCall,
                  options,
                },
              });
            });
            const rpc = async (m, p = {}) => {
              const res = await fetch(server.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: m, params: p }) });
              return res.json();
            };
            void (async () => {
              try {
                let editPerm = "";
                if (scenario === "delegate plan") {
                  editPerm = await askPerm({ toolCallId: "e1", title: "Write secret.txt", kind: "edit" });
                }
                const toolName = scenario.startsWith("delegate workers") ? "delegate_workers" : "delegate_worker";
                // An MCP tool's permission request as agy 1.5.27 sends it (mcp-permission-shape.log).
                const mcp = { Arguments: {}, ServerName: "ripple", ToolName: toolName };
                const workerPerm = await askPerm({
                  sessionUpdate: "tool_call",
                  toolCallId: "w1",
                  name: "call_mcp_tool",
                  args: mcp,
                  status: "pending",
                  title: `MCP Tool ${toolName}`,
                  kind: "execute",
                  rawInput: mcp,
                }, [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]);
                if (workerPerm !== "allow") {
                  chunk(`WORKER_DENIED:${workerPerm}`);
                  done();
                  return;
                }
                await rpc("initialize", {});
                const listed = await rpc("tools/list", {});
                const toolNames = (listed.result?.tools ?? []).map((t) => t.name).join(",");
                const callArgs = scenario.startsWith("delegate workers")
                  ? { workers: [{ description: "UI check", task: "Check UI", tier: "light", domain: "ui" }, { description: "API check", task: "Check API", tier: "hard", domain: "backend" }] }
                  : { description: "Review patch", task: "Inspect diff", tier: "standard", domain: "review" };
                const called = await rpc("tools/call", { name: toolName, arguments: callArgs });
                const text = called.result?.content?.[0]?.text ?? "";
                chunk(`${editPerm ? `edit=${editPerm} ` : ""}tools=${toolNames} isError=${Boolean(called.result?.isError)} :: ${text}`);
                if (scenario === "delegate workers then link") {
                  // The answer that follows the delegation links a report agy wrote in its brain folder (2026-12-11, saju-app).
                  const dir = path.join(process.env.RIPPLE_TEST_AGY_BRAIN, current.id);
                  fs.mkdirSync(dir, { recursive: true });
                  fs.writeFileSync(path.join(dir, "report_v8.md"), "REPORT-V8");
                  chunk(`\nThe report: [report_v8.md](${fileUrl(path.join(dir, "report_v8.md"))}#L1-L2) and also [again](${path.join(dir, "report_v8.md")}).`);
                }
                // RIPPLE_TEST_AGY_HOLD_MS: the turn ends this long after the delegate call returned, so a prompt sent as the
                // call is answered (a notification beside the Agent calls' result) lands in the running prompt, as a steer.
                if (process.env.RIPPLE_TEST_AGY_HOLD_MS) await new Promise((resolve) => setTimeout(resolve, Number(process.env.RIPPLE_TEST_AGY_HOLD_MS)));
                done({ inputTokens: 20, outputTokens: 10 });
              } catch (err) {
                chunk(`MCP_ERR:${err instanceof Error ? err.message : String(err)}`);
                done();
              }
            })();
            break;
          }
          default: {
            const asksSummary = text.includes("Write a handover note for this conversation.") || text.startsWith("That was not the handover note.");
            // As agy did on 2026-12-15/16 (TabRipple): told the transcript and the summary request, it starts on
            // the work instead (reads a file) and writes no summary. "summary-works-first": the first such
            // prompt only; "summary-works": every one.
            const worksFirst = asksSummary && fs.existsSync(path.join(state, "summary-works-first"));
            if (worksFirst || (asksSummary && fs.existsSync(path.join(state, "summary-works")))) {
              if (worksFirst) fs.rmSync(path.join(state, "summary-works-first"));
              update({ sessionUpdate: "tool_call", toolCallId: `sw${current.prompts.length}`, title: "Read export-public.py", kind: "read", status: "in_progress" });
              update({ sessionUpdate: "tool_call_update", toolCallId: `sw${current.prompts.length}`, kind: "read", status: "completed" });
              chunk("Let me check the exported files first.");
              done({ inputTokens: 12, outputTokens: 2 });
              break;
            }
            // "summary-unclosed-first": the first such prompt only is answered with a `<summary>` that is opened and never closed.
            if (text.includes("Write a handover note for this conversation.") && fs.existsSync(path.join(state, "summary-unclosed-first"))) {
              fs.rmSync(path.join(state, "summary-unclosed-first"));
              chunk("Starting the note.\n<summary>\nHalf a note that never closes");
              done({ inputTokens: 12, outputTokens: 2 });
              break;
            }
            // The router's summary request (a throwaway compaction, or one in the conversation's session) is
            // answered as agy answers it: one `<summary>` block, the session's `info` line after it.
            chunk(asksSummary ? `<summary>\nThe handover note.\n</summary>\n${info()}` : info());
            done({ inputTokens: 12, outputTokens: 2 });
          }
        }
        break;
      }
      default:
        if (id !== undefined) fail(id, { code: -32601, message: `Method not found: ${method}` });
    }
  }
  // "linger": its input closed, the process stays until a SIGKILL.
  if (fs.existsSync(path.join(state, "linger"))) await new Promise(() => {});
}
