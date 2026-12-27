// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginCredentialApi } from '@valley/plugin-sdk/pluginNetwork'
import { valleyCancellationOf } from '@valley/plugin-sdk/valleyCancellation'
import type { PluginBackendCommandContext, PluginBackendOperationContext, PluginBackendApi } from '@valley/plugin-sdk'
import * as commandHandlers from '../src/backend/commandHandlers'
import { initBackend } from '../src/backend/runtime'
import { releaseFileAccess, readFile, writeFile, storageLocation } from '../src/backend/filesystem'
import { readChat, saveChat } from '../src/backend/store'
import { getCredential, channelKey, setSecret, hasSecret } from '../src/backend/secrets'
import { register } from '../src/backend/index'
import { AssistantRuntime } from '../src/backend/engine/service'
import { SessionCoordinator, type CoordinatorPorts } from '../src/backend/engine/coordinator'
import { executeWorkflowOperation } from '../src/backend/workflow'
import { channelManager } from '../src/backend/channels/manager'
import { dispatchTelegram } from '../src/backend/channels/adapters/telegram'
import { dispatchWhatsApp } from '../src/backend/channels/adapters/whatsapp'
import { activityRequest, appendActivity } from '../src/backend/activity'
import { importAttachment, discardAttachment, resumeAttachmentCleanup, unmarkChatDeleting } from '../src/backend/attachments'
import { deleteChat, renameChat, listChats, clearChat, rebuildChatSearch } from '../src/backend/threads'
import { projectRequest, resumeProjectCleanup, executionContext, executionFile } from '../src/backend/projects'
import { datasetFixture } from './backendDatasetFixture'
import { encodePluginBackendOperationValue, decodePluginBackendOperationValue } from '@valley/plugin-sdk/pluginBackendOperations'
import { transportValue } from '../src/backend/transport'
import { chatStore } from '../src/backend/persistence/chatStore'
import { trajectorySink } from '../src/backend/trajectory/store'
import { readAssistantUsageSummary } from '../src/backend/usageBudgets'
import { channelStore } from '../src/backend/persistence/channelStore'
import { assertCommandOutput } from './commandContracts'
const files = new Map<string, Uint8Array>()
const grants = new Map<string, string>()
const revisions = new Map<string, { content: string | null; revision: number }>()
const snapshot = (path: string) => {
  const content = files.has(path) ? decoder.decode(files.get(path)) : null
  const previous = revisions.get(path)
  const value = { content, revision: previous ? previous.revision + Number(previous.content !== content) : content === null ? 0 : 1 }
  revisions.set(path, value)
  return value
}
const operation = (owner: PluginBackendOperationContext['api'] = api as unknown as PluginBackendApi): PluginBackendOperationContext => ({ id: crypto.randomUUID(), api: owner, cancellation: valleyCancellationOf(new AbortController()) })
interface CommandEnvelope { input?: unknown; snapshot?: unknown; value?: unknown; execution?: Partial<PluginBackendCommandContext['execution']> }
/** Runs a handler a declared command names, as Valley does: one registered as an operation answers the whole envelope, an export gets the input alone. */
const commandOf = (name: string) => async (envelope: CommandEnvelope, context: PluginBackendOperationContext = operation()): Promise<unknown> => {
  const registered = rpc.handleOperation.mock.calls.find(([method]) => method === name)?.[1]
  if (registered) return registered(envelope, context)
  return (commandHandlers as unknown as Record<string, commandHandlers.CommandHandler>)[name](envelope.input, { ...context, execution: { id: crypto.randomUUID(), correlationId: crypto.randomUUID(), ...envelope.execution } as PluginBackendCommandContext['execution'] })
}
const encoder = new TextEncoder(), decoder = new TextDecoder()
const locate = (location: { handle: string; path: string }) => `${grants.get(location.handle)}/${location.path}`.replace(/\/$/, '')
const credentials = { presence: vi.fn<PluginCredentialApi['presence']>(async () => 'stored'), state: vi.fn<PluginCredentialApi['state']>(async () => 'ok'), handle: vi.fn<PluginCredentialApi['handle']>(async () => 'opaque-handle'), set: vi.fn<PluginCredentialApi['set']>(), delete: vi.fn<PluginCredentialApi['delete']>() }
const cacheStore = new Map<string, Map<string, { value: unknown; expiresAt?: number }>>()
const liveCache = (namespace: string, key: string) => { const entry = cacheStore.get(namespace)?.get(key); return entry && (entry.expiresAt === undefined || entry.expiresAt > Date.now()) ? entry : undefined }
const rpc = { handleOperation: vi.fn<PluginBackendApi['rpc']['handleOperation']>(() => () => {}), handle: vi.fn<PluginBackendApi['rpc']['handle']>(() => () => {}), emit: vi.fn() }
const api: { agent: Pick<PluginBackendApi['agent'], 'captureTarget'>; process: Pick<PluginBackendApi['process'], 'shutdown'>; settings: Pick<PluginBackendApi['settings'], 'get'>; data: PluginBackendApi['data']; ai: Pick<PluginBackendApi['ai'], 'onStream' | 'cancel' | 'connections' | 'models'>; policy: Pick<PluginBackendApi['policy'], 'read' | 'checkFile'>; rpc: typeof rpc; storage: Pick<PluginBackendApi['storage'], 'readDocument'|'writeDocument'|'writeDocuments'|'open'|'close'|'stat'|'readBytes'|'writeBytes'|'write'|'mkdir'|'move'|'remove'|'list'>; credentials: typeof credentials; cache: Pick<PluginBackendApi['cache'], 'get'|'set'|'delete'|'keys'|'clear'> } = {
  agent: { captureTarget: vi.fn(async () => null) },
  process: { shutdown: async () => {} }, settings: { get: () => ({}) }, data: datasetFixture(), ai: { onStream: () => () => {}, cancel: async () => true, connections: async () => [], models: async () => [] },
  policy: { checkFile: async () => {}, read: async () => ({ defaultWrite: { decision: 'confirm' }, tools: {}, commands: {}, files: { visitMode: 'allow-all-except-blocked', defaultRead: { decision: 'allow' }, defaultWrite: { decision: 'confirm' }, allowedToVisit: ['**'], allowedToWrite: [], blocked: [], readOverrides: {}, writeOverrides: {} }, dangerousMode: { enabled: false, scope: 'off' }, pluginPresets: {} }) },
  rpc,
  storage: {
    readDocument: async location => { const value = snapshot(locate(location)); return { content: value.content ?? '', revision: value.revision } },
    writeDocument: async (location, input) => { const result = await api.storage.writeDocuments([{ location, ...input }]); return { revision: result.revisions[0] } },
    writeDocuments: async entries => {
      const values = entries.map(entry => ({ ...entry, path: locate(entry.location), previous: snapshot(locate(entry.location)) }))
      for (const value of values) if (value.expectedRevision !== value.previous.revision) throw Object.assign(new Error('Revision conflict'), { code: 'REVISION_CONFLICT', status: 409, currentRevision: value.previous.revision })
      return { revisions: values.map(value => {
        if (value.content === null) files.delete(value.path)
        else files.set(value.path, encoder.encode(value.content))
        return snapshot(value.path).revision
      }) }
    },
    open: vi.fn<PluginBackendApi['storage']['open']>(async ({ area, path, mode }) => { const handle = crypto.randomUUID(); grants.set(handle, area === 'metadata' ? `.valley/${path}` : path); return { handle, path, kind: 'directory', mode } }),
    close: async (handle: string) => { grants.delete(handle) },
    stat: async (location) => { const path = locate(location), value = files.get(path); return value ? { name: path.split('/').at(-1) ?? '', kind: 'file', size: value.length, mtimeMs: 1 } : [...files.keys()].some(file => file.startsWith(path + '/')) ? { name: path.split('/').at(-1) ?? '', kind: 'directory', size: 0, mtimeMs: 1 } : null },
    readBytes: (async (location: Parameters<typeof locate>[0], { offset = 0, maxBytes = 1024 }: { offset?: number; maxBytes?: number } = {}) => { const value = files.get(locate(location)); if (!value) throw new Error('missing'); const bytes = value.subarray(offset, offset + maxBytes); return { base64: Buffer.from(bytes).toString('base64'), nextOffset: offset + bytes.length, done: offset + bytes.length >= value.length } }) as PluginBackendApi['storage']['readBytes'],
    write: async (location, text, append) => { const path = locate(location), previous = append ? files.get(path) ?? new Uint8Array() : new Uint8Array(); const value = encoder.encode(text), next = new Uint8Array(previous.length + value.length); next.set(previous); next.set(value, previous.length); files.set(path, next) },
    writeBytes: async (location, base64, append) => { const path = locate(location), previous = append ? files.get(path) ?? new Uint8Array() : new Uint8Array(); const value = Buffer.from(base64, 'base64'), next = new Uint8Array(previous.length + value.length); next.set(previous); next.set(value, previous.length); files.set(path, next) },
    mkdir: async () => {},
    // Like the host: a file or a whole folder moves.
    move: async (from, to) => {
      const source = locate(from), target = locate(to), value = files.get(source)
      if (value) { files.set(target, value); files.delete(source); return }
      const inside = [...files.keys()].filter(file => file.startsWith(source + '/'))
      if (!inside.length) throw new Error('missing')
      for (const file of inside) { files.set(target + file.slice(source.length), files.get(file)!); files.delete(file) }
    },
    remove: async (location, options) => { const target = locate(location); for (const file of files.keys()) if (file === target || options?.recursive && file.startsWith(target + '/')) files.delete(file) },
    list: async (location) => { const prefix = locate(location) + '/'; return [...new Set([...files.keys()].filter((path) => path.startsWith(prefix)).map((path) => path.slice(prefix.length).split('/')[0]))].map((name) => ({ name, kind: files.has(prefix + name) ? 'file' : 'directory', size: 0, mtimeMs: 0 })) }
  },
  credentials,
  cache: {
    get: async <T,>(namespace: string, key: string) => structuredClone(liveCache(namespace, key)?.value) as T | undefined,
    set: vi.fn(async (namespace: string, key: string, value: unknown, options: { ttlMs?: number } = {}) => { const space = cacheStore.get(namespace) ?? new Map(); cacheStore.set(namespace, space); space.set(key, { value: structuredClone(value), expiresAt: options.ttlMs === undefined ? undefined : Date.now() + options.ttlMs }) }),
    delete: async (namespace: string, key: string) => cacheStore.get(namespace)?.delete(key) ?? false,
    keys: async (namespace: string, { prefix = '', limit = 1000 }: { prefix?: string; limit?: number } = {}) => { const keys = [...(cacheStore.get(namespace)?.keys() ?? [])].filter(key => key.startsWith(prefix) && liveCache(namespace, key)); return { keys: keys.slice(0, limit), more: keys.length > limit } },
    clear: (async ({ namespace }: { namespace: string }) => { const deleted = cacheStore.get(namespace)?.size ?? 0; cacheStore.delete(namespace); return { deleted } }) as PluginBackendApi['cache']['clear']
  }
}
beforeEach(() => { files.clear(); grants.clear(); revisions.clear(); cacheStore.clear(); api.data = datasetFixture(); vi.clearAllMocks(); initBackend(api as unknown as PluginBackendApi) })
afterEach(async () => { await releaseFileAccess() })
describe('Assistant package persistence', () => {
  it('reports a failed start once as a plain message and answers requests with it', async () => {
    const restore = vi.spyOn(AssistantRuntime.prototype, 'restore').mockRejectedValueOnce(Object.assign(new Error('Dataset response exceeds 8 MiB'), { code: 'limit-exceeded' }))
    const dispose = register(api as unknown as PluginBackendApi)
    try {
      const message = 'The Assistant could not start while restoring conversations (Dataset response exceeds 8 MiB). Restart the app; if this happens again, send Claude this message.'
      await vi.waitFor(() => expect(rpc.emit).toHaveBeenCalledWith('backendError', message))
      const snapshot = rpc.handle.mock.calls.find(([method]) => method === 'session.snapshot')![1]
      await expect(Promise.resolve(snapshot({ conversationId: 'startup-chat' }))).rejects.toMatchObject({ message, code: 'ASSISTANT_NOT_STARTED', outcome: 'not-applied' })
      expect(rpc.emit.mock.calls.filter(([name]) => name === 'backendError')).toHaveLength(1)
    } finally { await dispose(); restore.mockRestore(); rpc.emit.mockReset() }
  })

  it('starts with settings and a personality it cannot read, so the chats stay reachable, and says what is wrong', async () => {
    const data = '.valley/plugins/data/nausicaa.assistant'
    files.set(`${data}/settings.v2.md`, encoder.encode('---\nshowTelegram: [\n---\n'))
    files.set(`${data}/personalities/default.md`, encoder.encode('---\nid: default\nrouting: later\n---\n\nWritten by another version.'))
    files.set(`${data}/chats/moss/chat.json`, encoder.encode(JSON.stringify({ id: 'moss', title: 'Moss survey', createdAt: 1, updatedAt: 1, messageCount: 1 })))
    const dispose = register(api as unknown as PluginBackendApi)
    try {
      const read = (method: string) => rpc.handle.mock.calls.find(([name]) => name === method)![1] as (input: unknown) => Promise<unknown>
      expect(await read('ai.listChats')({})).toMatchObject({ chats: [{ id: 'moss', title: 'Moss survey' }] })
      expect(rpc.emit).toHaveBeenCalledWith('configuration.error', expect.objectContaining({ path: expect.stringContaining('settings.v2.md'), retained: false }))
      expect(rpc.emit.mock.calls.filter(([name]) => name === 'backendError')).toEqual([])
      // Whatever needs them still refuses, and neither note was replaced.
      await expect(read('ai.getConfig')({})).rejects.toThrow('settings.v2.md')
      expect(decoder.decode(files.get(`${data}/settings.v2.md`))).toContain('showTelegram: [')
      expect(decoder.decode(files.get(`${data}/personalities/default.md`))).toContain('Written by another version.')
    } finally { await dispose(); rpc.emit.mockReset() }
  })

  it('switches one skill on and no other when the list of switched-off skills cannot be read', async () => {
    files.set('.valley/plugins/data/nausicaa.assistant/settings.v2.md', encoder.encode('---\nschemaVersion: 2\ndisabledSkills: [review, Research]\n---\n'))
    const dispose = register(api as unknown as PluginBackendApi)
    try {
      const call = (method: string, input: unknown = {}) => (rpc.handle.mock.calls.find(([name]) => name === method)![1] as (input: unknown) => Promise<unknown>)(input)
      const on = async () => ((await call('skills.list')) as { skills: Array<{ name: string; enabled: boolean }> }).skills.filter(skill => skill.enabled).map(skill => skill.name)
      expect(await on()).toEqual([])
      await call('skills.setEnabled', { name: 'summarize', enabled: true })
      expect(await on()).toEqual(['summarize'])
    } finally { await dispose(); rpc.emit.mockReset() }
  })

  it('times out while backend initialization is stalled and fences the late scoped submission', async () => {
    vi.useFakeTimers()
    let release!: () => void
    const restore = vi.spyOn(AssistantRuntime.prototype, 'restore').mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve }))
    const submit = vi.spyOn(AssistantRuntime.prototype, 'submit')
    const dispose = register(api as unknown as PluginBackendApi)
    try {
      const handler = rpc.handleOperation.mock.calls.find(([method]) => method === 'session.submit')![1]
      const result = Promise.resolve(handler({ id: 'initializing', conversationId: 'startup-chat', text: 'Create fern.md', thread: { id: 'startup-chat', title: 'Fern', createdAt: 1, updatedAt: 1, messages: [] } }, operation()))
      const failed = expect(result).rejects.toThrow('initializing the conversation for 10 seconds')
      await vi.advanceTimersByTimeAsync(10000); await failed
      expect(submit).not.toHaveBeenCalled()
      release(); await vi.advanceTimersByTimeAsync(0)
      expect(submit).not.toHaveBeenCalled()
      expect(api.agent.captureTarget).not.toHaveBeenCalled()
    } finally { release?.(); await dispose(); restore.mockRestore(); submit.mockRestore(); vi.useRealTimers() }
  })

  it('captures the authenticated submission target before returning admission and runs with the durable backend owner', async () => {
    const target = crypto.randomUUID(), captureTarget = vi.fn(async () => ({ reference: target }))
    const owner = { ...api, agent: { captureTarget } } as unknown as PluginBackendOperationContext['api']
    let finish!: () => void
    const run = vi.spyOn(AssistantRuntime.prototype as unknown as { run: CoordinatorPorts['run'] }, 'run').mockImplementation(async (_session, turn, controls) => {
      expect(turn?.targetReference).toBe(target)
      expect(controls.api).toBe(api)
      await new Promise<void>(resolve => { finish = resolve })
      await controls.message({ role: 'assistant', content: 'Opened.' })
    })
    const dispose = register(api as unknown as PluginBackendApi)
    try {
      expect(rpc.handle.mock.calls.some(([method]) => method === 'session.submit')).toBe(false)
      const handler = rpc.handleOperation.mock.calls.find(([method]) => method === 'session.submit')![1]
      const input = { id: 'ui-turn', conversationId: 'ui-chat', text: 'Open the calendar app', thread: { id: 'ui-chat', title: 'Calendar', createdAt: 1, updatedAt: 1, messages: [] } }
      await expect(handler({ ...input, targetReference: 'forged' }, operation(owner))).rejects.toThrow()
      expect(captureTarget).not.toHaveBeenCalled()
      const session = await handler(input, operation(owner))
      expect(encodePluginBackendOperationValue(session)).toBeTypeOf('string')
      expect(captureTarget).toHaveBeenCalledOnce()
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
      finish()
    } finally { finish?.(); await dispose(); run.mockRestore() }
  })

  it('delivers queued, streaming and terminal sessions plus saved chats through the actual host encoder', async () => {
    const wire = (value: unknown) => decodePluginBackendOperationValue(encodePluginBackendOperationValue(value))
    const id = 'wire-session'
    await saveChat('/realm', { id, title: 'Wire session', createdAt: 1, updatedAt: 1, messages: [], profileId: undefined })
    const observed: unknown[] = []
    rpc.emit.mockImplementation((name, value) => { if (name === 'session.changed') observed.push(wire(value)) })
    let finish!: () => void
    const run = vi.spyOn(AssistantRuntime.prototype as unknown as { run: CoordinatorPorts['run'] }, 'run').mockImplementation(async (_session, _turn, controls) => {
      await controls.state('INFERRING')
      await controls.stream('Note created')
      await new Promise<void>(resolve => { finish = resolve })
      await controls.message({ role: 'assistant', content: 'Note created.', toolCalls: undefined })
    })
    const dispose = register(api as unknown as PluginBackendApi)
    try {
      const read = (name: string) => rpc.handle.mock.calls.find(([method]) => method === name)![1]
      // Ratings were removed (21 Nov): no backend method reads or writes them.
      expect(rpc.handle.mock.calls.filter(([method]) => String(method).startsWith('ratings.'))).toEqual([])
      expect(rpc.handle.mock.calls.some(([method]) => method === 'session.compactions')).toBe(true)
      const result = commandOf('sessionSubmitCommand')({ input: { id: 'wire-turn', conversationId: id, text: 'Create one note' } })
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
      expect(wire(await commandOf('sessionSnapshotCommand')({ input: { conversationId: id } }))).toMatchObject({ state: 'INFERRING', streamingText: 'Note created' })
      expect(wire(await read('session.snapshot')({ conversationId: id }))).toMatchObject({ state: 'INFERRING' })
      finish()
      expect(wire(await result)).toMatchObject({ state: 'IDLE', streamingText: '', thread: { messages: [{ content: 'Note created.' }] } })
      expect(observed.at(-1)).toMatchObject({ session: { state: 'IDLE' }, event: { type: 'finished' } })
      expect(wire(await commandOf('readChatCommand')({ input: { id } }))).toMatchObject({ thread: { messages: [{ content: 'Note created.' }] } })
      expect(wire(await read('ai.readChat')({ id }))).toMatchObject({ thread: { messages: [{ content: 'Note created.' }] } })
      expect(wire(await readChat('/realm', id))).toMatchObject({ id })
    } finally { finish?.(); await dispose(); run.mockRestore(); rpc.emit.mockReset() }
  })

  it('omits optional object fields without coercing invalid transport values or changing saved values', () => {
    const value = { absent: undefined, nested: { absent: undefined, zero: 0, empty: '', no: false, nil: null }, array: [{ optional: undefined, text: 'Fern' }] }
    const encoded = encodePluginBackendOperationValue(transportValue(value))
    expect(decodePluginBackendOperationValue(encoded)).toEqual({ nested: { zero: 0, empty: '', no: false, nil: null }, array: [{ text: 'Fern' }] })
    expect(Object.hasOwn(value, 'absent')).toBe(true)
    expect(transportValue(undefined)).toBeUndefined()
    const cycle: Record<string, unknown> = {}; cycle.self = cycle
    for (const invalid of [NaN, Infinity, 1n, () => {}, Symbol('invalid'), [undefined], new Array(1), new Date(), new Map(), cycle, Object.defineProperty({}, 'hidden', { value: 'value' }), { get value() { throw new Error('getter must not run') } }]) {
      expect(() => transportValue(invalid)).toThrow(/Assistant response/)
    }
  })

  it('resolves external and home paths in ordinary Chat only with Full access', async () => {
    await saveChat('/realm', { id: 'native-chat', title: 'Code', createdAt: 1, updatedAt: 1, messages: [{ role: 'user', content: 'Create a fern study.' }] })
    const root = { id: crypto.randomUUID(), projectId: 'access-full', path: '/', name: 'full' }
    const access = vi.fn(async () => ({ mode: 'full' as const, root, cwd: '/fixture/home', home: '/fixture/home' }))
    const context = await executionContext('native-chat', { ...api, projects: { access } } as unknown as PluginBackendApi)
    const dispose = register({ ...api, projects: { access } } as unknown as PluginBackendApi)
    try {
      const request = rpc.handle.mock.calls.find(([method]) => method === 'projects.request')![1]
      expect(await request({ method: 'execution', payload: { chatId: 'native-chat' } })).toMatchObject({ mode: 'full', roots: [root], cwd: '/fixture/home' })
    } finally { await dispose() }
    expect(context.project).toBeUndefined()
    expect(executionFile(context, root.id, '~/Desktop/fern.py')).toEqual({ rootId: root.id, path: 'fixture/home/Desktop/fern.py' })
    expect(executionFile(context, root.id, '/fixture/code/fern.py')).toEqual({ rootId: root.id, path: 'fixture/code/fern.py' })
    const realm = { ...context, mode: 'realm' as const, root: { ...root, path: '/realm' }, cwd: '/realm' }
    expect(() => executionFile(realm, root.id, '~/Desktop/fern.py')).toThrow('Full access')
    expect(() => executionFile(realm, root.id, '../external/fern.py')).toThrow('Full access')
    expect(executionFile(realm, root.id, 'fern.py')).toEqual({ rootId: root.id, path: 'fern.py' })
    expect(() => executionFile(context, crypto.randomUUID(), 'fern.py')).toThrow('access changed')
  })

  it('reuses the conversation already loaded for the turn instead of reading it again (4.9)', async () => {
    const root = { id: crypto.randomUUID(), projectId: 'access-realm', path: '/realm', name: 'realm' }
    const access = vi.fn(async () => ({ mode: 'realm' as const, root, cwd: '/realm', home: '/fixture/home' }))
    const owner = { ...api, projects: { access } } as unknown as PluginBackendApi
    await expect(executionContext('not-on-disk', owner)).rejects.toThrow('Conversation is unavailable')
    expect(await executionContext('not-on-disk', owner, { id: 'not-on-disk' })).toMatchObject({ cwd: '/realm', roots: [root] })
    await expect(executionContext('not-on-disk', owner, { id: 'other-chat' })).rejects.toThrow('Conversation is unavailable')
  })

  it('lists the latest conversational preview without tool output and clears it with history', async () => {
    const thread = { id: 'preview', title: 'Moss survey', createdAt: 1, updatedAt: 2, messages: [
      { role: 'user' as const, content: 'Describe the canopy.' },
      { role: 'assistant' as const, content: 'Moss retains\nwater.' },
      { role: 'tool' as const, content: 'Internal tool result' }
    ] }
    await saveChat('/realm', thread)
    expect(await listChats('/realm')).toEqual([expect.objectContaining({ preview: 'Moss retains water.' })])
    await saveChat('/realm', { ...thread, messages: [] })
    expect(await listChats('/realm')).toEqual([])
  })
  it('indexes full conversation content and tracks rename, clear, deletion and cache rebuilding', async () => {
    const thread = { id: 'search-chat', title: 'Canopy survey', createdAt: 1, updatedAt: 2, messages: [
      { role: 'user' as const, content: 'Find the rare fern.' },
      { role: 'assistant' as const, content: 'It grows under the canopy.' },
      { role: 'tool' as const, content: 'Hidden tool payload' },
      { role: 'system' as const, content: 'Hidden system instruction' }
    ] }
    const search = api.data.dataset('chat_search')
    await saveChat('/realm', thread)
    expect(await search.get({ id: thread.id })).toMatchObject({ title: 'Canopy survey', content: 'Find the rare fern.\nIt grows under the canopy.' })
    await renameChat('/realm', thread.id, 'Fern habitat')
    expect(await search.get({ id: thread.id })).toMatchObject({ title: 'Fern habitat' })
    await search.delete({ id: thread.id })
    await search.upsert({ id: 'stale', title: '', content: '', preview: '', updatedAt: 0 })
    await rebuildChatSearch('/realm')
    expect(await search.get({ id: thread.id })).toMatchObject({ title: 'Fern habitat' })
    expect(await search.get({ id: 'stale' })).toBeNull()
    await clearChat('/realm', thread.id)
    expect(await search.get({ id: thread.id })).toBeNull()
    await deleteChat('/realm', thread.id)
    expect(await search.get({ id: thread.id })).toBeNull()
  })
  it('keeps what a chat used when it is cleared or deleted', async () => {
    const store = chatStore(), sink = trajectorySink(api as unknown as PluginBackendApi, store), used = async () => (await readAssistantUsageSummary(chatStore())).month.inputTokens
    const call = (id: string, inputTokens: number) => sink.write({ id, conversationId: 'used', turnId: 'run', turnStartedAt: Date.now(), startedAt: Date.now(), position: 1, kind: 'model', state: 'completed', text: '', model: 'fern-1', options: { provider: 'meadow' }, inputTokens, outputTokens: 0 })
    const before = await used()
    await saveChat('/realm', { id: 'used', title: 'Rows', createdAt: 1, updatedAt: 1, messages: [{ id: 'u1', role: 'user', content: 'Count rows' }] })
    await call('r1', 1200)
    await clearChat('/realm', 'used')
    expect(await store.files.read(store.file('used', 'trajectory.jsonl'))).toBeNull()
    expect(await used() - before).toBe(1200)
    await call('r2', 300)
    await deleteChat('/realm', 'used')
    expect(await store.exists('used')).toBe(false)
    expect(await used() - before).toBe(1500)
  })
  it('clears the spilled full results and the compaction of the cleared messages with /clear and keeps the chat', async () => {
    const id = 'clear-spill', outputs = `.valley/plugins/data/nausicaa.assistant/chats/${id}/outputs`
    await saveChat('/realm', { id, title: 'Rows', createdAt: 1, updatedAt: 1, messages: [{ id: 'u1', role: 'user', content: 'Count rows' }, { id: 'a1', role: 'assistant', content: '', toolCalls: [{ id: 'k1', name: 'files_read', arguments: {} }] }, { id: 't1', role: 'tool', toolCallId: 'k1', content: 'preview', spill: { file: 'k1.txt', bytes: 20000, chars: 20000 } }] })
    files.set(`${outputs}/k1.txt`, encoder.encode('row\n'.repeat(5000)))
    await chatStore().append(id, [{ type: 'compaction', compaction: { id: 'c1', stage: 'trim', messageIds: ['t1'], charsBefore: 20000, charsAfter: 5000 } }])
    await clearChat('/realm', id)
    expect(files.has(`${outputs}/k1.txt`)).toBe(false)
    const log = await chatStore().log(id)
    expect(log.messages).toEqual([])
    expect(log.compaction.trimmed.size).toBe(0)
    expect(await readChat('/realm', id)).toMatchObject({ id, title: 'Rows' })
  })
  it('rebuilds a 3,000-row search index in selected pages without reading the indexed text', async () => {
    const search = api.data.dataset('chat_search')
    for (const id of ['moss-chat', 'fern-chat', 'reed-chat']) await saveChat('/realm', { id, title: `Survey ${id}`, createdAt: 1, updatedAt: 2, messages: [{ role: 'user' as const, content: `Count the ${id}.` }, { role: 'assistant' as const, content: 'Forty patches.' }] })
    const byId = (rows: Array<Record<string, unknown>>) => [...rows].sort((a, b) => String(a.id).localeCompare(String(b.id)))
    const reference = byId((await search.query({ limit: 10000 })).rows)
    expect(reference).toHaveLength(3)
    await search.upsert({ id: 'fern-chat', title: 'Outdated', content: 'stale', preview: '', updatedAt: 2 })
    await search.delete({ id: 'reed-chat' })
    for (let index = 0; index < 2998; index++) await search.upsert({ id: `stale-${String(index).padStart(4, '0')}`, title: 'Old survey', content: 'Lichen count. '.repeat(50), preview: 'Lichen count.', updatedAt: 1 })
    expect(await search.count()).toBe(3000)
    const dataset = api.data.dataset.bind(api.data), queries: Array<{ select?: string[]; limit?: number }> = []
    vi.spyOn(api.data, 'dataset').mockImplementation(((name: string) => {
      const table = dataset(name)
      if (name !== 'chat_search') return table
      return { ...table, query: async (options: { select?: string[]; limit?: number } = {}) => {
        queries.push(structuredClone(options))
        const page = await table.query(options)
        return options.select ? { ...page, rows: page.rows.map(row => Object.fromEntries(options.select!.map(field => [field, row[field]]))) } : page
      } }
    }) as never)
    await rebuildChatSearch('/realm')
    vi.mocked(api.data.dataset).mockRestore()
    expect(queries).toHaveLength(30)
    for (const query of queries) expect(query).toMatchObject({ select: ['id', 'title', 'updatedAt'], limit: 100 })
    expect(byId((await search.query({ limit: 10000 })).rows)).toEqual(reference)
  })
  it('appends only new message text to the conversation search row and rebuilds it after edits or drift', async () => {
    const dataset = api.data.dataset.bind(api.data), upserts: unknown[] = []
    vi.spyOn(api.data, 'dataset').mockImplementation(((name: string) => { const table = dataset(name); return name === 'chat_search' ? { ...table, upsert: async (record: Parameters<typeof table.upsert>[0]) => { upserts.push(structuredClone(record)); await table.upsert(record) } } : table }) as never)
    const search = api.data.dataset('chat_search')
    const first = { role: 'user' as const, content: 'Find the rare fern.' }, tool = { role: 'tool' as const, content: 'Hidden tool payload' }, second = { role: 'assistant' as const, content: 'Er wächst unter dem Blätterdach.' }, edited = { role: 'user' as const, content: 'Find the moss.' }
    const thread = { id: 'delta-chat', title: 'Farn äöü', createdAt: 1, updatedAt: 1, messages: [first] }
    await saveChat('/realm', thread)
    await saveChat('/realm', { ...thread, updatedAt: 2, messages: [first, tool] })
    expect(upserts).toHaveLength(1)
    await saveChat('/realm', { ...thread, updatedAt: 3, messages: [first, tool, second] })
    expect(upserts).toHaveLength(2)
    expect(upserts.at(-1)).toEqual({ id: thread.id, title: 'Farn äöü', content: 'Find the rare fern.\nEr wächst unter dem Blätterdach.', preview: 'Er wächst unter dem Blätterdach.', updatedAt: 3 })
    await saveChat('/realm', { ...thread, updatedAt: 4, messages: [edited, second] })
    expect(await search.get({ id: thread.id })).toMatchObject({ content: 'Find the moss.\nEr wächst unter dem Blätterdach.', updatedAt: 4 })
    await search.upsert({ id: thread.id, title: 'Farn äöü', content: 'stale', preview: '', updatedAt: 4 })
    await saveChat('/realm', { ...thread, updatedAt: 5, messages: [edited, second, first] })
    expect(await search.get({ id: thread.id })).toMatchObject({ content: 'Find the moss.\nEr wächst unter dem Blätterdach.\nFind the rare fern.', preview: 'Find the rare fern.', updatedAt: 5 })
    await saveChat('/realm', { ...thread, updatedAt: 6, messages: [] })
    expect(await search.get({ id: thread.id })).toBeNull()
  })
  it('persists queued input and its attachment ownership before sending', async () => {
    const attachment = await importAttachment({ fileName: 'moss.txt', kind: 'file', bytes: new TextEncoder().encode('Moss inventory') })
    const thread = { id: 'queued-chat', title: 'Queued', createdAt: 1, updatedAt: 1, messages: [], pendingMessages: [{ id: crypto.randomUUID(), text: 'Compare plants', attachments: [attachment] }] }
    await saveChat('/realm', thread)
    expect((await readChat('/realm', thread.id))?.pendingMessages).toEqual(thread.pendingMessages)
    const queued = (await readChat('/realm', thread.id))!.pendingMessages![0].attachments![0]
    expect(queued.path).toBe('.valley/plugins/data/nausicaa.assistant/chats/queued-chat/attachments/moss.txt')
    await discardAttachment(attachment.id!, thread.id)
    expect(files.has(queued.path)).toBe(true)
  })
  it('saves and clears reasoning effort with conversation metadata', async () => {
    const thread = { id: 'effort', title: 'Fern survey', createdAt: 1, updatedAt: 1, messages: [], reasoningEffort: 'max' as const }
    await saveChat('/realm', thread)
    expect((await readChat('/realm', thread.id))?.reasoningEffort).toBe('max')
    await saveChat('/realm', { ...thread, reasoningEffort: undefined })
    expect((await readChat('/realm', thread.id))?.reasoningEffort).toBeUndefined()
  })
  it('returns empty activity for a new conversation before its first save', async () => {
    expect(await activityRequest('list', { chatId: 'unsaved' })).toEqual({ events: [], done: true, nextOffset: 0 })
    expect(files.size).toBe(0)
    await expect(activityRequest('readOutput', { chatId: 'unsaved', outputRef: 'a'.repeat(64) })).rejects.toThrow('unavailable')
  })
  it('joins accepted RPC persistence before closing storage and rejects new work during unload', async () => {
    const dispose = register(api as unknown as PluginBackendApi)
    let finish!: () => void
    const original = api.storage.writeDocument
    const write = vi.spyOn(api.storage, 'writeDocument').mockImplementationOnce(async (...args) => { await new Promise<void>(resolve => { finish = resolve }); return original(...args) })
    const close = vi.spyOn(api.storage, 'close')
    try {
      const save = rpc.handle.mock.calls.find(([method]) => method === 'ai.writeRule')![1]
      const saving = save({ name: 'forest', content: 'Preserve the wetlands', expectedRevision: 0 })
      await vi.waitFor(() => expect(write).toHaveBeenCalledOnce())
      let disposed = false
      const draining = dispose().then(() => { disposed = true })
      await expect(save({ name: 'late', content: 'not accepted', expectedRevision: 0 })).rejects.toThrow('closing')
      await Promise.resolve(); expect(disposed).toBe(false)
      const heldGrant = write.mock.calls[0][0].handle
      expect(close).not.toHaveBeenCalledWith(heldGrant)
      finish(); await saving; await draining
      expect([...files.values()].some(value => decoder.decode(value) === 'Preserve the wetlands')).toBe(true)
      expect(close).toHaveBeenCalled()
    } finally { finish?.(); await dispose(); write.mockRestore(); close.mockRestore() }
  })

  it('keeps the real submit command pending through the scoped run and final save', async () => {
    await saveChat('/realm', { id: 'owned-submit', title: 'Owned', createdAt: 1, updatedAt: 1, messages: [] })
    let finish!: () => void
    const run = vi.spyOn(AssistantRuntime.prototype as unknown as { run: CoordinatorPorts['run'] }, 'run').mockImplementation(async (_session, _turn, controls) => {
      expect(controls.api).toBe(owner)
      await new Promise<void>(resolve => { finish = resolve })
      await controls.message({ role: 'assistant', content: 'Owner reply' })
    })
    const owner = { ...api, storage: { ...api.storage, move: vi.fn(api.storage.move), write: vi.fn(api.storage.write) } } as unknown as PluginBackendOperationContext['api']
    const dispose = register(api as unknown as PluginBackendApi)
    try {
      let completed = false
      const result = commandOf('sessionSubmitCommand')({ input: { id: 'owned-turn', conversationId: 'owned-submit', text: 'Hello' } }, operation(owner)).then(value => { completed = true; return value })
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
      expect(completed).toBe(false)
      finish(); expect(await result).toMatchObject({ state: 'IDLE', thread: { messages: [{ content: 'Owner reply' }] } })
      expect(owner.storage.move).toHaveBeenCalled()
      // The turn's history and run are written as the submitting operation.
      expect(owner.storage.write).toHaveBeenCalledWith(expect.objectContaining({ path: expect.stringContaining('owned-submit/events.jsonl') }), expect.any(String), true)
    } finally { finish?.(); await dispose(); run.mockRestore() }
  })

  it('runs send-message as a backend-owned command with no window to a terminal thread and keeps one turn per execution id', async () => {
    await saveChat('/realm', { id: 'owned-send', title: 'Owned send', createdAt: 1, updatedAt: 1, messages: [] })
    let finish!: () => void
    const run = vi.spyOn(AssistantRuntime.prototype as unknown as { run: CoordinatorPorts['run'] }, 'run').mockImplementation(async (_session, turn, controls) => {
      expect(turn).toMatchObject({ id: 'send-execution', targetFallback: 'sole-window' })
      await controls.message({ id: turn!.id, role: 'user', content: turn!.text })
      await new Promise<void>(resolve => { finish = resolve })
      await controls.message({ role: 'assistant', content: 'Sent reply' })
    })
    const dispose = register(api as unknown as PluginBackendApi)
    try {
      const send = commandOf('sendMessageCommand'), reconcile = commandOf('sendMessageReconcile')
      const envelope = { input: { id: 'owned-send', text: 'Write fern.md' }, execution: { id: 'send-execution', correlationId: 'send-correlation' } }
      const result = send(envelope)
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
      expect(await reconcile(envelope, operation())).toEqual({ outcome: 'pending' })
      finish()
      const sent = assertCommandOutput('send-message', await result)
      expect(sent).toMatchObject({ id: 'owned-send', messages: [{ id: 'send-execution', role: 'user', content: 'Write fern.md' }, { role: 'assistant', content: 'Sent reply' }] })
      expect(await send(envelope, operation())).toMatchObject({ messages: [{ id: 'send-execution' }, { content: 'Sent reply' }] })
      expect(run).toHaveBeenCalledOnce()
      expect(await reconcile(envelope, operation())).toMatchObject({ outcome: 'applied', value: { id: 'owned-send', messages: [{ id: 'send-execution' }, { content: 'Sent reply' }] } })
      expect(await reconcile({ ...envelope, execution: { id: 'never-sent' } }, operation())).toEqual({ outcome: 'not-applied' })
      await chatStore().append('owned-send', [{ type: 'turn', record: { turn: { id: 'withdrawn-send', conversationId: 'owned-send', text: '' }, state: 'REMOVED' } }])
      expect(await reconcile({ ...envelope, execution: { id: 'withdrawn-send' } }, operation())).toEqual({ outcome: 'not-applied' })
    } finally { finish?.(); await dispose(); run.mockRestore() }
  })

  it('admits a send while window requests fill the shared bound and names the backlog when a request is refused', async () => {
    await saveChat('/realm', { id: 'busy-send', title: 'Busy send', createdAt: 1, updatedAt: 1, messages: [] })
    const run = vi.spyOn(AssistantRuntime.prototype as unknown as { run: CoordinatorPorts['run'] }, 'run').mockImplementation(async (_session, turn, controls) => {
      await controls.message({ id: turn!.id, role: 'user', content: turn!.text })
      await controls.message({ role: 'assistant', content: 'Busy reply' })
    })
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const policyRead = api.policy.read
    const dispose = register(api as unknown as PluginBackendApi)
    try {
      const guard = rpc.handle.mock.calls.find(([method]) => method === 'ai.getGuard')![1] as (input: unknown) => Promise<unknown>
      const available = () => guard({})
      // Started first, so the backend's own startup reads never wait on the held policy.
      await available()
      api.policy.read = (async () => { await held; return policyRead() }) as typeof policyRead
      const send = commandOf('sendMessageCommand')
      const reads = Array.from({ length: 64 }, () => Promise.resolve(available()))
      const refused = await Promise.resolve(available()).then(() => null, (error: unknown) => error)
      expect(refused).toMatchObject({ message: 'Too many Assistant requests are pending', code: 'ASSISTANT_BUSY', outcome: 'not-applied', retryable: true, details: { pending: 64, turns: 0 } })
      expect((refused as { details: { oldestAgeMs: number } }).details.oldestAgeMs).toBeGreaterThanOrEqual(0)
      const envelope = { input: { id: 'busy-send', text: 'Still heard' }, execution: { id: 'busy-execution', correlationId: 'busy-correlation' } }
      expect(await send(envelope, operation())).toMatchObject({ id: 'busy-send', messages: [{ id: 'busy-execution', content: 'Still heard' }, { content: 'Busy reply' }] })
      expect(run).toHaveBeenCalledOnce()
      release()
      expect(await Promise.all(reads)).toHaveLength(64)
    } finally { release(); api.policy.read = policyRead; await dispose(); run.mockRestore() }
  })

  it('stops a cancelled backend send and reports it not applied only while no tool beyond catalog discovery ran, from the command and from reconcile', async () => {
    for (const id of ['cancelled-send', 'touched-send', 'discovered-send']) await saveChat('/realm', { id, title: id, createdAt: 1, updatedAt: 1, messages: [] })
    let entered: (() => void) | undefined
    const run = vi.spyOn(AssistantRuntime.prototype as unknown as { run: CoordinatorPorts['run'] }, 'run').mockImplementation(async (session, turn, controls) => {
      await controls.message({ id: turn!.id, role: 'user', content: turn!.text })
      if (session.conversationId === 'touched-send') await controls.message({ role: 'tool', content: '{}', toolCallId: 'write' })
      if (session.conversationId === 'discovered-send') {
        await controls.state('INFERRING')
        await controls.message({ role: 'assistant', content: 'I will check the file commands first.', toolCalls: [{ id: 'list', name: 'command_list', arguments: { filter: 'file' } }, { id: 'describe', name: 'command_describe', arguments: { command: 'file:create' } }] })
        await controls.state('AWAITING_TOOLS', 'command_list')
        await controls.state('EXECUTING_TOOLS', 'command_list')
        await controls.message({ role: 'tool', content: '{}', toolCallId: 'list' })
        await controls.message({ role: 'tool', content: '{}', toolCallId: 'describe' })
        await controls.state('INFERRING')
      }
      entered?.()
      await new Promise<void>((_resolve, reject) => controls.signal.addEventListener('abort', () => reject(new Error('Execution interrupted')), { once: true }))
    })
    const dispose = register(api as unknown as PluginBackendApi)
    try {
      const reconcile = commandOf('sendMessageReconcile')
      const cancel = async (id: string) => {
        const controller = new AbortController(), envelope = { input: { id, text: 'List streams, then write fern.md' }, execution: { id: `${id}-turn` } }
        const running = new Promise<void>(resolve => { entered = resolve })
        const result = commandOf('sendMessageCommand')(envelope, { ...operation(), cancellation: valleyCancellationOf(controller) }).catch((error: unknown) => error)
        await running; controller.abort()
        return { envelope, error: await result }
      }
      const untouched = await cancel('cancelled-send')
      expect(untouched.error).toMatchObject({ outcome: 'not-applied' })
      expect(await commandOf('sessionSnapshotCommand')({ input: { conversationId: 'cancelled-send' } })).toMatchObject({ state: 'INTERRUPTED', currentTurn: { id: 'cancelled-send-turn' } })
      expect(await reconcile(untouched.envelope)).toEqual({ outcome: 'not-applied' })
      const touched = await cancel('touched-send')
      expect(touched.error).toMatchObject({ message: expect.any(String) })
      expect((touched.error as { outcome?: string }).outcome).toBeUndefined()
      expect(await reconcile(touched.envelope)).toEqual({ outcome: 'pending' })
      const discovered = await cancel('discovered-send')
      expect(discovered.error).toMatchObject({ outcome: 'not-applied' })
      expect(await reconcile(discovered.envelope)).toEqual({ outcome: 'not-applied' })
      expect(run).toHaveBeenCalledTimes(3)
    } finally { await dispose(); run.mockRestore() }
  })

  it('reports a cancelled send not applied when the cancelled operation API refuses every call, as the plugin runtime does', async () => {
    await saveChat('/realm', { id: 'closed-send', title: 'closed-send', createdAt: 1, updatedAt: 1, messages: [] })
    let entered!: () => void
    const running = new Promise<void>(resolve => { entered = resolve })
    const run = vi.spyOn(AssistantRuntime.prototype as unknown as { run: CoordinatorPorts['run'] }, 'run').mockImplementation(async (_session, turn, controls) => {
      await controls.message({ id: turn!.id, role: 'user', content: turn!.text })
      entered()
      await new Promise<void>((_resolve, reject) => controls.signal.addEventListener('abort', () => reject(new Error('Execution interrupted')), { once: true }))
    })
    const controller = new AbortController()
    const closing = <T extends object>(target: T): T => new Proxy(target, { get: (object, key, receiver) => {
      const value = Reflect.get(object, key, receiver)
      if (typeof value === 'function') return (...args: unknown[]) => { if (controller.signal.aborted) return Promise.reject(new Error('Plugin runtime operation is closed')); return value.apply(object, args) }
      return value && typeof value === 'object' ? closing(value) : value
    } })
    const owner = closing(api) as unknown as PluginBackendOperationContext['api']
    const dispose = register(api as unknown as PluginBackendApi)
    try {
      const envelope = { input: { id: 'closed-send', text: 'List streams, then write fern.md' }, execution: { id: 'closed-send-turn' } }
      const result = commandOf('sendMessageCommand')(envelope, { ...operation(owner), cancellation: valleyCancellationOf(controller) }).catch((error: unknown) => error)
      await running; controller.abort()
      expect(await result).toMatchObject({ outcome: 'not-applied' })
    } finally { await dispose(); run.mockRestore() }
  })

  it('rejects a real chat command after its scoped write is revoked without using background storage', async () => {
    await saveChat('/realm', { id: 'revoked-rename', title: 'Original', createdAt: 1, updatedAt: 1, messages: [] })
    const dispose = register(api as unknown as PluginBackendApi)
    let release!: () => void, revoked = false
    const move = vi.fn<PluginBackendApi['storage']['move']>(async (from, to) => { await new Promise<void>(resolve => { release = resolve }); if (revoked) throw new Error('Operation revoked'); return api.storage.move(from, to) })
    const owner = { ...api, storage: { ...api.storage, move } } as unknown as PluginBackendOperationContext['api']
    try {
      const ready = rpc.handle.mock.calls.find(([method]) => method === 'ai.listChats')![1]
      await ready({})
      const background = vi.spyOn(api.storage, 'move')
      const result = commandOf('renameChatCommand')({ input: { id: 'revoked-rename', title: 'Denied title' } }, operation(owner))
      await vi.waitFor(() => expect(release).toBeTypeOf('function')); revoked = true; release()
      await expect(result).rejects.toThrow('Operation revoked')
      expect(background).not.toHaveBeenCalled()
      expect((await readChat('/realm', 'revoked-rename'))?.title).toBe('Original')
      background.mockRestore()
    } finally { release?.(); await dispose() }
  })

  it('refuses renaming or pinning a missing, unsafe or deleted conversation as not applied', async () => {
    await saveChat('/realm', { id: 'removed-chat', title: 'Removed', createdAt: 1, updatedAt: 1, messages: [] })
    await deleteChat('/realm', 'removed-chat')
    const dispose = register(api as unknown as PluginBackendApi)
    try {
      await rpc.handle.mock.calls.find(([method]) => method === 'ai.listChats')![1]({})
      for (const [method, input] of [['renameChatCommand', { title: 'Ghost' }], ['setChatPinnedCommand', { pinned: true }], ['updateChatCommand', { patch: { pinned: true } }]] as const) {
        for (const id of ['missing-chat', '..', 'removed-chat']) await expect(commandOf(method)({ input: { id, ...input } })).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND', outcome: 'not-applied', retryable: false })
      }
      expect([...files.keys()].filter(file => file.includes('missing-chat') || file.includes('removed-chat'))).toEqual([])
    } finally { await dispose() }
  })

  it('keeps provider sends and endpoint credential rebinding on the scoped operation API', async () => {
    const handle = crypto.randomUUID()
    const credentials = { ...api.credentials, state: vi.fn(async () => 'ok'), handle: vi.fn(async () => handle) }
    let provider: 'telegram' | 'whatsapp' = 'telegram'
    const fetchStream = vi.fn(async () => ({ status: 200, headers: {}, streamId: 'stream' }))
    const readStream = vi.fn(async () => ({ done: true, bodyBase64: btoa(JSON.stringify(provider === 'telegram' ? { ok: true, result: { message_id: 9 } } : { messages: [{ id: 'reply' }] })) }))
    const owner = { ...api, credentials, network: { fetchStream, readStream, cancel: vi.fn(async () => {}) } } as unknown as PluginBackendOperationContext['api']
    expect(await dispatchTelegram(handle, { kind: 'telegram', conversationId: 'chat', chatRef: '9' }, { type: 'text', text: 'Scoped send' }, undefined, owner)).toEqual(['9'])
    expect(fetchStream.mock.calls).toHaveLength(1)
    provider = 'whatsapp'
    await getCredential('/realm', 'channel:fixture', [{ host: 'graph.facebook.com', port: 443, security: 'tls' }], owner)
    expect(await dispatchWhatsApp(handle, { type: 'whatsapp', phoneNumberId: 'number' }, { kind: 'whatsapp', conversationId: 'chat', chatRef: '9' }, { type: 'text', text: 'Scoped send' }, undefined, owner)).toEqual(['reply'])
    expect(credentials.handle).toHaveBeenCalledTimes(2)
    expect(api.credentials.handle).not.toHaveBeenCalled()
    expect(fetchStream).toHaveBeenCalledTimes(2)
    expect(readStream).toHaveBeenCalledTimes(2)
    fetchStream.mockRejectedValueOnce(new Error('Operation revoked'))
    await expect(dispatchTelegram(handle, { kind: 'telegram', conversationId: 'chat', chatRef: '9' }, { type: 'text', text: 'Rejected send' }, undefined, owner)).rejects.toThrow('Operation revoked')
    expect(owner.network.cancel).toHaveBeenCalledOnce()
  })

  it('keeps a held storage grant and physical write on its captured backend API', async () => {
    const originalOpen = vi.mocked(api.storage.open).getMockImplementation()!
    let finish!: () => void
    vi.mocked(api.storage.open).mockImplementationOnce(async input => { await new Promise<void>(resolve => { finish = resolve }); return originalOpen(input) })
    const held = writeFile('/realm/.valley/plugins/data/nausicaa.assistant/old.txt', 'Old accepted text')
    await vi.waitFor(() => expect(api.storage.open).toHaveBeenCalledOnce())
    const replacement = { storage: { open: vi.fn(), write: vi.fn(), close: vi.fn() } } as unknown as PluginBackendApi
    initBackend(replacement)
    finish(); await held
    expect(files.get('.valley/plugins/data/nausicaa.assistant/old.txt')).toEqual(encoder.encode('Old accepted text'))
    expect(replacement.storage.write).not.toHaveBeenCalled()
    await releaseFileAccess(api as unknown as PluginBackendApi)
    expect(replacement.storage.close).not.toHaveBeenCalled()
    initBackend(api as unknown as PluginBackendApi)
  })





  it('starts and says so once when something of Assistant 2 could not be copied', async () => {
    const data = '.valley/plugins/data/nausicaa.assistant'
    files.set(`${data}/settings.md`, encoder.encode('---\nschemaVersion: 1\n---\n\n# Assistant settings\n'))
    files.set(`${data}/chats/fern/settings.json`, encoder.encode('{"id":"fe'))
    const dispose = register(api as unknown as PluginBackendApi)
    try {
      const listChats = rpc.handle.mock.calls.find(([method]) => method === 'ai.listChats')![1]
      await listChats({})
      const messages = rpc.emit.mock.calls.filter(([name]) => name === 'backendError').map(([, value]) => value)
      expect(messages).toEqual([`Some chats, files or settings of Assistant 2 could not be copied (1). Your old files are unchanged, and the Assistant tries again at the next start. The reasons are in ${data}/state/import-2x.json.`])
      expect(JSON.parse(decoder.decode(files.get(`${data}/state/import-2x.json`))).failed).toEqual({ 'chats/fern': 'settings.json cannot be read' })
    } finally { await dispose() }
  })

  it('says that settings of Assistant 2 were left out because these were changed here already', async () => {
    const data = '.valley/plugins/data/nausicaa.assistant', own = '---\nschemaVersion: 2\nshowTelegram: false\n---\n\n# Changed here\n'
    files.set(`${data}/settings.md`, encoder.encode('---\nschemaVersion: 1\n---\n\n# Assistant settings\n'))
    files.set(`${data}/settings.v2.md`, encoder.encode(own))
    const dispose = register(api as unknown as PluginBackendApi)
    try {
      await rpc.handle.mock.calls.find(([method]) => method === 'ai.listChats')![1]({})
      expect(rpc.emit.mock.calls.filter(([name]) => name === 'backendError').map(([, value]) => value)).toEqual(['Already changed here, so the old version from Assistant 2 was not taken over: settings.md.'])
      expect(decoder.decode(files.get(`${data}/settings.v2.md`))).toBe(own)
    } finally { await dispose() }
  })

  it('says once that the "Block here" and "Always ask here" answers of Assistant 2 no longer apply', async () => {
    const data = '.valley/plugins/data/nausicaa.assistant'
    files.set(`${data}/settings.md`, encoder.encode('---\nschemaVersion: 1\n---\n\n# Assistant settings\n'))
    files.set(`${data}/chats/fern/settings.json`, encoder.encode('{"id":"fern","title":"Fern survey"}'))
    files.set(`${data}/chats/fern/guard-overrides.json`, encoder.encode('{"tools":{"notes.write":{"decision":"deny"}}}'))
    const dispose = register(api as unknown as PluginBackendApi)
    try {
      await rpc.handle.mock.calls.find(([method]) => method === 'ai.listChats')![1]({})
      const messages = rpc.emit.mock.calls.filter(([name]) => name === 'backendError').map(([, value]) => String(value))
      expect(messages).toHaveLength(1)
      expect(messages[0]).toContain('“Block here” and “Always ask here” from Assistant 2 no longer apply. Chats that had some: 1')
    } finally { await dispose() }
  })

  it('starts no channel while the messages Assistant 2 answered already are not known', async () => {
    const data = '.valley/plugins/data/nausicaa.assistant', datasets = api.data
    files.set(`${data}/settings.md`, encoder.encode('---\nschemaVersion: 1\n---\n\n# Assistant settings\n'))
    const ensureStarted = vi.spyOn(channelManager, 'ensureStarted').mockResolvedValue(), hold = vi.spyOn(channelManager, 'hold')
    const start = async () => {
      const dispose = register(api as unknown as PluginBackendApi)
      try { await rpc.handle.mock.calls.find(([method]) => method === 'ai.listChats')![1]({}) } finally { await dispose() }
    }
    try {
      api.data = { ...datasets, dataset: ((name: string) => { if (name === 'inbound_receipts') throw new Error('The database is locked'); return datasets.dataset(name) }) as typeof datasets.dataset }
      await start()
      expect(ensureStarted).not.toHaveBeenCalled()
      expect(hold).toHaveBeenLastCalledWith(expect.stringContaining('Telegram and WhatsApp stay off until the next start'))
      expect(rpc.emit).toHaveBeenCalledWith('backendError', expect.stringContaining('Telegram and WhatsApp stay off until the next start'))
      api.data = datasets; rpc.handle.mockClear(); initBackend(api as unknown as PluginBackendApi)
      await start()
      expect(hold).toHaveBeenLastCalledWith(undefined)
      expect(ensureStarted).toHaveBeenCalledOnce()
    } finally { ensureStarted.mockRestore(); hold.mockRestore() }
  })

  it('seeds only its own Markdown metadata and opens no realm-wide grant at startup', async () => {
    const dispose = register(api as unknown as PluginBackendApi)
    try {
      const listChats = rpc.handle.mock.calls.find(([method]) => method === 'ai.listChats')![1]
      await listChats({})
      expect(api.storage.open).toHaveBeenCalledWith({ area: 'metadata', path: 'plugins/data/nausicaa.assistant', kind: 'directory', mode: 'read' })
      expect(api.storage.open).toHaveBeenCalledWith({ area: 'metadata', path: 'plugins/data/nausicaa.assistant', kind: 'directory', mode: 'write' })
      expect(vi.mocked(api.storage.open).mock.calls.every(([request]) => request.area === 'metadata' && request.path === 'plugins/data/nausicaa.assistant')).toBe(true)
      expect(files.has('.valley/plugins/data/nausicaa.assistant/settings.v2.md')).toBe(true)
      expect(files.has('.valley/plugins/data/nausicaa.assistant/state/import-2x.json')).toBe(false)
      expect(files.has('.valley/plugins/data/nausicaa.assistant/instructions/global.md')).toBe(true)
      // Personalities live only in personalities/<id>.md.
      expect(files.has('.valley/plugins/data/nausicaa.assistant/instructions/personality.md')).toBe(false)
      expect(files.has('.valley/plugins/data/nausicaa.assistant/personalities/default.md')).toBe(true)
    } finally { await dispose() }
  })

  it('reads a saved conversation when writes are denied and writes nothing', async () => {
    const directory = '.valley/plugins/data/nausicaa.assistant/chats/read-only'
    files.set(`${directory}/chat.json`, encoder.encode(JSON.stringify({ id: 'read-only', title: 'Canopy', createdAt: 1, updatedAt: 2, profileId: 'profile-a' })))
    files.set(`${directory}/events.jsonl`, encoder.encode(JSON.stringify({ type: 'message', at: 1, index: 0, message: { role: 'user', content: 'Forest inventory' } }) + '\n'))
    const original = vi.mocked(api.storage.open).getMockImplementation()!
    vi.mocked(api.storage.open).mockImplementation(async request => { if (request.mode === 'write') throw new Error('Write access denied'); return original(request) })
    try {
      expect(await readChat('/realm', 'read-only')).toMatchObject({ title: 'Canopy', profileId: 'profile-a', messages: [{ role: 'user', content: 'Forest inventory' }] })
      expect(files.has(`${directory}/settings.md`)).toBe(false)
      expect(files.size).toBe(2)
      await expect(saveChat('/realm', { id: 'read-only', title: 'Replacement', createdAt: 1, updatedAt: 3, messages: [] })).rejects.toThrow()
      expect(files.size).toBe(2)
      expect(await readChat('/realm', 'read-only')).toMatchObject({ title: 'Canopy' })
    } finally { vi.mocked(api.storage.open).mockImplementation(original) }
  })

  it('keeps saved history readable when write access is denied and upgrades only for a write', async () => {
    const file = '/realm/.valley/plugins/data/nausicaa.assistant/chats/old/thread.jsonl'
    files.set('.valley/plugins/data/nausicaa.assistant/chats/old/thread.jsonl', encoder.encode('saved history'))
    expect(await readFile(file)).toBe('saved history')
    expect(await readFile(file)).toBe('saved history')
    expect(api.storage.open).toHaveBeenCalledTimes(1)
    expect(api.storage.open).toHaveBeenLastCalledWith({ area: 'metadata', path: 'plugins/data/nausicaa.assistant', kind: 'directory', mode: 'read' })

    vi.mocked(api.storage.open).mockRejectedValueOnce(new Error('Write access denied'))
    await expect(writeFile(file, 'replacement')).rejects.toThrow('Write access denied')
    expect(await readFile(file)).toBe('saved history')
    expect(api.storage.open).toHaveBeenCalledTimes(2)
    expect(api.storage.open).toHaveBeenLastCalledWith({ area: 'metadata', path: 'plugins/data/nausicaa.assistant', kind: 'directory', mode: 'write' })

    await writeFile(file, 'new history')
    expect(await readFile(file)).toBe('new history')
    expect(api.storage.open).toHaveBeenCalledTimes(3)
    expect(api.storage.open).toHaveBeenLastCalledWith({ area: 'metadata', path: 'plugins/data/nausicaa.assistant', kind: 'directory', mode: 'write' })
  })

  it('reads saved chats and appends only new messages to the same history file', async () => {
    const directory = '.valley/plugins/data/nausicaa.assistant/chats/old'
    files.set(`${directory}/chat.json`, encoder.encode(JSON.stringify({ id: 'old', title: 'Blüten', createdAt: 1, updatedAt: 2 })))
    const initial = JSON.stringify({ type: 'message', at: 1, index: 0, message: { role: 'user', content: 'Grüsse ä ö ü ß' } }) + '\n'
    files.set(`${directory}/events.jsonl`, encoder.encode(initial))
    const thread = await readChat('/realm', 'old')
    expect(thread?.messages[0].content).toBe('Grüsse ä ö ü ß')
    thread!.messages.push({ role: 'assistant', content: 'Antwort' })
    await saveChat('/realm', thread!)
    const text = decoder.decode(files.get(`${directory}/events.jsonl`))
    expect(text.startsWith(initial)).toBe(true)
    expect(text.slice(initial.length).trim().split('\n').map(line => JSON.parse(line))).toMatchObject([{ type: 'message', index: 1, message: { role: 'assistant', content: 'Antwort' } }])
    expect([...files.keys()].some((path) => path.includes('plugins/assistant'))).toBe(false)
  })
  it('preserves Unicode across text chunks and arbitrary binary attachment bytes', async () => {
    const text = 'a'.repeat(256 * 1024 - 1) + '🪷 ä ö ü ß'
    await writeFile('/realm/.valley/plugins/data/nausicaa.assistant/large.txt', text)
    expect(await readFile('/realm/.valley/plugins/data/nausicaa.assistant/large.txt')).toBe(text)
    const binary = Uint8Array.from([0, 255, 128, 42])
    await writeFile('/realm/.valley/plugins/data/nausicaa.assistant/attachment.bin', binary)
    expect(files.get('.valley/plugins/data/nausicaa.assistant/attachment.bin')).toEqual(binary)
    await expect(storageLocation('/realm/unapproved/secret')).rejects.toThrow('no storage binding')
  })
  it('keeps channel credentials in device-local broker storage and returns only opaque handles', async () => {
    const endpoint = { host: 'api.example.test', port: 443, security: 'tls' as const }
    const key = channelKey('custom')
    expect(await hasSecret('/realm', key)).toBe(true)
    expect(credentials.presence).toHaveBeenCalledWith(key, { file: 'credentials.json', valueField: 'value' })
    expect(credentials.state).not.toHaveBeenCalled()
    expect(credentials.handle).not.toHaveBeenCalled()
    expect(await getCredential('/realm', key, [endpoint])).toBe('opaque-handle')
    expect(credentials.state).toHaveBeenCalledOnce()
    const source = credentials.handle.mock.calls[0][1]!
    expect(source.store).toEqual({ file: 'credentials.json', valueField: 'value' })
    expect(source.endpoints).toEqual([endpoint])
    await setSecret('/realm', key, 'new-key', [endpoint])
    expect(credentials.set).toHaveBeenCalledWith(key, 'new-key', [endpoint], { file: 'credentials.json', valueField: 'value' })
    expect(files.size).toBe(0)
  })

  it('deletes a chat with its own attachments only, preserving project and unknown files, and never revives it', async () => {
    const own = await importAttachment({ fileName: 'own.png', kind: 'image', bytes: encoder.encode('own'), chatId: 'first' })
    const inbox = await importAttachment({ fileName: 'inbox.txt', kind: 'file', bytes: encoder.encode('inbox'), folder: 'My inbox', chatId: 'first' })
    const other = await importAttachment({ fileName: 'other.png', kind: 'image', bytes: encoder.encode('other'), chatId: 'second' })
    const thread = (id: string, ids: string[]) => ({ id, title: id, createdAt: 1, updatedAt: 1, messages: [{ role: 'user' as const, content: 'See attachments', attachmentIds: ids }] })
    await saveChat('/realm', thread('first', [own.id!, inbox.id!]))
    await saveChat('/realm', thread('second', [other.id!]))
    expect([own.path, inbox.path]).toEqual(['.valley/plugins/data/nausicaa.assistant/chats/first/attachments/own.png', 'My inbox/first/inbox.txt'])
    // An attachment belongs to one chat: another chat cannot take it over.
    await expect(saveChat('/realm', thread('third', [own.id!]))).rejects.toThrow('Attachment is unavailable')
    files.set('project/generated.ts', encoder.encode('project source'))
    files.set('My inbox/uncertain.txt', encoder.encode('unknown owner'))
    await deleteChat('/realm', 'first')
    expect([...files.keys()].filter(file => file.includes('/first/') || file.startsWith('My inbox/first'))).toEqual([])
    expect(files.has(other.path)).toBe(true)
    expect(await readChat('/realm', 'first')).toBeNull()
    expect(files.has('project/generated.ts')).toBe(true)
    expect(files.has('My inbox/uncertain.txt')).toBe(true)
    await expect(saveChat('/realm', thread('first', []))).rejects.toThrow('deleted')
    await expect(renameChat('/realm', 'first', 'revived')).rejects.toThrow('deleted')
  })
  it('deletes every trace of a chat: its folder, attachments, outputs, trajectory, channel records, plans and search row', async () => {
    const id = 'trace-chat', other = 'kept-chat'
    for (const chat of [id, other]) {
      const own = await importAttachment({ fileName: 'plot.png', kind: 'image', bytes: encoder.encode(chat), chatId: chat })
      const inbox = await importAttachment({ fileName: 'inbox.txt', kind: 'file', bytes: encoder.encode(chat), folder: 'Inbox', chatId: chat })
      await saveChat('/realm', { id: chat, title: 'Moss', createdAt: 1, updatedAt: 1, source: 'telegram', channelId: 'telegram', chatRef: chat, messages: [{ role: 'user', content: 'Count the moss', attachmentIds: [own.id!, inbox.id!] }, { role: 'assistant', content: 'Forty plots.' }] })
      await chatStore().commit(chat, { run: { revision: 3, state: 'IDLE', runId: null, queue: [], paused: false, error: null }, events: [{ type: 'tool', execution: { id: 'run:k1', signature: 's', state: 'COMPLETED', effect: 'read' } }] })
      await appendActivity(chat, { runId: 'run', callId: 'k1', name: 'project_command', state: 'completed', timestamp: 1, arguments: { command: 'ls' }, result: { output: 'x'.repeat(20000) } })
      const sink = (await import('../src/backend/trajectory/store')).trajectorySink(api as never)
      await sink.write({ id: `${chat}:run:0`, conversationId: chat, turnId: 'run', turnStartedAt: 1, position: 0, kind: 'user', state: 'completed', text: 'Count the moss' })
      await sink.writeSchemas!([{ id: 'schema', conversationId: chat, name: 'files_read', description: 'Read', parameters: {} } as never])
      await channelStore().put('telegram', 'receipt', { id: `inbound:telegram:${chat}`, conversationId: chat, channelId: 'telegram', chatRef: chat, receivedAt: Date.now() })
      await channelStore().put('telegram', 'delivery', { id: `reply:${chat}:a1`, conversationId: chat, destination: { kind: 'telegram', conversationId: chat, channelId: 'telegram', chatRef: chat }, content: { type: 'text', text: 'Forty plots.' }, state: 'ACCEPTED', providerMessageIds: ['p1'] } as never)
      files.set(`.valley/plugins/data/nausicaa.assistant/chats/${chat}/plans/r1/plan.md`, encoder.encode('# Plan'))
    }
    const traces = (chat: string) => [...files.keys()].filter(file => file.includes(chat) || decoder.decode(files.get(file)).includes(chat))
    expect(traces(id).map(file => file.replace(/[0-9a-f]{64}/, '<ref>'))).toEqual(expect.arrayContaining([
      `.valley/plugins/data/nausicaa.assistant/chats/${id}/chat.json`, `.valley/plugins/data/nausicaa.assistant/chats/${id}/events.jsonl`, `.valley/plugins/data/nausicaa.assistant/chats/${id}/run.json`,
      `.valley/plugins/data/nausicaa.assistant/chats/${id}/trajectory.jsonl`, `.valley/plugins/data/nausicaa.assistant/chats/${id}/tool-schemas.json`, `.valley/plugins/data/nausicaa.assistant/chats/${id}/attachments/plot.png`,
      `.valley/plugins/data/nausicaa.assistant/chats/${id}/outputs/<ref>.txt`, `Inbox/${id}/inbox.txt`, '.valley/plugins/data/nausicaa.assistant/channels/telegram/inbound.jsonl', '.valley/plugins/data/nausicaa.assistant/channels/telegram/outbound.jsonl', `.valley/plugins/data/nausicaa.assistant/chats/${id}/plans/r1/plan.md`]))
    expect(await api.data.dataset('chat_search').get({ id })).not.toBeNull()
    await deleteChat('/realm', id)
    expect(traces(id)).toEqual([])
    expect(await api.data.dataset('chat_search').get({ id })).toBeNull()
    expect(await listChats('/realm', true)).toEqual([expect.objectContaining({ id: other })])
    expect(traces(other).length).toBeGreaterThanOrEqual(11)
  })
  it('finishes an interrupted deletion at the next start and preserves an attachment the user changed', async () => {
    const attachment = await importAttachment({ fileName: 'flora.txt', kind: 'file', bytes: encoder.encode('original'), folder: 'Field notes', chatId: 'cleanup' })
    const changed = await importAttachment({ fileName: 'edited.txt', kind: 'file', bytes: encoder.encode('original'), folder: 'Field notes', chatId: 'cleanup' })
    await saveChat('/realm', { id: 'cleanup', title: 'cleanup', createdAt: 1, updatedAt: 1, messages: [{ role: 'user', content: '', attachmentIds: [attachment.id!, changed.id!] }] })
    files.set(changed.path, encoder.encode('user edits'))
    const original = api.storage.remove
    const remove = vi.spyOn(api.storage, 'remove').mockImplementationOnce(async () => { throw new Error('Temporary filesystem failure') })
    await expect(deleteChat('/realm', 'cleanup')).rejects.toThrow('Temporary filesystem failure')
    remove.mockImplementation(original)
    // The chat is already out of every list; its folder waits in chats/.deleting/ until the cleanup finishes.
    expect(await listChats('/realm', true)).toEqual([])
    await expect(resumeAttachmentCleanup()).rejects.toThrow('Attachment changed')
    expect(files.has(attachment.path)).toBe(false)
    expect(decoder.decode(files.get(changed.path))).toBe('user edits')
    expect([...files.keys()].filter(file => file.includes('/chats/'))).toEqual([])
    remove.mockRestore()
    await resumeAttachmentCleanup()
  })
  it('leaves the chat folders of an older Assistant alone at start and drops only its own old draft', async () => {
    const base = '.valley/plugins/data/nausicaa.assistant'
    const older = new Map([[`${base}/chats/older/settings.json`, JSON.stringify({ id: 'older', title: 'Moss survey', createdAt: 1, updatedAt: 1 })], [`${base}/chats/older/thread.jsonl`, `${JSON.stringify({ role: 'user', content: 'Count the moss' })}\n`], [`${base}/channels/telegram-moss/-100200/settings.json`, JSON.stringify({ id: 'tg-telegram-moss--100200', title: 'Moss group', createdAt: 1, updatedAt: 1 })]])
    for (const [file, text] of older) files.set(file, encoder.encode(text))
    // Every file of this fixture was written in 1970, so both folders are older than a day.
    const draft = await importAttachment({ fileName: 'unsent.txt', kind: 'file', bytes: encoder.encode('unsent'), chatId: 'draft' })
    expect(files.has(`${base}/chats/draft/draft.json`)).toBe(true)
    const dispose = register(api as unknown as PluginBackendApi)
    try {
      const snapshot = rpc.handle.mock.calls.find(([method]) => method === 'session.snapshot')![1]
      await snapshot({ conversationId: 'none' })
      expect(files.has(draft.path)).toBe(false)
      for (const [file, text] of older) expect(decoder.decode(files.get(file))).toBe(text)
    } finally { await dispose() }
  })
  it('keeps a configured attachment folder whose listing fails', async () => {
    const attachment = await importAttachment({ fileName: 'flora.txt', kind: 'file', bytes: encoder.encode('original'), folder: 'Field notes', chatId: 'listing' })
    await saveChat('/realm', { id: 'listing', title: 'listing', createdAt: 1, updatedAt: 1, messages: [{ role: 'user', content: '', attachmentIds: [attachment.id!] }] })
    files.set('Field notes/listing/own.txt', encoder.encode('the user\'s own file'))
    const original = api.storage.list
    const list = vi.spyOn(api.storage, 'list').mockImplementation(async location => { if (location.path === '' || location.path === 'listing') { const entries = await original(location); if (entries.some(entry => entry.name === 'own.txt')) throw new Error('Storage directory exceeds its entry limit') } return original(location) })
    await expect(deleteChat('/realm', 'listing')).rejects.toThrow('entry limit')
    list.mockRestore()
    expect(files.has('Field notes/listing/own.txt')).toBe(true)
  })
  it('discards an unsent upload without deleting an attachment a message of its chat uses', async () => {
    const draft = await importAttachment({ fileName: 'draft.txt', kind: 'file', bytes: encoder.encode('draft') })
    expect(draft.path).toMatch(/^\.valley\/plugins\/data\/nausicaa\.assistant\/state\/unclaimed\/[0-9a-f-]{36}\/draft\.txt$/)
    await discardAttachment(draft.id!, undefined)
    expect([...files.keys()].filter(file => file.includes('/unclaimed/'))).toEqual([])
    const unsent = await importAttachment({ fileName: 'unsent.txt', kind: 'file', bytes: encoder.encode('unsent'), chatId: 'saved' })
    const saved = await importAttachment({ fileName: 'saved.txt', kind: 'file', bytes: encoder.encode('saved'), chatId: 'saved' })
    await saveChat('/realm', { id: 'saved', title: 'saved', createdAt: 1, updatedAt: 1, messages: [{ role: 'user', content: '', attachmentIds: [saved.id!] }] })
    await discardAttachment(saved.id!, 'saved')
    await discardAttachment(unsent.id!, 'saved')
    expect(files.has('.valley/plugins/data/nausicaa.assistant/chats/saved/attachments/saved.txt')).toBe(true)
    expect(files.has('.valley/plugins/data/nausicaa.assistant/chats/saved/attachments/unsent.txt')).toBe(false)
  })

  it('keeps the attachments of each conversation in its own folder and removes that folder with the conversation', async () => {
    const root = '.valley/plugins/data/nausicaa.assistant/chats/fern/attachments'
    const first = await importAttachment({ fileName: '../Fern notes.txt', kind: 'file', bytes: encoder.encode('fronds'), chatId: 'fern' })
    const second = await importAttachment({ fileName: 'Fern notes.txt', kind: 'file', bytes: encoder.encode('fronds'), chatId: 'fern' })
    expect(first.path).toBe(`${root}/Fern notes.txt`)
    expect(second.path).toBe(`${root}/Fern notes (2).txt`)
    // Media that arrives before its chat is known waits unclaimed and moves into the chat on first use.
    const channel = await importAttachment({ fileName: 'leaf.png', kind: 'image', bytes: encoder.encode('leaf') })
    expect(channel.path).toContain('/state/unclaimed/')
    const thread = { id: 'fern', title: 'fern', createdAt: 1, updatedAt: 1, messages: [{ role: 'user' as const, content: 'Ferns', attachmentIds: [first.id!, second.id!, channel.id!], attachmentFiles: [first, second, channel].map(file => ({ fileName: file.fileName, path: file.path, kind: file.kind })) }] }
    await saveChat('/realm', thread)
    expect(files.has(channel.path)).toBe(false)
    expect(files.has(`${root}/leaf.png`)).toBe(true)
    expect((await readChat('/realm', 'fern'))?.messages[0].attachmentFiles?.map(file => file.path)).toEqual([`${root}/Fern notes.txt`, `${root}/Fern notes (2).txt`, `${root}/leaf.png`])
    files.set(`${root}/added by hand.txt`, encoder.encode('extra'))
    const draft = await importAttachment({ fileName: 'unsent.txt', kind: 'file', bytes: encoder.encode('draft'), chatId: 'fern' })
    expect(files.has(draft.path)).toBe(true)
    await deleteChat('/realm', 'fern')
    expect([...files.keys()].filter(file => file.includes('/chats/'))).toEqual([])
  })
  it('keeps a configured attachment folder for a chat and removes the chat\'s own subfolder with it', async () => {
    const moss = await importAttachment({ fileName: 'moss.txt', kind: 'file', bytes: encoder.encode('moss'), folder: 'Field notes', chatId: 'origin' })
    expect(moss.path).toBe('Field notes/origin/moss.txt')
    await saveChat('/realm', { id: 'origin', title: 'origin', createdAt: 1, updatedAt: 1, messages: [{ role: 'user' as const, content: 'Moss', attachmentIds: [moss.id!] }] })
    files.set('Field notes/kept.txt', encoder.encode('the user\'s own file'))
    await deleteChat('/realm', 'origin')
    expect([...files.keys()].filter(file => file.startsWith('Field notes/'))).toEqual(['Field notes/kept.txt'])
  })
  it('recovers interrupted activity once, keeps nested identities and reads complete redacted output in pages', async () => {
    await saveChat('/realm', { id: 'activity', title: 'activity', createdAt: 1, updatedAt: 1, messages: [] })
    const event = { runId: 'run', callId: 'call', name: 'command', state: 'running' as const, timestamp: 1, arguments: { command: 'build' } }
    await appendActivity('activity', event)
    await appendActivity('activity', { ...event, callId: 'nested', parentCallId: 'call', state: 'failed', result: { exitCode: 7 } })
    const text = 'Grüße '.repeat(14000) + 'sk-' + 's'.repeat(24)
    const outputRef = await activityRequest('output', { chatId: 'activity', runId: 'run', callId: 'call', text, first: true })
    await releaseFileAccess()
    initBackend({ ...api } as unknown as PluginBackendApi)
    const page = await activityRequest('list', { chatId: 'activity' }) as { events: Array<{ callId: string; state: string; parentCallId?: string }> }
    expect(page.events.at(-1)).toMatchObject({ callId: 'call', state: 'cancelled' })
    expect(page.events.find(event => event.callId === 'nested')).toMatchObject({ parentCallId: 'call', state: 'failed' })
    expect(await activityRequest('list', { chatId: 'activity' })).toEqual(page)
    let offset = 0; const chunks: Buffer[] = []
    for (;;) {
      const output = await activityRequest('readOutput', { chatId: 'activity', outputRef, offset }) as { base64: string; nextOffset: number; done: boolean }
      chunks.push(Buffer.from(output.base64, 'base64')); offset = output.nextOffset
      if (output.done) break
    }
    expect(chunks.length).toBeGreaterThan(1)
    expect(Buffer.concat(chunks).toString()).toBe('Grüße '.repeat(14000) + '[redacted]')
  })

  it('retains large redacted arguments and results across paged activity reopening', async () => {
    await saveChat('/realm', { id: 'large-activity', title: 'large', createdAt: 1, updatedAt: 1, messages: [] })
    const content = 'Blüten 🌱 '.repeat(20000) + 'sk-' + 'k'.repeat(24)
    await appendActivity('large-activity', { runId: 'run', callId: 'large', name: 'project_write_file', state: 'completed', timestamp: 2, arguments: { content }, result: { content } })
    const page = await activityRequest('list', { chatId: 'large-activity' }) as { events: Array<{ argumentsRef: string; resultRef: string; arguments: object }> }
    const event = page.events[0]
    expect(JSON.stringify(event.arguments).length).toBeLessThan(10000)
    for (const outputRef of [event.argumentsRef, event.resultRef]) {
      const chunks: Buffer[] = []; let offset = 0
      for (;;) { const result = await activityRequest('readOutput', { chatId: 'large-activity', outputRef, offset }) as { base64: string; nextOffset: number; done: boolean }; chunks.push(Buffer.from(result.base64, 'base64')); offset = result.nextOffset; if (result.done) break }
      expect(JSON.parse(Buffer.concat(chunks).toString()).content).toBe('Blüten 🌱 '.repeat(20000) + '[redacted]')
    }
  })
  it('deletes project organization with restart recovery while retaining conversations and attachments', async () => {
    const roots = [{ id: crypto.randomUUID(), projectId: '', path: '/external/project', name: 'project' }]
    const revoke = vi.fn(async () => {})
    const projectApi = { ...api, projects: { roots: async () => roots, pick: async () => roots[0], revoke } }
    initBackend(projectApi as unknown as PluginBackendApi)
    const project = await projectRequest('create', { name: 'Research' }) as { id: string }
    roots[0].projectId = project.id
    await projectRequest('addFolder', { id: project.id })
    const attachment = await importAttachment({ fileName: 'flower.txt', kind: 'file', bytes: encoder.encode('Blüten') })
    const thread = { id: 'project-chat', projectId: project.id, title: 'Research', createdAt: 1, updatedAt: 1, messages: [{ role: 'user' as const, content: 'hello', attachmentIds: [attachment.id!] }] }
    await saveChat('/realm', thread)
    revoke.mockRejectedValueOnce(new Error('temporary revoke failure'))
    await expect(projectRequest('delete', { id: project.id })).rejects.toThrow('temporary revoke failure')
    expect(await projectRequest('list', {})).toEqual([])
    await resumeProjectCleanup()
    await saveChat('/realm', thread)
    expect((await readChat('/realm', thread.id))?.projectId).toBeUndefined()
    expect((await readChat('/realm', thread.id))?.messages).toEqual(thread.messages)
    expect(files.has('.valley/plugins/data/nausicaa.assistant/chats/project-chat/attachments/flower.txt')).toBe(true)
    // The project was its note; nothing of it remains.
    expect([...files.keys()].filter(file => file.includes('/projects/'))).toEqual([])
    expect((await chatStore().log(thread.id)).attachments.size).toBe(1)
  })

  it('answers command deleteChat and clearChat with an undo receipt that rewrites the exact chat bytes and drops the deletion records', async () => {
    const dispose = register(api as unknown as PluginBackendApi)
    const envelope = (id: string) => ({ input: { id } })
    const chatFiles = (id: string) => new Map([...files].filter(([file]) => file.includes(`/chats/${id}/`)).map(([file, bytes]) => [file, Buffer.from(bytes).toString('base64')]))
    const rows = async (id: string) => ({ search: await api.data.dataset('chat_search').get({ id }) })
    try {
      await rpc.handle.mock.calls.find(([method]) => method === 'ai.listChats')![1]({})
      for (const name of ['deleteChat', 'clearChat'] as const) {
        const id = `undo-${name}`
        await saveChat('/realm', { id, title: 'Fern äöü', createdAt: 1, updatedAt: 2, messages: [{ role: 'user', content: 'Moss\r\nfern' }, { role: 'assistant', content: 'Canopy äöü' }] })
        await rebuildChatSearch('/realm')
        const before = chatFiles(id), baseline = await rows(id)
        // A saved chat is its chat.json and its history: no per-chat settings note or last-valid copies.
        expect([...before.keys()].map(file => file.split('/').pop()).sort()).toEqual(['chat.json', 'events.jsonl'])
        const result = await commandOf(`${name}Command`)(envelope(id)) as { value: unknown; undo: { snapshot: unknown; expectedRevision: string; affectedEntities: string[] } }
        expect(result.value).toBeNull()
        expect(result.undo.affectedEntities).toEqual([id])
        expect(chatFiles(id)).not.toEqual(before)
        expect(await commandOf('chatRevision')(envelope(id))).toBe(result.undo.expectedRevision)
        expect(rpc.emit).toHaveBeenCalledWith('conversations.edited', { id, operation: name === 'deleteChat' ? 'deleted' : 'cleared' })
        expect(await commandOf('chatUndo')({ snapshot: result.undo.snapshot, execution: { expectedRevision: result.undo.expectedRevision } })).toBeNull()
        expect(rpc.emit).toHaveBeenCalledWith('conversations.edited', { id, operation: 'restored' })
        expect(chatFiles(id)).toEqual(before)
        expect(await rows(id)).toEqual(baseline)
        expect(await readChat('/realm', id)).toMatchObject({ id, messages: [{ content: 'Moss\r\nfern' }, { content: 'Canopy äöü' }] })
        const again = await commandOf(`${name}Command`)(envelope(id)) as typeof result
        await saveChat('/realm', { id: `${id}-other`, title: 'Other', createdAt: 1, updatedAt: 1, messages: [] })
        if (name === 'clearChat') await renameChat('/realm', id, 'Newer title')
        // Another writer saved a newer chat in the same folder after the deletion.
        else files.set(`.valley/plugins/data/nausicaa.assistant/chats/${id}/chat.json`, encoder.encode(JSON.stringify({ id, title: 'Recreated', createdAt: 5, updatedAt: 5 })))
        const newer = chatFiles(id)
        await expect(commandOf('chatUndo')({ snapshot: again.undo.snapshot, execution: { expectedRevision: again.undo.expectedRevision } })).rejects.toMatchObject({ code: 'UNDO_CONFLICT_STALE_TARGET', outcome: 'not-applied' })
        expect(chatFiles(id)).toEqual(newer)
      }
    } finally { await dispose() }
  })

  it('offers no chat receipt for attachments or a forged snapshot and keeps the private ai rpc unchanged', async () => {
    const dispose = register(api as unknown as PluginBackendApi)
    try {
      await rpc.handle.mock.calls.find(([method]) => method === 'ai.listChats')![1]({})
      const file = await importAttachment({ fileName: 'moss.txt', kind: 'file', bytes: encoder.encode('moss'), chatId: 'with-attachment' })
      await saveChat('/realm', { id: 'with-attachment', title: 'Fern', createdAt: 1, updatedAt: 1, messages: [{ role: 'user', content: 'Moss', attachmentIds: [file.id!] }] })
      expect(await commandOf('clearChatCommand')({ input: { id: 'with-attachment' } })).toEqual({ value: null })
      await expect(commandOf('chatUndo')({ snapshot: { id: '..', entries: [{ path: '../escape', kind: 'file', base64: '' }] }, execution: { expectedRevision: 'x' } })).rejects.toThrow()
      expect([...files.keys()].some(file => file.includes('escape'))).toBe(false)
      for (const name of ['deleteChat', 'clearChat']) {
        const id = `rpc-${name}`
        await saveChat('/realm', { id, title: 'Rpc', createdAt: 1, updatedAt: 1, messages: [{ role: 'user', content: 'Moss' }] })
        await rpc.handle.mock.calls.find(([method]) => method === `ai.${name}`)![1]({ id })
      }
      expect(await readChat('/realm', 'rpc-deleteChat')).toBeNull()
      expect((await readChat('/realm', 'rpc-clearChat'))?.messages).toEqual([])
    } finally { await dispose() }
  })

  describe('declared commands without a window', () => {
    type Receipt = { value: Record<string, unknown> | null; undo: { snapshot: unknown; expectedRevision: string; affectedEntities: string[] } }
    let dispose: () => unknown
    beforeEach(async () => {
      dispose = register(api as unknown as PluginBackendApi)
      await rpc.handle.mock.calls.find(([method]) => method === 'ai.listChats')![1]({})
    })
    afterEach(async () => { await dispose() })
    // Several tests use this conversation, and a deleted one is refused for the life of the backend.
    const saved = (id: string) => (unmarkChatDeleting(id), saveChat)('/realm', { id, title: 'Fern', createdAt: 1, updatedAt: 1, pinned: true, model: { provider: 'forest', model: 'canopy' }, messages: [{ role: 'user', content: 'Moss' }] })

    it('registers no name for the interface that a declared handler has, or Valley refuses the whole backend', () => {
      const names = Object.keys(commandHandlers), requests = rpc.handle.mock.calls.map(([method]) => String(method))
      expect(requests.filter(method => names.includes(method))).toEqual([])
      for (const [method] of rpc.handleOperation.mock.calls) if (/Command$/.test(String(method))) expect(names).toContain(method)
    })

    it('answers "not running" after the backend was stopped', async () => {
      await dispose()
      await expect(commandHandlers.listChatsCommand({}, { ...operation(), execution: {} as PluginBackendCommandContext['execution'] })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', outcome: 'not-applied' })
    })

    it('creates a conversation, lists and reads it and tells the interface', async () => {
      const created = assertCommandOutput('create-chat', await commandOf('createChatCommand')({ input: { title: ' Canopy survey ' } })) as { id: string }
      expect(created).toMatchObject({ title: 'Canopy survey', messages: [] })
      expect(rpc.emit).toHaveBeenCalledWith('conversations.edited', { id: created.id, operation: 'created' })
      await saved('fern')
      expect(assertCommandOutput('listChats', await commandOf('listChatsCommand')({ input: {} }))).toMatchObject({ chats: [{ id: 'fern' }] })
      expect(assertCommandOutput('readChat', await commandOf('readChatCommand')({ input: { id: created.id } }))).toMatchObject({ thread: { title: 'Canopy survey' } })
      await expect(commandOf('createChatCommand')({ input: { title: '  ' } })).rejects.toMatchObject({ code: 'INVALID_INPUT', outcome: 'not-applied' })
    })

    it('creates a conversation with the default model and personality of new chats, and none while they cannot be read', async () => {
      const connections = vi.spyOn(api.ai, 'connections').mockResolvedValue([{ id: 'research', provider: 'openai', createdAt: 1, providerName: 'Research', providerDescription: '', providerIcon: '', providerCapabilities: ['chat'], requiresKey: true, baseUrl: 'https://research.example', configured: true, models: [] }] as never)
      const note = '.valley/plugins/data/nausicaa.assistant/settings.v2.md', valid = '.valley/plugins/data/nausicaa.assistant/state/settings.last-valid.json'
      const chats = async () => ((await commandOf('listChatsCommand')({ input: {} })) as { chats: unknown[] }).chats.length + [...files.keys()].filter(file => file.endsWith('/chat.json')).length
      try {
        files.set(note, encoder.encode('---\nschemaVersion: 2\ndefaultProfileId: coach\ndefaultModel: research:gpt-5\n---\n'))
        expect(await commandOf('createChatCommand')({ input: { title: 'Moss' } })).toMatchObject({ title: 'Moss', profileId: 'coach', model: { provider: 'openai', model: 'gpt-5', connectionId: 'research' } })
        const before = await chats()
        files.delete(valid)
        files.set(note, encoder.encode('---\nschemaVersion: 2\ndefaultModel: 7\n---\n'))
        await expect(commandOf('createChatCommand')({ input: { title: 'Lichen' } })).rejects.toMatchObject({ message: expect.stringContaining('defaultModel cannot be read'), outcome: 'not-applied' })
        expect(await chats()).toBe(before)
      } finally { connections.mockRestore(); files.delete(note); files.delete(valid) }
    })

    it('changes only what update-chat and update-properties name, and their undo gives exactly that back', async () => {
      const subject = { pluginId: 'nausicaa.assistant', surface: 'main_workspace', view: {}, item: { id: 'fern', title: 'Fern', state: {} } }
      for (const [command, handler, input] of [
        ['update-chat', 'updateChatCommand', { id: 'fern', patch: { pinned: false, model: null, title: 'Moss' } }],
        ['update-properties', 'updatePropertiesCommand', { subject, values: { pinned: false, model: null, title: 'Moss' } }],
        ['renameChat', 'renameChatCommand', { id: 'fern', title: 'Moss' }],
        ['setChatPinned', 'setChatPinnedCommand', { id: 'fern', pinned: false }]
      ] as const) {
        await deleteChat('/realm', 'fern'); await saved('fern')
        const before = await commandOf('chatPropertiesRevision')({ input })
        expect(before).toMatch(/^[a-f0-9]{64}$/)
        const receipt = await commandOf(handler)({ input }) as Receipt
        assertCommandOutput(command, receipt.value)
        expect(receipt.undo.affectedEntities).toEqual(['fern'])
        expect(await commandOf('chatPropertiesRevision')({ input })).toBe(receipt.undo.expectedRevision)
        expect(receipt.undo.expectedRevision).not.toBe(before)
        const changed = await readChat('/realm', 'fern')
        expect(changed).toMatchObject({ title: command === 'setChatPinned' ? 'Fern' : 'Moss', messages: [{ content: 'Moss' }] })
        expect(await commandOf('chatPropertiesUndo')({ snapshot: receipt.undo.snapshot, execution: { expectedRevision: receipt.undo.expectedRevision } })).toBeNull()
        expect(await readChat('/realm', 'fern')).toMatchObject({ title: 'Fern', pinned: true, model: { provider: 'forest', model: 'canopy' }, messages: [{ content: 'Moss' }] })
        // A second undo, or one after somebody changed the conversation again, is refused.
        await expect(commandOf('chatPropertiesUndo')({ snapshot: receipt.undo.snapshot, execution: { expectedRevision: receipt.undo.expectedRevision } })).rejects.toMatchObject({ outcome: 'not-applied' })
      }
      expect(await commandOf('chatPropertiesRevision')({ input: { id: 'missing' } })).toBeNull()
    })

    it('refuses policy fields, a foreign panel and an unknown conversation without writing', async () => {
      await saved('fern')
      const before = decoder.decode(files.get('.valley/plugins/data/nausicaa.assistant/chats/fern/chat.json'))
      const subject = { pluginId: 'nausicaa.assistant', item: { id: 'fern' } }
      for (const values of [{ guard: { defaultWrite: { decision: 'allow' } } }, { dangerousMode: { enabled: true } }, { approvalToken: 'injected' }, {}]) {
        await expect(commandOf('updatePropertiesCommand')({ input: { subject, values } })).rejects.toMatchObject({ code: 'INVALID_INPUT', outcome: 'not-applied' })
        await expect(commandOf('updateChatCommand')({ input: { id: 'fern', patch: values } })).rejects.toMatchObject({ code: 'INVALID_INPUT', outcome: 'not-applied' })
      }
      await expect(commandOf('updatePropertiesCommand')({ input: { subject: { ...subject, pluginId: 'mail' }, values: { pinned: true } } })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
      for (const name of ['stopChatCommand', 'sendMessageCommand']) await expect(commandOf(name)({ input: { id: 'missing', ...(name === 'sendMessageCommand' ? { text: 'Hello' } : {}) } })).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND', outcome: 'not-applied' })
      expect(decoder.decode(files.get('.valley/plugins/data/nausicaa.assistant/chats/fern/chat.json'))).toBe(before)
    })

    it('says whether a stop really landed and keeps a running conversation unchanged', async () => {
      await saved('fern')
      expect(assertCommandOutput('stop-chat', await commandOf('stopChatCommand')({ input: { id: 'fern' } }))).toEqual({ id: 'fern', stopped: true })
      let entered!: () => void
      const running = new Promise<void>(resolve => { entered = resolve })
      const run = vi.spyOn(AssistantRuntime.prototype as unknown as { run: CoordinatorPorts['run'] }, 'run').mockImplementation(async (_session, _turn, controls) => {
        entered()
        await new Promise<void>((_resolve, reject) => controls.signal.addEventListener('abort', () => reject(new Error('Execution interrupted')), { once: true }))
      })
      try {
        const sent = commandOf('sendMessageCommand')({ input: { id: 'fern', text: 'List ferns' } }).catch((error: unknown) => error)
        await running
        await expect(commandOf('updateChatCommand')({ input: { id: 'fern', patch: { pinned: false } } })).rejects.toMatchObject({ code: 'CONVERSATION_BUSY', outcome: 'not-applied' })
        expect(await commandOf('stopChatCommand')({ input: { id: 'fern' } })).toEqual({ id: 'fern', stopped: true })
        expect(await sent).toBeInstanceOf(Error)
        expect(await readChat('/realm', 'fern')).toMatchObject({ pinned: true })
      } finally { run.mockRestore() }
    })

    it('clears and deletes only a conversation that exists and does not run', async () => {
      await saved('fern')
      let entered!: () => void
      const running = new Promise<void>(resolve => { entered = resolve })
      const run = vi.spyOn(AssistantRuntime.prototype as unknown as { run: CoordinatorPorts['run'] }, 'run').mockImplementation(async (_session, _turn, controls) => {
        entered()
        await new Promise<void>((_resolve, reject) => controls.signal.addEventListener('abort', () => reject(new Error('Execution interrupted')), { once: true }))
      })
      try {
        for (const name of ['clearChatCommand', 'deleteChatCommand']) {
          await expect(commandOf(name)({ input: { id: 'no-such-chat' } })).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND', outcome: 'not-applied' })
          await expect(commandOf(name)({ input: { id: '' } })).rejects.toMatchObject({ code: 'INVALID_INPUT', outcome: 'not-applied' })
        }
        expect(rpc.emit).not.toHaveBeenCalledWith('conversations.edited', expect.objectContaining({ id: 'no-such-chat' }))
        const sent = commandOf('sendMessageCommand')({ input: { id: 'fern', text: 'List ferns' } }).catch((error: unknown) => error)
        await running
        for (const name of ['clearChatCommand', 'deleteChatCommand']) await expect(commandOf(name)({ input: { id: 'fern' } })).rejects.toMatchObject({ code: 'CONVERSATION_BUSY', outcome: 'not-applied' })
        // The turn still runs: the refusal did not stop it.
        expect(await commandOf('sessionSnapshotCommand')({ input: { conversationId: 'fern' } })).toMatchObject({ currentTurn: { text: 'List ferns' } })
        await commandOf('stopChatCommand')({ input: { id: 'fern' } }); await sent
        expect(await commandOf('deleteChatCommand')({ input: { id: 'fern' } })).toMatchObject({ value: null })
        expect(await readChat('/realm', 'fern')).toBeNull()
      } finally { run.mockRestore() }
    })

    it('submits no turn to a Telegram or WhatsApp conversation, an unknown one or under the id of a plan approval', async () => {
      const submit = vi.spyOn(AssistantRuntime.prototype, 'submit')
      try {
        await saved('fern')
        for (const source of ['telegram', 'whatsapp'] as const) await saveChat('/realm', { id: source, title: 'Remote', createdAt: 1, updatedAt: 1, source, channelId: source, chatRef: '123', messages: [] })
        const send = (conversationId: string, id = 'turn') => commandOf('sessionSubmitCommand')({ input: { id, conversationId, text: 'Hello' } })
        for (const remote of ['telegram', 'whatsapp']) await expect(send(remote)).rejects.toMatchObject({ code: 'REMOTE_CONVERSATION', outcome: 'not-applied' })
        await expect(send('no-such-chat')).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND', outcome: 'not-applied' })
        await expect(send('fern', 'approval:plan')).rejects.toMatchObject({ code: 'INVALID_INPUT', outcome: 'not-applied' })
        expect(submit).not.toHaveBeenCalled()
      } finally { submit.mockRestore() }
    })

    it.each([
      ['sessionResumeCommand', 'resume', {}],
      ['sessionQueueCommand', 'edit', { turnId: 'turn', patch: { text: 'Hello' } }],
      ['sessionSteerCommand', 'steer', { turnId: 'turn' }]
    ] as const)('refuses %s for a Telegram or WhatsApp conversation and an unknown one', async (name, method, input) => {
      const port = vi.spyOn(SessionCoordinator.prototype, method).mockResolvedValue(undefined as never), wait = vi.spyOn(SessionCoordinator.prototype, 'waitForTurn').mockResolvedValue({ state: 'IDLE' } as never)
      try {
        await saved('fern')
        for (const source of ['telegram', 'whatsapp'] as const) await saveChat('/realm', { id: source, title: 'Remote', createdAt: 1, updatedAt: 1, source, channelId: source, chatRef: '123', messages: [] })
        const run = (conversationId: string) => commandOf(name)({ input: { conversationId, ...input } })
        for (const remote of ['telegram', 'whatsapp']) await expect(run(remote)).rejects.toMatchObject({ code: 'REMOTE_CONVERSATION', outcome: 'not-applied' })
        await expect(run('no-such-chat')).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND', outcome: 'not-applied' })
        expect(port).not.toHaveBeenCalled()
        // A conversation of the app goes through.
        expect(await run('fern')).toBeNull()
        expect(port).toHaveBeenCalledOnce()
      } finally { port.mockRestore(); wait.mockRestore() }
    })

    it('starts no turn in a Telegram or WhatsApp conversation from the Workflow block "Submit a new text turn"', async () => {
      const submit = vi.spyOn(AssistantRuntime.prototype, 'submit')
      try {
        for (const source of ['telegram', 'whatsapp'] as const) await saveChat('/realm', { id: source, title: 'Remote', createdAt: 1, updatedAt: 1, source, channelId: source, chatRef: '123', messages: [] })
        // The block runs the command's own handler (`workflow.local` in backend/index.ts).
        const block = (conversationId: string) => executeWorkflowOperation({ method: 'sessionSubmitCommand', wrap: false, effect: 'execute' }, input => commandOf('sessionSubmitCommand')({ input }), { nodeTypeId: 'session.submit', parameters: { id: 'turn', conversationId, text: 'Hello' }, items: [] } as unknown as Parameters<typeof executeWorkflowOperation>[2], operation())
        for (const remote of ['telegram', 'whatsapp']) await expect(block(remote)).rejects.toMatchObject({ code: 'REMOTE_CONVERSATION', outcome: 'not-applied' })
        await expect(block('no-such-chat')).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND', outcome: 'not-applied' })
        expect(submit).not.toHaveBeenCalled()
      } finally { submit.mockRestore() }
    })

    it('keeps a pin set between two turns of the same conversation', async () => {
      await saved('fern')
      const run = vi.spyOn(AssistantRuntime.prototype as unknown as { run: CoordinatorPorts['run'] }, 'run').mockImplementation(async (_session, turn, controls) => {
        await controls.message({ id: turn!.id, role: 'user', content: turn!.text })
        await controls.message({ role: 'assistant', content: 'Listed.' })
      })
      try {
        await commandOf('sendMessageCommand')({ input: { id: 'fern', text: 'List ferns' } })
        await commandOf('updateChatCommand')({ input: { id: 'fern', patch: { pinned: false, title: 'Fern list' } } })
        await commandOf('sendMessageCommand')({ input: { id: 'fern', text: 'List mosses' } })
        const after = await readChat('/realm', 'fern')
        expect(after?.pinned ?? false).toBe(false)
        expect(after?.title).toBe('Fern list')
      } finally { run.mockRestore() }
    })

    it('answers one question with a model and no tools, history or saved conversation', async () => {
      const complete = vi.fn(async (request: { messages: Array<{ role: string }>; tools?: unknown }) => ({ text: request.messages.at(-1)!.role === 'user' ? 'Three layers.' : '' }))
      const owner = { ...api, ai: { ...api.ai, complete } } as unknown as PluginBackendOperationContext['api']
      const before = [...files.keys()].filter(file => file.includes('/chats/'))
      const answer = assertCommandOutput('ask', await commandOf('askCommand')({ input: { question: 'How many layers?' } }, operation(owner)))
      expect(answer).toBe('Three layers.')
      expect(complete.mock.calls[0][0].tools ?? []).toEqual([])
      expect(await commandOf('askText')({ value: answer })).toBe('Three layers.')
      expect([...files.keys()].filter(file => file.includes('/chats/'))).toEqual(before)
      await expect(commandOf('askCommand')({ input: { question: ' ' } }, operation(owner))).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    })

    it('never says a message was not sent that the budget keeps for later', async () => {
      await saved('fern')
      const run = vi.spyOn(AssistantRuntime.prototype as unknown as { run: CoordinatorPorts['run'] }, 'run').mockRejectedValueOnce(Object.assign(new Error('The monthly cap is reached.'), { code: 'BUDGET_PAUSED', refused: true }))
      try {
        const envelope = { input: { id: 'fern', text: 'List ferns' }, execution: { id: 'kept-send' } }
        const error = await commandOf('sendMessageCommand')(envelope).catch((failure: unknown) => failure)
        expect(error).toMatchObject({ message: expect.stringContaining('The monthly cap is reached.') })
        expect(error).not.toHaveProperty('outcome')
        expect(await commandOf('sendMessageReconcile')(envelope)).toEqual({ outcome: 'pending' })
      } finally { run.mockRestore() }
    })

    it('counts the one question of `ask`, and asks no model while the budget pauses', async () => {
      const complete = vi.fn(async () => ({ text: 'Three layers.', toolCalls: [], inputTokens: 900, outputTokens: 200 }))
      const owner = { ...api, ai: { ...api.ai, complete } } as unknown as PluginBackendOperationContext['api']
      const ask = () => commandOf('askCommand')({ input: { question: 'How many layers?' } }, operation(owner))
      files.set('.valley/plugins/data/nausicaa.assistant/budgets.json', encoder.encode(JSON.stringify({ monthlyTokens: 1000, behavior: 'pause' })))
      expect(await ask()).toBe('Three layers.')
      await expect(ask()).rejects.toMatchObject({ code: 'BUDGET_PAUSED', message: expect.stringContaining('The monthly cap of 1,000 tokens is reached.') })
      expect(complete).toHaveBeenCalledOnce()
    })

    it('reads the providers again and says how many are set up', async () => {
      const result = assertCommandOutput('providers-reload', await commandOf('providersReloadCommand')({ input: {} }))
      expect(await commandOf('providersReloadText')({ value: result })).toMatch(/0/)
      expect(await commandOf('providersReloadText')({ value: { providers: [{ configured: true }, { configured: false }] } })).toMatch(/1/)
      // A provider list that cannot be read is an error, never "0 providers".
      const connections = vi.spyOn(api.ai, 'connections').mockRejectedValue(new Error('Provider module unavailable'))
      try { await expect(commandOf('providersReloadCommand')({ input: {} })).rejects.toThrow('Provider module unavailable') } finally { connections.mockRestore() }
    })

    it('answers each revision the write that follows compares, and null for what is not there', async () => {
      const revision = (name: string, input: unknown = {}) => commandOf(name)({ input })
      const settings = await commandOf('configurationReadCommand')({ input: {} }) as { revision: number }
      expect(await revision('configurationSettingsRevision')).toBe(settings.revision)
      const patched = assertCommandOutput('configuration.patch', await commandOf('configurationPatchCommand')({ input: { expectedRevision: settings.revision, patch: { showTimestamps: false } } })) as { revision: number }
      expect(await revision('configurationSettingsRevision')).toBe(patched.revision)
      await expect(commandOf('configurationPatchCommand')({ input: { expectedRevision: settings.revision, patch: { showTimestamps: true } } })).rejects.toMatchObject({ code: 'REVISION_CONFLICT', outcome: 'not-applied' })
      for (const name of ['configurationCommandsRevision', 'configurationChannelsRevision']) expect(await revision(name)).toMatch(/^[a-f0-9]{64}$/)
      expect(await revision('configurationConversationRevision', { id: 'missing' })).toBeNull()
      expect(await revision('configurationProjectRevision', { id: 'missing' })).toBeNull()
      expect(await revision('sessionQueueRevision', { conversationId: 'missing' })).toBeNull()
      await saved('fern')
      const queue = await revision('sessionQueueRevision', { conversationId: 'fern' }), plan = await revision('sessionPlanRevision', { conversationId: 'fern' })
      await commandOf('sessionPlanCommand')({ input: { conversationId: 'fern' } })
      expect(await revision('sessionPlanRevision', { conversationId: 'fern' })).not.toBe(plan)
      expect(await revision('sessionQueueRevision', { conversationId: 'fern' })).toBe(queue)
      const rule = await revision('configurationRuleRevision', { name: 'review' })
      await commandOf('configurationRuleSetCommand')({ input: { name: 'review', content: 'Verify results.', expectedRevision: 0 } })
      expect(await revision('configurationRuleRevision', { name: 'review' })).not.toBe(rule)
    })
  })
})


it('hides empty histories without deleting records and keeps queued or attachment-only chats', async () => {
  const { listChats, rebuildChatSearch } = await import('../src/backend/threads')
  const empty = { id: 'empty-draft', title: 'New chat', createdAt: 1, updatedAt: 1, messages: [] }
  await saveChat('/realm', empty)
  await saveChat('/realm', { ...empty, configurationRevision: undefined, id: 'queued-draft', pendingMessages: [{ id: 'queued', text: 'Describe moss' }] })
  await saveChat('/realm', { ...empty, configurationRevision: undefined, id: 'attachment-chat', messages: [{ role: 'user', content: '', attachmentFiles: [{ fileName: 'fern.png', path: 'fern.png', kind: 'image' }] }] })
  await rebuildChatSearch('/realm')
  expect((await listChats('/realm')).map(chat => chat.id)).toEqual(expect.arrayContaining(['queued-draft', 'attachment-chat']))
  expect((await listChats('/realm')).some(chat => chat.id === empty.id)).toBe(false)
  expect(await readChat('/realm', empty.id)).toMatchObject(JSON.parse(JSON.stringify(empty)))
})
