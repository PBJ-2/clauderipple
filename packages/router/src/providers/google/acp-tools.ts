// A turn-local MCP server advertises the caller's tools to agy. A call completes the
// Anthropic turn as tool_use. Only the original client has the tool and can execute it.
import http from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { toolNameForResponses } from "../chatgpt/translate.ts";
import type { FunctionDeclaration } from "./translate.ts";

export async function openToolBridge(declarations: FunctionDeclaration[]) {
  const prefix = "mcp_client_";
  const names = new Map<string, string>();
  const tools = declarations.map(tool => {
    const name = toolNameForResponses(prefix + tool.name).slice(prefix.length);
    names.set(name, tool.name);
    return { name, description: tool.description, inputSchema: tool.parametersJsonSchema };
  });
  const call = Promise.withResolvers<{ name: string; args: Record<string, unknown> }>();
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
          if (!names.has(params?.name) || typeof args !== "object" || !args || Array.isArray(args)) {
            error = { code: -32602, message: "Invalid client tool call" };
            break;
          }
          call.resolve({ name: names.get(params.name)!, args });
          // Hold this request until the turn ends. Giving the agent a made-up tool
          // result here would let it continue ahead of the real client's approval.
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
    call: call.promise,
    allows(title: string | null | undefined) {
      const titlePrefix = "Run " + prefix;
      return Boolean(title?.startsWith(titlePrefix) && names.has(title.slice(titlePrefix.length)));
    },
    close() { server.close(); server.closeAllConnections(); },
  };
}
