import type { SessionSnapshot } from '../../contracts/execution'
import type { DeliveryReceipt, MessageContent, MessageDestination } from '../../contracts/channel'
import type { AiChatThread } from '../../types'
import type { ChannelStore } from '../persistence/channelStore'
import { chatStore, type ChatStore } from '../persistence/chatStore'
import { planDelivery, replyDelivery, typedDelivery } from '../../delivery'
import { questionCallback, questionShortId } from '../../questions'
import { runExclusive } from '../fileQueue'
import { ChannelActions, ChannelChoices } from './actions'
import { DeliveryRejected } from './deliveryQueue'
import { questionContent, valleyQuestion } from './questionForms'
import { answeredInValleyOnly } from '../questions'
import { t } from '../runtime'
import type { ChannelBus } from './bus'
import type { LiveReply } from './liveReply'

interface ReplyProjection {
  id: string
  conversationId: string
  destination: MessageDestination
  /** The reply's text, or the question it asks with its buttons (Telegram) or its WhatsApp form. */
  content: MessageContent
  /** The message the reply was streamed in, which it finishes. */
  replaces?: string
  state: 'READY'
}
interface ReviewProjection {
  id: string
  conversationId: string
  destination: MessageDestination
  content: Extract<MessageContent, { type: 'buttons' }>
  state: 'WAITING' | 'BOUND'
}
/** The Telegram messages of a conversation whose buttons still wait for an answer: a question, or a plan's review. */
interface OpenButtons {
  id: string
  conversationId: string
  open: Array<{ messageId: string; destination: MessageDestination; questionId?: string; plan?: { id: string; revision: number } }>
}
export interface ReplyDeliveryResult { receipts: DeliveryReceipt[]; errors: string[] }

const reached = (receipt: DeliveryReceipt | undefined): receipt is DeliveryReceipt => Boolean(receipt && ['ACCEPTED', 'DELIVERED', 'READ'].includes(receipt.state))

/** The Telegram or WhatsApp chat a conversation also shows in; undefined for a chat that lives in Valley only. */
export function channelPlace(thread: AiChatThread | undefined): MessageDestination | undefined {
  if (!thread?.channelId || !thread.chatRef || (thread.source !== 'telegram' && thread.source !== 'whatsapp')) return undefined
  return { kind: thread.source, conversationId: thread.id, channelId: thread.channelId, chatRef: thread.chatRef, ...(thread.channelChatType ? { chatType: thread.channelChatType } : {}), ...(thread.channelTopicId ? { topicId: thread.channelTopicId } : {}) }
}

/**
 * Shows a conversation in its other place, the Telegram or WhatsApp chat: what the person typed in Valley, the answer,
 * a question or a plan with its buttons, a failure. Valley shows the same conversation from its own history.
 */
export class ChannelReplyService {
  private actions: ChannelActions
  constructor(private channels: ChannelStore, private bus: Pick<ChannelBus, 'send'>, private chats: () => ChatStore = () => chatStore(), private signal?: (destination: MessageDestination, content: MessageContent) => Promise<unknown>) {
    this.actions = new ChannelActions(channels, chats)
  }

  private persist(value: ReplyProjection | ReviewProjection) {
    return this.channels.put(value.destination.channelId!, 'reply', value)
  }
  /** Sends one delivery. One the channel refuses (a closed WhatsApp window) is an error of the result, never of the turn. */
  private async send(result: ReplyDeliveryResult, input: { id: string; destination: MessageDestination; content: MessageContent; replaces?: string }): Promise<DeliveryReceipt | undefined> {
    try {
      const receipt = await this.bus.send({ ...input, conversationId: input.destination.conversationId })
      result.receipts.push(receipt)
      if (receipt.error) result.errors.push(receipt.error)
      return receipt
    } catch (error) {
      if (!(error instanceof DeliveryRejected)) throw error
      result.errors.push(error.message)
      return undefined
    }
  }

