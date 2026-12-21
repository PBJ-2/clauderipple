#!/usr/bin/env node
// Point every install command in the READMEs and docs/RELEASE.md at one release tag.
//
//   node scripts/pin-install-links.mjs 0.12.89
//
// The one-line install runs a downloaded script, so the line names a tag, never `main`: a reader can
// read exactly the script they are about to run, and it does not change under them. Run this in the
// release commit, with the version being released, so the tag it names holds the README that names it.
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) {
  console.error("usage: node scripts/pin-install-links.mjs <version>   (e.g. 0.12.89)");
  process.exit(2);
}
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const files = [
  ...readdirSync(root).filter(f => /^README(\.[\w-]+)?\.md$/.test(f)),
  path.join("docs", "RELEASE.md"),
];
const link = /(raw\.githubusercontent\.com\/PBJ-2\/clauderipple\/)[^/\s]+(\/scripts\/install\.(?:sh|ps1))/g;
let total = 0;
for (const f of files) {
  const file = path.join(root, f);
  const before = readFileSync(file, "utf8");
  let n = 0;
  const after = before.replace(link, (_m, head, tail) => { n++; return `${head}v${version}${tail}`; });
  if (after !== before) writeFileSync(file, after);
  total += n;
  console.log(`${f}: ${n}`);
}
if (total === 0) { console.error("no install links found"); process.exit(1); }
