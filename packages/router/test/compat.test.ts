import { test } from "node:test";
import assert from "node:assert/strict";
import { clampEffort, forwardCompatibleHeader, resolveCompatibleCaps, sanitizeForCompatible, STRICT_COMPAT_CAPS } from "../src/compat.ts";

const enabled = { ...STRICT_COMPAT_CAPS, thinking: "enabled" as const, effortLevels: ["low", "medium", "high"] };

test("sanitizeForCompatible removes Anthropic-only request features and expands deferred tools", () => {
  const input = {
    thinking: { type: "adaptive", display: "updates", block_binding: { type: "enabled" } },
    context_management: { edits: [] },
    container: { id: "container" },
    thread: { type: "create" },
    diagnostics: { x: true },
    output_config: { effort: "xhigh", other: "discard" },
    tools: [
      { type: "custom", name: "kept", defer_loading: true, input_schema: {} },
      { type: "computer_20250124", name: "computer" },
      { name: "implicit-custom", defer_loading: true },
    ],
    tool_choice: { type: "tool", name: "computer" },
    system: [{ type: "text", text: "system", cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }],
  };
  const result = sanitizeForCompatible(input, enabled);
  assert.deepEqual(result.json.thinking, { type: "enabled", budget_tokens: 8192 });
  assert.equal("context_management" in result.json, false);
  assert.equal("container" in result.json, false);
  assert.equal("thread" in result.json, false);
  assert.equal("diagnostics" in result.json, false);
  assert.deepEqual(result.json.output_config, { effort: "high" });
  assert.deepEqual(result.json.tools, [{ type: "custom", name: "kept", input_schema: {} }, { name: "implicit-custom" }]);
  assert.equal("tool_choice" in result.json, false);
  assert.ok(result.changes.includes("thinking adaptive→enabled"));
  assert.ok(result.changes.includes("context_management"));
  assert.ok(result.changes.includes("defer_loading×2"));
  assert.ok(result.changes.includes("server_tools×1"));
  assert.ok(result.changes.includes("tool_choice"));
  assert.ok(result.changes.includes("effort xhigh→high"));
  // Default cacheControl is deliberately permissive: the caller's blocks keep their breakpoints, and
  // the line withdrawing the dropped tool's instructions comes after them.
  const system = result.json.system as { type: string; text: string }[];
  assert.deepEqual(system.slice(0, 1), input.system);
  assert.match(system[1]!.text, /^Not available in this session: `computer`\. /);
  assert.equal(system.length, 2);
  assert.ok(result.changes.includes("server_tool_note"));
  assert.deepEqual(result.json.messages, input.messages);
  assert.equal((input.tools[0] as { defer_loading?: boolean }).defer_loading, true, "input remains pure");
});

test("a model's own ladder keeps Anthropic effort even when the provider declares none", () => {
  const caps = resolveCompatibleCaps(undefined, { effortLevels: ["low", "medium", "high", "xhigh"] });
  const result = sanitizeForCompatible({ output_config: { effort: "xhigh" } }, caps);
  assert.deepEqual(result.json.output_config, { effort: "xhigh" });
});

test("sanitizeForCompatible drops adaptive thinking and effort under strict defaults", () => {
  const result = sanitizeForCompatible({
    thinking: { type: "adaptive", display: "updates", block_binding: {} },
    output_config: { effort: "xhigh" },
  }, STRICT_COMPAT_CAPS);
  assert.deepEqual(result.json, {});
  assert.deepEqual(result.changes, ["thinking", "effort xhigh→removed"]);
});

test("a provider that takes adaptive thinking keeps it, without the Claude-only fields, and keeps its effort", () => {
  const caps = { ...STRICT_COMPAT_CAPS, thinking: "adaptive" as const, effortLevels: ["low", "medium", "high", "xhigh", "max"] };
  const result = sanitizeForCompatible({
    thinking: { type: "adaptive", display: "omitted", block_binding: { type: "enabled" } },
    output_config: { effort: "high" },
  }, caps);
  assert.deepEqual(result.json.thinking, { type: "adaptive" });
  assert.deepEqual(result.json.output_config, { effort: "high" });
  assert.deepEqual(result.changes, ["thinking"]);
});

