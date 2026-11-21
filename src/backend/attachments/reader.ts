import type { PluginBackendOperationContext } from '@valley/plugin-sdk'
import type { PluginWasmHandle } from '@valley/plugin-sdk/pluginWasm'
import { backendApi } from '../runtime'

type OwnerApi = PluginBackendOperationContext['api']

/** The reader module (`src/wasm`, `runtime/assets/reader.wasm`), declared in `config.json` `runtime.wasm`. */
export const READER_MODULE = 'reader'
/** The background operation that gives reader calls the 500 ms call budget when the caller is not an operation. */
export const READER_OPERATION = 'reader.run'
/** CPU budget of one reader call: the ceiling the host grants inside operations (`PLUGIN_WASM_LIMITS.backgroundCallMs`). */
export const READER_CALL_MS = 500

/** The reader stopped on a file (a trap: work budget, memory or a defect); the module is instantiated again for the next file. */
export class ReaderStopped extends Error {
  constructor(detail: string) {
    super(`The reader stopped on this file (${detail.replace(/^PLUGIN_WASM_[A-Z_]+:\s*/, '').slice(0, 300)})`)
    this.name = 'ReaderStopped'
  }
}

/** The reader's own answer for a file it cannot read (corrupt, encrypted, over a limit). */
export class ReaderRefused extends Error {
  constructor(message: string) { super(message); this.name = 'ReaderRefused' }
}

export type ReaderCall = (exportName: string, input: Uint8Array) => Promise<Uint8Array>

const handles = new WeakMap<object, Promise<PluginWasmHandle>>()
let queue: Promise<unknown> = Promise.resolve()
const jobs = new Map<string, { work: (call: ReaderCall) => Promise<unknown>; settle(value: unknown, error?: unknown): void }>()

const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const budgetRefused = (error: unknown) => /PLUGIN_WASM_LIMIT/.test(`${(error as { code?: string })?.code ?? ''} ${message(error)}`) && /maxMs/.test(message(error))

function caller(api: OwnerApi): ReaderCall {
  // The instance belongs to the backend generation, not to the operation that made it: one per backend.
  const generation = backendApi()
  return async (exportName, input) => {
    let handle = handles.get(generation)
    if (!handle) { handle = api.wasm.instantiate(READER_MODULE); handles.set(generation, handle); void handle.catch(() => handles.delete(generation)) }
    try { return await api.wasm.call(await handle, exportName, input, { maxMs: READER_CALL_MS }) }
    catch (error) {
      if (budgetRefused(error)) throw error
      const text = message(error), code = (error as { code?: string })?.code ?? ''
      // A trap leaves the instance unusable (the host released it): the next call makes a new one.
      if (/trapped|DISPOSED|aborted|ms of CPU/.test(`${code} ${text}`)) { handles.delete(generation); throw new ReaderStopped(text) }
      // The module's own answer: "…module reader <export>: <message>" from the host, "…<export>: <message>" from the testkit.
      const own = /\breader_[a-z_]+: ([\s\S]*)$/.exec(text)
      throw own ? new ReaderRefused(own[1]) : error
    }
  }
}

/**
 * Runs reader work, one at a time (the module keeps an open image between calls). Calls run with the 500 ms budget:
 * directly inside an operation, else inside the declared `reader.run` background operation, which the host runs in
 * this same backend, so `work` and its bytes never leave the guest.
 */
export function withReader<T>(work: (call: ReaderCall) => Promise<T>, api: OwnerApi = backendApi()): Promise<T> {
  const run = queue.then(async () => {
    const direct = caller(api)
    let first = true
    try {
      return await work(async (name, input) => {
        try { return await direct(name, input) }
        catch (error) { if (first && budgetRefused(error)) throw Object.assign(new Error('needs background'), { background: true }); throw error }
        finally { first = false }
      })
    } catch (error) {
      if (!(error as { background?: boolean }).background) throw error
      const id = crypto.randomUUID()
      const result = new Promise<T>((resolve, reject) => jobs.set(id, { work, settle: (value, failure) => failure === undefined ? resolve(value as T) : reject(failure) }))
      await api.lifecycle.runBackground(READER_OPERATION, { id }).catch(failure => { jobs.get(id)?.settle(undefined, failure) })
      jobs.delete(id)
      return result
    }
  })
  queue = run.catch(() => undefined)
  return run
}

/** The `reader.run` background operation: runs the queued work with this operation's 500 ms call budget. */
export async function runReaderJob(input: unknown, context: PluginBackendOperationContext): Promise<null> {
  const id = (input as { id?: unknown } | null)?.id
  const job = typeof id === 'string' ? jobs.get(id) : undefined
  if (!job) throw new Error('Unknown reader job')
  try { job.settle(await job.work(caller(context.api))) } catch (error) { job.settle(undefined, error ?? new Error('Reader job failed')) }
  return null
}
