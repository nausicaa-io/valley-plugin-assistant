import { assistantConfigurationReady } from './api'
import { clampChatTitle } from './types'
import type { SessionSnapshot } from './contracts/execution'
import { transportValue } from './backend/transport'
import { admitTurn } from './backend/engine/responsiveness'
import type { ValleyPluginApi } from './api'
import { resolveGuard, type GuardRuntimeBridge } from '@valley/plugin-sdk'
import type { AiChatSummary, AiChatThread, AiProviderId, AssistantConfig, InboundAttachment } from './types'
import type {
  GuardAuditEntry,
  GuardDangerousMode,
  GuardDecision,
  GuardOverrides,
  GuardPolicy,
  PermissionRequest
} from '@valley/plugin-sdk/guard/types'
import { isWriteFileOperation, PLATFORM_BLOCKED_PATHS } from '@valley/plugin-sdk/guard/types'
import { valleyCancellationOf } from '@valley/plugin-sdk/valleyCancellation'
import { parseModelValue, supportedEfforts } from './models'
import type { RouteResult } from './router'
import { api as runtimeApi, initRuntime } from './runtime'
import { createApprovalOwner } from './approvalOwner'

/**
 * The assistant's runtime engine lives in the host's owner-scoped session
 * runtime. It owns chat threads, the
 * streaming state machine, the Guard approval store, and the remote-channel
 * bridge. Runs are serialized **per chat** (not globally): a turn parked on an
 * approval never freezes other chats or the in-app composer (C8). Views subscribe
 * via `useSyncExternalStore`.
 */
const STORE_KEY = 'assistant.store'
/** Delays between store load attempts; after the configuration loaded, the last one repeats while the load is refused as busy. */
const LOAD_RETRY_MS = [250, 1000, 3000]

/** A refusal that only means "busy right now": the backend's or the host's request bound, or a request that timed out. */
function retryableLoadFailure(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'ASSISTANT_BUSY'
    || /Too many Assistant requests are pending|Too many plugin UI requests|too many pending requests|request timed out/i.test(error instanceof Error ? error.message : String(error))
}
/** A chat listing page the backend did not answer; the list on screen stays as it was. */
class ListingRefused extends Error {}


/** A permissive-but-safe stand-in used only before the real policy has loaded. */
const FALLBACK_GUARD: GuardPolicy = {
  defaultWrite: { decision: 'confirm', allowPreApproval: false },
  tools: {},
  commands: {},
  files: {
    visitMode: 'allow-all-except-blocked',
    defaultRead: { decision: 'allow' },
    defaultWrite: { decision: 'confirm', allowPreApproval: false },
    allowedToVisit: ['**/*'],
    allowedToWrite: ['**/*.md'],
    // The platform hard-blocks verbatim — this used to restate a hand-picked
    // subset, which is the drift `PLATFORM_BLOCKED_PATHS` exists to prevent.
    blocked: [...PLATFORM_BLOCKED_PATHS],
    readOverrides: {},
    writeOverrides: {}
  },
  dangerousMode: { enabled: false, scope: 'off' },
  pluginPresets: {}
}


export interface AssistantSnapshot {
  sessionState?: SessionSnapshot['state']
  contextUsage?: SessionSnapshot['context']
  runningChatCount?: number
  voiceConversationId?: string
  busyChatIds?: string[]
  unreadChatIds?: string[]
  erroredChatIds?: string[]
  ready: boolean
  config: AssistantConfig | null
  threads: AiChatSummary[]
  active: AiChatThread | null
  /** A run is streaming into the *active* thread (drives the thinking indicator). */
  streaming: boolean
  /** Any run is in flight anywhere (foreground or a background channel reply). */
  busy: boolean
  /** The *active* thread has a run in flight (incl. parked on approval) — gates the composer. */
  stopped: boolean
  queuePaused: boolean
  activeBusy: boolean
  streamingText: string
  /** Phase of the active-thread run, for the thinking-label. */
  phase: 'thinking' | 'working'
  lastModel: RouteResult | null
  /** The in-app approval card for the active thread, if one is pending. */
  pending: PermissionRequest | null
  /** Saved permission mode shared by UI and channels. */
  dangerous: GuardDangerousMode | null
  error: string | null
  canGoBack: boolean
  canGoForward: boolean
}

