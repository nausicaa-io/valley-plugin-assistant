import type { PluginBackendApi } from '@valley/plugin-sdk'
import type { DatasetPage, DatasetRecord, DatasetTransactionOperation, DatasetValue } from '@valley/plugin-sdk/datasets'
import type { PluginDatasetApi } from '@valley/plugin-sdk'
import type { SessionEvent, SessionSnapshot } from '../../contracts/execution'
import type { AiMessage } from '../../types'

export type DurableRecord = DatasetRecord & { id: string; conversationId: string; state: string; revision: number; payload: DatasetValue; updatedAt: number }
export function record(id: string, conversationId: string, state: string, payload: unknown, revision = 0): DurableRecord {
  return { id, conversationId, state, revision, payload: JSON.parse(JSON.stringify(payload)), updatedAt: Date.now() }
}
/** The columns a dataset update may change: the host refuses primary-key columns in update values. */
export function changes(conversationId: string, state: string, payload: unknown, revision = 0): Omit<DurableRecord, 'id'> {
  return { conversationId, state, revision, payload: JSON.parse(JSON.stringify(payload)), updatedAt: Date.now() }
}

/** One query page. The host refuses a response over 8 MiB, so the same cursor is asked again for half as many rows. */
export async function boundedQuery<T extends DatasetRecord>(dataset: Pick<PluginDatasetApi<T>, 'query'>, query: NonNullable<Parameters<PluginDatasetApi<T>['query']>[0]> & { limit: number }): ReturnType<PluginDatasetApi<T>['query']> {
  for (let limit = query.limit; ; limit = Math.ceil(limit / 2)) {
    try { return await dataset.query({ ...query, limit }) } catch (error) { if (limit <= 1 || (error as { code?: unknown } | null)?.code !== 'limit-exceeded') throw error }
  }
}

// A conversation's messages live one per row here, so a save writes only the messages that changed; the session row keeps
// the rest of the conversation and how many message rows it has. A session row without that count still holds its messages.
export const MESSAGE_DATASET = 'session_messages'
type StoredSession = SessionSnapshot & { messageRows?: number }
export type StoredConversation = { session: SessionSnapshot; rows: string[] }
const messageRowId = (conversationId: string, position: number): string => `${conversationId}:${position}`

// Session events are an audit trail of state changes: nothing renders from them (a conversation renders from its session
// and message rows), yet every streaming update adds one. Each conversation keeps only its newest events; an event's row id
// is derived from its revision, so each commit drops the event that left the window by key, without a query.
export const EVENT_RETENTION = 200
export const EVENT_DATASET = 'session_events'
const eventRowId = (conversationId: string, revision: number): string => `${conversationId}:event:${revision}`
/** Row keys of the events a conversation at `revision` still keeps. */
export function retainedEventKeys(conversationId: string, revision: number): Array<{ id: string }> {
  const keys: Array<{ id: string }> = []
  for (let at = Math.max(1, revision - EVENT_RETENTION + 1); at <= revision; at++) keys.push({ id: eventRowId(conversationId, at) })
  return keys
}

/** Equal message JSON gives an equal fingerprint; it tells which message rows a save must rewrite. */
export function messageFingerprint(message: unknown): string {
  const text = JSON.stringify(message) ?? ''
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57
  for (let index = 0; index < text.length; index++) { const code = text.charCodeAt(index); h1 = Math.imul(h1 ^ code, 2654435761); h2 = Math.imul(h2 ^ code, 1597334677) }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return `${text.length}:${(h2 >>> 0).toString(36)}:${(h1 >>> 0).toString(36)}`
}

export class AssistantRepository {
  constructor(readonly data: PluginBackendApi['data']) {}

  async get<T>(dataset: string, id: string): Promise<T | null> {
    const row = await this.data.dataset<DurableRecord>(dataset).get({ id })
    return row ? row.payload as T : null
  }

  async rows<T>(dataset: string, where: Record<string, string> = {}, limit = 500): Promise<T[]> {
    const result: T[] = []
    let cursor: string | undefined
    do {
      const page = await boundedQuery(this.data.dataset<DurableRecord>(dataset), { where, cursor, limit })
      result.push(...page.rows.map(row => row.payload as T))
      cursor = page.cursor
    } while (cursor)
    return result
  }

  /** A stored conversation with its messages, and the fingerprints of its message rows (none while its session row still holds them). */
  async session(id: string): Promise<StoredConversation | null> {
    const row = await this.data.dataset<DurableRecord>('sessions').get({ id })
    return row ? this.assemble(row.payload) : null
  }

  async assemble(payload: unknown): Promise<StoredConversation> {
    const { messageRows, ...session } = payload as unknown as StoredSession
    if (messageRows === undefined || !session.thread) return { session, rows: [] }
    const messages: AiMessage[] = new Array(messageRows)
    let found = 0, cursor: string | undefined
    do {
      const page = await boundedQuery(this.data.dataset<DurableRecord & { position: number }>(MESSAGE_DATASET), { where: { conversationId: session.conversationId }, cursor, limit: 200 })
      for (const row of page.rows) if (row.position < messageRows && messages[row.position] === undefined) { messages[row.position] = row.payload as unknown as AiMessage; found++ }
      cursor = page.cursor
    } while (cursor)
    if (found !== messageRows) throw new Error('Conversation messages are incomplete')
    return { session: { ...session, thread: { ...session.thread, messages } }, rows: messages.map(messageFingerprint) }
  }

