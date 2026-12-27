import { describe, expect, it, vi } from 'vitest'
import { channelFixture, createBackendChannelFixture } from './backendChannelFixture'
import { assertCommandOutput } from './commandContracts'
import { protectedMessage } from '../src/backend/engine/service'
import { SUMMARY_OPEN_TAG } from '../src/backend/context/compaction'
import { compactionThreshold } from '../src/backend/context/limits'
import { trajectoryDetail, trajectorySink } from '../src/backend/trajectory/store'
import { TrajectoryRecorder } from '../src/backend/trajectory/recorder'
import { chatStore } from '../src/backend/persistence/chatStore'
import type { RuntimeHooks, TurnInput } from '../src/backend/runtimes'
import type { AiChatThread, AiMessage, AiStreamEvent } from '../src/types'

// The fixture's model has a 32,000-token window (its provider list), so the threshold is 25,600 tokens.
const WINDOW = 32000

/** A saved chat with `turns` older turns of about `size` characters each. */
function thread(id: string, turns: number, size = 7000): AiChatThread {
  const messages: AiMessage[] = Array.from({ length: turns }, (_, index) => [
    { id: `u${index}`, role: 'user' as const, content: `Survey plot ${index}` },
    { id: `a${index}`, role: 'assistant' as const, content: `Plot ${index}: ` + 'moss and fern '.repeat(Math.ceil(size / 14)).slice(0, size) }
  ]).flat()
  return { id, title: 'Survey', titleOrigin: 'manual', createdAt: 1, updatedAt: 1, messages }
}
const until = (predicate: () => boolean) => vi.waitFor(() => { if (!predicate()) throw new Error('waiting') })
function withStreams(api: ReturnType<typeof createBackendChannelFixture>['api']) {
  const listeners = new Set<(event: AiStreamEvent) => void>()
  Object.assign(api.ai, { onStream: (listener: (event: AiStreamEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener) }, cancel: vi.fn(async () => true) })
  return listeners
}

