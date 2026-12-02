// The state glyph: a ring and a dot at its centre, in plain shapes, on a 56-unit grid. It replaced
// the mascot (리플이) on 2026-11-30, when the owner dropped the character: it is a status light,
// not a logo, so it has no face, only a colour and the shape of its ring.

const R = `cx="28" cy="28" r="18"`;

/** The connection banner's glyph: amber needs you, red is broken (its ring cut), faint is asleep. */
export type Mood = "warn" | "bad" | "off";

export function glyph(mood: Mood, size: number, label = ""): string {
  const a11y = label ? `role="img" aria-label="${label}"` : `aria-hidden="true"`;
  const tone = mood === "warn" ? "warn" : mood === "bad" ? "bad" : "accent";
  // Broken at half past four, a fifth of the ring, as the desktop mod's error glyph.
  const cut = mood === "bad" ? ` pathLength="100" stroke-dasharray="27.5 20 52.5 0"` : "";
  const ring = `<path d="M28 10a18 18 0 1 1 0 36a18 18 0 1 1 0 -36" fill="none" stroke="var(--${tone})" stroke-width="6" stroke-linecap="round"${cut}/>`;
  const body = ring + `<circle cx="28" cy="28" r="7" fill="var(--${tone})"/>`;
  return `<svg class="glyph" width="${size}" height="${size}" viewBox="0 0 56 56" ${a11y}>${mood === "off" ? `<g opacity="0.45">${body}</g>` : body}</svg>`;
}

/**
 * The small state glyph in lists and headers: a ring in the state's colour. Dashed = in progress,
 * warn with a dot = needs you, ok = done, faint = paused, bad = error.
 */
export function stateRing(state: string, size = 22): string {
  // Background work only (subagents, shells): the app's dark blinking dot.
  if (state === "background") return `<svg class="ring ring-background" width="${size}" height="${size}" viewBox="0 0 56 56" role="img" aria-label="Background work"><circle cx="28" cy="28" r="9" fill="var(--ink)"/></svg>`;
  if (state === "unread" || state === "read") return `<svg class="ring ring-${state}" width="${size}" height="${size}" viewBox="0 0 56 56" role="img" aria-label="${state === "unread" ? "Unread activity" : "Read"}"><circle cx="28" cy="28" r="${state === "unread" ? 9 : 8}" fill="${state === "unread" ? "var(--warn)" : "none"}" stroke="var(--${state === "unread" ? "warn" : "faint"})" stroke-width="3"/></svg>`;
  const tone = state === "waiting" ? "warn" : state === "error" ? "bad" : state === "idle" ? "ok" : state === "stopped" ? "faint" : "accent";
  const dashed = state === "running" || state === "starting";
  const body = dashed
    ? `<circle ${R} fill="none" stroke="var(--${tone})" stroke-width="6" stroke-dasharray="9.4 4.74" transform="rotate(-90 28 28)"/>`
    : `<circle ${R} fill="none" stroke="var(--${tone})" stroke-width="6"/>`;
  const dot = state === "waiting" ? `<circle cx="28" cy="28" r="6" fill="var(--warn)"/>` : "";
  return `<svg class="ring ring-${state}" width="${size}" height="${size}" viewBox="0 0 56 56" aria-hidden="true">${body}${dot}</svg>`;
}
