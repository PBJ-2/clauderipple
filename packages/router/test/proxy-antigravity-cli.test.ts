// The Antigravity CLI delegate through the real proxy, the way Claude Code reaches it: only a
// subagent's turn runs an agy task; the main session is refused; a provider that cannot take the task
// (quota spent) hands the turn to the route's fallback before anything is written.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";

import { CertStore } from "../src/certs.ts";
import { DEFAULTS, type Config } from "../src/config.ts";
import { UpstreamHealth } from "../src/health.ts";
import { Logger } from "../src/log.ts";
import { Proxy } from "../src/proxy.ts";
import { RequestLog, type RequestRecord } from "../src/requestlog.ts";
import { createCa } from "../src/x509.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cr-agy-proxy-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

function fakeAgy(name: string, body: string): { cli: string; calls: string } {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  const calls = path.join(dir, "calls.jsonl");
  fs.writeFileSync(path.join(dir, "agy.mjs"), [
    'import fs from "node:fs";',
    `fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
    "const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');",
    body,
  ].join("\n"));
  const cli = path.join(dir, "agy");
  fs.writeFileSync(cli, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(dir, "agy.mjs"))} "$@"\n`, { mode: 0o755 });
  return { cli, calls };
}

type Rig = { send: (model: string, agentId?: string, after?: unknown[]) => Promise<{ status: number; body: string; head: string }>; records: () => RequestRecord[]; stop: () => void };

async function rig(providers: Config["providers"], routes: Config["routes"] = {}): Promise<Rig> {
  const home = fs.mkdtempSync(path.join(root, "home-"));
  const work = fs.mkdtempSync(path.join(root, "work-"));
  const ca = createCa({ cn: "clauderipple test" });
  fs.writeFileSync(path.join(home, "ca.pem"), ca.certPem);
  fs.writeFileSync(path.join(home, "ca.key"), ca.keyPem);
  const proxyPort = await freePort();
  const cfg: Config = { ...DEFAULTS, listen: { host: "127.0.0.1", port: proxyPort }, providers, routes, direct: [], aliases: {} };
  const requests = new RequestLog(path.join(home, "requests.jsonl"));
  const proxy = new Proxy({
    config: () => cfg,
    log: new Logger(path.join(home, "router.log"), 1e6, 1, false),
    certs: new CertStore(home),
    health: new UpstreamHealth(() => 100, () => {}),
    home,
    requests,
    agentDir: path.join(home, "agents"),
  });
  await proxy.listen();
  /** `after`: messages that follow the brief, for a conversation already under way. */
  const send = async (model: string, agentId?: string, after: unknown[] = []): Promise<{ status: number; body: string; head: string }> => {
    const sock = net.connect(proxyPort, "127.0.0.1");
    await new Promise<void>((r) => sock.once("connect", () => r()));
    sock.write("CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n");
    await new Promise<void>((r) => sock.once("data", () => r()));
    const secure = tls.connect({ socket: sock, servername: "api.anthropic.com", ca: ca.certPem });
    await new Promise<void>((r) => secure.once("secureConnect", () => r()));
    const body = JSON.stringify({
      model, max_tokens: 100,
      system: [{ type: "text", text: `You are Claude Code.\n - Primary working directory: ${work}` }],
      messages: [{ role: "user", content: `[[ripple: ${model}]]\nDo the task.` }, ...after],
    });
    secure.write(`POST /v1/messages HTTP/1.1\r\nHost: api.anthropic.com\r\ncontent-type: application/json\r\nconnection: close\r\nx-claude-code-session-id: s1\r\n${agentId ? `x-claude-code-agent-id: ${agentId}\r\n` : ""}content-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    const chunks: Buffer[] = [];
    secure.on("data", (d: Buffer) => chunks.push(d));
    await new Promise<void>((r) => { secure.once("end", () => r()); secure.once("close", () => r()); });
    const text = Buffer.concat(chunks).toString("utf8");
    const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0);
    const split = text.indexOf("\r\n\r\n");
    return { status, body: split >= 0 ? text.slice(split + 4) : "", head: split >= 0 ? text.slice(0, split) : text };
  };
  return { send, records: () => requests.list(20), stop: () => proxy.close() };
}

const SUCCESS = `out({ type: "init", conversation_id: "conv-p" }); out({ type: "result", conversation_id: "conv-p", status: "SUCCESS", response: "Report from Antigravity." });`;

test("a subagent's turn runs an agy task; the main session's turn is refused without running one", async () => {
  const fake = fakeAgy("ok", SUCCESS);
  const r = await rig({ agy: { type: "antigravity-cli", cli: fake.cli, models: [{ id: "agy-gemini-4-hydrogen", effortLevels: ["low", "high"] }] } });
  try {
    const main = await r.send("agy-gemini-4-hydrogen");
    assert.equal(main.status, 400);
    assert.match(main.body, /runs worker tasks only/);
    assert.equal(fs.existsSync(fake.calls), false, "nothing ran for the main session");
    const worker = await r.send("agy-gemini-4-hydrogen", "agent-1");
    assert.equal(worker.status, 200);
    assert.match(worker.body, /Report from Antigravity\./);
    assert.match(worker.body, /"stop_reason":"end_turn"/);
    const args = JSON.parse(fs.readFileSync(fake.calls, "utf8").trim()) as string[];
    assert.deepEqual(args.slice(-2), ["-p", "Do the task."]);
    assert.equal(args[args.indexOf("--model") + 1], "gemini-4-hydrogen-high", "agy is handed its own id, without the agy- prefix");
    const rows = r.records().filter((row) => row.kind === "messages");
    assert.ok(rows.some((row) => row.provider === "agy" && row.ok && row.subagent));
  } finally {
    r.stop();
  }
});

test("quota spent: the turn goes to the route's fallback before anything is written", async () => {
  const fake = fakeAgy("quota", `process.stderr.write("You have exhausted your quota on this model.\\n"); process.exit(3);`);
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "msg_x", type: "message", role: "assistant", model: "m2", content: [{ type: "text", text: "from fallback" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } })));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as net.AddressInfo).port;
  const r = await rig(
    { agy: { type: "antigravity-cli", cli: fake.cli, models: [{ id: "agy-gemini-4-hydrogen" }] }, compat: { type: "anthropic-compatible", url: `http://127.0.0.1:${port}`, models: [{ id: "m2" }] } },
    { gem: { provider: "agy", model: "agy-gemini-4-hydrogen", fallbacks: [{ provider: "compat", model: "m2" }] } },
  );
  try {
    const served = await r.send("gem", "agent-2");
    assert.equal(served.status, 200);
    assert.match(served.body, /from fallback/);
    const row = r.records().find((x) => x.kind === "messages")!;
    assert.equal(row.provider, "compat");
    assert.match(row.note ?? "", /agy model quota exhausted; fallback agy\/agy-gemini-4-hydrogen → compat\/m2/);
  } finally {
    r.stop();
    upstream.close();
  }
});

test("a task agy had started is never handed to the fallback, and Claude Code is told not to retry it", async () => {
  const fake = fakeAgy("started", `out({ event: "init", conversation_id: "conv-r" }); out({ event: "step_update", step_update: { conversation_id: "conv-r", step_index: 1, step_type: "tool_call" } }); process.stderr.write("429 RESOURCE_EXHAUSTED rate limit\\n"); process.exit(3);`);
  let fallbackCalls = 0;
  const upstream = http.createServer((req, res) => {
    fallbackCalls++;
    req.resume();
    req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "msg_x", type: "message", role: "assistant", model: "m2", content: [{ type: "text", text: "from fallback" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } })));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as net.AddressInfo).port;
  const r = await rig(
    { agy: { type: "antigravity-cli", cli: fake.cli, models: [{ id: "agy-gemini-4-hydrogen" }] }, compat: { type: "anthropic-compatible", url: `http://127.0.0.1:${port}`, models: [{ id: "m2" }] } },
    { gem: { provider: "agy", model: "agy-gemini-4-hydrogen", fallbacks: [{ provider: "compat", model: "m2" }] } },
  );
  try {
    const served = await r.send("gem", "agent-3");
    assert.equal(served.status, 429);
    assert.match(served.head, /^x-should-retry: false$/im);
    assert.match(served.body, /may have partly run/);
    assert.equal(fallbackCalls, 0, "the same instruction did not run on the next rung");
  } finally {
    r.stop();
    upstream.close();
  }
});

