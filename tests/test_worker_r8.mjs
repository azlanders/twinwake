import test from 'node:test'
import assert from 'node:assert/strict'
import { MnemonicEngine } from '../engine/worker.mjs'

test('v22-r8 mode, carryBm causal discourse carry, and bit-exact mark/beginTail/rewind parity', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r8' })
  assert.equal(eng.cfg.mode, 'v22-r8')
  assert.equal(eng.cfg.isR8, true)
  assert.equal(eng.cfg.isR7, true)

  eng.ingestTurn({
    turn: 1,
    time: '2026-08-01T10:00:00+08:00',
    user: '小周借走了我那本《城市建筑漫谈》，说看完就还。',
    assistant: '记下了。',
  })
  eng.ingestTurn({
    turn: 2,
    time: '2026-08-01T10:05:00+08:00',
    user: '她约好九月十号之前拿回来，还顺手塞了一张书签在里面。',
    assistant: '好。',
  })
  for (let i = 3; i <= 14; i += 1) {
    eng.ingestTurn({
      turn: i,
      time: `2026-08-${String(i).padStart(2, '0')}T10:00:00+08:00`,
      user: `今天日常买菜做饭看新闻第${i}天。`,
      assistant: '嗯。',
    })
  }

  // Carry side-index links pronominal turn 2 to entity/title from turn 1 (<=20 min)
  const carryHits = eng.carryBm.top('小周 城市建筑漫谈', 5)
  const hitTurns = carryHits.map((h) => eng.records[h.idx]?.turn)
  assert.ok(hitTurns.includes(2), `carryBm must recall pronominal continuation turn 2: ${JSON.stringify(hitTurns)}`)

  // Bit-exact mark() + beginTail() + rewind(tok) across carryBm and all indexes
  const snapBefore = eng.debugState()
  assert.equal(snapBefore.carryBmDocs, 14)
  const tok = eng.mark()
  eng.beginTail()
  eng.ingestTurn({
    turn: 15,
    time: '2026-08-20T10:00:00+08:00',
    user: '临时聊一句无关的尾巴测试记录，用来确认回滚后索引和词表完全恢复原状。',
    assistant: '收到。',
  })
  assert.equal(eng.debugState().carryBmDocs, 15)
  eng.rewind(tok)
  assert.deepEqual(eng.debugState(), { ...snapBefore, generation: snapBefore.generation + 1 })
})

