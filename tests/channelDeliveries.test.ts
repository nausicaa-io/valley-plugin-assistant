import { afterEach, describe, expect, it, vi } from 'vitest'
import { channelFixture, createBackendChannelFixture } from './backendChannelFixture'
import { conversationDeliveries } from '../src/backend/channels/deliveryRpc'
import { DeliveryRejected, type OutboundDelivery } from '../src/backend/channels/deliveryQueue'
import { networkError } from '../src/backend/channels/outcome'
import { deliveryOf, type DeliveryView } from '../src/delivery'
import { memoryChannels } from './memoryFiles'

const offline = () => networkError(Object.assign(new Error('getaddrinfo ENOTFOUND api.telegram.org'), { code: 'ENOTFOUND' }))
const incoming = (providerEventId = 'event-1') => ({ channelId: 'telegram', chatRef: '123', senderId: 'sender', chatType: 'private' as const, providerEventId, providerMessageId: providerEventId, text: 'How is the forest?', ts: Date.now() })
const open: Array<() => void> = []
afterEach(() => { for (const close of open.splice(0)) close() })
function fixture(data?: Parameters<typeof createBackendChannelFixture>[0]) {
  const made = createBackendChannelFixture(data), seen: DeliveryView[] = []
  const deliveries = conversationDeliveries({ bus: made.runtime.channels, replies: made.runtime.replies, chat: async id => channelFixture.threads.get(id) ?? null, session: id => made.runtime.coordinator.load(id), emit: view => seen.push(view) })
  const close = () => { deliveries.dispose(); made.runtime.channels.deliveries.close() }
  open.push(close)
  const answered = async (providerEventId?: string) => {
    const { conversationId } = await made.runtime.inbound('telegram', incoming(providerEventId))
    await vi.waitFor(() => expect(['IDLE', 'AWAITING_QUESTION']).toContain(made.runtime.coordinator.snapshot(conversationId)?.state))
    return conversationId
  }
  const reply = (conversationId: string) => deliveryOf(conversationId, made.runtime.coordinator.snapshot(conversationId)!.thread!.messages.at(-1)!)!
  return { ...made, deliveries, seen, answered, reply, close }
}
const texts = () => channelFixture.dispatch.mock.calls.map(call => (call[1] as { text?: string }).text)

describe('the state of a message, shown at the message', () => {
  it('keeps an answer given while offline and sends it once the connection is back', async () => {
    const { runtime, deliveries, seen, answered, reply } = fixture()
    channelFixture.dispatch.mockRejectedValue(offline())
    const id = await answered()
    await vi.waitFor(async () => expect(await deliveries.list(id)).toEqual([expect.objectContaining({ id: reply(id), state: 'WAITING' })]))
    channelFixture.dispatch.mockReset().mockResolvedValue(['provider-reply'])
    runtime.channels.deliveries.connected('telegram')
    await vi.waitFor(async () => expect((await deliveries.list(id))[0].state).toBe('ACCEPTED'))
    expect(texts()).toEqual(['Reply from agent.'])
    expect(channelFixture.infer).toHaveBeenCalledOnce()
    expect(seen.filter(view => view.id === reply(id)).map(view => view.state)).toEqual(expect.arrayContaining(['WAITING', 'ACCEPTED']))
    // Only the state crosses to the page, never the text.
    expect(JSON.stringify(seen)).not.toContain('Reply from agent.')
  })

  it('does not send by itself what has waited for more than 24 hours, and sends it when the person says so', async () => {
    const first = fixture(), start = Date.now()
    let now = start
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    channelFixture.dispatch.mockRejectedValue(offline())
    const id = await first.answered(), old = first.reply(id)
    await vi.waitFor(async () => expect((await first.deliveries.list(id))[0]?.state).toBe('WAITING'))
    now = start + 2 * 3_600_000
    await first.answered('event-2')
    const young = first.reply(id)
    await vi.waitFor(async () => expect(await first.deliveries.list(id)).toHaveLength(2))
    first.close(); await first.runtime.close()

    now = start + 25 * 3_600_000
    channelFixture.dispatch.mockReset().mockResolvedValue(['provider-reply'])
    const { runtime, deliveries } = fixture(first.data)
    await runtime.restore()
    const states = async () => Object.fromEntries((await deliveries.list(id)).map(view => [view.id, view]))
    await vi.waitFor(async () => expect((await states())[young].state).toBe('ACCEPTED'))
    expect((await states())[old]).toMatchObject({ state: 'FAILED', error: 'It waited for more than 24 hours, so Valley no longer sends it by itself.' })
    expect(channelFixture.dispatch).toHaveBeenCalledOnce()

    // Sent again while the network is gone it waits anew, not a day less.
    channelFixture.dispatch.mockRejectedValueOnce(offline())
    expect(await deliveries.resend(id, old)).toMatchObject({ state: 'WAITING' })
    now += 3_600_000
    runtime.channels.deliveries.connected('telegram')
    await vi.waitFor(async () => expect((await states())[old].state).toBe('ACCEPTED'))
    expect(channelFixture.dispatch).toHaveBeenCalledTimes(3)
    clock.mockRestore()
  })

  it('makes the buttons of a waiting plan work once its message is there', async () => {
    const { runtime, answered, deliveries } = fixture()
    channelFixture.dispatch.mockRejectedValue(offline())
    const id = await answered()
    await vi.waitFor(async () => expect((await deliveries.list(id))[0].state).toBe('WAITING'))
    await runtime.coordinator.change(id, async thread => { thread.plan = { id: 'plan', revision: 1, artifactHash: 'artifact', instructionSnapshotId: 'instructions', status: 'review', text: 'Plan' }; return {} })
    let sent = 0
    channelFixture.dispatch.mockReset().mockImplementation(async () => [`provider-${++sent}`])
    runtime.channels.deliveries.connected('telegram')
    await vi.waitFor(async () => expect((await runtime.channels.store.all<{ id: string; state?: string }>('telegram', 'action')).map(action => action.state)).toEqual(['OPEN', 'OPEN']))
    expect(channelFixture.dispatch).toHaveBeenCalledTimes(2)
  })

  it('shows the reason of a refusal after a restart, and sends the same text once when the person says so', async () => {
    const first = fixture()
    channelFixture.dispatch.mockRejectedValueOnce(new DeliveryRejected('Forbidden: bot was blocked by the user'))
    const id = await first.answered(), name = first.reply(id)
    await vi.waitFor(async () => expect((await first.deliveries.list(id))[0]?.state).toBe('FAILED'))
    first.close(); await first.runtime.close()
    const { deliveries, runtime } = fixture(first.data)
    await runtime.restore()
    expect(await deliveries.list(id)).toEqual([expect.objectContaining({ id: name, state: 'FAILED', error: 'Forbidden: bot was blocked by the user' })])
    expect(channelFixture.dispatch).toHaveBeenCalledTimes(1)
    expect((await deliveries.resend(id, name)).state).toBe('ACCEPTED')
    expect(texts()).toEqual(['Reply from agent.', 'Reply from agent.'])
    // Arrived: a second press sends nothing.
    await expect(deliveries.resend(id, name)).rejects.toThrow()
    expect(channelFixture.dispatch).toHaveBeenCalledTimes(2)
  })

  it('sends a message that may have arrived again only through the person, and only within its own conversation', async () => {
    const { deliveries, answered, reply, runtime } = fixture()
    channelFixture.dispatch.mockRejectedValueOnce(new Error('socket hang up'))
    const id = await answered()
    await vi.waitFor(async () => expect((await deliveries.list(id))[0]?.state).toBe('UNKNOWN'))
    runtime.channels.deliveries.connected('telegram')
    channelFixture.threads.set('other', { ...channelFixture.threads.get(id)!, id: 'other' })
    await expect(deliveries.resend('other', reply(id))).rejects.toThrow('unavailable to this conversation')
    expect(channelFixture.dispatch).toHaveBeenCalledTimes(1)
    expect((await deliveries.resend(id, reply(id))).state).toBe('ACCEPTED')
    expect(channelFixture.dispatch).toHaveBeenCalledTimes(2)
  })
})

