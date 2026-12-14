// Claude Code's background-work notifications (`<task-notification>`) as envelopes in a text (ARCHITECTURE
// §4d-iii "Notifications beside something else").
//
// A notification's report is whatever the agent wrote, and reports quote anything: a review quotes
// `<system-reminder>` blocks, Claude Code's queued-message note, closing tags (red-team round 2, 2026-12-11:
// a quoted note made the whole notification skipped, and a quoted reminder ended the notification's reminder
// at its inner closing tag, its rest read as the person's words). So a notification is bounded by Claude
// Code's own structure, never by the first closing tag met:
//
// - Claude Code 2.1.341 heads each notification ("[SYSTEM NOTIFICATION - NOT USER INPUT]\n<sentences>\n\n
//   <task-notification>…</task-notification>"), in a reminder of its own (measured 2026-12-11 with an isolated
//   `claude -p`), and 2.1.339 its `system` notifications alike. Such a notification runs to the LAST closing
//   tag before the next such head (in a reminder, the last one its reminder's closing tag follows), and its
//   reminder ends at the closing tag after that. Only a report quoting a whole head (header, sentences and
//   the opening tag) could split one.
// - Claude Code's note around the person's queued message is theirs, whatever it quotes: what it holds is
//   never a notification, and a head inside it opens none.
// - A notification with no head (an older form) is read as before: to its first closing tag.

const OPEN = "<task-notification>";
const CLOSE = "</task-notification>";
const REMINDER_OPEN = "<system-reminder>";
const REMINDER_CLOSE = "</system-reminder>";
/** A notification's head as Claude Code writes it: its header, its sentences (no tag among them), the opening tag. */
const HEADED = /\[SYSTEM NOTIFICATION - NOT USER INPUT\][^<]*<task-notification>/g;
/** Claude Code's note around a message the person sent mid-turn: its opening (in a reminder, or opening the text), its closing. */
const QUEUED_OPEN = /(?:<system-reminder>\s*|^\s*)The user sent a new message while you were working:\n/g;
const QUEUED_CLOSE = /Address the message above as you continue this turn\.(?:\n?[ \t]*<\/system-reminder>)?/g;
/** A wrapped notification's own end: its closing tag, then its reminder's. */
const WRAPPED_END = /<\/task-notification>\s*<\/system-reminder>/g;

/**
 * Notifications in a text, in order: where their envelope starts and ends (the reminder around them, when
 * there is one: `wrapped`), and each notification's body (between its tags). `headed`: Claude Code's header
 * opens it.
 */
export type NotificationSpan = { start: number; end: number; bodies: string[]; wrapped: boolean; headed: boolean };

function nextAt(re: RegExp, text: string, from: number): RegExpExecArray | null {
  re.lastIndex = from;
  return re.exec(text);
}

/** The reminder `at` lies in (its opening's index), when one is open there and opened at or after `from`. */
function enclosingReminder(text: string, at: number, from: number): number | undefined {
  const open = text.lastIndexOf(REMINDER_OPEN, at);
  if (open < from) return undefined;
  const closed = text.indexOf(REMINDER_CLOSE, open);
  return closed < 0 || closed >= at ? open : undefined;
}

