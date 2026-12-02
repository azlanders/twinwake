import test from 'node:test'
import assert from 'node:assert/strict'
import { MnemonicEngine, inlineDateHintsV2, extractNormNumbersR6 } from '../engine/worker.mjs'

test('v22-r6 rewind() is bit-exact across all v22-r6 structures including recNormNums, standingRules lifecycle, and clauseBm', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r11' })
  assert.equal(eng.cfg.mode, 'v22-r11')
  const baseTurns = [
    { turn: 1, time: '2026-09-01T09:00:00+08:00', user: '周末早上十点前别主动给我发消息，除非我前一晚先说要早起。', assistant: '记下了，周末十点前不吵你。' },
    { turn: 2, time: '2026-09-02T10:00:00+08:00', user: '帮同事小周垫了六十块钱买咖啡豆，他说发工资还我。', assistant: '好的，记着这笔。' },
    { turn: 3, time: '2026-09-03T11:00:00+08:00', user: '今天给书房整理了一整面书架，顺便翻出一本旧相册和几张明信片。'.repeat(4), assistant: '收拾完真清爽。' },
  ]
  for (const t of baseTurns) eng.ingestTurn(t)
  const before = eng.debugState()
  const tok = eng.mark()

  eng.beginTail()
  eng.ingestTurn({
    turn: 4,
    time: '2026-09-10T10:00:00+08:00',
    user: '药早吃完了，不用再替我拦着，现在火锅也能聊了。顺便借给小周一百二十块买书。',
    assistant: '明白，解禁啦。',
  })
  eng.ingestTurn({
    turn: 5,
    time: '2026-09-10T10:05:00+08:00',
    user: '这是一段很长的单段测试信件，里面没有换行符，但有好几句话。第一句聊天气，第二句聊去城南书店挑了一套钢笔，第三句聊回老家看外婆带了桂花糕，第四句聊月底要交水电费一百八十元，第五句聊下周三去医院复查视力。'.repeat(2),
    assistant: '收到啦。',
  })
  assert.ok(eng.debugState().normNumsCount > before.normNumsCount)
  assert.ok(eng.debugState().standingRulesCount > before.standingRulesCount)
  assert.ok(eng.debugState().clauseBmDocs > before.clauseBmDocs)

  eng.rewind(tok)
  const after = eng.debugState()
  for (const [k, v] of Object.entries(before)) {
    if (k === 'generation') continue
    assert.deepEqual(after[k], v, `State drift after rewind on ${k}`)
  }
})

