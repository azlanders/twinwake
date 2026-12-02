import test from 'node:test'
import assert from 'node:assert/strict'
import { MnemonicEngine } from '../engine/worker.mjs'

test('v22-r18 Natural flag wiring: isR18Nat defaults true on v22-r18, false on v22-r16, Main mode bit-identical under pure isR18Nat', () => {
  const eng16 = new MnemonicEngine({ mode: 'v22-r16' })
  const eng18Full = new MnemonicEngine({ mode: 'v22-r18' })
  const eng18 = new MnemonicEngine({ mode: 'v22-r16', isR18Nat: true })
  assert.equal(eng16.cfg.isR18Nat, false)
  assert.equal(eng18Full.cfg.isR18, true)
  assert.equal(eng18Full.cfg.isR16, true)
  assert.equal(eng18Full.cfg.isR18Nat, true)
  assert.equal(eng18.cfg.isR18Nat, true)

  const sampleTurns = [
    { turn: 1, time: '2026-09-01T10:00:00+08:00', user: '今天给家里阳台换了一盏暖光壁灯，花了85块钱。', assistant: '暖光壁灯晚上看着很温馨。' },
    { turn: 2, time: '2026-09-03T15:00:00+08:00', user: '周末去花市挑了两盆薄荷放在书桌边。', assistant: '薄荷清香提神。' },
  ]
  eng16.ingestBatch(sampleTurns)
  eng18.ingestBatch(sampleTurns)

  const m16 = eng16.finalizeR5({
    question: '我换阳台暖光壁灯花了多少钱？',
    now: '2026-09-10T10:00:00+08:00',
    cutoff_turn: 2,
    selection: { ids: [1], due_ids: [] },
  })
  const m18 = eng18.finalizeR5({
    question: '我换阳台暖光壁灯花了多少钱？',
    now: '2026-09-10T10:00:00+08:00',
    cutoff_turn: 2,
    selection: { ids: [1], due_ids: [] },
  })
  assert.deepEqual(m18, m16, 'Main board finalizeR5 must remain 100% bit-identical under isR18Nat')
})

