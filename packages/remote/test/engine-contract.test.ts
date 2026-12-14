// The engine-contract check (src/engine-contract.ts): declaration fixtures stand in for the installed
// engine types, so no test reads or writes anything under ~/.clauderipple.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import {
  CONTRACT_SCHEMA, buildSnapshot, checkEngineContract, checkMcpContract, compatibilityOf, engineVersionOf, loadSnapshot, mcpReportLine, parseSnapshot, reportLine, scanConsumedApi,
  scanConsumedMcp, sha256, splitTopLevel, startEngineContractMonitor, unpinnedMcpTools,
} from "../src/engine-contract.ts";
import type { ConsumedApi, ContractReport, ContractSnapshot, McpContractReport } from "../src/engine-contract.ts";

const CONSUMES: ConsumedApi = { calls: ["prompt.submit", "turn.abort"], events: ["turn.step"], types: ["Register"] };

/** A stand-in for the engine's index.d.ts, shaped like the real one (named aliases, per-event maps, a `$` interface). */
const BASE = `// Written by Claude Code 1.0.0.
// Claude Code function hooks: the plugin API's TypeScript declarations.
declare module 'claude-code' {
  /** What the mod hands to $.prompt.submit. */
  export type PromptSubmitArgs = { text: string; mode?: 'plain' | 'plan' };
  export type PromptSubmitResult = { accepted: boolean };
  export type TurnStepTextChunk = { kind: 'text'; text: string };
  export type TurnStepToolChunk = { kind: 'tool'; id: string; name: string };
  export type TurnStepChunk = TurnStepTextChunk | TurnStepToolChunk;
  export type TurnStepInput = { turnId: string; model: string };
  export type TurnStepResult = { stop?: 'end' | 'tool' };
  export interface EngineInterface {
    turn: { abort: (input: { turnId: string }) => Promise<void> };
    prompt: { submit: (input: PromptSubmitArgs) => Promise<PromptSubmitResult> };
    unrelated: { poke: (n: number) => void };
  }
  export type EventOf = { 'turn.step': TurnStepInput };
  export type ResultOf = { 'turn.step': TurnStepResult };
  export type ChunkOf = { 'turn.step': TurnStepChunk };
  export type Register = (on: unknown, options: { dir: string }) => unknown;
}
declare module 'claude-code/testing' {
  export const test: () => void;
}
`;

/** `BASE` with one replacement, which must apply: a fixture that silently did nothing would pass for the wrong reason. */
function variant(...edits: [from: string, to: string][]): string {
  let text = BASE;
  for (const [from, to] of edits) {
    assert.ok(text.includes(from), `fixture edit does not apply: ${from}`);
    text = text.replace(from, to);
  }
  return text;
}

