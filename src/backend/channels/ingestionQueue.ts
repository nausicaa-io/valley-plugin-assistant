import path from 'path-browserify'
import type { ChannelStore } from '../persistence/channelStore'
import { ASSISTANT_DATA } from '../../identity'
import { runExclusive } from '../fileQueue'
import * as fs from '../filesystem'
import { backendApi, REALM_ROOT } from '../runtime'
import { importAttachmentFile } from '../attachments'
import type { ChannelInboundMessage, ChannelLifecycleEvent, InboundMediaSpec } from './types'
import { channelConversationId } from './conversation'
import { resolveCommand } from '../../commands/registry'

export interface InboundMediaJob {
  id: string
  channelId: string
  message: ChannelInboundMessage
  state: 'PENDING' | 'DOWNLOADING' | 'READY' | 'DISPATCHING' | 'COMPLETE' | 'FAILED'
  attempts: number
  error?: string
  spool: Record<string, string>
  /** An edit or a reaction takes its place in the chat's order like a message; `message` then only names the chat. */
  event?: ChannelLifecycleEvent
  /** On the first part of an album: all its parts, with the caption of each by its message id. */
  parts?: string[]
  captions?: Record<string, string>
  /** On the other parts: the job that carries the whole album. */
  mergedInto?: string
  /** The event of the edit `message.text` comes from. */
  editedBy?: string
  /** What `message.text` was before its edits. */
  earlier?: string[]
  /** On `/stop`: the older jobs of its chat that it ended. A restart does not start them again. */
  stopped?: string[]
}
export interface IngestionDependencies {
  /** Hands the open file to `read`, and closes it when `read` is done. */
  download(channelId: string, media: InboundMediaSpec, signal: AbortSignal, read: (file: { response: Response; fileName: string; mime?: string; maxBytes: number }) => Promise<void>): Promise<void>
  receive(channelId: string, message: ChannelInboundMessage): Promise<void>
  /**
   * An edit or a reaction, after the messages that came before it. What it returns still has to happen (the conversation
   * is busy) and holds up nothing that came after; a stop before that starts the event again.
   */
  event?(channelId: string, event: ChannelLifecycleEvent): Promise<(() => Promise<void>) | void>
  error(channelId: string, error: string): void
  /** Tells the sender their message failed before it reached a conversation, so a rejection is never silent on the channel. */
  failed?(channelId: string, message: ChannelInboundMessage, error: string): Promise<void>
}

/** An album's files come as separate updates: it is complete once no further one arrived for this long. */
const ALBUM_QUIET_MS = 1_500
/** Older than this on arrival, a message waited for Valley and not for the network. */
const LATE_MS = 120_000
const CHATS_AT_ONCE = 4
/** `/stop` waits this long for an older message that is just reaching its conversation. A slower one must not hold up the turn it can stop. */
const HANDING_MS = 3_000

/** What one chat still has to be handled, one after the other: a text never overtakes a voice note that is still loading. */
interface Entry { id: string; albumId?: string; topicId?: string; event?: true }
interface Lane {
  waiting: Entry[]; current?: { entries: Entry[]; task: Promise<void>; abort: AbortController }; readyAt: number; timer?: ReturnType<typeof setTimeout>
  /** How many `/stop` of this chat are being handled. Until then nothing newer starts: they end every message the conversation has. */
  stopping: number
}

/** Why a job ends that `/stop` overtook. */
const STOPPED = new Error('Stopped by the person')
/** `/stop` ends what runs now and what still waits; behind the files of its chat it would come too late. */
const overtakes = (message: ChannelInboundMessage): boolean => {
  const command = message.data ? null : resolveCommand(message.text, { surface: 'telegram' })
  return command?.kind === 'builtin' && command.command.name === 'stop'
}

export class InboundMediaQueue {
  private lanes = new Map<string, Lane>()
  private taken = new Set<string>()
  private active = new Set<{ task: Promise<void>; abort: AbortController }>()
  /** Jobs whose message is with the conversation already, or on its way there. */
  private handed = new Set<string>()
  private closed = false
  constructor(private channels: ChannelStore, private dependencies: IngestionDependencies, private quietMs = ALBUM_QUIET_MS) {}

  // A job lives in its connection's inbound log; its id names the connection first.
  private persist(...jobs: InboundMediaJob[]) { return this.channels.put(jobs[0].channelId, 'media', ...jobs.map(job => ({ ...job, conversationId: channelConversationId(job.channelId, job.message.chatRef, job.message.topicId) }))) }
  private job(id: string) { const channelId = (JSON.parse(id) as string[])[0]; return this.channels.get<InboundMediaJob>(channelId, 'media', id) }

