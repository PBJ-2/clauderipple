import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify, stripVTControlCharacters } from "node:util";
import type http from "node:http";
import type { Writable } from "node:stream";
import type { CommandCodeProvider } from "../../config.ts";
import { promptAdditions } from "../../identity.ts";
import type { Logger } from "../../log.ts";
import { envelopeFor } from "../../reasoning.ts";
import { effortOf, type RequestKind } from "../../routing.ts";
import { declaredTools, documentText, estimateTokens, isServerTool, normalizeSchema, serverToolNames, toolNameForResponses, type AnthropicBlock, type AnthropicEvent, type AnthropicRequest } from "../chatgpt/translate.ts";
import type { OpenAiOutcome } from "../openai/index.ts";
import { formatSse, OpenAiStreamMapper, toChatMessages } from "../openai/translate.ts";
import { commandCodeEffort, handleCommandCodeApi, readCommandCodeKey } from "./api.ts";
import { readCommandCodeCatalog } from "./catalog.ts";

const TIMEOUT_MS = 5 * 60_000;
const MOD_PATH = fileURLToPath(import.meta.url.replace(/index\.(ts|js)$/, "mod.$1"));
const CLI_PATH = [
  dirname(process.execPath),
  process.env.PATH,
  ...(process.platform === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin"] : []),
].filter(Boolean).join(delimiter);
const CLI_ENV = { ...process.env, PATH: CLI_PATH };
const toolAlias = (name: string): string => toolNameForResponses("ripple_" + name);

async function commandCodeExecutable(cli = "commandcode"): Promise<string | undefined> {
  const paths = cli.includes("/") || cli.includes("\\")
    ? [resolve(cli)]
    : CLI_PATH.split(delimiter).filter(Boolean).map((dir) => resolve(dir, cli));
  for (const path of paths) {
    try {
      if (!(await stat(path)).isFile()) continue;
      await access(path, constants.X_OK);
      return path;
    } catch { /* Try the next directory. */ }
  }
}

export async function commandCodeAvailable(cli?: string): Promise<boolean> {
  return Boolean(await commandCodeExecutable(cli));
}

/** Whether the provider can answer: the API transport needs the CLI's saved key, the CLI one the executable. */
export async function commandCodeReady(cfg: CommandCodeProvider): Promise<{ ok: boolean; detail: string }> {
  if (cfg.transport === "cli") {
    const ok = await commandCodeAvailable(cfg.cli);
    return { ok, detail: ok ? "CLI found" : "CLI not found" };
  }
  const ok = Boolean(await readCommandCodeKey());
  return { ok, detail: ok ? "API key from commandcode login" : "not signed in (run commandcode login)" };
}

export async function listCommandCodeModels(cli?: string, home?: string): Promise<{ id: string; name?: string; effortLevels?: string[] }[]> {
  const file = await commandCodeExecutable(cli);
  if (!file) throw new Error("Command Code CLI executable was not found.");
  let output: string;
  try {
    const { stdout } = await promisify(execFile)(file, ["--list-models", "--no-auto-update"], {
      env: CLI_ENV, timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 256 * 1024, windowsHide: true,
    });
    output = stripVTControlCharacters(stdout);
  } catch {
    throw new Error("Could not load models from Command Code CLI.");
  }

  // The CLI emits a table even when --output-format json is passed. Model rows
  // have a description column. The footer and decision models are outside this list.
  const ids = new Set<string>();
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trimStart();
    if (line.startsWith("Pass the full id") || line.startsWith("Decision models")) break;
    const id = /^([a-z0-9][a-z0-9_./:-]*)[ \t]{2,}\S/i.exec(line)?.[1];
    if (id) ids.add(id);
  }
  if (!ids.size) throw new Error("Command Code CLI returned no model IDs.");
  // Each model's display name and effort ladder, from the catalog the CLI keeps (catalog.ts). The
  // ids differ only by family suffix ("deepseek/deepseek-v4.1-flash-ultrafast"), so a list of ids
  // cut to the checklist's width reads as the same name over and over; the catalog's names do not.
  const { efforts, names } = await readCommandCodeCatalog(home);
  return Array.from(ids, (id) => {
    const name = names.get(id.toLowerCase());
    const effortLevels = efforts.get(id.toLowerCase());
    return { id, ...(name ? { name } : {}), ...(effortLevels ? { effortLevels: [...effortLevels] } : {}) };
  });
}

export type BridgeInput = {
  system: string;
  messages: { role: string; content: AnthropicBlock[] }[];
  tools: { name: string; description: string; input_schema: Record<string, unknown> }[];
};

