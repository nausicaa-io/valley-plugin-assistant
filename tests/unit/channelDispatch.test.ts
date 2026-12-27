import type { PluginBackendApi } from '@valley/plugin-sdk'
import { initBackend } from '../../src/backend/runtime'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { dispatchTelegram } from '../../src/backend/channels/adapters/telegram'
import { dispatchWhatsApp } from '../../src/backend/channels/adapters/whatsapp'
import { AccessRefused, DeliveryLimited, DeliveryRejected, FormattingRejected } from '../../src/backend/channels/outcome'

const transport = vi.hoisted(() => ({ telegram: vi.fn(), whatsapp: vi.fn(), upload: vi.fn() }))
vi.mock('../../src/backend/channels/network', () => ({ telegramFetch: transport.telegram, whatsappFetch: transport.whatsapp, uploadFile: transport.upload }))
beforeEach(() => {
  initBackend({} as PluginBackendApi)
  transport.telegram.mockReset().mockImplementation(async () => new Response(JSON.stringify({ ok: true, result: { message_id: 3 } })))
  transport.whatsapp.mockReset().mockImplementation(async () => new Response(JSON.stringify({ messages: [{ id: 'out' }] })))
  transport.upload.mockReset()
})
const telegram = { kind: 'telegram' as const, channelId: 'bot', conversationId: 'fern', chatRef: '123', chatType: 'private' as const }
const whatsapp = { ...telegram, kind: 'whatsapp' as const }

describe('what an answer of the provider means', () => {
  const refused = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status })
  const text = { type: 'text' as const, text: 'hello' }
  const caught = (run: Promise<unknown>) => run.then(() => { throw new Error('Expected a refusal') }, (error: unknown) => error as Error & { retryAfterMs?: number })
  it('reads Telegram: a limit with its time, refused formatting, a refusal, and a server error that proves nothing', async () => {
    transport.telegram.mockImplementationOnce(refused(429, { ok: false, error_code: 429, description: 'Too Many Requests: retry after 7', parameters: { retry_after: 7 } }))
    const limited = await caught(dispatchTelegram('opaque', telegram, text))
    expect(limited).toBeInstanceOf(DeliveryLimited); expect(limited.retryAfterMs).toBe(7000)
    transport.telegram.mockImplementationOnce(refused(400, { ok: false, error_code: 400, description: "Bad Request: can't parse entities: Unsupported start tag \"x\" at byte offset 3" }))
    expect(await caught(dispatchTelegram('opaque', telegram, text))).toBeInstanceOf(FormattingRejected)
    transport.telegram.mockImplementationOnce(refused(400, { ok: false, error_code: 400, description: 'Bad Request: chat not found' }))
    const gone = await caught(dispatchTelegram('opaque', telegram, text))
    expect(gone).toBeInstanceOf(DeliveryRejected); expect(gone).not.toBeInstanceOf(FormattingRejected)
    transport.telegram.mockImplementationOnce(refused(502, { ok: false, error_code: 502, description: 'Bad Gateway' }))
    expect(await caught(dispatchTelegram('opaque', telegram, text))).not.toBeInstanceOf(DeliveryRejected)
  })
  it('says in its own words that a token is not accepted, and repeats none that stands in another refusal', async () => {
    const config = { type: 'whatsapp' as const, phoneNumberId: 'number' }, token = 'EAAGfernfernfernfernfern', bot = '4242424242:AAFernFernFernFernFernFernFernFernF'
    for (const [status, code] of [[401, 190], [400, 190], [401, 0]]) {
      transport.whatsapp.mockImplementationOnce(refused(status, { error: { message: `Malformed access token ${token}`, code } }))
      const error = await caught(dispatchWhatsApp('opaque', config, whatsapp, text))
      expect(error).toBeInstanceOf(AccessRefused); expect(error.message).toBe('WhatsApp does not accept the token of this connection. Enter a valid one in its settings, save it and connect again.')
    }
    transport.upload.mockImplementationOnce(refused(401, { error: { message: `Malformed access token ${token}`, code: 190 } }))
    expect((await caught(dispatchWhatsApp('opaque', config, whatsapp, { type: 'attachment', media: 'image', attachmentId: 'fern' }, { path: '/realm/fern', fileName: 'fern.png', mime: 'image/png' }))).message).not.toContain(token)
    transport.whatsapp.mockImplementationOnce(refused(400, { error: { message: `Invalid request with ${token}`, code: 100 } }))
    expect((await caught(dispatchWhatsApp('opaque', config, whatsapp, text))).message).toBe('Invalid request with [redacted]')
    // Telegram has no such place as the address of a malformed token.
    for (const [status, description] of [[401, `Unauthorized: ${bot}`], [404, `Not Found: /bot${bot}/sendMessage`]] as const) {
      transport.telegram.mockImplementationOnce(refused(status, { ok: false, error_code: status, description }))
      const error = await caught(dispatchTelegram('opaque', telegram, text))
      expect(error).toBeInstanceOf(AccessRefused); expect(error.message).toBe('Telegram does not accept the token of this connection. Enter a valid one in its settings, save it and connect again.')
    }
    transport.telegram.mockImplementationOnce(refused(400, { ok: false, error_code: 400, description: `Bad Request: https://api.telegram.org/bot${bot}/sendMessage` }))
    expect((await caught(dispatchTelegram('opaque', telegram, text))).message).toBe('Bad Request: api.telegram.org')
  })
  it('sends plain content to Telegram without a parse mode', async () => {
    await dispatchTelegram('opaque', telegram, { type: 'buttons', text: 'a < b', choices: [{ label: 'Yes', value: 'yes' }], format: 'plain' })
    const body = JSON.parse(transport.telegram.mock.calls[0][1].body)
    expect(body.text).toBe('a < b'); expect(body).not.toHaveProperty('parse_mode')
  })
  it('reads WhatsApp the same way; its limit names no time', async () => {
    const config = { type: 'whatsapp' as const, phoneNumberId: 'number' }
    transport.whatsapp.mockImplementationOnce(refused(429, { error: { message: '(#130429) Rate limit hit', type: 'OAuthException', code: 130429 } }))
    const limited = await caught(dispatchWhatsApp('opaque', config, whatsapp, text))
    expect(limited).toBeInstanceOf(DeliveryLimited); expect(limited.retryAfterMs).toBeUndefined()
    transport.whatsapp.mockImplementationOnce(refused(400, { error: { message: 'Re-engagement message', code: 131047 } }))
    const closed = await caught(dispatchWhatsApp('opaque', config, whatsapp, text))
    expect(closed).toBeInstanceOf(DeliveryRejected); expect(closed).not.toBeInstanceOf(DeliveryLimited)
    // A file that did not go up whole: no message was sent, so it is a refusal and not a doubt.
    transport.upload.mockRejectedValueOnce(new Error('socket hang up'))
    const file = await caught(dispatchWhatsApp('opaque', config, whatsapp, { type: 'attachment', media: 'image', attachmentId: 'fern' }, { path: '/realm/fern', fileName: 'fern.png', mime: 'image/png' }))
    expect(file).toBeInstanceOf(DeliveryRejected); expect(transport.whatsapp).toHaveBeenCalledTimes(2)
    transport.whatsapp.mockImplementationOnce(refused(503,{ error: { message: 'Service temporarily unavailable', code: 2 } }))
    expect(await caught(dispatchWhatsApp('opaque', config, whatsapp, text))).not.toBeInstanceOf(DeliveryRejected)
  })
})