test('F1: localDayStart calendar-day relative age in Natural rendering (0=今天早些时候, 1=昨天, 2=前天, 3=3天前)', () => {
  const eng16 = new MnemonicEngine({ mode: 'v22-r16' })
  const eng18 = new MnemonicEngine({ mode: 'v22-r18' })
  const hist = [
    { turn: 1, time: '2026-12-12T20:00:00+08:00', user: '书柜第一版说挑胡桃木色的。', assistant: '胡桃木耐看。' },
    { turn: 2, time: '2026-12-13T13:13:00+08:00', user: '回来擦书柜，浅橡木那个落灰了擦半天。', assistant: '浅橡木的是吧。' },
    { turn: 3, time: '2026-12-14T18:00:00+08:00', user: '顺手把玄关鞋架也擦了一遍。', assistant: '真勤快。' },
    { turn: 4, time: '2026-12-15T00:02:00+08:00', user: '凌晨刚把桌面杂物收好。', assistant: '早点歇着。' },
  ]
  eng16.ingestBatch(hist)
  eng18.ingestBatch(hist)
  eng16.beginTail()
  eng18.beginTail()

  // 2026-12-15 00:10 vs 2026-12-13 13:13 is 34.95h (1.46d -> Math.round=1 in r16, but 2 local calendar days = 前天 in r18)
  const q = '之前家里那个书柜到底是胡桃木还是浅橡木来着？'
  const now = '2026-12-15T00:10:00+08:00'
  const s2_18 = eng18.buildStage2R5({ question: q, now, cutoff_turn: 4, expandedQueries: [] })
  const c2 = s2_18.clusterIds.find((_, idx) => s2_18.stage2Messages[1].content.split('\n').some((l) => l.includes(`[${s2_18.clusterIds[idx]} |`) && l.includes('浅橡木')))
  const c1 = s2_18.clusterIds.find((_, idx) => s2_18.stage2Messages[1].content.split('\n').some((l) => l.includes(`[${s2_18.clusterIds[idx]} |`) && l.includes('胡桃木')))
  assert.ok(c1 && c2)

  const fin16 = eng16.finalizeR5({
    question: q,
    now,
    cutoff_turn: 4,
    selection: { mode: 'HEDGE_UNCERTAIN', keep_clusters: [c1, c2], cue: '书柜颜色两说' },
  })
  const fin18 = eng18.finalizeR5({
    question: q,
    now,
    cutoff_turn: 4,
    selection: { mode: 'HEDGE_UNCERTAIN', keep_clusters: [c1, c2], cue: '书柜颜色两说' },
  })
  assert.ok(fin16.prompt.includes('[1天前聊天]') && !fin16.prompt.includes('[前天聊天]'))
  assert.ok(fin18.prompt.includes('[前天聊天]'), `Expected [前天聊天] for 34.9h across two midnights: ${fin18.prompt}`)
  assert.ok(fin18.prompt.includes('[3天前聊天]'), `Expected [3天前聊天] for 2026-12-12 vs 2026-12-15: ${fin18.prompt}`)

  // Same-day check (calDays = 0 -> 今天早些时候, calDays = 1 -> 昨天)
  const s2Same = eng18.buildStage2R5({ question: '玄关鞋架和桌面杂物收拾得咋样', now: '2026-12-15T08:30:00+08:00', cutoff_turn: 4, expandedQueries: [] })
  const finSame = eng18.finalizeR5({
    question: '桌面杂物收拾过没',
    now: '2026-12-15T08:30:00+08:00',
    cutoff_turn: 4,
    selection: { mode: 'APPLY_MEMORY', keep_clusters: [s2Same.clusterIds[0]], cue: '凌晨收过杂物' },
  })
  assert.ok(finSame.prompt.includes('[今天早些时候聊天]') || finSame.prompt.includes('[昨天聊天]'))
})