function newThreadId(): string {
  return `chat-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

function titleFrom(text: string): string {
  const t = text.trim().replace(/\s+/g, ' ')
  const compact = t.split(' ').slice(0, 4).join(' ')
  const title = [...compact].slice(0, 32).join('')
  return title + (title.length < t.length ? '…' : '') || 'New chat'
}

interface StableState {
  ready: boolean
  config: AssistantConfig | null
  threads: AiChatSummary[]
  active: AiChatThread | null
  lastModel: RouteResult | null
  error: string | null
}

class AssistantStore {
  readonly api: ValleyPluginApi
  private voiceConversationId?: string
  private sessions = new Map<string, SessionSnapshot>()
  private deliveryErrors = new Map<string, string>()
  private conversationErrors = new Map<string, string>()
  private admissions = new Map<string, Set<AbortController>>()
  private offConversations: (() => void) | null = null
  private offSessions: (() => void) | null = null
  private offBackendErrors: Array<() => void> = []
  private listeners = new Set<() => void>()
  private snap: AssistantSnapshot
  private offProjects: (() => void) | null = null
  private offChannel: (() => void) | null = null
  private offGuard: (() => void) | null = null
  private offConfiguration: (() => void) | null = null
  private pausedMessages = new Set<string>()
  private stoppedChats = new Set<string>()
  /** Chats whose turn ended while another chat was open: blue dot until opened; red when it ended in an error. */
  private unreadChats = new Set<string>()
  private erroredChats = new Set<string>()
  private unsavedThreads = new Map<string, AiChatThread>()
  private configRefresh: Promise<void> | undefined
  private drafts = new Map<string, { text: string; attachments: InboundAttachment[] }>()
  private pendingWork = new Set<Promise<void>>()
  private pendingSaves = new Set<Promise<void>>()
  private threadSaves = new Map<string, Promise<void>>()
  private saveErrors = new Map<string, string>()
  private dirtyThreads = new Map<string, AiChatThread>()
  private failedThreads = new Set<string>()
  private preparing = false
  private disposed = false
  private threadsReload?: Promise<void>
  private threadsStale = false
  private changedChats = new Set<string>()
  private changedChatsRun?: Promise<void>
  private unloadPreparation: Promise<void> | null = null
  private configurationLoaded = false
  private initializationPending = false
  private initializationError: string | undefined
  private initializationRetries = 0
  private initializationRetry: ReturnType<typeof setTimeout> | undefined
  private initializationRetryable = false
  private threadsRetries = 0
  private threadsRetry: ReturnType<typeof setTimeout> | undefined
  private approvals: ReturnType<typeof createApprovalOwner>
  private disposal: Promise<void> | undefined
  /** Per-chat guard narrowing ("Always allow/ask/block here") — persisted to guard-overrides.json. */
  private chatOverrides = new Map<string, GuardOverrides>()
  /** Chat ids whose persisted overrides were already loaded this session (load-once). */
  private loadedOverrides = new Set<string>()
  private chatHistory: string[] = []
  private chatHistoryIndex = -1

  private state: StableState = {
    ready: false,
    config: null,
    threads: [],
    active: null,
    lastModel: null,
    error: null
  }

  /** The live guard runtime the command bus consults (installed on `window`). */
  private guardBridge: GuardRuntimeBridge = {
    resolve: (req) => this.approvals.active() ? resolveGuard(req, this.policy(), {}, this.dangerousState(), Date.now())
      : { decision: 'deny', reason: this.approvals.inactiveReason(), source: 'global-guard', canRememberApproval: false },
    requestApproval: (draft) => this.approvals.command(draft),
    consumeToken: (token, binding) => this.approvals.consumeToken(token, binding),
    audit: (entry) => this.audit(entry)
  }

  constructor(api: ValleyPluginApi) {
    this.api = api
    this.approvals = createApprovalOwner(api, {
      active: () => this.state.ready && !this.preparing && !this.disposed, notify: () => this.notify(),
      error: (error) => { this.state.error = error instanceof Error ? error.message : String(error); this.notify() },
      remember: (request, decision) => this.rememberChoice(request, decision), audit: (entry) => this.audit(entry)
    })
    this.snap = this.build()
    this.offProjects = api.backend.on('projects.changed', value => {
      const event = value as { method: string; id?: string }
      if (event.method !== 'delete' || !event.id) return
      for (const thread of this.unsavedThreads.values()) if (thread.projectId === event.id) delete thread.projectId
      if (this.state.active && this.state.active.projectId === event.id) delete this.state.active.projectId
      void this.reloadThreads().catch(error => { this.state.error = String(error); this.notify() })
    })
    this.offSessions = api.backend.on('session.changed', value => this.acceptSession((value as { session: SessionSnapshot }).session))
    this.offBackendErrors = [
      api.backend.on('delivery.error', value => { const event = value as { conversationId: string; error: string }; this.deliveryErrors.set(event.conversationId, event.error); if (this.state.active?.id !== event.conversationId) this.erroredChats.add(event.conversationId); this.notify() }),
      api.backend.on('configuration.error', value => { const event = value as { path: string; message: string }; this.state.error = `${event.path}: ${event.message}`; this.notify() }),
      api.backend.on('backendError', value => { this.state.error = String(value); this.notify() })
    ]
    this.offConversations = api.backend.on('conversations.changed', value => {
      this.changedChats.add((value as { id: string }).id)
      if (this.changedChatsRun) return
      // One readChat at a time; a burst of changes to the same chat is read once.
      this.changedChatsRun = (async () => {
        for (let id = this.nextChangedChat(); id && !this.disposed; id = this.nextChangedChat()) {
          const result = await api.assistant.readChat(id), thread = result.data?.thread
          if (this.disposed || !thread?.id) continue
          const title = { title: thread.title, titleOrigin: thread.titleOrigin, titleRevision: thread.titleRevision }
          if (this.state.active?.id === id) Object.assign(this.state.active, title)
          const session = this.sessions.get(id)
          if (session?.thread) Object.assign(session.thread, title)
        }
        await this.reloadThreads()
      })().catch(error => { this.changedChats.clear(); this.state.error = String(error); this.notify() }).finally(() => { this.changedChatsRun = undefined })
    })
    this.offConfiguration = api.settings.subscribe(() => {
      if (!this.configurationLoaded && this.initializationError && !this.initializationPending && !this.preparing && !this.disposed) {
        this.whenReady = this.initialize()
      }
    })
    this.whenReady = this.initialize()
  }

  private acceptSession(session: SessionSnapshot): void {
    if (this.disposed || (this.sessions.get(session.conversationId)?.revision ?? -1) > session.revision) return
    const previous = this.sessions.get(session.conversationId)
    // A streaming update arrives without the messages, which it did not change.
    if (!session.thread && previous?.thread) session = { ...session, thread: previous.thread }
    this.sessions.set(session.conversationId, session)
    const settled = (value: SessionSnapshot) => ['IDLE', 'FAILED', 'INTERRUPTED', 'AWAITING_QUESTION', 'AWAITING_APPROVAL'].includes(value.state)
    if (previous && !settled(previous) && settled(session) && this.state.active?.id !== session.conversationId) {
      if (session.state === 'FAILED' || session.state === 'INTERRUPTED' && session.error) this.erroredChats.add(session.conversationId)
      else this.unreadChats.add(session.conversationId)
    }
    if (session.thread && this.state.active?.id === session.conversationId) this.state.active = { ...session.thread, pendingMessages: session.queue.map(turn => ({ id: turn.id, text: turn.text, attachments: turn.attachments })) }
    if (!['IDLE', 'FAILED', 'INTERRUPTED'].includes(session.state)) this.deliveryErrors.delete(session.conversationId)
    if (['IDLE', 'FAILED', 'AWAITING_QUESTION', 'INTERRUPTED'].includes(session.state)) void this.reloadThreads().catch(() => {})
    this.notify()
  }

  whenReady: Promise<void>

  private initialize(): Promise<void> {
    clearTimeout(this.initializationRetry)
    this.initializationRetry = undefined
    this.initializationPending = true
    const previousError = this.initializationError
    const ready = this.init().then(() => {
      if (this.disposed || !this.state.ready) return
      this.initializationError = undefined
      if (previousError && this.state.error === previousError) this.state.error = null
      this.notify()
    }).catch(error => {
      this.initializationError = error instanceof Error ? error.message : String(error)
      this.initializationRetryable = retryableLoadFailure(error)
      this.state.error = this.initializationError
      this.notify()
      throw error
    }).finally(() => {
      this.initializationPending = false
      this.scheduleInitializationRetry()
    })
    void ready.catch(() => {})
    return ready
  }

  private scheduleInitializationRetry(): void {
    if (!this.initializationError || this.initializationPending || this.preparing || this.disposed || this.initializationRetry !== undefined) return
    // Once the configuration loaded, only a load refused as busy or timed out is retried, until it succeeds.
    if (this.configurationLoaded && !this.initializationRetryable) return
    const delay = this.configurationLoaded ? LOAD_RETRY_MS[Math.min(this.initializationRetries, LOAD_RETRY_MS.length - 1)] : LOAD_RETRY_MS[this.initializationRetries]
    if (delay === undefined) return
    this.initializationRetry = setTimeout(() => {
      this.initializationRetry = undefined
      if (this.preparing || this.disposed) return
      this.initializationRetries++
      this.whenReady = this.initialize()
    }, delay)
  }

  subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  getSnapshot = (): AssistantSnapshot => this.snap

  openVoice(openMainTab = true): void {
    if (!this.state.active || this.state.active.source) this.newChat()
    this.voiceConversationId = this.state.active?.id
    if (openMainTab) this.api.workspace.openMainTab()
    this.notify()
  }

  closeVoice(): void {
    this.voiceConversationId = undefined
    this.notify()
  }

  private policy(): GuardPolicy {
    return this.state.config?.guard ?? FALLBACK_GUARD
  }

  private dangerousState(): GuardDangerousMode {
    return this.state.config?.guard.dangerousMode ?? FALLBACK_GUARD.dangerousMode
  }

  /** Rebuild the snapshot from stable state + the per-chat run map (deep-copy active messages). */
  private build(): AssistantSnapshot {
    const activeId = this.state.active?.id
    const session = activeId ? this.sessions.get(activeId) : undefined
    const isSessionBusy = (value: SessionSnapshot) => !['IDLE','FAILED','INTERRUPTED','AWAITING_QUESTION','AWAITING_APPROVAL'].includes(value.state) && !(value.state === 'QUEUED' && value.queue.length > 0 && value.queue.every(turn => turn.admissionPending || turn.editing))
    const sessionBusy = session && isSessionBusy(session)
    const activeStreaming = Boolean(sessionBusy)
    const pending =
      activeId != null
        ? this.approvals.activeRequest(activeId)
        : null
    const threads = new Map(this.state.threads.map(thread => [thread.id, thread]))
    for (const value of this.sessions.values()) {
      const thread = value.thread
      if (!thread || ['IDLE', 'FAILED', 'INTERRUPTED'].includes(value.state)) continue
      const preview = [...thread.messages].reverse().find(message => ['user', 'assistant'].includes(message.role) && message.content && !message.toolCalls?.length)
      threads.set(thread.id, { ...threads.get(thread.id), id: thread.id, title: thread.title, updatedAt: thread.updatedAt, projectId: thread.projectId, source: thread.source, channelId: thread.channelId, channelName: thread.channelName, channelIdentity: thread.channelIdentity, pinned: thread.pinned, preview: (preview?.displayContent || preview?.content || value.queue[0]?.text || '').slice(0, 256) })
    }
    return {
      sessionState: session?.state,
      contextUsage: session?.context ?? null,
      runningChatCount: new Set([...this.sessions.values()].filter(value => !['IDLE', 'FAILED', 'INTERRUPTED', 'QUEUED', 'AWAITING_QUESTION', 'AWAITING_APPROVAL'].includes(value.state)).map(value => value.conversationId)).size,
      voiceConversationId: this.voiceConversationId,
      unreadChatIds: [...this.unreadChats],
      erroredChatIds: [...this.erroredChats],
      busyChatIds: [...new Set([...this.sessions.values()].filter(isSessionBusy).map(value => value.conversationId).concat([...this.admissions.keys()]))],
      ready: this.state.ready,
      config: this.state.config,
      threads: [...threads.values()],
      active: this.state.active ? { ...this.state.active, messages: [...this.state.active.messages] } : null,
      busy: [...this.sessions.values()].some(isSessionBusy) || this.admissions.size > 0,
      activeBusy: Boolean(sessionBusy) || this.admissions.has(activeId ?? '') || this.preparing,
      stopped: session?.state === 'INTERRUPTED' || this.stoppedChats.has(activeId ?? ''),
      queuePaused: session?.paused ?? this.pausedMessages.has(activeId ?? ''),
      streaming: activeStreaming,
      streamingText: activeStreaming ? session?.streamingText ?? '' : '',
      phase: session?.state === 'EXECUTING_TOOLS' ? 'working' : 'thinking',
      lastModel: this.state.lastModel,
      pending,
      dangerous: this.state.config?.guard.dangerousMode ?? null,
      error: session?.error || this.conversationErrors.get(activeId ?? '') || this.deliveryErrors.get(activeId ?? '') || this.state.error || (!this.state.ready ? this.initializationError ?? null : null),
      canGoBack: this.chatHistoryIndex > 0,
      canGoForward: this.chatHistoryIndex < this.chatHistory.length - 1
    }
  }

  private notify(): void {
    this.snap = this.build()
    this.listeners.forEach((cb) => cb())
  }

  private trackWork(work: Promise<void>, conversationId?: string): Promise<void> {
    const tracked = work.catch((error) => {
      const message = error instanceof Error ? error.message : String(error)
      if (conversationId) this.conversationErrors.set(conversationId, message)
      else this.state.error = message
    }).finally(() => {
      this.pendingWork.delete(tracked)
      this.notify()
    })
    this.pendingWork.add(tracked)
    return tracked
  }

  retainedThread(id: string): AiChatThread | undefined {
    const thread = this.unsavedThreads.get(id) ?? this.dirtyThreads.get(id)
    return thread ? structuredClone(thread) : undefined
  }

  saveThread(thread: AiChatThread): Promise<void> {
    if (this.unsavedThreads.has(thread.id) && !thread.messages.length && !thread.pendingMessages?.length) {
      this.unsavedThreads.set(thread.id, thread)
      if (this.state.active?.id === thread.id) this.state.active = thread
      this.notify()
      return Promise.resolve()
    }
    this.unsavedThreads.delete(thread.id)
    const snapshot = structuredClone(thread)
    this.dirtyThreads.set(thread.id, snapshot)
    this.failedThreads.delete(thread.id)
    const previous = this.threadSaves.get(thread.id)
    const saving = (async () => {
      if (previous) {
        await previous.catch(() => undefined)
        const live = this.state.active?.id === thread.id ? this.state.active : thread
        if (live.configurationRevision !== undefined) Object.assign(snapshot, { configurationRevision: live.configurationRevision, configurationHash: live.configurationHash, instructionsPath: live.instructionsPath })
      }
      try {
        const result = await this.api.assistant.saveChat(snapshot)
        if (!result.ok) throw new Error(result.error || 'Assistant chat save failed')
        if (result.data?.configurationRevision !== undefined) {
          const saved = { configurationRevision: result.data.configurationRevision, configurationHash: result.data.configurationHash, instructionsPath: result.data.instructionsPath }
          Object.assign(thread, saved)
          if (this.state.active?.id === thread.id && this.state.active !== thread) Object.assign(this.state.active, saved)
          if (this.state.active?.id === thread.id) this.notify()
        }
        if (this.dirtyThreads.get(thread.id) === snapshot) this.dirtyThreads.delete(thread.id)
        const failed = this.saveErrors.get(thread.id)
        this.saveErrors.delete(thread.id)
        if (failed !== undefined && this.conversationErrors.get(thread.id) === failed) { this.conversationErrors.delete(thread.id); this.notify() }
      } catch (error) {
        if (this.dirtyThreads.get(thread.id) === snapshot) this.failedThreads.add(thread.id)
        const message = error instanceof Error ? error.message : String(error)
        this.saveErrors.set(thread.id, message)
        this.conversationErrors.set(thread.id, message)
        throw error
      }
    })()
    this.pendingSaves.add(saving)
    this.threadSaves.set(thread.id, saving)
    const settle = (): void => { this.pendingSaves.delete(saving); if (this.threadSaves.get(thread.id) === saving) this.threadSaves.delete(thread.id) }
    void saving.then(settle, settle)
    return saving
  }

  prepareUnload(): Promise<void> {
    if (!this.unloadPreparation) {
      this.unloadPreparation = this.flushForUnload().finally(() => { this.unloadPreparation = null })
    }
    return this.unloadPreparation
  }

  private async flushForUnload(): Promise<void> {
    this.preparing = true
    clearTimeout(this.initializationRetry)
    this.initializationRetry = undefined
    this.approvals.pause()
    this.notify()
    const retry = [...this.dirtyThreads.values()].filter((thread) => this.failedThreads.has(thread.id))
    try {
      // A load that was only refused as busy or timed out holds nothing to save; it resumes after a cancelled unload.
      try { await this.whenReady } catch (error) { if (this.configurationLoaded && !retryableLoadFailure(error)) throw error }
      while (this.pendingWork.size || this.pendingSaves.size) await Promise.allSettled([...this.pendingWork, ...this.pendingSaves])
      for (const thread of retry) {
        if (this.dirtyThreads.get(thread.id) === thread) await this.saveThread(thread)
      }
      await this.approvals.drain()
      if (this.dirtyThreads.size) throw new Error(this.state.error || 'Assistant chat save failed')
    } catch (error) {
      this.resumeAfterUnloadCancellation()
      throw error
    }
  }

  resumeAfterUnloadCancellation(): void {
    if (!this.preparing || this.disposed) return
    this.preparing = false
    this.approvals.resume()
    this.notify()
    if (!this.configurationLoaded && !this.initializationPending && !this.initializationError) this.whenReady = this.initialize()
    else this.scheduleInitializationRetry()
  }

  hasUserSelection = false

  private async init(): Promise<void> {
    await assistantConfigurationReady(this.api)
    if (this.disposed || this.preparing) return
    this.configurationLoaded = true
    await this.reloadConfig()
    // A refused listing fails the load so that it is retried; it never reads as "No conversations yet."
    await this.loadThreads().catch(error => { if (!(error instanceof ListingRefused) || retryableLoadFailure(error)) throw error })
    if (!this.hasUserSelection) {
      if (this.state.threads[0]) await this.openChat(this.state.threads[0].id, false, true)
      else this.newChat(undefined, false)
      if (this.state.active) this.pushChatHistory(this.state.active.id)
    }
    if (this.disposed) return
    await this.approvals.recover()
    if (this.disposed) return
    // Install the guard runtime so the command bus can gate autonomous dispatch.
    this.offGuard = this.api.guard.registerRuntime(this.guardBridge)
    this.state.ready = true
    this.notify()
    // Auto-start enabled channels (e.g. Telegram) so inbound messages work at once.
    if (!this.preparing && !this.disposed) void this.api.channels.list()
  }

  async reloadConfig(): Promise<void> {
    if (this.configRefresh) return this.configRefresh
    this.configRefresh = (async () => {
      const res = await this.api.assistant.getConfig()
      if (!res.ok || !res.data) throw new Error(res.error || 'Assistant configuration unavailable')
      this.state.config = res.data
      this.notify()
    })().finally(() => { this.configRefresh = undefined })
    return this.configRefresh
  }

  /** Refreshes the chat list. A listing refused as busy or timed out keeps the current list and is read again later
   *  (one pending retry, backing off), so a burst of changes never blanks the list. */
  reloadThreads(): Promise<void> {
    return this.loadThreads().catch(error => {
      if (!(error instanceof ListingRefused)) throw error
      if (!retryableLoadFailure(error) || this.disposed || this.threadsRetry !== undefined) return
      const delay = LOAD_RETRY_MS[Math.min(this.threadsRetries++, LOAD_RETRY_MS.length - 1)]
      this.threadsRetry = setTimeout(() => { this.threadsRetry = undefined; if (!this.disposed) void this.reloadThreads() }, delay)
    })
  }

  /** One listChats at a time: requests made while it runs share a single later reload, so event bursts cannot pile up
   *  page calls past the UI channel limit, and every caller still sees a list read after its request. A refused page
   *  rejects and leaves the current list in place. */
  private loadThreads(): Promise<void> {
    if (this.threadsReload) { this.threadsStale = true; return this.threadsReload }
    const reload = async (): Promise<void> => {
      try {
        do {
          this.threadsStale = false
          const threads = new Map<string, AiChatSummary>()
          let cursor: string | undefined
          do {
            const res = await this.api.assistant.listChats(cursor)
            if (!res.ok) throw new ListingRefused(res.error || 'Assistant chats are unavailable')
            for (const chat of res.data?.chats ?? []) threads.set(chat.id, chat)
            cursor = res.data?.cursor
          } while (cursor && !this.disposed)
          this.state.threads = [...threads.values()].sort((a, b) => b.updatedAt - a.updatedAt)
          this.threadsRetries = 0
          this.notify()
        } while (this.threadsStale && !this.disposed)
      } finally { this.threadsReload = undefined; this.threadsStale = false }
    }
    return this.threadsReload = reload()
  }
  private nextChangedChat(): string | undefined {
    const id = this.changedChats.values().next().value
    if (id !== undefined) this.changedChats.delete(id)
    return id
  }

  /** A new in-app chat, seeded from the Chat settings' defaults for new chats. */
  newChat(projectId?: string, userInitiated = true): void {
    this.voiceConversationId = undefined
    if (userInitiated) this.hasUserSelection = true
    const now = Date.now()
    const settings = this.api.settings.get()
    const profileId = typeof settings.defaultProfileId === 'string' ? settings.defaultProfileId.trim() : ''
    const defaultModel = typeof settings.defaultModel === 'string' ? settings.defaultModel : ''
    this.state.active = {
      id: newThreadId(),
      title: 'New chat', titleOrigin: 'fallback',
      ...(projectId ? { projectId } : {}),
      createdAt: now,
      updatedAt: now,
      model: parseModelValue(defaultModel, this.state.config?.connections ?? []),
      messages: [],
      ...(profileId ? { profileId } : {})
    }
    this.unsavedThreads.set(this.state.active.id, this.state.active)
    this.state.lastModel = null
    this.state.error = null
    this.pushChatHistory(this.state.active.id)
    this.notify()
  }

  async setProject(projectId?: string): Promise<void> {
    const thread = this.state.active
    if (!thread) return
    if (projectId) await this.api.backend.call('projects.request', { method: 'context', payload: { id: projectId } })
    thread.projectId = projectId
    await this.saveThread(thread)
    await this.reloadThreads()
  }

  async openChat(id: string, recordHistory = true, failRefusal = false): Promise<boolean> {
    if (id !== this.state.active?.id) this.voiceConversationId = undefined
    this.unreadChats.delete(id); this.erroredChats.delete(id)
    if (recordHistory) this.hasUserSelection = true
    // If this thread is mid-run, show the live in-memory copy (stays in sync).
    const session = this.sessions.get(id)
    const live = session && !['IDLE', 'FAILED', 'INTERRUPTED'].includes(session.state) ? session : undefined
    const thread = live?.thread ?? this.unsavedThreads.get(id) ?? this.dirtyThreads.get(id)
    if (thread) {
      this.state.active = live ? { ...thread, pendingMessages: live.queue.map(turn => ({ id: turn.id, text: turn.text, attachments: turn.attachments })) } : thread
      if (recordHistory) this.pushChatHistory(id)
      this.notify()
      return true
    }
    const res = await this.api.assistant.readChat(id)
    if (res.data?.thread?.id) {
      if (res.data.thread.pendingMessages?.length) this.pausedMessages.add(id)
      this.state.active = res.data.thread
      const session = await this.api.backend.call<SessionSnapshot | null>('session.snapshot', { conversationId: id })
      if (session) this.acceptSession(session)
      if (recordHistory) this.pushChatHistory(id)
      this.notify()
      return true
    }
    if (failRefusal && !res.ok && retryableLoadFailure(res.error)) throw new Error(res.error)
    return false
  }

  private pushChatHistory(id: string): void {
    if (this.chatHistory[this.chatHistoryIndex] === id) return
    this.chatHistory = [...this.chatHistory.slice(0, this.chatHistoryIndex + 1), id].slice(-20)
    this.chatHistoryIndex = this.chatHistory.length - 1
  }

  goBack(): Promise<boolean> {
    return this.goChatHistory(-1)
  }

  goForward(): Promise<boolean> {
    return this.goChatHistory(1)
  }

  private async goChatHistory(delta: -1 | 1): Promise<boolean> {
    const nextIndex = this.chatHistoryIndex + delta
    if (nextIndex < 0 || nextIndex >= this.chatHistory.length) return false
    if (!await this.openChat(this.chatHistory[nextIndex], false)) throw new Error(this.api.ui.t('assistant.surface.missing'))
    this.chatHistoryIndex = nextIndex
    this.notify()
    return true
  }

  async renameChat(id: string, value: string): Promise<void> {
    const title = clampChatTitle(value)
    if (!title) return
    const draft = this.unsavedThreads.get(id)
    if (draft) {
      await this.saveThread({ ...draft, title, titleOrigin: 'manual', titleRevision: (draft.titleRevision ?? 0) + 1 })
      return
    }
    const result = await this.api.assistant.renameChat(id, title)
    if (!result.ok) throw new Error(result.error || 'Assistant chat rename failed')
    const renamed = (thread: AiChatThread): AiChatThread => ({ ...thread, ...(thread.source ? { channelIdentity: thread.channelIdentity || thread.title } : {}), title })
    const dirty = this.dirtyThreads.get(id)
    if (dirty) {
      this.dirtyThreads.set(id, renamed(dirty))
      this.failedThreads.add(id)
    }
    if (this.state.active?.id === id && this.state.active) {
      this.state.active = renamed(this.state.active)
    }
    await this.reloadThreads()
  }

  async setPinned(id: string, pinned: boolean): Promise<void> {
    const draft = this.unsavedThreads.get(id)
    if (draft) { await this.saveThread({ ...draft, pinned }); return }
    const result = await this.api.assistant.setChatPinned(id, pinned)
    if (!result.ok) throw new Error(result.error || 'Assistant chat update failed')
    const dirty = this.dirtyThreads.get(id)
    if (dirty) {
      this.dirtyThreads.set(id, { ...dirty, pinned })
      this.failedThreads.add(id)
    }
    if (this.state.active?.id === id) this.state.active = { ...this.state.active, pinned }
    await this.reloadThreads()
  }

  private async clearSavedThread(id: string): Promise<void> {
    const result = await this.api.assistant.clearChat(id)
    if (!result.ok) throw new Error(result.error || 'Assistant chat clear failed')
    this.sessions.delete(id)
    this.dirtyThreads.delete(id)
    this.failedThreads.delete(id)
  }

  async clearChat(id: string): Promise<void> {
    const draft = this.unsavedThreads.get(id)
    if (draft) { this.drafts.delete(id); draft.messages = []; draft.pendingMessages = []; this.notify(); return }
    await this.clearSavedThread(id)
    if (this.state.active?.id === id && this.state.active) {
      this.state.active = { ...this.state.active, messages: [] }
      this.notify()
    }
    await this.reloadThreads()
  }

  async deleteChat(id: string): Promise<void> {
    this.stop(id)
    if (this.unsavedThreads.delete(id)) {
      this.drafts.delete(id)
      if (this.state.active?.id === id) this.newChat()
      return
    }
    const result = await this.api.assistant.deleteChat(id)
    if (!result.ok) throw new Error(result.error || 'Assistant chat delete failed')
    this.sessions.delete(id)
    this.dirtyThreads.delete(id)
    this.failedThreads.delete(id)
    if (this.state.active?.id === id) this.newChat()
    await this.reloadThreads()
  }

  setReasoningEffort(effort?: import('./types').ReasoningEffort): void {
    if (!this.state.active) return
    this.state.active.reasoningEffort = effort
    this.notify()
    void this.saveThread(this.state.active).catch(() => this.notify())
  }

  setModelOverride(model: { provider: AiProviderId; model: string; connectionId?: string } | null): void {
    if (this.state.active) {
      this.state.active.model = model
      if (!supportedEfforts(model, this.state.config?.connections).includes(this.state.active.reasoningEffort!)) this.state.active.reasoningEffort = undefined
      this.notify()
      void this.saveThread(this.state.active).catch(() => this.notify())
    }
  }

  // ── Guard approvals ──────────────────────────────────────────────────────

  /** The user's choice on an in-app approval card. */
  respond(requestId: string, action: 'allow-once' | 'skip' | 'always-allow' | 'always-ask' | 'block'): void {
    this.approvals.respond(requestId, action)
  }

  /** Persist a session-scoped per-chat narrowing for a remembered choice. */
  private async rememberChoice(req: PermissionRequest, decision: GuardDecision) {
    const ov: GuardOverrides = { ...(this.chatOverrides.get(req.chatId) ?? {}) }
    const { kind, id, path, fileOperation } = req.target
    if (kind === 'tool' && id) ov.tools = { ...ov.tools, [id]: { decision } }
    else if (kind === 'command' && id) ov.commands = { ...ov.commands, [id]: { decision } }
    else if (kind === 'file' && path) {
      if (isWriteFileOperation(fileOperation ?? 'write')) ov.fileWriteOverrides = { ...ov.fileWriteOverrides, [path]: { decision } }
      else ov.fileReadOverrides = { ...ov.fileReadOverrides, [path]: { decision } }
    }
    // Persist beside the chat so the choice survives a reload/restart (spec §4.4).
    const saved = await this.api.assistant.saveGuardOverrides(req.chatId, ov)
    if (saved.ok && this.approvals.active()) {
      this.chatOverrides.set(req.chatId, ov)
      this.loadedOverrides.add(req.chatId)
    }
    return saved
  }

  private audit(entry: GuardAuditEntry): void {
    void this.api.assistant.appendGuardAudit(entry).catch(() => {})
  }

  interruptVoice(): void {
    if (this.state.active) void this.api.backend.call('session.interruptVoice', { conversationId: this.state.active.id })
  }

  // Sealed test fixtures only (sealedTestCommands.ts): drops the renderer copy of a session the backend already forgot.
  async forgetSession(id: string): Promise<void> {
    this.sessions.delete(id); this.unreadChats.delete(id); this.erroredChats.delete(id); this.stoppedChats.delete(id); this.pausedMessages.delete(id); this.deliveryErrors.delete(id)
    await this.reloadThreads()
    if (this.state.active?.id === id) await this.openChat(id, false)
    this.notify()
  }

  stop(id = this.state.active?.id): void {
    if (id) for (const admission of this.admissions.get(id) ?? []) admission.abort()
    if (id && this.sessions.has(id)) { void this.api.backend.call('session.stop', { conversationId: id }); return }
    if (id) { this.stoppedChats.add(id); this.pausedMessages.add(id); this.approvals.cancelChat(id) }
    this.notify()
  }

  async startPlanning(target?: AiChatThread): Promise<void> {
    if (!target && (!this.state.active || this.state.active.source)) this.newChat()
    const thread = target ?? this.state.active!
    thread.mode = 'plan'
    if (this.sessions.has(thread.id)) await this.api.backend.call('session.mode', { conversationId: thread.id, mode: 'plan' })
    await this.saveThread(thread)
    this.notify()
  }

  async changePlan(id: string): Promise<void> {
    const thread = this.state.active
    if (!thread || thread.plan?.id !== id) return
    await this.api.backend.call('session.mode', { conversationId: thread.id, mode: 'plan' })
  }

  async implementPlan(id: string): Promise<void> {
    const thread = this.state.active, plan = thread?.plan
    if (!thread || !plan || plan.id !== id || plan.status !== 'review') return
    await this.api.backend.call('plan.approve', { conversationId: thread.id, planId: plan.id, revision: plan.revision, artifactHash: plan.artifactHash, instructionSnapshotId: plan.instructionSnapshotId })
  }

  /** Send a message from the in-app chat UI. A read-only remote thread starts a fresh chat. */
  send(text: string, attachments?: InboundAttachment[], submissionId: string = crypto.randomUUID(), origin?: 'voice'): Promise<void> {
    if (this.preparing || this.disposed || (!text.trim() && !attachments?.length)) return Promise.resolve()
    if (!this.state.active || this.state.active.source) this.newChat()
    const thread = this.state.active!
    this.conversationErrors.delete(thread.id)
    const controller = new AbortController(), admissions = this.admissions.get(thread.id) ?? new Set<AbortController>()
    admissions.add(controller); this.admissions.set(thread.id, admissions); this.notify()
    return this.trackWork(admitTurn(async admission => {
      await admission.step('loading conversation settings', () => this.whenReady)
      if (text.trim() === '/plan') { await this.startPlanning(thread); return }
      // /clear stops this chat's other admissions, never the one carrying the /clear itself.
      if (text.trim() === '/clear') { admissions.delete(controller); await this.clearActive(thread); return }
      if (!thread.messages.length && thread.titleOrigin !== 'manual') { thread.title = titleFrom(text.trim() || attachments?.map(item => item.fileName).join(', ') || 'New chat'); thread.titleOrigin = 'fallback' }
      const session = await admission.step('submitting the instruction', () => this.api.backend.callOperation<SessionSnapshot>('session.submit', transportValue({ id: submissionId, conversationId: thread.id, text: text.trim(), attachments, thread, origin }), { cancellation: valleyCancellationOf(controller) }))
      this.unsavedThreads.delete(thread.id)
      this.acceptSession(session)
    }, controller.signal).catch(error => { controller.abort(); throw error }).finally(() => { admissions.delete(controller); if (!admissions.size) this.admissions.delete(thread.id) }), thread.id)
  }

  getDraft(id: string): { text: string; attachments: InboundAttachment[] } {
    return this.drafts.get(id) ?? { text: '', attachments: [] }
  }

  setDraft(id: string, text: string, attachments: InboundAttachment[]): void {
    this.drafts.set(id, { text, attachments })
  }

  setQueueEditing(id: string, editing: boolean): void {
    const conversationId = this.state.active?.id
    if (conversationId) void this.api.backend.call('session.queue', { conversationId, turnId: id, patch: { editing } })
  }
  async editQueued(id: string, text: string): Promise<void> {
    if (this.state.active) await this.api.backend.call('session.queue', { conversationId: this.state.active.id, turnId: id, patch: { text } })
  }
  async removeQueued(id: string): Promise<void> {
    if (this.state.active) await this.api.backend.call('session.queue', { conversationId: this.state.active.id, turnId: id, patch: { remove: true } })
  }
  async resumeQueue(): Promise<void> {
    if (this.state.active) await this.api.backend.call('session.resume', { conversationId: this.state.active.id })
  }
  async steerQueued(id: string): Promise<void> {
    if (this.state.active) await this.api.backend.call('session.steer', { conversationId: this.state.active.id, turnId: id })
  }

  /**
   * Speak into a mirrored remote conversation **as the bot** — no model call.
   * The text goes out over the channel first, and only a delivered message is
   * appended to the mirror, so a failed send never leaves a phantom line the
   * remote side never saw. It lands as an `assistant` message because that is
   * what the bot said: it renders on the bot's side and stays in the model's
   * context for the next inbound turn.
   */
  sendAsChannel(text: string): Promise<void> {
    if (this.preparing || this.disposed) return Promise.resolve()
    return this.trackWork(this.sendChannelMessage(text))
  }

  private async sendChannelMessage(text: string): Promise<void> {
    const trimmed = text.trim()
    const thread = this.state.active
    if (!trimmed || !thread?.source || !thread.channelId || !thread.chatRef) return
    try {
      const session = await this.api.backend.call<SessionSnapshot>('session.channelSend', { id: crypto.randomUUID(), conversationId: thread.id, text: trimmed })
      this.acceptSession(session)
      this.conversationErrors.delete(thread.id)
      await this.reloadThreads()
    } catch (error) {
      this.conversationErrors.set(thread.id, error instanceof Error ? error.message : String(error))
    }
    this.notify()
  }

  /**
   * A tapped quiz answer button. Sends the choice value as the user's reply through
   * the backend session, so its turn uses the single host approval path.
   */
  answerQuiz(value: string): Promise<void> {
    if (this.preparing || this.disposed) return Promise.resolve()
    return this.send(value)
  }

  /**
   * In-app `/clear`: wipe the active chat's messages but keep its id + saved
   * `memory.jsonl`, so the next turn starts fresh yet still remembers facts.
   */
  async clearActive(target?: AiChatThread): Promise<void> {
    const active = target ?? this.state.active
    if (!active) return
    this.stop(active.id)
    await this.clearSavedThread(active.id)
    active.messages = []
    this.state.lastModel = null
    this.notify()
    await this.reloadThreads()
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal
    this.disposed = true
    for (const admissions of this.admissions.values()) for (const admission of admissions) admission.abort()
    clearTimeout(this.initializationRetry)
    this.initializationRetry = undefined
    clearTimeout(this.threadsRetry)
    this.threadsRetry = undefined
    this.approvals.pause()
    this.offSessions?.(); this.offSessions = null
    for (const off of this.offBackendErrors) off()
    this.offBackendErrors = []
    this.offConversations?.(); this.offConversations = null
    this.offProjects?.(); this.offProjects = null
    this.offChannel?.()
    this.offChannel = null
    this.offGuard?.()
    this.offGuard = null
    this.offConfiguration?.(); this.offConfiguration = null
    this.listeners.clear()
    const approvals = this.approvals.dispose()
    return this.disposal = Promise.allSettled([this.whenReady, approvals]).then(async () => {
      while (this.pendingWork.size || this.pendingSaves.size) await Promise.allSettled([...this.pendingWork, ...this.pendingSaves])
      await approvals
    })
  }
}

export function getStore(api: ValleyPluginApi): AssistantStore {
  initRuntime(api)
  const holder = api.runtime.getOrCreate<{ current: AssistantStore | null }>(STORE_KEY, () => ({ current: null }))
  if (!holder.current) holder.current = new AssistantStore(api)
  return holder.current
}

export function disposeStore(api = runtimeApi, expected?: AssistantStore): Promise<void> {
  const holder = api.runtime.getOrCreate<{ current: AssistantStore | null }>(STORE_KEY, () => ({ current: null }))
  const disposed = (expected ?? holder.current)?.dispose() ?? Promise.resolve()
  if (!expected || holder.current === expected) holder.current = null
  return disposed
}