function tmp(t: { after(fn: () => void): void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-contract-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function snapshotOf(text: string): ContractSnapshot {
  return buildSnapshot(ts, Buffer.from(text), CONSUMES);
}

async function check(t: { after(fn: () => void): void }, installed: string | Buffer, baseline: ContractSnapshot | null = snapshotOf(BASE)): Promise<ContractReport> {
  const file = path.join(tmp(t), "index.d.ts");
  fs.writeFileSync(file, installed);
  return checkEngineContract({ file, snapshot: baseline, now: () => 1_000 });
}

const changeOf = (report: ContractReport, symbol: string) => report.changes.find(change => change.symbol === symbol);

test("the installed file the snapshot was made from matches, with nothing to list", async t => {
  const report = await check(t, BASE);
  assert.equal(report.status, "matches");
  assert.equal(report.action, "none");
  assert.equal(report.oldHash, report.newHash);
  assert.equal(report.appVersion, "1.0.0");
  assert.deepEqual(report.changes, []);
  assert.equal(report.severity, undefined);
});

test("the snapshot records the consumed API, not the whole file", () => {
  const snapshot = snapshotOf(BASE);
  assert.equal(snapshot.schema, CONTRACT_SCHEMA);
  assert.equal(snapshot.engineVersion, "1.0.0");
  assert.equal(snapshot.fullHash, sha256(BASE));
  const names = Object.keys(snapshot.symbols);
  for (const name of ["$.prompt.submit", "$.turn.abort", "on:turn.step", "PromptSubmitArgs", "TurnStepChunk", "TurnStepToolChunk", "Register"]) assert.ok(names.includes(name), name);
  assert.ok(!names.some(name => name.includes("unrelated")), "a noun the mod never calls is not part of the contract");
  assert.deepEqual(Object.keys(snapshot.symbols["TurnStepChunk"]!.members).sort(), ["|TurnStepTextChunk", "|TurnStepToolChunk"]);
  assert.equal(snapshot.symbols["PromptSubmitArgs"]!.members["mode"], "?: \"plain\" | \"plan\"");
  assert.equal(snapshot.symbols["PromptSubmitArgs"]!.role, "out", "a type the mod passes to the engine");
  assert.equal(snapshot.symbols["TurnStepInput"]!.role, "in", "a type the engine hands the mod");
});

test("a reformat, reordering and new comments change the hash and nothing the mod consumes: cosmetic", async t => {
  const reflowed = variant(
    ["export type PromptSubmitArgs = { text: string; mode?: 'plain' | 'plan' };", "export type PromptSubmitArgs = {\n    mode?: 'plan' | 'plain'; // reordered\n    /** the text */\n    text: string;\n  };"],
    ["export type TurnStepChunk = TurnStepTextChunk | TurnStepToolChunk;", "export type TurnStepChunk =\n    | TurnStepToolChunk\n    | TurnStepTextChunk;"],
    ["// Written by Claude Code 1.0.0.", "// Written by Claude Code 1.0.1.\n// (a comment the engine added)"],
  );
  const report = await check(t, reflowed);
  assert.equal(report.status, "changed");
  assert.equal(report.severity, "cosmetic");
  assert.equal(report.action, "warn-once");
  assert.notEqual(report.oldHash, report.newHash);
  assert.deepEqual(report.changes, []);
  assert.equal(report.appVersion, "1.0.1");
  assert.equal(report.reviewedAppVersion, "1.0.0");
});

test("an unrelated part of the engine moving is cosmetic for the mod, though the file hash differs", async t => {
  const report = await check(t, variant(["poke: (n: number) => void", "poke: (n: string, extra: boolean) => void"]));
  assert.equal(report.severity, "cosmetic");
  assert.deepEqual(report.changes, []);
});

test("a new member of a consumed union is additive", async t => {
  const report = await check(t, variant(
    ["export type TurnStepChunk = TurnStepTextChunk | TurnStepToolChunk;", "export type TurnStepSpinnerChunk = { kind: 'spinner'; label: string };\n  export type TurnStepChunk = TurnStepTextChunk | TurnStepToolChunk | TurnStepSpinnerChunk;"],
  ));
  assert.equal(report.severity, "additive");
  assert.equal(report.action, "review-soon");
  const chunk = changeOf(report, "TurnStepChunk")!;
  assert.deepEqual(chunk.added, ["|TurnStepSpinnerChunk"]);
  assert.deepEqual(chunk.removed, []);
  assert.ok(report.symbols!.includes("TurnStepChunk"));
  assert.equal(changeOf(report, "on:turn.step"), undefined, "the event names the union; the union's own symbol says what it holds");
});

test("a literal added to a union inside a member is additive, one taken away is breaking", async t => {
  const wider = await check(t, variant(["mode?: 'plain' | 'plan'", "mode?: 'plain' | 'plan' | 'auto'"]));
  assert.equal(wider.severity, "additive");
  assert.deepEqual(changeOf(wider, "PromptSubmitArgs")!.changed.map(change => change.member), ["mode"]);
  const narrower = await check(t, variant(["mode?: 'plain' | 'plan'", "mode?: 'plain'"]));
  assert.equal(narrower.severity, "breaking");
});

test("a new optional member is additive; a new required member is breaking for a type the mod builds, additive for one it reads", async t => {
  assert.equal((await check(t, variant(["mode?: 'plain' | 'plan' };", "mode?: 'plain' | 'plan'; note?: string };"]))).severity, "additive");
  const built = await check(t, variant(["mode?: 'plain' | 'plan' };", "mode?: 'plain' | 'plan'; session: string };"]));
  assert.equal(built.severity, "breaking");
  assert.deepEqual(changeOf(built, "PromptSubmitArgs")!.added, ["session"]);
  const read = await check(t, variant(["{ turnId: string; model: string }", "{ turnId: string; model: string; attempt: number }"]));
  assert.equal(read.severity, "additive");
});

test("optional becoming required is breaking, and says which member", async t => {
  const report = await check(t, variant(["mode?: 'plain' | 'plan' };", "mode: 'plain' | 'plan' };"]));
  assert.equal(report.severity, "breaking");
  assert.equal(report.action, "review");
  assert.deepEqual(changeOf(report, "PromptSubmitArgs")!.changed, [{ member: "mode", before: "?: \"plain\" | \"plan\"", after: ": \"plain\" | \"plan\"" }]);
});

test("a removed member and a renamed one in a consumed type are breaking", async t => {
  const removed = await check(t, variant(["{ kind: 'tool'; id: string; name: string }", "{ kind: 'tool'; id: string }"]));
  assert.equal(removed.severity, "breaking");
  assert.deepEqual(changeOf(removed, "TurnStepToolChunk")!.removed, ["name"]);
  const renamed = await check(t, variant(["{ kind: 'text'; text: string }", "{ kind: 'text'; content: string }"]));
  assert.equal(renamed.severity, "breaking");
  const text = changeOf(renamed, "TurnStepTextChunk")!;
  assert.deepEqual([text.removed, text.added], [["text"], ["content"]]);
});

test("a signature the mod calls changing, and a call that is gone, are breaking", async t => {
  const changed = await check(t, variant(["abort: (input: { turnId: string }) => Promise<void>", "abort: (input: { turnId: string; reason: string }) => Promise<void>"]));
  assert.equal(changed.severity, "breaking");
  assert.deepEqual(changeOf(changed, "$.turn.abort")!.changed.map(change => change.member), ["()"]);
  const gone = await check(t, variant(["abort: (input: { turnId: string }) => Promise<void>", "abort2: () => void"]));
  assert.equal(gone.severity, "breaking");
  assert.ok(changeOf(gone, "$.turn.abort")!.root);
});

test("the worst change decides the severity, and a report lists the breaking symbols first", async t => {
  const report = await check(t, variant(
    ["{ kind: 'tool'; id: string; name: string }", "{ kind: 'tool'; id: string }"],
    ["mode?: 'plain' | 'plan' };", "mode?: 'plain' | 'plan'; note?: string };"],
  ));
  assert.equal(report.severity, "breaking");
  assert.equal(report.changes[0]!.severity, "breaking");
  assert.ok(report.symbols!.indexOf("TurnStepToolChunk") < report.symbols!.indexOf("PromptSubmitArgs"));
});

test("a missing file and an unreadable one are not checked, and carry no hash they could not have", async t => {
  const dir = tmp(t);
  const missing = await checkEngineContract({ file: path.join(dir, "absent.d.ts"), snapshot: snapshotOf(BASE) });
  assert.equal(missing.status, "not-checked");
  assert.equal(missing.reason, "missing");
  assert.equal(missing.newHash, undefined);
  assert.equal(missing.severity, undefined);
  const folder = path.join(dir, "folder");
  fs.mkdirSync(folder);
  const unreadable = await checkEngineContract({ file: folder, snapshot: snapshotOf(BASE) });
  assert.equal(unreadable.status, "not-checked");
  assert.equal(unreadable.reason, "unreadable");
});

test("a half-written file is not checked, however much of it is there", async t => {
  const cut = BASE.indexOf("export type TurnStepToolChunk") + 20;
  for (const length of [0, 40, cut, BASE.indexOf("declare module 'claude-code/testing'") - 8]) {
    const report = await check(t, BASE.slice(0, length));
    assert.equal(report.status, "not-checked", `first ${length} characters`);
    assert.ok(report.reason === "partial", `first ${length} characters: ${report.reason}`);
    assert.equal(report.action, "recheck");
    assert.equal(report.severity, undefined);
  }
  const noModule = await check(t, "// Written by Claude Code 9.9.9.\nexport {};\n");
  assert.equal(noModule.reason, "partial", "a complete file with no 'claude-code' module is not one this check can read");
});

test("without the compiler the file is still hashed, and the answer is that nothing was checked", async t => {
  const file = path.join(tmp(t), "index.d.ts");
  fs.writeFileSync(file, variant(["// Written by Claude Code 1.0.0.", "// Written by Claude Code 1.0.2."]));
  const report = await checkEngineContract({ file, snapshot: snapshotOf(BASE), compiler: async () => null });
  assert.equal(report.status, "not-checked");
  assert.equal(report.reason, "compiler-unavailable");
  assert.equal(report.appVersion, "1.0.2");
  assert.notEqual(report.oldHash, report.newHash);
  // An identical file needs no compiler at all.
  fs.writeFileSync(file, BASE);
  assert.equal((await checkEngineContract({ file, snapshot: snapshotOf(BASE), compiler: async () => null })).status, "matches");
});

test("no readable snapshot means not checked, not a guess", async t => {
  const report = await check(t, BASE, null);
  assert.equal(report.status, "not-checked");
  assert.equal(report.reason, "snapshot-unavailable");
  assert.equal(parseSnapshot("{not json"), null);
  assert.equal(parseSnapshot(JSON.stringify({ schema: 99 })), null);
  assert.equal(loadSnapshot(path.join(os.tmpdir(), "no-such-snapshot.json")), null);
});

test("a report and its summary carry no path, no home and no file text", async t => {
  const dir = tmp(t);
  const file = path.join(dir, "index.d.ts");
  fs.writeFileSync(file, variant(["{ kind: 'tool'; id: string; name: string }", "{ kind: 'tool'; id: string }"]));
  const report = await checkEngineContract({ file, snapshot: snapshotOf(BASE) });
  const text = JSON.stringify(report);
  assert.ok(!text.includes(dir) && !text.includes(os.homedir()) && !text.includes("Written by Claude Code 1.0.0.\n"), "no path or header line");
  assert.ok(!/\/Users\/|\\Users\\/.test(text));
  assert.ok(reportLine(report).includes("breaking"));
});

test("engineVersionOf reads only a first-line header", () => {
  assert.equal(engineVersionOf("// Written by Claude Code 2.1.335.\n// x"), "2.1.335");
  assert.equal(engineVersionOf("// x\n// Written by Claude Code 2.1.335."), null);
  assert.equal(engineVersionOf(""), null);
});

test("splitTopLevel keeps generics and objects whole", () => {
  assert.deepEqual(splitTopLevel("A | B<C | D> | { x: 1 | 2 } | (E | F)[]", " | "), ["A", "B<C | D>", "{ x: 1 | 2 }", "(E | F)[]"]);
});

// ---- the monitor -------------------------------------------------------------------------------

async function until(condition: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) assert.fail("condition not met in time");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test("the monitor checks at start, stores and logs one diagnostic per hash pair, and answers a rewrite of the file once", async t => {
  const dir = tmp(t);
  const typesDir = path.join(dir, "types");
  fs.mkdirSync(typesDir);
  const file = path.join(typesDir, "index.d.ts");
  fs.writeFileSync(file, BASE);
  const snapshotFile = path.join(dir, "snapshot.json");
  const snapshot = snapshotOf(BASE);
  fs.writeFileSync(snapshotFile, JSON.stringify(snapshot));
  const lines: string[] = [];
  const reports: { status: string; severity?: string | undefined; newHash?: string | undefined }[] = [];
  const monitor = startEngineContractMonitor({
    file, dir: path.join(dir, "engine-compat"), snapshot, log: line => lines.push(line), onReport: info => reports.push(info),
    debounceMs: 20, retryMs: [20, 20, 20], pollMs: 60_000,
  });
  t.after(() => monitor.stop());
  await until(() => reports.length === 1);
  assert.equal(reports[0]!.status, "matches");
  assert.deepEqual(lines, ["[engine contract] matches the reviewed snapshot Claude Code 1.0.0"]);
  assert.equal(fs.existsSync(path.join(dir, "engine-compat")), false, "a match stores nothing");

  // The engine rewrites the file in two steps; the half-written state is never reported.
  const next = variant(["{ kind: 'tool'; id: string; name: string }", "{ kind: 'tool'; id: string }"]);
  fs.writeFileSync(file, next.slice(0, next.length >> 1));
  await new Promise(resolve => setTimeout(resolve, 30));
  fs.writeFileSync(file, next);
  await until(() => reports.some(report => report.status === "changed"));
  const changed = reports.filter(report => report.status === "changed");
  assert.equal(changed.length, 1);
  assert.equal(changed[0]!.severity, "breaking");
  assert.ok(!reports.some(report => report.status === "not-checked"), "a partial write that completes is not reported as a failure");
  const stored = fs.readdirSync(path.join(dir, "engine-compat"));
  assert.equal(stored.length, 1);
  assert.match(stored[0]!, /^[0-9a-f]{12}-[0-9a-f]{12}\.json$/);
  const diagnostic = JSON.parse(fs.readFileSync(path.join(dir, "engine-compat", stored[0]!), "utf8")) as ContractReport;
  assert.equal(diagnostic.severity, "breaking");
  assert.ok(diagnostic.changes.some(change => change.symbol === "TurnStepToolChunk"));
  assert.ok(!JSON.stringify(diagnostic).includes(dir), "the stored diagnostic names no path");
  assert.equal(lines.length, 2);
  assert.match(lines[1]!, /breaking change Claude Code 1\.0\.0: [0-9a-f]{12} -> [0-9a-f]{12}; TurnStepToolChunk/);

  // The same bytes rewritten: same pair, so no second line and no second file.
  fs.writeFileSync(file, next);
  await new Promise(resolve => setTimeout(resolve, 150));
  await monitor.check();
  assert.equal(lines.length, 2);
  assert.equal(fs.readdirSync(path.join(dir, "engine-compat")).length, 1);

  // The snapshot is only read. Nothing in this module writes it.
  assert.equal(fs.readFileSync(snapshotFile, "utf8"), JSON.stringify(snapshot));
});

test("a file that stays half-written is reported once as not checked, after bounded retries", async t => {
  const dir = tmp(t);
  const file = path.join(dir, "index.d.ts");
  fs.writeFileSync(file, BASE.slice(0, 200));
  const lines: string[] = [];
  const reports: { status: string; reason?: string | undefined }[] = [];
  const monitor = startEngineContractMonitor({
    file, dir: path.join(dir, "out"), snapshot: snapshotOf(BASE), log: line => lines.push(line), onReport: info => reports.push(info),
    debounceMs: 10, retryMs: [10, 10], pollMs: 60_000,
  });
  t.after(() => monitor.stop());
  await until(() => reports.length === 1);
  assert.equal(reports[0]!.status, "not-checked");
  assert.equal(reports[0]!.reason, "partial");
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /not checked \(partial\)/);
  assert.equal(fs.existsSync(path.join(dir, "out")), false, "no hash pair worth keeping");
});

// ---- the committed snapshot --------------------------------------------------------------------

test("the committed snapshot parses and covers everything the mod's source consumes", () => {
  const snapshot = loadSnapshot();
  assert.ok(snapshot, "packages/remote/engine-contract.snapshot.json is readable");
  assert.match(snapshot.fullHash, /^[0-9a-f]{64}$/);
  const hooks = path.resolve(import.meta.dirname, "..", "..", "mod", "hooks");
  const files: { name: string; text: string }[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry.name)) files.push({ name: full, text: fs.readFileSync(full, "utf8") });
    }
  };
  walk(hooks);
  const used = scanConsumedApi(ts, files);
  const missing = {
    calls: used.calls.filter(name => !snapshot.consumes.calls.includes(name)),
    events: used.events.filter(name => !snapshot.consumes.events.includes(name)),
    types: used.types.filter(name => !snapshot.consumes.types.includes(name)),
  };
  assert.deepEqual(missing, { calls: [], events: [], types: [] },
    "the mod uses engine API the snapshot does not record: review it, then run node scripts/engine-contract-snapshot.mts --write");
  for (const [name, entry] of Object.entries(snapshot.symbols)) assert.ok(!("<absent>" in entry.members), `${name} is not in the engine's declarations`);
  assert.ok(snapshot.symbols["on:turn.step"], "the stream the mod rewrites is part of the contract");
});

