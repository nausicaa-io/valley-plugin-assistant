import { describe, expect, it, vi } from 'vitest'
import { channelFixture, createBackendChannelFixture } from './backendChannelFixture'
import type { RuntimeHooks } from '../src/backend/runtimes'
import type { ChannelMessage } from '../src/types'
import type { StoredTrajectoryRecord } from '../src/trajectory/types'

const incoming = (patch: Partial<ChannelMessage> = {}): ChannelMessage => ({ channelId: 'telegram', chatRef: '123', senderId: 'sender', providerEventId: 'event-1', providerMessageId: 'message-1', from: 'sender', text: 'Describe moss', receivedAt: 1, ...patch } as ChannelMessage)
// The chat's trajectory.jsonl as written: the latest line of each record, in recording order.
const rows = async (_fixture: unknown, conversationId: string) => {
  const text = channelFixture.files.text(`/realm/.valley/plugins/data/nausicaa.assistant/chats/${conversationId}/trajectory.jsonl`) ?? ''
  const latest = new Map<string, StoredTrajectoryRecord>()
  for (const line of text.split('\n').filter(Boolean)) { const record = JSON.parse(line) as StoredTrajectoryRecord; latest.set(record.id, record) }
  return [...latest.values()].sort((a, b) => a.position - b.position)
}

describe('turn trajectory recording', () => {
  it('records the user input, injected instructions and the runtime steps of a turn, and an in-turn clear removes them', async () => {
    const { runtime, data } = createBackendChannelFixture()
    channelFixture.infer.mockImplementationOnce(async (_input: unknown, _context: unknown, hooks: RuntimeHooks) => {
      const step = hooks.trajectory!.model('fixture-model', { messages: [], tools: 1 })
      step.finish({ text: '', callIds: ['call-1'], inputTokens: 300, outputTokens: 12 })
      hooks.trajectory!.tool({ id: 'call-1', name: 'command_list', arguments: { filter: 'moss' } }).finish(JSON.stringify({ success: true, value: [] }))
      hooks.event({ type: 'message', message: { role: 'assistant', content: 'Moss holds water.' } })
    })
    const accepted = await runtime.inbound('telegram', incoming())
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(accepted.conversationId)?.state).toBe('IDLE'))
    await vi.waitFor(async () => expect((await rows(data, accepted.conversationId)).map(record => record.kind)).toEqual(['user', 'context', 'model', 'tool']))
    const [user, context, model, tool] = await rows(data, accepted.conversationId)
    expect(user).toMatchObject({ text: 'Describe moss', messageId: expect.any(String) })
    expect(context).toMatchObject({ source: 'instructions', state: 'completed' })
    expect(model).toMatchObject({ inputTokens: 300, outputTokens: 12, state: 'completed' })
    expect(tool).toMatchObject({ modelRecordId: model.id, state: 'completed' })
    expect(new Set([user, context, model, tool].map(record => record.turnId)).size).toBe(1)

    await runtime.inbound('telegram', incoming({ text: '/clear', providerEventId: 'clear' }))
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(accepted.conversationId)?.thread?.messages.at(-1)?.content).toContain('Conversation cleared'))
    await vi.waitFor(async () => expect(await rows(data, accepted.conversationId)).toEqual([]))
  })

  it('closes steps still running when the turn fails', async () => {
    const { runtime, data } = createBackendChannelFixture()
    channelFixture.infer.mockImplementationOnce(async (_input: unknown, _context: unknown, hooks: RuntimeHooks) => {
      hooks.trajectory!.tool({ id: 'call-2', name: 'project_command', arguments: { command: 'sleep 60' } })
      throw new Error('Provider temporarily unavailable')
    })
    const failed = await runtime.inbound('telegram', incoming({ providerEventId: 'event-2' }))
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(failed.conversationId)?.state).toBe('FAILED'))
    await vi.waitFor(async () => expect((await rows(data, failed.conversationId)).at(-1)).toMatchObject({ kind: 'tool', state: 'failed' }))
  })
})
