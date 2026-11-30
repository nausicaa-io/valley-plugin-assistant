import type { PluginBackendOperationContext } from '@valley/plugin-sdk'
type OwnerApi = PluginBackendOperationContext['api']
import { z } from 'zod'
import path from 'path-browserify'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import type { DatasetRecord, PluginDatasetApi } from '@valley/plugin-sdk'
import type { AiMessage, InboundAttachment } from '../types'
import { backendApi, REALM_ROOT } from './runtime'
import * as fs from './filesystem'
import { stopChatProcesses } from './processScopes'
import { runExclusive } from './fileQueue'
import { detectType } from './attachments/detectType'
import { effectiveSettings } from './configuration/settings'
import { boundedQuery } from './persistence/repositories'
import { isSafeName } from './paths'

type Attachment = DatasetRecord & { id: string; path: string; fileName: string; mime: string; kind: InboundAttachment['kind']; owned: boolean; sha256: string; state: string; createdAt: number }
type Reference = DatasetRecord & { attachmentId: string; chatId: string }
type Cleanup = DatasetRecord & { id: string; directory: string; state: string; error: string; createdAt: number }
const attachments = (api: OwnerApi) => api.data.dataset<Attachment>('attachments')
const references = (api: OwnerApi) => api.data.dataset<Reference>('attachment_refs')
const cleanups = (api: OwnerApi) => api.data.dataset<Cleanup>('chat_cleanup')
const digest = (bytes: Uint8Array): string => bytesToHex(sha256(bytes))
export async function datasetRows<T extends DatasetRecord>(dataset: PluginDatasetApi<T>, where?: import('@valley/plugin-sdk/datasets').DatasetWhere): Promise<T[]> {
  const rows: T[] = []
  let cursor: string | undefined
  do { const page = await boundedQuery(dataset, { where, limit: 500, cursor }); rows.push(...page.rows); cursor = page.cursor } while (cursor)
  return rows
}

