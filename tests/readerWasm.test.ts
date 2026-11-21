// @vitest-environment node
// The attachment reader module (src/wasm, runtime/assets/reader.wasm) run through the host's own call ABI and limits
// (the testkit's backend api.wasm): every format, the bounds hostile files meet, and the import list the plugin ABI allows.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { join } from 'node:path'
import { createMockBackendWasm, loadPackageWasm } from '@valley/plugin-testkit'
import type { PluginBackendApi } from '@valley/plugin-sdk'
import { initBackend } from '../src/backend/runtime'
import { ReaderRefused, ReaderStopped, withReader } from '../src/backend/attachments/reader'
import { convertOffice, documentKind, officeMarkdown, textPage, OFFICE_FILE_BYTES } from '../src/backend/attachments/documents'
import { extractFile } from '../src/backend/attachments/cacheKeys'
import { docx, odf, odp, ods, odt, pptx, xlsx, zip } from './fixtures/officeDocuments'
import { memoryFiles } from './memoryFiles'

const cache = vi.hoisted(() => ({ files: undefined as unknown as ReturnType<typeof import('./memoryFiles').memoryFiles> }))
vi.mock('../src/backend/persistence/files', async original => ({ ...await original<typeof import('../src/backend/persistence/files')>(), hostFiles: () => cache.files }))

const root = join(__dirname, '..')
const fixture = (name: string) => new Uint8Array(readFileSync(join(__dirname, 'fixtures/office', name)))
let wasm: ReturnType<typeof createMockBackendWasm>
// One backend for the whole file, as in the host: its reader instance is made once and reused (a new one only after a trap).
const backend = { wasm: undefined as unknown, lifecycle: { runBackground: vi.fn() } }
beforeAll(async () => { wasm = createMockBackendWasm({ modules: [await loadPackageWasm(root, 'reader', { maxBytes: 32 * 1024 * 1024 })], maxBytes: 32 * 1024 * 1024 }); backend.wasm = wasm })
beforeEach(() => {
  cache.files = memoryFiles()
  initBackend(backend as unknown as PluginBackendApi)
})
const read = (bytes: Uint8Array, format: Parameters<typeof convertOffice>[1]) => convertOffice(bytes, format)