test("the MiniMax preset passes adaptive thinking on", () => {
  assert.equal(resolveCompatibleCaps({ thinking: "adaptive" }).thinking, "adaptive");
  assert.equal(resolveCompatibleCaps({ thinking: "adaptive" }, { thinking: "enabled" }).thinking, "enabled", "a config override still wins");
});

test("sanitizeForCompatible strips non-adaptive thinking decorations and cache_control only when disabled", () => {
  const result = sanitizeForCompatible({
    thinking: { type: "enabled", budget_tokens: 100, display: "updates", block_binding: {} },
    system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: [{ type: "text", text: "u", cache_control: { type: "ephemeral" } }] }],
  }, { ...STRICT_COMPAT_CAPS, cacheControl: false });
  assert.deepEqual(result.json.thinking, { type: "enabled", budget_tokens: 100 });
  assert.deepEqual(result.json.system, [{ type: "text", text: "s" }]);
  assert.deepEqual(result.json.messages, [{ role: "user", content: [{ type: "text", text: "u" }] }]);
  assert.ok(result.changes.includes("thinking"));
  assert.ok(result.changes.includes("cache_control×2"));
});

test("effort clamping is table-driven", () => {
  for (const row of [
    { requested: "xhigh", supported: ["low", "medium", "high"], expected: "high" },
    { requested: "max", supported: ["low", "high"], expected: "high" },
    { requested: "medium", supported: ["low", "high", "max"], expected: "high" },
    { requested: "medium", supported: ["high", "low"], expected: "high", note: "a tie goes up whatever the listing order" },
    { requested: "ultra", supported: ["low", "medium", "high", "xhigh", "max"], expected: "max" },
    { requested: "weird", supported: ["medium", "high"], expected: "medium" },
  ]) {
    assert.equal(clampEffort(row.requested, row.supported), row.expected, JSON.stringify(row));
  }
});

test("only an explicit beta capability forwards anthropic-beta", () => {
  assert.equal(forwardCompatibleHeader("anthropic-beta", STRICT_COMPAT_CAPS), false);
  assert.equal(forwardCompatibleHeader("anthropic-version", STRICT_COMPAT_CAPS), true);
  assert.equal(forwardCompatibleHeader("anthropic-beta", { ...STRICT_COMPAT_CAPS, betas: true }), true);
});

test("provider caps override a preset one field at a time", () => {
  assert.deepEqual(resolveCompatibleCaps({ effortLevels: ["low"], thinking: "enabled", betas: true }, { effortLevels: ["high"], cacheControl: false }), {
    effortLevels: ["high"], thinking: "enabled", betas: true, cacheControl: false, serverTools: false,
  });
});

// DeepSeek runs `web_search` itself on its Anthropic endpoint (measured 2026-09-17, undocumented).
// Dropping it there threw away a capability the user was already paying for, and silently.
test("a provider that runs server tools keeps them; one that does not still loses them", () => {
  const request = () => ({
    model: "m",
    messages: [],
    tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 8 }, { type: "custom", name: "Read" }],
    tool_choice: { type: "tool", name: "web_search" },
  });

  const kept = sanitizeForCompatible(request(), { ...STRICT_COMPAT_CAPS, serverTools: true });
  assert.deepEqual((kept.json.tools as { name: string }[]).map((t) => t.name), ["web_search", "Read"]);
  assert.equal("tool_choice" in kept.json, true, "the choice stands when the tool does");
  assert.equal(kept.changes.some((c) => c.startsWith("server_tools")), false);

  const dropped = sanitizeForCompatible(request(), STRICT_COMPAT_CAPS);
  assert.deepEqual((dropped.json.tools as { name: string }[]).map((t) => t.name), ["Read"]);
  assert.equal("tool_choice" in dropped.json, false);
  assert.ok(dropped.changes.includes("server_tools×1"));
});

