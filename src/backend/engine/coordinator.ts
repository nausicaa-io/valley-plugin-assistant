import type { PluginBackendOperationContext } from '@valley/plugin-sdk'
type OwnerApi = PluginBackendOperationContext['api']
import type { AiChatThread, AiMessage } from '../../types'
import type { ContextAnchor, ContextUsage } from '../../contracts/context'
import type { QueuedTurn, RetryNotice, SessionEvent, SessionSnapshot, SessionState, TurnSubmission } from '../../contracts/execution'
import { CHAT_SETTING_KEYS, chatFileOf, threadOf, type ChatEvent, type ChatFile, type ChatRun, type ChatStore } from '../persistence/chatStore'
import { assertTransition } from './stateMachine'
import { transportValue } from '../transport'
import { markChatStopping } from '../processScopes'
import type { TurnAdmission } from './responsiveness'
import { failureReply } from './replyShape'

export interface RunControls {
  api?: OwnerApi
  signal: AbortSignal
  shouldSteer(): boolean
  state(state: SessionState, tool?: string): Promise<void>
  message(message: AiMessage): Promise<void>
  stream(text: string): Promise<void>
  /** Shows (or with `undefined` clears) the retry row of a model request waiting to be tried again; never saved. */
  retry?(notice: RetryNotice | undefined): Promise<void>
  /** Publishes and saves the context usage; `anchor` is the provider report later requests are metered from. */
  context(usage: ContextUsage, anchor?: ContextAnchor): Promise<void>
  update(change: (thread: AiChatThread) => void): Promise<void>
}
type EventBody = ChatEvent extends infer E ? E extends ChatEvent ? Omit<E, 'at'> : never : never
/** Record events committed together with a change of the conversation. */
export type CommitEvents = EventBody[]
const turnEvent = (turn: QueuedTurn | TurnSubmission, state: 'PENDING' | 'ACTIVE' | 'COMPLETED' | 'REMOVED'): EventBody => { const { thread: _thread, ...value } = turn as TurnSubmission; return { type: 'turn', record: { turn: structuredClone(value), state } } }
const runOf = (session: SessionSnapshot): ChatRun => ({ revision: session.revision, state: session.state, runId: session.runId, queue: session.queue, currentTurn: session.currentTurn, paused: session.paused, error: session.error, ...(session.thread?.question ? { question: session.thread.question } : {}) })

/** What of a saved chat changes past the engine: a new title or a deleted project always, its settings (the model picker) with a newer revision. */
const SAVED_ELSEWHERE = ['projectId', 'title', 'titleOrigin', 'titleRevision'] as const
const SAVED_SETTINGS = [...CHAT_SETTING_KEYS, 'configurationHash', 'configurationRevision'] as const
/**
 * Takes over what was saved while `thread` was loaded: an older copy is refused when it is saved, or brings back what is gone.
 * Settings `/model` or `/effort` changed in the thread stay: only `saveChat` saves them, at the end of their turn, and raises the revision.
 */
export function takeSaved(thread: AiChatThread, saved: Partial<ChatFile> | AiChatThread | null): void {
  if (!saved) return
  const newer = (saved.configurationRevision ?? 0) > (thread.configurationRevision ?? 0)
  for (const key of newer ? [...SAVED_ELSEWHERE, ...SAVED_SETTINGS] : SAVED_ELSEWHERE) Object.assign(thread, { [key]: structuredClone(saved[key]) })
}

export interface CoordinatorPorts {
  run(session: SessionSnapshot, turn: QueuedTurn | undefined, controls: RunControls): Promise<void>
  project(session: SessionSnapshot, restoring?: boolean, api?: OwnerApi): Promise<void>
  publish(session: SessionSnapshot, event: SessionEvent, api?: OwnerApi): void
}

class StalledSave extends Error {}

/** These tools only read the command catalog, so a stopped turn that ran nothing else still changed nothing. A stored
 *  tool result names its tool only through the call it answers, so `thread` resolves it by toolCallId. */
const catalogTools = new Set(['command_list', 'command_describe'])
const settledStates = ['IDLE', 'AWAITING_QUESTION', 'AWAITING_APPROVAL', 'FAILED', 'INTERRUPTED']
const retainedConversations = 4
const withoutMessages = (session: SessionSnapshot): SessionSnapshot => { const value = { ...session }; delete value.thread; return structuredClone(value) }
type EffectMessage = Pick<AiMessage, 'role' | 'name' | 'toolCalls' | 'toolCallId'>
export const touchesEffects = (message: EffectMessage, thread: readonly EffectMessage[] = []): boolean => {
  if (message.role !== 'tool') return Boolean(message.toolCalls?.some(call => !catalogTools.has(call.name)))
  const name = message.name ?? thread.flatMap(item => item.toolCalls ?? []).find(call => call.id === message.toolCallId)?.name
  return !catalogTools.has(name ?? '')
}

function notApplied(reason: unknown): Error {
  const message = reason instanceof Error ? reason.message : 'Execution cancelled'
  return Object.assign(new Error(message, { cause: reason }), { name: 'AbortError', committed: false, outcome: 'not-applied', retryable: false })
}

