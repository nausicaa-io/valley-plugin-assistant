import * as React from 'react'
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { MainWorkspaceViewProps } from '@valley/plugin-sdk'
import { createMockValleyApi } from './mock'
import config from '../config.json'
import { register } from '../src/index'
import { getStore } from '../src/store'
import { composerHint } from '../src/Page'
import type { ConversationStatistics, TrajectoryRecord } from '../src/trajectory/types'
import type { SessionSnapshot } from '../src/contracts/execution'

let dispose: (() => unknown) | undefined
afterEach(async () => { cleanup(); await dispose?.(); dispose = undefined })

const records: TrajectoryRecord[] = [
  { id: 'r0', conversationId: 'meadow', turnId: 'run-1', turnStartedAt: 1, position: 0, kind: 'user', state: 'completed', text: 'List the meadow grasses', messageId: 'u1' },
  { id: 'r1', conversationId: 'meadow', turnId: 'run-1', turnStartedAt: 1, position: 1, kind: 'model', state: 'completed', text: 'Meadow grasses listed.', inputTokens: 1200, outputTokens: 80 }
]
const stats: ConversationStatistics = { turns: 1, steps: 1, inputTokens: 1200, outputTokens: 80, totalTokens: 1280, tokensPerSecond: 40, turnUsage: [{ turnId: 'run-1', userMessageId: 'u1', steps: 1, inputTokens: 1200, outputTokens: 80, totalTokens: 1280 }], messageUsage: { u1: 1280 } }

async function mount(ui: Record<string, unknown> = {}) {
  const mock = createMockValleyApi({ manifest: { id: 'assistant' } })
  Object.assign(mock.api.ui, ui)
  mock.chatThreads.set('meadow', { id: 'meadow', title: 'Meadow notes', createdAt: 1, updatedAt: 1, messages: [{ id: 'u1', role: 'user', content: 'List the meadow grasses', ts: 1 }, { id: 'a1', role: 'assistant', content: 'Meadow grasses listed.', ts: 2 }] })
  let ratings: Record<string, string> = { a1: 'down' }
  const original = mock.api.backend.call
  const call = vi.fn(async (method: string, payload: unknown) => {
    if (method === 'ratings.read') return ratings
    if (method === 'ratings.set') { const { messageId, rating } = payload as { messageId: string; rating: string | null }; ratings = { ...ratings }; if (rating) ratings[messageId] = rating; else delete ratings[messageId]; return ratings }
    return method === 'trajectory.read' ? { records, total: records.length } : method === 'trajectory.stats' ? stats : method === 'trajectory.detail' ? {} : original(method, payload)
  })
  mock.api.backend.call = call as typeof mock.api.backend.call
  dispose = register(mock.api)
  const store = getStore(mock.api)
  await store.whenReady
  await store.openChat('meadow')
  const Page = new Map(vi.mocked(mock.api.registerView).mock.calls).get(config.uiSlots.main_workspace) as React.ComponentType<MainWorkspaceViewProps>
  return { store, Page, call }
}

it('switches between Chat and Trajectory, unmounting the message list and keeping the composer', async () => {
  const { Page, call } = await mount()
  const view = render(<Page navigation={{ setController: vi.fn() }} />)
  expect(await view.findByText('Meadow grasses listed.')).toBeVisible()
  const tabs = view.getAllByRole('tab')
  expect(tabs.map(tab => tab.getAttribute('aria-label'))).toEqual(['Chat', 'Trajectory'])
  expect(tabs.map(tab => tab.getAttribute('data-tooltip'))).toEqual(['Chat', 'Trajectory'])
  expect(tabs.every(tab => tab.querySelector('svg') && !tab.textContent)).toBe(true)
  const head = view.container.querySelector('.assistant-page-head')!
  expect(view.getByRole('tablist').parentElement?.parentElement).toBe(head)
  expect([...view.getByRole('tablist').parentElement!.children].map(child => child.getAttribute('aria-label'))).toEqual(['Search', 'Conversation views'])
  expect(head.classList.contains('has-pane-tabs')).toBe(true)
  expect(view.container.querySelectorAll('[role="tablist"]')).toHaveLength(1)
  expect(tabs[0]).toHaveAttribute('aria-selected', 'true')
  expect(tabs[1]).toHaveAttribute('tabindex', '-1')
  await waitFor(() => expect([...view.container.querySelectorAll('.assistant-composer-meta .assistant-stat-chip')].map(chip => chip.textContent)).toEqual(['1 turn 1 step']))
  expect(view.container.querySelector('.assistant-composer-meta')!.lastElementChild).toBe(view.container.querySelector('.assistant-conversation-chip'))
  expect(call.mock.calls.filter(([method]) => method === 'trajectory.stats')).toHaveLength(1)
  expect(view.container.querySelector('.assistant-msg-meta .assistant-usage-chip')?.textContent).toBe('Usage 1.3K tok')

  tabs[0].focus()
  fireEvent.keyDown(tabs[0], { key: 'ArrowRight' })
  expect(view.getByRole('tab', { name: 'Trajectory' })).toHaveAttribute('aria-selected', 'true')
  expect(document.activeElement).toBe(view.getByRole('tab', { name: 'Trajectory' }))
  expect(view.container.querySelector('.assistant-messages')).toBeNull()
  expect(view.container.querySelector('.assistant-message-markdown')).toBeNull()
  expect(view.getByRole('tabpanel')).toBe(view.container.querySelector('.assistant-trajectory-pane'))
  await waitFor(() => expect(view.container.querySelectorAll('.assistant-trajectory-record')).toHaveLength(2))
  expect(view.getByRole('textbox', { name: 'Message Assistant' })).toBeVisible()

  fireEvent.keyDown(view.getByRole('tab', { name: 'Trajectory' }), { key: 'ArrowLeft' })
  expect(await view.findByText('Meadow grasses listed.')).toBeVisible()
  expect(view.container.querySelector('.assistant-trajectory')).toBeNull()
})

