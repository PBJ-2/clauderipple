// What a notification says in place of a tool id: a verb ("명령 실행") and a short object, never
// `mcp__ccd_session__start_session`. The wording matches the phone app's display names
// (apps/ripple-remote/src/display-names.ts), which cannot be imported from here; keep the two in step.
// Identifiers pass through untouched: nothing here strips Markdown, so `my_file.ts` stays `my_file.ts`.
type Lang = "ko" | "en";
const pick = (lang: Lang, ko: string, en: string): string => lang === "ko" ? ko : en;

const ACCOUNT_CONNECTOR = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const PRODUCT_WORDS: Record<string, string> = { github: "GitHub", gitlab: "GitLab", slack: "Slack", notion: "Notion", linear: "Linear", figma: "Figma", google: "Google", jira: "Jira", sentry: "Sentry", vercel: "Vercel", supabase: "Supabase", claude: "Claude", gmail: "Gmail", ios: "iOS", macos: "macOS", iphone: "iPhone", ipad: "iPad" };

/** `read_file` → "Read file", `SomeTool` → "Some tool", `iOS_Simulator` → "iOS simulator". */
export function humanWords(id: string): string {
  // A product's own capitals are not a seam between two words ("iOS"), so it is looked up before the rest is split.
  const list = id.split(/[\s_-]+/).filter(Boolean).flatMap((part) => PRODUCT_WORDS[part.toLowerCase()] ? [part] : part.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(" "));
  if (!list.length) return id;
  const [first, ...rest] = list.map((word) => PRODUCT_WORDS[word.toLowerCase()] ?? word.toLowerCase());
  return [PRODUCT_WORDS[first!.toLowerCase()] ?? first!.charAt(0).toUpperCase() + first!.slice(1), ...rest].join(" ");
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
  // A connector of the Claude account is named by its id alone, which says nothing to a reader.
  if (mcp) return ACCOUNT_CONNECTOR.test(mcp[1]!) ? humanWords(mcp[2]!) : `${humanWords(mcp[1]!)} · ${humanWords(mcp[2]!)}`;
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

const MASK = "***";
// A quoted value runs to its closing quote, or to the end when the line was cut inside it.
const VALUE = String.raw`"[^"]*(?:"|$)|'[^']*(?:'|$)|\S+`;
// One shell word: quoted and unquoted parts joined without a space (`"user":'pass'`), each quoted part to its closing quote.
const WORD = String.raw`(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s"']+)+`;
const SECRET_NAME =String.raw`(?:key|token|secret|pass(?:word|wd)?|pwd|auth|credentials?|cookie|signature|dsn)`;
const SECRET_RULES: [RegExp, string | ((...match: string[]) => string)][] = [
  // user:password@ inside a URL
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, `$1${MASK}@`],
  // a header: its value to the closing quote (or the end of the line)
  [/\b(authorization|proxy-authorization|x-api-key|api-key|x-auth-token|cookie|set-cookie)(\s*:\s*)[^"'\n]*/gi, `$1$2${MASK}`],
  [/\bBearer\s+[^\s"']+/gi, `Bearer ${MASK}`],
  [/\b(Basic)\s+[A-Za-z0-9+/=]{8,}/g, `$1 ${MASK}`],
  // --password hunter2, --token=abc, -u user:pass
  [new RegExp(String.raw`(\s--?[a-z0-9-]*${SECRET_NAME}(?:-[a-z0-9]+)*(?:=|\s+))(${VALUE})`, "gi"), `$1${MASK}`],
  // curl -u / --user / --proxy-user name:password, also with the parts quoted apart ("name":password, 'name':'password',
  // "name:password"); a bare user name is not a secret
  [new RegExp(String.raw`(\s(?:-u|-U|--user|--proxy-user)(?:=|\s+))(${WORD})`, "g"), (all, head, value) => value.includes(":") ? `${head}${MASK}` : all],
  // docker login -p VALUE / -p=VALUE, sshpass -p VALUE / -pVALUE; mysql -pVALUE (attached: `-p db` names a database)
  [new RegExp(String.raw`(\blogin\b[^|;&\n]*?\s-p(?:=|\s+))(${VALUE})`, "g"), `$1${MASK}`],
  [new RegExp(String.raw`(\bsshpass\b[^|;&\n]*?\s-p\s*)(${VALUE})`, "g"), `$1${MASK}`],
  [new RegExp(String.raw`(\b(?:mysql|mysqldump|mysqladmin|mariadb)\b[^|;&\n]*?\s-p)(?=\S)(${VALUE})`, "g"), `$1${MASK}`],
  // API_KEY=…, export GITHUB_TOKEN="…"
  [new RegExp(String.raw`(\b[A-Za-z0-9_]*${SECRET_NAME}(?:_[A-Za-z0-9]+)*=)(${VALUE})`, "gi"), `$1${MASK}`],
  // well-known token shapes
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, MASK],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*)/g, MASK],
  // a long hex string, or a long run mixing upper case, lower case and digits (a base64 key)
  [/\b[A-Fa-f0-9]{32,}\b/g, MASK],
  [/[A-Za-z0-9+_=-]{32,}/g, (run) => /[a-z]/.test(run) && /[A-Z]/.test(run) && /\d/.test(run) ? MASK : run],
];

// A commit id is not a secret, though a full one is a 40-digit hex string: as a bare argument of these git
// subcommands it is shown as its first 7 characters (what `git log --oneline` prints) instead of being masked.
// Only that: an id inside quotes, after an option that takes a value (--grep, --author, -m …), after `--`
// (paths) or part of a path is not a revision, and the masking rules treat it like any other string.
const GIT_REVISION_COMMANDS = new Set(["cherry-pick", "revert", "show", "checkout", "switch", "reset", "rebase", "log", "diff", "merge", "blame", "bisect", "describe", "rev-parse", "restore"]);
/** Options whose next word is their value, not an argument. */
const GIT_VALUE_OPTIONS = new Set(["-m", "-n", "-S", "-G", "-L", "-F", "-b", "-B", "-c", "-C", "--grep", "--author", "--committer", "--since", "--until", "--after", "--before", "--format", "--pretty", "--date", "--onto", "--message", "--max-count", "--skip", "--git-dir", "--work-tree", "--exec-path"]);
const GIT_GLOBAL_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);
const SHELL_WORD = new RegExp(WORD, "g");
const REVISION = /^([0-9a-f]{7,40})((?:[~^]\d*)*)$/i;
/** `abc…40`, `abc…40~3`, `a..b`, `a...HEAD`: each side that is a commit id is cut to 7; null when the word is not a revision. */
function shortRevision(word: string): string | null {
  let changed = false;
  const sides = word.split(/(\.{2,3})/).map((side, index) => {
    if (index % 2) return side;
    const match = REVISION.exec(side);
    if (!match || !/[a-f]/i.test(match[1]!) || match[1]!.length <= 7) return side;
    changed = true;
    return match[1]!.slice(0, 7) + match[2]!;
  });
  return changed ? sides.join("") : null;
}
const HELD_OPEN = "";
const HELD_CLOSE = "";
/** The commit ids of one git command, each swapped for a marker that no masking rule touches; the short forms go in `held`. */
function holdCommitIds(command: string, held: string[]): string {
  const words = [...command.matchAll(SHELL_WORD)];
  let index = 1; // after `git`
  while (index < words.length && words[index]![0].startsWith("-")) index += GIT_GLOBAL_VALUE_OPTIONS.has(words[index]![0]) ? 2 : 1;
  if (!GIT_REVISION_COMMANDS.has(words[index]?.[0] ?? "")) return command;
  let out = "";
  let from = 0;
  for (index++; index < words.length; index++) {
    const word = words[index]![0];
    if (word === "--") break;
    if (word.startsWith("-")) { if (GIT_VALUE_OPTIONS.has(word)) index++; continue; }
    const short = shortRevision(word);
    if (short === null) continue;
    out += command.slice(from, words[index]!.index) + HELD_OPEN + held.length + HELD_CLOSE;
    from = words[index]!.index + word.length;
    held.push(short);
  }
  return out + command.slice(from);
}

