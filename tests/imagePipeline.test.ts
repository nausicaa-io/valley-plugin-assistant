// @vitest-environment node
// Images for a model (S9): normalisation limits and the quality ladder in the reader module, page pixels streamed from
// the PDF reader, the newest-three policy of an assembled request, a restart, and removal with the chat.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { createMockBackendWasm, loadPackageWasm } from '@valley/plugin-testkit'
import type { PluginBackendApi } from '@valley/plugin-sdk'
import { initBackend } from '../src/backend/runtime'
import { IMAGE_MAX_BYTES, PNG_SMALL_BYTES, cachedModelImage, normaliseImage, normalisePixels } from '../src/backend/attachments/images'
import { REQUEST_IMAGE_LIMIT, imageReference, withRequestImages } from '../src/backend/attachments/requestImages'
import type { AiImageRef, AiMessage } from '../src/types'
import { photo, png, screenshot } from './fixtures/images'

const disk = vi.hoisted(() => new Map<string, Uint8Array>())
vi.mock('../src/backend/filesystem', async original => {
  const actual = await original<typeof import('../src/backend/filesystem')>()
  const missing = (file: string) => Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' })
  return {
    ...actual,
    mkdir: async () => {},
    readFile: async (file: string) => { const bytes = disk.get(file); if (!bytes) throw missing(file); return new TextDecoder().decode(bytes) },
    readBoundedBase64: async (file: string) => { const bytes = disk.get(file); return bytes ? { base64: Buffer.from(bytes).toString('base64'), bytes: bytes.length } : null },
    atomicWriteFile: async (file: string, content: string | Uint8Array) => { disk.set(file, typeof content === 'string' ? new TextEncoder().encode(content) : content.slice()) }
  }
})

const root = join(__dirname, '..')
// One backend for the whole file, as in the host: its reader instance is made once and reused.
const backend = { wasm: undefined as unknown, lifecycle: { runBackground: vi.fn() } }
beforeAll(async () => { backend.wasm = createMockBackendWasm({ modules: [await loadPackageWasm(root, 'reader', { maxBytes: 32 * 1024 * 1024 })], maxBytes: 32 * 1024 * 1024 }) })
beforeEach(() => { disk.clear(); initBackend(backend as unknown as PluginBackendApi) })
const dimensions = (bytes: Uint8Array) => bytes[0] === 0x89 ? { mime: 'image/png', width: new DataView(bytes.buffer, bytes.byteOffset).getUint32(16), height: new DataView(bytes.buffer, bytes.byteOffset).getUint32(20) } : { mime: 'image/jpeg' }

