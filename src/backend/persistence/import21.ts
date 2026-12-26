import path from 'path-browserify'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { z } from 'zod'
import type { PluginBackendOperationContext } from '@valley/plugin-sdk'
import type { DatasetRecord, DatasetWhere } from '@valley/plugin-sdk/datasets'
import type { QueuedTurn } from '../../contracts/execution'
import { presentPath } from '../../identity'
import type { AiChatThread, AiMessage, InboundAttachment } from '../../types'
import { attachmentFileName } from '../attachments'
import { channelConversationId } from '../channels/conversation'
import { CHANNEL_INDEX, channelSchema, LAYERS_MISSING } from '../configuration/channels'
import { projectSchema } from '../configuration/conversations'
import { readDocument, writeDocument } from '../configuration/documents'
import { isBuiltInInstructionNote } from '../configuration/instructions'
import { configurationPath, formatMarkdown, NOTE_LIMIT, noteReference, parseMarkdown, relativeAssistantNote, utf8Size } from '../configuration/markdown'
import { accepted, conversationSettingsSchema, routingSchema, withRefused } from '../configuration/schemas'
import { savedSettingsSchema, SETTINGS_NOTE, settingsSeed } from '../configuration/settings'
import * as fs from '../filesystem'
import { isSafeName } from '../paths'
import { backendApi, REALM_ROOT } from '../runtime'
import { boundedQuery } from '../searchQuery'
import { DEFAULT_PROFILE_ID, DEFAULT_ROUTING, defaultPersonalityNote } from '../store'
import { settingsRevision } from '../threads'
import { channelStore, type InboundReceipt } from './channelStore'
import { ASSISTANT_DATA, CHAT_SETTING_KEYS, chatFileOf, chatInstructionsNote, chatStore, isChatId, messageFingerprint, type ChatAttachment, type ChatFile, type ChatStore } from './chatStore'
import type { StoreFiles } from './files'

// ── The import of Assistant 2.x ───────────────────────────────────────────────
// Assistant 2.1 and 2.2 kept a chat in `chats/<id>/` or `channels/<connection>/<id>/` (`settings.json`, `settings.md`,
// `thread.jsonl`) and in datasets (sessions, messages, attachments), and its configuration in `settings.md`, `rules/`,
// `personalities/<id>/`, `config/` and `runtime/configuration/`. This copies all of it into this version's files, once,
// before anything else runs at start. It only ever adds files: no file and no dataset row of 2.x is changed, moved or
// removed, so going back is installing 2.x again.
//   - A chat is imported when its `chat.json` exists; that file is written last, so an import cut short is repeated.
//   - `state/import-2x.json` names every imported chat, so one deleted here afterwards does not come back.
//   - Where the file and the datasets of a chat differ, the file is taken, unless it is damaged, missing or an exact
//     beginning of what the datasets hold; the difference is logged there.
//   - An attachment that cannot be copied yet is fetched at a later start; its chat does not wait for it.
//   - Nothing is sent: messages that still waited in a queue wait for the user, and no approval of 2.x is carried over.

type OwnerApi = PluginBackendOperationContext['api']
type Row = DatasetRecord & { id: string; conversationId: string; payload: unknown }
interface OldAttachment { id: string; path: string; fileName: string; mime?: string; kind: InboundAttachment['kind']; sha256?: string; createdAt?: number }
type OldMeta = Partial<ChatFile> & { id: string; quiz?: unknown; question?: unknown; instructionsPath?: string }
interface OldSession { thread?: OldMeta & { messages?: AiMessage[] }; messageRows?: number; queue?: QueuedTurn[]; currentTurn?: QueuedTurn }
/** A chat of 2.x: its folder below the data folder, or `sessions/<id>` for one only the datasets hold. */
interface Source { key: string; folder: boolean; meta: OldMeta }

/** What `chat.json` says about where an imported chat came from; `files` are the attachments that could not be copied with it, by id, with their old place. */
export interface ImportMark { from: string; id: string; version: '2.x'; files?: Record<string, string> }
export interface ImportLedger {
  schemaVersion: 1
  importedAt: number
  /** The revision of the 2.x sessions dataset at the last import: another one means 2.x was used again since. */
  sessions: number
  /** Every imported chat by its 2.x folder: the id it had and the id it has now. */
  chats: Record<string, { id: string; chat: string }>
  /** Chats, attachments, notes and whole parts that could not be read or written, with the reason; they are tried again at every start. */
  failed: Record<string, string>
  /** What a person may want to know: content that was not valid, copies that differed, names that changed. */
  log: string[]
  /** Only from the start that found them, never saved: the old notes left out because this version's own was changed already. */
  kept?: string[]
  /** As `kept`: how many of the chats just copied had "Block here" or "Always ask here" answers, which this version has no more. */
  limited?: number
}

