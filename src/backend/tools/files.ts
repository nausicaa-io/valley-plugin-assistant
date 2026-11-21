// Adapted from deepseek-harness packages/fs/{tool-fs/src/read,tool-fs/src/read-render,tool-fs/src/edit,tool-fs/src/write,fs-observation-policy/src/index}.ts @ce7073d (MIT, Copyright (c) 2026 DeepSeek): the bounded, line-numbered read window and its envelope, read-before-edit with a version check, literal edits that must match once, and create-or-replace writes; files go through Valley's guarded project file commands instead of a local filesystem.
import { z } from 'zod'
import path from 'path-browserify'
import type { FileBaseline } from '@valley/plugin-sdk/types'
import type { ToolRegistry } from './registry'
import { documentKind } from '../attachments/documents'

/** Every bound of the file tools, in one place (`tests/fileTools.test.ts`). */
export const FILE_LIMITS = {
  /** Default and largest number of lines one `read` returns. */
  readLines: 2000,
  /** Characters of one line a `read` returns; a longer line is cut with a note. */
  readLineChars: 2000,
  /** Bytes of selected lines one `read` returns; the rest is read on with `offset`. */
  readBytes: 50 * 1024,
  /** The host reads text files up to this size (`projects.read`). */
  hostTextBytes: 4 * 1024 * 1024,
  /** Entries one `list` shows. */
  listEntries: 1000,
  /** Paths one `glob` returns (a longer result is stored whole like any long tool output). */
  globResults: 1000,
  /** Matching lines one `grep` returns. */
  grepMatches: 250,
  /** Characters of one matching line `grep` shows. */
  grepLineChars: 2000,
  /** Context lines before and after a match `grep` may show. */
  grepContext: 10,
  /** Files one `grep` reads. */
  grepFiles: 2000,
  /** Folders one `glob` or `grep` lists while walking. */
  walkFolders: 2000,
  /** Entries one `glob` or `grep` looks at while walking. */
  walkEntries: 50000
} as const

/** Folders a walk never descends into: version control, dependencies and Valley's own configuration (Guards block it). */
export const SKIPPED_FOLDERS = new Set(['.git', '.svn', '.hg', 'node_modules', '.valley'])

interface Root { id: string; path: string }
/** What a turn may reach: the access root (the realm, or the whole disk under Full access), the project's folders, the working directory. */
export interface FileAccess {
  mode: 'realm' | 'full'
  root: Root
  /** The folder relative paths start from. */
  cwd: string
  home: string
  /** The realm's folder (where `.valley/` lives). */
  realm?: string
  /** The project's picked folders, in their saved order. */
  folders?: Root[]
}
export interface FileTarget { rootId: string; path: string; absolute: string; display: string }
export type HostInvoke = (command: 'projects.read' | 'projects.list' | 'projects.write', input: Record<string, unknown>) => Promise<unknown>
/** Reads a document, image or audio file through the attachment readers (it becomes an attachment of this chat). */
export type DocumentReader = (target: FileTarget) => Promise<{ attachmentId: string; fileName: string; text: string; nextPage?: number; nextOffset?: number | null; total?: number; warnings?: string[]; images?: number }>

const inside = (root: string, file: string): boolean => { const relative = path.relative(root, file); return relative === '' || (relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative)) }
const refusal = (code: string, message: string, outcome: 'not-applied' | 'unknown' = 'not-applied') => Object.assign(new Error(message), { code, outcome })

/** Resolves a path the model gave (absolute, `~/…` or relative to the working directory) to the narrowest root that holds it. */
export function resolveTarget(access: FileAccess, requested: string): FileTarget {
  const given = requested.trim()
  if (!given) throw refusal('INVALID_INPUT', 'The path is empty.')
  if (given.includes('\0')) throw refusal('INVALID_INPUT', 'The path contains a NUL character.')
  const absolute = path.resolve(access.cwd, given === '~' ? access.home : given.startsWith('~/') ? path.join(access.home, given.slice(2)) : given)
  const root = [...(access.folders ?? []), access.root].filter(value => inside(value.path, absolute)).sort((a, b) => b.path.length - a.path.length)[0]
  if (!root) throw refusal('ACCESS_REQUIRED', `${given} is outside the realm${access.folders?.length ? ' and the project\'s folders' : ''}. This conversation has Realm only access; files elsewhere need Full access, which the user can switch on under the composer.`)
  const display = inside(access.cwd, absolute) ? path.relative(access.cwd, absolute) || '.' : absolute
  return { rootId: root.id, path: path.relative(root.path, absolute), absolute, display }
}

