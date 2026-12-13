// dsh-cost-meter — Prompt cache keep-alive pre-warming scheduler (Issue #158)
// Extends prompt caching lifetime across pauses, saving up to 90% on long-context calls.

let lastCallTimestamp = 0
let lastWarmupTimestamp = 0
let totalPrewarmsCount = 0

export function recordCacheActivity(timestamp = Date.now()) {
  lastCallTimestamp = Number(timestamp) || Date.now()
  return lastCallTimestamp
}

export function resetCacheActivity() {
  lastCallTimestamp = 0
  lastWarmupTimestamp = 0
  totalPrewarmsCount = 0
}

export function getCacheTtlStatus(config = {}, options = {}) {
  const now = options.now || Date.now()
  const ttlMinutes = Math.max(1, Math.min(60, Number(config?.cacheTtlMinutes) || 10))
  const ttlMs = ttlMinutes * 60 * 1000
  const maxInactivityMinutes = Math.max(5, Math.min(180, Number(config?.cacheMaxInactivityMinutes) || 30))
  const maxInactivityMs = maxInactivityMinutes * 60 * 1000
  const enabled = Boolean(config?.cacheKeepAliveEnabled)

  const lastActivity = Math.max(lastCallTimestamp, lastWarmupTimestamp)
  const hasActivity = lastActivity > 0

  const elapsedMs = hasActivity ? (now - lastActivity) : Infinity
  const totalInactivityMs = lastCallTimestamp > 0 ? (now - lastCallTimestamp) : Infinity

  const remainingSeconds = hasActivity ? Math.max(0, Math.round((ttlMs - elapsedMs) / 1000)) : 0
  const isExpired = !hasActivity || remainingSeconds === 0
  const isExpiringSoon = !isExpired && remainingSeconds <= 60

  const withinMaxInactivity = totalInactivityMs <= maxInactivityMs
  const canKeepAlive = enabled && hasActivity && withinMaxInactivity && !isExpired

  return {
    enabled,
    ttlMinutes,
    lastCallTimestamp,
    lastWarmupTimestamp,
    remainingSeconds,
    isExpired,
    isExpiringSoon,
    canKeepAlive,
    prewarmsCount: totalPrewarmsCount,
    maxInactivityMinutes,
    isIdleTimedOut: totalInactivityMs > maxInactivityMs && lastCallTimestamp > 0,
  }
}

export function performCacheWarmup(config = {}, options = {}) {
  const now = options.now || Date.now()
  const status = getCacheTtlStatus(config, { ...options, now })

  if (status.isIdleTimedOut) {
    return {
      ok: false,
      status: 'idle_timeout',
      message: 'Keep-alive stopped due to inactivity exceeding ' + status.maxInactivityMinutes + ' minutes',
      ttlStatus: status,
    }
  }

  lastWarmupTimestamp = now
  totalPrewarmsCount++

  const ttlMinutes = status.ttlMinutes
  const ttlMs = ttlMinutes * 60 * 1000
  const expiresAt = now + ttlMs

  // Estimated financial savings based on prompt context (assuming 90% cache discount)
  const inputTokens = Math.max(1000, Number(options.currentTokens) || 8000)
  const inputRateUsd = Number(options.inputRatePer1M) || 0.14
  const estimatedSavingsUsd = Math.round((inputTokens / 1000000) * inputRateUsd * 0.9 * 10000) / 10000

  return {
    ok: true,
    status: 'prewarmed',
    warmedAt: now,
    expiresAt,
    prewarmsCount: totalPrewarmsCount,
    estimatedSavingsUsd,
    ttlStatus: getCacheTtlStatus(config, { ...options, now }),
  }
}

/**
 * Records a real model call so the TTL status stays truthful.
 *
 * @param {number} [at]
 */
/**
 * Resolves the host LLM service without touching `ctx.llm` directly: Cordis throws
 * for undeclared injections, so the service must be looked up through ctx.get.
 *
 * @param {any} ctx
 * @returns {any | null}
 */
