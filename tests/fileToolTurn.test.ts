// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginBackendApi } from '@valley/plugin-sdk'
import type { AiChatRequest, AiChatThread, AiStreamEvent, AiToolCall } from '../src/types'
import { datasetFixture } from './backendDatasetFixture'
import { memoryFiles } from './memoryFiles'
import { fileHost } from './fileHostFixture'

// The whole app turn of the live test of 21 Nov ("read the realm's Readme.md"), with the real conversation service, its
// real tool set and system prompt, the real turn loop, executor, spill and trajectory; only core AI is a scripted model
// and Valley's project file commands are the in-memory host of fileHostFixture.ts.
const state = vi.hoisted(() => ({ threads: new Map<string, unknown>(), files: undefined as unknown, host: undefined as unknown }))
vi.mock('../src/backend/persistence/files', async original => ({ ...await original<typeof import('../src/backend/persistence/files')>(), hostFiles: () => state.files }))
vi.mock('../src/backend/threads', () => ({
  readChat: async (_root: string, id: string) => structuredClone(state.threads.get(id) ?? null),
  saveChat: async (_root: string, thread: { id: string }) => { state.threads.set(thread.id, structuredClone(thread)) },
  clearChat: async (_root: string, id: string) => { state.threads.delete(id) },
  readGuardOverrides: async () => null
}))
vi.mock('../src/backend/store', () => ({
  readConfig: async () => ({ routing: { auto: false, default: { provider: 'deepseek', model: 'deepseek-flash' }, rules: [] }, providers: [{ provider: 'deepseek', configured: true, models: [{ id: 'deepseek-flash', contextWindow: 128000 }] }], connections: [{ id: 'deepseek', provider: 'deepseek', configured: true, models: [{ id: 'deepseek-flash' }] }] }),
  readPersonality: async () => null, readMemory: async () => [], readCommands: async () => [], listPersonalities: async () => []
}))
vi.mock('../src/backend/configuration/settings', () => ({ effectiveSettings: async () => ({ importMaxBytes: 32 * 1024 * 1024, imageReader: '', commandReporting: 'context' }) }))
vi.mock('../src/backend/configuration/instructions', () => ({ compileInstructions: async () => ({ text: 'You are the Assistant of a Valley realm.', hash: 'instructions' }) }))
vi.mock('../src/backend/projects', () => ({
  executionContext: async () => { const host = state.host as ReturnType<typeof fileHost>; return { ...host.access, roots: [host.access.root] } },
  executionFile: (_access: unknown, rootId: string, path: string) => ({ rootId, path }),
  rootsFor: async () => []
}))
vi.mock('../src/backend/chatNaming', () => ({ scheduleChatNaming: vi.fn() }))
vi.mock('../src/backend/attachments', () => ({ referenceAttachments: vi.fn(async () => {}), importAttachmentFile: vi.fn(), listConversationAttachments: vi.fn(async () => []), conversationAttachmentMetadata: vi.fn(), assertChatWritable: async () => {} }))
vi.mock('../src/backend/activity', () => ({ appendActivity: async () => {}, activityRequest: async () => 'ref', outputChunks: (text: string) => [text], persistActivityText: async () => 'ref' }))
vi.mock('../src/backend/channels/manager', () => ({ channelManager: { list: async () => [], dispatch: vi.fn() } }))

import { AssistantRuntime } from '../src/backend/engine/service'
import { initBackend } from '../src/backend/runtime'
import { storedTrajectory } from '../src/backend/trajectory/store'

type Completion = { text: string; toolCalls: AiToolCall[] }
const README = '# Development realm\n\nThe managed showcase realm: plugins/, file-types/, markdown/ and checklist/.\n'
let requests: AiChatRequest[], script: (request: AiChatRequest, index: number) => Completion, runtime: AssistantRuntime
/** Tokens of a request as a provider would count them, estimated from its serialized size (about four characters a token). */
const estimate = (request: AiChatRequest) => Math.ceil(JSON.stringify({ messages: request.messages, tools: request.tools }).length / 4)

function backend(host: ReturnType<typeof fileHost>): PluginBackendApi {
  const listeners = new Set<(event: AiStreamEvent) => void>()
  return {
    data: datasetFixture(), rpc: { emit: vi.fn() },
    ai: {
      onStream: (listener: (event: AiStreamEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener) },
      cancel: async () => true,
      complete: async (request: AiChatRequest) => {
        const index = requests.push(structuredClone(request)) - 1, result = script(request, index)
        if (result.text) for (const listener of [...listeners]) listener({ requestId: request.requestId!, type: 'text', text: result.text } as AiStreamEvent)
        return { text: result.text, toolCalls: result.toolCalls, inputTokens: estimate(request), outputTokens: 20, latencyMs: 1, events: [], connectionId: 'deepseek', finishReason: result.toolCalls.length ? 'tool_calls' : 'stop' }
      },
      defaults: async () => ({})
    },
    policy: { read: vi.fn(async () => ({ defaultWrite: { decision: 'allow' }, tools: {}, commands: {}, files: { visitMode: 'allow-all-except-blocked', defaultRead: { decision: 'allow' }, defaultWrite: { decision: 'allow' }, allowedToVisit: ['**'], allowedToWrite: ['**'], blocked: [], readOverrides: {}, writeOverrides: {} }, dangerousMode: { enabled: false, scope: 'off' }, pluginPresets: {} })) },
    agent: {
      begin: vi.fn(async () => ({ scopeId: 'scope' })), commands: vi.fn(async () => []), catalog: vi.fn(async () => ({ commands: [], total: 0 })), describe: vi.fn(async () => { throw new Error('Command unavailable') }),
      close: vi.fn(async () => {}), onState: vi.fn(() => () => {}), resume: vi.fn(async () => {}),
      invoke: vi.fn(async (_scope: string, command: string, input: Record<string, unknown>) => host.invoke(command as Parameters<typeof host.invoke>[0], input))
    },
    markdown: { listCodeBlocks: async () => [] }, plugins: { list: async () => [] },
    files: { release: vi.fn(async () => {}) }, settings: { get: () => ({}) }
  } as unknown as PluginBackendApi
}

