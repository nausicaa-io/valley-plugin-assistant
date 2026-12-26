import { t } from './runtime'
import { z } from 'zod'
import { ensureMarkdownConfiguration, defaultMarkdownSettings, defaultProfileOf, effectiveSettings, SETTINGS_NOTE, settingsOf } from './configuration/settings'
import { formatMarkdown, parseMarkdown, readInstructionNote, relativeAssistantNote, configurationPath } from './configuration/markdown'
import { defaultPersonalitySeed } from './configuration/seeds'
import { isBuiltInInstructionNote } from './configuration/instructions'
import { validatedNote } from './configuration/snapshots'
import { foreignKeys, includesSchema, routingSchema, savedRoutingSchema } from './configuration/schemas'
import { normalizeCommands } from './commandConfig'
import * as fs from './filesystem'
import path from 'path-browserify'
import type { AiConnectionStatus, AiPersonality, AiProviderStatus, AssistantConfig, CustomCommand, RoutingConfig } from '../types'
import {
  isSafeName,
  personalitiesDir,
  chorusDir,
} from './paths'
import { readGuardPolicy } from './guards'
import { readDocument, writeDocument, writeDocuments, requireRevision, type ConfigurationApi } from './configuration/documents'
import { backendApi } from './runtime'

export { normalizeCommands } from './commandConfig'
export { listChats, readChat, saveChat, renameChat, setChatPinned, deleteChat, clearChat } from './threads'

// ── Defaults ───────────────────────────────────────────────────────────────

export const DEFAULT_ROUTING: RoutingConfig = {
  auto: true,
  default: { provider: 'anthropic', model: 'claude-opus-4-8' },
  fast: { provider: 'anthropic', model: 'claude-haiku-4-5' },
  rules: [
    { label: 'Deep planning / hard problems', kind: 'plan', minComplexity: 4, provider: 'anthropic', model: 'claude-opus-4-8' },
    { label: 'Coding & tool-heavy work', kind: 'code', provider: 'anthropic', model: 'claude-opus-4-8' },
    { label: 'Quick questions / chit-chat', kind: 'quick', provider: 'anthropic', model: 'claude-haiku-4-5' }
  ]
}

const DEFAULT_INSTRUCTIONS = defaultPersonalitySeed

// ── Low-level read/write ─────────────────────────────────────────────────────

/** The note of the built-in `default` personality before anybody edits it. */
export const defaultPersonalityNote = (): string => formatMarkdown({ schemaVersion: 1, id: DEFAULT_PROFILE_ID, name: 'Default', isDefault: true, routing: DEFAULT_ROUTING, includes: [] }, DEFAULT_INSTRUCTIONS)

/** Writes the built-in `default` personality note when it is missing, also after it was removed: it cannot be deleted. */
export async function ensureDefaultPersonality(realmRoot: string, api?: ConfigurationApi): Promise<void> {
  const file = profileInstructionsPath(realmRoot, DEFAULT_PROFILE_ID), document = await readDocument(file, api)
  if (document.content) return
  try {
    await writeDocument(file, defaultPersonalityNote(), document.revision, api)
  } catch (error) {
    if ((error as { code?: string }).code !== 'REVISION_CONFLICT' || !(await readDocument(file, api)).content) throw error
  }
}

/** Write any missing default files on first run. Never overwrites existing edits. */
export async function ensureScaffold(realmRoot: string, api?: ConfigurationApi): Promise<void> {
  await ensureMarkdownConfiguration(realmRoot, api)
  await ensureDefaultPersonality(realmRoot, api)
}

export async function listConnections(_root: string, api: ConfigurationApi = backendApi()): Promise<AiConnectionStatus[]> {
  const ai = api.ai
  return Promise.all((await ai.connections()).filter(connection => connection.providerCapabilities.includes('chat')).map(async connection => {
    if (connection.requiresKey) return connection
    const requestId = crypto.randomUUID()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const models = await Promise.race([
        ai.models({ provider: connection.provider, connectionId: connection.id, requestId }),
        // valley-plugin: timeout of one local model discovery call (3 s), cleared when it settles
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Local model discovery timed out')), 3000) })
      ])
      return { ...connection, models, configured: models.length > 0 }
    } catch { return { ...connection, models: [], configured: false } }
    finally { clearTimeout(timer); void ai.cancel(requestId).catch(() => {}) }
  }))
}
export async function readProviderStatus(root: string, api: ConfigurationApi = backendApi()): Promise<AiProviderStatus[]> { return providerStatusFrom(await listConnections(root, api)) }
function providerStatusFrom(connections: AiConnectionStatus[]): AiProviderStatus[] {
  return [...new Set(connections.map(connection => connection.provider))].map(id => {
    const mine = connections.filter(connection => connection.provider === id)
    const primary = mine.find(connection => connection.configured) ?? mine[0]
    return { provider: id, configured: mine.some(connection => connection.configured), authMode: primary.authMode,
      authSources: primary.authSources, baseUrl: primary.baseUrl, models: primary.models, name: primary.providerName,
      description: primary.providerDescription, icon: primary.providerIcon, capabilities: primary.providerCapabilities }
  })
}

