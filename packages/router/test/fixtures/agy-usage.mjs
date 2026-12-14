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
// Started as `agy.exe` (node.exe preloading this file, fake-agy.ts), node has resolved the first argument into argv[1].
const args = process.env.RIPPLE_TEST_AGY_NODE_EXE ? [path.basename(process.argv[1] ?? ""), ...process.argv.slice(2)] : process.argv.slice(2);
fs.appendFileSync(path.join(state, "calls.log"), `${args.join(" ")}\n`);
if (fs.existsSync(path.join(state, "fail"))) {
  console.error("agy: not signed in");
  process.exit(1);
}
const answer = fs.readFileSync(path.join(state, "usage.json"), "utf8");
// Started as `agy.exe`, node would go on to look for a main script named after the first argument: write
// and exit at once.
if (process.env.RIPPLE_TEST_AGY_NODE_EXE) {
  fs.writeSync(1, answer);
  process.exit(0);
}
process.stdout.write(answer);
