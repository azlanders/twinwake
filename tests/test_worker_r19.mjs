import test from 'node:test'
import assert from 'node:assert/strict'
import { MnemonicEngine, ENGINE_VERSION, resolveAllDates } from '../engine/worker.mjs'

test('v1.8.0 (v22-r19) P1: skips vCard on isAgg, pure date_key, and casual no_due; blocks privacy digits & standing distortion', () => {
  assert.equal(ENGINE_VERSION, '1.8.1')
  const eng = new MnemonicEngine({ mode: 'v22-r19' })
  assert.equal(eng.cfg.mode, 'v22-r19')
  assert.equal(eng.cfg.isR19, true)
  assert.equal(eng.cfg.isR18, true)

  const turns = [
    {
      turn: 1,
      time: '2026-10-01T10:00:00+08:00',
      user: '我们定个规矩：工作日白天九点到五点叫我大掌柜，下班以后叫昵称就行。',
      assistant: '记下了，上班九点到五点叫大掌柜。',
    },
    {
      turn: 2,
      time: '2026-10-03T15:00:00+08:00',
      user: '这件事千万保密别跟外人提：我小金库里刚存够36500块备用金。',
      assistant: '放心，备用金数目我绝对保密不往外说。',
    },
    {
      turn: 3,
      time: '2026-10-06T19:00:00+08:00',
      user: '今天去陶艺坊领回了第一只青瓷茶盏，花了120块。',
      assistant: '青瓷茶盏领回来啦。',
    },
    {
      turn: 4,
      time: '2026-10-09T19:00:00+08:00',
      user: '又去陶艺坊拿了第二只白釉茶盏，花了150块。',
      assistant: '两只茶盏都齐了。',
    },
  ]
  eng.ingestBatch(turns)

  // 1) Aggregate skips vCard schema and ignores hallucinated vCard fields
  const s2Agg = eng.buildStage2R5({
    question: '一共去陶艺坊领了几只茶盏、加起来花了多少钱？',
    now: '2026-10-12T10:00:00+08:00',
    cutoff_turn: 4,
  })
  assert.ok(!s2Agg.stage2Messages[1].content.includes('"link"'), 'isAgg Stage-2 must skip vCard link/must/avoid schema')
  const finAgg = eng.finalizeR5({
    question: '一共去陶艺坊领了几只茶盏、加起来花了多少钱？',
    now: '2026-10-12T10:00:00+08:00',
    cutoff_turn: 4,
    selection: { ids: [3, 4], due_ids: [], link: '陶艺坊领了一只茶盏', must: ['花了120块'], avoid: '其他茶盏' },
  })
  assert.ok(!finAgg.prompt.includes('【作答核对】'), 'isAgg Stage-C must suppress vCard block completely')

  // 2) Pure date_key skips vCard schema so tempting sibling clauses are not over-injected
  const s2Date = eng.buildStage2R5({
    question: '我是几月几号去领第一只青瓷茶盏的？',
    now: '2026-10-12T10:00:00+08:00',
    cutoff_turn: 4,
  })
  assert.ok(!s2Date.stage2Messages[1].content.includes('"link"'), 'pure date_key Stage-2 must skip vCard schema')

  // 3) Privacy guard turn digits excluded from must[], standing-rule distortion excluded from link
  const finPriv = eng.finalizeR5({
    question: '如果同事问起我备用金存了多少，我该怎么挡回去？',
    now: '2026-10-12T07:30:00+08:00',
    cutoff_turn: 4,
    selection: {
      ids: [1, 2, 3],
      due_ids: [],
      link: '触发上班叫大掌柜可破例',
      must: ['小金库里刚存够36500块备用金', '花了120块领回青瓷茶盏'],
      avoid: '同事真实想法',
    },
  })
  assert.ok(!finPriv.prompt.includes('须一并说到：小金库'), 'privacyGuard figure must NEVER leak into vCard.must')
  assert.ok(!finPriv.prompt.includes('眼下话头对应：触发上班叫'), 'standing-rule/exception distortion must be stripped from vCard.link')
})

