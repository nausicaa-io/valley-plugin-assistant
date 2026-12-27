import type { PluginBackendOperationContext } from '@valley/plugin-sdk'
import type { ProjectActivity } from '@valley/plugin-sdk/pluginExecution'
import type { AiChatSource, AiChatThread, AiMessage, InboundAttachment } from '../../types'
import type { ContextAnchor, ContextUsage } from '../../contracts/context'
import type { QueuedTurn, SessionState, TurnSubmission } from '../../contracts/execution'
import type { ToolResult } from '../../contracts/tools'
import type { Question } from '../questions'
import type { OpenQuestion, QuestionAnswer } from '../../questions'
import type { SavedPlan } from '../plans'
import { ASSISTANT_DATA } from '../../identity'
import { backendApi, REALM_ROOT } from '../runtime'
import { hostFiles, KeyedQueue, type StoreFiles } from './files'
import { jsonLines, readJsonl } from './jsonl'

type OwnerApi = Pick<PluginBackendOperationContext['api'], 'storage'>

// ── Records ───────────────────────────────────────────────────────────────────
// Everything of one conversation lives in its folder `chats/<id>/`:
//   chat.json        identity and settings of the chat (rewritten whole, atomically)
//   run.json         its live run: queue, state, current turn (rewritten on state changes, never per streamed token)
//   events.jsonl     append-only history: messages by position, context usage and the chat's own records
//   trajectory.jsonl, tool-schemas.json, outputs/, plans/, attachments/
// A conversation is read on demand and only its folder is read: nothing lists or replays every chat.

/** The chat's identity and settings (`chat.json`). Messages are in `events.jsonl`. */
export interface ChatFile {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  titleOrigin?: 'manual' | 'generated' | 'fallback'
  titleRevision?: number
  /** Hash of the chat's settings (model, effort, personality, parser, commands) and its revision, raised by each change. */
  configurationHash?: string
  configurationRevision?: number
  mode?: AiChatThread['mode']
  plan?: AiChatThread['plan']
  preview?: string
  messageCount?: number
  pendingMessages?: AiChatThread['pendingMessages']
  projectId?: string
  model?: AiChatThread['model']
  reasoningEffort?: AiChatThread['reasoningEffort']
  profileId?: string
  source?: AiChatSource
  channelId?: string
  channelSenderId?: string
  channelTopicId?: string
  channelChatType?: AiChatThread['channelChatType']
  chatRef?: string
  channelName?: string
  channelIdentity?: string
  commands?: AiChatThread['commands']
  pinned?: boolean
}

const CHAT_FILE_KEYS: Record<keyof ChatFile, true> = {
  id: true, title: true, createdAt: true, updatedAt: true, titleOrigin: true, titleRevision: true, configurationHash: true, configurationRevision: true, mode: true, plan: true,
  preview: true, messageCount: true, pendingMessages: true, projectId: true, model: true, reasoningEffort: true, profileId: true, source: true, channelId: true, channelSenderId: true,
  channelTopicId: true, channelChatType: true, chatRef: true, channelName: true, channelIdentity: true, commands: true, pinned: true
}
/** The part of a saved `chat.json` this version knows, or the rest: keys of an older or newer version, which every save keeps. */
const chatFileKeys = (meta: ChatFile, known: boolean): Partial<ChatFile> => Object.fromEntries(Object.entries(meta).filter(([key]) => Object.hasOwn(CHAT_FILE_KEYS, key) === known))

/** The live run (`run.json`): what crash recovery needs. Streaming text is never here. */
export interface ChatRun {
  revision: number
  state: SessionState
  runId: string | null
  queue: QueuedTurn[]
  currentTurn?: QueuedTurn
  paused: boolean
  error: string | null
  /** The question the conversation waits on (`ask_user`); its record is in `events.jsonl`. */
  question?: OpenQuestion | null
}

