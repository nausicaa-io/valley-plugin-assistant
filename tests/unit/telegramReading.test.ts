import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginBackendApi } from '@valley/plugin-sdk'
import { initBackend } from '../../src/backend/runtime'
import { createTelegramChannel, parseUpdates } from '../../src/backend/channels/telegram'
import { telegramPosition } from '../../src/backend/channels/position'
import type { ChannelInboundMessage, ChannelLifecycleEvent, MessagingChannel, MessagingChannelContext } from '../../src/backend/channels/types'
import { memoryChannels } from '../memoryFiles'

const network = vi.hoisted(() => ({ fetch: vi.fn<(url: string) => Promise<Response>>() }))
vi.mock('../../src/backend/channels/network', () => ({ telegramFetch: network.fetch }))

const DAY = 86_400_000
/** The Bot API as far as reading goes: an update stays until a poll names a higher offset. */
function bot(id = 777, username = 'valley_bot') {
  const updates: Array<{ update_id: number }> = [], offsets: number[] = []
  let wake: (() => void) | undefined
  const answer = (result: unknown) => new Response(JSON.stringify({ ok: true, result }))
  network.fetch.mockImplementation(async url => {
    if (url.endsWith('/getMe')) return answer({ id, is_bot: true, first_name: 'Valley', username })
    if (!url.includes('/getUpdates')) return answer(true)
    const offset = Number(new URL(url).searchParams.get('offset'))
    offsets.push(offset)
    if (offset > 0) while (updates.length && updates[0].update_id < offset) updates.shift()
    if (!updates.length) await new Promise<void>(resolve => { wake = resolve })
    return answer([...updates])
  })
  return { updates, offsets, push: (...next: Array<{ update_id: number; [kind: string]: unknown }>) => { updates.push(...next); wake?.() }, release: () => wake?.() }
}
const chat = { id: 12, type: 'private' }, moss = { id: 12, first_name: 'Moss' }
const said = (update_id: number, text: string) => ({ update_id, message: { message_id: update_id, chat, from: moss, text } })
const running: Array<{ channel: MessagingChannel; release(): void }> = []
function read(server: ReturnType<typeof bot>, store = memoryChannels(), override: Partial<MessagingChannelContext> = {}) {
  const taken: string[] = [], channel = createTelegramChannel('bot')
  channel.start({
    token: 'token', allowFrom: ['12', '-5'], position: telegramPosition(store, 'bot'), onError: () => {},
    ingest: async (message: ChannelInboundMessage) => { taken.push(message.text || String(message.data)) },
    ingestEvent: async (event: ChannelLifecycleEvent) => { taken.push(`${event.type}:${event.text ?? event.emoji}`) }, ...override
  })
  running.push({ channel, release: server.release })
  return { taken, store, stop: async () => { const stopped = channel.stop(); server.release(); await stopped } }
}
beforeEach(() => { initBackend({} as PluginBackendApi) })
afterEach(async () => { vi.restoreAllMocks(); for (const { channel, release } of running.splice(0)) { const stopped = channel.stop(); release(); await stopped } })

