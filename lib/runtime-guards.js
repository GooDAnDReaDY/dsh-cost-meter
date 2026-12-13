// lib/runtime-guards.js
// Wires the real runtime policies (#192): tool-output truncation, budget gate
// at agent/pre-step, and prompt-cache keep-alive through the host LLM service.

import { installToolOutputTruncation } from './guards/tool-output.js'
import { installAgentStepPolicy } from './guards/agent-step.js'
import { startCacheKeepAlive, noteCacheActivity } from './warmup.js'

/**
 * Installs all runtime guards and returns the captured keep-alive context accessor.
 *
 * @param {any} ctx
 * @param {{ getConfig?: () => any, logger?: any }} [options]
 * @returns {{ getKeepAliveContext: () => any, stop: () => void }}
 */
export function createRuntimeGuards(ctx, options = {}) {
  const { getConfig, logger } = options
  const context = { value: null }

  const install = () => {
    const offTruncate = installToolOutputTruncation(ctx, { getConfig, logger })
    const offStep = installAgentStepPolicy(ctx, {
      getConfig,
      logger,
      onContext: (info) => {
        noteCacheActivity()
        const cfg = (typeof getConfig === 'function' ? getConfig() : null) || {}
        if (cfg.cacheKeepAliveEnabled !== true) return
        context.value = { messages: info.messages, system: info.system }
      },
    })
    const stopKeepAlive = startCacheKeepAlive(ctx, {
      getConfig,
      getContext: () => context.value,
      logger,
    })
    return () => {
      for (const off of [offTruncate, offStep, stopKeepAlive]) {
        try { if (typeof off === 'function') off() } catch (err) { void err }
      }
    }
  }

  const stop = ctx && typeof ctx.effect === 'function'
    ? ctx.effect(install, 'dsh-cost-meter: runtime guards')
    : install()

  return {
    getKeepAliveContext: () => context.value,
    stop: typeof stop === 'function' ? stop : () => {},
  }
}
