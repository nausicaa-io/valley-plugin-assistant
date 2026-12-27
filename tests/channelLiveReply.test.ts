import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeHooks } from '../src/backend/runtimes'
// First: its mocks have to be in place before anything of the backend is loaded.
import { channelFixture, createBackendChannelFixture } from './backendChannelFixture'
import type { MessageContent, MessageDestination } from '../src/contracts/channel'
import { LiveReply } from '../src/backend/channels/liveReply'
import { DeliveryLimited, DeliveryRejected } from '../src/backend/channels/outcome'
import type { OutboundDelivery } from '../src/backend/channels/deliveryQueue'

const LONG = 'The ferns by the pond need water every second day in summer'
type Sent = { type: string; text?: string; messageId?: string; format?: string }

describe('an answer shown while it is written', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })
  function fixture(options: { group?: boolean; waits?: boolean } = {}) {
    const sent: Sent[] = []
    const dispatch = vi.fn(async (content: MessageContent) => { sent.push(content as Sent); return content.type === 'text' ? ['7'] : [] })
    const live = new LiveReply({ dispatch, waits: () => Boolean(options.waits), ready: async () => undefined }, { chatType: options.group ? 'supergroup' : 'private' })
    return { live, dispatch, sent }
  }

  it('is one message that changes at most once a second, and starts only with something to read', async () => {
    const { live, sent } = fixture()
    live.show('The')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(sent).toEqual([])
    live.show(LONG)
    // Nineteen changes in 1.9 seconds.
    for (let word = 1; word < 20; word++) { live.show(`${LONG} ${'and more '.repeat(word)}`.trim()); await vi.advanceTimersByTimeAsync(100) }
    expect(sent.map(content => content.type)).toEqual(['text', 'edit'])
    expect(sent[1]).toMatchObject({ messageId: '7' })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(sent.at(-1)!.text).toBe(`${LONG} ${'and more '.repeat(19)}`.trim())
    const count = sent.length
    await vi.advanceTimersByTimeAsync(10_000)
    expect(sent).toHaveLength(count)
  })

  it('goes slower in a group, where Telegram takes twenty messages a minute', async () => {
    const { live, sent } = fixture({ group: true })
    for (let tick = 0; tick < 60; tick++) { live.show(`${LONG} ${tick}`); await vi.advanceTimersByTimeAsync(100) }
    expect(sent.length).toBeLessThanOrEqual(3)
  })

  it('pauses as long as Telegram asks, and stops when the first message may or may not be there', async () => {
    const { live, dispatch, sent } = fixture()
    live.show(LONG); await vi.advanceTimersByTimeAsync(0)
    dispatch.mockRejectedValueOnce(new DeliveryLimited('Too Many Requests', 20_000))
    live.show(`${LONG} one`); await vi.advanceTimersByTimeAsync(1_000)
    live.show(`${LONG} two`); await vi.advanceTimersByTimeAsync(15_000)
    expect(sent).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(6_000)
    expect(sent.at(-1)!.text).toBe(`${LONG} two`)

    const lost = fixture()
    lost.dispatch.mockRejectedValue(new Error('socket hang up'))
    lost.live.show(LONG); await vi.advanceTimersByTimeAsync(0)
    lost.live.show(`${LONG} more`); await vi.advanceTimersByTimeAsync(60_000)
    expect(lost.dispatch).toHaveBeenCalledOnce()
    expect(await lost.live.take()).toBeUndefined()
  })

  it('does not start ahead of messages that wait, and stops growing at the size of one message', async () => {
    const behind = fixture({ waits: true })
    behind.live.show(LONG); await vi.advanceTimersByTimeAsync(5_000)
    expect(behind.sent).toEqual([])
    const { live, sent } = fixture()
    live.show(LONG); await vi.advanceTimersByTimeAsync(0)
    live.show('word '.repeat(2_000)); await vi.advanceTimersByTimeAsync(5_000)
    expect(sent).toHaveLength(1)
  })

  it('gives its message away once, after what is on its way has arrived', async () => {
    const { live, dispatch, sent } = fixture()
    let arrive!: (ids: string[]) => void
    dispatch.mockImplementationOnce(() => new Promise(resolve => { arrive = resolve }))
    live.show(LONG); await vi.advanceTimersByTimeAsync(0)
    live.show(`${LONG} more`)
    const taken = live.take()
    arrive(['9'])
    expect(await taken).toBe('9'); expect(await live.take()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(sent).toEqual([])
  })
})

