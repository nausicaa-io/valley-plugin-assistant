import type { DeliveryReceipt, DeliveryState, MessageContent, MessageDestination } from '../../contracts/channel'
import type { ChannelStore } from '../persistence/channelStore'
import type { ApprovalEnd, ApprovalMark } from '../../delivery'
import { runExclusive } from '../fileQueue'
import { DeliveryLimited, DeliveryRejected, FormattingRejected, neverLeft, refusedByValley, withoutFormatting } from './outcome'

export { DeliveryRejected } from './outcome'

export interface OutboundDelivery extends DeliveryReceipt {
  destination: MessageDestination
  content: MessageContent
  requestContent?: MessageContent
  triggeringCallId?: string
  createdAt?: number
  /** When a person last chose "Send again": from then on it waits anew. */
  resentAt?: number
  hold?: false
  replaces?: string
  approval?: ApprovalMark
  parts?: Array<DeliveryReceipt & { content: MessageContent }>
}
/**
 * `hold: false` is for a message that only counts now, such as an approval's buttons: it goes out at once or not at all, and nobody can send it again.
 * `replaces` is the streamed message this text finishes: its first part becomes that message instead of a new one.
 */
export interface DeliveryInput { id: string; destination: MessageDestination; content: MessageContent; requestContent?: MessageContent; triggeringCallId?: string; hold?: false; replaces?: string; approval?: ApprovalMark }
type Dispatch = (content: MessageContent) => Promise<string[]>
/** What a person allows to be sent again: a message that was refused, or also one that may have arrived. */
export type Resend = 'refused' | 'unknown'

const DONE: ReadonlySet<DeliveryState> = new Set(['ACCEPTED', 'DELIVERED', 'READ'])
const HELD: ReadonlySet<DeliveryState> = new Set(['PENDING', 'WAITING', 'LIMITED'])
export const arrived = (receipt: Pick<DeliveryReceipt, 'state'> | null | undefined): boolean => Boolean(receipt && DONE.has(receipt.state))
/** Kept by Valley and sent by itself later: nobody has to do anything, and nothing may send it a second time. */
export const held = (receipt: Pick<DeliveryReceipt, 'state'> | null | undefined): boolean => receipt?.state === 'WAITING' || receipt?.state === 'LIMITED'

const OFFLINE_MS = [5_000, 60_000] as const, LIMIT_MS = [30_000, 600_000] as const
const backoff = ([first, most]: readonly [number, number], attempts: number): number => Math.min(first * 2 ** attempts, most)

/** The messages of one chat that wait: the first is tried when `dueAt` comes, the others follow it. */
interface Lane { channelId: string; ids: string[]; state: DeliveryState; dueAt: number; attempts: number; timer?: ReturnType<typeof setTimeout> }
type ProviderState = 'DELIVERED' | 'READ' | 'FAILED'
/** `early`: what WhatsApp said of a message whose id no record has yet; it can come before the answer to the request that sent it. */
interface Shared { owner: DeliveryQueue; lanes: Map<string, Lane>; changed: Set<(delivery: OutboundDelivery) => void>; arrived: Set<(delivery: OutboundDelivery) => void>; early: Map<string, { state: ProviderState; error?: string }> }
const STRENGTH: Record<ProviderState, number> = { FAILED: 0, DELIVERED: 1, READ: 2 }, EARLY_KEPT = 200
const earlyKey = (channelId: string, providerMessageId: string): string => JSON.stringify([channelId, providerMessageId])
// Every operation has a queue of its own access; what waits outlives the operation, so it is shared and belongs to the first queue, the backend's.
const waiting = new WeakMap<object, Shared>()

/** Deliveries go through a Telegram or WhatsApp connection; its records are kept in that connection's log. */
export function channelOf(destination: MessageDestination): string {
  if (!destination.channelId) throw new DeliveryRejected('This conversation has no channel connection')
  return destination.channelId
}
const laneOf = (destination: MessageDestination): string => `delivery-lane:${JSON.stringify([channelOf(destination), destination.chatRef ?? '', destination.topicId ?? ''])}`

export class DeliveryQueue {
  private shared: Shared
  /** `open` prepares a waiting message for its next try: the same checks as the first one, with the backend's own access. */
  constructor(private channels: ChannelStore, private open?: (delivery: OutboundDelivery) => Promise<Dispatch>) {
    const known = waiting.get(channels.cache)
    this.shared = known ?? { owner: this, lanes: new Map(), changed: new Set(), arrived: new Set(), early: new Map() }
    if (!known) waiting.set(channels.cache, this.shared)
  }