// ---- the MCP tools the mod reads ---------------------------------------------------------------

const MCP_TOOLS = ["mcp__ccd_session_mgmt__get_session", "mcp__ccd_session_mgmt__list_sessions", "mcp__ccd_sidebar__list_sections"];
/** A stand-in for the engine's claude-code-mcp/index.d.ts: inputs only, the answers' shape in the descriptions. */
const MCP_BASE = `// The inputs of the MCP tools the session had connected when this mod
// was last saved, from each server's tools/list inputSchema.
export {}
declare module 'claude-code' {
  interface McpToolInputs {
    /** A tool of a server the mod never reads. */
    "mcp__other__poke": {
      n?: number
    }
    /** Get one session by id, or "self". */
    mcp__ccd_session_mgmt__get_session: {
      /** The sessionId, or the literal string "self". */
      session_id: string
    }
    /** List the user's other sessions. Returns a JSON array; \`group\` is {id, name} or null, omitted while unknown. */
    mcp__ccd_session_mgmt__list_sessions: {
      /** Include archived sessions. */
      include_archived?: boolean
      /** Max sessions to return. In a row, \`state\` is needs_input, failed, working, unread or idle. */
      limit?: number
      group?: string
    }
    /** List the sidebar's sections. Fails while no app window is open. */
    mcp__ccd_sidebar__list_sections: {}
  }
}
`;