  accept(channelId: string, message: ChannelInboundMessage): Promise<void> { return this.take(channelId, message) }
  acceptEvent(channelId: string, event: ChannelLifecycleEvent): Promise<void> {
    return this.take(channelId, { providerEventId: event.providerEventId, chatRef: event.chatRef, senderId: event.senderId, chatType: event.chatType, text: '' }, event)
  }
  private async take(channelId: string, message: ChannelInboundMessage, event?: ChannelLifecycleEvent): Promise<void> {
    if (this.closed) throw new Error('Channel ingestion is closing')
    if (!message.providerEventId) throw new Error('An inbound event requires a stable provider identity')
    const id = JSON.stringify([channelId, message.providerEventId])
    await runExclusive(`media-accept:${channelId}:${message.chatRef}`, async () => {
      if (await this.channels.get<InboundMediaJob>(channelId, 'media', id)) return
      const receivedAt = message.receivedAt ?? Date.now()
      const job: InboundMediaJob = { id, channelId, message: { ...message, receivedAt, ...(late(receivedAt) ? { late: true } : {}) }, state: 'PENDING', attempts: 0, spool: {}, ...(event ? { event } : {}) }
      await this.persist(job)
      this.queue(job)
    })
  }

  async recover(): Promise<void> {
    for (const channelId of await this.channels.channels()) {
      const jobs = await this.channels.all<InboundMediaJob>(channelId, 'media'), merged = new Map(jobs.flatMap(job => (job.parts ?? []).filter(id => id !== job.id).map(id => [id, job.id] as const)))
      const stopped = new Set(jobs.flatMap(job => job.stopped ?? []))
      for (const job of jobs) {
        if (job.state === 'COMPLETE' || job.state === 'FAILED') continue
        if (stopped.has(job.id)) { await this.end(job); continue }
        const lead = merged.get(job.id)
        if (lead) { job.state = 'COMPLETE'; job.mergedInto = lead; await this.persist(job); continue }
        if (!job.message.late && late(job.message.receivedAt)) { job.message.late = true; await this.persist(job) }
        this.queue(job)
      }
    }
  }

  private queue(job: InboundMediaJob): void {
    if (this.closed || this.taken.has(job.id)) return
    this.taken.add(job.id)
    const key = JSON.stringify([job.channelId, job.message.chatRef])
    let lane = this.lanes.get(key)
    if (!lane) { lane = { waiting: [], readyAt: 0, stopping: 0 }; this.lanes.set(key, lane) }
    if (!job.event && overtakes(job.message)) {
      const held = lane, older = this.halt(job, held)
      held.stopping++
      this.run([job.id], () => { held.stopping--; this.pump() }, () => this.stopOlder(job, older))
      return
    }
    const albumId = job.parts ? undefined : job.message.albumId
    lane.waiting.push({ id: job.id, topicId: job.message.topicId, ...(albumId ? { albumId } : {}), ...(job.event ? { event: true } : {}) })
    if (albumId) lane.readyAt = Date.now() + this.quietMs
    this.pump()
  }

  /**
   * Takes the older messages of a conversation out of its lane, at once: from here on none of them starts. One that is
   * being handed on already is a turn or becomes one, so `/stop` waits for it. Edits and reactions start nothing and stay.
   */
  private halt(stop: InboundMediaJob, lane: Lane): { ids: string[]; handing?: Promise<void> } {
    const older = (entry: Entry) => !entry.event && entry.topicId === stop.message.topicId, { current } = lane
    const waiting = lane.waiting.filter(older).map(entry => entry.id)
    lane.waiting = lane.waiting.filter(entry => !older(entry))
    if (!current || !older(current.entries[0])) return { ids: waiting }
    if (this.handed.has(current.entries[0].id)) return { ids: waiting, handing: current.task }
    current.abort.abort(STOPPED)
    return { ids: [...current.entries.map(entry => entry.id), ...waiting] }
  }
  /** Writes down what `/stop` ended before anybody reads that it did. */
  private async stopOlder(stop: InboundMediaJob, { ids, handing }: { ids: string[]; handing?: Promise<void> }): Promise<void> {
    if (ids.length) {
      stop.stopped = ids; stop.message.stoppedWaiting = true
      await this.persist(stop)
      // One that still loads ends in its own run.
      for (const id of ids) if (![...this.lanes.values()].some(lane => lane.current?.entries.some(entry => entry.id === id))) {
        const job = await this.job(id)
        if (job && job.state !== 'COMPLETE' && job.state !== 'FAILED') await this.end(job)
        this.taken.delete(id)
      }
    }
    if (!handing) return
    let timer: ReturnType<typeof setTimeout> | undefined
    // valley-plugin: timeout of the wait for one hand-over, cleared when it ends first; only while a channel is on (the backend keep-alive holds)
    await Promise.race([handing, new Promise<void>(resolve => { timer = setTimeout(resolve, HANDING_MS) })])
    clearTimeout(timer)
  }
  /** Ends a job that never reaches its conversation. */
  private async end(job: InboundMediaJob): Promise<void> {
    for (const file of Object.values(job.spool)) await fs.rm(file, { force: true }).catch(() => undefined)
    job.spool = {}; job.state = 'COMPLETE'; job.error = undefined
    await this.persist(job)
  }

