// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { valleyCancellationOf } from '@valley/plugin-sdk/valleyCancellation'
import type { ToolExecutionContext } from '../src/contracts/tools'
import { ToolRegistry } from '../src/backend/tools/registry'
import { ToolExecutor } from '../src/backend/tools/executor'
import { FILE_LIMITS, FileObservations, buildWindow, registerFileTools, resolveTarget, type DocumentReader } from '../src/backend/tools/files'
import { globMatcher, globPattern, registerFileSearchTools } from '../src/backend/tools/fileSearch'
import { fileHost } from './fileHostFixture'
import { memoryStore } from './memoryFiles'

const CHAT = 'chat-fern-files'
function tools(options: Parameters<typeof fileHost>[0] = {}, readDocument?: DocumentReader) {
  const host = fileHost(options), registry = new ToolRegistry(), observations = new FileObservations()
  registerFileTools(registry, { chatId: CHAT, access: host.access, invoke: host.invoke, readDocument, observations })
  registerFileSearchTools(registry, { access: host.access, invoke: host.invoke })
  const context = { conversationId: CHAT, runId: crypto.randomUUID(), planning: false, operation: { id: 'op', cancellation: valleyCancellationOf(new AbortController()), api: {} }, state: async () => {}, approve: async () => false } as unknown as ToolExecutionContext
  const run = async (name: string, input: Record<string, unknown>) => { const tool = registry.get(name)!; return tool.execute(tool.parameters.parse(input), context) as Promise<string> }
  const refused = async (name: string, input: Record<string, unknown>) => { try { await run(name, input) } catch (error) { return error as Error & { code: string; outcome: string } } throw new Error(`${name} was not refused`) }
  return { host, registry, observations, run, refused, context }
}
const lines = (count: number, text = (index: number) => `line ${index}`) => Array.from({ length: count }, (_, index) => text(index + 1)).join('\n') + '\n'

describe('the file tools offered to the model', () => {
  it('are DeepSeek\'s six file tools with their parameters, reading ones allowed while planning', () => {
    const { registry } = tools()
    const offered = registry.descriptors(new Set())
    expect(offered.map(tool => tool.name)).toEqual(['read', 'list', 'write', 'edit', 'glob', 'grep'])
    expect(registry.descriptors(new Set(), true).map(tool => tool.name)).toEqual(['read', 'list', 'glob', 'grep'])
    const parameters = (name: string) => Object.keys((offered.find(tool => tool.name === name)!.parameters as { properties: Record<string, unknown> }).properties)
    expect(parameters('read')).toEqual(['file_path', 'offset', 'limit'])
    expect(parameters('edit')).toEqual(['file_path', 'old_string', 'new_string', 'replace_all'])
    expect(parameters('write')).toEqual(['file_path', 'content'])
    expect(parameters('grep')).toEqual(['pattern', 'path', 'include', 'ignore_case', 'context'])
    expect(offered.find(tool => tool.name === 'read')!.description).toContain('not terminal commands such as cat or head')
  })
})

