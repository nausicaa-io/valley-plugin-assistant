import type { PluginBackendOperationContext } from '@valley/plugin-sdk'
import { assertCommandOutput } from '../commandContracts'
import { describe, expect, it, vi } from 'vitest'
import { SessionCoordinator, type CoordinatorPorts } from '../../src/backend/engine/coordinator'
import { guarded, memoryStore } from '../memoryFiles'
import type { TurnSubmission } from '../../src/contracts/execution'

const submission = (conversationId: string, id = crypto.randomUUID()): TurnSubmission => ({ id, conversationId, text: 'Inspect moss', thread: { id: conversationId, title: 'Moss', createdAt: 1, updatedAt: 1, messages: [] } })
const until = async (test: () => boolean) => vi.waitFor(() => expect(test()).toBe(true))
type Store = ReturnType<typeof memoryStore>
// Holds the first run.json write with the given state until released, like storage that stops answering.
const stallSave = (store: Store, state: string) => {
  let release!: () => void, hit = false
  const opened = new Promise<void>(resolve => { release = resolve })
  const original = store.memory.write
  vi.spyOn(store.memory, 'write').mockImplementation(async (file, text) => {
    if (!hit && file.endsWith('/run.json') && JSON.parse(text).state === state) { hit = true; await opened }
    return original(file, text)
  })
  return { release, hit: () => hit }
}
/** The run as saved in the chat folder. */
const durable = async (store: Store, id: string) => { const text = store.memory.text(store.file(id, 'run.json')); return text ? JSON.parse(text) as { state: string; paused: boolean; error: string | null } : null }
/** What a restarted backend reads: a store over the same files without loaded state. */
const reopened = (store: Store) => memoryStore(store.memory)

