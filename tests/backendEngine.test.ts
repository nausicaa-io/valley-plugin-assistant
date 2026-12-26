// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginBackendApi } from '@valley/plugin-sdk'
import { datasetFixture } from './backendDatasetFixture'
import { initBackend } from '../src/backend/runtime'
import { startRun, cancelRun, cancelAllRuns, cancelChatRuns, runDetailed, relayAiStream } from '../src/backend/engine'
import { chatStore } from '../src/backend/persistence/chatStore'
import { readAssistantUsageSummary } from '../src/backend/usageBudgets'
import { memoryFiles } from './memoryFiles'
const shared = vi.hoisted(() => ({ files: undefined as unknown as ReturnType<typeof import('./memoryFiles').memoryFiles> }))
vi.mock('../src/backend/persistence/files', async original => ({ ...await original<typeof import('../src/backend/persistence/files')>(), hostFiles: () => shared.files }))
const request = { requestId: 'one', provider: 'openai', connectionId: 'work', model: 'chosen-model', messages: [], conversationId: 'chat-one' }
const ai = { stream: vi.fn(), complete: vi.fn(), cancel: vi.fn(async () => true) }
const emit = vi.fn()
const api = { data: datasetFixture(), ai, process: { shutdown: vi.fn(async () => {}) }, rpc: { emit } } as unknown as PluginBackendApi
const month = async () => (await readAssistantUsageSummary(chatStore(api))).month
const reached = async () => {
  await shared.files.write(`${chatStore(api).base}/usage/${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}.jsonl`, `${JSON.stringify({ id: 'earlier', at: Date.now(), provider: 'openai', model: 'chosen-model', input: 1200, output: 0, cached: 0 })}\n`)
  await shared.files.write(`${chatStore(api).base}/budgets.json`, JSON.stringify({ monthlyTokens: 1000, behavior: 'pause' }))
}
beforeEach(() => { shared.files = memoryFiles(); vi.resetAllMocks(); ai.stream.mockResolvedValue(undefined); ai.cancel.mockResolvedValue(true); initBackend(api); chatStore(api).cache.usage.clear() })
afterEach(async () => { await cancelAllRuns() })
describe('Assistant shared AI client', () => {
  it('forwards the exact connection and model and relays only its own active stream', async () => {
    await startRun('/realm', request)
    expect(ai.stream).toHaveBeenCalledWith(request)
    relayAiStream(api, { requestId: 'another', type: 'text', text: 'unrelated' })
    relayAiStream(api, { requestId: 'one', type: 'text', text: 'Grüße' })
    relayAiStream(api, { requestId: 'one', type: 'done' })
    relayAiStream(api, { requestId: 'one', type: 'text', text: 'late' })
    expect(emit.mock.calls).toEqual([['stream', { requestId: 'one', type: 'text', text: 'Grüße' }], ['stream', { requestId: 'one', type: 'done' }]])
    expect(await cancelRun('one')).toBe(false)
  })
  it('rejects duplicate IDs and drains cancellation before completing deletion', async () => {
    let finish!: (value: boolean) => void
    ai.cancel.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await startRun('/realm', request)
    await expect(startRun('/realm', request)).rejects.toThrow('already running')
    let deleted = false
    const stopping = cancelChatRuns('chat-one').then(() => { deleted = true })
    await Promise.resolve()
    expect(deleted).toBe(false)
    finish(true); await stopping
    expect(await cancelRun('one')).toBe(false)
  })
  it('does not cancel conversations outside the deleted chat', async () => {
    await startRun('/realm', request)
    await startRun('/realm', { ...request, requestId: 'two', conversationId: 'chat-two' })
    await cancelChatRuns('chat-one')
    expect(ai.cancel.mock.calls).toEqual([['one']])
  })
  it('keeps old streams and cancellations on their captured backend', async () => {
    await startRun('/realm', request)
    const replacement = { ai: { cancel: vi.fn() }, rpc: { emit: vi.fn() } } as unknown as PluginBackendApi
    initBackend(replacement)
    relayAiStream(replacement, { requestId: 'one', type: 'text', text: 'wrong owner' })
    await cancelRun('one')
    expect(replacement.rpc.emit).not.toHaveBeenCalled()
    expect(replacement.ai.cancel).not.toHaveBeenCalled()
    expect(ai.cancel).toHaveBeenCalledWith('one')
  })
  it('settles rejected starts with a visible error and terminal event', async () => {
    ai.stream.mockRejectedValue(new Error('Permission denied'))
    await startRun('/realm', request)
    expect(emit.mock.calls).toEqual([
      ['stream', { requestId: 'one', type: 'error', error: 'Permission denied' }],
      ['stream', { requestId: 'one', type: 'done', finishReason: 'error' }]
    ])
  })
  it('preserves complete tool results and detailed usage supplied by core', async () => {
    const result = { text: '', toolCalls: [{ id: 'call', name: 'read', arguments: { path: 'example.ts' } }], inputTokens: 10, outputTokens: 4, connectionId: 'work', events: [], latencyMs: 10 }
    ai.complete.mockResolvedValue(result)
    expect(await runDetailed('/realm', request)).toEqual(result)
    expect(ai.complete).toHaveBeenCalledWith(request)
  })
  it('asks no model while the budget holds, streamed or not, and says why', async () => {
    await reached()
    await startRun('/realm', request)
    expect(emit.mock.calls).toEqual([
      ['stream', { requestId: 'one', type: 'error', error: expect.stringContaining('The monthly cap of 1,000 tokens is reached.') }],
      ['stream', { requestId: 'one', type: 'done', finishReason: 'error' }]
    ])
    await expect(runDetailed('/realm', { ...request, requestId: 'two' })).rejects.toMatchObject({ code: 'BUDGET_PAUSED' })
    expect(ai.stream).not.toHaveBeenCalled(); expect(ai.complete).not.toHaveBeenCalled()
    expect(await month()).toMatchObject({ calls: 1, inputTokens: 1200 })
  })
  it('counts what a streamed and a detailed request used', async () => {
    await startRun('/realm', request)
    relayAiStream(api, { requestId: 'one', type: 'text', text: 'Grüße' })
    relayAiStream(api, { requestId: 'one', type: 'usage', inputTokens: 30 })
    relayAiStream(api, { requestId: 'one', type: 'usage', outputTokens: 7 })
    relayAiStream(api, { requestId: 'one', type: 'done' })
    await vi.waitFor(async () => expect(await month()).toMatchObject({ calls: 1, inputTokens: 30, outputTokens: 7 }))
    ai.complete.mockResolvedValue({ text: 'Fern', toolCalls: [], inputTokens: 10, outputTokens: 4, connectionId: 'work', events: [], latencyMs: 10 })
    await runDetailed('/realm', request)
    expect(await month()).toMatchObject({ calls: 2, inputTokens: 40, outputTokens: 11 })
  })
  it('counts a stopped stream by estimate, and nothing for one that never started', async () => {
    ai.stream.mockRejectedValueOnce(new Error('Permission denied'))
    await startRun('/realm', request)
    expect((await month()).calls).toBe(0)
    await startRun('/realm', { ...request, messages: [{ role: 'user', content: 'Count the ferns' }] })
    relayAiStream(api, { requestId: 'one', type: 'text', text: 'There are' })
    await cancelRun('one')
    const used = await month()
    expect(used.calls).toBe(1)
    expect(used.inputTokens).toBeGreaterThan(0); expect(used.outputTokens).toBeGreaterThan(0)
  })
  it('forwards cancellation of a detailed completion and waits for the cancel acknowledgement', async () => {
    let finish!: (value: unknown) => void
    ai.complete.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const controller = new AbortController()
    const running = runDetailed('/realm', request, controller)
    await vi.waitFor(() => expect(ai.complete).toHaveBeenCalledOnce())
    controller.abort()
    expect(ai.cancel).toHaveBeenCalledWith('one')
    finish({ text: '' }); await running
  })
})
