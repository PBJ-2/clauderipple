import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { CommandCodeUsage, commandCodeWindowsFromBody, planCredits } from "../src/providers/command-code/usage.ts";
import { commandCodeReady } from "../src/providers/command-code/index.ts";
import { startAdmin } from "../src/admin.ts";
import { DEFAULTS, type Config } from "../src/config.ts";
import { Logger } from "../src/log.ts";
import { RequestLog } from "../src/requestlog.ts";

const FIVE_RESET = 1795962047786;
const WEEK_RESET = 1796408758204;
const credits = (over: Record<string, unknown> = {}) => ({
  credits: { belowThreshold: false, creditThreshold: 0, monthlyCredits: 6.6, purchasedCredits: 0, freeCredits: 0, ...over },
  windowLimits: {
    limited: true, exceeded: null,
    fiveHour: { used: 0.75, cap: 3, exceeded: false, resetAt: FIVE_RESET },
    weekly: { used: 6.2, cap: 6, exceeded: true, resetAt: WEEK_RESET },
  },
});
const subscription = { success: true, data: { status: "active", planId: "individual-go-v1", currentPeriodStart: "2026-11-19T09:35:24.000Z", currentPeriodEnd: "2026-12-19T09:35:24.000Z" } };

test("Command Code usage: five-hour, weekly and monthly windows from credits and the plan", () => {
  const windows = commandCodeWindowsFromBody({ credits: credits(), subscription })!;
  assert.deepEqual(windows.map((w) => w.kind), ["five_hour", "seven_day", "window"]);
  assert.equal(windows[0]!.used_percent, 25);
  assert.equal(windows[0]!.reset_at, Math.round(FIVE_RESET / 1000));
  assert.equal(windows[0]!.window_minutes, 300);
  // Over its cap and flagged exceeded: spent.
  assert.ok(windows[1]!.used_percent >= 100);
  // Go is $10 a month and 6.60 is left: 34 % used, reset at the period's end.
  assert.ok(Math.abs(windows[2]!.used_percent - 34) < 1e-9);
  assert.equal(windows[2]!.reset_at, Math.round(Date.parse("2026-12-19T09:35:24.000Z") / 1000));
  assert.equal(windows[2]!.window_minutes, 30 * 24 * 60);
});

test("Command Code usage: purchased credits keep a used-up month from reading as spent", () => {
  const spent = commandCodeWindowsFromBody({ credits: credits({ monthlyCredits: 0 }), subscription })!;
  assert.equal(spent.at(-1)!.used_percent, 100);
  assert.equal(spent.at(-1)!.has_credits, undefined);
  const topped = commandCodeWindowsFromBody({ credits: credits({ monthlyCredits: 0, purchasedCredits: 5 }), subscription })!;
  assert.equal(topped.at(-1)!.used_percent, 100);
  assert.equal(topped.at(-1)!.has_credits, true);
});

test("Command Code usage: without the plan the monthly window is left out; nothing readable is null", () => {
  assert.deepEqual(commandCodeWindowsFromBody({ credits: credits(), subscription: null })!.map((w) => w.kind), ["five_hour", "seven_day"]);
  assert.deepEqual(commandCodeWindowsFromBody({ credits: { ...credits(), windowLimits: { limited: false } }, subscription })!.map((w) => w.kind), ["window"]);
  assert.equal(commandCodeWindowsFromBody({ credits: { credits: {} }, subscription: null }), null);
  assert.equal(commandCodeWindowsFromBody({ nope: true }), null);
});

test("Command Code usage: plan credits match a versioned id to its base", () => {
  assert.equal(planCredits("individual-go-v1"), 10);
  assert.equal(planCredits("individual-max-v3"), 150);
  assert.equal(planCredits("individual-pro-v1"), 80);
  assert.equal(planCredits("enterprise"), undefined);
});

