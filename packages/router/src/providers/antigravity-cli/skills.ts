// The person's Claude skills for the Antigravity agent (ARCHITECTURE §4d-iii "Claude skills").
//
// Claude Code lists the skills it knows in its own system and environment text, which the router does
// not pass to agy (nothing of Claude Code's goes to agy). agy has skills of its own — `SKILL.md` with
// `name` and `description` frontmatter, found under a workspace folder's `.agents/skills/<name>/`, with
// only their names and descriptions in its prompt and the body read when it decides to use one
// (progressive disclosure, agy 1.5.28) — and the skill files are the person's own text. So the router
// keeps one folder of its own per working directory, `<folder>/.agents/skills/<name>/`, one per skill,
// and starts agy with `--add-dir <folder>`. Nothing of the person's is written (not their project, not
// `~/.gemini`).
//
// Measured 2026-12-11 (agy 1.5.28, real runs through `AgySession`): a `.agents/skills/<name>/SKILL.md`
// under an `--add-dir` folder is listed and used. A `.agents/skills.json` naming other directories, in
// that folder or in the working directory, was not read (nothing it named was listed). A symbolic link
// to a skill folder, or to its `SKILL.md`, is listed only when it resolves inside the workspace
// (the working directory or an added folder): one into the working directory was listed, one outside it
// (`~/.claude/skills/…`) was not. Links to a skill's `scripts/` etc. worked (a skill read its
// `scripts/data.txt` and ran its `scripts/run.sh`), but a linked directory is live: a `.env` or a key
// put there later was readable through it until the next sync (red-team round 2). So each skill is a
// real folder in the router's folder holding a copy of its files, judged file by file as they are
// copied, with their permission bits (`scripts/run.sh` stays executable), and made again only when the
// skill changed. agy already reads `~/.agents/skills` and `~/.gemini/config/skills` on its own, not
// `~/.claude/skills` or a project's `.claude/skills`.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { secretFile, secretPath } from "./deliverables.ts";

export type SkillSource = "project" | "personal" | "plugin";

/** One skill the router offers agy: the name agy lists it by, its folder, and where it comes from. */
export type ClaudeSkill = { name: string; dir: string; source: SkillSource };

export type SkillCollection = { skills: ClaudeSkill[]; /** Folders agy would drop (no usable frontmatter) or the person hid from the model. */ skipped: number };

/** Bytes of a `SKILL.md` read for its frontmatter. */
const HEAD_BYTES = 8192;
/** Folders kept untouched this long are removed when another one is written. */
const STALE_MS = 30 * 24 * 3600_000;

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * A YAML frontmatter scalar as written after `key:`: a quoted one is the text inside its quotes
 * (anything after the closing quote, a comment included, is dropped), a plain one ends at a ` #`
 * comment (`disable-model-invocation: true # manual only` is `true`).
 */
