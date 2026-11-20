import type { ValleyPluginApi } from './api'
import type { AiChatRequest, AiToolCall } from './types'
import { createStreamBudget } from './streamLimits'

export interface StreamResult {
  text: string
  toolCalls: AiToolCall[]
  error?: string
}

/** No stream event for this long ⇒ the run is stalled: cancel + surface an error
 *  instead of hanging the turn forever (a provider that never emits `done`, a
 *  dropped driver event). Generous — long silent "thinking" phases are normal. */
const STREAM_STALL_MS = 180_000

/**
 * Run a single streamed model turn; resolves when the provider emits `done`.
 * Self-heals the two hang modes: an inactivity timeout cancels a stalled run,
 * and an `error` event resolves shortly even if the terminal `done` got lost.
 */
export function streamOnce(
  api: ValleyPluginApi,
  req: AiChatRequest,
  onText: (partial: string) => void
): Promise<StreamResult> {
  return new Promise<StreamResult>((resolve) => {
    let text = ''
    const toolCalls: AiToolCall[] = []
    const budget = createStreamBudget()
    let error: string | undefined
    let settled = false
    let stallTimer: ReturnType<typeof setTimeout> | undefined
    let errorFallback: ReturnType<typeof setTimeout> | undefined
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(stallTimer)
      clearTimeout(errorFallback)
      off()
      resolve({ text, toolCalls, error })
    }
    const armStallTimer = (): void => {
      clearTimeout(stallTimer)
      stallTimer = setTimeout(() => {
        error = error ?? `No response from ${req.provider} for ${Math.round(STREAM_STALL_MS / 1000)}s — the stream stalled. Retry, or switch models.`
        void api.assistant.cancel(req.requestId).catch(() => undefined)
        finish()
      }, STREAM_STALL_MS)
    }
    armStallTimer()
    const off = api.assistant.onStream((event) => {
      if (settled || event.requestId !== req.requestId) return
      try { budget(event) } catch (failure) {
        error = failure instanceof Error ? failure.message : String(failure)
        void api.assistant.cancel(req.requestId).catch(() => undefined)
        finish()
        return
      }
      armStallTimer()
      if (event.type === 'text') {
        text += event.text
        onText(text)
      } else if (event.type === 'tool_call') {
        toolCalls.push(event.call)
      } else if (event.type === 'error') {
        error = event.error
        // The engine always follows an error with `done`; resolve soon regardless
        // so a lost terminal event can't wedge the turn.
        clearTimeout(errorFallback)
        errorFallback = setTimeout(finish, 1500)
      } else if (event.type === 'done') {
        finish()
      }
    })
    void api.assistant.chat(req).then((res) => {
      if (!res.ok) {
        error = res.error ?? 'Failed to start run'
        finish()
      }
    }, failure => { error = failure instanceof Error ? failure.message : String(failure); finish() })
  })
}