function mcpVariant(...edits: [from: string, to: string][]): string {
  let text = MCP_BASE;
  for (const [from, to] of edits) {
    assert.ok(text.includes(from), `fixture edit does not apply: ${from}`);
    text = text.replace(from, to);
  }
  return text;
}

function mcpSnapshot(text = MCP_BASE): ContractSnapshot {
  return buildSnapshot(ts, Buffer.from(BASE), CONSUMES, { bytes: Buffer.from(text), consumes: MCP_TOOLS });
}

async function checkMcp(t: { after(fn: () => void): void }, installed: string, baseline: ContractSnapshot | null = mcpSnapshot()): Promise<McpContractReport> {
  const file = path.join(tmp(t), "index.d.ts");
  fs.writeFileSync(file, installed);
  return checkMcpContract({ file, snapshot: baseline, now: () => 1_000 });
}

test("the MCP tools the mod reads are pinned by their inputs and their descriptions, nothing else of the file", () => {
  const contract = mcpSnapshot().mcp!;
  assert.deepEqual(contract.consumes, MCP_TOOLS);
  assert.deepEqual(Object.keys(contract.symbols), MCP_TOOLS, "a server the mod never reads is not part of the contract");
  const list = contract.symbols["mcp__ccd_session_mgmt__list_sessions"]!;
  assert.equal(list.role, "out", "inputs are what the mod builds");
  assert.equal(list.members["limit"], "?: number");
  assert.equal(list.members["group"], "?: string");
  assert.match(list.members["doc"]!, /^List the user's other sessions\. Returns a JSON array/);
  assert.match(list.members["doc:limit"]!, /`state` is needs_input, failed, working, unread or idle/);
  assert.deepEqual(contract.symbols["mcp__ccd_sidebar__list_sections"]!.members, { doc: "List the sidebar's sections. Fails while no app window is open." });
  assert.deepEqual(unpinnedMcpTools(contract), []);
});

test("the same MCP tools however the file is laid out, and beside other servers, match", async t => {
  const report = await checkMcp(t, mcpVariant(
    ["    /** A tool of a server the mod never reads. */", "    /** A server connected since. */\n    \"mcp__new__thing\": { x: string }\n    /** A tool of a server the mod never reads. */"],
    ["      /** Include archived sessions. */", "      group?: string\n      /** Include archived sessions. */"],
    ["      limit?: number\n      group?: string\n", "      limit?: number\n"],
    ["/** Include archived sessions. */", "/**\n       * Include archived\n       * sessions.\n       */"],
  ));
  assert.equal(report.status, "matches");
  assert.equal(report.action, "none");
  assert.deepEqual(report.changes, []);
  assert.equal(mcpReportLine(report), "[engine contract] MCP tools match the reviewed snapshot");
});

test("a reworded description asks for a review soon: what the app answers is stated only there", async t => {
  const report = await checkMcp(t, mcpVariant(["`state` is needs_input, failed, working, unread or idle", "`state` is needs_input, failed, working, unread, idle or snoozed"]));
  assert.equal(report.status, "changed");
  assert.equal(report.severity, "additive");
  assert.equal(report.action, "review-soon");
  assert.deepEqual(report.changes.map(change => [change.symbol, change.changed.map(c => c.member)]), [["mcp__ccd_session_mgmt__list_sessions", ["doc:limit"]]]);
  assert.match(mcpReportLine(report), /MCP tools: additive change; mcp__ccd_session_mgmt__list_sessions/);
});

test("an input taken away or made required, and a tool its server no longer declares, are breaking", async t => {
  const removed = await checkMcp(t, mcpVariant(["      /** Include archived sessions. */\n      include_archived?: boolean\n", ""]));
  assert.equal(removed.severity, "breaking");
  assert.deepEqual(removed.changes[0]!.removed, ["doc:include_archived", "include_archived"]);
  const required = await checkMcp(t, mcpVariant(["      limit?: number", "      limit: number"]));
  assert.equal(required.severity, "breaking");
  assert.equal(required.action, "review");
  const gone = await checkMcp(t, mcpVariant(["    mcp__ccd_sidebar__list_sections: {}", "    mcp__ccd_sidebar__list_groups: {}"]));
  assert.equal(gone.severity, "breaking");
  assert.deepEqual(gone.changes.map(change => [change.symbol, change.removed]), [["mcp__ccd_sidebar__list_sections", ["(symbol)"]]]);
  const added = await checkMcp(t, mcpVariant(["      group?: string\n", "      group?: string\n      cursor?: string\n"]));
  assert.equal(added.severity, "additive", "a new optional input is no change to what the mod sends");
});

test("a server that was not connected when the file was written is not checked, and is no removal", async t => {
  const noSidebar = mcpVariant(["    /** List the sidebar's sections. Fails while no app window is open. */\n    mcp__ccd_sidebar__list_sections: {}\n", ""]);
  const partial = await checkMcp(t, noSidebar);
  assert.equal(partial.status, "matches");
  assert.deepEqual(partial.absent, ["mcp__ccd_sidebar__list_sections"]);
  const none = await checkMcp(t, "export {}\ndeclare module 'claude-code' {\n  interface McpToolInputs {\n    \"mcp__other__poke\": { n?: number }\n  }\n}\n");
  assert.equal(none.status, "not-checked");
  assert.equal(none.reason, "server-absent");
  assert.equal(none.action, "none");
});

test("the MCP check is not checked without its file, its compiler, a whole file or a reviewed section", async t => {
  const dir = tmp(t);
  assert.equal((await checkMcpContract({ file: path.join(dir, "absent.d.ts"), snapshot: mcpSnapshot() })).reason, "missing");
  const file = path.join(dir, "index.d.ts");
  fs.writeFileSync(file, MCP_BASE);
  assert.equal((await checkMcpContract({ file, snapshot: mcpSnapshot(), compiler: async () => null })).reason, "compiler-unavailable");
  assert.equal((await checkMcpContract({ file, snapshot: snapshotOf(BASE) })).reason, "snapshot-unavailable", "a snapshot from before the MCP tools were pinned");
  const half = await checkMcp(t, MCP_BASE.slice(0, MCP_BASE.indexOf("limit?: number")));
  assert.equal(half.reason, "partial");
  assert.equal(half.action, "recheck");
});

test("a malformed MCP section leaves the reviewed API standing; the tools are then not checked", () => {
  const snapshot = mcpSnapshot();
  const parsed = parseSnapshot(JSON.stringify({ ...snapshot, mcp: { consumes: "x" } }));
  assert.ok(parsed);
  assert.equal(parsed.mcp, undefined);
  assert.equal(parsed.fullHash, snapshot.fullHash);
  assert.deepEqual(parseSnapshot(JSON.stringify(snapshot))!.mcp, snapshot.mcp);
});

test("the monitor checks the MCP tools beside the API, logs them once, and a phone's summary carries none of it", async t => {
  const dir = tmp(t);
  const file = path.join(dir, "core", "index.d.ts");
  const mcpFile = path.join(dir, "mcp", "index.d.ts");
  fs.mkdirSync(path.dirname(file));
  fs.mkdirSync(path.dirname(mcpFile));
  fs.writeFileSync(file, BASE);
  fs.writeFileSync(mcpFile, MCP_BASE);
  const lines: string[] = [];
  const reports: object[] = [];
  const monitor = startEngineContractMonitor({
    file, mcpFile, dir: path.join(dir, "out"), snapshot: mcpSnapshot(), log: line => lines.push(line), onReport: info => reports.push(info),
    debounceMs: 20, retryMs: [20, 20], pollMs: 60_000,
  });
  t.after(() => monitor.stop());
  await until(() => reports.length === 1);
  assert.deepEqual(lines, ["[engine contract] matches the reviewed snapshot Claude Code 1.0.0", "[engine contract] MCP tools match the reviewed snapshot"]);
  assert.equal(monitor.current()!.mcp!.status, "matches");
  assert.ok(!("mcp" in reports[0]!), "the phone's engineCompatibility is the API's alone, as before");
  assert.ok(!("mcp" in compatibilityOf(monitor.current()!)));
  fs.writeFileSync(mcpFile, mcpVariant(["      limit?: number", "      limit: number"]));
  await until(() => lines.length === 3);
  assert.match(lines[2]!, /^\[engine contract\] MCP tools: breaking change; mcp__ccd_session_mgmt__list_sessions$/);
  await monitor.check();
  assert.equal(lines.length, 3, "the same outcome is not logged again");
});

test("the committed snapshot pins every MCP tool whose answer the mod reads", () => {
  const mcp = loadSnapshot()?.mcp;
  assert.ok(mcp, "packages/remote/engine-contract.snapshot.json has an mcp section");
  const hooks = path.resolve(import.meta.dirname, "..", "..", "mod", "hooks");
  const files = fs.readdirSync(hooks, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile() && /\.tsx?$/.test(entry.name))
    .map(entry => ({ name: entry.name, text: fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8") }));
  const used = scanConsumedMcp(ts, files);
  for (const tool of ["mcp__ccd_session_mgmt__get_session", "mcp__ccd_session_mgmt__list_sessions", "mcp__ccd_sidebar__list_sections"]) assert.ok(used.includes(tool), tool);
  assert.deepEqual(used.filter(tool => !mcp.consumes.includes(tool)), [],
    "the mod reads MCP tools the snapshot does not pin: review them, then run node scripts/engine-contract-snapshot.mts --write-mcp");
  assert.deepEqual(unpinnedMcpTools(mcp), []);
});

test("scanConsumedMcp takes literal server and tool names only", () => {
  assert.deepEqual(scanConsumedMcp(ts, [{ name: "a.ts", text: `
const tool = 'x'
await $.mcp.call('ccd_session_mgmt', 'get_session', { session_id: 'self' })
await $.mcp.call("claude.ai Gmail", \`create_draft\`, {})
await $.mcp.call('ccd_session_mgmt', \`set_session_\${tool}\`, {})
await other.mcp.call('a', 'b')
// $.mcp.call('ccd_sidebar', 'list_sections')
` }]), ["mcp__ccd_session_mgmt__get_session", "mcp__claude_ai_Gmail__create_draft"]);
});

test("scanConsumedApi reads syntax: comments and strings do not count, aliases of $ are not guessed", () => {
  const used = scanConsumedApi(ts, [{ name: "a.ts", text: `import type { Register, On as Hook } from 'claude-code'
import { atom } from 'claude-code'
import { other } from './other'
// $.fake.call in a comment, and on('fake.event')
const s = "$.string.call"
export const register: Register = on => {
  on('turn.step', async function* ($, e, next) { await $.turn.abort({ turnId: e.turnId }); $.session.cwd(); })
  on('ui.render', { component: 'Pane' }, async ($) => { $.ui.toast('x') })
}` }]);
  assert.deepEqual(used, { calls: ["session.cwd", "turn.abort", "ui.toast"], events: ["turn.step", "ui.render"], types: ["On", "Register", "atom"] });
});
