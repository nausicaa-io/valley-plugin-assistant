import type { PDFDocumentProxy, PDFDocumentLoadingTask, PDFWorker } from 'pdfjs-dist'
import type { AttachmentReadResult } from '../../contracts/attachments'

/** A page image pdf.js decoded: `kind` is pdf.js `ImageKind` (1 one-bit grey, 2 RGB, 3 RGBA). */
export interface PagePixels { width: number; height: number; kind: 1 | 2 | 3; data: Uint8Array | Uint8ClampedArray }
/**
 * Reads a scanned page from its page image: attached for a model that sees images (`method: 'image'`), or read by the
 * chosen vision model (`method: 'vision'`). Without it a scanned page is reported unreadable.
 */
export type PageReader = (pixels: PagePixels, page: number, signal?: AbortSignal) => Promise<{ method: 'image' | 'vision'; text: string }>

export function needsVisualReading(text: string, width: number, height: number): boolean {
  const usable = [...text.replace(/[\s\uFFFD\u0000-\u001f]/g, '')].length
  const area = width * height / (72 * 72)
  return !usable || !Number.isFinite(area) || area <= 0 || usable / area < 8
}

type PdfPage = Awaited<ReturnType<PDFDocumentProxy['getPage']>>
const PAINT_IMAGE = 85, PAINT_INLINE_IMAGE = 86

/**
 * The largest image a page paints: a scanned page is one picture covering the page. The backend has no canvas to
 * render a page, so the page image pdf.js decoded is what is read.
 */
export async function largestPageImage(page: PdfPage, ops: { paintImageXObject: number; paintInlineImageXObject: number } = { paintImageXObject: PAINT_IMAGE, paintInlineImageXObject: PAINT_INLINE_IMAGE }): Promise<PagePixels | null> {
  const list = await page.getOperatorList()
  let best: PagePixels | null = null
  for (let index = 0; index < list.fnArray.length; index++) {
    const fn = list.fnArray[index], args = list.argsArray[index] as unknown[]
    let image: unknown
    if (fn === ops.paintInlineImageXObject) image = args?.[0]
    else if (fn === ops.paintImageXObject && typeof args?.[0] === 'string') {
      const id = args[0], objects = id.startsWith('g_') ? page.commonObjs : page.objs
      image = await new Promise(resolve => { try { objects.get(id, resolve) } catch { resolve(null) } })
    } else continue
    const value = image as Partial<PagePixels> | null
    if (!value || !value.data || !value.width || !value.height || ![1, 2, 3].includes(value.kind as number)) continue
    if (!best || value.width * value.height > best.width * best.height) best = { width: value.width, height: value.height, kind: value.kind as 1 | 2 | 3, data: value.data }
  }
  return best
}

export async function extractPdf(document: PDFDocumentProxy, options: { startPage?: number; mode?: 'auto' | 'text' | 'visual'; pages?: PageReader; signal?: AbortSignal; ops?: { paintImageXObject: number; paintInlineImageXObject: number } } = {}): Promise<AttachmentReadResult> {
  const start = options.startPage ?? 1
  if (!Number.isInteger(start) || start < 1 || start > document.numPages) throw new Error('Requested PDF page does not exist')
  const pages: NonNullable<AttachmentReadResult['pages']> = [], warnings: string[] = []
  const end = Math.min(document.numPages, start + 9)
  for (let number = start; number <= end; number++) {
    options.signal?.throwIfAborted()
    const page = await document.getPage(number)
    try {
      const viewport = page.getViewport({ scale: 1 })
      let native = ''
      try {
        const content = await page.getTextContent()
        native = content.items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('').trim()
      } catch (error) { warnings.push(`Page ${number}: text extraction failed (${String(error)}).`) }
      const visual = options.mode === 'visual' || options.mode !== 'text' && needsVisualReading(native, viewport.width, viewport.height)
      if (!visual) { pages.push({ page: number, method: 'text', text: native }); continue }
      if (!options.pages) {
        const warning = `Page ${number}: it is a scanned page, and this conversation's model cannot see images while no model is chosen under Settings → Assistant → Chat → Read images with.`
        warnings.push(warning); pages.push({ page: number, method: 'unreadable', text: native, warning }); continue
      }
      try {
        const pixels = await largestPageImage(page, options.ops)
        options.signal?.throwIfAborted()
        // A page with little text and no picture (a title page, a sparse diagram) keeps its text as it is.
        if (!pixels && native) { pages.push({ page: number, method: 'text', text: native }); continue }
        if (!pixels) {
          const warning = `Page ${number}: the page holds no picture to read (only drawings or no content); its text, if any, is kept.`
          warnings.push(warning); pages.push({ page: number, method: 'unreadable', text: native, warning }); continue
        }
        const read = await options.pages(pixels, number, options.signal)
        pages.push({ page: number, method: read.method === 'image' ? 'image' : 'vision', text: [native, read.text].filter(Boolean).join('\n') })
      } catch (error) {
        options.signal?.throwIfAborted()
        // The budget holds: the document is read once it may be, not kept as unreadable. (`isBudgetHold`, whose module this lazily loaded chunk leaves out.)
        if ((error as { code?: string } | null)?.code === 'BUDGET_PAUSED') throw error
        const warning = `Page ${number}: visual reading failed (${String(error)}).`
        warnings.push(warning); pages.push({ page: number, method: 'unreadable', text: native, warning })
      }
    } finally { page.cleanup() }
  }
  return { text: pages.map(page => `[Page ${page.page}]\n${page.text}${page.warning ? `\n[WARNING: ${page.warning}]` : ''}`).join('\n\n'), pages, warnings, pageCount: document.numPages, ...(end < document.numPages ? { nextPage: end + 1 } : {}) }
}

