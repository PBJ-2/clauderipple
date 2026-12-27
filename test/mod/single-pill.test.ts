// A control has one light, in its own shape: the desktop's native one is turned off wherever the
// control draws an edge of its own.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as deep from '../../packages/mod/hooks/ui/art.ts'

const read = (path: string) => readFileSync(new URL('../../packages/mod/hooks/ui/' + path, import.meta.url), 'utf8')

test('each skin fills and edges its chips under the pointer', () => {
  const lits = read('look.ts').split('\n').filter(line => /^\s+lit: \{/.test(line))
  assert.equal(lits.length, 2)
  for (const line of lits) assert.match(line, /hover: \{ borderColor[^}]*backgroundColor/, line)
})

test('every press in the band covers its control and draws its own light', () => {
  const presses = read('band.tsx').split('\n').filter(line => line.includes('press(el, '))
  assert.ok(presses.length >= 8)
  for (const line of presses) assert.match(line, /, true\)/, line)
})

test("a drawn control's light has its capsule's shape", () => {
  assert.match(deep.glowArt(100, 1), /x="1" y="1" width="98" height="24" rx="12"/)
  assert.match(deep.glowArt(60, 3), /x="3" y="3" width="54" height="20" rx="10"/)
})

// Past a capsule's round end the gloss on it read as a second outline.
test('the gloss on a lit control stays inside its capsule', () => {
  const sources = [deep.switchArt(true), deep.wordArt('Auto', true).source, deep.pillArt('Handoff', 'primary').source, deep.segmentedArt(['a', 'b'], [8, 8], 1)]
  for (const source of sources) {
    const rects = [...source.matchAll(/<rect [^>]*>/g)].map(m => m[0])
    const at = rects.findIndex(x => /fill="#fff" fill-opacity="\.1[46]"/.test(x))
    assert.ok(at > 0, source)
    const box = (x: string) => Object.fromEntries([...x.matchAll(/ (x|y|rx)="([^"]+)"/g)].map(a => [a[1], Number(a[2])])) as { x: number; y: number; rx: number }
    const gloss = box(rects[at]!), capsule = box(rects[at - 1]!)
    const apart = Math.hypot(capsule.x + capsule.rx - gloss.x - gloss.rx, capsule.y + capsule.rx - gloss.y - gloss.rx)
    assert.ok(apart + gloss.rx <= capsule.rx, rects[at])
  }
})