describe('normalising an image for a model', () => {
  it('sizes a 2880×1800 screenshot to 2048×1280: PNG while its PNG is small, else JPEG within 4 MiB', async () => {
    const flat = png(2880, 1800, (x, y) => x < 480 ? [32, 32, 36] : y < 60 ? [60, 60, 70] : [250, 250, 252]), started = performance.now()
    const image = await normaliseImage(flat)
    expect(performance.now() - started).toBeLessThan(3000)
    expect(image).toMatchObject({ mime: 'image/png', width: 2048, height: 1280, sourceWidth: 2880, sourceHeight: 1800, unchanged: false })
    expect(image.bytes.length).toBeLessThanOrEqual(PNG_SMALL_BYTES)
    expect(dimensions(image.bytes)).toEqual({ mime: 'image/png', width: 2048, height: 1280 })
    // Text-dense UI whose sized PNG passes 1 MiB is sent as JPEG at the first ladder quality that fits.
    const busy = await normaliseImage(screenshot())
    expect(busy).toMatchObject({ mime: 'image/jpeg', width: 2048, height: 1280 })
    expect(busy.bytes.length).toBeLessThanOrEqual(IMAGE_MAX_BYTES)
  })

  it('turns a photo into a JPEG down the 85/75/60 ladder within 4 MiB and 4 MP', async () => {
    const image = await normaliseImage(photo())
    expect(image).toMatchObject({ mime: 'image/jpeg', width: 2048, height: 1280 })
    expect(image.bytes.length).toBeLessThanOrEqual(IMAGE_MAX_BYTES)
    expect([...image.bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff])
    expect(image.width * image.height).toBeLessThanOrEqual(4_000_000)
  })

  it('passes an image within every limit unchanged, and a JPEG it made itself too', async () => {
    const small = png(320, 200, (x, y) => [x & 0xff, y & 0xff, 128])
    const kept = await normaliseImage(small)
    expect(kept).toMatchObject({ mime: 'image/png', unchanged: true, width: 320, height: 200 })
    expect(kept.bytes).toBe(small)
    const jpeg = (await normaliseImage(photo(2600, 1600))).bytes
    expect(await normaliseImage(jpeg)).toMatchObject({ mime: 'image/jpeg', unchanged: true, width: 2048, height: 1260 })
  })

  it('keeps transparency as PNG, also when the image must shrink', async () => {
    const glass = png(2600, 2600, (x, y) => [x >> 4, y >> 4, 200, 128 + ((x >> 5) & 1) * 60], true)
    const image = await normaliseImage(glass)
    expect(image.mime).toBe('image/png')
    expect(image.width * image.height).toBeLessThanOrEqual(4_000_000)
    expect(Math.max(image.width, image.height)).toBeLessThanOrEqual(2048)
    const opaque = png(3000, 3000, () => [10, 20, 30, 255], true)
    expect((await normaliseImage(opaque)).mime).toBe('image/png')
  })

  it('caps the long edge of a panorama and refuses an image too large to decode, without stopping the reader', async () => {
    expect(await normaliseImage(png(10000, 100, x => [x & 0xff, 0, 0]))).toMatchObject({ width: 2048, height: 20 })
    await expect(normaliseImage(png(5000, 5000, () => [1, 2, 3]))).rejects.toThrow(/more than the reader decodes/)
    await expect(normaliseImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]))).rejects.toThrow()
    await expect(normaliseImage(new TextEncoder().encode('not an image'))).rejects.toThrow('not a PNG, JPEG, GIF or WebP image')
    expect((await normaliseImage(png(64, 64, () => [9, 9, 9]))).unchanged).toBe(true)
  })

  it('streams a scanned page of raw pixels row by row into a model-sized image', async () => {
    const width = 2480, height = 3508, data = new Uint8Array(width * height * 3)
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) { const at = (y * width + x) * 3, ink = (y % 60 < 3 || (x % 23 < 2 && y % 60 < 30)) ? 0 : 245; data[at] = data[at + 1] = data[at + 2] = ink }
    const started = performance.now()
    const page = await normalisePixels({ width, height, kind: 2, data })
    expect(performance.now() - started).toBeLessThan(5000)
    expect(page.width * page.height).toBeLessThanOrEqual(4_000_000)
    expect(page).toMatchObject({ sourceWidth: 2480, sourceHeight: 3508, height: 2048 })
    const bits = new Uint8Array(Math.ceil(800 / 8) * 600).fill(0b10101010)
    expect(await normalisePixels({ width: 800, height: 600, kind: 1, data: bits })).toMatchObject({ width: 800, height: 600 })
    await expect(normalisePixels({ width: 800, height: 600, kind: 2, data: new Uint8Array(10) })).rejects.toThrow('fewer pixels')
  })

  it('makes a model-sized copy once and reads it back from cache/images', async () => {
    const source = screenshot(1200, 900)
    const make = vi.fn(() => normaliseImage(source))
    const first = await cachedModelImage(source, make, 'model', 'k'.repeat(64))
    const again = await cachedModelImage(source, make, 'model', 'k'.repeat(64))
    expect(make).toHaveBeenCalledTimes(1)
    expect(again).toEqual(first)
    expect([...disk.keys()].map(key => key.split('/').at(-1))).toEqual([`${'k'.repeat(64)}-model.png`, `${'k'.repeat(64)}-model.json`])
  })
})

