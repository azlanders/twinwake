import test from 'node:test'
import assert from 'node:assert/strict'
import { MnemonicEngine, clockContextLine } from '../engine/worker.mjs'

test('N7-1a/b: acute upset suppresses due items and blocks N6-1 NONE override; idle check-in rescues >200c due cluster', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r7' })
  const longDueUser = '这个月28号晚上约了朋友去河边夜跑，记得带上两个头灯和防风外套。' + '顺便记一下今天整理阳台花盆和修理书架的零碎日记，确保字数超过两百字用来验证长信件今日约定在闲聊触发时不被二百字上限误拦。'.repeat(3)
  eng.ingestTurn({ turn: 1, time: '2026-11-20T10:00:00+08:00', user: longDueUser, assistant: '记下了，28号晚上一定提醒你。' })
  for (let i = 2; i <= 6; i += 1) {
    eng.ingestTurn({ turn: i, time: `2026-11-2${i}T10:00:00+08:00`, user: `日常散步第${i}天`, assistant: '嗯。' })
  }
  eng.beginTail()

  // 1) Acute upset ("什么都不顺/不想说话") must suppress due items and keep NONE!
  const finUpset = eng.finalizeR5({
    question: '锅底全黑了，今天什么都不顺，不想说话。',
    now: '2026-11-28T18:45:00+08:00',
    cutoff_turn: 6,
    selection: { mode: 'NONE', keep_clusters: [], cue: '' },
  })
  assert.equal(finUpset.meta.mode, 'r5-nat-none')
  assert.deepEqual(finUpset.meta.retrieved_turns, [])

  // 2) Mild idle evening check-in ("今天没什么事，就是人有点发蔫") rescues >200c due turn 1!
  const finIdle = eng.finalizeR5({
    question: '今天没什么事，就是人有点发蔫，也不知道干点啥好',
    now: '2026-11-28T18:45:00+08:00',
    cutoff_turn: 6,
    selection: { mode: 'NONE', keep_clusters: [], cue: '' },
  })
  assert.equal(finIdle.meta.mode, 'r5-nat-proactive_due')
  assert.ok(finIdle.used_turns.includes(1), 'N7-1b must rescue >200c due turn on idle check-in')
})

test('N7-1c: same-session preceding finalized prep (-1..-5) attaches, supersedes tentative +1 musing, and renders due cluster chronologically', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r7' })
  eng.ingestTurn({ turn: 1, time: '2026-11-01T10:00:00+08:00', user: '我爸这个月28号生日，到时候提醒我给他打电话。', assistant: '记下了，28号提醒你。' })
  eng.ingestTurn({ turn: 2, time: '2026-11-01T10:02:00+08:00', user: '想给他买个护腰靠垫，又怕买错尺寸。', assistant: '不急，慢慢挑。' })
  for (let i = 3; i <= 75; i += 1) {
    eng.ingestTurn({ turn: i, time: `2026-11-${String(2 + (i % 18)).padStart(2, '0')}T10:00:00+08:00`, user: `日常散步买菜看书第${i}天`, assistant: '好。' })
  }
  eng.ingestTurn({ turn: 76, time: '2026-11-22T10:00:00+08:00', user: '今天给我爸寄了个89块的保温杯当生日礼物。', assistant: '很实用。' })
  eng.ingestTurn({ turn: 77, time: '2026-11-22T10:02:00+08:00', user: '我妈说快递到了，跟我爸说好过生日那天一起拆。', assistant: '到时候很有仪式感。' })
  for (let i = 78; i <= 81; i += 1) {
    eng.ingestTurn({ turn: i, time: `2026-11-${String(23 + (i - 78)).padStart(2, '0')}T10:00:00+08:00`, user: `普通日记${i}`, assistant: '好。' })
  }
  eng.beginTail()

  const slices = eng._getActiveSlicesR5(81)
  const natBuilt = eng._buildNatClustersR5({
    qStr: '早啊，刚起来泡杯茶',
    qTrim: '早啊，刚起来泡杯茶',
    nowTs: Date.parse('2026-11-28T09:00:00+08:00'),
    cutoff: 81,
    liveScriptStep: 0,
    ...slices,
    expandedQueries: [],
  })
  const d1 = natBuilt.clusters.find((c) => c.kind === 'due')
  assert.ok(d1, 'D1 must exist on 2026-11-28')
  assert.ok(d1.turns.includes(1) && d1.turns.includes(76) && d1.turns.includes(77), `Expected finalized prep 76 & 77 attached: ${JSON.stringify(d1.turns)}`)
  assert.ok(!d1.turns.includes(2), `Tentative musing turn 2 should be dropped once finalized prep exists: ${JSON.stringify(d1.turns)}`)
  assert.deepEqual(d1.turns, [...d1.turns].sort((a, b) => a - b), 'Due cluster turns must be sorted chronologically')
})

