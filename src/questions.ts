// Adapted from deepseek-harness packages/interaction/user-questions/src/types.ts @ce7073d (MIT, Copyright (c) 2026 DeepSeek): a question with an optional short header and options of a short label and an optional one-line description, answered by one selected option or by the user's own text, with labels unique within the question.

/**
 * One mechanism for answer buttons on every surface (21 Nov): the model asks with `ask_user`, the app shows a question
 * card, Telegram an inline keyboard, WhatsApp reply buttons, a list or numbered text. A press answers only that question:
 * it is never a plan approval and never the approval of a guarded action. Every limit lives here.
 */
export const QUESTION_LIMITS = {
  /** The question text: it fits a WhatsApp reply-button body (1024) together with the header and descriptions. */
  question: 1000,
  /** The optional short heading ("Confirm", "Choose a format"). */
  header: 24,
  options: { min: 2, max: 6 },
  /** A label of at most 20 characters fits every surface's button; longer ones fall back to a list or numbered text on WhatsApp. */
  label: 40,
  /** One sentence; a WhatsApp list row description holds 72 characters. */
  description: 72
} as const

/** How long a question waits for its answer. After that its options no longer count, and a typed text is an ordinary message. */
export const QUESTION_TTL_MS = 24 * 60 * 60 * 1000

export interface QuestionOption { label: string; description?: string }
/** What `ask_user` asks: the question, its options and the one the model recommends, if any. */
export interface QuestionSpec {
  question: string
  header?: string
  options: QuestionOption[]
  /** Index into `options` of the option the model recommends; it is shown first and marked on every surface. */
  recommended?: number
  /** Whether a typed answer other than an option answers the question (default true). */
  allowOther: boolean
}
export type QuestionSurface = 'app' | 'telegram' | 'whatsapp'
/** How a question was answered: an option (index into `options`) or the user's own text. */
export interface QuestionAnswer { option?: number; text: string; actor: string; surface: QuestionSurface; at: number }
/** The question a conversation is waiting on (`run.json`); its answer arrives as the next user turn. */
export interface OpenQuestion extends QuestionSpec {
  id: string
  /** The short id used in button data (`q:<short>:<index>`). */
  short: string
  /** The assistant message that shows the question. */
  messageId: string
  askedAt: number
  /** Set when a turn of the person in Valley asked it: in a group only that person answers it, in Valley. */
  place?: 'valley'
}
/** The question an assistant message shows (`AiMessage.question`): the card is drawn from it. */
export type MessageQuestion = Pick<OpenQuestion, 'id' | 'header' | 'options' | 'recommended' | 'allowOther'>
/** The answer a user message gives (`AiMessage.answer`). */
export interface MessageAnswer { questionId: string; option?: number }

const length = (value: string) => [...value].length

/**
 * Checks `ask_user` input and returns the question or the reason it is refused, naming the exact limits so the model can
 * retry. Nothing is cut or dropped silently.
 */
export function validateQuestion(input: { question?: unknown; header?: unknown; options?: unknown; recommended?: unknown; allowOther?: unknown }): { ok: true; spec: QuestionSpec } | { ok: false; error: string } {
  const L = QUESTION_LIMITS, errors: string[] = []
  const question = typeof input.question === 'string' ? input.question.trim() : ''
  if (!question || length(question) > L.question) errors.push(`question must be 1 to ${L.question} characters (got ${length(question)})`)
  let header: string | undefined
  if (input.header !== undefined && input.header !== null) {
    header = typeof input.header === 'string' ? input.header.trim() : ''
    if (!header || length(header) > L.header) errors.push(`header must be 1 to ${L.header} characters when given (got ${length(header)})`)
  }
  const raw = Array.isArray(input.options) ? input.options : []
  if (raw.length < L.options.min || raw.length > L.options.max) errors.push(`options must hold ${L.options.min} to ${L.options.max} entries (got ${raw.length})`)
  const options: QuestionOption[] = [], seen = new Set<string>()
  raw.forEach((value, index) => {
    const option = value as { label?: unknown; description?: unknown } | null
    const label = typeof option?.label === 'string' ? option.label.trim() : ''
    if (!label || length(label) > L.label) errors.push(`options[${index}].label must be 1 to ${L.label} characters (got ${length(label)}); at most 20 reads best everywhere`)
    const key = label.toLocaleLowerCase()
    if (label && seen.has(key)) errors.push(`options[${index}].label "${label}" repeats another label; labels must be unique`)
    seen.add(key)
    let description: string | undefined
    if (option?.description !== undefined && option.description !== null) {
      description = typeof option.description === 'string' ? option.description.trim() : ''
      if (!description || length(description) > L.description) errors.push(`options[${index}].description must be 1 to ${L.description} characters when given (got ${length(description)})`)
    }
    options.push({ label, ...(description ? { description } : {}) })
  })
  let recommended: number | undefined
  if (input.recommended !== undefined && input.recommended !== null) {
    if (typeof input.recommended !== 'number' || !Number.isInteger(input.recommended) || input.recommended < 0 || input.recommended >= raw.length) errors.push(`recommended must be the index of one option, 0 to ${Math.max(0, raw.length - 1)} (got ${JSON.stringify(input.recommended)})`)
    else recommended = input.recommended
  }
  if (input.allowOther !== undefined && typeof input.allowOther !== 'boolean') errors.push('allowOther must be true or false')
  if (errors.length) return { ok: false, error: `ask_user was not shown: ${errors.join('; ')}. Fix these and call ask_user again.` }
  return { ok: true, spec: { question, ...(header ? { header } : {}), options, ...(recommended !== undefined ? { recommended } : {}), allowOther: input.allowOther !== false } }
}

/** The order options are shown in: the recommended one first, the others as the model gave them. */
export function displayOrder(spec: Pick<QuestionSpec, 'options' | 'recommended'>): number[] {
  const order = spec.options.map((_option, index) => index)
  if (spec.recommended === undefined) return order
  return [spec.recommended, ...order.filter(index => index !== spec.recommended)]
}

/**
 * The option a typed answer names: its label exactly (case and surrounding space ignored), or, on WhatsApp where the
 * options may arrive as numbered text, its number in the shown order. Anything else is the user's own answer.
 */
export function matchAnswer(spec: Pick<QuestionSpec, 'options' | 'recommended'>, text: string, surface: QuestionSurface): number | undefined {
  const typed = text.trim().toLocaleLowerCase()
  const byLabel = spec.options.findIndex(option => option.label.toLocaleLowerCase() === typed)
  if (byLabel >= 0) return byLabel
  if (surface === 'whatsapp' && /^\d{1,2}$/.test(typed)) {
    const position = Number(typed) - 1, order = displayOrder(spec)
    if (position >= 0 && position < order.length) return order[position]
  }
  return undefined
}

/** Button data of a question's option: `q:<short id>:<option index>`, at most 18 bytes (Telegram allows 64). */
export const questionCallback = (short: string, option: number | 'done'): string => `q:${short}:${option}`
export const questionShortId = (id: string): string => id.replace(/-/g, '').slice(0, 12)
export function parseQuestionCallback(data: string | undefined): { short: string; option: number | 'done' } | null {
  const match = /^q:([0-9a-f]{12}):(\d{1,2}|done)$/.exec(data ?? '')
  return match ? { short: match[1], option: match[2] === 'done' ? 'done' : Number(match[2]) } : null
}
