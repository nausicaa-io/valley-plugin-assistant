// Valley gives a plugin 16 requests at once and counts an opened answer until it was read to its end or closed. An answer a
// connection leaves open takes one of them for 15 minutes: after 16 nothing goes out any more, while messages still come in.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginBackendApi } from '@valley/plugin-sdk'
import { initBackend } from '../src/backend/runtime'
import { createTelegramChannel, openTelegramFile } from '../src/backend/channels/telegram'
import { openWhatsAppMedia } from '../src/backend/channels/whatsapp'
import { dispatchTelegram } from '../src/backend/channels/adapters/telegram'
import { dispatchWhatsApp } from '../src/backend/channels/adapters/whatsapp'
import { DeliveryQueue, type OutboundDelivery } from '../src/backend/channels/deliveryQueue'
import type { ChannelInboundMessage, MessagingChannel } from '../src/backend/channels/types'
import type { MessageContent, MessageDestination } from '../src/contracts/channel'
import { memoryChannels } from './memoryFiles'

vi.mock('../src/backend/attachments', () => ({ openOwnedAttachment: async () => null, findAttachment: async () => null }))
vi.mock('../src/backend/secrets', async original => ({ ...await original<typeof import('../src/backend/secrets')>(), credentialForEndpoint: async (handle: string) => handle }))

const TOKEN = '0f8fad5b-d9cb-469f-a165-70867728950e', LIMIT = 16
interface Reply { status?: number; json?: unknown; body?: string; headers?: Record<string, string>; breaks?: string }
/** Valley's side of the network as far as its limit goes. `requests` are the addresses asked for, `open` the answers nobody ended. */
function host(answer: (url: string) => Reply | Promise<Reply>) {
  const open = new Map<string, { chunks: string[]; breaks?: string; cancel?: () => void }>(), requests: string[] = [], timeouts = new Map<string, number>()
  // `admit`: what the host checks before it knows of a request. A cancel in that time finds nothing.
  const line: { most: number; admit?: (url: string) => Promise<void> } = { most: 0 }
  initBackend({ network: {
    fetchStream: async (request: { url: string; requestId: string; timeoutMs: number }) => {
      await line.admit?.(request.url)
      if (open.size >= LIMIT) throw new Error('Network connection limit exceeded')
      requests.push(request.url); timeouts.set(request.url.split('/').pop()!.split('?')[0], request.timeoutMs)
      open.set(request.requestId, { chunks: [] }); line.most = Math.max(line.most, open.size)
      try {
        const stream = open.get(request.requestId)!
        const reply = await Promise.race([answer(request.url), new Promise<never>((_resolve, reject) => { stream.cancel = () => reject(new Error('Network request cancelled')) })])
        stream.chunks = [reply.body ?? JSON.stringify(reply.json ?? { ok: true, result: true })]; stream.breaks = reply.breaks
        return { streamId: request.requestId, status: reply.status ?? 200, headers: reply.headers ?? {} }
      } catch (error) { open.delete(request.requestId); throw error }
    },
    readStream: async (id: string) => {
      const stream = open.get(id)
      if (!stream) throw new Error('HTTP stream is unavailable')
      if (stream.chunks.length) return { bodyBase64: btoa(stream.chunks.shift()!), done: false }
      if (stream.breaks) throw new Error(stream.breaks)
      open.delete(id)
      return { bodyBase64: '', done: true }
    },
    cancel: async (id: string) => { open.get(id)?.cancel?.(); return open.delete(id) }
  } } as unknown as PluginBackendApi)
  return { open, requests, timeouts, line, count: (method: string) => requests.filter(url => url.includes(`/${method}`)).length }
}
const channels: MessagingChannel[] = []
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }) })
afterEach(async () => { await Promise.all(channels.splice(0).map(channel => channel.stop())); vi.useRealTimers() })

