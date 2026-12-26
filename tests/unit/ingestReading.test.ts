// @vitest-environment node
// Reading an attachment by type, and the model-capability branches for pictures and scanned PDF pages: native image
// blocks, the "Read images with" model, or an honest note when no model can see the image.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginBackendApi } from '@valley/plugin-sdk'
import { initBackend } from '../../src/backend/runtime'
import { ingestAttachment } from '../../src/backend/ingest'
import type { ModelImage } from '../../src/backend/attachments/images'
import { chatStore } from '../../src/backend/persistence/chatStore'
import { readAssistantUsageSummary, writeAssistantBudget } from '../../src/backend/usageBudgets'
import { memoryFiles } from '../memoryFiles'

const files = vi.hoisted(() => new Map<string, { bytes: Uint8Array; fileName: string; mime: string }>())
vi.mock('../../src/backend/attachments', () => ({
  openOwnedAttachment: async (path: string) => files.has(path) ? { handle: path, size: files.get(path)!.bytes.length } : null,
  findAttachment: async (path: string) => files.has(path) ? { path, fileName: files.get(path)!.fileName, mime: files.get(path)!.mime, sha256: 'f'.repeat(64) } : null
}))
const shared = vi.hoisted(() => ({ files: undefined as unknown as ReturnType<typeof import('../memoryFiles').memoryFiles> }))
vi.mock('../../src/backend/persistence/files', async original => ({ ...await original<typeof import('../../src/backend/persistence/files')>(), hostFiles: () => shared.files }))
vi.mock('../../src/backend/guards', () => ({ guardFilePath: async () => {} }))
const model: ModelImage = { mime: 'image/jpeg', bytes: new Uint8Array([1, 2, 3]), width: 2048, height: 1280, sourceWidth: 2880, sourceHeight: 1800, unchanged: false }
const images = vi.hoisted(() => ({ normaliseImage: vi.fn(), normalisePixels: vi.fn() }))
vi.mock('../../src/backend/attachments/images', async original => ({ ...await original<typeof import('../../src/backend/attachments/images')>(), normaliseImage: images.normaliseImage, normalisePixels: images.normalisePixels, cachedModelImage: async (_bytes: Uint8Array, make: () => Promise<ModelImage>) => make() }))
vi.mock('../../src/backend/attachments/pdfPipeline', () => ({
  readPdf: async (_bytes: Uint8Array, options: { pages?: (pixels: unknown, page: number) => Promise<{ text: string }> }) => {
    const read = options.pages ? await options.pages({ width: 2480, height: 3508, kind: 2, data: new Uint8Array(6) }, 2) : undefined
    return { text: `[Page 1]\nIntro\n\n[Page 2]\n${read?.text ?? ''}`, pages: [], warnings: read ? [] : ['Page 2: it is a scanned page, and this conversation\'s model cannot see images'], pageCount: 2 }
  }
}))
vi.mock('../../src/backend/attachments/documents', async original => ({ ...await original<typeof import('../../src/backend/attachments/documents')>(), officeMarkdown: vi.fn(async () => ({ markdown: '# Bericht\n\n| A | B |', truncated: false, warnings: [] })) }))

const api = {
  files: { read: vi.fn(async (handle: string) => ({ base64: Buffer.from(files.get(handle)!.bytes).toString('base64'), done: true })), release: vi.fn(async () => {}), openRealm: vi.fn() },
  ai: { defaults: async () => ({}), speech: { transcribe: vi.fn() } }
} as unknown as PluginBackendApi
const add = (path: string, fileName: string, mime: string, bytes = new Uint8Array([9, 9, 9])) => files.set(path, { bytes, fileName, mime })
const chat = { chatId: 'chat-1' }
beforeEach(() => {
  files.clear(); shared.files = memoryFiles(); initBackend(api); chatStore(api).cache.usage.clear()
  images.normaliseImage.mockReset().mockResolvedValue(model); images.normalisePixels.mockReset().mockResolvedValue(model)
  add('a/shot.png', 'shot.png', 'image/png'); add('a/scan.pdf', 'scan.pdf', 'application/pdf'); add('a/report.docx', 'report.docx', 'application/zip')
  add('a/notes.csv', 'notes.csv', 'text/csv', new TextEncoder().encode('Art;Anzahl\nWurmfarn;12\nStraußenfarn;30')); add('a/data.7z', 'data.7z', 'application/octet-stream')
})

describe('pictures', () => {
  it('attach the model-sized image for a model that sees images', async () => {
    const result = await ingestAttachment('/realm', { ...chat, path: 'a/shot.png', kind: 'image', images: { native: true } })
    expect(result.text).toBe('')
    expect(result.images).toEqual([{ name: 'shot.png', path: 'a/shot.png', key: expect.stringMatching(/^[0-9a-f]{64}-model$/), mime: 'image/jpeg', width: 2048, height: 1280, bytes: 3 }])
    expect(images.normaliseImage).toHaveBeenCalledWith(new Uint8Array([9, 9, 9]), api)
  })

  it('are described by the "Read images with" model for a model that cannot see images', async () => {
    const vision = vi.fn(async () => 'Ein Screenshot mit Farnliste')
    const result = await ingestAttachment('/realm', { ...chat, path: 'a/shot.png', kind: 'image', images: { native: false, vision } })
    expect(result).toEqual({ text: 'Ein Screenshot mit Farnliste' })
    expect(vision).toHaveBeenCalledWith('AQID', undefined, undefined, 'image/jpeg')
  })

  it('are left unread with an honest note when no model can see them', async () => {
    const result = await ingestAttachment('/realm', { ...chat, path: 'a/shot.png', kind: 'image', images: { native: false } })
    expect(result.text).toContain('Image shot.png is saved at a/shot.png')
    expect(result.text).toContain('Read images with')
    expect(result.images).toBeUndefined()
    expect(images.normaliseImage).not.toHaveBeenCalled()
  })
})

