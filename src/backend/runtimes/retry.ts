// Adapted from deepseek-harness packages/llm/llm/src/retry-policy.ts @ce7073d (MIT, Copyright (c) 2026 DeepSeek): bounded exponential backoff with symmetric jitter and a fixed set of transient failure codes.
import type { ValleyCancellation } from '@valley/plugin-sdk/valleyCancellation'

const INITIAL_DELAY_MS = 500
const MAX_DELAY_MS = 10_000
const JITTER_RATIO = 0.1
/** Core AI failure codes that mean "try again shortly" and never mean the request was understood and refused. */
const RETRYABLE_CODES = new Set(['PROVIDER_BUSY', 'RATE_LIMIT', 'RATE_LIMITED', 'SERVER', 'SERVER_ERROR', 'TIMEOUT', 'TRANSPORT', 'NETWORK'])

export function retryableModelFailure(error: unknown): boolean {
  const value = error as { code?: unknown; retryable?: unknown; transient?: unknown } | null
  if (!value || typeof value !== 'object') return false
  if (value.retryable === true || value.transient === true) return true
  return typeof value.code === 'string' && RETRYABLE_CODES.has(value.code)
}

/** The delay before retry number `attempt` (0-based): 500 ms doubling up to 10 s, ±10 %. */
export function retryDelay(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(MAX_DELAY_MS, INITIAL_DELAY_MS * 2 ** attempt)
  return Math.round(base * (1 - JITTER_RATIO + random() * 2 * JITTER_RATIO))
}

export function sleep(ms: number, cancellation: ValleyCancellation): Promise<void> {
  return new Promise((resolve, reject) => {
    if (cancellation.aborted) { reject(new Error('Model request cancelled')); return }
    const done = () => { cancellation.removeEventListener('abort', cancelled); resolve() }
    const cancelled = () => { clearTimeout(timer); reject(new Error('Model request cancelled')) }
    // valley-plugin: timeout of a retry backoff while its turn waits to retry; aborting the turn clears it
    const timer = setTimeout(done, ms)
    cancellation.addEventListener('abort', cancelled, { once: true })
  })
}
