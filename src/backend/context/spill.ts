// Adapted from deepseek-harness packages/spill/spill-policy/src/{index,notice,retention}.ts @ce7073d (MIT, Copyright (c) 2026 DeepSeek): an oversized tool result is stored whole and the model keeps its head and tail with a notice naming where the rest is, stored in the chat's own folder (deleted with the chat) instead of a temporary directory.
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import type { ChatStore } from '../persistence/chatStore'
import { ASSISTANT_DATA } from '../persistence/chatStore'
import { OUTPUT_READ_BYTES, SPILL_HEAD_BYTES, SPILL_INLINE_BYTES, SPILL_TAIL_BYTES } from './limits'

/** Where a spilled tool result is: `chats/<chat id>/outputs/<file>`, its size in UTF-8 bytes and characters. */
export interface SpillRef { file: string; bytes: number; chars: number }

const encoder = new TextEncoder()
const GAP = '\n\n[...]\n\n'

/** The longest prefix (or suffix) of `text` that fits in `budget` UTF-8 bytes, never splitting a code point. */
export function fitBytes(text: string, budget: number, fromEnd = false): string {
  if (encoder.encode(text).length <= budget) return text
  const points = Array.from(text)
  let bytes = 0, count = 0
  for (let index = fromEnd ? points.length - 1 : 0; fromEnd ? index >= 0 : index < points.length; index += fromEnd ? -1 : 1) {
    const size = encoder.encode(points[index]).length
    if (bytes + size > budget) break
    bytes += size; count++
  }
  return fromEnd ? points.slice(points.length - count).join('') : points.slice(0, count).join('')
}

/** The realm-relative path of a spilled result, as the notice names it. */
export const spillPath = (chatId: string, file: string): string => `${ASSISTANT_DATA}/chats/${chatId}/outputs/${file}`

/** The notice that ends a preview: how much was left out, where the whole result is and how to read on. */
export function spillNotice(chatId: string, callId: string, ref: SpillRef, omittedBytes: number, nextOffset: number): string {
  return `(${omittedBytes} bytes omitted. Full result stored at: ${spillPath(chatId, ref.file)}. Read more with output_read using callId ${JSON.stringify(callId)} and offset ${nextOffset}, at most ${OUTPUT_READ_BYTES} bytes per call.)`
}

/** The model's view of a spilled result: its first and last bytes, the gap and the notice. */
export function spillPreview(text: string, chatId: string, callId: string, ref: SpillRef): string {
  const head = fitBytes(text, SPILL_HEAD_BYTES), tail = fitBytes(text.slice(head.length), SPILL_TAIL_BYTES, true)
  const headBytes = encoder.encode(head).length
  return `${head}${GAP}${tail}\n\n${spillNotice(chatId, callId, ref, ref.bytes - headBytes - encoder.encode(tail).length, headBytes)}`
}

const SAFE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
async function fileName(store: ChatStore, chatId: string, callId: string): Promise<string> {
  let base = SAFE_FILE.test(callId) && !callId.endsWith('.') ? callId : ''
  if (!base) base = bytesToHex(sha256(encoder.encode(callId))).slice(0, 32)
  // Providers may repeat a call id in a later step (local models number calls per request): a taken name gets a suffix.
  for (let index = 1; ; index++) {
    const name = `${base}${index === 1 ? '' : `-${index}`}.txt`
    if (!await store.files.stat(`${store.outputsDir(chatId)}/${name}`)) return name
  }
}

/**
 * Stores a tool result above `SPILL_INLINE_BYTES` in the chat's `outputs/` folder and returns the preview the model sees
 * instead. A result within the limit, or one whose file cannot be written, stays inline unchanged.
 */
export async function spillToolResult(store: ChatStore, chatId: string, callId: string, text: string, warn: (message: string) => void = () => {}): Promise<{ content: string; spill?: SpillRef }> {
  const bytes = encoder.encode(text).length
  if (bytes <= SPILL_INLINE_BYTES) return { content: text }
  try {
    const file = await fileName(store, chatId, callId)
    await store.files.write(`${store.outputsDir(chatId)}/${file}`, text)
    const spill: SpillRef = { file, bytes, chars: text.length }
    return { content: spillPreview(text, chatId, callId, spill), spill }
  } catch (error) {
    warn(`Tool output could not be stored separately and stays inline: ${error instanceof Error ? error.message : String(error)}`)
    return { content: text }
  }
}

/** One window of a spilled result from byte `offset`: whole code points only, and where the next window starts. */
export async function readSpilled(store: ChatStore, chatId: string, file: string, offset: number, limit = OUTPUT_READ_BYTES): Promise<{ text: string; offset: number; nextOffset: number | null; totalBytes: number }> {
  if (!SAFE_FILE.test(file)) throw new Error('Unknown tool output')
  const read = await store.files.readFrom(`${store.outputsDir(chatId)}/${file}`, 0)
  if (!read) throw new Error('This tool output is no longer stored')
  const all = encoder.encode(read.text)
  let start = Math.min(offset, all.length)
  // A window starts and ends on a code point boundary (a UTF-8 continuation byte is 10xxxxxx).
  while (start < all.length && (all[start] & 0xc0) === 0x80) start++
  let end = Math.min(all.length, start + Math.min(limit, OUTPUT_READ_BYTES))
  while (end < all.length && end > start && (all[end] & 0xc0) === 0x80) end--
  const text = new TextDecoder().decode(all.subarray(start, end))
  return { text, offset: start, nextOffset: end < all.length ? end : null, totalBytes: all.length }
}