function scalar(raw: string): string {
  const v = raw.trim();
  const quote = v[0];
  if (quote === '"' || quote === "'") {
    let out = "";
    for (let i = 1; i < v.length; i++) {
      const c = v[i]!;
      if (quote === '"' && c === "\\" && i + 1 < v.length) { out += v[++i]; continue; }
      if (c === quote) {
        if (quote === "'" && v[i + 1] === "'") { out += "'"; i++; continue; }
        return out;
      }
      out += c;
    }
    return v.slice(1);
  }
  const comment = v.search(/(^|[ \t])#/);
  return (comment < 0 ? v : v.slice(0, comment)).trim();
}

/**
 * What agy needs of a `SKILL.md` (it drops one without frontmatter, `name` or `description`), plus the
 * line that hides a skill from the model. Undefined when agy would drop it.
 */
export function skillFrontmatter(file: string): { name: string; modelHidden: boolean } | undefined {
  let head: string;
  try {
    const fd = fs.openSync(file, "r");
    try {
      const buffer = Buffer.alloc(HEAD_BYTES);
      head = buffer.subarray(0, fs.readSync(fd, buffer, 0, HEAD_BYTES, 0)).toString("utf8");
    } finally { fs.closeSync(fd); }
  } catch { return undefined; }
  const lines = head.replace(/^﻿/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return undefined;
  const end = lines.indexOf("---", 1);
  const block = end < 0 ? lines.slice(1) : lines.slice(1, end);
  let name = "";
  let description = false;
  let modelHidden = false;
  block.forEach((line, i) => {
    // A key may be quoted (`"disable-model-invocation": true`), as YAML allows.
    const m = /^(?:"([A-Za-z][A-Za-z0-9_-]*)"|'([A-Za-z][A-Za-z0-9_-]*)'|([A-Za-z][A-Za-z0-9_-]*))[ \t]*:[ \t]*(.*)$/.exec(line);
    if (!m) return;
    const key = m[1] ?? m[2] ?? m[3];
    const value = scalar(m[4]!);
    if (key === "name") name = value;
    else if (key === "description") {
      // A block scalar (`>-`, `|`) has its text on the indented lines after it.
      description = /^[>|][+-]?\d*$/.test(value) && !/^["']/.test(m[4]!.trim()) ? /^[ \t]+\S/.test(block[i + 1] ?? "") : value !== "";
    } else if (key === "disable-model-invocation") modelHidden = /^true$/i.test(value);
  });
  // The name is also the link's file name: nothing that leaves the folder or hides it.
  if (!name || !description || name.length > 100 || /[\\/\0]/.test(name) || name.startsWith(".")) return undefined;
  return { name, modelHidden };
}

/** Skill folders under `dir` (one level: `<dir>/<folder>/SKILL.md`), in name order. */
function skillFolders(dir: string): string[] {
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter((n) => !n.startsWith(".")).sort().map((n) => path.join(dir, n)).filter((p) => {
    try { return fs.statSync(path.join(p, "SKILL.md")).isFile(); } catch { return false; }
  });
}

/** `cwd` and its parents up to the repository root (the nearest folder holding `.git`); `cwd` alone with none. */
function projectRoots(cwd: string): string[] {
  const chain: string[] = [];
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    chain.push(dir);
    if (fs.existsSync(path.join(dir, ".git"))) return chain;
    if (path.dirname(dir) === dir) return [chain[0]!];
  }
}

function within(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * The skills agy is offered for a session in `cwd`: the project's `.claude/skills/*` (the working
 * directory and its parents up to the repository root, nearest first), the person's `~/.claude/skills/*`
 * and the skills of the enabled plugins, deduplicated by the name agy lists them by (project, then
 * personal, then plugin). A skill the person turned off in Claude Code (`skillOverrides` "off" or
 * "user-invocable-only", or `disable-model-invocation`) is left out: agy only has the model to use it.
 * `claudeDir` is Claude Code's config folder (`~/.claude`, or `CLAUDE_CONFIG_DIR`).
 */
export function collectClaudeSkills(cwd: string, claudeDir: string): SkillCollection {
  const roots = projectRoots(cwd);
  // Settings, lowest precedence first: the person's, then each project folder's, then its local file.
  const layers = [readJson(path.join(claudeDir, "settings.json")),
    ...[...roots].reverse().flatMap((root) => [readJson(path.join(root, ".claude", "settings.json")), readJson(path.join(root, ".claude", "settings.local.json"))])];
  const merged = (key: string): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const layer of layers) Object.assign(out, object(layer?.[key]) ?? {});
    return out;
  };
  const overrides = merged("skillOverrides");
  const enabledPlugins = merged("enabledPlugins");
  const found = new Map<string, ClaudeSkill>();
  let skipped = 0;
  const take = (dirs: string[], source: SkillSource, plugin?: string): void => {
    for (const dir of dirs) {
      const front = skillFrontmatter(path.join(dir, "SKILL.md"));
      if (!front) { skipped++; continue; }
      const hidden = [front.name, plugin ? `${plugin}:${front.name}` : ""].some((key) => key && (overrides[key] === "off" || overrides[key] === "user-invocable-only"));
      if (hidden || front.modelHidden) { skipped++; continue; }
      if (!found.has(front.name)) found.set(front.name, { name: front.name, dir, source });
    }
  };
  for (const root of roots) take(skillFolders(path.join(root, ".claude", "skills")), "project");
  take(skillFolders(path.join(claudeDir, "skills")), "personal");
  const installed = object(readJson(path.join(claudeDir, "plugins", "installed_plugins.json"))?.plugins) ?? {};
  for (const [id, entries] of Object.entries(installed)) {
    if (enabledPlugins[id] !== true || !Array.isArray(entries)) continue;
    // A project-scoped install counts in that project only.
    const entry = entries.map(object).find((e) => e && typeof e.installPath === "string" && (typeof e.projectPath !== "string" || within(e.projectPath, path.resolve(cwd))));
    if (!entry) continue;
    const base = entry.installPath as string;
    const manifest = readJson(path.join(base, ".claude-plugin", "plugin.json"));
    const extra = (typeof manifest?.skills === "string" ? [manifest.skills] : Array.isArray(manifest?.skills) ? manifest.skills : [])
      .filter((p): p is string => typeof p === "string").map((p) => path.resolve(base, p)).filter((p) => within(base, p));
    const dirs = [path.join(base, "skills"), ...extra].flatMap((p) => fs.existsSync(path.join(p, "SKILL.md")) ? [p] : skillFolders(p));
    take(dirs, "plugin", id.split("@")[0]);
  }
  return { skills: [...found.values()], skipped };
}