describe('durable session coordinator', () => {
  it('retains cancelled admission identity after restart and does not resume an unadmitted turn', async () => {
    const repository = memoryStore(), run = vi.fn<CoordinatorPorts['run']>(async () => {})
    const ports = { publish: vi.fn(), project: async () => {}, run }
    const first = new SessionCoordinator(repository, ports)
    const input = { ...submission('pending-admission'), admissionPending: true }
    await first.enqueue(input)
    expect(run).not.toHaveBeenCalled()
    await first.close()
    const restored = new SessionCoordinator(reopened(repository), ports)
    try {
      await restored.restore()
      expect(restored.snapshot(input.conversationId)).toMatchObject({ state: 'FAILED', queue: [], paused: true })
      expect((await reopened(repository).log(input.conversationId)).turns.get(input.id)?.state).toBe('REMOVED')
      await restored.enqueue(input)
      expect(run).not.toHaveBeenCalled()
    } finally { await restored.close() }
  })
  it('holds recovered admitted queue entries for review instead of draining them after a fresh message', async () => {
    const repository = memoryStore(), run = vi.fn<CoordinatorPorts['run']>(async () => {})
    const ports = { publish: vi.fn(), project: async () => {}, run }
    const first = new SessionCoordinator(repository, ports), input = { ...submission('held-admission'), admissionPending: true }
    await first.enqueue(input); await first.stop(input.conversationId)
    await first.acceptAdmission(input.conversationId, input.id, { check: () => {}, step: (_stage, work) => work() })
    await first.close()
    const restored = new SessionCoordinator(reopened(repository), ports)
    try {
      await restored.restore()
      expect(restored.snapshot(input.conversationId)?.queue[0]).toMatchObject({ id: input.id, editing: true, admissionPending: false })
      const fresh = submission(input.conversationId)
      await restored.enqueue(fresh); await restored.steer(input.conversationId, fresh.id)
      await restored.waitForTurn(input.conversationId, fresh.id)
      expect(run).toHaveBeenCalledOnce()
      expect(run.mock.calls[0][1]?.id).toBe(fresh.id)
      expect(restored.snapshot(input.conversationId)?.queue[0]?.id).toBe(input.id)
    } finally { await restored.close() }
  })
  it('publishes a retry notice without saving it and clears it when the reply arrives', async () => {
    const store = memoryStore(), publish = vi.fn()
    let release!: () => void, controlsOf!: Parameters<CoordinatorPorts['run']>[2]
    const coordinator = new SessionCoordinator(store, { publish, project: async () => {}, run: async (_session, _turn, controls) => {
      controlsOf = controls
      await controls.state('INFERRING')
      await controls.retry!({ attempt: 1, max: 2, until: 5000, reason: 'PROVIDER_BUSY' })
      await new Promise<void>(resolve => { release = resolve })
      await controls.message({ id: 'reply', role: 'assistant', content: 'Moss', ts: 1 })
    } })
    await coordinator.enqueue(submission('retry'))
    await until(() => Boolean(release) && coordinator.snapshot('retry')?.retry !== undefined)
    expect(coordinator.snapshot('retry')?.retry).toEqual({ attempt: 1, max: 2, until: 5000, reason: 'PROVIDER_BUSY' })
    assertCommandOutput('command.session.snapshot', {}, coordinator.snapshot('retry'))
    expect(publish.mock.calls.some(([session, event]) => event.type === 'retry' && session.retry?.attempt === 1 && session.thread === undefined)).toBe(true)
    expect(JSON.stringify(await durable(store, 'retry'))).not.toContain('PROVIDER_BUSY')
    release()
    await until(() => coordinator.snapshot('retry')?.state === 'IDLE')
    expect(coordinator.snapshot('retry')?.retry).toBeUndefined()
    expect(controlsOf).toBeTruthy()
    await coordinator.close()
  })
  it('streams separate conversations simultaneously and stops only the selected conversation', async () => {
    const controlsByChat = new Map<string, Parameters<CoordinatorPorts['run']>[2]>()
    let finishFern!: () => void
    const coordinator = new SessionCoordinator(memoryStore(), { publish: vi.fn(), project: async () => {}, run: async (session, _turn, controls) => {
      controlsByChat.set(session.conversationId, controls)
      await controls.state('INFERRING')
      await controls.stream(session.conversationId)
      if (session.conversationId === 'moss') await new Promise<void>(resolve => controls.signal.addEventListener('abort', () => resolve(), { once: true }))
      else await new Promise<void>(resolve => { finishFern = resolve })
    } })
    await coordinator.enqueue(submission('moss'))
    await coordinator.enqueue(submission('fern'))
    await until(() => Boolean(finishFern) && coordinator.snapshot('moss')?.state === 'INFERRING')
    assertCommandOutput('command.session.snapshot', {}, coordinator.snapshot('moss'))
    assertCommandOutput('command.session.submit', {}, coordinator.snapshot('fern'))
    expect(coordinator.snapshot('moss')?.streamingText).toBe('moss')
    expect(coordinator.snapshot('fern')?.streamingText).toBe('fern')
    await coordinator.stop('moss')
    await until(() => coordinator.snapshot('moss')?.state === 'INTERRUPTED')
    expect(controlsByChat.get('fern')!.signal.aborted).toBe(false)
    await controlsByChat.get('fern')!.stream('Fern is still writing')
    expect(coordinator.snapshot('fern')?.streamingText).toBe('Fern is still writing')
    finishFern()
    await until(() => coordinator.snapshot('fern')?.state === 'IDLE')
    await coordinator.close()
  })

  it('keeps a stopped turn\'s partial text as an ordinary reply marked stopped, and a failed turn\'s as part of the error', async () => {
    const store = memoryStore()
    const coordinator = new SessionCoordinator(store, { publish: vi.fn(), project: async () => {}, run: async (session, _turn, controls) => {
      await controls.state('INFERRING')
      await controls.stream(`# The Unfurling of ${session.conversationId}`)
      if (session.conversationId === 'failing') throw new Error('Provider closed the stream')
      await new Promise<void>(resolve => controls.signal.addEventListener('abort', () => resolve(), { once: true }))
    } })
    await coordinator.enqueue(submission('story'))
    await until(() => coordinator.snapshot('story')?.streamingText === '# The Unfurling of story')
    await coordinator.stop('story')
    await until(() => coordinator.snapshot('story')?.state === 'INTERRUPTED')
    const stopped = coordinator.snapshot('story')!.thread!.messages
    expect(stopped.at(-1)).toMatchObject({ role: 'assistant', content: '# The Unfurling of story', stopped: true })
    expect(stopped.at(-1)!.error).toBeUndefined()
    expect(stopped.some(message => message.error || message.failure)).toBe(false)
    expect((await reopened(store).log('story')).messages.at(-1)).toMatchObject({ content: '# The Unfurling of story', stopped: true })
    await coordinator.enqueue(submission('failing'))
    await until(() => coordinator.snapshot('failing')?.state === 'FAILED')
    const failed = coordinator.snapshot('failing')!.thread!.messages
    expect(failed.find(message => message.content === '# The Unfurling of failing')).toMatchObject({ error: true })
    expect(failed.at(-1)).toMatchObject({ error: true, failure: expect.stringContaining('Provider closed the stream') })
    await coordinator.close()
  })

  it('accepts fresh steering while a failed run is still saving its final projection', async () => {
    let release!: () => void
    const saved = new Promise<void>(resolve => { release = resolve })
    const run = vi.fn<CoordinatorPorts['run']>(async () => {})
    run.mockRejectedValueOnce(new Error('Provider unavailable'))
    const project = vi.fn<CoordinatorPorts['project']>(async () => {})
    project.mockImplementationOnce(async () => saved)
    const coordinator = new SessionCoordinator(memoryStore(), { publish: vi.fn(), project, run })
    try {
      await coordinator.enqueue(submission('moss'))
      await until(() => project.mock.calls.length === 1)
      const fresh = submission('moss')
      await coordinator.enqueue(fresh)
      await coordinator.steer('moss', fresh.id)
      expect(coordinator.snapshot('moss')).toMatchObject({ state: 'QUEUED', paused: false, error: null })
      expect(coordinator.snapshot('moss')?.currentTurn).toBeUndefined()
      expect(run).toHaveBeenCalledOnce()
      release()
      await until(() => coordinator.snapshot('moss')?.state === 'IDLE')
      expect(run).toHaveBeenCalledTimes(2)
      expect(run.mock.calls[1][1]?.id).toBe(fresh.id)
    } finally { release(); await coordinator.close() }
  })

  it('releases capacity for a question and reacquires it before continuing', async () => {
    let answer!: () => void, finishOther!: () => void
    const events: string[] = []
    const coordinator = new SessionCoordinator(memoryStore(), { publish: vi.fn(), project: async () => {}, run: async (session, _turn, controls) => {
      await controls.state('INFERRING')
      if (session.conversationId === 'question') {
        await controls.state('AWAITING_QUESTION')
        await new Promise<void>(resolve => { answer = resolve })
        await controls.state('INFERRING')
        events.push('answered')
      } else { events.push('other'); await new Promise<void>(resolve => { finishOther = resolve }) }
    } }, 1)
    await coordinator.enqueue(submission('question'))
    await until(() => Boolean(answer))
    await coordinator.enqueue(submission('other'))
    await until(() => Boolean(finishOther))
    answer(); await new Promise(resolve => setTimeout(resolve, 10))
    expect(events).toEqual(['other'])
    finishOther(); await until(() => events.includes('answered'))
    await coordinator.close()
  })
  it('bounds parallel conversations and serializes each conversation', async () => {
    const releases: Array<() => void> = [], active = new Set<string>()
    const ports: CoordinatorPorts = { publish: vi.fn(), project: async () => {}, run: async (session, _turn, controls) => {
      expect(active.has(session.conversationId)).toBe(false)
      active.add(session.conversationId)
      await controls.state('INFERRING')
      await new Promise<void>(resolve => releases.push(resolve))
      active.delete(session.conversationId)
    } }
    const coordinator = new SessionCoordinator(memoryStore(), ports, 2)
    await coordinator.enqueue(submission('moss')); await coordinator.enqueue(submission('moss')); await coordinator.enqueue(submission('fern')); await coordinator.enqueue(submission('oak'))
    await until(() => releases.length === 2)
    expect(active.size).toBe(2)
    releases.shift()!(); await until(() => releases.length === 2)
    releases.shift()!(); releases.shift()!(); await until(() => releases.length === 1)
    releases.shift()!(); await until(() => active.size === 0)
    await coordinator.close()
  })
  it('deduplicates submissions durably and restores interruption without replay', async () => {
    const repository = memoryStore()
    const ports: CoordinatorPorts = { publish: vi.fn(), project: async () => {}, run: async (_session, _turn, controls) => {
      await controls.state('INFERRING')
      await controls.message({ id: 'reply', role: 'assistant', content: 'Moss identified' })
      await new Promise<void>(resolve => controls.signal.addEventListener('abort', () => resolve(), { once: true }))
    } }
    const coordinator = new SessionCoordinator(repository, ports)
    const input = submission('moss')
    await coordinator.enqueue(input); await coordinator.enqueue(input)
    await until(() => coordinator.snapshot('moss')?.state === 'INFERRING')
    await coordinator.enqueue(submission('moss'))
    await coordinator.close()
    const run = vi.fn(async () => {})
    const restored = new SessionCoordinator(reopened(repository), { ...ports, run })
    await restored.restore()
    expect(run).not.toHaveBeenCalled()
    expect(restored.snapshot('moss')).toMatchObject({ state: 'INTERRUPTED', paused: true, queue: [{ text: 'Inspect moss' }] })
    expect(restored.snapshot('moss')!.thread!.messages.filter(message => message.id === 'reply')).toHaveLength(1)
    await restored.close()
  })
  it('does not dispatch a turn when its transaction fails', async () => {
    const data = memoryStore(), run = vi.fn(async () => {})
    vi.spyOn(data.memory, 'append').mockRejectedValueOnce(new Error('Storage unavailable'))
    const coordinator = new SessionCoordinator(data, { publish: vi.fn(), project: async () => {}, run })
    await expect(coordinator.enqueue(submission('moss'))).rejects.toThrow('Storage unavailable')
    expect(run).not.toHaveBeenCalled()
    expect(coordinator.snapshot('moss')).toBeNull()
    await coordinator.close()
  })
  it('reads only the chats whose run was not settled when it starts', async () => {
    const store = memoryStore()
    const first = new SessionCoordinator(store, { publish: vi.fn(), project: async () => {}, run: async () => {} })
    for (let index = 0; index < 45; index++) { const input = submission(`moss-${index}`); await first.enqueue(input); await first.waitForTurn(input.conversationId, input.id) }
    const busy = submission('busy'); await first.enqueue({ ...busy, admissionPending: true })
    await first.close()
    const files = reopened(store), read = vi.spyOn(files.memory, 'read'), readFrom = vi.spyOn(files.memory, 'readFrom')
    const restored = new SessionCoordinator(files, { publish: vi.fn(), project: async () => {}, run: async () => {} })
    await restored.restore()
    // Only the chat that was not settled is read; nothing of the 45 settled ones.
    const chats = new Set([...read.mock.calls, ...readFrom.mock.calls].map(([file]) => file.split('/chats/')[1]?.split('/')[0]))
    expect(chats).toEqual(new Set(['busy']))
    expect(restored.snapshot('busy')).toMatchObject({ state: 'FAILED' })
    expect(restored.snapshot('moss-44')).toBeNull()
    expect(await restored.load('moss-44')).toMatchObject({ state: 'IDLE' })
    await restored.close()
  })
  it('restores settled conversations without their messages and reads them back before any use or write', async () => {
    const data = memoryStore()
    const ports = { publish: vi.fn(), project: vi.fn<CoordinatorPorts['project']>(async () => {}), run: async (_session: unknown, _turn: unknown, controls: { message(message: { role: 'assistant'; content: string }): Promise<void> }) => { await controls.message({ role: 'assistant', content: 'Moss reply' }) } }
    const first = new SessionCoordinator(data, ports)
    for (const id of ['moss', 'lichen', 'fern', 'reed']) { const input = submission(id); await first.enqueue(input); await first.waitForTurn(id, input.id) }
    await first.close()
    ports.project.mockClear()
    const restored = new SessionCoordinator(reopened(data), ports)
    await restored.restore()
    // Settled chats have nothing to recover: none is read or projected at start, each is read on first use.
    expect(ports.project).not.toHaveBeenCalled()
    expect(restored.snapshot('moss')).toBeNull()
    expect((await restored.load('moss'))?.thread?.messages).toMatchObject([{ content: 'Moss reply' }])
    await restored.load('lichen'); await restored.stop('lichen')
    expect((await reopened(data).log('lichen')).messages).toHaveLength(1)
    await restored.change('fern', async thread => { thread.title = 'Fern'; return {} })
    expect(restored.snapshot('fern')?.thread).toMatchObject({ title: 'Fern', messages: [{ content: 'Moss reply' }] })
    const next = submission('reed')
    await restored.enqueue(next)
    expect((await restored.waitForTurn('reed', next.id)).thread?.messages).toHaveLength(2)
    await restored.close()
  })
  it('appends only the messages that changed and replays the history the same way', async () => {
    const store = memoryStore()
    const messages = Array.from({ length: 300 }, (_, index) => ({ id: `moss-${index}`, role: index % 2 ? 'assistant' as const : 'user' as const, content: `Moss plot ${index} `.padEnd(2000, 'lichen ') }))
    const coordinator = new SessionCoordinator(store, { publish: vi.fn(), project: async () => {}, run: async () => {} })
    await coordinator.initialize({ id: 'moss', title: 'Moss', createdAt: 1, updatedAt: 1, messages })
    const appends: string[] = []
    const append = store.memory.append
    vi.spyOn(store.memory, 'append').mockImplementation(async (file, text) => { appends.push(text); return append(file, text) })
    await coordinator.change('moss', async thread => { thread.messages[299].content = 'Moss plot 299 revised'; return {} })
    const events = () => appends.flatMap(text => text.trim().split('\n').map(line => JSON.parse(line) as { type: string; index?: number; length?: number }))
    expect(events().map(event => [event.type, event.index])).toEqual([['message', 299]])
    appends.length = 0
    await coordinator.change('moss', async thread => { thread.messages.splice(298, 2); thread.messages.push({ id: 'fern', role: 'user', content: 'Fern' }); return {} })
    expect(events().map(event => [event.type, event.index ?? event.length])).toEqual([['truncate', 299], ['message', 298]])
    const replayed = await reopened(store).log('moss')
    expect(replayed.messages).toEqual([...messages.slice(0, 298), { id: 'fern', role: 'user', content: 'Fern' }])
    expect((await reopened(store).run('moss'))?.revision).toBe(coordinator.snapshot('moss')?.revision)
    await coordinator.close()
  })
  it('rolls a failed change back to the stored session', async () => {
    const data = memoryStore()
    const coordinator = new SessionCoordinator(data, { publish: vi.fn(), project: async () => {}, run: async (_session, _turn, controls) => { await controls.message({ role: 'assistant', content: 'Moss reply' }) } })
    const input = submission('moss')
    await coordinator.enqueue(input)
    await coordinator.waitForTurn(input.conversationId, input.id)
    vi.spyOn(data.memory, 'write').mockRejectedValueOnce(new Error('Storage unavailable'))
    await expect(coordinator.change('moss', async thread => { thread.title = 'Lichen'; return {} })).rejects.toThrow('Storage unavailable')
    expect(coordinator.snapshot('moss')).toMatchObject({ state: 'IDLE', thread: { title: 'Moss', messages: [{ content: 'Moss reply' }] } })
    expect((await reopened(data).meta('moss'))?.title).toBe('Moss')
    expect(coordinator.snapshot('moss')?.revision).toBe((await durable(data, 'moss')) && (await reopened(data).run('moss'))!.revision)
    await coordinator.close()
  })
  it('keeps each submitted owner until its final projection and reports committed completion after a late cancel', async () => {
    const background = memoryStore()
    const owner = { files: background.memory } as unknown as PluginBackendOperationContext['api']
    const backgroundWrite = vi.spyOn(background, 'commit')
    let finish!: () => void, publish!: () => void
    const coordinator = new SessionCoordinator(background, { publish: vi.fn(), run: async (_session, _turn, controls) => {
      expect(controls.api).toBe(owner)
      await new Promise<void>(resolve => { finish = resolve })
      await controls.message({ role: 'assistant', content: 'Committed reply' })
    }, project: async (_session, _restore, api) => { expect(api).toBe(owner); await new Promise<void>(resolve => { publish = resolve }) } })
    const input = submission('owned'), controller = new AbortController()
    await coordinator.enqueue(input, [], owner)
    let completed = false
    const result = coordinator.waitForTurn(input.conversationId, input.id, controller.signal).then(value => { completed = true; return value })
    await until(() => Boolean(finish)); expect(completed).toBe(false)
    finish(); await until(() => Boolean(publish)); expect(completed).toBe(false)
    publish(); expect((await result).thread?.messages[0].content).toBe('Committed reply')
    controller.abort()
    expect((await coordinator.waitForTurn(input.conversationId, input.id, controller.signal)).state).toBe('IDLE')
    expect(backgroundWrite).not.toHaveBeenCalled()
    await coordinator.close()
  })

  it('rejects revoked late commits without ambient fallback while another operation completes', async () => {
    const background = memoryStore()
    const backgroundWrite = vi.spyOn(background, 'commit')
    let revoked = false, release!: () => void
    const owner = { files: guarded(background.memory, () => revoked ? new Error('Operation revoked') : undefined) } as unknown as PluginBackendOperationContext['api']
    const other = { files: background.memory } as unknown as PluginBackendOperationContext['api']
    const coordinator = new SessionCoordinator(background, { publish: vi.fn(), project: async () => {}, run: async (session, _turn, controls) => {
      if (session.conversationId === 'revoked') {
        expect(controls.api).toBe(owner)
        await new Promise<void>(resolve => { release = resolve })
        await controls.message({ role: 'assistant', content: 'Forbidden late message' })
      } else { expect(controls.api).toBe(other); await controls.message({ role: 'assistant', content: 'Independent reply' }) }
    } })
    const first = submission('revoked'), second = submission('allowed')
    await coordinator.enqueue(first, [], owner)
    await until(() => Boolean(release)); revoked = true
    const failed = coordinator.waitForTurn(first.conversationId, first.id)
    await coordinator.enqueue(second, [], other)
    expect((await coordinator.waitForTurn(second.conversationId, second.id)).thread?.messages[0].content).toBe('Independent reply')
    release(); await expect(failed).rejects.toThrow('Operation revoked')
    expect(coordinator.snapshot(first.conversationId)?.thread?.messages).toEqual([])
    expect(backgroundWrite).not.toHaveBeenCalled()
    await coordinator.close()
  })

  it('joins a cancelled run before rejecting, records it interrupted and never commits its late message', async () => {
    const controller = new AbortController(), background = memoryStore()
    const fallback = vi.spyOn(background.memory, 'append')
    const owner = { files: guarded(background.memory, () => controller.signal.aborted ? new Error('Operation cancelled') : undefined) } as unknown as PluginBackendOperationContext['api']
    let started = false, joined = false
    const coordinator = new SessionCoordinator(background, { publish: vi.fn(), project: async () => { joined = true }, run: async (_session, _turn, controls) => {
      started = true
      await new Promise<void>(resolve => controls.signal.addEventListener('abort', () => resolve(), { once: true }))
      await controls.message({ role: 'assistant', content: 'Rejected after cancellation' })
    } })
    const input = submission('cancelled')
    await coordinator.enqueue(input, [], owner)
    const result = coordinator.waitForTurn(input.conversationId, input.id, controller.signal)
    await until(() => started); controller.abort(new Error('Caller cancelled'))
    await expect(result).rejects.toThrow('Caller cancelled')
    expect(joined).toBe(true)
    expect(coordinator.snapshot(input.conversationId)?.thread?.messages).toEqual([])
    // The caller's operation is closed, so only the backend's own store can record the interruption; otherwise the chat stays PREPARING with a current turn nothing runs.
    expect(coordinator.snapshot(input.conversationId)).toMatchObject({ state: 'INTERRUPTED', error: null })
    expect(await durable(background, input.conversationId)).toMatchObject({ state: 'INTERRUPTED' })
    expect(JSON.stringify(fallback.mock.calls)).not.toContain('Rejected after cancellation')
    await coordinator.close()
  })

  it.each([
    { name: 'reports a cancelled turn that ran no tool as not applied', tool: false, rewrite: false },
    { name: 'reports a cancelled turn as not applied after it rewrote its own user message', tool: false, rewrite: true },
    { name: 'keeps a cancelled turn that reached a tool without a not-applied claim', tool: true, rewrite: false },
    { name: 'reports a cancelled turn that only read the command catalog as not applied', tool: false, rewrite: false, calls: ['command_list', 'command_describe'] },
    { name: 'keeps a cancelled turn that executed a command after catalog discovery without a not-applied claim', tool: true, rewrite: false, calls: ['command_describe', 'command_execute'] }
  ])('$name', async ({ tool, rewrite, calls }) => {
    const controller = new AbortController()
    let streaming = false
    const coordinator = new SessionCoordinator(memoryStore(), { publish: vi.fn(), project: async () => {}, run: async (_session, turn, controls) => {
      await controls.message({ id: turn!.id, role: 'user', content: turn!.text })
      if (rewrite) await controls.update(thread => { thread.messages[0] = { ...thread.messages[0], content: `${turn!.text}\n` } })
      await controls.state('INFERRING')
      await controls.stream('1. A quiet stream')
      for (const name of calls ?? []) {
        await controls.message({ role: 'assistant', content: '', toolCalls: [{ id: `${name}-call`, name, arguments: {} }] })
        await controls.state('AWAITING_TOOLS', name)
        await controls.state('EXECUTING_TOOLS', name)
        await controls.message({ role: 'tool', content: '{}', toolCallId: `${name}-call`, name })
        await controls.state('INFERRING')
      }
      if (tool && !calls) await controls.state('AWAITING_TOOLS')
      streaming = true
      await new Promise<void>((_resolve, reject) => controls.signal.addEventListener('abort', () => reject(new Error('Execution interrupted')), { once: true }))
    } })
    const input = submission(tool ? 'cancel-after-tool' : 'cancel-after-text')
    await coordinator.enqueue(input)
    const result = coordinator.waitForTurn(input.conversationId, input.id, controller.signal)
    await until(() => streaming); controller.abort(new Error('Aborted'))
    const error = await result.then(() => undefined, value => value)
    expect(error).toMatchObject({ message: 'Aborted' })
    if (tool) expect(error).not.toHaveProperty('outcome')
    else expect(error).toMatchObject({ name: 'AbortError', committed: false, outcome: 'not-applied', retryable: false })
    expect(coordinator.snapshot(input.conversationId)?.state).toBe('INTERRUPTED')
    expect(coordinator.snapshot(input.conversationId)?.thread?.messages.find(message => message.role === 'user')).toMatchObject({ id: input.id, stopped: true })
    await coordinator.close()
  })

  it('resumes a stopped turn and steers a running one to known completed snapshots instead of interrupted failures', async () => {
    let calls = 0, settle: (() => void) | undefined
    const coordinator = new SessionCoordinator(memoryStore(), { publish: vi.fn(), project: async (session) => { if (session.state === 'INTERRUPTED' || session.state === 'QUEUED') await new Promise<void>(resolve => { settle = resolve }) }, run: async (_session, turn, controls) => {
      const call = ++calls
      if (call === 1 || call === 3) await new Promise<void>((_resolve, reject) => controls.signal.addEventListener('abort', () => reject(new Error('Execution interrupted')), { once: true }))
      await controls.message({ role: 'assistant', content: `Reply ${call} ${turn?.text ?? 'continued'}` })
    } })
    const stopped = submission('stopped')
    await coordinator.enqueue(stopped)
    await until(() => calls === 1)
    await coordinator.stop('stopped')
    await until(() => coordinator.snapshot('stopped')?.state === 'INTERRUPTED' && Boolean(settle))
    const resumed = coordinator.resume('stopped').then(() => coordinator.waitForTurn('stopped'))
    settle!(); settle = undefined
    expect(await resumed).toMatchObject({ state: 'IDLE', thread: { messages: [{ role: 'assistant', content: 'Reply 2 continued' }] } })
    const first = submission('steered'), second = { ...submission('steered'), text: 'Steer moss' }
    await coordinator.enqueue(first)
    await until(() => calls === 3)
    await coordinator.enqueue(second)
    const steered = coordinator.steer('steered', second.id).then(() => coordinator.waitForTurn('steered', second.id))
    await until(() => Boolean(settle)); settle!()
    expect(await steered).toMatchObject({ state: 'IDLE', thread: { messages: [{ role: 'assistant', content: 'Reply 4 Steer moss' }] } })
    await coordinator.close()
  })

  describe('stop, failure and queue recovery (4.8)', () => {
    it('a stalled start save never holds the chat, sends nothing, and Continue runs the turn once', async () => {
      const data = memoryStore(), run = vi.fn<CoordinatorPorts['run']>(async () => {}), publish = vi.fn()
      const stalled = stallSave(data, 'PREPARING')
      const coordinator = new SessionCoordinator(data, { publish, project: async () => {}, run }, 4, 50)
      const input = submission('stalled-start')
      try {
        await coordinator.enqueue(input)
        await expect(coordinator.waitForTurn(input.conversationId, input.id)).rejects.toThrow('nothing was sent')
        expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({ state: 'FAILED', paused: true, error: expect.stringContaining('Press Continue') })
        expect(run).not.toHaveBeenCalled()
        stalled.release()
        await vi.waitFor(async () => expect(await durable(data, input.conversationId)).toMatchObject({ state: 'FAILED', paused: true }))
        expect(run).not.toHaveBeenCalled()
        await coordinator.resume(input.conversationId)
        await vi.waitFor(() => expect(coordinator.snapshot(input.conversationId)).toMatchObject({ state: 'IDLE', paused: false }))
        expect(run).toHaveBeenCalledOnce()
      } finally { await coordinator.close() }
    })
    it('a stalled final save keeps the reply, frees the chat, and the late save stands as done', async () => {
      const data = memoryStore(), publish = vi.fn()
      const stalled = stallSave(data, 'IDLE')
      const coordinator = new SessionCoordinator(data, { publish, project: async () => {}, run: async (_session, _turn, controls) => {
        await controls.state('INFERRING')
        await controls.message({ id: 'reply', role: 'assistant', content: 'Moss identified' })
      } }, 4, 50)
      const input = submission('stalled-finish')
      try {
        await coordinator.enqueue(input)
        await expect(coordinator.waitForTurn(input.conversationId, input.id)).rejects.toThrow('saving it is taking too long')
        expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({ state: 'FAILED', paused: true, thread: { messages: [{ id: 'reply' }] } })
        stalled.release()
        await vi.waitFor(async () => expect(await durable(data, input.conversationId)).toMatchObject({ state: 'IDLE', paused: false, error: null }))
        expect(coordinator.snapshot(input.conversationId)).toMatchObject({ state: 'IDLE', paused: false, thread: { messages: [{ id: 'reply', content: 'Moss identified' }] } })
      } finally { await coordinator.close() }
    })
    it('Stop answers within the bound while a save is stalled, and the next message runs exactly once', async () => {
      const data = memoryStore(), publish = vi.fn(), calls: string[] = []
      const coordinator = new SessionCoordinator(data, { publish, project: async () => {}, run: async (session, turn, controls) => {
        calls.push((turn ?? session.currentTurn)!.text)
        await controls.state('INFERRING')
        if (calls.length === 1) await controls.stream('Looking at the moss')
        controls.signal.throwIfAborted()
        await controls.message({ role: 'assistant', content: `Reply to ${(turn ?? session.currentTurn)!.text}` })
      } }, 4, 50)
      const input = submission('stalled-stop')
      // Streamed text is never saved; the save that stalls is the state change before it.
      const stalled = stallSave(data, 'INFERRING')
      try {
        await coordinator.enqueue(input)
        await until(stalled.hit)
        const started = performance.now()
        await coordinator.stop(input.conversationId)
        expect(performance.now() - started).toBeLessThan(1000)
        expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({ state: 'INTERRUPTED', paused: true, error: null })
        stalled.release()
        await vi.waitFor(async () => expect(await durable(data, input.conversationId)).toMatchObject({ state: 'INTERRUPTED', paused: true }))
        const next = { ...submission(input.conversationId), text: 'Count the spores' }
        await coordinator.enqueue(next); await coordinator.steer(input.conversationId, next.id)
        await coordinator.waitForTurn(input.conversationId, next.id)
        expect(calls).toEqual(['Inspect moss', 'Count the spores'])
        expect(coordinator.snapshot(input.conversationId)?.thread?.messages.map(message => [message.content, message.error ?? false, message.stopped ?? false])).toEqual([['Looking at the moss', false, true], ['Reply to Count the spores', false, false]])
      } finally { await coordinator.close() }
    })
    it('Stop before admission dispatches nothing, and the next message after a provider failure runs exactly once', async () => {
      const data = memoryStore(), calls: string[] = []
      const coordinator = new SessionCoordinator(data, { publish: vi.fn(), project: async () => {}, run: async (session, turn) => {
        const text = (turn ?? session.currentTurn)!.text
        calls.push(text)
        if (text === 'Inspect moss') throw new Error('Provider returned HTTP 500')
      } }, 4, 50)
      const pending = { ...submission('stop-admission'), admissionPending: true }
      try {
        await coordinator.enqueue(pending)
        await coordinator.stop(pending.conversationId)
        await coordinator.acceptAdmission(pending.conversationId, pending.id, { check: () => {}, step: (_stage, work) => work() })
        await new Promise(resolve => setTimeout(resolve, 20))
        expect(calls).toEqual([])
        await coordinator.resume(pending.conversationId)
        await expect(coordinator.waitForTurn(pending.conversationId, pending.id)).rejects.toThrow('HTTP 500')
        const next = { ...submission(pending.conversationId), text: 'Count the spores' }
        await coordinator.enqueue(next); await coordinator.steer(pending.conversationId, next.id)
        await coordinator.waitForTurn(pending.conversationId, next.id)
        expect(calls).toEqual(['Inspect moss', 'Count the spores'])
      } finally { await coordinator.close() }
    })
    it('a restored queue holds earlier and expired answers instead of replaying them', async () => {
      const repository = memoryStore()
      const first = new SessionCoordinator(repository, { publish: vi.fn(), project: async () => {}, run: async (_session, _turn, controls) => {
        await controls.state('INFERRING')
        await new Promise<void>(resolve => controls.signal.addEventListener('abort', () => resolve(), { once: true }))
      } })
      const input = submission('restore-held'), answer = { ...submission('restore-held'), text: 'Option A', questionId: 'expired-question' }
      await first.enqueue(input)
      await until(() => first.snapshot(input.conversationId)?.state === 'INFERRING')
      await first.enqueue(answer)
      await first.close()
      const run = vi.fn<CoordinatorPorts['run']>(async () => {})
      const restored = new SessionCoordinator(reopened(repository), { publish: vi.fn(), project: async () => {}, run })
      try {
        await restored.restore()
        await new Promise(resolve => setTimeout(resolve, 20))
        expect(run).not.toHaveBeenCalled()
        expect(restored.snapshot(input.conversationId)).toMatchObject({ state: 'INTERRUPTED', paused: true })
      } finally { await restored.close() }
    })
  })

  describe('terminal-waiting callers (4.10)', () => {
    it("withdraws a cancelled caller's queued turn at once, so it never runs later", async () => {
      const data = memoryStore(), calls: string[] = []
      let release: (() => void) | undefined
      const coordinator = new SessionCoordinator(data, { publish: vi.fn(), project: async () => {}, run: async (session, turn) => {
        const text = (turn ?? session.currentTurn)!.text
        calls.push(text)
        if (text === 'First') await new Promise<void>(resolve => { release = resolve })
      } })
      const first = { ...submission('withdraw'), text: 'First' }, second = { ...submission('withdraw'), text: 'Second' }
      try {
        await coordinator.enqueue(first); await until(() => Boolean(release))
        await coordinator.enqueue(second)
        const controller = new AbortController()
        const waiting = coordinator.waitForTurn('withdraw', second.id, controller.signal)
        controller.abort(new Error('Caller cancelled'))
        await expect(waiting).rejects.toThrow('Caller cancelled')
        expect(coordinator.snapshot('withdraw')?.queue).toEqual([])
        expect((await data.log('withdraw')).turns.get(second.id)?.state).toBe('REMOVED')
        release!()
        await coordinator.waitForTurn('withdraw', first.id)
        expect(calls).toEqual(['First'])
      } finally { await coordinator.close() }
    })
  })
})
