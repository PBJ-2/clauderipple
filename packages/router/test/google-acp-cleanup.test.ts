import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { removeWorkspace } from "../src/providers/google/acp-session.ts";
import { AcpConversations } from "../src/providers/google/acp-conversations.ts";

test("ACP waits for a Windows child to release its working directory", { skip: process.platform !== "win32", timeout: 10000 }, async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "ripple-cleanup-test-"));
  const child = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 350)"], { cwd, windowsHide: true, stdio: "ignore" });
  const closed = once(child, "close");
  t.after(async () => {
    child.kill();
    await closed;
    await fs.rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await once(child, "spawn");
  await removeWorkspace(cwd);
  await assert.rejects(fs.access(cwd), { code: "ENOENT" });
});

test("ACP workspace cleanup cannot replace the response outcome and reports failure", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ripple-drop-test-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const warnings: string[] = [];
  const sessions = new AcpConversations(home, "google-test", message => warnings.push(message));
  const session = sessions.create("test", []);
  session.dispose = async () => { throw Object.assign(new Error("test workspace locked"), { code: "EBUSY" }); };
  await assert.doesNotReject(sessions.drop(session));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /cleanup/i);
  await sessions.close();
});
