// Adapted from deepseek-harness packages/client/ui-chat/src/client/conversation-nodes/process-groups.ts @ce7073d (MIT, Copyright (c) 2026 DeepSeek): adjacent reasoning and tool rows form one group per process segment; replies, errors and inputs end a segment and stand outside it.
import type { AiMessage, AiToolCall } from '../types'
import type { ActivityStep } from '../ToolActivity'
import { toolDelivery, type SentFile } from '../delivery'
import { parseToolResult, toolCategory, type ProcessCategory } from './tools'

/** A tool call with what is known of it: its result message and the backend's activity record (state, output, children). */
export interface ToolRowData { kind: 'tool'; key: string; name: string; call?: AiToolCall; result?: AiMessage; step?: ActivityStep; runId?: string; children: ToolRowData[] }
/** The model's reasoning of one step. */
export interface ReasoningRowData { kind: 'reasoning'; key: string; text: string }
export type ProcessRow = ToolRowData | ReasoningRowData

/** Adjacent process rows of one turn; `closed` means the segment ended (a reply, error or input followed). */
export interface ProcessGroupData { kind: 'group'; key: string; rows: ProcessRow[]; closed: boolean }
/** A reply of the model, intermediate or final; `live` is the text still streaming. */
export interface ReplyData { kind: 'reply'; key: string; message: AiMessage; live?: boolean }
/** The failure that ended a turn. */
export interface ErrorData { kind: 'error'; key: string; message: AiMessage }
export type TurnBlock = ProcessGroupData | ReplyData | ErrorData

/** One exchange: the user's message (absent for a turn the assistant opened) and everything until the next one. */
export interface TurnData {
  kind: 'turn'
  key: string
  user?: AiMessage
  /** Position among the turns that start with a user message (`data-nav-turn`). */
  navIndex?: number
  blocks: TurnBlock[]
  startedAt?: number
  endedAt?: number
  running: boolean
  stopped: boolean
  failed: boolean
  /** The last assistant message: the reply or failure the turn's meta row (copy, Usage chip, time) belongs to. */
  end?: AiMessage
  /** All of the turn's reply text, for its copy button. */
  copyText: string
  /** Whether the turn has process rows the turn control can fold. */
  hasProcess: boolean
}

/** What the transcript's compaction marker shows of one compaction (the backend's `session.compactions` record). */
export interface CompactionMarker { id: string; reason: 'threshold' | 'manual'; startedAt: number; endedAt?: number; outcome?: 'completed' | 'failed' | 'cancelled'; contextBefore: number | null; contextAfter?: number | null; trimmed: number; summarized: number; summary?: string; error?: string }
export interface CompactionData { kind: 'compaction'; key: string; record: CompactionMarker }

export type TranscriptItem = TurnData | CompactionData

export interface TranscriptInput {
  messages: readonly AiMessage[]
  steps?: readonly ActivityStep[]
  compactions?: readonly CompactionMarker[]
  /** The open conversation has a run in flight (its last turn is live). */
  busy?: boolean
  /** The open conversation's last run was stopped by the user. */
  stopped?: boolean
  /** Text the model is writing right now. */
  streamingText?: string
  /** The turn the run works on; while its user message is not recorded yet (or the run has none, like a compaction), the
   *  transcript ends with a live turn of its own instead of reopening the previous one. */
  liveTurnId?: string
}

const TURN_STEP = 'turn'
const reasoningOf = (message: AiMessage): string => {
  const value = (message.continuation as { reasoningContent?: unknown } | undefined)?.reasoningContent
  return typeof value === 'string' ? value.trim() : ''
}
const shown = (message: AiMessage): string => (message.displayContent ?? message.content ?? '').trim()

/** A file the model sent into the channel chat is a message there, so it is one here too: the file, its caption and its delivery. */
function sentFile(call: AiToolCall, result: AiMessage | undefined, runId: string | undefined): AiMessage | undefined {
  if (call.name !== 'channel_send') return undefined
  const { deliveryKey, content } = (call.arguments ?? {}) as { deliveryKey?: unknown; content?: { type?: unknown; caption?: unknown } }
  const file = content?.type === 'attachment' ? (parseToolResult(result?.content)?.value as { file?: SentFile } | undefined)?.file : undefined
  if (!file?.path || !file.fileName) return undefined
  return { role: 'assistant', content: typeof content?.caption === 'string' ? content.caption : '', attachmentFiles: [file], ...(runId ? { channelDeliveryId: toolDelivery(runId, String(deliveryKey)) } : {}) }
}

