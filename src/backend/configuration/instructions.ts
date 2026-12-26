import { z } from 'zod'
import path from 'path-browserify'
import { backendApi } from '../runtime'
import type { ConfigurationApi } from './documents'
import { writeSnapshot, checkInstructionAccess, configurationPath, contentHash, noteReference, parseMarkdown, readInstructionNote, readOptional, relativeAssistantNote, utf8Size } from './markdown'
import { lastValidCopy } from './snapshots'
import { clearConfigurationError, configurationDiagnostics, defaultProfileOf, effectiveSettings, instructionLink, reportConfigurationError, type MarkdownSettings } from './settings'
import { instructionSeeds } from './seeds'

/**
 * The built-in notes of instructions/, with those of Assistant 2.x that this version no longer uses (the voice note, and
 * `vault.md`, the pre-rename name of the realm note). Every other Markdown file there is a drop-in note that applies to
 * every conversation.
 */
const BUILT_IN_NOTES = new Set([...Object.keys(instructionSeeds), 'voice', 'vault'].map(name => `${name}.md`))
export const isBuiltInInstructionNote = (fileName: string): boolean => BUILT_IN_NOTES.has(fileName)
/** Drop-in instruction notes, sorted by name; notes a Settings link already uses keep only that role. */
export async function dropInInstructionNotes(root: string, settings: MarkdownSettings, api: ConfigurationApi = backendApi()): Promise<string[]> {
  const fs = await import('../filesystem'), linked = new Set(Object.values(settings.instructions).map(value => noteReference(value)))
  try {
    return (await fs.readdir(configurationPath(root, 'instructions'), { withFileTypes: true }, api))
      .filter(entry => entry.isFile() && entry.name.endsWith('.md') && !entry.name.startsWith('.') && !BUILT_IN_NOTES.has(entry.name))
      .map(entry => entry.name).sort((a, b) => a.localeCompare(b))
      .map(name => relativeAssistantNote(`instructions/${name}`)).filter(note => !linked.has(note))
  } catch (error) { if ((error as { code?: string }).code === 'ENOENT') return []; throw error }
}

export const INSTRUCTION_LIMIT = 8192
const includeSchema = z.object({ includes: z.array(z.string().min(1).max(4096)).max(64).default([]) }).passthrough()
const scopeSchema = z.object({ conversationId: z.string().min(1).max(256), mode: z.enum(['plan', 'execute']), context: z.enum(['REALM', 'EXTERNAL', 'MIXED']), profileId: z.string().max(256).optional(), source: z.enum(['telegram', 'whatsapp']).optional(), channelInstruction: z.string().optional(), projectInstruction: z.string().optional(), conversationInstruction: z.string().optional(), channelReplacesPersonality: z.boolean().optional() }).strict()
export type InstructionScope = z.infer<typeof scopeSchema>
export interface InstructionBundle { text: string; hash: string; bytes: number; sources: Array<{ path: string; hash: string }>; scope: string; retained: boolean; error?: string }

export async function compileInstructionRoots(roots: string[], read: (path: string) => Promise<string>): Promise<Omit<InstructionBundle, 'scope' | 'retained'>> {
  const sources: InstructionBundle['sources'] = [], pieces: string[] = [], visiting = new Set<string>(), visited = new Set<string>()
  let bytes = 0
  const visit = async (reference: string, parent = '', depth = 0): Promise<void> => {
    const file = noteReference(reference, parent)
    if (visiting.has(file)) throw new Error(`Instruction include cycle: ${[...visiting, file].join(' → ')}`)
    if (visited.has(file)) return
    if (depth > 8 || visited.size + visiting.size >= 64) throw new Error(`Instruction include graph is too large at ${file}`)
    visiting.add(file)
    const source = await read(file), note = parseMarkdown(source, includeSchema, file)
    const piece = `## Instruction source: ${file}\n\n${note.body}`
    bytes += utf8Size(piece) + (pieces.length ? 2 : 0)
    if (bytes > INSTRUCTION_LIMIT) throw new Error(`Instruction bundle exceeds ${INSTRUCTION_LIMIT} UTF-8 bytes (${bytes}) at ${[...visiting].join(' → ')}`)
    pieces.push(piece)
    sources.push({ path: file, hash: contentHash(source) })
    for (const include of note.metadata.includes) await visit(include, file, depth + 1)
    visiting.delete(file); visited.add(file)
  }
  for (const root of roots) await visit(root)
  const text = pieces.join('\n\n')
  return { text, bytes: utf8Size(text), hash: contentHash(JSON.stringify({ text, sources })), sources }
}

