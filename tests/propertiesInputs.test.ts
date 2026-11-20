import { expect, it } from 'vitest'
import recorded from './fixtures/properties-0645102.json'
import { readTrajectory, trajectoryDetail, trajectorySink, trajectoryStatistics } from '../src/backend/trajectory/store'
import { SessionCoordinator, type CoordinatorPorts } from '../src/backend/engine/coordinator'
import { memoryStore } from './memoryFiles'
import { record, type PropertiesStorage } from './propertiesScenario'

// `recorded` was produced by the same scenario on the dataset storage of 0645102.

it('gives Info, Usage, Step, the conversation chip and the Usage chip the same inputs as before the per-chat folders', async () => {
  const store = memoryStore()
  const storage: PropertiesStorage = {
    sink: () => trajectorySink({ storage: {} as never, rpc: { emit: () => {} } }, store),
    stats: (id, messages) => trajectoryStatistics(id, messages, store),
    read: (id, messages, window) => readTrajectory(id, messages, window, store),
    detail: (id, entry, messages) => trajectoryDetail(id, entry, messages, store),
    context: async (id, usage, messages) => {
      const ports: CoordinatorPorts = { publish: () => {}, project: async () => {}, run: async (_session, _turn, controls) => { await controls.context(usage) } }
      const first = new SessionCoordinator(store, ports)
      await first.enqueue({ id: 'turn', conversationId: id, text: 'Read the moss survey', thread: { id, title: 'Moss', createdAt: 1, updatedAt: 1, messages } })
      await first.waitForTurn(id, 'turn'); await first.close()
      // A restarted backend reads the chat from its folder alone.
      const restored = new SessionCoordinator(memoryStore(store.memory), ports)
      await restored.restore()
      const context = (await restored.load(id))?.context ?? null
      await restored.close()
      return context
    }
  }
  expect(await record(storage)).toEqual(recorded)
})
