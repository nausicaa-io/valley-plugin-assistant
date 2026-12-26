import { describe, expect, it } from 'vitest'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { extractPdf, needsVisualReading } from '../../src/backend/attachments/pdfPipeline'
describe('PDF page reading', () => {
  it('uses one density heuristic for scanned pages', () => {
    expect(needsVisualReading('Moss', 612, 792)).toBe(true)
    expect(needsVisualReading('Moss '.repeat(500), 612, 792)).toBe(false)
  })
  it('sends a scanned page to the page reader as its largest picture and keeps a page without one as unreadable', async () => {
    const small = { width: 10, height: 10, kind: 2, data: new Uint8Array(300) }, large = { width: 400, height: 500, kind: 3, data: new Uint8Array(800000) }
    const document = { numPages: 2, getPage: async (page: number) => ({
      getViewport: () => ({ width: 612, height: 792 }), getTextContent: async () => ({ items: [] }), cleanup: () => {},
      getOperatorList: async () => page === 1 ? { fnArray: [85, 86], argsArray: [['img_1'], [large]] } : { fnArray: [], argsArray: [] },
      objs: { get: (_id: string, callback: (value: unknown) => void) => callback(small) }, commonObjs: { get: () => null }
    }) } as unknown as PDFDocumentProxy
    const seen: Array<[number, number]> = []
    const result = await extractPdf(document, { pages: async (pixels, page) => { seen.push([pixels.width, page]); return { method: 'image', text: '[Scanned page attached]' } } })
    expect(seen).toEqual([[400, 1]])
    expect(result.pages).toEqual([{ page: 1, method: 'image', text: '[Scanned page attached]' }, expect.objectContaining({ page: 2, method: 'unreadable' })])
    expect(result.warnings[0]).toContain('no picture to read')
  })
  it('reports a page its reader fails on, but stops the whole reading while the budget holds', async () => {
    const document = { numPages: 1, getPage: async () => ({
      getViewport: () => ({ width: 612, height: 792 }), getTextContent: async () => ({ items: [] }), cleanup: () => {},
      getOperatorList: async () => ({ fnArray: [86], argsArray: [[{ width: 400, height: 500, kind: 3, data: new Uint8Array(800000) }]] }),
      objs: { get: () => null }, commonObjs: { get: () => null }
    }) } as unknown as PDFDocumentProxy
    const failing = (error: Error) => extractPdf(document, { pages: async () => { throw error } })
    expect((await failing(new Error('Provider unavailable'))).warnings).toEqual([expect.stringContaining('Provider unavailable')])
    await expect(failing(Object.assign(new Error('The cap is reached.'), { code: 'BUDGET_PAUSED' }))).rejects.toThrow('The cap is reached.')
  })
  it('returns specific unread-page warnings and a continuation after ten pages', async () => {
    let active = 0, maximum = 0
    const document = { numPages: 14, getPage: async (page: number) => {
      active++; maximum = Math.max(maximum, active)
      return { getViewport: () => ({ width: 612, height: 792 }), getTextContent: async () => ({ items: [{ str: page % 2 ? 'Moss '.repeat(500) : '', hasEOL: true }] }), cleanup: () => { active-- } }
    } } as unknown as PDFDocumentProxy
    const result = await extractPdf(document)
    expect(result.pages).toHaveLength(10)
    expect(result.nextPage).toBe(11)
    expect(result.warnings).toHaveLength(5)
    expect(result.warnings[0]).toContain('Page 2')
    expect(maximum).toBe(1)
    const controller = new AbortController(); controller.abort()
    await expect(extractPdf(document, { signal: controller.signal })).rejects.toThrow()
    expect(active).toBe(0)
  })
})
