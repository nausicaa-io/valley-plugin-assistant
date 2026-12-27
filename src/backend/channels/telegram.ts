import { t } from '../runtime'
import { telegramDownload, telegramFetch } from './network'
import { UNATTENDED_MS } from './brokerFetch'
import { valleyCancellationOf, withValleyCancellation } from '@valley/plugin-sdk/valleyCancellation'
import type { ChannelInboundMessage, ChannelLifecycleEvent, InboundAttachmentRef, MessagingChannel, MessagingChannelContext } from './types'
import type { ChannelMediaMetadata } from '../../contracts/channel'
import { acceptsSender } from './senders'
import { parseQuestionCallback } from '../../questions'
import { isApprovalPress } from './approvalRoute'

/**
 * The incoming side of Telegram: long-polls `getUpdates` (offset loop); sending is `adapters/telegram/index.ts`.
 * The bot token is created by the user with @BotFather and
 * stored encrypted; only messages `acceptsSender` lets through are accepted (a listed chat, and in a group a listed sender). Presses
 * on inline-keyboard buttons come as `callback_query` updates, parsed into
 * `data`-carrying messages and acked so Telegram clears the button spinner. Pure
 * helpers (`parseUpdates`, `isAllowed`) are exported for unit testing.
 */
const API = 'https://api.telegram.org'

// getUpdates long-polls for `timeout=25`s; abort a little past that so a wedged
// socket can never freeze the poll loop forever (Node's fetch has no default).
const POLL_TIMEOUT_MS = 30_000
const BACKOFF_BASE_MS = 3_000
const BACKOFF_MAX_MS = 60_000
// After a week without updates Telegram may count anew, from any number: an older position could pass over new messages.
const POSITION_FRESH_MS = 6 * 86_400_000
const QUOTE_CHARS = 2_000

/** The bot this connection belongs to, as Telegram names it. */
export interface TelegramBot { id: string; username?: string }

/** Exponential backoff with a ceiling — widens the retry gap during an outage
 *  (network down, bad token) so we don't hammer the API or flood the console. */
export function nextBackoff(ms: number): number {
  return Math.min(ms * 2, BACKOFF_MAX_MS)
}

interface TgUser {
  id?: number
  username?: string
  first_name?: string
}
interface TgFile {
  file_id?: string
  file_name?: string
  mime_type?: string
  file_size?: number
  file_unique_id?: string
  width?: number
  height?: number
  duration?: number
  is_animated?: boolean
  is_video?: boolean
  emoji?: string
  set_name?: string
  thumbnail?: TgFile
}
interface TgPhotoSize extends TgFile {
  width?: number
  height?: number
}
interface TgMessage {
  message_id?: number
  message_thread_id?: number
  text?: string
  caption?: string
  chat?: { id?: number; username?: string; first_name?: string; type?: string }
  from?: TgUser
  /** Written as a channel or by an anonymous administrator: `from` is then one account that Telegram uses for everybody who writes this way. */
  sender_chat?: { id?: number; title?: string }
  photo?: TgPhotoSize[]
  document?: TgFile
  voice?: TgFile
  audio?: TgFile
  video?: TgFile
  video_note?: TgFile
  animation?: TgFile
  sticker?: TgFile
  date?: number
  reply_to_message?: { message_id?: number; from?: TgUser; text?: string; caption?: string }
  /** The part of that message the person marked. */
  quote?: { text?: string }
  media_group_id?: string
  contact?: { phone_number: string; first_name: string; last_name?: string; vcard?: string }
  location?: { latitude: number; longitude: number; live_period?: number }
  venue?: { location: { latitude: number; longitude: number }; title: string; address: string }
}
interface TgUpdate {
  update_id: number
  message?: TgMessage
  edited_message?: TgMessage
  message_reaction?: { chat?: { id?: number; type?: string }; user?: TgUser; message_id?: number; new_reaction?: Array<{ emoji?: string }> }
  callback_query?: {
    id?: string
    data?: string
    from?: TgUser
    message?: { message_id?: number; message_thread_id?: number; chat?: { id?: number; username?: string; type?: string } }
  }
}

const verifiedChatType = (value?: string): ChannelInboundMessage['chatType'] => ['private', 'group', 'supergroup', 'channel'].includes(value ?? '') ? value as ChannelInboundMessage['chatType'] : undefined

/** A file the message referenced; the ingestion queue downloads it (getFile → bytes). */
interface TgAttachmentSpec {
  fileId: string
  kind: InboundAttachmentRef['kind']
  fileName: string
  mime?: string
  metadata?: ChannelMediaMetadata
}