describe('read', () => {
  it('returns line-numbered content in the DeepSeek envelope through projects.read, and records what was read', async () => {
    const { host, run, observations } = tools()
    host.put('/realm/Readme.md', '# Development realm\n\nGrüße aus dem Farn.\n')
    expect(await run('read', { file_path: 'Readme.md' })).toBe('<path>Readme.md</path>\n<type>file</type>\n<content>\n1: # Development realm\n2: \n3: Grüße aus dem Farn.\n\n(End of file - total 3 lines)\n</content>')
    expect(host.calls).toEqual([{ command: 'projects.read', input: { rootId: 'realm-root', path: 'Readme.md' } }])
    expect(observations.get(CHAT, '/realm/Readme.md')?.hash).toMatch(/^[0-9a-f]{40}$/)
  })

  it('pages with offset and limit, stops at its byte cap, cuts long lines and refuses an offset past the end', async () => {
    const { host, run, refused } = tools()
    host.put('/realm/long.md', lines(2500))
    expect(await run('read', { file_path: 'long.md' })).toContain(`(Showing lines 1-${FILE_LIMITS.readLines} of 2500. Use offset=${FILE_LIMITS.readLines + 1} to continue.)`)
    const page = await run('read', { file_path: 'long.md', offset: 2401, limit: 50 })
    expect(page).toContain('2401: line 2401\n')
    expect(page).toContain('(Showing lines 2401-2450 of 2500. Use offset=2451 to continue.)')
    expect(await run('read', { file_path: 'long.md', offset: 2451 })).toContain('(End of file - total 2500 lines)')
    expect((await refused('read', { file_path: 'long.md', offset: 2600 })).message).toBe('offset 2600 is out of range for long.md (2500 lines).')
    host.put('/realm/wide.md', lines(200, () => 'x'.repeat(1000)))
    const capped = await run('read', { file_path: 'wide.md' })
    expect(capped).toMatch(/\(Output capped\. Showing lines 1-\d+\. Use offset=\d+ to continue\.\)/)
    expect(new TextEncoder().encode(capped).length).toBeLessThan(FILE_LIMITS.readBytes + 1024)
    expect(buildWindow('y'.repeat(FILE_LIMITS.readLineChars + 5), { offset: 1, limit: 1 }, 'one.md').lines[0].text).toBe(`${'y'.repeat(FILE_LIMITS.readLineChars)}... (line truncated to ${FILE_LIMITS.readLineChars} chars)`)
  })

  it('refuses a binary file, names a folder, and reads documents through the attachment readers', async () => {
    const readDocument = vi.fn<DocumentReader>(async target => ({ attachmentId: 'a1b2', fileName: target.path, text: 'Page 1: Äpfel', nextPage: 11 }))
    const { host, run, refused } = tools({}, readDocument)
    host.put('/realm/blob.bin', 'PK\u0003\u0004\u0000\u0000binary')
    expect(await refused('read', { file_path: 'blob.bin' })).toMatchObject({ code: 'BINARY_FILE', message: 'blob.bin is a binary file and cannot be shown as text.', outcome: 'not-applied' })
    host.folder('/realm/notes')
    expect(await refused('read', { file_path: 'notes' })).toMatchObject({ code: 'NOT_A_FILE', message: 'notes is a folder. Use list to see what it holds.' })
    host.put('/realm/report.pdf', '%PDF-1.7')
    const document = await run('read', { file_path: 'report.pdf' })
    expect(readDocument).toHaveBeenCalledWith(expect.objectContaining({ rootId: 'realm-root', path: 'report.pdf' }))
    expect(document).toContain('<type>pdf</type>\n<attachment>a1b2</attachment>')
    expect(document).toContain('attachment_read with id a1b2 and startPage 11')
  })
})

describe('where the file tools may go', () => {
  it('stays in the realm and the project\'s folders under Realm only, and says how to reach the rest', async () => {
    const { host, run, refused } = tools()
    expect(resolveTarget(host.access, '/realm/notes/a.md')).toMatchObject({ rootId: 'realm-root', path: 'notes/a.md', display: 'notes/a.md' })
    expect(resolveTarget(host.access, '/projects/fern/src/app.ts')).toMatchObject({ rootId: 'fern-root', path: 'src/app.ts', display: '/projects/fern/src/app.ts' })
    host.put('/projects/fern/src/app.ts', 'export const fern = 1\n')
    expect(await run('read', { file_path: '/projects/fern/src/app.ts' })).toContain('1: export const fern = 1')
    const outside = await refused('read', { file_path: '/etc/hosts' })
    expect(outside).toMatchObject({ code: 'ACCESS_REQUIRED', outcome: 'not-applied' })
    expect(outside.message).toBe('/etc/hosts is outside the realm and the project\'s folders. This conversation has Realm only access; files elsewhere need Full access, which the user can switch on under the composer.')
    expect((await refused('read', { file_path: '../outside.md' })).code).toBe('ACCESS_REQUIRED')
    expect(host.calls.some(call => String(call.input.path).includes('etc'))).toBe(false)
  })

  it('reaches any path under Full access through the access root, and home paths with ~/', async () => {
    const { host, run } = tools({ mode: 'full' })
    host.put('/home/fern/garden.txt', 'Moos\n')
    expect(await run('read', { file_path: '~/garden.txt' })).toContain('<path>/home/fern/garden.txt</path>')
    expect(host.calls.at(-1)).toEqual({ command: 'projects.read', input: { rootId: 'full-root', path: 'home/fern/garden.txt' } })
  })

  it('reports Guard denies, .valley/ and unsaved editors in plain words, as the host decides them', async () => {
    const { host, run, refused } = tools({ denied: ['/realm/private'] })
    host.put('/realm/private/diary.md', 'secret\n')
    expect(await refused('read', { file_path: 'private/diary.md' })).toMatchObject({ code: 'GUARD_DENIED', message: 'Valley\'s Guards do not allow reading private/diary.md: read denied by a file rule', outcome: 'not-applied' })
    host.put('/realm/.valley/settings/app.json', '{}')
    expect(await refused('read', { file_path: '.valley/settings/app.json' })).toMatchObject({ code: 'GUARD_DENIED', message: 'Valley\'s Guards do not allow reading .valley/settings/app.json: read .valley is blocked by the platform' })
    host.put('/realm/open.md', 'draft\n')
    await run('read', { file_path: 'open.md' })
    host.dirty.add('/realm/open.md')
    expect(await refused('write', { file_path: 'open.md', content: 'new' })).toMatchObject({ code: 'UNSAVED_EDITOR', message: 'open.md has unsaved changes in an open editor. Ask the user to save or close it, then try again.', outcome: 'not-applied' })
    expect(host.files.get('/realm/open.md')).toBe('draft\n')
    expect(await refused('read', { file_path: 'missing.md' })).toMatchObject({ code: 'NOT_FOUND', message: 'missing.md does not exist.' })
  })
})

