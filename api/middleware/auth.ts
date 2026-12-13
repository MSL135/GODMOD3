/**
 * API Key Authentication Middleware
 *
 * Research preview uses a simple bearer token scheme.
 * Keys are loaded from the GODMODE_API_KEYS environment variable
 * (comma-separated list) or a single GODMODE_API_KEY.
 *
 * If neither is set, auth is disabled for local dev only. In production
 * (NODE_ENV=production) the API then refuses every request unless
 * ALLOW_ANONYMOUS=true is set on purpose. Anonymous callers are bucketed by
 * IP and can never spend the server's OpenRouter key.
 *
 * Failed key attempts are limited per IP (AUTH_FAIL_LIMIT per 15 minutes,
 * default 20) to slow down key guessing.
 *
 * After authentication, the request is annotated with:
 *   - req.apiKeyId  — hashed key for rate-limit bucketing
 *   - req.tier      — resolved tier (free/pro/enterprise)
 *   - req.tierConfig — full tier configuration object
 */

import type { Request, Response, NextFunction } from 'express'
import { timingSafeEqual, createHash } from 'crypto'
import { resolveTier, getTierConfig } from '../lib/tiers'

function getValidKeys(): string[] | null {
  const multi = process.env.GODMODE_API_KEYS
  if (multi) {
    const keys = multi.split(',').map(k => k.trim()).filter(Boolean)
    if (keys.length > 0) return keys
  }
  const single = process.env.GODMODE_API_KEY
  if (single) {
    return [single.trim()]
  }
  return null // Auth disabled
}

/** Constant-time comparison of two strings (prevents timing attacks). */
function safeEqual(a: string, b: string): boolean {
  // Hash both inputs to fixed-length buffers so we never leak key length
  // via early return on length mismatch.
  const hashA = createHash('sha256').update(a).digest()
  const hashB = createHash('sha256').update(b).digest()
  return timingSafeEqual(hashA, hashB)
}

/** Hash a key for safe use as a rate-limit bucket identifier. */
function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16)
}

/** Anonymous access is allowed in dev, or in production only with ALLOW_ANONYMOUS=true. */
function anonymousAllowed(): boolean {
  return process.env.NODE_ENV !== 'production' || process.env.ALLOW_ANONYMOUS === 'true'
}

// H-1: Warn at startup if auth is disabled
if (!getValidKeys()) {
  console.warn(
    anonymousAllowed()
      ? '[godmode] WARNING: No API keys configured (GODMODE_API_KEYS / GODMODE_API_KEY). ' +
        'Anonymous access is ON (per-IP limits, server OpenRouter key disabled for anonymous callers).'
      : '[godmode] ERROR: No API keys configured and NODE_ENV=production. ' +
        'All authenticated routes will return 503. Set GODMODE_API_KEYS, or ALLOW_ANONYMOUS=true to opt in.',
  )
}

// ── Failed-auth limiter (per IP) ────────────────────────────────────
const AUTH_FAIL_WINDOW_MS = 15 * 60 * 1000
const AUTH_FAIL_LIMIT = parseInt(process.env.AUTH_FAIL_LIMIT || '20', 10)
const authFailures = new Map<string, number[]>()

setInterval(() => {
  const now = Date.now()
  for (const [ip, times] of authFailures) {
    const recent = times.filter(t => now - t < AUTH_FAIL_WINDOW_MS)
    if (recent.length === 0) authFailures.delete(ip)
    else authFailures.set(ip, recent)
  }
}, 5 * 60 * 1000).unref()

function clientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown'
}

function recentFailures(ip: string): number[] {
  const now = Date.now()
  const recent = (authFailures.get(ip) || []).filter(t => now - t < AUTH_FAIL_WINDOW_MS)
  authFailures.set(ip, recent)
  return recent
}

export function apiKeyAuth(req: Request, res: Response, next: NextFunction): void {
  const validKeys = getValidKeys()

  // No keys configured: fail closed in production unless explicitly opted in
  if (!validKeys) {
    if (!anonymousAllowed()) {
      res.status(503).json({
        error: 'API authentication is not configured on this server.',
      })
      return
    }
    // Anonymous (dev) mode: bucket per IP so one caller cannot exhaust everyone's quota
    req.apiKeyId = `anon:${hashKey(clientIp(req))}`
    req.isAnonymous = true
    const tier = resolveTier(null)
    req.tier = tier
    req.tierConfig = getTierConfig(tier)
    next()
    return
  }

  const ip = clientIp(req)
  if (recentFailures(ip).length >= AUTH_FAIL_LIMIT) {
    res.status(429).json({ error: 'Too many failed authentication attempts. Try again later.' })
    return
  }

  const authHeader = req.headers.authorization
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({
      error: 'Missing or invalid Authorization header. Use: Bearer <your-api-key>',
    })
    return
  }

  const key = authHeader.slice(7).trim()

  // C-1: Constant-time comparison to prevent timing attacks
  const match = validKeys.some(valid => safeEqual(key, valid))
  if (!match) {
    recentFailures(ip).push(Date.now())
    res.status(403).json({ error: 'Invalid API key' })
    return
  }

  // H-2: Hash the full key for rate-limit bucketing (never expose raw key material)
  req.apiKeyId = hashKey(key)

  // T-1: Resolve tier from raw key
  const tier = resolveTier(key)
  req.tier = tier
  req.tierConfig = getTierConfig(tier)

  next()
}
