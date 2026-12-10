// A new desktop session's band, before its first message. The Claude app draws that band from a
// spare session as a draft (`LocalSessions.draftBand`, app.asar, Claude 2026-12-05 build), and
// keeps only part of the tree: every subtree placed `position: "absolute"` is dropped, and a Box
// or Text keeps only its layout, border and colour props. Our capsules paint their dark water as
// an absolute picture, so the draft lost it and drew the deep's light words on the bare page: the
// weekly-limit card and the band looked washed out until the first message (owner, 2026-12-09).
// The rule below models that filter; the drawing itself follows test/mod/limits.test.ts.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import ts from 'typescript'
import type { AlertActions, AlertView, BandActions, DashboardView, Frame } from '../../packages/mod/hooks/ui/view.ts'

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
const { renderAlert } = await import('../../packages/mod/hooks/ui/alerts.tsx')
const { renderBand } = await import('../../packages/mod/hooks/ui/band.tsx')

const NOW = Date.parse('2026-12-09T12:00:00Z')
const EL = { Box: 'Box', Text: 'Text', Button: 'Button', Markdown: 'Markdown', Svg: 'Svg' } as unknown as Parameters<typeof renderBand>[0]
const frame = (appearance: Frame['appearance']): Frame => ({ surface: 'desktop', columns: 110, maxRows: 12, now: NOW, appearance, skin: 'deep', lang: 'ko' })
const noop = () => undefined
const ALERT_ACTIONS: AlertActions = { compact: noop, clear: noop, dismiss: noop, toggleSave: noop, openSettings: noop, noteInput: noop, toggleTidy: noop, pickCompactModel: noop, copy: noop }
const BAND_ACTIONS: BandActions = { toggleAuto: noop, toggleWarm: noop, compact: noop, clear: noop, handoff: noop, toggleLog: noop, toggleAgents: noop, openSettings: noop, toggleEffortMenu: noop, pickEffort: noop, toggleLimits: noop }

/** The screenshot's card: Claude's weekly window at 97%, reset in 45 minutes, save mode off. */
const HOT: AlertView = { kind: 'hot', limitKind: 'seven_day', percent: 97, resetsAt: new Date(NOW + 45 * 60_000).toISOString(), save: false }
/** A session no message has reached: no model read, no context, no cache, no route, Auto on. */
const FRESH: DashboardView = {
  effort: { level: null, mode: 'auto' }, model: null, context: null, cache: null, warm: { on: false, pings: 0, cost: 0 },
  limit: null, route: null, notice: null, auto: true, agents: { live: 0, total: 0 }, compactions: 0,
  logOpen: false, agentsOpen: false, effortMenu: false, hide: [], extras: [], isWorking: false,
}

/** The props the draft keeps on a Box or Text (the app's own list). */
const KEPT = /^(?:(?:flex|align|justify|margin|padding|border)[A-Za-z]*|(?:column|row)Gap|gap|width|height|minWidth|minHeight|overflow|display|color|backgroundColor|dimColor|size|weight|mono|tabular|bold|italic|underline|strikethrough|inverse|dir|wrap|maxLines)$/
function draft(node: Tree | string): (Tree | string)[] {
  if (typeof node === 'string') return [node]
  if (node.props.position === 'absolute') return []
  const children = node.children.flatMap(draft)
  if (node.type === 'Box' || node.type === 'Text') {
    const props = Object.fromEntries(Object.entries(node.props).filter(([k, v]) => KEPT.test(k) && typeof v !== 'object'))
    return [{ type: node.type, props, children }]
  }
  return node.type === 'Svg' ? [node] : []
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi! + 0.05) / (lo! + 0.05)
}
const HEX = /^#[0-9a-f]{6}$/i

/** Each coloured word of the tree, with the ground it lands on: the nearest Box colour, else the page. */
function grounds(tree: Tree | string, page: string, ground = page, out: { text: string; color: string; ground: string }[] = []) {
  if (typeof tree === 'string') return out
  const here = typeof tree.props.backgroundColor === 'string' && HEX.test(tree.props.backgroundColor) ? tree.props.backgroundColor : ground
  if (tree.type === 'Text' && typeof tree.props.color === 'string' && HEX.test(tree.props.color)) {
    const text = tree.children.filter((c): c is string => typeof c === 'string').join('')
    if (text.trim()) out.push({ text, color: tree.props.color, ground: here })
  }
  for (const child of tree.children) grounds(child, page, here, out)
  return out
}

/** The app's pages: light, and dark. */
const PAGES: [Frame['appearance'], string][] = [['light', '#faf9f5'], ['dark', '#262624']]

for (const [name, draw] of [
  ['the weekly-limit card', (f: Frame) => renderAlert(EL, f, HOT, ALERT_ACTIONS)],
  ['the band', (f: Frame) => renderBand(EL, f, FRESH, BAND_ACTIONS)],
] as const) {
  test(name + ' keeps its words readable in the draft a new session shows before its first message', () => {
    for (const [appearance, page] of PAGES) {
      const [tree] = draft(draw(frame(appearance)) as Tree)
      assert.ok(tree && typeof tree === 'object', name + ' survives the draft')
      const words = grounds(tree, page)
      assert.ok(words.length > 0, name + ' has coloured words to check')
      for (const w of words) {
        // 3:1 is the floor for large text; the deep's quietest words on its water clear it many times over.
        assert.ok(contrast(w.color, w.ground) >= 3, `${name} on a ${appearance} page: "${w.text}" in ${w.color} on ${w.ground} is washed out (${contrast(w.color, w.ground).toFixed(2)}:1)`)
      }
    }
  })
}
