// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginBackendApi, PluginBackendOperationContext } from '@valley/plugin-sdk'
import { valleyCancellationOf } from '@valley/plugin-sdk/valleyCancellation'
import type { AiChatRequest, AiMessage, AiStreamEvent, AiToolCall } from '../src/types'
import { initBackend } from '../src/backend/runtime'
import { MAX_TURN_STEPS, TURN_ACTIVITY, runTurn, steerRuntime, uniqueCallIds, type RuntimeHooks } from '../src/backend/runtimes'
import { stopChatProcesses } from '../src/backend/processScopes'
import { coreRefusal } from './fixtures/coreAiRequest'

const activity = vi.hoisted(() => ({ rows: [] as Array<{ runId: string; name: string; state: string }> }))
vi.mock('../src/backend/attachments', () => ({ assertChatWritable: async () => {} }))
vi.mock('../src/backend/activity', () => ({ appendActivity: async (_chat: string, value: { runId: string; name: string; state: string }) => { activity.rows.push(value) } }))

type Completion = { text: string; toolCalls: AiToolCall[]; stream?: Array<Omit<AiStreamEvent, 'requestId'>>; continuation?: AiMessage['continuation'] }
let listeners: Set<(event: AiStreamEvent) => void>, requests: AiChatRequest[], cancelled: string[]
let script: (request: AiChatRequest, index: number) => Promise<Completion> | Completion

