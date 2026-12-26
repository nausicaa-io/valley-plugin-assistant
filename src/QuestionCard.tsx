import { React } from './runtime'
import type { KeyboardEvent, ReactElement } from 'react'
import { uiText } from './localization'
import { displayOrder, QUESTION_TTL_MS, type MessageAnswer, type MessageQuestion, type OpenQuestion } from './questions'
import type { AiMessage } from './types'

/** Where a question card stands: waiting for its answer, answered (with the user's message), or past (a newer turn started, or its time ran out). */
export type QuestionCardState = { kind: 'open' } | { kind: 'answered'; answer: MessageAnswer; text: string } | { kind: 'closed'; expired?: boolean }

/** Whether the open question's time has run out; drawn again at the moment it does. */
export function useQuestionExpired(question: Pick<OpenQuestion, 'askedAt'> | null | undefined): boolean {
  const [, redraw] = React.useState(0)
  const end = question ? question.askedAt + QUESTION_TTL_MS : undefined
  React.useEffect(() => {
    if (end === undefined || end <= Date.now()) return
    // valley-plugin: timeout until the open question's time runs out, cleared when it is answered or the page closes
    const timer = setTimeout(() => redraw(value => value + 1), end - Date.now() + 1)
    return () => clearTimeout(timer)
  }, [end])
  return end !== undefined && end <= Date.now()
}

/**
 * The state of the card under each asking message: a later user message answers it when it names the question; a question
 * that is no longer the open one, or whose time ran out, is closed. Another later message alone closes nothing: in a group
 * a member may write while the question waits for the person in Valley.
 */
export function questionCardStates(messages: readonly AiMessage[], openId: string | undefined, expired = false): Map<string, QuestionCardState> {
  const states = new Map<string, QuestionCardState>()
  messages.forEach((message, index) => {
    if (message.role !== 'assistant' || !message.question) return
    const id = message.question.id, reply = messages.slice(index + 1).find(next => next.role === 'user' && next.answer?.questionId === id)
    if (reply?.answer) states.set(id, { kind: 'answered', answer: reply.answer, text: reply.displayContent ?? reply.content })
    else states.set(id, openId !== id ? { kind: 'closed' } : expired ? { kind: 'closed', expired } : { kind: 'open' })
  })
  return states
}

/**
 * The answer card under a message that asks a question (21 Nov). The recommended option comes first and is marked
 * Recommended; the options are one tab stop (↑ ↓ ← → Home End move, Enter or Space answers); typing in the composer still
 * answers. Once answered it shows the chosen option and has no active buttons; a question a newer turn passed is shown
 * with its options disabled, and so is an open one while a turn runs. It is drawn in the message flow, below the
 * host-drawn reply, so it neither covers nor is covered by host Markdown widgets.
 */
/**
 * The message list is the content of the host ScrollPanel, a surface document of its own laid over the plugin frame, so the
 * browser's Tab order never leads from the composer into it (live test of 21 Nov). The composer and the card hand focus to
 * each other: Shift+Tab in the composer focuses the open card's current option (the card sits above the composer), and Tab,
 * Shift+Tab or Escape on the card return to the composer. `focusTarget` receives the card's focus function while it is open.
 */
export interface QuestionFocus { focusCard?: () => boolean; returnToComposer?: () => void }

export function QuestionCard({ question, state, readOnly, onAnswer, focus }: { question: MessageQuestion; state: QuestionCardState; readOnly?: boolean; onAnswer: (option: number) => void; focus?: QuestionFocus }): ReactElement {
  const active = state.kind === 'open' && !readOnly
  const chosenOption = state.kind === 'answered' ? state.answer.option : undefined
  // Answered, the card keeps only the chosen option.
  const order = React.useMemo(() => displayOrder(question).filter(index => chosenOption === undefined || index === chosenOption), [question, chosenOption])
  const [focused, setFocused] = React.useState(0)
  const buttons = React.useRef<Array<HTMLButtonElement | null>>([])
  const chosen = chosenOption
  const labelId = `assistant-question-${question.id}`
  React.useEffect(() => {
    if (!focus || !active) return
    const focusCard = () => { const button = buttons.current[focused] ?? buttons.current[0]; if (!button) return false; button.focus(); return button.ownerDocument.activeElement === button }
    focus.focusCard = focusCard
    return () => { if (focus.focusCard === focusCard) focus.focusCard = undefined }
  }, [focus, active, focused])
  const move = (event: KeyboardEvent, position: number) => {
    if ((event.key === 'Tab' || event.key === 'Escape') && focus?.returnToComposer) { event.preventDefault(); focus.returnToComposer(); return }
    const last = order.length - 1
    const next = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? (position === last ? 0 : position + 1)
      : event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? (position === 0 ? last : position - 1)
        : event.key === 'Home' ? 0 : event.key === 'End' ? last : -1
    if (next < 0) return
    event.preventDefault()
    setFocused(next)
    buttons.current[next]?.focus()
  }
  return (
    <div className={`assistant-question is-${state.kind}`} role="group" aria-labelledby={labelId}>
      <div className="assistant-question-head" id={labelId}>{question.header ?? uiText('assistant.question.label')}</div>
      {state.kind === 'answered' && chosen === undefined ? (
        <div className="assistant-question-typed"><span className="assistant-question-check" aria-hidden="true">✓</span>{uiText('assistant.question.typed', { answer: state.text })}</div>
      ) : (
        <div className="assistant-question-options">
          {order.map((index, position) => {
            const option = question.options[index], recommended = index === question.recommended, picked = index === chosen
            const description = option.description ? `assistant-question-${question.id}-d${index}` : undefined
            return (
              <button
                key={index}
                type="button"
                ref={element => { buttons.current[position] = element }}
                className={`assistant-question-option${picked ? ' is-chosen' : ''}`}
                disabled={!active}
                tabIndex={active && position === focused ? 0 : -1}
                aria-pressed={state.kind === 'answered' ? picked : undefined}
                aria-describedby={description}
                onFocus={() => setFocused(position)}
                onKeyDown={event => move(event, position)}
                onClick={() => { if (active) onAnswer(index) }}
              >
                <span className="assistant-question-label">{picked && <span className="assistant-question-check" aria-hidden="true">✓</span>}{option.label}{recommended && <span className="assistant-question-recommended">{uiText('assistant.question.recommended')}</span>}</span>
                {option.description && <span className="assistant-question-description" id={description}>{option.description}</span>}
              </button>
            )
          })}
        </div>
      )}
      {active && question.allowOther && <div className="assistant-question-hint">{uiText('assistant.question.typeHint')}</div>}
      {state.kind === 'closed' && <div className="assistant-question-hint">{uiText(state.expired ? 'assistant.question.expired' : 'assistant.question.closed')}</div>}
    </div>
  )
}
