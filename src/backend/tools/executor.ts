import { resolveGuard, redactSecrets } from '@valley/plugin-sdk'
import { valleyCancellationOf } from '@valley/plugin-sdk/valleyCancellation'
import type { AiToolCall } from '../../types'
import type { ToolExecutionContext, ToolResult } from '../../contracts/tools'
import type { ChatStore, ToolExecution as Execution } from '../persistence/chatStore'
import type { ToolRegistry } from './registry'
import { SPILL_INLINE_BYTES } from '../context/limits'
import { t } from '../runtime'

const stable = (value: unknown): string => value === null || typeof value !== 'object' ? JSON.stringify(value) : Array.isArray(value) ? `[${value.map(stable).join(',')}]` : `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(',')}}`
const failure = (code: string, message: string, outcomeUnknown = false): ToolResult => ({ success: false, error: { code, message: redactSecrets(message), recoverable: !outcomeUnknown, ...(outcomeUnknown ? { outcomeUnknown: true } : {}) } })
const ownerCodes = new Set(['OWNER_CHANGED', 'OWNER_UNAVAILABLE'])
const windowCodes = new Set(['TARGET_REQUIRED', 'WINDOW_REQUIRED', 'TARGET_UNAVAILABLE', 'RENDERER_UNAVAILABLE', 'RENDERER_LOST', 'RENDERER_TIMEOUT'])
// Only ever given before a command starts, also where the host names no outcome.
const neverStarted = new Set(['TARGET_REQUIRED', 'WINDOW_REQUIRED', 'APPROVAL_DENIED', 'APPROVAL_EXPIRED', 'APPROVAL_UNREACHABLE', 'APPROVAL_TOO_LONG'])
// A turn needs no window. A window command that ran nothing is an answer the model goes on from; one that may have run in a
// window that is gone ends the turn, and so does a lost owner.
const terminal = (code: string, notApplied: boolean): boolean => ownerCodes.has(code) || windowCodes.has(code) && !notApplied
// A command that refused a target it could not find (a wrong bookmark path) needs other input, not a window.
const windowGone = /application window or document is unavailable|Select an available application window/
const personAnswer: Record<string, string> = {
  APPROVAL_DENIED: 'The person did not allow this and nothing was run. Do not ask for it again; go on without it, or say what it was needed for.',
  APPROVAL_EXPIRED: 'Nobody answered the question in time and nothing was run. Do not ask for it again in this turn; go on without it, or tell the user what is waiting for their permission.'
}
const refusedAnswer = (code: string, message: string): string => personAnswer[code] ? `${message} ${personAnswer[code]}` : !windowCodes.has(code) || code === 'TARGET_UNAVAILABLE' && !windowGone.test(message) ? message
  : `${message} Nothing was run: this needs an open Valley window (one, when several are open). Go on without it if the request allows; otherwise tell the user which step needs Valley open.`

export class ToolExecutor {
  /** The clocks of the calls running now. */
  private clocks = new Set<{ pause(): void; resume(): void }>()
  constructor(private registry: ToolRegistry, private store: ChatStore) {}

  /** The host waits for the person's permission: that time is not the tool's, so an unanswered request ends as expired, with nothing run. */
  pause(): void { for (const clock of this.clocks) clock.pause() }
  resume(): void { for (const clock of this.clocks) clock.resume() }