function bridgeInput(req: AnthropicRequest, env: { p: string; m: string }, kind: RequestKind, effort?: string): BridgeInput {
  const choice = req.tool_choice;
  const tools = declaredTools(req)
    .filter((tool) => !isServerTool(tool) && choice?.type !== "none" && (choice?.type !== "tool" || choice.name === tool.name))
    .map((tool) => ({
      name: toolAlias(tool.name),
      description: tool.description ?? "",
      input_schema: normalizeSchema(tool.input_schema ?? { type: "object", properties: {} }),
    }));
  const system = toChatMessages({ ...req, messages: [] }, { model: env.m, wire: "chat", ...(effort ? { effort, caps: { reasoning: "effort" as const, effortLevels: [effort] } } : {}), ...promptAdditions(kind, {}) })[0]?.content;
  const instructions = [
    typeof system === "string" ? system : "",
    choice?.type === "any" || choice?.type === "tool" ? "You must make a tool call on this turn." : "",
    choice?.disable_parallel_tool_use ? "Make at most one tool call on this turn." : "",
  ].filter(Boolean).join("\n\n");
  const messages = req.messages.map(({ role, content }) => ({
    role: role === "assistant" ? "assistant" : "user",
    content: typeof content === "string" ? [{ type: "text", text: content }] : content.flatMap((block): AnthropicBlock[] => {
      if (block.type === "tool_use") {
        const call = block as Extract<AnthropicBlock, { type: "tool_use" }>;
        return [{ ...call, name: toolAlias(call.name) }];
      }
      if (block.type === "thinking") {
        if (!envelopeFor(block, "chat", env, () => {})) return [];
        const thinking = block as Extract<AnthropicBlock, { type: "thinking" }>;
        return [{ type: "thinking", thinking: thinking.thinking ?? "", signature: "" }];
      }
      if (block.type === "text" || block.type === "image") return [block];
      if (block.type === "document") return [{ type: "text", text: documentText(block) }];
      if (block.type === "tool_result") {
        const result = block as Extract<AnthropicBlock, { type: "tool_result" }>;
        const content = typeof result.content === "string" ? [{ type: "text", text: result.content }] : (result.content ?? []).flatMap((part): AnthropicBlock[] => {
          if (part.type === "document") return [{ type: "text", text: documentText(part) }];
          return part.type === "text" || part.type === "image" ? [part] : [];
        });
        return [{ ...result, content }];
      }
      return [];
    }),
  })).filter((message) => message.content.length > 0);
  // Claude Code sends environment and reminder blocks as separate system-role messages in
  // its history. Command Code expects context as conversation turns. Continue a neighbouring
  // user turn when possible, keeping structured tool results ahead of reminder text.
  const history: BridgeInput["messages"] = [];
  for (const message of messages) {
    const previous = history.at(-1);
    if (message.role === "user" && previous?.role === "user" && message.content.every((block) => block.type !== "tool_result")) {
      previous.content.push(...message.content);
    } else {
      history.push(message);
    }
  }
  return { system: instructions, messages: history, tools };
}

type ModelUsage = { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number };
type Frame = {
  type: string;
  tools?: string[];
  subtype?: string;
  finalText?: string;
  stopReason?: string;
  event?: { type: string; model?: string; usage?: ModelUsage; stopReason?: string; content?: AnthropicBlock[]; delta?: string; toolCallId?: string; toolName?: string };
};

