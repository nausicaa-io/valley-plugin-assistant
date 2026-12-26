import type { PluginBackendOperationContext } from '@valley/plugin-sdk'
import * as fs from '../filesystem'
import { backendApi } from '../runtime'

type OwnerApi = Pick<PluginBackendOperationContext['api'], 'storage'>

/** The file operations the Assistant's stores need. Paths are absolute virtual paths (`<realm>/.valley/plugins/data/<plugin id>/…`). */
export interface StoreFiles {
  read(file: string): Promise<string | null>
  /** The text from byte `offset` to the end and the end offset; null when the file is missing. */
  readFrom(file: string, offset: number): Promise<{ text: string; end: number } | null>
  /** Replaces the file through a temporary file and a rename, so a reader never sees half of it. */
  write(file: string, text: string): Promise<void>
  append(file: string, text: string): Promise<void>
  /** The entries of a folder. The time of a folder in it changes when one of its own entries is replaced, added or removed. */
  list(dir: string): Promise<Array<{ name: string; kind: 'file' | 'directory' | 'symlink'; mtimeMs?: number }>>
  stat(file: string): Promise<{ size: number; mtimeMs: number } | null>
  move(from: string, to: string): Promise<void>
  /** Removes a file or folder; a missing one is not an error. */
  remove(target: string): Promise<void>
}

const missing = (error: unknown): boolean => (error as { code?: string } | null)?.code === 'ENOENT'

/** Files through the plugin's metadata storage grant, as the given operation (the backend's own API by default). */
export function hostFiles(api: OwnerApi = backendApi()): StoreFiles {
  const stat: StoreFiles['stat'] = async file => { try { const value = await fs.stat(file, api); return { size: value.size, mtimeMs: value.mtimeMs } } catch (error) { if (missing(error)) return null; throw error } }
  return {
    read: async file => { try { return await fs.readFile(file, 'utf8', api) } catch (error) { if (missing(error)) return null; throw error } },
    readFrom: (file, offset) => fs.readFrom(file, offset, api),
    write: (file, text) => fs.atomicWriteFile(file, text, api),
    append: async (file, text) => {
      await fs.mkdir(file.slice(0, file.lastIndexOf('/')), { recursive: true }, api)
      await fs.appendFile(file, text, 'utf8', api)
    },
    // A folder that does not exist yet lists as empty. One that cannot be read is an error: callers remove empty folders.
    list: async dir => {
      try {
        return (await fs.readdir(dir, { withFileTypes: true }, api)).map(entry => ({ name: entry.name, mtimeMs: entry.mtimeMs, kind: entry.isDirectory() ? 'directory' as const : entry.isSymbolicLink() ? 'symlink' as const : 'file' as const }))
      } catch (error) { if (missing(error) || !await stat(dir)) return []; throw error }
    },
    stat,
    move: async (from, to) => { await fs.mkdir(to.slice(0, to.lastIndexOf('/')), { recursive: true }, api); await fs.rename(from, to, api) },
    remove: target => fs.rm(target, { recursive: true, force: true }, api)
  }
}

/** One promise chain per key: work for a key runs in submission order, different keys run concurrently. */
export class KeyedQueue {
  private tails = new Map<string, Promise<unknown>>()
  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const task = (this.tails.get(key) ?? Promise.resolve()).catch(() => undefined).then(work)
    this.tails.set(key, task)
    void task.finally(() => { if (this.tails.get(key) === task) this.tails.delete(key) }).catch(() => undefined)
    return task
  }
}