/** The router's folder for one working directory under `root`. */
export function skillsFolder(root: string, cwd: string): string {
  return path.join(root, crypto.createHash("sha256").update(path.resolve(cwd)).digest("hex").slice(0, 16));
}

/** Remove a folder of the router's, links included (a link is unlinked, never followed). */
function removeTree(dir: string): void {
  // The root itself may have been swapped for a link (agy writes in its workspace, red-team round 3,
  // 2026-12-11): unlink it, never list or empty what it points to.
  let stat: fs.Stats;
  try { stat = fs.lstatSync(dir); } catch { return; }
  if (!stat.isDirectory()) { fs.rmSync(dir, { force: true }); return; }
  let entries: fs.Dirent[] = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { /* gone */ }
  for (const entry of entries) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) removeTree(p);
    else fs.rmSync(p, { force: true });
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * What of one skill's folder is copied (red-team round 2, 2026-12-11): at most this many entries are
 * looked at, and at most this many bytes of files are copied, counted while walking, so a big tree (a
 * `node_modules`, a data folder) is stopped at, never read through. A skill over either cap is offered
 * with its `SKILL.md` alone (its description and instructions are what agy lists and reads first), not
 * left out and not partly copied.
 */
export const SKILL_ENTRIES_MAX = 2000;
export const SKILL_BYTES_MAX = 20 * 1024 * 1024;
/** Deepest folder level walked. */
const DEPTH_MAX = 32;

/** The deliverables' secret rules (`secretPath`, `secretFile`), against the home folder as given and as it resolves (a real path is checked). */
function secretIn(p: string, homes: readonly string[]): boolean {
  return homes.some((home) => secretPath(p, home));
}
function secretFileIn(real: string, homes: readonly string[]): boolean {
  return secretIn(real, homes) || secretFile(real, homes[0]);
}

function realOf(p: string): string | undefined {
  try { return fs.realpathSync.native(p); } catch { return undefined; }
}

/** `real` is strictly inside `boundary` (both real paths). */
function inside(boundary: string, real: string): boolean {
  return real !== boundary && within(boundary, real);
}

/** One entry of a skill's folder to copy: its path inside the skill, its real path, and what a change shows in. */
type SkillItem = { rel: string; real: string; dir: boolean; size: number; mtimeMs: number; mode: number };

