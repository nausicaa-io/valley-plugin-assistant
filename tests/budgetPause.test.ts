import { describe, expect, it, vi } from 'vitest'
import type { AiChatRequest, AiChatThread } from '../src/types'
import type { RuntimeHooks } from '../src/backend/runtimes'
import { channelFixture, createBackendChannelFixture } from './backendChannelFixture'

type Runtime = ReturnType<typeof createBackendChannelFixture>['runtime']
const beds = (): AiChatThread => ({ id: 'beds', title: 'Beds', createdAt: Date.now(), updatedAt: Date.now(), messages: [], model: null })
const reason = 'The monthly cap of 1,000 tokens is reached.'
const budget = (runtime: Runtime, value: Record<string, unknown>) => runtime.store.files.write(`${runtime.store.base}/budgets.json`, JSON.stringify(value))
/** One model call of a turn, recorded as the model bridge records it. */
const call = (hooks: RuntimeHooks, inputTokens: number, text = 'Counted.') => hooks.trajectory!.model('test-model', { messages: [], tools: 0, options: { provider: 'openai' } }).finish({ text, callIds: [], inputTokens, outputTokens: 0 })
const spending = (inputTokens: number) => async (_input: unknown, _context: unknown, hooks: RuntimeHooks) => { call(hooks, inputTokens); hooks.event({ type: 'message', message: { role: 'assistant', content: 'Reply from agent.' } }) }
/** The conversation has settled; `waiting` are the turns the budget refused, in the order they will run. */
const done = (runtime: Runtime, id: string, state = 'IDLE', waiting: string[] = []) => vi.waitFor(() => {
  const session = runtime.coordinator.snapshot(id)
  expect(session).toMatchObject({ state, paused: state === 'FAILED' })
  expect(session!.queue.map(turn => turn.id)).toEqual(waiting)
})
const messages = (runtime: Runtime, id = 'beds') => runtime.coordinator.snapshot(id)!.thread!.messages
const refusals = (runtime: Runtime, id = 'beds') => messages(runtime, id).filter(message => message.failureCode === 'BUDGET_PAUSED')
/** What the model was sent in its nth request of this test. */
const asked = (index: number) => (channelFixture.infer.mock.calls[index][0] as { request: AiChatRequest }).request.messages.filter(message => message.role === 'user').map(message => message.content)
const raise = async (runtime: Runtime, id = 'beds') => { await budget(runtime, { monthlyTokens: 5000, behavior: 'pause' }); await runtime.coordinator.resume(id) }
const inbound = (runtime: Runtime, channelId: string, chatRef: string, senderId: string, id: string, text: string) => runtime.inbound(channelId, { channelId, chatRef, senderId, chatType: 'private', providerEventId: id, providerMessageId: id, text, ts: Date.now() })
const texts = () => channelFixture.dispatch.mock.calls.map(sent => (sent[1] as { text?: string }).text ?? '')
/** A month that is over its cap: one finished turn used 1,200 tokens. */
const spent = async (behavior: 'pause' | 'warn') => {
  const { runtime } = createBackendChannelFixture()
  channelFixture.infer.mockImplementationOnce(spending(1200))
  await runtime.submit({ id: 'first', conversationId: 'beds', text: 'Count the ferns', thread: beds() })
  await done(runtime, 'beds')
  await budget(runtime, { monthlyTokens: 1000, behavior })
  channelFixture.infer.mockClear()
  return runtime
}

