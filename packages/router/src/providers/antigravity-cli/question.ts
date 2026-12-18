// agy's questions as Claude Code's own question card (ARCHITECTURE §4d-iii "Questions").
//
// With `clientCapabilities.elicitation.form` advertised, agy's `ask_question` tool arrives as an ACP
// `elicitation/create` request (form mode): a message and a JSON-schema `requestedSchema` whose
// properties are the answers it wants (measured 2026-12-09 on agy 1.5.27: one `q1` per question as a
// single choice, `oneOf [{const: "1", title: "red"}, …]`, beside a free-text `q1_other`). The router
// maps that schema onto Claude Code's AskUserQuestion input, ends the turn's response with a
// `tool_use` of it, and reads the person's answer back from the `tool_result` Claude Code sends next.
// No tool definition ever reaches agy: the router only translates agy's own request into a tool call
// Claude Code runs itself.

import crypto from "node:crypto";

/** The tool Claude Code renders as its question card. */
export const ASK_TOOL = "AskUserQuestion";

/** Claude Code's AskUserQuestion limits: 1–4 questions, 2–4 options each, a header of at most 12 characters. */
const MAX_QUESTIONS = 4;
const MIN_OPTIONS = 2;
const MAX_OPTIONS = 4;
const MAX_HEADER = 12;

/**
 * The router's own tool_use ids: `toolu_` and a marker, so a `tool_result` for one is recognised as the
 * person's answer to agy even after a router restart lost the question it belonged to.
 */
const ID_MARK = "agyq_";

export function questionToolId(): string {
  return `toolu_${ID_MARK}${crypto.randomBytes(12).toString("hex")}`;
}

export function isQuestionToolId(id: unknown): boolean {
  return typeof id === "string" && id.startsWith(`toolu_${ID_MARK}`);
}

/** The free-text choices a plain host's card offers for a question that has no options of its own. */
export const DECIDE_LABEL = "Let Antigravity decide";
export const SKIP_LABEL = "Skip this question";

export type AskOption = { label: string; description: string; /** Shown when the option is focused, where the card takes it (a permission card's full command or change). */ preview?: string };
/** One question of Claude Code's AskUserQuestion input; `kind: "text"` only where the host renders it. */
export type AskQuestion = { question: string; header: string; options?: AskOption[]; multiSelect?: boolean; kind?: "text" };

/** How one answer maps back onto agy's schema. */
type FieldMap = {
  /** The question as the card asked it (Claude Code keys the answer by this text). */
  question: string;
  field: string;
  kind: "choice" | "multi" | "text" | "boolean" | "number";
  /** The options' labels and the values agy asked for. */
  options: { label: string; value: string | boolean }[];
  /** agy's free-text field for an answer outside the options (`q1_other`). */
  other?: string;
  integer?: boolean;
};

export type QuestionMapping = { questions: AskQuestion[]; fields: FieldMap[] };

type Schema = { type?: unknown; title?: unknown; description?: unknown; enum?: unknown; oneOf?: unknown; anyOf?: unknown; items?: unknown };

const str = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);

/** An enum's choices, titled (`oneOf`/`anyOf` of `{const, title}`) or plain (`enum`). */
function choicesOf(schema: Schema | undefined): { label: string; value: string; description: string }[] | undefined {
  if (!schema || typeof schema !== "object") return undefined;
  const titled = Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(schema.anyOf) ? schema.anyOf : undefined;
  if (titled) {
    const out = titled.map((entry: { const?: unknown; title?: unknown; description?: unknown }) => {
      const value = typeof entry?.const === "string" ? entry.const : undefined;
      return value === undefined ? undefined : { label: str(entry.title) ?? value, value, description: str(entry.description) ?? "" };
    });
    return out.every(Boolean) ? (out as { label: string; value: string; description: string }[]) : undefined;
  }
  if (Array.isArray(schema.enum) && schema.enum.every((value) => typeof value === "string")) {
    return (schema.enum as string[]).map((value) => ({ label: value, value, description: "" }));
  }
  return undefined;
}

/** A header of at most 12 characters: the field's title when it fits, else the question cut short. */
function headerOf(title: string | undefined, question: string): string {
  if (title && title !== question && [...title].length <= MAX_HEADER) return title;
  const chars = [...question.replace(/\s+/g, " ").trim()];
  if (chars.length <= MAX_HEADER) return chars.join("");
  // Cut at a word boundary: a last word the cut split is dropped, a whole one kept.
  const cut = chars.slice(0, MAX_HEADER - 1).join("");
  const split = !/\s/.test(chars[MAX_HEADER - 1]!);
  const word = split ? cut.replace(/\s+\S*$/, "") : cut.trimEnd();
  return `${word.length >= 4 ? word : cut.trimEnd()}…`;
}