it('shows the waiting line while Valley\'s window asks for this chat, from the session state, and no approval card of its own', async () => {
  const { store, Page } = await mount()
  const view = render(<Page navigation={{ setController: vi.fn() }} />)
  expect(await view.findByText('Meadow grasses listed.')).toBeVisible()
  const accept = (state: SessionSnapshot['state'], revision: number) => act(() => (store as unknown as { acceptSession(session: SessionSnapshot): void })
    .acceptSession({ conversationId: 'meadow', revision, state, runId: 'run-2', streamingText: '', queue: [], paused: false, error: null, context: null }))
  const waiting = () => [...view.container.querySelectorAll('.assistant-run-status')].filter(line => line.textContent === 'Waiting for approval')
  expect(waiting()).toHaveLength(0)
  accept('AWAITING_APPROVAL', 1000)
  await waitFor(() => expect(waiting()).toHaveLength(1))
  expect(view.container.querySelector('.assistant-approval')).toBeNull()
  expect(view.queryByRole('button', { name: /always allow/i })).toBeNull()
  accept('IDLE', 1001)
  await waitFor(() => expect(waiting()).toHaveLength(0))
})

it('gives Valley\'s approval notice the conversation it sits in, so the notice shows that chat\'s approvals', async () => {
  const GuardApproval = vi.fn((_props: { conversationId?: string }) => null)
  const { Page } = await mount({ GuardApproval })
  render(<Page navigation={{ setController: vi.fn() }} />)
  await waitFor(() => expect(GuardApproval).toHaveBeenCalled())
  expect(GuardApproval.mock.calls.at(-1)?.[0]).toMatchObject({ conversationId: 'meadow' })
})

it('rates the reply that ends a turn: up or down, exclusive, off on a second click, read back from the chat', async () => {
  const { Page, call } = await mount()
  const view = render(<Page navigation={{ setController: vi.fn() }} />)
  await view.findByText('Meadow grasses listed.')
  const meta = view.container.querySelector('.assistant-msg.theirs .assistant-msg-meta')!
  const up = within(meta as HTMLElement).getByRole('button', { name: 'Good response' })
  const down = within(meta as HTMLElement).getByRole('button', { name: 'Bad response' })
  await waitFor(() => expect(down).toHaveAttribute('aria-pressed', 'true'))
  expect(up).toHaveAttribute('aria-pressed', 'false')
  expect([...meta.children].map(child => child.className.split(' ').at(-1))).toEqual(['assistant-copy-btn', 'assistant-rate-btn', 'assistant-rate-btn', 'assistant-usage-chip', 'assistant-msg-time'])
  await act(async () => { fireEvent.click(up) })
  expect(up).toHaveAttribute('aria-pressed', 'true')
  expect(down).toHaveAttribute('aria-pressed', 'false')
  await act(async () => { fireEvent.click(up) })
  expect(up).toHaveAttribute('aria-pressed', 'false')
  expect(call.mock.calls.filter(([method]) => method === 'ratings.set').map(([, payload]) => payload)).toEqual([{ conversationId: 'meadow', messageId: 'a1', rating: 'up' }, { conversationId: 'meadow', messageId: 'a1', rating: null }])
  expect(view.container.querySelector('.assistant-msg.mine .assistant-rate-btn')).toBeNull()
  expect(view.container.querySelector('.assistant-msg-meta [aria-label*="branch" i]')).toBeNull()
})

