// The links in the Antigravity agent's answer are rewritten to Claude's own form (ARCHITECTURE §4d-iii
// "Rendering"): relative to the session folder, as the text streams in pieces cut anywhere.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LinkRewriter, type Piece } from "../src/providers/antigravity-cli/links.ts";

const CWD = "/Users/me/proj";

/** The whole text in one piece, then the end of the block. */
function whole(text: string, cwd = CWD): string {
  const links = new LinkRewriter(cwd);
  return links.feed(text) + links.flush();
}

/** The text in the given pieces. */
function pieces(parts: string[], cwd = CWD): string {
  const links = new LinkRewriter(cwd);
  return parts.map((part) => links.feed(part)).join("") + links.flush();
}

test("a markdown link to a file inside the folder becomes the folder-relative link Claude writes", () => {
  assert.equal(whole("See [the doc](/Users/me/proj/docs/x.html) now."), "See [the doc](docs/x.html) now.");
  assert.equal(whole("[a.ts](/Users/me/proj/src/a.ts:42)"), "[a.ts](src/a.ts:42)");
  assert.equal(whole("[a.ts](/Users/me/proj/src/a.ts:42:7)"), "[a.ts](src/a.ts:42:7)");
  assert.equal(whole("[a](file:///Users/me/proj/src/a.ts#L10)"), "[a](src/a.ts#L10)");
  assert.equal(whole("[a](file://localhost/Users/me/proj/src/a.ts)"), "[a](src/a.ts)");
  assert.equal(whole("[a](</Users/me/proj/docs/x.html> \"the title\")"), "[a](docs/x.html \"the title\")");
  assert.equal(whole("[x](/Users/me/proj/a.md) and [y](/Users/me/proj/b.md)"), "[x](a.md) and [y](b.md)");
  // A label that is the target itself reads as the new path, also in backticks.
  assert.equal(whole("[/Users/me/proj/docs/x.html](/Users/me/proj/docs/x.html)"), "[docs/x.html](docs/x.html)");
  assert.equal(whole("[`/Users/me/proj/docs/x.html`](/Users/me/proj/docs/x.html)"), "[`docs/x.html`](docs/x.html)");
  assert.equal(whole("[`x.ts`](/Users/me/proj/x.ts)"), "[`x.ts`](x.ts)");
});

test("a file:// URL is percent-decoded; a path with a space or a parenthesis stays a link in the <…> form, Korean stays plain", () => {
  assert.equal(whole("[문서](file:///Users/me/proj/docs/%EB%AC%B8%EC%84%9C.md)"), "[문서](docs/문서.md)");
  assert.equal(whole("[x](file:///Users/me/proj/docs/my%20file.md)"), "[x](<docs/my file.md>)");
  assert.equal(whole("[x](file:///Users/me/proj/docs/%EB%82%B4%20%EB%AC%B8%EC%84%9C.md:3)"), "[x](<docs/내 문서.md:3>)");
  assert.equal(whole("[x](</Users/me/proj/내 문서/a (1).md>)"), "[x](<내 문서/a (1).md>)");
  assert.equal(whole("[x](/Users/me/proj/my%20file.md)"), "[x](<my file.md>)");
  assert.equal(whole("[x](/Users/me/proj/내문서/한글.md)"), "[x](내문서/한글.md)");
});

test("a bare file:// URL becomes a link of its relative path, the sentence punctuation after it kept out", () => {
  assert.equal(whole("Open file:///Users/me/proj/docs/x.html."), "Open [docs/x.html](docs/x.html).");
  assert.equal(whole("(file:///Users/me/proj/a.md), then file:///Users/me/proj/b.md:9, ok"), "([a.md](a.md)), then [b.md:9](b.md:9), ok");
  assert.equal(whole("<file:///Users/me/proj/docs/a%20b.md>"), "[docs/a b.md](<docs/a b.md>)");
  assert.equal(whole("**file:///Users/me/proj/a.md**"), "**[a.md](a.md)**");
  assert.equal(whole("file:///Users/me/proj/내%20문서.md"), "[내 문서.md](<내 문서.md>)");
});

