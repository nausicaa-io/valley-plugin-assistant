import type { ConfigurationApi } from './configuration/documents'
import { cacheKey } from './attachments/cacheKeys'
import { openOwnedAttachment, findAttachment } from './attachments'
import { readPdf, type PageReader } from './attachments/pdfPipeline'
import type { ImageVision } from './attachments/visualPipeline'
import { documentKind, extensionOf, officeMarkdown, readerFailure, textPage, TEXT_PAGE_CHARS, type OfficeFormat } from './attachments/documents'
import { base64Of, cachedModelImage, imageDigest, normaliseImage, normalisePixels, type ModelImage } from './attachments/images'
import { t } from './runtime'
import path from 'path-browserify'
import { backendApi } from './runtime'
import { guardFilePath } from './guards'
import { chatStore } from './persistence/chatStore'
import { textTokens } from './context/tokenMeter'
import { holdForBudget, isBudgetHold, recordUsage } from './usageBudgets'
import type { AiImageRef } from '../types'

export type IngestKind = 'image' | 'pdf' | 'audio' | 'file'

/** How the conversation sees images: natively (its model accepts image blocks), through the chosen vision model, or not at all. */
export interface ImageAccess { native: boolean; vision?: ImageVision }

export interface IngestResult {
  text: string
  warnings?: string[]
  /** PDF: the first page of the next window of ten pages. */
  nextPage?: number
  /** Text and Office files: where the next page of text starts (`attachment_read` offset), null at the end. */
  nextOffset?: number | null
  total?: number
  /** Images the model is shown with this attachment (the picture, or scanned PDF pages). */
  images?: AiImageRef[]
}


/** The bytes of an attachment of a chat (or a guarded realm file), at most 32 MiB. */
export async function readBytes(_root: string, relPath: string, api: ConfigurationApi = backendApi()): Promise<Uint8Array<ArrayBuffer>> {
  const owned = await openOwnedAttachment(relPath, api)
  if (!owned) await guardFilePath(_root, relPath, 'read', api)
  const file = owned ?? await api.files.openRealm(relPath)
  const chunks: Uint8Array[] = []
  let offset = 0
  try {
    if (file.size > 32 * 1024 * 1024) throw new Error(t('assistant.backend.attachmentLimit'))
    for (;;) {
      const chunk = await api.files.read(file.handle, { offset, maxBytes: 1024 * 1024 })
      const bytes = Uint8Array.from(atob(chunk.base64), (character) => character.charCodeAt(0))
      chunks.push(bytes); offset += bytes.length
      if (offset > 32 * 1024 * 1024) throw new Error(t('assistant.backend.attachmentLimit'))
      if (chunk.done) break
    }
    const result = new Uint8Array(offset)
    let position = 0
    for (const bytes of chunks) { result.set(bytes, position); position += bytes.length }
    return result
  } finally { await api.files.release([file.handle]) }
}

/** Transcription reports no tokens. A minute of speech is about 200 tokens of text and 1,200 of audio, so it is counted by its text. */
const AUDIO_TOKENS_PER_TEXT_TOKEN = 6

/** Core's default transcription model(Settings → Artificial Intelligence); audio is never transcribed by a model the user did not choose there. */
async function transcriptionModel(api: ConfigurationApi): Promise<{ provider: 'elevenlabs' | 'openai'; connectionId?: string; model?: string }> {
  const chosen = (await api.ai.defaults()).transcription
  if (chosen && (chosen.provider === 'elevenlabs' || chosen.provider === 'openai')) return { provider: chosen.provider, connectionId: chosen.connectionId, model: chosen.model }
  throw new Error(t('assistant.backend.transcriptionUnavailable'))
}

const imageRef = (image: ModelImage, name: string, file: string, key: string, page?: number): AiImageRef => ({ name, path: file, key, mime: image.mime, width: image.width, height: image.height, bytes: image.bytes.length, ...(page ? { page } : {}) })
const noImageReader = (name: string, file: string) => `[Image ${name} is saved at ${file}. This conversation's model cannot see images and no model is chosen under Settings → Assistant → Chat → Read images with, so it was not read.]`

/**
 * Reads one attachment by its type, with no setup: text, Markdown, code and data directly; PDF through pdf.js (a scanned
 * page as an image for a model that sees images, else through the chosen vision model); Office and OpenDocument files
 * through the reader module as Markdown; pictures as images (or described by the vision model); audio through core
 * transcription. Anything else is reported plainly with where it is saved.
 */
