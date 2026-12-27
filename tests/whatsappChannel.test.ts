import { describe, expect, it, vi } from 'vitest'
// First: its mocks have to be in place before anything of the backend is loaded.
import { answered, logs, messageId, shows, started, typed, write } from './whatsappFixture'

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
