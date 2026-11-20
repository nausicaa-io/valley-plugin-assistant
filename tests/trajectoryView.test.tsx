import * as React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { initRuntime } from '../src/runtime'
import { initLocalization } from '../src/localization'
import { TrajectoryView } from '../src/trajectory/TrajectoryView'
import { selectionStore } from '../src/trajectory/selection'
import type { ConversationStatistics, TrajectoryRecord } from '../src/trajectory/types'
import { createMockValleyApi } from './mock'

const base = { conversationId: 'fern-chat', state: 'completed' as const }
const log: TrajectoryRecord[] = [
  { ...base, id: 'a0', turnId: 'run-a', turnStartedAt: 1000, position: 0, kind: 'user', text: 'Water the fern', messageId: 'u1', attachments: 2, startedAt: 1000, completedAt: 1000 },
  { ...base, id: 'a1', turnId: 'run-a', turnStartedAt: 1000, position: 1, kind: 'context', source: 'instructions', text: 'Keep replies short.', startedAt: 1000, completedAt: 1004 },
  { ...base, id: 'a2', turnId: 'run-a', turnStartedAt: 1000, position: 2, kind: 'model', text: '', callIds: ['c1'], model: 'fixture-model', startedAt: 1004, firstTokenAt: 1304, completedAt: 1804, inputTokens: 1200, outputTokens: 50 },
  { ...base, id: 'a3', turnId: 'run-a', turnStartedAt: 1000, position: 3, kind: 'tool', text: 'command_execute', toolName: 'command_execute', callId: 'c1', modelRecordId: 'a2', argumentsPreview: '{"command":"files.write"}', resultPreview: 'Saved fern.md', startedAt: 1804, completedAt: 1904 },
  { ...base, id: 'a4', turnId: 'run-a', turnStartedAt: 1000, position: 4, kind: 'model', text: 'The fern note is updated.', model: 'fixture-model', startedAt: 1904, completedAt: 2404 },
  { ...base, id: 'b0', turnId: 'run-b', turnStartedAt: 9000, position: 0, kind: 'user', text: 'And the moss?', messageId: 'u2', startedAt: 9000, completedAt: 9000 },
  { ...base, id: 'b1', turnId: 'run-b', turnStartedAt: 9000, position: 1, kind: 'tool', state: 'failed', text: 'command_list', toolName: 'command_list', argumentsPreview: '{}', resultPreview: 'Catalog unavailable', startedAt: 9010, completedAt: 9020 }
]

let call: ReturnType<typeof vi.fn>
const listeners = new Map<string, (payload: unknown) => void>()
beforeEach(() => {
  const { api } = createMockValleyApi()
  listeners.clear()
  call = vi.fn(async (method: string, input: { id?: string; offset?: number }) => {
    if (method === 'trajectory.read') return input.offset ? { records: log.slice(4), total: log.length } : { records: log.slice(0, 4), total: log.length, nextOffset: 4 }
    if (method === 'trajectory.detail') return { input: `input of ${input.id}`, output: `output of ${input.id}` }
    if (method === 'trajectory.stats') return { turns: 2, steps: 4, totalTokens: 1250, tokensPerSecond: 100, turnUsage: [], messageUsage: { u1: 1250 } } satisfies ConversationStatistics
    throw new Error(`Unexpected ${method}`)
  })
  api.backend.call = call as typeof api.backend.call
  api.backend.on = ((event: string, listener: (payload: unknown) => void) => { listeners.set(event, listener); return () => { listeners.delete(event) } }) as typeof api.backend.on
  api.getState = (() => ({ dateFormat: 'YYYY-MM-DD', timeFormat: '24h' })) as unknown as typeof api.getState
  api.subscribe = (() => () => {}) as typeof api.subscribe
  initRuntime(api); initLocalization(api)
  selectionStore().clear()
})
afterEach(cleanup)

const ticks = () => within(screen.getByRole('listbox', { name: 'Trajectory overview' })).getAllByRole('option')
const rows = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>('.assistant-trajectory-record')]

