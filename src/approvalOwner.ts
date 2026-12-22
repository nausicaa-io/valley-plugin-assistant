import type { GuardAuditEntry } from '@valley/plugin-sdk/guard/types'
import type { ValleyPluginApi } from './api'
import { createUiText } from './localization'

export const APPROVAL_LIMITS = { tokens: 128, totalBytes: 8 * 1024 * 1024 } as const
export const IN_APP_APPROVAL_TTL = 30 * 60 * 1000
export type ApprovalOrigin = 'ui' | { channelId: string; chatRef: string }

const requestId = (): string => `r${crypto.randomUUID().replaceAll('-', '')}`

export function createApprovalOwner(api: ValleyPluginApi, ports: {
  active(): boolean
  audit(entry: GuardAuditEntry): void
}) {
  const text = createUiText(api)
  const root = api.getState().realm?.path ?? null
  const cleanup = new Map<string, { error?: unknown }>()
  const work = new Set<Promise<unknown>>()
  const tokens = new Map<string, { binding?: string; bytes: number; expiresAt: number; timer: ReturnType<typeof setTimeout>; off(): void }>()
  let bytes = 0
  let paused = false
  let closed = false
  let disposal: Promise<void> | undefined
  const active = (): boolean => {
    if (closed || paused || !ports.active()) return false
    try { return (api.getState().realm?.path ?? null) === root } catch { return false }
  }
  const tracked = <T,>(task: Promise<T>): Promise<T> => {
    work.add(task)
    void task.then(() => work.delete(task), () => work.delete(task))
    return task
  }
  const removeToken = (token: string): void => {
    const entry = tokens.get(token)
    if (!entry) return
    tokens.delete(token)
    bytes -= entry.bytes
    clearTimeout(entry.timer)
    entry.off()
  }
  const removeRecord = async (id: string): Promise<void> => {
    const result = await api.assistant.removePending(id)
    if (!result.ok) throw new Error(result.error || text('assistant.guard.persistenceFailed'))
    cleanup.delete(id)
  }
  const pause = (): void => {
    paused = true
    for (const token of [...tokens.keys()]) removeToken(token)
  }
  const drain = async (): Promise<void> => {
    while (work.size) await Promise.allSettled([...work])
    for (const [id, value] of [...cleanup]) {
      try { await tracked(removeRecord(id)) } catch (error) { value.error = error; throw new Error(text('assistant.guard.persistenceFailed')) }
    }
  }
  const offState = api.subscribe(() => {
    try { if ((api.getState().realm?.path ?? null) === root) return } catch {}
    closed = true
    pause()
  })

  return {
    active,
    mintToken(binding?: string, signal?: AbortSignal): string {
      if (!active() || signal?.aborted) throw new Error(text('assistant.guard.inactive'))
      for (const [token, entry] of tokens) if (entry.expiresAt <= Date.now()) removeToken(token)
      if (tokens.size >= APPROVAL_LIMITS.tokens) throw new Error(text('assistant.guard.queueFull'))
      const size = binding === undefined ? 0 : new TextEncoder().encode(binding).length
      if (size > 4096 || size > APPROVAL_LIMITS.totalBytes - bytes) throw new Error(text('assistant.guard.requestTooLarge'))
      const token = requestId(), remove = (): void => removeToken(token)
      tokens.set(token, { binding, bytes: size, expiresAt: Date.now() + IN_APP_APPROVAL_TTL, timer: setTimeout(remove, IN_APP_APPROVAL_TTL), off: () => signal?.removeEventListener('abort', remove) })
      bytes += size
      signal?.addEventListener('abort', remove, { once: true })
      return token
    },
    consumeToken(token: string, binding?: string): boolean {
      const entry = tokens.get(token)
      if (!entry) return false
      if (!active() || entry.expiresAt <= Date.now()) { removeToken(token); return false }
      if (entry.binding !== binding) return false
      removeToken(token)
      return true
    },
    async recover(): Promise<void> {
      const listed = await tracked(api.assistant.listPending())
      if (!listed.ok) throw new Error(listed.error || text('assistant.guard.persistenceFailed'))
      for (const record of listed.data?.pending ?? []) {
        cleanup.set(record.requestId, {})
        ports.audit({ ts: Date.now(), caller: 'channel', decision: 'expired', source: 'global-guard', reason: 'Pending approval recovered after restart', targetKind: 'tool', channelId: record.channelId, chatId: record.chatId })
        try { await tracked(removeRecord(record.requestId)) }
        catch (error) {
          const retained = cleanup.get(record.requestId)
          if (retained) retained.error = error
          paused = true
          throw new Error(text('assistant.guard.persistenceFailed'))
        }
      }
    },
    pause,
    resume: () => { if (!closed) paused = false },
    drain,
    dispose(): Promise<void> {
      if (disposal) return disposal
      closed = true
      offState()
      pause()
      return disposal = drain()
    }
  }
}
