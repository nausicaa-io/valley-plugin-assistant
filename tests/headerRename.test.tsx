import * as React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { initRuntime } from '../src/runtime'
import { initLocalization } from '../src/localization'
import { CHAT_TITLE_MAX, HeaderTitle } from '../src/Page'
import { createMockValleyApi } from './mock'

beforeEach(() => {
  const { api } = createMockValleyApi()
  initRuntime(api); initLocalization(api)
})
afterEach(cleanup)

const field = () => screen.getByRole('textbox', { name: 'Rename chat' }) as HTMLInputElement

it('renames from the header title with a click and Enter, and keeps focus on the title', () => {
  const rename = vi.fn()
  render(<HeaderTitle title="Fern watering" editable onRename={rename} />)
  const button = screen.getByRole('button', { name: 'Rename chat' })
  expect(button.textContent).toBe('Fern watering')
  fireEvent.click(button)
  expect(field().value).toBe('Fern watering')
  expect(document.activeElement).toBe(field())
  fireEvent.change(field(), { target: { value: '  Moss care  ' } })
  fireEvent.keyDown(field(), { key: 'Enter' })
  expect(rename).toHaveBeenCalledTimes(1)
  expect(rename).toHaveBeenCalledWith('Moss care')
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Rename chat' }))
})

it('cancels with Escape, an empty field or an unchanged title, and saves on blur', () => {
  const rename = vi.fn()
  render(<HeaderTitle title="Fern watering" editable onRename={rename} />)
  fireEvent.click(screen.getByRole('button', { name: 'Rename chat' }))
  fireEvent.change(field(), { target: { value: 'Discarded' } })
  fireEvent.keyDown(field(), { key: 'Escape' })
  expect(screen.queryByRole('textbox')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Rename chat' }))
  fireEvent.change(field(), { target: { value: '   ' } })
  fireEvent.keyDown(field(), { key: 'Enter' })
  fireEvent.click(screen.getByRole('button', { name: 'Rename chat' }))
  fireEvent.keyDown(field(), { key: 'Enter' })
  expect(rename).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Rename chat' }))
  fireEvent.change(field(), { target: { value: 'Lichen notes' } })
  fireEvent.blur(field())
  expect(rename).toHaveBeenCalledWith('Lichen notes')
  expect(rename).toHaveBeenCalledTimes(1)
})

it('opens with F2 from the keyboard and limits the title length', () => {
  const rename = vi.fn()
  render(<HeaderTitle title="Fern watering" editable onRename={rename} />)
  const button = screen.getByRole('button', { name: 'Rename chat' })
  button.focus()
  fireEvent.keyDown(button, { key: 'F2' })
  expect(field().maxLength).toBe(CHAT_TITLE_MAX)
  fireEvent.change(field(), { target: { value: 'x'.repeat(CHAT_TITLE_MAX + 30) } })
  fireEvent.keyDown(field(), { key: 'Enter' })
  expect(rename).toHaveBeenCalledWith('x'.repeat(CHAT_TITLE_MAX))
})

it('shows a plain title without a rename control when the chat cannot be renamed', () => {
  const { container } = render(<HeaderTitle title="New chat" editable={false} onRename={vi.fn()} />)
  expect(screen.queryByRole('button')).toBeNull()
  expect(container.querySelector('.assistant-page-title')?.textContent).toBe('New chat')
})

it('caps chat names at 60 characters, counting emoji as one', async () => {
  const { CHAT_TITLE_MAX: max, clampChatTitle } = await import('../src/types')
  expect(max).toBe(60)
  expect(clampChatTitle(`  ${'🌿'.repeat(70)}  `)).toBe('🌿'.repeat(60))
  expect(clampChatTitle('   ')).toBe('')
})