test("links outside the folder, external links, code and non-links are left alone", () => {
  const same = [
    "[a](https://example.com/Users/me/proj/a.md)",
    "[a](http://example.com)",
    "[a](/Users/me/other/a.md)",
    "[a](/Users/me/proj-two/a.md)",
    "[a](/Users/me/proj/../other/a.md)",
    "[a](file:///Users/me/other/a.md)",
    "[a](file://otherhost/Users/me/proj/a.md)",
    "[a](docs/x.html)",
    "[a](#section)",
    "[a](/Users/me/proj)",
    "[a](/Users/me/proj/)",
    "file:///Users/me/other/a.md",
    "`[a](/Users/me/proj/a.md)`",
    "``file:///Users/me/proj/a.md`` and `/Users/me/proj/a.md`",
    "```\n[a](/Users/me/proj/a.md)\nfile:///Users/me/proj/a.md\n```\n",
    "~~~md\n[a](/Users/me/proj/a.md)\n~~~\n",
    "  ```\n[a](/Users/me/proj/a.md)\n  ```\n",
    "The file is at /Users/me/proj/a.md and [not a link] (/Users/me/proj/a.md)",
    "\\[a](/Users/me/proj/a.md)",
    "[a] and [b](",
    "a [b] c file:/ f fi file",
    "[a](/Users/me/proj/a.md",
    "Hello, world. 한글 텍스트.",
  ];
  for (const text of same) assert.equal(whole(text), text, text);
});

test("only the link is rewritten around code: a span closes, a fence closes, a blank line ends a stray backtick", () => {
  assert.equal(
    whole("`[a](/Users/me/proj/a.md)` [b](/Users/me/proj/b.md)"),
    "`[a](/Users/me/proj/a.md)` [b](b.md)");
  assert.equal(
    whole("```sh\ncat file:///Users/me/proj/a.md\n```\nthen [b](/Users/me/proj/b.md)"),
    "```sh\ncat file:///Users/me/proj/a.md\n```\nthen [b](b.md)");
  assert.equal(
    whole("a stray ` tick\n\n[b](/Users/me/proj/b.md)"),
    "a stray ` tick\n\n[b](b.md)");
  // A longer fence is closed only by a fence as long.
  assert.equal(
    whole("````\n```\n[a](/Users/me/proj/a.md)\n````\n[b](/Users/me/proj/b.md)"),
    "````\n```\n[a](/Users/me/proj/a.md)\n````\n[b](b.md)");
  // A label with code in it whose brackets are not the label's.
  assert.equal(whole("[`a[0]`](/Users/me/proj/a.md)"), "[`a[0]`](a.md)");
});

test("the same text gives the same result however the stream cuts it", () => {
  const text = [
    "Done. See [the plan](/Users/me/proj/docs/plan.md:12) and [`/Users/me/proj/docs/x.html`](file:///Users/me/proj/docs/x.html).",
    "Also file:///Users/me/proj/docs/my%20file.md, <file:///Users/me/proj/내%20문서.md> and [x](<file:///Users/me/proj/a b.md> \"t\").",
    "Not these: [ext](https://example.com/a), [out](/Users/me/other/a.md), `[c](/Users/me/proj/c.md)`, file:///etc/hosts.",
    "```",
    "[code](/Users/me/proj/code.md) file:///Users/me/proj/code.md",
    "```",
    "  ```ts",
    "const a = 1;",
    "  ```",
    "Last: [z](/Users/me/proj/z.md)",
  ].join("\n");
  const expected = whole(text);
  assert.notEqual(expected, text);
  assert.match(expected, /\[the plan\]\(docs\/plan\.md:12\)/);
  assert.match(expected, /\[`docs\/x\.html`\]\(docs\/x\.html\)/);
  assert.match(expected, /\[docs\/my file\.md\]\(<docs\/my file\.md>\)/);
  assert.match(expected, /\[내 문서\.md\]\(<내 문서\.md>\)/);
  assert.match(expected, /\[x\]\(<a b\.md> "t"\)/);
  assert.match(expected, /\[ext\]\(https:\/\/example\.com\/a\)/);
  assert.match(expected, /`\[c\]\(\/Users\/me\/proj\/c\.md\)`/);
  assert.match(expected, /\[code\]\(\/Users\/me\/proj\/code\.md\) file:\/\/\/Users\/me\/proj\/code\.md/);
  assert.match(expected, /\[z\]\(z\.md\)$/);
  const chars = [...text];
  assert.equal(pieces(chars), expected, "one character at a time");
  for (let cut = 1; cut < chars.length; cut++) {
    assert.equal(pieces([chars.slice(0, cut).join(""), chars.slice(cut).join("")]), expected, `cut at ${cut}`);
  }
  // Three pieces, every pair of cuts, over the part with the most syntax.
  const head = chars.slice(0, 260).join("");
  const reference = whole(head);
  for (let a = 1; a < 260; a += 3) {
    for (let b = a + 1; b < 260; b += 5) {
      assert.equal(pieces([head.slice(0, a), head.slice(a, b), head.slice(b)]), reference, `cuts at ${a}, ${b}`);
    }
  }
});

