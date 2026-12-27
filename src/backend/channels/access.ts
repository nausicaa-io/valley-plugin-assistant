import type { ChannelAccessInfo, RefusedSender } from '../../types'
import { t } from '../runtime'
import { PairingCodes, pairingCode } from './pairing'
import type { ChannelInboundMessage } from './types'

const MAX_REFUSED = 20

interface AccessPorts {
  /** Adds the ids to the connection's allow-list. */
  allow(channelId: string, ids: string[]): Promise<void>
  /** Answers in the chat the message came from. */
  reply(channelId: string, message: ChannelInboundMessage, text: string): Promise<void>
  changed(channelId: string): void
}

/** A name somebody gave themself, for one line of Settings: no control or direction characters, at most 64 characters. */
const plainName = (value: string | undefined): string => [...(value ?? '').replace(/\p{Cf}/gu, '').replace(/[\p{C}\p{Z}]+/gu, ' ').trim()].slice(0, 64).join('')

/**
 * How somebody gets onto a connection's allow-list without hunting for ids: they send the code Settings shows (`/pair`),
 * or Settings allows them from "Tried to write". `acceptsSender` stays the only gate; this one adds to its list.
 *
 * Whoever may chat may not approve: nothing here reads or changes who may approve in Valley's Guards settings, and no text
 * it sends says so. The list of people who tried to write is kept in memory only and never holds what they wrote.
 */
export class ChannelAccess {
  readonly codes = new PairingCodes()
  private people = new Map<string, Map<string, RefusedSender>>()
  private shared = new Map<string, Map<string, NonNullable<ChannelAccessInfo['shared']>[number]>>()
  /** Why the last pairing of a connection came to nothing, for Settings. */
  private problems = new Map<string, string>()
  constructor(private ports: AccessPorts) {}

  /**
   * Looks at a message before any conversation does. `accepted` is what the gate said. True when it ends here: every message
   * of a sender who is not allowed, and every `/pair`, so that no code reaches a model.
   */
  async message(channelId: string, message: ChannelInboundMessage, accepted: boolean): Promise<boolean> {
    const given = message.data ? null : pairingCode(message.text)
    if (given === null) { if (!accepted) this.note(channelId, message); return !accepted }
    try {
      if (accepted) { await this.ports.reply(channelId, message, t('assistant.access.alreadyPaired')); return true }
      const code = message.senderId ? this.codes.take(channelId, given) : undefined
      // A wrong code gets no answer: it would tell a stranger that somebody listens here.
      if (!code) { this.note(channelId, message); return true }
      try { await this.allow(channelId, message.senderId!, message.chatRef) }
      catch (error) { this.codes.restore(channelId, code); throw error }
      await this.ports.reply(channelId, message, t('assistant.access.paired'))
    } catch (error) { this.problems.set(channelId, error instanceof Error ? error.message : String(error)); this.ports.changed(channelId) }
    return true
  }

  /** A new code for Settings; the one before it ends. */
  pair(channelId: string): void { this.problems.delete(channelId); this.codes.create(channelId) }

  /** What Settings shows. Never handed to a model: the names are what strangers call themselves. */
  info(channelId: string): ChannelAccessInfo {
    const problem = this.problems.get(channelId), shared = structuredClone([...this.shared.get(channelId)?.values() ?? []].reverse())
    return { pairing: this.codes.current(channelId) ?? null, refused: structuredClone([...this.people.get(channelId)?.values() ?? []].reverse()), ...(shared.length ? { shared } : {}), ...(problem ? { problem } : {}) }
  }

  /** Allows a person in the chat they wrote in: a private chat has the person's own id, a group needs both. */
  async allow(channelId: string, senderId: string, chatRef: string): Promise<void> {
    await this.ports.allow(channelId, [...new Set([chatRef, senderId])])
    this.people.get(channelId)?.delete(`${chatRef}:${senderId}`)
    this.problems.delete(channelId)
    this.ports.changed(channelId)
  }

  forget(channelId: string): void { this.codes.drop(channelId); this.people.delete(channelId); this.shared.delete(channelId); this.problems.delete(channelId) }

  private note(channelId: string, message: ChannelInboundMessage): void {
    if (message.data) return
    if (message.sharedSender) return this.noteShared(channelId, message)
    if (!message.senderId) return
    const people = this.people.get(channelId) ?? new Map<string, RefusedSender>(), key = `${message.chatRef}:${message.senderId}`, known = people.get(key)
    this.people.set(channelId, people)
    people.delete(key)
    people.set(key, { senderId: message.senderId, chatRef: message.chatRef, ...(message.chatType ? { chatType: message.chatType } : {}), name: plainName(message.from) || known?.name || message.senderId, count: (known?.count ?? 0) + 1, lastAt: Date.now() })
    if (people.size > MAX_REFUSED) people.delete(people.keys().next().value!)
    if (!known) this.ports.changed(channelId)
  }
  private noteShared(channelId: string, message: ChannelInboundMessage): void {
    const names = this.shared.get(channelId) ?? new Map(), name = plainName(message.from) || message.chatRef, key = JSON.stringify([message.chatRef, name]), known = names.get(key)
    this.shared.set(channelId, names)
    names.delete(key)
    names.set(key, { chatRef: message.chatRef, name, count: (known?.count ?? 0) + 1 })
    if (names.size > MAX_REFUSED) names.delete(names.keys().next().value!)
    if (!known) this.ports.changed(channelId)
  }
}
