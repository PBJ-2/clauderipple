// The links in the Antigravity agent's answer (ARCHITECTURE §4d-iii "Rendering"). agy links a file with
// its absolute path or a file:// URL; Claude Code's desktop app answers such a link with an "open this
// file?" dialog, where Claude's own links (markdown, relative to the session folder, an optional
// `:line`) open the side file pane. `LinkRewriter` turns the links of one answer that point inside the
// turn's folder into Claude's form as the text streams:
//   - a markdown link whose target is an absolute path or a file:// URL: `[x](/proj/docs/a.md)` becomes
//     `[x](docs/a.md)`;
//   - a bare `file://…` URL becomes a markdown link of the relative path: `[docs/a.md](docs/a.md)`
//     (a bare relative path would not be a link at all); so does `<file://…>`.
// Everything else is left as it is: http(s) links, paths outside the folder, code spans and fenced code
// blocks, and text that is not a link. A target with a space or a parenthesis goes in `<…>`, the form
// CommonMark gives a destination that has them, so the link stays a link (the percent-encoded form
// would reach the app's file handler encoded).
//
// Text arrives in pieces cut anywhere. `feed` returns what is settled and holds back only a tail that
// may still become a link (an open `[…](…`, a `file://…` URL not yet ended, a partial `file://`): never
// ordinary text, and never more than `LIMIT` characters (a candidate that long is not a link). `flush`
// settles what is held at the end of a block.
//
// Images in place (2026-12-11): with a `place` hook (a turn that shows agy's images with the app's
// SendUserFile), a link to an image the hook takes is not written as text but handed out as an image
// piece (`feedPieces`, `flushPieces`), with the text it would have been (`markup`, used only if the image
// cannot be shown after all). A markdown image's `!` goes with it.

import path from "node:path";
import fs from "node:fs";
import type { Deliverables } from "./deliverables.ts";
import { mediaKind } from "./cards.ts";

/** The longest stretch a possible link may hold back; a longer candidate is plain text. */
const LIMIT = 2048;

type Parsed = { kind: "none" } | { kind: "hold" } | { kind: "ok"; end: number; text: string; image?: string };
const NONE: Parsed = { kind: "none" };
const HOLD: Parsed = { kind: "hold" };

/** A link to an image shown in place of its text (`LinkRewriter.place`): the file the app opens, and the link as text. */
export type PlacedImage = { image: string; markup: string };
/** What the rewriter hands out: settled text, or an image the turn shows where its link was. */
export type Piece = string | PlacedImage;

/**
 * A link target the app opens: `rel` its href's path, `full` as agy wrote it, `file` the absolute path the
 * app opens; a copy's (deliverables.ts) also `label`, the name it reads as, and `original`, the file it
 * was copied from.
 */
type Target = { rel: string; full: string; file: string; label?: string; original?: string };

/** A copy's link title: the path of the file it was copied from, which outlives the copy (the scratchpad is cleared on reboot). */
function titleOf(target: Target): string {
  return target.original ? ` "${target.original.replace(/["\\]/g, "\\$&")}"` : "";
}

export class LinkRewriter {
  private held = "";
  /** The open fenced code block's marker, if the stream is inside one. */
  private fence: { ch: string; len: number } | null = null;
  /** The length of the backtick run that opened the inline code span the stream is inside (0: none). */
  private span = 0;
  /** The last character settled; a newline before anything is said (the text starts a line). */
  private prev = "\n";
  private readonly win: boolean;
  private readonly roots: string[];
  /** Where a link to one of agy's brain-folder files is copied so the Claude app can open it (deliverables.ts). */
  private readonly deliverables: Deliverables | undefined;
  /**
   * Whether a link to `file` (an image the app opens) is shown in place, as an image piece, rather than
   * written as text. None: every link is text, as before.
   */
  private place: ((file: string) => boolean) | undefined;

  /** From now on every link is text again (an answer recovered whole, whose images go at its end). */
  stopPlacing(): void {
    this.place = undefined;
  }

