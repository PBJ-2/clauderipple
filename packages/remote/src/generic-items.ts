// Records of a kind the host does not know become a plain `generic_item` (genericItemsV1) instead of vanishing, and
// known private or bookkeeping records stay out. Pure: desktop.ts (transcripts) and sessions.ts (the SDK stream) ask.
// Nothing of a record travels wholesale: its kind, its id, and visible text, cut and with credentials masked.
import { GENERIC_DETAIL_CHARS, GENERIC_PREVIEW_CHARS, type GenericItemBody } from "./protocol.ts";
import { redactCredentials } from "./tool-labels.ts";

type RecordValue = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KIND_CHARS = 64;

/**
 * Top-level transcript records that are the engine's or the app's own bookkeeping (titles, request logs, cost, file
 * history, links, ownership): never conversation, never drawn. Read from the transcripts on this computer, 2026-12-08.
 */
const PRIVATE_RECORDS: ReadonlySet<string> = new Set([
  "summary", "data-flow-records", "data-flow-incomplete", "api-request", "api-request-blob", "api-request-shape",
  "queue-operation", "last-prompt", "custom-title", "ai-title", "atis-latch", "agent-name", "bridge-session", "mode",
  "permission-mode", "relocated", "file-history-snapshot", "file-history-delta", "frame-link", "tools-used", "pr-link",
  "cost-state", "artifact-autoreact-ledger", "artifact-comment-monitor", "derived-from", "session-owner", "progress", "tag",
]);
/** Record types the conversion reads itself (an `attachment` is context the engine gives the model: see below). */
const READ_RECORDS: ReadonlySet<string> = new Set(["user", "assistant", "result", "system", "attachment"]);
/** `system` lines the host either converts (turn_duration) or deliberately leaves out: hook summaries, retries, compaction marks, command echoes. */
const KNOWN_SYSTEM: ReadonlySet<string> = new Set([
  "turn_duration", "stop_hook_summary", "api_error", "api_retry", "compact_boundary", "microcompact_boundary",
  "local_command", "informational", "model_refusal_fallback", "init", "status", "hook_response",
]);
/** Assistant content blocks the conversion reads, or the API's own ones that are deliberately left out (signatures, server tool plumbing, documents). */
const KNOWN_BLOCKS: ReadonlySet<string> = new Set([
  "text", "thinking", "redacted_thinking", "tool_use", "tool_result", "image", "document",
  "server_tool_use", "web_search_tool_result", "web_fetch_tool_result", "code_execution_tool_result",
  "bash_code_execution_tool_result", "text_editor_code_execution_tool_result", "mcp_tool_use", "mcp_tool_result",
  "container_upload", "search_result", "tool_reference", "connector_text",
]);

/** A record kind as it may travel: word characters, `.`, `:` and `-`, at most 64. */
export function safeKind(...parts: unknown[]): string {
  const kind = parts.filter((part): part is string => typeof part === "string" && part !== "").join(":");
  return (kind.replace(/[^\w.:-]/g, "_").slice(0, KIND_CHARS)) || "unknown";
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** Visible text made safe to travel: terminal escapes and control characters gone, credentials masked, cut. */
export function safeText(text: string, max: number): string {
  const clean = redactCredentials(text.replace(ANSI, "").replace(CONTROL, "")).trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** The preview (and, when the text is longer, the detail) of a visible text. */
function shown(text: string): Pick<GenericItemBody, "preview" | "detail"> {
  const preview = safeText(text.replace(/\s+/g, " "), GENERIC_PREVIEW_CHARS);
  if (!preview) return {};
  const detail = safeText(text, GENERIC_DETAIL_CHARS);
  return { preview, ...(detail.replace(/\s+/g, " ") !== preview ? { detail } : {}) };
}

function item(sourceKind: string, sourceId: string, sidechain: boolean, visibility: GenericItemBody["visibility"], text = ""): GenericItemBody {
  const words = visibility === "visible" ? shown(text) : {};
  return { kind: "generic_item", sourceKind, ...(sourceId ? { sourceId } : {}), scope: sidechain ? "sidechain" : "main",
    visibility: visibility === "visible" && !words.preview ? "unknown" : visibility, ...words };
}

const str = (value: unknown): string => typeof value === "string" ? value : "";
const lineId = (r: RecordValue): string => UUID.test(str(r.uuid)) ? str(r.uuid) : "";

/**
 * What a transcript record the conversion does not read itself contributes: `null` for a kind the host reads or
 * deliberately leaves out (bookkeeping, engine context, hidden lines), a generic item for an unfamiliar one.
 * - An unknown top-level record with no uuid is bookkeeping (the conversation's records all carry one): left out.
 * - Attachments are context the engine hands the model, rendered as system or user prompt text: never drawn.
 * - A `system` line of an unknown subtype is drawn with its `content` when it is a plain message (it has a `level`
 *   and is not meta); otherwise only its kind.
 */
export function genericRecord(r: RecordValue): GenericItemBody | null {
  const type = str(r.type);
  if (!type || PRIVATE_RECORDS.has(type) || r.isMeta === true) return null;
  const id = lineId(r);
  const sidechain = r.isSidechain === true;
  if (type === "system") {
    const subtype = str(r.subtype);
    if (KNOWN_SYSTEM.has(subtype) || !id) return null;
    const plain = typeof r.content === "string" && typeof r.level === "string";
    return item(safeKind("system", subtype), id, sidechain, plain ? "visible" : "unknown", plain ? str(r.content) : "");
  }
  if (READ_RECORDS.has(type) || !id) return null;
  return item(safeKind(type), id, sidechain, "unknown");
}

/** A block's own id, when it has one that may travel as an item's identity. */
const BLOCK_ID = /^[\w-]{1,128}$/;

/**
 * Unfamiliar blocks of one assistant message: a block with its own `text` is drawn with it, any other only by kind.
 * Each block's item is keyed by the block's own `id` when it has one, else `<id>#<offset + index>`: `id` is the line's
 * uuid (or the message's id) and `offset` the blocks of the same message that came before this payload (the SDK sends
 * one message's blocks in several payloads under one id, each counting its blocks from 0).
 */
export function genericBlocks(content: readonly unknown[], id: string, sidechain = false, offset = 0): GenericItemBody[] {
  const items: GenericItemBody[] = [];
  content.forEach((value, index) => {
    const block = value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : null;
    const type = str(block?.type);
    if (!block || !type || KNOWN_BLOCKS.has(type)) return;
    const text = typeof block.text === "string" ? block.text : "";
    const own = str(block.id);
    const key = BLOCK_ID.test(own) ? own : id ? `${id}#${offset + index}` : "";
    items.push(item(safeKind("assistant.block", type), key, sidechain, text ? "visible" : "unknown", text));
  });
  return items;
}

/** A known record that did not throw but is not of the shape its kind is read in (it would otherwise vanish): its
 * kind only, never its content. */
export function genericShapeDiagnostic(r: RecordValue): GenericItemBody {
  return { ...genericDiagnostic(r, null), detail: "unexpected shape" };
}

/** A known record whose shape could not be read: its kind and the error's name only, never its content. */
export function genericDiagnostic(r: RecordValue, error: unknown): GenericItemBody {
  const name = error instanceof Error ? error.name : typeof error;
  return { kind: "generic_item", sourceKind: safeKind(str(r.type), str(r.subtype) || str((r.attachment as RecordValue | undefined)?.type)), ...(lineId(r) ? { sourceId: lineId(r) } : {}),
    scope: r.isSidechain === true ? "sidechain" : "main", visibility: "diagnostic", detail: safeText(name, 80) };
}
