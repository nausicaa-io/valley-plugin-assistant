import type { PluginBackendOperationContext } from '@valley/plugin-sdk'
type OwnerApi = PluginBackendOperationContext['api']
import path from 'path-browserify'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import type { AiMessage, InboundAttachment } from '../types'
import { backendApi, REALM_ROOT } from './runtime'
import * as fs from './filesystem'
import { runExclusive } from './fileQueue'
import { detectType } from './attachments/detectType'
import { effectiveSettings } from './configuration/settings'
import { ASSISTANT_DATA, chatStore, isChatId, type ChatAttachment, type ChatStore } from './persistence/chatStore'
import { channelStore } from './persistence/channelStore'
import { cacheKey, extractFile, imagesDir, turnExtractionFile } from './attachments/cacheKeys'

// ── Attachments ───────────────────────────────────────────────────────────────
// A file belongs to exactly one chat and is recorded in that chat's history (`attachment` events). It lives in the chat's
// own `attachments/` folder, or in `<folder>/<chat id>/` when a Default attachment folder is configured (the setting is
// stored empty when unset and resolved when a file is imported). A file imported before its chat is known (a channel
// download) waits in `state/unclaimed/<attachment id>/` until the chat first references it, then moves into the chat.

export type Attachment = ChatAttachment
const digest = (bytes: Uint8Array): string => bytesToHex(sha256(bytes))
const DATA = `${REALM_ROOT}/${ASSISTANT_DATA}`
const unclaimedDir = `${DATA}/state/unclaimed`

/** The folder a chat's imports go to: `chats/<id>/attachments/` by default, `<folder>/<id>/` for a configured realm folder. */
export function chatAttachmentFolder(chatId: string, folder = ''): string {
  if (!isChatId(chatId)) throw new Error('Invalid conversation for attachments')
  return folder.trim() ? path.join(fs.bindAttachmentFolder(folder), chatId) : `${DATA}/chats/${chatId}/attachments`
}

// Chats being deleted in this backend: late writes (a turn finishing, a download landing) must not bring them back.
const deleting = new WeakMap<object, Set<string>>()
const deletingChats = (): Set<string> => { const owner = backendApi(); let set = deleting.get(owner); if (!set) deleting.set(owner, set = new Set()); return set }
export function markChatDeleting(id: string): void { deletingChats().add(id) }
export function unmarkChatDeleting(id: string): void { deletingChats().delete(id) }
export async function assertChatWritable(chatId: string, _api: OwnerApi = backendApi()): Promise<void> {
  if (deletingChats().has(chatId)) throw new Error('This conversation has been deleted')
}

export function attachmentFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? ''
  const ext = path.extname(base).slice(0, 16), stem = base.slice(0, base.length - path.extname(base).length)
  const clean = (value: string) => value.replace(/[\u0000-\u001f\u007f:*?"<>|]/g, '_').replace(/^[.\s]+/, '').trim()
  return `${clean(stem).slice(0, 120) || 'attachment'}${ext.replace(/[^A-Za-z0-9.]/g, '')}`
}
/** A file name in the folder that no file uses yet: `name.ext`, then `name (2).ext`, … */
async function freeFile(folder: string, fileName: string, api: OwnerApi): Promise<string> {
  const name = attachmentFileName(fileName), ext = path.extname(name), stem = name.slice(0, name.length - ext.length)
  for (let n = 1; n <= 500; n++) {
    const candidate = path.join(folder, n === 1 ? name : `${stem} (${n})${ext}`)
    if (!await api.storage.stat(await fs.storageLocation(candidate, 'write', api))) return candidate
  }
  return path.join(folder, `${stem}-${crypto.randomUUID()}${ext}`)
}

async function location(record: Pick<Attachment, 'path'>, api: OwnerApi = backendApi()) {
  if (!record.path.startsWith(`${ASSISTANT_DATA}/`)) fs.bindAttachmentFolder(path.dirname(path.dirname(record.path)))
  return fs.storageLocation(path.join(REALM_ROOT, record.path), 'write', api)
}
async function readBytes(record: Attachment, api: OwnerApi = backendApi()): Promise<Uint8Array> {
  const target = await location(record, api)
  let offset = 0
  const chunks: Uint8Array[] = []
  for (;;) {
    const part = await api.storage.readBytes(target, { offset, maxBytes: 1024 * 1024 })
    chunks.push(Uint8Array.from(atob(part.base64), char => char.charCodeAt(0)))
    if (chunks.reduce((sum, chunk) => sum + chunk.length, 0) > 32 * 1024 * 1024) throw new Error('Attachment read exceeded its limit')
    if (part.done) break
    if (part.nextOffset <= offset || part.nextOffset > 32 * 1024 * 1024) throw new Error('Attachment read exceeded its limit')
    offset = part.nextOffset
  }
  const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0))
  offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
  return bytes
}

