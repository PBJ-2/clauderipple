import { test } from "node:test";
import assert from "node:assert/strict";
import { bridgeSpawnModelArg, buildBridgePrompt, parseBridgePoll, resolveBridgeSubagentType } from "../../packages/mod/hooks/worker-bridge.ts";

test("parseBridgePoll keeps valid jobs for the current session and drops malformed or other-session rows", () => {
  const validId = "wk_0123456789abcdef";
  const cancelledId = "wk_fedcba9876543210";
  const parsed = parseBridgePoll({
    jobs: [
      { jobId: validId, session: "s-1", description: "  Review diff  ", task: "Check auth.ts", tier: "hard", domain: "review", cwd: "/repo" },
      { jobId: "wk_1111111111111111", session: "other-session", description: "Other", task: "Skip me" },
      { jobId: "bad-id", session: "s-1", description: "Bad", task: "Skip me" },
      { jobId: "wk_2222222222222222", session: "s-1", description: "", task: "Empty desc" },
    ],
    cancelled: [cancelledId, "not-an-id"],
  }, "s-1");
  assert.equal(parsed.jobs.length, 1);
  assert.deepEqual(parsed.jobs[0], {
    jobId: validId,
    session: "s-1",
    description: "Review diff",
    task: "Check auth.ts",
    tier: "hard",
    domain: "review",
    cwd: "/repo",
  });
  assert.deepEqual(parsed.cancelled, [cancelledId]);
});

test("buildBridgePrompt formats tier/domain and explicit model + reason markers cleanly", () => {
  assert.equal(
    buildBridgePrompt({ jobId: "wk_0123456789abcdef", session: "s-1", description: "UI polish", task: "Fix button", tier: "light", domain: "ui" }),
    "[[ripple: light ui]]\nFix button",
  );
  assert.equal(
    buildBridgePrompt({ jobId: "wk_0123456789abcdef", session: "s-1", description: "Default", task: "Do thing", domain: "general" }),
    "[[ripple: standard]]\nDo thing",
  );
  assert.equal(
    buildBridgePrompt({
      jobId: "wk_0123456789abcdef",
      session: "s-1",
      description: "Sol review",
      task: "Check edge cases",
      model: "gpt-6-1-sol@high",
      modelReason: 'user "솔한테 맡겨"',
    }),
    '[[ripple: gpt-6-1-sol@high]]\nModel reason: user "솔한테 맡겨"\nCheck edge cases',
  );
});

test("resolveBridgeSubagentType uses ripple:auto when enabled and falls back when agentAuto is off", () => {
  const base = { jobId: "wk_0123456789abcdef", session: "s-1", description: "Task", task: "Work" };
  assert.equal(resolveBridgeSubagentType(base, "auto", ["gpt-6-1-sol"]), "ripple:auto");
  assert.equal(resolveBridgeSubagentType(base, "all", ["gpt-6-1-sol"]), "ripple:auto");
  assert.equal(resolveBridgeSubagentType(base, "off", ["gpt-6-1-sol"]), "general-purpose");
  assert.equal(resolveBridgeSubagentType({ ...base, model: "GPT-6-1-SOL" }, "off", ["gpt-6-1-sol"]), "gpt-6-1-sol");
});

test("bridgeSpawnModelArg keeps only Agent-tool enum aliases and omits concrete/routed/pinned ids", () => {
  assert.equal(bridgeSpawnModelArg(undefined, "ripple:auto"), undefined);
  assert.equal(bridgeSpawnModelArg("haiku", "ripple:auto"), "haiku");
  assert.equal(bridgeSpawnModelArg("claude-haiku-4-5-20251001", "ripple:auto"), "haiku");
  assert.equal(bridgeSpawnModelArg("claude-sonnet-4-6@medium", "ripple:auto"), "sonnet");
  assert.equal(bridgeSpawnModelArg("claude-opus-4-6[1m]", "general-purpose"), "opus");
  assert.equal(bridgeSpawnModelArg("gpt-5.4-mini@low", "ripple:auto"), undefined);
  assert.equal(bridgeSpawnModelArg("gpt-5.4-mini@low", "codex-5-4-mini"), undefined);
  assert.equal(bridgeSpawnModelArg("claude-sonnet-4-6@medium", "claude-sonnet-work"), undefined);
  assert.equal(bridgeSpawnModelArg("anthropic#f952fac6:claude-sonnet-4-6@high", "ripple:auto"), undefined);
});
