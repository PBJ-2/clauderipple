import test from "node:test";
import assert from "node:assert/strict";
import { openToolBridge } from "../src/providers/google/acp-tools.ts";

test("ACP accepts current agy MCP permission titles only for currently offered client tools", async () => {
  const bridge = await openToolBridge([{ name: "connection_check", description: "diagnostic", parametersJsonSchema: { type: "object", properties: {} } }], () => {});
  try {
    assert.equal(bridge.allows("MCP Tool connection_check"), true);
    assert.equal(bridge.allows("Run mcp_client_connection_check"), true);
    assert.equal(bridge.allows("MCP Tool run_command"), false);
    assert.equal(bridge.allows("Run command: connection_check"), false);
    assert.equal(bridge.allows("MCP Tool connection_check extra"), false);
    assert.equal(bridge.allows(undefined), false);
    bridge.allow([]);
    assert.equal(bridge.allows("MCP Tool connection_check"), false);
    assert.equal(bridge.allows("Run mcp_client_connection_check"), false);
  } finally { bridge.close(); }
});
