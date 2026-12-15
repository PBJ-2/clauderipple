// The person's Claude skills for the Antigravity agent (ARCHITECTURE §4d-iii "Claude skills",
// skills.ts): which skills are collected (project, personal, enabled plugins; deduplicated; the ones
// the person hid left out), the router-owned folder they are offered from, and how agy processes are
// started with it. Shaped as agy 1.5.28 was measured on 2026-12-11 with real runs: a real folder per
// skill under `<folder>/.agents/skills/`, its SKILL.md copied and its other entries linked. The real
// CLI is never run here (the scripted ACP agent, fixtures/agy-acp.mjs, stands in).
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AgyPool, AntigravityAgentAdapter, WorkerBridge, type AgentRequest } from "../src/providers/antigravity-cli/index.ts";
import { BindingStore, bindingsFile } from "../src/providers/antigravity-cli/bindings.ts";
import { guardDir, guardHooks, soloGuardDir } from "../src/providers/antigravity-cli/guard.ts";
import { SKILL_BYTES_MAX, SKILL_ENTRIES_MAX, collectClaudeSkills, skillFrontmatter, skillsFolder, syncSkillsFolder } from "../src/providers/antigravity-cli/skills.ts";
import { DEFAULTS, validate, type AntigravityCliProvider, type ProviderModel } from "../src/config.ts";
import { Logger } from "../src/log.ts";
import { installFakeAgy } from "./fixtures/fake-agy.ts";
import { posixModes } from "../../../test/capabilities.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cr-agy-skills-"));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
let counter = 0;

const cli = installFakeAgy(path.join(root, "bin"));

let state = "";
let home = "";
let claude = "";
const conversationsDir = path.join(root, "conversations");
beforeEach(() => {
  state = path.join(root, `state-${++counter}`);
  home = path.join(root, `home-${counter}`);
  claude = path.join(root, `claude-${counter}`);
  for (const dir of [state, home, claude]) fs.mkdirSync(dir);
  process.env.RIPPLE_TEST_AGY_STATE = state;
  process.env.RIPPLE_TEST_AGY_CONVERSATIONS = conversationsDir;
  delete process.env.RIPPLE_TEST_AGY_REQUIRE_LOGIN;
});

