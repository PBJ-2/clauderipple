// The state glyph: a ring and a dot at its centre that say what is going on, in plain shapes. It
// replaced the mascot (리플이) on 2026-11-30, when the owner dropped the character: it is a status
// light, not a logo, so it has no face and no pose, only a colour, a ring and the light of its parts.
//
// What each state shows (the tone is the palette's, so light and dark differ by tokens):
// - idle: ring and dot, still.
// - waiting: the dot pulses slowly (the judge deciding, a question for the person).
// - working: the ring a faint track with a quarter of it turning (a spinner).
// - fading / asleep: the cache running out (the ring dims and comes back) / gone (all faded).
// - warning / alarm: amber / red, the ring a gauge from twelve o'clock when there is a value;
//   alarm's dot blinks.
// - error: red, the ring broken at the lower right.
// - done: green, still.
//
// What the host allows, and so what this draws (see parts.tsx): a plain Svg image keeps its CSS
// motion and does not blink when the desktop redraws, but each redraw starts the motion over, so
// every loop opens on the drawn pose and nothing big happens in it. Nothing plays once: a part
// that lit up on arrival would go dark again on every redraw.
// One fixed string per state; only the gauge varies, in 5% steps, so a figure that creeps does not
// make a new picture every redraw. Under prefers-reduced-motion nothing moves. No filters, no
// external references, no script.
//
// Pure: no imports at run time, so node tests can load it.

import type { Palette } from './theme'

export type Signal = 'idle' | 'waiting' | 'working' | 'fading' | 'asleep' | 'warning' | 'alarm' | 'error' | 'done'
export type SignalTone = 'accent' | 'ok' | 'warn' | 'bad'
export type Detail = 'full' | 'small'

export const SIGNALS: readonly Signal[] = ['idle', 'waiting', 'working', 'fading', 'asleep', 'warning', 'alarm', 'error', 'done']

/** The grid every state is drawn on: the SVG's viewBox is `0 0 24 24` at any size. */
export const GRID = 24

/** From this size up the regular drawing; below it, heavier lines so the ring still reads. */
export const MIN_SIZE = 20

export function detailOf(size: number): Detail {
  return size < MIN_SIZE ? 'small' : 'full'
}

export const SIGNAL_TONE: Record<Signal, SignalTone> = {
  idle: 'accent',
  waiting: 'accent',
  working: 'accent',
  fading: 'accent',
  asleep: 'accent',
  warning: 'warn',
  alarm: 'bad',
  error: 'bad',
  done: 'ok',
}

/** The states whose ring is a gauge when given a value. */
export const GAUGE_SIGNALS: readonly Signal[] = ['warning', 'alarm']

/** A gauge value as drawn: whole multiples of 5 from 0 to 100. */
export function gaugeStep(percent: number): number {
  if (!Number.isFinite(percent)) return 0
  return Math.min(100, Math.max(0, Math.round(percent / 5) * 5))
}

const v = (key: keyof Palette): string => 'var(--' + key + ')'
const n = (x: number): string => String(Math.round(x * 1000) / 1000)

/** The ring's radius and line, and the dot's radius, on the 24 grid. */
const SHAPE: Record<Detail, { r: number; width: number; dot: number }> = {
  full: { r: 8.5, width: 2.6, dot: 3 },
  small: { r: 8.25, width: 3.2, dot: 3.4 },
}

/** The ring as one path from twelve o'clock, clockwise, measured 100 long: what a gauge and a break are cut from. */
function circle(r: number): string {
  return 'M12 ' + n(12 - r) + 'a' + n(r) + ' ' + n(r) + ' 0 1 1 0 ' + n(2 * r) + 'a' + n(r) + ' ' + n(r) + ' 0 1 1 0 ' + n(-2 * r)
}

/**
 * The state's markup on the 24 grid, in one `.glyph` group: the ring (and its track, where it is a
 * gauge or a spinner), then the dot. `percent` draws a gauge state's ring as a gauge.
 */
export function signalBody(signal: Signal, percent?: number, detail: Detail = 'full'): string {
  const s = SHAPE[detail]
  const tone = v(SIGNAL_TONE[signal])
  const d = circle(s.r)
  const ring = (cls: string, paint: string, extra = '') =>
    '<path class="' + cls + '" d="' + d + '" fill="none" stroke="' + paint + '" stroke-width="' + n(s.width) + '" stroke-linecap="round" pathLength="100"' + extra + '/>'
  let rings: string
  if (signal === 'error') {
    // Broken at half past four: a gap of a fifth of the ring.
    rings = ring('ring', tone, ' stroke-dasharray="27.5 20 52.5 0"')
  } else if (GAUGE_SIGNALS.includes(signal) && percent !== undefined) {
    const step = gaugeStep(percent)
    rings = step === 100
      ? ring('ring', tone)
      : ring('track', v('faint')) + (step ? ring('ring', tone, ' stroke-dasharray="' + step + ' 100"') : '')
  } else if (signal === 'working') {
    rings = ring('track', tone, ' stroke-opacity=".25"') + '<g class="spin">' + ring('ring', tone, ' stroke-dasharray="25 75"') + '</g>'
  } else rings = ring('ring', tone)
  const parts = rings + '<circle class="dot" cx="12" cy="12" r="' + n(s.dot) + '" fill="' + tone + '"/>'
  return '<g class="glyph">' + (signal === 'asleep' ? '<g opacity=".45">' + parts + '</g>' : parts) + '</g>'
}

// ---- Motion --------------------------------------------------------------------------------------

/** One endless animation: what it moves, its keyframes, how long, and its pace. */
type Move = { at: string; name: string; frames: string; seconds: number; timing?: 'linear' }

const PULSE = '0%,100%{opacity:1}50%{opacity:.25}'

function movesOf(signal: Signal): Move[] {
  switch (signal) {
    case 'waiting':
      return [{ at: '.dot', name: 'pulse', frames: PULSE, seconds: 2 }]
    case 'working':
      return [{ at: '.spin', name: 'spin', frames: '0%{transform:none}100%{transform:rotate(360deg)}', seconds: 1.2, timing: 'linear' }]
    case 'fading':
      return [{ at: '.ring', name: 'fade', frames: '0%,100%{opacity:1}50%{opacity:.3}', seconds: 4 }]
    case 'alarm':
      return [{ at: '.dot', name: 'pulse', frames: PULSE, seconds: 1 }]
    default:
      return []
  }
}

/**
 * The state's motion, for svgDoc's `css`: all of it inside a no-preference reduced-motion query,
 * so with less motion asked for the drawing is its drawn pose. '' for a state that holds still.
 */
export function signalCss(signal: Signal): string {
  const moves = movesOf(signal)
  if (!moves.length) return ''
  return (
    '.spin{transform-box:view-box;transform-origin:12px 12px}' +
    '@media (prefers-reduced-motion:no-preference){' +
    moves.map(m => '@keyframes ' + m.name + '{' + m.frames + '}' + m.at + '{animation:' + m.name + ' ' + n(m.seconds) + 's ' + (m.timing ?? 'ease-in-out') + ' infinite}').join('') + '}'
  )
}
