import { createHmac, randomUUID } from 'node:crypto'
import { afterEach, beforeEach, expect, vi } from 'vitest'
import type { PluginBackendApi } from '@valley/plugin-sdk'
import type { PluginWebhookRequest } from '@valley/plugin-sdk/pluginWebhook'
import type { SessionSnapshot } from '../src/contracts/execution'
import type { RuntimeHooks } from '../src/backend/runtimes'
// First: its mocks have to be in place before anything of the backend is loaded.
import { channelFixture, createBackendChannelFixture } from './backendChannelFixture'
import { createWhatsAppApi, type WhatsAppApi } from './whatsappServer'
import { conversationDeliveries } from '../src/backend/channels/deliveryRpc'
import { IncomingChanges } from '../src/backend/channels/incoming'
import { channelStore } from '../src/backend/persistence/channelStore'
import { deliveryOf, type DeliveryView } from '../src/delivery'

/**
 * One WhatsApp connection from Meta's servers to the conversation and back: the real manager, adapter, queues and runtime, and the
 * Cloud API of `whatsappServer.ts` behind the host's network, webhook and credential services. Only the model and the files are not real.
 */
const connections = vi.hoisted(() => ({ current: {} as Record<string, object> }))
vi.mock('../src/backend/configuration/channels', async original => ({
  ...await original<typeof import('../src/backend/configuration/channels')>(),
  readChannelConfigurations: async () => structuredClone(connections.current),
  writeChannelConfigurations: async (_root: string, record: Record<string, object>) => { connections.current = structuredClone(record) },
  channelConfigurationRevisions: () => ({})
}))
vi.mock('../src/backend/skills', async original => ({ ...await original<typeof import('../src/backend/skills')>(), listSkills: async () => ({ skills: [], issues: [] }) }))

export const CHANNEL = 'whatsapp-1'
export const FERN = '15550100001'
export const STRANGER = '15550109999'
type Manager = typeof import('../src/backend/channels/manager')['channelManager']
const closing: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of closing.splice(0)) await close() })

export type ApprovalRequest = Parameters<Parameters<PluginBackendApi['approvals']['onRequest']>[0]>[0]

