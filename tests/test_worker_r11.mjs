import test from 'node:test'
import assert from 'node:assert/strict'
import { MnemonicEngine, ENGINE_VERSION } from '../engine/worker.mjs'

test('v1.0.0 (v22-r11) default mode: full K<=56 SuperPool on Short & Long, pure r11-pin ids-only Stage-2, unclipped finalizeR5, and bit-exact rewind', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r11' })
  assert.equal(ENGINE_VERSION, '1.4.0')
  assert.equal(eng.cfg.mode, 'v22-r11')
  assert.equal(eng.cfg.isR11, true)
  assert.equal(eng.cfg.isR10, true)

  eng.ingestTurn({
    turn: 1,
    time: '2026-07-01T10:00:00+08:00',
    user: '老爸这周在阳台修剪茉莉花枝条，旧陶土花盆裂了一条细缝，打算周末去花鸟市场换新的。',
    assistant: '老爷子打理花草真细心。',
  })
  eng.ingestTurn({
    turn: 2,
    time: '2026-07-05T10:00:00+08:00',
    user: '今天下班煮了青菜豆腐汤。',
    assistant: '清爽好消化。',
  })
  // Future turn after cutoff=2 must never leak into kinSlot or finalizeR5
  eng.ingestTurn({
    turn: 3,
    time: '2026-07-12T10:00:00+08:00',
    user: '老爸今天把新陶土花盆换好了，浇透了定根水。',
    assistant: '太棒了！',
  })

  const s2 = eng.buildStage2R5({
    question: '我妈刚打电话说我爸老在阳台待着，不知道他在忙活啥',
    now: '2026-07-08T15:00:00+08:00',
    cutoff_turn: 2,
    expandedQueries: [],
  })
  assert.equal(s2.mergedStage3, false)
  assert.equal(s2.stage2Tag, 'r11-pin')
  assert.equal(s2.stage2MaxTokens, 120)
  assert.ok(!s2.stage2Messages[1].content.includes('"points"'), 'v22-r11 must not ask Stage-2 for prose points')
  assert.ok(s2.stage2Messages[1].content.includes('[#1 '), 'kinSlot must surface recent high-salience family episode <= cutoff')
  assert.ok(!s2.stage2Messages[1].content.includes('[#3 '), 'kinSlot must strictly enforce turn <= cutoff')

  const fin = eng.finalizeR5({
    question: '我妈刚打电话说我爸老在阳台待着，不知道他在忙活啥',
    now: '2026-07-08T15:00:00+08:00',
    cutoff_turn: 2,
    selection: { ids: [1], due_ids: [] },
  })
  assert.equal(fin.meta.mode, 'r5-main-pin')
  assert.ok(!fin.prompt.includes('【记忆核实要点】') && !fin.prompt.includes('【核实参考】'))
  assert.ok(fin.prompt.includes('陶土花盆裂了一条细缝'))
  assert.ok(
    fin.prompt.includes('紧邻的完整配套细节') || fin.prompt.includes('原话里的完整关键细节'),
    'v22-r11 must include episode-completeness guardrail in Main header'
  )

  // Bit-exact rewind check
  const snap = eng.debugState()
  const tok = eng.mark()
  eng.beginTail()
  eng.ingestTurn({ turn: 4, time: '2026-07-13T10:00:00+08:00', user: '尾巴测试。', assistant: '嗯。' })
  eng.rewind(tok)
  assert.deepEqual(eng.debugState(), { ...snap, generation: snap.generation + 1 })
})