/** Hide what looks like a credential before a command or prompt leaves the computer in a notification. */
export function redactSecrets(text: string): string {
  // The secrets are masked first; a commit id that stands alone as a revision argument is set aside for that and put back short.
  const held: string[] = [];
  let out = text.includes(HELD_OPEN) ? text : text.replace(/\bgit\b[^|;&\n]*/g, (command) => holdCommitIds(command, held));
  for (const [pattern, replacement] of SECRET_RULES) out = out.replace(pattern, replacement as string);
  return held.length ? out.replace(/(\d+)/g, (_, n: string) => held[Number(n)]!) : out;
}

// A credential-like key, with words joined to it by `_` or `-` (db_password, x-api-key, GITHUB_TOKEN, client-secret).
// Whole words only: `tokens`, `author`, `passes` are not keys of a secret.
const CREDENTIAL_KEY = String.raw`(?:[A-Za-z0-9]+[_-])*(?:password|passwd|passphrase|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|authorization|auth|credentials?|cookie|session[_-]?id)(?:[_-][A-Za-z0-9]+)*`;
// key: value, "key": "value", 'key' => 'value', key=value, and JSON escaped inside a string (\"key\":\"value\").
// Only the key and the sign after it: the value is read by `credentialValueEnd`, which honors escapes inside quotes.
const CREDENTIAL_LEAD = new RegExp(String.raw`(?<![A-Za-z0-9_-])\\?["']?${CREDENTIAL_KEY}\\?["']?\s*(?:=>|[:=])\s*`, "gi");
const BARE_VALUE = /[^\s,;}&"'\\]+/y;

