import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULTS } from '../../packages/mod/hooks/settings.ts'
import { EFFORT_JUDGE_SYSTEM, isShortFollowUp, looksLikeQuestion, looksLikeRetry, shouldJudge, wantsLastingEffort, judgeContext,
  parseEffortVerdict, verdictObject, jevEffortRequest, parseJevEffort,
  jevUsage, jevFailure, parseJevKey, tipped, bounded, capped, finalEffort, isCacheSafeModel, isAgyModel,
  explicitEffortRequest, mightAskEffort, choosePick, modeReportDue } from '../../packages/mod/hooks/judge.ts'
import type { JudgeInput, Pick } from '../../packages/mod/types/index.d.ts'

const pick: Pick = { effort: 'high', why: 'build', by: 'haiku', at: 0 }
const input: JudgeInput = { messages: [], next: 'Build it', current: { model: 'sonnet', effort: 'high' } }

test('follow-up size counts trimmed characters and whitespace words, not semantic keywords', () => {
  for (const s of ['ok', '  계속  ', 'go now', '123456789012', 'a\nb']) assert.equal(isShortFollowUp(s), true, s)
  for (const s of ['', '  ', '1234567890123', 'a b c']) assert.equal(isShortFollowUp(s), false, s)
  assert.equal(looksLikeQuestion('Choose B?'), true)
  assert.equal(looksLikeQuestion('?'+ 'a'.repeat(400)), false)
  assert.equal(looksLikeQuestion('a'.repeat(399) + '?'), true)
})

test('shouldJudge respects auto, human origins, host commands and cache safety', () => {
  const base = { text: 'Implement the plan', origin: 'composer', auto: true }
  assert.equal(shouldJudge(base), true)
  for (const origin of ['composer', 'bridge', 'sdk']) assert.equal(shouldJudge({ ...base, origin }), true)
  for (const origin of ['plugin', 'system', 'peer']) assert.equal(shouldJudge({ ...base, origin }), false)
  assert.equal(shouldJudge({ ...base, auto: false }), false)
  assert.equal(shouldJudge({ ...base, text: ' ' }), false)
  assert.equal(shouldJudge({ ...base, text: '', attachments: [{ type: 'image' }] }), true)
  assert.equal(shouldJudge({ ...base, hostCommand: true }), false)
  assert.equal(shouldJudge({ ...base, modelId: 'claude-fable-5-1' }), false)
  assert.equal(shouldJudge({ ...base, modelId: 'claude-haiku-5-5' }), true)
  assert.equal(shouldJudge({ ...base, text: '/skill', hostCommand: false }), true)
})

test('short answers only skip when they can retain a nonmanual pick without missing scope', () => {
  const base = { text: 'B', origin: 'sdk', auto: true, current: pick, assistantTail: 'Working on it.' }
  assert.equal(shouldJudge(base), false)
  assert.equal(shouldJudge({ ...base, assistantTail: 'A or B?' }), true)
  assert.equal(shouldJudge({ ...base, current: null }), true)
  assert.equal(shouldJudge({ ...base, current: { ...pick, by: 'manual' } }), true)
  assert.equal(shouldJudge({ ...base, attachments: [{ type: 'image' }] }), true)
  assert.equal(shouldJudge({ ...base, text: '/skill' }), true)
})

test('a short "still broken" is judged, so a failed attempt can climb above the effort that failed', () => {
  const base = { origin: 'sdk', auto: true, current: pick, assistantTail: 'Fixed the handler.' }
  for (const text of ['여전히 안 돼', '안되는데', '다시', 'still broken', 'wrong again', "doesn't work"]) {
    assert.equal(looksLikeRetry(text), true, text)
    assert.equal(shouldJudge({ ...base, text }), true, text)
  }
  for (const text of ['ok', '계속', 'B', 'go now']) assert.equal(looksLikeRetry(text), false, text)
  assert.ok(EFFORT_JUDGE_SYSTEM.includes('at least one level above the running effort'))
  assert.ok(EFFORT_JUDGE_SYSTEM.includes('an important plan or strategy'))
})

