import { createHash, createHmac, randomBytes } from 'node:crypto'

/**
 * The WhatsApp Cloud API as far as Assistant uses it, in memory: what Meta accepts, refuses and calls back. Valley's own fake for a
 * running app (`tooling/test/whatsappFake.mjs`) has the same functions, wire format and limits; the tests run against either.
 */
export const GRAPH_HOST = 'graph.facebook.com'
export const MEDIA_HOST = 'lookaside.fbsbx.com'

type Json = Record<string, unknown>
export interface ServerRequest { method: string; url: URL; headers: Record<string, string>; body?: Buffer; signal?: AbortSignal }
export interface ServerReply { status?: number; json?: unknown; headers?: Record<string, string>; body?: Buffer; destroy?: boolean }
export type SentMessage = Json & { id: string; to: string; type: string; text?: { body: string }; interactive?: Interactive; context?: { message_id: string } }
interface Interactive { type: string; header?: { type: string; text: string }; body: { text: string }; action: { button?: string; buttons?: Array<{ reply: { id: string; title: string } }>; sections?: Array<{ title?: string; rows: Array<{ id: string; title: string; description?: string }> }>; parameters?: { display_text: string; url: string } } }
interface PersonOptions { name?: string; replyTo?: string; forged?: boolean }
interface Failure { status?: number; code?: number; message?: string; drop?: boolean; applied?: boolean }
interface Call { kind: string; operation?: string; params?: Json; status?: number | null; error?: string; [key: string]: unknown }
type Delivered = { messageId: string; status?: number | null; waiting: number }
export interface WhatsAppApi {
  token: string; appSecret: string; verifyToken: string; phoneNumberId: string
  handle(host: string): (request: ServerRequest) => Promise<ServerReply>
  injectMessage(input: PersonOptions & { from: string; text?: string; file?: { kind: string; base64: string; mimeType: string; fileName?: string; voice?: boolean }; caption?: string }): Promise<Delivered>
  pressButton(input: PersonOptions & { from: string; messageId: string; data?: string; text?: string }): Promise<Delivered>
  injectCallback(input: PersonOptions & { from: string; messageId: string; data: string; title?: string }): Promise<Delivered>
  injectReaction(input: PersonOptions & { from: string; messageId: string; emoji?: string }): Promise<Delivered>
  receipt(input: { messageId: string; status?: string; reason?: string }): Promise<{ status?: number | null; waiting: number }>
  deliverPending(): Promise<{ delivered: number; waiting: number; status?: number | null }>
  fail(operation: string, spec: Failure, options?: { times?: number }): void
  calls(filter?: (call: Call) => boolean): Call[]
  sent(person?: string): SentMessage[]
  waiting(): number
}
interface Options { token?: string; appSecret?: string; verifyToken?: string; phoneNumberId?: string; deliver?(raw: Buffer, headers: Record<string, string>): Promise<number> }

class GraphError extends Error { constructor(readonly status: number, readonly code: number, message: string) { super(message) } }
const invalid = (message: string) => new GraphError(400, 100, `(#100) ${message}`)
const within = (value: unknown, max: number, name: string) => { if (typeof value !== 'string' || !value.length || [...value].length > max) throw invalid(`Param ${name} must be a string of 1 to ${max} characters`) }

function checkInteractive(value: Interactive) {
  within(value?.body?.text, value?.type === 'button' ? 1024 : 4096, 'body')
  if (value.header) within(value.header.text, 60, 'header')
  if (value.type === 'button') {
    const buttons = value.action.buttons ?? []
    if (!buttons.length || buttons.length > 3) throw invalid('Invalid buttons count. Min allowed buttons: 1, Max allowed buttons: 3')
    for (const { reply } of buttons) { within(reply.title, 20, 'button title'); within(reply.id, 256, 'button id') }
    if (new Set(buttons.map(button => button.reply.id)).size !== buttons.length) throw invalid('Button ids must be unique')
  } else if (value.type === 'list') {
    within(value.action.button, 20, 'button')
    const sections = value.action.sections ?? [], rows = sections.flatMap(section => section.rows)
    if (!rows.length || rows.length > 10) throw invalid('Total row count exceed max allowed count: 10')
    for (const section of sections) if (sections.length > 1 || section.title !== undefined) within(section.title, 24, 'section title')
    for (const row of rows) { within(row.title, 24, 'row title'); within(row.id, 200, 'row id'); if (row.description !== undefined) within(row.description, 72, 'row description') }
  } else if (value.type === 'cta_url') within(value.action.parameters?.display_text, 20, 'display_text')
  else throw invalid('Param interactive type is not supported')
}