it('keeps the composer one slim row with the controls and chips on the line under it', async () => {
  const { Page } = await mount()
  const view = render(<Page navigation={{ setController: vi.fn() }} />)
  await view.findByText('Meadow grasses listed.')
  const composer = view.container.querySelector('.assistant-composer')!
  const row = composer.querySelector(':scope > .assistant-composer-row')!
  expect([...row.children].map(child => child.className || child.tagName)).toEqual(['assistant-attach-btn', 'INPUT', 'assistant-composer-input', 'assistant-composer-right'])
  const input = view.getByRole('textbox', { name: 'Message Assistant' })
  expect(input).toHaveAttribute('placeholder', '↵ to send, ⇧↵ for a new line')
  expect(input).toHaveAttribute('rows', '1')
  const meta = view.container.querySelector('.assistant-composer-meta')!
  expect(composer.contains(meta)).toBe(false)
  expect(meta.querySelector('.assistant-model-label')).toBeTruthy()
  expect(composer.querySelector('.assistant-model-label, .assistant-stat-chip, .assistant-perm')).toBeNull()
  expect([composerHint(false, false), composerHint(true, true), composerHint(true, false)]).toEqual(['⌘↵ to send, ↵ for a new line', '↵ to queue for later, ⇧↵ for a new line', '⌘↵ to queue for later, ↵ for a new line'])
})

it('shows no switch for a new chat without turns', async () => {
  const { store, Page } = await mount()
  const view = render(<Page navigation={{ setController: vi.fn() }} />)
  await view.findByText('Meadow grasses listed.')
  act(() => { store.newChat() })
  await waitFor(() => expect(view.queryByRole('tablist')).toBeNull())
  expect(view.container.querySelector('.assistant-conversation-stats')).toBeNull()
})

it('finds text in the open chat from the header like To-Do: field in place of the title, count and previous/next', async () => {
  const { Page } = await mount()
  const view = render(<Page navigation={{ setController: vi.fn() }} />)
  expect(await view.findByText('Meadow grasses listed.')).toBeVisible()
  fireEvent.click(view.getByRole('button', { name: 'Search' }))
  const field = view.getByRole('textbox', { name: 'Search' })
  expect(field).toHaveAttribute('placeholder', 'Search messages…')
  expect(view.container.querySelector('.assistant-page-title-wrap')).toBeNull()
  fireEvent.change(field, { target: { value: 'meadow' } })
  const content = () => within(view.container.querySelector<HTMLElement>('.assistant-message-content')!)
  expect(content().getAllByText('List the meadow grasses').length).toBeGreaterThan(0)
  expect(content().getByText('Meadow grasses listed.')).toBeVisible()
  await waitFor(() => expect(view.container.querySelector('.assistant-page-search-count')?.textContent ?? '').toMatch(/^1 of \d+$/))
  const total = Number(view.container.querySelector('.assistant-page-search-count')!.textContent!.split(' of ')[1])
  expect(total).toBeGreaterThanOrEqual(2)
  fireEvent.click(view.getByRole('button', { name: 'Next match' }))
  expect(view.container.querySelector('.assistant-page-search-count')).toHaveTextContent(`2 of ${total}`)
  fireEvent.keyDown(field, { key: 'Enter', shiftKey: true })
  expect(view.container.querySelector('.assistant-page-search-count')).toHaveTextContent(`1 of ${total}`)
  fireEvent.click(view.getByRole('button', { name: 'Previous match' }))
  expect(view.container.querySelector('.assistant-page-search-count')).toHaveTextContent(`${total} of ${total}`)
  fireEvent.change(field, { target: { value: 'orchid' } })
  await waitFor(() => expect(view.container.querySelector('.assistant-page-search-count')).toHaveTextContent('No results'))
  expect(view.getByRole('button', { name: 'Next match' })).toBeDisabled()
  fireEvent.keyDown(field, { key: 'Escape' })
  expect(view.queryByRole('textbox', { name: 'Search' })).toBeNull()
  expect(view.container.querySelector('.assistant-page-title-wrap')).toBeTruthy()
})

it('counts find-in-chat matches in the message text, including Markdown replies the host renders', async () => {
  const { readableText, searchMatches } = await import('../src/Page')
  expect(readableText('Which **music** service? See [the `player`](https://x.test) and *more*.\n- spotify: Spotify')).toBe('Which music service? See the player and more.\nspotify: Spotify')
  const items = [
    { kind: 'message', message: { role: 'user', content: 'open music on a new tab', ts: 1 } },
    { kind: 'message', message: { role: 'assistant', content: 'Which **music** service would you like? Apple Music or other music.', ts: 2 } },
    { kind: 'message', message: { role: 'tool', content: 'music', ts: 3 } }
  ] as Parameters<typeof searchMatches>[0]
  expect(searchMatches(items, 'which music')).toEqual([{ item: 1, occurrence: 0 }])
  expect(searchMatches(items, 'music')).toEqual([{ item: 0, occurrence: 0 }, { item: 1, occurrence: 0 }, { item: 1, occurrence: 1 }, { item: 1, occurrence: 2 }])
  expect(searchMatches(items, '')).toEqual([])
})