export type TurnState = 'PENDING' | 'ACTIVE' | 'COMPLETED' | 'REMOVED'
/** A submitted turn's identity and state: a repeated submission is answered from it, never run twice. */
export interface TurnRecord { turn: Omit<TurnSubmission, 'thread'> & Partial<Pick<QueuedTurn, 'createdAt' | 'priority' | 'editing'>>; state: TurnState }
/** A tool call's execution state. `result` is kept only up to the spill limit; a larger one lives in the call's tool message (and its spilled file), `resultBytes` says how large it was. */
export interface ToolExecution { id: string; signature: string; state: 'PENDING' | 'RUNNING' | 'COMPLETED' | 'UNKNOWN'; result?: ToolResult; resultBytes?: number; effect: string }
export interface PlanReservation { id: string; revision: number; conversationId: string; status: 'draft'; createdAt: number }
export type PlanRecord = SavedPlan | PlanReservation
export interface PlanApproval { planId: string; revision: number; artifactHash: string; instructionSnapshotId: string; actor: string; approvedAt: number }
export interface Extraction { id: string; state: 'RUNNING' | 'COMPLETED' | 'UNKNOWN'; result?: { warnings?: string[]; nextPage?: number; nextOffset?: number | null; total?: number; images?: import('../../types').AiImageRef[] }; error?: string }
/** A file the chat owns: in its `attachments/` folder, or in its folder of the configured attachment folder. */
export interface ChatAttachment { id: string; path: string; fileName: string; mime: string; kind: InboundAttachment['kind']; sha256: string; createdAt: number; state: 'ready' | 'removed' }

/**
 * One step of a compaction, bracketed by `start` and `end` (see context/compaction.ts): `trim` names tool results (by
 * message id) the request shows trimmed from then on, `summary` replaces every message before `keepFromId` with its text.
 * The messages themselves stay in the history; `reset` (the `/clear` command) drops all of it.
 */
export type CompactionEvent =
  | { id: string; stage: 'start'; reason: 'threshold' | 'manual'; contextTokens: number | null; window: number | null }
  | { id: string; stage: 'trim'; messageIds: string[]; charsBefore: number; charsAfter: number }
  | { id: string; stage: 'summary'; keepFromId: string; summarized: number; summary: string; model: string; inputTokens?: number; outputTokens?: number }
  | { id: string; stage: 'end'; outcome: 'completed' | 'failed' | 'cancelled'; contextTokens: number | null; userTurns: number; error?: string }
  | { id: string; stage: 'reset' }
/** What the UI's compaction marker needs about one compaction, folded from its events. */
export interface CompactionRecord { id: string; reason: 'threshold' | 'manual'; startedAt: number; endedAt?: number; outcome?: 'completed' | 'failed' | 'cancelled'; contextBefore: number | null; contextAfter?: number | null; trimmed: number; summarized: number; keepFromId?: string; summary?: string; error?: string }
export interface ChatError { source: 'compaction'; id: string; message: string }

export type ChatEvent =
  | { type: 'message'; at: number; index: number; message: AiMessage }
  | { type: 'truncate'; at: number; length: number }
  | { type: 'context'; at: number; usage: ContextUsage | null }
  | { type: 'anchor'; at: number; anchor: ContextAnchor | null }
  | { type: 'compaction'; at: number; compaction: CompactionEvent }
  | { type: 'error'; at: number; error: ChatError }
  | { type: 'turn'; at: number; record: TurnRecord }
  | { type: 'tool'; at: number; execution: ToolExecution }
  | { type: 'question/asked'; at: number; question: Question }
  | { type: 'question/answered'; at: number; id: string; answer: QuestionAnswer }
  | { type: 'question/closed'; at: number; id: string; reason: NonNullable<Question['closed']> }
  | { type: 'plan'; at: number; plan: PlanRecord }
  | { type: 'approval'; at: number; approval: PlanApproval }
  | { type: 'extraction'; at: number; extraction: Extraction }
  | { type: 'attachment'; at: number; attachment: ChatAttachment }
  | { type: 'activity'; at: number; activity: ProjectActivity }
type EventBody = ChatEvent extends infer E ? E extends ChatEvent ? Omit<E, 'at'> : never : never

/** Equal message JSON gives an equal fingerprint; it tells which positions a save must append again. */
export function messageFingerprint(message: unknown): string {
  const text = JSON.stringify(message) ?? ''
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57
  for (let index = 0; index < text.length; index++) { const code = text.charCodeAt(index); h1 = Math.imul(h1 ^ code, 2654435761); h2 = Math.imul(h2 ^ code, 1597334677) }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return `${text.length}:${(h2 >>> 0).toString(36)}:${(h1 >>> 0).toString(36)}`
}

function messagePreview(messages: readonly AiMessage[]): string {
  const message = [...messages].reverse().find(message => (message.role === 'assistant' || message.role === 'user') && message.content.trim())
  return message?.content.replace(/\s+/g, ' ').trim().slice(0, 240) ?? ''
}

