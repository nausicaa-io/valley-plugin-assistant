import type { DeliveryView } from '../../delivery'
import type { SessionSnapshot } from '../../contracts/execution'
import type { AiChatThread } from '../../types'
import type { MessageContent } from '../../contracts/channel'
import { ChannelChoices } from './actions'
import type { ChannelBus } from './bus'
import { arrived, type OutboundDelivery } from './deliveryQueue'
import type { ChannelReplyService } from './replies'

export const deliveryView = (delivery: OutboundDelivery): DeliveryView => ({
  id: delivery.id, conversationId: delivery.destination.conversationId, state: delivery.state,
  ...(delivery.error ? { error: delivery.error.replace(/^(?:Error: )+/, '') } : {}), ...(delivery.dueAt ? { dueAt: delivery.dueAt } : {}), ...(delivery.approval ? { approval: delivery.approval } : {})
})

/** The one-time handles of a message's buttons: a press counts only once they know the message that carries them. */
function choiceHandles(content: MessageContent): string[] {
  const values = content.type === 'buttons' ? content.choices.map(choice => choice.value)
    : content.type === 'list' ? content.sections.flatMap(section => section.rows.map(row => row.id))
      : content.type === 'keyboard' ? content.rows.flat().flatMap(button => 'value' in button ? [button.value] : []) : []
  return values.filter(value => value.startsWith('choice:'))
}

interface Deliveries {
  bus: ChannelBus
  replies: Pick<ChannelReplyService, 'deliver'>
  chat(conversationId: string): Promise<AiChatThread | null>
  session(conversationId: string): Promise<SessionSnapshot | null>
  emit(view: DeliveryView): void
}

/** The states of a conversation's messages in its Telegram or WhatsApp chat, and the person's "Send again". */
export function conversationDeliveries({ bus, replies, chat, session, emit }: Deliveries) {
  // An answer that had to wait gets its buttons, and a plan its review, once it is there: the turn that sent it is long over.
  const finish = async (delivery: OutboundDelivery): Promise<void> => {
    if (delivery.providerMessageIds.length === 1) for (const id of choiceHandles(delivery.content)) await new ChannelChoices(bus.store).bind(delivery.destination.channelId!, id, delivery.providerMessageIds[0]).catch(() => undefined)
    if (!/^(?:reply|plan-review):/.test(delivery.id)) return
    const current = await session(delivery.destination.conversationId)
    if (current && ['IDLE', 'AWAITING_QUESTION'].includes(current.state)) await replies.deliver(current)
  }
  const channelOf = async (conversationId: string): Promise<string | undefined> => (await chat(conversationId))?.channelId
  const off = [
    bus.deliveries.onChange(delivery => emit(deliveryView(delivery))),
    bus.deliveries.onArrived(delivery => { void finish(delivery).catch(() => undefined) })
  ]
  return {
    async list(conversationId: string): Promise<DeliveryView[]> {
      const channelId = await channelOf(conversationId)
      if (!channelId) return []
      return (await bus.store.all<OutboundDelivery>(channelId, 'delivery')).filter(delivery => delivery.destination.conversationId === conversationId).map(deliveryView)
    },
    /** Sends the stored message once more. The person decides this for a message that may have arrived too; nothing else ever does. */
    async resend(conversationId: string, id: string): Promise<DeliveryView> {
      const channelId = await channelOf(conversationId)
      if (!channelId) throw new Error('This chat has no channel destination')
      const delivery = await bus.retry(channelId, id, conversationId, 'unknown')
      if (arrived(delivery)) await finish(delivery).catch(() => undefined)
      return deliveryView(delivery)
    },
    dispose() { for (const dispose of off) dispose() }
  }
}
