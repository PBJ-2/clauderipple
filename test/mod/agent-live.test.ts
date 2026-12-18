// A worker on the Antigravity agent, drawn over its card from the router's report (agent-live.ts):
// agy runs its tools itself and reports usage only at its turn's end, so the card said "tokens – cache
// – tools 0 · thinking" for five minutes while agy worked (2026-12-17).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import ts from 'typescript'
import type { AgentRec } from '../../packages/mod/types/index.d.ts'
import type { Frame } from '../../packages/mod/hooks/ui/view.ts'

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
const { agentLiveOf, foldAgentLive, liveOverlays, withAgentLive } = await import('../../packages/mod/hooks/agent-live.ts')
const { renderAgents } = await import('../../packages/mod/hooks/ui/agents.tsx')
const { agentTokens, addAgentStep } = await import('../../packages/mod/hooks/stats.ts')

const el = { Box: 'Box', Text: 'Text', Button: 'Button', Markdown: 'Markdown', Svg: 'Svg' } as Parameters<typeof renderAgents>[0]
const NOW = 2_000_000
const frame: Frame = { surface: 'desktop', columns: 60, maxRows: 40, now: NOW, skin: 'deep', appearance: 'auto', lang: 'ko' }
const actions = { open: (_id: string) => {}, back: () => {}, toggleDone: () => {}, toggleRun: (_id: string) => {} }
const worker: AgentRec = { id: 'a7', description: 'agy 워커', type: 'agy-gemini-4-carbon', model: 'agy-gemini-4-carbon', provider: 'agy', state: 'running', startedAt: NOW - 300_000, cost: 0 }
function textOf(tree: unknown): string {
  const out: string[] = []
  const visit = (value: unknown) => {
    if (typeof value === 'string') { out.push(value); return }
    if (!value || typeof value !== 'object' || !('type' in value)) return
    const node = value as Tree
    for (const key of ['text', 'label', 'alt']) if (typeof node.props[key] === 'string') out.push(node.props[key] as string)
    node.children.forEach(visit)
  }
  visit(tree)
  return out.join('\n')
}
/** The desktop card (its figures row) and the terminal's lines (its step), as one line of text each. */
const card = (rec: AgentRec) => textOf(renderAgents(el, frame, { agents: [rec], now: NOW, showDone: true }, actions)).replace(/\s+/g, ' ')
const line = (rec: AgentRec) => textOf(renderAgents(el, { ...frame, surface: 'terminal', columns: 120 }, { agents: [rec], now: NOW, showDone: true }, actions)).replace(/\s+/g, ' ')

test('the router\'s worker turns are read defensively: no field, or a malformed entry, is nothing', () => {
  assert.deepEqual(agentLiveOf({ requests: [] }), {})
  assert.deepEqual(agentLiveOf(null), {})
  assert.deepEqual(agentLiveOf({ workers: [1] }), {})
  const parsed = agentLiveOf({ workers: {
    a7: { turn: 't1', at: 5, tools: 3, line: '📖 Read a.ts', step: { kind: 'read', target: 'a.ts', extra: 1 }, usage: { input: 10, cached: 990, output: 25 } },
    bad: { turn: '', at: 5, tools: 1 },
    nousage: { turn: 't2', at: 6, tools: 1, usage: { input: 'x' }, ended: true },
  } })
  assert.deepEqual(parsed, {
    a7: { turn: 't1', at: 5, tools: 3, line: '📖 Read a.ts', step: { kind: 'read', target: 'a.ts' }, usage: { input: 10, cached: 990, output: 25 } },
    nousage: { turn: 't2', at: 6, tools: 1, ended: true },
  })
})