/** Where the ledger is, below the data folder. */
export const LEDGER = 'state/import-2x.json'
const emptyLedger = (): ImportLedger => ({ schemaVersion: 1, importedAt: Date.now(), sessions: 0, chats: {}, failed: {}, log: [] })
/** Any of these in the data folder means Assistant 2.x ran here; this version writes none of them. */
const TRACES = new Set(['settings.md', 'config', 'runtime', 'rules'])
const RECEIPT_MS = 7 * 86_400_000
/** The text 2.x puts into every chat's `settings.md`: it is no instruction. */
const PLACEHOLDER = /^# Conversation instructions\s+Add instructions for this conversation here, or use includes to link a Markdown note\. [^\n]*$/
const loose = z.object({}).passthrough()
const included = z.object({ includes: z.array(z.string()).optional() }).passthrough()
const listedConnections = z.object({ connections: z.array(z.string()).default([]) }).passthrough()
const oldChatSettings = conversationSettingsSchema.passthrough()

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
/** The folder name 2.x made of a chat id. */
const safeSegment = (value: string): string => value.replace(/[^A-Za-z0-9._ -]/g, '_').replace(/\.\.+/g, '_') || '_'
/** The id this version looks for when the next message of a Telegram or WhatsApp chat arrives. */
const conversationOf = (meta: OldMeta): string | undefined => meta.source && meta.channelId && meta.chatRef ? channelConversationId(meta.channelId, meta.chatRef, meta.channelTopicId) : undefined
const isGroup = (chat: string): boolean => /^-\d/.test(chat.trim())
const parseJson = (text: string | null): unknown => { try { return text ? JSON.parse(text) as unknown : null } catch { return null } }
const isMessage = (value: unknown): value is AiMessage => typeof (value as { role?: unknown } | null)?.role === 'string'