/**
 * What of the real folder `boundary` is to be copied (the skill's own, `SKILL.md` apart): every entry
 * that stays inside it (a link is followed, and its real target must be inside `boundary`; a link out
 * of it, a dangling one and a link cycle are skipped), is no dot entry and no secret place, file name
 * or key (`secretPath`, the deliverables' rules, nothing of a second list). Files are judged one by one
 * (a secret file is left out, its folder's other files are not). The caps (`SKILL_ENTRIES_MAX`,
 * `SKILL_BYTES_MAX`) are checked as each entry is read, from an open directory handle, so a huge
 * directory is stopped at and never listed whole: `over` is then true and `items` empty. Files are
 * judged by content (`secretFile`'s key sniff) only at copy time (`copySkill`).
 */
function walkSkill(boundary: string, homes: readonly string[]): { items: SkillItem[]; over: boolean } {
  const items: SkillItem[] = [];
  let entries = 0;
  let bytes = 0;
  let over = false;
  const visit = (real: string, rel: string, ancestors: readonly string[]): void => {
    let dir: fs.Dir;
    try { dir = fs.opendirSync(real); } catch { return; }
    try {
      for (let entry = dir.readSync(); entry && !over; entry = dir.readSync()) {
        if (++entries > SKILL_ENTRIES_MAX) { over = true; return; }
        const name = entry.name;
        if (name.startsWith(".") || (rel === "" && name === "SKILL.md")) continue;
        const p = path.join(real, name);
        if (secretIn(p, homes)) continue;
        let target = p;
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(p);
          if (stat.isSymbolicLink()) {
            const resolved = realOf(p);
            if (!resolved || !inside(boundary, resolved) || secretIn(resolved, homes)) continue;
            target = resolved;
            stat = fs.statSync(resolved);
          }
        } catch { continue; }
        const at = rel ? `${rel}/${name}` : name;
        if (stat.isDirectory()) {
          if (ancestors.length > DEPTH_MAX || ancestors.includes(target)) continue;
          items.push({ rel: at, real: target, dir: true, size: 0, mtimeMs: 0, mode: 0o700 });
          visit(target, at, [...ancestors, target]);
        } else if (stat.isFile()) {
          bytes += stat.size;
          if (bytes > SKILL_BYTES_MAX) { over = true; return; }
          items.push({ rel: at, real: target, dir: false, size: stat.size, mtimeMs: stat.mtimeMs, mode: stat.mode });
        }
      }
    } finally {
      try { dir.closeSync(); } catch { /* closed */ }
    }
  };
  visit(boundary, "", [boundary]);
  return over ? { items: [], over } : { items, over };
}

/** A short fingerprint of `parts`. */
function digest(parts: readonly string[]): string {
  return crypto.createHash("sha256").update(parts.join("\0")).digest("hex");
}

/** What the person's skill is now, as far as a copy depends on it: the files' paths, sizes, times and modes (no content is read). */
function sourcePrint(boundary: string, md: fs.Stats, walk: { items: SkillItem[]; over: boolean }): string {
  return digest([boundary, `md|${md.size}|${md.mtimeMs}|${md.mode}`, walk.over ? "over" : "ok",
    ...walk.items.map((i) => `${i.rel}|${i.dir ? "d" : "f"}|${i.size}|${i.mtimeMs}|${i.mode}`).sort()]);
}

/**
 * What a copy holds now (paths, sizes, times, modes; never followed through a link), so that a copy
 * changed after it was made, by agy or by hand, is made again. Bounded like the walk: a copy with more
 * than the cap's entries reads as changed.
 */
