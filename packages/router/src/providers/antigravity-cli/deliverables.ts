// agy's deliverables where the Claude app can open them (ARCHITECTURE §4d-iii "Rendering").
//
// agy writes what it makes for the person (images, markdown) wherever it likes — today its own brain
// folder, `~/.gemini/antigravity-cli/brain/<conversation>/…` — and its answer links there. The Claude
// desktop app's file pane opens only files inside the session's folders (its working directory, added
// folders, its plan and scratchpad folders): such a link showed "This file is outside the working
// directory" (owner report, 2026-12-11). With Claude, deliverables land where the app can open them.
//
// So a link in agy's answer to a local regular file outside those folders, wherever it lives (the
// owner: not keyed on agy's brain path, which agy may change), is copied into the Claude Code
// session's scratchpad (`<scratchpad>/agy-deliverables/<name>`, the scratchpad as Claude Code's own
// environment section names it), and the link points at the copy. Without a scratchpad, the copy goes
// to `<cwd>/.agy-artifacts/` when that folder is git-ignored; otherwise the link is left as it is.
// Secret places (`SECRET`) are never copied, nor links, nor files over 50 MB.
// The scratchpad path is read on the router's side only and never told to agy: a replay or a
// compaction transcript drops the copies' folder from the paths it tells (`withoutDeliverablePaths`).

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** The scratchpad's subfolder the copies go to; also how a replay recognises them. */
export const DELIVERABLES_DIR = "agy-deliverables";
/** The cwd fallback folder, used only when the project's git ignores it. */
export const CWD_DELIVERABLES_DIR = ".agy-artifacts";
/** The largest file copied. */
export const DELIVERABLE_MAX_BYTES = 50 * 1024 * 1024;
/** Which copy came from which source, by copy name (kept in the copies' folder). */
const ORIGINS = ".origins.json";
/** Key and certificate files, by extension: never copied. */
const SECRET_EXTENSIONS = new Set([".pem", ".p8", ".p12", ".jks", ".key"]);

