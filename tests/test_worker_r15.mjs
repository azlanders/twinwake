import test from 'node:test'
import assert from 'node:assert/strict'
import { MnemonicEngine, ENGINE_VERSION, OUTCOME_VERIFY_QUERY_R15_RE } from '../engine/worker.mjs'

function makeSyntheticHistory(count, padLen) {
  const pad = '日常记录细节内容'.repeat(Math.ceil(padLen / 8)).slice(0, padLen)
  const topics = [
    '阳台上种的薄荷和迷迭香浇水频率',
    '周五去城东花鸟市场买陶盆和营养土',
    '给家里旧电风扇换个新开关按钮',
    '周末约同事去湖边骑车带防晒衣',
    '图书馆借的两本建筑史记得下周还',
    '快递单号查了预计后天下午送到驿站',
  ]
  const out = []
  for (let i = 1; i <= count; i += 1) {
    const day = 1 + Math.floor((i - 1) / 4)
    const hr = 9 + ((i - 1) % 4) * 3
    const topic = topics[i % topics.length]
    out.push({
      turn: i,
      time: `2026-09-${String(day).padStart(2, '0')}T${String(hr).padStart(2, '0')}:00:00+08:00`,
      user: `第${i}轮说一下${topic}。${pad}`,
      assistant: `好的，记住第${i}轮关于${topic}的安排。${pad.slice(0, Math.floor(padLen / 2))}`,
    })
  }
  return out
}

test('r15 strict-superset pool invariant holds on both Short and Long personas (0 evictions)', () => {
  assert.equal(ENGINE_VERSION, '1.7.0')
  for (const [label, padLen] of [['short', 12], ['long', 110]]) {
    const hist = makeSyntheticHistory(96, padLen)
    const eng14 = new MnemonicEngine({ mode: 'v22-r14-1' })
    const eng15 = new MnemonicEngine({ mode: 'v22-r15' })
    eng14.ingestBatch(hist)
    eng15.ingestBatch(hist)

    const s14 = eng14.buildStage2R5({
      question: '图书馆借的建筑史后来还了没有？',
      now: '2026-09-28T18:00:00+08:00',
      cutoff_turn: 96,
      expandedQueries: [],
    })
    const s15 = eng15.buildStage2R5({
      question: '图书馆借的建筑史后来还了没有？',
      now: '2026-09-28T18:00:00+08:00',
      cutoff_turn: 96,
      expandedQueries: [],
    })
    const p14 = s14.candidateTurns || []
    const p15 = s15.candidateTurns || []
    assert.ok(p14.length > 0, `${label}: r14-1 pool non-empty`)
    assert.ok(p15.length >= p14.length, `${label}: r15 pool >= r14-1 pool`)
    assert.ok(p15.length <= p14.length + 8, `${label}: r15 appends at most +8 turns`)
    for (let i = 0; i < p14.length; i += 1) {
      assert.equal(p15[i], p14[i], `${label}: r14-1 prefix turn index ${i} must be preserved untouched`)
    }
    const set15 = new Set(p15)
    assert.equal(set15.size, p15.length, `${label}: r15 pool must be deduplicated`)
  }
})

test('r15 Natural mode Stage-2 output is 100% identical to v22-r14-1', () => {
  const hist = makeSyntheticHistory(40, 20)
  const eng14 = new MnemonicEngine({ mode: 'v22-r14-1' })
  const eng15 = new MnemonicEngine({ mode: 'v22-r15' })
  eng14.ingestBatch(hist)
  eng15.ingestBatch(hist)
  eng14.beginTail()
  eng15.beginTail()

  const s14 = eng14.buildStage2R5({
    question: '下班了有点累，晚上吃什么好呢',
    now: '2026-09-12T19:00:00+08:00',
    cutoff_turn: 40,
    liveScriptStep: 1,
    expandedQueries: [],
  })
  const s15 = eng15.buildStage2R5({
    question: '下班了有点累，晚上吃什么好呢',
    now: '2026-09-12T19:00:00+08:00',
    cutoff_turn: 40,
    liveScriptStep: 1,
    expandedQueries: [],
  })
  assert.equal(s14.naturalMode, true)
  assert.equal(s15.naturalMode, true)
  assert.deepEqual(s15.stage2Messages, s14.stage2Messages)
})