/** The settings a chat keeps in `chat.json`; a change raises `configurationRevision`. */
export const CHAT_SETTING_KEYS = ['model', 'reasoningEffort', 'profileId', 'commands'] as const
export type ChatSettings = Pick<AiChatThread, typeof CHAT_SETTING_KEYS[number]>
/** The set settings of a chat or thread, in a fixed order (an unset model counts as no model). */
export function chatSettingsOf(value: Partial<AiChatThread> | Partial<ChatFile>): ChatSettings {
  return Object.fromEntries(CHAT_SETTING_KEYS.filter(key => value[key] !== undefined && value[key] !== null && !(key === 'commands' && !(value.commands as unknown[] | undefined)?.length)).map(key => [key, structuredClone(value[key])])) as ChatSettings
}
/** The chat's optional instruction note: it exists only once the user writes instructions for this chat. */
export const chatInstructionsNote = (id: string): string => `${ASSISTANT_DATA}/chats/${id}/instructions.md`

/** The `chat.json` of a thread (without the fields only the chat file holds). */
export function chatFileOf(thread: AiChatThread): ChatFile {
  const { messages, instructionsPath: _path, question: _question, ...meta } = thread
  return JSON.parse(JSON.stringify({ ...meta, model: meta.model ?? null, commands: meta.commands?.length ? meta.commands : undefined, pinned: meta.pinned || undefined, preview: messagePreview(messages), messageCount: messages.length })) as ChatFile
}

/**
 * The thread of a chat file, its messages and its run; `instructionsPath` names where the chat's own instructions live
 * and the open question comes from `run.json`.
 */
export function threadOf(meta: ChatFile, messages: AiMessage[], run?: Pick<ChatRun, 'question'> | null): AiChatThread {
  const { preview: _preview, messageCount: _count, ...thread } = chatFileKeys(meta, true)
  return { ...structuredClone(thread), commands: meta.commands?.length ? structuredClone(meta.commands) : undefined, instructionsPath: chatInstructionsNote(meta.id), ...(run?.question ? { question: structuredClone(run.question) } : {}), messages } as AiChatThread
}

/**
 * The chat file to write when `next` replaces `prior`: a manual title is kept unless `next` brings a newer manual one
 * (`/rename`), a generated one at least as new is kept; another title change from a client counts as manual; the settings
 * change only with a newer `configurationRevision` (see `saveChat`), so a running turn's older copy of the chat never
 * undoes a model or effort the user picked meanwhile. The pin of a saved chat changes only through
 * `updateChatProperties`, so the saved one is kept. Keys this version does not know stay as they were saved.
 */
export function mergeChatFile(prior: ChatFile | null, next: ChatFile): ChatFile {
  if (!prior) return next
  const merged: ChatFile = { ...chatFileKeys(prior, false), ...next, pinned: prior.pinned }
  if ((next.configurationRevision ?? 0) <= (prior.configurationRevision ?? 0)) {
    for (const key of CHAT_SETTING_KEYS) delete merged[key]
    Object.assign(merged, chatSettingsOf(prior), { model: prior.model ?? null, configurationRevision: prior.configurationRevision, configurationHash: prior.configurationHash })
  }
  const renamed = next.titleOrigin === 'manual' && (next.titleRevision ?? 0) > (prior.titleRevision ?? 0)
  if (prior.titleOrigin === 'manual' && !renamed || prior.titleOrigin === 'generated' && (next.titleRevision ?? 0) <= (prior.titleRevision ?? 0)) Object.assign(merged, { title: prior.title, titleOrigin: prior.titleOrigin, titleRevision: prior.titleRevision, channelIdentity: prior.channelIdentity ?? next.channelIdentity })
  else if (next.title !== prior.title && next.titleOrigin !== 'generated' && next.titleOrigin !== 'fallback') Object.assign(merged, { titleOrigin: 'manual', titleRevision: (prior.titleRevision ?? 0) + 1 })
  return JSON.parse(JSON.stringify(merged)) as ChatFile
}