  async recover(): Promise<void> {
    await new ChannelChoices(this.channels, this.chats).recover()
  }

  /** A message the person typed in Valley, shown in the channel chat as theirs; it never comes back as an incoming one. */
  async typed(thread: AiChatThread, turn: { id: string; text: string; files?: string[] }): Promise<ReplyDeliveryResult> {
    const result: ReplyDeliveryResult = { receipts: [], errors: [] }, destination = channelPlace(thread)
    const text = [turn.text.trim(), ...(turn.files ?? []).map(name => `[${name}]`)].filter(Boolean).join('\n')
    if (destination && text) await this.send(result, { id: typedDelivery(thread.id, turn.id), destination, content: { type: 'text', text: t('assistant.channel.typedInValley', { text }) } })
    return result
  }

  async deliver(session: SessionSnapshot, live?: Pick<LiveReply, 'takeFor'>): Promise<ReplyDeliveryResult> {
    const result: ReplyDeliveryResult = { receipts: [], errors: [] }
    const thread = session.thread, destination = channelPlace(thread)
    if (!thread || !destination) return result
    const channelId = destination.channelId!
    const lastIndex = [...thread.messages].reverse().findIndex(message => message.role === 'assistant' && Boolean(message.id && message.content && !message.toolCalls?.length && (!message.error || message.failure)))
    const index = lastIndex < 0 ? -1 : thread.messages.length - 1 - lastIndex
    if (index < 0 || thread.messages.slice(index + 1).some(message => message.role === 'user')) return result
    const message = thread.messages[index], id = replyDelivery(thread.id, message.id!)
    if (message.channelDeliveryId) return result
    const buttons: OpenButtons['open'] = []
    const sent = await runExclusive(`reply:${id}`, async () => {
      let reply = await this.channels.get<ReplyProjection>(channelId, 'reply', id)
      // The message that asks the open question goes out with its answer buttons; once answered or closed it is plain text.
      const asking = message.question && thread.question?.id === message.question.id ? thread.question : undefined, fresh = !reply
      if (!reply) {
        reply = { id, conversationId: thread.id, destination, content: !asking ? { type: 'text', text: message.content } : answeredInValleyOnly(asking, thread) ? valleyQuestion(asking, t) : questionContent(asking, destination.kind as 'telegram' | 'whatsapp', t), state: 'READY' }
        const replaces = reply.content.type === 'text' ? await live?.takeFor(reply.content.text) : undefined
        if (replaces) reply.replaces = replaces
        await this.persist(reply)
      }
      const receipt = await this.send(result, { id, destination: reply.destination, content: reply.content, ...(reply.replaces ? { replaces: reply.replaces } : {}) })
      if (reached(receipt) && message.question && (asking || fresh) && reply.content.type === 'buttons' && receipt.providerMessageIds[0]) buttons.push({ messageId: receipt.providerMessageIds[0], destination: reply.destination, questionId: message.question.id })
      return receipt
    })
    const plan = thread.plan
    // The last person who wrote in a group did not ask for a plan ordered in Valley: no button there may start it.
    if (reached(sent) && plan?.status === 'review' && answeredInValleyOnly(plan, thread)) await this.send(result, { id: `${planDelivery(thread.id, plan.id, plan.revision ?? 0)}:valley`, destination, content: { type: 'text', text: t('assistant.plan.reviewInValley') } })
    else if (reached(sent) && plan?.status === 'review' && plan.revision && plan.artifactHash && plan.instructionSnapshotId && thread.channelSenderId) {
      const reviewId = planDelivery(thread.id, plan.id, plan.revision)
      await runExclusive(`reply:${reviewId}`, async () => {
        let review = await this.channels.get<ReviewProjection>(channelId, 'reply', reviewId)
        if (!review) {
          const actor = { channelId, chatRef: thread.chatRef!, senderId: thread.channelSenderId! }
          const binding = { conversationId: thread.id, planId: plan.id, revision: plan.revision!, artifactHash: plan.artifactHash!, instructionSnapshotId: plan.instructionSnapshotId! }
          const approve = await this.actions.issue({ ...binding, kind: 'plan.approve' }, actor, true)
          const refine = await this.actions.issue({ ...binding, kind: 'plan.refine' }, actor, true)
          review = { id: reviewId, conversationId: thread.id, destination, state: 'WAITING', content: { type: 'buttons', text: t('assistant.channel.reviewPlan', { revision: plan.revision! }), choices: [{ label: t('assistant.plan.implement'), value: approve }, { label: t('assistant.plan.change'), value: refine }] } }
          await this.persist(review)
        }
        const receipt = await this.send(result, { id: review.id, destination: review.destination, content: review.content })
        if (!reached(receipt) || receipt.providerMessageIds.length !== 1) return
        if (review.state === 'WAITING') {
          for (const choice of review.content.choices) await this.actions.bindMessage(channelId, choice.value, receipt.providerMessageIds[0])
          review.state = 'BOUND'; await this.persist(review)
        }
        buttons.push({ messageId: receipt.providerMessageIds[0], destination: review.destination, plan: { id: plan.id, revision: plan.revision! } })
      })
    }
    // Only Telegram can change a sent message's buttons; a late WhatsApp press is told the question was answered.
    if (buttons.length && destination.kind === 'telegram') {
      await this.waiting(thread.id, channelId, buttons)
      // The other place may have answered while the message was on its way.
      await this.settle(session)
    }
    return result
  }

