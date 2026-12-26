import { turnExtractionFile } from './cacheKeys'
import type { ChatStore, Extraction } from '../persistence/chatStore'
import { runExclusive } from '../fileQueue'
import { isBudgetHold } from '../usageBudgets'

/** Stopped by the budget before the model was asked: the one kind of unfinished extraction that is read again. */
const HELD = 'BUDGET_PAUSED'

type Result = { text: string; warnings?: string[]; nextPage?: number; nextOffset?: number | null; total?: number; images?: import('../../types').AiImageRef[] }

/**
 * Text read from an attachment for one turn. Its state is an `extraction` record in the chat's history; the text of a
 * finished extraction is kept in `cache/extract/<sha256>.md` (named from the chat and the record, see cacheKeys.ts), which
 * may be deleted at any time and is then read again, and goes with the chat.
 * An extraction that was cut short has an unknown provider outcome and is not retried automatically.
 */
export class AttachmentExtractions {
  constructor(private store: ChatStore) {}
  async read(id: string, conversationId: string, extract: () => Promise<Result>): Promise<Result> {
    return runExclusive(`extraction:${id}`, async () => {
      const existing = (await this.store.log(conversationId)).extractions.get(id)
      if (existing?.state === 'COMPLETED') {
        const text = await this.store.files.read(turnExtractionFile(conversationId, id))
        if (text !== null) return { ...existing.result, text }
      } else if (existing && existing.error !== HELD) throw new Error(existing.error ?? 'Extraction was interrupted and its provider outcome is unknown; automatic retry is blocked.')
      const value: Extraction = { id, state: 'RUNNING' }
      const persist = () => this.store.append(conversationId, [{ type: 'extraction', extraction: structuredClone(value) }])
      await persist()
      try {
        const result = await extract()
        await this.store.files.write(turnExtractionFile(conversationId, id), result.text)
        value.state = 'COMPLETED'; value.result = { ...(result.warnings ? { warnings: result.warnings } : {}), ...(result.nextPage ? { nextPage: result.nextPage } : {}), ...(result.nextOffset ? { nextOffset: result.nextOffset, total: result.total } : {}), ...(result.images?.length ? { images: result.images } : {}) }
        await persist()
        return result
      } catch (error) {
        value.state = 'UNKNOWN'; value.error = isBudgetHold(error) ? HELD : `Extraction outcome is unknown; preserve the attachment and inspect before retrying: ${String(error)}`
        await persist()
        throw error
      }
    })
  }
}
