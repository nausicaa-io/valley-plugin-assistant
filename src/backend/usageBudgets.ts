import { z } from 'zod'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import type { PluginBackendApi } from '@valley/plugin-sdk'
import { chatStore, type ChatStore } from './persistence/chatStore'
import { jsonLines, readJsonl } from './persistence/jsonl'
import { estimateTokens, textTokens } from './context/tokenMeter'
import type { StoredTrajectoryRecord } from '../trajectory/types'
import type { AiChatRequest } from '../types'
import { t } from './runtime'

export interface AssistantBudgetConfig {
  monthlyCostUsd?: number
  monthlyTokens?: number
  behavior: 'warn' | 'pause'
  resetAt?: number
  /** The settings file is damaged and no earlier value is known: the cap is unknown, so nothing may be spent. */
  unreadable?: true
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
  /** The provider reported no tokens for some of these calls; they are counted by estimate. */
  tokensEstimated?: boolean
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
})

const budgetPath = (store: ChatStore): string => `${store.base}/budgets.json`
/** The last budget written, used when `budgets.json` is damaged. */
const lastBudgetPath = (store: ChatStore): string => `${store.base}/budgets.last.json`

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

/** What one model call used: only numbers and the model, never a chat or its words. */
export interface ModelCall { id: string; at: number; provider: string; model: string; input: number; output: number; cached: number; /** Its tokens, or part of them, are an estimate: the provider reported none. */ estimated?: boolean }

/** A recorded call: the provider's own numbers, or the careful estimate where it reported none. */
function callOf(conversationId: string, record: StoredTrajectoryRecord): ModelCall {
  return {
    // Names the call without naming the chat: a channel chat's id holds a phone number.
    id: bytesToHex(sha256(new TextEncoder().encode(`${conversationId}\n${record.id}`))).slice(0, 32),
    at: record.startedAt ?? record.turnStartedAt ?? 0, provider: record.options?.provider ?? 'unknown', model: record.model ?? 'unknown',
    input: Math.max(0, record.inputTokens || record.estimated?.input || 0), output: Math.max(0, record.outputTokens || record.estimated?.output || 0), cached: Math.max(0, record.cachedInputTokens ?? 0),
    ...(!record.inputTokens && record.estimated?.input || !record.outputTokens && record.estimated?.output ? { estimated: true } : {})
  }
}
/** A request Valley or the provider refused, or one that was stopped before it went out: it used nothing and is no call, as in Valley's own count. */
const neverAnswered = (record: StoredTrajectoryRecord): boolean => (record.state === 'failed' || record.state === 'cancelled') && !record.inputTokens && !record.outputTokens && !record.estimated
const costOf = (call: ModelCall) => estimateUsd(call.provider, call.model, Math.max(0, call.input - call.cached) + call.cached * 0.1, call.output)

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
  if (budget.unreadable) return t('assistant.utility.budgetUnreadable')
  if (budget.behavior !== 'pause' || (!budget.monthlyCostUsd && !budget.monthlyTokens)) return undefined
  await running?.settle()
  const since = Math.max(monthStartOf(new Date()), budget.resetAt ?? 0), used = { cost: 0, tokens: 0 }, seen = new Set<string>()
  const add = (call: ModelCall) => {
    if (call.at < since || seen.has(call.id)) return
    seen.add(call.id); used.cost += costOf(call).usd; used.tokens += call.input + call.output
  }
  for (const chat of await store.list()) {
    if (chat.id !== running?.conversationId && (chat.updatedAt ?? since) < since) continue
    for (const call of await modelCalls(store, chat.id)) add(call)
  }
  // Read last: a chat deleted meanwhile has its calls here by now.
  for (const call of await keptCalls(store, since)) add(call)
  return reachedCap(budget, used)
}

export const isBudgetHold = (error: unknown): boolean => (error as { code?: string } | null)?.code === 'BUDGET_PAUSED'

/** Refuses a model call while the budget holds. Every call of the Assistant passes here first, a chat's or not. */
export async function holdForBudget(store: ChatStore, running?: Parameters<typeof budgetHold>[1]): Promise<void> {
  const reason = await budgetHold(store, running)
  if (reason) throw Object.assign(new Error(reason === t('assistant.utility.budgetUnreadable') ? t('assistant.failure.budgetUnreadable') : t('assistant.failure.budgetPaused', { reason })), { code: 'BUDGET_PAUSED' })
}

/**
 * The budget. A missing file is no budget. One that is there but damaged never means "no cap": the last budget written
 * counts, and without one the budget is `unreadable` and holds everything until it is set again.
 */
export async function readAssistantBudget(store: ChatStore): Promise<AssistantBudgetConfig> {
  const parsed = (text: string): AssistantBudgetConfig | undefined => { try { return budgetSchema.parse(JSON.parse(text)) } catch { return undefined } }
  const text = await store.files.read(budgetPath(store))
  if (text === null) return { behavior: 'warn' }
  return parsed(text) ?? parsed(await store.files.read(lastBudgetPath(store)) ?? '') ?? { behavior: 'pause', unreadable: true }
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
  for (const file of [budgetPath(store), lastBudgetPath(store)]) await store.files.write(file, JSON.stringify(validated, null, 2))
  return validated
}