/** agy's message that only counts its questions ("The agent has 2 questions.", agy 1.5.27). */
const GENERIC_MESSAGE = /^The agent has \d+ questions?\.?$/i;

/** Whether the host's AskUserQuestion takes `kind: "text"` questions (a text box): the extended schema some hosts send. */
export function rendersTextQuestions(tool: unknown): boolean {
  const items = (tool as { input_schema?: { properties?: { questions?: { items?: { properties?: Record<string, unknown> } } } } } | undefined)
    ?.input_schema?.properties?.questions?.items?.properties;
  return !!items && typeof items === "object" && "kind" in items;
}

/** The request's AskUserQuestion tool, when Claude Code offers it on this request. */
export function askTool(tools: unknown): unknown {
  return Array.isArray(tools) ? tools.find((tool: { name?: unknown } | null) => tool?.name === ASK_TOOL) : undefined;
}

/**
 * agy's elicitation as AskUserQuestion questions, or why it does not fit the card: more than 4
 * questions, a choice with fewer than 2 or more than 4 options (or repeated labels), a field the card
 * cannot ask (an object, a nested array). A free-text field becomes a `kind: "text"` question where
 * the host renders one (`textQuestions`), else a question with two options — "Let Antigravity decide"
 * and "Skip this question" — beside the "Other" box Claude Code always adds, where the person types.
 */
export function mapElicitation(params: { message?: unknown; requestedSchema?: unknown }, textQuestions: boolean): QuestionMapping | { unfit: string } {
  const schema = params.requestedSchema as { properties?: Record<string, Schema> } | undefined;
  const message = str(params.message) ?? "Antigravity has a question.";
  const properties = schema && typeof schema.properties === "object" && schema.properties ? Object.entries(schema.properties) : [];
  if (!properties.length) return { unfit: "the question names no answer fields" };
  const names = new Set(properties.map(([name]) => name));
  // agy's free-text "other" field rides with the choice it belongs to (`q1` + `q1_other`).
  const sinks = new Map<string, string>();
  for (const [name, prop] of properties) {
    const base = name.replace(/_other$/, "");
    if (base !== name && names.has(base) && prop?.type === "string" && !choicesOf(prop)) {
      const owner = properties.find(([other]) => other === base)?.[1];
      if (owner && (choicesOf(owner) || (owner.type === "array" && choicesOf(owner.items as Schema)))) sinks.set(base, name);
    }
  }
  const sinkNames = new Set(sinks.values());
  const asked = properties.filter(([name]) => !sinkNames.has(name));
  if (asked.length > MAX_QUESTIONS) return { unfit: `${asked.length} questions (the card takes at most ${MAX_QUESTIONS})` };
  const questions: AskQuestion[] = [];
  const fields: FieldMap[] = [];
  const bare = (text: string | undefined): boolean => !text || /^q\d+$/i.test(text);
  // agy's own message for `ask_question` only counts the questions ("The agent has 1 question.",
  // measured on agy 1.5.27): it never stands in for a field's own title.
  const generic = GENERIC_MESSAGE.test(message);
  for (const [field, prop] of asked) {
    if (!prop || typeof prop !== "object") return { unfit: `field ${field} has no schema` };
    const title = str(prop.title);
    const description = str(prop.description);
    // The question: the field's description, else its title when that reads as a question (or there
    // are several to tell apart, or agy's message says nothing but the count), else agy's message. A
    // bare id ("q1") is never shown.
    let question = !bare(description) ? description! : !bare(title) && (generic || asked.length > 1 || /\?\s*$/.test(title!) || title!.length > 40) ? title! : message;
    // Claude Code keys each answer by its question's text, so two questions never read the same.
    if (questions.some((q) => q.question === question)) question = `${question} (${questions.length + 1})`;
    const header = headerOf(!bare(title) && title !== question ? title : undefined, question);
    const type = prop.type;
    const choices = type === "array" ? choicesOf(prop.items as Schema) : choicesOf(prop);
    if (choices) {
      if (choices.length < MIN_OPTIONS || choices.length > MAX_OPTIONS) return { unfit: `${choices.length} options in ${field} (the card takes ${MIN_OPTIONS}–${MAX_OPTIONS})` };
      if (new Set(choices.map((choice) => choice.label)).size !== choices.length) return { unfit: `repeated option labels in ${field}` };
      const multi = type === "array";
      questions.push({ question, header, options: choices.map((choice) => ({ label: choice.label, description: choice.description })), multiSelect: multi });
      fields.push({ question, field, kind: multi ? "multi" : "choice", options: choices.map((choice) => ({ label: choice.label, value: choice.value })), ...(sinks.has(field) ? { other: sinks.get(field)! } : {}) });
      continue;
    }
    if (type === "boolean") {
      questions.push({ question, header, options: [{ label: "Yes", description: "" }, { label: "No", description: "" }], multiSelect: false });
      fields.push({ question, field, kind: "boolean", options: [{ label: "Yes", value: true }, { label: "No", value: false }] });
      continue;
    }
    if (type === "string" || type === "number" || type === "integer") {
      questions.push(textQuestions
        ? { question, header, kind: "text" }
        : { question, header, options: [{ label: DECIDE_LABEL, description: "No answer of your own; Antigravity chooses" }, { label: SKIP_LABEL, description: "Leave this one unanswered" }], multiSelect: false });
      fields.push({ question, field, kind: type === "string" ? "text" : "number", options: [], ...(type === "integer" ? { integer: true } : {}) });
      continue;
    }
    return { unfit: `field ${field} is a ${String(type)}, which the card cannot ask` };
  }
  return { questions, fields };
}

