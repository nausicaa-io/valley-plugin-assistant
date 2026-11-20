import * as React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { initRuntime } from '../src/runtime'
import { initLocalization } from '../src/localization'
import { ConversationOverview, ConversationUsage, insightFormatters, insightSections, modelGroups, toolRows } from '../src/trajectory/ConversationInsights'
import type { ConversationStatistics } from '../src/trajectory/types'
import { createMockValleyApi } from './mock'

const t = (key: string, params?: Record<string, string | number>) => `${key}${params ? JSON.stringify(params) : ''}`
const format = insightFormatters('en', t, value => `at ${value}`)
const values = (rows: { key: string; value: string }[]) => Object.fromEntries(rows.map(row => [row.key, row.value]))

const full: ConversationStatistics = {
  turns: 3, steps: 9, toolCalls: 5, failedSteps: 1, cancelledSteps: 0, attachments: 2, messages: 6, firstAt: 1000, lastAt: 9000,
  longestStep: { id: 'm2', kind: 'model', name: 'fern-large', ms: 4200 },
  inputTokens: 10_000, cachedInputTokens: 8000, cacheWriteTokens: 500, outputTokens: 300, reasoningTokens: 40, totalTokens: 10_300, cacheHitRatio: 0.8,
  llmMs: 7000, toolMs: 1500, averageTtftMs: 900, tokensPerSecond: 42,
  models: [
    { route: 'forest/fern-large', provider: 'forest', model: 'fern-large', steps: 3, inputTokens: 9000, cachedInputTokens: 8000, outputTokens: 250, totalTokens: 9250, llmMs: 6000, tokensPerSecond: 40 },
    { route: 'meadow/moss-small', provider: 'meadow', model: 'moss-small', steps: 1, inputTokens: 1000, outputTokens: 50, totalTokens: 1050 }
  ],
  tools: [{ name: 'files_read', calls: 4, failures: 1, totalMs: 1200 }, { name: 'files_write', calls: 1, failures: 0 }],
  turnUsage: [], messageUsage: {}
}

it('lists overview, timing and token rows with every known value and the cache rows by the convention', () => {
  const [overview, timing, tokens] = insightSections(full, { createdAt: 500, updatedAt: 9500 }, 'en', t, format)
  expect(values(overview.rows)).toEqual({ created: 'at 500', lastActivity: 'at 9500', messages: '6', turns: '3', steps: '9', toolCalls: '5', failed: '1', cancelled: '0', attachments: '2' })
  expect(values(timing.rows)).toEqual({ llm: 'assistant.stats.durationSeconds{"value":"7"}', tool: 'assistant.stats.durationSeconds{"value":"1.5"}', ttft: 'assistant.stats.durationSeconds{"value":"0.9"}', tps: 'assistant.stats.tokensPerSecond{"value":"42"}', longest: 'assistant.stats.durationSeconds{"value":"4.2"} · fern-large' })
  expect(tokens.rows.map(row => row.key)).toEqual(['total', 'input', 'uncachedInput', 'cachedInput', 'cacheWrite', 'output', 'reasoning', 'cacheHit'])
  expect(values(tokens.rows).uncachedInput).toBe('assistant.stats.tokens{"value":"1,500"}')
  expect(values(tokens.rows).cacheHit).toBe('80%')
})

it('reads "—" for unknown values and leaves out cache rows that were never reported', () => {
  const sparse: ConversationStatistics = { turns: 1, steps: 2, turnUsage: [], messageUsage: {} }
  const [overview, timing, tokens] = insightSections(sparse, {}, 'en', t, format)
  expect(values(overview.rows)).toMatchObject({ created: 'assistant.trajectory.unknown', lastActivity: 'assistant.trajectory.unknown', messages: 'assistant.trajectory.unknown', turns: '1', toolCalls: 'assistant.trajectory.unknown' })
  expect(Object.values(values(timing.rows))).toEqual(Array(5).fill('assistant.trajectory.unknown'))
  expect(tokens.rows.map(row => [row.key, row.value])).toEqual([['total', 'assistant.trajectory.unknown'], ['input', 'assistant.trajectory.unknown'], ['output', 'assistant.trajectory.unknown']])
  expect(modelGroups(sparse, 'en', t, format)).toEqual([])
  expect(toolRows(sparse, t, format)).toEqual([])
})

it('gives each model a group with its steps, tokens and time, and each tool its calls, failures and time', () => {
  const groups = modelGroups(full, 'en', t, format)
  expect(groups.map(group => [group.title, group.value])).toEqual([['fern-large', 'assistant.stats.tokens{"value":"9,250"}'], ['moss-small', 'assistant.stats.tokens{"value":"1,050"}']])
  expect(groups[0].rows.map(row => row.key)).toEqual(['steps', 'input', 'cachedInput', 'output', 'total', 'time', 'tps'])
  expect(values(groups[1].rows)).toMatchObject({ steps: '1', time: 'assistant.trajectory.unknown', tps: 'assistant.trajectory.unknown' })
  expect(toolRows(full, t, format).map(row => [row.label, row.value])).toEqual([
    ['files_read', 'assistant.insights.callMany{"count":4} · assistant.insights.failures{"count":1} · assistant.stats.durationSeconds{"value":"1.2"}'],
    ['files_write', 'assistant.insights.callOne{"count":1} · assistant.trajectory.unknown']
  ])
})