export async function ingestAttachment(
  root: string,
  opts: { path: string; kind: IngestKind; fileName?: string; mime?: string; chatId: string; sha256?: string; startPage?: number; mode?: 'auto' | 'text' | 'visual'; offset?: number; limit?: number; images: ImageAccess; signal?: AbortSignal },
  api: ConfigurationApi = backendApi()
): Promise<IngestResult> {
  const metadata = await findAttachment(opts.path, api)
  const fileName = opts.fileName ?? metadata?.fileName ?? path.basename(opts.path)
  const page = (text: string, warnings: string[] = []): IngestResult => {
    const window = textPage(text, opts.offset ?? 0, opts.limit ?? TEXT_PAGE_CHARS)
    return { text: window.text, nextOffset: window.nextOffset, total: window.total, ...(warnings.length ? { warnings } : {}) }
  }

  if (opts.kind === 'audio') {
    const store = chatStore(api)
    await holdForBudget(store)
    const owned = await openOwnedAttachment(opts.path, api)
    if (!owned) await guardFilePath(root, opts.path, 'read', api)
    const file = owned ?? await api.files.openRealm(opts.path)
    try {
      const model = await transcriptionModel(api)
      const result = await api.ai.speech.transcribe({ ...model, fileHandle: file.handle, fileName, mimeType: metadata?.mime ?? opts.mime })
      const output = textTokens(result.text)
      await recordUsage(store, { provider: model.provider, model: model.model ?? 'transcription', input: output * AUDIO_TOKENS_PER_TEXT_TOKEN, output, estimated: true })
      return { text: result.text }
    } finally { await api.files.release([file.handle]) }
  }

  const bytes = await readBytes(root, opts.path, api)
  const contentSha = opts.sha256 ?? metadata?.sha256 ?? imageDigest(bytes)
  const key = cacheKey(opts.chatId, contentSha)
  const kind = opts.kind === 'pdf' ? 'pdf' : opts.kind === 'image' ? 'image' : documentKind(fileName, metadata?.mime ?? opts.mime, bytes)

  if (kind === 'pdf') {
    const images: AiImageRef[] = []
    const pages: PageReader | undefined = opts.images.native
      ? async (pixels, number) => {
        const image = await cachedModelImage(bytes, () => normalisePixels(pixels, api), `p${number}`, key, api)
        images.push(imageRef(image, `${fileName} page ${number}`, opts.path, `${key}-p${number}`, number))
        return { method: 'image', text: `[Scanned page ${number} is attached as an image.]` }
      }
      : opts.images.vision ? async (pixels, number, signal) => {
        const image = await cachedModelImage(bytes, () => normalisePixels(pixels, api), `p${number}`, key, api)
        return { method: 'vision', text: await opts.images.vision!(base64Of(image.bytes), number, signal, image.mime) }
      } : undefined
    const read = await readPdf(bytes, { startPage: opts.startPage, mode: opts.mode, signal: opts.signal, pages })
    const window = textPage(read.text, opts.offset ?? 0, opts.limit ?? TEXT_PAGE_CHARS)
    return { text: window.text, nextOffset: window.nextOffset, total: window.total, ...(read.nextPage ? { nextPage: read.nextPage } : {}), ...(read.warnings.length ? { warnings: read.warnings } : {}), ...(images.length ? { images } : {}) }
  }

  if (kind === 'office') {
    try {
      const reading = await officeMarkdown(bytes, extensionOf(fileName) as OfficeFormat, key, api)
      return page(reading.markdown || '(The document has no text.)', [...reading.warnings, ...(reading.truncated ? ['The document is longer than the reading limit; the rest was left out.'] : [])])
    } catch (error) {
      const failure = readerFailure(error)
      return { text: `[${fileName} is saved at ${opts.path}; it could not be read: ${failure}]`, warnings: [failure] }
    }
  }

  if (kind === 'text') return page(new TextDecoder('utf-8').decode(bytes))

  if (kind === 'image') {
    if (!opts.images.native && !opts.images.vision) return { text: noImageReader(fileName, opts.path), warnings: ['No model reads images for this conversation.'] }
    try {
      const image = await cachedModelImage(bytes, () => normaliseImage(bytes, api), 'model', key, api)
      if (opts.images.native) return { text: '', images: [imageRef(image, fileName, opts.path, `${key}-model`)] }
      return { text: await opts.images.vision!(base64Of(image.bytes), undefined, opts.signal, image.mime) }
    } catch (error) {
      if (isBudgetHold(error)) throw error
      const failure = readerFailure(error)
      return { text: `[Image${fileName} is saved at ${opts.path}; it could not be read: ${failure}]`, warnings: [failure] }
    }
  }

  return { text: `[${fileName} is saved at ${opts.path}. Assistant cannot read this file type (${extensionOf(fileName) || 'no extension'}); the file is kept unchanged.]`, warnings: ['Unsupported file type.'] }
}
