// Adapted from deepseek-harness packages/core/agent-loop/src/agent.ts @ce7073d (MIT, Copyright (c) 2026 DeepSeek): the turn → step loop (one settled assistant message per model step, its tool calls run in order, the turn ends when a step makes no calls), without the Cordis plugin runtime.
import type { PluginBackendOperationContext } from '@valley/plugin-sdk'
import { valleyCancellationOf, type ValleyCancellation } from '@valley/plugin-sdk/valleyCancellation'
import type { AiChatRequest, AiMessage, AiStreamEvent, AiToolCall } from '../../types'
import { trackProcessScope } from '../processScopes'
import { appendActivity } from '../activity'
import { assertChatWritable } from '../attachments'
import { modelStep, recoverInterruptedTools } from './model'
import type { TrajectoryRecorder } from '../trajectory/recorder'
import type { RetryNotice } from '../../contracts/execution'

/** The activity name of a turn's root row; the work timeline hangs every tool row of the turn under it. */
export const TURN_ACTIVITY = 'turn'
/** A turn ends with an error after this many model steps without a final answer. */
export const MAX_TURN_STEPS = 40
/** A turn that runs longer than this is stopped. */
export const TURN_TIMEOUT_MS = 15 * 60 * 1000

const steering = new Set<string>()
/**
 * Ends the running turn after its current tool: a tool that saved its own reply (a question, a plan) asks for the
 * turn to stop there instead of letting the model answer again. Any later call of the same step is skipped.
 */
export function steerRuntime(value: { runId: string }): void {
  if (steering.size < 256) steering.add(value.runId)
}

export interface RuntimeHooks {
  /** `{ type: 'text', text }` carries the full text of the current step (a snapshot); `{ type: 'message', message }` a settled message. */
  event(payload: Record<string, unknown>): void
  tool(call: AiToolCall): Promise<string>
  /** Provider output that counts as progress: text deltas and new tool calls. */
  progress?(event: AiStreamEvent): void
  prepare?(request: AiChatRequest): Promise<AiChatRequest>
  /** The provider's input tokens for the request a step sent. */
  usage?(request: AiChatRequest, inputTokens: number | undefined): void
  /** Turns an oversized tool result into the preview the model sees, storing the whole result (see context/spill.ts). */
  spill?(call: AiToolCall, content: string): Promise<{ content: string; spill?: AiMessage['spill'] }>
  /** A model request waits to be tried again (`undefined` once the attempt runs). */
  retry?(notice: RetryNotice | undefined): void
  trajectory?: TrajectoryRecorder
}

export interface TurnInput {
  runId: string
  chatId: string
  /** System prompt, the conversation's history and the new user message, with the tools offered for this turn. */
  request: AiChatRequest
  maxSteps?: number
  timeoutMs?: number
}

/**
 * Runs one conversation turn inside the backend: model step, its tool calls, the next step, until a step makes no
 * tool calls, a tool ends the turn, the step cap is reached, the turn times out or it is cancelled. Turns of
 * different conversations run concurrently and cancel independently; nothing here blocks the guest for more than one
 * provider event or one tool result at a time.
 */
