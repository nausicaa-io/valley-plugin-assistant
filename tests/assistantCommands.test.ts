import { describe, expect, it, vi } from 'vitest'
import { createMockValleyApi } from './mock'
import { changeConversation, registerAssistantCommands } from '../src/commands'
import { disposeStore, getStore } from '../src/store'
import { initLocalization } from '../src/localization'
import config from '../config.json'
import Ajv from 'ajv'
import { assistantResults } from '../src/commandResults'

describe('package-owned assistant commands', () => {
  it('returns typed saved conversation effects and restores the exact fixture after undo', async () => {
    const mock = createMockValleyApi({ manifest: { id: 'assistant' } })
    const thread = { id: 'fern', title: 'Fern', createdAt: 1, updatedAt: 1, messages: [], pinned: true }
    mock.chatThreads.set(thread.id, thread)
    const baseline = JSON.stringify([...mock.chatThreads])
    const store = getStore(mock.api)
    await store.whenReady
    const off = registerAssistantCommands(mock.api)
    const validator = new Ajv({ strict: false })
    const invoke = async (id: string, input?: unknown) => {
      const command = mock.commands.find(item => item.id === id)!
      const parsed = command.input ? command.input.parse(input) : undefined
      const result = await command.run(parsed, {} as never)
      const value = command.sideEffect === 'write' ? (result as { value: unknown }).value : result
      expect(validator.validate(assistantResults[id], value), JSON.stringify(validator.errors)).toBe(true)
      return result
    }
    try {
      await invoke('list-chats')
      await invoke('read-chat', { id: thread.id })
      const changed = await invoke('update-properties', { subject: { pluginId: 'assistant', item: { id: thread.id } }, values: { pinned: false, model: null, profileId: '', commands: [] } }) as { value: unknown; revert: { run(): Promise<void> } }
      expect(mock.chatThreads.get(thread.id)).toMatchObject({ pinned: false, model: null, commands: [] })
      await changed.revert.run()
      expect(JSON.stringify([...mock.chatThreads])).toBe(baseline)
      const created = await invoke('create-chat', { title: 'Disposable' }) as { value: { id: string }; revert: { run(): Promise<void> } }
      expect(mock.chatThreads.has(created.value.id)).toBe(true)
      await created.revert.run()
      expect(JSON.stringify([...mock.chatThreads])).toBe(baseline)
      const stop = vi.spyOn(store, 'stop')
      let snapshot: unknown = { state: 'INTERRUPTED', paused: true }
      const operation = vi.spyOn(mock.api.backend, 'callOperation').mockImplementation(async (method: string) => method === 'command.session.snapshot' ? snapshot : null)
      expect(mock.commands.find(item => item.id === 'stop-chat')?.sideEffect).toBe('execute')
      expect(await invoke('stop-chat', { id: thread.id })).toEqual({ id: thread.id, stopped: true })
      expect(stop).toHaveBeenCalledWith(thread.id)
      expect(operation).toHaveBeenCalledWith('command.session.stop', { conversationId: thread.id }, { cancellation: undefined })
      // 4.10: a stop that did not land is reported as not stopped instead of assumed.
      snapshot = { state: 'INFERRING', paused: false }
      expect(await invoke('stop-chat', { id: thread.id })).toEqual({ id: thread.id, stopped: false })
      operation.mockRestore()
    } finally { off(); await disposeStore(mock.api) }
  })
  it('creates a conversation with the default model and personality of new chats, and none while they cannot be read', async () => {
    const mock = createMockValleyApi({ manifest: { id: 'assistant' }, settings: { defaultProfileId: 'coach', defaultModel: 'research:gpt-5' } })
    const getConfig = mock.api.assistant.getConfig, config = (await getConfig()).data!
    config.connections.push({ id: 'research', provider: 'openai', createdAt: 1, providerName: 'Research', providerDescription: '', providerIcon: '', providerCapabilities: [], requiresKey: true, baseUrl: 'https://research.example', configured: true, models: [] })
    mock.api.assistant.getConfig = async () => ({ ok: false, error: 'defaultModel cannot be read' })
    const store = getStore(mock.api), off = registerAssistantCommands(mock.api)
    const create = () => mock.commands.find(item => item.id === 'create-chat')!.run({ title: 'Moss' }, {} as never)
    try {
      await expect(create()).rejects.toThrow('defaultModel cannot be read')
      expect(mock.chatThreads.size).toBe(0)
      mock.api.assistant.getConfig = getConfig
      await mock.api.settings.set('defaultModel', 'research:gpt-5')
      await store.whenReady
      await create()
      expect([...mock.chatThreads.values()]).toMatchObject([{ title: 'Moss', profileId: 'coach', model: { provider: 'openai', model: 'gpt-5', connectionId: 'research' } }])
    } finally { off(); await disposeStore(mock.api) }
  })
  it('leaves send-message to the backend owner so a window reload neither cancels nor repeats the turn', async () => {
    const mock = createMockValleyApi({ manifest: { id: 'assistant' } })
    await getStore(mock.api).whenReady
    const off = registerAssistantCommands(mock.api)
    try { expect(mock.commands.map(item => item.id)).not.toContain('send-message') } finally { off(); await disposeStore(mock.api) }
    const services = config.runtime.services as unknown as Array<{ id: string; method: string; operation?: boolean; metadata?: { command?: { id: string } } }>
    expect(services.find(service => service.metadata?.command?.id === 'send-message')).toMatchObject({ method: 'command.sendMessage', operation: true, metadata: { command: { effect: 'write', result: 'command', reconcileMethod: 'command.sendMessage.reconcile' } } })
    expect(services.find(service => service.method === 'command.sendMessage.reconcile')).toMatchObject({ id: 'command.sendMessage.reconcile', operation: true })
  })
  it('reads current provider status through its owning API when the plugin is renamed', async () => {
    const providers = [{ provider: 'fixture', configured: true, models: [] }, { provider: 'other', configured: false, models: [] }]
    const mock = createMockValleyApi({ manifest: { id: 'renamed-assistant' }, aiProviders: providers })
    initLocalization(mock.api)
    const call = vi.spyOn(mock.api.assistant, 'providerStatus')
    const dispose = registerAssistantCommands(mock.api)
    try {
      await getStore(mock.api).whenReady
      const command = mock.commands.find((item) => item.id === config.commandAliases['providers:reload'])!
      const result = await command.run(undefined, {} as never)
      expect(result).toEqual({ providers })
      expect(command.sideEffect).toBe('read')
      expect(call).toHaveBeenCalledWith()
      expect(new Ajv({ strict: false }).validate(assistantResults['providers-reload'], result)).toBe(true)
      expect(command.formatCli?.(result)).toBe('Providers reloaded: 1.')
      call.mockRejectedValueOnce(new Error('Provider module unavailable'))
      await expect(command.run(undefined, {} as never)).rejects.toThrow('Provider module unavailable')
    } finally {
      dispose()
      disposeStore()
    }
    expect(mock.commands).toHaveLength(0)
  })

  it.each(['clear-chat', 'delete-chat'] as const)('returns a %s revert that restores the backend capture while the chat is unchanged', async (operation) => {
    const mock = createMockValleyApi({ manifest: { id: 'assistant' } })
    const thread = { id: 'fern', title: 'Fern', createdAt: 1, updatedAt: 1, messages: [{ role: 'user' as const, content: 'Moss' }] }
    mock.chatThreads.set(thread.id, structuredClone(thread))
    const store = getStore(mock.api)
    await store.whenReady
    const snapshot = { id: thread.id, entries: [{ path: 'settings.json', kind: 'file', base64: 'e30=' }] }, revision = 'a'.repeat(64)
    const callOperation = vi.spyOn(mock.api.backend, 'callOperation').mockImplementation(async (method: string, payload?: unknown) => {
      if (method === 'chat.capture') return (payload as { id: string }).id === thread.id ? snapshot : null
      if (method === 'chat.revision') return mock.chatThreads.has(thread.id) && operation === 'delete-chat' ? 'b'.repeat(64) : revision
      if (method === 'chat.restore') { expect(payload).toEqual({ snapshot, expectedRevision: revision }); mock.chatThreads.set(thread.id, structuredClone(thread)); return null }
      throw new Error(`unexpected ${method}`)
    })
    const off = registerAssistantCommands(mock.api)
    try {
      const command = mock.commands.find(item => item.id === operation)!
      expect(await command.revision!({ id: thread.id })).toBe(operation === 'delete-chat' ? 'b'.repeat(64) : revision)
      const result = await command.run(command.input!.parse({ id: thread.id }), {} as never) as { value: unknown; revert: { run(): Promise<void> } }
      expect(result.value).toEqual({ id: thread.id, operation })
      expect(mock.chatThreads.has(thread.id)).toBe(false)
      await result.revert.run()
      expect(mock.chatThreads.get(thread.id)).toEqual(thread)
      expect(callOperation.mock.calls.map(([method]) => method)).toEqual(['chat.revision', 'chat.capture', 'chat.revision', 'chat.restore'])
      callOperation.mockClear()
      await changeConversation(mock.api, thread.id, operation)
      expect(callOperation).not.toHaveBeenCalled()
    } finally { off(); await disposeStore(mock.api) }
  })

  it.each(['clear-chat', 'delete-chat'] as const)('reports %s of an unknown conversation and invalid input as not applied', async (operation) => {
    const mock = createMockValleyApi({ manifest: { id: 'assistant' } })
    const store = getStore(mock.api)
    await store.whenReady
    const callOperation = vi.spyOn(mock.api.backend, 'callOperation')
    const off = registerAssistantCommands(mock.api)
    try {
      const command = mock.commands.find(item => item.id === operation)!
      const run = async (input: unknown) => command.run(command.input!.parse(input), {} as never)
      await expect(run({ id: 'no-such-chat' })).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND', outcome: 'not-applied' })
      await expect(run({ id: '  ' })).rejects.toMatchObject({ code: 'INVALID_INPUT', outcome: 'not-applied' })
      expect(callOperation.mock.calls.map(([method]) => method)).not.toContain('chat.capture')
    } finally { off(); await disposeStore(mock.api) }
  })

})
