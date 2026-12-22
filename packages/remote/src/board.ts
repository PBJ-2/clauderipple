// What the phone's first screen says of a session without opening it (client feature `boardV1`,
// protocol.ts SessionBoard). Pure: the caller (Sessions.list) gives the open requests the phone may
// answer and how the latest turn ended. Its contents are the person's own words and commands, so
// nothing here is ever logged or put into a push.
import type { SessionBoard } from "./protocol.ts";
import { pushLine } from "./push-content.ts";
import type { WrapUpFields } from "./wrap-up.ts";

export const BOARD_LIMITS = { title: 200, detail: 600, detailLines: 12, answer: 240, error: 200 } as const;

/** An open request `decide` would take from the phone. `atComputer`: one only the Claude app can answer (a session offer). */
export interface BoardRequest { id: string; tool: string; summary: string; input: unknown; atComputer?: boolean }
/** How the latest turn ended: its closing box, otherwise its last answer, and why it failed. `failed`: its own record says that it did, whatever the list has it as. */
export interface TurnEnd { wrap: WrapUpFields | null; answer: string; error: string; failed?: true }

type Approval = NonNullable<SessionBoard["approval"]>;

/**
 * Characters that draw nothing or reorder what is drawn, so a command can read as another one: controls
 * other than newline and tab, bidirectional and other format characters, line separators, zero-width and
 * blank-looking fillers, half a surrogate pair.
 */
const HIDDEN = /[^\P{Cc}\n\t]|[\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
const HIDDEN_ALL = new RegExp(HIDDEN.source, "gu");

function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  // Never half a character at the cut.
  return text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}
/** One line for a title: what could disguise it is taken out. */
const titleLine = (value: unknown): string => typeof value === "string"
  ? cut(value.replace(/\s+/g, " ").replace(HIDDEN_ALL, "").trim(), BOARD_LIMITS.title) : "";

/** The input field that is the whole of what a tool does, and the fields that may stand beside it unshown. */
const SHOWN: Record<string, { field: string; beside: readonly string[] }> = {
  Bash: { field: "command", beside: ["description", "timeout", "run_in_background"] },
  // The same tool on a Windows computer.
  PowerShell: { field: "command", beside: ["description", "timeout", "run_in_background"] },
  WebFetch: { field: "url", beside: ["prompt"] },
  WebSearch: { field: "query", beside: [] },
  Read: { field: "file_path", beside: ["offset", "limit"] },
};

function inputOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The text the person would approve, and whether it is everything they would approve (then the phone may offer Approve on the spot). */
function detailOf(request: BoardRequest, input: Record<string, unknown>): { detail: string; whole: boolean } {
  const shown = Object.hasOwn(SHOWN, request.tool) ? SHOWN[request.tool] : undefined;
  const exact = shown && input[shown.field];
  if (!shown || typeof exact !== "string") return { detail: cut(request.summary, BOARD_LIMITS.detail), whole: false };
  const whole = exact.trim() !== "" && exact.length <= BOARD_LIMITS.detail && exact.split("\n").length <= BOARD_LIMITS.detailLines
    && !HIDDEN.test(exact)
    && Object.keys(input).every(key => key === shown.field || shown.beside.includes(key))
    // The description is the row's title, right above the command: one that hides something vouches for nothing.
    && (input.description === undefined || typeof input.description === "string" && !HIDDEN.test(input.description));
  return { detail: whole ? exact : cut(exact, BOARD_LIMITS.detail), whole };
}

/** The oldest open request, and how many others wait behind it. `requests` come oldest first. */
export function boardApproval(requests: readonly BoardRequest[]): Approval | undefined {
  const first = requests[0];
  if (!first) return undefined;
  const base = { id: first.id, tool: first.tool, more: requests.length - 1 };
  const input = inputOf(first.input);
  if (first.atComputer || first.tool === "AskUserQuestion") {
    const title = titleLine(first.atComputer ? first.summary : Array.isArray(input.questions) ? inputOf(input.questions[0]).question : undefined);
    return { ...base, kind: "question", ...(title ? { title } : {}), whole: false };
  }
  if (first.tool === "ExitPlanMode") return { ...base, kind: "plan", whole: false };
  const title = titleLine(input.description);
  const { detail, whole } = detailOf(first, input);
  return { ...base, kind: "tool", ...(title ? { title } : {}), ...(detail ? { detail } : {}), whole };
}

/** A closing box that says something; one with every field empty is none. */
export function boardWrap(wrap: WrapUpFields | null): SessionBoard["wrap"] {
  if (!wrap || !wrap.recap && !wrap.ask && !wrap.replies.length) return undefined;
  return { recap: wrap.recap, ...(wrap.ask ? { ask: wrap.ask } : {}), ...(wrap.blocked ? { blocked: true } : {}), replies: wrap.replies.map(({ label, message }) => ({ label, message })) };
}

/** The end of a turn cut to what a board shows of it, so the cache never holds a whole answer. */
export function boardEnd(end: TurnEnd): TurnEnd {
  return { wrap: boardWrap(end.wrap) ? end.wrap : null, answer: pushLine(end.answer, BOARD_LIMITS.answer), error: cut(end.error.replace(/\s+/g, " ").trim(), BOARD_LIMITS.error), ...(end.failed ? { failed: true } : {}) };
}

/** The board of an ended turn nobody has read; undefined when nothing is known of its end. */
export function boardResult(end: TurnEnd | null | undefined, failed: boolean): SessionBoard | undefined {
  if (!end) return undefined;
  const wrap = boardWrap(end.wrap);
  const error = failed || end.failed ? end.error : "";
  // A failed turn's last words are what it was doing, or the error itself again: the reason says it alone.
  const answer = wrap || error ? "" : end.answer;
  if (!wrap && !error && !answer) return undefined;
  return { ...(wrap ? { wrap } : {}), ...(answer ? { answer } : {}), ...(error ? { error } : {}) };
}
