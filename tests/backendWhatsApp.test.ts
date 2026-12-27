import type { PluginBackendApi } from '@valley/plugin-sdk'
import { initBackend } from '../src/backend/runtime'
vi.mock('../src/backend/channels/network', () => ({
  whatsappFetch: (...args: Parameters<typeof fetch>) => fetch(...args),
  uploadFile: (url: string) => fetch(url)
}))
beforeEach(() => {
  initBackend({ credentials: { verify: async (request: { handle: string; comparison?: string; dataBase64?: string; signature?: string }) => {
    const secret = request.handle === 'VERIFY' ? 'VERIFY' : request.handle === 'APP_SECRET' ? 'APP_SECRET' : 'wrong'
    return request.comparison !== undefined ? request.comparison === secret : createHmac('sha256', secret).update(Buffer.from(request.dataBase64!, 'base64')).digest('hex') === request.signature
  } } } as unknown as PluginBackendApi)
})
import { createHmac } from 'node:crypto'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { dispatchWhatsApp } from '../src/backend/channels/adapters/whatsapp'
import type { ChannelDispatchAttachment } from '../src/backend/channels/mediaProbe'
import type { MessageContent } from '../src/contracts/channel'
import {
  createWhatsAppChannel,
  DEFAULT_WHATSAPP_GRAPH_VERSION,
  normalizeGraphVersion,
  parseWhatsAppWebhook,
  verifyWebhookChallenge,
  verifyWebhookSignature,
  whatsappLocalCallbackUrl,
  whatsappWebhookPath
} from '../src/backend/channels/whatsapp'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('whatsapp adapter (official Cloud API)', () => {
  it('verifies the webhook challenge using an opaque credential handle', async () => {
    const ok = new URLSearchParams({ 'hub.mode': 'subscribe', 'hub.verify_token': 'VERIFY', 'hub.challenge': 'CHALLENGE' })
    const bad = new URLSearchParams({ 'hub.mode': 'subscribe', 'hub.verify_token': 'wrong', 'hub.challenge': 'CHALLENGE' })

    expect(await verifyWebhookChallenge(ok, 'VERIFY')).toBe('CHALLENGE')
    expect(await verifyWebhookChallenge(bad, 'VERIFY')).toBeNull()
    expect(await verifyWebhookChallenge(ok, null)).toBeNull()
  })

  it('verifies Meta X-Hub-Signature-256 through the credential broker', async () => {
    const body = Buffer.from(JSON.stringify({ object: 'whatsapp_business_account' }))
    const signature = `sha256=${createHmac('sha256', 'APP_SECRET').update(body).digest('hex')}`

    expect(await verifyWebhookSignature(body.toString('base64'), signature, 'APP_SECRET')).toBe(true)
    expect(await verifyWebhookSignature(body.toString('base64'), signature, 'wrong')).toBe(false)
    expect(await verifyWebhookSignature(body.toString('base64'), 'sha1=bad', 'APP_SECRET')).toBe(false)
  })

  it('parses text, button/list replies, and media messages while ignoring status-only payloads', () => {
    expect(parseWhatsAppWebhook({ entry: [{ changes: [{ value: { statuses: [{ id: 'sent' }] } }] }] })).toEqual([])
    // Without a number it names nobody the list could hold.
    expect(parseWhatsAppWebhook({ entry: [{ changes: [{ value: { messages: [{ id: 'wamid.0', user_id: 'GB.700', type: 'text', text: { body: '/pair ABCD2345' } }] } }] }] })).toEqual([])

    const parsed = parseWhatsAppWebhook({
      entry: [
        {
          changes: [
            {
              value: {
                contacts: [{ wa_id: '15550100001', profile: { name: 'Fern' } }],
                messages: [
                  { id: 'in-0', from: '15550100001', type: 'text', text: { body: 'hi' } },
                  { id: 'in-1', from: '15550100001', type: 'interactive', interactive: { button_reply: { id: 'allow:r1', title: 'Allow once' } } },
                  { id: 'in-2', from: '15550100001', type: 'interactive', interactive: { list_reply: { id: 'model:openai:gpt-5.5', title: 'GPT-5.5' } } },
                  { id: 'in-3', from: '15550100001', type: 'image', image: { id: 'img-1', mime_type: 'image/jpeg', caption: 'look' } },
                  { id: 'in-4', from: '15550100001', type: 'audio', audio: { id: 'aud-1', mime_type: 'audio/ogg' } },
                  { id: 'in-5', from: '15550100001', type: 'document', document: { id: 'doc-1', mime_type: 'application/pdf', filename: 'field-guide.pdf', caption: 'habitat' } }
                ]
              }
            }
          ]
        }
      ]
    })

    expect(parsed[0]).toMatchObject({ chatRef: '15550100001', from: 'Fern', text: 'hi' })
    expect(parsed[1]).toMatchObject({ chatRef: '15550100001', text: 'Allow once', data: 'allow:r1' })
    expect(parsed[2]).toMatchObject({ chatRef: '15550100001', text: 'GPT-5.5', data: 'model:openai:gpt-5.5' })
    expect(parsed[3]).toMatchObject({ text: 'look', media: [{ mediaId: 'img-1', kind: 'image', fileName: 'img-1.jpg', mime: 'image/jpeg' }] })
    expect(parsed[4]).toMatchObject({ text: '', media: [{ mediaId: 'aud-1', kind: 'audio', fileName: 'aud-1.ogg', mime: 'audio/ogg' }] })
    expect(parsed[5]).toMatchObject({ text: 'habitat', media: [{ mediaId: 'doc-1', kind: 'pdf', fileName: 'field-guide.pdf', mime: 'application/pdf' }] })
  })

  it('sends text, buttons, a list and uploaded media through the official Graph endpoints', async () => {
    const accepted = () => ({ ok: true, json: async () => ({ messages: [{ id: 'wamid.out' }] }) })
    const fetchMock = vi.fn().mockResolvedValueOnce(accepted()).mockResolvedValueOnce(accepted()).mockResolvedValueOnce(accepted())
      .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'media-1' }) }).mockResolvedValueOnce(accepted())
    vi.stubGlobal('fetch', fetchMock)
    const config = { type: 'whatsapp', phoneNumberId: 'PNID', graphVersion: DEFAULT_WHATSAPP_GRAPH_VERSION }
    const destination = { kind: 'whatsapp' as const, channelId: 'whatsapp-1', conversationId: 'fern', chatRef: '15550100001' }
    const send = (content: MessageContent, attachment?: ChannelDispatchAttachment) => dispatchWhatsApp('TOKEN', config, destination, content, attachment)
    expect(await send({ type: 'text', text: 'hello' })).toEqual(['wamid.out'])
    await send({ type: 'buttons', text: 'Confirm?', choices: [{ label: 'Allow once', value: 'allow:r1' }, { label: 'Skip', value: 'skip:r1' }] })
    await send({ type: 'list', text: 'Pick one:', button: 'Choose', sections: [{ title: 'Options', rows: ['a', 'b', 'c', 'd'].map(id => ({ id, title: id.toUpperCase() })) }] })
    await send({ type: 'attachment', attachmentId: 'guide', caption: 'caption' }, { path: '/realm/field-guide.pdf', fileName: 'field-guide.pdf', mime: 'application/pdf' })

    const body = (call: number) => JSON.parse(fetchMock.mock.calls[call][1].body)
    expect(fetchMock.mock.calls[0][0]).toBe('https://graph.facebook.com/v25.0/PNID/messages')
    expect(body(0)).toMatchObject({ messaging_product: 'whatsapp', recipient_type: 'individual', to: '15550100001', type: 'text', text: { body: 'hello' } })
    expect(body(1)).toMatchObject({ type: 'interactive', interactive: { type: 'button' } })
    expect(body(1).interactive.action.buttons.map((button: { reply: unknown }) => button.reply)).toEqual([{ id: 'allow:r1', title: 'Allow once' }, { id: 'skip:r1', title: 'Skip' }])
    expect(body(2)).toMatchObject({ type: 'interactive', interactive: { type: 'list', action: { button: 'Choose' } } })
    expect(body(2).interactive.action.sections[0].rows.map((row: { id: string }) => row.id)).toEqual(['a', 'b', 'c', 'd'])
    expect(fetchMock.mock.calls[3][0]).toBe('https://graph.facebook.com/v25.0/PNID/media')
    expect(body(4)).toMatchObject({ type: 'document', document: { id: 'media-1', caption: 'caption', filename: 'field-guide.pdf' } })
  })

  it('normalizes Graph versions and exposes the local callback path', () => {
    expect(normalizeGraphVersion('25.0')).toBe('v25.0')
    expect(normalizeGraphVersion('v24.0')).toBe('v24.0')
    expect(whatsappWebhookPath('whatsapp-1')).toBe('/assistant/whatsapp/whatsapp-1')
    expect(whatsappLocalCallbackUrl('whatsapp-1', 8787)).toBe('http://127.0.0.1:8787/assistant/whatsapp/whatsapp-1')
  })
})


