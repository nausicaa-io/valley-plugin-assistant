import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AiChatThread } from '../src/types'
import type { RuntimeHooks } from '../src/backend/runtimes'
import { channelFixture, createBackendChannelFixture } from './backendChannelFixture'
import { channelConversationId } from '../src/backend/channels/conversation'
import { DeliveryRejected, type OutboundDelivery } from '../src/backend/channels/deliveryQueue'
import { networkError } from '../src/backend/channels/outcome'
import { createMockValleyApi } from './mock'
import { getStore, disposeStore } from '../src/store'

const until = async (predicate: () => boolean) => vi.waitFor(() => expect(predicate()).toBe(true))
const mirror = (): AiChatThread => ({ id: 'tg-telegram-123', title: 'Field notes', createdAt: 1, updatedAt: 1, source: 'telegram', channelId: 'telegram', chatRef: '123', messages: [{ role: 'user', content: 'hello?' }] })

describe('backend-owned manual channel replies', () => {
  it('sends once and appends an accepted manual reply without running the model', async () => {
    const thread = mirror()
    channelFixture.threads.set(thread.id, thread)
    const { runtime } = createBackendChannelFixture()
    const input = { id: 'request', conversationId: thread.id, text: 'On my way' }
    await runtime.sendAsChannel(input)
    await runtime.sendAsChannel(input)
    expect(channelFixture.dispatch).toHaveBeenCalledOnce()
    expect(channelFixture.infer).not.toHaveBeenCalled()
    expect(channelFixture.threads.get(thread.id)?.messages.filter(message => message.content === input.text)).toHaveLength(1)
    expect(channelFixture.threads.get(thread.id)?.messages.at(-1)).toMatchObject({ role: 'assistant', channelDeliveryId: 'manual:tg-telegram-123:request', content: input.text })
  })

  it('keeps a confirmed failed send out of the transcript and retains its retryable receipt', async () => {
    const thread = mirror()
    channelFixture.threads.set(thread.id, thread)
    const { runtime } = createBackendChannelFixture()
    channelFixture.dispatch.mockRejectedValueOnce(new DeliveryRejected('Chat not found'))
    await expect(runtime.sendAsChannel({ id: 'failed', conversationId: thread.id, text: 'Canopy update' })).rejects.toThrow('Chat not found')
    expect(channelFixture.threads.get(thread.id)?.messages).toHaveLength(1)
    expect(await runtime.channels.store.get('telegram', 'delivery', 'manual:tg-telegram-123:failed')).toMatchObject({ state: 'FAILED', error: expect.stringContaining('Chat not found') })
    expect(channelFixture.infer).not.toHaveBeenCalled()
  })

  it('does not replay a send whose provider outcome is unknown; the message stands in the chat with that state', async () => {
    const thread = mirror()
    channelFixture.threads.set(thread.id, thread)
    const { runtime } = createBackendChannelFixture()
    channelFixture.dispatch.mockRejectedValueOnce(new Error('Connection lost after upload'))
    const input = { id: 'uncertain', conversationId: thread.id, text: 'Canopy update' }
    await runtime.sendAsChannel(input)
    await runtime.sendAsChannel(input)
    expect(channelFixture.dispatch).toHaveBeenCalledOnce()
    expect(channelFixture.threads.get(thread.id)?.messages.slice(1)).toMatchObject([{ content: 'Canopy update', channelDeliveryId: 'manual:tg-telegram-123:uncertain' }])
    expect((await runtime.channels.store.get<OutboundDelivery>('telegram', 'delivery', 'manual:tg-telegram-123:uncertain'))?.state).toBe('UNKNOWN')
  })

  it('keeps a message written while offline in the chat; Valley sends it once by itself, also after a restart', async () => {
    const thread = mirror()
    channelFixture.threads.set(thread.id, thread)
    const { runtime, data } = createBackendChannelFixture()
    channelFixture.dispatch.mockRejectedValue(networkError(new Error('getaddrinfo ENOTFOUND api.telegram.org')))
    const change = vi.spyOn(runtime.coordinator, 'change').mockRejectedValue(new Error('Crash before append'))
    const input = { id: 'offline', conversationId: thread.id, text: 'On my way', again: true }
    await runtime.sendAsChannel(input); await runtime.sendAsChannel(input)
    expect(channelFixture.dispatch).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(change).toHaveBeenCalled())
    await runtime.close(); runtime.channels.deliveries.close()
    channelFixture.dispatch.mockReset().mockResolvedValue(['provider-manual'])
    const restored = createBackendChannelFixture(data).runtime
    await restored.restore()
    expect(channelFixture.threads.get(thread.id)?.messages.at(-1)).toMatchObject({ channelDeliveryId: 'manual:tg-telegram-123:offline', content: 'On my way' })
    await vi.waitFor(async () => expect((await restored.channels.store.get<OutboundDelivery>('telegram', 'delivery', 'manual:tg-telegram-123:offline'))?.state).toBe('ACCEPTED'))
    expect(channelFixture.dispatch).toHaveBeenCalledOnce()
  })

  it('tries a message the channel certainly did not take once more under the same identity, never one it may have taken', async () => {
    const thread = mirror()
    channelFixture.threads.set(thread.id, thread)
    const { runtime } = createBackendChannelFixture()
    channelFixture.dispatch.mockRejectedValueOnce(new DeliveryRejected('Chat not found'))
    const refused = { id: 'refused', conversationId: thread.id, text: 'Canopy update', again: true }
    await expect(runtime.sendAsChannel(refused)).rejects.toThrow('Chat not found')
    await runtime.sendAsChannel(refused)
    expect(channelFixture.dispatch).toHaveBeenCalledTimes(2)
    expect(channelFixture.threads.get(thread.id)?.messages.filter(message => message.content === refused.text)).toHaveLength(1)
    channelFixture.dispatch.mockClear().mockRejectedValueOnce(new Error('Connection lost after upload'))
    const uncertain = { id: 'uncertain', conversationId: thread.id, text: 'Moss update', again: true }
    await runtime.sendAsChannel(uncertain)
    await runtime.sendAsChannel(uncertain)
    expect(channelFixture.dispatch).toHaveBeenCalledOnce()
  })

  it('confirms a message that arrived while a turn started, and adds it once that turn settled', async () => {
    // The id under which a message of this Telegram chat arrives, so its turn holds this very conversation.
    const thread = { ...mirror(), id: channelConversationId('telegram', '123') }
    channelFixture.threads.set(thread.id, thread)
    const { runtime } = createBackendChannelFixture()
    let finish!: () => void
    channelFixture.infer.mockImplementationOnce(async (_input: unknown, _context: unknown, hooks: RuntimeHooks) => {
      await new Promise<void>(resolve => { finish = resolve })
      hooks.event({ type: 'message', message: { role: 'assistant', content: 'Reply from agent.' } })
    })
    channelFixture.dispatch.mockImplementationOnce(async () => {
      await runtime.inbound('telegram', { channelId: 'telegram', chatRef: '123', senderId: 'sender', chatType: 'private', providerEventId: 'meanwhile', providerMessageId: 'meanwhile', text: 'Are you there?', ts: Date.now() })
      await vi.waitFor(() => expect(channelFixture.infer).toHaveBeenCalledOnce())
      return ['provider-manual']
    })
    await runtime.sendAsChannel({ id: 'request', conversationId: thread.id, text: 'On my way', again: true })
    const kept = () => runtime.coordinator.snapshot(thread.id)?.thread?.messages.filter(message => message.channelDeliveryId === `manual:${thread.id}:request`) ?? []
    expect(kept()).toHaveLength(0)
    finish()
    await vi.waitFor(() => expect(kept()).toHaveLength(1))
    expect(channelFixture.dispatch.mock.calls.filter(call => (call[1] as { text?: string }).text === 'On my way')).toHaveLength(1)
  })

  it('recovers an accepted send after a crash before its transcript append without resending', async () => {
    const thread = mirror()
    channelFixture.threads.set(thread.id, thread)
    const { runtime, data } = createBackendChannelFixture()
    const change = vi.spyOn(runtime.coordinator, 'change').mockRejectedValue(new Error('Crash before append'))
    await runtime.sendAsChannel({ id: 'request', conversationId: thread.id, text: 'On my way' })
    await vi.waitFor(() => expect(change.mock.calls.length).toBeGreaterThan(2))
    expect(channelFixture.threads.get(thread.id)?.messages).toHaveLength(1)
    await runtime.close()
    const restored = createBackendChannelFixture(data).runtime
    await restored.restore()
    expect(channelFixture.dispatch).toHaveBeenCalledOnce()
    expect(channelFixture.infer).not.toHaveBeenCalled()
    expect(channelFixture.threads.get(thread.id)?.messages.at(-1)).toMatchObject({ channelDeliveryId: 'manual:tg-telegram-123:request', content: 'On my way' })
  })

  it('does not restore deleted conversations from accepted manual delivery records', async () => {
    const thread = mirror()
    channelFixture.threads.set(thread.id, thread)
    const { runtime, data } = createBackendChannelFixture()
    await runtime.sendAsChannel({ id: 'request', conversationId: thread.id, text: 'On my way' })
    await runtime.coordinator.remove(thread.id)
    channelFixture.threads.delete(thread.id)
    await runtime.close()
    const restored = createBackendChannelFixture(data).runtime
    await restored.restore()
    expect(restored.coordinator.snapshot(thread.id)).toBeNull()
    expect(channelFixture.threads.has(thread.id)).toBe(false)
    expect(channelFixture.dispatch).toHaveBeenCalledOnce()
  })

  it('rejects empty messages and local conversations before remote dispatch', async () => {
    const thread = mirror()
    channelFixture.threads.set(thread.id, thread)
    const { runtime } = createBackendChannelFixture()
    await expect(runtime.sendAsChannel({ id: 'empty', conversationId: thread.id, text: '' })).rejects.toThrow()
    channelFixture.threads.set('local', { id: 'local', title: 'Local', createdAt: 1, updatedAt: 1, messages: [] })
    await expect(runtime.sendAsChannel({ id: 'local', conversationId: 'local', text: 'Hello' })).rejects.toThrow('no channel destination')
    expect(channelFixture.dispatch).not.toHaveBeenCalled()
  })
})

