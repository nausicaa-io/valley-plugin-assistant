import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { ASSISTANT_DATA } from '../persistence/chatStore'
import { REALM_ROOT } from '../runtime'

// Everything Assistant derives from a chat's files lives in `cache/` (it may be deleted at any time and is rebuilt) under
// names computed from the chat id, so deleting the chat finds and removes it: nothing of a deleted chat remains.
const encoder = new TextEncoder()
const hex = (text: string) => bytesToHex(sha256(encoder.encode(text)))
const cache = `${REALM_ROOT}/${ASSISTANT_DATA}/cache`
/** Bumped when a conversion changes, so `cache/extract/` never serves an older reading. */
export const READER_VERSION = 'reader-1'

/** The key of one file of one chat: the chat id and the file's sha256. */
export const cacheKey = (chatId: string, contentSha: string): string => hex(`${chatId}\0${contentSha}`)
/** `cache/extract/<sha256>.md`: the Markdown of an Office file (`key` from `cacheKey`) under the current reader version. */
export const extractFile = (key: string): string => `${cache}/extract/${hex(`${READER_VERSION}\0${key}`)}.md`
/** `cache/extract/<sha256>.md`: the text one turn read from one attachment (`id` is the extraction record's id). */
export const turnExtractionFile = (chatId: string, id: string): string => `${cache}/extract/${hex(`${chatId}\0${id}`)}.md`
/** `cache/images/`: model-sized images, named `<cacheKey>-<variant>.<ext>` with a `.json` beside each. */
export const imagesDir = `${cache}/images`
