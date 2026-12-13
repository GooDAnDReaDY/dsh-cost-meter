// lib/guards/agent-step.js
// Budget cap blocking and prompt-cache context capture on agent/pre-step (#192).

import { getBudgetStatus } from '../budget.js'

/**
 * Decides whether a new agent step must be rejected because a spend cap is reached.
 *
 * @param {any} cfg
 * @returns {{ blocked: boolean, scope?: 'daily' | 'monthly', status?: any }}
 */
export function evaluateBudgetGate(cfg, options = {}) {
  if (!cfg || cfg.budgetHardBlock !== true) return { blocked: false }
  const status = getBudgetStatus(cfg, options)
  if (!status || status.isBlocked !== true) return { blocked: false }
  return { blocked: true, scope: status.isDailyExceeded ? 'daily' : 'monthly', status }
}

/**
 * Installs the agent/pre-step policy: blocks new steps at the cap and records the
 * last prompt context for the cache keep-alive pinger.
 *
 * @param {any} ctx
 * @param {{ getConfig?: () => any, onContext?: (info: any) => void, logger?: any }} [options]
 * @returns {null | (() => void)}
 */
export function installAgentStepPolicy(ctx, options = {}) {
  const { getConfig, onContext, logger, getBudgetOptions } = options
  if (!ctx || typeof ctx.on !== 'function') return null

  const handler = async (payload, next) => {
    const advance = typeof next === 'function' ? next : () => ({ kind: 'enter' })
    const cfg = (typeof getConfig === 'function' ? getConfig() : null) || {}

    if (typeof onContext === 'function' && payload && Array.isArray(payload.messages) && payload.messages.length > 0) {
      try {
        onContext({ messages: payload.messages, agent: payload.agent, turn: payload.turn })
      } catch (err) {
        if (logger && typeof logger.debug === 'function') logger.debug('[dsh-cost-meter] context capture failed: ' + (err && err.message || err))
      }
    }

    let gate
    try {
      gate = evaluateBudgetGate(cfg, typeof getBudgetOptions === 'function' ? getBudgetOptions() : {})
    } catch (err) {
      if (logger && typeof logger.warn === 'function') logger.warn('[dsh-cost-meter] budget gate failed open: ' + (err && err.message || err))
      return advance()
    }

    if (gate.blocked) {
      if (logger && typeof logger.warn === 'function') {
        logger.warn('[dsh-cost-meter] ' + gate.scope + ' spend cap reached; blocking the next agent step (budgetHardBlock)')
      }
      return { kind: 'reject' }
    }
    return advance()
  }

  try {
    const off = ctx.on('agent/pre-step', handler)
    return typeof off === 'function' ? off : null
  } catch (err) {
    if (logger && typeof logger.debug === 'function') {
      logger.debug('[dsh-cost-meter] agent/pre-step hook unavailable: ' + (err && err.message || err))
    }
    return null
  }
}
