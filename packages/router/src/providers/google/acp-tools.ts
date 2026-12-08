// A session-local MCP server advertises the caller's tools to agy. A call completes the
// Anthropic turn as tool_use. Only the original client has the tool and can execute it.
import http from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { documentFile, documentText, toolNameForResponses, type AnthropicBlock } from "../chatgpt/translate.ts";
import type { FunctionDeclaration } from "./translate.ts";

export type ClientToolResult = Extract<AnthropicBlock, { type: "tool_result" }>;
export type ClientToolCall = {
  name: string;
  args: Record<string, unknown>;
  signal: AbortSignal;
  reply(result: ClientToolResult): boolean;
};

function resultContent(result: ClientToolResult) {
  if (typeof result.content === "string") return [{ type: "text", text: result.content }];
  return (result.content ?? []).map(block => {
    if (block.type === "text") return { type: "text", text: block.text };
    if (block.type === "image") {
      const image = block.source as { type: string; data?: string; media_type?: string };
      if (image?.type === "base64") return { type: "image", data: image.data, mimeType: image.media_type };
    }
    if (block.type === "document") {
      const file = documentFile(block);
      return file ? { type: "resource", resource: { uri: "file:///attachment", mimeType: file.mimeType, blob: file.data } } : { type: "text", text: documentText(block) };
    }
    return { type: "text", text: JSON.stringify(block) };
  });
}

export async function openToolBridge(declarations: FunctionDeclaration[], onCall: (call: ClientToolCall) => void) {
  const prefix = "mcp_client_";
  const names = new Map<string, string>();
  const tools = declarations.map(tool => {
    const name = toolNameForResponses(prefix + tool.name).slice(prefix.length);
    names.set(name, tool.name);
    return { name, description: tool.description, inputSchema: tool.parametersJsonSchema };
  });
  let allowed = new Set(names.values());
  const endpoint = "/" + randomUUID();
  const server = http.createServer(async (req, res) => {
    if (req.url !== endpoint || req.headers.origin) { res.writeHead(403).end(); return; }
    if (req.method !== "POST") { res.writeHead(405, { allow: "POST" }).end(); return; }
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 16 * 1024 * 1024) { res.writeHead(413).end(); return; }
        chunks.push(chunk);
      }
      const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (id === undefined) { res.writeHead(202).end(); return; }
      let result: unknown;
      let error: { code: number; message: string } | undefined;
      switch (method) {
        case "initialize":
          result = { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "clauderipple", version: "1" } };
          break;
        case "ping": result = {}; break;
        case "tools/list": result = { tools }; break;
        case "tools/call": {
          const args = params?.arguments ?? {};
          const name = names.get(params?.name);
          if (!name || !allowed.has(name) || typeof args !== "object" || !args || Array.isArray(args)) {
            error = { code: -32602, message: "Invalid client tool call" };
            break;
          }
          const closed = new AbortController();
          res.once("close", () => closed.abort());
          onCall({ name, args, signal: closed.signal, reply(value) {
            if (res.destroyed || res.writableEnded) return false;
            res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
              jsonrpc: "2.0", id, result: { content: resultContent(value), isError: value.is_error === true },
            }));
            return true;
          } });
          return;
        }
        default: error = { code: -32601, message: "Method not found" };
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, ...(error ? { error } : { result }) }));
    } catch {
      res.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    mcp: { type: "http" as const, name: "client", url: `http://127.0.0.1:${(server.address() as AddressInfo).port}${endpoint}`, headers: [] },
    allow(available: string[]) { allowed = new Set(available); },
    allows(title: string | null | undefined) {
      // agy 1.5.26 uses "MCP Tool <name>"; older versions used "Run mcp_client_<name>".
      const titlePrefix = ["Run " + prefix, "MCP Tool "].find(value => title?.startsWith(value));
      return Boolean(titlePrefix && allowed.has(names.get(title!.slice(titlePrefix.length)) ?? ""));
    },
    close() { server.close(); server.closeAllConnections(); },
  };
}
