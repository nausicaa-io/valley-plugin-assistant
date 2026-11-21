import path from 'path-browserify'
import type { PluginBackendOperationContext } from '@valley/plugin-sdk'
import { hostFiles } from '../persistence/files'
import { backendApi } from '../runtime'
import { extractFile } from './cacheKeys'
import { ReaderRefused, ReaderStopped, withReader } from './reader'

type OwnerApi = PluginBackendOperationContext['api']

/** What reads a file: its own text, the PDF reader, the Office reader, an image path, transcription, or nothing. */
export type DocumentKind = 'text' | 'pdf' | 'office' | 'image' | 'audio' | 'unknown'

/** Office and OpenDocument types and their code in a `reader_document` request (`src/wasm/src/office.rs`). */
export const OFFICE_FORMATS = { docx: 0, xlsx: 1, pptx: 2, doc: 3, xls: 4, ppt: 5, odt: 6, ods: 7, odp: 8 } as const
export type OfficeFormat = keyof typeof OFFICE_FORMATS

/** Plain text read as it is: prose, Markdown, data and source code. */
export const TEXT_EXTENSIONS = new Set([
  'txt', 'text', 'md', 'markdown', 'mdx', 'rst', 'adoc', 'org', 'tex', 'bib', 'log', 'csv', 'tsv', 'json', 'jsonl', 'ndjson', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env', 'xml', 'svg', 'html', 'htm', 'css', 'scss', 'less',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'vue', 'svelte', 'py', 'rb', 'php', 'pl', 'lua', 'r', 'jl', 'go', 'rs', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'java', 'kt', 'kts', 'swift', 'm', 'mm', 'scala', 'dart', 'zig',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'sql', 'graphql', 'proto', 'gradle', 'cmake', 'make', 'dockerfile', 'ipynb', 'canvas', 'base', 'excalidraw', 'vcf', 'ics', 'srt', 'vtt', 'patch', 'diff'
])
const TEXT_NAMES = new Set(['makefile', 'dockerfile', 'readme', 'license', 'notice', 'changelog'])
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp'])
const AUDIO_EXTENSIONS = new Set(['mp3', 'm4a', 'wav', 'ogg', 'oga', 'opus', 'flac', 'aac', 'webm'])

/** A page of text the model reads at once, in characters; `attachment_read` reads on from an offset. */
export const TEXT_PAGE_CHARS = 32_000
/** The longest Markdown one Office conversion keeps (the rest is cut and reported). */
export const DOCUMENT_MARKDOWN_CHARS = 2_000_000
/** The largest Office file the reader opens (`office::MAX_FILE_BYTES`). */
export const OFFICE_FILE_BYTES = 16 * 1024 * 1024

export function extensionOf(fileName: string): string {
  return path.extname(fileName).slice(1).toLowerCase()
}

/** How a file is read, from its name, its type and its first bytes. */
export function documentKind(fileName: string, mime = '', bytes?: Uint8Array): DocumentKind {
  const ext = extensionOf(fileName), type = mime.split(';')[0].trim().toLowerCase()
  if (ext === 'pdf' || type === 'application/pdf') return 'pdf'
  if (ext in OFFICE_FORMATS) return 'office'
  if (IMAGE_EXTENSIONS.has(ext) || /^image\/(png|jpe?g|gif|webp)$/.test(type)) return 'image'
  if (AUDIO_EXTENSIONS.has(ext) || type.startsWith('audio/')) return 'audio'
  if (TEXT_EXTENSIONS.has(ext) || TEXT_NAMES.has(path.basename(fileName).toLowerCase()) || type.startsWith('text/') || /^application\/(json|xml|x-yaml|yaml|toml|x-sh|javascript)$/.test(type)) return bytes && !isText(bytes) ? 'unknown' : 'text'
  return bytes && !ext && isText(bytes) ? 'text' : 'unknown'
}

/** UTF-8 without NUL bytes in its first 8 KiB counts as text. */
export function isText(bytes: Uint8Array): boolean {
  const head = bytes.subarray(0, 8192)
  if (head.includes(0)) return false
  try { new TextDecoder('utf-8', { fatal: true }).decode(head.length < bytes.length ? head.subarray(0, lastBoundary(head)) : head); return true } catch { return false }
}
const lastBoundary = (bytes: Uint8Array) => { let end = bytes.length; while (end > 0 && (bytes[end - 1] & 0xc0) === 0x80) end--; return end > 0 && bytes[end - 1] >= 0xc0 ? end - 1 : bytes.length }

/** One page of a long text: `TEXT_PAGE_CHARS` characters from `offset`, never splitting a surrogate pair. */
export function textPage(text: string, offset = 0, limit = TEXT_PAGE_CHARS): { text: string; offset: number; nextOffset: number | null; total: number } {
  let start = Math.max(0, Math.min(offset, text.length)), end = Math.min(text.length, start + limit)
  if (start > 0 && /[\udc00-\udfff]/.test(text[start] ?? '')) start--
  if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1] ?? '')) end--
  return { text: text.slice(start, end), offset: start, nextOffset: end < text.length ? end : null, total: text.length }
}

export interface DocumentReading { markdown: string; truncated: boolean; warnings: string[] }


/** Converts an Office or OpenDocument file to Markdown in the reader module; corrupt or hostile files become errors, never crashes. */
export async function convertOffice(bytes: Uint8Array, format: OfficeFormat, api: OwnerApi = backendApi()): Promise<DocumentReading> {
  if (bytes.length > OFFICE_FILE_BYTES) throw new ReaderRefused(`the file is larger than ${OFFICE_FILE_BYTES / 1024 / 1024} MiB`)
  const request = new Uint8Array(5 + bytes.length)
  request[0] = OFFICE_FORMATS[format]
  new DataView(request.buffer).setUint32(1, DOCUMENT_MARKDOWN_CHARS, true)
  request.set(bytes, 5)
  const answer = await withReader(call => call('reader_document', request), api)
  const value = JSON.parse(new TextDecoder().decode(answer)) as DocumentReading
  return { markdown: String(value.markdown ?? ''), truncated: Boolean(value.truncated), warnings: Array.isArray(value.warnings) ? value.warnings.map(String) : [] }
}

/**
 * The Markdown of an Office file, from `cache/extract/<sha256>.md` when this chat read the same bytes before (the cache
 * may be deleted at any time; the name covers the chat, the bytes and the reader version), else converted and cached.
 */
export async function officeMarkdown(bytes: Uint8Array, format: OfficeFormat, key: string, api: OwnerApi = backendApi()): Promise<DocumentReading> {
  const files = hostFiles(api), file = extractFile(key)
  const cached = await files.read(file).catch(() => null)
  if (cached !== null) {
    const split = cached.indexOf('\n')
    try { const head = JSON.parse(cached.slice(0, split)) as { truncated?: boolean; warnings?: string[] }; return { markdown: cached.slice(split + 1), truncated: Boolean(head.truncated), warnings: head.warnings ?? [] } } catch { /* An unreadable cache entry is read again. */ }
  }
  const reading = await convertOffice(bytes, format, api)
  await files.write(file, `${JSON.stringify({ truncated: reading.truncated, warnings: reading.warnings })}\n${reading.markdown}`).catch(() => undefined)
  return reading
}

/** A reader failure in plain words for the model and the user. */
export function readerFailure(error: unknown): string {
  if (error instanceof ReaderStopped || error instanceof ReaderRefused) return error.message
  return error instanceof Error ? error.message : String(error)
}