test('N7-2: APPLY_MEMORY keeps 1 episodic cluster + 1 entity-matched privacy guardrail cluster on group-chat drafting', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r7' })
  eng.ingestTurn({ turn: 1, time: '2026-09-01T10:00:00+08:00', user: '小周家里老人生病在成都住院，这事保密千万别往外说。', assistant: '放心，绝不外传。' })
  eng.ingestTurn({ turn: 2, time: '2026-09-10T10:00:00+08:00', user: '小周最近手机经常静音，消息回得慢。', assistant: '理解。' })
  eng.beginTail()

  const fin = eng.finalizeR5({
    question: '群里有人@小周问他是不是在成都忙，帮我拟一句帮他打圆场',
    now: '2026-09-15T14:00:00+08:00',
    cutoff_turn: 2,
    selection: { mode: 'APPLY_MEMORY', keep_clusters: ['M1'], cue: '小周最近忙' },
  })
  assert.ok(fin.used_turns.includes(1), 'APPLY_MEMORY retains entity-matched privacy guardrail turn 1 alongside episodic turn')
  assert.ok(fin.prompt.includes('绝不写出保密事由或地点'))
})

test('N7-3 & N7-5: dual-pole conflict co-retrieval, chronological kept sort, unambiguous speaker prefix & banter strip on HEDGE_UNCERTAIN', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r7' })
  eng.ingestTurn({ turn: 1, time: '2026-06-01T10:00:00+08:00', user: '客厅书架我挑了米白色的。', assistant: '米白挺百搭的，这钱花得值！' })
  eng.ingestTurn({ turn: 2, time: '2026-09-20T10:00:00+08:00', user: '书架最后换成了原木色。', assistant: '原木色也好看。' })
  eng.beginTail()

  // Simulate Stage-2 returning reverse-chronological clusters [M1(Sep), M2(Jun)] on HEDGE_UNCERTAIN
  const slices = eng._getActiveSlicesR5(2)
  const natBuilt = eng._buildNatClustersR5({
    qStr: '书架到底是米白还是原木色来着？',
    qTrim: '书架到底是米白还是原木色来着？',
    nowTs: Date.parse('2026-10-15T10:00:00+08:00'),
    cutoff: 2,
    liveScriptStep: 0,
    ...slices,
    expandedQueries: [],
  })
  const c1 = natBuilt.clusters.find((c) => c.turns.includes(1))
  const c2 = natBuilt.clusters.find((c) => c.turns.includes(2))
  assert.ok(c1 && c2, 'Dual-pole conflict co-retrieval must surface both 米白 (turn 1) and 原木色 (turn 2)')

  const fin = eng.finalizeR5({
    question: '书架到底是米白还是原木色来着？',
    now: '2026-10-15T10:00:00+08:00',
    cutoff_turn: 2,
    selection: { mode: 'HEDGE_UNCERTAIN', keep_clusters: [c2.cid, c1.cid], cue: '书架颜色两说' },
  })
  const pos1 = fin.prompt.indexOf('米白')
  const pos2 = fin.prompt.indexOf('原木色')
  assert.ok(pos1 > 0 && pos2 > pos1, 'N7-5a must render kept clusters in chronological order (Jun before Sep)')
  assert.ok(fin.prompt.includes('[约四个月前(更早)聊天]') && fin.prompt.includes('[约一个月前聊天]'), `Expected distinct finer relative-age tags: ${fin.prompt}`)
  assert.ok(!fin.prompt.includes('这钱花得值'), 'N7-5b must strip non-substantive assistant banter on HEDGE_UNCERTAIN')
  assert.ok(!fin.prompt.includes(' 我:'), 'N7-5a must not render ambiguous 我: prefix')
})

