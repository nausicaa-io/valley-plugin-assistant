import { z } from 'zod'
import { backendApi } from '../runtime'
import { runExclusive } from '../fileQueue'
import { readDocument, requireRevision, writeDocument, type ConfigurationApi } from './documents'
import { trySeed, writeSnapshot, configurationPath, contentHash, formatMarkdown, parseMarkdown, readOptional, relativeAssistantNote } from './markdown'
import { accepted, EVERY_SKILL, withRefused, type RefusedValue } from './schemas'
import { instructionSeeds } from './seeds'

const link = z.string().trim().min(1).max(4096)
const instructionLinks = z.object({
  global: link.default(relativeAssistantNote('instructions/global.md')),
  realm: link.default(relativeAssistantNote('instructions/realm.md')),
  external: link.default(relativeAssistantNote('instructions/external.md')),
  tools: link.default(relativeAssistantNote('instructions/tools.md')),
  plan: link.default(relativeAssistantNote('instructions/plan.md')),
  telegram: link.default(relativeAssistantNote('instructions/telegram.md')),
  whatsapp: link.default(relativeAssistantNote('instructions/whatsapp.md')),
  chatNaming: link.default(relativeAssistantNote('instructions/chat-naming.md')),
})

/** This version's settings note. Assistant 2.x keeps `settings.md`, which is only read once, by the importer. */
export const SETTINGS_NOTE = 'settings.v2.md'
export const settingsSchema = z.object({
  schemaVersion: z.number().int().min(2).default(2),
  showTelegram: z.boolean().default(true), showWhatsApp: z.boolean().default(true),
  sidebarChronological: z.boolean().default(false),
  telegramChronological: z.boolean().default(false), whatsappChronological: z.boolean().default(false),
  defaultProfileId: z.string().max(256).default('default'),
  defaultModel: z.string().max(512).default(''),
  /** The vision model that reads images and scanned PDF pages for a chat whose own model cannot see images: `<connection id>:<model>`, empty for none. */
  imageReader: z.string().max(512).default(''),
  attachmentFolder: z.string().max(4096).refine(value => !value || !value.startsWith('/') && !value.includes('\\') && value.split('/').every(part => part && part !== '.' && part !== '..' && part !== '.valley'), 'Use a realm-relative attachment folder').default(''),
  sendOnEnter: z.boolean().default(true), showTimestamps: z.boolean().default(true),
  automaticChatNaming: z.boolean().default(true),
  importMaxBytes: z.number().int().min(1024).max(2 * 1024 * 1024 * 1024).default(32 * 1024 * 1024),
  commandReporting: z.enum(['context', 'descriptive', 'concise']).default('context'),
  /** Skills switched off in Settings → Assistant → Skills: listed there, never offered to the model or in the slash menu. */
  disabledSkills: z.array(z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(64)).max(200).default([]),
  instructions: instructionLinks.default({}),
})
/** The note as it is written back: keys this version does not know (an older or newer version's) stay in it. */
export const savedSettingsSchema = settingsSchema.extend({ instructions: instructionLinks.passthrough().default({}) }).passthrough()
/** A change of some settings: only the named ones, and only the named instruction links, are written. */
export const settingsPatchSchema = settingsSchema.extend({ instructions: instructionLinks.partial().strict() }).partial().strict()
const anySettings = z.object({}).passthrough()
export type MarkdownSettings = z.infer<typeof settingsSchema>
export interface SettingsDocument { revision: number; values: MarkdownSettings }
export const defaultMarkdownSettings = settingsSchema.parse({})

export interface ConfigurationDiagnostic { path: string; message: string; retained: boolean }
const diagnostics = new WeakMap<object, Map<string, ConfigurationDiagnostic>>()
export function reportConfigurationError(path: string, error: unknown, retained: boolean, owner: ConfigurationApi = backendApi()): void {
  const api = backendApi(), entries = diagnostics.get(api) ?? new Map<string, ConfigurationDiagnostic>()
  diagnostics.set(api, entries)
  const diagnostic = { path, message: error instanceof Error ? error.message : String(error), retained }
  if (JSON.stringify(entries.get(path)) !== JSON.stringify(diagnostic)) owner.rpc.emit('configuration.error', diagnostic)
  entries.set(path, diagnostic)
}
export function clearConfigurationError(path: string): void { diagnostics.get(backendApi())?.delete(path) }
export function configurationDiagnostics(): ConfigurationDiagnostic[] { return [...(diagnostics.get(backendApi())?.values() ?? [])] }