test('r15 Stage-C attaches ±1/±2 factual burst completion turns and applies conditional outcome guard', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r15' })
  eng.ingestBatch([
    { turn: 1, time: '2026-09-01T10:00:00+08:00', user: '今天发工资了，第一件事把欠邻居的六十块还清', assistant: '六十块还清就踏实了。' },
    { turn: 2, time: '2026-09-01T10:01:00+08:00', user: '嗯嗯', assistant: '好嘞。' },
    { turn: 3, time: '2026-09-01T10:02:00+08:00', user: '顺手买了包零食准备送给邻居当谢礼', assistant: '真贴心。' },
    { turn: 4, time: '2026-09-01T10:03:00+08:00', user: '已经转完了，余额还剩三百', assistant: '转完就好。' },
    { turn: 5, time: '2026-09-02T09:00:00+08:00', user: '电水壶快递查了说预计后天送到驿站', assistant: '到时候记得去取。' },
    { turn: 6, time: '2026-09-05T10:00:00+08:00', user: '今天天气不错，出去晒了会太阳', assistant: '晒太阳舒服。' },
  ])

  const resAdj = eng.finalizeR5({
    question: '邻居到现在还没回我，是不是不想要那包零食？',
    now: '2026-09-06T12:00:00+08:00',
    cutoff_turn: 6,
    selection: { ids: [3], due_ids: [] },
  })
  assert.ok(resAdj.used_turns.includes(3))
  assert.ok(resAdj.used_turns.includes(4) || resAdj.used_turns.includes(1), 'should attach burst completion turn ±1/±2')
  assert.ok(!resAdj.prompt.includes('（结果核实：'), 'should NOT inject outcome guard on non-outcome question')

  assert.equal(OUTCOME_VERIFY_QUERY_R15_RE.test('电水壶快递是哪天到的驿站？'), true)
  assert.equal(OUTCOME_VERIFY_QUERY_R15_RE.test('邻居最喜欢吃什么零食？'), false)

  const resOut = eng.finalizeR5({
    question: '电水壶快递是哪天到的驿站？',
    now: '2026-09-06T12:00:00+08:00',
    cutoff_turn: 6,
    selection: { ids: [5], due_ids: [] },
  })
  assert.ok(resOut.prompt.includes('（结果核实：'), 'should inject balanced outcome guard on arrival-outcome question')
  assert.ok(resOut.prompt.includes('勿多余推脱'), 'must guard against over_hedged on recorded facts')
})

test('r15 polish: dueTurnMap strict filter, casual-opener guard, Short skipLlm=false, diet constraint & vocab', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r15' })
  eng.ingestBatch([
    { turn: 1, time: '2026-10-01T10:00:00+08:00', user: '医生叮嘱我最近要忌口清淡，海鲜过敏千万别吃', assistant: '好，我记住你海鲜过敏要清淡忌口。' },
    { turn: 2, time: '2026-10-02T10:00:00+08:00', user: '对了十月十号前要把房租交了，记一下别忘了', assistant: '记下了，十月十号前交房租。' },
    { turn: 3, time: '2026-10-03T10:00:00+08:00', user: '书桌是胡桃木材质的，笔记本篇幅大概两百页', assistant: '了解。' },
    { turn: 4, time: '2026-10-04T10:00:00+08:00', user: '今天天气不错出去走了走', assistant: '挺好。' },
    { turn: 5, time: '2026-10-05T10:00:00+08:00', user: '晚上煮了点面条吃', assistant: '吃饱就行。' },
    { turn: 6, time: '2026-10-06T10:00:00+08:00', user: '下午在阳台晒了会儿太阳', assistant: '晒太阳舒服。' },
  ])

  // Short persona must NOT skipLlm under v22-r15
  const prepShort = eng.prepareR5({ question: '早啊，今天起得有点晚', now: '2026-10-08T09:00:00+08:00', cutoff_turn: 6 })
  assert.equal(prepShort.skipLlm, false, 'v22-r15 must disable Short Main skipLlm')
  const s2Short = prepShort.needsStage1
    ? eng.buildStage2R5({ question: '早啊，今天起得有点晚', now: '2026-10-08T09:00:00+08:00', cutoff_turn: 6 })
    : prepShort
  assert.ok(s2Short.candidateTurns.includes(1), 'dietary constraint turn must be in candidateTurns')

  // Non-due date: out-of-dueTurnMap rawDueIds must be rejected + casual opener guard injected
  const resNoDue = eng.finalizeR5({
    question: '早啊，今天起得有点晚',
    now: '2026-10-08T09:00:00+08:00',
    cutoff_turn: 6,
    selection: { ids: [4], due_ids: [2, 3] },
  })
  assert.equal(resNoDue.meta.due_count, 0, 'non-today due_ids must not leak into dueTodayLines')
  assert.ok(resNoDue.prompt.includes('当前对方只是日常打招呼或随口说眼下状态'), 'casual opener guard required when due=0')

  // Due day: strong calendar deadline preserved even if explicit_no_due=true
  const resDue = eng.finalizeR5({
    question: '早啊，今天起得有点晚',
    now: '2026-10-10T09:00:00+08:00',
    cutoff_turn: 6,
    selection: { ids: [4], due_ids: [], explicit_no_due: true },
  })
  assert.ok(resDue.meta.due_count > 0, 'explicit calendar due item must be preserved on due_day')

  // Explicit question header includes 材质, 篇幅, and ③核对★[互动约定] exception+old-value clause
  const resQ = eng.finalizeR5({
    question: '书桌是什么材质、笔记本多少篇幅？',
    now: '2026-10-08T10:00:00+08:00',
    cutoff_turn: 6,
    selection: { ids: [3], due_ids: [] },
  })
  assert.ok(resQ.prompt.includes('材质') && resQ.prompt.includes('篇幅'), 'detail list must include 材质 and 篇幅')
  assert.ok(resQ.prompt.includes('若被问及约定规则本身，须把原话里的例外前提一并完整说明'), 'must include standing-rule exception clause')
})