const until = async (done: () => boolean) => { for (let step = 0; step < 4000 && !done(); step++) await vi.advanceTimersByTimeAsync(1_000); expect(done()).toBe(true) }
const listen = () => {
  const channel = createTelegramChannel('bot'), taken: ChannelInboundMessage[] = [], refused = vi.fn(async () => {}), onError = vi.fn()
  channels.push(channel)
  channel.start({ token: TOKEN, allowFrom: ['-1001', '4242'], ingest: async message => { taken.push(message) }, onRefused: refused, onError })
  return { channel, taken, refused, onError }
}
const never = new Promise<never>(() => {})
const say = (text: string) => dispatchTelegram(TOKEN, { kind: 'telegram', conversationId: 'chat', chatRef: '4242' }, { type: 'text', text })
const sent = { json: { ok: true, result: { message_id: 900 } } }
const press = (update_id: number, from: number, data = 'choice:fern') => ({ update_id, callback_query: { id: `query-${update_id}`, data, from: { id: from }, message: { message_id: 9, chat: { id: -1001, type: 'supergroup' } } } })

describe('no answer of Telegram stays open', () => {
  it.each([['a stranger, which cost no request', 5150, 0], ['a listed person', 4242, 40]])('after 40 presses of a button by %s an answer still goes out', async (_who, from, acknowledged) => {
    let polls = 0
    const line = host(url => url.includes('/getUpdates') ? ++polls > 1 ? never : { json: { ok: true, result: Array.from({ length: 40 }, (_, index) => press(index + 1, from)) } } : url.includes('/sendMessage') ? sent : {})
    listen()
    await until(() => polls === 2)
    expect(line.count('answerCallbackQuery')).toBe(acknowledged)
    expect(await say('Both beds are watered.')).toEqual(['900'])
    // Only the running poll is open, and the presses were acknowledged one after the other.
    expect(line.open.size).toBe(1)
    expect(line.line.most).toBeLessThanOrEqual(2)
  })

  it('nor after the command menu was sent 40 times, also when Telegram refuses it', async () => {
    let status = 200
    const line = host(url => url.includes('/sendMessage') ? sent : { status, json: { ok: status === 200 } })
    const channel = createTelegramChannel('bot')
    for (let round = 0; round < 40; round++) { status = round % 2 ? 429 : 200; await channel.registerCommands!(TOKEN, [{ command: 'water', description: 'Water a bed' }]) }
    expect(line.count('setMyCommands')).toBe(40)
    expect(line.open.size).toBe(0)
    expect(await say('Both beds are watered.')).toEqual(['900'])
  })

  it('nor after 40 failed polls in a row, and the next one that works connects again', async () => {
    let polls = 0
    const line = host(url => !url.includes('/getUpdates') ? { status: 502 } : ++polls <= 40 ? { status: 502, body: 'Bad Gateway' } : polls === 41 ? { json: { ok: true, result: [] } } : never)
    const { channel } = listen()
    await until(() => polls === 42)
    expect(channel.connected).toBe(true)
    expect(line.open.size).toBe(1)
  })

  it('nor when an answer breaks off, or never ends', async () => {
    let polls = 0
    const line = host(url => !url.includes('/getUpdates') ? {} : ++polls === 1 ? { body: '{"ok":', breaks: 'read ECONNRESET' } : never)
    listen()
    // The second poll gets no answer: after its own time it is given up, and a third one starts.
    await until(() => polls === 3)
    expect(line.open.size).toBe(1)
  })

  it('nor a file that is refused, too old, given up or not read by its receiver', async () => {
    const line = host(url => url.includes('/getFile') ? fails === 'getFile' ? { status: 400 } : { json: { ok: true, result: { file_path: 'photos/fern.png' } } } : fails === 'file' ? { status: 404 } : { body: 'spores' })
    let fails = ''
    for (fails of ['getFile', 'file']) for (let round = 0; round < 20; round++) await expect(openTelegramFile(TOKEN, 'fern', async () => 'read')).rejects.toThrow(fails === 'file' ? '404' : '400')
    fails = ''
    expect(await openTelegramFile(TOKEN, 'fern', response => response.text())).toBe('spores')
    expect(await openTelegramFile(TOKEN, 'fern', async () => 'not read')).toBe('not read')
    await expect(openTelegramFile(TOKEN, 'fern', async () => { throw new Error('disk full') })).rejects.toThrow('disk full')
    const stop = new AbortController()
    await expect(openTelegramFile(TOKEN, 'fern', async response => { stop.abort(new Error('stopped')); return response.text() }, stop.signal)).rejects.toThrow('stopped')
    // Also a receiver that still holds its reader.
    await openTelegramFile(TOKEN, 'fern', async response => { await response.body!.getReader().read() })
    expect(line.open.size).toBe(0)
  })

  it('gives up after half a minute what nobody waits for, and lets a message take its time', async () => {
    let polls = 0
    const line = host(url => url.includes('/getUpdates') ? ++polls > 1 ? never : { json: { ok: true, result: [press(1, 4242)] } } : url.includes('/sendMessage') ? sent : {})
    const { channel } = listen()
    await until(() => polls === 2)
    await channel.registerCommands!(TOKEN, [])
    await say('Both beds are watered.')
    await dispatchTelegram(TOKEN, { kind: 'telegram', conversationId: 'chat', chatRef: '4242' }, { type: 'activity', action: 'typing' })
    await dispatchTelegram(TOKEN, { kind: 'telegram', conversationId: 'chat', chatRef: '4242' }, { type: 'markup', messageId: '900', choices: [{ label: 'Closed', value: 'q:fern:done' }] })
    expect(Object.fromEntries(line.timeouts)).toMatchObject({ answerCallbackQuery: 30_000, setMyCommands: 30_000, sendChatAction: 30_000, editMessageReplyMarkup: 30_000, sendMessage: 900_000 })
  })
})