it('closes a late webhook listener through its captured API and joins it on stop', async () => {
  let finish!: (value: { listenerId: string; address: string }) => void
  const original = { webhook: { listen: vi.fn(() => new Promise<{ listenerId: string; address: string }>(resolve => { finish = resolve })), close: vi.fn(async () => {}), onRequest: vi.fn(() => () => {}) } }
  initBackend(original as unknown as PluginBackendApi)
  const channel = createWhatsAppChannel('owned', 'Owned')
  channel.start({ token: 'token', config: { type: 'whatsapp', phoneNumberId: 'number' }, secrets: { verifyToken: 'verify', appSecret: 'secret' }, allowFrom: [], ingest: vi.fn(), onError: vi.fn() })
  let stopped = false
  const stopping = Promise.resolve(channel.stop()).then(() => { stopped = true })
  const replacement = { webhook: { close: vi.fn(async () => {}) } }
  initBackend(replacement as unknown as PluginBackendApi)
  await Promise.resolve(); expect(stopped).toBe(false)
  finish({ listenerId: 'old-listener', address: 'http://localhost' })
  await stopping
  expect(original.webhook.close).toHaveBeenCalledOnce()
  expect(original.webhook.close).toHaveBeenCalledWith('old-listener')
  expect(replacement.webhook.close).not.toHaveBeenCalled()
  expect(original.webhook.onRequest).not.toHaveBeenCalled()
})


