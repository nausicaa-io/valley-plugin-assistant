// Adapted from deepseek-harness packages/attachment/attachment-local/src/{normalization,encoding}.ts @ce7073d (MIT, Copyright (c) 2026 DeepSeek): the pass-through rule, the fitted size and the 85/75/60 quality ladder, run in the reader module instead of sharp, with a smaller pixel budget and PNG kept for transparent or small images.
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import type { PluginBackendOperationContext } from '@valley/plugin-sdk'
import * as fs from '../filesystem'
import { backendApi } from '../runtime'
import { withReader, type ReaderCall } from './reader'
import { imagesDir } from './cacheKeys'

type OwnerApi = PluginBackendOperationContext['api']

// Images for a model (S9, after DeepSeek's attachment-local normalisation policy): decoded and sized once in the reader
// module (long edge at most 2048 px, at most 4 MP, upright, without metadata), then encoded as PNG when it has
// transparency or its PNG is small, otherwise as JPEG down a quality ladder until it fits 4 MiB. A source already
// inside every limit (PNG, JPEG or WebP without metadata) passes unchanged. The model-sized copy lives in
// `cache/images/<sha256>-model.<ext>`; the attachment itself keeps its original bytes and name.
export const IMAGE_MAX_BYTES = 4 * 1024 * 1024
/** An opaque image whose PNG stays within this is sent as PNG (screenshots of text stay sharp). */
export const PNG_SMALL_BYTES = 1024 * 1024
export const JPEG_QUALITIES = [85, 75, 60] as const
/** Smaller variants tried for a transparent image whose PNG exceeds the byte limit, in thousandths of its size. */
const PNG_SCALES = [750, 560, 420, 320] as const
/** The largest source the reader decodes (`picture::MAX_FILE_BYTES`). */
export const IMAGE_SOURCE_BYTES = 24 * 1024 * 1024

export type ModelImageMime = 'image/png' | 'image/jpeg' | 'image/webp'
export interface ModelImage {
  mime: ModelImageMime
  bytes: Uint8Array
  width: number
  height: number
  sourceWidth: number
  sourceHeight: number
  /** The source was sent as it is. */
  unchanged: boolean
}
interface Facts { format: string; sourceWidth: number; sourceHeight: number; width: number; height: number; alpha: boolean; metadata: boolean }

const decoder = new TextDecoder()
const facts = (bytes: Uint8Array) => JSON.parse(decoder.decode(bytes)) as Facts
const encodeRequest = (kind: 0 | 1, quality: number, scale = 1000) => { const value = new Uint8Array(6); value[0] = kind; value[1] = quality; new DataView(value.buffer).setUint32(2, scale, true); return value }
const MIME: Record<string, ModelImageMime> = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' }

/** Encodes the open image by the policy above; the reader keeps it open until `reader_reset`. */
async function encodeOpen(call: ReaderCall, source: Facts): Promise<Omit<ModelImage, 'unchanged'>> {
  const sized = { width: source.width, height: source.height, sourceWidth: source.sourceWidth, sourceHeight: source.sourceHeight }
  try {
    const png = await call('reader_image_encode', encodeRequest(0, 0))
    if (source.alpha) {
      if (png.length <= IMAGE_MAX_BYTES) return { mime: 'image/png', bytes: png, ...sized }
      // Transparency is never dropped: a smaller PNG instead.
      let smallest = png, scale = 1000
      for (const step of PNG_SCALES) {
        const candidate = await call('reader_image_encode', encodeRequest(0, 0, step))
        if (candidate.length < smallest.length) { smallest = candidate; scale = step }
        if (candidate.length <= IMAGE_MAX_BYTES) break
      }
      return { mime: 'image/png', bytes: smallest, ...sized, width: Math.max(1, Math.floor(source.width * scale / 1000)), height: Math.max(1, Math.floor(source.height * scale / 1000)) }
    }
    if (png.length <= PNG_SMALL_BYTES) return { mime: 'image/png', bytes: png, ...sized }
    let smallest: Uint8Array | undefined
    for (const quality of JPEG_QUALITIES) {
      const jpeg = await call('reader_image_encode', encodeRequest(1, quality))
      if (jpeg.length <= IMAGE_MAX_BYTES) return { mime: 'image/jpeg', bytes: jpeg, ...sized }
      if (!smallest || jpeg.length < smallest.length) smallest = jpeg
    }
    return { mime: 'image/jpeg', bytes: smallest!, ...sized }
  } finally { await call('reader_reset', new Uint8Array(0)).catch(() => undefined) }
}