/**
 * Where the value that starts at `from` ends, and the quote it is written in. A quoted value runs to its closing quote,
 * stepping over escaped characters (`"ab\"cd"`); one escaped inside a JSON string (`\"ab\\\"cd\"`) is read on the
 * unescaped characters. An unclosed value runs to the end of the text. Null when no value starts there.
 */
function credentialValueEnd(text: string, from: number): { end: number; quote: string } | null {
  if (text.startsWith('\\"', from)) {
    // One level of escaping: each `\x` stands for `x`, and the inner string is read on those characters.
    let i = from + 2;
    let escaped = false;
    while (i < text.length) {
      const char = text[i] === "\\" && i + 1 < text.length ? text[i + 1]! : text[i]!;
      const start = i;
      i += text[i] === "\\" && i + 1 < text.length ? 2 : 1;
      if (escaped) { escaped = false; continue; }
      if (char === "\\") escaped = true;
      else if (char === '"' && text[start] === "\\") return { end: i, quote: '\\"' };
    }
    return { end: text.length, quote: '\\"' };
  }
  const quote = text[from];
  if (quote === '"' || quote === "'") {
    let i = from + 1;
    while (i < text.length) {
      if (text[i] === "\\") { i += 2; continue; }
      if (text[i] === quote) return { end: i + 1, quote };
      i++;
    }
    return { end: text.length, quote };
  }
  BARE_VALUE.lastIndex = from;
  return BARE_VALUE.test(text) ? { end: BARE_VALUE.lastIndex, quote: "" } : null;
}

/**
 * redactSecrets, and also the value of any credential-like key however it is written (`"password":"hunter2"`,
 * `token: abc`, `api_key=…`). For words that go to every list watcher (the live line's caption, a call's summary).
 */
export function redactCredentials(text: string): string {
  const source = redactSecrets(text);
  let out = "";
  let from = 0;
  CREDENTIAL_LEAD.lastIndex = 0;
  for (let lead = CREDENTIAL_LEAD.exec(source); lead; lead = CREDENTIAL_LEAD.exec(source)) {
    const valueStart = lead.index + lead[0].length;
    const value = credentialValueEnd(source, valueStart);
    if (!value) continue;
    out += source.slice(from, valueStart) + value.quote + MASK + value.quote;
    from = value.end;
    CREDENTIAL_LEAD.lastIndex = Math.max(value.end, CREDENTIAL_LEAD.lastIndex);
  }
  return out + source.slice(from);
}

/** A file as the folder-relative path (the host already made it so); the last segments when it is long or outside the folder. */
function fileTarget(line: string, max: number): string {
  // The home folder is `~`, never the account's name: a file directly in it reads `~/.zshrc`.
  const normal = line.replace(/\\/g, "/").replace(/^(?:\/(?:Users|home)\/[^/]+|\/root|[A-Za-z]:\/(?:Users|Documents and Settings)\/[^/]+)(?=\/|$)/i, "~");
  const segments = normal.split("/").filter((part) => part && part !== ".");
  if (!segments.length) return cutAtWord(line, max);
  const absolute = /^(?:\/|~|[A-Za-z]:)/.test(normal);
  if (!absolute && segments.join("/").length <= max) return segments.join("/");
  let keep = Math.min(absolute ? 2 : 3, segments.length);
  const text = (n: number) => (n < segments.length ? "…/" : "") + segments.slice(-n).join("/");
  while (keep > 1 && Array.from(text(keep)).length > max) keep--;
  return cutAtWord(text(keep), max);
}

/** The most useful short field of the call, from the one-line summary the host already made. */
export function toolObject(tool: string, summary: string | undefined, max = 60): string {
  const line = (summary ?? "").trim();
  if (!line) return "";
  switch (tool) {
    case "Read": case "Write": case "Edit": case "MultiEdit": case "NotebookEdit":
      return fileTarget(line, max);
    case "WebFetch":
      try { return cutAtWord(new URL(line).host || redactSecrets(line), max); } catch { return cutAtWord(redactSecrets(line), max); }
    default:
      return cutAtWord(redactSecrets(line), max);
  }
}