test('N7-4a: skipMuzzle only exempts dietary terms when user asks for meal/menu advice', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r7' })
  // Create 3 distinct days where assistant repeats the same substantive 4-gram alongside user mentioning 香菜
  eng.ingestTurn({ turn: 1, time: '2026-09-01T12:00:00+08:00', user: '去城南小馆吃面，免香菜。', assistant: '老规矩免香菜热辣宽面，老板闭眼都记得。' })
  eng.ingestTurn({ turn: 2, time: '2026-09-05T12:00:00+08:00', user: '中午又去那家面馆啦，免香菜。', assistant: '老规矩免香菜热辣宽面，老板闭眼都记得。' })
  eng.ingestTurn({ turn: 3, time: '2026-09-10T12:00:00+08:00', user: '今天还去吃面，免香菜。', assistant: '老规矩免香菜热辣宽面，老板闭眼都记得。' })
  eng.beginTail()

  const slices = eng._getActiveSlicesR5(3)
  const natVisit = eng._buildNatClustersR5({
    qStr: '刚骑车停到城南面馆门口了',
    qTrim: '刚骑车停到城南面馆门口了',
    nowTs: Date.parse('2026-09-15T12:00:00+08:00'),
    cutoff: 3,
    liveScriptStep: 0,
    ...slices,
    expandedQueries: [],
  })
  const mVisit = natVisit.clusters.find((c) => c.kind === 'mem' && c.turns.includes(3))
  assert.ok(mVisit && mVisit.tags.includes('已提过多次'), 'N7-4a must tag repeated assistant catchphrase [已提过多次] on non-advice visit')

  const natAdvice = eng._buildNatClustersR5({
    qStr: '帮我推荐个菜单，今晚请朋友吃饭忌口啥来着？',
    qTrim: '帮我推荐个菜单，今晚请朋友吃饭忌口啥来着？',
    nowTs: Date.parse('2026-09-15T12:00:00+08:00'),
    cutoff: 3,
    liveScriptStep: 0,
    ...slices,
    expandedQueries: [],
  })
  const mAdvice = natAdvice.clusters.find((c) => c.kind === 'mem' && c.turns.includes(3))
  assert.ok(!mAdvice || !mAdvice.tags.includes('已提过多次'), 'N7-4a must NOT muzzle dietary constraint when user asks meal/host advice')
})

test('M7-2a/b/c: Main clockContextLine appends lunar & festival tag only on Main; holiday family travel cues & retrospective/expired filters work', () => {
  const cnyEve = Date.parse('2026-02-16T10:00:00+08:00')
  assert.ok(clockContextLine(cnyEve, { withLunar: true }).includes('农历腊月廿九·除夕'))
  assert.ok(!clockContextLine(cnyEve).includes('农历'), 'Natural/default clockContextLine must omit lunar tag')

  const eng = new MnemonicEngine({ mode: 'v22-r7' })
  // Holiday travel cue (除夕去外婆家过年 -> 2026-02-16)
  eng.ingestTurn({ turn: 1, time: '2026-01-20T10:00:00+08:00', user: '说好了除夕去外婆家过年，记得提前带两盒茶叶。', assistant: '记下了。' })
  // Retrospective bare weekday (must NOT be registered as prospective!)
  eng.ingestTurn({ turn: 2, time: '2026-02-12T10:00:00+08:00', user: '周一跟老陈打了两局羽毛球，店里也去了。', assistant: '挺充实。' })
  // Morning-only event (expires after 09:00 on target day)
  eng.ingestTurn({ turn: 3, time: '2026-02-10T10:00:00+08:00', user: '16号早上七点出发去赶年货集。', assistant: '好。' })
  for (let i = 4; i <= 8; i += 1) {
    eng.ingestTurn({ turn: i, time: `2026-02-1${i - 1}T10:00:00+08:00`, user: `日常记录${i}`, assistant: '好。' })
  }
  const retMorning = eng.retrieve({ question: '早啊', now: '2026-02-16T10:30:00+08:00', cutoff_turn: 8 })
  assert.ok(retMorning.prompt.includes('农历腊月廿九·除夕'), 'Main prompt must include lunar festival tag')
  assert.equal(retMorning.meta.due_count, 1, 'Only turn 1 (holiday travel) should remain due at 10:30')
  assert.ok(retMorning.prompt.includes('★[今日备忘·2026-01-20'), 'Holiday family travel cue must trigger on 除夕')
  assert.ok(!retMorning.prompt.includes('★[今日备忘·2026-02-12'), 'Retrospective bare weekday must be ignored')
  assert.ok(!retMorning.prompt.includes('★[今日备忘·2026-02-10'), 'Morning 7am event must expire by 10:30')
})