/** The notifications in `text`, bounded by Claude Code's structure (see the file's head). */
export function notificationSpans(text: string): NotificationSpan[] {
  const out: NotificationSpan[] = [];
  let pos = 0;
  while (pos < text.length) {
    const queued = nextAt(QUEUED_OPEN, text, pos);
    const headed = nextAt(HEADED, text, pos);
    const bare = text.indexOf(OPEN, pos);
    if (!queued && bare < 0) break;
    const headAt = headed ? headed.index : Infinity;
    const bareAt = bare < 0 ? Infinity : bare;
    const queuedAt = queued ? queued.index : Infinity;
    if (queuedAt <= Math.min(headAt, bareAt)) {
      // The person's queued words, read elsewhere (transcript.ts `queuedWords`): skipped whole.
      const close = nextAt(QUEUED_CLOSE, text, queued!.index + queued![0].length);
      pos = close ? close.index + close[0].length : text.length;
      continue;
    }
    const tagEnd = headAt <= bareAt ? headed!.index + headed![0].length : bareAt + OPEN.length;
    if (headAt <= bareAt) {
      const head = headed!.index;
      const open = enclosingReminder(text, head, pos);
      const limit = nextAt(HEADED, text, tagEnd)?.index ?? text.length;
      const region = text.slice(tagEnd, limit);
      // In a reminder, the last closing tag its reminder's closing tag follows; else the region's last closing tag.
      let closeAt = -1;
      let end = -1;
      if (open !== undefined) {
        for (const found of region.matchAll(WRAPPED_END)) {
          closeAt = tagEnd + found.index;
          end = closeAt + found[0].length;
        }
      }
      if (closeAt < 0) {
        const last = region.lastIndexOf(CLOSE);
        if (last >= 0) {
          closeAt = tagEnd + last;
          end = closeAt + CLOSE.length;
          if (open !== undefined) {
            const shut = text.indexOf(REMINDER_CLOSE, end);
            if (shut >= 0 && shut < limit) end = shut + REMINDER_CLOSE.length;
          }
        }
      }
      if (closeAt < 0) {
        pos = tagEnd;
        continue;
      }
      out.push({ start: open ?? head, end, bodies: [text.slice(tagEnd, closeAt)], wrapped: open !== undefined, headed: true });
      pos = end;
      continue;
    }
    // No head: to the first closing tag, as before; in a reminder, every notification up to the reminder's closing tag.
    const first = text.indexOf(CLOSE, tagEnd);
    if (first < 0) {
      pos = tagEnd;
      continue;
    }
    const open = enclosingReminder(text, bareAt, pos);
    const bodies = [text.slice(tagEnd, first)];
    let end = first + CLOSE.length;
    if (open !== undefined) {
      for (;;) {
        const shut = text.indexOf(REMINDER_CLOSE, end);
        const another = text.indexOf(OPEN, end);
        if (another < 0 || (shut >= 0 && shut < another)) {
          if (shut >= 0) end = shut + REMINDER_CLOSE.length;
          break;
        }
        const close = text.indexOf(CLOSE, another + OPEN.length);
        if (close < 0) break;
        bodies.push(text.slice(another + OPEN.length, close));
        end = close + CLOSE.length;
      }
    }
    out.push({ start: open ?? bareAt, end, bodies, wrapped: open !== undefined, headed: false });
    pos = end;
  }
  return out;
}

/** `text` without the given spans. */
export function withoutSpans(text: string, spans: readonly { start: number; end: number }[]): string {
  if (!spans.length) return text;
  let out = "";
  let at = 0;
  for (const span of spans) {
    out += text.slice(at, span.start);
    at = span.end;
  }
  return out + text.slice(at);
}

/**
 * `text` without Claude Code's notifications: each one in a reminder of its own or under Claude Code's header,
 * whole, whatever its report quotes. Its other reminders are the caller's to drop (they hold no free text).
 * A bare notification with neither is left: the person may have typed one.
 */
export function withoutNotifications(text: string): string {
  if (!text.includes(OPEN)) return text;
  return withoutSpans(text, notificationSpans(text).filter((span) => span.wrapped || span.headed));
}

/**
 * The text of `tag` in a notification's body. A free-text field (`last`: the report, an event) runs to the
 * LAST closing tag of its name: the agent's words may quote the tag; the fixed fields come first.
 */
export function fieldOf(body: string, tag: string, last = false): string | undefined {
  const open = body.indexOf(`<${tag}>`);
  if (open < 0) return undefined;
  const from = open + tag.length + 2;
  const close = last ? body.lastIndexOf(`</${tag}>`) : body.indexOf(`</${tag}>`, from);
  return close < from ? undefined : body.slice(from, close).trim();
}