  private waiting(conversationId: string, channelId: string, buttons: OpenButtons['open']): Promise<void> {
    const id = `buttons:${conversationId}`
    return runExclusive(id, async () => {
      const open = (await this.channels.get<OpenButtons>(channelId, 'reply', id))?.open ?? []
      const added = buttons.filter(button => !open.some(value => value.messageId === button.messageId))
      if (added.length) await this.channels.put<OpenButtons>(channelId, 'reply', { id, conversationId, open: [...open, ...added] })
    })
  }

  /**
   * Closes the buttons whose question or plan no longer waits, wherever it was answered: the keyboard becomes the one
   * choice made. Tried once: a press on a keyboard that could not be changed is still answered "Already answered".
   */
  async settle(session: SessionSnapshot): Promise<void> {
    const known = session.thread, channelId = known?.channelId
    if (!known || !channelId || known.source !== 'telegram') return
    const id = `buttons:${known.id}`
    let plan = known.plan
    const closed = await runExclusive(id, async () => {
      const record = await this.channels.get<OpenButtons>(channelId, 'reply', id)
      if (!record?.open.length) return []
      const thread = session.thread ?? known
      plan = thread.plan
      const waits = (button: OpenButtons['open'][number]) => button.plan ? plan?.id === button.plan.id && plan.revision === button.plan.revision && plan.status === 'review' : thread.question?.id === button.questionId
      const done = record.open.filter(button => !waits(button))
      if (done.length) await this.channels.put<OpenButtons>(channelId, 'reply', { ...record, open: record.open.filter(waits) })
      return done
    })
    for (const button of closed) {
      let label = t('assistant.question.closed')
      if (button.plan) {
        if (plan?.id === button.plan.id && plan.revision === button.plan.revision) label = `✓ ${t(plan.status === 'approved' ? 'assistant.plan.implement' : 'assistant.plan.change')}`
      } else {
        const question = (await this.chats().log(known.id)).questions.get(button.questionId!)
        const answer = question?.answer, given = answer && [...(answer.option !== undefined ? question!.options[answer.option].label : answer.text.trim())]
        if (given) label = `✓ ${given.length > 60 ? `${given.slice(0, 59).join('')}…` : given.join('')}`
      }
      await this.signal?.(button.destination, { type: 'markup', messageId: button.messageId, choices: [{ label, value: questionCallback(questionShortId(button.questionId ?? button.plan!.id), 'done') }] }).catch(() => undefined)
    }
  }
}