export class SessionCoordinator {
  private turnResults = new Map<string, { snapshot: SessionSnapshot; error?: unknown; untouched?: boolean }>()
  private changed = new Set<() => void>()
  private notify(): void { for (const notify of this.changed) notify() }
  private turnOwners = new Map<string, OwnerApi>()
  private continuationOwners = new Map<string, OwnerApi>()
  private scoped(api?: OwnerApi): ChatStore { return this.store.as(api) }
  private sessions = new Map<string, SessionSnapshot>()
  private active = new Map<string, { controller: AbortController; steer: boolean; occupied: boolean; completed: boolean; task: Promise<void>; api?: OwnerApi }>()
  private capacityWaiters: Array<{ id: string; resume(): void }> = []
  private writes = new Map<string, Promise<unknown>>()
  // Only the ids: a second in-memory copy of every conversation outgrew the backend's memory.
  private committed = new Set<string>()
  // Settled conversations known without their messages; their chat folder keeps them until the conversation is used.
  private unloaded = new Set<string>()
  // Conversations holding their messages, least recently used first; beyond the newest few (Telegram and WhatsApp ones included), a settled one goes back to its folder.
  private loaded = new Set<string>()
  private closing = false
  private rejectedAdmissions = new Set<string>()

  constructor(private store: ChatStore, private ports: CoordinatorPorts, private concurrency = 4, private saveTimeoutMs = 10000) {
    if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('Invalid conversation concurrency')
  }

  /** Recovers the conversations whose last saved run was not settled; every other one is read when it is first used. */
  async restore(): Promise<void> {
    for (const id of await this.store.running()) {
      const session = await this.stored(id)
      if (!session) { await this.store.clearRunning(id); continue }
      await this.hydrate(session)
      await this.restoreOne(session)
    }
  }

  /** The session of a saved conversation, built from its run and history; null when the chat does not exist. */
  private async stored(id: string, api?: OwnerApi): Promise<SessionSnapshot | null> {
    const store = this.scoped(api)
    const meta = await store.meta(id)
    if (!meta) return null
    const [run, log] = await Promise.all([store.run(id), store.log(id)])
    const session: SessionSnapshot = { conversationId: id, revision: run?.revision ?? 0, state: run?.state ?? 'IDLE', runId: run?.runId ?? null, streamingText: '', queue: run?.queue ?? [], ...(run?.currentTurn ? { currentTurn: run.currentTurn } : {}), paused: run?.paused ?? false, error: run?.error ?? null, context: log.context }
    const existing = this.sessions.get(id)
    if (existing) return existing
    this.sessions.set(id, session); this.unloaded.add(id); this.committed.add(id)
    return session
  }
  private async known(id: string, api?: OwnerApi): Promise<SessionSnapshot | null> { return this.sessions.get(id) ?? this.stored(id, api) }

  private async restoreOne(session: SessionSnapshot): Promise<void> {
    for (const turn of [...session.queue]) if (turn.admissionPending) await this.rejectAdmission(turn, new Error('Message admission was interrupted before dispatch. Submit a new instruction.'))
    const held = session.queue.filter(turn => turn.admissionPending === false)
    for (const turn of held) turn.editing = true
    const recovering = !settledStates.includes(session.state)
    if (recovering) {
      session.state = 'INTERRUPTED'; session.paused = true
      session.error = 'Execution was interrupted. Review pending work and choose Continue.'
    }
    if (recovering || held.length) await this.commit(session, 'recovered', {}, held.map(turn => turnEvent(turn, 'PENDING')))
    // The conversation is projected once more (a channel reply may have missed its delivery), then a settled one keeps only its state.
    await this.ports.project(session, true)
    if (session.thread && !recovering && !session.queue.length) { delete session.thread; this.unloaded.add(session.conversationId); this.loaded.delete(session.conversationId) }
  }

  private retain(id: string): void {
    this.loaded.delete(id); this.loaded.add(id)
    let excess = this.loaded.size - retainedConversations
    for (const other of this.loaded) if (excess-- > 0) this.release(other); else break
  }

  private release(id: string): void {
    const session = this.sessions.get(id)
    if (!session?.thread) { this.loaded.delete(id); return }
    if (this.active.has(id) || this.writes.has(id) || !this.committed.has(id) || session.queue.length || !settledStates.includes(session.state)) return
    delete session.thread; this.unloaded.add(id); this.loaded.delete(id)
  }

  // A conversation known without its messages reads them from its folder before any use or write; a loaded one takes over
  // what was saved past the engine since. A running turn keeps the settings it started with until its end (see `project`).
  private async hydrate(session: SessionSnapshot, api?: OwnerApi): Promise<void> {
    const id = session.conversationId
    this.retain(id)
    if (!this.unloaded.has(id)) {
      if (session.thread && !this.active.has(id)) takeSaved(session.thread, await this.scoped(api).meta(id).catch(() => null))
      return
    }
    const read = async (store: ChatStore) => { const meta = await store.meta(id); return meta ? threadOf(meta, (await store.log(id)).messages.slice(), await store.run(id)) : null }
    const thread = await read(this.scoped(api)).catch(() => read(this.store))
    if (!this.unloaded.has(id)) { session.thread ??= structuredClone(this.sessions.get(id)?.thread); return }
    if (!thread) throw new Error('Conversation is unavailable')
    session.thread = thread
    const live = this.sessions.get(id)
    if (live && live !== session) live.thread = structuredClone(thread)
    this.unloaded.delete(id)
  }

