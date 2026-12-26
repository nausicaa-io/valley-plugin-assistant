// @vitest-environment node
import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginBackendApi } from '@valley/plugin-sdk'
import { initBackend } from '../src/backend/runtime'
import { channelConversationId } from '../src/backend/channels/conversation'
import { ChannelReplyService } from '../src/backend/channels/replies'
import { channelConfigurationRevisions, readChannelConfigurations, writeChannelConfigurations } from '../src/backend/configuration/channels'
import { readProject } from '../src/backend/configuration/conversations'
import { dropInInstructionNotes } from '../src/backend/configuration/instructions'
import { formatMarkdown } from '../src/backend/configuration/markdown'
import { effectiveSettings, readSettingsDocument, saveSettings } from '../src/backend/configuration/settings'
import { importAttachment, readConversationAttachment, resumeAttachmentCleanup, unmarkChatDeleting } from '../src/backend/attachments'
import { SessionCoordinator } from '../src/backend/engine/coordinator'
import { channelStore } from '../src/backend/persistence/channelStore'
import { chatStore, type ChatFile } from '../src/backend/persistence/chatStore'
import { import21, type ImportMark } from '../src/backend/persistence/import21'
import { ensureScaffold, readPersonality } from '../src/backend/store'
import { captureChat, chatRevision, deleteChat, listChats, readChat, renameChat, restoreChat, saveChat } from '../src/backend/threads'
import { datasetFixture } from './backendDatasetFixture'

// ── A realm in memory ─────────────────────────────────────────────────────────

const DATA = '.valley/plugins/data/nausicaa.assistant'
const files = new Map<string, Uint8Array>(), grants = new Map<string, string>(), revisions = new Map<string, { content: string | null; revision: number }>()
/** Files that cannot be looked at now, and files that can be seen but not read. */
const busy = new Set<string>(), locked = new Set<string>()
const encoder = new TextEncoder(), decoder = new TextDecoder()
const locate = (location: { handle: string; path: string }) => `${grants.get(location.handle)}/${location.path}`.replace(/\/$/, '')
const snapshot = (path: string) => {
  const content = files.has(path) ? decoder.decode(files.get(path)) : null, previous = revisions.get(path)
  const value = { content, revision: previous ? previous.revision + Number(previous.content !== content) : content === null ? 0 : 1 }
  revisions.set(path, value)
  return value
}
const join = (path: string, value: Uint8Array, append?: boolean) => { const previous = append ? files.get(path) ?? new Uint8Array() : new Uint8Array(), next = new Uint8Array(previous.length + value.length); next.set(previous); next.set(value, previous.length); files.set(path, next) }
const below = (path: string) => [...files.keys()].filter(file => file.startsWith(`${path}/`))
const storage = {
  open: async ({ area, path, mode }: { area: string; path: string; mode: string }) => { const handle = crypto.randomUUID(); grants.set(handle, area === 'metadata' ? `.valley/${path}` : path); return { handle, path, kind: 'directory', mode } },
  close: async (handle: string) => { grants.delete(handle) },
  readDocument: async (location: { handle: string; path: string }) => { const value = snapshot(locate(location)); return { content: value.content ?? '', revision: value.revision } },
  writeDocument: async (location: { handle: string; path: string }, input: { content: string | null; expectedRevision: number }) => ({ revision: (await storage.writeDocuments([{ location, ...input }])).revisions[0] }),
  writeDocuments: async (entries: Array<{ location: { handle: string; path: string }; content: string | null; expectedRevision: number }>) => {
    for (const entry of entries) if (snapshot(locate(entry.location)).revision !== entry.expectedRevision) throw Object.assign(new Error('Revision conflict'), { code: 'REVISION_CONFLICT' })
    return { revisions: entries.map(entry => { const path = locate(entry.location); if (entry.content === null) files.delete(path); else files.set(path, encoder.encode(entry.content)); return snapshot(path).revision }) }
  },
  stat: async (location: { handle: string; path: string }) => { const path = locate(location), value = files.get(path); if (busy.has(path)) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); return value ? { name: path.split('/').at(-1)!, kind: 'file', size: value.length, mtimeMs: 1 } : below(path).length ? { name: path.split('/').at(-1)!, kind: 'directory', size: 0, mtimeMs: 1 } : null },
  list: async (location: { handle: string; path: string }) => { const path = locate(location); return [...new Set(below(path).map(file => file.slice(path.length + 1).split('/')[0]))].map(name => ({ name, kind: files.has(`${path}/${name}`) ? 'file' : 'directory', size: 0, mtimeMs: 0 })) },
  readBytes: async (location: { handle: string; path: string }, { offset = 0, maxBytes = 1024 } = {}) => { const value = files.get(locate(location)); if (!value) throw new Error('missing'); const bytes = value.subarray(offset, offset + maxBytes); return { base64: Buffer.from(bytes).toString('base64'), nextOffset: offset + bytes.length, done: offset + bytes.length >= value.length } },
  write: async (location: { handle: string; path: string }, text: string, append?: boolean) => join(locate(location), encoder.encode(text), append),
  writeBytes: async (location: { handle: string; path: string }, base64: string, append?: boolean) => join(locate(location), Buffer.from(base64, 'base64'), append),
  mkdir: async () => {},
  copy: vi.fn(async (from: { handle: string; path: string }, to: { handle: string; path: string }) => { const value = files.get(locate(from)); if (locked.has(locate(from))) throw new Error('EACCES'); if (!value) throw new Error('missing'); files.set(locate(to), value.slice()) }),
  move: async (from: { handle: string; path: string }, to: { handle: string; path: string }) => {
    const source = locate(from), target = locate(to), inside = files.has(source) ? [source] : below(source)
    if (!inside.length) throw new Error('missing')
    for (const file of inside) { files.set(target + file.slice(source.length), files.get(file)!); files.delete(file) }
  },
  remove: async (location: { handle: string; path: string }) => { const path = locate(location); for (const file of [path, ...below(path)]) files.delete(file) }
}
let api: PluginBackendApi
beforeEach(() => {
  files.clear(); grants.clear(); revisions.clear(); busy.clear(); locked.clear(); storage.copy.mockClear()
  api = { storage, data: datasetFixture(), settings: { get: () => ({}) }, policy: { checkFile: async () => {} }, process: { shutdown: async () => {} }, rpc: { emit: vi.fn() }, cache: { clear: async () => ({ deleted: 0 }), delete: async () => false, keys: async () => ({ keys: [], more: false }), get: async () => undefined, set: async () => {} } } as unknown as PluginBackendApi
  initBackend(api)
})

// ── What Assistant 2.1.9 and 2.2.0 wrote (invented content) ───────────────────

