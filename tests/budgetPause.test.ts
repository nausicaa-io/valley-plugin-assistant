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
const done = (runtime: Runtime, id: string, state = 'IDLE') => vi.waitFor(() => expect(runtime.coordinator.snapshot(id)).toMatchObject({ state, queue: [] }))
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
    await done(runtime, 'beds', 'FAILED')
    expect(channelFixture.infer).not.toHaveBeenCalled()
    const session = runtime.coordinator.snapshot('beds')!
    expect(session.error).toContain(reason)
    expect(session.thread!.messages.slice(-2)).toMatchObject([{ id: 'second', role: 'user', content: 'Water the ferns' }, { role: 'assistant', failureCode: 'BUDGET_PAUSED', content: expect.stringContaining(reason) }])
    await budget(runtime, { monthlyTokens: 5000, behavior: 'pause' })
    await runtime.coordinator.resume('beds')
    await done(runtime, 'beds')
    expect(channelFixture.infer).toHaveBeenCalledOnce()
    expect(runtime.coordinator.snapshot('beds')!.thread!.messages.filter(message => message.id === 'second')).toHaveLength(1)
  })

  it.each([['telegram', '123', 'sender'], ['whatsapp-1', '15550100001', '15550100001']])('refuses a message from %s and tells the sender why', async (channel, chatRef, sender) => {
    const runtime = await spent('pause')
    const { conversationId } = await inbound(runtime, channel, chatRef, sender, 'late', 'Water the ferns')
    await done(runtime, conversationId, 'FAILED')
    await vi.waitFor(() => expect(texts()).toEqual([expect.stringContaining(reason)]))
    expect(channelFixture.infer).not.toHaveBeenCalled()
    expect(runtime.coordinator.snapshot(conversationId)!.thread!.messages[0]).toMatchObject({ role: 'user', content: 'Water the ferns' })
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

  it('only warns when it is set to warn', async () => {
    const runtime = await spent('warn')
    await runtime.submit({ id: 'second', conversationId: 'beds', text: 'Water the ferns' })
    await done(runtime, 'beds')
    expect(channelFixture.infer).toHaveBeenCalledOnce()
  })
})
