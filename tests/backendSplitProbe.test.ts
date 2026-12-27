// @vitest-environment node
import { afterAll, beforeAll, expect, it } from 'vitest'
import { build, type BuildOptions } from 'esbuild'
import { cp, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'

const root = path.resolve(import.meta.dirname, '..')
let directory: string

beforeAll(async () => { directory = await mkdtemp(path.join(tmpdir(), 'assistant-split-probe-')) })
afterAll(async () => { await rm(directory, { recursive: true, force: true }) })

// The backend runs in Valley's guest realm: a module worker without Node globals, where `Worker` is a web worker.
// This realm reproduces that boundary on Node (a module worker receives its messages once its module has run) so the split chunks and the PDF worker run as they do in the guest;
// the host serves package files to fetch and installs full DOMMatrix and Uint8Array hex polyfills there; text extraction needs only these minimal forms.
const realm = `
  const { parentPort, Worker: NodeWorker } = require('node:worker_threads');
  const listeners = new Set();
  globalThis.self = globalThis;
  globalThis.onmessage = null;
  globalThis.addEventListener = (type, listener) => { if (type === 'message') listeners.add(listener) };
  globalThis.removeEventListener = (_type, listener) => { listeners.delete(listener) };
  globalThis.postMessage = (data, transfer) => parentPort.postMessage(data, transfer);
  const deliver = data => { const event = { data }; globalThis.onmessage?.(event); for (const listener of listeners) listener(event) };
  let queued = [];
  globalThis.__started = () => { const pending = queued; queued = null; pending.forEach(deliver) };
  parentPort.on('message', data => { if (queued) queued.push(data); else deliver(data) });
  globalThis.Worker = class extends EventTarget {
    constructor(url) {
      super();
      this.inner = new NodeWorker(globalThis.__realm + 'import(' + JSON.stringify(String(url)) + ').then(() => globalThis.__started(), error => { throw error });', { eval: true });
      this.inner.on('message', data => { const event = new MessageEvent('message', { data }); this.onmessage?.(event); this.dispatchEvent(event) });
      this.inner.on('error', error => { const event = Object.assign(new Event('error'), { message: error.message, error }); this.onerror?.(event); this.dispatchEvent(event) });
    }
    postMessage(data, transfer) { this.inner.postMessage(data, transfer) }
    terminate() { void this.inner.terminate() }
  };
  const networkFetch = globalThis.fetch;
  globalThis.fetch = async (resource, init) => {
    const url = String(resource?.url ?? resource);
    return url.startsWith('file:') ? new Response(require('node:fs').readFileSync(require('node:url').fileURLToPath(url))) : networkFetch(resource, init);
  };
  Uint8Array.prototype.toHex ??= function () { return Array.from(this, byte => byte.toString(16).padStart(2, '0')).join('') };
  globalThis.DOMMatrix ??= class DOMMatrix { constructor(init) { [this.a, this.b, this.c, this.d, this.e, this.f] = Array.isArray(init) ? init : [1, 0, 0, 1, 0, 0] } };
  delete globalThis.process;
`

function inRealm(script: string, input: unknown): Promise<any> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(`globalThis.__realm = ${JSON.stringify(realm)};${realm}globalThis.__started();(async () => { const input = ${JSON.stringify(input)}; ${script} })().then(value => parentPort.postMessage({ value }), error => parentPort.postMessage({ error: String(error && error.message || error) }))`, { eval: true })
    worker.once('message', message => { void worker.terminate(); resolve(message) })
    worker.once('error', error => { void worker.terminate(); reject(error) })
  })
}

async function splitProbe(name: string, entry: string, prepare?: (runtime: string) => Promise<void>): Promise<string> {
  const runtime = path.join(directory, name, 'runtime')
  const { backendBuildOptions } = await import(/* @vite-ignore */ pathToFileURL(path.join(root, 'build.mjs')).href) as { backendBuildOptions(root: string, outdir: string): BuildOptions }
  await build({ absWorkingDir: root, bundle: true, format: 'esm', platform: 'browser', target: 'es2022', minify: true, ...backendBuildOptions(root, runtime), entryPoints: { backend: path.join(root, entry) } })
  await prepare?.(runtime)
  return pathToFileURL(path.join(runtime, 'backend.js')).href
}

