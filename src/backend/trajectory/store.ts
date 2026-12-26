import { z } from 'zod'
import type { PluginBackendApi, PluginBackendOperationContext } from '@valley/plugin-sdk'
import type { AiMessage } from '../../types'
import { compareRecords, detailOf, mergeTrajectory, summaryOf } from '../../trajectory/records'
import { conversationStatistics } from '../../trajectory/stats'
import { DETAIL_TRANSPORT_LIMIT, PAGE_LIMIT, TRAJECTORY_CHANGED_EVENT, type ConversationStatistics, type StoredTrajectoryRecord, type TrajectoryDetail, type TrajectoryPage, type TrajectoryToolSchema } from '../../trajectory/types'
import type { TrajectorySink } from './recorder'
import { chatStore, isChatId, type ChatStore } from '../persistence/chatStore'
import { jsonLines, readJsonl } from '../persistence/jsonl'
import { spillPath } from '../context/spill'
import { keepUsage } from '../usageBudgets'

// A conversation's trajectory is `chats/<id>/trajectory.jsonl` (one line per record write; the latest line of a record
// wins) and `tool-schemas.json` (each tool definition the model saw, once per content hash). The parsed records stay in
// memory with the byte offset read so far, so a throttled refresh reads only the lines appended since.

type OwnerApi = Pick<PluginBackendOperationContext['api'], 'storage'>
interface Cached { end: number; unterminated: boolean; records: Map<string, StoredTrajectoryRecord>; schemas?: Record<string, TrajectoryToolSchema> }
const cacheOf = (store: ChatStore) => store.cache.trajectories as Map<string, Cached>
const TRAJECTORY_CACHE = 8

export function clearTrajectoryCache(conversationId: string, store: ChatStore = chatStore()): void { cacheOf(store).delete(conversationId); store.cache.usage.delete(conversationId) }

/** Removes the conversation's trajectory (the `/clear` command); what its model calls used stays counted. */
export async function clearTrajectory(conversationId: string, api?: OwnerApi, store: ChatStore = chatStore(api)): Promise<void> {
  await keepUsage(store, conversationId)
  await store.exclusive(`trajectory:${conversationId}`, async () => {
    clearTrajectoryCache(conversationId, store)
    for (const name of ['trajectory.jsonl', 'tool-schemas.json'] as const) await store.files.remove(store.file(conversationId, name))
  })
}

async function refreshed(store: ChatStore, conversationId: string): Promise<Cached> {
  const cache = cacheOf(store)
  let cached = cache.get(conversationId)
  const file = store.file(conversationId, 'trajectory.jsonl')
  const read = await readJsonl<StoredTrajectoryRecord>(store.files, file, cached?.end ?? 0)
  // A file shorter than what was read was cleared and written again: read it whole.
  if (cached && read.end < cached.end) { cache.delete(conversationId); return refreshed(store, conversationId) }
  if (!cached) cached = { end: 0, unterminated: false, records: new Map() }
  for (const record of read.records) if (record?.id) cached.records.set(record.id, record)
  cached.end = read.end; cached.unterminated = read.unterminated
  cache.delete(conversationId); cache.set(conversationId, cached)
  while (cache.size > TRAJECTORY_CACHE) cache.delete(cache.keys().next().value!)
  return cached
}

export function trajectorySink(api: { storage: OwnerApi['storage']; rpc: Pick<PluginBackendApi['rpc'], 'emit'> }, store: ChatStore = chatStore(api)): TrajectorySink {
  return {
    write: async record => {
      if (!isChatId(record.conversationId)) return
      const id = record.conversationId
      await store.exclusive(`trajectory:${id}`, async () => {
        const cached = cacheOf(store).get(id)
        const text = (cached?.unterminated ? '\n' : '') + jsonLines([record])
        await store.files.append(store.file(id, 'trajectory.jsonl'), text)
        // Keep the cache current: it read up to `end`, and this line follows directly.
        if (cached) { cached.records.set(record.id, JSON.parse(JSON.stringify(record))); cached.end += new TextEncoder().encode(text).length; cached.unterminated = false }
      })
    },
    emit: record => api.rpc.emit(TRAJECTORY_CHANGED_EVENT, { conversationId: record.conversationId, record }),
    writeSchemas: async schemas => {
      const ids = [...new Set(schemas.map(schema => schema.conversationId))].filter(isChatId)
      for (const id of ids) await store.exclusive(`trajectory:${id}`, async () => {
        const current = await storedSchemas(store, id)
        for (const schema of schemas) if (schema.conversationId === id) current[schema.id] = schema
        await store.files.write(store.file(id, 'tool-schemas.json'), JSON.stringify(current))
        const cached = cacheOf(store).get(id)
        if (cached) cached.schemas = current
      })
    }
  }
}

async function storedSchemas(store: ChatStore, conversationId: string): Promise<Record<string, TrajectoryToolSchema>> {
  const cached = cacheOf(store).get(conversationId)
  if (cached?.schemas) return { ...cached.schemas }
  const text = await store.files.read(store.file(conversationId, 'tool-schemas.json'))
  let schemas: Record<string, TrajectoryToolSchema> = {}
  try { if (text) schemas = JSON.parse(text) as Record<string, TrajectoryToolSchema> } catch { schemas = {} }
  if (cached) cached.schemas = schemas
  return { ...schemas }
}

/** The conversation's records in order; only lines appended since the last read are read. */
export async function storedTrajectory(conversationId: string, store: ChatStore = chatStore()): Promise<StoredTrajectoryRecord[]> {
  if (!isChatId(conversationId)) return []
  const cached = await store.exclusive(`trajectory:${conversationId}`, () => refreshed(store, conversationId))
  return [...cached.records.values()].sort(compareRecords)
}

