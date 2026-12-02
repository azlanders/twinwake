import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MnemonicEngine,
  ENGINE_VERSION,
  focusTurnSnippet,
  stripLetterSignoffR16,
} from '../engine/worker.mjs'

function makeLongPersonaHistory(count, padLen = 140) {
  const pad = '今日散步记录日常杂项与天气变化内容。'.repeat(Math.ceil(padLen / 18)).slice(0, padLen)
  const out = []
  for (let i = 1; i <= count; i += 1) {
    const day = 1 + Math.floor((i - 1) / 3)
    const hr = 9 + ((i - 1) % 3) * 4
    out.push({
      turn: i,
      time: `2026-09-${String(day).padStart(2, '0')}T${String(hr).padStart(2, '0')}:00:00+08:00`,
      user: `第${i}封长信记录日常安排与备忘。${pad}`,
      assistant: `收到了第${i}封来信，我都记在心里。`,
    })
  }
  return out
}

test('r16 default mode inheritance, version 1.8.0, and H-C OFF by default', () => {
  assert.equal(ENGINE_VERSION, '1.8.1')
  const eng = new MnemonicEngine()
  assert.equal(eng.cfg.mode, 'v22-r18-1')
  assert.equal(eng.cfg.isR17, true)
  assert.equal(eng.cfg.isR16, true)
  assert.equal(eng.cfg.isR15, true)
  assert.equal(eng.cfg.supersetAppendR15, true)
  assert.equal(eng.cfg.natDistantSiblingR16, false)
})

test('r16 H-A Part 1: non-top-pick & agg long-persona user turns up to 600c are unclipped (cap 620)', () => {
  const hist = makeLongPersonaHistory(20, 150)
  for (let i = 0; i < 6; i += 1) {
    hist[i] = {
      turn: i + 1,
      time: `2026-09-0${i + 1}T10:00:00+08:00`,
      user: `第${i + 1}次跟进社区图书馆旧期刊核对归档的进度说明，今天先清点了一部分架位。` + '记录常规交接明细与日常备忘内容。'.repeat(8),
      assistant: '收到，继续按计划清点。',
    }
  }
  const tailClause = '最后特别交代：社区图书馆那批旧期刊总共三百二十八册，务必尽快全部核对归档完毕。'
  const filler = '上午整理办公室杂物、核对水电单据并顺手擦拭窗台，窗外风声不大但云层很厚，午后又泡了壶绿茶静坐片刻。'.repeat(14)
  const longUser560 = `开头先说今天常规事务。${filler.slice(0, 490)}${tailClause}`
  assert.ok(longUser560.length >= 540 && longUser560.length <= 600, `expected 540..600c, got ${longUser560.length}`)

  hist[6] = {
    turn: 7,
    time: '2026-09-07T20:00:00+08:00',
    user: longUser560,
    assistant: '明白了，都替你记着。',
  }

  const eng15 = new MnemonicEngine({ mode: 'v22-r15' })
  const eng16 = new MnemonicEngine({ mode: 'v22-r16' })
  eng15.ingestBatch(hist)
  eng16.ingestBatch(hist)

  const res15 = eng15.finalizeR5({
    question: '社区图书馆旧期刊核对归档的具体要求是什么？',
    now: '2026-09-10T10:00:00+08:00',
    cutoff_turn: 20,
    selection: { ids: [1, 2, 3, 4, 5, 6, 7], due_ids: [] },
  })
  const res16 = eng16.finalizeR5({
    question: '社区图书馆旧期刊核对归档的具体要求是什么？',
    now: '2026-09-10T10:00:00+08:00',
    cutoff_turn: 20,
    selection: { ids: [1, 2, 3, 4, 5, 6, 7], due_ids: [] },
  })
  assert.ok(res16.prompt.includes('三百二十八册'), 'v22-r16 must preserve tail fact in 560c non-top-pick turn')
  assert.ok(res16.prompt.includes('开头先说今天常规事务'), 'v22-r16 must preserve head without clipping')
  assert.ok(res16.prompt.includes(longUser560), 'v22-r16 cap 620 must include full 560c user letter verbatim')
  assert.ok(!res15.prompt.includes(longUser560), 'v22-r15 cap 420 clips 560c non-top-pick user letter')

  const agg15 = eng15.finalizeR5({
    question: '帮我把这段时间所有记过的社区事务全部列出来汇总一下',
    now: '2026-09-10T10:00:00+08:00',
    cutoff_turn: 20,
    selection: { ids: [7], due_ids: [] },
  })
  const agg16 = eng16.finalizeR5({
    question: '帮我把这段时间所有记过的社区事务全部列出来汇总一下',
    now: '2026-09-10T10:00:00+08:00',
    cutoff_turn: 20,
    selection: { ids: [7], due_ids: [] },
  })
  assert.ok(agg16.prompt.includes(longUser560), 'v22-r16 agg cap 620 must not clip 560c user turn')
  assert.ok(!agg15.prompt.includes(longUser560), 'v22-r15 agg cap 400 clips 560c user turn')
  assert.ok(agg16.prompt.length > agg15.prompt.length, 'v22-r16 agg prompt retains more unclipped content than v22-r15')
})

