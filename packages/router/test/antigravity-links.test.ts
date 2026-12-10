// The links in the Antigravity agent's answer are rewritten to Claude's own form (ARCHITECTURE §4d-iii
// "Rendering"): relative to the session folder, as the text streams in pieces cut anywhere.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LinkRewriter } from "../src/providers/antigravity-cli/links.ts";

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
    fs.rmSync(real, { recursive: true, force: true });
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
