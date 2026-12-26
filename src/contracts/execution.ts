import type { AiChatThread, AiMessage, InboundAttachment } from '../types'
import type { ContextUsage } from './context'

export const sessionStates = ['IDLE', 'QUEUED', 'PREPARING', 'INFERRING', 'AWAITING_TOOLS', 'AWAITING_APPROVAL', 'EXECUTING_TOOLS', 'AWAITING_QUESTION', 'COMPACTING', 'INTERRUPTED', 'FAILED'] as const
export type SessionState = typeof sessionStates[number]
export interface QueuedTurn {
  /** A compaction of the conversation (the `compact now` operation): no user message, no model reply. */
  compact?: boolean
  /** What a compaction run's summary should keep in full (`/compact <focus>`). */
  compactFocus?: string
  admissionPending?: boolean
  targetReference?: string
  targetFallback?: 'sole-window'
  inputFingerprint?: string
  questionId?: string
  /** The option of the open question this turn answers by a button press. */
  answerOption?: number
  channelActor?: { senderId: string; topicId?: string; chatType?: import('./channel').MessageDestination['chatType'] }
  /** Set when the person typed it in Valley's composer; a command's or workflow's turn never carries it. */
  place?: 'valley'
  /** The open question only the person in Valley answers, sent beside it by someone else: it stays open and the model is told. */
  besideQuestion?: string
  callbackData?: string
  id: string
  conversationId: string
  text: string
  attachments: InboundAttachment[]
  createdAt: number
  priority: number
  editing: boolean
  /** The budget refused this turn before it did anything; it waits for Continue. Names the reply that said so. */
  refused?: string
}
export interface SessionSnapshot {
  currentTurn?: QueuedTurn
  conversationId: string
  revision: number
  state: SessionState
  runId: string | null
  streamingText: string
  queue: QueuedTurn[]
  paused: boolean
  error: string | null
  context: ContextUsage | null
  /** A model request that failed and is tried again: shown as the retry row while it waits; never saved. */
  retry?: RetryNotice
  thread?: AiChatThread
}
/** Attempt `attempt` of `max` retries of a model request starts at `until` (epoch ms). */
export interface RetryNotice { attempt: number; max: number; until: number; reason?: string }
export interface SessionEvent {
  id: string
  conversationId: string
  revision: number
  type: string
  createdAt: number
  payload: unknown
}
export interface TurnSubmission {
  compact?: boolean
  /** What a compaction run's summary should keep in full (`/compact <focus>`). */
  compactFocus?: string
  admissionPending?: boolean
  targetReference?: string
  targetFallback?: 'sole-window'
  inputFingerprint?: string
  questionId?: string
  /** The option of the open question this turn answers by a button press. */
  answerOption?: number
  channelActor?: { senderId: string; topicId?: string; chatType?: import('./channel').MessageDestination['chatType'] }
  /** Set when the person typed it in Valley's composer; a command's or workflow's turn never carries it. */
  place?: 'valley'
  besideQuestion?: string
  callbackData?: string
  id: string
  conversationId: string
  text: string
  attachments?: InboundAttachment[]
  thread?: AiChatThread
}
export interface TranscriptEvent {
  id: string
  conversationId: string
  message: AiMessage
}
