import type { DatasetRecord, PluginBackendOperationContext } from '@valley/plugin-sdk'
type OwnerApi = PluginBackendOperationContext['api']
import { stopChatProcesses } from './processScopes'
import { assertChatWritable, referenceAttachments, deleteChatData, markChatDeleting, unmarkChatDeleting } from './attachments'
import { boundedQuery } from './searchQuery'
import { cancelChatRuns } from './engine'
import { t, backendApi } from './runtime'
import path from 'path-browserify'
import { clampChatTitle } from '../types'
import type { AiChatSummary, AiChatThread, AiMessage } from '../types'
import { runExclusive } from './fileQueue'
import { projectExists } from './projects'
import { transportValue } from './transport'
import { clearTrajectoryCache } from './trajectory/store'
import { keepUsage } from './usageBudgets'
import { chatFileOf, chatInstructionsNote, chatSettingsOf, chatStore, isChatId, mergeChatFile, messageFingerprint, threadOf, type ChatFile, type ChatStore } from './persistence/chatStore'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { z } from 'zod'

// ── Chats ─────────────────────────────────────────────────────────────────────
// Every conversation, app chat or Telegram/WhatsApp mirror, is one folder `chats/<id>/` (see persistence/chatStore.ts):
// `chat.json` for its identity and settings, `events.jsonl` for its history, and `instructions.md` only once the user
// writes instructions for that chat.

function messagePreview(messages: AiMessage[]): string {
  const message = [...messages].reverse().find(message => (message.role === 'assistant' || message.role === 'user') && message.content.trim())
  return message?.content.replace(/\s+/g, ' ').trim().slice(0, 240) ?? ''
}

function summaryOf(meta: ChatFile): AiChatSummary {
  // Only fields that are set: an explicit undefined would change object identity for equality-based consumers.
  const summary: AiChatSummary = { id: meta.id, title: meta.title, updatedAt: meta.updatedAt }
  if (meta.preview) summary.preview = meta.preview
  if (meta.projectId) summary.projectId = meta.projectId
  if (meta.model) summary.model = meta.model
  if (meta.profileId) summary.profileId = meta.profileId
  if (meta.source) summary.source = meta.source
  if (meta.channelId) summary.channelId = meta.channelId
  if (meta.channelName) summary.channelName = meta.channelName
  if (meta.channelIdentity) summary.channelIdentity = meta.channelIdentity
  if (meta.commands?.length) summary.commands = meta.commands
  if (meta.pinned) summary.pinned = true
  return summary
}
const listed = (meta: ChatFile, includeEmpty: boolean): boolean => includeEmpty || Boolean(meta.messageCount) || Boolean(meta.pendingMessages?.length)

/** The chats' summaries, newest first, from their `chat.json` files only. */
export async function listChats(realmRoot: string, includeEmpty = false, api: OwnerApi = backendApi()): Promise<AiChatSummary[]> {
  return (await chatStore(api, realmRoot).list()).filter(meta => listed(meta, includeEmpty)).map(summaryOf).sort((a, b) => b.updatedAt - a.updatedAt)
}

export const CHAT_PAGE_SIZE = 200

/** One page of non-empty chat summaries in id order; `cursor` names the last chat read while more remain. */
export async function listChatPage(realmRoot: string, page: { limit?: number; cursor?: string } = {}, api: OwnerApi = backendApi()): Promise<{ chats: AiChatSummary[]; cursor?: string }> {
  const store = chatStore(api, realmRoot)
  const folders = (await store.folders()).sort((a, b) => a.id < b.id ? -1 : 1)
  const limit = page.limit ?? CHAT_PAGE_SIZE, chats: AiChatSummary[] = []
  let index = page.cursor === undefined ? 0 : folders.findIndex(folder => folder.id > page.cursor!)
  if (index < 0) index = folders.length
  for (; index < folders.length && chats.length < limit; index++) {
    const meta = await store.listed(folders[index])
    if (meta && listed(meta, false)) chats.push(summaryOf(meta))
  }
  return index < folders.length ? { chats, cursor: folders[index - 1].id } : { chats }
}

export async function readChat(realmRoot: string, id: string, api: OwnerApi = backendApi()): Promise<AiChatThread | null> {
  const store = chatStore(api, realmRoot)
  const meta = await store.meta(id)
  if (!meta) return null
  const [log, run] = await Promise.all([store.log(id), store.run(id)])
  return transportValue(threadOf(meta, log.messages.slice(), run))
}

// ── Content Search ────────────────────────────────────────────────────────────
// `chat_search` is a cache: one row per saved chat with its title and user/assistant text, rebuilt from the chat files.

