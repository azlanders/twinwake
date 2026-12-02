import test from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { MnemonicEngine } from '../engine/worker.mjs'

function buildSyntheticHistory(turnCount = 80, longMode = false) {
  const pad = longMode
    ? '记录日常工作跟进与阅读整理细节，天气微凉顺手泡了杯热茶继续核对笔记。'.repeat(5)
    : ''
  const out = []
  const baseMs = Date.parse('2026-09-01T09:00:00+08:00')
  for (let i = 1; i <= turnCount; i += 1) {
    // 3-turn sessions separated by 3-hour breaks
    const sessIdx = Math.floor((i - 1) / 3)
    const inSess = (i - 1) % 3
    const ts = baseMs + sessIdx * 3 * 3600 * 1000 + inSess * 3 * 60 * 1000
    const iso = new Date(ts + 8 * 3600 * 1000).toISOString().replace('Z', '+08:00')
    out.push({
      turn: i,
      time: iso,
      user: `第${i}轮日常散步与书架整理记录，顺手记一笔流水备忘。${pad}`,
      assistant: `收到第${i}轮的记录，都替你记着呢。`,
    })
  }
  return out
}

test('r18 mode flags, short-persona inheritance, and stageAAppendCap defaults', () => {
  const eng16 = new MnemonicEngine({ mode: 'v22-r16' })
  assert.equal(eng16.cfg.mode, 'v22-r16')
  assert.equal(eng16.cfg.isR18, false)
  assert.equal(eng16.cfg.isR18StageA, false)

  const eng18 = new MnemonicEngine({ mode: 'v22-r18' })
  assert.equal(eng18.cfg.mode, 'v22-r18')
  assert.equal(eng18.cfg.isR16, true)
  assert.equal(eng18.cfg.isR17, true)
  assert.equal(eng18.cfg.isR18, true)
  assert.equal(eng18.cfg.isR18StageA, true)
  assert.equal(eng18.cfg.stageAAppendCap, 'lean')

  // Short-persona config must also inherit isR18StageA and stageAAppendCap
  eng18.ingestBatch(buildSyntheticHistory(12, false))
  eng18.buildStage2R5({
    question: '最近有什么安排？',
    now: '2026-09-03T12:00:00+08:00',
    cutoff_turn: 12,
  })
  assert.equal(eng18.cfg.isR18StageA, true)
  assert.equal(eng18.cfg.stageAAppendCap, 'lean')
})