/** The last content hash written per note copy, so an unchanged note is not read or written again on every turn. */
const remembered = new WeakMap<object, Map<string, string>>()
async function rememberValid(root: string, sources: Map<string, string>, api: ConfigurationApi): Promise<void> {
  const owner = backendApi(), known = remembered.get(owner) ?? new Map<string, string>()
  remembered.set(owner, known)
  for (const [file, source] of sources) {
    const copy = lastValidCopy(root, path.join(root, file)), hash = contentHash(source)
    if (known.get(copy) === hash) continue
    await writeSnapshot(copy, { source }, api)
    known.set(copy, hash)
  }
}
async function lastValid(root: string, file: string, api: ConfigurationApi): Promise<string | null> {
  try {
    const text = await readOptional(lastValidCopy(root, path.join(root, file)), api), parsed = text ? JSON.parse(text) as { source?: unknown } : undefined
    return typeof parsed?.source === 'string' ? parsed.source : null
  } catch { return null }
}
async function noteExists(root: string, reference: string, api: ConfigurationApi): Promise<boolean> {
  const { stat } = await import('../filesystem')
  try { return (await stat(path.join(root, noteReference(reference)), api)).isFile() }
  catch (error) { if ((error as { code?: string }).code === 'ENOENT') return false; throw error }
}

/**
 * Compiles the instructions of a conversation scope from its notes. After each successful compile every note's text is
 * kept as its last valid copy (`state/instructions-last-valid/`, one per note). While a note is invalid, missing, or the
 * bundle breaks a limit, the bundle is compiled again from those copies (the current Guards still apply) and marked
 * retained; without a copy the error stands. A chat's own `instructions.md` takes part only once it exists.
 */
export async function compileInstructions(root: string, input: InstructionScope, api: ConfigurationApi = backendApi()): Promise<InstructionBundle> {
  const scope = scopeSchema.parse(input), settings = await effectiveSettings(root, api)
  const roots = [instructionLink(settings, 'global')]
  roots.push(...await dropInInstructionNotes(root, settings, api))
  const profileId = scope.profileId || defaultProfileOf(settings)
  if (!/^[A-Za-z0-9][A-Za-z0-9._ -]*$/.test(profileId) || profileId.includes('..')) throw new Error('Invalid personality reference')
  if (!scope.channelReplacesPersonality) {
    const { DEFAULT_PROFILE_ID, ensureDefaultPersonality, readPersonality } = await import('../store')
    if (profileId === DEFAULT_PROFILE_ID) await ensureDefaultPersonality(root, api)
    if (!await readPersonality(root, profileId, api)) throw new Error(`Personality not found: ${profileId}`)
    roots.push(relativeAssistantNote(`personalities/${profileId}.md`))
  }
  if (scope.source) roots.push(instructionLink(settings, scope.source))
  if (scope.channelInstruction) roots.push(scope.channelInstruction)
  if (scope.projectInstruction) roots.push(scope.projectInstruction)
  if (scope.conversationInstruction && await noteExists(root, scope.conversationInstruction, api)) roots.push(scope.conversationInstruction)
  roots.push(instructionLink(settings, 'tools'))
  if (scope.context !== 'EXTERNAL') roots.push(instructionLink(settings, 'realm'))
  if (scope.context !== 'REALM') roots.push(instructionLink(settings, 'external'))
  if (scope.mode === 'plan') roots.push(instructionLink(settings, 'plan'))
  const key = contentHash(JSON.stringify({ root, ...scope, roots }))
  const read = new Map<string, string>()
  try {
    const invalidSource = configurationDiagnostics().find(diagnostic => roots.some(reference => diagnostic.path === path.join(root, noteReference(reference))))
    if (invalidSource) throw new Error(invalidSource.message)
    const compiled = await compileInstructionRoots(roots, async file => { const text = await readInstructionNote(root, file, api); read.set(file, text); return text })
    await rememberValid(root, read, api)
    clearConfigurationError(key)
    return { ...compiled, scope: key, retained: false }
  } catch (error) {
    let previous: Omit<InstructionBundle, 'scope' | 'retained'> | undefined, denied: unknown
    try {
      previous = await compileInstructionRoots(roots, async file => {
        try { await checkInstructionAccess(file, api) } catch (guard) { denied = guard; throw guard }
        const copy = await lastValid(root, file, api)
        if (copy === null) throw new Error(`${file}: no last valid copy`)
        return copy
      })
    } catch { previous = undefined }
    // A retained copy never bypasses the current Guards.
    if (denied) { reportConfigurationError(key, denied, false, api); throw denied }
    reportConfigurationError(key, error, Boolean(previous), api)
    if (!previous) throw error
    return { ...previous, scope: key, retained: true, error: error instanceof Error ? error.message : String(error) }
  }
}