const searchable = (messages: AiMessage[]): AiMessage[] => messages.filter(message => (message.role === 'user' || message.role === 'assistant') && typeof message.content === 'string')

async function indexChat(thread: AiChatThread, api: OwnerApi = backendApi()): Promise<void> {
  if (!thread.messages.length && !thread.pendingMessages?.length) { await api.data.dataset('chat_search').delete({ id: thread.id }); return }
  const messages = searchable(thread.messages)
  await api.data.dataset('chat_search').upsert({ id: thread.id, title: thread.title, content: messages.map(message => message.content).join('\n'), preview: messagePreview(messages), updatedAt: thread.updatedAt })
}

async function indexChatAppend(thread: AiChatThread, existing: AiMessage[], appended: AiMessage[], api: OwnerApi): Promise<void> {
  if (!thread.messages.length && !thread.pendingMessages?.length) return indexChat(thread, api)
  const dataset = api.data.dataset('chat_search')
  const row = await dataset.get({ id: thread.id })
  const indexed = searchable(existing), length = indexed.reduce((sum, message) => sum + message.content.length, Math.max(0, indexed.length - 1))
  if (!row || row.title !== thread.title || typeof row.content !== 'string' || row.content.length !== length || (indexed.length > 0 && !row.content.endsWith(indexed[indexed.length - 1].content))) return indexChat(thread, api)
  const added = searchable(appended)
  if (!added.length) return
  const text = added.map(message => message.content).join('\n')
  await dataset.upsert({ id: thread.id, title: thread.title, content: indexed.length ? `${row.content}\n${text}` : text, preview: messagePreview(searchable(thread.messages)), updatedAt: thread.updatedAt })
}

async function updateChatSearch(operation: () => Promise<void>, api: OwnerApi = backendApi()): Promise<void> {
  try { await operation() } catch (error) { api.rpc.emit('backendError', String(error)) }
}

/** Brings the search cache in line with the chat files: only rows whose chat changed are rebuilt, from that chat alone. */
export async function rebuildChatSearch(realmRoot: string, api: OwnerApi = backendApi()): Promise<void> {
  const dataset = api.data.dataset('chat_search')
  // Only each row's identity and freshness, a page at a time: every conversation's indexed text at once ran the backend out of memory.
  const existing = new Map<unknown, DatasetRecord>()
  let cursor: string | undefined
  do {
    const page = await boundedQuery(dataset, { select: ['id', 'title', 'updatedAt'], limit: 100, cursor })
    for (const row of page.rows) existing.set(row.id, row)
    cursor = page.cursor
  } while (cursor)
  for (const summary of await listChats(realmRoot, false, api)) {
    const cached = existing.get(summary.id)
    if (!cached || cached.updatedAt !== summary.updatedAt || cached.title !== summary.title) {
      const thread = await readChat(realmRoot, summary.id, api)
      if (thread) await indexChat(thread, api)
    }
    existing.delete(summary.id)
  }
  for (const id of existing.keys()) if (typeof id === 'string') await dataset.delete({ id })
}

// ── Saving ────────────────────────────────────────────────────────────────────

export type SavedChatConfiguration = Pick<AiChatThread, 'configurationRevision' | 'configurationHash' | 'instructionsPath'>

const invalid = (id: string) => new Error(t('assistant.backend.invalidChat', { value: id }))
const settingsHash = (settings: ReturnType<typeof chatSettingsOf>) => bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(settings))))

/**
 * The revision and hash of a chat's settings after a save of `next`: a changed model, effort, personality, parser or
 * command list needs the revision that was read and raises it by one; an unchanged one keeps it.
 */
export function settingsRevision(prior: ChatFile | null, next: Partial<AiChatThread>): Required<Pick<AiChatThread, 'configurationRevision' | 'configurationHash'>> {
  const settings = chatSettingsOf(next), hash = settingsHash(settings)
  if (!prior) return { configurationRevision: 1, configurationHash: hash }
  const current = prior.configurationRevision ?? 0
  if (settingsHash(chatSettingsOf(prior)) === hash) return { configurationRevision: current, configurationHash: hash }
  if (!Number.isSafeInteger(next.configurationRevision) || next.configurationRevision! < 0) throw Object.assign(new Error('Read the configuration before changing it'), { code: 'REVISION_REQUIRED', outcome: 'not-applied' })
  if (next.configurationRevision !== current) throw Object.assign(new Error('Conversation settings changed; reload the conversation before updating them'), { code: 'REVISION_CONFLICT', outcome: 'not-applied', currentRevision: current })
  return { configurationRevision: current + 1, configurationHash: hash }
}

