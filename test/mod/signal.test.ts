import { test } from 'node:test'
import assert from 'node:assert/strict'
import { GAUGE_SIGNALS, SIGNALS, SIGNAL_TONE, detailOf, gaugeStep, signalBody, signalCss } from '../../packages/mod/hooks/ui/signal.ts'

const DETAILS = ['full', 'small'] as const

test('each state is one fixed drawing in its tone: a ring and a dot, nothing more', () => {
  for (const detail of DETAILS) {
    for (const signal of SIGNALS) {
      const body = signalBody(signal, undefined, detail)
      assert.equal(signalBody(signal, undefined, detail), body, signal)
      assert.ok(body.includes('var(--' + SIGNAL_TONE[signal] + ')'), signal)
      assert.ok(body.startsWith('<g class="glyph">'), signal)
      assert.equal((body.match(/<circle class="dot"/g) ?? []).length, 1, signal)
      // A status light, not a character: only the ring's paths and the dot, no ink drawn on it.
      assert.doesNotMatch(body, /var\(--ink\)|<rect|<ellipse|<text/, signal)
      // States that are no gauge do not change with a value.
      if (!GAUGE_SIGNALS.includes(signal)) assert.equal(signalBody(signal, 37, detail), body, signal)
    }
    // Waiting and fading are the idle drawing in motion; every state is its own drawing and motion.
    assert.equal(new Set(SIGNALS.map(signal => signalBody(signal, undefined, detail) + signalCss(signal))).size, SIGNALS.length, detail)
  }
  assert.deepEqual([12, 16, 19, 20, 28, 64].map(detailOf), ['small', 'small', 'small', 'full', 'full', 'full'])
  // The small drawing's lines are heavier.
  assert.match(signalBody('idle', undefined, 'small'), /stroke-width="3.2"/)
  assert.match(signalBody('idle', undefined, 'full'), /stroke-width="2.6"/)
})

test('nothing the host would refuse or that reaches out: no script, handlers, links, filters, SMIL', () => {
  for (const detail of DETAILS) {
    for (const signal of SIGNALS) {
      for (const markup of [signalBody(signal, 50, detail), signalCss(signal)]) {
        assert.doesNotMatch(markup, /<script|\son\w+=|href|url\(|filter|<animate|<set\b|@import/i, signal)
      }
    }
  }
})

test('the gauge moves in steps of 5%, so a creeping figure redraws the same picture', () => {
  assert.deepEqual([0, 2.4, 2.5, 61, 62.4, 62.5, 97.4, 97.5, 140, -3, NaN].map(gaugeStep), [0, 0, 5, 60, 60, 65, 95, 100, 100, 0, 0])
  for (const signal of GAUGE_SIGNALS) {
    assert.equal(signalBody(signal, 59), signalBody(signal, 61), signal)
    assert.notEqual(signalBody(signal, 60), signalBody(signal, 65), signal)
    assert.equal(new Set(Array.from({ length: 1001 }, (_, i) => signalBody(signal, i / 10))).size, 21, signal)
    // A track behind the value; empty, the track alone; full, the whole ring in the tone.
    assert.match(signalBody(signal, 50), /class="track"[^>]*stroke="var\(--faint\)"/)
    assert.match(signalBody(signal, 50), /stroke-dasharray="50 100"/)
    assert.doesNotMatch(signalBody(signal, 0), /class="ring"/)
    assert.doesNotMatch(signalBody(signal, 100), /var\(--faint\)|stroke-dasharray/)
    // Without a value the ring is whole.
    assert.doesNotMatch(signalBody(signal), /var\(--faint\)/)
  }
})

test('each state says itself: working turns, waiting and alarm pulse, error is broken, asleep is faded', () => {
  assert.match(signalBody('working'), /<g class="spin">/)
  assert.match(signalCss('working'), /\.spin\{animation:spin [\d.]+s linear infinite\}/)
  assert.match(signalCss('waiting'), /\.dot\{animation:pulse 2s/)
  assert.match(signalCss('alarm'), /\.dot\{animation:pulse 1s/)
  assert.match(signalCss('fading'), /\.ring\{animation:fade/)
  assert.match(signalBody('error'), /stroke-dasharray="27.5 20 52.5 0"/)
  assert.match(signalBody('asleep'), /<g opacity="\.45">/)
  // Still states hold still.
  for (const signal of ['idle', 'asleep', 'warning', 'error', 'done'] as const) assert.equal(signalCss(signal), '', signal)
})

test('every loop opens on the drawn pose and ends where it began, all inside a no-preference query', () => {
  const QUERY = '@media (prefers-reduced-motion:no-preference){'
  for (const signal of SIGNALS) {
    const css = signalCss(signal)
    if (!css) continue
    const at = css.indexOf(QUERY)
    assert.ok(at >= 0, signal)
    assert.doesNotMatch(css.slice(0, at), /animation|@keyframes/, signal)
    assert.ok(css.endsWith('}}'), signal)
    for (const [, name, body] of css.matchAll(/@keyframes (\w+)\{(.*?\})\}/g)) {
      const first = /^0%[^{]*\{([^}]*)\}/.exec(body!)![1]!
      assert.match(first, /^(opacity:1|transform:none|)$/, signal + ' ' + name + ' opens drawn')
      // A turn draws the same at its end; every other loop names 100% with 0%.
      if (name !== 'spin') assert.match(body!, /^0%,100%\{/, signal + ' ' + name)
      assert.ok(css.includes('{animation:' + name + ' '), name)
    }
    // Nothing plays once: a part that lit on arrival would go dark again on every redraw.
    assert.doesNotMatch(css, / 1 both| 1[,}]/, signal)
  }
})
