import './backendFileFixture'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import type { PluginBackendApi } from '@valley/plugin-sdk'
import { channelCommandMenu, channelManager } from '../src/backend/channels/manager'
import { channelsDriver } from '../src/backend/channelsRpc'
import { ChannelAccess } from '../src/backend/channels/access'
import { PAIRING, PairingCodes, pairingCode } from '../src/backend/channels/pairing'
import { createTelegramChannel } from '../src/backend/channels/telegram'
import { createWhatsAppChannel } from '../src/backend/channels/whatsapp'
import { backendApi, initBackend } from '../src/backend/runtime'
import { channelKey, setSecret } from '../src/backend/secrets'
import { channelConfigurationRevisions, readChannelConfigurations } from '../src/backend/configuration/channels'
import { channelStore } from '../src/backend/persistence/channelStore'
import type { ChannelInboundMessage, MessagingChannel, MessagingChannelContext } from '../src/backend/channels/types'
import { parseCommand, resolveCommand } from '../src/commands/registry'

vi.mock('../src/backend/channels/network', () => ({
  telegramFetch: (...args: Parameters<typeof fetch>) => fetch(...args),
  whatsappFetch: (...args: Parameters<typeof fetch>) => fetch(...args),
  uploadFile: vi.fn(), readBoundedMedia: vi.fn()
}))
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers() })

// Synthetic ids: 4242 is the owner of the phone, 5150 a stranger, -1001 a group.
const message = (text: string, patch: Partial<ChannelInboundMessage> = {}): ChannelInboundMessage => ({ providerEventId: crypto.randomUUID(), chatRef: '4242', senderId: '4242', chatType: 'private', from: 'fern', text, ...patch })

describe('pairing codes', () => {
  it('reads a code only from /pair, also with the bot named and in any spelling', () => {
    expect(pairingCode('/pair ABCD2345')).toBe('ABCD2345')
    expect(pairingCode(' /pair@field_bot abcd-2345 ')).toBe('ABCD2345')
    for (const text of ['ABCD2345', 'please /pair ABCD2345', '/pairing ABCD2345', '/stop']) expect(pairingCode(text)).toBeNull()
    expect(pairingCode('/pair')).toBe('')
  })

  it('takes a code once, for its own connection, and not after its time', () => {
    vi.useFakeTimers()
    const codes = new PairingCodes(), first = codes.create('bot')
    expect(first.code).toMatch(/^[2-9A-HJ-NP-Z]{8}$/)
    expect(codes.take('other', first.code)).toBeUndefined()
    expect(codes.take('bot', first.code)).toMatchObject({ code: first.code })
    expect(codes.take('bot', first.code)).toBeUndefined()
    const second = codes.create('bot')
    vi.advanceTimersByTime(PAIRING.ttlMs)
    expect(codes.take('bot', second.code)).toBeUndefined()
    expect(codes.current('bot')).toBeUndefined()
  })

  it('ends a code after five wrong tries, and a new code replaces the old one', () => {
    const codes = new PairingCodes(), old = codes.create('bot'), code = codes.create('bot')
    expect(codes.take('bot', old.code)).toBeUndefined()
    for (let tries = 1; tries < PAIRING.tries; tries++) codes.take('bot', 'WRONG222')
    expect(codes.take('bot', code.code)).toBeUndefined()
  })
})