describe('a budget that pauses', () => {
  it('refuses a turn of a command or workflow with its reason, keeps the message and runs it after the cap is raised', async () => {
    const runtime = await spent('pause')
    await runtime.submit({ id: 'second', conversationId: 'beds', text: 'Water the ferns' })
    await done(runtime, 'beds', 'FAILED', ['second'])
    expect(channelFixture.infer).not.toHaveBeenCalled()
    const session = runtime.coordinator.snapshot('beds')!
    expect(session.error).toContain(reason)
    expect(session.thread!.messages.slice(-2)).toMatchObject([{ id: 'second', role: 'user', content: 'Water the ferns' }, { role: 'assistant', failureCode: 'BUDGET_PAUSED', content: expect.stringContaining(reason) }])
    await raise(runtime)
    await done(runtime, 'beds')
    expect(channelFixture.infer).toHaveBeenCalledOnce()
    // Its message moves to where it is answered; the refusal has served its purpose.
    expect(messages(runtime).slice(-2)).toMatchObject([{ id: 'second', role: 'user' }, { role: 'assistant', content: 'Reply from agent.' }])
    expect(messages(runtime).filter(message => message.id === 'second')).toHaveLength(1)
    expect(refusals(runtime)).toEqual([])
  })

  it('runs a refused custom command after the cap is raised', async () => {
    const runtime = await spent('pause')
    channelFixture.commands = [{ name: 'fieldlog', prompt: 'Log this sighting: {args}' }]
    await runtime.submit({ id: 'second', conversationId: 'beds', text: '/fieldlog fox' })
    await done(runtime, 'beds', 'FAILED', ['second'])
    await raise(runtime)
    await done(runtime, 'beds')
    expect(channelFixture.infer).toHaveBeenCalledOnce()
    expect(asked(0).at(-1)).toBe('Log this sighting: fox')
  })

  it('runs a refused /compact after the cap is raised', async () => {
    const runtime = await spent('pause')
    await runtime.submit({ id: 'second', conversationId: 'beds', text: '/compact' })
    await done(runtime, 'beds', 'FAILED', ['second'])
    await raise(runtime)
    await done(runtime, 'beds')
    expect(messages(runtime).at(-1)).toMatchObject({ id: 'command:second:0' })
    expect(channelFixture.infer).not.toHaveBeenCalled()
  })

  it('refuses each message once, and runs them in order with their attachments after the cap is raised', async () => {
    const runtime = await spent('pause')
    await runtime.submit({ id: 'second', conversationId: 'beds', text: 'Water the ferns', attachments: [{ path: 'a/beds.txt', fileName: 'beds.txt', kind: 'file' }] })
    await done(runtime, 'beds', 'FAILED', ['second'])
    await runtime.submit({ id: 'third', conversationId: 'beds', text: 'Then the moss' })
    await done(runtime, 'beds', 'FAILED', ['second', 'third'])
    expect(refusals(runtime)).toHaveLength(2)
    // Continue with the cap still reached says nothing twice.
    await runtime.coordinator.resume('beds')
    await done(runtime, 'beds', 'FAILED', ['second', 'third'])
    expect(refusals(runtime)).toHaveLength(2)
    expect(channelFixture.ingest).not.toHaveBeenCalled()
    await raise(runtime)
    await done(runtime, 'beds')
    expect(channelFixture.ingest).toHaveBeenCalledOnce()
    expect(channelFixture.infer).toHaveBeenCalledTimes(2)
    expect(asked(0).at(-1)).toContain('Preserved attachment content')
    expect(asked(0)).not.toContain('Then the moss')
    expect(asked(1).at(-1)).toBe('Then the moss')
    expect(messages(runtime).slice(-4).map(message => message.id === 'second' || message.id === 'third' ? message.id : message.role)).toEqual(['second', 'assistant', 'third', 'assistant'])
  })

  it('keeps a refused turn waiting while a later command runs', async () => {
    const runtime = await spent('pause')
    await runtime.submit({ id: 'second', conversationId: 'beds', text: 'Water the ferns' })
    await done(runtime, 'beds', 'FAILED', ['second'])
    await runtime.submit({ id: 'rename', conversationId: 'beds', text: '/rename Fern care', place: 'valley' })
    await vi.waitFor(() => expect(runtime.coordinator.snapshot('beds')!.thread!.title).toBe('Fern care'))
    await done(runtime, 'beds', 'FAILED', ['second'])
    await raise(runtime)
    await done(runtime, 'beds')
    expect(channelFixture.infer).toHaveBeenCalledOnce()
    expect(asked(0).at(-1)).toBe('Water the ferns')
  })

  it('keeps a refused turn through a restart', async () => {
    const runtime = await spent('pause'), saved = channelFixture.files
    await runtime.submit({ id: 'second', conversationId: 'beds', text: 'Water the ferns' })
    await done(runtime, 'beds', 'FAILED', ['second'])
    await runtime.close()
    expect(channelFixture.files).toBe(saved)
    const restored = createBackendChannelFixture().runtime
    await restored.restore()
    await restored.coordinator.load('beds')
    await done(restored, 'beds', 'FAILED', ['second'])
    expect(channelFixture.infer).not.toHaveBeenCalled()
    await raise(restored)
    await done(restored, 'beds')
    expect(channelFixture.infer).toHaveBeenCalledOnce()
  })

  it.each(['/clear', '/reset'])('drops a refused turn with %s, which gives nothing of the budget back', async command => {
    const runtime = await spent('pause')
    await runtime.submit({ id: 'second', conversationId: 'beds', text: 'Water the ferns' })
    await done(runtime, 'beds', 'FAILED', ['second'])
    await runtime.submit({ id: 'clear', conversationId: 'beds', text: command })
    await done(runtime, 'beds')
    await runtime.submit({ id: 'third', conversationId: 'beds', text: 'Then the moss' })
    await done(runtime, 'beds', 'FAILED', ['third'])
    expect(channelFixture.infer).not.toHaveBeenCalled()
  })

  it('drops a turn that was still being refused when /clear was sent', async () => {
    const runtime = await spent('pause'), read = channelFixture.files.read
    let release!: () => void, reading = false
    const gate = new Promise<void>(resolve => { release = resolve })
    const held = vi.spyOn(channelFixture.files, 'read').mockImplementation(async file => { if (file.endsWith('/budgets.json') && !reading) { reading = true; await gate } return read(file) })
    try {
      await runtime.submit({ id: 'second', conversationId: 'beds', text: 'Water the ferns' })
      await vi.waitFor(() => expect(reading).toBe(true))
      await runtime.submit({ id: 'clear', conversationId: 'beds', text: '/clear' })
      expect(runtime.coordinator.snapshot('beds')!.queue.map(turn => turn.id)).toEqual(['clear'])
      release()
      await done(runtime, 'beds')
    } finally { release(); held.mockRestore() }
    expect(messages(runtime).map(message => message.id)).toEqual(['command:clear:0'])
    await budget(runtime, { monthlyTokens: 5000, behavior: 'pause' })
    await runtime.submit({ id: 'third', conversationId: 'beds', text: 'Then the moss' })
    await done(runtime, 'beds')
    expect(channelFixture.infer).toHaveBeenCalledOnce()
    expect(asked(0)).toEqual(['Then the moss'])
  })

  it('clears before a refused turn can run, also in a chat with an open plan', async () => {
    const runtime = await spent('pause')
    await runtime.submit({ id: 'second', conversationId: 'beds', text: 'Water the ferns' })
    await done(runtime, 'beds', 'FAILED', ['second'])
    await runtime.coordinator.change('beds', async thread => { thread.mode = 'plan'; thread.plan = { id: 'plan', text: '# Water the beds', status: 'changes' }; return {} })
    await budget(runtime, { monthlyTokens: 5000, behavior: 'pause' })
    await runtime.submit({ id: 'clear', conversationId: 'beds', text: '/clear' })
    await done(runtime, 'beds')
    expect(channelFixture.infer).not.toHaveBeenCalled()
    expect(messages(runtime).map(message => message.id)).toEqual(['command:clear:0'])
  })

  it('puts a turn back whose attachment could not be read any more, and reads it on Continue', async () => {
    const { runtime } = createBackendChannelFixture()
    channelFixture.ingest.mockRejectedValueOnce(Object.assign(new Error(`${reason} Held.`), { code: 'BUDGET_PAUSED' }))
    await runtime.submit({ id: 'scan', conversationId: 'beds', text: 'Read the scan', attachments: [{ path: 'a/scan.png', fileName: 'scan.png', kind: 'image' }], thread: beds() })
    await done(runtime, 'beds', 'FAILED', ['scan'])
    expect(channelFixture.infer).not.toHaveBeenCalled()
    await runtime.coordinator.resume('beds')
    await done(runtime, 'beds')
    expect(channelFixture.ingest).toHaveBeenCalledTimes(2)
    expect(asked(0)).toEqual([expect.stringContaining('Preserved attachment content')])
  })

  it('holds while the budget file cannot be read, and goes by the last budget written where there is one', async () => {
    const { runtime } = createBackendChannelFixture(), files = runtime.store.files
    await files.write(`${runtime.store.base}/budgets.json`, '{"monthlyTokens": 10')
    await runtime.submit({ id: 'first', conversationId: 'beds', text: 'Count the ferns', thread: beds() })
    await done(runtime, 'beds', 'FAILED', ['first'])
    expect(refusals(runtime)).toMatchObject([{ content: expect.stringContaining('The budget settings cannot be read, so no model was asked.') }])
    await files.write(`${runtime.store.base}/budgets.last.json`, '{"monthlyTokens": 5000, "behavior": "pause"}')
    await runtime.coordinator.resume('beds')
    await done(runtime, 'beds')
    expect(channelFixture.infer).toHaveBeenCalledOnce()
  })

  it.each([['telegram', '123', 'sender'], ['whatsapp-1', '15550100001', '15550100001']])('refuses a message from %s and tells the sender why', async (channel, chatRef, sender) => {
    const runtime = await spent('pause')
    const turn = (id: string) => `inbound:${channel}:${id}`
    const { conversationId } = await inbound(runtime, channel, chatRef, sender, 'late', 'Water the ferns')
    await done(runtime, conversationId, 'FAILED', [turn('late')])
    await vi.waitFor(() => expect(texts()).toEqual([expect.stringContaining(reason)]))
    expect(channelFixture.infer).not.toHaveBeenCalled()
    expect(messages(runtime, conversationId)[0]).toMatchObject({ role: 'user', content: 'Water the ferns' })
    // A second message is told the same, and neither is lost.
    await inbound(runtime, channel, chatRef, sender, 'later', 'Then the moss')
    await done(runtime, conversationId, 'FAILED', [turn('late'), turn('later')])
    await vi.waitFor(() => expect(texts()).toEqual([expect.stringContaining(reason), expect.stringContaining(reason)]))
    await raise(runtime, conversationId)
    await done(runtime, conversationId)
    expect([asked(0).at(-1), asked(1).at(-1)]).toEqual(['Water the ferns', 'Then the moss'])
    await vi.waitFor(() => expect(texts().slice(2)).toEqual(['Reply from agent.', 'Reply from agent.']))
  })

  it.each([
    ['its connection was removed', () => { channelFixture.channels = channelFixture.channels.filter(channel => channel.id !== 'telegram') }, 'CHANNEL_REMOVED'],
    ['its sender was taken off the list', () => { channelFixture.channels[0].allowFrom = ['123'] }, 'SENDER_NOT_ALLOWED']
  ])('does not run a waiting message after %s, says why, and runs what waits behind it', async (_name, remove, code) => {
    const runtime = await spent('pause')
    const { conversationId } = await inbound(runtime, 'telegram', '123', 'sender', 'late', 'Water the ferns')
    await done(runtime, conversationId, 'FAILED', ['inbound:telegram:late'])
    await runtime.submit({ id: 'report', conversationId, text: 'Daily report' })
    await done(runtime, conversationId, 'FAILED', ['inbound:telegram:late', 'report'])
    remove()
    await raise(runtime, conversationId)
    await done(runtime, conversationId)
    expect(channelFixture.infer).toHaveBeenCalledOnce()
    expect(asked(0).at(-1)).toBe('Daily report')
    expect(messages(runtime, conversationId).map(message => [message.id === 'report' ? 'report' : message.role, message.failureCode])).toEqual([['user', undefined], ['assistant', code], ['report', undefined], ['assistant', undefined]])
    expect(messages(runtime, conversationId)[0]).toMatchObject({ id: 'inbound:telegram:late', content: 'Water the ferns' })
  })

  it('still answers a command that asks no model', async () => {
    const runtime = await spent('pause')
    await runtime.submit({ id: 'rename', conversationId: 'beds', text: '/rename Fern care', place: 'valley' })
    await done(runtime, 'beds')
    expect(runtime.coordinator.snapshot('beds')!.thread!.title).toBe('Fern care')
  })

  it('stops a running turn before the model call that follows the reached cap', async () => {
    const { runtime } = createBackendChannelFixture()
    await budget(runtime, { monthlyTokens: 1000, behavior: 'pause' })
    const steps: string[] = []
    channelFixture.infer.mockImplementationOnce(async (input: { request: AiChatRequest }, _context: unknown, hooks: RuntimeHooks) => {
      for (const step of ['one', 'two', 'three']) { await hooks.prepare!(input.request); steps.push(step); call(hooks, 600) }
    })
    await runtime.submit({ id: 'long', conversationId: 'beds', text: 'Count every bed', thread: beds() })
    await done(runtime, 'beds', 'FAILED')
    expect(steps).toEqual(['one', 'two'])
    expect(runtime.coordinator.snapshot('beds')!.thread!.messages.at(-1)).toMatchObject({ failureCode: 'BUDGET_PAUSED' })
  })

  it('continues a custom command it stopped midway', async () => {
    const { runtime } = createBackendChannelFixture()
    await budget(runtime, { monthlyTokens: 1000, behavior: 'pause' })
    channelFixture.commands = [{ name: 'fieldlog', prompt: 'Log this sighting: {args}' }]
    channelFixture.infer.mockImplementationOnce(async (input: { request: AiChatRequest }, _context: unknown, hooks: RuntimeHooks) => {
      for (const _step of ['one', 'two', 'three']) { await hooks.prepare!(input.request); call(hooks, 600) }
    })
    await runtime.submit({ id: 'log', conversationId: 'beds', text: '/fieldlog fox', thread: beds() })
    await done(runtime, 'beds', 'FAILED')
    await raise(runtime)
    await done(runtime, 'beds')
    expect(channelFixture.infer).toHaveBeenCalledTimes(2)
    expect(messages(runtime).filter(message => message.id === 'log')).toHaveLength(1)
  })

  it('only warns when it is set to warn', async () => {
    const runtime = await spent('warn')
    await runtime.submit({ id: 'second', conversationId: 'beds', text: 'Water the ferns' })
    await done(runtime, 'beds')
    expect(channelFixture.infer).toHaveBeenCalledOnce()
  })
})
