import test from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay, setImmediate as nextTick } from "node:timers/promises";
import { PermissionQueue } from "../src/permissions.ts";
import { EventLog } from "../src/eventlog.ts";
import { MessageReceipts } from "../src/receipts.ts";
import { SendQueue, WithdrawnError } from "../src/queue.ts";
import { reduce, timelineItems } from "../web/timeline.ts";
import { sessionGroup, sidebarState } from "../web/sidebar.ts";
import { INLINE_CAP, WATCH_IDLE_MS } from "../src/protocol.ts";
import type { Effort, SessionEvent } from "../src/protocol.ts";
import { Sessions, modelArg, nextAttention, summarize, uuidFrom } from "../src/sessions.ts";
import { ModInbox } from "../src/mod-inbox.ts";
import { APPROVAL_FRESH_MS } from "../src/mod-approval.ts";
import { shownPlan } from "../src/task-plan.ts";
import { BridgeClient, CLI_NOT_LOGGED_IN, DESKTOP_MOD_OFFLINE, DESKTOP_MOD_OFFLINE_SEND, DesktopBlockedError, SETTINGS_BLOCKED } from "../src/bridge-client.ts";
import { transcriptEvents, type DesktopProcess, type SubagentState } from "../src/desktop.ts";
import type { CanUseTool, PermissionAnswer, QueryFn, SdkUserMessage, SessionsOptions } from "../src/sessions.ts";
import { posixModes, posixPaths } from "../../../test/capabilities.ts";
import { APP_UNREAD_GRACE_MS } from "../src/sidebar.ts";
import { claudeAppData } from "./app-data.ts";
import { signatureOf } from "./narration-signature.ts";

// Limits for a stalled test, not for a slow one: a passing test never waits them out. 4.5 s and 2 s
// ran out on a loaded Windows CI runner while the host was still answering (2026-10-29, #98).
const TEST_TIMEOUT = 15_000;
const WAIT_LIMIT = 10_000;

const router = {
  status: async () => ({ ok: true, proxyEnv: { HTTPS_PROXY: "http://127.0.0.1:1" } }),
  figures: async () => ({ effort: null, cachePct: null, contextPct: null, fiveHourPct: null, fiveHourResetAt: null, workers: [], at: Date.now() }),
  models: async () => [],
} satisfies SessionsOptions["router"] & { models: () => Promise<never[]> };

function scriptedQuery(script: { permission?: boolean; toolOutput?: unknown; images?: boolean; thinking?: boolean; narration?: boolean; sendFile?: string; failure?: { text: string; as: "result" | "throw" } } = {}, sdkId = "sdk-1") {
  const options: Record<string, unknown>[] = [];
  const users: SdkUserMessage[] = [];
  const answers: PermissionAnswer[] = [];
  const suggestions = [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "ls" }], behavior: "allow", destination: "session" }];
  const spies = { modeError: null as Error | null, setPermissionMode: [] as import('../src/protocol.ts').PermissionMode[], interrupt: 0, setModel: [] as (string | undefined)[], close: 0 };
  const queryFn: QueryFn = params => {
    options.push(params.options);
    return {
      async *[Symbol.asyncIterator]() {
        let turn = 0;
        for await (const user of params.prompt) {
          users.push(user);
          if (turn++ === 0) yield { type: "system", subtype: "init", session_id: sdkId };
          const id = `m${turn}`;
          yield { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id } } };
          if (script.thinking) {
            // Two streamed indices, each finalized by an SDK message with local index zero.
            for (const index of [2, 4]) {
              const signature = script.narration && index === 4 ? signatureOf("narration") : "private signature";
              yield { type: "stream_event", event: { type: "content_block_start", index, content_block: { type: "thinking" } } };
              yield { type: "stream_event", event: { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: `thought ${index}` } } };
              yield { type: "stream_event", event: { type: "content_block_delta", index, delta: { type: "signature_delta", signature } } };
              yield { type: "assistant", message: { id, model: "x", content: [{ type: "thinking", thinking: `thought ${index} complete`, signature }] } };
            }
          }
          yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text: "po" } } };
          if (script.permission) {
            const fn = params.options.canUseTool;
            const abort = params.options.abortController;
            assert.equal(typeof fn, "function");
            assert.ok(abort instanceof AbortController);
            answers.push(await (fn as CanUseTool)("Bash", { command: "ls" }, { signal: abort.signal, suggestions, suppressAlwaysAllowRule: false }));
          }
          if (script.toolOutput !== undefined) {
            yield { type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: script.toolOutput, is_error: false }] } };
          }
          const image = { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from("sdk image").toString("base64") } };
          if (script.images) yield { type: "user", uuid: "sdk-image-user", message: { content: [image] } };
          yield { type: "assistant", parent_tool_use_id: null, message: { id, model: "x", content: [{ type: "text", text: "pong" }, ...(script.images ? [image] : []), ...(script.sendFile ? [{ type: "tool_use", id: "suf-1", name: "SendUserFile", input: { files: [script.sendFile], caption: "shot", status: "normal" } }] : [])] } };
          if (script.failure?.as === "throw") throw new Error(script.failure.text);
          if (script.failure?.as === "result") {
            yield { type: "result", subtype: "error", is_error: true, result: script.failure.text, duration_ms: 1, num_turns: 0 };
            return;
          }
          yield { type: "result", subtype: "success", is_error: false, duration_ms: 5, num_turns: 1, modelUsage: { x: { contextWindow: 1000 } } };
        }
      },
      interrupt: async () => { spies.interrupt++; },
      setModel: async model => { spies.setModel.push(model); },
      setPermissionMode: async mode => { if (spies.modeError) throw spies.modeError; spies.setPermissionMode.push(mode); },
      close: () => { spies.close++; },
    };
  };
  return { queryFn, options, users, answers, suggestions, spies };
}

/** A query boundary whose input reading, result delivery and control replies are independent. */
function controlledQueries(readInputs = true, waitForExit = false) {
  const queries: { options: Record<string, unknown>; users: SdkUserMessage[]; emit: (event: Record<string, unknown>) => void; closed: boolean; exitReply: ReturnType<typeof Promise.withResolvers<void>>; interruptReply: ReturnType<typeof Promise.withResolvers<void>>; modeReply: ReturnType<typeof Promise.withResolvers<void>> | null; modes: string[] }[] = [];
  const queryFn: QueryFn = params => {
    let wake = Promise.withResolvers<void>();
    const events: Record<string, unknown>[] = [];
    const control = { options: params.options, users: [] as SdkUserMessage[], closed: false, exitReply: Promise.withResolvers<void>(),
      interruptReply: Promise.withResolvers<void>(), modeReply: null as ReturnType<typeof Promise.withResolvers<void>> | null, modes: [] as string[],
      emit: (event: Record<string, unknown>) => { events.push(event); wake.resolve(); },
    };
    queries.push(control);
    if (readInputs || queries.length > 1) void (async () => { for await (const user of params.prompt) control.users.push(user); })();
    return {
      async *[Symbol.asyncIterator]() {
        while (!control.closed) {
          const event = events.shift();
          if (event) { yield event; continue; }
          await wake.promise;
          wake = Promise.withResolvers<void>();
        }
      },
      ...(waitForExit ? { processExited: control.exitReply.promise } : {}),
      interrupt: () => control.interruptReply.promise,
      setModel: async () => {},
      setPermissionMode: async mode => { control.modes.push(mode); await control.modeReply?.promise; },
      close: () => { control.closed = true; wake.resolve(); },
    };
  };
  return { queryFn, queries };
}

function fixture(t: TestContext, script: Parameters<typeof scriptedQuery>[0] = {}, extra: Partial<Pick<SessionsOptions, "handoff" | "log" | "queryFn" | "desktopProjects" | "desktopRegistry" | "desktopExternalRegistry" | "desktopProcesses" | "bridgeClient" | "desktopSidebar" | "now" | "onSessions" | "onLoginProblem" | "environmentRoot" | "environmentWaitMs" | "environmentPollMs" | "environmentModeMs" | "modOfferMs" | "modeReadbackMs" | "modResultMs" | "modCommandResultMs" | "away" | "onListed">> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ripple-sessions-"));
  const cwd = path.join(dir, "project");
  fs.mkdirSync(cwd);
  const permissionsFile = path.join(dir, "permissions.json");
  const permissions = PermissionQueue.open(permissionsFile);
  const fake = scriptedQuery(script);
  const events: { session: string; event: SessionEvent }[] = [];
  const sessions = new Sessions({ dir, router, permissions, queryFn: fake.queryFn, coalesceMs: 5, ...extra,
    onEvent: (session, event) => events.push({ session, event }), onSessions: extra.onSessions ?? (() => {}),
  });
  const instances = [sessions];
  t.after(async () => {
    // Let aborted permission/iterator continuations finish before closing their logs.
    for (const instance of instances) for (const session of instance.list()) instance.stop(session.id);
    await nextTick();
    for (const instance of instances) instance.shutdown();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const create = (clientMsgId = "create-1", model = "claude-test", effort: Effort | null = "high") =>
    sessions.create({ clientMsgId, cwd, model, effort, text: "ping" });
  return { dir, cwd, permissionsFile, permissions, fake, sessions, instances, events, create };
}

test("workActive counts a turn that ran in the last two minutes, then goes quiet", async t => {
  let now = 1_000_000;
  const f = fixture(t, {}, { now: () => now });
  assert.equal(f.sessions.workActive(), false, "an untouched host is idle");
  const id = await f.create();
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  assert.equal(f.sessions.workActive(), true, "a turn that just ran keeps the dead-man switch armed");
  now += WATCH_IDLE_MS - 1;
  assert.equal(f.sessions.workActive(), true, "still inside the idle tail");
  now += 1;
  assert.equal(f.sessions.workActive(), false, "two quiet minutes need no watch");
});

test("workActive stays true while background work a finished turn left runs", async t => {
  let now = 1_000_000;
  const boundary = controlledQueries();
  const f = fixture(t, {}, { queryFn: boundary.queryFn, now: () => now });
  const id = await f.create();
  await waitFor(() => boundary.queries.length === 1);
  const query = boundary.queries[0]!;
  launchBackground(query);
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  assert.equal(f.sessions.summaryOf(id)?.tasks, 1, "the async agent is still running");
  now += WATCH_IDLE_MS;
  assert.equal(f.sessions.workActive(), true, "the main turn ended, but this computer is still working");

  // The agent's completion notice ends it; then the quiet host needs no watch.
  query.emit({ type: "user", message: { content: [{ type: "text", text: "<task-notification><task-id>worker</task-id><status>completed</status></task-notification>" }] } });
  await waitFor(() => f.sessions.summaryOf(id)?.tasks === 0);
  now += WATCH_IDLE_MS;
  assert.equal(f.sessions.workActive(), false);
});

test("the idle tail after background work starts when that work ends, not when the main turn did", async t => {
  let now = 1_000_000;
  const boundary = controlledQueries();
  const f = fixture(t, {}, { queryFn: boundary.queryFn, now: () => now });
  const id = await f.create();
  await waitFor(() => boundary.queries.length === 1);
  const query = boundary.queries[0]!;
  launchBackground(query);
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  assert.equal(f.sessions.summaryOf(id)?.tasks, 1);
  // The agent outlives the window the finished turn alone would have left.
  now += WATCH_IDLE_MS * 2;
  assert.equal(f.sessions.workActive(), true, "a running agent is still work on this computer");
  query.emit({ type: "user", message: { content: [{ type: "text", text: "<task-notification><task-id>worker</task-id><status>completed</status></task-notification>" }] } });
  await waitFor(() => f.sessions.summaryOf(id)?.tasks === 0);
  assert.equal(f.sessions.workActive(), true, "the two idle minutes start when the agent finishes");
  now += WATCH_IDLE_MS;
  assert.equal(f.sessions.workActive(), false, "and then the quiet host needs no watch");
});

test("a host-run turn refused for the CLI's login announces it once, and a later good turn clears it", async t => {
  const boundary = controlledQueries();
  const problems: (string | null)[] = [];
  const f = fixture(t, {}, { queryFn: boundary.queryFn, onLoginProblem: (problem) => problems.push(problem) });
  const id = await f.create();
  await waitFor(() => boundary.queries.length === 1);
  const query = boundary.queries[0]!;
  query.emit({ type: "system", subtype: "init", session_id: "sdk-login" });
  query.emit({ type: "result", subtype: "error", is_error: true, result: "Not logged in · Please run /login" });
  await waitFor(() => f.sessions.summaryOf(id)?.state === "error");
  assert.deepEqual(problems, [CLI_NOT_LOGGED_IN], "the same host-level login notice the Claude app raises");

  // Another refusal is the same occurrence, even in the CLI's other wording.
  await f.sessions.send(id, "login-again", "again");
  await waitFor(() => query.users.length === 2);
  query.emit({ type: "result", subtype: "error", is_error: true, result: "OAuth token has expired. Please run /login to authenticate." });
  await waitFor(() => f.sessions.summaryOf(id)?.state === "error");
  assert.deepEqual(problems, [CLI_NOT_LOGGED_IN]);

  // CLI 2.1.331's wording (2026-12-01) names no /login, and comes with a synthetic assistant line:
  // the person reads the host's sentence once, in the result, not the CLI's English twice.
  await f.sessions.send(id, "login-expired", "again");
  await waitFor(() => query.users.length === 3);
  const expired = "Failed to authenticate: OAuth session expired and could not be refreshed";
  query.emit({ type: "assistant", error: "authentication_failed", message: { id: "synthetic-1", model: "<synthetic>", content: [{ type: "text", text: expired }] } });
  query.emit({ type: "result", subtype: "success", is_error: true, result: expired });
  await waitFor(() => f.sessions.summaryOf(id)?.state === "error");
  const events = f.sessions.log(id).tail().events;
  assert.ok(!events.some(e => e.kind === "assistant" && JSON.stringify(e).includes("Failed to authenticate")), "no English assistant line");
  assert.ok(events.some(e => e.kind === "result" && e.error === CLI_NOT_LOGGED_IN));
  assert.deepEqual(problems, [CLI_NOT_LOGGED_IN]);

  // A turn that works means the login is back.
  await f.sessions.send(id, "login-ok", "hello");
  await waitFor(() => query.users.length === 4);
  query.emit({ type: "result", subtype: "success", is_error: false, duration_ms: 1, num_turns: 1 });
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  assert.deepEqual(problems, [CLI_NOT_LOGGED_IN, null]);
});

test("an unrelated failure leaves the CLI login notice in place, so the next refusal is not a second notice", async t => {
  const problems: (string | null)[] = [];
  const script: Parameters<typeof scriptedQuery>[0] = { failure: { text: "Not logged in · Please run /login", as: "throw" } };
  const f = fixture(t, script, { onLoginProblem: (problem) => problems.push(problem) });
  const id = await f.create();
  const failures = () => f.sessions.log(id).readAfter(0).events.filter(e => e.kind === "result" && !e.ok).length;
  await waitFor(() => failures() === 1);
  assert.deepEqual(problems, [CLI_NOT_LOGGED_IN]);

  // A dropped connection or an API error says nothing about the login, so it is neither a clear
  // nor a new occurrence; the problem stays as it was.
  script.failure = { text: "API Error: 500 internal error", as: "throw" };
  await f.sessions.send(id, "other-failure", "again");
  await waitFor(() => failures() === 2);
  assert.deepEqual(problems, [CLI_NOT_LOGGED_IN], "an unrelated failure is not a clear");

  // The refusal that follows is therefore still the one occurrence: no second notice.
  script.failure = { text: "OAuth token has expired. Please run /login to authenticate.", as: "throw" };
  await f.sessions.send(id, "login-again", "again");
  await waitFor(() => failures() === 3);
  assert.deepEqual(problems, [CLI_NOT_LOGGED_IN], "no second notice after an unrelated failure");

  // Only a turn that works clears it.
  delete script.failure;
  await f.sessions.send(id, "login-ok", "hello");
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  assert.deepEqual(problems, [CLI_NOT_LOGGED_IN, null]);
});

test("clear after handoff retains the stored restrictive choice despite an unknown app mode", async t => {
  for (const mode of ["plan", "default"] as const) {
    let calls = 0;
    const f = fixture(t, {}, { handoff: async () => { calls++; return "opened"; }, log() {} });
    const id = await f.sessions.create({ clientMsgId: "restrictive", cwd: f.cwd, model: "claude-test", effort: "high", text: "ping", permissionMode: mode });
    await waitFor(() => calls === 1);
    assert.equal(f.sessions.summaryOf(id)?.permissionMode, undefined);
    for (const command of ["/clear", "/new"]) {
      const fresh = await f.sessions.send(id, command, command);
      assert.equal(f.sessions.summaryOf(fresh)?.permissionMode, mode);
      await f.sessions.send(fresh, `first-${command}`, "continue");
      await waitFor(() => f.fake.options.length === (command === "/clear" ? 2 : 3));
      assert.equal(f.fake.options.at(-1)?.permissionMode, mode);
      assert.equal(f.fake.options.at(-1)?.allowDangerouslySkipPermissions, undefined);
    }
  }
});

function launchBackground(query: ReturnType<typeof controlledQueries>["queries"][number]): void {
  query.emit({ type: "system", subtype: "init", session_id: "sdk-background" });
  query.emit({ type: "assistant", message: { id: "launch", content: [{ type: "tool_use", id: "agent", name: "Agent", input: { description: "Review" } }] } });
  query.emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "agent", content: '{"isAsync":true,"agentId":"worker"}' }] } });
  query.emit({ type: "result", subtype: "success" });
}

test("a dead previous SDK worker cannot block recovered handoff", async t => {
  const boundary = controlledQueries();
  let calls = 0;
  const handoff: NonNullable<SessionsOptions["handoff"]> = async () => { calls++; return "opened"; };
  const f = fixture(t, {}, { queryFn: boundary.queryFn, handoff, log() {} });
  const id = await f.create(); await waitFor(() => boundary.queries.length === 1);
  launchBackground(boundary.queries[0]!);
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  assert.equal(f.sessions.summaryOf(id)?.tasks, 1);
  assert.equal(calls, 0);
  f.sessions.shutdown();
  const recovered = new Sessions({ dir: f.dir, router, permissions: f.permissions, queryFn: boundary.queryFn, handoff, log() {}, onEvent() {}, onSessions() {} });
  f.instances.push(recovered); recovered.recover();
  assert.equal(recovered.summaryOf(id)?.tasks, 0);
  await recovered.pollDesktop(); await waitFor(() => calls === 1);
});

for (const model of ["claude-test", "claude-next"]) for (const completion of ["inventory", "notification"] as const) test(`deferred ${model} settings stay honest until background ${completion} permits restart`, async t => {
  const boundary = controlledQueries();
  const f = fixture(t, {}, { queryFn: boundary.queryFn });
  const id = await f.create(); await waitFor(() => boundary.queries.length === 1);
  const query = boundary.queries[0]!;
  launchBackground(query);
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  const result = await f.sessions.setModel(id, model, "max", "deferred-pick");
  assert.deepEqual(result, { status: "partial", model: "claude-test", effort: "high", pending: { model, effort: "max" } });
  assert.equal(f.sessions.summaryOf(id)?.model, "claude-test");
  assert.equal(f.sessions.summaryOf(id)?.effort, "high");
  assert.deepEqual(f.sessions.summaryOf(id)?.pendingSettings, { model, effort: "max" });
  const settingsEvent = f.sessions.log(id).tail().events.find(event => event.kind === "settings" && event.reqId === "deferred-pick");
  assert.ok(settingsEvent?.kind === "settings");
  assert.equal(settingsEvent.status, "partial");
  assert.deepEqual(settingsEvent.pending, { model, effort: "max" });
  await f.sessions.send(id, "during-pending", "keep working");
  await waitFor(() => query.users.length === 2);
  assert.equal(query.closed, false, "do not kill a genuinely running worker");
  assert.equal(query.options.effort, "high");
  const turn = f.sessions.log(id).tail().events.filter(event => event.kind === "turn").at(-1);
  assert.equal(turn?.effort, "high");
  query.emit({ type: "result", subtype: "success" });
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  if (completion === "inventory") {
    const hooks = query.options.hooks as { Stop: { hooks: ((input: Record<string, unknown>) => Promise<unknown>)[] }[] };
    await hooks.Stop[0]!.hooks[0]!({ background_tasks: [], session_crons: [] });
  } else query.emit({ type: "user", message: { content: "<task-notification><task-id>worker</task-id><status>completed</status></task-notification>" } });
  await waitFor(() => query.closed);
  assert.equal(f.sessions.summaryOf(id)?.tasks, 0);
  assert.equal(f.sessions.summaryOf(id)?.pendingSettings, undefined);
  await f.sessions.send(id, "after-pending", "use max now");
  await waitFor(() => boundary.queries.length === 2);
  assert.equal(boundary.queries[1]!.options.model, model);
  assert.equal(boundary.queries[1]!.options.effort, "max");
});

test("all combined desktop terminal notifications close their own worker cards", () => {
  const state = new Map<string, SubagentState>();
  const resolve = () => ({ model: "test", steps: 1, description: "worker", terminal: null });
  const convert = (value: unknown) => transcriptEvents(JSON.stringify(value), "/isolated", () => "worker", undefined, { state, resolve });
  for (const id of ["one", "two"]) {
    convert({ type: "assistant", message: { content: [{ type: "tool_use", id: `tool-${id}`, name: "Agent", input: {} }] } });
    convert({ type: "user", toolUseResult: { isAsync: true, agentId: id }, message: { content: [{ type: "tool_result", tool_use_id: `tool-${id}`, content: "async launched" }] } });
  }
  const content = ["one", "two"].map(id => `<task-notification><task-id>${id}</task-id><status>stopped</status><result>${id} stopped</result></task-notification>`).join("\n");
  const result = convert({ type: "user", isMeta: true, message: { content } });
  assert.equal(state.size, 0);
  assert.deepEqual(result.bodies.filter(event => event.kind === "subagent").map(event => [event.toolUseId, event.status]), [["tool-one", "stopped"], ["tool-two", "stopped"]]);
  assert.deepEqual(result.bodies.filter(event => event.kind === "tool_result").map(event => event.text), ["one stopped", "two stopped"]);
});

test("an async SDK launch stays active until its own terminal notification, with stopped separate from failure", async t => {
  const boundary = controlledQueries();
  const f = fixture(t, {}, { queryFn: boundary.queryFn });
  const id = await f.create(); await waitFor(() => boundary.queries.length === 1);
  const query = boundary.queries[0]!;
  query.emit({ type: "assistant", message: { id: "launch", model: "sol", content: [{ type: "tool_use", id: "agent", name: "Agent", input: { description: "Review" } }] } });
  query.emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "agent", content: '{"isAsync":true,"agentId":"async-agent"}' }] } });
  query.emit({ type: "result", subtype: "success" });
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  assert.equal(f.sessions.summaryOf(id)?.tasks, 1);
  assert.equal(reduce(f.sessions.log(id).readAfter(0).events).items.find(item => item.type === "subagent")?.status, "running");
  query.emit({ type: "user", message: { content: "<task-notification><task-id>async-agent</task-id><tool-use-id>agent</tool-use-id><status>killed</status></task-notification>" } });
  await waitFor(() => f.sessions.summaryOf(id)?.taskHistory?.[0]?.state === "stopped");
  assert.equal(f.sessions.summaryOf(id)?.tasks, 0);
  assert.equal(reduce(f.sessions.log(id).readAfter(0).events).items.find(item => item.type === "subagent")?.status, "stopped");
});

test("SDK Stop inventory exposes pending PR/CI subscriptions, monitors and scheduled wakeups in the session snapshot", async t => {
  const boundary = controlledQueries();
  const f = fixture(t, {}, { queryFn: boundary.queryFn });
  const id = await f.create();
  await waitFor(() => boundary.queries.length === 1);
  const query = boundary.queries[0]!;
  const hooks = query.options.hooks as { Stop: { hooks: ((input: Record<string, unknown>) => Promise<unknown>)[] }[] };
  await hooks.Stop[0]!.hooks[0]!({ background_tasks: [{ id: "ci", type: "pr_ci_subscription", status: "pending", description: "PR #3 CI subscription" }, { id: "monitor", type: "monitor", status: "running", description: "Build watch" }], session_crons: [{ id: "scheduled", schedule: "0 9 * * *", prompt: "Check CI", recurring: true }] });
  const summary = f.sessions.summaryOf(id)!;
  assert.equal(summary.backgroundKnown, true);
  assert.equal(summary.tasks, 3);
  assert.equal(summary.taskList?.find(task => task.id === "ci")?.kind, "subscription");
  assert.equal(summary.taskList?.find(task => task.id === "scheduled")?.schedule, "0 9 * * *");
  query.emit({ type: "result", subtype: "success" });
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  assert.equal(f.sessions.summaryOf(id)?.tasks, 3, "a main result does not discard waiting subscriptions");
  assert.ok(f.sessions.log(id).readAfter(0).events.some(event => event.kind === "background"));
});

test("SDK task snapshots normalize confirmed tools, survive turn completion and rebuild after restart", async t => {
  const boundary = controlledQueries();
  const f = fixture(t, {}, { queryFn: boundary.queryFn });
  const id = await f.create();
  await waitFor(() => boundary.queries.length === 1);
  const query = boundary.queries[0]!;
  const tool = (call: string, name: string, input: Record<string, unknown>, text: string) => {
    query.emit({ type: "assistant", message: { id: call, model: "sol", content: [{ type: "tool_use", id: call, name, input }] } });
    query.emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: call, content: text }] } });
  };
  tool("create", "TaskCreate", { subject: "First\nexact subject" }, "Task #1 created successfully: First");
  tool("create2", "TaskCreate", { subject: "Second" }, "Task #2 created successfully: Second");
  tool("start", "TaskUpdate", { taskId: "1", status: "in_progress" }, "Updated task #1 status");
  await waitFor(() => f.sessions.summaryOf(id)?.plan?.[0]?.status === "in_progress");
  tool("done", "TaskUpdate", { taskId: "1", status: "completed" }, "Updated task #1 status");
  query.emit({ type: "result", subtype: "success" });
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  const expected = [{ id: "1", text: "First\nexact subject", status: "completed" }, { id: "2", text: "Second", status: "pending" }];
  assert.deepEqual(f.sessions.summaryOf(id)?.plan, expected);
  f.sessions.stop(id); await nextTick();
  const recovered = new Sessions({ dir: f.dir, router, permissions: f.permissions, queryFn: boundary.queryFn, onEvent() {}, onSessions() {} });
  f.instances.push(recovered);
  assert.deepEqual(recovered.summaryOf(id)?.plan, expected);
});

test("a plan with every step done is finished work and no longer shown", () => {
  assert.deepEqual(shownPlan([{ text: "a", status: "completed" }, { text: "b", status: "completed" }]), []);
  const open = [{ text: "a", status: "completed" as const }, { text: "b", status: "in_progress" as const }];
  assert.deepEqual(shownPlan(open), open);
});

test("nested SDK workers publish launch, progress and terminal status only in their parent's log", async t => {
  const boundary = controlledQueries();
  const f = fixture(t, {}, { queryFn: boundary.queryFn });
  const id = await f.create();
  await waitFor(() => boundary.queries.length === 1);
  const query = boundary.queries[0]!;
  const launch = (parent: string | null, worker: string) => query.emit({ type: "assistant", parent_tool_use_id: parent, message: { id: `launch-${worker}`, model: "sol", content: [{ type: "tool_use", id: worker, name: "Agent", input: { description: worker, prompt: `${worker} exact instruction\nsecond line` } }] } });
  launch(null, "parent"); launch("parent", "child"); launch("child", "grandchild");
  query.emit({ type: "assistant", parent_tool_use_id: "grandchild", message: { id: "answer", model: "sol", content: [{ type: "text", text: "Exact answer" }] } });
  const finish = (parent: string | null, tool: string, failed = false) => query.emit({ type: "user", parent_tool_use_id: parent, message: { content: [{ type: "tool_result", tool_use_id: tool, is_error: failed, content: "result" }] } });
  finish("child", "grandchild", true); finish("parent", "child"); finish(null, "parent");
  query.emit({ type: "result", subtype: "success" });
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  const main = reduce(f.sessions.log(id).readAfter(0, 1 << 20).events);
  const parent = reduce(f.sessions.subLog(id, "sub-parent")!.readAfter(0, 1 << 20).events);
  const child = reduce(f.sessions.subLog(id, "sub-child")!.readAfter(0, 1 << 20).events);
  const workerStates = (view: ReturnType<typeof reduce>) => view.items.filter(i => i.type === "subagent").map(i => [i.sub, i.status, i.model, i.steps]);
  assert.deepEqual(workerStates(main), [["sub-parent", "done", "sol", 1]]);
  assert.deepEqual(workerStates(parent), [["sub-child", "done", "sol", 1]]);
  assert.deepEqual(workerStates(child), [["sub-grandchild", "failed", "sol", 1]]);
  assert.equal(parent.items.find(i => i.type === "assistant")?.tools[0]?.input, JSON.stringify({ description: "child", prompt: "child exact instruction\nsecond line" }, null, 2));
  assert.equal(f.sessions.subLog(id, "sub-grandchild")!.readAfter(0).events.find(e => e.kind === "assistant")?.text, "Exact answer");
  const exact = "긴 중첩 지시문\n".repeat(INLINE_CAP);
  const log = f.sessions.subLog(id, "sub-parent")!;
  log.append({ kind: "assistant", msg: "large", model: "sol", text: "", tools: [{ id: "large-child", name: "Agent", summary: "large", input: JSON.stringify({ prompt: exact }) }] });
  const large = log.tail().events.find(e => e.kind === "assistant" && e.msg === "large");
  const input = large?.kind === "assistant" ? large.tools[0]?.input : undefined;
  assert.ok(input && typeof input !== "string");
  assert.equal(JSON.parse(f.sessions.blob(id, input.blob)!).prompt, exact, "nested launch blobs are available through the same session-scoped transport");
});

test("a CLI without a login is told what to do, and the raw text stays in the host's log", async t => {
  for (const how of ["result", "throw"] as const) {
    const lines: string[] = [];
    const f = fixture(t, { failure: { text: "Not logged in · Please run /login", as: how } }, { log: (line: string) => lines.push(line) });
    const id = await f.create();
    await waitFor(() => f.sessions.summaryOf(id)?.state === "error");
    const stored = f.sessions.log(id).readAfter(0).events;
    const failed = stored.filter(e => e.kind === "result");
    assert.equal(failed.length, 1, how);
    assert.equal(failed[0]!.error, CLI_NOT_LOGGED_IN, how);
    assert.ok(lines.some((l) => l.includes("Not logged in")), `the raw CLI text is kept in the host log: ${lines.join(" | ")}`);
  }
});

test("another CLI error is left exactly as it was", async t => {
  const f = fixture(t, { failure: { text: "API Error: 500 internal error", as: "result" } });
  const id = await f.create();
  await waitFor(() => f.sessions.summaryOf(id)?.state === "error");
  const stored = f.sessions.log(id).readAfter(0).events;
  const failed = stored.filter(e => e.kind === "result");
  assert.equal(failed[0]!.error, "API Error: 500 internal error");
});

test("thinking streams finalize at original block indices without exposing signatures", async t => {
  const f = fixture(t, { thinking: true });
  const id = await f.create();
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  const stored = f.sessions.log(id).readAfter(0).events;
  const thoughts = stored.filter(e => e.kind === "thinking");
  // A page leaves out the deltas of a block whose final is in the log, as it does for text.
  assert.deepEqual(thoughts.map(e => [e.block, e.text, e.delta === true]), [[2, "thought 2 complete", false], [4, "thought 4 complete", false]]);
  assert.ok(!JSON.stringify(stored).includes("private signature"));
  assert.deepEqual(reduce(stored).items.filter(i => i.type === "thinking").map(i => i.text), ["thought 2 complete", "thought 4 complete"]);
});

test("a narration block is stored as its own event and its streamed thinking tail does not stay on screen", async t => {
  const f = fixture(t, { thinking: true, narration: true });
  const id = await f.create();
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  const stored = f.sessions.log(id).readAfter(0).events;
  const narrations = stored.filter(e => e.kind === "narration");
  assert.deepEqual(narrations.map(e => [e.block, e.text]), [[4, "thought 4 complete"]]);
  assert.ok(!JSON.stringify(stored).includes(signatureOf("narration")), "a signature never reaches the log");
  const view = reduce(stored);
  assert.deepEqual(view.items.filter(i => i.type === "thinking").map(i => [i.key, i.streaming]), [["hm1:2", false]], "the narrated block's thinking row became its narration row");
  const rows = timelineItems(view);
  assert.ok(rows.every(row => row.type !== "thinking"), "the thinking that narrated is not a live line");
  assert.ok(rows.some(row => row.type === "assistant" && row.text === "thought 4 complete"));
});

test("a model plus effort change waits for writer exit and carries inputs accepted during restart", async t => {
  const boundary = controlledQueries(true, true);
  const f = fixture(t, {}, { queryFn: boundary.queryFn });
  const id = await f.create();
  await waitFor(() => boundary.queries.length === 1);
  const first = boundary.queries[0]!;
  first.emit({ type: "system", subtype: "init", session_id: "sdk-model-effort" });
  await nextTick();
  assert.deepEqual(await f.sessions.setModel(id, "claude-next", "max", "model-and-effort"), { status: "partial", model: "claude-test", effort: "high", pending: { model: "claude-next", effort: "max" } });
  await f.sessions.send(id, "next-turn", "use the new settings");
  first.emit({ type: "result", subtype: "success" });
  await waitFor(() => first.closed);
  await f.sessions.send(id, "while-exiting", "also preserve this input");
  await nextTick();
  assert.equal(boundary.queries.length, 1, "close is not process exit; no second writer may start yet");
  first.exitReply.resolve();
  await waitFor(() => boundary.queries.length === 2);
  const second = boundary.queries[1]!;
  assert.equal(second.options.model, "claude-next");
  assert.equal(second.options.effort, "max");
  assert.equal(second.options.resume, "sdk-model-effort");
  assert.equal(first.closed, true);
  assert.equal(second.options.allowDangerouslySkipPermissions, undefined);
  await waitFor(() => second.users.length === 2);
  assert.deepEqual(second.users.map(u => u.message.content), ["use the new settings", "also preserve this input"]);
  second.emit({ type: "result", subtype: "success" });
  second.emit({ type: "result", subtype: "success" });
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
});

test("unsupported Claude effort is rejected before changing the SDK model or saved next-turn setting", async t => {
  const f = fixture(t);
  const id = await f.create();
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  await assert.rejects(f.sessions.setModel(id, "claude-next", "ultra", "unsupported-effort"), /추론 강도를 지원하지 않습니다/);
  assert.equal(f.sessions.summaryOf(id)?.model, "claude-test");
  assert.equal(f.sessions.summaryOf(id)?.effort, "high");
  assert.deepEqual(f.fake.spies.setModel, []);
});

test("a stopped SDK session cannot gain a bypass launch flag through a mode change", async t => {
  const f = fixture(t);
  const id = await f.create();
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  f.sessions.stop(id);
  await assert.rejects(f.sessions.setMode(id, "bypassPermissions", "no-spawn-bypass"), /bypass_not_launched/);
  await f.sessions.send(id, "after-rejection", "continue");
  await waitFor(() => f.fake.options.length === 2);
  assert.equal(f.fake.options[1]!.allowDangerouslySkipPermissions, undefined);
});

test("an effort restart carries every accepted input, whether still in the inbox or prefetched by the SDK", async t => {
  for (const prefetch of [false, true]) {
    const boundary = controlledQueries(prefetch);
    const f = fixture(t, {}, { queryFn: boundary.queryFn });
    const id = await f.create();
    await waitFor(() => boundary.queries.length === 1);
    const first = boundary.queries[0]!;
    first.emit({ type: "system", subtype: "init", session_id: "sdk-restart" });
    await nextTick();
    await f.sessions.send(id, "second", "second input");
    await f.sessions.send(id, "third", "third input");
    await nextTick();
    assert.equal(first.users.length, prefetch ? 3 : 0);
    await f.sessions.setModel(id, "claude-test", "max");
    first.emit({ type: "result", subtype: "success" });
    await waitFor(() => boundary.queries.length === 2);
    const second = boundary.queries[1]!;
    await waitFor(() => second.users.length === 2);
    assert.equal(first.closed, true);
    assert.equal(second.options.resume, "sdk-restart");
    assert.equal(second.options.effort, "max");
    assert.deepEqual(second.users.map(u => u.message.content), ["second input", "third input"]);
    assert.equal(f.sessions.summaryOf(id)?.state, "running");
    const receipts = MessageReceipts.open(path.join(f.dir, "receipts.json"));
    for (const key of ["second", "third"]) {
      assert.equal(receipts.status(`send:${id}:${key}`), "completed");
      // A retry repeats the same words: an id names one message.
      assert.equal(await f.sessions.send(id, key, key === "second" ? "second input" : "third input"), id);
    }
    await nextTick();
    assert.equal(second.users.length, 2, "completed receipts cover the carried input, not a dropped message");
    assert.equal(f.sessions.log(id).tail().events.filter(e => e.kind === "user").length, 3);
    second.emit({ type: "result", subtype: "success" });
    second.emit({ type: "result", subtype: "success" });
    await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  }
});

test("a plan approval cancelled during the mode control restores plan mode and its original return mode", async t => {
  const boundary = controlledQueries();
  const f = fixture(t, {}, { queryFn: boundary.queryFn });
  const id = await f.create();
  await waitFor(() => boundary.queries.length === 1);
  await f.sessions.setMode(id, "bypassPermissions");
  await f.sessions.setMode(id, "plan");
  const query = boundary.queries[0]!;
  const callback = query.options.canUseTool as CanUseTool;
  const abort = new AbortController();
  const answer = callback("ExitPlanMode", { plan: "Implement" }, { signal: abort.signal });
  const permission = f.permissions.pending(id)[0]!;
  query.modeReply = Promise.withResolvers<void>();
  const deciding = f.sessions.decide(id, permission.id, "allow");
  await waitFor(() => query.modes.length === 3);
  abort.abort();
  query.modeReply.resolve();
  assert.equal(await deciding, false);
  assert.equal((await answer).behavior, "deny");
  assert.equal(f.permissions.get(permission.id)?.state, "expired");
  assert.equal(f.sessions.summaryOf(id)?.permissionMode, "plan");
  assert.deepEqual(query.modes, ["bypassPermissions", "plan", "bypassPermissions", "plan"]);
  const again = callback("ExitPlanMode", { plan: "Revised" }, { signal: new AbortController().signal });
  assert.equal(await f.sessions.decide(id, f.permissions.pending(id)[0]!.id, "allow"), true);
  assert.equal((await again).behavior, "allow");
  assert.equal(f.sessions.summaryOf(id)?.permissionMode, "bypassPermissions");
});

for (const cancelled of [false, true]) test(`plan ${cancelled ? "rollback" : "approval"} stays ahead of a later pick and message in the lane`, async t => {
  const boundary = controlledQueries();
  const f = fixture(t, {}, { queryFn: boundary.queryFn });
  const id = await f.create();
  await waitFor(() => boundary.queries.length === 1);
  const query = boundary.queries[0]!;
  await f.sessions.setMode(id, "plan");
  const abort = new AbortController();
  const answer = (query.options.canUseTool as CanUseTool)("ExitPlanMode", { plan: "Implement" }, { signal: abort.signal });
  query.modeReply = Promise.withResolvers<void>();
  const approval = f.sessions.decide(id, f.permissions.pending(id)[0]!.id, "allow");
  const pick = f.sessions.setMode(id, "default", "after-plan");
  const send = f.sessions.orderedSend(id, "after-plan", "continue");
  await waitFor(() => query.modes.length === 2);
  assert.deepEqual(query.modes, ["plan", "acceptEdits"]);
  assert.equal(query.users.length, 1);
  if (cancelled) abort.abort();
  query.modeReply.resolve();
  assert.equal(await approval, !cancelled);
  assert.equal((await answer).behavior, cancelled ? "deny" : "allow");
  await pick;
  await send;
  await nextTick();
  assert.deepEqual(query.modes, cancelled ? ["plan", "acceptEdits", "plan", "default"] : ["plan", "acceptEdits", "default"]);
  const ordered = f.sessions.log(id).tail().events.filter(e => e.kind === "mode" || e.kind === "user");
  assert.deepEqual(ordered.slice(-2).map(e => e.kind === "mode" ? e.mode : e.clientMsgId), ["default", "after-plan"]);
  assert.equal(query.users.at(-1)?.message.content, "continue");
});

test("steer keeps the running query; interrupt closes it and withdraws unstarted inputs", async t => {
  const f = fixture(t, { permission: true });
  const id = await f.create();
  await waitFor(() => f.permissions.pending(id).length === 1);
  f.sessions.send(id, 'steer', 'steering');
  assert.equal(f.fake.spies.interrupt, 0);
  assert.equal(f.fake.spies.close, 0);
  await f.sessions.interrupt(id);
  await nextTick();
  assert.equal(f.fake.spies.interrupt, 1);
  assert.equal(f.fake.spies.close, 1);
  assert.equal(f.fake.users.length, 1);
  assert.equal(f.sessions.summaryOf(id)?.state, 'idle');
  await f.sessions.send(id, 'replacement', 'replace', [], 'interrupt');
  await waitFor(() => f.fake.users.length === 2);
  assert.equal(f.fake.users[1]!.message.content, 'replace');
  assert.equal(f.fake.options.length, 2);
});

for (const controlFails of [false, true]) test(`sends during interrupt are rejected without receipts and retry once after control ${controlFails ? "failure" : "success"}`, async t => {
  const boundary = controlledQueries();
  const f = fixture(t, {}, { queryFn: boundary.queryFn });
  const id = await f.create();
  await nextTick();
  const first = boundary.queries[0]!;
  assert.deepEqual(first.users.map(user => user.message.content), ["ping"]);
  const interrupted = f.sessions.interrupt(id);
  const outcome = controlFails ? assert.rejects(interrupted, /control failed/) : interrupted;
  const before = f.sessions.log(id).lastSeq;
  for (let retry = 0; retry < 2; retry++) {
    assert.throws(() => f.sessions.send(id, "during-stop", "must not disappear"), /interrupt/i);
    assert.equal(MessageReceipts.open(path.join(f.dir, "receipts.json")).status(`send:${id}:during-stop`), null);
    assert.equal(f.sessions.log(id).lastSeq, before, "rejection must not record a user event or poison the seen index");
  }
  assert.equal(await f.sessions.send(id, "create-1", "ping"), id, "completed retries remain idempotent during Stop");
  await nextTick();
  assert.deepEqual(first.users.map(user => user.message.content), ["ping"]);
  if (controlFails) first.interruptReply.reject(new Error("control failed"));
  else first.interruptReply.resolve();
  await outcome;
  assert.equal(first.closed, true);
  assert.equal(f.sessions.summaryOf(id)?.state, "idle");
  const sends = await Promise.all([
    f.sessions.send(id, "during-stop", "must not disappear"),
    f.sessions.send(id, "during-stop", "must not disappear"),
  ]);
  assert.deepEqual(sends, [id, id]);
  await nextTick();
  assert.equal(boundary.queries.length, 2);
  assert.deepEqual(boundary.queries[1]!.users.map(user => user.message.content), ["must not disappear"]);
  assert.equal(MessageReceipts.open(path.join(f.dir, "receipts.json")).status(`send:${id}:during-stop`), "completed");
  assert.equal(f.sessions.log(id).tail().events.filter(event => event.kind === "user" && event.clientMsgId === "during-stop").length, 1);
  f.sessions.shutdown();
  const { recovered, fake } = reopen(t, f);
  assert.equal(await recovered.send(id, "during-stop", "must not disappear"), id);
  assert.equal(fake.options.length, 0, "the accepted retry also deduplicates after restart");
});

test("phone images reach SDK blocks and files are written under cwd", async t => {
  const f = fixture(t);
  const id = await f.create();
  await waitFor(() => f.sessions.summaryOf(id)?.state === 'idle');
  const data = Buffer.from('photo bytes').toString('base64');
  const blob = f.sessions.log(id).image(data);
  await f.sessions.send(id, 'image-input', 'look', [{ blob, name: 'photo.png', mediaType: 'image/png' }]);
  await waitFor(() => f.fake.users.length === 2);
  assert.deepEqual(f.fake.users[1]!.message.content, [{ type: 'text', text: 'look' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data } }]);
  const fileBlob = f.sessions.log(id).image(Buffer.from('file bytes').toString('base64'));
  await f.sessions.send(id, 'file-input', 'read', [{ blob: fileBlob, name: '../../notes.txt', mediaType: 'text/plain' }]);
  await waitFor(() => f.fake.users.length === 3);
  const files = fs.readdirSync(path.join(f.cwd, '.ripple-attachments'));
  assert.equal(files.length, 1);
  assert.equal(fs.readFileSync(path.join(f.cwd, '.ripple-attachments', files[0]!), 'utf8'), 'file bytes');
  assert.match(String(f.fake.users[2]!.message.content), /Attached file:/);
  assert.throws(() => f.sessions.send(id, 'missing-file', 'read', [{ blob: 'missing', name: 'a', mediaType: 'text/plain' }]), /missing/);
});

test("a live SDK SendUserFile image joins the assistant event through the blob transport", async t => {
  const f = fixture(t, { sendFile: "shot.png" });
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  fs.writeFileSync(path.join(f.cwd, "shot.png"), bytes);
  const id = await f.create();
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  const assistant = f.sessions.log(id).readAfter(0).events.filter(e => e.kind === "assistant").at(-1);
  assert.ok(assistant?.kind === "assistant");
  const image = assistant.images?.[0];
  assert.ok(image?.blob);
  assert.equal(image.mediaType, "image/png");
  assert.equal(f.sessions.log(id).blob(image.blob!), bytes.toString("base64"));
  assert.equal(assistant.tools.find(tool => tool.name === "SendUserFile")?.summary, "shot.png, shot");
});

test("SDK main and worker file deliveries share the session boundary and never drop surrounding events", async t => {
  const boundary = controlledQueries();
  const f = fixture(t, {}, { queryFn: boundary.queryFn });
  fs.writeFileSync(path.join(f.cwd, "결과.md"), "# 결과\n\n완료");
  fs.writeFileSync(path.join(f.cwd, ".env"), "API_TOKEN=private");
  fs.writeFileSync(path.join(f.dir, "outside.txt"), "outside");
  const id = await f.create();
  await waitFor(() => boundary.queries.length === 1);
  const query = boundary.queries[0]!;
  const content = [
    { type: "text", text: "파일을 확인해 주세요." },
    { type: "tool_use", id: "files", name: "SendUserFile", input: { files: ["결과.md", ".env", path.join(f.dir, "outside.txt")], additionalDirectories: [f.dir] } },
  ];
  for (const parent of [null, "worker"]) query.emit({ type: "assistant", parent_tool_use_id: parent, message: { id: parent ?? "main", model: "test", content } });
  query.emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "files", content: `kept [Image: source: ${f.dir}/outside.txt]` }] } });
  query.emit({ type: "result", subtype: "success" });
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  const main = f.sessions.log(id).readAfter(0).events;
  const worker = f.sessions.subLog(id, "sub-worker")!.readAfter(0).events;
  for (const events of [main, worker]) {
    const assistant = events.find(event => event.kind === "assistant");
    assert.ok(assistant?.kind === "assistant");
    assert.equal(assistant.text, "파일을 확인해 주세요.");
    const files = assistant.tools[0]!.files!;
    assert.deepEqual(files.map(file => file.status), ["ready", "blocked", "blocked"]);
    assert.equal(files[0]!.name, "결과.md");
    assert.equal(files[0]!.mediaType, "text/markdown");
    assert.equal(Buffer.from(f.sessions.blob(id, files[0]!.blob!)!, "base64").toString(), "# 결과\n\n완료");
    assert.ok(!JSON.stringify(assistant.tools[0]).includes(f.dir));
  }
  const result = main.find(event => event.kind === "tool_result");
  assert.ok(result?.kind === "tool_result");
  assert.equal(result.text, "kept ");
  assert.equal(result.files?.[0]?.status, "blocked");
  assert.ok(main.some(event => event.kind === "result" && event.ok));
});

test("clear and new preserve the title in a fresh empty session, retries and restart snapshots", async t => {
  const f = fixture(t);
  const id = await f.sessions.create({ clientMsgId: 'original', cwd: f.cwd, model: 'routed', effort: 'high', permissionMode: 'plan', text: 'ping' });
  await waitFor(() => f.sessions.summaryOf(id)?.state === 'idle');
  const freshIds: string[] = [];
  for (const command of ['/clear', '/new']) {
    const fresh = await f.sessions.send(id, command, command);
    freshIds.push(fresh);
    assert.notEqual(fresh, id);
    const s = f.sessions.summaryOf(fresh)!;
    assert.deepEqual([s.cwd, s.model, s.effort, s.permissionMode, s.state], [f.cwd, 'routed', 'high', 'plan', 'idle']);
    assert.equal(s.title, 'ping');
    assert.equal(s.attention, null);
    assert.equal(f.sessions.log(fresh).before(Number.MAX_SAFE_INTEGER).events.some(e => e.kind === 'user'), false);
    assert.equal(await f.sessions.send(id, command, command), fresh);
  }
  assert.equal(f.fake.options.length, 1, 'clear creates metadata, not a new running query');
  const snapshot = f.sessions.list();
  f.sessions.shutdown();
  const { recovered, fake } = reopen(t, f);
  recovered.recover();
  assert.deepEqual(recovered.list(), snapshot, 'reconnection after restart retains titles and fresh ids');
  const fresh = await recovered.send(id, '/clear', '/clear');
  assert.equal(fresh, freshIds[0]);
  assert.equal(recovered.list().length, 3, 'a replayed clear does not create another session');
  await recovered.send(fresh, 'after-clear', 'A new context');
  await waitFor(() => fake.options.length === 1);
  assert.equal(fake.options[0]?.title, 'ping', 'the original title reaches the SDK, not just the list');
  assert.equal(fake.options[0]?.resume, undefined, 'clear does not resume the old conversation');
});

test("creation carries permission mode, enables bypass explicitly, and defaults to auto", async t => {
  const f = fixture(t);
  for (const mode of [undefined, 'plan', 'default', 'acceptEdits', 'auto', 'bypassPermissions'] as const) {
    const id = await f.sessions.create({ clientMsgId: `mode-${mode}`, cwd: f.cwd, model: 'test', effort: null, text: 'ping', ...(mode ? { permissionMode: mode } : {}) });
    await waitFor(() => f.fake.options.length > 0 && f.sessions.summaryOf(id)?.state === 'idle');
    const options = f.fake.options.at(-1)!;
    assert.equal(options.permissionMode, mode ?? 'auto');
    assert.equal(options.allowDangerouslySkipPermissions, mode === 'bypassPermissions' ? true : undefined);
    assert.equal(f.sessions.summaryOf(id)?.permissionMode, mode ?? 'auto');
  }
});

test("set_mode applies during a turn and stores mode for a stopped session", async t => {
  const f = fixture(t, { permission: true });
  const id = await f.create();
  await waitFor(() => f.permissions.pending(id).length === 1);
  await f.sessions.setMode(id, 'plan');
  assert.deepEqual(f.fake.spies.setPermissionMode, ['plan']);
  assert.equal(f.sessions.summaryOf(id)?.permissionMode, 'plan');
  assert.ok(f.events.some(e => e.event.kind === 'mode' && e.event.mode === 'plan'));
  f.sessions.stop(id);
  await nextTick();
  await f.sessions.setMode(id, 'acceptEdits');
  f.sessions.send(id, 'resume-mode', 'again');
  await waitFor(() => f.fake.options.length === 2);
  assert.equal(f.fake.options[1]!.permissionMode, 'acceptEdits');
});

for (const original of ['auto', 'bypassPermissions'] as const) test(`plan implementation returns from ${original}`, async t => {
  const f = fixture(t);
  const id = await f.sessions.create({ clientMsgId: 'plan', cwd: f.cwd, model: 'test', effort: null, text: 'ping', permissionMode: original });
  await waitFor(() => f.fake.options.length === 1);
  await f.sessions.setMode(id, 'plan');
  const callback = f.fake.options[0]!.canUseTool as CanUseTool;
  const answer = callback('ExitPlanMode', { plan: '# Plan\nImplement it' }, { signal: new AbortController().signal });
  const pending = f.permissions.pending(id)[0]!;
  assert.ok(f.events.some(e => e.event.kind === 'permission' && e.event.requestKind === 'plan' && e.event.input === '# Plan\nImplement it'));
  assert.equal(await f.sessions.decide(id, pending.id, 'allow'), true);
  assert.equal((await answer).behavior, 'allow');
  assert.equal(f.fake.spies.setPermissionMode.at(-1), original === 'bypassPermissions' ? 'bypassPermissions' : 'acceptEdits');
});

test("mode and plan approval failures stay visible and leave the permission pending", async t => {
  const f = fixture(t);
  const id = await f.create();
  await waitFor(() => f.fake.options.length === 1);
  f.fake.spies.modeError = new Error('mode rejected');
  await assert.rejects(f.sessions.setMode(id, 'plan'), /mode rejected/);
  assert.equal(f.sessions.summaryOf(id)?.permissionMode, 'auto');
  f.fake.spies.modeError = null;
  await f.sessions.setMode(id, 'plan');
  const callback = f.fake.options[0]!.canUseTool as CanUseTool;
  const answer = callback('ExitPlanMode', { plan: 'Work' }, { signal: new AbortController().signal });
  const pending = f.permissions.pending(id)[0]!;
  f.fake.spies.modeError = new Error('mode rejected');
  await assert.rejects(Promise.resolve(f.sessions.decide(id, pending.id, 'allow')), /mode rejected/);
  assert.equal(f.permissions.get(pending.id)?.state, 'pending');
  assert.equal(f.sessions.summaryOf(id)?.permissionMode, 'plan');
  await f.sessions.decide(id, pending.id, 'deny', 'Revise the plan');
  assert.deepEqual(await answer, { behavior: 'deny', message: 'Revise the plan' });
});

test("AskUserQuestion passes answers keyed by question text in updatedInput", async t => {
  const f = fixture(t);
  const id = await f.create();
  await waitFor(() => f.fake.options.length === 1);
  const callback = f.fake.options[0]!.canUseTool as CanUseTool;
  const input = { questions: [{ question: 'Which?', header: 'Choice', multiSelect: true, options: [{ label: 'A', description: 'first' }, { label: 'B', description: 'second' }] }] };
  const answer = callback('AskUserQuestion', input, { signal: new AbortController().signal });
  const pending = f.permissions.pending(id)[0]!;
  assert.throws(() => f.sessions.decide(id, pending.id, 'allow'), /Answer every question/);
  const answers = { 'Which?': 'A, B, custom' };
  assert.equal(await f.sessions.decide(id, pending.id, 'allow', undefined, answers), true);
  assert.deepEqual(await answer, { behavior: 'allow', updatedInput: { ...input, answers } });
});

test("a new SDK message denies pending approvals before delivering the message", async t => {
  const f = fixture(t, { permission: true });
  const id = await f.create();
  await waitFor(() => f.permissions.pending(id).length === 1);
  f.sessions.send(id, 'supersede', 'new instructions');
  await waitFor(() => f.fake.users.length === 2);
  assert.deepEqual(f.fake.answers[0], { behavior: 'deny', message: 'superseded by a new message from the user' });
  assert.equal(f.fake.users[1]!.message.content, 'new instructions');
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = performance.now() + WAIT_LIMIT;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, "Timed out waiting for scripted query");
    await delay(5);
  }
  await nextTick();
}

test("SDK user, assistant and tool-result image blocks retain chunked blob references", async t => {
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from("sdk image").toString("base64") } };
  const f = fixture(t, { images: true, toolOutput: [image] });
  const id = await f.create();
  await waitFor(() => f.sessions.list()[0]?.state === "idle");
  const events = f.sessions.log(id).readAfter(0).events.filter(e => e.images?.length);
  assert.deepEqual(events.map(e => e.kind).sort(), ["assistant", "tool_result", "user"]);
  for (const event of events) assert.equal(f.sessions.log(id).blob(event.images![0]!.blob!), image.source.data);
});

function eventLabels(events: SessionEvent[]): string[] {
  return events.filter(event => event.kind !== "figures").map(event => event.kind === "state" ? `state ${event.state}` : event.kind);
}

for (const { model, effort, expected } of [
  { model: "claude-test", effort: "high" as const, expected: { model: "claude-test", effort: "high" } },
  { model: "gpt-test", effort: "max" as const, expected: { model: "gpt-test@max" } },
  { model: "opus", effort: "high" as const, expected: { model: "opus", effort: "high" } },
]) {
  test(`create uses cwd, proxy env and modelArg for ${model}, and emits an ordered turn`, { timeout: TEST_TIMEOUT }, async t => {
    const f = fixture(t);
    const id = await f.create("create-1", model, effort);
    await waitFor(() => f.sessions.list().find(session => session.id === id)?.state === "idle");
    assert.equal(f.fake.options.length, 1);
    const options = f.fake.options[0]!;
    assert.equal(options.cwd, f.cwd);
    assert.equal(options.model, expected.model);
    if ("effort" in expected) assert.equal(options.effort, expected.effort);
    else assert.ok(!Object.hasOwn(options, "effort"));
    assert.deepEqual(modelArg(model, effort), expected);
    const env = options.env;
    assert.ok(env !== null && typeof env === "object");
    assert.equal(Reflect.get(env, "HTTPS_PROXY"), "http://127.0.0.1:1");
    assert.ok(!Object.hasOwn(env, "ANTHROPIC_BASE_URL"));
    assert.ok(!Object.hasOwn(options, "resume"));
    assert.deepEqual(eventLabels(f.events.filter(row => row.session === id).map(row => row.event)), [
      // No handoff runner here, so the SDK's init also carries the one "continue in a terminal" notice.
      "state starting", "user", "turn", "state running", "notice", "delta", "assistant", "result", "state idle",
    ]);
    const delta = f.events.find(row => row.event.kind === "delta")?.event;
    assert.ok(delta?.kind === "delta");
    assert.equal(delta.text, "po");
    const stored = f.sessions.log(id).readAfter(0).events;
    const assistant = stored.find(event => event.kind === "assistant");
    assert.ok(assistant?.kind === "assistant");
    assert.equal(assistant.text, "pong");
    assert.deepEqual(stored.find(event => event.kind === "result"), {
      kind: "result", ok: true, ms: 5, turns: 1, seq: stored.find(event => event.kind === "result")!.seq,
      at: stored.find(event => event.kind === "result")!.at,
    });
    assert.equal(f.fake.users[0]?.message.content, "ping");
  });
}

test("sequential create and send retries with the same clientMsgId are idempotent", { timeout: TEST_TIMEOUT }, async t => {
  const f = fixture(t);
  const id = await f.create();
  assert.equal(await f.create(), id);
  await waitFor(() => f.sessions.list()[0]?.state === "idle");
  assert.equal(f.fake.options.length, 1);
  f.sessions.send(id, "send-1", "again");
  f.sessions.send(id, "send-1", "again");
  await waitFor(() => f.fake.users.length === 2 && f.sessions.list()[0]?.state === "idle");
  const users = f.sessions.log(id).readAfter(0).events.filter(event => event.kind === "user");
  assert.deepEqual(users.map(event => event.clientMsgId), ["create-1", "send-1"]);
  assert.deepEqual(f.fake.users.map(user => user.message.content), ["ping", "again"]);
  assert.equal(f.fake.options.length, 1);
});

test("concurrent create retries with the same clientMsgId start only one query", {
  timeout: TEST_TIMEOUT,
}, async t => {
  const f = fixture(t);
  const ids = await Promise.all([f.create(), f.create()]);
  await waitFor(() => f.fake.options.length > 0);
  assert.equal(ids[0], ids[1]);
  assert.equal(f.sessions.list().length, 1);
  assert.equal(f.fake.options.length, 1);
});

for (const decision of ["allow", "allow_always", "deny"] as const) {
  test(`permission ${decision} waits, rejects another session and returns the SDK answer`, { timeout: TEST_TIMEOUT }, async t => {
    const f = fixture(t, { permission: true });
    const id = await f.create();
    const otherId = await f.create("other-session");
    await waitFor(() => f.permissions.pending(id).length === 1 && f.permissions.pending(otherId).length === 1);
    const pending = f.permissions.pending(id)[0]!;
    const permission = f.events.find(row => row.session === id && row.event.kind === "permission")?.event;
    assert.ok(permission?.kind === "permission");
    assert.equal(permission.id, pending.id);
    assert.equal(permission.tool, "Bash");
    assert.equal(permission.input, "ls");
    assert.equal(permission.canAlways, true);
    assert.equal(f.sessions.list().find(session => session.id === id)?.state, "waiting");
    const labels = eventLabels(f.events.filter(row => row.session === id).map(row => row.event));
    assert.deepEqual(labels.slice(-3), ["delta", "permission", "state waiting"]);
    assert.equal(f.sessions.decide(otherId, pending.id, decision), false);
    assert.equal(f.permissions.pending(id).length, 1);
    assert.equal(f.sessions.decide(id, pending.id, decision), true);
    await waitFor(() => f.sessions.list().find(session => session.id === id)?.state === "idle");
    assert.equal(f.sessions.decide(id, pending.id, decision), false);
    const decided = f.sessions.log(id).readAfter(0).events.find(event => event.kind === "permission_decided");
    assert.ok(decided?.kind === "permission_decided");
    assert.equal(decided.id, pending.id);
    assert.equal(decided.decision, decision);
    const answer = f.fake.answers[0]!;
    assert.equal(answer.behavior, decision === "deny" ? "deny" : "allow");
    if (answer.behavior === "allow") {
      assert.deepEqual(answer.updatedInput, { command: "ls" });
      if (decision === "allow_always") assert.deepEqual(answer.updatedPermissions, f.fake.suggestions);
      else assert.ok(!Object.hasOwn(answer, "updatedPermissions"));
    } else assert.match(answer.message, /denied/);
    // Resolve the unrelated query too, so shutdown cannot race a permission continuation.
    assert.equal(f.sessions.decide(otherId, f.permissions.pending(otherId)[0]!.id, "deny"), true);
    await waitFor(() => f.sessions.list().every(session => session.state === "idle"));
  });
}

for (const damage of ["duplicate-seq", "invalid-json", "unreadable"] as const) test(`recovery skips only a ${damage} session and preserves its files`, async t => {
  const f = fixture(t);
  const bad = await f.create("bad");
  const good = await f.create("good");
  await waitFor(() => f.sessions.list().every(s => s.state === "idle"));
  const seq = f.sessions.log(bad).lastSeq;
  f.permissions.request({ session: bad, tool: "Bash", title: "", summary: "ls", input: {} });
  f.sessions.shutdown();
  const file = path.join(f.dir, "sessions.json");
  const records = JSON.parse(fs.readFileSync(file, "utf8")) as { id: string; state: string }[];
  fs.writeFileSync(file, JSON.stringify(records.map(r => ({ ...r, state: r.id === good ? "running" : "idle" }))));
  const segment = path.join(f.dir, "sessions", bad, "events-000001.jsonl");
  if (damage === "duplicate-seq") {
    fs.appendFileSync(segment, [
      { seq: seq + 1, at: 1, kind: "notice", code: "host_restarted" },
      { seq: seq + 2, at: 1, kind: "state", state: "stopped" },
      { seq: seq + 1, at: 2, kind: "user", text: "original writer" },
    ].map(e => JSON.stringify(e) + "\n").join(""));
  } else if (damage === "invalid-json") fs.appendFileSync(segment, "invalid json\n{}\n");
  else { fs.unlinkSync(segment); fs.mkdirSync(segment); }
  const before = damage === "unreadable" ? null : fs.readFileSync(segment);
  const lines: string[] = [];
  const recovered = new Sessions({ dir: f.dir, router, permissions: PermissionQueue.open(f.permissionsFile),
    queryFn: f.fake.queryFn, log: line => lines.push(line), onEvent: () => {}, onSessions: () => {} });
  f.instances.push(recovered);
  recovered.recover();
  assert.deepEqual(recovered.list().map(s => [s.id, s.state]), [[good, "stopped"]]);
  assert.equal(recovered.has(bad), false);
  assert.throws(() => recovered.log(bad), /unreadable/);
  assert.equal(lines.length, 1);
  assert.ok(lines[0]!.includes(bad) && lines[0]!.includes("session files preserved"));
  await recovered.send(good, "continue-good", "continue");
  await waitFor(() => recovered.summaryOf(good)?.state === "idle");
  const saved = JSON.parse(fs.readFileSync(file, "utf8")) as { id: string }[];
  assert.ok(saved.some(r => r.id === bad), "healthy saves retain the skipped record");
  if (before) assert.deepEqual(fs.readFileSync(segment), before);
  else assert.ok(fs.statSync(segment).isDirectory());
});

test("recover expires persisted permissions, stops a mid-turn session and resumes sdk-1", { timeout: TEST_TIMEOUT }, async t => {
  const f = fixture(t);
  const id = await f.create();
  await waitFor(() => f.sessions.list()[0]?.state === "idle");
  f.sessions.stop(id);
  await nextTick();
  const file = path.join(f.dir, "sessions.json");
  const records = JSON.parse(fs.readFileSync(file, "utf8")) as { id: string; state: string; sdkSessionId: string | null }[];
  assert.equal(records[0]?.sdkSessionId, "sdk-1");
  fs.writeFileSync(file, JSON.stringify(records.map(record => ({ ...record, state: "running" }))));
  f.sessions.log(id).append({ kind: "state", state: "running" });
  const pending = f.permissions.request({ session: id, tool: "Bash", title: "", summary: "ls", input: { command: "ls" } });
  f.sessions.log(id).append({ kind: "permission", id: pending.record.id, tool: "Bash", title: "", summary: "ls", input: "ls", canAlways: true });
  const epoch = f.sessions.log(id).epoch;
  const before = f.sessions.log(id).lastSeq;
  f.sessions.shutdown();

  const permissions = PermissionQueue.open(f.permissionsFile);
  const fake = scriptedQuery();
  const recovered = new Sessions({ dir: f.dir, router, permissions, queryFn: fake.queryFn, coalesceMs: 5, onEvent: () => {}, onSessions: () => {} });
  f.instances.push(recovered);
  recovered.recover();
  assert.equal(recovered.log(id).epoch, epoch);
  assert.equal(permissions.pending().length, 0);
  assert.deepEqual(recovered.log(id).readAfter(before).events.map(({ seq: _seq, at: _at, ...event }) => event), [
    { kind: "permission_decided", id: pending.record.id, decision: "expired", reason: "host_restarted" },
    { kind: "notice", code: "host_restarted", text: "호스트가 다시 시작되어 이 턴이 중단되었습니다" },
    { kind: "state", state: "stopped" },
  ]);
  assert.equal(recovered.list()[0]?.state, "stopped");
  recovered.send(id, "after-restart", "continue");
  await waitFor(() => recovered.list()[0]?.state === "idle");
  assert.equal(fake.options.length, 1);
  assert.equal(fake.options[0]?.resume, "sdk-1");
  assert.equal(fake.options[0]?.cwd, f.cwd);
  assert.equal(fake.users[0]?.session_id, "sdk-1");
});

test("large SDK tool output is stored as a BlobRef and round-trips in full", { timeout: TEST_TIMEOUT }, async t => {
  const text = "界😀\n".repeat(INLINE_CAP);
  const f = fixture(t, { toolOutput: text });
  const id = await f.create();
  await waitFor(() => f.sessions.list()[0]?.state === "idle");
  const result = f.sessions.log(id).readAfter(0).events.find(event => event.kind === "tool_result");
  assert.ok(result?.kind === "tool_result");
  assert.equal(result.toolUseId, "tool-1");
  assert.equal(result.ok, true);
  assert.ok(typeof result.text !== "string");
  assert.equal(result.text.bytes, Buffer.byteLength(text));
  assert.equal(result.text.preview, text.slice(0, 400));
  assert.equal(f.sessions.log(id).blob(result.text.blob), text);
});

test("desktop handoff waits for idle, holds new input, persists once and names the SDK session", async t => {
  const calls: { sessionId: string; title: string; cwd: string }[] = [];
  let finish: (() => void) | undefined;
  const logs: string[] = [];
  const f = fixture(t, { permission: true }, {
    handoff: async request => { calls.push(request); await new Promise<void>(resolve => { finish = resolve; }); return "opened"; },
    log: line => logs.push(line),
  });
  const id = await f.create();
  await waitFor(() => f.permissions.pending(id).length === 1);
  assert.equal(calls.length, 0);
  f.sessions.decide(id, f.permissions.pending(id)[0]!.id, "allow");
  await waitFor(() => calls.length === 1);
  assert.deepEqual(calls[0], { sessionId: "sdk-1", title: "ping", cwd: f.cwd });
  assert.equal(f.fake.options[0]?.title, "ping");
  f.sessions.send(id, "during-handoff", "again");
  await nextTick();
  assert.equal(f.fake.users.length, 1);
  finish!();
  await waitFor(() => f.permissions.pending(id).length === 1);
  f.sessions.decide(id, f.permissions.pending(id)[0]!.id, "allow");
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  assert.equal(f.fake.users.length, 2);
  assert.equal(calls.length, 1);
  assert.match(logs[0]!, /opened/);
  f.sessions.shutdown();
  const recovered = new Sessions({ dir: f.dir, router, permissions: f.permissions, queryFn: f.fake.queryFn,
    handoff: async request => { calls.push(request); return "opened"; }, onEvent: () => {}, onSessions: () => {} });
  f.instances.push(recovered);
  recovered.send(id, "after-handoff-restart", "continue");
  await waitFor(() => f.permissions.pending(id).length === 1);
  recovered.decide(id, f.permissions.pending(id)[0]!.id, "allow");
  await waitFor(() => recovered.summaryOf(id)?.state === "idle");
  assert.equal(calls.length, 1);
});

for (const owner of ["new", "open", "bridge"] as const) test(`desktop handoff preserves active background work with ${owner} ownership`, async t => {
  const projects = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-background-"));
  t.after(() => fs.rmSync(projects, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const sdkId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const registry = new Map<string, DesktopProcess>();
  const boundary = controlledQueries();
  let calls = 0;
  const bridgeClient = new BridgeClient({ auth: () => ({ accessToken: "fake", organizationUuid: "org", expiresAt: Date.now() + 60_000 }), fetch: async () => Response.json({ data: [], worker_status: "idle" }) });
  const f = fixture(t, {}, { queryFn: boundary.queryFn, desktopProjects: projects, desktopRegistry: () => registry, desktopProcesses: () => "", bridgeClient,
    handoff: async () => { calls++; return "opened"; }, log() {} });
  const id = await f.create();
  await waitFor(() => boundary.queries.length === 1);
  const query = boundary.queries[0]!;
  query.emit({ type: "system", subtype: "init", session_id: sdkId });
  query.emit({ type: "assistant", message: { id: "launch", content: [{ type: "tool_use", id: "agent", name: "Agent", input: { description: "Review", run_in_background: true } }] } });
  query.emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "agent", content: '{"isAsync":true,"agentId":"worker"}' }] } });
  if (owner !== "new") registry.set(sdkId, { sessionId: sdkId, pid: 42, status: "idle", ...(owner === "bridge" ? { bridgeSessionId: "bridge" } : {}) });
  query.emit({ type: "result", subtype: "success" });
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  await f.sessions.pollDesktop(); await nextTick();
  assert.equal(query.closed, false, "main result and desktop adoption must not abort the worker");
  assert.equal(calls, 0);
  query.emit({ type: "user", message: { content: "<task-notification><task-id>worker</task-id><tool-use-id>agent</tool-use-id><status>completed</status><result>Review finished</result></task-notification>" } });
  await waitFor(() => f.sessions.summaryOf(id)?.tasks === 0);
  await f.sessions.pollDesktop();
  await waitFor(() => query.closed);
  assert.equal(calls, owner === "new" ? 1 : 0);
  assert.equal(reduce(f.sessions.log(id).readAfter(0).events).items.find(item => item.type === "subagent")?.status, "done");
  // The end is marked as a background worker's, with where it arrived, so a phone counts it in the group open then.
  const worker = reduce(f.sessions.log(id).readAfter(0).events).items.find(item => item.type === "subagent");
  assert.ok(worker?.type === "subagent" && worker.background === true);
  assert.deepEqual(worker.ends?.map(end => end.status), ["done"]);
});

test("a deferred handoff rechecks background activity before closing the SDK", async t => {
  const boundary = controlledQueries();
  let calls = 0;
  const f = fixture(t, {}, { queryFn: boundary.queryFn, handoff: async () => { calls++; return "opened"; }, log() {} });
  const id = await f.create();
  await waitFor(() => boundary.queries.length === 1);
  const query = boundary.queries[0]!;
  query.emit({ type: "system", subtype: "init", session_id: "sdk-race" });
  query.emit({ type: "result", subtype: "success" });
  query.emit({ type: "assistant", message: { id: "late-launch", content: [{ type: "tool_use", id: "agent", name: "Agent", input: { description: "Late worker", run_in_background: true } }] } });
  query.emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "agent", content: '{"isAsync":true,"agentId":"worker"}' }] } });
  await waitFor(() => f.sessions.summaryOf(id)?.tasks === 1);
  assert.equal(query.closed, false);
  assert.equal(calls, 0);
  query.emit({ type: "user", message: { content: "<task-notification><task-id>worker</task-id><status>stopped</status></task-notification>" } });
  await waitFor(() => f.sessions.summaryOf(id)?.tasks === 0);
  await f.sessions.pollDesktop();
  await waitFor(() => calls === 1);
  assert.equal(reduce(f.sessions.log(id).readAfter(0).events).items.find(item => item.type === "subagent")?.status, "stopped");
});

test("settings restart waits for background work before closing the SDK", async t => {
  const boundary = controlledQueries();
  const f = fixture(t, {}, { queryFn: boundary.queryFn });
  const id = await f.create();
  await waitFor(() => boundary.queries.length === 1);
  const query = boundary.queries[0]!;
  query.emit({ type: "assistant", message: { id: "launch", content: [{ type: "tool_use", id: "agent", name: "Agent", input: { description: "Review" } }] } });
  query.emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "agent", content: '{"isAsync":true,"agentId":"worker"}' }] } });
  await waitFor(() => f.sessions.summaryOf(id)?.tasks === 1);
  await f.sessions.setModel(id, "claude-test", "max");
  query.emit({ type: "result", subtype: "success" });
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  assert.equal(query.closed, false);
  query.emit({ type: "user", message: { content: "<task-notification><task-id>worker</task-id><status>completed</status></task-notification>" } });
  await waitFor(() => f.sessions.summaryOf(id)?.tasks === 0);
  await f.sessions.pollDesktop();
  await waitFor(() => query.closed);
});

for (const toolId of [true, false]) test(`a handed-off SDK worker's stopped transcript notification closes its existing card (${toolId ? "tool id" : "task id"})`, async t => {
  const f = await modFixture(t);
  const file = path.join(f.projects, "project", `${f.sdkId}.jsonl`);
  const launch = { type: "assistant", message: { id: "launch", content: [{ type: "tool_use", id: "agent", name: "Agent", input: { description: "Review", run_in_background: true } }] } };
  const started = { type: "user", toolUseResult: { isAsync: true, agentId: "worker" }, message: { content: [{ type: "tool_result", tool_use_id: "agent", content: '{"isAsync":true,"agentId":"worker"}' }] } };
  // Reproduce a pre-fix host record whose worker was handed off while still running.
  f.sessions.log(f.id).append({ kind: "subagent", toolUseId: "agent", sub: "sub-agent", description: "Review", model: "sol", status: "running", steps: 3 });
  f.sessions.log(f.id).append({ kind: "assistant", msg: "launch", model: "sol", text: "", tools: [{ id: "agent", name: "Agent", summary: "Review", input: JSON.stringify(launch.message.content[0]!.input) }] });
  f.sessions.log(f.id).append({ kind: "tool_result", toolUseId: "agent", ok: true, text: started.message.content[0]!.content });
  fs.appendFileSync(file, transcriptLine(launch) + transcriptLine(started));
  // Starting the tail after the SDK's launch lines must still remember that worker.
  const records = JSON.parse(fs.readFileSync(path.join(f.dir, "sessions.json"), "utf8")) as { transcriptOffset?: number }[];
  f.sessions.shutdown();
  records[0]!.transcriptOffset = fs.statSync(file).size;
  fs.writeFileSync(path.join(f.dir, "sessions.json"), JSON.stringify(records));
  const active = new Sessions({ dir: f.dir, router, permissions: f.permissions, queryFn: f.boundary.queryFn, desktopProjects: f.projects, desktopRegistry: () => f.registry, desktopProcesses: () => "", onEvent() {}, onSessions() {} });
  f.instances.push(active);
  fs.appendFileSync(file, transcriptLine({ type: "user", isMeta: true, message: { content: `<task-notification><task-id>worker</task-id>${toolId ? "<tool-use-id>agent</tool-use-id>" : ""}<status>stopped</status><result>didn't finish before the previous session ended</result></task-notification>` } }));
  await active.pollDesktop();
  assert.equal(reduce(active.log(f.id).readAfter(0).events).items.find(item => item.type === "subagent")?.status, "stopped");
  assert.equal(active.summaryOf(f.id)?.tasks, 0);
  assert.equal(active.summaryOf(f.id)?.taskHistory?.[0]?.state, "stopped");
});

test("desktop handoff waits until already queued turns finish", async t => {
  const counts: number[] = [];
  const f = fixture(t, { permission: true }, { handoff: async () => { counts.push(f.fake.users.length); return "opened"; }, log: () => {} });
  const id = await f.create();
  await waitFor(() => f.permissions.pending(id).length === 1);
  f.sessions.send(id, "queued", "second turn");
  assert.equal(f.permissions.pending(id).length, 0);
  await waitFor(() => f.fake.users.length === 2 && f.permissions.pending(id).length === 1);
  assert.deepEqual(counts, []);
  f.sessions.decide(id, f.permissions.pending(id)[0]!.id, "allow");
  await waitFor(() => counts.length === 1);
  assert.deepEqual(counts, [2]);
});

test("desktop handoff failures persist and retry only at a later idle, at most three times across restarts", async t => {
  let calls = 0;
  const logs: string[] = [];
  const handoff = async () => { calls++; throw new Error("timeout"); };
  const f = fixture(t, {}, { handoff, log: line => logs.push(line) });
  const id = await f.create();
  await waitFor(() => logs.length === 1);
  const saved = () => (JSON.parse(fs.readFileSync(path.join(f.dir, "sessions.json"), "utf8")) as { desktopHandoff: string; desktopHandoffAttempts: number; desktopHandoffError: string }[])[0]!;
  assert.deepEqual([saved().desktopHandoff, saved().desktopHandoffAttempts, saved().desktopHandoffError], ["failed", 1, "timeout"]);
  for (let i = 0; i < 5; i++) await f.sessions.pollDesktop();
  assert.equal(calls, 1, "polls without a new turn do not spin retries");
  await f.sessions.send(id, "retry-turn", "again");
  await waitFor(() => logs.length === 2);
  assert.equal(saved().desktopHandoffAttempts, 2);
  f.sessions.shutdown();
  const recovered = new Sessions({ dir: f.dir, router, permissions: f.permissions, queryFn: f.fake.queryFn,
    handoff, log: line => logs.push(line), onEvent: () => {}, onSessions: () => {} });
  f.instances.push(recovered);
  recovered.recover();
  await recovered.send(id, "retry-after-restart", "again");
  await waitFor(() => logs.length === 3);
  await recovered.send(id, "past-limit", "again");
  await waitFor(() => f.fake.users.length === 4 && recovered.summaryOf(id)?.state === "idle");
  assert.equal(calls, 3);
  assert.equal(saved().desktopHandoffAttempts, 3);
  assert.match(logs[0]!, /failed: timeout/);
  assert.match(logs[2]!, /attempt 3\/3/);
  assert.ok(recovered.log(id).tail().events.some(e => e.kind === "notice" && e.code === "desktop_handoff_failed"));
});

test("a handoff the CLI refuses for want of its own login says so once and is not retried", async t => {
  let calls = 0;
  const logs: string[] = [];
  // CLI 2.1.331's words (2026-12-01), behind the PTY's escape codes.
  const handoff = async () => { calls++; throw new Error("exit 1 \u001b[31m--desktop requires signing in with a Claude account. Run `claude auth login` to sign in.\u001b[0m"); };
  const f = fixture(t, {}, { handoff, log: line => logs.push(line) });
  const id = await f.create();
  await waitFor(() => logs.length === 1);
  const notices = () => f.sessions.log(id).tail().events.filter(e => e.kind === "notice" && /^desktop_handoff_(login|retry|failed)$/.test(e.code));
  assert.deepEqual(notices().map(e => e.kind === "notice" ? [e.code, e.text] : []), [["desktop_handoff_login", "이 컴퓨터의 Claude Code에 로그인되어 있지 않아 Claude 앱에서 대화를 열지 못했습니다. 터미널에서 Claude Code를 한 번 실행하고 /login으로 로그인해 주세요. 휴대폰의 대화 기록은 유지됩니다."]]);
  await f.sessions.send(id, "next-turn", "again");
  await waitFor(() => f.fake.users.length === 2 && f.sessions.summaryOf(id)?.state === "idle");
  assert.equal(calls, 1, "the same refusal would come back: no retry");
});

test("handoff closes an idle SDK writer and waits for real process exit before invoking the runner", async t => {
  const exited = Promise.withResolvers<void>();
  const boundary = controlledQueries();
  let calls = 0;
  const f = fixture(t, {}, { queryFn: params => ({ ...boundary.queryFn(params), processExited: exited.promise }),
    handoff: async () => { assert.equal(boundary.queries[0]!.closed, true); calls++; return "opened"; }, log: () => {} });
  const id = await f.create();
  await waitFor(() => boundary.queries.length === 1);
  const first = boundary.queries[0]!;
  first.emit({ type: "system", subtype: "init", session_id: "sdk-exiting" });
  first.emit({ type: "result", subtype: "success" });
  await waitFor(() => first.closed);
  assert.equal(calls, 0, "close() alone must not permit a second writer");
  await f.sessions.send(id, "while-exiting", "kept until exit");
  await nextTick();
  assert.equal(boundary.queries.length, 1);
  exited.resolve();
  await waitFor(() => calls === 1 && boundary.queries.length === 2);
  await waitFor(() => boundary.queries[1]!.users.length === 1);
  assert.equal(boundary.queries[1]!.users[0]!.message.content, "kept until exit");
  boundary.queries[1]!.emit({ type: "result", subtype: "success" });
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  assert.equal(calls, 1);
});

for (const reachable of [true, false]) test(`input accepted during handoff ${reachable ? "uses the new app bridge" : "resumes through the SDK once the app is idle"}, never a second concurrent writer`, async t => {
  const projects = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-app-projects-"));
  t.after(() => fs.rmSync(projects, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const sdkId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const registry = new Map<string, DesktopProcess>();
  const posts: string[] = [];
  const bridgeClient = new BridgeClient({ auth: () => ({ accessToken: "fixture-token", organizationUuid: "org", expiresAt: Date.now() + 60_000 }), fetch: async (url, options) => {
    if (options?.method === "POST") { posts.push(String(options.body)); return Response.json({}); }
    if (String(url).includes("/events/stream")) return new Response(new ReadableStream({ start(controller) { options?.signal?.addEventListener("abort", () => controller.close(), { once: true }); } }));
    return Response.json({ data: [], worker_status: "idle" });
  } });
  const boundary = controlledQueries();
  const finish = Promise.withResolvers<void>();
  let called = false;
  const f = fixture(t, {}, { queryFn: boundary.queryFn, desktopProjects: projects, desktopRegistry: () => registry, desktopProcesses: () => "", bridgeClient,
    handoff: async () => { called = true; await finish.promise; return "opened"; }, log: () => {} });
  const id = await f.create();
  await waitFor(() => boundary.queries.length === 1);
  fs.mkdirSync(path.join(projects, "project"));
  fs.writeFileSync(path.join(projects, "project", `${sdkId}.jsonl`), JSON.stringify({ type: "user", uuid: "first", cwd: f.cwd, message: { content: "ping" } }) + "\n");
  const first = boundary.queries[0]!;
  first.emit({ type: "system", subtype: "init", session_id: sdkId });
  first.emit({ type: "result", subtype: "success" });
  await waitFor(() => called);
  const photo = Buffer.from("photo accepted during handoff").toString("base64");
  const attachments = [{ blob: f.sessions.log(id).image(photo), name: "photo.png", mediaType: "image/png" }];
  await f.sessions.send(id, "during-app-handoff", "accepted during handoff", attachments);
  await f.sessions.send(id, "during-app-handoff", "accepted during handoff", attachments, "interrupt");
  assert.equal(await f.sessions.sendQueued(id, "during-app-handoff"), id, "send-now cannot bypass the writer-exit barrier");
  assert.deepEqual(f.sessions.summaryOf(id)?.queue?.map(item => item.id), ["during-app-handoff"]);
  assert.equal(MessageReceipts.open(path.join(f.dir, "receipts.json")).status(`send:${id}:during-app-handoff`), null, "queued acceptance does not pretend the input reached a worker");
  registry.set(sdkId, { sessionId: sdkId, pid: 42, status: "idle", ...(reachable ? { bridgeSessionId: "bridge" } : {}) });
  finish.resolve();
  if (!reachable) {
    // Issue #102: the app only holds the handed-off session open, so the host resumes it itself.
    await waitFor(() => boundary.queries.length === 2 && boundary.queries[1]!.users.length === 1);
    assert.equal(first.closed, true, "the first writer exited before the resume");
    assert.equal(boundary.queries[1]!.options.resume, sdkId);
    assert.ok(JSON.stringify(boundary.queries[1]!.users[0]).includes(photo), "queue-owned photo bytes reach the resumed turn");
    assert.equal(posts.length, 0);
    await waitFor(() => f.sessions.summaryOf(id)?.queue === undefined);
    await f.sessions.send(id, "during-app-handoff", "accepted during handoff", attachments);
    assert.equal(boundary.queries[1]!.users.length, 1, "the original phone id completes exactly once");
    return;
  }
  // The app's bridge drops a host post (rcAppSession) and no mod answers here: the queued input fails
  // visibly on its row instead of being posted, and no second writer starts either.
  await waitFor(() => f.sessions.summaryOf(id)?.queue?.[0]?.error === DESKTOP_MOD_OFFLINE_SEND);
  assert.equal(first.closed, true);
  assert.equal(boundary.queries.length, 1);
  assert.deepEqual(posts, [], "nothing is posted to the app's bridge");
  assert.equal(f.sessions.list().length, 1);
  assert.equal(f.sessions.log(id).readAfter(0).events.some(event => event.kind === "user" && event.clientMsgId === "during-app-handoff"), false, "no user event for a message that never ran");
  assert.equal(MessageReceipts.open(path.join(f.dir, "receipts.json")).status(`send:${id}:during-app-handoff`), null);
});

test("a handed-off session waits while the app runs a turn, across a host restart, then resumes once", async t => {
  const projects = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-busy-"));
  t.after(() => fs.rmSync(projects, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const sdkId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
  const registry = new Map<string, DesktopProcess>();
  const boundary = controlledQueries();
  const f = fixture(t, {}, { queryFn: boundary.queryFn, desktopProjects: projects, desktopRegistry: () => registry, desktopProcesses: () => "",
    handoff: async () => { registry.set(sdkId, { sessionId: sdkId, pid: 7, status: "busy" }); return "opened"; }, log: () => {} });
  const id = await f.create();
  await waitFor(() => boundary.queries.length === 1);
  fs.mkdirSync(path.join(projects, "project"));
  fs.writeFileSync(path.join(projects, "project", `${sdkId}.jsonl`), JSON.stringify({ type: "user", uuid: "first", cwd: f.cwd, message: { content: "ping" } }) + "\n");
  boundary.queries[0]!.emit({ type: "system", subtype: "init", session_id: sdkId });
  boundary.queries[0]!.emit({ type: "result", subtype: "success" });
  await waitFor(() => registry.has(sdkId) && boundary.queries[0]!.closed);
  await f.sessions.send(id, "while-app-works", "sent while the app works");
  f.sessions.pollQueued();
  await waitFor(() => f.sessions.summaryOf(id)?.queue?.[0]?.wait === "desktop_busy");
  assert.equal(boundary.queries.length, 1, "no second writer while the app is busy");
  f.sessions.shutdown();
  const active = new Sessions({ dir: f.dir, router, permissions: f.permissions, queryFn: boundary.queryFn, desktopProjects: projects,
    desktopRegistry: () => registry, desktopProcesses: () => "", modOfferMs: 5, onEvent() {}, onSessions() {}, log() {} });
  f.instances.push(active);
  active.recover();
  active.pollQueued();
  assert.equal(boundary.queries.length, 1, "still busy after the restart");
  registry.get(sdkId)!.status = "idle";
  active.pollQueued();
  await waitFor(() => boundary.queries.length === 2 && boundary.queries[1]!.users.length === 1);
  assert.equal(boundary.queries[1]!.options.resume, sdkId);
  active.pollQueued();
  await waitFor(() => active.summaryOf(id)?.queue === undefined);
  assert.equal(boundary.queries.length, 2, "sent exactly once");
});

test("a successful later handoff clears the durable failure and is not attempted again", async t => {
  let calls = 0;
  const lines: string[] = [];
  const f = fixture(t, {}, { handoff: async () => { if (++calls === 1) throw new Error("app unavailable"); return "opened"; }, log: line => lines.push(line) });
  const id = await f.create();
  await waitFor(() => lines.length === 1);
  await f.sessions.send(id, "retry-success", "again");
  await waitFor(() => lines.length === 2);
  const record = (JSON.parse(fs.readFileSync(path.join(f.dir, "sessions.json"), "utf8")) as Record<string, unknown>[])[0]!;
  assert.equal(record.desktopHandoff, "attempted");
  assert.equal(record.desktopHandoffAttempts, 2);
  assert.equal(record.desktopHandoffError, undefined);
  await f.sessions.send(id, "after-success", "again");
  await waitFor(() => f.fake.users.length === 3 && f.sessions.summaryOf(id)?.state === "idle");
  assert.equal(calls, 2);
});

test("handoff does not reopen a conversation already owned by Desktop with RC off", async t => {
  const projects = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-existing-"));
  t.after(() => fs.rmSync(projects, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const registry = new Map<string, DesktopProcess>();
  let calls = 0;
  const f = fixture(t, { permission: true }, { desktopProjects: projects, desktopRegistry: () => registry, desktopProcesses: () => "",
    handoff: async () => { calls++; return "opened"; }, modOfferMs: 5, log() {} });
  const id = await f.create();
  await waitFor(() => f.permissions.pending(id).length === 1);
  registry.set("sdk-1", { sessionId: "sdk-1", pid: 42, status: "idle" });
  f.sessions.decide(id, f.permissions.pending(id)[0]!.id, "allow");
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  await f.sessions.pollDesktop();
  assert.equal(calls, 0);
  assert.equal(f.fake.spies.close, 1, "the idle SDK stops rather than remaining a second writer");
  await f.sessions.send(id, "after-adoption", "the phone keeps going while the app is idle");
  await waitFor(() => f.fake.users.length === 2);
});

test("without a handoff runner the phone is told once that the session is not in the Claude app (#181)", async t => {
  const f = fixture(t);
  const id = await f.create();
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  const notices = (sessions: Sessions) => sessions.log(id).tail().events.filter(e => e.kind === "notice" && e.code === "desktop_handoff_unavailable");
  assert.equal(notices(f.sessions).length, 1);
  const notice = notices(f.sessions)[0]!;
  assert.equal(notice.kind === "notice" && notice.text, undefined, "no terminal command: a second writer would fork the conversation");
  const records: { desktopHandoff: string; desktopHandoffUnavailableNoted?: boolean }[] = JSON.parse(fs.readFileSync(path.join(f.dir, "sessions.json"), "utf8"));
  assert.equal(records[0]!.desktopHandoff, "pending", "excluded would hand the transcript to the app's own list");
  assert.equal(records[0]!.desktopHandoffUnavailableNoted, true);
  await f.sessions.send(id, "second", "again");
  await waitFor(() => f.fake.users.length === 2);
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  assert.equal(notices(f.sessions).length, 1, "later turns do not repeat it");

  // A host restart starts a new SDK query, which announces its init again.
  f.sessions.shutdown();
  const again = fixture(t);
  const restarted = new Sessions({ dir: f.dir, router, permissions: again.permissions, queryFn: again.fake.queryFn, coalesceMs: 5, log() {}, onEvent() {}, onSessions() {} });
  f.instances.push(restarted);
  restarted.recover();
  await restarted.send(id, "after-restart", "back again");
  await waitFor(() => again.fake.users.length === 1);
  await waitFor(() => restarted.summaryOf(id)?.state === "idle");
  assert.equal(notices(restarted).length, 1, "a restart does not write it a second time");
});

test("the unavailable-notice flag is saved only after the notice is in the log (#181)", async t => {
  const lines: string[] = [];
  const f = fixture(t, {}, { log: line => lines.push(line) });
  const real = EventLog.prototype.append;
  let failures = 1;
  t.mock.method(EventLog.prototype, "append", function (this: EventLog, body: Parameters<EventLog["append"]>[0], at?: number) {
    if (body.kind === "notice" && body.code === "desktop_handoff_unavailable" && failures-- > 0) throw new Error("disk full");
    return real.call(this, body, at);
  });
  const id = await f.create();
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  const noticeCount = (sessions: Sessions) => sessions.log(id).tail().events.filter(e => e.kind === "notice" && e.code === "desktop_handoff_unavailable").length;
  const flag = () => (JSON.parse(fs.readFileSync(path.join(f.dir, "sessions.json"), "utf8")) as { desktopHandoffUnavailableNoted?: boolean }[])[0]!.desktopHandoffUnavailableNoted;
  assert.equal(noticeCount(f.sessions), 0, "the append failed");
  assert.equal(flag(), undefined, "so the flag was not saved, and the notice is not lost for good");
  assert.equal(f.sessions.summaryOf(id)?.state, "idle", "a notice that fails does not end the turn");
  assert.ok(lines.some(line => /could not record the "not in the Claude app" notice: disk full/.test(line)), "nothing silent");

  // The next query's init tries again, and this time the notice and then the flag land.
  f.sessions.shutdown();
  const again = fixture(t);
  const restarted = new Sessions({ dir: f.dir, router, permissions: again.permissions, queryFn: again.fake.queryFn, coalesceMs: 5, log() {}, onEvent() {}, onSessions() {} });
  f.instances.push(restarted);
  restarted.recover();
  await restarted.send(id, "after-restart", "back again");
  await waitFor(() => restarted.summaryOf(id)?.state === "idle");
  assert.equal(noticeCount(restarted), 1);
  assert.equal(flag(), true);
});

test("with a handoff runner no unavailable notice is written", async t => {
  const f = fixture(t, {}, { handoff: async () => "opened", log() {} });
  const id = await f.create();
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  assert.equal(f.sessions.log(id).tail().events.some(e => e.kind === "notice" && e.code === "desktop_handoff_unavailable"), false);
});

for (const status of ["pending", "opening"]) test(`a ${status} Desktop handoff recovers and retries without a new phone turn`, async t => {
  const f = fixture(t);
  const id = await f.create();
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  f.sessions.shutdown();
  const file = path.join(f.dir, "sessions.json");
  const records: { desktopHandoff: string; desktopHandoffAttempts: number }[] = JSON.parse(fs.readFileSync(file, "utf8"));
  records[0]!.desktopHandoff = status;
  records[0]!.desktopHandoffAttempts = status === "opening" ? 1 : 0;
  fs.writeFileSync(file, JSON.stringify(records));
  let now = Date.now(), calls = 0;
  const requests: string[] = [];
  const recovered = new Sessions({ dir: f.dir, router, permissions: f.permissions, queryFn: () => { throw new Error("must not spawn another SDK writer"); }, now: () => now,
    handoff: async request => { requests.push(request.sessionId); if (++calls === 1) throw new Error("temporary launcher failure"); return "opened"; }, log() {}, onEvent() {}, onSessions() {} });
  f.instances.push(recovered);
  recovered.recover();
  await recovered.pollDesktop();
  await nextTick(); await nextTick();
  assert.equal(calls, 1);
  assert.ok(recovered.log(id).tail().events.some(e => e.kind === "notice" && e.code === "desktop_handoff_retry"));
  await recovered.pollDesktop();
  assert.equal(calls, 1, "retry has a delay, not a tight poll loop");
  now += 30_000;
  await recovered.pollDesktop();
  await nextTick(); await nextTick();
  assert.equal(calls, 2);
  assert.deepEqual(requests, ["sdk-1", "sdk-1"], "the same transcript is handed over, never a fork");
  assert.ok(recovered.log(id).tail().events.some(e => e.kind === "notice" && e.code === "desktop_handoff_requested"));
  assert.equal(recovered.log(id).tail().events.filter(e => e.kind === "user").length, 1);
  now += 60_000;
  await recovered.pollDesktop();
  assert.equal(calls, 2, "a confirmed launcher request is not repeated");
});

test("attention: a permission request is set, survives `seen`, and clears when the approval is answered", async t => {
  const f = fixture(t, { permission: true });
  const id = await f.create();
  await waitFor(() => f.permissions.pending(id).length === 1);
  assert.equal(f.sessions.summaryOf(id)?.attention?.reason, "permission");
  // Looking at the session (seen) must NOT clear a permission request.
  assert.equal(f.sessions.markSeen(id), false);
  assert.equal(f.sessions.summaryOf(id)?.attention?.reason, "permission");
  // Answering it clears the permission attention; the turn then finishes unseen, so "finished" appears.
  await f.sessions.decide(id, f.permissions.pending(id)[0]!.id, "allow");
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  assert.notEqual(f.sessions.summaryOf(id)?.attention?.reason, "permission");
});

test("mark done never clears a live approval: the person must answer it", async t => {
  const f = fixture(t, { permission: true });
  const id = await f.create();
  await waitFor(() => f.permissions.pending(id).length === 1);
  assert.throws(() => f.sessions.markDone(id), (error: Error & { code?: string }) => error.code === "live_request");
  assert.equal(f.sessions.summaryOf(id)?.attention?.reason, "permission");
  assert.equal(sessionGroup(f.sessions.list().find(s => s.id === id)!), "input");
  // Answered, the turn finishes unseen; that finished mark is the person's to mark done.
  await f.sessions.decide(id, f.permissions.pending(id)[0]!.id, "allow");
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  f.sessions.markDone(id);
  assert.equal(sessionGroup(f.sessions.list().find(s => s.id === id)!), "done");
  assert.throws(() => f.sessions.markDone("no-such-session"), /no such session/);
});

test("real host transitions classify identically in home sections and switcher glyphs", async t => {
  const f = fixture(t, { permission: true });
  const id = await f.create();
  const state = () => {
    const snapshot = f.sessions.list().find(s => s.id === id)!;
    return [sessionGroup(snapshot), sidebarState(snapshot)];
  };
  assert.deepEqual(state(), ["working", "running"]);
  await waitFor(() => f.permissions.pending(id).length === 1);
  assert.deepEqual(state(), ["input", "waiting"]);
  f.sessions.markSeen(id);
  assert.deepEqual(state(), ["input", "waiting"], "looking does not answer an approval");
  await f.sessions.decide(id, f.permissions.pending(id)[0]!.id, "allow");
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  assert.deepEqual(state(), ["review", "unread"]);
  f.sessions.markSeen(id);
  assert.deepEqual(state(), ["done", "read"]);
});

test("attention: a finished turn is marked unseen, cleared by seen, and restorable", async t => {
  const f = fixture(t);
  const id = await f.create();
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  assert.equal(f.sessions.summaryOf(id)?.attention?.reason, "finished");
  assert.equal(f.sessions.markSeen(id), true);
  assert.equal(f.sessions.summaryOf(id)?.attention, null);
  assert.equal(f.sessions.markUnread(id).reason, "finished");
  assert.equal(f.sessions.summaryOf(id)?.attention?.reason, "finished");
});

test("a session read on the phone loses the app's unread dot until newer activity, and that survives a restart", async t => {
  let now = 3_000_000;
  const cliId = "cccccccc-cccc-cccc-cccc-cccccccccccc";
  const app = claudeAppData(t, cliId);
  const sends: number[] = [];
  const f = fixture(t, {}, { queryFn: scriptedQuery({}, cliId).queryFn, now: () => now, desktopSidebar: { root: app.root }, onSessions: () => sends.push(now) });
  const id = await f.create();
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  const listed = (instance = f.sessions) => instance.list().find(s => s.id === id);
  const listState = () => JSON.parse(fs.readFileSync(path.join(f.dir, "list-state.json"), "utf8")) as { readAt: Record<string, number> };
  assert.equal(listed()?.unread, true, "the app lists the session as unread and nobody read it yet");
  // A look after the last activity clears the dot and records the activity it covered, not a later clock.
  const before = sends.length;
  assert.equal(f.sessions.markSeen(id), true);
  assert.equal(listed()?.unread, false);
  assert.equal(listState().readAt[id], 3_000_000);
  assert.ok(sends.length > before, "clearing the dot resends the list");
  // A presence ping that finds nothing new neither rewrites the file nor resends the list.
  const recorded = listState().readAt[id], resent = sends.length;
  now += 1000;
  assert.equal(f.sessions.markSeen(id), false);
  assert.equal(listState().readAt[id], recorded);
  assert.equal(sends.length, resent);
  // A restart keeps what the phone read.
  const restored = new Sessions({ dir: f.dir, router, permissions: f.permissions, queryFn: scriptedQuery({}, cliId).queryFn, now: () => now,
    desktopSidebar: { root: app.root }, onEvent() {}, onSessions() {}, log() {} });
  f.instances.push(restored);
  assert.equal(listed(restored)?.unread, false, "the read record is durable");
  // Newer activity in the app is unread again (the sidebar snapshot is cached for 3 s).
  app.row(3_001_000); now += 3001;
  assert.equal(listed(restored)?.unread, true);
  assert.equal(listed()?.unread, true);
  assert.equal(f.sessions.markSeen(id), true);
  assert.equal(listed()?.unread, false);
  // Mark unread forgets the record, so the app's unread set can show the dot again.
  f.sessions.markUnread(id);
  assert.equal(listed()?.unread, true);
  assert.equal(Object.hasOwn(listState().readAt, id), false);
});

test("a Claude app session read on the PC leaves review on the phone once the app's dot is the word, and the mark goes for good", async t => {
  let now = 3_000_000;
  const cliId = "cccccccc-cccc-cccc-cccc-cccccccccccc";
  const app = claudeAppData(t, cliId);
  app.unread([]);
  const f = fixture(t, {}, { queryFn: scriptedQuery({}, cliId).queryFn, now: () => now, desktopSidebar: { root: app.root } });
  const id = await f.create();
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  const group = () => sessionGroup(f.sessions.list().find(s => s.id === id)!);
  const held = () => (JSON.parse(fs.readFileSync(path.join(f.dir, "list-state.json"), "utf8")) as { attention: Record<string, unknown> }).attention[id];
  // Just finished: the app may not have written its unread set yet.
  assert.equal(group(), "review");
  now += APP_UNREAD_GRACE_MS + 1;
  assert.equal(group(), "done", "the app counts it read");
  assert.equal(held(), undefined, "the host's mark is gone, not just hidden");
  // The app marks it unread: review again, by the app's dot.
  app.unread([`local_${cliId}`]); now += 3001;
  assert.equal(group(), "review");
  // The person marks it unread on the phone while the app counts it read: that stands.
  app.unread([]); now += 3001;
  assert.equal(group(), "done");
  f.sessions.markUnread(id);
  now += 60_000;
  assert.equal(group(), "review");
  f.sessions.markSeen(id);
  assert.equal(group(), "done");
});

test("nextAttention maps a state change to the right reason", () => {
  const at = 100;
  assert.deepEqual(nextAttention(null, "running", "waiting", at), { reason: "permission", at });
  assert.deepEqual(nextAttention(null, "starting", "error", at), { reason: "failed", at });
  assert.deepEqual(nextAttention(null, "running", "idle", at), { reason: "finished", at });
  assert.equal(nextAttention(null, "starting", "idle", at), null); // a fresh session that never ran
  assert.equal(nextAttention({ reason: "finished", at }, "idle", "running", at), null);
  assert.equal(nextAttention({ reason: "permission", at }, "waiting", "idle", at)?.reason, "finished");
  // No transition keeps what is there.
  assert.deepEqual(nextAttention({ reason: "failed", at }, "error", "error", at), { reason: "failed", at });
});

test("archive: the flag round-trips, /exit archives, and nothing is deleted", async t => {
  const f = fixture(t);
  const id = await f.create();
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  assert.equal(f.sessions.summaryOf(id)?.archived, undefined);
  const seq = f.sessions.log(id).lastSeq;
  assert.equal(f.sessions.setArchived(id, true), true);
  assert.equal(f.sessions.summaryOf(id)?.archived, true);
  assert.equal(f.sessions.list().find(x => x.id === id)?.archived, true);
  assert.equal(f.sessions.setArchived(id, true), false, "archiving twice changes nothing");
  assert.equal(f.sessions.log(id).lastSeq, seq, "archiving touches no log");
  assert.equal(f.sessions.setArchived(id, false), true);
  assert.equal(f.sessions.summaryOf(id)?.archived, undefined);
  // /exit is the composer's archive path: it sets the flag and sends no turn.
  f.sessions.send(id, "exit-1", "/exit");
  assert.equal(f.sessions.summaryOf(id)?.archived, true);
  assert.equal(f.sessions.log(id).lastSeq, seq, "no turn is sent for /exit");
  // Durable: the flag is in list-state.json, so a restart keeps it.
  assert.ok((JSON.parse(fs.readFileSync(path.join(f.dir, "list-state.json"), "utf8")) as { archived: string[] }).archived.includes(id));
});

test("summarize uses Bash's first line, cwd-relative Read paths and Grep pattern plus path", () => {
  const cwd = path.resolve(os.tmpdir(), "summary-project");
  assert.equal(summarize("Bash", { command: "ls -la\npwd" }, cwd), "ls -la");
  assert.equal(summarize("Bash", { command: "\n\nls\npwd" }, cwd), "ls");
  assert.equal(summarize("Read", { file_path: path.join(cwd, "src", "index.ts") }, cwd), path.join("src", "index.ts"));
  if (!posixPaths) {
    const forward = path.join(cwd, "src", "index.ts").replaceAll("\\", "/");
    const drive = forward[0]!;
    const otherDriveCase = (drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase()) + forward.slice(1);
    assert.equal(summarize("Read", { file_path: otherDriveCase }, cwd), path.join("src", "index.ts"));
  }
  assert.equal(summarize("Read", { file_path: cwd }, cwd), ".");
  const outside = `${cwd}-other/file.ts`;
  assert.equal(summarize("Read", { file_path: outside }, cwd), outside);
  assert.equal(summarize("Grep", { pattern: "needle", path: path.join(cwd, "src") }, cwd), "needle  src");
  assert.equal(summarize("Grep", { pattern: "needle" }, cwd), "needle");
});

test("receipts go pending to completed on disk, and a completed resend never re-runs", { timeout: TEST_TIMEOUT }, async t => {
  const f = fixture(t);
  const id = await f.create();
  await waitFor(() => f.sessions.list()[0]?.state === "idle");
  const stored = JSON.parse(fs.readFileSync(path.join(f.dir, "receipts.json"), "utf8")) as { key: string; state: string }[];
  assert.ok(stored.some(r => r.key === "create:create-1" && r.state === "completed"), "create receipt completed on disk");
  assert.ok(stored.some(r => r.key === `send:${id}:create-1` && r.state === "completed"), "send receipt completed on disk");
  const users = f.fake.users.length;
  assert.equal(await f.sessions.send(id, "create-1", "ping"), id);
  f.sessions.send(id, "send-1", "again");
  await waitFor(() => f.fake.users.length === users + 1);
  assert.equal(await f.sessions.send(id, "send-1", "again"), id);
  await waitFor(() => f.sessions.list()[0]?.state === "idle");
  assert.equal(f.fake.users.length, users + 1, "completed resends ack without running again");
});

function reopen(t: TestContext, f: ReturnType<typeof fixture>) {
  const permissions = PermissionQueue.open(f.permissionsFile);
  const fake = scriptedQuery();
  const recovered = new Sessions({ dir: f.dir, router, permissions, queryFn: fake.queryFn, coalesceMs: 5, onEvent: () => {}, onSessions: () => {} });
  f.instances.push(recovered);
  return { permissions, fake, recovered };
}

test("a send resend orphaned by a restart answers outcome_unknown without running", { timeout: TEST_TIMEOUT }, async t => {
  const f = fixture(t);
  const id = await f.create();
  await waitFor(() => f.sessions.list()[0]?.state === "idle");
  // The first attempt wrote pending, then the host died before completing it.
  MessageReceipts.open(path.join(f.dir, "receipts.json")).begin(`send:${id}:orphan-1`, id);
  f.sessions.shutdown();
  const { fake, recovered } = reopen(t, f);
  assert.throws(() => recovered.send(id, "orphan-1", "lost turn"), /전송 결과를 확인할 수 없음/);
  assert.equal(fake.users.length, 0, "nothing reached the SDK");
  assert.equal(fake.options.length, 0);
  assert.equal(recovered.log(id).readAfter(0).events.filter(e => e.kind === "user" && e.clientMsgId === "orphan-1").length, 0);
});

test("a create resend orphaned by a restart answers outcome_unknown", { timeout: TEST_TIMEOUT }, async t => {
  const f = fixture(t);
  const id = await f.create();
  await waitFor(() => f.sessions.list()[0]?.state === "idle");
  MessageReceipts.open(path.join(f.dir, "receipts.json")).begin("create:orphan-create", "");
  f.sessions.shutdown();
  const { fake, recovered } = reopen(t, f);
  assert.throws(() => recovered.create({ clientMsgId: "orphan-create", cwd: f.cwd, model: "x", effort: null, text: "lost session" }), /전송 결과를 확인할 수 없음/);
  assert.equal(fake.options.length, 0);
  assert.equal(recovered.list().length, 1, "no duplicate session was started");
  void id;
});

// 2026-10-22: a message queued on the phone during a 25-minute turn was still on the phone three
// minutes after the turn ended — the app was asleep in a pocket. The host holds the queue now.
test("a queued message waits for the turn, then goes one at a time with no phone attached", { timeout: TEST_TIMEOUT }, async t => {
  const f = fixture(t, { permission: true });
  const id = await f.create();
  await waitFor(() => f.permissions.pending(id).length === 1);
  f.sessions.enqueue(id, "q-1", "first queued");
  f.sessions.enqueue(id, "q-2", "second queued");
  f.sessions.enqueue(id, "q-1", "first queued");
  assert.equal(f.fake.users.length, 1, "nothing goes while the turn waits on a permission");
  assert.deepEqual(f.sessions.summaryOf(id)?.queue?.map(item => [item.id, item.text]), [["q-1", "first queued"], ["q-2", "second queued"]], "a resent id is queued once");
  assert.equal(f.sessions.decide(id, f.permissions.pending(id)[0]!.id, "allow"), true);
  await waitFor(() => f.fake.users.length === 2);
  assert.equal(f.fake.users[1]!.message.content, "first queued");
  // The second waits for the turn the first started, which is now waiting on its own permission.
  await waitFor(() => f.permissions.pending(id).length === 1);
  await delay(30);
  assert.equal(f.fake.users.length, 2);
  assert.deepEqual(f.sessions.summaryOf(id)?.queue?.map(item => item.id), ["q-2"]);
  assert.equal(f.sessions.decide(id, f.permissions.pending(id)[0]!.id, "allow"), true);
  await waitFor(() => f.fake.users.length === 3);
  assert.equal(f.fake.users[2]!.message.content, "second queued");
  assert.equal(f.sessions.summaryOf(id)?.queue, undefined);
  // The queue's sends are ordinary user messages in the log, under the phone's ids.
  const users = f.sessions.log(id).readAfter(0).events.filter(e => e.kind === "user").map(e => e.kind === "user" ? e.clientMsgId : "");
  assert.deepEqual(users.slice(-2), ["q-1", "q-2"]);
  await waitFor(() => f.permissions.pending(id).length === 1);
  f.sessions.decide(id, f.permissions.pending(id)[0]!.id, "deny");
});

test("an idle session takes a queued message at once; Stop holds the queue until a send or resume", { timeout: TEST_TIMEOUT }, async t => {
  const f = fixture(t, { permission: true });
  const id = await f.create();
  await waitFor(() => f.permissions.pending(id).length === 1);
  f.sessions.enqueue(id, "held-1", "after the stop");
  await f.sessions.interrupt(id);
  f.sessions.holdQueue(id);
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  await delay(30);
  assert.equal(f.fake.users.length, 1, "a held queue does not go when the turn ends");
  assert.equal(f.sessions.summaryOf(id)?.queueHeld, true);
  // Edit: the text comes back and the item is gone.
  assert.deepEqual(f.sessions.removeQueued(id, "held-1"), { text: "after the stop", attachments: [] });
  assert.equal(f.sessions.summaryOf(id)?.queue, undefined);
  assert.equal(f.sessions.summaryOf(id)?.queueHeld, undefined);
  f.sessions.enqueue(id, "held-2", "again");
  f.sessions.holdQueue(id);
  await delay(30);
  assert.equal(f.fake.users.length, 2, "an idle, unheld session took held-2 at once");
  assert.equal(f.fake.users[1]!.message.content, "again");
  await waitFor(() => f.permissions.pending(id).length === 1);
  f.sessions.enqueue(id, "held-3", "resumed");
  f.sessions.holdQueue(id);
  f.sessions.decide(id, f.permissions.pending(id)[0]!.id, "allow");
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  await delay(30);
  assert.equal(f.fake.users.length, 2);
  f.sessions.resumeQueue(id);
  await waitFor(() => f.fake.users.length === 3);
  assert.equal(f.fake.users[2]!.message.content, "resumed");
  await waitFor(() => f.permissions.pending(id).length === 1);
  f.sessions.decide(id, f.permissions.pending(id)[0]!.id, "deny");
});

test("Send Now sends only the chosen message; the Stop hold stays on the rest", { timeout: TEST_TIMEOUT }, async t => {
  const f = fixture(t, { permission: true });
  const id = await f.create();
  await waitFor(() => f.permissions.pending(id).length === 1);
  f.sessions.enqueue(id, "now-a", "first");
  f.sessions.enqueue(id, "now-b", "second");
  await f.sessions.interrupt(id);
  f.sessions.holdQueue(id);
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  const before = f.fake.users.length;
  await f.sessions.sendQueued(id, "now-b");
  await waitFor(() => f.fake.users.length === before + 1);
  assert.equal(f.fake.users[before]!.message.content, "second");
  const summary = f.sessions.summaryOf(id);
  assert.equal(summary?.queueHeld, true, "the hold stays");
  assert.deepEqual(summary?.queue?.map(item => item.id), ["now-a"]);
  await delay(30);
  assert.equal(f.fake.users.length, before + 1, "the held message did not follow on its own");
  await waitFor(() => f.permissions.pending(id).length === 1);
  f.sessions.decide(id, f.permissions.pending(id)[0]!.id, "deny");
});

test("taking a queued message back restores upload-shaped attachments and retains bytes until the edited send", async t => {
  const f = fixture(t, { permission: true });
  const id = await f.create();
  await waitFor(() => f.permissions.pending(id).length === 1);
  const photo = Buffer.from("editing photo").toString("base64");
  const file = Buffer.from("editing document").toString("base64");
  const attachments = [
    { blob: f.sessions.log(id).image(photo), name: "photo.png", mediaType: "image/png" },
    { blob: f.sessions.log(id).image(file), name: "notes.txt", mediaType: "text/plain" },
  ];
  f.sessions.enqueue(id, "edit-queued", "original", attachments);
  const removed = f.sessions.removeQueued(id, "edit-queued");
  assert.deepEqual(removed, { text: "original", attachments });
  assert.equal(f.sessions.summaryOf(id)?.queue, undefined);
  assert.equal(fs.readdirSync(path.join(f.dir, "queue")).length, 2, "removing the queue item did not delete its draft files");
  assert.equal(f.sessions.removeQueued(id, "edit-queued"), null);
  // A desktop rebase can discard upload blobs after the item was returned to the composer.
  fs.rmSync(path.join(f.dir, "sessions", id, "blobs"), { recursive: true });
  assert.equal(f.sessions.blob(id, attachments[0]!.blob), photo);
  assert.equal(f.sessions.blob(id, attachments[1]!.blob), file);
  const retained = (await import("../src/queue.ts")).SendQueue.open(f.dir);
  assert.equal(retained.editingBlob(id, attachments[0]!.blob), photo, "the editing bytes also survive a host restart");
  await f.sessions.send(id, "edited-new-id", "edited", removed!.attachments);
  await waitFor(() => f.fake.users.length === 2);
  const content = f.fake.users[1]!.message.content;
  assert.ok(Array.isArray(content));
  assert.equal(content.find(block => block.type === "image")?.source.data, photo);
  const files = fs.readdirSync(path.join(f.cwd, ".ripple-attachments"));
  assert.equal(fs.readFileSync(path.join(f.cwd, ".ripple-attachments", files[0]!), "utf8"), "editing document");
  assert.equal(fs.readdirSync(path.join(f.dir, "queue")).length, 0, "the accepted edited send releases draft files");
  assert.equal(f.sessions.log(id).blob(attachments[0]!.blob), photo, "the event keeps its own image bytes");
  await waitFor(() => f.permissions.pending(id).length === 1);
  f.sessions.decide(id, f.permissions.pending(id)[0]!.id, "allow");
});

test("an edited photo retained across a new epoch is published under its new snapshot id", async t => {
  const f = fixture(t, { permission: true });
  const id = await f.create();
  await waitFor(() => f.permissions.pending(id).length === 1);
  const photo = Buffer.from("retained photo").toString("base64");
  const old = f.sessions.log(id);
  const blob = old.image(photo);
  f.sessions.enqueue(id, "edit-across-epoch", "original", [{ blob, name: "photo.png", mediaType: "image/png" }]);
  const edited = f.sessions.removeQueued(id, "edit-across-epoch")!;
  f.sessions.stop(id);
  await nextTick();
  f.sessions.shutdown();
  fs.rmSync(path.join(f.dir, "sessions", id), { recursive: true, force: true });
  const { recovered } = reopen(t, f);
  recovered.recover();
  assert.notEqual(recovered.log(id).epoch, old.epoch);
  await recovered.send(id, "edited-in-new-epoch", edited.text, edited.attachments);
  const event = recovered.log(id).tail().events.find(e => e.kind === "user" && e.clientMsgId === "edited-in-new-epoch");
  assert.ok(event?.images?.[0]?.blob);
  assert.notEqual(event.images[0].blob, blob);
  assert.equal(recovered.blob(id, event.images[0].blob), photo);
  assert.equal(recovered.blob(id, blob), null, "the old draft id is released after the accepted send");
});

test("send-now puts a queued message into the running turn; the queue survives a host restart", { timeout: TEST_TIMEOUT }, async t => {
  const f = fixture(t, { permission: true });
  const id = await f.create();
  await waitFor(() => f.permissions.pending(id).length === 1);
  f.sessions.enqueue(id, "now-1", "steer this in");
  f.sessions.enqueue(id, "later-1", "kept on disk");
  await f.sessions.sendQueued(id, "now-1");
  // Sent at once into the running query (the scripted one reads it when its turn ends).
  assert.ok(f.sessions.log(id).readAfter(0).events.some(e => e.kind === "user" && e.clientMsgId === "now-1"));
  assert.deepEqual(f.sessions.summaryOf(id)?.queue?.map(item => item.id), ["later-1"]);
  await assert.rejects(f.sessions.sendQueued(id, "gone"), /no longer queued/);
  // A new host over the same directory still holds what was queued.
  const reopened = JSON.parse(fs.readFileSync(path.join(f.dir, "queue.json"), "utf8"));
  assert.deepEqual(reopened[id].items.map((item: { id: string }) => item.id), ["later-1"]);
  assert.throws(() => f.sessions.enqueue("missing", "x-1", "text"), /no such session/);
  assert.throws(() => f.sessions.enqueue(id, "bad id!", "text"), /Invalid message id/);
  assert.throws(() => f.sessions.enqueue(id, "x-2", "  "), /Nothing to queue/);
  f.sessions.removeQueued(id, "later-1");
  await waitFor(() => f.permissions.pending(id).length >= 1);
  for (const p of f.permissions.pending(id)) f.sessions.decide(id, p.id, "deny");
});

test("one message id keeps one content: a reused id with other words is refused, the same words are acknowledged", async t => {
  const f = fixture(t);
  const id = await f.create();
  await waitFor(() => f.sessions.summaryOf(id)?.state === "idle");
  const first = f.sessions.send(id, "same-id", "first words");
  await Promise.resolve(first);
  await waitFor(() => f.sessions.log(id).readAfter(0).events.some(e => e.kind === "user" && e.clientMsgId === "same-id"));
  // A retry of the same message is answered without running again.
  assert.equal(f.sessions.send(id, "same-id", "first words"), id);
  // Different words under that id are a new message wearing a used id: say so instead of a false success.
  assert.throws(() => f.sessions.send(id, "same-id", "other words"), /같은 메시지 ID에 다른 내용이 이미 접수되었습니다/);
  const users = () => f.sessions.log(id).readAfter(0).events.filter(e => e.kind === "user" && e.clientMsgId === "same-id");
  assert.equal(users().length, 1, "the refused reuse never becomes a second message");
  // An attachment change is a content change too.
  assert.throws(() => f.sessions.send(id, "same-id", "first words", [{ blob: "b", name: "photo.png", mediaType: "image/png" }]), /같은 메시지 ID에 다른 내용이 이미 접수되었습니다/);
});

test("environment creation attaches once, sends once, and adopts the desktop CLI identity without duplicate rows", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "environment-app-"));
  const projects = path.join(root, "projects"); fs.mkdirSync(projects);
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const registry = new Map<string, DesktopProcess>();
  const calls: string[] = [];
  let reads = 0, handoffs = 0;
  const client = new BridgeClient({ auth: () => ({ accessToken: "fake", organizationUuid: "org", expiresAt: Date.now() + 60_000 }), fetch: async (url, options) => {
    const target = String(url);
    if (options?.method === "POST" && target.endsWith("/sessions")) { calls.push("create"); return Response.json({ session: { id: "cse_abc" } }); }
    if (options?.method === "POST") { calls.push("send"); return Response.json({}); }
    if (target.endsWith("/cse_abc")) { calls.push("read"); return Response.json(++reads < 3 ? {} : { worker_status: "idle" }); }
    if (target.includes("/stream")) return new Response(new ReadableStream({ start(controller) { options?.signal?.addEventListener("abort", () => controller.close(), { once: true }); } }));
    return Response.json({ data: [] });
  } });
  client.control = async (_id, _requestId, request) => { calls.push(request.subtype); };
  const f = fixture(t, {}, { environmentRoot: root, environmentWaitMs: 500, environmentPollMs: 1, desktopProjects: projects, desktopRegistry: () => registry, desktopProcesses: () => "", bridgeClient: client, handoff: async () => { handoffs++; return "opened"; }, log() {} });
  fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({ lastKnownAccountUuid: "account" }));
  fs.writeFileSync(path.join(root, "remote-control-state.json"), JSON.stringify({ identities: { "org:account": { serve: "on", folders: { [f.cwd]: { environmentId: "env_abc" } } } } }));
  const id = await f.create();
  assert.deepEqual(calls.filter(call => ["create", "read", "send"].includes(call)), ["create", "read", "read", "read", "send"]);
  assert.ok(calls.includes("set_model") && calls.includes("apply_flag_settings") && calls.includes("set_permission_mode"));
  assert.equal(f.fake.options.length, 0); assert.equal(handoffs, 0);
  assert.equal(await f.create(), id);
  assert.equal(await f.sessions.send(id, "create-1", "ping"), id);
  assert.equal(calls.filter(call => call === "send").length, 1);
  const cli = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  fs.mkdirSync(path.join(projects, "project"));
  fs.writeFileSync(path.join(projects, "project", `${cli}.jsonl`), JSON.stringify({ type: "user", uuid: "first", cwd: f.cwd, message: { content: "ping" } }) + "\n" +
    JSON.stringify({ type: "assistant", uuid: "first-answer", message: { model: "claude-test", content: [{ type: "text", text: "first answer" }] } }) + "\n");
  const scope = path.join(root, "claude-code-sessions", "account", "org"); fs.mkdirSync(scope, { recursive: true });
  fs.writeFileSync(path.join(scope, "local_target.json"), JSON.stringify({ cliSessionId: cli, model: "sonnet", effort: "xhigh" }));
  registry.set(cli, { sessionId: cli, pid: 42, status: "idle", bridgeSessionId: "session_abc" });
  await waitFor(() => f.events.some(row => row.session === id && row.event.kind === "assistant" && row.event.text === "first answer"));
  assert.equal(f.sessions.list().length, 1);
  assert.equal((JSON.parse(fs.readFileSync(path.join(f.dir, "sessions.json"), "utf8")) as { sdkSessionId: string }[])[0]!.sdkSessionId, cli);
  assert.deepEqual(f.sessions.settingsJobs.pending("local_helper").map(job => [job.model, job.effort]), [["claude-test", "high"]]);
});

// The app starts these sessions in acceptEdits: a stricter mode must be confirmed before the first message.
for (const applied of [false, true]) test(`environment plan mode ${applied ? "confirmed sends" : "unconfirmed holds"} the first message`, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "environment-app-"));
  const projects = path.join(root, "projects"); fs.mkdirSync(projects);
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  let sends = 0;
  const client = new BridgeClient({ auth: () => ({ accessToken: "fake", organizationUuid: "org", expiresAt: Date.now() + 60_000 }), fetch: async (url, options) => {
    const target = String(url);
    if (options?.method === "POST" && target.endsWith("/sessions")) return Response.json({ session: { id: "cse_abc" } });
    if (options?.method === "POST") { sends++; return Response.json({}); }
    if (target.endsWith("/cse_abc")) return Response.json({ worker_status: "idle" });
    if (target.includes("/stream")) return new Response(new ReadableStream({ start(controller) { options?.signal?.addEventListener("abort", () => controller.close(), { once: true }); } }));
    return Response.json({ data: [] });
  } });
  client.control = async (_id, _requestId, request) => {
    if (request.subtype === "set_permission_mode" && !applied) throw new Error("refused");
  };
  const f = fixture(t, {}, { environmentRoot: root, environmentWaitMs: 500, environmentPollMs: 1, environmentModeMs: 50, desktopProjects: projects, desktopRegistry: () => new Map(), desktopProcesses: () => "", bridgeClient: client, handoff: async () => "opened", log() {} });
  fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({ lastKnownAccountUuid: "account" }));
  fs.writeFileSync(path.join(root, "remote-control-state.json"), JSON.stringify({ identities: { "org:account": { serve: "on", folders: { [f.cwd]: { environmentId: "env_abc" } } } } }));
  const id = await f.sessions.create({ clientMsgId: "create-1", cwd: f.cwd, model: "claude-test", effort: "high", text: "ping", permissionMode: "plan" });
  assert.equal(sends, applied ? 1 : 0);
  const queued = f.sessions.summaryOf(id)?.queue ?? [];
  if (applied) assert.equal(queued.length, 0);
  else {
    assert.match(queued[0]?.error ?? "", /권한 모드를 Claude 앱에 적용하지 못해/);
    assert.match(f.sessions.list().find(s => s.id === id)?.board?.error ?? "", /권한 모드를 Claude 앱에 적용하지 못해/, "and the first screen says why, though the app has no transcript of it");
  }
});

test("a withheld first message is held to its mode on every retry, and a refused Send Now leaves the rest of the queue held", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "environment-app-"));
  const projects = path.join(root, "projects"); fs.mkdirSync(projects);
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  let sends = 0, applied = false;
  const modes: string[] = [];
  const client = new BridgeClient({ auth: () => ({ accessToken: "fake", organizationUuid: "org", expiresAt: Date.now() + 60_000 }), fetch: async (url, options) => {
    const target = String(url);
    if (options?.method === "POST" && target.endsWith("/sessions")) return Response.json({ session: { id: "cse_abc" } });
    if (options?.method === "POST") { sends++; return Response.json({}); }
    if (target.endsWith("/cse_abc")) return Response.json({ worker_status: "idle" });
    if (target.includes("/stream")) return new Response(new ReadableStream({ start(controller) { options?.signal?.addEventListener("abort", () => controller.close(), { once: true }); } }));
    return Response.json({ data: [] });
  } });
  client.control = async (_id, _requestId, request) => {
    if (request.subtype !== "set_permission_mode") return;
    modes.push(`${request.mode}:${applied}`);
    if (!applied) throw new Error("refused");
  };
  const f = fixture(t, {}, { environmentRoot: root, environmentWaitMs: 500, environmentPollMs: 1, environmentModeMs: 50, desktopProjects: projects, desktopRegistry: () => new Map(), desktopProcesses: () => "", bridgeClient: client, handoff: async () => "opened", log() {} });
  fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({ lastKnownAccountUuid: "account" }));
  fs.writeFileSync(path.join(root, "remote-control-state.json"), JSON.stringify({ identities: { "org:account": { serve: "on", folders: { [f.cwd]: { environmentId: "env_abc" } } } } }));
  const id = await f.sessions.create({ clientMsgId: "create-1", cwd: f.cwd, model: "claude-test", effort: "high", text: "ping", permissionMode: "plan" });
  assert.equal(sends, 0);
  await f.sessions.enqueue(id, "second", "later");
  assert.equal(f.sessions.summaryOf(id)?.queueHeld, true, "the failure holds the queue");
  // Send Now while the app still refuses the mode: nothing is sent, the first message stays withheld, the hold stays.
  await assert.rejects(f.sessions.sendQueued(id, "create-1"));
  assert.equal(sends, 0, "a retry cannot send the first prompt without its mode");
  assert.ok(modes.at(-1)?.startsWith("plan:"), "the retry asked for Plan again");
  const held = f.sessions.summaryOf(id);
  assert.equal(held?.queueHeld, true, "a refused Send Now leaves the queue held");
  assert.deepEqual(held?.queue?.map(item => item.id), ["create-1", "second"]);
  assert.match(held?.queue?.[0]?.error ?? "", /권한 모드를 Claude 앱에 적용하지 못해/);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(sends, 0, "the second message did not go on its own");
  // Once the app confirms the mode, Send Now sends the first message.
  applied = true;
  await f.sessions.sendQueued(id, "create-1");
  assert.ok(sends >= 1);
  assert.ok(!(f.sessions.summaryOf(id)?.queue ?? []).some(item => item.id === "create-1"));
});

// A first message of photos follows a create with no text: when the mode did not take, it is held exactly as the
// create's own text is above (same reason, queue held), never posted to the app's worker in the mode it started in.
for (const applied of [false, true]) test(`environment plan mode ${applied ? "confirmed sends" : "unconfirmed holds"} a photo-first message`, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "environment-app-"));
  const projects = path.join(root, "projects"); fs.mkdirSync(projects);
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  let sends = 0;
  const client = new BridgeClient({ auth: () => ({ accessToken: "fake", organizationUuid: "org", expiresAt: Date.now() + 60_000 }), fetch: async (url, options) => {
    const target = String(url);
    if (options?.method === "POST" && target.endsWith("/sessions")) return Response.json({ session: { id: "cse_abc" } });
    if (options?.method === "POST") { sends++; return Response.json({}); }
    if (target.endsWith("/cse_abc")) return Response.json({ worker_status: "idle" });
    if (target.includes("/stream")) return new Response(new ReadableStream({ start(controller) { options?.signal?.addEventListener("abort", () => controller.close(), { once: true }); } }));
    return Response.json({ data: [] });
  } });
  client.control = async (_id, _requestId, request) => {
    if (request.subtype !== "set_permission_mode") return;
    // The app takes a moment to answer, so a resend can arrive while the start still waits on it.
    await new Promise(resolve => setTimeout(resolve, 30));
    if (!applied) throw new Error("refused");
  };
  let now = Date.now();
  const f = fixture(t, {}, { now: () => now, environmentRoot: root, environmentWaitMs: 500, environmentPollMs: 1, environmentModeMs: 200, desktopProjects: projects, desktopRegistry: () => new Map(), desktopProcesses: () => "", bridgeClient: client, handoff: async () => "opened", log() {} });
  fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({ lastKnownAccountUuid: "account" }));
  fs.writeFileSync(path.join(root, "remote-control-state.json"), JSON.stringify({ identities: { "org:account": { serve: "on", folders: { [f.cwd]: { environmentId: "env_abc" } } } } }));
  const req = { clientMsgId: "create-photo", cwd: f.cwd, model: "claude-test", effort: "high" as const, text: "", hint: "shot.png", permissionMode: "plan" as const };
  const first = f.sessions.create(req);
  // A phone that reconnects mid-start resends the create: it is answered when the start has finished,
  // so the photo cannot arrive before a refused mode is known.
  let early = false;
  const resent = f.sessions.create(req).then(id => { early = true; return id; });
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(early, false, "no ack while the mode check runs");
  const id = await first;
  assert.equal(await resent, id);
  assert.equal(sends, 0, "a create with no text posts nothing");
  const blob = f.sessions.log(id).image(Buffer.from("photo").toString("base64"));
  const photo = async () => f.sessions.send(id, "first-photo", "", [{ blob, name: "shot.png", mediaType: "image/png" }]);
  if (applied) { assert.equal(await photo(), id); await waitFor(() => sends === 1); assert.equal(f.sessions.summaryOf(id)?.queue, undefined); return; }
  // Refused with the text-first wording, never queued: the socket resumes a session's queue after every send.
  await assert.rejects(photo(), /권한 모드를 Claude 앱에 적용하지 못해 첫 메시지를 전송하지 않았습니다/);
  f.sessions.resumeQueue(id);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(sends, 0, "the photo is not posted under the mode the app started in");
  assert.equal(f.sessions.summaryOf(id)?.queue, undefined);
  // The refusal was lost with the connection: the phone replays the same message on reconnect.
  now += 25_000;
  await assert.rejects(photo(), /권한 모드를 Claude 앱에 적용하지 못해/, "a replay of the refused message is refused again");
  assert.equal(sends, 0);
  // The person's own retry, after the refusal showed, goes.
  now += 60_000;
  assert.equal(await photo(), id);
  await waitFor(() => sends === 1);
});

for (const outcome of ["missing", "mismatch", "ambiguous", "account-mismatch", "4xx", "5xx", "network", "timeout", "send-unknown"] as const) test(`environment ${outcome} follows the safe creation path`, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "environment-app-"));
  const projects = path.join(root, "projects"); fs.mkdirSync(projects);
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  let posts = 0, sends = 0, handoffs = 0;
  const client = new BridgeClient({ auth: () => ({ accessToken: "fake", organizationUuid: "org", ...(outcome === "account-mismatch" ? { accountUuid: "other" } : {}), expiresAt: Date.now() + 60_000 }), fetch: async (url, options) => {
    const target = String(url);
    if (options?.method === "POST" && target.endsWith("/sessions")) {
      posts++;
      if (outcome === "network") throw new Error("network");
      if (outcome === "4xx" || outcome === "5xx") return new Response(null, { status: outcome === "4xx" ? 400 : 503 });
      return Response.json({ id: "cse_abc" });
    }
    if (options?.method === "POST") { sends++; if (outcome === "send-unknown") throw new Error("network"); return Response.json({}); }
    if (target.endsWith("/cse_abc")) return Response.json(outcome === "timeout" ? {} : { worker_status: "idle" });
    if (target.includes("/stream")) return new Response(new ReadableStream({ start(controller) { options?.signal?.addEventListener("abort", () => controller.close(), { once: true }); } }));
    return Response.json({ data: [] });
  } });
  client.control = async () => {};
  const f = fixture(t, {}, { environmentRoot: root, environmentWaitMs: 5, environmentPollMs: 1, desktopProjects: projects, desktopRegistry: () => new Map(), desktopProcesses: () => "", bridgeClient: client, handoff: async () => { handoffs++; return "opened"; }, log() {} });
  fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({ lastKnownAccountUuid: "account" }));
  if (outcome !== "missing") fs.writeFileSync(path.join(root, "remote-control-state.json"), JSON.stringify({ identities: { "org:account": { serve: "on", folders: { [outcome === "mismatch" ? `${f.cwd}-other` : f.cwd]: { environmentId: "env_abc" } } }, ...(outcome === "ambiguous" ? { "org:other": { serve: "on", folders: {} } } : {}) } }));
  const id = await f.create();
  if (["missing", "mismatch", "ambiguous", "account-mismatch", "4xx"].includes(outcome)) {
    await waitFor(() => f.fake.options.length === 1);
    assert.equal(posts, outcome === "4xx" ? 1 : 0);
    assert.equal(f.sessions.summaryOf(id)?.queue, undefined);
  } else {
    assert.equal(posts, 1); assert.equal(f.fake.options.length, 0); assert.equal(handoffs, 0);
    assert.equal(f.sessions.summaryOf(id)?.state, "error");
    assert.equal(f.sessions.summaryOf(id)?.queue?.[0]?.text, "ping");
    assert.equal(f.sessions.summaryOf(id)?.queueHeld, true);
    assert.ok(f.sessions.log(id).tail().events.some(event => event.kind === "result" && !event.ok));
    assert.equal(await f.create(), id);
    assert.equal(posts, 1);
    if (outcome === "send-unknown") {
      assert.equal(sends, 1);
      await assert.rejects(f.sessions.sendQueued(id, "create-1"), /전송 결과를 확인할 수 없음/);
      assert.equal(sends, 1);
    }
  }
});

async function modFixture(t: TestContext, modOfferMs = 100, modResultMs = 100, waitForExit = false, appRoot?: string, now?: () => number) {
  const projects = fs.mkdtempSync(path.join(os.tmpdir(), "mod-inbox-projects-"));
  t.after(() => fs.rmSync(projects, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const sdkId = "dddddddd-dddd-dddd-dddd-dddddddddddd";
  const registry = new Map<string, DesktopProcess>();
  const boundary = controlledQueries(true, waitForExit);
  const f = fixture(t, {}, { queryFn: boundary.queryFn, desktopProjects: projects, desktopRegistry: () => registry, desktopProcesses: () => "", modOfferMs, modResultMs,
    ...(appRoot ? { desktopSidebar: { root: appRoot } } : {}), ...(now ? { now } : {}),
    handoff: async () => { registry.set(sdkId, { sessionId: sdkId, pid: 42, status: "idle" }); return "opened"; }, log() {} });
  const id = await f.create();
  await waitFor(() => boundary.queries.length === 1);
  fs.mkdirSync(path.join(projects, "project"));
  fs.writeFileSync(path.join(projects, "project", `${sdkId}.jsonl`), JSON.stringify({ type: "user", uuid: "first", cwd: f.cwd, message: { content: "ping" } }) + "\n");
  boundary.queries[0]!.emit({ type: "system", subtype: "init", session_id: sdkId });
  boundary.queries[0]!.emit({ type: "result", subtype: "success" });
  if (waitForExit) { await waitFor(() => boundary.queries[0]!.closed); boundary.queries[0]!.exitReply.resolve(); }
  await waitFor(() => registry.has(sdkId) && boundary.queries[0]!.closed);
  return { ...f, id, sdkId, boundary, registry, projects };
}

const transcriptLine = (value: unknown) => JSON.stringify(value) + "\n";

function appNativeModFixture(t: TestContext, modOfferMs = 500, extra: Partial<Pick<SessionsOptions, "away" | "now" | "bridgeClient" | "modCommandResultMs" | "sendNowResultMs" | "modeReadbackMs" | "modResultMs" | "laneItemMs" | "onListed">> = {}) {
  const id = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";
  const app = claudeAppData(t, id);
  const projects = fs.mkdtempSync(path.join(os.tmpdir(), "app-native-mod-"));
  t.after(() => fs.rmSync(projects, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const registry = new Map<string, DesktopProcess>([[id, { sessionId: id, pid: 42, status: "idle" }]]);
  const boundary = controlledQueries();
  const f = fixture(t, {}, { queryFn: boundary.queryFn, desktopProjects: projects, desktopRegistry: () => registry,
    desktopProcesses: () => "", desktopSidebar: { root: app.root }, modOfferMs, modResultMs: 500, log() {}, ...extra });
  fs.mkdirSync(path.join(projects, "project"));
  const file = path.join(projects, "project", `${id}.jsonl`);
  fs.writeFileSync(file, transcriptLine({ type: "user", uuid: "first", cwd: f.cwd, message: { content: "From the app" } }));
  assert.equal(f.sessions.summaryOf(id)?.origin, "desktop");
  return { ...f, id, registry, boundary, file, app };
}

test("a desktop session's summary carries the Claude app's own session id", async t => {
  const f = appNativeModFixture(t);
  const expected = `local_${f.id}`;
  assert.equal(f.sessions.summaryOf(f.id)?.appSessionId, expected);
  assert.equal(f.sessions.list().find(s => s.id === f.id)?.appSessionId, expected);
});

test("the app directory's shadow sees each list as it goes out and cannot change it; the alias import reads the app's rows", async t => {
  const seen: (readonly import("../src/protocol.ts").SessionSummary[])[] = [];
  const f = appNativeModFixture(t, 500, { onListed: rows => { seen.push(rows); } });
  const list = f.sessions.list();
  assert.equal(seen.at(-1), list, "the very list returned, not a copy it could have changed");
  f.app.row(2_000_001, "ffffffff-ffff-4fff-8fff-ffffffffffff", [f.id]);
  assert.deepEqual(f.sessions.appAliases(), [{ app: `local_${f.id}`, cli: [f.id, "ffffffff-ffff-4fff-8fff-ffffffffffff"], host: [] }]);
  const broken = appNativeModFixture(t, 500, { onListed: () => { throw new Error("shadow failed") } });
  assert.deepEqual(broken.sessions.list().map(s => s.id), [broken.id], "a failing observer leaves the list as it was");
});

test("the alias import reads nothing from a failed sidebar read or one that holds no app row: it waits, never takes the kept snapshot", async t => {
  const f = appNativeModFixture(t);
  assert.equal(f.sessions.appAliases()?.length, 1);
  // The app's preferences are mid-write: the read fails. The snapshot read before must not stand in for it.
  fs.writeFileSync(path.join(f.app.root, "claude_desktop_config.json"), "{ half");
  assert.equal(f.sessions.appAliases(), null);
  // No app session row at all yet (the app's session files not written): nothing to import from, not an empty import.
  fs.writeFileSync(path.join(f.app.root, "claude_desktop_config.json"), JSON.stringify({ preferences: {} }));
  assert.equal(f.sessions.appAliases(), null);
});

for (const order of ["report-first", "transcript-first"] as const) test(`an app-created session delivers through the mod exactly once with ${order}`, async t => {
  const f = appNativeModFixture(t);
  f.sessions.watchAttached(new Set([f.id]));
  assert.equal(await f.sessions.send(f.id, "native-send", "Phone message"), f.id);
  assert.deepEqual(f.sessions.modInbox.pending(f.id).map(offer => [offer.itemId, offer.text]), [["native-send", "Phone message"]]);
  assert.equal(f.sessions.modInbox.claim("native-send"), true);
  const write = async () => {
    fs.appendFileSync(f.file, transcriptLine({ type: "user", uuid: "app-echo", cwd: f.cwd, message: { content: "Phone message" } }) +
      transcriptLine({ type: "assistant", uuid: "app-answer", message: { model: "test", content: [{ type: "text", text: "App response" }] } }));
    await f.sessions.pollDesktop();
  };
  if (order === "transcript-first") await write();
  assert.equal(f.sessions.modInbox.result("native-send", "submitted"), true);
  assert.equal(MessageReceipts.open(path.join(f.dir, "receipts.json")).status(`send:${f.id}:native-send`), "completed");
  if (order === "report-first") await write();
  assert.equal(f.sessions.summaryOf(f.id)?.queue, undefined);
  const events = f.sessions.log(f.id).readAfter(0).events;
  const view = reduce(events);
  assert.equal(view.items.filter(item => item.type === "user" && item.text === "Phone message").length, 1);
  assert.ok(view.items.some(item => item.type === "assistant" && item.text === "App response"));
  assert.ok(f.events.some(row => row.session === f.id), "transcript growth notifies the phone to refresh its snapshot");
  // The phone clears its own "sending" copy only on a user event carrying its id.
  const phoneIds = () => f.sessions.log(f.id).readAfter(0).events.flatMap(e => e.kind === "user" && e.text === "Phone message" ? [e.clientMsgId] : []);
  assert.deepEqual(phoneIds(), ["native-send"]);
  const epoch = f.sessions.log(f.id).epoch;
  assert.equal(await f.sessions.send(f.id, "native-send", "Phone message"), f.id);
  assert.deepEqual(f.sessions.modInbox.pending(f.id), []);
  fs.appendFileSync(f.file, transcriptLine({ type: "assistant", uuid: "more", message: { model: "test", content: [{ type: "text", text: "More response" }] } }));
  await f.sessions.pollDesktop();
  assert.equal(f.sessions.log(f.id).epoch, epoch, "transcript growth extends the snapshot in place");
  assert.deepEqual(phoneIds(), ["native-send"], "growth keeps the phone's id on the same line");
  assert.equal(f.sessions.summaryOf(f.id)?.origin, "desktop", "delivery never creates a host-owned record");
  assert.equal(fs.existsSync(path.join(f.dir, "sessions.json")), false);
  assert.equal(f.boundary.queries.length, 0);
});

function appNativeModFixtureClocked(t: TestContext, modOfferMs = 500) {
  let now = 5_000_000;
  const f = appNativeModFixture(t, modOfferMs, { now: () => now });
  return { ...f, clock: { now: () => now, advance: (ms: number) => { now += ms; } } };
}

test("an app-created session queues while busy and offers once the registry becomes idle", async t => {
  const f = appNativeModFixture(t);
  f.registry.get(f.id)!.status = "busy";
  await f.sessions.send(f.id, "busy-native", "Wait for idle");
  assert.equal(f.sessions.summaryOf(f.id)?.queue?.[0]?.wait, "desktop_busy");
  assert.equal(f.sessions.summaryOf(f.id)?.queue?.[0]?.error, undefined);
  assert.deepEqual(f.sessions.modInbox.pending(f.id), []);
  f.sessions.pollQueued();
  assert.equal(f.boundary.queries.length, 0);
  f.registry.get(f.id)!.status = "idle";
  f.sessions.pollQueued();
  await waitFor(() => f.sessions.modInbox.pending(f.id).length === 1);
  assert.equal(f.sessions.modInbox.claim("busy-native"), true);
  assert.equal(f.sessions.modInbox.result("busy-native", "submitted"), true);
  assert.equal(f.boundary.queries.length, 0);
});

test("a message the mod is running stays listed as sending, so a second one behind it is listed after it", async t => {
  const f = appNativeModFixture(t);
  assert.equal(await f.sessions.send(f.id, "first-native", "First"), f.id);
  assert.deepEqual(f.sessions.summaryOf(f.id)?.queue?.map(item => [item.id, item.sending]), [["first-native", true]], "offered to the mod: on its way, not waiting");
  assert.equal(f.sessions.modInbox.claim("first-native"), true);
  f.sessions.enqueue(f.id, "second-native", "Second");
  assert.deepEqual(f.sessions.summaryOf(f.id)?.queue?.map(item => [item.id, item.sending]), [["first-native", true], ["second-native", undefined]],
    "the claimed head keeps its place: the phone sees the second message waiting behind it");
  assert.equal(f.sessions.modInbox.result("first-native", "submitted"), true);
});

test("an unclaimed app-created offer stays queued with Remote Control guidance, including send-now", async t => {
  const f = appNativeModFixture(t, 20);
  await f.sessions.send(f.id, "unclaimed-native", "Keep this message");
  await waitFor(() => f.sessions.summaryOf(f.id)?.queue?.[0]?.wait === "desktop_waiting");
  assert.equal(f.sessions.modInbox.claim("unclaimed-native"), false);
  assert.equal(MessageReceipts.open(path.join(f.dir, "receipts.json")).status(`send:${f.id}:unclaimed-native`), null);
  await assert.rejects(f.sessions.sendQueued(f.id, "unclaimed-native"), DesktopBlockedError);
  assert.equal(f.sessions.summaryOf(f.id)?.queue?.[0]?.text, "Keep this message");
  assert.equal(f.boundary.queries.length, 0);
  assert.equal(f.sessions.removeQueued(f.id, "unclaimed-native")?.text, "Keep this message");
});

for (const kind of ["attachment", "slash", "clear", "interrupt"] as const) test(`an app-created ${kind} send remains blocked`, async t => {
  const f = appNativeModFixture(t);
  const attachments = kind === "attachment" ? [{ blob: f.sessions.log(f.id).image(Buffer.from("photo").toString("base64")), name: "photo.png", mediaType: "image/png" }] : [];
  for (const status of ["idle", "busy"] as const) {
    f.registry.get(f.id)!.status = status;
    assert.throws(() => f.sessions.send(f.id, `blocked-${kind}-${status}`, kind === "slash" ? "/help" : kind === "clear" ? "/clear" : "Phone message", attachments, kind === "interrupt" ? "interrupt" : "steer"), DesktopBlockedError);
  }
  assert.deepEqual(f.sessions.modInbox.pending(f.id), []);
  assert.equal(f.boundary.queries.length, 0);
});

test("a session a CLI outside the app holds is listed read-only and a phone message never resumes it (#171)", async t => {
  const id = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";
  const projects = fs.mkdtempSync(path.join(os.tmpdir(), "outside-cli-"));
  t.after(() => fs.rmSync(projects, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const outside = new Map<string, DesktopProcess>([[id, { sessionId: id, pid: 42, status: "idle", external: true }]]);
  const boundary = controlledQueries();
  const f = fixture(t, {}, { queryFn: boundary.queryFn, desktopProjects: projects, desktopRegistry: () => new Map(), desktopExternalRegistry: () => outside, desktopProcesses: () => "", modOfferMs: 5, log() {} });
  fs.mkdirSync(path.join(projects, "project"));
  fs.writeFileSync(path.join(projects, "project", `${id}.jsonl`), transcriptLine({ type: "user", uuid: "first", cwd: f.cwd, message: { content: "From a terminal" } }));
  const row = f.sessions.list().find(s => s.id === id);
  assert.deepEqual([row?.origin, row?.readOnly, row?.ownedExternally], ["desktop", true, true]);
  // Refused, not queued: a queued message would be stranded once the CLI exits and the row is gone.
  assert.throws(() => f.sessions.send(id, "phone-1", "Phone message"), (error: Error & { code?: string }) => error.code === "desktop_external");
  assert.equal(boundary.queries.length, 0, "no second --resume on a conversation another process holds");
  assert.throws(() => f.sessions.enqueue(id, "phone-2", "Queued from the phone"), (error: Error & { code?: string }) => error.code === "desktop_external", "the phone's queue button is refused too");
  assert.equal(f.sessions.summaryOf(id)?.queue?.length ?? 0, 0, "nothing waits on a CLI that may exit");
});

test("a closed app-created session can still continue on the host", async t => {
  const f = appNativeModFixture(t);
  f.registry.delete(f.id);
  await f.sessions.send(f.id, "closed-native", "Continue here");
  await waitFor(() => f.boundary.queries.length === 1);
  assert.equal(f.boundary.queries[0]!.options.resume, f.id);
  assert.equal(f.sessions.summaryOf(f.id)?.origin, "host");
});

test("an idle handed-off session tails app turns without a phone attached", async t => {
  const f = await modFixture(t, 500, 500);
  const file = path.join(f.projects, "project", `${f.sdkId}.jsonl`);
  fs.appendFileSync(file, transcriptLine({ type: "user", uuid: "app-user", cwd: f.cwd, message: { content: "From the app" } }) +
    transcriptLine({ type: "assistant", uuid: "app-answer", message: { model: "test", content: [{ type: "text", text: "App answer" }] } }));
  await f.sessions.pollDesktop();
  const events = f.sessions.log(f.id).readAfter(0).events;
  assert.ok(events.some(e => e.kind === "user" && e.text === "From the app"));
  assert.ok(events.some(e => e.kind === "assistant" && e.text === "App answer"));
  await f.sessions.pollDesktop();
  assert.equal(f.sessions.log(f.id).readAfter(0).events.filter(e => e.kind === "assistant" && e.text === "App answer").length, 1);
});

test("handoff stops reporting the SDK's stored permission mode, including after restart", async t => {
  const boundary = controlledQueries();
  let calls = 0;
  const f = fixture(t, {}, { queryFn: boundary.queryFn, handoff: async () => { calls++; return "opened"; }, log() {} });
  const id = await f.sessions.create({ clientMsgId: "bypass-handoff", cwd: f.cwd, model: "claude-test", effort: "high", text: "ping", permissionMode: "bypassPermissions" });
  await waitFor(() => boundary.queries.length === 1);
  const query = boundary.queries[0]!;
  query.emit({ type: "system", subtype: "init", session_id: "sdk-bypass", permissionMode: "bypassPermissions" });
  await f.sessions.setMode(id, "bypassPermissions");
  assert.equal(f.sessions.summaryOf(id)?.permissionMode, "bypassPermissions");
  query.emit({ type: "result", subtype: "success" });
  await waitFor(() => calls === 1);
  assert.equal(f.sessions.summaryOf(id)?.permissionMode, undefined, "the launcher did not confirm the app's permission mode");
  f.sessions.shutdown();
  const recovered = new Sessions({ dir: f.dir, router, permissions: f.permissions, queryFn: boundary.queryFn, onEvent() {}, onSessions() {} });
  f.instances.push(recovered);
  assert.equal(recovered.summaryOf(id)?.permissionMode, undefined);
  await recovered.send(id, "host-again", "resume on host");
  await waitFor(() => boundary.queries.length === 2);
  assert.equal(boundary.queries[1]!.options.permissionMode, "bypassPermissions", "keep the user's choice for an actual SDK resume");
  assert.equal(recovered.summaryOf(id)?.permissionMode, "bypassPermissions");
});

test("adopting an already open desktop session discards SDK-confirmed permission settings", async t => {
  const projects = fs.mkdtempSync(path.join(os.tmpdir(), "permission-adoption-"));
  t.after(() => fs.rmSync(projects, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const sdkId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const registry = new Map<string, DesktopProcess>();
  const boundary = controlledQueries();
  const f = fixture(t, {}, { queryFn: boundary.queryFn, desktopProjects: projects, desktopRegistry: () => registry, desktopProcesses: () => "", handoff: async () => "opened", log() {} });
  const id = await f.create();
  await waitFor(() => boundary.queries.length === 1);
  const query = boundary.queries[0]!;
  query.emit({ type: "system", subtype: "init", session_id: sdkId });
  await nextTick();
  await f.sessions.setMode(id, "bypassPermissions");
  registry.set(sdkId, { sessionId: sdkId, pid: 42, status: "idle" });
  query.emit({ type: "result", subtype: "success" });
  await waitFor(() => query.closed);
  assert.equal(f.sessions.summaryOf(id)?.permissionMode, undefined);
});

test("desktop bridge adoption replaces SDK permission confirmation with desktop evidence", async t => {
  const f = await modFixture(t);
  const file = path.join(f.projects, "project", `${f.sdkId}.jsonl`);
  // A historical SDK confirmation must not outrank the new desktop transcript.
  f.sessions.shutdown();
  const recordsFile = path.join(f.dir, "sessions.json");
  const records = JSON.parse(fs.readFileSync(recordsFile, "utf8")) as { confirmedSettings?: { permissionMode: string } }[];
  records[0]!.confirmedSettings = { permissionMode: "bypassPermissions" };
  fs.writeFileSync(recordsFile, JSON.stringify(records));
  fs.appendFileSync(file, transcriptLine({ type: "user", cwd: f.cwd, uuid: "desktop-prompt", permissionMode: "plan", message: { content: "From desktop" } }));
  f.registry.get(f.sdkId)!.bridgeSessionId = "bridge";
  const client = new BridgeClient({ auth: () => ({ accessToken: "fake", organizationUuid: "org", expiresAt: Date.now() + 60_000 }), fetch: async (url, options) => {
    if (String(url).includes("/stream")) return new Response(new ReadableStream({ start(controller) { options?.signal?.addEventListener("abort", () => controller.close(), { once: true }); } }));
    return Response.json({ data: [], worker_status: "idle" });
  } });
  client.control = async () => {};
  const active = new Sessions({ dir: f.dir, router, permissions: f.permissions, queryFn: f.boundary.queryFn, desktopProjects: f.projects, desktopRegistry: () => f.registry, desktopProcesses: () => "", bridgeClient: client, onEvent() {}, onSessions() {} });
  f.instances.push(active);
  await active.pollDesktop();
  assert.equal(active.summaryOf(f.id)?.desktopBridge, true);
  assert.equal(active.summaryOf(f.id)?.permissionMode, "plan");
  await active.setMode(f.id, "default");
  assert.equal(active.summaryOf(f.id)?.permissionMode, "default", "a desktop-confirmed control can still override historical transcript settings");
});

test("a Claude app session with no host record that the app is running cannot be stopped from here, and says so", async t => {
  const f = appNativeModFixture(t, 500);
  f.registry.get(APP_ID)!.status = "busy";
  await assert.rejects(f.sessions.interrupt(APP_ID), /Claude 앱에서 직접 중지해 주세요/);
  f.registry.get(APP_ID)!.status = "idle";
  await f.sessions.interrupt(APP_ID);
});

test("a handed-off session the app is running shows the app's state, and a stop says to use the app", async t => {
  const f = await modFixture(t, 500, 500);
  assert.equal(f.sessions.summaryOf(f.id)?.state, "idle");
  await f.sessions.interrupt(f.id);
  f.registry.set(f.sdkId, { sessionId: f.sdkId, pid: 42, status: "busy" });
  assert.equal(f.sessions.summaryOf(f.id)?.state, "running");
  await assert.rejects(f.sessions.interrupt(f.id), /Claude 앱에서 직접 중지해 주세요/);
  f.registry.set(f.sdkId, { sessionId: f.sdkId, pid: 42, status: "waiting" });
  assert.equal(f.sessions.summaryOf(f.id)?.state, "waiting");
});

for (const order of ["report-first", "transcript-first"] as const) test(`mod echo is shown once with ${order}`, async t => {
  const f = await modFixture(t, 500, 500);
  const file = path.join(f.projects, "project", `${f.sdkId}.jsonl`);
  await f.sessions.send(f.id, "mod-echo", "same prompt");
  assert.equal(f.sessions.modInbox.claim("mod-echo"), true);
  const write = () => fs.appendFileSync(file, transcriptLine({ type: "user", uuid: "different", cwd: f.cwd, message: { content: "different prompt" } }) +
    transcriptLine({ type: "user", uuid: "app-echo", cwd: f.cwd, message: { content: "same prompt" } }));
  if (order === "report-first") { f.sessions.modInbox.result("mod-echo", "submitted"); write(); await f.sessions.pollDesktop(); }
  else { write(); await f.sessions.pollDesktop(); f.sessions.modInbox.result("mod-echo", "submitted"); }
  const users = f.sessions.log(f.id).readAfter(0).events.filter(e => e.kind === "user");
  assert.equal(users.filter(e => e.text === "same prompt").length, 1);
  assert.equal(users.find(e => e.text === "same prompt")?.clientMsgId, "mod-echo");
  assert.equal(users.filter(e => e.text === "different prompt").length, 1);
  fs.appendFileSync(file, transcriptLine({ type: "user", uuid: "later", cwd: f.cwd, message: { content: "same prompt" } }));
  await f.sessions.pollDesktop();
  assert.equal(f.sessions.log(f.id).readAfter(0).events.filter(e => e.kind === "user" && e.text === "same prompt").length, 2, "a later genuine message is not an echo");
});

test("a mod echo's line is remembered in memory so a same-run re-append is not shown twice", async t => {
  const f = await modFixture(t, 500, 500);
  const file = path.join(f.projects, "project", `${f.sdkId}.jsonl`);
  await f.sessions.send(f.id, "mod-repeat", "repeat prompt");
  assert.equal(f.sessions.modInbox.claim("mod-repeat"), true);
  // The host writes the prompt as its own user event, then the app echoes it into the transcript.
  assert.equal(f.sessions.modInbox.result("mod-repeat", "submitted"), true);
  const kinds = () => f.sessions.log(f.id).readAfter(0).events.map(e => e.kind);
  const before = kinds();
  const echo = transcriptLine({ type: "user", uuid: "app-echo", cwd: f.cwd, message: { content: "repeat prompt" } });
  fs.appendFileSync(file, echo);
  await f.sessions.pollDesktop();
  const repeated = () => f.sessions.log(f.id).readAfter(0).events.filter(e => e.kind === "user" && e.text === "repeat prompt").length;
  assert.equal(repeated(), 1, "the host's own message is the only copy");
  assert.deepEqual(kinds(), before, "consuming the echo writes no event of its own");
  // A reconnect re-appends the same line under the same uuid, in this same run.
  fs.appendFileSync(file, transcriptLine({ type: "bridge-session" }) + echo);
  await f.sessions.pollDesktop();
  assert.equal(repeated(), 1, "the re-appended line is the same message, not a second one");
  assert.deepEqual(kinds(), before, "remembering the line writes no event of its own");
});

test("an app message with an attachment is not mistaken for a text-only mod echo", async t => {
  const f = await modFixture(t, 500, 500);
  const file = path.join(f.projects, "project", `${f.sdkId}.jsonl`);
  await f.sessions.send(f.id, "text-only", "same words");
  assert.equal(f.sessions.modInbox.claim("text-only"), true);
  assert.equal(f.sessions.modInbox.result("text-only", "submitted"), true);
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from("photo").toString("base64") } };
  fs.appendFileSync(file, transcriptLine({ type: "user", uuid: "with-image", cwd: f.cwd, message: { content: [{ type: "text", text: "same words" }, image] } }) +
    transcriptLine({ type: "user", uuid: "actual-echo", cwd: f.cwd, message: { content: "same words" } }));
  await f.sessions.pollDesktop();
  const users = f.sessions.log(f.id).readAfter(0).events.filter(e => e.kind === "user" && e.text === "same words");
  assert.equal(users.length, 2);
  assert.ok(users.some(e => e.kind === "user" && e.images?.length === 1 && e.clientMsgId === "with-image"));
  assert.ok(users.some(e => e.kind === "user" && e.clientMsgId === "text-only"));
});

test("an old handed-off record starts tailing at the current end", async t => {
  const f = await modFixture(t);
  f.sessions.shutdown();
  const recordsFile = path.join(f.dir, "sessions.json");
  const records = JSON.parse(fs.readFileSync(recordsFile, "utf8")) as { transcriptOffset?: number }[];
  delete records[0]!.transcriptOffset;
  fs.writeFileSync(recordsFile, JSON.stringify(records));
  const file = path.join(f.projects, "project", `${f.sdkId}.jsonl`);
  fs.appendFileSync(file, transcriptLine({ type: "assistant", uuid: "old", message: { model: "test", content: [{ type: "text", text: "old answer" }] } }));
  const active = new Sessions({ dir: f.dir, router, permissions: f.permissions, queryFn: f.boundary.queryFn, desktopProjects: f.projects, desktopRegistry: () => f.registry, desktopProcesses: () => "", onEvent() {}, onSessions() {} });
  f.instances.push(active);
  await active.pollDesktop();
  assert.equal(active.log(f.id).readAfter(0).events.some(e => e.kind === "assistant" && e.text === "old answer"), false);
  fs.appendFileSync(file, transcriptLine({ type: "assistant", uuid: "new", message: { model: "test", content: [{ type: "text", text: "new answer" }] } }));
  await active.pollDesktop();
  assert.equal(active.log(f.id).readAfter(0).events.filter(e => e.kind === "assistant" && e.text === "new answer").length, 1);
});

test("host turns are not tailed while running or replayed after the writer exits", async t => {
  const f = await modFixture(t, 10, 500);
  const file = path.join(f.projects, "project", `${f.sdkId}.jsonl`);
  await f.sessions.send(f.id, "host-turn", "/help");
  await waitFor(() => f.boundary.queries.length === 2);
  const query = f.boundary.queries[1]!;
  fs.appendFileSync(file, transcriptLine({ type: "user", uuid: "host-echo", cwd: f.cwd, message: { content: "/help" } }) +
    transcriptLine({ type: "assistant", uuid: "host-answer", message: { model: "test", content: [{ type: "text", text: "host answer" }] } }));
  await f.sessions.pollDesktop();
  assert.equal(f.sessions.log(f.id).readAfter(0).events.some(e => e.kind === "assistant" && e.text === "host answer"), false);
  query.emit({ type: "assistant", message: { id: "sdk-answer", model: "test", content: [{ type: "text", text: "host answer" }] } });
  query.emit({ type: "result", subtype: "success" });
  await waitFor(() => query.closed);
  await f.sessions.pollDesktop();
  const events = f.sessions.log(f.id).readAfter(0).events;
  assert.equal(events.filter(e => e.kind === "assistant" && e.text === "host answer").length, 1);
  assert.equal(events.filter(e => e.kind === "user" && e.text === "/help").length, 1);
  fs.appendFileSync(file, transcriptLine({ type: "assistant", uuid: "next", message: { model: "test", content: [{ type: "text", text: "next app answer" }] } }));
  await f.sessions.pollDesktop();
  assert.ok(f.sessions.log(f.id).readAfter(0).events.some(e => e.kind === "assistant" && e.text === "next app answer"));
});

test("tailing waits for the SDK process exit and includes its final transcript write in the boundary", async t => {
  const f = await modFixture(t, 500, 500, true);
  const file = path.join(f.projects, "project", `${f.sdkId}.jsonl`);
  await f.sessions.send(f.id, "closing-turn", "/help");
  await waitFor(() => f.boundary.queries.length === 2);
  const query = f.boundary.queries[1]!;
  query.emit({ type: "result", subtype: "success" });
  await waitFor(() => query.closed);
  fs.appendFileSync(file, transcriptLine({ type: "assistant", uuid: "late-host", message: { model: "test", content: [{ type: "text", text: "late host write" }] } }));
  await f.sessions.pollDesktop();
  assert.equal(f.sessions.log(f.id).readAfter(0).events.some(e => e.kind === "assistant" && e.text === "late host write"), false);
  query.exitReply.resolve();
  await nextTick();
  fs.appendFileSync(file, transcriptLine({ type: "assistant", uuid: "app-after-exit", message: { model: "test", content: [{ type: "text", text: "after exit" }] } }));
  await f.sessions.pollDesktop();
  const events = f.sessions.log(f.id).readAfter(0).events;
  assert.equal(events.some(e => e.kind === "assistant" && e.text === "late host write"), false);
  assert.equal(events.filter(e => e.kind === "assistant" && e.text === "after exit").length, 1);
});

test("mod claim persists before success, refuses queue actions, and submitted is idempotent", async t => {
  const f = await modFixture(t, 500, 500);
  await f.sessions.send(f.id, "mod-one", "private message");
  assert.equal(f.sessions.modInbox.pending("other").length, 0);
  assert.deepEqual(f.sessions.modInbox.pending(f.sdkId).map(offer => [offer.itemId, offer.text]), [["mod-one", "private message"]]);
  assert.equal(f.sessions.modInbox.claim("mod-one"), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, "queue.json"), "utf8"))[f.id].items[0].claimedBy, "mod");
  assert.equal(f.sessions.modInbox.claim("mod-one"), false);
  assert.throws(() => f.sessions.removeQueued(f.id, "mod-one"), /처리하고 있습니다/);
  await assert.rejects(f.sessions.sendQueued(f.id, "mod-one"), /처리하고 있습니다/);
  f.sessions.resumeQueue(f.id); f.sessions.pollQueued();
  assert.equal(f.boundary.queries.length, 1);
  assert.equal(f.sessions.modInbox.result("mod-one", "submitted"), true);
  assert.equal(f.sessions.modInbox.result("mod-one", "submitted"), false);
  assert.equal(f.sessions.summaryOf(f.id)?.queue, undefined);
  assert.equal(await f.sessions.send(f.id, "mod-one", "private message"), f.id);
  assert.equal(f.boundary.queries.length, 1);
  assert.equal(f.sessions.log(f.id).tail().events.filter(e => e.kind === "user" && e.clientMsgId === "mod-one").length, 1);
});

// 2026-10-27 on the person's Mac: the message after a mod-delivered turn sat in the queue with the app idle
// (an app-run turn writes no result here to settle on), and the queue showed each message on its way in.
test("after a mod-delivered turn the next message is offered at once, and offered messages are not shown as queued", async t => {
  const f = await modFixture(t, 500, 500);
  await f.sessions.send(f.id, "first", "first words");
  assert.deepEqual(f.sessions.summaryOf(f.id)?.queue?.map(item => [item.id, item.sending]), [["first", true]], "an offered message is listed as sending, not as waiting");
  assert.equal(f.sessions.modInbox.claim("first"), true);
  assert.deepEqual(f.sessions.summaryOf(f.id)?.queue?.map(item => [item.id, item.sending]), [["first", true]], "a claimed message is listed as sending, not as waiting");
  assert.equal(f.sessions.modInbox.result("first", "submitted"), true);
  assert.equal(f.sessions.summaryOf(f.id)?.queue, undefined, "once its turn has it, it leaves the list");
  await f.sessions.send(f.id, "second", "second words");
  await waitFor(() => f.sessions.modInbox.pending(f.sdkId).some(offer => offer.itemId === "second"));
  assert.equal(f.boundary.queries.length, 1, "the host did not run either message");
});

// 2026-10-27, the second time: a queue.json written by the earlier build kept an "awaiting" mark from
// an app-run turn, which settles only on a result or on a state after the answer, and the app's
// turns wrote neither here. The next phone message sat queued with the app idle.
test("an awaiting mark left by an app-run turn settles once the app is idle, and the next message is offered", async t => {
  const f = await modFixture(t, 500, 500);
  const file = path.join(f.projects, "project", `${f.sdkId}.jsonl`);
  (f.sessions as unknown as { sendQueue: { sent(id: string, seq: number, at: number): void } }).sendQueue.sent(f.id, f.sessions.log(f.id).lastSeq, Date.now());
  // The app's turn starts and ends between two polls: the host never sees it busy.
  fs.appendFileSync(file, transcriptLine({ type: "user", uuid: "app-turn", cwd: f.cwd, message: { content: "earlier" } }) +
    transcriptLine({ type: "assistant", uuid: "app-answer", message: { model: "test", content: [{ type: "text", text: "earlier answer" }] } }));
  await f.sessions.pollDesktop();
  assert.equal(f.sessions.summaryOf(f.id)?.state, "idle");
  await f.sessions.send(f.id, "next", "next words");
  await waitFor(() => f.sessions.modInbox.pending(f.sdkId).some(offer => offer.itemId === "next"));
  assert.deepEqual(f.sessions.summaryOf(f.id)?.queue?.map(item => [item.id, item.sending]), [["next", true]], "on its way into the app, not waiting");
});

test("a background shell the app's transcript never ended is not work once the app holds no process for it", async t => {
  let now = 1_000_000;
  const f = await modFixture(t, 500, 500, false, undefined, () => now);
  const file = path.join(f.projects, "project", `${f.sdkId}.jsonl`);
  fs.appendFileSync(file, transcriptLine({ type: "assistant", uuid: "app-shell", message: { model: "test", content: [{ type: "tool_use", id: "bg", name: "Bash", input: { command: "sleep 600", run_in_background: true } }] } }) +
    transcriptLine({ type: "user", uuid: "app-shell-result", toolUseResult: { backgroundTaskId: "shell-1" }, message: { content: [{ type: "tool_result", tool_use_id: "bg", content: "Command running in background with ID: shell-1" }] } }));
  await f.sessions.pollDesktop();
  assert.equal(f.sessions.summaryOf(f.id)?.tasks, 1, "the tailed transcript shows the shell started");

  // The app is open and idle: its registry, not the tail, says whether this computer works.
  now += WATCH_IDLE_MS;
  assert.equal(f.sessions.workActive(), false, "an idle app process is not work, whatever the tail left");
  f.registry.set(f.sdkId, { sessionId: f.sdkId, pid: 42, status: "shell" });
  assert.equal(f.sessions.workActive(), true, "the app's registry reports its own background shell");

  // The app quits (Cmd-Q): nothing it started can still run, and the phone stops showing it.
  f.registry.delete(f.sdkId);
  await f.sessions.pollDesktop();
  now += WATCH_IDLE_MS;
  assert.equal(f.sessions.workActive(), false);
  assert.equal(f.sessions.summaryOf(f.id)?.tasks, 0, "the stale task is no longer shown running");
});

test("the app's busy and idle show on the phone for a handed-off session the host follows", async t => {
  const f = await modFixture(t, 500, 500);
  f.registry.set(f.sdkId, { sessionId: f.sdkId, pid: 42, status: "busy" });
  await f.sessions.pollDesktop();
  assert.equal(f.sessions.summaryOf(f.id)?.state, "running");
  f.registry.set(f.sdkId, { sessionId: f.sdkId, pid: 42, status: "idle" });
  await f.sessions.pollDesktop();
  assert.equal(f.sessions.summaryOf(f.id)?.state, "idle");
});

test("pressing send on a queued message offers it to the app's mod first", async t => {
  const f = await modFixture(t, 500, 500);
  // Queued while the app was busy, then the app went idle and the person pressed send.
  f.registry.set(f.sdkId, { sessionId: f.sdkId, pid: 42, status: "busy" });
  f.sessions.enqueue(f.id, "held", "held words");
  assert.equal(f.sessions.modInbox.pending(f.sdkId).length, 0);
  f.registry.set(f.sdkId, { sessionId: f.sdkId, pid: 42, status: "idle" });
  const sending = f.sessions.sendQueued(f.id, "held");
  await waitFor(() => f.sessions.modInbox.pending(f.sdkId).some(offer => offer.itemId === "held"));
  assert.equal(f.sessions.modInbox.claim("held"), true);
  assert.equal(f.sessions.modInbox.result("held", "submitted"), true);
  assert.equal(await sending, f.id);
  assert.equal(f.boundary.queries.length, 1, "the host did not run it");
});

test("send-now of a message the Stop hold keeps back is claimed by the mod and delivered", async t => {
  const f = await modFixture(t, 500, 500);
  f.registry.set(f.sdkId, { sessionId: f.sdkId, pid: 42, status: "busy" });
  f.sessions.enqueue(f.id, "other", "another message");
  f.sessions.enqueue(f.id, "held-now", "held words");
  f.sessions.holdQueue(f.id);
  assert.equal(f.sessions.summaryOf(f.id)?.queueHeld, true);
  f.registry.set(f.sdkId, { sessionId: f.sdkId, pid: 42, status: "idle" });
  const sending = f.sessions.sendQueued(f.id, "held-now");
  await waitFor(() => f.sessions.modInbox.pending(f.sdkId).some(offer => offer.itemId === "held-now"));
  assert.equal(f.sessions.modInbox.claim("held-now"), true, "the hold does not make the mod refuse the one message the person sent now");
  assert.equal(f.sessions.modInbox.result("held-now", "submitted"), true);
  assert.equal(await sending, f.id);
  assert.equal(f.boundary.queries.length, 1, "the host did not run it");
  assert.equal(f.sessions.summaryOf(f.id)?.queueHeld, true, "the hold stays for the rest");
});

test("send-now whose offer is taken back by a Stop is refused, not reported as sent", async t => {
  const f = await modFixture(t, 500, 500);
  f.registry.set(f.sdkId, { sessionId: f.sdkId, pid: 42, status: "busy" });
  f.sessions.enqueue(f.id, "stopped-now", "words");
  f.registry.set(f.sdkId, { sessionId: f.sdkId, pid: 42, status: "idle" });
  const sending = f.sessions.sendQueued(f.id, "stopped-now");
  const refused = assert.rejects(sending, /대기열이 멈춰/);
  await waitFor(() => f.sessions.modInbox.pending(f.sdkId).length === 1);
  f.sessions.holdQueue(f.id);
  await refused;
  assert.deepEqual(f.sessions.summaryOf(f.id)?.queue?.map(item => item.id), ["stopped-now"], "the message is still queued, and the answer said so");
});

test("a Stop on a queue that was held already still takes back a send-now offer before the mod claims it", async t => {
  const f = await modFixture(t, 500, 500);
  f.registry.set(f.sdkId, { sessionId: f.sdkId, pid: 42, status: "busy" });
  f.sessions.enqueue(f.id, "held-twice", "words");
  f.sessions.holdQueue(f.id);
  f.registry.set(f.sdkId, { sessionId: f.sdkId, pid: 42, status: "idle" });
  const sending = f.sessions.sendQueued(f.id, "held-twice");
  const refused = assert.rejects(sending, /대기열이 멈춰/);
  await waitFor(() => f.sessions.modInbox.pending(f.sdkId).length === 1);
  f.sessions.holdQueue(f.id);
  assert.equal(f.sessions.modInbox.claim("held-twice"), false, "the mod cannot take what the second Stop took back");
  await refused;
  assert.deepEqual(f.sessions.summaryOf(f.id)?.queue?.map(item => item.id), ["held-twice"]);
});

test("a second send-now on the same message joins the first instead of withdrawing it", async t => {
  const f = await modFixture(t, 500, 500);
  f.registry.set(f.sdkId, { sessionId: f.sdkId, pid: 42, status: "busy" });
  f.sessions.enqueue(f.id, "twice", "words");
  f.registry.set(f.sdkId, { sessionId: f.sdkId, pid: 42, status: "idle" });
  const first = f.sessions.sendQueued(f.id, "twice");
  await waitFor(() => f.sessions.modInbox.pending(f.sdkId).length === 1);
  const second = f.sessions.sendQueued(f.id, "twice");
  assert.equal(f.sessions.modInbox.pending(f.sdkId).length, 1, "the offer was not withdrawn");
  assert.equal(f.sessions.modInbox.claim("twice"), true);
  assert.equal(f.sessions.modInbox.result("twice", "submitted"), true);
  assert.equal(await first, f.id);
  assert.equal(await second, f.id, "the second tap answers what the first did");
  assert.equal(f.boundary.queries.length, 1, "the host did not run it");
});

test("a send-now tapped again after a Stop is a new choice, not a join to the attempt that Stop refused", async t => {
  const f = await modFixture(t, 500, 500);
  f.registry.set(f.sdkId, { sessionId: f.sdkId, pid: 42, status: "busy" });
  f.sessions.enqueue(f.id, "again", "words");
  f.registry.set(f.sdkId, { sessionId: f.sdkId, pid: 42, status: "idle" });
  const first = f.sessions.sendQueued(f.id, "again");
  const refused = assert.rejects(first, /대기열이 멈춰/);
  await waitFor(() => f.sessions.modInbox.pending(f.sdkId).length === 1);
  f.sessions.holdQueue(f.id);
  const second = f.sessions.sendQueued(f.id, "again");
  await refused;
  await waitFor(() => f.sessions.modInbox.pending(f.sdkId).some(offer => offer.itemId === "again"));
  assert.equal(f.sessions.modInbox.claim("again"), true, "the tap after the Stop may be claimed");
  assert.equal(f.sessions.modInbox.result("again", "submitted"), true);
  assert.equal(await second, f.id);
  assert.equal(f.boundary.queries.length, 1, "the host did not run it");
});

for (const answer of ["claimed", "expired", "deadline"] as const) test(`send-now holds a later pick until the app offer is ${answer}, not until its two-minute result`, async t => {
  const app = claudeAppData(t, "dddddddd-dddd-dddd-dddd-dddddddddddd");
  const f = await modFixture(t, answer === "expired" ? 6000 : 120_000, 120_000, false, app.root);
  f.registry.get(f.sdkId)!.status = "busy";
  f.sessions.enqueue(f.id, "ordered-offer", "offer words");
  await nextTick();
  f.registry.get(f.sdkId)!.status = "idle";
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const sending = f.sessions.sendQueued(f.id, "ordered-offer");
  const outcome = answer === "deadline" ? assert.rejects(sending, /전송 결과를 확인할 수 없음/) : sending;
  const pick = f.sessions.setModel(f.id, "next-model", null, "after-offer");
  await nextTick();
  assert.equal(f.sessions.modInbox.pending(f.sdkId).length, 1);
  assert.equal(f.sessions.summaryOf(f.id)?.model, "claude-test");
  t.mock.timers.tick(answer === "deadline" ? 14_999 : 5999);
  await nextTick();
  assert.equal(f.sessions.summaryOf(f.id)?.model, "claude-test", "the later pick still waits");
  if (answer === "claimed") assert.equal(f.sessions.modInbox.claim("ordered-offer"), true);
  else { t.mock.timers.tick(1); await outcome; }
  // The claim frees the lane: the pick goes on while Send Now still waits for the mod's own result.
  assert.deepEqual(await pick, { status: "applied", model: "next-model", effort: null });
  if (answer === "claimed") {
    assert.equal(f.boundary.queries.length, 1, "the host never dispatched a claimed message");
    assert.equal(f.sessions.modInbox.result("ordered-offer", "submitted"), true, "the later result remains tracked independently");
    await outcome;
  }
  if (answer === "deadline") {
    t.mock.timers.tick(120_000);
    await nextTick();
    assert.equal(f.boundary.queries.length, 1, "an expired lane item cannot dispatch after its offer expires");
  }
});

test("an unclaimed offer expires before the host runs it; late claims lose", async t => {
  const f = await modFixture(t, 20);
  await f.sessions.send(f.id, "fallback", "fallback text");
  await waitFor(() => f.boundary.queries.length === 2 && f.boundary.queries[1]!.users.length === 1);
  assert.equal(f.sessions.modInbox.claim("fallback"), false);
  assert.equal(f.boundary.queries[1]!.users[0]!.message.content, "fallback text");
});

for (const outcome of ["failed", "timeout", "restart"] as const) test(`a mod claim with ${outcome} is held as uncertain and never runs on the host`, async t => {
  const f = await modFixture(t, 100, 30);
  await f.sessions.send(f.id, "uncertain", "check first");
  assert.equal(f.sessions.modInbox.claim("uncertain"), true);
  let active = f.sessions;
  if (outcome === "failed") assert.equal(active.modInbox.result("uncertain", "failed"), true);
  if (outcome === "timeout") await waitFor(() => !!active.summaryOf(f.id)?.queueHeld);
  if (outcome === "restart") {
    active.shutdown();
    active = new Sessions({ dir: f.dir, router, permissions: f.permissions, queryFn: f.boundary.queryFn, desktopProjects: f.projects, desktopRegistry: () => f.registry, desktopProcesses: () => "", modOfferMs: 10, onEvent() {}, onSessions() {} });
    f.instances.push(active); active.recover();
  }
  assert.equal(active.summaryOf(f.id)?.queueHeld, true);
  assert.match(active.summaryOf(f.id)?.queue?.[0]?.error ?? "", /전송되었는지 확인할 수 없습니다/);
  active.pollQueued(); await delay(40);
  assert.equal(f.boundary.queries.length, 1);
  // A result after the window ran out still settles the item (the mod was slow, not wrong); after another result or a restart there is none to take.
  assert.equal(active.modInbox.result("uncertain", "submitted"), outcome === "timeout");
  if (outcome === "timeout") assert.equal(active.summaryOf(f.id)?.queue, undefined);
  assert.equal(f.boundary.queries.length, 1);
});

test("withdrawing an offer for editing or send-now never runs the original offer", async t => {
  const f = await modFixture(t, 100);
  await f.sessions.send(f.id, "edit", "edit me");
  assert.equal(f.sessions.removeQueued(f.id, "edit")?.text, "edit me");
  assert.equal(f.sessions.modInbox.claim("edit"), false);
  await delay(110);
  assert.equal(f.boundary.queries.length, 1);
  await f.sessions.send(f.id, "now", "send now");
  await f.sessions.sendQueued(f.id, "now");
  await waitFor(() => f.boundary.queries.length === 2 && f.boundary.queries[1]!.users.length === 1);
  await delay(110);
  assert.equal(f.boundary.queries.length, 2);
  assert.equal(f.sessions.modInbox.claim("now"), false);
});

for (const kind of ["attachment", "slash", "steer", "interrupt"] as const) test(`${kind} bypasses the mod inbox`, async t => {
  const f = await modFixture(t, 100);
  const attachments = kind === "attachment" ? [{ blob: f.sessions.log(f.id).image(Buffer.from("photo").toString("base64")), name: "photo.png", mediaType: "image/png" }] : [];
  await f.sessions.send(f.id, `bypass-${kind}`, kind === "slash" ? "/help" : "direct", attachments, kind === "steer" || kind === "interrupt" ? kind : undefined);
  await waitFor(() => f.boundary.queries.length === 2);
  assert.deepEqual(f.sessions.modInbox.pending(f.sdkId), []);
});

test("a new session keeps one idempotent create per content", async t => {
  const f = fixture(t);
  const first = await f.create("create-content");
  assert.equal(await f.create("create-content"), first);
  await assert.rejects(f.create("create-content", "claude-other"), /같은 메시지 ID에 다른 내용이 이미 접수되었습니다/);
});

// A first message with photos: the create makes the session and waits (no empty prompt reaches Claude), the photos go up
// to the new session, and the first send carries them. An older host ignores `hint`, so the same flow works there.
test("a create without text waits for its first message; the photos sent next are that first prompt", { timeout: TEST_TIMEOUT }, async t => {
  const f = fixture(t);
  const id = await f.sessions.create({ clientMsgId: "create-photos", cwd: f.cwd, model: "claude-test", effort: "high", text: "", hint: "Fix the login screen" });
  assert.equal(f.sessions.summaryOf(id)?.state, "idle", "the session waits for its first message");
  assert.equal(f.sessions.summaryOf(id)?.title, "Fix the login screen", "the hint names it");
  assert.equal(f.fake.users.length, 0, "nothing went to Claude");
  assert.equal(f.fake.options.length, 0, "no query was even started");
  const data = Buffer.from("first photo").toString("base64");
  const blob = f.sessions.log(id).image(data);
  await f.sessions.send(id, "first-message", "what is wrong here?", [{ blob, name: "shot.png", mediaType: "image/png" }]);
  await waitFor(() => f.fake.users.length === 1);
  assert.deepEqual(f.fake.users[0]!.message.content, [{ type: "text", text: "what is wrong here?" }, { type: "image", source: { type: "base64", media_type: "image/png", data } }]);
});

test("photos alone are a first prompt: the host adds a plain line, never an empty text block", { timeout: TEST_TIMEOUT }, async t => {
  const f = fixture(t);
  const id = await f.sessions.create({ clientMsgId: "create-only-photos", cwd: f.cwd, model: "claude-test", effort: null, text: "", hint: "shot.png" });
  assert.equal(f.fake.users.length, 0);
  const data = Buffer.from("only photo").toString("base64");
  await f.sessions.send(id, "first-only-photos", "", [{ blob: f.sessions.log(id).image(data), name: "shot.png", mediaType: "image/png" }]);
  await waitFor(() => f.fake.users.length === 1);
  const content = f.fake.users[0]!.message.content as { type: string; text?: string }[];
  assert.ok(Array.isArray(content) && content.some(block => block.type === "image"));
  assert.ok(content.every(block => block.type !== "text" || block.text!.trim() !== ""), "no empty text block");
});

test("a create with text still sends it as the first prompt, and a hint beside text changes nothing", { timeout: TEST_TIMEOUT }, async t => {
  const f = fixture(t);
  const id = await f.sessions.create({ clientMsgId: "create-text", cwd: f.cwd, model: "claude-test", effort: "high", text: "ping", hint: "ignored" });
  await waitFor(() => f.fake.users.length === 1);
  assert.equal(f.sessions.summaryOf(id)?.title, "ping");
  assert.equal(f.fake.users[0]!.message.content, "ping");
});

test("the same create id with another hint is refused as other content; a create without a hint keeps its old fingerprint", { timeout: TEST_TIMEOUT }, async t => {
  const f = fixture(t);
  const first = await f.sessions.create({ clientMsgId: "create-hint", cwd: f.cwd, model: "claude-test", effort: null, text: "", hint: "a" });
  assert.equal(await f.sessions.create({ clientMsgId: "create-hint", cwd: f.cwd, model: "claude-test", effort: null, text: "", hint: "a" }), first);
  await assert.rejects(f.sessions.create({ clientMsgId: "create-hint", cwd: f.cwd, model: "claude-test", effort: null, text: "", hint: "b" }), /같은 메시지 ID에 다른 내용이 이미 접수되었습니다/);
});

// ---- the mod in a Claude app session with no Remote Control: approvals, clear in place, send-now ----

const APP_ID = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";
const askOf = (askId: string, over: Record<string, unknown> = {}) => ({ askId, session: APP_ID, tool: "Bash", input: { command: "ls" }, suggestions: [] as unknown[], title: "", ...over });
/** The newest permission card the phone was handed for this session. */
const cardOf = (f: ReturnType<typeof appNativeModFixture>) => {
  const card = f.events.map(row => row.event).filter(event => event.kind === "permission").at(-1);
  assert.ok(card?.kind === "permission");
  return card;
};
const kindsOf = (f: ReturnType<typeof appNativeModFixture>, kind: string) => f.events.map(row => row.event).filter(event => event.kind === kind);

test("away from the Mac, a mod approval is held for the phone; its allow answers the hook", async t => {
  const f = appNativeModFixture(t, 500, { away: async () => true });
  f.registry.get(APP_ID)!.status = "busy";
  assert.deepEqual(await f.sessions.modApprovalStart(askOf("hold-allow")), { state: "hold" });
  assert.equal(f.sessions.summaryOf(APP_ID)?.state, "waiting", "the phone sees the session waiting");
  const card = cardOf(f);
  assert.deepEqual(await f.sessions.modApprovalPoll("hold-allow", 20), { state: "pending" });
  assert.equal(f.sessions.decide(APP_ID, card.id, "allow"), true);
  await nextTick();
  assert.deepEqual(await f.sessions.modApprovalPoll("hold-allow", 20), { state: "answered", answer: { behavior: "allow" } });
  assert.equal(kindsOf(f, "permission_decided").length, 1);
  assert.notEqual(f.sessions.summaryOf(APP_ID)?.state, "waiting", "the approval is no longer waiting");
  assert.equal(f.boundary.queries.length, 0, "the phone's answer never starts a host writer");
});

for (const away of [true, false]) {
  test(`a start_session offer is the Claude app's card to answer: no hold, no card, no notice (${away ? "away" : "at the Mac"})`, async t => {
    const f = appNativeModFixture(t, 500, { away: async () => away });
    f.registry.get(APP_ID)!.status = "busy";
    const offer = askOf(`offer-${away}`, { tool: "mcp__ccd_session__start_session", input: { initiation: "offer", title: "맘보 바리스타 목업(PC·MO) SEO 점검" } });
    assert.deepEqual(await f.sessions.modApprovalStart(offer), { state: "local" });
    assert.equal(kindsOf(f, "permission").length, 0);
    assert.equal(kindsOf(f, "notice").length, 0, "no approve-it-in-the-app notice");
    assert.notEqual(f.sessions.summaryOf(APP_ID)?.state, "waiting");
    assert.deepEqual(await f.sessions.modApprovalPoll(offer.askId, 20), { state: "unknown" }, "no ask is held");
  });
}

test("a phone deny carries its message to the model, and a second answer is refused", async t => {
  const f = appNativeModFixture(t, 500, { away: async () => true });
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.modApprovalStart(askOf("hold-deny"));
  const card = cardOf(f);
  assert.equal(f.sessions.decide(APP_ID, card.id, "deny", "not this one"), true);
  await nextTick();
  assert.deepEqual(await f.sessions.modApprovalPoll("hold-deny", 20), { state: "answered", answer: { behavior: "deny", message: "not this one" } });
  assert.equal(f.sessions.decide(APP_ID, card.id, "allow"), false, "one winner: the card is no longer open");
});

const APP_QUESTIONS = { questions: [
  { question: "Which runner?", header: "Runner", multiSelect: false, options: [{ label: "node:test", description: "the built-in one" }, { label: "vitest", description: "the other one" }] },
  { question: "Which files?", header: "Files", multiSelect: true, options: [{ label: "src", description: "the sources" }, { label: "tests", description: "the tests" }] },
] };

// Reported 2026-12-15 (iOS and Android): a question in a Claude app session with no Remote Control showed as a running
// tool and "waiting for approval", with no card to answer on. The mod never asked the host about AskUserQuestion, and
// the host's card for a mod ask had no questions in it.
test("a question in a Claude app session is held as a question card, and its answers go back to the hook", async t => {
  const f = appNativeModFixture(t, 500, { away: async () => true });
  f.registry.get(APP_ID)!.status = "busy";
  assert.deepEqual(await f.sessions.modApprovalStart(askOf("hold-question", { tool: "AskUserQuestion", input: APP_QUESTIONS })), { state: "hold", answers: true });
  const card = cardOf(f);
  assert.equal(card.tool, "AskUserQuestion");
  assert.equal(card.requestKind, "question", "a card with options to pick, not a JSON tool approval");
  assert.deepEqual(card.questions, APP_QUESTIONS.questions);
  assert.equal(card.summary, "Which runner?");
  assert.equal(f.sessions.summaryOf(APP_ID)?.state, "waiting");
  assert.throws(() => f.sessions.decide(APP_ID, card.id, "allow"), /Answer every question/, "an allow with no answers is not an answer");
  assert.throws(() => f.sessions.decide(APP_ID, card.id, "allow", undefined, { "Which runner?": "vitest" }), /Answer every question/, "every question needs its answer");
  assert.deepEqual(await f.sessions.modApprovalPoll("hold-question", 20), { state: "pending" });
  const answers = { "Which runner?": "vitest", "Which files?": "src, tests" };
  assert.equal(f.sessions.decide(APP_ID, card.id, "allow", undefined, answers), true);
  await nextTick();
  assert.deepEqual(await f.sessions.modApprovalPoll("hold-question", 20), { state: "answered", answer: { behavior: "allow", answers } });
  assert.equal(kindsOf(f, "permission_decided").length, 1, "the card closes on a real answer record");
  assert.equal(f.boundary.queries.length, 0, "the phone's answer never starts a host writer");
});

test("a question the phone declines goes back as a denial with its words; one the phone cannot draw is still a plain tool card", async t => {
  const f = appNativeModFixture(t, 500, { away: async () => true });
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.modApprovalStart(askOf("hold-question-deny", { tool: "AskUserQuestion", input: APP_QUESTIONS }));
  assert.equal(cardOf(f).requestKind, "question");
  assert.equal(f.sessions.decide(APP_ID, cardOf(f).id, "deny", "ask me later"), true);
  await nextTick();
  assert.deepEqual(await f.sessions.modApprovalPoll("hold-question-deny", 20), { state: "answered", answer: { behavior: "deny", message: "ask me later" } });
  await f.sessions.modApprovalStart(askOf("hold-question-odd", { tool: "AskUserQuestion", input: { questions: "nope" } }));
  assert.equal(cardOf(f).requestKind, "tool", "an input the phone cannot draw stays a plain tool card");
});

test("a plan in a Claude app session is held as a plan card; the phone's approval answers the hook and the host changes no mode", async t => {
  const f = appNativeModFixture(t, 500, { away: async () => true });
  f.registry.get(APP_ID)!.status = "busy";
  assert.deepEqual(await f.sessions.modApprovalStart(askOf("hold-plan", { tool: "ExitPlanMode", input: { plan: "1. do it" } })), { state: "hold", answers: true });
  const card = cardOf(f);
  assert.equal(card.requestKind, "plan");
  assert.equal(card.input, "1. do it");
  assert.equal(await f.sessions.decide(APP_ID, card.id, "allow"), true, "the plan is approved though this host has no record of the session");
  await nextTick();
  assert.deepEqual(await f.sessions.modApprovalPoll("hold-plan", 20), { state: "answered", answer: { behavior: "allow" } });
  assert.equal(f.boundary.queries.length, 0);
  await f.sessions.modApprovalStart(askOf("hold-plan-no", { tool: "ExitPlanMode", input: { plan: "2. again" } }));
  assert.equal(await f.sessions.decide(APP_ID, cardOf(f).id, "deny", "keep planning, add tests"), true);
  await nextTick();
  assert.deepEqual(await f.sessions.modApprovalPoll("hold-plan-no", 20), { state: "answered", answer: { behavior: "deny", message: "keep planning, add tests" } });
});

test("a plan or question the phone could only show cut short stays the Mac's: no card to approve more than it showed", async t => {
  const f = appNativeModFixture(t, 500, { away: async () => true });
  f.registry.get(APP_ID)!.status = "busy";
  const cards = () => f.events.filter(row => row.event.kind === "permission").length;
  // ~25,000 characters, mostly Korean: under INLINE_CAP as a length, ~61 KB as UTF-8, so the event line would cut it.
  const longKorean = "계획의 단계입니다. ".repeat(2_300);
  assert.ok(longKorean.length < INLINE_CAP && Buffer.byteLength(longKorean) > 60 * 1024);
  assert.deepEqual(await f.sessions.modApprovalStart(askOf("plan-long-bytes", { tool: "ExitPlanMode", input: { plan: longKorean } })), { state: "local" });
  assert.deepEqual(await f.sessions.modApprovalStart(askOf("plan-long-chars", { tool: "ExitPlanMode", input: { plan: "x".repeat(INLINE_CAP + 1) } })), { state: "local" });
  const wordy = { questions: [{ question: "어느 쪽으로 할까요?", header: "선택", multiSelect: false, options: [
    { label: "가", description: "설명입니다. ".repeat(4_000) }, { label: "나", description: "짧은 설명" }] }] };
  assert.deepEqual(await f.sessions.modApprovalStart(askOf("question-long", { tool: "AskUserQuestion", input: wordy })), { state: "local" });
  assert.equal(cards(), 0);
  assert.equal(f.events.filter(row => row.event.kind === "notice").length, 0, "no ask is opened, so the session's waiting alerts the phone as before");
  assert.deepEqual(await f.sessions.modApprovalStart(askOf("plan-fits", { tool: "ExitPlanMode", input: { plan: "계획의 단계입니다. ".repeat(1_500) } })), { state: "hold", answers: true });
  assert.equal(cards(), 1);
});

test("the phone's always-allow carries the session rule the app suggested, and a mode suggestion becomes a mode update", async t => {
  const f = appNativeModFixture(t, 500, { away: async () => true });
  f.registry.get(APP_ID)!.status = "busy";
  const suggestions = [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "ls" }], behavior: "allow", destination: "session" }];
  await f.sessions.modApprovalStart(askOf("hold-always", { suggestions }));
  assert.equal(f.events.some(row => row.event.kind === "permission" && row.event.canAlways === true), true, "the card offers always-allow");
  f.sessions.decide(APP_ID, cardOf(f).id, "allow_always");
  await nextTick();
  assert.deepEqual(await f.sessions.modApprovalPoll("hold-always", 20), { state: "answered", answer: { behavior: "allow", updates: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "ls" }], behavior: "allow", destination: "session" }] } });

  await f.sessions.modApprovalStart(askOf("hold-mode", { tool: "Edit", input: { file_path: "a.txt" }, suggestions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }] }));
  f.sessions.decide(APP_ID, cardOf(f).id, "allow_always");
  await nextTick();
  assert.deepEqual(await f.sessions.modApprovalPoll("hold-mode", 20), { state: "answered", answer: { behavior: "allow", updates: [{ type: "setMode", mode: "acceptEdits", destination: "session" }] } });

  await f.sessions.modApprovalStart(askOf("hold-bypass", { tool: "Write", input: { file_path: "b.txt" }, suggestions: [{ type: "setMode", mode: "bypassPermissions", destination: "session" }] }));
  assert.equal(f.events.filter(row => row.event.kind === "permission" && row.event.canAlways === true).length, 2, "bypass is never offered as always");
});

test("at the Mac, a mod approval stays the Mac's dialog: no card, the session waits, and done clears it", async t => {
  const f = appNativeModFixture(t, 500, { away: async () => false });
  f.registry.get(APP_ID)!.status = "busy";
  assert.deepEqual(await f.sessions.modApprovalStart(askOf("local-1")), { state: "local" });
  assert.equal(kindsOf(f, "permission").length, 0, "the phone holds no card for a Mac approval");
  assert.equal(f.events.some(row => row.event.kind === "notice" && row.event.code === "desktop_approval"), true, "the phone is told it waits at the Mac");
  assert.equal(f.sessions.summaryOf(APP_ID)?.state, "waiting");
  assert.deepEqual(await f.sessions.modApprovalPoll("local-1", 20), { state: "local" });
  f.sessions.modApprovalDone("local-1");
  assert.notEqual(f.sessions.summaryOf(APP_ID)?.state, "waiting");
  assert.deepEqual(await f.sessions.modApprovalPoll("local-1", 20), { state: "unknown" }, "a done ask is forgotten");
});

test("a session the host does not hold for the phone (unknown, or with Remote Control) is always the Mac's dialog", async t => {
  const f = appNativeModFixture(t, 500, { away: async () => true });
  assert.deepEqual(await f.sessions.modApprovalStart(askOf("unknown-session", { session: "ffffffff-ffff-ffff-ffff-ffffffffffff" })), { state: "local" });
  assert.equal(kindsOf(f, "permission").length, 0);
});

test("when the person returns to the Mac mid-hold, the Mac answers: the phone's card closes and its late answer is refused", async t => {
  let away = true;
  const f = appNativeModFixture(t, 500, { away: async () => away });
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.modApprovalStart(askOf("back-1"));
  const card = cardOf(f);
  away = false;
  assert.deepEqual(await f.sessions.modApprovalPoll("back-1", 50), { state: "local" });
  assert.equal(kindsOf(f, "permission_decided").some(event => event.kind === "permission_decided" && event.decision === "expired"), true, "the card closes");
  assert.throws(() => f.sessions.decide(APP_ID, card.id, "allow"), (error: unknown) => (error as { code?: unknown }).code === "desktop_approval_local", "the Mac answered first");
});

test("a hook that stops polling loses its hold, and the phone's card closes with it", async t => {
  let now = 1_000_000;
  const f = appNativeModFixture(t, 500, { away: async () => true, now: () => now });
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.modApprovalStart(askOf("silent-1"));
  const card = cardOf(f);
  now += 46_000;
  assert.deepEqual(await f.sessions.modApprovalPoll("silent-1", 20), { state: "expired" });
  assert.equal(f.sessions.decide(APP_ID, card.id, "allow"), false, "nothing is left to answer");
  assert.equal(kindsOf(f, "permission_decided").length >= 1, true);
});

test("a held approval also ends when its Claude app turn ends (idle for the grace period)", async t => {
  let now = 1_000_000;
  const f = appNativeModFixture(t, 500, { away: async () => true, now: () => now });
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.modApprovalStart(askOf("ended-1"));
  f.registry.get(APP_ID)!.status = "idle";
  await f.sessions.pollDesktop();
  now += 16_000;
  assert.deepEqual(await f.sessions.modApprovalPoll("ended-1", 20), { state: "expired" });
});

test("a /clear from the phone runs in place when the mod answers: the session moves to the new id and nothing new starts", async t => {
  const f = appNativeModFixtureClocked(t, 500);
  const projects = path.dirname(path.dirname(f.file));
  f.sessions.modInbox.listen(APP_ID, f.clock.now());
  assert.equal(await f.sessions.send(APP_ID, "clear-1", "/clear"), APP_ID);
  assert.equal(f.sessions.takeQueued(APP_ID, "clear-1"), false, "an idle session takes it at once: the ack does not say queued");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "clear-1"));
  assert.equal(f.sessions.modInbox.pending(APP_ID).find(offer => offer.itemId === "clear-1")?.kind, "clear");
  assert.equal(f.sessions.reportMoved("clear-1", APP_ID, "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"), false, "a move is only taken from the offer the mod claimed");
  assert.equal(f.sessions.modInbox.claim("clear-1"), true);
  const next = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
  fs.writeFileSync(path.join(projects, "project", `${next}.jsonl`), transcriptLine({ type: "user", uuid: "after-clear", cwd: f.cwd, message: { content: "fresh" } }));
  assert.equal(f.sessions.reportMoved("clear-1", APP_ID, "not-a-session"), false);
  assert.equal(f.sessions.reportMoved("clear-1", APP_ID, next), true);
  // The app re-keys its own row to the new CLI id; the host lists transcripts the app's sidebar names.
  f.app.row(2_000_000, next);
  f.clock.advance(31_000);
  await f.sessions.pollDesktop();
  assert.equal(f.sessions.list().some(s => s.id === APP_ID), false, "the old transcript leaves the list");
  assert.equal(f.sessions.list().some(s => s.id === next), true, "the new id is the session the phone sees");
  assert.equal(f.sessions.modInbox.result("clear-1", "submitted"), true);
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue, undefined, "the queued /clear is done");
  assert.equal(f.boundary.queries.length, 0, "no new host session was started");
});

test("a /clear in place lists the new session when the move is reported, not at the next 30 s scan", async t => {
  const f = appNativeModFixtureClocked(t, 500);
  const projects = path.dirname(path.dirname(f.file));
  f.sessions.modInbox.listen(APP_ID, f.clock.now());
  assert.equal(await f.sessions.send(APP_ID, "clear-now", "/clear"), APP_ID);
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "clear-now"));
  assert.equal(f.sessions.modInbox.claim("clear-now"), true);
  const next = "cccccccc-cccc-cccc-cccc-cccccccccccc";
  fs.writeFileSync(path.join(projects, "project", `${next}.jsonl`), transcriptLine({ type: "user", uuid: "after-clear-now", cwd: f.cwd, message: { content: "fresh" } }));
  f.app.row(2_000_000, next);
  assert.equal(f.sessions.reportMoved("clear-now", APP_ID, next), true);
  assert.equal(f.sessions.list().some(s => s.id === next), true, "the new id is listed with the move, no clock advance needed");
  assert.deepEqual(f.sessions.list().find(s => s.id === next)?.supersedes, [APP_ID], "the new session names the id it took over");
  assert.equal(f.sessions.list().some(s => s.id === APP_ID), false, "the old transcript leaves the list at once");
});

// A /clear typed in the Code tab reports nothing to the host (no mod offer): the app only re-keys its own
// row, naming the id it left in `priorCliSessionIds`. The phone with the old id open follows `supersedes`.
test("a /clear typed in the Code tab lists the new session naming the old id it took over, from the app's own record", async t => {
  const f = appNativeModFixtureClocked(t, 500);
  const projects = path.dirname(path.dirname(f.file));
  const next = "abababab-abab-abab-abab-abababababab";
  assert.equal(f.sessions.list().find(s => s.id === APP_ID)?.supersedes, undefined, "nothing moved yet");
  fs.writeFileSync(path.join(projects, "project", `${next}.jsonl`), transcriptLine({ type: "user", uuid: "typed-clear", cwd: f.cwd, message: { content: "fresh" } }));
  f.app.row(2_000_000, next, [APP_ID]);
  f.registry.set(next, { sessionId: next, pid: 44, status: "idle" });
  f.clock.advance(31_000);
  await f.sessions.pollDesktop();
  assert.equal(f.sessions.list().some(s => s.id === APP_ID), false, "the old transcript leaves the list");
  assert.deepEqual(f.sessions.list().find(s => s.id === next)?.supersedes, [APP_ID], "the new session names the id it took over");
});

test("a /clear typed in the Code tab takes a message the phone queued for the old id along to the new one, which sends it", async t => {
  const f = appNativeModFixtureClocked(t, 500);
  const projects = path.dirname(path.dirname(f.file));
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.send(APP_ID, "queued-before-clear", "After the clear");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.wait, "desktop_busy");
  // The person types /clear in the Code tab: the app writes a new transcript and re-keys its row, naming the old id.
  const next = "acacacac-acac-acac-acac-acacacacacac";
  fs.writeFileSync(path.join(projects, "project", `${next}.jsonl`), transcriptLine({ type: "user", uuid: "typed-clear-queued", cwd: f.cwd, message: { content: "fresh" } }));
  f.app.row(2_000_000, next, [APP_ID]);
  f.registry.delete(APP_ID);
  f.registry.set(next, { sessionId: next, pid: 42, status: "idle" });
  f.clock.advance(31_000);
  await f.sessions.pollDesktop();
  const listed = f.sessions.list();
  assert.equal(listed.some(s => s.id === APP_ID), false, "the old transcript leaves the list");
  assert.deepEqual(listed.find(s => s.id === next)?.supersedes, [APP_ID], "the new row is listed, naming the id it took over");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue, undefined, "nothing waits under the old id");
  await waitFor(() => f.sessions.modInbox.pending(next).some(offer => offer.itemId === "queued-before-clear"));
  assert.equal(f.sessions.modInbox.claim("queued-before-clear"), true);
  assert.equal(f.sessions.modInbox.result("queued-before-clear", "submitted"), true);
  assert.equal(f.boundary.queries.length, 0);
});

test("a claimed /clear that never reports its new session is a failure, not a clear", async t => {
  const f = appNativeModFixture(t, 500);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  await f.sessions.send(APP_ID, "clear-silent", "/clear");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "clear-silent"));
  assert.equal(f.sessions.modInbox.claim("clear-silent"), true);
  assert.equal(f.sessions.modInbox.result("clear-silent", "submitted"), true);
  assert.ok(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.error, "without a reported move the item stays failed for the person to act on");
  assert.equal(f.boundary.queries.length, 0);
});

test("a /clear with no mod answer waits as desktop_waiting and never forks a host session", async t => {
  const f = appNativeModFixture(t, 20);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  await f.sessions.send(APP_ID, "clear-unclaimed", "/clear");
  await waitFor(() => f.sessions.summaryOf(APP_ID)?.queue?.[0]?.wait === "desktop_waiting");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.error, undefined);
  assert.equal(f.sessions.list().length, 1, "no fresh host session appeared");
  assert.equal(f.boundary.queries.length, 0);
});

test("without a mod, a /clear to a Claude app session stays blocked as before", async t => {
  const f = appNativeModFixture(t);
  assert.throws(() => f.sessions.send(APP_ID, "clear-no-mod", "/clear"), DesktopBlockedError);
});

// Red team 2026-12-08, round 3: a terminal's transcript is listed like the app's, but no mod will ever run a /clear in it.
test("a queued /clear of a stopped terminal session on a host without the Claude app starts a fresh session, as before, and never waits for a mod", async t => {
  const projects = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-clear-"));
  t.after(() => fs.rmSync(projects, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const term = "f0f0f0f0-f0f0-f0f0-f0f0-f0f0f0f0f0f0";
  const boundary = controlledQueries();
  const f = fixture(t, {}, { queryFn: boundary.queryFn, desktopProjects: projects, desktopRegistry: () => new Map(), desktopProcesses: () => "", log() {} });
  fs.mkdirSync(path.join(projects, "project"));
  fs.writeFileSync(path.join(projects, "project", `${term}.jsonl`), transcriptLine({ type: "user", uuid: "first", cwd: f.cwd, message: { content: "From a terminal" } }));
  assert.equal(f.sessions.summaryOf(term)?.origin, "desktop");
  f.sessions.enqueue(term, "clear-term", "/clear");
  f.sessions.pollQueued();
  await waitFor(() => f.sessions.list().some(s => s.origin === "host"));
  await waitFor(() => f.sessions.summaryOf(term)?.queue === undefined);
  assert.equal(boundary.queries.length, 0, "the fresh session waits for its first message; nothing resumes the terminal's conversation");
});

test("a mode change for a Claude app session with Remote Control off is refused as settings_blocked, still a blocked app session", async t => {
  const f = appNativeModFixture(t);
  await assert.rejects(f.sessions.setMode(APP_ID, "default", "mode-off"), (error: unknown) =>
    error instanceof DesktopBlockedError && (error as { code?: unknown }).code === "settings_blocked" && (error as Error).message === SETTINGS_BLOCKED);
  assert.doesNotMatch(SETTINGS_BLOCKED, /전송하지/, "no word of a message that was not sent");
});

test("send-now on a busy Claude app session answers desktop_busy, and interrupts through the mod only when asked", async t => {
  const f = appNativeModFixture(t, 500);
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.send(APP_ID, "steer-1", "Do this next");
  assert.equal(f.sessions.takeQueued(APP_ID, "steer-1"), true);
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.wait, "desktop_busy");
  await assert.rejects(f.sessions.sendQueued(APP_ID, "steer-1"), (error: unknown) => (error as { code?: unknown }).code === "desktop_busy");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.wait, "desktop_busy", "still queued");
  await assert.rejects(f.sessions.sendQueued(APP_ID, "steer-1", { interrupt: true }), (error: unknown) => (error as { code?: unknown }).code === "desktop_mod_offline", "no mod to stop the turn");

  f.sessions.modInbox.listen(APP_ID, Date.now());
  const sent = f.sessions.sendQueued(APP_ID, "steer-1", { interrupt: true });
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.kind === "abort"));
  const abort = f.sessions.modInbox.pending(APP_ID).find(offer => offer.kind === "abort")!;
  assert.equal(f.sessions.modInbox.claim(abort.itemId), true);
  assert.equal(f.sessions.modInbox.result(abort.itemId, "submitted"), true);
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "steer-1" && offer.kind === undefined));
  assert.equal(f.sessions.modInbox.claim("steer-1"), true);
  assert.equal(f.sessions.modInbox.result("steer-1", "submitted"), true);
  assert.equal(await sent, APP_ID);
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue, undefined, "the message went as the next turn");
});

// Anthropic's server stopped marking our bridge posts as a person's (2026-11-18): the CLI ran none of them.
// A Remote Control app session whose mod answers therefore takes plain text through the mod.
function appRcModFixture(t: TestContext, modOfferMs = 500, now?: () => number, commandResultMs?: number, modeReadbackMs?: number, extra: Partial<Pick<SessionsOptions, "modResultMs" | "laneItemMs">> = {}) {
  const posts: string[] = [];
  const history: unknown[] = [];
  const bridgeClient = new BridgeClient({ auth: () => ({ accessToken: "fake", organizationUuid: "org", expiresAt: Date.now() + 60_000 }), fetch: async (url, options) => {
    if (String(url).includes("/stream")) return new Response(new ReadableStream({ start(controller) { options?.signal?.addEventListener("abort", () => controller.close(), { once: true }); } }));
    if (options?.method === "POST") { posts.push(String(options.body)); return Response.json({}); }
    return Response.json({ data: history, worker_status: "idle" });
  } });
  bridgeClient.control = async () => {};
  const f = appNativeModFixture(t, modOfferMs, { bridgeClient, ...(now ? { now } : {}), ...(commandResultMs !== undefined ? { modCommandResultMs: commandResultMs } : {}), ...(modeReadbackMs !== undefined ? { modeReadbackMs } : {}), ...extra });
  f.registry.get(f.id)!.bridgeSessionId = "session_rc";
  return { ...f, posts, history };
}

test("a Remote Control app session takes plain text through the mod and sends nothing over the bridge", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  assert.equal(await f.sessions.send(APP_ID, "rc-mod", "Phone message"), APP_ID);
  assert.equal(f.sessions.takeQueued(APP_ID, "rc-mod"), false, "an idle session takes it at once: the ack does not say queued");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "rc-mod" && offer.kind === undefined));
  assert.equal(f.sessions.modInbox.claim("rc-mod"), true);
  assert.equal(f.sessions.modInbox.result("rc-mod", "submitted"), true);
  assert.equal(MessageReceipts.open(path.join(f.dir, "receipts.json")).status(`send:${APP_ID}:rc-mod`), "completed");
  await nextTick();
  assert.deepEqual(f.posts, [], "a claimed message is not also posted to the bridge");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue, undefined);
  assert.equal(f.boundary.queries.length, 0);
});

test("a busy Remote Control app session holds plain text as desktop_busy, then offers it to the mod once idle", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.send(APP_ID, "rc-busy", "Wait for idle");
  await waitFor(() => f.sessions.summaryOf(APP_ID)?.queue?.[0]?.wait === "desktop_busy");
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID), []);
  await assert.rejects(f.sessions.sendQueued(APP_ID, "rc-busy"), (error: unknown) => (error as { code?: unknown }).code === "desktop_busy");
  assert.deepEqual(f.posts, [], "nothing goes over the bridge while the app works");
  f.registry.get(APP_ID)!.status = "idle";
  f.sessions.pollQueued();
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "rc-busy"));
  assert.equal(f.sessions.modInbox.claim("rc-busy"), true);
  assert.equal(f.sessions.modInbox.result("rc-busy", "submitted"), true);
  assert.deepEqual(f.posts, []);
});

test("a Remote Control app session whose mod does not claim in time fails the queued item visibly, never posting it to the bridge", async t => {
  const f = appRcModFixture(t, 20);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  await f.sessions.send(APP_ID, "rc-unclaimed", "Nobody claims this");
  await waitFor(() => f.sessions.summaryOf(APP_ID)?.queue?.[0]?.error === DESKTOP_MOD_OFFLINE_SEND);
  assert.deepEqual(f.posts, [], "the bridge would accept it and the CLI drop it");
  assert.equal(f.sessions.modInbox.claim("rc-unclaimed"), false);
  assert.deepEqual(userEvents(f), [], "no phone user event for a message that never ran");
  assert.equal(MessageReceipts.open(path.join(f.dir, "receipts.json")).status(`send:${APP_ID}:rc-unclaimed`), null);
  // Send-now of the failed item is refused the same way, with the code the phone words itself.
  await assert.rejects(f.sessions.sendQueued(APP_ID, "rc-unclaimed"), modOffline);
  assert.deepEqual(f.posts, []);
  assert.deepEqual(userEvents(f), []);
});

test("a queued photo of a Remote Control app session whose mod left before it was offered fails visibly, with nothing posted", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 500, () => now);
  f.sessions.modInbox.listen(APP_ID, now);
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.send(APP_ID, "rc-photo", "Look at this", [photo(f.sessions, APP_ID)]);
  await waitFor(() => f.sessions.summaryOf(APP_ID)?.queue?.[0]?.wait === "desktop_busy");
  // The mod's announcement lapses while the app works; the queue drains once it is idle.
  now += 60_000;
  f.registry.get(APP_ID)!.status = "idle";
  f.sessions.pollQueued();
  await waitFor(() => f.sessions.summaryOf(APP_ID)?.queue?.[0]?.error === DESKTOP_MOD_OFFLINE_SEND);
  assert.deepEqual(f.posts, []);
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID), []);
  assert.deepEqual(userEvents(f), []);
  await assert.rejects(f.sessions.sendQueued(APP_ID, "rc-photo", { interrupt: true }), modOffline);
  assert.deepEqual(f.posts, []);
});

test("a mod-run message in a Remote Control session the host holds a record for shows once when the transcript echoes it", async t => {
  const now = 5_000_000;
  const f = appRcModFixture(t, 500, () => now);
  // The phone opening the session gives the host its Remote Control record (no message is sent for it).
  f.sessions.log(APP_ID);
  assert.equal(f.sessions.summaryOf(APP_ID)?.desktopBridge, true, "opening the session made a Remote Control record");
  f.sessions.modInbox.listen(APP_ID, now);
  await f.sessions.send(APP_ID, "rc-second", "Through the mod");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "rc-second"));
  assert.equal(f.sessions.modInbox.claim("rc-second"), true);
  assert.equal(f.sessions.modInbox.result("rc-second", "submitted"), true);
  fs.appendFileSync(f.file, transcriptLine({ type: "user", uuid: "app-echo", cwd: f.cwd, message: { content: "Through the mod" } }));
  await f.sessions.pollDesktop();
  const users = reduce(f.sessions.log(APP_ID).readAfter(0).events).items.filter(item => item.type === "user" && item.text === "Through the mod");
  assert.equal(users.length, 1);
  assert.deepEqual(f.posts, [], "nothing used the bridge");
});

const modOffline = (error: unknown) => (error as { code?: unknown }).code === "desktop_mod_offline";
// The user events the phone's sends made (the transcript's own "From the app" line is not one).
const userEvents = (f: ReturnType<typeof appRcModFixture>) => f.sessions.log(APP_ID).readAfter(0).events.filter(event => event.kind === "user" && event.clientMsgId !== "first") as { kind: "user"; clientMsgId?: string }[];

test("a Remote Control app session with no mod refuses a message, busy or not, and posts nothing to the bridge", async t => {
  const f = appRcModFixture(t);
  await assert.rejects(Promise.resolve().then(() => f.sessions.send(APP_ID, "rc-nomod", "No mod here")), modOffline);
  assert.deepEqual(f.posts, [], "the bridge accepts a post the CLI then drops: none is made");
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID), []);
  f.registry.get(APP_ID)!.status = "busy";
  await assert.rejects(Promise.resolve().then(() => f.sessions.send(APP_ID, "rc-nomod-busy", "Still no mod")), modOffline);
  assert.deepEqual(f.posts, []);
  assert.deepEqual(userEvents(f), [], "the phone's timeline keeps no message that never ran");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue, undefined);
  assert.equal(MessageReceipts.open(path.join(f.dir, "receipts.json")).status(`send:${APP_ID}:rc-nomod`), null, "no receipt for a refused message");
});

test("a Remote Control app session whose mod predates slash commands refuses one, and the mod never sees it", async t => {
  const f = appRcModFixture(t);
  // An older mod reads its inbox with no capabilities: it would submit a command's arguments as a prompt.
  f.sessions.modInbox.listen(APP_ID, Date.now());
  await assert.rejects(Promise.resolve().then(() => f.sessions.send(APP_ID, "rc-slash", "/help")), modOffline);
  assert.deepEqual(f.posts, []);
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID), []);
  assert.deepEqual(userEvents(f), []);
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue, undefined);
});

test("a resend of a message already delivered to a Remote Control app session with no mod is not refused", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 500, () => now);
  f.sessions.modInbox.listen(APP_ID, now);
  await f.sessions.send(APP_ID, "rc-done", "Delivered earlier");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "rc-done"));
  assert.equal(f.sessions.modInbox.claim("rc-done"), true);
  assert.equal(f.sessions.modInbox.result("rc-done", "submitted"), true);
  // A later message, a week on, drops the first one's receipt (retention): the timeline's event is what remains.
  now += 8 * 24 * 3600_000;
  f.sessions.modInbox.listen(APP_ID, now);
  await f.sessions.send(APP_ID, "rc-later", "Delivered later");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "rc-later"));
  assert.equal(f.sessions.modInbox.claim("rc-later"), true);
  assert.equal(f.sessions.modInbox.result("rc-later", "submitted"), true);
  assert.equal(MessageReceipts.open(path.join(f.dir, "receipts.json")).status(`send:${APP_ID}:rc-done`), null, "the first message has no receipt left");
  // The mod has left (its announcement lapsed); the phone retries the first message.
  now += 60_000;
  assert.equal(await f.sessions.send(APP_ID, "rc-done", "Delivered earlier"), APP_ID, "answered, not refused");
  assert.deepEqual(f.posts, []);
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID), [], "and not offered again");
  assert.equal(userEvents(f).filter(event => event.clientMsgId === "rc-done").length, 1, "shown once");
  await assert.rejects(Promise.resolve().then(() => f.sessions.send(APP_ID, "rc-new", "A new message")), modOffline, "a message not delivered is still refused");
});

test("a session Ripple created in a Remote Control environment keeps its bridge send when no mod answers", async t => {
  const f = appRcModFixture(t);
  f.sessions.log(APP_ID);
  (f.sessions as unknown as { records: Map<string, { environmentBridgeId?: string }> }).records.get(APP_ID)!.environmentBridgeId = "session_rc";
  assert.equal(await f.sessions.send(APP_ID, "env-send", "Through the bridge"), APP_ID);
  assert.equal(f.posts.length, 1);
  assert.match(f.posts[0]!, /Through the bridge/);
  assert.equal(userEvents(f).filter(event => event.clientMsgId === "env-send").length, 1);
});

test("a queued item whose bridge post is in flight is listed as sending and is not the person's to edit, remove or send now", async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const posts: string[] = [];
  const bridgeClient = new BridgeClient({ auth: () => ({ accessToken: "fake", organizationUuid: "org", expiresAt: Date.now() + 60_000 }), fetch: async (url, options) => {
    if (String(url).includes("/stream")) return new Response(new ReadableStream({ start(controller) { options?.signal?.addEventListener("abort", () => controller.close(), { once: true }); } }));
    if (options?.method === "POST") { posts.push(String(options.body)); await gate; return Response.json({}); }
    return Response.json({ data: [], worker_status: "idle" });
  } });
  bridgeClient.control = async () => {};
  const f = appNativeModFixture(t, 500, { bridgeClient });
  f.registry.get(f.id)!.bridgeSessionId = "session_rc";
  f.sessions.log(f.id);
  (f.sessions as unknown as { records: Map<string, { environmentBridgeId?: string }> }).records.get(f.id)!.environmentBridgeId = "session_rc";
  f.sessions.enqueue(f.id, "in-flight", "Through the bridge");
  await waitFor(() => posts.length === 1);
  assert.deepEqual(f.sessions.summaryOf(f.id)?.queue?.map(item => [item.id, item.sending]), [["in-flight", true]], "on its way, like a claimed item");
  assert.throws(() => f.sessions.removeQueued(f.id, "in-flight"), /처리하고 있습니다/, "neither Remove nor Edit takes it back");
  await assert.rejects(f.sessions.sendQueued(f.id, "in-flight"), /처리하고 있습니다/, "nor Send Now");
  assert.equal(f.sessions.summaryOf(f.id)?.queue?.length, 1, "it is still the one in flight, and no copy exists");
  assert.equal(f.sessions.summaryOf(f.id)?.withdrawn, undefined, "a refused removal withdraws nothing");
  release();
  await waitFor(() => f.sessions.summaryOf(f.id)?.queue === undefined);
  assert.equal(posts.length, 1, "posted once");
  assert.equal(f.sessions.summaryOf(f.id)?.withdrawn, undefined, "a delivered item is never reported as withdrawn");
  assert.equal(f.sessions.removeQueued(f.id, "in-flight"), null);
});

test("an item removed or taken back for editing is listed as withdrawn; one that was delivered is not", async t => {
  const f = appNativeModFixture(t, 20);
  f.registry.get(f.id)!.status = "busy";
  await f.sessions.send(f.id, "gone-1", "Remove me");
  await f.sessions.send(f.id, "gone-2", "Edit me");
  await f.sessions.send(f.id, "stays", "Stay queued");
  assert.equal(f.sessions.summaryOf(f.id)?.withdrawn, undefined);
  assert.equal(f.sessions.removeQueued(f.id, "gone-1")?.text, "Remove me");
  assert.deepEqual(f.sessions.summaryOf(f.id)?.withdrawn, ["gone-1"]);
  assert.equal(f.sessions.removeQueued(f.id, "gone-2")?.text, "Edit me");
  assert.deepEqual(f.sessions.summaryOf(f.id)?.withdrawn, ["gone-1", "gone-2"]);
  assert.equal(f.sessions.removeQueued(f.id, "no-such"), null);
  assert.deepEqual(f.sessions.summaryOf(f.id)?.withdrawn, ["gone-1", "gone-2"], "an id the queue never had is not withdrawn");
  // The same id resent (a phone that lost the answer) is refused: it stays withdrawn and is not queued again.
  assert.throws(() => f.sessions.enqueue(f.id, "gone-1", "Remove me"), WithdrawnError);
  assert.deepEqual(f.sessions.summaryOf(f.id)?.withdrawn, ["gone-1", "gone-2"]);
  assert.ok(f.sessions.list().find(s => s.id === f.id)?.withdrawn?.includes("gone-2"), "the list every phone gets carries it");
});

test("an id another phone took back out of the queue is refused when the first phone resends it, by enqueue and by send", async t => {
  const f = appNativeModFixture(t, 20);
  f.registry.get(f.id)!.status = "busy";
  await f.sessions.send(f.id, "lost-ack", "Original");
  await f.sessions.send(f.id, "edited", "Original two");
  assert.equal(f.sessions.removeQueued(f.id, "lost-ack")?.text, "Original");
  assert.equal(f.sessions.removeQueued(f.id, "edited")?.text, "Original two");
  // Phone A reconnects and resends before it has read the withdrawal list.
  assert.throws(() => f.sessions.enqueue(f.id, "lost-ack", "Original"), WithdrawnError);
  await assert.rejects(async () => f.sessions.orderedSend(f.id, "edited", "Original two"), WithdrawnError);
  assert.equal(f.sessions.summaryOf(f.id)?.queue, undefined, "neither came back");
  assert.deepEqual(f.sessions.modInbox.pending(f.id), [], "nothing was offered to run");
  // A new id (the edited text sent again from the field) is a different message.
  await f.sessions.send(f.id, "edited-again", "Edited");
  assert.deepEqual(f.sessions.summaryOf(f.id)?.queue?.map(item => item.id), ["edited-again"]);
});

test("a withdrawn id is still refused and listed after a host restart", async t => {
  const f = fixture(t);
  const id = await f.create();
  await waitFor(() => f.sessions.list()[0]?.state === "idle");
  (f.sessions as unknown as { sendQueue: SendQueue }).sendQueue.withdraw(id, "taken", Date.now());
  const { recovered } = reopen(t, f);
  assert.deepEqual(recovered.summaryOf(id)?.withdrawn, ["taken"], "a phone that was away still hears of it");
  assert.throws(() => recovered.enqueue(id, "taken", "Again"), WithdrawnError);
  assert.throws(() => recovered.send(id, "taken", "Again"), WithdrawnError);
});

test("a /clear to a Remote Control app session with no mod is not refused: it never posts to the bridge", async t => {
  const f = appRcModFixture(t);
  const fresh = await f.sessions.send(APP_ID, "rc-clear-nomod", "/clear");
  assert.notEqual(fresh, APP_ID, "a fresh host session, as before");
  assert.deepEqual(f.posts, []);
});

// Photos and slash commands from the phone: the host hands a photo to the app session as a file the text names,
// and a slash command as kind "command" (name, arguments), to a mod that announced it runs them.
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from("pixels")]);
const photo = (sessions: Sessions, id: string, bytes: Buffer = PNG, name = "photo.png") => ({ blob: sessions.log(id).image(bytes.toString("base64")), name, mediaType: "image/png" });
const photoLines = (dir: string, id: string, item: string, count = 1) => Array.from({ length: count }, (_, i) => `📷 Photo (open with Read): ${path.join(dir, "mod-photos", id, `${item}-${i + 1}.png`)}`);

test("a Remote Control app session's photo goes through the mod as a file the text names, and sends nothing over the bridge", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  assert.equal(await f.sessions.send(APP_ID, "rc-photo", "Look at this", [photo(f.sessions, APP_ID)]), APP_ID);
  assert.equal(f.sessions.takeQueued(APP_ID, "rc-photo"), false);
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "rc-photo"));
  const offer = f.sessions.modInbox.pending(APP_ID).find(o => o.itemId === "rc-photo")!;
  assert.equal(offer.kind, undefined, "a photo is a prompt to an older mod too");
  assert.equal(offer.text, `Look at this\n\n${photoLines(f.dir, APP_ID, "rc-photo")[0]}`);
  const file = path.join(f.dir, "mod-photos", APP_ID, "rc-photo-1.png");
  assert.ok(fs.readFileSync(file).equals(PNG), "the file holds the photo's bytes");
  // Windows keeps no POSIX permission bits: there the mode reads 0o666 whatever was asked for.
  if (posixModes) assert.equal(fs.statSync(file).mode & 0o077, 0, "only the owner reads it");
  assert.equal(f.sessions.modInbox.claim("rc-photo"), true);
  assert.equal(f.sessions.modInbox.result("rc-photo", "submitted"), true);
  assert.equal(MessageReceipts.open(path.join(f.dir, "receipts.json")).status(`send:${APP_ID}:rc-photo`), "completed");
  assert.deepEqual(f.posts, []);
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue, undefined);
});

test("a photo alone is just its lines, two photos get one line each, and a retry writes the same files", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  await f.sessions.send(APP_ID, "rc-two", "", [photo(f.sessions, APP_ID), photo(f.sessions, APP_ID, Buffer.concat([PNG, Buffer.from("2")]), "b.png")]);
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "rc-two"));
  assert.equal(f.sessions.modInbox.pending(APP_ID)[0]!.text, photoLines(f.dir, APP_ID, "rc-two", 2).join("\n"));
  assert.deepEqual(fs.readdirSync(path.join(f.dir, "mod-photos", APP_ID)).sort(), ["rc-two-1.png", "rc-two-2.png"]);
  // The same item offered again (its offer expired, or the host restarted) names and rewrites the same files.
  f.sessions.modInbox.withdraw("rc-two");
  await f.sessions.sendQueued(APP_ID, "rc-two").catch(() => {});
  assert.deepEqual(fs.readdirSync(path.join(f.dir, "mod-photos", APP_ID)).sort(), ["rc-two-1.png", "rc-two-2.png"]);
});

test("a mod-run photo shows once on the phone, as the person's text with its thumbnail, when the transcript echoes it", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 500, () => now);
  f.sessions.log(APP_ID); // the phone opening the session gives the host its Remote Control record
  assert.equal(f.sessions.summaryOf(APP_ID)?.desktopBridge, true);
  now += 10_000;
  f.sessions.modInbox.listen(APP_ID, now);
  await f.sessions.send(APP_ID, "rc-pic", "Look at this", [photo(f.sessions, APP_ID)]);
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "rc-pic"));
  const submitted = f.sessions.modInbox.pending(APP_ID).find(o => o.itemId === "rc-pic")!.text;
  assert.equal(f.sessions.modInbox.claim("rc-pic"), true);
  assert.equal(f.sessions.modInbox.result("rc-pic", "submitted"), true);
  const shown = () => reduce(f.sessions.log(APP_ID).readAfter(0).events).items.filter(item => item.type === "user" && (item.text.includes("Look at this") || item.text.includes("📷 Photo")));
  assert.equal(shown().length, 1, "the host's own event is on the timeline right away");
  fs.appendFileSync(f.file, transcriptLine({ type: "user", uuid: "app-pic", cwd: f.cwd, message: { content: submitted } }));
  await f.sessions.pollDesktop();
  const users = shown();
  assert.equal(users.length, 1, "the transcript echo adds no second copy");
  const user = users[0]! as { text: string; images?: unknown[] };
  assert.equal(user.text, "Look at this", "not a path line");
  assert.equal(user.images?.length, 1, "the thumbnail is there");
  const events = f.sessions.log(APP_ID).readAfter(0).events;
  assert.equal(events.some(event => event.kind === "user" && JSON.stringify(event).includes("📷 Photo")), false);
  assert.ok(events.some(event => event.kind === "user" && event.clientMsgId === "rc-pic" && event.src === "app-pic"));
});

test("a mod-run photo in a session without a record shows once as text with its thumbnail", async t => {
  const f = appNativeModFixture(t);
  f.sessions.modInbox.listen(f.id, Date.now());
  assert.equal(await f.sessions.send(f.id, "native-pic", "Look at this", [photo(f.sessions, f.id)]), f.id);
  await waitFor(() => f.sessions.modInbox.pending(f.id).some(offer => offer.itemId === "native-pic"));
  const submitted = f.sessions.modInbox.pending(f.id)[0]!.text;
  assert.equal(f.sessions.modInbox.claim("native-pic"), true);
  fs.appendFileSync(f.file, transcriptLine({ type: "user", uuid: "app-pic", cwd: f.cwd, message: { content: submitted } }));
  await f.sessions.pollDesktop();
  assert.equal(f.sessions.modInbox.result("native-pic", "submitted"), true);
  const events = f.sessions.log(f.id).readAfter(0).events;
  const users = reduce(events).items.filter(item => item.type === "user" && item.text !== "From the app");
  assert.equal(users.length, 1);
  assert.equal((users[0] as { text: string }).text, "Look at this");
  assert.equal((users[0] as { images?: unknown[] }).images?.length, 1);
  assert.deepEqual(events.flatMap(e => e.kind === "user" && e.text === "Look at this" ? [e.clientMsgId] : []), ["native-pic"], "the phone's id is on the line");
  assert.equal(f.boundary.queries.length, 0);
});

test("a photo that is not an image fails its queued item with a visible error and is never offered", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  await f.sessions.send(APP_ID, "rc-bad", "What is this", [photo(f.sessions, APP_ID, Buffer.from("not an image"))]);
  await waitFor(() => !!f.sessions.summaryOf(APP_ID)?.queue?.[0]?.error);
  assert.match(f.sessions.summaryOf(APP_ID)!.queue![0]!.error!, /사진/);
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID), []);
  assert.deepEqual(f.posts, []);
});

test("an app session without Remote Control takes a photo through the mod, and keeps blocking it without one", async t => {
  const f = appNativeModFixture(t);
  assert.throws(() => f.sessions.send(f.id, "no-mod-pic", "Look", [photo(f.sessions, f.id)]), DesktopBlockedError);
  f.sessions.modInbox.listen(f.id, Date.now());
  await f.sessions.send(f.id, "mod-pic", "Look", [photo(f.sessions, f.id)]);
  await waitFor(() => f.sessions.modInbox.pending(f.id).some(offer => offer.itemId === "mod-pic"));
  assert.equal(f.sessions.modInbox.pending(f.id)[0]!.text, `Look\n\n${photoLines(f.dir, f.id, "mod-pic")[0]}`);
});

for (const rc of [true, false]) test(`a slash command goes to the mod as a command with its arguments (Remote Control ${rc ? "on" : "off"}), and runs once`, async t => {
  const f = rc ? appRcModFixture(t) : { ...appNativeModFixture(t), posts: [] as string[] };
  const id = rc ? APP_ID : f.id;
  f.sessions.modInbox.listen(id, Date.now(), ["command"]);
  assert.equal(await f.sessions.send(id, "cmd-1", "/compact  keep the plan"), id);
  assert.equal(f.sessions.takeQueued(id, "cmd-1"), false);
  await waitFor(() => f.sessions.modInbox.pending(id).some(offer => offer.itemId === "cmd-1"));
  const offer = f.sessions.modInbox.pending(id)[0]!;
  assert.deepEqual([offer.kind, offer.command, offer.text], ["command", "compact", "keep the plan"]);
  assert.equal(f.sessions.modInbox.claim("cmd-1"), true);
  assert.equal(f.sessions.modInbox.result("cmd-1", "submitted"), true);
  assert.equal(MessageReceipts.open(path.join(f.dir, "receipts.json")).status(`send:${id}:cmd-1`), "completed");
  assert.deepEqual(f.posts, []);
  assert.equal(f.sessions.summaryOf(id)?.queue, undefined);
  assert.equal(await f.sessions.send(id, "cmd-1", "/compact  keep the plan"), id);
  assert.deepEqual(f.sessions.modInbox.pending(id), [], "a resend of a run command is not offered again");
});

test("a bare slash command carries empty arguments, and a path or /exit is not a command", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now(), ["command"]);
  await f.sessions.send(APP_ID, "cmd-bare", "/help");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "cmd-bare"));
  assert.deepEqual([f.sessions.modInbox.pending(APP_ID)[0]!.command, f.sessions.modInbox.pending(APP_ID)[0]!.text], ["help", ""]);
  // A path is no command, and the mod takes only a command or plain text here: nothing can carry it, so it is refused.
  await assert.rejects(Promise.resolve().then(() => f.sessions.send(APP_ID, "cmd-path", "/usr/bin/env is missing")), modOffline);
  assert.deepEqual(f.posts, [], "and not posted to the bridge");
  assert.equal(f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "cmd-path"), false);
});

test("a photo whose caption is a slash command runs the command with the photo's file line in its arguments", async t => {
  const f = appRcModFixture(t);
  f.sessions.log(APP_ID);
  f.sessions.modInbox.listen(APP_ID, Date.now(), ["command"]);
  await f.sessions.send(APP_ID, "cmd-pic", "/review this screen", [photo(f.sessions, APP_ID)]);
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "cmd-pic"));
  const offer = f.sessions.modInbox.pending(APP_ID).find(o => o.itemId === "cmd-pic")!;
  assert.equal(offer.kind, "command");
  assert.equal(offer.command, "review");
  assert.match(offer.text, /^this screen\n\n📷 Photo \(open with Read\): .+cmd-pic-1\.png$/);
  assert.equal(f.sessions.modInbox.claim("cmd-pic"), true);
  assert.equal(f.sessions.modInbox.result("cmd-pic", "submitted"), true);
  const user = reduce(f.sessions.log(APP_ID).readAfter(0).events).items.find(item => item.type === "user" && item.text.startsWith("/review")) as { text: string; images?: unknown[] } | undefined;
  assert.equal(user?.text, "/review this screen", "shown as typed, not with the file line");
  assert.equal(user?.images?.length, 1, "with its thumbnail");
  // A "/" caption that is no command still has no way in.
  await assert.rejects(Promise.resolve().then(() => f.sessions.send(APP_ID, "path-pic", "/usr/bin/env is missing", [photo(f.sessions, APP_ID)])), modOffline);
  assert.deepEqual(f.posts, []);
});

test("a slash command the mod fails is a visible error on the queued item, never silent", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now(), ["command"]);
  await f.sessions.send(APP_ID, "cmd-bad", "/nosuchcommand now");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "cmd-bad"));
  assert.equal(f.sessions.modInbox.claim("cmd-bad"), true);
  assert.equal(f.sessions.modInbox.result("cmd-bad", "failed"), true);
  const row = f.sessions.summaryOf(APP_ID)?.queue?.[0];
  assert.match(row?.error ?? "", /\/nosuchcommand/);
  assert.equal(row?.id, "cmd-bad");
  assert.deepEqual(f.posts, []);
});

test("a claimed slash command is waited for past the prompt's two-minute window, and its real result decides", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now(), ["command"]);
  await f.sessions.send(APP_ID, "cmd-slow", "/compact");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "cmd-slow"));
  assert.equal(f.sessions.modInbox.claim("cmd-slow"), true);
  await delay(700); // the fixture's prompt result window is 500 ms
  assert.equal(f.sessions.modInbox.claimed("cmd-slow"), true, "still running: not given up on");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.some(item => item.error), false);
  assert.equal(f.sessions.modInbox.result("cmd-slow", "failed"), true, "a failure after a long run is reported as it is");
  assert.match(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.error ?? "", /\/compact/);
});

test("a message sent while a claimed command runs waits behind it and is offered only after the command's result", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now(), ["command"]);
  await f.sessions.send(APP_ID, "cmd-run", "/compact");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "cmd-run"));
  assert.equal(f.sessions.modInbox.claim("cmd-run"), true);
  await f.sessions.send(APP_ID, "after-cmd", "And then this");
  await delay(100);
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID), [], "nothing is offered while the command runs");
  assert.deepEqual(f.posts, [], "and nothing falls to the bridge");
  assert.equal(f.sessions.modInbox.result("cmd-run", "submitted"), true);
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "after-cmd"));
});

const COMMAND_LOST_NOTICE = "/compact 명령의 실행 결과를 확인하지 못했습니다. Claude 앱에서 명령이 실행됐는지 확인한 뒤, 실행되지 않았다면 다시 보내 주세요.";
const lostCommand = async (f: ReturnType<typeof appRcModFixture>) => {
  f.sessions.modInbox.listen(APP_ID, Date.now(), ["command"]);
  await f.sessions.send(APP_ID, "cmd-lost", "/compact");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "cmd-lost"));
  assert.equal(f.sessions.modInbox.claim("cmd-lost"), true);
  await waitFor(() => f.events.some(row => row.event.kind === "notice" && row.event.text === COMMAND_LOST_NOTICE));
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.some(row => row.id === "cmd-lost") ?? false, false, "the command is gone from the queue");
};

test("a command whose result timed out leaves the queue with a timeline notice and is never offered again", async t => {
  const f = appRcModFixture(t, 500, undefined, 150);
  await lostCommand(f);
  assert.equal(f.events.some(row => row.event.kind === "notice" && row.event.text === COMMAND_LOST_NOTICE), true, "the timeline says the outcome is unknown");
  assert.equal(MessageReceipts.open(path.join(f.dir, "receipts.json")).status(`send:${APP_ID}:cmd-lost`), null, "no completed receipt");
  f.sessions.resumeQueue(APP_ID);
  await f.sessions.send(APP_ID, "later", "Later message");
  f.sessions.resumeQueue(APP_ID);
  await delay(100);
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID).filter(offer => offer.itemId === "cmd-lost"), [], "not run a second time");
});

test("a plain message queued behind a command whose result timed out is delivered once the app is idle", async t => {
  const f = appRcModFixture(t, 500, undefined, 150);
  f.sessions.modInbox.listen(APP_ID, Date.now(), ["command"]);
  await f.sessions.send(APP_ID, "cmd-lost", "/compact");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "cmd-lost"));
  assert.equal(f.sessions.modInbox.claim("cmd-lost"), true);
  await f.sessions.send(APP_ID, "plain-behind", "Plain behind");
  await waitFor(() => f.events.some(row => row.event.kind === "notice" && row.event.text === COMMAND_LOST_NOTICE));
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.some(row => row.error) ?? false, false, "nothing is held");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "plain-behind"));
});

test("a late result for a command that timed out is ignored", async t => {
  const f = appRcModFixture(t, 500, undefined, 150);
  await lostCommand(f);
  assert.equal(f.sessions.modInbox.result("cmd-lost", "submitted"), false, "a late result finds no offer");
  assert.equal(MessageReceipts.open(path.join(f.dir, "receipts.json")).status(`send:${APP_ID}:cmd-lost`), null);
});

test("a /clear to a Remote Control app session that awaits a permission prompt supersedes the prompt, so the turn ends and /clear runs", async t => {
  const f = appRcModFixture(t);
  f.history.push({ payload: { type: "control_request", request_id: "perm-1", request: { subtype: "can_use_tool", tool_name: "Bash", tool_use_id: "tool-perm-1", input: { command: "true" } } } });
  await f.sessions.syncBridge(APP_ID);
  await nextTick();
  assert.equal(f.permissions.pending().length, 1, "the turn waits for an approval");
  f.sessions.modInbox.listen(APP_ID, Date.now());
  await f.sessions.send(APP_ID, "rc-clear-perm", "/clear");
  assert.equal(f.permissions.pending().length, 0, "the open prompt was denied by the /clear");
  await waitFor(() => f.posts.some(post => /superseded this/.test(post)));
});

test("a mod-run photo is not shown twice when the host restarts before the app's transcript line is read", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 500, () => now);
  f.sessions.log(APP_ID); // the phone opening the session gives the host its Remote Control record
  now += 10_000;
  f.sessions.modInbox.listen(APP_ID, now);
  await f.sessions.send(APP_ID, "rc-pic", "Look at this", [photo(f.sessions, APP_ID)]);
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "rc-pic"));
  const submitted = f.sessions.modInbox.pending(APP_ID).find(o => o.itemId === "rc-pic")!.text;
  assert.equal(f.sessions.modInbox.claim("rc-pic"), true);
  assert.equal(f.sessions.modInbox.result("rc-pic", "submitted"), true);
  f.sessions.shutdown();
  now += 90_000; // longer than a plain message's echo is kept
  const recovered = new Sessions({ dir: f.dir, router, permissions: f.permissions, queryFn: f.boundary.queryFn, coalesceMs: 5, desktopProjects: path.dirname(path.dirname(f.file)), desktopRegistry: () => f.registry,
    desktopProcesses: () => "", desktopSidebar: { root: f.app.root }, modOfferMs: 500, modResultMs: 500, now: () => now, log() {}, onEvent() {}, onSessions() {} });
  f.instances.push(recovered); recovered.recover();
  fs.appendFileSync(f.file, transcriptLine({ type: "user", uuid: "app-pic", cwd: f.cwd, message: { content: submitted } }));
  await recovered.pollDesktop();
  const users = reduce(recovered.log(APP_ID).readAfter(0).events).items.filter(item => item.type === "user" && (item.text.includes("Look at this") || item.text.includes("📷 Photo")));
  assert.equal(users.length, 1, "one message, not the host's copy and the transcript's");
  assert.equal((users[0] as { text: string }).text, "Look at this");
});

test("a mod-run photo's echo match survives a host stopped for days, and is bounded by count", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 500, () => now);
  f.sessions.log(APP_ID); // the phone opening the session gives the host its Remote Control record
  now += 10_000;
  f.sessions.modInbox.listen(APP_ID, now);
  await f.sessions.send(APP_ID, "rc-pic", "Look at this", [photo(f.sessions, APP_ID)]);
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "rc-pic"));
  const submitted = f.sessions.modInbox.pending(APP_ID).find(o => o.itemId === "rc-pic")!.text;
  assert.equal(f.sessions.modInbox.claim("rc-pic"), true);
  assert.equal(f.sessions.modInbox.result("rc-pic", "submitted"), true);
  f.sessions.shutdown();
  now += 3 * 24 * 3600_000;
  const recovered = new Sessions({ dir: f.dir, router, permissions: f.permissions, queryFn: f.boundary.queryFn, coalesceMs: 5, desktopProjects: path.dirname(path.dirname(f.file)), desktopRegistry: () => f.registry,
    desktopProcesses: () => "", desktopSidebar: { root: f.app.root }, modOfferMs: 500, modResultMs: 500, now: () => now, log() {}, onEvent() {}, onSessions() {} });
  f.instances.push(recovered); recovered.recover();
  fs.appendFileSync(f.file, transcriptLine({ type: "user", uuid: "app-pic", cwd: f.cwd, message: { content: submitted } }));
  await recovered.pollDesktop();
  const users = reduce(recovered.log(APP_ID).readAfter(0).events).items.filter(item => item.type === "user" && (item.text.includes("Look at this") || item.text.includes("📷 Photo")));
  assert.equal(users.length, 1, "one message, not the host's copy and the transcript's");
  const saved = JSON.parse(fs.readFileSync(path.join(f.dir, "mod-photo-echoes.json"), "utf8")) as { itemId: string }[];
  assert.ok(saved.length <= 200);
});

test("a slash command to an app session without Remote Control whose mod predates commands stays blocked", async t => {
  const f = appNativeModFixture(t);
  f.sessions.modInbox.listen(f.id, Date.now());
  assert.throws(() => f.sessions.send(f.id, "old-mod-cmd", "/help"), DesktopBlockedError);
  assert.deepEqual(f.sessions.modInbox.pending(f.id), []);
});

test("a command offer is held back from a mod that did not announce commands, and from one that has left", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 500, () => now);
  f.sessions.modInbox.listen(APP_ID, Date.now(), ["command"]);
  await f.sessions.send(APP_ID, "cmd-cap", "/help");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).length === 1);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID), [], "the next read of an older mod sees no command");
  f.sessions.modInbox.listen(APP_ID, Date.now(), ["command", "unknown"]);
  assert.equal(f.sessions.modInbox.pending(APP_ID).length, 1);
});

test("a /clear to a Remote Control app session whose mod answers is offered as a clear in place", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  assert.equal(await f.sessions.send(APP_ID, "rc-clear", "/clear"), APP_ID);
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "rc-clear" && offer.kind === "clear"));
  assert.deepEqual(f.posts, [], "nothing over the bridge, and no fresh session");
  const to = "ffffffff-ffff-ffff-ffff-ffffffffffff";
  assert.equal(f.sessions.modInbox.claim("rc-clear"), true);
  assert.equal(f.sessions.reportMoved("rc-clear", APP_ID, to), true);
  assert.equal(f.sessions.modInbox.result("rc-clear", "submitted"), true);
  assert.deepEqual(f.posts, []);
});

test("a Remote Control app session's new plain text supersedes an open permission prompt before it queues", async t => {
  const f = appRcModFixture(t);
  f.history.push({ payload: { type: "control_request", request_id: "perm-1", request: { subtype: "can_use_tool", tool_name: "Bash", tool_use_id: "tool-perm-1", input: { command: "true" } } } });
  await f.sessions.syncBridge(APP_ID);
  await nextTick();
  assert.equal(f.permissions.pending().length, 1, "the turn waits for an approval");
  f.sessions.modInbox.listen(APP_ID, Date.now());
  await f.sessions.send(APP_ID, "rc-supersede", "Carry on");
  assert.equal(f.permissions.pending().length, 0, "the open prompt was denied by the new message");
  await waitFor(() => f.posts.some(post => /superseded this/.test(post)));
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "rc-supersede"));
});

test("a queued item whose bridge send left an unknown receipt is not offered to the mod again", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.enqueue(APP_ID, "rc-unknown", "Maybe already sent");
  await waitFor(() => f.sessions.summaryOf(APP_ID)?.queue?.[0]?.wait === "desktop_busy");
  // The bridge post left a pending receipt (its answer was lost); the app then went idle.
  (f.sessions as unknown as { receipts: MessageReceipts }).receipts.begin(`send:${APP_ID}:rc-unknown`, APP_ID);
  f.registry.get(APP_ID)!.status = "idle";
  f.sessions.pollQueued();
  let offered = false;
  await waitFor(() => { offered ||= f.sessions.modInbox.pending(APP_ID).length > 0; return !!f.sessions.summaryOf(APP_ID)?.queue?.[0]?.error; });
  assert.equal(offered, false, "the mod is not offered a message that may have run");
  assert.deepEqual(f.posts, []);
});

test("an interrupt-and-send for a Remote Control app session whose mod left answers desktop_mod_offline, never a bridge steer", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 500, () => now);
  f.sessions.modInbox.listen(APP_ID, now);
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.send(APP_ID, "rc-int", "Stop and do this");
  await waitFor(() => f.sessions.summaryOf(APP_ID)?.queue?.[0]?.wait === "desktop_busy");
  now += 60_000;
  await assert.rejects(f.sessions.sendQueued(APP_ID, "rc-int", { interrupt: true }), (error: unknown) => (error as { code?: unknown }).code === "desktop_mod_offline");
  assert.deepEqual(f.posts, [], "nothing went over the bridge");
});

test("an interrupt-and-send for a Remote Control app session whose app went idle and mod left still answers desktop_mod_offline", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 500, () => now);
  f.sessions.modInbox.listen(APP_ID, now);
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.send(APP_ID, "rc-idle", "Stop and do this");
  await waitFor(() => f.sessions.summaryOf(APP_ID)?.queue?.[0]?.wait === "desktop_busy");
  now += 60_000;
  f.registry.get(APP_ID)!.status = "idle";
  await assert.rejects(f.sessions.sendQueued(APP_ID, "rc-idle", { interrupt: true }), (error: unknown) => (error as { code?: unknown }).code === "desktop_mod_offline");
  assert.deepEqual(f.posts, [], "nothing went over the bridge");
});

// #177: an interrupt-and-send is the send-now path: the mod stops the app's turn, then runs the message.
test("an interrupt send to a busy Remote Control app session stops the turn through the mod, then delivers through the mod", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  f.registry.get(APP_ID)!.status = "busy";
  const sent = Promise.resolve(f.sessions.send(APP_ID, "rc-int-now", "Stop and do this", [], "interrupt"));
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.kind === "abort"));
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID).filter(offer => offer.itemId === "rc-int-now"), [], "the message waits for the stop");
  const abort = f.sessions.modInbox.pending(APP_ID).find(offer => offer.kind === "abort")!;
  assert.equal(f.sessions.modInbox.claim(abort.itemId), true);
  assert.equal(f.sessions.modInbox.result(abort.itemId, "submitted"), true);
  assert.equal(await sent, APP_ID);
  assert.equal(f.sessions.takeQueued(APP_ID, "rc-int-now"), true, "the ack says queued, as for any mod-run message");
  f.registry.get(APP_ID)!.status = "idle";
  f.sessions.pollQueued();
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "rc-int-now" && offer.kind === undefined));
  assert.equal(f.sessions.modInbox.claim("rc-int-now"), true);
  assert.equal(f.sessions.modInbox.result("rc-int-now", "submitted"), true);
  assert.deepEqual(f.posts, [], "nothing went over the bridge");
  assert.equal(userEvents(f).filter(event => event.clientMsgId === "rc-int-now").length, 1);
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue, undefined);
});

test("an interrupt send to an idle Remote Control app session whose mod answers needs no stop", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  assert.equal(await f.sessions.send(APP_ID, "rc-int-idle", "Do this now", [], "interrupt"), APP_ID);
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "rc-int-idle"));
  assert.equal(f.sessions.modInbox.pending(APP_ID).some(offer => offer.kind === "abort"), false);
  assert.deepEqual(f.posts, []);
});

test("a Remote Control app session whose main turn ended while background agents run reads idle and takes an answer without a stop", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  // The registry's busy that only background agents hold (desktop.ts settled()).
  Object.assign(f.registry.get(APP_ID)!, { status: "idle", backgroundOnly: true });
  assert.equal(f.sessions.summaryOf(APP_ID)?.state, "idle");
  assert.equal(await f.sessions.send(APP_ID, "rc-bg-answer", "늙은 거북", [], "interrupt"), APP_ID);
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "rc-bg-answer"));
  assert.equal(f.sessions.modInbox.pending(APP_ID).some(offer => offer.kind === "abort"), false, "no turn to stop");
  assert.deepEqual(f.posts, []);
});

test("with background agents holding the registry busy, a second queued message waits for the turn the first one started", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  const entry = f.registry.get(APP_ID)!;
  Object.assign(entry, { status: "idle", backgroundOnly: true, turnEndedAt: Date.now() - 60_000 });
  assert.equal(await f.sessions.send(APP_ID, "rc-bg-1", "First", []), APP_ID);
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "rc-bg-1"));
  assert.equal(await f.sessions.send(APP_ID, "rc-bg-2", "Second", []), APP_ID);
  assert.equal(f.sessions.modInbox.claim("rc-bg-1"), true);
  assert.equal(f.sessions.modInbox.result("rc-bg-1", "submitted"), true);
  // The first message's prompt is not in the transcript yet: the registry still reads background-only.
  await delay(30); f.sessions.pollQueued(); await delay(30);
  assert.equal(f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "rc-bg-2"), false, "the second waits");
  // That turn ran and ended: the second goes.
  entry.turnEndedAt = Date.now() + 1;
  f.sessions.pollQueued();
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "rc-bg-2"));
});

test("an interrupt send to a Remote Control app session is refused as mod-offline only when no mod answers or it cannot run the kind", async t => {
  const f = appRcModFixture(t, 20);
  // No mod at all: nothing is stopped and nothing is posted.
  await assert.rejects(Promise.resolve().then(() => f.sessions.send(APP_ID, "rc-int-none", "No mod", [], "interrupt")), modOffline);
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID), []);
  // A mod that announced itself but does not stop the busy turn in time.
  f.sessions.modInbox.listen(APP_ID, Date.now());
  f.registry.get(APP_ID)!.status = "busy";
  await assert.rejects(Promise.resolve().then(() => f.sessions.send(APP_ID, "rc-int-stuck", "Stuck", [], "interrupt")), modOffline);
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue, undefined, "a refused message is not queued");
  // A mod that predates slash commands cannot run the kind.
  f.registry.get(APP_ID)!.status = "idle";
  f.sessions.modInbox.listen(APP_ID, Date.now());
  await assert.rejects(Promise.resolve().then(() => f.sessions.send(APP_ID, "rc-int-slash", "/help", [], "interrupt")), modOffline);
  assert.deepEqual(f.posts, []);
  assert.deepEqual(userEvents(f), []);
});

test("an interrupt send to a busy Remote Control app session runs next, ahead of messages already queued", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.send(APP_ID, "rc-older-1", "Older one");
  await f.sessions.send(APP_ID, "rc-older-2", "Older two");
  assert.deepEqual(f.sessions.summaryOf(APP_ID)?.queue?.map(item => item.id), ["rc-older-1", "rc-older-2"]);
  const sent = Promise.resolve(f.sessions.send(APP_ID, "rc-int-first", "Stop and do this first", [], "interrupt"));
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.kind === "abort"));
  const abort = f.sessions.modInbox.pending(APP_ID).find(offer => offer.kind === "abort")!;
  assert.equal(f.sessions.modInbox.claim(abort.itemId), true);
  assert.equal(f.sessions.modInbox.result(abort.itemId, "submitted"), true);
  await sent;
  assert.deepEqual(f.sessions.summaryOf(APP_ID)?.queue?.map(item => item.id), ["rc-int-first", "rc-older-1", "rc-older-2"], "the interrupting message is at the head");
  f.registry.get(APP_ID)!.status = "idle";
  f.sessions.pollQueued();
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.kind === undefined));
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID).filter(offer => offer.kind === undefined).map(offer => offer.itemId), ["rc-int-first"], "the mod is offered it, not an older message");
  assert.deepEqual(f.posts, []);
});

test("a mod that never claims the stop of an interrupt send answers with the send message, not the stop-only one", async t => {
  const f = appRcModFixture(t, 20);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  f.registry.get(APP_ID)!.status = "busy";
  await assert.rejects(Promise.resolve().then(() => f.sessions.send(APP_ID, "rc-int-msg", "Stuck", [], "interrupt")),
    (error: unknown) => modOffline(error) && (error as Error).message === DESKTOP_MOD_OFFLINE_SEND && (error as Error).message !== DESKTOP_MOD_OFFLINE);
});

// #177: input a host writer accepted during a handoff, now owed to a Remote Control app session.
function transferredInput(f: ReturnType<typeof appRcModFixture>, clientMsgId: string, text: string) {
  const moved = transferredInputs(f, [{ clientMsgId, text }]);
  return { resume: moved.resume, r: moved.r };
}
function transferredInputs(f: ReturnType<typeof appRcModFixture>, inputs: { clientMsgId: string; text: string }[]) {
  f.sessions.log(APP_ID); // the phone opening the session gives the host its Remote Control record
  const internals = f.sessions as unknown as {
    records: Map<string, { id: string; state: string }>; receipts: MessageReceipts;
    append(id: string, body: { kind: "user"; text: string; clientMsgId: string; images: [] }): void;
    rememberClientMsgId(id: string, clientMsgId: string): void;
    resumeAfterHandoff(r: { id: string; state: string }, messages: SdkUserMessage[]): Promise<void>;
  };
  // What accepting the input left behind: its user event, its id remembered, its receipt completed, the session running.
  for (const { clientMsgId, text } of inputs) {
    internals.append(APP_ID, { kind: "user", text, clientMsgId, images: [] });
    internals.rememberClientMsgId(APP_ID, clientMsgId);
    internals.receipts.begin(`send:${APP_ID}:${clientMsgId}`, APP_ID);
    internals.receipts.complete(`send:${APP_ID}:${clientMsgId}`, APP_ID);
  }
  const r = internals.records.get(APP_ID)!;
  r.state = "running";
  const messages = inputs.map(({ clientMsgId, text }) => ({ type: "user", uuid: uuidFrom(clientMsgId), message: { role: "user", content: text }, parent_tool_use_id: null, session_id: APP_ID }) as SdkUserMessage);
  return { resume: () => internals.resumeAfterHandoff(r, messages), r };
}
const userTexts = (f: ReturnType<typeof appRcModFixture>) => reduce(f.sessions.log(APP_ID).readAfter(0).events).items.flatMap(item => item.type === "user" ? [item.text] : []);

test("input transferred to a Remote Control app session goes to the mod once, shown once, and is never posted", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  const moved = transferredInput(f, "moved-1", "Moved input");
  assert.ok(userTexts(f).includes("Moved input"));
  await moved.resume();
  assert.notEqual(moved.r.state, "running", "the writer that ran it is gone");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "moved-1"));
  assert.equal(f.sessions.modInbox.claim("moved-1"), true);
  assert.equal(f.sessions.modInbox.result("moved-1", "submitted"), true);
  assert.deepEqual(f.posts, []);
  assert.deepEqual(userTexts(f).filter(text => text === "Moved input"), ["Moved input"], "one bubble, the mod's run");
  assert.equal(userEvents(f).filter(event => (event as { text?: string }).text === "Moved input").length, 1, "the first user event was voided, so only the mod's run is a message");
  assert.equal(MessageReceipts.open(path.join(f.dir, "receipts.json")).status(`send:${APP_ID}:moved-1`), "completed");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue, undefined);
});

test("input transferred to a Remote Control app session whose mod does not answer fails visibly and leaves no phone user event", async t => {
  const f = appRcModFixture(t);
  const moved = transferredInput(f, "moved-2", "Moved but not run");
  await moved.resume();
  await waitFor(() => f.sessions.summaryOf(APP_ID)?.queue?.[0]?.error === DESKTOP_MOD_OFFLINE_SEND);
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.text, "Moved but not run", "its words stay on the failed row");
  assert.deepEqual(userTexts(f).filter(text => text === "Moved but not run"), [], "no bubble for input that never ran");
  assert.deepEqual(f.posts, []);
  assert.equal(MessageReceipts.open(path.join(f.dir, "receipts.json")).status(`send:${APP_ID}:moved-2`), null);
  // A restart reads the log afresh: the voided event is not the message either.
  assert.deepEqual(userEvents(f).filter(event => event.clientMsgId === "moved-2"), []);
});

test("transferred inputs the full queue cannot take each fail visibly on their own; the ones that fit keep their rows", async t => {
  const f = appRcModFixture(t);
  f.registry.get(APP_ID)!.status = "busy";
  f.sessions.log(APP_ID);
  for (let i = 0; i < 18; i++) await f.sessions.enqueue(APP_ID, `fill-${i}`, `Filler ${i}`);
  const moved = transferredInputs(f, [{ clientMsgId: "fit-1", text: "Fits one" }, { clientMsgId: "fit-2", text: "Fits two" }, { clientMsgId: "over-1", text: "Over one" }, { clientMsgId: "over-2", text: "Over two" }]);
  await moved.resume();
  const queue = f.sessions.summaryOf(APP_ID)?.queue ?? [];
  assert.equal(queue.length, 20);
  assert.deepEqual(queue.slice(-2).map(item => [item.id, item.text]), [["fit-1", "Fits one"], ["fit-2", "Fits two"]], "the inputs that fit have their rows");
  assert.deepEqual(queue.filter(item => item.id.startsWith("over")), [], "the others have none");
  const events = f.sessions.log(APP_ID).readAfter(0).events;
  const failures = events.filter(event => event.kind === "result" && event.ok === false) as { error?: string }[];
  assert.equal(failures.length, 2, "one visible failure for each input the queue refused");
  assert.ok(failures.every(event => /at most 20/.test(event.error ?? "")));
  assert.deepEqual(userTexts(f).filter(text => /^(Fits|Over)/.test(text)), [], "none of the four is left as a bubble for input that never ran");
  assert.deepEqual(userEvents(f).filter(event => event.clientMsgId?.startsWith("over")), [], "the refused inputs' events are voided");
  assert.notEqual(moved.r.state, "running");
  assert.equal(MessageReceipts.open(path.join(f.dir, "receipts.json")).status(`send:${APP_ID}:over-1`), null);
  assert.deepEqual(f.posts, []);
});

test("a mod-run message in a Remote Control record persists the transcript uuid of its echo", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 500, () => now);
  f.sessions.log(APP_ID); // the phone opening the session gives the host its Remote Control record
  now += 10_000;
  f.sessions.modInbox.listen(APP_ID, now);
  await f.sessions.send(APP_ID, "rc-second", "Through the mod");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "rc-second"));
  assert.equal(f.sessions.modInbox.claim("rc-second"), true);
  assert.equal(f.sessions.modInbox.result("rc-second", "submitted"), true);
  fs.appendFileSync(f.file, transcriptLine({ type: "user", uuid: "app-echo", cwd: f.cwd, message: { content: "Through the mod" } }));
  await f.sessions.pollDesktop();
  const events = f.sessions.log(APP_ID).readAfter(0).events;
  assert.ok(events.some(event => event.kind === "user" && event.clientMsgId === "rc-second" && event.src === "app-echo"), "the uuid is on a stored event, so a restart still knows the line");
  assert.equal(reduce(events).items.filter(item => item.type === "user" && item.text === "Through the mod").length, 1);
});

test("a full queue rejects a Remote Control app session's new text and leaves the open permission prompt alone", async t => {
  const f = appRcModFixture(t);
  f.history.push({ payload: { type: "control_request", request_id: "perm-1", request: { subtype: "can_use_tool", tool_name: "Bash", tool_use_id: "tool-perm-1", input: { command: "true" } } } });
  await f.sessions.syncBridge(APP_ID);
  await nextTick();
  assert.equal(f.permissions.pending().length, 1);
  f.registry.get(APP_ID)!.status = "busy";
  for (let i = 0; i < 20; i++) await f.sessions.enqueue(APP_ID, `rc-full-${i}`, `Message ${i}`);
  assert.throws(() => f.sessions.enqueue(APP_ID, "rc-full-x", "One too many"), /at most 20/);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  await assert.rejects(Promise.resolve().then(() => f.sessions.send(APP_ID, "rc-full-over", "Over the cap")), /at most 20/);
  assert.equal(f.permissions.pending().length, 1, "the prompt is still open");
  assert.equal(f.posts.some(post => /superseded this/.test(post)), false);
});

test("an interrupt-and-send of an item with a send receipt is never offered to the mod", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.enqueue(APP_ID, "rc-receipt", "Maybe already sent");
  await waitFor(() => f.sessions.summaryOf(APP_ID)?.queue?.[0]?.wait === "desktop_busy");
  (f.sessions as unknown as { receipts: MessageReceipts }).receipts.begin(`send:${APP_ID}:rc-receipt`, APP_ID);
  await assert.rejects(f.sessions.sendQueued(APP_ID, "rc-receipt", { interrupt: true }));
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID), [], "no offer for a message that may have run");
  assert.deepEqual(f.posts, []);
});


test("a stop the mod cannot report leaves the message queued with its error code", async t => {
  const f = appNativeModFixture(t, 20);
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.send(APP_ID, "steer-2", "Still queued");
  f.sessions.modInbox.listen(APP_ID, Date.now());
  await assert.rejects(f.sessions.sendQueued(APP_ID, "steer-2", { interrupt: true }), (error: unknown) => (error as { code?: unknown }).code === "desktop_mod_offline");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.text, "Still queued");
});

test("a held approval's card and its decision survive a rebuild of the app session's snapshot", async t => {
  const f = appNativeModFixture(t, 500, { away: async () => true });
  f.registry.get(APP_ID)!.status = "busy";
  assert.deepEqual(await f.sessions.modApprovalStart(askOf("rebuild-card")), { state: "hold" });
  const card = cardOf(f);
  // The app writes to its transcript while the hook still waits: the snapshot is rebuilt from it.
  fs.appendFileSync(f.file, transcriptLine({ type: "assistant", uuid: "rebuild-a", message: { model: "test", content: [{ type: "text", text: "working" }] } }));
  assert.ok(f.sessions.log(APP_ID).readAfter(0).events.some(event => event.kind === "permission" && event.id === card.id), "the rebuilt snapshot still shows the card");
  assert.deepEqual(await f.sessions.modApprovalPoll("rebuild-card", 20), { state: "pending" });
  assert.equal(f.sessions.decide(APP_ID, card.id, "allow"), true);
  await nextTick();
  fs.appendFileSync(f.file, transcriptLine({ type: "user", uuid: "rebuild-u", cwd: f.cwd, message: { content: "next prompt" } }));
  const events = f.sessions.log(APP_ID).readAfter(0).events;
  assert.ok(events.some(event => event.kind === "permission_decided" && event.id === card.id && event.decision === "allow"), "the rebuilt snapshot shows the decision");
  // The snapshot grew in place, so the open card stays in the log with its decision after it; the timeline shows it decided.
  assert.equal(reduce(events).items.some(item => item.type === "permission" && item.id === card.id && item.decision === null), false, "a decided card is not shown as open");
  assert.equal(reduce(events).items.filter(item => item.type === "permission" && item.id === card.id).length, 1, "the card is shown once");
  assert.deepEqual(await f.sessions.modApprovalPoll("rebuild-card", 20), { state: "answered", answer: { behavior: "allow" } });
});

test("a hold whose hook stopped polling is closed by the host's own sweep, with no poll needed", async t => {
  let now = 1_000_000;
  const f = appNativeModFixture(t, 500, { away: async () => true, now: () => now });
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.modApprovalStart(askOf("silent-own"));
  const card = cardOf(f);
  now += 46_000;
  await f.sessions.pollDesktop();
  assert.equal(f.sessions.decide(APP_ID, card.id, "allow"), false, "nothing is left to answer");
  assert.equal(kindsOf(f, "permission_decided").some(event => event.kind === "permission_decided" && event.id === card.id && event.decision === "expired"), true, "the card closes");
});

test("a hook that gives up closes the phone's card at once: a late phone answer is refused, and the dialog's done forgets the ask", async t => {
  const f = appNativeModFixture(t, 500, { away: async () => true });
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.modApprovalStart(askOf("gave-up"));
  const card = cardOf(f);
  assert.deepEqual(f.sessions.modApprovalDone("gave-up"), {}, "nothing was answered on the phone");
  assert.equal(kindsOf(f, "permission_decided").some(event => event.kind === "permission_decided" && event.id === card.id && event.decision === "expired"), true, "the card closes at once");
  assert.throws(() => f.sessions.decide(APP_ID, card.id, "allow"), (error: unknown) => (error as { code?: unknown }).code === "desktop_approval_local", "the Mac's dialog answers, so the phone's answer is refused");
  assert.equal(f.sessions.summaryOf(APP_ID)?.state, "waiting", "the Mac still waits on its dialog");
  assert.deepEqual(f.sessions.modApprovalDone("gave-up"), {}, "the dialog's own done forgets the ask");
  assert.deepEqual(await f.sessions.modApprovalPoll("gave-up", 20), { state: "unknown" });
});

test("a phone answer that lands before the hook gives up is the answer the hook takes, and no dialog opens beside it", async t => {
  const f = appNativeModFixture(t, 500, { away: async () => true });
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.modApprovalStart(askOf("late-answer"));
  const card = cardOf(f);
  assert.equal(f.sessions.decide(APP_ID, card.id, "deny", "not from the dialog"), true);
  await nextTick();
  assert.deepEqual(f.sessions.modApprovalDone("late-answer"), { answer: { behavior: "deny", message: "not from the dialog" } });
  assert.deepEqual(await f.sessions.modApprovalPoll("late-answer", 20), { state: "unknown" }, "the done forgot the answered ask");
});

// The hook's polls are the host's freshness: a hook that keeps polling keeps the phone's answer open however
// long the hold has run, and a hook that stops (the router is down) loses it one freshness window after its last poll.
test("a hook that keeps polling keeps the phone's answer open, however long the hold has run", async t => {
  let now = 1_000_000;
  const f = appNativeModFixture(t, 500, { away: async () => true, now: () => now });
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.modApprovalStart(askOf("polled-long"));
  for (let poll = 0; poll < 3; poll++) {
    now += 3_000;
    assert.deepEqual(await f.sessions.modApprovalPoll("polled-long", 0), { state: "pending" });
  }
  now += APPROVAL_FRESH_MS - 1;
  assert.equal(f.sessions.decide(APP_ID, cardOf(f).id, "allow"), true, "inside the window of its last poll, the phone's answer stands");
  await nextTick();
  assert.deepEqual(await f.sessions.modApprovalPoll("polled-long", 0), { state: "answered", answer: { behavior: "allow" } });
});

test("a hook that stops polling loses the phone's answer one freshness window after its last poll: the card closes as the Mac's", async t => {
  let now = 1_000_000;
  const f = appNativeModFixture(t, 500, { away: async () => true, now: () => now });
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.modApprovalStart(askOf("outage-1"));
  assert.deepEqual(await f.sessions.modApprovalPoll("outage-1", 0), { state: "pending" });
  const card = cardOf(f);
  // The router is down: no poll reaches the host, and the phone's answer arrives one window later.
  now += APPROVAL_FRESH_MS;
  assert.throws(() => f.sessions.decide(APP_ID, card.id, "allow"), (error: unknown) => (error as { code?: unknown }).code === "desktop_approval_local", "the phone's answer is refused: the hook may already have opened the dialog");
  assert.ok(kindsOf(f, "permission_decided").some(event => event.kind === "permission_decided" && event.id === card.id && event.decision === "expired"), "the card closes as the Mac's");
  assert.equal(f.sessions.summaryOf(APP_ID)?.state, "waiting", "the Mac still waits on its dialog");
  assert.deepEqual(await f.sessions.modApprovalPoll("outage-1", 0), { state: "local" }, "a poll that gets through late hears the Mac's word, and the hold is not revived");
  assert.throws(() => f.sessions.decide(APP_ID, card.id, "deny"), (error: unknown) => (error as { code?: unknown }).code === "desktop_approval_local", "still one winner");
  assert.equal(f.boundary.queries.length, 0, "no host session was started");
});

// The hook dates each poll by when it sent it. A poll the router delivers late holds the phone's answer only to the
// window its send began, so the hook's dialog (a window after its last send, plus a margin) never precedes the fence.
test("a poll delivered late is dated by when the hook sent it: the phone's answer after that window is refused", async t => {
  let now = 1_000_000;
  const f = appNativeModFixture(t, 500, { away: async () => true, now: () => now });
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.modApprovalStart(askOf("late-poll"));
  const card = cardOf(f);
  // Sent at 0 s, delivered at 6 s: fenced at 8 s. Dated by its arrival it would hold to 14 s.
  now += 6_000;
  assert.deepEqual(await f.sessions.modApprovalPoll("late-poll", 0, 1_000_000), { state: "pending" });
  now += 2_000;
  assert.throws(() => f.sessions.decide(APP_ID, card.id, "allow"), (error: unknown) => (error as { code?: unknown }).code === "desktop_approval_local", "at 8 s the phone's answer is refused: the hook may already have opened the dialog");
  assert.deepEqual(await f.sessions.modApprovalPoll("late-poll", 0, 1_000_000), { state: "local" }, "the next poll hears the Mac's word");
});

test("a send time ahead of the arrival counts as the arrival", async t => {
  let now = 1_000_000;
  const f = appNativeModFixture(t, 500, { away: async () => true, now: () => now });
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.modApprovalStart(askOf("future-poll"));
  const card = cardOf(f);
  assert.deepEqual(await f.sessions.modApprovalPoll("future-poll", 0, 1_000_000 + 60_000), { state: "pending" });
  now += APPROVAL_FRESH_MS;
  assert.throws(() => f.sessions.decide(APP_ID, card.id, "allow"), (error: unknown) => (error as { code?: unknown }).code === "desktop_approval_local", "the window runs from the arrival, not from the claimed send time");
});

test("a mode-only always-allow names the mode it sets, so the phone offers it with words to show", async t => {
  const f = appNativeModFixture(t, 500, { away: async () => true });
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.modApprovalStart(askOf("mode-named", { tool: "Edit", input: { file_path: "a.txt" }, suggestions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }] }));
  const card = cardOf(f);
  assert.equal(card.canAlways, true);
  assert.equal(card.alwaysAllow?.summary, "권한 모드: 편집 자동 승인 (Accept edits)");
});

test("a message queued across a /clear in place follows the session to its new id, and a send to the old id lands there", async t => {
  const f = appNativeModFixtureClocked(t, 500);
  const projects = path.dirname(path.dirname(f.file));
  const next = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
  f.sessions.modInbox.listen(APP_ID, f.clock.now());
  assert.equal(await f.sessions.send(APP_ID, "clear-2", "/clear"), APP_ID);
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "clear-2"));
  assert.equal(f.sessions.modInbox.claim("clear-2"), true);
  // Sent while the clear is under way: it waits behind the clear, under the id the phone has now.
  assert.equal(await f.sessions.send(APP_ID, "during-clear", "Next words"), APP_ID);
  fs.writeFileSync(path.join(projects, "project", `${next}.jsonl`), transcriptLine({ type: "user", uuid: "fresh", cwd: f.cwd, message: { content: "fresh" } }));
  assert.equal(f.sessions.reportMoved("clear-2", APP_ID, next), true);
  f.app.row(2_000_000, next);
  f.registry.set(next, { sessionId: next, pid: 43, status: "busy" });
  f.clock.advance(31_000);
  await f.sessions.pollDesktop();
  assert.equal(f.sessions.list().some(s => s.id === APP_ID), false, "the old transcript leaves the list");
  assert.deepEqual(f.sessions.summaryOf(next)?.queue?.map(item => item.id), ["clear-2", "during-clear"], "the message moved with the session, behind the clear");
  // The phone still has the old id open: its next send lands on the new one, and the ack names it.
  assert.equal(await f.sessions.orderedSend(APP_ID, "stale-id", "Still on the old id"), next);
  assert.deepEqual(f.sessions.summaryOf(next)?.queue?.map(item => item.id), ["clear-2", "during-clear", "stale-id"]);
  assert.equal(f.sessions.modInbox.result("clear-2", "submitted"), true);
  assert.equal(f.sessions.summaryOf(next)?.queue?.some(item => item.id === "clear-2"), false, "the queued /clear is done");
  assert.equal(f.boundary.queries.length, 0, "no new host session was started");
});

// The app ran the message, the phone lost the ack, a /clear moved the session, and the phone resent the
// same id under the old id it still had open. The receipt was written under the old id, so the resend is
// acknowledged at the new one and never offered to the app again.
test("a resend of a message the app already ran is acknowledged after a /clear moved the session, and runs nothing again", async t => {
  const f = appNativeModFixtureClocked(t, 500);
  const projects = path.dirname(path.dirname(f.file));
  const next = "dddddddd-dddd-dddd-dddd-dddddddddddd";
  f.sessions.modInbox.listen(APP_ID, f.clock.now());
  assert.equal(await f.sessions.send(APP_ID, "ran-1", "Ran once"), APP_ID);
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "ran-1"));
  assert.equal(f.sessions.modInbox.claim("ran-1"), true);
  assert.equal(f.sessions.modInbox.result("ran-1", "submitted"), true);
  assert.equal(await f.sessions.send(APP_ID, "clear-r", "/clear"), APP_ID);
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "clear-r"));
  assert.equal(f.sessions.modInbox.claim("clear-r"), true);
  fs.writeFileSync(path.join(projects, "project", `${next}.jsonl`), transcriptLine({ type: "user", uuid: "fresh", cwd: f.cwd, message: { content: "fresh" } }));
  assert.equal(f.sessions.reportMoved("clear-r", APP_ID, next), true);
  f.app.row(2_000_000, next);
  f.registry.set(next, { sessionId: next, pid: 43, status: "idle" });
  f.clock.advance(31_000);
  await f.sessions.pollDesktop();
  assert.equal(await f.sessions.orderedSend(APP_ID, "ran-1", "Ran once"), next, "the resend is acknowledged at the new id");
  await delay(20);
  assert.deepEqual(f.sessions.modInbox.pending(next), [], "the app is not offered the message a second time");
  assert.equal(f.sessions.summaryOf(next)?.queue?.some(item => item.id === "ran-1") ?? false, false, "nothing is queued for the resend");
  assert.equal(MessageReceipts.open(path.join(f.dir, "receipts.json")).status(`send:${next}:ran-1`), "completed");
  assert.equal(f.boundary.queries.length, 0, "no new host session was started");
});

test("a handed-off session whose /clear moved it to a shorter transcript tails the new one from its start", async t => {
  let clock = Date.now();
  const f = await modFixture(t, 500, 500, false, undefined, () => clock);
  const file = path.join(f.projects, "project", `${f.sdkId}.jsonl`);
  const next = "ffffffff-ffff-ffff-ffff-ffffffffffff";
  fs.appendFileSync(file, transcriptLine({ type: "user", uuid: "long-1", cwd: f.cwd, message: { content: "A long conversation in the app, with plenty of words the new one never repeats" } }) +
    transcriptLine({ type: "assistant", uuid: "long-2", message: { model: "test", content: [{ type: "text", text: "A long answer that the new conversation does not repeat at all" }] } }));
  await f.sessions.pollDesktop();
  assert.ok(f.sessions.log(f.id).readAfter(0).events.some(e => e.kind === "assistant" && e.text === "A long answer that the new conversation does not repeat at all"));
  f.sessions.modInbox.listen(f.sdkId, Date.now());
  await f.sessions.send(f.id, "clear-h", "/clear");
  await waitFor(() => f.sessions.modInbox.pending(f.sdkId).some(offer => offer.itemId === "clear-h"));
  assert.equal(f.sessions.modInbox.claim("clear-h"), true);
  const newFile = path.join(f.projects, "project", `${next}.jsonl`);
  fs.writeFileSync(newFile, transcriptLine({ type: "user", uuid: "fresh-1", cwd: f.cwd, message: { content: "fresh" } }));
  assert.ok(fs.statSync(newFile).size < fs.statSync(file).size, "the new transcript is shorter than the old offset");
  assert.equal(f.sessions.reportMoved("clear-h", f.sdkId, next), true);
  // Desktop discovers a new transcript at most every 30 s: the clock moves past that, as the app's would.
  clock += 31_000;
  await f.sessions.pollDesktop();
  fs.appendFileSync(newFile, transcriptLine({ type: "assistant", uuid: "fresh-2", message: { model: "test", content: [{ type: "text", text: "fresh answer after the clear" }] } }));
  await f.sessions.pollDesktop();
  const events = f.sessions.log(f.id).readAfter(0).events;
  assert.ok(events.some(e => e.kind === "user" && e.text === "fresh"), "the new conversation's first prompt reaches the phone");
  assert.equal(events.filter(e => e.kind === "assistant" && e.text === "fresh answer after the clear").length, 1, "the new answer arrives once");
});

test("a host-run worker the lead resumes with SendMessage shows as running again until its next notification", async t => {
  const boundary = controlledQueries();
  const f = fixture(t, {}, { queryFn: boundary.queryFn, handoff: async () => "opened", log() {} });
  const id = await f.create();
  await waitFor(() => boundary.queries.length === 1);
  const query = boundary.queries[0]!;
  query.emit({ type: "system", subtype: "init", session_id: "sdk-resume" });
  query.emit({ type: "assistant", message: { id: "launch", content: [{ type: "tool_use", id: "agent", name: "Agent", input: { description: "Review", run_in_background: true } }] } });
  query.emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "agent", content: '{"isAsync":true,"agentId":"worker"}' }] } });
  await waitFor(() => f.sessions.summaryOf(id)?.tasks === 1);
  const notice = "<task-notification><task-id>worker</task-id><tool-use-id>agent</tool-use-id><status>completed</status><result>done</result></task-notification>";
  query.emit({ type: "user", message: { content: notice } });
  await waitFor(() => f.sessions.summaryOf(id)?.tasks === 0);
  const status = () => reduce(f.sessions.log(id).readAfter(0).events).items.find(item => item.type === "subagent")?.status;
  assert.equal(status(), "done");
  // A message to a worker that is not asleep changes nothing.
  query.emit({ type: "assistant", message: { id: "early", content: [{ type: "tool_use", id: "early", name: "SendMessage", input: { to: "worker", message: "hi" } }] } });
  query.emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "early", content: '{"success":true,"message":"queued"}' }] } });
  await nextTick();
  assert.equal(f.sessions.summaryOf(id)?.tasks, 0);
  assert.equal(status(), "done");
  query.emit({ type: "assistant", message: { id: "wake", content: [{ type: "tool_use", id: "send", name: "SendMessage", input: { to: "worker", message: "go on" } }] } });
  query.emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "send", content: '{"success":true,"message":"Resuming agent worker","resumedAgentId":"worker"}' }] } });
  await waitFor(() => f.sessions.summaryOf(id)?.tasks === 1);
  assert.equal(status(), "running");
  query.emit({ type: "user", message: { content: notice } });
  await waitFor(() => f.sessions.summaryOf(id)?.tasks === 0);
  assert.equal(status(), "done");
});

// ---- The mod as the one control path for Claude app sessions (experiment 1, 2026-12-07) ----------

/** The pending abort offer, claimed, with the mod's result. */
async function answerAbort(f: { sessions: Sessions }, outcome: "submitted" | "failed", reason?: "no-turn" | "threw"): Promise<void> {
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.kind === "abort"));
  const abort = f.sessions.modInbox.pending(APP_ID).find(offer => offer.kind === "abort")!;
  assert.equal(f.sessions.modInbox.claim(abort.itemId), true);
  assert.equal(f.sessions.modInbox.result(abort.itemId, outcome, reason), true);
}

test("the phone's Stop for a Remote Control app session whose mod answers stops the turn through the mod, never the bridge", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  f.registry.get(APP_ID)!.status = "busy";
  const stop = f.sessions.interrupt(APP_ID);
  await answerAbort(f, "submitted");
  await stop;
  await nextTick();
  assert.deepEqual(f.posts, [], "no bridge interrupt: it would leave a Stop standing that drops every later mod submit");
});

test("the phone's Stop for a Claude app session without Remote Control stops through the mod instead of asking to stop in the app", async t => {
  const f = appNativeModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  f.registry.get(APP_ID)!.status = "busy";
  const stop = f.sessions.interrupt(APP_ID);
  await answerAbort(f, "submitted");
  await stop;
});

test("a Stop the mod finds nothing to stop for answers without an error", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  const stop = f.sessions.interrupt(APP_ID);
  await answerAbort(f, "failed", "no-turn");
  await stop;
  assert.deepEqual(f.posts, []);
});

for (const how of ["unclaimed", "failed"] as const) test(`a Stop the mod ${how === "unclaimed" ? "never takes" : "fails"} is refused, and the bridge is not tried after it`, async t => {
  const f = appRcModFixture(t, 30);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  f.registry.get(APP_ID)!.status = "busy";
  const stop = f.sessions.interrupt(APP_ID);
  if (how === "failed") await answerAbort(f, "failed", "threw");
  await assert.rejects(stop, /Claude 앱에서 직접 중지해 주세요/);
  await delay(20);
  assert.deepEqual(f.posts, [], "no second stop on another path");
});

test("a Remote Control app session with no mod is still stopped through the bridge", async t => {
  const f = appRcModFixture(t);
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.interrupt(APP_ID);
  assert.ok(f.posts.some(post => post.includes('"subtype":"interrupt"')));
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID), []);
});

test("Send Now answers only with the mod's own result: a claim alone is not a delivery", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.enqueue(APP_ID, "now-1", "Do this");
  f.registry.get(APP_ID)!.status = "idle";
  // A failure: the phone hears it, not the ok:true it heard four times in experiment 1.
  const failing = f.sessions.sendQueued(APP_ID, "now-1");
  let settled = false;
  void failing.then(() => { settled = true; }, () => { settled = true; });
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "now-1"));
  assert.equal(f.sessions.modInbox.claim("now-1"), true);
  await delay(20);
  assert.equal(settled, false, "the claim does not answer Send Now");
  assert.equal(f.sessions.modInbox.result("now-1", "failed", "threw"), true);
  await assert.rejects(failing, (error: unknown) => (error as { code?: unknown }).code === "mod_unknown" && /전송되었는지 확인할 수 없습니다/.test((error as Error).message));
  // A delivery (the person sends the failed one again) answers with the session.
  const sent = f.sessions.sendQueued(APP_ID, "now-1");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "now-1"));
  assert.equal(f.sessions.modInbox.claim("now-1"), true);
  assert.equal(f.sessions.modInbox.result("now-1", "submitted"), true);
  assert.equal(await sent, APP_ID);
  assert.deepEqual(f.posts, []);
});

for (const outcome of ["submitted", "failed"] as const) test(`Send Now whose mod result has not come before the phone would give up answers as handed over, and the ${outcome} result reaches the queue`, async t => {
  // The phone waits 15 s for any answer; the host waits 12 s (here 50 ms) for the mod's result, then answers without it.
  const f = appNativeModFixture(t, 500, { sendNowResultMs: 50 });
  f.sessions.modInbox.listen(APP_ID, Date.now());
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.enqueue(APP_ID, "slow-1", "Slow hook");
  f.registry.get(APP_ID)!.status = "idle";
  const sending = f.sessions.sendQueued(APP_ID, "slow-1");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "slow-1"));
  assert.equal(f.sessions.modInbox.claim("slow-1"), true);
  // No failure for a message the mod may still submit: an answer, and the row stays as on its way.
  assert.equal(await sending, APP_ID);
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.sending, true);
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.error, undefined);
  assert.equal(f.sessions.modInbox.result("slow-1", outcome, outcome === "failed" ? "threw" : undefined), true);
  await delay(10);
  if (outcome === "submitted") assert.equal(f.sessions.summaryOf(APP_ID)?.queue, undefined);
  else assert.match(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.error ?? "", /전송되었는지 확인할 수 없습니다/, "the failure shows on the row");
  assert.equal(f.boundary.queries.length, 0);
});

/** Offers `itemId` once it is pending, claims it and reports `outcome`. */
async function answerOffer(f: { sessions: Sessions }, itemId: string, outcome: "submitted" | "failed", reason?: "drop:stopped" | "drop:other" | "threw" | "late"): Promise<void> {
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === itemId));
  assert.equal(f.sessions.modInbox.claim(itemId), true);
  assert.equal(f.sessions.modInbox.result(itemId, outcome, reason), true);
}

test("a message the engine refuses for a standing Stop waits as stopped, is not failed, and goes once someone types in the app", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 500, () => now);
  f.sessions.modInbox.listen(APP_ID, now);
  await f.sessions.send(APP_ID, "after-stop", "Next step");
  await answerOffer(f, "after-stop", "failed", "drop:stopped");
  const row = () => f.sessions.summaryOf(APP_ID)?.queue?.[0];
  assert.equal(row()?.wait, "stopped");
  assert.equal(row()?.error, undefined, "nothing was sent: no failure, no unknown");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queueHeld, undefined);
  // Not offered again while the Stop stands.
  f.sessions.pollQueued(); await delay(20);
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID), []);
  // The person types in the app: a turn runs, then ends (the registry dates each change). The message goes after it, once.
  now += 1_000;
  Object.assign(f.registry.get(APP_ID)!, { status: "busy", statusAt: now });
  f.sessions.pollQueued(); await delay(20);
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID), []);
  now += 5_000;
  Object.assign(f.registry.get(APP_ID)!, { status: "idle", statusAt: now });
  f.sessions.modInbox.listen(APP_ID, now);
  f.sessions.pollQueued();
  await answerOffer(f, "after-stop", "submitted");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue, undefined);
  assert.equal(MessageReceipts.open(path.join(f.dir, "receipts.json")).status(`send:${APP_ID}:after-stop`), "completed");
  assert.deepEqual(f.posts, [], "never redelivered over the bridge, whose posts the CLI drops (#177)");
});

test("a Stop's refusal is tried again later, less often each time, and a later delivery releases the queue", async t => {
  let now = 5_000_000;
  const f = appNativeModFixture(t, 500, { now: () => now });
  f.sessions.modInbox.listen(APP_ID, now);
  await f.sessions.send(APP_ID, "probe-1", "One");
  await f.sessions.enqueue(APP_ID, "probe-2", "Two");
  await answerOffer(f, "probe-1", "failed", "drop:stopped");
  now += 29_000; f.sessions.modInbox.listen(APP_ID, now);
  f.sessions.pollQueued(); await delay(20);
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID), [], "not before the first retry is due");
  now += 2_000; f.sessions.modInbox.listen(APP_ID, now);
  f.sessions.pollQueued();
  await answerOffer(f, "probe-1", "failed", "drop:stopped");
  now += 31_000; f.sessions.modInbox.listen(APP_ID, now);
  f.sessions.pollQueued(); await delay(20);
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID), [], "the second retry waits twice as long");
  now += 30_000; f.sessions.modInbox.listen(APP_ID, now);
  f.sessions.pollQueued();
  await answerOffer(f, "probe-1", "submitted");
  // Delivered: the Stop no longer holds, so the next goes at once.
  await answerOffer(f, "probe-2", "submitted");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue, undefined);
});

test("a message whose claim the mod answered too late is not sent, not unknown: it is offered again, and later sends are not held", async t => {
  const f = appNativeModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  await f.sessions.send(APP_ID, "late-1", "First");
  await answerOffer(f, "late-1", "failed", "late");
  const row = f.sessions.summaryOf(APP_ID)?.queue?.find(item => item.id === "late-1");
  assert.equal(row?.error, undefined, "the mod never submitted it: no MOD_UNKNOWN");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queueHeld, undefined);
  // A later send carries on: nothing whose delivery is unknown holds it.
  await f.sessions.send(APP_ID, "late-2", "Second");
  f.sessions.resumeAfterSend(APP_ID);
  // The queue offers the late one again, first, and then the next.
  await answerOffer(f, "late-1", "submitted");
  await answerOffer(f, "late-2", "submitted");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue, undefined);
  assert.equal(f.boundary.queries.length, 0);
});

test("Send Now of a message the mod answered too late says it waits, with no failure banner, and the queue offers it again", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.enqueue(APP_ID, "now-late", "Go");
  f.registry.get(APP_ID)!.status = "idle";
  const sending = f.sessions.sendQueued(APP_ID, "now-late");
  await answerOffer(f, "now-late", "failed", "late");
  await assert.rejects(sending, (error: unknown) => (error as { code?: unknown }).code === "desktop_blocked");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.error, undefined);
  await answerOffer(f, "now-late", "submitted");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue, undefined);
  assert.deepEqual(f.posts, []);
});

test("Send Now of a message a standing Stop refuses says so, and the message stays queued as stopped", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.enqueue(APP_ID, "now-stopped", "Go");
  f.registry.get(APP_ID)!.status = "idle";
  const sending = f.sessions.sendQueued(APP_ID, "now-stopped");
  await answerOffer(f, "now-stopped", "failed", "drop:stopped");
  await assert.rejects(sending, (error: unknown) => (error as { code?: unknown }).code === "desktop_stopped");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.wait, "stopped");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.error, undefined);
});

test("a mod that fails three messages in a row is not trusted with the next: it waits as mod_unhealthy until a delivery", async t => {
  let now = 5_000_000;
  const f = appNativeModFixture(t, 500, { now: () => now });
  f.sessions.modInbox.listen(APP_ID, now);
  await f.sessions.send(APP_ID, "bad", "First");
  await answerOffer(f, "bad", "failed", "threw");
  for (const reason of ["late", "drop:other"] as const) {
    const again = f.sessions.sendQueued(APP_ID, "bad").catch(() => {});
    await answerOffer(f, "bad", "failed", reason);
    await again;
  }
  assert.equal(f.sessions.modInbox.unhealthy(APP_ID), true);
  assert.equal(f.sessions.modInbox.connected(APP_ID, now), false, "a polling mod that fails every message is not a connection");
  assert.equal(f.sessions.modInbox.listening(APP_ID, now), true);
  f.sessions.removeQueued(APP_ID, "bad");
  // The next message is held with a reason, not offered and failed in its turn.
  await f.sessions.send(APP_ID, "held", "Second");
  await f.sessions.send(APP_ID, "behind", "Third");
  f.sessions.pollQueued(); await delay(20);
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID), []);
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.wait, "mod_unhealthy");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.error, undefined);
  // The person's Send Now is a try: it delivers, the mod is healthy again, and the rest go on.
  const sent = f.sessions.sendQueued(APP_ID, "held");
  await answerOffer(f, "held", "submitted");
  assert.equal(await sent, APP_ID);
  assert.equal(f.sessions.modInbox.unhealthy(APP_ID), false);
  await answerOffer(f, "behind", "submitted");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue, undefined);
});

test("a Remote Control session's message waiting for an unhealthy mod keeps waiting while the mod is away, and goes when it comes back", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 500, () => now);
  f.sessions.modInbox.listen(APP_ID, now);
  await f.sessions.send(APP_ID, "bad", "First");
  await answerOffer(f, "bad", "failed", "threw");
  for (const reason of ["threw", "drop:other"] as const) {
    const again = f.sessions.sendQueued(APP_ID, "bad").catch(() => {});
    await answerOffer(f, "bad", "failed", reason);
    await again;
  }
  assert.equal(f.sessions.modInbox.unhealthy(APP_ID), true);
  f.sessions.removeQueued(APP_ID, "bad");
  f.sessions.resumeQueue(APP_ID);
  await f.sessions.send(APP_ID, "waits", "Second");
  f.sessions.pollQueued(); await delay(20);
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.wait, "mod_unhealthy");
  // The mod stops polling for longer than MOD_CONNECTED_MS (its CLI restarts): the message is not posted to the
  // bridge, not failed as offline, and the queue is not held.
  now += 7_000;
  f.sessions.pollQueued(); await delay(20);
  const row = f.sessions.summaryOf(APP_ID)?.queue?.[0];
  assert.equal(row?.id, "waits");
  assert.equal(row?.error, undefined);
  assert.equal(row?.wait, "mod_unhealthy");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queueHeld, undefined);
  assert.deepEqual(f.posts, []);
  // The mod comes back: a clean record, and the queue goes on by itself.
  f.sessions.modInbox.listen(APP_ID, now);
  f.sessions.pollQueued();
  await answerOffer(f, "waits", "submitted");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue, undefined);
  assert.deepEqual(f.posts, []);
});

test("a Stop's refusal does not count against the mod, and a mod back after a gap starts clean", () => {
  const inbox = new ModInbox(() => true, () => {}, 1000, () => {}, 1000, () => {});
  t_fail(inbox, "s1", 0, "threw"); t_fail(inbox, "s1", 1, "threw");
  for (let i = 0; i < 5; i++) t_fail(inbox, "s1", 10 + i, "drop:stopped");
  assert.equal(inbox.unhealthy("s1"), false);
  t_fail(inbox, "s1", 20, "drop:other");
  assert.equal(inbox.unhealthy("s1"), true);
  inbox.listen("s1", 1_000);
  inbox.listen("s1", 1_000 + 7_000);
  assert.equal(inbox.unhealthy("s1"), false, "a poll after a gap longer than MOD_CONNECTED_MS is a mod that came back");
  inbox.close();
});
test("a mod whose slow submits fail, each followed at once by a poll, is the same mod still failing: it turns unhealthy", () => {
  let now = 1_000;
  const inbox = new ModInbox(() => true, () => {}, 60_000, () => {}, 60_000, () => {}, () => now);
  inbox.listen("s1", now);
  for (let n = 0; n < 3; n++) {
    void inbox.offer({ sessionId: "s1", itemId: `slow${n}`, text: "", offeredAt: now }, 1000);
    assert.equal(inbox.claim(`slow${n}`), true);
    // The submit runs longer than MOD_CONNECTED_MS with no poll meanwhile, then fails; the mod polls right after.
    now += 8_000;
    assert.equal(inbox.result(`slow${n}`, "failed", "threw"), true);
    now += 100;
    inbox.listen("s1", now);
  }
  assert.equal(inbox.unhealthy("s1"), true, "a poll right after the mod's own result is no reconnect");
  // A gap in everything the mod does is a reconnect.
  now += 7_000;
  inbox.listen("s1", now);
  assert.equal(inbox.unhealthy("s1"), false);
  inbox.close();
});

test("the host's own timeout is no sign of the mod: a poll after the gap it ends is a reconnect", () => {
  let now = 1_000;
  const inbox = new ModInbox(() => true, () => {}, 60_000, () => {}, 60_000, () => {}, () => now);
  inbox.listen("s1", now);
  for (let n = 0; n < 3; n++) t_fail(inbox, "s1", 100 + n, "threw");
  assert.equal(inbox.unhealthy("s1"), true);
  void inbox.offer({ sessionId: "s1", itemId: "gone", text: "", offeredAt: now }, 1000);
  inbox.claim("gone");
  now += 10_000;
  inbox.result("gone", "failed", "timeout");
  inbox.listen("s1", now + 1);
  assert.equal(inbox.unhealthy("s1"), false);
  inbox.close();
});
function t_fail(inbox: ModInbox, session: string, n: number, reason: "threw" | "drop:stopped" | "drop:other"): void {
  void inbox.offer({ sessionId: session, itemId: `i${n}`, text: "", offeredAt: 0 }, 1000);
  inbox.claim(`i${n}`);
  inbox.result(`i${n}`, "failed", reason);
}

test("a message sent while the app runs a turn steers it through the mod once, while a message queued on purpose waits", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 500, () => now);
  f.sessions.modInbox.listen(APP_ID, now, ["command", "steer"]);
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.send(APP_ID, "steer-in", "Also check the docs", [], "steer");
  const sentAt = now;
  now += 2_000;
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "steer-in"));
  assert.equal(f.sessions.modInbox.pending(APP_ID).find(offer => offer.itemId === "steer-in")?.steer, true);
  // Dated when the person sent it: the mod steers only into a turn that already ran then, never one started since.
  assert.equal(f.sessions.modInbox.pending(APP_ID).find(offer => offer.itemId === "steer-in")?.sentAt, sentAt);
  assert.equal(f.sessions.modInbox.claim("steer-in"), true);
  assert.equal(f.sessions.modInbox.result("steer-in", "submitted"), true);
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue, undefined, "it went into the running turn, not after it");
  assert.equal(MessageReceipts.open(path.join(f.dir, "receipts.json")).status(`send:${APP_ID}:steer-in`), "completed");
  // A resend of the same id is answered from its receipt, never offered again.
  await f.sessions.send(APP_ID, "steer-in", "Also check the docs", [], "steer");
  await delay(20);
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID), []);
  // The queue button's message waits for the turn, as before.
  await f.sessions.enqueue(APP_ID, "for-later", "After this");
  await delay(20);
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID), []);
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.wait, "desktop_busy");
  assert.deepEqual(f.posts, []);
});

test("a message sent during a turn to a mod that cannot steer waits for the turn, as before", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now(), ["command"]);
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.send(APP_ID, "no-steer", "Later then", [], "steer");
  await delay(20);
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID), []);
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.wait, "desktop_busy");
});

test("a resend of a message whose delivery is unknown is acked but never offered again; another send does not release it either", async t => {
  const f = appNativeModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  await f.sessions.send(APP_ID, "maybe", "Did this run?");
  await answerOffer(f, "maybe", "failed", "threw");
  assert.match(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.error ?? "", /전송되었는지 확인할 수 없습니다/);
  // The phone lost the ack and sends the same id again; the socket then resumes after the send.
  assert.equal(await f.sessions.send(APP_ID, "maybe", "Did this run?"), APP_ID);
  assert.equal(f.sessions.takeQueued(APP_ID, "maybe"), true, "acked, and said to be kept");
  f.sessions.resumeAfterSend(APP_ID);
  await f.sessions.send(APP_ID, "next", "Something else");
  f.sessions.resumeAfterSend(APP_ID);
  f.sessions.pollQueued(); await delay(30);
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID), [], "the unknown one is not run a second time");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queueHeld, true);
  // The person's own choice still works.
  f.sessions.resumeQueue(APP_ID);
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "maybe"));
});

test("the send ack says queued only for a message that waits", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  await f.sessions.send(APP_ID, "at-once", "Now");
  assert.equal(f.sessions.takeQueued(APP_ID, "at-once"), false, "an idle session takes it at once");
  await f.sessions.send(APP_ID, "behind", "After it");
  assert.equal(f.sessions.takeQueued(APP_ID, "behind"), true, "behind the message on its way in");
});

// ---- Round 2 of the red team (2026-12-08) ------------------------------------------------------

test("Send Now's wait for the mod's result counts from when the host received it, the offer and the claim included", async t => {
  let now = 5_000_000;
  const f = appNativeModFixture(t, 500, { now: () => now, sendNowResultMs: 5_000 });
  f.sessions.modInbox.listen(APP_ID, now);
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.enqueue(APP_ID, "budget", "Slow claim");
  f.registry.get(APP_ID)!.status = "idle";
  const sending = f.sessions.sendQueued(APP_ID, "budget");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "budget"));
  // The claim comes after the whole budget went by: no second window of its own, the answer goes at once.
  now += 6_000;
  f.sessions.modInbox.listen(APP_ID, now);
  assert.equal(f.sessions.modInbox.claim("budget"), true);
  const answered = await Promise.race([sending, delay(1_000).then(() => "still waiting")]);
  assert.equal(answered, APP_ID, "answered as handed over, before the phone gives up");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.sending, true);
  assert.equal(f.sessions.modInbox.result("budget", "submitted"), true);
});

test("a steer is dated when the host received it, not when it got through the session's lane", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 500, () => now);
  f.sessions.modInbox.listen(APP_ID, now, ["command", "steer"]);
  f.registry.get(APP_ID)!.status = "busy";
  // Something else (a settings change) holds the session's lane while the person sends.
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const lanes = f.sessions as unknown as { inSessionLane(id: string, work: () => Promise<void>, answerAtExpiry?: boolean): Promise<void> };
  const holding = lanes.inSessionLane(APP_ID, () => gate, false);
  const received = now;
  const sending = f.sessions.orderedSend(APP_ID, "late-lane", "Also this", [], "steer");
  now += 4_000;
  f.sessions.modInbox.listen(APP_ID, now, ["command", "steer"]);
  release();
  await holding;
  await sending;
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "late-lane"));
  const offer = f.sessions.modInbox.pending(APP_ID).find(offer => offer.itemId === "late-lane")!;
  assert.equal(offer.steer, true);
  assert.equal(offer.sentAt, received, "a turn started while the lane was held is newer than the message");
  assert.equal(f.sessions.modInbox.claim("late-lane"), true);
  assert.equal(f.sessions.modInbox.result("late-lane", "submitted"), true);
});

test("the phone's Stop is offered to the mod dated when the host received it", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 500, () => now);
  f.sessions.modInbox.listen(APP_ID, now);
  f.registry.get(APP_ID)!.status = "busy";
  const pressed = now;
  const stop = f.sessions.interrupt(APP_ID);
  now += 3_000;
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.kind === "abort"));
  assert.equal(f.sessions.modInbox.pending(APP_ID).find(offer => offer.kind === "abort")?.sentAt, pressed);
  // The mod found the turn it ran then gone (a newer one started since): nothing stopped, no error.
  await answerAbort(f, "failed", "no-turn");
  await stop;
  assert.deepEqual(f.posts, []);
});

test("a Remote Control message the mod gave back too late waits for the mod while it is away, and is never failed as offline", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 50, () => now);
  f.sessions.modInbox.listen(APP_ID, now);
  await f.sessions.send(APP_ID, "late-away", "Go");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "late-away"));
  assert.equal(f.sessions.modInbox.claim("late-away"), true);
  assert.equal(f.sessions.modInbox.result("late-away", "failed", "late"), true);
  // The mod goes away (its CLI restarts) while the queue offers it again: the offer expires unclaimed.
  now += 7_000;
  await delay(150);
  f.sessions.pollQueued(); await delay(100);
  const row = () => f.sessions.summaryOf(APP_ID)?.queue?.[0];
  assert.equal(row()?.id, "late-away");
  assert.equal(row()?.error, undefined, "not failed as offline");
  assert.equal(row()?.wait, "desktop_waiting");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queueHeld, undefined, "the queue is not held on a failure the mod's return never clears");
  assert.deepEqual(f.posts, []);
  // The mod comes back: the queue offers it by itself.
  f.sessions.modInbox.listen(APP_ID, now);
  f.sessions.pollQueued();
  await answerOffer(f, "late-away", "submitted");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue, undefined);
  assert.deepEqual(f.posts, []);
});

test("Send Now of a failed head the mod answers too late ends the failure hold, so the queue goes on", async t => {
  const f = appRcModFixture(t);
  f.sessions.modInbox.listen(APP_ID, Date.now());
  await f.sessions.send(APP_ID, "head", "First");
  await answerOffer(f, "head", "failed", "threw");
  await f.sessions.enqueue(APP_ID, "next", "Second");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queueHeld, true);
  const sending = f.sessions.sendQueued(APP_ID, "head");
  await answerOffer(f, "head", "failed", "late");
  await assert.rejects(sending, (error: unknown) => (error as { code?: unknown }).code === "desktop_blocked");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queueHeld, undefined, "no failure is left to hold the queue for");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.error, undefined);
  // Offered again by the queue itself, and the next after it.
  await answerOffer(f, "head", "submitted");
  await answerOffer(f, "next", "submitted");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue, undefined);
  assert.deepEqual(f.posts, []);
});

test("a mod's reads for a Stop alone keep the Stop's route but are no sign it takes a message now", () => {
  let now = 1_000;
  const inbox = new ModInbox(() => true, () => {}, 60_000, () => {}, 60_000, () => {}, () => now);
  inbox.listen("s1", now, ["command", "steer"]);
  now += 7_000;
  inbox.listen("s1", now, ["command", "steer", "stops"]);
  assert.equal(inbox.listening("s1", now), false);
  assert.equal(inbox.present("s1", now), true);
  assert.equal(inbox.busy("s1", now), true);
  assert.equal(inbox.supports("s1", "steer", now), true, "a read for a Stop does not change what the mod announced");
  // A message's result is the inbox run moving on: it takes messages again.
  void inbox.offer({ sessionId: "s1", itemId: "m1", text: "", offeredAt: now }, 1000);
  inbox.claim("m1");
  now += 100;
  inbox.result("m1", "submitted");
  assert.equal(inbox.listening("s1", now), true);
  // An abort's result comes from the read for a Stop: it does not.
  now += 7_000;
  inbox.listen("s1", now, ["stops"]);
  void inbox.offer({ sessionId: "s1", itemId: "a1", text: "", offeredAt: now, kind: "abort" }, 1000);
  inbox.claim("a1");
  inbox.result("a1", "submitted");
  assert.equal(inbox.listening("s1", now), false);
  assert.equal(inbox.busy("s1", now), true);
  inbox.close();
});

test("while the mod's inbox run is busy, a new message waits instead of failing offline, a Stop still goes through the mod, and the message goes once the run is free", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 50, () => now);
  f.sessions.modInbox.listen(APP_ID, now, ["command", "steer"]);
  f.registry.get(APP_ID)!.status = "busy";
  // A steer is claimed and waits for the running turn's next step; meanwhile only reads for a Stop come.
  await f.sessions.send(APP_ID, "steer-long", "Also this", [], "steer");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "steer-long"));
  assert.equal(f.sessions.modInbox.claim("steer-long"), true);
  now += 7_000;
  f.sessions.modInbox.listen(APP_ID, now, ["command", "steer", "stops"]);
  // A message sent now is not refused as if no mod were there, and nothing goes to the bridge.
  assert.equal(await f.sessions.send(APP_ID, "behind-steer", "And this", [], "steer"), APP_ID);
  await delay(100);
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.find(item => item.id === "behind-steer")?.error, undefined);
  assert.deepEqual(f.posts, []);
  // The phone's Stop still reaches the mod.
  const stop = f.sessions.interrupt(APP_ID);
  await answerAbort(f, "submitted");
  await stop;
  assert.deepEqual(f.posts, []);
  // The steer enters; its result frees the run, and the message behind it is offered at once.
  assert.equal(f.sessions.modInbox.result("steer-long", "submitted"), true);
  await answerOffer(f, "behind-steer", "submitted");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue, undefined);
  assert.deepEqual(f.posts, []);
});

test("a message for an idle session whose mod's inbox run is stuck waits as busy, never offered to expire into an offline failure", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 50, () => now);
  f.sessions.modInbox.listen(APP_ID, now, ["command", "steer"]);
  now += 7_000;
  f.sessions.modInbox.listen(APP_ID, now, ["command", "steer", "stops"]);
  assert.equal(await f.sessions.send(APP_ID, "stuck", "Hello"), APP_ID);
  f.sessions.pollQueued(); await delay(100);
  const row = f.sessions.summaryOf(APP_ID)?.queue?.[0];
  assert.equal(row?.error, undefined);
  assert.equal(row?.wait, "desktop_busy");
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID), []);
  assert.equal(f.sessions.summaryOf(APP_ID)?.queueHeld, undefined);
  // Send Now says it is busy, and fails nothing.
  await assert.rejects(f.sessions.sendQueued(APP_ID, "stuck"), (error: unknown) => (error as { code?: unknown }).code === "desktop_busy");
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.error, undefined);
  // The run is free again: the queue offers it.
  f.sessions.modInbox.listen(APP_ID, now, ["command", "steer"]);
  f.sessions.pollQueued();
  await answerOffer(f, "stuck", "submitted");
  assert.deepEqual(f.posts, []);
});

// ---- Experiment 1b (2026-12-08) -----------------------------------------------------------------

test("Send Now without a stop, while the app runs a turn, puts the message into that turn through a mod that can steer", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 500, () => now);
  f.sessions.modInbox.listen(APP_ID, now, ["command", "steer"]);
  f.registry.get(APP_ID)!.status = "busy";
  // A message the person sent during the turn: the queue offers it as a steer.
  await f.sessions.send(APP_ID, "steer-g", "Also this", [], "steer");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "steer-g"));
  now += 1_000;
  f.sessions.modInbox.listen(APP_ID, now, ["command", "steer"]);
  const tapped = now;
  const sending = f.sessions.sendQueued(APP_ID, "steer-g");
  // Not held as busy: offered again, as a steer dated by the tap.
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "steer-g" && offer.sentAt === tapped));
  const offer = f.sessions.modInbox.pending(APP_ID).find(offer => offer.itemId === "steer-g")!;
  assert.equal(offer.steer, true);
  assert.notEqual(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.wait, "desktop_busy");
  assert.equal(f.sessions.modInbox.claim("steer-g"), true);
  assert.equal(f.sessions.modInbox.result("steer-g", "submitted"), true);
  assert.equal(await sending, APP_ID);
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue, undefined);
  // A message queued on purpose is the person's to send now as well.
  await f.sessions.enqueue(APP_ID, "later-h", "After this");
  await delay(20);
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.wait, "desktop_busy");
  const second = f.sessions.sendQueued(APP_ID, "later-h");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "later-h" && offer.steer === true));
  assert.equal(f.sessions.modInbox.claim("later-h"), true);
  assert.equal(f.sessions.modInbox.result("later-h", "submitted"), true);
  assert.equal(await second, APP_ID);
  assert.deepEqual(f.posts, []);
});

test("Send Now while the app runs a turn still answers desktop_busy when the mod cannot steer, or does not take the offer", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 50, () => now);
  f.sessions.modInbox.listen(APP_ID, now, ["command"]);
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.enqueue(APP_ID, "no-steer-now", "Later");
  await assert.rejects(f.sessions.sendQueued(APP_ID, "no-steer-now"), (error: unknown) => (error as { code?: unknown }).code === "desktop_busy");
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID), []);
  // A mod that can steer but lets the offer go by: the message waits for the turn, nothing failed.
  f.sessions.modInbox.listen(APP_ID, now, ["command", "steer"]);
  await assert.rejects(f.sessions.sendQueued(APP_ID, "no-steer-now"), (error: unknown) => (error as { code?: unknown }).code === "desktop_busy");
  const row = f.sessions.summaryOf(APP_ID)?.queue?.[0];
  assert.equal(row?.wait, "desktop_busy");
  assert.equal(row?.error, undefined);
  assert.deepEqual(f.posts, []);
});

test("a steer the engine holds until the turn ends is listed as waiting for it, cannot be taken back, and leaves the list with its result", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 500, () => now);
  f.sessions.modInbox.listen(APP_ID, now, ["command", "steer"]);
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.send(APP_ID, "held-b", "2라고만 답하세요", [], "steer");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "held-b"));
  assert.equal(f.sessions.modInbox.claim("held-b"), true);
  // At first it is on its way (a turn with tool calls takes it within a second): not drawn as waiting.
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.sending, true);
  // Still held as the turn runs on (a text-only turn has no step to take it at): the phone is told it waits for the turn.
  now += 2_500;
  const row = f.sessions.summaryOf(APP_ID)?.queue?.[0];
  assert.equal(row?.id, "held-b");
  assert.equal(row?.wait, "desktop_busy");
  assert.equal(row?.sending, undefined);
  assert.equal(row?.modHeld, true, "an older app leaves it out of its list, as it does a running item");
  assert.equal(row?.error, undefined);
  // The engine already has it: Remove, Edit and Send Now say so rather than pretending to cancel or resend it.
  assert.throws(() => f.sessions.removeQueued(APP_ID, "held-b"), /Claude 앱에서 메시지를 처리하고 있습니다/);
  await assert.rejects(f.sessions.sendQueued(APP_ID, "held-b"), /Claude 앱에서 메시지를 처리하고 있습니다/);
  f.sessions.pollQueued(); await delay(30);
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID), [], "never offered a second time");
  // The turn ended and the engine took it: its result takes it off the list.
  f.registry.get(APP_ID)!.status = "idle";
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.sending, true, "with no turn running it is not waiting for one");
  assert.equal(f.sessions.modInbox.result("held-b", "submitted"), true);
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue, undefined);
  assert.deepEqual(f.posts, []);
});

test("a mode change through the bridge answers applied only once the mod reads the new mode back", async t => {
  const f = appRcModFixture(t, 500, undefined, undefined, 200);
  const controls: unknown[] = [];
  (f.sessions as unknown as { bridge: BridgeClient }).bridge.control = async (_bridge, _id, request) => { controls.push(request); };
  f.sessions.modInbox.listen(APP_ID, Date.now(), ["command", "steer"], "bypassPermissions");
  // The mod's next read, after the bridge answered, finds the mode in force.
  const applied = f.sessions.setMode(APP_ID, "default", "mode-read");
  await waitFor(() => controls.length === 1);
  f.sessions.modInbox.listen(APP_ID, Date.now(), ["command", "steer"], "default");
  assert.deepEqual(await applied, { status: "applied", permissionMode: "default" });
  // The bridge answers, yet the app stays where it was (experiment 1b, s5): not applied, and the answer names the mode in force.
  const stale = f.sessions.setMode(APP_ID, "plan", "mode-stale");
  await waitFor(() => controls.length === 2);
  f.sessions.modInbox.listen(APP_ID, Date.now(), ["command", "steer"], "default");
  assert.deepEqual(await stale, { status: "unknown", permissionMode: "default" });
  assert.equal(kindsOf(f, "mode").filter(event => event.kind === "mode" && event.mode === "plan").length, 0, "no mode change is published");
  assert.equal(kindsOf(f, "mode").filter(event => event.kind === "mode" && event.mode === "default").length, 1);
});

test("a mode change through the bridge keeps the bridge's answer when no mod reports the mode", async t => {
  const f = appRcModFixture(t, 500, undefined, undefined, 5_000);
  // A mod that predates the report (it polls without a mode).
  f.sessions.modInbox.listen(APP_ID, Date.now(), ["command", "steer"]);
  const started = performance.now();
  assert.deepEqual(await f.sessions.setMode(APP_ID, "default", "mode-old-mod"), { status: "applied", permissionMode: "default" });
  assert.ok(performance.now() - started < 1_000, "no wait for a report that never comes");
});

// ---- Red team on experiment 1b (2026-12-08) -----------------------------------------------------

test("a steer the engine holds past the result window is waited for while its turn runs, and its result after the window still settles it", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 500, () => now, undefined, undefined, { modResultMs: 100 });
  f.sessions.modInbox.listen(APP_ID, now, ["command", "steer"]);
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.send(APP_ID, "long-a", "Hold me", [], "steer");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "long-a"));
  assert.equal(f.sessions.modInbox.claim("long-a"), true);
  // Several result windows go by while the turn runs and the mod is there: still the mod's, nothing to resend.
  await delay(350);
  assert.equal(f.sessions.modInbox.claimed("long-a"), true);
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.error, undefined);
  // The turn ended and the mod went quiet: the window runs out and the person decides (nothing goes on its own).
  f.registry.get(APP_ID)!.status = "idle";
  now += 10_000;
  await waitFor(() => f.sessions.summaryOf(APP_ID)?.queue?.[0]?.error !== undefined);
  assert.match(f.sessions.summaryOf(APP_ID)!.queue![0]!.error!, /확인할 수 없습니다/);
  // The held steer went in as the turn ended: its late result takes it off the queue, and the hold it caused ends.
  f.sessions.modInbox.listen(APP_ID, now, ["command", "steer"]);
  assert.equal(f.sessions.modInbox.result("long-a", "submitted"), true);
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue, undefined);
  assert.equal(f.sessions.summaryOf(APP_ID)?.queueHeld, undefined);
  assert.equal(f.sessions.modInbox.result("long-a", "submitted"), false, "settled once");
  assert.deepEqual(f.posts, []);
});

test("a late result that says the held steer never entered queues it again to wait, with no failure", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 500, () => now, undefined, undefined, { modResultMs: 100 });
  f.sessions.modInbox.listen(APP_ID, now, ["command", "steer"]);
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.send(APP_ID, "long-b", "Hold me too", [], "steer");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "long-b"));
  assert.equal(f.sessions.modInbox.claim("long-b"), true);
  now += 10_000;
  await waitFor(() => f.sessions.summaryOf(APP_ID)?.queue?.[0]?.error !== undefined);
  assert.equal(f.sessions.modInbox.result("long-b", "failed", "drop:stopped"), true);
  const row = f.sessions.summaryOf(APP_ID)?.queue?.[0];
  assert.equal(row?.error, undefined);
  assert.equal(row?.wait, "stopped");
  assert.deepEqual(f.posts, []);
});

test("a claim made from the queue's own steer offer is refused once Send Now replaced it, so the mod takes the tap's offer", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 500, () => now);
  f.sessions.modInbox.listen(APP_ID, now, ["command", "steer"]);
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.send(APP_ID, "rev-c", "Also this", [], "steer");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "rev-c"));
  const read = f.sessions.modInbox.pending(APP_ID).find(offer => offer.itemId === "rev-c")!;
  now += 1_000;
  f.sessions.modInbox.listen(APP_ID, now, ["command", "steer"]);
  const tapped = now;
  const sending = f.sessions.sendQueued(APP_ID, "rev-c");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "rev-c" && offer.sentAt === tapped));
  // The mod read the earlier offer (its date) before the tap: that claim is refused, and it reads again.
  assert.equal(f.sessions.modInbox.claim("rev-c", read.rev), false);
  const fresh = f.sessions.modInbox.pending(APP_ID).find(offer => offer.itemId === "rev-c")!;
  assert.notEqual(fresh.rev, read.rev);
  assert.equal(f.sessions.modInbox.claim("rev-c", fresh.rev), true);
  assert.equal(f.sessions.modInbox.result("rev-c", "submitted"), true);
  assert.equal(await sending, APP_ID);
});

test("a second Send Now on a steer the mod already claimed is refused, not joined to the first one's answer", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 500, () => now);
  f.sessions.modInbox.listen(APP_ID, now, ["command", "steer"]);
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.enqueue(APP_ID, "twice-d", "Only once");
  const first = f.sessions.sendQueued(APP_ID, "twice-d");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "twice-d" && offer.steer === true));
  assert.equal(f.sessions.modInbox.claim("twice-d"), true);
  await assert.rejects(f.sessions.sendQueued(APP_ID, "twice-d"), /Claude 앱에서 메시지를 처리하고 있습니다/);
  assert.equal(f.sessions.modInbox.result("twice-d", "submitted"), true);
  assert.equal(await first, APP_ID);
});

test("a single read without a mode does not make the bridge's answer proof: the change is unknown, naming the mode last read", async t => {
  const f = appRcModFixture(t, 500, undefined, undefined, 200);
  (f.sessions as unknown as { bridge: BridgeClient }).bridge.control = async () => {};
  f.sessions.modInbox.listen(APP_ID, Date.now(), ["command", "steer"], "bypassPermissions");
  // The engine served no mode this once (its read failed): the mod still reports modes, so the change waits for one.
  f.sessions.modInbox.listen(APP_ID, Date.now(), ["command", "steer"]);
  assert.deepEqual(await f.sessions.setMode(APP_ID, "default", "mode-gap"), { status: "unknown", permissionMode: "bypassPermissions" });
  assert.equal(kindsOf(f, "mode").filter(event => event.kind === "mode" && event.mode === "default").length, 0, "no mode change is published");
});

test("a mode change answers by the bridge again once the mod has reported no mode for half a minute", async t => {
  const f = appRcModFixture(t, 500, undefined, undefined, 5_000);
  (f.sessions as unknown as { bridge: BridgeClient }).bridge.control = async () => {};
  f.sessions.modInbox.listen(APP_ID, Date.now() - 31_000, ["command", "steer"], "bypassPermissions");
  // An older mod took over: its reads carry no mode.
  f.sessions.modInbox.listen(APP_ID, Date.now(), ["command", "steer"]);
  const started = performance.now();
  assert.deepEqual(await f.sessions.setMode(APP_ID, "default", "mode-gone"), { status: "applied", permissionMode: "default" });
  assert.ok(performance.now() - started < 1_000, "no wait for a report that never comes");
});

test("a mode read-back never outlasts the lane, and silence in the time left is no proof: unknown, naming the mode last read", async t => {
  const f = appRcModFixture(t, 500, undefined, undefined, 5_000, { laneItemMs: 1_500 });
  (f.sessions as unknown as { bridge: BridgeClient }).bridge.control = async () => { await delay(400); };
  f.sessions.modInbox.listen(APP_ID, Date.now(), ["command", "steer"], "bypassPermissions");
  const started = performance.now();
  assert.deepEqual(await f.sessions.setMode(APP_ID, "default", "mode-late"), { status: "unknown", permissionMode: "bypassPermissions" });
  assert.ok(performance.now() - started < 1_500, "answered before the lane's deadline");
});

test("a mode the mod reads back other than the one asked for is the one the session list shows", async t => {
  const f = appRcModFixture(t, 500, undefined, undefined, 200);
  const controls: unknown[] = [];
  (f.sessions as unknown as { bridge: BridgeClient }).bridge.control = async (_bridge, _id, request) => { controls.push(request); };
  f.sessions.modInbox.listen(APP_ID, Date.now(), ["command", "steer"], "default");
  const applied = f.sessions.setMode(APP_ID, "default", "mode-first");
  await waitFor(() => controls.length === 1);
  f.sessions.modInbox.listen(APP_ID, Date.now(), ["command", "steer"], "default");
  assert.deepEqual(await applied, { status: "applied", permissionMode: "default" });
  assert.equal(f.sessions.summaryOf(APP_ID)?.permissionMode, "default");
  // The app was switched to plan meanwhile, and refuses the next change: the list follows what the mod reads.
  const stale = f.sessions.setMode(APP_ID, "acceptEdits", "mode-other");
  await waitFor(() => controls.length === 2);
  f.sessions.modInbox.listen(APP_ID, Date.now(), ["command", "steer"], "plan");
  assert.deepEqual(await stale, { status: "unknown", permissionMode: "plan" });
  assert.equal(f.sessions.summaryOf(APP_ID)?.permissionMode, "plan");
});

// ---- Red team round 2 (2026-12-08) -------------------------------------------------------------

test("a held steer is waited for only while the mod says it holds it: once it does not, the person decides, and nothing goes again on its own", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 500, () => now, undefined, undefined, { modResultMs: 100 });
  f.sessions.modInbox.listen(APP_ID, now, ["command", "steer"], undefined, []);
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.send(APP_ID, "hold-e", "Held by the mod", [], "steer");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "hold-e"));
  assert.equal(f.sessions.modInbox.claim("hold-e"), true);
  // The engine took it and the turn ended, but the mod's result did not get through: it says it still holds the item
  // (it sends the result again), so the claim is kept past several windows though no turn runs.
  f.registry.get(APP_ID)!.status = "idle";
  f.sessions.modInbox.listen(APP_ID, now, ["command", "steer"], undefined, ["hold-e"]);
  await delay(350);
  assert.equal(f.sessions.modInbox.claimed("hold-e"), true);
  assert.equal(f.sessions.summaryOf(APP_ID)?.queue?.[0]?.error, undefined);
  // Its reads stop naming it (it gave up sending), though they keep coming: the window runs out, and the item is the
  // person's to decide, never offered again by itself.
  f.sessions.modInbox.listen(APP_ID, now, ["command", "steer"], undefined, []);
  await waitFor(() => f.sessions.summaryOf(APP_ID)?.queue?.[0]?.error !== undefined);
  assert.match(f.sessions.summaryOf(APP_ID)!.queue![0]!.error!, /확인할 수 없습니다/);
  f.sessions.pollQueued(); await delay(30);
  assert.deepEqual(f.sessions.modInbox.pending(APP_ID), []);
  assert.deepEqual(f.posts, []);
});

test("a mod that names what it holds is not waited for on a steer it does not hold, even while the turn runs", async t => {
  let now = 5_000_000;
  const f = appRcModFixture(t, 500, () => now, undefined, undefined, { modResultMs: 100 });
  f.sessions.modInbox.listen(APP_ID, now, ["command", "steer"], undefined, []);
  f.registry.get(APP_ID)!.status = "busy";
  await f.sessions.send(APP_ID, "hold-f", "Lost by the mod", [], "steer");
  await waitFor(() => f.sessions.modInbox.pending(APP_ID).some(offer => offer.itemId === "hold-f"));
  assert.equal(f.sessions.modInbox.claim("hold-f"), true);
  // The mod restarted after claiming: its reads hold nothing, so the turn running on is no reason to wait.
  await waitFor(() => f.sessions.summaryOf(APP_ID)?.queue?.[0]?.error !== undefined);
  assert.match(f.sessions.summaryOf(APP_ID)!.queue![0]!.error!, /확인할 수 없습니다/);
});

test("a prompt whose window ran out counts once toward the mod's health, its late failure included", async () => {
  const now = 1_000;
  const inbox = new ModInbox(() => true, () => {}, 20, () => {}, 60_000, () => {}, () => now);
  inbox.listen("s1", now);
  t_fail(inbox, "s1", 200, "threw");
  void inbox.offer({ sessionId: "s1", itemId: "lapse", text: "", offeredAt: now }, 1000);
  assert.equal(inbox.claim("lapse"), true);
  await delay(60);
  assert.equal(inbox.claimed("lapse"), false, "its window ran out");
  // Its late result says it failed: the same delivery the timeout already counted, not a third failure.
  assert.equal(inbox.result("lapse", "failed", "drop:other"), true);
  assert.equal(inbox.unhealthy("s1"), false);
  t_fail(inbox, "s1", 201, "threw");
  assert.equal(inbox.unhealthy("s1"), true, "a third message that failed does count");
  inbox.close();
});

// ---- side chat (sideChatV1, S3 2026-12-18): the PC's /btw, mirrored by the host --------------------------------------

test("a side chat forks the parent's conversation, answers apart from it, and is never listed", async t => {
  const PARENT = "11111111-1111-4111-8111-111111111111", FORK = "22222222-2222-4222-8222-222222222222";
  const parentQuery = scriptedQuery({}, PARENT), sideQuery = scriptedQuery({}, FORK);
  let calls = 0;
  const f = fixture(t, {}, { queryFn: params => (calls++ === 0 ? parentQuery : sideQuery).queryFn(params) });
  const parent = await f.create();
  await waitFor(() => f.sessions.summaryOf(parent)?.state === "idle");
  const parentUsers = () => f.sessions.log(parent).tail().events.filter(e => e.kind === "user").length;
  const before = parentUsers();

  const side = await f.sessions.sideChat(parent, "side-1", "what did we decide?");
  await waitFor(() => f.sessions.summaryOf(side)?.state === "idle");
  assert.notEqual(side, parent);
  assert.equal(sideQuery.options[0]?.resume, PARENT, "the first turn reads the parent's conversation");
  assert.equal(sideQuery.options[0]?.forkSession, true, "as a fork: the parent's transcript is not written");
  assert.equal(sideQuery.options[0]?.permissionMode, "default");
  assert.equal(parentQuery.users.length, 1, "nothing reached the parent's conversation");
  assert.equal(parentUsers(), before, "nor its log");
  assert.deepEqual(f.sessions.list().map(s => s.id), [parent], "a side chat is not listed, as on the PC");
  assert.equal(f.sessions.has(side), true, "the phone attaches to it by its id");
  assert.equal(f.sessions.summaryOf(side)?.title, "what did we decide?");

  // A resend of the request answers the same side chat; a follow-up is an ordinary send that continues the fork.
  assert.equal(await f.sessions.sideChat(parent, "side-1", "what did we decide?"), side);
  await f.sessions.send(side, "side-2", "and why?");
  await waitFor(() => sideQuery.users.length === 2);
  assert.equal(sideQuery.options.length, 1, "one fork, continued");
  assert.equal(parentQuery.users.length, 1);

  await assert.rejects(f.sessions.sideChat(side, "side-3", "deeper?"), (error: Error & { code?: string }) => error.code === "side_chat_nested");
  await assert.rejects(f.sessions.sideChat("no-such-session", "side-4", "hi"), /no such session/);
  await assert.rejects(f.sessions.sideChat(parent, "side-5", "   "), /empty/);
});

test("a later turn of a side chat resumes its own fork, never the parent again", async t => {
  const PARENT = "33333333-3333-4333-8333-333333333333", FORK = "44444444-4444-4444-8444-444444444444";
  const parentQuery = scriptedQuery({}, PARENT), sideQuery = scriptedQuery({}, FORK);
  let calls = 0;
  const f = fixture(t, {}, { queryFn: params => (calls++ === 0 ? parentQuery : sideQuery).queryFn(params) });
  const parent = await f.create();
  await waitFor(() => f.sessions.summaryOf(parent)?.state === "idle");
  const side = await f.sessions.sideChat(parent, "side-a", "question");
  await waitFor(() => f.sessions.summaryOf(side)?.state === "idle");
  // The SDK process ends (a host restart, an idle stop); the next question starts it again.
  f.sessions.stop(side);
  await waitFor(() => f.sessions.summaryOf(side)?.state !== "running");
  await f.sessions.send(side, "side-b", "follow-up");
  await waitFor(() => sideQuery.options.length === 2);
  assert.equal(sideQuery.options[1]?.resume, FORK);
  assert.equal(sideQuery.options[1]?.forkSession, undefined);
});

test("concurrent retries of one side chat request make one fork, and a retry with other content is refused", async t => {
  const PARENT = "55555555-5555-4555-8555-555555555555", FORK = "66666666-6666-4666-8666-666666666666";
  const parentQuery = scriptedQuery({}, PARENT), sideQuery = scriptedQuery({}, FORK);
  let calls = 0;
  const f = fixture(t, {}, { queryFn: params => (calls++ === 0 ? parentQuery : sideQuery).queryFn(params) });
  const parent = await f.create();
  await waitFor(() => f.sessions.summaryOf(parent)?.state === "idle");
  // Both requests are in flight before the first one's folder check finishes.
  const [a, b] = await Promise.all([f.sessions.sideChat(parent, "dup-1", "what now?"), f.sessions.sideChat(parent, "dup-1", "what now?")]);
  assert.equal(a, b, "the retry rides the first request");
  await waitFor(() => f.sessions.summaryOf(a)?.state === "idle");
  assert.equal(sideQuery.options.length, 1, "one fork was started");
  assert.equal(calls, 2, "the parent and one side chat, no more");
  await assert.rejects(f.sessions.sideChat(parent, "dup-1", "something else?"), /다른 내용이 이미 접수/);
});

test("a side chat whose first send fails leaves no record: the retry fails the same way and nothing counts as busy", async t => {
  const PARENT = "77777777-7777-4777-8777-777777777777";
  const parentQuery = scriptedQuery({}, PARENT);
  const f = fixture(t, {}, { queryFn: params => parentQuery.queryFn(params) });
  const parent = await f.create();
  await waitFor(() => f.sessions.summaryOf(parent)?.state === "idle");
  await assert.rejects(f.sessions.sideChat(parent, "clr-1", "/clear"));
  assert.equal(f.sessions.busy(), false, "an unsent side chat is not work");
  await assert.rejects(f.sessions.sideChat(parent, "clr-1", "/clear"), "the retry is not answered with a record nothing ever sent");
  assert.equal(f.sessions.busy(), false);
});

test("a side chat whose first send is refused for another reason is rolled back too", async t => {
  const PARENT = "88888888-8888-4888-8888-888888888888";
  const parentQuery = scriptedQuery({}, PARENT);
  const f = fixture(t, {}, { queryFn: params => parentQuery.queryFn(params) });
  const parent = await f.create();
  await waitFor(() => f.sessions.summaryOf(parent)?.state === "idle");
  const sessions = f.sessions as unknown as { send: Sessions["send"] };
  const realSend = sessions.send.bind(f.sessions);
  sessions.send = () => { throw new Error("refused"); };
  await assert.rejects(f.sessions.sideChat(parent, "refused-1", "question"), /refused/);
  assert.equal(f.sessions.busy(), false);
  sessions.send = realSend;
  const side = await f.sessions.sideChat(parent, "refused-1", "question");
  await waitFor(() => f.sessions.summaryOf(side)?.state === "idle");
  assert.equal(parentQuery.options.length, 2, "the parent and exactly one fork: the refused attempt started nothing");
});

test("R2 M9: a side chat whose initial state could not be written leaves no record, and the retry really sends", async t => {
  const PARENT = "99999999-9999-4999-8999-999999999999";
  const parentQuery = scriptedQuery({}, PARENT);
  const f = fixture(t, {}, { queryFn: params => parentQuery.queryFn(params) });
  const parent = await f.create();
  await waitFor(() => f.sessions.summaryOf(parent)?.state === "idle");
  const sessions = f.sessions as unknown as { append: (id: string, body: { kind: string; state?: string }) => unknown };
  const realAppend = sessions.append.bind(f.sessions);
  let broken = true;
  sessions.append = (id, body) => { if (broken && body.kind === "state" && body.state === "starting") throw new Error("injected log failure"); return realAppend(id, body); };
  await assert.rejects(f.sessions.sideChat(parent, "init-1", "question"), /injected log failure/);
  assert.equal(f.sessions.busy(), false, "a record nothing was sent to is not work");
  broken = false;
  const side = await f.sessions.sideChat(parent, "init-1", "question");
  await waitFor(() => f.sessions.summaryOf(side)?.state === "idle");
  assert.equal(parentQuery.options.length, 2, "the parent and one fork: the retry sent the question once");
  assert.equal(f.sessions.log(side).tail().events.filter(event => event.kind === "user").length, 1);
});

test("R2 M9: a side chat record found with no trace of its first send is not answered to a retry as if it had run", async t => {
  const PARENT = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
  const parentQuery = scriptedQuery({}, PARENT);
  const f = fixture(t, {}, { queryFn: params => parentQuery.queryFn(params) });
  const parent = await f.create();
  await waitFor(() => f.sessions.summaryOf(parent)?.state === "idle");
  // What an earlier crash between making the record and sending leaves behind.
  const records = (f.sessions as unknown as { records: Map<string, { id: string }> }).records;
  const now = Date.now();
  const stale = { id: "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb", sdkSessionId: null, cwd: path.join(f.dir, "project"), model: "m", effort: null, permissionMode: "default", title: "question", createdAt: now, updatedAt: now, state: "starting", createdBy: "stale-1", contextWindow: null, desktopHandoff: "excluded", sideChat: { parent, from: PARENT } } as unknown as { id: string };
  records.set(stale.id, stale);
  const side = await f.sessions.sideChat(parent, "stale-1", "question");
  assert.notEqual(side, stale.id, "the unsent record was replaced, not returned");
  await waitFor(() => f.sessions.summaryOf(side)?.state === "idle");
  assert.equal(parentQuery.options.length, 2);
  assert.equal(records.has(stale.id), false);
});

// `claude --desktop --resume` carries no permission mode: the app opens the handed-off session in its own. The host puts the
// phone's mode back once the app session has a bridge (appModeToApply), once, and says so when it could not.
async function handedOffForMode(t: TestContext, options: { control?: (mode: string, inbox: ModInbox) => unknown; appMode?: string | null; handoff?: boolean } = {}) {
  const projects = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-mode-"));
  t.after(() => fs.rmSync(projects, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const sdkId = "dddddddd-dddd-dddd-dddd-dddddddddddd";
  const registry = new Map<string, DesktopProcess>();
  const boundary = controlledQueries();
  const asked: string[] = [];
  let now = Date.now();
  let sessions: Sessions | undefined;
  const bridgeClient = new BridgeClient({ auth: () => ({ accessToken: "fixture-token", organizationUuid: "org", expiresAt: Date.now() + 60_000 }), fetch: async (url, options) => {
    if (String(url).includes("/events/stream")) return new Response(new ReadableStream({ start(controller) { options?.signal?.addEventListener("abort", () => controller.close(), { once: true }); } }));
    return Response.json({ data: [], worker_status: "idle" });
  } });
  bridgeClient.control = async (_id, _requestId, request) => {
    if (request.subtype !== "set_permission_mode") return;
    asked.push(String(request.mode));
    await options.control?.(String(request.mode), sessions!.modInbox);
  };
  const f = fixture(t, {}, { queryFn: boundary.queryFn, desktopProjects: projects, desktopRegistry: () => registry, desktopProcesses: () => "", bridgeClient, now: () => now,
    modeReadbackMs: 40, handoff: async () => "opened", log() {} });
  sessions = f.sessions;
  const id = await f.sessions.create({ clientMsgId: "create-mode", cwd: f.cwd, model: "claude-test", effort: "high", text: "ping", permissionMode: "bypassPermissions" });
  await waitFor(() => boundary.queries.length === 1);
  fs.mkdirSync(path.join(projects, "project"));
  fs.writeFileSync(path.join(projects, "project", `${sdkId}.jsonl`), JSON.stringify({ type: "user", uuid: "first", cwd: f.cwd, permissionMode: "bypassPermissions", message: { content: "ping" } }) + "\n");
  boundary.queries[0]!.emit({ type: "system", subtype: "init", session_id: sdkId });
  boundary.queries[0]!.emit({ type: "result", subtype: "success" });
  await waitFor(() => f.sessions.log(id).tail().events.some(e => e.kind === "notice" && e.code === "desktop_handoff_requested"));
  const records = () => JSON.parse(fs.readFileSync(path.join(f.dir, "sessions.json"), "utf8")) as { appModeToApply?: { mode: string; at: number; issued?: boolean } }[];
  const notices = (s: Sessions = f.sessions) => s.log(id).tail().events.filter(e => e.kind === "notice" && e.code === "desktop_settings_failed").map(e => (e as { text?: string }).text ?? "");
  const openBridge = () => { registry.set(sdkId, { sessionId: sdkId, pid: 42, status: "idle", bridgeSessionId: "bridge" }); };
  const report = (mode: string, inbox: ModInbox = f.sessions.modInbox) => inbox.listen(sdkId, now, [], mode);
  const poll = async (s: Sessions = f.sessions) => { await s.pollDesktop(); await delay(80); await s.pollDesktop(); };
  return { ...f, id, sdkId, registry, asked, records, notices, openBridge, report, poll, advance: (ms: number) => { now += ms; }, projects, boundary, clock: () => now };
}

test("a handoff of a bypass session puts bypass on the app session once its bridge is there, and never again", async t => {
  const f = await handedOffForMode(t, { control: (mode, inbox) => setTimeout(() => inbox.listen("dddddddd-dddd-dddd-dddd-dddddddddddd", Date.now(), [], mode), 5) });
  assert.deepEqual(f.records()[0]!.appModeToApply && { mode: f.records()[0]!.appModeToApply!.mode }, { mode: "bypassPermissions" }, "saved with the record at the handoff");
  assert.equal(f.sessions.summaryOf(f.id)?.permissionMode, undefined, "the launcher confirms opening, not the mode");
  await f.poll();
  assert.deepEqual(f.asked, [], "no bridge yet: nothing is asked of the app");
  f.openBridge();
  f.report("default");
  await f.poll();
  assert.deepEqual(f.asked, ["bypassPermissions"]);
  assert.equal(f.records()[0]!.appModeToApply, undefined, "dropped once asked");
  assert.equal(f.sessions.summaryOf(f.id)?.permissionMode, "bypassPermissions", "the mode the mod read back");
  assert.deepEqual(f.notices(), []);
  await f.poll(); await f.poll();
  assert.deepEqual(f.asked, ["bypassPermissions"], "applied once");
});

test("a handed-off session whose app already reports the wanted mode is not asked", async t => {
  const f = await handedOffForMode(t);
  f.openBridge();
  f.report("bypassPermissions");
  await f.poll();
  assert.deepEqual(f.asked, []);
  assert.equal(f.records()[0]!.appModeToApply, undefined);
  assert.deepEqual(f.notices(), []);
});

test("a handed-off session's mode the mod does not read back is reported to the phone, once, and not asked again", async t => {
  // The app's engine keeps reporting its own mode after the bridge's answer.
  const f = await handedOffForMode(t);
  f.openBridge();
  f.report("default");
  await f.poll();
  assert.deepEqual(f.asked, ["bypassPermissions"]);
  assert.deepEqual(f.notices(), ["Claude 앱에 권한 모드가 적용되었는지 확인할 수 없습니다. Claude 앱에서 확인한 뒤 필요하면 직접 변경해 주세요."]);
  await f.poll(); await f.poll();
  assert.deepEqual(f.asked, ["bypassPermissions"]);
  assert.equal(f.notices().length, 1);
});

test("a handed-off session's mode the app refuses is reported as not applied", async t => {
  const f = await handedOffForMode(t, { control: () => { throw new Error("refused"); } });
  f.openBridge();
  f.report("default");
  await f.poll();
  assert.deepEqual(f.asked, ["bypassPermissions"]);
  assert.deepEqual(f.notices(), ["Claude 앱에 권한 모드를 적용하지 못했습니다. Claude 앱에서 직접 변경해 주세요."]);
  assert.equal(f.records()[0]!.appModeToApply, undefined);
  await f.poll();
  assert.deepEqual(f.asked, ["bypassPermissions"]);
});

test("a mode a person sets in the app after the handoff is never put back", async t => {
  const f = await handedOffForMode(t, { control: (mode, inbox) => setTimeout(() => inbox.listen("dddddddd-dddd-dddd-dddd-dddddddddddd", Date.now(), [], mode), 5) });
  f.openBridge();
  f.report("default");
  await f.poll();
  assert.deepEqual(f.asked, ["bypassPermissions"]);
  f.report("plan");
  await f.poll(); await f.poll();
  assert.deepEqual(f.asked, ["bypassPermissions"], "the person's later change stands");
  assert.deepEqual(f.notices(), []);
});

test("a handed-off session without the mod's report is asked blind after the grace time, not before", async t => {
  const f = await handedOffForMode(t);
  f.openBridge();
  await f.poll();
  assert.deepEqual(f.asked, [], "the mod may still report the app's own mode");
  f.advance(21_000);
  await f.poll();
  assert.deepEqual(f.asked, ["bypassPermissions"], "no report to read back: the bridge's answer stands");
  assert.deepEqual(f.notices(), []);
  assert.equal(f.records()[0]!.appModeToApply, undefined);
});

test("a handed-off session with no bridge is told, once, that its mode could not be applied", async t => {
  const f = await handedOffForMode(t);
  await f.poll();
  f.advance(4 * 60_000);
  await f.poll();
  assert.deepEqual(f.notices(), [], "still inside the wait for a bridge");
  f.advance(61_000);
  await f.poll(); await f.poll();
  assert.deepEqual(f.asked, []);
  assert.deepEqual(f.notices(), ["Claude 앱에 권한 모드를 적용하지 못했습니다. Claude 앱에서 직접 변경해 주세요."]);
  assert.equal(f.records()[0]!.appModeToApply, undefined);
});

test("a host restart before the bridge appears keeps the mode to apply; one after it was asked does not ask again", async t => {
  const f = await handedOffForMode(t, { control: (mode, inbox) => setTimeout(() => inbox.listen("dddddddd-dddd-dddd-dddd-dddddddddddd", Date.now(), [], mode), 5) });
  f.sessions.shutdown();
  assert.equal(f.records()[0]!.appModeToApply?.mode, "bypassPermissions");
  const reopen = () => {
    const calls: string[] = [];
    const client = new BridgeClient({ auth: () => ({ accessToken: "fixture-token", organizationUuid: "org", expiresAt: Date.now() + 60_000 }), fetch: async (url, options) => {
      if (String(url).includes("/events/stream")) return new Response(new ReadableStream({ start(controller) { options?.signal?.addEventListener("abort", () => controller.close(), { once: true }); } }));
      return Response.json({ data: [], worker_status: "idle" });
    } });
    let again: Sessions;
    client.control = async (_id, _requestId, request) => { if (request.subtype === "set_permission_mode") { calls.push(String(request.mode)); const mode = String(request.mode); setTimeout(() => again.modInbox.listen(f.sdkId, Date.now(), [], mode), 5); } };
    again = new Sessions({ dir: f.dir, router, permissions: f.permissions, queryFn: () => { throw new Error("must not spawn another SDK writer"); }, desktopProjects: f.projects,
      desktopRegistry: () => f.registry, desktopProcesses: () => "", bridgeClient: client, modeReadbackMs: 40, log() {}, onEvent() {}, onSessions() {} });
    f.instances.push(again);
    again.recover();
    return { again, calls };
  };
  const first = reopen();
  await first.again.pollDesktop();
  assert.deepEqual(first.calls, [], "no bridge yet");
  f.openBridge();
  first.again.modInbox.listen(f.sdkId, Date.now(), [], "default");
  await first.again.pollDesktop(); await delay(80); await first.again.pollDesktop();
  assert.deepEqual(first.calls, ["bypassPermissions"], "applied after the restart");
  first.again.shutdown();
  // The ask was made, then the host went down before it knew the outcome: the flag is on the record as issued.
  const file = path.join(f.dir, "sessions.json");
  const rows = JSON.parse(fs.readFileSync(file, "utf8")) as { appModeToApply?: unknown }[];
  rows[0]!.appModeToApply = { mode: "bypassPermissions", at: Date.now(), issued: true };
  fs.writeFileSync(file, JSON.stringify(rows));
  const second = reopen();
  second.again.modInbox.listen(f.sdkId, Date.now(), [], "default");
  await second.again.pollDesktop(); await delay(80); await second.again.pollDesktop();
  assert.deepEqual(second.calls, [], "never asked twice");
  assert.deepEqual(f.notices(second.again), ["Claude 앱에 권한 모드가 적용되었는지 확인할 수 없습니다. Claude 앱에서 확인한 뒤 필요하면 직접 변경해 주세요."]);
  assert.equal(f.records()[0]!.appModeToApply, undefined);
});

test("a mode the phone sets itself after the handoff outranks the one the handoff meant to apply", async t => {
  const f = await handedOffForMode(t, { control: (mode, inbox) => setTimeout(() => inbox.listen("dddddddd-dddd-dddd-dddd-dddddddddddd", Date.now(), [], mode), 5) });
  f.openBridge();
  f.report("default");
  await f.sessions.setMode(f.id, "plan");
  assert.deepEqual(f.asked, ["plan"]);
  assert.equal(f.records()[0]!.appModeToApply, undefined);
  await f.poll(); await f.poll();
  assert.deepEqual(f.asked, ["plan"], "bypass is not applied on top of the phone's choice");
});