export async function whatsappFixture() {
  const { channelManager: manager } = await vi.importActual<{ channelManager: Manager }>('../src/backend/channels/manager')
  /**
   * `up`: the network. `failures`: how the next messages fail. `loseAnswers`: Meta does not get this many answers of the webhook.
   * `beforeAnswer`: runs once Meta took a message, before Valley knows. `beforeCheck`: before a signature is checked. `beforeFile`: before a file arrives.
   */
  const line: { up: boolean; failures: Array<Parameters<WhatsAppApi['fail']>[1]>; loseAnswers: number; beforeAnswer?: (messageId: string) => Promise<unknown>; beforeCheck?: (body: string) => Promise<unknown>; beforeFile?: () => Promise<unknown> } = { up: true, failures: [], loseAnswers: 0 }
  const listeners = new Set<(request: PluginWebhookRequest) => void>(), answers = new Map<string, (status: number) => void>()
  let listening: { id: string; path: string } | undefined
  const post = (request: Omit<PluginWebhookRequest, 'listenerId' | 'requestId'>): Promise<number> => {
    if (!line.up || !listening || !listeners.size) return Promise.reject(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8787'), { code: 'ECONNREFUSED' }))
    const requestId = randomUUID(), status = new Promise<number>(resolve => answers.set(requestId, resolve))
    for (const listener of listeners) listener({ ...request, listenerId: listening.id, requestId })
    return status
  }
  const deliver = async (raw: Buffer, headers: Record<string, string>) => {
    const status = await post({ method: 'POST', path: `/assistant/whatsapp/${CHANNEL}`, headers, bodyBase64: raw.toString('base64') })
    if (line.loseAnswers) { line.loseAnswers--; throw new Error('the webhook gave no answer') }
    return status
  }
  const meta: WhatsAppApi = createWhatsAppApi({ deliver })
  const secrets: Record<string, string> = { [`channel:${CHANNEL}`]: meta.token, [`channel:${CHANNEL}:verifyToken`]: meta.verifyToken, [`channel:${CHANNEL}:appSecret`]: meta.appSecret }
  const files = new Map<string, Buffer>(), streams = new Map<string, Buffer>()
  connections.current = { [CHANNEL]: { type: 'whatsapp', name: 'Fungi channel', allowFrom: [FERN], enabled: true, phoneNumberId: meta.phoneNumberId } }

  const call = async (request: { url: string; method?: string; headers?: Record<string, string>; bodyBase64?: string; credential?: { handle: string; prefix?: string } }, body?: Buffer, headers: Record<string, string> = {}) => {
    if (!line.up) throw Object.assign(new Error('getaddrinfo ENOTFOUND graph.facebook.com'), { code: 'ENOTFOUND' })
    const url = new URL(request.url), content = request.bodyBase64 ? Buffer.from(request.bodyBase64, 'base64').toString() : ''
    // The typing sign goes to the same address; what fails is a message.
    if (line.failures.length && content.includes('"type"') && !content.includes('typing_indicator')) meta.fail('messages', line.failures.shift()!)
    const reply = await meta.handle(url.hostname)({ method: request.method ?? 'GET', url, headers: { ...request.headers, ...headers, ...(request.credential ? { authorization: `${request.credential.prefix ?? ''}${secrets[request.credential.handle]}` } : {}) }, body: body ?? Buffer.from(request.bodyBase64 ?? '', 'base64') })
    const taken = (reply.json as { messages?: Array<{ id: string }> } | undefined)?.messages?.[0].id
    if (taken) await line.beforeAnswer?.(taken)
    if (reply.destroy) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
    return { status: reply.status ?? 200, headers: reply.headers ?? { 'content-type': 'application/json' }, body: reply.body ?? Buffer.from(JSON.stringify(reply.json ?? {})) }
  }
  // The host's side of `api.approvals`. It hands nothing over for WhatsApp; `ask` is what the plugin does when it did.
  const requests = new Set<(request: ApprovalRequest) => void>()
  const approvals = {
    listen: vi.fn(async () => {}), close: vi.fn(async () => {}), onClosed: vi.fn(() => () => {}),
    onRequest: vi.fn((listener: (request: ApprovalRequest) => void) => { requests.add(listener); return () => { requests.delete(listener) } }),
    answer: vi.fn(async () => ({ taken: true })),
    ask: (request: ApprovalRequest) => requests.forEach(listener => listener(request))
  }
  const host = {
    approvals,
    credentials: {
      presence: async (key: string) => secrets[key] ? 'stored' : 'absent', state: async (key: string) => secrets[key] ? 'ok' : 'absent', handle: async (key: string) => secrets[key] ? key : null,
      verify: async ({ handle, comparison, dataBase64, signature }: { handle: string; comparison?: string; dataBase64?: string; signature?: string }) => {
        if (comparison !== undefined) return comparison === secrets[handle]
        const body = Buffer.from(dataBase64!, 'base64')
        await line.beforeCheck?.(body.toString())
        return createHmac('sha256', secrets[handle]).update(body).digest('hex') === signature
      }
    },
    network: {
      cancel: async () => {},
      fetchStream: async (request: Parameters<typeof call>[0]) => { if (request.url.includes('attachments')) await line.beforeFile?.(); const { status, headers, body } = await call(request), streamId = randomUUID(); streams.set(streamId, body); return { streamId, status, headers } },
      readStream: async (streamId: string) => { const body = streams.get(streamId)!; streams.delete(streamId); return { bodyBase64: body.toString('base64'), done: true } },
      fetch: async (request: Parameters<typeof call>[0] & { multipart?: { fields: Record<string, string>; files: Array<{ name: string; handle: string; fileName?: string; mimeType?: string }> } }) => {
        const form = new FormData()
        for (const [name, value] of Object.entries(request.multipart?.fields ?? {})) form.append(name, value)
        for (const file of request.multipart?.files ?? []) form.append(file.name, new Blob(['fern spores'], { type: file.mimeType }), file.fileName ?? 'file')
        const encoded = new Request(request.url, { method: 'POST', body: form })
        const { status, headers, body } = await call(request, Buffer.from(await encoded.arrayBuffer()), Object.fromEntries(encoded.headers))
        return { status, headers, bodyBase64: body.toString('base64') }
      }
    },
    webhook: {
      listen: async ({ path }: { path: string }) => { listening = { id: randomUUID(), path }; return { listenerId: listening.id, address: 'http://127.0.0.1:8787' } },
      close: async (id: string) => { if (listening?.id === id) listening = undefined },
      onRequest: (listener: (request: PluginWebhookRequest) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      respond: async (id: string, answer: { status: number }) => { answers.get(id)?.(answer.status); answers.delete(id) }
    },
    storage: {
      open: async () => ({ handle: 'storage' }), close: async () => {}, mkdir: async () => {},
      stat: async ({ path }: { path: string }) => files.has(path) ? { kind: 'file', size: files.get(path)!.length, mtimeMs: 0 } : null,
      writeBytes: async ({ path }: { path: string }, base64: string, append?: boolean) => { files.set(path, Buffer.concat([append ? files.get(path) ?? Buffer.alloc(0) : Buffer.alloc(0), Buffer.from(base64, 'base64')])) },
      move: async (from: { path: string }, to: { path: string }) => { files.set(to.path, files.get(from.path)!); files.delete(from.path) },
      remove: async ({ path }: { path: string }) => { files.delete(path) },
      exportFile: async () => ({ handle: 'export' })
    }
  }

  let data: Parameters<typeof createBackendChannelFixture>[0], close: () => Promise<void> = async () => {}
  const seen: DeliveryView[] = []
  /** Starts Valley's backend, with everything the last run left in its files, as `index.ts` does. */
  const start = async () => {
    // The manager is one for all tests; what it only remembers ends with the backend.
    manager.access.forget(CHANNEL)
    const made = createBackendChannelFixture(data), { runtime } = made
    data = made.data
    Object.assign(made.api, host)
    channelFixture.dispatch.mockImplementation((...args: Parameters<Manager['dispatch']>) => manager.dispatch(...args))
    channelFixture.activity.mockImplementation((...args: Parameters<Manager['dispatch']>) => manager.dispatch(...args))
    channelFixture.importFile.mockImplementation(async (file: { fileName: string; mime?: string; kind: string }) => ({ id: randomUUID(), kind: file.kind, path: `attachment/${file.fileName}`, fileName: file.fileName, mime: file.mime }))
    const deliveries = conversationDeliveries({ bus: runtime.channels, replies: runtime.replies, chat: async id => channelFixture.threads.get(id) ?? null, session: id => runtime.coordinator.load(id), emit: view => seen.push(view) })
    const incoming = new IncomingChanges({ channels: () => channelStore(), coordinator: runtime.coordinator, send: input => runtime.channels.send(input), kind: async () => 'whatsapp' })
    manager.bindRuntime({
      onConnected: id => runtime.channels.deliveries.connected(id),
      onInbound: (id, message) => runtime.inbound(id, { ...message, channelId: id, ts: message.receivedAt ?? Date.now() }).then(() => { void incoming.announce(id, message).catch(() => undefined) }),
      onChange: (id, event) => incoming.change(id, event),
      onQuestionPress: (id, message) => runtime.questionPress(id, { ...message, channelId: id, ts: message.receivedAt ?? Date.now() }).then(() => {}),
      onApprovalPress: (id, message) => runtime.approvals.press(id, { ...message, channelId: id, ts: message.receivedAt ?? Date.now() }),
      onLifecycle: async (id, event) => { if (event.type === 'receipt' && event.state) await runtime.channels.deliveries.providerReceipt(id, event.providerMessageId, event.state, event.error) },
      onAction: async (_id, action, actor) => { if (action.kind === 'plan.approve') await runtime.approve(action.conversationId, action, `${actor.channelId}:${actor.chatRef}:${actor.senderId}`); else await runtime.refine(action) }
    })
    let open = true
    close = async () => { if (!open) return; open = false; deliveries.dispose(); runtime.channels.deliveries.close(); await manager.stopAll(); await runtime.close() }
    closing.push(close)
    await runtime.restore()
    channelFixture.channels = await manager.list('/realm')
    await vi.waitFor(() => { if (!listening) throw new Error('The webhook does not listen yet') })
    await runtime.approvals.start()
    await manager.recoverInbound()
    return { ...made, deliveries, manager }
  }
  let valley = await start()

  const conversationId = () => [...channelFixture.threads.values()].find(thread => thread.chatRef === FERN)?.id ?? ''
  const session = (): SessionSnapshot | undefined => valley.runtime.coordinator.snapshot(conversationId()) ?? undefined
  const idle = () => vi.waitFor(() => { const now = session(); if (!now || !['IDLE', 'AWAITING_QUESTION', 'FAILED'].includes(now.state) || now.queue.length) throw new Error(`The conversation is ${now?.state ?? 'not there'}`); return now }, { timeout: 4000 })
  return {
    meta, line, seen, secrets, approvals, start: async () => { valley = await start() }, stop: () => close(),
    get valley() { return valley },
    get runtime() { return valley.runtime },
    conversationId, session, idle,
    /** Meta checks the address with the verify token, as when the webhook is entered there. */
    challenge: (token = meta.verifyToken) => post({ method: 'GET', path: `/assistant/whatsapp/${CHANNEL}?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=42`, headers: {}, bodyBase64: '' }),
    /** A signed post of Meta beside the ones that wait for each other: texts of one person, to `number`. */
    post: (texts: string[], { number = meta.phoneNumberId, id = (text: string) => `wamid.${text}` } = {}) => {
      const raw = Buffer.from(JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: '700000000000009', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '15550100000', phone_number_id: number }, contacts: [{ wa_id: FERN, profile: { name: 'Fern' } }], messages: texts.map(text => ({ from: FERN, id: id(text), timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } })) } }] }] }))
      return deliver(raw, { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', meta.appSecret).update(raw).digest('hex')}` })
    },
    /** The connection as Settings shows it. */
    connection: async () => (await manager.list('/realm'))[0],
    texts: (person = FERN) => meta.sent(person).map(message => message.text?.body ?? message.interactive?.body.text ?? `<${message.type}>`),
    turns: () => (session()?.thread?.messages ?? []).map(message => [message.role, message.displayContent ?? message.content]),
    /** What Valley shows at the conversation's last message. */
    shown: async () => { const id = deliveryOf(conversationId(), session()!.thread!.messages.at(-1)!); return (await valley.deliveries.list(conversationId())).find(view => view.id === id) }
  }
}

