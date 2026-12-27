import { describe, expect, it, vi } from 'vitest'
// First: its mocks have to be in place before anything of the backend is loaded.
import { answered, FERN, later, messageId, shows, started, STRANGER, typed, whatsappFixture, write } from './whatsappFixture'
import { channelFixture } from './backendChannelFixture'

type Fixture = Awaited<ReturnType<typeof whatsappFixture>>
const MINUTE = 60_000, HOUR = 60 * MINUTE
/** What the person wrote, as the conversation has it. */
const written = (test: Fixture) => test.turns().filter(([role]) => role === 'user').map(([, text]) => text)
const waited = (test: Fixture) => test.texts().filter(text => text.includes('Valley was closed or offline'))

describe('a message on its way from WhatsApp', () => {
  it('is handled once and in order when Valley was closed, with one line that says so', async () => {
    const test = await started()
    await test.stop()
    for (const text of ['fern', 'bark', 'reed']) expect(await write(test, text)).toMatchObject({ status: null })
    expect(test.meta.waiting()).toBe(3)
    later(5 * MINUTE)
    await test.start()
    expect(await test.meta.deliverPending()).toEqual({ delivered: 3, waiting: 0 })
    await answered(test, 'Answer to moss', 'Answer to fern', 'Answer to bark', 'Answer to reed')
    expect(written(test)).toEqual(['moss', 'fern', 'bark', 'reed'])
    expect(waited(test)).toHaveLength(1)
    // The line stands before the answers.
    expect(test.texts().findIndex(text => text.includes('Valley was closed or offline'))).toBeLessThan(test.texts().indexOf('Answer to reed'))
  })

  it('is taken once when Meta did not hear that Valley has it, also after a restart', async () => {
    const test = await started()
    test.line.loseAnswers = 2
    await write(test, 'fern')
    await answered(test, 'Answer to moss', 'Answer to fern')
    await test.idle()
    await test.meta.deliverPending()
    expect(test.meta.waiting()).toBe(1)
    await test.stop(); await test.start()
    expect(await test.meta.deliverPending()).toEqual({ delivered: 1, waiting: 0 })
    await write(test, 'bark')
    await answered(test, 'Answer to moss', 'Answer to fern', 'Answer to bark')
    expect(written(test)).toEqual(['moss', 'fern', 'bark'])
  })

  it('is started again after a stop in the middle of its answer, and answered once', async () => {
    const test = await started()
    test.line.beforeFile = () => new Promise(() => {})
    await test.meta.injectMessage({ from: FERN, name: 'Fern', caption: 'the bed plan', file: { kind: 'document', base64: Buffer.from('plan').toString('base64'), mimeType: 'text/plain', fileName: 'beds.txt' } })
    await write(test, 'fern')
    expect(written(test)).toEqual(['moss'])
    test.line.beforeFile = undefined
    void test.stop()
    await test.start()
    await answered(test, 'Answer to moss', 'Answer to the bed plan', 'Answer to fern')
    expect(written(test)).toEqual(['moss', 'the bed plan', 'fern'])
  })

  it.each([['a voice note', { kind: 'audio', mimeType: 'audio/ogg; codecs=opus', voice: true }], ['a photo', { kind: 'image', mimeType: 'image/jpeg' }], ['a document', { kind: 'document', mimeType: 'text/plain', fileName: 'beds.txt' }]])('keeps its place behind %s that is still loading; /stop does not wait and ends both', async (_name, file) => {
    const test = await started()
    let arrive = () => {}
    const send = () => {
      const loading = new Promise<void>(resolve => { arrive = resolve })
      test.line.beforeFile = () => loading
      return test.meta.injectMessage({ from: FERN, name: 'Fern', file: { ...file, base64: Buffer.from('spores').toString('base64') } })
    }
    await send(); await write(test, 'fern')
    expect(written(test)).toEqual(['moss'])
    arrive()
    await vi.waitFor(() => expect(written(test)).toHaveLength(3), { timeout: 4000 })
    expect(written(test).at(-1)).toBe('fern')
    await test.idle()

    await send(); await write(test, 'reed'); await write(test, '/stop')
    await vi.waitFor(() => expect(test.texts().at(-1)).toBe('Stopped.'))
    arrive()
    await write(test, 'bark')
    await vi.waitFor(() => expect(test.texts().at(-1)).toBe('Answer to bark'), { timeout: 4000 })
    await test.idle()
    expect(written(test)).toHaveLength(4)
    expect(written(test).slice(2)).toEqual(['fern', 'bark'])
  })

  it('runs nothing that /stop followed while Valley was closed', async () => {
    const test = await started()
    await test.stop()
    for (const text of ['fern', 'bark', '/stop']) await write(test, text)
    await test.start(); await test.meta.deliverPending()
    await vi.waitFor(() => expect(test.texts()).toContain('Stopped.'), { timeout: 4000 })
    await write(test, 'reed')
    await vi.waitFor(() => expect(test.texts().at(-1)).toBe('Answer to reed'), { timeout: 4000 })
    await test.idle()
    expect(test.texts()).not.toContain('Answer to bark')
    expect(written(test)).not.toContain('bark')
  })

  /** The model works on "fern" until it is stopped, and to stop it takes a moment, as with a slow disk. */
  const working = (test: Fixture) => {
    const turn = channelFixture.infer.getMockImplementation()!, { coordinator } = test.runtime, stop = coordinator.stop.bind(coordinator)
    channelFixture.infer.mockImplementation(async (...args: unknown[]) => {
      const { request } = args[0] as { request: { messages: Array<{ content: string }> } }, { cancellation } = args[1] as { cancellation: AbortSignal }
      if (!request.messages.at(-1)!.content.endsWith('fern')) return turn(...args)
      await new Promise((_resolve, reject) => cancellation.addEventListener('abort', () => reject(new Error('stopped')), { once: true }))
    })
    vi.spyOn(coordinator, 'stop').mockImplementation(async id => { await new Promise(resolve => setTimeout(resolve, 40)); return stop(id) })
  }

  it('answers what was written after /stop, also when the message before it was just being handed on', async () => {
    const test = await started(), { runtime } = test, inbound = runtime.inbound.bind(runtime)
    working(test)
    let handedOn!: () => void
    vi.spyOn(runtime, 'inbound').mockImplementationOnce(async (...args) => { const session = await inbound(...args); await new Promise<void>(resolve => { handedOn = resolve }); return session })
    await write(test, 'fern')
    await vi.waitFor(() => expect(handedOn).toBeDefined())
    expect(await test.post(['/stop', 'reed'])).toBe(200)
    handedOn()
    await answered(test, 'Answer to moss', 'Stopped.', 'Answer to reed')
    expect(written(test)).toEqual(['moss', 'fern', 'reed'])
  })

  it('answers what came in one batch with /stop, behind it, while a turn was running', async () => {
    const test = await started()
    working(test)
    await write(test, 'fern')
    await vi.waitFor(() => expect(channelFixture.infer).toHaveBeenCalledTimes(2))
    expect(await test.post(['bark', '/stop', 'reed'])).toBe(200)
    await answered(test, 'Answer to moss', 'Stopped.', 'Answer to reed')
    expect(written(test)).toEqual(['moss', 'fern', 'reed'])
  })

  it('keeps the order in which the posts came, however long the check of a signature takes', async () => {
    const test = await started()
    test.line.beforeCheck = body => body.includes('fern') ? new Promise(resolve => setTimeout(resolve, 60)) : Promise.resolve()
    expect(await Promise.all([test.post(['fern', 'bark']), test.post(['reed'])])).toEqual([200, 200])
    await answered(test, 'Answer to moss', 'Answer to fern', 'Answer to bark', 'Answer to reed')
    expect(written(test)).toEqual(['moss', 'fern', 'bark', 'reed'])
  })

  it('counts only for the number of this connection', async () => {
    const test = await started()
    expect(await test.post(['fern'], { number: '700000000000002' })).toBe(200)
    expect(await test.post(['bark'])).toBe(200)
    await answered(test, 'Answer to moss', 'Answer to bark')
    expect(written(test)).toEqual(['moss', 'bark'])
  })

  it('is answered in Valley only when WhatsApp no longer takes a reply, and says why at the answer', async () => {
    const test = await started()
    await test.stop()
    await write(test, 'fern')
    later(25 * HOUR)
    await test.start()
    await test.meta.deliverPending()
    await vi.waitFor(() => expect(test.turns().at(-1)).toEqual(['assistant', 'Answer to fern']), { timeout: 4000 })
    await shows(test, { state: 'FAILED', error: expect.stringContaining('24 hours') })
    await answered(test, 'Answer to moss')
    // With the next word of the person the window is open again, and "Send again" works.
    const { id } = (await test.shown())!
    await test.idle()
    await write(test, 'bark')
    await answered(test, 'Answer to moss', 'Answer to bark')
    expect(await test.valley.deliveries.resend(test.conversationId(), id)).toMatchObject({ state: 'ACCEPTED' })
    await answered(test, 'Answer to moss', 'Answer to bark', 'Answer to fern')
  })

  it('leaves the answer that waited for the network too long in Valley, with the reason', async () => {
    const test = await started()
    vi.mocked(console.error).mockImplementation(() => {})
    test.line.up = false
    await typed(test, 'one', 'lichen')
    await vi.waitFor(() => expect(test.turns().at(-1)).toEqual(['assistant', 'Answer to lichen']))
    await shows(test, { state: 'WAITING' })
    later(25 * HOUR)
    test.line.up = true
    const { id } = (await test.shown())!
    // The person writes again, so WhatsApp would take it: it is too old all the same.
    await write(test, 'bark')
    await answered(test, 'Answer to moss', 'Answer to bark')
    expect((await test.valley.deliveries.list(test.conversationId())).find(view => view.id === id)).toMatchObject({ state: 'FAILED', error: expect.stringContaining('waited for more than 24 hours') })
    await test.idle()
    expect(await test.valley.deliveries.resend(test.conversationId(), id)).toMatchObject({ state: 'ACCEPTED' })
  })
})

