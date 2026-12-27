// Two rules of the app's renderer the drawn controls must keep (2026-12-28): a hidden layer with no
// hover scope is lifted into a floating card above its control, and a tip shows only if some Box of
// its scope has a hover that styles something.

import { expect, test } from 'claude-code/testing'
import type { RenderElement, RenderPropsOf } from 'claude-code'

import { renderBand } from '../hooks/ui/band'
import type { DashboardView, Frame } from '../hooks/ui/view'

type Node = { props?: Record<string, unknown>; hover?: Record<string, unknown>; children?: unknown[] }

const NOW = 0
const VIEW: DashboardView = {
  effort: { level: 'high', mode: 'auto', why: 'multi-file refactor' },
  model: 'Opus 5.5',
  context: { percent: 38, tokens: 76_000, window: 200_000 },
  cache: { expiresAt: NOW + 41 * 60_000, ttlMs: 3_600_000 },
  warm: { on: false, pings: 0, cost: 0 },
  limit: null,
  route: null,
  notice: null,
  auto: true,
  agents: { live: 0, total: 0 },
  compactions: 0,
  logOpen: false,
  agentsOpen: false,
  effortMenu: true,
  hide: [],
  extras: ['context'],
  isWorking: false,
}

test('no hover layer is lifted into a card, and every tip can be raised', async ($, on) => {
  let tree: unknown
  on('ui.render', { component: 'Pane', requestId: 'band' }, ($, e) => {
    const frame: Frame = { surface: 'desktop', columns: 100, maxRows: 12, now: NOW, appearance: 'auto', skin: 'deep', lang: 'en' }
    const actions = new Proxy({}, { get: () => () => undefined }) as Parameters<typeof renderBand>[3]
    tree = renderBand($.ui.resolve(e), frame, VIEW, actions)
    return tree as RenderElement
  })
  await $.ui.mount({ plugin: 'test', surface: 'desktop', component: 'Pane', requestId: 'band', viewport: { columns: 100, rows: 40 }, props: { title: 'band', isFocused: true, bodyColumns: 100, placement: 'inline', scroll: { offset: 0, bodyRows: 40 }, view: {} } as RenderPropsOf['Pane'] })

  const nodes: Node[] = []
  const walk = (n: unknown) => {
    if (!n || typeof n !== 'object') return
    nodes.push(n as Node)
    for (const child of (n as Node).children ?? []) walk(child)
  }
  walk(tree)

  const hidden = nodes.filter(n => n.props?.display === 'none' && n.hover?.display === 'flex')
  expect(hidden.length).toBeGreaterThan(10)
  expect(hidden.filter(n => !n.hover!.scope).length).toBe(0)
  const raised = new Set(nodes.filter(n => !hidden.includes(n) && n.hover?.scope && Object.keys(n.hover).length > 1).map(n => n.hover!.scope))
  expect(hidden.map(n => n.hover!.scope).filter(scope => !raised.has(scope))).toEqual([])
})