export async function saveChat(realmRoot: string, thread: AiChatThread, api: OwnerApi = backendApi()): Promise<SavedChatConfiguration> {
  if (!isChatId(thread.id)) throw invalid(thread.id)
  const store = chatStore(api, realmRoot)
  return runExclusive(`chat:${thread.id}`, async () => {
    await assertChatWritable(thread.id, api)
    if (thread.projectId && !await projectExists(thread.projectId, api)) delete thread.projectId
    const moved = await referenceAttachments(thread.id, [...thread.messages, ...(thread.pendingMessages ?? []).map(item => ({ role: 'user' as const, content: item.text, attachmentIds: item.attachments?.flatMap(attachment => attachment.id ? [attachment.id] : []) }))], api)
    if (moved.size) {
      for (const message of thread.messages) for (const file of message.attachmentFiles ?? []) file.path = moved.get(file.path) ?? file.path
      for (const item of thread.pendingMessages ?? []) for (const file of item.attachments ?? []) file.path = moved.get(file.path) ?? file.path
    }
    const prior = await store.meta(thread.id)
    Object.assign(thread, settingsRevision(prior, thread), { instructionsPath: chatInstructionsNote(thread.id) })
    const meta = mergeChatFile(prior, chatFileOf(thread))
    Object.assign(thread, { title: meta.title, titleOrigin: meta.titleOrigin, titleRevision: meta.titleRevision, channelIdentity: meta.channelIdentity })
    const log = await store.log(thread.id)
    const existing = log.messages.slice(), prefix = existing.every((_message, index) => index < thread.messages.length && log.fingerprints[index] === messageFingerprint(thread.messages[index]))
    await store.commit(thread.id, { messages: thread.messages, meta })
    await updateChatSearch(() => prefix ? indexChatAppend(thread, existing, thread.messages.slice(existing.length), api) : indexChat(thread, api), api)
    return { configurationRevision: thread.configurationRevision, configurationHash: thread.configurationHash, instructionsPath: thread.instructionsPath }
  }, api)
}

async function existingChat(store: ChatStore, id: string, api: OwnerApi): Promise<ChatFile> {
  try {
    if (isChatId(id)) {
      await assertChatWritable(id, api)
      const meta = await store.meta(id)
      if (meta) return meta
    }
  } catch (error) { throw Object.assign(error instanceof Error ? error : new Error(String(error)), { outcome: 'not-applied', retryable: false }) }
  throw Object.assign(new Error(t('assistant.surface.missing')), { code: 'CONVERSATION_NOT_FOUND', outcome: 'not-applied', retryable: false })
}

async function reindex(realmRoot: string, id: string, api: OwnerApi): Promise<void> {
  await updateChatSearch(async () => { const thread = await readChat(realmRoot, id, api); if (thread) await indexChat(thread, api) }, api)
}

export const chatPropertiesSchema = z.object({
  title: z.string().max(10000), pinned: z.boolean(), profileId: z.string().max(256).nullable(),
  model: z.object({ provider: z.string().min(1).max(64), model: z.string().min(1).max(512), connectionId: z.string().min(1).max(256).optional() }).strict().nullable(),
  reasoningEffort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).nullable(),
  commands: z.array(z.object({ name: z.string().trim().min(1).max(256), prompt: z.string().trim().min(1).max(500000), description: z.string().max(10000).optional(), argument: z.string().max(10000).optional() }).strict()).max(100)
}).strict()
/** What a person sets on a conversation. A null personality or effort, like a null model, means the default. */
export type ChatProperties = z.infer<typeof chatPropertiesSchema>
const propertiesOf = (meta: ChatFile): ChatProperties => ({ title: meta.title, pinned: meta.pinned === true, profileId: meta.profileId ?? null, model: meta.model ?? null, reasoningEffort: meta.reasoningEffort ?? null, commands: structuredClone(meta.commands ?? []) })

export async function chatProperties(realmRoot: string, id: string, api: OwnerApi = backendApi()): Promise<ChatProperties | null> {
  const meta = isChatId(id) ? await chatStore(api, realmRoot).meta(id) : null
  return meta && propertiesOf(meta)
}

