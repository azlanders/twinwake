import test from 'node:test'
import assert from 'node:assert/strict'
import { MnemonicEngine, natDueCompanionLinkedR10, ENGINE_VERSION } from '../engine/worker.mjs'

test('v22-r10 default mode, Short single-pass mergedStage3, and bit-exact rewind across subDocTexts', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r10' })
  assert.equal(eng.cfg.mode, 'v22-r10')
  assert.equal(eng.cfg.isR10, true)
  assert.equal(eng.cfg.isR9, true)

  eng.ingestTurn({
    turn: 1,
    time: '2026-08-01T10:00:00+08:00',
    user: '今天给自行车换了静音刹车片，花了65块钱，顺便找店里师傅调紧了变速线。',
    assistant: '65块挺划算的，雨天骑车也更稳当。',
  })
  eng.ingestTurn({
    turn: 2,
    time: '2026-08-02T10:00:00+08:00',
    user: '晚上煮了一碗西红柿鸡蛋面。',
    assistant: '挺清淡。',
  })

  // Short board buildStage2R5 sets mergedStage3=true, r10-short-verify, max_tokens=260, and full turn text
  const s2 = eng.buildStage2R5({
    question: '我换静音刹车片花了80块，算多吗？',
    now: '2026-08-05T14:00:00+08:00',
    cutoff_turn: 2,
    expandedQueries: [],
  })
  assert.equal(s2.mergedStage3, true)
  assert.equal(s2.stage2Tag, 'r10-short-verify')
  assert.equal(s2.stage2MaxTokens, 260)
  assert.ok(s2.stage2Messages[1].content.includes('premise_fix'))
  assert.ok(s2.stage2Messages[1].content.includes('雨天骑车也更稳当'))

  // buildStage3R9 skips on Short board
  const s3 = eng.buildStage3R9({
    question: '我换静音刹车片花了80块，算多吗？',
    now: '2026-08-05T14:00:00+08:00',
    cutoff_turn: 2,
    selection: { ids: [1], due_ids: [] },
  })
  assert.equal(s3.skipStage3, true)

  // Bit-exact rewind parity including subDocTexts
  const snapBefore = eng.debugState()
  const subLenBefore = eng.subDocTexts.length
  const tok = eng.mark()
  eng.beginTail()
  eng.ingestTurn({ turn: 3, time: '2026-08-06T10:00:00+08:00', user: '临时尾巴测试记录。', assistant: '好。' })
  eng.rewind(tok)
  assert.deepEqual(eng.debugState(), { ...snapBefore, generation: snapBefore.generation + 1 })
  assert.equal(eng.subDocTexts.length, subLenBefore)
})

test('v22-r10 Long two-pass rescue-anchor digest, zero-contamination 4-slot verification, and unclipped verbatim', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r10' })
  // Create Long-persona history (avgTurnChars >= 120) with a deep tail fact at char 500+
  const filler = '今天在阳台收拾花盆、擦拭窗户、整理旧杂志并给绿植浇水，顺手把书桌桌面清理了一遍。'.repeat(11)
  eng.ingestTurn({
    turn: 1,
    time: '2026-08-01T10:00:00+08:00',
    user: `见信如晤，下午天气闷热。${filler}尾段重要事项：刚给家里小橘猫称了体重，已经九斤二两，医生说该换低脂猫粮。`,
    assistant: '记下了，换低脂款确实更合适。',
  })
  for (let i = 2; i <= 12; i += 1) {
    eng.ingestTurn({
      turn: i,
      time: `2026-08-${String(i).padStart(2, '0')}T10:00:00+08:00`,
      user: `常规长信第${i}天记录：${'今天按部就班处理日常杂务、去菜市场买菜、整理房间并看了一会儿新闻。'.repeat(4)}`,
      assistant: '辛苦啦，早点休息。',
    })
  }

  // 1) Long Stage-2 uses r10-long-pin (120 tok, ids-only, mergedStage3=false) and surfaces rescued tail paragraph!
  const s2 = eng.buildStage2R5({
    question: '家里小宠物最近是不是该调整口粮了？',
    now: '2026-08-15T14:00:00+08:00',
    cutoff_turn: 12,
    expandedQueries: [],
  })
  assert.equal(s2.mergedStage3, false)
  assert.equal(s2.stage2Tag, 'r10-long-pin')
  assert.equal(s2.stage2MaxTokens, 120)
  assert.ok(!s2.stage2Messages[1].content.includes('"points"'), 'Long Stage-2 must not request digest-level points')
  assert.ok(s2.stage2Messages[1].content.includes('低脂猫粮'), 'Rescue-anchor propagation must surface deep tail paragraph in Long Stage-2 digest')

  // 2) Long Stage-3 uses r10-long-verify (300 tok, 4 typed conditional slots)
  const s3 = eng.buildStage3R9({
    question: '家里小宠物最近是不是该调整口粮了？',
    now: '2026-08-15T14:00:00+08:00',
    cutoff_turn: 12,
    selection: { ids: [1], due_ids: [] },
  })
  assert.equal(s3.skipStage3, false)
  assert.equal(s3.stage3Tag, 'r10-long-verify')
  assert.equal(s3.stage3MaxTokens, 300)
  assert.ok(s3.stage3Messages[1].content.includes('premise_fix'))

  // 3) Zero-contamination when all 4 slots are empty: NO 【核实参考】 block, full unclipped verbatim & full guardrails!
  const finClean = eng.finalizeR9({
    question: '家里小宠物最近是不是该调整口粮了？',
    now: '2026-08-15T14:00:00+08:00',
    cutoff_turn: 12,
    selection: { ids: [1], due_ids: [] },
    verification: { keep_ids: [1], due_ids: [], premise_fix: '', date_calc: '', plan_or_rule: '', agg_tally: '' },
  })
  assert.equal(finClean.meta.mode, 'r10-main-verify')
  assert.equal(finClean.meta.slots_count, 0)
  assert.ok(!finClean.prompt.includes('【核实参考】'), 'Empty 4 slots must omit 【核实参考】 block completely')
  assert.ok(finClean.prompt.includes('九斤二两') && finClean.prompt.includes('低脂猫粮'), 'Unclipped verbatim must preserve deep facts')
  assert.ok(finClean.prompt.includes('只用原话书名简称勿自行扩写全称'), 'Full v0.7.1 guardrail headers must be restored')

  // 4) Triggered slot renders 【核实参考】 and strips ungrounded numbers & #turn refs
  const finPremise = eng.finalizeR9({
    question: '小橘猫是不是已经重到十二斤了？',
    now: '2026-08-15T14:00:00+08:00',
    cutoff_turn: 12,
    selection: { ids: [1], due_ids: [] },
    verification: {
      keep_ids: [1],
      due_ids: [],
      premise_fix: '纠偏：[#1]原文实为九斤二两而非十二斤；另编造999元诊费。',
      date_calc: '',
      plan_or_rule: '',
      agg_tally: '',
    },
  })
  assert.equal(finPremise.meta.slots_count, 1)
  assert.ok(finPremise.prompt.includes('【核实参考】'))
  assert.ok(finPremise.prompt.includes('九斤二两'))
  assert.ok(!finPremise.prompt.includes('[#1]') && !finPremise.prompt.includes('999'))
})