test("only a possible link is held back: ordinary text goes out at once, and a long candidate gives up", () => {
  const links = new LinkRewriter(CWD);
  assert.equal(links.feed("Hello there, "), "Hello there, ");
  assert.equal(links.feed("a line of text.\nAnd more "), "a line of text.\nAnd more ");
  assert.equal(links.feed("한글 문장 `code` and http://example.com/x "), "한글 문장 `code` and http://example.com/x ");
  assert.equal(links.pending, "");
  // A cut inside a link waits, and only from the link's start.
  assert.equal(links.feed("see [the doc](/Users/me"), "see ");
  assert.equal(links.pending, "[the doc](/Users/me");
  assert.equal(links.feed("/proj/a.md) ok"), "[the doc](a.md) ok");
  assert.equal(links.pending, "");
  assert.equal(links.feed("then file:///Users/me/proj/a"), "then ");
  assert.equal(links.feed(".md and fil"), "[a.md](a.md) and ");
  assert.equal(links.pending, "fil");
  assert.equal(links.feed("e is a word"), "file is a word");
  // The end of the block settles what is held: an unfinished link is text.
  assert.equal(links.feed("open [x](/Users/me/proj/a.md"), "open ");
  assert.equal(links.flush(), "[x](/Users/me/proj/a.md");
  assert.equal(links.feed("file:///Users/me/proj/b.md"), "");
  assert.equal(links.flush(), "[b.md](b.md)");
  // A "[" that never becomes a link releases after the limit.
  const stray = `[${"x".repeat(2500)}`;
  const out = links.feed(stray);
  const tail: string = links.pending;
  assert.equal(out + tail, stray);
  assert.ok(out.length >= 1 && tail.length < 2100, "the stray bracket is not held for good");
  // A fence's text goes out at once too, and its closing line is only waited for when it could be one.
  const fenced = new LinkRewriter(CWD);
  assert.equal(fenced.feed("```\ncode line\nmore code"), "```\ncode line\nmore code");
  assert.equal(fenced.feed("\n``"), "\n");
  assert.equal(fenced.pending, "``");
  assert.equal(fenced.feed("`\n[a](/Users/me/proj/a.md)"), "```\n[a](a.md)");
});

test("with a place hook, a link to an image it takes is an image piece where the link was, its `!` with it; other links stay text (owner, 2026-12-11)", () => {
  const take = (file: string): boolean => /\.(?:png|svg)$/.test(file) && !file.includes("old");
  const all = (parts: string[]): Piece[] => {
    const links = new LinkRewriter(CWD, undefined, take);
    const out: Piece[] = [];
    for (const part of parts) out.push(...links.feedPieces(part));
    out.push(...links.flushPieces());
    // Adjacent strings joined, as a reader sees them.
    return out.reduce<Piece[]>((acc, piece) => (typeof piece === "string" && typeof acc.at(-1) === "string" ? [...acc.slice(0, -1), (acc.at(-1) as string) + piece] : [...acc, piece]), []);
  };
  const text = "## Notice\n\n![notice](/Users/me/proj/out/notice.png)\n\nSee [the doc](/Users/me/proj/a.md) and `/Users/me/proj/out/chart.svg`.\n![old](/Users/me/proj/out/old.png) wow!";
  const want: Piece[] = [
    "## Notice\n\n",
    { image: "/Users/me/proj/out/notice.png", markup: "![notice](out/notice.png)" },
    "\n\nSee [the doc](a.md) and ",
    { image: "/Users/me/proj/out/chart.svg", markup: "`/Users/me/proj/out/chart.svg`" },
    ".\n![old](out/old.png) wow!",
  ];
  assert.deepEqual(all([text]), want);
  // However the stream cuts it: a `!` at a piece's end waits for what follows.
  for (let at = 1; at < text.length; at++) assert.deepEqual(all([text.slice(0, at), text.slice(at)]), want, `cut at ${at}`);
  // The string API reads an image as its link; without a hook nothing changes.
  const links = new LinkRewriter(CWD, undefined, take);
  assert.equal(links.feed("x ![n](/Users/me/proj/n.png) y") + links.flush(), "x ![n](n.png) y");
  assert.equal(whole("x ![n](/Users/me/proj/n.png) y!"), "x ![n](n.png) y!");
});