/**
 * The one way an image reaches a model: pasted, dropped and channel images, an image read from the realm, and (stage
 * 2b) a captured Valley window all pass their encoded bytes here.
 */
export function normaliseImage(bytes: Uint8Array, api: OwnerApi = backendApi()): Promise<ModelImage> {
  if (bytes.length > IMAGE_SOURCE_BYTES) return Promise.reject(new Error(`The image is larger than ${IMAGE_SOURCE_BYTES / 1024 / 1024} MiB`))
  return withReader(async call => {
    const source = facts(await call('reader_image_open', bytes))
    const fits = source.width === source.sourceWidth && source.height === source.sourceHeight
    if (fits && !source.metadata && MIME[source.format] && bytes.length <= IMAGE_MAX_BYTES) {
      await call('reader_reset', new Uint8Array(0)).catch(() => undefined)
      return { mime: MIME[source.format], bytes, width: source.width, height: source.height, sourceWidth: source.sourceWidth, sourceHeight: source.sourceHeight, unchanged: true }
    }
    return { ...await encodeOpen(call, source), unchanged: false }
  }, api)
}

/** Rows of raw pixels sent per reader call (the module averages them into the model-sized image as they arrive). */
const PIXEL_CHUNK_BYTES = 4 * 1024 * 1024
/** pdf.js `ImageKind`: one-bit grey, RGB, RGBA. */
export type PixelKind = 1 | 2 | 3

/** Raw pixels (a page image the PDF reader decoded) as a model image, streamed to the reader row by row. */
export function normalisePixels(input: { width: number; height: number; kind: PixelKind; data: Uint8Array | Uint8ClampedArray }, api: OwnerApi = backendApi()): Promise<ModelImage> {
  const header = new Uint8Array(9), view = new DataView(header.buffer)
  view.setUint32(0, input.width, true); view.setUint32(4, input.height, true); header[8] = input.kind
  const data = input.data instanceof Uint8Array ? input.data : new Uint8Array(input.data.buffer, input.data.byteOffset, input.data.byteLength)
  return withReader(async call => {
    try {
      const { rowBytes } = JSON.parse(decoder.decode(await call('reader_pixels_begin', header))) as { rowBytes: number }
      if (data.length < rowBytes * input.height) throw new Error('The page image has fewer pixels than its size says')
      const rows = Math.max(1, Math.floor(PIXEL_CHUNK_BYTES / rowBytes))
      for (let row = 0; row < input.height; row += rows) await call('reader_pixels_rows', data.slice(row * rowBytes, Math.min(input.height, row + rows) * rowBytes))
      return { ...await encodeOpen(call, facts(await call('reader_pixels_end', new Uint8Array(0)))), unchanged: false }
    } finally { await call('reader_reset', new Uint8Array(0)).catch(() => undefined) }
  }, api)
}

const extension = (mime: ModelImageMime) => mime === 'image/jpeg' ? 'jpg' : mime.slice(6)
export const imageDigest = (bytes: Uint8Array): string => bytesToHex(sha256(bytes))

/** The model-sized copy of `bytes` (`cache/images/<sha256>-<variant>.<ext>` with a `.json` beside it), made once and then read back. */
export async function cachedModelImage(bytes: Uint8Array, make: () => Promise<ModelImage>, variant = 'model', key = imageDigest(bytes), api: OwnerApi = backendApi()): Promise<ModelImage> {
  const base = `${imagesDir}/${key}-${variant}`
  try {
    const meta = JSON.parse(await fs.readFile(`${base}.json`, 'utf8', api)) as Omit<ModelImage, 'bytes'>
    const stored = await fs.readBoundedBase64(`${base}.${extension(meta.mime)}`, IMAGE_MAX_BYTES * 2, api)
    if (stored) return { ...meta, bytes: fs.base64Bytes(stored.base64) }
  } catch { /* Not cached yet, or the cache was cleared. */ }
  const image = await make()
  try {
    await fs.mkdir(imagesDir, { recursive: true }, api)
    await fs.atomicWriteFile(`${base}.${extension(image.mime)}`, image.bytes, api)
    const { bytes: _bytes, ...meta } = image
    await fs.atomicWriteFile(`${base}.json`, JSON.stringify(meta), api)
  } catch { /* The cache is optional; the image is still sent. */ }
  return image
}

export const base64Of = (bytes: Uint8Array): string => {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 32768) binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768))
  return btoa(binary)
}
