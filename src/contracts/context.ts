export interface ContextUsage {
  inputTokens: number
  capacity: number | null
  reservedTokens: number | null
  availableTokens: number | null
  usedFraction: number | null
  estimated: boolean
  model: string
  compacting: boolean
  /** Estimated tokens of the system prompt, the tool definitions and the messages of the request. */
  breakdown?: ContextBreakdown
}
export interface ContextBreakdown {
  systemTokens: number
  toolsTokens: number
  messageTokens: number
}
export interface ContextCheckpoint {
  id: string
  conversationId: string
  throughMessageId: string
  messageCount: number
  summary: string
  createdAt: number
}