const MOSS = '11111111-1111-4111-8111-111111111111', EMPTY = '22222222-2222-4222-8222-222222222222', PROJECT = '33333333-3333-4333-8333-333333333333'
const PICTURE = '44444444-4444-4444-8444-444444444444', BLOB = '55555555-5555-4555-8555-555555555555', GRANT = '66666666-6666-4666-8666-666666666666', TURN = '77777777-7777-4777-8777-777777777777'
const BOT = 'telegram-meadow', OLD_CHANNEL = `tg-${BOT}-9001`, HASHED = channelConversationId(BOT, '-700', '5')
const model = { provider: 'anthropic', model: 'claude-haiku-4-5' }
const routing = { auto: false, default: model, rules: [] }
const PLACEHOLDER = '# Conversation instructions\n\nAdd instructions for this conversation here, or use includes to link a Markdown note. Model, personality, parser and custom commands are configured in frontmatter. Chat identity, history and approval state are managed separately.'
type Message = Record<string, unknown>
type Meta = Record<string, unknown> & { id: string }
const text = (path: string, value: string) => files.set(path, encoder.encode(value))
const json = (path: string, value: unknown) => text(path, JSON.stringify(value, null, 2))
const read = (path: string) => decoder.decode(files.get(path))
const put = (dataset: string, ...rows: Array<Record<string, unknown>>) => api.data.transaction(rows.map(values => ({ dataset, operation: 'upsert' as const, values: values as never })))
const durable = (id: string, conversationId: string, state: string, payload: unknown) => ({ id, conversationId, state, revision: 1, payload, updatedAt: 1 })

/** A chat as `saveChat` and the session commit of 2.x left it. */
async function oldChat(folder: string, meta: Meta, messages: Message[], options: { note?: string; stored?: Message[]; queue?: unknown[]; file?: boolean } = {}) {
  const full = { createdAt: 10, updatedAt: 20, model: null, title: 'Untitled', preview: '', messageCount: messages.length, configurationRevision: 1, configurationHash: 'old', instructionsPath: `${DATA}/${folder}/settings.md`, ...meta }
  if (options.file !== false) {
    json(`${DATA}/${folder}/settings.json`, full)
    text(`${DATA}/${folder}/settings.md`, options.note ?? formatMarkdown({ schemaVersion: 1, ...(full.model ? { model: full.model } : {}), includes: [] }, PLACEHOLDER))
    text(`${DATA}/${folder}/thread.jsonl`, messages.map(message => JSON.stringify(message)).join('\n') + (messages.length ? '\n' : ''))
  }
  const stored = options.stored ?? messages
  await put('sessions', durable(meta.id, meta.id, 'IDLE', { conversationId: meta.id, revision: 1, state: 'IDLE', runId: null, streamingText: '', queue: options.queue ?? [], paused: false, error: null, context: null, thread: { ...full, messages: [] }, messageRows: stored.length }))
  if (stored.length) await put('session_messages', ...stored.map((payload, position) => ({ ...durable(`${meta.id}:${position}`, meta.id, 'STORED', payload), position })))
}

async function oldRealm(version: '2.1.9' | '2.2.0') {
  // Configuration
  text(`${DATA}/README.md`, '# Assistant home\n')
  text(`${DATA}/settings.md`, formatMarkdown({ schemaVersion: 1, showTelegram: false, defaultProfileId: 'naturalist', attachmentParser: 'markitdown', attachmentFolder: 'meadow/media', importMaxBytes: 33554432, commandReporting: 'concise',
    instructions: { global: `${DATA}/instructions/global.md`, voice: `${DATA}/instructions/voice.md` } }, '# Assistant settings\n\nMy own remark.'))
  for (const name of ['global', 'realm', 'external', 'tools', 'plan', 'telegram', 'whatsapp', 'chat-naming', 'voice']) text(`${DATA}/instructions/${name}.md`, formatMarkdown({ includes: [] }, `# ${name}\n\nThe ${name} note.`))
  text(`${DATA}/instructions/vault.md`, formatMarkdown({ includes: [] }, 'The note of an earlier version.'))
  text(`${DATA}/rules/tone.md`, '# Tone\n\nBe concise.\n')
  text(`${DATA}/rules/global.md`, 'A rule that shares a built-in name.\n')
  text(`${DATA}/personalities/default/instructions.md`, formatMarkdown({ schemaVersion: 1, id: 'default', name: 'Default', isDefault: false, routing, includes: [] }, 'Be clear.'))
  text(`${DATA}/personalities/naturalist/instructions.md`, formatMarkdown({ schemaVersion: 1, id: 'naturalist', name: 'Naturalist', isDefault: true, routing, includes: ['../../rules/tone.md'] }, 'Describe tree species.'))
  text(`${DATA}/commands.md`, formatMarkdown({ commands: ['count'] }, '# Custom commands'))
  text(`${DATA}/commands/count.md`, formatMarkdown({ name: 'count', description: 'Counts ferns. '.repeat(30).trim(), includes: [] }, 'Count the ferns.'))
  text(`${DATA}/commands/retired.md`, formatMarkdown({ name: 'retired', includes: [] }, 'No longer listed.'))
  text(`${DATA}/config/projects/${PROJECT}.md`, formatMarkdown({ id: PROJECT, name: 'Fern survey', includes: [] }, 'Use Latin names.'))
  await put('projects', { id: PROJECT, name: 'Older name', instructions: '', folders: [GRANT], createdAt: 5, updatedAt: 6, deleting: false })
  text(`${DATA}/config/channels.md`, formatMarkdown({ connections: [BOT] }, '# Connections'))
  text(`${DATA}/config/channels/${BOT}.md`, formatMarkdown({ type: 'telegram', name: 'Meadow bot', allowFrom: ['9001', '-700'], enabled: true, defaultHarness: 'deepseek', attachmentParser: 'markitdown', includes: [] }, '# Meadow bot'))
  json(`${DATA}/runtime/configuration/channel-policies.json`, { [BOT]: { defaultWrite: 'deny' } })
  json(`${DATA}/runtime/configuration/settings.last-valid.json`, { hash: 'x', settings: { showTelegram: false } })
  if (version === '2.2.0') json(`${DATA}/budgets.json`, { schemaVersion: 1, budgets: [] })

  // An app chat with a picture in its own folder, one in the shared store and one that is gone
  const picture = `meadow/media/${MOSS}/moss.png`, blob = `${DATA}/attachment/blobs/ab/abcdef`
  files.set(picture, new Uint8Array([137, 80, 78, 71, 1, 2, 3])); files.set(blob, encoder.encode('a list of lichens'))
  await put('attachments', { id: PICTURE, path: picture, fileName: 'moss.png', mime: 'image/png', kind: 'image', owned: true, sha256: 'picture-hash', state: 'ready', createdAt: 11 },
    { id: BLOB, path: blob, fileName: 'moss.png', mime: 'text/plain', kind: 'file', owned: true, sha256: '', state: 'ready', createdAt: 12 })
  await put('attachment_refs', { attachmentId: PICTURE, chatId: MOSS }, { attachmentId: BLOB, chatId: MOSS })
  await oldChat(`chats/${MOSS}`, { id: MOSS, title: 'Moss survey', titleOrigin: 'manual', updatedAt: 40, pinned: true, projectId: PROJECT, harness: 'deepseek', model: { provider: 'anthropic', model: 'stale' } }, [
    { id: 'm1', role: 'user', content: 'Count the moss', ts: 11, attachmentIds: [PICTURE, BLOB], attachmentFiles: [{ fileName: 'moss.png', path: picture, kind: 'image' }, { fileName: 'moss.png', path: blob, kind: 'file' }, { fileName: 'gone.txt', path: `${DATA}/attachment/${MOSS}/gone.txt`, kind: 'file' }] },
    { id: 'm2', role: 'assistant', content: 'Twelve cushions – größer als gestern.', ts: 12 }
  ], { note: formatMarkdown({ schemaVersion: 1, model, reasoningEffort: 'high', attachmentParser: 'markitdown', includes: ['./notes.md'] }, 'Answer with a table.') })
  text(`${DATA}/chats/${MOSS}/notes.md`, 'Included text.\n')
  json(`${DATA}/chats/${MOSS}/ratings.json`, { m2: 'up' })
  if (version === '2.1.9') json(`${DATA}/chats/${MOSS}/guard-overrides.json`, { defaultWrite: 'deny' })
  await oldChat(`chats/${EMPTY}`, { id: EMPTY, title: 'Nothing yet' }, [])

  // Two Telegram chats: one under a legacy id, one in a forum topic under the id both versions compute
  await oldChat(`channels/${BOT}/${OLD_CHANNEL}`, { id: OLD_CHANNEL, title: 'Field notes', updatedAt: 60, source: 'telegram', channelId: BOT, chatRef: '9001', channelName: 'Meadow bot' }, [{ id: 'inbound:1', role: 'user', content: 'Is it raining?', ts: 50 }, { id: 'a1', role: 'assistant', content: 'Not yet.', ts: 51 }])
  await oldChat(`channels/${BOT}/${HASHED}`, { id: HASHED, title: 'Topic five', updatedAt: 70, source: 'telegram', channelId: BOT, chatRef: '-700', channelTopicId: '5', channelName: 'Meadow bot' }, [{ id: 'inbound:2', role: 'user', content: 'Hello group', ts: 60 }])
  await put('inbound_receipts', durable(`inbound:${BOT}:81`, OLD_CHANNEL, 'ACCEPTED', { id: `inbound:${BOT}:81`, conversationId: OLD_CHANNEL, channelId: BOT, chatRef: '9001', senderId: '9001', providerMessageId: '4', receivedAt: Date.now() - 3_600_000 }),
    durable(`inbound:${BOT}:3`, OLD_CHANNEL, 'ACCEPTED', { id: `inbound:${BOT}:3`, conversationId: OLD_CHANNEL, channelId: BOT, chatRef: '9001', receivedAt: 1 }))
}

