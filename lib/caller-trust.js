// lib/caller-trust.js — caller trust gate for HTTP routes (#166, #197).
// Extracted from index.js to keep the entry module under its 320-line invariant.

export function isLoopback(value) {
  const a = value?.toLowerCase().replace(/^\[|\]$/g, '')
  return a === 'localhost' || a === 'localhost.' || a === '::1' || a?.startsWith('127.') === true || a?.startsWith('::ffff:127.') === true
}

export function getConnection(ctx) {
  try {
    const f = ctx?.reflect?.get
      ? (ctx.reflect.get('connection') || ctx?.connection)
      : (ctx?.get ? (ctx.get('connection') || ctx?.connection) : Reflect.get(ctx || {}, 'connection'))
    return f || (ctx?.root ? getConnection(ctx.root) : undefined)
  } catch {
    return undefined
  }
}

function checkHeaderUrl(headerVal, host, loopback) {
  if (!headerVal) return null
  try {
    const u = new URL(headerVal)
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      if (host && u.host.toLowerCase() === host.toLowerCase()) return true
      if (isLoopback(u.hostname) && loopback) return true
      return false
    }
    return loopback
  } catch {
    return false
  }
}

let degradedAuthWarned = false

/** @internal test hook: reset the one-time degraded-gate warning (#197). */
export function resetDegradedAuthWarning() {
  degradedAuthWarned = false
}

/** Which trust gate the loaded core exposes (#197). */
export function resolveAuthGate(conn) {
  if (!conn || typeof conn !== 'object') return 'none'
  if (typeof conn.requestRejection === 'function') return 'session'
  if (typeof conn.isTrustedRequest === 'function') return 'source'
  return 'none'
}

export function authGateStatus(ctx = null) {
  return resolveAuthGate(getConnection(ctx))
}

function warnDegradedAuth(ctx) {
  if (degradedAuthWarned) return
  degradedAuthWarned = true
  const line = '[dsh-cost-meter] connection service exposes no trust gate '
    + '(requestRejection/isTrustedRequest); remote callers stay rejected'
  try {
    if (ctx && ctx.logger && typeof ctx.logger.warn === 'function') ctx.logger.warn(line)
    else process.stderr.write(`${line}\n`)
  } catch (err) { if (err) { /* best-effort */ }
    // Diagnostics must never break authorization.
  }
}

export function isTrustedCaller(request, ctx = null) {
  if (!request) return false
  const conn = getConnection(ctx) || request?.connectionService || request?.connection
  const gate = resolveAuthGate(conn)
  if (gate === 'session') {
    try {
      if (conn.requestRejection(request) !== undefined) return false
    } catch {
      return false
    }
  } else if (gate === 'source') {
    try {
      if (conn.isTrustedRequest(request) !== true) return false
    } catch {
      return false
    }
  } else if (ctx && !conn) {
    warnDegradedAuth(ctx)
  }

  const remote = request.socket?.remoteAddress || request.connection?.remoteAddress
  const loopback = isLoopback(remote)
  if (ctx && gate === 'none' && !loopback) return false

  const site = request.headers?.['sec-fetch-site']
  if (site === 'cross-site' || site === 'same-site') return false

  const host = request.headers?.['host']
  const originResult = checkHeaderUrl(request.headers?.['origin'], host, loopback)
  if (originResult !== null) return originResult

  const refererResult = checkHeaderUrl(request.headers?.['referer'], host, loopback)
  if (refererResult !== null) return refererResult

  return loopback
}
