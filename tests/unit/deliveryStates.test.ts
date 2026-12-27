import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginBackendApi } from '@valley/plugin-sdk'
import type { MessageContent } from '../../src/contracts/channel'
import { DeliveryQueue, DeliveryRejected, type OutboundDelivery } from '../../src/backend/channels/deliveryQueue'
import { DeliveryLimited, FormattingRejected, networkError, neverLeft } from '../../src/backend/channels/outcome'
import { initBackend } from '../../src/backend/runtime'
import { memoryChannels } from '../memoryFiles'

const offline = () => networkError(Object.assign(new Error('getaddrinfo ENOTFOUND api.telegram.org'), { code: 'ENOTFOUND' })) as Error
const message = (id: string, text = id, chatRef = '1') => ({ id, destination: { kind: 'telegram' as const, conversationId: `chat-${chatRef}`, channelId: 'bot', chatRef }, content: { type: 'text' as const, text } })
const textOf = (content: MessageContent) => (content as { text: string }).text
const queues: DeliveryQueue[] = []
/** A queue whose resumed sends go through the same provider function as the first ones. */
function fixture(provider: (content: MessageContent) => Promise<string[]>, repository = memoryChannels()) {
  const queue = new DeliveryQueue(repository, async () => provider)
  queues.push(queue)
  return { queue, repository, send: (input: ReturnType<typeof message>, again?: 'refused' | 'unknown') => queue.sendParts(input, [input.content], provider, again), state: async (id: string) => (await repository.get<OutboundDelivery>('bot', 'delivery', id))?.state }
}
beforeEach(() => { vi.useFakeTimers(); initBackend({} as PluginBackendApi) })
afterEach(() => { for (const queue of queues.splice(0)) queue.close(); vi.useRealTimers() })

describe('what a failed send proves', () => {
  it('knows a request that never left from one whose answer is missing', () => {
    for (const text of ['getaddrinfo EAI_AGAIN api.telegram.org', 'connect ECONNREFUSED 127.0.0.1:443', 'connect ETIMEDOUT 149.154.167.220:443', 'Client network socket disconnected before secure TLS connection was established', 'Network connection limit exceeded']) {
      expect(neverLeft(networkError(new Error(text))), text).toBe(true)
      // The same words from anywhere but Valley's network prove nothing.
      expect(neverLeft(new Error(text)), text).toBe(false)
    }
    for (const text of ['HTTP request timed out', 'socket hang up', 'read ECONNRESET', 'write EPIPE', 'Telegram returned an unrecognized response']) expect(neverLeft(networkError(new Error(text))), text).toBe(false)
    for (const [text, code] of [['socket hang up', 'ECONNRESET'], ['read EHOSTUNREACH', 'EHOSTUNREACH'], ['write ENETDOWN', 'ENETDOWN']]) expect(neverLeft(networkError(Object.assign(new Error(text), { code }))), text).toBe(false)
  })
})

describe('a message that cannot go out now', () => {
  it('waits for the network and is sent by itself, before the messages that came after it', async () => {
    let online = false
    const provider = vi.fn(async (content: MessageContent) => { if (!online) throw offline(); return [`sent:${textOf(content)}`] })
    const { send, state } = fixture(provider)
    expect((await send(message('first'))).state).toBe('WAITING')
    expect((await send(message('second'))).state).toBe('WAITING')
    // The second one was not even tried: it may not arrive before the first.
    expect(provider).toHaveBeenCalledTimes(1)
    online = true
    await vi.advanceTimersByTimeAsync(60_000)
    expect(provider.mock.calls.slice(1).map(call => textOf(call[0]))).toEqual(['first', 'second'])
    expect([await state('first'), await state('second')]).toEqual(['ACCEPTED', 'ACCEPTED'])
    await vi.advanceTimersByTimeAsync(600_000)
    expect(provider).toHaveBeenCalledTimes(3)
  })

  it('does not hold up another chat', async () => {
    const provider = vi.fn(async (content: MessageContent) => { if (textOf(content) === 'held') throw new DeliveryLimited('Too Many Requests', 30_000); return ['ok'] })
    const { send } = fixture(provider)
    await send(message('held'))
    expect((await send(message('other', 'other', '2'))).state).toBe('ACCEPTED')
  })

  it('waits as long as the provider named, not shorter', async () => {
    let limited = true
    const provider = vi.fn(async () => { if (limited) { limited = false; throw new DeliveryLimited('Too Many Requests: retry after 40', 40_000) } return ['ok'] })
    const { send, state } = fixture(provider)
    const receipt = await send(message('reply'))
    expect(receipt).toMatchObject({ state: 'LIMITED', dueAt: Date.now() + 40_000 })
    await vi.advanceTimersByTimeAsync(39_000)
    expect(provider).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await state('reply')).toBe('ACCEPTED')
    expect(provider).toHaveBeenCalledTimes(2)
  })

  it('goes on with the next message when a waiting one is refused in the end', async () => {
    let online = false
    const provider = vi.fn(async (content: MessageContent) => { if (!online) throw offline(); if (textOf(content) === 'first') throw new DeliveryRejected('chat not found'); return ['ok'] })
    const { send, state } = fixture(provider)
    await send(message('first')); await send(message('second'))
    online = true
    await vi.advanceTimersByTimeAsync(60_000)
    expect([await state('first'), await state('second')]).toEqual(['FAILED', 'ACCEPTED'])
  })

  it('is sent after a restart, in order, and an interrupted send is not', async () => {
    const repository = memoryChannels(), first = fixture(async () => { throw offline() }, repository)
    await first.send(message('one')); await first.send(message('two'))
    await repository.put('bot', 'delivery', { ...message('cut', 'cut', '2'), conversationId: 'chat-2', state: 'DISPATCHING', providerMessageIds: [], parts: [{ id: 'cut:0', content: { type: 'text', text: 'cut' }, state: 'DISPATCHING', providerMessageIds: [] }] } as OutboundDelivery)
    first.queue.close()
    initBackend({} as PluginBackendApi)
    const provider = vi.fn(async (_content: MessageContent) => ['ok']), second = fixture(provider, memoryChannels(repository.memory))
    await second.queue.recover()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(provider.mock.calls.map(call => textOf(call[0]))).toEqual(['one', 'two'])
    expect(await second.state('cut')).toBe('UNKNOWN')
  })

  it('tells once when a waiting message finally arrived', async () => {
    let online = false
    const { send, queue } = fixture(async () => { if (!online) throw offline(); return ['ok'] }), arrived = vi.fn()
    queue.onArrived(arrived)
    await send(message('reply'))
    expect(arrived).not.toHaveBeenCalled()
    online = true
    await vi.advanceTimersByTimeAsync(60_000)
    expect(arrived).toHaveBeenCalledOnce()
    expect(arrived.mock.calls[0][0]).toMatchObject({ id: 'reply', state: 'ACCEPTED' })
  })

  it('is tried at once when the connection is known to be back, but not while the provider asked to wait', async () => {
    let online = false, limited = true
    const { send, queue, state } = fixture(async content => {
      if (textOf(content) === 'limited') { if (limited) throw new DeliveryLimited('Too Many Requests', 50_000); return ['ok'] }
      if (!online) throw offline(); return ['ok']
    })
    await send(message('waiting')); await send(message('limited', 'limited', '2'))
    online = true; limited = false
    queue.connected('bot')
    await vi.advanceTimersByTimeAsync(10)
    expect(await state('waiting')).toBe('ACCEPTED')
    expect(await state('limited')).toBe('LIMITED')
  })
})