interface ChatUsage { end: number; calls: Map<string, ModelCall> }

// `usage/<YYYY-MM>.jsonl` keeps the calls no chat holds: those of a chat that is cleared or deleted, copied there before its
// files go, and those made outside a chat. A call that is in a chat too (a deletion undone) counts once, by its id.
const LEDGER = 'usage:ledger'
interface LedgerMonth extends ChatUsage { unterminated: boolean }
const ledgerFile = (store: ChatStore, month: string): string => `${store.base}/usage/${month}.jsonl`

async function ledgerMonth(store: ChatStore, month: string): Promise<LedgerMonth> {
  const cache = store.cache.usage as Map<string, LedgerMonth>, key = `${LEDGER}:${month}`
  const usage = cache.get(key) ?? { end: 0, calls: new Map(), unterminated: false }
  const read = await readJsonl<ModelCall>(store.files, ledgerFile(store, month), usage.end)
  for (const call of read.records) if (call?.id) usage.calls.set(call.id, call)
  if (read.end > usage.end) { usage.end = read.end; usage.unterminated = read.unterminated }
  cache.set(key, usage)
  return usage
}

function keep(store: ChatStore, calls: Iterable<ModelCall>): Promise<void> {
  return store.exclusive(LEDGER, async () => {
    const months = new Map<string, ModelCall[]>()
    for (const call of calls) if (call.at) months.set(isoMonth(call.at), [...months.get(isoMonth(call.at)) ?? [], call])
    for (const [month, added] of months) {
      const known = await ledgerMonth(store, month), fresh = added.filter(call => !known.calls.has(call.id))
      if (fresh.length) await store.files.append(ledgerFile(store, month), (known.unterminated ? '\n' : '') + jsonLines(fresh))
    }
  })
}

/** Copies the chat's calls into the ledger; called before its trajectory is removed, so clearing a chat refunds nothing. */
export async function keepUsage(store: ChatStore, conversationId: string): Promise<void> { await keep(store, await modelCalls(store, conversationId)) }

/** Counts a model call that belongs to no turn. A failed write is reported and never costs the caller its result. */
export async function recordUsage(store: ChatStore, call: Omit<ModelCall, 'id' | 'at' | 'cached'> & { cached?: number }): Promise<void> {
  await keep(store, [{ id: crypto.randomUUID(), at: Date.now(), cached: 0, ...call }]).catch(error => console.warn('[assistant] the use of a model call was not saved', error))
}

/** The same for a request (a title, an image read, a request of a command): `written` is what the model sent, counted by estimate where the provider reported nothing. */
export function recordRequest(store: ChatStore, request: Pick<AiChatRequest, 'provider' | 'model' | 'messages' | 'tools'>, reported: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number }, written: { text?: string; toolCalls?: readonly unknown[] } = {}): Promise<void> {
  const output = [written.text, written.toolCalls?.length ? written.toolCalls : undefined].filter(Boolean)
  return recordUsage(store, { provider: request.provider, model: request.model, input: reported.inputTokens || estimateTokens(request), output: reported.outputTokens || (output.length ? textTokens(output) : 0), cached: reported.cachedInputTokens ?? 0, ...(!reported.inputTokens || !reported.outputTokens && output.length ? { estimated: true } : {}) })
}

function keptCalls(store: ChatStore, since: number): Promise<ModelCall[]> {
  return store.exclusive(LEDGER, async () => {
    const calls: ModelCall[] = []
    for (const entry of await store.files.list(`${store.base}/usage`)) {
      const month = /^(\d{4}-\d{2})\.jsonl$/.exec(entry.name)?.[1]
      if (month && (!since || month >= isoMonth(since))) calls.push(...(await ledgerMonth(store, month)).calls.values())
    }
    return calls
  })
}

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
    for (const record of read.records) if (record?.id && record.kind === 'model') {
      if (neverAnswered(record)) usage.calls.delete(record.id)
      else usage.calls.set(record.id, callOf(conversationId, record))
    }
    usage.end = read.end
    cache.set(conversationId, usage)
    return [...usage.calls.values()]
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

  const seen = new Set<string>()
  // The ledger comes last: a call a chat still holds counts under that chat.
  for (const chat of [...chats, undefined]) {
    for (const call of chat ? await modelCalls(store, chat.id) : await keptCalls(store, cutoff)) {
      const { at: ts, input, output, cached, provider, model } = call, { usd: cost, unpriced } = costOf(call)
      if (!ts || ts < cutoff || seen.has(call.id)) continue
      seen.add(call.id)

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
      if (call.estimated) m.tokensEstimated = true
      modelMap.set(mKey, m)

      if (!chat) continue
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
  const reason = budget.unreadable ? t('assistant.utility.budgetUnreadable') : reachedCap(budget, { cost: month.estimatedCostUsd, tokens: monthTotalTokens })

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
      // Written now, the unknown cap would be gone for good.
      if ((await readAssistantBudget(store())).unreadable) throw new Error(t('assistant.utility.budgetUnreadable'))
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
