import { z } from 'zod'
import type { PluginBackendApi } from '@valley/plugin-sdk'
import { chatStore, type ChatStore } from './persistence/chatStore'
import { readJsonl } from './persistence/jsonl'
import type { StoredTrajectoryRecord } from '../trajectory/types'
import { t } from './runtime'

export interface AssistantBudgetConfig {
  monthlyCostUsd?: number
  monthlyTokens?: number
  behavior: 'warn' | 'pause'
  resetAt?: number
}

export interface AssistantUsageBucket {
  period: string
  inputTokens: number
  outputTokens: number
  calls: number
  estimatedCostUsd: number
}

export interface AssistantModelUsage {
  provider: string
  model: string
  inputTokens: number
  outputTokens: number
  calls: number
  estimatedCostUsd: number
  /** No price is known for this model; it is counted at `UNPRICED_RATE`. */
  unpriced?: boolean
}

export interface AssistantConversationUsageRow {
  conversationId: string
  title: string
  inputTokens: number
  outputTokens: number
  calls: number
  estimatedCostUsd: number
  updatedAt: number
}

export interface AssistantUsageSummary {
  month: { inputTokens: number; outputTokens: number; cachedInputTokens: number; calls: number; estimatedCostUsd: number }
  allTime: { inputTokens: number; outputTokens: number; cachedInputTokens: number; calls: number; estimatedCostUsd: number; since?: number }
  trend: { daily: AssistantUsageBucket[]; weekly: AssistantUsageBucket[]; monthly: AssistantUsageBucket[] }
  byModel: AssistantModelUsage[]
  byConversation: AssistantConversationUsageRow[]
  budget: AssistantBudgetConfig
  status: { exceeded: boolean; percentUsed?: number; reason?: string; behavior: 'warn' | 'pause' }
}

const budgetSchema = z.object({
  monthlyCostUsd: z.number().positive().finite().optional(),
  monthlyTokens: z.number().int().positive().finite().optional(),
  behavior: z.enum(['warn', 'pause']).default('warn'),
  resetAt: z.number().int().nonnegative().optional()
}).strict()

const DEFAULT_BUDGET: AssistantBudgetConfig = { behavior: 'warn' }
const budgetPath = (store: ChatStore): string => `${store.base}/budgets.json`

// Indicative USD per 1M tokens (input / output) strictly for local Assistant estimates.
const ESTIMATE_RATES: Array<{ match: RegExp; input: number; output: number }> = [
  { match: /claude.*opus/i, input: 15, output: 75 },
  { match: /claude.*sonnet/i, input: 3, output: 15 },
  { match: /claude.*haiku/i, input: 0.8, output: 4 },
  { match: /gpt-4o-mini|gpt-4\.1-mini|gpt-5-mini/i, input: 0.4, output: 1.6 },
  { match: /gpt-4o|gpt-4\.1|gpt-5|o3|o4/i, input: 2.5, output: 10 },
  { match: /gemini.*flash/i, input: 0.15, output: 0.6 },
  { match: /gemini.*pro/i, input: 1.25, output: 5 },
  { match: /deepseek/i, input: 0.27, output: 1.1 },
  { match: /kimi|moonshot/i, input: 0.6, output: 2.5 },
  { match: /grok/i, input: 3, output: 15 }
]

/** A model without a known price is never free: it counts at the rate of a large current model, and the Usage page says so. */
export const UNPRICED_RATE = { input: 3, output: 15 }

function estimateUsd(provider: string, model: string, inputTokens: number, outputTokens: number): { usd: number; unpriced: boolean } {
  if (provider === 'ollama' || provider === 'laya') return { usd: 0, unpriced: false }
  const known = ESTIMATE_RATES.find((entry) => entry.match.test(model)), rate = known ?? UNPRICED_RATE
  return { usd: (inputTokens * rate.input + outputTokens * rate.output) / 1_000_000, unpriced: !known }
}

