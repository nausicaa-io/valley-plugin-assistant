import { afterEach, describe, expect, it, vi } from 'vitest'
import { initLocalization } from '../src/localization'
import { createMockValleyApi } from './mock'
import { getStore, disposeStore } from '../src/store'
import { SessionCoordinator } from '../src/backend/engine/coordinator'
import { AssistantRepository } from '../src/backend/persistence/repositories'
import { datasetFixture } from './backendDatasetFixture'
import type { TurnSubmission } from '../src/contracts/execution'

afterEach(() => { vi.useRealTimers() })
const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))
const until = async (predicate: () => boolean): Promise<void> => { await vi.waitFor(() => expect(predicate()).toBe(true)) }
const turn = (conversationId: string): TurnSubmission => ({ id: crypto.randomUUID(), conversationId, text: 'Write note', thread: { id: conversationId, title: conversationId, createdAt: 1, updatedAt: 1, messages: [] } })

describe('backend pending approvals', () => {
  it('releases its slot while awaiting approval and reacquires capacity before effects resume', async () => {
    let approve!: () => void, finishOther!: () => void
    const effects: string[] = []
    const coordinator = new SessionCoordinator(new AssistantRepository(datasetFixture()), { publish: vi.fn(), project: async () => {}, run: async (session, _turn, controls) => {
      await controls.state('INFERRING')
      if (session.conversationId === 'waiting') {
        await controls.state('AWAITING_TOOLS')
        await controls.state('AWAITING_APPROVAL')
        await new Promise<void>(resolve => { approve = resolve })
        await controls.state('EXECUTING_TOOLS')
        effects.push('approved')
      } else { effects.push('other'); await new Promise<void>(resolve => { finishOther = resolve }) }
    } }, 1)
    try {
      await coordinator.enqueue(turn('waiting'))
      await until(() => Boolean(approve))
      await coordinator.enqueue(turn('other'))
      await until(() => Boolean(finishOther))
      approve(); await tick()
      expect(effects).toEqual(['other'])
      finishOther()
      await until(() => effects.includes('approved'))
    } finally { await coordinator.close() }
  })
  it('cancels a pending approval on shutdown and never dispatches a late effect', async () => {
    const execute = vi.fn()
    const coordinator = new SessionCoordinator(new AssistantRepository(datasetFixture()), { publish: vi.fn(), project: async () => {}, run: async (_session, _turn, controls) => {
      await controls.state('INFERRING'); await controls.state('AWAITING_TOOLS'); await controls.state('AWAITING_APPROVAL')
      await new Promise<void>(resolve => controls.signal.addEventListener('abort', () => resolve(), { once: true }))
      controls.signal.throwIfAborted()
      execute()
    } })
    await coordinator.enqueue(turn('waiting'))
    await until(() => coordinator.snapshot('waiting')?.state === 'AWAITING_APPROVAL')
    await coordinator.close()
    expect(execute).not.toHaveBeenCalled()
    expect(coordinator.snapshot('waiting')?.state).toBe('INTERRUPTED')
  })
  it('restores interrupted approval sessions without replaying the turn', async () => {
    const repository = new AssistantRepository(datasetFixture())
    const coordinator = new SessionCoordinator(repository, { publish: vi.fn(), project: async () => {}, run: async (_session, _turn, controls) => {
      await controls.state('INFERRING'); await controls.state('AWAITING_TOOLS'); await controls.state('AWAITING_APPROVAL')
      await new Promise<void>(resolve => controls.signal.addEventListener('abort', () => resolve(), { once: true }))
    } })
    await coordinator.enqueue(turn('waiting'))
    await until(() => coordinator.snapshot('waiting')?.state === 'AWAITING_APPROVAL')
    await coordinator.close()
    const run = vi.fn(async () => {})
    const restored = new SessionCoordinator(repository, { publish: vi.fn(), project: async () => {}, run })
    try {
      await restored.restore()
      expect(restored.snapshot('waiting')).toMatchObject({ state: 'INTERRUPTED', paused: true })
      expect(run).not.toHaveBeenCalled()
    } finally { await restored.close() }
  })
})

describe('approvals are answered in Valley\'s window', () => {
  afterEach(async () => { await disposeStore() })
  it('installs no renderer guard runtime and opens no confirmation of its own', async () => {
    const mock = createMockValleyApi()
    initLocalization(mock.api)
    const register = vi.spyOn(mock.api.guard, 'registerRuntime')
    const store = getStore(mock.api)
    vi.spyOn(store, 'newChat').mockImplementation(() => {})
    await store.whenReady
    expect(store.getSnapshot().ready).toBe(true)
    expect(register).not.toHaveBeenCalled()
    expect(mock.api.ui.confirm).not.toHaveBeenCalled()
  })
})