export function createWhatsAppApi({ token = `EAAG${randomBytes(24).toString('hex')}`, appSecret = randomBytes(16).toString('hex'), verifyToken = randomBytes(12).toString('hex'), phoneNumberId = '700000000000001', deliver }: Options = {}): WhatsAppApi {
  const calls: Call[] = [], failures: Array<{ operation: string; spec: Failure; left: number }> = [], waiting: Json[] = []
  const media = new Map<string, { bytes: Buffer; mimeType: string; sha256: string; url: string }>()
  const messages = new Map<string, Json & { id: string; direction: 'in' | 'out' }>()
  const names = new Map<string, string>()
  let lane: Promise<unknown> = Promise.resolve(), files = 0
  const messageId = () => `wamid.${randomBytes(18).toString('base64url')}`
  const timestamp = () => String(Math.floor(Date.now() / 1000))
  const keep = (bytes: Buffer, mimeType: string): string => {
    const id = String(100_000_000_000_000 + ++files)
    media.set(id, { bytes, mimeType, sha256: createHash('sha256').update(bytes).digest('hex'), url: `https://${MEDIA_HOST}/whatsapp_business/attachments/?mid=${id}` })
    return id
  }

  const send = async (value: Json, forged = false): Promise<number | null> => {
    const raw = Buffer.from(JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: '700000000000009', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '15550100000', phone_number_id: phoneNumberId }, ...value } }] }] }))
    let status: number | null = null, error: string | undefined
    try { if (!deliver) throw new Error('no webhook'); status = await deliver(raw, { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${forged ? '0'.repeat(64) : createHmac('sha256', appSecret).update(raw).digest('hex')}` }) } catch (failure) { error = String(failure) }
    calls.push({ kind: 'webhook', status, ...(error ? { error } : {}) })
    return status
  }
  const inLane = <T>(work: () => Promise<T>): Promise<T> => { const result = lane.then(work); lane = result.catch(() => {}); return result }
  // What is not taken waits, and is sent again in order, as Meta does for a webhook that did not answer 200.
  const drain = async () => {
    let delivered = 0
    while (waiting.length) { const status = await send(waiting[0]); if (status !== 200) return { delivered, waiting: waiting.length, status }; waiting.shift(); delivered++ }
    return { delivered, waiting: 0 }
  }
  const post = (value: Json, forged = false): Promise<{ status?: number | null; waiting: number }> => inLane(async () => {
    if (forged) return { status: await send(value, true), waiting: waiting.length }
    waiting.push(value)
    return drain()
  })
  const receive = async (from: string, content: Json, { name, replyTo, forged }: PersonOptions = {}): Promise<Delivered> => {
    const id = messageId()
    names.set(from, name ?? names.get(from) ?? 'Moss Survey')
    const message = { from, id, timestamp: timestamp(), ...(replyTo ? { context: { from: '15550100000', id: replyTo } } : {}), ...content }
    messages.set(id, { ...message, direction: 'in' })
    return { messageId: id, ...await post({ contacts: [{ wa_id: from, profile: { name: names.get(from) } }], messages: [message] }, forged) }
  }

  const accept = (body: Json): Json => {
    if (body.messaging_product !== 'whatsapp') throw invalid('Param messaging_product must be one of {whatsapp}')
    if (body.status === 'read') {
      if (messages.get(String(body.message_id))?.direction !== 'in') throw invalid('Invalid message ID')
      return { success: true }
    }
    const type = String(body.type), context = body.context as { message_id: string } | undefined
    if (type === 'text') within((body.text as { body?: string })?.body, 4096, 'text body')
    else if (type === 'interactive') checkInteractive(body.interactive as Interactive)
    else if (['image', 'audio', 'video', 'document', 'sticker'].includes(type)) {
      const file = body[type] as { id?: string; caption?: string }
      if (!media.has(String(file?.id))) throw invalid(`Param ${type}['id'] is not a valid media ID`)
      if (file.caption !== undefined) { if (type === 'audio' || type === 'sticker') throw invalid(`Unexpected key "caption" on param "${type}"`); within(file.caption, 1024, 'caption') }
    } else if (type === 'reaction') { if (!messages.has((body.reaction as { message_id: string }).message_id)) throw invalid('Invalid message ID') }
    else if (!['contacts', 'location', 'template'].includes(type)) throw invalid('Param type is not supported')
    if (context && !messages.has(context.message_id)) throw invalid('Param context message_id is invalid')
    const id = messageId()
    messages.set(id, { ...structuredClone(body), id, direction: 'out' })
    return { messaging_product: 'whatsapp', contacts: [{ input: body.to, wa_id: body.to }], messages: [{ id }] }
  }

  const answer = async (host: string, { method, url, headers, body }: ServerRequest): Promise<ServerReply> => {
    const [, , target, action] = /^\/(v\d+\.\d+)\/([^/]+)(?:\/([a-z]+))?$/.exec(url.pathname) ?? []
    const operation = host === MEDIA_HOST ? 'download' : method === 'POST' && target === phoneNumberId ? action === 'media' ? 'upload' : 'messages' : 'media'
    const call: Call = { kind: 'call', operation }
    calls.push(call)
    try {
      if (headers.authorization !== `Bearer ${token}`) throw new GraphError(401, 190, `Malformed access token ${headers.authorization?.replace('Bearer ', '')}`)
      const failure = failures.find(item => item.operation === operation || item.operation === '*')
      if (failure && !--failure.left) failures.splice(failures.indexOf(failure), 1)
      const spec = failure?.spec
      if (spec && !spec.applied) {
        if (spec.drop) return { destroy: true }
        if (spec.status === 429) throw new GraphError(429, 130429, '(#130429) Rate limit hit')
        if (spec.status! >= 500) throw new GraphError(spec.status!, 131000, '(#131000) Something went wrong')
        throw new GraphError(spec.status!, spec.code ?? 131047, spec.message ?? '(#131047) Re-engagement message: more than 24 hours have passed since the person last replied')
      }
      let reply: ServerReply
      if (operation === 'messages') { call.params = JSON.parse(body!.toString('utf8')) as Json; reply = { status: 200, json: accept(call.params) } }
      else if (operation === 'upload') reply = { status: 200, json: { id: keep(body!, 'application/octet-stream') } }
      else {
        const file = media.get(operation === 'download' ? url.searchParams.get('mid') ?? '' : target)
        if (!file) throw invalid(`Object with ID '${target}' does not exist`)
        reply = operation === 'download' ? { status: 200, headers: { 'content-type': file.mimeType }, body: file.bytes } : { status: 200, json: { messaging_product: 'whatsapp', url: file.url, mime_type: file.mimeType, sha256: file.sha256, file_size: file.bytes.length } }
      }
      call.status = 200
      return spec?.applied ? { destroy: true } : reply
    } catch (error) {
      if (!(error instanceof GraphError)) throw error
      call.status = error.status
      return { status: error.status, json: { error: { message: error.message, type: 'OAuthException', code: error.code, fbtrace_id: 'trace' } } }
    }
  }

  return {
    token, appSecret, verifyToken, phoneNumberId,
    handle: host => request => answer(host, request),
    injectMessage: async ({ from, text, file, caption, ...options }) => {
      if (!file) return receive(from, { type: 'text', text: { body: text } }, options)
      const id = keep(Buffer.from(file.base64, 'base64'), file.mimeType)
      return receive(from, { type: file.kind, [file.kind]: { id, mime_type: file.mimeType, sha256: media.get(id)!.sha256, ...(caption ? { caption } : {}), ...(file.fileName ? { filename: file.fileName } : {}), ...(file.kind === 'audio' ? { voice: file.voice === true } : {}) } }, options)
    },
    pressButton: async ({ from, messageId: id, data, text, ...options }) => {
      const message = messages.get(id) as SentMessage | undefined, action = message?.interactive?.action, list = message?.interactive?.type === 'list'
      const choice = (list ? action!.sections!.flatMap(section => section.rows) : (action?.buttons ?? []).map(button => button.reply)).find(item => data !== undefined ? item.id === data : item.title === text)
      if (!choice || message!.to !== from) throw new Error(`Message ${id} has no button ${JSON.stringify(data ?? text)}`)
      const reply = { id: choice.id, title: choice.title }
      return receive(from, { type: 'interactive', interactive: list ? { type: 'list_reply', list_reply: reply } : { type: 'button_reply', button_reply: reply } }, { ...options, replyTo: id })
    },
    injectCallback: ({ from, messageId: id, data, title = 'Button', ...options }) => receive(from, { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: data, title } } }, { ...options, replyTo: id }),
    injectReaction: ({ from, messageId: id, emoji, ...options }) => receive(from, { type: 'reaction', reaction: { message_id: id, ...(emoji ? { emoji } : {}) } }, options),
    receipt: ({ messageId: id, status = 'delivered', reason = 'Message undeliverable' }) => post({ statuses: [{ id, recipient_id: messages.get(id)!.to, status, timestamp: timestamp(), ...(status === 'failed' ? { errors: [{ code: 131026, title: reason, message: reason }] } : {}) }] }),
    deliverPending: () => inLane(drain),
    fail: (operation, spec, { times = 1 } = {}) => { failures.push({ operation, spec, left: times }) },
    calls: (filter = () => true) => calls.filter(filter).map(call => structuredClone(call)),
    sent: person => [...messages.values()].filter(message => message.direction === 'out' && (person === undefined || message.to === person)).map(message => structuredClone(message) as unknown as SentMessage),
    waiting: () => waiting.length
  }
}