test("a folder's real path counts as the folder", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const real = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cr-links-")));
  const alias = `${real}-alias`;
  fs.symlinkSync(real, alias);
  try {
    assert.equal(whole(`[a](${real}/docs/a.md)`, alias), "[a](docs/a.md)");
    assert.equal(whole(`[a](${alias}/docs/a.md)`, alias), "[a](docs/a.md)");
  } finally {
    fs.rmSync(alias, { force: true });
    fs.rmSync(real, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a Windows folder: file:///C:/… and C:\\… paths inside it become relative with forward slashes", () => {
  const cwd = "C:\\Users\\me\\proj";
  assert.equal(whole("[a](file:///C:/Users/me/proj/docs/a%20b.md)", cwd), "[a](<docs/a b.md>)");
  assert.equal(whole("[a](C:\\Users\\me\\proj\\src\\a.ts:5)", cwd), "[a](src/a.ts:5)");
  assert.equal(whole("[a](file:///c:/users/me/proj/a.ts)", cwd), "[a](a.ts)");
  assert.equal(whole("[a](file:///C:/Users/me/other/a.ts)", cwd), "[a](file:///C:/Users/me/other/a.ts)");
  assert.equal(whole("[a](/Users/me/proj/a.ts)", cwd), "[a](/Users/me/proj/a.ts)");
});

// ---- agy's deliverables: a link to its brain folder becomes a link to a copy the app can open ------

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Deliverables, DELIVERABLE_MAX_BYTES, deliverablesFor, scratchpadDir, withoutDeliverablePaths } from "../src/providers/antigravity-cli/deliverables.ts";

function deliverableRig() {
  // The long form of the path, as the copier's own real-path calls give it (`C:\Users\RUNNER~1` is `runneradmin`).
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cr-agy-deliv-")));
  const brain = path.join(root, ".gemini", "antigravity-cli", "brain");
  const conv = path.join(brain, "0f1e2d3c-aaaa-4bbb-8ccc-123456789abc");
  const cwd = path.join(root, "proj");
  const scratch = path.join(root, "scratchpad");
  for (const dir of [conv, cwd, scratch]) fs.mkdirSync(dir, { recursive: true });
  return { root, brain, conv, cwd, scratch, done: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) };
}

test("relative media links keep their markup, stream as cards and survive recovery without copying outside paths", () => {
  const r = deliverableRig();
  try {
    const clips = path.join(r.cwd, "clips");
    fs.mkdirSync(clips);
    const media = ["take 1.mp3", "screen.AVIF", "clip.mp4"].map((file) => path.join(clips, file));
    for (const file of [...media, path.join(r.root, "out.wav"), path.join(r.cwd, ".env.png"), path.join(clips, "readme.txt")]) fs.writeFileSync(file, "local");
    fs.symlinkSync(r.conv, path.join(r.cwd, "escape"), "junction");
    fs.writeFileSync(path.join(r.conv, "out.wav"), "other");
    const good = ["[song](./clips/take%201.mp3)", "![image](clips/screen.AVIF)", "[movie](clips/clip.mp4#t=2)"];
    const bad = ["../out.wav", "%2e%2e/out.wav", "escape/out.wav", ".env.png", "missing.mp4", "https://example.org/a.mp3", "//example.org/a.mp3", "clips/readme.txt"];
    const text = [...good, ...bad.map((file) => `[link](${file})`), "`[code](clips/clip.mp4)`"].join("\n");
    for (const recover of [true, false]) {
      const copies = new Deliverables(path.join(r.scratch, "copies"));
      const links = new LinkRewriter(r.cwd, copies, recover ? undefined : () => true);
      const pieces = [...[...text].flatMap((c) => links.feedPieces(c)), ...links.flushPieces()];
      assert.deepEqual(pieces.filter((p) => typeof p !== "string").map((p) => p.image), recover ? [] : media);
      assert.equal(pieces.map((p) => typeof p === "string" ? p : p.markup).join(""), text);
      assert.deepEqual(copies.files, media);
      const missing = `[missing](${path.join(r.cwd, "missing.mp4")})`;
      assert.deepEqual([...links.feedPieces(missing), ...links.flushPieces()], ["[missing](missing.mp4)"]);
      assert.ok(!fs.existsSync(copies.dest));
    }
  } finally { r.done(); }
});