function api(): PluginBackendApi {
  return {
    ai: {
      onStream: (listener: (event: AiStreamEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener) },
      cancel: async (id: string) => { cancelled.push(id); return true },
      complete: async (request: AiChatRequest) => {
        const index = requests.push(structuredClone(request)) - 1
        const result = await script(request, index)
        for (const event of result.stream ?? []) for (const listener of [...listeners]) listener({ requestId: request.requestId!, ...event } as AiStreamEvent)
        return { text: result.text, toolCalls: result.toolCalls, inputTokens: 10, outputTokens: 2, latencyMs: 1, events: [], connectionId: 'fixture', finishReason: 'stop', ...(result.continuation ? { continuation: result.continuation } : {}) }
      }
    },
    process: { shutdown: async () => {} }
  } as unknown as PluginBackendApi
}
const request = (chat = 'fern'): AiChatRequest => ({ requestId: crypto.randomUUID(), provider: 'fixture', connectionId: 'fixture', model: 'fixture-model', reasoningEffort: 'high', conversationId: chat, messages: [{ role: 'system', content: 'Use the supplied tools.' }, { role: 'user', content: 'Earlier question' }, { role: 'assistant', content: 'Earlier answer' }, { role: 'user', content: 'Read flower.txt' }], tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object' } }] })
function context(controller = new AbortController()): PluginBackendOperationContext { return { id: crypto.randomUUID(), cancellation: valleyCancellationOf(controller), api: api() } }
function hooks(tool: (call: AiToolCall) => Promise<string> = async () => 'Blüten ä ö ü') {
  const events: Array<Record<string, unknown>> = []
  const value: RuntimeHooks = { event: payload => { events.push(payload) }, tool: vi.fn(tool), progress: vi.fn() }
  return { value, events, messages: () => events.filter(event => event.type === 'message').map(event => event.message as AiMessage), texts: () => events.filter(event => event.type === 'text').map(event => event.text) }
}
const call = (id = 'read-one'): AiToolCall => ({ id, name: 'read_file', arguments: { path: 'flower.txt' } })
const until = (predicate: () => boolean) => vi.waitFor(() => { if (!predicate()) throw new Error('waiting') })

beforeEach(() => {
  listeners = new Set(); requests = []; cancelled = []; activity.rows = []
  script = (_request, index) => index === 0 ? { text: '', toolCalls: [call()], stream: [{ type: 'tool_call', call: call() } as Omit<AiStreamEvent, 'requestId'>] } : { text: 'Verified Grüße', toolCalls: [], stream: [{ type: 'text', text: 'Verified ' }, { type: 'text', text: 'Grüße' }] as unknown as Array<Omit<AiStreamEvent, 'requestId'>>, continuation: { provider: 'fixture', model: 'fixture-model', reasoningContent: 'thought' } }
  initBackend(api())
})

describe('in-backend turn loop', () => {
  it('runs model step, tool, model step and settles balanced messages with the history and effort', async () => {
    const turn = hooks(), input = { runId: crypto.randomUUID(), chatId: 'fern', request: request() }
    await runTurn(input, context(), turn.value)
    expect(requests).toHaveLength(2)
    expect(requests[0].messages.map(message => message.content)).toEqual(['Use the supplied tools.', 'Earlier question', 'Earlier answer', 'Read flower.txt'])
    expect(requests[1].messages.slice(-2)).toMatchObject([{ role: 'assistant', toolCalls: [call()] }, { role: 'tool', toolCallId: 'read-one', content: 'Blüten ä ö ü' }])
    expect(requests.every(value => value.reasoningEffort === 'high' && value.operation === 'assistant.chat' && value.model === 'fixture-model')).toBe(true)
    expect(new Set(requests.map(value => value.requestId)).size).toBe(2)
    expect(requests.map(coreRefusal)).toEqual([[], []])
    expect(turn.messages().map(message => message.role)).toEqual(['assistant', 'tool', 'assistant'])
    expect(turn.messages().every(message => message.activityRunId === input.runId)).toBe(true)
    expect(turn.messages()[2]).toMatchObject({ content: 'Verified Grüße', continuation: { reasoningContent: 'thought' } })
    expect(turn.value.tool).toHaveBeenCalledWith(call())
    expect(activity.rows.map(row => [row.name, row.state])).toEqual([[TURN_ACTIVITY, 'running'], [TURN_ACTIVITY, 'completed']])
  })

  it('streams full text snapshots, never deltas, and counts text and tool decisions as progress', async () => {
    const turn = hooks()
    await runTurn({ runId: crypto.randomUUID(), chatId: 'fern', request: request() }, context(), turn.value)
    expect(turn.texts()).toEqual(['Verified ', 'Verified Grüße'])
    expect(turn.value.progress).toHaveBeenCalledTimes(3)
  })

  it('retries one empty answer under a fresh identity and fails a second empty answer with a clear message', async () => {
    let empty = 0
    script = (_request, index) => index === 0 ? { text: '', toolCalls: [] } : { text: 'Moss', toolCalls: [] }
    await runTurn({ runId: crypto.randomUUID(), chatId: 'fern', request: request() }, context(), hooks().value)
    expect(requests.map(value => value.requestId)).toHaveLength(2)
    expect(requests[0].requestId).not.toBe(requests[1].requestId)
    script = () => { empty++; return { text: '', toolCalls: [] } }
    await expect(runTurn({ runId: crypto.randomUUID(), chatId: 'fern', request: request() }, context(), hooks().value)).rejects.toThrow('empty response after retrying')
    expect(empty).toBe(2)
  })

  it('retries a transient provider failure that streamed nothing and never retries a refusal', async () => {
    script = (_request, index) => { if (index === 0) throw Object.assign(new Error('busy'), { code: 'PROVIDER_BUSY' }); return { text: 'Moss', toolCalls: [] } }
    await runTurn({ runId: crypto.randomUUID(), chatId: 'fern', request: request() }, context(), hooks().value)
    expect(requests).toHaveLength(2)
    requests = []
    script = () => { throw Object.assign(new Error('Invalid API key'), { code: 'AUTH' }) }
    await expect(runTurn({ runId: crypto.randomUUID(), chatId: 'fern', request: request() }, context(), hooks().value)).rejects.toThrow('Invalid API key')
    expect(requests).toHaveLength(1)
  })

  it('announces a retry with its attempt, limit and start time, and clears it when the attempt runs', async () => {
    script = (_request, index) => { if (index === 0) throw Object.assign(new Error('busy'), { code: 'PROVIDER_BUSY' }); return { text: 'Moss', toolCalls: [] } }
    const turn = hooks(), notices: unknown[] = []
    const before = Date.now()
    await runTurn({ runId: crypto.randomUUID(), chatId: 'fern', request: request() }, context(), { ...turn.value, retry: notice => { notices.push(notice) } })
    expect(notices).toHaveLength(2)
    expect(notices[0]).toMatchObject({ attempt: 1, max: 2, reason: 'PROVIDER_BUSY' })
    expect((notices[0] as { until: number }).until).toBeGreaterThanOrEqual(before)
    expect(notices[1]).toBeUndefined()
    expect(turn.messages().at(-1)).toMatchObject({ content: 'Moss' })
  })

  it('ends the turn after a tool that saved its own reply and skips the rest of that step', async () => {
    const runId = crypto.randomUUID()
    script = () => ({ text: '', toolCalls: [call('ask'), call('later')] })
    const turn = hooks(async current => { if (current.id === 'ask') steerRuntime({ runId }); return 'Question saved.' })
    await runTurn({ runId, chatId: 'fern', request: request() }, context(), turn.value)
    expect(requests).toHaveLength(1)
    expect(turn.value.tool).toHaveBeenCalledTimes(1)
    expect(turn.messages().map(message => message.content)).toEqual(['', 'Question saved.', 'Skipped because the conversation was redirected.'])
  })

  it('stops at the step cap with its own error instead of looping', async () => {
    script = (_request, index) => ({ text: '', toolCalls: [call(`call-${index}`)] })
    await expect(runTurn({ runId: crypto.randomUUID(), chatId: 'fern', request: request(), maxSteps: 3 }, context(), hooks().value)).rejects.toMatchObject({ code: 'TURN_STEP_LIMIT' })
    expect(requests).toHaveLength(3)
    expect(MAX_TURN_STEPS).toBe(40)
  })

  it('cancels mid-stream: the provider request is cancelled and the turn settles as cancelled', async () => {
    const controller = new AbortController()
    let release!: () => void
    script = () => new Promise(resolve => { release = () => resolve({ text: 'late', toolCalls: [] }) })
    const running = runTurn({ runId: crypto.randomUUID(), chatId: 'fern', request: request() }, context(controller), hooks().value)
    await until(() => requests.length === 1)
    controller.abort()
    await expect(running).rejects.toThrow('cancelled')
    expect(cancelled).toContain(requests[0].requestId)
    expect(activity.rows.at(-1)).toMatchObject({ state: 'cancelled' })
    release()
  })

  it('cancels mid-tool without waiting for the tool and runs no further model step', async () => {
    const controller = new AbortController()
    const turn = hooks(() => new Promise<string>(() => {}))
    const running = runTurn({ runId: crypto.randomUUID(), chatId: 'fern', request: request() }, context(controller), turn.value)
    await until(() => vi.mocked(turn.value.tool).mock.calls.length === 1)
    controller.abort()
    await expect(running).rejects.toThrow('cancelled')
    expect(requests).toHaveLength(1)
    expect(turn.messages().map(message => message.role)).toEqual(['assistant'])
  })

  it('runs turns of different chats concurrently and stops only the chat that is stopped', async () => {
    const gates = new Map<string, () => void>()
    script = current => new Promise(resolve => { gates.set(current.conversationId!, () => resolve({ text: `done ${current.conversationId}`, toolCalls: [] })) })
    const fern = hooks(), moss = hooks()
    const first = runTurn({ runId: crypto.randomUUID(), chatId: 'fern', request: request('fern') }, context(), fern.value)
    const second = runTurn({ runId: crypto.randomUUID(), chatId: 'moss', request: request('moss') }, context(), moss.value)
    await until(() => gates.size === 2)
    await stopChatProcesses('fern')
    await expect(first).rejects.toThrow('cancelled')
    gates.get('moss')!()
    await second
    expect(moss.messages().map(message => message.content)).toEqual(['done moss'])
    expect(fern.messages()).toEqual([])
  })

  it('stops a turn that exceeds its time limit', async () => {
    script = () => new Promise(() => {})
    await expect(runTurn({ runId: crypto.randomUUID(), chatId: 'fern', request: request(), timeoutMs: 20 }, context(), hooks().value)).rejects.toMatchObject({ code: 'TURN_TIMEOUT' })
  })
})

describe('long tool output and metered context in the loop', () => {
  it('gives the model the spilled preview, hands the trajectory step the spill reference and settles the message with it', async () => {
    const full = 'plot '.repeat(10_000)
    const turn = hooks(async () => full), recorded: unknown[] = []
    turn.value.spill = vi.fn(async (_call, content) => ({ content: `preview of ${content.length}`, spill: { file: 'read-one.txt', bytes: content.length, chars: content.length } }))
    turn.value.trajectory = { tool: () => ({ finish: (text: string, spill?: unknown) => { recorded.push([text.length, spill]) }, fail: () => {} }), model: () => ({ firstToken: () => {}, finish: () => {}, fail: () => {} }) } as never
    await runTurn({ runId: crypto.randomUUID(), chatId: 'fern', request: request() }, context(), turn.value)
    expect(turn.value.spill).toHaveBeenCalledWith(call(), full)
    // The step learns the stored file before it settles, so its record can reference the file instead of copying the result.
    expect(recorded).toEqual([[full.length, { file: 'read-one.txt', bytes: 50000, chars: 50000 }]])
    expect(turn.messages()[1]).toMatchObject({ role: 'tool', content: 'preview of 50000', spill: { file: 'read-one.txt', bytes: 50000, chars: 50000 } })
    expect(requests[1].messages.at(-1)).toMatchObject({ role: 'tool', content: 'preview of 50000' })
  })

  it('sends core AI only name, description and parameters of each tool, never registry metadata', async () => {
    const turn = hooks(), value = request()
    value.tools = [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object' }, group: 'general', effect: 'read' } as never]
    await runTurn({ runId: crypto.randomUUID(), chatId: 'fern', request: value }, context(), turn.value)
    expect(requests.every(sent => JSON.stringify(sent.tools) === JSON.stringify([{ name: 'read_file', description: 'Read a file', parameters: { type: 'object' } }]))).toBe(true)
  })

  it('reports the provider input tokens of each request that was sent, after preparation', async () => {
    const turn = hooks(), sent: Array<[number, number | undefined]> = []
    turn.value.prepare = async value => ({ ...value, messages: [...value.messages, { role: 'user', content: 'runtime', runtimeContext: true }] })
    turn.value.usage = (value, tokens) => { sent.push([value.messages.length, tokens]) }
    await runTurn({ runId: crypto.randomUUID(), chatId: 'fern', request: request() }, context(), turn.value)
    // Each step's prepared request (history plus the runtime context) with the input tokens the provider returned for it.
    expect(sent).toEqual([[5, 10], [7, 10]])
    expect(requests.every(value => value.messages.at(-1)?.runtimeContext)).toBe(true)
  })
})

describe('call identity', () => {
  it('gives a call id a provider repeats in a later step its own suffix, consistently for the call and its result', async () => {
    expect(uniqueCallIds([{ id: 'ollama_0', name: 'read_file', arguments: {} }, { id: 'ollama_1', name: 'read_file', arguments: {} }], [{ role: 'assistant', content: '', toolCalls: [{ id: 'ollama_0', name: 'read_file', arguments: {} }] }, { role: 'tool', toolCallId: 'ollama_0', content: 'x' }]).map(call => call.id)).toEqual(['ollama_0~2', 'ollama_1'])
    // A local model numbering from 0 in every step of one turn.
    script = (_request, index) => index < 2 ? { text: '', toolCalls: [{ id: 'ollama_0', name: 'read_file', arguments: { path: `plot-${index}.md` } }] } : { text: 'Done', toolCalls: [] }
    const turn = hooks()
    await runTurn({ runId: crypto.randomUUID(), chatId: 'fern', request: request() }, context(), turn.value)
    expect(turn.messages().map(message => message.toolCalls?.[0]?.id ?? message.toolCallId ?? null)).toEqual(['ollama_0', 'ollama_0', 'ollama_0~2', 'ollama_0~2', null])
    expect(requests[2].messages.slice(-4).map(message => message.toolCalls?.[0]?.id ?? message.toolCallId)).toEqual(['ollama_0', 'ollama_0', 'ollama_0~2', 'ollama_0~2'])
  })
})