/** Where an import lands: the chat's folder when the chat is known, else its own unclaimed folder. */
async function destination(id: string, fileName: string, chatId: string | undefined, folder: string, api: OwnerApi): Promise<string> {
  if (chatId) { await assertChatWritable(chatId, api); await chatStore(api).openDraft(chatId); return freeFile(chatAttachmentFolder(chatId, folder), fileName, api) }
  return path.join(unclaimedDir, id, attachmentFileName(fileName))
}
async function recordImport(record: Attachment, chatId: string | undefined, api: OwnerApi): Promise<void> {
  if (chatId) await chatStore(api).append(chatId, [{ type: 'attachment', attachment: record }])
  else await fs.atomicWriteFile(path.join(unclaimedDir, `${record.id}.json`), JSON.stringify(record), api)
}
const inbound = (record: Attachment): InboundAttachment => ({ id: record.id, path: record.path, kind: record.kind, fileName: record.fileName, mime: record.mime })

export async function importAttachment(input: { fileName: string; kind: InboundAttachment['kind']; mime?: string; bytes: Uint8Array; folder?: string; chatId?: string }, api: OwnerApi = backendApi()): Promise<InboundAttachment> {
  if (input.bytes.length > Math.min(32 * 1024 * 1024, (await effectiveSettings(REALM_ROOT, api)).importMaxBytes)) throw new Error('Attachment exceeds the in-memory import limit. Use bounded file streaming for larger imports.')
  const id = crypto.randomUUID(), detected = detectType(input.bytes, input.mime, input.fileName)
  const folder = input.folder ?? String(api.settings.get().attachmentFolder ?? '')
  const file = await destination(id, input.fileName, input.chatId, folder, api)
  await fs.atomicWriteFile(file, input.bytes, api)
  const record: Attachment = { id, path: path.relative(REALM_ROOT, file), fileName: input.fileName, mime: detected.mime, kind: detected.kind, sha256: digest(input.bytes), createdAt: Date.now(), state: 'ready' }
  await recordImport(record, input.chatId, api)
  return inbound(record)
}

/** Streams a host file handle into the chat's folder (or the unclaimed folder) without holding it in memory. */
export async function importAttachmentFile(input: { fileHandle: string; fileName: string; mime?: string; kind: InboundAttachment['kind']; folder?: string; chatId?: string }, api: OwnerApi = backendApi()): Promise<InboundAttachment> {
  const settings = await effectiveSettings(REALM_ROOT, api)
  const id = crypto.randomUUID(), file = await destination(id, input.fileName, input.chatId, input.folder ?? settings.attachmentFolder, api)
  const temporary = `${file}.part-${id}`
  await fs.mkdir(path.dirname(file), { recursive: true }, api)
  const target = await fs.storageLocation(temporary, 'write', api), hasher = sha256.create()
  let offset = 0, detected: ReturnType<typeof detectType> | undefined
  try {
    for (;;) {
      const part = await api.files.read(input.fileHandle, { offset, maxBytes: 1024 * 1024 })
      const bytes = Uint8Array.from(atob(part.base64), character => character.charCodeAt(0))
      if (offset + bytes.length > settings.importMaxBytes) throw new Error('Attachment exceeds the configured import limit')
      detected ??= detectType(bytes, input.mime, input.fileName)
      hasher.update(bytes)
      await api.storage.writeBytes(target, part.base64, offset > 0)
      if (!part.done && !bytes.length) throw new Error('Attachment stream stopped before completion')
      offset += bytes.length
      if (part.done) break
    }
    await fs.rename(temporary, file, api)
  } catch (error) { await fs.rm(temporary, { force: true }, api).catch(() => undefined); throw error }
  const record: Attachment = { id, path: path.relative(REALM_ROOT, file), fileName: input.fileName, mime: detected!.mime, kind: detected!.kind, sha256: bytesToHex(hasher.digest()), createdAt: Date.now(), state: 'ready' }
  await recordImport(record, input.chatId, api)
  return inbound(record)
}

async function unclaimed(id: string, api: OwnerApi): Promise<Attachment | null> {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null
  try { return JSON.parse(await fs.readFile(path.join(unclaimedDir, `${id}.json`), 'utf8', api)) as Attachment } catch { return null }
}

async function chatAttachment(id: string, chatId: string, api: OwnerApi): Promise<Attachment> {
  const record = isChatId(chatId) ? (await chatStore(api).log(chatId)).attachments.get(id) : undefined
  if (!record) throw new Error('Attachment is not available to this conversation')
  return record
}

export async function conversationAttachmentMetadata(id: string, chatId: string, api: OwnerApi = backendApi()): Promise<{ attachment: Attachment; bytes: number }> {
  const attachment = await chatAttachment(id, chatId, api)
  const stat = await api.storage.stat(await location(attachment, api))
  if (!stat || stat.kind !== 'file') throw new Error('Attachment file is unavailable')
  return { attachment, bytes: stat.size }
}