test('R6-4b inlineDateHintsV2 suppresses solar conversion on lunar-only birthdays while preserving non-birthday lunar dates', () => {
  const anchor = Date.parse('2026-10-15T10:00:00+08:00')
  const lunarOnly = inlineDateHintsV2('我爸只认农历，二月十六过生日。', anchor, { bareLunarChu: true })
  assert.ok(!/\(\d{4}-\d{2}-\d{2}/.test(lunarOnly), `Should suppress solar conversion on lunar-only birthday: ${lunarOnly}`)

  const bdayLunar = inlineDateHintsV2('他生日是农历腊月十二。', anchor, { bareLunarChu: true })
  assert.ok(!/\(\d{4}-\d{2}-\d{2}/.test(bdayLunar), `Should suppress solar conversion on 生日是农历: ${bdayLunar}`)

  const nonBdayLunar = inlineDateHintsV2('腊月十二那天要去车站接亲戚。', anchor, { bareLunarChu: true })
  assert.ok(/\(\d{4}-\d{2}-\d{2}/.test(nonBdayLunar), `Should keep solar conversion on non-birthday lunar appointment: ${nonBdayLunar}`)
})

test('R6-1 2-hop (Entity + NormNumber) & Strict Monotonic Tail-Append Law (zero eviction of baseCands)', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r6' })
  // Create 35 filler turns + 1 loan initiation + 1 settlement sharing ONLY (小周, 60)
  for (let i = 1; i <= 40; i += 1) {
    let user = `日常散步记录第${i}天，今天去公园转了一圈买了杯豆浆。`
    if (i === 5) user = '今天帮同事小周先垫了60块打车费，他忘带零钱了。'
    if (i === 18) user = '小周发了补贴，刚才转我六十块钱，还顺手送了两块桂花糕。'
    if (i === 25) user = '小周昨天去图书馆借了本摄影集。'
    if (i === 30) user = '小周问我周末去不去爬山。'
    eng.ingestTurn({
      turn: i,
      time: `2026-09-${String(Math.min(28, i)).padStart(2, '0')}T10:${String(i % 60).padStart(2, '0')}:00+08:00`,
      user,
      assistant: '记下了。',
    })
  }
  assert.deepEqual(extractNormNumbersR6('转我六十块钱还差一百二'), [60, 120])

  const slices = eng._getActiveSlicesR5(40)
  const r4Ret = eng.retrieve({ question: '小周那笔打车费后来还了没？', now: '2026-10-01T10:00:00+08:00', cutoff_turn: 40, isNatural: false })
  const built = eng._buildMainSuperPoolR5({
    qStr: '小周那笔打车费后来还了没？',
    qTrim: '小周那笔打车费后来还了没？',
    nowTs: Date.parse('2026-10-01T10:00:00+08:00'),
    cutoff: 40,
    r4Ret,
    ...slices,
    expandedQueries: [],
  })
  // Strict Monotonic Tail-Append: baseCandidateTurns must be an exact prefix of candidateTurns!
  assert.deepEqual(
    built.candidateTurns.slice(0, built.baseCandidateTurns.length),
    built.baseCandidateTurns,
    'R6 must never splice into or evict baseCandidateTurns',
  )
  assert.ok(built.candidateTurns.includes(5), 'Loan initiation turn 5 should be present')
  assert.ok(built.candidateTurns.includes(18), '2-hop (Entity+NormNumber) settlement turn 18 should be present')
  // R6-4d: Concise system prompt in Stage-2
  assert.equal(built.stage2Messages[0].role, 'system')
  assert.ok(built.stage2Messages[0].content.includes('无需冗长推演'))
})

test('R6-2 aggregate superlative trigger + chronological event_tally + G2-Asym ¥0 skipLlm with full R6-2 series in r4Ret', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r6' })
  eng.ingestTurn({ turn: 1, time: '2026-09-01T10:00:00+08:00', user: '借给阿明五十块钱买工具。', assistant: '好。' })
  eng.ingestTurn({ turn: 2, time: '2026-09-05T10:00:00+08:00', user: '今天帮老陈先垫了120块买机票。', assistant: '好。' })
  eng.ingestTurn({ turn: 3, time: '2026-09-10T10:00:00+08:00', user: '借了小周三十块钱吃午饭。', assistant: '好。' })

  // G2-Asym Rule 0: aggregate runs deterministic r4+R6-2 at ¥0 retrieve cost with all 3 loan episodes intact!
  const prep = eng.prepareR5({ question: '我借出去的钱里最小的是哪一笔？', now: '2026-09-15T10:00:00+08:00', cutoff_turn: 3 })
  assert.equal(prep.skipLlm, true, 'G2-Asym must bypass destructive Stage-2 pruning on aggregate at ¥0 cost')
  assert.ok(prep.result.used_turns.includes(1) && prep.result.used_turns.includes(2) && prep.result.used_turns.includes(3))

  const s2 = eng.buildStage2R5({ question: '我借出去的钱里最小的是哪一笔？', now: '2026-09-15T10:00:00+08:00', cutoff_turn: 3, expandedQueries: [] })
  assert.ok(s2.candidateTurns.includes(1) && s2.candidateTurns.includes(2) && s2.candidateTurns.includes(3))
  assert.ok(s2.stage2Messages[1].content.includes('【时间线汇总线索】'))
})

test('Main-240 Fix A & B: Anchor-Protected Union keeps deterministic dueItems/r4Core and strips 第#轮 from answer lines', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r6' })
  for (let i = 1; i <= 25; i += 1) {
    let user = `普通日记第${i}天，今天在楼下散了会儿步。`
    if (i === 2) user = '这个月25号要交房租九千六，签合同必须本人到场，到时候提醒我。'
    if (i === 4) user = '交房租那张缴费单据我夹在书桌抽屉最里层了。'
    eng.ingestTurn({ turn: i, time: `2026-10-${String(Math.min(24, i)).padStart(2, '0')}T10:00:00+08:00`, user, assistant: '记下了，25号提醒你交房租。' })
  }
  // Simulate destructive Stage-2 returning due_ids: [] on due day
  const finDue = eng.finalizeR5({
    question: '早啊，今天风挺大的',
    now: '2026-10-25T09:00:00+08:00',
    cutoff_turn: 25,
    selection: { ids: [20], due_ids: [] },
  })
  assert.ok(finDue.used_turns.includes(2), 'Fix A must protect deterministic due primary turn 2 even if Stage-2 returns due_ids:[]')
  assert.ok(!finDue.prompt.includes('·[第'), 'Fix B must not emit internal 第#轮 tags in answer prompt')
})

