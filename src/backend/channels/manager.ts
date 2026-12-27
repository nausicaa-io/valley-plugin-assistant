import type { PluginBackendOperationContext } from '@valley/plugin-sdk'
type OwnerApi = PluginBackendOperationContext['api']
import type { ConfigurationApi } from '../configuration/documents'
import { importAttachment, findAttachment } from '../attachments'
import { t, backendApi, REALM_ROOT } from '../runtime'
import path from 'path-browserify'
import type { ChannelsInfo, ChannelInfo, ChannelMessage, CustomCommand, RoutingConfig } from '../../types'
import type { GuardOverrides } from '@valley/plugin-sdk/guard/types'
import { capitalize } from '@valley/plugin-sdk/normalize'
import { emitDriverEvent } from '../runtime'
import { withBackgroundOperation } from '../runtime'
import { normalizeCommands } from '../commandConfig'
import { channelKey, channelSecretKey, deleteSecret, getCredential, hasSecret, secretState } from '../secrets'
import { createTelegramChannel, openTelegramFile } from './telegram'
import { createWhatsAppChannel, openWhatsAppMedia, DEFAULT_WHATSAPP_GRAPH_VERSION, DEFAULT_WHATSAPP_WEBHOOK_PORT, whatsappLocalCallbackUrl } from './whatsapp'
import type { ChannelButton, ChannelInboundMessage, ChannelLifecycleEvent, ChannelRuntimeConfig, InboundDownload, MessagingChannel } from './types'
import type { MessageContent, MessageDestination } from '../../contracts/channel'
import { dispatchTelegram } from './adapters/telegram'
import { dispatchWhatsApp } from './adapters/whatsapp'
import { InboundMediaQueue } from './ingestionQueue'
import { ChannelActions, ChannelChoices, type ChannelActor, type PlanChannelAction } from './actions'
import { channelStore } from '../persistence/channelStore'
import { replyWindowOpen } from './bus'
import { channelConfigurationRevisions, readChannelConfigurations, writeChannelConfigurations } from '../configuration/channels'
import { effectiveSettings } from '../configuration/settings'
import { listSkills, skillEntry } from '../skills'
import { readCommands } from '../store'
import { telegramMenu } from '../../commands/registry'
import { channelCapabilities } from './capabilities'
import { DeliveryRejected } from './deliveryQueue'
import { acceptsSender } from './senders'
import { ChannelAccess } from './access'
import { isApprovalPress } from './approvalRoute'
import { parseQuestionCallback } from '../../questions'
import type { ChannelDispatchAttachment } from './mediaProbe'

export interface ChannelRuntimeBinding {
  onInbound(channelId: string, message: ChannelInboundMessage): Promise<void>
  onLifecycle(channelId: string, event: ChannelLifecycleEvent): Promise<void>
  onAction?(channelId: string, action: PlanChannelAction, actor: ChannelActor): Promise<void>
  /** A press on an answer button (`q:<id>:<option>`): it answers only its question, never a plan or a guarded action. */
  onQuestionPress?(channelId: string, message: ChannelInboundMessage): Promise<void>
  /** A press on a button of one of Valley's approvals (`apr:<id>:<answer>`); whether it counts is the host's decision. */
  onApprovalPress?(channelId: string, message: ChannelInboundMessage): Promise<void>
}

/**
 * Registry + lifecycle for remote messaging channels. An adapter *type* (e.g.
 * `'telegram'`) registers one **factory**; the user can then create any number
 * of named **instances** of that type (each its own bot/connection with its own
 * token + allow-list). Adding a new adapter (e.g. WhatsApp) is a one-line
 * `registerFactory()`. The manager resolves tokens from safeStorage, persists
 * per-instance config (type + name + allow-list + enabled) in linked Markdown notes, auto-starts enabled instances
 * (`ensureStarted`, called by every driver method), and fans every inbound
 * message out over the channel-agnostic `channels`/`message` driver event.
 */
interface ChannelConfig {
  type: string
  name: string
  allowFrom: string[]
  enabled: boolean
  /** Default personality (profile) id for this connection's chats. */
  defaultProfile?: string
  /** Realm-relative path to a markdown system-prompt file used directly by this connection. */
  instructionsPath?: string
  /** Optional per-channel routing override (the `channel` layer in routing precedence). */
  defaultRouting?: RoutingConfig
  /** Channel-level guard narrowing (the `channel` layer in the resolver — narrow-only). */
  guard?: GuardOverrides
  /** Custom slash-commands shared by every chat on this connection. */
  commands?: CustomCommand[]
  phoneNumberId?: string
  graphVersion?: string
  webhookPort?: number
  publicCallbackUrl?: string
}
type ChannelsFile = Record<string, ChannelConfig>

/** The non-secret per-channel config a caller may patch (allow-list + routing/guard defaults). */
export interface ChannelConfigPatch {
  name?: string
  allowFrom?: string[]
  defaultProfile?: string | null
  instructionsPath?: string | null
  defaultRouting?: RoutingConfig | null
  guard?: GuardOverrides | null
  commands?: CustomCommand[] | null
  phoneNumberId?: string | null
  graphVersion?: string | null
  webhookPort?: number | null
  publicCallbackUrl?: string | null
}

type ChannelFactory = (id: string, name: string) => MessagingChannel