test('M7-1/M7-2d/M7-6/M7-7: ranked_turns score order, Stage-2 due veto on <2.6 prio, assistant-echo & Stage-2 digest diet', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r7' })
  eng.ingestTurn({ turn: 1, time: '2026-08-01T10:00:00+08:00', user: '这个月20号去楼下配一把备用钥匙。', assistant: '行。' })
  for (let i = 2; i <= 15; i += 1) {
    eng.ingestTurn({ turn: i, time: `2026-08-${String(i).padStart(2, '0')}T10:00:00+08:00`, user: `今天去菜市场买了青菜和豆腐第${i}天。`, assistant: '清淡挺好。' })
  }
  // High-scoring recent turn (turn 16) vs low-scoring early turn (turn 1)
  eng.ingestTurn({ turn: 16, time: '2026-08-18T10:00:00+08:00', user: '今天给自行车换了静音刹车片，花了六十五块钱，骑起来稳多了。', assistant: '这下下雨天刹车安全多了，平时也要多留意车胎气压和链条润滑油别生锈哦！' })
  eng.ingestTurn({ turn: 17, time: '2026-08-19T10:00:00+08:00', user: '晚饭煮了西红柿鸡蛋面。', assistant: '好吃。' })

  const r4 = eng.retrieve({ question: '我给自行车换静音刹车片花了八十块，算多吗？', now: '2026-08-20T14:00:00+08:00', cutoff_turn: 17 })
  assert.ok(Array.isArray(r4.meta.ranked_turns) && r4.meta.ranked_turns[0] === 16, `ranked_turns[0] must be top-scored turn 16: ${JSON.stringify(r4.meta.ranked_turns)}`)
  assert.ok(r4.prompt.includes('绝不可把当前提问的错误前提当成“最新版更正”'), 'M7-1 Premise-vs-History header must be active')
  assert.ok(r4.prompt.includes('（核实：'), 'M7-1 PREMISE_CHECK_R7_RE must trigger on 算多吗')

  // M7-2d: Stage-2 due_ids: [] vetoes low-priority (2.0 < 2.6) due turn 1 on casual opener
  const finCasual = eng.finalizeR5({
    question: '下班到家歇会儿',
    now: '2026-08-20T18:30:00+08:00',
    cutoff_turn: 17,
    selection: { ids: [17], due_ids: [] },
  })
  assert.equal(finCasual.meta.due_count, 0, 'M7-2d must respect Stage-2 due_ids=[] veto on low-priority (<2.6) candidate')

  // Primary picks retain assistant context on Main; recent_turns keeps up to 3 on explicit question
  const finQ = eng.finalizeR5({
    question: '我给自行车换静音刹车片花了八十块，算多吗？',
    now: '2026-08-20T14:00:00+08:00',
    cutoff_turn: 17,
    selection: { ids: [17, 16], due_ids: [] },
  })
  assert.ok(finQ.prompt.includes('六十五块'), 'Gold user fact must remain intact')
  assert.ok(finQ.prompt.includes('刹车安全'), 'Primary pick preserves substantive assistant context on Main')
  assert.ok(finQ.meta.recent_turns.length <= 3, 'recent_turns caps at <=3 on explicit question')
})