function syntheticPdf(catalog = ''): Uint8Array {
  const stream = 'BT /F1 12 Tf 30 90 Td (Valley synthetic PDF text) Tj ET'
  const objects = [`<< /Type /Catalog /Pages 2 0 R ${catalog} >>`, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`]
  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (const [index, object] of objects.entries()) { offsets.push(Buffer.byteLength(pdf)); pdf += `${index + 1} 0 obj\n${object}\nendobj\n` }
  const xref = Buffer.byteLength(pdf)
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`
  return new Uint8Array(Buffer.from(pdf))
}

const readPdf = `const module = await import(input.url); const result = await module.readPdf(Uint8Array.from(input.pdf), { mode: 'text' }); return JSON.parse(JSON.stringify(result))`

it('extracts synthetic PDF text through the split PDF pipeline and its packaged PDF worker', async () => {
  const pdfRoot = path.join(root, 'node_modules/pdfjs-dist'), pdf = [...syntheticPdf()]
  const url = await splitProbe('pdf', 'src/backend/attachments/pdfPipeline.ts', async runtime => {
    const assets = path.join(runtime, 'assets/pdf')
    await mkdir(assets, { recursive: true })
    await cp(path.join(pdfRoot, 'build/pdf.worker.min.mjs'), path.join(assets, 'pdf.worker.min.mjs'))
    await cp(path.join(pdfRoot, 'standard_fonts'), path.join(assets, 'standard_fonts'), { recursive: true })
  })
  expect(await inRealm(readPdf, { url, pdf })).toMatchObject({ value: { pageCount: 1, pages: [{ page: 1, method: 'text', text: 'Valley synthetic PDF text' }] } })
  // Attachments come from other people: a script in the file is never run, and the text is read all the same.
  const scripted = [...syntheticPdf('/OpenAction << /S /JavaScript /JS (globalThis.scriptRan = true) >>')]
  expect(await inRealm(`const read = async () => { ${readPdf} }; const result = await read(); await new Promise(resolve => setTimeout(resolve, 50)); return { text: result.pages[0].text, ran: 'scriptRan' in globalThis }`, { url, pdf: scripted })).toEqual({ value: { text: 'Valley synthetic PDF text', ran: false } })
  const missingWorker = await splitProbe('pdf-missing-worker', 'src/backend/attachments/pdfPipeline.ts')
  expect(await inRealm(readPdf, { url: missingWorker, pdf })).toMatchObject({ error: expect.stringMatching(/ENOENT|file|module/i) })
}, 30_000)

it('uses PDF.js to read only: no viewer, no annotation layer and no engine that could run a script in a PDF', async () => {
  const source = await readFile(path.join(root, 'src/backend/attachments/pdfPipeline.ts'), 'utf8')
  expect(source).not.toMatch(/pdfjs-dist\/|AnnotationLayer|enableScripting|sandbox/i)
  const outDir = path.join(directory, 'assets-only')
  const { default: buildAssets } = await import(/* @vite-ignore */ pathToFileURL(path.join(root, 'build.mjs')).href) as { default(input: { root: string; outDir: string }): Promise<unknown> }
  await buildAssets({ root, outDir })
  const shipped = await readdir(path.join(outDir, 'assets/pdf'), { recursive: true })
  expect(shipped).toEqual(expect.arrayContaining(['pdf.worker.min.mjs', 'wasm/openjpeg.wasm']))
  expect(shipped.filter(name => /quickjs|sandbox|viewer|scripting/i.test(name))).toEqual([])
}, 30_000)

// A scanned page: no text, one 40×30 RGB picture painted over the whole page (hex-encoded, so the PDF stays ASCII).
function scannedPdf(): Uint8Array {
  const pixels = Array.from({ length: 40 * 30 }, (_, index) => (index % 40 < 20 ? 'ff0000' : '0000ff')).join('') + '>'
  const page = 'q 300 0 0 144 0 0 cm /Im1 Do Q'
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Resources << /XObject << /Im1 4 0 R >> >> /Contents 5 0 R >>', `<< /Type /XObject /Subtype /Image /Width 40 /Height 30 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${pixels.length} >>\nstream\n${pixels}\nendstream`, `<< /Length ${page.length} >>\nstream\n${page}\nendstream`]
  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (const [index, object] of objects.entries()) { offsets.push(Buffer.byteLength(pdf)); pdf += `${index + 1} 0 obj\n${object}\nendobj\n` }
  const xref = Buffer.byteLength(pdf)
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`
  return new Uint8Array(Buffer.from(pdf))
}

it('reads a scanned page from the picture pdf.js decoded for it, without a canvas', async () => {
  const pdfRoot = path.join(root, 'node_modules/pdfjs-dist')
  const url = await splitProbe('pdf-scan', 'src/backend/attachments/pdfPipeline.ts', async runtime => {
    const assets = path.join(runtime, 'assets/pdf')
    await mkdir(assets, { recursive: true })
    await cp(path.join(pdfRoot, 'build/pdf.worker.min.mjs'), path.join(assets, 'pdf.worker.min.mjs'))
    await cp(path.join(pdfRoot, 'standard_fonts'), path.join(assets, 'standard_fonts'), { recursive: true })
  })
  const script = `const module = await import(input.url); let seen = null; const result = await module.readPdf(Uint8Array.from(input.pdf), { pages: async (pixels, page) => { seen = { width: pixels.width, height: pixels.height, kind: pixels.kind, first: Array.from(pixels.data.slice(0, 3)), page }; return { method: 'image', text: '[Scanned page attached]' } } }); const none = await module.readPdf(Uint8Array.from(input.pdf), {}); return { seen, result: JSON.parse(JSON.stringify(result)), none: JSON.parse(JSON.stringify(none)) }`
  const answer = await inRealm(script, { url, pdf: [...scannedPdf()] })
  expect(answer.value.seen).toEqual({ width: 40, height: 30, kind: 2, first: [255, 0, 0], page: 1 })
  expect(answer.value.result.pages).toEqual([{ page: 1, method: 'image', text: '[Scanned page attached]' }])
  expect(answer.value.none.pages[0]).toMatchObject({ method: 'unreadable', warning: expect.stringContaining('cannot see images') })
}, 30_000)