it('renders the toolbar, the three-lane overview and one compact row per record with turn separators', async () => {
  const { container } = render(<TrajectoryView conversationId="fern-chat" />)
  await waitFor(() => expect(rows(container)).toHaveLength(7))
  expect(call).toHaveBeenCalledWith('trajectory.read', { conversationId: 'fern-chat', offset: 4 })
  expect(screen.getByRole('toolbar').querySelectorAll('button')).toHaveLength(3)
  expect(screen.getByRole('button', { name: 'Duration' })).toHaveAttribute('aria-pressed', 'false')
  expect(container.querySelector('.search-field-row .search-field input')).toBeTruthy()
  expect(container.querySelectorAll('.assistant-trajectory-turn')).toHaveLength(2)
  expect(ticks()).toHaveLength(7)
  expect(screen.getAllByRole('option')).toHaveLength(14)
  expect([...container.querySelectorAll('.assistant-trajectory-tick')].map(tick => tick.getAttribute('data-lane'))).toEqual(['0', '0', '1', '2', '1', '0', '2'])
  expect(rows(container).map(row => row.querySelector('.assistant-trajectory-icon')?.getAttribute('data-kind'))).toEqual(['user', 'context', 'model', 'tool', 'model', 'user', 'tool'])
  const tool = rows(container)[3]
  expect(tool.querySelector('.assistant-trajectory-tool-name')?.textContent).toBe('command_execute')
  expect(tool.querySelector('.assistant-trajectory-tool-args')?.textContent).toBe('{"command":"files.write"}')
  expect(tool.querySelector('.assistant-trajectory-tool-result')?.textContent).toBe('Saved fern.md')
  expect(within(rows(container)[2]).getByText('(tool call only)')).toBeTruthy()
  expect(rows(container)[6]).toHaveAttribute('data-state', 'failed')
})

it('hides tool records and turn separators and filters by search text', async () => {
  const { container } = render(<TrajectoryView conversationId="fern-chat" />)
  await waitFor(() => expect(rows(container)).toHaveLength(7))
  fireEvent.click(screen.getByRole('button', { name: 'Calls' }))
  expect(rows(container)).toHaveLength(5)
  fireEvent.click(screen.getByRole('button', { name: 'Turns' }))
  expect(container.querySelectorAll('.assistant-trajectory-turn')).toHaveLength(0)
  fireEvent.click(screen.getByRole('button', { name: 'Calls' }))
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'MOSS' } })
  expect(rows(container).map(row => row.dataset.recordId)).toEqual(['b0'])
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'nothing like this' } })
  expect(screen.getByText('No matching steps')).toBeTruthy()
  fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Escape' })
  expect(rows(container)).toHaveLength(7)
})

it('selects a step by click and keyboard, marks its row and tick, moves with the arrows, reveals the step tab and clears with Escape', async () => {
  const reveal = vi.fn()
  const { container } = render(<TrajectoryView conversationId="fern-chat" onReveal={reveal} />)
  await waitFor(() => expect(rows(container)).toHaveLength(7))
  const row = (index: number) => rows(container)[index].querySelector<HTMLElement>('.assistant-trajectory-row')!
  fireEvent.click(row(3))
  expect(selectionStore().get()).toMatchObject({ conversationId: 'fern-chat', recordId: 'a3', tab: 'summary' })
  expect(row(3).getAttribute('aria-selected')).toBe('true')
  expect(rows(container)[3].hasAttribute('data-selected')).toBe(true)
  expect(ticks()[3].hasAttribute('data-selected')).toBe(true)
  expect(reveal).toHaveBeenCalledTimes(1)
  expect(container.querySelector('.assistant-trajectory-detail')).toBeNull()
  expect(call).not.toHaveBeenCalledWith('trajectory.detail', expect.anything())
  fireEvent.keyDown(row(3), { key: 'ArrowDown' })
  expect(selectionStore().get().recordId).toBe('a4')
  await waitFor(() => expect(document.activeElement).toBe(row(4)))
  fireEvent.keyDown(row(4), { key: 'ArrowUp' })
  fireEvent.keyDown(row(3), { key: 'ArrowUp' })
  expect(selectionStore().get().recordId).toBe('a2')
  expect(reveal).toHaveBeenCalledTimes(1)
  fireEvent.keyDown(row(2), { key: 'End' })
  expect(selectionStore().get().recordId).toBe('b1')
  fireEvent.keyDown(row(0), { key: 'Enter' })
  expect(selectionStore().get().recordId).toBe('a0')
  expect(reveal).toHaveBeenCalledTimes(2)
  fireEvent.keyDown(row(0), { key: 'Escape' })
  expect(selectionStore().get().recordId).toBeUndefined()
  expect(rows(container).some(value => value.hasAttribute('data-selected'))).toBe(false)
})

it('follows a selection made in the step tab, showing hidden calls again', async () => {
  const { container } = render(<TrajectoryView conversationId="fern-chat" />)
  await waitFor(() => expect(rows(container)).toHaveLength(7))
  fireEvent.click(screen.getByRole('button', { name: 'Calls' }))
  expect(rows(container)).toHaveLength(5)
  act(() => { selectionStore().select('fern-chat', 'b1', ['summary']) })
  await waitFor(() => expect(rows(container).find(value => value.dataset.recordId === 'b1')?.hasAttribute('data-selected')).toBe(true))
  expect(screen.getByRole('button', { name: 'Calls' })).toHaveAttribute('aria-pressed', 'true')
  act(() => { selectionStore().select('moss-chat', 'b1', ['summary']) })
  expect(rows(container).some(value => value.hasAttribute('data-selected'))).toBe(false)
})

