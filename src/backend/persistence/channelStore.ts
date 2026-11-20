import type { PluginBackendOperationContext } from '@valley/plugin-sdk'
import { backendApi, REALM_ROOT } from '../runtime'
import { hostFiles, KeyedQueue, type StoreFiles } from './files'
import { jsonLines, readJsonl } from './jsonl'
import { ASSISTANT_DATA } from './chatStore'

type OwnerApi = Pick<PluginBackendOperationContext['api'], 'storage'>

// ── Channel logs ──────────────────────────────────────────────────────────────
// What a Telegram or WhatsApp connection keeps beside its conversations, in `channels/<channel id>/`:
//   inbound.jsonl    provider events already accepted (receipts, pruned to 7 days) and inbound media jobs
//   outbound.jsonl   deliveries with their provider receipts, reply and button projections, button handles
// These are looked up by provider ids before any conversation is known (a status webhook, a button tap, a restart
// recovering a send in flight), so they belong to the connection. Every record names its conversation; deleting a
// conversation rewrites both logs without its records.

export interface InboundReceipt { id: string; conversationId: string; channelId: string; chatRef: string; senderId?: string; providerMessageId?: string; receivedAt: number }
export interface ChannelRecord { id: string; conversationId?: string }
export type InboundKind = 'receipt' | 'media'
export type OutboundKind = 'delivery' | 'reply' | 'action'
type Kind = InboundKind | OutboundKind
interface Line { kind: Kind; at: number; record: ChannelRecord }

const fileOf = (kind: Kind): 'inbound.jsonl' | 'outbound.jsonl' => kind === 'receipt' || kind === 'media' ? 'inbound.jsonl' : 'outbound.jsonl'
const RECEIPT_DAYS = 7
const SAFE = /^[A-Za-z0-9][A-Za-z0-9._ -]*$/
const channelDir = (base: string, channelId: string): string => { if (!SAFE.test(channelId) || channelId.includes('..')) throw new Error(`Invalid channel id: ${channelId}`); return `${base}/channels/${channelId}` }

class Log {
  readonly records = new Map<Kind, Map<string, ChannelRecord>>()
  unterminated = false
  superseded = 0
  map(kind: Kind): Map<string, ChannelRecord> { let map = this.records.get(kind); if (!map) { map = new Map(); this.records.set(kind, map) } return map }
  apply(line: Line): void { const map = this.map(line.kind); if (map.has(line.record.id)) this.superseded++; map.set(line.record.id, line.record) }
}

export class ChannelCache {
  readonly logs = new Map<string, Log>()
  readonly queue = new KeyedQueue()
}
const caches = new WeakMap<object, ChannelCache>()
export function channelCache(owner: object = backendApi()): ChannelCache {
  let cache = caches.get(owner)
  if (!cache) { cache = new ChannelCache(); caches.set(owner, cache) }
  return cache
}

export class ChannelStore {
  readonly base: string
  constructor(readonly files: StoreFiles, readonly root: string, readonly cache: ChannelCache) { this.base = `${root}/${ASSISTANT_DATA}` }
  as(api?: OwnerApi): ChannelStore { return api ? new ChannelStore(hostFiles(api), this.root, this.cache) : this }
  dir(channelId: string): string { return channelDir(this.base, channelId) }

  private load(channelId: string, file: 'inbound.jsonl' | 'outbound.jsonl'): Promise<Log> {
    const key = `${channelId}/${file}`
    const cached = this.cache.logs.get(key)
    if (cached) return Promise.resolve(cached)
    return (async () => {
      const read = await readJsonl<Line>(this.files, `${this.dir(channelId)}/${file}`)
      const log = new Log()
      for (const line of read.records) if (line?.record?.id) log.apply(line)
      log.unterminated = read.unterminated
      return this.cache.logs.get(key) ?? (this.cache.logs.set(key, log), log)
    })()
  }

  async get<T extends ChannelRecord>(channelId: string, kind: Kind, id: string): Promise<T | null> {
    const record = (await this.load(channelId, fileOf(kind))).map(kind).get(id)
    return record ? structuredClone(record) as T : null
  }
  async all<T extends ChannelRecord>(channelId: string, kind: Kind): Promise<T[]> {
    return [...(await this.load(channelId, fileOf(kind))).map(kind).values()].map(record => structuredClone(record) as T)
  }
  /** Appends the records in one write; within one channel file, writes keep their order. */
  put<T extends ChannelRecord>(channelId: string, kind: Kind, ...records: T[]): Promise<void> {
    const file = fileOf(kind)
    return this.cache.queue.run(`${channelId}/${file}`, async () => {
      const log = await this.load(channelId, file), at = Date.now()
      const lines = records.map(record => ({ kind, at, record: structuredClone(record) }))
      await this.files.append(`${this.dir(channelId)}/${file}`, (log.unterminated ? '\n' : '') + jsonLines(lines))
      log.unterminated = false
      for (const line of lines) log.apply(line)
    })
  }

  /** Connections that have a log folder. */
  async channels(): Promise<string[]> {
    return (await this.files.list(`${this.base}/channels`)).filter(entry => entry.kind === 'directory' && SAFE.test(entry.name)).map(entry => entry.name)
  }

  /**
   * Rewrites a channel's logs with only the latest line of each record, without the given conversation's records and
   * without receipts older than seven days. Runs at start and when a conversation is deleted.
   */
  compact(channelId: string, drop?: { conversationId: string }, now = Date.now()): Promise<void> {
    return Promise.all((['inbound.jsonl', 'outbound.jsonl'] as const).map(file => this.cache.queue.run(`${channelId}/${file}`, async () => {
      const path = `${this.dir(channelId)}/${file}`
      if (!await this.files.stat(path)) return
      const log = await this.load(channelId, file)
      const keep: Line[] = []
      let removed = 0
      for (const [kind, map] of log.records) for (const record of [...map.values()]) {
        const old = kind === 'receipt' && now - Number((record as InboundReceipt).receivedAt ?? 0) > RECEIPT_DAYS * 86_400_000
        if (old || (drop && record.conversationId === drop.conversationId)) { map.delete(record.id); removed++; continue }
        keep.push({ kind, at: now, record })
      }
      if (!removed && !log.superseded && !log.unterminated) return
      if (keep.length) await this.files.write(path, jsonLines(keep))
      else await this.files.remove(path)
      log.superseded = 0; log.unterminated = false
    }))).then(() => undefined)
  }
  /** Removes every record of a conversation from all channel logs. */
  async purge(conversationId: string): Promise<void> { for (const channelId of await this.channels()) await this.compact(channelId, { conversationId }) }
}

export function channelStore(api?: OwnerApi): ChannelStore {
  const backend = backendApi()
  return new ChannelStore(hostFiles(api ?? backend), REALM_ROOT, channelCache(backend))
}