const hashes = () => new Map([...files].map(([path, value]) => [path, createHash('sha256').update(value).digest('hex')]))
const oldDatasets = ['attachments', 'attachment_refs', 'chat_cleanup', 'projects', 'sessions', 'session_messages', 'conversation_deletions', 'inbound_receipts']
const rows = async () => JSON.stringify(await Promise.all(oldDatasets.map(name => api.data.dataset(name).query({ limit: 500 }))))
const saved = async (id: string) => await chatStore().meta(id) as ChatFile & { imported: ImportMark; harness?: string; attachmentParser?: string }

describe.each(['2.1.9', '2.2.0'] as const)('a realm Assistant %s wrote', version => {
  beforeEach(() => oldRealm(version))

  it('is imported whole, leaves every old file and row as it was, and a second run changes nothing', async () => {
    const before = hashes(), data = await rows()
    const ledger = (await import21())!
    expect(ledger.failed).toEqual({})
    expect(Object.keys(ledger.chats).sort()).toEqual([`channels/${BOT}/${HASHED}`, `channels/${BOT}/${OLD_CHANNEL}`, `chats/${EMPTY}`, `chats/${MOSS}`].sort())
    const chats = await listChats('/realm', true)
    expect(chats).toHaveLength(4)
    const threads = await Promise.all(chats.map(chat => readChat('/realm', chat.id)))
    expect(threads.reduce((sum, thread) => sum + thread!.messages.length, 0)).toBe(5)

    const after = hashes()
    for (const [path, hash] of before) expect([path, after.get(path)]).toEqual([path, hash])
    expect(await rows()).toBe(data)

    expect(await import21()).toEqual({ ...ledger, limited: undefined })
    expect(hashes()).toEqual(after)
    // Also when the sessions changed without a new chat, and after this version's own start-up cleanup.
    await put('sessions', (await api.data.dataset('sessions').get({ id: EMPTY })) as Record<string, unknown>)
    await import21()
    await resumeAttachmentCleanup(api as never, Date.now() + 40 * 86_400_000)
    const later = hashes()
    for (const [path, hash] of after) if (!path.endsWith('import-2x.json')) expect([path, later.get(path)]).toEqual([path, hash])
  })

  it('keeps settings, instructions, messages and files of a chat', async () => {
    const ledger = (await import21())!
    const thread = (await readChat('/realm', MOSS))!, meta = await saved(MOSS)
    // `settings.md` of the chat was the truth of 2.x for the model, not `settings.json`.
    expect(thread).toMatchObject({ title: 'Moss survey', titleOrigin: 'manual', pinned: true, projectId: PROJECT, model, reasoningEffort: 'high', updatedAt: 40 })
    expect(meta).toMatchObject({ messageCount: 2, preview: 'Twelve cushions – größer als gestern.', harness: 'deepseek', imported: { from: `chats/${MOSS}`, id: MOSS, version: '2.x' } })
    // 3.0 has no choice of a document converter; the old note keeps it.
    expect(meta).not.toHaveProperty('attachmentParser')
    expect(thread).not.toHaveProperty('harness')
    expect(thread).not.toHaveProperty('imported')
    expect(read(`${DATA}/chats/${MOSS}/instructions.md`)).toBe(formatMarkdown({ includes: [`${DATA}/chats/${MOSS}/notes.md`] }, 'Answer with a table.'))
    expect(files.has(`${DATA}/chats/${EMPTY}/instructions.md`)).toBe(false)

    const folder = `${DATA}/chats/${MOSS}/attachments`
    expect(thread.messages[0].attachmentFiles!.map(file => file.path)).toEqual([`${folder}/moss.png`, `${folder}/moss (2).png`, `${DATA}/attachment/${MOSS}/gone.txt`])
    expect(files.get(`${folder}/moss.png`)).toEqual(files.get(`meadow/media/${MOSS}/moss.png`))
    expect(read(`${folder}/moss (2).png`)).toBe('a list of lichens')
    const records = (await chatStore().log(MOSS)).attachments
    expect(records.get(PICTURE)).toMatchObject({ path: `${folder}/moss.png`, sha256: 'picture-hash', state: 'ready' })
    expect(records.get(BLOB)).toMatchObject({ path: `${folder}/moss (2).png`, sha256: createHash('sha256').update('a list of lichens').digest('hex') })
    expect(ledger.log).toContain(`chats/${MOSS}: the attachment ${DATA}/attachment/${MOSS}/gone.txt is missing.`)

    // A save of this version keeps what it does not know.
    await renameChat('/realm', MOSS, 'Moss census')
    expect(await saved(MOSS)).toMatchObject({ title: 'Moss census', harness: 'deepseek', imported: { from: `chats/${MOSS}` } })
  })

  it('gives a Telegram chat with an old id the id its next message looks for', async () => {
    await import21()
    const id = channelConversationId(BOT, '9001')
    expect((await listChats('/realm', true)).map(chat => chat.id)).not.toContain(OLD_CHANNEL)
    expect(await readChat('/realm', id)).toMatchObject({ id, title: 'Field notes', channelId: BOT, chatRef: '9001', messages: [{ id: 'inbound:1' }, { id: 'a1' }] })
    expect(await readChat('/realm', HASHED)).toMatchObject({ title: 'Topic five', channelTopicId: '5' })
    // An event 2.x answered an hour ago is not answered again; one of last year is not kept.
    expect(await channelStore().all(BOT, 'receipt')).toEqual([expect.objectContaining({ id: `inbound:${BOT}:81`, conversationId: id })])
  })

  it('takes over settings, rules, personalities, projects and connections with their Guard layers', async () => {
    const ledger = (await import21())!
    expect((await readSettingsDocument('/realm')).values).toMatchObject({ schemaVersion: 2, showTelegram: false, defaultProfileId: 'naturalist', attachmentFolder: 'meadow/media', commandReporting: 'concise' })
    await saveSettings('/realm', { showTimestamps: false }, (await readSettingsDocument('/realm')).revision)
    expect(read(`${DATA}/settings.v2.md`)).toContain('attachmentParser: markitdown')
    expect(read(`${DATA}/settings.v2.md`)).toContain('voice: ')
    expect(read(`${DATA}/settings.v2.md`)).toContain('My own remark.')

    // Rules apply to every conversation; the retired voice note and the earlier realm note do not.
    expect(await dropInInstructionNotes('/realm', await effectiveSettings('/realm'))).toEqual([`${DATA}/instructions/rule-global.md`, `${DATA}/instructions/tone.md`])
    expect(await readPersonality('/realm', 'naturalist')).toMatchObject({ name: 'Naturalist', isDefault: true, routing, instructions: 'Describe tree species.', includes: [`${DATA}/rules/tone.md`] })
    expect(await readProject('/realm', PROJECT)).toMatchObject({ name: 'Fern survey', instructions: 'Use Latin names.', folders: [GRANT], createdAt: 5 })
    expect(await readChannelConfigurations('/realm', {})).toEqual({ [BOT]: { type: 'telegram', name: 'Meadow bot', allowFrom: ['9001', '-700'], enabled: true, guard: { defaultWrite: 'deny' } } })
    expect(read(`${DATA}/channels/${BOT}/channel.md`)).toContain('defaultHarness: deepseek')
    expect(ledger.log).toContain(`Connection ${BOT}: only members listed by their own ID can use the Assistant in the group -700. Add their IDs under Allowed senders.`)
    expect(ledger.log.some(line => line.includes('/retired was removed'))).toBe(true)
  })
})

