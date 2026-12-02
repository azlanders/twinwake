import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MnemonicEngine,
  ENGINE_VERSION,
  resolveAllDates,
  inlineDateHintsV2,
  validateEvidenceCardR17,
} from '../engine/worker.mjs'

function makeShortHistory(count = 12) {
  const out = []
  for (let i = 1; i <= count; i += 1) {
    out.push({
      turn: i,
      time: `2026-11-${String(Math.min(28, 10 + i)).padStart(2, '0')}T10:00:00+08:00`,
      user: `第${i}轮日常记录，今天天气晴朗，顺路买了两斤橘子。`,
      assistant: `记下了第${i}轮。`,
    })
  }
  return out
}

function makeLongHistory(count = 16, padLen = 150) {
  const pad = '今日散步记录日常杂项与天气变化内容。'.repeat(Math.ceil(padLen / 18)).slice(0, padLen)
  const out = []
  for (let i = 1; i <= count; i += 1) {
    const day = 1 + Math.floor((i - 1) / 2)
    out.push({
      turn: i,
      time: `2026-10-${String(day).padStart(2, '0')}T10:00:00+08:00`,
      user: `第${i}封长信记录日常安排与备忘。${pad}`,
      assistant: `收到了第${i}封来信，我都记在心里。`,
    })
  }
  return out
}

test('r17 mode v22-r17, default v22-r19 version 1.8.0, and inheritance from r16', () => {
  assert.equal(ENGINE_VERSION, '1.8.1')
  const engDefault = new MnemonicEngine()
  assert.equal(engDefault.cfg.mode, 'v22-r18-1')
  const eng = new MnemonicEngine({ mode: 'v22-r17' })
  assert.equal(eng.cfg.mode, 'v22-r17')
  assert.equal(eng.cfg.isR17, true)
  assert.equal(eng.cfg.isR16, true)
  assert.equal(eng.cfg.isR15, true)
  assert.equal(eng._cfgShort.isR17, true)
  assert.equal(eng._cfgShort.isR16, true)
})

test('r17 U4: resolveAllDates bare-weekday deadline & obligation cues never resolve < turn date', () => {
  // Tue 2026-11-24: Monday is back=1, fwd=6. Deadline/obligation MUST resolve forward to 2026-11-30!
  const tueMs = Date.parse('2026-11-24T19:00:00+08:00')
  const h1 = resolveAllDates('这两天顺手拍了呗，周一前得备好两张一寸照片。', tueMs, { bareWeekday: true, bareLunarChu: true })
  const bare1 = h1.find((x) => x.ruleKind === 'bare_weekday')
  assert.ok(bare1, 'must resolve bare weekday deadline')
  assert.equal(bare1.ymd, '2026-11-30', 'deadline Mon on Tue must resolve forward to 2026-11-30, never 2026-11-23')

  // Sun 2026-10-11: Friday is back=2, fwd=5.
  const sunMs = Date.parse('2026-10-11T15:00:00+08:00')
  for (const phrase of ['周五前给他回话', '周五之前提交材料', '周五截止报名', '周五之内交表', '最迟周五务必送到']) {
    const hits = resolveAllDates(phrase, sunMs, { bareWeekday: true, bareLunarChu: true })
    const b = hits.find((x) => x.ruleKind === 'bare_weekday')
    assert.ok(b, `expected hit for: ${phrase}`)
    assert.equal(b.ymd, '2026-10-16', `deadline "${phrase}" must resolve >= turn date (2026-10-16)`)
  }

  // Inline hint check
  const hinted = inlineDateHintsV2('周一前得备好材料', tueMs, { bareLunarChu: true })
  assert.ok(hinted.includes('2026-11-30'), `expected 2026-11-30 in ${hinted}`)
  assert.ok(!hinted.includes('2026-11-23'), `must not emit past date 2026-11-23 in ${hinted}`)

  // Past-cue / habitual / hypothetical / non-obligation "舍不得" MUST NOT flip!
  const thuMs = Date.parse('2026-10-22T15:00:00+08:00') // Thu: Wed is back=1
  const hPast = resolveAllDates('周三的球他舍不得，还是去了趟操场', thuMs, { bareWeekday: true, bareLunarChu: true })
  const bPast = hPast.find((x) => x.ruleKind === 'bare_weekday')
  assert.ok(bPast && bPast.ymd === '2026-10-21', '舍不得 must not be treated as obligation 得')

  const hHabit = resolveAllDates('平时周一都要开早会', tueMs, { bareWeekday: true, bareLunarChu: true })
  assert.equal(hHabit.filter((x) => x.ruleKind === 'bare_weekday').length, 0, 'habitual weekday remains blocked')

  const hHypo = resolveAllDates('如果周一前下雨就取消', tueMs, { bareWeekday: true, bareLunarChu: true })
  assert.equal(hHypo.filter((x) => x.ruleKind === 'bare_weekday').length, 0, 'hypothetical weekday remains blocked')

  const hRetro = resolveAllDates('周一看完了那本书', tueMs, { bareWeekday: true, bareLunarChu: true })
  const bRetro = hRetro.find((x) => x.ruleKind === 'bare_weekday')
  assert.ok(bRetro && bRetro.ymd === '2026-11-23', 'retrospective past action remains past')

  // Legacy deadlineForward: false keeps exact r16 behavior
  const hLegacy = resolveAllDates('周一前得备好', tueMs, { bareWeekday: true, bareLunarChu: true, deadlineForward: false })
  assert.equal(hLegacy.find((x) => x.ruleKind === 'bare_weekday')?.ymd, '2026-11-23')
})