const ref = (n: number, page?: number): AiImageRef => ({ name: `shot-${n}.png`, path: `.valley/plugins/data/nausicaa.assistant/chats/chat-1/attachments/shot-${n}.png`, key: `key${n}-model`, mime: 'image/png', width: 100 + n, height: 50, bytes: 10, ...(page ? { page } : {}) })
const conversation = (): AiMessage[] => [
  { role: 'system', content: 'System' },
  { role: 'user', content: 'Two screenshots', images: [ref(1), ref(2)] },
  { role: 'assistant', content: 'Seen.' },
  { role: 'user', content: 'Another', images: [ref(3)] },
  { role: 'assistant', content: 'Seen.' },
  { role: 'user', content: 'And two more', images: [ref(4), ref(5)] },
  { role: 'user', content: '<runtime-context>', runtimeContext: true }
]

describe('the newest images of a request', () => {
  const load = vi.fn(async (value: AiImageRef) => new TextEncoder().encode(value.name))
  beforeEach(() => { load.mockClear() })

  it(`sends only the newest ${REQUEST_IMAGE_LIMIT} images as image blocks and leaves a one-line reference for the older ones`, async () => {
    const sent = await withRequestImages(conversation(), load)
    const attached = sent.flatMap(message => (message.attachments ?? []).map(item => Buffer.from(item.dataBase64, 'base64').toString()))
    expect(attached).toEqual(['shot-3.png', 'shot-4.png', 'shot-5.png'])
    expect(load).toHaveBeenCalledTimes(3)
    expect(sent[1].attachments).toBeUndefined()
    expect(sent[1].content).toBe(`Two screenshots\n${imageReference(ref(1), false)}\n${imageReference(ref(2), false)}`)
    expect(sent[1].content).toContain('[image shot-1.png: 101×50, saved at .valley/plugins/data/nausicaa.assistant/chats/chat-1/attachments/shot-1.png; view it again with attachment_view]')
    expect(sent[3].content).toBe(`Another\n${imageReference(ref(3), true)}`)
    expect(sent.every(message => !('images' in message))).toBe(true)
    expect(sent.at(-1)).toMatchObject({ runtimeContext: true, content: '<runtime-context>' })
  })

  it('shows an image the model asked to see again as the newest, before the runtime context', async () => {
    const sent = await withRequestImages(conversation(), load, [ref(1)])
    expect(sent.at(-2)).toMatchObject({ role: 'user', content: expect.stringContaining('Attached again at your request') })
    const attached = sent.flatMap(message => (message.attachments ?? []).map(item => Buffer.from(item.dataBase64, 'base64').toString()))
    expect(attached).toEqual(['shot-4.png', 'shot-5.png', 'shot-1.png'])
    expect(sent.at(-1)!.runtimeContext).toBe(true)
  })

  it('sends references only to a model that cannot see images, and says so when a copy is gone', async () => {
    const plain = await withRequestImages(conversation(), undefined)
    expect(plain.some(message => message.attachments)).toBe(false)
    expect(plain[5].content).toContain('[image shot-5.png: 105×50, saved at')
    const gone = await withRequestImages(conversation(), async value => value.name === 'shot-5.png' ? null : new Uint8Array([1]))
    expect(gone[5].content).toContain('its model-sized copy is no longer available')
  })
})

describe('the request size limit', () => {
  const load = vi.fn(async (value: AiImageRef) => new Uint8Array(value.bytes))
  it('sends the newest images only while the request stays within core\'s body limit, and says why the others are references', async () => {
    const big = (n: number, bytes: number): AiImageRef => ({ ...ref(n), bytes })
    const messages: AiMessage[] = [{ role: 'user', content: 'Drei Fotos', images: [big(1, 300_000), big(2, 900_000), big(3, 500_000)] }]
    const sent = await withRequestImages(messages, load)
    // Newest first: 3 (500 KB) fits, 2 (900 KB) would pass 1.5 MB with it, 1 (300 KB) still fits.
    expect(sent[0].attachments?.map(item => Buffer.from(item.dataBase64, 'base64').length)).toEqual([300_000, 500_000])
    expect(sent[0].content).toContain('[image shot-2.png: 102×50, saved at .valley/plugins/data/nausicaa.assistant/chats/chat-1/attachments/shot-2.png; not sent with this request because it would exceed the request size limit]')
    const total = JSON.stringify(sent).length
    expect(total).toBeLessThan(1_500_000)
  })
})