type ParsedMessage = ChannelInboundMessage & { chatId: string }

export function parseAttachment(m: TgMessage): TgAttachmentSpec | null {
  const typed = (file: TgFile, media: ChannelMediaMetadata['media'], kind: InboundAttachmentRef['kind'], extension: string, mime: string): TgAttachmentSpec => ({
    fileId: file.file_id!, kind, fileName: file.file_name || `${file.file_id}${extension}`, mime: file.mime_type || mime,
    metadata: { media, providerFileId: file.file_id, providerUniqueId: file.file_unique_id, bytes: file.file_size, width: file.width, height: file.height, duration: file.duration, animated: file.is_animated, video: file.is_video, emoji: file.emoji, stickerSet: file.set_name, thumbnailFileId: file.thumbnail?.file_id }
  })
  if (m.sticker?.file_id) return typed(m.sticker, 'sticker', m.sticker.is_animated || m.sticker.is_video ? 'file' : 'image', m.sticker.is_animated ? '.tgs' : m.sticker.is_video ? '.webm' : '.webp', m.sticker.is_animated ? 'application/x-tgsticker' : m.sticker.is_video ? 'video/webm' : 'image/webp')
  if (m.video_note?.file_id) return typed(m.video_note, 'videoNote', 'file', '.mp4', 'video/mp4')
  if (m.animation?.file_id) return typed(m.animation, 'animation', 'file', '.mp4', 'video/mp4')
  if (Array.isArray(m.photo) && m.photo.length) {
    const largest = m.photo.reduce((a, b) => ((b.file_size ?? 0) >= (a.file_size ?? 0) ? b : a))
    if (largest.file_id) return { fileId: largest.file_id, kind: 'image', fileName: `${largest.file_id}.jpg`, mime: 'image/jpeg' }
  }
  if (m.voice?.file_id) return typed(m.voice, 'voice', 'audio', '.ogg', 'audio/ogg')
  if (m.audio?.file_id) return typed(m.audio, 'audio', 'audio', '.mp3', 'audio/mpeg')
  if (m.video?.file_id) return typed(m.video, 'video', 'file', '.mp4', 'video/mp4')
  if (m.document?.file_id) {
    const name = m.document.file_name || m.document.file_id
    const isPdf = /\.pdf$/i.test(name) || m.document.mime_type === 'application/pdf'
    const isImage = /^image\//.test(m.document.mime_type ?? '') || /\.(png|jpe?g|gif|webp)$/i.test(name)
    return { fileId: m.document.file_id, kind: isPdf ? 'pdf' : isImage ? 'image' : 'file', fileName: name, mime: m.document.mime_type }
  }
  return null
}

/** The accounts Telegram uses for everybody who acts as an anonymous administrator, as a channel, or for a linked channel's posts. */
const SHARED_ACCOUNTS = [1087968824, 136817688, 777000]
const personOf = (user: TgUser | undefined): { senderId?: string } => user?.id !== undefined && !SHARED_ACCOUNTS.includes(user.id) ? { senderId: String(user.id) } : {}
const writer = (user: TgUser | undefined, chatType: string | undefined): Pick<ChannelLifecycleEvent, 'senderId' | 'from' | 'chatType'> => ({ ...personOf(user), from: user?.username || user?.first_name, chatType: verifiedChatType(chatType) })
/** In a group, Telegram's own menu writes `/stop@botname`: for this bot that is the command `/stop`, and one for another bot stays a text. */
function ownCommand(text: string | undefined, bot?: TelegramBot): string | undefined {
  const match = bot?.username ? /^(\/[a-z0-9_]+)@([a-z0-9_]+)(?=\s|$)/i.exec(text ?? '') : null
  return match && match[2].toLowerCase() === bot!.username!.toLowerCase() ? match[1] + text!.slice(match[0].length) : text
}
function quoteOf(message: TgMessage, bot?: TelegramBot): ChannelInboundMessage['quote'] {
  const answered = message.reply_to_message, text = message.quote?.text ?? answered?.text ?? answered?.caption
  if (!answered || !text) return undefined
  const own = bot !== undefined && String(answered.from?.id) === bot.id, from = answered.from?.username || answered.from?.first_name
  return { ...(own ? { own } : from ? { from } : {}), text: text.slice(0, QUOTE_CHARS) }
}

