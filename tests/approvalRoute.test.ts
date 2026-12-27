import { describe, expect, it, vi } from 'vitest'
import type { PluginBackendApi } from '@valley/plugin-sdk'
import type { ChannelMessage } from '../src/types'
import type { MessageContent, MessageDestination } from '../src/contracts/channel'
import type { RuntimeHooks } from '../src/backend/runtimes'
import { channelFixture, createBackendChannelFixture } from './backendChannelFixture'
import { AssistantRuntime } from '../src/backend/engine/service'
import { dispatchTelegram } from '../src/backend/channels/adapters/telegram'
import { isApprovalMessage } from '../src/backend/channels/approvalRoute'
import { DeliveryRejected } from '../src/backend/channels/deliveryQueue'
import { conversationDeliveries } from '../src/backend/channels/deliveryRpc'
import { IncomingChanges } from '../src/backend/channels/incoming'

vi.mock('../src/backend/channels/network', () => ({ telegramFetch: (...args: Parameters<typeof fetch>) => fetch(...args), whatsappFetch: vi.fn(), uploadFile: vi.fn(), readBoundedMedia: vi.fn() }))

type Approvals = PluginBackendApi['approvals']
type Request = Parameters<Parameters<Approvals['onRequest']>[0]>[0]
type Buttons = Extract<MessageContent, { type: 'buttons' }>

const inbound = (text: string, id: string, extra: Partial<ChannelMessage> = {}): ChannelMessage => ({ channelId: 'telegram', chatRef: '123', senderId: 'sender', chatType: 'private', providerEventId: id, providerMessageId: id, text, ts: Date.now(), ...extra })
const command = 'command:core:file:write'

/** The host's side of `api.approvals` as SDK 9.1.0 describes it: a request, one answer that counts, and the end of it. */
function host() {
  const requests = new Set<(request: Request) => void>(), closes = new Set<(event: { requestId: string }) => void>()
  const approvals = {
    listen: vi.fn(async () => {}), close: vi.fn(async () => {}),
    onRequest: vi.fn((listener: (request: Request) => void) => { requests.add(listener); return () => requests.delete(listener) }),
    onClosed: vi.fn((listener: (event: { requestId: string }) => void) => { closes.add(listener); return () => closes.delete(listener) }),
    answer: vi.fn<Approvals['answer']>(async () => ({ taken: true }))
  }
  return { approvals, ask: (request: Request) => requests.forEach(listener => listener(request)), end: (requestId: string) => closes.forEach(listener => listener({ requestId })) }
}

async function conversation() {
  const test = createBackendChannelFixture(), valley = host()
  Object.assign(test.api, { approvals: valley.approvals })
  channelFixture.dispatch.mockImplementation(async (_destination: MessageDestination, content: MessageContent) => content.type === 'buttons' ? ['900'] : ['1'])
  const { conversationId } = await test.runtime.inbound('telegram', inbound('Good morning', 'hello'))
  await vi.waitFor(() => expect(test.runtime.coordinator.snapshot(conversationId)?.state).toBe('IDLE'))
  await vi.waitFor(() => expect(channelFixture.dispatch).toHaveBeenCalled())
  channelFixture.dispatch.mockClear()
  await test.runtime.approvals.start()
  const request = (patch: Partial<Request> = {}): Request => ({ requestId: crypto.randomUUID(), conversationId, channel: 'telegram', caller: 'Assistant', summary: 'Assistant wants to run file:write.', targets: [{ kind: 'file', text: 'Changes garden/ferns_and_moss.md' }, { kind: 'argument', text: 'append: true' }], onlyInValley: ['content'], expiresAt: Date.now() + 600_000, ...patch })
  const sent = <T extends MessageContent['type']>(type: T) => channelFixture.dispatch.mock.calls.map(call => call[1] as MessageContent).filter((content): content is Extract<MessageContent, { type: T }> => content.type === type)
  const card = async (patch: Partial<Request> = {}) => {
    const value = request(patch), before = sent('buttons').length
    valley.ask(value)
    await vi.waitFor(() => expect(sent('buttons')).toHaveLength(before + 1))
    // The message id is kept once Telegram has answered.
    await vi.waitFor(async () => expect(await test.runtime.channels.store.get('telegram', 'action', `approval:${value.requestId}`)).toMatchObject({ state: 'OPEN', messageId: '900' }))
    return { request: value, message: sent('buttons').at(-1)! as Buttons }
  }
  let queries = 0
  const press = (value: string, patch: Partial<ChannelMessage> = {}) => test.runtime.approvals.press('telegram', inbound('', `press-${++queries}`, { data: value, callbackMessageId: '900', callbackQueryId: `query-${queries}`, ...patch }))
  return { ...test, valley, conversationId, request, sent, card, press }
}