  // A settled conversation restored at startup, or not used recently, has no messages here until load() or a change reads them.
  snapshot(id: string): SessionSnapshot | null { return transportValue(this.sessions.get(id) ?? null) }

  async load(id: string, api?: OwnerApi): Promise<SessionSnapshot | null> {
    const session = await this.known(id, api)
    if (session) await this.hydrate(session, api)
    return this.snapshot(id)
  }

  async initialize(thread: AiChatThread, api?: OwnerApi): Promise<SessionSnapshot> {
    return this.serial(thread.id, async () => {
      const existing = await this.known(thread.id, api)
      if (existing) { await this.hydrate(existing, api); return structuredClone(existing) }
      const session: SessionSnapshot = { conversationId: thread.id, revision: 0, state: 'IDLE', runId: null, streamingText: '', queue: [], paused: false, error: null, context: null, thread: structuredClone(thread) }
      this.sessions.set(thread.id, session)
      await this.commit(session, 'created', {}, [], api)
      return structuredClone(session)
    })
  }

  async remove(id: string, api?: OwnerApi): Promise<void> {
    await this.stop(id, api)
    await this.active.get(id)?.task.catch(() => {})
    // Forgets the conversation in memory; its files are removed (deletion) or reset (`/clear`) by the caller.
    await this.serial(id, async () => {
      for (const turn of this.sessions.get(id)?.queue ?? []) this.turnOwners.delete(turn.id)
      const current = this.sessions.get(id)?.currentTurn
      if (current) this.turnOwners.delete(current.id)
      this.continuationOwners.delete(id); this.committed.delete(id); this.unloaded.delete(id); this.loaded.delete(id)
      this.sessions.delete(id)
    })
  }

  async change(id: string, operation: (thread: AiChatThread) => Promise<{ turn?: TurnSubmission; effects?: CommitEvents }>, api?: OwnerApi, answering = false): Promise<void> {
    await this.serial(id, async () => {
      const session = await this.known(id, api)
      if (session) await this.hydrate(session, api)
      const running = this.active.has(id) && !this.active.get(id)!.completed
      // Someone else's message runs beside an open question. The person's answer does not wait for it: it is taken, and its turn runs next.
      const beside = running && answering && Boolean(session?.currentTurn?.besideQuestion)
      if (!session?.thread || running && !beside) throw Object.assign(new Error('Conversation must be idle before this action'), { code: 'CONVERSATION_BUSY' })
      const changed = structuredClone(session.thread)
      const { turn: input, effects = [] } = await operation(changed)
      if (beside) { session.thread.question = changed.question; session.thread.plan = changed.plan }
      else session.thread = changed
      if (input) {
        if (!(await this.scoped(api).log(id)).turns.has(input.id)) {
          const { thread: _thread, ...value } = input
          const turn: QueuedTurn = { ...value, attachments: input.attachments ?? [], createdAt: Date.now(), priority: 0, editing: false }
          // A command goes ahead of what the budget refused, as in `steer`: `/clear` ends those turns before they run.
          const first = turn.callbackData || turn.text.trim().startsWith('/') ? session.queue.findIndex(value => value.refused) : -1
          session.queue.splice(first < 0 ? session.queue.length : first, 0, turn)
          effects.push(turnEvent(turn, 'PENDING'))
        }
        if (!beside) {
          // A failed or stopped message from beside the question is not tried again before the answer.
          if (session.currentTurn?.besideQuestion) session.currentTurn = undefined
          session.paused = false; session.state = 'QUEUED'; session.error = null
        }
      }
      await this.commit(session, 'conversation.changed', {}, effects, api)
      if (input && api) this.turnOwners.set(input.id, api)
      if (beside) return
      await this.ports.project(session, false, api)
      this.schedule()
    })
  }

  /** Takes the turns the budget refused out of the queue: `/clear` ends them with the conversation they belong to. */
  async dropRefused(id: string, api?: OwnerApi): Promise<void> {
    await this.serial(id, async () => {
      const session = await this.known(id, api), dropped = session?.queue.filter(turn => turn.refused) ?? []
      if (!session || !dropped.length) return
      session.queue = session.queue.filter(turn => !turn.refused)
      await this.commit(session, 'queue.changed', {}, dropped.map(turn => turnEvent(turn, 'REMOVED')), api)
      for (const turn of dropped) this.turnOwners.delete(turn.id)
    })
  }