test('judge context preserves limited latest excerpts and attachment counts', () => {
  const context = judgeContext({ ...input, messages: [
    { role: 'user', text: 'obsolete', toolUses: [] },
    { role: 'user', text: 'u'.repeat(401), toolUses: [] },
    { role: 'assistant', text: 'discard' + 'a'.repeat(2000), toolUses: [] },
    { role: 'assistant', text: ' ', toolUses: [] },
  ], next: 'n'.repeat(2001), contextPercent: 30.6, midTurn: true,
    attachments: [{ type: 'image' }, { type: 'image' }, { type: 'file' }] })
  assert.ok(context.includes(`user: ${'u'.repeat(400)}\nassistant: ${'a'.repeat(2000)}`))
  assert.ok(!context.includes('obsolete') && !context.includes('discard'))
  assert.ok(!context.includes('n'.repeat(2001)))
  assert.ok(context.includes('Context: 31%') && context.includes('image: 2, file: 1') && context.includes('Steering a running turn'))
  assert.ok(judgeContext({ messages: [], next: '' }).includes('unknown / medium'))
  assert.ok(EFFORT_JUDGE_SYSTEM.includes('six words'))
})

test('JSON verdicts tolerate fences/prose, reject invalid effort and bound confidence/reason', () => {
  assert.deepEqual(parseEffortVerdict('preface {junk} ```json\n{"effort":"high","sure":0.65,"why":"fix"}\n```'), { effort: 'high', sure: 0.65, why: 'fix' })
  for (const text of ['', '{}', '{bad}', '{"effort":"HIGH"}', '{"effort":2}']) assert.equal(parseEffortVerdict(text), undefined)
  for (const sure of [-1, 1.01, '0.9', null]) assert.deepEqual(parseEffortVerdict(JSON.stringify({ effort: 'low', sure })), { effort: 'low', why: '' })
  for (const sure of [0, 1]) assert.equal(parseEffortVerdict(JSON.stringify({ effort: 'low', sure }))?.sure, sure)
  assert.equal(parseEffortVerdict(JSON.stringify({ effort: 'max', why: 'w'.repeat(80) }))?.why.length, 60)
  assert.deepEqual(verdictObject('text {"a":{"b":1}} end'), { a: { b: 1 } })
  assert.equal(verdictObject('no JSON'), undefined)
})

test('A verdict whose JSON is broken still yields its complete fields (#53)', () => {
  // Measured from Haiku 2026-10-14: a stray `,"` before the closing brace.
  assert.deepEqual(parseEffortVerdict('{"effort":"medium","sure":0.6,"why":"Structure explanation needs inspection; keep it simple","}'),
    { effort: 'medium', sure: 0.6, why: 'Structure explanation needs inspection; keep it simple' })
  assert.deepEqual(parseEffortVerdict('{"effort":"high","sure":0.8,"why":"cut off'), { effort: 'high', sure: 0.8, why: '' })
  assert.deepEqual(verdictObject('{"effort":"low","why":"a \\"quoted\\" word",'), { effort: 'low', why: 'a "quoted" word' })
  assert.equal(parseEffortVerdict('effort: high'), undefined)
})

test('Jev effort body has only the specified root/state/questions and all effort criteria', () => {
  const body = jevEffortRequest({ ...input, next: 'x'.repeat(5000), contextPercent: 90 })
  assert.deepEqual(Object.keys(body), ['model', 'state', 'questions'])
  assert.equal(body.model, 'jev-latest')
  assert.deepEqual(Object.keys(body.state), ['task', 'current_model', 'current_effort', 'recent_conversation', 'next_message'])
  assert.equal(body.state.current_model, 'sonnet')
  assert.equal(body.state.current_effort, 'high')
  assert.equal(body.state.next_message.length, 4000)
  assert.deepEqual(Object.keys(body.questions), ['effort', 'asked'])
  assert.deepEqual(Object.keys(body.questions.effort.criteria), ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(Object.keys(body.questions.asked.criteria), ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'auto'])
  assert.equal(body.questions.effort.type, 'choice')
  const empty = jevEffortRequest({ messages: [], next: '' })
  assert.equal(empty.state.current_model, null)
  assert.equal(empty.state.current_effort, null)
})

