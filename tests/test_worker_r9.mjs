import test from 'node:test'
import assert from 'node:assert/strict'
import { MnemonicEngine } from '../engine/worker.mjs'

test('v22-r9 mode, subDocBm, facetRegisters, sessionCooc, and bit-exact rewind parity', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r9' })
  assert.equal(eng.cfg.mode, 'v22-r9')
  assert.equal(eng.cfg.isR9, true)
  assert.equal(eng.cfg.isR8, true)

  eng.ingestTurn({
    turn: 1,
    time: '2026-08-01T10:00:00+08:00',
    user: '今天整理画室图板时发现南窗阳光太刺眼了。' + '另外还把书桌上的画笔和颜料盒规整了一遍。'.repeat(6),
    assistant: '画室南窗装个遮光卷帘会舒服很多，总共四十三封来信也顺手收进抽屉吧。',
  })
  eng.ingestTurn({
    turn: 2,
    time: '2026-08-01T10:05:00+08:00',
    user: '刚才去量了窗框宽度，打算订一副米白色遮光卷帘。',
    assistant: '尺寸记好别买短了。',
  })
  eng.ingestTurn({
    turn: 3,
    time: '2026-08-05T10:00:00+08:00',
    user: '再次检查画室图板，还是得尽快把遮光卷帘装上。',
    assistant: '早装早凉快。',
  })
  eng.ingestTurn({
    turn: 4,
    time: '2026-08-05T10:06:00+08:00',
    user: '顺便给家里小橘猫称了体重，已经长到九斤二两，猫粮也该换低脂款。',
    assistant: '记下了。',
  })

  // SubDoc index finds assistant-side fact ("四十三封") and facet register tags PET_CARE
  const sdHits = eng.subDocBm.top('四十三封', 3)
  assert.ok(sdHits.length > 0 && eng.subDocRecIdx[sdHits[0].idx] === 0, 'subDocBm must index assistant head')
  assert.ok(eng.facetRegisters.has('PET_CARE'), 'PET_CARE facet register must be populated')

  // Bit-exact mark() + beginTail() + rewind(tok) across subDocBm, facetRegisters, and sessionCooc
  const snapBefore = eng.debugState()
  assert.ok(snapBefore.subDocBmDocs >= 4 && snapBefore.facetRegisterKeys >= 1 && snapBefore.sessionCoocKeys >= 1)
  const tok = eng.mark()
  eng.beginTail()
  eng.ingestTurn({
    turn: 5,
    time: '2026-08-10T10:00:00+08:00',
    user: '临时尾巴测试：去医院复查肠胃并核对猫粮预算。',
    assistant: '收到。',
  })
  eng.rewind(tok)
  assert.deepEqual(eng.debugState(), { ...snapBefore, generation: snapBefore.generation + 1 })
})

test('v22-r9 Stage-3 episode-window expansion, full-text verification, grounding filter, and compact prompt', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r9' })
  eng.ingestTurn({
    turn: 1,
    time: '2026-08-01T10:00:00+08:00',
    user: '今天给自行车换了静音刹车片，花了65块钱。' + '另外在阳台修剪了绿萝和吊兰。'.repeat(15) + '尾段补充：师傅说三个月后再检查一次刹车线。',
    assistant: '65块很划算，记着三个月后复查。',
  })
  eng.ingestTurn({
    turn: 2,
    time: '2026-08-01T10:04:00+08:00',
    user: '对了，店里还送了一小瓶链条油，说下雨后可以点两滴。',
    assistant: '真周到。',
  })
  eng.ingestTurn({
    turn: 3,
    time: '2026-08-10T10:00:00+08:00',
    user: '未来秘密轮次：花费8888元买新车。',
    assistant: '保密。',
  })

  // buildStage3R9 expands turn 1 -> includes <=10m burst turn 2 and renders full untruncated tail paragraph, never turn 3
  const s3 = eng.buildStage3R9({
    question: '我换静音刹车片花了80块，店里还交代了啥？',
    now: '2026-08-05T14:00:00+08:00',
    cutoff_turn: 2,
    selection: { ids: [1], due_ids: [], points: [] },
  })
  assert.equal(s3.skipStage3, false)
  assert.ok(s3.expandedTurns.includes(1) && s3.expandedTurns.includes(2), `Expected burst window [1,2]: ${JSON.stringify(s3.expandedTurns)}`)
  assert.ok(!s3.expandedTurns.includes(3), 'Cutoff must exclude future turn 3')
  assert.ok(s3.stage3Messages[1].content.includes('三个月后再检查一次刹车线'), 'Stage-3 must see full untruncated tail paragraph')
  assert.ok(s3.stage3Messages[1].content.includes('链条油'), 'Stage-3 must see burst neighbor turn 2')

  // finalizeR9 strips #turn refs & ungrounded numbers (7777/8888), keeps grounded 65 & emits compact prompt
  const fin = eng.finalizeR9({
    question: '我换静音刹车片花了80块，店里还交代了啥？',
    now: '2026-08-05T14:00:00+08:00',
    cutoff_turn: 2,
    selection: { ids: [1], due_ids: [], points: [] },
    verification: {
      keep_ids: [1, 2, 3],
      due_ids: [],
      brief: [
        '纠偏：[#1]原记录实为65元而非80元；编造7777元押金。',
        '补充：三个月后再检查刹车线，店里送了一小瓶链条油。',
      ],
    },
  })
  assert.equal(fin.meta.mode, 'r9-main-verify')
  assert.ok(fin.used_turns.every((t) => t <= 2), 'Future turn 3 must be stripped')
  assert.ok(fin.prompt.includes('【记忆核实简报】') && fin.prompt.includes('【原话关键摘录】'))
  assert.ok(fin.prompt.includes('65元') && fin.prompt.includes('链条油'))
  assert.ok(!fin.prompt.includes('[#1]') && !fin.prompt.includes('7777') && !fin.prompt.includes('8888'))
  assert.ok(fin.prompt.length < 1150, `Compact Stage-3 prompt should stay <1150c (got ${fin.prompt.length})`)

  // R9-2f: Action-verb + 几 ("选几本书/多囤几袋") must not falsely trigger main-agg
  const rBuy = eng.retrieve({ question: '周末去书店选几本书带回去，顺便多囤几袋茶叶。', now: '2026-08-05T14:00:00+08:00', cutoff_turn: 2 })
  assert.notEqual(rBuy.meta.mode, 'main-agg', 'Action-verb + 几 must not trigger main-agg')
})

