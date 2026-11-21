import type { AiChatThread } from '../types'
import { questionShortId, type MessageQuestion, type OpenQuestion, type QuestionAnswer, type QuestionSpec, type QuestionSurface } from '../questions'

/** How long a question waits for its answer; a press or a typed reply after that starts an ordinary turn. */
export const QUESTION_TTL_MS = 24 * 60 * 60 * 1000

/**
 * A question the model asked with `ask_user`, kept in its chat's `events.jsonl` (`question/asked`, then
 * `question/answered` or `question/closed`); `run.json` holds the open one. It is answered only by its recipient: the
 * app's user for an app chat, the sender the turn came from for a Telegram or WhatsApp chat.
 */
export interface Question extends OpenQuestion {
  conversationId: string
  /** `local` for the app, else the channel connection id. */
  connectionId: string
  recipientId: string
  expiresAt: number
  state: 'OPEN' | 'ANSWERED' | 'CLOSED'
  answer?: QuestionAnswer
  /** Why an open question stopped waiting: a newer turn started, its time ran out or the chat was cleared. */
  closed?: 'superseded' | 'expired' | 'cleared'
}

export function newQuestion(spec: QuestionSpec, thread: Pick<AiChatThread, 'id' | 'channelId' | 'channelSenderId'>, now = Date.now()): Question {
  const id = crypto.randomUUID()
  return { ...spec, id, short: questionShortId(id), messageId: `question:${id}`, askedAt: now, conversationId: thread.id, connectionId: thread.channelId ?? 'local', recipientId: thread.channelSenderId ?? 'local-user', expiresAt: now + QUESTION_TTL_MS, state: 'OPEN' }
}

export const openOf = (question: Question): OpenQuestion => ({ id: question.id, short: question.short, messageId: question.messageId, askedAt: question.askedAt, question: question.question, ...(question.header ? { header: question.header } : {}), options: question.options, ...(question.recommended !== undefined ? { recommended: question.recommended } : {}), allowOther: question.allowOther })
export const messageQuestionOf = (question: OpenQuestion): MessageQuestion => ({ id: question.id, ...(question.header ? { header: question.header } : {}), options: question.options, ...(question.recommended !== undefined ? { recommended: question.recommended } : {}), allowOther: question.allowOther })

export const surfaceOfThread = (thread: Pick<AiChatThread, 'source'>): QuestionSurface => thread.source === 'telegram' || thread.source === 'whatsapp' ? thread.source : 'app'

/** What the model is told about the answer, before the user's own words. */
export function answerContext(question: Pick<Question, 'question' | 'options'>, option: number | undefined): string {
  return `[Answer to your question "${question.question.slice(0, 500)}": ${option !== undefined && question.options[option] ? `the user chose "${question.options[option].label}"` : 'the user typed their own answer instead of a choice'}]`
}