/** Builds the turns of a conversation: user message, process groups, replies and errors, with timing and state. */
export function buildTranscript(input: TranscriptInput): TranscriptItem[] {
  const steps = input.steps ?? []
  const used = new Set<ActivityStep>()
  const turns: TurnData[] = []
  let current: { user?: AiMessage; messages: AiMessage[] } | undefined
  const segments: Array<{ user?: AiMessage; messages: AiMessage[] }> = []
  for (const message of input.messages) {
    if (message.role === 'system' || message.runtimeContext) continue
    if (message.role === 'user') { current = { user: message, messages: [] }; segments.push(current); continue }
    if (!current) { current = { messages: [] }; segments.push(current) }
    current.messages.push(message)
  }
  const last = segments.length - 1
  // The last turn is the live one unless the run names another turn its messages do not hold yet.
  const lastIsLive = Boolean(input.busy) && last >= 0 && (input.liveTurnId === undefined || segments[last].user?.id === input.liveTurnId || (!segments[last].user && segments.length === 1))
  let navIndex = 0
  segments.forEach((segment, index) => {
    const live = index === last && lastIsLive
    turns.push(buildTurn(segment, steps, used, live, index === last && Boolean(input.stopped) && !input.busy, live ? input.streamingText : undefined, segment.user ? navIndex++ : undefined, index))
  })
  if (input.busy && !lastIsLive) turns.push(buildTurn({ messages: [] }, steps, used, true, false, input.streamingText, undefined, segments.length))
  return placeCompactions(turns, input.compactions ?? [])
}

function buildTurn(segment: { user?: AiMessage; messages: AiMessage[] }, steps: readonly ActivityStep[], used: Set<ActivityStep>, running: boolean, stoppedNow: boolean, streamingText: string | undefined, navIndex: number | undefined, index: number): TurnData {
  const key = segment.user?.id ?? `turn:${index}:${segment.user?.ts ?? segment.messages[0]?.ts ?? 0}`
  const blocks: TurnBlock[] = []
  let pending: ProcessRow[] = []
  let groups = 0
  const flush = (): void => {
    if (!pending.length) return
    blocks.push({ kind: 'group', key: `${key}:g${groups++}`, rows: pending, closed: true })
    pending = []
  }
  const runIds = new Set(segment.messages.map(message => message.activityRunId).filter((id): id is string => Boolean(id)))
  const stepFor = (callId: string | undefined, runId: string | undefined): ActivityStep | undefined => callId === undefined ? undefined : steps.find(step => !used.has(step) && step.callId === callId && (!runId || step.runId === runId))
  const children = (row: ToolRowData): ToolRowData[] => {
    if (!row.step) return []
    const step = row.step
    return steps.filter(child => child !== step && !used.has(child) && child.runId === step.runId && child.parentCallId === step.callId).map(child => {
      used.add(child)
      const nested: ToolRowData = { kind: 'tool', key: `${child.runId}:${child.callId}`, name: child.name, step: child, runId: child.runId, children: [] }
      nested.children = children(nested)
      return nested
    })
  }
  const messages = segment.messages
  for (let at = 0; at < messages.length; at++) {
    const message = messages[at]
    if (message.role === 'assistant') {
      const reasoning = reasoningOf(message)
      if (reasoning) pending.push({ kind: 'reasoning', key: `${message.id ?? `${key}:m${at}`}:reasoning`, text: reasoning })
      if (message.failure) { flush(); blocks.push({ kind: 'error', key: message.id ?? `${key}:e${at}`, message }); continue }
      if (shown(message) || message.question) { flush(); blocks.push({ kind: 'reply', key: message.id ?? `${key}:r${at}`, message }) }
      for (const call of message.toolCalls ?? []) {
        const result = messages.slice(at + 1).find(next => next.role === 'tool' && next.toolCallId === call.id)
        const step = stepFor(call.id, message.activityRunId)
        if (step) used.add(step)
        const row: ToolRowData = { kind: 'tool', key: `${message.activityRunId ?? key}:${call.id}`, name: call.name, call, result, step, runId: message.activityRunId, children: [] }
        row.children = children(row)
        pending.push(row)
        const sent = sentFile(call, result, message.activityRunId)
        if (sent) { flush(); blocks.push({ kind: 'reply', key: `${row.key}:file`, message: { ...sent, ts: result?.ts } }) }
      }
    } else if (message.role === 'tool') {
      const answered = messages.slice(0, at).some(previous => previous.toolCalls?.some(call => call.id === message.toolCallId))
      if (answered) continue
      const step = stepFor(message.toolCallId, message.activityRunId)
      if (step) used.add(step)
      const row: ToolRowData = { kind: 'tool', key: message.id ?? `${key}:t${at}`, name: message.name ?? step?.name ?? 'tool', result: message, step, runId: message.activityRunId, children: [] }
      row.children = children(row)
      pending.push(row)
    }
  }
  // Backend activity of this turn that no call names (a failed turn root aside): shown with the turn's last process rows.
  for (const step of steps) {
    if (used.has(step) || !runIds.has(step.runId)) continue
    if (step.name === TURN_STEP && !step.parentCallId) continue
    if (step.parentCallId && steps.some(parent => parent.runId === step.runId && parent.callId === step.parentCallId)) continue
    used.add(step)
    const row: ToolRowData = { kind: 'tool', key: `${step.runId}:${step.callId}`, name: step.name, step, runId: step.runId, children: [] }
    row.children = children(row)
    pending.push(row)
  }
  if (streamingText) {
    flush()
    blocks.push({ kind: 'reply', key: `${key}:live`, message: { role: 'assistant', content: streamingText }, live: true })
  }
  if (pending.length) { blocks.push({ kind: 'group', key: `${key}:g${groups++}`, rows: pending, closed: !running }); pending = [] }

  const roots = steps.filter(step => step.name === TURN_STEP && !step.parentCallId && runIds.has(step.runId))
  const times = [segment.user?.ts, ...messages.map(message => message.ts)].filter((time): time is number => time != null && Number.isFinite(time))
  const startedAt = roots.length ? Math.min(...roots.map(step => step.startedAt)) : segment.user?.ts ?? times[0]
  const finished = roots.filter(step => step.state !== 'running' && step.state !== 'approval')
  const endedAt = running ? undefined : finished.length ? Math.max(...finished.map(step => step.timestamp)) : times.length ? Math.max(...times) : undefined
  const replies = blocks.filter((block): block is ReplyData => block.kind === 'reply' && !block.live)
  const end = [...messages].reverse().find(message => message.role === 'assistant' && (shown(message) || message.failure || message.question))
  return {
    kind: 'turn', key, user: segment.user, navIndex, blocks, startedAt, endedAt, running,
    stopped: !running && (Boolean(segment.user?.stopped) || messages.some(message => message.stopped) || stoppedNow),
    failed: blocks.some(block => block.kind === 'error'),
    end, copyText: replies.map(reply => shown(reply.message)).filter(Boolean).join('\n\n'),
    hasProcess: blocks.some(block => block.kind === 'group')
  }
}