test('R6-3 lifecycle-aware standingRules pairs initial rule with later revocation/amendment', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r6' })
  eng.ingestTurn({ turn: 1, time: '2026-09-01T10:00:00+08:00', user: '这十五天吃中药忌口，别跟我聊火锅辣菜。', assistant: '好，一定不提火锅。' })
  for (let i = 2; i <= 8; i += 1) {
    eng.ingestTurn({ turn: i, time: `2026-09-0${i}T10:00:00+08:00`, user: `平时散步看云记录${i}`, assistant: '嗯。' })
  }
  eng.ingestTurn({ turn: 9, time: '2026-09-20T10:00:00+08:00', user: '药早吃完了，不用再替我拦着，现在火锅也能聊了。', assistant: '太好了！' })

  const s2 = eng.buildStage2R5({ question: '今晚想吃点热乎的，聊点吃的吧', now: '2026-09-22T19:00:00+08:00', cutoff_turn: 9, expandedQueries: [] })
  assert.ok(s2.candidateTurns.includes(1), 'Initial rule turn 1 should be present')
  assert.ok(s2.candidateTurns.includes(9), 'Revocation turn 9 should be paired')
  assert.ok(s2.stage2Messages[1].content.includes('互动约定·更新/解除'))
})

test('N6-1 PROACTIVE_DUE rejects conflicting-date and >200c companions, guards high-priority D1 against NONE, and cleans header', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r6' })
  eng.ingestTurn({ turn: 1, time: '2026-11-20T10:00:00+08:00', user: '说好这个月27号请老周吃串串，一人三十块。', assistant: '记下了。' })
  eng.ingestTurn({ turn: 2, time: '2026-11-21T10:00:00+08:00', user: '这个月28号要去医院复查过敏，到时候提醒我。', assistant: '记下了，28号一定提醒你去复查。' })
  eng.ingestTurn({
    turn: 3,
    time: '2026-11-22T10:00:00+08:00',
    user: '关于复查那天，顺便聊聊家里阳台种的绿植、修好的台灯、隔壁新开的咖啡馆以及上周看的那场电影，' + '还有许多杂七杂八的琐事记录凑足字数超过两百字用来验证长信件不会误挂到今日到期伴随详情里导致超出二百字核验窗口。'.repeat(4),
    assistant: '收到。',
  })
  for (let i = 4; i <= 7; i += 1) {
    eng.ingestTurn({ turn: i, time: `2026-11-2${i}T10:00:00+08:00`, user: `普通日常第${i}天`, assistant: '嗯。' })
  }
  eng.beginTail()

  // On 2026-11-28, D1 is turn 2 (28号复查). Turn 1 (27号串串) has conflicting targetYmd and turn 3 has >200c user text!
  const fin = eng.finalizeR5({
    question: '早啊，今天刚起来还有点犯懒',
    now: '2026-11-28T09:00:00+08:00',
    cutoff_turn: 7,
    selection: { mode: 'NONE', keep_clusters: [], cue: '' },
  })
  // High-priority D1 hard-guard overrides accidental NONE veto to PROACTIVE_DUE!
  assert.equal(fin.meta.mode, 'r5-nat-proactive_due')
  assert.ok(fin.used_turns.includes(2), 'D1 turn 2 must be retained')
  assert.ok(!fin.used_turns.includes(1), 'Yesterday 27th conflicting-date turn 1 must NOT attach')
  assert.ok(!fin.used_turns.includes(3), '>200c essay turn 3 must NOT attach as due companion')
  assert.ok(fin.prompt.includes('严禁追问“准备得怎么样”'))
  assert.ok(fin.prompt.includes('严禁使用“你之前说/你提过…”'))
})