test('r17 U1: Stage-2 Evidence Card schema (ids/due_ids first, max_tokens 200/220) for both short & long personas', () => {
  for (const [label, hist] of [['short', makeShortHistory(15)], ['long', makeLongHistory(15, 160)]]) {
    const eng = new MnemonicEngine({ mode: 'v22-r17' })
    eng.ingestBatch(hist)
    const normal = eng.buildStage2R5({
      question: '上次顺路买橘子是什么品种？',
      now: '2026-11-29T10:00:00+08:00',
      cutoff_turn: 15,
    })
    assert.equal(normal.naturalMode, false)
    assert.equal(normal.stage2MaxTokens, 200, `${label} normal max_tokens must be 200`)
    const uTxt = normal.stage2Messages.map((m) => m.content).join('\n')
    const iIds = uTxt.indexOf('"ids"')
    const iDue = uTxt.indexOf('"due_ids"')
    const iLink = uTxt.indexOf('"link"')
    const iMust = uTxt.indexOf('"must"')
    const iAvoid = uTxt.indexOf('"avoid"')
    assert.ok(iIds > 0 && iDue > iIds && iLink > iDue && iMust > iLink && iAvoid > iMust, `${label}: ids/due_ids must precede link/must/avoid`)

    const agg = eng.buildStage2R5({
      question: '帮我把这段时间所有买过的水果清单全部列出来汇总一下',
      now: '2026-11-29T10:00:00+08:00',
      cutoff_turn: 15,
    })
    assert.equal(agg.stage2MaxTokens, 220, `${label} agg max_tokens must be 220`)
  }
})

test('r17 U1 validator: grounding + condition/premise safety (never strips 如果/万一/前提)', () => {
  const recs = [
    {
      turn: 5,
      createdAt: Date.parse('2026-11-24T19:00:00+08:00'),
      user: '单位培训要求交两张蓝底一寸照片，最迟周一前得备好，如果当天忘带就要补考。',
      assistant: '那路过照相馆顺手拍了呗，前提是周一前备好。',
    },
    {
      turn: 8,
      createdAt: Date.parse('2026-11-25T10:00:00+08:00'),
      user: '预约了口腔检查，要是下雨就改期，万一堵车提前十分钟打电话。',
      assistant: '好的，记住了。',
    },
  ]
  const card = validateEvidenceCardR17({
    selection: {
      ids: [5, 8],
      due_ids: [],
      link: '路过照相馆对应培训蓝底一寸照片，周一前备好',
      must: [
        '两张蓝底一寸照片 [#5]',
        '如果当天忘带就要补考',
        '前提：如果下雨就改期',
        '万一堵车提前十分钟打电话',
        '编造价格88元', // hallucinated digit -> must drop
        '完全无关的虚构事件内容', // low overlap -> must drop
      ],
      avoid: '拍照价格/店铺位置',
    },
    evidenceRecs: recs,
    qStr: '下班路过照相馆了',
    recentTurnsText: '',
    totalActiveRecords: 20,
  })
  assert.equal(card.active, true)
  assert.equal(card.link, '路过照相馆对应培训蓝底一寸照片，周一前备好')
  assert.equal(card.avoid, '拍照价格/店铺位置')
  assert.equal(card.must.length, 4, 'capped at 4 grounded must items')
  assert.ok(card.must.includes('两张蓝底一寸照片'), '#5 tag dropped while keeping grounded text')
  assert.ok(card.must.includes('如果当天忘带就要补考'), '如果 qualifier preserved intact')
  assert.ok(card.must.includes('前提：如果下雨就改期'), '前提/如果 qualifier NEVER stripped')
  assert.ok(card.must.includes('万一堵车提前十分钟打电话'), '万一 qualifier preserved intact')
  assert.ok(!card.must.some((m) => m.includes('88元')), 'hallucinated digit must be rejected')

  // Ungrounded link / avoid with digits / hallucinated condition must be rejected
  const bad = validateEvidenceCardR17({
    selection: {
      ids: [5],
      due_ids: [],
      link: '完全不搭界的秘密旅游计划',
      must: ['如果满500减100就买'],
      avoid: '不要提99元的价格',
    },
    evidenceRecs: recs,
    qStr: '今天有点困',
    recentTurnsText: '',
    totalActiveRecords: 20,
  })
  assert.equal(bad.active, false)
  assert.equal(bad.link, '')
  assert.deepEqual(bad.must, [])
  assert.equal(bad.avoid, '')
})