// A Windows folder is linked with forward slashes, and the title (the file's own path) has its backslashes escaped.
const hrefOf = (file: string): string => path.sep === "\\" ? file.replaceAll("\\", "/") : file;
const titleOf = (file: string): string => file.replace(/["\\]/g, "\\$&");
const urlOf = (file: string): string => path.sep === "\\" ? `file:///${file.replaceAll("\\", "/")}` : `file://${file}`;

test("a link to a local file outside the session's folders links its copy in the scratchpad; one inside the folder is unchanged", () => {
  const r = deliverableRig();
  try {
    const home = path.join(r.root, "home");
    fs.mkdirSync(home);
    const shot = path.join(r.conv, "vip_real_01_phone_wide.png");
    fs.writeFileSync(shot, "PNG-1");
    fs.writeFileSync(path.join(r.cwd, "a.md"), "inside");
    const copies = new Deliverables(path.join(r.scratch, "agy-deliverables"), { openable: [r.scratch], home });
    const copy = path.join(r.scratch, "agy-deliverables", "vip_real_01_phone_wide.png");
    const say = (text: string, cut = 7) => {
      const links = new LinkRewriter(r.cwd, copies);
      const parts: string[] = [];
      for (let i = 0; i < text.length; i += cut) parts.push(links.feed(text.slice(i, i + cut)));
      return parts.join("") + links.flush();
    };
    const asCopy = `${hrefOf(copy)} "${titleOf(shot)}"`;
    assert.equal(say(`Here: ![phone](${shot}) and [notes](${path.join(r.cwd, "a.md")}).`), `Here: ![phone](${asCopy}) and [notes](a.md).`);
    assert.equal(fs.readFileSync(copy, "utf8"), "PNG-1", "the copy is there");
    assert.equal(say(urlOf(shot)), `[vip_real_01_phone_wide.png](${asCopy})`, "a bare file:// URL too");
    assert.equal(say(`<${urlOf(shot)}>`), `[vip_real_01_phone_wide.png](${asCopy})`, "an autolink");
    assert.equal(say(`[${hrefOf(shot)}](${urlOf(shot)})`),`[vip_real_01_phone_wide.png](${asCopy})`);
    assert.equal(say(`Saved to \`${shot}\`.`), `Saved to [\`vip_real_01_phone_wide.png\`](${asCopy}).`, "a path in backticks");
    assert.equal(say(`Edit \`${path.join(r.cwd, "a.md")}\` and \`npm test\`.`), `Edit \`${path.join(r.cwd, "a.md")}\` and \`npm test\`.`, "other code spans as they are");
    // A large file already in the scratchpad is never copied and is eligible for the player.
    const movie = path.join(r.scratch, "large.mov");
    fs.writeFileSync(movie, "");
    fs.truncateSync(movie, DELIVERABLE_MAX_BYTES + 1);
    assert.equal(say(`[watch](${movie})`), `[watch](${movie})`);
    assert.ok(copies.files.includes(movie));
    // Not keyed on agy's brain folder: a file in any other folder outside the session is copied too.
    const elsewhere = path.join(r.root, "Downloads", "report.md");
    fs.mkdirSync(path.dirname(elsewhere));
    fs.writeFileSync(elsewhere, "REPORT");
    assert.equal(say(`[report](${elsewhere})`), `[report](${hrefOf(path.join(r.scratch, "agy-deliverables", "report.md"))} "${titleOf(elsewhere)}")`);
    assert.equal(fs.readFileSync(path.join(r.scratch, "agy-deliverables", "report.md"), "utf8"), "REPORT");
    // A file the app opens already (the scratchpad) is linked as it is.
    const own = path.join(r.scratch, "notes.md");
    fs.writeFileSync(own, "n");
    assert.equal(say(`[n](${own})`), `[n](${own})`);
    // The source changed: copied again. Another file of the same name keeps the first copy's name free.
    fs.writeFileSync(shot, "PNG-2-longer");
    say(`[x](${shot})`);
    assert.equal(fs.readFileSync(copy, "utf8"), "PNG-2-longer");
    const other = path.join(r.brain, "another-conversation", "vip_real_01_phone_wide.png");
    fs.mkdirSync(path.dirname(other), { recursive: true });
    fs.writeFileSync(other, "OTHER");
    const named = /\]\(([^) ]+)[ )]/.exec(say(`[y](${other})`))![1]!;
    assert.match(path.basename(named), /^vip_real_01_phone_wide-[0-9a-f]{8}\.png$/);
    assert.equal(fs.readFileSync(named, "utf8"), "OTHER");
    assert.equal(fs.readFileSync(copy, "utf8"), "PNG-2-longer", "not clobbered");
    // Never copied: secret places, key files, a link (even to a plain file), a directory, a missing or too large file.
    const secrets = [
      path.join(home, ".ssh", "id_ed25519"), path.join(home, "Library", "Keychains", "login.keychain-db"),
      path.join(home, "Documents", "앱 키 보관", "x", "key.json"), path.join(home, ".clauderipple", "config.json"),
      path.join(r.root, "app", ".env"), path.join(r.root, "app", ".env.local"), path.join(r.root, "app", "AuthKey.p8"),
      path.join(r.root, "app", "cert.pem"), path.join(r.root, "app", "release.jks"), path.join(r.root, "app", "a.p12"), path.join(r.root, "app", "tls.key"),
    ];
    for (const file of secrets) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "secret");
    }
    const link = path.join(r.conv, "link.txt");
    fs.symlinkSync(elsewhere, link);
    const big = path.join(r.conv, "big.bin");
    fs.writeFileSync(big, "");
    fs.truncateSync(big, DELIVERABLE_MAX_BYTES + 1);
    for (const target of [...secrets, link, r.conv, path.join(r.conv, "missing.png"), big]) assert.equal(say(`[z](${target})`), `[z](${target})`, target);
    const copied = fs.readdirSync(path.join(r.scratch, "agy-deliverables")).filter((name) => !name.startsWith(".")).sort();
    assert.deepEqual(copied, ["report.md", "vip_real_01_phone_wide.png", path.basename(named)].sort());
  } finally {
    r.done();
  }
});