/** What one recorded model call used and is estimated to cost. */
function callUsage(record: ModelCall) {
  const input = Math.max(0, record.inputTokens ?? 0), output = Math.max(0, record.outputTokens ?? 0), cached = Math.max(0, record.cachedInputTokens ?? 0)
  const provider = record.options?.provider ?? 'unknown', model = record.model ?? 'unknown'
  const { usd: cost, unpriced } = estimateUsd(provider, model, Math.max(0, input - cached) + cached * 0.1, output)
  return { at: record.startedAt ?? record.turnStartedAt ?? 0, input, output, cached, provider, model, cost, unpriced }
}

const monthStartOf = (now: Date): number => new Date(now.getFullYear(), now.getMonth(), 1).getTime()

/** The cap a month's use has reached, in words, or undefined below both. */
function reachedCap(budget: AssistantBudgetConfig, used: { cost: number; tokens: number }): string | undefined {
  if (budget.monthlyCostUsd && used.cost >= budget.monthlyCostUsd) return t('assistant.utility.costCapReached', { value: budget.monthlyCostUsd.toFixed(2) })
  if (budget.monthlyTokens && used.tokens >= budget.monthlyTokens) return t('assistant.utility.tokenCapReached', { value: budget.monthlyTokens.toLocaleString('en-US') })
  return undefined
}

/**
 * Why no model call may start now: the cap that is reached while the budget is set to pause; undefined otherwise. Chats
 * untouched this month are not read. `running` is always counted, once `settle` has written the calls it already made.
 */
export async function budgetHold(store: ChatStore, running?: { conversationId: string; settle(): Promise<void> }): Promise<string | undefined> {
  const budget = await readAssistantBudget(store)
  if (budget.behavior !== 'pause' || (!budget.monthlyCostUsd && !budget.monthlyTokens)) return undefined
  await running?.settle()
  const since = Math.max(monthStartOf(new Date()), budget.resetAt ?? 0), used = { cost: 0, tokens: 0 }
  for (const chat of await store.list()) {
    if (chat.id !== running?.conversationId && (chat.updatedAt ?? since) < since) continue
    for (const record of await modelCalls(store, chat.id)) {
      const call = callUsage(record)
      if (call.at >= since) { used.cost += call.cost; used.tokens += call.input + call.output }
    }
  }
  return reachedCap(budget, used)
}

export async function readAssistantBudget(store: ChatStore): Promise<AssistantBudgetConfig> {
  try {
    return budgetSchema.parse(JSON.parse(await store.files.read(budgetPath(store)) ?? '{}'))
  } catch {
    return { ...DEFAULT_BUDGET }
  }
}

export async function writeAssistantBudget(store: ChatStore, patch: Partial<AssistantBudgetConfig>): Promise<AssistantBudgetConfig> {
  const current = await readAssistantBudget(store)
  const merged: AssistantBudgetConfig = {
    behavior: patch.behavior ?? current.behavior ?? 'warn',
    ...('monthlyCostUsd' in patch ? (patch.monthlyCostUsd ? { monthlyCostUsd: patch.monthlyCostUsd } : {}) : (current.monthlyCostUsd ? { monthlyCostUsd: current.monthlyCostUsd } : {})),
    ...('monthlyTokens' in patch ? (patch.monthlyTokens ? { monthlyTokens: patch.monthlyTokens } : {}) : (current.monthlyTokens ? { monthlyTokens: current.monthlyTokens } : {})),
    ...('resetAt' in patch ? (patch.resetAt ? { resetAt: patch.resetAt } : {}) : (current.resetAt ? { resetAt: current.resetAt } : {}))
  }
  const validated = budgetSchema.parse(merged)
  await store.files.write(budgetPath(store), JSON.stringify(validated, null, 2))
  return validated
}

