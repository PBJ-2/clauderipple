#!/usr/bin/env node
// Scripted ACP agent for proxy-google.test.ts. Runs from the same isolated cwd as agy.
import assert from "node:assert/strict";
import fs from "node:fs";
import readline from "node:readline";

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