it('moves focus to a record from its overview tick by pointer and keyboard', async () => {
  const { container } = render(<TrajectoryView conversationId="fern-chat" />)
  await waitFor(() => expect(rows(container)).toHaveLength(7))
  fireEvent.click(ticks()[3])
  await waitFor(() => expect(document.activeElement).toBe(rows(container)[3].querySelector('.assistant-trajectory-row')))
  fireEvent.click(screen.getByRole('button', { name: 'Calls' }))
  const track = screen.getByRole('listbox', { name: 'Trajectory overview' })
  track.focus()
  fireEvent.keyDown(track, { key: 'End' })
  expect(track.getAttribute('aria-activedescendant')).toBe(ticks()[6].id)
  fireEvent.keyDown(track, { key: 'Enter' })
  await waitFor(() => expect(document.activeElement).toBe(rows(container).find(row => row.dataset.recordId === 'b1')?.querySelector('.assistant-trajectory-row')))
  expect(screen.getByRole('button', { name: 'Calls' })).toHaveAttribute('aria-pressed', 'true')
})

it('reveals the record a tick points at through a plain focus, which the host scroll panel follows', async () => {
  const { container } = render(<TrajectoryView conversationId="fern-chat" />)
  await waitFor(() => expect(rows(container)).toHaveLength(7))
  const focus = vi.spyOn(HTMLElement.prototype, 'focus')
  fireEvent.click(ticks()[5])
  const target = rows(container).find(row => row.dataset.recordId === 'b0')!.querySelector<HTMLElement>('.assistant-trajectory-row')!
  await waitFor(() => expect(document.activeElement).toBe(target))
  const call = focus.mock.contexts.findIndex(element => element === target)
  expect(call).toBeGreaterThanOrEqual(0)
  expect(focus.mock.calls[call][0]?.preventScroll).toBeUndefined()
  focus.mockRestore()
})

it('zooms the overview with the wheel and the keyboard and leaves wheel input alone once everything fits', async () => {
  const steps: TrajectoryRecord[] = Array.from({ length: 40 }, (_, index) => ({ ...base, id: `s${index}`, turnId: 'run-0', turnStartedAt: 0, position: index, kind: index ? 'tool' : 'user', text: `step ${index}` }))
  call.mockImplementation(async (method: string) => method === 'trajectory.read' ? { records: steps, total: steps.length } : null)
  const { container } = render(<TrajectoryView conversationId="fern-chat" />)
  await waitFor(() => expect(rows(container)).toHaveLength(40))
  const track = screen.getByRole('listbox', { name: 'Trajectory overview' })
  track.getBoundingClientRect = () => ({ left: 0, top: 0, width: 700, height: 74, right: 700, bottom: 74, x: 0, y: 0 }) as DOMRect
  const wheel = (init: WheelEventInit) => { const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init }); act(() => { track.dispatchEvent(event) }); return event }
  expect(wheel({ deltaY: 120, clientX: 350 }).defaultPrevented).toBe(false)
  expect(wheel({ deltaX: 80 }).defaultPrevented).toBe(false)
  expect(track.hasAttribute('data-zoomed')).toBe(false)
  const ticks = () => [...container.querySelectorAll<HTMLElement>('.assistant-trajectory-tick')].map(tick => tick.style.width)
  const before = ticks()
  expect(wheel({ deltaY: -400, clientX: 350 }).defaultPrevented).toBe(true)
  expect(track.hasAttribute('data-zoomed')).toBe(true)
  expect(parseFloat(ticks()[0])).toBeGreaterThan(parseFloat(before[0]))
  expect(wheel({ deltaX: 80 }).defaultPrevented).toBe(true)
  fireEvent.keyDown(track, { key: '0' })
  expect(track.hasAttribute('data-zoomed')).toBe(false)
  expect(ticks()).toEqual(before)
  fireEvent.keyDown(track, { key: '+' })
  expect(track.hasAttribute('data-zoomed')).toBe(true)
  fireEvent.keyDown(track, { key: '-' })
  expect(track.hasAttribute('data-zoomed')).toBe(false)
  for (let step = 0; step < 30; step++) wheel({ deltaY: -400, clientX: 700 })
  expect(parseFloat(ticks()[0])).toBeCloseTo(100 / 8, 6)
  expect(wheel({ deltaY: -400, clientX: 700 }).defaultPrevented).toBe(true)
})