// ── Rules ────────────────────────────────────────────────────────────────────
// A rule is a drop-in note in `instructions/` (any Markdown file there besides the built-in notes): it applies to every
// conversation, like the notes listed under Always applied in Settings → Assistant → Instructions.

const rulesDir = (realmRoot: string): string => path.join(chorusDir(realmRoot), 'instructions')

export async function readRules(realmRoot: string, api?: ConfigurationApi): Promise<{ name: string; content: string; configurationRevision: number }[]> {
  try {
    const location = api ? await fs.documentLocation(rulesDir(realmRoot), 'read', api) : undefined
    const files = location ? await api!.storage.list(location).then(entries => entries.map(entry => entry.name)).finally(() => api!.storage.close(location.handle)) : await fs.readdir(rulesDir(realmRoot))
    const rules: { name: string; content: string; configurationRevision: number }[] = []
    for (const file of files.sort()) {
      if (!file.endsWith('.md') || file.startsWith('.') || isBuiltInInstructionNote(file)) continue
      const document = await readDocument(path.join(rulesDir(realmRoot), file), api)
      if (document.content) rules.push({ name: file.replace(/\.md$/, ''), content: document.content, configurationRevision: document.revision })
    }
    return rules
  } catch (error) {
    if (api && (error as { code?: string }).code !== 'ENOENT') throw error
    return []
  }
}

export async function writeRule(realmRoot: string, name: string, content: string, expectedRevision: number, api?: ConfigurationApi): Promise<void> {
  if (!isSafeName(name) || isBuiltInInstructionNote(`${name}.md`)) throw new Error(t('assistant.backend.invalidRule', { value: name }))
  await writeDocument(path.join(rulesDir(realmRoot), `${name}.md`), content, expectedRevision, api)
}
/** The revision a save of this rule must name; a note that is not there has one too. */
export const ruleRevision = async (realmRoot: string, name: string, api?: ConfigurationApi): Promise<number | null> => isSafeName(name) ? (await readDocument(path.join(rulesDir(realmRoot), `${name}.md`), api)).revision : null

// ── Personalities (personalities/<id>.md in the data folder) ─────────────────────
// Reusable profiles: name · default flag · instructions · routing.

export const DEFAULT_PROFILE_ID = 'default'

function profileInstructionsPath(realmRoot: string, id: string): string {
  return path.join(personalitiesDir(realmRoot), `${id}.md`)
}
export const profileRevision = async (realmRoot: string, id: string, api?: ConfigurationApi): Promise<number | null> => isSafeName(id) ? (await readDocument(profileInstructionsPath(realmRoot, id), api)).revision : null

const personalityKeys = z.object({
  schemaVersion: z.number().int().min(1).default(1), id: z.string(), name: z.string().min(1), isDefault: z.boolean(), routing: savedRoutingSchema, includes: includesSchema
})
export const personalitySchema = personalityKeys.passthrough()
/**
 * The routing a save writes. Every part whose known values are the same (the default model, the fast one, each rule) stays as
 * the note has it, so what another version keeps in it stays; a part that was chosen anew is only what was chosen.
 */
function routingToSave(routing: RoutingConfig, source: string): unknown {
  const saved = source.startsWith('---') ? parseMarkdown(source, z.object({ routing: z.unknown() }).passthrough()).metadata.routing : undefined
  const chosen = savedRoutingSchema.parse(routingSchema.parse(routing)), before = savedRoutingSchema.safeParse(saved)
  if (!before.success) return chosen
  const text = saved as Record<string, unknown> & { rules: unknown[] }, same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
  const left = before.data.rules.map((rule, index) => ({ rule, text: text.rules[index] }))
  const rules = chosen.rules.map(rule => { const index = left.findIndex(entry => same(entry.rule, rule)); return index < 0 ? rule : left.splice(index, 1)[0].text })
  return {
    ...chosen, ...foreignKeys(savedRoutingSchema, text), rules,
    default: same(chosen.default, before.data.default) ? text.default : chosen.default,
    ...(chosen.fast ? { fast: same(chosen.fast, before.data.fast) ? text.fast : chosen.fast } : {})
  }
}