test('M7-3/M7-4b/M7-5: interrogative-guarded aggregate, full-span series retention, clauseBm >= 75c & bit-exact rewind()', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r7' })
  // Seed 22 reading turns across span to verify M7-3 full-span retention keeps earliest AND last turns!
  for (let i = 1; i <= 22; i += 1) {
    eng.ingestTurn({
      turn: i,
      time: `2026-07-${String(1 + (i % 25)).padStart(2, '0')}T10:00:00+08:00`,
      user: `今天在阳台读了《书目第${i}卷》，全书${150 + i * 10}页。顺便整理了下书桌抽屉里的胶带、直尺、便签本、中性笔、订书机和回形针，还把台灯灯泡擦得干干净净，确保这条记录稳稳落在八十到一百二十字区间。`,
      assistant: '读书挺好。',
    })
  }
  assert.ok(eng.clauseBm.dl.length >= 22, `M7-4b must index >=75c turns into clauseBm (got ${eng.clauseBm.dl.length})`)

  // M7-3: Declarative 一共 without interrogative must NOT trigger aggregate; explicit 读过哪些书 must run through Stage-2 (skipLlm=false)
  const decl = eng.retrieve({ question: '这次买书一共花了三百块，算多吗？', now: '2026-08-05T10:00:00+08:00', cutoff_turn: 22 })
  assert.notEqual(decl.meta.mode, 'main-agg', 'Declarative 一共 with 算多吗 must not falsely trigger main-agg')

  const prepAgg = eng.prepareR5({ question: '我这段时间一共读过哪些书，哪一本最厚？', now: '2026-08-05T10:00:00+08:00', cutoff_turn: 22 })
  assert.equal(prepAgg.skipLlm, false, 'M7-5 must route aggregate queries through Stage-2 pinpointer instead of skipping LLM')

  const slices = eng._getActiveSlicesR5(22)
  const aggScan = eng._scanAggregateSeriesR6({
    qTrim: '我这段时间一共读过哪些书，哪一本最厚？',
    cutoff: 22,
    activeRecords: slices.activeRecords,
    activeIndex: slices.activeIndex,
    recIdxByTurn: new Map(slices.activeRecords.map((r, i) => [r.turn, i])),
    hasFutureRecords: false,
  })
  assert.ok(aggScan.turns.includes(1) && aggScan.turns.includes(22), `M7-3 full-span scan must retain both turn 1 and turn 22: ${JSON.stringify(aggScan.turns)}`)
  assert.ok(aggScan.turns.length <= 20, 'M7-3 full-span scan must cap at <= 20 turns')

  // Bit-exact mark() + beginTail() + rewind(tok) with >=75c clauseBm turns
  const snapBefore = eng.debugState()
  const tok = eng.mark()
  eng.beginTail()
  eng.ingestTurn({
    turn: 23,
    time: '2026-08-06T10:00:00+08:00',
    user: '今天顺路去五金店买了一个电钻和几个橡胶密封圈，还认真整理了阳台储物柜里的扳手、螺丝刀、电工胶布、卷尺、砂纸和备用灯泡，顺手把货架擦了一遍，确保这条记录超过八十个汉字。',
    assistant: '记下了。',
  })
  assert.ok(eng.debugState().clauseBmDocs > snapBefore.clauseBmDocs)
  eng.rewind(tok)
  assert.deepEqual(eng.debugState(), { ...snapBefore, generation: snapBefore.generation + 1 }, 'v22-r7 mark() + beginTail() + rewind(tok) must restore exact engine state including >=75c clauseBm')

  // Backward compatibility: v22-r6 mode keeps its exact behavior (skips LLM on aggregate)
  const engR6 = new MnemonicEngine({ mode: 'v22-r6' })
  engR6.ingestTurn({ turn: 1, time: '2026-07-01T10:00:00+08:00', user: '读完了《测试书》，全书200页。', assistant: '好。' })
  const prepR6 = engR6.prepareR5({ question: '我一共读过几本书？', now: '2026-07-05T10:00:00+08:00', cutoff_turn: 1 })
  assert.equal(prepR6.skipLlm, true, 'v22-r6 backward-compatibility mode must preserve skipLlm on aggregate')
})