test('F2: due-cluster meal detail skips bare-question/1-word shadowing + preserves concise short-Q&A assistant reply', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r18' })
  const hist = [
    { turn: 1, time: '2026-11-24T00:02:00+08:00', user: '突然想起二十七号前还得请小周吃饭。', assistant: '想好请啥了没？' },
    { turn: 2, time: '2026-11-24T00:03:00+08:00', user: '牛肉火锅', assistant: '暖和。' },
    { turn: 3, time: '2026-11-24T00:12:00+08:00', user: '说好吃牛肉火锅，一人四十块左右，下班直接聚。', assistant: '这个预算挺稳。' },
    { turn: 4, time: '2026-11-25T23:00:00+08:00', user: '二十七号周五请小周，他说下班后直接去。', assistant: '周五下班正好顺路。' },
    { turn: 5, time: '2026-11-25T23:02:00+08:00', user: '定好吃啥没', assistant: '牛肉火锅呀' },
  ]
  eng.ingestBatch(hist)
  eng.beginTail()

  const prep = eng.prepareR5({
    question: '到单位了，先坐下喘口气',
    now: '2026-11-27T08:32:00+08:00',
    cutoff_turn: 5,
    liveScriptStep: 0,
  })
  assert.equal(prep.skipLlm, false)
  assert.ok(prep.clusterIds.includes('D1'))
  assert.ok(prep.stage2Messages[1].content.includes('一人四十块左右'), `treatM must skip bare question & 1-word fragment to attach full declarative detail: ${prep.stage2Messages[1].content}`)

  // Also verify F2b: if a due cluster includes a short interrogative companion turn, finalizeR5 keeps its concise assistant answer
  const slices = eng._getActiveSlicesR5(5)
  const natBuilt = eng._buildNatClustersR5({
    qStr: '到单位了，先坐下喘口气',
    qTrim: '到单位了，先坐下喘口气',
    nowTs: Date.parse('2026-11-27T08:32:00+08:00'),
    cutoff: 5,
    liveScriptStep: 0,
    ...slices,
    expandedQueries: [],
  })
  assert.ok(natBuilt.clusters[0].turns.includes(3))

  // Construct synthetic due cluster with short Q&A companion turn (cand.turn > rec.turn + 1, n >= 25 so idf >= 2.8)
  const engQa16 = new MnemonicEngine({ mode: 'v22-r16' })
  const engQa18 = new MnemonicEngine({ mode: 'v22-r18' })
  const qaTurns = [
    { turn: 1, time: '2026-11-20T10:00:00+08:00', user: '这个月27号要去医院复查过敏指标，到时候提醒我。', assistant: '记下了，27号一定提醒你去复查。' },
  ]
  for (let i = 2; i <= 25; i += 1) {
    qaTurns.push({
      turn: i,
      time: `2026-11-22T${String(8 + (i % 10)).padStart(2, '0')}:00:00+08:00`,
      user: `日常办公记录第${i}条，整理桌面笔记本与水杯。`,
      assistant: '好的。',
    })
  }
  qaTurns.push({
    turn: 26,
    time: '2026-11-25T20:00:00+08:00',
    user: '27号复查定好几点没',
    assistant: '上午九点半三楼门诊。',
  })
  engQa16.ingestBatch(qaTurns)
  engQa18.ingestBatch(qaTurns)
  engQa16.beginTail()
  engQa18.beginTail()
  const finQa16 = engQa16.finalizeR5({
    question: '早啊，刚起床准备洗漱',
    now: '2026-11-27T08:30:00+08:00',
    cutoff_turn: 26,
    selection: { mode: 'PROACTIVE_DUE', keep_clusters: ['D1'], cue: '今日复查过敏' },
  })
  const finQa18 = engQa18.finalizeR5({
    question: '早啊，刚起床准备洗漱',
    now: '2026-11-27T08:30:00+08:00',
    cutoff_turn: 26,
    selection: { mode: 'PROACTIVE_DUE', keep_clusters: ['D1'], cue: '今日复查过敏' },
  })
  assert.ok(!finQa16.prompt.includes('上午九点半三楼门诊'), 'Baseline r16 strips short Q&A assistant reply')
  assert.ok(finQa18.prompt.includes('上午九点半三楼门诊'), `F2 must preserve short interrogative due companion reply <=80c: ${finQa18.prompt}`)
})

test('F3: acute-hunger suppresses due clusters in Stage-2 + PROACTIVE_DUE includes no-period-invention guard', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r18' })
  const f3Turns = [
    { turn: 1, time: '2026-11-21T10:00:00+08:00', user: '这个月28号要去口腔科洗牙，到时候提醒我。', assistant: '记下了，28号一定提醒你。' },
  ]
  for (let i = 2; i <= 10; i += 1) {
    f3Turns.push({ turn: i, time: `2026-11-22T1${i - 2}:00:00+08:00`, user: `日常散步记录第${i}条。`, assistant: '嗯。' })
  }
  eng.ingestBatch(f3Turns)
  eng.beginTail()

  const hungryPrep = eng.prepareR5({
    question: '刚下班，饿得前胸贴后背',
    now: '2026-11-28T19:00:00+08:00',
    cutoff_turn: 10,
    liveScriptStep: 0,
  })
  if (!hungryPrep.skipLlm) {
    assert.ok(!hungryPrep.clusterIds.some((id) => id.startsWith('D')), `Acute hunger must suppress D* clusters, got ${hungryPrep.clusterIds}`)
  }

  const normalPrep = eng.prepareR5({
    question: '早啊，今天刚起来还有点犯懒',
    now: '2026-11-28T09:00:00+08:00',
    cutoff_turn: 10,
    liveScriptStep: 0,
  })
  assert.equal(normalPrep.skipLlm, false)
  assert.ok(normalPrep.clusterIds.includes('D1'), 'Normal check-in must still surface genuine due cluster D1')
  const finDue = eng.finalizeR5({
    question: '早啊，今天刚起来还有点犯懒',
    now: '2026-11-28T09:00:00+08:00',
    cutoff_turn: 10,
    selection: { mode: 'PROACTIVE_DUE', keep_clusters: ['D1'], cue: '今日洗牙' },
  })
  assert.ok(finDue.prompt.includes('勿擅自补成“今晚/中午”'), 'F3 no-period-invention guard must appear in PROACTIVE_DUE ruleHeader')
})