let mock: ReturnType<typeof createMockValleyApi>
let call: ReturnType<typeof vi.fn>
beforeEach(() => {
  mock = createMockValleyApi()
  call = vi.fn(async (method: string) => { if (method === 'trajectory.stats') return full; throw new Error(`Unexpected ${method}`) })
  mock.api.backend.call = call as typeof mock.api.backend.call
  mock.api.backend.on = (() => () => {}) as typeof mock.api.backend.on
  mock.api.getState = (() => ({ dateFormat: 'YYYY-MM-DD', timeFormat: '24h' })) as unknown as typeof mock.api.getState
  mock.api.subscribe = (() => () => {}) as typeof mock.api.subscribe
  initRuntime(mock.api); initLocalization(mock.api)
})
afterEach(cleanup)

it('renders the Info sections Overview, Timing and Tools from one statistics read, collapsible', async () => {
  const { container } = render(<ConversationOverview conversationId="fern-chat" createdAt={1000} updatedAt={9000} />)
  await waitFor(() => expect(container.querySelectorAll('.assistant-insight-section')).toHaveLength(3))
  expect(call).toHaveBeenCalledTimes(1)
  expect([...container.querySelectorAll<HTMLElement>('.assistant-insight-section')].map(node => node.dataset.section)).toEqual(['overview', 'timing', 'tools'])
  expect([...container.querySelectorAll('.assistant-insight-heading')].map(node => node.textContent)).toEqual(['Overview', 'Timing', 'Tools'])
  expect(container.querySelector('[data-section="overview"] [data-row="messages"] dd')?.textContent).toBe('6')
  expect(container.querySelector('[data-section="tools"] [data-row="files_read"] dd')?.textContent).toBe('4 calls · 1 failed · 1.2s')
  expect(container.querySelector('[data-section="tokens"]')).toBeNull()
  const heading = container.querySelector<HTMLButtonElement>('[data-section="overview"] .assistant-insight-heading')!
  expect(heading.getAttribute('aria-expanded')).toBe('true')
  fireEvent.click(heading)
  expect(heading.getAttribute('aria-expanded')).toBe('false')
  expect(container.querySelector('[data-section="overview"] .assistant-insight-body')).toBeNull()
})

it('renders the Usage tab as Context, Tokens and Models, with the context bar when the context is known', async () => {
  const usage = { usedTokens: 50_000, windowTokens: 200_000, fraction: 0.25, percent: 25 }
  const { container } = render(<ConversationUsage conversationId="fern-chat" usage={usage} breakdown={{ systemTokens: 1000, toolsTokens: 4000, messageTokens: 45_000 }} />)
  await waitFor(() => expect(container.querySelectorAll('.assistant-insight-section')).toHaveLength(3))
  expect(call).toHaveBeenCalledTimes(1)
  expect([...container.querySelectorAll<HTMLElement>('.assistant-insight-section')].map(node => node.dataset.section)).toEqual(['context', 'tokens', 'models'])
  expect(container.querySelectorAll('[data-section="context"] .assistant-context-segment')).toHaveLength(3)
  expect(container.querySelector('[data-section="tokens"] [data-row="cacheHit"] dd')?.textContent).toBe('80%')
  expect(container.querySelector('[data-section="tokens"] .assistant-insight-value')).toBeNull()
  expect(container.querySelector('[data-section="tokens"] [data-row="total"] dd')?.textContent).toBe('10,300 tok')
  expect([...container.querySelectorAll('[data-section="models"] .assistant-insight-group-head > span:first-child')].map(node => node.textContent)).toEqual(['fern-large', 'moss-small'])
})

it('replaces the unknown context with a note and shows nothing but a note without turns or a conversation', async () => {
  const { container, rerender } = render(<ConversationUsage conversationId="fern-chat" />)
  await waitFor(() => expect(container.querySelector('[data-section="tokens"]')).toBeTruthy())
  expect(container.querySelector('.assistant-insight-section[data-section="context"]')).toBeNull()
  expect(container.querySelector('.assistant-insight-note[data-section="context"]')?.textContent).toBe('Context size is not known yet.')
  rerender(<ConversationUsage />)
  expect(container.querySelector('.assistant-insight-empty')?.textContent).toBe('No turns yet')
  call.mockImplementation(async () => ({ turns: 0, steps: 0, turnUsage: [], messageUsage: {} }))
  rerender(<ConversationUsage conversationId="empty-chat" />)
  await waitFor(() => expect(container.querySelector('.assistant-insight-empty')?.textContent).toBe('No turns yet'))
  expect(container.querySelector('.assistant-insight-section')).toBeNull()
})