function jsonResponse(res: http.ServerResponse, status: number, value: unknown): number {
  const body = JSON.stringify(value);
  const bytes = Buffer.byteLength(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": String(bytes) }).end(body);
  return bytes;
}

export async function handleCommandCode(
  res: http.ServerResponse, path: string, req: AnthropicRequest, model: string, provider: string,
  cfg: CommandCodeProvider, log: Logger, kind: RequestKind,
): Promise<OpenAiOutcome & { upstreamCalled?: false }> {
  if (cfg.transport === "cli") return handleCommandCodeCli(res, path, req, model, provider, cfg, log, kind);
  return handleCommandCodeApi(res, path, req, model, provider, cfg, log, kind, { executable: await commandCodeExecutable(cfg.cli) });
}

async function handleCommandCodeCli(
  res: http.ServerResponse, path: string, req: AnthropicRequest, model: string, provider: string,
  cfg: CommandCodeProvider, log: Logger, kind: RequestKind,
): Promise<OpenAiOutcome & { upstreamCalled?: false }> {
  if (path.startsWith("/v1/messages/count_tokens")) {
    return { status: 200, bytes: jsonResponse(res, 200, { input_tokens: estimateTokens(req) }), note: "estimated", upstreamCalled: false };
  }
  if (res.destroyed) return { status: 0, bytes: 0, note: "client closed", upstreamCalled: false };

  const env = { p: provider, m: model };
  // The CLI refuses a level the model does not list, and any level for a model without one, before it
  // sends anything ("Unknown effort \"low\". Supported: off, high, max."; "Kimi K2.6 has no adjustable
  // reasoning effort."). The same clamp as the API transport only ever hands it a listed level.
  const effort = commandCodeEffort(effortOf(req as unknown as Record<string, unknown>), cfg, model);
  const input = bridgeInput(req, env, kind, effort);
  const aliases = new Map(declaredTools(req).map((tool) => [toolAlias(tool.name), tool.name]));
  const serverTools = serverToolNames(req.tools);
  if (serverTools.size) log.warn(`command-code ${provider}: dropped server tools: ${[...serverTools].join(", ")}`);

  const mapper = new OpenAiStreamMapper(model, 0, aliases, env);
  let bytes = 0;
  let ping: NodeJS.Timeout | undefined;
  let modelStarted = false;
  const emit = (events: AnthropicEvent[]): void => {
    if (req.stream !== true || res.destroyed) return;
    for (const event of events) {
      const frame = formatSse(event);
      res.write(frame);
      bytes += Buffer.byteLength(frame);
    }
  };
  const feed = (data: Record<string, unknown>): void => emit(mapper.feed(data, "chat"));
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  res.once("close", stop);
  const deadline = setTimeout(stop, TIMEOUT_MS);
  let timedOut = false;
  controller.signal.addEventListener("abort", () => { timedOut = !res.destroyed; }, { once: true });
  let child: ReturnType<typeof spawn> | undefined;
  let closed: Promise<number | null> | undefined;
  let workDir: string | undefined;
  try {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/.test(model)) throw new Error("Invalid Command Code model ID.");
    workDir = await mkdtemp(join(tmpdir(), "clauderipple-command-code-"));
    const args = [
      "-p", "ClaudeRipple request", "--model", model, "--output-format", "json", "--max-turns", "1",
      "--no-session", "--no-skills", "--skip-onboarding", "--no-auto-update", "--permission-mode", "plan",
      "--mod", MOD_PATH,
      ...(effort && /^[a-z]+$/.test(effort) ? ["--effort", effort] : []),
    ];
    const executable = await commandCodeExecutable(cfg.cli);
    if (!executable) throw new Error("Command Code CLI was not found. Set the provider's cli path.");
    if (res.destroyed) return { status: 0, bytes: 0, note: "client closed", upstreamCalled: false };
    child = spawn(executable, args, {
      cwd: workDir,
      env: { ...CLI_ENV, COMMANDCODE_MODS_HOT_RELOAD: "0" },
      stdio: ["ignore", "pipe", "ignore", "pipe"],
      signal: controller.signal,
      killSignal: "SIGKILL",
    });
    const command = child;
    let launchError: NodeJS.ErrnoException | undefined;
    command.on("error", (error) => { launchError = error; });
    closed = new Promise<number | null>((resolve) => { command.once("close", resolve); });
    const payload = command.stdio[3] as Writable | null;
    payload?.on("error", () => { /* The child's result or exit explains an early close. */ });
    payload?.end(JSON.stringify(input));

    const readyTools = new Set(input.tools.map((tool) => tool.name));
    let ready = false;
    let final: Frame | undefined;
    let terminal: NonNullable<Frame["event"]> | undefined;
    let content: AnthropicBlock[] = [];
    let hasText = false;
    const blocked = new Map<string, string>();
    for await (const line of createInterface({ input: command.stdout!, crlfDelay: Infinity })) {
      // Command Code may print startup notices before its NDJSON.
      if (!line.startsWith("{")) continue;
      const frame = JSON.parse(line) as Frame;
      if (frame.type === "clauderipple_ready") {
        if (ready || frame.tools?.length !== readyTools.size || !frame.tools.every((name) => readyTools.has(name))) {
          throw new Error("Command Code did not activate the Claude tool list.");
        }
        ready = true;
      } else if (frame.type === "result") {
        final = frame;
      } else if (ready && frame.event) {
        const event = frame.event;
        if (event.type === "mod_error") throw new Error("Command Code reported a mod error.");
        if (event.type === "model_request_start") {
          // The CLI names the model with the catalog's spelling (`moonshotai/Kimi-K2.6` for `moonshotai/kimi-k2.6`).
          if (modelStarted || event.model?.toLowerCase() !== model.toLowerCase()) throw new Error("Command Code started an unexpected model request.");
          modelStarted = true;
          if (req.stream) {
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            emit(mapper.start());
            ping = setInterval(() => emit([{ event: "ping", data: { type: "ping" } }]), 10_000);
          }
        }
        if (!modelStarted) continue;
        if (event.type === "thinking_delta" && event.delta) feed({ choices: [{ delta: { reasoning_content: event.delta } }] });
        if (event.type === "text_delta" && event.delta) {
          hasText = true;
          feed({ choices: [{ delta: { content: event.delta } }] });
        }
        if (event.type === "model_request_end") terminal = event;
        if (event.type === "message_end") content = event.content ?? [];
        if (event.type === "tool_hook_blocked" && event.toolCallId && event.toolName) {
          blocked.set(event.toolCallId, event.toolName);
        }
      }
    }
    const code = await closed;
    if (controller.signal.aborted) throw new Error("Command Code request timed out.");
    if (launchError?.code === "ENOENT") throw new Error("Command Code CLI was not found. Set the provider's cli path.");
    if (!terminal || !final) throw new Error("Command Code did not finish a model request. Check commandcode status and the CLI version.");

    const calls = content.filter((block): block is Extract<AnthropicBlock, { type: "tool_use" }> => block.type === "tool_use");
    const ids = new Set(calls.map((call) => call.id));
    const validCalls = ids.size === calls.length && calls.every((call) => typeof call.id === "string" && call.id.length > 0
      && readyTools.has(call.name) && blocked.get(call.id) === call.name && call.input && typeof call.input === "object" && !Array.isArray(call.input));
    // The CLI exits 9 for a successful terminate with no assistant text. The complete
    // tool_use and matching blocked event are the result of that turn.
    const isToolTurn = terminal.stopReason === "tool_calls" && calls.length > 0 && validCalls
      && (code === 0 || (code === 9 && final.finalText === ""))
      && final.subtype === "success" && final.stopReason === "terminate";
    const isTextTurn = code === 0 && final.subtype === "success" && calls.length === 0
      && (terminal.stopReason === "stop" || terminal.stopReason === "length")
      && req.tool_choice?.type !== "any" && req.tool_choice?.type !== "tool";
    if ((!isToolTurn && !isTextTurn) || (req.tool_choice?.disable_parallel_tool_use && calls.length > 1)) {
      log.warn(`command-code ${provider}: incomplete response (exit=${code}, calls=${calls.length}, blocked=${blocked.size})`);
      throw new Error("Command Code did not return a complete response or valid tool call.");
    }
    if (!hasText && final.finalText) feed({ choices: [{ delta: { content: final.finalText } }] });
    if (isToolTurn) {
      feed({ choices: [{ delta: { tool_calls: calls.map((call, index) => ({
        index, id: call.id, function: { name: call.name, arguments: JSON.stringify(call.input) },
      })) } }] });
    }
    const usage = terminal.usage;
    feed({
      choices: [{ delta: {}, finish_reason: terminal.stopReason }],
      usage: {
        prompt_tokens: usage?.inputTokens ?? 0, completion_tokens: usage?.outputTokens ?? 0,
        prompt_tokens_details: { cached_tokens: usage?.cacheReadTokens ?? 0 },
      },
    });
    emit(mapper.finish());
    if (res.destroyed) return { status: 0, bytes, note: "client closed" };
    if (req.stream) res.end();
    else bytes = jsonResponse(res, 200, mapper.message());
    return {
      status: 200, bytes, messageId: mapper.messageId, stopReason: mapper.stopReason,
      usage: { input: mapper.usage.input_tokens, output: mapper.usage.output_tokens, cached: mapper.usage.cache_read_input_tokens, ...(usage?.cacheWriteTokens !== undefined ? { cacheWrite: usage.cacheWriteTokens } : {}) },
    };
  } catch (error) {
    child?.kill("SIGKILL");
    await closed;
    if (res.destroyed) return { status: 0, bytes, note: "client closed" };
    const note = timedOut ? "Command Code request timed out."
      : error instanceof SyntaxError ? "Command Code returned invalid NDJSON."
      : (error as NodeJS.ErrnoException).code ? "Command Code could not start. Check the configured CLI path and its permissions."
      : (error as Error).message;
    if (res.headersSent) {
      emit(mapper.fail(note, "api_error"));
      res.end();
    } else {
      bytes = jsonResponse(res, 502, { type: "error", error: { type: "api_error", message: note } });
    }
    return { status: 502, bytes, note, ...(!modelStarted ? { upstreamCalled: false } : {}) };
  } finally {
    clearTimeout(deadline);
    if (ping) clearInterval(ping);
    res.off("close", stop);
    if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
