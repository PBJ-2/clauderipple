#!/usr/bin/env node
// Scripted ACP agent for proxy-google.test.ts. Runs from the same isolated cwd as agy.
import assert from "node:assert/strict";
import fs from "node:fs";
import readline from "node:readline";

const reply = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
const sessionId = "test-session";
function chunk(text) {
  console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } }));
}
let mcp, pending;
const configOptions = [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "initial", options: [{ value: "gemini-acp", name: "Test Gemini" }] }];
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  switch (method) {
    case "initialize":
      assert.deepEqual(params.clientCapabilities, {});
      reply(id, { protocolVersion: 1, agentCapabilities: {} });
      break;
    case "session/new":
      assert.equal(fs.realpathSync(params.cwd), process.cwd());
      assert.match(fs.readFileSync(".agents/agents/clauderipple/agent.md", "utf8"), /tools: \[send_message\]/);
      if (process.env.RIPPLE_TEST_AGY_REQUIRE_LOGIN === "1") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required" } }));
        break;
      }
      mcp = params.mcpServers[0];
      reply(id, { sessionId, configOptions });
      break;
    case "session/set_config_option":
      assert.equal(params.value, "gemini-acp");
      reply(id, { configOptions: [] });
      break;
    case "session/prompt":
      const scenario = params.prompt.at(-1)?.text;
      if (scenario === "stop" || scenario === "budget") {
        chunk("answer</bl");
        chunk("ock>EXTRA");
        // Never finish: a local stop has to release the session itself.
        break;
      }
      if (scenario === "quota" || scenario === "rate") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: "RESOURCE_EXHAUSTED", data: {
          reason: scenario === "quota" ? "QUOTA_EXHAUSTED" : "RATE_LIMIT_EXCEEDED", details: [{ retryDelay: "180s" }],
        } } }));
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
      await rpc("tools/call", { name: "Lookup", arguments: { key: "abc" } });
  }
}