test("the scratchpad is read from Claude Code's environment text only; without one, the git-ignored cwd folder or nothing", () => {
  const r = deliverableRig();
  try {
    const env = `# Environment\n - Primary working directory: ${r.cwd}\n - Scratchpad directory: ${r.scratch} — always use it for temporary files`;
    assert.equal(scratchpadDir([env]), r.scratch);
    assert.equal(scratchpadDir([` - Scratchpad directory: ${r.scratch}`]), r.scratch);
    assert.equal(scratchpadDir([" - Scratchpad directory: /does/not/exist"]), undefined);
    assert.equal(scratchpadDir(["nothing here"]), undefined);
    assert.equal(deliverablesFor([env], r.cwd)?.dest, path.join(r.scratch, "agy-deliverables"));
    const shot = path.join(r.conv, "x.png");
    fs.writeFileSync(shot, "X");
    // No scratchpad, a folder git does not ignore: the link is left as it is.
    assert.equal(deliverablesFor([], r.cwd)?.copy(shot), undefined);
    // Git-ignored: the copy goes there, and the link is relative like any file in the folder.
    fs.writeFileSync(path.join(r.cwd, ".gitignore"), ".agy-artifacts/\n");
    execFileSync("git", ["init", "-q", r.cwd]);
    const links = new LinkRewriter(r.cwd, deliverablesFor([], r.cwd));
    assert.equal(links.feed(`[x](${shot})`) + links.flush(), `[x](.agy-artifacts/x.png "${titleOf(shot)}")`);
    // agy is told only the copy's name, never the scratchpad.
    assert.equal(withoutDeliverablePaths(`See ![p](${r.scratch}/agy-deliverables/x.png) and ${urlOf(path.join(r.scratch, "agy-deliverables", "y.md"))}`), "See ![p](x.png) and y.md");
  } finally {
    r.done();
  }
});