  async retry(id: string): Promise<void> {
    const job = await runExclusive(`media:${id}`, async () => {
      const job = await this.job(id)
      if (!job || job.state !== 'FAILED') throw new Error('Only a failed media job can be retried')
      job.state = 'PENDING'; job.error = undefined; await this.persist(job)
      return job
    })
    // Its place in the order has passed.
    this.taken.delete(id); this.queue(job)
  }

  private pump(): void {
    if (this.closed) return
    let running = [...this.lanes.values()].filter(lane => lane.current).length
    for (const [key, lane] of [...this.lanes]) {
      if (running >= CHATS_AT_ONCE) return
      if (lane.current || lane.stopping) continue
      const first = lane.waiting[0]
      if (!first) { clearTimeout(lane.timer); this.lanes.delete(key); continue }
      const wait = first.albumId ? lane.readyAt - Date.now() : 0
      clearTimeout(lane.timer)
      if (wait > 0) {
        // valley-plugin: timeout until an album's last file has arrived, cleared by stop(); only while a channel is on (the backend keep-alive holds)
        lane.timer = setTimeout(() => this.pump(), wait)
        continue
      }
      const entries = first.albumId ? lane.waiting.filter(entry => entry.albumId === first.albumId) : [first]
      lane.waiting = lane.waiting.filter(entry => !entries.includes(entry))
      running++
      // The next turn is another chat's.
      this.lanes.delete(key); this.lanes.set(key, lane)
      lane.current = { entries, ...this.run(entries.map(entry => entry.id), () => { lane.current = undefined; this.pump() }) }
    }
  }
  private run(ids: string[], done?: () => void, before?: () => Promise<void>): { task: Promise<void>; abort: AbortController } {
    const abort = new AbortController()
    const task = (async () => { await before?.(); if (ids.length > 1) await this.join(ids); await this.process(ids[0], abort.signal) })()
      .catch(error => this.dependencies.error('', String(error)))
      .finally(() => { for (const id of ids) { this.taken.delete(id); this.handed.delete(id) } this.active.delete(entry); done?.() })
    const entry = { task, abort }
    this.active.add(entry)
    return entry
  }

  /** Makes one message of an album's parts: the files in their order, and every caption. */
  private async join(ids: string[]): Promise<void> {
    const [lead, ...parts] = (await Promise.all(ids.map(id => this.job(id)))).filter((job): job is InboundMediaJob => job?.state === 'PENDING')
    if (!lead || !parts.length) return
    const all = [lead, ...parts]
    lead.parts = all.map(job => job.id)
    lead.captions = Object.fromEntries(all.map(job => [job.message.providerMessageId ?? job.id, job.message.text]))
    lead.message = { ...lead.message, text: captionOf(lead.captions), media: all.flatMap(job => job.message.media ?? []) }
    for (const part of parts) { part.state = 'COMPLETE'; part.mergedInto = lead.id }
    await this.persist(lead, ...parts)
  }

  private async writeSpool(file: string, response: Response, maxBytes: number, signal: AbortSignal): Promise<void> {
    const api = backendApi(), temporary = `${file}.part`
    const expected = Number(response.headers.get('content-length'))
    if (Number.isFinite(expected) && expected > maxBytes) { await response.body?.cancel(); throw new Error('Inbound media exceeds the configured limit') }
    const reader = response.body?.getReader()
    if (!reader) throw new Error('Inbound media has no body')
    await fs.mkdir(path.dirname(file), { recursive: true }, api)
    const location = await fs.storageLocation(temporary, 'write', api)
    let bytes = 0
    try {
      for (;;) {
        signal.throwIfAborted()
        const part = await reader.read()
        if (part.done) break
        if (bytes + part.value.length > maxBytes) throw new Error('Inbound media exceeds the configured limit')
        for (let offset = 0; offset < part.value.length; offset += 65536) {
          signal.throwIfAborted()
          const chunk = part.value.subarray(offset, offset + 65536)
          let binary = ''
          for (let start = 0; start < chunk.length; start += 32768) binary += String.fromCharCode(...chunk.subarray(start, start + 32768))
          await api.storage.writeBytes(location, btoa(binary), bytes > 0)
          bytes += chunk.length
        }
      }
      if (!bytes) throw new Error('Inbound media is empty')
      signal.throwIfAborted()
      await fs.rename(temporary, file, api)
    } catch (error) { await reader.cancel().catch(() => undefined); await fs.rm(temporary, { force: true }, api).catch(() => undefined); throw error }
    finally { reader.releaseLock() }
  }

