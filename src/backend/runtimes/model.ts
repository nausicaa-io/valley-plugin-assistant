import type { PluginBackendOperationContext } from '@valley/plugin-sdk'
import type { AiChatRequest, AiMessage, AiStreamEvent, AiToolCall } from '../../types'
import type { ModelStep, ModelTrace } from '../trajectory/recorder'
import type { RetryNotice } from '../../contracts/execution'
import { retryDelay, retryableModelFailure, sleep } from './retry'

export function recoverInterruptedTools(messages: AiMessage[]): AiMessage[] {
  const history: AiMessage[] = [], pending = new Map<string, AiToolCall>(), held: AiMessage[] = []
  const answered = new Set(messages.flatMap(message => message.role === 'tool' && message.toolCallId ? [message.toolCallId] : []))
  const release = () => { history.push(...held); held.length = 0 }
  const flush = () => {
    for (const call of pending.values()) history.push({ role: 'tool', toolCallId: call.id, name: call.name, content: 'This tool execution was interrupted. Its outcome is unknown; check the current state before retrying.' })
    pending.clear()
    release()
  }
  for (const message of messages) {
    // A message a tool saved while running (a question or plan) follows that tool's result: providers need results right after their call.
    if (message.role !== 'tool' && !message.toolCalls?.length && [...pending.keys()].some(id => answered.has(id))) { held.push(message); continue }
    if (message.role !== 'tool') flush()
    history.push(message)
    if (message.role === 'tool' && message.toolCallId) pending.delete(message.toolCallId)
    for (const call of message.toolCalls ?? []) pending.set(call.id, call)
    if (!pending.size) release()
  }
  flush()
  return history
}

/** The request keys core AI accepts; its request schema is strict and refuses any other key (a route's `reason`, a `baseUrl`). */
const REQUEST_KEYS = ['requestId', 'provider', 'connectionId', 'model', 'messages', 'tools', 'reasoningEffort', 'web', 'temperature', 'maxTokens', 'origin', 'operation', 'conversationId'] as const

/** A request as core AI accepts it: only its known keys, and tool definitions with name, description and parameters (registry metadata such as group or effect is refused). */
export function providerRequest(request: AiChatRequest): AiChatRequest {
  const value: Record<string, unknown> = {}
  for (const key of REQUEST_KEYS) if (request[key] !== undefined) value[key] = request[key]
  if (request.tools) value.tools = request.tools.map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters }))
  return value as unknown as AiChatRequest
}

