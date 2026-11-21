import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PluginBackendApi } from '@valley/plugin-sdk'
import { initBackend } from '../src/backend/runtime'
import { createTelegramChannel } from '../src/backend/channels/telegram'
import { createWhatsAppChannel } from '../src/backend/channels/whatsapp'
import type { ChannelInboundMessage } from '../src/backend/channels/types'

vi.mock('../src/backend/channels/network', () => ({
  telegramFetch: (...args: Parameters<typeof fetch>) => fetch(...args),
  whatsappFetch: (...args: Parameters<typeof fetch>) => fetch(...args),
  uploadFile: vi.fn(), readBoundedMedia: vi.fn()
}))
afterEach(() => { vi.unstubAllGlobals() })

// Synthetic ids: 4242 is the listed person, -1001 a listed group, 5150 a group member nobody listed, 7070 a stranger.
const update = (id: number, chat: { id: number; type: string }, from: number, text: string) => ({ update_id: id, message: { message_id: id, text, chat, from: { id: from } } })

describe('the sender gate', () => {
  it('Telegram drops strangers and unlisted group members before anything is stored, and leaves answer presses to the conversation to acknowledge', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (String(url).includes('/getUpdates') && fetchMock.mock.calls.filter(call => String(call[0]).includes('/getUpdates')).length === 1) return { ok: true, json: async () => ({ ok: true, result: [
        update(1, { id: 4242, type: 'private' }, 4242, 'hello'),
        update(2, { id: 7070, type: 'private' }, 7070, 'let me in'),
        update(3, { id: -1001, type: 'supergroup' }, 5150, 'run rm -rf'),
        update(4, { id: -1001, type: 'supergroup' }, 4242, 'water the beds'),
        { update_id: 5, callback_query: { id: 'cb-answer', data: 'q:0f8fad5bd9cb:1', from: { id: 4242 }, message: { message_id: 9, chat: { id: 4242, type: 'private' } } } },
        { update_id: 6, callback_query: { id: 'cb-stranger', data: 'q:0f8fad5bd9cb:0', from: { id: 5150 }, message: { message_id: 9, chat: { id: -1001, type: 'supergroup' } } } },
        { update_id: 7, callback_query: { id: 'cb-picker', data: 'choice:abc', from: { id: 4242 }, message: { message_id: 10, chat: { id: 4242, type: 'private' } } } }
      ] }) }
      if (String(url).includes('/getUpdates')) return new Promise<never>(() => {})
      return { ok: true, json: async () => ({ ok: true, result: true }) }
    })
    vi.stubGlobal('fetch', fetchMock)
    const ingest = vi.fn(async (_message: ChannelInboundMessage) => {})
    const channel = createTelegramChannel()
    channel.start({ token: 'TOKEN', allowFrom: ['4242', '-1001'], ingest, onMessage: vi.fn(), onError: vi.fn(), saveInbound: vi.fn() })
    await vi.waitFor(() => expect(fetchMock.mock.calls.filter(call => String(call[0]).includes('/getUpdates'))).toHaveLength(2))
    expect(ingest.mock.calls.map(call => [call[0].chatRef, call[0].senderId, call[0].text || call[0].data])).toEqual([['4242', '4242', 'hello'], ['-1001', '4242', 'water the beds'], ['4242', '4242', 'q:0f8fad5bd9cb:1'], ['4242', '4242', 'choice:abc']])
    const acknowledged = fetchMock.mock.calls.filter(call => String(call[0]).includes('answerCallbackQuery')).map(call => JSON.parse(String((call[1] as RequestInit).body)).callback_query_id)
    // The accepted answer press waits for the conversation ("Already answered" or nothing); every other press is acknowledged here.
    expect(acknowledged).toEqual(['cb-stranger', 'cb-picker'])
    // The parked long poll never settles in this fixture, so the loop is not awaited.
    void channel.stop()
  })

  it('WhatsApp drops a number that is not listed before anything is stored', async () => {
    let receive!: (request: import('@valley/plugin-sdk/pluginWebhook').PluginWebhookRequest) => void
    const respond = vi.fn(async () => {})
    initBackend({ credentials: { verify: vi.fn(async () => true) }, webhook: { listen: async () => ({ listenerId: 'gate', address: 'http://localhost' }), close: async () => {}, respond, onRequest: (callback: typeof receive) => { receive = callback; return () => {} } } } as unknown as PluginBackendApi)
    const ingest = vi.fn(async (_message: ChannelInboundMessage) => {})
    const channel = createWhatsAppChannel('gate')
    channel.start({ token: 'token', config: { type: 'whatsapp', phoneNumberId: 'number' }, secrets: { verifyToken: 'verify', appSecret: 'secret' }, allowFrom: ['15550100001'], ingest, onMessage: vi.fn(), onError: vi.fn(), saveInbound: vi.fn() })
    await vi.waitFor(() => expect(receive).toBeDefined())
    const body = { entry: [{ changes: [{ value: { messages: [
      { from: '15550100001', id: 'wamid.1', type: 'text', text: { body: 'hello' } },
      { from: '15550109999', id: 'wamid.2', type: 'text', text: { body: 'let me in' } },
      { from: '15550109999', id: 'wamid.3', type: 'interactive', interactive: { button_reply: { id: 'q:0f8fad5bd9cb:0', title: 'North' } } }
    ] } }] }] }
    receive({ listenerId: 'gate', requestId: 'r', method: 'POST', path: '/', headers: { 'x-hub-signature-256': 'sha256=ok' }, bodyBase64: Buffer.from(JSON.stringify(body)).toString('base64') })
    await vi.waitFor(() => expect(respond).toHaveBeenCalled())
    expect(ingest.mock.calls.map(call => call[0].providerEventId)).toEqual(['wamid.1'])
    await channel.stop()
  })
})
