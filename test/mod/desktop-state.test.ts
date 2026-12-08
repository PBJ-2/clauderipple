// The Claude app's directory as its MCP tools answer it (packages/mod/hooks/desktop-state.ts): fixtures in the shapes the
// tools' descriptions state (claude-code-mcp declarations, list_sessions / get_session / list_sections), no live call.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DIRECTORY_LIMIT, parseSections, parseSelf, parseSessionList, rowOf, timeOf } from '../../packages/mod/hooks/desktop-state.ts'

/** An MCP answer as `$.mcp.call` resolves it: content blocks and isError. */
const answer = (value: unknown, isError = false) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], isError })

/** A list_sessions row with everything the app may say, private fields included. */
const FULL_ROW = {
  sessionId: 'local_0a1b2c3d-1111-4222-8333-444455556666', title: '데이리플 출시', cwd: '/Users/someone/project', isArchived: false,
  lastActivityAt: 1_765_000_000_000, state: 'working', group: { id: 'g-1', name: '출시' }, pinned: true, nestedUnder: 'local_parent', sideChat: true,
  isRunning: true, live: true, pid: 4242, permissionMode: 'bypassPermissions', link: 'claude://open/local_0a1b', prNumber: 12, startedBy: 'local_other',
  name: 'helper', branch: 'feat/secret', model: 'claude-opus-5-5', remoteControlActive: true,
}

test('a row keeps its allowlisted fields only: no pid, link, PR, branch, model, family name or permission mode', () => {
  const row = rowOf(FULL_ROW)!
  assert.deepEqual(row, {
    id: FULL_ROW.sessionId, title: '데이리플 출시', cwd: '/Users/someone/project', archived: false, activityAt: 1_765_000_000_000, state: 'working',
    group: { id: 'g-1', name: '출시' }, pinned: true, nestedUnder: 'local_parent', sideChat: true, running: true, live: true,
  })
  const text = JSON.stringify(row)
  for (const leaked of ['4242', 'bypassPermissions', 'claude://', 'feat/secret', 'claude-opus', 'helper', 'local_other']) assert.ok(!text.includes(leaked), leaked)
})

test('a missing group is unknown, null is ungrouped, and a group of another shape is unknown', () => {
  const { group: _group, ...noGroup } = FULL_ROW
  assert.equal('group' in rowOf(noGroup)!, false)
  assert.equal(rowOf({ ...FULL_ROW, group: null })!.group, null)
  assert.equal('group' in rowOf({ ...FULL_ROW, group: 'g-1' })!, false)
  assert.equal('group' in rowOf({ ...FULL_ROW, group: { id: 3, name: 'x' } })!, false)
})

test('state is optional, an unknown future mark is kept as unknown, and an omitted pin reads as not pinned', () => {
  const { state: _state, pinned: _pinned, ...bare } = FULL_ROW
  const row = rowOf(bare)!
  assert.equal('state' in row, false, 'the window could not say: no mark is guessed')
  assert.equal(row.pinned, false)
  assert.equal(rowOf({ ...FULL_ROW, state: 'snoozed' })!.state, 'unknown')
  for (const mark of ['needs_input', 'failed', 'working', 'unread', 'idle']) assert.equal(rowOf({ ...FULL_ROW, state: mark })!.state, mark)
  assert.equal(rowOf({ ...FULL_ROW, pinned: 'yes' })!.pinned, false)
})

test('a row without a usable session id is no row; long words are cut', () => {
  assert.equal(rowOf({ ...FULL_ROW, sessionId: '../../etc' }), null)
  assert.equal(rowOf({ ...FULL_ROW, sessionId: 7 }), null)
  assert.equal(rowOf(null), null)
  assert.equal(rowOf({ ...FULL_ROW, title: 'x'.repeat(5000) })!.title!.length, 200)
  assert.equal(rowOf({ ...FULL_ROW, cwd: '/'.repeat(5000) })!.cwd!.length, 1024)
})

test('times are milliseconds, seconds or ISO dates', () => {
  assert.equal(timeOf(1_765_000_000_000), 1_765_000_000_000)
  assert.equal(timeOf(1_765_000_000), 1_765_000_000_000)
  assert.equal(timeOf('2026-12-08T02:00:00.000Z'), Date.parse('2026-12-08T02:00:00.000Z'))
  assert.equal(timeOf('soon'), undefined)
  assert.equal(timeOf(-1), undefined)
})

