import path from "node:path";
import type { PushEvent } from "./protocol.ts";
import { cutAtWord, redactSecrets, toolObject, toolVerb } from "./tool-labels.ts";

/** Private context, resolved locally only for devices with a push key. Never sent in clear. */
export interface PushContext { title?: string; cwd?: string; text?: string; tool?: string; summary?: string; error?: string; /** the request is a start_session offer (sessions.ts isSessionOffer): the person picks on the Claude app's card */ offer?: boolean }
export interface PushContent { v: 1; title: string; body: string }

/** Plain words of an answer: link labels and code as they are written, without the Markdown around them. */
export function pushLine(text: string, max: number): string {
  // Code is set aside first: a mark inside it is part of a name or a command (my_file.ts, *.log).
  const code: string[] = [];
  const hold = (value: string): string => `\uE000${code.push(value) - 1}\uE001`;
  // Its first words are all that is shown: a long answer is not read to its end for them.
  const plain = text.slice(0, max * 50).replace(/[\uE000\uE001]/g, "")
    .replace(/```[^\n]*\n([\s\S]*?)(?:```|$)/g, (_, block: string) => ` ${hold(block)} `)
    .replace(/`([^`\n]+)`/g, (_, span: string) => hold(span)).replace(/`/g, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]*>/g, " ").replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/gm, "")
    // Only marks that stand as a pair around words, as Markdown takes them: one inside a word is a letter of it.
    .replace(/(\*\*|~~)(?=\S)((?:(?!\n\s*\n)[\s\S])*?\S)\1/g, "$2")
    .replace(/(?<![\p{L}\p{N}*])\*(?=[^\s*])([^*\n]*[^\s*])\*(?![\p{N}*])/gu, "$1")
    .replace(/(?<![\p{L}\p{N}_])(__?)(?=[^\s_])([^\n]*?[^\s_])\1(?![\p{L}\p{N}_])/gu, "$2")
    .replace(/\uE000(\d+)\uE001/g, (_, i: string) => code[Number(i)]!)
    .replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim();
  const chars = Array.from(plain);
  return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : plain;
}

export function pushContent(event: PushEvent, lang: "ko" | "en", context: PushContext, fallback: string): PushContent {
  const title = pushLine(context.title?.trim() || path.basename(context.cwd ?? "") || "Ripple Remote", 60);
  let body = fallback;
  if (event.kind === "permission") {
    const tool = "tool" in event ? event.tool : context.tool;
    const summary = "summary" in event ? event.summary : context.summary;
    // A session offer waits for the person's pick ("New session" / "Do it here"), not for an approval: it reads as an
    // answer needed, with the session's title.
    const offer = context.offer === true && tool === "mcp__ccd_session__start_session";
    if (tool === "AskUserQuestion" || tool === "ExitPlanMode" || tool === "EnterPlanMode" || offer) {
      const label = tool === "AskUserQuestion" || offer ? (lang === "ko" ? "답변이 필요합니다" : "Answer needed")
        : tool === "ExitPlanMode" ? (lang === "ko" ? "계획 검토가 필요합니다" : "Plan review needed")
        : (lang === "ko" ? "계획 모드 전환이 필요합니다" : "Plan mode requested");
      body = [label, summary ? redactSecrets(summary) : ""].filter(Boolean).join(" · ");
    } else {
      // Ids and file names are not Markdown: the body is built from readable labels and cut here,
      // not through pushLine, which would eat the underscores of `start_session` or `my_file.ts`.
      if (tool || summary) {
        const detail = [tool ? toolVerb(tool, lang) : "", toolObject(tool ?? "", summary)].filter(Boolean).join(": ");
        return { v: 1, title, body: cutAtWord(`${lang === "ko" ? "승인 요청" : "Approval needed"} · ${detail}`, 180) };
      }
    }
  } else if (event.kind === "question") {
    // The closing box's own question is what the person answers; the fixed line says what it is.
    body = `${lang === "ko" ? "답변이 필요합니다" : "Answer needed"} · ${pushLine(event.ask, 140)}`;
  } else if (event.kind === "result") {
    if (event.ok) body = pushLine(context.text ?? "", 180) || fallback;
    else {
      const reason = "error" in event ? event.error : context.error;
      if (reason) body = `${lang === "ko" ? "실패" : "Failed"} · ${reason}`;
    }
  }
  return { v: 1, title, body: pushLine(body, 180) };
}