  constructor(cwd: string, deliverables?: Deliverables, place?: (file: string) => boolean) {
    this.deliverables = deliverables;
    this.place = place;
    this.win = /^[A-Za-z]:[\\/]/.test(cwd);
    const roots = [cwd];
    // Also the folder as the file system names it: on Windows `realpathSync.native` gives the long form
    // of an 8.3 name (`RUNNER~1`), which is the form a copy's path (deliverables.ts) is made in.
    for (const resolve of [fs.realpathSync, fs.realpathSync.native]) {
      try {
        const real = resolve(cwd);
        if (!roots.includes(real)) roots.push(real);
      } catch { /* the folder is only compared by name */ }
    }
    this.roots = roots;
  }

  /** What `feed` holds back, raw. */
  get pending(): string {
    return this.held;
  }

  /** The piece's settled text; a possible link at its end waits for the next piece. */
  feed(piece: string): string {
    return textOf(this.feedPieces(piece));
  }

  /** Settle what is held (the block is over) and start the next block fresh. */
  flush(): string {
    return textOf(this.flushPieces());
  }

  /** As `feed`, with the images shown in place handed out as pieces of their own. */
  feedPieces(piece: string): Piece[] {
    return this.run(this.held + piece, false);
  }

  /** As `flush`, with the images shown in place handed out as pieces of their own. */
  flushPieces(): Piece[] {
    const out = this.run(this.held, true);
    this.held = "";
    this.fence = null;
    this.span = 0;
    this.prev = "\n";
    return out;
  }