type ModelCall = Pick<StoredTrajectoryRecord, 'startedAt' | 'turnStartedAt' | 'inputTokens' | 'outputTokens' | 'cachedInputTokens' | 'options' | 'model'>
interface ChatUsage { end: number; calls: Map<string, ModelCall> }

/**
 * The model calls in a chat's `trajectory.jsonl`, the latest line of a record winning. The few numbers of each call stay in
 * memory with the byte offset read so far, so a summary over every chat reads only the lines appended since the last one.
 */
async function modelCalls(store: ChatStore, conversationId: string): Promise<Iterable<ModelCall>> {
  return store.exclusive(`trajectory:${conversationId}`, async () => {
    const cache = store.cache.usage as Map<string, ChatUsage>, file = store.file(conversationId, 'trajectory.jsonl')
    let usage = cache.get(conversationId) ?? { end: 0, calls: new Map() }
    let read = await readJsonl<StoredTrajectoryRecord>(store.files, file, usage.end)
    // Shorter than what was read: the file was cleared and written again.
    if (read.end < usage.end) { usage = { end: 0, calls: new Map() }; read = await readJsonl<StoredTrajectoryRecord>(store.files, file) }
    for (const record of read.records) if (record?.id && record.kind === 'model') usage.calls.set(record.id, {
      startedAt: record.startedAt, turnStartedAt: record.turnStartedAt, inputTokens: record.inputTokens, outputTokens: record.outputTokens,
      cachedInputTokens: record.cachedInputTokens, options: record.options, model: record.model
    })
    usage.end = read.end
    cache.set(conversationId, usage)
    return usage.calls.values()
  })
}

