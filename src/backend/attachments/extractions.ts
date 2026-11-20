import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import type { ChatStore, Extraction } from '../persistence/chatStore'
import { runExclusive } from '../fileQueue'

type Result = { text: string; warnings?: string[]; nextPage?: number }

/**
 * Text read from an attachment for one turn. Its state is an `extraction` record in the chat's history; the text of a
 * finished extraction is kept in `cache/extract/<sha256>.md`, which may be deleted at any time and is then read again.
 * An extraction that was cut short has an unknown provider outcome and is not retried automatically.
 */
export class AttachmentExtractions {
  constructor(private store: ChatStore) {}
  private cacheFile(id: string): string { return `${this.store.base}/cache/extract/${bytesToHex(sha256(new TextEncoder().encode(id)))}.md` }
  async read(id: string, conversationId: string, extract: () => Promise<Result>): Promise<Result> {
    return runExclusive(`extraction:${id}`, async () => {
      const existing = (await this.store.log(conversationId)).extractions.get(id)
      if (existing?.state === 'COMPLETED') {
        const text = await this.store.files.read(this.cacheFile(id))
        if (text !== null) return { ...existing.result, text }
      } else if (existing) throw new Error(existing.error ?? 'Extraction was interrupted and its provider outcome is unknown; automatic retry is blocked.')
      const value: Extraction = { id, state: 'RUNNING' }
      const persist = () => this.store.append(conversationId, [{ type: 'extraction', extraction: structuredClone(value) }])
      await persist()
      try {
        const result = await extract()
        await this.store.files.write(this.cacheFile(id), result.text)
        value.state = 'COMPLETED'; value.result = { ...(result.warnings ? { warnings: result.warnings } : {}), ...(result.nextPage ? { nextPage: result.nextPage } : {}) }
        await persist()
        return result
      } catch (error) {
        value.state = 'UNKNOWN'; value.error = `Extraction outcome is unknown; preserve the attachment and inspect before retrying: ${String(error)}`
        await persist()
        throw error
      }
    })
  }
}
