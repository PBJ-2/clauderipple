// The band's live step: what this chat's running Antigravity agent turn is doing now, read from the
// router's answer to the band's own request poll (`/api/requests?session=` `live`) and drawn as one
// line in the route's place while the chat works. Follows test/mod/limits.test.ts for drawing the
// band's TSX as a plain tree.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import ts from 'typescript'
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
const { liveStep } = await import('../../packages/mod/hooks/ui/view.ts')
const { renderBand, routeFact } = await import('../../packages/mod/hooks/ui/band.tsx')

const NOW = Date.parse('2026-12-09T00:00:00Z')
const EL = { Box: 'Box', Text: 'Text', Button: 'Button', Markdown: 'Markdown', Svg: 'Svg' } as unknown as Parameters<typeof renderBand>[0]
const frameOf = (surface: Frame['surface'], columns = 120): Frame => ({ surface, columns, maxRows: 12, now: NOW, appearance: 'auto', skin: 'deep', lang: 'en' })
const ROUTE = { model: 'agy-gemini-4-neon', provider: 'agy', ok: true, resent: false, status: '200', seconds: 12 }
const DASH: DashboardView = {
  effort: { level: 'high', mode: 'auto' }, model: 'agy-gemini-4-neon', context: null, cache: null, warm: { on: false, pings: 0, cost: 0 },
  limit: null, route: ROUTE, notice: null, auto: true, agents: { live: 0, total: 0 }, compactions: 0,
  logOpen: false, agentsOpen: false, effortMenu: false, hide: [], extras: [], isWorking: true,
}
const noop = () => undefined
const ACTIONS: BandActions = { toggleAuto: noop, toggleWarm: noop, compact: noop, clear: noop, handoff: noop, toggleLog: noop, toggleAgents: noop, openSettings: noop, toggleEffortMenu: noop, pickEffort: noop }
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
const treeText = (tree: unknown): string => treeNodes(tree).flatMap(n => n.children.filter((c): c is string => typeof c === 'string')).join(' ')
const byKey = (tree: unknown, key: string): Tree | undefined => treeNodes(tree).find(n => n.props.key === key)

test('the live step is read from the router\'s answer as one line, and is nothing when the router sends none', () => {
  assert.equal(liveStep({ requests: [], live: { line: '▶ npm test', at: NOW } }), '▶ npm test')
  assert.equal(liveStep({ requests: [], live: { line: '  📖 File\n  src/a.ts  ', at: NOW } }), '📖 File src/a.ts')
  for (const body of [{ requests: [] }, { live: null }, { live: { line: 3 } }, { live: { line: '  ' } }, null, 'text', []]) {
    assert.equal(liveStep(body), null, JSON.stringify(body))
  }
  // Kept to 200 characters, an emoji never cut in half.
  const long = liveStep({ live: { line: '✎ ' + 'x'.repeat(400) } })!
  assert.equal([...long].length, 200)
  assert.ok(long.startsWith('✎ '))
  assert.equal(liveStep({ live: { line: '📖'.repeat(300) } }), '📖'.repeat(200))
})

// The step is drawn under the chat by the Spinner hook (register.tsx), never in the band: the band's
// route slot is the request log's place (the owner, 2026-12-09).
test('the band\'s route slot stays the last route, the log\'s button, while a step runs', () => {
  for (const surface of ['desktop', 'terminal'] as const) {
    const slot = treeText(byKey(renderBand(EL, frameOf(surface), DASH, ACTIONS), 'fact-route'))
    assert.ok(slot.includes('gemini-4-neon'), surface + ': the last route')
  }
})