/** agy's answer to an elicitation. */
export type ElicitAnswer = { action: "accept"; content: Record<string, string | number | boolean | string[]> } | { action: "decline" } | { action: "cancel" };

/**
 * The person's answers in Claude Code's AskUserQuestion result, by question. Measured on Claude Code
 * 2.1.339 (a recording endpoint and `claude -p` with a permission-prompt tool supplying the answers):
 * every question answered → `Your questions have been answered: "Q1"="A1", "Q2"="A2". You can now
 * continue with these answers in mind.`; with a note or a question left unanswered → `The user
 * answered: "Q1"="A1" notes: N. Read the answers carefully — …`. A multi-select answer is the labels
 * joined by ", "; an "Other" answer is the typed text. Answers may hold quotes, so each one runs to the
 * next asked question's `"Q"="`, and the last to the closing sentence.
 */
export function parseAnswers(text: string, questions: readonly string[]): Map<string, { answer: string; notes?: string }> {
  const found: { question: string; start: number; at: number }[] = [];
  // The app may serialize answers in selection order rather than question order.
  for (const question of questions) {
    const marker = `"${question}"="`;
    const at = text.indexOf(marker);
    if (at >= 0) found.push({ question, start: at + marker.length, at });
  }
  found.sort((a, b) => a.at - b.at);
  const out = new Map<string, { answer: string; notes?: string }>();
  for (let i = 0; i < found.length; i++) {
    const { question, start } = found[i]!;
    let end = i + 1 < found.length ? found[i + 1]!.at : text.length;
    if (i + 1 >= found.length) {
      const tail = /\.\s+(?:You can now continue with these answers in mind|Read the answers carefully)\b/.exec(text.slice(start));
      if (tail) end = start + tail.index;
    }
    let segment = text.slice(start, end).replace(/,\s*$/, "").trimEnd();
    let notes: string | undefined;
    const noted = /^([\s\S]*?)" notes: ([\s\S]*)$/.exec(segment);
    if (noted) {
      segment = noted[1]!;
      notes = noted[2]!.trim();
    } else segment = segment.replace(/"$/, "");
    out.set(question, { answer: segment, ...(notes ? { notes } : {}) });
  }
  return out;
}

/**
 * The questions each of the router's own cards asked in a conversation, by card id: read from the
 * AskUserQuestion calls Claude Code keeps in its assistant messages.
 */
export function cardQuestions(messages: unknown): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!Array.isArray(messages)) return out;
  for (const message of messages as { role?: unknown; content?: unknown }[]) {
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const block of message.content as { type?: unknown; id?: unknown; input?: unknown }[]) {
      if (block?.type !== "tool_use" || !isQuestionToolId(block.id)) continue;
      const asked = (block.input as { questions?: unknown } | undefined)?.questions;
      if (!Array.isArray(asked)) continue;
      out.set(block.id as string, asked.map((q: { question?: unknown } | null) => str(q?.question)).filter((q): q is string => !!q));
    }
  }
  return out;
}