  /** Every saved change of a delivery. */
  onChange(listener: (delivery: OutboundDelivery) => void): () => void { this.shared.changed.add(listener); return () => { this.shared.changed.delete(listener) } }
  /** A message that had to wait and has now arrived. */
  onArrived(listener: (delivery: OutboundDelivery) => void): () => void { this.shared.arrived.add(listener); return () => { this.shared.arrived.delete(listener) } }

  /**
   * After a start: a send cut short has no provider receipt, so its outcome is unknown and it is never sent by itself.
   * One that never left is sent now, in the order the messages were written.
   */
  async recover(): Promise<void> {
    const kept: OutboundDelivery[] = []
    for (const channelId of await this.channels.channels()) for (const delivery of await this.channels.all<OutboundDelivery>(channelId, 'delivery')) {
      if (HELD.has(delivery.state) && delivery.parts) {
        if (delivery.hold === false) await this.giveUp(delivery, 'The app stopped before this message was sent')
        else kept.push(delivery)
        continue
      }
      if (delivery.state !== 'DISPATCHING') continue
      delivery.state = 'UNKNOWN'; delivery.error = 'The app stopped before a provider receipt was saved. Do not retry automatically.'
      for (const part of delivery.parts ?? []) if (part.state === 'DISPATCHING') { part.state = 'UNKNOWN'; part.error = delivery.error }
      await this.persist(delivery)
    }
    for (const delivery of kept.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))) this.keep(delivery, Math.max(Date.now(), delivery.state === 'LIMITED' ? delivery.dueAt ?? 0 : 0))
  }

  /** The connection works again: what waits for the network is tried now, not at the end of its pause. */
  connected(channelId: string): void {
    for (const [key, lane] of this.shared.lanes) if (lane.channelId === channelId && lane.state === 'WAITING') { lane.attempts = 0; this.schedule(key, lane, Date.now()) }
  }

  /** Stops the timers; what waits stays in the log for the next start. */
  close(): void {
    for (const lane of this.shared.lanes.values()) clearTimeout(lane.timer)
    this.shared.lanes.clear()
    waiting.delete(this.channels.cache)
  }

  /** Whether messages of this chat are waiting to be sent. */
  waits(destination: MessageDestination): boolean { return this.shared.lanes.has(laneOf(destination)) }

  get(channelId: string, id: string): Promise<OutboundDelivery | null> { return this.channels.get<OutboundDelivery>(channelId, 'delivery', id) }

  private async persist(delivery: OutboundDelivery): Promise<void> {
    await this.channels.put(channelOf(delivery.destination), 'delivery', { ...delivery, conversationId: delivery.destination.conversationId })
    for (const listener of this.shared.changed) listener(delivery)
  }

  /** Ends a message of which nothing more was sent: its next part is the one that failed. */
  private async giveUp(delivery: OutboundDelivery, reason: string): Promise<void> {
    delivery.state = 'FAILED'; delivery.error = reason; delivery.dueAt = undefined
    const part = delivery.parts?.find(value => !DONE.has(value.state))
    if (part) { part.state = 'FAILED'; part.error = reason }
    await this.persist(delivery)
  }

  async send(input: DeliveryInput, dispatch: () => Promise<string[]>): Promise<OutboundDelivery> {
    return this.sendParts(input, [input.content], () => dispatch())
  }

  /** Records a message that was refused before it reached the provider, so its reason is not lost. */
  async refuse(input: DeliveryInput, reason: string): Promise<void> {
    await runExclusive(`delivery:${input.id}`, async () => {
      if (await this.get(channelOf(input.destination), input.id)) return
      await this.persist({ ...input, state: 'FAILED', error: reason, createdAt: Date.now(), providerMessageIds: [] })
    })
  }

  /** Writes on an approval's message how the approval ended; the first end stays. */
  async approvalEnded(channelId: string, id: string, end: ApprovalEnd): Promise<void> {
    await runExclusive(`delivery:${id}`, async () => {
      const delivery = await this.get(channelId, id)
      if (delivery?.approval && !delivery.approval.end) await this.persist({ ...delivery, approval: { end } })
    })
  }

  /** Sends one message, one after the other within its chat. `again` is a person's decision to repeat one that did not arrive. */
  async sendParts(input: DeliveryInput, contents: MessageContent[], dispatch: Dispatch, again?: Resend): Promise<OutboundDelivery> {
    const key = laneOf(input.destination)
    return runExclusive(key, () => runExclusive(`delivery:${input.id}`, async () => {
      const existing = await this.get(channelOf(input.destination), input.id), lane = this.shared.lanes.get(key)
      if (existing) {
        if (JSON.stringify(existing.destination) !== JSON.stringify(input.destination) || JSON.stringify(existing.content) !== JSON.stringify(input.content)) throw new Error('Delivery identity conflicts with an existing message')
        if (lane?.ids.includes(input.id) || !resumable(existing, again)) return existing
      }
      const delivery: OutboundDelivery = existing?.parts ? existing : { ...input, state: 'PENDING', createdAt: Date.now(), providerMessageIds: [], parts: contents.map((content, index) => ({ id: `${input.id}:${index}`, content, state: 'PENDING', providerMessageIds: [] })) }
      delivery.error = undefined
      if (existing && again) delivery.resentAt = Date.now()
      if (lane) {
        if (delivery.hold === false) { await this.giveUp(delivery, 'Earlier messages of this chat are still waiting to be sent'); return delivery }
        delivery.state = lane.state; delivery.dueAt = lane.dueAt
        await this.persist(delivery)
        lane.ids.push(delivery.id)
        return delivery
      }
      await this.persist(delivery)
      await this.transmit(delivery, dispatch)
      if (held(delivery)) this.keep(delivery, delivery.dueAt!)
      return delivery
    }))
  }

  private async transmit(delivery: OutboundDelivery, dispatch: Dispatch, attempts = 0): Promise<void> {
    delivery.dueAt = undefined
    for (const part of delivery.parts ?? []) {
      if (DONE.has(part.state)) continue
      for (;;) {
        part.state = delivery.state = 'DISPATCHING'; part.error = delivery.error = undefined
        await this.persist(delivery)
        try { part.providerMessageIds = await dispatch(part.content); part.state = 'ACCEPTED' }
        catch (error) {
          const plain = error instanceof FormattingRejected && (part.content as { format?: string }).format !== 'plain' ? withoutFormatting(part.content) : part.content
          if (plain !== part.content) { part.content = plain; continue }
          if (delivery.hold === false && (error instanceof DeliveryLimited || neverLeft(error))) { part.state = 'FAILED'; part.error = String(error) }
          else if (error instanceof DeliveryLimited) { part.state = 'LIMITED'; delivery.dueAt = Date.now() + (error.retryAfterMs ?? backoff(LIMIT_MS, attempts)) }
          else if (neverLeft(error)) { part.state = 'WAITING'; delivery.dueAt = Date.now() + backoff(OFFLINE_MS, attempts) }
          else { part.state = error instanceof DeliveryRejected || refusedByValley(error) ? 'FAILED' : 'UNKNOWN'; part.error = String(error) }
        }
        break
      }
      delivery.providerMessageIds = (delivery.parts ?? []).flatMap(part => part.providerMessageIds)
      delivery.state = part.state; delivery.error = part.error
      if (!DONE.has(part.state)) break
      // Between two parts the message counts as not finished: a stop here sends the rest later and nothing twice.
      if (part !== delivery.parts!.at(-1)) delivery.state = 'PENDING'
      await this.persist(delivery)
      const channelId = channelOf(delivery.destination)
      for (const id of part.providerMessageIds) {
        const early = this.shared.early.get(earlyKey(channelId, id))
        // It waits for this message to be done.
        if (early) void this.providerReceipt(channelId, id, early.state, early.error).catch(() => undefined)
      }
    }
    if (delivery.parts?.every(part => DONE.has(part.state))) delivery.state = 'ACCEPTED'
    await this.persist(delivery)
  }

  private keep(delivery: OutboundDelivery, dueAt: number): void {
    const key = laneOf(delivery.destination), lane = this.shared.lanes.get(key)
    if (lane) { if (!lane.ids.includes(delivery.id)) lane.ids.push(delivery.id); return }
    const added: Lane = { channelId: channelOf(delivery.destination), ids: [delivery.id], state: delivery.state === 'LIMITED' ? 'LIMITED' : 'WAITING', dueAt, attempts: 1 }
    this.shared.lanes.set(key, added)
    this.schedule(key, added, dueAt)
  }
  private schedule(key: string, lane: Lane, dueAt: number): void {
    clearTimeout(lane.timer)
    lane.dueAt = dueAt
    // valley-plugin: timeout until a waiting message is tried again; only while a channel is on (the backend keep-alive holds), cleared by close()
    lane.timer = setTimeout(() => { void this.shared.owner.drain(key).catch(() => { if (this.shared.lanes.get(key) === lane) this.schedule(key, lane, Date.now() + backoff(OFFLINE_MS, lane.attempts++)) }) }, Math.min(Math.max(0, dueAt - Date.now()), 2 ** 31 - 1))
  }

  /** Tries what waits in one chat, in order, until one has to wait again. */
  private drain(key: string): Promise<void> {
    return runExclusive(key, async () => {
      const lane = this.shared.lanes.get(key)
      while (lane && lane.ids.length && this.shared.lanes.get(key) === lane) {
        const delivery = await runExclusive(`delivery:${lane.ids[0]}`, async () => {
          const delivery = await this.get(lane.channelId, lane.ids[0])
          // Gone with its conversation, or settled meanwhile.
          if (!delivery || !HELD.has(delivery.state)) return null
          let dispatch: Dispatch
          try { if (!this.open) throw new DeliveryRejected('This message cannot be sent again'); dispatch = await this.open(delivery) }
          catch (error) {
            // Nothing was sent by these checks, whatever went wrong in them.
            await this.giveUp(delivery, String(error))
            return delivery
          }
          await this.transmit(delivery, dispatch, lane.attempts)
          return delivery
        })
        if (this.shared.lanes.get(key) !== lane) return
        if (held(delivery)) { lane.state = delivery!.state; lane.attempts++; this.schedule(key, lane, delivery!.dueAt!); return }
        lane.ids.shift(); lane.attempts = 0
        if (arrived(delivery)) for (const listener of this.shared.arrived) listener(delivery!)
      }
      if (lane && this.shared.lanes.get(key) === lane) { clearTimeout(lane.timer); this.shared.lanes.delete(key) }
    })
  }

  /** What the provider says became of a message. One no record knows yet is kept in memory: its request may still wait for its answer. */
  async providerReceipt(channelId: string, providerMessageId: string, state: ProviderState, error?: string): Promise<void> {
    const { early } = this.shared, key = earlyKey(channelId, providerMessageId), known = early.get(key)
    // Kept before the records are read, so a record written meanwhile finds it.
    if (!known || STRENGTH[state] >= STRENGTH[known.state]) early.set(key, { state, error })
    if (early.size > EARLY_KEPT) early.delete(early.keys().next().value!)
    for (const delivery of await this.channels.all<OutboundDelivery>(channelId, 'delivery')) {
      if (!delivery.providerMessageIds.includes(providerMessageId)) continue
      early.delete(key)
      await runExclusive(`delivery:${delivery.id}`, async () => {
        const current = await this.get(channelId, delivery.id)
        if (!current) return
        const part = current.parts?.find(value => value.providerMessageIds.includes(providerMessageId))
        if (part && part.state !== 'READ' && !(part.state === 'DELIVERED' && state === 'FAILED')) { part.state = state; part.error = error }
        if (current.parts?.every(value => value.state === 'READ')) { current.state = 'READ'; current.error = undefined }
        else if (current.parts?.every(value => ['DELIVERED', 'READ'].includes(value.state))) { current.state = 'DELIVERED'; current.error = undefined }
        else if (current.parts?.some(value => value.state === 'FAILED')) { current.state = 'FAILED'; current.error = current.parts.find(value => value.state === 'FAILED')?.error }
        await this.persist(current)
      })
    }
  }
}

/** Whether a known message may be sent on: what is left of one that never went out whole, or one a person repeats. */
function resumable(delivery: OutboundDelivery, again?: Resend): boolean {
  if (delivery.hold === false) return false
  if (!delivery.parts) return delivery.state === 'FAILED' && again !== undefined
  const states = delivery.parts.map(part => part.state)
  if (states.includes('DISPATCHING') || states.includes('UNKNOWN') && again !== 'unknown') return false
  if (states.includes('FAILED') || states.includes('UNKNOWN')) return again !== undefined
  return states.some(state => HELD.has(state))
}
