import { React } from './runtime'
import type { ValleyPluginApi } from './api'
import type { AssistantUsageSummary } from './backend/usageBudgets'

export type AssistantWorkspaceView = 'chat' | 'mcp' | 'usage' | 'budget'

export interface UtilityStripSnapshot {
  view: AssistantWorkspaceView
  mcpConnected: number
  mcpTotal: number
  mcpAttention: boolean
  monthTokens: number
  monthCostUsd: number
  budgetPercent?: number
  budgetExceeded: boolean
  budgetBehavior: 'warn' | 'pause'
  budgetReason?: string
}

let state: UtilityStripSnapshot = {
  view: 'chat',
  mcpConnected: 0,
  mcpTotal: 0,
  mcpAttention: false,
  monthTokens: 0,
  monthCostUsd: 0,
  budgetExceeded: false,
  budgetBehavior: 'warn'
}

const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

export function setAssistantWorkspaceView(view: AssistantWorkspaceView): void {
  if (state.view === view) return
  state = { ...state, view }
  emit()
}

export function updateUtilitySummary(patch: Partial<Omit<UtilityStripSnapshot, 'view'>>): void {
  let changed = false
  for (const [key, value] of Object.entries(patch)) {
    if (state[key as keyof UtilityStripSnapshot] !== value) {
      changed = true
      break
    }
  }
  if (!changed) return
  state = { ...state, ...patch }
  emit()
}

export function getUtilitySnapshot(): UtilityStripSnapshot {
  return state
}

export function subscribeUtility(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useUtilityState(): UtilityStripSnapshot {
  return React.useSyncExternalStore(subscribeUtility, getUtilitySnapshot, getUtilitySnapshot)
}

export async function refreshUtilitySummary(api: ValleyPluginApi): Promise<void> {
  const [mcpRes, usageRes] = await Promise.all([
    api.mcp?.request<{ connections: Array<{ state: string; enabled: boolean }> }>('list').catch(() => null),
    api.backend.call<AssistantUsageSummary>('usage.summary').catch(() => null)
  ])
  const patch: Partial<Omit<UtilityStripSnapshot, 'view'>> = {}
  if (mcpRes?.connections) {
    patch.mcpTotal = mcpRes.connections.length
    patch.mcpConnected = mcpRes.connections.filter((c) => c.state === 'connected').length
    patch.mcpAttention = mcpRes.connections.some((c) => c.enabled && (c.state === 'authentication-required' || c.state === 'error'))
  }
  if (usageRes && usageRes.month && usageRes.status) {
    patch.monthTokens = (usageRes.month.inputTokens ?? 0) + (usageRes.month.outputTokens ?? 0)
    patch.monthCostUsd = usageRes.month.estimatedCostUsd ?? 0
    patch.budgetPercent = usageRes.status.percentUsed
    patch.budgetExceeded = Boolean(usageRes.status.exceeded)
    patch.budgetBehavior = usageRes.status.behavior ?? 'warn'
    patch.budgetReason = usageRes.status.reason
  }
  updateUtilitySummary(patch)
}
