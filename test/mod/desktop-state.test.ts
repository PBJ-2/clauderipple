// The Claude app's directory as its MCP tools answer it (packages/mod/hooks/desktop-state.ts): fixtures in the shapes the
// tools' descriptions state (claude-code-mcp declarations, list_sessions / get_session / list_sections), no live call.
// The reporter runs against the host's own AppSessionDirectory through the router's validator, as the wire does.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { AppSessionDirectory, MISSED_BEATS } from '../../packages/remote/src/app-session-directory.ts'
import { validAppStatePush } from '../../packages/remote/src/desktop-observation.ts'
import type { AppStateTransport } from '../../packages/mod/hooks/desktop-state.ts'
registerHooks({ resolve(specifier, context, next) {
  return next(context.parentURL?.includes('/packages/mod/hooks/') && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context)
} })
const {
  ABSENT_MS, APPSTATE_BEAT_MS, AppStateReporter, DIRECTORY_LIMIT, LIST_IDLE_MS, LIST_WATCHED_MS, READ_DEADLINE_MS, parseSections, parseSelf, parseSessionList, rowOf, timeOf,
} = await import('../../packages/mod/hooks/desktop-state.ts')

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

// ---- the reporter, against the host's directory ------------------------------------------------------------------

type Body = Record<string, any>
const ROW_A = { ...FULL_ROW, sessionId: 'local_a', title: 'A', state: 'unread' }
const ROW_B = { ...FULL_ROW, sessionId: 'local_b', title: 'B', state: 'idle', group: null, pinned: false }
const SECTIONS = [{ id: 'pinned', kind: 'pinned', name: '', order: 0, shown: true }, { id: 'g-1', kind: 'manual', name: '출시', order: 1, session_count: 1 }]
const PRIVATE = ['4242', 'bypassPermissions', 'claude://', 'feat/secret', 'claude-opus', 'helper']

/** A host (the real AppSessionDirectory behind the router's validator), a clock, and the Claude app's answers. */
function world(options: { route?: 'absent' | 'foreign' } = {}) {
  const clock = { now: 1_765_000_000_000 }
  const sleepers: { at: number; resolve: () => void }[] = []
  let tokens = 0
  const w = {
    clock, watching: false, lose: 0,
    host: new AppSessionDirectory({ now: () => clock.now, watching: () => w.watching, token: () => `t${++tokens}` }),
    posts: [] as { producer: string; body: Body; status: number }[],
    calls: [] as string[],
    lines: [] as string[],
    list: (): unknown => answer([ROW_A, ROW_B]),
    sections: (): unknown => answer(SECTIONS),
    /** One app session's mod: its conversation (`state`) and the Claude app it reads. */
    mod(state: { app: string; cli: string; gen: number }, producer: string, extra: Partial<AppStateTransport> = {}) {
      return new AppStateReporter({
        now: async () => clock.now,
        sleep: ms => new Promise<void>(resolve => { sleepers.push({ at: clock.now + ms, resolve }) }),
        random: () => 0.5,
        desktop: async () => true,
        cli: async () => state.cli,
        generation: () => state.gen,
        listSessions: async limit => { w.calls.push(`${producer}:list:${limit}`); return w.list() },
        self: async () => { w.calls.push(`${producer}:self`); return answer({ ...FULL_ROW, sessionId: state.app, title: `self ${state.app}`, state: 'working' }) },
        sections: async () => { w.calls.push(`${producer}:sections`); return w.sections() },
        post: async text => {
          const body = JSON.parse(text) as Body
          assert.ok(validAppStatePush(body), `the router would refuse ${text.slice(0, 300)}`)
          if (options.route === 'absent') { w.posts.push({ producer, body, status: 404 }); return { status: 404, text: '{"error":"unknown phone endpoint or method"}' } }
          if (options.route === 'foreign') { w.posts.push({ producer, body, status: 200 }); return { status: 200, text: '{"requests":[]}' } }
          if (body.kind === 'report' && w.lose > 0) { w.lose--; throw new Error('connection reset') }
          const result = body.kind === 'hello' ? w.host.hello(body as never) : w.host.report(body as never)
          w.posts.push({ producer, body, status: result.status })
          return { status: result.status, text: JSON.stringify(result.body) }
        },
        failed: (where, detail) => { w.lines.push(`${where}: ${detail}`) },
        ...extra,
      }, producer)
    },
    /** Seconds pass; each second every reporter's timer fires (a tick still running from before just returns). */
    async run(seconds: number, ...reporters: { tick(): Promise<void> }[]) {
      for (let s = 0; s < seconds; s++) {
        clock.now += 1000
        for (const sleeper of sleepers.filter(entry => entry.at <= clock.now)) { sleepers.splice(sleepers.indexOf(sleeper), 1); sleeper.resolve() }
        for (const reporter of reporters) void reporter.tick()
        for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve))
      }
    },
    reports: (producer?: string) => w.posts.filter(post => post.body.kind === 'report' && (!producer || post.producer === producer)),
    hellos: (producer?: string) => w.posts.filter(post => post.body.kind === 'hello' && (!producer || post.producer === producer)),
  }
  return w
}

