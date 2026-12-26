import { describe, expect, it, vi } from 'vitest'
import type { PluginBackendOperationContext } from '@valley/plugin-sdk'
import { valleyCancellationOf } from '@valley/plugin-sdk/valleyCancellation'
import type { AiChatRequest, AiStreamEvent } from '../../src/types'
import { TrajectoryRecorder, type TrajectorySink } from '../../src/backend/trajectory/recorder'
import { modelStep } from '../../src/backend/runtimes/model'
import type { StoredTrajectoryRecord, TrajectoryRecord } from '../../src/trajectory/types'

function sink(fail = false) {
  const rows = new Map<string, StoredTrajectoryRecord>(), emitted: TrajectoryRecord[] = [], writes: StoredTrajectoryRecord[] = []
  const value: TrajectorySink = {
    write: async record => { writes.push(record); if (fail) throw new Error('store unavailable'); rows.set(record.id, record) },
    emit: record => { emitted.push(record) }
  }
  return { value, rows, emitted, writes, ordered: () => [...rows.values()].sort((a, b) => a.position - b.position) }
}

function clock(start = 1000) {
  let now = start
  return { now: () => now, advance: (ms: number) => { now += ms } }
}

describe('trajectory recorder', () => {
  it('keeps record order and host timings, and passes provider tokens through unchanged', async () => {
    const store = sink(), time = clock(), log = vi.fn()
    const recorder = new TrajectoryRecorder('fern-chat', 'run-1', store.value, time.now, log)
    recorder.user({ text: 'Rename the moss note', attachments: 2, messageId: 'user-1' })
    recorder.context({ source: 'instructions', text: 'Reply briefly.', startedAt: 1000 })
    const model = recorder.model('fixture-model', { messages: [{ role: 'user', content: 'Rename the moss note' }], tools: 3 })
    time.advance(400); model.firstToken(); model.firstToken()
    time.advance(600); model.finish({ text: 'Renaming it now.', callIds: ['call-1'], inputTokens: 1200, outputTokens: 30 })
    const tool = recorder.tool({ id: 'call-1', name: 'command_execute', arguments: { command: 'files.rename', arguments: { path: 'moss.md' } } })
    time.advance(250); tool.finish(JSON.stringify({ success: true, value: { renamed: 'fern.md' } }))
    recorder.close('completed')
    await recorder.flush()
    const [user, context, step, call] = store.ordered()
    expect(store.ordered().map(record => record.kind)).toEqual(['user', 'context', 'model', 'tool'])
    expect(user).toMatchObject({ text: 'Rename the moss note', attachments: 2, messageId: 'user-1', state: 'completed' })
    expect(context).toMatchObject({ source: 'instructions', state: 'completed' })
    expect(step).toMatchObject({ state: 'completed', model: 'fixture-model', startedAt: 1000, firstTokenAt: 1400, completedAt: 2000, inputTokens: 1200, outputTokens: 30, callIds: ['call-1'], text: 'Renaming it now.' })
    expect(step).not.toHaveProperty('cachedInputTokens')
    expect(step).not.toHaveProperty('reasoningTokens')
    expect(call).toMatchObject({ state: 'completed', callId: 'call-1', modelRecordId: step.id, toolName: 'command_execute', startedAt: 2000, completedAt: 2250, resultPreview: '{"renamed":"fern.md"}' })
    expect(call.argumentsPreview).toContain('files.rename')
    expect(store.emitted.every(record => !('detail' in record))).toBe(true)
    expect(log).not.toHaveBeenCalled()
  })

  it('writes one row per change, never one per streamed chunk', async () => {
    const store = sink(), recorder = new TrajectoryRecorder('fern-chat', 'run-1', store.value, clock().now)
    const model = recorder.model('fixture-model', { messages: [], tools: 0 })
    for (let index = 0; index < 50; index++) model.firstToken()
    model.finish({ text: 'Done.', callIds: [] })
    await recorder.flush()
    expect(store.writes).toHaveLength(3)
    expect(new Set(store.writes.map(record => record.id)).size).toBe(1)
  })

  it('keeps unreported and invalid token counts unknown instead of zero', async () => {
    const store = sink(), recorder = new TrajectoryRecorder('fern-chat', 'run-1', store.value, clock().now)
    recorder.model('fixture-model', { messages: [], tools: 0 }).finish({ text: 'Hello', callIds: [], inputTokens: undefined, outputTokens: Number.NaN, cachedInputTokens: -1 })
    await recorder.flush()
    const [record] = store.ordered()
    for (const key of ['inputTokens', 'outputTokens', 'cachedInputTokens', 'reasoningTokens', 'firstTokenAt']) expect(record).not.toHaveProperty(key)
  })

  it('marks failed and cancelled steps and closes steps cut off by a stop', async () => {
    const store = sink(), time = clock(), recorder = new TrajectoryRecorder('fern-chat', 'run-1', store.value, time.now)
    recorder.model('fixture-model', { messages: [], tools: 0 }).fail(new Error('Provider unavailable'), false)
    recorder.tool({ id: 'a', name: 'command_list', arguments: {} }).finish('Error: Tool cancelled')
    recorder.tool({ id: 'b', name: 'command_describe', arguments: {} }).finish(JSON.stringify({ success: false, error: { code: 'NOT_FOUND', message: 'No such command' } }))
    recorder.tool({ id: 'c', name: 'project_command', arguments: { command: 'sleep 60' } }).fail(new Error('Runtime cancelled'), true)
    recorder.model('fixture-model', { messages: [], tools: 0 })
    recorder.tool({ id: 'd', name: 'command_execute', arguments: {} })
    time.advance(50)
    recorder.close('cancelled')
    recorder.close('failed')
    await recorder.flush()
    const records = store.ordered()
    expect(records.map(record => record.state)).toEqual(['failed', 'failed', 'failed', 'cancelled', 'cancelled', 'cancelled'])
    expect(records[2].resultPreview).toBe('No such command')
    expect(records[3].resultPreview).toBe('Runtime cancelled')
    expect(records.slice(4).every(record => record.completedAt === 1050)).toBe(true)
  })

  it('logs and drops failed writes without throwing into the turn', async () => {
    const store = sink(true), log = vi.fn(), recorder = new TrajectoryRecorder('fern-chat', 'run-1', store.value, clock().now, log)
    expect(() => recorder.user({ text: 'Hello', attachments: 0 })).not.toThrow()
    await recorder.flush()
    expect(log).toHaveBeenCalledWith('[assistant] trajectory record was not saved', expect.any(Error))
    const throwing: TrajectorySink = { write: async () => {}, emit: () => { throw new Error('emit failed') } }
    const second = new TrajectoryRecorder('fern-chat', 'run-2', throwing, clock().now, log)
    expect(() => second.tool({ id: 'x', name: 'command_list', arguments: {} }).finish('{}')).not.toThrow()
  })

  it('bounds previews and stored details', async () => {
    const store = sink(), recorder = new TrajectoryRecorder('fern-chat', 'run-1', store.value, clock().now)
    recorder.tool({ id: 'x', name: 'command_execute', arguments: { text: 'a'.repeat(5000) } }).finish('b'.repeat(20000))
    await recorder.flush()
    const [record] = store.ordered()
    expect(record.argumentsPreview!.length).toBeLessThanOrEqual(120)
    expect(record.resultPreview!.length).toBeLessThanOrEqual(240)
    expect(record.detail!.output!.length).toBe(4000)
    expect(record.detail!.truncated).toBe(true)
  })
})

