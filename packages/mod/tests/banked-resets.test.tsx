import { expect, test } from 'claude-code/testing'
import type { RenderElement, RenderPropsOf } from 'claude-code'
import { routerLimitItems } from '../hooks/session'
import { renderLimits } from '../hooks/ui/limits'
import { bandLimitGroups, limitGroups } from '../hooks/ui/view'

const now = new Date(2026, 11, 29, 12).getTime()
const expiry = new Date(2027, 0, 4, 12).getTime() / 1000
const items = routerLimitItems({ providers: [{ provider: 'gpt', type: 'chatgpt', title: 'GPT', accounts: [
  { account: 0, windows: [{ kind: 'five_hour', used_percent: 8 }, { kind: 'seven_day', used_percent: 12 }], resets: { count: 1, expires_at: expiry } },
  { account: 1, windows: [], resets: { count: 2 } },
  { account: 2, windows: [{ kind: 'five_hour', used_percent: 21 }], resets: { count: 3, expires_at: now / 1000 } },
] }] }, now)

test('banked resets are an account annotation, not a usage window in the band', () => {
  const groups = limitGroups(items)
  expect(groups.map(g => g.items.length)).toEqual([2, 0, 1])
  expect(bandLimitGroups(groups, [{ provider: 'gpt', show: 'all' }]).map(g => g.account)).toEqual([0, 2])
})

for (const surface of ['desktop', 'terminal'] as const) {
  test(`banked reset counts and expiry render once per account on ${surface}`, async ($, on) => {
    on('ui.render', { component: 'Pane', requestId: 'resets' }, ($, e) => renderLimits($.ui.resolve(e),
      { surface, columns: 80, maxRows: 20, now, appearance: 'auto', skin: 'deep', lang: 'en' },
      { items: [...items, { ...items[0]!, kind: 'banked-reset', bankedResets: { count: 4, expiresAt: now } }] }, { close: () => {} }) as RenderElement)
    const ui = await $.ui.mount({ plugin: 'test', surface, component: 'Pane', requestId: 'resets',
      props: { title: 'Plan limits', isFocused: true, bodyColumns: 80, placement: 'inline', scroll: { offset: 0, bodyRows: 30 }, view: {} } as RenderPropsOf['Pane'],
      viewport: { columns: 80, rows: 40 } })
    const text = (await ui.findAll({ type: 'Text' })).map(t => t.text).filter(s => s?.includes('banked reset'))
    expect(text).toEqual(['1 banked reset · expires Jan 4', '2 banked resets'])
    // Desktop: a mark by the name, the sentence its tip and its name, no line of its own.
    const marks = (await ui.findAll({ type: 'Svg' })).map(s => s.props.alt as string).filter(a => a.includes('banked reset'))
    expect(marks).toEqual(surface === 'desktop' ? text : [])
    await ui.unmount()
  })
}