/**
 * Parse a getUpdates response into inbound messages + the next polling offset.
 * Both plain text messages and button taps (`callback_query`) become inbound
 * messages — a tap carries its `data` and empty `text`; `callbackIds` lists the
 * callback ids to ack so Telegram stops the button's loading state.
 */
export function parseUpdates(json: unknown, bot?: TelegramBot): {
  messages: ParsedMessage[]
  nextOffset: number | null
  callbackIds: string[]
  lifecycle: ChannelLifecycleEvent[]
} {
  const result = (json as { ok?: boolean; result?: TgUpdate[] }) ?? {}
  const updates = Array.isArray(result.result) ? result.result : []
  const messages: ParsedMessage[] = []
  const callbackIds: string[] = []
  const lifecycle: ChannelLifecycleEvent[] = []
  let maxId = -Infinity
  for (const u of updates) {
    if (typeof u.update_id === 'number') maxId = Math.max(maxId, u.update_id)
    const edited = u.edited_message
    if (edited?.chat?.id !== undefined && edited.message_id !== undefined) lifecycle.push({ type: edited.location ? 'liveLocation' : 'edited', providerEventId: String(u.update_id), chatRef: String(edited.chat.id), providerMessageId: String(edited.message_id), ...writer(edited.sender_chat ? undefined : edited.from, edited.chat.type), text: ownCommand(edited.text ?? edited.caption, bot), ...(edited.location ? { location: { latitude: edited.location.latitude, longitude: edited.location.longitude, livePeriod: edited.location.live_period } } : {}) })
    const reaction = u.message_reaction
    if (reaction?.chat?.id !== undefined && reaction.message_id !== undefined) lifecycle.push({ type: 'reaction', providerEventId: String(u.update_id), chatRef: String(reaction.chat.id), providerMessageId: String(reaction.message_id), ...writer(reaction.user, reaction.chat.type), emoji: reaction.new_reaction?.[0]?.emoji ?? '' })
    const chatId = u.message?.chat?.id
    const spec = u.message ? parseAttachment(u.message) : null
    // A message carries text, or an attachment with an optional caption, or both.
    const quote = u.message ? quoteOf(u.message, bot) : undefined
    const text = ownCommand(u.message?.text, bot) ?? (spec || u.message?.contact || u.message?.location || u.message?.venue ? u.message?.caption ?? '' : undefined)
    if (text != null && typeof chatId === 'number') {
      messages.push({
        providerEventId: String(u.update_id),
        ...(u.message?.message_id !== undefined ? { providerMessageId: String(u.message.message_id) } : {}),
        // Without a sender the gate refuses it, and nobody can pair or be allowed under a name that others share.
        ...(u.message?.sender_chat ? { sharedSender: true as const } : u.message?.from?.id !== undefined ? { senderId: String(u.message.from.id) } : {}),
        ...(u.message?.message_thread_id !== undefined ? { topicId: String(u.message.message_thread_id) } : {}),
        chatRef: String(chatId),
        chatType: verifiedChatType(u.message?.chat?.type),
        chatId: String(chatId),
        from: u.message?.sender_chat?.title || u.message?.from?.username || u.message?.from?.first_name || u.message?.chat?.username,
        text,
        ...(u.message?.date ? { receivedAt: u.message.date * 1000 } : {}),
        ...(u.message?.reply_to_message?.message_id !== undefined ? { replyToMessageId: String(u.message.reply_to_message.message_id) } : {}),
        ...(quote ? { quote } : {}), ...(u.message?.media_group_id ? { albumId: u.message.media_group_id } : {}),
        ...(u.message?.contact ? { contacts: [{ firstName: u.message.contact.first_name, lastName: u.message.contact.last_name, phone: u.message.contact.phone_number, vcard: u.message.contact.vcard }] } : {}),
        ...(u.message?.location ? { location: { latitude: u.message.location.latitude, longitude: u.message.location.longitude, livePeriod: u.message.location.live_period } } : u.message?.venue ? { location: { ...u.message.venue.location, name: u.message.venue.title, address: u.message.venue.address } } : {}),
        ...(spec ? { media: [{ provider: 'telegram' as const, mediaId: spec.fileId, kind: spec.kind, fileName: spec.fileName, mime: spec.mime, metadata: spec.metadata ?? { media: spec.kind === 'image' ? 'image' : 'file' } }] } : {})
      })
    }
    const cb = u.callback_query
    const cbChatId = cb?.message?.chat?.id
    if (cb?.data && typeof cbChatId === 'number') {
      messages.push({
        providerEventId: String(u.update_id),
        ...(cb.message?.message_id !== undefined ? { providerMessageId: String(cb.message.message_id) } : {}),
        // A press names its person; one under a shared account answers nothing.
        ...personOf(cb.from),
        ...(cb.message?.message_thread_id !== undefined ? { topicId: String(cb.message.message_thread_id) } : {}),
        chatRef: String(cbChatId),
        chatType: verifiedChatType(cb.message?.chat?.type),
        chatId: String(cbChatId),
        from: cb.from?.username || cb.from?.first_name || cb.message?.chat?.username,
        text: '',
        data: cb.data,
        callbackQueryId: cb.id, callbackMessageId: cb.message?.message_id !== undefined ? String(cb.message.message_id) : undefined
      })
      if (cb.id) callbackIds.push(cb.id)
    }
  }
  return { messages, nextOffset: Number.isFinite(maxId) ? maxId + 1 : null, callbackIds, lifecycle }
}