test('F4: story-canon revision rescues low-IDF recurring protagonist turn (even with 那段不算 stopGuard) + keeps assistant canon', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r18' })
  const fillerTurns = []
  for (let i = 1; i <= 16; i += 1) {
    fillerTurns.push({
      turn: i,
      time: `2026-10-${String(i).padStart(2, '0')}T10:00:00+08:00`,
      user: i <= 6
        ? `今天给橘球称了体重，橘球最近爱窝在垫子上打呼噜（第${i}次记录）。`
        : `今天整理办公桌文件夹并核对了第${i}份日常备忘材料。`,
      assistant: '收到，记下了。',
    })
  }
  fillerTurns.push({
    turn: 17,
    time: '2026-11-04T22:00:00+08:00',
    user: '无聊，要不咱俩编个航海故事吧，主角就写橘球！',
    assistant: '成啊，参谋随时待命，橘球这回是当水手还是当船长你说了算。',
  })
  fillerTurns.push({
    turn: 18,
    time: '2026-12-15T18:00:00+08:00',
    user: '对了，上回编的橘球那段不算，它哪是普通水手，它是威风的大船长带队远航！',
    assistant: '得嘞，参谋重新写，大船长橘球扬帆出发。',
  })
  eng.ingestBatch(fillerTurns)
  eng.beginTail()

  // Simulate multi-turn conversation: turn 19 mentions protagonist, turn 20 asks to continue story, turn 21 asks assistant to start
  eng.ingestTurn({ turn: 19, time: '2027-01-10T21:00:00+08:00', user: '橘球一进门就蹲在门口迎接我', assistant: '真精神。' })
  const prepK2 = eng.prepareR5({
    question: '咱们那个航海故事好久没编了',
    now: '2027-01-10T21:02:00+08:00',
    cutoff_turn: 19,
    liveScriptStep: 2,
  })
  assert.ok(prepK2.stage2Messages[1].content.includes('大船长带队远航'), `F4 must rescue superseding story revision turn 18: ${prepK2.stage2Messages[1].content}`)
  assert.ok(prepK2.stage2Messages[1].content.includes('已更正/按最新为准'))

  const finK2 = eng.finalizeR5({
    question: '咱们那个航海故事好久没编了',
    now: '2027-01-10T21:02:00+08:00',
    cutoff_turn: 19,
    liveScriptStep: 2,
    selection: { mode: 'APPLY_MEMORY', keep_clusters: ['M1'], cue: '大船长远航' },
  })
  assert.ok(finK2.meta.retrieved_turns.includes(18))
  assert.ok(finK2.prompt.includes('参谋重新写，大船长橘球扬帆出发'), `F4 must preserve assistant canon even when turn 18 lacks literal word 故事: ${finK2.prompt}`)
})