test('Jev parses direct/nested answers and confidence fallback, keeps a plausible current effort only below .5', () => {
  assert.deepEqual(parseJevEffort({ answers: { effort: { choice: 'low', confidence: 0.49 } } }, pick), { effort: 'high', sure: 0.49, why: 'Unsure, kept the running effort' })
  assert.deepEqual(parseJevEffort({ answers: { effort: { choice: 'medium', confidence: 0.4, probabilities: { medium: 0.6, high: 0.3, low: 0.1 } } } }, pick), { effort: 'high', sure: 0.4, why: 'Unsure, kept the running effort' })
  assert.deepEqual(parseJevEffort({ answers: { effort: { choice: 'medium', confidence: 0.4, probabilities: { medium: 0.6, low: 0.3, high: 0.1 } } } }, pick), { effort: 'medium', sure: 0.4, why: '' })
  assert.deepEqual(parseJevEffort({ result: { answers: { effort: { choice: 'low', probabilities: { low: 0.5 } } } } }, pick), { effort: 'low', sure: 0.5, why: '' })
  assert.deepEqual(parseJevEffort({ answers: { effort: { choice: 'low', confidence: 0.1 } } }), { effort: 'low', sure: 0.1, why: '' })
  assert.deepEqual(parseJevEffort({ answers: { effort: { choice: 'max', confidence: 0, probabilities: { max: 1 } } } }), { effort: 'max', sure: 0, why: '' })
  assert.equal(parseJevEffort({ answers: { effort: { choice: 'bad' } } }), undefined)
  assert.equal(parseJevEffort(null), undefined)
  assert.deepEqual(parseJevEffort({ answers: { effort: { choice: 'high', confidence: 2 } } }), { effort: 'high', why: '' })
})

test('Jev usage is top-level and failures give readable status-specific reasons', () => {
  assert.equal(jevUsage({ usage: { input_tokens: 480, output_tokens: 54 } }), 534)
  assert.equal(jevUsage({ result: { usage: { input_tokens: 8 } } }), 0)
  assert.equal(jevUsage({ usage: { input_tokens: -5, output_tokens: 2 } }), 2)
  assert.equal(jevUsage(null), 0)
  assert.equal(jevFailure(401), 'Jev key rejected')
  assert.equal(jevFailure(403), 'Jev key rejected')
  assert.equal(jevFailure(402), 'Jev out of credits')
  assert.equal(jevFailure(429), 'Jev rate limited')
  assert.equal(jevFailure('timeout'), 'Jev timed out')
  assert.equal(jevFailure('network'), 'Jev network unavailable')
  assert.equal(jevFailure(500), 'Jev request failed (500)')
})

test('key parsing accepts whitespace and one matching quote layer but not other names', () => {
  for (const s of ['TYPESAFE_API_KEY=abc', ' X=1\n TYPESAFE_API_KEY = "abc" \r\n', "TYPESAFE_API_KEY='abc'"]) assert.equal(parseJevKey(s), 'abc')
  for (const s of ['', 'TYPESAFE_API_KEY=', 'TYPESAFE_API_KEY=""', 'OTHER_API_KEY=abc', '# TYPESAFE_API_KEY=abc']) assert.equal(parseJevKey(s), undefined)
  assert.equal(parseJevKey('TYPESAFE_API_KEY="\'abc\'"'), "'abc'")
  assert.equal(parseJevKey('TYPESAFE_API_KEY=\nOTHER=secret'), undefined)
  assert.equal(parseJevKey('TYPESAFE_API_KEY=   \r\nOTHER=secret'), undefined)
})

test('bias equality is not a close call and magnitude two still moves only one level', () => {
  assert.equal(tipped('high', 0.65, 1), 'high')
  assert.equal(tipped('high', 0.6499, 1), 'xhigh')
  assert.equal(tipped('high', 0.65, -1), 'high')
  assert.equal(tipped('high', 0.6499, -1), 'medium')
  assert.equal(tipped('high', 0.85, 2), 'high')
  assert.equal(tipped('high', 0.8499, 2), 'xhigh')
  assert.equal(tipped('high', 0.85, -2), 'high')
  assert.equal(tipped('high', 0.8499, -2), 'medium')
  assert.equal(tipped('low', 0.1, -2), 'low')
  assert.equal(tipped('max', 0.1, 2), 'max')
  assert.equal(tipped('high', undefined, 2), 'high')
  assert.equal(tipped('high', NaN, 2), 'high')
  assert.equal(tipped('high', 0.1, 0), 'high')
})