test('r16 H-A Part 2: stripLetterSignoffR16 & Stage-2 digestCap 196 preserves short outcome + 52c substantive ending', () => {
  assert.equal(stripLetterSignoffR16('今天去了趟城南书市买到两本画册。 ——林舟 于灯下'), '今天去了趟城南书市买到两本画册。')
  assert.equal(stripLetterSignoffR16('夜深了先休息，明天再把清单整理出来。 林舟 又及'), '夜深了先休息，明天再把清单整理出来。')

  const longLetter = [
    '朋友见信好——今天下午去开了评审会。',
    '城南教学楼那个抗震改造方案，上周和同事核到深夜，报价十八万六千，你记得吧。',
    '没过。',
    '中选价是十六万五千，我们高了两万一，差得不算太离谱但还是被挡在门外了，会场外风很大拿着材料站了半天。',
    '回来路上同事开车一路无话，到门口才说下次别硬拼，我知道他意思就是我们按规矩算得太实没有留余地。',
    '对了同事顺便提醒，办公室这季度物业管理费九千六，下月10号前必须本人签字去园区前台缴清，票据放抽屉里了。',
    '晚上把核算表又逐项翻了一遍，实在挑不出差错，心里还是有点堵。',
    '——林舟 于灯下',
  ].join(' ')
  assert.ok(longLetter.length > 220)

  const qTerms = new Map([['改造', 2.5], ['方案', 2.0], ['本人', 2.0], ['跑一趟', 2.0]])
  const snip = focusTurnSnippet(`用户：${longLetter}\n我：辛苦了，别太往心里去，下次总有机会的。`, 196, qTerms, Date.parse('2026-11-20T20:00:00+08:00'), {
    compactShort: true,
    bareLunarChu: true,
    multiAnchor: true,
    disableHeadBiasOnMatch: true,
    preserveLetterTail: true,
  })
  assert.ok(snip.length <= 196, `snippet must fit 196c cap, got ${snip.length}`)
  assert.ok(snip.includes('没过'), `snippet must preserve short outcome clause: ${snip}`)
  assert.ok(!snip.includes('于灯下'), `sign-off must be stripped before tail preservation: ${snip}`)
  assert.ok(snip.includes('挑不出差错') || snip.includes('有点堵'), `snippet must preserve substantive ending: ${snip}`)
})

test('r16 H-C default OFF: Natural mode Stage-2 output is 100% identical to v22-r15', () => {
  const hist = makeLongPersonaHistory(30, 30)
  const eng15 = new MnemonicEngine({ mode: 'v22-r15' })
  const eng16 = new MnemonicEngine({ mode: 'v22-r16' })
  eng15.ingestBatch(hist)
  eng16.ingestBatch(hist)
  eng15.beginTail()
  eng16.beginTail()

  const s15 = eng15.buildStage2R5({
    question: '下班了有点累，晚上吃什么好呢',
    now: '2026-09-15T19:00:00+08:00',
    cutoff_turn: 30,
    liveScriptStep: 1,
    expandedQueries: [],
  })
  const s16 = eng16.buildStage2R5({
    question: '下班了有点累，晚上吃什么好呢',
    now: '2026-09-15T19:00:00+08:00',
    cutoff_turn: 30,
    liveScriptStep: 1,
    expandedQueries: [],
  })
  assert.equal(s15.naturalMode, true)
  assert.equal(s16.naturalMode, true)
  assert.deepEqual(s16.stage2Messages, s15.stage2Messages)
})
