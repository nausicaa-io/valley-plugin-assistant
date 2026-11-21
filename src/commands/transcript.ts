import type { AiChatThread, AiMessage } from '../types'

/** Names of the two speakers in a transcript; the caller passes them in the user's language. */
export interface TranscriptLabels { user: string; assistant: string }

/** The messages a transcript keeps: what the user wrote and what the assistant answered, without tool traffic or failures. */
export const transcriptMessages = (messages: readonly AiMessage[]): AiMessage[] => messages.filter(message =>
  (message.role === 'user' || message.role === 'assistant') && !message.error && (message.displayContent ?? message.content).trim() !== '' && !(message.role === 'assistant' && message.toolCalls?.length && !message.content.trim()))

/**
 * The conversation as Markdown (`/copy`, `/export`): the title, then each message under its speaker. A user's message is
 * shown as typed (a skill's instructions the model received stay out), attachments by name.
 */
export function conversationMarkdown(thread: Pick<AiChatThread, 'title' | 'messages'>, labels: TranscriptLabels): string {
  const parts = [`# ${thread.title.trim() || 'Chat'}`]
  for (const message of transcriptMessages(thread.messages)) {
    const text = (message.role === 'user' ? message.displayContent ?? message.content : message.content).trim()
    const files = message.attachmentFiles?.length ? `\n\n${message.attachmentFiles.map(file => `- ${file.fileName}`).join('\n')}` : ''
    parts.push(`## ${message.role === 'user' ? labels.user : labels.assistant}\n\n${text}${files}`)
  }
  return `${parts.join('\n\n')}\n`
}

/** A file name for an exported conversation: the title without characters a file name cannot hold, at most 80 characters. */
export const exportFileName = (title: string): string => `${[...(title.replace(/[\\/:*?"<>|#^[\]\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim() || 'Chat')].slice(0, 80).join('').trim()}.md`
