import type { PluginBackendOperationContext } from '@valley/plugin-sdk'
import type { AiImageRef, AiMessage } from '../../types'
import * as fs from '../filesystem'
import { imagesDir } from './cacheKeys'
import { backendApi, REALM_ROOT } from '../runtime'
import { base64Of, cachedModelImage, IMAGE_MAX_BYTES, normaliseImage } from './images'
import { readBytes } from '../ingest'

type OwnerApi = PluginBackendOperationContext['api']

/**
 * Only the newest images of a conversation travel as image blocks in a request (S9, 20 Nov): long screenshot
 * conversations stay within provider limits without waiting for a refusal. Older images become a one-line reference
 * with their size and saved path, and the model can look at one again with `attachment_view`.
 */
export const REQUEST_IMAGE_LIMIT = 3
/**
 * Core sends a provider request body of at most 2,000,000 base64 characters (1,500,000 bytes;
 * `src/main/platform/network/index.ts` `base64Schema`). Images are chosen newest first while the request's text, tool
 * definitions (`REQUEST_RESERVE_BYTES`) and their base64 still fit; an image that does not fit stays a reference.
 */
export const REQUEST_BODY_BYTES = 1_500_000
export const REQUEST_RESERVE_BYTES = 96 * 1024
const encodedBytes = (bytes: number) => Math.ceil(bytes / 3) * 4 + 64

/** The one-line reference an image leaves in the request text. */
export function imageReference(ref: AiImageRef, attached: boolean): string {
  return `[image ${ref.name}: ${ref.width}×${ref.height}, saved at ${ref.path}${attached ? '' : '; view it again with attachment_view'}]`
}

/** Loads the model-sized bytes of an image; null when they cannot be had any more. */
export type ImageLoad = (ref: AiImageRef) => Promise<Uint8Array | null>

const extension = (mime: AiImageRef['mime']) => mime === 'image/jpeg' ? 'jpg' : mime.slice(6)

/** Reads `cache/images/<key>.<ext>`; a cleared cache entry of a picture is made again from the attachment. Scanned pages come back on the next read of their PDF. */
export function imageLoader(api: OwnerApi = backendApi()): ImageLoad {
  return async ref => {
    const stored = await fs.readBoundedBase64(`${imagesDir}/${ref.key}.${extension(ref.mime)}`, IMAGE_MAX_BYTES * 2, api).catch(() => null)
    if (stored) return fs.base64Bytes(stored.base64)
    if (ref.page || !ref.key.endsWith('-model')) return null
    const bytes = await readBytes(REALM_ROOT, ref.path, api).catch(() => null)
    if (!bytes) return null
    return (await cachedModelImage(bytes, () => normaliseImage(bytes, api), 'model', ref.key.slice(0, -'-model'.length), api).catch(() => null))?.bytes ?? null
  }
}

/**
 * The request's messages with images applied: the newest `limit` images (counting `viewed` ones, which are appended
 * last, before the runtime context) become image blocks on their message; every image leaves its one-line reference
 * in the text. Without `load` (a model that cannot see images) every image is a reference only. Image references are
 * never sent to core themselves.
 */
export async function withRequestImages(messages: AiMessage[], load: ImageLoad | undefined, viewed: readonly AiImageRef[] = [], limit = REQUEST_IMAGE_LIMIT, bodyBytes = REQUEST_BODY_BYTES): Promise<AiMessage[]> {
  const list = messages.map(({ images, ...message }) => ({ message: message as AiMessage, images: images ?? [] }))
  if (viewed.length) {
    const runtime = list.findIndex(entry => entry.message.runtimeContext)
    const entry = { message: { role: 'user' as const, content: 'Attached again at your request (attachment_view):' }, images: [...viewed] }
    list.splice(runtime < 0 ? list.length : runtime, 0, entry)
  }
  // Newest first: the last message's last image is the newest.
  const order = list.flatMap((entry, index) => entry.images.map((ref, position) => ({ index, position, ref }))).reverse()
  const chosen = new Set<string>(), oversize = new Set<string>()
  let room = bodyBytes - REQUEST_RESERVE_BYTES - new TextEncoder().encode(JSON.stringify(list.map(entry => entry.message))).length - list.reduce((sum, entry) => sum + entry.images.length * 200, 0)
  if (load) for (const item of order) {
    if (chosen.size >= limit) break
    const id = `${item.index}:${item.position}`, cost = encodedBytes(item.ref.bytes)
    if (cost > room) { oversize.add(id); continue }
    chosen.add(id); room -= cost
  }
  const loaded = new Map<string, Uint8Array | null>()
  await Promise.all([...chosen].map(async id => { const [index, position] = id.split(':').map(Number); loaded.set(id, await load!(list[index].images[position])) }))
  return list.map(({ message, images }, index) => {
    if (!images.length) return message
    const lines: string[] = [], attachments = [...message.attachments ?? []]
    images.forEach((ref, position) => {
      const bytes = loaded.get(`${index}:${position}`)
      if (bytes) attachments.push({ mime: ref.mime, dataBase64: base64Of(bytes) })
      const id = `${index}:${position}`
      lines.push(bytes === null && chosen.has(id) ? `[image ${ref.name}: ${ref.width}×${ref.height}, saved at ${ref.path}; its model-sized copy is no longer available, read the attachment again]`
        : oversize.has(id) ? `[image ${ref.name}: ${ref.width}×${ref.height}, saved at ${ref.path}; not sent with this request because it would exceed the request size limit]` : imageReference(ref, Boolean(bytes)))
    })
    return { ...message, content: [message.content, ...lines].filter(Boolean).join('\n'), ...(attachments.length ? { attachments } : {}) }
  })
}