test('floor wins inverted ceiling, save wins floor, and reasons explain final changes', () => {
  assert.equal(bounded('low', 'high', 'medium'), 'high')
  assert.equal(bounded('max', 'low', 'high'), 'high')
  assert.equal(capped('max', true), 'medium')
  assert.equal(capped('low', true), 'low')
  assert.equal(capped('max', false), 'max')
  const verdict = { effort: 'high' as const, sure: 0.1, why: 'complex work' }
  assert.deepEqual(finalEffort(verdict, DEFAULTS, false), { effort: 'high', why: 'complex work' })
  assert.deepEqual(finalEffort(verdict, { ...DEFAULTS, bias: -1 }, false), { effort: 'medium', why: 'your settings' })
  assert.deepEqual(finalEffort(verdict, { ...DEFAULTS, floor: 'max', ceiling: 'low' }, true), { effort: 'medium', why: 'save mode' })
})

test('the measured Claude families are cache-safe from the version measured, later 5.x releases included', () => {
  for (const id of ['claude-opus-5-5', 'claude-sonnet-5-5-20261001', 'haiku-5-5', 'claude-fable-5-2', 'claude-fable-5-2[1m]',
    'claude-opus-5-6', 'claude-opus-5-6[1m]', 'claude-sonnet-5-6', 'anthropic#f952fac6:claude-opus-5-6', 'claude-opus-5-7', 'claude-fable-5-3']) assert.equal(isCacheSafeModel(id), true)
  for (const id of ['claude-fable-5-1', 'claude-fable-5-20', 'claude-mythos-5-1', 'claude-opus-4-6', 'gpt-6-1-sol', 'claude-sonnet-5-50', 'claude-opus-5', 'claude-opus-5-20261221', 'claude-opus-6-5', 'sonnet']) assert.equal(isCacheSafeModel(id), false)
})

test('an Antigravity agent model is the agy- prefix, with or without an effort', () => {
  for (const id of ['agy-gemini-4-neon', 'agy-gemini-4-neon@high', 'AGY-x[1m]']) assert.equal(isAgyModel(id), true)
  for (const id of ['claude-opus-5-5', 'gpt-6-1-sol', 'gemini-agy-x', '', null, undefined]) assert.equal(isAgyModel(id), false)
})

// An effort the user asks for in chat (2026-11-17): "추론강도가 왜 중간으로갔지 … 매우높음으로" was read as
// ordinary text and the ceiling clamped it. The judge reads the request; the owner's bounds do not apply to it.
const bounds = { ...DEFAULTS, floor: 'medium' as const, ceiling: 'high' as const }
const ownerText = '잠만 ㅇ추론강도가 왜 중간으로갔지 기획설계야 이거 매우높음으로'
const judgePick = (verdict: Parameters<typeof choosePick>[0]['verdict'], text: string, current: Pick | null, extra: { saving?: boolean; settings?: typeof bounds } = {}) =>
  choosePick({ verdict, text, current, settings: extra.settings ?? bounds, saving: extra.saving ?? false, by: 'jev', at: 1 })

test('the judge reports an explicit effort request: Jev answers and JSON verdicts carry it, "none" and unsure answers do not', () => {
  assert.equal(parseJevEffort({ answers: { effort: { choice: 'medium', confidence: 0.9 }, asked: { choice: 'xhigh', confidence: 0.9 } } })?.asked, 'xhigh')
  assert.equal(parseJevEffort({ answers: { effort: { choice: 'medium' }, asked: { choice: 'auto' } } })?.asked, 'auto')
  assert.equal('asked' in parseJevEffort({ answers: { effort: { choice: 'medium' }, asked: { choice: 'none', confidence: 0.99 } } })!, false)
  assert.equal('asked' in parseJevEffort({ answers: { effort: { choice: 'medium' }, asked: { choice: 'max', confidence: 0.4 } } })!, false)
  assert.equal('asked' in parseJevEffort({ answers: { effort: { choice: 'medium' }, asked: { choice: 'bad' } } })!, false)
  assert.equal(parseEffortVerdict('{"effort":"high","asked":"xhigh","sure":0.9,"why":"x"}')?.asked, 'xhigh')
  assert.equal(parseEffortVerdict('{"effort":"high","asked":"auto","why":"x"}')?.asked, 'auto')
  assert.equal(parseEffortVerdict('{"effort":"high","asked":"none","why":"x"}')?.asked, undefined)
  assert.equal(parseEffortVerdict('{"effort":"high","why":"x"}')?.asked, undefined)
  assert.match(EFFORT_JUDGE_SYSTEM, /"asked":"none\|low\|medium\|high\|xhigh\|max\|auto"/)
})

