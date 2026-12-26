import { beforeEach, describe, expect, it, vi } from 'vitest'
import { memoryStore } from '../memoryFiles'
import { ChatCache, ChatStore } from '../../src/backend/persistence/chatStore'
import type { AiChatThread } from '../../src/types'
const state = vi.hoisted(() => ({ hash: 'a'.repeat(64), text: 'Instructions', retained: false, channel: 'notes/channel.md', compile: vi.fn() }))
vi.mock('../../src/backend/runtime', () => ({ REALM_ROOT: '/realm', backendApi: () => ({}) }))
vi.mock('../../src/backend/configuration/instructions', () => ({ compileInstructions: state.compile }))
vi.mock('../../src/backend/configuration/settings', () => ({ configurationDiagnostics: () => [] }))
vi.mock('../../src/backend/channels/manager', () => ({ channelManager: { list: async () => [{ id: 'telegram-fern', instructionsPath: state.channel }] } }))
import { PLAN_FILES, PlanService, planHash, type PlanFiles } from '../../src/backend/plans'
const files: PlanFiles = { 'plan.md': '# Inspect the fern collection', 'tasks.md': '- [ ] Count specimens', 'acceptance.md': '- No originals changed', 'decisions.md': '- Use the existing catalog' }
const bundle = () => ({ hash: state.hash, retained: state.retained, sources: [], text: state.text, scope: 'scope', bytes: 12 })
beforeEach(() => {
  state.hash = 'a'.repeat(64); state.text = 'Instructions'; state.retained = false; state.channel = 'notes/channel.md'
  state.compile.mockReset().mockImplementation(async () => bundle())
})
async function setup(repository = memoryStore()) {
  const service = new PlanService(repository)
  const thread: AiChatThread = { id: 'fern', title: 'Fern catalog', mode: 'plan', source: 'telegram', channelId: 'telegram-fern', createdAt: 1, updatedAt: 1, messages: [] }
  const revision = await service.reserveRevision(thread, '00000000-0000-4000-8000-000000000001')
  const plan = await service.present(thread, 'scope', '00000000-0000-4000-8000-000000000001', revision, files, { hash: state.hash, text: 'Instructions' }, { conversationId: thread.id, mode: 'plan', context: 'REALM', channelInstruction: state.channel })
  thread.plan = { ...plan, text: files['plan.md'] }
  const expected = { planId: plan.id, revision: plan.revision, artifactHash: plan.artifactHash, instructionSnapshotId: plan.instructionSnapshotId }
  return { repository, service, thread, plan, expected }
}
describe('plan artifacts written by the plugin', () => {
  it('writes the four artifacts and the bound instruction snapshot into the chat folder, once per revision', async () => {
    const { repository, service, thread, plan } = await setup()
    expect(plan.directory).toBe('.valley/plugins/data/nausicaa.assistant/chats/fern/plans/r1')
    expect(repository.memory.tree(`/realm/${plan.directory}`)).toEqual([...PLAN_FILES, 'instructions.md'].sort())
    for (const name of PLAN_FILES) expect(repository.memory.text(`/realm/${plan.directory}/${name}`)).toBe(files[name])
    expect(repository.memory.text(`/realm/${plan.directory}/instructions.md`)).toBe('Instructions')
    expect(plan.artifactHash).toBe(planHash(files))
    // Nothing goes to the old host path at the top of the data folder.
    expect(repository.memory.tree('/realm/.valley/plugins/data/nausicaa.assistant/plans')).toEqual([])
    await expect(service.present(thread, 'scope', plan.id, 1, files, { hash: state.hash, text: 'Instructions' })).rejects.toThrow('already exists')
    await expect(service.present({ ...thread, mode: 'execute' }, 'scope', plan.id, 7, files, { hash: state.hash, text: 'Instructions' })).rejects.toThrow('planning mode')
  })

  it('numbers revisions across the chat and never reuses one after an interrupted write', async () => {
    const { service, thread, plan } = await setup()
    expect(await service.reserveRevision(thread, plan.id)).toBe(2)
    expect(await service.reserveRevision(thread, plan.id)).toBe(3)
    expect(await service.reserveRevision({ ...thread, plan: undefined }, '00000000-0000-4000-8000-000000000002')).toBe(4)
  })

  it('reads the saved plan after a restart and still approves exactly it', async () => {
    const first = await setup()
    // A new store over the same files: nothing kept in memory from the first one.
    const restarted = Object.assign(new ChatStore(first.repository.memory, '/realm', new ChatCache()), { memory: first.repository.memory })
    const service = new PlanService(restarted)
    await expect(service.validate(first.thread, first.expected)).resolves.toMatchObject({ directory: first.plan.directory, artifactHash: planHash(files) })
    expect(await service.files(first.plan)).toEqual(files)
    expect(await service.instructions(first.plan)).toBe('Instructions')
  })

  it('binds every artifact and recompiles the same guidance with current channel links', async () => {
    const { service, thread, expected } = await setup()
    await expect(service.validate(thread, expected)).resolves.toMatchObject({ artifactHash: planHash(files) })
    expect(state.compile).toHaveBeenLastCalledWith('/realm', expect.objectContaining({ mode: 'plan', channelInstruction: 'notes/channel.md' }), expect.any(Object))
    state.channel = 'notes/new-channel.md'
    await service.validate(thread, expected)
    expect(state.compile).toHaveBeenLastCalledWith('/realm', expect.objectContaining({ channelInstruction: 'notes/new-channel.md' }), expect.any(Object))
  })
  it.each(PLAN_FILES)('invalidates approval when %s changes or goes missing', async name => {
    const { repository, service, thread, plan, expected } = await setup()
    await repository.memory.write(`/realm/${plan.directory}/${name}`, 'Changed content')
    await expect(service.validate(thread, expected)).rejects.toThrow('files changed')
    await repository.memory.remove(`/realm/${plan.directory}/${name}`)
    await expect(service.validate(thread, expected)).rejects.toThrow('files changed')
  })
  it('invalidates approval when the saved instruction snapshot is edited or removed', async () => {
    const { repository, service, thread, plan, expected } = await setup()
    await repository.memory.write(`/realm/${plan.directory}/instructions.md`, 'Different instructions')
    await expect(service.validate(thread, expected)).rejects.toThrow('instruction snapshot changed')
    await repository.memory.remove(`/realm/${plan.directory}/instructions.md`)
    await expect(service.validate(thread, expected)).rejects.toThrow('instruction snapshot is missing')
  })
  it('rejects cross-conversation, stale revision, changed and retained instruction snapshots', async () => {
    const { service, thread, expected } = await setup()
    await expect(service.validate({ ...thread, id: 'moss' }, expected)).rejects.toThrow('no longer awaiting')
    await expect(service.validate(thread, { ...expected, revision: 2 })).rejects.toThrow('no longer awaiting')
    // The conversation moved on to changes: the reviewed revision is no longer the one to approve.
    await expect(service.validate({ ...thread, plan: { ...thread.plan!, status: 'changes' } }, expected)).rejects.toThrow('no longer awaiting')
    state.hash = 'b'.repeat(64)
    await expect(service.validate(thread, expected)).rejects.toThrow('Instructions changed')
    state.hash = expected.instructionSnapshotId; state.retained = true
    await expect(service.validate(thread, expected)).rejects.toThrow('Instructions changed')
  })
  it('rechecks approval at implementation admission and after a queued configuration change', async () => {
    const { repository, service, thread, plan, expected } = await setup(), key = `${plan.id}:1`
    await repository.append(thread.id, [{ type: 'plan', plan: { ...plan, status: 'approved' } }, { type: 'approval', approval: { ...expected, actor: 'local-user', approvedAt: 1 } }])
    thread.mode = 'execute'; thread.plan!.status = 'approved'
    await expect(service.verifyApproved(thread, `approval:${key}`)).resolves.toBeUndefined()
    state.hash = 'b'.repeat(64)
    await expect(service.verifyApproved(thread, `approval:${key}`)).rejects.toThrow('Instructions changed')
  })
})