test('a process that is not the Claude app\'s own reports nothing and reads nothing of the app', async () => {
  const w = world()
  const reporter = w.mod({ app: 'local_a', cli: 'cli-1', gen: 0 }, 'p-sdk', { desktop: async () => false })
  await w.run(30, reporter)
  assert.deepEqual([w.posts, w.calls], [[], []])
})

for (const route of ['absent', 'foreign'] as const) test(`a router or host without the route (${route}) costs one hello a minute and no read of the app`, async () => {
  const w = world({ route })
  const reporter = w.mod({ app: 'local_a', cli: 'cli-1', gen: 0 }, 'p-old')
  await w.run(ABSENT_MS / 1000 + 1, reporter)
  assert.equal(w.posts.length, 2)
  assert.ok(w.posts.every(post => post.body.kind === 'hello' && !('app' in post.body)), 'the first hello names nothing of the app')
  assert.deepEqual(w.calls, [], 'no MCP read before the host has answered')
})

test('the lease holder reports a full baseline, then only what changed; nothing private travels', async () => {
  const w = world()
  const a = w.mod({ app: 'local_self', cli: 'cli-1', gen: 0 }, 'p-a')
  await w.run(2, a)
  assert.deepEqual(w.hellos().map(post => 'app' in post.body), [false, true], 'a hello that asks, then one that names the conversation')
  const [full] = w.reports()
  assert.equal(full!.status, 200)
  assert.equal(full!.body.mode, 'full')
  assert.equal(full!.body.seq, 1)
  assert.deepEqual(full!.body.rows.map((row: Body) => row.id), ['local_a', 'local_b', 'local_self'], 'list_sessions leaves the caller out; its own row comes from get_session')
  assert.deepEqual(full!.body.complete, { rows: true, sections: true })
  assert.equal(full!.body.sections.length, 2)
  assert.deepEqual(w.calls, ['p-a:self', 'p-a:sections', 'p-a:list:200', 'p-a:self'])
  const text = JSON.stringify(w.posts)
  for (const leaked of PRIVATE) assert.ok(!text.includes(leaked), leaked)
  assert.equal(w.host.records().length, 3)
  assert.ok(w.host.records().every(record => w.host.fresh(record)))

  w.list = () => answer([ROW_A, { ...ROW_B, title: 'B renamed' }])
  await w.run(LIST_IDLE_MS / 1000, a)
  const delta = w.reports().at(-1)!
  assert.equal(delta.body.mode, 'delta')
  assert.deepEqual(delta.body.rows.map((row: Body) => [row.id, row.title]), [['local_b', 'B renamed']])
  assert.equal('sections' in delta.body, false, 'unchanged sections are not sent again')
  assert.equal(w.host.record('local_b')!.row!.title, 'B renamed')
  await w.run(LIST_IDLE_MS / 1000, a)
  assert.deepEqual(w.reports().at(-1)!.body.rows, [], 'nothing changed: an empty delta still dates the observation')
  assert.ok(w.host.records().every(record => w.host.fresh(record)), 'a delta confirms the rows of the baseline it follows')
})