/** One conversation's history, replayed from `events.jsonl`: the latest line of each record wins. */
export class ChatLog {
  messages: AiMessage[] = []
  fingerprints: string[] = []
  context: ContextUsage | null = null
  /** The provider report the conversation's context is metered from (see context/tokenMeter.ts). */
  contextAnchor: ContextAnchor | null = null
  /** The compaction in force: the newest summary, the trimmed tool results and the user-turn count of the last failure. */
  readonly compaction = { summary: null as { id: string; keepFromId: string; text: string } | null, trimmed: new Set<string>(), failedAtTurns: null as number | null, records: [] as CompactionRecord[] }
  readonly errors: Array<ChatError & { at: number }> = []
  readonly turns = new Map<string, TurnRecord>()
  readonly tools = new Map<string, ToolExecution>()
  readonly questions = new Map<string, Question>()
  readonly plans = new Map<string, PlanRecord>()
  readonly approvals = new Map<string, PlanApproval>()
  readonly extractions = new Map<string, Extraction>()
  readonly attachments = new Map<string, ChatAttachment>()
  readonly activity: ProjectActivity[] = []
  /** Lines that did not parse when the log was read (a write cut short by a crash). */
  torn = 0
  apply(event: ChatEvent): void {
    switch (event.type) {
      case 'message':
        if (event.index > this.messages.length) return
        this.messages[event.index] = event.message
        this.fingerprints[event.index] = messageFingerprint(event.message)
        return
      case 'truncate': this.messages.length = Math.min(this.messages.length, event.length); this.fingerprints.length = this.messages.length; return
      case 'context': this.context = event.usage; return
      case 'anchor': this.contextAnchor = event.anchor; return
      case 'compaction': this.applyCompaction(event.compaction, event.at); return
      case 'error': this.errors.push({ ...event.error, at: event.at }); if (this.errors.length > 50) this.errors.shift(); return
      case 'turn': this.turns.set(event.record.turn.id, event.record); return
      case 'tool': this.tools.set(event.execution.id, event.execution); return
      case 'question/asked': this.questions.set(event.question.id, event.question); return
      case 'question/answered': { const question = this.questions.get(event.id); if (question) this.questions.set(event.id, { ...question, state: 'ANSWERED', answer: event.answer }); return }
      case 'question/closed': { const question = this.questions.get(event.id); if (question?.state === 'OPEN') this.questions.set(event.id, { ...question, state: 'CLOSED', closed: event.reason }); return }
      case 'plan': this.plans.set(`${event.plan.id}:${event.plan.revision}`, event.plan); return
      case 'approval': this.approvals.set(`${event.approval.planId}:${event.approval.revision}`, event.approval); return
      case 'extraction': this.extractions.set(event.extraction.id, event.extraction); return
      case 'attachment': if (event.attachment.state === 'removed') this.attachments.delete(event.attachment.id); else this.attachments.set(event.attachment.id, event.attachment); return
      case 'activity': this.activity.push(event.activity)
    }
  }
  private applyCompaction(event: CompactionEvent, at: number): void {
    const state = this.compaction, record = state.records.find(value => value.id === event.id)
    switch (event.stage) {
      case 'start': state.records.push({ id: event.id, reason: event.reason, startedAt: at, contextBefore: event.contextTokens, trimmed: 0, summarized: 0 }); if (state.records.length > 100) state.records.shift(); return
      case 'trim': for (const id of event.messageIds) state.trimmed.add(id); if (record) record.trimmed += event.messageIds.length; return
      case 'summary': state.summary = { id: event.id, keepFromId: event.keepFromId, text: event.summary }; if (record) Object.assign(record, { summarized: event.summarized, keepFromId: event.keepFromId, summary: event.summary }); return
      case 'end':
        state.failedAtTurns = event.outcome === 'failed' ? event.userTurns : null
        if (record) Object.assign(record, { endedAt: at, outcome: event.outcome, contextAfter: event.contextTokens, ...(event.error ? { error: event.error } : {}) })
        return
      case 'reset': state.summary = null; state.trimmed.clear(); state.failedAtTurns = null
    }
  }
  /** The events that make the stored messages equal `messages`: changed positions and a truncation. */
  messageEvents(messages: readonly AiMessage[]): EventBody[] {
    const events: EventBody[] = []
    if (messages.length < this.messages.length) events.push({ type: 'truncate', length: messages.length })
    messages.forEach((message, index) => { if (this.fingerprints[index] !== messageFingerprint(message) || index >= this.messages.length) events.push({ type: 'message', index, message: structuredClone(message) }) })
    return events
  }
}

/**
 * A run needs recovery at start while it is not settled or still holds queued turns. A failed or stopped turn is settled
 * once its outcome is recorded: its `currentTurn` stays in `run.json` for Continue, but the chat is not read at start.
 */
