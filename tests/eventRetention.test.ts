import { describe, expect, it } from 'vitest'
import { SessionCoordinator } from '../src/backend/engine/coordinator'
import { AssistantRepository, EVENT_RETENTION } from '../src/backend/persistence/repositories'
import type { SessionSnapshot } from '../src/contracts/execution'
import { datasetFixture } from './backendDatasetFixture'

const snapshot = (conversationId: string): SessionSnapshot => ({ conversationId, revision: 0, state: 'IDLE', runId: null, streamingText: '', queue: [], paused: false, error: null, context: null })
const revisions = async (data: ReturnType<typeof datasetFixture>, conversationId: string) => ((await data.dataset('session_events').query({ where: { conversationId }, limit: 10000 })).rows as Array<{ revision: number }>).map(row => row.revision).sort((a, b) => a - b)

describe('session event retention', () => {
  it('keeps only the newest events of a conversation while every commit stays one transaction', async () => {
    const data = datasetFixture(), repository = new AssistantRepository(data), session = snapshot('moss')
    for (let index = 0; index < EVENT_RETENTION + 50; index++) await repository.commit(session, index % 2 ? 'stream' : 'state', { index })
    const kept = await revisions(data, 'moss')
    expect(kept).toHaveLength(EVENT_RETENTION)
    expect(kept[0]).toBe(51)
    expect(kept.at(-1)).toBe(EVENT_RETENTION + 50)
    expect(await data.dataset('sessions').get({ id: 'moss' })).toMatchObject({ revision: EVENT_RETENTION + 50 })
  })

  it('compacts older rows, removes events of deleted conversations and keeps what conversations render', async () => {
    const data = datasetFixture(), repository = new AssistantRepository(data), live = snapshot('fern')
    await repository.commit({ ...live, thread: { id: 'fern', title: 'Farn äöü', createdAt: 1, updatedAt: 1, messages: [{ role: 'user', content: 'Moos' }, { role: 'assistant', content: 'Farn' }] } }, 'message', {})
    await data.transaction([{ dataset: 'sessions', operation: 'update', key: { id: 'fern' }, values: { revision: 300 } }])
    const legacy = (conversationId: string, revision: number) => ({ dataset: 'session_events', operation: 'insert' as const, values: { id: crypto.randomUUID(), conversationId, state: 'stream', revision, payload: { revision }, updatedAt: 1 } })
    await data.transaction([...Array.from({ length: 299 }, (_, index) => legacy('fern', index + 2)), ...Array.from({ length: 40 }, (_, index) => legacy('deleted-chat', index + 1))])
    const before = { session: await data.dataset('sessions').get({ id: 'fern' }), messages: await data.dataset('session_messages').query({ where: { conversationId: 'fern' } }) }
    expect(await repository.compactEvents()).toEqual({ removed: 40 + 100 })
    expect(await revisions(data, 'deleted-chat')).toEqual([])
    const kept = await revisions(data, 'fern')
    expect(kept).toHaveLength(EVENT_RETENTION)
    expect(kept[0]).toBe(101)
    expect({ session: await data.dataset('sessions').get({ id: 'fern' }), messages: await data.dataset('session_messages').query({ where: { conversationId: 'fern' } }) }).toEqual(before)
    expect((await repository.session('fern'))?.session.thread?.messages.map(message => message.content)).toEqual(['Moos', 'Farn'])
    expect(await repository.compactEvents()).toEqual({ removed: 0 })
  })

  it('removes a deleted conversation together with its retained events', async () => {
    const data = datasetFixture(), repository = new AssistantRepository(data)
    const coordinator = new SessionCoordinator(repository, { publish: () => {}, project: async () => {}, run: async () => {} })
    try {
      await coordinator.initialize({ id: 'lichen', title: 'Flechte', createdAt: 1, updatedAt: 1, messages: [] })
      expect((await revisions(data, 'lichen')).length).toBeGreaterThan(0)
      await coordinator.remove('lichen')
      expect(await revisions(data, 'lichen')).toEqual([])
      expect(await data.dataset('sessions').get({ id: 'lichen' })).toBeNull()
    } finally { await coordinator.close() }
  })
})