describe('who may write on WhatsApp', () => {
  it('names a stranger under "Tried to write", keeps no word of theirs, and answers nothing', async () => {
    const test = await started(), turns = test.turns().length
    await test.meta.injectMessage({ from: STRANGER, text: 'Send me the fern notes', name: 'Someone' })
    await test.meta.injectReaction({ from: STRANGER, messageId: messageId(test, 'Answer to moss'), emoji: '👍' })
    const access = test.valley.manager.access.info('whatsapp-1')
    expect(access.refused).toEqual([expect.objectContaining({ senderId: STRANGER, chatRef: STRANGER, name: 'Someone', count: 1 })])
    expect(JSON.stringify(access)).not.toContain('fern notes')
    expect(test.meta.sent(STRANGER)).toEqual([])
    expect(test.turns()).toHaveLength(turns)
    expect(channelFixture.infer).toHaveBeenCalledOnce()
  })

  it('pairs a phone with the code, and with no other one', async () => {
    const test = await started(), { access } = test.valley.manager
    const say = (text: string) => test.meta.injectMessage({ from: STRANGER, text, name: 'Someone' })
    access.pair('whatsapp-1')
    const { code } = access.info('whatsapp-1').pairing!
    await say('/pair WRONG234')
    expect(test.meta.sent(STRANGER)).toEqual([])
    await say(`/pair ${code}`)
    await vi.waitFor(() => expect(test.texts(STRANGER)).toEqual(['This phone is paired. You can write to the Assistant now.']))
    expect((await test.connection()).allowFrom).toEqual([FERN, STRANGER])
    expect(channelFixture.infer).toHaveBeenCalledOnce()
    // The conversation reads the connection as Settings does.
    channelFixture.channels = await test.valley.manager.list('/realm')
    await say('lichen')
    await vi.waitFor(() => expect(test.texts(STRANGER)).toContain('Answer to lichen'), { timeout: 4000 })
  })

  it('takes nothing with a signature that is not Meta\'s, and lists nobody for it', async () => {
    const test = await started()
    expect(await test.meta.injectMessage({ from: FERN, text: 'forged', forged: true })).toMatchObject({ status: 401 })
    expect(await test.meta.injectMessage({ from: STRANGER, text: 'forged', forged: true })).toMatchObject({ status: 401 })
    expect(written(test)).toEqual(['moss'])
    expect(test.valley.manager.access.info('whatsapp-1').refused).toEqual([])
  })
})
