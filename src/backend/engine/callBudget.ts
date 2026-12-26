import type { AiToolCall } from '../../types'
import type { ToolResult } from '../../contracts/tools'

// Calls the model cannot fix by changing its input: repeating them only burns the turn.
const unsupported = new Set(['UNKNOWN_TOOL', 'PLAN_REQUIRES_APPROVAL', 'PLAN_MODE_DENIED', 'GUARD_CONFIRM_UNAVAILABLE', 'APPROVAL_UNREACHABLE'])
// Answered by a person or by a Guard: a call like it is not put to anybody again in the same turn.
const refused = new Set(['GUARD_DENIED', 'APPROVAL_REJECTED', 'APPROVAL_DENIED', 'APPROVAL_EXPIRED'])
const unsupportedMessage = /PLAN_MODE_DENIED|Command is unavailable|is unavailable in this|not supported/i
export const callBudgetLimits = { unsupported: 3, identical: 3, corrections: 6 }

const stable = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item) ?? 'null'
const inputOf = (call: Pick<AiToolCall, 'name' | 'arguments'>): string => `${call.name}:${stable(call.arguments ?? {})}`

// Bounds repeated unsupported calls and correction loops per turn. Legitimate corrections (new input after an input or
// conflict error) keep going up to a larger bound; an unchanged call that fails the same way stops sooner.
export function callBudget(limits = callBudgetLimits) {
  const unsupportedCount = new Map<string, number>(), identical = new Map<string, number>(), corrections = new Map<string, number>()
  const refusals = new Map<string, ToolResult>()
  return {
    /** The refusal this very call already got in this turn; it is the answer again, and nothing is run or asked. */
    refusal(call: Pick<AiToolCall, 'name' | 'arguments'>): ToolResult | undefined { return refusals.get(inputOf(call)) },
    record(call: Pick<AiToolCall, 'name' | 'arguments'>, failure?: { code: string; message: string; outcomeUnknown?: boolean }): string | undefined {
      const args = (call.arguments ?? {}) as Record<string, unknown>
      const target = typeof args.command === 'string' ? `${call.name} ${args.command}` : call.name
      if (!failure) { corrections.delete(target); return undefined }
      const signature = `${call.name}:${JSON.stringify(args)}:${failure.code}:${failure.message}`
      const declined = refused.has(failure.code)
      if (declined && !failure.outcomeUnknown) refusals.set(inputOf(call), { success: false, error: { code: failure.code, message: failure.message, recoverable: true } })
      if (declined || unsupported.has(failure.code) || unsupportedMessage.test(failure.message)) {
        const count = (unsupportedCount.get(target) ?? 0) + 1
        unsupportedCount.set(target, count)
        if (count >= limits.unsupported) return declined ? `Stopped: ${target} was not allowed and was tried ${count} times. Nothing more was run.` : `Stopped: ${target} is not available here and was tried ${count} times. Nothing more was run.`
      }
      const same = (identical.get(signature) ?? 0) + 1
      identical.set(signature, same)
      if (same >= limits.identical) return `Stopped: ${target} failed the same way ${same} times with the same input. Nothing more was run.`
      const tries = (corrections.get(target) ?? 0) + 1
      corrections.set(target, tries)
      if (tries >= limits.corrections) return `Stopped: ${target} still failed after ${tries} corrections in a row. Nothing more was run.`
      return undefined
    }
  }
}