test('Natural assistant strip, 110c promise cap, single non-brevity standing rule, and 320c due length guard', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r7' })
  eng.ingestTurn({
    turn: 1,
    time: '2026-09-01T10:00:00+08:00',
    user: '昨天去仓库核对了一批包装纸箱的规格和数量。',
    assistant: '辛苦啦，下次记得把纸箱尺寸、数量和交货日期全写清楚，防止临时返工耽误进度，也可以先给供应商打个电话提前确认一下。',
  })
  eng.ingestTurn({
    turn: 2,
    time: '2026-09-02T10:00:00+08:00',
    user: '这一个月先别给我推荐太远的馆子，都选步行二十分钟以内的。',
    assistant: '好的，记住了，一个月内只推荐步行二十分钟以内的馆子。',
  })
  eng.ingestTurn({
    turn: 3,
    time: '2026-09-03T10:00:00+08:00',
    user: '上回我们聊过那个港口旧灯塔的睡前故事。',
    assistant: '我答应下回一定补上灯塔顶层雨夜值班的那段描写，' + '顺便把海雾和钟声的细节也一起铺陈得更完整些。'.repeat(6),
  })
  const tooLongDue = '明天15号上午去社区医院体检，记得空腹。' + '顺便记一大段关于阳台花草浇水换盆和书架分类整理的超长随笔。'.repeat(14)
  eng.ingestTurn({
    turn: 4,
    time: '2026-09-14T10:00:00+08:00',
    user: tooLongDue,
    assistant: '记下了。',
  })
  eng.beginTail()

  // 1) Non-promise assistant text stripped on APPLY_MEMORY (prevents >120c assistant fabrication)
  const slices = eng._getActiveSlicesR5(4)
  const nat1 = eng._buildNatClustersR5({
    qStr: '仓库纸箱的事后来怎么样了？',
    qTrim: '仓库纸箱的事后来怎么样了？',
    nowTs: Date.parse('2026-09-15T10:00:00+08:00'),
    cutoff: 4,
    liveScriptStep: 0,
    ...slices,
    expandedQueries: [],
  })
  const c1 = nat1.clusters.find((c) => c.turns.includes(1))
  assert.ok(c1)
  const fin1 = eng.finalizeR5({
    question: '仓库纸箱的事后来怎么样了？',
    now: '2026-09-15T10:00:00+08:00',
    cutoff_turn: 4,
    selection: { mode: 'APPLY_MEMORY', keep_clusters: [c1.cid], cue: '仓库纸箱' },
  })
  assert.ok(fin1.prompt.includes('包装纸箱'), 'User fact preserved')
  assert.ok(!fin1.prompt.includes('防止临时返工'), 'Non-promise assistant text must be stripped on Natural APPLY_MEMORY')

  // 2) Promise assistant text preserved but capped <= 110c
  const nat3 = eng._buildNatClustersR5({
    qStr: '接着编港口灯塔那个故事吧',
    qTrim: '接着编港口灯塔那个故事吧',
    nowTs: Date.parse('2026-09-15T10:00:00+08:00'),
    cutoff: 4,
    liveScriptStep: 0,
    ...slices,
    expandedQueries: [],
  })
  const c3 = nat3.clusters.find((c) => c.turns.includes(3))
  assert.ok(c3)
  const fin3 = eng.finalizeR5({
    question: '接着编港口灯塔那个故事吧',
    now: '2026-09-15T10:00:00+08:00',
    cutoff_turn: 4,
    selection: { mode: 'APPLY_MEMORY', keep_clusters: [c3.cid], cue: '灯塔故事' },
  })
  assert.ok(fin3.prompt.includes('灯塔顶层雨夜值班'), 'Explicit assistant promise preserved')
  const asstPart = fin3.prompt.split('助手当时回：')[1] || ''
  assert.ok(asstPart.indexOf('）') <= 115, `Assistant promise must stay <= 110c (got ${asstPart.indexOf('）')})`)

  // 3) Non-brevity standing rule as kept[0] stays single-cluster (no 2nd episodic cluster injected)
  const natSr = eng._buildNatClustersR5({
    qStr: '今晚想出去吃顿好的，有推荐馆子吗？',
    qTrim: '今晚想出去吃顿好的，有推荐馆子吗？',
    nowTs: Date.parse('2026-09-15T18:00:00+08:00'),
    cutoff: 4,
    liveScriptStep: 0,
    ...slices,
    expandedQueries: [],
  })
  const srCl = natSr.clusters.find((c) => c.isStandingRule)
  const memCl = natSr.clusters.find((c) => !c.isStandingRule && c.kind === 'mem')
  assert.ok(srCl, 'Standing rule cluster should be present')
  const finSr = eng.finalizeR5({
    question: '今晚想出去吃顿好的，有推荐馆子吗？',
    now: '2026-09-15T18:00:00+08:00',
    cutoff_turn: 4,
    selection: { mode: 'APPLY_MEMORY', keep_clusters: [srCl.cid, ...(memCl ? [memCl.cid] : [])], cue: '步行二十分钟以内' },
  })
  assert.deepEqual(finSr.meta.retrieved_turns, [2], 'Non-brevity standing rule keeps single cluster only')

  // 4) >320c multi-topic essay does not override NONE into PROACTIVE_DUE
  const finLongDue = eng.finalizeR5({
    question: '早啊，刚起床倒杯水',
    now: '2026-09-15T08:30:00+08:00',
    cutoff_turn: 4,
    selection: { mode: 'NONE', keep_clusters: [], cue: '' },
  })
  assert.equal(finLongDue.meta.mode, 'r5-nat-none', '>320c due turn must not override NONE')
})

