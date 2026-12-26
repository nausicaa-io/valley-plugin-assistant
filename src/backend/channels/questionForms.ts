import type { MessageContent } from '../../contracts/channel'
import { displayOrder, questionCallback, type OpenQuestion } from '../../questions'
import { WHATSAPP_LIMITS } from './capabilities'

type Translate = (key: string, values?: Record<string, string | number>) => string
/** The forms a question takes on WhatsApp, most direct first; a question that does not fit one takes the next. */
export type WhatsAppQuestionForm = 'buttons' | 'list' | 'text'

const fits = (text: string, max: number) => text.length <= max
const option = (question: OpenQuestion, index: number) => question.options[index]

/** The question's text with its descriptions, for forms whose buttons cannot carry one. */
function bodyWithDescriptions(question: OpenQuestion, text: Translate): string {
  const lines = displayOrder(question).flatMap(index => option(question, index).description ? [`• ${option(question, index).label}: ${option(question, index).description}`] : [])
  return [question.question, lines.join('\n'), question.allowOther ? text('assistant.question.orType') : ''].filter(Boolean).join('\n\n')
}

/**
 * Telegram: the question as one message with an inline keyboard, one option per row in the shown order (the recommended
 * one first, with its suffix), each button carrying `q:<short id>:<option>`. The header leads the text in bold.
 */
export function telegramQuestion(question: OpenQuestion, text: Translate): Extract<MessageContent, { type: 'buttons' }> {
  const suffix = ` (${text('assistant.question.recommendedSuffix')})`
  return {
    type: 'buttons',
    text: [question.header ? `**${question.header}**` : '', bodyWithDescriptions(question, text)].filter(Boolean).join('\n\n'),
    choices: displayOrder(question).map(index => ({ label: `${option(question, index).label}${index === question.recommended ? suffix : ''}`, value: questionCallback(question.short, index) }))
  }
}

/**
 * WhatsApp: up to three options become reply buttons, up to ten a list message, anything else numbered text ("Reply 1-n");
 * a label, description, header or body over a form's limit (`WHATSAPP_LIMITS`) moves the question to the next form, so
 * nothing is ever cut. The recommended option is first: "(recommended)" after its label where that still fits, else on
 * its description line in a list.
 */
export function whatsappQuestion(question: OpenQuestion, text: Translate): { form: WhatsAppQuestionForm; content: MessageContent } {
  const order = displayOrder(question), recommended = text('assistant.question.recommendedSuffix'), suffix = ` (${recommended})`
  const header = question.header
  const B = WHATSAPP_LIMITS.buttons
  const buttonBody = bodyWithDescriptions(question, text)
  const buttons = order.map(index => ({ label: `${option(question, index).label}${index === question.recommended ? suffix : ''}`, value: questionCallback(question.short, index) }))
  if (order.length <= B.max && buttons.every(button => fits(button.label, B.title)) && fits(buttonBody, B.body) && (!header || fits(header, B.header))) {
    return { form: 'buttons', content: { type: 'buttons', text: buttonBody, choices: buttons, ...(header ? { header } : {}) } }
  }
  const L = WHATSAPP_LIMITS.list
  const listBody = [question.question, question.allowOther ? text('assistant.question.orType') : ''].filter(Boolean).join('\n\n')
  const rows = order.map(index => {
    const item = option(question, index), marked = index === question.recommended
    const title = marked && fits(`${item.label}${suffix}`, L.rowTitle) ? `${item.label}${suffix}` : item.label
    const note = marked && title === item.label ? [recommended.charAt(0).toLocaleUpperCase() + recommended.slice(1), item.description].filter(Boolean).join(' · ') : item.description
    return { id: questionCallback(question.short, index), title, ...(note ? { description: note } : {}) }
  })
  const button = text('assistant.question.listButton'), section = text('assistant.question.listSection')
  if (order.length <= L.rows && rows.every(row => fits(row.title, L.rowTitle) && (!row.description || fits(row.description, L.rowDescription))) && fits(listBody, L.body) && fits(button, L.button) && fits(section, L.sectionTitle) && (!header || fits(header, L.header))) {
    return { form: 'list', content: { type: 'list', text: listBody, button, sections: [{ title: section, rows }], ...(header ? { header } : {}) } }
  }
  const lines = order.map((index, position) => `${position + 1}. ${option(question, index).label}${index === question.recommended ? suffix : ''}${option(question, index).description ? ` — ${option(question, index).description}` : ''}`)
  const reply = text(question.allowOther ? 'assistant.question.replyNumberOrType' : 'assistant.question.replyNumber', { count: order.length })
  return { form: 'text', content: { type: 'text', text: [header ? `**${header}**` : '', question.question, lines.join('\n'), reply].filter(Boolean).join('\n\n') } }
}

/** A question the channel chat may read but not answer: its options as lines, without a button or a number to reply with. */
export function valleyQuestion(question: OpenQuestion, text: Translate): Extract<MessageContent, { type: 'text' }> {
  const suffix = ` (${text('assistant.question.recommendedSuffix')})`
  const lines = displayOrder(question).map(index => `• ${option(question, index).label}${index === question.recommended ? suffix : ''}${option(question, index).description ? `: ${option(question, index).description}` : ''}`)
  return { type: 'text', text: [question.header ? `**${question.header}**` : '', question.question, lines.join('\n'), text('assistant.question.answerInValley')].filter(Boolean).join('\n\n') }
}

/** The message that asks a question on a channel. */
export function questionContent(question: OpenQuestion, kind: 'telegram' | 'whatsapp', text: Translate): MessageContent {
  return kind === 'telegram' ? telegramQuestion(question, text) : whatsappQuestion(question, text).content
}