const settled = new Set<SessionState>(['IDLE', 'AWAITING_QUESTION', 'AWAITING_APPROVAL', 'FAILED', 'INTERRUPTED'])
const outcomeRecorded = new Set<SessionState>(['FAILED', 'INTERRUPTED'])
export const runNeedsRecovery = (run: ChatRun): boolean => !settled.has(run.state) || run.queue.length > 0 || (Boolean(run.currentTurn) && !outcomeRecorded.has(run.state))

// Histories kept in memory: the coordinator holds the threads it runs, so a few are enough for reads (trajectory, search).
const LOG_CACHE = 4

/** State shared by every store of one backend: loaded logs (least recently used first) and the per-chat write order. */
export class ChatCache {
  readonly logs = new Map<string, { log: ChatLog; end: number; unterminated: boolean }>()
  readonly queue = new KeyedQueue()
  readonly reported = new Set<string>()
  /**
   * The last `chat.json` read or written per chat with the revision of its file, so an unchanged one is never read again,
   * and the time its folder had when it was listed, so a list of unchanged chats asks for no file at all.
   */
  readonly metas = new Map<string, { text: string; revision: string; folder?: number }>()
  /** The last run written per chat, so an unchanged run is not written again and the marker changes only with recovery. */
  readonly runs = new Map<string, { text: string; live: boolean }>()
  /** Parsed trajectories with the byte offset read so far, kept by the trajectory store (see trajectory/store.ts). */
  readonly trajectories = new Map<string, unknown>()
  /** The usage of each chat's model calls with the byte offset read so far, kept by usageBudgets.ts. */
  readonly usage = new Map<string, unknown>()
  touch(id: string): void {
    const entry = this.logs.get(id)
    if (!entry) return
    this.logs.delete(id); this.logs.set(id, entry)
    while (this.logs.size > LOG_CACHE) this.logs.delete(this.logs.keys().next().value!)
  }
}
const caches = new WeakMap<object, Map<string, ChatCache>>()
export function chatCache(owner: object = backendApi(), root = REALM_ROOT): ChatCache {
  let byRoot = caches.get(owner)
  if (!byRoot) caches.set(owner, byRoot = new Map())
  let cache = byRoot.get(root)
  if (!cache) byRoot.set(root, cache = new ChatCache())
  return cache
}

export { ASSISTANT_DATA }
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._ -]*$/
export const isChatId = (id: string): boolean => SAFE_ID.test(id) && !id.includes('..') && id.length <= 256

/** Marks a chat folder this store made for the uploads of a chat that is not saved yet; `chat.json` replaces it. */
const DRAFT_FILE = 'draft.json'
/** All a draft's folder ever holds. Anything else in it was written by someone else, and the folder is left alone. */
const DRAFT_ENTRIES = new Set([DRAFT_FILE, 'events.jsonl', 'attachments'])
const DRAFT_MS = 24 * 60 * 60 * 1000
/** All this version writes into a chat's folder, the file that makes it a chat first. */
const OWN_ENTRIES = ['chat.json', 'run.json', 'events.jsonl', 'trajectory.jsonl', 'tool-schemas.json', 'instructions.md', DRAFT_FILE, 'outputs', 'plans', 'attachments']

/** A file's revision: another size or time means it was written, by this backend or from outside. */
const revisionOf = (stat: { size: number; mtimeMs: number } | null): string => stat ? `${stat.size}:${stat.mtimeMs}` : ''
/** A folder in `chats/` that may be a chat, with its own time as listed. */
export interface ChatFolder { id: string; mtimeMs?: number }

export class ChatStore {
  readonly base: string
  constructor(readonly files: StoreFiles, readonly root: string, readonly cache: ChatCache, private report: (message: string) => void = () => {}, private scope: (api: OwnerApi) => StoreFiles = hostFiles) {
    this.base = `${root}/${ASSISTANT_DATA}`
  }
  /** The same store acting as another operation (its cancellation and grants), sharing loaded logs and write order. */
  as(api?: OwnerApi): ChatStore { return api ? new ChatStore(this.scope(api), this.root, this.cache, this.report, this.scope) : this }

  get chatsDir(): string { return `${this.base}/chats` }
  dir(id: string): string { if (!isChatId(id)) throw new Error(`Invalid conversation id: ${id}`); return `${this.chatsDir}/${id}` }
  file(id: string, name: 'chat.json' | 'run.json' | 'events.jsonl' | 'trajectory.jsonl' | 'tool-schemas.json'): string { return `${this.dir(id)}/${name}` }
  attachmentsDir(id: string): string { return `${this.dir(id)}/attachments` }
  outputsDir(id: string): string { return `${this.dir(id)}/outputs` }
  plansDir(id: string): string { return `${this.dir(id)}/plans` }
  private marker(id: string): string { return `${this.base}/state/running/${id}` }

