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
const SECRET_EXTENSIONS = new Set([".pem", ".p8", ".p12", ".jks", ".key", ".keystore"]);
/**
 * Folders and files under the home folder that hold credentials: keys, keychains, the owner's key
 * store, ClaudeRipple's own config, and the usual cloud, cluster, registry and package-manager logins
 * (red-team round 2, 2026-12-11).
 */
const SECRET_PLACES = [
  ".ssh", path.join("Library", "Keychains"), path.join("Documents", "앱 키 보관"), ".clauderipple",
  ".aws", path.join(".config", "gcloud"), ".azure", ".kube", path.join(".docker", "config.json"), ".netrc", ".npmrc", ".pypirc", ".gnupg",
  path.join("Library", "Cookies"),
];
/** File names that say what they hold: SSH keys (`id_rsa`, `id_ed25519`…), anything named credentials, a service account's key. */
const SECRET_NAMES = [/^id_/i, /credential/i, /service[-_ ]?account.*\.json$/i];
/** How much of a JSON file is read to tell a service account's key (its `"private_key"`). */
const SNIFF_BYTES = 1024 * 1024;

function within(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  return !!rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Whether `file` is in a secret place (`SECRET_PLACES`, any `.env`), is named as one (`SECRET_NAMES`),
 * is a key or certificate by its extension, or is a browser's cookie store under Application Support.
 */
export function secretPath(file: string, home = os.homedir()): boolean {
  const places = SECRET_PLACES.map((dir) => path.join(home, dir));
  if (places.some((dir) => file === dir || within(dir, file))) return true;
  if (file.split(/[\\/]/).some((part) => part.includes(".env"))) return true;
  const name = path.basename(file);
  if (SECRET_NAMES.some((pattern) => pattern.test(name))) return true;
  if (/^Cookies\b/i.test(name) && within(path.join(home, "Library", "Application Support"), file)) return true;
  return SECRET_EXTENSIONS.has(path.extname(file).toLowerCase());
}

/** Whether a JSON file reads as a key (a Google service account's, or any with a `"private_key"`): never copied. */
function keyJson(file: string): boolean {
  if (path.extname(file).toLowerCase() !== ".json") return false;
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const buffer = Buffer.alloc(SNIFF_BYTES);
    const read = fs.readSync(fd, buffer, 0, SNIFF_BYTES, 0);
    return /"private_key"\s*:|"type"\s*:\s*"service_account"/.test(buffer.subarray(0, read).toString("utf8"));
  } catch {
    return true;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Whether the regular file at `real` (a real path) is one the router never hands over: in a secret
 * place, named or typed as a secret (`secretPath`), or a JSON key (`keyJson`). The one predicate for
 * what `Deliverables.copy` never copies and what the Claude skills folder never links (skills.ts).
 */
export function secretFile(real: string, home = os.homedir()): boolean {
  return secretPath(real, home) || keyJson(real);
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

  /** Only present a project link if the file itself is inside the project too. Never copy a relative link. */
  projectFile(file: string, cwd: string): boolean {
    try {
      if (secretPath(file, this.home) || !fs.lstatSync(file).isFile()) return false;
      const real = fs.realpathSync.native(file);
      if (!within(fs.realpathSync.native(cwd), real) || secretPath(real, this.home)) return false;
      this.linked(file);
      return true;
    } catch { return false; }
  }

  /** The files linked so far (`linked`), each once. */
  get files(): readonly string[] {
    return this.shown;
  }

  /** Whether `file` was linked where it is (a folder the app opens as it is, `copy` found it there): its link stays as agy wrote it. */
  linkedAsIs(file: string): boolean {
    return this.shown.includes(path.resolve(file));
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
      if (!stat.isFile()) return undefined;
      const real = fs.realpathSync.native(source);
      if (secretPath(real, this.home) || keyJson(real)) return undefined;
      const realOf = (dir: string): string => { try { return fs.realpathSync.native(dir); } catch { return dir; } };
      const open = this.openable.some((dir) => within(realOf(dir), real));
      if (open || this.openable.some((dir) => within(dir, source))) {
        // A scratchpad or added folder needs no copy. Don't follow a directory link out of it.
        if (open) this.linked(source);
        return undefined;
      }
      if (stat.size > DELIVERABLE_MAX_BYTES) return undefined;
      if (typeof this.allowed === "function") this.allowed = this.allowed();
      if (!this.allowed) return undefined;
      fs.mkdirSync(this.dest, { recursive: true, mode: 0o700 });
      // The copies' folder must be a real folder, not a link to one: written through a link, a copy (and
      // the origins file) would land wherever it points, a project's tree included (red-team round 2,
      // 2026-12-11).
      if (!fs.lstatSync(this.dest).isDirectory()) return undefined;
      const destReal = fs.realpathSync.native(this.dest);
      // A copy linked again is already where the app opens it.
      if (within(destReal, real)) return undefined;
      const originsFile = path.join(destReal, ORIGINS);
      let origins: Record<string, string> = {};
      try { origins = JSON.parse(fs.readFileSync(originsFile, "utf8")) as Record<string, string>; } catch { /* none yet */ }
      if (typeof origins !== "object" || origins === null || Array.isArray(origins)) origins = {};
      const present = (name: string): fs.Stats | undefined => { try { return fs.lstatSync(path.join(destReal, name)); } catch { return undefined; } };
      // Only a file this copier made from the same source is ever replaced: a name another source holds,
      // or a file there with no origin record (the person's own, in a git-ignored `.agy-artifacts/`), is
      // kept, and this copy takes the source's short hash after its stem (red-team round 2, 2026-12-11:
      // a file without a record was overwritten).
      let name = path.basename(real);
      if (origins[name] !== real && (origins[name] !== undefined || present(name))) {
        const ext = path.extname(name);
        name = `${name.slice(0, name.length - ext.length)}-${crypto.createHash("sha256").update(real).digest("hex").slice(0, 8)}${ext}`;
        if (origins[name] !== real && present(name)) return undefined;
      }
      const target = path.join(destReal, name);
      const current = present(name);
      // Never written through a link or over something that is not a file.
      if (current && !current.isFile()) return undefined;
      // Copied again when the source changed since.
      if (!current || current.size !== stat.size || Math.trunc(current.mtimeMs) !== Math.trunc(stat.mtimeMs)) {
        const temp = path.join(destReal, `.${name}.${process.pid}.tmp`);
        fs.rmSync(temp, { force: true });
        fs.copyFileSync(real, temp, fs.constants.COPYFILE_EXCL);
        fs.utimesSync(temp, stat.atime, stat.mtime);
        fs.renameSync(temp, target);
      }
      if (origins[name] !== real) {
        origins[name] = real;
        // Written whole and renamed: never through a link at the origins file's name.
        const temp = path.join(destReal, `${ORIGINS}.${process.pid}.tmp`);
        fs.rmSync(temp, { force: true });
        fs.writeFileSync(temp, JSON.stringify(origins), { mode: 0o600, flag: "wx" });
        fs.renameSync(temp, originsFile);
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