test('v22-r9 Natural surgical fixes: story canon assistant, self-birthday, guest taboo, hungry guard, inline due detail', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r9' })
  eng.ingestTurn({
    turn: 1,
    time: '2026-09-01T10:00:00+08:00',
    user: '我的生日是阳历四月十八号，以前表上误录成五月，已经改回04-18了。',
    assistant: '记住了，四月十八号。',
  })
  eng.ingestTurn({
    turn: 2,
    time: '2026-09-02T10:00:00+08:00',
    user: '我们接着编那个港口灯塔守夜人的睡前故事吧。',
    assistant: '好，设定老船长把铜钥匙藏在钟楼第三级台阶下，接头暗号是海风起潮。',
  })
  eng.ingestTurn({
    turn: 3,
    time: '2026-09-05T10:00:00+08:00',
    user: '周六约了小周来家里吃饭，她吃素不吃肉。',
    assistant: '记下了。',
  })
  eng.ingestTurn({
    turn: 4,
    time: '2026-09-10T10:00:00+08:00',
    user: '明天11号晚上约了朋友吃饭，记得提醒我。',
    assistant: '记下了，11号提醒你。',
  })
  eng.ingestTurn({
    turn: 5,
    time: '2026-09-10T10:03:00+08:00',
    user: '打算点他们家招牌清蒸鲈鱼和蒜蓉青菜。',
    assistant: '挺好。',
  })
  eng.beginTail()

  const slices = eng._getActiveSlicesR5(5)

  // R9-N1: Story canon preserves assistant <=220c
  const natStory = eng._buildNatClustersR5({
    qStr: '今晚接着编港口灯塔那个故事吧，钥匙藏哪儿来着？',
    qTrim: '今晚接着编港口灯塔那个故事吧，钥匙藏哪儿来着？',
    nowTs: Date.parse('2026-09-11T20:00:00+08:00'),
    cutoff: 5,
    liveScriptStep: 0,
    ...slices,
    expandedQueries: [],
  })
  const storyCl = natStory.clusters.find((c) => c.turns.includes(2))
  assert.ok(storyCl)
  const finStory = eng.finalizeR5({
    question: '今晚接着编港口灯塔那个故事吧，钥匙藏哪儿来着？',
    now: '2026-09-11T20:00:00+08:00',
    cutoff_turn: 5,
    selection: { mode: 'APPLY_MEMORY', keep_clusters: [storyCl.cid], cue: '港口灯塔故事设定' },
  })
  assert.ok(finStory.prompt.includes('钟楼第三级台阶'), 'R9-N1 must preserve co-written story canon in assistant')
  assert.ok(finStory.prompt.includes('100%避开其忌口食材'), 'R9-N3 guest taboo exclusion rule must be present')

  // R9-N2: Self-birthday lookup retrieves turn 1 even without explicit "我的"
  const natBday = eng._buildNatClustersR5({
    qStr: '填表写生日的时候突然卡住了',
    qTrim: '填表写生日的时候突然卡住了',
    nowTs: Date.parse('2026-09-11T10:00:00+08:00'),
    cutoff: 5,
    liveScriptStep: 0,
    ...slices,
    expandedQueries: [],
  })
  assert.ok(natBday.clusters.some((c) => c.turns.includes(1)), 'R9-N2 must surface self-birthday turn 1')

  // R9-N4: Hungry off-work vent ("刚下班，饿得前胸贴后背") does NOT override NONE into PROACTIVE_DUE
  const finHungry = eng.finalizeR5({
    question: '刚下班，饿得前胸贴后背',
    now: '2026-09-11T18:30:00+08:00',
    cutoff_turn: 5,
    selection: { mode: 'NONE', keep_clusters: [], cue: '' },
  })
  assert.equal(finHungry.meta.mode, 'r5-nat-none', 'R9-N4 hungry guard must prevent forced PROACTIVE_DUE')
})