it('keeps the sequence view and marks Duration unavailable when no step has a recorded duration', async () => {
  call.mockImplementation(async (method: string) => method === 'trajectory.read' ? { records: [{ ...base, id: 'd1', turnId: 'old', turnStartedAt: 5, position: 0, kind: 'user', text: 'Hello', derived: true, startedAt: 5 }, { ...base, id: 'd2', turnId: 'old', turnStartedAt: 5, position: 1, kind: 'model', text: 'Hi', derived: true, startedAt: 9 }], total: 2 } : null)
  const { container } = render(<TrajectoryView conversationId="fern-chat" />)
  await waitFor(() => expect(rows(container)).toHaveLength(2))
  const toggle = screen.getByRole('button', { name: 'Duration' })
  expect(toggle).toHaveAttribute('aria-disabled', 'true')
  fireEvent.click(toggle)
  expect(toggle).toHaveAttribute('aria-pressed', 'false')
  expect(container.querySelectorAll('.assistant-trajectory-tick')).toHaveLength(2)
})

it('switches the overview to recorded durations and applies live updates while a turn runs', async () => {
  const { container } = render(<TrajectoryView conversationId="fern-chat" />)
  await waitFor(() => expect(rows(container)).toHaveLength(7))
  fireEvent.click(screen.getByRole('button', { name: 'Duration' }))
  expect(screen.getByRole('button', { name: 'Duration' })).toHaveAttribute('aria-pressed', 'true')
  const ticks = [...container.querySelectorAll<HTMLElement>('.assistant-trajectory-tick')]
  expect(ticks.map(tick => tick.style.width)).not.toEqual(ticks.map(() => ticks[0].style.width))
  act(() => listeners.get('trajectory.changed')?.({ conversationId: 'fern-chat', record: { ...base, id: 'b2', turnId: 'run-b', turnStartedAt: 9000, position: 2, kind: 'model', state: 'running', text: '', startedAt: 9030 } }))
  act(() => listeners.get('trajectory.changed')?.({ conversationId: 'other-chat', record: { ...base, id: 'x', turnId: 'x', turnStartedAt: 1, position: 0, kind: 'user', text: 'elsewhere' } }))
  expect(rows(container)).toHaveLength(8)
  expect(rows(container)[7]).toHaveAttribute('data-state', 'running')
  act(() => listeners.get('trajectory.changed')?.({ conversationId: 'fern-chat', record: { ...base, id: 'b2', turnId: 'run-b', turnStartedAt: 9000, position: 2, kind: 'model', text: 'Moss is fine.', startedAt: 9030, completedAt: 9100 } }))
  expect(rows(container)).toHaveLength(8)
  expect(rows(container)[7].textContent).toContain('Moss is fine.')
})

it('follows the part of a long log a host scroll panel shows, reported by marks along the list', async () => {
  const long: TrajectoryRecord[] = Array.from({ length: 600 }, (_, index) => ({ ...base, id: `r${index}`, turnId: 'run-0', turnStartedAt: 0, position: index, kind: 'tool', text: `step ${index}` }))
  call.mockImplementation(async (method: string) => method === 'trajectory.read' ? { records: long, total: long.length } : null)
  let report: (entries: { target: Element; isIntersecting: boolean }[]) => void = () => {}
  const observed: Element[] = []
  const original = window.IntersectionObserver
  window.IntersectionObserver = class { constructor(callback: typeof report) { report = callback } observe(target: Element): void { observed.push(target) } unobserve(): void {} disconnect(): void { observed.length = 0 } } as unknown as typeof IntersectionObserver
  try {
    const { container } = render(<TrajectoryView conversationId="fern-chat" />)
    await waitFor(() => expect(observed.length).toBeGreaterThan(10))
    const marks = observed.filter(mark => Number((mark as HTMLElement).dataset.top) >= 6000 && Number((mark as HTMLElement).dataset.top) <= 6400)
    act(() => report(marks.map(target => ({ target, isIntersecting: true }))))
    const shown = rows(container).map(row => Number(row.dataset.recordId!.slice(1)))
    expect(shown).toContain(Math.floor(6200 / 28))
    expect(shown).not.toContain(0)
    expect(shown.length).toBeLessThan(200)
  } finally { window.IntersectionObserver = original }
})

it('renders only the rows near the viewport of a long log', async () => {
  const long: TrajectoryRecord[] = Array.from({ length: 600 }, (_, index) => ({ ...base, id: `r${index}`, turnId: `run-${Math.floor(index / 20)}`, turnStartedAt: Math.floor(index / 20) * 1000, position: index % 20, kind: index % 20 ? 'tool' : 'user', text: `step ${index}` }))
  call.mockImplementation(async (method: string) => method === 'trajectory.read' ? { records: long, total: long.length } : null)
  const { container } = render(<TrajectoryView conversationId="fern-chat" />)
  await waitFor(() => expect(rows(container).length).toBeGreaterThan(0))
  expect(rows(container).length).toBeLessThan(200)
  expect(parseFloat(container.querySelector<HTMLElement>('.assistant-trajectory-list')!.style.paddingBottom)).toBeGreaterThan(8000)
  expect(ticks()).toHaveLength(600)
})
