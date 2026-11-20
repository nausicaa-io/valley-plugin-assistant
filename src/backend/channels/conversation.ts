import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

/** The conversation of one Telegram or WhatsApp chat (and forum topic) on one connection: known before its first message is saved. */
export function channelConversationId(channelId: string, chatRef: string, topicId?: string): string {
  return `channel-${bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([channelId, chatRef, topicId ?? ''])))).slice(0, 48)}`
}
