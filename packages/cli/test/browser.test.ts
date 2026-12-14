// The dashboard's sign-in opens the browser from the router's own thread, so the launcher is awaited
// with a deadline: a launcher that works answers true, one that fails or hangs answers false (the GUI
// then shows the URL) and never keeps the router waiting.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openBrowserAsync } from "../src/browser.ts";

const posix = process.platform === "darwin" || process.platform === "linux";
const launcherName = process.platform === "linux" ? "xdg-open" : "open";

function withLauncher(script: string, run: () => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-browser-"));
  const file = path.join(dir, launcherName);
  fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${before ?? ""}`;
  return run().finally(() => {
    process.env.PATH = before;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
}

test("a launcher that works answers true", { skip: !posix }, async () => {
  await withLauncher("exit 0", async () => {
    assert.equal(await openBrowserAsync("https://example.test/a?b=1&c=2"), true);
  });
});

test("a launcher that fails answers false", { skip: !posix }, async () => {
  await withLauncher("exit 3", async () => {
    assert.equal(await openBrowserAsync("https://example.test/"), false);
  });
});

test("a launcher that hangs answers false at the deadline, without blocking the event loop", { skip: !posix }, async () => {
  await withLauncher("exec sleep 30", async () => {
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 20);
    const started = Date.now();
    const opened = await openBrowserAsync("https://example.test/", 300);
    clearInterval(timer);
    assert.equal(opened, false);
    assert.ok(Date.now() - started < 5_000, "answered at the deadline, not after the launcher");
    assert.ok(ticks >= 5, `the event loop kept running while the launcher hung (${ticks} ticks)`);
  });
});