// Issue #51: DeepSeek's Anthropic endpoint refuses the whole request over the Artifact tool's
// `^[^\0]*$`. Only the escape class a strict engine will not compile goes; ordinary patterns stay.
test("a tool schema loses the patterns a strict regex engine refuses, and only those", () => {
  const input = {
    model: "m",
    messages: [],
    tools: [{
      name: "Artifact",
      input_schema: {
        type: "object",
        properties: {
          file_paths: { type: "array", items: { type: "string", pattern: "^[^\\0]*$" } },
          slug: { type: "string", pattern: "^[a-z]+$" },
        },
      },
    }],
  };
  const result = sanitizeForCompatible(input, STRICT_COMPAT_CAPS);
  type Props = { file_paths: { items: { pattern?: string } }; slug: { pattern?: string } };
  const [tool] = result.json.tools as { input_schema: { properties: Props } }[];
  assert.equal(tool?.input_schema.properties.file_paths.items.pattern, undefined);
  assert.equal(tool?.input_schema.properties.slug.pattern, "^[a-z]+$");
  assert.ok(result.changes.includes("pattern×1"));
  assert.equal(input.tools[0]?.input_schema.properties.file_paths.items.pattern, "^[^\\0]*$", "input remains pure");

  const clean = sanitizeForCompatible({ model: "m", messages: [], tools: [{ name: "Read", input_schema: { type: "object" } }] }, STRICT_COMPAT_CAPS);
  assert.equal(clean.changes.some((c) => c.startsWith("pattern")), false);
});

// Claude Code explains the advisor in text on every subagent (CLI 2.1.286). Where the declaration is
// dropped, the text is withdrawn; where the provider keeps server tools, nothing is added.
test("a dropped server tool's instructions are withdrawn, whatever shape the system prompt has", () => {
  const advisor = { type: "advisor_20260301", name: "advisor", model: "claude-fable-5-1" };
  const read = { type: "custom", name: "Read" };
  const note = /^Not available in this session: `advisor`\. /;

  const asString = sanitizeForCompatible({ system: "You are Claude Code.", tools: [advisor, read], messages: [] }, STRICT_COMPAT_CAPS);
  const [head, tail] = String(asString.json.system).split("\n\n");
  assert.equal(head, "You are Claude Code.");
  assert.match(tail!, note);

  const none = sanitizeForCompatible({ tools: [advisor, read], messages: [] }, STRICT_COMPAT_CAPS);
  assert.match(String(none.json.system), note, "no system prompt: the note becomes it");

  const kept = sanitizeForCompatible({ system: "s", tools: [advisor, read], messages: [] }, { ...STRICT_COMPAT_CAPS, serverTools: true });
  assert.equal(kept.json.system, "s", "a provider that keeps server tools gets no note");
  assert.equal(kept.changes.includes("server_tool_note"), false);

  const plain = sanitizeForCompatible({ system: "s", tools: [read], messages: [] }, STRICT_COMPAT_CAPS);
  assert.equal(plain.json.system, "s", "no server tool, no note");
});

// The billing header carries fields Claude Code rewrites every turn (`cc_prompt_id`, `cc_prev_req`,
// `cc_turn_origin`) and sits at the head of the system prompt, so on a vendor with a plain
// stable-prefix cache it costs the whole request. Measured 2026-09-25 on Bailian DeepSeek:
// cached=0 on every one of 399 requests over two days (69.8M input tokens), and ~3.6k of ~3.7k
// cached in a controlled pair once the block was held constant.
test("the per-turn billing header is dropped, and a system that was only the header goes with it", () => {
  const header =
    "x-anthropic-billing-header: cc_version=2.1.280; cc_entrypoint=claude-desktop; " +
    "cch=00000; cc_prompt_id=5d64fb90-dd33-47f1-9733-dd4ebb282e7e; cc_turn_origin=human;";

  const withBlocks = sanitizeForCompatible({
    model: "m",
    messages: [],
    system: [{ type: "text", text: header }, { type: "text", text: "You are a Claude agent." }],
  }, STRICT_COMPAT_CAPS);
  assert.deepEqual(withBlocks.json.system, [{ type: "text", text: "You are a Claude agent." }]);
  assert.ok(withBlocks.changes.includes("billing_header×1"));

  const stringForm = sanitizeForCompatible({
    model: "m",
    messages: [],
    system: `${header}\n\nYou are a Claude agent.`,
  }, STRICT_COMPAT_CAPS);
  assert.equal(stringForm.json.system, "You are a Claude agent.");

  const onlyHeader = sanitizeForCompatible({
    model: "m",
    messages: [],
    system: [{ type: "text", text: header }],
  }, STRICT_COMPAT_CAPS);
  assert.equal("system" in onlyHeader.json, false);

  // A block that merely mentions the header further down is content, not telemetry.
  const midText = sanitizeForCompatible({
    model: "m",
    messages: [],
    system: [{ type: "text", text: "see x-anthropic-billing-header: later" }],
  }, STRICT_COMPAT_CAPS);
  assert.deepEqual(midText.json.system, [{ type: "text", text: "see x-anthropic-billing-header: later" }]);
  assert.equal(midText.changes.some((c) => c.startsWith("billing_header")), false);
});

