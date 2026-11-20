import * as React from 'react'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { initRuntime } from '../src/runtime'
import { initLocalization } from '../src/localization'
import { ConversationCard, ConversationChip, TurnUsageChip, contextSegments } from '../src/trajectory/ConversationStats'
import type { ConversationStatistics, TrajectoryTurnUsage } from '../src/trajectory/types'
import { createMockValleyApi, type MockValleyApi } from './mock'

let mock: MockValleyApi
let openPopover: { mock: { calls: unknown[][] } } & ReturnType<typeof vi.fn>
beforeEach(() => {
  mock = createMockValleyApi()
  openPopover = vi.spyOn(mock.api.ui, 'openPopover') as unknown as typeof openPopover
  initRuntime(mock.api); initLocalization(mock.api)
})
afterEach(() => cleanup())

const stats: ConversationStatistics = { turns: 11, steps: 309, totalTokens: 142_000_000, inputTokens: 141_000_000, outputTokens: 1_000_000, tokensPerSecond: 158.4, turnUsage: [], messageUsage: {} }
const lastCard = () => render(<>{mock.popovers.at(-1)!.node}</>).container

const usage = { usedTokens: 751_000, windowTokens: 1_000_000, fraction: 0.751, percent: 75 }
const breakdown = { systemTokens: 1500, toolsTokens: 7500, messageTokens: 367_000 }
const sectionsOf = (card: HTMLElement) => [...card.querySelectorAll<HTMLElement>('.assistant-stat-section')].map(node => node.dataset.section)
const rowsOf = (card: HTMLElement, section: string) => [...card.querySelectorAll(`[data-section="${section}"] dt`)].map(node => node.textContent)

it('shows one context chip that opens one popover with context, session statistics and token usage', async () => {
  const { container } = render(<ConversationChip stats={stats} usage={usage} breakdown={breakdown} />)
  const chips = container.querySelectorAll<HTMLButtonElement>('.assistant-stat-chip')
  expect(chips).toHaveLength(1)
  const chip = chips[0]
  expect(chip.classList.contains('assistant-context-ring')).toBe(true)
  expect(chip.textContent).toBe('75%')
  expect(chip.getAttribute('aria-haspopup')).toBe('dialog')

  fireEvent.click(chip)
  expect(openPopover).toHaveBeenCalledTimes(1)
  const [, target, options] = openPopover.mock.calls[0] as [unknown, { anchor: HTMLElement }, { className: string; ariaLabel: string }]
  expect(target.anchor).toBe(chip)
  expect(options).toMatchObject({ className: 'assistant-stat-popover', ariaLabel: 'Conversation statistics' })
  expect(chip.getAttribute('aria-expanded')).toBe('true')
  const card = lastCard()
  expect(sectionsOf(card)).toEqual(['context', 'session', 'tokens'])
  expect(card.querySelectorAll('.assistant-stat-rule')).toHaveLength(2)
  expect(card.querySelector('.assistant-context-head')?.textContent).toBe('75%of context used~751K / 1M')
  expect(rowsOf(card, 'context')).toEqual(['System prompt', 'Tool definitions', 'Messages'])
  expect([...card.querySelectorAll('[data-section="context"] dd')].map(node => node.textContent)).toEqual(['~1.5K', '~7.5K', '~367K'])
  expect(card.querySelector('[data-section="session"] .assistant-stat-head')?.textContent).toBe('Session statistics11 turns 309 steps')
  expect(rowsOf(card, 'session')).toEqual(['LLM time', 'Tool time', 'Avg time to first token (TTFT)', 'Tokens per second (TPS)'])
  expect([...card.querySelectorAll('[data-section="session"] dd')].map(node => node.textContent)).toEqual(['—', '—', '—', '158 tok/s'])
  expect(card.querySelector('[data-section="tokens"] .assistant-stat-head')?.textContent).toBe('Token usage142,000,000 tok')
  expect(rowsOf(card, 'tokens')).toEqual(['Input', 'Output'])
  expect(card.textContent).not.toContain('Cache')

  await act(async () => { fireEvent.click(chip) })
  expect(openPopover).toHaveBeenCalledTimes(1)
  expect(chip.getAttribute('aria-expanded')).toBe('false')
})