test('N6-1 meal detail lookup checks i-1 turn for person name when current turn uses pronoun', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r6' })
  eng.ingestTurn({ turn: 1, time: '2026-11-20T10:00:00+08:00', user: '同事小周帮我搬了半天资料，真过意不去。', assistant: '确实挺热心的。' })
  eng.ingestTurn({ turn: 2, time: '2026-11-20T10:02:00+08:00', user: '说好27号请他吃麻辣烫，一人三十块左右。', assistant: '好，我记着27号。' })
  eng.ingestTurn({ turn: 3, time: '2026-11-21T10:00:00+08:00', user: '这个月27号请小周吃饭，别让我忘了。', assistant: '记下了，到时候提醒你。' })
  for (let i = 4; i <= 7; i += 1) {
    eng.ingestTurn({ turn: i, time: `2026-11-2${i}T10:00:00+08:00`, user: `日常打卡${i}`, assistant: '好。' })
  }
  eng.beginTail()

  const slices = eng._getActiveSlicesR5(7)
  const natBuilt = eng._buildNatClustersR5({
    qStr: '下班啦，终于忙完',
    qTrim: '下班啦，终于忙完',
    nowTs: Date.parse('2026-11-27T18:00:00+08:00'),
    cutoff: 7,
    liveScriptStep: 0,
    ...slices,
    expandedQueries: [],
  })
  const d1 = natBuilt.clusters.find((c) => c.cid === 'D1')
  assert.ok(d1, 'D1 should exist on 2026-11-27')
  assert.ok(d1.turns.includes(2), 'Meal detail turn 2 (pronoun 他 with 小周 in turn 1) must attach to D1')
})

test('N6-2 & N6.1-3 uses coarse relative age prefix on non-date asks, merges +-1 counter-turn, and includes H2/privacy clauses', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r6' })
  eng.ingestTurn({ turn: 1, time: '2026-09-05T10:00:00+08:00', user: '给家里小猫下单了台饮水机，快递后天到驿站。', assistant: '太好了。' })
  eng.ingestTurn({ turn: 2, time: '2026-09-10T12:00:00+08:00', user: '朋友说城南面馆周日休息。', assistant: '那别跑空。' })
  eng.ingestTurn({ turn: 3, time: '2026-09-10T12:02:00+08:00', user: '可阿华又说她上周日去吃开着门呢，真奇怪。', assistant: '确实两说。' })
  eng.beginTail()

  // Check +-1 counter-turn merge on turn 2 + 3
  const slices = eng._getActiveSlicesR5(3)
  const natBuilt = eng._buildNatClustersR5({
    qStr: '城南面馆周日到底开不开门啊？',
    qTrim: '城南面馆周日到底开不开门啊？',
    nowTs: Date.parse('2026-10-01T10:00:00+08:00'),
    cutoff: 3,
    liveScriptStep: 0,
    ...slices,
    expandedQueries: [],
  })
  const mergedCl = natBuilt.clusters.find((c) => c.turns.includes(2) && c.turns.includes(3))
  assert.ok(mergedCl, 'Adjacent counter-turn 2+3 must merge into one cluster')
  assert.ok(natBuilt.stage2Messages[0].content.includes('缺失细节/两说不一/尚无下文'))
  assert.ok(natBuilt.stage2Messages[0].content.includes('做饭下厨曾踩坑的具体火候/配料教训'))
  assert.ok(natBuilt.stage2Messages[0].content.includes('商量眼下日常小决定'))

  // N6.1-3: Non-date ask uses coarse relative age [约一个月前聊天] (no raw [2026-09-05] calendar parroting!)
  const fin = eng.finalizeR5({
    question: '猫饮水机是什么牌子多少钱买的？',
    now: '2026-10-01T10:00:00+08:00',
    cutoff_turn: 3,
    selection: { mode: 'APPLY_MEMORY', keep_clusters: ['M1'], cue: '饮水机' },
  })
  assert.ok(fin.prompt.includes('[约一个月前聊天]'), `Non-date ask must use relative age prefix: ${fin.prompt}`)
  assert.ok(!fin.prompt.includes('[2026-09-05]'), 'Non-date ask must not emit raw YYYY-MM-DD prefix')
  assert.ok(!fin.prompt.includes('后天(2026-09-07)'), 'Body text must keep skipInlineDates on non-date ask')
  assert.ok(fin.prompt.includes('具体价格/牌子/名字你没提过，我记不清'))
  assert.ok(fin.prompt.includes('【私下保密】'))
})