  private run(buf: string, final: boolean): Piece[] {
    const out: Piece[] = [];
    const n = buf.length;
    const emit = (s: string): void => {
      if (!s) return;
      const last = out.at(-1);
      if (typeof last === "string") out[out.length - 1] = last + s;
      else out.push(s);
      this.prev = s[s.length - 1]!;
    };
    /** A link that is an image shown in place: a piece of its own; the text after it starts as after a link. */
    const emitParsed = (parsed: { text: string; image?: string }, prefix = ""): void => {
      if (parsed.image === undefined) {
        emit(prefix + parsed.text);
        return;
      }
      out.push({ image: parsed.image, markup: prefix + parsed.text });
      this.prev = ")";
    };
    const before = (i: number): string => i > 0 ? buf[i - 1]! : this.prev;
    let i = 0;
    this.held = "";
    const hold = (at: number): void => { this.held = buf.slice(at); };
    while (i < n) {
      if (this.fence) {
        const nl = buf.indexOf("\n", i);
        if (before(i) !== "\n") {
          // Inside a line of the block.
          if (nl < 0) { emit(buf.slice(i)); i = n; break; }
          emit(buf.slice(i, nl + 1));
          i = nl + 1;
          continue;
        }
        if (nl < 0 && !final) {
          const part = buf.slice(i);
          // A line that may still turn out to be the closing fence waits for its end.
          if (/^ {0,3}[`~]*[ \t]*$/.test(part)) { hold(i); break; }
          emit(part);
          i = n;
          break;
        }
        const line = nl < 0 ? buf.slice(i) : buf.slice(i, nl);
        const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
        if (closing && closing[1]![0] === this.fence.ch && closing[1]!.length >= this.fence.len) this.fence = null;
        emit(nl < 0 ? line : `${line}\n`);
        i = nl < 0 ? n : nl + 1;
        continue;
      }
      const c = buf[i]!;
      if (before(i) === "\n" && (c === " " || c === "`" || c === "~")) {
        const rest = buf.slice(i);
        const open = /^ {0,3}(`{3,}|~{3,})/.exec(rest);
        if (open) {
          if (open[0].length === rest.length && !final) { hold(i); break; }
          this.fence = { ch: open[1]![0]!, len: open[1]!.length };
          this.span = 0;
          emit(open[0]);
          i += open[0].length;
          continue;
        }
        // Up to three spaces and fewer than three fence characters: the fence may still come.
        if (!final && /^ {0,3}(`{0,2}|~{0,2})$/.test(rest)) { hold(i); break; }
      }
      if (c === "\n") {
        // A blank line ends the paragraph, and an inline code span with it.
        if (before(i) === "\n") this.span = 0;
        emit("\n");
        i++;
        continue;
      }
      if (c === "`") {
        let e = i;
        while (e < n && buf[e] === "`") e++;
        if (e === n && !final) { hold(i); break; }
        const len = e - i;
        if (this.span === 0) {
          // A code span that is only a path to a file the app cannot open: a link to its copy.
          const span = this.pathSpan(buf, e, len, final);
          if (span.kind === "hold") { hold(i); break; }
          if (span.kind === "ok") { emitParsed(span); i = span.end; continue; }
        }
        if (this.span === 0) this.span = len;
        else if (len === this.span) this.span = 0;
        emit(buf.slice(i, e));
        i = e;
        continue;
      }
      if (this.span > 0) {
        // Inside inline code: everything up to the next backtick or line break is left alone.
        let e = i + 1;
        while (e < n && buf[e] !== "`" && buf[e] !== "\n") e++;
        emit(buf.slice(i, e));
        i = e;
        continue;
      }
      if (c === "\\") {
        if (i + 1 >= n && !final) { hold(i); break; }
        emit(buf.slice(i, i + 2));
        i += 2;
        continue;
      }
      if (c === "!" && this.place) {
        // A markdown image: its `!` goes with the link, which may be shown in place.
        if (i + 1 >= n && !final) { hold(i); break; }
        if (buf[i + 1] === "[") {
          const link = this.link(buf, i + 1, final);
          if (link.kind === "hold") { hold(i); break; }
          if (link.kind === "ok") { emitParsed(link, "!"); i = link.end; continue; }
        }
        emit(c);
        i++;
        continue;
      }
      if (c === "[") {
        const link = this.link(buf, i, final);
        if (link.kind === "hold") { hold(i); break; }
        if (link.kind === "ok") { emitParsed(link); i = link.end; continue; }
        emit(c);
        i++;
        continue;
      }
      if (c === "<") {
        const auto = this.autolink(buf, i, final);
        if (auto.kind === "hold") { hold(i); break; }
        if (auto.kind === "ok") { emitParsed(auto); i = auto.end; continue; }
        emit(c);
        i++;
        continue;
      }
      if (c === "f" && !/[A-Za-z0-9_]/.test(before(i))) {
        const bare = this.bare(buf, i, final);
        if (bare.kind === "hold") { hold(i); break; }
        if (bare.kind === "ok") { emitParsed(bare); i = bare.end; continue; }
        emit(c);
        i++;
        continue;
      }
      // Plain text up to the next character that may start something.
      const stops = this.place ? "\n`\\[<f!" : "\n`\\[<f";
      let e = i + 1;
      while (e < n && !stops.includes(buf[e]!)) e++;
      emit(buf.slice(i, e));
      i = e;
    }
    return out;
  }

  /** The image a link to `target` is shown as in place of its text, if the turn takes it (`place`). */
  private placed(target: { file: string }): string | undefined {
    if (this.deliverables && !this.deliverables.linkedAsIs(target.file)) return undefined;
    return this.place?.(target.file) ? target.file : undefined;
  }

  /** Relative Markdown destinations may already be in Claude's form. Keep the exact markup for fallback. */
  private projectMedia(dest: string): string | undefined {
    if (!this.deliverables) return undefined;
    let name: string;
    try { name = decodeURIComponent(dest.split(/[?#]/, 1)[0]!); } catch { return undefined; }
    if (!mediaKind(name) || /^[\\/]/.test(name) || /[:\x00-\x1f]/.test(name) || name.split(/[\\/]/).includes("..")) return undefined;
    const root = this.roots[0]!;
    const file = path.resolve(root, name);
    return this.deliverables.projectFile(file, root) ? file : undefined;
  }

  /** A markdown link `[label](target "title")` at `i`, its target rewritten when it points into the folder. */
  private link(buf: string, i: number, final: boolean): Parsed {
    const n = buf.length;
    const stuck = (): Parsed => final || n - i > LIMIT ? NONE : HOLD;
    let j = i + 1;
    let depth = 1;
    while (j < n) {
      if (j - i > LIMIT) return NONE;
      const c = buf[j]!;
      if (c === "\\") { j += 2; continue; }
      if (c === "\n" && buf[j + 1] === "\n") return NONE;
      if (c === "`") {
        // A code span in the label: its brackets are not the label's.
        let e = j;
        while (e < n && buf[e] === "`") e++;
        const len = e - j;
        let k = e;
        let closed = -1;
        while (k < n) {
          const at = buf.indexOf("`", k);
          if (at < 0) break;
          let end = at;
          while (end < n && buf[end] === "`") end++;
          if (end === n && !final) break;
          if (end - at === len) { closed = end; break; }
          k = end;
        }
        if (closed < 0) return stuck();
        j = closed;
        continue;
      }
      if (c === "[") depth++;
      else if (c === "]" && --depth === 0) break;
      j++;
    }
    if (j >= n) return stuck();
    if (j + 1 >= n) return stuck();
    if (buf[j + 1] !== "(") return NONE;

    let p = j + 2;
    while (p < n && (buf[p] === " " || buf[p] === "\t")) p++;
    if (p >= n) return stuck();
    let dest: string;
    let destEnd: number;
    if (buf[p] === "<") {
      let q = p + 1;
      while (q < n && buf[q] !== ">" && buf[q] !== "\n" && buf[q] !== "<") { if (buf[q] === "\\") q++; q++; }
      if (q >= n) return stuck();
      if (buf[q] !== ">") return NONE;
      dest = buf.slice(p + 1, q);
      destEnd = q + 1;
    } else {
      let q = p;
      let parens = 0;
      while (q < n) {
        const c = buf[q]!;
        if (c === "\\") { q += 2; continue; }
        if (/\s/.test(c)) break;
        if (c === "(") parens++;
        else if (c === ")") { if (parens === 0) break; parens--; }
        q++;
      }
      if (q >= n) return stuck();
      dest = buf.slice(p, q);
      destEnd = q;
    }
    let r = destEnd;
    while (r < n && (buf[r] === " " || buf[r] === "\t")) r++;
    if (r >= n) return stuck();
    if (buf[r] === "\"" || buf[r] === "'" || buf[r] === "(") {
      const close = buf[r] === "(" ? ")" : buf[r]!;
      let q = r + 1;
      while (q < n && buf[q] !== close) { if (buf[q] === "\\") q++; q++; }
      if (q >= n) return stuck();
      r = q + 1;
      while (r < n && (buf[r] === " " || buf[r] === "\t")) r++;
      if (r >= n) return stuck();
    }
    if (buf[r] !== ")") return NONE;
    const end = r + 1;
    const whole = buf.slice(i, end);
    const target = this.relative(dest);
    if (!target || "asIs" in target) {
      const file = target?.asIs ?? this.projectMedia(dest);
      return withImage({ kind: "ok", end, text: whole }, file && this.placed({ file }));
    }
    const href = hrefOf(target.rel);
    if (!href) return { kind: "ok", end, text: whole };
    // A label that is the target itself (also in backticks) reads as the new path.
    const label = buf.slice(i + 1, j);
    const core = /^`([^`]*)`$/.exec(label)?.[1] ?? label;
    const named = target.label ?? target.rel;
    const shown = core === dest || core === target.full ? (core === label ? named : `\`${named}\``) : label;
    // A copy's link keeps the file's own path as its title (unless agy gave one): the copy is temporary.
    const rest = buf.slice(destEnd, end);
    return withImage({ kind: "ok", end, text: `[${shown}](${href}${rest.trim() === ")" ? `${titleOf(target)})` : rest}` }, this.placed(target));
  }

  /**
   * A code span opened by `len` backticks ending at `start` whose whole content is an absolute path or
   * a file:// URL of a file outside the folder that the deliverables copy (`relative`'s `label`): agy
   * names a file it made that way too. It becomes `` [`name`](copy) ``. Any other span is left alone,
   * including a path inside the folder (as before), unless it is an image shown in place (`place`).
   */
  private pathSpan(buf: string, start: number, len: number, final: boolean): Parsed {
    if (!this.deliverables && !this.place) return NONE;
    const n = buf.length;
    let k = start;
    while (k < n && buf[k] !== "`" && buf[k] !== "\n") k++;
    const content = buf.slice(start, k);
    const looks = /^(?:\/|[A-Za-z]:[\\/]|file:\/\/)/.test(content) || (!final && k === n && /^(?:|[A-Za-z]:?|[A-Za-z]:[\\/]?|f|fi|fil|file|file:|file:\/?)$/.test(content));
    if (!looks) return NONE;
    if (k >= n) return final || n - start > LIMIT ? NONE : HOLD;
    if (buf[k] === "\n") return NONE;
    let e = k;
    while (e < n && buf[e] === "`") e++;
    if (e === n && !final) return HOLD;
    if (e - k !== len) return NONE;
    const target = this.relative(content);
    if (target && ("asIs" in target || !target.label)) {
      // A path to a file the app opens where it is (in the folder, or one it opens as it is) stays a code
      // span, unless it is an image shown in place.
      const image = this.placed({ file: "asIs" in target ? target.asIs : target.file });
      return image === undefined ? NONE : { kind: "ok", end: e, text: buf.slice(start - len, e), image };
    }
    if (!target?.label) return NONE;
    const href = hrefOf(target.rel);
    return href ? withImage({ kind: "ok", end: e, text: `[\`${target.label}\`](${href}${titleOf(target)})` }, this.placed(target)) : NONE;
  }

  /** `<file://…>`: the URL in angle brackets, a link of its own kind. */
  private autolink(buf: string, i: number, final: boolean): Parsed {
    const n = buf.length;
    const head = "<file://";
    if (!buf.startsWith(head, i)) return !final && n - i < head.length && head.startsWith(buf.slice(i)) ? HOLD : NONE;
    let q = i + head.length;
    while (q < n && buf[q] !== ">" && !/[\s<]/.test(buf[q]!)) q++;
    if (q >= n) return final || n - i > LIMIT ? NONE : HOLD;
    if (buf[q] !== ">") return NONE;
    return this.asLink(buf.slice(i + 1, q), q + 1, buf.slice(i, q + 1));
  }

  /** A bare `file://…` URL. */
  private bare(buf: string, i: number, final: boolean): Parsed {
    const n = buf.length;
    const head = "file://";
    if (!buf.startsWith(head, i)) return !final && n - i < head.length && head.startsWith(buf.slice(i)) ? HOLD : NONE;
    let q = i + head.length;
    while (q < n && !/[\s<>"'`)\]*\\]/.test(buf[q]!)) q++;
    if (q >= n && !final) return n - i > LIMIT ? NONE : HOLD;
    // Sentence punctuation after the URL is not part of it.
    let end = q;
    while (end > i + head.length && ".,;:!?".includes(buf[end - 1]!)) end--;
    return this.asLink(buf.slice(i, end), end, buf.slice(i, end));
  }

  /** The URL as `[rel](rel)`, or the text it was when it points outside the folder. */
  private asLink(url: string, end: number, original: string): Parsed {
    const target = this.relative(url);
    if (target && "asIs" in target) return withImage({ kind: "ok", end, text: original }, this.placed({ file: target.asIs }));
    const href = target ? hrefOf(target.rel) : undefined;
    if (!target || !href) return { kind: "ok", end, text: original };
    const label = (target.label ?? target.rel).replace(/[[\]\\]/g, "\\$&");
    return withImage({ kind: "ok", end, text: `[${label}](${href}${titleOf(target)})` }, this.placed(target));
  }

  /**
   * The folder-relative form of an absolute path or file:// URL that points inside the folder (its
   * `:line`, `:line:col` and `#fragment` kept), else undefined. `full` is the target decoded, as agy
   * wrote the path and the suffix. `{asIs}`: a file in a folder the app opens as it is, whose link stays as agy wrote it.
   */
  private relative(target: string): Target | { asIs: string } | undefined {
    let s = target.trim();
    let url = false;
    if (/^file:\/\//i.test(s)) {
      s = s.slice(7);
      if (!s.startsWith("/")) {
        const slash = s.indexOf("/");
        const host = slash < 0 ? s : s.slice(0, slash);
        if (slash < 0 || (host !== "" && host.toLowerCase() !== "localhost")) return undefined;
        s = s.slice(slash);
      }
      if (/^\/[A-Za-z]:/.test(s)) s = s.slice(1);
      url = true;
    } else if (!/^(\/|[A-Za-z]:[\\/])/.test(s)) return undefined;
    // Any other scheme (http:, mailto:) never gets here; a `?query` belongs to a URL only.
    const split = (url ? /^([^#?]*)([#?].*)?$/s : /^([^#]*)(#.*)?$/s).exec(s);
    if (!split) return undefined;
    let file = split[1]!;
    const hash = split[2] ?? "";
    const line = /:\d+(?::\d+)?$/.exec(file)?.[0] ?? "";
    if (line) file = file.slice(0, -line.length);
    if (url || /%[0-9a-f]{2}/i.test(file)) {
      try { file = decodeURIComponent(file); } catch { if (url) return undefined; }
    }
    if (!file) return undefined;
    const lib = this.win ? path.win32 : path.posix;
    if (this.win !== /^[A-Za-z]:/.test(file)) return undefined;
    const abs = lib.normalize(file);
    const inRoot = (target: string): string | undefined => {
      for (const root of this.roots) {
        const rel = lib.relative(root, target);
        if (!rel || rel === ".." || rel.startsWith(`..${lib.sep}`) || lib.isAbsolute(rel)) continue;
        return this.win ? rel.replaceAll("\\", "/") : rel;
      }
      return undefined;
    };
    const rel = inRoot(abs);
    if (rel !== undefined) {
      if (mediaKind(abs)) this.deliverables?.projectFile(abs, this.roots[0]!);
      else this.deliverables?.linked(abs);
      return { rel: `${rel}${line}${hash}`, full: `${file}${line}${hash}`, file: abs };
    }
    // One of agy's own files (its brain folder), which the app cannot open there: linked as its copy in a
    // folder the app opens. A copy inside the folder (the git-ignored fallback) is relative like any file.
    const copy = this.deliverables?.copy(abs);
    // A file in a folder the app opens as it is (the scratchpad, an added folder): its link stays as agy
    // wrote it, and an image there may still be shown in place.
    if (!copy) return this.deliverables?.linkedAsIs(abs) ? { asIs: abs } : undefined;
    this.deliverables!.linked(copy);
    const copyRel = inRoot(copy);
    const shown = copyRel ?? (this.win ? copy.replaceAll("\\", "/") : copy);
    return { rel: `${shown}${line}${hash}`, full: `${file}${line}${hash}`, file: copy, label: `${copyRel ?? lib.basename(copy)}${line}`, original: abs };
  }
}

/** A parsed link, marked as the image shown in its place when there is one. */
function withImage(parsed: { kind: "ok"; end: number; text: string }, image: string | undefined): Parsed {
  return image === undefined ? parsed : { ...parsed, image };
}

/** Pieces as plain text: an image shown in place reads as its link. */
export function textOf(pieces: readonly Piece[]): string {
  return pieces.map((piece) => (typeof piece === "string" ? piece : piece.markup)).join("");
}

/** The link target for a relative path: plain, or in `<…>` when it has a space or a parenthesis. */
function hrefOf(rel: string): string | undefined {
  if (/[<>\n\r]/.test(rel)) return undefined;
  return /[\s()]/.test(rel) ? `<${rel}>` : rel;
}
