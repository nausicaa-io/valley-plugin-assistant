import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginBackendApi } from '@valley/plugin-sdk'
import type { SessionSnapshot } from '../../src/contracts/execution'
import { ChannelReplyService } from '../../src/backend/channels/replies'
import { ChannelActions } from '../../src/backend/channels/actions'
import { ChannelBus } from '../../src/backend/channels/bus'
import { DeliveryQueue } from '../../src/backend/channels/deliveryQueue'
import { initBackend } from '../../src/backend/runtime'
import { memoryChannels, memoryStore } from '../memoryFiles'

beforeEach(() => initBackend({} as PluginBackendApi))
function session(): SessionSnapshot {
  return { conversationId: 'fern', revision: 1, state: 'IDLE', runId: null, streamingText: '', queue: [], paused: false, error: null, context: null, thread: {
    id: 'fern', title: 'Fern', createdAt: 1, updatedAt: 1, source: 'telegram', channelId: 'bot', chatRef: '123', channelSenderId: 'sender', channelTopicId: 'topic',
    messages: [{ id: 'input', role: 'user', content: 'Moss' }, { id: 'output', role: 'assistant', content: 'A fern grows here.' }]
  } }
}
/** The conversation exists: its chat file is saved (a deleted conversation's buttons do nothing). */
async function chats() { const store = memoryStore(); await store.writeMeta('fern', { id: 'fern', title: 'Fern', createdAt: 1, updatedAt: 1 }); return store }
async function fixture() {
  const repository = memoryChannels(), queue = new DeliveryQueue(repository), store = await chats()
  const dispatch = vi.fn(async (input: Parameters<ChannelBus['send']>[0]) => [`remote:${input.id}`])
  const bus = { send: (input: Parameters<ChannelBus['send']>[0]) => queue.send(input, () => dispatch(input)) }
  return { repository, store, dispatch, service: new ChannelReplyService(repository, bus, () => store), bus }
}

describe('durable automatic channel replies', () => {
  it('delivers the reply that ends a turn once, as text, with its own delivery identity', async () => {
    const { service, dispatch } = await fixture(), value = session()
    value.thread!.messages[0].attachmentFiles = [{ fileName: 'note.ogg', path: 'note', kind: 'audio', metadata: { media: 'voice' } }]
    const first = await service.deliver(value)
    expect(first.errors).toEqual([])
    await service.deliver(value)
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(dispatch.mock.calls[0][0]).toMatchObject({ id: 'reply:fern:output', content: { type: 'text', text: 'A fern grows here.' } })
  })
  it('binds persisted plan choices to the source sender and delivered message across repeated projections', async () => {
    const { service, repository, store, dispatch } = await fixture(), value = session()
    value.thread!.plan = { id: 'plan', revision: 2, artifactHash: 'artifact', instructionSnapshotId: 'instructions', status: 'review', text: 'Plan' }
    await service.deliver(value)
    await service.deliver(value)
    expect(dispatch).toHaveBeenCalledTimes(2)
    const buttons = dispatch.mock.calls[1][0]
    expect(buttons.content.type).toBe('buttons')
    if (buttons.content.type !== 'buttons') throw new Error('Missing plan buttons')
    const actions = new ChannelActions(repository, () => store), run = vi.fn(async () => {})
    const actor = { channelId: 'bot', chatRef: '123', senderId: 'sender', messageId: `remote:${buttons.id}` }
    const choice = buttons.content.choices[0].value
    expect(await actions.consume(choice, { ...actor, messageId: 'another message' }, run)).toBe(false)
    expect(await actions.consume(choice, { ...actor, senderId: 'other sender' }, run)).toBe(false)
    expect(await actions.consume(choice, actor, run)).toBe(true)
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ kind: 'plan.approve', revision: 2, artifactHash: 'artifact', instructionSnapshotId: 'instructions' }), actor)
  })
  it('does not activate callbacks until their provider receipt is bound', async () => {
    const store = await chats(), actions = new ChannelActions(memoryChannels(), () => store)
    const actor = { channelId: 'bot', chatRef: '123', senderId: 'sender' }
    const handle = await actions.issue({ kind: 'plan.refine', conversationId: 'fern', planId: 'plan', revision: 1, artifactHash: 'a', instructionSnapshotId: 'i' }, actor, true)
    const run = vi.fn(async () => {})
    expect(await actions.consume(handle, { ...actor, messageId: 'm' }, run)).toBe(false)
    await actions.bindMessage('bot', handle, 'm')
    expect(await actions.consume(handle, { ...actor, messageId: 'm' }, run)).toBe(true)
  })
})