export async function runTurn(input: TurnInput, context: PluginBackendOperationContext, hooks: RuntimeHooks): Promise<void> {
  const { request } = input, controller = new AbortController(), maxSteps = input.maxSteps ?? MAX_TURN_STEPS
  if (typeof request.model !== 'string' || !Array.isArray(request.messages)) throw new Error('Invalid turn request')
  const cancellation = valleyCancellationOf(controller)
  const turnContext: PluginBackendOperationContext = { ...context, cancellation }
  let stopReason: Error | undefined
  const stop = (reason: Error) => { stopReason ??= reason; controller.abort() }
  const cancelled = () => stop(new Error('Turn cancelled'))
  context.cancellation.addEventListener('abort', cancelled, { once: true })
  if (context.cancellation.aborted) cancelled()
  const release = trackProcessScope(input.chatId, cancelled)
  // valley-plugin: timeout of the turn limit (15 min) while the turn runs, cleared when it ends
  const timer = setTimeout(() => stop(Object.assign(new Error('The turn ran longer than its time limit and was stopped.'), { code: 'TURN_TIMEOUT' })), input.timeoutMs ?? TURN_TIMEOUT_MS)
  const root = { runId: input.runId, callId: input.runId, name: TURN_ACTIVITY, state: 'running' as const, timestamp: Date.now(), arguments: { model: request.model } }
  const system = request.messages.filter(message => message.role === 'system')
  const history = recoverInterruptedTools(request.messages.filter(message => message.role !== 'system'))
  const turn: AiMessage[] = []
  let failure: unknown
  try {
    await assertChatWritable(input.chatId)
    await appendActivity(input.chatId, root)
    for (let step = 0; ; step++) {
      if (stopReason) throw stopReason
      if (steering.has(input.runId)) break
      if (step >= maxSteps) throw Object.assign(new Error(`The turn stopped after ${maxSteps} model steps without a final answer. Send a message to continue.`), { code: 'TURN_STEP_LIMIT' })
      const message = await modelStep({
        request: { ...request, operation: request.operation ?? 'assistant.chat', messages: [...system, ...history, ...turn] },
        context: turnContext,
        onText: text => hooks.event({ type: 'text', text }),
        onProgress: hooks.progress,
        prepare: hooks.prepare,
        onUsage: hooks.usage,
        onRetry: hooks.retry,
        trace: hooks.trajectory
      }).catch(error => { throw stopReason ?? error })
      const settled: AiMessage = { ...message, activityRunId: input.runId, ...(message.toolCalls?.length ? { toolCalls: uniqueCallIds(message.toolCalls, [...history, ...turn]) } : {}) }
      settled.toolCalls?.forEach((call, index) => { if (call.id !== message.toolCalls![index].id) hooks.trajectory?.aliasCall(message.toolCalls![index].id, call.id) })
      turn.push(settled)
      hooks.event({ type: 'message', message: settled })
      if (!settled.toolCalls?.length) break
      for (const call of settled.toolCalls) {
        if (stopReason) throw stopReason
        const { content, spill } = steering.has(input.runId) ? { content: 'Skipped because the conversation was redirected.', spill: undefined } : await runTool(call, hooks, stopReason, cancellation).catch(error => { throw stopReason ?? error })
        const result: AiMessage = { role: 'tool', toolCallId: call.id, name: call.name, content, ts: Date.now(), activityRunId: input.runId, ...(spill ? { spill } : {}) }
        turn.push(result)
        hooks.event({ type: 'message', message: result })
      }
    }
  } catch (error) {
    failure = error
    throw error
  } finally {
    clearTimeout(timer)
    release()
    steering.delete(input.runId)
    context.cancellation.removeEventListener('abort', cancelled)
    controller.abort()
    const state = !failure ? 'completed' : stopReason?.message === 'Turn cancelled' || context.cancellation.aborted ? 'cancelled' : 'failed'
    await appendActivity(input.chatId, { ...root, timestamp: Date.now(), state, result: failure ? { error: String(failure) } : { completed: true } }).catch(() => undefined)
  }
}

/**
 * Call ids a step repeats from earlier in the conversation get a suffix: some providers number calls per request
 * (local models start at 0 in every step), and a call id names one call, its result, its execution record and its
 * stored output. Providers that return ids (Anthropic, OpenAI) never repeat one.
 */
export function uniqueCallIds(calls: AiToolCall[], earlier: readonly AiMessage[]): AiToolCall[] {
  const used = new Set(earlier.flatMap(message => [...(message.toolCalls ?? []).map(call => call.id), ...(message.toolCallId ? [message.toolCallId] : [])]))
  return calls.map(call => {
    let id = call.id
    for (let index = 2; used.has(id); index++) id = `${call.id}~${index}`
    used.add(id)
    return id === call.id ? call : { ...call, id }
  })
}

/** Runs one call and stores an oversized result before the trajectory records it, so the record references the stored file. */
async function runTool(call: AiToolCall, hooks: RuntimeHooks, stopped: Error | undefined, cancellation: ValleyCancellation): Promise<{ content: string; spill?: AiMessage['spill'] }> {
  const step = hooks.trajectory?.tool(call)
  try {
    if (stopped) throw stopped
    // A cancelled turn settles at once; the tool keeps its own cancellation and its outcome is recorded by the executor, never replayed.
    let onAbort = () => {}
    const aborted = new Promise<never>((_resolve, reject) => { onAbort = () => reject(new Error('Turn cancelled')) })
    void aborted.catch(() => {})
    if (cancellation.aborted) onAbort()
    cancellation.addEventListener('abort', onAbort, { once: true })
    const text = await Promise.race([hooks.tool(call), aborted]).finally(() => cancellation.removeEventListener('abort', onAbort))
    const stored = hooks.spill ? await hooks.spill(call, text) : { content: text }
    step?.finish(text, stored.spill)
    return stored
  } catch (error) {
    step?.fail(error, cancellation.aborted)
    throw error
  }
}
