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
/** The last provider report a conversation's context is metered from: its input tokens and the estimate of its request. */
export interface ContextAnchor {
  inputTokens: number
  estimate: number
}
export interface ContextBreakdown {
  systemTokens: number
  toolsTokens: number
  messageTokens: number
}