export async function ensureMarkdownConfiguration(root: string, api: ConfigurationApi = backendApi()): Promise<void> {
  return runExclusive(configurationPath(root, 'configuration-bootstrap'), async () => {
    const seeds: Array<[string, string]> = []
    for (const [name, body] of Object.entries(instructionSeeds)) seeds.push([`instructions/${name}.md`, formatMarkdown({ includes: [] }, body)])
    for (const [relative, source] of seeds) {
      const file = configurationPath(root, relative)
      if (await readOptional(file, api) === null) await trySeed(file, source, api)
    }
    const file = configurationPath(root, SETTINGS_NOTE)
    if (await readOptional(file, api) === null) await trySeed(file, settingsSeed(api), api)
  })
}
/** The settings note a start writes when there is none. */
export function settingsSeed(api: ConfigurationApi): string {
  const legacy = api.settings.get()
  const allowed = Object.fromEntries(Object.keys(settingsSchema.shape).filter(key => key in legacy).map(key => [key, legacy[key]]))
  const { value, dropped } = accepted(settingsSchema, allowed)
  return formatMarkdown(withRefused(value, allowed, dropped), '# Assistant settings\n\nEdit these values in Markdown. Linked instructions are compiled and validated before each turn. Credentials and permission grants are managed by core.')
}

const lastValidFile = (root: string): string => configurationPath(root, 'state/settings.last-valid.json')
async function lastValidSettings(root: string, api: ConfigurationApi): Promise<MarkdownSettings | undefined> {
  const previous = await readOptional(lastValidFile(root), api)
  try { return previous ? settingsSchema.parse(JSON.parse(previous).settings) : undefined } catch { return undefined /* an invalid copy is not a configuration */ }
}

/** The settings as the backend applies them, with what the note holds in a refused form and has no last valid value for. */
export interface EffectiveSettings extends MarkdownSettings { refused?: string[] }
/** Without a last valid value, a refused one never lets the Assistant do more than the person may have allowed. */
const STRICTER = { defaultProfileId: '', automaticChatNaming: false, sendOnEnter: false, importMaxBytes: 1024 } satisfies Partial<MarkdownSettings>

/**
 * The settings a note holds. A value this version refuses (another version's, or a slip) concerns only itself: it is the
 * last valid one, else the stricter side of it (`STRICTER`, `refused`), else the default, and is named in `dropped`. In
 * `disabledSkills` the skills that were off stay off beside the entries that can be read. The note itself is not touched.
 */
export async function settingsOf(root: string, source: string, api: ConfigurationApi): Promise<{ values: MarkdownSettings; dropped: RefusedValue[]; refused: string[]; retained: boolean }> {
  const { value: values, dropped } = accepted(settingsSchema, parseMarkdown(source, anySettings, relativeAssistantNote(SETTINGS_NOTE)).metadata)
  const previous = dropped.length ? await lastValidSettings(root, api) : undefined
  for (const { path } of dropped) {
    const [key, nested] = path.split('.')
    if (!previous) { if (key in STRICTER) Object.assign(values, { [key]: STRICTER[key as keyof typeof STRICTER] }) }
    else if (key === 'disabledSkills') values.disabledSkills = [...new Set([...values.disabledSkills, ...previous.disabledSkills])]
    else if (nested === undefined) Object.assign(values, { [key]: previous[key as keyof MarkdownSettings] })
    else if (key === 'instructions') values.instructions[nested as keyof MarkdownSettings['instructions']] = previous.instructions[nested as keyof MarkdownSettings['instructions']]
  }
  return { values, dropped, refused: previous ? [] : dropped.map(({ path }) => path.startsWith('instructions.') ? path : path.split('.')[0]), retained: Boolean(previous) }
}

const unread = (key: string): Error => new Error(`${relativeAssistantNote(SETTINGS_NOTE)}: ${key} cannot be read and has no last valid value. Set it again in Settings before the next turn.`)
/**
 * The personality of a conversation without one of its own. Refused, it is no other one: the built-in personality could send
 * a turn to another provider than the person chose. The same holds for the default model of new chats.
 */
export function defaultProfileOf(settings: EffectiveSettings): string {
  for (const key of ['defaultProfileId', 'defaultModel']) if (settings.refused?.includes(key)) throw unread(key)
  return settings.defaultProfileId || 'default'
}
export const linkRefused = (settings: EffectiveSettings, key: keyof MarkdownSettings['instructions']): boolean => Boolean(settings.refused?.some(path => path === 'instructions' || path === `instructions.${key}`))
/** The note a turn takes for one kind of instruction. Refused, the turn is too: the person's own rules would be missing from it. */
export function instructionLink(settings: EffectiveSettings, key: keyof MarkdownSettings['instructions']): string {
  if (linkRefused(settings, key)) throw unread(`instructions.${key}`)
  return settings.instructions[key]
}