export async function readPersonality(realmRoot: string, id: string, api?: ConfigurationApi): Promise<AiPersonality | null> {
  if (!isSafeName(id)) return null
  const file = profileInstructionsPath(realmRoot, id)
  let document = await readDocument(file, api)
  let source = document.content || null
  if (!source && (api || document.revision > 0)) return null
  if (!source && id !== DEFAULT_PROFILE_ID) return null
  if (!source?.replace(/^\uFEFF/, '').startsWith('---')) {
    source = formatMarkdown({ schemaVersion: 1, id, name: id === DEFAULT_PROFILE_ID ? 'Default' : id, isDefault: id === DEFAULT_PROFILE_ID, routing: DEFAULT_ROUTING, includes: [] }, source ?? DEFAULT_INSTRUCTIONS)
    if (!document.content) { await writeDocument(file, source, document.revision, api); document = await readDocument(file, api) }
  }
  const note = api ? parseMarkdown(source!, personalitySchema, file) : await validatedNote(realmRoot, file, source!, personalitySchema, metadata => { if (metadata.id !== id) throw new Error(`${file}: personality ID cannot change`) })
  if (note.metadata.id !== id) throw new Error(`${file}: personality ID cannot change`)
  const relative = path.relative(realmRoot, file)
  // The answer has the form the commands declare (version 1), whatever version wrote the note.
  return { ...personalityKeys.parse({ ...note.metadata, schemaVersion: 1 }), configurationRevision: document.revision, instructions: note.body, instructionsPath: relative, routingPath: relative }
}

export async function listPersonalities(realmRoot: string, api?: ConfigurationApi): Promise<AiPersonality[]> {
  let names: string[]
  try {
    const location = api ? await fs.documentLocation(personalitiesDir(realmRoot), 'read', api) : undefined
    // One note per personality: `personalities/<id>.md`.
    const notes = (name: string) => name.endsWith('.md') && !name.startsWith('.') ? [name.slice(0, -3)] : []
    names = location ? await api!.storage.list(location).then(entries => entries.filter(entry => entry.kind === 'file').flatMap(entry => notes(entry.name))).finally(() => api!.storage.close(location.handle)) : (await fs.readdir(personalitiesDir(realmRoot), { withFileTypes: true })).filter((d) => d.isFile()).flatMap((d) => notes(d.name))
  } catch (error) {
    if (api && (error as { code?: string }).code !== 'ENOENT') throw error
    return []
  }
  const out: AiPersonality[] = []
  for (const name of names.sort()) {
    const p = await readPersonality(realmRoot, name, api)
    if (p) out.push(p)
  }
  const settingsRevision = (await readDocument(configurationPath(realmRoot, SETTINGS_NOTE), api)).revision
  const revisions = Object.fromEntries(out.map(profile => [profile.id, profile.configurationRevision!]))
  for (const profile of out) profile.configurationRevisions = { ...revisions, [SETTINGS_NOTE]: settingsRevision }
  // The default profile sorts first; everything else alphabetically.
  return out.sort((a, b) => (a.isDefault === b.isDefault ? a.name.localeCompare(b.name) : a.isDefault ? -1 : 1))
}