describe('the delivery log', () => {
  const day = 86_400_000
  const delivery = (id: string, conversationId: string, createdAt: number, state = 'ACCEPTED') => ({ id, conversationId, createdAt, state, destination: { kind: 'telegram', conversationId, channelId: 'bot' }, content: { type: 'text', text: 'fern' }, providerMessageIds: ['1'] }) as unknown as OutboundDelivery & { conversationId: string }

  it('is bounded, and still knows the last answer of every conversation', async () => {
    const channels = memoryChannels(), now = Date.now(), old = now - 30 * day
    await channels.put('bot', 'delivery', delivery('reply:quiet:last', 'quiet', old - day), ...Array.from({ length: 60 }, (_, index) => delivery(`typed:quiet:${index}`, 'quiet', old + index)))
    await channels.put('bot', 'delivery', ...Array.from({ length: 200 }, (_, index) => delivery(`reply:busy:${index}`, 'busy', old + index)), delivery('manual:busy:waiting', 'busy', old - day, 'WAITING'))
    await channels.put('bot', 'reply', { id: 'reply:busy:0', conversationId: 'busy' }, { id: 'reply:busy:199', conversationId: 'busy' })
    await channels.put('bot', 'action', { id: 'action:old', conversationId: 'busy', expiresAt: now - 1 } as never, { id: 'action:open', conversationId: 'busy', expiresAt: now + day } as never)
    await channels.compact('bot', undefined, now)
    const kept = (await channels.all<OutboundDelivery & { conversationId: string }>('bot', 'delivery'))
    expect(kept.filter(value => value.conversationId === 'busy')).toHaveLength(51)
    expect(kept.map(value => value.id)).toEqual(expect.arrayContaining(['reply:quiet:last', 'reply:busy:199', 'manual:busy:waiting']))
    expect((await channels.all('bot', 'reply')).map(value => value.id)).toEqual(['reply:busy:199'])
    expect((await channels.all('bot', 'action')).map(value => value.id)).toEqual(['action:open'])
  })

  it('keeps everything of the last week', async () => {
    const channels = memoryChannels(), now = Date.now()
    await channels.put('bot', 'delivery', ...Array.from({ length: 200 }, (_, index) => delivery(`reply:busy:${index}`, 'busy', now - 6 * day + index)))
    await channels.compact('bot', undefined, now)
    expect(await channels.all('bot', 'delivery')).toHaveLength(200)
  })

  it('is rewritten while a connection stays on, without losing a record', async () => {
    const channels = memoryChannels(), file = `${channels.dir('bot')}/outbound.jsonl`
    await channels.put('bot', 'delivery', delivery('reply:fern:1', 'fern', 1))
    for (let index = 0; index < 2100; index++) await channels.put('bot', 'delivery', { ...delivery('reply:fern:2', 'fern', 2), error: String(index) })
    expect(channels.memory.text(file)!.trim().split('\n').length).toBeLessThan(200)
    expect(await channels.get('bot', 'delivery', 'reply:fern:2')).toMatchObject({ error: '2099' })
    expect(await channels.get('bot', 'delivery', 'reply:fern:1')).toBeTruthy()
  })
})
