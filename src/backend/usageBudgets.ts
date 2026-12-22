import { z } from 'zod'
import type { PluginBackendApi } from '@valley/plugin-sdk'
import type { DatasetRecord, DatasetValue } from '@valley/plugin-sdk/datasets'
import { boundedQuery } from './persistence/repositories'
import { listChats } from './threads'
import * as fs from './filesystem'
import { TRAJECTORY_DATASET, type StoredTrajectoryRecord } from '../trajectory/types'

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
const budgetPath = (root: string): string => `${root}/.valley/plugins/data/assistant/budgets.json`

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

function estimateUsd(provider: string, model: string, inputTokens: number, outputTokens: number): number {
  if (provider === 'ollama' || provider === 'laya') return 0
  const rate = ESTIMATE_RATES.find((entry) => entry.match.test(model))
  if (!rate) return 0
  return (inputTokens * rate.input + outputTokens * rate.output) / 1_000_000
}

export async function readAssistantBudget(root: string, api?: PluginBackendApi): Promise<AssistantBudgetConfig> {
  try {
    const raw = await fs.readFile(budgetPath(root), 'utf8', api)
    return budgetSchema.parse(JSON.parse(raw))
  } catch {
    return { ...DEFAULT_BUDGET }
  }
}

export async function writeAssistantBudget(root: string, patch: Partial<AssistantBudgetConfig>, api?: PluginBackendApi): Promise<AssistantBudgetConfig> {
  const current = await readAssistantBudget(root, api)
  const merged: AssistantBudgetConfig = {
    behavior: patch.behavior ?? current.behavior ?? 'warn',
    ...('monthlyCostUsd' in patch ? (patch.monthlyCostUsd ? { monthlyCostUsd: patch.monthlyCostUsd } : {}) : (current.monthlyCostUsd ? { monthlyCostUsd: current.monthlyCostUsd } : {})),
    ...('monthlyTokens' in patch ? (patch.monthlyTokens ? { monthlyTokens: patch.monthlyTokens } : {}) : (current.monthlyTokens ? { monthlyTokens: current.monthlyTokens } : {})),
    ...('resetAt' in patch ? (patch.resetAt ? { resetAt: patch.resetAt } : {}) : (current.resetAt ? { resetAt: current.resetAt } : {}))
  }
  const validated = budgetSchema.parse(merged)
  await fs.mkdir(`${root}/.valley/plugins/data/assistant`, { recursive: true }, api)
  await fs.writeFile(budgetPath(root), JSON.stringify(validated, null, 2), 'utf8', api)
  return validated
}

type TrajectoryRow = DatasetRecord & { id: string; conversationId: string; payload: DatasetValue }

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

export async function readAssistantUsageSummary(root: string, api: PluginBackendApi): Promise<AssistantUsageSummary> {
  const [budget, chats] = await Promise.all([readAssistantBudget(root, api), listChats(root, false, api).catch(() => [])])
  const chatTitles = new Map(chats.map((chat) => [chat.id, { title: chat.title, updatedAt: chat.updatedAt }]))
  const now = new Date()
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime()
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

  let cursor: string | undefined
  do {
    const page = await boundedQuery(api.data.dataset<TrajectoryRow>(TRAJECTORY_DATASET), { cursor, limit: 500 })
    for (const row of page.rows) {
      const record = row.payload as unknown as StoredTrajectoryRecord
      if (!record || record.kind !== 'model') continue
      const ts = record.startedAt ?? record.turnStartedAt ?? 0
      if (!ts || ts < cutoff) continue
      const input = Math.max(0, record.inputTokens ?? 0)
      const output = Math.max(0, record.outputTokens ?? 0)
      const cached = Math.max(0, record.cachedInputTokens ?? 0)
      const provider = record.options?.provider ?? 'unknown'
      const model = record.model ?? 'unknown'
      const cost = estimateUsd(provider, model, Math.max(0, input - cached) + cached * 0.1, output)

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
      const m = modelMap.get(mKey) ?? { provider, model, inputTokens: 0, outputTokens: 0, calls: 0, estimatedCostUsd: 0 }
      m.inputTokens += input
      m.outputTokens += output
      m.calls += 1
      m.estimatedCostUsd += cost
      modelMap.set(mKey, m)

      const cMeta = chatTitles.get(record.conversationId)
      const c = chatMap.get(record.conversationId) ?? {
        conversationId: record.conversationId,
        title: cMeta?.title || record.conversationId,
        inputTokens: 0,
        outputTokens: 0,
        calls: 0,
        estimatedCostUsd: 0,
        updatedAt: cMeta?.updatedAt ?? ts
      }
      c.inputTokens += input
      c.outputTokens += output
      c.calls += 1
      c.estimatedCostUsd += cost
      if (ts > c.updatedAt) c.updatedAt = ts
      chatMap.set(record.conversationId, c)
    }
    cursor = page.cursor
  } while (cursor)

  const monthTotalTokens = month.inputTokens + month.outputTokens
  const costRatio = budget.monthlyCostUsd ? month.estimatedCostUsd / budget.monthlyCostUsd : 0
  const tokenRatio = budget.monthlyTokens ? monthTotalTokens / budget.monthlyTokens : 0
  const maxRatio = Math.max(costRatio, tokenRatio)
  const exceeded = Boolean((budget.monthlyCostUsd && month.estimatedCostUsd >= budget.monthlyCostUsd) || (budget.monthlyTokens && monthTotalTokens >= budget.monthlyTokens))
  const reason = budget.monthlyCostUsd && month.estimatedCostUsd >= budget.monthlyCostUsd
    ? `Monthly estimated spend cap ($${budget.monthlyCostUsd.toFixed(2)}) reached.`
    : budget.monthlyTokens && monthTotalTokens >= budget.monthlyTokens
      ? `Monthly token cap (${budget.monthlyTokens.toLocaleString()}) reached.`
      : undefined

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
      exceeded,
      ...(budget.monthlyCostUsd || budget.monthlyTokens ? { percentUsed: Math.round(maxRatio * 100) } : {}),
      ...(reason ? { reason } : {}),
      behavior: budget.behavior
    }
  }
}

export function usageBudgetHandlers(root: string, api: PluginBackendApi): Record<string, (input: unknown) => Promise<unknown>> {
  return {
    'usage.summary': () => readAssistantUsageSummary(root, api),
    'usage.reset': async () => {
      await writeAssistantBudget(root, { resetAt: Date.now() }, api)
      return readAssistantUsageSummary(root, api)
    },
    'budget.get': () => readAssistantBudget(root, api),
    'budget.set': async (input) => {
      const parsed = z.object({
        monthlyCostUsd: z.number().positive().finite().nullable().optional(),
        monthlyTokens: z.number().int().positive().finite().nullable().optional(),
        behavior: z.enum(['warn', 'pause']).optional()
      }).strict().parse(input ?? {})
      await writeAssistantBudget(root, {
        ...(parsed.behavior !== undefined ? { behavior: parsed.behavior } : {}),
        ...(parsed.monthlyCostUsd !== undefined ? { monthlyCostUsd: parsed.monthlyCostUsd ?? undefined } : {}),
        ...(parsed.monthlyTokens !== undefined ? { monthlyTokens: parsed.monthlyTokens ?? undefined } : {})
      }, api)
      return readAssistantUsageSummary(root, api)
    }
  }
}
