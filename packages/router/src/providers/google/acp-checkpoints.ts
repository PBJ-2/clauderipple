// Persist only completed prompt boundaries. An in-flight MCP response is tied to
// its original worker and socket. Never resume a saved id past an uncommitted turn.
import fs from "node:fs";
import path from "node:path";

export type SavedSession = { key: string; sessionId: string };
const marker = (key: string) => `.ripple-${key}.json`;
const DAY = 24 * 60 * 60_000;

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
