import type { SessionSnapshot } from '../../contracts/execution'
import type { DeliveryReceipt, MessageContent, MessageDestination } from '../../contracts/channel'
import type { ChannelStore } from '../persistence/channelStore'
import { chatStore, type ChatStore } from '../persistence/chatStore'
import { runExclusive } from '../fileQueue'
import { ChannelActions, ChannelChoices, sendChannelChoices } from './actions'
import type { Question } from './questionManager'
import type { ChannelBus } from './bus'

interface ReplyProjection {
  id: string
  conversationId: string
  destination: MessageDestination
  text: string
  state: 'READY'
}
interface ReviewProjection {
  id: string
  conversationId: string
  destination: MessageDestination
  content: Extract<MessageContent, { type: 'buttons' }>
  state: 'WAITING' | 'BOUND'
}
export interface ReplyDeliveryResult { receipts: DeliveryReceipt[]; errors: string[] }

export class ChannelReplyService {
  private actions: ChannelActions
  constructor(private channels: ChannelStore, private bus: Pick<ChannelBus, 'send'>, private chats: () => ChatStore = () => chatStore()) {
    this.actions = new ChannelActions(channels, chats)
  }

  private persist(value: ReplyProjection | ReviewProjection) {
    return this.channels.put(value.destination.channelId!, 'reply', value)
  }

  async recover(): Promise<void> {
    await new ChannelChoices(this.channels, this.chats).recover()
  }

  async deliver(session: SessionSnapshot): Promise<ReplyDeliveryResult> {
    const result: ReplyDeliveryResult = { receipts: [], errors: [] }
    const thread = session.thread
    if (!thread?.channelId || !thread.chatRef || !['telegram', 'whatsapp'].includes(thread.source ?? '')) return result
    const lastIndex = [...thread.messages].reverse().findIndex(message => message.role === 'assistant' && Boolean(message.id && message.content && !message.toolCalls?.length && (!message.error || message.failure)))
    const index = lastIndex < 0 ? -1 : thread.messages.length - 1 - lastIndex
    if (index < 0 || thread.messages.slice(index + 1).some(message => message.role === 'user')) return result
    const message = thread.messages[index], id = `reply:${thread.id}:${message.id}`
    if (message.channelDeliveryId) return result
    const destination: MessageDestination = { kind: thread.source!, conversationId: thread.id, channelId: thread.channelId, chatRef: thread.chatRef, ...(thread.channelChatType ? { chatType: thread.channelChatType } : {}), ...(thread.channelTopicId ? { topicId: thread.channelTopicId } : {}) }
    await runExclusive(`reply:${id}`, async () => {
      let reply = await this.channels.get<ReplyProjection>(thread.channelId!, 'reply', id)
      if (!reply) {
        reply = { id, conversationId: thread.id, destination, text: message.content, state: 'READY' }
        await this.persist(reply)
      }
      const text = await this.bus.send({ id, conversationId: thread.id, destination: reply.destination, content: { type: 'text', text: reply.text } })
      result.receipts.push(text)
      if (text.error) result.errors.push(text.error)
      if (!['ACCEPTED', 'DELIVERED', 'READ'].includes(text.state)) return
    })
    if (thread.question && thread.channelSenderId && result.receipts.some(receipt => receipt.id === id && ['ACCEPTED', 'DELIVERED', 'READ'].includes(receipt.state))) {
      const question: Question | undefined = (await this.chats().log(thread.id)).questions.get(thread.question.id)
      if (question?.state === 'OPEN' && question.choices.length && question.choices.length <= (destination.kind === 'whatsapp' ? 10 : 20)) {
        const receipt = await sendChannelChoices(this.channels, this.bus, { id: `question:${question.id}`, destination, senderId: question.recipientId, text: 'Choose your answer:', choices: question.choices, questionId: question.id }, this.chats)
        result.receipts.push(receipt)
        if (receipt.error) result.errors.push(receipt.error)
      }
    }
    const plan = thread.plan
    if (result.receipts.some(receipt => receipt.id === id && ['ACCEPTED', 'DELIVERED', 'READ'].includes(receipt.state)) && plan?.status === 'review' && plan.revision && plan.artifactHash && plan.instructionSnapshotId && thread.channelSenderId) {
      const reviewId = `plan-review:${thread.id}:${plan.id}:${plan.revision}`
      await runExclusive(`reply:${reviewId}`, async () => {
        let review = await this.channels.get<ReviewProjection>(thread.channelId!, 'reply', reviewId)
        if (!review) {
          const actor = { channelId: thread.channelId!, chatRef: thread.chatRef!, senderId: thread.channelSenderId! }
          const binding = { conversationId: thread.id, planId: plan.id, revision: plan.revision!, artifactHash: plan.artifactHash!, instructionSnapshotId: plan.instructionSnapshotId! }
          const approve = await this.actions.issue({ ...binding, kind: 'plan.approve' }, actor, true)
          const refine = await this.actions.issue({ ...binding, kind: 'plan.refine' }, actor, true)
          review = { id: reviewId, conversationId: thread.id, destination, state: 'WAITING', content: { type: 'buttons', text: `Review plan revision ${plan.revision}.`, choices: [{ label: 'Yes, implement it', value: approve }, { label: 'Refine plan', value: refine }] } }
          await this.persist(review)
        }
        const receipt = await this.bus.send({ id: review.id, conversationId: thread.id, destination: review.destination, content: review.content })
        result.receipts.push(receipt)
        if (receipt.error) result.errors.push(receipt.error)
        if (review.state === 'WAITING' && ['ACCEPTED', 'DELIVERED', 'READ'].includes(receipt.state) && receipt.providerMessageIds.length === 1) {
          for (const choice of review.content.choices) await this.actions.bindMessage(thread.channelId!, choice.value, receipt.providerMessageIds[0])
          review.state = 'BOUND'; await this.persist(review)
        }
      })
    }
    return result
  }
}