describe('who tried to write', () => {
  const access = () => { const ports = { allow: vi.fn(async () => {}), reply: vi.fn(async () => {}), changed: vi.fn() }, access = new ChannelAccess(ports); return { ports, access, refused: () => access.info('bot').refused } }

  it('lists a refused person once with a count, answers nothing, and keeps no text of theirs', async () => {
    const { access: list, ports, refused } = access()
    expect(await list.message('bot', message('let me in', { chatRef: '5150', senderId: '5150', from: 'moss\u202e\nadmin' }), false)).toBe(true)
    await list.message('bot', message('hello?', { chatRef: '5150', senderId: '5150', from: 'moss' }), false)
    await list.message('bot', message('run it', { chatRef: '-1001', senderId: '5150', chatType: 'supergroup' }), false)
    expect(refused()).toMatchObject([{ chatRef: '-1001', senderId: '5150', count: 1 }, { chatRef: '5150', senderId: '5150', count: 2, name: 'moss' }])
    expect(JSON.stringify(list.info('bot'))).not.toMatch(/let me in|hello|run it/)
    expect(ports.reply).not.toHaveBeenCalled()
    expect(ports.allow).not.toHaveBeenCalled()
    expect(ports.changed).toHaveBeenCalledTimes(2)
  })

  it('cleans a name, lists no button press and nobody without an id, and holds at most twenty people', async () => {
    const { access: list, refused } = access()
    await list.message('bot', message('hi', { senderId: '1', chatRef: '1', from: 'moss\u202e\nadmin' }), false)
    expect(refused()[0].name).toBe('moss admin')
    await list.message('bot', message('', { senderId: '2', chatRef: '2', data: 'q:0f8fad5bd9cb:0' }), false)
    await list.message('bot', message('post', { senderId: undefined, chatRef: '-3' }), false)
    expect(refused()).toHaveLength(1)
    for (let id = 10; id < 40; id++) await list.message('bot', message('hi', { senderId: String(id), chatRef: String(id) }), false)
    expect(refused()).toHaveLength(20)
    expect(refused()[0].senderId).toBe('39')
  })

  it('allows whoever writes the code, in a group the group and that person only; a wrong code does nothing', async () => {
    const { access: list, ports, refused } = access(), { code } = list.codes.create('bot')
    await list.message('bot', message('/pair WRONG222'), false)
    expect(ports.allow).not.toHaveBeenCalled(); expect(ports.reply).not.toHaveBeenCalled()
    expect(refused()).toHaveLength(1)
    await list.message('bot', message(`/pair ${code}`), false)
    expect(ports.allow).toHaveBeenCalledWith('bot', ['4242'])
    expect(ports.reply).toHaveBeenCalledWith('bot', expect.objectContaining({ chatRef: '4242' }), expect.stringContaining('paired'))
    expect(refused()).toEqual([])
    const again = list.codes.create('bot')
    await list.message('bot', message(`/pair ${again.code}`, { chatRef: '-1001', chatType: 'supergroup' }), false)
    expect(ports.allow).toHaveBeenLastCalledWith('bot', ['-1001', '4242'])
  })

  it('keeps the code when the list could not be saved', async () => {
    const { access: list, ports } = access(), { code } = list.codes.create('bot')
    ports.allow.mockRejectedValueOnce(new Error('Disk full'))
    await list.message('bot', message(`/pair ${code}`), false)
    expect(list.info('bot')).toMatchObject({ problem: 'Disk full', pairing: { code } })
    expect(ports.reply).not.toHaveBeenCalled()
    await list.message('bot', message(`/pair ${code}`), false)
    expect(list.info('bot').problem).toBeUndefined()
    expect(ports.reply).toHaveBeenCalledOnce()
  })

  it('takes a /pair of someone who is allowed already, so no code reaches a conversation, and leaves every other message alone', async () => {
    const { access: list, ports } = access(), { code } = list.codes.create('bot')
    expect(await list.message('bot', message('water the beds'), true)).toBe(false)
    expect(await list.message('bot', message(`/pair ${code}`), true)).toBe(true)
    expect(ports.allow).not.toHaveBeenCalled()
    expect(ports.reply).toHaveBeenCalledWith('bot', expect.anything(), expect.stringContaining('already'))
    expect(list.codes.current('bot')?.code).toBe(code)
  })
})

