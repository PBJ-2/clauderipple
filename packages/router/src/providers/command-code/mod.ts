// Loaded by the Command Code CLI in its own process. Only the Claude client executes tools.
import { readFileSync } from "node:fs";
import type { BridgeInput } from "./index.ts";

type CommandCodeMod = {
  addTool(tool: { schema: BridgeInput["tools"][number]; readOnly: true; run: () => Promise<{ ok: false; error: string }> }): void;
  setActiveTools(names: string[]): void;
  getActiveTools(): readonly string[];
  hooks(hooks: {
    onSessionStart: () => void;
    beforeModelRequest: () => void;
    transformSystemPrompt: () => string;
    transformContext: () => BridgeInput["messages"];
    beforeToolCall: () => { block: true; terminate: true };
  }): void;
};

export default function (cmd: CommandCodeMod): void {
  // fd 3 is private to the child process. Prompts aren't command-line args or files.
  const { messages, system, tools } = JSON.parse(readFileSync(3, "utf8")) as BridgeInput;
  const names = tools.map((tool) => tool.name);
  for (const schema of tools) {
    cmd.addTool({
      schema,
      readOnly: true,
      run: async () => ({ ok: false, error: "This tool runs in Claude Code." }),
    });
  }
  cmd.hooks({
    onSessionStart: () => { cmd.setActiveTools(names); },
    beforeModelRequest: () => {
      process.stdout.write(JSON.stringify({ type: "clauderipple_ready", tools: cmd.getActiveTools() }) + "\n");
    },
    transformSystemPrompt: () => system,
    transformContext: () => messages,
    beforeToolCall: () => ({ block: true, terminate: true }),
  });
}