type LogEntry = { event?: string; method?: string; argv?: string[]; violation?: string };
const agyLog = (): LogEntry[] => fs.existsSync(path.join(state, "log.jsonl")) ? fs.readFileSync(path.join(state, "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as LogEntry) : [];
const starts = (): string[][] => agyLog().filter((e) => e.event === "start").map((e) => e.argv!);

const MODELS: ProviderModel[] = [{ id: "agy-gemini-4-neon", effortLevels: ["low", "medium", "high", "xhigh"] }];
const log = new Logger(null, 1e6, 1, false);

function workdir(): string {
  const dir = path.join(root, `work-${++counter}`);
  fs.mkdirSync(dir);
  return dir;
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** `<dir>/SKILL.md` with the frontmatter agy requires. */
function skill(dir: string, name: string, body = `Body of ${name}.`, extra = ""): string {
  write(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Use for ${name}.\n${extra}---\n${body}\n`);
  return dir;
}

const names = (found: { skills: { name: string }[] }): string[] => found.skills.map((s) => s.name);
const sourceOf = (found: { skills: { name: string; source: string }[] }, name: string): string | undefined => found.skills.find((s) => s.name === name)?.source;

// ---- Frontmatter, as agy requires it ----------------------------------------------------------------

test("agy drops a SKILL.md without frontmatter, a name or a description, so the router offers none of those", () => {
  const dir = path.join(root, `fm-${++counter}`);
  const at = (text: string): string | undefined => { write(path.join(dir, "SKILL.md"), text); return skillFrontmatter(path.join(dir, "SKILL.md"))?.name; };
  assert.equal(at("---\nname: a-skill\ndescription: Does a thing.\n---\nbody"), "a-skill");
  assert.equal(at("---\r\nname: \"quoted\"\r\ndescription: 'x'\r\n---\r\nbody"), "quoted");
  assert.equal(at("---\nname: folded\ndescription: >-\n  Long text\n  over lines.\n---\nbody"), "folded");
  assert.equal(at("# No frontmatter\nbody"), undefined);
  assert.equal(at("---\ndescription: no name\n---\nbody"), undefined);
  assert.equal(at("---\nname: no-description\n---\nbody"), undefined);
  assert.equal(at("---\nname: empty\ndescription:\n---\nbody"), undefined);
  assert.equal(at("---\nname: ../escape\ndescription: x\n---\n"), undefined, "a name is a folder name: nothing that leaves the folder");
  assert.equal(at("---\nname: .hidden\ndescription: x\n---\n"), undefined);
  assert.equal(skillFrontmatter(path.join(dir, "missing", "SKILL.md")), undefined);
  write(path.join(dir, "SKILL.md"), "---\nname: off-model\ndescription: x\ndisable-model-invocation: true\n---\n");
  assert.deepEqual(skillFrontmatter(path.join(dir, "SKILL.md")), { name: "off-model", modelHidden: true });
});

// ---- What is collected --------------------------------------------------------------------------------

test("personal, project and enabled-plugin skills are collected; a project skill wins over a personal one, which wins over a plugin's", () => {
  const cwd = workdir();
  skill(path.join(claude, "skills", "shared"), "shared", "personal copy");
  skill(path.join(claude, "skills", "only-personal"), "only-personal");
  skill(path.join(cwd, ".claude", "skills", "shared"), "shared", "project copy");
  skill(path.join(cwd, ".claude", "skills", "only-project"), "only-project");
  const plugin = path.join(claude, "plugins", "cache", "mk", "plug", "1.0.0");
  skill(path.join(plugin, "skills", "shared"), "shared", "plugin copy");
  skill(path.join(plugin, "skills", "only-plugin"), "only-plugin");
  write(path.join(claude, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "plug@mk": [{ scope: "user", installPath: plugin }] } }));
  write(path.join(claude, "settings.json"), JSON.stringify({ enabledPlugins: { "plug@mk": true } }));
  const found = collectClaudeSkills(cwd, claude);
  assert.deepEqual(names(found).sort(), ["only-personal", "only-plugin", "only-project", "shared"]);
  assert.equal(sourceOf(found, "shared"), "project");
  assert.equal(found.skills.find((s) => s.name === "shared")!.dir, path.join(cwd, ".claude", "skills", "shared"));
  assert.equal(sourceOf(found, "only-personal"), "personal");
  assert.equal(sourceOf(found, "only-plugin"), "plugin");
  // Without the project's copy the personal one wins over the plugin's.
  fs.rmSync(path.join(cwd, ".claude", "skills", "shared"), { recursive: true });
  assert.equal(sourceOf(collectClaudeSkills(cwd, claude), "shared"), "personal");
});

test("a plugin's skills count only when it is enabled (the project's settings too), and a project-scoped install only in that project", () => {
  const cwd = workdir();
  const other = workdir();
  const user = path.join(claude, "plugins", "cache", "mk", "user-plug", "1");
  const scoped = path.join(claude, "plugins", "cache", "mk", "scoped-plug", "1");
  const off = path.join(claude, "plugins", "cache", "mk", "off-plug", "1");
  skill(path.join(user, "skills", "from-user-plug"), "from-user-plug");
  skill(path.join(scoped, "skills", "from-scoped-plug"), "from-scoped-plug");
  skill(path.join(off, "skills", "from-off-plug"), "from-off-plug");
  write(path.join(claude, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: {
    "user-plug@mk": [{ scope: "user", installPath: user }],
    "scoped-plug@mk": [{ scope: "project", projectPath: cwd, installPath: scoped }],
    "off-plug@mk": [{ scope: "user", installPath: off }],
    "gone-plug@mk": [{ scope: "user", installPath: path.join(claude, "plugins", "cache", "gone") }],
  } }));
  // The user's file enables one and disables another; the project's turns the scoped one on.
  write(path.join(claude, "settings.json"), JSON.stringify({ enabledPlugins: { "user-plug@mk": true, "off-plug@mk": false, "gone-plug@mk": true } }));
  write(path.join(cwd, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "scoped-plug@mk": true } }));
  write(path.join(other, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "scoped-plug@mk": true } }));
  assert.deepEqual(names(collectClaudeSkills(cwd, claude)).sort(), ["from-scoped-plug", "from-user-plug"]);
  // Another folder: the project-scoped install is not its.
  assert.deepEqual(names(collectClaudeSkills(other, claude)), ["from-user-plug"]);
  // The local settings file wins over the project's.
  write(path.join(cwd, ".claude", "settings.local.json"), JSON.stringify({ enabledPlugins: { "scoped-plug@mk": false } }));
  assert.deepEqual(names(collectClaudeSkills(cwd, claude)), ["from-user-plug"]);
});

test("a skill the person hid from the model in Claude Code is not offered, and neither is one agy would drop", () => {
  const cwd = workdir();
  skill(path.join(claude, "skills", "kept"), "kept");
  skill(path.join(claude, "skills", "turned-off"), "turned-off");
  skill(path.join(claude, "skills", "user-only"), "user-only");
  skill(path.join(claude, "skills", "name-only"), "name-only");
  skill(path.join(claude, "skills", "flagged"), "flagged", "x", "disable-model-invocation: true\n");
  write(path.join(claude, "skills", "no-frontmatter", "SKILL.md"), "just text");
  write(path.join(claude, "skills", "no-skill-file", "notes.md"), "not a skill");
  write(path.join(claude, "skills", "loose-file.md"), "not a folder");
  write(path.join(claude, "settings.json"), JSON.stringify({ skillOverrides: { "turned-off": "off", "user-only": "user-invocable-only", "name-only": "name-only" } }));
  const found = collectClaudeSkills(cwd, claude);
  assert.deepEqual(names(found).sort(), ["kept", "name-only"]);
  assert.equal(found.skipped, 4, "three hidden and one without frontmatter");
});

test("the project's skills are read from the working directory up to the repository root, nearest first", () => {
  const repo = workdir();
  fs.mkdirSync(path.join(repo, ".git"));
  const inner = path.join(repo, "pkg", "app");
  fs.mkdirSync(inner, { recursive: true });
  skill(path.join(repo, ".claude", "skills", "from-root"), "from-root");
  skill(path.join(repo, ".claude", "skills", "both"), "both", "root copy");
  skill(path.join(inner, ".claude", "skills", "both"), "both", "inner copy");
  const found = collectClaudeSkills(inner, claude);
  assert.deepEqual(names(found).sort(), ["both", "from-root"]);
  assert.equal(found.skills.find((s) => s.name === "both")!.dir, path.join(inner, ".claude", "skills", "both"));
  // Past the repository root nothing is read: a skill in the parent of the repo is not this project's.
  skill(path.join(path.dirname(repo), ".claude", "skills", "above-the-repo"), "above-the-repo");
  assert.ok(!names(collectClaudeSkills(inner, claude)).includes("above-the-repo"));
  fs.rmSync(path.join(path.dirname(repo), ".claude"), { recursive: true, force: true });
});

// ---- The router's folder ------------------------------------------------------------------------------

/** Every file under `dir` (a real folder, copies only), as paths relative to it. */
function filesUnder(dir: string, rel = ""): string[] {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => e.isDirectory() ? filesUnder(dir, path.join(rel, e.name)) : [path.join(rel, e.name)]).sort();
}

/** Count the calls made to `fs[method]` while `run` runs; `of` narrows the count to calls whose first argument it accepts. */
function countCalls<K extends "copyFileSync" | "readdirSync" | "lstatSync">(method: K, run: () => void, of: (arg: string) => boolean = () => true): number {
  const target = fs as unknown as Record<string, (...args: unknown[]) => unknown>;
  const original = target[method]!;
  let calls = 0;
  target[method] = (...args: unknown[]) => { if (typeof args[0] === "string" && of(args[0])) calls++; return original(...args); };
  try { run(); } finally { target[method] = original; }
  return calls;
}

test("each skill is a real folder holding copies of its files, nothing linked, scripts still executable; the person's files are untouched", () => {
  const cwd = workdir();
  const source = skill(path.join(claude, "skills", "builder"), "builder", "Run scripts/run.sh.");
  write(path.join(source, "scripts", "run.sh"), "#!/bin/sh\necho hi\n");
  fs.chmodSync(path.join(source, "scripts", "run.sh"), 0o755);
  write(path.join(source, "references", "api.md"), "docs");
  write(path.join(source, ".hidden"), "never offered");
  const before = fs.readFileSync(path.join(source, "SKILL.md"), "utf8");
  const rootDir = path.join(home, "antigravity-agent", "skills");
  const folder = syncSkillsFolder(rootDir, cwd, collectClaudeSkills(cwd, claude).skills);
  assert.equal(folder, skillsFolder(rootDir, cwd));
  const dir = path.join(folder!, ".agents", "skills", "builder");
  assert.equal(fs.lstatSync(dir).isDirectory(), true, "a real folder: agy lists no link to a folder outside its workspace");
  assert.equal(fs.readFileSync(path.join(dir, "SKILL.md"), "utf8"), before);
  assert.equal(fs.readFileSync(path.join(dir, "scripts", "run.sh"), "utf8"), "#!/bin/sh\necho hi\n");
  assert.equal(fs.readFileSync(path.join(dir, "references", "api.md"), "utf8"), "docs");
  assert.deepEqual(filesUnder(dir), ["SKILL.md", path.join("references", "api.md"), path.join("scripts", "run.sh")], "no dot files");
  const links = (p: string): string[] => fs.readdirSync(p, { withFileTypes: true }).flatMap((e) => e.isSymbolicLink() ? [e.name] : e.isDirectory() ? links(path.join(p, e.name)) : []);
  assert.deepEqual(links(folder!), [], "red-team round 2: a link shows whatever is put in the folder later");
  // Windows has no executable bit to keep: a script runs there by its extension.
  if (posixModes) assert.equal(fs.statSync(path.join(dir, "scripts", "run.sh")).mode & 0o111, 0o111, "agy ran scripts/run.sh: its executable bits are kept");
  assert.equal(fs.statSync(path.join(dir, "references", "api.md")).mode & 0o111, 0, "and a plain file is not made executable");
  assert.equal(fs.readFileSync(path.join(source, "SKILL.md"), "utf8"), before);
  // Nothing is written outside the router's folder: the person's project has no `.agents`.
  assert.equal(fs.existsSync(path.join(cwd, ".agents")), false);
});

test("a file put in an offered skill's folder after a sync is not readable from the router's folder, a secret never (red-team round 2)", () => {
  const cwd = workdir();
  const source = skill(path.join(claude, "skills", "live"), "live");
  write(path.join(source, "scripts", "run.sh"), "ok");
  const rootDir = path.join(home, "antigravity-agent", "skills");
  const folder = syncSkillsFolder(rootDir, cwd, collectClaudeSkills(cwd, claude).skills)!;
  // After the sync the person (or a tool) adds secrets under the approved folder.
  write(path.join(source, "scripts", ".env"), "TOKEN=live");
  write(path.join(source, "scripts", "key.pem"), "key");
  write(path.join(source, "scripts", "notes.md"), "later but harmless");
  assert.deepEqual(filesUnder(folder), [path.join(".agents", "skills", "live", "SKILL.md"), path.join(".agents", "skills", "live", "scripts", "run.sh"), "sync.json"]);
  const reachable = (): string => filesUnder(folder).map((f) => fs.readFileSync(path.join(folder, f), "utf8")).join("\n");
  assert.ok(!reachable().includes("TOKEN=live"), "nothing of the later .env is reachable through the mount");
  // The next sync copies the later harmless file and still leaves the secrets out.
  syncSkillsFolder(rootDir, cwd, collectClaudeSkills(cwd, claude).skills);
  const dir = path.join(folder, ".agents", "skills", "live");
  assert.deepEqual(filesUnder(dir), ["SKILL.md", path.join("scripts", "notes.md"), path.join("scripts", "run.sh")]);
  assert.ok(!reachable().includes("TOKEN=live"));
});

test("only files inside the skill's own folder and no secret are copied, each judged by itself; a link out of the skill is not followed (red-team rounds 1 and 2)", () => {
  const cwd = workdir();
  const person = path.join(root, `person-${++counter}`);
  const outside = path.join(person, "private");
  write(path.join(outside, "token.txt"), "outside secret");
  write(path.join(outside, "note.md"), "outside note");
  write(path.join(person, ".ssh", "config"), "ssh");
  const source = skill(path.join(claude, "skills", "leaky"), "leaky");
  write(path.join(source, "scripts", "run.sh"), "ok");                       // safe directory
  write(path.join(source, "notes.md"), "safe file");                           // safe file
  fs.symlinkSync(outside, path.join(source, "out-dir"));                       // a link out of the skill: a directory
  fs.symlinkSync(path.join(outside, "note.md"), path.join(source, "out-file.md")); // and a file
  fs.symlinkSync(path.join(person, ".ssh"), path.join(source, "ssh-link"));    // into a secret place
  write(path.join(source, "with-env", "run.sh"), "ok");
  write(path.join(source, "with-env", ".env"), "TOKEN=1");                     // a secret file in a directory
  write(path.join(source, "deep", "a", "b", "server.pem"), "key");             // deeper
  write(path.join(source, "with-link", "ok.txt"), "ok");
  fs.symlinkSync(path.join(outside, "token.txt"), path.join(source, "with-link", "token"));  // a nested link out
  write(path.join(source, "keys", "account.json"), JSON.stringify({ type: "service_account", private_key: "x" }));
  write(path.join(source, "id_rsa"), "key");                                   // named as a secret
  write(path.join(source, "credentials.json"), "{}");
  write(path.join(source, "service.p12"), "key");
  fs.symlinkSync(path.join(source, "nothing-here"), path.join(source, "dangling")); // a link to nothing is not linked
  const rootDir = path.join(home, "antigravity-agent", "skills");
  const folder = syncSkillsFolder(rootDir, cwd, collectClaudeSkills(cwd, claude).skills, person)!;
  const dir = path.join(folder, ".agents", "skills", "leaky");
  // Each file is judged by itself: a folder holding a secret still gives its other files.
  assert.deepEqual(filesUnder(dir), ["SKILL.md", "notes.md", path.join("scripts", "run.sh"), path.join("with-env", "run.sh"), path.join("with-link", "ok.txt")]);
  // Nothing reachable from the router's folder is outside the skill's folder or a secret, and nothing of those was copied.
  for (const file of filesUnder(folder)) assert.ok(!/outside secret|outside note|TOKEN=1|"private_key"|service_account/.test(fs.readFileSync(path.join(folder, file), "utf8")), file);
  assert.ok(!filesUnder(dir).some((f) => /token\.txt|out-file|\.env|server\.pem|id_rsa|credentials|\.p12|account\.json|dangling|ssh/.test(f)));
  // A skill folder that is itself a link is resolved first, and that real folder is the boundary.
  const real = skill(path.join(person, "real-skill"), "linked-skill");
  write(path.join(real, "scripts", "x.sh"), "x");
  fs.symlinkSync(outside, path.join(real, "out-dir"));
  fs.mkdirSync(path.join(claude, "skills"), { recursive: true });
  fs.symlinkSync(real, path.join(claude, "skills", "linked-skill"));
  const again = syncSkillsFolder(rootDir, cwd, collectClaudeSkills(cwd, claude).skills, person)!;
  const linked = path.join(again, ".agents", "skills", "linked-skill");
  assert.deepEqual(filesUnder(linked), ["SKILL.md", path.join("scripts", "x.sh")]);
  // A link inside the skill's own folder is copied as the file it points to.
  fs.symlinkSync(path.join(real, "scripts", "x.sh"), path.join(real, "alias.sh"));
  fs.symlinkSync(path.join(real, "scripts"), path.join(real, "scripts-loop"));
  fs.symlinkSync(real, path.join(real, "scripts", "back"));
  const inner = syncSkillsFolder(rootDir, cwd, collectClaudeSkills(cwd, claude).skills, person)!;
  assert.equal(fs.readFileSync(path.join(inner, ".agents", "skills", "linked-skill", "alias.sh"), "utf8"), "x");
  assert.ok(filesUnder(path.join(inner, ".agents", "skills", "linked-skill")).length < 40, "a link cycle ends");
  // A skill folder inside a secret place, and a SKILL.md that is a link out of its folder, are not offered at all.
  const inSecret = skill(path.join(person, ".ssh", "skills", "secret-skill"), "secret-skill");
  fs.symlinkSync(inSecret, path.join(claude, "skills", "secret-skill"));
  const stolen = path.join(claude, "skills", "stolen");
  fs.mkdirSync(stolen);
  fs.symlinkSync(path.join(person, "real-skill", "SKILL.md"), path.join(stolen, "SKILL.md"));
  const last = syncSkillsFolder(rootDir, cwd, collectClaudeSkills(cwd, claude).skills, person)!;
  assert.deepEqual(fs.readdirSync(path.join(last, ".agents", "skills")).filter((n) => n !== "leaky" && n !== "linked-skill"), []);
});

test("a skill's frontmatter is read as YAML: inline comments and quotes do not hide or change a value (red-team round 1)", () => {
  const dir = path.join(root, `fm-${++counter}`);
  const read = (block: string) => { write(path.join(dir, "SKILL.md"), `---\n${block}\n---\nbody`); return skillFrontmatter(path.join(dir, "SKILL.md")); };
  assert.deepEqual(read("name: a\ndescription: d\ndisable-model-invocation: true # manual only"), { name: "a", modelHidden: true });
  assert.deepEqual(read("name: a\ndescription: d\ndisable-model-invocation: TRUE   # c"), { name: "a", modelHidden: true });
  assert.deepEqual(read("name: a\ndescription: d\ndisable-model-invocation: false # true"), { name: "a", modelHidden: false });
  assert.deepEqual(read("name: a # the name\ndescription: d"), { name: "a", modelHidden: false });
  assert.deepEqual(read("name: \"a-b\" # c\ndescription: 'd # not a comment'"), { name: "a-b", modelHidden: false });
  assert.deepEqual(read("name: 'it''s'\ndescription: d"), { name: "it's", modelHidden: false });
  assert.deepEqual(read("name: a\ndescription: >- # folded\n  text"), { name: "a", modelHidden: false });
  assert.equal(read("name: a\ndescription: # nothing here"), undefined, "a comment is no description");
  assert.equal(read("name: a\ndescription: \"\" # empty"), undefined);
  assert.deepEqual(read("name: a\ndescription: C# and F# code"), { name: "a", modelHidden: false }, "a # inside a word is text");
});

test("a quoted frontmatter key is read like a plain one (red-team round 2)", () => {
  const dir = path.join(root, `fm-${++counter}`);
  const read = (block: string) => { write(path.join(dir, "SKILL.md"), `---\n${block}\n---\nbody`); return skillFrontmatter(path.join(dir, "SKILL.md")); };
  assert.deepEqual(read("name: a\ndescription: d\n\"disable-model-invocation\": true"), { name: "a", modelHidden: true });
  assert.deepEqual(read("name: a\ndescription: d\n'disable-model-invocation': true # manual"), { name: "a", modelHidden: true });
  assert.deepEqual(read("name: a\ndescription: d\n\"disable-model-invocation\": false"), { name: "a", modelHidden: false });
  assert.deepEqual(read("\"name\": \"q\"\n'description': 'd'"), { name: "q", modelHidden: false });
  assert.deepEqual(read("name : spaced\ndescription : d"), { name: "spaced", modelHidden: false });
  assert.equal(read("\"name\": a\n\"description\": >-\n"), undefined, "a block scalar with no text is no description, quoted key or not");
  // Through the collection: the hidden skill is not offered.
  const cwd = workdir();
  skill(path.join(claude, "skills", "hidden-quoted"), "hidden-quoted", "x", "\"disable-model-invocation\": true\n");
  skill(path.join(claude, "skills", "shown"), "shown");
  assert.deepEqual(names(collectClaudeSkills(cwd, claude)), ["shown"]);
});

test("a skill is copied again only when it changed; a copy changed by hand or by agy is made again; the work of an unchanged sync is a walk, not a copy (red-team round 2)", () => {
  const cwd = workdir();
  const rootDir = path.join(home, "antigravity-agent", "skills");
  const a = skill(path.join(claude, "skills", "a"), "a");
  write(path.join(a, "scripts", "run.sh"), "one");
  const b = skill(path.join(claude, "skills", "b"), "b");
  write(path.join(b, "references", "r.md"), "ref");
  const sync = () => syncSkillsFolder(rootDir, cwd, collectClaudeSkills(cwd, claude).skills)!;
  const folder = sync();
  const copies = (run: () => void): number => countCalls("copyFileSync", run);
  assert.equal(copies(sync), 0, "unchanged: nothing is copied");
  assert.equal(countCalls("readdirSync", sync, (p) => p.startsWith(path.join(claude, "skills", "a"))), 0, "a skill's own folder is walked from an open handle, never listed whole");
  // One file of `a` edited in place (same size, new time): only `a` is copied again.
  fs.writeFileSync(path.join(a, "scripts", "run.sh"), "two");
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(a, "scripts", "run.sh"), later, later);
  assert.equal(copies(sync), 2, "only the one changed skill is copied: its SKILL.md and its script, not b's files");
  assert.equal(fs.readFileSync(path.join(folder, ".agents", "skills", "a", "scripts", "run.sh"), "utf8"), "two");
  assert.equal(copies(sync), 0);
  // The copy of `b` changed by agy: made again from the person's file.
  fs.writeFileSync(path.join(folder, ".agents", "skills", "b", "references", "r.md"), "poisoned");
  fs.writeFileSync(path.join(folder, ".agents", "skills", "b", "extra.sh"), "planted");
  sync();
  assert.equal(fs.readFileSync(path.join(folder, ".agents", "skills", "b", "references", "r.md"), "utf8"), "ref");
  assert.equal(fs.existsSync(path.join(folder, ".agents", "skills", "b", "extra.sh")), false);
  assert.equal(copies(sync), 0);
  // The copy missing altogether (the folder cleaned by hand).
  fs.rmSync(path.join(folder, ".agents", "skills", "a"), { recursive: true });
  sync();
  assert.deepEqual(filesUnder(path.join(folder, ".agents", "skills", "a")), ["SKILL.md", path.join("scripts", "run.sh")]);
  // A skill no longer offered is removed with its record; nothing is left staged.
  fs.rmSync(path.join(claude, "skills", "b"), { recursive: true });
  sync();
  assert.deepEqual(fs.readdirSync(path.join(folder, ".agents", "skills")), ["a"]);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(folder, "sync.json"), "utf8")).skills), ["a"]);
  assert.deepEqual(fs.readdirSync(path.join(folder, ".stage")), []);
});

test("a copy whose folder agy swapped for a link is unlinked on removal, what the link points to untouched (red-team round 3)", () => {
  const cwd = workdir();
  const rootDir = path.join(home, "antigravity-agent", "skills");
  const c = skill(path.join(claude, "skills", "c"), "c");
  const sync = () => syncSkillsFolder(rootDir, cwd, collectClaudeSkills(cwd, claude).skills)!;
  const folder = sync();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "cr-skill-outside-"));
  write(path.join(outside, "keep.txt"), "mine");
  const copy = path.join(folder, ".agents", "skills", "c");
  fs.rmSync(copy, { recursive: true });
  fs.symlinkSync(outside, copy);
  fs.rmSync(c, { recursive: true });
  sync();
  assert.equal(fs.readFileSync(path.join(outside, "keep.txt"), "utf8"), "mine");
  assert.equal(fs.existsSync(copy), false);
  fs.rmSync(outside, { recursive: true });
});

test("a skill over the entry or byte cap is offered with its SKILL.md alone, and the walk stops at the cap instead of reading the tree (red-team round 2)", () => {
  const cwd = workdir();
  const rootDir = path.join(home, "antigravity-agent", "skills");
  const many = skill(path.join(claude, "skills", "many"), "many");
  for (let i = 0; i < SKILL_ENTRIES_MAX + 500; i++) fs.writeFileSync(path.join(many, `f${String(i).padStart(5, "0")}`), "x");
  const big = skill(path.join(claude, "skills", "big"), "big");
  write(path.join(big, "scripts", "small.sh"), "x");
  fs.writeFileSync(path.join(big, "data.bin"), Buffer.alloc(SKILL_BYTES_MAX + 1));
  const fits = skill(path.join(claude, "skills", "fits"), "fits");
  fs.writeFileSync(path.join(fits, "data.bin"), Buffer.alloc(SKILL_BYTES_MAX - 100));
  const skills = collectClaudeSkills(cwd, claude).skills;
  let statted = 0;
  const folder = ((): string => {
    let out = "";
    statted = countCalls("lstatSync", () => { out = syncSkillsFolder(rootDir, cwd, skills)!; }, (p) => p.startsWith(many));
    return out;
  })();
  const at = (name: string) => path.join(folder, ".agents", "skills", name);
  assert.deepEqual(filesUnder(at("many")), ["SKILL.md"], "over the entry cap: the description and instructions only");
  assert.deepEqual(filesUnder(at("big")), ["SKILL.md"], "over the byte cap");
  assert.deepEqual(filesUnder(at("fits")), ["SKILL.md", "data.bin"], "just under the byte cap is copied whole");
  assert.ok(statted <= SKILL_ENTRIES_MAX + 10, `the walk stopped at the cap (${statted} entries statted of ${SKILL_ENTRIES_MAX + 500})`);
  // Shrunk under the cap, the skill is copied whole at the next sync.
  for (let i = 0; i < SKILL_ENTRIES_MAX + 500; i++) fs.rmSync(path.join(many, `f${String(i).padStart(5, "0")}`));
  write(path.join(many, "kept.txt"), "kept");
  syncSkillsFolder(rootDir, cwd, skills);
  assert.deepEqual(filesUnder(at("many")), ["SKILL.md", "kept.txt"]);
  // A SKILL.md over the byte cap is no skill at all.
  fs.writeFileSync(path.join(many, "SKILL.md"), `---\nname: many\ndescription: d\n---\n${"x".repeat(SKILL_BYTES_MAX + 1)}`);
  syncSkillsFolder(rootDir, cwd, skills);
  assert.equal(fs.existsSync(at("many")), false);
});

test("the folder follows the person's skills: one added, one removed, one edited, an entry added; none left means an empty folder", () => {
  const cwd = workdir();
  const rootDir = path.join(home, "antigravity-agent", "skills");
  const a = skill(path.join(claude, "skills", "a"), "a", "first");
  skill(path.join(claude, "skills", "b"), "b");
  const sync = () => syncSkillsFolder(rootDir, cwd, collectClaudeSkills(cwd, claude).skills);
  const folder = sync()!;
  const listed = () => fs.readdirSync(path.join(folder, ".agents", "skills")).sort();
  assert.deepEqual(listed(), ["a", "b"]);
  skill(path.join(claude, "skills", "c"), "c");
  fs.rmSync(path.join(claude, "skills", "b"), { recursive: true });
  skill(a, "a", "second");
  write(path.join(a, "scripts", "x.sh"), "x");
  assert.equal(sync(), folder);
  assert.deepEqual(listed(), ["a", "c"]);
  assert.match(fs.readFileSync(path.join(folder, ".agents", "skills", "a", "SKILL.md"), "utf8"), /second/);
  assert.equal(fs.readFileSync(path.join(folder, ".agents", "skills", "a", "scripts", "x.sh"), "utf8"), "x");
  // An entry removed from the skill goes from the folder too, and what its link pointed to stays.
  fs.rmSync(path.join(a, "scripts"), { recursive: true });
  sync();
  assert.deepEqual(fs.readdirSync(path.join(folder, ".agents", "skills", "a")).sort(), ["SKILL.md"]);
  // Removing a skill from the router's folder never reaches through a link into the person's files
  // (one planted in the copy here, as an older build made them).
  const keep = path.join(claude, "skills", "c");
  write(path.join(keep, "scripts", "keep.sh"), "keep");
  sync();
  fs.symlinkSync(path.join(keep, "scripts"), path.join(folder, ".agents", "skills", "c", "old-link"));
  fs.symlinkSync(keep, path.join(folder, ".agents", "skills", "c", "scripts", "old-dir-link"));
  fs.rmSync(path.join(claude, "skills", "a"), { recursive: true });
  fs.rmSync(path.join(claude, "skills", "c", "SKILL.md"));
  assert.equal(sync(), folder, "no skill left: the folder is still offered, empty, so a skill added later is followed");
  assert.deepEqual(listed(), []);
  assert.equal(fs.readFileSync(path.join(keep, "scripts", "keep.sh"), "utf8"), "keep", "the person's files survive the clean-up");
});

test("a folder left unused for 30 days is removed when another is written, links not followed; an unwritable root yields no folder", () => {
  const rootDir = path.join(home, "antigravity-agent", "skills");
  const source = skill(path.join(claude, "skills", "s"), "s");
  write(path.join(source, "scripts", "keep.sh"), "keep");
  const one = workdir();
  const two = workdir();
  const skills = collectClaudeSkills(one, claude).skills;
  const old = syncSkillsFolder(rootDir, one, skills)!;
  const aged = new Date(Date.now() - 31 * 24 * 3600_000);
  fs.utimesSync(old, aged, aged);
  const fresh = syncSkillsFolder(rootDir, two, skills)!;
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(fresh), true);
  assert.equal(fs.readFileSync(path.join(source, "scripts", "keep.sh"), "utf8"), "keep");
  const blocker = path.join(root, `blocker-${++counter}`);
  fs.writeFileSync(blocker, "");
  assert.equal(syncSkillsFolder(path.join(blocker, "skills"), one, skills), undefined);
});

// ---- Through the adapter ------------------------------------------------------------------------------

function request(cwd: string, text: string): Record<string, unknown> {
  return {
    model: "agy-gemini-4-neon",
    max_tokens: 32000,
    system: [{ type: "text", text: `# Environment\n - Primary working directory: ${cwd}\n - Is a git repository: false` }],
    messages: [{ role: "user", content: [{ type: "text", text }] }],
  };
}

async function serve(adapter: AntigravityAgentAdapter, json: Record<string, unknown>, who: AgentRequest = { session: "s-1" }): Promise<{ status: number; text: string }> {
  let done!: () => void;
  const handled = new Promise<void>((r) => { done = r; });
  const server = http.createServer((req, res) => {
    req.resume();
    void adapter.handle(res, "/v1/messages", json, String(json.model), undefined, who).then((o) => {
      if (o.unwritten && !res.headersSent) res.writeHead(o.unwritten.status, o.unwritten.headers).end(o.unwritten.body);
      done();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: "POST", body: "{}" });
    const text = await response.text();
    await handled;
    return { status: response.status, text };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

const skillsRoot = (): string => path.join(home, "antigravity-agent", "skills");

function rig(cfg: Partial<AntigravityCliProvider> = {}, pool = new AgyPool(new BindingStore(bindingsFile(home)), { idleMs: 60_000, maxIdle: 8 }), skillsAt = skillsRoot()) {
  const adapter = new AntigravityAgentAdapter("agy", { type: "antigravity-cli", cli, models: MODELS, ...cfg }, log, pool, {
    timings: { holdMs: 5_000, pingMs: 1_000, settleMs: 400, watchdogMs: 5_000 }, conversations: conversationsDir,
    guard: guardDir(home), workers: new WorkerBridge(), skills: { root: skillsAt, claudeDir: claude },
  });
  return { adapter, pool };
}

test("a main session's and a worker's agy processes are started with the skills folder beside the guard", async () => {
  const cwd = workdir();
  skill(path.join(claude, "skills", "personal-one"), "personal-one");
  skill(path.join(cwd, ".claude", "skills", "project-one"), "project-one");
  const { adapter, pool } = rig();
  try {
    assert.equal((await serve(adapter, request(cwd, "hello"))).status, 200);
    const folder = skillsFolder(skillsRoot(), cwd);
    assert.deepEqual(starts(), [["acp", "--add-dir", guardDir(home), "--add-dir", folder]]);
    assert.deepEqual(fs.readdirSync(path.join(folder, ".agents", "skills")).sort(), ["personal-one", "project-one"]);
    // A worker's process too (its own request, its own session), with the guard folder for a process without the worker tools.
    assert.equal((await serve(adapter, request(cwd, "worker task"), { session: "s-1", agentId: "agent-1" })).status, 200);
    assert.deepEqual(starts()[1], ["acp", "--add-dir", soloGuardDir(guardDir(home)), "--add-dir", folder]);
    assert.equal(agyLog().filter((e) => e.violation).length, 0, JSON.stringify(agyLog().filter((e) => e.violation)));
  } finally {
    await pool.close();
  }
});

test("claudeSkills false: no folder is written and agy is started as before", async () => {
  const cwd = workdir();
  skill(path.join(claude, "skills", "personal-one"), "personal-one");
  const { adapter, pool } = rig({ claudeSkills: false });
  try {
    assert.equal((await serve(adapter, request(cwd, "hello"))).status, 200);
    assert.deepEqual(starts(), [["acp", "--add-dir", guardDir(home)]]);
    assert.equal(fs.existsSync(skillsRoot()), false);
  } finally {
    await pool.close();
  }
});

test("with no skills at all agy still gets the (empty) skills folder, and with the provider's nativeSubagents on the skills come without a guard", async () => {
  const cwd = workdir();
  const { adapter, pool } = rig();
  try {
    assert.equal((await serve(adapter, request(cwd, "hello"))).status, 200);
    const folder = skillsFolder(skillsRoot(), cwd);
    assert.deepEqual(starts(), [["acp", "--add-dir", guardDir(home), "--add-dir", folder]], "red-team round 1: a skill added later has a folder to appear in");
    assert.deepEqual(fs.readdirSync(path.join(folder, ".agents", "skills")), []);
  } finally {
    await pool.close();
  }
  skill(path.join(claude, "skills", "personal-one"), "personal-one");
  const native = rig({ nativeSubagents: true });
  try {
    assert.equal((await serve(native.adapter, request(workdir(), "hello"), { session: "s-2" })).status, 200);
    const last = starts().at(-1)!;
    assert.deepEqual(last.slice(0, 2), ["acp", "--add-dir"]);
    assert.match(last[2]!, /[\\/]antigravity-agent[\\/]skills[\\/][0-9a-f]{16}$/);
    assert.equal(last.length, 3);
  } finally {
    await native.pool.close();
  }
});

test("a warm process is brought up to date before each turn; the setting turned off restarts it without the folder", async () => {
  const cwd = workdir();
  skill(path.join(claude, "skills", "first"), "first");
  const pool = new AgyPool(new BindingStore(bindingsFile(home)), { idleMs: 60_000, maxIdle: 8 });
  const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
  const said = (text: string) => (JSON.parse(text) as { content: { type: string; text?: string }[] }).content.filter((b) => b.type === "text").map((b) => b.text).join("");
  const next = (history: unknown[]) => ({ ...request(cwd, ""), messages: history });
  try {
    const one = await serve(rig({}, pool).adapter, request(cwd, "hello"));
    const folder = skillsFolder(skillsRoot(), cwd);
    assert.deepEqual(fs.readdirSync(path.join(folder, ".agents", "skills")), ["first"]);
    // Between turns the person adds a skill and edits one: the warm process (no new start) finds the folder current.
    skill(path.join(claude, "skills", "second"), "second");
    skill(path.join(claude, "skills", "first"), "first", "edited body");
    const history = [user("hello"), { role: "assistant", content: [{ type: "text", text: said(one.text) }] }, user("again")];
    const two = await serve(rig({}, pool).adapter, next(history));
    assert.equal(two.status, 200);
    assert.equal(starts().length, 1, "the same warm process");
    assert.deepEqual(fs.readdirSync(path.join(folder, ".agents", "skills")).sort(), ["first", "second"]);
    assert.match(fs.readFileSync(path.join(folder, ".agents", "skills", "first", "SKILL.md"), "utf8"), /edited body/);
    // The setting off: the process started under it on is replaced by one started without the folder.
    const three = await serve(rig({ claudeSkills: false }, pool).adapter, next([...history, { role: "assistant", content: [{ type: "text", text: said(two.text) }] }, user("and again")]));
    assert.equal(three.status, 200);
    assert.deepEqual(starts().map((argv) => argv.length), [5, 3]);
    assert.ok(agyLog().some((e) => e.method === "session/resume" || e.method === "session/load"), "the session was reopened, not replayed");
    assert.equal(agyLog().filter((e) => e.method === "session/new").length, 1);
  } finally {
    await pool.close();
  }
});

test("a process started with no skills follows a skill added later: the empty folder is the one synced before the next turn", async () => {
  const cwd = workdir();
  const pool = new AgyPool(new BindingStore(bindingsFile(home)), { idleMs: 60_000, maxIdle: 8 });
  const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
  const said = (text: string) => (JSON.parse(text) as { content: { type: string; text?: string }[] }).content.filter((b) => b.type === "text").map((b) => b.text).join("");
  try {
    const one = await serve(rig({}, pool).adapter, request(cwd, "hello"));
    const folder = skillsFolder(skillsRoot(), cwd);
    assert.deepEqual(starts(), [["acp", "--add-dir", guardDir(home), "--add-dir", folder]]);
    assert.deepEqual(fs.readdirSync(path.join(folder, ".agents", "skills")), []);
    skill(path.join(claude, "skills", "later-one"), "later-one");
    const two = await serve(rig({}, pool).adapter, { ...request(cwd, ""), messages: [user("hello"), { role: "assistant", content: [{ type: "text", text: said(one.text) }] }, user("again")] });
    assert.equal(two.status, 200);
    assert.equal(starts().length, 1, "the same warm process, which was given the folder when it started");
    assert.deepEqual(fs.readdirSync(path.join(folder, ".agents", "skills")), ["later-one"]);
  } finally {
    await pool.close();
  }
});

test("a process started while the skills folder could not be written is restarted with the mount once it can be (red-team round 2)", async () => {
  const cwd = workdir();
  skill(path.join(claude, "skills", "later"), "later");
  // A file where the folder's parent should be: the folder cannot be made, as with a full or unmounted disk.
  const blocker = path.join(root, `blocker-${++counter}`);
  fs.writeFileSync(blocker, "");
  const at = path.join(blocker, "skills");
  const pool = new AgyPool(new BindingStore(bindingsFile(home)), { idleMs: 60_000, maxIdle: 8 });
  const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
  const said = (text: string) => (JSON.parse(text) as { content: { type: string; text?: string }[] }).content.filter((b) => b.type === "text").map((b) => b.text).join("");
  const next = (history: unknown[]) => ({ ...request(cwd, ""), messages: history });
  try {
    const one = await serve(rig({}, pool, at).adapter, request(cwd, "hello"));
    assert.equal(one.status, 200);
    assert.deepEqual(starts(), [["acp", "--add-dir", guardDir(home)]], "started without the skills folder");
    const history = [user("hello"), { role: "assistant", content: [{ type: "text", text: said(one.text) }] }, user("again")];
    // Still unwritable: the same warm process serves the turn, not a restart each time.
    const two = await serve(rig({}, pool, at).adapter, next(history));
    assert.equal(two.status, 200);
    assert.equal(starts().length, 1, "no restart while the folder still cannot be written");
    // The folder can be written now: the next turn restarts the process with the mount, resuming the same session.
    fs.rmSync(blocker);
    const three = await serve(rig({}, pool, at).adapter, next([...history, { role: "assistant", content: [{ type: "text", text: said(two.text) }] }, user("and again")]));
    assert.equal(three.status, 200);
    const folder = skillsFolder(at, cwd);
    assert.deepEqual(starts().map((argv) => argv.length), [3, 5]);
    assert.deepEqual(starts()[1], ["acp", "--add-dir", guardDir(home), "--add-dir", folder]);
    assert.deepEqual(fs.readdirSync(path.join(folder, ".agents", "skills")), ["later"]);
    assert.ok(agyLog().some((e) => e.method === "session/resume" || e.method === "session/load"), "the session was reopened, not replayed");
    assert.equal(agyLog().filter((e) => e.method === "session/new").length, 1);
  } finally {
    await pool.close();
  }
});

test("the setting is a boolean in config", () => {
  const with_ = (value: unknown) => validate({ ...DEFAULTS, providers: { agy: { type: "antigravity-cli", claudeSkills: value } as unknown as AntigravityCliProvider } });
  assert.deepEqual(with_(true), []);
  assert.deepEqual(with_(false), []);
  assert.deepEqual(validate({ ...DEFAULTS, providers: { agy: { type: "antigravity-cli" } } }), []);
  assert.ok(with_("yes").some((e) => e.includes("claudeSkills")));
  // The guard hook of a process with the worker tools is unchanged by the setting.
  assert.match(guardHooks(), /delegate_worker/);
});
