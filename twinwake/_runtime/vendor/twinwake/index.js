/**
 * twinwake — 自研长期记忆。
 *
 * 设计取舍：
 * - 静态成本压到最低：2 个工具（mem_save / mem_recall）+ 一张 ≤300 字状态卡。
 * - 增量倒排索引（O(1) 追加）+ BM25 + 关键词/标签 + 中文相对时间窗加权 + MMR 去冗余（复用已建 grams）。
 * - 防自我回声、防提示词注入污染、容量自动压实（maxRecords）、UTC+8 北京时间渲染、上游超时熔断。
 */
import { appendFileSync, chmodSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Store, defaultStorePath } from './lib/store.js'
import { buildIndex, indexRecord, search, groupAdjacent, buildSlackContinuations } from './lib/recall.js'
import { diversify } from './lib/diversify.js'
import { loadAliasGroups, expandAliases, extractScopeAliases, expandScopeAliases } from './lib/aliases.js'
import { RECALL_RULES, renderCard, renderRecallBlock, renderClockDate, ymd } from './lib/card.js'
import { auditAnswer } from './lib/guard.js'
import { messageText, roleOf, clip, hash32, parseEventTimestamp, isLowValueOrInjection, isDegradedAssistantText, isMultiNeedQuery, questionTypesOf, formatQuestionHint, attributeKeywords, sanitizeMemoryText } from './lib/text.js'

export const name = 'twinwake'
export const inject = ['tools']

const DAY = 86400000
const REWRITE_TTL_MS = 5 * 60 * 1000
const NON_USER_KINDS = new Set([
  'runtime-context',
  'compact-checkpoint',
  'spine-checkpoint',
  'repeat-tool-reminder',
  'time-context',
  'skill-catalog',
  'memory_revision',
  'nudge',
])

// 纯附件占位（桥把图片/语音归一成这种文本）不是可归档的事实，和空文本同等对待。
const ATTACHMENT_ONLY_RE = /^\[\s*(?:图片|表情|语音|视频|文件|动画表情|戳一戳)\s*\]$/
// 桥给每条私聊加 `[HH:MM] （QQ）`；它是传输层前缀，不属于用户说的事实。
const BRIDGE_PREFIX_RE = /^\[\d{1,2}:\d{2}\]\s*[（(](?:QQ|群)[）)]\s*/u
const stripBridgePrefix = (text) => String(text || '').replace(BRIDGE_PREFIX_RE, '').trim()
// 没有检索结果时，只有明确的回忆意图才值得插「没找到」；闲聊不该收到系统提示。
const RECALL_INTENT_RE = /记得|上次|之前|以前|那次|那天|当时|什么时候|哪天|哪次|谁|多少|几点|欠|约|说好|答应|后来|结果/u
// 触发条件式 queryRewrite 的检索/提问信号：比 EMPTY_RECALL_HINT 更宽，覆盖常见口语追问但不拦截纯感叹闲聊。
const REWRITE_INTENT_RE = /记得|想起|上次|之前|以前|那次|那天|当时|什么时候|哪天|哪次|谁|多少|几点|欠|约|说好|答应|后来|结果|什么|啥|哪|吗|呢|嘛|[？?]|帮我|捋|合适|来着|到底|怎么|咋/u
const REWRITE_STOP_CHARS = new Set('的了是在有和就都而及与着或一个我你他她它们这那什么怎么哪里为以对把被让给从到向上下里外前后中时吗呢吧啊呀哦嗯啦嘛哈还记帮问'.split(''))
const EMPTY_RECALL_HINT = '【记忆】这次没找到相关旧话。被问到的旧事如果这里没有，就直接说记不清，别猜。'
export const REWRITE_SYS = `把用户的这句话转成往旧聊天记录里检索用的词。只输出词，空格分隔，8-12 个。
覆盖人名、物件、时间地点，以及口语同义词与上下位词：
- 饮品/食物：问"喝的/提神/咖啡"补 美式 拿铁 茶 饮品；问"吃的/口味"补 辣 甜 咸 饭 面 零食；
- 称呼/改口：问"改口/怎么叫"补 别叫 只叫 改叫 名字 称呼；
- 进展/状态：问"到哪一步/怎么样了/搞定没"补 报价 预算 进度 收尾 改期 办好 记岔 剩 退；
- 日常动作：搬家 补 搬 租房 住址；买东西 补 买 囤 剩 拆。
不要解释，不要标点，不要句子。`

