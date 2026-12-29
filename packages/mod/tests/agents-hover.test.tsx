import { expect, test } from 'claude-code/testing'
import type { RenderPropsOf } from 'claude-code'

import { renderAgents } from '../hooks/ui/agents'

type Node = { props?: { key?: string }; hover?: { backgroundColor?: string }; children?: Node[] }

for (const skin of ['deep', 'flat'] as const) {
  test(`the ${skin} agent tile lights once, not again on each pressable row`, async ($, on) => {
    const opened: string[] = []
    const noop = () => undefined
    let tree: unknown
    on('ui.render', { component: 'Pane', requestId: 'agents' }, ($, e) => {
      const node = renderAgents($.ui.resolve(e), { surface: 'desktop', columns: 64, maxRows: 40, now: 1, appearance: 'auto', skin, lang: 'en' }, {
        agents: [{ id: 'a', model: 'worker', state: 'running', startedAt: 0, cost: 0 }], now: 1, showDone: false,
      }, { open: id => opened.push(id), back: noop, toggleDone: noop, toggleRun: noop })
      tree = node
      return node
    })
    const pane = await $.ui.mount({ plugin: 'test', surface: 'desktop', component: 'Pane', requestId: 'agents', viewport: { columns: 64, rows: 40 }, props: { title: 'Agents', isFocused: true, bodyColumns: 64, placement: 'inline', scroll: { offset: 0, bodyRows: 40 }, view: {} } as RenderPropsOf['Pane'] })
    const nodes = new Map<string, Node>()
    function walk(node: Node) {
      if (node.props?.key) nodes.set(node.props.key, node)
      node.children?.forEach(walk)
    }
    walk(tree as Node)
    expect(nodes.get('card-a')?.hover?.backgroundColor).toBeDefined()
    for (const key of ['open-a', 'open-model-a', 'open-nums-a']) {
      expect(nodes.get(key)?.hover?.backgroundColor).toBe('rgba(0,0,0,0)')
      await pane.press({ key })
    }
    expect(opened).toEqual(['a', 'a', 'a'])
  })
}