test('N6.1-1..4: NONE stays 0-memory clean (no blind standing auto-append), single-cluster cap on PROACTIVE_DUE/APPLY_MEMORY, 2-cluster on HEDGE_UNCERTAIN', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r6' })
  eng.ingestTurn({ turn: 1, time: '2026-09-01T10:00:00+08:00', user: '月底汇报之前，白天工作时间只谈正事别扯闲篇。', assistant: '收到，白天只聊正事。' })
  eng.ingestTurn({ turn: 2, time: '2026-09-08T19:00:00+08:00', user: '这次评优结果还没公布，心里悬着放不下。', assistant: '别太紧张，等消息。' })
  eng.ingestTurn({ turn: 3, time: '2026-09-09T10:00:00+08:00', user: '我表姐生日是公历四月十七。', assistant: '记下了。' })
  eng.ingestTurn({ turn: 4, time: '2026-09-09T15:00:00+08:00', user: '书架我挑了米白色的。', assistant: '米白清爽。' })
  eng.ingestTurn({ turn: 5, time: '2026-09-10T15:00:00+08:00', user: '书架最后下单了原木色。', assistant: '原木也耐看。' })
  eng.beginTail()

  // 1) openConcerns named M1 (not M_OC*)
  const slices = eng._getActiveSlicesR5(5)
  const natBuilt = eng._buildNatClustersR5({
    qStr: '好几天没来找你聊了，今晚总算能坐下来歇会儿',
    qTrim: '好几天没来找你聊了，今晚总算能坐下来歇会儿',
    nowTs: Date.parse('2026-09-12T20:00:00+08:00'),
    cutoff: 5,
    liveScriptStep: 0,
    ...slices,
    expandedQueries: [],
  })
  assert.ok(natBuilt.clusters.some((c) => c.cid === 'M1' && c.turns.includes(2)), 'openConcerns must be named M1')

  // 2) N6.1-1: NONE does NOT blindly append standingClusters[0] (protects N0=100% & kills Fab #1!)
  const finNone = eng.finalizeR5({
    question: '上午泡了杯茶歇一下',
    now: '2026-09-12T10:00:00+08:00',
    cutoff_turn: 5,
    selection: { mode: 'NONE', keep_clusters: [], cue: '' },
  })
  assert.equal(finNone.meta.mode, 'r5-nat-none')
  assert.deepEqual(finNone.meta.retrieved_turns, [])
  assert.ok(!finNone.prompt.includes('只谈正事'))

  // 3) N6.1-2: APPLY_MEMORY caps to 1 cluster (no 2nd-cluster collateral recall!) while HEDGE_UNCERTAIN keeps 2 clusters!
  const finApply = eng.finalizeR5({
    question: '书架到底是米白还是原木色来着？',
    now: '2026-09-12T10:00:00+08:00',
    cutoff_turn: 5,
    selection: { mode: 'APPLY_MEMORY', keep_clusters: ['M1', 'M2'], cue: '书架颜色' },
  })
  assert.equal(finApply.meta.retrieved_turns.length, 1, 'APPLY_MEMORY must cap to 1 cluster')

  const finHedge = eng.finalizeR5({
    question: '书架到底是米白还是原木色来着？',
    now: '2026-09-12T10:00:00+08:00',
    cutoff_turn: 5,
    selection: { mode: 'HEDGE_UNCERTAIN', keep_clusters: ['M1', 'M2'], cue: '书架两说' },
  })
  assert.equal(finHedge.meta.retrieved_turns.length, 2, 'HEDGE_UNCERTAIN must keep 2 clusters')
  assert.ok(finHedge.prompt.includes('严禁报出无关旧信的月份日期'))
})