describe('a message that only counts now', () => {
  const now = (id: string) => ({ ...message(id), hold: false as const })

  it('is not kept for later when the network is gone, the provider is busy or others wait before it', async () => {
    let failure: Error | undefined = offline()
    const provider = vi.fn(async (_content: MessageContent) => { if (failure) throw failure; return ['ok'] })
    const { send, state, queue } = fixture(provider)
    expect(await send(now('offline'))).toMatchObject({ state: 'FAILED', error: expect.stringContaining('ENOTFOUND') })
    failure = new DeliveryLimited('Too Many Requests', 1_000)
    expect((await send(now('busy'))).state).toBe('FAILED')
    await send(message('waiting'))
    expect((await send(now('behind'))).state).toBe('FAILED')
    expect(provider).toHaveBeenCalledTimes(3)
    failure = undefined
    queue.connected('bot')
    await vi.advanceTimersByTimeAsync(600_000)
    expect(provider.mock.calls.map(call => textOf(call[0]))).toEqual(['offline', 'busy', 'waiting', 'waiting'])
    expect([await state('offline'), await state('busy'), await state('behind'), await state('waiting')]).toEqual(['FAILED', 'FAILED', 'FAILED', 'ACCEPTED'])
  })

  it('is not sent after a restart, and nobody can send it again', async () => {
    const provider = vi.fn(async () => ['ok'])
    const { send, state, queue, repository } = fixture(provider)
    await repository.put('bot', 'delivery', { ...now('approval'), conversationId: 'chat-1', state: 'PENDING', createdAt: 1, providerMessageIds: [], parts: [{ id: 'approval:0', content: now('approval').content, state: 'PENDING', providerMessageIds: [] }] })
    await queue.recover()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(await state('approval')).toBe('FAILED')
    await send(now('approval'), 'refused'); await send(now('approval'), 'unknown')
    expect(provider).not.toHaveBeenCalled()
  })
})

describe('a message the provider refused', () => {
  it('goes out once more as plain text when only its formatting was refused', async () => {
    const provider = vi.fn(async (content: MessageContent) => { if ((content as { format?: string }).format === 'telegramHtml') throw new FormattingRejected("Bad Request: can't parse entities"); return ['ok'] })
    const { queue } = fixture(provider)
    const input = message('reply', 'a < **b** [c](https://example.org)')
    const receipt = await queue.sendParts(input, [{ type: 'text', text: 'a &lt; <b>b</b> <a href="https://example.org">c</a>', format: 'telegramHtml' }], provider)
    expect(receipt.state).toBe('ACCEPTED')
    expect(provider).toHaveBeenCalledTimes(2)
    expect(provider.mock.calls[1][0]).toEqual({ type: 'text', text: 'a < b c (https://example.org)', format: 'plain' })
  })

  it('stays refused when the plain text is refused too', async () => {
    const provider = vi.fn(async () => { throw new FormattingRejected("Bad Request: can't parse entities") })
    const { send, state } = fixture(provider)
    await send(message('reply'))
    expect(await state('reply')).toBe('FAILED')
    expect(provider).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(600_000)
    expect(provider).toHaveBeenCalledTimes(2)
  })
})

describe('a message nobody confirmed', () => {
  it('is never sent again by itself, only when a person says so', async () => {
    let lost = true
    const provider = vi.fn(async () => { if (lost) throw new Error('socket hang up'); return ['ok'] })
    const { send, state, queue } = fixture(provider)
    await send(message('reply'))
    expect(await state('reply')).toBe('UNKNOWN')
    lost = false
    await send(message('reply')); await send(message('reply'), 'refused'); queue.connected('bot')
    await vi.advanceTimersByTimeAsync(600_000)
    expect(provider).toHaveBeenCalledTimes(1)
    expect((await send(message('reply'), 'unknown')).state).toBe('ACCEPTED')
    expect(provider).toHaveBeenCalledTimes(2)
  })
})
