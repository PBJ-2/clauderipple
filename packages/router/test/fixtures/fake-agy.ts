// The scripted `agy` the Antigravity tests start (fixtures/agy-acp.mjs, fixtures/agy-usage.mjs): an
// executable named `agy` the router spawns exactly as it spawns the real CLI (`spawn(cli, ["acp", …])`,
// never through a shell).
// - POSIX: the script itself, copied and made executable (its shebang runs it).
// - Windows has no shebang and spawns no extensionless file, so `agy.exe` is a copy of node.exe that
//   loads the script as a `--import` preload (NODE_OPTIONS): the script runs its agent and exits before
//   node looks for a main script named after agy's first argument ("acp"). Node resolves that argument
//   against the cwd into argv[1], so the script puts it back (`RIPPLE_TEST_AGY_NODE_EXE`).
// A fake that cannot start would otherwise fail every test of the file one by one (and the first
// failure used to leave a server listening, so the file never ended); it is started once here instead
// and the file fails at once, saying why.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** `dir` is made if missing. `script` is a file of this folder; `probeArgs` is its harmless first call. */
export function installFakeAgy(dir: string, script = "agy-acp.mjs", probeArgs: string[] = ["acp"]): string {
  fs.mkdirSync(dir, { recursive: true });
  const source = fileURLToPath(new URL(`./${script}`, import.meta.url));
  let cli: string;
  if (process.platform === "win32") {
    cli = path.join(dir, "agy.exe");
    fs.copyFileSync(process.execPath, cli);
    process.env.RIPPLE_TEST_AGY_NODE_EXE = "1";
    process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(source).href}`.trim();
  } else {
    cli = path.join(dir, "agy");
    fs.copyFileSync(source, cli);
    fs.chmodSync(cli, 0o700);
  }
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "cr-fake-agy-probe-"));
  try {
    fs.writeFileSync(path.join(state, "usage.json"), "{}"); // the usage script answers with it
    const run = spawnSync(cli, probeArgs, { input: "", encoding: "utf8", timeout: 20_000, windowsHide: true, env: { ...process.env, RIPPLE_TEST_AGY_STATE: state } });
    if (run.error || run.status !== 0) {
      throw new Error(`the scripted agy (${cli}) cannot start on ${process.platform}: ${run.error?.message ?? `exit ${run.status}, ${run.stderr.trim().slice(0, 300)}`}`);
    }
  } finally {
    fs.rmSync(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
  return cli;
}