it('adds the cache rows once they are reported and closes on Escape or an outside press', async () => {
  const view = render(<ConversationChip stats={{ ...stats, cachedInputTokens: 138_180_000, cacheHitRatio: 0.98 }} usage={usage} />)
  const chip = view.container.querySelector<HTMLButtonElement>('.assistant-stat-chip')!
  fireEvent.click(chip)
  const card = lastCard()
  expect(rowsOf(card, 'tokens')).toEqual(['Cache hit', 'Uncached input', 'Cached input', 'Output'])
  expect(card.querySelector('[data-row="cacheHit"]')?.textContent).toBe('98%')
  expect(card.querySelector('[data-section="context"] dl')).toBeNull()
  expect(card.querySelectorAll('[data-section="context"] .assistant-context-segment')).toHaveLength(1)
  expect(chip.getAttribute('aria-expanded')).toBe('true')
  await act(async () => { fireEvent.keyDown(document, { key: 'Escape' }) })
  expect(chip.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(chip)
  expect(chip.getAttribute('aria-expanded')).toBe('true')
  await act(async () => { fireEvent.pointerDown(document.body) })
  expect(chip.getAttribute('aria-expanded')).toBe('false')
})

it('falls back to the session counts without a known context and leaves the context section out', () => {
  const { container } = render(<ConversationChip stats={{ turns: 2, steps: 12, outputTokens: 469, totalTokens: 469, turnUsage: [], messageUsage: {} }} />)
  const chip = container.querySelector<HTMLButtonElement>('.assistant-stat-chip')!
  expect(chip.classList.contains('assistant-context-ring')).toBe(false)
  expect(chip.textContent).toBe('2 turns 12 steps')
  expect(chip.querySelector('svg')).toBeTruthy()
  fireEvent.click(chip)
  const card = lastCard()
  expect(sectionsOf(card)).toEqual(['session', 'tokens'])
  expect(card.querySelector('.assistant-context-head')).toBeNull()
  expect(card.textContent).not.toContain('0%')
  expect([...card.querySelectorAll('[data-section="session"] dd')].map(node => node.textContent)).toEqual(['—', '—', '—', '—'])
  expect(rowsOf(card, 'tokens')).toEqual(['Output'])
})

it('renders no chip before a turn or a context is known and no token section without reported tokens', () => {
  expect(render(<ConversationChip stats={{ turns: 0, steps: 0, turnUsage: [], messageUsage: {} }} />).container.innerHTML).toBe('')
  expect(render(<ConversationChip />).container.innerHTML).toBe('')
  const untimed = render(<ConversationCard stats={{ turns: 2, steps: 5, turnUsage: [], messageUsage: {} }} />).container
  expect(sectionsOf(untimed)).toEqual(['session'])
  const contextOnly = render(<ConversationCard usage={usage} breakdown={breakdown} />).container
  expect(sectionsOf(contextOnly)).toEqual(['context'])
})

it('scrolls the card inside a given height', () => {
  const card = render(<ConversationCard stats={stats} usage={usage} maxHeight={120} />).container.querySelector<HTMLElement>('.assistant-conversation-card')!
  expect(card.style.maxHeight).toBe('120px')
  expect(card.style.overflowY).toBe('auto')
})

it('opens the turn usage card from the footer chip with the route and the reported rows', () => {
  const turn: TrajectoryTurnUsage = { turnId: 'run-a', userMessageId: 'u1', steps: 4, routes: ['forest/fern-large'], inputTokens: 4_216_170, outputTokens: 5230, totalTokens: 4_221_400 }
  expect(render(<TurnUsageChip turn={{ ...turn, totalTokens: undefined }} />).container.innerHTML).toBe('')
  const { container } = render(<TurnUsageChip turn={turn} />)
  const chip = container.querySelector<HTMLButtonElement>('.assistant-usage-chip')!
  expect(chip.textContent).toBe('Usage 4.2M tok')
  expect(chip.querySelector('svg')).toBeTruthy()
  fireEvent.click(chip)
  expect((openPopover.mock.calls[0][1] as { anchor: HTMLElement }).anchor).toBe(chip)
  const card = lastCard()
  expect(card.querySelector('.assistant-stat-head')?.textContent).toBe('Turn usage4,221,400 tok')
  expect([...card.querySelectorAll('dt')].map(node => node.textContent)).toEqual(['Provider / model', 'Input', 'Output'])
  expect(card.textContent).not.toMatch(/Cache|Cached/)
})

it('splits the used context share by the estimated parts', () => {
  const widths = contextSegments(usage, breakdown).map(segment => segment.width)
  expect(widths.reduce((sum, width) => sum + width, 0)).toBeCloseTo(75.1)
  expect(contextSegments(usage, undefined)).toEqual([{ key: 'total', width: 75.1 }])
})

it('keeps the chip on one line and never hides it at narrow widths', () => {
  const css = readFileSync(resolve(__dirname, '..', 'src', 'trajectory', 'trajectory.css'), 'utf8')
  expect(css).not.toMatch(/assistant-stat-chips/)
  expect(css).toMatch(/\.assistant-stat-chip \{[^}]*white-space:nowrap/)
  expect(css).toMatch(/\.assistant-composer-meta > \.assistant-conversation-chip \{ flex:0 0 auto;/)
})

it('lists tokens by model in the token section when more than one model ran, with the reasoning row', () => {
  const models = [
    { route: 'forest/fern-large', provider: 'forest', model: 'fern-large', steps: 8, totalTokens: 141_000_000 },
    { route: 'meadow/moss-small', provider: 'meadow', model: 'moss-small', steps: 2, totalTokens: 848_587 }
  ]
  const card = render(<ConversationCard stats={{ ...stats, totalTokens: 141_848_587, inputTokens: 141_545_508, cachedInputTokens: 138_026_310, cacheWriteTokens: 3_518_512, outputTokens: 303_079, reasoningTokens: 1200, models }} />).container
  expect(rowsOf(card, 'tokens')).toEqual(['Cache hit', 'Uncached input', 'Cached input', 'Cache write', 'Output', 'Reasoning'])
  expect(rowsOf(card, 'models')).toEqual(['fern-large', 'moss-small'])
  expect(card.querySelector('[data-row="uncachedInput"]')?.textContent).toBe('686 tok')
  const list = card.querySelector<HTMLElement>('[data-part="models"]')!
  expect(list.querySelector('.assistant-stat-title')?.textContent).toBe('By model')
  expect(list.querySelector('.assistant-stat-value')?.textContent).toBe('141,848,587 tok')
  expect([...list.querySelectorAll('dd')].map(node => node.textContent)).toEqual(['141,000,000 tok', '848,587 tok'])
  const one = render(<ConversationCard stats={{ ...stats, models: [{ route: 'forest/fern-large', model: 'fern-large', steps: 3, totalTokens: 142_000_000 }] }} />).container
  expect([...one.querySelectorAll('[data-part="models"] dd')].map(node => node.textContent)).toEqual(['142,000,000 tok'])
})
