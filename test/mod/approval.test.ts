import { test } from 'node:test'
import assert from 'node:assert/strict'
import { APPROVAL_BODY_CAP, APPROVAL_FRESH_MS, askId, decisionOf, heldReply, needsInput, usableAnswer } from '../../packages/mod/hooks/approval.ts'
import { APPROVAL_FRESH_MS as HOST_APPROVAL_FRESH_MS, APPROVAL_WAIT_MS } from '../../packages/remote/src/mod-approval.ts'

// Measured 2026-12-15 against the engine as an SDK host (claude 2.1.339, --permission-prompt-tool stdio, a PermissionRequest
// hook): a bare allow for AskUserQuestion or ExitPlanMode is ignored and the host's dialog stays; an allow that carries
// `updatedInput` settles the call and the engine cancels the host's request. A question's `updatedInput` holds its `answers`.
test('a question and a plan need the input handed back: only they are settled by an allow with updatedInput', () => {
  assert.equal(needsInput('AskUserQuestion'), true)
  assert.equal(needsInput('ExitPlanMode'), true)
  assert.equal(needsInput('Bash'), false)
  assert.equal(needsInput('mcp__ccd_session__start_session'), false)
})

test('the phone allow is a plain allow, and an always carries exactly the updates the host sent', () => {
  assert.deepEqual(decisionOf({ behavior: 'allow' }), { behavior: 'allow' })
  assert.deepEqual(decisionOf({ behavior: 'allow', updates: [] }), { behavior: 'allow' })
  const updates = [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'ls' }], behavior: 'allow', destination: 'session' }]
  assert.deepEqual(decisionOf({ behavior: 'allow', updates }), { behavior: 'allow', updatedPermissions: updates })
  assert.deepEqual(decisionOf({ behavior: 'deny', message: 'not this' }), { behavior: 'deny', message: 'not this' })
  assert.deepEqual(decisionOf({ behavior: 'allow' }, 'Bash', { command: 'ls' }), { behavior: 'allow' }, 'an ordinary tool never has its input rewritten')
})

test('a question allow hands back the input with the answers; a plan allow hands back the plan as it was asked', () => {
  const input = { questions: [{ question: 'Which runner?', header: 'Runner', multiSelect: false, options: [{ label: 'node:test', description: 'x' }] }] }
  const answers = { 'Which runner?': 'node:test' }
  assert.deepEqual(decisionOf({ behavior: 'allow', answers }, 'AskUserQuestion', input), { behavior: 'allow', updatedInput: { ...input, answers } })
  const plan = { plan: '1. do it', planFilePath: '/p.md' }
  assert.deepEqual(decisionOf({ behavior: 'allow' }, 'ExitPlanMode', plan), { behavior: 'allow', updatedInput: plan })
  assert.deepEqual(decisionOf({ behavior: 'deny', message: 'keep planning' }, 'ExitPlanMode', plan), { behavior: 'deny', message: 'keep planning' })
})

test('a question the phone allowed with no answers is not an answer: the Mac\'s dialog still has it', () => {
  assert.equal(usableAnswer({ behavior: 'allow' }, 'AskUserQuestion'), false)
  assert.equal(usableAnswer({ behavior: 'allow', answers: {} }, 'AskUserQuestion'), false)
  assert.equal(usableAnswer({ behavior: 'allow', answers: { q: 'a' } }, 'AskUserQuestion'), true)
  assert.equal(usableAnswer({ behavior: 'deny', message: 'later' }, 'AskUserQuestion'), true)
  assert.equal(usableAnswer({ behavior: 'allow' }, 'ExitPlanMode'), true)
  assert.equal(usableAnswer({ behavior: 'allow' }, 'Bash'), true)
})

test('the host reply is read strictly: only a plain pending, answered, local or expired state is trusted', () => {
  assert.deepEqual(heldReply(JSON.stringify({ state: 'pending' })), { state: 'pending' })
  assert.deepEqual(heldReply(JSON.stringify({ state: 'local' })), { state: 'local' })
  assert.deepEqual(heldReply(JSON.stringify({ state: 'expired' })), { state: 'expired' })
  assert.deepEqual(heldReply(JSON.stringify({ state: 'answered', answer: { behavior: 'deny', message: 'no' } })), { state: 'answered', answer: { behavior: 'deny', message: 'no' } })
  assert.deepEqual(heldReply(JSON.stringify({ state: 'answered', answer: { behavior: 'allow', updates: [{ type: 'x' }] } })), { state: 'answered', answer: { behavior: 'allow', updates: [{ type: 'x' }] } })
  assert.deepEqual(heldReply(JSON.stringify({ state: 'answered', answer: { behavior: 'allow' } })), { state: 'answered', answer: { behavior: 'allow' } })
  assert.deepEqual(heldReply(JSON.stringify({ state: 'answered', answer: { behavior: 'allow', answers: { 'Which?': 'a, b' } } })), { state: 'answered', answer: { behavior: 'allow', answers: { 'Which?': 'a, b' } } })
  assert.deepEqual(heldReply(JSON.stringify({ state: 'answered', answer: { behavior: 'allow', answers: { 'Which?': 1 } } })), { state: 'answered', answer: { behavior: 'allow' } }, 'answers that are not words are dropped, not guessed at')
  assert.deepEqual(heldReply(JSON.stringify({ state: 'answered', answer: { behavior: 'allow', answers: ['a'] } })), { state: 'answered', answer: { behavior: 'allow' } })
  assert.deepEqual(heldReply(JSON.stringify({ state: 'answered', answer: { behavior: 'maybe' } })), { state: 'answered' }, 'an unknown answer is no answer')
  assert.deepEqual(heldReply(JSON.stringify({ state: 'bogus' })), { state: 'unknown' })
  assert.deepEqual(heldReply('<html>not found</html>'), { state: 'unknown' })
  assert.deepEqual(heldReply('[]'), { state: 'unknown' })
})

test('ask ids are the host’s own shape, unique per call, and short', () => {
  const ids = new Set<string>()
  for (let i = 0; i < 50; i++) ids.add(askId(1_700_000_000_000 + i))
  assert.equal(ids.size, 50)
  for (const id of ids) assert.match(id, /^[\w-]{1,100}$/)
  assert.equal(askId(1, () => 0.5), `1-${(0.5).toString(36).slice(2, 12)}`)
})

test('a hook gives the Mac its dialog one freshness window after its last answered poll, the window the host fences by', () => {
  assert.equal(APPROVAL_FRESH_MS, HOST_APPROVAL_FRESH_MS, 'the hook and the host must agree on the window')
  assert.ok(APPROVAL_FRESH_MS > APPROVAL_WAIT_MS, 'a healthy hook, polling every long-poll, is never fenced')
  assert.ok(APPROVAL_BODY_CAP < 512 * 1024, 'the host reads at most 512 KB, with room for its own framing')
})