/** A note's text for its new folder: an include that was relative to the old one names its note in full. */
function relocated(source: string, from: string): string {
  try {
    const note = parseMarkdown(source, included, from), relative = (reference: string) => /^(\[\[|\[[^\]]*\]\()?\.{1,2}\//.test(reference.trim())
    if (!note.metadata.includes?.some(relative)) return source
    return formatMarkdown({ ...note.metadata, includes: note.metadata.includes.map(reference => relative(reference) ? noteReference(reference, from) : reference) }, note.body)
  } catch { return source }
}

class Import {
  private readonly files: StoreFiles
  private readonly base: string
  readonly ledger: ImportLedger
  private readonly references = new Map<string, OldAttachment[]>()
  private readonly attachments = new Map<string, OldAttachment>()
  /** Telegram and WhatsApp conversations with a chat that failed: no older one may take their id meanwhile. */
  private readonly held = new Set<string>()
  private readonly kept: string[] = []
  private limited = 0

  constructor(private readonly api: OwnerApi, private readonly root: string, private readonly store: ChatStore, private readonly prior: ImportLedger | null) {
    this.files = store.files; this.base = store.base
    this.ledger = { ...(prior ? structuredClone(prior) : emptyLedger()), failed: {} }
  }

  async run(sessions: number): Promise<ImportLedger> {
    const configuration: Array<[string, () => Promise<void>]> = [['settings.md', () => this.settings()], ['rules', () => this.rules()], ['personalities', () => this.personalities()],
      ['projects', () => this.projects()], ['config/channels', () => this.connections()], ['commands.md', () => this.commands()]]
    for (const [name, work] of configuration) if (!this.prior || Object.keys(this.prior.failed).some(key => key === name || key.startsWith(`${name}/`))) await this.part(name, work)
    for (const id of new Set(Object.keys(this.prior?.failed ?? {}).flatMap(key => key.startsWith('attachments/') ? [key.split('/')[1]] : []))) await this.part(`attachments/${id}`, () => this.fetch(id))
    await this.part('chats', () => this.chats())
    await this.part('inbound_receipts', () => this.receipts())
    this.ledger.sessions = sessions
    if (JSON.stringify(this.ledger) !== JSON.stringify(this.prior)) await this.files.write(`${this.base}/${LEDGER}`, JSON.stringify(this.ledger, null, 2))
    return { ...this.ledger, ...(this.kept.length ? { kept: this.kept } : {}), ...(this.limited ? { limited: this.limited } : {}) }
  }

  private note(message: string): void { if (!this.ledger.log.includes(message)) this.ledger.log.push(message) }
  private read(name: string): Promise<string | null> { return this.files.read(`${this.base}/${name}`) }
  /** Runs one part of the import. What cannot be read or written stops nothing else: it is named in `failed` and tried again. */
  private async part(name: string, work: () => Promise<void>): Promise<void> { try { await work() } catch (error) { this.ledger.failed[name] = reason(error) } }
  /** Whether a later start still has to copy this entry of a configuration folder: one that was copied and then deleted here stays deleted. */
  private wanted(folder: string, entry: string): boolean { return !this.prior || folder in this.prior.failed || `${folder}/${entry}` in this.prior.failed }
  /** Writes a configuration note of this version when there is none yet, or only the untouched one a start wrote (`seed`). */
  private async place(name: string, content: string, seed?: string): Promise<boolean> {
    const file = configurationPath(this.root, name), current = await readDocument(file, this.api)
    if (current.content && current.content !== seed) return false
    await writeDocument(file, content, current.revision, this.api)
    return true
  }
  /** As `place`, for a note a person may have changed here before the old one could be copied: theirs stays, and they are told. */
  private async replace(old: string, name: string, content: string, seed?: string): Promise<void> {
    if (await this.place(name, content, seed) || await this.read(name) === content) return
    this.note(`${old} was not taken over: ${name} was already changed here.`)
    this.kept.push(old)
  }
  private async rows<T extends DatasetRecord>(name: string, where: DatasetWhere = {}, select?: string[]): Promise<T[]> {
    const rows: T[] = []
    let cursor: string | undefined
    do {
      const page = await boundedQuery(this.api.data.dataset<T>(name), { where, cursor, limit: 200, ...(select ? { select } : {}) })
      rows.push(...page.rows)
      cursor = page.cursor
    } while (cursor)
    return rows
  }

  // ── Configuration ───────────────────────────────────────────────────────────

  private async settings(): Promise<void> {
    const source = await this.read('settings.md')
    let metadata: Record<string, unknown> | undefined, body = ''
    try { if (source) ({ metadata, body } = parseMarkdown(source, loose, 'settings.md')) } catch (error) { this.note(`settings.md could not be read (${reason(error)}).`) }
    if (!metadata) {
      const copy = parseJson(await this.read('runtime/configuration/settings.last-valid.json')) as { settings?: Record<string, unknown> } | null
      if (!copy?.settings || typeof copy.settings !== 'object') return
      this.note('The settings come from the last valid copy Assistant 2.x kept.')
      metadata = copy.settings
    }
    const { schemaVersion: _version, ...values } = metadata
    const { value, dropped } = accepted(savedSettingsSchema, values)
    // It stays refused in the new note, so its stricter side holds until the person sets it again (`settingsOf`).
    for (const { path: key } of dropped) this.note(`settings.md: the value of ${key} is not valid here. It was copied as it is and has to be set again.`)
    await this.replace('settings.md', SETTINGS_NOTE, formatMarkdown(withRefused(value, values, dropped), body || '# Assistant settings'), settingsSeed(this.api))
  }

  /** `rules/*.md` applied to every conversation; here such a note is a drop-in note in `instructions/`. */
  private async rules(): Promise<void> {
    for (const entry of await this.files.list(`${this.base}/rules`)) {
      if (entry.kind !== 'file' || !entry.name.endsWith('.md') || entry.name.startsWith('.') || !this.wanted('rules', entry.name)) continue
      await this.part(`rules/${entry.name}`, async () => {
        const source = await this.read(`rules/${entry.name}`)
        if (!source?.trim()) return
        let content = relocated(source, relativeAssistantNote(`rules/${entry.name}`))
        try { parseMarkdown(content, included, entry.name) } catch { content = formatMarkdown({ includes: [] }, source) }
        if (!isBuiltInInstructionNote(entry.name) && (await this.place(`instructions/${entry.name}`, content) || await this.read(`instructions/${entry.name}`) === content)) return
        if (!await this.place(`instructions/rule-${entry.name}`, content)) this.note(`rules/${entry.name} was not copied: instructions/ already has notes of that name.`)
      })
    }
  }

  private async personalities(): Promise<void> {
    for (const entry of await this.files.list(`${this.base}/personalities`)) {
      const id = entry.name, folder = `personalities/${id}`
      if (entry.kind !== 'directory' || !isSafeName(id) || !this.wanted('personalities', id)) continue
      await this.part(folder, async () => {
        const source = await this.read(`${folder}/instructions.md`), profile = parseJson(await this.read(`${folder}/profile.json`)) as { name?: string; isDefault?: boolean } | null
        if (!source?.trim() && !profile) return
        let content = relocated(source ?? '', relativeAssistantNote(`${folder}/instructions.md`))
        if (!content.replace(/^\uFEFF/, '').startsWith('---')) {
          const routing = routingSchema.safeParse(parseJson(await this.read(`${folder}/routing.json`)))
          content = formatMarkdown({ schemaVersion: 1, id, name: profile?.name || (id === DEFAULT_PROFILE_ID ? 'Default' : id), isDefault: profile?.isDefault ?? id === DEFAULT_PROFILE_ID, routing: routing.success ? routing.data : DEFAULT_ROUTING, includes: [] }, content)
        }
        await this.replace(`${folder}/instructions.md`, `${folder}.md`, content, id === DEFAULT_PROFILE_ID ? defaultPersonalityNote() : undefined)
      })
    }
  }

  private async projects(): Promise<void> {
    for (const row of await this.rows<DatasetRecord & { id: string; name: string; instructions: string; folders: unknown; createdAt: number; updatedAt: number; deleting?: boolean }>('projects')) {
      if (row.deleting || !this.wanted('projects', row.id)) continue
      await this.part(`projects/${row.id}`, async () => {
        const file = `config/projects/${row.id}.md`, source = await this.read(file)
        let name = row.name, body = row.instructions ?? '', includes: string[] = []
        try {
          if (source) { const note = parseMarkdown(relocated(source, relativeAssistantNote(file)), included, file); name = String(note.metadata.name ?? name); body = note.body; includes = note.metadata.includes ?? [] }
        } catch (error) { this.note(`${file} is not valid (${reason(error)}); the project keeps the values of the database.`) }
        const folders = (Array.isArray(row.folders) ? row.folders : []).filter(folder => z.string().uuid().safeParse(folder).success)
        const project = projectSchema.safeParse({ id: row.id, name, folders, createdAt: row.createdAt, updatedAt: row.updatedAt, includes })
        if (project.success) await this.place(`projects/${row.id}.md`, formatMarkdown(project.data, body))
        else this.note(`Project ${row.id} was not imported (${reason(project.error)}).`)
      })
    }
  }

  /**
   * The Telegram and WhatsApp connections and their Guard layers. A connection is only listed (and so only ever runs) when
   * its note is valid and the layers of all connections could be read: none may start with fewer limits than it had.
   */
  private async connections(): Promise<void> {
    const index = await this.read('config/channels.md')
    if (!index) return
    const note = parseMarkdown(index, listedConnections, 'config/channels.md'), layers = await this.read('runtime/configuration/channel-policies.json')
    // 2.x writes this file with every list of connections, and never empty: a missing or empty one lost its layers, so it is no "without limits".
    if (layers === null && note.metadata.connections.length) throw new Error('The Guard layers of the connections are missing')
    const policies = layers === null ? {} : parseJson(layers) as Record<string, unknown> | null
    if (!policies || typeof policies !== 'object' || Array.isArray(policies)) throw new Error('The Guard layers of the connections cannot be read')
    const connections: string[] = []
    for (const id of note.metadata.connections) {
      if (!this.wanted('config/channels', id)) continue
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) { this.note(`Connection ${id} was not imported (invalid name).`); continue }
      await this.part(`config/channels/${id}`, async () => {
        const file = `config/channels/${id}.md`, source = await this.read(file)
        let content: string, allowFrom: string[]
        try {
          if (!source) throw new Error('its note is missing')
          content = relocated(source, relativeAssistantNote(file)); ({ allowFrom } = parseMarkdown(content, channelSchema, file).metadata)
        } catch (error) { this.note(`Connection ${id} was not imported (${reason(error)}).`); return }
        await this.place(`channels/${id}/channel.md`, content)
        connections.push(id)
        for (const group of allowFrom.filter(isGroup)) this.note(`Connection ${id}: only members listed by their own ID can use the Assistant in the group ${group}. Add their IDs under Allowed senders.`)
      })
    }
    // Beside the connections this version may have by now, and their layers before the index: listing is what lets one run.
    const layersFile = configurationPath(this.root, 'channels/policies.json'), indexFile = configurationPath(this.root, CHANNEL_INDEX)
    const own = await readDocument(layersFile, this.api), listed = await readDocument(indexFile, this.api)
    const present = listed.content ? parseMarkdown(listed.content, listedConnections, CHANNEL_INDEX) : null
    const added = connections.filter(id => !present?.metadata.connections.includes(id)), limited = added.filter(id => policies[id] !== undefined)
    if (added.length && !own.content && present?.metadata.connections.length) throw new Error(LAYERS_MISSING)
    // Written for connections without layers too: a list without this file counts as one that lost them.
    if (limited.length || added.length && !own.content) {
      const merged = { ...(own.content ? z.record(z.unknown()).parse(JSON.parse(own.content)) : {}), ...Object.fromEntries(limited.map(id => [id, policies[id]])) }
      await writeDocument(layersFile, JSON.stringify(merged, null, 2) + '\n', own.revision, this.api)
    }
    if (added.length || !present) await writeDocument(indexFile, formatMarkdown({ connections: [...present?.metadata.connections ?? [], ...added] }, present?.body || note.body || '# Connections'), listed.revision, this.api)
  }

  /** The notes in `commands/` are this version's too, but every one of them is a command: there is no list beside them. */
  private async commands(): Promise<void> {
    const source = await this.read('commands.md')
    if (!source) return
    let listed: Set<string>
    try { listed = new Set(parseMarkdown(source, z.object({ commands: z.array(z.string()).default([]) }).passthrough(), 'commands.md').metadata.commands) }
    catch (error) { this.note(`commands.md is not valid (${reason(error)}).`); return }
    for (const entry of await this.files.list(`${this.base}/commands`)) if (entry.kind === 'file' && entry.name.endsWith('.md') && !listed.has(entry.name.slice(0, -3))) this.note(`The command /${entry.name.slice(0, -3)} was removed in Assistant 2.x and is active again, because its note is still there.`)
  }

  // ── Chats ───────────────────────────────────────────────────────────────────

  private async chats(): Promise<void> {
    const { sources, broken, unread } = await this.folders()
    const removed = new Set((await this.rows<DatasetRecord & { id: string }>('chat_cleanup')).map(row => String(row.id)))
    const cleared = new Set((await this.rows<Row>('conversation_deletions', {}, ['id', 'conversationId'])).map(row => String(row.conversationId ?? row.id)))
    const known = new Set([...Object.values(this.ledger.chats).map(value => value.id), ...sources.map(source => source.meta.id)])
    // A chat the database holds and no folder: 2.x writes the folder after the database, and again at its next start.
    for (const { id } of await this.rows<Row>('sessions', {}, ['id'])) {
      if (known.has(id) || removed.has(id) || cleared.has(id)) continue
      let thread: OldSession['thread']
      try { thread = (await this.session(id))?.thread } catch (error) { this.ledger.failed[`sessions/${id}`] = reason(error); continue }
      if (!thread) continue
      const homes = [`chats/${safeSegment(id)}`, ...thread.channelId ? [`channels/${safeSegment(thread.channelId)}/${safeSegment(id)}`] : []]
      // Its folder is there but could not be read just now: it is tried again as a whole, not taken from the database.
      if ([...unread].some(folder => homes.some(home => home === folder || home.startsWith(`${folder}/`)))) {
        const conversation = conversationOf({ ...thread, id })
        if (conversation) this.held.add(conversation)
        continue
      }
      const key = homes.find(home => broken.has(home))
      if (key) broken.delete(key)
      sources.push({ key: key ?? `sessions/${id}`, folder: Boolean(key), meta: { ...thread, id } })
      this.note(`${key ?? `Chat ${id}`} was taken from the database, because its settings.json ${key ? 'cannot be read' : 'does not exist'}.`)
    }
    for (const [key, message] of broken) this.ledger.failed[key] = message
    const waiting = sources.filter(source => !removed.has(source.meta.id))
    if (!waiting.length) return
    for (const row of await this.rows<DatasetRecord & OldAttachment & { state: string }>('attachments')) if (row.state === 'ready') this.attachments.set(row.id, row)
    for (const { attachmentId, chatId } of await this.rows<DatasetRecord & { attachmentId: string; chatId: string }>('attachment_refs')) {
      const record = this.attachments.get(attachmentId)
      if (record) this.references.set(chatId, [...this.references.get(chatId) ?? [], record])
    }
    // Two old chats can be one Telegram or WhatsApp conversation: the one used last continues it, so it comes first.
    for (const source of waiting.sort((a, b) => (b.meta.updatedAt ?? 0) - (a.meta.updatedAt ?? 0))) {
      try { this.ledger.chats[source.key] = { id: source.meta.id, chat: await this.chat(source) } }
      catch (error) {
        this.ledger.failed[source.key] = reason(error)
        const conversation = conversationOf(source.meta)
        if (conversation) this.held.add(conversation)
      }
    }
  }

  /** The chat folders of 2.x that were not imported yet, those whose `settings.json` is not valid, and those that cannot be opened now. */
  private async folders(): Promise<{ sources: Source[]; broken: Map<string, string>; unread: Set<string> }> {
    const keys: string[] = [], sources: Source[] = [], broken = new Map<string, string>(), unread = new Set<string>()
    const open = async (folder: string, work: () => Promise<void>) => { try { await work() } catch (error) { this.ledger.failed[folder] = reason(error); unread.add(folder) } }
    const inside = async (folder: string) => { for (const entry of await this.files.list(`${this.base}/${folder}`)) if (entry.kind === 'directory' && !entry.name.startsWith('.')) keys.push(`${folder}/${entry.name}`) }
    await inside('chats')
    for (const entry of await this.files.list(`${this.base}/channels`)) if (entry.kind === 'directory') await open(`channels/${entry.name}`, () => inside(`channels/${entry.name}`))
    for (const key of keys) if (!this.ledger.chats[key]) await open(key, async () => {
      const text = await this.read(`${key}/settings.json`)
      if (text === null) return
      const meta = parseJson(text) as OldMeta | null
      if (typeof meta?.id === 'string' && meta.id) sources.push({ key, folder: true, meta })
      else broken.set(key, 'settings.json cannot be read')
    })
    return { sources, broken, unread }
  }

  private async session(id: string): Promise<OldSession | null> {
    const row = await this.api.data.dataset<Row>('sessions').get({ id })
    return row?.payload && typeof row.payload === 'object' ? row.payload as OldSession : null
  }

  /** The messages the database holds for a chat; null when it holds none or not all of them. */
  private async stored(id: string, session: OldSession | null): Promise<AiMessage[] | null> {
    if (!session?.thread) return null
    if (session.messageRows === undefined) return session.thread.messages ?? []
    const messages = (await this.rows<Row & { position: number }>('session_messages', { conversationId: id })).filter(row => row.position < session.messageRows!).sort((a, b) => a.position - b.position)
    return messages.length === session.messageRows && messages.every((row, index) => row.position === index && isMessage(row.payload)) ? messages.map(row => row.payload as AiMessage) : null
  }

  private async thread(key: string): Promise<{ messages: AiMessage[]; damaged: number } | null> {
    const text = await this.read(`${key}/thread.jsonl`)
    if (text === null) return null
    const messages: AiMessage[] = []
    let damaged = 0
    for (const line of text.split(/\r?\n/)) if (line.trim()) {
      const message = parseJson(line)
      if (isMessage(message)) messages.push(message); else damaged++
    }
    return { messages, damaged }
  }

  private async messages({ key, folder, meta }: Source, session: OldSession | null): Promise<AiMessage[]> {
    const file = folder ? await this.thread(key) : null, stored = await this.stored(meta.id, session)
    if (!file) {
      if (!stored && session?.messageRows) throw new Error('Its messages are neither in a file nor complete in the database')
      return stored ?? []
    }
    if (file.damaged) this.note(`${key}/thread.jsonl has ${file.damaged} damaged line(s).`)
    // A damaged file is no whole copy, so it does not win over one.
    if (file.damaged && stored && stored.length > file.messages.length) { this.note(`${key}: the ${stored.length} messages of the database were taken instead of the damaged file.`); return stored }
    if (stored) {
      const first = Array.from({ length: Math.max(stored.length, file.messages.length) }).findIndex((_value, index) => messageFingerprint(stored[index]) !== messageFingerprint(file.messages[index]))
      // 2.x writes the database first, so a file that is its exact beginning only missed the last write.
      if (first === file.messages.length) { this.note(`${key}: the file ends after ${first} of the ${stored.length} messages of the database; the database was taken.`); return stored }
      if (first >= 0) this.note(`${key}: the file (${file.messages.length} messages) and the database (${stored.length}) differ from message ${first + 1} on; the file was taken.`)
    }
    return file.messages
  }

  /**
   * The id a chat gets: a Telegram or WhatsApp chat the one its next message looks for, any other its own, and one made
   * from its old folder when those are taken: by a chat of this version, or by a folder that holds another chat of 2.x
   * (deleting the one here would take that folder along). `present` means an earlier import already finished it.
   */
  private async target({ key, meta }: Source): Promise<{ id: string; present: boolean }> {
    const channel = conversationOf(meta), ids = new Set([channel, meta.id, safeSegment(meta.id), `import-${stableId(key)}`])
    // The newer chat of this conversation failed and gets the id when it is tried again.
    if (channel && this.held.has(channel)) ids.delete(channel)
    for (const id of ids) {
      if (!id || !isChatId(id)) continue
      const saved = await this.store.meta(id) as (ChatFile & { imported?: ImportMark }) | null
      if (saved?.imported?.from === key) return { id, present: true }
      if (saved || await this.files.stat(this.store.file(id, 'chat.json')) || key !== `chats/${id}` && await this.files.stat(`${this.store.dir(id)}/settings.json`)) continue
      if (channel && id !== channel) this.note(`${key} belongs to the same conversation as a newer chat and stays beside it as ${id}.`)
      else if (!channel && id !== meta.id) this.note(`${key}: another chat has the id ${meta.id}, or it cannot be used here; this one was imported as ${id}.`)
      return { id, present: false }
    }
    throw new Error('No conversation id is free for it')
  }

  private async chat(source: Source): Promise<string> {
    const { key, folder } = source, { id, present } = await this.target(source)
    if (present) { await this.fetch(id); return id }
    // A chat whose project is not here loses the link to it with its first save, so it waits for the project.
    const { projectId } = source.meta
    if (projectId && ('projects' in this.ledger.failed || `projects/${projectId}` in this.ledger.failed)) throw new Error(`Its project ${projectId} could not be copied yet`)
    const session = await this.session(source.meta.id), messages = structuredClone(await this.messages(source, session))
    const { instructionsPath: _path, quiz: _quiz, question: _question, pendingMessages, messages: _messages, ...meta } = structuredClone(source.meta) as OldMeta & { messages?: unknown }
    let instructions: string | null = null
    const note = folder ? await this.read(`${key}/settings.md`) : null
    if (note) {
      const file = relativeAssistantNote(`${key}/settings.md`)
      // The text a person wrote is kept even when a setting above it, or all of them, cannot be read.
      let body = note.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '').trim(), includes: string[] = []
      try {
        const parsed = parseMarkdown(relocated(note, file), loose, file), { value, dropped } = accepted(oldChatSettings, parsed.metadata)
        for (const { path: setting } of dropped) this.note(`${key}/settings.md: the value of ${setting} is not valid here and was left at its default.`)
        for (const setting of CHAT_SETTING_KEYS) { delete (meta as Record<string, unknown>)[setting]; if (value[setting] !== undefined) (meta as Record<string, unknown>)[setting] = value[setting] }
        body = parsed.body; includes = value.includes
      } catch (error) { this.note(`${key}/settings.md could not be read (${reason(error)}); the chat keeps the settings of settings.json.`) }
      const text = PLACEHOLDER.test(body) ? '' : body
      if (text || includes.length) instructions = formatMarkdown({ includes }, text)
      // A note over the size limit would stop every turn of the chat.
      if (instructions && utf8Size(instructions) > NOTE_LIMIT) { instructions = null; this.note(`${key}/settings.md is larger than a note may be, so its text was not taken over.`) }
    }
    // A plan of 2.x cannot be approved here (its files belong to 2.x): one that waited for approval is open for changes again.
    if (meta.plan?.status === 'review') meta.plan.status = 'changes'
    const queue = this.queue(source, id, session, pendingMessages)
    const { events, moved, later } = await this.copyAttachments(source, id, [...messages.flatMap(message => message.attachmentFiles ?? []), ...queue.flatMap(turn => turn.attachments)] as InboundAttachment[], messages.flatMap(message => message.attachmentIds ?? []))
    for (const file of [...messages.flatMap(message => message.attachmentFiles ?? []), ...queue.flatMap(turn => turn.attachments)]) file.path = moved.get(file.path) ?? file.path
    // An answer without a delivery mark is sent at the next change of its chat: what 2.x wrote counts as delivered.
    if (conversationOf(source.meta)) for (const [index, message] of messages.entries()) if (message.role === 'assistant') message.channelDeliveryId ??= `imported:${message.id ?? index}`
    // Every id a message names must be a file of the chat, or no later save of the chat goes through; `attachmentFiles` still says what was there.
    const copied = new Set(events.map(event => event.attachment.id))
    for (const message of messages) if (message.attachmentIds) message.attachmentIds = message.attachmentIds.filter(value => {
      if (!copied.has(value) && !this.attachments.has(value)) this.note(`${key}: the attachment ${value} is missing.`)
      return copied.has(value)
    })
    for (const file of queue.flatMap(turn => turn.attachments)) if (file.id && !copied.has(file.id)) delete file.id

    const file = chatFileOf({ ...meta, id, title: meta.title ?? '', createdAt: meta.createdAt ?? meta.updatedAt ?? 0, updatedAt: meta.updatedAt ?? meta.createdAt ?? 0, messages } as AiChatThread)
    const imported: ImportMark = { from: key, id: source.meta.id, version: '2.x', ...(later.length ? { files: Object.fromEntries(later.map(value => [value.id, value.from])) } : {}) }
    await this.store.commit(id, {
      messages,
      events: [...events, ...queue.map(turn => ({ type: 'turn' as const, record: { turn, state: 'PENDING' as const } }))],
      ...(queue.length ? { run: { revision: 1, state: 'INTERRUPTED' as const, runId: null, queue, paused: true, error: null } } : {})
    })
    if (instructions) await this.place(chatInstructionsNote(id).slice(ASSISTANT_DATA.length + 1), instructions)
    // Answers that blocked an action in this chat, or made Valley ask first, count for nothing here: the person has to know. One that cannot be read may be such an answer.
    const limited = folder && await this.read(`${key}/guard-overrides.json`).then(text => /"(deny|confirm)"/.test(text ?? ''), () => true)
    await this.store.writeMeta(id, { ...file, ...settingsRevision(null, file), imported } as ChatFile)
    if (limited) { this.limited++; this.note(`${key}: its "Block here" and "Always ask here" answers were not taken over. Valley's Guards decide for every chat.`) }
    for (const value of later) this.ledger.failed[`attachments/${id}/${value.id}`] = value.problem
    return id
  }

  /** The messages that still waited, held (`editing`) until the user sends them; answers and approvals of 2.x are not among them. */
  private queue({ key }: Source, id: string, session: OldSession | null, pending: ChatFile['pendingMessages']): QueuedTurn[] {
    const queue: QueuedTurn[] = []
    for (const turn of session?.queue ?? []) {
      if (turn.admissionPending || turn.id.startsWith('approval:')) { this.note(`${key}: a message that was not accepted yet, or an approval, was left out of the queue.`); continue }
      const { targetReference: _target, targetFallback: _fallback, questionId: _question, callbackData: _data, admissionPending: _pending, origin: _origin, ...kept } = turn as QueuedTurn & { origin?: unknown }
      queue.push({ ...structuredClone(kept), conversationId: id, attachments: structuredClone(kept.attachments ?? []), editing: true })
    }
    for (const item of pending ?? []) if (!queue.some(turn => turn.id === item.id)) queue.push({ id: item.id, conversationId: id, text: item.text, attachments: structuredClone(item.attachments ?? []), createdAt: Date.now(), priority: 0, editing: true })
    if (queue.length) this.note(`${key}: ${queue.length} waiting message(s) were kept in the queue and are not sent by themselves.`)
    if (session?.currentTurn && !queue.some(turn => turn.id === session.currentTurn!.id)) this.note(`${key}: the turn that was running when Assistant 2.x stopped is not continued.`)
    return queue
  }

  /**
   * Copies the chat's files into its `attachments/` folder. A file that is gone stays a reference to where it was. One
   * that cannot be read or copied now does not hold back its chat: its record already names its place in the folder, and
   * every later start tries to put it there (`fetch`).
   */
  private async copyAttachments({ key, meta }: Source, id: string, mentions: InboundAttachment[], ids: string[]) {
    const wanted = new Map<string, OldAttachment>(), moved = new Map<string, string>(), names = new Set<string>()
    const events: Array<{ type: 'attachment'; attachment: ChatAttachment }> = [], later: Array<{ id: string; from: string; problem: string }> = []
    for (const record of [...this.references.get(meta.id) ?? [], ...ids.flatMap(value => this.attachments.get(value) ?? [])]) wanted.set(record.id, record)
    const paths = new Set([...wanted.values()].map(record => record.path))
    for (const mention of mentions) {
      if (!mention.path || paths.has(mention.path)) continue
      // Without a record only a file in the Assistant's own or this chat's folder is the chat's; any other is the user's.
      const record = mention.id ? this.attachments.get(mention.id) : undefined
      if (!record && !presentPath(mention.path).startsWith(`${ASSISTANT_DATA}/`) && !mention.path.includes(`/${meta.id}/`)) continue
      const known = record?.path === mention.path ? record : { ...mention, id: mention.id && !wanted.has(mention.id) ? mention.id : stableId(`${id}:${mention.path}`) }
      wanted.set(known.id, known); paths.add(known.path)
    }
    for (const record of [...wanted.values()].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || (a.id < b.id ? -1 : 1))) {
      const name = attachmentFileName(record.fileName || path.basename(record.path)), ext = path.extname(name), stem = name.slice(0, name.length - ext.length)
      let free = name, sha256 = record.sha256 ?? ''
      for (let n = 2; names.has(free.toLocaleLowerCase()); n++) free = `${stem} (${n})${ext}`
      try {
        const copied = await this.copy(key, record.path, `${this.store.attachmentsDir(id)}/${free}`, sha256)
        if (copied === null) continue
        sha256 = copied
        names.add(free.toLocaleLowerCase())
      } catch (error) {
        // A name of its own, so that no file added to the chat meanwhile takes its place.
        free = attachmentFileName(`${stem.slice(0, 80)} ${record.id}${ext}`)
        later.push({ id: record.id, from: record.path, problem: reason(error) })
      }
      const target = path.relative(this.root, `${this.store.attachmentsDir(id)}/${free}`)
      moved.set(record.path, target)
      events.push({ type: 'attachment', attachment: { id: record.id, path: target, fileName: record.fileName || name, mime: record.mime || 'application/octet-stream', kind: record.kind, sha256, createdAt: record.createdAt ?? 0, state: 'ready' } })
    }
    return { events, moved, later }
  }

  /** Copies one file and returns its hash; null when it is gone or lies where no attachment can. An error names the file. */
  private async copy(key: string, saved: string, to: string, sha256: string): Promise<string | null> {
    const from = presentPath(saved)
    if (!from.startsWith(`${ASSISTANT_DATA}/`)) {
      const blobs = from.lastIndexOf('/blobs/')
      try { fs.bindAttachmentFolder(blobs >= 0 ? from.slice(0, blobs) : path.dirname(path.dirname(from))) } catch { this.note(`${key}: the attachment ${from} lies outside the folders this version reads.`); return null }
    }
    try {
      const source = path.join(this.root, from), found = await this.files.stat(source)
      if (!found) { this.note(`${key}: the attachment ${from} is missing.`); return null }
      await fs.copyFile(source, to, this.api)
      if ((await this.files.stat(to))?.size !== found.size) throw new Error('the copy is not complete')
      return sha256 || await this.hash(to)
    } catch (error) {
      await this.files.remove(to).catch(() => undefined)
      throw new Error(`${from}: ${reason(error)}`)
    }
  }

  /** Puts the files an earlier start could not copy into their chat. One the user removed from it meanwhile is left out. */
  private async fetch(id: string): Promise<void> {
    const imported = (await this.store.meta(id) as (ChatFile & { imported?: ImportMark }) | null)?.imported
    if (!imported?.files) return
    const { attachments } = await this.store.log(id)
    for (const [name, from] of Object.entries(imported.files)) {
      const record = attachments.get(name), entry = `attachments/${id}/${name}`
      if (record) await this.part(entry, async () => {
        const to = path.join(this.root, record.path)
        if (!(this.prior && entry in this.prior.failed) && await this.files.stat(to)) return
        const sha256 = await this.copy(imported.from, from, to, record.sha256)
        if (sha256 && sha256 !== record.sha256) await this.store.append(id, [{ type: 'attachment', attachment: { ...record, sha256 } }])
      })
    }
  }

  private async hash(file: string): Promise<string> {
    const location = await fs.storageLocation(file, 'read', this.api), hasher = sha256.create()
    for (let offset = 0; ;) {
      const part = await this.api.storage.readBytes(location, { offset, maxBytes: 1024 * 1024 })
      hasher.update(fs.base64Bytes(part.base64))
      if (part.done) return bytesToHex(hasher.digest())
      if (part.nextOffset <= offset) throw new Error('Reading an attachment stalled')
      offset = part.nextOffset
    }
  }

  // ── Channel receipts ────────────────────────────────────────────────────────

  /** The provider events 2.x accepted in the last week, so one that is delivered again is not answered a second time. */
  private async receipts(): Promise<void> {
    const chats = new Map(Object.values(this.ledger.chats).map(value => [value.id, value.chat])), store = channelStore(this.api), fresh = new Map<string, InboundReceipt[]>()
    for (const { payload } of await this.rows<Row>('inbound_receipts')) {
      const receipt = payload as InboundReceipt | null
      if (!receipt?.id || !receipt.channelId || !receipt.chatRef || !isSafeName(receipt.channelId) || !(Date.now() - receipt.receivedAt < RECEIPT_MS)) continue
      if (await store.get(receipt.channelId, 'receipt', receipt.id)) continue
      const conversationId = chats.get(receipt.conversationId) ?? channelConversationId(receipt.channelId, receipt.chatRef)
      fresh.set(receipt.channelId, [...fresh.get(receipt.channelId) ?? [], { ...receipt, conversationId }])
    }
    for (const [channelId, receipts] of fresh) await store.put(channelId, 'receipt', ...receipts)
  }
}

/** The same id for the same file at every try, in the form of the ids an import of this version makes. */
function stableId(value: string): string {
  const hex = bytesToHex(sha256(new TextEncoder().encode(value)))
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/**
 * Imports what Assistant 2.x left in this realm. A realm it never ran in, or one already imported, costs two reads. It
 * never rejects: what went wrong is in `failed`, the Assistant starts without it and the next start tries again.
 */
export async function import21(api: OwnerApi = backendApi(), root = REALM_ROOT): Promise<ImportLedger | null> {
  let prior: ImportLedger | null = null
  try {
    const store = chatStore(api, root)
    prior = parseJson(await store.files.read(`${store.base}/${LEDGER}`)) as ImportLedger | null
    if (!prior && !(await store.files.list(store.base)).some(entry => TRACES.has(entry.name))) return null
    const { revision = 0 } = await api.data.dataset('sessions').query({ select: ['id'], limit: 1 })
    if (prior && prior.sessions === revision && !Object.keys(prior.failed).length) return prior
    return await new Import(api, root, store, prior).run(revision)
  } catch (error) {
    return { ...(prior ?? emptyLedger()), failed: { ...prior?.failed, [LEDGER]: reason(error) } }
  }
}