describe('compaction through the turn service', () => {
  it('sends the runtime context after the history, compacts at the threshold and shows the context after it', async () => {
    const { runtime, api, emit } = createBackendChannelFixture()
    withStreams(api)
    vi.mocked(api.ai.complete).mockResolvedValue({ text: '## Primary Request and Intent\n- Survey every plot.', toolCalls: [], inputTokens: 26000, outputTokens: 50 } as never)
    const chat = thread('survey', 12)
    channelFixture.threads.set(chat.id, chat)
    const prepared: Array<TurnInput['request']> = []
    channelFixture.infer.mockImplementationOnce(async (input: TurnInput, _context: unknown, hooks: RuntimeHooks) => {
      const request = await hooks.prepare!(input.request)
      prepared.push(request)
      hooks.usage!(request, 9000)
      hooks.event({ type: 'message', message: { role: 'assistant', content: 'All plots surveyed.' } })
    })
    await runtime.submit({ id: 'turn-1', conversationId: chat.id, text: 'Summarise the survey', thread: chat })
    await until(() => runtime.coordinator.snapshot(chat.id)?.state === 'IDLE')
    const [request] = prepared
    // System prompt first without the changing access details, the runtime context last.
    expect(request.messages[0].role).toBe('system')
    expect(request.messages[0].content).not.toContain('Authorized working directory')
    expect(request.messages.at(-1)).toMatchObject({ runtimeContext: true, content: expect.stringContaining('Authorized working directory: /realm') })
    expect(request.tools?.map(tool => tool.name)).toContain('output_read')
    // The 12 older turns crossed the threshold: they were summarised and the recent tail kept verbatim.
    expect(api.ai.complete).toHaveBeenCalledOnce()
    expect(vi.mocked(api.ai.complete).mock.calls[0][0]).toMatchObject({ operation: 'assistant.compaction' })
    expect(request.messages[1].content).toContain(SUMMARY_OPEN_TAG)
    expect(request.messages.at(-2)).toMatchObject({ role: 'user', content: 'Summarise the survey' })
    const states = emit.mock.calls.filter(([name]) => name === 'session.changed').map(([, value]) => value.session.state)
    expect(states).toContain('COMPACTING')
    expect(emit.mock.calls.filter(([name]) => name === 'compaction').map(([, value]) => value.event.stage)).toEqual(['start', 'summary', 'end'])
    // The chip shows the measured context once the provider reported it; it is saved with the anchor for the next turn.
    const log = await runtime.store.log(chat.id)
    expect(log.context).toMatchObject({ inputTokens: 9000, estimated: false, capacity: WINDOW })
    // The snapshot of a chat that has run is what the command declares, with the parts of its context.
    const snapshot = assertCommandOutput('session.snapshot', await runtime.coordinator.load(chat.id))
    expect(snapshot?.context?.breakdown).toEqual({ systemTokens: expect.any(Number), toolsTokens: expect.any(Number), messageTokens: expect.any(Number) })
    expect(log.contextAnchor).toMatchObject({ inputTokens: 9000 })
    expect(log.compaction.records).toEqual([expect.objectContaining({ reason: 'threshold', outcome: 'completed' })])
    expect(log.compaction.records[0].contextAfter!).toBeLessThan(compactionThreshold(WINDOW))
    // The history itself is complete.
    expect(log.messages.filter(message => message.role === 'user').map(message => message.content).slice(0, 2)).toEqual(['Survey plot 0', 'Survey plot 1'])
  })

  it('spills a long tool result, lets the model read on with output_read and shows the whole result in the Step tab', async () => {
    const { runtime, api } = createBackendChannelFixture()
    withStreams(api)
    const chat = thread('spill', 1, 100)
    channelFixture.threads.set(chat.id, chat)
    const full = Array.from({ length: 3000 }, (_, index) => `row ${index}: moss`).join('\n')
    let read: unknown
    channelFixture.infer.mockImplementationOnce(async (_input: TurnInput, _context: unknown, hooks: RuntimeHooks) => {
      hooks.event({ type: 'message', message: { role: 'assistant', content: 'Reading.', toolCalls: [{ id: 'k9', name: 'files_read', arguments: { path: 'rows.md' } }] } })
      const spilled = await hooks.spill!({ id: 'k9', name: 'files_read', arguments: {} }, full)
      hooks.event({ type: 'message', message: { role: 'tool', toolCallId: 'k9', name: 'files_read', content: spilled.content, spill: spilled.spill } })
      read = JSON.parse(await hooks.tool({ id: 'r1', name: 'output_read', arguments: { callId: 'k9', offset: 0, limit: 100 } }))
      hooks.event({ type: 'message', message: { role: 'assistant', content: 'Three thousand rows.' } })
    })
    await runtime.submit({ id: 'turn-1', conversationId: chat.id, text: 'Count the rows', thread: chat })
    await until(() => runtime.coordinator.snapshot(chat.id)?.state === 'IDLE')
    expect(read).toMatchObject({ success: true, value: { text: full.slice(0, 100), offset: 0, nextOffset: 100, totalBytes: full.length } })
    const log = await runtime.store.log(chat.id), tool = log.messages.find(message => message.toolCallId === 'k9')!
    expect(tool.spill).toEqual({ file: 'k9.txt', bytes: full.length, chars: full.length })
    expect(tool.content).toContain('Full result stored at: .valley/plugins/data/nausicaa.assistant/chats/spill/outputs/k9.txt')
    expect(channelFixture.files.text(`${runtime.store.outputsDir(chat.id)}/k9.txt`)).toBe(full)
    // The trajectory keeps the result once: its record names the stored file and holds no copy of the output.
    const recorder = new TrajectoryRecorder(chat.id, 'run', trajectorySink({ storage: {} as never, rpc: { emit: () => {} } }, runtime.store))
    recorder.tool({ id: 'k9', name: 'files_read', arguments: { path: 'rows.md' } }).finish(full, tool.spill)
    recorder.close('completed'); await recorder.flush()
    const line = channelFixture.files.text(`${runtime.store.file(chat.id, 'trajectory.jsonl')}`)!.trim().split('\n').at(-1)!
    expect(JSON.parse(line)).toMatchObject({ callId: 'k9', spill: { file: 'k9.txt', bytes: full.length, chars: full.length }, detail: { outputChars: full.length } })
    expect(JSON.parse(line).detail.output).toBeUndefined()
    expect(line).not.toContain('row 2999: moss')
    expect(line.length).toBeLessThan(1500)
    // The Step tab reads the whole result from the stored file, with its size and path, also from a store opened afresh (a restart).
    const stored = { outputChars: full.length, outputBytes: full.length, outputPath: '.valley/plugins/data/nausicaa.assistant/chats/spill/outputs/k9.txt' }
    for (const store of [runtime.store, chatStore(api, '/realm')]) {
      const detail = await trajectoryDetail(chat.id, `${chat.id}:run:0`, log.messages, store)
      expect(detail).toMatchObject({ ...stored, output: full })
      expect(detail?.outputMissing).toBeUndefined()
    }
    // A record whose message is not saved yet still finds the stored file through its own reference.
    expect(await trajectoryDetail(chat.id, `${chat.id}:run:0`, [], runtime.store)).toMatchObject({ ...stored, output: full })
    // With the file gone the detail says so, with the size it had, and never falls back to the model's preview.
    await channelFixture.files.remove(`${runtime.store.outputsDir(chat.id)}/k9.txt`)
    const gone = await trajectoryDetail(chat.id, `${chat.id}:run:0`, log.messages, chatStore(api, '/realm'))
    expect(gone).toMatchObject({ ...stored, outputMissing: true })
    expect(gone?.output).toBeUndefined()
  })

  it('compacts now on request, records a failed summary as an error and leaves the conversation usable', async () => {
    const { runtime, api } = createBackendChannelFixture()
    withStreams(api)
    const chat = thread('manual', 5, 200)
    channelFixture.threads.set(chat.id, chat)
    await runtime.submit({ id: 'turn-1', conversationId: chat.id, text: 'Hello', thread: chat })
    await until(() => runtime.coordinator.snapshot(chat.id)?.state === 'IDLE')
    vi.mocked(api.ai.complete).mockRejectedValueOnce(new Error('Provider unavailable'))
    expect(await runtime.compact(chat.id)).toMatchObject({ outcome: 'failed', compaction: { reason: 'manual', error: 'Provider unavailable' } })
    expect((await runtime.store.log(chat.id)).errors).toEqual([expect.objectContaining({ source: 'compaction', message: 'Provider unavailable' })])
    expect(runtime.coordinator.snapshot(chat.id)).toMatchObject({ state: 'IDLE', error: null })
    vi.mocked(api.ai.complete).mockResolvedValueOnce({ text: '## Primary Request and Intent\n- Survey.', toolCalls: [] } as never)
    expect(await runtime.compact(chat.id)).toMatchObject({ outcome: 'completed', compaction: { reason: 'manual', outcome: 'completed' } })
    expect(await runtime.compact(chat.id)).toEqual({ outcome: 'nothing' })
    // A compaction run adds no message; the next turn runs normally on the compacted history.
    expect((await runtime.store.log(chat.id)).messages.filter(message => message.role === 'user').map(message => message.content)).toEqual([...chat.messages.filter(message => message.role === 'user').map(message => message.content), 'Hello'])
    await runtime.submit({ id: 'turn-2', conversationId: chat.id, text: 'Next', thread: chat })
    await until(() => runtime.coordinator.snapshot(chat.id)?.state === 'IDLE' && channelFixture.infer.mock.calls.length === 2)
    await expect(runtime.compact('missing-chat')).rejects.toThrow('unavailable')
  })

  it('protects the call a pending plan review or an open or just answered question depends on', () => {
    const messages: AiMessage[] = [
      { id: 'a1', role: 'assistant', content: '', toolCalls: [{ id: 'p', name: 'present_plan', arguments: {} }] },
      { id: 'a2', role: 'assistant', content: '', toolCalls: [{ id: 'q', name: 'ask_user', arguments: {} }] }
    ]
    const base: AiChatThread = { id: 'c', title: 'c', createdAt: 1, updatedAt: 1, messages }
    expect(protectedMessage(base)).toBeUndefined()
    expect(protectedMessage({ ...base, plan: { id: 'plan', revision: 1, status: 'review' } as never })).toBe('a1')
    expect(protectedMessage({ ...base, plan: { id: 'plan', revision: 1, status: 'approved' } as never })).toBeUndefined()
    expect(protectedMessage({ ...base, question: { id: 'q', short: '0f8fad5bd9cb', messageId: 'question:q', askedAt: 1, question: 'Which?', options: [{ label: 'A' }, { label: 'B' }], allowOther: true } })).toBe('a2')
    expect(protectedMessage(base, { questionId: 'q' })).toBe('a2')
  })
})