describe('where Telegram was read up to', () => {
  it('goes on after a restart where it stopped, and takes what came meanwhile', async () => {
    const server = bot(), store = memoryChannels()
    server.push(said(40, 'first'))
    const before = read(server, store)
    await vi.waitFor(() => expect(server.offsets).toEqual([0, 41]))
    await before.stop()
    server.push(said(41, 'while closed'))
    const after = read(server, store)
    await vi.waitFor(() => expect(after.taken).toEqual(['while closed']))
    expect(server.offsets[2]).toBe(41)
  })

  it('does not move on when a message could not be stored', async () => {
    const server = bot(), store = memoryChannels()
    server.push(said(40, 'first'))
    const reading = read(server, store, { ingest: async () => { throw new Error('disk full') } })
    await vi.waitFor(() => expect(server.offsets).toEqual([0]))
    await reading.stop()
    expect(await store.all('bot', 'position')).toEqual([])
    const after = read(server, store)
    await vi.waitFor(() => expect(after.taken).toEqual(['first']))
  })

  it('never uses the position of another bot, or one so old that Telegram may count anew', async () => {
    const store = memoryChannels(), position = telegramPosition(store, 'bot')
    await position.save('555', 9000)
    const other = bot(); other.push(said(40, 'to the new bot'))
    const reading = read(other, store)
    await vi.waitFor(() => expect(reading.taken).toEqual(['to the new bot']))
    await reading.stop()
    await store.put('bot', 'position', { id: 'telegram', bot: '777', offset: 9000, at: Date.now() - 8 * DAY } as never)
    const quiet = bot(); quiet.push(said(41, 'after a quiet week'))
    const later = read(quiet, store)
    await vi.waitFor(() => expect(later.taken).toEqual(['after a quiet week']))
    expect(quiet.offsets[0]).toBe(0)
  })

  it('hands over messages, edits and reactions in the order Telegram gave them, only from people who may write', async () => {
    const server = bot(), stranger = { id: 99, first_name: 'Stranger' }, group = { id: -5, type: 'supergroup' }
    server.push(
      said(40, 'first'),
      { update_id: 41, edited_message: { message_id: 40, chat, from: moss, text: 'first, corrected' } },
      said(42, 'second'),
      { update_id: 43, message_reaction: { chat, message_id: 40, user: moss, new_reaction: [{ type: 'emoji', emoji: '👍' }] } },
      { update_id: 44, edited_message: { message_id: 40, chat: group, from: stranger, text: 'not mine' } },
      { update_id: 45, message_reaction: { chat: group, message_id: 40, user: stranger, new_reaction: [{ type: 'emoji', emoji: '👎' }] } }
    )
    const reading = read(server)
    await vi.waitFor(() => expect(server.offsets).toContain(46))
    expect(reading.taken).toEqual(['first', 'edited:first, corrected', 'second', 'reaction:👍'])
  })
})

describe('what Telegram says about a message', () => {
  it('takes a command of its own bot from a group menu, and leaves one for another bot alone', () => {
    const group = (text: string) => parseUpdates({ result: [{ update_id: 1, message: { message_id: 1, chat: { id: -5, type: 'supergroup' }, from: moss, text } }] }, { id: '777', username: 'valley_bot' }).messages[0].text
    expect(group('/stop@valley_bot')).toBe('/stop')
    expect(group('/Model@Valley_Bot fast')).toBe('/Model fast')
    expect(group('/stop@other_bot')).toBe('/stop@other_bot')
    expect(group('ask /stop@valley_bot')).toBe('ask /stop@valley_bot')
  })

  it('names the album, and the message it answers with its writer', () => {
    const { messages } = parseUpdates({ result: [
      { update_id: 1, message: { message_id: 1, chat, from: moss, media_group_id: '88', photo: [{ file_id: 'a' }] } },
      { update_id: 2, message: { message_id: 2, chat, from: moss, text: 'This one', reply_to_message: { message_id: 1, from: { id: 777, first_name: 'Valley' }, text: 'Water the ferns or the moss?' } } },
      { update_id: 3, message: { message_id: 3, chat, from: moss, text: 'And that', quote: { text: 'the moss' }, reply_to_message: { message_id: 1, from: { id: 13, first_name: 'Fern' }, text: 'Water the ferns or the moss?' } } },
      { update_id: 4, message: { message_id: 4, chat, from: moss, text: 'In a topic', reply_to_message: { message_id: 1, from: moss } } }
    ] }, { id: '777', username: 'valley_bot' })
    expect(messages[0]).toMatchObject({ albumId: '88', text: '' })
    expect(messages.map(message => message.quote)).toEqual([undefined, { own: true, text: 'Water the ferns or the moss?' }, { from: 'Fern', text: 'the moss' }, undefined])
  })
})