function isoDay(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function isoMonth(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

function isoWeek(ts: number): string {
  const d = new Date(ts)
  const day = d.getDay() || 7
  d.setDate(d.getDate() - day + 1)
  return isoDay(d.getTime())
}

export async function readAssistantUsageSummary(store: ChatStore): Promise<AssistantUsageSummary> {
  const [budget, chats] = await Promise.all([readAssistantBudget(store), store.list()])
  const now = new Date()
  const monthStart = monthStartOf(now)
  const cutoff = budget.resetAt ?? 0

  const month = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, calls: 0, estimatedCostUsd: 0 }
  const allTime = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, calls: 0, estimatedCostUsd: 0, since: undefined as number | undefined }
  const dailyMap = new Map<string, AssistantUsageBucket>()
  const weeklyMap = new Map<string, AssistantUsageBucket>()
  const monthlyMap = new Map<string, AssistantUsageBucket>()
  const modelMap = new Map<string, AssistantModelUsage>()
  const chatMap = new Map<string, AssistantConversationUsageRow>()

  const bumpBucket = (map: Map<string, AssistantUsageBucket>, period: string, input: number, output: number, cost: number): void => {
    const existing = map.get(period) ?? { period, inputTokens: 0, outputTokens: 0, calls: 0, estimatedCostUsd: 0 }
    existing.inputTokens += input
    existing.outputTokens += output
    existing.calls += 1
    existing.estimatedCostUsd += cost
    map.set(period, existing)
  }

  for (const chat of chats) {
    for (const record of await modelCalls(store, chat.id)) {
      const { at: ts, input, output, cached, provider, model, cost, unpriced } = callUsage(record)
      if (!ts || ts < cutoff) continue

      allTime.inputTokens += input
      allTime.outputTokens += output
      allTime.cachedInputTokens += cached
      allTime.calls += 1
      allTime.estimatedCostUsd += cost
      if (allTime.since === undefined || ts < allTime.since) allTime.since = ts

      if (ts >= monthStart) {
        month.inputTokens += input
        month.outputTokens += output
        month.cachedInputTokens += cached
        month.calls += 1
        month.estimatedCostUsd += cost
      }

      bumpBucket(dailyMap, isoDay(ts), input, output, cost)
      bumpBucket(weeklyMap, isoWeek(ts), input, output, cost)
      bumpBucket(monthlyMap, isoMonth(ts), input, output, cost)

      const mKey = `${provider}:${model}`
      const m = modelMap.get(mKey) ?? { provider, model, inputTokens: 0, outputTokens: 0, calls: 0, estimatedCostUsd: 0, ...(unpriced ? { unpriced } : {}) }
      m.inputTokens += input
      m.outputTokens += output
      m.calls += 1
      m.estimatedCostUsd += cost
      modelMap.set(mKey, m)

      const c = chatMap.get(chat.id) ?? {
        conversationId: chat.id,
        title: chat.title || chat.id,
        inputTokens: 0,
        outputTokens: 0,
        calls: 0,
        estimatedCostUsd: 0,
        updatedAt: chat.updatedAt ?? ts
      }
      c.inputTokens += input
      c.outputTokens += output
      c.calls += 1
      c.estimatedCostUsd += cost
      if (ts > c.updatedAt) c.updatedAt = ts
      chatMap.set(chat.id, c)
    }
  }

  const monthTotalTokens = month.inputTokens + month.outputTokens
  const costRatio = budget.monthlyCostUsd ? month.estimatedCostUsd / budget.monthlyCostUsd : 0
  const tokenRatio = budget.monthlyTokens ? monthTotalTokens / budget.monthlyTokens : 0
  const maxRatio = Math.max(costRatio, tokenRatio)
  const reason = reachedCap(budget, { cost: month.estimatedCostUsd, tokens: monthTotalTokens })

  const sortBuckets = (map: Map<string, AssistantUsageBucket>, limit: number): AssistantUsageBucket[] =>
    [...map.values()].sort((a, b) => a.period.localeCompare(b.period)).slice(-limit)

  return {
    month,
    allTime,
    trend: {
      daily: sortBuckets(dailyMap, 14),
      weekly: sortBuckets(weeklyMap, 12),
      monthly: sortBuckets(monthlyMap, 12)
    },
    byModel: [...modelMap.values()].sort((a, b) => (b.inputTokens + b.outputTokens) - (a.inputTokens + a.outputTokens)),
    byConversation: [...chatMap.values()].sort((a, b) => (b.inputTokens + b.outputTokens) - (a.inputTokens + a.outputTokens)).slice(0, 20),
    budget,
    status: {
      exceeded: reason !== undefined,
      ...(budget.monthlyCostUsd || budget.monthlyTokens ? { percentUsed: Math.round(maxRatio * 100) } : {}),
      ...(reason ? { reason } : {}),
      behavior: budget.behavior
    }
  }
}

export function usageBudgetHandlers(root: string, api: Pick<PluginBackendApi, 'storage'>, store: () => ChatStore = () => chatStore(api, root)): Record<string, (input: unknown) => Promise<unknown>> {
  return {
    'usage.summary': () => readAssistantUsageSummary(store()),
    'usage.reset': async () => {
      await writeAssistantBudget(store(), { resetAt: Date.now() })
      return readAssistantUsageSummary(store())
    },
    'budget.get': () => readAssistantBudget(store()),
    'budget.set': async (input) => {
      const parsed = z.object({
        monthlyCostUsd: z.number().positive().finite().nullable().optional(),
        monthlyTokens: z.number().int().positive().finite().nullable().optional(),
        behavior: z.enum(['warn', 'pause']).optional()
      }).strict().parse(input ?? {})
      await writeAssistantBudget(store(), {
        ...(parsed.behavior !== undefined ? { behavior: parsed.behavior } : {}),
        ...(parsed.monthlyCostUsd !== undefined ? { monthlyCostUsd: parsed.monthlyCostUsd ?? undefined } : {}),
        ...(parsed.monthlyTokens !== undefined ? { monthlyTokens: parsed.monthlyTokens ?? undefined } : {})
      })
      return readAssistantUsageSummary(store())
    }
  }
}
