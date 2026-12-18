// The Antigravity agent through the real proxy, the way Claude Code reaches it: the main session's and
// a subagent's turns both run on agy's own agent; Claude Code's side requests are declined so the
// slot's fallback takes them; a provider that cannot take the turn (quota spent) hands it to the
// route's fallback before anything is written, but never once agy has acted. The retired Google
// `antigravity-acp` route sends nothing to agy.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";

import { CertStore } from "../src/certs.ts";
import { DEFAULTS, type Config } from "../src/config.ts";
import { UpstreamHealth } from "../src/health.ts";
import { Logger } from "../src/log.ts";
import { saveClaudeOAuthAccount, updateClaudeAccount } from "../src/providers/anthropic-accounts.ts";
import { Proxy } from "../src/proxy.ts";
import { RequestLog, type RequestRecord } from "../src/requestlog.ts";
import { createCa } from "../src/x509.ts";
import { installFakeAgy } from "./fixtures/fake-agy.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cr-agy-proxy-"));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

// The scripted ACP agent (plain mode), as an executable `agy`.
const cli = installFakeAgy(path.join(root, "bin"));
let state = "";
let counter = 0;
beforeEach(() => {
  state = fs.mkdtempSync(path.join(root, `state-${++counter}-`));
  process.env.RIPPLE_TEST_AGY_STATE = state;
});
const prompts = (): string[] => fs.existsSync(path.join(state, "log.jsonl"))
  ? fs.readFileSync(path.join(state, "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { prompt?: string }).filter((e) => e.prompt !== undefined).map((e) => e.prompt!)
  : [];

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

type Sent = { status: number; body: string; head: string };
/** `environment`: where the request names its folder — the system prompt (default), a `system` message after the person's (Claude Code 2.1.339), or nowhere. */
type SendOptions = { agentId?: string; task?: string; requestClass?: string; messages?: unknown[]; tools?: boolean; extraTools?: unknown[]; environment?: "system" | "message" | "none"; maxTokens?: number; session?: string; system?: string };
type Rig = { send: (model: string, opts?: SendOptions) => Promise<Sent>; records: () => RequestRecord[]; requests: RequestLog; work: string; home: string; proxy: Proxy; stop: () => Promise<void> };

/** `deadUpstream`: Claude's upstream is a closed local port, so a request that wrongly reaches it never leaves the machine. */
async function rig(providers: Config["providers"], routes: Config["routes"] = {}, cliModels?: Config["cli"]["models"], deadUpstream = false): Promise<Rig> {
  const home = fs.mkdtempSync(path.join(root, "home-"));
  const work = fs.mkdtempSync(path.join(root, "work-"));
  const ca = createCa({ cn: "clauderipple test" });
  fs.writeFileSync(path.join(home, "ca.pem"), ca.certPem);
  fs.writeFileSync(path.join(home, "ca.key"), ca.keyPem);
  const proxyPort = await freePort();
  const deadPort = deadUpstream ? await freePort() : 0;
  const cfg: Config = { ...DEFAULTS, listen: { host: "127.0.0.1", port: proxyPort }, providers, routes, direct: [], aliases: {}, ...(cliModels ? { cli: { ...DEFAULTS.cli, models: cliModels } } : {}) };
  const requests = new RequestLog(path.join(home, "requests.jsonl"));
  const proxy = new Proxy({
    config: () => cfg,
    log: new Logger(path.join(home, "router.log"), 1e6, 1, false),
    certs: new CertStore(home),
    health: new UpstreamHealth(() => 100, () => {}),
    home,
    requests,
    agentDir: path.join(home, "agents"),
    claudeHome: home,
    antigravityAgent: { holdMs: 5_000, settleMs: 500, watchdogMs: 10_000, callPollMs: 40 },
    // Read only when the scripted agy writes databases ($RIPPLE_TEST_AGY_CONVERSATIONS, `withCalls`).
    agyConversations: path.join(home, "agy-conversations"),
    // No skills to offer agy: the person's real `~/.claude/skills` is never read, and never slows a start.
    claudeDir: path.join(home, "claude"),
    ...(deadUpstream ? { upstreamAgent: Object.assign(new https.Agent(), { createConnection: () => tls.connect({ host: "127.0.0.1", port: deadPort }) }) } : {}),
  });
  await proxy.listen();
  const send = async (model: string, opts: SendOptions = {}): Promise<Sent> => {
    const sock = net.connect(proxyPort, "127.0.0.1");
    await new Promise<void>((r) => sock.once("connect", () => r()));
    sock.write("CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n");
    await new Promise<void>((r) => sock.once("data", () => r()));
    const secure = tls.connect({ socket: sock, servername: "api.anthropic.com", ca: ca.certPem });
    await new Promise<void>((r) => secure.once("secureConnect", () => r()));
    const body = JSON.stringify({
      model, max_tokens: opts.maxTokens ?? 100,
      system: [{ type: "text", text: `${opts.system ?? "You are Claude Code."}${(opts.environment ?? "system") === "system" ? `\n# Environment\n - Primary working directory: ${work}` : ""}` }],
      ...(opts.tools === false ? {} : { tools: [{ name: "Read", input_schema: { type: "object" } }, ...(opts.extraTools ?? [])] }),
      messages: [
        ...(opts.messages ?? [{ role: "user", content: `[[ripple: ${model}]]\n${opts.task ?? "Do the task."}` }]),
        ...(opts.environment === "message" ? [{ role: "system", content: [{ type: "text", text: `# Environment\nYou have been invoked in the following environment: \n - Primary working directory: ${work}\n - Is a git repository: false` }] }] : []),
      ],
    });
    const headers = [
      `x-claude-code-session-id: ${opts.session ?? "s1"}`,
      ...(opts.agentId ? [`x-claude-code-agent-id: ${opts.agentId}`] : []),
      ...(opts.requestClass ? [`x-claude-code-request-class: ${opts.requestClass}`] : []),
    ].join("\r\n");
    secure.write(`POST /v1/messages HTTP/1.1\r\nHost: api.anthropic.com\r\ncontent-type: application/json\r\nconnection: close\r\n${headers}\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    const chunks: Buffer[] = [];
    secure.on("data", (d: Buffer) => chunks.push(d));
    await new Promise<void>((r) => { secure.once("end", () => r()); secure.once("close", () => r()); });
    const text = Buffer.concat(chunks).toString("utf8");
    const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0);
    const split = text.indexOf("\r\n\r\n");
    return { status, body: split >= 0 ? text.slice(split + 4) : "", head: split >= 0 ? text.slice(0, split) : text };
  };
  return { send, records: () => requests.list(20), requests, work, home, proxy, stop: () => proxy.close() };
}

// Every upstream a test opens: a test whose assertion fails before its own `close()` must not leave one
// listening, or the file never ends (the test runner waits on it) and a red run looks like a hang.
const upstreams = new Set<http.Server>();
after(() => { for (const server of upstreams) { server.close(); server.closeAllConnections(); } });

async function fallbackServer(): Promise<{ port: number; calls: () => number; close: () => void }> {
  let calls = 0;
  const upstream = http.createServer((req, res) => {
    calls++;
    req.resume();
    req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "msg_x", type: "message", role: "assistant", model: "m2", content: [{ type: "text", text: "from fallback" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } })));
  });
  upstreams.add(upstream);
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  return { port: (upstream.address() as net.AddressInfo).port, calls: () => calls, close: () => upstream.close() };
}

const agy = (models = [{ id: "agy-gemini-4-neon" }]) => ({ type: "antigravity-cli" as const, cli, models });
/** The scripted agent's description of the session that answered (a buffered reply's one text block). */
const info = (body: string): { opened: string; model: string } => JSON.parse((JSON.parse(body) as { content: { text: string }[] }).content[0]!.text) as { opened: string; model: string };

test("the main session's turn and a subagent's turn both run on the Antigravity agent", async () => {
  const r = await rig({ agy: agy() });
  try {
    const main = await r.send("agy-gemini-4-neon");
    assert.equal(main.status, 200, main.body);
    assert.equal(info(main.body).opened, "new");
    assert.match(main.body, /"stop_reason":"end_turn"/);
    const worker = await r.send("agy-gemini-4-neon", { agentId: "agent-1" });
    assert.equal(worker.status, 200);
    assert.deepEqual(prompts(), ["Do the task.", "Do the task."], "agy is handed the task alone, without the marker");
    const rows = r.records().filter((row) => row.kind === "messages");
    assert.ok(rows.some((row) => row.provider === "agy" && row.ok && row.subagent));
    assert.ok(rows.some((row) => row.provider === "agy" && row.ok && !row.subagent));
  } finally {
    await r.stop();
  }
});

/** Runs `body` with the scripted agy keeping conversation databases where this rig reads them. */
async function withCalls(r: Rig, body: () => Promise<void>): Promise<void> {
  process.env.RIPPLE_TEST_AGY_CONVERSATIONS = path.join(r.home, "agy-conversations");
  try {
    await body();
  } finally {
    delete process.env.RIPPLE_TEST_AGY_CONVERSATIONS;
  }
}

test("agy's question goes out as Claude Code's AskUserQuestion card through the proxy, and the answer request continues the turn", async () => {
  const r = await rig({ agy: agy() });
  const ask = { name: "AskUserQuestion", input_schema: { type: "object", properties: { questions: { type: "array", items: { type: "object", properties: { question: { type: "string" } } } } } } };
  try {
    const first = [{ role: "user", content: "ask" }];
    const card = await r.send("agy-gemini-4-neon", { messages: first, extraTools: [ask] });
    assert.equal(card.status, 200, card.body);
    const message = JSON.parse(card.body) as { stop_reason: string; content: { type: string; id?: string; name?: string; input?: unknown; text?: string }[] };
    assert.equal(message.stop_reason, "tool_use");
    const use = message.content.find((block) => block.type === "tool_use")!;
    assert.equal(use.name, "AskUserQuestion");
    const answered = await r.send("agy-gemini-4-neon", { extraTools: [ask], messages: [...first,
      { role: "assistant", content: message.content.filter((block) => block.type !== "thinking") },
      { role: "user", content: [{ type: "tool_result", tool_use_id: use.id, content: 'Your questions have been answered: "Which color should I use?"="red". You can now continue with these answers in mind.' }] }] });
    assert.equal(answered.status, 200, answered.body);
    const rest = JSON.parse(answered.body) as { stop_reason: string; content: { type: string; text?: string }[] };
    assert.equal(rest.stop_reason, "end_turn");
    assert.equal(rest.content.filter((block) => block.type === "text").map((block) => block.text).join(""), ` answers: {"action":"accept","content":{"q1":"1"}}`);
    assert.deepEqual(prompts(), ["ask"], "one agy prompt for both requests");
    const rows = r.records().filter((row) => row.kind === "messages" && row.provider === "agy");
    assert.deepEqual(rows.map((row) => [row.ok, row.stopReason]), [[true, "end_turn"], [true, "tool_use"]]);
  } finally {
    await r.stop();
  }
});

test("the permission mode the mod reported for a session makes agy ask before a command on Claude Code's card; another session's does not", async () => {
  const r = await rig({ agy: agy() });
  const ask = { name: "AskUserQuestion", input_schema: { type: "object", properties: { questions: { type: "array", items: { type: "object", properties: { question: { type: "string" } } } } } } };
  try {
    r.proxy.notePermissionMode("s-default", "default");
    const card = await r.send("agy-gemini-4-neon", { messages: [{ role: "user", content: "run ls" }], extraTools: [ask], session: "s-default" });
    assert.equal(card.status, 200, card.body);
    const message = JSON.parse(card.body) as { stop_reason: string; content: { type: string; name?: string; input?: { questions: { question: string }[] } }[] };
    assert.equal(message.stop_reason, "tool_use");
    const uses = message.content.filter((block) => block.type === "tool_use");
    assert.deepEqual(uses.map((block) => block.name), ["AskUserQuestion"]);
    // The folder agy's tool call named is part of what is allowed.
    assert.match(uses[0]!.input!.questions[0]!.question, /^Allow Antigravity to run in (?:\/|[A-Za-z]:[\\/]).+: ls -la\?$/);
    // Another session's mode is its own: one in bypassPermissions is allowed, no card.
    r.proxy.notePermissionMode("s-other", "bypassPermissions");
    const other = await r.send("agy-gemini-4-neon", { messages: [{ role: "user", content: "run ls" }], extraTools: [ask], session: "s-other" });
    const plain = JSON.parse(other.body) as { stop_reason: string; content: { type: string; text?: string }[] };
    assert.equal(plain.stop_reason, "end_turn");
    assert.match(plain.content.filter((block) => block.type === "text").map((block) => block.text).join(""), /ran: allow$/);
  } finally {
    await r.stop();
  }
});

test("agy runs without its terminal sandbox only while the mod's newest report says bypass and names a turn (2026-12-16)", async () => {
  const r = await rig({ agy: agy() });
  const ask = { name: "AskUserQuestion", input_schema: { type: "object", properties: { questions: { type: "array", items: { type: "object", properties: { question: { type: "string" } } } } } } };
  const modes = (): string[] => fs.readFileSync(path.join(state, "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { method?: string; prompt?: string; mode?: string }).filter((e) => e.prompt !== undefined).map((e) => e.mode!);
  const run = (session: string, messages: unknown[] = [{ role: "user", content: "run ls" }]) => r.send("agy-gemini-4-neon", { messages, extraTools: [ask], session });
  try {
    // The newest report says bypass: unsandboxed (agy's accept-edits, everything allowed).
    r.proxy.notePermissionMode("s-a", "bypassPermissions", "turn-1");
    const one = await run("s-a");
    assert.equal(modes().at(-1), "accept-edits");
    // A later request of the same turn the mod did not report again (a side request took nothing): still unsandboxed.
    const text = (JSON.parse(one.body) as { content: { type: string; text?: string }[] }).content.filter((block) => block.type === "text").map((block) => block.text).join("");
    await run("s-a", [{ role: "user", content: "run ls" }, { role: "assistant", content: text }, { role: "user", content: "run ls" }]);
    assert.equal(modes().length, 2);
    assert.equal(modes().at(-1), "accept-edits", "a report is not used up by one request");
    // A later report that could not read the mode (turn id only): the earlier bypass no longer counts.
    r.proxy.notePermissionMode("s-c", "bypassPermissions", "turn-1");
    r.proxy.notePermissionMode("s-c", undefined, "turn-2");
    await run("s-c");
    assert.equal(modes().at(-1), "auto");
    // A bypass report naming no turn (an older mod): not enough.
    r.proxy.notePermissionMode("s-d", "bypassPermissions");
    await run("s-d");
    assert.equal(modes().at(-1), "auto");
  } finally {
    await r.stop();
  }
});

test("the turn the mod reported travels with the request: a late Stop of the turn before leaves the new turn's card out", async () => {
  const r = await rig({ agy: agy() });
  const ask = { name: "AskUserQuestion", input_schema: { type: "object", properties: { questions: { type: "array", items: { type: "object", properties: { question: { type: "string" } } } } } } };
  try {
    r.proxy.notePermissionMode("s-turns", undefined, "turn-B");
    const card = await r.send("agy-gemini-4-neon", { messages: [{ role: "user", content: "ask" }], extraTools: [ask], session: "s-turns" });
    assert.equal((JSON.parse(card.body) as { stop_reason: string }).stop_reason, "tool_use", card.body);
    assert.equal(r.proxy.agyTurns().length, 1, "the card's turn waits");
    assert.equal(r.proxy.noteAgySteer("s-turns", true, "turn-A"), false, "turn A's late stop is not heard by turn B's card");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(r.proxy.agyTurns().length, 1, "the card is still out");
    assert.equal(r.proxy.noteAgySteer("s-turns", true, "turn-B"), true);
    for (let i = 0; i < 100 && r.proxy.agyTurns().length; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(r.proxy.agyTurns().length, 0, "turn B's own stop withdraws it");
  } finally {
    await r.stop();
  }
});

test("the answer to agy's open card going to another model withdraws the card's agy turn at once", async () => {
  const up = await fallbackServer();
  const r = await rig({ agy: agy(), compat: { type: "anthropic-compatible", url: `http://127.0.0.1:${up.port}`, models: [{ id: "m2" }] } });
  const ask = { name: "AskUserQuestion", input_schema: { type: "object", properties: { questions: { type: "array", items: { type: "object", properties: { question: { type: "string" } } } } } } };
  try {
    const first = [{ role: "user", content: "ask" }];
    const card = await r.send("agy-gemini-4-neon", { messages: first, extraTools: [ask] });
    const message = JSON.parse(card.body) as { content: { type: string; id?: string }[] };
    const use = message.content.find((block) => block.type === "tool_use")!;
    assert.equal(r.proxy.agyTurns().length, 1, "the card's turn waits");
    // The person switched to another model with the card open; Claude Code sends the answer there.
    const answered = await r.send("m2", { extraTools: [ask], messages: [...first,
      { role: "assistant", content: message.content.filter((block) => block.type !== "thinking") },
      { role: "user", content: [{ type: "tool_result", tool_use_id: use.id, content: 'Your questions have been answered: "Which color should I use?"="red". You can now continue with these answers in mind.' }] }] });
    assert.equal(answered.status, 200, answered.body);
    assert.match(answered.body, /from fallback/);
    for (let i = 0; i < 50 && r.proxy.agyTurns().length; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(r.proxy.agyTurns().length, 0, "the card's agy turn is withdrawn, not left for its deadline");
    const elicited = fs.readFileSync(path.join(state, "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { elicitation?: unknown }).filter((e) => "elicitation" in e).map((e) => e.elicitation);
    assert.deepEqual(elicited, [{ action: "cancel" }]);
  } finally {
    await r.stop();
    up.close();
  }
});

test("a compaction or side request carrying the card's result on another model leaves agy's card open", async () => {
  const up = await fallbackServer();
  const r = await rig({ agy: agy(), compat: { type: "anthropic-compatible", url: `http://127.0.0.1:${up.port}`, models: [{ id: "m2" }] } });
  const ask = { name: "AskUserQuestion", input_schema: { type: "object", properties: { questions: { type: "array", items: { type: "object", properties: { question: { type: "string" } } } } } } };
  try {
    const first = [{ role: "user", content: "ask" }];
    const card = await r.send("agy-gemini-4-neon", { messages: first, extraTools: [ask] });
    const message = JSON.parse(card.body) as { content: { type: string; id?: string }[] };
    const use = message.content.find((block) => block.type === "tool_use")!;
    const withResult = (text: string) => [...first,
      { role: "assistant", content: message.content.filter((block) => block.type !== "thinking") },
      { role: "user", content: [{ type: "tool_result", tool_use_id: use.id, content: 'Your questions have been answered: "Which color should I use?"="red". You can now continue with these answers in mind.' }, { type: "text", text }] }];
    // Claude Code compacts on another model (its compaction slot), the card's result in the transcript.
    const compacted = await r.send("m2", { requestClass: "compaction", extraTools: [ask], messages: withResult("Your task is to create a detailed summary of the conversation so far.") });
    assert.equal(compacted.status, 200, compacted.body);
    const side = await r.send("m2", { requestClass: "side_reply", extraTools: [ask], messages: withResult("What did you ask?") });
    assert.equal(side.status, 200, side.body);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(r.proxy.agyTurns().length, 1, "the card's agy turn still waits for its answer");
    const elicited = fs.readFileSync(path.join(state, "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { elicitation?: unknown }).filter((e) => "elicitation" in e);
    assert.deepEqual(elicited, [], "agy was not told cancel");
  } finally {
    await r.stop();
    up.close();
  }
});

test("each model call agy makes is a request-log row of its own, and the turn's row counts none of their tokens again", async () => {
  const r = await rig({ agy: agy() });
  try {
    await withCalls(r, async () => {
      const turn = await r.send("agy-gemini-4-neon", { task: "calls two models" });
      assert.equal(turn.status, 200, turn.body);
      const rows = r.records().filter((row) => row.kind === "messages");
      assert.equal(rows.length, 3);
      const [own, second, first] = rows;
      // The turn's row is written last: the band's "last route" is the turn, with its status and time.
      assert.deepEqual(own!.agentCalls, { n: 2, total: { input: 120, cached: 120, output: 20 } });
      assert.equal(own!.usage, undefined);
      // agy's context after the turn, as the response told Claude Code: the phone's gauge reads it.
      assert.equal(typeof own!.context, "number");
      const told = JSON.parse(turn.body) as { usage: { input_tokens: number; cache_read_input_tokens: number; output_tokens: number } };
      assert.equal(own!.context, told.usage.input_tokens + told.usage.cache_read_input_tokens + told.usage.output_tokens);
      assert.equal(first!.context, undefined, "a call's row carries no context");
      assert.equal(own!.stopReason, "end_turn");
      assert.match(own!.note ?? "", /in=120 cached=120 out=20 calls=2/);
      assert.deepEqual([first!.target, first!.usage, first!.note], ["agy-gemini-4-neon", { input: 100, cached: 0, output: 7 }, "agy call 1 (step 1)"]);
      assert.deepEqual([second!.target, second!.usage], ["agy-gemini-4-hydrogen", { input: 20, cached: 120, output: 13 }]);
      for (const call of [first!, second!]) {
        assert.equal(call.provider, "agy");
        assert.equal(call.source, "agy-gemini-4-neon");
        assert.equal(call.session, own!.session);
        assert.equal(call.conversation, own!.conversation);
        assert.equal(call.subagent, undefined);
        assert.equal(call.stream, own!.stream);
        assert.ok(call.ok && call.status === 200 && call.ms >= 0);
      }
      const summary = r.requests.summary(Date.now() - 60_000);
      assert.deepEqual([summary.total.count, summary.total.input, summary.total.cached, summary.total.output], [2, 120, 120, 20], "counted once, as two model requests");
      // A worker's turn: its calls carry the subagent flag like its own row.
      await r.send("agy-gemini-4-neon", { agentId: "agent-1", task: "calls" });
      const worker = r.records().filter((row) => row.kind === "messages").slice(0, 3);
      assert.ok(worker.every((row) => row.subagent === true));
      assert.equal(worker[0]!.agentCalls?.n, 2);
    });
  } finally {
    await r.stop();
  }
});

test("agy's calls appear in the log while the turn is still running", async () => {
  const r = await rig({ agy: agy() });
  try {
    await withCalls(r, async () => {
      const pending = r.send("agy-gemini-4-neon", { task: "calls live" });
      const deadline = Date.now() + 4_000;
      let seen: RequestRecord | undefined;
      while (!seen && Date.now() < deadline) {
        seen = r.records().find((row) => row.note === "agy call 1 (step 1)");
        if (!seen) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(seen, "the first call's row is there before the turn ends");
      assert.equal(r.records().some((row) => row.agentCalls !== undefined), false, "the turn's own row is not");
      fs.writeFileSync(path.join(state, "go"), "");
      const turn = await pending;
      assert.equal(turn.status, 200, turn.body);
      assert.ok(fs.readFileSync(path.join(state, "log.jsonl"), "utf8").includes('"live":true'), "agy waited for the test to see the row");
      assert.equal(r.records()[0]!.agentCalls?.n, 2);
    });
  } finally {
    await r.stop();
  }
});

test("a main turn whose request names no folder (a conversation rewound to its start, after a router restart) runs in the folder its own transcript names", async () => {
  const r = await rig({ agy: agy() });
  try {
    const session = "ce47a0fa-23dc-4a27-a65f-f2651be26437";
    const unknown = await r.send("agy-gemini-4-neon", { environment: "none", session });
    assert.equal(unknown.status, 400, "no transcript: refused, nothing runs");
    assert.match(unknown.body, /no working directory/);
    const project = path.join(r.home, ".claude", "projects", "-work");
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, `${session}.jsonl`), `${JSON.stringify({ type: "user", cwd: "/elsewhere-old", sessionId: session })}\n${JSON.stringify({ type: "assistant", cwd: r.work, sessionId: session })}\n`);
    const main = await r.send("agy-gemini-4-neon", { environment: "none", session, task: "tool" });
    assert.equal(main.status, 200, main.body);
    assert.equal(fs.readFileSync(path.join(r.work, "notes.txt"), "utf8"), "edited by agy\n", "agy ran in the transcript's latest folder");
  } finally {
    await r.stop();
  }
});

test("a subagent whose request names no folder runs in the folder its session's main requests named", async () => {
  // A client whose subagents' requests carry no environment block (Claude Code 2.1.339 sends one; this is the fallback).
  const r = await rig({ agy: agy() });
  try {
    const orphan = await r.send("agy-gemini-4-neon", { agentId: "agent-0", environment: "none" });
    assert.equal(orphan.status, 400, "no folder known yet: refused, nothing runs");
    assert.deepEqual(prompts(), []);
    const main = await r.send("agy-gemini-4-neon", { environment: "message" });
    assert.equal(main.status, 200, main.body);
    const worker = await r.send("agy-gemini-4-neon", { agentId: "agent-1", environment: "none", task: "tool" });
    assert.equal(worker.status, 200, worker.body);
    assert.equal(fs.readFileSync(path.join(r.work, "notes.txt"), "utf8"), "edited by agy\n", "the worker's agy ran in the session's folder");
  } finally {
    await r.stop();
  }
});

test("a worktree-isolated subagent runs in its worktree, not the session's folder; an unreadable worktree path is refused", async () => {
  // Claude Code 2.1.339 (recorded 2026-12-09): the subagent's block is a `system` message after the
  // deferred-tools notice, with the worktree as its folder and a line saying it is a worktree.
  const r = await rig({ agy: agy() });
  const worktree = fs.mkdtempSync(path.join(root, "worktree-"));
  const isolated = (dir: string | null) => [
    { role: "user", content: "[[ripple: agy-gemini-4-neon]]\ntool" },
    { role: "system", content: [{ type: "text", text: `The following deferred tools are now available via ToolSearch.\nEnterWorktree\n\n# Environment\nYou have been invoked in the following environment: \n${dir ? ` - Primary working directory: ${dir}\n` : ""} - This is a git worktree — an isolated copy of the repository. Run all commands from this directory.\n - Is a git repository: true` }] },
  ];
  try {
    const main = await r.send("agy-gemini-4-neon", { environment: "message" });
    assert.equal(main.status, 200, main.body);
    const worker = await r.send("agy-gemini-4-neon", { agentId: "agent-wt", environment: "none", messages: isolated(worktree) });
    assert.equal(worker.status, 200, worker.body);
    assert.equal(fs.readFileSync(path.join(worktree, "notes.txt"), "utf8"), "edited by agy\n");
    assert.equal(fs.existsSync(path.join(r.work, "notes.txt")), false, "the session's own checkout is untouched");
    const lost = await r.send("agy-gemini-4-neon", { agentId: "agent-wt2", environment: "none", messages: isolated(null) });
    assert.equal(lost.status, 400);
    assert.match(lost.body, /isolated worktree, but its path could not be read/);
    assert.equal(fs.existsSync(path.join(r.work, "notes.txt")), false);
  } finally {
    await r.stop();
  }
});

test("a worker notification counts as read when a request carries it to the session's model, on a Claude route too; the engine queuing it is not that (red-team round 2, 2026-12-11)", async () => {
  const up = await fallbackServer();
  const r = await rig({ compat: { type: "anthropic-compatible", url: `http://127.0.0.1:${up.port}`, models: [{ id: "m2" }] } }, { claude: { provider: "compat", model: "m2" } });
  const bridge = r.proxy.workerBridge;
  try {
    const { jobId } = bridge.start("s-n", { description: "Audit", task: "x" }, bridge.sessionSignal("s-n"));
    bridge.poll("s-n");
    bridge.claim(jobId, "s-n");
    bridge.complete(jobId, "s-n", { ok: true, status: "completed", text: "fine" });
    const offered = bridge.poll("s-n", [], new Map(), new Map(), []).deliver!;
    // The engine queued the mod's submit; the person's Esc dropped it before it ran: offered again.
    bridge.queued("s-n", [jobId]);
    assert.deepEqual(bridge.poll("s-n", [], new Map(), new Map(), [jobId]).queued, [jobId]);
    assert.ok(bridge.poll("s-n", [], new Map(), new Map(), []).deliver, "no longer held: offered again");
    // This time it ran, on a Claude model: its request reached the router.
    const wire = `The ripple plugin sent a message:\n${offered.text}\n\nThis is how Claude Code surfaces a prompt a plugin submits between turns — it starts this turn in the user's place. Address the message above.`;
    const sent = await r.send("claude", { session: "s-n", messages: [{ role: "user", content: [{ type: "text", text: wire }] }] });
    assert.equal(sent.status, 200, sent.body);
    const after = bridge.poll("s-n", [], new Map(), new Map(), [jobId]);
    assert.deepEqual(after.queued, [], "read: the mod lets it go");
    assert.equal(after.deliver, undefined);
    assert.equal(bridge.poll("s-n", [], new Map(), new Map(), []).deliver, undefined, "never offered again");
  } finally {
    await r.stop();
    up.close();
  }
});

test("a worker notification whose request no model took is not read: a failed upstream or agy failing before it took the prompt leaves it offerable (red-team round 3, 2026-12-11)", async () => {
  let failing = true;
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (failing) res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "api_error", message: "upstream broke" } }));
      else res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "msg_x", type: "message", role: "assistant", model: "m2", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  upstreams.add(upstream);
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as net.AddressInfo).port;
  const r = await rig({ compat: { type: "anthropic-compatible", url: `http://127.0.0.1:${port}`, models: [{ id: "m2" }] }, agy: agy() }, { claude: { provider: "compat", model: "m2" } });
  const bridge = r.proxy.workerBridge;
  const wire = (text: string) => `The ripple plugin sent a message:\n${text}\n\nThis is how Claude Code surfaces a prompt a plugin submits between turns — it starts this turn in the user's place. Address the message above.`;
  try {
    const { jobId } = bridge.start("s-f", { description: "Audit", task: "x" }, bridge.sessionSignal("s-f"));
    bridge.poll("s-f");
    bridge.claim(jobId, "s-f");
    bridge.complete(jobId, "s-f", { ok: true, status: "completed", text: "fine" });
    const offered = bridge.poll("s-f", [], new Map(), new Map(), []).deliver!;
    bridge.queued("s-f", [jobId]);
    // On Claude, the upstream refuses it: no model had it, the mod keeps it held.
    const refused = await r.send("claude", { session: "s-f", messages: [{ role: "user", content: [{ type: "text", text: wire(offered.text) }] }] });
    assert.equal(refused.status, 500, refused.body);
    assert.deepEqual(bridge.poll("s-f", [], new Map(), new Map(), [jobId]).queued, [jobId], "not read: still held");
    // On agy, which fails before it took the prompt in (sign-in): not read either.
    process.env.RIPPLE_TEST_AGY_REQUIRE_LOGIN = "1";
    try {
      const failed = await r.send("agy-gemini-4-neon", { session: "s-f", messages: [{ role: "user", content: [{ type: "text", text: wire(offered.text) }] }] });
      assert.notEqual(failed.status, 200, failed.body);
    } finally {
      delete process.env.RIPPLE_TEST_AGY_REQUIRE_LOGIN;
    }
    assert.deepEqual(bridge.poll("s-f", [], new Map(), new Map(), [jobId]).queued, [jobId], "not read: still held");
    // The mod lets it go (idle grace): offered again, and read once a model answers it.
    const again = bridge.poll("s-f", [], new Map(), new Map(), []).deliver!;
    assert.ok(again, "offered again");
    failing = false;
    const ok = await r.send("claude", { session: "s-f", messages: [{ role: "user", content: [{ type: "text", text: wire(again.text) }] }] });
    assert.equal(ok.status, 200, ok.body);
    assert.deepEqual(bridge.poll("s-f", [], new Map(), new Map(), [jobId]).queued, [], "read");
    assert.equal(bridge.poll("s-f", [], new Map(), new Map(), []).deliver, undefined);
  } finally {
    await r.stop();
    upstream.close();
  }
});

test("Claude Code's side requests are declined unwritten: the slot's fallback answers, and agy never runs", async () => {
  const up = await fallbackServer();
  const r = await rig(
    { agy: agy(), compat: { type: "anthropic-compatible", url: `http://127.0.0.1:${up.port}`, models: [{ id: "m2" }] } },
    { fast: { provider: "agy", model: "agy-gemini-4-neon", fallbacks: [{ provider: "compat", model: "m2" }] } },
  );
  try {
    const title = await r.send("fast", { requestClass: "auxiliary", tools: false });
    assert.equal(title.status, 200);
    assert.match(title.body, /from fallback/);
    assert.equal(up.calls(), 1);
    assert.deepEqual(prompts(), []);
    const alone = await rig({ agy: agy() });
    try {
      const refused = await alone.send("agy-gemini-4-neon", { requestClass: "side_reply" });
      assert.equal(refused.status, 400);
      assert.match(refused.body, /not a completion model/);
      assert.equal(alone.records().find((row) => row.kind === "messages")?.refusal, "unroutable");
    } finally {
      await alone.stop();
    }
  } finally {
    await r.stop();
    up.close();
  }
});

test("Claude Code's title request for a session agy has named is answered with agy's own title; agy is not asked again", async () => {
  const r = await rig({ agy: agy() });
  const titleSystem = "You are naming a coding session so the user can pick it out of a long list of sessions. Return JSON with a single \"title\" field.";
  try {
    // The title request arrives while the first turn runs, before agy has named the session: it waits for agy's title.
    const turn = r.send("agy-gemini-4-neon", { task: "titled slow" });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const title = await r.send("agy-gemini-4-neon", { requestClass: "auxiliary", tools: false, system: titleSystem, messages: [{ role: "user", content: "<session>titled slow</session>" }] });
    assert.equal(title.status, 200, title.body);
    assert.deepEqual(JSON.parse((JSON.parse(title.body) as { content: { text: string }[] }).content[0]!.text), { title: "Login bug in auth.ts" });
    assert.equal((await turn).status, 200);
    // Later, the title is known at once.
    const again = await r.send("agy-gemini-4-neon", { requestClass: "auxiliary", tools: false, system: titleSystem, messages: [{ role: "user", content: "<session>more</session>" }] });
    assert.match(again.body, /Login bug in auth\.ts/);
    assert.deepEqual(prompts(), ["titled slow"], "agy was asked only for the turn");
    assert.ok(r.records().some((row) => row.note?.includes("Antigravity's own title")));
    // A session agy never named keeps today's path (no slot here: the side request's 400).
    const unnamed = await r.send("agy-gemini-4-neon", { session: "s-unnamed", requestClass: "auxiliary", tools: false, system: titleSystem, messages: [{ role: "user", content: "<session>x</session>" }] });
    assert.equal(unnamed.status, 400);
  } finally {
    await r.stop();
  }
});

test("the proxy knows which agy turns are running, main and worker alike, for a graceful restart to wait for", async () => {
  const r = await rig({ agy: agy() });
  try {
    assert.deepEqual(r.proxy.agyTurns(), []);
    const main = r.send("agy-gemini-4-neon", { task: "titled slow" });
    const worker = r.send("agy-gemini-4-neon", { task: "titled slow", agentId: "agent-1" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(r.proxy.agyTurns().map((t) => [t.kind, t.session, t.provider]).sort(), [["main", "s1", "agy"], ["worker", "s1", "agy"]]);
    await Promise.all([main, worker]);
    assert.deepEqual(r.proxy.agyTurns(), [], "gone when they end");
  } finally {
    await r.stop();
  }
});

test("a side request on the agent's own model with no fallback goes to the small/fast slot's model as a fallback, not an error", async () => {
  // Claude Code asks the session's model for titles, suggestions and summaries after each turn
  // (class side_reply / auxiliary). With a slot chosen, the slot answers them; agy never runs.
  const up = await fallbackServer();
  const providers = { agy: agy(), compat: { type: "anthropic-compatible" as const, url: `http://127.0.0.1:${up.port}`, models: [{ id: "m2" }] } };
  const r = await rig(providers, {}, { smallFast: "m2" });
  try {
    for (const requestClass of ["side_reply", "auxiliary"]) {
      const side = await r.send("agy-gemini-4-neon", { requestClass, tools: false, task: "Suggest a title." });
      assert.equal(side.status, 200, side.body);
      assert.match(side.body, /from fallback/);
    }
    assert.equal(up.calls(), 2);
    assert.deepEqual(prompts(), [], "agy never ran for a side request");
    const rows = r.records().filter((row) => row.kind === "messages");
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.provider, "compat");
      assert.equal(row.target, "m2");
      assert.equal(row.source, "agy-gemini-4-neon");
      assert.equal(row.ok, true, "a fallback, not a failure");
      assert.equal(row.refusal, undefined);
      assert.match(row.note ?? "", /side request declined by the Antigravity agent; small\/fast slot compat\/m2/);
    }
    // The session's own turn still runs on the agent.
    const turn = await r.send("agy-gemini-4-neon");
    assert.equal(turn.status, 200, turn.body);
    assert.deepEqual(prompts(), ["Do the task."]);
    assert.equal(up.calls(), 2);
  } finally {
    await r.stop();
  }
  // A slot that is an Antigravity agent model declines these too: the 400 stays, nothing runs.
  const self = await rig({ agy: agy() }, {}, { smallFast: "agy-gemini-4-neon" });
  try {
    const refused = await self.send("agy-gemini-4-neon", { requestClass: "side_reply" });
    assert.equal(refused.status, 400);
    assert.match(refused.body, /not a completion model/);
    assert.deepEqual(prompts(), ["Do the task."], "only the earlier session turn ever reached agy");
  } finally {
    await self.stop();
    up.close();
  }
});

test("a Claude pool small/fast slot with every account cooling or paused is not used: the side request keeps its 400", async () => {
  const claude = { type: "anthropic" as const, auth: "claude-code" as const, accountPool: true, models: [{ id: "claude-sonnet-5-5" }] };
  const grant = (n: string) => ({ accessToken: `${n}-token`, refreshToken: `${n}-refresh`, expiresAt: Date.now() + 3_600_000, accountId: `${n}-uuid`, email: `${n}@example.test` });
  const ask = (r: Rig) => r.send("agy-gemini-4-neon", { requestClass: "side_reply", tools: false, task: "Suggest a title." });
  const refused = (res: Sent, r: Rig) => {
    assert.equal(res.status, 400, res.body);
    assert.match(res.body, /not a completion model/);
    const row = r.records().find((x) => x.kind === "messages")!;
    assert.equal(row.refusal, "unroutable");
    assert.notEqual(row.provider, "claude", "nothing was sent to the Claude pool");
  };
  // Every account cooling after a quota answer.
  const cooling = await rig({ agy: agy(), claude }, {}, { smallFast: "claude-sonnet-5-5" }, true);
  try {
    saveClaudeOAuthAccount(cooling.home, grant("a"));
    saveClaudeOAuthAccount(cooling.home, grant("b"));
    const pool = (cooling.proxy as unknown as { pool: { hasUsable: (p: string, c: unknown[]) => boolean; penalise: (p: string, id: string, status: number, retryAfterMs?: number) => unknown } }).pool;
    const accounts = (cooling.proxy as unknown as { claudeAccounts: { peekCredentials: () => { id: string }[] } }).claudeAccounts.peekCredentials();
    assert.equal(accounts.length, 2);
    // The pool learns the accounts' owners on first sight, as it has long before a quota answer arrives.
    assert.equal(pool.hasUsable("claude", accounts), true);
    for (const { id } of accounts) pool.penalise("claude", id, 429, 3_600_000);
    assert.equal(pool.hasUsable("claude", accounts), false);
    refused(await ask(cooling), cooling);
  } finally {
    await cooling.stop();
  }
  // Every account paused: not a 401.
  const paused = await rig({ agy: agy(), claude }, {}, { smallFast: "claude-sonnet-5-5" }, true);
  try {
    for (const n of ["c", "d"]) updateClaudeAccount(paused.home, saveClaudeOAuthAccount(paused.home, grant(n)).id, { paused: true });
    refused(await ask(paused), paused);
  } finally {
    await paused.stop();
  }
});

test("Claude Code's model check before a switch (max_tokens 1, one message, no tools) is answered by the router; agy never runs", async () => {
  const r = await rig({ agy: agy() });
  try {
    const check = await r.send("agy-gemini-4-neon", { requestClass: "auxiliary", tools: false, maxTokens: 1, messages: [{ role: "user", content: [{ type: "text", text: "." }] }] });
    assert.equal(check.status, 200);
    const body = JSON.parse(check.body) as { type: string; stop_reason: string; content: { type: string; text: string }[] };
    assert.equal(body.type, "message");
    assert.equal(body.stop_reason, "max_tokens");
    assert.equal(body.content[0]?.type, "text");
    assert.deepEqual(prompts(), [], "agy is not started for a one-token check");
    const row = r.records().find((x) => x.kind === "messages")!;
    assert.equal(row.status, 200);
    assert.equal(row.upstreamCalled, false);
    // A one-message side request asking for more than one token is still declined.
    const side = await r.send("agy-gemini-4-neon", { requestClass: "auxiliary", tools: false });
    assert.equal(side.status, 400);
  } finally {
    await r.stop();
  }
});

test("quota spent before agy acted: the turn goes to the route's fallback before anything is written", async () => {
  const up = await fallbackServer();
  const r = await rig(
    { agy: agy(), compat: { type: "anthropic-compatible", url: `http://127.0.0.1:${up.port}`, models: [{ id: "m2" }] } },
    { gem: { provider: "agy", model: "agy-gemini-4-neon", fallbacks: [{ provider: "compat", model: "m2" }] } },
  );
  try {
    const served = await r.send("gem", { agentId: "agent-2", task: "quota" });
    assert.equal(served.status, 200);
    assert.match(served.body, /from fallback/);
    const row = r.records().find((x) => x.kind === "messages")!;
    assert.equal(row.provider, "compat");
    assert.match(row.note ?? "", /agy quota exhausted; fallback agy\/agy-gemini-4-neon → compat\/m2/);
  } finally {
    await r.stop();
    up.close();
  }
});

test("a turn on which agy had started a tool is never handed to the fallback, and Claude Code is told not to retry it", async () => {
  const up = await fallbackServer();
  const r = await rig(
    { agy: agy(), compat: { type: "anthropic-compatible", url: `http://127.0.0.1:${up.port}`, models: [{ id: "m2" }] } },
    { gem: { provider: "agy", model: "agy-gemini-4-neon", fallbacks: [{ provider: "compat", model: "m2" }] } },
  );
  try {
    const served = await r.send("gem", { agentId: "agent-3", task: "tool then quota" });
    assert.equal(served.status, 429);
    assert.match(served.head, /^x-should-retry: false$/im);
    assert.match(served.body, /may have partly run/);
    assert.equal(up.calls(), 0, "the same instruction did not run on the next rung");
  } finally {
    await r.stop();
    up.close();
  }
});

test("one model's spent quota rests that model only; the connection's other models keep answering", async () => {
  const up = await fallbackServer();
  const r = await rig(
    { agy: agy([{ id: "agy-claude-opus-5-5" }, { id: "agy-gemini-4-neon" }]), compat: { type: "anthropic-compatible", url: `http://127.0.0.1:${up.port}`, models: [{ id: "m2" }] } },
    {
      opus: { provider: "agy", model: "agy-claude-opus-5-5", fallbacks: [{ provider: "compat", model: "m2" }] },
      gem: { provider: "agy", model: "agy-gemini-4-neon", fallbacks: [{ provider: "compat", model: "m2" }] },
    },
  );
  try {
    const first = await r.send("opus", { agentId: "agent-4", task: "model quota" });
    assert.match(first.body, /from fallback/);
    const before = prompts().length;
    const again = await r.send("opus", { agentId: "agent-5", task: "model quota" });
    assert.match(again.body, /from fallback/);
    assert.equal(prompts().length, before, "the rested model was not asked again");
    const other = await r.send("gem", { agentId: "agent-6" });
    assert.equal(other.status, 200);
    assert.equal(info(other.body).model, "gemini-4-neon");
    assert.equal(up.calls(), 2);
  } finally {
    await r.stop();
    up.close();
  }
});

test("agy's give-up notice rests nothing: a sibling model of the same connection on the ladder answers", async () => {
  const r = await rig(
    { agy: agy([{ id: "agy-gemini-4-neon" }, { id: "agy-gemini-4-hydrogen" }]) },
    { gem: { provider: "agy", model: "agy-gemini-4-neon", fallbacks: [{ provider: "agy", model: "agy-gemini-4-hydrogen" }] } },
  );
  try {
    const served = await r.send("gem", { agentId: "agent-7", task: "neon gives up" });
    assert.equal(served.status, 200, served.body);
    assert.equal(info(served.body).model, "gemini-4-hydrogen");
    assert.match(r.records().find((x) => x.kind === "messages")!.note ?? "", /gave up.*fallback agy\/agy-gemini-4-neon → agy\/agy-gemini-4-hydrogen/);
  } finally {
    await r.stop();
  }
});

test("another model's tool loop that lands on the agent is declined unwritten, so the ladder's next rung takes it", async () => {
  const up = await fallbackServer();
  const r = await rig(
    { agy: agy(), compat: { type: "anthropic-compatible", url: `http://127.0.0.1:${up.port}`, models: [{ id: "m2" }] } },
    { gem: { provider: "agy", model: "agy-gemini-4-neon", fallbacks: [{ provider: "compat", model: "m2" }] } },
  );
  try {
    const loop = [
      { role: "user", content: "[[ripple: gem]]\nRead /x." },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/x" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "file text" }] },
    ];
    const served = await r.send("gem", { agentId: "agent-8", messages: loop });
    assert.equal(served.status, 200);
    assert.match(served.body, /from fallback/);
    assert.deepEqual(prompts(), [], "agy never ran for a tool result");
  } finally {
    await r.stop();
    up.close();
  }
});

test("the retired Google ACP route sends nothing to agy: declined unwritten for the fallback, else refused (R7)", async () => {
  // The legacy fixture on PATH would answer the old route; it must never be started.
  const legacy = fs.mkdtempSync(path.join(root, "legacy-bin-"));
  const marker = path.join(legacy, "started");
  fs.writeFileSync(path.join(legacy, "agy"), `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 1\n`, { mode: 0o700 });
  const savedPath = process.env.PATH;
  process.env.PATH = `${legacy}${path.delimiter}${savedPath}`;
  const up = await fallbackServer();
  const r = await rig(
    { google: { type: "google", auth: "antigravity-acp", models: [{ id: "gemini-acp" }] }, compat: { type: "anthropic-compatible", url: `http://127.0.0.1:${up.port}`, models: [{ id: "m2" }] } },
    { gem: { provider: "google", model: "gemini-acp", fallbacks: [{ provider: "compat", model: "m2" }] } },
  );
  try {
    const served = await r.send("gem", { agentId: "agent-9" });
    assert.equal(served.status, 200);
    assert.match(served.body, /from fallback/);
    const alone = await rig({ google: { type: "google", auth: "antigravity-acp", models: [{ id: "gemini-acp" }] } });
    try {
      const refused = await alone.send("gemini-acp");
      assert.equal(refused.status, 400);
      assert.match(refused.body, /Antigravity CLI \(ACP\) is retired: Google refuses Claude Code's prompt there\. Use the Antigravity agent connection\./);
    } finally {
      await alone.stop();
    }
    assert.equal(fs.existsSync(marker), false, "agy was never started for the old route");
  } finally {
    process.env.PATH = savedPath;
    await r.stop();
    up.close();
  }
});
