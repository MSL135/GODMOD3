/**
 * Security helpers shared by the completion routes.
 *
 * - resolveOpenRouterKey: picks the caller's OpenRouter key (header or body)
 *   or the server key, and refuses the server key to anonymous callers.
 * - isServerAllowedModel: model allowlist that applies when the server key pays.
 * - clampMaxTokens: per-tier ceiling for max_tokens.
 */

import type { Request } from 'express'
import type { TierConfig } from './tiers'
import { ULTRAPLINIAN_MODELS } from './ultraplinian'
import { ORCHESTRATOR_MODELS } from './consortium'

export type KeySource = 'caller' | 'server'

export type KeyResolution =
  | { ok: true; key: string; source: KeySource }
  | { ok: false; status: number; message: string; code: string }

/** OpenRouter keys look like `sk-or-v1-<hex>`. Keep the check loose but bounded. */
const OPENROUTER_KEY_RE = /^sk-or-[A-Za-z0-9_-]{8,256}$/

/**
 * Resolve which OpenRouter key pays for this request.
 *
 * Order: `X-OpenRouter-Key` header, then `openrouter_api_key` in the body,
 * then OPENROUTER_API_KEY on the server. The server key is never used for
 * anonymous callers (auth disabled), so an open deployment cannot spend it.
 */
export function resolveOpenRouterKey(req: Request, bodyKey: unknown): KeyResolution {
  const headerKey = req.headers['x-openrouter-key']
  const callerKey = (typeof headerKey === 'string' && headerKey) ? headerKey : bodyKey

  if (callerKey !== undefined && callerKey !== null && callerKey !== '') {
    if (typeof callerKey !== 'string' || !OPENROUTER_KEY_RE.test(callerKey.trim())) {
      return {
        ok: false,
        status: 400,
        code: 'invalid_api_key_format',
        message: 'openrouter_api_key must be a string in the format sk-or-...',
      }
    }
    return { ok: true, key: callerKey.trim(), source: 'caller' }
  }

  const serverKey = process.env.OPENROUTER_API_KEY || ''
  if (serverKey && !req.isAnonymous) {
    return { ok: true, key: serverKey, source: 'server' }
  }

  return {
    ok: false,
    status: 400,
    code: 'missing_api_key',
    message: serverKey
      ? 'This server only provides its OpenRouter key to authenticated callers. Pass your own key in the X-OpenRouter-Key header or openrouter_api_key.'
      : 'No OpenRouter API key available. Pass your own key in the X-OpenRouter-Key header or openrouter_api_key, or set OPENROUTER_API_KEY on the server.',
  }
}

const SERVER_ALLOWED_MODELS = new Set<string>([
  ...Object.values(ULTRAPLINIAN_MODELS).flat(),
  ...ORCHESTRATOR_MODELS,
  ...(process.env.SERVER_KEY_EXTRA_MODELS || '').split(',').map(m => m.trim()).filter(Boolean),
])

/** Models the server key may be spent on (ULTRAPLINIAN pool + orchestrators + SERVER_KEY_EXTRA_MODELS). */
export function isServerAllowedModel(model: string): boolean {
  return SERVER_ALLOWED_MODELS.has(model)
}

/** Clamp a caller-supplied max_tokens to [1, tier ceiling]; invalid values fall back to the default. */
export function clampMaxTokens(value: unknown, tierConfig: TierConfig | undefined, fallback = 4096): number {
  const ceiling = tierConfig?.maxTokens ?? 4096
  const n = typeof value === 'number' ? value : Number(value)
  const requested = Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
  return Math.min(requested, ceiling)
}
