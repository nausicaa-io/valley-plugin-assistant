export type TrajectoryKind = 'user' | 'context' | 'model' | 'tool'
export type TrajectoryState = 'running' | 'completed' | 'failed' | 'cancelled'
export type TrajectoryContextSource = 'instructions' | 'memory' | 'attachment' | 'answer'

/** One step of a conversation. Measurements the host did not take or the provider did not report stay undefined. */
export interface TrajectoryRecord {
  id: string
  conversationId: string
  /** The run that produced this record; derived records use the user message they follow. */
  turnId: string
  turnStartedAt: number
  /** Order inside the turn. */
  position: number
  kind: TrajectoryKind
  state: TrajectoryState
  /** Bounded one-line preview. */
  text: string
  /** Rebuilt from stored messages of a conversation recorded before trajectories existed. */
  derived?: boolean
  startedAt?: number
  firstTokenAt?: number
  completedAt?: number
  model?: string
  inputTokens?: number
  cachedInputTokens?: number
  cacheWriteTokens?: number
  outputTokens?: number
  reasoningTokens?: number
  /** Model record: the request options sent with it. */
  options?: TrajectoryRequestOptions
  /** Model record: the tool definitions the model could see, as ids into the schema dataset. */
  schemaIds?: string[]
  /** Model record: the tool calls it requested. */
  callIds?: string[]
  /** Tool record: its call id and the model record that requested it. */
  callId?: string
  modelRecordId?: string
  toolName?: string
  /** Tool record: the definition the model saw when it made the call. */
  schemaId?: string
  argumentsPreview?: string
  resultPreview?: string
  /** User record: attachment count and the message id the chat renders. */
  attachments?: number
  messageId?: string
  source?: TrajectoryContextSource
}

export interface TrajectoryRequestOptions {
  provider?: string
  reasoningEffort?: string
  temperature?: number
  maxTokens?: number
  tools?: number
}

/** One model-visible tool definition, stored once per conversation and content. */
export interface TrajectoryToolSchema {
  id: string
  conversationId: string
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface TrajectoryDetail {
  input?: string
  output?: string
  reasoning?: string
  /** Tool record: its definition as JSON text, when it was recorded. */
  schema?: string
  /** Model record: names of the tools it could call, when they were recorded. */
  tools?: string[]
  truncated?: boolean
  /** Full length in characters of the input and output before any shortening. */
  inputChars?: number
  outputChars?: number
  /** A tool result stored whole in the chat's `outputs/` folder: its size in UTF-8 bytes and its realm-relative path. */
  outputBytes?: number
  outputPath?: string
  /** The stored output file is gone (removed outside Assistant); `output` is then absent. */
  outputMissing?: boolean
}

export interface StoredTrajectoryRecord extends TrajectoryRecord {
  detail?: TrajectoryDetail
  /** A tool result above the spill limit is kept once, in `outputs/<file>`: the record names it instead of copying it. */
  spill?: { file: string; bytes: number; chars: number }
  /** Model record: tokens estimated where the provider reported none. Only the budget counts them; nothing shows them as reported. */
  estimated?: { input?: number; output?: number }
}

export interface TrajectoryPage {
  records: TrajectoryRecord[]
  total: number
  nextOffset?: number
}

export interface TrajectoryTurnUsage {
  turnId: string
  userMessageId?: string
  steps: number
  inputTokens?: number
  cachedInputTokens?: number
  cacheWriteTokens?: number
  outputTokens?: number
  reasoningTokens?: number
  totalTokens?: number
  /** "provider/model" of the model steps, in first-use order. */
  routes?: string[]
}

/** Usage of one "provider/model" route over a conversation; a value no step recorded stays undefined. */
export interface TrajectoryModelUsage {
  route: string
  provider?: string
  model: string
  steps: number
  inputTokens?: number
  cachedInputTokens?: number
  cacheWriteTokens?: number
  outputTokens?: number
  reasoningTokens?: number
  totalTokens?: number
  llmMs?: number
  tokensPerSecond?: number
}

export interface TrajectoryToolUsage {
  name: string
  calls: number
  failures: number
  totalMs?: number
}

export interface TrajectoryLongestStep {
  id: string
  kind: 'model' | 'tool'
  name?: string
  ms: number
}

export interface ConversationStatistics {
  turns: number
  steps: number
  toolCalls?: number
  failedSteps?: number
  cancelledSteps?: number
  attachments?: number
  /** Visible user and assistant messages of the stored conversation. */
  messages?: number
  firstAt?: number
  lastAt?: number
  longestStep?: TrajectoryLongestStep
  /** Per route, most tokens first. */
  models?: TrajectoryModelUsage[]
  /** Per tool name, most calls first. */
  tools?: TrajectoryToolUsage[]
  inputTokens?: number
  cachedInputTokens?: number
  cacheWriteTokens?: number
  outputTokens?: number
  reasoningTokens?: number
  totalTokens?: number
  /** Cached input / input over the conversation, once a provider reported cached input. */
  cacheHitRatio?: number
  /** Output tokens per second of model decode time (first token to completion). */
  tokensPerSecond?: number
  /** Summed start-to-completion time of the timed model steps. */
  llmMs?: number
  /** Summed start-to-completion time of the timed tool steps. */
  toolMs?: number
  /** Mean start-to-first-token time over the model steps that recorded it. */
  averageTtftMs?: number
  turnUsage: TrajectoryTurnUsage[]
  /** User message id → total tokens of the turn it opened. */
  messageUsage: Record<string, number>
}

export const TRAJECTORY_CHANGED_EVENT = 'trajectory.changed'
export const PREVIEW_LIMIT = 240
export const DETAIL_LIMIT = 4000
export const DETAIL_TRANSPORT_LIMIT = 65536
export const PAGE_LIMIT = 2000