describe('while the budget holds', () => {
  const held = () => Promise.reject(Object.assign(new Error('The cap is reached.'), { code: 'BUDGET_PAUSED' }))

  it('a picture is not kept as unreadable', async () => {
    await expect(ingestAttachment('/realm', { ...chat, path: 'a/shot.png', kind: 'image', images: { native: false, vision: held } })).rejects.toThrow('The cap is reached.')
  })

  it('a recording is not transcribed; before that its use is counted by its text', async () => {
    add('a/walk.ogg', 'walk.ogg', 'audio/ogg')
    const transcribe = vi.mocked(api.ai.speech.transcribe).mockReset().mockResolvedValue({ text: 'Twelve ferns along the northern path.' } as Awaited<ReturnType<typeof api.ai.speech.transcribe>>)
    const defaults = vi.spyOn(api.ai, 'defaults').mockResolvedValue({ transcription: { provider: 'openai', model: 'transcriber' } } as Awaited<ReturnType<typeof api.ai.defaults>>)
    const read = () => ingestAttachment('/realm', { ...chat, path: 'a/walk.ogg', kind: 'audio', images: { native: true } })
    expect(await read()).toEqual({ text: 'Twelve ferns along the northern path.' })
    const { month, byModel } = await readAssistantUsageSummary(chatStore(api))
    expect(byModel).toEqual([expect.objectContaining({ provider: 'openai', model: 'transcriber', calls: 1, tokensEstimated: true })])
    expect(month.outputTokens).toBeGreaterThan(5)
    expect(month.inputTokens).toBe(month.outputTokens * 6)
    await writeAssistantBudget(chatStore(api), { monthlyTokens: 10, behavior: 'pause' })
    await expect(read()).rejects.toMatchObject({ code: 'BUDGET_PAUSED' })
    expect(transcribe).toHaveBeenCalledOnce()
    defaults.mockRestore()
  })
})

describe('scanned PDF pages', () => {
  it('attach the page image for a model that sees images', async () => {
    const result = await ingestAttachment('/realm', { ...chat, path: 'a/scan.pdf', kind: 'pdf', images: { native: true } })
    expect(result.text).toContain('[Scanned page 2 is attached as an image.]')
    expect(result.images).toEqual([expect.objectContaining({ name: 'scan.pdf page 2', page: 2, key: expect.stringMatching(/-p2$/) })])
    expect(images.normalisePixels).toHaveBeenCalledWith({ width: 2480, height: 3508, kind: 2, data: new Uint8Array(6) }, api)
  })

  it('are read by the "Read images with" model otherwise, and reported unread without one', async () => {
    const vision = vi.fn(async () => 'Seite 2: Tabelle der Farne')
    const read = await ingestAttachment('/realm', { ...chat, path: 'a/scan.pdf', kind: 'pdf', images: { native: false, vision } })
    expect(read.text).toContain('Seite 2: Tabelle der Farne')
    expect(vision).toHaveBeenCalledWith('AQID', 2, undefined, 'image/jpeg')
    const unread = await ingestAttachment('/realm', { ...chat, path: 'a/scan.pdf', kind: 'pdf', images: { native: false } })
    expect(unread.warnings?.[0]).toContain('cannot see images')
  })
})

describe('documents', () => {
  it('reads Office files as Markdown, text as it is in pages, and names a type it cannot read', async () => {
    expect(await ingestAttachment('/realm', { ...chat, path: 'a/report.docx', kind: 'file', images: { native: true } })).toMatchObject({ text: '# Bericht\n\n| A | B |', nextOffset: null })
    const csv = await ingestAttachment('/realm', { ...chat, path: 'a/notes.csv', kind: 'file', images: { native: true }, limit: 20 })
    expect(csv).toMatchObject({ text: 'Art;Anzahl\nWurmfarn;', nextOffset: 20, total: 'Art;Anzahl\nWurmfarn;12\nStraußenfarn;30'.length })
    const rest = await ingestAttachment('/realm', { ...chat, path: 'a/notes.csv', kind: 'file', images: { native: true }, offset: 20 })
    expect(rest.text).toBe('12\nStraußenfarn;30')
    const unknown = await ingestAttachment('/realm', { ...chat, path: 'a/data.7z', kind: 'file', images: { native: true } })
    expect(unknown.text).toBe('[data.7z is saved at a/data.7z. Assistant cannot read this file type (7z); the file is kept unchanged.]')
  })
})