function copyPrint(dir: string): string {
  const parts: string[] = [];
  let entries = 0;
  const visit = (at: string, rel: string): boolean => {
    let handle: fs.Dir;
    try { handle = fs.opendirSync(at); } catch { return true; }
    try {
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        if (++entries > SKILL_ENTRIES_MAX + 2) return false;
        const p = path.join(at, entry.name);
        let stat: fs.Stats;
        try { stat = fs.lstatSync(p); } catch { continue; }
        const key = rel ? `${rel}/${entry.name}` : entry.name;
        parts.push(`${key}|${stat.isDirectory() ? "d" : stat.isSymbolicLink() ? "l" : "f"}|${stat.isFile() ? stat.size : 0}|${stat.isFile() ? stat.mtimeMs : 0}|${stat.mode}`);
        if (stat.isDirectory() && !visit(p, key)) return false;
      }
      return true;
    } finally {
      try { handle.closeSync(); } catch { /* closed */ }
    }
  };
  return visit(dir, "") ? digest(parts.sort()) : "over";
}

/** `to` as a copy of the file at `from`, its permission bits kept (a script stays executable). */
function copyFile(from: string, to: string, mode: number): void {
  fs.copyFileSync(from, to);
  fs.chmodSync(to, (mode & 0o777) | 0o600);
}

/** What `syncSkillsFolder` remembers of a skill it copied: what the person's skill was, and what the copy was made of. */
type CopyRecord = { source: string; copy: string };

/**
 * `<skillsDir>/<name>` as a copy of the skill: `SKILL.md` and the skill's other files (`walkSkill`),
 * each one judged again as it is copied (its real path still where the walk found it, inside the
 * skill's real folder, and `secretFile`'s content check passed). Nothing is linked: a link would show
 * agy whatever the person later puts in that folder, a `.env` or a key included, until the next sync
 * (red-team round 2, 2026-12-11). The boundary is the skill folder's real path (a skill folder that is
 * itself a link is resolved first). Built in the router's `.stage` folder and moved into place, so agy
 * never lists a half-copied skill. Does nothing when the person's skill (`sourcePrint`) and the copy
 * (`copyPrint`) are both as the record says; a warm turn costs one walk of the skill's entries and no
 * read of any file. Throws when the skill folder itself, or its `SKILL.md`, is outside the boundary,
 * secret or bigger than the byte cap: the caller leaves the skill out.
 */
function syncSkill(folder: string, skillsDir: string, name: string, source: string, homes: readonly string[], record: CopyRecord | undefined): CopyRecord {
  const boundary = realOf(source);
  if (!boundary || secretIn(boundary, homes)) throw new Error("skill folder is not offered");
  const md = realOf(path.join(boundary, "SKILL.md"));
  if (!md || !inside(boundary, md) || secretFileIn(md, homes)) throw new Error("SKILL.md is not offered");
  const mdStat = fs.statSync(md);
  if (!mdStat.isFile() || mdStat.size > SKILL_BYTES_MAX) throw new Error("SKILL.md is not offered");
  const walk = walkSkill(boundary, homes);
  const print = sourcePrint(boundary, mdStat, walk);
  const dest = path.join(skillsDir, name);
  if (record && record.source === print && fs.existsSync(path.join(dest, "SKILL.md")) && copyPrint(dest) === record.copy) return record;
  const stage = path.join(folder, ".stage", `${name}.${process.pid}`);
  removeTree(stage);
  fs.mkdirSync(stage, { recursive: true, mode: 0o700 });
  try {
    copyFile(md, path.join(stage, "SKILL.md"), mdStat.mode);
    for (const item of walk.items) {
      const to = path.join(stage, ...item.rel.split("/"));
      if (item.dir) { fs.mkdirSync(to, { recursive: true, mode: 0o700 }); continue; }
      // Still the file the walk found, still inside, and no key: else this one file is left out.
      const real = realOf(item.real);
      if (real !== item.real || !inside(boundary, real) || secretFileIn(real, homes)) continue;
      fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
      try { copyFile(real, to, item.mode); } catch { /* this file only */ }
    }
    const old = `${stage}.old`;
    removeTree(old);
    let moved = false;
    try { fs.renameSync(dest, old); moved = true; } catch { /* no copy yet */ }
    try {
      fs.renameSync(stage, dest);
    } catch (error) {
      if (moved) { try { fs.renameSync(old, dest); } catch { /* the next sync copies again */ } }
      throw error;
    }
    if (moved) removeTree(old);
  } finally {
    removeTree(stage);
  }
  return { source: print, copy: copyPrint(dest) };
}