describe('the reader module', () => {
  it('imports only the host memory, exports the ABI and its calls, and stays small', () => {
    const bytes = readFileSync(join(root, 'runtime/assets/reader.wasm'))
    const module = new WebAssembly.Module(bytes)
    expect(WebAssembly.Module.imports(module)).toEqual([{ module: 'env', name: 'memory', kind: 'memory' }])
    expect(WebAssembly.Module.imports(module).some(entry => /wbindgen|wbg|__wbindgen/.test(entry.module + entry.name))).toBe(false)
    const exports = WebAssembly.Module.exports(module).map(entry => entry.name)
    const config = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8')) as { runtime: { wasm: Array<{ id: string; exports: string[]; target: string; memoryPagesMax: number }>; backgroundOperations: string[] } }
    const declaration = config.runtime.wasm.find(entry => entry.id === 'reader')!
    expect(declaration).toMatchObject({ target: 'backend', memoryPagesMax: 1024 })
    for (const name of ['valley_abi_version', 'valley_alloc', 'valley_free', 'valley_call', ...declaration.exports]) expect(exports).toContain(name)
    expect(config.runtime.backgroundOperations).toContain('reader.run')
    expect(bytes.length).toBeLessThan(4 * 1024 * 1024)
    expect(gzipSync(bytes, { level: 9 }).length).toBeLessThan(2 * 1024 * 1024)
  })

  it('builds zip from the published crate with only the documented patch and links no wasm-bindgen', () => {
    const patch = readFileSync(join(root, 'src/wasm/patches/zip-9.8.1.patch'), 'utf8')
    const manifest = readFileSync(join(root, 'src/wasm/patches/zip-9.8.1/Cargo.toml'), 'utf8')
    const changed = patch.split('\n').filter(line => /^[+-](?![+-])/.test(line))
    expect(changed.filter(line => line.startsWith('-'))).toEqual(['-features = ["wasm_js"]'])
    for (const line of changed.filter(line => line.startsWith('+'))) expect(line).toMatch(/^\+# /)
    expect(manifest).not.toMatch(/target_arch = "wasm32"\)'\.dependencies\.getrandom\]\nversion = "0\.4"\nfeatures/)
    expect(readFileSync(join(root, 'src/wasm/.cargo/config.toml'), 'utf8')).toContain('getrandom_backend=\\"custom\\"')
    // Every version is pinned in the lock file the build runs with (--locked); nothing of wasm-bindgen is resolved.
    const lock = readFileSync(join(root, 'src/wasm/Cargo.lock'), 'utf8')
    expect(lock).toContain('name = "office_oxide"\nversion = "0.1.17"')
    expect(lock).toMatch(/name = "zip"\nversion = "9\.8\.1"\n(?!source)/)
    expect(lock).not.toMatch(/name = "(wasm-bindgen|js-sys|web-sys)"/)
  })
})

describe('Office and OpenDocument files to Markdown', () => {
  it('reads a Word document: headings, paragraphs, lists, a table and non-ASCII text', async () => {
    const { markdown, truncated, warnings } = await read(docx(), 'docx')
    expect(truncated).toBe(false)
    expect(warnings).toEqual([])
    expect(markdown).toMatch(/^# Farnbestand im Bergwald/m)
    expect(markdown).toMatch(/^## Unterkapitel Ökologie/m)
    expect(markdown).toContain('Die Zählung ergab 42 Farne; Grüße an das Team aus Zürich.')
    expect(markdown).toContain('Moss & lichen')
    expect(markdown).toMatch(/^[-*] Erster Punkt: Wurmfarn/m)
    expect(markdown).toMatch(/^1\. Schritt eins/m)
    expect(markdown).toMatch(/\| Fläche \| Farne \| Moos \|/)
    expect(markdown).toMatch(/\| Süd \| 30 \| wenig \|/)
  })

  it('reads every sheet of a workbook under its name', async () => {
    const { markdown } = await read(xlsx(), 'xlsx')
    expect(markdown).toContain('Zählung')
    expect(markdown).toContain('Moose')
    expect(markdown).toMatch(/Straußenfarn.*30.*Bachufer/)
    expect(markdown).toContain('Gipfel ß')
    expect(markdown).toMatch(/Torfmoos.*4\.5/)
  })

  it('reads every slide of a presentation', async () => {
    const { markdown } = await read(pptx(), 'pptx')
    expect(markdown).toContain('Farne im Überblick')
    expect(markdown).toContain('Wurmfarn wächst im Schatten')
    expect(markdown).toContain('Nächste Schritte')
    expect(markdown.indexOf('Farne im Überblick')).toBeLessThan(markdown.indexOf('Nächste Schritte'))
  })

  it('reads the legacy binary formats (doc, xls, ppt)', async () => {
    expect((await read(fixture('sample.doc'), 'doc')).markdown).toContain('Die Zählung ergab 42 Farne')
    const sheet = (await read(fixture('sample.xls'), 'xls')).markdown
    expect(sheet).toContain('Straußenfarn')
    expect(sheet).toContain('Torfmoos')
    const slides = (await read(fixture('sample.ppt'), 'ppt')).markdown
    expect(slides).toContain('Farne im Überblick')
    expect(slides).toContain('Nächste Schritte')
  })

  it('reads an OpenDocument text: headings, spaces, links, nested and numbered lists, footnotes and a table', async () => {
    const { markdown, warnings } = await read(odt(), 'odt')
    expect(warnings).toEqual([])
    expect(markdown).toContain('# Farnbestand im Bergwald\n\nDie Zählung ergab 42 Farne;   Grüße aus Zürich & Umgebung.[^1]')
    expect(markdown).toContain('Mehr unter [der Übersicht](https://example.org/farne).')
    expect(markdown).toContain('## Arten\n\n- Wurmfarn\n  - Schattenform\n- Straußenfarn')
    expect(markdown).toContain('1. Erst zählen\n2. Dann messen')
    expect(markdown).toContain('| Fläche | Farne | Notiz \\| Rand |\n| --- | --- | --- |\n| Nord | 12 | feucht<br>schattig |')
    expect(markdown.trim().endsWith('[^1]: Gezählt im Mai.')).toBe(true)
  })

  it('reads every sheet of an OpenDocument spreadsheet and never expands a million repeated empty cells', async () => {
    const started = performance.now()
    const { markdown, truncated } = await read(ods(), 'ods')
    expect(performance.now() - started).toBeLessThan(5000)
    expect(truncated).toBe(false)
    expect(markdown).toBe('## Zählung\n\n| Art | Anzahl |\n| --- | --- |\n| Wurmfarn | 12 |\n\n## Moose\n\n| Torfmoos | 4,5 m² |\n| --- | --- |\n\n## Leer\n\n(empty sheet)')
  })

  it('reads every slide of an OpenDocument presentation with its notes', async () => {
    const { markdown } = await read(odp(), 'odp')
    expect(markdown).toBe('## Slide 1\n\nFarne im Überblick\n\n- Wurmfarn wächst im Schatten\n\n**Notes**\n\nSprechernotiz: Größe ß\n\n## Slide 2: Ausblick\n\nZählung im Frühjahr')
  })

  it('caches a conversion per chat and file in cache/extract and reads it back without the module', async () => {
    const bytes = docx(), key = 'a'.repeat(64)
    const first = await officeMarkdown(bytes, 'docx', key)
    expect(cache.files.text(extractFile(key))).toContain('# Farnbestand im Bergwald')
    expect(cache.files.text(extractFile(key))!.split('\n')[0]).toBe('{"truncated":false,"warnings":[]}')
    const call = vi.spyOn(wasm, 'call')
    expect(await officeMarkdown(bytes, 'docx', key)).toEqual(first)
    expect(call).not.toHaveBeenCalled()
    call.mockRestore()
  })
})

describe('hostile and broken files', () => {
  it('answers corrupt, truncated and mislabelled files with an error and keeps working', async () => {
    const noise = new Uint8Array(4096).map((_, index) => (index * 7919) & 0xff)
    await expect(read(noise, 'docx')).rejects.toBeInstanceOf(ReaderRefused)
    await expect(read(docx().slice(0, 900), 'docx')).rejects.toBeInstanceOf(ReaderRefused)
    await expect(read(noise, 'doc')).rejects.toBeInstanceOf(ReaderRefused)
    await expect(read(odt(), 'ods')).rejects.toThrow('the package says it is application/vnd.oasis.opendocument.text')
    await expect(read(zip([{ name: 'mimetype', data: 'application/vnd.oasis.opendocument.text', store: true }]), 'odt')).rejects.toThrow('no content.xml')
    await expect(read(odf('odt', '<office:text><text:p>open</office:text>'), 'odt')).rejects.toThrow('not well-formed')
    expect((await read(docx(), 'docx')).markdown).toContain('Farnbestand')
  })

  it('refuses a zip bomb by its declared size, by its inflate ratio and when its header lies', async () => {
    const spaces = '<text:p>' + ' '.repeat(30 * 1024 * 1024) + '</text:p>'
    const declared = odf('odt', `<office:text>${spaces}</office:text>`)
    expect(declared.length).toBeLessThan(200 * 1024)
    await expect(read(declared, 'odt')).rejects.toThrow(/unpacks to more than 24 MiB/)
    const ratio = odf('odt', `<office:text>${' '.repeat(4 * 1024 * 1024)}</office:text>`)
    await expect(read(ratio, 'odt')).rejects.toThrow(/compressed more than 200 times/)
    const lying = odf('odt', `<office:text>${spaces}</office:text>`, { contentEntry: { declaredSize: 1000 } })
    await expect(read(lying, 'odt')).rejects.toThrow(ReaderRefused)
    const word = docx({ paragraphs: ['x'.repeat(40 * 1024 * 1024)] })
    await expect(read(word, 'docx')).rejects.toThrow(ReaderRefused)
    expect((await read(odt(), 'odt')).markdown).toContain('Farnbestand')
  })

  it('refuses a file above the size limit before calling the module', async () => {
    const call = vi.spyOn(wasm, 'call')
    await expect(read(new Uint8Array(OFFICE_FILE_BYTES + 1), 'docx')).rejects.toThrow('larger than 16 MiB')
    expect(call).not.toHaveBeenCalled()
    call.mockRestore()
  })

  it('stops a conversion that exceeds its work budget with an error, within the call budget, and reads the next file', async () => {
    // A long nested-free document whose table holds 60,000 cells: real work, all of it metered.
    const rows = Array.from({ length: 12_000 }, (_, row) => [`Zeile ${row}`, 'ä', 'ö', 'ü', 'ß'])
    // The host's CPU budget is what matters (the testkit enforces the call's 500 ms of CPU like the host); wall time under
    // a loaded machine is only a sanity bound.
    const started = performance.now()
    const result = await read(docx({ table: rows }), 'docx').then(value => value, error => error)
    expect(performance.now() - started).toBeLessThan(5000)
    if (result instanceof Error) { expect(result).toBeInstanceOf(ReaderStopped); expect(result.message).not.toContain('ms of CPU') }
    else expect(result.markdown).toContain('| Zeile 11999 | ä | ö | ü | ß |')
    // Deeply nested tables (the stack, not the budget) end as an error or a reading, never a crash of the backend.
    await read(docx({ nested: 200 }), 'docx').catch(error => expect(error).toBeInstanceOf(Error))
    expect((await read(odp(), 'odp')).markdown).toContain('Slide 2')
  })

  it('cuts the Markdown at the reading limit and says so', async () => {
    const long = odf('odt', `<office:text>${Array.from({ length: 30_000 }, (_, index) => `<text:p>Absatz ${index}: Farne, Moose und Flechten im Bergwald.</text:p>`).join('')}</office:text>`)
    const request = new Uint8Array(5 + long.length)
    request[0] = 6; new DataView(request.buffer).setUint32(1, 10_000, true); request.set(long, 5)
    const answer = JSON.parse(new TextDecoder().decode(await withReader(call => call('reader_document', request)))) as { markdown: string; truncated: boolean; warnings: string[] }
    expect(answer.truncated).toBe(true)
    expect([...answer.markdown].length).toBe(10_000)
    expect(answer.warnings.join(' ')).toContain('longer than the reading limit')
  })
})

describe('reading by type', () => {
  it('tells text, PDF, Office, images, audio and unknown files apart without setup', () => {
    const text = new TextEncoder().encode('# Notiz\nGrüße')
    expect(documentKind('notes.md', '', text)).toBe('text')
    expect(documentKind('data.csv')).toBe('text')
    expect(documentKind('main.rs')).toBe('text')
    expect(documentKind('Makefile', '', text)).toBe('text')
    expect(documentKind('report.pdf')).toBe('pdf')
    for (const ext of ['docx', 'xlsx', 'pptx', 'doc', 'xls', 'ppt', 'odt', 'ods', 'odp']) expect(documentKind(`file.${ext}`)).toBe('office')
    expect(documentKind('shot.png')).toBe('image')
    expect(documentKind('voice.ogg')).toBe('audio')
    expect(documentKind('archive.7z')).toBe('unknown')
    expect(documentKind('binary.txt', '', new Uint8Array([0, 1, 2, 3]))).toBe('unknown')
  })

  it('pages long text without splitting a character', () => {
    const text = `${'a'.repeat(9)}😀${'b'.repeat(10)}`
    const first = textPage(text, 0, 10)
    expect(first.text).toBe('a'.repeat(9))
    expect(textPage(text, first.nextOffset!, 10).text.startsWith('😀')).toBe(true)
    expect(textPage('kurz').nextOffset).toBeNull()
  })

  it('runs reader work in the reader.run background operation when the caller has no operation budget', async () => {
    const limited = { ...wasm, call: vi.fn(async (handle: never, name: string, input: Uint8Array, options?: { maxMs?: number }) => { if ((options?.maxMs ?? 50) > 50) throw new Error('PLUGIN_WASM_LIMIT: maxMs must be from 1 to 50 ms outside background operations'); return wasm.call(handle, name, input, options) }) }
    const { runReaderJob } = await import('../src/backend/attachments/reader')
    const runBackground = vi.fn(async (_method: string, payload: unknown) => runReaderJob(payload, { id: 'op', cancellation: new AbortController().signal, api: { wasm } } as never))
    const api = { wasm: limited, lifecycle: { runBackground } } as unknown as PluginBackendApi
    const reading = await convertOffice(odp(), 'odp', api)
    expect(reading.markdown).toContain('Slide 1')
    expect(runBackground).toHaveBeenCalledWith('reader.run', { id: expect.any(String) })
  })
})
