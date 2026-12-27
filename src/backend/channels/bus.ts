import type { PluginBackendOperationContext } from '@valley/plugin-sdk'
type OwnerApi = PluginBackendOperationContext['api']
import path from 'path-browserify'
import type { MessageContent, MessageDestination } from '../../contracts/channel'
import { conversationAttachmentMetadata } from '../attachments'
import type { ChannelStore, InboundReceipt } from '../persistence/channelStore'
import { DeliveryQueue, channelOf, type OutboundDelivery, type Resend } from './deliveryQueue'
import { DeliveryLimited, DeliveryRejected, FormattingRejected } from './outcome'
import { validateContent, resolveMedia } from './capabilities'
import { formatChannelParts } from './formatting'
import { channelManager } from './manager'
import { APPROVAL_MESSAGE, isApprovalMessage } from './approvalRoute'
import type { ApprovalMark } from '../../delivery'
import { REALM_ROOT, backendApi, t } from '../runtime'
import { effectiveSettings } from '../configuration/settings'
import { probeLocalSticker, trustedProviderReference, type ChannelDispatchAttachment } from './mediaProbe'

/** A message that waited longer than this is not sent by itself any more. */
const HELD_MS = 24 * 60 * 60 * 1000

interface Prepared { content: MessageContent; parts: MessageContent[]; dispatch(part: MessageContent): Promise<string[]> }

export class ChannelBus {
  readonly deliveries: DeliveryQueue
  constructor(readonly store: ChannelStore, private local: (destination: MessageDestination, content: MessageContent) => Promise<string[]>, private api: OwnerApi = backendApi()) {
    this.deliveries = new DeliveryQueue(store, async delivery => {
      // An answer to yesterday's question can surprise or mislead: from here on the person decides.
      if (Date.now() - (delivery.resentAt ?? delivery.createdAt ?? 0) > HELD_MS) throw new DeliveryRejected(t('assistant.channel.waitedTooLong'))
      return finishing((await this.prepare(delivery.destination, delivery.requestContent ?? delivery.content)).dispatch, delivery)
    })
  }
  async send(input: { id: string; conversationId: string; destination: MessageDestination; content: MessageContent; triggeringCallId?: string; hold?: false; replaces?: string; approval?: ApprovalMark }, resend?: Resend | boolean) {
    if (input.replaces && await isApprovalMessage(this.store, input.destination, input.replaces)) input = { ...input, replaces: undefined }
    const { destination } = input, again = resend === true ? 'refused' : resend || undefined
    if (destination.conversationId !== input.conversationId) throw new DeliveryRejected('Messaging is limited to the current conversation')
    const previous = await this.deliveries.get(channelOf(destination), input.id)
    if (previous) {
      if (JSON.stringify(previous.destination) !== JSON.stringify(destination) || JSON.stringify(previous.requestContent ?? previous.content) !== JSON.stringify(input.content)) throw new DeliveryRejected('Delivery identity conflicts with an existing message')
      const unfinished = previous.parts?.some(part => part.state === 'PENDING') && !previous.parts.some(part => ['UNKNOWN', 'DISPATCHING', 'FAILED'].includes(part.state))
      if (!unfinished && !(again && previous.state === 'FAILED') && !(again === 'unknown' && previous.state === 'UNKNOWN')) return previous
    }
    let prepared: Prepared
    try { prepared = await this.prepare(destination, input.content) } catch (error) {
      // A tool gets the reason itself and may correct its call under the same id; everything else shows it at the message.
      if (error instanceof DeliveryRejected && !input.id.startsWith('tool:')) await this.deliveries.refuse(input, error.message)
      throw error
    }
    // A record keeps the content it was first sent with: the same request is formatted the same way.
    return this.deliveries.sendParts({ ...input, content: previous?.content ?? prepared.content, requestContent: input.content }, prepared.parts, finishing(prepared.dispatch, previous ?? input), again)
  }

