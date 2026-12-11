// Keeps agy's own subagents out of router sessions (ARCHITECTURE §4d-iii "Native subagents").
//
// agy can start subagents of its own (`invoke_subagent`), on a model of its choosing: they bypass
// the person's worker rules (the dashboard ladder, its tiers and domains), and the Claude app never
// lists them. agy's documented customisation (a `PreToolUse` hook in a `.agents/hooks.json` of a
// workspace folder) can refuse a tool before it runs. The router owns a folder holding only that
// hook and adds it to each agy process it starts (`agy acp --add-dir <folder>`): no global agy
// setting, nothing in the person's project, and agy itself unmodified. Measured 2026-12-10 on agy
// 1.5.28 (Gemini 4 Hydrogen): the call fails at once ("tool call denied by pre-tool hook: …"), no
// subagent is registered, and agy goes on with the turn.

import fs from "node:fs";
import path from "node:path";

/** agy's tool that starts one of its own subagents (agy 1.5.28). */
export const NATIVE_SUBAGENT_TOOL = "invoke_subagent";

/**
 * What agy is told when its subagent call is refused: our words, a tool result, never a system
 * position. In a session that has the ripple worker tools (a main session) it names them.
 */
export const NATIVE_SUBAGENT_REFUSAL =
  "Your own subagents are off in this session. Delegate through the ripple tools delegate_worker or delegate_workers, which follow the worker rules the person set. Where they are not offered, do the work yourself.";

/**
 * The same refusal in a session without those tools (a worker, a compaction): naming tools it does not
 * have sent a worker looking for them (2026-12-11), so it says only to do the work itself.
 */
export const NATIVE_SUBAGENT_REFUSAL_SOLO =
  "Your own subagents are off in this session, and no tool for delegating work is offered here. Do the work yourself.";

/** The router's folder for the hook, under its home: the one for a process that has the ripple worker tools. */
export function guardDir(home: string): string {
  return path.join(home, "antigravity-agent", "guard");
}

/** The folder beside it for a process without those tools: its hook has the refusal that does not name them. */
export function soloGuardDir(guard: string): string {
  return path.join(path.dirname(guard), "guard-solo");
}

/**
 * The `hooks.json` that refuses `invoke_subagent`. The command prints agy's decision and nothing
 * else; it needs no interpreter (`sh -c` on POSIX, `cmd /c` on Windows, as agy runs hooks). The
 * refusal holds no character either shell treats specially (no quote of its own, `%`, `&`, `|`,
 * `<`, `>`, `^`), which the test checks. `workers`: the process has the ripple worker tools.
 */
export function guardHooks(platform: NodeJS.Platform = process.platform, workers = true): string {
  const decision = JSON.stringify({ decision: "deny", reason: workers ? NATIVE_SUBAGENT_REFUSAL : NATIVE_SUBAGENT_REFUSAL_SOLO });
  const command = platform === "win32" ? `echo ${decision}` : `printf '%s' '${decision}'`;
  return JSON.stringify({
    "clauderipple-no-native-subagents": {
      PreToolUse: [{ matcher: NATIVE_SUBAGENT_TOOL, hooks: [{ type: "command", command, timeout: 10 }] }],
    },
  }, null, 2) + "\n";
}

/**
 * Write the guard folder if it is missing or differs, and return it; undefined when it cannot be
 * written (the process then starts without it, and the caller logs that once).
 */
export function ensureGuard(dir: string, platform: NodeJS.Platform = process.platform, workers = true): string | undefined {
  const file = path.join(dir, ".agents", "hooks.json");
  const want = guardHooks(platform, workers);
  try {
    if (fs.readFileSync(file, "utf8") === want) return dir;
  } catch { /* missing: written below */ }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, want, { mode: 0o600 });
    fs.renameSync(temp, file);
    return dir;
  } catch {
    return undefined;
  }
}
