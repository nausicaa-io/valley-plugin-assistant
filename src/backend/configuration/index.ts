import { z } from 'zod'
import { ensureScaffold, readCommands } from '../store'
import { readChat, saveChat } from '../threads'
import { chatSettingsOf } from '../persistence/chatStore'
import { CHANNEL_INDEX, channelConfigurationNote } from './channels'
import { projectConfigurationNote, projectSchema, readProject } from './conversations'
import { configurationPath, contentHash, formatMarkdown, noteReference, parseMarkdown, readInstructionDocument, writeInstructionDocument, readInstructionNote, relativeAssistantNote } from './markdown'
import { configurationDiagnostics, effectiveSettings, readSettingsDocument, saveInstructionLink, saveSettings } from './settings'
import { includesSchema, conversationSettingsSchema } from './schemas'
import { compileInstructionRoots, dropInInstructionNotes, isBuiltInInstructionNote } from './instructions'
import { runExclusive } from '../fileQueue'
import { backendApi } from '../runtime'
import { readDocument, writeDocument, type ConfigurationApi } from './documents'

export interface ConfigurationNote { id: string; group: 'instructions' | 'files'; path: string; key?: string }
export interface ConfigurationStatus { settingsRevision?: number; notes: ConfigurationNote[]; diagnostics: ReturnType<typeof configurationDiagnostics> }
const target = z.object({ scope: z.enum(['settings', 'instructions', 'chat', 'channel', 'conversation', 'project']).default('settings'), id: z.string().max(256).optional() }).strict()
const noteTarget = target.extend({ noteId: z.string().max(512) })
const instructionMetadata = z.object({ includes: includesSchema }).passthrough()
export interface ConfigurationDraft { revision: number; settingsRevision?: number; path: string; body: string; includes: string[]; hash: string }

export async function configurationStatus(root: string, input: unknown = {}, api: ConfigurationApi = backendApi()): Promise<ConfigurationStatus> {
  const request = target.parse(input)
  await ensureScaffold(root, api)
  const settings = await effectiveSettings(root, api)
  let notes: ConfigurationNote[] = []
  if (request.scope === 'conversation') {
    const thread = request.id ? await readChat(root, request.id, api) : null
    if (!thread?.instructionsPath) throw new Error('Conversation configuration is unavailable')
    notes = [{ id: 'conversation', group: 'instructions', path: thread.instructionsPath }]
  } else if (request.scope === 'project') {
    if (!request.id) throw new Error('Project identity is required')
    const project = await readProject(root, request.id, api)
    if (!project || project.deleting) throw new Error('Project is unavailable')
    notes = [{ id: 'project', group: 'instructions', path: relativeAssistantNote(projectConfigurationNote(request.id)) }]
  } else if (request.scope === 'channel') {
    if (!request.id) throw new Error('Connection identity is required')
    notes = [{ id: 'channel', group: 'instructions', path: relativeAssistantNote(channelConfigurationNote(request.id)) }]
  } else {
    await readCommands(root, api)
    notes = request.scope === 'instructions' ? [
      ...Object.entries(settings.instructions).map(([key, value]) => ({ id: key, group: 'instructions' as const, key, path: noteReference(value) })),
      ...(await dropInInstructionNotes(root, settings, api)).map(path => ({ id: `extra:${path.slice(path.lastIndexOf('/') + 1)}`, group: 'instructions' as const, path }))
    ] : request.scope === 'chat' ? [
      { id: 'defaults', group: 'files', path: relativeAssistantNote('settings.md') },
      { id: 'chatNaming', group: 'instructions', key: 'chatNaming', path: noteReference(settings.instructions.chatNaming) },
    ] : [
      { id: 'commands', group: 'files', path: relativeAssistantNote('commands.md') },
      ...Object.entries(settings.instructions).filter(([key]) => key !== 'chatNaming').map(([key, value]) => ({ id: key, group: 'instructions' as const, key, path: noteReference(value) })),
    ]
  }
  return { notes, diagnostics: configurationDiagnostics(), settingsRevision: await readSettingsDocument(root, api).then(value => value.revision).catch(() => undefined) }
}