describe('the import of Assistant 2.x', () => {
  const settings = () => text(`${DATA}/settings.md`, formatMarkdown({ schemaVersion: 1 }, '# Assistant settings'))
  const said = (id: string, content: string): Message => ({ id, role: 'user', content, ts: 1 })

  it('does nothing in a realm Assistant 2.x never ran in', async () => {
    text(`${DATA}/settings.v2.md`, formatMarkdown({ schemaVersion: 2 }, '# Assistant settings'))
    const before = hashes()
    expect(await import21()).toBeNull()
    expect(hashes()).toEqual(before)
  })

  it('takes the file where it and the database differ, and says so', async () => {
    settings()
    await oldChat(`chats/${MOSS}`, { id: MOSS }, [said('a', 'One'), said('b', 'Two')], { stored: [said('a', 'One'), said('b', 'Other'), said('c', 'Three')] })
    const ledger = (await import21())!
    expect((await readChat('/realm', MOSS))!.messages.map(message => message.content)).toEqual(['One', 'Two'])
    expect(ledger.log).toContain(`chats/${MOSS}: the file (2 messages) and the database (3) differ from message 2 on; the file was taken.`)
  })

  it('takes the database where the file is its exact beginning, and says so', async () => {
    settings()
    // 2.x writes the database first: a crash before the file leaves the last messages only there.
    await oldChat(`chats/${MOSS}`, { id: MOSS }, [said('a', 'One'), said('b', 'Two')], { stored: [said('a', 'One'), said('b', 'Two'), said('c', 'Three')] })
    // The other way round, the file is the longer one.
    await oldChat(`chats/${EMPTY}`, { id: EMPTY }, [said('d', 'Four'), said('e', 'Five')], { stored: [said('d', 'Four')] })
    // Clearing a chat removes its rows before its file, so nothing of it comes back.
    await oldChat('chats/cleared', { id: 'cleared' }, [])
    files.delete(`${DATA}/chats/cleared/thread.jsonl`)
    await api.data.dataset('sessions').delete({ id: 'cleared' })
    await put('conversation_deletions', durable('cleared', 'cleared', 'DELETED', {}))
    const ledger = (await import21())!
    const contents = async (id: string) => (await readChat('/realm', id))!.messages.map(message => message.content)
    expect(await contents(MOSS)).toEqual(['One', 'Two', 'Three'])
    expect((await saved(MOSS)).messageCount).toBe(3)
    expect(ledger.log).toContain(`chats/${MOSS}: the file ends after 2 of the 3 messages of the database; the database was taken.`)
    expect(await contents(EMPTY)).toEqual(['Four', 'Five'])
    expect(ledger.log).toContain(`chats/${EMPTY}: the file (2 messages) and the database (1) differ from message 2 on; the file was taken.`)
    expect(await contents('cleared')).toEqual([])
  })

  it('takes the database for a damaged file, and for a chat without a folder unless it was removed', async () => {
    settings()
    await oldChat(`chats/${MOSS}`, { id: MOSS }, [said('a', 'One'), said('b', 'Two')])
    text(`${DATA}/chats/${MOSS}/thread.jsonl`, `${JSON.stringify(said('a', 'One'))}\n{"id":"b","role":"us`)
    await oldChat('', { id: 'fern', title: 'Only stored' }, [said('f', 'Fern')], { file: false })
    await oldChat('', { id: 'gone', title: 'Removed' }, [said('g', 'Gone')], { file: false })
    await put('conversation_deletions', durable('gone', 'gone', 'DELETED', {}))
    await import21()
    expect((await readChat('/realm', MOSS))!.messages).toHaveLength(2)
    expect(await readChat('/realm', 'fern')).toMatchObject({ title: 'Only stored', messages: [{ content: 'Fern' }] })
    expect(await readChat('/realm', 'gone')).toBeNull()
  })

  it('keeps waiting messages without sending them and carries no approval over', async () => {
    settings()
    const turn = (id: string, value: Record<string, unknown> = {}) => ({ id, conversationId: MOSS, text: `Turn ${id}`, attachments: [], createdAt: 1, priority: 0, editing: false, ...value })
    await oldChat(`chats/${MOSS}`, { id: MOSS, mode: 'plan', plan: { id: PROJECT, text: 'Plan', status: 'review', revision: 1, artifactHash: 'x', instructionSnapshotId: 'y' } }, [said('a', 'One')],
      { queue: [turn(TURN, { questionId: 'q', callbackData: 'plan:approve', targetReference: 'window' }), turn(`approval:${PROJECT}:1`), turn('late', { admissionPending: true })] })
    await import21()
    const run = (await chatStore().run(MOSS))!
    expect(run).toMatchObject({ state: 'INTERRUPTED', paused: true })
    expect(run.queue).toEqual([{ id: TURN, conversationId: MOSS, text: `Turn ${TURN}`, attachments: [], createdAt: 1, priority: 0, editing: true }])
    expect(await chatStore().running()).toEqual([MOSS])
    expect((await readChat('/realm', MOSS))!.plan!.status).toBe('changes')
  })

  it('counts a line that is no message as damaged', async () => {
    settings()
    await oldChat(`chats/${MOSS}`, { id: MOSS }, [said('a', 'One')])
    text(`${DATA}/chats/${MOSS}/thread.jsonl`, `null\n5\n"text"\n[]\n{"id":"x"}\n${JSON.stringify(said('a', 'One'))}\n`)
    const ledger = (await import21())!
    expect(ledger.failed).toEqual({})
    expect(ledger.log).toContain(`chats/${MOSS}/thread.jsonl has 5 damaged line(s).`)
    expect((await readChat('/realm', MOSS))!.messages.map(message => message.content)).toEqual(['One'])
  })

  it('keeps the instructions of a chat when a setting beside them is not valid', async () => {
    settings()
    const note = (yaml: string) => `---\n${yaml}\n---\n\nAnswer with a table.\n`, settled = { reasoningEffort: 'low' }
    await oldChat(`chats/${MOSS}`, { id: MOSS, ...settled }, [said('a', 'One')], { note: note('schemaVersion: 1\nmodel:\n  provider: anthropic\n  model: claude-haiku-4-5\nreasoningEffort: enormous\nincludes: []') })
    await oldChat(`chats/${EMPTY}`, { id: EMPTY, ...settled }, [said('b', 'Two')], { note: note('model: [unclosed') })
    const ledger = (await import21())!
    for (const id of [MOSS, EMPTY]) expect(read(`${DATA}/chats/${id}/instructions.md`)).toBe(formatMarkdown({ includes: [] }, 'Answer with a table.'))
    const [moss, empty] = [await saved(MOSS), await saved(EMPTY)]
    expect(moss.model).toEqual(model)
    expect(moss.reasoningEffort).toBeUndefined()
    expect(empty.reasoningEffort).toBe('low')
    expect(ledger.log).toContain(`chats/${MOSS}/settings.md: the value of reasoningEffort is not valid here and was left at its default.`)
    expect(ledger.log.some(line => line.startsWith(`chats/${EMPTY}/settings.md could not be read`))).toBe(true)
  })

  it('keeps a chat usable whose attachment is gone', async () => {
    settings()
    const gone = `meadow/media/${MOSS}/gone.png`, root = 'fern.png', kept = `${DATA}/attachment/${MOSS}/kept.txt`
    text(kept, 'kept'); text(root, 'at the top of the realm')
    const row = (id: string, path: string) => ({ id, path, fileName: path.split('/').at(-1)!, mime: 'text/plain', kind: 'file', owned: true, sha256: '', state: 'ready', createdAt: 1 })
    await put('attachments', row(PICTURE, gone), row(GRANT, root), row(BLOB, kept))
    const file = (id: string, path: string) => ({ id, path, fileName: path.split('/').at(-1)!, kind: 'file' })
    await oldChat(`chats/${MOSS}`, { id: MOSS }, [{ ...said('a', 'One'), attachmentIds: [PICTURE, GRANT, BLOB, 'no-row'], attachmentFiles: [file(PICTURE, gone), file(GRANT, root), file(BLOB, kept)] }],
      { queue: [{ id: TURN, conversationId: MOSS, text: 'Later', attachments: [file(PICTURE, gone), file(BLOB, kept)], createdAt: 1, priority: 0, editing: false }] })
    const ledger = (await import21())!
    expect(ledger.failed).toEqual({})
    const thread = (await readChat('/realm', MOSS))!, copy = `${DATA}/chats/${MOSS}/attachments/kept.txt`
    expect(thread.messages[0].attachmentIds).toEqual([BLOB])
    expect(thread.messages[0].attachmentFiles!.map(value => value.path)).toEqual([gone, root, copy])
    expect((await chatStore().run(MOSS))!.queue[0].attachments).toEqual([{ path: gone, fileName: 'gone.png', kind: 'file' }, { id: BLOB, path: copy, fileName: 'kept.txt', kind: 'file' }])
    expect(ledger.log).toEqual(expect.arrayContaining([`chats/${MOSS}: the attachment ${gone} is missing.`, `chats/${MOSS}: the attachment no-row is missing.`]))
    // The save that follows a turn or any other change goes through.
    thread.messages.push({ id: 'b', role: 'assistant', content: 'Two', ts: 2 })
    await saveChat('/realm', thread)
    expect((await readChat('/realm', MOSS))!.messages).toHaveLength(2)
  })

  it('takes a chat over without waiting for a file that cannot be read, and fetches the file at every start until it is there', async () => {
    settings()
    const ids = [PICTURE, BLOB, GRANT], paths = ['fern.txt', 'moss.txt', 'bark.txt'].map(name => `${DATA}/attachment/${MOSS}/${name}`), folder = `${DATA}/chats/${MOSS}/attachments`
    paths.forEach((path, index) => text(path, `content ${index}`))
    await put('attachments', ...paths.map((path, index) => ({ id: ids[index], path, fileName: path.split('/').at(-1)!, mime: 'text/plain', kind: 'file', owned: true, sha256: '', state: 'ready', createdAt: index })))
    const mention = (index: number) => ({ id: ids[index], path: paths[index], fileName: paths[index].split('/').at(-1)!, kind: 'file' })
    await oldChat(`chats/${MOSS}`, { id: MOSS }, [{ ...said('a', 'One'), attachmentIds: ids, attachmentFiles: [0, 1, 2].map(mention) }],
      { queue: [{ id: TURN, conversationId: MOSS, text: 'Later', attachments: [mention(0)], createdAt: 1, priority: 0, editing: false }] })
    const entry = (index: number) => `attachments/${MOSS}/${ids[index]}`, places = [`${folder}/fern ${PICTURE}.txt`, `${folder}/moss.txt`, `${folder}/bark ${GRANT}.txt`]
    busy.add(paths[0]); locked.add(paths[2])
    expect((await import21())!.failed).toEqual({ [entry(0)]: `${paths[0]}: EBUSY`, [entry(2)]: `${paths[2]}: EACCES` })
    const thread = (await readChat('/realm', MOSS))!
    expect(thread.messages[0].attachmentIds).toEqual(ids)
    expect(thread.messages[0].attachmentFiles!.map(file => file.path)).toEqual(places)
    expect((await chatStore().run(MOSS))!.queue[0].attachments[0].path).toBe(places[0])
    expect(below(folder)).toEqual([places[1]])
    // The chat is used meanwhile: with a new message, and with a new file of the same name.
    thread.messages.push({ id: 'b', role: 'assistant', content: 'Two', ts: 2 })
    await saveChat('/realm', thread)
    const added = await importAttachment({ fileName: 'fern.txt', kind: 'file', bytes: encoder.encode('new fern'), chatId: MOSS })
    // Now the other file is readable and the first is still not: nothing is given up.
    locked.clear()
    expect((await import21())!.failed).toEqual({ [entry(0)]: `${paths[0]}: EBUSY` })
    busy.clear()
    expect((await import21())!.failed).toEqual({})
    for (const [index, id] of ids.entries()) expect(decoder.decode((await readConversationAttachment(id, MOSS)).bytes)).toBe(`content ${index}`)
    expect(decoder.decode((await readConversationAttachment(added.id!, MOSS)).bytes)).toBe('new fern')
    expect((await readChat('/realm', MOSS))!.messages.map(message => message.attachmentIds)).toEqual([ids, undefined])
    for (const path of paths) expect(files.has(path)).toBe(true)
  })

  it('does not fetch a file for a chat deleted here, and finds a missing one again when the first start was cut short', async () => {
    settings()
    for (const [index, chat] of [MOSS, EMPTY].entries()) {
      const path = `${DATA}/attachment/${chat}/fern.txt`, id = [PICTURE, BLOB][index]
      text(path, 'fern'); locked.add(path)
      await put('attachments', { id, path, fileName: 'fern.txt', mime: 'text/plain', kind: 'file', owned: true, sha256: '', state: 'ready', createdAt: 1 })
      await oldChat(`chats/${chat}`, { id: chat }, [{ ...said('a', 'One'), attachmentIds: [id] }])
    }
    const failed = Object.fromEntries([MOSS, EMPTY].map((chat, index) => [`attachments/${chat}/${[PICTURE, BLOB][index]}`, `${DATA}/attachment/${chat}/fern.txt: EACCES`]))
    expect((await import21())!.failed).toEqual(failed)
    // The chats were saved, the ledger was not.
    files.delete(`${DATA}/state/import-2x.json`)
    expect((await import21())!.failed).toEqual(failed)
    await deleteChat('/realm', MOSS)
    locked.clear()
    expect((await import21())!.failed).toEqual({})
    expect(below(`${DATA}/chats/${MOSS}`)).toEqual([])
    expect(decoder.decode((await readConversationAttachment(BLOB, EMPTY)).bytes)).toBe('fern')
  })

  it('keeps a chat back until its project is here, so it is never saved without it', async () => {
    await oldRealm('2.2.0')
    busy.add(`${DATA}/config/projects/${PROJECT}.md`)
    expect((await import21())!.failed).toEqual({ [`projects/${PROJECT}`]: 'EBUSY', [`chats/${MOSS}`]: `Its project ${PROJECT} could not be copied yet` })
    expect(await readChat('/realm', MOSS)).toBeNull()
    busy.clear()
    expect((await import21())!.failed).toEqual({})
    const thread = (await readChat('/realm', MOSS))!
    thread.messages.push({ id: 'n', role: 'user', content: 'And today?', ts: 90 })
    await saveChat('/realm', thread)
    expect(await readChat('/realm', MOSS)).toMatchObject({ projectId: PROJECT, messages: [{ id: 'm1' }, { id: 'm2' }, { id: 'n' }] })
  })

  it('does not send an old answer again, neither at the first start nor at a change of the chat', async () => {
    settings()
    await oldChat(`channels/${BOT}/${OLD_CHANNEL}`, { id: OLD_CHANNEL, source: 'telegram', channelId: BOT, chatRef: '9001' }, [said('a', 'Is it raining?'), { id: 'b', role: 'assistant', content: 'Not yet.', ts: 2 }],
      { queue: [{ id: TURN, conversationId: OLD_CHANNEL, text: 'And now?', attachments: [], createdAt: 1, priority: 0, editing: false }] })
    await import21()
    const id = channelConversationId(BOT, '9001'), send = vi.fn(async () => ({ id: 'sent', state: 'ACCEPTED', providerMessageIds: [] })), run = vi.fn()
    const replies = new ChannelReplyService(channelStore(), { send } as never)
    const coordinator = new SessionCoordinator(chatStore(), { run, project: async session => { await replies.deliver(session) }, publish: () => {} })
    await coordinator.restore()
    await coordinator.change(id, async thread => { thread.mode = 'plan'; return {} })
    expect(send).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
    // An answer of this version goes out.
    await coordinator.change(id, async thread => { thread.messages.push({ id: 'c', role: 'assistant', content: 'Now it is.', ts: 3 }); return {} })
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('starts no connection whose Guard layers cannot be read', async () => {
    settings()
    text(`${DATA}/config/channels.md`, formatMarkdown({ connections: [BOT] }, '# Connections'))
    text(`${DATA}/config/channels/${BOT}.md`, formatMarkdown({ type: 'telegram', name: 'Meadow bot', allowFrom: ['9001'], enabled: true, includes: [] }, '# Meadow bot'))
    const layers = `${DATA}/runtime/configuration/channel-policies.json`
    for (const damaged of ['{"telegram-meadow":{"defaultWr', '']) {
      text(layers, damaged)
      expect((await import21())!.failed).toEqual({ 'config/channels': 'The Guard layers of the connections cannot be read' })
      expect(files.has(`${DATA}/channels/index.md`)).toBe(false)
    }
    // Nor one whose file is gone: 2.x writes it with every list of connections.
    files.delete(layers)
    expect((await import21())!.failed).toEqual({ 'config/channels': 'The Guard layers of the connections are missing' })
    expect(files.has(`${DATA}/channels/index.md`)).toBe(false)
    // Meanwhile this version starts and gets a connection of its own; the repaired file then adds the old one beside it, with its layers.
    await readChannelConfigurations('/realm', {})
    const own = await readChannelConfigurations('/realm', {}, api as never), other = { type: 'telegram', name: 'Other bot', allowFrom: ['1'], enabled: true, guard: { defaultWrite: 'ask' } }
    await writeChannelConfigurations('/realm', { other }, channelConfigurationRevisions(own))
    json(layers, { [BOT]: { defaultWrite: 'deny' } })
    expect((await import21())!.failed).toEqual({})
    expect(await readChannelConfigurations('/realm', {})).toEqual({ other, [BOT]: { type: 'telegram', name: 'Meadow bot', allowFrom: ['9001'], enabled: true, guard: { defaultWrite: 'deny' } } })
  })

  it('imports a connection that had no Guard layers so that it runs, and none beside connections that lost theirs', async () => {
    settings()
    text(`${DATA}/config/channels.md`, formatMarkdown({ connections: [BOT] }, '# Connections'))
    text(`${DATA}/config/channels/${BOT}.md`, formatMarkdown({ type: 'telegram', name: 'Meadow bot', allowFrom: ['9001'], enabled: true, includes: [] }, '# Meadow bot'))
    json(`${DATA}/runtime/configuration/channel-policies.json`, {})
    const layers = `${DATA}/channels/policies.json`, index = `${DATA}/channels/index.md`
    text(index, formatMarkdown({ connections: ['other'] }, '# Connections'))
    expect((await import21())!.failed).toEqual({ 'config/channels': expect.stringContaining('Guard layers of the connections are missing') })
    expect(files.has(layers)).toBe(false)
    files.delete(index)
    expect((await import21())!.failed).toEqual({})
    expect(JSON.parse(read(layers))).toEqual({})
    expect(await readChannelConfigurations('/realm', {})).toEqual({ [BOT]: { type: 'telegram', name: 'Meadow bot', allowFrom: ['9001'], enabled: true } })
  })

  it('carries a setting it cannot read over as it is, so its stricter side holds', async () => {
    text(`${DATA}/settings.md`, formatMarkdown({ schemaVersion: 1, showTelegram: false, automaticChatNaming: 'no', defaultProfileId: null }, '# Assistant settings'))
    const ledger = (await import21())!
    expect(ledger.log).toContain('settings.md: the value of automaticChatNaming is not valid here. It was copied as it is and has to be set again.')
    expect(await effectiveSettings('/realm')).toMatchObject({ showTelegram: false, automaticChatNaming: false, refused: expect.arrayContaining(['automaticChatNaming', 'defaultProfileId']) })
  })

  it('copies the rest when one part cannot be read, and only that part again', async () => {
    await oldRealm('2.2.0')
    const blocked = new Set([`${DATA}/settings.md`, `${DATA}/rules/tone.md`, `${DATA}/personalities/default/instructions.md`, `${DATA}/config/projects/${PROJECT}.md`, `${DATA}/config/channels/${BOT}.md`, `${DATA}/chats/${MOSS}/settings.json`])
    const stat = storage.stat
    storage.stat = async location => { if (blocked.has(locate(location))) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); return stat(location) }
    try {
      const first = (await import21())!
      expect(Object.keys(first.failed).sort()).toEqual([`chats/${MOSS}`, `config/channels/${BOT}`, 'personalities/default', `projects/${PROJECT}`, 'rules/tone.md', 'settings.md'].sort())
      // Not taken from the database either: the folder is there.
      expect((await listChats('/realm', true)).map(chat => chat.id)).not.toContain(MOSS)
      expect(await listChats('/realm', true)).toHaveLength(3)
      expect(await readChannelConfigurations('/realm', {})).toEqual({})
      // The Assistant starts: it writes its own settings and default personality.
      await ensureScaffold('/realm')
      expect((await readSettingsDocument('/realm')).values.showTelegram).toBe(true)
      // What was copied and then removed here stays removed.
      files.delete(`${DATA}/personalities/naturalist.md`); files.delete(`${DATA}/instructions/rule-global.md`)

      blocked.clear()
      const second = (await import21())!
      expect(second.failed).toEqual({})
      expect((await readSettingsDocument('/realm')).values).toMatchObject({ showTelegram: false, defaultProfileId: 'naturalist' })
      expect(files.has(`${DATA}/instructions/tone.md`)).toBe(true)
      expect(await readPersonality('/realm', 'default')).toMatchObject({ isDefault: false, instructions: 'Be clear.' })
      expect(await readProject('/realm', PROJECT)).toMatchObject({ name: 'Fern survey' })
      expect(await readChannelConfigurations('/realm', {})).toMatchObject({ [BOT]: { guard: { defaultWrite: 'deny' } } })
      expect((await readChat('/realm', MOSS))!.messages).toHaveLength(2)
      expect(files.has(`${DATA}/personalities/naturalist.md`)).toBe(false)
      expect(files.has(`${DATA}/instructions/rule-global.md`)).toBe(false)
    } finally { storage.stat = stat }
  })

  it('says which old notes were left out because they were changed here before they could be copied', async () => {
    await oldRealm('2.2.0')
    busy.add(`${DATA}/settings.md`).add(`${DATA}/personalities/default/instructions.md`)
    await import21()
    await ensureScaffold('/realm')
    await saveSettings('/realm', { showTimestamps: false }, (await readSettingsDocument('/realm')).revision)
    text(`${DATA}/personalities/default.md`, `${read(`${DATA}/personalities/default.md`)}\nMy own line.\n`)
    busy.clear()
    const ledger = (await import21())!
    expect(ledger.failed).toEqual({})
    expect(ledger.kept).toEqual(['settings.md', 'personalities/default/instructions.md'])
    expect(ledger.log).toEqual(expect.arrayContaining(['settings.md was not taken over: settings.v2.md was already changed here.', 'personalities/default/instructions.md was not taken over: personalities/default.md was already changed here.']))
    expect((await readSettingsDocument('/realm')).values).toMatchObject({ showTimestamps: false, showTelegram: true })
    expect(read(`${DATA}/personalities/default.md`)).toContain('My own line.')
    // Said once: the next start has nothing to repeat.
    expect((await import21())!.kept).toBeUndefined()
  })

  it('says once which chats had answers that blocked an action or asked first', async () => {
    await oldRealm('2.1.9')
    json(`${DATA}/channels/${BOT}/${HASHED}/guard-overrides.json`, { commands: { 'notes.write': { decision: 'confirm' } } })
    json(`${DATA}/chats/${EMPTY}/guard-overrides.json`, { commands: { 'notes.write': { decision: 'allow' } } })
    const ledger = (await import21())!
    expect(ledger.limited).toBe(2)
    expect(ledger.log.filter(line => line.includes('Always ask here')).map(line => line.split(': ')[0]).sort()).toEqual([`channels/${BOT}/${HASHED}`, `chats/${MOSS}`].sort())
    expect((await import21())!.limited).toBeUndefined()
  })

  it('names the failure instead of stopping the start when the database cannot be read', async () => {
    settings()
    await oldChat(`chats/${MOSS}`, { id: MOSS }, [said('a', 'One')])
    const data = api.data, broken = (name: string) => ({ ...data, dataset: (dataset: string) => { if (dataset === name) throw new Error('The database is locked'); return data.dataset(dataset) } }) as typeof data
    Object.assign(api, { data: broken('sessions') })
    expect((await import21())!.failed).toEqual({ 'state/import-2x.json': 'The database is locked' })
    Object.assign(api, { data: broken('attachments') })
    expect((await import21())!.failed).toEqual({ chats: 'The database is locked' })
    expect(await readChat('/realm', MOSS)).toBeNull()
    Object.assign(api, { data })
    expect((await import21())!.failed).toEqual({})
    expect((await readChat('/realm', MOSS))!.messages).toHaveLength(1)
  })

  it('does not bring back a chat deleted here, and imports one made after going back to 2.x', async () => {
    settings()
    await oldChat(`channels/${BOT}/${OLD_CHANNEL}`, { id: OLD_CHANNEL, source: 'telegram', channelId: BOT, chatRef: '9001' }, [said('a', 'One')])
    await import21()
    await deleteChat('/realm', channelConversationId(BOT, '9001'))
    await oldChat(`chats/${MOSS}`, { id: MOSS, title: 'Made later' }, [said('b', 'Two')])
    await import21()
    expect((await listChats('/realm', true)).map(chat => chat.id)).toEqual([MOSS])
  })

  it('keeps both of two old chats of one conversation, and repeats a chat whose copy was cut short', async () => {
    settings()
    const channel = { source: 'telegram', channelId: BOT, chatRef: '9001' }, id = channelConversationId(BOT, '9001')
    await oldChat(`channels/${BOT}/${OLD_CHANNEL}`, { id: OLD_CHANNEL, updatedAt: 90, ...channel }, [said('a', 'Newer')])
    await oldChat(`channels/${BOT}/tg-older`, { id: 'tg-older', updatedAt: 30, ...channel }, [said('b', 'Older')])
    const picture = `${DATA}/attachment/${OLD_CHANNEL}/fern.txt`
    text(picture, 'fern')
    await put('attachments', { id: PICTURE, path: picture, fileName: 'fern.txt', mime: 'text/plain', kind: 'file', owned: true, sha256: 'h', state: 'ready', createdAt: 1 })
    await put('attachment_refs', { attachmentId: PICTURE, chatId: OLD_CHANNEL })
    // All but the last file is written: `chat.json` makes it a chat.
    const move = storage.move
    storage.move = async (from, to) => { if (locate(to) === `${DATA}/chats/${id}/chat.json`) throw new Error('Disk is full'); return move(from, to) }
    const first = (await import21().finally(() => { storage.move = move }))!
    expect(first.failed).toEqual({ [`channels/${BOT}/${OLD_CHANNEL}`]: 'Disk is full' })
    // The older one leaves the conversation's id to the newer one.
    expect(await readChat('/realm', id)).toBeNull()
    expect(await readChat('/realm', 'tg-older')).toMatchObject({ messages: [{ content: 'Older' }] })
    const second = (await import21())!
    expect(second.failed).toEqual({})
    const contents = await Promise.all((await listChats('/realm', true)).map(async chat => (await readChat('/realm', chat.id))!.messages.map(message => message.content)))
    expect(contents.flat().sort()).toEqual(['Newer', 'Older'])
    expect(await readChat('/realm', id)).toMatchObject({ messages: [{ content: 'Newer' }] })
  })

  it('imports a chat beside one this version made under its id after a failed first try', async () => {
    settings()
    const channel = { source: 'telegram' as const, channelId: BOT, chatRef: '9001' }, id = channelConversationId(BOT, '9001')
    await oldChat(`channels/${BOT}/${id}`, { id, ...channel }, [said('a', 'Old channel')])
    await oldChat(`chats/${MOSS}`, { id: MOSS }, [said('b', 'Old app')])
    busy.add(`${DATA}/channels/${BOT}/${id}/thread.jsonl`).add(`${DATA}/chats/${MOSS}/thread.jsonl`)
    expect(Object.keys((await import21())!.failed)).toHaveLength(2)
    busy.clear()
    for (const chat of [{ id, ...channel }, { id: MOSS }]) await saveChat('/realm', { title: 'New', createdAt: 1, updatedAt: 99, model: null, messages: [{ id: 'n', role: 'user', content: 'New here', ts: 99 }], ...chat })

    const ledger = (await import21())!
    expect(ledger.failed).toEqual({})
    for (const [key, chat, content] of [[`channels/${BOT}/${id}`, id, 'Old channel'], [`chats/${MOSS}`, MOSS, 'Old app']]) {
      expect((await readChat('/realm', chat))!.messages.map(message => message.content)).toEqual(['New here'])
      expect(ledger.chats[key].chat).toMatch(/^import-/)
      expect((await readChat('/realm', ledger.chats[key].chat))!.messages.map(message => message.content)).toEqual([content])
      expect(ledger.log.some(line => line.startsWith(key) && line.includes(ledger.chats[key].chat))).toBe(true)
    }
  })

  it('leaves the old files in the folder of a chat deleted here when they belong to an old chat that is not imported yet', async () => {
    settings()
    const folder = `${DATA}/chats/${MOSS}`, old = () => [...hashes()].filter(([path]) => /\/(settings\.json|settings\.md|thread\.jsonl)$/.test(path) && path.startsWith(`${folder}/`))
    await oldChat(`chats/${MOSS}`, { id: MOSS }, [said('a', 'Old app')], { note: formatMarkdown({ includes: [] }, 'Answer with a table.') })
    const before = old()
    busy.add(`${folder}/thread.jsonl`)
    expect(Object.keys((await import21())!.failed)).toEqual([`chats/${MOSS}`])
    busy.clear()
    // By its id alone, without a chat of this version.
    await deleteChat('/realm', MOSS)
    expect(old()).toEqual(before)

    unmarkChatDeleting(MOSS)
    await saveChat('/realm', { id: MOSS, title: 'New', createdAt: 1, updatedAt: 99, model: null, messages: [{ id: 'n', role: 'user', content: 'New here', ts: 99 }] })
    await importAttachment({ fileName: 'fern.txt', kind: 'file', bytes: encoder.encode('fern'), chatId: MOSS })
    await deleteChat('/realm', MOSS)
    expect(below(folder).sort()).toEqual(before.map(([path]) => path).sort())
    expect(old()).toEqual(before)
    expect(below(`${DATA}/chats/.deleting`)).toEqual([])

    // So the old chat still arrives, with all it had, and is then deleted with its folder.
    expect((await import21())!.failed).toEqual({})
    expect((await readChat('/realm', MOSS))!.messages.map(message => message.content)).toEqual(['Old app'])
    expect(read(`${folder}/instructions.md`)).toContain('Answer with a table.')
    await deleteChat('/realm', MOSS)
    expect(below(folder)).toEqual([])
  })

  it('undoes such a deletion without touching the old files', async () => {
    settings()
    const folder = `${DATA}/chats/${MOSS}`
    await oldChat(`chats/${MOSS}`, { id: MOSS }, [said('a', 'Old app')])
    files.set(`${folder}/notes.bin`, new Uint8Array([255, 254, 0]))
    await saveChat('/realm', { id: MOSS, title: 'New', createdAt: 1, updatedAt: 99, model: null, messages: [{ id: 'n', role: 'user', content: 'New here', ts: 99 }] })
    const before = hashes(), copy = (await captureChat('/realm', MOSS))!
    expect(copy.entries.map(entry => entry.path)).not.toContain('settings.json')
    await deleteChat('/realm', MOSS)
    await restoreChat('/realm', copy, await chatRevision('/realm', MOSS))
    expect((await readChat('/realm', MOSS))!.messages.map(message => message.content)).toEqual(['New here'])
    for (const [path, hash] of before) if (path.startsWith(`${folder}/`)) expect([path, hashes().get(path)]).toEqual([path, hash])
  })

  it('removes with a deleted chat only its own folder, never the files of another chat or a row of 2.x', async () => {
    settings()
    const channel = { source: 'telegram', channelId: BOT, chatRef: '9001' }, shared = `${DATA}/attachment/shared/fern.txt`
    text(shared, 'fern')
    await put('attachments', { id: PICTURE, path: shared, fileName: 'fern.txt', mime: 'text/plain', kind: 'file', owned: true, sha256: '', state: 'ready', createdAt: 1 })
    await put('attachment_refs', { attachmentId: PICTURE, chatId: MOSS }, { attachmentId: PICTURE, chatId: OLD_CHANNEL })
    await oldChat(`chats/${MOSS}`, { id: MOSS, updatedAt: 30 }, [{ ...said('a', 'One'), attachmentIds: [PICTURE] }])
    // A copy of the folder, made by hand: it carries the same id and was used last.
    await oldChat('chats/moss copy', { id: MOSS, updatedAt: 90 }, [said('b', 'Copy')])
    await oldChat(`channels/${BOT}/${OLD_CHANNEL}`, { id: OLD_CHANNEL, ...channel }, [{ ...said('c', 'Three'), attachmentIds: [PICTURE] }])
    const ledger = (await import21())!, chatOf = (key: string) => ledger.chats[key].chat
    expect(ledger.failed).toEqual({})
    expect(chatOf(`chats/${MOSS}`)).toBe(MOSS)
    expect(chatOf('chats/moss copy')).toMatch(/^import-/)

    for (const id of [chatOf('chats/moss copy'), chatOf(`channels/${BOT}/${OLD_CHANNEL}`), MOSS]) {
      const before = hashes(), data = await rows()
      await deleteChat('/realm', id)
      const after = hashes()
      expect([...before].filter(([path, hash]) => after.get(path) !== hash).map(([path]) => path).filter(path => !path.startsWith(`${DATA}/chats/${id}/`))).toEqual([])
      expect(below(`${DATA}/chats/${id}`)).toEqual([])
      expect(await rows()).toBe(data)
    }
    expect(read(shared)).toBe('fern')
    // Nor does a later import bring one back.
    await put('sessions', durable('later', 'later', 'IDLE', {}))
    await import21()
    expect(await listChats('/realm', true)).toEqual([])
  })
})