  private serial<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const task = (this.writes.get(id) ?? Promise.resolve()).catch(() => {}).then(operation)
    this.writes.set(id, task)
    void task.finally(() => { if (this.writes.get(id) === task) this.writes.delete(id) }).catch(() => {})
    return task
  }

  /**
   * Saves one change: the messages and record events append to the chat's history, then its chat file and run follow.
   * A streaming update is only published: streamed text stays in memory and is never written.
   */
  private async commit(session: SessionSnapshot, type: string, payload: unknown, effects: CommitEvents = [], api?: OwnerApi, publish = true): Promise<SessionEvent> {
    // Streaming text and a retry notice change only what the view shows: published, never saved, no new revision.
    const stream = type === 'stream' || type === 'retry'
    const event: SessionEvent = { id: crypto.randomUUID(), conversationId: session.conversationId, revision: stream ? session.revision : session.revision + 1, type, payload, createdAt: Date.now() }
    try {
      await this.hydrate(session, api)
      if (!stream) {
        const thread = session.thread
        await this.scoped(api).commit(session.conversationId, { ...(thread ? { meta: chatFileOf(thread), messages: thread.messages } : {}), events: [...effects, ...(type === 'context' ? [{ type: 'context' as const, usage: session.context }] : [])], run: runOf({ ...session, revision: event.revision }) })
        session.revision = event.revision
      }
      this.committed.add(session.conversationId)
      // A streaming update changes only the streaming text, so its published copy leaves out the unchanged messages; views keep the ones they have.
      if (publish) { this.ports.publish(transportValue(stream ? { ...session, thread: undefined } : session), transportValue(event), api); this.notify() }
      return event
    } catch (error) {
      // A conversation that was saved before goes back to its saved state.
      if (!this.committed.has(session.conversationId)) { this.sessions.delete(session.conversationId); throw error }
      const previous = await this.reread(session.conversationId, api).catch(() => this.reread(session.conversationId)).catch(() => undefined)
      if (previous === undefined) throw error
      for (const key of Object.keys(session)) delete (session as unknown as Record<string, unknown>)[key]
      Object.assign(session, previous)
      throw error
    }
  }
  private async reread(id: string, api?: OwnerApi): Promise<SessionSnapshot> {
    const store = this.scoped(api), meta = await store.meta(id), run = await store.run(id), log = await store.log(id)
    if (!meta) throw new Error('Conversation is unavailable')
    return { conversationId: id, revision: run?.revision ?? 0, state: run?.state ?? 'IDLE', runId: run?.runId ?? null, streamingText: '', queue: run?.queue ?? [], ...(run?.currentTurn ? { currentTurn: run.currentTurn } : {}), paused: run?.paused ?? false, error: run?.error ?? null, context: log.context, thread: threadOf(meta, log.messages.slice(), run) }
  }

  async enqueue(input: TurnSubmission, effects: CommitEvents = [], api?: OwnerApi): Promise<SessionSnapshot> {
    if (this.closing) throw new Error('Assistant is stopping')
    return this.serial(input.conversationId, async () => {
      let session = await this.known(input.conversationId, api)
      const known = (await this.scoped(api).log(input.conversationId)).turns.get(input.id)?.turn
      if (known) {
        if (known.conversationId !== input.conversationId) throw new Error('Submission identity belongs to another conversation')
        if (input.inputFingerprint && known.inputFingerprint !== input.inputFingerprint) throw new Error('Submission identity was reused with different content')
        if (!session) throw new Error('This message was processed before the conversation was removed')
        return structuredClone(session!)
      }
      if (!session) {
        if (!input.thread || input.thread.id !== input.conversationId) throw new Error('Conversation is required')
        session = { conversationId: input.conversationId, revision: 0, state: 'IDLE', runId: null, streamingText: '', queue: [], paused: false, error: null, context: null, thread: structuredClone(input.thread) }
        this.sessions.set(input.conversationId, session)
      }
      if (session) await this.hydrate(session, api)
      const turn: QueuedTurn = { ...(input.compact ? { compact: true, ...(input.compactFocus ? { compactFocus: input.compactFocus } : {}) } : {}), admissionPending: input.admissionPending, targetReference: input.targetReference, targetFallback: input.targetFallback, inputFingerprint: input.inputFingerprint, questionId: input.questionId, ...(input.answerOption !== undefined ? { answerOption: input.answerOption } : {}), callbackData: input.callbackData, channelActor: input.channelActor, ...(input.place ? { place: input.place } : {}), ...(input.besideQuestion ? { besideQuestion: input.besideQuestion } : {}), id: input.id, conversationId: input.conversationId, text: input.text, attachments: input.attachments ?? [], createdAt: Date.now(), priority: 0, editing: false }
      session.queue.push(turn)
      if (session.state === 'IDLE') session.state = 'QUEUED'
      await this.commit(session, 'enqueued', turn, [turnEvent(turn, 'PENDING'), ...effects], api)
      if (api) this.turnOwners.set(input.id, api)
      this.schedule()
      return structuredClone(session)
    })
  }

  async acceptAdmission(id: string, turnId: string, admission: TurnAdmission, api?: OwnerApi): Promise<SessionSnapshot> {
    return this.serial(id, async () => {
      admission.check()
      const session = await this.known(id, api)
      if (!session) throw new Error('Conversation is unavailable')
      await this.hydrate(session, api)
      const candidate = structuredClone(session), turn = candidate.queue.find(value => value.id === turnId)
      if (!turn?.admissionPending) return structuredClone(session)
      turn.admissionPending = false
      const event = await this.commit(candidate, 'admission.accepted', { turnId }, [turnEvent(turn, 'PENDING')], api, false)
      admission.check()
      Object.assign(session, candidate)
      this.ports.publish(transportValue(session), transportValue(event), api); this.notify()
      this.schedule()
      return structuredClone(session)
    })
  }

  async rejectAdmission(input: TurnSubmission, error: unknown, api?: OwnerApi): Promise<void> {
    const id = input.conversationId, turnId = input.id
    this.rejectedAdmissions.add(turnId)
    await this.serial(id, async () => {
      const session = this.sessions.get(id), turn = session?.queue.find(value => value.id === turnId)
      if (!session || !turn?.admissionPending) {
        // The turn identity stays recorded as removed, so the same submission is never admitted later.
        await this.scoped(api).transact(id, log => {
          const known = log.turns.get(turnId)?.turn
          if (!known) return [turnEvent({ ...input, admissionPending: true }, 'REMOVED')]
          return known.conversationId === id && known.admissionPending ? [turnEvent(known as TurnSubmission, 'REMOVED')] : []
        })
        return
      }
      session.queue = session.queue.filter(value => value.id !== turnId)
      if (!this.active.has(id) && !session.queue.length) { session.state = 'FAILED'; session.paused = true; session.error = String(error) }
      await this.commit(session, 'admission.rejected', { turnId }, [turnEvent(turn, 'REMOVED')], api)
      this.turnOwners.delete(turnId)
      this.schedule()
    }).catch(failure => {
      const session = this.sessions.get(id), turn = session?.queue.find(value => value.id === turnId)
      if (turn) { turn.admissionPending = true; turn.editing = true }
      if (session && !this.active.has(id)) { session.state = 'FAILED'; session.paused = true; session.error = String(error) }
      throw failure
    })
    this.rejectedAdmissions.delete(turnId)
  }

  async edit(id: string, turnId: string, patch: { text?: string; editing?: boolean; index?: number; remove?: boolean }, api?: OwnerApi): Promise<void> {
    await this.serial(id, async () => {
      const session = await this.known(id, api), turn = session?.queue.find(turn => turn.id === turnId)
      if (!session || !turn) throw new Error('Queued message is no longer available')
      if (patch.text !== undefined) {
        if (!patch.text.trim() && !turn.attachments.length) throw new Error('Queued message is empty')
        turn.text = patch.text
      }
      if (patch.editing !== undefined) turn.editing = patch.editing
      if (patch.remove || patch.index !== undefined) session.queue = session.queue.filter(value => value.id !== turnId)
      if (patch.index !== undefined && !patch.remove) session.queue.splice(Math.max(0, Math.min(patch.index, session.queue.length)), 0, turn)
      await this.commit(session, 'queue.changed', { turnId }, [turnEvent(turn, patch.remove ? 'REMOVED' : 'PENDING')], api)
      if (patch.remove) this.turnOwners.delete(turnId)
      else if (api && !this.turnOwners.has(turnId)) this.turnOwners.set(turnId, api)
      this.schedule()
    })
  }

  async steer(id: string, turnId: string, api?: OwnerApi): Promise<void> {
    await this.edit(id, turnId, { index: 0, editing: false }, api)
    await this.serial(id, async () => {
      const session = this.sessions.get(id)!
      session.paused = false
      if (api && !this.turnOwners.has(turnId)) this.turnOwners.set(turnId, api)
      const active = this.active.get(id)
      if (active && !active.completed && !['FAILED', 'INTERRUPTED', 'IDLE'].includes(session.state)) {
        active.steer = true
        if (session.state === 'INFERRING' || session.state === 'PREPARING') active.controller.abort()
      } else {
        session.currentTurn = undefined
        session.error = null
        session.state = 'QUEUED'
        // Turns the budget refused were asked first and run first; only a command goes ahead of them.
        const turn = session.queue.find(value => value.id === turnId)
        if (turn && !turn.refused && !turn.callbackData && !turn.text.trim().startsWith('/')) {
          const others = session.queue.filter(value => value !== turn), after = others.findIndex(value => !value.refused)
          session.queue = after < 0 ? [...others, turn] : [...others.slice(0, after), turn, ...others.slice(after)]
        }
      }
      await this.commit(session, 'steer.requested', { turnId }, [], api)
      this.schedule()
    })
  }

  async stop(id: string, api?: OwnerApi): Promise<void> {
    const done = markChatStopping(id)
    try {
      await this.bounded(this.serial(id, async () => {
        const session = this.sessions.get(id)
        if (!session) return
        session.paused = true
        await this.commit(session, 'stop.requested', {}, [], api)
        const active = this.active.get(id)
        active?.controller.abort()
        // A turn whose answer is only still on its way to the phone settles no state any more: without this the pause would hold the next message too.
        if (!active || active.completed) { session.state = 'INTERRUPTED'; await this.commit(session, 'interrupted', {}, [], api) }
      }), 'Saving is slow').catch(error => {
        if (!(error instanceof StalledSave)) throw error
        // A stalled save must not hold Stop: stop now, show it, and let the stop record follow the stalled write.
        const session = this.sessions.get(id)
        this.active.get(id)?.controller.abort()
        if (!session) return
        session.paused = true
        this.show(session, session.currentTurn ? { state: 'INTERRUPTED', streamingText: '', error: null } : {}, api)
      })
    } finally { done() }
  }

  async resume(id: string, api?: OwnerApi): Promise<void> {
    // A stopped run stays active until its final projection settles; resuming then must wait for it instead of being dropped as a no-op.
    const finishing = this.active.get(id)
    if (finishing && (finishing.completed || finishing.controller.signal.aborted)) await finishing.task.catch(() => {})
    await this.serial(id, async () => {
      const session = await this.known(id, api)
      if (!session || this.active.has(id)) return
      session.paused = false; session.error = null; session.state = 'QUEUED'
      if (api) { this.continuationOwners.set(id, api); for (const turn of session.queue) this.turnOwners.set(turn.id, api); if (session.currentTurn) this.turnOwners.set(session.currentTurn.id, api) }
      await this.commit(session, 'continued', {}, [], api)
      this.schedule()
    })
  }

  // A durable write that stops answering must not hold the conversation: the caller gets a plain error after a bound while the write keeps its place in order.
  private bounded<T>(work: Promise<T>, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    // valley-plugin: timeout bounding one conversation save, cleared when the write settles
    const stall = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new StalledSave(message)), this.saveTimeoutMs) })
    void work.catch(() => {})
    return Promise.race([work, stall]).finally(() => clearTimeout(timer))
  }

  private show(session: SessionSnapshot, patch: Partial<SessionSnapshot>, api?: OwnerApi): void {
    const visible = { ...structuredClone(session), paused: true, ...patch }
    this.ports.publish(transportValue(visible), transportValue({ id: crypto.randomUUID(), conversationId: session.conversationId, revision: session.revision, type: 'save.stalled', payload: {}, createdAt: Date.now() } satisfies SessionEvent), api)
    this.notify()
  }

  private schedule(): void {
    if (this.closing) return
    const occupied = () => [...this.active.values()].filter(value => value.occupied).length
    while (this.capacityWaiters.length && occupied() < this.concurrency) {
      const waiting = this.capacityWaiters.shift()!, active = this.active.get(waiting.id)
      if (active && !active.controller.signal.aborted) { active.occupied = true; waiting.resume() }
    }
    for (const session of this.sessions.values()) {
      if (occupied() >= this.concurrency) break
      if (this.active.has(session.conversationId) || session.paused || session.state !== 'QUEUED' || session.queue[0]?.editing || session.queue[0]?.admissionPending || this.rejectedAdmissions.has(session.currentTurn?.id ?? session.queue[0]?.id ?? '')) continue
      const active = { controller: new AbortController(), steer: false, occupied: true, completed: false, untouched: false, task: Promise.resolve(), api: this.turnOwners.get(session.currentTurn?.id ?? session.queue[0]?.id ?? '') ?? this.continuationOwners.get(session.conversationId) }
      this.active.set(session.conversationId, active)
      active.task = this.execute(session, active)
      void active.task.catch(() => {})
    }
  }

  private async execute(session: SessionSnapshot, active: { controller: AbortController; steer: boolean; occupied: boolean; completed: boolean; untouched: boolean; api?: OwnerApi }): Promise<void> {
    const id = session.conversationId, api = active.api
    const ownerTurnId = session.currentTurn?.id ?? session.queue[0]?.id
    let failure: unknown, landed = false, intendedPaused = false, turn: QueuedTurn | undefined
    // A refused turn that runs again: what its first run answered is no answer for whoever waits now.
    if (ownerTurnId) this.turnResults.delete(ownerTurnId)
    const change = (type: string, payload: unknown, apply: () => void) => this.serial(id, async () => { apply(); await this.commit(session, type, payload, [], api) })
    try {
      await this.bounded(this.serial(id, async () => {
        turn = session.currentTurn ? undefined : session.queue.shift()
        session.currentTurn ??= turn
        active.untouched = Boolean(turn && !turn.text.trim().startsWith('/') && !turn.callbackData)
        if (session.currentTurn?.channelActor && session.thread) {
          session.thread.channelSenderId = session.currentTurn.channelActor.senderId
          session.thread.channelTopicId = session.currentTurn.channelActor.topicId
          session.thread.channelChatType = session.currentTurn.channelActor.chatType
        }
        session.state = 'PREPARING'; session.runId = crypto.randomUUID(); session.error = null
        await this.commit(session, 'started', { turnId: session.currentTurn?.id }, turn ? [turnEvent(turn, 'ACTIVE')] : [], api)
      }), 'Saving the conversation is taking too long, so nothing was sent. Press Continue to try again.')
      await this.ports.run(session, turn, {
        api, signal: active.controller.signal, shouldSteer: () => active.steer,
        state: async (state, tool) => {
          const waiting = state === 'AWAITING_APPROVAL' || state === 'AWAITING_QUESTION'
          if (state !== 'INFERRING' && state !== 'COMPACTING' && !(tool && catalogTools.has(tool))) active.untouched = false
          if (!waiting && !active.occupied) await new Promise<void>((resolve, reject) => {
            const abort = () => { this.capacityWaiters = this.capacityWaiters.filter(value => value !== waiter); reject(new Error('Execution interrupted')) }
            const waiter = { id, resume: () => { active.controller.signal.removeEventListener('abort', abort); resolve() } }
            active.controller.signal.addEventListener('abort', abort, { once: true })
            this.capacityWaiters.push(waiter)
            if (active.controller.signal.aborted) abort()
            this.schedule()
          })
          await change('state', { state }, () => { assertTransition(session.state, state); session.state = state })
          if (waiting) { active.occupied = false; this.schedule() }
        },
        message: message => {
          const value = { ...message, id: message.id ?? crypto.randomUUID() }
          if (touchesEffects(value, session.thread!.messages)) active.untouched = false
          return change('message', value, () => { if (!session.thread!.messages.some(item => item.id === value.id)) session.thread!.messages.push(value); session.streamingText = ''; delete session.retry })
        },
        stream: text => change('stream', {}, () => { session.streamingText = text; delete session.retry }),
        retry: notice => change('retry', {}, () => { if (notice) session.retry = notice; else delete session.retry }),
        context: (usage, anchor) => this.serial(id, async () => { session.context = usage; await this.commit(session, 'context', usage, anchor ? [{ type: 'anchor', anchor }] : [], api) }),
        update: update => change('conversation.updated', {}, () => update(session.thread!))
      })
      await this.bounded(this.serial(id, async () => {
        if (active.controller.signal.aborted) throw new Error('Execution interrupted')
        if (session.thread?.plan?.status === 'review' && session.queue.length) session.thread.plan.status = 'changes'
        // An open question holds the queue, except for messages that came beside it: they are no answer and do not wait for one.
        const beside = session.thread?.question ? session.queue.find(value => value.besideQuestion && !value.refused && !value.editing) : undefined
        if (beside) session.queue = [beside, ...session.queue.filter(value => value !== beside)]
        session.state = session.thread?.plan?.status === 'review' || session.thread?.question && !beside ? 'AWAITING_QUESTION' : session.queue.length ? 'QUEUED' : 'IDLE'
        session.paused = intendedPaused = session.state === 'AWAITING_QUESTION'
        const finished = session.currentTurn
        session.currentTurn = undefined
        await this.commit(session, 'finished', {}, finished ? [turnEvent(finished, 'COMPLETED')] : [], api)
        landed = true
      }), 'The reply is done, but saving it is taking too long. It stays in this chat; nothing else runs until you continue.')
    } catch (error) {
      failure = error
      const settle = async () => {
        if (turn && !turn.compact && !active.controller.signal.aborted && (error as { refused?: boolean } | null)?.refused) return this.keepRefused(session, error, active.api)
        // A stopped turn keeps what it had written as an ordinary reply marked stopped (the chat shows "Stopped" beside it);
        // only a failure's partial text is part of an error.
        const stoppedByUser = !active.steer && active.controller.signal.aborted
        if (session.streamingText) session.thread?.messages.push({ id: crypto.randomUUID(), role: 'assistant', content: session.streamingText, ts: Date.now(), ...(stoppedByUser ? { stopped: true } : { error: true }) })
        if (!active.steer && !active.controller.signal.aborted) session.thread?.messages.push(failureReply(session.runId, error))
        if (!active.steer && active.controller.signal.aborted) { const stopped = session.thread?.messages.find(message => message.role === 'user' && message.id === session.currentTurn?.id); if (stopped) stopped.stopped = true }
        session.streamingText = ''
        delete session.retry
        session.state = active.steer ? 'QUEUED' : active.controller.signal.aborted ? 'INTERRUPTED' : 'FAILED'
        session.paused = !active.steer
        if (active.steer) session.currentTurn = undefined
        session.error = active.controller.signal.aborted ? null : String(error)
        await this.commit(session, 'interrupted', { error: session.error }, [], active.api)
      }
      if (error instanceof StalledSave) {
        // Show the stall now and hold the queue; the durable record follows the stalled write instead of waiting behind it.
        session.paused = true
        this.show(session, { state: active.controller.signal.aborted ? 'INTERRUPTED' : 'FAILED', streamingText: '', error: active.controller.signal.aborted ? null : String(error) }, active.api)
        void this.serial(id, async () => {
          if (!landed) return settle()
          if (session.paused === intendedPaused) return
          session.paused = intendedPaused
          await this.commit(session, 'save.recovered', {}, [], active.api)
          this.schedule()
        }).catch(() => {})
      } else await this.serial(id, settle)
    } finally {
      if (ownerTurnId && session.currentTurn?.id !== ownerTurnId) this.turnOwners.delete(ownerTurnId)
      active.completed = true; active.occupied = false; this.schedule()
      try { await this.ports.project(session, false, active.api) }
      catch (error) { failure ??= error; throw error }
      finally {
        if (ownerTurnId) {
          this.turnResults.set(ownerTurnId, { snapshot: withoutMessages(session), ...(failure ? { error: failure } : {}), ...(failure && active.controller.signal.aborted && !active.steer && active.untouched ? { untouched: true } : {}) })
          // A result keeps no messages; its waiter, like one whose result was dropped, reads them from the session.
          if (this.turnResults.size > 32) this.turnResults.delete(this.turnResults.keys().next().value!)
        }
        this.active.delete(id); this.notify(); this.schedule()
      }
    }
  }

  /**
   * A turn the budget refused before it did anything goes back into the queue, behind the ones refused before it, so no
   * later message drops it and Continue runs them all in order. It is told once. A message waiting behind it runs next,
   * to get its own refusal (or its answer, with the cap raised meanwhile); then the conversation waits for Continue.
   * One refused again was the first of them and stays the first.
   */
  private async keepRefused(session: SessionSnapshot, error: unknown, api?: OwnerApi): Promise<void> {
    const { admissionPending: _admitted, ...turn } = session.currentTurn!, again = Boolean(turn.refused)
    if (!turn.refused) {
      const reply = failureReply(session.runId, error)
      session.thread?.messages.push(reply)
      turn.refused = reply.id
    }
    const before = again ? 0 : session.queue.findIndex(value => !value.refused)
    session.queue.splice(before < 0 ? session.queue.length : before, 0, turn)
    const next = session.queue.find(value => !value.refused && !value.editing)
    if (next) session.queue = [next, ...session.queue.filter(value => value !== next)]
    session.currentTurn = undefined
    session.streamingText = ''
    delete session.retry
    session.state = next ? 'QUEUED' : 'FAILED'
    session.paused = !next
    session.error = next ? null : String(error)
    await this.commit(session, 'interrupted', { error: session.error }, [turnEvent(turn, 'PENDING')], api)
  }

  async waitForTurn(id: string, turnId?: string, signal?: AbortSignal): Promise<SessionSnapshot> {
    // A cancelled caller's turn never runs later: a running turn is stopped, a still-queued one is withdrawn from the queue.
    let withdrawing: Promise<void> | undefined
    const cancel = () => {
      const session = this.sessions.get(id), active = this.active.get(id)
      // The caller's operation closes with this cancel, so the stopped run records INTERRUPTED through the backend's own store, as withdraw does; its late content keeps the closed owner and is still rejected.
      if (turnId && active && session?.currentTurn?.id === turnId) active.api = undefined
      if (!turnId || session?.currentTurn?.id === turnId) active?.controller.abort()
      else if (session?.queue.some(turn => turn.id === turnId)) withdrawing ??= this.withdraw(id, turnId)
      this.notify()
    }
    signal?.addEventListener('abort', cancel)
    try {
      for (;;) {
        let wake!: () => void
        const change = new Promise<void>(resolve => { wake = resolve })
        this.changed.add(wake)
        try {
          const result = turnId ? this.turnResults.get(turnId) : undefined
          if (result) { if (result.error) throw signal?.aborted && result.untouched ? notApplied(signal.reason) : result.error; return this.withThread(result.snapshot) }
          if (signal?.aborted) {
            cancel(); await withdrawing
            if (!turnId || this.sessions.get(id)?.currentTurn?.id === turnId) await this.active.get(id)?.task.catch(() => {})
            throw turnId && this.turnResults.get(turnId)?.untouched ? notApplied(signal.reason) : signal.reason ?? new Error('Execution cancelled')
          }
          const session = this.sessions.get(id)
          if (!session) throw new Error('Conversation is unavailable')
          const active = this.active.get(id)
          const pending = turnId ? session.queue.some(turn => turn.id === turnId) || session.currentTurn?.id === turnId : session.queue.length > 0 || Boolean(session.currentTurn)
          if (!active && ['FAILED', 'INTERRUPTED'].includes(session.state)) throw new Error(session.error ?? 'Execution interrupted')
          if (!pending && !active) return this.withThread(session)
          if (!active && session.paused) throw new Error('The submitted turn is paused and requires continuation')
          await change
        } finally { this.changed.delete(wake) }
      }
    } finally { signal?.removeEventListener('abort', cancel) }
  }

  private async withThread(value: SessionSnapshot): Promise<SessionSnapshot> {
    const result = withoutMessages(value), session = this.sessions.get(value.conversationId)
    if (session) await this.hydrate(session).catch(() => {})
    const thread = this.sessions.get(value.conversationId)?.thread
    if (thread) result.thread = structuredClone(thread)
    return result
  }

  private withdraw(id: string, turnId: string): Promise<void> {
    return this.serial(id, async () => {
      const session = this.sessions.get(id)
      if (!session) return
      if (session.currentTurn?.id === turnId) { this.active.get(id)?.controller.abort(); return }
      const turn = session.queue.find(value => value.id === turnId)
      if (!turn) return
      session.queue = session.queue.filter(value => value.id !== turnId)
      if (!session.queue.length && !this.active.has(id) && session.state === 'QUEUED') session.state = 'IDLE'
      // The caller's own operation is already cancelled, so the backend's own store records the withdrawal.
      await this.commit(session, 'queue.changed', { turnId, withdrawn: true }, [turnEvent(turn, 'REMOVED')])
      this.turnOwners.delete(turnId)
    }).catch(() => {})
  }

  async close(): Promise<void> {
    this.closing = true
    await Promise.all([...this.active.keys()].map(id => this.stop(id)))
    await Promise.allSettled([...this.active.values()].map(value => value.task))
    await Promise.allSettled([...this.writes.values()])
  }
}