describe('assistant store — a text sent as the bot', () => {
  afterEach(() => disposeStore())
  const opened = async () => {
    const mock = createMockValleyApi()
    mock.chatThreads.set('remote', { ...mirror(), id: 'remote' })
    const store = getStore(mock.api)
    await store.openChat('remote')
    const call = mock.api.backend.call.bind(mock.api.backend) as (method: string, input?: unknown) => Promise<unknown>
    const sent: Array<{ id: string; text: string }> = [], answer = vi.fn(async () => ({ conversationId: 'remote', revision: 1, state: 'IDLE', runId: null, streamingText: '', queue: [], paused: false, error: null, context: null }))
    vi.spyOn(mock.api.backend, 'call').mockImplementation((async (method: string, input?: unknown) => {
      if (method !== 'session.channelSend') return call(method, input)
      sent.push(input as { id: string; text: string })
      return answer()
    }) as never)
    return { store, sent, answer }
  }

  it('keeps one identity for one text until it arrived', async () => {
    const { store, sent, answer } = await opened()
    answer.mockRejectedValueOnce(new Error('Connection lost'))
    await expect(store.sendAsChannel('On my way')).rejects.toThrow('Connection lost')
    await store.sendAsChannel(' On my way ')
    expect(sent.map(item => item.text)).toEqual(['On my way', 'On my way'])
    expect(sent[1].id).toBe(sent[0].id)
    // Arrived: the same words again are a new message, and so are other words.
    await store.sendAsChannel('On my way')
    answer.mockRejectedValueOnce(new Error('Connection lost'))
    await expect(store.sendAsChannel('Nearly there')).rejects.toThrow('Connection lost')
    await store.sendAsChannel('Here now')
    expect(new Set(sent.map(item => item.id)).size).toBe(4)
  })

  it('takes the same words for a new message once the composer was emptied or held other words', async () => {
    const { store, sent, answer } = await opened()
    answer.mockRejectedValue(new Error('Connection lost'))
    const attempt = () => expect(store.sendAsChannel('Yes')).rejects.toThrow('Connection lost')
    store.setDraft('remote', 'Yes', [])
    await attempt()
    // Still in the composer: the same message, also with a space behind it.
    store.setDraft('remote', 'Yes ', [])
    await attempt()
    expect(sent[1].id).toBe(sent[0].id)
    store.setDraft('remote', '', []); store.setDraft('remote', 'Yes', [])
    await attempt()
    store.setDraft('remote', 'Yes, at noon', []); store.setDraft('remote', 'Yes', [])
    await attempt()
    expect(new Set(sent.map(item => item.id)).size).toBe(3)
  })

  it('rejects where nothing was sent, so the composer keeps the text', async () => {
    const { store, sent } = await opened()
    store.newChat()
    await expect(store.sendAsChannel('On my way')).rejects.toThrow('Nothing was sent')
    await store.openChat('remote')
    await disposeStore()
    await expect(store.sendAsChannel('On my way')).rejects.toThrow('Nothing was sent')
    expect(sent).toEqual([])
  })
})