// Issue #92: Claude Code 2.1.308+ puts SessionStart hook context and deferred-tool deltas in
// mid-conversation system messages, carrying `tool_addition`/`tool_removal` blocks a vendor's
// Anthropic skin refuses (400 `Invalid Anthropic Messages API request`) for the whole request.
const addition = (name: string, extra: Record<string, unknown> = {}) => ({
  type: "tool_addition",
  tool: { type: "tool_definition", definition: { name, description: `${name} tool`, input_schema: { type: "object" }, ...extra } },
});

test("mid-conversation system messages become user turns and their deferred tools join tools", () => {
  const hookText = "SessionStart hook additional context: ripple";
  const input = {
    model: "m",
    tools: [{ type: "custom", name: "Read", input_schema: { type: "object" } }],
    messages: [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      {
        role: "system",
        content: [{ type: "text", text: hookText }, addition("mcp__ripple__status", { eager_input_streaming: true })],
      },
      { role: "developer", content: [{ type: "text", text: "also context" }] },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
    ],
  };
  const snapshot = structuredClone(input);
  const result = sanitizeForCompatible(input, STRICT_COMPAT_CAPS);
  const messages = result.json.messages as { role: string; content: unknown }[];
  assert.deepEqual(messages.map((message) => message.role), ["user", "user", "user", "assistant"]);
  assert.equal(messages.length, 4, "a folded turn is not merged into the user message before it");
  assert.deepEqual(messages[1]?.content, [{ type: "text", text: hookText }], "the text goes out byte for byte, with no prefix");
  assert.deepEqual(result.json.tools, [
    { type: "custom", name: "Read", input_schema: { type: "object" } },
    { name: "mcp__ripple__status", description: "mcp__ripple__status tool", input_schema: { type: "object" } },
  ], "the lifted definition is appended after the caller's tools, without eager_input_streaming");
  assert.deepEqual(result.changes, ["system_role×2", "tool_addition×1"]);
  assert.deepEqual(input, snapshot, "input remains pure");
});

test("a lifted tool is added once, never beside a declared one, in the order the messages named it", () => {
  const input = {
    model: "m",
    tools: [{ type: "custom", name: "declared" }],
    messages: [
      { role: "system", content: [{ type: "text", text: "a" }, addition("one"), addition("declared")] },
      { role: "system", content: [{ type: "text", text: "b" }, addition("two"), addition("one")] },
    ],
  };
  const result = sanitizeForCompatible(input, STRICT_COMPAT_CAPS);
  assert.deepEqual((result.json.tools as { name: string }[]).map((tool) => tool.name), ["declared", "one", "two"]);
  // `tool_addition` counts the blocks folded out of the messages, as `billing_header` does: the
  // blocks are the change, whether or not the tool was one the request had already declared.
  assert.deepEqual(result.changes, ["system_role×2", "tool_addition×4"]);
});