describe('no answer of WhatsApp stays open', () => {
  const file = { mediaId: 'leaf', kind: 'image' as const, fileName: 'leaf.png', mime: 'image/png', metadata: { media: 'image' as const } }
  it('neither a file that is refused, has to be asked for again, or is not read', async () => {
    let meta = 200, media = 200
    const line = host(url => url.includes('/leaf') ? { status: meta, json: { url: 'https://lookaside.fbsbx.com/file', mime_type: 'image/png' } } : { status: media, body: 'spores' })
    const load = (read: (loaded: { response: Response }) => Promise<unknown> = loaded => loaded.response.text()) => openWhatsAppMedia(TOKEN, 'v21.0', file, read)
    for (const [first, second] of [[500, 200], [200, 404], [200, 403]]) { meta = first; media = second; for (let round = 0; round < 20; round++) await expect(load()).rejects.toThrow(String(first === 200 ? second : first)) }
    meta = media = 200
    expect(await load()).toBe('spores')
    await expect(load(async () => { throw new Error('disk full') })).rejects.toThrow('disk full')
    expect(line.open.size).toBe(0)
  })

  it('nor a message that was refused, or whose answer cannot be read', async () => {
    let reply: Reply = {}
    const line = host(() => reply)
    const send = () => dispatchWhatsApp(TOKEN, { type: 'whatsapp', phoneNumberId: 'number' }, { kind: 'whatsapp', conversationId: 'chat', chatRef: '15550100001' }, { type: 'text', text: 'Both beds are watered.' })
    for (reply of [{ status: 400, json: { error: { message: 'no', code: 100 } } }, { status: 502, body: 'Bad Gateway' }, { body: '{', breaks: 'read ECONNRESET' }]) for (let round = 0; round < 20; round++) await expect(send()).rejects.toThrow()
    reply = { json: { messages: [{ id: 'wamid.1' }] } }
    expect(await send()).toEqual(['wamid.1'])
    expect(line.open.size).toBe(0)
  })
})

it('ends the answer of a request that was given up before the host knew of it', async () => {
  const line = host(url => url.includes('/getFile') ? { json: { ok: true, result: { file_path: 'photos/fern.png' } } } : { body: 'spores' })
  for (const step of ['getFile', 'fern.png']) {
    const stop = new AbortController()
    let admit!: () => void
    line.line.admit = async url => { if (url.includes(step)) await new Promise<void>(resolve => { admit = resolve }) }
    const loading = expect(openTelegramFile(TOKEN, 'fern', response => response.text(), stop.signal)).rejects.toThrow('stopped')
    await vi.waitFor(() => expect(admit).toBeDefined())
    stop.abort(new Error('stopped')); await vi.advanceTimersByTimeAsync(1)
    admit(); await loading
    expect(line.count(step)).toBe(1)
    expect(line.open.size).toBe(0)
  }
})