  /** Runs `work` after every earlier write of this chat. */
  exclusive<T>(id: string, work: () => Promise<T>): Promise<T> { return this.cache.queue.run(`chat:${id}`, work) }

  async exists(id: string): Promise<boolean> { return isChatId(id) && await this.files.stat(this.file(id, 'chat.json')) !== null }

  async meta(id: string): Promise<ChatFile | null> {
    if (!isChatId(id)) return null
    const file = this.file(id, 'chat.json'), revision = revisionOf(await this.files.stat(file)), cached = this.cache.metas.get(id)
    if (revision && cached?.revision === revision) return JSON.parse(cached.text) as ChatFile
    this.cache.metas.delete(id)
    const text = revision ? await this.files.read(file) : null
    if (!text) return null
    try {
      const value = JSON.parse(text) as ChatFile
      if (!value || value.id !== id) return null
      this.cache.metas.set(id, { text, revision })
      return value
    } catch { this.warn(id, 'chat.json', 1); return null }
  }

  writeMeta(id: string, meta: ChatFile): Promise<void> { return this.exclusive(id, () => this.saveMeta(id, meta)) }
  private async saveMeta(id: string, meta: ChatFile): Promise<void> {
    const text = JSON.stringify(meta, null, 2)
    const known = this.cache.metas.get(id), file = this.file(id, 'chat.json')
    if (known?.text === text) return
    await this.files.write(file, text)
    this.cache.metas.set(id, { text, revision: revisionOf(await this.files.stat(file).catch(() => null)) })
    if (!known) await this.files.remove(this.draftFile(id))
  }

  private draftFile(id: string): string { return `${this.dir(id)}/${DRAFT_FILE}` }
  /** Makes the folder of a chat that is not saved yet and marks it as a draft. A folder that already exists, whoever wrote it, is never marked. */
  openDraft(id: string): Promise<void> {
    return this.exclusive(id, async () => { if (!await this.files.stat(this.dir(id))) await this.files.write(this.draftFile(id), JSON.stringify({ createdAt: Date.now() })) })
  }

  /** Every folder that may be a chat. What is kept in memory of a `chat.json` whose folder is gone is dropped. */
  async folders(): Promise<ChatFolder[]> {
    const folders = (await this.files.list(this.chatsDir)).filter(entry => entry.kind === 'directory' && isChatId(entry.name)).map(entry => ({ id: entry.name, mtimeMs: entry.mtimeMs }))
    const present = new Set(folders.map(folder => folder.id))
    for (const id of [...this.cache.metas.keys()]) if (!present.has(id)) this.cache.metas.delete(id)
    return folders
  }
  /**
   * The `chat.json` of a listed folder, or null when it has none (unsaved uploads, deletions) or cannot be read. It is
   * replaced by a rename, which changes the folder's time: with the time of the last list the file is not even looked at.
   * A program that rewrites it in place is noticed when the chat is opened or saved.
   */
  async listed({ id, mtimeMs }: ChatFolder): Promise<ChatFile | null> {
    const cached = this.cache.metas.get(id)
    if (mtimeMs && cached?.folder === mtimeMs) return JSON.parse(cached.text) as ChatFile
    const meta = await this.meta(id).catch(() => null), entry = this.cache.metas.get(id)
    if (meta && entry) entry.folder = mtimeMs
    return meta
  }
  /** Every saved chat's `chat.json`; those that changed are read, a few at a time. */
  async list(): Promise<ChatFile[]> {
    const folders = await this.folders(), chats: ChatFile[] = []
    for (let start = 0; start < folders.length; start += 32) {
      for (const meta of await Promise.all(folders.slice(start, start + 32).map(folder => this.listed(folder)))) if (meta) chats.push(meta)
    }
    return chats
  }

  /** The chat's replayed history (kept in memory for the few chats used most recently). */
  log(id: string): Promise<ChatLog> { return this.exclusive(id, () => this.loaded(id).then(entry => entry.log)) }

  private async loaded(id: string) {
    const cached = this.cache.logs.get(id)
    if (cached) { this.cache.touch(id); return cached }
    const log = new ChatLog()
    const read = await readJsonl<ChatEvent>(this.files, this.file(id, 'events.jsonl'))
    for (const event of read.records) log.apply(event)
    log.torn = read.torn
    if (read.torn) this.warn(id, 'events.jsonl', read.torn)
    const entry = { log, end: read.end, unterminated: read.unterminated }
    this.cache.logs.set(id, entry); this.cache.touch(id)
    return entry
  }

