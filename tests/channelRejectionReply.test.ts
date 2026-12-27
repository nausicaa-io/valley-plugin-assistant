import './backendFileFixture'
import { describe, expect, it, vi } from 'vitest'
import { channelManager } from '../src/backend/channels/manager'
import type { ChannelInboundMessage } from '../src/backend/channels/types'

describe('a channel message rejected before it reaches a conversation', () => {
  it('tells the sender in a plain reply on Telegram and WhatsApp, and never answers a sender who is not allowed', async () => {
    const config = { bot: { type: 'telegram', name: 'Field bot', allowFrom: ['fern'], enabled: true }, wa: { type: 'whatsapp', name: 'Field phone', allowFrom: ['moss'], enabled: true, phoneNumberId: 'phone' } }
    const manager = channelManager as unknown as { readConfig: () => Promise<typeof config>; mediaQueue: { accept(id: string, message: ChannelInboundMessage): Promise<void> } }
    vi.spyOn(manager, 'readConfig').mockResolvedValue(config)
    const dispatch = vi.spyOn(channelManager, 'dispatch').mockResolvedValue(['sent'])
    const onInbound = vi.fn(async () => { throw new Error('Assistant is stopping') })
    channelManager.bindRuntime({ onInbound, onLifecycle: async () => {} })

    await manager.mediaQueue.accept('bot', { providerEventId: '1', providerMessageId: '41', chatRef: 'fern', senderId: 'fern', topicId: '7', chatType: 'supergroup', text: 'Water the ferns' })
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce())
    expect(dispatch).toHaveBeenCalledWith(
      { kind: 'telegram', conversationId: 'channel:bot:fern', channelId: 'bot', chatRef: 'fern', topicId: '7', chatType: 'supergroup', replyToMessageId: '41' },
      { type: 'text', text: 'This message failed and was not processed: Assistant is stopping', format: 'plain' })

    await manager.mediaQueue.accept('wa', { providerEventId: '2', providerMessageId: 'wamid.2', chatRef: 'moss', senderId: 'moss', chatType: 'private', text: 'Check the moss' })
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2))
    expect(dispatch.mock.calls[1]).toEqual([
      { kind: 'whatsapp', conversationId: 'channel:wa:moss', channelId: 'wa', chatRef: 'moss', topicId: undefined, chatType: 'private', replyToMessageId: 'wamid.2' },
      { type: 'text', text: 'This message failed and was not processed: Assistant is stopping', format: 'plain' }])

    // A sender who is not allowed is rejected before onInbound and gets no reply; dispatch would refuse the chat as well.
    await manager.mediaQueue.accept('bot', { providerEventId: '3', providerMessageId: '43', chatRef: 'stranger', senderId: 'stranger', text: 'hello' })
    await vi.waitFor(async () => expect((await channelManager.inboundJobs('bot')).at(-1)).toMatchObject({ chatRef: 'stranger', state: 'FAILED' }))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(dispatch).toHaveBeenCalledTimes(2)
    expect(onInbound).toHaveBeenCalledTimes(2)
    dispatch.mockRestore()
    await expect(channelManager.dispatch({ kind: 'telegram', conversationId: 'channel:bot:stranger', channelId: 'bot', chatRef: 'stranger' }, { type: 'text', text: 'hello' })).rejects.toThrow('Destination is not explicitly allowed for this connection')
  })
})
