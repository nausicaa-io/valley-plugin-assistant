import { assertCommandOutput } from '../commandContracts'
import '../backendFileFixture'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { z } from 'zod'
import { ensureScaffold, readConfig, savePersonality, readPersonality, listPersonalities, DEFAULT_ROUTING, readCommands, readCommandsSnapshot, saveCommands } from '../../src/backend/store'
import { readProject, writeProject } from '../../src/backend/configuration/conversations'
import { applyGeneratedTitle, readChat, renameChat, saveChat } from '../../src/backend/threads'
import { compileInstructionRoots, compileInstructions, INSTRUCTION_LIMIT } from '../../src/backend/configuration/instructions'
import { configurationPath, formatMarkdown, noteReference, parseMarkdown, readInstructionNote, utf8Size } from '../../src/backend/configuration/markdown'
import { configurationDiagnostics, effectiveSettings, readSettingsDocument, saveSettings } from '../../src/backend/configuration/settings'
import { readChannelConfigurations, writeChannelConfigurations, channelConfigurationRevisions } from '../../src/backend/configuration/channels'
import { meaningfulNamingContent, generateChatName, normalizeGeneratedTitle } from '../../src/backend/chatNaming'
import { configurationHandlers } from '../../src/backend/configuration'
import { listSkills } from '../../src/backend/skills'
import { defaultPersonalitySeed, instructionSeeds } from '../../src/backend/configuration/seeds'
import { backendApi } from '../../src/backend/runtime'
import { chatStore } from '../../src/backend/persistence/chatStore'
import { readAssistantUsageSummary, writeAssistantBudget } from '../../src/backend/usageBudgets'
import type { AiChatThread } from '../../src/types'
import { coreRefusal } from '../fixtures/coreAiRequest'

let root: string
beforeEach(async () => { root = await fs.mkdtemp(join(tmpdir(), 'assistant-markdown-')) })
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }) })
const thread = (patch: Partial<AiChatThread> = {}): AiChatThread => ({ id: 'chat-1', title: 'New chat', titleOrigin: 'fallback', titleRevision: 0, createdAt: 1, updatedAt: 2, messages: [{ role: 'user', content: 'Describe forest habitats' }], ...patch })
const saveCurrentSettings = async (patch: Record<string, unknown>) => saveSettings(root, patch, (await readSettingsDocument(root)).revision)
const saveNote = (name: string, text: string) => fs.writeFile(configurationPath(root, name), text)