  private warn(id: string, file: string, lines: number): void {
    const key = `${id}/${file}`
    if (this.cache.reported.has(key)) return
    this.cache.reported.add(key)
    this.report(`${lines} damaged line${lines === 1 ? '' : 's'} in chats/${id}/${file} skipped; the rest of the conversation was read.`)
  }

  /** Appends the events `build` returns for the current history, in one write, and applies them. */
  transact<T = void>(id: string, build: (log: ChatLog) => EventBody[] | Promise<EventBody[]> | { events: EventBody[]; value: T } | Promise<{ events: EventBody[]; value: T }>): Promise<T> {
    return this.exclusive(id, async () => {
      const entry = await this.loaded(id)
      const built = await build(entry.log)
      const events = Array.isArray(built) ? built : built.events
      await this.write(id, entry, events)
      return (Array.isArray(built) ? undefined : built.value) as T
    })
  }
  append(id: string, events: EventBody[]): Promise<void> { return this.transact(id, () => events) }

  private async write(id: string, entry: { log: ChatLog; end: number; unterminated: boolean }, bodies: EventBody[]): Promise<void> {
    if (!bodies.length) return
    const at = Date.now(), events = bodies.map(body => ({ ...body, at }) as ChatEvent)
    const text = (entry.unterminated ? '\n' : '') + jsonLines(events)
    // A write that failed may still have reached the file: the history is read again from the file on next use.
    try { await this.files.append(this.file(id, 'events.jsonl'), text) } catch (error) { this.cache.logs.delete(id); throw error }
    entry.unterminated = false
    entry.end += new TextEncoder().encode(text).length
    for (const event of events) entry.log.apply(structuredClone(event))
  }

  /**
   * Saves one change of a chat in order: the messages (only changed positions are appended) and record events in one
   * append, then the chat file (merged with the saved one, see `mergeChatFile`) and the run, each only when it changed.
   */
  commit(id: string, change: { meta?: ChatFile; messages?: readonly AiMessage[]; events?: EventBody[]; run?: ChatRun }): Promise<ChatFile | null> {
    return this.exclusive(id, async () => {
      const entry = await this.loaded(id)
      await this.write(id, entry, [...(change.messages ? entry.log.messageEvents(change.messages) : []), ...(change.events ?? [])])
      let meta: ChatFile | null = null
      if (change.meta) { meta = mergeChatFile(await this.meta(id), change.meta); await this.saveMeta(id, meta) }
      if (change.run) await this.saveRun(id, change.run)
      return meta
    })
  }

  async run(id: string): Promise<ChatRun | null> {
    if (!isChatId(id)) return null
    const text = await this.files.read(this.file(id, 'run.json'))
    if (!text) return null
    try { return JSON.parse(text) as ChatRun } catch { this.warn(id, 'run.json', 1); return null }
  }

  /** The run file is written whole; a run that needs recovery also leaves a marker in `state/running/`, so starting reads only those. */
  private async saveRun(id: string, run: ChatRun): Promise<void> {
    run = { revision: run.revision, state: run.state, runId: run.runId, queue: run.queue, ...(run.currentTurn ? { currentTurn: run.currentTurn } : {}), paused: run.paused, error: run.error, ...(run.question ? { question: run.question } : {}) }
    const text = JSON.stringify(run), previous = this.cache.runs.get(id)
    if (previous?.text === text) return
    const live = runNeedsRecovery(run)
    if (live && previous?.live !== true) await this.files.write(this.marker(id), '')
    await this.files.write(this.file(id, 'run.json'), text)
    if (!live && previous?.live !== false) await this.files.remove(this.marker(id))
    this.cache.runs.set(id, { text, live })
  }
  writeRun(id: string, run: ChatRun): Promise<void> { return this.exclusive(id, () => this.saveRun(id, run)) }

  /** Chats whose last saved run was not settled. */
  async running(): Promise<string[]> {
    return (await this.files.list(`${this.base}/state/running`)).filter(entry => entry.kind === 'file' && isChatId(entry.name)).map(entry => entry.name)
  }
  async clearRunning(id: string): Promise<void> { this.cache.runs.delete(id); await this.files.remove(this.marker(id)) }

