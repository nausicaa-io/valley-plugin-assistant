import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { initRuntime } from '../src/runtime'
import { initLocalization } from '../src/localization'
import { QuestionCard, questionCardStates, useQuestionExpired, type QuestionFocus } from '../src/QuestionCard'
import { QUESTION_TTL_MS } from '../src/questions'
import { buildTranscript } from '../src/transcript/model'
import type { AiMessage, MessageQuestion } from '../src/types'
import { createMockValleyApi } from './mock'

beforeEach(() => { const { api } = createMockValleyApi(); initRuntime(api); initLocalization(api) })
afterEach(cleanup)

const question: MessageQuestion = { id: 'q1', header: 'Beds', options: [{ label: 'North', description: 'Full sun' }, { label: 'South' }, { label: 'East' }], recommended: 1, allowOther: true }
const buttons = () => screen.getAllByRole('button')

describe('question card', () => {
  it('lists the recommended option first, marked, as one keyboard stop with arrows, Home, End and Enter', () => {
    const onAnswer = vi.fn()
    render(<QuestionCard question={question} state={{ kind: 'open' }} onAnswer={onAnswer} />)
    expect(screen.getByRole('group', { name: 'Beds' })).toBeTruthy()
    expect(buttons().map(button => button.textContent)).toEqual(['SouthRecommended', 'NorthFull sun', 'East'])
    expect(buttons().map(button => button.tabIndex)).toEqual([0, -1, -1])
    expect(screen.getByRole('button', { name: /North/ }).getAttribute('aria-describedby')).toBeTruthy()
    buttons()[0].focus()
    fireEvent.keyDown(buttons()[0], { key: 'ArrowDown' })
    expect(document.activeElement).toBe(buttons()[1])
    expect(buttons().map(button => button.tabIndex)).toEqual([-1, 0, -1])
    fireEvent.keyDown(buttons()[1], { key: 'End' })
    expect(document.activeElement).toBe(buttons()[2])
    fireEvent.keyDown(buttons()[2], { key: 'ArrowDown' })
    expect(document.activeElement).toBe(buttons()[0])
    fireEvent.keyDown(buttons()[0], { key: 'ArrowUp' })
    expect(document.activeElement).toBe(buttons()[2])
    fireEvent.click(buttons()[1])
    expect(onAnswer).toHaveBeenCalledWith(0)
    expect(screen.getByText('Or type your own answer below.')).toBeTruthy()
  })

  it('takes focus from the composer and gives it back: the card lives in the scroll panel\'s own document (21 Nov)', () => {
    const composer = document.createElement('textarea'); document.body.append(composer)
    const focus: QuestionFocus = { returnToComposer: vi.fn(() => composer.focus()) }
    const { rerender } = render(<QuestionCard question={question} state={{ kind: 'open' }} onAnswer={vi.fn()} focus={focus} />)
    let focused: boolean | undefined
    act(() => { focused = focus.focusCard?.() })
    expect(focused).toBe(true)
    expect(document.activeElement).toBe(buttons()[0])
    fireEvent.keyDown(buttons()[0], { key: 'ArrowDown' })
    act(() => { focused = focus.focusCard?.() })
    expect(focused).toBe(true)
    expect(document.activeElement).toBe(buttons()[1])
    fireEvent.keyDown(buttons()[1], { key: 'Tab' })
    expect(focus.returnToComposer).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(composer)
    act(() => { focus.focusCard!() })
    fireEvent.keyDown(buttons()[1], { key: 'Escape' })
    expect(focus.returnToComposer).toHaveBeenCalledTimes(2)
    // An answered or closed card is no focus target.
    rerender(<QuestionCard question={question} state={{ kind: 'closed' }} onAnswer={vi.fn()} focus={focus} />)
    expect(focus.focusCard).toBeUndefined()
    composer.remove()
  })

  it('after an answer shows only the chosen option, pressed and inactive; a typed answer shows the text', () => {
    const onAnswer = vi.fn()
    const { rerender } = render(<QuestionCard question={question} state={{ kind: 'answered', answer: { questionId: 'q1', option: 2 }, text: 'East' }} onAnswer={onAnswer} />)
    expect(buttons()).toHaveLength(1)
    expect(buttons()[0]).toMatchObject({ disabled: true, textContent: '✓East' })
    expect(buttons()[0].getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(buttons()[0])
    rerender(<QuestionCard question={question} state={{ kind: 'answered', answer: { questionId: 'q1' }, text: 'The herb bed' }} onAnswer={onAnswer} />)
    expect(screen.queryAllByRole('button')).toHaveLength(0)
    expect(screen.getByText('You answered: The herb bed')).toBeTruthy()
    expect(onAnswer).not.toHaveBeenCalled()
  })

  it('disables every option of a question a newer turn passed and of an open one while a turn runs', () => {
    const onAnswer = vi.fn()
    const { rerender } = render(<QuestionCard question={question} state={{ kind: 'closed' }} onAnswer={onAnswer} />)
    expect(buttons().every(button => (button as HTMLButtonElement).disabled)).toBe(true)
    expect(screen.getByText('No longer open: the conversation moved on.')).toBeTruthy()
    rerender(<QuestionCard question={question} state={{ kind: 'open' }} readOnly onAnswer={onAnswer} />)
    expect(buttons().every(button => (button as HTMLButtonElement).disabled)).toBe(true)
    expect(screen.queryByText('Or type your own answer below.')).toBeNull()
    for (const button of buttons()) fireEvent.click(button)
    expect(onAnswer).not.toHaveBeenCalled()
  })

  it('derives each card\'s state from the messages and the open question', () => {
    const asked = (id: string): AiMessage => ({ id: `question:${id}`, role: 'assistant', content: 'Which bed?', question: { ...question, id } })
    const messages: AiMessage[] = [
      { role: 'user', content: 'Water' }, asked('a'), { role: 'user', content: 'South', answer: { questionId: 'a', option: 1 } },
      asked('b'), { role: 'user', content: 'Something else' },
      asked('c')
    ]
    const states = questionCardStates(messages, 'c')
    expect(states.get('a')).toEqual({ kind: 'answered', answer: { questionId: 'a', option: 1 }, text: 'South' })
    expect(states.get('b')).toEqual({ kind: 'closed' })
    expect(states.get('c')).toEqual({ kind: 'open' })
    expect(questionCardStates(messages, undefined).get('c')).toEqual({ kind: 'closed' })
  })

  it('stays open under another group member\'s message, and shows the answer that comes after it', () => {
    const messages: AiMessage[] = [{ id: 'question:q1', role: 'assistant', content: 'Which bed?', question }, { role: 'user', content: 'North' }, { role: 'assistant', content: 'Noted.' }]
    expect(questionCardStates(messages, 'q1').get('q1')).toEqual({ kind: 'open' })
    const answered: AiMessage[] = [...messages, { role: 'user', content: 'South', answer: { questionId: 'q1', option: 1 } }]
    expect(questionCardStates(answered, undefined).get('q1')).toEqual({ kind: 'answered', answer: { questionId: 'q1', option: 1 }, text: 'South' })
  })

  it('closes the open card at the moment the question\'s time runs out', () => {
    vi.useFakeTimers()
    try {
      const messages: AiMessage[] = [{ id: 'question:q1', role: 'assistant', content: 'Which bed?', question }], onAnswer = vi.fn(), asked = { askedAt: Date.now() }
      const Card = () => <QuestionCard question={question} state={questionCardStates(messages, 'q1', useQuestionExpired(asked)).get('q1')!} onAnswer={onAnswer} />
      render(<Card />)
      expect(buttons().some(button => (button as HTMLButtonElement).disabled)).toBe(false)
      act(() => { vi.advanceTimersByTime(QUESTION_TTL_MS + 1) })
      expect(buttons().every(button => (button as HTMLButtonElement).disabled)).toBe(true)
      expect(screen.getByText(/Too late to choose/)).toBeTruthy()
      fireEvent.click(buttons()[0])
      expect(onAnswer).not.toHaveBeenCalled()
    } finally { vi.useRealTimers() }
  })

  it('places the asking message after the ask_user call\'s work row', () => {
    const [turn] = buildTranscript({ messages: [
      { role: 'user', content: 'Water' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'call', name: 'ask_user', arguments: {} }] },
      { id: 'question:q1', role: 'assistant', content: 'Which bed?', question },
      { role: 'tool', toolCallId: 'call', name: 'ask_user', content: 'Question shown.' }
    ] })
    if (turn.kind !== 'turn') throw new Error('expected a turn')
    expect(turn.user?.content).toBe('Water')
    expect(turn.blocks.map(block => block.kind === 'group' ? `group:${block.rows.length}:${block.rows[0].kind === 'tool' ? block.rows[0].result?.content : ''}` : block.kind === 'reply' ? block.message.content : 'error')).toEqual(['group:1:Question shown.', 'Which bed?'])
  })
})