describe('canonical Markdown configuration', () => {
  it('patches reviewed settings atomically and rejects a stale revision while preserving Markdown', async () => {
    const initial = await readSettingsDocument(root)
    assertCommandOutput('configuration.read', initial)
    await expect(saveSettings(root, { showTimestamps: false }, undefined as never)).rejects.toMatchObject({ code: 'REVISION_REQUIRED' })
    await saveSettings(root, { showTimestamps: false }, initial.revision)
    const current = await readSettingsDocument(root)
    assertCommandOutput('configuration.patch', current)
    expect(current.revision).not.toBe(initial.revision)
    await expect(saveSettings(root, { showTimestamps: true }, initial.revision)).rejects.toMatchObject({ code: 'REVISION_CONFLICT', outcome: 'not-applied' })
    expect((await readSettingsDocument(root)).values.showTimestamps).toBe(false)
  })
  it('requires reviewed revisions on every legacy settings and instruction-link writer', async () => {
    const handlers = configurationHandlers(root)
    const initial = await handlers['configuration.settings']({}) as Awaited<ReturnType<typeof readSettingsDocument>>
    await expect(handlers['configuration.set']({ key: 'showTimestamps', value: false })).rejects.toThrow()
    await expect(handlers['configuration.link']({ key: 'global', path: '.valley/plugins/data/nausicaa.assistant/instructions/tools.md' })).rejects.toThrow()
    const writes = await Promise.allSettled(Array.from({ length: 10 }, () => handlers['configuration.set']({ key: 'showTimestamps', value: false, expectedRevision: initial.revision })))
    expect(writes.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(writes.filter(result => result.status === 'rejected')).toHaveLength(9)
    await expect(handlers['configuration.link']({ key: 'global', path: '.valley/plugins/data/nausicaa.assistant/instructions/tools.md', expectedRevision: initial.revision })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
    expect((await readSettingsDocument(root)).values.instructions.global).toBe('.valley/plugins/data/nausicaa.assistant/instructions/global.md')
  })

  it('advances integer revisions for external edits, preserves no-ops and uses the admitted storage owner', async () => {
    const initial = await readSettingsDocument(root)
    expect(Number.isSafeInteger(initial.revision)).toBe(true)
    await saveSettings(root, { showTimestamps: initial.values.showTimestamps }, initial.revision)
    expect((await readSettingsDocument(root)).revision).toBe(initial.revision)
    const file = configurationPath(root, 'settings.v2.md')
    await fs.appendFile(file, '\nExternal editor text.\n')
    const external = await readSettingsDocument(root)
    expect(external.revision).toBe(initial.revision + 1)
    await expect(saveSettings(root, { showTimestamps: false }, initial.revision)).rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
    const api = backendApi(), write = api.storage.writeDocument.bind(api.storage)
    const scopedWrite = vi.fn(write), scopedEmit = vi.fn()
    const scoped = { ...api, storage: { ...api.storage, writeDocument: scopedWrite }, rpc: { emit: scopedEmit } }
    const ambientWrite = vi.spyOn(api.storage, 'writeDocument').mockRejectedValue(new Error('Unscoped write'))
    try {
      await saveSettings(root, { showTimestamps: false }, external.revision, scoped)
      expect(scopedWrite).toHaveBeenCalledOnce()
      expect(ambientWrite).not.toHaveBeenCalled()
      expect(scopedEmit).toHaveBeenCalledWith('configuration.changed', expect.any(Object))
      expect(await fs.readFile(file, 'utf8')).toContain('External editor text.')
    } finally { ambientWrite.mockRestore() }
  })

  it('validates the typed configuration commands against actual owner results', async () => {
    await ensureScaffold(root)
    const api = backendApi(), handlers = configurationHandlers(root, api)
    const call = async (method: string, input: unknown = {}) => assertCommandOutput(method, await handlers[method](input)) as Record<string, unknown>
    await call('configuration.status')
    const noteTarget = { scope: 'instructions', noteId: 'global' }
    const note = await call('configuration.note', noteTarget)
    await call('configuration.note.set', { ...noteTarget, expectedRevision: note.revision, body: 'Use the reviewed configuration.', includes: [] })
    const settings = await readSettingsDocument(root)
    await call('configuration.link', { key: 'global', path: '.valley/plugins/data/nausicaa.assistant/instructions/tools.md', expectedRevision: settings.revision })
    await saveChat(root, thread())
    const conversation = await call('configuration.conversation', { id: 'chat-1' })
    await call('configuration.conversation.set', { id: 'chat-1', expectedRevision: conversation.revision, patch: { profileId: 'reviewed' } })
    const id = crypto.randomUUID()
    // A project is its note: identity, folders and times in the frontmatter, shared instructions in the body.
    const file = configurationPath(root, `projects/${id}.md`)
    await fs.mkdir(file.slice(0, file.lastIndexOf('/')), { recursive: true })
    await fs.writeFile(file, formatMarkdown({ id, name: 'Survey', folders: [], createdAt: 1, updatedAt: 1, includes: [] }, 'Project instructions.'))
    const project = await call('configuration.project', { id })
    await call('configuration.project.set', { id, expectedRevision: project.revision, patch: { name: 'Updated survey' } })
    expect(await fs.readFile(file, 'utf8')).toMatch(/name: Updated survey[\s\S]*folders: \[\][\s\S]*createdAt: 1/)
  })

  it('compiles ready-to-use defaults for mixed and planning channel work with room for local guidance', async () => {
    for (const channel of ['telegram', 'whatsapp']) {
      const names = ['global', 'personality', 'tools', 'realm', 'external', 'plan', channel]
      const paths = names.map(name => `.valley/plugins/data/nausicaa.assistant/instructions/${name}.md`)
      const bundle = await compileInstructionRoots(paths, async path => { const name = path.split('/').pop()!.replace('.md', ''); return formatMarkdown({ includes: [] }, name === 'personality' ? defaultPersonalitySeed : instructionSeeds[name]) })
      expect(bundle.bytes).toBeLessThan(INSTRUCTION_LIMIT - 512)
      expect(bundle.text).toContain('command_list')
      expect(bundle.text).toContain('plugin help')
    }
  })

  it('saves instruction bodies and includes without losing metadata, rejects conflicts and cycles', async () => {
    await ensureScaffold(root)
    const handlers = configurationHandlers(root), target = { scope: 'instructions', noteId: 'global' }
    const file = configurationPath(root, 'instructions/global.md')
    await fs.writeFile(file, formatMarkdown({ includes: [], custom: 'preserve' }, 'Follow the task.'))
    const draft = await handlers['configuration.note'](target) as { hash: string; revision: number }
    await handlers['configuration.note.set']({ ...target, expectedRevision: draft.revision, body: 'Discover plugin help.', includes: ['.valley/plugins/data/nausicaa.assistant/instructions/tools.md'] })
    const saved = parseMarkdown(await fs.readFile(file, 'utf8'), z.object({ custom: z.string(), includes: z.array(z.string()) }))
    expect(saved.metadata.custom).toBe('preserve')
    expect(saved.body).toBe('Discover plugin help.')
    await expect(handlers['configuration.note.set']({ ...target, expectedRevision: draft.revision, body: 'Stale edit', includes: [] })).rejects.toThrow('changed')
    const latest = await handlers['configuration.note'](target) as { hash: string; revision: number }
    await expect(handlers['configuration.note.set']({ ...target, expectedRevision: latest.revision, body: 'Loop', includes: ['.valley/plugins/data/nausicaa.assistant/instructions/global.md'] })).rejects.toThrow('cycle')
    expect(await fs.readFile(file, 'utf8')).toContain('Discover plugin help.')
  })

  it('migrates host defaults only once and retains the last valid global snapshot visibly', async () => {
    const get = vi.spyOn(backendApi().settings, 'get').mockReturnValue({ showTelegram: false, showTimestamps: false })
    expect(await effectiveSettings(root)).toMatchObject({ showTelegram: false, showTimestamps: false, importMaxBytes: 33554432 })
    get.mockReturnValue({ showTelegram: true })
    expect((await effectiveSettings(root)).showTelegram).toBe(false)
    await saveNote('settings.v2.md', '---\nshowTelegram: nope\n---\n')
    expect((await effectiveSettings(root)).showTelegram).toBe(false)
    expect(configurationDiagnostics()).toContainEqual(expect.objectContaining({ retained: true, message: expect.stringContaining('showTelegram') }))
    // Setting that value again repairs the note.
    await saveCurrentSettings({ showTelegram: true })
    expect((await effectiveSettings(root)).showTelegram).toBe(true)
    expect(configurationDiagnostics()).toEqual([])
  })

  describe('notes of another version', () => {
    const newer = { schemaVersion: 3, showTelegram: false, commandReporting: 'silent', disabledSkills: ['moss-survey', 'Fern Care'], futurePanel: { side: 'left' }, instructions: { global: 7, futureLink: 'instructions/later.md' } }

    it('starts from a settings note of a newer version in a fresh copy: only what it cannot use falls to its default', async () => {
      await fs.mkdir(configurationPath(root, ''), { recursive: true })
      await saveNote('settings.v2.md', formatMarkdown(newer, '# Assistant settings'))
      await expect(readConfig(root)).resolves.toMatchObject({ routing: { auto: true } })
      expect(await effectiveSettings(root)).toMatchObject({ schemaVersion: 3, showTelegram: false, commandReporting: 'context' })
      expect(configurationDiagnostics()).toEqual([expect.objectContaining({ retained: false, message: expect.stringMatching(/commandReporting: .*disabledSkills\.1: .*instructions\.global: /) })])
      // The value is refused, so it is no last valid copy.
      await expect(fs.access(configurationPath(root, 'state/settings.last-valid.json'))).rejects.toThrow()
    })

    it('leaves the values and keys it cannot use in the settings note until a change names them', async () => {
      await fs.mkdir(configurationPath(root, ''), { recursive: true })
      await saveNote('settings.v2.md', formatMarkdown(newer, 'Kept text.'))
      const saved = async () => parseMarkdown(await fs.readFile(configurationPath(root, 'settings.v2.md'), 'utf8'), z.object({}).passthrough())
      await saveCurrentSettings({ showTimestamps: false })
      expect(await saved()).toMatchObject({ metadata: { ...newer, showTimestamps: false }, body: 'Kept text.' })
      await saveCurrentSettings({ commandReporting: 'concise' })
      expect((await saved()).metadata).toMatchObject({ ...newer, commandReporting: 'concise' })
      // A link is one setting: changing it leaves the others, also one this version refuses.
      await configurationHandlers(root)['configuration.link']({ key: 'tools', path: '.valley/plugins/data/nausicaa.assistant/instructions/plan.md', expectedRevision: (await readSettingsDocument(root)).revision })
      expect((await saved()).metadata.instructions).toMatchObject({ ...newer.instructions, tools: '.valley/plugins/data/nausicaa.assistant/instructions/plan.md' })
      await expect(saveCurrentSettings({ commandReporting: 'silent' })).rejects.toThrow()
    })

    it('uses the last valid value of a setting before its default', async () => {
      await effectiveSettings(root)
      await saveCurrentSettings({ commandReporting: 'concise', disabledSkills: ['moss-survey'] })
      await effectiveSettings(root)
      await saveNote('settings.v2.md', formatMarkdown({ ...newer, disabledSkills: 'none' }, ''))
      expect(await effectiveSettings(root)).toMatchObject({ showTelegram: false, commandReporting: 'concise', disabledSkills: ['moss-survey'] })
      expect(await readSettingsDocument(root)).toMatchObject({ values: { commandReporting: 'concise', disabledSkills: ['moss-survey'] } })
      expect(configurationDiagnostics()).toEqual([expect.objectContaining({ retained: true })])
    })

    it('refuses a turn instead of taking another personality, model or instruction note than the one it cannot read', async () => {
      await fs.mkdir(configurationPath(root, ''), { recursive: true })
      const scope = { conversationId: 'chat-1', mode: 'execute' as const, context: 'REALM' as const }
      for (const key of ['defaultProfileId', 'defaultModel']) {
        await saveNote('settings.v2.md', `---\nschemaVersion: 2\n${key}:\n---\n`)
        await expect(readConfig(root)).rejects.toThrow(key)
        await expect(readConfig(root, backendApi())).rejects.toThrow(key)
        await expect(compileInstructions(root, scope)).rejects.toThrow(key)
      }
      await saveCurrentSettings({ defaultModel: '' })
      await expect(readConfig(root)).resolves.toMatchObject({ routing: { auto: true } })
      await fs.rm(configurationPath(root, 'state/settings.last-valid.json'), { force: true })
      await saveNote('settings.v2.md', formatMarkdown({ schemaVersion: 2, instructions: { global: 7 } }, ''))
      await expect(compileInstructions(root, scope)).rejects.toThrow('instructions.global')
      await saveNote('settings.v2.md', formatMarkdown({ schemaVersion: 2, instructions: { plan: 7 } }, ''))
      await expect(compileInstructions(root, scope)).resolves.toMatchObject({ retained: false })
      await expect(compileInstructions(root, { ...scope, mode: 'plan' })).rejects.toThrow('instructions.plan')
    })

    it('takes the stricter side of a switch or limit it cannot read and has no last valid value for', async () => {
      await fs.mkdir(configurationPath(root, ''), { recursive: true })
      await saveNote('settings.v2.md', formatMarkdown({ schemaVersion: 2, automaticChatNaming: 'no', sendOnEnter: 'no', importMaxBytes: 'small', disabledSkills: 'research' }, ''))
      const settings = await effectiveSettings(root)
      expect(settings).toMatchObject({ automaticChatNaming: false, sendOnEnter: false, importMaxBytes: 1024 })
      expect((await listSkills(root, settings.disabledSkills)).skills.filter(skill => skill.enabled)).toEqual([])
      // One entry that cannot be read may be any skill.
      await saveNote('settings.v2.md', formatMarkdown({ schemaVersion: 2, disabledSkills: ['review', 'Research'] }, ''))
      expect((await listSkills(root, (await effectiveSettings(root)).disabledSkills)).skills.filter(skill => skill.enabled)).toEqual([])
      assertCommandOutput('configuration.read', await readSettingsDocument(root))
    })

    it('keeps a skill off whose entry became unreadable', async () => {
      await effectiveSettings(root)
      await saveCurrentSettings({ disabledSkills: ['research'] })
      await effectiveSettings(root)
      await saveNote('settings.v2.md', formatMarkdown({ schemaVersion: 2, disabledSkills: ['review', 'Research'] }, ''))
      expect((await effectiveSettings(root)).disabledSkills).toEqual(['review', 'research'])
      expect((await readSettingsDocument(root)).values.disabledSkills).toEqual(['review', 'research'])
    })

    it('keeps the last valid copy up to date while another value is refused', async () => {
      await effectiveSettings(root)
      await saveCurrentSettings({ commandReporting: 'concise', importMaxBytes: 2048 })
      await effectiveSettings(root)
      await saveNote('settings.v2.md', formatMarkdown({ schemaVersion: 2, commandReporting: 'silent', importMaxBytes: 4096, automaticChatNaming: false }, ''))
      expect(await effectiveSettings(root)).toMatchObject({ commandReporting: 'concise', importMaxBytes: 4096 })
      await saveNote('settings.v2.md', formatMarkdown({ schemaVersion: 2, commandReporting: 'silent', importMaxBytes: 'small', automaticChatNaming: 'no' }, ''))
      expect(await effectiveSettings(root)).toMatchObject({ commandReporting: 'concise', importMaxBytes: 4096, automaticChatNaming: false })
    })

    it('keeps the links that applied when the whole group cannot be read and one is set', async () => {
      const own = '.valley/plugins/data/nausicaa.assistant/instructions/external.md', tools = '.valley/plugins/data/nausicaa.assistant/instructions/plan.md'
      await effectiveSettings(root)
      await saveCurrentSettings({ instructions: { global: own } })
      await effectiveSettings(root)
      await saveNote('settings.v2.md', formatMarkdown({ schemaVersion: 2, instructions: 'later' }, ''))
      await saveCurrentSettings({ instructions: { tools } })
      expect((await readSettingsDocument(root)).values.instructions).toMatchObject({ global: own, tools })
    })

    it('keeps unknown keys of a personality, also inside its routing in every part that was not chosen anew', async () => {
      await ensureScaffold(root)
      const file = configurationPath(root, 'personalities/default.md'), note = async () => parseMarkdown(await fs.readFile(file, 'utf8'), z.object({}).passthrough()).metadata
      const routing = { auto: false, default: { provider: 'anthropic', model: 'claude-opus-4-8', effort: 'high' }, fast: { provider: 'anthropic', model: 'claude-haiku-4-5', effort: 'low' }, rules: [{ kind: 'image', provider: 'openai', model: 'gpt-5', until: 'dusk' }, { match: ['moss'], provider: 'anthropic', model: 'claude-opus-4-8', since: 'dawn' }], budget: 5 }
      await saveNote('personalities/default.md', formatMarkdown({ schemaVersion: 2, id: 'default', name: 'Default', isDefault: true, routing, includes: [], tone: 'calm' }, 'Name the plant.'))
      const personality = (await readPersonality(root, 'default'))!
      expect(personality).toMatchObject({ instructions: 'Name the plant.', routing: { auto: false, default: { provider: 'anthropic', model: 'claude-opus-4-8' }, rules: [{ kind: 'image' }, { match: ['moss'] }] } })
      expect(JSON.stringify(personality)).not.toMatch(/tone|effort|budget|until|since/)
      await savePersonality(root, { ...personality, instructions: 'Name the plant and its family.' })
      expect(await note()).toMatchObject({ schemaVersion: 2, tone: 'calm', routing })
      const changed = (await readPersonality(root, 'default'))!
      await savePersonality(root, { ...changed, routing: { ...changed.routing, auto: true } })
      expect((await note()).routing).toEqual({ ...routing, auto: true })
      // Another fast model and one rule less, the other rule moved up: only the new choice is without the old one's keys.
      const again = (await readPersonality(root, 'default'))!, fast = { provider: 'anthropic', model: 'claude-sonnet-5' }
      await savePersonality(root, { ...again, routing: { ...again.routing, fast, rules: again.routing.rules.slice(1) } })
      expect((await note()).routing).toEqual({ ...routing, auto: true, fast, rules: [routing.rules[1]] })
    })

    it('makes a personality the default although the settings hold a value it refuses', async () => {
      await ensureScaffold(root)
      await saveNote('settings.v2.md', formatMarkdown(newer, ''))
      const revisions = (await listPersonalities(root))[0].configurationRevisions
      await savePersonality(root, { id: 'naturalist', name: 'Naturalist', isDefault: true, routing: DEFAULT_ROUTING, instructions: 'Reviewed', configurationRevision: 0, configurationRevisions: revisions })
      expect(parseMarkdown(await fs.readFile(configurationPath(root, 'settings.v2.md'), 'utf8'), z.object({}).passthrough()).metadata).toEqual({ ...newer, defaultProfileId: 'naturalist' })
    })

    it('keeps unknown keys of a project and of the list of connections', async () => {
      await ensureScaffold(root)
      const id = '33333333-3333-4333-8333-333333333333'
      const written = await writeProject(root, { id, name: 'Meadow', folders: [], createdAt: 1, updatedAt: 1, instructions: 'Count moss.' })
      await saveNote(`projects/${id}.md`, formatMarkdown({ id, name: 'Meadow', folders: [], createdAt: 1, updatedAt: 1, includes: [], colour: 'green' }, 'Count moss.'))
      const project = (await readProject(root, id))!
      expect(project).toEqual({ ...written, configurationRevision: project.configurationRevision })
      await writeProject(root, { ...project, updatedAt: 2 }, { name: 'Moss meadow' }, project.configurationRevision)
      expect(await fs.readFile(configurationPath(root, `projects/${id}.md`), 'utf8')).toMatch(/name: Moss meadow[\s\S]*colour: green/)

      await readChannelConfigurations(root, {})
      await saveNote('channels/index.md', formatMarkdown({ connections: [], order: 'name' }, '# Connections'))
      const channels = await readChannelConfigurations(root, {})
      await writeChannelConfigurations(root, { bot: { type: 'telegram', name: 'Bot', allowFrom: [], enabled: false } }, channelConfigurationRevisions(channels))
      expect(parseMarkdown(await fs.readFile(configurationPath(root, 'channels/index.md'), 'utf8'), z.object({}).passthrough()).metadata).toEqual({ connections: ['bot'], order: 'name' })
    })

    it('keeps unknown keys of a command and never removes a command note it cannot read', async () => {
      await ensureScaffold(root)
      await fs.mkdir(configurationPath(root, 'commands'), { recursive: true })
      await saveNote('commands/survey.md', formatMarkdown({ name: 'survey', includes: [], icon: 'leaf' }, 'Survey the moss.'))
      await saveNote('commands/later.md', formatMarkdown({ name: 'later', arguments: { count: 2 } }, 'Written by a newer version.'))
      await saveNote('commands/old.md', formatMarkdown({ name: 'old', includes: [] }, 'No longer wanted.'))
      const snapshot = await readCommandsSnapshot(root)
      expect(snapshot.commands.map(command => command.name)).toEqual(['old', 'survey'])
      await saveCommands(root, [{ name: 'survey', prompt: 'Survey the ferns.' }], snapshot.configurationRevisions)
      expect((await fs.readdir(configurationPath(root, 'commands'))).sort()).toEqual(['later.md', 'survey.md'])
      expect(await fs.readFile(configurationPath(root, 'commands/survey.md'), 'utf8')).toMatch(/icon: leaf[\s\S]*Survey the ferns\./)
    })
  })

  it('persists independent chronological preferences for each sidebar source', async () => {
    expect(await effectiveSettings(root)).toMatchObject({ sidebarChronological: false, telegramChronological: false, whatsappChronological: false })
    await saveCurrentSettings({ telegramChronological: true })
    expect(await effectiveSettings(root)).toMatchObject({ sidebarChronological: false, telegramChronological: true, whatsappChronological: false })
    await saveCurrentSettings({ sidebarChronological: true, whatsappChronological: true })
    await saveCurrentSettings({ telegramChronological: false })
    expect(await effectiveSettings(root)).toMatchObject({ sidebarChronological: true, telegramChronological: false, whatsappChronological: true })
  })

  it('preserves Markdown instructions and advanced values when native preferences change', async () => {
    const settings = await effectiveSettings(root)
    await saveNote('settings.v2.md', formatMarkdown({ ...settings, commandReporting: 'concise', telegramChronological: true }, '# Meadow instructions\n\nPreserve **moss** observations.'))
    await saveCurrentSettings({ attachmentFolder: 'meadow/media', showTelegram: false })
    expect(await effectiveSettings(root)).toMatchObject({ commandReporting: 'concise', telegramChronological: true, attachmentFolder: 'meadow/media', showTelegram: false })
    expect(await fs.readFile(configurationPath(root, 'settings.v2.md'), 'utf8')).toContain('Preserve **moss** observations.')
    await expect(saveCurrentSettings({ importMaxBytes: -1 })).rejects.toThrow()
    expect((await effectiveSettings(root)).attachmentFolder).toBe('meadow/media')
  })

  it('does not rewrite derived snapshots on unchanged reads', async () => {
    await effectiveSettings(root)
    const file = configurationPath(root, 'state/settings.last-valid.json')
    const before = await fs.stat(file)
    await effectiveSettings(root)
    expect((await fs.stat(file)).mtimeMs).toBe(before.mtimeMs)
  })

  it('uses the selected personality and preserves legacy prose and routing migration', async () => {
    await ensureScaffold(root)
    await savePersonality(root, { id: 'naturalist', configurationRevision: 0, name: 'Naturalist', isDefault: false, instructions: 'Describe tree species.', routing: { ...DEFAULT_ROUTING, auto: false } })
    await saveCurrentSettings({ defaultProfileId: 'naturalist' })
    expect(await readConfig(root)).toMatchObject({ instructions: 'Describe tree species.', routing: { auto: false } })
    const file = configurationPath(root, 'personalities/naturalist.md')
    await fs.writeFile(file, '---\nid: wrong\n---\n')
    expect((await readPersonality(root, 'naturalist'))?.instructions).toBe('Describe tree species.')
  })

  it('applies every extra Markdown note in instructions/ to every conversation and manages them from Settings', async () => {
    await ensureScaffold(root)
    await saveNote('instructions/Fern care.md', formatMarkdown({ includes: [] }, '# Fern care\n\nWater ferns weekly.'))
    await saveNote('instructions/custom tools.md', formatMarkdown({ includes: [] }, '# Linked tools\n\nLinked elsewhere.'))
    await saveNote('instructions/notes.txt', 'Not Markdown')
    await saveCurrentSettings({ instructions: { ...(await readSettingsDocument(root)).values.instructions, tools: noteReference('.valley/plugins/data/nausicaa.assistant/instructions/custom tools.md') } })
    const scope = { conversationId: 'chat-1', mode: 'execute' as const, context: 'REALM' as const }
    const bundle = await compileInstructions(root, scope)
    expect(bundle.text).toContain('Water ferns weekly.')
    expect(bundle.text.match(/Linked elsewhere\./g)).toHaveLength(1)
    expect(bundle.sources.map(source => source.path)).toContain('.valley/plugins/data/nausicaa.assistant/instructions/Fern care.md')
    const handlers = configurationHandlers(root)
    const listed = async () => ((await handlers['configuration.status']({ scope: 'instructions' })) as { notes: Array<{ id: string; path: string }> }).notes.filter(note => note.id.startsWith('extra:'))
    expect(await listed()).toEqual([{ id: 'extra:Fern care.md', group: 'instructions', path: '.valley/plugins/data/nausicaa.assistant/instructions/Fern care.md' }])
    expect(await handlers['configuration.instruction.create']({ name: 'Moss / survey' })).toEqual({ id: 'extra:Moss survey.md' })
    await expect(handlers['configuration.instruction.create']({ name: 'Moss survey' })).rejects.toThrow('already exists')
    await expect(handlers['configuration.instruction.create']({ name: 'global' })).rejects.toThrow('built-in')
    const draft = await handlers['configuration.note']({ scope: 'instructions', noteId: 'extra:Moss survey.md' }) as { revision: number }
    await handlers['configuration.note.set']({ scope: 'instructions', noteId: 'extra:Moss survey.md', body: '# Moss survey\n\nCount moss patches.', includes: [], expectedRevision: draft.revision })
    expect((await compileInstructions(root, scope)).text).toContain('Count moss patches.')
    await handlers['configuration.instruction.remove']({ noteId: 'extra:Moss survey.md' })
    await expect(fs.access(configurationPath(root, 'instructions/Moss survey.md'))).rejects.toThrow()
    expect((await compileInstructions(root, scope)).text).not.toContain('Count moss patches.')
    await expect(handlers['configuration.instruction.remove']({ noteId: 'extra:global.md' })).rejects.toThrow('unavailable')
    expect(await fs.readFile(configurationPath(root, 'instructions/global.md'), 'utf8')).toContain('# Assistant')
  })

  it('keeps a chat\'s settings in chat.json and its own instructions in an instructions.md that exists only while used', async () => {
    await ensureScaffold(root)
    const original = thread({ profileId: 'profile-a', reasoningEffort: 'high' })
    await saveChat(root, original)
    const dir = configurationPath(root, `chats/${original.id}`)
    expect((await fs.readdir(dir)).sort()).toEqual(['chat.json', 'events.jsonl'])
    const saved = JSON.parse(await fs.readFile(join(dir, 'chat.json'), 'utf8'))
    expect(saved).toMatchObject({ profileId: 'profile-a', reasoningEffort: 'high', configurationRevision: 1 })
    const current = (await readChat(root, original.id))!
    expect(current).toMatchObject({ profileId: 'profile-a', reasoningEffort: 'high', configurationRevision: 1, instructionsPath: '.valley/plugins/data/nausicaa.assistant/chats/chat-1/instructions.md' })
    // A settings change needs the revision that was read and raises it; a stale one is refused.
    await expect(saveChat(root, { ...current, profileId: 'profile-b', configurationRevision: 0 })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
    await saveChat(root, { ...current, profileId: 'profile-b' })
    expect(await readChat(root, original.id)).toMatchObject({ profileId: 'profile-b', configurationRevision: 2 })
    // The Conversation tab writes the chat's own instructions; only then does instructions.md exist and apply.
    const handlers = configurationHandlers(root), target = { scope: 'conversation', id: original.id, noteId: 'conversation' }
    const scope = { conversationId: original.id, mode: 'execute' as const, context: 'REALM' as const, conversationInstruction: current.instructionsPath }
    const empty = await handlers['configuration.note'](target) as { revision: number; body: string }
    expect(empty.body).toBe('')
    expect((await compileInstructions(root, scope)).sources.map(source => source.path)).not.toContain(current.instructionsPath)
    const written = await handlers['configuration.note.set']({ ...target, body: 'Use concise answers.', includes: [], expectedRevision: empty.revision }) as { revision: number }
    expect((await fs.readdir(dir)).sort()).toEqual(['chat.json', 'events.jsonl', 'instructions.md'])
    expect((await compileInstructions(root, scope)).text).toContain('Use concise answers.')
    // An invalid edit keeps the last valid copy of that note; no copy is kept beside the chat.
    await fs.writeFile(join(dir, 'instructions.md'), '---\nincludes: [\n---\nBroken')
    expect(await compileInstructions(root, scope)).toMatchObject({ retained: true, text: expect.stringContaining('Use concise answers.') })
    await fs.writeFile(join(dir, 'instructions.md'), formatMarkdown({ includes: [] }, 'Use concise answers.'))
    const again = await handlers['configuration.note'](target) as { revision: number }
    expect(again.revision).toBeGreaterThanOrEqual(written.revision)
    await handlers['configuration.note.set']({ ...target, body: '', includes: [], expectedRevision: again.revision })
    expect((await fs.readdir(dir)).sort()).toEqual(['chat.json', 'events.jsonl'])
    expect((await compileInstructions(root, scope)).text).not.toContain('Use concise answers.')
  })

  it('keeps credentials and revoked Guard policies out of retained channel behavior', async () => {
    const config = { telegram: { type: 'telegram', name: 'Bot', allowFrom: [], enabled: false, guard: { defaultWrite: 'allow' } } }
    await writeChannelConfigurations(root, config, channelConfigurationRevisions(await readChannelConfigurations(root, {})))
    expect(await readChannelConfigurations(root, {})).toMatchObject(config)
    await saveNote('channels/policies.json', '{}')
    await saveNote('channels/telegram/channel.md', '---\nenabled: wrong\n---\n')
    const result = await readChannelConfigurations(root, {})
    expect(result).toMatchObject({ telegram: { name: 'Bot' } })
    expect((result as typeof config).telegram.guard).toBeUndefined()
    await expect(writeChannelConfigurations(root, { x: { ...config.telegram, token: 'secret' } }, channelConfigurationRevisions(result))).rejects.toThrow()
  })

  it('runs no connection whose file with the Guard layers is gone, not from the last valid copy either', async () => {
    const config = { bot: { type: 'telegram', name: 'Bot', allowFrom: ['1'], enabled: true, guard: { defaultWrite: 'deny' } } }
    await writeChannelConfigurations(root, config, channelConfigurationRevisions(await readChannelConfigurations(root, {})))
    const read = await readChannelConfigurations(root, {})
    expect(read).toEqual(config)
    const layers = configurationPath(root, 'channels/policies.json'), saved = await fs.readFile(layers, 'utf8')
    for (const lose of [() => fs.rm(layers), () => fs.writeFile(layers, '')]) {
      await lose()
      await expect(readChannelConfigurations(root, {})).rejects.toThrow('Guard layers of the connections are missing')
      await expect(readChannelConfigurations(root, {}, backendApi())).rejects.toThrow('Guard layers of the connections are missing')
      expect(configurationDiagnostics()).toContainEqual(expect.objectContaining({ retained: false, message: expect.stringContaining('policies.json') }))
      // A save would make the loss permanent.
      await expect(writeChannelConfigurations(root, config, channelConfigurationRevisions(read))).rejects.toThrow('Guard layers of the connections are missing')
    }
    // The list cannot be read either: no copy without layers takes its place.
    const index = await fs.readFile(configurationPath(root, 'channels/index.md'), 'utf8')
    await saveNote('channels/index.md', '---\nconnections: [\n---\n')
    await expect(readChannelConfigurations(root, {})).rejects.toThrow()
    await saveNote('channels/index.md', index)
    await fs.writeFile(layers, saved)
    expect(await readChannelConfigurations(root, {})).toEqual(config)
  })

  it('keeps the Guard layers of a connection taken out of the list by hand, and drops those of one that is removed', async () => {
    const connection = (name: string) => ({ type: 'telegram', name, allowFrom: ['1'], enabled: true })
    const bot = { ...connection('Bot'), guard: { defaultWrite: 'deny' } }, other = connection('Other')
    const save = async (record: Record<string, object>) => writeChannelConfigurations(root, record, channelConfigurationRevisions(await readChannelConfigurations(root, {})))
    const list = (...connections: string[]) => saveNote('channels/index.md', formatMarkdown({ connections }, '# Connections'))
    await save({ bot, other })
    await list('other')
    await save({ other: { ...other, name: 'Renamed' } })
    await list('other', 'bot')
    expect(await readChannelConfigurations(root, {})).toEqual({ bot, other: { ...other, name: 'Renamed' } })
    // Removed here, its layers go with it.
    await save({ other })
    expect(JSON.parse(await fs.readFile(configurationPath(root, 'channels/policies.json'), 'utf8'))).toEqual({})
  })

  it('reads custom command text directly from Markdown edits', async () => {
    await saveCommands(root, [{ name: 'review', prompt: 'First prompt' }], (await readCommandsSnapshot(root)).configurationRevisions)
    await saveNote('commands/review.md', formatMarkdown({ name: 'review', includes: [] }, 'Updated Markdown prompt'))
    expect(await readCommands(root)).toEqual([{ name: 'review', prompt: 'Updated Markdown prompt' }])
    await ensureScaffold(root)
    await saveNote('commands/review.md', formatMarkdown({ name: 'review', includes: ['../instructions/external.md'] }, 'Updated Markdown prompt'))
    expect((await readCommands(root))[0].prompt).toContain('Work outside the realm')
    await saveCommands(root, [{ name: 'review', prompt: 'Review again' }], (await readCommandsSnapshot(root)).configurationRevisions)
    expect(await fs.readFile(configurationPath(root, 'commands/review.md'), 'utf8')).toContain('../instructions/external.md')
  })
})

describe('bounded explicit instruction graphs', () => {
  it('follows explicit includes once and leaves ordinary links as references', async () => {
    const read = vi.fn(async (path: string) => path === 'root.md' ? formatMarkdown({ includes: ['[[child]]', 'child.md'] }, 'See [[not-an-instruction]].') : 'Linked behavior')
    const bundle = await compileInstructionRoots(['root.md'], read)
    expect(bundle.sources.map(source => source.path)).toEqual(['root.md', 'child.md'])
    expect(read).toHaveBeenCalledTimes(2)
    expect(bundle.bytes).toBe(utf8Size(bundle.text))
  })

  it('enforces the exact UTF-8 byte boundary rather than character count', async () => {
    const overhead = utf8Size('## Instruction source: root.md\n\n')
    const body = 'ä'.repeat((INSTRUCTION_LIMIT - overhead) / 2)
    const bundle = await compileInstructionRoots(['root.md'], async () => body)
    expect(bundle.bytes).toBe(INSTRUCTION_LIMIT)
    expect((await compileInstructionRoots(['root.md'], async () => `${body.slice(0, -1)}x`)).bytes).toBe(8191)
    await expect(compileInstructionRoots(['root.md'], async () => `${body}x`)).rejects.toThrow('8192')
  })

  it('rejects cycles, traversal, duplicate YAML keys, aliases and unknown settings', async () => {
    await expect(compileInstructionRoots(['a.md'], async path => formatMarkdown({ includes: [path === 'a.md' ? 'b.md' : 'a.md'] }, 'body'))).rejects.toThrow('cycle')
    expect(() => noteReference('../outside.md')).toThrow()
    expect(() => noteReference('.valley/plugins/data/other/secret.md')).toThrow()
    expect(() => parseMarkdown('---\nx: 1\nx: 2\n---\n', z.object({ x: z.number() }))).toThrow()
    expect(() => parseMarkdown('---\nx: &x [1]\ny: *x\n---\n', z.object({}).passthrough())).toThrow()
  })

  it('retains only the same validated instruction scope and does not bypass current Guard', async () => {
    await ensureScaffold(root)
    Object.assign(backendApi(), { storage: { ...backendApi().storage, open: vi.fn(async () => ({ handle: 'external-instruction' })), close: vi.fn(async () => {}), stat: vi.fn(async () => ({ kind: 'file', size: 25 })), readBytes: vi.fn(async () => ({ base64: btoa('Describe forest habitats.'), done: true })) } })
    const scope = { conversationId: 'scope-a', mode: 'execute' as const, context: 'REALM' as const, projectInstruction: 'Notes/behavior.md' }
    const first = await compileInstructions(root, scope)
    expect(first.bytes).toBeLessThanOrEqual(INSTRUCTION_LIMIT)
    const complete = await compileInstructions(root, { conversationId: 'complete', mode: 'plan', context: 'MIXED', source: 'whatsapp' })
    expect(complete.bytes).toBeLessThanOrEqual(INSTRUCTION_LIMIT)
    await saveNote('instructions/global.md', 'large'.repeat(3000))
    expect(await compileInstructions(root, scope)).toMatchObject({ hash: first.hash, retained: true })
    // Another scope recompiles from the same notes' last valid copies; a note never compiled before has none.
    expect(await compileInstructions(root, { ...scope, conversationId: 'scope-b' })).toMatchObject({ hash: first.hash, retained: true })
    await saveNote('instructions/Never compiled.md', 'large'.repeat(3000))
    await expect(compileInstructions(root, { ...scope, conversationId: 'scope-c' })).rejects.toThrow('8192')
    await fs.rm(configurationPath(root, 'instructions/Never compiled.md'))
    vi.spyOn(backendApi().policy, 'checkFile').mockRejectedValue(new Error('revoked'))
    await expect(compileInstructions(root, scope)).rejects.toThrow('revoked')
  })

  it('reads owned instruction metadata through its storage scope while preserving realm restrictions', async () => {
    await ensureScaffold(root)
    const guard = vi.spyOn(backendApi().policy, 'checkFile').mockRejectedValue(new Error('Blocked by Guards'))
    const scope = { conversationId: 'owned-instructions', mode: 'execute' as const, context: 'REALM' as const }
    const first = await compileInstructions(root, scope)
    expect(first.sources.some(source => source.path.endsWith('/instructions/global.md'))).toBe(true)
    expect(guard).not.toHaveBeenCalled()
    await saveNote('instructions/global.md', 'large'.repeat(3000))
    expect(await compileInstructions(root, scope)).toMatchObject({ hash: first.hash, retained: true })
    expect(guard).not.toHaveBeenCalled()
    await expect(readInstructionNote(root, 'Notes/private.md')).rejects.toThrow('Blocked by Guards')
    expect(guard).toHaveBeenCalledWith('Notes/private.md', 'read')
    await expect(readInstructionNote(root, '.valley/private.md')).rejects.toThrow('another plugin')
    await expect(readInstructionNote(root, '.valley/plugins/data/nausicaa.assistant/../other/private.md')).rejects.toThrow('another plugin')
  })
})

describe('automatic conversation naming', () => {
  it.each(['telegram', 'whatsapp'] as const)('preserves %s identity, timestamp and manual names through background races', async source => {
    const original = thread({ source, channelId: source, chatRef: '123', channelName: 'Bot', title: 'Bot · Person' })
    await saveChat(root, original)
    expect(await applyGeneratedTitle(root, original.id, 'Forest habitats', { title: original.title, revision: 0 })).toBe(true)
    expect(await readChat(root, original.id)).toMatchObject({ title: 'Forest habitats', titleOrigin: 'generated', channelIdentity: 'Bot · Person', updatedAt: 2 })
    await renameChat(root, original.id, 'My name')
    expect(await applyGeneratedTitle(root, original.id, 'Late title', { title: 'Forest habitats', revision: 1 })).toBe(false)
    await saveChat(root, original)
    expect(await readChat(root, original.id)).toMatchObject({ title: 'My name', titleOrigin: 'manual', updatedAt: 2 })
  })

  it('sends the title request in the shape core AI accepts, with the conversation model the turn used', async () => {
    const complete = vi.fn(async (_request: unknown) => ({ text: 'Fern survey plots' }))
    Object.assign(backendApi().ai, { complete })
    await saveChat(root, thread({ messages: [{ role: 'user', content: 'Count the ferns in every plot' }] }))
    // A route result carries its reason; core's strict request schema refuses that key (the title was never requested before).
    const routed = { provider: 'anthropic', connectionId: 'anthropic', model: 'claude-haiku-4-5', reason: 'auto · fast (complexity 1)' }
    expect(await generateChatName(root, 'chat-1', routed)).toBe(true)
    const sent = complete.mock.calls[0][0] as Record<string, unknown>
    expect(coreRefusal(sent)).toEqual([])
    expect(sent).toMatchObject({ provider: 'anthropic', connectionId: 'anthropic', model: 'claude-haiku-4-5', operation: 'assistant.chat-name', conversationId: 'chat-1', maxTokens: 512 })
    expect((await readChat(root, 'chat-1'))?.title).toBe('Fern survey plots')
  })

  it('counts what a title used, and asks for none while the budget holds', async () => {
    const complete = vi.fn(async () => ({ text: 'Fern survey plots', inputTokens: 90, outputTokens: 6 }))
    Object.assign(backendApi().ai, { complete })
    chatStore().cache.usage.clear()
    const before = (await readAssistantUsageSummary(chatStore())).month
    await saveChat(root, thread({ messages: [{ role: 'user', content: 'Count the ferns in every plot' }] }))
    const model = { provider: 'anthropic', model: 'claude-haiku-4-5' }
    expect(await generateChatName(root, 'chat-1', model)).toBe(true)
    const { month } = await readAssistantUsageSummary(chatStore())
    expect([month.calls - before.calls, month.inputTokens - before.inputTokens, month.outputTokens - before.outputTokens]).toEqual([1, 90, 6])
    await writeAssistantBudget(chatStore(), { monthlyTokens: 50, behavior: 'pause' })
    await saveChat(root, thread({ id: 'chat-2', messages: [{ role: 'user', content: 'Count the mosses in every plot' }] }))
    expect(await generateChatName(root, 'chat-2', model)).toBe(false)
    expect(complete).toHaveBeenCalledOnce()
    expect((await readChat(root, 'chat-2'))?.title).toBe('New chat')
    await writeAssistantBudget(chatStore(), { monthlyTokens: undefined, behavior: 'warn' })
  })

  it('keeps titles to four words and 40 characters', () => {
    expect(normalizeGeneratedTitle('Fern survey plot counts')).toBe('Fern survey plot counts')
    expect(normalizeGeneratedTitle('Counting all the ferns today')).toBeNull()
    expect(normalizeGeneratedTitle('Überprüfung der Farnflächen in Zürich')).toBeNull()
    expect(normalizeGeneratedTitle('Farnflächen in Zürich')).toBe('Farnflächen in Zürich')
    expect(normalizeGeneratedTitle('Grünflächen-Überprüfung')).toBe('Grünflächen-Überprüfung')
    expect(normalizeGeneratedTitle('x'.repeat(41))).toBeNull()
  })

  it('names meaningful transcribed content while preserving all unknown-origin legacy names', async () => {
    const complete = vi.fn(async () => ({ text: '  “Forest review”  ' }))
    Object.assign(backendApi().ai, { complete })
    await saveChat(root, thread({ messages: [{ role: 'user', content: 'Explain forests from this voice transcript.' }] }))
    expect(await generateChatName(root, 'chat-1', { provider: 'openai', model: 'test' })).toBe(true)
    expect((await readChat(root, 'chat-1'))?.title).toBe('Forest review')
    await saveChat(root, thread({ id: 'legacy', title: 'Existing chosen title', titleOrigin: undefined }))
    expect(await generateChatName(root, 'legacy', { provider: 'openai', model: 'test' })).toBe(false)
    expect(complete).toHaveBeenCalledTimes(1)
    expect(meaningfulNamingContent(thread({ messages: [{ role: 'user', content: '[sticker]' }] }))).toBeNull()
    expect(normalizeGeneratedTitle('A\nB')).toBeNull()
  })
})