test("the copier never overwrites a file it did not make, and refuses a copies folder that is a link", () => {
  const r = deliverableRig();
  try {
    const home = path.join(r.root, "home");
    fs.mkdirSync(home);
    const shot = path.join(r.conv, "chart.png");
    fs.writeFileSync(shot, "AGY");
    // The person's own file of the same name in a git-ignored `.agy-artifacts/`: no origin record.
    const dest = path.join(r.cwd, ".agy-artifacts");
    fs.mkdirSync(dest);
    fs.writeFileSync(path.join(dest, "chart.png"), "MINE");
    const copies = new Deliverables(dest, { home });
    const copy = copies.copy(shot)!;
    assert.equal(fs.readFileSync(path.join(dest, "chart.png"), "utf8"), "MINE", "kept");
    assert.match(path.basename(copy), /^chart-[0-9a-f]{8}\.png$/);
    assert.equal(fs.readFileSync(copy, "utf8"), "AGY");
    // Copied again from the same source: the same name, refreshed.
    fs.writeFileSync(shot, "AGY-2");
    assert.equal(copies.copy(shot), copy);
    assert.equal(fs.readFileSync(copy, "utf8"), "AGY-2");
    // The hashed name taken by an unrecorded file too: no copy, nothing overwritten.
    const other = path.join(r.conv, "sub", "notes.md");
    fs.mkdirSync(path.dirname(other));
    fs.writeFileSync(other, "AGY-NOTES");
    fs.writeFileSync(path.join(dest, "notes.md"), "MINE-1");
    const hashed = `notes-${crypto.createHash("sha256").update(fs.realpathSync.native(other)).digest("hex").slice(0, 8)}.md`;
    fs.writeFileSync(path.join(dest, hashed), "MINE-2");
    assert.equal(copies.copy(other), undefined);
    assert.equal(fs.readFileSync(path.join(dest, "notes.md"), "utf8"), "MINE-1");
    assert.equal(fs.readFileSync(path.join(dest, hashed), "utf8"), "MINE-2");
    // A copies folder that is a link into the project: nothing is written through it.
    const project = path.join(r.root, "elsewhere");
    fs.mkdirSync(project);
    const linked = path.join(r.scratch, "agy-deliverables");
    fs.symlinkSync(project, linked);
    assert.equal(new Deliverables(linked, { home }).copy(shot), undefined);
    assert.deepEqual(fs.readdirSync(project), []);
  } finally {
    r.done();
  }
});

test("credential files and folders are never copied: cloud and cluster logins, id_* keys, credentials, service-account keys, keystores, cookies", () => {
  const r = deliverableRig();
  try {
    const home = path.join(r.root, "home");
    fs.mkdirSync(home);
    const copies = new Deliverables(path.join(r.scratch, "agy-deliverables"), { openable: [r.scratch], home });
    const secrets = [
      path.join(home, ".aws", "credentials"), path.join(home, ".aws", "config"), path.join(home, ".config", "gcloud", "application_default_credentials.json"),
      path.join(home, ".config", "gcloud", "configurations", "config_default"), path.join(home, ".azure", "msal_token_cache.json"),
      path.join(home, ".kube", "config"), path.join(home, ".docker", "config.json"), path.join(home, ".netrc"), path.join(home, ".npmrc"),
      path.join(home, ".pypirc"), path.join(home, ".gnupg", "pubring.kbx"), path.join(r.root, "keys", "id_rsa"), path.join(r.root, "keys", "id_ed25519.pub"),
      path.join(r.root, "app", "credentials.json"), path.join(r.root, "app", "aws-credentials.txt"), path.join(r.root, "app", "my-service-account.json"),
      path.join(r.root, "app", "release.keystore"), path.join(home, "Library", "Application Support", "Google", "Chrome", "Default", "Cookies"),
      path.join(home, "Library", "Application Support", "Arc", "User Data", "Default", "Cookies-journal"), path.join(home, "Library", "Cookies", "Cookies.binarycookies"),
    ];
    for (const file of secrets) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "secret");
    }
    // A service account's key under any name, told by its content.
    const disguised = path.join(r.root, "app", "firebase-admin.json");
    fs.writeFileSync(disguised, JSON.stringify({ type: "service_account", project_id: "p", private_key: "-----BEGIN PRIVATE KEY-----" }));
    for (const file of [...secrets, disguised]) assert.equal(copies.copy(file), undefined, file);
    // An ordinary JSON deliverable is still copied.
    const data = path.join(r.conv, "results.json");
    fs.writeFileSync(data, JSON.stringify({ rows: [1, 2] }));
    assert.equal(copies.copy(data), path.join(r.scratch, "agy-deliverables", "results.json"));
  } finally {
    r.done();
  }
});
