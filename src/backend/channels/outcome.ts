import type { MessageContent } from '../../contracts/channel'

/** The provider or Valley refused a message for good: it did not arrive and the reason is known. */
export class DeliveryRejected extends Error {}

/** The provider asked to wait: the message did not arrive, and the same one may be sent after `retryAfterMs`. */
export class DeliveryLimited extends DeliveryRejected {
  constructor(message: string, readonly retryAfterMs?: number) { super(message) }
}

/** The provider does not accept the connection's token: nothing can be sent until it is entered again. */
export class AccessRefused extends DeliveryRejected {}

/** The provider could not read the formatting: the same text without it may still arrive. */
export class FormattingRejected extends DeliveryRejected {}

const CONNECT = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'EHOSTDOWN'])
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

/**
 * Whether a failed request proves that nothing left this computer: no name, no route, no connection. Only then may a
 * message be sent again by itself. A connection that broke later, or a time-out, proves nothing: the message may have arrived.
 */
export function neverLeft(error: unknown): boolean {
  if (error instanceof DeliveryRejected) return false
  const message = messageOf(error), code = (error as { code?: unknown } | null | undefined)?.code
  return /\bsocket disconnected before secure TLS connection was established\b/i.test(message) || /\b(?:getaddrinfo|connect) E[A-Z_]+/.test(message) || typeof code === 'string' && CONNECT.has(code)
}

/** A refusal of Valley's own network rules: nothing left, and waiting would not change it. */
export function refusedByValley(error: unknown): boolean {
  return (error as { code?: unknown } | null | undefined)?.code === 'HOME_NETWORK_OFF' || /^(?:Plugin network access is disabled|Endpoint address is not allowed|Credential is not authorized)/.test(messageOf(error))
}

const unhtml = (html: string): string => html
  .replace(/<a href="([^"]*)">([\s\S]*?)<\/a>/g, '$2 ($1)').replace(/<\/?(?:b|i|s|code|pre)>/g, '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')

/** The same content without formatting. `format: 'plain'` tells the adapter to send the text as it is. */
export function withoutFormatting(content: MessageContent): MessageContent {
  if (content.type === 'text') return { ...content, text: content.format === 'telegramHtml' ? unhtml(content.text) : content.text, format: 'plain' }
  if (content.type === 'attachment') return { ...content, ...(content.caption ? { caption: unhtml(content.caption) } : {}), format: 'plain' }
  if (content.type === 'buttons' || content.type === 'keyboard') return { ...content, format: 'plain' }
  return content
}
