import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { PluginBackendOperationContext } from '@valley/plugin-sdk'
import type { GuardPolicy } from '@valley/plugin-sdk/guard/types'
import { valleyCancellationOf } from '@valley/plugin-sdk/valleyCancellation'
import { SessionCoordinator, type CoordinatorPorts } from '../src/backend/engine/coordinator'
import { ToolRegistry } from '../src/backend/tools/registry'
import { ToolExecutor } from '../src/backend/tools/executor'
import type { ChatStore } from '../src/backend/persistence/chatStore'
import type { TurnSubmission } from '../src/contracts/execution'
import { memoryStore } from './memoryFiles'

const policy: GuardPolicy = { defaultWrite: { decision: 'allow' }, tools: {}, commands: {}, files: { visitMode: 'allow-all-except-blocked', defaultRead: { decision: 'allow' }, defaultWrite: { decision: 'allow' }, allowedToVisit: ['**'], allowedToWrite: ['**'], blocked: [], readOverrides: {}, writeOverrides: {} }, dangerousMode: { enabled: false, scope: 'off' }, pluginPresets: {} }
const submission = (id: string, text: string): TurnSubmission => ({ id, conversationId: 'moss', text, thread: { id: 'moss', title: 'Moss', createdAt: 1, updatedAt: 1, messages: [] } })

/** A turn that writes a note with a non-idempotent tool whose write never answers (the app stops before it does). */
function ports(store: ChatStore, started: () => void) {
  const registry = new ToolRegistry().register({ name: 'write_note', description: 'Write a note', group: 'general', parameters: z.object({ text: z.string() }), output: z.string(), requiredCapabilities: [], effect: 'non-idempotent', timeoutMs: 60000, guardTargets: () => [], execute: async () => { started(); await new Promise<void>(() => {}); return 'never' } })
  const results: unknown[] = []
  const value: CoordinatorPorts = { publish: () => {}, project: async () => {}, run: async (session, turn, controls) => {
    if (turn) await controls.message({ id: turn.id, role: 'user', content: turn.text })
    await controls.state('INFERRING')
    await controls.state('AWAITING_TOOLS', 'write_note')
    const controller = new AbortController()
    controls.signal.addEventListener('abort', () => controller.abort(), { once: true })
    const result = await new ToolExecutor(registry, store).execute({ id: 'k1', name: 'write_note', arguments: { text: 'Forty plots' } }, { conversationId: 'moss', runId: session.runId!, planning: false, state: controls.state, approve: async () => true, operation: { id: 'operation', api: { policy: { read: async () => policy } }, cancellation: valleyCancellationOf(controller) } as unknown as PluginBackendOperationContext })
    results.push(result)
    controls.signal.throwIfAborted()
    await controls.message({ role: 'assistant', content: JSON.stringify(result) })
  } }
  return { ports: value, results }
}

it('recovers from run.json after a restart: the interrupted turn and the queue wait, the uncertain effect is never replayed', async () => {
  const store = memoryStore()
  let started!: () => void
  const writing = new Promise<void>(resolve => { started = resolve })
  const first = ports(store, () => started())
  const before = new SessionCoordinator(store, first.ports)
  await before.enqueue(submission('t1', 'Write the summary'))
  await writing
  await before.enqueue(submission('t2', 'Then list the plots'))
  // The app stops while the write is in flight: its outcome is unknown.
  await before.close()
  expect(first.results).toMatchObject([{ success: false, error: { code: 'INTERRUPTED', outcomeUnknown: true } }])
  const run = JSON.parse(store.memory.text(store.file('moss', 'run.json'))!)
  expect(run).toMatchObject({ state: 'INTERRUPTED', paused: true, currentTurn: { id: 't1' }, queue: [{ id: 't2' }] })
  expect(await store.running()).toEqual(['moss'])

  const files = memoryStore(store.memory)
  let restarted!: () => void
  const second = ports(files, () => restarted())
  const run2 = vi.spyOn(second.ports, 'run')
  const after = new SessionCoordinator(files, second.ports)
  await after.restore()
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(run2).not.toHaveBeenCalled()
  expect(after.snapshot('moss')).toMatchObject({ state: 'INTERRUPTED', paused: true, currentTurn: { id: 't1' }, queue: [{ id: 't2' }] })
  expect(after.snapshot('moss')?.thread?.messages.map(message => message.id)).toEqual(['t1'])
  expect([...(await files.log('moss')).tools.values()]).toMatchObject([{ state: 'UNKNOWN' }])

  // A typed message recovers the chat; the same write with an unknown earlier outcome is refused instead of run again.
  await after.enqueue(submission('t3', 'Write the summary again'))
  await after.steer('moss', 't3')
  await after.waitForTurn('moss', 't3'); await after.waitForTurn('moss', 't2')
  // The interrupted turn is never run again; the queued message follows the new one.
  expect(run2.mock.calls.map(([, turn]) => turn?.id)).toEqual(['t3', 't2'])
  expect(second.results).toMatchObject([{ success: false, error: { code: 'UNKNOWN_PREVIOUS_OUTCOME' } }, { success: false, error: { code: 'UNKNOWN_PREVIOUS_OUTCOME' } }])
  expect(after.snapshot('moss')).toMatchObject({ state: 'IDLE', queue: [] })
  expect(await files.running()).toEqual([])
  await after.close()
})

