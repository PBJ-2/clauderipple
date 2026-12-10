import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-settings-"));
process.env.CLAUDE_SETTINGS_PATH = path.join(dir, "settings.json");
const { applyProxyEnv, checkProxyEnv, removeProxyEnv, currentProxyEnv, syncModelSlots } = await import("../src/settings.ts");
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

test("uninstall removes only model values recorded as ours, preserving user changes", () => {
  const file = process.env.CLAUDE_SETTINGS_PATH!;
  fs.writeFileSync(file, JSON.stringify({ env: { ANTHROPIC_MODEL: "user-main" } }));
  applyProxyEnv({ proxyUrl: "http://127.0.0.1:8791", caPath: path.join(dir, "ca.pem"), force: false, models: { main: "user-main", smallFast: "ours", subagent: "ours-worker" } });
  const settings = JSON.parse(fs.readFileSync(file, "utf8"));
  settings.env.CLAUDE_CODE_SUBAGENT_MODEL = "user-worker";
  fs.writeFileSync(file, JSON.stringify(settings));
  removeProxyEnv({ proxyUrl: "http://127.0.0.1:8791", caPath: path.join(dir, "ca.pem") });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).env, { ANTHROPIC_MODEL: "user-main", CLAUDE_CODE_SUBAGENT_MODEL: "user-worker" });
});

test("install/update preserves direct.json and does not rewrite settings", () => {
  const file = process.env.CLAUDE_SETTINGS_PATH!;
  const original = JSON.stringify({ env: { KEEP: "1" } });
  fs.writeFileSync(file, original);
  const saved = path.join(dir, "direct.json");
  fs.writeFileSync(saved, JSON.stringify({ at: "now", cli: {}, desktop: null }));
  try {
    const edit = applyProxyEnv({ proxyUrl: "http://127.0.0.1:8791", caPath: path.join(dir, "ca.pem"), force: false, models: { main: "routed" }, respectDirect: true });
    assert.equal(edit.changed, false);
    assert.equal(fs.readFileSync(file, "utf8"), original);
    assert.ok(fs.existsSync(saved));
  } finally {
    fs.rmSync(saved);
  }
});

test("applyProxyEnv adds keys, backs up, preserves other settings; remove restores", () => {
  const file = process.env.CLAUDE_SETTINGS_PATH!;
  fs.writeFileSync(file, JSON.stringify({ model: "opus", env: { FOO: "1" }, permissions: { allow: ["Bash"] } }));
  const e1 = applyProxyEnv({ proxyUrl: "http://127.0.0.1:8790", caPath: "/x/ca.pem", force: false });
  assert.equal(e1.changed, true);
  assert.ok(e1.backup && fs.existsSync(e1.backup));
  const s = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(s.env.FOO, "1");
  assert.equal(s.model, "opus");
  assert.deepEqual(s.permissions, { allow: ["Bash"] });
  assert.deepEqual(currentProxyEnv(), { HTTPS_PROXY: "http://127.0.0.1:8790", NODE_EXTRA_CA_CERTS: "/x/ca.pem" });

  const e2 = applyProxyEnv({ proxyUrl: "http://127.0.0.1:8790", caPath: "/x/ca.pem", force: false });
  assert.equal(e2.changed, false);

  assert.throws(() => applyProxyEnv({ proxyUrl: "http://127.0.0.1:9999", caPath: "/x/ca.pem", force: false }), /already/);
  const e3 = applyProxyEnv({ proxyUrl: "http://127.0.0.1:9999", caPath: "/x/ca.pem", force: true });
  assert.equal(e3.notes.length, 1);

  const r = removeProxyEnv({ proxyUrl: "http://127.0.0.1:9999", caPath: "/x/ca.pem" });
  assert.equal(r.changed, true);
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(after.env, { FOO: "1" });
});