test('r17 U2+U3: 【作答核对】, recency footer (3/4句, omitted on isAgg), link-gated restraint, and bit-exact r16 fallback', () => {
  const hist = makeShortHistory(10)
  hist[4] = {
    turn: 5,
    time: '2026-11-24T19:00:00+08:00',
    user: '单位培训要求去照相馆拍两张蓝底一寸照片，别忘了带身份证复印件，如果当天忘带就要补考。',
    assistant: '记下了，顺路去照相馆拍一下。',
  }
  const eng16 = new MnemonicEngine({ mode: 'v22-r16' })
  const eng17 = new MnemonicEngine({ mode: 'v22-r17' })
  eng16.ingestBatch(hist)
  eng17.ingestBatch(hist)

  // 1) Implicit statement with validated link -> 【作答核对】 + footer (3句) + U3 omits casual-opener muzzle!
  const implicitRes = eng17.finalizeR5({
    question: '下班路过照相馆了',
    now: '2026-11-27T18:00:00+08:00',
    cutoff_turn: 10,
    selection: {
      ids: [5],
      due_ids: [],
      link: '路过照相馆对应培训蓝底一寸照片',
      must: ['两张蓝底一寸照片', '如果当天忘带就要补考'],
      avoid: '拍照价格',
    },
  })
  const idxMem = implicitRes.prompt.indexOf('\n【相关记忆】\n')
  const idxCard = implicitRes.prompt.indexOf('\n【作答核对】\n')
  const idxRecent = implicitRes.prompt.indexOf('\n【最近对话】\n')
  assert.ok(idxMem >= 0 && idxCard > idxMem && idxRecent > idxCard, '【作答核对】 must sit between 【相关记忆】 and 【最近对话】')
  assert.ok(implicitRes.prompt.includes('·眼下话头对应：路过照相馆对应培训蓝底一寸照片'), 'link line present')
  assert.ok(implicitRes.prompt.includes('·须一并说到：两张蓝底一寸照片；如果当天忘带就要补考'), 'must line preserves 如果 qualifier')
  assert.ok(implicitRes.prompt.includes('·记忆未写、勿补：拍照价格'), 'avoid line present')
  assert.ok(!implicitRes.prompt.includes('切勿主动提起【相关记忆】里的其他旧事'), 'U3: validated link omits lexical casual-opener muzzle')
  assert.ok(implicitRes.prompt.trim().endsWith('一般不超过3句。）'), 'short persona footer caps at 3 sentences')

  // 2) Implicit statement with link == "" -> U3 keeps restraint line!
  const noLinkRes = eng17.finalizeR5({
    question: '刚下班到家有点累，顺路买橘子歇会儿',
    now: '2026-11-27T18:00:00+08:00',
    cutoff_turn: 10,
    selection: {
      ids: [5],
      due_ids: [],
      link: '',
      must: ['两张蓝底一寸照片'],
      avoid: '',
    },
  })
  assert.ok(noLinkRes.prompt.includes('切勿主动提起【相关记忆】里的其他旧事'), 'U3: empty link preserves restraint line')

  // 3) Strict bit-exact r16 fallback when link/must/avoid absent OR empty OR all fail validation!
  const r16Legacy = eng16.finalizeR5({
    question: '下班路过照相馆了',
    now: '2026-11-27T18:00:00+08:00',
    cutoff_turn: 10,
    selection: { ids: [5], due_ids: [] },
  })
  const r17Legacy = eng17.finalizeR5({
    question: '下班路过照相馆了',
    now: '2026-11-27T18:00:00+08:00',
    cutoff_turn: 10,
    selection: { ids: [5], due_ids: [] },
  })
  const r17Empty = eng17.finalizeR5({
    question: '下班路过照相馆了',
    now: '2026-11-27T18:00:00+08:00',
    cutoff_turn: 10,
    selection: { ids: [5], due_ids: [], link: '', must: [], avoid: '' },
  })
  const r17Invalid = eng17.finalizeR5({
    question: '下班路过照相馆了',
    now: '2026-11-27T18:00:00+08:00',
    cutoff_turn: 10,
    selection: { ids: [5], due_ids: [], link: '完全编造的火星计划', must: ['编造999元'], avoid: '含数字123' },
  })
  assert.equal(r17Legacy.prompt, r16Legacy.prompt, 'legacy Stage-2 JSON must be bit-exact equal to r16')
  assert.equal(r17Empty.prompt, r16Legacy.prompt, 'empty link/must/avoid must be bit-exact equal to r16')
  assert.equal(r17Invalid.prompt, r16Legacy.prompt, 'ungrounded link/must/avoid must fall back bit-exact to r16')

  // 4) isAgg omits "一般不超过3/4句" in recency footer; long persona non-agg uses 4句
  const longHist = makeLongHistory(12, 160)
  longHist[4] = {
    turn: 5,
    time: '2026-10-05T10:00:00+08:00',
    user: '今日去书市买了两本画册，花了120元，另外还给朋友捎了一套陶瓷杯具。' + '记录常规交接明细与日常备忘内容。'.repeat(8),
    assistant: '记下了画册和杯具。',
  }
  const engLong = new MnemonicEngine({ mode: 'v22-r17' })
  engLong.ingestBatch(longHist)
  const longNormal = engLong.finalizeR5({
    question: '之前买画册花了多少钱？',
    now: '2026-10-12T10:00:00+08:00',
    cutoff_turn: 12,
    selection: { ids: [5], due_ids: [], link: '', must: ['花了120元'], avoid: '杯具价格' },
  })
  assert.ok(longNormal.prompt.trim().endsWith('一般不超过4句。）'), 'long persona non-agg footer caps at 4 sentences')

  const longAgg = engLong.finalizeR5({
    question: '帮我把这段时间所有买过的东西全部列出来汇总一下',
    now: '2026-10-12T10:00:00+08:00',
    cutoff_turn: 12,
    selection: { ids: [5], due_ids: [], link: '', must: ['花了120元'], avoid: '杯具价格' },
  })
  assert.ok(longAgg.prompt.includes('【作答核对】'), 'agg retains 【作答核对】')
  assert.ok(longAgg.prompt.includes('（只用上面写明的事实'), 'agg retains closed-world footer')
  assert.ok(!/一般不超过[34]句/.test(longAgg.prompt), 'isAgg MUST omit 一般不超过3/4句 sentence cap')
})