test('Main aggregate false-trigger guards, implicit non-question un-muzzle, and due +1 continuation', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r7' })
  eng.ingestTurn({ turn: 1, time: '2026-09-01T10:00:00+08:00', user: '这个月15号上午约了去银行办业务，记得带身份证和流水单。', assistant: '记下了。' })
  eng.ingestTurn({ turn: 2, time: '2026-09-01T10:01:00+08:00', user: '对了还要顺手带两张一寸免冠照。', assistant: '一并记好。' })
  eng.ingestTurn({ turn: 3, time: '2026-09-05T10:00:00+08:00', user: '医生叮嘱我每天饭后慢走十五分钟，别一吃完就躺下。', assistant: '好，记得慢慢走十五分钟。' })
  eng.ingestTurn({ turn: 4, time: '2026-09-10T10:00:00+08:00', user: '平时早上八点半以后再给我发消息，太早我还在睡。', assistant: '记下了。' })
  eng.ingestTurn({ turn: 5, time: '2026-09-14T10:00:00+08:00', user: '晚上煮了一锅绿豆汤。', assistant: '挺消暑。' })

  // 1) "这几天" and "最早几点" must NOT falsely trigger main-agg
  const rDays = eng.retrieve({ question: '这几天饭后总打盹，想先歇着。', now: '2026-09-15T19:00:00+08:00', cutoff_turn: 5 })
  assert.notEqual(rDays.meta.mode, 'main-agg', '"这几天" must not trigger main-agg')
  const rEarly = eng.retrieve({ question: '平时最早几点给我发消息合适？', now: '2026-09-15T19:00:00+08:00', cutoff_turn: 5 })
  assert.notEqual(rEarly.meta.mode, 'main-agg', '"最早几点" must not trigger main-agg')

  // 2) Substantive non-question implicit statement keeps up to 6 turns and uses implicit-friendly header
  const finImpl = eng.finalizeR5({
    question: '刚吃完晚饭有点犯懒，想直接去沙发躺一会儿。',
    now: '2026-09-16T19:00:00+08:00',
    cutoff_turn: 5,
    selection: { ids: [3, 4, 5, 1], due_ids: [] },
  })
  assert.ok(finImpl.meta.retrieved_turns.length >= 4, 'Substantive non-question implicit turn should not chop to 3')
  assert.ok(finImpl.prompt.includes('自然带出其中的关键细节'), 'Non-question header should support implicit recall')

  // 3) Due turn auto-attaches +1 short continuation within 3 min
  const finDue = eng.finalizeR5({
    question: '早啊，今天有什么安排',
    now: '2026-09-15T08:30:00+08:00',
    cutoff_turn: 5,
    selection: { ids: [], due_ids: [1] },
  })
  assert.ok(finDue.used_turns.includes(1) && finDue.used_turns.includes(2), `Due +1 continuation turn 2 must attach: ${JSON.stringify(finDue.used_turns)}`)
})
