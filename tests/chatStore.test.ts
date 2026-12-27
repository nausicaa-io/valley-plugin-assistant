import { describe, expect, it, vi } from 'vitest'
import { memoryFiles, memoryStore } from './memoryFiles'
import type { ChatRun } from '../src/backend/persistence/chatStore'
import type { AiMessage } from '../src/types'

const idle = (revision = 1): ChatRun => ({ revision, state: 'IDLE', runId: null, queue: [], paused: false, error: null })
const meta = (id: string, index = 0) => ({ id, title: `Moss survey ${index}`, createdAt: index, updatedAt: index, messageCount: 2, preview: `Survey ${index}` })

describe('per-chat folder store', () => {
  it('keeps one conversation in one folder: chat.json, run.json and an append-only events.jsonl', async () => {
    const store = memoryStore()
    await store.commit('moss', { meta: meta('moss'), messages: [{ role: 'user', content: 'Inspect moss' }], events: [{ type: 'question/asked', question: { id: 'q1', short: 'q1', messageId: 'question:q1', askedAt: 1, conversationId: 'moss', connectionId: 'local', recipientId: 'local-user', question: 'Which plot?', options: [{ label: 'North' }, { label: 'South' }], allowOther: true, expiresAt: 1, state: 'OPEN' } }], run: idle() })
    await store.commit('moss', { messages: [{ role: 'user', content: 'Inspect moss' }, { role: 'assistant', content: 'Moss holds water.' }] })
    expect(store.memory.tree(store.dir('moss'))).toEqual(['chat.json', 'events.jsonl', 'run.json'])
    const lines = store.memory.text(store.file('moss', 'events.jsonl'))!.trim().split('\n').map(line => JSON.parse(line))
    expect(lines.map(line => [line.type, line.index])).toEqual([['message', 0], ['question/asked', undefined], ['message', 1]])
    const reread = await memoryStore(store.memory).log('moss')
    expect(reread.messages.map(message => message.content)).toEqual(['Inspect moss', 'Moss holds water.'])
    expect(reread.questions.get('q1')).toMatchObject({ state: 'OPEN' })
  })

  it('keeps the saved pin when a turn saves its older copy of the chat', async () => {
    const store = memoryStore()
    for (const pinned of [undefined, true]) {
      await store.writeMeta('moss', { ...meta('moss'), pinned })
      await store.commit('moss', { meta: { ...meta('moss'), pinned: !pinned || undefined }, messages: [{ role: 'user', content: 'Moss' }] })
      expect((await store.meta('moss'))?.pinned).toBe(pinned)
    }
  })

  it('tolerates a last line cut short by a crash, reports it once and continues on a new line', async () => {
    const files = memoryFiles(), report = vi.fn()
    const store = memoryStore(files)
    await store.commit('fern', { meta: meta('fern'), messages: [{ role: 'user', content: 'Count fronds' }] })
    await files.append(store.file('fern', 'events.jsonl'), '{"type":"message","at":1,"index":1,"message":{"role":"assis')
    const { ChatStore, ChatCache } = await import('../src/backend/persistence/chatStore')
    const reopened = new ChatStore(files, '/realm', new ChatCache(), report)
    const log = await reopened.log('fern')
    expect(log.messages).toHaveLength(1)
    expect(log.torn).toBe(1)
    expect(report).toHaveBeenCalledOnce()
    expect(report.mock.calls[0][0]).toContain('chats/fern/events.jsonl')
    await reopened.append('fern', [{ type: 'message', index: 1, message: { role: 'assistant', content: 'Twelve fronds.' } }])
    const again = new ChatStore(files, '/realm', new ChatCache(), report)
    expect((await again.log('fern')).messages.map(message => message.content)).toEqual(['Count fronds', 'Twelve fronds.'])
  })

  it('marks only runs that need recovery, so a start reads just those', async () => {
    const store = memoryStore()
    await store.commit('lichen', { meta: meta('lichen'), run: { ...idle(2), state: 'INFERRING', runId: 'run' } })
    await store.commit('moss', { meta: meta('moss'), run: idle() })
    expect(await store.running()).toEqual(['lichen'])
    await store.writeRun('lichen', idle(3))
    expect(await store.running()).toEqual([])
    const writes = vi.spyOn(store.memory, 'write')
    await store.writeRun('lichen', idle(3))
    expect(writes).not.toHaveBeenCalled()
  })

  it('clears the marker of a failed or stopped turn once its outcome is recorded, unless turns still wait', async () => {
    const store = memoryStore()
    const turn = { id: 't1', conversationId: 'moss', text: 'Count moss', attachments: [], createdAt: 1, priority: 0, editing: false }
    await store.commit('moss', { meta: meta('moss'), run: { ...idle(1), state: 'INFERRING', runId: 'run', currentTurn: turn } })
    expect(await store.running()).toEqual(['moss'])
    for (const state of ['FAILED', 'INTERRUPTED'] as const) {
      await store.writeRun('moss', { ...idle(2), state, runId: 'run', currentTurn: turn, paused: true, error: state === 'FAILED' ? 'Provider unavailable' : null })
      expect(await store.running()).toEqual([])
      // The turn stays in run.json for Continue.
      expect(await memoryStore(store.memory).run('moss')).toMatchObject({ state, currentTurn: { id: 't1' } })
      await store.writeRun('moss', { ...idle(3), state, runId: 'run', currentTurn: turn, paused: true, error: null, queue: [{ ...turn, id: 't2' }] })
      expect(await store.running()).toEqual(['moss'])
      await store.writeRun('moss', { ...idle(4), state: 'INFERRING', runId: 'run', currentTurn: turn })
    }
  })

  it('removes chats/.deleting/ once the last removal in it is finished', async () => {
    const store = memoryStore()
    for (const id of ['moss', 'fern']) await store.commit(id, { meta: meta(id), messages: [{ role: 'user', content: id }], run: idle() })
    const moss = await store.hide('moss'), fern = await store.hide('fern')
    await store.files.remove(moss!)
    await store.dropEmptyTrash()
    expect((await store.hidden()).map(entry => entry.id)).toEqual(['fern'])
    await store.files.remove(fern!)
    await store.dropEmptyTrash()
    expect(await store.files.stat(`${store.chatsDir}/.deleting`)).toBeNull()
    expect(await store.files.list(store.chatsDir)).toEqual([])
  })

  it('keeps a chat\'s settings once, in chat.json, and lets only a newer settings revision change them', async () => {
    const { mergeChatFile } = await import('../src/backend/persistence/chatStore')
    const saved = { ...meta('moss'), model: { provider: 'anthropic', model: 'claude-haiku-4-5' }, reasoningEffort: 'high' as const, profileId: 'default', configurationRevision: 3, configurationHash: 'h3' }
    // A running turn commits its older copy of the chat: the model the user picked meanwhile stays.
    const stale = mergeChatFile(saved, { ...meta('moss'), preview: 'Newer reply', messageCount: 4, model: { provider: 'anthropic', model: 'claude-opus-5-5' }, configurationRevision: 2 })
    expect(stale).toMatchObject({ preview: 'Newer reply', messageCount: 4, model: { model: 'claude-haiku-4-5' }, reasoningEffort: 'high', profileId: 'default', configurationRevision: 3, configurationHash: 'h3' })
    const changed = mergeChatFile(saved, { ...meta('moss'), model: { provider: 'anthropic', model: 'claude-opus-5-5' }, configurationRevision: 4, configurationHash: 'h4' })
    expect(changed).toMatchObject({ model: { model: 'claude-opus-5-5' }, configurationRevision: 4 })
    expect(changed.reasoningEffort).toBeUndefined()
  })

  it('replaces a title a person gave only by a newer one a person gave', async () => {
    const { mergeChatFile } = await import('../src/backend/persistence/chatStore')
    const saved = { ...meta('moss'), title: 'Moss in May', titleOrigin: 'manual' as const, titleRevision: 2 }
    const next = (title: string, titleOrigin: 'manual' | 'generated' | 'fallback' | undefined, titleRevision: number) => mergeChatFile(saved, { ...meta('moss'), title, titleOrigin, titleRevision })
    expect(next('Moss in June', 'manual', 3)).toMatchObject({ title: 'Moss in June', titleOrigin: 'manual', titleRevision: 3 })
    for (const kept of [next('Moss', 'manual', 1), next('Moss', 'manual', 2), next('Moss', 'generated', 3), next('Moss', 'fallback', 3), next('Moss', undefined, 3)]) expect(kept).toMatchObject({ title: 'Moss in May', titleOrigin: 'manual', titleRevision: 2 })
  })

  it('keeps keys of chat.json it does not know through every save, and never shows them as part of the thread', async () => {
    const { mergeChatFile, threadOf } = await import('../src/backend/persistence/chatStore')
    const saved = { ...meta('moss'), harness: 'deepseek', imported: { from: 'chats/moss' }, configurationRevision: 1 }
    expect(threadOf(saved, [])).not.toHaveProperty('harness')
    expect(mergeChatFile(saved, { ...meta('moss'), configurationRevision: 2 })).toMatchObject({ harness: 'deepseek', imported: { from: 'chats/moss' }, configurationRevision: 2 })
  })

  it('removes a chat by renaming its folder away first, so a removal cut short is found again and never lists', async () => {
    const store = memoryStore()
    await store.commit('moss', { meta: meta('moss'), messages: [{ role: 'user', content: 'Moss' }], run: { ...idle(), state: 'QUEUED', queue: [{ id: 't', conversationId: 'moss', text: 'Moss', attachments: [], createdAt: 1, priority: 0, editing: false }] } })
    await store.files.write(`${store.attachmentsDir('moss')}/plot.png`, 'png')
    expect(await store.running()).toEqual(['moss'])
    const dir = await store.hide('moss')
    expect(dir).toMatch(/\/chats\/\.deleting\/moss-[0-9a-f-]{36}$/)
    expect(await store.list()).toEqual([])
    expect(await store.running()).toEqual([])
    expect(await store.hidden()).toEqual([{ id: 'moss', dir }])
    expect((await store.logAt(dir!)).messages).toEqual([{ role: 'user', content: 'Moss' }])
    await store.files.remove(dir!)
    expect(store.memory.tree(store.base)).toEqual([])
    // A plain removal leaves nothing either.
    await store.commit('fern', { meta: meta('fern'), messages: [{ role: 'user', content: 'Fern' }], run: idle() })
    await store.remove('fern')
    expect(store.memory.tree(store.base)).toEqual([])
  })

  it('drops a folder that was never saved as a chat after a day, and keeps a fresh one', async () => {
    const store = memoryStore(), day = 24 * 60 * 60 * 1000
    await store.openDraft('draft')
    await store.files.write(`${store.attachmentsDir('draft')}/note.txt`, 'draft')
    await store.append('draft', [{ type: 'attachment', attachment: { id: 'a1', path: 'note.txt', fileName: 'note.txt', mime: 'text/plain', kind: 'file', sha256: '0', createdAt: 0, state: 'ready' } }])
    await store.sweep(60_000)
    expect(store.memory.tree(store.dir('draft'))).toEqual(['attachments/note.txt', 'draft.json', 'events.jsonl'])
    // An upload of an hour ago keeps a draft whose folder is older.
    const stat = store.memory.stat
    const recent = vi.spyOn(store.memory, 'stat').mockImplementation(async file => file.endsWith('/events.jsonl') ? { size: 1, mtimeMs: 2 * day - 60 * 60 * 1000 } : stat(file))
    await store.sweep(2 * day)
    expect(store.memory.tree(store.dir('draft'))).toHaveLength(3)
    recent.mockRestore()
    await store.sweep(2 * day)
    expect(store.memory.tree(store.dir('draft'))).toEqual([])
  })

  it('never sweeps a folder it did not mark: a chat of an older Assistant, a saved chat or a draft someone else wrote into', async () => {
    const store = memoryStore(), later = 25 * 60 * 60 * 1000
    await store.files.write(`${store.dir('older')}/settings.json`, JSON.stringify({ id: 'older', title: 'Moss survey', createdAt: 1, updatedAt: 1 }))
    await store.files.write(`${store.dir('older')}/thread.jsonl`, JSON.stringify({ role: 'user', content: 'Count the moss' }) + '\n')
    // An upload into that chat does not make its folder a draft.
    await store.openDraft('older')
    // A draft an older Assistant then used as a chat, and one that holds a message but lost its chat.json.
    await store.openDraft('shared')
    await store.files.write(`${store.dir('shared')}/thread.jsonl`, JSON.stringify({ role: 'user', content: 'Count the ferns' }) + '\n')
    await store.openDraft('torn')
    await store.append('torn', [{ type: 'message', index: 0, message: { role: 'user', content: 'Count the lichen' } }])
    // Saving a draft ends it: its mark is gone.
    await store.openDraft('saved')
    await store.commit('saved', { meta: meta('saved'), messages: [{ role: 'user', content: 'Saved' }] })
    expect(store.memory.tree(store.dir('saved'))).toEqual(['chat.json', 'events.jsonl'])
    const before = store.memory.tree(store.base)
    await store.sweep(later)
    expect(store.memory.tree(store.base)).toEqual(before)
    expect(store.memory.tree(store.dir('older'))).toEqual(['settings.json', 'thread.jsonl'])
  })

  it('reads each chat.json once: a second list asks for no file, a changed chat is the only one read again', async () => {
    const store = memoryStore()
    for (let index = 0; index < 200; index++) await store.files.write(store.file(`chat-${index}`, 'chat.json'), JSON.stringify(meta(`chat-${index}`, index)))
    const read = vi.spyOn(store.memory, 'read'), stat = vi.spyOn(store.memory, 'stat')
    expect(await store.list()).toHaveLength(200)
    expect(read).toHaveBeenCalledTimes(200)
    read.mockClear(); stat.mockClear()
    expect(await store.list()).toHaveLength(200)
    expect(read).not.toHaveBeenCalled()
    expect(stat).not.toHaveBeenCalled()
    // Written from outside, for example by a sync of the realm.
    await store.files.write(store.file('chat-7', 'chat.json'), JSON.stringify({ ...meta('chat-7', 7), title: 'Fern survey' }))
    expect((await store.list()).find(chat => chat.id === 'chat-7')?.title).toBe('Fern survey')
    expect(read.mock.calls).toEqual([[store.file('chat-7', 'chat.json')]])
    // Saved here: what was written is known.
    read.mockClear()
    await store.writeMeta('chat-8', { ...meta('chat-8', 8), title: 'Lichen survey' })
    expect((await store.list()).find(chat => chat.id === 'chat-8')?.title).toBe('Lichen survey')
    expect(read).not.toHaveBeenCalled()
    await store.files.remove(store.dir('chat-9'))
    expect(await store.list()).toHaveLength(199)
    expect(store.cache.metas.size).toBe(199)
  })

  it('sees a chat.json that was changed or removed from outside before it saves the chat', async () => {
    const store = memoryStore()
    await store.commit('moss', { meta: meta('moss'), messages: [{ role: 'user', content: 'Count moss' }] })
    await store.files.write(store.file('moss', 'chat.json'), JSON.stringify({ ...meta('moss'), title: 'Renamed elsewhere', titleOrigin: 'manual', titleRevision: 1, colour: 'green' }))
    expect(await store.meta('moss')).toMatchObject({ title: 'Renamed elsewhere' })
    await store.files.write(store.file('moss', 'chat.json'), JSON.stringify({ ...meta('moss'), title: 'Renamed again', titleOrigin: 'manual', titleRevision: 2, colour: 'green' }))
    await store.commit('moss', { meta: { ...meta('moss'), updatedAt: 9 } })
    expect(JSON.parse(store.memory.text(store.file('moss', 'chat.json'))!)).toMatchObject({ title: 'Renamed again', colour: 'green', updatedAt: 9 })
    await store.files.remove(store.file('moss', 'chat.json'))
    expect(await store.meta('moss')).toBeNull()
  })

  it('lists 1,000 chats from their chat.json files and opens one with 5,000 events', async () => {
    const store = memoryStore()
    for (let index = 0; index < 1000; index++) await store.files.write(store.file(`chat-${index}`, 'chat.json'), JSON.stringify(meta(`chat-${index}`, index)))
    const body = 'Lichen and moss share the north face of the boulder. '.repeat(4)
    const events = Array.from({ length: 5000 }, (_, index) => JSON.stringify({ type: 'message', at: index, index, message: { id: `m${index}`, role: index % 2 ? 'assistant' : 'user', content: `${body}${index}` } satisfies AiMessage }))
    await store.files.write(store.file('chat-7', 'events.jsonl'), events.join('\n') + '\n')
    const reads = vi.spyOn(store.memory, 'read'), ranged = vi.spyOn(store.memory, 'readFrom')
    let started = performance.now()
    const listed = await store.list()
    const listing = performance.now() - started
    expect(listed).toHaveLength(1000)
    expect(reads.mock.calls.every(([file]) => file.endsWith('/chat.json'))).toBe(true)
    expect(ranged).not.toHaveBeenCalled()
    started = performance.now()
    const log = await store.log('chat-7')
    const opening = performance.now() - started
    expect(log.messages).toHaveLength(5000)
    expect(ranged).toHaveBeenCalledOnce()
    // Measured on memory files; the clone check measures the host path.
    console.info(`[chat store] list 1,000 chats ${listing.toFixed(1)} ms, open 5,000 events ${opening.toFixed(1)} ms`)
  })
})
