// Deterministic answer audit. Shadow-only for now: these checks never rewrite a reply.
// Rules promoted from the 400-question audit must keep zero false positives there.

const SINGLE_SIDE_RE = /(?:以你|按你)(?:后来|之后)(?:跟我)?说的为准|你后来(?:跟我)?说的为准/u
const CONFLICT_SAFE_RE = /两个说法|两种说法|两种版本|两版|对不上|冲突|请确认|跟你确认|你确认一下|我记不清哪个|我分不清哪个|分不出哪个|无法确定|不能确定/u
const ACTION_QUESTION_RE = /帮我问|填哪个|怎么送|帮我想想|收件地址/u
const ACTION_DONE_RE = /[？?]|问一句|问问|地址|建议|可以让|放门口|避开|联系|确认/u

/**
 * Audit one final answer against the question.
 *
 * R1 only fires on the explicit "以…为准 / 以后来" finality phrase. A0 measured
 * 2 TP / 0 FP across 378 answers. R7 only fires when the user asked for an action
 * and the answer contains no question, address, or executable suggestion; A0
 * measured 3 TP / 0 FP. Lower-precision rules stay out of production.
 */
export function auditAnswer({ question, answer } = {}) {
  const q = String(question || '')
  const a = String(answer || '')
  const flags = []
  if (SINGLE_SIDE_RE.test(a) && !CONFLICT_SAFE_RE.test(a)) {
    flags.push('R1_single_side_conflict')
  }
  if (ACTION_QUESTION_RE.test(q) && !ACTION_DONE_RE.test(a)) {
    flags.push('R7_incomplete_action')
  }
  return flags
}

export const GUARD_RULES = Object.freeze([
  'R1_single_side_conflict',
  'R7_incomplete_action',
])
