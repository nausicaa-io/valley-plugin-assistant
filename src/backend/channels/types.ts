/**
 * The incoming side of a channel. Telegram and WhatsApp implement the same interface and register with the
 * `ChannelManager`. Adapters never touch the agent loop: they hand every message to `ctx.ingest`, which stores it
 * before the provider is told that it arrived. Sending is `adapters/<channel>/index.ts`, through the delivery queue.
 */
import type { ChannelMediaMetadata, ContactCard } from '../../contracts/channel'

export interface ChannelInboundMessage {
  questionId?: string
  answerOption?: number
  chatType?: import('../../contracts/channel').MessageDestination['chatType']
  providerEventId?: string
  providerMessageId?: string
  senderId?: string
  /** Telegram names no person: an anonymous administrator, or somebody who writes as a channel. There is no `senderId` then. */
  sharedSender?: true
  topicId?: string
  replyToMessageId?: string
  callbackQueryId?: string
  callbackMessageId?: string
  receivedAt?: number
  /** Telegram's album: one update per file, joined into one message by the ingestion queue. */
  albumId?: string
  /** The message this one answers, as the provider hands it over: who wrote it (`own`: the bot itself) and what it said. */
  quote?: { from?: string; own?: true; text: string }
  /** It waited while Valley was closed or could not reach the provider. */
  late?: boolean
  /** On `/stop`: it ended older messages of its chat before they reached the conversation. */
  stoppedWaiting?: true
  contacts?: ContactCard[]
  location?: { latitude: number; longitude: number; name?: string; address?: string; livePeriod?: number }
  media?: InboundMediaSpec[]
  /** Opaque reference used to reply (e.g. a Telegram chat id or WhatsApp wa_id). */
  chatRef: string
  /** Display name / username of the sender, when known. */
  from?: string
  text: string
  /**
   * Callback payload from a tapped choice button (the `value` of its choice).
   * Present instead of meaningful `text` for button clicks.
   */
  data?: string
  /** Files the user sent, already downloaded into the realm by the adapter. */
  attachments?: InboundAttachmentRef[]
}

/** A downloaded inbound file the adapter persisted into the realm. */
export interface InboundAttachmentRef {
  id?: string
  kind: 'image' | 'pdf' | 'audio' | 'file'
  /** Realm-relative path where the manager saved the file. */
  path: string
  fileName: string
  mime?: string
  metadata?: ChannelMediaMetadata
}
export interface InboundMediaSpec {
  provider: 'telegram' | 'whatsapp'
  mediaId: string
  kind: InboundAttachmentRef['kind']
  fileName: string
  mime?: string
  metadata: ChannelMediaMetadata
}
export interface ChannelLifecycleEvent {
  type: 'receipt' | 'reaction' | 'edited' | 'liveLocation' | 'unsupported'
  providerEventId: string
  chatRef: string
  providerMessageId: string
  /** Who edited or reacted; without it neither is taken. */
  senderId?: string
  from?: string
  chatType?: ChannelInboundMessage['chatType']
  state?: 'DELIVERED' | 'READ' | 'FAILED'
  emoji?: string
  text?: string
  error?: string
  location?: ChannelInboundMessage['location']
}

/** Non-secret adapter config passed to a running channel instance. */
export interface ChannelRuntimeConfig {
  type: string
  phoneNumberId?: string
  graphVersion?: string
  webhookPort?: number
  publicCallbackUrl?: string
}

export interface MessagingChannelContext {
  /** The channel's secret/token (resolved from safeStorage by the manager). */
  token: string
  /** Non-secret adapter config for this channel instance. */
  config?: ChannelRuntimeConfig
  /** Additional named encrypted secrets for adapters that need more than one token. */
  secrets?: Record<string, string | null>
  /** Allow-list of chat references; empty means accept none (safe default). */
  allowFrom: string[]
  /** Where Telegram was read up to, kept over a restart. */
  position?: import('./position').TelegramPosition
  /** An edit or a reaction: stored like a message, and handled after the messages that came before it. */
  ingestEvent?: (event: ChannelLifecycleEvent) => Promise<void>
  onLifecycle?: (event: ChannelLifecycleEvent) => void | Promise<void>
  /** Resolves once the message is stored; a rejection means the provider has to hand it over again. */
  ingest: (msg: ChannelInboundMessage) => Promise<void>
  /** A message the sender gate refused: only `/pair` and the list "Tried to write" ever see it. It must not throw. */
  onRefused?: (msg: ChannelInboundMessage) => Promise<void>
  onError: (error: string) => void
  onConnectionChange?: () => void
}

export interface MessagingChannel {
  id: string
  /** Adapter kind this instance is built from (e.g. `'telegram'` or `'whatsapp'`). */
  type: string
  /** User-given display name for this connection instance. */
  displayName: string
  /** Whether this channel's poll/connection loop is currently running. */
  running: boolean
  connected?: boolean
  /** Last start/poll error, surfaced in the settings UI. */
  lastError?: string
  /** Begin the inbound loop (long-poll / socket). Idempotent if already running. */
  start(ctx: MessagingChannelContext): void
  /** What sending a message showed about the connection, for a provider that calls Valley and is never asked: it worked, or this error. */
  sent?(error?: unknown): void
  /** Stop the loop. */
  stop(): void | Promise<void>
  /**
   * Register the bot's slash-commands with the platform so its native "/"
   * autocomplete menu lists them (e.g. Telegram's `setMyCommands`). Optional and
   * best-effort — a failure here must never block the channel's start/poll loop.
   */
  registerCommands?(token: string, commands: { command: string; description: string }[]): Promise<void>
}