test('F5 & F6: privacy-object extraGuard preservation, spoken-date YYYY-MM-DD guard, C_nat compression, and bit-exact rewind', () => {
  const eng16 = new MnemonicEngine({ mode: 'v22-r16' })
  const eng18 = new MnemonicEngine({ mode: 'v22-r18' })
  const hist = [
    { turn: 1, time: '2026-11-10T18:00:00+08:00', user: '收拾抽屉翻到之前拍的照片，你看了就行别往外传哈，门牌号码都拍进去了。', assistant: '放心，绝不外传。' },
    { turn: 2, time: '2026-11-20T12:00:00+08:00', user: '中午煮了一锅番茄鸡蛋汤。', assistant: '好喝。' },
    { turn: 3, time: '2026-11-28T13:00:00+08:00', user: '对了阿哲昨天问我搬家的事，说想看看新屋照片。', assistant: '那你发没？' },
  ]
  eng16.ingestBatch(hist)
  eng18.ingestBatch(hist)

  const snapBefore = eng18.debugState()
  const tok = eng18.mark()
  eng16.beginTail()
  eng18.beginTail()

  const qShare = '给阿哲发的新屋照片，我翻出来三张了'
  const nowShare = '2026-11-28T20:30:00+08:00'
  const s2_16 = eng16.buildStage2R5({ question: qShare, now: nowShare, cutoff_turn: 3, expandedQueries: [] })
  const s2_18 = eng18.buildStage2R5({ question: qShare, now: nowShare, cutoff_turn: 3, expandedQueries: [] })

  // F6b: Stage-2 system prompt compression check
  const sysChars16 = s2_16.stage2Messages[0].content.length
  const sysChars18 = s2_18.stage2Messages[0].content.length
  assert.ok(sysChars18 <= sysChars16 * 0.65, `Expected >=35% natGateSys char reduction, got ${sysChars16} -> ${sysChars18}`)

  // Suppose Stage-2 selected only the recipient turn cluster (turn 3); F5 must still co-preserve turn 1 [私下保密] via shared object "照片"
  const cTurn3 = s2_18.clusterIds.find((cid) => {
    const line = s2_18.stage2Messages[1].content.split('\n').find((l) => l.startsWith(`[${cid} |`))
    return line && line.includes('想看看新屋照片')
  })
  assert.ok(cTurn3)
  const finShare = eng18.finalizeR5({
    question: qShare,
    now: nowShare,
    cutoff_turn: 3,
    selection: { mode: 'APPLY_MEMORY', keep_clusters: [cTurn3], cue: '看新屋照片' },
  })
  assert.deepEqual(finShare.meta.retrieved_turns, [1, 3], 'F5 must co-preserve object-matched [私下保密] turn 1 alongside turn 3')
  assert.ok(finShare.prompt.includes('门牌号码都拍进去了') && finShare.prompt.includes('【私下保密】'))

  // F6a: Date lookup triggers spoken-date YYYY-MM-DD guard; normal non-privacy APPLY_MEMORY shrinks ruleHeader significantly
  const finDate16 = eng16.finalizeR5({
    question: '上次煮番茄鸡蛋汤是几号来着？',
    now: nowShare,
    cutoff_turn: 3,
    selection: { mode: 'APPLY_MEMORY', keep_clusters: ['M1'], cue: '煮汤日期' },
  })
  const finDate18 = eng18.finalizeR5({
    question: '上次煮番茄鸡蛋汤是几号来着？',
    now: nowShare,
    cutoff_turn: 3,
    selection: { mode: 'APPLY_MEMORY', keep_clusters: ['M1'], cue: '煮汤日期' },
  })
  assert.ok(finDate18.prompt.includes('切勿照抄括号内YYYY-MM-DD格式'), 'F6a spoken-date guard must appear on date queries')
  assert.ok(finDate18.prompt.length < finDate16.prompt.length - 150, `Expected significant APPLY_MEMORY prompt compression: ${finDate16.prompt.length} -> ${finDate18.prompt.length}`)

  // Bit-exact rewind check
  eng18.ingestTurn({ turn: 4, time: '2026-11-28T20:32:00+08:00', user: '临时多轮对话尾巴测试。', assistant: '好的。' })
  eng18.rewind(tok)
  assert.deepEqual(eng18.debugState(), { ...snapBefore, generation: snapBefore.generation + 1 })
})
