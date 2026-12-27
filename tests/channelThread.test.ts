import { describe, expect, it, vi } from 'vitest'
import { channelFixture, createBackendChannelFixture } from './backendChannelFixture'
import { channelConversationId } from '../src/backend/channels/conversation'
import { DeliveryRejected, type OutboundDelivery } from '../src/backend/channels/deliveryQueue'
import type { AiChatThread, ChannelMessage } from '../src/types'

const incoming = (patch: Partial<ChannelMessage> = {}): ChannelMessage => ({ channelId: 'telegram', chatRef: '123', senderId: 'sender', providerEventId: 'event-1', providerMessageId: 'message-1', from: 'Fern', text: 'hi', ts: Date.now(), ...patch })
const settled = async (runtime: ReturnType<typeof createBackendChannelFixture>['runtime'], id: string) => {
  await vi.waitFor(() => expect(runtime.coordinator.snapshot(id)?.state).toBe('IDLE'))
  await vi.waitFor(() => expect(channelFixture.threads.get(id)?.messages.at(-1)?.role).toBe('assistant'))
}

describe('backend-owned remote conversations', () => {
  it('stops a running channel turn when /stop arrives instead of queueing it, and answers a repeated event once', async () => {
    const { runtime } = createBackendChannelFixture()
    let started = false
    channelFixture.infer.mockImplementationOnce(async (_input: unknown, context: { cancellation?: AbortSignal }) => { started = true; await new Promise((_resolve, reject) => context.cancellation?.addEventListener('abort', () => reject(new Error('stopped')), { once: true })) })
    const turn = await runtime.inbound('telegram', incoming({ text: 'Count all the ferns', chatType: 'private' }))
    await vi.waitFor(() => expect(started).toBe(true))
    await runtime.inbound('telegram', incoming({ text: '/stop', providerEventId: 'stop-1', providerMessageId: 'stop-1', chatType: 'private' }))
    await vi.waitFor(() => expect(['INTERRUPTED', 'IDLE', 'FAILED']).toContain(runtime.coordinator.snapshot(turn.conversationId)?.state))
    const answers = () => channelFixture.dispatch.mock.calls.filter(call => (call[1] as { text?: string })?.text === 'Stopped.')
    await vi.waitFor(() => expect(answers()).toHaveLength(1))
    expect(runtime.coordinator.snapshot(turn.conversationId)!.queue.some(item => item.text === '/stop')).toBe(false)
    await runtime.inbound('telegram', incoming({ text: '/stop', providerEventId: 'stop-1', providerMessageId: 'stop-1', chatType: 'private' }))
    expect(answers()).toHaveLength(1)
    expect(channelFixture.infer).toHaveBeenCalledOnce()
  })

  it('ends with /stop also what the phone sent after the running turn, but not what the person typed in Valley', async () => {
    const { runtime } = createBackendChannelFixture()
    channelFixture.infer.mockImplementationOnce(async (_input: unknown, context: { cancellation?: AbortSignal }) => { await new Promise((_resolve, reject) => context.cancellation?.addEventListener('abort', () => reject(new Error('stopped')), { once: true })) })
    const { conversationId } = await runtime.inbound('telegram', incoming({ text: 'Count all the ferns', chatType: 'private' }))
    await vi.waitFor(() => expect(channelFixture.infer).toHaveBeenCalledOnce())
    await runtime.inbound('telegram', incoming({ text: 'Delete the old lists', providerEventId: 'event-2', chatType: 'private' }))
    await runtime.submit({ id: 'typed-1', conversationId, text: 'Sort the beds', place: 'valley' })
    await runtime.inbound('telegram', incoming({ text: '/stop', providerEventId: 'stop-1', chatType: 'private' }))
    expect(runtime.coordinator.snapshot(conversationId)!.queue.map(turn => turn.text)).toEqual(['Sort the beds'])
    await runtime.inbound('telegram', incoming({ text: 'Water the beds', providerEventId: 'event-3', chatType: 'private' }))
    await vi.waitFor(() => expect(channelFixture.infer).toHaveBeenCalledTimes(3))
    await settled(runtime, conversationId)
    expect(channelFixture.threads.get(conversationId)!.messages.filter(message => message.role === 'user').map(message => message.displayContent ?? message.content)).toEqual(['Count all the ferns', 'Water the beds', 'Sort the beds'])
  })

  it('answers the next message after a /stop that came while the last answer was still on its way', async () => {
    const { runtime } = createBackendChannelFixture()
    let arrive!: () => void
    const { conversationId } = await runtime.inbound('telegram', incoming({ text: 'Hello', chatType: 'private' }))
    await settled(runtime, conversationId)
    await vi.waitFor(() => expect(channelFixture.dispatch).toHaveBeenCalled())
    channelFixture.dispatch.mockClear()
    let finish!: () => void
    const run = channelFixture.infer.getMockImplementation()!
    channelFixture.infer.mockImplementationOnce(async (...args: unknown[]) => { await new Promise<void>(resolve => { finish = resolve }); return run(...args) })
    channelFixture.dispatch.mockImplementationOnce(async () => { await new Promise<void>(resolve => { arrive = resolve }); return ['7'] })
    await runtime.inbound('telegram', incoming({ text: 'Count all the ferns', providerEventId: 'event-2', chatType: 'private' }))
    await vi.waitFor(() => expect(finish).toBeDefined())
    await runtime.inbound('telegram', incoming({ text: 'Delete the old lists', providerEventId: 'event-3', chatType: 'private' }))
    finish()
    await vi.waitFor(() => expect(arrive).toBeDefined())
    const runs = channelFixture.infer.mock.calls.length
    const stopping = runtime.inbound('telegram', incoming({ text: '/stop', providerEventId: 'stop-1', chatType: 'private' }))
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(conversationId)).toMatchObject({ paused: true, queue: [] }))
    arrive()
    await stopping
    await runtime.inbound('telegram', incoming({ text: 'Water the beds', providerEventId: 'event-4', chatType: 'private' }))
    await vi.waitFor(() => expect(channelFixture.infer).toHaveBeenCalledTimes(runs + 1))
    await settled(runtime, conversationId)
    expect(channelFixture.threads.get(conversationId)!.messages.filter(message => message.role === 'user').map(message => message.displayContent ?? message.content)).toEqual(['Hello', 'Count all the ferns', 'Water the beds'])
  })

  it('says "Stopped" for a message that /stop ended before it became a turn', async () => {
    const { runtime } = createBackendChannelFixture()
    const said = () => channelFixture.dispatch.mock.calls.map(call => (call[1] as { text?: string })?.text).filter(text => /stop|nothing/i.test(text ?? ''))
    await runtime.inbound('telegram', incoming({ text: '/stop', providerEventId: 'stop-1', chatType: 'private', stoppedWaiting: true }))
    await runtime.inbound('telegram', incoming({ text: '/stop', providerEventId: 'stop-2', chatType: 'private' }))
    await vi.waitFor(() => expect(said()).toEqual(['Stopped.', 'Nothing is running in this chat.']))
  })

  it('tells the model what it can write and which skills it has in one system prompt that stays the same between turns', async () => {
    const { runtime } = createBackendChannelFixture()
    const prompts: string[] = [], tools: string[][] = []
    channelFixture.infer.mockImplementation(async (input: { request: { messages: Array<{ role: string; content: string }>; tools?: Array<{ name: string }> } }) => { prompts.push(input.request.messages[0].content); tools.push((input.request.tools ?? []).map(tool => tool.name)) })
    const first = await runtime.inbound('telegram', incoming())
    await vi.waitFor(() => expect(prompts).toHaveLength(1))
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(first.conversationId)?.state).toBe('IDLE'))
    await runtime.inbound('telegram', incoming({ providerEventId: 'event-2', providerMessageId: 'message-2', text: 'and the ferns?' }))
    await vi.waitFor(() => expect(prompts).toHaveLength(2))
    expect(prompts[1]).toBe(prompts[0])
    expect(prompts[0]).toContain('## What you can write')
    expect(prompts[0]).toContain('This conversation is a Telegram chat')
    expect(prompts[0]).toContain('![[report.pdf#page=3]]')
    expect(prompts[0]).toContain('## Skills')
    expect(prompts[0]).toContain('- `summarize`: ')
    // A channel chat has no project and the fixture's model no web access: those skills are not offered.
    expect(prompts[0]).not.toContain('`review`'); expect(prompts[0]).not.toContain('`research`')
    expect(tools[0]).toContain('skill')
  })


  it('replaces cumulative streaming snapshots instead of repeating text', async () => {
    const { runtime, emit } = createBackendChannelFixture()
    channelFixture.infer.mockImplementationOnce(async (_input, _context, hooks) => {
      hooks.event({ type: 'text', text: 'Moss' })
      await new Promise(resolve => setTimeout(resolve, 120))
      hooks.event({ type: 'text', text: 'Moss retains water.' })
      hooks.event({ type: 'message', message: { role: 'assistant', content: 'Moss retains water.' } })
    })
    const accepted = await runtime.inbound('telegram', incoming())
    await settled(runtime, accepted.conversationId)
    const snapshots = emit.mock.calls.filter(([name, value]) => name === 'session.changed' && value.event.type === 'stream').map(([, value]) => value.session.streamingText)
    expect(snapshots).toEqual(['Moss', 'Moss retains water.'])
  })

  it('runs a fresh authenticated message after a failure without replaying the failed turn', async () => {
    const { runtime, data } = createBackendChannelFixture()
    channelFixture.infer.mockRejectedValueOnce(new Error('Provider temporarily unavailable'))
    const failed = await runtime.inbound('telegram', incoming())
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(failed.conversationId)?.state).toBe('FAILED'))
    await runtime.close()
    const restored = createBackendChannelFixture(data).runtime
    await restored.restore()
    // The failure is recorded, so a start does not read the chat again; its state is there when it is used.
    expect(restored.coordinator.snapshot(failed.conversationId)).toBeNull()
    expect(await restored.store.running()).toEqual([])
    expect(await restored.coordinator.load(failed.conversationId)).toMatchObject({ state: 'FAILED', error: 'Error: Provider temporarily unavailable' })
    await restored.inbound('telegram', incoming({ text: 'Describe the canopy', providerEventId: 'fresh' }))
    await settled(restored, failed.conversationId)
    expect(channelFixture.infer).toHaveBeenCalledTimes(2)
    const users = restored.coordinator.snapshot(failed.conversationId)!.thread!.messages.filter(message => message.role === 'user')
    expect(users.map(message => message.content)).toEqual(['hi', 'Describe the canopy'])
    // The failed turn told the sender it failed; the fresh message got its own reply.
    await vi.waitFor(() => expect(channelFixture.dispatch).toHaveBeenCalledTimes(2))
    expect(JSON.stringify(channelFixture.dispatch.mock.calls[0])).toContain('This request failed and did not finish: Provider temporarily unavailable')
  })

  it('tells the Telegram sender in a plain reply when the turn fails, and shows the same reply in place of the error notice', async () => {
    const { runtime } = createBackendChannelFixture()
    channelFixture.infer.mockRejectedValueOnce(new Error('INVALID_INPUT: Invalid command input'))
    const failed = await runtime.inbound('telegram', incoming())
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(failed.conversationId)?.state).toBe('FAILED'))
    await vi.waitFor(() => expect(channelFixture.dispatch).toHaveBeenCalledOnce())
    expect(JSON.stringify(channelFixture.dispatch.mock.calls[0])).toContain('This request failed and did not finish: INVALID_INPUT: Invalid command input')
    const snapshot = runtime.coordinator.snapshot(failed.conversationId)!
    expect(snapshot.thread!.messages.at(-1)).toMatchObject({ role: 'assistant', error: true, failure: snapshot.error })
  })

  it.each(['FAILED', 'INTERRUPTED'] as const)('runs a new typed message after a restored %s turn without replay', async state => {
    const { runtime, data } = createBackendChannelFixture()
    const thread: AiChatThread = { id: 'local-moss', title: 'Moss', titleOrigin: 'manual', createdAt: 1, updatedAt: 1, messages: [] }
    channelFixture.infer.mockRejectedValueOnce(new Error('Provider temporarily unavailable'))
    await runtime.submit({ id: 'first-local', conversationId: thread.id, text: 'Describe moss', thread })
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(thread.id)?.state).toBe('FAILED'))
    if (state === 'INTERRUPTED') await runtime.coordinator.stop(thread.id)
    await runtime.close()
    const restored = createBackendChannelFixture(data).runtime
    await restored.restore()
    expect(restored.coordinator.snapshot(thread.id)).toBeNull()
    expect(await restored.store.running()).toEqual([])
    expect(await restored.coordinator.load(thread.id)).toMatchObject({ state, paused: true })
    expect(channelFixture.infer).toHaveBeenCalledOnce()
    await restored.submit({ id: 'fresh-local', conversationId: thread.id, text: 'Describe the canopy' })
    await settled(restored, thread.id)
    await restored.submit({ id: 'fresh-local', conversationId: thread.id, text: 'Describe the canopy' })
    expect(channelFixture.infer).toHaveBeenCalledTimes(2)
    expect(restored.coordinator.snapshot(thread.id)).toMatchObject({ state: 'IDLE', paused: false, error: null, queue: [] })
    expect(restored.coordinator.snapshot(thread.id)!.thread!.messages.filter(message => message.role === 'user').map(message => message.content)).toEqual(['Describe moss', 'Describe the canopy'])
    expect(channelFixture.dispatch).not.toHaveBeenCalled()
  })

  it('lets clear discard paused pending messages without running them', async () => {
    const { runtime } = createBackendChannelFixture()
    channelFixture.infer.mockRejectedValueOnce(new Error('Provider temporarily unavailable'))
    const failed = await runtime.inbound('telegram', incoming())
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(failed.conversationId)?.state).toBe('FAILED'))
    await runtime.coordinator.enqueue({ id: 'older', conversationId: failed.conversationId, text: 'Inspect a meadow' })
    await runtime.inbound('telegram', incoming({ text: '/clear', providerEventId: 'clear' }))
    await settled(runtime, failed.conversationId)
    expect(channelFixture.infer).toHaveBeenCalledOnce()
    expect(runtime.coordinator.snapshot(failed.conversationId)!.thread!.messages).toHaveLength(1)
    expect(runtime.coordinator.snapshot(failed.conversationId)!.thread!.messages[0].content).toContain('Conversation cleared')
  })

  it('runs and persists an incoming Telegram conversation without a renderer listener', async () => {
    const local: AiChatThread = { id: 'local', title: 'Local chat', createdAt: 1, updatedAt: 1, messages: [] }
    channelFixture.threads.set(local.id, structuredClone(local))
    const { runtime, emit, api } = createBackendChannelFixture()
    const accepted = await runtime.inbound('telegram', incoming())
    await settled(runtime, accepted.conversationId)
    await vi.waitFor(() => expect(channelFixture.dispatch).toHaveBeenCalledOnce())
    expect(channelFixture.threads.get('local')).toEqual(local)
    expect(channelFixture.threads.get(accepted.conversationId)).toMatchObject({ source: 'telegram', channelId: 'telegram', chatRef: '123', channelName: 'Field bot', channelSenderId: 'sender', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'Reply from agent.' }] })
    expect(channelFixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ kind: 'telegram', channelId: 'telegram', chatRef: '123', conversationId: accepted.conversationId }), expect.objectContaining({ type: 'text', text: 'Reply from agent.' }), undefined, api)
    expect(emit).toHaveBeenCalledWith('session.changed', expect.objectContaining({ session: expect.objectContaining({ conversationId: accepted.conversationId }) }))
  })

  it('uses the WhatsApp destination and durable inbound receipt to open its support window', async () => {
    const { runtime } = createBackendChannelFixture()
    const message = incoming({ channelId: 'whatsapp-1', chatRef: '15550100001', text: 'hello', providerEventId: 'wa1' })
    const accepted = await runtime.inbound('whatsapp-1', message)
    await settled(runtime, accepted.conversationId)
    await vi.waitFor(() => expect(channelFixture.dispatch).toHaveBeenCalledOnce())
    expect(channelFixture.threads.get(accepted.conversationId)).toMatchObject({ source: 'whatsapp', channelId: 'whatsapp-1', chatRef: '15550100001', channelName: 'Fungi channel' })
    expect(await runtime.channels.store.get('whatsapp-1', 'receipt', 'inbound:whatsapp-1:wa1')).toMatchObject({ conversationId: accepted.conversationId, receivedAt: message.ts, providerMessageId: 'message-1' })
    expect(channelFixture.dispatch.mock.calls[0][0]).toMatchObject({ kind: 'whatsapp', chatRef: '15550100001' })
  })

  it('deduplicates provider redelivery across backend restarts without another inference or send', async () => {
    const { runtime, data } = createBackendChannelFixture(), message = incoming()
    const accepted = await runtime.inbound('telegram', message)
    await settled(runtime, accepted.conversationId)
    await vi.waitFor(() => expect(channelFixture.dispatch).toHaveBeenCalledOnce())
    const updatedAt = channelFixture.threads.get(accepted.conversationId)!.updatedAt
    await runtime.close()
    const restored = createBackendChannelFixture(data).runtime
    await restored.restore()
    await restored.inbound('telegram', message)
    expect(channelFixture.threads.get(accepted.conversationId)!.updatedAt).toBe(updatedAt)
    expect(channelFixture.infer).toHaveBeenCalledOnce()
    expect(channelFixture.dispatch).toHaveBeenCalledOnce()
    expect(restored.coordinator.snapshot(accepted.conversationId)?.thread?.messages).toHaveLength(2)
  })

  it('keeps one conversation per connection and chat, with its history and renamed title, across messages', async () => {
    const { runtime } = createBackendChannelFixture()
    const first = await runtime.inbound('telegram', incoming())
    await settled(runtime, first.conversationId)
    expect(first.conversationId).toBe(channelConversationId('telegram', '123'))
    channelFixture.threads.set(first.conversationId, { ...channelFixture.threads.get(first.conversationId)!, title: 'Renamed history', titleOrigin: 'manual' })
    const second = await runtime.inbound('telegram', incoming({ providerEventId: 'event-2', text: 'again' }))
    await settled(runtime, second.conversationId)
    expect(second.conversationId).toBe(first.conversationId)
    expect(channelFixture.threads.get(first.conversationId)).toMatchObject({ title: 'Renamed history', messages: [{ content: 'hi' }, { content: 'Reply from agent.' }, { content: 'again' }, { content: 'Reply from agent.' }] })
  })

  it('isolates forum topics even when their chat IDs match', async () => {
    const { runtime } = createBackendChannelFixture()
    const first = await runtime.inbound('telegram', incoming({ topicId: 'topic-1' }))
    const second = await runtime.inbound('telegram', incoming({ topicId: 'topic-2', providerEventId: 'event-2' }))
    await settled(runtime, first.conversationId); await settled(runtime, second.conversationId)
    expect(first.conversationId).not.toBe(second.conversationId)
    expect(channelFixture.threads.get(first.conversationId)?.channelTopicId).toBe('topic-1')
    expect(channelFixture.threads.get(second.conversationId)?.channelTopicId).toBe('topic-2')
  })

  it('stores delivery failure separately from the completed response and retries without inference', async () => {
    const { runtime, emit } = createBackendChannelFixture()
    channelFixture.dispatch.mockRejectedValueOnce(new DeliveryRejected('Transport unavailable'))
    const accepted = await runtime.inbound('telegram', incoming())
    await settled(runtime, accepted.conversationId)
    await vi.waitFor(() => expect(emit).toHaveBeenCalledWith('delivery.error', expect.objectContaining({ conversationId: accepted.conversationId, error: expect.stringContaining('Transport unavailable') })))
    const deliveries = await runtime.channels.store.all<OutboundDelivery>('telegram', 'delivery')
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]).toMatchObject({ state: 'FAILED', content: { text: 'Reply from agent.' } })
    expect(channelFixture.threads.get(accepted.conversationId)?.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'Reply from agent.' })
    expect(channelFixture.threads.get(accepted.conversationId)?.messages.at(-1)?.error).toBeUndefined()
    await runtime.channels.retry('telegram', deliveries[0].id, accepted.conversationId)
    expect(channelFixture.infer).toHaveBeenCalledOnce()
    expect(channelFixture.dispatch).toHaveBeenCalledTimes(2)
  })
})