const thread = (): AiChatThread => ({ id: '5b0f8a2e-1c3d-4e5f-8a9b-0c1d2e3f4a5b', title: 'New chat', createdAt: 1, updatedAt: 1, messages: [] })
beforeEach(() => { requests = []; state.threads.clear(); state.files = memoryFiles() })
afterEach(async () => { await runtime?.close() })

describe('reading a note in one app turn', () => {
  it('takes one read call and two model steps, where the live run of 21 Nov took 15 steps through the terminal', async () => {
    const host = fileHost(); state.host = host
    host.put('/realm/Readme.md', README)
    const api = backend(host); initBackend(api); runtime = new AssistantRuntime(api)
    script = (request, index) => index === 0
      ? { text: '', toolCalls: [{ id: 'call-read', name: 'read', arguments: { file_path: 'Readme.md' } }] }
      : { text: `The first heading is "${/1: # (.*?)\\n/.exec(String(request.messages.find(message => message.role === 'tool')?.content))?.[1]}".`, toolCalls: [] }
    const chat = thread(); state.threads.set(chat.id, chat)
    await runtime.submit({ id: 'ask', conversationId: chat.id, text: 'What is the first heading of the realm\'s Readme.md?' })
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(chat.id)?.state).toBe('IDLE'), { timeout: 5000 })

    expect(requests).toHaveLength(2)
    const offered = requests[0].tools!.map(tool => tool.name)
    expect(offered).toEqual(expect.arrayContaining(['read', 'list', 'glob', 'grep', 'write', 'edit', 'project_command', 'command_list']))
    expect(requests[0].messages[0].content).toContain('For files use read, list, glob, grep, write and edit')
    expect(requests[0].messages[0].content).toContain('A question you can answer directly gets the answer itself')
    expect(host.calls).toEqual([{ command: 'projects.read', input: { rootId: 'realm-root', path: 'Readme.md' } }])
    expect(api.agent.invoke).toHaveBeenCalledWith('scope', 'projects.read', { rootId: 'realm-root', path: 'Readme.md' })
    const tool = requests[1].messages.find(message => message.role === 'tool')!
    expect(JSON.parse(tool.content)).toMatchObject({ success: true, value: expect.stringContaining('1: # Development realm') })
    const reply = runtime.coordinator.snapshot(chat.id)!.thread!.messages.at(-1)!
    expect(reply).toMatchObject({ role: 'assistant', content: 'The first heading is "Development realm".' })

    const records = (await storedTrajectory(chat.id, runtime.store)).filter(record => record.kind === 'tool')
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ toolName: 'read', state: 'completed', callId: 'call-read' })
    const tokens = requests.reduce((sum, request) => sum + estimate(request), 0)
    // Two steps at a few thousand tokens each (system prompt and tool definitions dominate), against 15 steps and 78.4K.
    expect(tokens).toBeLessThan(20000)
    if (process.env.ASSISTANT_REPORT) process.stdout.write(`read Readme.md: ${requests.length} model steps, ${host.calls.length} file call, ~${tokens} input tokens (${requests.map(estimate).join(' + ')})\n`)
  })

  it('stores a long read whole in the chat folder and gives the model the spilled preview', async () => {
    const host = fileHost(); state.host = host
    host.put('/realm/long.md', Array.from({ length: 800 }, (_, index) => `Farn ${index + 1}: ${'Blätter '.repeat(4)}`).join('\n'))
    const api = backend(host); initBackend(api); runtime = new AssistantRuntime(api)
    script = (_request, index) => index === 0 ? { text: '', toolCalls: [{ id: 'call-long', name: 'read', arguments: { file_path: 'long.md' } }] } : { text: 'Read it.', toolCalls: [] }
    const chat = thread(); state.threads.set(chat.id, chat)
    await runtime.submit({ id: 'long', conversationId: chat.id, text: 'Read long.md' })
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(chat.id)?.state).toBe('IDLE'), { timeout: 5000 })
    const tool = requests[1].messages.find(message => message.role === 'tool')!
    expect(tool.content).toContain('output_read')
    expect(tool.content.length).toBeLessThan(16 * 1024)
    const stored = (await runtime.store.log(chat.id)).messages.find(message => message.role === 'tool')!
    expect(stored.spill).toMatchObject({ file: expect.stringMatching(/\.txt$/) })
    expect((state.files as ReturnType<typeof memoryFiles>).text(`${runtime.store.outputsDir(chat.id)}/${stored.spill!.file}`)).toContain('800: Farn 800')
    const record = (await storedTrajectory(chat.id, runtime.store)).find(value => value.kind === 'tool')!
    expect(record).toMatchObject({ toolName: 'read', state: 'completed', spill: { file: stored.spill!.file } })
  })
})