async function home(t: TestContext, key = true): Promise<string> {
  const saved = process.env.COMMAND_CODE_API_KEY;
  delete process.env.COMMAND_CODE_API_KEY;
  t.after(() => { if (saved !== undefined) process.env.COMMAND_CODE_API_KEY = saved; });
  const dir = await mkdtemp(join(tmpdir(), "clauderipple-command-code-usage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  if (key) await writeFile(join(dir, "auth.json"), JSON.stringify({ apiKey: "user_test_key" }));
  return dir;
}

test("Command Code usage: reads both routes with the saved key, and keeps the last reading when credits fail", async (t) => {
  const calls: { url: string; auth: string | null }[] = [];
  let failCredits = false;
  let now = 0;
  const usage = new CommandCodeUsage({
    home: await home(t), now: () => now, ttlMs: 1000,
    fetch: async (url, init) => {
      calls.push({ url, auth: new Headers(init?.headers).get("authorization") });
      if (url.endsWith("/alpha/billing/credits")) return failCredits ? new Response("no", { status: 502 }) : Response.json(credits());
      return Response.json(subscription);
    },
  });
  const first = await usage.windows("command-code", "https://cc.test/");
  assert.equal(first.length, 3);
  assert.deepEqual(calls.map((c) => c.url).sort(), ["https://cc.test/alpha/billing/credits", "https://cc.test/alpha/billing/subscriptions"]);
  assert.ok(calls.every((c) => c.auth === "Bearer user_test_key"));
  // Inside the TTL: no new request.
  await usage.windows("command-code", "https://cc.test/");
  assert.equal(calls.length, 2);
  failCredits = true;
  now = 5000;
  const kept = await usage.windows("command-code", "https://cc.test/");
  assert.deepEqual(kept.map((w) => w.kind), first.map((w) => w.kind));
});

test("Command Code usage: no saved key reads nothing", async (t) => {
  let called = false;
  const usage = new CommandCodeUsage({ home: await home(t, false), fetch: async () => { called = true; return Response.json({}); } });
  assert.deepEqual(await usage.windows("command-code"), []);
  assert.equal(called, false);
});

test("Command Code usage: a key that cannot be a header value is never sent", async (t) => {
  let called = false;
  const saved = process.env.COMMAND_CODE_API_KEY;
  t.after(() => { if (saved === undefined) delete process.env.COMMAND_CODE_API_KEY; else process.env.COMMAND_CODE_API_KEY = saved; });
  const usage = new CommandCodeUsage({ home: await home(t, false), fetch: async () => { called = true; return Response.json({}); } });
  process.env.COMMAND_CODE_API_KEY = "user_secret_head\nuser_secret_tail";
  assert.deepEqual(await usage.windows("command-code", { type: "command-code", transport: "api" }), []);
  assert.equal(called, false);
});

test("Command Code usage & admin: honors limits: false, strips internal has_credits, keeps credit-backed providers usable, and localizes probe codes", async (t) => {
  const saved = process.env.COMMAND_CODE_API_KEY;
  delete process.env.COMMAND_CODE_API_KEY;
  t.after(() => { if (saved !== undefined) process.env.COMMAND_CODE_API_KEY = saved; });

  let usageCalls = 0;
  const cfg: Config = {
    ...DEFAULTS,
    admin: { port: 0 },
    providers: {
      "cc-opted-out": { type: "command-code", transport: "api", limits: false, models: [{ id: "m1" }] },
      "cc-provider": { type: "command-code", models: [{ id: "m2" }] },
      "cc-topped": { type: "command-code", transport: "api", limits: true, models: [{ id: "m3" }] },
      "cc-no-cli": { type: "command-code", transport: "cli", cli: "/nonexistent/clauderipple-test/commandcode", limits: false, models: [{ id: "m4" }] },
    },
    routes: {},
    direct: [],
  };
  const toppedWindows = commandCodeWindowsFromBody({
    credits: { ...credits({ monthlyCredits: 0, purchasedCredits: 5 }), windowLimits: { limited: false } },
    subscription,
  })!;
  const dir = await mkdtemp(join(tmpdir(), "clauderipple-cc-admin-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const admin = await startAdmin({
    config: () => cfg,
    configFile: join(dir, "config.json"),
    log: new Logger(null, 1e6, 1, false),
    stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 0, completed: 0, failed: 0 }),
    health: () => 100,
    version: "0.12.47",
    requests: new RequestLog(join(dir, "requests.jsonl")),
    agentDir: dir,
    claudeCodeCredentialReaders: { keychain: () => null, credentialsFile: () => null },
    commandCodeUsage: async (provider) => {
      usageCalls++;
      return provider === "cc-topped" ? toppedWindows : [];
    },
    probeFetch: async (url) => {
      if (url.endsWith("/provider/v1/models")) {
        return Response.json({ data: [{ id: "gpt-5.4", supported_endpoints: ["/chat/completions"] }] });
      }
      return Response.json({ error: { message: "upgrade_required: Go plan requires credits" } }, { status: 403 });
    },
  });
  t.after(() => { admin.close(); });
  const base = `http://127.0.0.1:${admin.port}`;

  // /api/limits returns honest 100% and strips internal read_at & has_credits, and never polls opted-out / provider mode.
  const limitsRes = await fetch(`${base}/api/limits`);
  assert.equal(limitsRes.status, 200);
  const limits = await limitsRes.json() as { providers: { provider: string; accounts: { windows: Record<string, unknown>[] }[] }[] };
  assert.equal(limits.providers.length, 1);
  assert.equal(limits.providers[0]!.provider, "cc-topped");
  const lastWin = limits.providers[0]!.accounts[0]!.windows.at(-1)!;
  assert.equal(lastWin.used_percent, 100);
  assert.equal("has_credits" in lastWin, false);
  assert.equal("read_at" in lastWin, false);
  assert.equal(usageCalls, 1);

  // /api/mod-options offers a provider only when its transport can answer: no Studio key in Provider
  // API mode, or no executable in CLI mode, keeps it out of the picker whatever the quota says.
  const unready = Object.fromEntries((await (await fetch(`${base}/api/mod-options`)).json() as { providers: { name: string; usable: boolean }[] }).providers.map((p) => [p.name, p.usable]));
  assert.equal(unready["cc-provider"], false);
  assert.equal(unready["cc-no-cli"], false);

  // With a key, it likewise skips opted-out & default provider mode, and keeps cc-topped usable because has_credits is true.
  process.env.COMMAND_CODE_API_KEY = "user_test_key";
  usageCalls = 0;
  const modRes = await fetch(`${base}/api/mod-options`).finally(() => { delete process.env.COMMAND_CODE_API_KEY; });
  assert.equal(modRes.status, 200);
  const mod = await modRes.json() as { providers: { name: string; usable: boolean }[] };
  assert.equal(usageCalls, 1);
  const byName = Object.fromEntries(mod.providers.map((p) => [p.name, p]));
  assert.equal(byName["cc-topped"]!.usable, true);
  assert.equal(byName["cc-opted-out"]!.usable, true);
  assert.equal(byName["cc-provider"]!.usable, true);
  assert.equal(byName["cc-no-cli"]!.usable, false);

  // Probe returns structured errorCode values for UI localization.
  const missingProbe = await (await fetch(`${base}/api/providers/probe`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "command-code", transport: "provider" }),
  })).json() as { ok: boolean; errorCode?: string; models: { id: string }[] };
  assert.equal(missingProbe.ok, false);
  assert.equal(missingProbe.errorCode, "missing_api_key");
  assert.equal(missingProbe.models[0]!.id, "gpt-5.4");

  const planProbe = await (await fetch(`${base}/api/providers/probe`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "command-code", transport: "provider", apiKey: "cmd_go_plan" }),
  })).json() as { ok: boolean; auth: string; errorCode?: string };
  assert.equal(planProbe.ok, false);
  assert.equal(planProbe.auth, "not-entitled");
  assert.equal(planProbe.errorCode, "provider_api_plan_required");
});