describe('model bridge trajectory', () => {
  function bridge(completion: Record<string, unknown>, events: Array<Record<string, unknown>> = []) {
    const store = sink(), time = clock()
    const recorder = new TrajectoryRecorder('fern-chat', 'run-1', store.value, time.now)
    let listener!: (event: AiStreamEvent) => void
    const complete = vi.fn(async (request: AiChatRequest) => {
      for (const event of events) { time.advance(100); listener({ requestId: request.requestId!, ...event } as AiStreamEvent) }
      time.advance(100)
      return { toolCalls: [], events: [], inputTokens: 0, outputTokens: 0, latencyMs: 1, connectionId: 'fixture', ...completion }
    })
    const context = { cancellation: valleyCancellationOf(new AbortController()), api: { ai: { complete, cancel: vi.fn(async () => true), onStream: (value: typeof listener) => { listener = value; return () => {} } } } } as unknown as PluginBackendOperationContext
    const request: AiChatRequest = { requestId: 'fixture-request', provider: 'deepseek', model: 'fixture-model', messages: [{ role: 'user', content: 'Summarize fern.md' }], tools: [] }
    const run = modelStep({ request, context, onText: () => {}, trace: recorder })
    return { run, store, recorder }
  }

  it('measures first token and keeps the usage the provider streamed', async () => {
    const test = bridge({ text: 'Fern is a plant.' }, [{ type: 'text', text: 'Fern' }, { type: 'text', text: ' is a plant.' }, { type: 'usage', inputTokens: 512 }])
    await test.run
    await test.recorder.flush()
    const [record] = test.store.ordered()
    expect(record).toMatchObject({ kind: 'model', state: 'completed', startedAt: 1000, firstTokenAt: 1100, completedAt: 1400, inputTokens: 512, text: 'Fern is a plant.' })
    expect(record).not.toHaveProperty('outputTokens')
  })

  it('keeps input tokens when the provider reports input and output in separate usage events', async () => {
    const test = bridge({ text: 'Fern is a plant.', inputTokens: 16_600, outputTokens: 67 }, [{ type: 'usage', inputTokens: 16_600 }, { type: 'text', text: 'Fern is a plant.' }, { type: 'usage', outputTokens: 67 }])
    await test.run
    await test.recorder.flush()
    expect(test.store.ordered()[0]).toMatchObject({ inputTokens: 16_600, outputTokens: 67 })
  })

  it('falls back to the completion totals for a count no usage event carried', async () => {
    const test = bridge({ text: 'Fern is a plant.', inputTokens: 9000, outputTokens: 0 }, [{ type: 'text', text: 'Fern is a plant.' }, { type: 'usage', outputTokens: 40 }])
    await test.run
    await test.recorder.flush()
    expect(test.store.ordered()[0]).toMatchObject({ inputTokens: 9000, outputTokens: 40 })
  })

  it('treats a completion without usage and with zero counts as unreported', async () => {
    const test = bridge({ text: 'Fern is a plant.' })
    await test.run
    await test.recorder.flush()
    const [record] = test.store.ordered()
    expect(record).not.toHaveProperty('inputTokens')
    expect(record).not.toHaveProperty('outputTokens')
    expect(record).not.toHaveProperty('firstTokenAt')
    // Counted by the budget, never shown as reported.
    expect(record.estimated).toEqual({ input: expect.any(Number), output: expect.any(Number) })
    expect(record.estimated!.input).toBeGreaterThan(5); expect(record.estimated!.output).toBeGreaterThan(5)
    expect(test.store.emitted.some(value => 'estimated' in value)).toBe(false)
  })

  it('estimates only the count the provider left out', async () => {
    const test = bridge({ text: 'Fern is a plant.' }, [{ type: 'text', text: 'Fern is a plant.' }, { type: 'usage', inputTokens: 512 }])
    await test.run
    await test.recorder.flush()
    expect(test.store.ordered()[0].estimated).toEqual({ output: expect.any(Number) })
  })

  it('counts what a request broken off or stopped after its first words had used, and nothing for one refused outright', async () => {
    const broken = bridge({ text: 'unused' }, [{ type: 'text', text: 'Fern is' }, { type: 'usage', inputTokens: 512 }, { type: 'error', error: 'Connection lost' }])
    await expect(broken.run).rejects.toThrow('Connection lost')
    await broken.recorder.flush()
    expect(broken.store.ordered()[0]).toMatchObject({ state: 'failed', inputTokens: 512, estimated: { output: expect.any(Number) } })
    const refused = bridge({ text: 'unused' }, [{ type: 'error', error: 'Invalid key' }])
    await expect(refused.run).rejects.toThrow('Invalid key')
    await refused.recorder.flush()
    expect(refused.store.ordered()[0]).not.toHaveProperty('estimated')
    const store = sink(), recorder = new TrajectoryRecorder('fern-chat', 'run-1', store.value, clock().now)
    recorder.model('fixture-model', { messages: [{ role: 'user', content: 'Summarize fern.md' }], tools: 0 }).fail(new Error('Stopped'), true, { text: '' })
    await recorder.flush()
    expect(store.ordered()[0]).toMatchObject({ state: 'cancelled', estimated: { input: expect.any(Number) } })
  })

  it('records an empty response and its failed retry as two model steps, the last one failed', async () => {
    const test = bridge({ text: '' })
    await expect(test.run).rejects.toThrow('empty response after retrying')
    await test.recorder.flush()
    expect(test.store.ordered().map(record => [record.kind, record.state])).toEqual([['model', 'completed'], ['model', 'failed']])
  })

  it('records a failed provider request as a failed model step', async () => {
    const test = bridge({ text: 'unused' }, [{ type: 'error', error: 'Rate limited' }])
    await expect(test.run).rejects.toThrow('Rate limited')
    await test.recorder.flush()
    expect(test.store.ordered()[0]).toMatchObject({ kind: 'model', state: 'failed' })
  })
})
