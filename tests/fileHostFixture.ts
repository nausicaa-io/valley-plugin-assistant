import path from 'path-browserify'
import type { FileAccess, HostInvoke } from '../src/backend/tools/files'

/**
 * Valley's guarded project file commands (`projects.read`, `projects.list`, `projects.write`, `projects.openFile`) over an
 * in-memory disk, with the host's refusals in the host's own words (capabilities/projectRoots.ts and documents/textFile.ts):
 * Guard denies ("Blocked by Guards: …", `.valley/` is a platform-blocked path), unsaved editor buffers, the 4 MB text limit
 * (also the answer for a folder), ENOENT/ENOTDIR, and baseline conflicts on writes. Every call is recorded.
 */
export function fileHost(options: { mode?: 'realm' | 'full'; denied?: string[] } = {}) {
  const files = new Map<string, string>(), folders = new Set<string>(['/', '/realm', '/projects', '/projects/fern'])
  const dirty = new Set<string>(), denied = new Set(options.denied ?? [])
  const calls: Array<{ command: string; input: Record<string, unknown> }> = []
  let version = 0
  const state = { lostWrite: false }
  const mtimes = new Map<string, number>()
  const roots: Record<string, string> = { 'realm-root': '/realm', 'full-root': '/', 'fern-root': '/projects/fern' }
  const hash = (text: string) => { let value = 0x811c9dc5; for (const character of text) { value ^= character.codePointAt(0)!; value = Math.imul(value, 16777619) >>> 0 } return value.toString(16).padStart(40, '0') }
  const baseline = (file: string) => ({ hash: hash(files.get(file)!), size: new TextEncoder().encode(files.get(file)!).length, mtimeMs: mtimes.get(file) ?? 0 })
  const put = (file: string, text: string) => { files.set(file, text); mtimes.set(file, ++version); for (let parent = path.dirname(file); parent !== '/'; parent = path.dirname(parent)) folders.add(parent) }
  const resolve = (input: Record<string, unknown>) => {
    const root = roots[String(input.rootId)]
    if (!root) throw new Error('Project folder access was revoked')
    const relative = String(input.path)
    if (relative.split('/').includes('..') || path.isAbsolute(relative)) throw new Error('Invalid path')
    return path.join(root, relative)
  }
  const guard = (file: string, verb: string) => {
    const realmRelative = path.relative('/realm', file)
    if (realmRelative === '.valley' || realmRelative.startsWith('.valley/')) throw Object.assign(new Error(`Blocked by Guards: ${verb} .valley is blocked by the platform`), { outcome: 'not-applied' })
    if ([...denied].some(prefix => file === prefix || file.startsWith(`${prefix}/`))) throw Object.assign(new Error(`Blocked by Guards: ${verb} denied by a file rule`), { outcome: 'not-applied' })
  }
  const invoke = (async (command: string, input: Record<string, unknown>) => {
    calls.push({ command, input })
    const file = resolve(input)
    if (command === 'projects.list') {
      guard(file, 'list')
      if (files.has(file)) throw Object.assign(new Error(`ENOTDIR: not a directory, scandir '${file}'`), { outcome: 'not-applied' })
      if (!folders.has(file)) throw Object.assign(new Error(`ENOENT: no such file or directory, scandir '${file}'`), { outcome: 'not-applied' })
      const names = new Map<string, 'file' | 'directory'>()
      for (const key of files.keys()) if (path.dirname(key) === file) names.set(path.basename(key), 'file')
      for (const key of folders) if (key !== file && path.dirname(key) === file) names.set(path.basename(key), 'directory')
      return [...names].map(([name, kind]) => ({ name, kind }))
    }
    if (command === 'projects.read') {
      guard(file, 'read')
      if (folders.has(file)) throw Object.assign(new Error('Project text reads are limited to 4 MB'), { outcome: 'not-applied' })
      if (!files.has(file)) throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${file}'`), { outcome: 'not-applied' })
      if (files.get(file)!.length > 4 * 1024 * 1024) throw Object.assign(new Error('Project text reads are limited to 4 MB'), { outcome: 'not-applied' })
      return { path: file, content: files.get(file), baseline: baseline(file) }
    }
    if (command === 'projects.openFile') {
      guard(file, 'read')
      if (!files.has(file)) throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${file}'`), { outcome: 'not-applied' })
      return { handle: `handle:${file}`, name: path.basename(file), size: files.get(file)!.length }
    }
    if (command === 'projects.write') {
      guard(file, 'write')
      if (!folders.has(path.dirname(file))) throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${path.dirname(file)}'`), { outcome: 'not-applied' })
      if (dirty.has(file)) throw Object.assign(new Error('This project file has an unsaved editor buffer'), { outcome: 'not-applied' })
      if (state.lostWrite) { state.lostWrite = false; put(file, String(input.content)); throw new Error('Plugin request timed out') }
      const expected = input.expected as { hash: string } | null
      if (expected === null && files.has(file)) return { ok: false, reason: 'conflict', current: baseline(file) }
      if (expected && (!files.has(file) || baseline(file).hash !== expected.hash)) return { ok: false, reason: 'conflict', current: files.has(file) ? baseline(file) : null }
      put(file, String(input.content))
      return { ok: true, baseline: baseline(file) }
    }
    throw new Error(`Unknown project operation ${command}`)
  }) as HostInvoke
  const mode = options.mode ?? 'realm'
  const access: FileAccess = { mode, root: mode === 'full' ? { id: 'full-root', path: '/' } : { id: 'realm-root', path: '/realm' }, cwd: '/realm', home: '/home/fern', realm: '/realm', folders: [{ id: 'fern-root', path: '/projects/fern' }] }
  return {
    files, folders, dirty, calls, access, invoke, state,
    put, folder: (dir: string) => { for (let parent = dir; parent !== '/'; parent = path.dirname(parent)) folders.add(parent) },
    /** Changes a file outside the conversation (another editor, a sync). */
    touch: (file: string, text: string) => put(file, text)
  }
}