test("Command Code CLI mode is ready only with the executable and a CLI login or COMMAND_CODE_API_KEY", async (t) => {
  const saved = process.env.COMMAND_CODE_API_KEY;
  delete process.env.COMMAND_CODE_API_KEY;
  t.after(() => { if (saved !== undefined) process.env.COMMAND_CODE_API_KEY = saved; else delete process.env.COMMAND_CODE_API_KEY; });
  const home = await mkdtemp(join(tmpdir(), "clauderipple-cc-ready-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cfg = { type: "command-code" as const, transport: "cli" as const, cli: "/opt/cc/commandcode" };
  // The lookup resolves the configured path first (onto the current drive on Windows).
  const installed = resolve("/opt/cc/commandcode");
  const lookup = { isExecutableFile: async (file: string) => file === installed };

  // Found but never signed in: /api/mod-options and Health must not offer it (the quota read is empty, not "spent").
  const unsigned = await commandCodeReady(cfg, { home, lookup });
  assert.equal(unsigned.ok, false);
  assert.equal(unsigned.code, "not_signed_in");

  await writeFile(join(home, "auth.json"), JSON.stringify({ apiKey: "user_cli_login" }));
  assert.deepEqual(await commandCodeReady(cfg, { home, lookup }), { ok: true, code: "cli_found", detail: "CLI found" });

  await rm(join(home, "auth.json"));
  process.env.COMMAND_CODE_API_KEY = "user_env_key";
  assert.equal((await commandCodeReady(cfg, { home, lookup })).ok, true);
  assert.equal((await commandCodeReady({ ...cfg, cli: "/missing/commandcode" }, { home, lookup })).code, "cli_missing");
});

test("Command Code UI form: defaults to Provider API, confirms opt-in API mode, and saves refreshed effortLevels without stale overwrite", async () => {
  const fsSync = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { dirname } = await import("node:path");
  const uiPath = join(dirname(fileURLToPath(import.meta.url)), "../../ui/app.js");
  const source = fsSync.readFileSync(uiPath, "utf8").replaceAll("\r\n", "\n");
  const slice = (from: string, to: string): string => {
    const a = source.indexOf(from);
    const b = source.indexOf(to, a);
    assert.ok(a >= 0 && b > a, `missing UI slice: ${from}`);
    return source.slice(a, b);
  };
  const helpers = [
    slice("function inputRow(", "function modelChecklist("),
    slice("function modelChecklist(", "function commandCodeErrorText(").slice(
      0,
      slice("function modelChecklist(", "function commandCodeErrorText(").indexOf("\nfunction ", 40),
    ),
    slice("function commandCodeErrorText(", "function openProviderForm("),
  ].join("\n");

  class FakeEl {
    tag: string;
    attrs: Record<string, unknown>;
    children: FakeEl[] = [];
    listeners: Record<string, ((ev?: unknown) => void)[]> = {};
    hidden = false;
    disabled = false;
    checked = false;
    type = "";
    value = "";
    textContent = "";
    dataset: Record<string, string> = {};
    selectedImpl?: () => unknown[];
    constructor(tag: string, attrs: Record<string, unknown> = {}, children: unknown[] = []) {
      this.tag = tag;
      this.attrs = attrs;
      if (typeof attrs.type === "string") this.type = attrs.type;
      if (typeof attrs.value === "string") this.value = attrs.value;
      if (typeof attrs.text === "string") this.textContent = attrs.text;
      if (typeof attrs.checked === "boolean") this.checked = attrs.checked;
      for (const c of children) if (c instanceof FakeEl) this.adopt(c);
    }
    parent: FakeEl | undefined;
    adopt(n: FakeEl) { n.parent = this; this.children.push(n); }
    append(...nodes: unknown[]) { for (const n of nodes) if (n instanceof FakeEl) this.adopt(n); }
    appendChild(n: unknown) { if (n instanceof FakeEl) this.adopt(n); }
    replaceChildren(...nodes: unknown[]) { this.children = []; this.append(...nodes); }
    replaceWith(n: FakeEl) {
      const parent = this.parent;
      if (!parent) return;
      parent.children[parent.children.indexOf(this)] = n;
      n.parent = parent;
      this.parent = undefined;
    }
    addEventListener(name: string, fn: (ev?: unknown) => void) { (this.listeners[name] ??= []).push(fn); }
    trigger(name: string, ev: unknown = { preventDefault() {} }) { return Promise.all((this.listeners[name] ?? []).map((fn) => fn(ev))); }
    selected() { return this.selectedImpl?.() ?? []; }
  }
  const el = (tag: string, attrs: Record<string, unknown> = {}, children: unknown[] = []) => new FakeEl(tag, attrs, children);
  const selectOption = (value: string, text: string) => el("option", { value, text });
  let savedPayload: Record<string, unknown> | undefined;
  let modalForm: FakeEl | undefined;
  let checklistModels: Record<string, unknown>[] = [];
  let confirmAnswer = false;
  let confirmCount = 0;

  const staleSaved = {
    type: "command-code",
    label: "Command Code",
    apiKey: "cmd_saved",
    models: [{ id: "m-fresh", name: "Fresh Model", effortLevels: ["low"] }],
  };
  const refreshedModel = { id: "m-fresh", name: "Fresh Model", wire: "anthropic", effortLevels: ["high", "max"] };
  let savedProvider: Record<string, unknown> = staleSaved;
  let apiImpl: (...args: unknown[]) => Promise<unknown> = async () => ({ ok: true, models: [refreshedModel] });

  const fn = new Function(
    "deps",
    `const { el, selectOption, t, modelsOf, modelEffortTag, labelOf, clone, latestConfig, configRequest, showModal, closeModal, loadProviders, configSaved, toast, api, uniqueName, hint, confirm } = deps;
     let currentConfig = {};
     let selectedProviderName = null;
     let providerDetailTab = "overview";
     let slotsLoaded = true;
     let clientsLoaded = true;
     let providersLoaded = true;
     ${helpers}
     return { openCommandCodeProviderForm };`,
  );
  const { openCommandCodeProviderForm } = fn({
    el,
    selectOption,
    t: (k: string) => k,
    modelsOf: (p: { models?: unknown[] } | undefined) => p?.models ?? [],
    modelEffortTag: () => "",
    labelOf: (m: { name?: string; id: string }) => m.name || m.id,
    clone: (v: unknown) => JSON.parse(JSON.stringify(v)),
    latestConfig: async () => ({ providers: { cc: JSON.parse(JSON.stringify(savedProvider)) }, routes: {}, direct: [] }),
    configRequest: async (next: Record<string, unknown>) => { savedPayload = next; return {}; },
    showModal: (form: FakeEl) => { modalForm = form; },
    closeModal: () => {},
    loadProviders: async () => {},
    configSaved: () => {},
    toast: () => {},
    api: (...args: unknown[]) => apiImpl(...args),
    uniqueName: () => "cc",
    hint: (text: string) => el("small", { text }),
    confirm: () => { confirmCount++; return confirmAnswer; },
  }) as { openCommandCodeProviderForm: (o: { name?: string; provider?: unknown }) => void };

  // Monkeypatch modelChecklist output easily via returning FakeEl with selected() inside helpers? Let's verify through actual modelChecklist DOM!
  openCommandCodeProviderForm({ name: "cc", provider: staleSaved });
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(modalForm);
  const all = (n: FakeEl): FakeEl[] => [n, ...n.children.flatMap(all)];
  const nodes = all(modalForm);
  const select = nodes.find((n) => n.tag === "select")!;
  assert.equal(select.value, "provider");
  assert.ok(nodes.some((n) => n.textContent.includes("providers.commandCodeTransportHelp")));
  assert.ok(nodes.some((n) => n.textContent.includes("providers.commandCodeLimitsProvider")));

  // Switching to "api" requires explicit confirmation and reverts if declined.
  select.value = "api";
  await select.trigger("change");
  assert.equal(confirmCount, 1);
  assert.equal(select.value, "provider");

  // Confirming "api" accepts it cleanly; switching to "cli" and back updates help & mode limitations.
  confirmAnswer = true;
  select.value = "api";
  await select.trigger("change");
  assert.equal(select.value, "api");
  assert.ok(all(modalForm).some((n) => n.textContent.includes("providers.commandCodeTransportHelpApi")));
  assert.ok(all(modalForm).some((n) => n.textContent.includes("providers.commandCodeLimitsApi")));
  select.value = "cli";
  await select.trigger("change");
  assert.equal(select.value, "cli");
  assert.ok(all(modalForm).some((n) => n.textContent.includes("providers.commandCodeTransportHelpCli")));
  assert.ok(all(modalForm).some((n) => n.textContent.includes("providers.commandCodeLimitsCli")));
  select.value = "provider";
  await select.trigger("change");
  // A mode switch clears what another mode's probe filled in; refreshing in this mode fills it again.
  await all(modalForm).find((n) => n.textContent === "providers.commandCodeRefresh")!.trigger("click");
  await new Promise((r) => setTimeout(r, 15));

  // Save after loadModels() refreshed effortLevels: stale "low" must NOT overwrite refreshed ["high", "max"] / wire!
  void checklistModels;
  await modalForm.trigger("submit");
  assert.ok(savedPayload);
  const savedCc = (savedPayload.providers as Record<string, { transport?: string; models: { id: string; wire?: string; effortLevels?: string[] }[] }>).cc!;
  assert.equal("transport" in savedCc, false);
  assert.deepEqual(savedCc.models, [refreshedModel]);

  // A probe still pending when the mode changes answers for the old mode: its models and its
  // "connected" status must not land in the new mode's form or its save.
  const savedModel = { id: "m-fresh", name: "Fresh Model", effortLevels: ["low"] };
  savedProvider = { type: "command-code", label: "Command Code", apiKey: "cmd_saved", cli: "/opt/cc/commandcode", models: [savedModel] };
  let answer: (value: unknown) => void = () => {};
  apiImpl = () => new Promise((resolve) => { answer = resolve; });
  savedPayload = undefined;
  openCommandCodeProviderForm({ name: "cc", provider: savedProvider });
  const form2 = modalForm!;
  const select2 = all(form2).find((n) => n.tag === "select")!;
  select2.value = "cli";
  await select2.trigger("change");
  answer({ ok: true, models: [refreshedModel] });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(all(form2).some((n) => n.textContent === "providers.probeOk"), false);
  await form2.trigger("submit");
  const savedCli = (savedPayload!.providers as Record<string, Record<string, unknown>>).cc!;
  assert.equal(savedCli.transport, "cli");
  assert.deepEqual(savedCli.models, [savedModel]);
  // Saving in CLI mode keeps the Studio key for switching back to Provider API.
  assert.equal(savedCli.apiKey, "cmd_saved");
  assert.equal(savedCli.cli, "/opt/cc/commandcode");

  // Saving in Provider API mode keeps the custom executable path for switching back to CLI.
  savedProvider = { type: "command-code", label: "Command Code", transport: "cli", apiKey: "cmd_saved", cli: "/opt/cc/commandcode", models: [savedModel] };
  apiImpl = async () => ({ ok: true, models: [savedModel] });
  savedPayload = undefined;
  openCommandCodeProviderForm({ name: "cc", provider: savedProvider });
  const form3 = modalForm!;
  await new Promise((r) => setTimeout(r, 15));
  const select3 = all(form3).find((n) => n.tag === "select")!;
  select3.value = "provider";
  await select3.trigger("change");
  await form3.trigger("submit");
  const savedApi = (savedPayload!.providers as Record<string, Record<string, unknown>>).cc!;
  assert.equal("transport" in savedApi, false);
  assert.equal(savedApi.apiKey, "cmd_saved");
  assert.equal(savedApi.cli, "/opt/cc/commandcode");

  // (a) A Provider API probe sent with the old key, still pending across a switch to CLI and back and
  // a new key typed in, must not mark the new key connected or fill the checklist.
  savedProvider = { type: "command-code", label: "Command Code", apiKey: "cmd_saved", models: [savedModel] };
  const answers: ((value: unknown) => void)[] = [];
  apiImpl = () => new Promise((resolve) => { answers.push(resolve); });
  savedPayload = undefined;
  openCommandCodeProviderForm({ name: "cc", provider: savedProvider });
  const form4 = modalForm!;
  const select4 = all(form4).find((n) => n.tag === "select")!;
  select4.value = "cli";
  await select4.trigger("change");
  select4.value = "provider";
  await select4.trigger("change");
  const key4 = all(form4).find((n) => n.tag === "input" && n.type === "password")!;
  key4.value = "cmd_new_key";
  await key4.trigger("input");
  answers[0]!({ ok: true, models: [refreshedModel] });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(all(form4).some((n) => n.textContent === "providers.probeOk"), false);
  await form4.trigger("submit");
  const savedNewKey = (savedPayload!.providers as Record<string, Record<string, unknown>>).cc!;
  assert.equal(savedNewKey.apiKey, "cmd_new_key");
  assert.deepEqual(savedNewKey.models, [savedModel]);

  // (b) A CLI probe that finished before the switch to Provider API leaves nothing behind: saving
  // without a refresh keeps the saved model's `wire: "responses"`.
  const responsesModel = { id: "gpt-5.4-pro", name: "GPT-5.4 Pro", wire: "responses" };
  savedProvider = { type: "command-code", label: "Command Code", apiKey: "cmd_saved", models: [responsesModel] };
  apiImpl = async () => ({ ok: true, models: [responsesModel] });
  savedPayload = undefined;
  openCommandCodeProviderForm({ name: "cc", provider: savedProvider });
  const form5 = modalForm!;
  await new Promise((r) => setTimeout(r, 15));
  const select5 = all(form5).find((n) => n.tag === "select")!;
  select5.value = "cli";
  await select5.trigger("change");
  apiImpl = async () => ({ ok: true, models: [{ id: "gpt-5.4-pro", name: "GPT-5.4 Pro" }] });
  await all(form5).find((n) => n.textContent === "providers.commandCodeRefresh")!.trigger("click");
  await new Promise((r) => setTimeout(r, 15));
  select5.value = "provider";
  await select5.trigger("change");
  await form5.trigger("submit");
  const savedResponses = (savedPayload!.providers as Record<string, { models: { id: string; wire?: string }[] }>).cc!;
  assert.deepEqual(savedResponses.models.map((m) => [m.id, m.wire]), [["gpt-5.4-pro", "responses"]]);

  // (c) Each mode keeps its own list: a Provider API refresh and the user's checks survive a trip to
  // CLI and back, so saving keeps the newly checked model and the freshly discovered `wire`.
  savedProvider = { type: "command-code", label: "Command Code", apiKey: "cmd_saved", models: [{ id: "m-fresh", name: "Fresh Model" }] };
  apiImpl = async () => ({ ok: true, models: [{ id: "m-fresh", name: "Fresh Model", wire: "responses" }, { id: "m-other", name: "Other" }] });
  savedPayload = undefined;
  openCommandCodeProviderForm({ name: "cc", provider: savedProvider });
  const form6 = modalForm!;
  await new Promise((r) => setTimeout(r, 15));
  const other = all(form6).find((n) => n.tag === "input" && n.dataset.model === "m-other")!;
  other.checked = true;
  await other.trigger("change");
  const select6 = all(form6).find((n) => n.tag === "select")!;
  select6.value = "cli";
  await select6.trigger("change");
  // CLI was never probed: it starts from the saved models, not from Provider API's list.
  assert.deepEqual(all(form6).filter((n) => n.tag === "input" && n.dataset.model).map((n) => n.dataset.model), ["m-fresh"]);
  select6.value = "provider";
  await select6.trigger("change");
  await form6.trigger("submit");
  const savedBack = (savedPayload!.providers as Record<string, { models: { id: string; wire?: string }[] }>).cc!;
  assert.deepEqual(savedBack.models.map((m) => [m.id, m.wire]), [["m-fresh", "responses"], ["m-other", undefined]]);
});
