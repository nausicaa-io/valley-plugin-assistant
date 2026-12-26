import * as React from 'react'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MainWorkspaceViewProps } from '@valley/plugin-sdk'
import { createMockValleyApi } from './mock'
import { memoryStore } from './memoryFiles'
import config from '../config.json'
import { register } from '../src/index'
import { getStore } from '../src/store'
import { setAssistantWorkspaceView } from '../src/workspaceView'
import { budgetHold, usageBudgetHandlers, type AssistantUsageSummary } from '../src/backend/usageBudgets'
import { clearTrajectory, trajectorySink } from '../src/backend/trajectory/store'
import type { StoredTrajectoryRecord } from '../src/trajectory/types'

let dispose: (() => unknown) | undefined
afterEach(async () => { cleanup(); setAssistantWorkspaceView('chat'); await dispose?.(); dispose = undefined })

const model = (conversationId: string, id: string, inputTokens: number, outputTokens: number, startedAt = Date.now()): StoredTrajectoryRecord =>
  ({ id, conversationId, turnId: 'run-1', turnStartedAt: startedAt, startedAt, position: 1, kind: 'model', state: 'completed', text: 'Moss counted.', model: 'claude-sonnet-5-6', options: { provider: 'anthropic' }, inputTokens, outputTokens })

/** A store with two chats and the handlers the page calls; `record` writes a turn's model call the way a run does. */
async function fixture() {
  const store = memoryStore()
  for (const id of ['moss', 'tg-telegram-42']) await store.commit(id, { meta: { id, title: `Survey ${id}`, createdAt: 1, updatedAt: 1, messageCount: 2 }, messages: [{ role: 'user', content: 'Count the moss' }] })
  const sink = trajectorySink({ storage: {} as never, rpc: { emit: () => {} } as never }, store)
  const handlers = usageBudgetHandlers('/realm', {} as never, () => store)
  return { store, record: (value: StoredTrajectoryRecord) => sink.write(value), handlers, summary: () => handlers['usage.summary'](undefined) as Promise<AssistantUsageSummary> }
}