function within(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  return !!rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Whether `file` is in a secret place: keys, keychains, the owner's key store, ClaudeRipple's own config, any `.env`. */
export function secretPath(file: string, home = os.homedir()): boolean {
  const places = [".ssh", path.join("Library", "Keychains"), path.join("Documents", "앱 키 보관"), ".clauderipple"].map((dir) => path.join(home, dir));
  if (places.some((dir) => file === dir || within(dir, file))) return true;
  if (file.split(/[\\/]/).some((part) => part.includes(".env"))) return true;
  return SECRET_EXTENSIONS.has(path.extname(file).toLowerCase());
}

/**
 * Copies of files agy linked outside the folders the Claude app opens, into one folder it does open.
 * `copy` answers the copy's absolute path, or undefined when the file is not one to copy.
 */
export class Deliverables {
  readonly dest: string;
  /** Folders the app opens as they are (scratchpad, plan, added folders): a file there is linked as it is. */
  private readonly openable: readonly string[];
  private readonly home: string;
  /** Whether `dest` may be used, asked once at the first copy (the cwd fallback's git check). */
  private allowed: (() => boolean) | boolean;
  /** Files the answer linked that the app can open (in the session folder, or copied), in order: what its image card shows. */
  private readonly shown: string[] = [];

  /** A file the answer linked, at a path the app opens (`LinkRewriter`): noted for the images shown after the answer. */
  linked(file: string): void {
    if (this.shown.includes(file)) return;
    try { if (!fs.statSync(file).isFile()) return; } catch { return; }
    this.shown.push(file);
  }

  /** The files linked so far (`linked`), each once. */
  get files(): readonly string[] {
    return this.shown;
  }

  constructor(dest: string, options: { openable?: readonly string[]; home?: string; allowed?: (() => boolean) | boolean } = {}) {
    this.dest = dest;
    this.openable = options.openable ?? [];
    this.home = options.home ?? os.homedir();
    this.allowed = options.allowed ?? true;
  }

  /**
   * The copy of `file` (an absolute path agy linked outside the session folder), made or refreshed now:
   * only a regular file (not a link), outside the folders the app opens, in no secret place (its path
   * nor its real path), at most `DELIVERABLE_MAX_BYTES`. A copy of the same name from another source
   * keeps its name; this one gets the source's short hash after its stem. Undefined when it is not such
   * a file or the copy fails: the link is then left as it is.
   */
  copy(file: string): string | undefined {
    try {
      const source = path.resolve(file);
      if (secretPath(source, this.home)) return undefined;
      const stat = fs.lstatSync(source);
      if (!stat.isFile() || stat.size > DELIVERABLE_MAX_BYTES) return undefined;
      const real = fs.realpathSync.native(source);
      if (secretPath(real, this.home)) return undefined;
      const realOf = (dir: string): string => { try { return fs.realpathSync.native(dir); } catch { return dir; } };
      if (this.openable.some((dir) => within(dir, source) || within(realOf(dir), real))) {
        // Opened where it is: linked as it is, and shown with the answer's images.
        this.linked(source);
        return undefined;
      }
      if (typeof this.allowed === "function") this.allowed = this.allowed();
      if (!this.allowed) return undefined;
      fs.mkdirSync(this.dest, { recursive: true, mode: 0o700 });
      const destReal = fs.realpathSync.native(this.dest);
      // A copy linked again is already where the app opens it.
      if (within(destReal, real)) return undefined;
      const originsFile = path.join(destReal, ORIGINS);
      let origins: Record<string, string> = {};
      try { origins = JSON.parse(fs.readFileSync(originsFile, "utf8")) as Record<string, string>; } catch { /* none yet */ }
      let name = path.basename(real);
      if (origins[name] !== undefined && origins[name] !== real) {
        const ext = path.extname(name);
        name = `${name.slice(0, name.length - ext.length)}-${crypto.createHash("sha256").update(real).digest("hex").slice(0, 8)}${ext}`;
      }
      const target = path.join(destReal, name);
      let current: fs.Stats | undefined;
      try { current = fs.lstatSync(target); } catch { /* not copied yet */ }
      // Never written through a link or over something that is not a file.
      if (current && !current.isFile()) return undefined;
      // Copied again when the source changed since.
      if (!current || current.size !== stat.size || Math.trunc(current.mtimeMs) !== Math.trunc(stat.mtimeMs)) {
        const temp = path.join(destReal, `.${name}.${process.pid}.tmp`);
        fs.copyFileSync(real, temp);
        fs.utimesSync(temp, stat.atime, stat.mtime);
        fs.renameSync(temp, target);
      }
      if (origins[name] !== real) {
        origins[name] = real;
        fs.writeFileSync(originsFile, JSON.stringify(origins), { mode: 0o600 });
      }
      return target;
    } catch {
      return undefined;
    }
  }
}

/** The last path a line of Claude Code's environment text names after `label:` (an em dash ends it). */
function namedDirs(texts: readonly string[], label: string): string[] {
  const out: string[] = [];
  const pattern = new RegExp(String.raw`^[ \t]*-?[ \t]*${label}:[ \t]*(\S[^\n]*?)(?:[ \t]+—[ \t][^\n]*)?[ \t]*$`, "gm");
  for (const text of texts) for (const match of text.matchAll(pattern)) out.push(match[1]!.trim());
  return out.filter((dir) => path.isAbsolute(dir));
}

/**
 * The session's scratchpad folder as Claude Code's own environment section names it ("Scratchpad
 * directory: <path>", in the system prompt or its environment message), when it is an existing
 * folder. Never the person's words: only system text is read.
 */
export function scratchpadDir(systemTexts: readonly string[]): string | undefined {
  for (const text of systemTexts) {
    const dir = namedDirs([text], "Scratchpad directory").at(-1);
    if (!dir) continue;
    try { if (fs.statSync(dir).isDirectory()) return dir; } catch { /* not there */ }
  }
  return undefined;
}

/** The session's added folders as Claude Code's environment text names them ("Additional working directories: …"). */
export function additionalDirs(systemTexts: readonly string[]): string[] {
  return namedDirs(systemTexts, "Additional working directories").flatMap((line) => line.split(/,\s*/)).filter((dir) => path.isAbsolute(dir));
}

/** Whether the project's git ignores `<cwd>/.agy-artifacts/` (the fallback folder may be used). */
function cwdFolderIgnored(cwd: string): boolean {
  try {
    execFileSync("git", ["-C", cwd, "check-ignore", "-q", `${CWD_DELIVERABLES_DIR}/x`], { stdio: "ignore", timeout: 2_000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Where a turn's deliverables are copied: the scratchpad's subfolder, else the git-ignored cwd folder
 * (checked only when an answer links a file to copy), else nowhere. Files in the scratchpad, the plan
 * folder (`~/.claude/plans`) and the added folders are linked as they are.
 */
export function deliverablesFor(systemTexts: readonly string[], cwd: string | undefined, home = os.homedir()): Deliverables | undefined {
  const scratchpad = scratchpadDir(systemTexts);
  const openable = [...(scratchpad ? [scratchpad] : []), path.join(home, ".claude", "plans"), ...additionalDirs(systemTexts)];
  if (scratchpad) return new Deliverables(path.join(scratchpad, DELIVERABLES_DIR), { openable, home });
  if (cwd) return new Deliverables(path.join(cwd, CWD_DELIVERABLES_DIR), { openable, home, allowed: () => cwdFolderIgnored(cwd) });
  return undefined;
}

/**
 * Text told to agy with the copies' folder taken out of their paths (`<scratchpad>/agy-deliverables/x.png`
 * reads `x.png`): the scratchpad is Claude Code's, and agy is never told it.
 */
export function withoutDeliverablePaths(text: string): string {
  return text.replace(new RegExp(String.raw`(?:file://)?(?:[A-Za-z]:)?[\\/][^\s()<>\[\]"'\x60]*?[\\/]${DELIVERABLES_DIR}[\\/]`, "g"), "");
}