/** Changes a conversation's properties in its chat file and leaves its history alone. `expected` guards an undo. */
export async function updateChatProperties(realmRoot: string, id: string, patch: Partial<ChatProperties>, api: OwnerApi = backendApi(), expected?: (current: ChatProperties) => boolean): Promise<void> {
  const title = patch.title === undefined ? undefined : clampChatTitle(patch.title)
  if (title === '') throw Object.assign(new Error('Chat title is empty'), { code: 'INVALID_INPUT', outcome: 'not-applied' })
  const store = chatStore(api, realmRoot)
  return runExclusive(`chat:${id}`, async () => {
    const meta = await existingChat(store, id, api)
    if (expected && !expected(propertiesOf(meta))) throw stale()
    const { title: _title, pinned, ...values } = patch
    const next: ChatFile = { ...meta, ...(Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value ?? undefined])) as Partial<ChatFile>), ...(pinned === undefined ? {} : { pinned: pinned || undefined }), model: values.model === undefined ? meta.model ?? null : values.model }
    if (!next.commands?.length) delete next.commands
    if (title !== undefined) Object.assign(next, meta.source ? { channelIdentity: meta.channelIdentity || meta.title } : {}, { title, titleOrigin: 'manual', titleRevision: (meta.titleRevision ?? 0) + 1 })
    if (Object.keys(values).length) Object.assign(next, settingsRevision(meta, { ...next, configurationRevision: meta.configurationRevision ?? 0 }))
    await store.writeMeta(id, next)
    if (title !== undefined) await reindex(realmRoot, id, api)
  }, api)
}

export const renameChat = (realmRoot: string, id: string, title: string, api: OwnerApi = backendApi()): Promise<void> => updateChatProperties(realmRoot, id, { title }, api)
export const setChatPinned = (realmRoot: string, id: string, pinned: boolean, api: OwnerApi = backendApi()): Promise<void> => updateChatProperties(realmRoot, id, { pinned }, api)

export async function applyGeneratedTitle(realmRoot: string, id: string, title: string, expected: { title: string; revision: number }, api: OwnerApi = backendApi()): Promise<boolean> {
  if (!isChatId(id) || !title.trim()) return false
  const store = chatStore(api, realmRoot)
  return runExclusive(`chat:${id}`, async () => {
    await assertChatWritable(id, api)
    const meta = await store.meta(id)
    if (!meta || meta.titleOrigin !== 'fallback' || meta.title !== expected.title || (meta.titleRevision ?? 0) !== expected.revision) return false
    await store.writeMeta(id, { ...meta, title, titleOrigin: 'generated', titleRevision: expected.revision + 1, ...(meta.source ? { channelIdentity: meta.channelIdentity || meta.title } : {}) })
    await reindex(realmRoot, id, api)
    api.rpc.emit('conversations.changed', { id })
    return true
  }, api)
}

/** Removes the chat completely: its folder, its attachments in a configured folder, its channel records and its search row. */
export async function deleteChat(realmRoot: string, id: string, api: OwnerApi = backendApi()): Promise<void> {
  if (!isChatId(id)) return
  await runExclusive(`chat:${id}`, async () => { markChatDeleting(id) }, api)
  await cancelChatRuns(id, api)
  await stopChatProcesses(id, true, api)
  await runExclusive(`chat:${id}`, async () => {
    await keepUsage(chatStore(api, realmRoot), id)
    await deleteChatData(id, api, realmRoot)
    await updateChatSearch(async () => { await api.data.dataset('chat_search').delete({ id }) }, api)
  }, api)
}

/** The `/clear` command: the history, run, context and trajectory go; the chat, its settings and its files stay. */
export async function clearChat(realmRoot: string, id: string, api: OwnerApi = backendApi()): Promise<void> {
  if (!isChatId(id)) return
  const store = chatStore(api, realmRoot)
  return runExclusive(`chat:${id}`, async () => {
    await assertChatWritable(id, api)
    const meta = await store.meta(id)
    if (!meta) return
    await keepUsage(store, id)
    const run = await store.run(id)
    const spilled = (await store.log(id)).messages.flatMap(message => message.spill ? [message.spill.file] : [])
    await store.commit(id, { messages: [], events: [{ type: 'context', usage: null }, { type: 'anchor', anchor: null }, { type: 'compaction', compaction: { id: crypto.randomUUID(), stage: 'reset' } }], ...(run ? { run: { revision: run.revision, state: 'IDLE', runId: null, queue: [], paused: false, error: null } } : {}) })
    for (const name of ['trajectory.jsonl', 'tool-schemas.json'] as const) await store.files.remove(store.file(id, name))
    // The cleared messages' full tool results go with them.
    for (const file of spilled) await store.files.remove(`${store.outputsDir(id)}/${file}`)
    clearTrajectoryCache(id, store)
    const cleared = { ...meta, preview: '', messageCount: 0, updatedAt: Date.now() }
    await store.writeMeta(id, cleared)
    await updateChatSearch(() => indexChat(threadOf(cleared, []), api), api)
  }, api)
}