describe('typed channel adapter dispatch', () => {
  it('sends a Telegram file by its type when no kind is named', async () => {
    transport.upload.mockImplementation(async () => new Response(JSON.stringify({ ok: true, result: { message_id: 3 } })))
    const files = [['b.png', 'image/png'], ['song.mp3', 'audio/mpeg'], ['clip.mp4', 'video/mp4'], ['field-guide.pdf', 'application/pdf'], ['notes.txt', 'text/plain']]
    for (const [fileName, mime] of files) await dispatchTelegram('opaque', telegram, { type: 'attachment', attachmentId: 'fern' }, { path: `/realm/${fileName}`, fileName, mime })
    expect(transport.upload.mock.calls.map(call => [call[0].split('/').at(-1), call[4]])).toEqual([['sendPhoto', 'photo'], ['sendAudio', 'audio'], ['sendVideo', 'video'], ['sendDocument', 'document'], ['sendDocument', 'document']])
  })
  it('sends a sticker as a sticker and a circular video through its own endpoint', async () => {
    transport.upload.mockImplementation(async () => new Response(JSON.stringify({ ok: true, result: { message_id: 3 } })))
    await dispatchTelegram('opaque', telegram, { type: 'attachment', media: 'sticker', attachmentId: 'fern' }, { path: '/realm/fern', fileName: 'fern.webp', mime: 'image/webp' })
    expect(transport.upload.mock.calls[0][0]).toContain('/sendSticker')
    expect(transport.upload.mock.calls[0][4]).toBe('sticker')
    await dispatchTelegram('opaque', telegram, { type: 'attachment', media: 'videoNote', attachmentId: 'fern' }, { path: '/realm/fern', fileName: 'fern.mp4', mime: 'video/mp4' })
    expect(transport.upload.mock.calls[1][0]).toContain('/sendVideoNote')
  })
  it('sends Telegram venues, pin actions and URL keyboards without inference turns', async () => {
    await dispatchTelegram('opaque', telegram, { type: 'location', latitude: 3, longitude: 4, name: 'Forest', address: 'Trail' })
    expect(transport.telegram.mock.calls[0][0]).toContain('/sendVenue')
    await dispatchTelegram('opaque', telegram, { type: 'pin', messageId: '2' })
    expect(transport.telegram.mock.calls[1][0]).toContain('/pinChatMessage')
    await dispatchTelegram('opaque', telegram, { type: 'keyboard', text: 'Open', rows: [[{ label: 'Open', url: 'https://example.org' }]] })
    expect(JSON.parse(transport.telegram.mock.calls[2][1].body).reply_markup.inline_keyboard[0][0]).toEqual({ text: 'Open', url: 'https://example.org' })
  })
  it('sends WhatsApp stickers without captions, CTA and read receipts', async () => {
    transport.upload.mockImplementation(async () => new Response(JSON.stringify({ id: 'media' })))
    await dispatchWhatsApp('opaque', { type: 'whatsapp', phoneNumberId: 'number' }, whatsapp, { type: 'attachment', media: 'sticker', attachmentId: 'fern' }, { path: '/realm/fern', fileName: 'fern.webp', mime: 'image/webp' })
    expect(JSON.parse(transport.whatsapp.mock.calls[0][1].body)).toMatchObject({ type: 'sticker', sticker: { id: 'media' } })
    await dispatchWhatsApp('opaque', { type: 'whatsapp', phoneNumberId: 'number' }, whatsapp, { type: 'cta', text: 'Open', label: 'Open', url: 'https://example.org' })
    expect(JSON.parse(transport.whatsapp.mock.calls[1][1].body).interactive.type).toBe('cta_url')
    transport.whatsapp.mockImplementationOnce(async () => new Response(JSON.stringify({ success: true })))
    expect(await dispatchWhatsApp('opaque', { type: 'whatsapp', phoneNumberId: 'number' }, whatsapp, { type: 'read', messageId: 'incoming' })).toEqual([])
  })
  it('rejects unsupported operations before any network side effects', async () => {
    await expect(dispatchWhatsApp('opaque', { type: 'whatsapp', phoneNumberId: 'number' }, whatsapp, { type: 'pin', messageId: '1' })).rejects.toThrow('cannot pin')
    await expect(dispatchTelegram('opaque', { ...telegram, chatType: 'group' }, { type: 'keyboard', text: 'Open', rows: [[{ label: 'Open', webApp: 'https://example.org' }]] })).rejects.toThrow('private chat')
    expect(transport.telegram).not.toHaveBeenCalled(); expect(transport.whatsapp).not.toHaveBeenCalled(); expect(transport.upload).not.toHaveBeenCalled()
  })
  it('reuses verified original Telegram sticker IDs only for the matching connection and media kind', async () => {
    const attachment = { path: '/realm/fern', fileName: 'fern.tgs', mime: 'application/x-tgsticker', providerReference: { id: 'original', channelId: 'bot', media: 'sticker' as const, metadata: { media: 'sticker' as const } } }
    await dispatchTelegram('opaque', telegram, { type: 'attachment', media: 'sticker', attachmentId: 'fern' }, attachment)
    expect(JSON.parse(transport.telegram.mock.calls[0][1].body)).toMatchObject({ sticker: 'original' })
    expect(transport.upload).not.toHaveBeenCalled()
    transport.upload.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: { message_id: 4 } })))
    await dispatchTelegram('opaque', { ...telegram, channelId: 'different' }, { type: 'attachment', media: 'sticker', attachmentId: 'fern' }, attachment)
    expect(transport.upload).toHaveBeenCalledOnce()
  })
  it('checks WhatsApp media references and uploads the preserved original when they expired', async () => {
    const attachment = { path: '/realm/fern', fileName: 'fern.webp', mime: 'image/webp', providerReference: { id: 'original', channelId: 'bot', media: 'sticker' as const, metadata: { media: 'sticker' as const } } }
    transport.whatsapp.mockResolvedValueOnce(new Response('{}')).mockResolvedValueOnce(new Response(JSON.stringify({ messages: [{ id: 'sent' }] })))
    await dispatchWhatsApp('opaque', { type: 'whatsapp', phoneNumberId: 'number' }, whatsapp, { type: 'attachment', media: 'sticker', attachmentId: 'fern' }, attachment)
    expect(transport.upload).not.toHaveBeenCalled()
    expect(JSON.parse(transport.whatsapp.mock.calls[1][1].body)).toMatchObject({ sticker: { id: 'original' } })
    transport.whatsapp.mockResolvedValueOnce(new Response('{}', { status: 404 })).mockResolvedValueOnce(new Response(JSON.stringify({ messages: [{ id: 'sent-new' }] })))
    transport.upload.mockResolvedValueOnce(new Response(JSON.stringify({ id: 'fresh' })))
    await dispatchWhatsApp('opaque', { type: 'whatsapp', phoneNumberId: 'number' }, whatsapp, { type: 'attachment', media: 'sticker', attachmentId: 'fern' }, attachment)
    expect(transport.upload).toHaveBeenCalledOnce()
    expect(JSON.parse(transport.whatsapp.mock.calls[3][1].body)).toMatchObject({ sticker: { id: 'fresh' } })
  })
})