type Fixture = Awaited<ReturnType<typeof whatsappFixture>>
const realNow = Date.now
/** Moves the clock of Valley and of Meta on, until the test ends. */
export const later = (ms: number) => { const now = Date.now; Date.now = () => now() + ms }
afterEach(() => { Date.now = realNow })

/** The model answers "Answer to <text>", so an answer names the message it belongs to. */
beforeEach(() => {
  channelFixture.infer.mockImplementation(async (input: { request: { messages: Array<{ role: string; content: string }> } }, _context: unknown, hooks: RuntimeHooks) => {
    const asked = input.request.messages.filter(message => message.role === 'user').at(-1)!.content.split('\n').at(-1)
    hooks.event({ type: 'message', message: { role: 'assistant', content: `Answer to ${asked}` } })
  })
})
export const write = (test: Fixture, text: string) => test.meta.injectMessage({ from: FERN, text, name: 'Fern' })
export const typed = (test: Fixture, id: string, text: string, extra = {}) => test.runtime.submit({ id, conversationId: test.conversationId(), text, place: 'valley', ...extra })
/** Waits until the phone got exactly these messages, beside the lines about Valley. */
export const answered = (test: Fixture, ...texts: string[]) => vi.waitFor(() => expect(test.texts().filter(text => !text.startsWith('Valley '))).toEqual(texts), { timeout: 4000 })
export const shows = (test: Fixture, view: object) => vi.waitFor(async () => expect(await test.shown()).toMatchObject(view), { timeout: 4000 })
let expected: string | undefined
/** In this test the connection reports this error, once, however many messages fail. */
export const logs = (error: string) => { expected = error; vi.mocked(console.error).mockImplementation(() => {}) }
afterEach(() => {
  if (expected !== undefined) expect(vi.mocked(console.error).mock.calls).toEqual([[`[assistant:channel:${CHANNEL}]`, expect.stringContaining(expected)]])
  expected = undefined
})
/** The next answer of the model is one call of a tool. */
export const calls = (name: string, args: Record<string, unknown>) => { channelFixture.infer.mockImplementationOnce(async (_input: unknown, _context: unknown, hooks: RuntimeHooks) => { await hooks.tool({ id: randomUUID(), name, arguments: args }) }) }
export const messageId = (test: Fixture, text: string) => test.meta.sent(FERN).find(message => message.text?.body === text)!.id
/** A conversation with one message and its answer. */
export async function started() {
  const test = await whatsappFixture()
  await write(test, 'moss')
  await answered(test, 'Answer to moss')
  await test.idle()
  await vi.waitFor(() => expect(test.texts()).toContain('Valley answers here only while it is running on your computer.'))
  return test
}
