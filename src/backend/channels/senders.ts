/**
 * The one gate for who may reach the assistant through a Telegram or WhatsApp connection (21 Nov). The connection's
 * allow-list names chats and people: a message is accepted only when its chat is listed and its sender is that private
 * chat's own person or is listed by id. In a listed group, members who are not listed reach nothing: no model turn, no
 * command, no button. A message without a sender is never accepted. Both adapters drop everything else before it is
 * stored, and the manager checks again against the current configuration before the message reaches a conversation.
 */
export function acceptsSender(message: { chatRef: string; senderId?: string; chatType?: string }, allowFrom: readonly string[]): boolean {
  const allowed = new Set(allowFrom.map(entry => entry.trim()).filter(Boolean))
  const chat = message.chatRef.trim(), sender = message.senderId?.trim()
  if (!chat || !allowed.has(chat) || !sender) return false
  if (message.chatType === 'private' && sender === chat) return true
  return allowed.has(sender)
}
