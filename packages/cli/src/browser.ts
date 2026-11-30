// Opens a URL in the user's default browser. Shared by the CLI (sign-in commands, `ui`) and the
// router's admin API (sign-in started from the GUI).

import { execFile, execFileSync } from "node:child_process";
import { windowsPowerShellEnv } from "./windows-powershell.ts";

/** How long the platform's launcher may take; `open`/`xdg-open` return at once when they work. */
export const OPEN_BROWSER_TIMEOUT_MS = 10_000;

/** The launcher command for this platform: Windows quotes the URL PowerShell-style, the others pass it as one argument. */
function launcher(url: string): { file: string; args: string[]; options: { env?: NodeJS.ProcessEnv; windowsHide?: boolean } } {
  if (process.platform === "win32") {
    // Not `cmd /c start`: cmd treats & as a command separator, so an OAuth URL arrives truncated
    // at its first parameter and the provider answers "missing_required_parameter" (observed
    // 2026-09-14). Start-Process takes the URL as one argument, quoted PowerShell-style.
    const quoted = `'${url.replace(/'/g, "''")}'`;
    return { file: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", `Start-Process ${quoted}`], options: { env: windowsPowerShellEnv(), windowsHide: true } };
  }
  return { file: process.platform === "linux" ? "xdg-open" : "open", args: [url], options: {} };
}

/**
 * Returns false if the platform command failed or did not answer in time; the caller then shows the
 * URL instead. Blocks the caller until then (bounded): for the CLI, where nothing else is waiting.
 */
export function openBrowser(url: string): boolean {
  try {
    const { file, args, options } = launcher(url);
    execFileSync(file, args, { stdio: "ignore", timeout: OPEN_BROWSER_TIMEOUT_MS, ...options });
    return true;
  } catch {
    return false;
  }
}

/**
 * The same without blocking: the router answers every other request on its thread, and a launcher
 * that hangs (no desktop session, a stuck handler) must not stall them. False on failure or after
 * `timeoutMs`, with the launcher ended.
 */
export function openBrowserAsync(url: string, timeoutMs = OPEN_BROWSER_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const { file, args, options } = launcher(url);
      execFile(file, args, { timeout: timeoutMs, killSignal: "SIGKILL", ...options }, (error) => resolve(!error));
    } catch {
      resolve(false);
    }
  });
}
