// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginBackendApi } from '@valley/plugin-sdk'
import type { AiChatThread } from '../src/types'
import type { RuntimeHooks } from '../src/backend/runtimes'
import { datasetFixture } from './backendDatasetFixture'
import { memoryFiles } from './memoryFiles'

// What is saved in `chat.json` while a conversation is loaded in the engine. The chat files are the real ones here
// (`threads.ts`, `chatStore.ts`, in memory): with a stand-in for them no save is ever refused.
const state = vi.hoisted(() => ({ files: undefined as unknown, infer: undefined as unknown as ReturnType<typeof vi.fn>, projects: new Set<string>(), reading: undefined as undefined | (() => Promise<void>) }))
vi.mock('../src/backend/persistence/files', async original => ({ ...await original<typeof import('../src/backend/persistence/files')>(), hostFiles: () => state.files }))
vi.mock('../src/backend/store', () => ({
  readConfig: async () => (await state.reading?.(), { routing: { auto: false, default: { provider: 'openai', model: 'first' }, rules: [] }, providers: [{ provider: 'openai', configured: true, models: [{ id: 'first', contextWindow: 32000 }, { id: 'second', contextWindow: 32000 }] }], connections: [{ id: 'openai', provider: 'openai', configured: true, models: [{ id: 'first', contextWindow: 32000 }, { id: 'second', contextWindow: 32000, reasoningEfforts: ['low', 'high'] }] }] }),
  readPersonality: async () => null, readMemory: async () => [], readCommands: async () => [], listPersonalities: async () => []
}))
vi.mock('../src/backend/configuration/settings', () => ({ configurationDiagnostics: () => [], effectiveSettings: async () => ({ importMaxBytes: 32 * 1024 * 1024, imageReader: '' }) }))
vi.mock('../src/backend/configuration/instructions', () => ({ compileInstructions: async () => ({ text: 'Test instructions', hash: 'instructions' }) }))
vi.mock('../src/backend/projects', () => ({
  projectExists: async (id: string) => state.projects.has(id),
  executionContext: async (_id: string, _api: unknown, thread?: AiChatThread) => {
    if (thread?.projectId && !state.projects.has(thread.projectId)) throw new Error('Project is unavailable')
    return { cwd: '/realm', home: '/test-home', root: { id: 'root', path: '/realm' }, roots: [{ id: 'root', path: '/realm' }] }
  },
  executionFile: (_access: unknown, rootId: string, path: string) => ({ rootId, path }), rootsFor: async () => []
}))
vi.mock('../src/backend/chatNaming', () => ({ scheduleChatNaming: vi.fn() }))
vi.mock('../src/backend/attachments', () => ({ referenceAttachments: vi.fn(async () => new Map()), importAttachmentFile: vi.fn(), listConversationAttachments: vi.fn(async () => []), conversationAttachmentMetadata: vi.fn(), assertChatWritable: async () => {} }))
vi.mock('../src/backend/channels/manager', () => ({ channelManager: { list: async () => [], dispatch: vi.fn() } }))
vi.mock('../src/backend/runtimes', () => ({ runTurn: (...args: unknown[]) => state.infer(...args), steerRuntime: vi.fn() }))

import { AssistantRuntime } from '../src/backend/engine/service'
import { initBackend } from '../src/backend/runtime'
import { readChat, saveChat } from '../src/backend/threads'

const id = '5b0f8a2e-1c3d-4e5f-8a9b-0c1d2e3f4a5b'
const second = { provider: 'openai', connectionId: 'openai', model: 'second' }
const tool = (name: string, args: Record<string, unknown>) => async (_input: unknown, _context: unknown, hooks: RuntimeHooks) => { await hooks.tool({ id: crypto.randomUUID(), name, arguments: args }) }
const reply = async (_input: unknown, _context: unknown, hooks: RuntimeHooks) => { hooks.event({ type: 'message', message: { role: 'assistant', content: 'Watered.' } }) }
let runtime: AssistantRuntime, backend: PluginBackendApi