// ── Chat restore (command receipts and renderer reverts for delete/clear) ────
// Only a chat with no attachments and a bounded folder can be captured; its exact bytes are rewritten only while the
// chat still has the revision observed right after the original operation.
const CHAT_SNAPSHOT_BYTES = 512 * 1024
const chatEntrySchema = z.object({ path: z.string().min(1).max(512).refine(value => value.split('/').every(part => part && part !== '.' && part !== '..')), kind: z.enum(['folder', 'file']), base64: z.string().max(CHAT_SNAPSHOT_BYTES * 2).optional() }).strict()
export const chatSnapshotSchema = z.object({ id: z.string().min(1).max(256).refine(isChatId), entries: z.array(chatEntrySchema).min(1).max(64) }).strict()
export type ChatSnapshot = z.infer<typeof chatSnapshotSchema>
const encode = (text: string): string => { const bytes = new TextEncoder().encode(text); let binary = ''; for (let start = 0; start < bytes.length; start += 32768) binary += String.fromCharCode(...bytes.subarray(start, start + 32768)); return btoa(binary) }
const decode = (base64: string): string => new TextDecoder().decode(Uint8Array.from(atob(base64), character => character.charCodeAt(0)))
async function chatEntries(store: ChatStore, id: string): Promise<ChatSnapshot['entries'] | null> {
  const dir = store.dir(id), own = await store.shared(id), entries: ChatSnapshot['entries'] = [], pending = ['']
  let bytes = 0
  while (pending.length) {
    const rel = pending.shift()!
    const children = (await store.files.list(rel ? `${dir}/${rel}` : dir)).filter(entry => rel || !own || own.includes(entry.name)).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    for (const entry of children) {
      const child = rel ? `${rel}/${entry.name}` : entry.name
      if (entries.length >= 64 || entry.kind === 'symlink') return null
      if (entry.kind === 'directory') { entries.push({ path: child, kind: 'folder' }); pending.push(child); continue }
      const text = await store.files.read(`${dir}/${child}`) ?? ''
      bytes += new TextEncoder().encode(text).length
      if (bytes > CHAT_SNAPSHOT_BYTES) return null
      entries.push({ path: child, kind: 'file', base64: encode(text) })
    }
  }
  return entries
}
const stale = () => Object.assign(new Error('The conversation changed after this operation; restoring it would overwrite newer changes'), { code: 'UNDO_CONFLICT_STALE_TARGET', outcome: 'not-applied' })
export async function chatRevision(realmRoot: string, id: string, api: OwnerApi = backendApi()): Promise<string> {
  const store = chatStore(api, realmRoot)
  const exists = isChatId(id) && (await store.shared(id) ?? await store.files.list(store.dir(id))).length > 0
  const entries = exists ? await chatEntries(store, id) : []
  const meta = exists && !entries ? await store.meta(id) : null
  return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify({ exists, entries: entries?.map(entry => [entry.path, entry.kind, entry.base64 === undefined ? null : bytesToHex(sha256(new TextEncoder().encode(entry.base64)))]) ?? { unbounded: meta?.updatedAt ?? null } }))))
}
export async function captureChat(realmRoot: string, id: string, api: OwnerApi = backendApi()): Promise<ChatSnapshot | null> {
  if (!isChatId(id)) return null
  const store = chatStore(api, realmRoot)
  if (!await store.exists(id) || (await store.log(id)).attachments.size) return null
  const entries = await chatEntries(store, id)
  return entries?.length && !entries.some(entry => entry.path.startsWith('attachments/')) ? { id, entries } : null
}
export async function restoreChat(realmRoot: string, raw: unknown, expectedRevision: unknown, api: OwnerApi = backendApi()): Promise<void> {
  const snapshot = chatSnapshotSchema.parse(raw), store = chatStore(api, realmRoot), dir = store.dir(snapshot.id)
  await runExclusive(`chat:${snapshot.id}`, async () => {
    if (typeof expectedRevision !== 'string' || await chatRevision(realmRoot, snapshot.id, api) !== expectedRevision) throw stale()
    unmarkChatDeleting(snapshot.id)
    await store.exclusive(snapshot.id, async () => {
      const own = await store.shared(snapshot.id)
      store.invalidate(snapshot.id)
      for (const target of own ? own.map(name => path.join(dir, name)) : [dir]) await store.files.remove(target)
      for (const entry of snapshot.entries) if (entry.kind === 'file') await store.files.write(path.join(dir, entry.path), decode(entry.base64 ?? ''))
      store.invalidate(snapshot.id)
    })
    await reindex(realmRoot, snapshot.id, api)
  }, api)
}