export async function savePersonality(realmRoot: string, p: AiPersonality, api?: ConfigurationApi): Promise<void> {
  if (!isSafeName(p.id)) throw new Error(t('assistant.backend.invalidPersonality', { value: p.id }))
  requireRevision(p.configurationRevision)
  const current = await readPersonality(realmRoot, p.id, api)
  const promoting = p.isDefault && !current?.isDefault
  const defaults = promoting ? (await listPersonalities(realmRoot, api)).filter(other => other.id !== p.id && other.isDefault) : []
  const profiles = [p, ...defaults.map(other => ({ ...other, isDefault: false, configurationRevision: p.configurationRevisions?.[other.id] }))]
  const notes = await Promise.all(profiles.map(async profile => {
    requireRevision(profile.configurationRevision)
    const file = profileInstructionsPath(realmRoot, profile.id), document = await readDocument(file, api)
    const saved = document.content.startsWith('---') ? parseMarkdown(document.content, personalitySchema, file).metadata : undefined
    const metadata = personalitySchema.parse({ schemaVersion: saved?.schemaVersion ?? 1, id: profile.id, name: profile.name, isDefault: profile.isDefault, routing: profile.routing, includes: saved?.includes ?? [], ...foreignKeys(personalityKeys, saved ?? {}) })
    return { file, content: formatMarkdown({ ...metadata, routing: routingToSave(profile.routing, document.content) }, profile.instructions), expectedRevision: profile.configurationRevision }
  }))
  if (promoting) {
    const expectedRevision = p.configurationRevisions?.[SETTINGS_NOTE]; requireRevision(expectedRevision)
    const file = configurationPath(realmRoot, SETTINGS_NOTE), document = await readDocument(file, api)
    const note = document.content ? parseMarkdown(document.content, z.object({}).passthrough(), file) : { metadata: defaultMarkdownSettings, body: '# Assistant settings' }
    notes.push({ file, content: formatMarkdown({ ...note.metadata, defaultProfileId: p.id }, note.body), expectedRevision })
  }
  await writeDocuments(notes, api)
}

export async function deletePersonality(realmRoot: string, id: string, expectedRevision: number, api?: ConfigurationApi): Promise<void> {
  if (!isSafeName(id) || id === DEFAULT_PROFILE_ID) return
  requireRevision(expectedRevision)
  await writeDocument(profileInstructionsPath(realmRoot, id), null, expectedRevision, api)
}

// ── Custom slash commands (commands/<name>.md in the data folder) ───────
// One note per command, named by its file: frontmatter `description` and `arguments` (the menu's hint), optional
// `includes`; the body is the prompt. `commands.md` is no longer read (20 Nov). Narrowed by per-connection and per-chat
// command lists at dispatch time.

const COMMAND_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/
const commandKeys = z.object({ name: z.string().optional(), description: z.string().optional(), arguments: z.string().max(80).optional(), includes: includesSchema })
export const commandNoteSchema = commandKeys.passthrough()

async function compiledCommand(realmRoot: string, name: string, source: string, api?: ConfigurationApi): Promise<CustomCommand> {
  const { compileInstructionRoots } = await import('./configuration/instructions')
  const relative = `commands/${name}.md`, file = configurationPath(realmRoot, relative), note = parseMarkdown(source, commandNoteSchema, file)
  if (note.metadata.name !== undefined && note.metadata.name !== name) throw new Error(`${file}: the name in the frontmatter must match the file name`)
  if (!note.body.trim()) throw new Error(`${file}: the command has no prompt`)
  const reference = relativeAssistantNote(relative)
  const prompt = note.metadata.includes.length ? (await compileInstructionRoots([reference], target => target === reference ? Promise.resolve(source) : readInstructionNote(realmRoot, target, api))).text : note.body.trim()
  return { name, ...(note.metadata.description ? { description: note.metadata.description.trim() } : {}), ...(note.metadata.arguments?.trim() ? { argument: note.metadata.arguments.trim() } : {}), prompt }
}

async function commandNames(realmRoot: string, api?: ConfigurationApi): Promise<string[]> {
  try {
    return (await fs.readdir(configurationPath(realmRoot, 'commands'), { withFileTypes: true }, api ?? backendApi()))
      .filter(entry => entry.isFile() && entry.name.endsWith('.md') && COMMAND_NAME.test(entry.name.slice(0, -3)))
      .map(entry => entry.name.slice(0, -3)).sort((a, b) => a.localeCompare(b)).slice(0, 100)
  } catch (error) { if ((error as { code?: string }).code === 'ENOENT') return []; throw error }
}

/** Every valid command note with its compiled prompt (includes resolved); an invalid note is reported and left out. */
export async function readCommands(realmRoot: string, api?: ConfigurationApi): Promise<CustomCommand[]> {
  return (await readCommandsSnapshot(realmRoot, api)).commands
}

