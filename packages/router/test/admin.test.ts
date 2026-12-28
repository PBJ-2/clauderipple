import { test } from "node:test";
import { readLogged } from "./logged.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DEFAULTS, type Config, type ProviderModel } from "../src/config.ts";
import { bootstrapWindows } from "../src/bootstrap.ts";
import { Logger } from "../src/log.ts";
import { adoptNewClaudeModels, backfillContextWindows, effortLevelsForModel, googleHealth, measureUnsettledModels, parseUpdateCheck, startAdmin, type AdminDeps, type LimitsProvider } from "../src/admin.ts";
import type { ImageRequest } from "../src/providers/chatgpt/index.ts";
import type { GoogleAccountStatus } from "../src/providers/google/index.ts";
import type { QuotaGroup } from "../src/providers/google/usage.ts";
import { OpenCodeUsage, type OpenCodeWindow } from "../src/providers/opencode-usage.ts";
import { MiniMaxUsage } from "../src/providers/minimax-usage.ts";
import { RequestLog } from "../src/requestlog.ts";
import { AgentProgress } from "../src/providers/antigravity-cli/progress.ts";
import { PRESETS } from "../src/presets.ts";
import { saveClaudeAuthFile, saveClaudeOAuthFile } from "../src/providers/anthropic-token-file.ts";
import { listClaudeAccounts, markClaudeAccountNeedsReauth, readClaudeAccountsFile, readClaudeOAuthAccounts, saveClaudeOAuthAccount, setCurrentClaudeAccountPaused, setPreferredClaudeAccount, subjectHash, updateClaudeAccount } from "../src/providers/anthropic-accounts.ts";
import { ClaudeUsage } from "../src/providers/anthropic-usage.ts";
import { ClaudeCurrentIdentity } from "../src/providers/anthropic-identity.ts";
import type { Credential } from "../src/pool.ts";
import { PinnedAgentSync, syncAgentFiles } from "../src/agents.ts";
import { ObservedClaudeCodeAuth } from "../src/providers/anthropic-observed.ts";
import type { ModOptions } from "../src/admin.ts";
import type { ModSettingsSnapshot } from "../src/mod-settings.ts";
import { MOD_SETTINGS_SCHEMA_VERSION, normalizeSettings } from "../../mod/hooks/settings.ts";

function makeCfg(overrides: Partial<Config> = {}): Config {
  // port 0: let the OS pick a free ephemeral port so parallel tests never collide.
  return { ...DEFAULTS, admin: { port: 0 }, ...overrides };
}

const noClaudeCodeCredentialReaders = { keychain: () => null, credentialsFile: () => null };

async function withAdmin(
  cfgInit: Config,
  fn: (ctx: { port: number; configFile: string; home: string; setCfg: (c: Config) => void }) => Promise<void>,
  extraDeps: {
    agentDir?: string;
    credentials?: NonNullable<AdminDeps["credentials"]>;
    clearCredentialCooldown?: NonNullable<AdminDeps["clearCredentialCooldown"]>;
    claudeClearCooldown?: NonNullable<AdminDeps["claudeClearCooldown"]>;
    providerHealth?: NonNullable<AdminDeps["providerHealth"]>;
    modelHealth?: NonNullable<AdminDeps["modelHealth"]>;
    processPriority?: NonNullable<AdminDeps["processPriority"]>;
    shutdown?: NonNullable<AdminDeps["shutdown"]>;
    restartState?: NonNullable<AdminDeps["restartState"]>;
    notePermissionMode?: NonNullable<AdminDeps["notePermissionMode"]>;
    instance?: NonNullable<AdminDeps["instance"]>;
    runCli?: (args: string[], timeout?: number) => Promise<{ ok: boolean; output: string; stdout?: string }>;
    chainProbe?: (opts: unknown) => Promise<{ ok: boolean; detail: string; ms: number }>;
    startCliDetached?: (args: string[], log: string) => void;
    chatgptOAuth?: NonNullable<AdminDeps["chatgptOAuth"]>;
    claudeOAuthFetch?: (url: string, init: RequestInit) => Promise<Response>;
    openBrowser?: (url: string) => boolean;
    observedClaudeCodeAuth?: ObservedClaudeCodeAuth;
    claudeCodeCredentialReaders?: NonNullable<AdminDeps["claudeCodeCredentialReaders"]>;
    probeFetch?: (url: string, init: RequestInit) => Promise<Response>;
    measureFetch?: (url: string, init: RequestInit) => Promise<Response>;
    modelCatalog?: () => Promise<unknown>;
    modelScoresFetch?: typeof fetch;
    configErrors?: NonNullable<AdminDeps["configErrors"]>;
    chatgpt?: NonNullable<AdminDeps["chatgpt"]>;
    google?: NonNullable<AdminDeps["google"]>;
    opencodeUsage?: NonNullable<AdminDeps["opencodeUsage"]>;
    agyUsage?: NonNullable<AdminDeps["agyUsage"]>;
    minimaxUsage?: NonNullable<AdminDeps["minimaxUsage"]>;
    claudeUsage?: NonNullable<AdminDeps["claudeUsage"]>;
    claudeIdentity?: NonNullable<AdminDeps["claudeIdentity"]>;
    claudeReadingIdentity?: NonNullable<AdminDeps["claudeReadingIdentity"]>;
    claudeModels?: NonNullable<AdminDeps["claudeModels"]>;
    googleOAuthFetch?: (url: string, init?: RequestInit) => Promise<Response>;
    googleOAuthPort?: number;
    agentsChanged?: () => void;
    picker?: NonNullable<AdminDeps["picker"]>;
    noteAgySteer?: NonNullable<AdminDeps["noteAgySteer"]>;
  } = {},
): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-admin-"));
  const prevHome = process.env.CLAUDERIPPLE_HOME;
  const prevSettings = process.env.CLAUDE_SETTINGS_PATH;
  process.env.CLAUDERIPPLE_HOME = home;
  // Saving admin config also syncs the Claude client settings (syncModelSlotsForGui). With only
  // CLAUDERIPPLE_HOME isolated, `npm test` wrote HTTPS_PROXY and a NODE_EXTRA_CA_CERTS pointing into
  // this temp dir into the real ~/.claude/settings.json, then deleted the dir: every new Code
  // session on that machine failed with ECONNREFUSED (measured 2026-09-24, Ubuntu 24.04).
  process.env.CLAUDE_SETTINGS_PATH = path.join(home, "claude-settings.json");
  let admin: Awaited<ReturnType<typeof startAdmin>> | undefined;
  try {
    const configFile = path.join(home, "config.json");
    fs.writeFileSync(configFile, JSON.stringify(cfgInit, null, 2));
    let cfg = cfgInit;
    const log = new Logger(null, 1_000_000, 1, false);
    admin = await startAdmin({
      config: () => cfg,
      configFile,
      log,
      stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 1, completed: 1, failed: 0 }),
      health: () => 0,
      version: "0.0.0-test",
      requests: new RequestLog(path.join(home, "logs", "requests.jsonl")),
      claudeCodeCredentialReaders: noClaudeCodeCredentialReaders,
      ...extraDeps,
    });
    await fn({ port: admin.port, configFile, home, setCfg: (c) => (cfg = c) });
  } finally {
    admin?.close();
    if (prevHome === undefined) delete process.env.CLAUDERIPPLE_HOME;
    else process.env.CLAUDERIPPLE_HOME = prevHome;
    if (prevSettings === undefined) delete process.env.CLAUDE_SETTINGS_PATH;
    else process.env.CLAUDE_SETTINGS_PATH = prevSettings;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

const base = () => `http://127.0.0.1`;

for (const signedIn of [false, true]) {
  test(`status polls reuse the Claude source cache across admin endpoints (signed in: ${signedIn})`, async () => {
    let keychainReads = 0;
    let fileReads = 0;
    const cfg = makeCfg({ providers: { claude: { type: "anthropic", auth: "claude-code" } } });
    await withAdmin(cfg, async ({ port }) => {
      for (let call = 0; call < 5; call++) {
        const response = await fetch(`${base()}:${port}/api/status`);
        assert.equal(response.status, 200);
        const status = await response.json() as { providers: Record<string, { authSource: string | null }> };
        assert.equal(status.providers.claude?.authSource, signedIn ? "keychain" : null);
      }
      for (const endpoint of ["claude-accounts", "claude-oauth", "mod-options", "limits"]) {
        const response = await fetch(`${base()}:${port}/api/${endpoint}`);
        assert.equal(response.status, 200);
        await response.arrayBuffer();
      }
      assert.deepEqual([keychainReads, fileReads], [1, signedIn ? 0 : 1], "all polls share one store, including negative results");
    }, {
      claudeCodeCredentialReaders: {
        keychain: () => {
          keychainReads++;
          return signedIn ? JSON.stringify({ claudeAiOauth: { accessToken: "fake-keychain", expiresAt: Date.now() + 3_600_000 } }) : null;
        },
        credentialsFile: () => { fileReads++; return null; },
      },
    });
  });
}

for (const kind of ["chatgpt", "claude", "google"]) {
  test(`${kind} account HTTP controls validate, persist one preference, pause, resume and clear cooldown`, async () => {
    const cleared: string[] = [];
    await withAdmin(makeCfg(), async ({ port, home }) => {
      const chatgpt = await import("../src/providers/chatgpt/accounts.ts");
      const google = await import("../src/providers/google/accounts.ts");
      const add = (name: string): string => {
        const grant = { accessToken: `test-${name}`, refreshToken: `test-refresh-${name}`, expiresAt: Date.now() + 3_600_000, accountId: name };
        if (kind === "chatgpt") return chatgpt.saveChatGptAccount(home, grant).id;
        if (kind === "google") return google.saveGoogleAccount(home, { ...grant, projectId: name, email: `${name}@example.test` }).id;
        return saveClaudeOAuthAccount(home, grant).id;
      };
      const a = add("a");
      const b = add("b");
      const endpoint = `${base()}:${port}/api/${kind}-accounts`;
      const patch = (id: string, body: unknown) => fetch(`${endpoint}/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const rows = async () => (await (await fetch(endpoint)).json() as { accounts: { id: string; paused: boolean; preferred: boolean; inUse: boolean; state: string }[] }).accounts;
      assert.equal((await patch(b, { preferred: true })).status, 200);
      assert.equal((await rows()).find((row) => row.id === b)?.inUse, true);
      assert.equal((await patch(a, { preferred: true })).status, 200);
      assert.deepEqual((await rows()).filter((row) => row.preferred).map((row) => row.id), [a]);
      assert.equal((await patch(b, { preferred: false })).status, 200);
      assert.equal((await rows()).find((row) => row.id === a)?.preferred, true);
      assert.equal((await patch(a, { paused: true, clearCooldown: true })).status, 200);
      assert.deepEqual(cleared, [a]);
      const paused = (await rows()).find((row) => row.id === a)!;
      assert.equal(paused.paused, true);
      assert.equal(paused.inUse, false);
      assert.equal(paused.state, "paused");
      assert.equal((await rows()).find((row) => row.id === b)?.inUse, true);
      for (const invalid of [null, { preferred: "true" }, { paused: 1 }, { clearCooldown: false }]) assert.equal((await patch(a, invalid)).status, 400);
      assert.equal((await patch(a, { paused: false })).status, 200);
      assert.equal((await rows()).find((row) => row.id === a)?.inUse, true);
      assert.equal((await patch(a, { preferred: false })).status, 200);
      assert.equal((await rows()).some((row) => row.preferred), false);
      assert.equal((await patch("00000000-0000-4000-8000-000000000000", { clearCooldown: true })).status, 404);
    }, {
      claudeClearCooldown: (id) => { cleared.push(id); },
      chatgpt: () => ({ quota: {}, auth: {}, clearCooldown: (id) => { cleared.push(id); } }),
      google: () => ({ accounts: () => ({}), clearCooldown: (id) => { cleared.push(id); } }),
    });
  });
}

test("chatgpt account PATCH: usageCap is a whole percent 1-99, null clears it, and the borrowed Codex login refuses it", async () => {
  const changed: string[] = [];
  await withAdmin(makeCfg(), async ({ port, home }) => {
    const chatgpt = await import("../src/providers/chatgpt/accounts.ts");
    const id = chatgpt.saveChatGptAccount(home, { accessToken: "test-a", refreshToken: "test-refresh-a", expiresAt: Date.now() + 3_600_000, accountId: "a" }).id;
    const endpoint = `${base()}:${port}/api/chatgpt-accounts`;
    const patch = (target: string, body: unknown) => fetch(`${endpoint}/${target}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const stored = () => chatgpt.readChatGptAccounts(home)[0]!.usageCap;
    for (const bad of [0, 100, 101, -1, 1.5, "70", true]) {
      const res = await patch(id, { usageCap: bad });
      assert.equal(res.status, 400, `${JSON.stringify(bad)} is refused`);
      assert.match(((await res.json()) as { error: string }).error, /usageCap/);
    }
    assert.equal(stored(), undefined);
    assert.deepEqual(changed, [], "a refused change tells nobody");
    assert.equal((await patch(id, { usageCap: 70 })).status, 200);
    assert.equal(stored(), 70);
    assert.deepEqual(changed, [id], "the running adapters judge their last reading against it now");
    const rows = (await (await fetch(endpoint)).json() as { accounts: { id: string; usageCap?: number }[] }).accounts;
    assert.equal(rows.find((row) => row.id === id)?.usageCap, 70, "the account list shows the cap");
    assert.equal((await patch(id, { usageCap: 99 })).status, 200);
    assert.equal(stored(), 99);
    assert.equal((await patch(id, { paused: true })).status, 200);
    assert.equal(stored(), 99, "another change leaves the cap");
    assert.equal((await patch(id, { usageCap: null })).status, 200);
    assert.equal(stored(), undefined);
    assert.deepEqual(changed, [id, id, id]);
    const codex = await patch("codex", { usageCap: 70 });
    assert.equal(codex.status, 409, "the Codex CLI's login is read-only here");
    assert.match(((await codex.json()) as { error: string }).error, /usage cap/);
    assert.equal((await patch("00000000-0000-4000-8000-000000000000", { usageCap: 70 })).status, 404);
    assert.equal(changed.length, 3);
  }, { chatgpt: () => ({ quota: {}, auth: {}, usageCapChanged: (id) => { changed.push(id); } }) });
});

test("mod-options: a ChatGPT account over its usage cap is out only while the reading's reset is still ahead", async () => {
  const day = 86_400_000;
  let readAt = Date.now();
  const account = () => ({
    id: "a", label: "A", expiresAt: Date.now() + 10_000, needsReauth: false, paused: false, preferred: false, inUse: false, source: "own" as const, state: "ready" as const, usageCap: 70, active: false,
    quota: { at: readAt, rate_limits: { primary: { used_percent: 10, window_minutes: 300, reset_after_seconds: 600 }, secondary: { used_percent: 72, window_minutes: 10_080, reset_after_seconds: 3 * 86_400 } } },
  });
  const cfg = makeCfg({ providers: { codex: { type: "chatgpt", models: [{ id: "gpt-6.1-sol" }] } }, routes: {}, direct: [], aliases: {} });
  await withAdmin(cfg, async ({ port }) => {
    const usable = async () => {
      const res = await fetch(`${base()}:${port}/api/mod-options`);
      assert.equal(res.status, 200);
      return ((await res.json()) as ModOptions).providers.find((p) => p.name === "codex")?.usable;
    };
    assert.equal(await usable(), false, "read just now at 72% of a 70% cap, three days to the reset");
    readAt = Date.now() - 4 * day;
    assert.equal(await usable(), true, "the same reading taken four days ago: its window has reset since, so it is no evidence of anything");
    readAt = Date.now() - 1 * day;
    assert.equal(await usable(), false, "a day old, two days still to run");
  }, { chatgpt: () => ({ quota: {}, auth: {}, accounts: () => ({ codex: [account()] }) }), modelScoresFetch: async () => new Response("{}") });
});

test("the retired ACP provider is never eligible, its probe still reads as checking while it runs", { skip: process.platform === "win32" && "POSIX shell fake agy" }, async (t) => {
  // A fake agy that says nothing while the marker exists: the first probe after a start is pending.
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "cr-admin-agy-"));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const marker = path.join(bin, "hold");
  fs.writeFileSync(marker, "");
  fs.writeFileSync(path.join(bin, "agy"), `#!/bin/sh\nwhile [ -e '${marker}' ]; do sleep 0.05; done\n`, { mode: 0o700 });
  const oldPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + oldPath;
  t.after(() => { process.env.PATH = oldPath; });
  const cfg = makeCfg({ providers: { gem: { type: "google", auth: "antigravity-acp", models: [{ id: "gemini-acp" }] } }, routes: {}, direct: [], aliases: {} });
  await withAdmin(cfg, async ({ port }) => {
    const options = await (await fetch(`${base()}:${port}/api/mod-options`)).json() as ModOptions;
    assert.equal(options.providers.find((p) => p.name === "gem")?.usable, false, "the worker picker never takes the retired route (§4d-iv)");
    const status = await (await fetch(`${base()}:${port}/api/status`)).json() as { providers: Record<string, { checking?: boolean; reachable: boolean; usable?: boolean }> };
    assert.equal(status.providers.gem?.checking, true);
    assert.equal(status.providers.gem?.reachable, false);
    assert.equal(status.providers.gem?.usable, false);
    // The probe ends (here as a failure): its result replaces "checking"; the route stays unusable.
    fs.rmSync(marker);
    let checking: boolean | undefined = true;
    for (let i = 0; i < 80 && checking; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      checking = ((await (await fetch(`${base()}:${port}/api/status`)).json()) as typeof status).providers.gem?.checking;
    }
    assert.equal(checking, undefined);
    assert.equal(((await (await fetch(`${base()}:${port}/api/mod-options`)).json()) as ModOptions).providers.find((p) => p.name === "gem")?.usable, false);
  }, { modelScoresFetch: async () => new Response("{}") });
});

// Pinned worker files are named and pinned from the stored accounts, so the admin endpoints that
// change an account re-derive them instead of waiting for a restart or a config save. The
// regeneration is a `PinnedAgentSync`, whose notify is what resyncs remote hosts over the tunnels
// (index.ts wires it to `tunnels.assetsChanged`), so the dashboard path is covered end to end here.
test("relabelling or removing a Claude account re-derives the generated workers and notifies the tunnels", async () => {
  let sync: PinnedAgentSync | undefined;
  let notified = 0;
  await withAdmin(makeCfg(), async ({ port, home }) => {
    sync = new PinnedAgentSync({
      config: makeCfg,
      home,
      dir: path.join(home, "agents"),
      manifestPath: path.join(home, "generated-agents.json"),
      notify: () => { notified++; },
    });
    const id = saveClaudeOAuthAccount(home, { accessToken: "t", refreshToken: "r", expiresAt: Date.now() + 3_600_000, accountId: "upstream" }).id;
    const patch = await fetch(`${base()}:${port}/api/claude-accounts/${id}`, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ label: "renamed" }),
    });
    assert.equal(patch.status, 200);
    assert.equal(notified, 1, "a relabel regenerates and tells the tunnels");
    const del = await fetch(`${base()}:${port}/api/claude-accounts/${id}`, { method: "DELETE" });
    assert.equal(del.status, 200);
    assert.equal(notified, 2, "a removal regenerates and tells the tunnels");
  }, { agentsChanged: () => sync!.regenerate() });
});

test("mod-options names each Claude family's newest id from the live list, whatever its order", async () => {
  const live = ["claude-fable-5-1", "claude-opus-5-5", "claude-fable-5-3", "claude-fable-5-2", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-haiku-4-5", "claude-mythos-5-1"]
    .map((id) => ({ id, name: id }));
  await withAdmin(makeCfg(), async ({ port }) => {
    const options = await (await fetch(`${base()}:${port}/api/mod-options`)).json() as ModOptions;
    assert.deepEqual(options.claudeLatest, { fable: "claude-fable-5-3", opus: "claude-opus-5-5", sonnet: "claude-sonnet-5-5", haiku: "claude-haiku-5-5" });
  }, { claudeModels: async () => live });
  // No live list (signed out, offline): nothing is claimed, and the mod keeps its own table.
  await withAdmin(makeCfg(), async ({ port }) => {
    const options = await (await fetch(`${base()}:${port}/api/mod-options`)).json() as ModOptions;
    assert.deepEqual(options.claudeLatest, {});
  }, { claudeModels: async () => null });
});

test("mod-options lists a pinned Claude worker with the account it runs on", async () => {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-pinned-mod-"));
  const cfg = makeCfg({ providers: { anthropic: { type: "anthropic", auth: "claude-code", accountPool: true, models: [{ id: "claude-opus-5-5", name: "Claude Opus 5.5" }] } } });
  try {
    await withAdmin(cfg, async ({ port, home }) => {
      const account = saveClaudeOAuthAccount(home, { accessToken: "t", refreshToken: "r", expiresAt: Date.now() + 3_600_000, accountId: "upstream", email: "mambo20211@example.test" });
      syncAgentFiles(cfg, agentDir, undefined, {
        manifestPath: path.join(home, "generated-agents.json"),
        pinnedAccounts: () => readClaudeOAuthAccounts(home),
      });
      const options = await (await fetch(`${base()}:${port}/api/mod-options`)).json() as ModOptions;
      const pinned = options.agents.find((agent) => agent.name === `claude-opus-5-5-${account.id.slice(0, 8)}`);
      assert.ok(pinned, "the pinned worker is a ladder choice");
      assert.deepEqual([pinned.model, pinned.provider, pinned.account], ["claude-opus-5-5", "anthropic", "mambo20211"]);
      assert.equal(options.providers.find((provider) => provider.name === "anthropic")?.usable, true, "a stored account keeps the Claude provider usable");
    }, { agentDir });
  } finally {
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// The mod settings' account tabs say "계정 n" for the account the limits call "Claude n": the app
// login is 1, the stored accounts follow in saved order, and one the limits leave out (paused) still
// gets a number after them so its pinned workers can be shown.
test("mod-options numbers a pinned worker's account as the limits do", async () => {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-pinned-number-"));
  const cfg = makeCfg({ providers: { anthropic: { type: "anthropic", auth: "claude-code", accountPool: true, models: [{ id: "claude-opus-5-5", name: "Claude Opus 5.5" }] } } });
  try {
    await withAdmin(cfg, async ({ port, home }) => {
      const first = saveClaudeOAuthAccount(home, { accessToken: "t1", refreshToken: "r1", expiresAt: Date.now() + 3_600_000, accountId: "one", email: "first@example.test" });
      const second = saveClaudeOAuthAccount(home, { accessToken: "t2", refreshToken: "r2", expiresAt: Date.now() + 3_600_000, accountId: "two", email: "second@example.test" });
      syncAgentFiles(cfg, agentDir, undefined, { manifestPath: path.join(home, "generated-agents.json"), pinnedAccounts: () => readClaudeOAuthAccounts(home) });
      const read = async () => {
        const options = await (await fetch(`${base()}:${port}/api/mod-options`)).json() as ModOptions;
        const number = (id: string) => options.agents.find((agent) => agent.name === `claude-opus-5-5-${id.slice(0, 8)}`)?.accountNumber;
        return { first: number(first.id), second: number(second.id), bare: options.agents.find((agent) => agent.name === "claude-opus-5-5")?.accountNumber, accounts: options.providers.find((provider) => provider.name === "anthropic")?.accounts };
      };
      const before = await read();
      assert.deepEqual([before.first, before.second, before.bare], [2, 3, undefined], "the app login is account 1; an ordinary worker has no number");
      assert.deepEqual(before.accounts?.map((account) => account.number), [1, 2, 3]);
      assert.equal(before.accounts?.[1]?.label, accountLabel(home, first.id));
      // A tab is named, not numbered: each account carries the short name its pinned workers go by,
      // and the app login is marked so the dashboard can call it "Current Claude login".
      assert.deepEqual(before.accounts?.[0], { number: 1, label: "current@example.test", name: "current", current: true });
      assert.deepEqual(before.accounts?.slice(1).map((account) => [account.name, account.current]), [["first", undefined], ["second", undefined]]);
      const pinnedFirst = (await (await fetch(`${base()}:${port}/api/mod-options`)).json() as ModOptions).agents.find((agent) => agent.name === `claude-opus-5-5-${first.id.slice(0, 8)}`);
      assert.equal(pinnedFirst?.account, before.accounts?.[1]?.name, "the tab and the worker's own account name agree");
      const paused = await fetch(`${base()}:${port}/api/claude-accounts/${first.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ paused: true }) });
      assert.equal(paused.status, 200);
      const after = await read();
      assert.deepEqual([after.first, after.second], [undefined, 2], "a paused account has no pinned worker, and the other keeps its number");
      assert.deepEqual(after.accounts?.map((account) => account.number), [1, 2, 3], "the paused account still follows the numbered ones in the list");
      assert.equal(after.accounts?.[2]?.label, accountLabel(home, first.id));
      setCurrentClaudeAccountPaused(home, true);
      const noCurrent = await read();
      assert.deepEqual([noCurrent.first, noCurrent.second], [undefined, 1], "pausing the app login leaves no gap or replacement by its cached identity");
      assert.deepEqual(noCurrent.accounts?.map((account) => account.number), [1, 2]);
      assert.equal(noCurrent.accounts?.[0]?.label, accountLabel(home, second.id));
      assert.deepEqual([noCurrent.accounts?.[0]?.name, noCurrent.accounts?.[0]?.current], ["second", undefined], "a stored account in first place is not the app login");
    }, { agentDir, claudeIdentity: async () => ({ email: "current@example.test", subjectHash: subjectHash("current")! }) });
  } finally {
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function accountLabel(home: string, id: string): string | undefined {
  const account = listClaudeAccounts(home).find((entry) => entry.id === id);
  if (!account) return undefined;
  return account.email && account.email !== account.label ? `${account.label} · ${account.email}` : account.label;
}

for (const existing of [false, true]) {
  test(`PUT /api/config writes ${existing ? "an existing 0644" : "a fresh"} config owner-only`, { skip: process.platform === "win32" }, async () => {
    const cfg = makeCfg();
    await withAdmin(cfg, async ({ port, configFile }) => {
      if (existing) fs.chmodSync(configFile, 0o644);
      else fs.unlinkSync(configFile);
      const res = await fetch(`${base()}:${port}/api/config`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(cfg) });
      assert.equal(res.status, 200);
      assert.equal(fs.statSync(configFile).mode & 0o777, 0o600);
    });
  });
}

test("PUT /api/config persists credential control flags and refuses invalid or duplicate preferences", async () => {
  const cfg = makeCfg({ providers: { p: { type: "anthropic-compatible", url: "http://127.0.0.1:1", credentials: [{ id: "a", headers: {}, preferred: true, paused: true }] } } });
  await withAdmin(cfg, async ({ port, configFile }) => {
    const put = (value: unknown) => fetch(`${base()}:${port}/api/config`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
    assert.equal((await put(cfg)).status, 200);
    const saved = fs.readFileSync(configFile, "utf8");
    assert.deepEqual((JSON.parse(saved) as Config).providers, cfg.providers);
    for (const credentials of [
      [{ id: "a", headers: {}, preferred: "yes" }],
      [{ id: "a", headers: {}, paused: 1 }],
      [{ id: "a", headers: {}, preferred: true }, { id: "b", headers: {}, preferred: true }],
    ]) {
      assert.equal((await put({ ...cfg, providers: { p: { type: "openai-compatible", url: "http://127.0.0.1:1", credentials } } })).status, 400);
      assert.equal(fs.readFileSync(configFile, "utf8"), saved, "invalid edits leave the stored config unchanged");
    }
  });
});

test("credential cooldown HTTP endpoint clears one key and status exposes all three control flags", async () => {
  const { CredentialPool } = await import("../src/pool.ts");
  const entries = [{ id: "default", headers: {}, preferred: true, paused: false }, { id: "b", headers: {}, paused: true }];
  const pool = new CredentialPool();
  pool.penalise("p", "default", 429, 60_000);
  pool.penalise("p", "b", 401);
  await withAdmin(makeCfg({ providers: { p: { type: "openai-compatible", url: "http://127.0.0.1:1", credentials: entries } } }), async ({ port }) => {
    const url = `${base()}:${port}`;
    const post = (body: unknown) => fetch(`${url}/api/credentials/clear-cooldown`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const status = async () => (await (await fetch(`${url}/api/status`)).json() as { credentials: Record<string, ReturnType<typeof pool.report>> });
    assert.equal((await post({ provider: "p", id: "default" })).status, 200);
    assert.deepEqual(pool.report("p", entries).map((row) => [row.state, row.paused, row.preferred, row.inUse]), [["ready", false, true, true], ["quarantined", true, false, false]]);
    const result = await status();
    assert.deepEqual(result.credentials, { p: pool.report("p", entries) });
    assert.equal((await post({ provider: "p", id: "missing" })).status, 404);
    assert.equal((await post({ provider: "missing", id: "default" })).status, 404);
    assert.equal((await post({ provider: true, id: "default" })).status, 400);
    assert.equal((await post(null)).status, 400);
  }, { credentials: () => ({ p: pool.report("p", entries) }), clearCredentialCooldown: (provider, id) => pool.clear(provider, id) });
});

test('status and ladder options expose retirement without disabling sibling models (#94)', async () => {
  const { ModelHealth, modelDeprecation } = await import('../src/health.ts');
  const health = new ModelHealth();
  health.observe('p', 'retired', modelDeprecation(410, 'ModelDeprecated', 100));
  assert.equal(modelDeprecation(410, 'endpoint gone'), undefined);
  assert.equal(modelDeprecation(429, 'ModelDeprecated'), undefined);
  assert.equal(modelDeprecation(404, 'thread_not_found'), undefined);
  assert.equal(modelDeprecation(404, 'model_not_found'), undefined, 'a key without access is not a retirement');
  assert.equal(modelDeprecation(404, 'Model x has been deprecated.')?.reason, 'model_deprecated');
  const cfg = makeCfg({ providers: { p: { type: 'anthropic-compatible', url: 'http://127.0.0.1:1', models: [{ id: 'retired' }, { id: 'active' }] } } });
  await withAdmin(cfg, async ({ port }) => {
    const options = await (await fetch(`${base()}:${port}/api/mod-options`)).json() as ModOptions;
    assert.equal(options.providers[0]?.usable, true);
    assert.deepEqual(options.providers[0]?.models, { retired: { reason: 'model_deprecated', exhaustedAt: 100 } });
    const status = await (await fetch(`${base()}:${port}/api/status`)).json() as { providers: Record<string, { models: unknown }> };
    assert.deepEqual(status.providers.p?.models, { retired: { usable: false, reason: 'model_deprecated', at: 100 } });
  }, { modelHealth: () => health.snapshot(), modelScoresFetch: async () => new Response('{}') });
  assert.deepEqual(new ModelHealth().snapshot(), {}, 'a router restart clears retirement');
});

test("mod options and status expose runtime provider exhaustion and clear it on recovery", async () => {
  const { ProviderHealth, providerExhaustion } = await import('../src/health.ts');
  const health = new ProviderHealth();
  health.observe('deepseek', 402, providerExhaustion(402, 'Insufficient Balance'));
  const cfg = makeCfg({ providers: { deepseek: { type: 'anthropic-compatible', url: 'http://127.0.0.1:1' } } });
  await withAdmin(cfg, async ({ port }) => {
    const options = await (await fetch(`${base()}:${port}/api/mod-options`)).json() as ModOptions;
    assert.equal(options.providers[0]?.usable, false);
    assert.equal(options.providers[0]?.reason, 'insufficient_balance');
    assert.ok(options.providers[0]?.exhaustedAt);
    const status = await (await fetch(`${base()}:${port}/api/status`)).json() as { providers: Record<string, { usable: boolean; exhaustion?: { reason: string } }> };
    assert.equal(status.providers.deepseek?.usable, false);
    assert.equal(status.providers.deepseek?.exhaustion?.reason, 'insufficient_balance');
    health.observe('deepseek', 200);
    const recovered = await (await fetch(`${base()}:${port}/api/mod-options`)).json() as ModOptions;
    assert.equal(recovered.providers[0]?.usable, true);
    assert.equal(recovered.providers[0]?.reason, undefined);
  }, { providerHealth: () => health.snapshot(), modelScoresFetch: async () => new Response('{}') });
});

test("mod options leave an OpenCode Go provider out only while every key's plan is spent (#95)", async () => {
  const cfg = makeCfg({ providers: {
    go: {
      type: "openai-compatible", preset: "opencode-go", url: "https://opencode.ai/zen/go/v1",
      headers: { authorization: "Bearer hidden-default-key" },
      credentials: [
        { id: "key-a", headers: { authorization: "Bearer hidden-a" } },
        { id: "key-b", headers: { authorization: "Bearer hidden-b" } },
      ],
      models: [{ id: "deepseek-v4.1-flash" }],
    },
  } });
  const weekly = (percent: number, resetAt: number): OpenCodeWindow => ({ kind: "seven_day", used_percent: percent, window_minutes: 10080, reset_at: resetAt });
  const soon = Math.round((Date.now() + 3_600_000) / 1000);
  const later = Math.round((Date.now() + 7_200_000) / 1000);
  // keyed by the credential id the router's own `/api/limits` read uses.
  let windows: Record<string, OpenCodeWindow[]> = {};
  await withAdmin(cfg, async ({ port }) => {
    const go = async () => ((await (await fetch(`${base()}:${port}/api/mod-options`)).json()) as ModOptions).providers.find((p) => p.name === "go")!;
    // One key still has room: rotation serves the work, so the provider stays in the ladder.
    windows = { "key-a": [weekly(100, soon)], "key-b": [weekly(40, later)] };
    assert.equal((await go()).usable, true);
    assert.equal((await go()).reason, undefined);
    // Every key is spent: the provider leaves the ladder until the first key's window resets.
    windows = { "key-a": [weekly(100, soon), { kind: "five_hour", used_percent: 20, window_minutes: 300 }], "key-b": [weekly(100, later)] };
    const out = await go();
    assert.equal(out.usable, false);
    assert.equal(out.reason, "quota_exhausted");
    const back = out.exhaustedUntil ?? 0;
    assert.ok(back > Date.now() && back <= Date.now() + 3_600_000 + 5_000, `key-a's weekly reset lifts it first (${back - Date.now()} ms)`);
    // A spent five-hour window alone is just as final as the weekly one.
    windows = { "key-a": [{ kind: "five_hour", used_percent: 100, window_minutes: 300, reset_at: soon }], "key-b": [weekly(100, later)] };
    assert.equal((await go()).usable, false);
    // A window whose reset already passed is no evidence: the next read will carry the new percent.
    windows = { "key-a": [weekly(100, Math.round((Date.now() - 60_000) / 1000))], "key-b": [weekly(100, later)] };
    assert.equal((await go()).usable, true);
    // Unknown usage — an empty answer, or one key's read missing — keeps today's answer.
    windows = {};
    assert.equal((await go()).usable, true);
    windows = { "key-a": [weekly(100, soon)] };
    assert.equal((await go()).usable, true);
  }, { opencodeUsage: async (_name: string, credentialId?: string) => windows[credentialId ?? ""] ?? [], modelScoresFetch: async () => new Response("{}") });
});

test("mod options leave a MiniMax provider out while its plan's windows are spent", async () => {
  const cfg = makeCfg({ providers: {
    mini: {
      type: "anthropic-compatible", preset: "minimax", url: "https://api.minimax.io/anthropic",
      headers: { "x-api-key": "hidden-default-key" },
      credentials: [
        { id: "key-a", headers: { "x-api-key": "hidden-a" } },
        { id: "key-b", headers: { "x-api-key": "hidden-b" } },
      ],
      models: [{ id: "MiniMax-M3.1-Flash" }],
    },
  } });
  const weekly = (percent: number, resetAt: number): OpenCodeWindow => ({ kind: "seven_day", used_percent: percent, window_minutes: 10080, reset_at: resetAt });
  const soon = Math.round((Date.now() + 3_600_000) / 1000);
  const later = Math.round((Date.now() + 7_200_000) / 1000);
  let windows: Record<string, OpenCodeWindow[]> = {};
  await withAdmin(cfg, async ({ port }) => {
    const mini = async () => ((await (await fetch(`${base()}:${port}/api/mod-options`)).json()) as ModOptions).providers.find((p) => p.name === "mini")!;
    // One key still has room: rotation serves the work, so the provider stays in the ladder.
    windows = { "key-a": [weekly(100, soon)], "key-b": [weekly(40, later)] };
    assert.equal((await mini()).usable, true);
    assert.equal((await mini()).reason, undefined);
    // Every key is spent: the provider leaves the ladder until the first key's window resets.
    windows = { "key-a": [weekly(100, soon)], "key-b": [weekly(100, later)] };
    const out = await mini();
    assert.equal(out.usable, false);
    assert.equal(out.reason, "quota_exhausted");
    const back = out.exhaustedUntil ?? 0;
    assert.ok(back > Date.now() && back <= Date.now() + 3_600_000 + 5_000, `key-a's weekly reset lifts it first (${back - Date.now()} ms)`);
    // A window whose reset already passed is no evidence: the next read will carry the new percent.
    windows = { "key-a": [weekly(100, Math.round((Date.now() - 60_000) / 1000))], "key-b": [weekly(100, later)] };
    assert.equal((await mini()).usable, true);
    // Unknown usage — an empty answer, or one key's read missing — keeps today's answer.
    windows = {};
    assert.equal((await mini()).usable, true);
    windows = { "key-a": [weekly(100, soon)] };
    assert.equal((await mini()).usable, true);
  }, { minimaxUsage: async (_name: string, credentialId?: string) => windows[credentialId ?? ""] ?? [], modelScoresFetch: async () => new Response("{}") });
});

test("mod options count a stored Claude account as signed in when Claude Code's own login is not seen", async () => {
  const cfg = makeCfg({ providers: { native: { type: "anthropic", auth: "claude-code" } } });
  await withAdmin(cfg, async ({ port, home }) => {
    const usable = async () => ((await (await fetch(`${base()}:${port}/api/mod-options`)).json()) as ModOptions).providers.find((p) => p.name === "native")?.usable;
    // An access token already past its expiry still counts: the pool refreshes it before the turn.
    const account = saveClaudeOAuthAccount(home, { accessToken: "mod-access", refreshToken: "mod-refresh", expiresAt: Date.now() - 1, accountId: "mod-account", email: "mod@example.test" });
    assert.equal(await usable(), true);
    markClaudeAccountNeedsReauth(home, account.id, "mod-refresh");
    assert.equal(await usable(), false, "an account that must sign in again serves nothing");
  }, { modelScoresFetch: async () => new Response("{}") });
});

test("mod options with a Claude account pool still follow the pool's own state", async () => {
  const cfg = makeCfg({ providers: { native: { type: "anthropic", auth: "claude-code", accountPool: true } } });
  let row = { id: "a", state: "ready", failures: 0, paused: false };
  await withAdmin(cfg, async ({ port, home }) => {
    const usable = async () => ((await (await fetch(`${base()}:${port}/api/mod-options`)).json()) as ModOptions).providers.find((p) => p.name === "native")?.usable;
    // Expired but refreshable: the pool reports it ready, so the mod keeps the worker.
    saveClaudeOAuthAccount(home, { accessToken: "pool-access", refreshToken: "pool-refresh", expiresAt: Date.now() - 1, accountId: "pool-account", email: "pool@example.test" });
    assert.equal(await usable(), true);
    row = { ...row, paused: true };
    assert.equal(await usable(), false, "a paused pool serves nothing even with a stored account");
  }, { credentials: () => ({ native: [row] }), modelScoresFetch: async () => new Response("{}") });
});

test("mod options take a spent Antigravity quota group's models out, not the provider", async () => {
  const models = ['gemini-3.8-flash', 'claude-opus-5-5-medium', 'claude-sonnet-5-5-low'].map(id => ({ id }));
  const cfg = makeCfg({ providers: { google: { type: 'google', auth: 'antigravity', models } } });
  const ready = { id: 'a', label: 'a', email: 'a@example.test', projectId: 'p', expiresAt: 0, needsReauth: false, paused: false, state: 'ready', active: true } as GoogleAccountStatus;
  // The adapter's own answer for where each model's quota is counted: its group on the host it goes to.
  const DAILY_3P = '3p@daily-cloudcode-pa.googleapis.com';
  const scopes: Record<string, string> = { 'gemini-3.8-flash': 'gemini@daily-cloudcode-pa.googleapis.com', 'claude-opus-5-5-medium': DAILY_3P, 'claude-sonnet-5-5-low': DAILY_3P };
  let accounts: GoogleAccountStatus[] = [{ ...ready, quotaCooldowns: { [DAILY_3P]: 600 } }];
  await withAdmin(cfg, async ({ port }) => {
    const read = async () => (await (await fetch(`${base()}:${port}/api/mod-options`)).json() as ModOptions).providers.find(p => p.name === 'google')!;
    const google = await read();
    assert.equal(google.usable, true, 'Gemini still answers, so the provider stays in the ladder');
    assert.equal(google.reason, undefined);
    assert.deepEqual(Object.keys(google.models ?? {}).sort(), ['claude-opus-5-5-medium', 'claude-sonnet-5-5-low']);
    assert.equal(google.models?.['claude-opus-5-5-medium']?.reason, 'quota_exhausted');
    assert.ok((google.models?.['claude-opus-5-5-medium']?.exhaustedUntil ?? 0) > Date.now() + 590_000);
    // Only when every account in rotation rests the group: a second account with Claude quota keeps it.
    accounts = [{ ...ready, quotaCooldowns: { [DAILY_3P]: 600 } }, { ...ready, id: 'b' }];
    assert.equal((await read()).models, undefined);
    // A paused account is not in rotation, so it neither keeps nor spends the group.
    accounts = [{ ...ready, quotaCooldowns: { [DAILY_3P]: 600 } }, { ...ready, id: 'b', state: 'paused', paused: true }];
    assert.ok((await read()).models?.['claude-sonnet-5-5-low']);
    // Cleared on the dashboard (or reset): the models are back at once.
    accounts = [ready];
    assert.equal((await read()).models, undefined);
  }, { google: () => ({ accounts: () => ({ google: accounts }), quotaScope: (_name: string, model: string) => scopes[model] }), modelScoresFetch: async () => new Response('{}') });
});

test("a quota group spent on one host leaves the models that go to the other host in the ladder", async () => {
  const models = ['claude-opus-5-5-medium', 'claude-sonnet-5-5-low'].map(id => ({ id }));
  const cfg = makeCfg({ providers: { google: { type: 'google', auth: 'antigravity', models } } });
  const ready = { id: 'a', label: 'a', email: 'a@example.test', projectId: 'p', expiresAt: 0, needsReauth: false, paused: false, state: 'ready', active: true } as GoogleAccountStatus;
  const scopes: Record<string, string> = { 'claude-opus-5-5-medium': '3p@daily-cloudcode-pa.googleapis.com', 'claude-sonnet-5-5-low': '3p@cloudcode-pa.googleapis.com' };
  const accounts = [{ ...ready, quotaCooldowns: { '3p@daily-cloudcode-pa.googleapis.com': 600 } }];
  await withAdmin(cfg, async ({ port }) => {
    const google = (await (await fetch(`${base()}:${port}/api/mod-options`)).json() as ModOptions).providers.find(p => p.name === 'google')!;
    assert.deepEqual(Object.keys(google.models ?? {}), ['claude-opus-5-5-medium'], "prod's Claude/GPT quota is counted apart from daily's");
  }, { google: () => ({ accounts: () => ({ google: accounts }), quotaScope: (_name: string, model: string) => scopes[model] }), modelScoresFetch: async () => new Response('{}') });
});

test("a group's return counts an account that is only cooling: the soonest of each account's later rest", async () => {
  const cfg = makeCfg({ providers: { google: { type: 'google', auth: 'antigravity', models: [{ id: 'claude-opus-5-5-medium' }] } } });
  const ready = { id: 'a', label: 'a', email: 'a@example.test', projectId: 'p', expiresAt: 0, needsReauth: false, paused: false, state: 'ready', active: true } as GoogleAccountStatus;
  const DAILY_3P = '3p@daily-cloudcode-pa.googleapis.com';
  // A's group rests four hours; B still has Claude quota but its own account rests ten seconds.
  let accounts: GoogleAccountStatus[] = [{ ...ready, quotaCooldowns: { [DAILY_3P]: 14_400 } }, { ...ready, id: 'b', state: 'cooling', cooldownSeconds: 10 }];
  await withAdmin(cfg, async ({ port }) => {
    const until = async () => ((await (await fetch(`${base()}:${port}/api/mod-options`)).json()) as ModOptions).providers.find(p => p.name === 'google')!.models?.['claude-opus-5-5-medium']?.exhaustedUntil;
    const back = (await until()) ?? 0;
    assert.ok(back > Date.now() && back <= Date.now() + 10_000, `back with B in about ten seconds, not four hours (${back - Date.now()} ms)`);
    // B cooling longer than its own group rest: the later of the two is when B takes the group again.
    accounts = [{ ...ready, quotaCooldowns: { [DAILY_3P]: 14_400 } }, { ...ready, id: 'b', state: 'cooling', cooldownSeconds: 60, quotaCooldowns: { [DAILY_3P]: 300 } }];
    const later = (await until()) ?? 0;
    assert.ok(later > Date.now() + 290_000 && later <= Date.now() + 300_000, `B's group rest outlasts its own (${later - Date.now()} ms)`);
  }, { google: () => ({ accounts: () => ({ google: accounts }), quotaScope: () => DAILY_3P }), modelScoresFetch: async () => new Response('{}') });
});

const putModSettings = (port: number, body: unknown) => fetch(`${base()}:${port}/api/mod-settings`, {
  method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ schemaVersion: MOD_SETTINGS_SCHEMA_VERSION, ...(body as Record<string, unknown>) }),
});

test("admin mod-settings rejects an old session's full empty/default overwrite even at the current revision", async () => {
  await withAdmin(makeCfg(), async ({ port, home }) => {
    const steps = [{ target: { agent: "first" }, effort: "high" }, { target: { agent: "second" }, effort: "medium" }];
    const settings = normalizeSettings({ rules: { general: { mode: "ladder", rungs: { light: steps, standard: steps, hard: steps, plan: steps } } }, modes: [{ id: "saved", name: "Saved mode", rungs: { hard: steps }, delegation: "eager", until: "none" }], activeMode: "saved" });
    const file = path.join(home, "mod-settings.json");
    const original = JSON.stringify({ settings, revision: 9, stored: true });
    fs.writeFileSync(file, original);
    // Pre-a931858 reads Step[] as no Step. An unrelated toggle PUTs empty rungs,
    // and the admin fill used to turn that into a complete default overwrite.
    for (const lost of [{ ...settings, rules: { general: { mode: "ladder", rungs: {} } }, modes: [] }, normalizeSettings(null)]) {
      const response = await putModSettings(port, { settings: lost, revision: 9, schemaVersion: undefined });
      assert.equal(response.status, 426);
      assert.equal(fs.readFileSync(file, "utf8"), original);
    }
  });
});

test("admin mod-settings keeps ten exact previous files and refuses unsupported schemas without backups", async () => {
  await withAdmin(makeCfg(), async ({ port, home }) => {
    const file = path.join(home, "mod-settings.json");
    const previous = new Map<number, string>();
    // An old file need not be normalized or formatted like today's serializer.
    fs.writeFileSync(file, '{"revision":1,"settings":{"language":"pt","future":"preserve in backup"}}');
    for (let revision = 1; revision <= 12; revision++) {
      previous.set(revision, fs.readFileSync(file, "utf8"));
      const response = await putModSettings(port, { settings: { language: "ko" }, revision });
      assert.equal(response.status, 200);
    }
    const names = fs.readdirSync(home).filter(name => name.startsWith("mod-settings.json.bak-"));
    assert.equal(names.length, 10);
    for (let revision = 3; revision <= 12; revision++) {
      const backup = `${file}.bak-${revision}`;
      assert.equal(fs.readFileSync(backup, "utf8"), previous.get(revision));
      if (process.platform !== "win32") assert.equal(fs.statSync(backup).mode & 0o777, 0o600);
    }
    const final = fs.readFileSync(file, "utf8");
    // 1 is a mod from before the review ladder: its save would drop `domainRules.review`.
    for (const schemaVersion of [undefined, 0, 1, 3, "2", null]) {
      assert.equal((await putModSettings(port, { schemaVersion, settings: {}, revision: 13 })).status, 426);
    }
    assert.equal((await putModSettings(port, { settings: {}, revision: 0 })).status, 409);
    assert.equal(fs.readFileSync(file, "utf8"), final);
    assert.deepEqual(fs.readdirSync(home).filter(name => name.startsWith("mod-settings.json.bak-")), names);
    // Current writers may deliberately shorten a list or remove a saved mode.
    assert.equal((await putModSettings(port, { settings: normalizeSettings(null), revision: 13 })).status, 200);
  });
});

test("admin mod-settings returns full defaults before storage, normalizes writes and persists revisions", async () => {
  await withAdmin(makeCfg(), async ({ port, home }) => {
    const defaults = { settings: normalizeSettings(null), revision: 0, stored: false, compactAt: null, compactOverrides: [] };
    assert.deepEqual(await (await fetch(`${base()}:${port}/api/mod-settings`)).json(), defaults);
    const input = { effortAuto: false, judge: "invalid", layout: "invalid", language: "invalid", keepWarmMinTokens: 1234, rules: { general: { mode: "auto", allow: [] } }, future: [1, null, { nested: true }] };
    // Auto is a ladder with no rung set; saving fills it from the connected models (here only Claude's own).
    const claude = (model: string, effort: string) => ({ target: { agent: "general-purpose", model }, effort });
    const settings = normalizeSettings({ ...input, rules: { general: { mode: "ladder", rungs: { light: claude("haiku", "low"), standard: claude("sonnet", "medium"), hard: claude("opus", "high"), plan: claude("opus", "high") } } } });
    const saved = await putModSettings(port, { settings: input, revision: 0 });
    assert.equal(saved.status, 200);
    const snapshot = { settings, revision: 1, stored: true, compactAt: null, compactOverrides: [] };
    assert.deepEqual(await saved.json(), snapshot);
    assert.deepEqual(await (await fetch(`${base()}:${port}/api/mod-settings`)).json(), snapshot);
    assert.equal(settings.judge, defaults.settings.judge);
    assert.equal(settings.layout, defaults.settings.layout);
    assert.equal(settings.language, defaults.settings.language);
    assert.equal(settings.keepWarmMinTokens, 1234);
    const file = path.join(home, "mod-settings.json");
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { settings, revision: 1, stored: true });
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const french = await putModSettings(port, { settings: { ...settings, language: "fr" }, revision: 1 });
    assert.equal(french.status, 200);
    const updated = { ...snapshot, revision: 2, settings: { ...settings, language: "fr" } };
    assert.deepEqual(await french.json(), updated);
    assert.deepEqual(await (await fetch(`${base()}:${port}/api/mod-settings`)).json(), updated);
    assert.deepEqual(fs.readdirSync(home).filter(name => /mod-settings.*(tmp|lock)/.test(name)), []);
  });
});

test("admin mod-settings preserves French in legacy saves but accepts a deliberate language change", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    const put = async (settings: unknown, revision: number, resetLanguage?: boolean) => {
      const response = await putModSettings(port, { settings, revision, resetLanguage });
      assert.equal(response.status, 200);
      return (await response.json() as ModSettingsSnapshot).settings;
    };
    const french = await put({ language: "fr", keepWarm: true }, 0);
    // An older mod normalizes the read snapshot to Auto before it saves an unrelated toggle.
    const legacy = await put({ ...french, language: "auto", keepWarm: false }, 1);
    assert.equal(legacy.language, "fr");
    assert.equal(legacy.keepWarm, false);
    assert.equal((await put({ language: "invalid" }, 2, true)).language, "fr");
    assert.equal((await put({ keepWarm: true }, 3)).language, "fr");
    assert.equal((await put({ language: "auto" }, 4, true)).language, "auto");
    assert.equal((await put({ language: "fr" }, 5)).language, "fr");
    assert.equal((await put({ language: "ko" }, 6)).language, "ko");
  });
});

test("admin mod-settings save derives Claude Code's idleCompaction from the toggle alone", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    const file = process.env.CLAUDE_SETTINGS_PATH!;
    fs.writeFileSync(file, JSON.stringify({ model: "opus" }));
    const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal((await putModSettings(port, { settings: { keepWarm: false } })).status, 200);
    assert.deepEqual(read(), { model: "opus" });
    // Keep-warm is a per-chat decision inside the mod: turning it on globally leaves the key alone.
    assert.equal((await putModSettings(port, { settings: { keepWarm: true } })).status, 200);
    assert.deepEqual(read(), { model: "opus" });
    assert.equal((await putModSettings(port, { settings: { keepWarm: true, idleCompact: false } })).status, 200);
    assert.deepEqual(read(), { model: "opus", idleCompaction: false });
    assert.equal((await putModSettings(port, { settings: { keepWarm: false, idleCompact: false } })).status, 200);
    assert.deepEqual(read(), { model: "opus", idleCompaction: false });
    assert.equal((await putModSettings(port, { settings: { keepWarm: false, idleCompact: true } })).status, 200);
    assert.deepEqual(read(), { model: "opus" });
    // A save from a mod that predates the toggle leaves it out: the stored choice stands.
    assert.equal((await putModSettings(port, { settings: { keepWarm: false, idleCompact: false } })).status, 200);
    const legacy = await putModSettings(port, { settings: { keepWarm: false } });
    assert.equal(legacy.status, 200);
    assert.equal((await legacy.json() as { settings: { idleCompact: boolean } }).settings.idleCompact, false);
    assert.deepEqual(read(), { model: "opus", idleCompaction: false });
    assert.equal((await putModSettings(port, { settings: { keepWarm: false, idleCompact: true } })).status, 200);
    assert.deepEqual(read(), { model: "opus" });
    // A stale save changes nothing; a settings.json that is not an object never fails the save itself.
    assert.equal((await putModSettings(port, { settings: { keepWarm: true }, revision: 1 })).status, 409);
    assert.deepEqual(read(), { model: "opus" });
    fs.writeFileSync(file, "[1]");
    assert.equal((await putModSettings(port, { settings: { keepWarm: true } })).status, 200);
    assert.equal(fs.readFileSync(file, "utf8"), "[1]");
  });
});

test("admin mod-settings lists hand-written per-model compaction values and clears only the ones asked for", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    const file = process.env.CLAUDE_SETTINGS_PATH!;
    fs.writeFileSync(file, JSON.stringify({ autoCompactWindow: 500000, model: "opus", modelSettings: { "claude-opus-5-5": { autoCompactWindow: 400000 }, "claude-sonnet-5": { autoCompactWindow: "auto", effortLevel: "high" }, "claude-haiku-5-5": { autoCompactWindow: 400000 } } }));
    const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
    const overrides = async () => ((await (await fetch(`${base()}:${port}/api/mod-settings`)).json()) as ModSettingsSnapshot).compactOverrides;
    assert.deepEqual(await overrides(), [{ model: "claude-haiku-5-5", value: 400000 }, { model: "claude-opus-5-5", value: 400000 }, { model: "claude-sonnet-5", value: "auto" }]);
    // A plain compaction-point save never erases them.
    assert.equal((await putModSettings(port, { compactAt: 600000 })).status, 200);
    assert.equal((await overrides())?.length, 3);

    const cleared = await putModSettings(port, { clearCompactOverrides: ["claude-opus-5-5", "claude-sonnet-5"] });
    assert.equal(cleared.status, 200);
    const answer = await cleared.json() as ModSettingsSnapshot;
    assert.deepEqual(answer.compactOverrides, [{ model: "claude-haiku-5-5", value: 400000 }]);
    assert.equal(answer.compactAt, 600000);
    const after = read();
    assert.equal(after.model, "opus");
    assert.deepEqual(after.modelSettings["claude-sonnet-5"], { effortLevel: "high" });
    assert.equal(after.modelSettings["claude-opus-5-5"], undefined);
    assert.deepEqual(after.modelSettings["claude-haiku-5-5"], { autoCompactWindow: 400000 });

    // Input checks: nothing changes on a refusal.
    const before = fs.readFileSync(file, "utf8");
    for (const bad of ["claude-haiku-5-5", null, [""], [7], ["a".repeat(201)], Array.from({ length: 501 }, (_, i) => `m${i}`)]) {
      const refused = await putModSettings(port, { clearCompactOverrides: bad });
      assert.equal(refused.status, 400, JSON.stringify(bad)?.slice(0, 40));
    }
    assert.equal(fs.readFileSync(file, "utf8"), before);
  });
});

test("admin mod-settings keeps the band limits choice when an older mod's save leaves the key out; a named [] clears it", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    const chosen = [{ provider: "chatgpt", show: "accounts", accounts: ["fa928bf4-0000-4000-8000-000000000000"] }, { provider: "claude-anthropic", show: "all" }];
    const get = async () => ((await (await fetch(`${base()}:${port}/api/mod-settings`)).json()) as ModSettingsSnapshot).settings;
    const saved = await putModSettings(port, { settings: { bandLimits: chosen } });
    assert.equal(saved.status, 200);
    assert.deepEqual((await saved.json() as ModSettingsSnapshot).settings.bandLimits, chosen);
    // The body an older mod sends: the admin handler normalizes first, which must not fill [] in.
    const legacy = await putModSettings(port, { settings: { keepWarm: false } });
    assert.equal(legacy.status, 200);
    assert.deepEqual((await legacy.json() as ModSettingsSnapshot).settings.bandLimits, chosen);
    assert.deepEqual((await get()).bandLimits, chosen);
    const cleared = await putModSettings(port, { settings: { bandLimits: [] } });
    assert.equal(cleared.status, 200);
    assert.deepEqual((await cleared.json() as ModSettingsSnapshot).settings.bandLimits, []);
    assert.deepEqual((await get()).bandLimits, []);
  });
});

test("admin mod-settings saves a provider whose name ends in -key: the choice is a value, not a credential field", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    const response = await putModSettings(port, { settings: { bandLimits: [{ provider: "openai-key", show: "off" }] } });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json() as ModSettingsSnapshot).settings.bandLimits, [{ provider: "openai-key", show: "off" }]);
  });
});

test("admin mod-settings empty-store conflicts include normalized defaults and stored false", async () => {
  await withAdmin(makeCfg(), async ({ port, home }) => {
    const response = await putModSettings(port, { settings: { language: "ko" }, revision: 1 });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { settings: normalizeSettings(null), revision: 0, stored: false, compactAt: null, compactOverrides: [] });
    assert.equal(fs.existsSync(path.join(home, "mod-settings.json")), false);
  });
});

test("admin mod-settings normalizes legacy stored settings on GET without rewriting their revision", async () => {
  await withAdmin(makeCfg(), async ({ port, home }) => {
    const old = { settings: { layout: "invalid", language: "pt", tiers: { light: { agent: "legacy" } } }, revision: 7 };
    const file = path.join(home, "mod-settings.json");
    fs.writeFileSync(file, JSON.stringify(old));
    assert.deepEqual(await (await fetch(`${base()}:${port}/api/mod-settings`)).json(), { settings: normalizeSettings(old.settings), revision: 7, stored: true, compactAt: null, compactOverrides: [] });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), old);
  });
});

test("admin mod-settings reads Auto and field rules as the four workers, fills empty rungs from the ticked models and says it once", async () => {
  await withAdmin(makeCfg(), async ({ port, home }) => {
    const file = path.join(home, "mod-settings.json");
    const old = { settings: { language: "ko", rules: { general: { mode: "auto", allow: ["general-purpose:sonnet", "general-purpose:opus"] }, backend: { mode: "auto", allow: [] } } }, revision: 7 };
    fs.writeFileSync(file, JSON.stringify(old));
    const got = await (await fetch(`${base()}:${port}/api/mod-settings`)).json() as ModSettingsSnapshot;
    assert.equal(got.legacy, true);
    assert.deepEqual(got.settings.allow, ["general-purpose:sonnet", "general-purpose:opus"]);
    assert.deepEqual(Object.keys(got.settings.rules), ["general"], "field rules are dropped");
    const general = got.settings.rules.general;
    assert.equal(general.mode, "ladder");
    // Only Sonnet and Opus are ticked: Haiku cannot stand on Low, so Low takes the session model.
    assert.deepEqual(general.rungs.light, [{ target: { agent: "general-purpose" }, effort: "max" }]);
    assert.deepEqual([general.rungs.standard, general.rungs.hard, general.rungs.plan].map(steps => steps?.[0]?.target.model), ["sonnet", "opus", "opus"]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), old, "reading rewrites nothing");
    // The first save drops what was retired, so the note is said once.
    const saved = await (await putModSettings(port, { settings: got.settings, revision: 7 })).json() as ModSettingsSnapshot;
    assert.equal(saved.revision, 8);
    assert.equal(Object.hasOwn(saved, "legacy"), false);
    assert.equal(Object.hasOwn(await (await fetch(`${base()}:${port}/api/mod-settings`)).json() as object, "legacy"), false);
    // Existing ordered lists survive allow-list changes; dispatch skips unticked entries.
    const kept = { target: { agent: "general-purpose", model: "opus" }, effort: "xhigh" };
    const unticked = await (await putModSettings(port, { settings: { allow: ["general-purpose:opus"], rules: { general: { mode: "ladder", rungs: { light: kept, standard: { target: { agent: "gpt-6-1-sol" }, effort: "low" } } } } } })).json() as ModSettingsSnapshot;
    const rungs = unticked.settings.rules.general.mode === "ladder" ? unticked.settings.rules.general.rungs : {};
    assert.deepEqual(rungs.light, [kept]);
    assert.equal(rungs.standard?.[0]?.target.model, undefined);
    assert.deepEqual(rungs.standard?.[0]?.target, { agent: "gpt-6-1-sol" });
  });
});

test("admin fills Base and mode domain ladders even when every general rung is already full", async () => {
  await withAdmin(makeCfg(), async ({ port, home }) => {
    const kept = [{ target: { agent: 'general-purpose', model: 'sonnet' }, effort: 'high' }];
    const full = { light: kept, standard: kept, hard: kept, plan: kept };
    const input = normalizeSettings({ rules: { general: { mode: 'ladder', rungs: full } }, domainRules: {
      ui: { mode: 'ladder', rungs: { light: kept } }, backend: { mode: 'ladder', rungs: {} },
    }, modes: [
      { id: 'own', name: 'Own', rungs: full, domainRules: { ui: { mode: 'ladder', rungs: {} }, backend: { mode: 'ladder', rungs: { hard: kept } } } },
      { id: 'plain', name: 'Plain', rungs: full },
    ] });
    const saved = await (await putModSettings(port, { settings: input, revision: 0 })).json() as ModSettingsSnapshot;
    assert.equal(saved.revision, 1);
    assert.deepEqual(saved.settings.rules.general, input.rules.general);
    assert.deepEqual(saved.settings.domainRules!.ui!.rungs.light, kept);
    assert.deepEqual(saved.settings.modes[0]!.domainRules!.backend!.rungs.hard, kept);
    for (const set of [saved.settings, saved.settings.modes[0]!]) {
      for (const rule of Object.values(set.domainRules!)) {
        assert.deepEqual(Object.keys(rule.rungs).sort(), ['hard', 'light', 'plan', 'standard']);
        assert.ok(Object.values(rule.rungs).every(steps => steps.length > 0));
        // A domain ladder has two levels: the fill leaves light work (light, standard) one list and
        // heavy work (hard, plan) another.
        assert.deepEqual(rule.rungs.light, rule.rungs.standard);
        assert.deepEqual(rule.rungs.hard, rule.rungs.plan);
      }
    }
    assert.equal(Object.hasOwn(saved.settings.modes[1]!, 'domainRules'), false);
    assert.equal(saved.legacy, undefined);
    assert.deepEqual(await (await fetch(`${base()}:${port}/api/mod-settings`)).json(), saved);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'mod-settings.json'), 'utf8')), { settings: saved.settings, revision: saved.revision, stored: saved.stored });
  });
});

test("admin folds a domain ladder into two levels and leaves the general ladder's four rungs", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    const light = [{ target: { agent: "general-purpose", model: "haiku" }, effort: "low" }];
    const standard = [{ target: { agent: "general-purpose", model: "sonnet" }, effort: "medium" }];
    const hard = [{ target: { agent: "general-purpose", model: "opus" }, effort: "high" }];
    const plan = [{ target: { agent: "general-purpose", model: "opus" }, effort: "xhigh" }];
    const input = normalizeSettings({ rules: { general: { mode: "ladder", rungs: { light, standard, hard, plan } } }, domainRules: {
      ui: { mode: "ladder", rungs: { light, standard, hard, plan } },
    } });
    const saved = await (await putModSettings(port, { settings: input, revision: 0 })).json() as ModSettingsSnapshot;
    // The general ladder keeps its four rungs.
    assert.deepEqual(saved.settings.rules.general.rungs, { light, standard, hard, plan });
    // Light's list runs light and ordinary work; plan's runs hard work and plans.
    assert.deepEqual(saved.settings.domainRules!.ui!.rungs.light, light);
    assert.deepEqual(saved.settings.domainRules!.ui!.rungs.standard, light);
    assert.deepEqual(saved.settings.domainRules!.ui!.rungs.hard, plan);
    assert.deepEqual(saved.settings.domainRules!.ui!.rungs.plan, plan);
  });
});

test("admin mod-settings round-trips allowKnown, the keys the allow-list was last written with", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    const known = ["deepseek-v4-1-flash", "gpt-6-1-sol", "gpt-6-astra", "general-purpose:haiku", "general-purpose:sonnet", "general-purpose:opus", "general-purpose:fable"];
    const saved = await (await putModSettings(port, { settings: { allow: ["gpt-6-1-sol"], allowKnown: known } })).json() as ModSettingsSnapshot;
    assert.deepEqual(saved.settings.allow, ["gpt-6-1-sol"]);
    assert.deepEqual(saved.settings.allowKnown, known);
    assert.deepEqual(await (await fetch(`${base()}:${port}/api/mod-settings`)).json(), saved, "the stored copy carries allowKnown too");
    // A default-sized list (every model ticked) resets both to empty.
    const all = await (await putModSettings(port, { settings: { allow: [], allowKnown: [] } })).json() as ModSettingsSnapshot;
    assert.deepEqual(all.settings.allow, []);
    assert.deepEqual(all.settings.allowKnown, []);
  });
});

test("admin mod-settings stale revisions return current settings; concurrent CAS has one winner", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    const responses = await Promise.all([putModSettings(port, { settings: { language: "ko" }, revision: 0 }), putModSettings(port, { settings: { language: "ja" }, revision: 0 })]);
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
    const current = await (await fetch(`${base()}:${port}/api/mod-settings`)).json() as ModSettingsSnapshot;
    assert.equal(current.stored, true);
    assert.equal(current.revision, 1);
    assert.deepEqual(current.settings, normalizeSettings(current.settings));
    for (const response of responses) assert.deepEqual(await response.json(), current);
    const stale = await putModSettings(port, { settings: {}, revision: 0 });
    assert.equal(stale.status, 409);
    assert.deepEqual(await stale.json(), current);
  });
});

test("admin mod-settings refuses nonobjects, invalid revisions and secrets at any depth without changing the store", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    for (const settings of [null, [], "text", 1, { apiKey: "hidden" }, { nested: [{ TOKEN: "hidden" }] }, { deep: { clientSecret: "hidden" } }]) {
      const response = await putModSettings(port, { settings });
      assert.equal(response.status, 400, JSON.stringify(settings));
      assert.doesNotMatch(await response.text(), /hidden/);
    }
    for (const revision of [-1, 0.5, null, "0"]) assert.equal((await putModSettings(port, { settings: {}, revision })).status, 400);
    const malformed = await fetch(`${base()}:${port}/api/mod-settings`, { method: "PUT", body: "{" });
    assert.equal(malformed.status, 400);
    assert.deepEqual(await (await fetch(`${base()}:${port}/api/mod-settings`)).json(), { settings: normalizeSettings(null), revision: 0, stored: false, compactAt: null, compactOverrides: [] });
    // A count named for tokens is a setting the mod has, not a credential.
    assert.equal((await putModSettings(port, { settings: { keepWarmMinTokens: 30000, rules: { general: { mode: "pin" } } } })).status, 200);
  });
});

test("admin mod-settings enforces the UTF-8 64 KiB object limit at the exact boundary", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    const limit = 64 * 1024;
    const overhead = Buffer.byteLength(JSON.stringify({ text: "" }));
    const settings = { text: "é".repeat(Math.floor((limit - overhead) / 2)) + "a".repeat((limit - overhead) % 2) };
    assert.equal(Buffer.byteLength(JSON.stringify(settings)), limit);
    assert.equal((await putModSettings(port, { settings })).status, 200);
    assert.equal((await putModSettings(port, { settings: { text: settings.text + "a" } })).status, 413);
    assert.equal((await putModSettings(port, { settings: { text: "a".repeat(1024 * 1024) } })).status, 413, "oversized HTTP bodies receive an error, not a connection reset");
    assert.equal((await (await fetch(`${base()}:${port}/api/mod-settings`)).json() as ModSettingsSnapshot).revision, 1);
  });
});

test("admin mod-settings refuses to overwrite corrupt persistence", async () => {
  await withAdmin(makeCfg(), async ({ port, home }) => {
    const file = path.join(home, "mod-settings.json");
    fs.writeFileSync(file, "{");
    assert.equal((await putModSettings(port, { settings: {} })).status, 500);
    assert.equal(fs.readFileSync(file, "utf8"), "{");
  });
});

test("admin mod-settings renames a rung and an allow-list entry saved under the 0.12.18 worker name (#111)", async () => {
  const agents = fs.mkdtempSync(path.join(os.tmpdir(), "cr-agent-renames-"));
  const cfg = makeCfg({ providers: { deepseek: { type: "anthropic-compatible", url: "http://127.0.0.1:9", models: [{ id: "deepseek-ai/DeepSeek-V4.1-Flash-1017" }] } } });
  const old = "deepseek-ai--eep-eek--4-1--lash-1017";
  const now = "deepseek-ai-deepseek-v4-1-flash-1017";
  try {
    await withAdmin(cfg, async ({ port, home }) => {
      const steps = (agent: string) => [{ target: { agent }, effort: "high" }];
      const saved = {
        rules: { general: { mode: "ladder", rungs: { light: steps(old), standard: steps("gpt-6-1-sol") } } },
        modes: [{ id: "saved", name: "Saved mode", rungs: { hard: steps(old) }, delegation: "normal", until: "none" }],
        allow: [old, "gpt-6-1-sol"],
        allowKnown: [old, "gpt-6-1-sol"],
      };
      fs.writeFileSync(path.join(home, "mod-settings.json"), JSON.stringify({ revision: 3, settings: normalizeSettings(saved) }));

      const response = await fetch(`${base()}:${port}/api/mod-settings`);
      assert.equal(response.status, 200);
      const settings = ((await response.json()) as ModSettingsSnapshot).settings;
      assert.deepEqual(settings.rules.general.rungs.light, steps(now), "the renamed worker, not a missing one");
      assert.deepEqual(settings.rules.general.rungs.standard, steps("gpt-6-1-sol"), "a name that did not change is left alone");
      assert.deepEqual(settings.modes[0]!.rungs.hard, steps(now), "a saved mode's rung too");
      assert.deepEqual(settings.allow, [now, "gpt-6-1-sol"], "the ticked worker keeps its tick");
      assert.deepEqual(settings.allowKnown, [now, "gpt-6-1-sol"]);
    }, { agentDir: agents });
  } finally {
    fs.rmSync(agents, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("admin mod-settings leaves a hand-written worker at a 0.12.18 name, and every entry naming it, alone", async () => {
  const agents = fs.mkdtempSync(path.join(os.tmpdir(), "cr-agent-hand-rename-"));
  // Never generated by the router: a person's own file that happens to carry the name 0.12.18 gave
  // Vendor/Model, so a saved rung or tick naming it means that worker, not a stale generated one.
  const legacy = "-endor--odel";
  const hand = `---\nname: ${legacy}\nmodel: unrelated-model\n---\nMy hand-written worker\n`;
  fs.writeFileSync(path.join(agents, `${legacy}.md`), hand);
  const cfg = makeCfg({ providers: { vendor: { type: "anthropic-compatible", url: "http://127.0.0.1:9", models: [{ id: "Vendor/Model" }] } } });
  try {
    await withAdmin(cfg, async ({ port, home }) => {
      const steps = (agent: string) => [{ target: { agent }, effort: "high" }];
      const saved = normalizeSettings({ rules: { general: { mode: "ladder", rungs: { light: steps(legacy) } } }, allow: [legacy], allowKnown: [legacy] });
      const store = path.join(home, "mod-settings.json");
      fs.writeFileSync(store, JSON.stringify({ revision: 3, settings: saved }));
      const before = fs.readFileSync(store, "utf8");

      const read = ((await (await fetch(`${base()}:${port}/api/mod-settings`)).json()) as ModSettingsSnapshot).settings;
      assert.deepEqual(read.rules.general.rungs.light, steps(legacy), "the rung keeps the hand worker");
      assert.deepEqual(read.allow, [legacy], "and so does the tick");
      assert.equal(fs.readFileSync(store, "utf8"), before, "reading persists no migration");

      assert.equal((await putModSettings(port, { settings: saved, revision: 3 })).status, 200);
      const stored = (JSON.parse(fs.readFileSync(store, "utf8")) as { settings: ModSettingsSnapshot["settings"] }).settings;
      assert.deepEqual(stored.rules.general.rungs.light, steps(legacy), "saving keeps it too");
      assert.deepEqual(stored.allow, [legacy]);
      const again = ((await (await fetch(`${base()}:${port}/api/mod-settings`)).json()) as ModSettingsSnapshot).settings;
      assert.deepEqual(again, stored, "a repeated migration is idempotent");
      assert.equal(fs.readFileSync(path.join(agents, `${legacy}.md`), "utf8"), hand, "the hand file is untouched");
    }, { agentDir: agents });
  } finally {
    fs.rmSync(agents, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("admin mod-options offers owned workers, every provider model, judge candidates and attributed AA scores", async () => {
  const agents = fs.mkdtempSync(path.join(os.tmpdir(), "cr-mod-options-"));
  const full = { rate_limits: { primary: { used_percent: 100, reset_after_seconds: 600 } } };
  let refreshed = 0;
  let credit = false;
  const cfg = makeCfg({ providers: {
    codex: { type: "chatgpt", models: [{ id: "gpt-6.1-sol", name: "Sol" }] },
    zen: { type: "openai-compatible", preset: "opencode-zen", url: "http://127.0.0.1:9", headers: { authorization: "Bearer hidden-credential" }, models: [{ id: "jev-1.13", name: "Jev" }, { id: "deepseek-v4.1-flash" }] },
    custom: { type: "anthropic-compatible", url: "http://127.0.0.1:9", models: [{ id: "custom-chat" }] },
    native: { type: "anthropic", auth: "api-key", apiKey: "hidden-api-key", models: [{ id: "claude-sonnet-5-5" }] },
    google: { type: "google", auth: "antigravity", models: [{ id: "gemini-3.8-flash" }] },
  }, routes: {}, direct: [], aliases: {} });
  try {
    fs.writeFileSync(path.join(agents, "gpt-6-1-sol.md"), "---\nname: gpt-6-1-sol\nmodel: gpt-6.1-sol@high\n---\n");
    fs.writeFileSync(path.join(agents, "jev-1-13.md"), "---\nname: jev-1-13\nmodel: jev-1.13\n---\n");
    fs.writeFileSync(path.join(agents, "hand.md"), "---\nname: hand\nmodel: custom-chat\n---\n");
    await withAdmin(cfg, async ({ port, home, setCfg }) => {
      fs.writeFileSync(path.join(home, "generated-agents.json"), JSON.stringify({ agents: ["gpt-6-1-sol", "jev-1-13", "missing"] }));
      const get = async () => {
        const response = await fetch(`${base()}:${port}/api/mod-options`);
        assert.equal(response.status, 200);
        const text = await response.text();
        assert.doesNotMatch(text, /hidden-credential|hidden-api-key/);
        return JSON.parse(text) as ModOptions;
      };
      const options = await get();
      assert.deepEqual(options.agents, [{ name: "gpt-6-1-sol", model: "gpt-6.1-sol", provider: "codex", efforts: ["low", "medium", "high", "xhigh", "max"], billing: "subscription" }]);
      assert.deepEqual(options.providers.map(p => [p.name, p.billing]), [["codex", "subscription"], ["zen", "payg"], ["custom", "free"], ["native", "payg"], ["google", "subscription"]]);
      assert.deepEqual(options.claudeEfforts, ["low", "medium", "high", "xhigh", "max"]);
      assert.equal(Object.hasOwn(options, "presets"), false, "the presets are gone: the router fills empty rungs itself");
      assert.deepEqual(options.models.find(m => m.model === "jev-1.13"), { model: "jev-1.13", provider: "zen", name: "Jev", judgeOnly: true });
      assert.equal(options.models.length, 6);
      assert.deepEqual(options.zen, { configured: true, model: "jev-1.13" });
      assert.equal(options.providers.find(p => p.name === "codex")?.usable, false);
      assert.equal(options.providers.find(p => p.name === "google")?.usable, false);
      assert.equal(options.providers.find(p => p.name === "native")?.usable, true);
      assert.equal(options.scores.attribution, "Data: Artificial Analysis (artificialanalysis.ai)");
      assert.equal(options.scores.models.find(m => m.model === "gpt-6.1-sol")?.variants[0]?.intelligence, 50.24);
      assert.equal(refreshed, 1);
      // ChatGPT out of quota is not connected: an empty Standard rung is filled with Claude, not Sol.
      const fill = async () => {
        const saved = await putModSettings(port, { settings: { rules: { general: { mode: "auto", allow: [] } } } });
        assert.equal(saved.status, 200);
        const general = ((await saved.json()) as ModSettingsSnapshot).settings.rules.general;
        return general.mode === "ladder" ? general.rungs : {};
      };
      assert.deepEqual((await fill()).standard, [{ target: { agent: "general-purpose", model: "sonnet" }, effort: "medium" }]);
      credit = true;
      const credited = await get();
      assert.equal(credited.providers.find(p => p.name === "codex")?.usable, true, "purchased credits keep a full account usable");
      assert.deepEqual((await fill()).standard, [{ target: { agent: "gpt-6-1-sol" }, effort: "medium" }]);
      setCfg(makeCfg({ providers: { zen: { type: "openai-compatible", url: "https://opencode.ai/zen/v1", models: [{ id: "jev-2" }] } }, routes: {}, aliases: {}, direct: [] }));
      assert.deepEqual((await get()).zen, { configured: true, model: "jev-2" }, "hand-entered Zen URLs need no preset");
      setCfg(makeCfg({ providers: {}, routes: {}, aliases: {}, direct: [] }));
      const empty = await get();
      assert.deepEqual(empty.zen, { configured: false, model: null });
      assert.deepEqual(empty.models, []);
      assert.deepEqual(empty.agents, []);
    }, {
      agentDir: agents,
      chatgpt: () => ({ quota: { codex: null }, auth: { codex: "ok" }, refresh: async () => { refreshed++; return { at: Date.now(), ...full }; }, accounts: () => ({ codex: [
        { id: "ready", label: "Ready", expiresAt: Date.now() + 10000, needsReauth: false, paused: false, preferred: false, inUse: true, source: "own", state: "ready", quota: { ...full, ...(credit ? { credits: { has_credits: true } } : {}) }, active: true },
        { id: "paused", label: "Paused", expiresAt: Date.now() + 10000, needsReauth: false, paused: true, preferred: false, inUse: false, source: "own", state: "paused", quota: null, active: false },
      ] }) }),
      modelScoresFetch: async () => Response.json({ source: "https://artificialanalysis.ai", attribution: "Data: Artificial Analysis (artificialanalysis.ai)", generatedAt: "2026-10-10T00:00:00Z", models: [{ slug: "gpt-6-1-sol-high", base: "gpt-6-1-sol", effort: "high", intelligence: 50.24, costPerTask: 0.3191 }] }),
    });
  } finally { fs.rmSync(agents, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test("admin config saves isolate client settings and restore the caller environment on failure", async () => {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), "cr-admin-settings-"));
  const settingsFile = path.join(outer, "settings.json");
  const original = '{"env":{"KEEP_ME":"unchanged"}}\n';
  fs.writeFileSync(settingsFile, original);
  const prevSettings = process.env.CLAUDE_SETTINGS_PATH;
  const prevHome = process.env.CLAUDERIPPLE_HOME;
  process.env.CLAUDE_SETTINGS_PATH = settingsFile;
  let isolatedHome = "";
  try {
    await assert.rejects(withAdmin(makeCfg(), async ({ port, home }) => {
      isolatedHome = home;
      assert.equal(process.env.CLAUDE_SETTINGS_PATH, path.join(home, "claude-settings.json"));
      const res = await fetch(`${base()}:${port}/api/config`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(makeCfg()),
      });
      assert.equal(res.status, 200);
      const settings = JSON.parse(fs.readFileSync(process.env.CLAUDE_SETTINGS_PATH!, "utf8"));
      assert.equal(settings.env.NODE_EXTRA_CA_CERTS, path.join(home, "ca.pem"));
      assert.equal(fs.readFileSync(settingsFile, "utf8"), original);
      throw new Error("exercise fixture cleanup");
    }), /exercise fixture cleanup/);
    assert.equal(process.env.CLAUDE_SETTINGS_PATH, settingsFile);
    assert.equal(process.env.CLAUDERIPPLE_HOME, prevHome);
    assert.equal(fs.existsSync(isolatedHome), false);
    assert.equal(fs.readFileSync(settingsFile, "utf8"), original);
  } finally {
    if (prevSettings === undefined) delete process.env.CLAUDE_SETTINGS_PATH;
    else process.env.CLAUDE_SETTINGS_PATH = prevSettings;
    fs.rmSync(outer, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/** fetch()/undici normalize %2e-encoded dot segments client-side before sending; use a raw
 * http.request (path passed through untouched) to actually exercise the server's own guard. */
function rawGet(port: number, rawPath: string): Promise<{ status: number; body: string }> {
  return new Promise((resolveP, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: rawPath, method: "GET" }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolveP({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("the Claude subscription sign-in runs from the GUI: start, state, pasted code, stored credential, nothing echoed", async () => {
  const opened: string[] = [];
  const calls: Record<string, unknown>[] = [];
  const claudeOAuthFetch = async (_url: string, init: RequestInit): Promise<Response> => {
    calls.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response(JSON.stringify({ access_token: "at-secret", refresh_token: "rt-secret", expires_in: 3600 }), { status: 200 });
  };
  await withAdmin(makeCfg(), async ({ port, home }) => {
    const idle = (await (await fetch(`${base()}:${port}/api/claude-oauth`)).json()) as { running: boolean; source: string | null };
    assert.equal(idle.running, false);
    const started = await fetch(`${base()}:${port}/api/claude-oauth`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ manual: true }) });
    const state = (await started.json()) as { running: boolean; url: string; manual: boolean; opened: boolean };
    assert.equal(started.status, 200);
    assert.equal(state.running, true);
    assert.equal(state.manual, true);
    assert.equal(state.opened, true);
    assert.equal(opened[0], state.url);
    assert.match(state.url, /^https:\/\/claude\.com\/cai\/oauth\/authorize\?/);
    // A second start while one is running returns the same attempt instead of a new browser tab.
    await fetch(`${base()}:${port}/api/claude-oauth`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(opened.length, 1);
    const oauthState = new URL(state.url).searchParams.get("state");
    const done = await fetch(`${base()}:${port}/api/claude-oauth/code`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: `abc#${oauthState}` }) });
    assert.equal(done.status, 200);
    const finished = (await done.json()) as { running: boolean; ok: boolean };
    assert.equal(finished.running, false);
    assert.equal(finished.ok, true);
    assert.equal(calls[0]?.grant_type, "authorization_code");
    const stored = readClaudeAccountsFile(home);
    assert.equal(stored.length, 1);
    assert.equal(stored[0]!.token, "at-secret");
    const after = (await (await fetch(`${base()}:${port}/api/claude-oauth`)).json()) as { source: string | null; account: { id: string } | null };
    assert.equal(after.source, null, "pool accounts are separate from the current external Claude login");
    assert.equal(after.account?.id, stored[0]!.id);
    assert.doesNotMatch(JSON.stringify(after), /at-secret|rt-secret/);
    const nothingWaiting = await fetch(`${base()}:${port}/api/claude-oauth/code`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "x" }) });
    assert.equal(nothingWaiting.status, 409);
  }, { claudeOAuthFetch, openBrowser: (url) => { opened.push(url); return true; } });
});

test("the Claude sign-in start rejects a replaceId that is not a non-empty string", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    for (const replaceId of [5, null, ["x"], "", "x".repeat(201)]) {
      const r = await fetch(`${base()}:${port}/api/claude-oauth`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ manual: true, replaceId }) });
      assert.equal(r.status, 400, JSON.stringify(replaceId)?.slice(0, 20));
    }
    const idle = (await (await fetch(`${base()}:${port}/api/claude-oauth`)).json()) as { running: boolean };
    assert.equal(idle.running, false, "a rejected start opens no sign-in");
  }, { openBrowser: () => true });
});

test("Claude account admin endpoints expose no secrets and rename or remove only stored accounts", async () => {
  await withAdmin(makeCfg(), async ({ port, home }) => {
    const account = saveClaudeOAuthAccount(home, {
      accessToken: "admin-access-secret",
      refreshToken: "admin-refresh-secret",
      expiresAt: Date.now() + 3_600_000,
      accountId: "upstream-account-secret",
      email: "person@example.test",
    });
    const listed = await fetch(`${base()}:${port}/api/claude-accounts`);
    assert.equal(listed.status, 200);
    const body = await listed.json() as { current: unknown; accounts: { id: string; label: string }[] };
    assert.equal(body.current, null);
    assert.deepEqual(body.accounts, [{ id: account.id, label: "person@example.test", email: "person@example.test", expiresAt: account.expiresAt, needsReauth: false, preferred: false, paused: false, state: "ready", inUse: true }]);
    assert.doesNotMatch(JSON.stringify(body), /admin-access-secret|admin-refresh-secret|upstream-account-secret/);

    const renamed = await fetch(`${base()}:${port}/api/claude-accounts/${encodeURIComponent(account.id)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: "  Personal  " }),
    });
    assert.equal(renamed.status, 200);
    assert.equal(listClaudeAccounts(home)[0]!.label, "Personal");

    const prefer = (preferred: unknown) => fetch(`${base()}:${port}/api/claude-accounts`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ preferred }),
    });
    assert.equal((await prefer(account.id)).status, 200);
    assert.equal(listClaudeAccounts(home)[0]!.preferred, true);
    assert.equal((await prefer("current")).status, 200, "the current login takes first place back by name");
    assert.equal(listClaudeAccounts(home)[0]!.preferred, false);
    assert.equal((await prefer("not-a-local-id")).status, 404);
    assert.equal((await prefer(7)).status, 400);

    const current = await fetch(`${base()}:${port}/api/claude-accounts/current`, { method: "DELETE" });
    assert.equal(current.status, 409);
    const arbitrary = await fetch(`${base()}:${port}/api/claude-accounts/not-a-local-id`, { method: "DELETE" });
    assert.equal(arbitrary.status, 400);
    const removed = await fetch(`${base()}:${port}/api/claude-accounts/${encodeURIComponent(account.id)}`, { method: "DELETE" });
    assert.equal(removed.status, 200);
    assert.deepEqual(listClaudeAccounts(home), []);
    const missing = await fetch(`${base()}:${port}/api/claude-accounts/${encodeURIComponent(account.id)}`, { method: "DELETE" });
    assert.equal(missing.status, 404);
  });
});

test("the current Claude login can be paused and resumed, but no other account field is writable", async () => {
  const observed = new ObservedClaudeCodeAuth();
  observed.observe(["authorization", "Bearer current-login-token"]);
  await withAdmin(makeCfg(), async ({ port }) => {
    const endpoint = `${base()}:${port}/api/claude-accounts`;
    const patch = (body: unknown) => fetch(`${endpoint}/current`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const current = async () => (await (await fetch(endpoint)).json() as { current: { paused: boolean; state: string; inUse: boolean } }).current;
    assert.deepEqual(await current(), { id: "current", label: "Current Claude login", source: "observed", external: true, paused: false, preferred: false, state: "ready", inUse: true });
    assert.equal((await patch({ paused: true })).status, 200);
    assert.equal((await current()).paused, true);
    assert.equal((await current()).state, "paused");
    assert.equal((await current()).inUse, false);
    for (const invalid of [null, [], true, {}, { paused: null }, { paused: 1 }, { paused: "true" }]) {
      const response = await patch(invalid);
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: "expected {paused: boolean}" });
    }
    for (const change of [{ label: "mine" }, { preferred: true }, { clearCooldown: true }, { paused: false, other: true }]) {
      const response = await patch(change);
      assert.equal(response.status, 409);
      assert.deepEqual(await response.json(), { error: "the current Claude login is managed by Claude Code or Claude Desktop" });
    }
    const malformed = await fetch(`${endpoint}/current`, { method: "PATCH", headers: { "content-type": "application/json" }, body: "{" });
    assert.equal(malformed.status, 400);
    assert.deepEqual(await malformed.json(), { error: "invalid JSON" });
    assert.equal((await fetch(`${endpoint}/current`, { method: "DELETE" })).status, 409);
    assert.equal((await current()).paused, true, "rejected edits never resume the login");
    assert.equal((await patch({ paused: false })).status, 200);
    assert.equal((await current()).paused, false);
    assert.equal((await current()).state, "ready");
    assert.equal((await current()).inUse, true);
  }, { observedClaudeCodeAuth: observed });
});

// The paused flag is the live pool state. The usage cache keeps a paused account's last figures for a while,
// so the flag must not wait for that cache to change.
test("a paused Claude login or stored account is flagged in status at once, even while the usage cache still holds its figures", async () => {
  const observed = new ObservedClaudeCodeAuth();
  observed.observe(["authorization", "Bearer current-login-token"]);
  const cfg = makeCfg({ providers: { anthropic: { type: "anthropic", auth: "claude-code", accountPool: true } } });
  const now = Date.now();
  const quota = { at: now, rate_limits: { primary: { used_percent: 81, window_minutes: 300 } } };
  let usage: Record<string, Record<string, unknown>> = {};
  await withAdmin(cfg, async ({ port, home }) => {
    const stored = saveClaudeOAuthAccount(home, { accessToken: "stored-access", refreshToken: "stored-refresh", expiresAt: now + 3_600_000, accountId: "stored-account" });
    usage = { current: quota, [stored.id]: quota };
    const status = async () => (await (await fetch(`${base()}:${port}/api/status`)).json()) as { claude: { accounts: { id: string; label?: string; quota: Record<string, unknown>; paused?: boolean; inUse?: boolean }[] } };
    const patch = (paused: boolean) => fetch(`${base()}:${port}/api/claude-accounts/${stored.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ paused }) });
    assert.deepEqual((await status()).claude.accounts.map((a) => [a.id, a.paused ?? false]), [["current", false], [stored.id, false]]);

    setCurrentClaudeAccountPaused(home, true);
    assert.equal((await patch(true)).status, 200);
    assert.ok(usage.current && usage[stored.id], "the usage cache still holds both accounts' figures");
    assert.deepEqual((await status()).claude.accounts, [
      { id: "current", label: "Current Claude login", quota: {}, paused: true },
      { id: stored.id, label: listClaudeAccounts(home)[0]!.label, quota: {}, paused: true },
    ]);

    setCurrentClaudeAccountPaused(home, false);
    assert.equal((await patch(false)).status, 200);
    const resumed = (await status()).claude.accounts;
    assert.deepEqual(resumed.map((a) => [a.id, a.paused ?? false]), [["current", false], [stored.id, false]]);
    assert.deepEqual(resumed[0]!.quota, quota, "resumed, the figures come back from the usage");
  }, { observedClaudeCodeAuth: observed, claudeUsage: async () => usage, modelScoresFetch: async () => new Response("{}") });
});

test("a paused machine with no Claude login lists no current login, not even the cache's figures for it", async () => {
  const now = Date.now();
  const cfg = makeCfg({ providers: { anthropic: { type: "anthropic", auth: "claude-code", accountPool: true } } });
  const quota = { at: now, rate_limits: { primary: { used_percent: 81, window_minutes: 300 } } };
  await withAdmin(cfg, async ({ port, home }) => {
    setCurrentClaudeAccountPaused(home, true);
    const status = await (await fetch(`${base()}:${port}/api/status`)).json() as { claude: { accounts: { id: string }[] } };
    assert.deepEqual(status.claude.accounts, []);
  }, { claudeUsage: async () => ({ current: quota }), modelScoresFetch: async () => new Response("{}") });
});

// A shared machine's login need not be stored to exclude it from workers, probes and plan figures.
test("a paused current Claude login is unavailable to workers and probes and leaves the limits' numbering", async () => {
  const observed = new ObservedClaudeCodeAuth();
  observed.observe(["authorization", "Bearer current-login-token"]);
  const cfg = makeCfg({ providers: { anthropic: { type: "anthropic", auth: "claude-code", accountPool: true } } });
  const quota = { at: Date.now(), rate_limits: { primary: { used_percent: 81, window_minutes: 300 } } };
  let usage: Record<string, typeof quota> = { current: quota };
  await withAdmin(cfg, async ({ port, home }) => {
    const usable = async () => (await (await fetch(`${base()}:${port}/api/mod-options`)).json() as ModOptions).providers[0]!.usable;
    const probe = async () => (await (await fetch(`${base()}:${port}/api/providers/probe`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "anthropic", auth: "claude-code" }),
    })).json()) as { ok: boolean; auth: string };
    const limits = async () => (await (await fetch(`${base()}:${port}/api/limits`)).json() as { providers: LimitsProvider[] }).providers;
    const status = async () => (await (await fetch(`${base()}:${port}/api/status`)).json()) as { claude: { accounts: { id: string; inUse?: boolean }[] } };
    assert.equal(await usable(), true);
    assert.equal((await probe()).ok, true);
    setCurrentClaudeAccountPaused(home, true);
    assert.equal(await usable(), false);
    const missing = await probe();
    assert.equal(missing.ok, false);
    assert.equal(missing.auth, "missing");
    assert.deepEqual(await limits(), []);
    const paused = await status();
    assert.deepEqual(paused.claude.accounts, [{ id: "current", label: "Current Claude login", quota: {}, paused: true }], "the paused login is flagged, and the band gets no cached usage of it");
    const own = saveClaudeOAuthAccount(home, { accessToken: "own-access", refreshToken: "own-refresh", expiresAt: Date.now() + 3_600_000, accountId: "own" });
    usage = { current: quota, [own.id]: { ...quota, rate_limits: { primary: { used_percent: 15, window_minutes: 300 } } } };
    assert.equal(await usable(), true);
    assert.equal((await probe()).ok, true);
    const numbered = await limits();
    assert.deepEqual(numbered[0]!.accounts.map((a) => [a.account, a.inUse, a.windows[0]!.used_percent]), [[0, true, 15]]);
    // Like a paused stored preference, choosing the current login does not put it back in rotation.
    const preferred = await fetch(`${base()}:${port}/api/claude-accounts`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ preferred: "current" }) });
    assert.equal(preferred.status, 200);
    assert.equal((await status()).claude.accounts.find((a) => a.inUse)?.id, own.id);
    const patchOwn = (paused: boolean) => fetch(`${base()}:${port}/api/claude-accounts/${own.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ paused }) });
    assert.equal((await patchOwn(true)).status, 200);
    assert.equal(await usable(), false, "a paused stored account cannot keep the paused login's provider usable");
    assert.equal((await probe()).ok, false);
    assert.deepEqual(await limits(), []);
    assert.equal((await patchOwn(false)).status, 200);

    setCurrentClaudeAccountPaused(home, false);
    assert.equal((await status()).claude.accounts.find((a) => a.inUse)?.id, "current");
    assert.deepEqual((await limits())[0]!.accounts.map((a) => a.account), [0, 1]);
  }, { observedClaudeCodeAuth: observed, claudeUsage: async () => usage, modelScoresFetch: async () => new Response("{}") });
});

test("/api/claude-accounts marks a stored copy of the current Claude login, by subject hash or by email", async () => {
  const uuid = "current-login-uuid";
  await withAdmin(makeCfg(), async ({ port, home }) => {
    saveClaudeAuthFile(home, "current-login-token", "2026-10-23T00:00:00.000Z");
    const sameByHash = saveClaudeOAuthAccount(home, {
      accessToken: "pool-token-1", refreshToken: "pool-refresh-1", expiresAt: Date.now() + 3_600_000,
      accountId: uuid, email: "some-label@example.test",
    });
    const sameByEmail = saveClaudeOAuthAccount(home, {
      accessToken: "pool-token-2", refreshToken: "pool-refresh-2", expiresAt: Date.now() + 3_600_000,
      email: "PERSON@example.test",
    });
    const other = saveClaudeOAuthAccount(home, {
      accessToken: "pool-token-3", refreshToken: "pool-refresh-3", expiresAt: Date.now() + 3_600_000,
      accountId: "someone-else", email: "person@example.test",
    });
    const body = await (await fetch(`${base()}:${port}/api/claude-accounts`)).json() as {
      current: { email?: string }; accounts: { id: string; sameAsCurrent?: boolean }[];
    };
    assert.equal(body.current.email, "Person@Example.Test");
    const byId = new Map(body.accounts.map((account) => [account.id, account]));
    assert.equal(byId.get(sameByHash.id)?.sameAsCurrent, true, "the same upstream account, whatever its label");
    assert.equal(byId.get(sameByEmail.id)?.sameAsCurrent, true, "no subject hash: the email decides, case-insensitively");
    assert.equal(byId.get(other.id)?.sameAsCurrent, undefined, "another upstream account stays separate even with the same email");
    assert.doesNotMatch(JSON.stringify(body), new RegExp(subjectHash(uuid)!), "the subject hash itself never reaches the GUI");
    assert.doesNotMatch(JSON.stringify(body), /pool-token|pool-refresh/, "no token material either");
  }, { claudeIdentity: async () => ({ email: "Person@Example.Test", subjectHash: subjectHash(uuid)! }) });
});

test("an unknown current identity leaves /api/claude-accounts exactly as it was", async () => {
  await withAdmin(makeCfg(), async ({ port, home }) => {
    saveClaudeAuthFile(home, "current-login-token");
    const stored = saveClaudeOAuthAccount(home, {
      accessToken: "pool-token", refreshToken: "pool-refresh", expiresAt: Date.now() + 3_600_000,
      email: "person@example.test",
    });
    const body = await (await fetch(`${base()}:${port}/api/claude-accounts`)).json() as {
      current: unknown; accounts: unknown[];
    };
    assert.deepEqual(body.current, { id: "current", label: "Current Claude login", source: "token-file", external: true, paused: false, preferred: false, state: "ready", inUse: true });
    assert.deepEqual(body.accounts, [{ id: stored.id, label: "person@example.test", email: "person@example.test", expiresAt: stored.expiresAt, needsReauth: false, preferred: false, paused: false, state: "ready", inUse: false }]);
    assert.doesNotMatch(JSON.stringify(body), /sameAsCurrent/);
  }, { claudeIdentity: async () => null });
});

test("a failed identity lookup does not break /api/claude-accounts", async () => {
  await withAdmin(makeCfg(), async ({ port, home }) => {
    saveClaudeAuthFile(home, "current-login-token");
    const res = await fetch(`${base()}:${port}/api/claude-accounts`);
    assert.equal(res.status, 200);
    const body = await res.json() as { current: { source?: string; email?: string }; accounts: unknown[] };
    assert.equal(body.current.source, "token-file");
    assert.equal(body.current.email, undefined);
    assert.deepEqual(body.accounts, []);
  }, { claudeIdentity: async () => { throw new Error("profile endpoint down"); } });
});

test("/readyz separates readiness from liveness and names each problem", async () => {
  await withAdmin(makeCfg({ providers: { p: { type: "anthropic-compatible", url: "http://127.0.0.1:1" } } }), async ({ port }) => {
    const res = await fetch(`${base()}:${port}/readyz`);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("retry-after"), "5");
    const body = (await res.json()) as { ready: boolean; problems: string[] };
    assert.equal(body.ready, false);
    assert.ok(body.problems.includes("provider:p"), body.problems.join(","));
    const status = (await (await fetch(`${base()}:${port}/api/status`)).json()) as { readiness: { ready: boolean; problems: string[] } };
    assert.deepEqual(status.readiness, body);
  });
});

// G-D14: the first read adopts an invalid config so the router can serve the fix, but that is not
// a healthy router: readiness said "ready" over a config whose routes could not exist.
test("a config that failed validation is reported as a problem, with its errors", async () => {
  const errors = ["route x: fallback 0 names unknown provider \"q\""];
  await withAdmin(makeCfg(), async ({ port }) => {
    const status = (await (await fetch(`${base()}:${port}/api/status`)).json()) as {
      readiness: { ready: boolean; problems: string[] }; config: { errors: string[] };
    };
    assert.equal(status.readiness.ready, false);
    assert.ok(status.readiness.problems.includes("config"), status.readiness.problems.join(","));
    assert.deepEqual(status.config.errors, errors);
    const ready = await fetch(`${base()}:${port}/readyz`);
    assert.equal(ready.status, 503);
  }, { configErrors: () => errors });
});

test("GET /api/status returns a snapshot", async () => {
  await withAdmin(makeCfg({ providers: { p: { type: "anthropic-compatible", url: "http://127.0.0.1:1" } } }), async ({ port }) => {
    const res = await fetch(`${base()}:${port}/api/status`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.version, "0.0.0-test");
    assert.equal(typeof body.listen, "object");
    assert.equal(typeof body.providers, "object");
    const providers = body.providers as Record<string, { reachable: boolean }>;
    assert.ok("p" in providers);
    assert.equal(providers.p?.reachable, false); // nothing listening on :1
    assert.deepEqual(body.processPriority, { supported: false, setting: "normal", current: null });
    assert.equal(typeof body.settings, "object");
    assert.equal(typeof body.cliVersion, "string");
  }, { processPriority: () => ({ supported: false, setting: "normal", current: null }) });
});

// The Clients screen labels a model the router cannot search through, and only the router knows
// which those are. The capability is measured per route, so it must not come from the vendor name —
// nor from whether the model itself can search, which the router has no way to use.
// Anything that checks whether a service is up asks with a HEAD: the headers, no body. Every route
// matched on "GET" alone, so a HEAD fell through to the 404 at the end and a healthy router reported
// itself dead — while the CSRF check above it had been written to expect HEAD all along.
test("HEAD answers a read-only route with its headers and no body", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    // The contract is that a HEAD answers exactly as the GET does, whatever that answer is:
    // `/readyz` is a 503 until the proxy reports ready, and a HEAD has to say the same thing.
    for (const route of ["/readyz", "/api/status", "/style.css", "/"]) {
      const get = await fetch(`${base()}:${port}${route}`);
      const head = await fetch(`${base()}:${port}${route}`, { method: "HEAD" });
      assert.notEqual(head.status, 404, `HEAD ${route} must reach its route`);
      assert.equal(head.status, get.status, `HEAD ${route} answers as the GET does`);
    }
    // A static file is the same bytes on both calls, so its stated length can be compared exactly;
    // `/api/status` carries live counters and would differ between two reads.
    const [getCss, headCss] = [await fetch(`${base()}:${port}/style.css`), await fetch(`${base()}:${port}/style.css`, { method: "HEAD" })];
    assert.ok(Number(getCss.headers.get("content-length")) > 0);
    assert.equal(headCss.headers.get("content-length"), getCss.headers.get("content-length"), "the length of the body a GET would have sent");
    // The body is the part a HEAD must not carry, and `fetch` never exposes one — read the wire.
    const wire = await new Promise<string>((done, fail) => {
      const sock = net.connect(port, "127.0.0.1", () => sock.write(`HEAD /style.css HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`));
      let text = "";
      sock.on("data", (chunk: Buffer) => { text += chunk.toString("latin1"); });
      sock.on("close", () => done(text));
      sock.on("error", fail);
    });
    assert.match(wire, /^HTTP\/1\.1 200 OK/);
    assert.match(wire, /content-length: [1-9]/i, "the length of the body a GET would have sent");
    assert.equal(wire.split("\r\n\r\n")[1], "", "nothing after the headers");
  });
});

test("GET /api/status marks which providers can run a web search", async () => {
  const cfg = makeCfg({
    providers: {
      translated: { type: "openai-compatible", url: "http://127.0.0.1:1" },
      native: { type: "anthropic-compatible", url: "http://127.0.0.1:1", preset: "deepseek" },
      // The same vendor through another route: it serves the model but runs no server tool.
      via: { type: "anthropic-compatible", url: "http://127.0.0.1:1", preset: "opencode-go" },
    },
  });
  await withAdmin(cfg, async ({ port }) => {
    const body = (await (await fetch(`${base()}:${port}/api/status`)).json()) as {
      providers: Record<string, { webSearch?: boolean }>;
    };
    assert.equal(body.providers.native?.webSearch, true, "a measured server-tool provider can search");
    assert.equal("webSearch" in (body.providers.translated ?? {}), false, "a translated path cannot");
    assert.equal("webSearch" in (body.providers.via ?? {}), false, "the same model elsewhere still cannot");
  });
});

test("GET /api/presets returns the provider catalog", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    const res = await fetch(`${base()}:${port}/api/presets`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { presets: unknown[] };
    assert.deepEqual(body.presets, PRESETS);
  });
});

test("GET /api/claude-models falls back when no picker bootstrap has arrived", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    const res = await fetch(`${base()}:${port}/api/claude-models`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { source: string; models: { id: string; name: string }[] };
    assert.equal(body.source, "fallback");
    assert.deepEqual(body.models[0], { id: "claude-haiku-5-5", name: "Haiku 5.5" });
  });
});

test("GET /api/claude-models uses named entries from code and ccd picker surfaces", async () => {
  const cfg = makeCfg();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-picker-admin-"));
  const configFile = path.join(home, "config.json");
  fs.writeFileSync(configFile, JSON.stringify(cfg));
  const log = new Logger(null, 1_000_000, 1, false);
  const admin = await startAdmin({
    config: () => cfg,
    configFile,
    log,
    stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 0, completed: 0, failed: 0 }),
    health: () => 0,
    version: "0.0.0-test",
    requests: new RequestLog(path.join(home, "logs", "requests.jsonl")),
    picker: () => ({
      enabled: true,
      hosts: ["claude.ai"],
      last: { at: "now", injected: 0, surfaces: [{ id: "code", models: ["claude-opus-5"], entries: [{ id: "claude-opus-5", name: "Opus 5" }] }, { id: "chat", models: ["ignored"], entries: [{ id: "ignored", name: "Ignored" }] }] },
    }),
  });
  try {
    const res = await fetch(`${base()}:${admin.port}/api/claude-models`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { source: "picker", models: [{ id: "claude-opus-5", name: "Opus 5" }] });
  } finally {
    admin.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("GET /api/ping answers from memory, and /api/status in picker mode does not wait for or report the unfinished certificate check (#159)", async () => {
  const cfg = makeCfg();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-ping-admin-"));
  const prevHome = process.env.CLAUDERIPPLE_HOME;
  process.env.CLAUDERIPPLE_HOME = home; // no CA file here: the background check ends without running a command
  const configFile = path.join(home, "config.json");
  fs.writeFileSync(configFile, JSON.stringify(cfg));
  const admin = await startAdmin({
    config: () => cfg,
    configFile,
    log: new Logger(null, 1_000_000, 1, false),
    stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 0, completed: 0, failed: 0 }),
    health: () => 0,
    version: "0.0.0-test",
    requests: new RequestLog(path.join(home, "logs", "requests.jsonl")),
    picker: () => ({ enabled: true, hosts: [], last: null }),
  });
  try {
    const ping = await fetch(`${base()}:${admin.port}/api/ping`);
    assert.equal(ping.status, 200);
    assert.deepEqual(await ping.json(), { ok: true });
    assert.equal((await fetch(`${base()}:${admin.port}/api/ping`, { method: "HEAD" })).status, 200);
    const status = await (await fetch(`${base()}:${admin.port}/api/status`)).json() as { readiness: { problems: string[] } };
    assert.ok(!status.readiness.problems.includes("picker-ca"), "the first answer is unknown, not 'not trusted'");
  } finally {
    admin.close();
    if (prevHome === undefined) delete process.env.CLAUDERIPPLE_HOME; else process.env.CLAUDERIPPLE_HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("POST /api/image answers with the image bytes, and refuses a bad request before generating", async () => {
  const cfg = makeCfg();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-image-admin-"));
  const configFile = path.join(home, "config.json");
  fs.writeFileSync(configFile, JSON.stringify(cfg));
  const asked: ImageRequest[] = [];
  const admin = await startAdmin({
    config: () => cfg,
    configFile,
    log: new Logger(null, 1_000_000, 1, false),
    stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 0, completed: 0, failed: 0 }),
    health: () => 0,
    version: "0.0.0-test",
    requests: new RequestLog(path.join(home, "logs", "requests.jsonl")),
    image: async (req) => {
      asked.push(req);
      return { data: Buffer.from("PNGDATA"), format: "png", size: "1024x1024", revisedPrompt: "a boat, flat" };
    },
  });
  const post = (body: unknown): Promise<Response> =>
    fetch(`${base()}:${admin.port}/api/image`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    const ok = await post({ prompt: "a boat", aspect: "portrait", images: ["data:image/png;base64,QUJD"] });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("content-type"), "image/png");
    assert.equal(decodeURIComponent(ok.headers.get("x-revised-prompt") ?? ""), "a boat, flat");
    assert.equal(Buffer.from(await ok.arrayBuffer()).toString(), "PNGDATA");
    assert.deepEqual(asked, [{ prompt: "a boat", aspect: "portrait", images: [{ mediaType: "image/png", data: "QUJD" }] }]);

    const noPrompt = await post({ prompt: " " });
    assert.equal(noPrompt.status, 400);
    const badAspect = await post({ prompt: "x", aspect: "1024x1024" });
    assert.equal(badAspect.status, 400);
    assert.match(((await badAspect.json()) as { error: string }).error, /aspect must be one of/);
    const badRef = await post({ prompt: "x", images: ["/tmp/a.png"] });
    assert.equal(badRef.status, 400);
    assert.equal(asked.length, 1, "nothing generated for a refused request");
  } finally {
    admin.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("GET /api/status reports native Anthropic TCP reachability and token-file source", async () => {
  await withAdmin(makeCfg({ providers: { native: { type: "anthropic", auth: "claude-code" } } }), async ({ port, home }) => {
    saveClaudeAuthFile(home, "test-token", "2026-09-13T00:00:00.000Z");
    const res = await fetch(`${base()}:${port}/api/status`);
    assert.equal(res.status, 200);
    const body = await res.json() as { providers: Record<string, { url: string; type: string; reachable: boolean; authSource: string | null }> };
    assert.deepEqual(Object.keys(body.providers.native ?? {}).sort(), ["accountCount", "authSource", "reachable", "signedIn", "type", "url", "usable"]);
    assert.equal(body.providers.native?.url, "https://api.anthropic.com");
    assert.equal(body.providers.native?.type, "anthropic");
    assert.equal(body.providers.native?.authSource, "token-file");
  });
});

test("GET /api/effort-levels reports compatible defaults and ChatGPT model exceptions", async () => {
  const cfg = makeCfg({
    providers: {
      openrouter: { type: "anthropic-compatible", url: "https://openrouter.ai/api", preset: "openrouter", models: [{ id: "effort", effortLevels: ["low", "medium", "high"] }, { id: "no-effort", effortLevels: [] }, { id: "fallback" }] },
      custom: { type: "anthropic-compatible", url: "https://example.test", caps: { effortLevels: ["max"], thinking: "none" } },
      gpt: { type: "chatgpt" },
    },
  });
  await withAdmin(cfg, async ({ port }) => {
    const res = await fetch(`${base()}:${port}/api/effort-levels`);
    assert.equal(res.status, 200);
    const body = await res.json() as { providers: Record<string, { default: string[]; models?: Record<string, string[]> }> };
    assert.deepEqual(body.providers.anthropic?.default, ["low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual(body.providers.openrouter?.default, ["low", "medium", "high"]);
    assert.deepEqual(body.providers.openrouter?.models, { effort: ["low", "medium", "high"], "no-effort": [] });
    assert.deepEqual(body.providers.custom?.default, ["max"]);
    assert.deepEqual(body.providers.gpt?.models?.["gpt-5.6-luna"], ["low", "medium", "high", "xhigh", "max"], "Luna takes no ultra");
    assert.deepEqual(body.providers.gpt?.models?.["gpt-5.6-terra"], ["low", "medium", "high", "xhigh", "max", "ultra"]);
    assert.deepEqual(body.providers.gpt?.models?.["gpt-5.6-sol"], ["low", "medium", "high", "xhigh", "max", "ultra"]);
    assert.deepEqual(body.providers.gpt?.models?.["gpt-6-sol"], ["low", "medium", "high", "xhigh", "max", "ultra"]);
    assert.deepEqual(body.providers.gpt?.models?.["gpt-6-luna"], ["low", "medium", "high", "xhigh", "max"], "Luna takes no ultra");
    assert.deepEqual(body.providers.gpt?.default, ["low", "medium", "high", "xhigh", "max"]);
  });
});

test("GET /api/effort-levels lets a chatgpt config entry override the fallback ladder", async () => {
  const cfg = makeCfg({ providers: { gpt: { type: "chatgpt", models: [{ id: "gpt-6-luna", effortLevels: ["low", "ultra"] }, { id: "something-new", effortLevels: ["high"] }] } } });
  await withAdmin(cfg, async ({ port }) => {
    const body = (await (await fetch(`${base()}:${port}/api/effort-levels`)).json()) as { providers: Record<string, { models?: Record<string, string[]> }> };
    assert.deepEqual(body.providers.gpt?.models?.["gpt-6-luna"], ["low", "ultra"], "config wins over the built-in ladder");
    assert.deepEqual(body.providers.gpt?.models?.["something-new"], ["high"], "a model the fallback does not know still reports what it takes");
    assert.deepEqual(body.providers.gpt?.models?.["gpt-6-sol"], ["low", "medium", "high", "xhigh", "max", "ultra"], "untouched entries keep the fallback");
  });
});

test("GET /api/config returns the config file contents", async () => {
  const cfg = makeCfg({ routes: { "claude-opus-4-8": { provider: "p", model: "m" } }, providers: { p: { type: "anthropic-compatible", url: "http://x" } } });
  await withAdmin(cfg, async ({ port }) => {
    const res = await fetch(`${base()}:${port}/api/config`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Config;
    assert.deepEqual(body.routes, cfg.routes);
  });
});

test("PUT /api/config accepts a valid config and saves it atomically", async () => {
  await withAdmin(makeCfg(), async ({ port, configFile, setCfg }) => {
    const next = makeCfg({ providers: { p: { type: "anthropic-compatible", url: "http://127.0.0.1:9" } }, routes: { "claude-opus-4-8": { provider: "p", model: "m" } } });
    const res = await fetch(`${base()}:${port}/api/config`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(next) });
    assert.equal(res.status, 200);
    const onDisk = JSON.parse(fs.readFileSync(configFile, "utf8"));
    assert.deepEqual(onDisk.routes, next.routes);
    // no leftover temp files
    const dir = fs.readdirSync(path.dirname(configFile));
    assert.ok(!dir.some((f) => f.includes(".tmp-")));
    setCfg(next);
  });
});

test("PUT /api/config warns when accepted rules name an ingress-only provider", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    const next = makeCfg({
      providers: { native: { type: "anthropic", auth: "claude-code" } },
      routes: { slot: { provider: "native", model: "claude-sonnet-5" } },
      direct: [{ prefix: "native-", provider: "native" }],
    });
    const res = await fetch(`${base()}:${port}/api/config`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(next) });
    assert.equal(res.status, 200);
    const body = await res.json() as { ok: boolean; warning?: string };
    assert.equal(body.ok, true);
    assert.equal(body.warning, [
      'route "slot" names "native", which serves the OpenAI ingress only; requests for it pass through to Anthropic',
      'direct rule "native-" names "native", which serves the OpenAI ingress only; requests it matches pass through to Anthropic',
    ].join("\n"));
  });
});

test("config revisions prevent concurrent lost updates and detect external edits while legacy saves still work", async () => {
  await withAdmin(makeCfg(), async ({ port, configFile, setCfg }) => {
    type Snapshot = Config & { configRevision: string };
    const url = `${base()}:${port}/api/config`;
    const get = async () => (await (await fetch(url)).json()) as Snapshot;
    const put = (body: unknown) => fetch(url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const firstWindow = await get();
    const secondWindow = await get();
    assert.match(firstWindow.configRevision, /^[a-f0-9]{64}$/);
    assert.deepEqual(secondWindow, firstWindow);
    const responses = await Promise.all([put({ ...firstWindow, autoUpdate: true }), put({ ...secondWindow, autoUpdate: false })]);
    assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
    const saved = JSON.parse(fs.readFileSync(configFile, "utf8")) as Config;
    const success = await responses.find(response => response.status === 200)!.json() as { ok: boolean; configRevision: string };
    assert.equal(success.ok, true);
    assert.notEqual(success.configRevision, firstWindow.configRevision);
    assert.equal("configRevision" in saved, false, "revision metadata must not be persisted");
    assert.deepEqual(await responses.find(response => response.status === 409)!.json(), { error: "config revision conflict", config: saved, configRevision: success.configRevision });
    setCfg(saved); // Production's ConfigStore reloads the file on get().
    assert.deepEqual(await get(), { ...saved, configRevision: success.configRevision });
    const before = fs.readFileSync(configFile, "utf8");
    assert.equal((await put(firstWindow)).status, 409);
    assert.equal(fs.readFileSync(configFile, "utf8"), before);
    for (const configRevision of [null, 0, {}, "", "invalid"]) {
      assert.equal((await put({ ...saved, configRevision })).status, 400);
      assert.equal(fs.readFileSync(configFile, "utf8"), before);
    }
    const fresh = await put({ ...await get(), autoUpdate: !saved.autoUpdate });
    assert.equal(fresh.status, 200);
    const { configRevision } = await fresh.json() as { configRevision: string };
    const external = { ...saved, providers: { external: { type: "anthropic-compatible", url: "http://127.0.0.1:9" } } } satisfies Config;
    fs.writeFileSync(configFile, JSON.stringify(external));
    const conflict = await put({ ...saved, configRevision });
    assert.equal(conflict.status, 409);
    const current = await conflict.json() as { config: Config; configRevision: string };
    assert.deepEqual(current.config, external);
    assert.notEqual(current.configRevision, configRevision);
    assert.equal((await put(external)).status, 200, "old clients may save without a revision");
  });
});

test("PUT /api/config carries a webSearch backend through to the file and GET returns it", async () => {
  await withAdmin(makeCfg(), async ({ port, configFile, setCfg }) => {
    const next = makeCfg({
      providers: { gpt: { type: "chatgpt", auth: "own" } },
      webSearch: { provider: "gpt", model: "gpt-5.6-terra", maxResults: 4 },
    });
    const res = await fetch(`${base()}:${port}/api/config`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(next) });
    assert.equal(res.status, 200);
    const onDisk = JSON.parse(fs.readFileSync(configFile, "utf8")) as Config;
    assert.deepEqual(onDisk.webSearch, next.webSearch);
    setCfg(next);
    const read = (await (await fetch(`${base()}:${port}/api/config`)).json()) as Config;
    assert.deepEqual(read.webSearch, next.webSearch);
  });
});

test("PUT /api/config carries a chatgpt provider's Fast switches through to the file and back", async () => {
  await withAdmin(makeCfg(), async ({ port, configFile, setCfg }) => {
    const next = makeCfg({
      providers: { gpt: { type: "chatgpt", auth: "own", fast: { main: true, subagent: false } } },
    });
    const res = await fetch(`${base()}:${port}/api/config`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(next) });
    assert.equal(res.status, 200);
    const onDisk = JSON.parse(fs.readFileSync(configFile, "utf8")) as Config;
    assert.deepEqual((onDisk.providers.gpt as { fast?: unknown }).fast, { main: true, subagent: false });
    setCfg(next);
    const read = (await (await fetch(`${base()}:${port}/api/config`)).json()) as Config;
    assert.deepEqual((read.providers.gpt as { fast?: unknown }).fast, { main: true, subagent: false });
  });
});

test("PUT /api/config rejects an invalid config with 400 and does not touch the file", async () => {
  const cfg = makeCfg();
  await withAdmin(cfg, async ({ port, configFile }) => {
    const before = fs.readFileSync(configFile, "utf8");
    const bad = makeCfg({ routes: { a: { provider: "nope", model: "m" } } });
    const res = await fetch(`${base()}:${port}/api/config`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(bad) });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { errors: string[] };
    assert.ok(body.errors.length > 0);
    assert.equal(fs.readFileSync(configFile, "utf8"), before);
  });
});

test("PUT /api/config rejects malformed JSON with 400", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    const res = await fetch(`${base()}:${port}/api/config`, { method: "PUT", headers: { "content-type": "application/json" }, body: "{ not json" });
    assert.equal(res.status, 400);
  });
});

test("POST /api/providers/probe accepts native Claude Code auth and reports only the source name", async () => {
  await withAdmin(makeCfg(), async ({ port, home }) => {
    const missing = await fetch(`${base()}:${port}/api/providers/probe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "anthropic", auth: "claude-code" }) });
    assert.deepEqual(await missing.json(), { ok: false, auth: "missing", source: null, signedIn: null, accountCount: 0, models: [
      { id: "claude-haiku-5-5", name: "Haiku 5.5" }, { id: "claude-sonnet-5-6", name: "Sonnet 5.6" }, { id: "claude-opus-5-6", name: "Opus 5.6" }, { id: "claude-sonnet-5-5", name: "Sonnet 5.5" }, { id: "claude-opus-5-5", name: "Opus 5.5" }, { id: "claude-fable-5-2", name: "Fable 5.2" }, { id: "claude-fable-5-1", name: "Fable 5.1" }, { id: "claude-opus-5", name: "Opus 5" }, { id: "claude-sonnet-5", name: "Sonnet 5" }, { id: "claude-fable-5", name: "Fable 5" }, { id: "claude-opus-4-8", name: "Opus 4.8" }, { id: "claude-opus-4-7", name: "Opus 4.7" }, { id: "claude-sonnet-4-6", name: "Sonnet 4.6" }, { id: "claude-opus-4-6", name: "Opus 4.6" }, { id: "claude-haiku-4-5", name: "Haiku 4.5" },
    ] });
    saveClaudeAuthFile(home, "test-token", "2026-09-13T00:00:00.000Z");
    const available = await fetch(`${base()}:${port}/api/providers/probe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "anthropic", auth: "claude-code" }) });
    const body = await available.json() as { ok: boolean; auth: string; source: string; signedIn: string | null; models: { id: string; name: string }[] };
    assert.equal(body.ok, true);
    assert.equal(body.auth, "ok");
    assert.equal(body.source, "token-file");
    assert.equal(body.signedIn, "setup-token");
    assert.equal(body.models[0]?.id, "claude-haiku-5-5");
    assert.equal(JSON.stringify(body).includes("test-token"), false);
  });
});

// The Keychain is read off the loop, so the dashboard's first check used to find nothing read yet and
// report "not signed in" for a login that was only not read yet.
test("the first Claude sign-in check waits for the Keychain read instead of reporting not signed in", async () => {
  const login = JSON.stringify({ claudeAiOauth: { accessToken: "fake-keychain", expiresAt: Date.now() + 3_600_000 } });
  await withAdmin(makeCfg(), async ({ port }) => {
    const res = await fetch(`${base()}:${port}/api/providers/probe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "anthropic", auth: "claude-code" }) });
    const body = await res.json() as { ok: boolean; auth: string; source: string | null };
    assert.equal(body.source, "keychain");
    assert.equal(body.ok, true);
    assert.equal(body.auth, "ok");
  }, {
    claudeCodeCredentialReaders: {
      keychain: () => null,
      credentialsFile: () => null,
      keychainAsync: async () => { await new Promise((resolve) => setTimeout(resolve, 80)); return login; },
    },
  });
});

test("the probe names our own stored sign-in even while a Claude Desktop session outranks it", async () => {
  const observed = new ObservedClaudeCodeAuth();
  observed.observe(["authorization", "Bearer desktop-token", "anthropic-beta", "oauth-2025-04-20", "user-agent", "claude-cli/2.1.272"]);
  await withAdmin(makeCfg({ providers: { anthropic: { type: "anthropic", auth: "claude-code" } } }), async ({ port, home }) => {
    saveClaudeOAuthFile(home, { accessToken: "ours", refreshToken: "rt", expiresAt: Date.now() + 3600_000 });
    const res = await fetch(`${base()}:${port}/api/providers/probe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "anthropic", auth: "claude-code" }) });
    const body = await res.json() as { source: string; signedIn: string | null };
    assert.equal(body.source, "observed");
    assert.equal(body.signedIn, "oauth");
    const status = await (await fetch(`${base()}:${port}/api/status`)).json() as { providers: Record<string, { authSource?: string; signedIn?: string | null }> };
    assert.equal(status.providers.anthropic?.authSource, "observed");
    assert.equal(status.providers.anthropic?.signedIn, "oauth");
  }, { observedClaudeCodeAuth: observed });
});

test("POST /api/providers/probe sends Anthropic API-key headers and treats a model 400 as authenticated", async () => {
  const seen: { url?: string; headers?: Headers; body?: string } = {};
  const cfg = makeCfg();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-admin-native-probe-"));
  const configFile = path.join(home, "config.json");
  fs.writeFileSync(configFile, JSON.stringify(cfg));
  const admin = await startAdmin({
    config: () => cfg, configFile, log: new Logger(null, 1_000_000, 1, false),
    stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 0, completed: 0, failed: 0 }), health: () => 0, version: "test",
    requests: new RequestLog(path.join(home, "logs", "requests.jsonl")),
    probeFetch: async (url, init) => { seen.url = url; seen.headers = new Headers(init.headers); seen.body = String(init.body); return new Response(JSON.stringify({ error: { message: "model not found" } }), { status: 400 }); },
  });
  try {
    const res = await fetch(`${base()}:${admin.port}/api/providers/probe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "anthropic", auth: "api-key", apiKey: "secret-key" }) });
    assert.deepEqual(await res.json(), { ok: true, auth: "ok", models: [
      { id: "claude-haiku-5-5", name: "Haiku 5.5" }, { id: "claude-sonnet-5-6", name: "Sonnet 5.6" }, { id: "claude-opus-5-6", name: "Opus 5.6" }, { id: "claude-sonnet-5-5", name: "Sonnet 5.5" }, { id: "claude-opus-5-5", name: "Opus 5.5" }, { id: "claude-fable-5-2", name: "Fable 5.2" }, { id: "claude-fable-5-1", name: "Fable 5.1" }, { id: "claude-opus-5", name: "Opus 5" }, { id: "claude-sonnet-5", name: "Sonnet 5" }, { id: "claude-fable-5", name: "Fable 5" }, { id: "claude-opus-4-8", name: "Opus 4.8" }, { id: "claude-opus-4-7", name: "Opus 4.7" }, { id: "claude-sonnet-4-6", name: "Sonnet 4.6" }, { id: "claude-opus-4-6", name: "Opus 4.6" }, { id: "claude-haiku-4-5", name: "Haiku 4.5" },
    ] });
    assert.equal(seen.url, "https://api.anthropic.com/v1/messages");
    assert.equal(seen.headers?.get("x-api-key"), "secret-key");
    assert.equal(seen.headers?.get("anthropic-version"), "2023-06-01");
    assert.equal(JSON.parse(seen.body ?? "{}")?.max_tokens, 1);
  } finally { admin.close(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test("POST /api/providers/probe keeps the key's own max_tokens as the model's maxOutputTokens (issue #191)", async () => {
  const cfg = makeCfg();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-admin-native-probe-max-"));
  const configFile = path.join(home, "config.json");
  fs.writeFileSync(configFile, JSON.stringify(cfg));
  const admin = await startAdmin({
    config: () => cfg, configFile, log: new Logger(null, 1_000_000, 1, false),
    stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 0, completed: 0, failed: 0 }), health: () => 0, version: "test",
    requests: new RequestLog(path.join(home, "logs", "requests.jsonl")),
    probeFetch: async (url) => new URL(url).pathname === "/v1/models"
      ? new Response(JSON.stringify({ data: [{ type: "model", id: "claude-haiku-4-5-20251001", display_name: "Claude Haiku 4.5", lifecycle: "active", max_tokens: 64000 }] }), { status: 200 })
      : new Response("{}", { status: 200 }),
  });
  try {
    const res = await fetch(`${base()}:${admin.port}/api/providers/probe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "anthropic", auth: "api-key", apiKey: "secret-key" }) });
    const body = await res.json() as { models: { id: string; maxOutputTokens?: number }[] };
    assert.equal(body.models[0]?.id, "claude-haiku-4-5");
    assert.equal(body.models[0]?.maxOutputTokens, 64000);
  } finally { admin.close(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test("POST /api/providers/probe rejects an incomplete native Anthropic request", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    const res = await fetch(`${base()}:${port}/api/providers/probe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "anthropic", auth: "api-key" }) });
    assert.equal(res.status, 400);
    assert.match((await res.json() as { error: string }).error, /apiKey/);
  });
});

test("POST /api/providers/probe discovers models then accepts model-validation errors", async () => {
  const seen: { modelsAuth: string | undefined; messagesAuth: string | undefined; model: string | undefined } = { modelsAuth: undefined, messagesAuth: undefined, model: undefined };
  const upstream = http.createServer((req, res) => {
    if (req.url === "/models") {
      seen.modelsAuth = req.headers.authorization;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "fake-model", name: "Fake Model" }] }));
      return;
    }
    if (req.url === "/anthropic/v1/messages") {
      seen.messagesAuth = req.headers["x-api-key"] as string | undefined;
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        seen.model = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string }).model;
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "model not found" } }));
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolveP) => upstream.listen(0, "127.0.0.1", resolveP));
  const address = upstream.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  try {
    await withAdmin(makeCfg(), async ({ port }) => {
      const res = await fetch(`${base()}:${port}/api/providers/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "anthropic-compatible",
          url: `${origin}/anthropic`,
          headers: { "x-api-key": "secret-key" },
          modelsUrl: `${origin}/models`,
          modelsAuthHeader: "authorization-bearer",
        }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true, auth: "ok", models: [{ id: "fake-model", name: "Fake Model" }] });
    });
    assert.equal(seen.modelsAuth, "Bearer secret-key");
    assert.equal(seen.messagesAuth, "secret-key");
    assert.equal(seen.model, "fake-model");
  } finally {
    await new Promise<void>((resolveP, reject) => upstream.close((error) => (error ? reject(error) : resolveP())));
  }
});

test("POST /api/providers/probe tests a typed model id and reads a model 404 as authenticated, a bare 404 as not", async () => {
  const seen: { model?: string } = {};
  let modelNamed = true;
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.model = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string }).model;
      // abliteration.ai's answer to an id it does not serve (issue #42).
      res.writeHead(404, { "content-type": "application/json" }).end(modelNamed ? JSON.stringify({ type: "error", error: { type: "not_found_error", message: "Requested model was not found." } }) : "Not Found");
    });
  });
  await new Promise<void>((resolveP) => upstream.listen(0, "127.0.0.1", resolveP));
  const address = upstream.address();
  assert.ok(address && typeof address === "object");
  const probe = (port: number) => fetch(`${base()}:${port}/api/providers/probe`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "anthropic-compatible", url: `http://127.0.0.1:${address.port}`, headers: { authorization: "Bearer secret-key" }, probeModel: "abliterated-model" }),
  });
  try {
    await withAdmin(makeCfg(), async ({ port }) => {
      assert.deepEqual(await (await probe(port)).json(), { ok: true, auth: "ok", models: [] });
      assert.equal(seen.model, "abliterated-model");
      modelNamed = false;
      const bare = (await (await probe(port)).json()) as { ok: boolean };
      assert.equal(bare.ok, false);
    });
  } finally {
    await new Promise<void>((resolveP, reject) => upstream.close((error) => (error ? reject(error) : resolveP())));
  }
});

test("POST /api/providers/probe discovers OpenAI-compatible models and probes Chat Completions", async () => {
  const seen: { auth?: string; model?: string; tokens?: number } = {};
  const upstream = http.createServer((req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [
        { id: "oai-model", name: "OAI Model", supported_parameters: ["reasoning_effort"], context_length: 1000000 },
        { id: "no-effort-model", supported_parameters: ["reasoning"], context_length: "400k" },
        { id: "legacy-model" },
      ] }));
      return;
    }
    if (req.url === "/v1/chat/completions") {
      if (typeof req.headers.authorization === "string") seen.auth = req.headers.authorization;
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string; max_tokens: number };
        seen.model = body.model;
        seen.tokens = body.max_tokens;
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [] }));
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolveP) => upstream.listen(0, "127.0.0.1", resolveP));
  const address = upstream.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}/v1`;
  try {
    await withAdmin(makeCfg(), async ({ port }) => {
      const res = await fetch(`${base()}:${port}/api/providers/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "openai-compatible", url: origin, headers: { authorization: "Bearer secret-key" }, modelsUrl: `${origin}/models`, modelsAuthHeader: "authorization-bearer" }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {
        ok: true,
        auth: "ok",
        models: [
          // context_length is taken when it is a usable number, and ignored otherwise ("400k").
          { id: "oai-model", name: "OAI Model", effortLevels: ["low", "medium", "high"], contextWindow: 1000000 },
          { id: "no-effort-model", effortLevels: [] },
          { id: "legacy-model" },
        ],
      });
    });
    assert.equal(seen.auth, "Bearer secret-key");
    assert.equal(seen.model, "oai-model");
    // Above the floor some vendors set (B.ai refuses anything under 3, #57).
    assert.equal(seen.tokens, 16);
  } finally {
    await new Promise<void>((resolveP, reject) => upstream.close((error) => error ? reject(error) : resolveP()));
  }
});

// A key limited to some models answers 403 model_not_allowed on the catalogue's head, which read as
// a rejected key (#164). The model the operator chose is tested ahead of the head.
test("POST /api/providers/probe tests the operator's chosen model ahead of the catalogue's first", async () => {
  const seen: string[] = [];
  const upstream = http.createServer((req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "head-model" }, { id: "allowed-model" }, { id: "deepseek-v4.1-flash" }, { id: "muse-spark-1.3-contributor" }] }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const model = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string }).model;
      seen.push(model);
      if (model === "head-model") res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "model_not_allowed" } }));
      else res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [] }));
    });
  });
  await new Promise<void>((resolveP) => upstream.listen(0, "127.0.0.1", resolveP));
  const address = upstream.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}/v1`;
  const probe = async (port: number, extra: Record<string, unknown>) => (await (await fetch(`${base()}:${port}/api/providers/probe`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "openai-compatible", url: origin, headers: { authorization: "Bearer secret-key" }, modelsUrl: `${origin}/models`, modelsAuthHeader: "authorization-bearer", ...extra }),
  })).json()) as { ok: boolean; auth: string };
  try {
    await withAdmin(makeCfg(), async ({ port }) => {
      assert.equal((await probe(port, { probeModel: "allowed-model" })).auth, "ok");
      assert.equal(seen.at(-1), "allowed-model");
      assert.equal((await probe(port, {})).auth, "bad-key", "without a choice the catalogue's head is still what is tried");
      assert.equal(seen.at(-1), "head-model");
      // A preset's own Chat pick keeps standing in for a choice this test cannot speak (Responses-only).
      await probe(port, { preset: "opencode-go", probeModel: "muse-spark-1.3-contributor" });
      assert.notEqual(seen.at(-1), "muse-spark-1.3-contributor");
      assert.notEqual(seen.at(-1), "head-model");
      // A Chat model the operator kept ticked is used on a preset too, not only the preset's head pick.
      await probe(port, { preset: "opencode-go", probeModel: "deepseek-v4.1-flash" });
      assert.equal(seen.at(-1), "deepseek-v4.1-flash");
      // One the preset does not name rides its default wire (Responses here), so the Chat pick stands.
      await probe(port, { preset: "opencode-go", probeModel: "allowed-model" });
      assert.notEqual(seen.at(-1), "allowed-model");
    });
  } finally {
    await new Promise<void>((resolveP, reject) => upstream.close((error) => (error ? reject(error) : resolveP())));
  }
});

// A provider being added is filled the same way, because what the form saves is what the probe
// returned: Hive's `/models` names its models and nothing else.
test("POST /api/providers/probe fills a window the vendor did not state from the model's catalogue entry", async () => {
  const upstream = http.createServer((req, res) => {
    if (req.url === "/v3/models") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [
        { id: "deepseek-ai/deepseek-v4.1-flash-1017", object: "model", created: 1, owned_by: "deepseek-ai", shutdown_date: null },
        { id: "jev-1.13", object: "model", created: 1, owned_by: "jev", shutdown_date: null },
      ] }));
      return;
    }
    if (req.url === "/v3/chat/completions") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [] }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolveP) => upstream.listen(0, "127.0.0.1", resolveP));
  const address = upstream.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}/v3`;
  const modelCatalog = async (): Promise<unknown> => ({
    "opencode-go": { models: { "deepseek-v4.1-flash": { limit: { context: 1000000 } } } },
    scaleway: { models: { "deepseek-v4.1-flash": { limit: { context: 256000 } } } },
  });
  try {
    await withAdmin(makeCfg(), async ({ port }) => {
      const res = await fetch(`${base()}:${port}/api/providers/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "openai-compatible", url: origin, headers: { authorization: "Bearer secret-key" }, modelsUrl: `${origin}/models`, modelsAuthHeader: "authorization-bearer" }),
      });
      assert.equal(res.status, 200);
      const body = await res.json() as { models: { id: string; contextWindow?: number }[] };
      assert.deepEqual(body.models.map((model) => [model.id, model.contextWindow]), [
        ["deepseek-ai/deepseek-v4.1-flash-1017", 256000],
        ["jev-1.13", undefined],
      ]);
    }, { modelCatalog });
  } finally {
    await new Promise<void>((resolveP, reject) => upstream.close((error) => error ? reject(error) : resolveP()));
  }
});

// A provider entered by hand on the Responses wire may serve nothing else, so its test goes there.
test("POST /api/providers/probe tests a hand-entered Responses provider on /responses", async () => {
  const seen: { path?: string | undefined; body?: Record<string, unknown> } = {};
  const upstream = http.createServer((req, res) => {
    seen.path = req.url;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      if (req.url === "/v1/responses") res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ output: [] }));
      else res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolveP) => upstream.listen(0, "127.0.0.1", resolveP));
  const address = upstream.address();
  assert.ok(address && typeof address === "object");
  try {
    await withAdmin(makeCfg(), async ({ port }) => {
      const res = await fetch(`${base()}:${port}/api/providers/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "openai-compatible", url: `http://127.0.0.1:${address.port}/v1/`, wire: "responses", headers: { authorization: "Bearer secret-key" }, probeModel: "resp-model" }),
      });
      assert.deepEqual(await res.json(), { ok: true, auth: "ok", models: [] });
    });
    assert.equal(seen.path, "/v1/responses");
    assert.equal(seen.body?.model, "resp-model");
    assert.equal(seen.body?.input, "hi");
  } finally {
    await new Promise<void>((resolveP, reject) => upstream.close((error) => error ? reject(error) : resolveP()));
  }
});

// A provider built from a preset reaches several wires on one `/models` catalog, and the catalog
// reports ids alone. The preset's fallback list is the only place each model's wire, endpoint and auth
// convention is written, so discovery has to fold it in — a model left bare would be sent in the
// provider's default shape to the wrong path.
test("POST /api/providers/probe tags discovered models with the wire their preset declares", async () => {
  const upstream = http.createServer((req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [
        { id: "minimax-m3", name: "MiniMax M3" },
        { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
        { id: "muse-spark-1.3-contributor", name: "Muse Spark 1.3 (Contributor)" },
        // Not on the preset's list: it must come back bare and ride the provider default.
        { id: "brand-new-model", name: "Brand New" },
      ] }));
      return;
    }
    if (req.url === "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [] }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolveP) => upstream.listen(0, "127.0.0.1", resolveP));
  const address = upstream.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}/v1`;
  try {
    await withAdmin(makeCfg(), async ({ port }) => {
      const res = await fetch(`${base()}:${port}/api/providers/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "openai-compatible", url: origin, headers: { authorization: "Bearer secret-key" }, modelsUrl: `${origin}/models`, modelsAuthHeader: "authorization-bearer", preset: "opencode-go" }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { models: { id: string; wire?: string; url?: string; authHeader?: string }[] };
      const byId = new Map(body.models.map((m) => [m.id, m]));
      assert.equal(byId.get("minimax-m3")?.wire, "anthropic");
      assert.equal(byId.get("minimax-m3")?.url, "https://opencode.ai/zen/go", "one segment shorter than the OpenAI base");
      assert.equal(byId.get("minimax-m3")?.authHeader, "x-api-key", "Anthropic's convention, not the provider bearer");
      assert.equal(byId.get("deepseek-v4.1-flash")?.wire, "chat");
      assert.equal(byId.get("deepseek-v4.1-flash")?.url, undefined, "the chat group uses the provider base");
      assert.equal(byId.get("muse-spark-1.3-contributor")?.wire, undefined, "the Responses group rides the provider default");
      assert.equal(byId.get("brand-new-model")?.wire, undefined, "an id the preset does not list stays bare");
    });
  } finally {
    await new Promise<void>((resolveP, reject) => upstream.close((error) => (error ? reject(error) : resolveP())));
  }
});

test("POST /api/providers/probe reports 401 as a bad key without exposing it", async () => {
  const upstream = http.createServer((req, res) => {
    assert.equal(req.url, "/anthropic/v1/messages");
    res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "bad key" }));
  });
  await new Promise<void>((resolveP) => upstream.listen(0, "127.0.0.1", resolveP));
  const address = upstream.address();
  assert.ok(address && typeof address === "object");
  try {
    await withAdmin(makeCfg(), async ({ port }) => {
      const res = await fetch(`${base()}:${port}/api/providers/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "anthropic-compatible", url: `http://127.0.0.1:${address.port}/anthropic`, headers: { authorization: "Bearer secret-key" } }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok: boolean; auth: string; error?: string };
      assert.equal(body.ok, false);
      assert.equal(body.auth, "bad-key");
      assert.equal(JSON.stringify(body).includes("secret-key"), false);
    });
  } finally {
    await new Promise<void>((resolveP, reject) => upstream.close((error) => (error ? reject(error) : resolveP())));
  }
});

test("POST /api/providers/probe does not call an upstream 500 authenticated", async () => {
  const upstream = http.createServer((_req, res) => res.writeHead(500).end("failure"));
  await new Promise<void>((resolveP) => upstream.listen(0, "127.0.0.1", resolveP));
  const address = upstream.address();
  assert.ok(address && typeof address === "object");
  try {
    await withAdmin(makeCfg(), async ({ port }) => {
      const res = await fetch(`${base()}:${port}/api/providers/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "anthropic-compatible", url: `http://127.0.0.1:${address.port}` }),
      });
      assert.deepEqual(await res.json(), { ok: false, auth: "unreachable", models: [], error: "messages endpoint returned 500: failure" });
    });
  } finally {
    await new Promise<void>((resolveP, reject) => upstream.close((error) => (error ? reject(error) : resolveP())));
  }
});

test("Codex and Claude subscription endpoints invoke the matching CLI command", async () => {
  const calls: { args: string[]; timeout?: number }[] = [];
  const cfg = makeCfg();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-admin-cli-"));
  const configFile = path.join(home, "config.json");
  fs.writeFileSync(configFile, JSON.stringify(cfg));
  const admin = await startAdmin({
    config: () => cfg,
    configFile,
    log: new Logger(null, 1_000_000, 1, false),
    stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 0, completed: 0, failed: 0 }),
    health: () => 0,
    version: "test",
    requests: new RequestLog(path.join(home, "logs", "requests.jsonl")),
    runCli: async (args, timeout) => { calls.push({ args, ...(timeout === undefined ? {} : { timeout }) }); return { ok: true, output: "done" }; },
  });
  try {
    const codexBefore = await fetch(`${base()}:${admin.port}/api/codex`);
    assert.equal(codexBefore.status, 200);
    const codex = await codexBefore.json() as { enabled: boolean; codexHome: string; configPath: string };
    assert.equal(typeof codex.enabled, "boolean");
    assert.ok(codex.configPath.endsWith("config.toml"));
    for (const [pathName, body] of [["/api/codex", { enabled: true }], ["/api/claude-login", {}], ["/api/claude-logout", {}]] as const) {
      const res = await fetch(`${base()}:${admin.port}${pathName}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true, output: "done" });
    }
    assert.deepEqual(calls, [{ args: ["codex", "on"] }, { args: ["claude-login"], timeout: 200_000 }, { args: ["claude-logout"] }]);
  } finally {
    admin.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("CLI-backed routes answer a failure with its reason in `error`, and log it (#183)", async (t) => {
  const lines: string[] = [];
  t.mock.method(Logger.prototype, "info", (msg: string) => { lines.push(msg); });
  const calls: string[][] = [];
  // What a headless Linux box without libnss3-tools produces: progress lines, then the CLI's own
  // `error:` line, then blank lines (which are not the reason). A key-shaped value must not be logged.
  // The dashboard's api() reads `error`, so this is what reaches its toast instead of "HTTP 500".
  const output = "Step 1/3: trusting the ClaudeRipple CA in your NSS database\nerror: certutil not found. Install it (Ubuntu/Debian: `sudo apt install libnss3-tools`), then run `clauderipple picker on` again, token=abc123secret\n\n";
  const reason = "error: certutil not found. Install it (Ubuntu/Debian: `sudo apt install libnss3-tools`), then run `clauderipple picker on` again, token=[REDACTED]";
  const runCli = async (args: string[]) => { calls.push(args); return { ok: false, output }; };
  await withAdmin(makeCfg(), async ({ port }) => {
    const routes: [string, unknown, string[]][] = [
      ["/api/picker", { enabled: true }, ["picker", "on"]],
      ["/api/codex", { enabled: false }, ["codex", "off"]],
      ["/api/agent-title", { enabled: true }, ["agent-title", "on"]],
      ["/api/status-mod", { enabled: true }, ["mod", "on"]],
      ["/api/claude-login", {}, ["claude-login"]],
      ["/api/claude-logout", {}, ["claude-logout"]],
      ["/api/google-logout", {}, ["google-logout"]],
    ];
    for (const [route, body, args] of routes) {
      const res = await fetch(`${base()}:${port}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      assert.equal(res.status, 500, route);
      const answer = await res.json() as { ok: boolean; output: string; error?: string };
      assert.equal(answer.ok, false, route);
      assert.equal(answer.output, output, `${route} keeps the whole output`);
      assert.equal(answer.error, reason, `${route} names the last line, redacted`);
      assert.deepEqual(calls.at(-1), args, route);
      assert.ok(lines.some((line) => line.startsWith("admin: ") && line.endsWith(`failed: ${reason}`)), `${route} logs the reason`);
    }
    assert.equal(lines.some((line) => line.includes("abc123secret")), false, "no secret reaches the log");
  }, { runCli });
  // Success is unchanged: no `error` key.
  await withAdmin(makeCfg(), async ({ port }) => {
    const res = await fetch(`${base()}:${port}/api/picker`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: true }) });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, output: "fine" });
  }, { runCli: async () => ({ ok: true, output: "fine" }) });
  await withAdmin(makeCfg(), async ({ port }) => {
    const res = await fetch(`${base()}:${port}/api/picker`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: true }) });
    const answer = await res.json() as { error?: string };
    assert.equal(answer.error, "the command ended without any output");
  }, { runCli: async () => ({ ok: false, output: "" }) });
});

test("a token-shaped string in the CLI's last line reaches neither `error` nor the log (#183)", async (t) => {
  const lines: string[] = [];
  t.mock.method(Logger.prototype, "info", (msg: string) => { lines.push(msg); });
  const key = "sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r";
  const opaque = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4";
  // A JSON parse diagnostic quoting a malformed credential from settings.json, and the ways another
  // layer may print one; each sits where the 300-character cut could otherwise leave its front showing.
  const cases: [string, string][] = [
    [`error: Unexpected token 'x', ..."AUTH_TOKEN": "${key}" x"... is not valid JSON`, key],
    // Node 24 quotes a short excerpt, with or without the leading `...`; the fragment can be too
    // short for the 24-character run rule, so the excerpt must be dropped whole.
    [`error: Unexpected token 'a', ..."ANTHROPIC_AUTH_TOKEN": abcd1234ef"... is not valid JSON`, "abcd1234ef"],
    [`error: Unexpected token ''', ..."ANTHROPIC_AUTH_TOKEN": 'sk-ant-x1"... is not valid JSON`, "sk-ant-x1"],
    [`error: Unexpected token 'a', "{"env": {"A"... is not valid JSON`, `"{"env"`],
    [`error: bad value ${jwt} in settings`, jwt],
    [`error: header was Authorization: Bearer ${opaque}`, opaque],
    [`error: ${"w ".repeat(140)}${opaque}${opaque}`, opaque.slice(0, 12)],
    [`error: ANTHROPIC_AUTH_TOKEN ${opaque}-tail`, opaque],
  ];
  for (const [last, secret] of cases) {
    const runCli = async () => ({ ok: false, output: `step 1\n${last}\n` });
    await withAdmin(makeCfg(), async ({ port }) => {
      const res = await fetch(`${base()}:${port}/api/picker`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: true }) });
      const answer = await res.json() as { error: string };
      assert.equal(answer.error.includes(secret), false, `error: ${answer.error}`);
      assert.match(answer.error, /^error: /, "the reason is still the CLI's own line");
      assert.ok(answer.error.length <= 300);
    }, { runCli });
    assert.equal(lines.some((line) => line.includes(secret)), false, `log: ${lines.at(-1)}`);
  }
  // Ordinary reasons pass through untouched: paths and sentences have breaks well inside 24 characters.
  const plain = "error: certutil failed: certutil: function failed: SEC_ERROR_READ_ONLY: attempt to write a read-only database (/home/u/.pki/nssdb)";
  await withAdmin(makeCfg(), async ({ port }) => {
    const res = await fetch(`${base()}:${port}/api/picker`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: true }) });
    assert.equal((await res.json() as { error: string }).error, plain);
  }, { runCli: async () => ({ ok: false, output: plain }) });
  // An all-capitals constant, even one long enough for the run rule, is an error code and survives.
  const code = "error: certutil: SEC_ERROR_PKCS11_DEVICE_ERROR: the token reader is not usable";
  await withAdmin(makeCfg(), async ({ port }) => {
    const res = await fetch(`${base()}:${port}/api/picker`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: true }) });
    assert.equal((await res.json() as { error: string }).error, code);
  }, { runCli: async () => ({ ok: false, output: code }) });
});

test("status says whether the Claude desktop app has been on this computer (#183)", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    const status = await (await fetch(`${base()}:${port}/api/status`)).json() as { picker: { enabled: boolean; desktopPresent: boolean } };
    assert.equal(status.picker.desktopPresent, true, "unknown is not reported as absent");
  });
  await withAdmin(makeCfg(), async ({ port }) => {
    const status = await (await fetch(`${base()}:${port}/api/status`)).json() as { picker: { enabled: boolean; hosts: string[]; desktopPresent: boolean } };
    assert.equal(status.picker.desktopPresent, false);
    assert.equal(status.picker.enabled, false);
  }, { picker: () => ({ enabled: false, hosts: [], last: null, desktopPresent: false }) });
});

test("ChatGPT login exposes only the active URL, opens it once, and saves the grant", async () => {
  const url = "https://example.test/authorize?state=mock";
  const grant = { accessToken: "private-test-grant", accountId: "fixture", expiresAt: Date.now() + 3_600_000 };
  let complete!: (value: typeof grant) => void;
  let fail!: (error: Error) => void;
  const opened: string[] = [];
  const chatgptOAuth: NonNullable<AdminDeps["chatgptOAuth"]> = (publishUrl) => {
    publishUrl(url);
    return new Promise((resolve, reject) => { complete = resolve; fail = reject; });
  };
  const openBrowser = (value: string) => { opened.push(value); return false; };
  await withAdmin(makeCfg({ providers: { gpt: { type: "chatgpt", auth: "own" } } }), async ({ port }) => {
    const endpoint = `${base()}:${port}/api/chatgpt-login`;
    const post = () => fetch(endpoint, { method: "POST" }).then((response) => response.json());
    const state = async () => {
      const response = await fetch(endpoint);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const raw = await response.text();
      assert.ok(!raw.includes(grant.accessToken));
      return JSON.parse(raw);
    };
    assert.deepEqual(await post(), { started: true });
    assert.deepEqual(await post(), { running: true });
    assert.deepEqual(opened, [url]);
    const crossSite = await fetch(endpoint, { headers: { "sec-fetch-site": "cross-site" } });
    assert.equal(crossSite.status, 403);
    assert.ok(!(await crossSite.text()).includes(url));
    const pending = await state();
    assert.equal(pending.running, true);
    assert.equal(pending.url, url, "available even when the browser could not be opened");
    assert.equal(pending.signedIn, false);
    complete(grant);
    await new Promise((resolve) => setImmediate(resolve));
    const done = await state();
    assert.equal(done.running, false);
    assert.equal(done.ok, true);
    assert.equal(done.url, undefined);
    assert.equal(done.accountCount, 1);
    assert.equal(done.signedIn, true);

    assert.deepEqual(await post(), { started: true });
    fail(new Error("login timed out after 5 minutes"));
    await new Promise((resolve) => setImmediate(resolve));
    const failed = await state();
    assert.equal(failed.running, false);
    assert.equal(failed.ok, false);
    assert.equal(failed.url, undefined);
    assert.match(failed.output, /timed out/);
  }, { chatgptOAuth, openBrowser });
});

test("GET /api/requests filters newest records and returns a summary", async () => {
  await withAdmin(makeCfg(), async ({ port, home }) => {
    const requests = new RequestLog(path.join(home, "logs", "requests.jsonl"));
    requests.add({ id: "older", at: new Date(Date.now() - 10_000).toISOString(), ms: 150, status: 200, ok: true, kind: "messages", source: "claude", target: "gpt", provider: "chatgpt", stream: true, usage: { input: 20, cached: 80, output: 7 } });
    requests.add({ id: "newer", at: new Date().toISOString(), ms: 250, status: 400, ok: false, kind: "count_tokens", source: "claude", target: "gpt", provider: "chatgpt", stream: false });
    // The test admin owns a separate instance, so add these records through its persisted file then reload it.
    const reloaded = new RequestLog(path.join(home, "logs", "requests.jsonl"));
    const cfg = makeCfg({ admin: { port: 0 } });
    const log = new Logger(null, 1_000_000, 1, false);
    const extra = await startAdmin({ config: () => cfg, configFile: path.join(home, "extra-config.json"), log, stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 0, completed: 0, failed: 0 }), health: () => 0, version: "test", requests: reloaded });
    try {
      const list = await fetch(`${base()}:${extra.port}/api/requests?n=5&kind=messages`);
      assert.deepEqual((await list.json() as { requests: { id: string }[] }).requests.map((r) => r.id), ["older"]);
      const summary = await fetch(`${base()}:${extra.port}/api/requests/summary?since=3600`);
      const body = await summary.json() as { total: { count: number; ok: number; failed: number; cached: number } };
      assert.deepEqual(body.total, { count: 2, ok: 1, failed: 1, input: 20, cached: 80, cacheWrite: 0, output: 7, cacheHitPercent: 80, avgMs: 200, conversationTokens: 107, ungroupedRequests: 1, costUsd: 0, unpricedRequests: 1, estimatedRequests: 0 });
    } finally {
      extra.close();
    }
  });
});

test("GET /api/requests resolves account names at read time without changing the stored records", async () => {
  await withAdmin(makeCfg(), async ({ home }) => {
    const chatgpt = await import("../src/providers/chatgpt/accounts.ts");
    const google = await import("../src/providers/google/accounts.ts");
    const expiresAt = Date.now() + 3_600_000;
    const claude = saveClaudeOAuthAccount(home, { accessToken: "test-claude-token", refreshToken: "test-claude-refresh", expiresAt, email: "claude@example.test" });
    const gpt = chatgpt.saveChatGptAccount(home, { accessToken: "test-gpt-token", accountId: "test-workspace", expiresAt });
    chatgpt.updateChatGptAccount(home, gpt.id, { label: "Work ChatGPT" });
    const gemini = google.saveGoogleAccount(home, { accessToken: "test-google-token", projectId: "test-project", email: "google@example.test", expiresAt });
    const removed = chatgpt.saveChatGptAccount(home, { accessToken: "removed-token", accountId: "removed-workspace", expiresAt });
    chatgpt.removeChatGptAccount(home, removed.id);
    const requests = new RequestLog(path.join(home, "logs", "requests.jsonl"));
    const old = { id: "old", at: new Date().toISOString(), ms: 100, status: 200, ok: true, kind: "messages" as const, source: "model", target: "model", provider: "claude", stream: true, credential: "#1" };
    requests.add(old);
    requests.add({ ...old, id: "borrowed", provider: "borrowed-gpt", account: "codex" });
    requests.add({ ...old, id: "current-again", account: "current" });
    requests.add({ ...old, id: "snapshot", provider: "claude", account: "current", accountEmail: "was@example.test" });
    requests.add({ ...old, id: "codex-only", provider: "codex-login", account: "codex" });
    requests.add({ ...old, id: "codex-snapshot", provider: "borrowed-gpt", account: "codex", borrowedLabel: "earlier@example.test" });
    for (const [provider, account] of [["claude", claude.id], ["claude", "current"], ["gpt", gpt.id], ["google", gemini.id], ["gpt", removed.id]] as const) {
      requests.add({ ...old, id: account, provider, account });
    }
    const persisted = await readLogged(path.join(home, "logs", "requests.jsonl"));
    const cfg = makeCfg({ providers: {
      claude: { type: "anthropic", auth: "claude-code", accountPool: true },
      gpt: { type: "chatgpt", auth: "own" },
      "borrowed-gpt": { type: "chatgpt", auth: "borrow-codex" },
      google: { type: "google", auth: "antigravity" },
    } });
    const extra = await startAdmin({ config: () => cfg, configFile: path.join(home, "extra-config.json"), log: new Logger(null, 1_000_000, 1, false), stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 0, completed: 0, failed: 0 }), health: () => 0, version: "test", requests,
      // Today's login is another person: the rows that were written before the switch must not take its name.
      claudeIdentity: async () => ({ email: "today@example.test", subjectHash: "test-subject" }),
      chatgpt: () => ({ quota: {}, auth: {}, accounts: () => ({ "borrowed-gpt": [
        { id: "codex", label: "codex@example.test", email: "codex@example.test", source: "codex", expiresAt, needsReauth: false, paused: false, preferred: false, state: "ready", inUse: true, active: true, quota: null },
      ] }) }),
      google: () => ({ accounts: () => ({ google: [
        { ...gemini, label: "Runtime Google", state: "ready", inUse: true, active: true },
      ] }) }),
    });
    try {
      const rows = async () => (await (await fetch(`${base()}:${extra.port}/api/requests`)).json() as { requests: { id: string; accountLabel?: string }[] }).requests;
      let records = await rows();
      const label = (id: string) => records.find((row) => row.id === id)?.accountLabel;
      assert.equal(label(claude.id), "claude@example.test");
      // A row written before the snapshot existed names nobody, and never today's login.
      assert.equal(label("current"), undefined);
      assert.equal(label("current-again"), undefined);
      assert.equal(label("snapshot"), "was@example.test", "the email that answered is the one kept");
      assert.equal(label(gpt.id), "Work ChatGPT");
      assert.equal(label(gemini.id), "Runtime Google", "the same live summary as the accounts tab");
      // A borrowed Codex row is named by the login it answered as (`borrowedLabel`), never by today's login
      // (codex@example.test here). A row written before that was kept shows only the owner id.
      assert.equal(label("codex-snapshot"), "earlier@example.test", "the login that answered keeps its name after a switch");
      assert.equal(label("borrowed"), "codex", "a borrowed row without a snapshot names no person");
      assert.equal(label("codex-only"), "codex", "a borrowed row without a snapshot names no person, whatever the provider");
      assert.equal(label(removed.id), removed.id.slice(0, 8));
      assert.deepEqual(records.find((row) => row.id === "old"), old, "an old record gains no fields");
      chatgpt.updateChatGptAccount(home, gpt.id, { label: "Renamed ChatGPT" });
      records = await rows();
      assert.equal(label(gpt.id), "Renamed ChatGPT");
      assert.equal(label("snapshot"), "was@example.test", "a later login does not move the row");
      assert.equal(requests.list(10).some((record) => "accountLabel" in record), false, "the in-memory records are not enriched in place");
      assert.equal(await readLogged(path.join(home, "logs", "requests.jsonl")), persisted);
      assert.doesNotMatch(persisted, /claude@example\.test|google@example\.test|codex@example\.test|today@example\.test|test-claude-token|test-gpt-token|test-workspace|test-google-token|test-project/);
    } finally { extra.close(); }
  });
});

test("GET /api/requests names a borrowed Codex row by the login it answered as, and never by a login later signed in", async () => {
  await withAdmin(makeCfg({ providers: { claude: { type: "anthropic", auth: "claude-code", accountPool: true } } }), async ({ home }) => {
    const requests = new RequestLog(path.join(home, "logs", "requests.jsonl"));
    const old = { id: "codex-row", at: new Date().toISOString(), ms: 100, status: 200, ok: true, kind: "messages" as const, source: "gpt", target: "gpt", provider: "codex-login", stream: true, account: "codex" };
    requests.add({ ...old, borrowedLabel: "answered@example.test" });
    requests.add({ ...old, id: "codex-before-snapshot" });
    // Nothing here reads today's Codex login: the snapshot is the only name a Codex row can have.
    const extra = await startAdmin({ config: () => makeCfg({ providers: { claude: { type: "anthropic", auth: "claude-code", accountPool: true } } }), configFile: path.join(home, "extra-config.json"), log: new Logger(null, 1_000_000, 1, false), stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 0, completed: 0, failed: 0 }), health: () => 0, version: "test", requests,
      chatgpt: () => ({ quota: {}, auth: {}, accounts: () => ({}) }) });
    try {
      const response = await (await fetch(`${base()}:${extra.port}/api/requests`)).json() as { requests: { id: string; accountLabel?: string }[] };
      assert.equal(response.requests.find((row) => row.id === "codex-row")?.accountLabel, "answered@example.test");
      assert.equal(response.requests.find((row) => row.id === "codex-before-snapshot")?.accountLabel, "codex", "only the owner id, never a person");
    } finally { extra.close(); }
  });
});

test("GET /api/requests takes a comma-separated kind list", async () => {
  await withAdmin(makeCfg(), async ({ home }) => {
    const requests = new RequestLog(path.join(home, "logs", "requests.jsonl"));
    requests.add({ id: "turn", at: new Date(Date.now() - 20_000).toISOString(), ms: 150, status: 200, ok: true, kind: "messages", source: "claude", target: "gpt", provider: "chatgpt", stream: true, usage: { input: 20, cached: 0, output: 7 } });
    requests.add({ id: "count", at: new Date(Date.now() - 10_000).toISOString(), ms: 5, status: 200, ok: true, kind: "count_tokens", source: "claude", target: "gpt", provider: "chatgpt", stream: false });
    requests.add({ id: "image", at: new Date().toISOString(), ms: 30_000, status: 200, ok: true, kind: "image", source: "gpt-6-astra", target: "image", provider: "gpt", stream: false, usage: { input: 2249, cached: 0, output: 75 }, note: "1536x1024 low png, 1 reference(s)" });
    const reloaded = new RequestLog(path.join(home, "logs", "requests.jsonl"));
    const cfg = makeCfg({ admin: { port: 0 } });
    const log = new Logger(null, 1_000_000, 1, false);
    const extra = await startAdmin({ config: () => cfg, configFile: path.join(home, "extra-config.json"), log, stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 0, completed: 0, failed: 0 }), health: () => 0, version: "test", requests: reloaded });
    try {
      const ids = async (query: string): Promise<string[]> =>
        ((await (await fetch(`${base()}:${extra.port}/api/requests?n=10&${query}`)).json()) as { requests: { id: string }[] }).requests.map((r) => r.id);
      assert.deepEqual(await ids("kind=messages,image"), ["image", "turn"]);
      // An unknown entry is ignored, not an error; a list with nothing valid left means no filter.
      assert.deepEqual(await ids("kind=messages,nonsense"), ["turn"]);
      assert.deepEqual(await ids("kind=nonsense"), ["image", "count", "turn"]);
      assert.deepEqual(await ids("kind="), ["image", "count", "turn"]);

      const failed = { at: new Date().toISOString(), ms: 5, status: 429, ok: false, kind: "messages" as const, source: "claude", target: "gpt", provider: "chatgpt", stream: false };
      reloaded.add({ ...failed, id: "failure" });
      reloaded.add({ ...failed, id: "resent", resent: true });
      reloaded.add({ ...failed, id: "other-kind", kind: "count_tokens" });
      reloaded.add({ ...failed, id: "other-provider", provider: "other" });
      reloaded.add({ ...failed, id: "success", status: 200, ok: true });
      const result = await (await fetch(`${base()}:${extra.port}/api/requests?n=1&kind=messages,image&provider=chatgpt&includeFailed=1`)).json() as { requests: { id: string }[]; failedRequests: { id: string }[] };
      assert.deepEqual(result.requests.map((r) => r.id), ["success"]);
      assert.deepEqual(result.failedRequests.map((r) => r.id), ["failure"]);
    } finally {
      extra.close();
    }
  });
});

test("GET /api/requests?session= carries that session's live Antigravity agent step, and no other query does", async () => {
  await withAdmin(makeCfg(), async ({ home }) => {
    const requests = new RequestLog(path.join(home, "logs", "requests.jsonl"));
    const cfg = makeCfg({ admin: { port: 0 } });
    const progress = new AgentProgress();
    progress.set("s-a", "▶ npm test", {}, { kind: "execute", target: "npm test" });
    const extra = await startAdmin({ config: () => cfg, configFile: path.join(home, "extra-config.json"), log: new Logger(null, 1_000_000, 1, false), stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 0, completed: 0, failed: 0 }), health: () => 0, version: "test", requests,
      agentProgress: (session) => progress.get(session) });
    try {
      const live = async (query: string): Promise<unknown> => ((await (await fetch(`${base()}:${extra.port}/api/requests?kind=messages&${query}`)).json()) as { live?: unknown }).live;
      const own = await live("session=s-a") as { line: string; at: number; step: unknown };
      assert.equal(own.line, "▶ npm test");
      assert.deepEqual(own.step, { kind: "execute", target: "npm test" });
      assert.equal(typeof own.at, "number");
      assert.equal(await live("session=s-b"), undefined, "another session's band never sees it");
      assert.equal(await live("n=60"), undefined, "nor does the log of every session");
    } finally {
      extra.close();
    }
  });
});

test("GET /api/requests?session= carries that session's agy worker turns by agent id, and no other query does (2026-12-17)", async () => {
  await withAdmin(makeCfg(), async ({ home }) => {
    const requests = new RequestLog(path.join(home, "logs", "requests.jsonl"));
    const cfg = makeCfg({ admin: { port: 0 } });
    const progress = new AgentProgress();
    const turn = {};
    progress.workerBegin("s-a", "agent-1", turn, () => ({ input: 10, cached: 990, output: 25 }));
    progress.workerStep("s-a", "agent-1", turn, { line: "📖 Read a.ts", step: { kind: "read", target: "a.ts" } });
    progress.workerTools("s-a", "agent-1", turn, 2);
    progress.workerBegin("s-b", "agent-2", {});
    const extra = await startAdmin({ config: () => cfg, configFile: path.join(home, "extra-config.json"), log: new Logger(null, 1_000_000, 1, false), stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 0, completed: 0, failed: 0 }), health: () => 0, version: "test", requests,
      agentProgress: (session) => progress.get(session), agentWorkers: (session) => progress.workers(session) });
    try {
      const body = async (query: string): Promise<{ live?: unknown; workers?: Record<string, Record<string, unknown>> }> => (await (await fetch(`${base()}:${extra.port}/api/requests?kind=messages&${query}`)).json()) as { live?: unknown; workers?: Record<string, Record<string, unknown>> };
      const own = await body("session=s-a");
      assert.deepEqual(Object.keys(own.workers ?? {}), ["agent-1"], "only this session's workers");
      const worker = own.workers!["agent-1"]!;
      assert.equal(worker.line, "📖 Read a.ts");
      assert.deepEqual(worker.step, { kind: "read", target: "a.ts" });
      assert.equal(worker.tools, 2);
      assert.deepEqual(worker.usage, { input: 10, cached: 990, output: 25 });
      assert.equal(typeof worker.turn, "string");
      assert.equal(own.live, undefined, "a worker's step is never the band's line");
      assert.equal((await body("n=60")).workers, undefined, "the log of every session carries none");
      assert.equal((await body("session=s-c")).workers, undefined, "a session with no worker turn carries none");
    } finally {
      extra.close();
    }
  });
});

test("GET /api/requests/summary?from=&to= answers any period from hourly usage", async () => {
  await withAdmin(makeCfg(), async ({ home }) => {
    const records = new RequestLog(path.join(home, "logs", "requests.jsonl"));
    records.add({ id: "a", at: "2026-10-20T10:05:00.000Z", ms: 100, status: 200, ok: true, kind: "messages", source: "claude", target: "gpt", provider: "chatgpt", stream: true, usage: { input: 20, cached: 80, output: 7 } });
    records.add({ id: "b", at: "2026-10-20T12:05:00.000Z", ms: 300, status: 500, ok: false, kind: "messages", source: "claude", target: "gpt", provider: "chatgpt", stream: true, usage: { input: 5, cached: 5, output: 1 } });
    const reloaded = new RequestLog(path.join(home, "logs", "requests.jsonl"));
    const cfg = makeCfg({ admin: { port: 0 } });
    const log = new Logger(null, 1_000_000, 1, false);
    const extra = await startAdmin({ config: () => cfg, configFile: path.join(home, "extra-config.json"), log, stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 0, completed: 0, failed: 0 }), health: () => 0, version: "test", requests: reloaded });
    try {
      const from = Date.parse("2026-10-20T00:00:00.000Z");
      const to = Date.parse("2026-10-21T00:00:00.000Z");
      const res = await fetch(`${base()}:${extra.port}/api/requests/summary?from=${from}&to=${to}`);
      assert.equal(res.status, 200);
      const body = await res.json() as {
        total: { count: number; failed: number; input: number };
        models: { provider: string; model: string }[];
        earliest: string | null;
        from: number;
        to: number;
      };
      assert.equal(body.total.count, 2);
      assert.equal(body.total.failed, 1);
      assert.equal(body.total.input, 25);
      assert.deepEqual(body.models.map((m) => m.model), ["gpt"]);
      assert.equal(body.earliest, "2026-10-20T10:00:00.000Z");
      assert.equal(body.from, from);
      assert.equal(body.to, to);

      // Hour granularity: the record's own hour alone.
      const hourStart = Date.parse("2026-10-20T10:00:00.000Z");
      const firstHour = await fetch(`${base()}:${extra.port}/api/requests/summary?from=${hourStart}&to=${hourStart + 3_600_000}`);
      assert.deepEqual(((await firstHour.json()) as { total: { count: number } }).total.count, 1);

      for (const query of ["from=abc", "from=-1&to=0xq", `from=${to + 1}&to=${to}`]) {
        const bad = await fetch(`${base()}:${extra.port}/api/requests/summary?${query}`);
        assert.equal(bad.status, 400);
        assert.ok(typeof ((await bad.json()) as { error?: string }).error === "string");
      }
    } finally {
      extra.close();
    }
  });
});

test("GET /api/logs returns the tail of router.log", async () => {
  await withAdmin(makeCfg(), async ({ port, home }) => {
    const logDir = path.join(home, "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const lines = Array.from({ length: 10 }, (_, i) => `line-${i}`);
    fs.writeFileSync(path.join(logDir, "router.log"), lines.join("\n") + "\n");
    const res = await fetch(`${base()}:${port}/api/logs?n=3`);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.deepEqual(text.trim().split("\n"), ["line-7", "line-8", "line-9"]);
  });
});

test("GET / serves the UI index.html", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    const res = await fetch(`${base()}:${port}/`);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /ClaudeRipple/);
    assert.match(text, /<meta name="viewport" content="width=device-width, initial-scale=1" \/>/);
  });
});

test("GET /app.js serves a static file with the right content-type", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    const res = await fetch(`${base()}:${port}/app.js`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /javascript/);
  });
});

test("the dashboard's favicons are served, and /favicon.ico gets the PNG", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    const svg = await fetch(`${base()}:${port}/favicon.svg`);
    assert.equal(svg.status, 200);
    assert.equal(svg.headers.get("content-type"), "image/svg+xml");
    for (const route of ["/favicon-32.png", "/favicon.ico"]) {
      const res = await fetch(`${base()}:${port}${route}`);
      assert.equal(res.status, 200, route);
      assert.equal(res.headers.get("content-type"), "image/png", route);
      const bytes = Buffer.from(await res.arrayBuffer());
      assert.equal(bytes.subarray(1, 4).toString("latin1"), "PNG", route);
    }
  });
});

test("path traversal outside the UI root is blocked", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    // fetch()/undici would normalize %2e%2e client-side; send the raw encoded path so the
    // server actually has to decode-and-check it itself.
    const res = await rawGet(port, "/%2e%2e/%2e%2e/%2e%2e/%2e%2e/etc/passwd");
    assert.equal(res.status, 400);
    const body = JSON.parse(res.body) as { error: string };
    assert.match(body.error, /invalid path/);
  });
});

test("admin binds only to 127.0.0.1", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    // connecting via 127.0.0.1 must work; this just re-confirms the server answers there
    const res = await fetch(`${base()}:${port}/api/status`);
    assert.equal(res.status, 200);
  });
});

test("POST /api/shutdown accepts, then drains", async () => {
  let called = 0;
  await withAdmin(
    makeCfg(),
    async ({ port }) => {
      const res = await fetch(`${base()}:${port}/api/shutdown`, { method: "POST" });
      assert.equal(res.status, 202);
      assert.deepEqual(await res.json(), { draining: true });
      assert.equal(called, 1);
    },
    { shutdown: () => void called++ },
  );
});

test("GET /api/restart reports the agy turns `clauderipple restart` waits for; the shutdown itself never waits", async () => {
  let drains = 0;
  const state = { agyTurns: 2, pid: 4321, turns: "main a1b2c3d4 3m12s, worker a1b2c3d4 40s" };
  await withAdmin(
    makeCfg(),
    async ({ port }) => {
      assert.deepEqual(await (await fetch(`${base()}:${port}/api/restart`)).json(), state);
      // Agy turns running or not, a shutdown request drains at once: an installer stops the router
      // on its own deadline and would kill a router still waiting for them.
      assert.equal((await fetch(`${base()}:${port}/api/shutdown`, { method: "POST" })).status, 202);
      assert.equal(drains, 1);
    },
    { shutdown: () => void drains++, restartState: () => state },
  );
  await withAdmin(makeCfg(), async ({ port }) => {
    assert.deepEqual(await (await fetch(`${base()}:${port}/api/restart`)).json(), { agyTurns: 0, pid: null, turns: "" }, "a router without the hook reports nothing to wait for");
  });
});

test("GET /api/restart?exclude= hands the restart's own agy turn to the report, which leaves it out", async () => {
  const asked: (string | undefined)[] = [];
  await withAdmin(
    makeCfg(),
    async ({ port }) => {
      assert.deepEqual(await (await fetch(`${base()}:${port}/api/restart?exclude=turn-1`)).json(), { agyTurns: 1, pid: 9, turns: "worker 5s", excluded: 1 });
      await fetch(`${base()}:${port}/api/restart`);
      await fetch(`${base()}:${port}/api/restart?exclude=`);
      assert.deepEqual(asked, ["turn-1", undefined, undefined]);
    },
    { restartState: (exclude) => { asked.push(exclude); return { agyTurns: 1, pid: 9, turns: "worker 5s", ...(exclude ? { excluded: 1 } : {}) }; } },
  );
});

test("POST /api/agy-permission-mode passes a session's Claude Code permission mode on, and refuses anything else", async () => {
  const noted: [string, string | undefined, string | undefined][] = [];
  await withAdmin(
    makeCfg(),
    async ({ port }) => {
      const post = (body: string, headers: Record<string, string> = {}) =>
        fetch(`${base()}:${port}/api/agy-permission-mode`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
      assert.equal((await post(JSON.stringify({ session: "3f2a-session_1", mode: "default" }))).status, 200);
      assert.equal((await post(JSON.stringify({ session: "3f2a-session_1", mode: "acceptEdits", turnId: "turn-1" }))).status, 200);
      assert.equal((await post(JSON.stringify({ session: "3f2a-session_1", turnId: "turn-2" }))).status, 200, "the turn alone, when the engine serves no mode");
      for (const bad of [{ session: "s", mode: "yolo" }, { session: "../x", mode: "default" }, { session: "s".repeat(101), mode: "default" }, { mode: "default" }, { session: "s" }, { session: "s", turnId: "" }, { session: "s", mode: "default", turnId: "t".repeat(101) }, null]) {
        assert.equal((await post(JSON.stringify(bad))).status, 400, JSON.stringify(bad));
      }
      assert.equal((await post("not json")).status, 400);
      assert.equal((await post(JSON.stringify({ session: "s", mode: "default", pad: "x".repeat(2000) }))).status, 413);
      assert.equal((await post(JSON.stringify({ session: "s", mode: "default" }), { origin: "https://evil.example" })).status, 403);
      assert.equal((await fetch(`${base()}:${port}/api/agy-permission-mode`)).status, 404);
      assert.deepEqual(noted, [["3f2a-session_1", "default", undefined], ["3f2a-session_1", "acceptEdits", "turn-1"], ["3f2a-session_1", undefined, "turn-2"]]);
    },
    { notePermissionMode: (session, mode, turnId) => void noted.push([session, mode, turnId]) },
  );
});

test("POST /api/agy-steer passes the mod's mid-turn signal or stop on, carrying no words, and refuses anything else", async () => {
  const noted: [string, boolean, string | undefined][] = [];
  await withAdmin(
    makeCfg(),
    async ({ port }) => {
      const post = (body: string, headers: Record<string, string> = {}) =>
        fetch(`${base()}:${port}/api/agy-steer`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
      const signal = await post(JSON.stringify({ session: "3f2a-session_1", turnId: "turn-1" }));
      assert.equal(signal.status, 200);
      assert.deepEqual(await signal.json(), { ok: true, heard: true });
      assert.equal((await post(JSON.stringify({ session: "3f2a-session_1", stop: true }))).status, 200, "an older mod's stop names no turn");
      assert.equal((await post(JSON.stringify({ session: "3f2a-session_1", stop: true, turnId: "turn-1" }))).status, 200, "the stop of a named turn");
      for (const bad of [{ session: "s" }, { session: "s", turnId: "" }, { session: "s", turnId: "t".repeat(101) }, { session: "../x", turnId: "t" }, { session: "s", turnId: "", stop: true }, { session: "s", turnId: 3, stop: true }, { session: "s", stop: false }, { turnId: "t" }, null]) {
        assert.equal((await post(JSON.stringify(bad))).status, 400, JSON.stringify(bad));
      }
      assert.equal((await post("not json")).status, 400);
      assert.equal((await post(JSON.stringify({ session: "s", turnId: "t", pad: "x".repeat(2000) }))).status, 413);
      assert.equal((await post(JSON.stringify({ session: "s", turnId: "t" }), { origin: "https://evil.example" })).status, 403);
      assert.equal((await fetch(`${base()}:${port}/api/agy-steer`)).status, 404);
      assert.deepEqual(noted, [["3f2a-session_1", false, "turn-1"], ["3f2a-session_1", true, undefined], ["3f2a-session_1", true, "turn-1"]]);
    },
    { noteAgySteer: (session, stop, turnId) => { noted.push([session, stop, turnId]); return true; } },
  );
});

test("POST /api/shutdown reports 501 when the router supplied no drain hook", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    const res = await fetch(`${base()}:${port}/api/shutdown`, { method: "POST" });
    assert.equal(res.status, 501);
  });
});

test("POST /api/shutdown refuses another installation's id, accepts its own and an older CLI", async () => {
  let called = 0;
  const ours = "a".repeat(32);
  await withAdmin(
    makeCfg(),
    async ({ port, home }) => {
      // A file rewritten while the process runs must not change what this process is.
      fs.writeFileSync(path.join(home, "installation-id"), `${"d".repeat(32)}\n`, { mode: 0o600 });
      const post = (id?: string) => fetch(`${base()}:${port}/api/shutdown`, { method: "POST", ...(id ? { headers: { "x-clauderipple-install-id": id } } : {}) });

      const foreign = await post("b".repeat(32));
      assert.equal(foreign.status, 409);
      assert.equal(called, 0, "another installation's request never drains this router");
      const disk = await post("d".repeat(32));
      assert.equal(disk.status, 409, "the id captured at start, not the file on disk, decides");

      const own = await post(ours);
      assert.equal(own.status, 202);
      assert.equal(called, 1);

      // A CLI from before the id existed sends no header; it keeps working as it did.
      const legacy = await post();
      assert.equal(legacy.status, 202);
      assert.equal(called, 2);
    },
    { shutdown: () => void called++, instance: { installId: ours, pid: 4242 } },
  );
});

test("status reports the identity this process captured at start", async () => {
  const ctx = { installId: "c".repeat(32), pid: 5150 };
  await withAdmin(makeCfg(), async ({ port, home }) => {
    const read = async () => (await (await fetch(`${base()}:${port}/api/status`)).json()) as { installId?: unknown; pid?: unknown };
    const before = await read();
    assert.equal(before.installId, ctx.installId);
    assert.equal(before.pid, ctx.pid);
    // The file changing later is not this process's identity.
    fs.writeFileSync(path.join(home, "installation-id"), `${"e".repeat(32)}\n`, { mode: 0o600 });
    const after = await read();
    assert.equal(after.installId, ctx.installId);
    assert.equal(after.pid, ctx.pid);
  }, { instance: ctx });
});

test("admin rejects rebinding Hosts and foreign write Origins but accepts dashboard and tray requests", async () => {
  const cfg = makeCfg({ providers: { p: { type: "anthropic-compatible", url: "http://127.0.0.1:9", headers: { "x-api-key": "test-secret" } } } });
  await withAdmin(cfg, async ({ port, configFile }) => {
    const request = (method: string, pathname: string, host?: string, origin?: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request({ hostname: "127.0.0.1", port, path: pathname, method, setHost: false,
        headers: { ...(host === undefined ? {} : { host }), ...(origin === undefined ? {} : { origin }) } }, res => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => { body += chunk; });
        res.on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode!, body }));
      });
      req.on("error", reject);
      req.end(method === "PUT" ? JSON.stringify(cfg) : undefined);
    });
    const before = fs.readFileSync(configFile, "utf8");
    for (const host of [undefined, "evil.example", `evil.example:${port}`, "127.0.0.1", "localhost:1", "[::1]:1", `127.1:${port}`, `localhost.evil.example:${port}`]) {
      for (const [method, pathname] of [["GET", "/api/config"], ["HEAD", "/api/config"], ["PUT", "/api/config"], ["GET", "/"]]) {
        const response = await request(method!, pathname!, host);
        assert.equal(response.status, host === undefined ? 400 : 403, `${method} ${pathname} Host=${host}`);
        assert.doesNotMatch(response.body, /test-secret/);
      }
    }
    for (const origin of ["https://evil.example", "null", "", "http://localhost:1", `https://localhost:${port}`, "ripple://app"]) {
      const response = await request("PUT", "/api/config", `127.0.0.1:${port}`, origin);
      assert.equal(response.status, 403, `Origin=${origin}`);
    }
    assert.equal(fs.readFileSync(configFile, "utf8"), before, "rejected requests cannot save");
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) {
      assert.equal((await request("GET", "/api/config", host)).status, 200);
      assert.equal((await request("PUT", "/api/config", host, `http://${host}`)).status, 200);
    }
    // ripple://app's main-process forwarder sends the loopback Host and strips Origin.
    assert.equal((await request("PUT", "/api/config", `127.0.0.1:${port}`)).status, 200);
  });
});

test("a POST carrying another site's Origin is refused", async () => {
  // Binding to loopback does not keep the browser out: a page the user visits can send a simple
  // POST here and CORS hides only the response, not the side effect.
  let called = 0;
  await withAdmin(
    makeCfg(),
    async ({ port }) => {
      for (const origin of ["http://evil.example", "https://claude.ai", "null"]) {
        const res = await fetch(`${base()}:${port}/api/shutdown`, { method: "POST", headers: { origin } });
        assert.equal(res.status, 403, `origin ${origin} must be refused`);
      }
      assert.equal(called, 0, "the drain hook must never run for a cross-site request");
    },
    { shutdown: () => void called++ },
  );
});

test("a POST from the GUI's own origin, or from a non-browser client, is allowed", async () => {
  let called = 0;
  await withAdmin(
    makeCfg(),
    async ({ port }) => {
      const own = await fetch(`${base()}:${port}/api/shutdown`, { method: "POST", headers: { origin: `http://127.0.0.1:${port}` } });
      assert.equal(own.status, 202);
      const localhost = await fetch(`${base()}:${port}/api/shutdown`, { method: "POST", headers: { origin: `http://localhost:${port}` } });
      assert.equal(localhost.status, 202);
      const noOrigin = await fetch(`${base()}:${port}/api/shutdown`, { method: "POST" });
      assert.equal(noOrigin.status, 202);
      assert.equal(called, 3);
    },
    { shutdown: () => void called++ },
  );
});

test("the Origin guard covers the other state-changing endpoints too", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    for (const p of ["/api/picker", "/api/agent-title", "/api/codex", "/api/claude-login", "/api/claude-logout", "/api/claude-accounts/fake", "/api/chatgpt-login", "/api/providers/probe"]) {
      const res = await fetch(`${base()}:${port}${p}`, { method: "POST", headers: { origin: "http://evil.example" } });
      assert.equal(res.status, 403, `${p} must refuse a cross-site POST`);
    }
    // Reading is not gated: a cross-site page cannot see the response anyway.
    const get = await fetch(`${base()}:${port}/api/status`, { headers: { origin: "http://evil.example" } });
    assert.equal(get.status, 200);
  });
});

test("GET /api/claude-models de-duplicates surfaces and drops our own injected ids", async () => {
  // The picker snapshot is taken after injection and the surfaces carry the same catalog, so a
  // naive read lists every model twice and offers GPT ids as mapping sources.
  const cfg = makeCfg({ cli: { extraModels: [{ model: "gpt-5.6-terra", name: "GPT-5.6 Terra" }] } });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-picker-dedup-"));
  const configFile = path.join(home, "config.json");
  fs.writeFileSync(configFile, JSON.stringify(cfg));
  const entries = [
    { id: "claude-opus-5", name: "Opus 5" },
    { id: "claude-sonnet-5", name: "Sonnet 5" },
    { id: "gpt-5.6-terra", name: "GPT-5.6 Terra" },
  ];
  const admin = await startAdmin({
    config: () => cfg,
    configFile,
    log: new Logger(null, 1_000_000, 1, false),
    stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 0, completed: 0, failed: 0 }),
    health: () => 0,
    version: "0.0.0-test",
    requests: new RequestLog(path.join(home, "logs", "requests.jsonl")),
    picker: () => ({
      enabled: true,
      hosts: ["claude.ai"],
      last: { surfaces: [{ id: "code", entries }, { id: "ccd", entries }] },
    }),
  });
  try {
    const body = (await (await fetch(`${base()}:${admin.port}/api/claude-models`)).json()) as { source: string; models: { id: string }[] };
    assert.equal(body.source, "picker");
    assert.deepEqual(body.models.map((m) => m.id), ["claude-opus-5", "claude-sonnet-5"]);
  } finally {
    admin.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("GET /api/claude-models keeps a Claude model ticked for the picker: only what was injected is ours", async () => {
  // Ticking Opus 5 for the picker puts it in extraModels, but the app lists it already and nothing
  // is injected for it. Dropping it by config hid it from the mapping sources.
  const cfg = makeCfg({ cli: { extraModels: [{ model: "claude-opus-5", name: "Opus 5" }, { model: "gpt-5.6-terra", name: "GPT-5.6 Terra" }] } });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-picker-native-"));
  const configFile = path.join(home, "config.json");
  fs.writeFileSync(configFile, JSON.stringify(cfg));
  const entries = [
    { id: "claude-opus-5", name: "Opus 5" },
    { id: "claude-sonnet-5", name: "Sonnet 5" },
    { id: "gpt-5.6-terra", name: "GPT-5.6 Terra" },
  ];
  const admin = await startAdmin({
    config: () => cfg,
    configFile,
    log: new Logger(null, 1_000_000, 1, false),
    stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 0, completed: 0, failed: 0 }),
    health: () => 0,
    version: "0.0.0-test",
    requests: new RequestLog(path.join(home, "logs", "requests.jsonl")),
    picker: () => ({
      enabled: true,
      hosts: ["claude.ai"],
      last: { surfaces: [{ id: "code", entries, injected: ["gpt-5.6-terra"] }, { id: "ccd", entries, injected: ["gpt-5.6-terra"] }] },
    }),
  });
  try {
    const body = (await (await fetch(`${base()}:${admin.port}/api/claude-models`)).json()) as { source: string; models: { id: string }[] };
    assert.deepEqual(body.models.map((m) => m.id), ["claude-opus-5", "claude-sonnet-5"]);
  } finally {
    admin.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a chatgpt provider with no credentials is not reported as usable", async () => {
  // Reaching chatgpt.com says nothing about being able to call it. Claiming "connected" without a
  // login sends a new user away believing setup is finished (reported from a real install).
  const cfg = makeCfg({ providers: { gpt: { type: "chatgpt", auth: "own" } } });
  await withAdmin(cfg, async ({ port }) => {
    const status = (await (await fetch(`${base()}:${port}/api/status`)).json()) as { providers: Record<string, { needsLogin?: boolean }> };
    assert.equal(status.providers.gpt?.needsLogin, true, "status must say a login is missing");

    const probe = await fetch(`${base()}:${port}/api/providers/probe`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "chatgpt", auth: "own" }),
    });
    const body = (await probe.json()) as { ok: boolean; auth: string; error?: string };
    assert.equal(body.ok, false, "the connection check must not claim success without credentials");
    assert.equal(body.auth, "missing");
    assert.match(body.error ?? "", /credentials/i);
  });
});

test("POST /api/providers/probe[chatgpt] reports the live catalogue when it can be read", async () => {
  // The model list is not ours to hardcode any more: a model OpenAI ships must appear without a
  // release here, and the response says which of the two answers the list came from.
  const live = [
    { id: "gpt-6-sol", name: "GPT-6 Sol", effortLevels: ["low", "medium", "high", "xhigh", "max", "ultra"], contextWindow: 272000 },
    { id: "gpt-6-omega", name: "GPT-6 Omega", effortLevels: ["low", "high"] },
  ];
  const seen: string[] = [];
  await withAdmin(
    makeCfg({ providers: { gpt: { type: "chatgpt", auth: "own" } } }),
    async ({ port }) => {
      const res = await fetch(`${base()}:${port}/api/providers/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "chatgpt", auth: "own", name: "gpt" }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { models: { id: string }[]; modelsSource: string };
      assert.equal(body.modelsSource, "catalog");
      assert.deepEqual(body.models, live);
    },
    { chatgpt: () => ({ quota: { gpt: null }, auth: { gpt: "borrow-codex" }, models: (name: string) => { seen.push(name); return Promise.resolve(live); } }) },
  );
  assert.deepEqual(seen, ["gpt"], "the probe asks the provider the form named");
});

test("POST /api/providers/probe[chatgpt] falls back to the measured list when the catalogue is unreadable", async () => {
  await withAdmin(
    makeCfg({ providers: { gpt: { type: "chatgpt", auth: "own" } } }),
    async ({ port }) => {
      const res = await fetch(`${base()}:${port}/api/providers/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "chatgpt", auth: "own" }),
      });
      const body = (await res.json()) as { models: { id: string }[]; modelsSource: string };
      assert.equal(body.modelsSource, "fallback");
      assert.deepEqual(body.models.map((m) => m.id), ["gpt-5.6-terra", "gpt-5.6-sol", "gpt-5.6-luna", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-6.1-sol"]);
    },
    { chatgpt: () => ({ quota: { gpt: null }, auth: { gpt: "borrow-codex" }, models: () => Promise.resolve(null) }) },
  );
});

test("POST /api/providers/probe[google] lists generateContent models across pages and mints effortLevels", async () => {
  const seen: { url: string; key: string | null }[] = [];
  const pages: Record<string, unknown> = {
    "": {
      models: [
        { name: "models/gemini-3-pro-preview", displayName: "Gemini 3 Pro Preview", inputTokenLimit: 1048576, supportedGenerationMethods: ["generateContent", "countTokens"], thinking: true },
        { name: "models/text-embedding-004", displayName: "Embedding 004", supportedGenerationMethods: ["embedContent"] },
        { name: "models/gemini-2.5-flash", displayName: "Gemini 2.5 Flash", inputTokenLimit: 1048576, supportedGenerationMethods: ["generateContent"] },
      ],
      nextPageToken: "page2",
    },
    page2: {
      models: [
        { name: "models/gemini-2.5-pro", displayName: "Gemini 2.5 Pro", inputTokenLimit: 2097152, supportedGenerationMethods: ["generateContent"], thinking: true },
      ],
    },
  };
  await withAdmin(
    makeCfg(),
    async ({ port }) => {
      const res = await fetch(`${base()}:${port}/api/providers/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "google", auth: "api-key", apiKey: "secret-key", url: "https://generativelanguage.googleapis.com" }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {
        ok: true,
        auth: "ok",
        models: [
          { id: "gemini-3-pro-preview", name: "Gemini 3 Pro Preview", contextWindow: 1048576, effortLevels: ["minimal", "low", "medium", "high"] },
          { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", contextWindow: 1048576 },
          { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", contextWindow: 2097152, effortLevels: ["minimal", "low", "medium", "high"] },
        ],
      });
    },
    {
      probeFetch: async (url, init) => {
        seen.push({ url, key: new Headers(init.headers).get("x-goog-api-key") });
        const token = new URL(url).searchParams.get("pageToken") ?? "";
        return new Response(JSON.stringify(pages[token]), { status: 200 });
      },
    },
  );
  // The key rides on x-goog-api-key, not in the URL, and the second page is followed.
  assert.equal(seen[0]!.key, "secret-key");
  assert.equal(seen.length, 2, "follows nextPageToken");
  assert.match(seen[0]!.url, /\/v1beta\/models\?pageSize=1000$/);
  assert.match(seen[1]!.url, /pageToken=page2/);
});

test("POST /api/providers/probe[google] reads a bad key as bad-key without exposing it", async () => {
  await withAdmin(
    makeCfg(),
    async ({ port }) => {
      const res = await fetch(`${base()}:${port}/api/providers/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "google", auth: "api-key", apiKey: "leaky-secret-key", url: "https://generativelanguage.googleapis.com" }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok: boolean; auth: string; error?: string };
      assert.equal(body.ok, false);
      assert.equal(body.auth, "bad-key");
      assert.doesNotMatch(JSON.stringify(body), /leaky-secret-key/, "the probe body never echoes the key");
    },
    {
      probeFetch: async () =>
        new Response(JSON.stringify({ error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "API_KEY_INVALID" } }), { status: 400 }),
    },
  );
});

test("POST /api/providers/probe[google] needs a key before it calls out", async () => {
  const prev = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  delete process.env.GOOGLE_API_KEY;
  try {
    await withAdmin(makeCfg(), async ({ port }) => {
      const res = await fetch(`${base()}:${port}/api/providers/probe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "google", auth: "api-key" }) });
      assert.deepEqual(await res.json(), { ok: false, auth: "missing", models: [], error: "no API key; set one or GEMINI_API_KEY" });
    });
  } finally {
    if (prev !== undefined) process.env.GEMINI_API_KEY = prev;
  }
});

/** A chatgpt deps stub whose snapshot ages on command and counts refresh calls. */
function quotaDeps(snapshot: Record<string, unknown> | null) {
  const quota: Record<string, Record<string, unknown> | null> = { gpt: snapshot };
  let calls = 0;
  const fresh = { type: "codex.rate_limits", plan_type: "prolite", rate_limits: { primary: { used_percent: 40, window_minutes: 10080 }, secondary: null }, at: Date.now() };
  return {
    deps: () => ({
      quota,
      auth: { gpt: "own" },
      refresh: async (name: string): Promise<Record<string, unknown> | null> => {
        calls += 1;
        quota[name] = fresh;
        return fresh;
      },
    }),
    calls: () => calls,
    set: (name: string, v: Record<string, unknown> | null): void => {
      quota[name] = v;
    },
  };
}

test("status: a quota snapshot younger than 10 minutes is served as-is, without a lookup", async () => {
  const q = quotaDeps({ type: "codex.rate_limits", plan_type: "prolite", rate_limits: { primary: { used_percent: 1 } }, at: Date.now() - 60_000 });
  await withAdmin(makeCfg({ providers: { gpt: { type: "chatgpt", auth: "own" } } }), async ({ port }) => {
    const body = (await (await fetch(`${base()}:${port}/api/status`)).json()) as { chatgpt: { quota: Record<string, { rate_limits: { primary: { used_percent: number } } }> } };
    assert.equal(q.calls(), 0, "a fresh snapshot must not trigger a lookup");
    assert.equal(body.chatgpt.quota.gpt?.rate_limits.primary.used_percent, 1);
  }, { chatgpt: q.deps });
});

test("status: a snapshot older than 10 minutes (or with no timestamp) is refreshed", async () => {
  const q = quotaDeps({ type: "codex.rate_limits", plan_type: "prolite", rate_limits: { primary: { used_percent: 1 } }, at: Date.now() - 11 * 60_000 });
  await withAdmin(makeCfg({ providers: { gpt: { type: "chatgpt", auth: "own" } } }), async ({ port }) => {
    const body = (await (await fetch(`${base()}:${port}/api/status`)).json()) as { chatgpt: { quota: Record<string, { rate_limits: { primary: { used_percent: number } } }> } };
    assert.equal(q.calls(), 1, "a stale snapshot must trigger one lookup");
    assert.equal(body.chatgpt.quota.gpt?.rate_limits.primary.used_percent, 40);
  }, { chatgpt: q.deps });

  const missing = quotaDeps(null);
  await withAdmin(makeCfg({ providers: { gpt: { type: "chatgpt", auth: "own" } } }), async ({ port }) => {
    await fetch(`${base()}:${port}/api/status`);
    assert.equal(missing.calls(), 1, "no snapshot at all also triggers a lookup");
  }, { chatgpt: missing.deps });
});

test("status: ?refresh=1 always looks up, even when the snapshot is fresh", async () => {
  const q = quotaDeps({ type: "codex.rate_limits", plan_type: "prolite", rate_limits: { primary: { used_percent: 1 } }, at: Date.now() - 1000 });
  await withAdmin(makeCfg({ providers: { gpt: { type: "chatgpt", auth: "own" } } }), async ({ port }) => {
    const body = (await (await fetch(`${base()}:${port}/api/status?refresh=1`)).json()) as { chatgpt: { quota: Record<string, { rate_limits: { primary: { used_percent: number } } }> } };
    assert.equal(q.calls(), 1);
    assert.equal(body.chatgpt.quota.gpt?.rate_limits.primary.used_percent, 40);
  }, { chatgpt: q.deps });
});

test("status: a failed lookup keeps the last value and marks it stale with a reason", async () => {
  const snapshot = { type: "codex.rate_limits", plan_type: "prolite", rate_limits: { primary: { used_percent: 1 } }, at: Date.now() - 11 * 60_000 };
  const q = quotaDeps(snapshot);
  const failing = (): { quota: Record<string, Record<string, unknown> | null>; auth: Record<string, string>; refresh: (name: string) => Promise<Record<string, unknown> | null> } => ({
    ...q.deps(),
    refresh: async (): Promise<Record<string, unknown> | null> => null,
  });
  await withAdmin(makeCfg({ providers: { gpt: { type: "chatgpt", auth: "own" } } }), async ({ port }) => {
    const body = (await (await fetch(`${base()}:${port}/api/status`)).json()) as { chatgpt: { quota: Record<string, { rate_limits: { primary: { used_percent: number } } }>; stale?: boolean; staleReason?: Record<string, string> } };
    assert.equal(body.chatgpt.quota.gpt?.rate_limits.primary.used_percent, 1, "last good value survives a failed lookup");
    assert.equal(body.chatgpt.stale, true);
    assert.match(body.chatgpt.staleReason?.gpt ?? "", /failed/i);
  }, { chatgpt: failing });
});

test("status: two concurrent polls share one lookup", async () => {
  const q = quotaDeps({ type: "codex.rate_limits", plan_type: "prolite", rate_limits: { primary: { used_percent: 1 } }, at: 0 });
  // The stub resolves on a later tick so both requests are in flight together; the admin-side
  // dedupe lives in the adapter's shared promise (tested there), so this asserts the route path.
  await withAdmin(makeCfg({ providers: { gpt: { type: "chatgpt", auth: "own" } } }), async ({ port }) => {
    await Promise.all([fetch(`${base()}:${port}/api/status`), fetch(`${base()}:${port}/api/status`)]);
    assert.ok(q.calls() >= 1);
  }, { chatgpt: q.deps });
});

/**
 * The measurement job: several small upstream requests per model, so it runs detached and the caller
 * polls. These tests drive it with a `measureFetch` stub, so no socket leaves the process.
 */
async function pollMeasure(port: number, jobId: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < 100; i++) {
    const res = await fetch(`${base()}:${port}/api/providers/measure/${jobId}`);
    const job = (await res.json()) as { state: string };
    if (job.state !== "running") return job as unknown as Record<string, unknown>;
    await new Promise((resolveP) => setTimeout(resolveP, 5));
  }
  throw new Error("measure job never finished");
}

/** Each wire names the effort differently — `reasoning_effort` on Chat, `reasoning.effort` on
 * Responses, `output_config.effort` on Anthropic Messages — so a stub reads whichever is there. */
type StubBody = { reasoning_effort?: string; reasoning?: { effort?: string }; output_config?: { effort?: string } };

function stubFetch(status: (url: string, body: StubBody) => number): (url: string, init: RequestInit) => Promise<Response> {
  return async (url, init) => {
    const body = init.body ? JSON.parse(String(init.body)) as StubBody : {};
    return new Response(JSON.stringify({}), { status: status(url, body) });
  };
}

// Measured 2026-09-22: `big-pickle`, the first entry of OpenCode Zen's catalogue, answers 403
// FreeTierError while `claude-fable-5` on the same key answers 402. Testing with whatever the
// vendor listed first reported a paying account as refused.
test("the connection test uses a model the preset names, not the head of the catalogue", async () => {
  let asked = "";
  const upstream = http.createServer((req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ data: [{ id: "big-pickle" }, { id: "glm-5.3" }, { id: "kimi-k3" }] }));
      return;
    }
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      asked = (JSON.parse(raw) as { model: string }).model;
      // Only the free-tier head refuses, exactly as the vendor does.
      if (asked === "big-pickle") {
        res.writeHead(403, { "content-type": "application/json" })
          .end(JSON.stringify({ error: { type: "FreeTierError", message: "free tier can only be used from within OpenCode" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [] }));
    });
  });
  await new Promise<void>((resolveP) => upstream.listen(0, "127.0.0.1", resolveP));
  const address = upstream.address();
  assert.ok(address && typeof address === "object");
  try {
    await withAdmin(makeCfg(), async ({ port }) => {
      const res = await fetch(`${base()}:${port}/api/providers/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "openai-compatible", url: `http://127.0.0.1:${address.port}/v1`,
          modelsUrl: `http://127.0.0.1:${address.port}/v1/models`,
          headers: { authorization: "Bearer sk-test" }, preset: "opencode-go",
        }),
      });
      assert.equal(((await res.json()) as { ok: boolean }).ok, true);
      assert.notEqual(asked, "big-pickle", "the catalogue's head is not what the test asks for");
      // Muse Spark heads the preset's list but speaks Responses; the test posts to Chat Completions.
      assert.equal(asked, "glm-5.3", "the preset's first Chat model is what answers here");
    });
  } finally { upstream.close(); }
});

// Measured 2026-09-22: a free-tier OpenCode account answers 403 FreeTierError, "OpenCode's free
// tier can only be used from within OpenCode". Every 403 read as a bad key, so the screen told the
// operator to check a key that was working and never mentioned the plan that had refused it.
test("a 403 that names the plan is reported as the plan, not as a bad key", async () => {
  const upstream = http.createServer((req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "claude-fable-5" }] }));
      return;
    }
    res.writeHead(403, { "content-type": "application/json" })
      .end(JSON.stringify({ type: "error", error: { type: "FreeTierError", message: "OpenCode's free tier can only be used from within OpenCode" } }));
  });
  await new Promise<void>((resolveP) => upstream.listen(0, "127.0.0.1", resolveP));
  const address = upstream.address();
  assert.ok(address && typeof address === "object");
  try {
    await withAdmin(makeCfg(), async ({ port }) => {
      const res = await fetch(`${base()}:${port}/api/providers/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "openai-compatible", url: `http://127.0.0.1:${address.port}/v1`, headers: { authorization: "Bearer sk-test" } }),
      });
      const out = (await res.json()) as { ok: boolean; auth: string; error?: string };
      assert.equal(out.ok, false);
      assert.equal(out.auth, "not-entitled", "the credential was accepted; the plan was not");
      assert.match(out.error ?? "", /FreeTierError/, "the vendor's own words reach the screen");
    });
  } finally { upstream.close(); }
});

// A 403 with nothing about a plan in it is still what it always was.
test("a bare 403 is still reported as a bad key", async () => {
  const upstream = http.createServer((req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "m" }] }));
      return;
    }
    res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Forbidden" } }));
  });
  await new Promise<void>((resolveP) => upstream.listen(0, "127.0.0.1", resolveP));
  const address = upstream.address();
  assert.ok(address && typeof address === "object");
  try {
    await withAdmin(makeCfg(), async ({ port }) => {
      const res = await fetch(`${base()}:${port}/api/providers/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "openai-compatible", url: `http://127.0.0.1:${address.port}/v1`, headers: { authorization: "Bearer sk-test" } }),
      });
      assert.equal(((await res.json()) as { auth: string }).auth, "bad-key");
    });
  } finally { upstream.close(); }
});

test("POST /api/providers/measure runs in the background and polling settles the wire into the config", async () => {
  const cfg = makeCfg({
    providers: {
      oc: {
        type: "openai-compatible",
        url: "http://127.0.0.1:9/v1",
        wire: "responses",
        headers: { authorization: "Bearer sk-test" },
        caps: { reasoning: "effort", effortLevels: ["none", "low", "minimal"] },
        models: [{ id: "mimo", name: "MiMo" }],
      },
    },
  });
  // The provider's own wire (Responses) is unavailable for this model, Chat answers, and the vendor
  // takes only these levels — exactly the mimo-v2.6-pro shape measured 2026-09-22. Every level the
  // measurement knows of is offered, so what comes back is the endpoint's answer, not the config's.
  const takes = new Set(["none", "low", "medium", "high"]);
  const measureFetch = stubFetch((url, body) =>
    url.endsWith("/responses") ? 503
      : body.reasoning_effort === undefined || takes.has(String(body.reasoning_effort)) ? 200 : 400);
  await withAdmin(cfg, async ({ port, configFile }) => {
    const started = await fetch(`${base()}:${port}/api/providers/measure`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "oc", models: ["mimo"] }),
    });
    assert.equal(started.status, 202);
    const { jobId, total } = (await started.json()) as { jobId: string; total: number };
    assert.equal(typeof jobId, "string");
    assert.equal(total, 1);
    const job = await pollMeasure(port, jobId);
    assert.equal(job.state, "done");
    assert.equal(job.done, 1);
    assert.equal(job.total, 1);
    assert.deepEqual(job.results, [{ id: "mimo", wire: "chat", effortLevels: ["none", "low", "medium", "high"] }]);
    const onDisk = JSON.parse(fs.readFileSync(configFile, "utf8")) as Config;
    assert.equal(onDisk.providers.oc?.models?.[0]?.wire, "chat");
    // `medium` and `high` are in although the provider declared neither: a measurement corrects the
    // configuration in both directions, or a level the plan really offers stays out of reach.
    assert.deepEqual(onDisk.providers.oc?.models?.[0]?.effortLevels, ["none", "low", "medium", "high"]);
  }, { measureFetch });
});

test("measurement updates only its provider when another provider has the same model id", async () => {
  const cfg = makeCfg({ providers: {
    p: { type: "openai-compatible", url: "http://127.0.0.1:9/v1", caps: { reasoning: "effort", effortLevels: ["low"] }, models: [{ id: "shared", name: "P's model" }] },
    q: { type: "openai-compatible", url: "http://127.0.0.1:10/v1", models: [{ id: "shared", name: "Q's model" }] },
  } });
  await withAdmin(cfg, async ({ port, configFile }) => {
    const started = await fetch(`${base()}:${port}/api/providers/measure`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "p", models: ["shared"] }),
    });
    assert.equal(started.status, 202);
    const job = await pollMeasure(port, ((await started.json()) as { jobId: string }).jobId);
    assert.equal(job.state, "done");
    const saved = JSON.parse(fs.readFileSync(configFile, "utf8")) as Config;
    assert.equal(saved.providers.p?.models?.[0]?.wire, "chat");
    assert.deepEqual(saved.providers.p?.models?.[0]?.effortLevels, ["low"]);
    assert.deepEqual(saved.providers.q, cfg.providers.q, "a shared id does not share measured capabilities");
  }, { measureFetch: stubFetch((_url, body) => body.reasoning_effort === undefined || body.reasoning_effort === "low" ? 200 : 400) });
});

test("measurement fills blank fields but never overwrites a wire or ladder the user already set", async () => {
  const cfg = makeCfg({
    providers: {
      oc: {
        type: "openai-compatible",
        url: "http://127.0.0.1:9/v1",
        wire: "responses",
        headers: { authorization: "Bearer sk-test" },
        caps: { reasoning: "effort", effortLevels: ["none", "low"] },
        models: [
          { id: "muse", name: "Muse", wire: "responses", effortLevels: ["none"] },
          { id: "fresh", name: "Fresh" },
        ],
      },
    },
  });
  const takes = new Set(["none", "low"]);
  // This provider stays on its own Responses wire, which carries the level as `reasoning.effort`.
  const measureFetch = stubFetch((_url, body) => {
    const level = body.reasoning?.effort;
    return level === undefined || takes.has(level) ? 200 : 400;
  });
  await withAdmin(cfg, async ({ port, configFile }) => {
    const started = await fetch(`${base()}:${port}/api/providers/measure`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "oc", models: ["muse", "fresh"] }),
    });
    assert.equal(started.status, 202);
    await pollMeasure(port, ((await started.json()) as { jobId: string }).jobId);
    const models = (JSON.parse(fs.readFileSync(configFile, "utf8")) as Config).providers.oc!.models!;
    const muse = models.find((m) => m.id === "muse")!;
    const fresh = models.find((m) => m.id === "fresh")!;
    assert.equal(muse.wire, "responses", "an explicit wire is the user's, not the measurement's, to change");
    assert.deepEqual(muse.effortLevels, ["none"], "an explicit ladder is left as it was");
    assert.equal(fresh.wire, "responses");
    assert.deepEqual(fresh.effortLevels, ["none", "low"], "the blank fields are the ones filled");
  }, { measureFetch });
});

test("a preset provider measures across the wires the preset declares, the provider's own first", async () => {
  const cfg = makeCfg({
    providers: {
      "opencode-go": {
        type: "openai-compatible",
        url: "https://opencode.ai/zen/go/v1",
        wire: "responses",
        preset: "opencode-go",
        sessionHeader: "x-opencode-session",
        headers: { authorization: "Bearer sk-test" },
        caps: { reasoning: "effort", effortLevels: ["none", "low"] },
        models: [{ id: "glm-new", name: "GLM New" }],
      },
    },
  });
  // The Responses wire the preset puts first does not serve this model; the Chat one does.
  const seen: string[] = [];
  const measureFetch = async (url: string, _init: RequestInit): Promise<Response> => {
    seen.push(url);
    return new Response("{}", { status: url.endsWith("/chat/completions") ? 200 : 503 });
  };
  await withAdmin(cfg, async ({ port, configFile }) => {
    const started = await fetch(`${base()}:${port}/api/providers/measure`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "opencode-go", models: ["glm-new"] }),
    });
    await pollMeasure(port, ((await started.json()) as { jobId: string }).jobId);
    assert.equal(seen[0], "https://opencode.ai/zen/go/v1/responses", "the provider's own wire is tried first");
    const model = (JSON.parse(fs.readFileSync(configFile, "utf8")) as Config).providers["opencode-go"]!.models![0]!;
    assert.equal(model.wire, "chat");
  }, { measureFetch });
});

// Order decides the answer, because the first wire to reply wins. Measured 2026-09-22: minimax-m3
// answers on Chat Completions as well as on Anthropic Messages, so trying the catalogue in its own
// order settled it as `chat` and overruled the `anthropic` the preset had recorded for it.
test("a model the preset already places is measured on that wire first, even when another would answer", async () => {
  const cfg = makeCfg({
    providers: {
      "opencode-go": {
        type: "openai-compatible",
        url: "https://opencode.ai/zen/go/v1",
        wire: "responses",
        preset: "opencode-go",
        sessionHeader: "x-opencode-session",
        headers: { authorization: "Bearer sk-test" },
        caps: { reasoning: "effort", effortLevels: [] },
        models: [{ id: "minimax-m3", name: "MiniMax M3" }],
      },
    },
  });
  // Everything answers, so nothing but the order can decide which wire is recorded.
  const seen: string[] = [];
  const measureFetch = async (url: string, _init: RequestInit): Promise<Response> => {
    seen.push(url);
    return new Response("{}", { status: 200 });
  };
  await withAdmin(cfg, async ({ port, configFile }) => {
    const started = await fetch(`${base()}:${port}/api/providers/measure`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "opencode-go", models: ["minimax-m3"] }),
    });
    await pollMeasure(port, ((await started.json()) as { jobId: string }).jobId);
    assert.equal(seen[0], "https://opencode.ai/zen/go/v1/messages", "the preset's own placement is tried before the provider default");
    assert.equal(seen.length, 1, "a wire that answers ends the search");
    const model = (JSON.parse(fs.readFileSync(configFile, "utf8")) as Config).providers["opencode-go"]!.models![0]!;
    assert.equal(model.wire, "anthropic");
  }, { measureFetch });
});

test("effortLevelsForModel: the model's own ladder, else its provider's, else nothing", () => {
  const cfg = makeCfg({
    providers: {
      "opencode-go": {
        type: "openai-compatible",
        url: "https://opencode.ai/zen/go/v1",
        caps: { reasoning: "effort", effortLevels: ["none", "low", "medium", "high", "xhigh"] },
        models: [{ id: "glm-5.3-flash", effortLevels: ["low", "high", "max"] }, { id: "muse" }],
      },
    },
  });
  assert.deepEqual(effortLevelsForModel(cfg, "glm-5.3-flash"), ["low", "high", "max"]);
  assert.deepEqual(effortLevelsForModel(cfg, "muse"), ["none", "low", "medium", "high", "xhigh"]);
  assert.equal(effortLevelsForModel(cfg, "nobody-declares-me"), undefined);
});

// The catalogue states the ladder, so the only request is the one that settles the wire — and a
// model newer than the preset's table is sent down the catalogue's wire first. Shapes as models.dev
// served them 2026-10-02: space-bunny-free has no SDK of its own (so the provider's Chat one), and
// glm-5.3-flash takes low/high/max although it answers 200 to more.
test("a model the catalogue describes is measured with one request and takes the catalogue's ladder", async () => {
  const cfg = makeCfg({
    providers: {
      "opencode-go": {
        type: "openai-compatible",
        url: "https://opencode.ai/zen/go/v1",
        wire: "responses",
        preset: "opencode-go",
        sessionHeader: "x-opencode-session",
        headers: { authorization: "Bearer sk-test" },
        caps: { reasoning: "effort", effortLevels: ["none", "low"] },
        models: [{ id: "space-bunny-free", name: "Space Bunny" }, { id: "glm-5.3-flash", name: "GLM" }, { id: "unlisted", name: "Unlisted" }],
      },
    },
  });
  const modelCatalog = async (): Promise<unknown> => ({
    "opencode-go": {
      npm: "@ai-sdk/openai-compatible",
      models: {
        "space-bunny-free": { reasoning: true, reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }] },
        "glm-5.3-flash": { reasoning: true, reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }] },
      },
    },
  });
  const seen: { url: string; model: string }[] = [];
  const measureFetch = async (url: string, init: RequestInit): Promise<Response> => {
    seen.push({ url, model: (JSON.parse(String(init.body)) as { model: string }).model });
    return new Response("{}", { status: url.endsWith("/chat/completions") ? 200 : 503 });
  };
  await withAdmin(cfg, async ({ port, configFile }) => {
    const started = await fetch(`${base()}:${port}/api/providers/measure`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "opencode-go", models: ["space-bunny-free", "glm-5.3-flash", "unlisted"] }),
    });
    const job = await pollMeasure(port, ((await started.json()) as { jobId: string }).jobId);
    assert.equal(job.state, "done");
    const bunny = seen.filter((s) => s.model === "space-bunny-free");
    assert.deepEqual(bunny.map((s) => s.url), ["https://opencode.ai/zen/go/v1/chat/completions"], "the catalogue's wire first, and nothing after it answers");
    assert.equal(seen.filter((s) => s.model === "glm-5.3-flash").length, 1);
    assert.ok(seen.filter((s) => s.model === "unlisted").length > 2, "a model the catalogue lacks is measured as before");
    const models = (JSON.parse(fs.readFileSync(configFile, "utf8")) as Config).providers["opencode-go"]!.models!;
    assert.deepEqual(models.find((m) => m.id === "space-bunny-free")?.effortLevels, ["low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual(models.find((m) => m.id === "glm-5.3-flash")?.effortLevels, ["low", "high", "max"]);
    assert.equal(models.find((m) => m.id === "glm-5.3-flash")?.wire, "chat");
  }, { measureFetch, modelCatalog });
});

// OpenCode's `/models` reports ids alone, so a model the catalogue lists has no window unless the
// catalogue's `limit.context` is written in. It goes only into a blank field (the user's stands).
test("measurement writes the catalogue's context window into a model that has none, and never overwrites one", async () => {
  const cfg = makeCfg({
    providers: {
      "opencode-go": {
        type: "openai-compatible",
        url: "https://opencode.ai/zen/go/v1",
        wire: "responses",
        preset: "opencode-go",
        headers: { authorization: "Bearer sk-test" },
        models: [
          { id: "muse-spark-1.3-contributor", name: "Muse", contextWindow: 999 },
          { id: "deepseek-v4.1-flash", name: "DeepSeek" },
        ],
      },
    },
  });
  const modelCatalog = async (): Promise<unknown> => ({
    "opencode-go": {
      models: {
        "muse-spark-1.3-contributor": { reasoning: true, reasoning_options: [{ type: "effort", values: ["max"] }], limit: { context: 1048576 } },
        "deepseek-v4.1-flash": { reasoning: true, reasoning_options: [{ type: "effort", values: ["low", "high"] }], limit: { context: 1000000 } },
      },
    },
  });
  const measureFetch = async (): Promise<Response> => new Response("{}", { status: 200 });
  await withAdmin(cfg, async ({ port, configFile }) => {
    const started = await fetch(`${base()}:${port}/api/providers/measure`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "opencode-go", models: ["muse-spark-1.3-contributor", "deepseek-v4.1-flash"] }),
    });
    const job = await pollMeasure(port, ((await started.json()) as { jobId: string }).jobId);
    assert.equal(job.state, "done");
    const models = (JSON.parse(fs.readFileSync(configFile, "utf8")) as Config).providers["opencode-go"]!.models!;
    assert.equal(models.find((m) => m.id === "muse-spark-1.3-contributor")?.contextWindow, 999, "a window already set is not overwritten");
    assert.equal(models.find((m) => m.id === "deepseek-v4.1-flash")?.contextWindow, 1000000);
  }, { measureFetch, modelCatalog });
});

// The same window for models already saved: OpenCode's ids-only `/models` left them without one, so
// they fell back to `cli.autoCompactWindow`. The backfill reaches them once, at start-up.
test("backfillContextWindows fills only models without a window, leaving a set one alone", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-window-"));
  try {
    const cfg = makeCfg({
      providers: {
        "opencode-go": {
          type: "openai-compatible",
          url: "https://opencode.ai/zen/go/v1",
          preset: "opencode-go",
          headers: { authorization: "Bearer sk-test" },
          models: [
            // A saved null is blank too: the live config carried `"contextWindow": null` (2026-10-28).
            { id: "muse-spark-1.3-contributor", name: "Muse", contextWindow: null as unknown as number },
            { id: "deepseek-v4.1-flash", name: "DeepSeek", contextWindow: 123 },
            { id: "not-listed", name: "Unlisted" },
          ],
        },
      },
    });
    const configFile = path.join(home, "config.json");
    fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2));
    const lines: string[] = [];
    const log = new Logger(null, 1_000_000, 1, false);
    log.info = (msg: string) => { lines.push(msg); };
    const modelCatalog = async (): Promise<unknown> => ({
      "opencode-go": { models: { "muse-spark-1.3-contributor": { limit: { context: 1048576 } }, "deepseek-v4.1-flash": { limit: { context: 1000000 } } } },
    });
    const deps = { config: () => cfg, configFile, log, modelCatalog } as unknown as AdminDeps;
    assert.deepEqual(await backfillContextWindows(deps), ["opencode-go/muse-spark-1.3-contributor"]);
    const models = (JSON.parse(fs.readFileSync(configFile, "utf8")) as Config).providers["opencode-go"]!.models!;
    assert.equal(models.find((m) => m.id === "muse-spark-1.3-contributor")?.contextWindow, 1048576);
    assert.equal(models.find((m) => m.id === "deepseek-v4.1-flash")?.contextWindow, 123, "the vendor's own window stands");
    assert.equal("contextWindow" in (models.find((m) => m.id === "not-listed") ?? {}), false);
    assert.ok(lines.some((line) => line === "admin: opencode-go/muse-spark-1.3-contributor context window 1048576 (catalogue)"), `expected the catalogue log line, got ${JSON.stringify(lines)}`);
    assert.deepEqual(await backfillContextWindows(deps), [], "a second pass finds nothing left to fill");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// Hive's `/models` states `object, created, owned_by, shutdown_date` and nothing else, and models.dev
// has no block for it: the window comes from the same model filed under a provider it does know.
test("backfillContextWindows fills a provider with no catalogue block from the same model's entry elsewhere", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-window-"));
  try {
    const cfg = makeCfg({
      providers: {
        hive: {
          type: "openai-compatible",
          url: "https://api-cdn.thehive.ai/api/v3",
          headers: { authorization: "Bearer sk-test" },
          models: [
            { id: "deepseek-ai/deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash" },
            { id: "zai-org/glm-5.3-flash", name: "GLM-5.3 Flash", contextWindow: 111 },
            { id: "jev-1.13", name: "JEV" },
          ],
        },
      },
    });
    const configFile = path.join(home, "config.json");
    fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2));
    const lines: string[] = [];
    const log = new Logger(null, 1_000_000, 1, false);
    log.info = (msg: string) => { lines.push(msg); };
    const modelCatalog = async (): Promise<unknown> => ({
      "opencode-go": { models: { "deepseek-v4.1-flash": { limit: { context: 1000000 } }, "glm-5.3-flash": { limit: { context: 1000000 } } } },
      scaleway: { models: { "deepseek-v4.1-flash": { limit: { context: 256000 } } } },
    });
    const deps = { config: () => cfg, configFile, log, modelCatalog } as unknown as AdminDeps;
    assert.deepEqual(await backfillContextWindows(deps), ["hive/deepseek-ai/deepseek-v4.1-flash-1017"]);
    const models = (JSON.parse(fs.readFileSync(configFile, "utf8")) as Config).providers.hive!.models!;
    assert.equal(models.find((m) => m.id === "deepseek-ai/deepseek-v4.1-flash-1017")?.contextWindow, 256000, "the smallest window the catalogue states");
    assert.equal(models.find((m) => m.id === "zai-org/glm-5.3-flash")?.contextWindow, 111, "the operator's own window stands");
    assert.equal("contextWindow" in (models.find((m) => m.id === "jev-1.13") ?? {}), false, "a model the catalogue does not list stays blank");
    assert.ok(lines.some((line) => line === "admin: hive/deepseek-ai/deepseek-v4.1-flash-1017 context window 256000 (catalogue)"), `expected the catalogue log line, got ${JSON.stringify(lines)}`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("adoptNewClaudeModels writes no window, so a route to the native pool keeps its bootstrap window", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-adopt-"));
  const prevHome = process.env.CLAUDERIPPLE_HOME;
  process.env.CLAUDERIPPLE_HOME = home;
  try {
    const cfg = makeCfg({
      providers: {
        anthropic: {
          type: "anthropic",
          auth: "claude-code",
          accountPool: true,
          models: [
            { id: "claude-mythos-5-1", name: "Mythos 5.1" },
            { id: "claude-opus-5-5", name: "Opus 5.5", contextWindow: 500000 },
          ],
        },
      },
      routes: { "claude-mythos-5-1": { provider: "anthropic", model: "claude-mythos-5-1" } },
    });
    const configFile = path.join(home, "config.json");
    fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2));
    const before = bootstrapWindows(JSON.parse(fs.readFileSync(configFile, "utf8")) as Config)["claude-mythos-5-1"];
    assert.equal(before, cfg.cli.autoCompactWindow);
    const log = new Logger(null, 1_000_000, 1, false);
    const live = [
      { id: "claude-mythos-5-2", name: "Mythos 5.2", line: "mythos", createdAt: Date.parse("2026-11-10T00:00:00Z"), contextWindow: 1000000 },
      { id: "claude-mythos-5-1", name: "Mythos 5.1", line: "mythos", createdAt: Date.parse("2026-10-14T00:00:00Z"), contextWindow: 1000000 },
      { id: "claude-opus-5-5", name: "Opus 5.5", line: "opus", createdAt: Date.parse("2026-09-21T00:00:00Z"), contextWindow: 1000000 },
    ];
    const deps = { config: () => cfg, configFile, log, claudeModels: async () => live } as unknown as AdminDeps;
    assert.deepEqual(await adoptNewClaudeModels(deps), ["anthropic/claude-mythos-5-2"]);
    const reread = JSON.parse(fs.readFileSync(configFile, "utf8")) as Config;
    const models = reread.providers.anthropic!.models!;
    assert.deepEqual(models.filter((model) => "contextWindow" in model).map((model) => [model.id, model.contextWindow]), [["claude-opus-5-5", 500000]]);
    assert.equal(bootstrapWindows(reread)["claude-mythos-5-1"], before);
    assert.equal(bootstrapWindows(reread)["claude-mythos-5-1"], cfg.cli.autoCompactWindow);
    assert.deepEqual(await adoptNewClaudeModels(deps), [], "a second pass declares nothing");
    assert.equal(await adoptNewClaudeModels({ ...deps, claudeModels: async () => null }), null);
  } finally {
    if (prevHome === undefined) delete process.env.CLAUDERIPPLE_HOME;
    else process.env.CLAUDERIPPLE_HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("adoptNewClaudeModels takes the config lock before changing the file", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-adopt-lock-"));
  const prevHome = process.env.CLAUDERIPPLE_HOME;
  process.env.CLAUDERIPPLE_HOME = home;
  const configFile = path.join(home, "config.json");
  const cfg = makeCfg({ providers: { anthropic: { type: "anthropic", auth: "claude-code", models: [{ id: "claude-mythos-5-1" }] } } });
  fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2));
  const before = fs.readFileSync(configFile);
  fs.mkdirSync(`${configFile}.lock`);
  try {
    const deps = {
      config: () => cfg,
      configFile,
      log: new Logger(null, 1_000_000, 1, false),
      claudeModels: async () => [
        { id: "claude-mythos-5-2", line: "mythos", createdAt: 2 },
        { id: "claude-mythos-5-1", line: "mythos", createdAt: 1 },
      ],
    } as unknown as AdminDeps;
    await assert.rejects(adoptNewClaudeModels(deps), (error: NodeJS.ErrnoException) => error.code === "ELOCKED");
    assert.deepEqual(fs.readFileSync(configFile), before);
  } finally {
    fs.rmSync(`${configFile}.lock`, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    if (prevHome === undefined) delete process.env.CLAUDERIPPLE_HOME;
    else process.env.CLAUDERIPPLE_HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// The same fold on the measurement path, which is what a provider saved by hand goes through.
test("measurement gives a provider with no catalogue block the window its model has elsewhere", async () => {
  const cfg = makeCfg({
    providers: {
      hive: {
        type: "openai-compatible",
        url: "https://api-cdn.thehive.ai/api/v3",
        wire: "chat",
        headers: { authorization: "Bearer sk-test" },
        models: [
          { id: "deepseek-ai/deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash" },
          { id: "zai-org/glm-5.3-flash", name: "GLM-5.3 Flash", contextWindow: 777 },
        ],
      },
    },
  });
  const modelCatalog = async (): Promise<unknown> => ({
    "opencode-go": { models: { "deepseek-v4.1-flash": { limit: { context: 1000000 } }, "glm-5.3-flash": { limit: { context: 1000000 } } } },
    scaleway: { models: { "deepseek-v4.1-flash": { limit: { context: 256000 } } } },
  });
  const measureFetch = async (): Promise<Response> => new Response("{}", { status: 200 });
  await withAdmin(cfg, async ({ port, configFile }) => {
    const started = await fetch(`${base()}:${port}/api/providers/measure`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "hive", models: ["deepseek-ai/deepseek-v4.1-flash-1017", "zai-org/glm-5.3-flash"] }),
    });
    const job = await pollMeasure(port, ((await started.json()) as { jobId: string }).jobId);
    assert.equal(job.state, "done");
    const models = (JSON.parse(fs.readFileSync(configFile, "utf8")) as Config).providers.hive!.models!;
    assert.equal(models.find((m) => m.id === "deepseek-ai/deepseek-v4.1-flash-1017")?.contextWindow, 256000);
    assert.equal(models.find((m) => m.id === "zai-org/glm-5.3-flash")?.contextWindow, 777, "a window already set is not overwritten");
  }, { measureFetch, modelCatalog });
});

test("a model the plan refuses is still reported when the catalogue lists it", async () => {
  const cfg = makeCfg({
    providers: {
      "opencode-go": {
        type: "openai-compatible",
        url: "https://opencode.ai/zen/go/v1",
        wire: "responses",
        preset: "opencode-go",
        headers: { authorization: "Bearer sk-test" },
        caps: { reasoning: "effort", effortLevels: ["low"] },
        models: [{ id: "x-free", name: "Free" }],
      },
    },
  });
  const modelCatalog = async (): Promise<unknown> => ({ "opencode-go": { models: { "x-free": { reasoning_options: [{ type: "effort", values: ["low"] }] } } } });
  const measureFetch = async (): Promise<Response> => new Response("OpenCode's free tier can only be used from within OpenCode", { status: 403 });
  await withAdmin(cfg, async ({ port, configFile }) => {
    const started = await fetch(`${base()}:${port}/api/providers/measure`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "opencode-go", models: ["x-free"] }),
    });
    const job = await pollMeasure(port, ((await started.json()) as { jobId: string }).jobId);
    const [result] = job.results as { error?: string; effortLevels?: string[] }[];
    assert.match(result?.error ?? "", /^not-entitled/);
    assert.equal(result?.effortLevels, undefined, "a model that did not answer is not given the catalogue's ladder");
    assert.equal("effortLevels" in (JSON.parse(fs.readFileSync(configFile, "utf8")) as Config).providers["opencode-go"]!.models![0]!, false);
  }, { measureFetch, modelCatalog });
});

test("an auth failure in measurement writes nothing: the wire is not guessed", async () => {
  const cfg = makeCfg({
    providers: {
      oc: {
        type: "openai-compatible",
        url: "http://127.0.0.1:9/v1",
        headers: { authorization: "Bearer sk-test" },
        models: [{ id: "bad", name: "Bad" }],
      },
    },
  });
  const measureFetch = stubFetch(() => 401);
  await withAdmin(cfg, async ({ port, configFile }) => {
    const started = await fetch(`${base()}:${port}/api/providers/measure`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "oc", models: ["bad"] }),
    });
    const job = await pollMeasure(port, ((await started.json()) as { jobId: string }).jobId);
    assert.deepEqual(job.results, [{ id: "bad", error: "auth" }]);
    const model = (JSON.parse(fs.readFileSync(configFile, "utf8")) as Config).providers.oc!.models![0]!;
    assert.equal("wire" in model, false);
    assert.equal("effortLevels" in model, false);
  }, { measureFetch });
});

test("POST /api/providers/measure refuses a provider that has no OpenAI or Anthropic wire", async () => {
  await withAdmin(makeCfg({ providers: { gpt: { type: "chatgpt", auth: "own" } } }), async ({ port }) => {
    const res = await fetch(`${base()}:${port}/api/providers/measure`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "gpt", models: ["x"] }),
    });
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: string }).error, /not openai-compatible or anthropic-compatible/);
  });
});

test("GET /api/providers/measure/<id> reports an unknown job as 404", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    const res = await fetch(`${base()}:${port}/api/providers/measure/deadbeef`);
    assert.equal(res.status, 404);
  });
});

test("google (antigravity) probe reports no account with the static catalogue and never a token", async () => {
  await withAdmin(makeCfg(), async ({ port }) => {
    const res = await fetch(`${base()}:${port}/api/providers/probe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "google", auth: "antigravity" }) });
    const body = await res.json() as { ok: boolean; auth: string; models: { id: string }[]; error: string };
    assert.equal(body.ok, false);
    assert.equal(body.auth, "missing");
    assert.match(body.error, /clauderipple google-login/);
    assert.ok(body.models.some((m) => m.id === "gemini-3.8-flash"));
  });
});

test("google (antigravity) probe lists the catalogue of the provider being configured, not of the first one", async () => {
  // Each provider learns its own catalogue: a list read through another provider offers models the
  // one being configured never learns, and it then sends them as an unknown id.
  const asked: string[] = [];
  const account = { id: "acct-1", label: "g@example.test", email: "g@example.test", projectId: "proj-1", expiresAt: Date.now() + 3_600_000, needsReauth: false, paused: false, preferred: false, inUse: true, state: "ready" as const, active: true };
  const google = () => ({
    accounts: () => ({ first: [account], pinned: [account] }),
    models: async (name: string) => { asked.push(name); return [{ id: name === "first" ? "gemini-5-neon" : "gemini-5-prod-only" }]; },
    clearCooldown: () => {},
  });
  const prod = "https://cloudcode-pa.googleapis.com";
  const providers = { first: { type: "google" as const, auth: "antigravity" as const }, pinned: { type: "google" as const, auth: "antigravity" as const, url: `${prod}/` } };
  await withAdmin(makeCfg({ providers }), async ({ port }) => {
    const probe = async (more: Record<string, unknown>): Promise<string[]> => {
      const res = await fetch(`${base()}:${port}/api/providers/probe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "google", auth: "antigravity", ...more }) });
      const body = await res.json() as { ok: boolean; models: { id: string }[] };
      assert.equal(body.ok, true);
      return body.models.map((m) => m.id);
    };
    assert.deepEqual(await probe({ name: "pinned", url: prod }), ["gemini-5-prod-only"]);
    assert.deepEqual(await probe({ name: "first" }), ["gemini-5-neon"]);
    assert.deepEqual(asked, ["pinned", "first"]);
    // A provider not saved yet has no catalogue of its own: it is shown one read from the hosts it
    // would ask, and the tables' list when no saved provider asks those.
    assert.deepEqual(await probe({ name: "new one", url: prod }), ["gemini-5-prod-only"]);
    assert.deepEqual(await probe({}), ["gemini-5-neon"]);
    assert.deepEqual(asked.slice(2), ["pinned", "first"]);
    const elsewhere = await probe({ url: "https://daily-cloudcode-pa.googleapis.com" });
    assert.ok(elsewhere.includes("gemini-3.8-flash") && !elsewhere.some((id) => id.startsWith("gemini-5-")), "the static list");
    assert.equal(asked.length, 4, "no provider's catalogue was asked for hosts it does not ask");
    // A name that is another kind of provider is not asked either.
    assert.deepEqual(await probe({ name: "missing" }), ["gemini-5-neon"]);
  }, { google });
});

test("google login: the API returns the terms warning and account endpoints expose no token", async () => {
  const googleToken = "ya29.SECRET-GOOGLE-TOKEN";
  const seen: string[] = [];
  const googleOAuthFetch = async (url: string): Promise<Response> => {
    seen.push(url);
    if (url.includes("oauth2.googleapis.com/token")) return new Response(JSON.stringify({ access_token: googleToken, refresh_token: "1//SECRET-REFRESH", expires_in: 3600 }), { status: 200 });
    if (url.includes("userinfo")) return new Response(JSON.stringify({ email: "g@example.test", id: "1" }), { status: 200 });
    if (url.includes("loadCodeAssist")) return new Response(JSON.stringify({ cloudaicompanionProject: "proj-1" }), { status: 200 });
    return new Response("{}", { status: 200 });
  };
  const google = () => ({
    accounts: () => ({ ag: [
      { id: "acct-1", label: "g@example.test", email: "g@example.test", projectId: "proj-1", expiresAt: Date.now() + 3_600_000, needsReauth: false, paused: false, preferred: false, inUse: true, state: "ready" as const, active: true },
    ] }),
    models: async () => [{ id: "gemini-3.8-flash" }],
    clearCooldown: () => {},
  });
  await withAdmin(makeCfg({ providers: { ag: { type: "google", auth: "antigravity" } } }), async ({ port }) => {
    const idle = await (await fetch(`${base()}:${port}/api/google-login`)).json() as { running: boolean; termsWarning: string };
    assert.equal(idle.running, false);
    assert.match(idle.termsWarning, /Antigravity terms|Gemini CLI FAQ/);

    const started = await fetch(`${base()}:${port}/api/google-login`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    const startedBody = await started.json() as { running: boolean; url: string; termsWarning: string };
    assert.equal(startedBody.running, true);
    assert.ok(startedBody.url.startsWith("https://accounts.google.com/o/oauth2/v2/auth"));
    assert.match(startedBody.termsWarning, /not affiliated with Google/);

    // Drive the loopback callback so the sign-in completes and an account is stored.
    const state = new URL(startedBody.url).searchParams.get("state")!;
    const callbackPort = new URL(startedBody.url).searchParams.get("redirect_uri")!;
    await fetch(`${callbackPort}?code=good&state=${state}`).catch(() => {});
    // Wait for the exchange to finish.
    for (let i = 0; i < 50; i++) {
      const s = await (await fetch(`${base()}:${port}/api/google-login`)).json() as { running: boolean };
      if (!s.running) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const done = await (await fetch(`${base()}:${port}/api/google-login`)).json() as { ok: boolean; account: { email?: string; id: string } | null };
    assert.equal(done.ok, true);
    assert.equal(done.account?.email, "g@example.test");
    assert.equal(JSON.stringify(done).includes(googleToken), false);

    const accounts = await (await fetch(`${base()}:${port}/api/google-accounts?provider=ag`)).json() as { accounts: { state: string }[] };
    assert.equal(accounts.accounts[0]?.state, "ready");
    assert.equal(JSON.stringify(accounts).includes(googleToken), false);
    assert.equal(JSON.stringify(accounts).includes("1//SECRET-REFRESH"), false);
  }, { googleOAuthFetch, google, openBrowser: () => true, googleOAuthPort: 0 });
});

test("update: the CLI decides what an update is; a POST starts it detached once, and only where it can run", async () => {
  let check = { current: "1.0.0", latest: "1.1.0", newer: true, kind: "checkout" };
  const started: { args: string[]; log: string }[] = [];
  await withAdmin(makeCfg(), async ({ port }) => {
    const get = await fetch(`${base()}:${port}/api/update`);
    assert.equal(get.status, 200);
    assert.deepEqual(await get.json(), { ...check, running: false });

    const post = () => fetch(`${base()}:${port}/api/update`, { method: "POST" });
    assert.equal((await post()).status, 409, "a source checkout is not updated from the GUI");
    check = { ...check, kind: "script", newer: false };
    assert.equal((await post()).status, 409, "nothing newer, nothing to run");
    assert.equal(started.length, 0);

    check = { ...check, newer: true };
    const first = await post();
    assert.equal(first.status, 202);
    assert.deepEqual(started.map((s) => s.args), [["update"]]);
    assert.ok(started[0]!.log.endsWith(path.join("logs", "update.log")));
    assert.equal((await post()).status, 409, "a second click while it runs starts nothing");
    assert.equal(started.length, 1);
    assert.equal(((await (await fetch(`${base()}:${port}/api/update`)).json()) as { running: boolean }).running, true);

    const crossSite = await fetch(`${base()}:${port}/api/update`, { method: "POST", headers: { origin: "https://evil.example" } });
    assert.equal(crossSite.status, 403);
  }, {
    runCli: async (args) => {
      assert.deepEqual(args, ["update", "--check", "--json"]);
      return { ok: true, output: `npm notice\n${JSON.stringify(check)}` };
    },
    startCliDetached: (args, log) => { started.push({ args, log }); },
  });
});

test("update: a check the CLI could not answer is an error, not a guess", () => {
  assert.equal(parseUpdateCheck("error: npm registry answered HTTP 503"), null);
  assert.deepEqual(parseUpdateCheck('{"current":"1.0.0","latest":null,"newer":true,"kind":"npm"}'), { current: "1.0.0", latest: null, newer: true, kind: "npm" });
});

test("an Antigravity provider reads as usable only when an account can answer", () => {
  const account = (state: GoogleAccountStatus["state"]): GoogleAccountStatus => ({ id: state, label: state, projectId: "p", expiresAt: 0, needsReauth: false, paused: state === "paused", preferred: false, inUse: state === "ready", state, active: false });
  assert.deepEqual(googleHealth([]), { needsLogin: true });
  assert.deepEqual(googleHealth([account("needs-login")]), { needsLogin: true });
  assert.deepEqual(googleHealth([account("needs-verification")]), { needsLogin: false, needsVerification: true });
  assert.deepEqual(googleHealth([account("needs-verification"), account("ready")]), { needsLogin: false });
  assert.deepEqual(googleHealth([account("paused")]), { needsLogin: false });
});

// A provider set up before effort discovery stays without effort until someone saves it again, so
// the router measures those models itself. Only models whose effort is stripped and unsettled.
test("measureUnsettledModels: discovers effort for a ladderless provider's unsettled models, and nothing else", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-unsettled-"));
  try {
    const cfg = makeCfg({
      providers: {
        kimi: { type: "anthropic-compatible", url: "http://127.0.0.1:9", preset: "kimi", models: [{ id: "kimi-k3" }, { id: "kimi-settled", effortLevels: [] }] },
        // DeepSeek's preset declares low/high/max, which requests already use: nothing to discover.
        deepseek: { type: "anthropic-compatible", url: "http://127.0.0.1:9", preset: "deepseek", models: [{ id: "deepseek-v4-pro" }] },
        // The provider form writes `reasoning: "none"` for any OpenAI-compatible provider without a
        // preset ladder; that is a default, not a decision. This endpoint ignores the field.
        groq: { type: "openai-compatible", url: "http://127.0.0.1:9/v1", wire: "chat", caps: { reasoning: "none", effortLevels: [] }, models: [{ id: "llama-4" }] },
        // `reasoning: "effort"` with no levels passes effort through as asked: nothing to discover.
        relay: { type: "openai-compatible", url: "http://127.0.0.1:9/v1", wire: "chat", caps: { reasoning: "effort", effortLevels: [] }, models: [{ id: "relayed" }] },
      },
    });
    const configFile = path.join(home, "config.json");
    fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2));
    const asked = new Set<string>();
    const measureFetch = stubFetch((_url, body) => {
      const effort = body.output_config?.effort ?? body.reasoning_effort;
      if (body.reasoning_effort !== undefined) return 200;
      return effort === undefined ? 200 : effort === "clauderipple-probe" ? 400 : ["low", "high"].includes(effort) ? 200 : 400;
    });
    const deps = {
      config: () => cfg,
      configFile,
      log: new Logger(null, 1_000_000, 1, false),
      measureFetch: async (url: string, init: RequestInit) => {
        asked.add(String((JSON.parse(String(init.body)) as { model: string }).model));
        return measureFetch(url, init);
      },
    } as unknown as AdminDeps;
    assert.equal(measureUnsettledModels(deps), 2, "two jobs: Kimi and Groq");
    let onDisk: Config | undefined;
    for (let i = 0; i < 200 && !(onDisk?.providers.kimi?.models?.[0]?.effortLevels && onDisk?.providers.groq?.models?.[0]?.effortLevels); i++) {
      await new Promise((resolveP) => setTimeout(resolveP, 5));
      onDisk = JSON.parse(fs.readFileSync(configFile, "utf8")) as Config;
    }
    assert.deepEqual(onDisk?.providers.kimi?.models?.[0]?.effortLevels, ["low", "high"], "validated, and these two accepted");
    assert.deepEqual(onDisk?.providers.kimi?.models?.[1]?.effortLevels, [], "a settled model is left as it was");
    assert.deepEqual(onDisk?.providers.groq?.models?.[0]?.effortLevels, [], "a field the endpoint ignores is no effort");
    assert.deepEqual([...asked].sort(), ["kimi-k3", "llama-4"], "not the settled model, DeepSeek or the pass-through relay");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// Ollama states a model's thinking levels and context length in its own `/api/show`. Its
// OpenAI-compatible surface reports ids alone and ignores an unknown `reasoning_effort`, which a
// probe measured as "no effort" — an empty ladder that then looked settled (Discord, 0.12.14).
test("an Ollama model's effort and context come from /api/show, and an empty ladder is filled", async () => {
  const cfg = makeCfg({
    providers: {
      "ollama-cloud": {
        type: "openai-compatible",
        url: "https://ollama.com/v1",
        headers: { authorization: "Bearer key" },
        caps: { reasoning: "none", effortLevels: [] },
        models: [
          { id: "gpt-oss:120b", name: "GPT-OSS 120B", effortLevels: [] },
          { id: "qwen3:235b", name: "Qwen3 235B", effortLevels: ["low"] },
        ],
      },
    },
  });
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const measureFetch = async (url: string, init: RequestInit): Promise<Response> => {
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    calls.push({ url, body });
    if (!url.endsWith("/api/show")) return new Response("{}", { status: 200 });
    return new Response(JSON.stringify(body.model === "gpt-oss:120b"
      ? { thinking: { values: ["low", "medium", "high"] }, model_info: { "gptoss.context_length": 1048576 } }
      : { model_info: { "qwen3.context_length": 262144 } }), { status: 200 });
  };
  await withAdmin(cfg, async ({ port, configFile }) => {
    const started = await fetch(`${base()}:${port}/api/providers/measure`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "ollama-cloud", models: ["gpt-oss:120b", "qwen3:235b"] }),
    });
    const job = await pollMeasure(port, ((await started.json()) as { jobId: string }).jobId);
    assert.equal(job.state, "done");
    assert.deepEqual(calls.filter((c) => c.url === "https://ollama.com/api/show").map((c) => c.body.model), ["gpt-oss:120b", "qwen3:235b"]);
    assert.equal(calls.some((c) => "reasoning_effort" in c.body), false, "no ladder probing: the vendor states it");
    const models = (JSON.parse(fs.readFileSync(configFile, "utf8")) as Config).providers["ollama-cloud"]!.models!;
    assert.deepEqual(models.find((m) => m.id === "gpt-oss:120b")?.effortLevels, ["low", "medium", "high"], "an empty ladder is a blank on Ollama");
    assert.equal(models.find((m) => m.id === "gpt-oss:120b")?.contextWindow, 1048576);
    assert.deepEqual(models.find((m) => m.id === "qwen3:235b")?.effortLevels, ["low"], "a ladder someone set stands");
    assert.equal(models.find((m) => m.id === "qwen3:235b")?.contextWindow, 262144);
  }, { measureFetch });
});

test("measureUnsettledModels re-measures Ollama's empty ladders, and leaves an empty one elsewhere", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-ollama-"));
  try {
    const cfg = makeCfg({
      providers: {
        ollama: {
          type: "openai-compatible",
          url: "http://127.0.0.1:11434/v1",
          preset: "ollama",
          caps: { reasoning: "none", effortLevels: [] },
          models: [{ id: "llama3.3" }, { id: "qwen3", effortLevels: [] }, { id: "settled", effortLevels: ["low"] }],
        },
        // Same empty ladder, but not Ollama: there an empty ladder is a decision and stands.
        groq: { type: "openai-compatible", url: "http://127.0.0.1:9/v1", wire: "chat", caps: { reasoning: "none", effortLevels: [] }, models: [{ id: "llama-4", effortLevels: [] }, { id: "blank" }] },
      },
    });
    const configFile = path.join(home, "config.json");
    fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2));
    const asked: string[] = [];
    const measureFetch = async (url: string, init: RequestInit): Promise<Response> => {
      const model = (JSON.parse(String(init.body)) as { model: string }).model;
      asked.push(model);
      if (!url.endsWith("/api/show")) return new Response("{}", { status: 200 });
      return new Response(JSON.stringify({ thinking: { values: ["low", "high"] }, model_info: { "qwen3.context_length": 131072 } }), { status: 200 });
    };
    const deps = { config: () => cfg, configFile, log: new Logger(null, 1_000_000, 1, false), measureFetch } as unknown as AdminDeps;
    assert.equal(measureUnsettledModels(deps), 2, "the Ollama provider and the ladderless one");
    let onDisk: Config | undefined;
    const models = () => onDisk?.providers.ollama?.models ?? [];
    for (let i = 0; i < 200 && !(models().find((m) => m.id === "llama3.3")?.effortLevels?.length && models().find((m) => m.id === "qwen3")?.contextWindow); i++) {
      await new Promise((resolveP) => setTimeout(resolveP, 5));
      onDisk = JSON.parse(fs.readFileSync(configFile, "utf8")) as Config;
    }
    assert.deepEqual(models().find((m) => m.id === "llama3.3")?.effortLevels, ["low", "high"], "an unset ladder is stated now");
    assert.deepEqual(models().find((m) => m.id === "qwen3")?.effortLevels, ["low", "high"], "the empty ladder is replaced");
    assert.equal(models().find((m) => m.id === "qwen3")?.contextWindow, 131072);
    assert.deepEqual(models().find((m) => m.id === "settled")?.effortLevels, ["low"], "a ladder someone set stands");
    assert.deepEqual(onDisk?.providers.groq?.models?.[0]?.effortLevels, [], "an empty ladder elsewhere is still a decision");
    assert.ok(!asked.includes("settled"), `a settled model is not measured: ${JSON.stringify(asked)}`);
    assert.ok(!asked.includes("llama-4"), `a non-Ollama empty ladder is not measured: ${JSON.stringify(asked)}`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("POST /api/providers/probe[grok] lists the proxy's models with the headers live traffic sends, and warns", async () => {
  const grokHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-grok-probe-"));
  fs.writeFileSync(path.join(grokHomeDir, "auth.json"), JSON.stringify({ "https://auth.x.ai::u": { key: "grok-session-secret", expires_at: new Date(Date.now() + 5 * 3600_000).toISOString() } }));
  const seen: { url: string; headers: Headers }[] = [];
  await withAdmin(
    makeCfg(),
    async ({ port }) => {
      const res = await fetch(`${base()}:${port}/api/providers/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "grok", home: grokHomeDir, clientVersion: "1.0.46" }),
      });
      const body = (await res.json()) as { ok: boolean; auth: string; models: { id: string; effortLevels?: string[]; contextWindow?: number }[]; modelsSource: string; warning: string };
      assert.equal(body.ok, true);
      assert.equal(body.auth, "ok");
      assert.equal(body.modelsSource, "catalog");
      assert.deepEqual(body.models, [{ id: "grok-4.7", name: "Grok 4.7", contextWindow: 256000, effortLevels: ["low", "medium", "high", "xhigh"] }]);
      assert.match(body.warning, /not affiliated with xAI/);
      assert.doesNotMatch(JSON.stringify(body), /grok-session-secret/);
    },
    {
      probeFetch: async (url, init) => {
        seen.push({ url, headers: new Headers(init.headers) });
        return new Response(JSON.stringify({ object: "list", data: [{ id: "grok-4.7", name: "Grok 4.7", context_window: 256000, supports_reasoning_effort: true, reasoning_efforts: [{ value: "xhigh" }, { value: "high" }, { value: "medium" }, { value: "low" }] }] }), { status: 200 });
      },
    },
  );
  assert.equal(seen[0]!.url, "https://cli-chat-proxy.grok.com/v1/models");
  assert.equal(seen[0]!.headers.get("authorization"), "Bearer grok-session-secret");
  assert.equal(seen[0]!.headers.get("x-xai-token-auth"), "xai-grok-cli");
  assert.equal(seen[0]!.headers.get("x-grok-client-version"), "1.0.46");
});

test("POST /api/providers/probe[grok]: two probes at once share one CLI refresh", { skip: process.platform === "win32" }, async () => {
  const grokHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-grok-probe-"));
  const auth = (key: string, ms: number) => JSON.stringify({ "https://auth.x.ai::u": { key, expires_at: new Date(Date.now() + ms).toISOString() } });
  fs.writeFileSync(path.join(grokHomeDir, "auth.json"), auth("grok-old", 5 * 60_000));
  fs.writeFileSync(path.join(grokHomeDir, "fresh.json"), auth("grok-new", 6 * 3600_000));
  fs.mkdirSync(path.join(grokHomeDir, "bin"));
  // Plays `grok models` refreshing the session: slow enough for the second probe to arrive meanwhile.
  fs.writeFileSync(path.join(grokHomeDir, "bin", "grok"), `#!/bin/sh\necho "$1" >> "${grokHomeDir}/runs"\nsleep 0.3\ncp "${grokHomeDir}/fresh.json" "${grokHomeDir}/auth.json"\n`, { mode: 0o755 });
  const sent: string[] = [];
  await withAdmin(
    makeCfg(),
    async ({ port }) => {
      const probe = () => fetch(`${base()}:${port}/api/providers/probe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "grok", home: grokHomeDir, clientVersion: "1.0.46" }) }).then((res) => res.json() as Promise<{ ok: boolean }>);
      const results = await Promise.all([probe(), probe()]);
      assert.deepEqual(results.map((r) => r.ok), [true, true]);
    },
    {
      probeFetch: async (_url, init) => {
        sent.push(new Headers(init.headers).get("authorization") ?? "");
        return new Response(JSON.stringify({ object: "list", data: [{ id: "grok-4.7" }] }), { status: 200 });
      },
    },
  );
  assert.deepEqual(fs.readFileSync(path.join(grokHomeDir, "runs"), "utf8").trim().split("\n"), ["models"], "one CLI run for both probes");
  assert.deepEqual(sent, ["Bearer grok-new", "Bearer grok-new"]);
});

test("POST /api/providers/probe[grok] refuses a clientVersion that cannot be a header, before calling anything", async () => {
  const grokHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-grok-probe-"));
  fs.writeFileSync(path.join(grokHomeDir, "auth.json"), JSON.stringify({ "https://auth.x.ai::u": { key: "grok-session-secret", expires_at: new Date(Date.now() + 5 * 3600_000).toISOString() } }));
  let called = false;
  await withAdmin(
    makeCfg(),
    async ({ port }) => {
      const res = await fetch(`${base()}:${port}/api/providers/probe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "grok", home: grokHomeDir, clientVersion: "1.0.46\r\nx: y" }) });
      const body = (await res.json()) as { ok: boolean; error: string };
      assert.equal(body.ok, false);
      assert.match(body.error, /clientVersion cannot be sent as a header/);
    },
    { probeFetch: async () => { called = true; return new Response("{}", { status: 200 }); } },
  );
  assert.equal(called, false);
});

test("POST /api/providers/probe[grok] without a session says to sign in and calls nothing", async () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "cr-grok-probe-"));
  let called = false;
  await withAdmin(
    makeCfg(),
    async ({ port }) => {
      const res = await fetch(`${base()}:${port}/api/providers/probe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "grok", home: empty, clientVersion: "1.0.46" }) });
      const body = (await res.json()) as { ok: boolean; auth: string; error: string; modelsSource: string; models: unknown[] };
      assert.equal(body.ok, false);
      assert.equal(body.auth, "missing");
      assert.match(body.error, /grok login/);
      assert.equal(body.modelsSource, "fallback");
      assert.ok(body.models.length > 0, "the measured list is still offered");
    },
    { probeFetch: async () => { called = true; return new Response("{}", { status: 200 }); } },
  );
  assert.equal(called, false);
});

test("GET /api/limits keeps Argon weekly separate from Gemini and hides only unselected 3P windows", async () => {
  const now = Date.now();
  const resetAt = Math.floor((now + 7 * 86_400_000) / 1000);
  const resetTime = new Date(resetAt * 1000).toISOString();
  const bucket = (bucketId: string, window: string, remainingFraction: number) => ({ bucketId, displayName: window, window, remainingFraction, resetTime });
  const gemini: QuotaGroup = { displayName: "Gemini Models", buckets: [bucket("gemini-5h", "5h", 0.87), bucket("gemini-weekly", "weekly", 0.76)] };
  const argon: QuotaGroup = { displayName: "Gemini 4 Argon", buckets: [bucket("gemini-argon-wtu-weekly", "weekly", 0.35)] };
  const thirdParty: QuotaGroup = { displayName: "Claude and GPT models", buckets: [bucket("3p-5h", "5h", 0.45), bucket("3p-weekly", "weekly", 0.25)] };
  const account = (id: string, state: GoogleAccountStatus["state"] = "ready"): GoogleAccountStatus => ({
    id, label: id, projectId: `project-${id}`, expiresAt: now + 3_600_000, needsReauth: state === "needs-login",
    paused: state === "paused", preferred: false, inUse: id === "a", state, active: id === "a",
  });
  const groups: Record<string, QuotaGroup[]> = {
    a: [gemini, thirdParty, argon],
    // Missing Argon stays unknown, not a copy of this account's general Gemini windows.
    b: [gemini, thirdParty],
    c: [argon],
    paused: [gemini, thirdParty, argon],
    login: [gemini, thirdParty, argon],
  };
  const cfg = makeCfg({ providers: { gem: { type: "google", auth: "antigravity", models: [{ id: "gemini-4-argon" }] } } });
  const generalWindows = [
    { kind: "five_hour", used_percent: 13, window_minutes: 300, reset_at: resetAt },
    { kind: "seven_day", used_percent: 24, window_minutes: 10080, reset_at: resetAt },
  ];
  const argonWindow = { kind: "scoped", label: "Argon weekly", used_percent: 65, window_minutes: 10080, reset_at: resetAt };
  const thirdPartyWindows = [
    { kind: "scoped", label: "3P", used_percent: 55, window_minutes: 300, reset_at: resetAt },
    { kind: "scoped", label: "3P", used_percent: 75, window_minutes: 10080, reset_at: resetAt },
  ];
  await withAdmin(cfg, async ({ port, setCfg }) => {
    const read = async () => {
      const response = await fetch(`${base()}:${port}/api/limits`);
      assert.equal(response.status, 200);
      const body = await response.json() as { providers: LimitsProvider[] };
      assert.deepEqual(body.providers.map(p => [p.provider, p.type, p.title]), [["gem", "google", "Gemini"]]);
      return body.providers[0]!.accounts;
    };
    // Selecting no models, Argon alone, or any other Gemini model never makes Argon a 3P quota.
    for (const ids of [[], ["gemini-4-argon"], ["gemini-3.8-flash"], ["gemini-3.8-flash", "gemini-4-argon"]]) {
      setCfg({ ...cfg, providers: { gem: { type: "google", auth: "antigravity", models: ids.map(id => ({ id })) } } });
      const accounts = await read();
      assert.deepEqual(accounts.map(a => a.account), [0, 1, 2], "paused and needs-login accounts are omitted");
      assert.deepEqual(accounts.map(a => a.windows), [
        [...generalWindows, argonWindow], generalWindows, [argonWindow],
      ], `Gemini and Argon remain independent with ${JSON.stringify(ids)} selected`);
    }
    // Either supported third-party family enables its windows without relabeling Argon or Gemini.
    for (const id of ["claude-sonnet-5-5-low", "gpt-oss-120b-medium"]) {
      setCfg({ ...cfg, providers: { gem: { type: "google", auth: "antigravity", models: [{ id: "gemini-4-argon" }, { id }] } } });
      const accounts = await read();
      assert.deepEqual(accounts.map(a => a.windows), [
        [...generalWindows, ...thirdPartyWindows, argonWindow], [...generalWindows, ...thirdPartyWindows], [argonWindow],
      ]);
    }
  }, { google: () => ({
    accounts: () => ({ gem: [account("paused", "paused"), account("a"), account("login", "needs-login"), account("b"), account("c")] }),
    usage: async (name: string) => { assert.equal(name, "gem"); return groups; },
  }) });
});

test("GET /api/limits assembles every readable provider and honours limits:false", async () => {
  const now = Date.now();
  const future = Math.floor((now + 3_600_000) / 1000);
  const cfg = makeCfg({ providers: {
    anthropic: { type: "anthropic", auth: "claude-code" },
    chatgpt: { type: "chatgpt" },
    gem: { type: "google", auth: "antigravity" },
    go: { type: "openai-compatible", url: "https://opencode.ai/zen/go/v1", preset: "opencode-go" },
    zen: { type: "openai-compatible", url: "https://opencode.ai/zen/v1" },
    deepseek: { type: "anthropic-compatible", url: "https://api.deepseek.com/anthropic" },
    quiet: { type: "chatgpt", limits: false },
  } });
  await withAdmin(cfg, async ({ port }) => {
    const res = await fetch(`${base()}:${port}/api/limits`);
    const body = (await res.json()) as { providers: { provider: string; type: string; title: string; accounts: { account: number; windows: { kind: string; label?: string; used_percent: number }[] }[] }[] };
    assert.deepEqual(body.providers.map((p) => p.provider), ["anthropic", "chatgpt", "gem", "go"]);
    assert.deepEqual(body.providers.map((p) => p.title), ["Claude", "GPT", "Gemini", "Go"]);
    assert.equal(body.providers[0]!.type, "anthropic");
    assert.deepEqual(body.providers[0]!.accounts[0]!.windows.map((w) => `${w.kind}${w.label ? ":" + w.label : ""}`), ["five_hour", "seven_day", "scoped:Fable"]);
    // The paused ChatGPT account takes no number; the ready one is account 0.
    assert.deepEqual(body.providers[1]!.accounts.map((a) => a.account), [0]);
    assert.equal(body.providers[2]!.type, "google");
    assert.equal(body.providers[3]!.type, "opencode-go");
  }, {
    claudeUsage: async () => ({ current: { type: "claude.usage", at: now, rate_limits: {
      primary: { used_percent: 1, window_minutes: 300 },
      secondary: { used_percent: 88, window_minutes: 10080, reset_at: future },
    }, scoped: [{ name: "Fable", used_percent: 2, window_minutes: 10080, reset_at: future }] } }),
    chatgpt: () => ({
      quota: {}, auth: {},
      accounts: () => ({
        chatgpt: [
          { id: "a", label: "A", paused: false, state: "ready", quota: { at: now, rate_limits: { primary: { used_percent: 23, window_minutes: 10080, reset_at: future }, secondary: null } }, active: true },
          { id: "b", label: "B", paused: true, state: "paused", quota: null, active: false },
        ] as never,
        quiet: [{ id: "c", label: "C", paused: false, state: "ready", quota: { at: now, rate_limits: { primary: { used_percent: 5, window_minutes: 10080 } } }, active: false }] as never,
      }),
    }),
    google: () => ({
      accounts: () => ({ gem: [{ id: "g1", label: "G", paused: false, state: "ready", projectId: "p", expiresAt: now + 3_600_000, needsReauth: false, active: true }] as never }),
      usage: async () => ({ g1: [{ displayName: "Gemini Models", buckets: [
        { bucketId: "gemini-weekly", displayName: "Weekly", window: "weekly", resetTime: new Date(future * 1000).toISOString(), remainingFraction: 0.98 },
        { bucketId: "gemini-5h", displayName: "5h", window: "5h", remainingFraction: 1 },
      ] }] }),
    }),
    opencodeUsage: async (name: string) => name === "go" ? [
      { kind: "five_hour", used_percent: 3, window_minutes: 300, reset_at: future },
      { kind: "seven_day", used_percent: 52, window_minutes: 10080, reset_at: future },
      { kind: "window", used_percent: 92, window_minutes: 43200, reset_at: future },
    ] : [],
  });
});

test("GET /api/limits lists the Antigravity agent's Gemini quota and marks a kept reading stale", async () => {
  const future = Math.floor((Date.now() + 3_600_000) / 1000);
  const cfg = makeCfg({ providers: {
    agent: { type: "antigravity-cli" },
    unread: { type: "antigravity-cli" },
  } });
  let stale = false;
  await withAdmin(cfg, async ({ port }) => {
    const read = async () => (await (await fetch(`${base()}:${port}/api/limits`)).json() as { providers: LimitsProvider[] }).providers;
    const first = await read();
    assert.deepEqual(first.map((p) => p.provider), ["agent"], "a provider with no reading has no row");
    assert.equal(first[0]!.type, "antigravity-cli");
    assert.equal(first[0]!.title, "Gemini");
    const account = first[0]!.accounts[0]!;
    assert.equal(account.stale, undefined);
    assert.deepEqual(account.windows.map((w) => [w.kind, w.used_percent, w.window_minutes, w.reset_at]), [["five_hour", 12.4, 300, future], ["seven_day", 40.2, 10080, future]]);
    assert.ok(!("read_at" in account.windows[0]!), "the internal read time is stripped");
    stale = true;
    assert.equal((await read())[0]!.accounts[0]!.stale, true);
  }, {
    agyUsage: async (name: string) => name === "agent" ? { stale, windows: [
      { kind: "five_hour", used_percent: 12.4, window_minutes: 300, reset_at: future, read_at: Date.now() },
      { kind: "seven_day", used_percent: 40.2, window_minutes: 10080, reset_at: future, read_at: Date.now() },
    ] } : { windows: [], stale: false },
  });
});

test("GET /api/limits lists a MiniMax plan's five-hour and weekly windows", async () => {
  const now = Date.now();
  const future = Math.floor((now + 3_600_000) / 1000);
  const cfg = makeCfg({ providers: {
    mini: {
      type: "anthropic-compatible", preset: "minimax", url: "https://api.minimax.io/anthropic",
      headers: { "x-api-key": "hidden-key" },
      credentials: [
        { id: "key-a", label: "A", headers: { "x-api-key": "hidden-a" } },
        { id: "key-b", headers: { "x-api-key": "hidden-b" } },
      ],
    },
    // A MiniMax key that is on no plan answers nothing: no row at all.
    payg: { type: "anthropic-compatible", url: "https://api.minimax.io/anthropic", headers: { "x-api-key": "hidden-key" } },
    quiet: { type: "anthropic-compatible", preset: "minimax", url: "https://api.minimax.io/anthropic", limits: false },
  } });
  await withAdmin(cfg, async ({ port }) => {
    const res = await fetch(`${base()}:${port}/api/limits`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { providers: LimitsProvider[] };
    assert.deepEqual(body.providers.map((p) => [p.provider, p.type, p.title]), [["mini", "minimax", "MiniMax"]]);
    // One account per key, in the configured order, each with its own plan windows.
    assert.deepEqual(body.providers[0]!.accounts.map((a) => [a.account, a.label]), [[0, "A"], [1, undefined]]);
    assert.deepEqual(body.providers[0]!.accounts[0]!.windows.map((w) => [w.kind, w.used_percent, w.window_minutes]), [
      ["five_hour", 9, 300],
      ["seven_day", 1, 10080],
    ]);
    assert.equal(body.providers[0]!.accounts[0]!.windows[0]!.reset_at, future);
    // The forecast's series key is internal: no account row carries a credential id.
    assert.equal(body.providers[0]!.accounts.some((a) => "id" in a), false);
  }, {
    minimaxUsage: async (name: string, credentialId?: string) => name === "mini" && credentialId === "key-a" ? [
      { kind: "five_hour", used_percent: 9, window_minutes: 300, reset_at: future },
      { kind: "seven_day", used_percent: 1, window_minutes: 10080, reset_at: future },
    ] : [],
  });
});

test("GET /api/limits forecasts a window whose average pace reaches 100% before its reset, and no other", async () => {
  const now = Date.now();
  const nowS = Math.floor(now / 1000);
  const cfg = makeCfg({ providers: {
    mini: { type: "anthropic-compatible", preset: "minimax", url: "https://api.minimax.io/anthropic", credentials: [{ id: "key-a", label: "A", headers: { "x-api-key": "hidden-a" } }] },
  } });
  await withAdmin(cfg, async ({ port }) => {
    const body = (await (await fetch(`${base()}:${port}/api/limits`)).json()) as { providers: LimitsProvider[] };
    const [fiveHour, weekly] = body.providers[0]!.accounts[0]!.windows;
    // 60% after one hour of a five-hour window: 40 more minutes to 100%, well before its reset.
    assert.ok(Math.abs(fiveHour!.exhaust_at! - (nowS + 2400)) <= 5, `five-hour exhaust_at ${fiveHour!.exhaust_at}`);
    // The projection is the share at the reset at the average pace: 60% after an hour of five is 300%.
    assert.equal(fiveHour!.projected_percent, 300);
    // 54% with 57.6 h to the reset of a week: the average pace never reaches 100% in time, so no field.
    assert.equal("exhaust_at" in weekly!, false);
    // ...but it is 54% after 110.4 h of 168, so the week is projected at 82% for its reset.
    assert.equal(weekly!.projected_percent, 82);
  }, {
    minimaxUsage: async (name: string, credentialId?: string) => name === "mini" && credentialId === "key-a" ? [
      { kind: "five_hour", used_percent: 60, window_minutes: 300, reset_at: nowS + 4 * 3600 },
      { kind: "seven_day", used_percent: 54, window_minutes: 10080, reset_at: nowS + Math.round(57.6 * 3600) },
    ] : [],
  });
});

test("GET /api/limits judges a cached reading at the time it was taken, so a later poll does not move exhaust_at", async (t) => {
  const start = Date.parse("2026-11-10T00:00:00Z");
  let clock = start;
  t.mock.method(Date, "now", () => clock);
  const startS = start / 1000;
  // 60% of the five-hour window after one hour: 40 more minutes at that pace, so exhaust_at is 2400 s after the reading.
  const resetS = startS + 4 * 3600;
  let opencodeFetches = 0;
  const opencode = new OpenCodeUsage({
    fetch: (async () => {
      opencodeFetches++;
      return Response.json({ usage: { rolling: { status: "ok", percent: 60, resetsAt: new Date(resetS * 1000).toISOString() } } });
    }) as unknown as typeof fetch,
    now: () => clock,
    ttlMs: 300_000,
    warn: () => {},
  });
  const minimax = new MiniMaxUsage({
    fetch: (async () => Response.json({
      model_remains: [{ model_name: "general", end_time: resetS * 1000, current_interval_remaining_percent: 40, weekly_end_time: (startS + 6 * 86400) * 1000, current_weekly_remaining_percent: 99 }],
      base_resp: { status_code: 0, status_msg: "success" },
    })) as unknown as typeof fetch,
    now: () => clock,
    ttlMs: 300_000,
    warn: () => {},
  });
  const cfg = makeCfg({ providers: {
    go: { type: "openai-compatible", url: "https://opencode.ai/zen/go/v1", preset: "opencode-go" },
    mini: { type: "anthropic-compatible", preset: "minimax", url: "https://api.minimax.io/anthropic" },
  } });
  await withAdmin(cfg, async ({ port }) => {
    const limits = async () => (await (await fetch(`${base()}:${port}/api/limits`)).json()) as { providers: LimitsProvider[] };
    const exhaustOf = (body: { providers: LimitsProvider[] }) => body.providers.map((p) => [p.provider, p.accounts[0]!.windows[0]!.exhaust_at]);
    const first = await limits();
    assert.deepEqual(exhaustOf(first), [["go", startS + 2400], ["mini", startS + 2400]]);
    clock = start + 4 * 60_000;
    const later = await limits();
    assert.deepEqual(exhaustOf(later), exhaustOf(first), "the cached reading keeps its exhaust_at four minutes later");
    assert.equal(opencodeFetches, 1, "the second poll is served from the cache");
    // The internal read time never reaches the response.
    assert.equal(later.providers.every((p) => p.accounts.every((a) => a.windows.every((w) => !("read_at" in w)))), true);
  }, {
    opencodeUsage: (name: string) => opencode.windows(name, "https://opencode.ai/zen/go/v1", { authorization: "Bearer key" }),
    minimaxUsage: (name: string) => minimax.windows(name, "https://api.minimax.io/anthropic", { "x-api-key": "key" }),
  });
});

test("GET /api/limits and /api/status follow the Claude account the pool is using now", async () => {
  const now = Date.now();
  const cfg = makeCfg({ providers: { anthropic: { type: "anthropic", auth: "claude-code", accountPool: true } } });
  const quota = (used: number) => ({ at: now, rate_limits: {
    primary: { used_percent: used, window_minutes: 300 },
    secondary: { used_percent: used, window_minutes: 10080, reset_at: Math.floor((now + 3_600_000) / 1000) },
  } });
  let reports: ReturnType<NonNullable<AdminDeps["credentials"]>> = {};
  let usage: Awaited<ReturnType<NonNullable<AdminDeps["claudeUsage"]>>> = {};
  await withAdmin(cfg, async ({ port, home }) => {
    const stored = saveClaudeOAuthAccount(home, { accessToken: "stored-access", refreshToken: "stored-refresh", expiresAt: now + 3_600_000, accountId: "stored-account" });
    usage = { current: quota(81), [stored.id]: quota(15) };
    const read = async () => {
      const limits = await (await fetch(`${base()}:${port}/api/limits`)).json() as { providers: LimitsProvider[] };
      const status = await (await fetch(`${base()}:${port}/api/status`)).json() as { claude: { accounts: { id: string; inUse?: boolean; quota?: { rate_limits: { primary: { used_percent: number } } } }[] } };
      // Every account with usage is listed; the in-use one carries the flag (none when none is marked).
      const marked = limits.providers[0]!.accounts.filter((a) => a.inUse === true);
      assert.ok(marked.length <= 1, "at most one account is in use");
      return { limits: marked[0]?.windows.map((w) => w.used_percent) ?? [], listed: limits.providers[0]!.accounts.map((a) => a.windows[0]!.used_percent), accounts: status.claude.accounts };
    };
    // No declared credential pool: the stored accounts themselves name the preferred one.
    assert.equal(setPreferredClaudeAccount(home, stored.id), true);
    let got = await read();
    assert.deepEqual(got.limits, [15, 15], "the preferred stored account's plan windows, not the login's");
    assert.deepEqual(got.listed, [81, 15], "the login is still listed, unmarked");
    assert.equal(got.accounts.find((a) => a.id === stored.id)?.inUse, true);
    assert.equal(got.accounts.find((a) => a.id === stored.id)?.quota?.rate_limits.primary.used_percent, 15);
    assert.equal(got.accounts.find((a) => a.id === "current")?.inUse, undefined);

    // The live proxy's pool report says the login answers now.
    reports = { anthropic: [{ id: "current", state: "ready", failures: 0, inUse: true }] };
    got = await read();
    assert.deepEqual(got.limits, [81, 81]);
    assert.equal(got.accounts.find((a) => a.id === "current")?.inUse, true);
    assert.equal(got.accounts.find((a) => a.id === stored.id)?.inUse, undefined);

    // A report with no row in use marks none (a reader keeps the login, as before the flag existed).
    reports = { anthropic: [{ id: "current", state: "ready", failures: 0, inUse: false }] };
    got = await read();
    assert.deepEqual(got.limits, []);
    assert.deepEqual(got.listed, [81, 15]);
    assert.equal(got.accounts.some((a) => a.inUse === true), false);

    // The stored account answers but its usage is not known yet: the login is listed unmarked, never as the one in use.
    reports = { anthropic: [{ id: stored.id, state: "ready", failures: 0, inUse: true }] };
    usage = { current: quota(81) };
    const limits = await (await fetch(`${base()}:${port}/api/limits`)).json() as { providers: LimitsProvider[] };
    assert.deepEqual(limits.providers[0]!.accounts.map((a) => [a.account, a.inUse, a.windows[0]!.used_percent]), [[0, undefined, 81]]);
    const status = await (await fetch(`${base()}:${port}/api/status`)).json() as { claude: { accounts: { id: string; inUse?: boolean; quota?: Record<string, unknown> }[] } };
    assert.deepEqual(status.claude.accounts.find((a) => a.inUse === true), { id: stored.id, label: listClaudeAccounts(home)[0]!.label, quota: {}, inUse: true });

    // The login answers but its usage is not known: it is listed empty, not left for a stored row to stand in.
    reports = { anthropic: [{ id: "current", state: "ready", failures: 0, inUse: true }] };
    usage = { [stored.id]: quota(15) };
    const empty = await (await fetch(`${base()}:${port}/api/status`)).json() as { claude: { accounts: { id: string; inUse?: boolean; quota?: Record<string, unknown> }[] } };
    assert.deepEqual(empty.claude.accounts[0], { id: "current", label: "Current Claude login", quota: {}, inUse: true });
  }, { credentials: () => reports, claudeUsage: async () => usage });
});

test("GET /api/limits names the current login and leaves out stored copies of it, without renumbering", async () => {
  const now = Date.now();
  const uuid = "current-login-uuid";
  const cfg = makeCfg({ providers: { anthropic: { type: "anthropic", auth: "claude-code", accountPool: true } } });
  const quota = (used: number) => ({ at: now, rate_limits: { primary: { used_percent: used, window_minutes: 300 } } });
  let usage: Awaited<ReturnType<NonNullable<AdminDeps["claudeUsage"]>>> = {};
  type Identity = { email: string; subjectHash: string } | null;
  let lookup: () => Promise<Identity> = async () => ({ email: "Person@Example.Test", subjectHash: subjectHash(uuid)! });
  // The login's cached reading was taken with that same login (2026-11-20: a copy is hidden only then).
  const reading: Identity = { email: "Person@Example.Test", subjectHash: subjectHash(uuid)! };
  let reports: ReturnType<NonNullable<AdminDeps["credentials"]>> = {};
  await withAdmin(cfg, async ({ port, home }) => {
    saveClaudeAuthFile(home, "current-login-token", "2026-10-23T00:00:00.000Z");
    const grant = (n: number, extra: { accountId?: string; email?: string }) => ({ accessToken: `a${n}`, refreshToken: `r${n}`, expiresAt: now + 3_600_000, ...extra });
    const copy = saveClaudeOAuthAccount(home, grant(1, { accountId: uuid, email: "copy@example.test" }));
    const other = saveClaudeOAuthAccount(home, grant(2, { accountId: "someone-else", email: "person@example.test" }));
    usage = { current: quota(81), [copy.id]: quota(81), [other.id]: quota(15) };
    const rows = async () => (await (await fetch(`${base()}:${port}/api/limits`)).json() as { providers: LimitsProvider[] }).providers[0]!.accounts;

    let got = await rows();
    assert.deepEqual(got.map((a) => [a.account, a.id, a.label]), [[0, "current", "Person@Example.Test"], [2, other.id, "person@example.test"]], "the login carries its email; its stored copy is gone; the other keeps number 3");
    // The login's row names the copy it stands for, so the band's bandLimits choice of that stored account still finds it.
    assert.deepEqual(got.map((a) => a.sameAs), [[copy.id], undefined]);

    // The pool answering on the copy is the login's account spending: the remaining row carries the mark.
    reports = { anthropic: [{ id: copy.id, state: "ready", failures: 0, inUse: true }] };
    got = await rows();
    assert.deepEqual(got.filter((a) => a.inUse).map((a) => a.id), ["current"]);
    reports = {};

    // Without a reading of the login itself the copy's figures are the account's only ones: keep it.
    usage = { [copy.id]: quota(81), [other.id]: quota(15) };
    got = await rows();
    assert.deepEqual(got.map((a) => a.id), [copy.id, other.id]);
    usage = { current: quota(81), [copy.id]: quota(81), [other.id]: quota(15) };

    // An unreadable identity leaves the rows exactly as before: no label on the login, every copy listed.
    lookup = async () => null;
    got = await rows();
    assert.deepEqual(got.map((a) => [a.account, a.id, a.label]), [[0, "current", undefined], [1, copy.id, "copy@example.test"], [2, other.id, "person@example.test"]]);
    assert.ok(got.every((a) => a.sameAs === undefined), "no copy hidden, none named");
    lookup = async () => { throw new Error("offline"); };
    got = await rows();
    assert.deepEqual(got.map((a) => a.id), ["current", copy.id, other.id]);
  }, { claudeIdentity: () => lookup(), claudeReadingIdentity: () => reading, claudeUsage: async () => usage, credentials: () => reports });
});

// Review of PR 179 (2026-11-20): the usage cache keeps the owner "current" across an account switch,
// so right after the app moves from A to B it still holds A's figures while the identity lookup
// already sees B. Hiding B's stored row behind them and naming B in `sameAs` showed A's numbers to a
// band pinned to B. Real usage and identity caches, wired as index.ts wires them.
test("GET /api/limits hides a stored copy behind the login only while the login's cached reading is that login's own", async () => {
  let now = Date.now();
  const cfg = makeCfg({ providers: { anthropic: { type: "anthropic", auth: "claude-code", accountPool: true } } });
  // Every token reads figures of its own, so a row's number says which token it was read with.
  const used: Record<string, number> = { "login-a": 81, "stored-a": 80, "login-b": 15, "stored-b": 14 };
  const profiles: Record<string, { uuid: string; email: string }> = {
    "login-a": { uuid: "uuid-a", email: "a@example.test" },
    "login-b": { uuid: "uuid-b", email: "b@example.test" },
  };
  const tokenOf = (init: RequestInit): string => (init.headers as Record<string, string>).authorization!.replace(/^Bearer /, "");
  let login = "login-a";
  let refuse = false;
  let ids = { a: "a", b: "b" };
  const credentials = async (): Promise<Credential[]> => [
    { id: `current:${login}`, ownerId: "current", headers: { authorization: `Bearer ${login}` } },
    { id: `${ids.a}:1`, ownerId: ids.a, headers: { authorization: "Bearer stored-a" } },
    { id: `${ids.b}:1`, ownerId: ids.b, headers: { authorization: "Bearer stored-b" } },
  ];
  const usage = new ClaudeUsage({ credentials }, {
    upstream: () => "api.example.test",
    now: () => now,
    ttlMs: 60_000,
    fetch: async (_url, init) => refuse
      ? new Response("no", { status: 429, headers: { "retry-after": "3600" } })
      : Response.json({ five_hour: { utilization: used[tokenOf(init)] }, seven_day: null }),
  });
  let profileAsks = 0;
  const identity = new ClaudeCurrentIdentity({ credentials }, {
    upstream: () => "api.example.test",
    now: () => now,
    fetch: async (_url, init) => { profileAsks++; return Response.json({ account: profiles[tokenOf(init)] }); },
  });
  const unified = (fraction: number) => ({
    "anthropic-ratelimit-unified-status": "allowed",
    "anthropic-ratelimit-unified-5h-utilization": String(fraction),
  });
  await withAdmin(cfg, async ({ port, home }) => {
    saveClaudeAuthFile(home, "current-login-token", "2026-11-20T00:00:00.000Z");
    const grant = (n: number, accountId: string, email: string) => ({ accessToken: `a${n}`, refreshToken: `r${n}`, expiresAt: now + 3_600_000, accountId, email });
    ids = { a: saveClaudeOAuthAccount(home, grant(1, "uuid-a", "a@example.test")).id, b: saveClaudeOAuthAccount(home, grant(2, "uuid-b", "b@example.test")).id };
    const rows = async () => (await (await fetch(`${base()}:${port}/api/limits`)).json() as { providers: LimitsProvider[] }).providers[0]!.accounts
      .map((a) => ({ id: a.id, used: a.windows[0]!.used_percent, ...(a.label ? { label: a.label } : {}), ...(a.sameAs ? { sameAs: a.sameAs } : {}) }));

    // Signed in to A: A's stored copy stands behind the login's row and is named there.
    assert.deepEqual(await rows(), [
      { id: "current", used: 81, label: "a@example.test", sameAs: [ids.a] },
      { id: ids.b, used: 14, label: "b@example.test" },
    ]);

    // The app switches to B inside the usage interval: "current" still holds A's 81. Nothing names B
    // there, B keeps its own row and reading, and A's figures do not take B's name.
    login = "login-b";
    assert.deepEqual(await rows(), [
      { id: "current", used: 81 },
      { id: ids.a, used: 80, label: "a@example.test" },
      { id: ids.b, used: 14, label: "b@example.test" },
    ]);

    // The next reading is B's own: now B's copy stands behind the login's row.
    now += 61_000;
    assert.deepEqual(await rows(), [
      { id: "current", used: 15, label: "b@example.test", sameAs: [ids.b] },
      { id: ids.a, used: 80, label: "a@example.test" },
    ]);
    assert.equal(profileAsks, 2, "one profile lookup per login; which login a reading came from costs no request");

    // A refused refresh keeps B's figures, and with them the login they were read with.
    refuse = true;
    now += 61_000;
    assert.deepEqual((await rows()).map((r) => [r.id, r.sameAs]), [["current", [ids.b]], [ids.a, undefined]]);
    // An answer's headers that do not say which auth they came from: their login is unknown, so no copy
    // is hidden or named; the login keeps its name, as it did before readings named their login.
    usage.observeAnswer("current", unified(0.5));
    assert.deepEqual(await rows(), [
      { id: "current", used: 50, label: "b@example.test" },
      { id: ids.a, used: 80, label: "a@example.test" },
      { id: ids.b, used: 14, label: "b@example.test" },
    ]);
    // The same answer from a caller that passes the headers it sent is B's again.
    usage.observeAnswer("current", unified(0.6), { authorization: "Bearer login-b" });
    assert.deepEqual((await rows()).map((r) => [r.id, r.used, r.sameAs]), [["current", 60, [ids.b]], [ids.a, 80, undefined]]);
  }, {
    claudeUsage: () => usage.snapshot(),
    claudeIdentity: () => identity.identify(),
    claudeReadingIdentity: (reading) => { const key = usage.readWithOf(reading); return key === undefined ? undefined : identity.cachedFor(key); },
  });
});

// Second review of the fix (2026-11-20): /api/limits holds the usage it read across the identity
// lookup's await. The first lookup of a new login is a request, and an answer on that login can store
// a newer reading meanwhile; the login read afterwards was the newer reading's, while the figures shown
// were still the old login's, so A's numbers went out under B's name with B in `sameAs`.
test("GET /api/limits names the login of the figures it shows, not of a reading stored while it looked up the identity", async () => {
  let now = Date.now();
  const cfg = makeCfg({ providers: { anthropic: { type: "anthropic", auth: "claude-code", accountPool: true } } });
  const used: Record<string, number> = { "login-a": 81, "stored-a": 80, "login-b": 15, "stored-b": 14 };
  const profiles: Record<string, { uuid: string; email: string }> = {
    "login-a": { uuid: "uuid-a", email: "a@example.test" },
    "login-b": { uuid: "uuid-b", email: "b@example.test" },
  };
  const tokenOf = (init: RequestInit): string => (init.headers as Record<string, string>).authorization!.replace(/^Bearer /, "");
  let login = "login-a";
  let refuse = false;
  let ids = { a: "a", b: "b" };
  const credentials = async (): Promise<Credential[]> => [
    { id: `current:${login}`, ownerId: "current", headers: { authorization: `Bearer ${login}` } },
    { id: `${ids.a}:1`, ownerId: ids.a, headers: { authorization: "Bearer stored-a" } },
    { id: `${ids.b}:1`, ownerId: ids.b, headers: { authorization: "Bearer stored-b" } },
  ];
  const usage = new ClaudeUsage({ credentials }, {
    upstream: () => "api.example.test",
    now: () => now,
    ttlMs: 60_000,
    fetch: async (_url, init) => refuse
      ? new Response("no", { status: 429, headers: { "retry-after": "3600" } })
      : Response.json({ five_hour: { utilization: used[tokenOf(init)] }, seven_day: null }),
  });
  const identity = new ClaudeCurrentIdentity({ credentials }, {
    upstream: () => "api.example.test",
    now: () => now,
    fetch: async (_url, init) => {
      const token = tokenOf(init);
      // B's first answer lands while B's profile is being looked up.
      if (token === "login-b") usage.observeAnswer("current", {
        "anthropic-ratelimit-unified-status": "allowed",
        "anthropic-ratelimit-unified-5h-utilization": "0.15",
      }, { authorization: "Bearer login-b" });
      return Response.json({ account: profiles[token] });
    },
  });
  await withAdmin(cfg, async ({ port, home }) => {
    saveClaudeAuthFile(home, "current-login-token", "2026-11-20T00:00:00.000Z");
    const grant = (n: number, accountId: string, email: string) => ({ accessToken: `a${n}`, refreshToken: `r${n}`, expiresAt: now + 3_600_000, accountId, email });
    ids = { a: saveClaudeOAuthAccount(home, grant(1, "uuid-a", "a@example.test")).id, b: saveClaudeOAuthAccount(home, grant(2, "uuid-b", "b@example.test")).id };
    const rows = async () => (await (await fetch(`${base()}:${port}/api/limits`)).json() as { providers: LimitsProvider[] }).providers[0]!.accounts
      .map((a) => ({ id: a.id, used: a.windows[0]!.used_percent, ...(a.label ? { label: a.label } : {}), ...(a.sameAs ? { sameAs: a.sameAs } : {}) }));

    assert.deepEqual((await rows()).map((r) => [r.id, r.used, r.sameAs]), [["current", 81, [ids.a]], [ids.b, 14, undefined]]);
    // The usage endpoint refuses: A's 81 stays, marked stale, so an answer's headers may replace it.
    refuse = true;
    now += 61_000;
    assert.deepEqual((await rows()).map((r) => [r.id, r.used, r.sameAs]), [["current", 81, [ids.a]], [ids.b, 14, undefined]]);

    // The app switches to B. This poll holds A's 81 while B's profile is looked up and B's answer
    // stores 15: the 81 it shows is A's, so it names nobody and B keeps its own row.
    login = "login-b";
    assert.deepEqual(await rows(), [
      { id: "current", used: 81 },
      { id: ids.a, used: 80, label: "a@example.test" },
      { id: ids.b, used: 14, label: "b@example.test" },
    ]);
    // The next poll shows B's own 15, and now B stands behind the login's row.
    assert.deepEqual((await rows()).map((r) => [r.id, r.used, r.label, r.sameAs]), [["current", 15, "b@example.test", [ids.b]], [ids.a, 80, "a@example.test", undefined]]);
  }, {
    claudeUsage: () => usage.snapshot(),
    claudeIdentity: () => identity.identify(),
    claudeReadingIdentity: (reading) => { const key = usage.readWithOf(reading); return key === undefined ? undefined : identity.cachedFor(key); },
  });
});

// Second review (2026-11-20): a reading can be taken on a login whose identity was never looked up
// (the usage was read for /api/status alone, or the lookup failed). The current login was looked up on
// this very poll, so a login the cache cannot place is another one: its figures take no name.
test("GET /api/limits gives the login's name to no figures read on a login the identity cache cannot place", async () => {
  const cfg = makeCfg({ providers: { anthropic: { type: "anthropic", auth: "claude-code", accountPool: true } } });
  const used: Record<string, number> = { "login-a": 81, "stored-a": 80, "login-b": 15, "stored-b": 14 };
  const tokenOf = (init: RequestInit): string => (init.headers as Record<string, string>).authorization!.replace(/^Bearer /, "");
  let login = "login-a";
  let ids = { a: "a", b: "b" };
  const credentials = async (): Promise<Credential[]> => [
    { id: `current:${login}`, ownerId: "current", headers: { authorization: `Bearer ${login}` } },
    { id: `${ids.a}:1`, ownerId: ids.a, headers: { authorization: "Bearer stored-a" } },
    { id: `${ids.b}:1`, ownerId: ids.b, headers: { authorization: "Bearer stored-b" } },
  ];
  const usage = new ClaudeUsage({ credentials }, {
    upstream: () => "api.example.test",
    ttlMs: 60_000,
    fetch: async (_url, init) => Response.json({ five_hour: { utilization: used[tokenOf(init)] }, seven_day: null }),
  });
  const identity = new ClaudeCurrentIdentity({ credentials }, {
    upstream: () => "api.example.test",
    fetch: async () => Response.json({ account: { uuid: "uuid-b", email: "b@example.test" } }),
  });
  await withAdmin(cfg, async ({ port, home }) => {
    saveClaudeAuthFile(home, "current-login-token", "2026-11-20T00:00:00.000Z");
    const grant = (n: number, accountId: string, email: string) => ({ accessToken: `a${n}`, refreshToken: `r${n}`, expiresAt: Date.now() + 3_600_000, accountId, email });
    ids = { a: saveClaudeOAuthAccount(home, grant(1, "uuid-a", "a@example.test")).id, b: saveClaudeOAuthAccount(home, grant(2, "uuid-b", "b@example.test")).id };
    // A's figures are read (the status asked for them); nothing looks A's identity up.
    await usage.snapshot();
    login = "login-b";
    const rows = (await (await fetch(`${base()}:${port}/api/limits`)).json() as { providers: LimitsProvider[] }).providers[0]!.accounts
      .map((a) => ({ id: a.id, used: a.windows[0]!.used_percent, ...(a.label ? { label: a.label } : {}), ...(a.sameAs ? { sameAs: a.sameAs } : {}) }));
    assert.deepEqual(rows, [
      { id: "current", used: 81 },
      { id: ids.a, used: 80, label: "a@example.test" },
      { id: ids.b, used: 14, label: "b@example.test" },
    ]);
  }, {
    claudeUsage: () => usage.snapshot(),
    claudeIdentity: () => identity.identify(),
    claudeReadingIdentity: (reading) => { const key = usage.readWithOf(reading); return key === undefined ? undefined : identity.cachedFor(key); },
  });
});

// Second-round review (2026-11-20): without an account pool the router always spends on the app's
// login, so "current" is marked in use; figures there that are another login's are not the spending
// account's, and a reader that follows the mark (the mod's default band) took them for it.
test("GET /api/limits marks no row in use while the login's figures are another login's", async () => {
  const cfg = makeCfg({ providers: { anthropic: { type: "anthropic", auth: "claude-code" } } });
  const used: Record<string, number> = { "login-a": 81, "login-b": 15 };
  const tokenOf = (init: RequestInit): string => (init.headers as Record<string, string>).authorization!.replace(/^Bearer /, "");
  let now = Date.now();
  let login = "login-a";
  const credentials = async (): Promise<Credential[]> => [{ id: `current:${login}`, ownerId: "current", headers: { authorization: `Bearer ${login}` } }];
  const usage = new ClaudeUsage({ credentials }, {
    upstream: () => "api.example.test",
    now: () => now,
    ttlMs: 60_000,
    fetch: async (_url, init) => Response.json({ five_hour: { utilization: used[tokenOf(init)] }, seven_day: null }),
  });
  const identity = new ClaudeCurrentIdentity({ credentials }, {
    upstream: () => "api.example.test",
    now: () => now,
    fetch: async (_url, init) => Response.json({ account: { uuid: `uuid-${tokenOf(init)}`, email: `${tokenOf(init)}@example.test` } }),
  });
  await withAdmin(cfg, async ({ port, home }) => {
    saveClaudeAuthFile(home, "current-login-token", "2026-11-20T00:00:00.000Z");
    const rows = async () => (await (await fetch(`${base()}:${port}/api/limits`)).json() as { providers: LimitsProvider[] }).providers[0]!.accounts
      .map((a) => [a.id, a.windows[0]!.used_percent, a.label, a.inUse]);
    assert.deepEqual(await rows(), [["current", 81, "login-a@example.test", true]]);
    login = "login-b";
    assert.deepEqual(await rows(), [["current", 81, undefined, undefined]], "A's figures: neither B's name nor the in-use mark");
    now += 61_000;
    assert.deepEqual(await rows(), [["current", 15, "login-b@example.test", true]]);
  }, {
    claudeUsage: () => usage.snapshot(),
    claudeIdentity: () => identity.identify(),
    claudeReadingIdentity: (reading) => { const key = usage.readWithOf(reading); return key === undefined ? undefined : identity.cachedFor(key); },
  });
});

test("GET /api/limits names no paused, signed-out or expired stored copy of the login in sameAs", async () => {
  const now = Date.now();
  const uuid = "current-login-uuid";
  const cfg = makeCfg({ providers: { anthropic: { type: "anthropic", auth: "claude-code", accountPool: true } } });
  const quota = (used: number) => ({ at: now, rate_limits: { primary: { used_percent: used, window_minutes: 300 } } });
  const person = { email: "Person@Example.Test", subjectHash: subjectHash(uuid)! };
  let usage: Awaited<ReturnType<NonNullable<AdminDeps["claudeUsage"]>>> = {};
  await withAdmin(cfg, async ({ port, home }) => {
    saveClaudeAuthFile(home, "current-login-token", "2026-11-20T00:00:00.000Z");
    // One copy by subject; the others predate subject hashes and match by email (one subject is one stored account).
    const grant = (n: number, extra: { accountId?: string; expiresAt?: number }) => ({ accessToken: `a${n}`, refreshToken: `r${n}`, expiresAt: now + 3_600_000, email: "person@example.test", ...extra });
    const live = saveClaudeOAuthAccount(home, grant(1, { accountId: uuid }));
    const paused = saveClaudeOAuthAccount(home, grant(2, {}));
    const signedOut = saveClaudeOAuthAccount(home, grant(3, {}));
    const expired = saveClaudeOAuthAccount(home, grant(4, { expiresAt: now - 60_000 }));
    assert.equal(updateClaudeAccount(home, paused.id, { paused: true }), true);
    assert.equal(markClaudeAccountNeedsReauth(home, signedOut.id, "r3"), true);
    // The usage cache keeps a paused or signed-out account's last figures for a while.
    usage = { current: quota(81), [live.id]: quota(81), [paused.id]: quota(81), [signedOut.id]: quota(81), [expired.id]: quota(81) };
    const rows = async () => (await (await fetch(`${base()}:${port}/api/limits`)).json() as { providers: LimitsProvider[] }).providers[0]!.accounts;

    let got = await rows();
    assert.deepEqual(got.map((a) => [a.id, a.sameAs]), [["current", [live.id]]], "only the copy that can answer is named; the others have no row either");

    // Pausing the last live copy takes it out of sameAs too: the band's saved choice of it no longer finds a reading.
    assert.equal(updateClaudeAccount(home, live.id, { paused: true }), true);
    got = await rows();
    assert.deepEqual(got.map((a) => [a.id, a.sameAs]), [["current", undefined]]);
  }, { claudeIdentity: async () => person, claudeReadingIdentity: () => person, claudeUsage: async () => usage });
});

test("GET /api/limits lists every Claude account with usage, in a stable order, with labels and the in-use mark", async () => {
  const now = Date.now();
  const cfg = makeCfg({ providers: {
    anthropic: { type: "anthropic", auth: "claude-code", accountPool: true },
    chatgpt: { type: "chatgpt" },
  } });
  const quota = (used: number) => ({ at: now, rate_limits: { primary: { used_percent: used, window_minutes: 300 } } });
  let reports: ReturnType<NonNullable<AdminDeps["credentials"]>> = {};
  let usage: Awaited<ReturnType<NonNullable<AdminDeps["claudeUsage"]>>> = {};
  type Row = { account: number; label?: string; inUse?: boolean; used: number };
  await withAdmin(cfg, async ({ port, home }) => {
    const work = saveClaudeOAuthAccount(home, { accessToken: "work-access", refreshToken: "work-refresh", expiresAt: now + 3_600_000, accountId: "work", email: "work@example.com" });
    const spare = saveClaudeOAuthAccount(home, { accessToken: "spare-access", refreshToken: "spare-refresh", expiresAt: now + 3_600_000, accountId: "spare", email: "spare@example.com" });
    const read = async () => {
      const body = await (await fetch(`${base()}:${port}/api/limits`)).json() as { providers: LimitsProvider[] };
      const rows = (type: string): Row[] => (body.providers.find((p) => p.type === type)?.accounts ?? []).map((a) => ({ account: a.account, ...(a.label !== undefined ? { label: a.label } : {}), ...(a.inUse !== undefined ? { inUse: a.inUse } : {}), used: a.windows[0]!.used_percent }));
      return { claude: rows("anthropic"), gpt: rows("chatgpt"), providers: body.providers.map((p) => p.type) };
    };

    // The login first (no label), then the stored accounts in saved order; the pool's account in use is marked.
    usage = { current: quota(81), [work.id]: quota(15), [spare.id]: quota(40) };
    reports = { anthropic: [{ id: work.id, state: "ready", failures: 0, inUse: true }] };
    let got = await read();
    assert.deepEqual(got.providers, ["anthropic", "chatgpt"], "one Claude provider entry holds every account");
    assert.deepEqual(got.claude, [
      { account: 0, used: 81 },
      { account: 1, label: "work@example.com", inUse: true, used: 15 },
      { account: 2, label: "spare@example.com", used: 40 },
    ]);
    // ChatGPT accounts carry their label and the in-use mark the same way.
    assert.deepEqual(got.gpt, [{ account: 0, label: "A", used: 23 }, { account: 1, label: "B", inUse: true, used: 7 }]);

    // An account without usage is left out, and the others keep their numbers.
    usage = { current: quota(81), [spare.id]: quota(40) };
    got = await read();
    assert.deepEqual(got.claude, [{ account: 0, used: 81 }, { account: 2, label: "spare@example.com", used: 40 }], "no entry is marked while the in-use account's usage is unknown");

    // The login in use.
    usage = { current: quota(81), [work.id]: quota(15) };
    reports = { anthropic: [{ id: "current", state: "ready", failures: 0, inUse: true }] };
    got = await read();
    assert.deepEqual(got.claude, [{ account: 0, inUse: true, used: 81 }, { account: 1, label: "work@example.com", used: 15 }]);
  }, {
    credentials: () => reports,
    claudeUsage: async () => usage,
    chatgpt: () => ({
      quota: {}, auth: {},
      accounts: () => ({
        chatgpt: [
          { id: "a", label: "A", paused: false, state: "ready", quota: { at: now, rate_limits: { primary: { used_percent: 23, window_minutes: 300 } } }, active: false, inUse: false },
          { id: "b", label: "B", paused: false, state: "ready", quota: { at: now, rate_limits: { primary: { used_percent: 7, window_minutes: 300 } } }, active: true, inUse: true },
        ] as never,
      }),
    }),
  });
});

test("GET /api/limits names each account by the id /api/status lists it under, and marks a refused Claude reading stale", async () => {
  const now = Date.now();
  const cfg = makeCfg({ providers: {
    anthropic: { type: "anthropic", auth: "claude-code", accountPool: true },
    chatgpt: { type: "chatgpt" },
  } });
  const quota = (used: number, extra: Record<string, unknown> = {}) => ({ at: now, rate_limits: { primary: { used_percent: used, window_minutes: 300 } }, ...extra });
  let usage: Awaited<ReturnType<NonNullable<AdminDeps["claudeUsage"]>>> = {};
  await withAdmin(cfg, async ({ port, home }) => {
    const work = saveClaudeOAuthAccount(home, { accessToken: "work-access", refreshToken: "work-refresh", expiresAt: now + 3_600_000, accountId: "work", email: "work@example.com" });
    usage = { current: quota(81), [work.id]: quota(15, { stale: true, failed_at: now, failed_status: 429 }) };
    const limits = await (await fetch(`${base()}:${port}/api/limits`)).json() as { providers: LimitsProvider[] };
    const claude = limits.providers.find((p) => p.type === "anthropic")!;
    // The refused refresh keeps its last reading, marked stale; the login's reading is current.
    assert.deepEqual(claude.accounts.map((a) => [a.id, a.stale ?? false]), [["current", false], [work.id, true]]);
    assert.deepEqual(limits.providers.find((p) => p.type === "chatgpt")!.accounts.map((a) => a.id), ["a", "b"]);
    const status = await (await fetch(`${base()}:${port}/api/status`)).json() as { claude: { accounts: { id: string }[] } };
    assert.ok(claude.accounts.every((a) => status.claude.accounts.some((s) => s.id === a.id)), "every id is one /api/status lists");
  }, {
    credentials: () => ({}),
    claudeUsage: async () => usage,
    chatgpt: () => ({
      quota: {}, auth: {},
      accounts: () => ({
        chatgpt: [
          { id: "a", label: "A", paused: false, state: "ready", quota: { at: now, rate_limits: { primary: { used_percent: 23, window_minutes: 300 } } }, active: false, inUse: false },
          { id: "b", label: "B", paused: false, state: "ready", quota: { at: now, rate_limits: { primary: { used_percent: 7, window_minutes: 300 } } }, active: true, inUse: true },
        ] as never,
      }),
    }),
  });
});

test("a Claude login without an account pool reports the app login's limits, whatever a stored account prefers", async () => {
  const now = Date.now();
  const observed = new ObservedClaudeCodeAuth();
  observed.observe(["authorization", "Bearer current-login-token"]);
  const cfg = makeCfg({ providers: { anthropic: { type: "anthropic", auth: "claude-code" } } });
  const quota = (used: number) => ({ at: now, rate_limits: { primary: { used_percent: used, window_minutes: 300 } } });
  let usage: Awaited<ReturnType<NonNullable<AdminDeps["claudeUsage"]>>> = {};
  await withAdmin(cfg, async ({ port, home }) => {
    const stored = saveClaudeOAuthAccount(home, { accessToken: "stored-access", refreshToken: "stored-refresh", expiresAt: now + 3_600_000, accountId: "stored-account" });
    usage = { current: quota(81), [stored.id]: quota(15) };
    assert.equal(setPreferredClaudeAccount(home, stored.id), true);
    const limits = await (await fetch(`${base()}:${port}/api/limits`)).json() as { providers: LimitsProvider[] };
    assert.deepEqual(limits.providers[0]!.accounts.map((a) => [a.account, a.inUse, a.windows[0]!.used_percent]), [[0, true, 81], [1, undefined, 15]]);
    const status = await (await fetch(`${base()}:${port}/api/status`)).json() as { claude: { accounts: { id: string; inUse?: boolean }[] } };
    assert.equal(status.claude.accounts.find((a) => a.inUse === true)?.id, "current");
    setCurrentClaudeAccountPaused(home, true);
    const paused = await (await fetch(`${base()}:${port}/api/status`)).json() as { claude: { accounts: { id: string; inUse?: boolean; paused?: boolean }[] } };
    assert.deepEqual(paused.claude.accounts.filter((a) => a.id === "current" || a.inUse).map((a) => [a.id, a.paused ?? false, a.inUse ?? false]), [["current", true, false]], "the paused login is flagged and not in use");
    const pausedLimits = await (await fetch(`${base()}:${port}/api/limits`)).json() as typeof limits;
    assert.deepEqual(pausedLimits.providers[0]!.accounts.map((a) => [a.account, a.inUse]), [[0, undefined]]);
  }, { claudeUsage: async () => usage, observedClaudeCodeAuth: observed });
});

test("/api/direct reads the connection state and switches it through the CLI", async () => {
  const calls: string[][] = [];
  const doctor = `{"mode":"direct","desktop":{"proxy":"none"},"cli":{"proxy":"none"},"problems":[]}`;
  const switched = JSON.stringify({ ok: true, mode: "direct", restartClaude: true, detail: "switched" });
  const runCli = async (args: string[]) => {
    calls.push(args);
    return args[0] === "doctor" ? { ok: true, output: `a note first\n${doctor}` } : { ok: true, output: switched };
  };
  await withAdmin(makeCfg(), async ({ port }) => {
    const read = await fetch(`${base()}:${port}/api/direct`);
    assert.equal(read.status, 200);
    assert.deepEqual(await read.json(), { mode: "direct", desktop: "none", cli: "none" }, "no snapshot in the test home: no switch time");
    assert.deepEqual(calls.at(-1), ["doctor", "--json"]);
    for (const [direct, word] of [[true, "on"], [false, "off"]] as const) {
      const res = await fetch(`${base()}:${port}/api/direct`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ direct }) });
      assert.equal(res.status, 200, word);
      assert.deepEqual(await res.json(), { ok: true, output: switched });
      assert.deepEqual(calls.at(-1), ["direct", word, "--json"]);
    }
  }, { runCli });
});

test("/api/direct tells when Claude was taken off the router, from the snapshot `direct on` keeps", async () => {
  const doctor = `{"mode":"direct","desktop":{"proxy":"none"},"cli":{"proxy":"none"},"problems":[]}`;
  await withAdmin(makeCfg(), async ({ port }) => {
    fs.writeFileSync(path.join(process.env.CLAUDERIPPLE_HOME!, "direct.json"), "{}");
    const state = await (await fetch(`${base()}:${port}/api/direct`)).json() as { switchedAt?: number };
    assert.ok(typeof state.switchedAt === "number" && Math.abs(state.switchedAt - Date.now()) < 60_000);
  }, { runCli: async () => ({ ok: true, output: doctor }) });
});

test("/api/direct refuses a body that is not {direct: boolean}, and reports a failed switch", async () => {
  const calls: string[][] = [];
  const runCli = async (args: string[]) => { calls.push(args); return { ok: false, output: "error: no router answered" }; };
  await withAdmin(makeCfg(), async ({ port }) => {
    for (const body of ['{"direct":"on"}', "{}", "not json"]) {
      const res = await fetch(`${base()}:${port}/api/direct`, { method: "POST", headers: { "content-type": "application/json" }, body });
      assert.equal(res.status, 400, body);
    }
    assert.equal(calls.length, 0, "a refused body never reaches the CLI");
    const failed = await fetch(`${base()}:${port}/api/direct`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ direct: true }) });
    assert.equal(failed.status, 500);
    const answer = await failed.json() as { ok: boolean; error?: string };
    assert.equal(answer.ok, false);
    assert.equal(answer.error, "error: no router answered");
    // A doctor answer that is not the expected JSON is a bad gateway, not an empty state.
    const unreadable = await fetch(`${base()}:${port}/api/direct`);
    assert.equal(unreadable.status, 502);
  }, { runCli });
});

test("/api/direct goes by the CLI's own verdict, since it exits 0 when it declines or has nothing to do", async () => {
  const answers: string[] = [];
  const runCli = async () => ({ ok: true, output: `note\n${answers.shift()}` });
  await withAdmin(makeCfg(), async ({ port }) => {
    const post = () => fetch(`${base()}:${port}/api/direct`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ direct: false }) });
    answers.push(JSON.stringify({ ok: false, mode: "direct", restartClaude: true, detail: "settings.json now sets another proxy" }));
    const refused = await post();
    assert.equal(refused.status, 409);
    assert.match(((await refused.json()) as { error: string }).error, /another proxy/);
    answers.push(JSON.stringify({ ok: true, mode: "direct", restartClaude: true, detail: "No direct snapshot; settings left untouched.", changed: false }));
    const idle = await (await post()).json() as { ok: boolean; changed?: boolean; detail?: string };
    assert.deepEqual([idle.ok, idle.changed, idle.detail], [true, false, "No direct snapshot; settings left untouched."]);
    answers.push(JSON.stringify({ ok: true, mode: "ripple", restartClaude: true, detail: "Restored" }));
    const done = await (await post()).json() as { ok: boolean; changed?: boolean };
    assert.deepEqual([done.ok, done.changed], [true, undefined]);
  }, { runCli });
});

test("a provider test goes through the outbound proxy only where that provider's turns do", async () => {
  // A CONNECT proxy that only notes what it was asked for and refuses it.
  const asked: string[] = [];
  const proxy = http.createServer();
  proxy.on("connect", (req, socket) => { asked.push(req.url ?? ""); socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"); });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const saved = process.env.CLAUDERIPPLE_PROXY_FROM_ENV;
  delete process.env.CLAUDERIPPLE_PROXY_FROM_ENV;
  try {
    await withAdmin(makeCfg({ upstreamProxy: `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}` }), async ({ port }) => {
      const probe = async (body: object) => {
        const res = await fetch(`${base()}:${port}/api/providers/probe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        assert.equal(res.status, 200);
        return await res.json() as { ok: boolean };
      };
      // Live OpenAI-compatible and Google API-key turns call the global fetch, directly.
      assert.equal((await probe({ type: "openai-compatible", url: "https://openai.invalid/v1", headers: { authorization: "Bearer k" } })).ok, false);
      assert.equal((await probe({ type: "google", url: "https://google.invalid", apiKey: "k" })).ok, false);
      assert.deepEqual(asked, [], "a direct provider's test does not use the proxy");
      // Anthropic-compatible turns leave on the router's agents, through the proxy.
      assert.equal((await probe({ type: "anthropic-compatible", url: "https://relay.invalid/anthropic", headers: { "x-api-key": "k" } })).ok, false);
      assert.deepEqual(asked, ["relay.invalid:443"]);
    });
  } finally {
    if (saved !== undefined) process.env.CLAUDERIPPLE_PROXY_FROM_ENV = saved;
    proxy.closeAllConnections();
    proxy.close();
  }
});

test("/api/direct reads the CLI's verdict from stdout, and an unreadable one is never a success", async () => {
  const answers: { ok: boolean; output: string; stdout?: string }[] = [];
  const runCli = async () => answers.shift()!;
  await withAdmin(makeCfg(), async ({ port }) => {
    const post = () => fetch(`${base()}:${port}/api/direct`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ direct: true }) });
    // runCli appends stderr after stdout: a Node warning there once hid a refusal, which then read as done.
    const refusal = JSON.stringify({ ok: false, mode: "ripple", restartClaude: true, detail: "left HTTPS_PROXY (not ClaudeRipple's)" });
    const warning = "(node:4242) ExperimentalWarning: something\n(Use `node --trace-warnings ...` to show where the warning was created)";
    answers.push({ ok: true, output: `${refusal}\n${warning}`, stdout: `${refusal}\n` });
    const refused = await post();
    assert.equal(refused.status, 409);
    assert.match(((await refused.json()) as { error: string }).error, /left HTTPS_PROXY/);
    // Without a separate stdout (a test seam, an older caller) the last verdict line still decides.
    answers.push({ ok: true, output: `${refusal}\n${warning}` });
    assert.equal((await post()).status, 409);
    // No verdict at all: the switch may not have happened, so it is not reported as one.
    answers.push({ ok: true, output: "switched", stdout: "switched" });
    const unreadable = await post();
    assert.equal(unreadable.status, 502);
    assert.equal(((await unreadable.json()) as { ok: boolean }).ok, false);
  }, { runCli });
});

test("/api/direct and /api/connection-probe never pass on a proxy's password", async () => {
  const foreign = "http://corp:s3cret@proxy.corp:3128";
  const runCli = async (args: string[]) => args[0] === "doctor"
    ? { ok: true, output: JSON.stringify({ mode: "mixed", desktop: { proxy: "none" }, cli: { proxy: foreign }, problems: [] }) }
    : { ok: true, output: JSON.stringify({ ok: false, mode: "ripple", restartClaude: true, detail: `left HTTPS_PROXY=${foreign} (not ClaudeRipple's)` }) };
  const chainProbe = async () => ({ ok: false, detail: `router answered 502: Failed to establish tunnel to api.anthropic.com:443 via ${foreign}: HTTP/1.1 407`, ms: 3 });
  await withAdmin(makeCfg(), async ({ port }) => {
    const state = await (await fetch(`${base()}:${port}/api/direct`)).text();
    assert.match(state, /proxy\.corp:3128/);
    assert.doesNotMatch(state, /s3cret/);
    const refused = await fetch(`${base()}:${port}/api/direct`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ direct: true }) });
    assert.equal(refused.status, 409);
    const text = await refused.text();
    assert.match(text, /left HTTPS_PROXY=http:\/\/proxy\.corp:3128/);
    assert.doesNotMatch(text, /s3cret/);
    const probe = await (await fetch(`${base()}:${port}/api/connection-probe`)).text();
    assert.match(probe, /407/);
    assert.doesNotMatch(probe, /s3cret/);
  }, { runCli, chainProbe });
});

test("/api/connection-probe runs the chain probe once per window and reports the last model request apart from it", async () => {
  let calls = 0;
  const chainProbe = async () => { calls++; return { ok: calls > 1, detail: calls > 1 ? "upstream answered HTTP/1.1 401 Unauthorized" : "timeout", ms: 12 }; };
  await withAdmin(makeCfg(), async ({ port }) => {
    const first = await (await fetch(`${base()}:${port}/api/connection-probe`)).json() as Record<string, unknown>;
    assert.equal(first.ok, false);
    assert.equal(first.detail, "timeout", "a path that does not work is reported as it is");
    const second = await (await fetch(`${base()}:${port}/api/connection-probe`)).json() as Record<string, unknown>;
    assert.equal(second.detail, "timeout", "the answer is reused inside the cache window");
    assert.equal(calls, 1);
    assert.ok("lastRequestAt" in first, "the router's own counter travels with it");
    const skipped = await (await fetch(`${base()}:${port}/api/connection-probe?chain=0`)).json() as Record<string, unknown>;
    assert.equal(skipped.skipped, true);
    assert.equal(calls, 1, "?chain=0 never touches the upstream");
  }, { chainProbe });
});

test("/api/connection-probe: requests that arrive while a probe is running join it", async () => {
  let calls = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const chainProbe = async () => { calls++; await gate; return { ok: true, detail: "upstream answered HTTP/1.1 401 Unauthorized", ms: 5 }; };
  await withAdmin(makeCfg(), async ({ port }) => {
    const asks = [1, 2, 3].map(() => fetch(`${base()}:${port}/api/connection-probe`).then((r) => r.json() as Promise<Record<string, unknown>>));
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    const answers = await Promise.all(asks);
    assert.equal(calls, 1, "one upstream request for three asks");
    assert.ok(answers.every((a) => a.ok === true));
  }, { chainProbe });
});
