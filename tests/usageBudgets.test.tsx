import * as React from 'react'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MainWorkspaceViewProps } from '@valley/plugin-sdk'
import { createMockValleyApi } from './mock'
import { memoryStore } from './memoryFiles'
import { PageView, register } from '../src/index'
import { getStore } from '../src/store'
import { setAssistantWorkspaceView } from '../src/workspaceView'
import { budgetHold, keepUsage, recordRequest, usageBudgetHandlers, type AssistantUsageSummary } from '../src/backend/usageBudgets'
import { clearTrajectory, trajectorySink } from '../src/backend/trajectory/store'
import type { StoredTrajectoryRecord } from '../src/trajectory/types'

let dispose: (() => unknown) | undefined
afterEach(async () => { cleanup(); setAssistantWorkspaceView('chat'); await dispose?.(); dispose = undefined })

const model = (conversationId: string, id: string, inputTokens: number, outputTokens: number, startedAt = Date.now()): StoredTrajectoryRecord =>
  ({ id, conversationId, turnId: 'run-1', turnStartedAt: startedAt, startedAt, position: 1, kind: 'model', state: 'completed', text: 'Moss counted.', model: 'claude-sonnet-5-6', options: { provider: 'anthropic' }, inputTokens, outputTokens })

/** A store with two chats and the handlers the page calls; `record` writes a turn's model call the way a run does. */
async function fixture() {
  const store = memoryStore()
  for (const id of ['moss', 'tg-telegram-42']) await store.commit(id, { meta: { id, title: `Survey ${id}`, createdAt: 1, updatedAt: Date.now(), messageCount: 2 }, messages: [{ role: 'user', content: 'Count the moss' }] })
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

  it('reads only the lines appended since the last summary, and keeps counting what a cleared chat used', async () => {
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
    const summary = await test.summary()
    expect(summary.month).toMatchObject({ calls: 3, inputTokens: 1307, outputTokens: 91 })
    // The chat itself shows only what it still holds.
    expect(summary.byConversation).toEqual([expect.objectContaining({ conversationId: 'moss', calls: 1, inputTokens: 7 })])
  })

  it('counts a call once that is both kept and still in its chat, and keeps neither the chat nor its words', async () => {
    const test = await fixture(), chat = 'tg-telegram-42'
    await test.record(model(chat, 'r1', 1200, 80))
    await test.record(model('moss', 'r1', 300, 20))
    // A deletion that was undone: the calls are kept, and the chat has its files again.
    await keepUsage(test.store, chat); await keepUsage(test.store, chat)
    expect((await test.summary()).month).toMatchObject({ calls: 2, inputTokens: 1500, outputTokens: 100 })
    const [file] = test.store.memory.tree(`${test.store.base}/usage`), kept = test.store.memory.text(`${test.store.base}/usage/${file}`)!
    expect(file).toMatch(/^\d{4}-\d{2}\.jsonl$/)
    expect(kept.trim().split('\n').map(line => JSON.parse(line))).toEqual([{ id: expect.stringMatching(/^[0-9a-f]{32}$/), at: expect.any(Number), provider: 'anthropic', model: 'claude-sonnet-5-6', input: 1200, output: 80, cached: 0 }])
    await test.store.files.remove(test.store.dir(chat)); test.store.invalidate(chat)
    expect((await test.summary()).month).toMatchObject({ calls: 2, inputTokens: 1500 })
  })

  it('clears nothing when the calls cannot be kept', async () => {
    const test = await fixture()
    await test.record(model('moss', 'r1', 1200, 80))
    vi.spyOn(test.store.files, 'append').mockRejectedValueOnce(new Error('Disk full'))
    await expect(clearTrajectory('moss', undefined, test.store)).rejects.toThrow('Disk full')
    expect((await test.summary()).month).toMatchObject({ calls: 1, inputTokens: 1200 })
  })

  it('counts a call outside a chat, by estimate where the provider reported nothing', async () => {
    const test = await fixture(), request = { provider: 'anthropic', model: 'claude-sonnet-5-6', messages: [{ role: 'user' as const, content: 'Name this chat about moss.' }] }
    await recordRequest(test.store, request, { inputTokens: 40, outputTokens: 5 }, { text: 'Moss survey' })
    expect((await test.summary()).month).toMatchObject({ calls: 1, inputTokens: 40, outputTokens: 5 })
    await recordRequest(test.store, request, { inputTokens: 0, outputTokens: 0 }, { text: 'Moss survey' })
    const { month, byConversation } = await test.summary()
    expect(month.calls).toBe(2)
    expect(month.inputTokens).toBeGreaterThan(40); expect(month.outputTokens).toBeGreaterThan(5)
    expect(byConversation).toEqual([])
  })

  it('does not count a refused request as a call, but one that broke off after it began to answer', async () => {
    const test = await fixture()
    await test.record({ ...model('moss', 'r1', 0, 0), state: 'running' })
    await test.record({ ...model('moss', 'r1', 0, 0), state: 'failed' })
    await test.record({ ...model('moss', 'r2', 0, 0), state: 'cancelled' })
    const refused = await test.summary()
    expect(refused.month.calls).toBe(0); expect(refused.byModel).toEqual([]); expect(refused.byConversation).toEqual([])
    await test.record({ ...model('moss', 'r3', 0, 0), state: 'failed', estimated: { input: 900, output: 60 } })
    await test.record({ ...model('moss', 'r4', 100, 10), state: 'cancelled' })
    expect((await test.summary()).month).toMatchObject({ calls: 2, inputTokens: 1000, outputTokens: 70 })
  })

  it('counts the estimate of a recorded call only where the provider reported no tokens', async () => {
    const test = await fixture()
    await test.record({ ...model('moss', 'r1', 0, 0), estimated: { input: 900, output: 60 } })
    await test.record({ ...model('moss', 'r2', 100, 10), estimated: { input: 900, output: 60 } })
    const { month, byModel } = await test.summary()
    expect(month).toMatchObject({ calls: 2, inputTokens: 1000, outputTokens: 70 })
    expect(byModel).toEqual([expect.objectContaining({ calls: 2, tokensEstimated: true })])
  })

  it('marks no model as estimated whose provider reported every token', async () => {
    const test = await fixture()
    await test.record({ ...model('moss', 'r1', 100, 10), estimated: { input: 900, output: 60 } })
    expect((await test.summary()).byModel[0]).not.toHaveProperty('tokensEstimated')
  })

  it('takes a missing budget file for no budget, and never a damaged one', async () => {
    const test = await fixture(), file = `${test.store.base}/budgets.json`
    expect(await budgetHold(test.store)).toBeUndefined()
    // Fields of another version are no damage.
    await test.store.files.write(file, '{"schemaVersion": 1, "budgets": []}')
    expect(await budgetHold(test.store)).toBeUndefined()
    await test.store.files.write(file, '{"monthlyTokens": 10')
    const reason = 'The budget settings cannot be read. Set the budget again below; until then no model is asked.'
    expect(await budgetHold(test.store)).toBe(reason)
    expect((await test.summary()).status).toMatchObject({ exceeded: true, reason })
    await expect(test.handlers['usage.reset'](undefined)).rejects.toThrow(reason)
    // Setting it again repairs it; from then on the last budget written stands in for a damaged file.
    await test.handlers['budget.set']({ monthlyTokens: 100, behavior: 'pause' })
    expect(await budgetHold(test.store)).toBeUndefined()
    await test.record(model('moss', 'r1', 1200, 80))
    await test.store.files.write(file, '')
    expect(await budgetHold(test.store)).toBe('The monthly cap of 100 tokens is reached.')
  })

  it('lets no call through when the budget file cannot be read at all', async () => {
    const test = await fixture()
    vi.spyOn(test.store.files, 'read').mockRejectedValueOnce(new Error('Folder unavailable'))
    await expect(budgetHold(test.store)).rejects.toThrow('Folder unavailable')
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
    const mock = createMockValleyApi()
    const original = mock.api.backend.call
    mock.api.backend.call = vi.fn(async (method: string, payload: unknown) => test.handlers[method] ? test.handlers[method](payload) : original(method, payload)) as typeof mock.api.backend.call
    dispose = register(mock.api)
    await getStore(mock.api).whenReady
    const Page = PageView as React.ComponentType<MainWorkspaceViewProps>
    const view = render(<Page navigation={{ setController: vi.fn() }} />)
    act(() => setAssistantWorkspaceView('budget'))
    await waitFor(() => expect(view.container.querySelector('.assistant-ws-mono')).toHaveTextContent('1.3K tok'))
    act(() => setAssistantWorkspaceView('usage'))
    await waitFor(() => expect(view.container.querySelector('.assistant-ws-table-row .assistant-ws-row-sub')).toHaveTextContent('anthropic · 1 calls'))
    expect(view.container).not.toHaveTextContent('tokens partly estimated')
  })

  it('marks a model whose tokens are estimated in the usage view', async () => {
    const test = await fixture()
    await test.record({ ...model('moss', 'r1', 0, 0), estimated: { input: 900, output: 60 } })
    const mock = createMockValleyApi()
    const original = mock.api.backend.call
    mock.api.backend.call = vi.fn(async (method: string, payload: unknown) => test.handlers[method] ? test.handlers[method](payload) : original(method, payload)) as typeof mock.api.backend.call
    dispose = register(mock.api)
    await getStore(mock.api).whenReady
    const Page = PageView as React.ComponentType<MainWorkspaceViewProps>
    const view = render(<Page navigation={{ setController: vi.fn() }} />)
    act(() => setAssistantWorkspaceView('usage'))
    await waitFor(() => expect(view.container.querySelector('.assistant-ws-table-row .assistant-ws-row-sub')).toHaveTextContent('anthropic · 1 calls · tokens partly estimated'))
  })
})
