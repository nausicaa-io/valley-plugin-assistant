import { describe, expect, it, vi } from 'vitest'
// First: its mocks have to be in place before anything of the backend is loaded.
import { answered, logs, shows, started, typed, whatsappFixture, write } from './whatsappFixture'

describe('the state of a WhatsApp connection', () => {
  it('is connected once Meta has called, and not before', async () => {
    const test = await whatsappFixture()
    expect(await test.connection()).toMatchObject({ running: true, connected: false })
    expect(await test.challenge('a guess')).toBe(403)
    expect(await test.connection()).toMatchObject({ connected: false })
    expect(await test.challenge()).toBe(200)
    expect(await test.connection()).toMatchObject({ connected: true })
  })

  it('is not connected while the network is gone; with the next word from Meta it is, and what waited goes out in order', async () => {
    const test = await started()
    expect(await test.connection()).toMatchObject({ connected: true })
    logs('ENOTFOUND')
    test.line.up = false
    await typed(test, 'one', 'lichen')
    await vi.waitFor(() => expect(test.turns().at(-1)).toEqual(['assistant', 'Answer to lichen']))
    await shows(test, { state: 'WAITING' })
    expect(await test.connection()).toMatchObject({ running: true, connected: false, error: expect.stringContaining('ENOTFOUND') })
    await test.idle()
    await typed(test, 'two', 'bark')
    await vi.waitFor(() => expect(test.turns().at(-1)).toEqual(['assistant', 'Answer to bark']))
    await shows(test, { state: 'WAITING' })
    await test.idle()
    test.line.up = true
    await write(test, 'fern')
    await answered(test, 'Answer to moss', 'Written in Valley:\nlichen', 'Answer to lichen', 'Written in Valley:\nbark', 'Answer to bark', 'Answer to fern')
    const { connected, error } = await test.connection()
    expect({ connected, error }).toEqual({ connected: true, error: undefined })
  })

  it('is connected again when a message goes out, also without a word from Meta', async () => {
    const test = await started()
    logs('ENOTFOUND')
    test.line.up = false
    await typed(test, 'one', 'lichen')
    await vi.waitFor(async () => expect(await test.connection()).toMatchObject({ connected: false }))
    await vi.waitFor(() => expect(test.turns().at(-1)).toEqual(['assistant', 'Answer to lichen']))
    await shows(test, { state: 'WAITING' })
    test.line.up = true
    test.runtime.channels.deliveries.connected('whatsapp-1')
    await vi.waitFor(async () => expect(await test.connection()).toMatchObject({ connected: true }))
  })

  it('is not connected while Meta refuses the token, however often Meta calls', async () => {
    const test = await started(), key = 'channel:whatsapp-1', token = test.secrets[key]
    // Meta's own text repeats the token; the message, Settings and the log do not.
    const refused = 'WhatsApp does not accept the token of this connection. Enter a valid one in its settings, save it and connect again.'
    logs(refused)
    test.secrets[key] = 'EAAGexpired'
    await write(test, 'fern')
    await shows(test, { state: 'FAILED', error: refused })
    expect(await test.connection()).toMatchObject({ running: true, connected: false, error: refused })
    expect(JSON.stringify([await test.runtime.channels.store.all('whatsapp-1', 'delivery'), vi.mocked(console.error).mock.calls])).not.toContain('EAAGexpired')
    await test.idle()
    await write(test, 'bark')
    await vi.waitFor(() => expect(test.turns().at(-1)).toEqual(['assistant', 'Answer to bark']))
    expect(await test.connection()).toMatchObject({ connected: false })
    test.secrets[key] = token
    await test.idle()
    await write(test, 'reed')
    await answered(test, 'Answer to moss', 'Answer to reed')
    expect(await test.connection()).toMatchObject({ connected: true })
  })

  it('stays connected when Meta only refuses one message', async () => {
    const test = await started()
    test.line.failures = [{ status: 400 }]
    await write(test, 'fern')
    await shows(test, { state: 'FAILED', error: expect.stringContaining('24 hours') })
    expect(await test.connection()).toMatchObject({ connected: true })
  })
})
