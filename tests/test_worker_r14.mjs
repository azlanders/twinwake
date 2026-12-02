import test from 'node:test'
import assert from 'node:assert/strict'
import { MnemonicEngine, ENGINE_VERSION, r14DeriveCompanion, r14VocativeOf, fuseCandidateSlots } from '../engine/worker.mjs'

test('r15 version and default mode preserve r14-1 base invariants', () => {
  assert.equal(ENGINE_VERSION, '1.8.1')
  const eng = new MnemonicEngine({})
  assert.equal(eng.cfg.mode, 'v22-r18-1')
  assert.equal(eng.cfg.isR14, true)
  assert.equal(eng.cfg.isR14_1, true)
  assert.equal(eng.cfg.isR15, true)
  assert.equal(eng.cfg.isR11, true)
  assert.equal(eng.cfg.fuseSlots, false)
  assert.equal(eng.cfg.wideNet, false)
  assert.equal(eng.cfg.facetLine, false)
  assert.equal(eng._cfgShort.mode, 'v22-r7')
  assert.equal(eng._cfgShort.isR11, false)
  assert.equal(eng._cfgShort.isR14, true)
  assert.equal(eng._cfgShort.isR15, true)
  assert.equal(eng._cfgShort.superPoolR14, false)
  assert.equal(eng._cfgShort.fuseSlots, false)
  assert.equal(eng._cfgShort.wideNet, false)
  assert.equal(eng._cfgShort.facetLine, false)
})

test('r14 companion derived from corpus statistics, not a literal', () => {
  const users = []
  for (let i = 0; i < 20; i += 1) users.push(`阿栗，今天第${i}次路过那家店了`)
  for (let i = 0; i < 15; i += 1) users.push(`哈哈，我又去了那边${i}回，真的假的阿栗`)
  assert.equal(r14VocativeOf('嘿，阿栗，在吗'), '阿栗')
  assert.equal(r14DeriveCompanion(users), '阿栗')
  assert.equal(r14DeriveCompanion(['你好', '在吗']), '助手')
})

test('r14 M1 slot fusion respects totalCap and keeps per-slot seats', () => {
  const slots = [
    { name: 'base', turns: [1, 2, 3, 4, 5, 6], weight: 2.8, minQuota: 3 },
    { name: 'bridge', turns: [9, 8, 7], weight: 1.5, minQuota: 2 },
    { name: 'facet', turns: [20], weight: 0.8, minQuota: 1 },
  ]
  const res = fuseCandidateSlots(slots, 6)
  assert.equal(res.turns.length, 6)
  assert.ok(res.turns.includes(20))
  assert.ok(res.turns.includes(9) && res.turns.includes(8))
  assert.ok(res.preslice.length >= 10)
})

test('r14 Short cfg selection follows average turn length; Natural always uses main cfg', () => {
  const eng = new MnemonicEngine({})
  const mk = (n, len) => Array.from({ length: n }, (_, i) => ({
    turn: i + 1,
    time: `2026-01-0${(i % 9) + 1} 10:00:00`,
    user: '甲'.repeat(len),
    assistant: '乙'.repeat(len),
  }))
  eng.ingestBatch(mk(30, 20))
  eng._r14Prep(false, 30)
  assert.equal(eng.cfg.mode, 'v22-r7')
  eng._r14Prep(true, 30)
  assert.equal(eng.cfg.mode, 'v22-r18-1')
  const eng2 = new MnemonicEngine({})
  eng2.ingestBatch(mk(30, 90))
  eng2._r14Prep(false, 30)
  assert.equal(eng2.cfg.mode, 'v22-r18-1')
})
