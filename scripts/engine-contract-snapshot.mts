#!/usr/bin/env node
// Regenerates packages/remote/engine-contract.snapshot.json: the reviewed baseline the host compares the
// installed engine declarations against (packages/remote/src/engine-contract.ts, phase-2 design §C.3).
//
// Nothing else writes that file. Run this on purpose, after reading what moved, and commit the result:
//
//   node scripts/engine-contract-snapshot.mts --diff       what the installed declarations changed since the snapshot (writes nothing)
//   node scripts/engine-contract-snapshot.mts --write      replace the snapshot with the installed declarations (the API and the MCP tools)
//   node scripts/engine-contract-snapshot.mts --write-mcp  replace only its `mcp` section (the MCP tools the mod reads), keeping the reviewed API
//
// The consumed API (every `$.noun.method`, hooked event and 'claude-code' import, and every `$.mcp.call` with literal
// names) is read from packages/mod/hooks, so a mod change that starts using more of the engine is recorded by the same run.
// Reads the installed declarations only; nothing is written under ~/.clauderipple.
//   --types <file>      read another declarations file instead of <home>/mod/.claude-plugin/types/claude-code/index.d.ts
//   --mcp-types <file>  read another MCP declarations file instead of <home>/mod/.claude-plugin/types/claude-code-mcp/index.d.ts
//   --home <dir>        the CLAUDERIPPLE_HOME to read (default: $CLAUDERIPPLE_HOME or ~/.clauderipple)

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  SNAPSHOT_FILE, buildMcpContract, buildSnapshot, checkEngineContract, checkMcpContract, engineMcpTypesPath, engineTypesPath, loadSnapshot, mcpReportLine, reportLine,
  scanConsumedApi, scanConsumedMcp, unpinnedMcpTools,
} from "../packages/remote/src/engine-contract.ts";
import type { ContractSnapshot, McpContract, SymbolChange } from "../packages/remote/src/engine-contract.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const option = (name: string): string | undefined => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };
const home = option("--home") ?? process.env.CLAUDERIPPLE_HOME ?? path.join(os.homedir(), ".clauderipple");
const file = option("--types") ?? engineTypesPath(home);
const mcpFile = option("--mcp-types") ?? engineMcpTypesPath(home);

/** Every .ts/.tsx under packages/mod/hooks: the code the engine loads. */
function modSources(): { name: string; text: string }[] {
  const files: { name: string; text: string }[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry.name)) files.push({ name: path.relative(root, full), text: fs.readFileSync(full, "utf8") });
    }
  };
  walk(path.join(root, "packages", "mod", "hooks"));
  return files;
}

const printChanges = (changes: SymbolChange[]): void => {
  for (const change of changes) {
    console.log(`\n${change.severity.toUpperCase()}  ${change.symbol}${change.root ? "  (consumed directly)" : ""}`);
    for (const member of change.added) console.log(`  + ${member}`);
    for (const member of change.removed) console.log(`  - ${member}`);
    for (const { member, before, after } of change.changed) console.log(`  ~ ${member}\n      was ${before}\n      now ${after}`);
  }
};

/** The `mcp` section from the installed MCP declarations, or exit when a tool the mod reads is not in them. */
function mcpSection(): McpContract {
  const contract = buildMcpContract(ts, fs.readFileSync(mcpFile), scanConsumedMcp(ts, modSources()));
  const unpinned = unpinnedMcpTools(contract);
  if (unpinned.length) { console.error(`these MCP tools the mod reads are not in the MCP declarations (connect their server and save the mod first): ${unpinned.join(", ")}`); process.exit(1); }
  return contract;
}

const write = (snapshot: ContractSnapshot): void => {
  fs.writeFileSync(SNAPSHOT_FILE, `${JSON.stringify(snapshot, null, 1)}\n`);
  console.log(`engine-contract: wrote ${path.relative(root, SNAPSHOT_FILE)} (Claude Code ${snapshot.engineVersion ?? "?"}, ${Object.keys(snapshot.symbols).length} symbols, hash ${snapshot.fullHash.slice(0, 12)}; ${snapshot.mcp?.consumes.length ?? 0} MCP tools)`);
};

if (args.includes("--diff")) {
  const snapshot = loadSnapshot();
  const report = await checkEngineContract({ file, snapshot });
  console.log(reportLine(report));
  printChanges(report.changes);
  const mcp = await checkMcpContract({ file: mcpFile, snapshot });
  console.log(`\n${mcpReportLine(mcp)}`);
  printChanges(mcp.changes);
  process.exit(report.status === "not-checked" ? 2 : 0);
} else if (args.includes("--write")) {
  const bytes = fs.readFileSync(file);
  const snapshot = buildSnapshot(ts, bytes, scanConsumedApi(ts, modSources()));
  const absent = Object.entries(snapshot.symbols).filter(([, entry]) => "<absent>" in entry.members).map(([name]) => name);
  if (absent.length) { console.error(`these consumed names are not in the declarations; fix the mod or the file first: ${absent.join(", ")}`); process.exit(1); }
  write({ ...snapshot, mcp: mcpSection() });
} else if (args.includes("--write-mcp")) {
  const snapshot = loadSnapshot();
  if (!snapshot) { console.error("no readable snapshot to add the MCP tools to; run --write"); process.exit(1); }
  write({ ...snapshot, mcp: mcpSection() });
} else {
  console.error("usage: node scripts/engine-contract-snapshot.mts --diff | --write | --write-mcp  [--types <file>] [--mcp-types <file>] [--home <dir>]");
  process.exit(64);
}
