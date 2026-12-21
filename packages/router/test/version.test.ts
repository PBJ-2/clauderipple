// VERSION is the only version the running code can see; the manifests are what the release is
// named after. They must agree, or an update installs a router that still reports the old number.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { VERSION } from "../src/version.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

test("VERSION matches every package manifest", () => {
  for (const manifest of ["package.json", "packages/router/package.json", "packages/cli/package.json", "packages/app/package.json"]) {
    const { version } = JSON.parse(fs.readFileSync(path.join(root, manifest), "utf8")) as { version: string };
    assert.equal(version, VERSION, `${manifest} says ${version}, src/version.ts says ${VERSION}`);
  }
});

// The one-line install pipes a downloaded script to a shell. A line that names `main` runs whatever
// main holds that day, which nobody reviewing the README can see; a list curator closed our entry
// for it (2026-12-20). Every such line names a release tag; scripts/pin-install-links.mjs moves them.
test("install commands name a release tag, never a branch", () => {
  const files = [...fs.readdirSync(root).filter(f => /^README(\.[\w-]+)?\.md$/.test(f)), "docs/RELEASE.md"];
  let seen = 0;
  for (const f of files) {
    const text = fs.readFileSync(path.join(root, f), "utf8");
    for (const m of text.matchAll(/raw\.githubusercontent\.com\/PBJ-2\/clauderipple\/([^/\s]+)\/scripts\/install\.(?:sh|ps1)/g)) {
      seen++;
      assert.match(m[1]!, /^v\d+\.\d+\.\d+$/, `${f} installs from "${m[1]}"; run scripts/pin-install-links.mjs <version>`);
    }
  }
  assert.ok(seen > 0, "no install commands found");
});