test('v22-r8 Main stage-2 points grounding validator, compact <1100c prompt, and cutoff isolation', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r8' })
  eng.ingestTurn({
    turn: 1,
    time: '2026-08-01T10:00:00+08:00',
    user: '今天给自行车换了静音刹车片，花了65块钱，顺便找店里师傅调紧了变速线。' + '另外顺手整理了车库工具箱里的扳手和气筒。'.repeat(12),
    assistant: '65块挺划算的，下次雨天骑车也更稳当。',
  })
  eng.ingestTurn({
    turn: 2,
    time: '2026-08-05T10:00:00+08:00',
    user: '平时晚上八点半以后不接工作电话，周末休息日也不聊加班的事。',
    assistant: '明白。',
  })
  eng.ingestTurn({
    turn: 3,
    time: '2026-08-10T10:00:00+08:00',
    user: '这周末有空去公园逛逛。',
    assistant: '好呀。',
  })
  eng.ingestTurn({
    turn: 4,
    time: '2026-08-18T10:00:00+08:00',
    user: '明天19号下午三点去口腔诊所复查。',
    assistant: '记下了。',
  })
  eng.ingestTurn({
    turn: 5,
    time: '2026-08-19T09:00:00+08:00',
    user: '未来一条测试记录，绝不可在cutoff=4时泄漏9999元秘密数字。',
    assistant: '保密。',
  })

  // 1) Short-board prepareR5 never skips LLM on non-control Main items (R8-2a)
  const prep = eng.prepareR5({
    question: '我换静音刹车片花了80块，算多吗？',
    now: '2026-08-19T14:00:00+08:00',
    cutoff_turn: 4,
  })
  assert.equal(prep.skipLlm, false, 'v22-r8 must route Main queries through stage-2')

  // 2) Stage-2 prompt requests 4-key causal JSON (check, ids, due_ids, points)
  const s2 = eng.buildStage2R5({
    question: '我换静音刹车片花了80块，算多吗？',
    now: '2026-08-19T14:00:00+08:00',
    cutoff_turn: 4,
    expandedQueries: [],
  })
  assert.ok(s2.stage2Messages[1].content.includes('"check"') && s2.stage2Messages[1].content.includes('"points"'))
  assert.ok(!s2.stage2Messages[1].content.includes('9999'), 'Cutoff must hide future turn 5 from stage-2')

  // 3) Points grounding filter strips #turn refs & ungrounded numbers (e.g. 9999/777), keeps grounded 65
  const fin = eng.finalizeR5({
    question: '我换静音刹车片花了80块，算多吗？',
    now: '2026-08-19T14:00:00+08:00',
    cutoff_turn: 4,
    selection: {
      ids: [1, 5],
      due_ids: [],
      points: [
        '纠偏：[#1]记录实为65元而非80元；另编造了777元附加费。',
        '第1轮提到顺便调紧了变速线，未提9999元。',
      ],
    },
  })
  assert.ok(fin.used_turns.every((t) => t <= 4), 'Future turn 5 must be stripped')
  assert.ok(fin.prompt.includes('【记忆核实要点】'), 'Verified points header must be rendered')
  assert.ok(fin.prompt.includes('65元'), 'Grounded figure 65 must be retained')
  assert.ok(!fin.prompt.includes('[#1]') && !fin.prompt.includes('第1轮'), 'Turn refs must be stripped from points')
  assert.ok(!fin.prompt.includes('777') && !fin.prompt.includes('9999'), 'Ungrounded numbers must be dropped')
  assert.ok(fin.prompt.length < 1100, `Compact Main prompt must stay <1100c (got ${fin.prompt.length})`)

  // 4) Weekend multi-day span & >=20:30 daytime clinic appointment suppressed on Main
  const dueWeekend = eng._scanDueToday(
    Date.parse('2026-08-15T10:00:00+08:00'),
    4,
    eng.index,
    eng.records.slice(0, 4),
    false,
    { isNatural: false },
  )
  assert.equal(dueWeekend.length, 0, 'Vague weekend span must not fire on Main')

  const dueLate = eng._scanDueToday(
    Date.parse('2026-08-19T20:40:00+08:00'),
    4,
    eng.index,
    eng.records.slice(0, 4),
    false,
    { isNatural: false },
  )
  assert.equal(dueLate.length, 0, 'Daytime clinic appointment must be suppressed at >=20:30 on Main')
})

test('v22-r8 Natural mode preserves verbatim v0.7.1 pipeline (no deduction header)', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r8' })
  eng.ingestTurn({
    turn: 1,
    time: '2026-09-01T10:00:00+08:00',
    user: '昨天去仓库核对了一批包装纸箱的规格和数量。',
    assistant: '辛苦啦，下次记得把纸箱尺寸、数量和交货日期全写清楚，防止临时返工耽误进度。',
  })
  eng.beginTail()

  const slices = eng._getActiveSlicesR5(1)
  const nat = eng._buildNatClustersR5({
    qStr: '仓库纸箱的事后来怎么样了？',
    qTrim: '仓库纸箱的事后来怎么样了？',
    nowTs: Date.parse('2026-09-10T10:00:00+08:00'),
    cutoff: 1,
    liveScriptStep: 0,
    ...slices,
    expandedQueries: [],
  })
  const c1 = nat.clusters.find((c) => c.turns.includes(1))
  assert.ok(c1)
  const fin = eng.finalizeR5({
    question: '仓库纸箱的事后来怎么样了？',
    now: '2026-09-10T10:00:00+08:00',
    cutoff_turn: 1,
    selection: { mode: 'APPLY_MEMORY', keep_clusters: [c1.cid], cue: '仓库纸箱' },
  })
  assert.ok(!fin.prompt.includes('【记忆核实要点】'), 'Natural mode must never emit Main deduction header')
  assert.ok(!fin.prompt.includes('防止临时返工'), 'Natural mode must preserve v0.7.1 non-promise assistant strip')
})