beforeEach(() => {
  state.files = memoryFiles(); state.infer = vi.fn(reply); state.projects = new Set()
  const api = {
    data: datasetFixture(), rpc: { emit: vi.fn() }, ai: { complete: vi.fn() },
    policy: { read: vi.fn(async () => ({ defaultWrite: { decision: 'confirm' }, tools: {}, commands: {}, files: { visitMode: 'allow-listed-only', defaultRead: { decision: 'allow' }, defaultWrite: { decision: 'confirm' }, allowedToVisit: ['**'], allowedToWrite: ['**'], blocked: [], readOverrides: {}, writeOverrides: {} }, dangerous: { enabled: false } })) },
    agent: { begin: vi.fn(async () => ({ scopeId: 'scope' })), commands: vi.fn(async () => []), catalog: vi.fn(async () => ({ commands: [], total: 0 })), describe: vi.fn(async () => { throw new Error('Command unavailable') }), close: vi.fn(async () => {}), onState: vi.fn(() => () => {}), resume: vi.fn(async () => {}), invoke: vi.fn(async () => ({})) },
    markdown: { listCodeBlocks: async () => [] }, plugins: { list: async () => [] }, files: { release: vi.fn(async () => {}) }, settings: { get: () => ({}) }
  } as unknown as PluginBackendApi
  backend = api
  initBackend(api)
  runtime = new AssistantRuntime(api)
})
afterEach(async () => { await runtime.close() })

const settled = (expected: string) => vi.waitFor(() => expect(runtime.coordinator.snapshot(id)).toMatchObject({ state: expected, queue: [], error: null }))
const chat = (extra: Partial<AiChatThread> = {}): AiChatThread => ({ id, title: 'Beds', createdAt: 1, updatedAt: 1, messages: [], model: null, ...extra })
/** What the model picker does: it saves the chat with another model, past the engine. */
const pick = async () => { const saved = (await readChat('/realm', id))!; await saveChat('/realm', { ...saved, model: second }) }
const users = () => runtime.coordinator.snapshot(id)!.thread!.messages.filter(message => message.role === 'user').map(message => message.content)
const model = () => (state.infer.mock.calls.at(-1)![0] as { request: { model: string } }).request.model

describe('settings saved while the conversation waits for its person', () => {
  it('runs the answer to an open question after another model was picked, with that model', async () => {
    state.infer.mockImplementationOnce(tool('ask_user', { question: 'Which bed first?', options: [{ label: 'North' }, { label: 'South' }] }))
    await runtime.submit({ id: 'first', conversationId: id, text: 'Water the beds', thread: chat() })
    await settled('AWAITING_QUESTION')
    const question = runtime.coordinator.snapshot(id)!.thread!.question!
    await pick()
    await runtime.submit({ id: 'answer', conversationId: id, text: 'South', questionId: question.id, answerOption: 1 })
    await settled('IDLE')
    expect(state.infer).toHaveBeenCalledTimes(2)
    expect(model()).toBe('second')
    expect(users()).toHaveLength(2)
    expect((await readChat('/realm', id))).toMatchObject({ model: second })
  })

  it('starts the approved plan after another model was picked', async () => {
    await runtime.submit({ id: 'first', conversationId: id, text: 'Hello', thread: chat() })
    await settled('IDLE')
    await runtime.coordinator.change(id, async thread => { thread.mode = 'plan'; return {} })
    state.infer.mockImplementationOnce(tool('present_plan', { plan: '# Water the beds', tasks: '- [ ] North', acceptance: '- Wet soil', decisions: '- By hand' }))
    await runtime.submit({ id: 'plan', conversationId: id, text: 'Plan the watering' })
    await settled('AWAITING_QUESTION')
    const plan = runtime.coordinator.snapshot(id)!.thread!.plan!, runs = state.infer.mock.calls.length
    await pick()
    await runtime.approve(id, { planId: plan.id, revision: plan.revision!, artifactHash: plan.artifactHash!, instructionSnapshotId: plan.instructionSnapshotId! }, 'local-user')
    await settled('IDLE')
    expect(state.infer).toHaveBeenCalledTimes(runs + 1)
    expect(model()).toBe('second')
    expect(runtime.coordinator.snapshot(id)!.thread).toMatchObject({ mode: 'execute', plan: { status: 'approved' }, model: second })
  })

  it('ends a turn as usual when the settings were changed while it ran', async () => {
    state.infer.mockImplementationOnce(async (...args: Parameters<typeof reply>) => { await pick(); await reply(...args) })
    await runtime.submit({ id: 'first', conversationId: id, text: 'Water the beds', thread: chat() })
    await settled('IDLE')
    expect((await readChat('/realm', id))).toMatchObject({ model: second })
    expect(runtime.coordinator.snapshot(id)!.thread).toMatchObject({ model: second })
  })
})

