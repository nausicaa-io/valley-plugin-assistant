import { assertChatWritable } from './attachments'
import { stopChatProcesses } from './processScopes'
import type { PluginBackendApi, PluginBackendOperationContext } from '@valley/plugin-sdk'
import type { AiChatRequest, AiStreamEvent, AiToolCall } from '../types'
import type { AiCompletion } from '@valley/plugin-sdk/ai'
import { backendApi, withBackgroundOperation } from './runtime'
import { providerRequest } from './runtimes/model'
import { chatStore, type ChatStore } from './persistence/chatStore'
import { holdForBudget, recordRequest } from './usageBudgets'

type OwnerApi = PluginBackendOperationContext['api']
/** What a streamed request has used so far; a detailed completion counts itself from its result. */
interface Streamed { store: ChatStore; request: AiChatRequest; sent: boolean; stopped?: boolean; text: string; toolCalls: AiToolCall[]; usage?: { inputTokens?: number; outputTokens?: number } }
const active = new Map<string, { api: OwnerApi; chatId?: string; streamed?: Streamed }>()
export type DetailedCompletionResult = AiCompletion
export type OneShotResult = Pick<AiCompletion, 'text' | 'inputTokens' | 'outputTokens' | 'finishReason'>

/** Forgets a request and counts what it used. One that ended before it answered costs nothing unless it was stopped. */
async function endRun(requestId: string): Promise<void> {
  const streamed = active.get(requestId)?.streamed
  active.delete(requestId)
  if (streamed?.sent && (streamed.stopped || streamed.usage || streamed.text || streamed.toolCalls.length)) await recordRequest(streamed.store, streamed.request, streamed.usage ?? {}, streamed)
}

export function relayAiStream(api: PluginBackendApi, event: AiStreamEvent): void {
  const run = active.get(event.requestId)
  if (run?.api !== api) return
  api.rpc.emit('stream', event)
  if (run.streamed) {
    if (event.type === 'text') run.streamed.text += event.text
    else if (event.type === 'tool_call') run.streamed.toolCalls.push(event.call)
    else if (event.type === 'usage') run.streamed.usage = { inputTokens: event.inputTokens ?? run.streamed.usage?.inputTokens, outputTokens: event.outputTokens ?? run.streamed.usage?.outputTokens }
  }
  if (event.type === 'done') void endRun(event.requestId)
}
export async function startRun(_root: string, request: AiChatRequest, api: OwnerApi = backendApi()): Promise<void> {
  if (request.conversationId) await assertChatWritable(request.conversationId, api)
  if (active.has(request.requestId)) throw new Error('AI request is already running')
  const run = { api, chatId: request.conversationId, streamed: { store: chatStore(api), request, sent: false, text: '', toolCalls: [] } as Streamed }
  active.set(request.requestId, run)
  try {
    await holdForBudget(run.streamed.store)
    // Cancelled while the budget was read.
    if (active.get(request.requestId) !== run) return
    run.streamed.sent = true
    await api.ai.stream(providerRequest(request))
  }
  catch (error) {
    await endRun(request.requestId)
    api.rpc.emit('stream', { requestId: request.requestId, type: 'error', error: error instanceof Error ? error.message : String(error) })
    api.rpc.emit('stream', { requestId: request.requestId, type: 'done', finishReason: 'error' })
  }
}
export async function cancelRun(requestId: string, owner?: OwnerApi): Promise<boolean> {
  const run = active.get(requestId), api = owner ?? run?.api
  if (!api) return false
  if (run?.streamed) run.streamed.stopped = true
  try { return await api.ai.cancel(requestId) } finally { await endRun(requestId) }
}
export function runDetailed(root: string, request: AiChatRequest, controller = new AbortController(), api: OwnerApi = backendApi()): Promise<DetailedCompletionResult> {
  return withBackgroundOperation(root, async () => {
    if (request.conversationId) await assertChatWritable(request.conversationId, api)
    const store = chatStore(api)
    await holdForBudget(store)
    if (active.has(request.requestId)) throw new Error('AI request is already running')
    controller.signal.throwIfAborted()
    active.set(request.requestId, { api, chatId: request.conversationId })
    let cancelling: Promise<unknown> | undefined
    const abort = (): void => { cancelling = api.ai.cancel(request.requestId); void cancelling.catch(() => {}) }
    controller.signal.addEventListener('abort', abort, { once: true })
    try {
      const result = await api.ai.complete(providerRequest(request))
      await recordRequest(store, request, result, result)
      return result
    } catch (error) {
      if (controller.signal.aborted) await recordRequest(store, request, {})
      throw error
    } finally { controller.signal.removeEventListener('abort', abort); await cancelling; active.delete(request.requestId) }
  })
}
export const runOnce = (root: string, request: AiChatRequest): Promise<OneShotResult> => runDetailed(root, request)
export async function cancelAllRuns(): Promise<void> { await Promise.allSettled([...active.keys()].map(id => cancelRun(id))) }

export async function cancelChatRuns(id: string, api: OwnerApi = backendApi()): Promise<void> {
  await Promise.all([stopChatProcesses(id, false, api), ...[...active].filter(([, run]) => run.chatId === id).map(([requestId]) => cancelRun(requestId, api))])
}