/** Allow-list check. An empty list rejects everything (the safe default). */
export function isAllowed(chatId: string, allowFrom: string[]): boolean {
  if (!allowFrom.length) return false
  return allowFrom.map((s) => s.trim()).includes(chatId)
}

export function createTelegramChannel(id = 'telegram', name = 'Telegram'): MessagingChannel {
  let running = false
  let offset = 0
  /** When Telegram last had something new: how long `offset` may be trusted. */
  let movedAt = 0
  let bot: TelegramBot | undefined
  let ctx: MessagingChannelContext | null = null
  let backoff = BACKOFF_BASE_MS
  // The last error surfaced to onError. We always keep channel.lastError fresh
  // (Settings reads it), but only emit to onError when the message *changes* —
  // a sustained outage logs once, not every poll cycle.
  let lastLoggedError: string | null = null
  let polling: AbortController | null = null
  let generation = 0
  let pendingLoop: Promise<void> | undefined
  let wakeBackoff: (() => void) | undefined

  function reportError(message: string): void {
    channel.connected = false
    channel.lastError = message
    if (message !== lastLoggedError) {
      lastLoggedError = message
      ctx?.onError(message)
    }
  }

  async function backoffSleep(): Promise<void> {
    await new Promise<void>(resolve => {
      // valley-plugin: timeout of the poll backoff while a Telegram channel is on (the backend keep-alive holds: Messaging channel on)
      const timer = setTimeout(() => { wakeBackoff = undefined; resolve() }, backoff)
      wakeBackoff = () => { clearTimeout(timer); wakeBackoff = undefined; resolve() }
    })
    backoff = nextBackoff(backoff)
  }

  async function loop(version: number): Promise<void> {
    const active = (): boolean => running && version === generation && ctx !== null
    while (active() && ctx) {
      const current = ctx
      const controller = new AbortController()
      polling = controller
      // valley-plugin: timeout of one long-poll request while a Telegram channel is on, cleared when the request settles
      const abortTimer = setTimeout(() => controller.abort(), POLL_TIMEOUT_MS)
      try {
        if (!bot) {
          bot = await identify(current.token, controller)
          const stored = bot && !offset ? await current.position?.load(bot.id).catch(() => undefined) : undefined
          if (stored) { offset = stored.offset; movedAt = stored.at }
          if (!active()) break
        }
        const res = await telegramFetch(
          `${API}/bot${current.token}/getUpdates?timeout=25&offset=${Date.now() - movedAt < POSITION_FRESH_MS ? offset : 0}&allowed_updates=${encodeURIComponent(JSON.stringify(['message', 'edited_message', 'callback_query', 'message_reaction']))}`,
          withValleyCancellation({}, valleyCancellationOf(controller))
        )
        clearTimeout(abortTimer)
        if (!active()) break
        if (!res.ok) {
          reportError(t('assistant.backend.operationFailed', { operation: 'Telegram', status: res.status }))
          await backoffSleep()
          continue
        }
        const { messages, nextOffset, callbackIds, lifecycle } = parseUpdates(await res.json(), bot)
        if (!active()) break
        // An answer button's press is acknowledged by the conversation once it knows whether it answered ("Already answered").
        const answeredLater = new Set<string>()
        for (const m of [...messages, ...lifecycle].sort((a, b) => Number(a.providerEventId) - Number(b.providerEventId))) {
          if (!active()) break
          if ('type' in m) {
            if (m.type === 'liveLocation') { if (isAllowed(m.chatRef, current.allowFrom)) await current.onLifecycle?.(m) }
            else if (acceptsSender(m, current.allowFrom)) await current.ingestEvent?.(m)
            continue
          }
          if (!acceptsSender(m, current.allowFrom)) { await current.onRefused?.(m); continue }
          if (m.callbackQueryId && (parseQuestionCallback(m.data) || isApprovalPress(m))) answeredLater.add(m.callbackQueryId)
          await current.ingest(m)
        }
        for (const id of callbackIds) { if (!active()) break; if (!answeredLater.has(id)) await answerCallbackQuery(current.token, id) }
        // A loop that was ended in the middle has not taken every message of this answer.
        if (!active()) break
        if (nextOffset != null) {
          offset = nextOffset; movedAt = Date.now()
          // Not written, it only means that a restart gets these updates again, and the stored messages know them.
          if (bot) await current.position?.save(bot.id, offset).catch(() => undefined)
        }
        // Recovered: clear the error and reset backoff so the next failure logs.
        if (!active()) break
        const changed = !channel.connected || Boolean(channel.lastError)
        channel.connected = true
        channel.lastError = undefined
        if (changed) current.onConnectionChange?.()
        lastLoggedError = null
        backoff = BACKOFF_BASE_MS
      } catch (err) {
        clearTimeout(abortTimer)
        if (!active()) break
        reportError(err instanceof Error ? err.message : String(err))
        await backoffSleep()
      }
    }
  }

  const channel: MessagingChannel = {
    id,
    type: 'telegram',
    displayName: name,
    running: false,
    connected: false,
    start(next): void {
      ctx = next
      if (running) return
      running = true
      channel.running = true
      channel.connected = false
      backoff = BACKOFF_BASE_MS
      lastLoggedError = null
      // The token may be another bot's now.
      bot = undefined; offset = 0; movedAt = 0
      pendingLoop = loop(++generation)
    },
    stop(): Promise<void> {
      generation++
      running = false
      channel.running = false
      channel.connected = false
      ctx?.onConnectionChange?.()
      ctx = null
      polling?.abort()
      polling = null
      wakeBackoff?.()
      return pendingLoop ?? Promise.resolve()
    },
    async registerCommands(token, commands): Promise<void> {
      // Best-effort: a failed setMyCommands only leaves the native "/" menu stale,
      // never blocks start() or the poll loop.
      try {
        await telegramFetch(`${API}/bot${token}/setMyCommands`, {
          method: 'POST', timeoutMs: UNATTENDED_MS,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ commands })
        })
      } catch {
        // ignore — see comment above
      }
    }
  }
  return channel
}