/** The host's refusals in plain words; the original stays the cause. Reads never changed anything, so they are always not applied. */
export function hostRefusal(error: unknown, target: FileTarget, verb: 'read' | 'list' | 'write'): Error {
  const message = error instanceof Error ? error.message : String(error)
  const outcome = verb !== 'write' || (error as { outcome?: string })?.outcome === 'not-applied' ? 'not-applied' : 'unknown'
  const plain = (code: string, text: string) => Object.assign(refusal(code, text, outcome), { cause: error })
  const blocked = /Blocked by Guards:?\s*(.*)$/s.exec(message)
  if (blocked) return plain('GUARD_DENIED', `Valley's Guards do not allow ${verb === 'list' ? 'listing' : verb === 'read' ? 'reading' : 'writing'} ${target.display}${blocked[1] ? `: ${blocked[1].trim()}` : '.'}`)
  if (/requires Full access/i.test(message)) return plain('ACCESS_REQUIRED', `${target.display} needs Full access, which the user can switch on under the composer.`)
  if (/ENOENT|no such file/i.test(message)) return plain('NOT_FOUND', `${target.display} does not exist.`)
  if (/ENOTDIR|not a directory/i.test(message)) return plain('NOT_A_FOLDER', `${target.display} is a file, not a folder.`)
  if (/unsaved editor buffer/i.test(message)) return plain('UNSAVED_EDITOR', `${target.display} has unsaved changes in an open editor. Ask the user to save or close it, then try again.`)
  if (/Waiting for editor state/i.test(message)) return plain('EDITOR_STATE', 'Valley is still reporting its open editors. Try the write again in a moment.')
  if (/leaves the project folder|Symbolic link leaves/i.test(message)) return plain('ACCESS_REQUIRED', `${target.display} points outside the folders this conversation may use.`)
  if (/revoked|moved or was replaced/i.test(message)) return plain('FOLDER_UNAVAILABLE', `The folder that holds ${target.display} is no longer available to this conversation: ${message}`)
  return plain((error as { code?: string })?.code ?? 'FILE_FAILED', message.replace(/^Error:\s*/, ''))
}

/**
 * What this conversation has read: the file's version at its last read or write, per absolute path. An edit or an
 * overwrite needs it, and is refused when the file changed since. Kept in memory per conversation (a restart asks for
 * a new read, which is safe), bounded in conversations and files.
 */
export class FileObservations {
  private chats = new Map<string, Map<string, FileBaseline>>()
  constructor(private maxChats = 64, private maxFiles = 1024) {}
  get(chatId: string, file: string): FileBaseline | undefined { return this.chats.get(chatId)?.get(file) }
  set(chatId: string, file: string, baseline: FileBaseline): void {
    let files = this.chats.get(chatId)
    if (files) this.chats.delete(chatId)
    else files = new Map()
    this.chats.set(chatId, files)
    files.delete(file); files.set(file, baseline)
    while (files.size > this.maxFiles) files.delete(files.keys().next().value!)
    while (this.chats.size > this.maxChats) this.chats.delete(this.chats.keys().next().value!)
  }
  forget(chatId: string): void { this.chats.delete(chatId) }
}
export const fileObservations = new FileObservations()

const readResult = z.object({ content: z.string(), baseline: z.object({ hash: z.string(), size: z.number(), mtimeMs: z.number() }).nullable(), path: z.string().optional() }).passthrough()
const writeResult = z.union([z.object({ ok: z.literal(true), baseline: z.object({ hash: z.string(), size: z.number(), mtimeMs: z.number() }) }).passthrough(), z.object({ ok: z.literal(false), reason: z.enum(['conflict', 'error']), current: z.unknown().optional() }).passthrough()])
const listResult = z.array(z.object({ name: z.string(), kind: z.enum(['file', 'directory', 'symlink']) }).passthrough())