export async function effectiveSettings(root: string, api: ConfigurationApi = backendApi()): Promise<EffectiveSettings> {
  await ensureMarkdownConfiguration(root, api)
  const file = configurationPath(root, SETTINGS_NOTE)
  try {
    const stored = await readOptional(file, api), source = stored ?? settingsSeed(api)
    const { values, dropped, refused, retained } = await settingsOf(root, source, api)
    if (dropped.length) {
      reportConfigurationError(file, new Error(`${relativeAssistantNote(SETTINGS_NOTE)}: ${dropped.map(({ path, message }) => `${path}: ${message}`).join('; ')}`), retained, api)
      // The other values are as valid as ever: the copy follows them, so a second refused value does not fall back to old ones.
      if (retained) await writeSnapshot(lastValidFile(root), { hash: contentHash(source), settings: values }, api)
      return refused.length ? { ...values, ...(refused.includes('disabledSkills') ? { disabledSkills: [EVERY_SKILL] } : {}), refused } : values
    }
    await writeSnapshot(lastValidFile(root), { hash: contentHash(source), settings: values }, api)
    if (stored !== null) clearConfigurationError(file)
    return values
  } catch (error) {
    const retained = await lastValidSettings(root, api)
    reportConfigurationError(file, error, Boolean(retained), api)
    if (retained) return retained
    throw error
  }
}

export async function readSettingsDocument(root: string, api: ConfigurationApi = backendApi()): Promise<SettingsDocument> {
  await ensureMarkdownConfiguration(root, api)
  const file = configurationPath(root, SETTINGS_NOTE), document = await readDocument(file, api)
  if (!document.content) throw new Error('Assistant settings note is missing')
  return { revision: document.revision, values: (await settingsOf(root, document.content, api)).values }
}

export async function saveSettings(root: string, patch: Record<string, unknown>, expectedRevision: number, api: ConfigurationApi = backendApi()): Promise<MarkdownSettings> {
  requireRevision(expectedRevision)
  await ensureMarkdownConfiguration(root, api)
  const file = configurationPath(root, SETTINGS_NOTE)
  const settings = await runExclusive(file, async () => {
    const document = await readDocument(file, api)
    if (!document.content) throw new Error('Assistant settings note is missing')
    if (document.revision !== expectedRevision) throw Object.assign(new Error('Assistant settings changed; reload before patching'), { code: 'REVISION_CONFLICT', outcome: 'not-applied', currentRevision: document.revision })
    const note = parseMarkdown(document.content, anySettings, file), { value: saved, dropped } = accepted(savedSettingsSchema, note.metadata)
    const links = z.record(z.unknown()).parse(patch.instructions ?? {})
    // Links that could not be read at all are written as they apply now, beside the one this change names.
    const linked = dropped.some(({ path }) => path === 'instructions') ? (await settingsOf(root, document.content, api)).values.instructions : saved.instructions
    const next = savedSettingsSchema.parse({ ...saved, ...patch, instructions: { ...linked, ...links } })
    const untouched = dropped.filter(({ path }) => { const [key, nested] = path.split('.'); return key === 'instructions' && nested !== undefined ? !(nested in links) : !(key in patch) })
    const source = formatMarkdown(withRefused(next, note.metadata, untouched), note.body)
    await writeDocument(file, source, expectedRevision, api)
    return (await settingsOf(root, source, api)).values
  })
  api.rpc.emit('configuration.changed', { settings })
  return settings
}

export async function saveInstructionLink(root: string, key: keyof MarkdownSettings['instructions'], value: string, expectedRevision: number, api: ConfigurationApi = backendApi()): Promise<void> {
  const { noteReference, readInstructionNote } = await import('./markdown')
  const target = noteReference(value)
  await readInstructionNote(root, target, api)
  await saveSettings(root, { instructions: { [key]: target } }, expectedRevision, api)
}

export async function writeConfigurationNote(root: string, name: string, metadata: object, body: string, expectedRevision: number, api: ConfigurationApi = backendApi()): Promise<void> {
  await writeDocument(configurationPath(root, name), formatMarkdown(metadata, body), expectedRevision, api)
  api.rpc.emit('configuration.changed', { path: relativeAssistantNote(name) })
}
