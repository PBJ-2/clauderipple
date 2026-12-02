// Loaded by the Command Code CLI in its own process. Only the Claude client executes tools.
import { readFileSync, unlinkSync } from "node:fs";
import type { BridgeInput } from "./index.ts";

function readBridgeInput(): BridgeInput {
  const inputFile = process.env.CLAUDERIPPLE_COMMAND_CODE_INPUT;
  if (inputFile) {
    delete process.env.CLAUDERIPPLE_COMMAND_CODE_INPUT;
    const raw = readFileSync(inputFile, "utf8");
    try { unlinkSync(inputFile); } catch { /* temporary workDir removal cleans up too */ }
    return JSON.parse(raw) as BridgeInput;
  }
  // fd 3 is private to the child process. Prompts aren't command-line args or files.
  return JSON.parse(readFileSync(3, "utf8")) as BridgeInput;
}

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
  const { messages, system, tools } = readBridgeInput();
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