describe('an answer streamed to Telegram', () => {
  /** A provider's answer: it writes, and ends only once the phone has seen the beginning. */
  const says = (text: string, seen: () => boolean, extra: Record<string, unknown> = {}) => async (hooks: RuntimeHooks) => {
    hooks.event({ type: 'text', text })
    // The next message of a chat comes a second after the last one.
    await vi.waitFor(() => expect(seen()).toBe(true), 3_000)
    hooks.event({ type: 'message', message: { role: 'assistant', content: text, ...extra } })
  }
  function fixture() {
    const { runtime } = createBackendChannelFixture()
    let next = 0
    channelFixture.dispatch.mockImplementation(async (_destination: MessageDestination, content: MessageContent) => content.type === 'text' ? [`m${++next}`] : [])
    const sent = () => channelFixture.dispatch.mock.calls.map(([, content]) => content as Sent)
    const inbound = async (channelId = 'telegram') => (await runtime.inbound(channelId, { providerEventId: '1', providerMessageId: '1', chatRef: channelId === 'telegram' ? '123' : '15550100001', senderId: 'sender', chatType: 'private', text: 'How are the ferns?', channelId, ts: Date.now() } as never)).conversationId
    const settled = (id: string, state = 'IDLE') => vi.waitFor(() => expect(runtime.coordinator.snapshot(id)).toMatchObject({ state }), 8_000)
    const deliveries = (channelId = 'telegram') => runtime.channels.store.all<OutboundDelivery>(channelId, 'delivery')
    return { runtime, sent, inbound, settled, deliveries }
  }

  it('ends as the same message: the finished answer takes its place, with one record', async () => {
    const { sent, inbound, settled, deliveries } = fixture()
    channelFixture.infer.mockImplementationOnce(async (_input: unknown, _context: unknown, hooks: RuntimeHooks) => { await says(`**${LONG}**`, () => sent().length === 1)(hooks) })
    const id = await inbound(); await settled(id)
    await vi.waitFor(async () => expect((await deliveries()).map(delivery => [delivery.state, delivery.providerMessageIds])).toEqual([['ACCEPTED', ['m1']]]))
    expect(sent().map(content => [content.type, content.messageId])).toEqual([['text', undefined], ['edit', 'm1']])
    expect(sent().at(-1)).toMatchObject({ text: `<b>${LONG}</b>`, format: 'telegramHtml' })
  })

  it('sends the answer as a new message when the streamed one is gone', async () => {
    const { sent, inbound, settled, deliveries } = fixture()
    const plain = channelFixture.dispatch.getMockImplementation()!
    channelFixture.dispatch.mockImplementation(async (destination: MessageDestination, content: MessageContent) => { if (content.type === 'edit') throw new DeliveryRejected('Bad Request: message to edit not found'); return plain(destination, content) })
    channelFixture.infer.mockImplementationOnce(async (_input: unknown, _context: unknown, hooks: RuntimeHooks) => { await says(LONG, () => sent().length === 1)(hooks) })
    const id = await inbound(); await settled(id)
    await vi.waitFor(async () => expect((await deliveries())[0]).toMatchObject({ state: 'ACCEPTED', providerMessageIds: ['m2'] }))
  })

  it('uses the opening line\'s own message for it, and takes off the phone what only belongs to the steps', async () => {
    const { sent, inbound, settled, deliveries } = fixture()
    channelFixture.infer.mockImplementationOnce(async (_input: unknown, _context: unknown, hooks: RuntimeHooks) => {
      const call = (id: string) => ({ id, name: 'command_list', arguments: { filter: id } })
      await says(`First ${LONG}`, () => sent().length === 1, { toolCalls: [call('a')] })(hooks); await hooks.tool(call('a'))
      await says(`Second ${LONG}`, () => sent().filter(content => content.type === 'text').length === 2, { toolCalls: [call('b')] })(hooks); await hooks.tool(call('b'))
      await says(`Third ${LONG}`, () => sent().filter(content => content.type === 'text').length === 3)(hooks)
    })
    const id = await inbound(); await settled(id)
    await vi.waitFor(async () => expect((await deliveries()).map(delivery => [delivery.id.split(':')[0], delivery.providerMessageIds])).toEqual([['opening', ['m1']], ['reply', ['m3']]]))
    expect(sent().filter(content => content.type === 'delete').map(content => content.messageId)).toEqual(['m2'])
  })

  it('leaves the written part standing when the turn fails, and says so in a message of its own', async () => {
    const { sent, inbound, settled } = fixture()
    channelFixture.infer.mockImplementationOnce(async (_input: unknown, _context: unknown, hooks: RuntimeHooks) => {
      hooks.event({ type: 'text', text: LONG })
      await vi.waitFor(() => expect(sent()).toHaveLength(1))
      throw new Error('The provider stopped')
    })
    const id = await inbound(); await settled(id, 'FAILED')
    await vi.waitFor(() => expect(sent()).toHaveLength(2))
    expect(sent().map(content => content.type)).toEqual(['text', 'text'])
  })

  it('stays one finished message on WhatsApp, which cannot change a sent one', async () => {
    const { sent, inbound, settled } = fixture()
    channelFixture.infer.mockImplementationOnce(async (_input: unknown, _context: unknown, hooks: RuntimeHooks) => { hooks.event({ type: 'text', text: LONG }); await new Promise(resolve => setTimeout(resolve, 50)); hooks.event({ type: 'message', message: { role: 'assistant', content: LONG } }) })
    const id = await inbound('whatsapp-1'); await settled(id)
    await vi.waitFor(() => expect(sent().map(content => [content.type, content.text])).toEqual([['text', LONG]]))
  })
})
