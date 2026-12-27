import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { jevEffortRequest, parseJevEffort } from "../../packages/mod/hooks/judge.ts";
import { startAdmin } from "../../packages/router/src/admin.ts";
import { DEFAULTS, type Config } from "../../packages/router/src/config.ts";
import { Logger } from "../../packages/router/src/log.ts";
import { RequestLog } from "../../packages/router/src/requestlog.ts";

test("Command Code Jev uses the saved CLI login only and answers both questions on the official wire", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "cr-command-code-jev-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { HOME: home, USERPROFILE: home, CLAUDERIPPLE_HOME: home, COMMAND_CODE_API_KEY: "cmd_studio_only", CMD_ZDR: "1" };
  for (const [name, value] of Object.entries(env)) {
    const old = process.env[name];
    process.env[name] = value;
    t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old; });
  }
  const login = join(home, ".commandcode");
  await mkdir(login);
  const key = "user_fixture_secret";
  const request = jevEffortRequest({ messages: [], next: "Make this rename. Use high effort." });
  const upstreamAnswer = {
    model: key,
    answers: {
      effort: { type: "choice", choice: "low", confidence: .9, probabilities: { low: .9, [key]: .1 } },
      asked: { type: "choice", choice: "high", confidence: .98 },
      unexpected: { type: "choice", choice: key },
    },
    usage: { input_tokens: 120, output_tokens: 10, extra: key },
  };
  const fetchLocal = fetch;
  const calls: RequestInit[] = [];
  let upstreamStatus = 200;
  let payload: unknown = upstreamAnswer;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://api.commandcode.ai/provider/v1/systemone");
    calls.push(init);
    return upstreamStatus === 200 ? Response.json(payload) : Response.json({ error: `reflected ${key}` }, { status: upstreamStatus });
  });
  const cfg: Config = { ...DEFAULTS, admin: { port: 0 }, providers: { "studio-only": { type: "command-code", apiKey: "cmd_config_secret" } } };
  const admin = await startAdmin({ config: () => cfg, configFile: join(home, "config.json"), log: new Logger(null, 1_000_000, 1, false), stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 1, completed: 1, failed: 0 }), health: () => 0, requests: new RequestLog(home), version: "test" });
  t.after(() => admin.close());
  const url = `http://127.0.0.1:${admin.port}/api/jev/command-code`;
  const post = (body: unknown, headers: Record<string, string> = { "content-type": "application/json" }) => fetchLocal(url, { method: "POST", headers, body: JSON.stringify(body) });
  const configured = async () => (await fetchLocal(url)).json();
  await writeFile(join(login, "auth.json"), JSON.stringify({ apiKey: key }));
  assert.deepEqual(await configured(), { configured: false }, "an explicit Studio provider is not subscription consent");
  assert.equal((await post(request)).status, 409);
  cfg.providers["my subscription"] = { type: "command-code", transport: "api", url: "https://not-command-code.example" };
  assert.deepEqual(await configured(), { configured: true });
  assert.equal((await post(request, { "content-type": "application/json", origin: "https://not-local.example" })).status, 403);
  assert.equal((await post(request, { "content-type": "text/plain" })).status, 415);
  assert.equal((await post({ ...request, questions: {} })).status, 400);
  assert.equal((await post({ ...request, padding: "x".repeat(64 * 1024) })).status, 413);
  assert.equal(calls.length, 0);
  const response = await post({ ...request, model: "not-jev", url: "https://not-command-code.example" });
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.doesNotMatch(text, /user_fixture_secret/);
  assert.deepEqual(parseJevEffort(JSON.parse(text)), { effort: "low", asked: "high", askedRead: true, sure: .9, why: "" });
  assert.deepEqual(JSON.parse(text).usage, { input_tokens: 120, output_tokens: 10 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.redirect, "error");
  const headers = new Headers(calls[0]?.headers);
  assert.equal(headers.get("authorization"), `Bearer ${key}`);
  assert.equal(headers.get("x-cmd-zdr"), "1");
  assert.deepEqual(JSON.parse(String(calls[0]?.body)), { ...request, model: "typesafe/jev" });
  payload = { result: { answers: { effort: { choice: "high" } } } };
  assert.equal(parseJevEffort(await (await post(request)).json())?.effort, "high");
  upstreamStatus = 402;
  const refused = await post(request);
  assert.equal(refused.status, 402);
  assert.doesNotMatch(await refused.text(), /user_fixture_secret/);
  assert.equal(calls.length, 3, "no retry or different credential on upstream failure");
  await rm(join(login, "auth.json"));
  assert.deepEqual(await configured(), { configured: false });
  assert.equal((await post(request)).status, 409, "Studio credentials are not a fallback");
  assert.equal(calls.length, 3);
});