/**
 * Download a Telegram file by id: `getFile` yields a `file_path`, then the file is
 * fetched from the file endpoint. `read` gets the open file, which is closed after it.
 */
export async function openTelegramFile<T>(token: string, fileId: string, read: (response: Response) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const meta = await telegramFetch(`${API}/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`, { signal })
  if (!meta.ok) throw new Error(t('assistant.backend.operationFailed', { operation: 'Telegram', status: meta.status }))
  const filePath = ((await meta.json()) as { result?: { file_path?: string } })?.result?.file_path
  if (typeof filePath !== 'string') throw new Error(t('assistant.backend.invalidMedia'))
  return telegramDownload(`${API}/file/bot${token}/${filePath}`, { signal }, async file => {
    if (!file.ok) throw new Error(t('assistant.backend.operationFailed', { operation: 'Telegram', status: file.status }))
    return read(file)
  })
}

/** Which bot the token belongs to; undefined when Telegram does not say, and then the read position is not used. */
async function identify(token: string, controller: AbortController): Promise<TelegramBot | undefined> {
  const response = await telegramFetch(`${API}/bot${token}/getMe`, withValleyCancellation({}, valleyCancellationOf(controller)))
  const me = response.ok ? ((await response.json().catch(() => null)) as { result?: TgUser } | null)?.result : undefined
  return me?.id !== undefined ? { id: String(me.id), username: me.username } : undefined
}

/** Ack a button tap so Telegram stops showing the inline button's spinner. */
async function answerCallbackQuery(token: string, callbackQueryId: string): Promise<void> {
  try {
    await telegramFetch(`${API}/bot${token}/answerCallbackQuery`, {
      method: 'POST', timeoutMs: UNATTENDED_MS,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ callback_query_id: callbackQueryId })
    })
  } catch {
    // Best-effort: a failed ack only leaves the button spinning, never blocks.
  }
}