it('does not read a chat whose turn failed at the next start: the failure is recorded and the marker is gone', async () => {
  const store = memoryStore()
  const failing: CoordinatorPorts = { publish: () => {}, project: async () => {}, run: async (_session, turn, controls) => {
    if (turn) await controls.message({ id: turn.id, role: 'user', content: turn.text })
    await controls.state('INFERRING')
    throw new Error('Provider temporarily unavailable')
  } }
  const before = new SessionCoordinator(store, failing)
  await before.enqueue(submission('t1', 'Count the plots'))
  await expect(before.waitForTurn('moss', 't1')).rejects.toThrow('Provider temporarily unavailable')
  expect(JSON.parse(store.memory.text(store.file('moss', 'run.json'))!)).toMatchObject({ state: 'FAILED', currentTurn: { id: 't1' }, queue: [] })
  expect(await store.running()).toEqual([])
  await before.close()

  const files = memoryStore(store.memory)
  const run = vi.fn<CoordinatorPorts['run']>(async (_session, turn, controls) => { if (turn) await controls.message({ id: turn.id, role: 'user', content: turn.text }); await controls.message({ role: 'assistant', content: 'Forty plots.' }) })
  const after = new SessionCoordinator(files, { publish: () => {}, project: async () => {}, run })
  const reads = files.memory.reads.count
  await after.restore()
  expect(files.memory.reads.count).toBe(reads)
  expect(after.snapshot('moss')).toBeNull()
  // Used again, the chat shows its recorded failure, and a typed message continues it without replaying the failed turn.
  expect(await after.load('moss')).toMatchObject({ state: 'FAILED', paused: true, error: 'Error: Provider temporarily unavailable' })
  await after.enqueue(submission('t2', 'Count them again'))
  await after.steer('moss', 't2')
  await after.waitForTurn('moss', 't2')
  expect(run.mock.calls.map(([, turn]) => turn?.id)).toEqual(['t2'])
  expect(after.snapshot('moss')).toMatchObject({ state: 'IDLE', queue: [] })
  await after.close()
})

it('keeps a large tool result once, in its tool message: the execution record holds the outcome and its size', async () => {
  const store = memoryStore(), big = 'row '.repeat(10_000)
  const registry = new ToolRegistry().register({ name: 'read_rows', description: 'Read rows', group: 'general', parameters: z.object({}), output: z.string(), requiredCapabilities: [], effect: 'read', timeoutMs: 60000, guardTargets: () => [], execute: async () => big })
  const operation = { id: 'operation', api: { policy: { read: async () => policy } }, cancellation: valleyCancellationOf(new AbortController()) } as unknown as PluginBackendOperationContext
  await store.commit('moss', { meta: { id: 'moss', title: 'Moss', createdAt: 1, updatedAt: 1 } })
  const executor = new ToolExecutor(registry, store), context = { conversationId: 'moss', runId: 'run', planning: false, state: async () => {}, approve: async () => true, operation }
  expect(await executor.execute({ id: 'k1', name: 'read_rows', arguments: {} }, context)).toEqual({ success: true, value: big })
  const record = (await memoryStore(store.memory).log('moss')).tools.get('run:k1')!
  expect(record).toMatchObject({ state: 'COMPLETED', resultBytes: JSON.stringify({ success: true, value: big }).length })
  expect(record.result).toBeUndefined()
  expect(store.memory.text(store.file('moss', 'events.jsonl'))!.length).toBeLessThan(2000)
  // The same call of the same run is not run again.
  expect(await executor.execute({ id: 'k1', name: 'read_rows', arguments: {} }, context)).toMatchObject({ success: false, error: { code: 'ALREADY_COMPLETED' } })
})
