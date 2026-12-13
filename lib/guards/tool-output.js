// lib/guards/tool-output.js
// Real middle-truncation of oversized tool results via tools/post-execute (#192).

import { smartMiddleTruncate } from '../truncation.js'

/**
 * Replaces oversized text blocks of an accepted tool outcome with a truncated copy.
 * Keeps head and tail lines so diagnostics survive; other block types are untouched.
 *
 * @param {import('@deepseek-ai/dsh-tools').PostToolDecision | null} decision
 * @param {number} maxTokens
 * @returns {{ decision: any, savedTokens: number }}
 */
export function truncateAcceptedDecision(decision, maxTokens) {
  if (!decision || decision.kind !== 'accept' || !Array.isArray(decision.content)) {
    return { decision, savedTokens: 0 }
  }
  let savedTokens = 0
  const content = decision.content.map((block) => {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') return block
    const result = smartMiddleTruncate(block.text, { maxTokens })
    if (!result.truncated) return block
    savedTokens += Number(result.savedTokens) || 0
    return { ...block, text: result.text }
  })
  if (savedTokens <= 0) return { decision, savedTokens: 0 }
  return { decision: { ...decision, content }, savedTokens }
}

/**
 * Installs the tools/post-execute truncation policy.
 *
 * @param {any} ctx
 * @param {{ getConfig?: () => any, logger?: any }} [options]
 * @returns {null | (() => void)}
 */
export function installToolOutputTruncation(ctx, options = {}) {
  const { getConfig, logger } = options
  if (!ctx || typeof ctx.on !== 'function') return null

  const handler = async (exec, result, next) => {
    const decision = typeof next === 'function' ? await next() : null
    const cfg = (typeof getConfig === 'function' ? getConfig() : null) || {}
    if (cfg.smartTruncation === false) return decision

    const maxTokens = Math.max(100, Number(cfg.truncationMaxTokens) || 10000)
    const { decision: nextDecision, savedTokens } = truncateAcceptedDecision(decision, maxTokens)
    if (savedTokens > 0 && logger && typeof logger.debug === 'function') {
      logger.debug('[dsh-cost-meter] middle-truncated tool output, saved ~' + savedTokens + ' tokens')
    }
    return nextDecision
  }

  try {
    const off = ctx.on('tools/post-execute', handler)
    return typeof off === 'function' ? off : null
  } catch (err) {
    if (logger && typeof logger.debug === 'function') {
      logger.debug('[dsh-cost-meter] tools/post-execute hook unavailable: ' + (err && err.message || err))
    }
    return null
  }
}
