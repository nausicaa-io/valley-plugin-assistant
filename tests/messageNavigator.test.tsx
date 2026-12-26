import * as React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { initRuntime } from '../src/runtime'
import { initLocalization } from '../src/localization'
import { LiveMessageNavigator, MIN_PITCH, MAX_PITCH, MessageNavigator, jumpToMessage, navigatorItems, navigatorLayout, plainText, readingIndex } from '../src/MessageNavigator'
import type { AiMessage } from '../src/types'
import { createMockValleyApi } from './mock'

beforeEach(() => { const { api } = createMockValleyApi(); initRuntime(api); initLocalization(api) })
afterEach(cleanup)

const messages: AiMessage[] = [
  { id: 'u1', role: 'user', content: 'Which **moss** keeps water best?' },
  { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'files_read', arguments: {} }] },
  { role: 'tool', toolCallId: 'c1', content: 'notes' },
  { role: 'assistant', content: 'Interim note' },
  { role: 'assistant', content: '## Answer\n\n- *Sphagnum* holds [up to 20×](https://example.test) its weight.\n- `peat` too.' },
  { id: 'u2', role: 'user', content: 'And ferns?', displayContent: 'And ferns?' },
  { role: 'assistant', content: 'Failed', error: true },
  { id: 'u3', role: 'user', content: '' }
]

it('builds one item per user message with the start of the final reply as plain text', () => {
  expect(navigatorItems(messages)).toEqual([
    { index: 0, prompt: 'Which moss keeps water best?', response: 'Answer Sphagnum holds up to 20× its weight. peat too.' },
    { index: 1, prompt: 'And ferns?', response: '' },
    { index: 2, prompt: '', response: '' }
  ])
  expect(plainText('> quoted [[Moss/Notes|moss notes]] and ![chart](a.png) with $x^2$ and ~~old~~ ==new==\n\n```ts\nconst a = 1\n```')).toBe('quoted moss notes and chart with x^2 and old new const a = 1')
  expect(navigatorItems([{ role: 'user', content: 'x'.repeat(400) }])[0].prompt).toHaveLength(120)
})

it('spreads the lines evenly, compresses them down to the minimum pitch and then scrolls', () => {
  expect(navigatorLayout(4, 600)).toEqual({ pitch: MAX_PITCH, height: 4 * MAX_PITCH, scrolls: false })
  const compressed = navigatorLayout(60, 400)
  expect(compressed.pitch).toBeCloseTo(352 / 60)
  expect(compressed.scrolls).toBe(false)
  expect(navigatorLayout(500, 400)).toEqual({ pitch: MIN_PITCH, height: 352, scrolls: true })
})

it('picks the message above the reading line, or the last one at the end', () => {
  const anchors = [0, 400, 900, 1600]
  expect(readingIndex(anchors, { top: 0, bottom: 600 }, false)).toBe(0)
  expect(readingIndex(anchors, { top: 300, bottom: 900 }, false)).toBe(1)
  expect(readingIndex(anchors, { top: 820, bottom: 1400 }, false)).toBe(2)
  expect(readingIndex(anchors, { top: 0, bottom: 600 }, true)).toBe(3)
  expect(readingIndex(anchors, undefined, false)).toBe(0)
  expect(readingIndex([], undefined, true)).toBe(-1)
})

const items = navigatorItems(messages)
const area = { width: 900, height: 600 }

it('renders one line per user message, the active one marked, as one tab stop with arrow keys and Enter', () => {
  const onJump = vi.fn()
  const { container } = render(<MessageNavigator items={items} active={1} area={area} onJump={onJump} />)
  const nav = screen.getByRole('navigation', { name: 'Messages' })
  expect(nav.hasAttribute('data-plugin-widget-occluder')).toBe(true)
  const lines = [...container.querySelectorAll<HTMLButtonElement>('.assistant-navigator-line')]
  expect(lines.map(line => line.getAttribute('aria-label'))).toEqual(['Which moss keeps water best?', 'And ferns?', 'Message 3'])
  expect(lines.map(line => line.tabIndex)).toEqual([-1, 0, -1])
  expect(lines[1].getAttribute('aria-current')).toBe('true')
  expect(lines[1].hasAttribute('data-active')).toBe(true)
  act(() => lines[1].focus())
  expect(container.querySelector('.assistant-navigator-prompt')?.textContent).toBe('And ferns?')
  expect(lines[1].getAttribute('aria-describedby')).toBe(container.querySelector('[role="tooltip"]')?.id)
  fireEvent.keyDown(lines[1], { key: 'ArrowUp' })
  expect(container.ownerDocument.activeElement).toBe(lines[0])
  expect(lines.map(line => line.tabIndex)).toEqual([0, -1, -1])
  const preview = container.querySelector<HTMLElement>('.assistant-navigator-preview')!
  expect(preview.hasAttribute('data-plugin-widget-occluder')).toBe(true)
  expect(preview.querySelector('.assistant-navigator-prompt')?.textContent).toBe('Which moss keeps water best?')
  expect(preview.querySelector('.assistant-navigator-response')?.textContent).toBe('Answer Sphagnum holds up to 20× its weight. peat too.')
  fireEvent.keyDown(lines[0], { key: 'End' })
  expect(container.ownerDocument.activeElement).toBe(lines[2])
  fireEvent.click(lines[2])
  expect(onJump).toHaveBeenCalledWith(2)
})