/**
 * The chat an attachment path belongs to: `…/chats/<id>/attachments/<file>`, or `<folder>/<id>/<file>` inside the
 * configured attachment folder. Any other path is not an attachment.
 */
function owningChat(file: string, api: OwnerApi): string | null {
  const parts = file.split('/')
  if (file.startsWith(`${ASSISTANT_DATA}/chats/`)) return parts.length === 8 && parts[6] === 'attachments' ? parts[5] : null
  const folder = String(api.settings?.get?.().attachmentFolder ?? '').trim().replace(/\/+$/, '')
  if (!folder || !file.startsWith(`${folder}/`)) return null
  const rest = file.slice(folder.length + 1).split('/')
  return rest.length === 2 ? rest[0] : null
}

/** The attachment record for a realm-relative path, from the chat (or unclaimed import) that path belongs to. */
export async function findAttachment(file: string, api: OwnerApi = backendApi()): Promise<Attachment | null> {
  if (file.startsWith(`${ASSISTANT_DATA}/state/unclaimed/`)) { const record = await unclaimed(file.split('/').at(-2) ?? '', api); return record?.path === file ? record : null }
  const chatId = owningChat(file, api)
  if (!chatId || !isChatId(chatId) || !await chatStore(api).exists(chatId)) return null
  return [...(await chatStore(api).log(chatId)).attachments.values()].find(record => record.path === file) ?? null
}

export async function readConversationAttachment(id: string, chatId: string, api: OwnerApi = backendApi()): Promise<{ attachment: Attachment; bytes: Uint8Array }> {
  const attachment = await chatAttachment(id, chatId, api)
  const bytes = await readBytes(attachment, api)
  if (digest(bytes) !== attachment.sha256) throw new Error('Attachment has changed; preserved without reading it into the model')
  return { attachment, bytes }
}

export async function listConversationAttachments(chatId: string, api: OwnerApi = backendApi()): Promise<Attachment[]> {
  return isChatId(chatId) && await chatStore(api).exists(chatId) ? [...(await chatStore(api).log(chatId)).attachments.values()] : []
}
export async function openOwnedAttachment(file: string, api: OwnerApi = backendApi()): Promise<import('@valley/plugin-sdk/pluginNative').PluginFileHandle | null> {
  const record = await findAttachment(file, api)
  if (!record) return null
  return api.storage.exportFile(await location(record, api))
}

/**
 * Makes every attachment the messages name available to the chat: a file already recorded in the chat stays, an
 * unclaimed import moves into the chat's folder and is recorded there. Returns the moved paths, old to new.
 */
export async function referenceAttachments(chatId: string, messages: AiMessage[], api: OwnerApi = backendApi()): Promise<Map<string, string>> {
  return runExclusive('attachment-ownership', async () => {
    await assertChatWritable(chatId, api)
    const moved = new Map<string, string>(), ids = [...new Set(messages.flatMap(message => message.attachmentIds ?? []))]
    if (!ids.length) return moved
    const log = await chatStore(api).log(chatId)
    for (const id of ids) {
      if (log.attachments.has(id)) continue
      const record = await unclaimed(id, api)
      if (!record) throw new Error(`Attachment is unavailable: ${id}`)
      const folder = chatAttachmentFolder(chatId, String(api.settings.get().attachmentFolder ?? ''))
      await fs.mkdir(folder, { recursive: true }, api)
      const target = await freeFile(folder, record.fileName, api)
      await fs.rename(path.join(REALM_ROOT, record.path), target, api)
      const next = { ...record, path: path.relative(REALM_ROOT, target) }
      await chatStore(api).append(chatId, [{ type: 'attachment', attachment: next }])
      await fs.rm(path.join(unclaimedDir, id), { recursive: true, force: true }, api)
      await fs.rm(path.join(unclaimedDir, `${id}.json`), { force: true }, api)
      moved.set(record.path, next.path)
    }
    return moved
  }, api)
}

/** Removes the file of an attachment unless the user changed it since the import; a changed file is kept and named. */
async function removeFile(record: Attachment, api: OwnerApi): Promise<string | undefined> {
  const target = await location(record, api)
  if (!await api.storage.stat(target)) return
  if (digest(await readBytes(record, api)) !== record.sha256) return `Attachment changed; preserved ${record.path}`
  await api.storage.remove(target, { missingOk: true })
}