test('r17 Natural mode is 100% bit-identical to v22-r16 even with bare-weekday deadlines in history', () => {
  const hist = makeShortHistory(15)
  hist[8] = {
    turn: 9,
    time: '2026-11-24T19:00:00+08:00',
    user: '单位培训要两张一寸照片，周一前得备好，记得提醒我。',
    assistant: '好的，周一前得备好，我记下来提醒你。',
  }
  const eng16 = new MnemonicEngine({ mode: 'v22-r16' })
  const eng17 = new MnemonicEngine({ mode: 'v22-r17' })
  eng16.ingestBatch(hist)
  eng17.ingestBatch(hist)
  eng16.beginTail()
  eng17.beginTail()

  for (const [q, now] of [
    ['下班了有点累，晚上吃什么好呢', '2026-11-27T19:00:00+08:00'],
    ['早上好，今天有什么安排吗', '2026-11-30T09:00:00+08:00'],
  ]) {
    const p16 = eng16.prepareR5({ question: q, now, cutoff_turn: 15, liveScriptStep: 0 })
    const p17 = eng17.prepareR5({ question: q, now, cutoff_turn: 15, liveScriptStep: 0 })
    assert.deepEqual(p17, p16, `Natural prepareR5 must be bit-identical to r16 for "${q}"`)

    const s16 = eng16.buildStage2R5({ question: q, now, cutoff_turn: 15, liveScriptStep: 0 })
    const s17 = eng17.buildStage2R5({ question: q, now, cutoff_turn: 15, liveScriptStep: 0 })
    assert.deepEqual(s17, s16, `Natural buildStage2R5 must be bit-identical to r16 for "${q}"`)

    const f16 = eng16.finalizeR5({
      question: q,
      now,
      cutoff_turn: 15,
      liveScriptStep: 0,
      selection: { mode: 'APPLY_MEMORY', keep_clusters: ['M1'], cue: '一寸照片' },
    })
    const f17 = eng17.finalizeR5({
      question: q,
      now,
      cutoff_turn: 15,
      liveScriptStep: 0,
      selection: { mode: 'APPLY_MEMORY', keep_clusters: ['M1'], cue: '一寸照片' },
    })
    assert.deepEqual(f17, f16, `Natural finalizeR5 must be bit-identical to r16 for "${q}"`)
  }
})