test("one model's spent quota rests that model only; the connection's other models keep answering", async () => {
  const fake = fakeAgy("model-quota", `const m = process.argv[process.argv.indexOf("--model") + 1]; if (m === "claude-opus-5-5") { process.stderr.write("You have exhausted your quota on this model.\\n"); process.exit(3); } ${SUCCESS}`);
  let fallbackCalls = 0;
  const upstream = http.createServer((req, res) => {
    fallbackCalls++;
    req.resume();
    req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "msg_x", type: "message", role: "assistant", model: "m2", content: [{ type: "text", text: "from fallback" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } })));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as net.AddressInfo).port;
  const r = await rig(
    { agy: { type: "antigravity-cli", cli: fake.cli, models: [{ id: "agy-claude-opus-5-5" }, { id: "agy-gemini-4-hydrogen" }] }, compat: { type: "anthropic-compatible", url: `http://127.0.0.1:${port}`, models: [{ id: "m2" }] } },
    {
      opus: { provider: "agy", model: "agy-claude-opus-5-5", fallbacks: [{ provider: "compat", model: "m2" }] },
      gem: { provider: "agy", model: "agy-gemini-4-hydrogen", fallbacks: [{ provider: "compat", model: "m2" }] },
    },
  );
  try {
    const first = await r.send("opus", "agent-4");
    assert.match(first.body, /from fallback/);
    // The spent model is skipped without running agy again; the other model still runs on agy.
    const calls = () => fs.readFileSync(fake.calls, "utf8").trim().split("\n").length;
    const before = calls();
    const again = await r.send("opus", "agent-5");
    assert.match(again.body, /from fallback/);
    assert.equal(calls(), before, "the rested model was not asked again");
    // A slot whose fallback would take over from a rested connection still runs on agy.
    const other = await r.send("gem", "agent-6");
    assert.equal(other.status, 200);
    assert.match(other.body, /Report from Antigravity\./);
    assert.equal(fallbackCalls, 2);
  } finally {
    r.stop();
    upstream.close();
  }
});