/** Each compaction stands between the turns it happened between, by time. */
function placeCompactions(turns: TurnData[], compactions: readonly CompactionMarker[]): TranscriptItem[] {
  if (!compactions.length) return turns
  const items: TranscriptItem[] = []
  const pending = [...compactions].sort((a, b) => a.startedAt - b.startedAt)
  for (const turn of turns) {
    const start = turn.user?.ts ?? turn.startedAt
    while (pending.length && start !== undefined && pending[0].startedAt < start) { const record = pending.shift()!; items.push({ kind: 'compaction', key: `compaction:${record.id}`, record }) }
    items.push(turn)
  }
  for (const record of pending) items.push({ kind: 'compaction', key: `compaction:${record.id}`, record })
  return items
}

/**
 * Categories of a group's calls, most frequent first (ties keep their first appearance); a group of reasoning only has none
 * and reads "Thought it through". Nested activity (a Guard approval inside a command) belongs to its call, not to the title.
 */
export function groupCategories(rows: readonly ProcessRow[]): Array<{ category: ProcessCategory; count: number }> {
  const counts = new Map<ProcessCategory, number>()
  for (const row of rows) if (row.kind === 'tool') { const category = toolCategory(row.name); counts.set(category, (counts.get(category) ?? 0) + 1) }
  return [...counts].map(([category, count]) => ({ category, count })).sort((a, b) => b.count - a.count)
}

/** Whether a tool row is still running: its activity says so, or it has no result while its turn runs. */
export function toolRunning(row: ToolRowData, turnRunning: boolean): boolean {
  if (row.step) return row.step.state === 'running' || row.step.state === 'approval'
  return turnRunning && !row.result
}

/** The live row of a running group: its newest running tool, else nothing (the group is thinking). */
export function liveRow(group: ProcessGroupData, turnRunning: boolean): ToolRowData | undefined {
  if (!turnRunning || group.closed) return undefined
  for (let index = group.rows.length - 1; index >= 0; index--) {
    const row = group.rows[index]
    if (row.kind === 'tool' && toolRunning(row, true)) return row
  }
  return undefined
}

/** The messages find-in-chat searches, in reading order: user messages and replies, never tool output or errors. */
export function searchableMessages(items: readonly TranscriptItem[]): AiMessage[] {
  const out: AiMessage[] = []
  for (const item of items) {
    if (item.kind !== 'turn') continue
    if (item.user) out.push(item.user)
    for (const block of item.blocks) if (block.kind === 'reply' && !block.live) out.push(block.message)
  }
  return out
}
