// Adapted from deepseek-harness packages/fs/tool-fs-search/src/{glob,grep,search-core}.ts @ce7073d (MIT, Copyright (c) 2026 DeepSeek): the glob and grep tools' parameters, pattern semantics (a pattern without a slash matches the file name at any depth), result shapes and caps; instead of running ripgrep they walk the folders through Valley's guarded project file commands.
import { z } from 'zod'
import path from 'path-browserify'
import type { ToolRegistry } from './registry'
import { FILE_LIMITS, SKIPPED_FOLDERS, hostList, hostRead, looksBinary, resolveTarget, type FileAccess, type FileTarget, type HostInvoke } from './files'
import { documentKind } from '../attachments/documents'

const refusal = (code: string, message: string) => Object.assign(new Error(message), { code, outcome: 'not-applied' })

/** A glob as a regular expression over `/`-separated relative paths: `**`, `*`, `?`, `{a,b}` and `[…]`. */
export function globPattern(pattern: string): RegExp {
  const glob = pattern.trim().replace(/^\.\//, '')
  if (!glob) throw refusal('INVALID_PATTERN', 'The pattern is empty.')
  let body = '', braces = 0
  for (let index = 0; index < glob.length; index++) {
    const character = glob[index]
    if (character === '*' && glob[index + 1] === '*') {
      if (glob[index + 2] === '/') { body += '(?:.*/)?'; index += 2 } else { body += '.*'; index++ }
    } else if (character === '*') body += '[^/]*'
    else if (character === '?') body += '[^/]'
    else if (character === '{') { braces++; body += '(?:' }
    else if (character === '}' && braces) { braces--; body += ')' }
    else if (character === ',' && braces) body += '|'
    else if (character === '[') {
      const end = glob.indexOf(']', index + 1)
      if (end < 0) { body += '\\['; continue }
      const set = glob.slice(index + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')
      body += `[${set}]`; index = end
    } else body += character.replace(/[\\^$.|+()[\]{}]/g, '\\$&')
  }
  if (braces) throw refusal('INVALID_PATTERN', `The pattern ${pattern} has an unclosed {.`)
  return new RegExp(`^${body}$`)
}

/** Whether a path relative to the search folder matches: a pattern without `/` matches the file name at any depth. */
export function globMatcher(pattern: string): (relative: string) => boolean {
  const regex = globPattern(pattern), byName = !pattern.replace(/^\.\//, '').includes('/')
  return relative => regex.test(byName ? path.basename(relative) : relative)
}

interface Walked { files: Array<{ relative: string; target: FileTarget }>; unreadable: number; stopped?: string }
/** Breadth-first through the folders below `base`, each listing through the host; folders Guards refuse are counted, not fatal. */
async function walk(invoke: HostInvoke, access: FileAccess, base: FileTarget, cancellation?: { throwIfAborted(): void }): Promise<Walked> {
  const files: Walked['files'] = [], queue = [''], result: Walked = { files, unreadable: 0 }
  let folders = 0, entries = 0
  while (queue.length) {
    cancellation?.throwIfAborted()
    if (folders >= FILE_LIMITS.walkFolders) { result.stopped = `The search stopped after ${folders} folders; give a narrower path.`; break }
    const relative = queue.shift()!
    const folder = relative ? resolveTarget(access, path.join(base.absolute, relative)) : base
    folders++
    let listed
    try { listed = await hostList(invoke, folder) } catch (error) { if (!relative) throw error; result.unreadable++; continue }
    for (const entry of listed.sort((a, b) => a.name.localeCompare(b.name))) {
      if (++entries > FILE_LIMITS.walkEntries) { result.stopped = `The search stopped after ${FILE_LIMITS.walkEntries} entries; give a narrower path.`; return result }
      const child = relative ? `${relative}/${entry.name}` : entry.name
      if (entry.kind === 'directory') { if (!SKIPPED_FOLDERS.has(entry.name)) queue.push(child) }
      else if (entry.kind === 'file') files.push({ relative: child, target: resolveTarget(access, path.join(base.absolute, child)) })
    }
  }
  return result
}

const notes = (walked: Walked) => [walked.unreadable ? `${walked.unreadable} folder(s) could not be listed (Guards or permissions).` : '', walked.stopped ?? ''].filter(Boolean)

export function registerFileSearchTools(registry: ToolRegistry, options: { access: FileAccess; invoke: HostInvoke }): void {
  const { access, invoke } = options
  const folderHint = 'Folder to search in; defaults to the working directory. Relative to the working directory, absolute, or starting with ~/.'

  registry.register({
    name: 'glob', group: 'reading', effect: 'read', timeoutMs: 120000, requiredCapabilities: [], guardTargets: () => [],
    description: `Find files (not folders) whose paths match a glob pattern, such as "**/*.md" or "notes/*.txt". Returns up to ${FILE_LIMITS.globResults} paths sorted by path, relative to the working directory. Skips ${[...SKIPPED_FOLDERS].join(', ')}. Use this, not terminal commands such as find or ls -R, to discover files.`,
    parameters: z.object({
      pattern: z.string().min(1).max(1024).describe('Glob pattern. A pattern with no "/" matches the file name at any depth, so "*.md" searches the whole tree; include a "/" to anchor the depth.'),
      path: z.string().max(4096).optional().describe(folderHint)
    }).strict(),
    output: z.string(),
    execute: async (input, context) => {
      const matches = globMatcher(input.pattern), base = resolveTarget(access, input.path?.trim() || '.')
      const walked = await walk(invoke, access, base, context.operation.cancellation)
      const found = walked.files.filter(file => matches(file.relative)).map(file => file.target.display).sort((a, b) => a.localeCompare(b))
      const shown = found.slice(0, FILE_LIMITS.globResults)
      const footer = [found.length > shown.length ? `(Showing ${shown.length} of ${found.length} paths. Narrow pattern or path to see more.)` : '', ...notes(walked).map(note => `(${note})`)].filter(Boolean).join('\n')
      return [shown.length ? shown.join('\n') : 'No files found', footer].filter(Boolean).join('\n\n')
    }
  })

  registry.register({
    name: 'grep', group: 'reading', effect: 'read', timeoutMs: 300000, requiredCapabilities: [], guardTargets: () => [],
    description: `Search the contents of text files with a regular expression (JavaScript syntax). Returns matching lines with line numbers, grouped by file, up to ${FILE_LIMITS.grepMatches} matches, optionally with context lines. Use this, not terminal grep or rg, to search file contents; then read a matched file for more.`,
    parameters: z.object({
      pattern: z.string().min(1).max(1024).describe('Regular expression to search for.'),
      path: z.string().max(4096).optional().describe(`File or ${folderHint.charAt(0).toLowerCase()}${folderHint.slice(1)}`),
      include: z.string().max(1024).optional().describe('One glob filter for which files to search, such as "*.md" or "*.{ts,tsx}".'),
      ignore_case: z.boolean().optional().describe('Match without regard to case. Defaults to false.'),
      context: z.number().int().min(0).max(FILE_LIMITS.grepContext).optional().describe(`Lines of context before and after each match (0 to ${FILE_LIMITS.grepContext}). Defaults to 0.`)
    }).strict(),
    output: z.string(),
    execute: async (input, context) => {
      let regex: RegExp
      try { regex = new RegExp(input.pattern, input.ignore_case ? 'i' : '') } catch (error) { throw refusal('INVALID_PATTERN', `The pattern is not a valid regular expression: ${(error as Error).message}`) }
      const include = input.include ? globMatcher(input.include) : undefined
      const base = resolveTarget(access, input.path?.trim() || '.')
      // A file path searches that file; anything else is walked as a folder.
      let walked: Walked
      try { walked = await walk(invoke, access, base, context.operation.cancellation) }
      catch (error) { if ((error as { code?: string }).code !== 'NOT_A_FOLDER') throw error; walked = { files: [{ relative: path.basename(base.absolute), target: base }], unreadable: 0 } }
      const candidates = walked.files.filter(file => (!include || include(file.relative)) && ['text', 'unknown'].includes(documentKind(file.relative))).sort((a, b) => a.target.display.localeCompare(b.target.display))
      const around = input.context ?? 0, groups: string[] = []
      let matched = 0, shown = 0, read = 0, skipped = 0, files = 0
      for (const file of candidates) {
        if (read >= FILE_LIMITS.grepFiles) { walked.stopped = `The search read ${read} files and stopped; give a narrower path or include.`; break }
        read++
        let content: string
        try { content = (await hostRead(invoke, file.target)).content } catch { skipped++; continue }
        if (looksBinary(content)) continue
        const lines = content.split('\n').map(line => line.endsWith('\r') ? line.slice(0, -1) : line)
        if (lines.at(-1) === '') lines.pop()
        const hits = lines.flatMap((line, index) => regex.test(line) ? [index] : [])
        if (!hits.length) continue
        files++; matched += hits.length
        if (shown >= FILE_LIMITS.grepMatches) continue
        const take = hits.slice(0, FILE_LIMITS.grepMatches - shown)
        shown += take.length
        const marks = new Set(take), visible = new Set<number>()
        for (const hit of take) for (let index = Math.max(0, hit - around); index <= Math.min(lines.length - 1, hit + around); index++) visible.add(index)
        const rows: string[] = []
        let last = -2
        for (const index of [...visible].sort((a, b) => a - b)) {
          if (around && last >= 0 && index > last + 1) rows.push('--')
          const text = lines[index].length > FILE_LIMITS.grepLineChars ? `${lines[index].slice(0, FILE_LIMITS.grepLineChars)} (line truncated)` : lines[index]
          rows.push(marks.has(index) ? `Line ${index + 1}: ${text}` : `Line ${index + 1}- ${text}`)
          last = index
        }
        groups.push(`${file.target.display}\n${rows.join('\n')}`)
      }
      const footer = [shown < matched ? `(Showing ${shown} of ${matched} matches. Narrow pattern, path or include to see more.)` : '', skipped ? `(${skipped} file(s) could not be read: Guards, size or permissions.)` : '', ...notes(walked).map(note => `(${note})`)].filter(Boolean).join('\n')
      if (!matched) return ['No matches found', footer].filter(Boolean).join('\n\n')
      return [`Found ${matched} ${matched === 1 ? 'match' : 'matches'} in ${files} ${files === 1 ? 'file' : 'files'}`, groups.join('\n\n'), footer].filter(Boolean).join('\n\n')
    }
  })
}