  /** Everything that decides whether a message may go out and how it looks, before anything is sent. */
  private async prepare(destination: MessageDestination, request: MessageContent): Promise<Prepared> {
    let content = request
    if ((content.type === 'edit' || content.type === 'delete') && await isApprovalMessage(this.store, destination, content.messageId)) throw new DeliveryRejected(APPROVAL_MESSAGE)
    if (destination.kind === 'whatsapp' && !['template', 'read'].includes(content.type)) {
      if (!await replyWindowOpen(this.store, destination)) throw new DeliveryRejected(t('assistant.channel.windowClosed'))
    }
    let attachment: ChannelDispatchAttachment | undefined
    if (content.type === 'attachment') {
      if (!content.attachmentId) throw new DeliveryRejected('Import the file and provide its attachment reference before sending')
      const found = await conversationAttachmentMetadata(content.attachmentId, destination.conversationId, this.api)
      const media = resolveMedia(content, found.attachment.mime)
      const providerReference = await trustedProviderReference(this.store, destination, content.attachmentId, media)
      attachment = { path: path.join(REALM_ROOT, found.attachment.path), fileName: found.attachment.fileName, mime: found.attachment.mime, ...(providerReference ? { providerReference } : {}) }
      if (media === 'sticker') {
        const metadata = providerReference?.metadata ?? await probeLocalSticker(found.attachment.path, found.attachment.mime, this.api)
        if (destination.kind === 'telegram' && found.attachment.mime === 'image/webp' && metadata.animated) throw new DeliveryRejected('Telegram does not accept animated WebP as a sticker. Preserve the original; no conversion was performed.')
        content = { ...content, metadata }
      }
      const limit = (await effectiveSettings(REALM_ROOT, this.api)).importMaxBytes
      for (const part of formatChannelParts(content, destination.kind)) validateContent(destination, part, part.type === 'attachment' ? { mime: found.attachment.mime, bytes: found.bytes } : undefined, limit)
    }
    const parts = formatChannelParts(content, destination.kind)
    if (!parts.length) throw new DeliveryRejected('Message is empty after channel formatting')
    for (const part of parts) validateContent(destination, part)
    return { content, parts, dispatch: part => destination.kind === 'chat' ? this.local(destination, part) : channelManager.dispatch(destination, part, attachment, this.api) }
  }

  /**
   * A person sends a message again: one that was refused, or one that may have arrived when they say so (`unknown`).
   * Its saved content is used, so nothing else can go out under this name.
   */
  async retry(channelId: string, id: string, conversationId: string, again: Resend = 'refused'): Promise<OutboundDelivery> {
    const delivery = await this.deliveries.get(channelId, id)
    if (!delivery || delivery.destination.conversationId !== conversationId) throw new DeliveryRejected('Delivery is unavailable to this conversation')
    if (delivery.hold === false) throw new DeliveryRejected('This message only counted when it was sent')
    if (delivery.state !== 'FAILED' &&!(delivery.state === 'UNKNOWN' && again === 'unknown')) throw new DeliveryRejected('Only a confirmed failed delivery may be retried; unknown outcomes require reconciliation')
    return this.send({ id, conversationId, destination: delivery.destination, content: delivery.requestContent ?? delivery.content, triggeringCallId: delivery.triggeringCallId }, again)
  }
}

/** Puts the first part into the message the answer was streamed in; one that cannot be changed any more gets a new message. */
function finishing(dispatch: Prepared['dispatch'], delivery: Pick<OutboundDelivery, 'replaces' | 'parts'>): Prepared['dispatch'] {
  let messageId = ['ACCEPTED', 'DELIVERED', 'READ'].includes(delivery.parts?.[0]?.state ?? '') ? undefined : delivery.replaces
  return async part => {
    const id = messageId
    if (!id || part.type !== 'text') return dispatch(part)
    try { await dispatch({ type: 'edit', messageId: id, text: part.text, ...(part.format ? { format: part.format } : {}) }) } catch (error) {
      if (!(error instanceof DeliveryRejected) || error instanceof DeliveryLimited || error instanceof FormattingRejected) throw error
      messageId = undefined
      return dispatch(part)
    }
    messageId = undefined
    return [id]
  }
}

/** WhatsApp lets a business reply freely only within 24 hours of the person's last message. */
export async function replyWindowOpen(store: ChannelStore, destination: MessageDestination): Promise<boolean> {
  if (destination.kind !== 'whatsapp') return true
  const receipts = destination.channelId ? await store.all<InboundReceipt>(destination.channelId, 'receipt') : []
  return receipts.some(receipt => receipt.conversationId === destination.conversationId && receipt.receivedAt > Date.now() - 24 * 60 * 60 * 1000)
}