test('a list read gives its valid rows, counts the refused ones, and says when it came back as long as asked', () => {
  const read = parseSessionList(answer([FULL_ROW, { sessionId: 'bad id' }, FULL_ROW, { ...FULL_ROW, sessionId: 'local_two' }]))
  assert.ok(read.ok)
  assert.deepEqual(read.value.rows.map(row => row.id), [FULL_ROW.sessionId, 'local_two'])
  assert.equal(read.value.refused, 2, 'an invalid row and a repeated one')
  assert.equal(read.value.capped, false)
  const rows = Array.from({ length: DIRECTORY_LIMIT }, (_, i) => ({ ...FULL_ROW, sessionId: `local_${i}` }))
  const capped = parseSessionList(answer(rows))
  assert.ok(capped.ok)
  assert.equal(capped.value.capped, true, 'a list as long as asked may hold more: a session missing from it is not gone')
  const empty = parseSessionList(answer([]))
  assert.ok(empty.ok)
  assert.deepEqual(empty.value, { rows: [], capped: false, refused: 0 })
})

test('a malformed text, an error, an unknown shape and a list of nothing usable are each said, never guessed at', () => {
  assert.deepEqual(parseSessionList(answer('No other sessions.')), { ok: false, reason: 'malformed' })
  assert.deepEqual(parseSessionList(answer('session list unavailable', true)), { ok: false, reason: 'error' })
  assert.deepEqual(parseSessionList(answer({ sessions: [FULL_ROW] })), { ok: false, reason: 'shape' })
  assert.deepEqual(parseSessionList(answer([{ id: 'local_x' }, 3])), { ok: false, reason: 'shape' })
  assert.deepEqual(parseSessionList({ text: '[]' }), { ok: false, reason: 'shape' })
  assert.deepEqual(parseSessionList({ content: [{ type: 'image', data: 'x' }], isError: false }), { ok: false, reason: 'malformed' })
  // A first block that is no JSON and a second that is: the second.
  const two = parseSessionList({ content: [{ type: 'text', text: 'Sessions:' }, { type: 'text', text: JSON.stringify([FULL_ROW]) }], isError: false })
  assert.ok(two.ok)
  assert.equal(two.value.rows.length, 1)
})

test('self is the caller\'s own row (list_sessions leaves it out); a foreign mode is withheld there too', () => {
  const self = parseSelf(answer({ ...FULL_ROW, createdAt: 1, model: 'claude-opus-5-5', effort: 'high', permissionMode: 'default', worktreePath: '/x' }))
  assert.ok(self.ok)
  assert.equal(self.value.id, FULL_ROW.sessionId)
  assert.ok(!JSON.stringify(self.value).includes('default'))
  assert.deepEqual(parseSelf(answer({ title: 'no id' })), { ok: false, reason: 'shape' })
  assert.deepEqual(parseSelf(answer('x', true)), { ok: false, reason: 'error' })
})

test('sections come in sidebar order; no app window is unknown, not empty', () => {
  const read = parseSections(answer([
    { id: 'pinned', kind: 'pinned', name: '', order: 0, collapsed: false, shown: true },
    { id: 'g-1', kind: 'manual', name: '출시', order: 1, collapsed: true, shown: false, session_count: 3, view: { sort_by: 'user_order' } },
    { id: 'later', kind: 'smart', name: 'Later', order: 2 },
  ]))
  assert.ok(read.ok)
  assert.deepEqual(read.value, [
    { id: 'pinned', kind: 'pinned', name: '', order: 0, collapsed: false, shown: true },
    { id: 'g-1', kind: 'manual', name: '출시', order: 1, collapsed: true, shown: false, count: 3 },
    { id: 'later', kind: 'other', name: 'Later', order: 2 },
  ])
  assert.deepEqual(parseSections(answer('no app window has reported the sidebar yet', true)), { ok: false, reason: 'unavailable' })
  assert.deepEqual(parseSections(answer([{ name: 'no id' }])), { ok: false, reason: 'shape' })
  assert.deepEqual(parseSections(answer(Array.from({ length: 65 }, (_, i) => ({ id: `s${i}` })))), { ok: false, reason: 'shape' })
})
