// The agent files' aliases are read into a snapshot, not rebuilt for every request.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULTS, type Config, type Provider } from "../src/config.ts";
import { syncAgentFiles, withAgentAliases } from "../src/agents.ts";

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cr-agents-snap-"));
}
const cfgWith = (providers: Record<string, Provider>, over: Partial<Config> = {}): Config => ({ ...DEFAULTS, providers, routes: {}, direct: [], aliases: {}, ...over });
const agent = (name: string, model: string): string => `---\nname: ${name}\nmodel: ${model}\n---\nbody\n`;

/** Counts the directory listings and file stats the alias lookup does while `run` executes. */
function countFsWork(run: () => void): { readdir: number; stat: number; read: number } {
  const count = { readdir: 0, stat: 0, read: 0 };
  const { readdirSync, statSync, readFileSync } = fs;
  Object.assign(fs, {
    readdirSync: (...args: unknown[]) => { count.readdir++; return (readdirSync as (...a: unknown[]) => unknown)(...args); },
    statSync: (...args: unknown[]) => { count.stat++; return (statSync as (...a: unknown[]) => unknown)(...args); },
    readFileSync: (...args: unknown[]) => { count.read++; return (readFileSync as (...a: unknown[]) => unknown)(...args); },
  });
  try { run(); } finally { Object.assign(fs, { readdirSync, statSync, readFileSync }); }
  return count;
}

test("a second lookup on an unchanged folder and config lists nothing and stats the folder once", () => {
  const dir = tmp();
  for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(dir, `w${i}.md`), agent(`w${i}`, `model-${i}`));
  const cfg = cfgWith({ p: { type: "anthropic-compatible", url: "http://127.0.0.1:9", models: [{ id: "model-0" }] } });
  const first = withAgentAliases(cfg, dir).aliases;
  assert.equal(first.w7, "model-7");
  let again: Record<string, string> = {};
  const work = countFsWork(() => { again = withAgentAliases(cfg, dir).aliases; });
  assert.deepEqual(again, first);
  assert.equal(work.readdir, 0, "the folder is not listed again");
  assert.equal(work.read, 0, "no file is read again");
  assert.ok(work.stat <= 1, `only the folder's own mtime is checked (${work.stat} stats)`);
  fs.rmSync(dir, { recursive: true });
});

/** A folder's mtime on Windows moves in steps of the system clock (about 16 ms): a change made inside the step of the last lookup would not move it. */
const nextClockStep = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));

test("a file added, a sync that writes, and a config change are all seen on the very next lookup", async () => {
  const dir = tmp();
  const cfg = cfgWith({ p: { type: "anthropic-compatible", url: "http://127.0.0.1:9", models: [{ id: "model-a" }] } });
  assert.equal(withAgentAliases(cfg, dir).aliases.late, undefined);
  await nextClockStep();
  fs.writeFileSync(path.join(dir, "late.md"), agent("late", "late-model"));
  assert.equal(withAgentAliases(cfg, dir).aliases.late, "late-model", "a new file in the folder");

  syncAgentFiles(cfg, dir, undefined, { manifestPath: path.join(dir, "m.json") });
  assert.equal(withAgentAliases(cfg, dir).aliases["model-a"], "model-a", "a generated worker, straight after the sync");

  const edited = cfgWith({ p: { type: "anthropic-compatible", url: "http://127.0.0.1:9", models: [{ id: "model-a" }] } }, { aliases: { late: "explicit" } });
  assert.equal(withAgentAliases(edited, dir).aliases.late, "explicit", "an explicit alias still wins, whatever the snapshot");

  await nextClockStep();
  fs.rmSync(path.join(dir, "late.md"));
  assert.equal(withAgentAliases(cfg, dir).aliases.late, undefined, "a removed file");
  fs.rmSync(dir, { recursive: true });
});
