// An Antigravity agent (Gemini) chat has no Claude cache to count down or keep warm: its implicit cache is
// best effort with no lifetime (2026-12-10 probe: hit at 20-45 min, missed at 60+; real chats missed at 27).
// The band shows no cache timer, no keep-warm control and no asleep/fading glyph for it, and its cache
// figure is the real share the router measured. A Claude chat is drawn exactly as before. Follows
// test/mod/live-step.test.ts for drawing the band's TSX as a plain tree.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import ts from 'typescript'
import type { StatusRequest } from '../../packages/mod/types/index.d.ts'
import type { BandActions, DashboardView, Frame } from '../../packages/mod/hooks/ui/view.ts'
type Tree = { type: string; props: Record<string, unknown>; children: (Tree | string)[] }
function h(type: string, props: Record<string, unknown> | null, ...children: unknown[]): Tree {
  const flatten = (value: unknown): (Tree | string)[] => {
    if (Array.isArray(value)) return value.flatMap(flatten)
    if (value === null || value === undefined || typeof value === 'boolean') return []
    return [typeof value === 'number' ? String(value) : value as Tree | string]
  }
  return { type, props: props ?? {}, children: children.flatMap(flatten) }
}
Object.assign(globalThis, { h })
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.includes('/packages/mod/hooks/') && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier)) {
      const url = new URL(specifier, context.parentURL)
      return next(specifier + (existsSync(new URL(url.href + '.tsx')) ? '.tsx' : '.ts'), context)
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (!url.endsWith('.tsx')) return next(url, context)
    return { format: 'module', shortCircuit: true, source: ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.React, jsxFactory: 'h' },
    }).outputText }
  },
})
const { cachePercent, routeOf } = await import('../../packages/mod/hooks/ui/view.ts')
const { bandMood, cacheFact, renderBand, renderFooter } = await import('../../packages/mod/hooks/ui/band.tsx')

const NOW = Date.parse('2026-12-10T00:00:00Z')
const EL = { Box: 'Box', Text: 'Text', Button: 'Button', Markdown: 'Markdown', Svg: 'Svg' } as unknown as Parameters<typeof renderBand>[0]
const frameOf = (surface: Frame['surface'], columns = 140): Frame => ({ surface, columns, maxRows: 12, now: NOW, appearance: 'auto', skin: 'deep', lang: 'en' })
const ROUTE = { model: 'x', provider: 'p', ok: true, resent: false, status: '200', seconds: 3 }
const noop = () => undefined
const ACTIONS: BandActions = { toggleAuto: noop, toggleWarm: noop, compact: noop, clear: noop, handoff: noop, toggleLog: noop, toggleAgents: noop, openSettings: noop, toggleEffortMenu: noop, pickEffort: noop }
/** A chat whose cache has 12 minutes left and keep-warm on, the facts the band would count down. */
const CLAUDE: DashboardView = {
  effort: { level: 'high', mode: 'auto' }, model: 'Opus 5.5', context: { percent: 30, tokens: 60_000, window: 200_000 },
  cache: { expiresAt: NOW + 12 * 60_000, ttlMs: 3_600_000 }, warm: { on: true, pings: 1, cost: 0 },
  limit: null, route: ROUTE, notice: null, auto: true, agents: { live: 0, total: 0 }, compactions: 0,
  logOpen: false, agentsOpen: false, effortMenu: false, hide: [], extras: ['context'], isWorking: false,
}
const AGY: DashboardView = { ...CLAUDE, model: 'Gemini 4 Neon', agy: true }
function treeNodes(tree: unknown): Tree[] {
  const out: Tree[] = []
  const visit = (value: unknown) => {
    if (!value || typeof value !== 'object' || !('type' in value)) return
    out.push(value as Tree)
    ;(value as Tree).children.forEach(visit)
  }
  visit(tree)
  return out
}
const hasKey = (tree: unknown, key: string): boolean => treeNodes(tree).some(n => n.props.key === key)
const treeText = (tree: unknown): string => treeNodes(tree).flatMap(n => n.children.filter((c): c is string => typeof c === 'string')).join(' ')