test('the deterministic check reads unambiguous requests only, and the last instruction wins', () => {
  // The owner's long message mixes a question with the instruction; the judge reads it, the text check leaves questions alone.
  assert.equal(explicitEffortRequest(ownerText), undefined)
  assert.equal(explicitEffortRequest('추론강도가 왜 중간으로 갔지? 추론강도 매우높음으로'), 'xhigh')
  for (const [text, level] of [
    ['추론 강도 매우 높음으로 바꿔줘', 'xhigh'], ['추론강도 최대로', 'max'], ['생각 강도 높음으로 해줘', 'high'], ['추론 강도를 중간으로', 'medium'],
    ['추론 강도 낮음으로', 'low'], ['매우높음으로', 'xhigh'], ['높음으로 해줘', 'high'], ['xhigh', 'xhigh'], ['effort xhigh', 'xhigh'],
    ['set the reasoning effort to extra high', 'xhigh'], ['use max effort please', 'max'],
    ['추론 강도 자동으로 돌려줘', 'auto'], ['effort to auto', 'auto'],
    // The owner's own form (2026-12-23): the task, then a last line of just the level.
    ['추론 최대', 'max'], ['확인해봐\n\n추론 엑하', 'xhigh'], ['추론 엑스하이로 해줘', 'xhigh'], ['판매량이 안 나와서 대책 좀 생각해봐\n\n추론 최대', 'max'], ['이 코드 파일 고쳐줘\n추론강도 매우 높음', 'xhigh'],
  ] as const) assert.equal(explicitEffortRequest(text), level, text)
  // A question, a complaint, or a level word in another sense is not an instruction.
  for (const text of ['추론강도가 왜 중간으로갔지', '추론 강도가 지금 얼마야?', '우선순위 높음으로 표시된 이슈를 고쳐줘', '이 값이 높음이면 어떻게 돼?', 'the priority is high', 'a high level overview of max_tokens',
    '더 깊이 생각해 줘', 'think harder', '최대한 빨리 해줘', '최대로', 'high',
    'Why did you use max effort?', 'Why did you use max effort', 'Set effort to high in the config file', '추론 강도 높음으로 정렬', '높음으로 정렬해줘',
    '추론 최대\n이게 왜 안 되지?', '추론 최대라고 적었는데도 안 되네', '추론 최대?', '추론 최대 토큰 수를 늘려줘',
    '설정 파일에서 effort를 high로 바꿔', 'sort by effort high', '코드에서 effort max로 해줘',
    // Ruled out or described, not asked for.
    'Do not use max effort', "don't use max effort", '추론 강도 최대로 하지 마', '추론 강도 최대로 말고 높음 정도면 돼', 'The log says effort: max',
    'the log says effort to high', 'effort: high']) assert.equal(explicitEffortRequest(text), undefined, text)
})

test('a level is for its own turn unless the sentence that names it asks for it to stay', () => {
  for (const text of ['추론 엑하', '계속 진행해\n추론 엑하', '앞으로 이렇게 해 줘.\n추론 최대', '이 세션 기록을 봐 줘\n추론 엑하', 'keep going\nuse max effort', 'Why is effort always high? Use max effort for this review']) assert.equal(wantsLastingEffort(text), false, text)
  for (const text of ['앞으로 추론 엑하로 해', '이 세션은 추론 강도 최대로', '추론 엑하로 고정', 'from now on use max effort', 'make high the default reasoning effort']) assert.equal(wantsLastingEffort(text), true, text)
})

