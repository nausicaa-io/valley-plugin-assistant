import { z } from 'zod'
import type { PluginBackendApi } from '@valley/plugin-sdk'
import type { DatasetRecord, DatasetTransactionOperation, DatasetValue } from '@valley/plugin-sdk/datasets'
import type { AiMessage } from '../../types'
import { boundedQuery } from '../persistence/repositories'
import { compareRecords, detailOf, mergeTrajectory, summaryOf } from '../../trajectory/records'
import { conversationStatistics } from '../../trajectory/stats'
import { DETAIL_TRANSPORT_LIMIT, PAGE_LIMIT, TRAJECTORY_CHANGED_EVENT, TRAJECTORY_DATASET, TRAJECTORY_SCHEMA_DATASET, type ConversationStatistics, type StoredTrajectoryRecord, type TrajectoryDetail, type TrajectoryPage, type TrajectoryToolSchema } from '../../trajectory/types'
import type { TrajectorySink } from './recorder'

type Row = DatasetRecord & { id: string; conversationId: string; turnId: string; turnStartedAt: number; position: number; payload: DatasetValue; updatedAt: number }
type SchemaRow = DatasetRecord & { id: string; conversationId: string; schemaId: string; name: string; payload: DatasetValue; updatedAt: number }
type Data = PluginBackendApi['data']

const schemaRowId = (conversationId: string, id: string) => `${conversationId}:${id}`

export function trajectorySink(api: { data: Data; rpc: Pick<PluginBackendApi['rpc'], 'emit'> }): TrajectorySink {
  return {
    write: async record => {
      const row: Row = { id: record.id, conversationId: record.conversationId, turnId: record.turnId, turnStartedAt: record.turnStartedAt, position: record.position, payload: JSON.parse(JSON.stringify(record)) as DatasetValue, updatedAt: Date.now() }
      await api.data.dataset<Row>(TRAJECTORY_DATASET).upsert(row)
    },
    emit: record => api.rpc.emit(TRAJECTORY_CHANGED_EVENT, { conversationId: record.conversationId, record }),
    writeSchemas: async schemas => {
      const now = Date.now()
      await api.data.dataset<SchemaRow>(TRAJECTORY_SCHEMA_DATASET).upsert(schemas.map(schema => ({ id: schemaRowId(schema.conversationId, schema.id), conversationId: schema.conversationId, schemaId: schema.id, name: schema.name, payload: JSON.parse(JSON.stringify(schema)) as DatasetValue, updatedAt: now })))
    }
  }
}

async function storedSchemas(data: Data, conversationId: string, ids: readonly string[]): Promise<TrajectoryToolSchema[]> {
  const wanted = new Set(ids), found: TrajectoryToolSchema[] = []
  let cursor: string | undefined
  do {
    const page = await boundedQuery(data.dataset<SchemaRow>(TRAJECTORY_SCHEMA_DATASET), { where: { conversationId }, cursor, limit: 500 })
    for (const row of page.rows) if (wanted.has(String(row.schemaId))) found.push(row.payload as unknown as TrajectoryToolSchema)
    cursor = page.cursor
  } while (cursor && found.length < wanted.size)
  return found
}

export async function storedTrajectory(data: Data, conversationId: string): Promise<StoredTrajectoryRecord[]> {
  const records: StoredTrajectoryRecord[] = []
  let cursor: string | undefined
  do {
    const page = await boundedQuery(data.dataset<Row>(TRAJECTORY_DATASET), { where: { conversationId }, orderBy: [{ field: 'turnStartedAt', direction: 'asc' }, { field: 'position', direction: 'asc' }], cursor, limit: 500 })
    records.push(...page.rows.map(row => row.payload as unknown as StoredTrajectoryRecord))
    cursor = page.cursor
  } while (cursor)
  return records.sort(compareRecords)
}

export async function trajectoryDeletes(data: Data, conversationId: string): Promise<DatasetTransactionOperation[]> {
  const operations: DatasetTransactionOperation[] = []
  for (const dataset of [TRAJECTORY_DATASET, TRAJECTORY_SCHEMA_DATASET]) {
    let cursor: string | undefined
    do {
      const page = await boundedQuery(data.dataset<Row>(dataset), { select: ['id'], where: { conversationId }, cursor, limit: 500 })
      operations.push(...page.rows.map(row => ({ dataset, operation: 'delete' as const, key: { id: String(row.id) } })))
      cursor = page.cursor
    } while (cursor)
  }
  return operations
}

