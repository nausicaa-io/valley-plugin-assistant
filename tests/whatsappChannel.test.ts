import { describe, expect, it, vi } from 'vitest'
// First: its mocks have to be in place before anything of the backend is loaded.
import { answered, FERN, logs, messageId, shows, started, typed, write } from './whatsappFixture'
import { channelFixture } from './backendChannelFixture'
import type { RuntimeHooks } from '../src/backend/runtimes'

describe('an answer on its way to WhatsApp', () => {
  it('is sent, delivered and read, and says so at the message', async () => {
    const test = await started(), id = messageId(test, 'Answer to moss')
    expect(await test.shown()).toMatchObject({ state: 'ACCEPTED' })
    await test.meta.receipt({ messageId: id, status: 'sent' })
    await test.meta.receipt({ messageId: id, status: 'delivered' })
    expect(await test.shown()).toMatchObject({ state: 'DELIVERED' })
    await test.meta.receipt({ messageId: id, status: 'read' })
    // A "delivered" that comes late takes nothing back.
    await test.meta.receipt({ messageId: id, status: 'delivered' })
    expect(await test.shown()).toMatchObject({ state: 'READ' })
  })

  it('counts as read when Meta says so before it has answered the request', async () => {
    const test = await started()
    test.line.beforeAnswer = async id => { test.line.beforeAnswer = undefined; await test.meta.receipt({ messageId: id, status: 'read' }); await test.meta.receipt({ messageId: id, status: 'delivered' }) }
    await write(test, 'fern')
    await answered(test, 'Answer to moss', 'Answer to fern')
    await shows(test, { state: 'READ' })
  })

  it('is shown as not sent when Meta took it and could not deliver it', async () => {
    const test = await started()
    await test.meta.receipt({ messageId: messageId(test, 'Answer to moss'), status: 'failed', reason: 'Message undeliverable' })
    expect(await test.shown()).toMatchObject({ state: 'FAILED', error: 'Message undeliverable' })
  })

  it('goes out after a restart, in order', async () => {
    const test = await started()
    logs('ENOTFOUND')
    test.line.up = false
    await typed(test, 'one', 'lichen')
    await vi.waitFor(() => expect(test.turns().at(-1)).toEqual(['assistant', 'Answer to lichen']))
    await shows(test, { state: 'WAITING' })
    await test.idle()
    await test.stop()
    test.line.up = true
    await test.start()
    await answered(test, 'Answer to moss', 'Written in Valley:\nlichen', 'Answer to lichen')
  })

  it('waits when Meta asks for it, and says until when', async () => {
    const test = await started()
    test.line.failures = [{ status: 429 }]
    await write(test, 'fern')
    await shows(test, { state: 'LIMITED', dueAt: expect.any(Number) })
    expect((await test.shown())!.dueAt! - Date.now()).toBeGreaterThan(20_000)
    expect(await test.connection()).toMatchObject({ connected: true })
  })

  it('is refused for good with the reason, and goes out once more when a person says so', async () => {
    const test = await started()
    test.line.failures = [{ status: 400, code: 131026, message: 'Message undeliverable' }]
    await write(test, 'fern')
    await shows(test, { state: 'FAILED', error: 'Message undeliverable' })
    const { id } = (await test.shown())!
    await answered(test, 'Answer to moss')
    expect(await test.valley.deliveries.resend(test.conversationId(), id)).toMatchObject({ state: 'ACCEPTED' })
    await answered(test, 'Answer to moss', 'Answer to fern')
    await expect(test.valley.deliveries.resend(test.conversationId(), id)).rejects.toThrow()
    await answered(test, 'Answer to moss', 'Answer to fern')
  })

  it.each([['a connection that broke', { drop: true, applied: true }, 1], ['an error at Meta', { status: 500 }, 0]])('may have arrived after %s, and is never sent again by itself', async (_name, failure, arrived) => {
    const test = await started()
    test.line.failures = [failure]
    await write(test, 'fern')
    await shows(test, { state: 'UNKNOWN' })
    await test.idle()
    await test.stop(); await test.start()
    await write(test, 'bark')
    await answered(test, 'Answer to moss', ...arrived ? ['Answer to fern'] : [], 'Answer to bark')
  })
})

/** What the Settings page and the README say of WhatsApp. */
describe('what WhatsApp does differently from Telegram', () => {
  it('gets an answer as one finished message, after the typing sign', async () => {
    const test = await started(), before = test.meta.calls().length
    channelFixture.infer.mockImplementationOnce(async (_input: unknown, _context: unknown, hooks: RuntimeHooks) => {
      for (const text of ['Moss retains', 'Moss retains a lot of water', 'Moss retains a lot of water.']) { hooks.event({ type: 'text', text }); await new Promise(resolve => setTimeout(resolve, 150)) }
      hooks.event({ type: 'message', message: { role: 'assistant', content: 'Moss retains a lot of water.' } })
    })
    await write(test, 'fern')
    await answered(test, 'Answer to moss', 'Moss retains a lot of water.')
    const sent = test.meta.calls(call => call.operation === 'messages').slice(before ? -2 : 0).map(call => call.params as { status?: string; typing_indicator?: object; type?: string })
    expect(sent).toEqual([expect.objectContaining({ status: 'read', typing_indicator: { type: 'text' } }), expect.objectContaining({ type: 'text' })])
  })

  it('takes photos sent together as single messages, each answered in order', async () => {
    const test = await started()
    for (const caption of ['bed one', 'bed two']) await test.meta.injectMessage({ from: FERN, name: 'Fern', caption, file: { kind: 'image', base64: Buffer.from(caption).toString('base64'), mimeType: 'image/jpeg' } })
    await answered(test, 'Answer to moss', 'Answer to bed one', 'Answer to bed two')
    expect(test.turns().filter(([role]) => role === 'user').map(([, text]) => text)).toEqual(['moss', 'bed one', 'bed two'])
  })

  it('shows a reaction at the message it names, and starts nothing', async () => {
    const test = await started(), runs = channelFixture.infer.mock.calls.length, sent = test.meta.sent().length
    await test.meta.injectReaction({ from: FERN, messageId: messageId(test, 'Answer to moss'), emoji: '🌿' })
    await vi.waitFor(() => expect(test.session()!.thread!.messages.at(-1)!.reactions).toEqual([{ emoji: '🌿', by: FERN, name: 'Fern' }]))
    await test.meta.injectReaction({ from: FERN, messageId: messageId(test, 'Answer to moss') })
    await vi.waitFor(() => expect(test.session()!.thread!.messages.at(-1)!.reactions).toBeUndefined())
    expect(channelFixture.infer).toHaveBeenCalledTimes(runs)
    expect(test.meta.sent()).toHaveLength(sent)
  })
})