type StreamedUsage = { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number }
const USAGE_KEYS = ['inputTokens', 'outputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'reasoningTokens'] as const
/** Usage events may each carry only some counts (input with the first event, output with the last): keep every count reported so far. */
function mergeUsage(merged: StreamedUsage | undefined, event: AiStreamEvent): StreamedUsage {
  const next = { ...merged }, counts = event as StreamedUsage
  for (const key of USAGE_KEYS) if (typeof counts[key] === 'number') next[key] = counts[key]
  return next
}

export interface ModelStepInput {
  /** The complete request: system prompt, history and this turn's messages, with the offered tools. */
  request: AiChatRequest
  context: PluginBackendOperationContext
  /** The full text streamed so far (a snapshot, never a delta). */
  onText(text: string): void
  /** Provider output that counts as progress: non-empty text deltas and new tool calls. */
  onProgress?(event: AiStreamEvent): void
  /** Called before a retry's backoff with the attempt about to run, and with `undefined` once it runs. */
  onRetry?(notice: RetryNotice | undefined): void
  /** Called when the provider request starts or is retried under a new identity. */
  onRequest?(requestId: string): void
  prepare?(request: AiChatRequest): Promise<AiChatRequest>
  /** The provider's input tokens for the request that was sent (the whole prompt), when it reported them. */
  onUsage?(request: AiChatRequest, inputTokens: number | undefined): void
  trace?: ModelTrace
}

/**
 * One model request of a turn: streams text snapshots and tool decisions while it runs, retries a transient failure
 * that streamed nothing (bounded backoff) and one empty answer under a fresh request identity, and resolves with the
 * settled assistant message. Cancellation rejects at once and cancels the provider request.
 */
export async function modelStep(input: ModelStepInput): Promise<AiMessage> {
  const { context } = input
  const prepared = input.prepare ? await input.prepare(input.request) : input.request
  let empties = 0
  for (let attempt = 0; ; attempt++) {
    const id = crypto.randomUUID()
    input.onRequest?.(id)
    try {
      const result = await attemptModel(input, { ...prepared, requestId: id }, empties > 0)
      input.onUsage?.(prepared, result.inputTokens)
      if (!result.content.trim() && !result.toolCalls.length) { empties++; continue }
      return { role: 'assistant', content: result.content, ts: Date.now(), ...(result.toolCalls.length ? { toolCalls: result.toolCalls } : {}), ...(result.continuation ? { continuation: result.continuation } : {}) }
    } catch (error) {
      if (context.cancellation.aborted) throw error
      const streamed = (error as { streamed?: boolean }).streamed === true
      if (streamed || !retryableModelFailure(error) || attempt >= MODEL_RETRIES) throw error
      const delay = retryDelay(attempt)
      const code = (error as { code?: unknown } | null)?.code
      input.onRetry?.({ attempt: attempt + 1, max: MODEL_RETRIES, until: Date.now() + delay, ...(typeof code === 'string' ? { reason: code } : {}) })
      try { await sleep(delay, context.cancellation) } finally { input.onRetry?.(undefined) }
    }
  }
}
/** Transient provider failures that streamed nothing are retried at most this many times. */
export const MODEL_RETRIES = 2

async function attemptModel(input: ModelStepInput, request: AiChatRequest, emptyIsFailure: boolean): Promise<{ content: string; toolCalls: AiToolCall[]; continuation?: AiMessage['continuation']; finishReason?: string; inputTokens?: number }> {
  const { context } = input, id = request.requestId!
  let content = '', chain = Promise.resolve(), failure: unknown, step: ModelStep | undefined, usage: StreamedUsage | undefined
  const calls = new Map<string, AiToolCall>()
  const dispatch = (event: AiStreamEvent): void => {
    if (event.type === 'text') {
      if (!event.text) return
      input.onProgress?.(event)
      content += event.text
      input.onText(content)
    } else if (event.type === 'tool_call') {
      if (calls.has(event.call.id)) return
      calls.set(event.call.id, event.call)
      input.onProgress?.(event)
    } else if (event.type === 'error') throw new Error(event.error)
  }
  const off = context.api.ai.onStream(event => {
    if (event.requestId !== id) return
    if ((event.type === 'text' && event.text) || event.type === 'tool_call') step?.firstToken()
    if (event.type === 'usage') usage = mergeUsage(usage, event)
    chain = chain.then(() => dispatch(event)).catch(error => { failure ??= error; void context.api.ai.cancel(id).catch(() => {}) })
  })
  let interrupt!: (error: Error) => void
  const interrupted = new Promise<never>((_resolve, reject) => { interrupt = reject })
  void interrupted.catch(() => {})
  const abort = () => { off(); interrupt(new Error('Model request cancelled')) }
  context.cancellation.addEventListener('abort', abort, { once: true })
  if (context.cancellation.aborted) abort()
  // The trailing runtime context is not what the step answers: the trajectory shows the conversation's own messages.
  step = input.trace?.model(request.model, { messages: request.messages.filter(message => !message.runtimeContext), tools: request.tools?.length ?? 0, definitions: request.tools, options: { provider: request.provider, reasoningEffort: request.reasoningEffort, temperature: request.temperature, maxTokens: request.maxTokens } })
  let sent = false
  try {
    context.cancellation.throwIfAborted()
    sent = true
    const completion = await Promise.race([context.api.ai.complete(providerRequest(request)), interrupted])
    await chain
    if (failure) throw failure
    if (completion.text.startsWith(content) && completion.text.length > content.length) dispatch({ requestId: id, type: 'text', text: completion.text.slice(content.length) })
    for (const call of completion.toolCalls) dispatch({ requestId: id, type: 'tool_call', call })
    if (emptyIsFailure && !(content || completion.text).trim() && !calls.size) throw new Error(`The model returned an empty response after retrying (finish: ${completion.finishReason ?? 'unknown'}). Try sending the message again.`)
    const reported = usage ?? (completion.events ?? []).reduce<StreamedUsage | undefined>((merged, event) => event.type === 'usage' ? mergeUsage(merged, event) : merged, undefined)
    const totals = completion as StreamedUsage
    const value = (key: keyof StreamedUsage) => reported?.[key] ?? (totals[key] ? totals[key] : undefined)
    step?.finish({ inputTokens: value('inputTokens'), outputTokens: value('outputTokens'), cachedInputTokens: value('cachedInputTokens'), cacheWriteTokens: value('cacheWriteTokens'), reasoningTokens: value('reasoningTokens'), text: completion.text || content, callIds: [...calls.keys()], calls: [...calls.values()], reasoning: completion.continuation?.reasoningContent })
    return { content: content || completion.text, toolCalls: [...calls.values()], continuation: completion.continuation, finishReason: completion.finishReason, inputTokens: value('inputTokens') }
  } catch (error) {
    step?.fail(error, context.cancellation.aborted, sent ? { ...usage, text: content, calls: [...calls.values()] } : undefined)
    if (content || calls.size) throw Object.assign(error instanceof Error ? error : new Error(String(error)), { streamed: true })
    throw error
  } finally { off(); context.cancellation.removeEventListener('abort', abort); void context.api.ai.cancel(id).catch(() => {}) }
}