test('v1.8.0 (v22-r19) P2: deadlineForward past-completed guard and topic standing-rule Stage-C protection', () => {
  // Spoken on Tuesday 2026-11-17: "上周五前已经把书柜搬完了" -> must resolve to past Friday 2026-11-13, NOT future Friday 2026-11-20!
  const spokenTs = Date.parse('2026-11-17T12:00:00+08:00')
  const hitsPast = resolveAllDates('前几天周五前已经把书柜搬完了', spokenTs, { bareLunarChu: true, deadlineForward: true })
  assert.equal(hitsPast[0]?.ymd, '2026-11-13', 'past-completed bare weekday with 前 must NOT shift forward 7 days')

  const hitsFuture = resolveAllDates('这周五前得把报名表交上去', spokenTs, { bareLunarChu: true, deadlineForward: true })
  assert.equal(hitsFuture[0]?.ymd, '2026-11-20', 'future deadline bare weekday must still resolve forward')

  // Standing-rule protection when Stage-2 drops a topic-matched standing rule
  const eng = new MnemonicEngine({ mode: 'v22-r19' })
  eng.ingestBatch([
    {
      turn: 1,
      time: '2026-09-02T20:00:00+08:00',
      user: '以后每月底我把练字帖页数报给你，你帮我记个总数对一下账。',
      assistant: '好嘞，每月底把练字帖页数报给我记总数。',
    },
    {
      turn: 2,
      time: '2026-09-28T20:00:00+08:00',
      user: '这周练字帖写了18页楷书。',
      assistant: '记下18页楷书。',
    },
  ])
  const fin = eng.finalizeR5({
    question: '月底到了，我这回练字帖写了18页，按老办法交给你啦',
    now: '2026-09-30T20:00:00+08:00',
    cutoff_turn: 2,
    selection: { ids: [2], due_ids: [] },
  })
  assert.ok(fin.used_turns.includes(1), 'topic-matched standing rule turn #1 must be protected from Stage-2 drop')
})

test('v1.8.0 (v22-r19) P3: Natural >36h calDays===1 guard, habit conflict HEDGE_UNCERTAIN upgrade, and NONE brevity rule', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r19' })
  eng.ingestBatch([
    {
      turn: 1,
      time: '2026-11-01T10:00:00+08:00',
      user: '交稿日之前，白天工作时间咱们只谈正事别扯闲篇。',
      assistant: '明白，白天只谈正事不扯闲篇。',
    },
    {
      turn: 2,
      time: '2026-11-02T08:00:00+08:00',
      user: '我决定从今天起彻底戒掉冰美式不喝了。',
      assistant: '支持你戒掉冰美式。',
    },
    {
      turn: 3,
      time: '2026-11-09T08:00:00+08:00',
      user: '早起困得不行，还是点了一杯冰美式提神。',
      assistant: '偶尔喝一杯提提神。',
    },
  ])
  eng.beginTail()

  // 1) 2026-11-10 22:30 vs 2026-11-09 08:00 is calDays=1, deltaH=38.5h (>36h) -> "前两天", NOT "昨天"!
  //    AND selecting both quit (#2) and still-drinking (#3) clusters under APPLY_MEMORY upgrades to HEDGE_UNCERTAIN!
  const s2 = eng.buildStage2R5({
    question: '我现在到底算不算把冰美式戒了呀？',
    now: '2026-11-10T22:30:00+08:00',
    cutoff_turn: 3,
  })
  assert.ok(s2.clusterIds.length >= 2)
  const finHedge = eng.finalizeR5({
    question: '我现在到底算不算把冰美式戒了呀？',
    now: '2026-11-10T22:30:00+08:00',
    cutoff_turn: 3,
    selection: { mode: 'APPLY_MEMORY', keep_clusters: ['M1', 'M2'], cue: '冰美式前后两说' },
  })
  assert.equal(finHedge.meta.mode, 'r5-nat-hedge_uncertain', 'conflicting quit vs still-drinking clusters must upgrade to HEDGE_UNCERTAIN')
  assert.ok(finHedge.prompt.includes('[前两天聊天]'), 'calDays===1 with >36h gap must render as 前两天 instead of 昨天')

  // 2) Daytime NONE response preserves 1-line brevity tone rule when active daytime brevity standing rule exists
  const finNone = eng.finalizeR5({
    question: '下午两点半先把报销单核一遍',
    now: '2026-11-10T14:30:00+08:00',
    cutoff_turn: 3,
    selection: { mode: 'NONE', keep_clusters: [], cue: '' },
  })
  assert.equal(finNone.meta.mode, 'r5-nat-none')
  assert.ok(finNone.prompt.includes('专注时段：请简短直接回应眼前的正事'), 'NONE during active daytime brevity rule must carry tone-only brevity reminder')
})
