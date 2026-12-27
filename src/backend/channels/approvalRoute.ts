import type { PluginBackendApi } from '@valley/plugin-sdk'
import type { DeliveryReceipt, MessageContent, MessageDestination } from '../../contracts/channel'
import type { ApprovalEnd, ApprovalMark } from '../../delivery'
import type { ChannelMessage } from '../../types'
import type { ChannelRecord, ChannelStore } from '../persistence/channelStore'
import { runExclusive } from '../fileQueue'
import { t } from '../runtime'
import { TELEGRAM_LIMITS } from './capabilities'

type Approvals = PluginBackendApi['approvals']
type ApprovalRequest = Parameters<Parameters<Approvals['onRequest']>[0]>[0]

/** The message one approval was sent in. Its id is `approval:<request id>`, so a request that arrives again finds it. */
interface ApprovalCard extends ChannelRecord {
  kind: 'approval'
  requestId: string
  conversationId: string
  destination: MessageDestination
  state: 'SENDING' | 'OPEN' | 'CLOSED'
  messageId?: string
  expiresAt: number
}
interface RoutePorts {
  channels(): ChannelStore
  /** The Telegram or WhatsApp chat a conversation shows in. */
  place(conversationId: string): Promise<MessageDestination | undefined>
  /** `hold: false`: now or not at all. Buttons that arrive late would ask for an answer nobody waits for. */
  send(input: { id: string; conversationId: string; destination: MessageDestination; content: MessageContent; hold: false; approval: ApprovalMark }): Promise<DeliveryReceipt>
  /** Writes the end on the record of the approval's message. */
  finished(channelId: string, id: string, end: ApprovalEnd): Promise<void>
  signal(destination: MessageDestination, content: MessageContent): Promise<unknown>
}

/** How long a turn that waits gives the host to hand its approval over before the chat is told to answer in Valley. */
const HANDOVER_MS = 2500
/** After a new connection the host hands over what waits at once. */
const AGAIN_MS = 1000
/** The host is asked for a new connection at most this often: mostly it handed nothing over because this approval stays in Valley. */
const AGAIN_PAUSE_MS = 60_000
const PRESS = /^apr:([A-Za-z0-9-]+):(allow|disallow|done)$/
const button = (requestId: string, action: 'allow' | 'disallow' | 'done') => `apr:${requestId}:${action}`
const recordId = (requestId: string) => `approval:${requestId}`
const reached = (receipt: DeliveryReceipt) => ['ACCEPTED', 'DELIVERED', 'READ'].includes(receipt.state)
const complain = (error: unknown) => console.warn('[assistant] an approval was not carried', error instanceof Error ? error.message : String(error))

/** A press on an approval's button, whatever follows the prefix: none of them ever reaches a conversation. */
export const isApprovalPress = (message: { data?: string }): boolean => Boolean(message.data?.startsWith('apr:'))

export const APPROVAL_MESSAGE = 'This message asks a person for a permission. It cannot be changed or removed.'
/** Whether a message of the chat is an approval's, by the number Telegram would read from `messageId`. Each chat counts its own. */
export async function isApprovalMessage(channels: ChannelStore, { channelId, chatRef }: Pick<MessageDestination, 'channelId' | 'chatRef'>, messageId: string): Promise<boolean> {
  return Boolean(channelId) && (await channels.all<ApprovalCard>(channelId!, 'action')).some(card => card.kind === 'approval' && card.destination.chatRef === chatRef && Number(card.messageId) === Number(messageId))
}

/** Everything the host hands over, in its own words. Nothing is cut: what does not fit into one message is not sent. */
const approvalText = (request: ApprovalRequest): string => [
  request.summary,
  ...(request.targets.length ? [request.targets.map(target => target.text).join('\n')] : []),
  ...(request.onlyInValley.length ? [t('assistant.approval.onlyInValley', { names: request.onlyInValley.join(', ') })] : [])
].join('\n\n')

/**
 * Carries Valley's approvals into the Telegram chat whose turn caused them, and the pressed button back: `api.approvals` of
 * the SDK is used here and nowhere else. It carries and decides nothing. Who may approve, what may leave the Mac and whether
 * an answer counts are the host's; the sender goes back as Telegram reports it. A press counts only from the message the
 * approval was sent in, never reaches a conversation or a model, and no typed text and no tool leads here.
 */
export class ApprovalRoute {
  private offs: Array<() => void> = []
  private listening = false
  /** The connection the host answers to: a new object for each one, with when it began. */
  private connection = { since: 0 }
  /** What the host handed over and has not ended, by conversation: whether each one has its buttons in the chat. */
  private open = new Map<string, Map<string, Promise<boolean>>>()
  private waiting = new Set<() => void>()
  private connecting?: Promise<boolean>
  private againAt = 0
  constructor(private api: PluginBackendApi, private ports: RoutePorts) {}

