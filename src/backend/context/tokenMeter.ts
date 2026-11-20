import type { AiChatRequest } from '../../types'
import type { ContextBreakdown, ContextUsage } from '../../contracts/context'

const textTokens = (value: unknown): number => Math.ceil(new TextEncoder().encode(JSON.stringify(value) ?? '').byteLength / 3)
const sent = (messages: AiChatRequest['messages']) => messages.map(message => ({ ...message, attachments: message.attachments?.map(attachment => ({ mime: attachment.mime })) }))
const mediaTokens = (messages: AiChatRequest['messages']): number => messages.reduce((sum, message) => sum + (message.attachments?.length ?? 0) * 4096, 0)

export function estimateTokens(request: AiChatRequest): number {
  const { messages, tools } = request
  return textTokens({ tools, messages: sent(messages) }) + mediaTokens(messages)
}

/** Estimated share of each part of the request, with the same heuristic as the total. */
export function contextBreakdown(request: AiChatRequest): ContextBreakdown {
  const system = request.messages.filter(message => message.role === 'system'), rest = request.messages.filter(message => message.role !== 'system')
  return { systemTokens: system.length ? textTokens(sent(system)) : 0, toolsTokens: request.tools?.length ? textTokens(request.tools) : 0, messageTokens: (rest.length ? textTokens(sent(rest)) : 0) + mediaTokens(rest) }
}

export function contextUsage(request: AiChatRequest, capacity?: number | null, measured?: number): ContextUsage {
  const known = capacity && Number.isFinite(capacity) && capacity > 0 ? capacity : null
  const inputTokens = measured ?? estimateTokens(request)
  const reservedTokens = known === null ? null : Math.ceil(known * 0.2)
  const usable = known === null ? null : known - reservedTokens!
  return { inputTokens, capacity: known, reservedTokens, availableTokens: usable === null ? null : Math.max(0, usable - inputTokens), usedFraction: known === null ? null : Math.min(1, inputTokens / known), estimated: measured === undefined, model: request.model, compacting: false, breakdown: contextBreakdown(request) }
}