test("a message that held only an extension block goes whole; the changes count what went out", () => {
  const result = sanitizeForCompatible({
    model: "m",
    messages: [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "system", content: [addition("late")] },
      { role: "system", content: [{ type: "tool_removal", tool: { type: "tool_reference", name: "Read" } }] },
    ],
  }, STRICT_COMPAT_CAPS);
  assert.deepEqual(result.json.messages, [{ role: "user", content: [{ type: "text", text: "hi" }] }]);
  assert.deepEqual((result.json.tools as { name: string }[]).map((tool) => tool.name), ["late"]);
  // Both emptied messages are dropped rather than turned into user turns, so no `system_role`.
  assert.deepEqual(result.changes, ["tool_addition×1", "tool_removal×1"]);
});

test("a lifted tool's schema is scrubbed like any other", () => {
  const result = sanitizeForCompatible({
    model: "m",
    messages: [{
      role: "system",
      content: [{
        type: "text",
        text: "ctx",
      }, addition("Artifact", {
        input_schema: {
          type: "object",
          properties: {
            paths: { type: "array", items: { type: "string", pattern: "^[^\\0]*$" } },
            slug: { type: "string", pattern: "^[a-z]+$" },
          },
        },
      })],
    }],
  }, STRICT_COMPAT_CAPS);
  type Props = { paths: { items: { pattern?: string } }; slug: { pattern?: string } };
  const [tool] = result.json.tools as { input_schema: { properties: Props } }[];
  assert.equal(tool?.input_schema.properties.paths.items.pattern, undefined);
  assert.equal(tool?.input_schema.properties.slug.pattern, "^[a-z]+$");
  assert.ok(result.changes.includes("pattern×1"));
});

test("a provider without server tools drops a lifted server tool and withdraws its instructions", () => {
  const request = () => ({
    model: "m",
    messages: [{
      role: "system",
      content: [{ type: "text", text: "ctx" }, addition("web_search", { type: "web_search_20250305" })],
    }],
    tool_choice: { type: "tool", name: "web_search" },
  });

  const dropped = sanitizeForCompatible(request(), STRICT_COMPAT_CAPS);
  assert.equal("tools" in dropped.json, false, "nothing left to declare: no empty tools array either");
  assert.equal("tool_choice" in dropped.json, false);
  assert.ok(dropped.changes.includes("server_tools×1"));
  assert.ok(dropped.changes.includes("server_tool_note"));
  assert.match(String(dropped.json.system), /^Not available in this session: `web_search`\./);

  // A provider that runs server tools keeps the lifted definition, and gets no note.
  const kept = sanitizeForCompatible(request(), { ...STRICT_COMPAT_CAPS, serverTools: true });
  assert.deepEqual((kept.json.tools as { name: string }[]).map((tool) => tool.name), ["web_search"]);
  assert.equal("tool_choice" in kept.json, true);
  assert.equal("system" in kept.json, false);
});

test("tool_removal blocks leave their message and leave the declared tools alone", () => {
  const tools = [{ type: "custom", name: "Read" }];
  const input = {
    model: "m",
    tools,
    messages: [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "system", content: [{ type: "text", text: "withdrawn" }, { type: "tool_removal", tool: { type: "tool_reference", name: "Read" } }] },
    ],
  };
  const result = sanitizeForCompatible(input, STRICT_COMPAT_CAPS);
  assert.equal(result.json.tools, tools, "a removal changes no declaration");
  assert.deepEqual(result.json.messages, [
    { role: "user", content: [{ type: "text", text: "hi" }] },
    { role: "user", content: [{ type: "text", text: "withdrawn" }] },
  ]);
  assert.deepEqual(result.changes, ["system_role×1", "tool_removal×1"]);
  assert.equal(input.messages[1]?.content.length, 2, "input remains pure");
});

test("a request with no extensions keeps the caller's own arrays", () => {
  const messages = [{ role: "user", content: [{ type: "text", text: "hi" }] }];
  const tools = [{ type: "custom", name: "Read" }];
  const result = sanitizeForCompatible({ model: "m", messages, tools }, STRICT_COMPAT_CAPS);
  assert.equal(result.json.messages, messages);
  assert.equal(result.json.tools, tools);
  assert.deepEqual(result.changes, []);
});
