import { z } from 'zod'
import type { AiChatThread, AssistantProject } from '../../types'
import { runExclusive } from '../fileQueue'
import { conversationSettingsSchema, includesSchema } from './schemas'
import { configurationPath, contentHash, formatMarkdown, parseMarkdown } from './markdown'

import { validatedNote } from './snapshots'
import { backendApi } from '../runtime'
import { readDocument, requireRevision, writeDocument, type ConfigurationApi } from './documents'

const keys = ['model', 'reasoningEffort', 'profileId', 'attachmentParser', 'commands'] as const
const selection = (thread: Partial<AiChatThread>) => Object.fromEntries(keys.filter(key => thread[key] !== undefined && !(key === 'model' && thread[key] === null)).map(key => [key, thread[key]]))
export async function conversationConfiguration(root: string, directory: string, legacy: Partial<AiChatThread>, write?: Partial<AiChatThread>, expectedRevision?: number, api: ConfigurationApi = backendApi()) {
  const file = `${directory}/settings.md`
  return runExclusive(file, async () => {
    let document = await readDocument(file, api), source = document.content
    const creating = !source
    if (!source) {
      source = formatMarkdown(conversationSettingsSchema.parse(selection(write ?? legacy)), '# Conversation instructions\n\nAdd instructions for this conversation here, or use includes to link a Markdown note. Model, personality, parser and custom commands are configured in frontmatter. Chat identity, history and approval state are managed separately.')
      if (!write) {
        const note = parseMarkdown(source, conversationSettingsSchema, file)
        const settings = Object.fromEntries(keys.map(key => [key, note.metadata[key]])) as Pick<AiChatThread, typeof keys[number]>
        return { settings, revision: document.revision, hash: contentHash(source), instructionsPath: file.slice(root.length + 1), body: note.body }
      }
      if (JSON.stringify(selection(write)) !== JSON.stringify(selection(legacy))) requireRevision(expectedRevision)
      if (expectedRevision !== undefined && expectedRevision !== document.revision) throw Object.assign(new Error('Conversation settings changed; reload the Markdown note before updating them'), { code: 'REVISION_CONFLICT', outcome: 'not-applied', currentRevision: document.revision })
      await writeDocument(file, source, document.revision, api)
      document = await readDocument(file, api)
    }
    let note = await validatedNote(root, file, source, conversationSettingsSchema, undefined, api)
    if (!creating && write && JSON.stringify(selection(write)) !== JSON.stringify(selection(legacy))) {
      if (note.retained) throw new Error('Repair invalid conversation settings before updating them')
      requireRevision(expectedRevision)
      if (expectedRevision !== document.revision) throw Object.assign(new Error('Conversation settings changed; reload the Markdown note before updating them'), { code: 'REVISION_CONFLICT', outcome: 'not-applied', currentRevision: document.revision })
      note = { ...note, metadata: conversationSettingsSchema.parse({ ...selection(write), includes: note.metadata.includes }) }
      source = formatMarkdown(note.metadata, note.body)
      const saved = await writeDocument(file, source, expectedRevision, api)
      document = { content: source, revision: saved.revision }
      note = await validatedNote(root, file, source, conversationSettingsSchema, undefined, api)
    }
    const settings = Object.fromEntries(keys.map(key => [key, note.metadata[key]])) as Pick<AiChatThread, typeof keys[number]>
    return { settings, revision: document.revision, hash: contentHash(note.source), instructionsPath: file.slice(root.length + 1), body: note.body }
  })
}

// A project is one note, `projects/<id>.md`: identity, source-folder grant ids and timestamps in the frontmatter, the
// shared instructions in the body. Grants themselves stay in core.
export const projectSchema = z.object({ id: z.string().uuid(), name: z.string().trim().min(1).max(256), folders: z.array(z.string().uuid()).max(64).default([]), createdAt: z.number().int().nonnegative(), updatedAt: z.number().int().nonnegative(), deleting: z.boolean().optional(), includes: includesSchema }).strict()
export function projectConfigurationNote(id: string): string {
  z.string().uuid().parse(id)
  return `projects/${id}.md`
}
const projectOf = (metadata: z.infer<typeof projectSchema>, body: string, revision: number): AssistantProject => ({ id: metadata.id, name: metadata.name, folders: metadata.folders, createdAt: metadata.createdAt, updatedAt: metadata.updatedAt, ...(metadata.deleting ? { deleting: true } : {}), instructions: body, configurationRevision: revision })

/** The project note, or null when there is none. */
export async function readProject(root: string, id: string, api: ConfigurationApi = backendApi()): Promise<AssistantProject | null> {
  if (!z.string().uuid().safeParse(id).success) return null
  const file = configurationPath(root, projectConfigurationNote(id))
  const document = await readDocument(file, api)
  if (!document.content) return null
  const note = await validatedNote(root, file, document.content, projectSchema, metadata => { if (metadata.id !== id) throw new Error('Project note identity cannot change') }, api)
  return projectOf(note.metadata, note.body, document.revision)
}

/** Writes the project note. A changed name or instructions need the revision that was read; other fields are bookkeeping. */
export async function writeProject(root: string, project: AssistantProject, patch?: { name?: string; instructions?: string }, expectedRevision?: number, api: ConfigurationApi = backendApi()): Promise<AssistantProject> {
  const file = configurationPath(root, projectConfigurationNote(project.id))
  return runExclusive(file, async () => {
    const document = await readDocument(file, api)
    if (patch) {
      requireRevision(expectedRevision)
      if (expectedRevision !== document.revision) throw Object.assign(new Error('Project configuration changed; reload before saving'), { code: 'REVISION_CONFLICT', outcome: 'not-applied', currentRevision: document.revision })
    }
    const current = document.content ? parseMarkdown(document.content, projectSchema, file) : null
    if (current && current.metadata.id !== project.id) throw new Error('Project note identity cannot change')
    const metadata = projectSchema.parse({ id: project.id, name: patch?.name ?? current?.metadata.name ?? project.name, folders: project.folders, createdAt: project.createdAt, updatedAt: project.updatedAt, ...(project.deleting ? { deleting: true } : {}), includes: current?.metadata.includes ?? [] })
    const body = patch?.instructions ?? current?.body ?? project.instructions
    const saved = await writeDocument(file, formatMarkdown(metadata, body), document.revision, api)
    return projectOf(metadata, body, saved.revision)
  })
}
