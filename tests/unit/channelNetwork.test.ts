import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginBackendApi } from '@valley/plugin-sdk'
import { initBackend } from '../../src/backend/runtime'
import { telegramFetch, uploadFile, whatsappFetch } from '../../src/backend/channels/network'
import { neverLeft } from '../../src/backend/channels/outcome'
import { createTelegramChannel, openTelegramFile } from '../../src/backend/channels/telegram'

vi.mock('../../src/backend/attachments', () => ({ openOwnedAttachment: async () => null, findAttachment: async () => null }))
vi.mock('../../src/backend/secrets', async original => ({ ...await original<typeof import('../../src/backend/secrets')>(), credentialForEndpoint: async (handle: string) => handle }))

// Invented: Telegram's form and a mistyped one, as they stand in the address the host calls.
const HANDLE = '0f8fad5b-d9cb-469f-a165-70867728950e'
const TOKENS = ['4242424242:AAFernFernFernFernFernFernFernFernF', '42:mistyped-fern', 'fern']
const failing = (message: string, code?: string) => {
  const fail = async () => { throw Object.assign(new Error(message), code ? { code } : {}) }
  initBackend({
    network: { fetch: fail, fetchStream: fail, cancel: async () => {} },
    files: { openRealm: async () => ({ handle: 'file', size: 3 }), release: async () => {} }
  } as unknown as PluginBackendApi)
}
const messageOf = (run: Promise<unknown>) => run.then(() => { throw new Error('Expected a failure') }, (error: unknown) => error as Error)
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }) })
afterEach(() => { vi.useRealTimers() })

describe('an error of the network never shows a token', () => {
  it.each(TOKENS)('in the address of a Telegram request, a file or an upload (%s)', async token => {
    for (const address of [`https://api.telegram.org/bot${token}/sendMessage?chat_id=4242`, `/bot${token}/sendMessage`]) {
      failing(`request to ${address} failed, reason: socket hang up`)
      const errors = await Promise.all([
        messageOf(telegramFetch(`https://api.telegram.org/bot${HANDLE}/sendMessage`)),
        messageOf(openTelegramFile(HANDLE, 'leaf', async () => {})),
        messageOf(uploadFile('https://api.telegram.org/:token/sendPhoto', { handle: HANDLE, placement: 'path', name: 'token', prefix: 'bot' }, '/realm/fern.png', {}, 'photo'))
      ])
      for (const { message } of errors) { expect(message).not.toContain(token); expect(message).toContain('socket hang up') }
    }
  })

  it('nor what Settings and the log show of a Telegram connection', async () => {
    failing(`request to https://api.telegram.org/bot${TOKENS[0]}/getMe failed`)
    const onError = vi.fn(), channel = createTelegramChannel('bot')
    channel.start({ token: HANDLE, allowFrom: ['4242'], ingest: async () => {}, onError })
    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce())
    expect(onError.mock.calls[0][0]).not.toContain(TOKENS[0])
    expect(channel.lastError).toBe(onError.mock.calls[0][0])
    await channel.stop()
  })

  it('nor a WhatsApp request', async () => {
    failing('request with Bearer EAAGfernfernfernfernfern failed')
    expect((await messageOf(whatsappFetch('https://graph.facebook.com/v1.0/1/messages', { headers: { authorization: 'Bearer key' } }))).message).not.toContain('EAAGfern')
  })

  it('and still says that nothing left this computer', async () => {
    failing(`getaddrinfo ENOTFOUND https://api.telegram.org/bot${TOKENS[0]}/getMe`, 'ENOTFOUND')
    expect(neverLeft(await messageOf(telegramFetch(`https://api.telegram.org/bot${HANDLE}/getMe`)))).toBe(true)
  })
})