/**
 * The person's answers in Claude Code's result for a card, in the router's own words — one line per
 * question, `"Q": A` with any note — and never Claude Code's own sentences around them. With the
 * card's questions unknown (a compaction dropped its message), the questions are read from the
 * result's own `"Q"="` markers (the first after Claude Code's opening, each next after the previous
 * answer's `, `), and each answer is read whole as `parseAnswers` reads it: quotes, several lines and a
 * note kept. Empty when no answer can be read.
 */
export function answerLines(text: string, questions: readonly string[]): string[] {
  const asked = questions.length ? questions : [...new Set([...text.matchAll(/(?:^|: |, )"([^"\n]+)"="/g)].map((match) => match[1]!))];
  if (!asked.length) return [];
  const parsed = parseAnswers(text, asked);
  if (!parsed.size) return [];
  return asked.map((question) => {
    const got = parsed.get(question);
    return got ? `"${question}": ${got.answer}${got.notes ? ` (note: ${got.notes})` : ""}` : `"${question}": no answer`;
  });
}

/** Whether a multi-select answer names `label` as one of its comma-separated choices. */
function takeLabel(rest: string, label: string): string | undefined {
  const parts = rest.split(", ");
  for (let i = 0; i < parts.length; i++) {
    for (let j = i + 1; j <= parts.length; j++) {
      if (parts.slice(i, j).join(", ") === label) return [...parts.slice(0, i), ...parts.slice(j)].join(", ");
    }
  }
  return undefined;
}

/**
 * The person's answer for agy: `accept` with each answered field (a choice as agy's own value, a
 * multi-select as an array, an answer outside the options in agy's free-text field, a note added to
 * that field), or `decline` when no answer could be read from the result.
 */
export function answerFor(mapping: QuestionMapping, result: string): ElicitAnswer {
  const answers = parseAnswers(result, mapping.fields.map((field) => field.question));
  if (!answers.size) return { action: "decline" };
  const content: Record<string, string | number | boolean | string[]> = {};
  for (const field of mapping.fields) {
    const got = answers.get(field.question);
    if (!got) continue;
    const { answer, notes } = got;
    const withNote = (text: string): string => (notes ? (text ? `${text} (note: ${notes})` : notes) : text);
    if (field.kind === "choice" || field.kind === "boolean") {
      const option = field.options.find((choice) => choice.label === answer);
      if (option) content[field.field] = option.value;
      if (field.other && (!option || notes)) content[field.other] = withNote(option ? "" : answer);
      else if (!option && field.kind === "choice") content[field.field] = withNote(answer);
      continue;
    }
    if (field.kind === "multi") {
      const values: string[] = [];
      let rest = answer;
      for (const option of [...field.options].sort((a, b) => b.label.length - a.label.length)) {
        const left = takeLabel(rest, option.label);
        if (left === undefined) continue;
        values.push(String(option.value));
        rest = left;
      }
      const order = field.options.map((option) => String(option.value));
      content[field.field] = values.sort((a, b) => order.indexOf(a) - order.indexOf(b));
      if (field.other && (rest || notes)) content[field.other] = withNote(rest);
      continue;
    }
    if (answer === SKIP_LABEL) continue;
    if (field.kind === "number") {
      const value = Number(answer.replace(/,/g, ""));
      if (Number.isFinite(value)) content[field.field] = field.integer ? Math.round(value) : value;
      continue;
    }
    content[field.field] = withNote(answer === DECIDE_LABEL ? "No preference; choose what you think is best." : answer);
  }
  return { action: "accept", content };
}

/** The question as answer text, where no card can be shown (a worker, a request without the tool, a schema that does not fit). */
export function questionText(params: { message?: unknown; requestedSchema?: unknown }): string {
  const lines = [str(params.message) ?? "Antigravity has a question."];
  const properties = (params.requestedSchema as { properties?: Record<string, Schema> } | undefined)?.properties ?? {};
  for (const [name, prop] of Object.entries(properties)) {
    if (/_other$/.test(name)) continue;
    const choices = prop?.type === "array" ? choicesOf(prop.items as Schema) : choicesOf(prop);
    const words = [str(prop?.description), str(prop?.title)].find((text) => text && !/^q\d+$/i.test(text));
    if (words && words !== lines[0]) lines.push(words);
    if (choices) lines.push(...choices.map((choice, i) => `${i + 1}. ${choice.label}${choice.description ? ` — ${choice.description}` : ""}`));
  }
  return lines.join("\n");
}