/** Each conversation keeps its attachments in its own folder, `<attachment folder>/<chat id>/`, removed with the conversation. */
export function chatAttachmentFolder(chatId: string, folder = ''): string {
  if (!isSafeName(chatId)) throw new Error('Invalid conversation for attachments')
  return path.join(fs.bindAttachmentFolder(folder), chatId)
}
const configuredFolder = async (api: OwnerApi): Promise<string> => (await effectiveSettings(REALM_ROOT, api)).attachmentFolder
export async function ensureChatAttachmentFolder(chatId: string, api: OwnerApi = backendApi()): Promise<void> {
  await fs.mkdir(chatAttachmentFolder(chatId, await configuredFolder(api)), { recursive: true }, api)
}
function attachmentFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? ''
  const ext = path.extname(base).slice(0, 16), stem = base.slice(0, base.length - path.extname(base).length)
  const clean = (value: string) => value.replace(/[\u0000-\u001f\u007f:*?"<>|]/g, '_').replace(/^[.\s]+/, '').trim()
  return `${clean(stem).slice(0, 120) || 'attachment'}${ext.replace(/[^A-Za-z0-9.]/g, '')}`
}
/** A file name in the conversation's folder that no file uses yet: `name.ext`, then `name (2).ext`, … */
async function freeFile(folder: string, fileName: string, api: OwnerApi): Promise<string> {
  const name = attachmentFileName(fileName), ext = path.extname(name), stem = name.slice(0, name.length - ext.length)
  for (let n = 1; n <= 500; n++) {
    const candidate = path.join(folder, n === 1 ? name : `${stem} (${n})${ext}`)
    if (!await api.storage.stat(await fs.storageLocation(candidate, 'write', api))) return candidate
  }
  return path.join(folder, `${stem}-${crypto.randomUUID()}${ext}`)
}
const blobRoot = (record: Attachment): string | null => record.owned && record.path.includes('/blobs/') ? record.path.slice(0, record.path.lastIndexOf('/blobs/')) : null

async function location(record: Attachment, api: OwnerApi = backendApi()) {
  if (!record.path.startsWith('.valley/plugins/data/assistant/attachment/')) fs.bindAttachmentFolder(record.path.includes('/blobs/') ? record.path.slice(0, record.path.lastIndexOf('/blobs/')) : path.dirname(path.dirname(record.path)))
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

export async function importAttachment(input: { fileName: string; kind: InboundAttachment['kind']; mime?: string; bytes: Uint8Array; folder?: string; chatId?: string }, api: OwnerApi = backendApi()): Promise<InboundAttachment> {
  if (input.bytes.length > Math.min(32 * 1024 * 1024, (await effectiveSettings(REALM_ROOT, api)).importMaxBytes)) throw new Error('Attachment exceeds the in-memory import limit. Use bounded file streaming for larger imports.')
  return runExclusive('attachment-ownership', async () => {
    const id = crypto.randomUUID()
    const detected = detectType(input.bytes, input.mime)
    const hash = digest(input.bytes)
    const folderName = input.folder ?? String(api.settings.get().attachmentFolder ?? ''), folder = fs.bindAttachmentFolder(folderName)
    const file = input.chatId ? await freeFile(chatAttachmentFolder(input.chatId, folderName), input.fileName, api) : path.join(folder, 'blobs', hash.slice(0, 2), hash)
    const staging = path.join(folder, 'staging', `${id}.part`)
    const record: Attachment = { id, path: path.relative(REALM_ROOT, file), fileName: input.fileName, mime: detected.mime, kind: detected.kind,
      owned: true, sha256: hash, state: 'importing', createdAt: Date.now() }
    await attachments(api).insert(record)
    try {
      await fs.mkdir(path.dirname(file), { recursive: true }, api)
      const existing = await api.storage.stat(await location(record, api))
      if (existing) {
        if (digest(await readBytes(record, api)) !== hash) throw new Error('Attachment blob integrity check failed; existing bytes preserved')
      } else {
        await fs.mkdir(path.dirname(staging), { recursive: true }, api)
        await fs.atomicWriteFile(staging, input.bytes, api)
        await fs.rename(staging, file, api)
      }
      await attachments(api).update({ id }, { state: 'ready' })
    } catch (error) { await attachments(api).update({ id }, { state: 'pending-delete' }); throw error }
    return { id, path: record.path, kind: record.kind, fileName: record.fileName, mime: record.mime }
  }, api)
}

export async function importAttachmentFile(input: { fileHandle: string; fileName: string; mime?: string; kind: InboundAttachment['kind']; folder?: string; chatId?: string }, api: OwnerApi = backendApi()): Promise<InboundAttachment> {
  const settings = await effectiveSettings(REALM_ROOT, api)
  return runExclusive('attachment-ownership', async () => {
    const id = crypto.randomUUID(), folderName = input.folder ?? settings.attachmentFolder, folder = fs.bindAttachmentFolder(folderName)
    const staging = path.join(folder, 'staging', `${id}.part`)
    await fs.mkdir(path.dirname(staging), { recursive: true }, api)
    const target = await fs.storageLocation(staging, 'write', api), hasher = sha256.create()
    let offset = 0, detected: ReturnType<typeof detectType> | undefined
    try {
      for (;;) {
        const part = await api.files.read(input.fileHandle, { offset, maxBytes: 1024 * 1024 })
        const bytes = Uint8Array.from(atob(part.base64), character => character.charCodeAt(0))
        if (offset + bytes.length > settings.importMaxBytes) throw new Error('Attachment exceeds the configured import limit')
        detected ??= detectType(bytes, input.mime)
        hasher.update(bytes)
        await api.storage.writeBytes(target, part.base64, offset > 0)
        if (!part.done && !bytes.length) throw new Error('Attachment stream stopped before completion')
        offset += bytes.length
        if (part.done) break
      }
      const hash = bytesToHex(hasher.digest()), file = input.chatId ? await freeFile(chatAttachmentFolder(input.chatId, folderName), input.fileName, api) : path.join(folder, 'blobs', hash.slice(0, 2), hash)
      const record: Attachment = { id, path: path.relative(REALM_ROOT, file), fileName: input.fileName, mime: detected!.mime, kind: detected!.kind, owned: true, sha256: hash, state: 'importing', createdAt: Date.now() }
      await attachments(api).insert(record)
      await fs.mkdir(path.dirname(file), { recursive: true }, api)
      const destination = await location(record, api)
      if (!await api.storage.stat(destination)) await fs.rename(staging, file, api)
      else {
        const verify = sha256.create(); let position = 0
        for (;;) {
          const part = await api.storage.readBytes(destination, { offset: position, maxBytes: 1024 * 1024 })
          verify.update(Uint8Array.from(atob(part.base64), character => character.charCodeAt(0)))
          if (part.done) break
          if (part.nextOffset <= position || part.nextOffset > settings.importMaxBytes) throw new Error('Existing attachment integrity read exceeded its limit')
          position = part.nextOffset
        }
        if (bytesToHex(verify.digest()) !== hash) throw new Error('Existing attachment bytes changed; preserved without replacement')
        await fs.rm(staging, { force: true }, api)
      }
      await attachments(api).update({ id }, { state: 'ready' })
      return { id, path: record.path, fileName: record.fileName, mime: record.mime, kind: record.kind }
    } catch (error) { await attachments(api).update({ id }, { state: 'pending-delete' }).catch(() => {}); throw error }
  }, api)
}

export async function conversationAttachmentMetadata(id: string, chatId: string, api: OwnerApi = backendApi()): Promise<{ attachment: Attachment; bytes: number }> {
  if (!await references(api).get({ attachmentId: id, chatId })) throw new Error('Attachment is not available to this conversation')
  const attachment = await attachments(api).get({ id })
  if (!attachment || attachment.state !== 'ready') throw new Error('Attachment is unavailable')
  const stat = await api.storage.stat(await location(attachment, api))
  if (!stat || stat.kind !== 'file') throw new Error('Attachment file is unavailable')
  return { attachment, bytes: stat.size }
}

export async function findAttachment(file: string, api: OwnerApi = backendApi()): Promise<Attachment | null> {
  const rows = await datasetRows(attachments(api), { path: file, state: 'ready' })
  return rows[0] ?? null
}

export async function readConversationAttachment(id: string, chatId: string, api: OwnerApi = backendApi()): Promise<{ attachment: Attachment; bytes: Uint8Array }> {
  if (!await references(api).get({ attachmentId: id, chatId })) throw new Error('Attachment is not available to this conversation')
  const attachment = await attachments(api).get({ id })
  if (!attachment || attachment.state !== 'ready') throw new Error('Attachment is unavailable')
  const bytes = await readBytes(attachment, api)
  if (digest(bytes) !== attachment.sha256) throw new Error('Attachment has changed; preserved without reading it into the model')
  return { attachment, bytes }
}

export async function listConversationAttachments(chatId: string, api: OwnerApi = backendApi()): Promise<Attachment[]> {
  const refs = await datasetRows(references(api), { chatId })
  const rows = await Promise.all(refs.map(ref => attachments(api).get({ id: ref.attachmentId })))
  return rows.filter((row): row is Attachment => row !== null && row.state === 'ready')
}
export async function openOwnedAttachment(file: string, api: OwnerApi = backendApi()): Promise<import('@valley/plugin-sdk/pluginNative').PluginFileHandle | null> {
  const record = await findAttachment(file, api)
  if (!record) return null
  return api.storage.exportFile(await location(record, api))
}

export async function assertChatWritable(chatId: string, api: OwnerApi = backendApi()): Promise<void> {
  if (await cleanups(api).get({ id: chatId })) throw new Error('This conversation has been deleted')
}
/** References the messages' attachments from the conversation and moves each one still in the shared store (imported before its conversation was known, such as channel media) into the conversation's folder. Returns the moved paths, old to new. */
export async function referenceAttachments(chatId: string, messages: AiMessage[], api: OwnerApi = backendApi()): Promise<Map<string, string>> {
  return runExclusive('attachment-ownership', async () => {
    await assertChatWritable(chatId, api)
    const ids = [...new Set(messages.flatMap(message => message.attachmentIds ?? []))]
    const records: Attachment[] = []
    for (const id of ids) {
      const record = await attachments(api).get({ id })
      if (!record || record.state !== 'ready') throw new Error(`Attachment is unavailable: ${id}`)
      records.push(record)
    }
    if (ids.length) await references(api).upsert(ids.map(attachmentId => ({ attachmentId, chatId })))
    const moved = new Map<string, string>()
    for (const record of records) {
      const root = blobRoot(record)
      if (root === null) continue
      if ((await datasetRows(references(api), { attachmentId: record.id })).some(ref => ref.chatId !== chatId)) continue
      if ((await datasetRows(attachments(api), { path: record.path })).some(other => other.id !== record.id)) continue
      const source = path.join(REALM_ROOT, record.path)
      if (!await api.storage.stat(await location(record, api))) continue
      const folderName = root === '.valley/plugins/data/assistant/attachment' ? '' : root
      const folder = chatAttachmentFolder(chatId, folderName)
      await fs.mkdir(folder, { recursive: true }, api)
      const target = await freeFile(folder, record.fileName, api)
      await fs.rename(source, target, api)
      const next = path.relative(REALM_ROOT, target)
      await attachments(api).update({ id: record.id }, { path: next })
      moved.set(record.path, next)
    }
    return moved
  }, api)
}

async function collectAttachment(record: Attachment, api: OwnerApi = backendApi()): Promise<void> {
  if (await references(api).count({ attachmentId: record.id })) {
    await attachments(api).update({ id: record.id }, { state: 'ready' })
    return
  }
  await attachments(api).update({ id: record.id }, { state: 'pending-delete' })
  const shared = (await datasetRows(attachments(api), { path: record.path })).some(other => other.id !== record.id)
  if (shared) { await attachments(api).delete({ id: record.id }); return }
  if (record.owned) {
    const target = await location(record, api)
    if (await api.storage.stat(target)) {
      if (digest(await readBytes(record, api)) !== record.sha256) throw new Error(`Attachment changed; preserved ${record.path}`)
      await api.storage.remove(target, { missingOk: true })
    }
    // Every managed upload gets its own UUID directory; never remove its parent.
    if (path.basename(path.dirname(record.path)) === record.id) await api.storage.remove({ ...target, path: path.dirname(target.path) }, { missingOk: true })
  }
  await attachments(api).delete({ id: record.id })
}

async function finishChatCleanup(cleanup: Cleanup, api: OwnerApi = backendApi()): Promise<void> {
  await stopChatProcesses(cleanup.id, true, api)
  const refs = await datasetRows(references(api), { chatId: cleanup.id })
  const errors: string[] = [], folders = new Set<string>()
  for (const ref of refs) {
    try {
      const record = await attachments(api).get({ id: ref.attachmentId })
      if (record && path.basename(path.dirname(record.path)) === cleanup.id) folders.add(path.join(REALM_ROOT, path.dirname(record.path)))
      if (record) await attachments(api).update({ id: record.id }, { state: 'pending-delete' })
      await references(api).delete({ attachmentId: ref.attachmentId, chatId: ref.chatId })
      if (record) await collectAttachment(record, api)
    } catch (error) { errors.push(error instanceof Error ? error.message : String(error)) }
  }
  // An interrupted cleanup may already have removed the reference row.
  for (const record of await datasetRows(attachments(api), { state: 'pending-delete' })) {
    try { await collectAttachment(record, api) } catch (error) { errors.push(String(error)) }
  }
  try {
    if (cleanup.directory) await fs.rm(cleanup.directory, { recursive: true, force: true }, api)
  } catch (error) { errors.push(String(error)) }
  try { await removeChatAttachmentFolders(cleanup.id, folders, api) } catch (error) { errors.push(String(error)) }
  await cleanups(api).update({ id: cleanup.id }, { state: errors.length ? 'pending' : 'done', error: errors.join('\n') })
  if (errors.length) throw new Error(errors.join('\n'))
}
/** Removes the conversation's attachment folders (default, configured and any its attachments used) with their unsent drafts, unless another conversation still references a file in one. */
async function removeChatAttachmentFolders(chatId: string, used: Set<string>, api: OwnerApi): Promise<void> {
  if (!isSafeName(chatId)) return
  let configured = ''
  try { configured = await configuredFolder(api) } catch { /* an invalid settings note leaves only the default folder */ }
  for (const folder of new Set([chatAttachmentFolder(chatId), chatAttachmentFolder(chatId, configured), ...used])) {
    const relative = path.relative(REALM_ROOT, folder), inside = async () => (await datasetRows(attachments(api))).filter(record => record.path.startsWith(`${relative}/`))
    for (const record of await inside()) if (!await references(api).count({ attachmentId: record.id })) await collectAttachment(record, api)
    if ((await inside()).length) continue
    await fs.rm(folder, { recursive: true, force: true }, api)
  }
}
export async function markChatDeleting(id: string, directory: string, api: OwnerApi = backendApi()): Promise<void> {
  await cleanups(api).upsert(await cleanups(api).get({ id }) ?? { id, directory, state: 'pending', error: '', createdAt: Date.now() })
}
export async function discardAttachment(id: string, api: OwnerApi = backendApi()): Promise<void> {
  await runExclusive('attachment-ownership', async () => {
    const record = await attachments(api).get({ id })
    if (record) await collectAttachment(record, api)
  }, api)
}
export async function deleteChatData(id: string, directory: string, api: OwnerApi = backendApi()): Promise<void> {
  await runExclusive('attachment-ownership', async () => {
    const cleanup = await cleanups(api).get({ id }) ?? { id, directory, state: 'pending', error: '', createdAt: Date.now() }
    await cleanups(api).upsert(cleanup)
    await finishChatCleanup(cleanup, api)
  }, api)
}
export async function resumeAttachmentCleanup(api: OwnerApi = backendApi()): Promise<void> {
  await runExclusive('attachment-ownership', async () => {
    const failures: string[] = []
    for (const cleanup of await datasetRows(cleanups(api), { state: 'pending' })) {
      try { await finishChatCleanup(cleanup, api) } catch (error) { failures.push(String(error)) }
    }
    for (const record of await datasetRows(attachments(api), { state: 'importing' })) {
      try { await collectAttachment(record, api) } catch (error) { failures.push(String(error)) }
    }
    for (const record of await datasetRows(attachments(api), { state: 'pending-delete' })) {
      try { await collectAttachment(record, api) } catch (error) { failures.push(String(error)) }
    }
    if (failures.length) throw new Error(failures.join('\n'))
  }, api)
}

export async function importTransferredAttachments(api: OwnerApi = backendApi()): Promise<void> {
  const file = path.join(REALM_ROOT, '.valley/plugins/data/assistant/transfer-records.json')
  let text: string
  try { text = await fs.readFile(file, 'utf8', api) } catch (error) { if ((error as { code?: string }).code === 'ENOENT') return; throw error }
  const record = z.object({ id: z.string().uuid(), path: z.string().min(1).max(4096), fileName: z.string().max(4096), mime: z.string().max(256), kind: z.enum(['image', 'pdf', 'audio', 'file']), owned: z.literal(false), sha256: z.string().regex(/^[a-f0-9]{64}$/), state: z.literal('ready'), createdAt: z.number().finite() }).strict()
  const input = z.object({ version: z.literal(1), attachments: z.array(record).max(100000), references: z.array(z.object({ attachmentId: z.string().uuid(), chatId: z.string().min(1).max(256) }).strict()).max(500000) }).strict().parse(JSON.parse(text))
  const ids = new Set(input.attachments.map(item => item.id))
  if (ids.size !== input.attachments.length || input.references.some(ref => !ids.has(ref.attachmentId))) throw new Error('Invalid transferred attachment references')
  for (const item of input.attachments) {
    const existing = await attachments(api).get({ id: item.id })
    if (existing && (existing.path !== item.path || existing.sha256 !== item.sha256 || existing.owned)) throw new Error('Transferred attachment conflicts with an existing record')
    await attachments(api).upsert(item)
    const verified = await attachments(api).get({ id: item.id })
    if (!verified || verified.sha256 !== item.sha256 || verified.path !== item.path || verified.owned) throw new Error('Transferred attachment verification failed')
  }
  for (const ref of input.references) {
    await references(api).upsert(ref)
    if (!await references(api).get(ref)) throw new Error('Transferred attachment reference verification failed')
  }
  await fs.rm(file, undefined, api)
}