describe('usage and budgets from the chats\' own trajectory files', () => {
  it('counts each recorded model call once, by its latest line, over every chat', async () => {
    const test = await fixture()
    expect((await test.summary()).month).toMatchObject({ calls: 0, inputTokens: 0 })
    await test.record({ ...model('moss', 'r1', 0, 0), state: 'running' })
    await test.record(model('moss', 'r1', 1200, 80))
    await test.record({ ...model('moss', 'r2', 0, 0), kind: 'tool', toolName: 'file_read' })
    await test.record(model('tg-telegram-42', 'r1', 300, 20))
    const summary = await test.summary()
    expect(summary.month).toMatchObject({ calls: 2, inputTokens: 1500, outputTokens: 100 })
    expect(summary.month.estimatedCostUsd).toBeCloseTo((1500 * 3 + 100 * 15) / 1_000_000, 10)
    expect(summary.byModel).toEqual([expect.objectContaining({ provider: 'anthropic', model: 'claude-sonnet-5-6', calls: 2 })])
    expect(summary.byConversation.map(row => [row.conversationId, row.title, row.inputTokens])).toEqual([['moss', 'Survey moss', 1200], ['tg-telegram-42', 'Survey tg-telegram-42', 300]])
  })

  it('reads only the lines appended since the last summary, and starts over after the chat is cleared', async () => {
    const test = await fixture()
    await test.record(model('moss', 'r1', 1200, 80))
    await test.summary()
    test.store.memory.reads.bytes = 0
    await test.record(model('moss', 'r2', 100, 10))
    const appended = test.store.memory.text(test.store.file('moss', 'trajectory.jsonl'))!.split('\n')[1].length + 1
    expect((await test.summary()).month).toMatchObject({ calls: 2, inputTokens: 1300 })
    expect(test.store.memory.reads.bytes).toBe(appended)
    await clearTrajectory('moss', undefined, test.store)
    await test.record(model('moss', 'r3', 7, 1))
    expect((await test.summary()).month).toMatchObject({ calls: 1, inputTokens: 7, outputTokens: 1 })
  })

  it('keeps the budget in budgets.json, reports a reached cap and counts from the last reset', async () => {
    const test = await fixture()
    await test.record(model('moss', 'r1', 1200, 80, Date.now() - 1000))
    const capped = await test.handlers['budget.set']({ monthlyTokens: 1000, behavior: 'pause' }) as AssistantUsageSummary
    expect(capped.status).toMatchObject({ exceeded: true, behavior: 'pause', percentUsed: 128 })
    expect(JSON.parse(test.store.memory.text(`${test.store.base}/budgets.json`)!)).toEqual({ monthlyTokens: 1000, behavior: 'pause' })
    const reset = await test.handlers['usage.reset'](undefined) as AssistantUsageSummary
    expect(reset.status.exceeded).toBe(false)
    expect(reset.budget).toMatchObject({ monthlyTokens: 1000, behavior: 'pause' })
    expect(reset.allTime.calls).toBe(0)
  })

  it('never counts a model without a known price as free, and says which one it is', async () => {
    const test = await fixture()
    await test.record({ ...model('moss', 'r1', 1_000_000, 100_000), model: 'fern-1', options: { provider: 'meadow' } })
    await test.record({ ...model('moss', 'r2', 1_000_000, 100_000), model: 'fern-local', options: { provider: 'ollama' } })
    const summary = await test.handlers['budget.set']({ monthlyCostUsd: 4, behavior: 'pause' }) as AssistantUsageSummary
    expect(summary.month.estimatedCostUsd).toBeCloseTo(3 + 1.5, 10)
    expect(summary.byModel.map(row => [row.model, row.unpriced ?? false])).toEqual(expect.arrayContaining([['fern-1', true], ['fern-local', false]]))
    expect(summary.status).toMatchObject({ exceeded: true, reason: 'The monthly spend cap of $4.00 (estimated) is reached.' })
    expect(await budgetHold(test.store, { conversationId: 'moss', settle: async () => {} })).toBe(summary.status.reason)
  })

  it('holds nothing back without a cap, below it, when it only warns, or for an earlier month', async () => {
    const test = await fixture()
    await test.record(model('moss', 'r1', 1200, 80, Date.now() - 40 * 24 * 60 * 60 * 1000))
    await test.record(model('tg-telegram-42', 'r1', 300, 20))
    for (const budget of [{ behavior: 'pause' }, { monthlyTokens: 1000, behavior: 'pause' }, { monthlyTokens: 100, behavior: 'warn' }]) {
      await test.handlers['budget.set'](budget)
      expect(await budgetHold(test.store, { conversationId: 'moss', settle: async () => {} })).toBeUndefined()
    }
  })

  it('shows a recorded turn in the budget view', async () => {
    const test = await fixture()
    await test.record(model('moss', 'r1', 1200, 80))
    const mock = createMockValleyApi({ manifest: { id: 'assistant' } })
    const original = mock.api.backend.call
    mock.api.backend.call = vi.fn(async (method: string, payload: unknown) => test.handlers[method] ? test.handlers[method](payload) : original(method, payload)) as typeof mock.api.backend.call
    dispose = register(mock.api)
    await getStore(mock.api).whenReady
    const Page = new Map(vi.mocked(mock.api.registerView).mock.calls).get(config.uiSlots.main_workspace) as React.ComponentType<MainWorkspaceViewProps>
    const view = render(<Page navigation={{ setController: vi.fn() }} />)
    act(() => setAssistantWorkspaceView('budget'))
    await waitFor(() => expect(view.container.querySelector('.assistant-ws-mono')).toHaveTextContent('1.3K tok'))
  })
})