// `install` writes settings.json only after the probe passes, so the foreign-proxy refusal has to
// come first on its own: otherwise it would surface only after the supervisor was registered.
test("checkProxyEnv refuses a foreign proxy up front and writes nothing", () => {
  const file = process.env.CLAUDE_SETTINGS_PATH!;
  const original = JSON.stringify({ env: { HTTPS_PROXY: "http://corp:3128" } });
  fs.writeFileSync(file, original);
  assert.throws(() => checkProxyEnv({ proxyUrl: "http://127.0.0.1:8790", force: false }), /already "http:\/\/corp:3128"/);
  checkProxyEnv({ proxyUrl: "http://127.0.0.1:8790", force: true });
  checkProxyEnv({ proxyUrl: "http://corp:3128", force: false });
  assert.equal(fs.readFileSync(file, "utf8"), original);
  fs.rmSync(file);
  checkProxyEnv({ proxyUrl: "http://127.0.0.1:8790", force: false });
  assert.equal(fs.existsSync(file), false);
});

test("removeProxyEnv leaves foreign proxy values alone", () => {
  const file = process.env.CLAUDE_SETTINGS_PATH!;
  fs.writeFileSync(file, JSON.stringify({ env: { HTTPS_PROXY: "http://corp:3128" } }));
  const r = removeProxyEnv({ proxyUrl: "http://127.0.0.1:8790", caPath: "/x/ca.pem" });
  assert.equal(r.changed, false);
  assert.equal(r.notes.length, 1);
});

// Claude Code decides these before a request exists, so the router cannot reach them by routing.
// `smallFast` is what a WebSearch side request runs on: until it moves, a routed session still
// searches on Claude quota.
test("model slots are written, changed and cleared, and uninstall always takes them back", () => {
  const file = process.env.CLAUDE_SETTINGS_PATH!;
  fs.writeFileSync(file, JSON.stringify({ env: { FOO: "1" } }));
  const proxy = { proxyUrl: "http://127.0.0.1:8790", caPath: "/x/ca.pem", force: false };

  applyProxyEnv({ ...proxy, models: { smallFast: "deepseek-flash", subagent: "gpt-5.6-terra" } });
  let env = JSON.parse(fs.readFileSync(file, "utf8")).env;
  assert.equal(env.ANTHROPIC_SMALL_FAST_MODEL, "deepseek-flash");
  assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, "gpt-5.6-terra");
  assert.equal("ANTHROPIC_MODEL" in env, false, "an unset slot is not written");
  assert.equal(env.FOO, "1", "unrelated env is left alone");

  // Clearing a slot must remove it: leaving the old model behind would keep answering with nothing
  // in the config to explain why.
  const cleared = applyProxyEnv({ ...proxy, models: { smallFast: "deepseek-flash" } });
  assert.equal(cleared.changed, true);
  env = JSON.parse(fs.readFileSync(file, "utf8")).env;
  assert.equal("CLAUDE_CODE_SUBAGENT_MODEL" in env, false);
  assert.equal(env.ANTHROPIC_SMALL_FAST_MODEL, "deepseek-flash");

  // Passing no `models` at all is "do not manage these", not "clear them".
  applyProxyEnv({ ...proxy });
  env = JSON.parse(fs.readFileSync(file, "utf8")).env;
  assert.equal(env.ANTHROPIC_SMALL_FAST_MODEL, "deepseek-flash");

  // Uninstalling hands the CLI back to Anthropic completely; a slot left pointing at a routed
  // model would send every search and subagent somewhere the router no longer serves.
  removeProxyEnv({ proxyUrl: "http://127.0.0.1:8790", caPath: "/x/ca.pem" });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).env, { FOO: "1" });
});