it('shows the preview on hover and hides it when the pointer leaves', () => {
  const { container } = render(<MessageNavigator items={items} active={0} area={area} onJump={() => {}} />)
  const lines = container.querySelectorAll<HTMLButtonElement>('.assistant-navigator-line')
  expect(container.querySelector('.assistant-navigator-preview')).toBeNull()
  fireEvent.pointerMove(lines[0])
  expect(container.querySelector('.assistant-navigator-response')?.textContent).toContain('Sphagnum')
  expect(lines[0].hasAttribute('data-preview')).toBe(true)
  fireEvent.pointerLeave(screen.getByRole('navigation'))
  expect(container.querySelector('.assistant-navigator-preview')).toBeNull()
})

it('is hidden with fewer than two user messages and in narrow panes', () => {
  expect(render(<MessageNavigator items={items.slice(0, 1)} active={0} area={area} onJump={() => {}} />).container.innerHTML).toBe('')
  expect(render(<MessageNavigator items={items} active={0} area={{ width: 380, height: 600 }} onJump={() => {}} />).container.innerHTML).toBe('')
})

it('jumps by scrolling the user message to the top of the view', () => {
  const host = document.createElement('div')
  host.innerHTML = '<div data-nav-turn="0"></div><div data-nav-turn="1"></div>'
  const target = host.querySelector<HTMLElement>('[data-nav-turn="1"]')!
  const scroll = vi.fn()
  target.scrollIntoView = scroll
  expect(jumpToMessage(host, 1)).toBe(true)
  expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ block: 'start' }))
  expect(jumpToMessage(host, 5)).toBe(false)
  expect(jumpToMessage(null, 0)).toBe(false)
})

it('ends the hover preview on a pointer move in the message content, which gives the column no leave event', () => {
  const content = document.createElement('div')
  document.body.append(content)
  const { container } = render(<MessageNavigator items={items} active={0} area={area} content={content} onJump={() => {}} />)
  fireEvent.pointerMove(container.querySelectorAll<HTMLButtonElement>('.assistant-navigator-line')[1])
  expect(container.querySelector('.assistant-navigator-prompt')?.textContent).toBe('And ferns?')
  fireEvent.pointerMove(content)
  expect(container.querySelector('.assistant-navigator-preview')).toBeNull()
  content.remove()
})

it('tracks the active turn directly from turn rows without injecting synthetic mark nodes', () => {
  const content = document.createElement('div')
  content.innerHTML = '<div data-nav-turn="0" data-nav-owner="0">u0</div><div data-nav-owner="0">a0</div><div data-nav-turn="1" data-nav-owner="1">u1</div><div data-nav-owner="1">a1</div>'
  document.body.append(content)
  let notify: IntersectionObserverCallback | undefined
  const observed: Element[] = []
  const FakeObserver = vi.fn((callback: IntersectionObserverCallback) => {
    notify = callback
    return {
      observe: (el: Element) => { observed.push(el) },
      unobserve: vi.fn(),
      disconnect: vi.fn()
    }
  })
  vi.stubGlobal('IntersectionObserver', FakeObserver)
  try {
    const { container } = render(<LiveMessageNavigator items={items} area={area} content={content} atEnd={false} onJump={() => {}} />)
    expect(content.querySelector('.assistant-nav-marks')).toBeNull()
    expect(observed).toHaveLength(4)
    const rows = [...content.children] as HTMLElement[]
    act(() => {
      notify?.([
        { target: rows[1], isIntersecting: true, boundingClientRect: { top: -200 } as DOMRectReadOnly, intersectionRect: { top: 0, bottom: 40 } as DOMRectReadOnly } as unknown as IntersectionObserverEntry,
        { target: rows[2], isIntersecting: true, boundingClientRect: { top: 60 } as DOMRectReadOnly, intersectionRect: { top: 60, bottom: 110 } as DOMRectReadOnly } as unknown as IntersectionObserverEntry,
        { target: rows[3], isIntersecting: true, boundingClientRect: { top: 120 } as DOMRectReadOnly, intersectionRect: { top: 120, bottom: 480 } as DOMRectReadOnly } as unknown as IntersectionObserverEntry
      ], {} as IntersectionObserver)
    })
    const lines = [...container.querySelectorAll<HTMLButtonElement>('.assistant-navigator-line')]
    expect(lines[1].hasAttribute('data-active')).toBe(true)
    expect(lines[0].hasAttribute('data-active')).toBe(false)
  } finally {
    vi.unstubAllGlobals()
    content.remove()
  }
})