function resolveLlmService(ctx) {
  if (!ctx) return null
  try {
    if (typeof ctx.get === 'function') {
      const llm = ctx.get('llm')
      if (llm) return llm
    }
  } catch (err) { void err }
  try {
    return ctx.llm || null
  } catch (err) {
    return null
  }
}

export function noteCacheActivity(at = Date.now()) {
  lastCallTimestamp = at
}

/**
 * Re-issues the last prompt prefix through the host LLM service to refresh the
 * provider-side prompt cache (#192). This costs input tokens and only runs when
 * a provider/model pair is configured.
 *
 * @param {any} ctx
 * @param {{ provider?: string, model?: string, messages?: any[], system?: string, maxTokens?: number, logger?: any }} info
 * @returns {Promise<{ ok: boolean, reason?: string, at?: number }>}
 */
export async function pingPromptCache(ctx, info = {}) {
  const { provider, model, messages, system, maxTokens = 8, logger } = info
  const llm = resolveLlmService(ctx)
  if (!llm || typeof llm.stream !== 'function') return { ok: false, reason: 'llm-unavailable' }
  if (!provider || !model) return { ok: false, reason: 'keep-alive-model-not-configured' }
  if (!Array.isArray(messages) || messages.length === 0) return { ok: false, reason: 'no-prompt-context' }
  try {
    const stream = llm.stream({ provider, model, ...(system ? { system } : {}), messages, maxTokens })
    let finish = null
    for await (const chunk of stream) {
      if (chunk && (chunk.type === 'finish' || chunk.type === 'error')) finish = chunk
    }
    const reason = finish && finish.type === 'finish' ? finish.reason : undefined
    if (reason && /(error|abort|fail)/i.test(String(reason))) {
      if (logger && typeof logger.debug === 'function') logger.debug('[dsh-cost-meter] cache keep-alive ping failed: ' + reason)
      return { ok: false, reason: String(reason) }
    }
    lastWarmupTimestamp = Date.now()
    totalPrewarmsCount += 1
    return { ok: true, at: lastWarmupTimestamp }
  } catch (err) {
    if (logger && typeof logger.debug === 'function') logger.debug('[dsh-cost-meter] cache keep-alive ping error: ' + (err && err.message || err))
    return { ok: false, reason: err && err.message || String(err) }
  }
}

/**
 * Starts the periodic cache keep-alive. A ping is sent only when the TTL status
 * says the cache is about to expire and a real prompt prefix was captured.
 *
 * @param {any} ctx
 * @param {{
 *   getConfig?: () => any,
 *   getContext?: () => any,
 *   logger?: any,
 *   tickMs?: number,
 *   now?: () => number,
 *   setTimer?: typeof setInterval,
 *   clearTimer?: typeof clearInterval,
 * }} [options]
 * @returns {() => void} stop function
 */
export function startCacheKeepAlive(ctx, options = {}) {
  const { getConfig, getContext, logger, tickMs = 30000, now = () => Date.now(), setTimer = setInterval, clearTimer = clearInterval } = options
  const noop = () => {}
  const llm = resolveLlmService(ctx)
  if (!llm || typeof llm.stream !== 'function') return noop

  let inFlight = false
  const tick = async () => {
    if (inFlight) return
    const cfg = (typeof getConfig === 'function' ? getConfig() : null) || {}
    if (cfg.cacheKeepAliveEnabled !== true) return
    const captured = typeof getContext === 'function' ? getContext() : null
    if (!captured || !Array.isArray(captured.messages) || captured.messages.length === 0) return

    const status = getCacheTtlStatus(cfg, { now: now() })
    if (!status.canKeepAlive) return
    const thresholdSeconds = Math.max(30, Math.floor((status.ttlMinutes * 60) / 3))
    if (status.remainingSeconds > thresholdSeconds) return

    inFlight = true
    try {
      await pingPromptCache(ctx, {
        provider: cfg.keepAliveProvider,
        model: cfg.keepAliveModel,
        messages: captured.messages,
        system: captured.system,
        logger,
      })
    } finally {
      inFlight = false
    }
  }

  const timer = setTimer(() => { void tick() }, tickMs)
  if (timer && typeof timer.unref === 'function') timer.unref()
  return () => { try { clearTimer(timer) } catch (err) { void err } }
}
