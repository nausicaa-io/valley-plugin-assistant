import type { AiMessage } from '../types'
import { DETAIL_LIMIT, PREVIEW_LIMIT, type StoredTrajectoryRecord, type TrajectoryDetail, type TrajectoryRecord } from './types'

export function previewText(value: unknown, limit = PREVIEW_LIMIT): string {
  const text = (typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value) ?? '').replace(/\s+/g, ' ').trim()
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

export function clipDetail(value: unknown, limit = DETAIL_LIMIT): { text: string; truncated: boolean; length: number } {
  const text = typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value, null, 2) ?? ''
  return text.length > limit ? { text: text.slice(0, limit), truncated: true, length: text.length } : { text, truncated: false, length: text.length }
}

export function detailOf(parts: { input?: unknown; output?: unknown; reasoning?: unknown }, limit = DETAIL_LIMIT): TrajectoryDetail | undefined {
  const detail: TrajectoryDetail = {}
  for (const key of ['input', 'output', 'reasoning'] as const) {
    if (parts[key] === undefined || parts[key] === '') continue
    const clipped = clipDetail(parts[key], limit)
    detail[key] = clipped.text
    if (key !== 'reasoning') detail[`${key}Chars`] = clipped.length
    if (clipped.truncated) detail.truncated = true
  }
  return Object.keys(detail).length ? detail : undefined
}

function parsed(text: string): unknown {
  try { return JSON.parse(text) } catch { return undefined }
}

/** A tool result failed when the executor says so or the harness answered with an error line. */
export function toolResultFailed(result: string): boolean {
  if (/^Error:/.test(result.trim())) return true
  const value = parsed(result) as { success?: unknown } | undefined
  return Boolean(value && typeof value === 'object' && value.success === false)
}

/** The part of a tool result worth previewing: the executor's value or error message, otherwise the raw text. */
export function toolResultPreview(result: string): string {
  const value = parsed(result) as { success?: unknown; value?: unknown; error?: { message?: unknown } } | undefined
  if (value && typeof value === 'object' && value.success === true && 'value' in value) return previewText(value.value)
  if (value && typeof value === 'object' && value.success === false && typeof value.error?.message === 'string') return previewText(value.error.message)
  return previewText(result)
}

export function summaryOf(record: StoredTrajectoryRecord): TrajectoryRecord {
  const { detail: _detail, spill: _spill, estimated: _estimated, ...summary } = record
  return summary
}

export function compareRecords(a: TrajectoryRecord, b: TrajectoryRecord): number {
  return a.turnStartedAt - b.turnStartedAt || a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

function attachmentCount(message: AiMessage): number {
  return message.attachmentFiles?.length ?? message.attachmentIds?.length ?? message.attachments?.length ?? 0
}

/**
 * Rows for a conversation recorded before trajectories existed: role, text, tool calls and send time come from the stored
 * messages; durations and tokens were never measured and stay undefined.
 */
export function deriveFromMessages(conversationId: string, messages: readonly AiMessage[], withDetail = false): StoredTrajectoryRecord[] {
  const records: StoredTrajectoryRecord[] = []
  const results = new Map<string, AiMessage>()
  for (const message of messages) if (message.role === 'tool' && message.toolCallId) results.set(message.toolCallId, message)
  const consumed = new Set<AiMessage>()
  let turnId = `derived:${conversationId}:start`, turnStartedAt = messages.find(message => message.ts !== undefined)?.ts ?? 0, position = 0
  messages.forEach((message, index) => {
    if (message.role === 'system' || consumed.has(message)) return
    const base = (suffix: string) => ({ id: `${conversationId}:derived:${index}${suffix}`, conversationId, derived: true as const, ...(message.ts !== undefined ? { startedAt: message.ts } : {}) })
    if (message.role === 'user') {
      turnId = `derived:${conversationId}:${message.id ?? index}`
      turnStartedAt = message.ts ?? turnStartedAt
      position = 0
      const text = message.displayContent ?? message.content
      records.push({ ...base(''), turnId, turnStartedAt, position: position++, kind: 'user', state: 'completed', text: previewText(text), attachments: attachmentCount(message), ...(message.id ? { messageId: message.id } : {}), ...(withDetail ? { detail: detailOf({ input: text }, Number.MAX_SAFE_INTEGER) } : {}) })
      return
    }
    if (message.role === 'assistant') {
      const calls = message.toolCalls ?? []
      const modelId = base('').id
      records.push({ ...base(''), turnId, turnStartedAt, position: position++, kind: 'model', state: message.error ? 'failed' : 'completed', text: previewText(message.content), ...(calls.length ? { callIds: calls.map(call => call.id) } : {}), ...(withDetail ? { detail: detailOf({ output: message.content || (calls.length ? calls : undefined), reasoning: message.continuation?.reasoningContent }, Number.MAX_SAFE_INTEGER) } : {}) })
      calls.forEach((call, offset) => {
        const result = results.get(call.id)
        if (result) consumed.add(result)
        const content = result?.content
        records.push({ ...base(`:${offset}`), turnId, turnStartedAt, position: position++, kind: 'tool', state: content === undefined ? 'cancelled' : toolResultFailed(content) ? 'failed' : 'completed', text: call.name, toolName: call.name, callId: call.id, modelRecordId: modelId, argumentsPreview: previewText(call.arguments, 120), ...(content !== undefined ? { resultPreview: toolResultPreview(content) } : {}), ...(result?.ts !== undefined ? { startedAt: result.ts } : {}), ...(withDetail ? { detail: detailOf({ input: call.arguments, output: content }, Number.MAX_SAFE_INTEGER) } : {}) })
      })
      return
    }
    const content = message.content
    records.push({ ...base(''), turnId, turnStartedAt, position: position++, kind: 'tool', state: toolResultFailed(content) ? 'failed' : 'completed', text: message.name ?? '', ...(message.name ? { toolName: message.name } : {}), ...(message.toolCallId ? { callId: message.toolCallId } : {}), resultPreview: toolResultPreview(content), ...(withDetail ? { detail: detailOf({ output: content }, Number.MAX_SAFE_INTEGER) } : {}) })
  })
  return records
}

/**
 * Messages the recorded log does not cover: everything before the first recorded turn's user message, or, when that
 * message is gone, everything sent before the first recorded turn started.
 */
export function uncoveredMessages(messages: readonly AiMessage[], recorded: readonly TrajectoryRecord[]): AiMessage[] {
  if (!recorded.length) return [...messages]
  const first = recorded.reduce((earliest, record) => compareRecords(record, earliest) < 0 ? record : earliest)
  const opener = recorded.find(record => record.turnId === first.turnId && record.kind === 'user' && record.messageId)?.messageId
  let cut = opener ? messages.findIndex(message => message.id === opener) : -1
  if (cut < 0) cut = messages.findIndex(message => message.ts !== undefined && message.ts >= first.turnStartedAt)
  return messages.slice(0, cut < 0 ? messages.length : cut)
}

/** The conversation's complete log in display order: derived rows for older messages, then the recorded rows. */
export function mergeTrajectory(conversationId: string, recorded: readonly StoredTrajectoryRecord[], messages: readonly AiMessage[], withDetail = false): StoredTrajectoryRecord[] {
  const sorted = [...recorded].sort(compareRecords)
  return [...deriveFromMessages(conversationId, uncoveredMessages(messages, sorted), withDetail), ...sorted]
}