/**
 * pdf.js 6 calls two recent built-ins that the backend guest (and Node 24) may lack: `Map`/`WeakMap`
 * `getOrInsertComputed` (reading a page's operator list, which a scanned page needs) and `Math.sumPrecise`. Missing
 * ones are added with their specified behaviour; existing ones are left alone.
 */
export function ensurePdfBuiltins(): void {
  for (const Type of [Map, WeakMap] as Array<{ prototype: object }>) {
    const proto = Type.prototype as { getOrInsert?: unknown; getOrInsertComputed?: unknown }
    if (typeof proto.getOrInsertComputed !== 'function') Object.defineProperty(proto, 'getOrInsertComputed', { configurable: true, writable: true, value(this: Map<unknown, unknown>, key: unknown, compute: (key: unknown) => unknown) { if (this.has(key)) return this.get(key); const value = compute(key); this.set(key, value); return value } })
    if (typeof proto.getOrInsert !== 'function') Object.defineProperty(proto, 'getOrInsert', { configurable: true, writable: true, value(this: Map<unknown, unknown>, key: unknown, value: unknown) { if (!this.has(key)) this.set(key, value); return this.get(key) } })
  }
  const math = Math as { sumPrecise?: unknown }
  if (typeof math.sumPrecise !== 'function') Object.defineProperty(Math, 'sumPrecise', { configurable: true, writable: true, value(values: Iterable<number>) {
    // Neumaier's compensated sum: exact enough for pdf.js's geometry, and -0 for an empty input as specified.
    let sum = -0, compensation = 0
    for (const value of values) { if (typeof value !== 'number') throw new TypeError('Math.sumPrecise needs numbers'); const next = sum + value; compensation += Math.abs(sum) >= Math.abs(value) ? (sum - next) + value : (value - next) + sum; sum = next }
    return sum + compensation
  } })
}

export async function readPdf(bytes: Uint8Array, options: Parameters<typeof extractPdf>[1] = {}): Promise<AttachmentReadResult> {
  ensurePdfBuiltins()
  const pdfjs = await import('pdfjs-dist')
  const assets = new URL('./assets/pdf/', import.meta.url).href
  pdfjs.GlobalWorkerOptions.workerSrc = `${assets}pdf.worker.min.mjs`
  options.signal?.throwIfAborted()
  const headless = typeof document === 'undefined'
  const port = headless ? new Worker(pdfjs.GlobalWorkerOptions.workerSrc, { type: 'module' }) : undefined
  let worker: PDFWorker | undefined, task: PDFDocumentLoadingTask | undefined, failed = false
  let rejectWorker: (error: Error) => void = () => {}
  const workerFailure = port ? new Promise<never>((_resolve, reject) => { rejectWorker = reject }) : undefined
  const workerError = (event: ErrorEvent) => { failed = true; rejectWorker(new Error(event.message || 'PDF worker failed')) }
  port?.addEventListener('error', workerError)
  const abort = () => { void task?.destroy().catch(() => {}) }
  try {
    const PortWorker = pdfjs.PDFWorker as unknown as { new(options: { port: Worker }): PDFWorker }
    worker = port ? new PortWorker({ port }) : undefined
    task = pdfjs.getDocument({ data: bytes.slice(), cMapUrl: `${assets}cmaps/`, standardFontDataUrl: `${assets}standard_fonts/`, wasmUrl: `${assets}wasm/`, iccUrl: `${assets}iccs/`, maxImageSize: 12_000_000, canvasMaxAreaInBytes: 16_000_000, stopAtErrors: true, enableXfa: false, ...(headless ? { worker, useWorkerFetch: true, disableFontFace: true, useSystemFonts: false, isOffscreenCanvasSupported: false, isImageDecoderSupported: false, useWasm: false } : {}) })
    options.signal?.addEventListener('abort', abort, { once: true })
    options.signal?.throwIfAborted()
    const extraction = task.promise.then(document => extractPdf(document, { ...options, ops: { paintImageXObject: pdfjs.OPS.paintImageXObject, paintInlineImageXObject: pdfjs.OPS.paintInlineImageXObject } }))
    return await (workerFailure ? Promise.race([extraction, workerFailure]) : extraction)
  } finally {
    options.signal?.removeEventListener('abort', abort)
    port?.removeEventListener('error', workerError)
    try {
      const cleanup = task?.destroy()
      if (failed) void cleanup?.catch(() => {})
      else await cleanup
    } finally { worker?.destroy(); port?.terminate() }
  }
}
