import type { DeliveryState } from './contracts/channel'

/** How an approval in Telegram ended. ENDED: it was answered in Valley or withdrawn; the host does not say which. */
export type ApprovalEnd = 'ALLOWED' | 'DISALLOWED' | 'EXPIRED' | 'ENDED'
/** On the message of an approval; without an end it still waits, or never arrived. */
export interface ApprovalMark { end?: ApprovalEnd }

/** What Valley shows of one message on its way to Telegram or WhatsApp: its state, never its text. */
export interface DeliveryView {
  id: string
  conversationId: string
  state: DeliveryState
  error?: string
  /** When a waiting message is tried again. */
  dueAt?: number
  /** It asked for a permission. Its buttons and its text are not part of this view: Valley's own window answers there. */
  approval?: ApprovalMark
}

/** The delivery record of a message of the conversation; each name is made where the message is sent (`channels/replies.ts`). */
export function deliveryOf(conversationId: string, message: { id?: string; role: string; channelDeliveryId?: string }): string | undefined {
  if (message.channelDeliveryId) return message.channelDeliveryId
  if (!message.id) return undefined
  return message.role === 'user' ? typedDelivery(conversationId, message.id) : replyDelivery(conversationId, message.id)
}
export const replyDelivery = (conversationId: string, messageId: string): string => `reply:${conversationId}:${messageId}`
export const typedDelivery = (conversationId: string, turnId: string): string => `typed:${conversationId}:${turnId}`
export const planDelivery = (conversationId: string, planId: string, revision: number): string => `plan-review:${conversationId}:${planId}:${revision}`
/** A file or message the model sent with `channel_send`. */
export const toolDelivery = (runId: string, key: string): string => `tool:${runId}:${key}`
/** What `channel_send` reports of a file it sent, so the conversation can show it. */
export interface SentFile { path: string; fileName: string; mime: string; kind: 'image' | 'pdf' | 'audio' | 'file' }

/** The person may send it again: it was refused, or nobody knows whether it arrived. */
export const mayResend = (state: DeliveryState): boolean => state === 'FAILED' || state === 'UNKNOWN'