describe('settings a command changes in its own turn', () => {
  const send = async (text: string, extra: Partial<AiChatThread> = {}) => {
    const turn = crypto.randomUUID()
    await runtime.submit({ id: turn, conversationId: id, text, thread: chat(extra) })
    await runtime.coordinator.waitForTurn(id, turn)
    await settled('IDLE')
  }
  const saved = () => readChat('/realm', id)

  it.each([['a chat saved before', true], ['the first message of a chat', false]])('keeps the model of /model for the next turn: %s', async (_name, before) => {
    if (before) await saveChat('/realm', chat())
    await send('/model openai:second')
    expect(await saved()).toMatchObject({ model: second })
    await send('Water the beds')
    expect(model()).toBe('second')
    await send('/model auto')
    expect((await saved())!.model).toBeNull()
    await send('And the moss')
    expect(model()).toBe('first')
  })

  it('keeps the level of /effort for the next turn', async () => {
    await saveChat('/realm', chat({ model: second }))
    await send('/effort high')
    expect(await saved()).toMatchObject({ model: second, reasoningEffort: 'high' })
    await send('Water the beds')
    expect((state.infer.mock.calls.at(-1)![0] as { request: { reasoningEffort?: string } }).request.reasoningEffort).toBe('high')
    await send('/effort default')
    expect((await saved())!.reasoningEffort).toBeUndefined()
  })

  it('keeps the model after the conversation was read from its files again', async () => {
    await send('Water the beds')
    await runtime.close()
    runtime = new AssistantRuntime(backend)
    await send('/model openai:second')
    expect(await saved()).toMatchObject({ model: second })
  })

  it('leaves a model picked in the app while a command ran', async () => {
    await saveChat('/realm', chat())
    // The command reads the configuration after its turn took over what was saved, and before it changes the model.
    state.reading = async () => { state.reading = undefined; await pick() }
    await send('/model openai:first')
    expect(state.reading).toBeUndefined()
    expect(await saved()).toMatchObject({ model: second })
    expect(runtime.coordinator.snapshot(id)!.thread).toMatchObject({ model: second })
  })

  it('takes every title of /rename, also after a person named the chat', async () => {
    await saveChat('/realm', chat({ titleOrigin: 'fallback' }))
    await send('/rename North bed')
    expect(await saved()).toMatchObject({ title: 'North bed', titleOrigin: 'manual' })
    await send('/rename South bed')
    expect(await saved()).toMatchObject({ title: 'South bed', titleOrigin: 'manual' })
    expect(runtime.coordinator.snapshot(id)!.thread).toMatchObject({ title: 'South bed' })
  })
})

describe('a project deleted while its conversation is loaded', () => {
  /** What `finishProjectDeletion` does to a chat. */
  const removeProject = async () => { state.projects.clear(); const saved = (await readChat('/realm', id))!; delete saved.projectId; await saveChat('/realm', saved) }
  const garden = '0f8fad5b-d9cb-469f-a165-70867728950e'
  const inProject = async () => {
    state.projects.add(garden)
    await runtime.submit({ id: 'first', conversationId: id, text: 'Water the beds', thread: chat({ projectId: garden }) })
    await settled('IDLE')
    expect((await readChat('/realm', id))!.projectId).toBe(garden)
  }

  it('answers the next message as a chat without a project', async () => {
    await inProject()
    await removeProject()
    await runtime.submit({ id: 'next', conversationId: id, text: 'And the moss' })
    await settled('IDLE')
    expect(state.infer).toHaveBeenCalledTimes(2)
    expect((await readChat('/realm', id))!.projectId).toBeUndefined()
  })

  it('goes on with Continue as a chat without a project', async () => {
    await inProject()
    state.infer.mockRejectedValueOnce(new Error('Provider is offline'))
    await runtime.submit({ id: 'next', conversationId: id, text: 'And the moss' })
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(id)).toMatchObject({ state: 'FAILED' }))
    await runtime.coordinator.waitForTurn(id).catch(() => undefined)
    await removeProject()
    await runtime.coordinator.resume(id)
    await settled('IDLE')
    expect((await readChat('/realm', id))!.projectId).toBeUndefined()
  })
})