export async function readTrajectory(conversationId: string, messages: readonly AiMessage[], window: { offset?: number; limit?: number } = {}, store: ChatStore = chatStore()): Promise<TrajectoryPage> {
  const all = mergeTrajectory(conversationId, await storedTrajectory(conversationId, store), messages)
  const offset = Math.max(0, window.offset ?? 0), limit = Math.min(PAGE_LIMIT, Math.max(1, window.limit ?? PAGE_LIMIT))
  const records = all.slice(offset, offset + limit).map(summaryOf)
  return { records, total: all.length, ...(offset + limit < all.length ? { nextOffset: offset + limit } : {}) }
}

/** Messages a reader sees: user text and assistant replies, without tool-call steps, errors or empty rows. */
export function visibleMessageCount(messages: readonly AiMessage[]): number {
  return messages.filter(message => (message.role === 'user' || message.role === 'assistant') && !message.toolCalls?.length && !message.error && Boolean((message.displayContent ?? message.content)?.trim())).length
}

export async function trajectoryStatistics(conversationId: string, messages: readonly AiMessage[], store: ChatStore = chatStore()): Promise<ConversationStatistics> {
  return { ...conversationStatistics(mergeTrajectory(conversationId, await storedTrajectory(conversationId, store), messages)), messages: visibleMessageCount(messages) }
}

/**
 * Full input and output of one record. Tool calls and results are read from the stored messages, where their complete
 * payloads live; the record's own bounded copy covers steps whose message is not saved yet.
 */
export async function trajectoryDetail(conversationId: string, id: string, messages: readonly AiMessage[], store: ChatStore = chatStore()): Promise<TrajectoryDetail | null> {
  const record = mergeTrajectory(conversationId, await storedTrajectory(conversationId, store), messages, true).find(value => value.id === id)
  if (!record) return null
  let detail: TrajectoryDetail | undefined
  if (record.kind === 'tool' && record.callId && !record.derived) {
    const call = messages.flatMap(message => message.toolCalls ?? []).find(value => value.id === record.callId)
    const result = messages.find(message => message.role === 'tool' && message.toolCallId === record.callId)
    // A spilled result is kept once, in the chat's outputs/ folder: the message holds the model's preview and the record
    // only its reference. Shown in full from the file, or as missing when the file is gone, never as the preview.
    const spill = result?.spill ?? (record as StoredTrajectoryRecord).spill
    if (spill) {
      const text = await store.files.read(`${store.outputsDir(conversationId)}/${spill.file}`).catch(() => null)
      detail = detailOf({ input: call?.arguments ?? record.detail?.input, ...(text === null ? {} : { output: text }) }, DETAIL_TRANSPORT_LIMIT) ?? {}
      Object.assign(detail, { outputChars: spill.chars, outputBytes: spill.bytes, outputPath: spillPath(conversationId, spill.file), ...(text === null ? { outputMissing: true } : {}) })
    } else if (call || result) detail = detailOf({ input: call?.arguments ?? record.detail?.input, output: result?.content ?? record.detail?.output }, DETAIL_TRANSPORT_LIMIT) ?? {}
  }
  if (!detail) {
    const stored = record.detail
    detail = detailOf({ input: stored?.input, output: stored?.output, reasoning: stored?.reasoning }, DETAIL_TRANSPORT_LIMIT) ?? {}
    if (stored?.truncated) detail.truncated = true
    if (stored?.inputChars !== undefined) detail.inputChars = stored.inputChars
    if (stored?.outputChars !== undefined) detail.outputChars = stored.outputChars
  }
  const ids = record.kind === 'tool' && record.schemaId ? [record.schemaId] : record.kind === 'model' ? record.schemaIds ?? [] : []
  if (!ids.length) return detail
  const stored = await storedSchemas(store, conversationId), schemas = ids.flatMap(id => stored[id] ? [stored[id]] : [])
  if (record.kind === 'model') return schemas.length ? { ...detail, tools: schemas.map(schema => schema.name).sort((a, b) => a.localeCompare(b)) } : detail
  const schema = schemas[0]
  if (!schema) return detail
  const text = JSON.stringify({ name: schema.name, description: schema.description, parameters: schema.parameters }, null, 2)
  return text.length > DETAIL_TRANSPORT_LIMIT ? { ...detail, schema: text.slice(0, DETAIL_TRANSPORT_LIMIT), truncated: true } : { ...detail, schema: text }
}

const conversation = z.object({ conversationId: z.string().min(1).max(256) })

/** Page RPC handlers: `trajectory.read` (windowed), `trajectory.stats` and `trajectory.detail`. */
export function trajectoryHandlers(messages: (conversationId: string) => Promise<readonly AiMessage[]>): Record<string, (input: unknown) => Promise<unknown>> {
  return {
    'trajectory.read': async input => {
      const value = conversation.extend({ offset: z.number().int().nonnegative().optional(), limit: z.number().int().positive().max(PAGE_LIMIT).optional() }).strict().parse(input)
      return readTrajectory(value.conversationId, await messages(value.conversationId), value)
    },
    'trajectory.stats': async input => {
      const value = conversation.strict().parse(input)
      return trajectoryStatistics(value.conversationId, await messages(value.conversationId))
    },
    'trajectory.detail': async input => {
      const value = conversation.extend({ id: z.string().min(1).max(1024) }).strict().parse(input)
      return trajectoryDetail(value.conversationId, value.id, await messages(value.conversationId))
    }
  }
}
