import test from 'node:test'
import assert from 'node:assert/strict'
import { MnemonicEngine, ENGINE_VERSION, validateEvidenceCardR17 } from '../engine/worker.mjs'

function makeShortTurns() {
  return [
    {
      turn: 1,
      time: '2026-10-01T10:00:00+08:00',
      user: '我们立个规矩：以后要是腰背发酸连着满三天，你再催我去推拿馆按一按，平时偶尔酸一下别提。',
      assistant: '记下了，腰背发酸连着满三天我再提醒你去推拿馆。',
    },
    {
      turn: 2,
      time: '2026-10-05T14:00:00+08:00',
      user: '上周去巷口木工坊订了一块书架隔板，原本说是松木的，订金交了80块。',
      assistant: '好嘞，松木书架隔板交了80块订金。',
    },
    {
      turn: 3,
      time: '2026-10-05T14:04:00+08:00',
      user: '顺便记一下，刚才师傅发消息说松木缺货改成胡桃木了，顺带还帮我磨圆了四个边角。',
      assistant: '改成胡桃木还磨圆了四个边角，很贴心。',
    },
    {
      turn: 4,
      time: '2026-10-10T19:00:00+08:00',
      user: '昨晚去照相馆拍了证件照，摄影师说周四下午就能去取底片和冲印版。',
      assistant: '周四下午去照相馆取底片和冲印版，记着呢。',
    },
    {
      turn: 5,
      time: '2026-10-12T20:10:00+08:00',
      user: '刚把照相馆给的取件小票塞进帆布包侧兜里了。',
      assistant: '放在帆布包侧兜里不容易丢。',
    },
  ]
}

test('v1.8.0 / v22-r18 unified flags across Main and Short persona configs', () => {
  assert.equal(ENGINE_VERSION, '1.8.1')
  const engDefault = new MnemonicEngine()
  assert.equal(engDefault.cfg.mode, 'v22-r18-1')
  const eng = new MnemonicEngine({ mode: 'v22-r18' })
  assert.equal(eng.cfg.mode, 'v22-r18')
  assert.equal(eng.cfg.isR17, true)
  assert.equal(eng.cfg.isR18, true)
  assert.equal(eng.cfg.isR18StageA, true)
  assert.equal(eng.cfg.isR18Nat, true)

  eng.ingestBatch(makeShortTurns())
  const s2 = eng.buildStage2R5({
    question: '木工坊那块隔板后来改成什么木头了？',
    now: '2026-10-13T10:00:00+08:00',
    cutoff_turn: 5,
  })
  assert.equal(eng.cfg.isR18, true)
  assert.equal(eng.cfg.isR18StageA, true)
  assert.equal(eng.cfg.isR18Nat, true)
  assert.match(
    s2.stage2Messages[1].content,
    /前后改过的原说法与新变化/,
    'Stage-2 must schema under isR18 should request revision deltas and omit conditional threshold echo',
  )
})

test('r18 Fix 1 + Fix 2 + Fix 3: no sentence-cap gag, no sibling/standing chop, and intact r15 Stage-C header', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r18' })
  eng.ingestBatch(makeShortTurns())
  const fin = eng.finalizeR5({
    question: '木工坊订的那块书架隔板现在是什么情况？',
    now: '2026-10-13T10:00:00+08:00',
    cutoff_turn: 5,
    selection: {
      ids: [2],
      due_ids: [],
      link: '巷口木工坊订书架隔板交了80块订金',
      must: ['原本说是松木后来改成胡桃木', '磨圆了四个边角'],
      avoid: '尾款具体金额',
    },
  })
  assert.ok(!fin.prompt.includes('一般不超过'), 'r18 footer must NOT contain sentence-count gag')
  assert.ok(!fin.prompt.includes('宁可不说'), 'r18 footer must NOT contain 宁可不说 gag')
  assert.ok(fin.prompt.includes('勿照抄括号内的YYYY-MM-DD格式'), 'r18 footer must include spoken-date format reminder')
  // Fix 3: r15 intact Stage-C header contains Must-keep phrasing "绝不可把当前提问的错误前提当成“最新版更正”"
  assert.ok(
    fin.prompt.includes('绝不可把当前提问的错误前提当成“最新版更正”'),
    'r18 must preserve r15 full Stage-C header instead of r17 shortened rewrite',
  )
  // Fix 2: adjacent turn #3 attached via Stage-C sibling expansion must keep full assistant/detail text (not chopped to <=90c user-only)
  assert.ok(
    fin.prompt.includes('磨圆了四个边角，很贴心'),
    'r18 must NOT chop non-picked sibling/standing turns with renderR17UserOnlyTrim',
  )
})