  async start(): Promise<void> {
    const approvals = this.api.approvals as Approvals | undefined
    if (this.offs.length || typeof approvals?.listen !== 'function') return
    this.offs = [
      approvals.onRequest(request => this.request(request)),
      approvals.onClosed(({ requestId }) => { void this.ended(requestId).catch(complain) })
    ]
    try { await this.expire(); await this.listen() } catch (error) { this.close(); throw error }
  }

  private async listen(): Promise<void> {
    await this.api.approvals.listen()
    this.connection = { since: Date.now() }
    this.listening = this.offs.length > 0
    if (!this.listening) await this.api.approvals.close()
  }

  /**
   * A new connection. The host hands nothing over while it cannot write that down in its audit, and tries again only for a
   * connection that is new; it says nothing of it. The buttons in the chats stay: what still waits is handed over again.
   */
  private again(): Promise<boolean> {
    if (this.connecting) return this.connecting
    if (!this.offs.length || Date.now() < this.againAt) return Promise.resolve(false)
    this.againAt = Date.now() + AGAIN_PAUSE_MS
    this.listening = false
    this.open.clear()
    this.connecting = this.api.approvals.close().then(() => this.listen()).then(() => true, error => { complain(error); return false }).finally(() => { this.connecting = undefined })
    return this.connecting
  }

  close(): void {
    this.listening = false
    if (!this.offs.length) return
    this.offs.splice(0).forEach(off => off())
    this.open.clear()
    this.wake()
    void this.api.approvals.close().catch(() => undefined)
  }

  /** Whether everything this conversation waits for can be answered in its chat. */
  async carries(conversationId: string): Promise<boolean> {
    if (!this.offs.length) return false
    const handed = () => [...this.open.get(conversationId)?.values() ?? []]
    const wait = async (time: number) => {
      if (!handed().length) await new Promise<void>(resolve => {
        const done = () => { if (this.offs.length && !handed().length) return; clearTimeout(timer); this.waiting.delete(done); resolve() }
        // valley-plugin: timeout of HANDOVER_MS, and once AGAIN_MS, for one waiting turn; a request or the end of the route resolves it earlier
        const timer = setTimeout(() => { this.waiting.delete(done); resolve() }, time)
        this.waiting.add(done)
      })
    }
    await wait(HANDOVER_MS)
    if (!handed().length && await this.again()) await wait(AGAIN_MS)
    const carried = await Promise.all(handed())
    return carried.length > 0 && carried.every(Boolean)
  }

  /** A press on one of the buttons, from a sender the gate accepted. Every press is acknowledged with what came of it. */
  async press(channelId: string, message: ChannelMessage): Promise<void> {
    const [, requestId, action] = PRESS.exec(message.data ?? '') ?? []
    const notice = !requestId ? t('assistant.approval.over')
      : await this.exclusive(requestId, () => this.answer(channelId, requestId, action, message)).catch(error => { complain(error); return t('assistant.approval.failed') })
    if (message.callbackQueryId) await this.ports.signal({ kind: 'telegram', conversationId: `channel:${channelId}:${message.chatRef}`, channelId, chatRef: message.chatRef }, { type: 'callback', callbackId: message.callbackQueryId, text: notice }).catch(() => undefined)
  }

  private async answer(channelId: string, requestId: string, action: string, message: ChannelMessage): Promise<string> {
    const card = await this.ports.channels().get<ApprovalCard>(channelId, 'action', recordId(requestId))
    const fromItsMessage = card?.messageId !== undefined && card.messageId === message.callbackMessageId && card.destination.chatRef === message.chatRef
    if (card?.state !== 'OPEN' || !fromItsMessage || !message.senderId || (action !== 'allow' && action !== 'disallow')) return t('assistant.approval.over')
    // Just started: the host takes no answer yet and would call a request that still waits over.
    if (!this.listening) return t('assistant.approval.failed')
    const { connection } = this
    const reply = await this.api.approvals.answer({ requestId, decision: action, sender: message.senderId, conversationId: card.conversationId })
    if (!reply.taken && reply.reason === 'sender') return t('assistant.approval.notYou')
    // The host also says "unavailable" of a request that still waits and that it has not handed to this connection. Nothing was allowed: the buttons stay.
    const handed = this.open.get(card.conversationId)?.has(requestId) || Date.now() - connection.since >= HANDOVER_MS
    if (!reply.taken && !(this.listening && this.connection === connection && handed)) return t('assistant.approval.failed')
    const outcome = t(action === 'allow' ? 'assistant.approval.allowed' : 'assistant.approval.disallowed')
    if (reply.taken) await this.settle(card, action === 'allow' ? `✓ ${outcome}` : outcome, action === 'allow' ? 'ALLOWED' : 'DISALLOWED')
    else await this.settle(card)
    return reply.taken ? outcome : t('assistant.approval.over')
  }