test('a running agy worker\'s card shows agy\'s step, its tools and the live tokens; nothing of it once the turn is over', () => {
  // Before: what the incident showed.
  assert.match(card(worker), /토큰 – 캐시 – 도구 0/)
  assert.match(line(worker), /추론 중/)
  const fresh = agentLiveOf({ workers: { a7: { turn: 't1', at: NOW - 12_000, tools: 6, line: '▶ Run npm test', step: { kind: 'execute', target: 'npm test', summary: 'Run the tests' }, usage: { input: 2_000, cached: 40_000, output: 0 } } } })
  let shown = liveOverlays([worker], fresh, {})
  assert.equal(shown.a7?.outputBase, 0)
  let drawn = withAgentLive(worker, shown.a7, 'ko')
  assert.equal(drawn.now, 'Run the tests', 'agy\'s own summary, as the band words it')
  assert.equal(drawn.toolSince, NOW - 12_000)
  assert.equal(drawn.tools, 6)
  assert.equal(agentTokens(drawn), 42_000)
  assert.match(line(drawn), /Run the tests · 12초/)
  assert.match(card(drawn), /토큰 42k 캐시 95% 도구 6/)
  // agy writes its answer: the card says so, and the tokens grow with the text.
  const writing = agentLiveOf({ workers: { a7: { turn: 't1', at: NOW - 3_000, tools: 6, writing: true, usage: { input: 2_000, cached: 40_000, output: 4_000 } } } })
  shown = liveOverlays([worker], writing, shown)
  drawn = withAgentLive(worker, shown.a7, 'ko')
  assert.equal(drawn.now, '답변 작성 중')
  assert.match(line(drawn), /답변 작성 중 · 3초/)
  assert.equal(agentTokens(drawn), 46_000)
  // The response ended: the router gives no usage any more, and the card keeps the last until the step lands.
  const finished = agentLiveOf({ workers: { a7: { turn: 't1', at: NOW - 3_000, tools: 6, writing: true } } })
  shown = liveOverlays([worker], finished, shown)
  assert.equal(agentTokens(withAgentLive(worker, shown.a7, 'ko')), 46_000)
  // The turn's own step reaches the record (the end's usage: agy's real context, 50k): the live figure
  // gives way to it, never added on top.
  const stepped = addAgentStep(worker, { input_tokens: 2_000, cache_read_input_tokens: 43_000, output_tokens: 5_000 }, undefined)
  assert.equal(agentTokens(withAgentLive(stepped, shown.a7, 'ko')), 50_000)
  // The router says the turn ended: its tool count goes onto the record once, and nothing is drawn over it.
  const ended = agentLiveOf({ workers: { a7: { turn: 't1', at: NOW, tools: 7, ended: true } } })
  const folded = foldAgentLive([stepped], shown, ended)!
  assert.equal(folded[0]!.tools, 7)
  assert.equal(folded[0]!.agyTurn, 't1')
  assert.equal(foldAgentLive(folded, shown, ended), undefined, 'once per turn')
  shown = liveOverlays(folded, ended, shown)
  assert.deepEqual(shown, {})
  const done: AgentRec = { ...folded[0]!, state: 'done', endedAt: NOW }
  const after = withAgentLive(done, undefined, 'ko')
  assert.equal(after.now, undefined, 'a finished worker keeps no step')
  assert.match(card(after), /토큰 50k 캐시 \d+% 도구 7/)
  assert.doesNotMatch(line(after), /답변 작성 중|Run the tests/)
  // A stale overlay never draws over a finished record either.
  assert.equal(withAgentLive(done, { turn: 't9', at: NOW, tools: 3, writing: true, outputBase: 5_000 }, 'ko'), done)
})

test('a turn that vanishes from the router\'s answer (restart, missed end) keeps the last count seen; a new turn adds its own', () => {
  const shown = liveOverlays([worker], agentLiveOf({ workers: { a7: { turn: 't1', at: NOW, tools: 4 } } }), {})
  const folded = foldAgentLive([worker], shown, {})!
  assert.equal(folded[0]!.tools, 4)
  assert.deepEqual(liveOverlays(folded, {}, shown), {})
  // The next turn of the same worker counts on top.
  const next = agentLiveOf({ workers: { a7: { turn: 't2', at: NOW, tools: 2 } } })
  const overlay = liveOverlays(folded, next, {})
  assert.equal(withAgentLive(folded[0]!, overlay.a7, 'ko').tools, 6)
  // Agents the router does not report, and ids it reports with no record, are left alone.
  assert.equal(foldAgentLive([{ ...worker, id: 'other' }], {}, next), undefined)
  assert.deepEqual(liveOverlays([{ ...worker, id: 'other' }], next, {}), {})
})