test('one reporter per host: a second session\'s mod says hello and never lists; the lease moves only when the holder goes quiet', async () => {
  const w = world()
  const a = w.mod({ app: 'local_a', cli: 'cli-a', gen: 0 }, 'p-a')
  const b = w.mod({ app: 'local_b', cli: 'cli-b', gen: 0 }, 'p-b')
  await w.run(30, a, b)
  assert.ok(w.calls.every(call => !call.startsWith('p-b:list') && !call.startsWith('p-b:sections')), 'only the holder reads the directory')
  assert.ok(w.hellos('p-b').length >= 5, 'the other mod renews its conversation all the while')
  assert.equal(w.reports('p-b').length, 0)
  assert.equal(w.host.record('local_b')!.binding!.cli, 'cli-b')
  const lastOfA = w.reports('p-a').at(-1)!.body
  // A goes quiet (its process is busy or gone) for longer than three beats: B takes the lease over and reports.
  await w.run((APPSTATE_BEAT_MS * MISSED_BEATS) / 1000 + 2, b)
  const fromB = w.reports('p-b')
  assert.ok(fromB.length >= 1)
  assert.equal(fromB[0]!.body.mode, 'full')
  // A's late report, under the lease it lost, is refused; A then hears it is no reporter and stops reading.
  assert.equal(w.host.report({ ...lastOfA, seq: lastOfA.seq + 1 } as never).status, 409)
  const listsOfA = w.calls.filter(call => call === 'p-a:list:200').length
  await w.run(30, a, b)
  assert.equal(w.calls.filter(call => call === 'p-a:list:200').length, listsOfA)
  assert.ok(w.reports('p-b').length > fromB.length)
})

test('a /clear moves the conversation: the mod names its new CLI id at once and the host keeps one record', async () => {
  const w = world()
  const state = { app: 'local_self', cli: 'cli-1', gen: 0 }
  const a = w.mod(state, 'p-a')
  await w.run(3, a)
  const records = w.host.records().length
  state.cli = 'cli-2'
  state.gen = 1
  const hellos = w.hellos().length
  await w.run(1, a)
  assert.equal(w.hellos().length, hellos + 1, 'the rebind is said at once, not at the next beat')
  assert.equal(w.hellos().at(-1)!.body.cli, 'cli-2')
  const record = w.host.record('local_self')!
  assert.deepEqual([record.binding!.cli, record.bindingGeneration, record.cliAliases], ['cli-2', 2, ['cli-1']])
  assert.equal(w.host.records().length, records, 'one record for the app session through the /clear')
  // Before the next turn the app may name no CLI at all; a second /clear moves the same record on again.
  state.cli = 'cli-3'
  state.gen = 2
  await w.run(1, a)
  assert.deepEqual([w.host.record('local_self')!.bindingGeneration, w.host.record('local_self')!.cliAliases], [3, ['cli-1', 'cli-2']])
  assert.equal(w.host.records().length, records)
})

test('a /clear between the two CLI reads binds nothing; the next tick binds the new conversation', async () => {
  const w = world()
  const state = { app: 'local_self', cli: 'cli-1', gen: 0 }
  let clearing = false
  const a = w.mod(state, 'p-a', { self: async () => { if (clearing) { state.cli = 'cli-2'; state.gen = 1; clearing = false } return answer({ ...FULL_ROW, sessionId: 'local_self' }) } })
  await w.run(1, a)
  clearing = true
  await w.run(1, a)
  assert.equal(w.hellos().filter(post => 'app' in post.body).length, 0, 'nothing named while the conversation moved under the read')
  await w.run(1, a)
  assert.equal(w.hellos().at(-1)!.body.cli, 'cli-2')
})

test('a read that never answers is given up at its deadline, ticks never overlap, and the hello goes on', async () => {
  const w = world()
  const a = w.mod({ app: 'local_self', cli: 'cli-1', gen: 0 }, 'p-a')
  await w.run(2, a)
  let stalled = 0
  w.list = () => { stalled++; return new Promise(() => {}) }
  await w.run(LIST_IDLE_MS / 1000, a)
  assert.equal(stalled, 1)
  const hellos = w.hellos().length
  await w.run(READ_DEADLINE_MS / 1000 + 1, a)
  assert.equal(stalled, 1, 'no second read while the first is out')
  await w.run(10, a)
  assert.ok(w.hellos().length > hellos, 'the timer goes on after the deadline')
  assert.ok(stalled >= 2, 'and the list is read again after its backoff')
})