describe('write and edit', () => {
  it('creates a new file, refuses to overwrite an unread one and replaces it after a read', async () => {
    const { host, run, refused } = tools()
    expect(await run('write', { file_path: 'notes/new.md', content: 'erste Zeile' }).catch(error => error.code)).toBe('NOT_FOUND')
    host.folder('/realm/notes')
    expect(await run('write', { file_path: 'notes/new.md', content: 'erste Zeile' })).toContain('Created file')
    expect(host.files.get('/realm/notes/new.md')).toBe('erste Zeile')
    host.put('/realm/notes/old.md', 'alt\n')
    expect(await refused('write', { file_path: 'notes/old.md', content: 'neu' })).toMatchObject({ code: 'STALE_FILE', message: 'notes/old.md already exists. Read it first, then write it again, or use edit for a targeted change.' })
    await run('read', { file_path: 'notes/old.md' })
    expect(await run('write', { file_path: 'notes/old.md', content: 'neu' })).toContain('Updated file')
    expect(host.files.get('/realm/notes/old.md')).toBe('neu')
  })

  it('edits only after a read, refuses a stale read, a missing or ambiguous match, and keeps CRLF line endings', async () => {
    const { host, run, refused } = tools()
    host.put('/realm/beds.md', 'North bed\r\nSouth bed\r\nSouth bed\r\n')
    expect(await refused('edit', { file_path: 'beds.md', old_string: 'North', new_string: 'East' })).toMatchObject({ code: 'NOT_READ', message: 'beds.md has not been read in this conversation. Read it, then retry the edit.' })
    await run('read', { file_path: 'beds.md' })
    expect((await refused('edit', { file_path: 'beds.md', old_string: 'South bed', new_string: 'West bed' })).code).toBe('EDIT_AMBIGUOUS')
    expect((await refused('edit', { file_path: 'beds.md', old_string: 'Herb bed', new_string: 'Mint bed' })).code).toBe('EDIT_NOT_FOUND')
    expect(await run('edit', { file_path: 'beds.md', old_string: 'North bed\nSouth', new_string: 'East bed\nSouth' })).toBe('The file beds.md has been updated successfully.')
    expect(host.files.get('/realm/beds.md')).toBe('East bed\r\nSouth bed\r\nSouth bed\r\n')
    expect(await run('edit', { file_path: 'beds.md', old_string: 'South bed', new_string: 'West bed', replace_all: true })).toBe('The file beds.md has been updated. All 2 occurrences were replaced.')
    host.touch('/realm/beds.md', 'Changed elsewhere\n')
    expect(await refused('edit', { file_path: 'beds.md', old_string: 'Changed', new_string: 'Edited' })).toMatchObject({ code: 'STALE_FILE', message: 'beds.md changed since you last read it. Read it again, then retry the edit.' })
    expect(host.files.get('/realm/beds.md')).toBe('Changed elsewhere\n')
  })

  it('never replays a write whose outcome stayed unknown: the executor records it and refuses the same call again', async () => {
    const { host, registry, context, run } = tools()
    const store = memoryStore(), executor = new ToolExecutor(registry, store)
    host.put('/realm/log.md', 'eins\n')
    await run('read', { file_path: 'log.md' })
    host.state.lostWrite = true
    const operation = { ...context.operation, api: { policy: { read: async () => ({ dangerousMode: { enabled: false, scope: 'off' }, tools: {}, commands: {}, files: {} }) } } }
    const first = await executor.execute({ id: 'w1', name: 'write', arguments: { file_path: 'log.md', content: 'zwei' } }, { ...context, operation } as ToolExecutionContext)
    expect(first).toMatchObject({ success: false, error: { outcomeUnknown: true } })
    const again = await executor.execute({ id: 'w2', name: 'write', arguments: { file_path: 'log.md', content: 'zwei' } }, { ...context, operation } as ToolExecutionContext)
    expect(again).toMatchObject({ success: false, error: { code: 'UNKNOWN_PREVIOUS_OUTCOME', outcomeUnknown: true } })
    expect(host.calls.filter(call => call.command === 'projects.write')).toHaveLength(1)
    const denied = await executor.execute({ id: 'r1', name: 'read', arguments: { file_path: '/etc/passwd' } }, { ...context, operation } as ToolExecutionContext)
    expect(denied).toMatchObject({ success: false, error: { code: 'ACCESS_REQUIRED', recoverable: true } })
  })
})