it('marks WhatsApp connected only after an authenticated webhook and clears it on stop', async () => {
  let receive!: (request: import('@valley/plugin-sdk/pluginWebhook').PluginWebhookRequest) => void
  const respond = vi.fn(async () => {})
  const verify = vi.fn(async () => false)
  initBackend({ credentials: { verify }, webhook: {
    listen: async () => ({ listenerId: 'canopy-listener', address: 'http://localhost' }),
    close: async () => {}, respond,
    onRequest: (callback: typeof receive) => { receive = callback; return () => {} }
  } } as unknown as PluginBackendApi)
  const channel = createWhatsAppChannel('canopy')
  const onConnectionChange = vi.fn()
  channel.start({ token: 'token', config: { type: 'whatsapp', phoneNumberId: 'number' }, secrets: { verifyToken: 'verify', appSecret: 'secret' }, allowFrom: [], ingest: vi.fn(), onError: vi.fn(), onConnectionChange })
  await vi.waitFor(() => expect(receive).toBeDefined())
  expect(channel.running).toBe(true)
  expect(channel.connected).toBe(false)
  const request = { listenerId: 'canopy-listener', requestId: 'request', method: 'POST', path: '/', headers: { 'x-hub-signature-256': 'sha256=signature' }, bodyBase64: Buffer.from(JSON.stringify({ entry: [] })).toString('base64') }
  receive(request)
  await vi.waitFor(() => expect(respond).toHaveBeenCalled())
  expect(channel.connected).toBe(false)
  verify.mockResolvedValue(true)
  receive(request)
  await vi.waitFor(() => expect(channel.connected).toBe(true))
  expect(onConnectionChange).toHaveBeenCalledOnce()
  await channel.stop()
  expect(channel.connected).toBe(false)
  expect(onConnectionChange).toHaveBeenCalledTimes(2)
})

it('hands over a reaction after the messages, only from a listed person, and confirms only what was stored', async () => {
  let receive!: (request: import('@valley/plugin-sdk/pluginWebhook').PluginWebhookRequest) => void
  const respond = vi.fn(async (_id: string, _answer: { status: number }) => {}), taken: string[] = []
  initBackend({ credentials: { verify: async () => true }, webhook: {
    listen: async () => ({ listenerId: 'moss', address: 'http://localhost' }), close: async () => {}, respond,
    onRequest: (callback: typeof receive) => { receive = callback; return () => {} }
  } } as unknown as PluginBackendApi)
  const channel = createWhatsAppChannel('moss'), ingestEvent = vi.fn(async (event: { emoji?: string; senderId?: string }) => { taken.push(`${event.senderId}:${event.emoji}`) })
  channel.start({ token: 'token', config: { type: 'whatsapp', phoneNumberId: 'number' }, secrets: { verifyToken: 'verify', appSecret: 'secret' }, allowFrom: ['123'], ingest: async message => { taken.push(message.text) }, ingestEvent, onError: vi.fn() })
  await vi.waitFor(() => expect(receive).toBeDefined())
  const reaction = (from: string, id: string, emoji: string) => ({ from, id, type: 'reaction', reaction: { message_id: 'm1', emoji } })
  const post = (requestId: string, messages: unknown[]) => receive({ listenerId: 'moss', requestId, method: 'POST', path: '/', headers: { 'x-hub-signature-256': 'sha256=signature' }, bodyBase64: Buffer.from(JSON.stringify({ entry: [{ changes: [{ value: { messages } }] }] })).toString('base64') } as never)
  post('one', [reaction('123', 'r1', '👍'), reaction('999', 'r2', '👎'), { from: '123', id: 'm2', type: 'text', text: { body: 'Hello' } }])
  await vi.waitFor(() => expect(respond).toHaveBeenLastCalledWith('one', expect.objectContaining({ status: 200 })))
  expect(taken).toEqual(['Hello', '123:👍'])
  ingestEvent.mockRejectedValueOnce(new Error('disk full'))
  post('two', [reaction('123', 'r3', '👏')])
  await vi.waitFor(() => expect(respond).toHaveBeenLastCalledWith('two', expect.objectContaining({ status: 500 })))
  await channel.stop()
})
