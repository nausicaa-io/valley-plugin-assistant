import { afterEach, beforeEach, vi } from 'vitest'
import type { PluginBackendApi } from '@valley/plugin-sdk'
import type { AiChatThread, ChannelInfo, CustomCommand, AiPersonality } from '../src/types'
import type { RuntimeHooks } from '../src/backend/runtimes'
import { datasetFixture } from './backendDatasetFixture'
import { memoryFiles } from './memoryFiles'

const fixtureHooks = vi.hoisted(() => ({
  threads: new Map<string, AiChatThread>(), channels: [] as ChannelInfo[],
  infer: vi.fn(), dispatch: vi.fn(), activity: vi.fn(), ingest: vi.fn(), compile: vi.fn(), attachment: vi.fn(), importFile: vi.fn(), attachments: vi.fn(),
  deleted: new Set<string>(), commands: [] as CustomCommand[], profiles: [] as AiPersonality[], settings: {} as Record<string, unknown>,
  files: undefined as unknown as ReturnType<typeof import('./memoryFiles').memoryFiles>
}))
// Chat folders and channel logs live in memory files; the chat files themselves are the `threads` map below.
// An operation's API in a test may carry its own `files` to stand for that operation's grants.
vi.mock('../src/backend/persistence/files', async original => ({ ...await original<typeof import('../src/backend/persistence/files')>(), hostFiles: (api: { files?: unknown }) => (api?.files && 'append' in (api.files as object) ? api.files : fixtureHooks.files) }))
vi.mock('../src/backend/threads', () => ({
  readChat: async (_root: string, id: string) => structuredClone(fixtureHooks.threads.get(id) ?? null),
  saveChat: async (_root: string, thread: AiChatThread) => { if (fixtureHooks.deleted.has(thread.id)) throw new Error('Conversation deleted'); fixtureHooks.threads.set(thread.id, structuredClone(thread)) },
  clearChat: async (_root: string, id: string) => { fixtureHooks.threads.delete(id) },
  readGuardOverrides: async () => null
}))
vi.mock('../src/backend/store', () => ({
  readConfig: async () => ({ routing: { auto: false, default: { provider: 'openai', model: 'test-model' }, rules: [] }, providers: [{ provider: 'openai', configured: true, models: [{ id: 'test-model', contextWindow: 32000 }] }], connections: [{ id: 'openai', provider: 'openai', configured: true, models: [{ id: 'test-model' }] }] }),
  readPersonality: async () => null, readMemory: async () => [], readCommands: async () => fixtureHooks.commands, listPersonalities: async () => fixtureHooks.profiles
}))
vi.mock('../src/backend/configuration/settings', () => ({ effectiveSettings: async () => ({ importMaxBytes: 32 * 1024 * 1024, imageReader: '', ...fixtureHooks.settings }) }))
vi.mock('../src/backend/configuration/instructions', () => ({ compileInstructions: (...args: unknown[]) => fixtureHooks.compile(...args) }))
vi.mock('../src/backend/projects', () => ({ executionContext: async () => ({ cwd: '/realm', home: '/test-home', root: { id: 'root', path: '/realm' }, roots: [{ id: 'root', path: '/realm' }] }), executionFile: (_access: unknown, rootId: string, path: string) => ({ rootId, path }), rootsFor: async () => [] }))
vi.mock('../src/backend/chatNaming', () => ({ scheduleChatNaming: vi.fn() }))
vi.mock('../src/backend/attachments', () => ({
  referenceAttachments: vi.fn(async () => {}), importAttachmentFile: fixtureHooks.importFile, listConversationAttachments: fixtureHooks.attachments, conversationAttachmentMetadata: fixtureHooks.attachment,
  assertChatWritable: async (id: string) => { if (fixtureHooks.deleted.has(id)) throw new Error('Conversation deleted') }
}))
vi.mock('../src/backend/ingest', () => ({ ingestAttachment: (...args: unknown[]) => fixtureHooks.ingest(...args), readBytes: async () => new Uint8Array() }))
vi.mock('../src/backend/channels/manager', () => ({ channelManager: { list: async () => fixtureHooks.channels, dispatch: (...args: unknown[]) => (args[1] as { type?: string })?.type === 'activity' ? fixtureHooks.activity(...args) : fixtureHooks.dispatch(...args) } }))
vi.mock('../src/backend/runtimes', () => ({ runTurn: (...args: unknown[]) => fixtureHooks.infer(...args), steerRuntime: vi.fn() }))