export async function readTrajectory(data: Data, conversationId: string, messages: readonly AiMessage[], window: { offset?: number; limit?: number } = {}): Promise<TrajectoryPage> {
  const all = mergeTrajectory(conversationId, await storedTrajectory(data, conversationId), messages)
  const offset = Math.max(0, window.offset ?? 0), limit = Math.min(PAGE_LIMIT, Math.max(1, window.limit ?? PAGE_LIMIT))
  const records = all.slice(offset, offset + limit).map(summaryOf)
  return { records, total: all.length, ...(offset + limit < all.length ? { nextOffset: offset + limit } : {}) }
}

/** Messages a reader sees: user text and assistant replies, without tool-call steps, errors or empty rows. */
export function visibleMessageCount(messages: readonly AiMessage[]): number {
  return messages.filter(message => (message.role === 'user' || message.role === 'assistant') && !message.toolCalls?.length && !message.error && Boolean((message.displayContent ?? message.content)?.trim())).length
}

export async function trajectoryStatistics(data: Data, conversationId: string, messages: readonly AiMessage[]): Promise<ConversationStatistics> {
  return { ...conversationStatistics(mergeTrajectory(conversationId, await storedTrajectory(data, conversationId), messages)), messages: visibleMessageCount(messages) }
}

/**
 * Full input and output of one record. Tool calls and results are read from the stored messages, where their complete
 * payloads live; the record's own bounded copy covers steps whose message is not saved yet.
 */
export async function trajectoryDetail(data: Data, conversationId: string, id: string, messages: readonly AiMessage[]): Promise<TrajectoryDetail | null> {
  const record = mergeTrajectory(conversationId, await storedTrajectory(data, conversationId), messages, true).find(value => value.id === id)
  if (!record) return null
  let detail: TrajectoryDetail | undefined
  if (record.kind === 'tool' && record.callId && !record.derived) {
    const call = messages.flatMap(message => message.toolCalls ?? []).find(value => value.id === record.callId)
    const result = messages.find(message => message.role === 'tool' && message.toolCallId === record.callId)
    if (call || result) detail = detailOf({ input: call?.arguments ?? record.detail?.input, output: result?.content ?? record.detail?.output }, DETAIL_TRANSPORT_LIMIT) ?? {}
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
  const schemas = await storedSchemas(data, conversationId, ids)
  if (record.kind === 'model') return schemas.length ? { ...detail, tools: schemas.map(schema => schema.name).sort((a, b) => a.localeCompare(b)) } : detail
  const schema = schemas[0]
  if (!schema) return detail
  const text = JSON.stringify({ name: schema.name, description: schema.description, parameters: schema.parameters }, null, 2)
  return text.length > DETAIL_TRANSPORT_LIMIT ? { ...detail, schema: text.slice(0, DETAIL_TRANSPORT_LIMIT), truncated: true } : { ...detail, schema: text }
}

const conversation = z.object({ conversationId: z.string().min(1).max(256) })

/** Page RPC handlers: `trajectory.read` (windowed), `trajectory.stats` and `trajectory.detail`. */
export function trajectoryHandlers(data: Data, messages: (conversationId: string) => Promise<readonly AiMessage[]>): Record<string, (input: unknown) => Promise<unknown>> {
  return {
    'trajectory.read': async input => {
      const value = conversation.extend({ offset: z.number().int().nonnegative().optional(), limit: z.number().int().positive().max(PAGE_LIMIT).optional() }).strict().parse(input)
      return readTrajectory(data, value.conversationId, await messages(value.conversationId), value)
    },
    'trajectory.stats': async input => {
      const value = conversation.strict().parse(input)
      return trajectoryStatistics(data, value.conversationId, await messages(value.conversationId))
    },
    'trajectory.detail': async input => {
      const value = conversation.extend({ id: z.string().min(1).max(1024) }).strict().parse(input)
      return trajectoryDetail(data, value.conversationId, value.id, await messages(value.conversationId))
    }
  }
}