test('v0.10.1 R10.1-N1..N3, M1..M2 book-title chain & 35m Long window, and epistemic plan guard', () => {
  assert.equal(ENGINE_VERSION, '1.4.0')

  // R10.1-N1: companion due record keeps linked meal/entity turns and drops unrelated side chores
  assert.equal(
    natDueCompanionLinkedR10(
      { user: '明早七点半我要煮燕麦牛奶粥当早饭。' },
      { user: '顺便切半个牛油果配着吃。' }
    ),
    true
  )
  assert.equal(
    natDueCompanionLinkedR10(
      { user: '明天下午三点记得去物业交停车费。' },
      { user: '昨天书房台灯接触不良闪了一下。' }
    ),
    false
  )

  // R10.1-M1 + R10.1-M2 + cutoff & rewind safety on Long persona
  const eng = new MnemonicEngine({ mode: 'v22-r10' })
  const pad = '日常整理读书笔记、摘抄段落并归档书架目录，天气晴朗安静。'.repeat(6)
  // Put 《乡土中国》 deep at the end of turn #1 (>300c) to prove rescue-anchor + M2 both work!
  eng.ingestTurn({
    turn: 1,
    time: '2026-06-01T09:00:00+08:00',
    user: `${pad}尾段记录：今天新买了《乡土中国》，刚读到第118页折了书角。`,
    assistant: '慢慢读。',
  })
  for (let i = 2; i <= 6; i += 1) {
    eng.ingestTurn({
      turn: i,
      time: `2026-06-0${i}T09:00:00+08:00`,
      user: `普通日常记录第${i}篇：${pad}`,
      assistant: '收到。',
    })
  }
  eng.ingestTurn({
    turn: 7,
    time: '2026-06-10T20:00:00+08:00',
    user: `晚上同事小周来家里借走了那本《乡土中国》，说月底前还我。${pad}`,
    assistant: '记下借书时间了。',
  })
  eng.ingestTurn({
    turn: 8,
    time: '2026-06-10T20:24:00+08:00',
    user: '另外小周顺带提了一句下周三要出差两天。',
    assistant: '好。',
  })
  // Future turn after cutoff=8 must NEVER leak into M2 title chain or M1 window
  eng.ingestTurn({
    turn: 9,
    time: '2026-06-25T10:00:00+08:00',
    user: `小周今天把《乡土中国》还回来了，还夹了一张书签。${pad}`,
    assistant: '完璧归赵。',
  })

  const s2 = eng.buildStage2R5({
    question: '小周借走的那本书我之前读到哪一页了？',
    now: '2026-06-12T10:00:00+08:00',
    cutoff_turn: 8,
    expandedQueries: [],
  })
  assert.ok(s2.stage2Messages[1].content.includes('[#1 '), 'R10.1-M2 must pull prior turn sharing 《title》')
  assert.ok(s2.stage2Messages[1].content.includes('第118页'), 'R10.1-M2 rescue hint must surface deep 《title》 clause in Stage-2 digest')
  assert.ok(!s2.stage2Messages[1].content.includes('[#9 '), 'R10.1-M2 must strictly enforce turn <= cutoff')

  const s3 = eng.buildStage3R9({
    question: '小周借书那天晚上还顺嘴说了什么安排？',
    now: '2026-06-12T10:00:00+08:00',
    cutoff_turn: 8,
    selection: { ids: [7], due_ids: [] },
  })
  assert.ok(s3.stage3Messages[1].content.includes('[#8 ') || s3.stage3Messages[1].content.includes('#8'), 'R10.1-M1 must include <=35min short continuation on Long persona')
  assert.ok(s3.stage3Messages[1].content.includes('实际结果未记录'), 'Epistemic plan guard must appear in Stage-3 instructions')
})
