import { redactSecrets } from '@valley/plugin-sdk'
import type { MessageContent } from '../../contracts/channel'
import { t } from '../runtime'

/** The provider or Valley refused a message for good: it did not arrive and the reason is known. */
export class DeliveryRejected extends Error {}

/** The provider asked to wait: the message did not arrive, and the same one may be sent after `retryAfterMs`. */
export class DeliveryLimited extends DeliveryRejected {
  constructor(message: string, readonly retryAfterMs?: number) { super(message) }
}

/** The provider does not accept the connection's token: nothing can be sent until it is entered again. Its own text may repeat the token, so it is never shown. */
export class AccessRefused extends DeliveryRejected {
  constructor(channel: string) { super(t('assistant.channel.tokenRefused', { channel })) }
}

/** What a provider or the network says goes into records, Settings and the log: without the token of a connection, which for Telegram is part of every address. */
export const withoutToken = (text: string): string => redactSecrets(text
  .replace(/(?:https?:\/\/)?api\.telegram\.org\/[^\s"'<>]*/gi, 'api.telegram.org')
  .replace(/\/bot[^\s"'<>]*/g, '/bot')
  .replace(/\bEAA[A-Za-z0-9]{8,}/g, '[redacted]'))
/** The same error when its text holds no token, else one without it. */
export function errorWithoutToken(error: unknown): unknown {
  const message = messageOf(error), clean = withoutToken(message)
  return clean === message ? error : Object.assign(new Error(clean), { code: (error as { code?: unknown } | null | undefined)?.code })
}

/** The provider could not read the formatting: the same text without it may still arrive. */
export class FormattingRejected extends DeliveryRejected {}

const CONNECT = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'EHOSTDOWN'])
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

/** Nothing left this computer: no name, no route, no connection, or none free in Valley. */
class NeverLeft extends Error {}

/**
 * What Valley's network says of a request it could not make or that broke before an answer came, and only that: an answer's
 * own words can say the same and prove nothing. A connection that broke later, or a time-out, proves nothing either.
 */
export function networkError(error: unknown): unknown {
  const message = messageOf(error), code = (error as { code?: unknown } | null | undefined)?.code
  const unsent = message === 'Network connection limit exceeded' || /\bsocket disconnected before secure TLS connection was established\b/i.test(message) || /\b(?:getaddrinfo|connect) E[A-Z_]+/.test(message)
    || typeof code === 'string' && CONNECT.has(code) && !/\b(?:read|write) E[A-Z_]+/.test(message)
  return unsent ? Object.assign(new NeverLeft(withoutToken(message)), { code }) : errorWithoutToken(error)
}

/** Whether a failed request proves that nothing left this computer. Only then may a message be sent again by itself. */
export const neverLeft = (error: unknown): boolean => error instanceof NeverLeft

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
