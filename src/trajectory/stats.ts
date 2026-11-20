import type { ConversationStatistics, TrajectoryLongestStep, TrajectoryModelUsage, TrajectoryRecord, TrajectoryToolUsage, TrajectoryTurnUsage } from './types'

const known = (value: number | undefined): value is number => typeof value === 'number' && Number.isFinite(value)

function add(total: number | undefined, value: number | undefined): number | undefined {
  return known(value) ? (total ?? 0) + value : total
}

/** Input is the whole prompt (cached and cache-write tokens are parts of it) and output includes reasoning, so a step's total is input + output. */
export function recordTotal(record: Pick<TrajectoryRecord, 'inputTokens' | 'outputTokens'>): number | undefined {
  return known(record.inputTokens) || known(record.outputTokens) ? (record.inputTokens ?? 0) + (record.outputTokens ?? 0) : undefined
}

/** Prompt tokens neither read from nor written to the cache: input − cached input − cache write. */
export function uncachedInput(usage: { inputTokens?: number; cachedInputTokens?: number; cacheWriteTokens?: number }): number | undefined {
  return known(usage.inputTokens) ? Math.max(0, usage.inputTokens - (usage.cachedInputTokens ?? 0) - (usage.cacheWriteTokens ?? 0)) : undefined
}

/** Cached input / input, once cached input is reported. */
export function cacheHit(usage: { inputTokens?: number; cachedInputTokens?: number }): number | undefined {
  return known(usage.cachedInputTokens) && known(usage.inputTokens) && usage.inputTokens > 0 ? Math.min(1, usage.cachedInputTokens / usage.inputTokens) : undefined
}

function route(record: TrajectoryRecord): string | undefined {
  if (!record.model) return undefined
  return record.options?.provider ? `${record.options.provider}/${record.model}` : record.model
}

function elapsed(from: number | undefined, to: number | undefined): number | undefined {
  return known(from) && known(to) ? Math.max(0, to - from) : undefined
}

type Decode = { tokens: number; seconds: number }

function decode(record: TrajectoryRecord): Decode | undefined {
  if (!known(record.outputTokens) || !known(record.firstTokenAt) || !known(record.completedAt) || record.completedAt <= record.firstTokenAt) return undefined
  return { tokens: record.outputTokens, seconds: (record.completedAt - record.firstTokenAt) / 1000 }
}