describe('list, glob and grep', () => {
  function garden() {
    const fixture = tools()
    fixture.host.put('/realm/Readme.md', '# Garden\n')
    fixture.host.put('/realm/notes/ferns.md', 'Ferns like shade.\nMoss too.\n')
    fixture.host.put('/realm/notes/deep/moss.md', 'moss grows\n')
    fixture.host.put('/realm/notes/deep/plan.txt', 'Plan: water the FERNS weekly\n')
    fixture.host.put('/realm/.git/config', 'ferns in git')
    fixture.host.put('/realm/node_modules/pkg/ferns.md', 'ferns in dependencies')
    fixture.host.put('/realm/.valley/settings.md', 'ferns in settings')
    fixture.host.put('/realm/.archive/old-ferns.md', 'old ferns\n')
    return fixture
  }

  it('lists a folder with folders first', async () => {
    const { run, refused, host } = garden()
    expect(await run('list', {})).toBe('<path>.</path>\n<type>directory</type>\n<entries>\n.archive/\n.git/\n.valley/\nnode_modules/\nnotes/\nReadme.md\n\n(6 entries)\n</entries>')
    expect(await run('list', { path: 'notes' })).toContain('deep/\nferns.md')
    expect((await refused('list', { path: 'Readme.md' })).code).toBe('NOT_A_FOLDER')
    expect(host.calls.every(call => call.command === 'projects.list')).toBe(true)
  })

  it('finds files by glob at any depth or anchored, skipping version control, dependencies and .valley', async () => {
    const { run } = garden()
    expect(await run('glob', { pattern: '*.md' })).toBe('.archive/old-ferns.md\nnotes/deep/moss.md\nnotes/ferns.md\nReadme.md')
    expect(await run('glob', { pattern: 'notes/*.md' })).toBe('notes/ferns.md')
    expect(await run('glob', { pattern: '**/*.{md,txt}', path: 'notes/deep' })).toBe('notes/deep/moss.md\nnotes/deep/plan.txt')
    expect(await run('glob', { pattern: '*.pdf' })).toBe('No files found')
    expect(globMatcher('notes/**/*.md')('notes/a/b/c.md')).toBe(true)
    expect(globPattern('[!a]?.md').test('bc.md')).toBe(true)
  })

  it('searches contents by regular expression with context lines, a filter and case folding, within its caps', async () => {
    const { run, refused, host } = garden()
    expect(await run('grep', { pattern: 'ferns', ignore_case: true })).toBe('Found 3 matches in 3 files\n\n.archive/old-ferns.md\nLine 1: old ferns\n\nnotes/deep/plan.txt\nLine 1: Plan: water the FERNS weekly\n\nnotes/ferns.md\nLine 1: Ferns like shade.')
    expect(await run('grep', { pattern: 'Moss', path: 'notes', include: '*.md', context: 1 })).toBe('Found 1 match in 1 file\n\nnotes/ferns.md\nLine 1- Ferns like shade.\nLine 2: Moss too.')
    expect(await run('grep', { pattern: 'grows', path: 'notes/deep/moss.md' })).toBe('Found 1 match in 1 file\n\nnotes/deep/moss.md\nLine 1: moss grows')
    expect(await run('grep', { pattern: 'cactus' })).toBe('No matches found')
    expect((await refused('grep', { pattern: '([' })).code).toBe('INVALID_PATTERN')
    host.put('/realm/many.md', lines(400, index => `match ${index}`))
    const capped = await run('grep', { pattern: 'match \\d', path: 'many.md' })
    expect(capped).toContain(`(Showing ${FILE_LIMITS.grepMatches} of 400 matches. Narrow pattern, path or include to see more.)`)
    expect(capped.split('\n').filter(line => line.startsWith('Line ')).length).toBe(FILE_LIMITS.grepMatches)
    expect(host.calls.some(call => String(call.input.path).startsWith('.valley') || String(call.input.path).includes('node_modules'))).toBe(false)
  })

  it('counts folders Guards refuse instead of failing the whole search', async () => {
    const fixture = tools({ denied: ['/realm/private'] })
    fixture.host.put('/realm/private/diary.md', 'ferns\n')
    fixture.host.put('/realm/open.md', 'ferns\n')
    expect(await fixture.run('grep', { pattern: 'ferns' })).toBe('Found 1 match in 1 file\n\nopen.md\nLine 1: ferns\n\n(1 folder(s) could not be listed (Guards or permissions).)')
  })
})
