#!/usr/bin/env node
// Scripted `agy usage --output-format json` (antigravity-usage.test.ts). Behaviour is chosen by files in
// $RIPPLE_TEST_AGY_STATE: `usage.json` is printed as the answer, `fail` makes the command exit 1, and
// every call appends its arguments to `calls.log`.
import fs from "node:fs";
import path from "node:path";

const state = process.env.RIPPLE_TEST_AGY_STATE;
if (!state) {
  console.error("RIPPLE_TEST_AGY_STATE is not set");
  process.exit(2);
}
fs.appendFileSync(path.join(state, "calls.log"), `${process.argv.slice(2).join(" ")}\n`);
if (fs.existsSync(path.join(state, "fail"))) {
  console.error("agy: not signed in");
  process.exit(1);
}
process.stdout.write(fs.readFileSync(path.join(state, "usage.json"), "utf8"));
