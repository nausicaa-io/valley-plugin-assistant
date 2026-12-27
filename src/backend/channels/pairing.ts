/** A code is short enough to type on a phone and gone before it can be guessed: 40 bits, ten minutes, one use, five tries. */
export const PAIRING = { length: 8, ttlMs: 10 * 60 * 1000, tries: 5 } as const
/** 32 characters that no one confuses: without 0, O, 1 and I. */
const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'

export interface PairingCode { code: string; expiresAt: number }

/** What follows `/pair` in a message (`/pair@<bot>` in a group), as a code is compared; null for any other message. */
export function pairingCode(text: string): string | null {
  const match = /^\/pair(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text.trim())
  return match ? (match[1] ?? '').replace(/[\s-]/g, '').toUpperCase().slice(0, 64) : null
}

/**
 * The codes Settings shows, one per connection. They live in memory only: nothing a model, a tool or another program can
 * read holds one, and they end with the backend.
 */
export class PairingCodes {
  private codes = new Map<string, PairingCode & { tries: number }>()

  create(channelId: string): PairingCode {
    const code = [...crypto.getRandomValues(new Uint8Array(PAIRING.length))].map(byte => ALPHABET[byte % ALPHABET.length]).join('')
    const entry = { code, expiresAt: Date.now() + PAIRING.ttlMs, tries: 0 }
    this.codes.set(channelId, entry)
    return { code, expiresAt: entry.expiresAt }
  }
  current(channelId: string): PairingCode | undefined {
    const entry = this.codes.get(channelId)
    if (!entry) return undefined
    if (entry.expiresAt <= Date.now()) { this.codes.delete(channelId); return undefined }
    return { code: entry.code, expiresAt: entry.expiresAt }
  }
  /** Uses the code up when `given` is it; a wrong one counts against it. */
  take(channelId: string, given: string): PairingCode | undefined {
    const current = this.current(channelId), entry = this.codes.get(channelId)
    if (!current || !entry) return undefined
    if (given !== entry.code) { if (++entry.tries >= PAIRING.tries) this.codes.delete(channelId); return undefined }
    this.codes.delete(channelId)
    return current
  }
  /** Gives a code back whose person could not be saved, unless Settings shows a newer one. */
  restore(channelId: string, code: PairingCode): void { if (!this.codes.has(channelId)) this.codes.set(channelId, { ...code, tries: 0 }) }
  drop(channelId: string): void { this.codes.delete(channelId) }
}
