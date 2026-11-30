// What a notification says in place of a tool id: a verb ("명령 실행") and a short object, never
// `mcp__ccd_session__start_session`. The wording matches the phone app's display names
// (apps/ripple-remote/src/display-names.ts), which cannot be imported from here; keep the two in step.
// Identifiers pass through untouched: nothing here strips Markdown, so `my_file.ts` stays `my_file.ts`.
import path from "node:path";

type Lang = "ko" | "en";
const pick = (lang: Lang, ko: string, en: string): string => lang === "ko" ? ko : en;

const PRODUCT_WORDS: Record<string, string> = { github: "GitHub", gitlab: "GitLab", slack: "Slack", notion: "Notion", linear: "Linear", figma: "Figma", google: "Google", jira: "Jira", sentry: "Sentry", vercel: "Vercel", supabase: "Supabase" };

/** `read_file` → "Read file", `SomeTool` → "Some tool". */
export function humanWords(id: string): string {
  const spaced = id.replace(/[_-]+/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").trim();
  if (!spaced) return id;
  const lower = spaced.toLowerCase().split(" ").map((word) => PRODUCT_WORDS[word] ?? word).join(" ");
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

/** The tool as a verb phrase a person reads. */
export function toolVerb(tool: string, lang: Lang): string {
  const name = /^mcp__visualize__(.+)$/.exec(tool)?.[1] ?? tool;
  switch (name) {
    case "Edit": case "MultiEdit": case "NotebookEdit": return pick(lang, "파일 편집", "Edit file");
    case "Write": return pick(lang, "파일 작성", "Write file");
    case "Read": return pick(lang, "파일 읽기", "Read file");
    case "Bash": case "PowerShell": return pick(lang, "명령 실행", "Run command");
    case "BashOutput": return pick(lang, "명령 출력 확인", "Check command output");
    case "KillShell": case "KillBash": return pick(lang, "명령 중지", "Stop command");
    case "Grep": case "Glob": case "LS": return pick(lang, "코드 검색", "Search code");
    case "WebSearch": return pick(lang, "웹 검색", "Search the web");
    case "WebFetch": return pick(lang, "웹 페이지 읽기", "Read web page");
    case "Task": case "Agent": return pick(lang, "워커", "Worker");
    case "TodoWrite": case "TaskCreate": case "TaskUpdate": case "TaskList": case "update_plan": return pick(lang, "할 일 정리", "Update tasks");
    case "show_widget": return pick(lang, "위젯 표시", "Show widget");
    case "Skill": return pick(lang, "스킬 사용", "Use skill");
    case "SlashCommand": return pick(lang, "명령 실행", "Run slash command");
    case "Artifact": return pick(lang, "아티팩트 게시", "Publish artifact");
    case "mcp__ccd_session__start_session": return pick(lang, "새 세션 시작", "Start new session");
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) return `${humanWords(mcp[1]!)} · ${humanWords(mcp[2]!)}`;
  return humanWords(name);
}

/** A single line cut to `max` characters, at a word boundary when one is near, with "…". */
export function cutAtWord(text: string, max: number): string {
  const chars = Array.from(text.replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim());
  if (chars.length <= max) return chars.join("");
  const head = chars.slice(0, max - 1);
  const space = head.lastIndexOf(" ");
  return (space >= Math.floor(max / 2) ? head.slice(0, space) : head).join("").trimEnd() + "…";
}

/** The most useful short field of the call, from the one-line summary the host already made. */
export function toolObject(tool: string, summary: string | undefined, max = 60): string {
  const line = (summary ?? "").trim();
  if (!line) return "";
  switch (tool) {
    case "Read": case "Write": case "Edit": case "MultiEdit": case "NotebookEdit":
      return cutAtWord(path.basename(line) || line, max);
    case "WebFetch":
      try { return cutAtWord(new URL(line).host || line, max); } catch { return cutAtWord(line, max); }
    default:
      return cutAtWord(line, max);
  }
}