describe('access to a running connection', () => {
  let root: string, context: MessagingChannelContext | undefined, starts = 0, menus: Array<Array<{ command: string }>> = []
  const configuration = async () => readChannelConfigurations(root, {} as Record<string, { allowFrom: string[]; commands?: unknown[] }>)
  const revisions = async () => channelConfigurationRevisions(await readChannelConfigurations(root, {}))
  const start = async () => {
    const id = await channelManager.add(root, 'telegram', 'Field bot', await revisions())
    await setSecret(root, channelKey(id), 'TOKEN', [{ host: 'api.telegram.org', port: 443, security: 'tls' }])
    await channelManager.start(root, id, await revisions())
    return id
  }
  beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), 'assistant-access-')); starts = 0; context = undefined; menus = []
    channelManager.registerFactory('telegram', (id, name) => {
      const channel: MessagingChannel = { id, type: 'telegram', displayName: name, running: false, start(next) { context = next; channel.running = true; starts++ }, stop() { channel.running = false }, async registerCommands(_token, menu) { menus.push(menu) } }
      return channel
    }, ['api.telegram.org'])
  })
  afterEach(async () => { await channelManager.stopAll(); await fs.rm(root, { recursive: true, force: true }) })

  it('pairs a phone without restarting the connection, and the next message is accepted', async () => {
    const inbound = vi.fn(async () => {}), dispatch = vi.spyOn(channelManager, 'dispatch').mockResolvedValue(['1'])
    channelManager.bindRuntime({ onInbound: inbound, onLifecycle: async () => {} })
    const id = await start()
    const { pairing } = await channelsDriver.pair.run(root, { channelId: id }) as { pairing: { code: string } }, { code } = pairing
    await context!.onRefused!(message(`/pair ${code}`))
    expect((await configuration())[id].allowFrom).toEqual(['4242'])
    expect(context!.allowFrom).toEqual(['4242'])
    expect(starts).toBe(1)
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ channelId: id, chatRef: '4242' }), expect.objectContaining({ type: 'text' }))
    // Pairing is no turn: nothing of it reaches a conversation.
    expect(inbound).not.toHaveBeenCalled()
  })

  it('shows a refused sender to Settings and allows them from there only', async () => {
    const id = await start()
    await context!.onRefused!(message('let me in', { chatRef: '5150', senderId: '5150', from: 'moss' }))
    const seen = await channelsDriver.access.run(root, { channelId: id }) as { refused: Array<{ senderId: string; chatRef: string }>; pairing: unknown }
    expect(seen).toMatchObject({ pairing: null, refused: [{ senderId: '5150', chatRef: '5150', name: 'moss' }] })
    await expect(channelsDriver.allow.run(root, { channelId: id, senderId: '7070', chatRef: '7070' })).rejects.toThrow()
    await channelsDriver.allow.run(root, { channelId: id, senderId: '5150', chatRef: '5150' })
    expect((await configuration())[id].allowFrom).toEqual(['5150'])
    expect(await channelsDriver.access.run(root, { channelId: id })).toMatchObject({ refused: [] })
  })

  it('forgets the code and the list with the connection', async () => {
    const id = await start()
    await channelsDriver.pair.run(root, { channelId: id })
    await context!.onRefused!(message('hi', { chatRef: '5150', senderId: '5150' }))
    await channelManager.remove(root, id, await revisions())
    expect(channelManager.access.info(id)).toEqual({ pairing: null, refused: [] })
  })

  it('hands a press on an approval button on at once, never into a conversation or the queue, and none of a refused sender', async () => {
    const inbound = vi.fn(async () => {}), pressed = vi.fn<(id: string, message: ChannelInboundMessage) => Promise<void>>(() => new Promise(() => {}))
    channelManager.bindRuntime({ onInbound: inbound, onLifecycle: async () => {}, onApprovalPress: pressed })
    const id = await start(), data = `apr:${crypto.randomUUID()}:allow`
    // The host may take its time: the connection does not wait for it.
    await context!.ingest!(message('', { data, callbackMessageId: '9', callbackQueryId: 'q' }))
    expect(pressed).toHaveBeenCalledWith(id, expect.objectContaining({ data, senderId: '4242', chatRef: '4242' }))
    await context!.onRefused!(message('', { data, senderId: '5150', chatRef: '-1001', chatType: 'supergroup', callbackMessageId: '9', callbackQueryId: 'q' }))
    expect(pressed).toHaveBeenCalledOnce()
    expect(inbound).not.toHaveBeenCalled()
    expect(await channelManager.inboundJobs(id)).toEqual([])
  })

  it('takes no press on an approval from the queue of stored messages, also after a restart', async () => {
    const inbound = vi.fn(async () => {}), pressed = vi.fn(async () => {})
    channelManager.bindRuntime({ onInbound: inbound, onLifecycle: async () => {}, onApprovalPress: pressed })
    const id = await start(), jobId = JSON.stringify([id, '77'])
    // The queue reads the connection from the open realm, not from this test's folder.
    vi.spyOn(channelManager as unknown as { readConfig(): Promise<unknown> }, 'readConfig').mockResolvedValue({ [id]: { type: 'telegram', enabled: true, allowFrom: ['4242'] } })
    await channelStore().put(id, 'media', { id: jobId, channelId: id, message: message('', { providerEventId: '77', data: `apr:${crypto.randomUUID()}:allow`, callbackMessageId: '9', callbackQueryId: 'q' }), state: 'PENDING', attempts: 0, spool: {} } as never)
    await channelManager.recoverInbound()
    await vi.waitFor(async () => expect(await channelManager.inboundJobs(id)).toMatchObject([{ state: 'FAILED', error: expect.stringContaining('This choice has expired') }]))
    expect(pressed).not.toHaveBeenCalled()
    expect(inbound).not.toHaveBeenCalled()
  })

  it('answers nobody who was taken off the list while their message waited, also in a group that is still on it', async () => {
    const inbound = vi.fn(async () => {}), dispatch = vi.spyOn(channelManager, 'dispatch').mockResolvedValue(['1'])
    channelManager.bindRuntime({ onInbound: inbound, onLifecycle: async () => {} })
    const id = await start(), allowFrom = ['-1001', '4242', '5150']
    vi.spyOn(channelManager as unknown as { readConfig(): Promise<unknown> }, 'readConfig').mockImplementation(async () => ({ [id]: { type: 'telegram', enabled: true, allowFrom: [...allowFrom] } }))
    const group = { chatRef: '-1001', chatType: 'supergroup' as const }
    // Taken off before the message is handed on, and while the conversation takes it.
    allowFrom.pop()
    await context!.ingest!(message('water the beds', { ...group, senderId: '5150', providerEventId: '1' }))
    await vi.waitFor(async () => expect(await channelManager.inboundJobs(id)).toMatchObject([{ state: 'FAILED', error: 'Sender is no longer allowed' }]))
    expect(inbound).not.toHaveBeenCalled()
    allowFrom.push('5150')
    inbound.mockImplementationOnce(async () => { allowFrom.pop(); throw new Error('Conversation is busy') })
    await context!.ingest!(message('and the ferns', { ...group, senderId: '5150', providerEventId: '2' }))
    await vi.waitFor(async () => expect((await channelManager.inboundJobs(id)).map(job => job.state)).toEqual(['FAILED', 'FAILED']))
    // Somebody who is on the list still hears that a message failed.
    inbound.mockImplementationOnce(async () => { throw new Error('Conversation is busy') })
    await context!.ingest!(message('hello', { ...group, providerEventId: '3' }))
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalled())
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(dispatch.mock.calls.map(([destination, content]) => [destination.chatRef, (content as { text: string }).text])).toEqual([['-1001', 'This message failed and was not processed: Conversation is busy']])
  })

  it('takes a pairing code once, and none from an edited message', async () => {
    vi.spyOn(channelManager, 'dispatch').mockResolvedValue(['1'])
    const changed = vi.fn(async () => {})
    channelManager.bindRuntime({ onInbound: async () => {}, onLifecycle: async () => {}, onChange: changed })
    const id = await start(), { pairing: { code } } = await channelsDriver.pair.run(root, { channelId: id }) as { pairing: { code: string } }
    await context!.ingestEvent!({ type: 'edited', providerEventId: '1', providerMessageId: '1', chatRef: '5150', senderId: '5150', chatType: 'private', text: `/pair ${code}` })
    await vi.waitFor(async () => expect(await channelManager.inboundJobs(id)).toMatchObject([{ state: 'COMPLETE' }]))
    expect((await configuration())[id].allowFrom).toEqual([])
    const first = message(`/pair ${code}`)
    await context!.onRefused!(first)
    // The same update again, as after a restart, and the same code from somebody else.
    await context!.onRefused!(first)
    await context!.onRefused!(message(`/pair ${code}`, { chatRef: '5150', senderId: '5150' }))
    expect((await configuration())[id].allowFrom).toEqual(['4242'])
    expect(changed).not.toHaveBeenCalled()
  })

  it('takes no part of an album as a press on an approval, and a code in its captions once', async () => {
    const dispatch = vi.spyOn(channelManager, 'dispatch').mockResolvedValue(['1']), pressed = vi.fn(async () => {})
    channelManager.bindRuntime({ onInbound: async () => {}, onLifecycle: async () => {}, onApprovalPress: pressed })
    const id = await start(), { pairing: { code } } = await channelsDriver.pair.run(root, { channelId: id }) as { pairing: { code: string } }
    const part = (text: string, patch: Partial<ChannelInboundMessage> = {}) => message(text, { albumId: 'album', media: [{ provider: 'telegram', mediaId: 'fern', kind: 'image', fileName: 'fern.jpg', mime: 'image/jpeg', metadata: { media: 'image' } }], ...patch })
    for (const senderId of ['4242', '5150']) await context!.onRefused!(part(`/pair ${code}`, { senderId, chatRef: senderId }))
    expect((await configuration())[id].allowFrom).toEqual(['4242'])
    expect(dispatch).toHaveBeenCalledOnce()
    for (const text of [`apr:${crypto.randomUUID()}:allow`, 'Allow once']) await context!.ingest(part(text))
    expect(pressed).not.toHaveBeenCalled()
  })

  it('lists the commands of the connection in the phone\'s menu, before the ones of every chat', async () => {
    const id = await start()
    await vi.waitFor(() => expect(menus).toHaveLength(1))
    expect(menus[0].map(entry => entry.command)).toEqual(expect.arrayContaining(['stop', 'help', 'model', 'plan', 'clear']))
    await channelManager.setConfig(root, id, { commands: [{ name: 'harvest', description: 'What is ripe', prompt: 'List what is ripe' }] }, await revisions())
    await vi.waitFor(() => expect(menus.at(-1)).toEqual(expect.arrayContaining([{ command: 'harvest', description: 'What is ripe' }])))
    expect((await channelCommandMenu(root)).some(entry => entry.command === 'harvest')).toBe(false)
    const sent = menus.length
    await channelManager.syncCommandMenus(root)
    expect(menus).toHaveLength(sent)
  })
})