test('an answer of an unknown shape three times turns that read off with one line; the rest goes on', async () => {
  const w = world()
  const a = w.mod({ app: 'local_self', cli: 'cli-1', gen: 0 }, 'p-a')
  await w.run(2, a)
  w.list = () => answer({ sessions: [ROW_A] })
  await w.run(120, a)
  assert.equal(a.disabled('list'), true)
  assert.equal(a.disabled('sections'), false)
  assert.equal(w.lines.length, 1)
  assert.match(w.lines[0]!, /^app state: list answered 3 times in a shape this mod does not know \(shape\)/)
  const hellos = w.hellos().length
  const sections = w.calls.filter(call => call === 'p-a:sections').length
  const lists = w.calls.filter(call => call === 'p-a:list:200').length
  await w.run(120, a)
  assert.equal(w.calls.filter(call => call === 'p-a:list:200').length, lists)
  assert.ok(w.hellos().length > hellos && w.calls.filter(call => call === 'p-a:sections').length > sections)
  assert.equal(w.lines.length, 1, 'said once')
})

test('a capped list is reported incomplete and a later shorter list deletes nothing', async () => {
  const w = world()
  const many = Array.from({ length: DIRECTORY_LIMIT }, (_, i) => ({ ...ROW_B, sessionId: `local_${i}` }))
  w.list = () => answer(many)
  const a = w.mod({ app: 'local_self', cli: 'cli-1', gen: 0 }, 'p-a')
  await w.run(2, a)
  const full = w.reports()[0]!.body
  assert.deepEqual([full.capped, full.complete.rows, full.limit], [true, false, DIRECTORY_LIMIT])
  assert.equal(w.host.records().length, DIRECTORY_LIMIT + 1)
  w.list = () => answer(many.slice(0, 10))
  await w.run(LIST_IDLE_MS / 1000, a)
  assert.equal(w.host.records().length, DIRECTORY_LIMIT + 1, 'absence from a list is never a deletion')
})

test('with a phone connected the list is read every ~2 s, otherwise every ~20 s', async () => {
  const w = world()
  const a = w.mod({ app: 'local_self', cli: 'cli-1', gen: 0 }, 'p-a')
  await w.run(2, a)
  const lists = () => w.calls.filter(call => call === 'p-a:list:200').length
  let before = lists()
  await w.run(60, a)
  assert.equal(lists() - before, 60_000 / LIST_IDLE_MS)
  w.watching = true
  await w.run(APPSTATE_BEAT_MS / 1000, a)
  before = lists()
  await w.run(20, a)
  assert.equal(lists() - before, 20_000 / LIST_WATCHED_MS)
})

test('a lost report leaves a gap: the next delta is refused and a full follows; a restarted host gets a full under its own epoch', async () => {
  const w = world()
  const a = w.mod({ app: 'local_self', cli: 'cli-1', gen: 0 }, 'p-a')
  await w.run(2, a)
  w.lose = 1
  w.list = () => answer([ROW_A])
  // The lost one at the next read (20 s); the one after it (20 s later) finds the gap.
  await w.run(2 * LIST_IDLE_MS / 1000 + 2, a)
  const after = w.reports().map(post => [post.body.mode, post.status])
  assert.deepEqual(after, [['full', 200], ['delta', 409], ['full', 200]])
  assert.equal(w.host.counts.gap, 1)
  // The host restarts: the old epoch is refused, the mod says hello, gets the new lease and sends a full from seq 1.
  w.host = new AppSessionDirectory({ now: () => w.clock.now, token: () => 'fresh-host' })
  await w.run(LIST_IDLE_MS / 1000 + 2, a)
  const last = w.reports().at(-1)!
  assert.deepEqual([last.body.epoch, last.body.mode, last.body.seq, last.status], ['fresh-host', 'full', 1, 200])
  assert.ok(w.host.records().length >= 2)
})