/** One host read of a text file, with the plain-word refusals; a directory or a too large file are told apart. */
export async function hostRead(invoke: HostInvoke, target: FileTarget): Promise<{ content: string; baseline: FileBaseline }> {
  let value: unknown
  try { value = await invoke('projects.read', { rootId: target.rootId, path: target.path }) }
  catch (error) {
    if (/limited to 4 MB|EISDIR|illegal operation on a directory/i.test(String(error))) {
      // The host refuses folders with its size message too; one listing tells which it was.
      const folder = await invoke('projects.list', { rootId: target.rootId, path: target.path }).then(() => true, () => false)
      if (folder) throw refusal('NOT_A_FILE', `${target.display} is a folder. Use list to see what it holds.`)
      throw refusal('TOO_LARGE', `${target.display} is larger than the ${FILE_LIMITS.hostTextBytes / 1024 / 1024} MB Valley reads as text. Search it with grep or read a smaller file.`)
    }
    throw hostRefusal(error, target, 'read')
  }
  const parsed = readResult.parse(value)
  if (!parsed.baseline) throw refusal('NOT_FOUND', `${target.display} does not exist.`)
  return { content: parsed.content, baseline: parsed.baseline }
}

export async function hostList(invoke: HostInvoke, target: FileTarget): Promise<Array<{ name: string; kind: 'file' | 'directory' | 'symlink' }>> {
  try { return listResult.parse(await invoke('projects.list', { rootId: target.rootId, path: target.path })) }
  catch (error) { throw error instanceof z.ZodError ? error : hostRefusal(error, target, 'list') }
}

/** Text with a NUL byte, or mostly undecodable, is binary: it is never shown as text. */
export function looksBinary(content: string): boolean {
  if (content.includes('\0')) return true
  const sample = content.slice(0, 8192)
  if (!sample.length) return false
  let replaced = 0
  for (const character of sample) if (character === '�') replaced++
  return replaced / sample.length > 0.01
}

export interface FileTextLine { number: number; text: string }
/** One window of lines, scanning the whole text for its exact line count; caps lines, line length and bytes. */
export function buildWindow(content: string, request: { offset: number; limit: number; maxLineChars?: number; maxBytes?: number }, display: string): { lines: FileTextLine[]; totalLines: number; truncatedByBytes: boolean } {
  const maxLineChars = request.maxLineChars ?? FILE_LIMITS.readLineChars, maxBytes = request.maxBytes ?? FILE_LIMITS.readBytes
  const raw = content.length ? content.split('\n') : []
  if (raw.length && raw.at(-1) === '') raw.pop()
  const lines: FileTextLine[] = []
  let bytes = 0, truncatedByBytes = false
  const encoder = new TextEncoder()
  for (let index = request.offset - 1; index < raw.length && lines.length < request.limit; index++) {
    const line = raw[index].endsWith('\r') ? raw[index].slice(0, -1) : raw[index]
    const text = line.length > maxLineChars ? `${line.slice(0, maxLineChars)}... (line truncated to ${maxLineChars} chars)` : line
    const size = encoder.encode(text).length + (lines.length ? 1 : 0)
    if (bytes + size > maxBytes) { truncatedByBytes = true; break }
    bytes += size
    lines.push({ number: index + 1, text })
  }
  if (!truncatedByBytes && request.offset > raw.length && !(raw.length === 0 && request.offset === 1)) throw refusal('OUT_OF_RANGE', `offset ${request.offset} is out of range for ${display} (${raw.length} lines).`)
  return { lines, totalLines: raw.length, truncatedByBytes }
}

/** The model-facing envelope: numbered lines and a footer saying how to continue or that the file ended. */
export function formatReadOutput(display: string, outcome: { offset: number; lines: FileTextLine[]; totalLines: number; truncatedByBytes?: boolean }): string {
  const end = outcome.lines.at(-1)?.number ?? Math.max(0, outcome.offset - 1)
  const footer = outcome.truncatedByBytes ? `(Output capped. Showing lines ${outcome.offset}-${end}. Use offset=${end + 1} to continue.)`
    : end < outcome.totalLines ? `(Showing lines ${outcome.offset}-${end} of ${outcome.totalLines}. Use offset=${end + 1} to continue.)`
      : `(End of file - total ${outcome.totalLines} lines)`
  const body = outcome.lines.length ? `${outcome.lines.map(line => `${line.number}: ${line.text}`).join('\n')}\n\n${footer}` : footer
  return `<path>${display}</path>\n<type>file</type>\n<content>\n${body}\n</content>`
}

const normalize = (text: string) => text.replaceAll('\r\n', '\n')
/** CRLF files keep CRLF after an edit; the edit itself works on LF text. */
const lineEndings = (text: string): 'LF' | 'CRLF' => { const sample = text.slice(0, 65536), crlf = sample.split('\r\n').length - 1, lf = sample.split('\n').length - 1 - crlf; return crlf > lf ? 'CRLF' : 'LF' }
const restore = (text: string, endings: 'LF' | 'CRLF') => endings === 'LF' ? text : normalize(text).split('\n').join('\r\n')