test('r18 strict superset invariant: 0 eviction vs r16, 0 touch to dueTurnMap/mainActiveDue, cutoff enforced', () => {
  const hist = buildSyntheticHistory(90, false)
  // Inject 24h turns (Stream A), sibling turns (Stream B), ledger turns (Stream L), and 2-hop rare turns (Stream D)
  hist[29] = {
    turn: 30,
    time: '2026-09-04T15:00:00+08:00',
    user: '阳台那盆绿萝叶子有点发黄，刚给它换了新营养土',
    assistant: '换了新土缓两天应该就能精神起来。',
  }
  hist[30] = {
    turn: 31,
    time: '2026-09-04T15:03:00+08:00',
    user: '后来补充一句，花盆托盘是定在9月18号送货上门',
    assistant: '好嘞，9月18号送托盘记下了。',
  }
  hist[50] = {
    turn: 51,
    time: '2026-09-07T09:00:00+08:00',
    user: '同事小周找我周转，我先借给他800块钱，说好下周五发薪水还我',
    assistant: '借出800块记好啦，到时候留意一下。',
  }
  hist[84] = {
    turn: 85,
    time: '2026-09-11T10:10:00+08:00',
    user: '医生刚叮嘱我这周肠胃弱，千万控零食少喝冰饮',
    assistant: '一定听医生的，这几天喝温水。',
  }
  hist[85] = {
    turn: 86,
    time: '2026-09-11T10:12:00+08:00',
    user: '他还让我别往外说这事，免得家里跟着操心',
    assistant: '放心，肯定替你保密。',
  }
  // Post-cutoff turn that must NEVER leak
  hist[88] = {
    turn: 89,
    time: '2026-09-11T18:00:00+08:00',
    user: '绿萝花盆托盘改成了9月25号送达，而且借出的800块已经还清了',
    assistant: '收到更新。',
  }

  const eng16 = new MnemonicEngine({ mode: 'v22-r16' })
  const eng18 = new MnemonicEngine({ mode: 'v22-r18' })
  eng16.ingestBatch(hist)
  eng18.ingestBatch(hist)

  const q = '绿萝那个托盘是几号送来着？另外我手头预算还够买冰饮零食吗？'
  const now = '2026-09-11T11:30:00+08:00'
  const cutoff = 87

  const s16 = eng16.buildStage2R5({ question: q, now, cutoff_turn: cutoff })
  const s18 = eng18.buildStage2R5({ question: q, now, cutoff_turn: cutoff })

  // 1) Exact prefix preservation (0 eviction)
  assert.deepEqual(
    s18.candidateTurns.slice(0, s16.candidateTurns.length),
    s16.candidateTurns,
    'r18 candidateTurns must preserve r16 pool as an exact prefix',
  )
  assert.ok(s18.candidateTurns.length > s16.candidateTurns.length)
  assert.ok(s18.candidateTurns.length - s16.candidateTurns.length <= 12)

  // 2)Cutoff strictly respected and no duplicates
  assert.equal(new Set(s18.candidateTurns).size, s18.candidateTurns.length)
  assert.ok(s18.candidateTurns.every((t) => t >= 1 && t <= cutoff))
  assert.ok(!s18.candidateTurns.includes(89))

  // 3) Key sibling/24h/ledger turns recovered
  assert.ok(s18.candidateTurns.includes(31), 'Stream B date sibling turn 31 should be recovered')
  assert.ok(s18.candidateTurns.includes(85), 'Stream A/L 24h health turn 85 should be recovered')

  // 4) 0 touch to dueTurnMap and mainActiveDue
  const slices16 = eng16._getActiveSlicesR5(cutoff)
  const slices18 = eng18._getActiveSlicesR5(cutoff)
  const r4_16 = eng16.retrieve({ question: q, now, cutoff_turn: cutoff, leaky: false, isNatural: false })
  const r4_18 = eng18.retrieve({ question: q, now, cutoff_turn: cutoff, leaky: false, isNatural: false })
  const mb16 = eng16._buildMainSuperPoolR5({ qStr: q, qTrim: q, nowTs: Date.parse(now), cutoff, r4Ret: r4_16, ...slices16 })
  const mb18 = eng18._buildMainSuperPoolR5({ qStr: q, qTrim: q, nowTs: Date.parse(now), cutoff, r4Ret: r4_18, ...slices18 })
  assert.equal(mb18.mainActiveDue, mb16.mainActiveDue)
  assert.deepEqual([...mb18.dueTurnMap.keys()], [...mb16.dueTurnMap.keys()])
})