  private request(request: ApprovalRequest): void {
    const carried = this.exclusive(request.requestId, () => this.carry(request)).catch(error => { complain(error); return false })
    const handed = this.open.get(request.conversationId) ?? new Map<string, Promise<boolean>>()
    this.open.set(request.conversationId, handed.set(request.requestId, carried))
    this.wake()
  }

  private async carry(request: ApprovalRequest): Promise<boolean> {
    const { requestId, conversationId, expiresAt } = request
    const destination = request.channel === 'telegram' ? await this.ports.place(conversationId) : undefined
    if (destination?.kind !== 'telegram' || !destination.channelId) return false
    const channels = this.ports.channels(), id = recordId(requestId), known = await channels.get<ApprovalCard>(destination.channelId, 'action', id)
    // It arrived before, and may have been sent before: never a second message.
    if (known) return known.state === 'OPEN'
    const content: MessageContent = { type: 'buttons', format: 'plain', text: approvalText(request), choices: [{ label: t('assistant.approval.allowOnce'), value: button(requestId, 'allow') }, { label: t('assistant.approval.disallow'), value: button(requestId, 'disallow') }] }
    if (expiresAt <= Date.now() || content.text.length > TELEGRAM_LIMITS.text || !PRESS.test(content.choices[0].value) || content.choices.some(choice => choice.value.length > TELEGRAM_LIMITS.callbackData)) return false
    const card: ApprovalCard = { id, kind: 'approval', requestId, conversationId, destination, state: 'SENDING', expiresAt }
    await channels.put(destination.channelId, 'action', card)
    const receipt = await this.ports.send({ id, conversationId, destination, content, hold: false, approval: {} })
    // Without a message id no press could be told from a forged one: this approval waits in Valley.
    const messageId = reached(receipt) && receipt.providerMessageIds.length === 1 ? receipt.providerMessageIds[0] : undefined
    await channels.put(destination.channelId, 'action', { ...card, ...(messageId ? { messageId, state: 'OPEN' } : { state: 'CLOSED' }) } satisfies ApprovalCard)
    return Boolean(messageId)
  }

  /** The host says that a request is over, whoever answered it: its buttons close. */
  private async ended(requestId: string): Promise<void> {
    await this.exclusive(requestId, async () => {
      const channels = this.ports.channels()
      for (const channelId of await channels.channels()) {
        const card = await channels.get<ApprovalCard>(channelId, 'action', recordId(requestId))
        if (card && card.state !== 'CLOSED') await this.settle(card)
      }
      this.forget(requestId)
    })
  }

  private forget(requestId: string): void {
    for (const [conversationId, handed] of this.open) if (handed.delete(requestId) && !handed.size) this.open.delete(conversationId)
  }

  /** Buttons that stayed behind when Valley ended while an approval waited. One that has not expired closes when pressed. */
  private async expire(): Promise<void> {
    const channels = this.ports.channels()
    for (const channelId of await channels.channels()) for (const card of await channels.all<ApprovalCard>(channelId, 'action')) {
      if (card.kind === 'approval' && card.state !== 'CLOSED' && card.expiresAt <= Date.now()) await this.settle(card)
    }
  }

  private async settle(card: ApprovalCard, label = t('assistant.approval.closed'), end: ApprovalEnd = card.expiresAt <= Date.now() ? 'EXPIRED' : 'ENDED'): Promise<void> {
    this.forget(card.requestId)
    await this.ports.channels().put(card.destination.channelId!, 'action', { ...card, state: 'CLOSED' } satisfies ApprovalCard)
    await this.ports.finished(card.destination.channelId!, card.id, end).catch(complain)
    if (card.messageId) await this.ports.signal(card.destination, { type: 'markup', messageId: card.messageId, choices: [{ label, value: button(card.requestId, 'done') }] }).catch(() => undefined)
  }

  /** One thing at a time for each approval: sending it, a press, its end. */
  private exclusive<T>(requestId: string, work: () => Promise<T>): Promise<T> { return runExclusive(recordId(requestId), work) }
  private wake(): void { for (const done of [...this.waiting]) done() }
}