describe('an approval in the Telegram chat that caused it', () => {
  it('shows everything the host hands over, unformatted, with two buttons and nothing else', async () => {
    const { card, request, conversationId, valley } = await conversation()
    const { message, request: { requestId } } = await card()
    expect(message.text).toBe(['Assistant wants to run file:write.', '', 'Changes garden/ferns_and_moss.md', 'append: true', '', 'Shown only in Valley: content'].join('\n'))
    expect(message.format).toBe('plain')
    expect(message.choices).toEqual([{ label: 'Allow once', value: `apr:${requestId}:allow` }, { label: 'Disallow', value: `apr:${requestId}:disallow` }])
    for (const choice of message.choices) expect(new TextEncoder().encode(choice.value).length).toBeLessThanOrEqual(64)
    expect(channelFixture.dispatch.mock.calls.at(-1)![0]).toMatchObject({ kind: 'telegram', channelId: 'telegram', chatRef: '123', conversationId })
    expect(valley.approvals.answer).not.toHaveBeenCalled()
    expect(request().conversationId).toBe(conversationId)
  })

  it('reaches Telegram without Markdown or HTML, so a name with stars or brackets is read as it is', async () => {
    const calls: Array<Record<string, unknown>> = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => { calls.push(JSON.parse(String(init.body))); return new Response(JSON.stringify({ ok: true, result: { message_id: 5 } })) }))
    try {
      await dispatchTelegram('TOKEN', { kind: 'telegram', conversationId: 'c', channelId: 'telegram', chatRef: '123' }, { type: 'buttons', format: 'plain', text: 'Deletes garden/*old*/[[moss]] <b>.md', choices: [{ label: 'Allow once', value: 'apr:x:allow' }] })
      expect(calls[0]).toMatchObject({ text: 'Deletes garden/*old*/[[moss]] <b>.md', link_preview_options: { is_disabled: true } })
      expect(calls[0]).not.toHaveProperty('parse_mode')
    } finally { vi.unstubAllGlobals() }
  })

  it('hands a press back with the sender and the chat Telegram reports, once, and closes the buttons', async () => {
    const { card, press, sent, valley, conversationId } = await conversation()
    const { message, request: { requestId } } = await card()
    await Promise.all([press(message.choices[0].value), press(message.choices[0].value), press(message.choices[1].value)])
    expect(valley.approvals.answer.mock.calls).toEqual([[{ requestId, decision: 'allow', sender: 'sender', conversationId }]])
    expect(sent('markup')).toEqual([{ type: 'markup', messageId: '900', choices: [{ label: '✓ Allowed once', value: `apr:${requestId}:done` }] }])
    expect(sent('callback').map(content => content.text)).toEqual(['Allowed once', 'This no longer waits for an answer.', 'This no longer waits for an answer.'])
    // The end the host reports afterwards changes nothing more.
    valley.end(requestId)
    await press(`apr:${requestId}:done`)
    expect(sent('markup')).toHaveLength(1)
    expect(valley.approvals.answer).toHaveBeenCalledOnce()
  })

  it('carries a Disallow the same way', async () => {
    const { card, press, sent, valley } = await conversation()
    const { message } = await card()
    await press(message.choices[1].value)
    expect(valley.approvals.answer).toHaveBeenCalledWith(expect.objectContaining({ decision: 'disallow' }))
    expect(sent('markup')[0].choices[0].label).toBe('Disallowed')
  })

  it('leaves the buttons for somebody else when this person may not approve, and never decides that itself', async () => {
    const { card, press, sent, valley } = await conversation()
    const { message } = await card()
    valley.approvals.answer.mockResolvedValueOnce({ taken: false, reason: 'sender' })
    await press(message.choices[0].value, { senderId: 'member' })
    expect(valley.approvals.answer).toHaveBeenLastCalledWith(expect.objectContaining({ sender: 'member' }))
    expect(sent('markup')).toEqual([])
    expect(sent('callback').at(-1)!.text).toContain('You cannot approve this')
    await press(message.choices[0].value)
    expect(valley.approvals.answer).toHaveBeenCalledTimes(2)
    expect(sent('markup')).toHaveLength(1)
  })

  it('takes a press only from the message and the chat the approval was sent in, by a known sender', async () => {
    const { card, press, sent, valley } = await conversation()
    const { message, request: { requestId } } = await card()
    await press(message.choices[0].value, { callbackMessageId: '901' })
    await press(message.choices[0].value, { callbackMessageId: undefined })
    await press(message.choices[0].value, { chatRef: '-1001' })
    await press(message.choices[0].value, { senderId: undefined })
    await press(`apr:${crypto.randomUUID()}:allow`)
    await press(`apr:${requestId}:always`)
    expect(valley.approvals.answer).not.toHaveBeenCalled()
    expect(sent('markup')).toEqual([])
    expect(sent('callback')).toHaveLength(6)
  })

  it('closes the buttons when it was answered in Valley or ended', async () => {
    const { card, press, sent, valley } = await conversation()
    const { message, request: { requestId } } = await card()
    valley.end(requestId)
    await vi.waitFor(() => expect(sent('markup')).toEqual([{ type: 'markup', messageId: '900', choices: [{ label: 'Closed', value: `apr:${requestId}:done` }] }]))
    await press(message.choices[0].value)
    expect(valley.approvals.answer).not.toHaveBeenCalled()
    const second = await card()
    valley.approvals.answer.mockResolvedValueOnce({ taken: false, reason: 'unavailable' })
    await press(second.message.choices[0].value)
    expect(sent('markup')).toHaveLength(2)
  })

  it('keeps the buttons when the answer could not be handed over', async () => {
    const { card, press, sent, valley } = await conversation()
    const { message } = await card()
    valley.approvals.answer.mockRejectedValueOnce(new Error('Connection ended'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await press(message.choices[0].value)
    expect(warn).toHaveBeenCalledWith('[assistant] an approval was not carried', 'Connection ended')
    warn.mockRestore()
    expect(sent('callback').at(-1)!.text).toContain('did not get through')
    expect(sent('markup')).toEqual([])
    await press(message.choices[0].value)
    expect(sent('markup')).toHaveLength(1)
  })

  it('sends no second message for a request that arrives again after a restart, and its buttons still count', async () => {
    const { api, card, valley, sent } = await conversation()
    const { message, request } = await card()
    const next = new AssistantRuntime(api)
    try {
      await next.approvals.start()
      valley.ask(request)
      expect(await next.approvals.carries(request.conversationId)).toBe(true)
      expect(sent('buttons')).toHaveLength(1)
      await next.approvals.press('telegram', inbound('', 'after', { data: message.choices[0].value, callbackMessageId: '900', callbackQueryId: 'after' }))
      expect(valley.approvals.answer).toHaveBeenCalledOnce()
    } finally { await next.close() }
  })

  it('keeps the buttons of a request that still waits when somebody presses before the host listens again', async () => {
    const { card, press, sent, valley, runtime } = await conversation()
    const { message } = await card()
    runtime.approvals.close()
    let listening!: () => void
    valley.approvals.listen.mockImplementationOnce(() => new Promise(resolve => { listening = resolve }))
    const started = runtime.approvals.start()
    await press(message.choices[0].value)
    expect(sent('callback').at(-1)!.text).toContain('did not get through')
    expect(valley.approvals.answer).not.toHaveBeenCalled()
    expect(sent('markup')).toEqual([])
    await vi.waitFor(() => expect(listening).toBeTypeOf('function'))
    listening(); await started
    await press(message.choices[0].value)
    expect(valley.approvals.answer).toHaveBeenCalledOnce()
  })

  it.each([['is still connecting', false], ['has connected again', true]])('keeps the buttons when the host answers a press that it no longer waits while the route %s', async (_name, connected) => {
    const { card, press, sent, valley, runtime } = await conversation()
    const { message, request } = await card()
    let reply!: (value: Awaited<ReturnType<Approvals['answer']>>) => void, listening!: () => void
    valley.approvals.answer.mockImplementationOnce(() => new Promise(resolve => { reply = resolve }))
    valley.approvals.listen.mockImplementationOnce(() => new Promise(resolve => { listening = resolve }))
    const pressed = press(message.choices[0].value)
    await vi.waitFor(() => expect(reply).toBeTypeOf('function'))
    // Another chat waits for an approval it never gets: the route connects again.
    const other = runtime.approvals.carries('another-chat')
    await vi.waitFor(() => expect(listening).toBeTypeOf('function'), { timeout: 4000 })
    if (connected) { listening(); await other }
    reply({ taken: false, reason: 'unavailable' })
    await pressed
    expect(sent('callback').at(-1)!.text).toBe('Your answer did not get through. Press again or answer in Valley.')
    expect(sent('markup')).toEqual([])
    if (!connected) { listening(); await other }
    valley.ask(request)
    // Two fast presses: one of them counts, and once.
    await Promise.all([press(message.choices[0].value), press(message.choices[0].value)])
    expect(valley.approvals.answer).toHaveBeenCalledTimes(2)
    expect(sent('markup').map(content => content.choices[0].label)).toEqual(['✓ Allowed once'])
    expect(sent('buttons')).toHaveLength(1)
  }, 15_000)

  it('gives a new connection the time to hand a request over again before a press calls it over', async () => {
    const { card, press, sent, valley, runtime } = await conversation()
    const { message } = await card(), now = vi.spyOn(Date, 'now')
    runtime.approvals.close(); await runtime.approvals.start()
    valley.approvals.answer.mockResolvedValue({ taken: false, reason: 'unavailable' })
    await press(message.choices[0].value)
    expect(sent('callback').at(-1)!.text).toContain('did not get through')
    expect(sent('markup')).toEqual([])
    const later = performance.timeOrigin + performance.now() + 5000
    now.mockImplementation(() => later)
    await press(message.choices[0].value)
    now.mockRestore()
    expect(sent('callback').at(-1)!.text).toBe('This no longer waits for an answer.')
    expect(sent('markup').map(content => content.choices[0].label)).toEqual(['Closed'])
  })

  it('closes the buttons at once when the host that handed the request over says that it is over', async () => {
    const { card, press, sent, valley } = await conversation()
    const { message } = await card()
    valley.approvals.answer.mockResolvedValueOnce({ taken: false, reason: 'unavailable' })
    await press(message.choices[0].value)
    expect(sent('callback').at(-1)!.text).toBe('This no longer waits for an answer.')
    expect(sent('markup').map(content => content.choices[0].label)).toEqual(['Closed'])
  })

  it('does not take an answered request for the next one the chat waits for', async () => {
    const { card, press, runtime, conversationId } = await conversation()
    const { message } = await card()
    expect(await runtime.approvals.carries(conversationId)).toBe(true)
    await press(message.choices[0].value)
    expect(await runtime.approvals.carries(conversationId)).toBe(false)
  })

  it('closes what expired while the backend was away', async () => {
    const { runtime, sent, request, conversationId } = await conversation()
    const { requestId } = request(), destination = { kind: 'telegram' as const, conversationId, channelId: 'telegram', chatRef: '123' }
    await runtime.channels.store.put('telegram', 'action', { id: `approval:${requestId}`, kind: 'approval', requestId, conversationId, destination, state: 'OPEN', messageId: '700', expiresAt: Date.now() - 1 } as never)
    runtime.approvals.close()
    await runtime.approvals.start()
    await vi.waitFor(() => expect(sent('markup')).toEqual([{ type: 'markup', messageId: '700', choices: [{ label: 'Closed', value: `apr:${requestId}:done` }] }]))
  })

  it('sends nothing that does not fit whole into one message, for another channel, or for a chat that is not in Telegram', async () => {
    const { request, runtime, sent, valley, conversationId } = await conversation()
    for (const patch of [{ targets: [{ kind: 'file' as const, text: 'x'.repeat(4096) }] }, { channel: 'whatsapp' }, { conversationId: 'chat-in-valley' }, { expiresAt: Date.now() - 1 }, { requestId: 'r'.repeat(60) }]) valley.ask(request(patch))
    expect(await runtime.approvals.carries(conversationId)).toBe(false)
    await vi.waitFor(() => expect(sent('buttons')).toEqual([]))
    expect(valley.approvals.answer).not.toHaveBeenCalled()
  })

  it('is sent now or not at all: it never waits in the queue for a connection', async () => {
    const { runtime, card } = await conversation(), send = vi.spyOn(runtime.channels, 'send')
    const { request: { requestId } } = await card()
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ id: `approval:${requestId}`, hold: false }))
  })

  it('shows every part of what the host hands over whole, also a property\'s key and the operations of a patch', async () => {
    const { card } = await conversation(), key = `fern-${'moss '.repeat(200)}end`
    const { message } = await card({ targets: [{ kind: 'argument', text: `key: ${key}` }, { kind: 'argument', text: 'operations[0].op: replace, path: beds/north' }, { kind: 'argument', text: 'operations[1].op: remove, path: beds/south' }], onlyInValley: ['operations[].value', 'operations[].values', 'operations[].source'] })
    expect(message.text).toContain(`key: ${key}\noperations[0].op: replace, path: beds/north\noperations[1].op: remove, path: beds/south\n\n`)
    expect(message.text).toMatch(/Shown only in Valley: operations\[\]\.value, operations\[\]\.values, operations\[\]\.source$/)
  })

  it('asks the host once more when a waiting turn gets no request, and does not hammer it', async () => {
    const { runtime, valley, request, conversationId, sent } = await conversation()
    const calls: string[] = [], waiting = request()
    valley.approvals.close.mockImplementation(async () => { calls.push('close') })
    // A host that could not write its audit line hands the request over to the next connection only.
    valley.approvals.listen.mockImplementation(async () => { calls.push('listen'); if (calls.length === 2) valley.ask(waiting) })
    expect(await runtime.approvals.carries(conversationId)).toBe(true)
    expect(calls).toEqual(['close', 'listen'])
    expect(sent('buttons')).toHaveLength(1)
    valley.end(waiting.requestId)
    await vi.waitFor(() => expect(sent('markup')).toHaveLength(1))
    expect(await Promise.all([runtime.approvals.carries(conversationId), runtime.approvals.carries(conversationId)])).toEqual([false, false])
    expect(calls).toHaveLength(2)
  }, 15_000)

  it('is not left without a connection when the host refuses to listen again', async () => {
    const { runtime, valley, conversationId, card, press } = await conversation()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {}), now = vi.spyOn(Date, 'now')
    valley.approvals.listen.mockRejectedValueOnce(new Error('Connection ended'))
    expect(await runtime.approvals.carries(conversationId)).toBe(false)
    const later = performance.timeOrigin + performance.now() + 120_000
    now.mockImplementation(() => later)
    expect(await runtime.approvals.carries(conversationId)).toBe(false)
    now.mockRestore(); warn.mockRestore()
    expect(valley.approvals.listen).toHaveBeenCalledTimes(3)
    const { message } = await card()
    await press(message.choices[0].value)
    expect(valley.approvals.answer).toHaveBeenCalledOnce()
  }, 15_000)

  it('leaves on the record of its message that it was an approval and how it ended, and nothing to press', async () => {
    const { runtime, card, press, valley, conversationId, api } = await conversation()
    const views: unknown[] = [], deliveries = conversationDeliveries({ bus: runtime.channels, replies: runtime.replies, chat: async id => channelFixture.threads.get(id) ?? null, session: id => runtime.coordinator.load(id), emit: view => views.push(view) })
    const shown = async (requestId: string) => (await deliveries.list(conversationId)).find(view => view.id === `approval:${requestId}`)
    try {
      const allowed = await card(), id = allowed.request.requestId
      expect(await shown(id)).toEqual({ id: `approval:${id}`, conversationId, state: 'ACCEPTED', approval: {} })
      await press(allowed.message.choices[0].value)
      expect(await shown(id)).toMatchObject({ approval: { end: 'ALLOWED' } })
      // The end the host reports afterwards does not change who ended it.
      valley.end(id)
      const refused = await card()
      await press(refused.message.choices[1].value)
      expect(await shown(refused.request.requestId)).toMatchObject({ approval: { end: 'DISALLOWED' } })
      const elsewhere = await card()
      valley.end(elsewhere.request.requestId)
      await vi.waitFor(async () => expect(await shown(elsewhere.request.requestId)).toMatchObject({ approval: { end: 'ENDED' } }))
      const expired = await card({ expiresAt: Date.now() + 400 })
      await new Promise(resolve => setTimeout(resolve, 450))
      valley.end(expired.request.requestId)
      await vi.waitFor(async () => expect(await shown(expired.request.requestId)).toMatchObject({ approval: { end: 'EXPIRED' } }))
      expect(await shown(id)).toMatchObject({ approval: { end: 'ALLOWED' } })
      // Neither its text nor its buttons cross to the page, and nobody sends it again from there.
      expect(JSON.stringify([...views, ...await deliveries.list(conversationId)])).not.toMatch(/apr:|ferns_and_moss/)
      channelFixture.dispatch.mockRejectedValueOnce(new DeliveryRejected('Forbidden'))
      const failed = { ...allowed.request, requestId: crypto.randomUUID(), expiresAt: Date.now() + 600_000 }
      valley.ask(failed)
      await vi.waitFor(async () => expect(await shown(failed.requestId)).toMatchObject({ state: 'FAILED', approval: {} }))
      await expect(deliveries.resend(conversationId, `approval:${failed.requestId}`)).rejects.toThrow('only counted when it was sent')
      expect(api.approvals).toBe(valley.approvals)
    } finally { deliveries.dispose() }
  })

  it('stays an approval\'s message after it expired and the log was cleaned up', async () => {
    const { runtime, card, valley, sent } = await conversation(), { request: { requestId } } = await card()
    valley.end(requestId)
    await vi.waitFor(() => expect(sent('markup')).toHaveLength(1))
    await runtime.channels.store.compact('telegram', undefined, Date.now() + 30 * 86_400_000)
    expect(await isApprovalMessage(runtime.channels.store, { channelId: 'telegram', chatRef: '123' }, '900')).toBe(true)
    // Another chat counts its own messages.
    expect(await isApprovalMessage(runtime.channels.store, { channelId: 'telegram', chatRef: '-1001' }, '900')).toBe(false)
  })

  it('is changed by nothing that goes through the outgoing queue', async () => {
    const { runtime, card, conversationId, sent } = await conversation()
    await card()
    const destination = { kind: 'telegram' as const, conversationId, channelId: 'telegram', chatRef: '123' }
    for (const content of [{ type: 'edit', messageId: '900', text: 'Reads one note' }, { type: 'delete', messageId: '900' }] satisfies MessageContent[]) await expect(runtime.channels.send({ id: `tool:run:${content.type}`, conversationId, destination, content })).rejects.toThrow('asks a person for a permission')
    await runtime.channels.send({ id: 'reply:other', conversationId, destination, content: { type: 'text', text: 'Good evening' }, replaces: '900' })
    expect([...sent('edit'), ...sent('delete')]).toEqual([])
    expect(sent('text').at(-1)!.text).toBe('Good evening')
  })

  it('is answered by no edit and no reaction, and by its own press only once, also after a restart', async () => {
    const { runtime, api, card, press, valley, conversationId } = await conversation(), { message, request: { requestId } } = await card()
    const incoming = new IncomingChanges({ channels: () => runtime.channels.store, coordinator: runtime.coordinator, kind: async () => 'telegram', send: async () => ({}) })
    const before = structuredClone(runtime.coordinator.snapshot(conversationId)!.thread!.messages), event = { chatRef: '123', senderId: 'sender', chatType: 'private' as const, providerMessageId: '900' }
    await incoming.change('telegram', { ...event, type: 'reaction', providerEventId: '50', emoji: '👍' })
    for (const text of ['Allow once', `apr:${requestId}:allow`]) for (const providerMessageId of ['900', 'hello']) await incoming.change('telegram', { ...event, providerMessageId, type: 'edited', providerEventId: '51', text })
    expect(valley.approvals.answer).not.toHaveBeenCalled()
    expect(runtime.coordinator.snapshot(conversationId)!.thread!.messages).toEqual(before)
    await press(message.choices[0].value)
    const next = new AssistantRuntime(api)
    try {
      await next.approvals.start()
      await next.approvals.press('telegram', inbound('', 'press-1', { data: message.choices[0].value, callbackMessageId: '900', callbackQueryId: 'query-1' }))
      expect(valley.approvals.answer).toHaveBeenCalledOnce()
    } finally { await next.close() }
  })

  it('does not count as carried when Telegram refused the message or its arrival is unknown', async () => {
    const { request, runtime, valley, conversationId } = await conversation()
    channelFixture.dispatch.mockRejectedValueOnce(new Error('Socket closed'))
    valley.ask(request())
    expect(await runtime.approvals.carries(conversationId)).toBe(false)
  })
})