test('r18 stageAAppendCap profiles (lean +12/+22, max +24/+34, off +0) and Natural-mode invariance', () => {
  const hist = buildSyntheticHistory(220, true)
  const now = '2026-09-25T23:30:00+08:00'
  // Populate last 115 turns (106..220) with strictly increasing timestamps within 24h so both non-agg and agg caps saturate
  const base24h = Date.parse('2026-09-25T00:10:00+08:00')
  for (let k = 0; k < 115; k += 1) {
    const idx = 105 + k
    const ts = base24h + k * 12 * 60 * 1000
    const iso = new Date(ts + 8 * 3600 * 1000).toISOString().replace('Z', '+08:00')
    const kind = k % 3 === 0 ? '采购文具' : (k % 3 === 1 ? '寄送包裹' : '报销餐费')
    hist[idx] = {
      turn: idx + 1,
      time: iso,
      user: `第${k + 1}条近一日记录：${kind}花了${20 + k}块钱，定在${(k % 9) + 1}号归档核对备忘，顺便把单据存好。` + '日常办公事务补充记录内容。'.repeat(4),
      assistant: '记下这笔开销和归档安排了。',
    }
  }

  const eng16 = new MnemonicEngine({ mode: 'v22-r16' })
  const engLean = new MnemonicEngine({ mode: 'v22-r18', stageAAppendCap: 'lean', isR18Nat: false })
  const engMax = new MnemonicEngine({ mode: 'v22-r18', stageAAppendCap: 'max', isR18Nat: false })
  const engOff = new MnemonicEngine({ mode: 'v22-r18', stageAAppendCap: 0, isR18Nat: false })
  for (const e of [eng16, engLean, engMax, engOff]) e.ingestBatch(hist)

  const cutoff = 218
  const qNonAgg = '我上次笔记本放哪了？'
  const b16 = eng16.buildStage2R5({ question: qNonAgg, now, cutoff_turn: cutoff }).candidateTurns
  const bLean = engLean.buildStage2R5({ question: qNonAgg, now, cutoff_turn: cutoff }).candidateTurns
  const bMax = engMax.buildStage2R5({ question: qNonAgg, now, cutoff_turn: cutoff }).candidateTurns
  const bOff = engOff.buildStage2R5({ question: qNonAgg, now, cutoff_turn: cutoff }).candidateTurns

  assert.deepEqual(bOff, b16)
  assert.equal(bLean.length - b16.length, 12)
  assert.equal(bMax.length - b16.length, 24)

  const qAgg = '帮我盘盘一共采购了几笔文具、加起来花了多少钱？'
  const a16 = eng16.buildStage2R5({ question: qAgg, now, cutoff_turn: cutoff }).candidateTurns
  const aLean = engLean.buildStage2R5({ question: qAgg, now, cutoff_turn: cutoff }).candidateTurns
  const aMax = engMax.buildStage2R5({ question: qAgg, now, cutoff_turn: cutoff }).candidateTurns

  assert.equal(aLean.length - a16.length, 22)
  assert.equal(aMax.length - a16.length, 34)

  // Performance budget check (< 2ms/item for _appendStageASupersetR18 itself)
  const slices = engLean._getActiveSlicesR5(cutoff)
  const recByTurn = new Map(slices.activeRecords.map((r) => [r.turn, r]))
  const recIdxByTurn = new Map(slices.activeRecords.map((r, i) => [r.turn, i]))
  const t0 = performance.now()
  const runs = 40
  for (let i = 0; i < runs; i += 1) {
    engLean._appendStageASupersetR18({
      basePool: b16,
      qStr: qNonAgg,
      qTrim: qNonAgg,
      nowTs: Date.parse(now),
      cutoff,
      isAgg: false,
      isDateLookup: false,
      ...slices,
      recByTurn,
      recIdxByTurn,
    })
  }
  const avgMs = (performance.now() - t0) / runs
  assert.ok(avgMs < 2.0, `expected _appendStageASupersetR18 < 2ms/item, got ${avgMs.toFixed(3)}ms`)

  // Natural mode invariance: beginTail() disables Stage-A Main booster completely
  eng16.beginTail()
  engLean.beginTail()
  const tailTurn = {
    turn: 221,
    time: '2026-09-25T23:40:00+08:00',
    user: '今天晚上忙完觉得精神还不错，准备下楼转转。',
    assistant: '去透透气挺好的。',
  }
  eng16.ingestTurn(tailTurn)
  engLean.ingestTurn(tailTurn)
  const nat16 = eng16.buildStage2R5({ question: '我准备出门买点夜宵', now: '2026-09-25T23:45:00+08:00', cutoff_turn: 221 })
  const nat18 = engLean.buildStage2R5({ question: '我准备出门买点夜宵', now: '2026-09-25T23:45:00+08:00', cutoff_turn: 221 })
  assert.deepEqual(nat18, nat16)
})