test('a judge that answered decides: "none" is not overridden by the text check, which only covers a judge without an answer', () => {
  const none = parseEffortVerdict('{"effort":"high","asked":"none","why":"x"}')!
  assert.equal(none.askedRead, true)
  const jevNone = parseJevEffort({ answers: { effort: { choice: 'high' }, asked: { choice: 'none', confidence: 0.9 } } })!
  assert.equal(jevNone.askedRead, true)
  // The text check alone would call this an instruction; the judge said it is not.
  assert.equal(explicitEffortRequest('추론 강도 매우 높음으로'), 'xhigh')
  assert.equal(judgePick(none, '추론 강도 매우 높음으로', pick)?.asked, undefined)
  assert.equal(judgePick(jevNone, '추론 강도 매우 높음으로', pick)?.asked, undefined)
  assert.equal('askedRead' in judgePick(none, 'ok', null)!, false)
  // A judge without the field (older prompt) or an unsure Jev answer on an unknown choice leaves it to the text check.
  assert.equal(parseEffortVerdict('{"effort":"high","why":"x"}')?.askedRead, undefined)
  assert.equal(judgePick(parseEffortVerdict('{"effort":"high","why":"x"}')!, '추론 강도 매우 높음으로', pick)?.asked, 'xhigh')
  // An asked level ends with its turn: "none" on a later question is judged normally and the pick carries no `asked`.
  const held = judgePick({ effort: 'medium', why: '', asked: 'xhigh' }, '추론 강도 매우 높음으로', pick)!
  const after = judgePick(none, 'Why did you use max effort?', held)!
  assert.deepEqual([after.effort, after.asked], ['high', undefined])
})

test('short messages that carry a request still reach detection, other short answers still skip', () => {
  const held = { ...pick, by: 'jev' as const }
  const base = { origin: 'composer', auto: true, current: held, assistantTail: 'Working on it.' }
  for (const text of ['매우높음으로', 'xhigh', '최대', '자동으로', 'auto', '높음으로']) {
    assert.equal(mightAskEffort(text), true, text)
    assert.equal(shouldJudge({ ...base, text }), true, text)
  }
  for (const text of ['B', '계속', 'go now']) assert.equal(shouldJudge({ ...base, text }), false, text)
})

test('an asked level beats bias, floor and ceiling; save mode still caps it with its own reason', () => {
  const asked = { effort: 'medium' as const, sure: 0.2, why: 'x', asked: 'xhigh' as const }
  assert.deepEqual(judgePick(asked, ownerText, pick), { effort: 'xhigh', why: 'asked for in chat', asked: 'xhigh', by: 'jev', at: 1 })
  assert.equal(judgePick(asked, ownerText, pick, { settings: { ...bounds, bias: -2 } })?.effort, 'xhigh')
  assert.equal(judgePick({ ...asked, asked: 'low' }, 'effort low', pick)?.effort, 'low')
  const saved = judgePick(asked, ownerText, pick, { saving: true })
  assert.deepEqual([saved?.effort, saved?.why, saved?.asked], ['medium', 'save mode', 'xhigh'])
  // The judge failed or said "none", yet the message is plainly an instruction.
  assert.equal(judgePick(undefined, '추론 강도 매우높음으로', pick)?.asked, 'xhigh')
  assert.equal(judgePick({ effort: 'medium', why: '' }, '추론 강도 매우높음으로', pick)?.effort, 'xhigh')
})

