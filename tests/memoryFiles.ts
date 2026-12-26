import type { StoreFiles } from '../src/backend/persistence/files'
import { ChatCache, ChatStore } from '../src/backend/persistence/chatStore'
import { ChannelCache, ChannelStore } from '../src/backend/persistence/channelStore'

/** An in-memory file tree with the stores' file operations; `reads` counts reads and the bytes they returned. */
export function memoryFiles() {
  const files = new Map<string, Uint8Array>()
  const folders = new Set<string>()
  const encoder = new TextEncoder(), decoder = new TextDecoder()
  const reads = { count: 0, bytes: 0 }
  const parents = (file: string) => { for (let at = file.lastIndexOf('/'); at > 0; at = file.lastIndexOf('/', at - 1)) folders.add(file.slice(0, at)) }
  const under = (dir: string) => (key: string) => key === dir || key.startsWith(`${dir}/`)
  // Times count the changes, one per millisecond. As on a disk, a folder's own time changes when an entry of it is replaced, added or removed, not when a file in it grows.
  const times = new Map<string, number>()
  let clock = 0
  const touch = (...paths: string[]) => { clock++; for (const path of paths) times.set(path, clock) }
  const folderOf = (file: string) => file.slice(0, file.lastIndexOf('/'))
  const api: StoreFiles & { files: Map<string, Uint8Array>; reads: typeof reads; text(file: string): string | undefined; tree(dir: string): string[] } = {
    files, reads,
    text: file => { const bytes = files.get(file); return bytes ? decoder.decode(bytes) : undefined },
    tree: dir => [...files.keys()].filter(under(dir)).map(key => key.slice(dir.length + 1)).sort(),
    read: async file => { const bytes = files.get(file); if (!bytes) return null; reads.count++; reads.bytes += bytes.length; return decoder.decode(bytes) },
    readFrom: async (file, offset) => {
      const bytes = files.get(file)
      if (!bytes) return null
      reads.count++
      const slice = offset < bytes.length ? bytes.subarray(offset) : new Uint8Array()
      reads.bytes += slice.length
      return { text: decoder.decode(slice), end: bytes.length }
    },
    write: async (file, text) => { parents(file); files.set(file, encoder.encode(text)); touch(file, folderOf(file)) },
    append: async (file, text) => { parents(file); if (files.has(file)) touch(file); else touch(file, folderOf(file)); const before = files.get(file) ?? new Uint8Array(), add = encoder.encode(text), next = new Uint8Array(before.length + add.length); next.set(before); next.set(add, before.length); files.set(file, next) },
    list: async dir => {
      const names = new Map<string, 'file' | 'directory'>()
      for (const key of files.keys()) if (key.startsWith(`${dir}/`)) { const rest = key.slice(dir.length + 1); names.set(rest.split('/')[0], rest.includes('/') ? 'directory' : 'file') }
      for (const key of folders) if (key.startsWith(`${dir}/`) && !key.slice(dir.length + 1).includes('/')) names.set(key.slice(dir.length + 1), 'directory')
      return [...names].map(([name, kind]) => ({ name, kind, mtimeMs: times.get(`${dir}/${name}`) ?? 0 }))
    },
    stat: async file => { const bytes = files.get(file), mtimeMs = times.get(file) ?? 0; if (bytes) return { size: bytes.length, mtimeMs }; return [...files.keys(), ...folders].some(under(file)) ? { size: 0, mtimeMs } : null },
    move: async (from, to) => {
      for (const key of [...files.keys()].filter(under(from))) { const bytes = files.get(key)!; files.delete(key); times.delete(key); const next = to + key.slice(from.length); parents(next); files.set(next, bytes); touch(next, folderOf(next)) }
      for (const key of [...folders].filter(under(from))) { folders.delete(key); times.delete(key); folders.add(to + key.slice(from.length)) }
      touch(folderOf(from), folderOf(to))
    },
    remove: async target => { for (const key of [...files.keys()].filter(under(target))) { files.delete(key); times.delete(key) } for (const key of [...folders].filter(under(target))) { folders.delete(key); times.delete(key) } touch(folderOf(target)) }
  }
  return api
}

/**
 * A chat store over memory files for the realm `/realm`. An operation's API in a test may carry its own `files` (for example
 * `guarded(...)` over the same memory) to stand for that operation's grants; otherwise it writes the shared memory.
 */
export function memoryStore(files = memoryFiles()) {
  return Object.assign(new ChatStore(files, '/realm', new ChatCache(), () => {}, api => (api as { files?: StoreFiles }).files ?? files), { memory: files })
}

/** The same files, refusing every write while `refuse()` returns an error (a revoked or cancelled operation). */
export function guarded(files: StoreFiles, refuse: () => Error | undefined): StoreFiles {
  const check = () => { const error = refuse(); if (error) throw error }
  return { ...files, write: async (file, text) => { check(); return files.write(file, text) }, append: async (file, text) => { check(); return files.append(file, text) }, move: async (from, to) => { check(); return files.move(from, to) }, remove: async target => { check(); return files.remove(target) } }
}

/** A channel store over memory files (shared with a chat store when given the same files). */
export function memoryChannels(files = memoryFiles()) {
  return Object.assign(new ChannelStore(files, '/realm', new ChannelCache()), { memory: files })
}