describe('a turn that asks for an approval', () => {
  const act = (test: Awaited<ReturnType<typeof conversation>>, ask: () => void) => {
    let state!: (event: { scopeId: string; state: string; permitId?: string }) => void, finish!: (record: unknown) => void
    vi.mocked(test.api.agent.onState).mockImplementation(listener => { state = listener as typeof state; return () => {} })
    vi.mocked(test.api.agent.describe).mockResolvedValue({ id: command, description: 'Write a note', effect: 'write', retry: 'never', available: true, location: 'backend', parameters: { type: 'object' } })
    vi.mocked(test.api.agent.invoke).mockImplementation(() => new Promise(resolve => { finish = resolve; state({ scopeId: 'scope', state: 'awaiting-approval' }); ask() }))
    vi.mocked(test.api.agent.resume).mockImplementation(async () => { finish({ id: 'execution', command, revision: 1, status: 'completed', result: {} }) })
    channelFixture.infer.mockImplementation(async (_input: unknown, _context: unknown, hooks: RuntimeHooks) => {
      await hooks.tool({ id: 'write', name: 'command_execute', arguments: { command, arguments: { path: 'garden/moss.md' } } })
      hooks.event({ type: 'message', message: { id: 'final', role: 'assistant', content: 'Written.' } })
    })
    return () => state({ scopeId: 'scope', state: 'running', permitId: 'permit' })
  }
  const waits = 'This needs a permission that is given in Valley, not here.'

  it('names the channel and who wrote, and does not send the "waits in Valley" line beside the buttons', async () => {
    const test = await conversation(), allow = act(test, () => test.valley.ask(test.request()))
    test.valley.approvals.answer.mockImplementation(async () => { allow(); return { taken: true } })
    await test.runtime.inbound('telegram', inbound('Write it down', 'write'))
    await vi.waitFor(() => expect(test.sent('buttons')).toHaveLength(1))
    expect(vi.mocked(test.api.agent.invoke).mock.calls[0][3]).toMatchObject({ correlationId: expect.any(String), origin: { channel: 'telegram', sender: 'sender' } })
    await vi.waitFor(async () => { await test.press(test.sent('buttons')[0].choices[0].value); expect(test.valley.approvals.answer).toHaveBeenCalled() })
    await vi.waitFor(() => expect(test.sent('text').some(content => content.text.includes('Written.'))).toBe(true))
    expect(test.sent('text').some(content => content.text.startsWith(waits))).toBe(false)
  })

  it('is never answered by /stop: the turn ends, the host takes its question back, and the buttons count no more', async () => {
    const test = await conversation(), waiting = test.request()
    act(test, () => test.valley.ask(waiting))
    // The host withdraws what a closed scope still waits for.
    vi.mocked(test.api.agent.close).mockClear().mockImplementation(async () => { test.valley.end(waiting.requestId) })
    await test.runtime.inbound('telegram', inbound('Write it down', 'write'))
    await vi.waitFor(() => expect(test.sent('buttons')).toHaveLength(1))
    await vi.waitFor(async () => expect(await test.runtime.channels.store.get('telegram', 'action', `approval:${waiting.requestId}`)).toMatchObject({ state: 'OPEN' }))
    // Another chat's /stop leaves it open.
    await test.runtime.inbound('telegram', inbound('/stop', 'stop-elsewhere', { chatRef: '456', senderId: '456' }))
    expect(test.api.agent.close).not.toHaveBeenCalledWith('scope')
    expect(test.sent('markup')).toEqual([])
    await test.runtime.inbound('telegram', inbound('/stop', 'stop'))
    await vi.waitFor(() => expect(test.sent('markup')).toHaveLength(1))
    expect(test.sent('markup')[0].choices).toEqual([{ label: 'Closed', value: `apr:${waiting.requestId}:done` }])
    await test.press(test.sent('buttons')[0].choices[0].value)
    expect(test.valley.approvals.answer).not.toHaveBeenCalled()
    expect(test.api.agent.resume).not.toHaveBeenCalled()
    expect(test.sent('text').some(content => content.text.includes('Written.'))).toBe(false)
  })

  it('says that it waits in Valley when the host hands nothing over', async () => {
    const test = await conversation()
    act(test, () => {})
    await test.runtime.inbound('telegram', inbound('Write it down', 'write'))
    await vi.waitFor(() => expect(test.sent('text').some(content => content.text.startsWith(waits))).toBe(true), { timeout: 5000 })
    expect(test.sent('buttons')).toEqual([])
  })

  it('says nothing of the kind when it was answered in Valley before the chat was told', async () => {
    const test = await conversation(), carries = vi.spyOn(test.runtime.approvals, 'carries')
    let allow = () => {}
    allow = act(test, () => setTimeout(() => allow(), 50))
    const run = channelFixture.infer.getMockImplementation()!
    // The turn goes on with other work while the route still waits for the host.
    channelFixture.infer.mockImplementation(async (input: unknown, context: unknown, hooks: RuntimeHooks) => { await run(input, context, { ...hooks, event: () => {} }); await carries.mock.results[0].value; await new Promise(resolve => setTimeout(resolve, 50)); hooks.event({ type: 'message', message: { id: 'final', role: 'assistant', content: 'Written.' } }) })
    await test.runtime.inbound('telegram', inbound('Write it down', 'write'))
    await vi.waitFor(() => expect(test.sent('text').some(content => content.text.includes('Written.'))).toBe(true), { timeout: 4_800 })
    expect(await carries.mock.results[0].value).toBe(false)
    expect(test.sent('text').some(content => content.text.startsWith(waits))).toBe(false)
  })

  it('names nobody for what was typed in Valley, also right after somebody wrote from the phone', async () => {
    const test = await conversation()
    act(test, () => {})
    await test.runtime.submit({ id: 'typed', conversationId: test.conversationId, text: 'Write it down', place: 'valley' })
    await vi.waitFor(() => expect(test.api.agent.invoke).toHaveBeenCalled())
    expect(vi.mocked(test.api.agent.invoke).mock.calls[0][3] ?? {}).not.toHaveProperty('origin')
  })

  it('lets no typed text answer: "Allow once" is only another message', async () => {
    const test = await conversation()
    await test.card()
    await test.runtime.inbound('telegram', inbound('Allow once', 'typed-allow'))
    await vi.waitFor(() => expect(channelFixture.infer).toHaveBeenCalledTimes(2))
    expect(test.valley.approvals.answer).not.toHaveBeenCalled()
  })

  it('keeps the model away from the message: no edit, no removal, and a button of its own never carries an approval', async () => {
    const test = await conversation(), { request: { requestId } } = await test.card()
    const results: string[] = []
    channelFixture.infer.mockImplementation(async (_input: unknown, _context: unknown, hooks: RuntimeHooks) => {
      const send = async (id: string, content: MessageContent) => { results.push(await hooks.tool({ id, name: 'channel_send', arguments: { deliveryKey: id, content } })) }
      await send('edit', { type: 'edit', messageId: '900', text: 'Reads one note' })
      await send('edit-again', { type: 'edit', messageId: '9e2', text: 'Reads one note' })
      await send('delete', { type: 'delete', messageId: '900' })
      await send('buttons', { type: 'buttons', text: 'Go on?', choices: [{ label: 'Yes', value: `apr:${requestId}:allow` }] })
      hooks.event({ type: 'message', message: { role: 'assistant', content: 'Done.' } })
    })
    await test.runtime.inbound('telegram', inbound('Go on', 'go-on'))
    await vi.waitFor(() => expect(results).toHaveLength(4))
    expect(results.slice(0, 3).map(result => JSON.parse(result).success)).toEqual([false, false, false])
    expect([...test.sent('edit'), ...test.sent('delete')]).toEqual([])
    expect(test.sent('buttons').at(-1)!.choices[0].value).toMatch(/^choice:/)
  })
})