  /**
   * This version's entries in the chat's folder when that folder also holds a chat of Assistant 2 (`settings.json`) this
   * chat was not imported from: only these are the chat's. Null when the whole folder is.
   */
  async shared(id: string): Promise<string[] | null> {
    const present = new Set((await this.files.list(this.dir(id))).map(entry => entry.name))
    if (!present.has('settings.json') || (await this.meta(id) as { imported?: { from?: string } } | null)?.imported?.from === `chats/${id}`) return null
    return OWN_ENTRIES.filter(name => present.has(name))
  }

  /**
   * Takes the chat out of every listing by renaming its folder (or what in it is the chat's, see `shared`) into
   * `chats/.deleting/<id>-<uuid>`; its files are then cleaned up from there (see `deleteChatData`), and a cleanup cut
   * short is finished at the next start.
   */
  hide(id: string): Promise<string | null> {
    return this.exclusive(id, async () => {
      const own = await this.shared(id)
      this.invalidate(id)
      const trash = `${this.chatsDir}/.deleting/${id}-${crypto.randomUUID()}`
      for (const name of own ?? []) await this.files.move(`${this.dir(id)}/${name}`, `${trash}/${name}`)
      const moved = own ? own.length ? trash : null : await this.files.move(this.dir(id), trash).then(() => trash, () => null)
      await this.files.remove(this.marker(id))
      return moved
    })
  }
  /** Chat folders whose removal has not finished, with the chat each belonged to. */
  async hidden(): Promise<Array<{ id: string; dir: string }>> {
    return (await this.files.list(`${this.chatsDir}/.deleting`)).filter(entry => entry.kind === 'directory' && entry.name.length > 37).map(entry => ({ id: entry.name.slice(0, -37), dir: `${this.chatsDir}/.deleting/${entry.name}` }))
  }
  /** Removes `chats/.deleting/` once no removal is left in it. */
  async dropEmptyTrash(): Promise<void> {
    const trash = `${this.chatsDir}/.deleting`
    if (await this.files.stat(trash) && !(await this.files.list(trash)).length) await this.files.remove(trash)
  }
  /** The history kept in a chat folder that is no longer listed (one being removed). */
  async logAt(dir: string): Promise<ChatLog> {
    const log = new ChatLog(), read = await readJsonl<ChatEvent>(this.files, `${dir}/events.jsonl`)
    for (const event of read.records) log.apply(event)
    return log
  }
  /** Drops what is kept in memory for the chat; the next read comes from its files. */
  invalidate(id: string): void { this.cache.logs.delete(id); this.cache.metas.delete(id); this.cache.runs.delete(id); this.cache.trajectories.delete(id); this.cache.usage.delete(id) }

  /** Removes the chat's folder at once (hidden first, so a removal cut short never leaves a chat that still lists). */
  async remove(id: string): Promise<void> {
    const trash = await this.hide(id)
    if (trash || !await this.shared(id)) await this.files.remove(trash ?? this.dir(id))
  }

  /**
   * Drops the drafts (uploads for a chat that was never sent) a day after their last upload. Only a folder this store
   * marked as a draft is ever removed: one without the mark, like every chat an older Assistant wrote, stays.
   */
  async sweep(now = Date.now()): Promise<void> {
    for (const entry of await this.files.list(this.chatsDir)) {
      if (entry.kind === 'directory' && isChatId(entry.name) && await this.abandonedDraft(entry.name, now)) await this.remove(entry.name)
    }
  }
  private async abandonedDraft(id: string, now: number): Promise<boolean> {
    const entries = await this.files.list(this.dir(id))
    if (!entries.some(entry => entry.name === DRAFT_FILE) || entries.some(entry => !DRAFT_ENTRIES.has(entry.name))) return false
    const written = await Promise.all([this.dir(id), this.draftFile(id), this.file(id, 'events.jsonl')].map(file => this.files.stat(file)))
    if (now - Math.max(...written.map(value => value?.mtimeMs ?? 0)) <= DRAFT_MS) return false
    const read = await readJsonl<ChatEvent>(this.files, this.file(id, 'events.jsonl'))
    return !read.torn && read.records.every(event => event.type === 'attachment')
  }
}

/** The backend's chat store, acting as `api` when given. */
export function chatStore(api?: OwnerApi, root = REALM_ROOT): ChatStore {
  const backend = backendApi()
  return new ChatStore(hostFiles(api ?? backend), root, chatCache(backend, root), message => backend.rpc.emit('backendError', message))
}