test("another model's tool loop that lands on the delegate is declined unwritten, so the ladder's next rung takes it", async () => {
  const fake = fakeAgy("loop", SUCCESS);
  let fallbackCalls = 0;
  const upstream = http.createServer((req, res) => {
    fallbackCalls++;
    req.resume();
    req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "msg_x", type: "message", role: "assistant", model: "m2", content: [{ type: "text", text: "from fallback" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } })));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as net.AddressInfo).port;
  const r = await rig(
    { agy: { type: "antigravity-cli", cli: fake.cli, models: [{ id: "agy-gemini-4-hydrogen" }] }, compat: { type: "anthropic-compatible", url: `http://127.0.0.1:${port}`, models: [{ id: "m2" }] } },
    { gem: { provider: "agy", model: "agy-gemini-4-hydrogen", fallbacks: [{ provider: "compat", model: "m2" }] } },
  );
  try {
    const loop = [
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/x" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "file text" }] },
    ];
    const served = await r.send("gem", "agent-7", loop);
    assert.equal(served.status, 200);
    assert.match(served.body, /from fallback/);
    assert.equal(fallbackCalls, 1);
    assert.equal(fs.existsSync(fake.calls), false, "no agy task ran for a tool result");
    // With no rung left, the turn is answered with the reason, and the delegate's health is untouched.
    // (The ladder walk past an earlier refusal is the next test.)
    const alone = await rig({ agy: { type: "antigravity-cli", cli: fake.cli, models: [{ id: "agy-gemini-4-hydrogen" }] } });
    try {
      const refused = await alone.send("agy-gemini-4-hydrogen", "agent-8", loop);
      assert.equal(refused.status, 400);
      assert.match(refused.body, /cannot continue/);
    } finally {
      alone.stop();
    }
  } finally {
    r.stop();
    upstream.close();
  }
});

test("a delegate's decline after an earlier unwritten refusal still walks on to the ladder's next rung", { skip: process.platform === "win32", timeout: 20_000 }, async (t) => {
  // Google (the local ACP agent, whose quota is spent) → the agy delegate (which cannot take a tool
  // loop) → a compatible model. The refusal uses the request's one unwritten fallback; the decline
  // ran nothing, so it must not end the walk.
  const bin = fs.mkdtempSync(path.join(root, "acp-bin-"));
  fs.copyFileSync(fileURLToPath(new URL("./fixtures/agy-acp.mjs", import.meta.url)), path.join(bin, "agy"));
  fs.chmodSync(path.join(bin, "agy"), 0o700);
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
  t.after(() => { process.env.PATH = savedPath; });
  const fake = fakeAgy("walk", SUCCESS);
  let fallbackCalls = 0;
  const upstream = http.createServer((req, res) => {
    fallbackCalls++;
    req.resume();
    req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "msg_x", type: "message", role: "assistant", model: "m2", content: [{ type: "text", text: "from fallback" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } })));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as net.AddressInfo).port;
  const r = await rig(
    {
      google: { type: "google", auth: "antigravity-acp", models: [{ id: "gemini-acp" }] },
      agy: { type: "antigravity-cli", cli: fake.cli, models: [{ id: "agy-gemini-4-hydrogen" }] },
      compat: { type: "anthropic-compatible", url: `http://127.0.0.1:${port}`, models: [{ id: "m2" }] },
    },
    { gem: { provider: "google", model: "gemini-acp", fallbacks: [{ provider: "agy", model: "agy-gemini-4-hydrogen" }, { provider: "compat", model: "m2" }] } },
  );
  try {
    // The fake ACP agent reads its scenario from the prompt's last text: "quota" is a quota refusal.
    const loop = [
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/x" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "file text" }, { type: "text", text: "quota" }] },
    ];
    const served = await r.send("gem", "agent-9", loop);
    assert.equal(served.status, 200, served.body);
    assert.match(served.body, /from fallback/);
    assert.equal(fallbackCalls, 1);
    assert.equal(fs.existsSync(fake.calls), false, "no agy task ran for a tool result");
  } finally {
    await r.stop();
    upstream.close();
  }
});
