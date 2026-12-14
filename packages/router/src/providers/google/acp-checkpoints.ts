// Persist only completed prompt boundaries. An in-flight MCP response is tied to
// its original worker and socket. Never resume a saved id past an uncommitted turn.
import fs from "node:fs";
import path from "node:path";

/** `at`: when the checkpoint was written (ms); a checkpoint older than CHECKPOINT_MAX_AGE_MS is removed. */
export type SavedSession = { key: string; sessionId: string; at: number };
const marker = (key: string) => `.ripple-${key}.json`;
const DAY = 24 * 60 * 60_000;
// A checkpoint keeps the conversation's system instructions on disk; past this a continuation
// replays its history into a fresh session instead.
export const CHECKPOINT_MAX_AGE_MS = 7 * DAY;
export const checkpointExpired = (saved: SavedSession, now = Date.now()) => saved.at < now - CHECKPOINT_MAX_AGE_MS;

/**
 * Delete the workspaces under `root` whose checkpoint has expired, opening no session: a provider
 * that stays configured but unused never reads its store. A workspace without a checkpoint is in
 * use, or is left to the next start's read().
 */
export async function expireCheckpoints(root: string, now = Date.now()) {
  const entries = await fs.promises.readdir(root, { withFileTypes: true }).catch(() => []);
  await Promise.all(entries.filter(entry => entry.isDirectory() && /^workspace-[\w-]+$/.test(entry.name)).map(async entry => {
    const cwd = path.join(root, entry.name);
    const file = (await fs.promises.readdir(cwd).catch(() => [] as string[])).find(name => /^\.ripple-[0-9a-f]{64}\.json$/.test(name));
    if (!file) return;
    try {
      const data = JSON.parse(await fs.promises.readFile(path.join(cwd, file), "utf8")) as SavedSession;
      if (typeof data.at !== "number") data.at = (await fs.promises.stat(path.join(cwd, file))).mtimeMs;
      if (checkpointExpired(data, now)) await fs.promises.rm(cwd, { recursive: true, force: true });
    } catch { /* claimed meanwhile, or unreadable: the next start's read() decides */ }
  }));
}

export class AcpCheckpoints {
  readonly root: string;
  constructor(root: string) { this.root = root; }

  read() {
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const saved = new Map<string, SavedSession>();
    for (const entry of fs.readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^workspace-[\w-]+$/.test(entry.name)) continue;
      const cwd = path.join(this.root, entry.name);
      try {
        const file = fs.readdirSync(cwd).find(name => /^\.ripple-[0-9a-f]{64}\.json$/.test(name));
        if (!file) throw new Error("No checkpoint");
        const data = JSON.parse(fs.readFileSync(path.join(cwd, file), "utf8")) as SavedSession;
        if (typeof data.sessionId === "string" && file === marker(data.key)) {
          // A checkpoint written before `at` existed is dated by its file.
          if (typeof data.at !== "number") data.at = fs.statSync(path.join(cwd, file)).mtimeMs;
          if (checkpointExpired(data)) {
            try { fs.rmSync(cwd, { recursive: true, force: true }); } catch { /* a locked file: the next start retries */ }
            continue;
          }
          saved.set(cwd, data);
          continue;
        }
      } catch { /* an interrupted turn has no committed checkpoint */ }
      // A recent workspace without a marker may belong to another active worker.
      if ((fs.statSync(cwd, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) < Date.now() - DAY) fs.rmSync(cwd, { recursive: true, force: true });
    }
    return saved;
  }

  save(cwd: string, data: SavedSession) {
    const file = path.join(cwd, marker(data.key));
    fs.writeFileSync(file + ".tmp", JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(file + ".tmp", file);
  }

  // Remove before sending anything that could advance this session. After a
  // crash it is always safer to replay than to claim a stale transcript.
  claim(cwd: string, key: string) {
    fs.unlinkSync(path.join(cwd, marker(key)));
  }
}