/** Removes a composer draft attachment that no message of its chat uses, sent or still queued. */
export async function discardAttachment(id: string, chatId: string | undefined, api: OwnerApi = backendApi()): Promise<void> {
  await runExclusive('attachment-ownership', async () => {
    const loose = await unclaimed(id, api)
    if (loose) { await fs.rm(path.join(unclaimedDir, id), { recursive: true, force: true }, api); await fs.rm(path.join(unclaimedDir, `${id}.json`), { force: true }, api); return }
    if (!chatId || !isChatId(chatId)) return
    const store = chatStore(api), log = await store.log(chatId), record = log.attachments.get(id)
    const queued = [...(await store.meta(chatId))?.pendingMessages ?? []].flatMap(item => item.attachments ?? []).concat((await store.run(chatId))?.queue.flatMap(turn => turn.attachments) ?? [])
    if (!record || log.messages.some(message => message.attachmentIds?.includes(id)) || queued.some(file => file.id === id)) return
    const preserved = await removeFile(record, api)
    if (preserved) throw new Error(preserved)
    await store.append(chatId, [{ type: 'attachment', attachment: { ...record, state: 'removed' } }])
  }, api)
}

/**
 * Deletes everything of a chat. Its folder is first taken out of every listing (renamed into `chats/.deleting/`), then
 * its attachments in a configured folder are removed (a file the user changed is preserved and named in the error), that
 * folder too when it is left empty, the chat's channel records and the host's plan artifacts for it, and finally its own
 * folder. A deletion cut short is finished at the next start from the renamed folder.
 */
export async function deleteChatData(id: string, api: OwnerApi = backendApi(), root = REALM_ROOT): Promise<void> {
  await runExclusive('attachment-ownership', async () => {
    const store = chatStore(api, root), dir = await store.hide(id)
    await finishDeletion(store, id, dir, api)
  }, api)
}
/** The chat's entries in `cache/`: Office readings and model-sized images of its files, and the text its turns read. */
async function removeChatCache(store: ChatStore, id: string, dir: string): Promise<void> {
  const log = await store.logAt(dir)
  const keys = [...log.attachments.values()].flatMap(record => record.sha256 ? [cacheKey(id, record.sha256)] : [])
  for (const key of keys) await store.files.remove(extractFile(key))
  for (const extraction of log.extractions.keys()) await store.files.remove(turnExtractionFile(id, extraction))
  const prefixes = new Set([...keys, ...log.messages.flatMap(message => message.images ?? []).map(ref => ref.key.replace(/-(?:model|p\d+)$/, ''))])
  for (const entry of await store.files.list(imagesDir)) if ([...prefixes].some(prefix => entry.name.startsWith(`${prefix}-`))) await store.files.remove(`${imagesDir}/${entry.name}`)
}
// A failure keeps the renamed folder, so the next start tries again; a file the user changed is kept and reported once.
async function finishDeletion(store: ChatStore, id: string, dir: string | null, api: OwnerApi): Promise<void> {
  const failures: string[] = [], preserved: string[] = [], folders = new Set<string>()
  if (dir) for (const record of (await store.logAt(dir)).attachments.values()) {
    if (record.path.startsWith(`${ASSISTANT_DATA}/chats/`)) continue
    folders.add(path.join(store.root, path.dirname(record.path)))
    try { const kept = await removeFile(record, api); if (kept) preserved.push(kept) } catch (error) { failures.push(error instanceof Error ? error.message : String(error)) }
  }
  const step = async (work: () => Promise<unknown>) => { try { await work() } catch (error) { failures.push(error instanceof Error ? error.message : String(error)) } }
  for (const folder of folders) if (path.basename(folder) === id) await step(async () => { if (!(await store.files.list(folder)).length) await store.files.remove(folder) })
  await step(() => channelStore(api).purge(id))
  if (dir) await step(() => removeChatCache(store, id, dir))
  if (failures.length) throw new Error(failures.join('\n'))
  if (dir) await store.files.remove(dir)
  await store.dropEmptyTrash()
  if (preserved.length) throw new Error(preserved.join('\n'))
}

/** At start: finishes chat removals cut short, drops this version's own unsaved drafts and unclaimed imports older than a day. */
export async function resumeAttachmentCleanup(api: OwnerApi = backendApi(), now = Date.now()): Promise<void> {
  const store = chatStore(api), failures: string[] = []
  await runExclusive('attachment-ownership', async () => {
    for (const { id, dir } of await store.hidden()) await finishDeletion(store, id, dir, api).catch(error => { failures.push(String(error)) })
    await store.dropEmptyTrash()
  }, api)
  await store.sweep(now)
  for (const entry of await store.files.list(unclaimedDir)) {
    if (!entry.name.endsWith('.json')) continue
    const record = await unclaimed(entry.name.slice(0, -5), api)
    if (record && now - record.createdAt < 24 * 60 * 60 * 1000) continue
    await store.files.remove(path.join(unclaimedDir, entry.name.slice(0, -5)))
    await store.files.remove(path.join(unclaimedDir, entry.name))
  }
  if (failures.length) throw new Error(failures.join('\n'))
}