describe('assistant store — defaults for new chats', () => {
  afterEach(() => disposeStore())
  it('seeds a new chat from the Chat settings personality and model', async () => {
    const mock = createMockValleyApi({
      settings: { defaultProfileId: 'coach', defaultModel: 'research:claude-opus-4-8' }
    })
    const config = await mock.api.assistant.getConfig()
    if (!config.ok || !config.data) throw new Error('Missing test assistant configuration')
    config.data.connections.push({
      id: 'research', provider: 'anthropic', createdAt: 1,
      providerName: 'Anthropic', providerDescription: '', providerIcon: '',
      providerCapabilities: [], requiresKey: true, baseUrl: 'https://api.anthropic.com',
      configured: true, models: []
    })
    const store = getStore(mock.api)
    await until(() => Boolean(store.getSnapshot().active))

    store.newChat()
    const active = store.getSnapshot().active
    expect(active?.profileId).toBe('coach')
    expect(active?.model).toEqual({ provider: 'anthropic', model: 'claude-opus-4-8', connectionId: 'research' })
  })

  it('leaves a new chat on Auto and the default personality when nothing is set', async () => {
    const mock = createMockValleyApi()
    const store = getStore(mock.api)
    await until(() => Boolean(store.getSnapshot().active))

    store.newChat()
    const active = store.getSnapshot().active
    expect(active?.profileId).toBeUndefined()
    expect(active?.model).toBeNull()
  })
})