describe('what may be sent again by itself', () => {
  const providers = {
    telegram: { destination: { kind: 'telegram' as const, conversationId: 'chat', channelId: 'bot', chatRef: '4242' }, says: (text: string) => ({ ok: false, description: text }), send: (destination: MessageDestination, content: MessageContent) => dispatchTelegram(TOKEN, destination, content) },
    whatsapp: { destination: { kind: 'whatsapp' as const, conversationId: 'chat', channelId: 'bot', chatRef: '15550100001' }, says: (text: string) => ({ error: { message: text, code: 2 } }), send: (destination: MessageDestination, content: MessageContent) => dispatchWhatsApp(TOKEN, { type: 'whatsapp', phoneNumberId: 'number' }, destination, content) }
  }
  const PHRASES = ['Network connection limit exceeded', 'connect ETIMEDOUT 10.0.0.1:443', 'upstream: getaddrinfo ENOTFOUND backend', 'Client network socket disconnected before secure TLS connection was established']
  const deliver = async (kind: 'telegram' | 'whatsapp') => {
    const { destination, send } = providers[kind], content = { type: 'text' as const, text: 'Both beds are watered.' }
    const queue = new DeliveryQueue(memoryChannels(), async () => part => send(destination, part))
    const { state } = await queue.send({ id: 'reply', destination, content }, () => send(destination, content))
    await vi.advanceTimersByTimeAsync(600_000)
    queue.close()
    return state
  }

  it.each(['telegram', 'whatsapp'] as const)('nothing %s answered, whatever its words are', async kind => {
    for (const text of PHRASES) for (const reply of [{ status: 502, json: providers[kind].says(text) }, { status: 502, body: text }, { json: providers[kind].says(text), breaks: text }, { body: '{', breaks: text }]) {
      const line = host(() => reply)
      expect(await deliver(kind), JSON.stringify(reply)).toMatch(/^(?:UNKNOWN|FAILED)$/)
      expect(line.requests, JSON.stringify(reply)).toHaveLength(1)
    }
  })

  it.each(['telegram', 'whatsapp'] as const)('nothing that broke off on its way to %s, also when the network is gone then', async kind => {
    for (const code of ['EHOSTUNREACH', 'ENETDOWN', 'ECONNRESET']) for (const call of ['read', 'write']) {
      const line = host(() => { throw Object.assign(new Error(`${call} ${code}`), { code }) })
      expect(await deliver(kind), `${call} ${code}`).toBe('UNKNOWN')
      expect(line.requests).toHaveLength(1)
    }
  })

  it.each(['telegram', 'whatsapp'] as const)('but a message to %s that got no connection', async kind => {
    for (const [message, code] of [['getaddrinfo ENOTFOUND api.example.com', 'ENOTFOUND'], ['connect ETIMEDOUT 10.0.0.1:443', 'ETIMEDOUT'], ['connect EHOSTUNREACH 10.0.0.1:443', 'EHOSTUNREACH']]) {
      let down = true
      const line = host(() => { if (down) { down = false; throw Object.assign(new Error(message), { code }) } return kind === 'telegram' ? sent : { json: { messages: [{ id: 'wamid.1' }] } } })
      expect(await deliver(kind), message).toBe('WAITING')
      expect(line.requests).toHaveLength(2)
    }
  })
})

it('a message Valley could not open a request for waits, and is sent by itself', async () => {
  const line = host(() => sent), repository = memoryChannels()
  for (let index = 0; index < LIMIT; index++) line.open.set(`other-${index}`, { chunks: [] })
  const destination = { kind: 'telegram' as const, conversationId: 'chat', channelId: 'bot', chatRef: '4242' }, content = { type: 'text' as const, text: 'Both beds are watered.' }
  const queue = new DeliveryQueue(repository, async () => part => dispatchTelegram(TOKEN, destination, part))
  expect((await queue.send({ id: 'reply', destination, content }, () => dispatchTelegram(TOKEN, destination, content))).state).toBe('WAITING')
  expect(line.requests).toEqual([])
  line.open.clear()
  await vi.advanceTimersByTimeAsync(60_000)
  expect((await repository.get<OutboundDelivery>('bot', 'delivery', 'reply'))).toMatchObject({ state: 'ACCEPTED', providerMessageIds: ['900'] })
  expect(line.count('sendMessage')).toBe(1)
  queue.close()
})