const TOKEN_KEYS = ['inputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'outputTokens', 'reasoningTokens'] as const

/** Statistics of one conversation log. A value no record measured stays undefined. */
export function conversationStatistics(records: readonly TrajectoryRecord[]): ConversationStatistics {
  const turns = new Map<string, TrajectoryTurnUsage>()
  const models = new Map<string, TrajectoryModelUsage & { decoded: number; decodeSeconds: number }>()
  const tools = new Map<string, TrajectoryToolUsage>()
  const totals: Partial<Record<typeof TOKEN_KEYS[number] | 'totalTokens', number>> = {}
  let steps = 0, toolCalls = 0, failedSteps = 0, cancelledSteps = 0, attachments = 0, decodedTokens = 0, decodeSeconds = 0
  let llmMs: number | undefined, toolMs: number | undefined, ttftTotal = 0, ttftSteps = 0, firstAt: number | undefined, lastAt: number | undefined
  let longestStep: TrajectoryLongestStep | undefined
  for (const record of records) {
    let turn = turns.get(record.turnId)
    if (!turn) turns.set(record.turnId, turn = { turnId: record.turnId, steps: 0 })
    const start = record.startedAt, end = record.completedAt ?? record.startedAt
    if (known(start)) firstAt = firstAt === undefined ? start : Math.min(firstAt, start)
    if (known(end)) lastAt = lastAt === undefined ? end : Math.max(lastAt, end)
    if (record.kind === 'user') {
      if (record.messageId && !turn.userMessageId) turn.userMessageId = record.messageId
      attachments += record.attachments ?? 0
    }
    if (record.kind !== 'model' && record.kind !== 'tool') continue
    steps++; turn.steps++
    if (record.state === 'failed') failedSteps++
    if (record.state === 'cancelled') cancelledSteps++
    const duration = elapsed(record.startedAt, record.completedAt)
    if (known(duration) && (!longestStep || duration > longestStep.ms)) longestStep = { id: record.id, kind: record.kind, ms: duration, ...(record.kind === 'tool' ? (record.toolName ?? record.text ? { name: record.toolName ?? record.text } : {}) : record.model ? { name: record.model } : {}) }
    if (record.kind === 'tool') {
      toolCalls++
      toolMs = add(toolMs, duration)
      const name = record.toolName ?? (record.text || '?')
      const tool = tools.get(name) ?? { name, calls: 0, failures: 0 }
      tool.calls++
      if (record.state === 'failed') tool.failures++
      if (known(duration)) tool.totalMs = (tool.totalMs ?? 0) + duration
      tools.set(name, tool)
      continue
    }
    llmMs = add(llmMs, duration)
    const ttft = elapsed(record.startedAt, record.firstTokenAt)
    if (known(ttft)) { ttftTotal += ttft; ttftSteps++ }
    const path = route(record)
    if (path && !turn.routes?.includes(path)) turn.routes = [...turn.routes ?? [], path]
    const total = recordTotal(record)
    for (const key of TOKEN_KEYS) { totals[key] = add(totals[key], record[key]); turn[key] = add(turn[key], record[key]) }
    totals.totalTokens = add(totals.totalTokens, total); turn.totalTokens = add(turn.totalTokens, total)
    const decoded = decode(record)
    if (decoded) { decodedTokens += decoded.tokens; decodeSeconds += decoded.seconds }
    if (!path || !record.model) continue
    const usage = models.get(path) ?? { route: path, model: record.model, ...(record.options?.provider ? { provider: record.options.provider } : {}), steps: 0, decoded: 0, decodeSeconds: 0 }
    usage.steps++
    for (const key of TOKEN_KEYS) usage[key] = add(usage[key], record[key])
    usage.totalTokens = add(usage.totalTokens, total)
    usage.llmMs = add(usage.llmMs, duration)
    if (decoded) { usage.decoded += decoded.tokens; usage.decodeSeconds += decoded.seconds }
    models.set(path, usage)
  }
  const turnUsage = [...turns.values()].filter(turn => turn.userMessageId || turn.steps)
  const messageUsage: Record<string, number> = {}
  for (const turn of turnUsage) if (turn.userMessageId && known(turn.totalTokens)) messageUsage[turn.userMessageId] = turn.totalTokens
  const ratio = cacheHit(totals)
  const modelUsage = [...models.values()].map(({ decoded, decodeSeconds: seconds, ...usage }): TrajectoryModelUsage => {
    const value: TrajectoryModelUsage = { route: usage.route, model: usage.model, ...(usage.provider ? { provider: usage.provider } : {}), steps: usage.steps }
    for (const key of [...TOKEN_KEYS, 'totalTokens', 'llmMs'] as const) if (known(usage[key])) value[key] = usage[key]
    if (seconds > 0) value.tokensPerSecond = decoded / seconds
    return value
  }).sort((a, b) => (b.totalTokens ?? -1) - (a.totalTokens ?? -1) || b.steps - a.steps || a.route.localeCompare(b.route))
  const toolUsage = [...tools.values()].sort((a, b) => b.calls - a.calls || (b.totalMs ?? 0) - (a.totalMs ?? 0) || a.name.localeCompare(b.name))
  return {
    turns: turnUsage.length,
    steps,
    toolCalls,
    failedSteps,
    cancelledSteps,
    attachments,
    ...(known(firstAt) ? { firstAt } : {}),
    ...(known(lastAt) ? { lastAt } : {}),
    ...(longestStep ? { longestStep } : {}),
    models: modelUsage,
    tools: toolUsage,
    ...(known(totals.inputTokens) ? { inputTokens: totals.inputTokens } : {}),
    ...(known(totals.cachedInputTokens) ? { cachedInputTokens: totals.cachedInputTokens } : {}),
    ...(known(totals.cacheWriteTokens) ? { cacheWriteTokens: totals.cacheWriteTokens } : {}),
    ...(known(totals.outputTokens) ? { outputTokens: totals.outputTokens } : {}),
    ...(known(totals.reasoningTokens) ? { reasoningTokens: totals.reasoningTokens } : {}),
    ...(known(totals.totalTokens) ? { totalTokens: totals.totalTokens } : {}),
    ...(ratio !== undefined ? { cacheHitRatio: ratio } : {}),
    ...(decodeSeconds > 0 ? { tokensPerSecond: decodedTokens / decodeSeconds } : {}),
    ...(known(llmMs) ? { llmMs } : {}),
    ...(known(toolMs) ? { toolMs } : {}),
    ...(ttftSteps ? { averageTtftMs: ttftTotal / ttftSteps } : {}),
    turnUsage,
    messageUsage
  }
}

export interface TurnTotals {
  steps: number
  /** First start to last completion of the turn's records. */
  wallMs?: number
  llmMs?: number
  toolMs?: number
  totalTokens?: number
}

/** Totals of one turn from its records; unknown values stay undefined. */
export function turnTotals(records: readonly TrajectoryRecord[], turnId: string): TurnTotals {
  let steps = 0, first: number | undefined, last: number | undefined, llmMs: number | undefined, toolMs: number | undefined, totalTokens: number | undefined
  for (const record of records) {
    if (record.turnId !== turnId) continue
    if (known(record.startedAt)) first = first === undefined ? record.startedAt : Math.min(first, record.startedAt)
    const end = record.completedAt ?? record.startedAt
    if (known(end)) last = last === undefined ? end : Math.max(last, end)
    if (record.kind !== 'model' && record.kind !== 'tool') continue
    steps++
    const duration = elapsed(record.startedAt, record.completedAt)
    if (record.kind === 'tool') { toolMs = add(toolMs, duration); continue }
    llmMs = add(llmMs, duration)
    totalTokens = add(totalTokens, recordTotal(record))
  }
  const wallMs = elapsed(first, last)
  return { steps, ...(known(wallMs) && wallMs > 0 ? { wallMs } : {}), ...(known(llmMs) ? { llmMs } : {}), ...(known(toolMs) ? { toolMs } : {}), ...(known(totalTokens) ? { totalTokens } : {}) }
}

/** The whole usage of the turn an assistant message belongs to. */
export function messageTurnFor(stats: ConversationStatistics | undefined, messages: readonly { id?: string; role: string }[], index: number): TrajectoryTurnUsage | undefined {
  if (!stats) return undefined
  for (let at = index; at >= 0; at--) {
    const message = messages[at]
    if (message?.role === 'user') return message.id ? stats.turnUsage.find(turn => turn.userMessageId === message.id) : undefined
  }
  return undefined
}
