import type { AiChatRequest } from '../../types'
import type { ContextAnchor, ContextBreakdown, ContextUsage } from '../../contracts/context'
import { ATTACHMENT_TOKENS, BYTES_PER_TOKEN, OUTPUT_RESERVE_RATIO } from './limits'

export const textTokens = (value: unknown): number => Math.ceil(new TextEncoder().encode(JSON.stringify(value) ?? '').byteLength / BYTES_PER_TOKEN)
const sent = (messages: AiChatRequest['messages']) => messages.map(message => ({ ...message, attachments: message.attachments?.map(attachment => ({ mime: attachment.mime })) }))
const mediaTokens = (messages: AiChatRequest['messages']): number => messages.reduce((sum, message) => sum + (message.attachments?.length ?? 0) * ATTACHMENT_TOKENS, 0)

export function estimateTokens(request: Pick<AiChatRequest, 'messages' | 'tools'>): number {
  const { messages, tools } = request
  return textTokens({ tools, messages: sent(messages) }) + mediaTokens(messages)
}

/** Estimated share of each part of the request, with the same heuristic as the total. */
export function contextBreakdown(request: AiChatRequest): ContextBreakdown {
  const system = request.messages.filter(message => message.role === 'system'), rest = request.messages.filter(message => message.role !== 'system')
  return { systemTokens: system.length ? textTokens(sent(system)) : 0, toolsTokens: request.tools?.length ? textTokens(request.tools) : 0, messageTokens: (rest.length ? textTokens(sent(rest)) : 0) + mediaTokens(rest) }
}

/**
 * The context a request uses, metered after the last provider report: the provider's input tokens for its request scaled
 * by how much the estimate of this request differs from the estimate of that one. Without a report it is the estimate.
 */
export function meteredTokens(request: Pick<AiChatRequest, 'messages' | 'tools'>, anchor: ContextAnchor | null | undefined): { tokens: number; estimate: number } {
  const estimate = estimateTokens(request)
  if (!anchor || !(anchor.inputTokens > 0) || !(anchor.estimate > 0)) return { tokens: estimate, estimate }
  return { tokens: Math.round(estimate * anchor.inputTokens / anchor.estimate), estimate }
}

/**
 * The context usage the chip and the Usage tab show. `metered` is the provider-reported (`estimated: false`) or the
 * anchored prediction of the request's input tokens; without it the plain estimate is used.
 */
export function contextUsage(request: AiChatRequest, capacity?: number | null, metered?: number | { inputTokens: number; estimated: boolean }): ContextUsage {
  const known = capacity && Number.isFinite(capacity) && capacity > 0 ? capacity : null
  const value = typeof metered === 'number' ? { inputTokens: metered, estimated: false } : metered
  const inputTokens = value?.inputTokens ?? estimateTokens(request)
  const reservedTokens = known === null ? null : Math.ceil(known * OUTPUT_RESERVE_RATIO)
  const usable = known === null ? null : known - reservedTokens!
  return { inputTokens, capacity: known, reservedTokens, availableTokens: usable === null ? null : Math.max(0, usable - inputTokens), usedFraction: known === null ? null : Math.min(1, inputTokens / known), estimated: value ? value.estimated : true, model: request.model, compacting: false, breakdown: contextBreakdown(request) }
}
