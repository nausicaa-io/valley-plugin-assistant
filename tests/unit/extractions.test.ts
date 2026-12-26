import '../backendFileFixture'
import { memoryStore } from '../memoryFiles'
import { describe, expect, it, vi } from 'vitest'
import { AttachmentExtractions } from '../../src/backend/attachments/extractions'
import { detectType } from '../../src/backend/attachments/detectType'
describe('durable attachment extraction', () => {
  it('reuses a committed transcription on retry without calling its provider again', async () => {
    const repository = memoryStore(), extract = vi.fn(async () => ({ text: 'Describe fern spores' }))
    await new AttachmentExtractions(repository).read('turn:audio', 'fern', extract)
    expect(await new AttachmentExtractions(repository).read('turn:audio', 'fern', extract)).toEqual({ text: 'Describe fern spores' })
    expect(extract).toHaveBeenCalledOnce()
    // The text is a cache: when it is gone, the finished extraction is read again rather than refused.
    await repository.memory.remove(`${repository.base}/cache`)
    expect(await new AttachmentExtractions(repository).read('turn:audio', 'fern', extract)).toEqual({ text: 'Describe fern spores' })
    expect(extract).toHaveBeenCalledTimes(2)
  })
  it('refuses a blind repeat when shutdown or a persistence failure leaves the provider outcome unknown', async () => {
    const repository = memoryStore(), extract = vi.fn(async () => ({ text: 'Already billed' }))
    await repository.append('fern', [{ type: 'extraction', extraction: { id: 'turn:audio', state: 'RUNNING' } }])
    await expect(new AttachmentExtractions(repository).read('turn:audio', 'fern', extract)).rejects.toThrow('unknown')
    expect(extract).not.toHaveBeenCalled()
  })
  it('reads again what the budget stopped before a model was asked', async () => {
    const repository = memoryStore(), extract = vi.fn(async () => ({ text: 'Describe fern spores' }))
    extract.mockRejectedValueOnce(Object.assign(new Error('The cap is reached.'), { code: 'BUDGET_PAUSED' }))
    await expect(new AttachmentExtractions(repository).read('turn:scan', 'fern', extract)).rejects.toThrow('The cap is reached.')
    expect(await new AttachmentExtractions(repository).read('turn:scan', 'fern', extract)).toEqual({ text: 'Describe fern spores' })
  })
  it('retains animated sticker containers without attempting unsafe decompression', () => {
    expect(detectType(new Uint8Array([0x1f, 0x8b, 8, 0]), 'application/x-tgsticker')).toEqual({ mime: 'application/x-tgsticker', kind: 'file' })
    const bytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, ...new TextEncoder().encode('webm')])
    expect(detectType(bytes, 'video/webm')).toEqual({ mime: 'video/webm', kind: 'file' })
    expect(detectType(bytes, 'audio/webm')).toEqual({ mime: 'audio/webm', kind: 'audio' })
  })
  it('names Office and OpenDocument containers by their extension, and keeps a plain zip a zip', () => {
    const zip = new Uint8Array([0x50, 0x4b, 3, 4, 20, 0]), ole = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
    expect(detectType(zip, 'application/zip', 'sample.docx')).toEqual({ mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', kind: 'file' })
    expect(detectType(zip, '', 'Budget.XLSX').mime).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    expect(detectType(zip, '', 'deck.pptx').mime).toBe('application/vnd.openxmlformats-officedocument.presentationml.presentation')
    expect(detectType(zip, '', 'brief.odt').mime).toBe('application/vnd.oasis.opendocument.text')
    expect(detectType(zip, '', 'table.ods').mime).toBe('application/vnd.oasis.opendocument.spreadsheet')
    expect(detectType(zip, '', 'slides.odp').mime).toBe('application/vnd.oasis.opendocument.presentation')
    expect(detectType(ole, '', 'old.doc').mime).toBe('application/msword')
    expect(detectType(zip, '', 'archive.zip').mime).toBe('application/zip')
    // A zip renamed to .doc is not a legacy Word file: the extension only names the container it belongs to.
    expect(detectType(zip, '', 'renamed.doc').mime).toBe('application/zip')
  })
})