/** A literal replacement on LF-normalized text: the old text must be found, once unless replaceAll. */
export function applyLiteralEdit(content: string, oldString: string, newString: string, replaceAll: boolean, display: string): { content: string; replacements: number } {
  const from = normalize(oldString), to = normalize(newString)
  if (!from.length) throw refusal('INVALID_INPUT', 'old_string must not be empty.')
  const replacements = content.split(from).length - 1
  if (!replacements) throw refusal('EDIT_NOT_FOUND', `old_string was not found in ${display}. Read the file again and copy the exact text, including spaces and line breaks.`)
  if (!replaceAll && replacements > 1) throw refusal('EDIT_AMBIGUOUS', `old_string matched ${replacements} times in ${display}; give a longer, unique old_string or set replace_all to true.`)
  return { content: content.split(from).join(to), replacements }
}

export interface FileToolOptions {
  chatId: string
  access: FileAccess
  invoke: HostInvoke
  readDocument?: DocumentReader
  observations?: FileObservations
}

/** `read`, `list`, `write` and `edit` (DeepSeek's names and parameters); `glob` and `grep` are in fileSearch.ts. */
export function registerFileTools(registry: ToolRegistry, options: FileToolOptions): void {
  const { chatId, access, invoke } = options, seen = options.observations ?? fileObservations
  const where = access.mode === 'full' ? 'anywhere on this Mac, subject to Guards' : `in the realm${access.folders?.length ? ' and the project\'s folders' : ''}`
  const pathHint = `Path ${where}: relative to the working directory, absolute, or starting with ~/.`

  registry.register({
    name: 'read', group: 'reading', effect: 'read', timeoutMs: 120000, requiredCapabilities: [], guardTargets: () => [],
    description: `Read a file and return line-numbered content (${FILE_LIMITS.readLines} lines or ${FILE_LIMITS.readBytes / 1024} KB at most; use offset to continue). PDF, Word, Excel, PowerPoint, OpenDocument, image and audio files are read like attachments: you get their text (or the image) and an attachment id for attachment_read. Use this, not terminal commands such as cat or head, to look at files.`,
    parameters: z.object({
      file_path: z.string().min(1).max(4096).describe(pathHint),
      offset: z.number().int().min(1).optional().describe('1-based first line to return. Defaults to 1.'),
      limit: z.number().int().min(1).max(FILE_LIMITS.readLines).optional().describe(`Maximum number of lines to return. Defaults to ${FILE_LIMITS.readLines}.`)
    }).strict(),
    output: z.string(),
    execute: async input => {
      const target = resolveTarget(access, input.file_path)
      const kind = documentKind(target.path)
      if (kind !== 'text' && kind !== 'unknown' && options.readDocument) {
        const document = await options.readDocument(target)
        const more = document.nextPage ? `\n\n(More pages from page ${document.nextPage}: attachment_read with id ${document.attachmentId} and startPage ${document.nextPage}.)` : document.nextOffset ? `\n\n(The text continues at offset ${document.nextOffset} of ${document.total}: attachment_read with id ${document.attachmentId} and that offset.)` : ''
        const images = document.images ? `\n\n(${document.images} image(s) attached to your next request.)` : ''
        const warnings = document.warnings?.length ? `\n\n(${document.warnings.join(' ')})` : ''
        return `<path>${target.display}</path>\n<type>${kind}</type>\n<attachment>${document.attachmentId}</attachment>\n<content>\n${document.text}${more}${images}${warnings}\n</content>`
      }
      const { content, baseline } = await hostRead(invoke, target)
      if (looksBinary(content)) throw refusal('BINARY_FILE', `${target.display} is a binary file and cannot be shown as text.`)
      const offset = input.offset ?? 1, window = buildWindow(content, { offset, limit: input.limit ?? FILE_LIMITS.readLines }, target.display)
      seen.set(chatId, target.absolute, baseline)
      return formatReadOutput(target.display, { offset, ...window })
    }
  })

  registry.register({
    name: 'list', group: 'reading', effect: 'read', timeoutMs: 60000, requiredCapabilities: [], guardTargets: () => [],
    description: `List what a folder holds: folders first (ending in /), then files, at most ${FILE_LIMITS.listEntries} entries. Use glob to find files deeper down.`,
    parameters: z.object({ path: z.string().max(4096).optional().describe(`Folder to list; defaults to the working directory. ${pathHint}`) }).strict(),
    output: z.string(),
    execute: async input => {
      const target = resolveTarget(access, input.path?.trim() || '.')
      const entries = (await hostList(invoke, target)).sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name))
      const shown = entries.slice(0, FILE_LIMITS.listEntries).map(entry => entry.kind === 'directory' ? `${entry.name}/` : entry.kind === 'symlink' ? `${entry.name} (link)` : entry.name)
      const footer = entries.length > shown.length ? `(Showing ${shown.length} of ${entries.length} entries.)` : `(${entries.length} entries)`
      return `<path>${target.display}</path>\n<type>directory</type>\n<entries>\n${shown.length ? `${shown.join('\n')}\n\n` : ''}${footer}\n</entries>`
    }
  })

  const written = (target: FileTarget, result: unknown, created: boolean): FileBaseline => {
    const parsed = writeResult.parse(result)
    if (parsed.ok) return parsed.baseline
    if (parsed.reason === 'conflict') throw refusal('STALE_FILE', created ? `${target.display} already exists. Read it first, then write it again, or use edit for a targeted change.` : `${target.display} changed since you last read it. Read it again, then retry.`)
    throw refusal('WRITE_FAILED', `${target.display} could not be written.`)
  }
  const hostWrite = async (target: FileTarget, content: string, expected: FileBaseline | null) => {
    try { return await invoke('projects.write', { rootId: target.rootId, path: target.path, content, expected }) }
    catch (error) { throw hostRefusal(error, target, 'write') }
  }

  registry.register({
    name: 'write', group: 'general', effect: 'non-idempotent', timeoutMs: 120000, requiredCapabilities: [], guardTargets: () => [],
    description: 'Create a text file, or replace a file you have read in this conversation with new content. Read an existing file before overwriting it; prefer edit for targeted changes. The folder must exist.',
    parameters: z.object({
      file_path: z.string().min(1).max(4096).describe(`${pathHint} Give file_path before content.`),
      content: z.string().max(FILE_LIMITS.hostTextBytes).describe('The full text of the file.')
    }).strict(),
    output: z.string(),
    execute: async input => {
      const target = resolveTarget(access, input.file_path)
      const prior = seen.get(chatId, target.absolute) ?? null
      const baseline = written(target, await hostWrite(target, input.content, prior), prior === null)
      seen.set(chatId, target.absolute, baseline)
      return `<path>${target.display}</path>\n<type>file</type>\n<content>\n${prior ? 'Updated' : 'Created'} file\n</content>`
    }
  })

  registry.register({
    name: 'edit', group: 'general', effect: 'non-idempotent', timeoutMs: 120000, requiredCapabilities: [], guardTargets: () => [],
    description: 'Edit a text file by replacing literal text. Read the file first in this conversation; an edit of a file that changed since that read is refused. old_string must appear exactly once unless replace_all is true.',
    parameters: z.object({
      file_path: z.string().min(1).max(4096).describe(`${pathHint} Give file_path before old_string and new_string.`),
      old_string: z.string().min(1).max(FILE_LIMITS.hostTextBytes).describe('Literal text to replace, exactly as it is in the file.'),
      new_string: z.string().max(FILE_LIMITS.hostTextBytes).describe('Literal replacement text. Use an empty string to delete the match.'),
      replace_all: z.boolean().optional().describe('Replace every match. Defaults to false; then old_string must appear exactly once.')
    }).strict(),
    output: z.string(),
    execute: async input => {
      if (input.old_string === input.new_string) throw refusal('INVALID_INPUT', 'old_string and new_string are the same; nothing would change.')
      const target = resolveTarget(access, input.file_path)
      const observed = seen.get(chatId, target.absolute)
      if (!observed) throw refusal('NOT_READ', `${target.display} has not been read in this conversation. Read it, then retry the edit.`)
      const current = await hostRead(invoke, target)
      if (current.baseline.hash !== observed.hash) throw refusal('STALE_FILE', `${target.display} changed since you last read it. Read it again, then retry the edit.`)
      if (looksBinary(current.content)) throw refusal('BINARY_FILE', `${target.display} is a binary file and cannot be edited as text.`)
      const endings = lineEndings(current.content)
      const edited = applyLiteralEdit(normalize(current.content), input.old_string, input.new_string, input.replace_all ?? false, target.display)
      const baseline = written(target, await hostWrite(target, restore(edited.content, endings), current.baseline), false)
      seen.set(chatId, target.absolute, baseline)
      return input.replace_all ? `The file ${target.display} has been updated. All ${edited.replacements} occurrences were replaced.` : `The file ${target.display} has been updated successfully.`
    }
  })
}