test('an asked level applies to its own prompt only: the next prompt is judged again and drops it', () => {
  const held = judgePick({ effort: 'medium', why: '', asked: 'xhigh' }, ownerText, pick)!
  assert.equal(held.asked, 'xhigh')
  // Any prompt after an asked turn reaches the judge, a terse "ok" included.
  assert.equal(shouldJudge({ text: 'Add a unit test for the parser and run the suite', origin: 'composer', auto: true, current: held }), true)
  assert.equal(shouldJudge({ text: 'ok', origin: 'composer', auto: true, current: held, assistantTail: 'Done.' }), true)
  // Without an asked level the same "ok" is still a follow-up that inherits the pick.
  assert.equal(shouldJudge({ text: 'ok', origin: 'composer', auto: true, current: pick, assistantTail: 'Done.' }), false)
  // A low verdict replaces the pick, through the floor, with no `asked`.
  const next = judgePick({ effort: 'low', why: 'chat' }, 'thanks', held)!
  assert.deepEqual([next.effort, next.asked], ['medium', undefined])
  assert.equal(judgePick({ effort: 'low', why: 'chat' }, 'thanks', held, { settings: { ...bounds, floor: 'low' } })?.effort, 'low')
  // A judge that failed drops `asked` and brings the effort inside the bounds and the save cap.
  const failedNext = judgePick(undefined, 'Add a unit test', held)!
  assert.deepEqual([failedNext.effort, failedNext.asked, failedNext.why], ['high', undefined, 'back to automatic'])
  assert.equal(judgePick(undefined, 'Add a unit test', held, { saving: true })?.effort, 'medium')
  // With nothing asked and no verdict, the pick is left alone.
  assert.equal(judgePick(undefined, 'Add a unit test', pick), null)
  // Another level replaces it.
  assert.equal(shouldJudge({ text: '추론 강도 낮음으로', origin: 'composer', auto: true, current: held }), true)
  const lower = judgePick({ effort: 'high', why: '', asked: 'low' }, '추론 강도 낮음으로', held)!
  assert.deepEqual([lower.effort, lower.asked], ['low', 'low'])
  // Auto releases it: the judge's own choice, through the owner's bounds again.
  const released = judgePick({ effort: 'max', why: 'plan', asked: 'auto' }, '추론 강도 자동으로 돌려줘', held)!
  assert.deepEqual([released.effort, released.asked], ['high', undefined])
  assert.equal(shouldJudge({ text: '자동으로', origin: 'composer', auto: true, current: held }), true)
  // A judge that failed on "auto" still lets go of the asked level, at the level it ran, inside the bounds.
  const failed = judgePick(undefined, 'effort to auto', held)!
  assert.deepEqual([failed.effort, failed.asked], ['high', undefined])
  // A manual change in the app installs a pick with no `asked`: judging is ordinary again.
  const manual: Pick = { effort: 'low', why: 'app', by: 'manual', at: 2 }
  assert.equal(shouldJudge({ text: 'Add a unit test for the parser and run the suite', origin: 'composer', auto: true, current: manual }), true)
  assert.equal(judgePick({ effort: 'high', why: 'x' }, 'Add a unit test', manual)?.asked, undefined)
  // Another chat has its own pick: an unrelated chat without one is judged as always.
  assert.deepEqual(judgePick({ effort: 'max', why: 'x' }, 'Plan the architecture', null)?.effort, 'high')
})

test('the permission mode is reported for any model a link may route to the Antigravity agent, once per mode and turn', () => {
  const at = 1_000_000
  const first = { session: 's', mode: 'default', turnId: 't1', at }
  // A Claude id (maybe linked to agy) reports on its turn's first request, not on each step after.
  assert.equal(modeReportDue('claude-opus-5-5', first, undefined), true)
  assert.equal(modeReportDue('claude-opus-5-5', { ...first, at: at + 1000 }, first), false)
  // A new turn, a mode change, another session, or five minutes on: again.
  assert.equal(modeReportDue('claude-opus-5-5', { ...first, turnId: 't2' }, first), true)
  assert.equal(modeReportDue('claude-opus-5-5', { ...first, mode: 'dontAsk' }, first), true)
  assert.equal(modeReportDue('claude-opus-5-5', { ...first, session: 'r' }, first), true)
  assert.equal(modeReportDue('claude-opus-5-5', { ...first, at: at + 5 * 60_000 }, first), true)
  // An agy- id reports before every request, as before.
  assert.equal(modeReportDue('agy-gemini-4-neon', { ...first, at: at + 1000 }, first), true)
})

test('an unrelated "높음" is judged like any prompt and is not taken as a request', () => {
  const text = '우선순위 높음으로 표시된 이슈부터 고쳐줘'
  const picked = judgePick({ effort: 'xhigh', sure: 0.9, why: 'x' }, text, pick)!
  assert.deepEqual([picked.effort, picked.asked], ['high', undefined])
})
