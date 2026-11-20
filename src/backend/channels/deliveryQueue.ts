import type { DeliveryReceipt, MessageContent, MessageDestination } from '../../contracts/channel'
import type { ChannelStore } from '../persistence/channelStore'
import { runExclusive } from '../fileQueue'

export interface OutboundDelivery extends DeliveryReceipt {
  destination: MessageDestination
  content: MessageContent
  requestContent?: MessageContent
  triggeringCallId?: string
  parts?: Array<DeliveryReceipt & { content: MessageContent }>
}
/** Deliveries go through a Telegram or WhatsApp connection; its records are kept in that connection's log. */
export function channelOf(destination: MessageDestination): string {
  if (!destination.channelId) throw new DeliveryRejected('This conversation has no channel connection')
  return destination.channelId
}
export class DeliveryRejected extends Error {
  constructor(message: string, readonly retryAfterMs?: number) { super(message) }
}

export class DeliveryQueue {
  constructor(private channels: ChannelStore) {}

  /** A send cut short by a stop has no provider receipt: its outcome is unknown and it is never retried automatically. */
  async recover(): Promise<void> {
    for (const channelId of await this.channels.channels()) for (const delivery of await this.channels.all<OutboundDelivery>(channelId, 'delivery')) {
      if (delivery.state !== 'DISPATCHING') continue
      delivery.state = 'UNKNOWN'; delivery.error = 'The app stopped before a provider receipt was saved. Do not retry automatically.'
      for (const part of delivery.parts ?? []) if (part.state === 'DISPATCHING') { part.state = 'UNKNOWN'; part.error = delivery.error }
      await this.persist(delivery)
    }
  }

  get(channelId: string, id: string): Promise<OutboundDelivery | null> { return this.channels.get<OutboundDelivery>(channelId, 'delivery', id) }

  private persist(delivery: OutboundDelivery) {
    return this.channels.put(channelOf(delivery.destination), 'delivery', { ...delivery, conversationId: delivery.destination.conversationId })
  }

  async send(input: { id: string; destination: MessageDestination; content: MessageContent; triggeringCallId?: string }, dispatch: () => Promise<string[]>): Promise<OutboundDelivery> {
    return this.sendParts(input, [input.content], () => dispatch())
  }

  async sendParts(input: { id: string; destination: MessageDestination; content: MessageContent; requestContent?: MessageContent; triggeringCallId?: string }, contents: MessageContent[], dispatch: (content: MessageContent) => Promise<string[]>, retryFailed = false): Promise<OutboundDelivery> {
    return runExclusive(`delivery:${input.id}`, async () => {
      const existing = await this.get(channelOf(input.destination), input.id)
      if (existing) {
        if (JSON.stringify(existing.destination) !== JSON.stringify(input.destination) || JSON.stringify(existing.content) !== JSON.stringify(input.content)) throw new Error('Delivery identity conflicts with an existing message')
        const pending = existing.state !== 'FAILED' && existing.parts?.some(part => part.state === 'PENDING')
        if ((!retryFailed && !pending) || !existing.parts || existing.parts.some(part => part.state === 'UNKNOWN' || part.state === 'DISPATCHING')) return existing
      }
      const delivery: OutboundDelivery = existing ?? { ...input, state: 'PENDING', providerMessageIds: [], parts: contents.map((content, index) => ({ id: `${input.id}:${index}`, content, state: 'PENDING', providerMessageIds: [] })) }
      await this.persist(delivery)
      for (const part of delivery.parts ?? []) {
        if (['ACCEPTED', 'DELIVERED', 'READ'].includes(part.state)) continue
        if (!['PENDING', 'FAILED'].includes(part.state)) break
        part.state = 'DISPATCHING'; part.error = undefined; delivery.state = 'DISPATCHING'; delivery.error = undefined
        await this.persist(delivery)
        try { part.providerMessageIds = await dispatch(part.content); part.state = 'ACCEPTED' }
        catch (error) { part.state = error instanceof DeliveryRejected ? 'FAILED' : 'UNKNOWN'; part.error = String(error) }
        delivery.providerMessageIds = (delivery.parts ?? []).flatMap(part => part.providerMessageIds)
        delivery.state = part.state; delivery.error = part.error
        await this.persist(delivery)
        if (part.state === 'FAILED' || part.state === 'UNKNOWN') break
      }
      if (delivery.parts?.every(part => ['ACCEPTED', 'DELIVERED', 'READ'].includes(part.state))) delivery.state = 'ACCEPTED'
      await this.persist(delivery)
      return delivery
    })
  }

  async providerReceipt(channelId: string, providerMessageId: string, state: 'DELIVERED' | 'READ' | 'FAILED', error?: string): Promise<void> {
    for (const delivery of await this.channels.all<OutboundDelivery>(channelId, 'delivery')) {
      if (!delivery.providerMessageIds.includes(providerMessageId)) continue
      await runExclusive(`delivery:${delivery.id}`, async () => {
        const current = await this.get(channelId, delivery.id)
        if (!current) return
        const part = current.parts?.find(value => value.providerMessageIds.includes(providerMessageId))
        if (part && part.state !== 'READ' && !(part.state === 'DELIVERED' && state === 'FAILED')) { part.state = state; part.error = error }
        if (current.parts?.every(value => value.state === 'READ')) { current.state = 'READ'; current.error = undefined }
        else if (current.parts?.every(value => ['DELIVERED', 'READ'].includes(value.state))) { current.state = 'DELIVERED'; current.error = undefined }
        else if (current.parts?.some(value => value.state === 'FAILED')) { current.state = 'FAILED'; current.error = current.parts.find(value => value.state === 'FAILED')?.error }
        await this.persist(current)
      })
    }
  }
}
