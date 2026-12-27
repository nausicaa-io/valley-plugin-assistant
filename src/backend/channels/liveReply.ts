import type { MessageContent, MessageDestination } from '../../contracts/channel'
import { formatChannelParts } from './formatting'
import { DeliveryLimited } from './outcome'

/** Shorter answers just arrive; the phone's notification shows this first part. */
const FIRST_CHARS = 40
/** Telegram takes about one message a second in a chat and twenty a minute in a group. */
const PAUSE_MS = 1_000, GROUP_PAUSE_MS = 3_000, FAILED_PAUSE_MS = 10_000

interface Ports {
  dispatch(content: MessageContent): Promise<string[]>
  /** Messages of this chat are waiting to be sent: nothing may overtake them. */
  waits(): boolean
  /** Settles once what has to stand above the answer is there. */
  ready(): Promise<unknown>
}

/**
 * The answer a turn is writing, as one Telegram message that grows. It is only a view: the finished text is an ordinary
 * delivery that takes the message over (`replaces`), with its record, its state and its "Send again".
 */
export class LiveReply {
  private messageId?: string
  private text = ''
  private shown = ''
  private work?: Promise<void>
  private timer?: ReturnType<typeof setTimeout>
  private nextAt = 0
  private closing = false
  private off = false
  private written?: string
  constructor(private ports: Ports, private chat: Pick<MessageDestination, 'chatType'>) {}

  /** The text so far. */
  show(text: string): void { this.text = text; this.next() }

  private next(): void {
    if (this.work || this.timer || this.closing || this.off || this.text === this.shown || !this.messageId && this.text.trim().length < FIRST_CHARS) return
    const wait = this.nextAt - Date.now()
    if (wait > 0) {
      // valley-plugin: timeout until the growing answer may change again; cleared when the answer is finished or its turn ends
      this.timer = setTimeout(() => { this.timer = undefined; this.next() }, wait)
      return
    }
    this.work = this.send().finally(() => { this.work = undefined; this.next() })
  }

  private async send(): Promise<void> {
    if (!this.messageId) {
      await this.ports.ready().catch(() => undefined)
      if (this.closing) return
      if (this.ports.waits()) { this.off = true; return }
    }
    const text = this.text, parts = formatChannelParts({ type: 'text', text }, 'telegram'), part = parts[0]
    this.shown = text
    // What no longer fits into one message is sent whole at the end.
    if (parts.length !== 1 || part.type !== 'text') return
    this.nextAt = Date.now() + (this.chat.chatType === 'private' ? PAUSE_MS : GROUP_PAUSE_MS)
    try {
      if (this.messageId) await this.ports.dispatch({ type: 'edit', messageId: this.messageId, text: part.text, ...(part.format ? { format: part.format } : {}) })
      else {
        this.messageId = (await this.ports.dispatch(part))[0]
        this.off = !this.messageId
      }
    } catch (error) {
      // A first message that may have arrived is not sent a second time; the finished answer comes on its own.
      if (!this.messageId && !(error instanceof DeliveryLimited)) this.off = true
      this.nextAt = Date.now() + (error instanceof DeliveryLimited && error.retryAfterMs || FAILED_PAUSE_MS)
      this.shown = ''
    }
  }

  /** The turn's final answer: only a delivery of exactly this text takes the message over. */
  finish(text: string): void { this.written = text }
  async takeFor(text: string): Promise<string | undefined> { return this.written === text ? this.take() : undefined }

  /** Gives the message away and is ready for the next step's text. */
  async take(): Promise<string | undefined> {
    this.closing = true
    clearTimeout(this.timer); this.timer = undefined
    await this.work
    const messageId = this.messageId
    this.messageId = undefined; this.text = this.shown = ''; this.closing = false
    return messageId
  }

  /** The text belongs to a step of the work, which only Valley shows. */
  async drop(): Promise<void> {
    const messageId = await this.take()
    if (messageId) await this.ports.dispatch({ type: 'delete', messageId }).catch(() => undefined)
  }

  /** The turn ended without an answer: what is on the phone stays as it is. */
  stop(): void { this.closing = this.off = true; clearTimeout(this.timer); this.timer = undefined }
}