export function cleanRewriteTerms(raw) {
  return String(raw || '')
    .replace(/^(?:检索词|关键词|查询词|改写词|输出)[:：]\s*/i, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/(?:^|\s)\d+\.(?=\s|$)/g, ' ')
    .replace(/[，,、；;。.!！?？:：…"'`()（）\[\]【】·•\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function selectRerankPicks(picks, candidates, linesLength, cap) {
  if (!Array.isArray(picks)) return []
  const out = []
  const seen = new Set()
  const upper = Math.min(linesLength, candidates.length)
  for (const p of picks) {
    const i = Number(p) - 1
    if (!Number.isInteger(i) || i < 0 || i >= upper || seen.has(i)) continue
    seen.add(i)
    out.push(candidates[i])
    if (out.length >= cap) break
  }
  return out
}

export function strongHitTermCount(hit) {
  return (hit?.why || []).filter((t) => {
    if (t.startsWith('time:')) return false
    if (t.startsWith('kw:')) return true
    return t.length !== 2 || (!REWRITE_STOP_CHARS.has(t[0]) && !REWRITE_STOP_CHARS.has(t[1]))
  }).length
}

export function shouldRewriteQuery(query, pool, minScore, { rewriteWeakHits = 2, rewriteWeakScore = null } = {}) {
  if (!pool?.length) return true
  if (!REWRITE_INTENT_RE.test(String(query || ''))) return false
  const weakScore = (rewriteWeakScore != null && Number.isFinite(Number(rewriteWeakScore)) && Number(rewriteWeakScore) > 0)
    ? Number(rewriteWeakScore)
    : Math.round(minScore * 4.5 * 100) / 100
  const topScore = pool[0]?.score ?? 0
  const topStrong = strongHitTermCount(pool[0])
  return pool.length < rewriteWeakHits || topScore < weakScore || (topScore < Math.max(15, minScore * 6.25) && topStrong <= 1)
}

// 只判身份与来源，不看正文：纯图片/语音轮同样是真人用户，只是没有可归档的文字。
function humanUserShape(msg) {
  if (roleOf(msg) !== 'user') return false
  const kind = msg?.source?.kind ?? msg?.message?.source?.kind
  if (kind) {
    if (String(kind).startsWith('plugin:')) return false
    if (NON_USER_KINDS.has(kind)) return false
    if (kind !== 'user') return false
  }
  const txt = messageText(msg).trim()
  if (txt.startsWith('Current runtime context.')) return false
  // 宿主裁剪或重放时可能丢 source；回忆块标题还在，不能把它当用户发言再归档。
  if (txt.startsWith('【记忆·相关的存档原文')) return false
  return true
}

export function isHumanUserMessage(msg) {
  if (!humanUserShape(msg)) return false
  const txt = messageText(msg).trim()
  if (!txt) return false
  return true
}

export function isHumanUserTurn(msg) {
  return humanUserShape(msg)
}

/** 回忆注入消息的判据只留一份：相邻消息检查和 120s 去重共用。 */
export function isMnemonicRecallMessage(msg) {
  const kind = msg?.source?.kind ?? msg?.message?.source?.kind
  if (kind === 'plugin:twinwake' || kind === 'plugin:twinwake-empty') return true
  return messageText(msg).trimStart().startsWith('【记忆·相关的存档原文')
}

export function effectiveMinScore(recordCount, targetMinScore) {
  const low = Math.min(targetMinScore, 1.2)
  if (recordCount <= 30) return low
  if (recordCount >= 200) return targetMinScore
  const ratio = (recordCount - 30) / (200 - 30)
  return Math.round((low + (targetMinScore - low) * ratio) * 100) / 100
}

export function apply(ctx, config = {}) {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const rawRewriteMode = String(config.rewriteMode || 'weak').toLowerCase()
  const rawEffort = String(config.rewriteReasoningEffort ?? 'off').toLowerCase()
  const validEfforts = new Set(['off', 'low', 'medium', 'high', 'inherit'])
  const cfg = {
    storePath: config.storePath || defaultStorePath(home),
    maxRecords: Number(config.maxRecords ?? 5000),
    injectChars: Number(config.injectChars ?? 900),
    // 20 题空库诊断里无提示臂本来就会说「记不清」，收益不明确；默认关，验证后再开。
    emptyHint: config.emptyHint === true,
    itemChars: Number(config.itemChars ?? 200),
    cardChars: Number(config.cardChars ?? 300),
    limit: Number(config.limit ?? 4),
    // 多要点问句的放大档：只在 isMultiNeedQuery 命中时用，普通闲聊仍走上面的小预算。
    multiInjectChars: Number(config.multiInjectChars ?? 1800),
    multiItemChars: Number(config.multiItemChars ?? 260),
    multiLimit: Number(config.multiLimit ?? 8),
    minScore: Number(config.minScore ?? 2.4),
    minHits: Number(config.minHits ?? 1),
    injectCooldownMs: Number(config.injectCooldownMs ?? 0),
    autoArchive: config.autoArchive ?? true,
    archiveChars: Number(config.archiveChars ?? 400),
    rerank: config.rerank ?? false,
    rerankPool: Number(config.rerankPool ?? 12),
    rerankMaxTokens: Math.max(64, Number(config.rerankMaxTokens ?? 200) || 200),
    // 31 道最难失败题实测：半径 2 + 上限 8 是 12/31，半径 1 是 2/31（同判分器，净得 +10）。
    adjacentRadius: Number(config.adjacentRadius ?? 2),
    // 400 题同口径：8→4 覆盖 +4 题、命中 +2、块长 -335 字；2→ 覆盖 -3。
    // 邻轮多了会把后面的真命中挤出 4000 字预算。
    adjacentMax: Number(config.adjacentMax ?? 4),
    // 预算余量微会话续写上限（主列表 100% 装入后才按余量追加，0 则关闭）与簇内微会话缝合开关。
    // 默认仅在宽预算档（>=1200 字）启用，避免小预算闲聊被续写撑胖；显式传 config.slackMax 时按配置执行。
    slackMax: Math.max(0, Number(config.slackMax ?? 6)),
    slackMaxExplicit: config.slackMax !== undefined,
    stitchEpisodes: config.stitchEpisodes ?? true,
    dynamicAliases: config.dynamicAliases ?? true,
    queryRewrite: config.queryRewrite ?? true,
    rewriteMode: config.queryRewrite === false ? 'off' : (rawRewriteMode === 'always' || rawRewriteMode === 'off' ? rawRewriteMode : 'weak'),
    rewriteWeakHits: Number(config.rewriteWeakHits ?? 2),
    rewriteWeakScore: config.rewriteWeakScore !== undefined && config.rewriteWeakScore !== null ? Number(config.rewriteWeakScore) : null,
    rewriteMaxTokens: Math.max(64, Number(config.rewriteMaxTokens ?? 800) || 800),
    rewriteTimeoutMs: Math.max(500, Number(config.rewriteTimeoutMs ?? 12000) || 12000),
    rewriteReasoningEffort: validEfforts.has(rawEffort) ? rawEffort : 'off',
    rewriteProvider: String(config.rewriteProvider || '').trim(),
    rewriteModel: String(config.rewriteModel || '').trim(),
    rerankTimeoutMs: Number(config.rerankTimeoutMs ?? 5000),
    guardShadow: config.guardShadow === true,
    guardAuditPath: config.guardAuditPath || '',
  }
  if (!cfg.guardAuditPath) cfg.guardAuditPath = join(dirname(cfg.storePath), 'guard-audit.jsonl')

  const store = new Store(cfg.storePath, { maxRecords: cfg.maxRecords }).load()
  const aliasGroups = loadAliasGroups(cfg.storePath, config.aliases)
  const scopeAliasCache = new Map()
  let index = buildIndex(store.records)
  let indexedCount = store.records.length
  let indexedGen = store.generation
  let indexDirty = false
  const lastInjectByScope = new Map()
  let queryCount = 0
  let totalQueryMs = 0
  const archivedMsgIds = new Set()
  const rewriteCache = new Map()
  const auditByScope = new Map()
  const auditedTurns = new Set()

  /** 增量同步索引：仅追加新记录时 O(1) 增量更新，删除/压实/改写元数据时才全量重建。 */
  const ensureIndex = () => {
    if (indexDirty || store.dirty || indexedGen !== store.generation || indexedCount > store.records.length) {
      index = buildIndex(store.records)
      indexedCount = store.records.length
      indexedGen = store.generation
      indexDirty = false
      store.dirty = false
      return index
    }
    while (indexedCount < store.records.length) {
      indexRecord(index, store.records[indexedCount], indexedCount)
      indexedCount += 1
    }
    return index
  }

  const getScopeAliasTable = (scope = '') => {
    if (!cfg.dynamicAliases) return null
    const key = scope || '__global__'
    const len = store.records.length
    const gen = store.generation
    const cached = scopeAliasCache.get(key)
    if (cached && cached.len === len && cached.gen === gen) return cached.table
    const table = extractScopeAliases(store.records, scope)
    if (scopeAliasCache.size >= 64 && !scopeAliasCache.has(key)) {
      const oldest = scopeAliasCache.keys().next().value
      if (oldest !== undefined) scopeAliasCache.delete(oldest)
    }
    scopeAliasCache.set(key, { len, gen, table })
    return table
  }

  const recall = (query, limit = cfg.limit, pool = limit, { expandedTerms = '', excludeIds = null, scope = '', nowTs = Date.now() } = {}) => {
    const t0 = performance.now()
    const minScore = effectiveMinScore(store.records.length, cfg.minScore)
    const idx = ensureIndex()
    const staticAliasTerms = expandAliases(query, aliasGroups)
    const dynAliasTerms = cfg.dynamicAliases ? expandScopeAliases(query, getScopeAliasTable(scope)) : ''
    const aliasTerms = [staticAliasTerms, dynAliasTerms].filter(Boolean).join(' ')
    const res = search(idx, store.records, query, {
      limit: pool,
      minScore,
      minHits: cfg.minHits,
      expandedTerms,
      aliasTerms,
      excludeIds,
      scope,
      now: nowTs,
    })
    queryCount += 1
    totalQueryMs += performance.now() - t0
    return res
  }

  const llmAndModel = (overrideProvider = '', overrideModel = '') => {
    try {
      const llm = ctx.get('llm')
      if (!llm || typeof llm.stream !== 'function') return null
      const sel = ctx.get('defaultModel')?.currentSelection?.()
      const provider = overrideProvider || sel?.provider
      const model = overrideModel || sel?.model
      if (!provider || !model) return null
      return { llm, sel: { provider, model } }
    } catch {
      return null
    }
  }

  const streamText = async (llm, sel, system, user, maxTokens, timeoutMs, { reasoningEffort } = {}) => {
    let timer = null
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null
    const run = async () => {
      let out = ''
      const stream = llm.stream({
        provider: sel.provider,
        model: sel.model,
        system,
        messages: [{ role: 'user', content: user }],
        temperature: 0,
        maxTokens,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(ac ? { signal: ac.signal } : {}),
      })
      for await (const chunk of stream) {
        if (chunk?.type === 'text-delta') out += chunk.text
      }
      return out.trim()
    }
    if (!timeoutMs || timeoutMs <= 0) return run()
    try {
      return await Promise.race([
        run(),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            ac?.abort()
            reject(new Error(`timeout after ${timeoutMs}ms`))
          }, timeoutMs)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  const effortOpt = () => (cfg.rewriteReasoningEffort && cfg.rewriteReasoningEffort !== 'inherit' ? { reasoningEffort: cfg.rewriteReasoningEffort } : {})

  async function rewriteQueryTerms(query) {
    if (!cfg.queryRewrite || cfg.rewriteMode === 'off') return ''
    const clipped = clip(query, 300)
    if (!clipped) return ''
    const cached = rewriteCache.get(clipped)
    const ts = Date.now()
    if (cached && ts - cached.at < REWRITE_TTL_MS) return cached.words
    const svc = llmAndModel(cfg.rewriteProvider, cfg.rewriteModel)
    if (!svc) return ''
    try {
      const raw = await streamText(svc.llm, svc.sel, REWRITE_SYS, clipped, cfg.rewriteMaxTokens, cfg.rewriteTimeoutMs, effortOpt())
      const words = cleanRewriteTerms(raw)
      if (words) {
        if (rewriteCache.size >= 64) {
          const firstKey = rewriteCache.keys().next().value
          if (firstKey !== undefined) rewriteCache.delete(firstKey)
        }
        rewriteCache.set(clipped, { words, at: ts })
      }
      return words
    } catch (error) {
      try { ctx.logger?.warn?.(`twinwake: 查询改写失败，用原句: ${error?.message || error}`) } catch (_err) { console.error('[twinwake]', _err?.message || _err) }
      return ''
    }
  }

  const rerankSys = (cap) => `你是记忆检索排序器。给定查询和编号候选记忆，选出与查询真正相关的最多 ${cap} 条，按相关度从高到低。只输出 JSON：{"picks":[序号,...]}。完全不相关的不要选，不要解释。`
  async function rerank(query, hits, cap = cfg.limit) {
    if (!cfg.rerank || hits.length <= cap) return hits.slice(0, cap)
    const svc = llmAndModel(cfg.rewriteProvider, cfg.rewriteModel)
    if (!svc) return diversify(hits, { limit: cap, gramsIndex: ensureIndex().baseGrams || ensureIndex().grams })
    try {
      const candidates = hits.slice(0, Math.max(cfg.rerankPool, cap * 3))
      const lines = candidates.map((h, i) => {
        const when = ymd(h.rec.eventAt || h.rec.createdAt)
        const prefix = when ? `[${when}] ` : ''
        return `${i + 1}. ${prefix}${String(h.rec.text).slice(0, 140).replace(/\s+/g, ' ')}`
      })
      const out = await streamText(svc.llm, svc.sel, rerankSys(cap), `查询: ${query}\n候选:\n${lines.join('\n')}`, cfg.rerankMaxTokens, cfg.rerankTimeoutMs, effortOpt())
      const m = out.match(/\{[\s\S]*\}/)
      if (!m) return diversify(hits, { limit: cap, gramsIndex: ensureIndex().grams })
      const picks = JSON.parse(m[0]).picks
      if (!Array.isArray(picks)) return diversify(hits, { limit: cap, gramsIndex: ensureIndex().grams })
      const out2 = selectRerankPicks(picks, candidates, lines.length, cap)
      return out2.length ? out2 : diversify(hits, { limit: cap, gramsIndex: ensureIndex().grams })
    } catch (error) {
      try { ctx.logger?.warn?.(`twinwake: 重排失败，回退去重顺序: ${error?.message || error}`) } catch (_err) { console.error('[twinwake]', _err?.message || _err) }
      return diversify(hits, { limit: cap, gramsIndex: ensureIndex().grams })
    }
  }

  // 作用域取会话 id（private:/group:）。拿不到就留空，退化成不隔离，避免把老记录全屏蔽。
  const sessionScope = (agent) => {
    const id = agent?.session?.id
    return id ? String(id) : ''
  }

  // pre-step 时当前这条用户消息还没得到回复，配上一轮的助手回复会张冠李戴。
  // 存「上一轮完整的一问一答」：先找最近的助手回复，再找它前面那条真人用户消息。
  const archiveTurn = (messages, lastUserIndex, scope = '') => {
    let asstIndex = -1
    for (let i = lastUserIndex - 1; i >= 0; i -= 1) {
      if (roleOf(messages[i]) === 'assistant') { asstIndex = i; break }
    }
    if (asstIndex < 0) return null
    // QQ 连发 2–3 条短消息很常见，只存最后一条会永久丢掉前文。
    // 从助手回复往前收集连续真人用户消息，遇到插件/系统消息就停。
    let firstUserIndex = asstIndex
    for (let i = asstIndex - 1; i >= 0; i -= 1) {
      if (!isHumanUserTurn(messages[i])) break
      firstUserIndex = i
    }
    if (firstUserIndex === asstIndex) return null
    const userMsgs = messages.slice(firstUserIndex, asstIndex)
    const parts = userMsgs.map((m) => stripBridgePrefix(messageText(m))).filter((t) => t && !ATTACHMENT_ONLY_RE.test(t))
    // 纯图片/语音轮没有可归档的文字：宁可这一轮不存，也不能把更早的文字消息配给当前助手回复。
    if (!parts.length) return null
    const user = parts.join('\n')
    // 短消息也可能是关键事实（「欠三件」「住三楼」「下周二」），默认 minLen 6 会把它们永久丢掉。
    // 纯水话仍由 NOISE_ONLY_RE 挡住。
    if (isLowValueOrInjection(user, { minLen: 3 })) return null
    const userMsg = userMsgs[0]
    const asstMsg = messages[asstIndex]
    const prevAssistant = messageText(asstMsg) || ''
    const cleanUser = sanitizeMemoryText(clip(user, cfg.archiveChars))
    const usableAsst = isDegradedAssistantText(prevAssistant) ? '' : prevAssistant
    const cleanAsst = usableAsst ? sanitizeMemoryText(clip(usableAsst, cfg.archiveChars)) : ''
    const text = cleanAsst ? `用户：${cleanUser}\n我：${cleanAsst}` : `用户：${cleanUser}`

    const asstId = asstMsg?.id || hash32(prevAssistant)
    const userKey = userMsgs.map((m) => m?.id).filter(Boolean).join('+') || `txt:${hash32(user)}`
    const msgKey = `${scope || '__global__'}|${userKey}|${asstId}`
    if (archivedMsgIds.has(msgKey)) {
      return store.findByText(text, scope)?.id || null
    }
    if (archivedMsgIds.size >= 128) {
      const oldest = archivedMsgIds.values().next().value
      if (oldest !== undefined) archivedMsgIds.delete(oldest)
    }
    archivedMsgIds.add(msgKey)

    // 时间锚用用户开口那一刻：23:50 说、00:10 才回，记成次日会把「昨天/今天」答错。
    const msgTs = parseEventTimestamp(userMsg?.createdAt ?? userMsg?.timestamp ?? userMsg?.time ?? asstMsg?.createdAt ?? asstMsg?.timestamp) || Date.now()
    const rec = store.add({ text, keywords: attributeKeywords(text), tags: [], importance: 0.35, eventAt: msgTs, spokenAt: msgTs, source: { kind: 'auto' }, scope })
    return rec?.id || null
  }

  // ── 工具：写档（含纠错替代与事件日期） / 检索 ───────────────────────────
  ctx.inject(['tools'], (tctx) => {
    tctx.effect(() => {
      const save = tctx.tools.register({
        name: 'mem_save',
        description: '把一条值得长期记住的事写进记忆库：约定、偏好、人物、参数、结论。正文写清“谁、什么时候、什么事”，别写流水账；若纠正旧记录可传 supersedes 旧 ID。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['text'],
          properties: {
            text: { type: 'string', description: '一句话事实，带必要的时间/人物/数字' },
            keywords: { type: 'array', items: { type: 'string' }, description: '3-8 个检索词，覆盖人物/地点/事件/参数' },
            tags: { type: 'array', items: { type: 'string' }, description: '分类标签，如 偏好/约定/人物/项目' },
            importance: { type: 'number', description: '0.05-1，越重要越高；日常寒暄给 0.2' },
            eventAt: { type: 'string', description: '可选：事件发生日期，如 2026-11-24' },
            supersedes: { type: 'string', description: '可选：要覆盖/作废的旧记忆 ID（来自 mem_recall）' },
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: { ok: { type: 'boolean' }, id: { type: 'string' }, total: { type: 'number' }, text: { type: 'string' } },
          },
          render(_args, value) {
            return [{ type: 'text', text: value.text }]
          },
        },
        async execute(args, exec) {
          if (!sanitizeMemoryText(args?.text)) {
            return { ok: false, id: '', total: store.records.length, text: '没写进去：正文是空的。' }
          }
          let replaced = false
          if (args?.supersedes && typeof args.supersedes === 'string') {
            replaced = store.remove(args.supersedes.trim())
            if (replaced) indexDirty = true
          }
          const rec = store.add({
            text: args?.text,
            keywords: [...new Set([...(Array.isArray(args?.keywords) ? args.keywords : []), ...attributeKeywords(args?.text)])],
            tags: args?.tags || [],
            importance: args?.importance ?? 0.5,
            eventAt: args?.eventAt ?? null,
            spokenAt: Date.now(),
            source: { kind: 'tool' },
            scope: sessionScope(exec?.agent),
          })
          if (!rec) return { ok: false, id: '', total: store.records.length, text: '没写进去：正文是空的。' }
          if (replaced) {
            store.flush()
            indexDirty = true
          }
          const extra = replaced ? `（已替换旧条 ${args.supersedes}）` : ''
          return { ok: true, id: rec.id, total: store.records.length, text: `已存 ${rec.id}${extra}（库内 ${store.records.length} 条）。` }
        },
      })

      const recallTool = tctx.tools.register({
        name: 'mem_recall',
        description: '按关键词翻记忆库。只有需要过去的经历/约定/参数/人物细节时才调；没有命中就如实说没记到，不要编。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['query'],
          properties: {
            query: { type: 'string', description: '要查的事，用名词和关键细节' },
            limit: { type: 'number', description: '最多几条，默认 5，上限 10' },
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: { hits: { type: 'number' }, text: { type: 'string' } },
          },
          render(_args, value) {
            return [{ type: 'text', text: value.text }]
          },
        },
        async execute(args, exec) {
          const limit = Math.min(10, Math.max(1, Number(args?.limit) || 5))
          const pool = recall(String(args?.query || ''), limit, Math.max(limit * 2, cfg.rerankPool), { scope: sessionScope(exec?.agent) })
          const hits = diversify(pool, { limit, gramsIndex: ensureIndex().baseGrams || ensureIndex().grams })
          if (!hits.length) return { hits: 0, text: '记忆库里没有相关的存档。' }
          const body = hits.map((h, i) => {
            const when = ymd(h.rec.eventAt || h.rec.createdAt)
            return `${i + 1}. [${h.rec.id}] (${when}) ${clip(h.rec.text, 200)}`
          }).join('\n')
          for (const h of hits) store.touch(h.rec.id)
          return { hits: hits.length, text: body }
        },
      })

      return () => { save(); recallTool() }
    }, 'twinwake: tools')
  })

  // ── 常驻状态卡 ────────────────────────────────────────────────────────
  ctx.inject(['systemPrompt'], (sctx) => {
    sctx.effect(() => sctx.systemPrompt.section({
      name: 'twinwake:clock',
      order: 59,
      interpolate: false,
      text: () => renderClockDate(),
    }), 'twinwake: clock')
    sctx.effect(() => sctx.systemPrompt.section({
      name: 'twinwake:card',
      order: 60,
      interpolate: false,
      text: () => renderCard(store.records.filter((r) => !r.scope), { maxChars: cfg.cardChars }),
    }), 'twinwake: card')
    // 纪律常驻段：固定文本不占每轮 1200 字的证据预算（原本尾注要吃掉约 300 字）。
    // order 必须在 card 之前：card 每轮「存 N 条」都会变，前缀缓存在 card 处断开，
    // 排在 card 后面的固定段永远拿不到缓存命中，只能全价重发。
    sctx.effect(() => sctx.systemPrompt.section({
      name: 'twinwake:rules',
      order: 58,
      interpolate: false,
      text: () => RECALL_RULES,
    }), 'twinwake: recall rules')
  })

  // ── 每轮自动回忆 ──────────────────────────────────────────────────────
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try {
      if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
      const messages = decision.messages
      const scope = sessionScope(payload?.agent)
      const lastUserIndex = messages.reduce((found, m, i) => (isHumanUserMessage(m) ? i : found), -1)
      if (lastUserIndex < 0) return decision
      // 同一轮工具调用续步（最后一条真人消息后已有助手消息）不再重跑改写与回忆插队，保住历史与 KV cache
      if (messages.slice(lastUserIndex + 1).some((m) => roleOf(m) === 'assistant')) return decision
      const query = messageText(messages[lastUserIndex])
      const currentTurnId = cfg.autoArchive ? archiveTurn(messages, lastUserIndex, scope) : null
      if (isMnemonicRecallMessage(messages[lastUserIndex - 1])) return decision
      const qTrim = query.trim()
      if (qTrim.length < 3 || isLowValueOrInjection(qTrim, { minLen: 3 })) return decision
      const ts = Date.now()
      const scopeKey = scope || '__global__'
      const lastInject = lastInjectByScope.get(scopeKey) || { at: 0, sig: '' }
      if (cfg.injectCooldownMs && ts - lastInject.at < cfg.injectCooldownMs) return decision
      const excludeIds = currentTurnId ? new Set([currentTurnId]) : null
      const budget = isMultiNeedQuery(qTrim)
        ? { limit: cfg.multiLimit, inject: cfg.multiInjectChars, item: cfg.multiItemChars }
        : { limit: cfg.limit, inject: cfg.injectChars, item: cfg.itemChars }
      const poolLimit = Math.max(cfg.rerankPool, budget.limit * 3)
      // 先跑零延迟本地 recall()（<2ms）；仅弱命中/零命中/有检索意图且命中稀薄时才调 LLM 改写，强命中直接跳过。
      let pool = recall(query, budget.limit, poolLimit, { excludeIds, nowTs: ts, scope })
      const minScore = effectiveMinScore(store.records.length, cfg.minScore)
      let expandedTerms = ''
      if (cfg.rewriteMode === 'always' || (cfg.rewriteMode === 'weak' && shouldRewriteQuery(qTrim, pool, minScore, cfg))) {
        expandedTerms = await rewriteQueryTerms(query)
        if (expandedTerms) {
          const rwPool = recall(query, budget.limit, poolLimit, { expandedTerms, excludeIds, nowTs: ts, scope })
          if (rwPool.length) {
            const byId = new Map(pool.map((h) => [h.rec.id, h]))
            for (const h of rwPool) {
              const prev = byId.get(h.rec.id)
              if (!prev || h.score > prev.score) byId.set(h.rec.id, h)
            }
            pool = [...byId.values()]
              .sort((a, b) => b.score - a.score || (b.rec.importance || 0) - (a.rec.importance || 0))
              .slice(0, poolLimit)
          }
        }
      }
      const hits = cfg.rerank
        ? await rerank(expandedTerms ? `${query} ${expandedTerms}` : query, pool, budget.limit)
        : diversify(pool, { limit: budget.limit, gramsIndex: ensureIndex().baseGrams || ensureIndex().grams })
      if (!hits.length) {
        // 系统侧明确告知「查过了，没有」：小模型没有证据时最容易补一句没被问到的细节。
        if (cfg.emptyHint && qTrim.length >= 6 && RECALL_INTENT_RE.test(qTrim)) {
          return {
            ...decision,
            messages: [...messages, {
              id: randomUUID(),
              role: 'user',
              content: EMPTY_RECALL_HINT,
              source: { kind: 'plugin:twinwake-empty', form: 'empty' },
            }],
          }
        }
        return decision
      }
      // 邻轮分组：把命中卡的下一轮并进同一条证据链（预算不变，渲染层截断）。
      // 当前轮跳过，避免「本轮刚归档」被邻轮带回来。
      const skipIds = new Set([...(excludeIds || []), ...hits.map((h) => String(h.rec.id).split('#')[0])])
      const grouped = groupAdjacent(hits, store.records, { skipIds, radius: cfg.adjacentRadius, maxNeighbors: cfg.adjacentMax })
      const scoredIds = new Set(pool.slice(0, 20).map((h) => h.rec.id))
      const effectiveSlackMax = cfg.slackMaxExplicit ? cfg.slackMax : (budget.inject >= 1200 ? cfg.slackMax : 0)
      const slackHits = effectiveSlackMax > 0
        ? buildSlackContinuations(hits, grouped, store.records, { scoredIds, excludeIds, maxSlack: effectiveSlackMax })
        : []
      const sig = [...grouped, ...slackHits].map((h) => h.rec.id).join(',')
      // 2026-11-25：原来只看 120s + sig，宿主不持久化临时注入消息或上下文裁剪后，连续追问会被静默吞掉回忆；
      // 仅当当前 messages 窗口内仍保留上次注入消息时才跳过。
      const hasPrevInjectInWindow = messages.some(isMnemonicRecallMessage)
      if (hasPrevInjectInWindow && sig === lastInject.sig && ts - lastInject.at < 120000) return decision
      // 块顶先写一行极短槽位清单：提醒模型别漏答多问句里的第二、三问。
      const qtypes = questionTypesOf(query)
      const block = renderRecallBlock(grouped, {
        maxChars: budget.inject,
        itemChars: budget.item,
        now: ts,
        hint: formatQuestionHint(qtypes),
        slackHits,
        records: store.records,
        stitchEpisodes: cfg.stitchEpisodes,
      })
      if (!block) return decision
      if (cfg.guardShadow) {
        if (auditByScope.size >= 256 && !auditByScope.has(scopeKey)) {
          const oldest = auditByScope.keys().next().value
          if (oldest !== undefined) auditByScope.delete(oldest)
        }
        auditByScope.set(scopeKey, { question: qTrim, block, turn: payload.turn, at: ts })
      }
      const message = await memoryMessage(block)
      if (!message) return decision
      // 2026-11-27：插在提问**之后**时模型要先读完问题再看记忆，最后一屏是记忆而不是问题。
      // 120 题配对实测（块尾纪律、同预算、同模型）：提问后 94/118，提问前 99/119（system 角色 101/119），
      // 位置本身值 4-5pp。插在提问前等于「先看记忆再读问题」，和常识的 RAG 顺序一致。
      messages.splice(lastUserIndex, 0, message)
      if (lastInjectByScope.size >= 256 && !lastInjectByScope.has(scopeKey)) {
        const oldest = lastInjectByScope.keys().next().value
        if (oldest !== undefined) lastInjectByScope.delete(oldest)
      }
      lastInjectByScope.set(scopeKey, { at: ts, sig })
      for (const h of grouped) store.touch(String(h.rec.id).split('#')[0])
      return { ...decision, messages }
    } catch (error) {
      try { ctx.logger?.warn?.(`twinwake: 自动回忆失败: ${error?.message || error}`) } catch (_err) { console.error('[twinwake]', _err?.message || _err) }
      return decision
    }
  }, { prepend: true })

  if (cfg.guardShadow) {
    ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
      if (signal?.aborted) return
      const scope = sessionScope(agent)
      if (!scope) return
      const pending = auditByScope.get(scope)
      if (!pending) return
      if (pending.turn !== turn) {
        auditByScope.delete(scope)
        return
      }
      const answer = lastAssistantMessage(agent?.session, turn)
      auditByScope.delete(scope)
      if (!answer?.text) return
      const key = `${scope}\u0000${turn}`
      if (auditedTurns.has(key)) return
      auditedTurns.add(key)
      if (auditedTurns.size > 1024) auditedTurns.delete(auditedTurns.values().next().value)
      const flags = auditAnswer({ question: pending.question, answer: answer.text })
      try {
        mkdirSync(dirname(cfg.guardAuditPath), { recursive: true, mode: 0o700 })
        appendFileSync(cfg.guardAuditPath, JSON.stringify({
          at: Date.now(),
          turn,
          assistantSeq: answer.seq,
          scopeHash: hash32(scope),
          blockHash: hash32(pending.block),
          questionHash: hash32(pending.question),
          answerHash: hash32(answer.text),
          flags,
        }) + '\n', { mode: 0o600 })
        chmodSync(dirname(cfg.guardAuditPath), 0o700)
        chmodSync(cfg.guardAuditPath, 0o600)
      } catch (error) {
        ctx.logger?.warn?.(`twinwake: guard audit write failed: ${error?.message || error}`)
      }
    })
  }

  // ── 只读自检（含性能与分层统计，不暴露宿主机完整绝对路径） ───────────
  ctx.inject(['webServer'], (wctx) => {
    const route = {
      kind: 'prefix',
      path: '/mnemonic',
      handler: async (req, res) => {
        if (req.url?.startsWith('/mnemonic/health')) {
          const toolCount = store.records.filter((r) => r.source?.kind === 'tool').length
          const body = JSON.stringify({
            total: store.records.length,
            toolCount,
            autoCount: store.records.length - toolCount,
            indexedCount,
            maxRecords: cfg.maxRecords,
            avgQueryMs: queryCount ? Math.round((totalQueryMs / queryCount) * 100) / 100 : 0,
            newest: store.records.at(-1)?.createdAt || null,
            todayAdded: store.records.filter((r) => now() - (r.createdAt || 0) < DAY).length,
          })
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(body)
          return true
        }
        return false
      },
    }
    wctx.effect(() => wctx.webServer.register(route), 'twinwake: health route')
  })

  const flushTimer = setInterval(() => { try { store.flush() } catch (_err) { console.error('[twinwake]', _err?.message || _err) } }, 30000)
  flushTimer.unref?.()

  return () => {
    try { clearInterval(flushTimer); store.flush() } catch (_err) { console.error('[twinwake]', _err?.message || _err) }
    ctx.logger?.info?.('twinwake unloaded')
  }
}

function now() {
  return Date.now()
}

async function memoryMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'plugin:twinwake', form: 'recall' },
  }
}

function lastAssistantMessage(session, turn) {
  try {
    if (!session || typeof session.snapshotEvents !== 'function') return null
    const events = session.snapshotEvents() || []
    let terminal = null
    for (const event of events) {
      const type = event?.type || event?.kind
      if (type !== 'assistant/message' && type !== 'assistant/attempt') continue
      const payload = event.payload !== undefined ? event.payload : event.data
      if (payload?.turn !== turn) continue
      terminal = { type, event, payload }
    }
    if (terminal?.type !== 'assistant/message' || terminal.payload?.interrupted) return null
    const message = terminal.payload?.message ?? terminal.payload
    const text = messageText(message).trim()
    return text ? { text, seq: terminal.event.seq } : null
  } catch {
    return null
  }
}