test('r18 Fix 4 + Fix 5: direct-question rare-bigram link gate and standing-rule/conditional exclusion from must[]', () => {
  const eng = new MnemonicEngine({ mode: 'v22-r18' })
  eng.ingestBatch(makeShortTurns())

  // Generic opener where rare bigram "照相馆" appears ONLY in recent turns (#4/#5), NOT in current question qStr:
  const genericOpen = eng.finalizeR5({
    question: '刚下班到家，晚饭还没动筷',
    now: '2026-10-13T19:30:00+08:00',
    cutoff_turn: 5,
    selection: {
      ids: [1, 4],
      due_ids: [],
      link: '照相馆周四下午取证件照底片',
      must: ['要是腰背发酸连着满三天再去推拿馆', '连着满三天再催推拿馆'],
      avoid: '',
    },
  })
  assert.ok(
    !genericOpen.prompt.includes('眼下话头对应'),
    'r18 Fix 4: generic opener without direct rare bigram in qStr must reject recentTurns-only link',
  )
  assert.ok(
    genericOpen.prompt.includes('并非提问，且今日无到期备忘'),
    'r18 Fix 4: rejecting false link preserves r15 casual restraint guard on generic openers',
  )
  assert.ok(
    !genericOpen.prompt.includes('须一并说到'),
    'r18 Fix 5: standing-rule turns and conditional threshold phrases must be excluded from must[]',
  )

  // Direct implicit cue where qStr itself shares rare bigram "照相馆":
  const directCue = eng.finalizeR5({
    question: '路过照相馆门口突然想起来，我是不是还有东西没拿',
    now: '2026-10-13T19:30:00+08:00',
    cutoff_turn: 5,
    selection: {
      ids: [4, 5],
      due_ids: [],
      link: '照相馆周四下午取底片和冲印版',
      must: ['取件小票塞进帆布包侧兜里'],
      avoid: '',
    },
  })
  assert.ok(
    directCue.prompt.includes('眼下话头对应：照相馆周四下午取底片和冲印版'),
    'r18 Fix 4: direct rare bigram in qStr keeps valid implicit link',
  )
  assert.ok(
    directCue.prompt.includes('须一并说到：取件小票塞进帆布包侧兜里'),
    'r18 Fix 5: grounded factual detail from top-3 non-standing pick is kept in must[]',
  )
})

test('r18 Fix 6: lean M02 long-persona digestCap=156 and tiered Stage-C caps (880 / 620 / 440)', () => {
  const longTurns = []
  for (let i = 1; i <= 10; i += 1) {
    const body = `第${i}封长信记录园艺日志：前院种了绣球花与迷迭香，`.repeat(22) + `信尾关键结论编号K${i * 101}。`
    longTurns.push({
      turn: i,
      time: `2026-09-${String(i).padStart(2, '0')}T20:00:00+08:00`,
      user: body,
      assistant: `收到第${i}封园艺长信，记住结论编号K${i * 101}啦。`,
    })
  }
  const eng16 = new MnemonicEngine({ mode: 'v22-r16' })
  const eng18 = new MnemonicEngine({ mode: 'v22-r18' })
  eng16.ingestBatch(longTurns)
  eng18.ingestBatch(longTurns)

  const s2_16 = eng16.buildStage2R5({
    question: '园艺长信里的结论编号有哪些？',
    now: '2026-09-20T10:00:00+08:00',
    cutoff_turn: 10,
  })
  const s2_18 = eng18.buildStage2R5({
    question: '园艺长信里的结论编号有哪些？',
    now: '2026-09-20T10:00:00+08:00',
    cutoff_turn: 10,
  })
  const lineLen16 = s2_16.stage2Messages[1].content.split('\n').find((l) => l.startsWith('[#1 '))?.length || 0
  const lineLen18 = s2_18.stage2Messages[1].content.split('\n').find((l) => l.startsWith('[#1 '))?.length || 0
  assert.ok(lineLen18 < lineLen16, `r18 Long digest line (${lineLen18}) must be leaner than r16 (${lineLen16})`)

  const fin16 = eng16.finalizeR5({
    question: '园艺长信里前五封分别记了什么？',
    now: '2026-09-20T10:00:00+08:00',
    cutoff_turn: 10,
    selection: { ids: [1, 2, 3, 4, 5], due_ids: [] },
  })
  const fin18 = eng18.finalizeR5({
    question: '园艺长信里前五封分别记了什么？',
    now: '2026-09-20T10:00:00+08:00',
    cutoff_turn: 10,
    selection: { ids: [1, 2, 3, 4, 5], due_ids: [] },
  })
  assert.ok(
    fin18.meta.prompt_chars < fin16.meta.prompt_chars,
    `r18 tiered Long Stage-C prompt (${fin18.meta.prompt_chars}) must be leaner than r16 (${fin16.meta.prompt_chars})`,
  )
})
