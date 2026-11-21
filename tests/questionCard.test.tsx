import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { initRuntime } from '../src/runtime'
import { initLocalization } from '../src/localization'
import { QuestionCard, questionCardStates } from '../src/QuestionCard'
import { buildRenderItems } from '../src/Page'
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

  it('disables every option of a question a newer turn passed and of a read-only mirror', () => {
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

  it('places the asking message after the ask_user call\'s work row', () => {
    const items = buildRenderItems([
      { role: 'user', content: 'Water' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'call', name: 'ask_user', arguments: {} }] },
      { id: 'question:q1', role: 'assistant', content: 'Which bed?', question },
      { role: 'tool', toolCallId: 'call', name: 'ask_user', content: 'Question shown.' }
    ])
    expect(items.map(item => item.kind === 'message' ? item.message.content : `activity:${item.entries.length}:${item.entries[0].result?.content}`)).toEqual(['Water', 'activity:1:Question shown.', 'Which bed?'])
  })
})