function newInstanceId(type: string): string {
  return `${type}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

/**
 * Telegram's native "/" menu: the registry's channel commands, then the skills a channel chat can run, the connection's own
 * commands and the user's custom commands (`commands/<name>.md`), in the order of the composer's slash menu. A channel chat
 * has no project, so skills that need one are left out.
 */
export async function channelCommandMenu(realmRoot: string, api?: OwnerApi, connection: CustomCommand[] = []): Promise<{ command: string; description: string }[]> {
  const owner = api ?? backendApi()
  const settings = await effectiveSettings(realmRoot, owner)
  const [{ skills }, custom] = await Promise.all([listSkills(realmRoot, settings.disabledSkills, owner), readCommands(realmRoot, owner)])
  return telegramMenu(skills.filter(skill => skill.enabled && skill.userInvocable && !skill.requires.includes('project')).map(skillEntry), [...connection, ...custom], t)
}

class ChannelManager {
  /** Adapter factories keyed by type — one per kind of channel. */
  private factories = new Map<string, ChannelFactory>()
  private endpointHosts = new Map<string, string[]>()
  /** Live channel instances keyed by instance id (rebuilt from config). */
  private instances = new Map<string, MessagingChannel>()
  private deferredConfiguration = new Map<string, string>()
  private generation = 0
  private registrations = new Set<Promise<unknown>>()
  private runtime?: ChannelRuntimeBinding
  private mediaQueue?: InboundMediaQueue
  private actions?: ChannelActions
  private enabledListeners = new Set<(enabled: number) => void>()
  /** Why no connection may start until the next start of the backend; undefined when they may. */
  private held?: string
  /** The command menu last registered per channel, so an unchanged menu is never sent again. */
  private menus = new Map<string, string>()
  /** The allow-list each running connection reads: pairing adds to it in place, so nobody has to restart the connection. */
  private live = new Map<string, { root: string; allowFrom: string[] }>()
  readonly access = new ChannelAccess({
    allow: (id, ids) => this.addSenders(this.live.get(id)?.root ?? REALM_ROOT, id, ids),
    reply: async (id, message, text) => { await this.dispatch(await this.origin(id, message), { type: 'text', text, format: 'plain' }) },
    changed: id => emitDriverEvent('channels', 'channels.access', { channelId: id })
  })

  /** The chat a message came from, as a destination for an answer that belongs to no conversation. */
  private async origin(id: string, message: ChannelInboundMessage): Promise<MessageDestination> {
    const kind = this.instances.get(id)?.type ?? (await this.readConfig(REALM_ROOT))[id]?.type
    if (kind !== 'telegram' && kind !== 'whatsapp') throw new Error(t('assistant.backend.unknownChannel', { value: id }))
    return { kind, conversationId: `channel:${id}:${message.chatRef}`, channelId: id, chatRef: message.chatRef, topicId: message.topicId, chatType: message.chatType, ...(message.providerMessageId && !message.data ? { replyToMessageId: message.providerMessageId } : {}) }
  }

  /** Adds ids to a connection's allow-list, on disk and for the running connection. */
  private async addSenders(realmRoot: string, id: string, ids: string[], again = true): Promise<void> {
    const file = await this.readConfig(realmRoot), cfg = file[id]
    if (!cfg) throw new Error(t('assistant.backend.unknownChannel', { value: id }))
    const missing = ids.filter(value => !cfg.allowFrom.some(entry => entry.trim() === value))
    if (missing.length) {
      cfg.allowFrom = [...cfg.allowFrom, ...missing]
      try { await this.writeConfig(realmRoot, file, channelConfigurationRevisions(file)) } catch (error) {
        // Settings saved in between: the list is read again, so neither change is lost.
        if (!again || (error as { code?: string }).code !== 'REVISION_CONFLICT') throw error
        return this.addSenders(realmRoot, id, ids, false)
      }
    }
    const running = this.live.get(id)
    if (running) running.allowFrom.push(...ids.filter(value => !running.allowFrom.some(entry => entry.trim() === value)))
    emitDriverEvent('channels', 'channels.changed', {})
  }

  /** Registers the command menu again on every running channel whose menu changed (skills or custom commands added, removed, switched). */
  async syncCommandMenus(realmRoot: string): Promise<void> {
    const file = await this.readConfig(realmRoot)
    for (const [id, channel] of this.instances) {
      if (!channel.registerCommands) continue
      const menu = await channelCommandMenu(realmRoot, undefined, file[id]?.commands), text = JSON.stringify(menu)
      if (this.menus.get(id) === text) continue
      const token = await this.credential(realmRoot, id).catch(() => null)
      if (!token) continue
      this.menus.set(id, text)
      await channel.registerCommands(token, menu).catch(error => { this.menus.delete(id); channel.lastError = error instanceof Error ? error.message : String(error) })
    }
  }

  /**
   * Reports how many channels are enabled after every configuration read: the backend holds its keep-alive while any is
   * on, so the host restarts it at launch and never hibernates it (GODS G6); with none it may sleep until a call.
   */
  onEnabledChange(listener: (enabled: number) => void): () => void {
    this.enabledListeners.add(listener)
    return () => { this.enabledListeners.delete(listener) }
  }

  /** Keeps every connection from starting, whoever asks for it, and gives `reason` as its error; no reason lifts it. */
  hold(reason?: string): void { this.held = reason }

  bindRuntime(runtime: ChannelRuntimeBinding): void {
    if (this.mediaQueue) throw new Error('Channel runtime is already bound')
    this.runtime = runtime
    this.actions = new ChannelActions(channelStore())
    this.mediaQueue = new InboundMediaQueue(channelStore(), {
      download: async (id, media, signal) => {
        const config = (await this.readConfig('/realm'))[id]
        if (!config?.enabled) throw new Error('Channel is disabled')
        const token = await this.credential('/realm', id)
        if (!token) throw new Error('Channel credential is unavailable')
        const maxBytes = Math.min((await effectiveSettings('/realm')).importMaxBytes, media.provider === 'telegram' ? 20 * 1024 * 1024 : channelCapabilities.whatsapp.media?.[media.metadata.media]?.maxBytes ?? 16 * 1024 * 1024)
        if (media.provider === 'telegram' && config.type === 'telegram') return { response: await openTelegramFile(token, media.mediaId, signal), fileName: media.fileName, mime: media.mime, maxBytes }
        if (media.provider === 'whatsapp' && config.type === 'whatsapp') return { ...await openWhatsAppMedia(token, config.graphVersion ?? DEFAULT_WHATSAPP_GRAPH_VERSION, media, signal), maxBytes }
        throw new Error('Media provider does not match the connection')
      },
      receive: async (id, message) => {
        const config = (await this.readConfig('/realm'))[id]
        // The allow-list may have changed since the adapter accepted the message: the same gate decides again.
        if (!config?.enabled || !acceptsSender(message, config.allowFrom)) throw new Error('Sender is no longer allowed')
        if (parseQuestionCallback(message.data)) {
          if (!runtime.onQuestionPress) throw new Error('Answer buttons are unavailable')
          await runtime.onQuestionPress(id, message)
          return
        }
        if (message.data?.startsWith('choice:')) {
          if (!message.senderId) throw new Error('Configuration choice has no authenticated sender')
          const accepted = await new ChannelChoices(channelStore()).consume(message.data, { channelId: id, chatRef: message.chatRef, senderId: message.senderId, messageId: message.callbackMessageId }, (value, reply) => runtime.onInbound(id, reply ? { ...message, data: undefined, text: value } : { ...message, data: value }))
          if (!accepted) throw new Error(t('assistant.channel.choiceGone'))
          return
        }
        if (/^mdlp:|^mdls:/.test(message.data ?? '')) throw new Error(t('assistant.channel.choiceGone'))
        if (message.data?.startsWith('action:')) {
          if (!this.actions || !runtime.onAction || !message.senderId) throw new Error('Plan action handler is unavailable')
          const accepted = await this.actions.consume(message.data, { channelId: id, chatRef: message.chatRef, senderId: message.senderId, messageId: message.callbackMessageId }, (action, actor) => runtime.onAction!(id, action, actor))
          if (!accepted) throw new Error(t('assistant.channel.choiceGone'))
          return
        }
        await runtime.onInbound(id, message)
      },
      error: (id, error) => { const channel = this.instances.get(id); if (channel) channel.lastError = error; emitDriverEvent('channels', 'ingestion.failed', { channelId: id, error }); emitDriverEvent('channels', 'channels.changed', {}) },
      // dispatch only reaches allowed recipients, so a sender who is not allowed gets no reply.
      failed: async (id, message, error) => {
        await this.dispatch(await this.origin(id, message), { type: 'text', text: t('assistant.channel.messageFailed', { error }), format: 'plain' })
      }
    })
  }

  /** Not stored, not queued and never part of a conversation. The connection goes on listening while the host decides. */
  private approvalPress(id: string, message: ChannelInboundMessage): void {
    void this.runtime?.onApprovalPress?.(id, message).catch(error => console.warn('[assistant] an approval press failed', error instanceof Error ? error.message : String(error)))
  }

  async recoverInbound(): Promise<void> { await this.mediaQueue?.recover() }
  async inboundJobs(channelId?: string) {
    if (!this.runtime) return []
    const store = channelStore(), jobs: import('./ingestionQueue').InboundMediaJob[] = []
    for (const id of channelId ? [channelId] : await store.channels()) jobs.push(...await store.all<import('./ingestionQueue').InboundMediaJob>(id, 'media'))
    return jobs.map(job => ({ id: job.id, channelId: job.channelId, chatRef: job.message.chatRef, providerMessageId: job.message.providerMessageId, state: job.state, attempts: job.attempts, error: job.error, receivedAt: job.message.receivedAt, media: job.message.media?.map(media => ({ fileName: media.fileName, media: media.metadata.media })) }))
  }
  async retryInbound(id: string): Promise<void> { if (!this.mediaQueue) throw new Error('Channel runtime is unavailable'); await this.mediaQueue.retry(id) }
  async createAction(action: PlanChannelAction, actor: ChannelActor): Promise<string> { if (!this.actions) throw new Error('Channel actions are unavailable'); return this.actions.issue(action, actor) }

  constructor() {
    this.registerFactory('telegram', (id, name) => createTelegramChannel(id, name), ['api.telegram.org'])
    this.registerFactory('whatsapp', (id, name) => createWhatsAppChannel(id, name), ['graph.facebook.com', 'lookaside.fbsbx.com'])
  }

  /** Register an adapter type so the user can create instances of it. */
  registerFactory(type: string, factory: ChannelFactory, hosts: string[]): void {
    this.factories.set(type, factory)
    this.endpointHosts.set(type, [...hosts])
  }

  private async readConfig(realmRoot: string, api: ConfigurationApi = backendApi()): Promise<ChannelsFile> {
    return readChannelConfigurations(realmRoot, {} as ChannelsFile, api)
  }

  private runtimeConfig(cfg: ChannelConfig): ChannelRuntimeConfig {
    return {
      type: cfg.type,
      ...(cfg.phoneNumberId ? { phoneNumberId: cfg.phoneNumberId } : {}),
      ...(cfg.graphVersion ? { graphVersion: cfg.graphVersion } : cfg.type === 'whatsapp' ? { graphVersion: DEFAULT_WHATSAPP_GRAPH_VERSION } : {}),
      ...(cfg.webhookPort ? { webhookPort: cfg.webhookPort } : cfg.type === 'whatsapp' ? { webhookPort: DEFAULT_WHATSAPP_WEBHOOK_PORT } : {}),
      ...(cfg.publicCallbackUrl ? { publicCallbackUrl: cfg.publicCallbackUrl } : {})
    }
  }

  async credential(realmRoot: string, id: string, name?: string, api: OwnerApi = backendApi()): Promise<string | null> {
    const config = (await this.readConfig(realmRoot, api))[id]
    if (!config) throw new Error(t('assistant.backend.unknownChannel', { value: id }))
    return getCredential(realmRoot, name ? channelSecretKey(id, name) : channelKey(id), this.endpoints(config.type), api)
  }
  endpoints(type: string): Array<{ host: string; port: number; security: 'tls' }> {
    const hosts = this.endpointHosts.get(type) ?? []
    if (!hosts.length) throw new Error(t('assistant.backend.unknownChannelType', { value: type }))
    return hosts.map((host) => ({ host, port: 443, security: 'tls' }))
  }
  async credentialEndpoints(realmRoot: string, id: string) {
    const config = (await this.readConfig(realmRoot))[id]
    if (!config) throw new Error(t('assistant.backend.unknownChannel', { value: id }))
    return this.endpoints(config.type)
  }

  private async channelSecrets(realmRoot: string, id: string, cfg: ChannelConfig): Promise<Record<string, string | null>> {
    if (cfg.type !== 'whatsapp') return {}
    return {
      verifyToken: await this.credential(realmRoot, id, 'verifyToken'),
      appSecret: await this.credential(realmRoot, id, 'appSecret')
    }
  }

  private async isConfigured(realmRoot: string, id: string, cfg: ChannelConfig, api: OwnerApi = backendApi()): Promise<boolean> {
    const hasToken = await hasSecret(realmRoot, channelKey(id), api)
    if (cfg.type !== 'whatsapp') return hasToken
    return Boolean(
      hasToken &&
      cfg.phoneNumberId?.trim() &&
      await hasSecret(realmRoot, channelSecretKey(id, 'verifyToken'), api) &&
      await hasSecret(realmRoot, channelSecretKey(id, 'appSecret'), api)
    )
  }

  private reportEnabled(file: ChannelsFile): void {
    const enabled = Object.values(file).filter(cfg => cfg.enabled).length
    for (const listener of [...this.enabledListeners]) { try { listener(enabled) } catch { /* A listener never blocks channel work. */ } }
  }

  private async writeConfig(realmRoot: string, file: ChannelsFile, expectedRevisions: Record<string, number>): Promise<void> {
    await writeChannelConfigurations(realmRoot, file, expectedRevisions)
    this.reportEnabled(file)
  }

  /**
   * Sync the live instance map to the persisted config: create a channel object
   * for every configured instance whose type has a factory, drop instances no
   * longer in config (stopping them first), and keep display names in step.
   */
  private async ensureInstances(realmRoot: string): Promise<ChannelsFile> {
    const version = this.generation
    const file = await this.readConfig(realmRoot)
    if (version !== this.generation) return {}
    this.reportEnabled(file)
    for (const [id, cfg] of Object.entries(file)) {
      const factory = this.factories.get(cfg.type)
      if (!factory) continue
      const existing = this.instances.get(id)
      if (!existing) this.instances.set(id, factory(id, cfg.name))
      else existing.displayName = cfg.name
    }
    for (const [id, channel] of this.instances) {
      if (!file[id]) {
        await channel.stop()
        this.instances.delete(id)
      }
    }
    return file
  }

  async reconcileConfiguration(realmRoot: string, previous: Record<string, object>, api: ConfigurationApi): Promise<{ state: 'applied' | 'deferred'; connectionIds: string[]; reason?: string }> {
    const file = await readChannelConfigurations<ChannelsFile>(realmRoot, {}, api)
    const deferred: string[] = []
    for (const id of new Set([...Object.keys(previous), ...Object.keys(file)])) {
      if (JSON.stringify(previous[id]) === JSON.stringify(file[id])) continue
      const existing = this.instances.get(id), cfg = file[id]
      if (existing) {
        try { await existing.stop() } catch (error) {
          const reason = `Configuration saved, but stopping the previous transport failed: ${error instanceof Error ? error.message : String(error)}`
          this.deferredConfiguration.set(id, reason); deferred.push(id); continue
        }
      }
      this.deferredConfiguration.delete(id)
      if (!cfg || existing && existing.type !== cfg.type) this.instances.delete(id)
      if (cfg) {
        const factory = this.factories.get(cfg.type)
        if (!this.instances.has(id) && factory) this.instances.set(id, factory(id, cfg.name))
        const channel = this.instances.get(id)
        if (channel) channel.displayName = cfg.name
        if (cfg.enabled) { deferred.push(id); this.deferredConfiguration.set(id, 'Configuration saved; the previous transport is stopped. Restart is pending backend activation and available credentials.') }
      }
    }
    api.rpc.emit('channels.changed', {})
    return deferred.length ? { state: 'deferred', connectionIds: deferred, reason: [...new Set(deferred.map(id => this.deferredConfiguration.get(id)!))].join(' ') } : { state: 'applied', connectionIds: [] }
  }

  /** Start every enabled instance that has a token and isn't already running. */
  async ensureStarted(realmRoot: string): Promise<void> {
    const version = this.generation
    const file = await this.ensureInstances(realmRoot)
    for (const [id, channel] of this.instances) {
      const cfg = file[id]
      if (cfg?.enabled && !channel.running) {
        const token = await this.credential(realmRoot, id)
        if (token && await this.isConfigured(realmRoot, id, cfg)) await this.startChannel(realmRoot, channel, token, cfg, version)
      }
      if (channel.running) this.deferredConfiguration.delete(id)
    }
  }

  private async startChannel(realmRoot: string, channel: MessagingChannel, token: string, cfg: ChannelConfig, version: number): Promise<void> {
    if (this.held) { channel.lastError = this.held; return }
    const owner = backendApi()
    const secrets = await this.channelSecrets(realmRoot, channel.id, cfg)
    const current = (): boolean => version === this.generation && backendApi() === owner && this.instances.get(channel.id) === channel
    if (!current()) return
    const allowFrom = [...cfg.allowFrom]
    this.live.set(channel.id, { root: realmRoot, allowFrom })
    channel.start({
      token,
      config: this.runtimeConfig(cfg),
      secrets,
      allowFrom,
      onRefused: async msg => { if (current()) await this.access.message(channel.id, msg, false) },
      ...(this.mediaQueue ? { ingest: async (msg: ChannelInboundMessage) => { if (!current()) throw new Error('Channel session is no longer active'); if (isApprovalPress(msg)) return this.approvalPress(channel.id, msg); if (await this.access.message(channel.id, msg, true)) return; await this.mediaQueue!.accept(channel.id, msg) } } : {}),
      onLifecycle: async event => {
        if (!current()) throw new Error('Channel session is no longer active')
        if (this.runtime) await this.runtime.onLifecycle(channel.id, event)
        emitDriverEvent('channels', 'lifecycle', { channelId: channel.id, ...event })
      },
      onMessage: (msg) => {
        if (!current()) return
        emitDriverEvent('channels', 'message', {
          channelId: channel.id,
          chatRef: msg.chatRef,
          from: msg.from,
          text: msg.text,
          data: msg.data,
          providerEventId: msg.providerEventId,
          providerMessageId: msg.providerMessageId,
          senderId: msg.senderId,
          topicId: msg.topicId,
          ...(msg.attachments?.length ? { attachments: msg.attachments } : {}),
          ts: Date.now()
        } satisfies ChannelMessage)
      },
      onConnectionChange: () => {
        if (current()) emitDriverEvent('channels', 'channels.changed', {})
      },
      onError: (error) => {
        if (!current()) return
        channel.lastError = error
        emitDriverEvent('channels', 'channels.changed', {})
        console.error(`[assistant:channel:${channel.id}]`, error)
      },
      saveInbound: (download) => {
        if (!current()) return Promise.reject(new Error('Channel session is no longer active'))
        return withBackgroundOperation(realmRoot, () => this.saveInbound(realmRoot, channel.id, download))
      }
    })
    const registration = channel.registerCommands ? channelCommandMenu(realmRoot, undefined, cfg.commands).then(menu => { this.menus.set(channel.id, JSON.stringify(menu)); return channel.registerCommands!(token, menu) }) : undefined
    if (registration) {
      this.registrations.add(registration)
      void registration.then(() => this.registrations.delete(registration), error => { this.registrations.delete(registration); if (current()) channel.lastError = error instanceof Error ? error.message : String(error) })
    }
  }

  private async saveInbound(_root: string, _channelId: string, download: InboundDownload): Promise<{ id: string; path: string }> {
    const attachment = await importAttachment({ bytes: download.bytes, fileName: download.fileName, kind: download.kind ?? 'file', mime: download.mime })
    return { id: attachment.id!, path: attachment.path }
  }

  async list(realmRoot: string, api?: OwnerApi): Promise<ChannelInfo[]> { return (await this.listSnapshot(realmRoot, api)).channels }

  async listSnapshot(realmRoot: string, api?: OwnerApi): Promise<ChannelsInfo> {
    if (!api) await this.ensureStarted(realmRoot)
    const owner = api ?? backendApi()
    const file = await this.readConfig(realmRoot, owner)
    const out: ChannelInfo[] = []
    for (const [id, cfg] of Object.entries(file)) {
      const channel = this.instances.get(id) ?? { type: cfg.type, displayName: cfg.name, running: false, connected: false, lastError: undefined }
      out.push({
        id,
        configurationRevisions: channelConfigurationRevisions(file),
        ...(this.deferredConfiguration.has(id) ? { configurationApplication: { state: 'deferred' as const, reason: this.deferredConfiguration.get(id)! } } : {}),
        type: channel.type,
        name: channel.displayName,
        displayName: channel.displayName,
        configured: cfg ? await this.isConfigured(realmRoot, id, cfg, owner) : false,
        running: channel.running,
        connected: Boolean(channel.running && channel.connected && !channel.lastError),
        allowFrom: cfg?.allowFrom ?? [],
        ...(cfg?.defaultProfile ? { defaultProfile: cfg.defaultProfile } : {}),
        ...(cfg?.instructionsPath ? { instructionsPath: cfg.instructionsPath } : {}),
        ...(cfg?.defaultRouting ? { defaultRouting: cfg.defaultRouting } : {}),
        ...(cfg?.guard ? { guard: cfg.guard } : {}),
        ...(cfg?.commands?.length ? { commands: cfg.commands } : {}),
        ...(cfg?.phoneNumberId ? { phoneNumberId: cfg.phoneNumberId } : {}),
        ...(cfg?.type === 'whatsapp' ? { graphVersion: cfg.graphVersion ?? DEFAULT_WHATSAPP_GRAPH_VERSION } : {}),
        ...(cfg?.type === 'whatsapp' ? { webhookPort: cfg.webhookPort ?? DEFAULT_WHATSAPP_WEBHOOK_PORT } : {}),
        ...(cfg?.publicCallbackUrl ? { publicCallbackUrl: cfg.publicCallbackUrl } : {}),
        ...(cfg?.type === 'whatsapp' ? { webhookLocalUrl: whatsappLocalCallbackUrl(id, cfg.webhookPort ?? DEFAULT_WHATSAPP_WEBHOOK_PORT) } : {}),
        error: channel.lastError
      })
    }
    return { channels: out, configurationRevisions: channelConfigurationRevisions(file) }
  }

  /** Create a new instance of `type` with a display name; returns its id. */
  async add(realmRoot: string, type: string, name: string, expectedRevisions: Record<string, number>): Promise<string> {
    if (!this.factories.has(type)) throw new Error(t('assistant.backend.unknownChannelType', { value: type }))
    const id = newInstanceId(type)
    const file = await this.readConfig(realmRoot)
    file[id] = {
      type,
      name: name.trim() || capitalize(type),
      allowFrom: [],
      enabled: false,
      ...(type === 'whatsapp' ? { graphVersion: DEFAULT_WHATSAPP_GRAPH_VERSION, webhookPort: DEFAULT_WHATSAPP_WEBHOOK_PORT } : {})
    }
    await this.writeConfig(realmRoot, file, expectedRevisions)
    await this.ensureInstances(realmRoot)
    return id
  }

  /** Permanently remove an instance: stop it, drop its config entry + token. */
  async remove(realmRoot: string, id: string, expectedRevisions: Record<string, number>): Promise<void> {
    const file = await this.readConfig(realmRoot)
    if (file[id]) {
      delete file[id]
      await this.writeConfig(realmRoot, file, expectedRevisions)
    }
    await this.instances.get(id)?.stop()
    this.instances.delete(id)
    this.live.delete(id); this.access.forget(id)
    await deleteSecret(realmRoot, channelKey(id))
    await deleteSecret(realmRoot, channelSecretKey(id, 'verifyToken'))
    await deleteSecret(realmRoot, channelSecretKey(id, 'appSecret'))
  }

  /** Rename an instance's display name. */
  async rename(realmRoot: string, id: string, name: string, expectedRevisions: Record<string, number>): Promise<void> {
    const file = await this.readConfig(realmRoot)
    const cfg = file[id]
    if (!cfg) throw new Error(t('assistant.backend.unknownChannel', { value: id }))
    cfg.name = name.trim() || cfg.name
    await this.writeConfig(realmRoot, file, expectedRevisions)
    const instance = this.instances.get(id)
    if (instance) instance.displayName = cfg.name
  }

  async setConfig(realmRoot: string, id: string, patch: ChannelConfigPatch, expectedRevisions: Record<string, number>): Promise<void> {
    const version = this.generation
    await this.ensureInstances(realmRoot)
    const channel = this.instances.get(id)
    if (!channel) throw new Error(t('assistant.backend.unknownChannel', { value: id }))
    const file = await this.readConfig(realmRoot)
    const cfg = file[id]
    if (patch.name !== undefined) cfg.name = patch.name.trim() || cfg.name
    if (patch.allowFrom) cfg.allowFrom = patch.allowFrom
    // `null` clears the default; `undefined` leaves it unchanged (partial patch).
    if (patch.defaultProfile !== undefined) cfg.defaultProfile = patch.defaultProfile ?? undefined
    if (patch.instructionsPath !== undefined) cfg.instructionsPath = patch.instructionsPath?.trim() ?? ''
    if (patch.defaultRouting !== undefined) cfg.defaultRouting = patch.defaultRouting ?? undefined
    if (patch.guard !== undefined) cfg.guard = patch.guard ?? undefined
    if (patch.commands !== undefined) {
      const next = patch.commands ? normalizeCommands(patch.commands) : []
      cfg.commands = next.length ? next : undefined
    }
    if (patch.phoneNumberId !== undefined) cfg.phoneNumberId = patch.phoneNumberId?.trim() || undefined
    if (patch.graphVersion !== undefined) cfg.graphVersion = patch.graphVersion?.trim() || undefined
    if (patch.webhookPort !== undefined) cfg.webhookPort = patch.webhookPort ?? undefined
    if (patch.publicCallbackUrl !== undefined) cfg.publicCallbackUrl = patch.publicCallbackUrl?.trim() || undefined
    file[id] = cfg
    await this.writeConfig(realmRoot, file, expectedRevisions)
    channel.displayName = cfg.name
    if (channel.running) {
      // Restart with the new config.
      const token = await this.credential(realmRoot, id)
      await channel.stop()
      if (token && cfg.enabled && await this.isConfigured(realmRoot, id, cfg)) await this.startChannel(realmRoot, channel, token, cfg, version)
    }
  }

  async start(realmRoot: string, id: string, expectedRevisions: Record<string, number>): Promise<void> {
    const version = this.generation
    await this.ensureInstances(realmRoot)
    const channel = this.instances.get(id)
    if (!channel) throw new Error(t('assistant.backend.unknownChannel', { value: id }))
    const token = await this.credential(realmRoot, id)
    if (!token) throw new Error(t('assistant.backend.missingToken', { value: channel.displayName }))
    const file = await this.readConfig(realmRoot)
    const cfg = file[id]
    if (!await this.isConfigured(realmRoot, id, cfg)) throw new Error(t('assistant.backend.missingConfiguration', { value: channel.displayName }))
    cfg.enabled = true
    file[id] = cfg
    await this.writeConfig(realmRoot, file, expectedRevisions)
    if (!channel.running) await this.startChannel(realmRoot, channel, token, cfg, version)
  }

  async stopAll(): Promise<void> {
    this.generation++
    const ingestion = this.mediaQueue?.stop()
    this.mediaQueue = undefined; this.runtime = undefined; this.actions = undefined
    const stopped = [...this.instances.values()].map(channel => channel.stop())
    const results = await Promise.allSettled([...stopped, ...this.registrations, ingestion])
    const failure = results.find(result => result.status === 'rejected')
    if (failure?.status === 'rejected') throw failure.reason
  }

  async stop(realmRoot: string, id: string, expectedRevisions: Record<string, number>): Promise<void> {
    await this.ensureInstances(realmRoot)
    const channel = this.instances.get(id)
    if (!channel) throw new Error(t('assistant.backend.unknownChannel', { value: id }))
    const file = await this.readConfig(realmRoot)
    const cfg = file[id]
    cfg.enabled = false
    file[id] = cfg
    await this.writeConfig(realmRoot, file, expectedRevisions)
    await channel.stop()
  }

  /** Re-evaluate an instance after its token changed (driver setSecret). */
  async refresh(realmRoot: string, id: string): Promise<void> {
    const version = this.generation
    await this.ensureInstances(realmRoot)
    const channel = this.instances.get(id)
    if (!channel) return
    const file = await this.readConfig(realmRoot)
    const cfg = file[id]
    const token = await this.credential(realmRoot, id)
    await channel.stop()
    if (cfg?.enabled && token && await this.isConfigured(realmRoot, id, cfg)) await this.startChannel(realmRoot, channel, token, cfg, version)
  }

  async send(realmRoot: string, id: string, chatRef: string, text: string): Promise<void> {
    await this.ensureInstances(realmRoot)
    const channel = this.instances.get(id)
    if (!channel) throw new Error(t('assistant.backend.unknownChannel', { value: id }))
    const file = await this.readConfig(realmRoot)
    const cfg = file[id]
    if (!cfg) throw new Error(t('assistant.backend.unknownChannel', { value: id }))
    const token = await this.credential(realmRoot, id)
    if (!token) throw new Error(t('assistant.backend.missingToken', { value: channel.displayName }))
    try {
      await channel.send(token, chatRef, text, this.runtimeConfig(cfg))
    } catch (error) {
      channel.connected = false
      channel.lastError = error instanceof Error ? error.message : String(error)
      emitDriverEvent('channels', 'channels.changed', {})
      throw error
    }
  }

  async dispatch(destination: MessageDestination, content: MessageContent, attachment?: ChannelDispatchAttachment, api: OwnerApi = backendApi()): Promise<string[]> {
    const { channelId, chatRef } = destination
    if (!channelId || !chatRef) throw new DeliveryRejected('A channel and recipient are required')
    const cfg = (await this.readConfig('/realm', api))[channelId]
    if (!cfg || !cfg.enabled || cfg.type !== destination.kind || !cfg.allowFrom.map(value => value.trim()).includes(chatRef)) throw new DeliveryRejected('Destination is not explicitly allowed for this connection')
    const token = await this.credential('/realm', channelId, undefined, api)
    if (!token) throw new DeliveryRejected('The channel has no configured credential')
    if (cfg.type === 'telegram') return dispatchTelegram(token, destination, content, attachment, api)
    if (cfg.type === 'whatsapp') return dispatchWhatsApp(token, this.runtimeConfig(cfg), destination, content, attachment, api)
    throw new DeliveryRejected('Unsupported channel')
  }

  async operationDescriptors(root: string, destination: MessageDestination, api?: OwnerApi) {
    const owner = api ?? backendApi()
    const protocol = channelCapabilities[destination.kind]
    const config = destination.channelId ? (await this.readConfig(root, owner))[destination.channelId] : undefined
    let reason = !config || config.type !== destination.kind ? 'Channel connection is unavailable' : !config.enabled ? 'Channel connection is disabled' : !destination.chatRef || !config.allowFrom.map(value => value.trim()).includes(destination.chatRef) ? 'Recipient is not allowed for this connection' : undefined
    if (!reason && await secretState(root, channelKey(destination.channelId!), owner) !== 'ok') reason = 'Channel credential is missing or unreadable'
    if (!reason && destination.kind === 'whatsapp' && !config?.phoneNumberId) reason = 'WhatsApp phone number is not configured'
    const applicationMaxBytes = (await effectiveSettings(root, owner)).importMaxBytes
    const windowOpen = await replyWindowOpen(channelStore(api), destination)
    const types = [...new Set(Object.values(channelCapabilities).flatMap(value => value.kinds))]
    return {
      ...protocol, available: !reason, reason, applicationMaxBytes,
      transport: destination.kind === 'telegram' ? 'cloud-bot-api' : destination.kind === 'whatsapp' ? 'cloud-api' : 'local',
      ...(destination.kind === 'telegram' ? { keyboardVariants: { webApp: { available: !reason && destination.chatType === 'private', reason: reason ?? (destination.chatType === 'private' ? undefined : 'Web App buttons require a provider-verified private chat') }, reply: { available: !reason && Boolean(destination.chatType && destination.chatType !== 'channel'), reason: reason ?? (!destination.chatType ? 'The provider chat type is unknown' : destination.chatType === 'channel' ? 'Reply keyboards are unavailable in channels' : undefined) } } } : {}),
      inboundDownloadMaxBytes: destination.kind === 'telegram' ? Math.min(applicationMaxBytes, 20 * 1024 * 1024) : applicationMaxBytes,
      media: Object.fromEntries(Object.entries(protocol.media ?? {}).map(([kind, limits]) => [kind, { ...limits, effectiveMaxBytes: Math.min(applicationMaxBytes, limits.maxBytes) }])),
      operations: types.map(type => {
        const unsupported = !protocol.kinds.includes(type)
        const unavailable = unsupported ? protocol.unavailable?.[type] ?? `${destination.kind} does not support ${type}` : reason ?? (!windowOpen && !['template', 'read'].includes(type) ? 'The WhatsApp support window is closed; use an approved template' : undefined)
        return { type, supported: !unsupported, available: !unavailable, reason: unavailable, ...(destination.kind === 'telegram' && type === 'pin' ? { requirement: 'Telegram administrator rights in the destination chat' } : {}) }
      })
    }
  }

  /**
   * Send a message with choice buttons. Adapters that don't implement
   * `sendButtons` fall back to a plain message listing the choices, so a typed
   * reply still works everywhere.
   */
  async sendButtons(
    realmRoot: string,
    id: string,
    chatRef: string,
    text: string,
    buttons: ChannelButton[]
  ): Promise<void> {
    await this.ensureInstances(realmRoot)
    const channel = this.instances.get(id)
    if (!channel) throw new Error(t('assistant.backend.unknownChannel', { value: id }))
    const file = await this.readConfig(realmRoot)
    const cfg = file[id]
    if (!cfg) throw new Error(t('assistant.backend.unknownChannel', { value: id }))
    const token = await this.credential(realmRoot, id)
    if (!token) throw new Error(t('assistant.backend.missingToken', { value: channel.displayName }))
    if (channel.sendButtons) {
      await channel.sendButtons(token, chatRef, text, buttons, this.runtimeConfig(cfg))
    } else {
      const hint = buttons.map((b) => `"${b.value}"`).join(' / ')
      await channel.send(token, chatRef, `${text}\n${t('assistant.channel.replyWith', { choices: hint })}`)
    }
  }

  /**
   * Send a realm file of any type as an attachment. `filePath` is realm-relative; it
   * is resolved against the realm root and must stay inside it (no `..`/absolute
   * escape). The adapter picks the transport by file type. Adapters without
   * `sendAttachment` fall back to a text message naming the file, so the flow never
   * breaks silently.
   */
  async sendAttachment(realmRoot: string, id: string, chatRef: string, filePath: string, caption?: string): Promise<void> {
    await this.ensureInstances(realmRoot)
    const channel = this.instances.get(id)
    if (!channel) throw new Error(t('assistant.backend.unknownChannel', { value: id }))
    const file = await this.readConfig(realmRoot)
    const cfg = file[id]
    if (!cfg) throw new Error(t('assistant.backend.unknownChannel', { value: id }))
    const token = await this.credential(realmRoot, id)
    if (!token) throw new Error(t('assistant.backend.missingToken', { value: channel.displayName }))
    const root = path.resolve(realmRoot)
    const abs = path.resolve(root, filePath)
    if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error(t('assistant.backend.outsideRealm'))
    if (channel.sendAttachment) {
      const attachment = await findAttachment(filePath)
      await channel.sendAttachment(token, chatRef, abs, caption, { ...this.runtimeConfig(cfg), ...(attachment ? { attachment: { fileName: attachment.fileName, mime: attachment.mime, kind: attachment.kind } } : {}) })
    } else {
      throw new Error('This channel does not support file attachments')
    }
  }
}

/** Singleton — channel poll loops are process-global and outlive any one call. */
export const channelManager = new ChannelManager()