async function configurationNote(root: string, input: z.infer<typeof noteTarget>, api: ConfigurationApi) {
  const status = await configurationStatus(root, { scope: input.scope, id: input.id }, api)
  const note = status.notes.find(note => note.id === input.noteId && note.group === 'instructions')
  if (!note) throw new Error('Instruction note is unavailable')
  const document = await readInstructionDocument(root, note.path, api)
  const parsed = parseMarkdown(document.content, instructionMetadata, note.path)
  return { note, parsed, draft: { revision: document.revision, settingsRevision: status.settingsRevision, path: note.path, body: parsed.body, includes: parsed.metadata.includes, hash: contentHash(document.content) } }
}

export function configurationHandlers(root: string, api: ConfigurationApi = backendApi()): Record<string, (input: unknown) => Promise<unknown>> {
  // A chat's settings are fields of its `chat.json` (revision `configurationRevision`); its `includes` belong to its
  // optional `instructions.md`.
  const conversationValues = async (id: string) => {
    const thread = await readChat(root, id, api)
    if (!thread?.instructionsPath) throw new Error('Conversation configuration is unavailable')
    const document = await readInstructionDocument(root, thread.instructionsPath, api)
    const includes = document.content ? parseMarkdown(document.content, instructionMetadata, thread.instructionsPath).metadata.includes : []
    return { thread, document, values: conversationSettingsSchema.parse({ ...chatSettingsOf(thread), model: thread.model ?? null, includes }) }
  }
  const projectDocument = async (id: string) => {
    const file = configurationPath(root, projectConfigurationNote(id)), document = await readDocument(file, api)
    if (!document.content) throw new Error('Project is unavailable')
    const note = parseMarkdown(document.content, projectSchema, file)
    if (note.metadata.deleting) throw new Error('Project is unavailable')
    if (note.metadata.id !== id) throw new Error('Project identity cannot change')
    return { file, document, note }
  }
  return {
    'configuration.settings': () => readSettingsDocument(root, api),
    'configuration.set': async input => { const patch = z.object({ key: z.string().max(128), value: z.unknown(), expectedRevision: z.number().int().nonnegative() }).strict().parse(input); await saveSettings(root, { [patch.key]: patch.value }, patch.expectedRevision, api); return readSettingsDocument(root, api) },
    'configuration.status': input => configurationStatus(root, input ?? {}, api),
    'configuration.note': async input => (await configurationNote(root, noteTarget.parse(input), api)).draft,
    'configuration.note.set': async input => {
      const value = noteTarget.extend({ body: z.string().max(65536), includes: includesSchema, expectedRevision: z.number().int().nonnegative() }).strict().parse(input)
      const selection = noteTarget.parse({ scope: value.scope, id: value.id, noteId: value.noteId })
      const initial = await configurationNote(root, selection, api)
      const lock = value.scope === 'channel' ? configurationPath(root, CHANNEL_INDEX) : `${root}/${initial.note.path}`
      return runExclusive(lock, async () => {
        const note = initial.note, current = await readInstructionDocument(root, note.path, api)
        const parsed = parseMarkdown(current.content, instructionMetadata, note.path)
        if (current.revision !== value.expectedRevision) throw Object.assign(new Error('Instructions changed. Reload them before saving your edits.'), { code: 'REVISION_CONFLICT', outcome: 'not-applied', currentRevision: current.revision })
        const source = formatMarkdown({ ...parsed.metadata, includes: value.includes }, value.body)
        await compileInstructionRoots([note.path], path => path === note.path ? Promise.resolve(source) : readInstructionNote(root, path, api))
        // A chat's own note exists only while it says something: emptied, it is removed.
        const saved = value.scope === 'conversation' && !value.body.trim() && !value.includes.length
          ? await writeDocument(`${root}/${note.path}`, null, value.expectedRevision, api)
          : await writeInstructionDocument(root, note.path, source, value.expectedRevision, api)
        api.rpc.emit('configuration.changed', { path: note.path })
        return { revision: saved.revision, settingsRevision: initial.draft.settingsRevision, path: note.path, body: value.body.trim(), includes: value.includes, hash: contentHash(source) } satisfies ConfigurationDraft
      })
    },
    'configuration.link': async input => {
      const value = z.object({ key: z.enum(['global', 'realm', 'external', 'tools', 'plan', 'telegram', 'whatsapp', 'chatNaming']), path: z.string().max(4096), expectedRevision: z.number().int().nonnegative() }).strict().parse(input)
      await saveInstructionLink(root, value.key, value.path, value.expectedRevision, api)
      return configurationStatus(root, {}, api)
    },
    'configuration.instruction.create': async input => {
      const { name } = z.object({ name: z.string().trim().min(1).max(80) }).strict().parse(input)
      const title = name.replace(/[\u0000-\u001f\u007f\\/:*?"<>|#[\]]/g, ' ').replace(/^[.\s]+/, '').replace(/\.md$/i, '').replace(/\s+/g, ' ').trim()
      if (!title) throw new Error('Choose a name for the instruction note')
      const fileName = `${title}.md`, file = configurationPath(root, `instructions/${fileName}`)
      if (isBuiltInInstructionNote(fileName)) throw new Error('This name belongs to a built-in instruction note')
      return runExclusive(file, async () => {
        const current = await readDocument(file, api)
        if (current.content) throw new Error('An instruction note with this name already exists')
        await writeDocument(file, formatMarkdown({ includes: [] }, `# ${title}\n`), current.revision, api)
        api.rpc.emit('configuration.changed', { path: relativeAssistantNote(`instructions/${fileName}`) })
        return { id: `extra:${fileName}` }
      })
    },
    'configuration.instruction.remove': async input => {
      const { noteId } = z.object({ noteId: z.string().startsWith('extra:').max(512) }).strict().parse(input)
      const note = (await configurationStatus(root, { scope: 'instructions' }, api)).notes.find(note => note.id === noteId)
      if (!note) throw new Error('Instruction note is unavailable')
      const { rm } = await import('../filesystem')
      await rm(`${root}/${note.path}`, undefined, api)
      api.rpc.emit('configuration.changed', { path: note.path })
      return { removed: note.path }
    },
    'configuration.validateNote': async input => { const value = z.object({ path: z.string().max(4096) }).strict().parse(input); await readInstructionNote(root, value.path, api); return { path: noteReference(value.path) } },
    'configuration.conversation': async input => {
      const value = z.object({ id: z.string().min(1).max(256) }).strict().parse(input), current = await conversationValues(value.id)
      return { revision: current.thread.configurationRevision ?? 0, values: current.values }
    },
    'configuration.conversation.set': async input => {
      const value = z.object({ id: z.string().min(1).max(256), expectedRevision: z.number().int().nonnegative(), patch: conversationSettingsSchema.partial().strict() }).strict().parse(input)
      const current = await conversationValues(value.id), { includes, schemaVersion: _version, ...settings } = conversationSettingsSchema.parse({ ...current.values, ...value.patch })
      const saved = await saveChat(root, { ...current.thread, ...settings, model: settings.model ?? null, configurationRevision: value.expectedRevision }, api)
      if (JSON.stringify(includes) !== JSON.stringify(current.values.includes)) {
        const path = current.thread.instructionsPath!, body = current.document.content ? parseMarkdown(current.document.content, instructionMetadata, path).body : ''
        await (body || includes.length ? writeInstructionDocument(root, path, formatMarkdown({ includes }, body), current.document.revision, api) : writeDocument(`${root}/${path}`, null, current.document.revision, api))
      }
      api.rpc.emit('configuration.changed', { path: current.thread.instructionsPath })
      return { revision: saved.configurationRevision ?? 0, values: (await conversationValues(value.id)).values }
    },
    'configuration.project': async input => {
      const value = z.object({ id: z.string().uuid() }).strict().parse(input), current = await projectDocument(value.id)
      return { revision: current.document.revision, values: { name: current.note.metadata.name, instructions: current.note.body, includes: current.note.metadata.includes } }
    },
    'configuration.project.set': async input => {
      const value = z.object({ id: z.string().uuid(), expectedRevision: z.number().int().nonnegative(), patch: z.object({ name: z.string().trim().min(1).max(256).optional(), instructions: z.string().max(65536).optional(), includes: includesSchema.optional() }).strict() }).strict().parse(input)
      const current = await projectDocument(value.id), values = { name: value.patch.name ?? current.note.metadata.name, instructions: value.patch.instructions ?? current.note.body, includes: value.patch.includes ?? current.note.metadata.includes }
      const saved = await writeDocument(current.file, formatMarkdown({ ...current.note.metadata, name: values.name, includes: values.includes, updatedAt: Date.now() }, values.instructions), value.expectedRevision, api)
      api.rpc.emit('configuration.changed', { path: relativeAssistantNote(projectConfigurationNote(value.id)) })
      return { revision: saved.revision, values }
    },
  }
}

export { compileInstructions } from './instructions'
export { effectiveSettings } from './settings'