  async execute(call: AiToolCall, context: ToolExecutionContext): Promise<ToolResult> {
    const tool = this.registry.get(call.name)
    if (!tool) return failure('UNKNOWN_TOOL', `Unknown tool ${call.name}`)
    if (context.planning && tool.effect !== 'read') return failure('PLAN_REQUIRES_APPROVAL', 'Review and explicitly approve the current plan before execution.')
    const parsed = tool.parameters.safeParse(call.arguments)
    if (!parsed.success) return failure('INVALID_INPUT', parsed.error.message)
    const id = `${context.runId}:${call.id}`, signature = stable({ name: call.name, input: parsed.data })
    const log = await this.store.log(context.conversationId)
    const previous = log.tools.get(id)
    if (previous?.signature !== undefined && previous.signature !== signature) return failure('CALL_ID_CONFLICT', 'Tool call identity was reused with different input.')
    if (previous?.state === 'COMPLETED') return previous.result ?? failure('ALREADY_COMPLETED', 'This call already ran; its full result is in the earlier tool result of this conversation.')
    if (tool.effect === 'non-idempotent') {
      // An accepted effect whose outcome stayed unknown is never run again with the same input.
      if ([...log.tools.values()].some(record => record.signature === signature && ['RUNNING', 'UNKNOWN'].includes(record.state))) return failure('UNKNOWN_PREVIOUS_OUTCOME', 'An earlier execution has an unknown outcome. Inspect the destination before attempting another operation.', true)
    }
    const entry: Execution = { id, signature, state: 'PENDING', effect: tool.effect }
    // The record keeps the outcome; a large result is not written twice (the tool message holds it, spilled when long).
    const persist = () => {
      const bytes = entry.result === undefined ? 0 : new TextEncoder().encode(JSON.stringify(entry.result)).length
      const record: Execution = bytes > SPILL_INLINE_BYTES && entry.result ? { ...entry, result: entry.result.success ? undefined : entry.result, resultBytes: bytes } : entry
      return this.store.append(context.conversationId, [{ type: 'tool', execution: structuredClone(record) }])
    }
    await persist()
    const targets = tool.guardTargets(parsed.data)
    const policy = await context.operation.api.policy.read()
    const decisions = targets.map(target => resolveGuard({ caller: 'agent', target }, policy, context.guardLayers ?? {}, policy.dangerousMode, Date.now()))
    let result: ToolResult | undefined
    let settlement: Promise<ToolResult> | undefined
    let interrupted = false
    if (decisions.some(decision => decision.decision === 'deny')) result = failure('GUARD_DENIED', decisions.find(decision => decision.decision === 'deny')!.reason)
    else if (decisions.some(decision => decision.decision === 'confirm') && !context.approve) result = failure('GUARD_CONFIRM_UNAVAILABLE', t('assistant.backend.guardCannotAsk', { value: call.name }))
    else if (decisions.some(decision => decision.decision === 'confirm') && context.approve) {
      await context.state('AWAITING_APPROVAL')
      if (!await context.approve(targets, parsed.data)) result = failure('APPROVAL_REJECTED', 'The user declined this operation.')
      else {
        const current = await context.operation.api.policy.read()
        const refreshed = targets.map(target => resolveGuard({ caller: 'agent', target }, current, context.guardLayers ?? {}, current.dangerousMode, Date.now()))
        if (refreshed.some((decision, index) => decision.decision === 'deny' || (decision.decision === 'confirm' && decisions[index].decision === 'allow'))) result = failure('GUARD_DENIED', 'Permission changed while awaiting approval.')
      }
    }
    if (!result) {
      context.operation.cancellation.throwIfAborted()
      entry.state = 'RUNNING'
      await persist()
      await context.state('EXECUTING_TOOLS', call.name)
      const controller = new AbortController()
      let interrupt!: (result: ToolResult) => void
      const interruption = new Promise<ToolResult>(resolve => { interrupt = resolve })
      const stop = (code: string, message: string) => { interrupted = true; controller.abort(); interrupt(failure(code, message, tool.effect === 'non-idempotent')) }
      const cancel = () => stop('INTERRUPTED', 'The operation was interrupted. Inspect any pending effect before retrying.')
      context.operation.cancellation.addEventListener('abort', cancel, { once: true })
      if (context.operation.cancellation.aborted) cancel()
      let timer: ReturnType<typeof setTimeout> | undefined, left = Math.min(300000, Math.max(1, tool.timeoutMs)), since = 0
      const clock = {
        pause: () => { if (timer === undefined) return; clearTimeout(timer); timer = undefined; left = Math.max(1, left - (Date.now() - since)) },
        resume: () => {
          if (timer !== undefined) return
          since = Date.now()
          // valley-plugin: timeout of one tool call (its declared budget, at most 5 min), stopped while a permission is asked and cleared when the call settles
          timer = setTimeout(() => stop('TIMEOUT', 'Tool execution timed out. Inspect any pending effect before retrying.'), left)
        }
      }
      clock.resume(); this.clocks.add(clock)
      const running = Promise.resolve().then(() => { context.operation.cancellation.throwIfAborted(); return tool.execute(parsed.data, { ...context, operation: { ...context.operation, cancellation: valleyCancellationOf(controller) } }) })
      settlement = running.then(output => ({ success: true, value: tool.output.parse(output) }) as ToolResult).catch(error => {
        const detail = error && typeof error === 'object' ? error as { code?: string; outcome?: string; recoverable?: boolean; execution?: { id: string; command: string; status: string; revision: number } } : {}
        // The host rejects invalid input before anything runs, so the model can correct its call instead of the turn stopping.
        const notApplied = detail.outcome === 'not-applied' || (detail.code === 'INVALID_INPUT' && !detail.execution) || (detail.outcome === undefined && neverStarted.has(detail.code ?? ''))
        const code = detail.code ?? 'EXECUTION_FAILED'
        const result = failure(code, notApplied ? refusedAnswer(code, String(error)) : String(error), tool.effect === 'non-idempotent' && !notApplied)
        if (!result.success && (detail.recoverable === false || terminal(code, notApplied))) result.error.recoverable = false
        if (!result.success && detail.execution) {
          const { id, command, status, revision } = detail.execution
          result.error.execution = { id, command, status, revision }
        }
        return result
      })
      try {
        result = await Promise.race([settlement, interruption])
      } finally { this.clocks.delete(clock); clearTimeout(timer); context.operation.cancellation.removeEventListener('abort', cancel) }
    }
    entry.result = result
    entry.state = !result.success && result.error.outcomeUnknown ? 'UNKNOWN' : 'COMPLETED'
    await persist()
    if (interrupted && settlement && entry.state === 'UNKNOWN') void settlement.then(async settled => {
      entry.result = settled; entry.state = !settled.success && settled.error.outcomeUnknown ? 'UNKNOWN' : 'COMPLETED'
      await persist()
    }).catch(() => {})
    return result
  }
}