import { AssistantRuntime } from '../src/backend/engine/service'
import { initBackend } from '../src/backend/runtime'

const runtimes: AssistantRuntime[] = []
beforeEach(() => {
  fixtureHooks.files = memoryFiles()
  fixtureHooks.threads.clear(); fixtureHooks.deleted.clear(); fixtureHooks.commands = []; fixtureHooks.profiles = []
  fixtureHooks.settings = {}
  // The fixtures' messages come from the sender `sender` in chat `123`: the connection lists both (a listed sender).
  fixtureHooks.channels = [
    { id: 'telegram', type: 'telegram', name: 'Field bot', displayName: 'Field bot', configured: true, running: true, allowFrom: ['123', 'sender'] },
    { id: 'whatsapp-1', type: 'whatsapp', name: 'Fungi channel', displayName: 'Fungi channel', configured: true, running: true, allowFrom: ['15550100001', 'sender'] }
  ]
  fixtureHooks.infer.mockReset().mockImplementation(async (_input: unknown, _context: unknown, hooks: RuntimeHooks) => { hooks.event({ type: 'message', message: { role: 'assistant', content: 'Reply from agent.' } }) })
  fixtureHooks.dispatch.mockReset().mockResolvedValue(['provider-reply'])
  // Typing indicators are best-effort presence signals; tests that count delivered messages see only real messages.
  fixtureHooks.activity.mockReset().mockResolvedValue([])
  fixtureHooks.ingest.mockReset().mockResolvedValue({ text: 'Preserved attachment content' })
  fixtureHooks.compile.mockReset().mockResolvedValue({ text: 'Test instructions', hash: 'instructions' })
  fixtureHooks.attachment.mockReset(); fixtureHooks.importFile.mockReset(); fixtureHooks.attachments.mockReset().mockResolvedValue([])
})
afterEach(async () => { await Promise.all(runtimes.splice(0).map(runtime => runtime.close())) })

export function createBackendChannelFixture(data = datasetFixture()) {
  const emit = vi.fn()
  const api = {
    data, rpc: { emit }, ai: { complete: vi.fn(), speech: { synthesize: vi.fn() } },
    policy: { read: vi.fn(async () => ({ defaultWrite: { decision: 'confirm' }, tools: {}, commands: {}, files: { visitMode: 'allow-listed-only', defaultRead: { decision: 'allow' }, defaultWrite: { decision: 'confirm' }, allowedToVisit: ['**/*.md'], allowedToWrite: ['**/*.md'], blocked: [], readOverrides: {}, writeOverrides: {} }, dangerousMode: { enabled: false, scope: 'off' }, pluginPresets: {} })) },
    agent: { begin: vi.fn(async () => ({ scopeId: 'scope' })), commands: vi.fn(async () => []), catalog: vi.fn(async () => ({ commands: [], total: 0 })), describe: vi.fn(async () => { throw new Error('Command unavailable') }), close: vi.fn(async () => {}), invoke: vi.fn(async () => {}), onState: vi.fn(() => () => {}), resume: vi.fn(async () => {}) },
    files: { release: vi.fn(async () => {}) }
  } as unknown as PluginBackendApi
  initBackend(api)
  const runtime = new AssistantRuntime(api)
  runtimes.push(runtime)
  return { runtime, api, emit, data }
}

export const channelFixture = fixtureHooks
