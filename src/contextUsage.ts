import type { ModelRef } from './models'
import type { AssistantConfig } from './types'

export interface ContextWindowUsage {
  usedTokens: number
  windowTokens: number
  fraction: number
  percent: number
}

const known = (value: number | null | undefined): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0

/** Share of a model's context window a conversation uses, or null when either number is unknown (a provider's missing usage arrives as 0, so 0 counts as unknown). */
export function contextWindowUsage(usedTokens: number | null | undefined, windowTokens: number | null | undefined): ContextWindowUsage | null {
  if (!known(usedTokens) || !known(windowTokens)) return null
  const fraction = Math.min(1, usedTokens / windowTokens)
  return { usedTokens, windowTokens, fraction, percent: Math.round(fraction * 100) }
}

/** The context window declared for a model by its connection, falling back to its provider's model list, as the backend does. */
export function modelContextWindow(model: ModelRef | null | undefined, config: Pick<AssistantConfig, 'connections' | 'providers'> | null | undefined): number | null {
  if (!model || !config) return null
  const connection = config.connections.find(value => value.id === (model.connectionId ?? model.provider) && value.provider === model.provider)
  const declared = connection?.models.find(value => value.id === model.model)?.contextWindow
    ?? config.providers.find(value => value.provider === model.provider)?.models.find(value => value.id === model.model)?.contextWindow
  return known(declared) ? declared : null
}