test('a Claude chat keeps its cache timer, keep-warm control and glyph as before', () => {
  for (const surface of ['terminal', 'desktop'] as const) {
    const band = renderBand(EL, frameOf(surface), CLAUDE, ACTIONS)
    assert.ok(hasKey(band, 'warm'), surface + ': keep-warm control')
    assert.ok(hasKey(band, 'fact-cache') || hasKey(band, 'cache'), surface + ': cache timer')
  }
  assert.ok(cacheFact(frameOf('terminal'), CLAUDE))
  assert.ok(treeText(renderFooter(EL, frameOf('terminal'), CLAUDE, { toggleAuto: noop, openSettings: noop } as never)).includes('⧗'))
  // 12 minutes left is not yet fading; once it has run out the glyph sleeps.
  assert.equal(bandMood(frameOf('desktop'), CLAUDE).signal, 'idle')
  assert.equal(bandMood(frameOf('desktop'), { ...CLAUDE, cache: { expiresAt: NOW - 1, ttlMs: 3_600_000 } }).signal, 'asleep')
  assert.equal(bandMood(frameOf('desktop'), { ...CLAUDE, cache: { expiresAt: NOW + 3 * 60_000, ttlMs: 3_600_000 }, warm: { on: false, pings: 0, cost: 0 } }).signal, 'fading')
})

test('an Antigravity agent chat shows no cache timer, no keep-warm control and no asleep or fading glyph', () => {
  for (const surface of ['terminal', 'desktop'] as const) {
    const band = renderBand(EL, frameOf(surface), AGY, ACTIONS)
    assert.ok(!hasKey(band, 'warm'), surface + ': keep-warm control')
    assert.ok(!hasKey(band, 'fact-cache') && !hasKey(band, 'cache'), surface + ': cache timer')
    // The rest of the band is still there.
    assert.ok(hasKey(band, 'auto'), surface + ': Auto')
  }
  assert.equal(cacheFact(frameOf('terminal'), AGY), null)
  assert.ok(!treeText(renderFooter(EL, frameOf('terminal'), AGY, { toggleAuto: noop, openSettings: noop } as never)).includes('⧗'))
  // The same expired and nearly-expired caches that sleep and fade a Claude glyph leave an agy one idle.
  for (const cache of [{ expiresAt: NOW - 1, ttlMs: 3_600_000 }, { expiresAt: NOW + 3 * 60_000, ttlMs: 3_600_000 }]) {
    assert.equal(bandMood(frameOf('desktop'), { ...AGY, cache, warm: { on: false, pings: 0, cost: 0 } }).signal, 'idle')
  }
})

test("an Antigravity agent chat's cache figure is the real share of the router's readings, per turn or per call", () => {
  const row: StatusRequest = { at: '2026-12-10T00:00:00.000Z', source: 'agy-gemini-4-neon', target: 'agy-gemini-4-neon', provider: 'agy', status: 200, ok: true, ms: 4_000, kind: 'messages', usage: { input: 25, cached: 75, output: 400 } }
  // A call row (note "agy call N (step M)") reads its own usage: cached over cached plus uncached.
  assert.equal(routeOf({ ...row, note: 'agy call 3 (step 7)' }).cachePct, 75)
  assert.equal(cachePercent(row.usage), 75)
  // The turn's row reads its calls' totals.
  const turn: StatusRequest = { ...row, usage: undefined, agentCalls: { n: 4, total: { input: 100, cached: 300, output: 1_600 } } }
  assert.equal(routeOf(turn).cachePct, 75)
  // A call that missed the cache entirely reads 0, not nothing.
  assert.equal(routeOf({ ...row, usage: { input: 100, cached: 0, output: 5 } }).cachePct, 0)
})