describe('the adapters', () => {
  it('Telegram hands a refused message to the connection and nothing of it to a conversation', async () => {
    const polls = () => fetchMock.mock.calls.filter(call => String(call[0]).includes('/getUpdates')).length
    const fetchMock = vi.fn(async (url: string) => String(url).includes('/getUpdates')
      ? polls() === 1 ?{ ok: true, json: async () => ({ ok: true, result: [{ update_id: 1, message: { message_id: 1, text: '/pair ABCD2345', chat: { id: 5150, type: 'private' }, from: { id: 5150 } } }, { update_id: 0, edited_message: { message_id: 1, text: '/pair ABCD2345', chat: { id: 5150, type: 'private' }, from: { id: 5150 } } }, { update_id: 2, message: { message_id: 2, text: 'hello', chat: { id: 5150, type: 'private' }, from: { id: 5150 } } }] }) } : new Promise<never>(() => {})
      : { ok: true, json: async () => ({ ok: true, result: true }) })
    vi.stubGlobal('fetch', fetchMock)
    const allowFrom: string[] = [], ingest = vi.fn(async () => {}), onRefused = vi.fn(async () => { allowFrom.push('5150') })
    const channel = createTelegramChannel()
    channel.start({ token: 'TOKEN', allowFrom, ingest, onRefused, onError: vi.fn() })
    await vi.waitFor(() => expect(polls()).toBe(2))
    expect(onRefused).toHaveBeenCalledOnce()
    // Paired by the first message, heard with the second.
    expect(ingest.mock.calls).toMatchObject([[{ text: 'hello' }]])
    void channel.stop()
  })

  it('takes a name many people share in Telegram for nobody: not heard, not paired, not to be allowed', async () => {
    const group = { id: -1001, type: 'supergroup', title: 'Field group' }, channelChat = { id: -1002, type: 'channel', title: 'Moss news' }
    // What Telegram sends for an administrator who stays anonymous, and for somebody who writes as a channel.
    const anonymous = { chat: group, from: { id: 1087968824, username: 'GroupAnonymousBot' }, sender_chat: group }, asChannel = { chat: group, from: { id: 136817688, username: 'Channel_Bot' }, sender_chat: channelChat }
    const access = new ChannelAccess({ allow: vi.fn(async () => {}), reply: vi.fn(async () => {}), changed: vi.fn() }), { code } = access.codes.create('bot')
    let polls = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string) => String(url).includes('/getUpdates')
      ? ++polls === 1 ? { ok: true, json: async () => ({ ok: true, result: [
        { update_id: 1, message: { message_id: 1, text: `/pair ${code}`, ...anonymous } }, { update_id: 2, message: { message_id: 2, text: 'water the beds', ...asChannel } }, { update_id: 3, message: { message_id: 3, text: 'and the moss', ...asChannel } },
        { update_id: 4, edited_message: { message_id: 2, text: 'dig up the beds', ...asChannel } }, { update_id: 5, message: { message_id: 5, text: 'hello', chat: group, from: { id: 4242, username: 'fern' } } }
      ] }) } : new Promise(() => {})
      : { ok: true, json: async () => ({ ok: true, result: true }) }))
    const ingest = vi.fn(async () => {}), ingestEvent = vi.fn(async () => {}), channel = createTelegramChannel('bot')
    // Also when an earlier version put the shared ids on the list.
    channel.start({ token: 'TOKEN', allowFrom: ['-1001', '-1002', '1087968824', '136817688', '4242'], ingest, ingestEvent, onRefused: async refused => { await access.message('bot', refused, false) }, onError: vi.fn() })
    await vi.waitFor(() => expect(polls).toBe(2))
    expect(ingest.mock.calls).toMatchObject([[{ text: 'hello', senderId: '4242' }]])
    expect(ingestEvent).not.toHaveBeenCalled()
    expect(access.info('bot')).toMatchObject({ pairing: { code }, refused: [], shared: [{ chatRef: '-1001', name: 'Moss news', count: 2 }, { chatRef: '-1001', name: 'Field group', count: 1 }] })
    void channel.stop()
  })

  it('lets no press on an approval through under an id many people share in Telegram', async () => {
    const group = { id: -1001, type: 'supergroup' }, data = 'apr:0f8fad5b-d9cb-469f-a165-70867728950e:allow'
    const press = (update_id: number, from: { id: number; username?: string }) => ({ update_id, callback_query: { id: `query-${update_id}`, data, from, message: { message_id: 900, chat: group } } })
    let polls = 0
    const acknowledged: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/answerCallbackQuery')) acknowledged.push((JSON.parse(String(init!.body)) as { callback_query_id: string }).callback_query_id)
      return String(url).includes('/getUpdates')
        ? ++polls === 1 ? { ok: true, json: async () => ({ ok: true, result: [press(1, { id: 1087968824, username: 'GroupAnonymousBot' }), press(2, { id: 136817688, username: 'Channel_Bot' }), press(3, { id: 4242, username: 'fern' })] }) } : new Promise(() => {})
        : { ok: true, json: async () => ({ ok: true, result: true }) }
    }))
    const ingest = vi.fn(async () => {}), channel = createTelegramChannel('bot')
    // Also when an earlier version put the shared ids on the list.
    channel.start({ token: 'TOKEN', allowFrom: ['-1001', '1087968824', '136817688', '4242'], ingest, onError: vi.fn() })
    await vi.waitFor(() => expect(polls).toBe(2))
    expect(ingest.mock.calls).toMatchObject([[{ data, senderId: '4242' }]])
    expect(acknowledged).toEqual(['query-1', 'query-2'])
    void channel.stop()
  })

  it('WhatsApp counts as reached once Meta has checked the address, before any message', async () => {
    let receive!: (request: import('@valley/plugin-sdk/pluginWebhook').PluginWebhookRequest) => void
    const respond = vi.fn(async () => {}), before = backendApi()
    initBackend({ credentials: { verify: vi.fn(async ({ comparison, signature }: { comparison?: string; signature?: string }) => Boolean(signature) || comparison === 'verify') }, webhook: { listen: async () => ({ listenerId: 'gate', address: 'http://localhost' }), close: async () => {}, respond, onRequest: (callback: typeof receive) => { receive = callback; return () => {} } } } as unknown as PluginBackendApi)
    try {
      const onConnectionChange = vi.fn(), onRefused = vi.fn(async () => {}), channel = createWhatsAppChannel('gate')
      channel.start({ token: 'token', config: { type: 'whatsapp', phoneNumberId: 'number' }, secrets: { verifyToken: 'verify', appSecret: 'secret' }, allowFrom: [], onRefused, onConnectionChange, ingest: vi.fn(async () => {}), onError: vi.fn() })
      await vi.waitFor(() => expect(receive).toBeDefined())
      const check = (token: string) => receive({ listenerId: 'gate', requestId: token, method: 'GET', path: `/?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=7`, headers: {}, bodyBase64: '' })
      check('guess')
      await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(1))
      expect(channel.connected).toBe(false)
      check('verify')
      await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(2))
      expect(channel.connected).toBe(true)
      expect(onConnectionChange).toHaveBeenCalledOnce()
      const body = { entry: [{ changes: [{ value: { messages: [{ from: '15550109999', id: 'wamid.2', type: 'text', text: { body: 'let me in' } }] } }] }] }
      receive({ listenerId: 'gate', requestId: 'r', method: 'POST', path: '/', headers: { 'x-hub-signature-256': 'sha256=verify' }, bodyBase64: Buffer.from(JSON.stringify(body)).toString('base64') })
      await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(3))
      expect(onRefused).toHaveBeenCalledWith(expect.objectContaining({ senderId: '15550109999' }))
      await channel.stop()
    } finally { initBackend(before) }
  })
})

describe('/stop from the phone\'s menu', () => {
  it('is a command in a group too, where Telegram adds the name of the bot', () => {
    expect(parseCommand('/stop@field_bot')).toEqual({ name: 'stop', arg: '' })
    expect(parseCommand('/model@field_bot auto')).toEqual({ name: 'model', arg: 'auto' })
    expect(parseCommand('/notes@home.md')).toBeNull()
    expect(resolveCommand('/stop@field_bot', { surface: 'telegram' })).toMatchObject({ kind: 'builtin', command: { name: 'stop' } })
  })
})