  async messageRowIds(conversationId: string): Promise<string[]> {
    const ids: string[] = []
    let cursor: string | undefined
    do {
      const page = await boundedQuery(this.data.dataset<DurableRecord>(MESSAGE_DATASET), { select: ['id'], where: { conversationId }, cursor, limit: 500 })
      ids.push(...page.rows.map(row => String(row.id)))
      cursor = page.cursor
    } while (cursor)
    return ids
  }

  /** `rows` are the fingerprints of the conversation's stored message rows; the result's `rows` describe them after this commit. */
  async commit(snapshot: SessionSnapshot, type: string, payload: unknown, effects: DatasetTransactionOperation[] = [], rows: readonly string[] = []): Promise<{ event: SessionEvent; rows?: string[] }> {
    const event: SessionEvent = { id: eventRowId(snapshot.conversationId, snapshot.revision + 1), conversationId: snapshot.conversationId, revision: snapshot.revision + 1, type, payload, createdAt: Date.now() }
    const next = { ...snapshot, revision: event.revision }
    const messages = next.thread?.messages, id = next.conversationId, writes: DatasetTransactionOperation[] = []
    const fingerprints = messages?.map(messageFingerprint)
    if (messages && fingerprints) {
      const now = Date.now()
      fingerprints.forEach((fingerprint, position) => { if (fingerprint !== rows[position]) writes.push({ dataset: MESSAGE_DATASET, operation: 'upsert', values: { id: messageRowId(id, position), conversationId: id, position, payload: JSON.parse(JSON.stringify(messages[position])), updatedAt: now } }) })
      for (let position = messages.length; position < rows.length; position++) writes.push({ dataset: MESSAGE_DATASET, operation: 'delete', key: { id: messageRowId(id, position) } })
    }
    const stored: StoredSession = next.thread && messages ? { ...next, thread: { ...next.thread, messages: [] }, messageRows: messages.length } : next
    await this.data.transaction([
      { dataset: 'sessions', operation: 'upsert', values: record(id, id, next.state, stored, next.revision) },
      { dataset: EVENT_DATASET, operation: 'upsert', values: record(event.id, id, type, event, next.revision) },
      ...(next.revision > EVENT_RETENTION ? [{ dataset: EVENT_DATASET, operation: 'delete' as const, key: { id: eventRowId(id, next.revision - EVENT_RETENTION) } }] : []),
      ...writes,
      ...effects
    ])
    snapshot.revision = next.revision
    return { event, rows: fingerprints }
  }

  /**
   * Removes the events of conversations that no longer have a session and the events beyond each conversation's retention
   * window, including rows from before event ids followed revisions. Runs in bounded pages and stops when `active` turns false.
   */
  async compactEvents(active: () => boolean = () => true): Promise<{ removed: number }> {
    const events = this.data.dataset<DurableRecord>(EVENT_DATASET)
    let removed = 0
    const remove = async (ids: string[]) => {
      for (let start = 0; start < ids.length && active(); start += 500) {
        const keys = ids.slice(start, start + 500)
        await this.data.transaction(keys.map(id => ({ dataset: EVENT_DATASET, operation: 'delete' as const, key: { id } })))
        removed += keys.length
      }
    }
    // A session row and its event commit in one transaction, so an event whose conversation has no session belongs to a deleted one.
    while (active()) {
      const page = await boundedQuery(events, { select: ['id'], where: { not: { exists: { dataset: 'sessions', on: { conversationId: 'id' } } } }, limit: 500 })
      if (!page.rows.length) break
      await remove(page.rows.map(row => String(row.id)))
    }
    const revisions = new Map<string, number>()
    let cursor: string | undefined
    do {
      const page: DatasetPage<DurableRecord> = await boundedQuery(this.data.dataset<DurableRecord>('sessions'), { select: ['id', 'revision'], cursor, limit: 1000 })
      for (const row of page.rows) revisions.set(String(row.id), Number(row.revision))
      cursor = page.cursor
    } while (cursor && active())
    // Revisions only grow, so an event at or below a session's revision minus the window, read now, stays outside it.
    const stale: string[] = []
    cursor = undefined
    do {
      if (!active()) break
      const page: DatasetPage<DurableRecord> = await boundedQuery(events, { select: ['id', 'conversationId', 'revision'], cursor, limit: 1000 })
      for (const row of page.rows) {
        const current = revisions.get(String(row.conversationId))
        if (current !== undefined && Number(row.revision) <= current - EVENT_RETENTION) stale.push(String(row.id))
      }
      cursor = page.cursor
    } while (cursor)
    await remove(stale)
    return { removed }
  }
}