/** The records of the skills copied into `folder` (`sync.json` beside `.agents`, outside the skills agy lists). */
function readRecords(file: string): Record<string, CopyRecord> {
  const out: Record<string, CopyRecord> = {};
  const skills = object(object(readJson(file))?.skills) ?? {};
  for (const [name, value] of Object.entries(skills)) {
    const record = object(value);
    if (record && typeof record.source === "string" && typeof record.copy === "string") out[name] = { source: record.source, copy: record.copy };
  }
  return out;
}

/**
 * Make `<root>/<key of cwd>/.agents/skills` hold exactly the skills, and return the folder to give agy
 * with `--add-dir`; undefined only when the folder cannot be written (the process then starts without
 * it). With no skills the folder is still made, `.agents/skills` empty, so that a process started now
 * follows a skill added later (red-team round 1, 2026-12-11). Each skill is a real folder holding a
 * copy of its `SKILL.md` and of its other files that are no secret and stay inside the skill's own
 * folder (`syncSkill`; nothing is linked, so what agy can read is what was copied, red-team round 2):
 * agy lists a skill only when its folder and its `SKILL.md` resolve inside the workspace (measured
 * 2026-12-11), which a copy always does. A skill is copied again only when its files (paths, sizes,
 * times) or the copy changed since the last sync; `sync.json` beside `.agents` keeps what each was. Only
 * the router's own folder is written. Folders of other working directories left untouched for 30 days
 * are removed.
 */
export function syncSkillsFolder(root: string, cwd: string, skills: readonly ClaudeSkill[], home = os.homedir()): string | undefined {
  const folder = skillsFolder(root, cwd);
  const skillsDir = path.join(folder, ".agents", "skills");
  try {
    const want = new Map(skills.map((s) => [s.name, s.dir]));
    fs.mkdirSync(skillsDir, { recursive: true, mode: 0o700 });
    let have: string[] = [];
    try { have = fs.readdirSync(skillsDir); } catch { /* none yet */ }
    for (const name of have) if (!want.has(name)) removeTree(path.join(skillsDir, name));
    const homes = [...new Set([home, realOf(home) ?? home])];
    const recordFile = path.join(folder, "sync.json");
    const before = readRecords(recordFile);
    const records: Record<string, CopyRecord> = {};
    // A skill whose folder cannot be read, or lies in a secret place, is left out; the others go on.
    for (const [name, source] of want) {
      try { records[name] = syncSkill(folder, skillsDir, name, source, homes, before[name]); } catch { removeTree(path.join(skillsDir, name)); want.delete(name); }
    }
    const text = JSON.stringify({ skills: records });
    if (text !== JSON.stringify({ skills: before })) {
      const temp = `${recordFile}.${process.pid}.tmp`;
      fs.writeFileSync(temp, text, { mode: 0o600 });
      fs.renameSync(temp, recordFile);
    }
    const now = new Date();
    fs.utimesSync(folder, now, now);
    pruneSkillsFolders(root, folder);
    return folder;
  } catch {
    return undefined;
  }
}

function pruneSkillsFolders(root: string, keep: string): void {
  try {
    for (const name of fs.readdirSync(root)) {
      const folder = path.join(root, name);
      if (folder === keep || !/^[0-9a-f]{16}$/.test(name)) continue;
      if (Date.now() - fs.statSync(folder).mtimeMs < STALE_MS) continue;
      removeTree(folder);
    }
  } catch { /* the next write tries again */ }
}