  private async process(id: string, signal: AbortSignal): Promise<void> {
    await runExclusive(`media:${id}`, async () => {
      const job = await this.job(id)
      if (!job || job.state === 'COMPLETE' || job.state === 'FAILED') return
      try {
        signal.throwIfAborted(); job.attempts++
        if (job.event) {
          const rest = await this.dependencies.event?.(job.channelId, job.event), done = () => { job.state = 'COMPLETE'; return this.persist(job) }
          if (rest) void rest().then(done).catch(() => undefined)
          else await done()
          return
        }
        job.state = 'DOWNLOADING'; await this.persist(job)
        const ready = job.message.attachments ?? []
        for (const [index, spool] of Object.entries(job.spool)) if (Number(index) < ready.length) { await fs.rm(spool, { force: true }); delete job.spool[index] }
        for (let index = ready.length; index < (job.message.media?.length ?? 0); index++) {
          const media = job.message.media![index]
          signal.throwIfAborted()
          let fileName = media.fileName, mime = media.mime
          let spool = job.spool[index]
          const complete = spool ? await backendApi().storage.stat(await fs.storageLocation(spool, 'read')) : null
          if (!complete) {
            await this.dependencies.download(job.channelId, media, signal, async downloaded => {
              signal.throwIfAborted(); fileName = downloaded.fileName; mime = downloaded.mime ?? mime
              const suffix = path.extname(fileName).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 12) || '.bin'
              spool ||= `${REALM_ROOT}/${ASSISTANT_DATA}/cache/uploads/inbound-${crypto.randomUUID()}${suffix}`
              job.spool[index] = spool; media.fileName = fileName; media.mime = mime
              await this.persist(job)
              await this.writeSpool(spool, downloaded.response, downloaded.maxBytes, signal)
            })
          }
          signal.throwIfAborted()
          const exported = await backendApi().storage.exportFile(await fs.storageLocation(spool, 'read'))
          let attachment
          try { attachment = await importAttachmentFile({ fileHandle: exported.handle, fileName, mime, kind: media.kind, chatId: channelConversationId(job.channelId, job.message.chatRef, job.message.topicId) }) }
          finally { await backendApi().files.release([exported.handle]) }

          ready.push({ ...attachment, metadata: { ...media.metadata, interpretation: media.metadata.media === 'sticker' || media.metadata.media === 'animation' ? 'pending' : media.metadata.interpretation } })
          job.message.attachments = ready; await this.persist(job)
          await fs.rm(job.spool[index], { force: true }); delete job.spool[index]; await this.persist(job)
        }
        signal.throwIfAborted(); job.state = 'READY'; await this.persist(job)
        job.state = 'DISPATCHING'; await this.persist(job)
        // The last moment to end it: nothing lies between this check and the hand-over.
        signal.throwIfAborted(); this.handed.add(job.id)
        await this.dependencies.receive(job.channelId, job.message)
        job.state = 'COMPLETE'; job.error = undefined; await this.persist(job)
      } catch (error) {
        if (signal.reason === STOPPED) return this.end(job)
        job.state = signal.aborted ? 'PENDING' : 'FAILED'; job.error = signal.aborted ? undefined : error instanceof Error ? error.message : String(error)
        await this.persist(job)
        if (!signal.aborted) {
          this.dependencies.error(job.channelId, job.error!)
          if (!job.event) void this.dependencies.failed?.(job.channelId, job.message, job.error!).catch(() => undefined)
        }
      }
    })
  }

  async stop(): Promise<void> {
    this.closed = true
    for (const lane of this.lanes.values()) clearTimeout(lane.timer)
    this.lanes.clear()
    for (const active of this.active) active.abort.abort()
    await Promise.allSettled([...this.active].map(value => value.task))
  }
}

const late = (receivedAt?: number): boolean => receivedAt !== undefined && Date.now() - receivedAt > LATE_MS
/** An album's text: the captions of its files, in their order. */
export const captionOf = (captions: Record<string, string>): string => Object.values(captions).filter(Boolean).join('\n')