export async function readCommandsSnapshot(realmRoot: string, api?: ConfigurationApi): Promise<{ commands: CustomCommand[]; configurationRevisions: Record<string, number> }> {
  const { reportConfigurationError, clearConfigurationError } = await import('./configuration/settings')
  const configurationRevisions: Record<string, number> = {}, commands: CustomCommand[] = []
  for (const name of await commandNames(realmRoot, api)) {
    const relative = `commands/${name}.md`, file = configurationPath(realmRoot, relative), document = await readDocument(file, api)
    configurationRevisions[relative] = document.revision
    if (!document.content) continue
    try {
      commands.push(await compiledCommand(realmRoot, name, document.content, api))
      clearConfigurationError(file)
    } catch (error) { reportConfigurationError(file, error, false, api ?? backendApi()) }
  }
  return { commands: normalizeCommands(commands), configurationRevisions }
}

/**
 * Replaces the command list: one note per command, and the notes of commands no longer listed are removed. The list is
 * read before (`readCommandsSnapshot`): a note created or removed since then makes the save a revision conflict, so two
 * saves from the same reading never both apply; saves run one at a time.
 */
export async function saveCommands(realmRoot: string, commands: CustomCommand[], expectedRevisions: Record<string, number>, api?: ConfigurationApi): Promise<void> {
  const { runExclusive } = await import('./fileQueue')
  const clean = normalizeCommands(commands)
  await runExclusive(configurationPath(realmRoot, 'commands'), async () => {
    const present = await commandNames(realmRoot, api)
    const known = new Set(Object.keys(expectedRevisions ?? {}).filter(key => key.startsWith('commands/')).map(key => key.slice('commands/'.length, -'.md'.length)))
    if (present.some(name => !known.has(name))) throw Object.assign(new Error('Custom commands changed; reload before saving'), { code: 'REVISION_CONFLICT', outcome: 'not-applied' })
    const notes: Array<{ file: string; content: string | null; expectedRevision: number }> = []
    for (const command of clean) {
      const relative = `commands/${command.name}.md`, file = configurationPath(realmRoot, relative), document = await readDocument(file, api)
      const expectedRevision = expectedRevisions?.[relative] ?? (!document.content ? document.revision : undefined)
      requireRevision(expectedRevision)
      const saved = document.content ? parseMarkdown(document.content, commandNoteSchema, file).metadata : undefined
      // Assistant 2.x reads the same notes and refuses one without its name.
      notes.push({ file, content: formatMarkdown({ name: command.name, description: command.description, arguments: command.argument, includes: saved?.includes ?? [], ...foreignKeys(commandKeys, saved ?? {}) }, command.prompt), expectedRevision })
    }
    for (const name of present.filter(name => !clean.some(command => command.name === name))) {
      const relative = `commands/${name}.md`, file = configurationPath(realmRoot, relative), expectedRevision = expectedRevisions?.[relative]; requireRevision(expectedRevision)
      // A note this version cannot read was never in the list the caller saw, so its absence is no wish to remove it.
      const source = (await readDocument(file, api)).content
      if (source && !await compiledCommand(realmRoot, name, source, api).then(() => true, () => false)) continue
      notes.push({ file, content: null, expectedRevision })
    }
    await writeDocuments(notes, api)
  })
}

// ── Config (aggregate) ───────────────────────────────────────────────────────

export async function readConfig(realmRoot: string, api?: ConfigurationApi): Promise<AssistantConfig> {
  if (!api) await ensureScaffold(realmRoot)
  const settings = api ? await readDocument(configurationPath(realmRoot, SETTINGS_NOTE), api).then(document => document.content ? settingsOf(realmRoot, document.content, api).then(note => ({ ...note.values, refused: note.refused })) : defaultMarkdownSettings) : await effectiveSettings(realmRoot)
  const profile = await readPersonality(realmRoot, defaultProfileOf(settings), api)
  const [instructions, rules, routing, guard, connections] = await Promise.all([
    Promise.resolve(profile?.instructions ?? DEFAULT_INSTRUCTIONS),
    readRules(realmRoot, api),
    Promise.resolve(profile?.routing ?? DEFAULT_ROUTING),
    readGuardPolicy(realmRoot, api),
    listConnections(realmRoot, api)
  ])
  // `providers` is derived from the same snapshot rather than re-read, so the two
  // views can never disagree about what is configured.
  return { instructions, rules, routing, guard, connections, providers: providerStatusFrom(connections) }
}

export async function saveInstructions(realmRoot: string, content: string, expectedRevision: number, api?: ConfigurationApi): Promise<void> {
  requireRevision(expectedRevision)
  const profile = await readPersonality(realmRoot, defaultProfileOf(await effectiveSettings(realmRoot, api)), api)
  if (profile) await savePersonality(realmRoot, { ...profile, instructions: content, configurationRevision: expectedRevision }, api)
}