// The GUI writes only config.json; these slots live in settings.json because the CLI reads them
// before a request exists. Saving a slot on the Clients screen used to save a value that did
// nothing until the next `install` — the screen said DeepSeek and every search still ran on Haiku.
test("a GUI save writes the slots, and a slot it does not name is left alone", () => {
  const file = process.env.CLAUDE_SETTINGS_PATH!;
  fs.writeFileSync(file, JSON.stringify({ env: { FOO: "1" } }));
  const base = { proxyUrl: "http://127.0.0.1:8790", caPath: "/x/ca.pem", force: false };

  const first = syncModelSlots({ ...base, models: { smallFast: "deepseek-v4.1-flash" } });
  assert.equal(first.changed, true);
  assert.deepEqual(first.wroteSlots, ["smallFast"]);
  const env = JSON.parse(fs.readFileSync(file, "utf8")).env;
  assert.equal(env.ANTHROPIC_SMALL_FAST_MODEL, "deepseek-v4.1-flash");
  assert.equal(env.FOO, "1", "unrelated env is left alone");

  // Additive, not declarative. The GUI builds its payload from every select on the screen, so a
  // slot it does not offer there arrives as an absent key — and must not be undone by the save.
  fs.writeFileSync(file, JSON.stringify({ env: { FOO: "1", ANTHROPIC_MODEL: "set-by-hand" } }));
  const second = syncModelSlots({ ...base, models: { smallFast: "deepseek-v4.1-flash" } });
  assert.equal(second.changed, true);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).env.ANTHROPIC_MODEL, "set-by-hand");

  // Saving the same value twice is not a write, so no backup is made for nothing.
  const third = syncModelSlots({ ...base, models: { smallFast: "deepseek-v4.1-flash" } });
  assert.equal(third.changed, false);

  // The GUI's "default (Claude)" choice comes through as an empty string and has to remove the key.
  // Writing `ANTHROPIC_SMALL_FAST_MODEL: ""` instead is not the same thing to Claude Code, which
  // would still see a key and use an empty model id.
  const reset = syncModelSlots({ ...base, models: { smallFast: "" } });
  assert.equal(reset.changed, true);
  assert.deepEqual(reset.wroteSlots, ["smallFast"]);
  const after = JSON.parse(fs.readFileSync(file, "utf8")).env;
  assert.equal("ANTHROPIC_SMALL_FAST_MODEL" in after, false);
  assert.equal(after.ANTHROPIC_MODEL, "set-by-hand", "clearing one slot leaves the others alone");

  // Another proxy owns HTTPS_PROXY: refuse rather than quietly retargeting it.
  fs.writeFileSync(file, JSON.stringify({ env: { HTTPS_PROXY: "http://corp:3128" } }));
  assert.throws(() => syncModelSlots({ ...base, models: { smallFast: "deepseek-v4.1-flash" } }), /already/);
});

// install writes CLAUDE_CODE_MAX_CONTEXT_TOKENS as part of its own setup, so uninstall takes back
// exactly that value; a cap set by hand is not evidence and stays (G-D16).
test("install's context cap is taken back, a hand-set one stays", () => {
  const file = process.env.CLAUDE_SETTINGS_PATH!;
  const proxy = { proxyUrl: "http://127.0.0.1:8790", caPath: "/x/ca.pem", force: false };
  fs.writeFileSync(file, JSON.stringify({ env: { FOO: "1" } }));
  applyProxyEnv({ ...proxy, maxContextTokens: 500000 });
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "500000");
  removeProxyEnv({ proxyUrl: proxy.proxyUrl, caPath: proxy.caPath });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).env, { FOO: "1" });

  fs.writeFileSync(file, JSON.stringify({ env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: "700000" } }));
  applyProxyEnv({ ...proxy, maxContextTokens: 700000 });
  const edit = removeProxyEnv({ proxyUrl: proxy.proxyUrl, caPath: proxy.caPath });
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "700000", "the user's own cap is not ours to delete");
  assert.ok(edit.notes.some((note) => /no record/.test(note)), edit.notes.join("\n"));
});

// G-D04: settings.json is shared with the CLI itself and with every installation. A file that is
// not a JSON object must stop the edit, not be spread into a new object that loses its contents.
test("a settings file that is not an object is refused, never rewritten", () => {
  const file = process.env.CLAUDE_SETTINGS_PATH!;
  for (const content of ["[]", "null", '"a string"', "42"]) {
    fs.writeFileSync(file, content);
    assert.throws(() => applyProxyEnv({ proxyUrl: "http://127.0.0.1:8790", caPath: "/x/ca.pem", force: true }), /not a JSON object/);
    assert.throws(() => removeProxyEnv({ proxyUrl: "http://127.0.0.1:8790", caPath: "/x/ca.pem" }), /not a JSON object/);
    assert.equal(fs.readFileSync(file, "utf8"), content);
  }
});
