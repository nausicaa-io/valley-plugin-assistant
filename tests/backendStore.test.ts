import { assertCommandOutput } from './commandContracts'
import { sharedConnections, discoveredModels } from './backendFileFixture'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import type { AiChatThread } from '../src/types'



import { CHAT_PAGE_SIZE, clearChat, listChatPage, rateMessage, readRatings } from '../src/backend/threads'
import {
  deleteChat,
  ensureScaffold,
  listChats,
  listConnections,
  listPersonalities,
  normalizeCommands,
  readChat,
  renameChat,
  readCommands,
  readCommandsSnapshot,
  readPersonality,
  readConfig,
  saveChat,
  saveCommands,
  savePersonality,
  readRules,
  writeRule
} from '../src/backend/store'

let root: string
beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'assistant-store-'))
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('network disabled in tests')
    })
  )
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await fs.rm(root, { recursive: true, force: true })
})

describe('assistant store', () => {
  it('scaffolds linked Markdown defaults and a usable personality, and nothing else', async () => {
    await ensureScaffold(root)
    const dir = join(root, '.valley', 'plugins', 'data', 'assistant')
    expect(await fs.readFile(join(dir, 'personalities', 'default.md'), 'utf8')).toContain('schemaVersion: 1')
    expect(await fs.readFile(join(dir, 'instructions', 'global.md'), 'utf8')).toContain('includes')
    // No home note and no rules folder: the tree is documented in the plugin README and rules are instruction notes.
    for (const gone of ['README.md', 'rules', 'runtime', 'config']) await expect(fs.access(join(dir, gone))).rejects.toThrow()
  })
  it('keeps rules as drop-in notes in instructions/ and refuses a built-in note name', async () => {
    await ensureScaffold(root)
    await writeRule(root, 'tone', 'Be concise and direct.', 0)
    const dir = join(root, '.valley', 'plugins', 'data', 'assistant')
    expect(await fs.readFile(join(dir, 'instructions', 'tone.md'), 'utf8')).toBe('Be concise and direct.')
    expect((await readRules(root)).map(rule => rule.name)).toEqual(['tone'])
    await expect(writeRule(root, 'global', 'Replace the global note', 1)).rejects.toThrow()
  })

  it('readConfig excludes undiscovered local models without leaking keys', async () => {
    const cfg = await readConfig(root)
    expect(cfg.instructions.length).toBeGreaterThan(0)
    expect(cfg.providers.find((p) => p.provider === 'ollama')?.configured).toBe(false)
    expect(cfg.providers.find((p) => p.provider === 'anthropic')?.configured).toBe(false)
    // No secret values are ever present on the status object.
    expect(JSON.stringify(cfg.providers)).not.toContain('sk-')
  })

  it('readConfig reports live Ollama models for the chat selector', async () => {
    sharedConnections.mockResolvedValue([{ id: 'ollama-work', provider: 'ollama', providerCapabilities: ['chat'], configured: true, models: [{ id: 'qwen3.5:4b' }, { id: 'llama3.2:3b' }] }])

    discoveredModels.mockResolvedValue([{ provider: 'ollama', id: 'qwen3.5:4b' }, { provider: 'ollama', id: 'llama3.2:3b' }])
    const cfg = await readConfig(root)
    expect(discoveredModels).toHaveBeenCalledWith(expect.objectContaining({ connectionId: 'ollama-work' }))
    const ollama = cfg.providers.find((p) => p.provider === 'ollama')
    expect(ollama?.models.map((m) => m.id)).toEqual(['qwen3.5:4b', 'llama3.2:3b'])
  })

  it('keeps speech-only connections out of the reasoning selector', async () => {
    discoveredModels.mockClear()
    const chat = { id: 'openai-work', provider: 'openai', providerCapabilities: ['chat', 'speech'], requiresKey: true, configured: true, models: [{ id: 'reasoning-model' }] }
    sharedConnections.mockResolvedValue([
      { id: 'elevenlabs-voice', provider: 'elevenlabs', providerCapabilities: ['speech'], requiresKey: true, configured: true, models: [{ id: 'eleven_flash_v2_5' }] },
      chat
    ])

    expect(await listConnections(root)).toEqual([chat])
    expect(discoveredModels).not.toHaveBeenCalled()
  })

  it('round-trips chat threads (save → list → read → delete)', async () => {
    const thread: AiChatThread = {
      id: 'chat-1',
      title: 'Greeting',
      createdAt: 1,
      updatedAt: 2,
      model: null,
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'hi there' }
      ]
    }
    await saveChat(root, thread)
    expect(await listChats(root)).toContainEqual({ id: 'chat-1', title: 'Greeting', updatedAt: 2, preview: 'hi there' })
    assertCommandOutput('listChats', {}, { chats: await listChats(root) })
    const read = await readChat(root, 'chat-1')
    assertCommandOutput('readChat', {}, { thread: read })
    expect(read?.messages).toHaveLength(2)
    expect(read?.messages[1]).toMatchObject({ role: 'assistant', content: 'hi there' })
    await deleteChat(root, 'chat-1')
    expect(await readChat(root, 'chat-1')).toBeNull()
  })

  it('keeps one rating per reply beside the chat, never in its thread, and drops them on clear', async () => {
    const thread: AiChatThread = { id: 'rated-chat', title: 'Ferns', createdAt: 1, updatedAt: 2, messages: [{ id: 'u1', role: 'user', content: 'Name a fern' }, { id: 'a1', role: 'assistant', content: 'Bracken' }, { id: 'a2', role: 'assistant', content: 'Maidenhair' }] }
    await saveChat(root, thread)
    expect(await readRatings(root, 'rated-chat')).toEqual({})
    expect(await rateMessage(root, 'rated-chat', 'a1', 'up')).toEqual({ a1: 'up' })
    expect(await rateMessage(root, 'rated-chat', 'a1', 'down')).toEqual({ a1: 'down' })
    await rateMessage(root, 'rated-chat', 'a2', 'up')
    expect(await rateMessage(root, 'rated-chat', 'a2', null)).toEqual({ a1: 'down' })
    expect(await readRatings(root, 'rated-chat')).toEqual({ a1: 'down' })
    const dir = join(root, '.valley', 'plugins', 'data', 'assistant', 'chats', 'rated-chat')
    expect(JSON.parse(await fs.readFile(join(dir, 'chat.json'), 'utf8')).ratings).toEqual({ a1: 'down' })
    expect(await fs.readFile(join(dir, 'events.jsonl'), 'utf8')).not.toContain('down')
    expect((await readChat(root, 'rated-chat'))?.messages.map(message => Object.keys(message).sort())).toEqual([['content', 'id', 'role'], ['content', 'id', 'role'], ['content', 'id', 'role']])
    await clearChat(root, 'rated-chat')
    expect(await readRatings(root, 'rated-chat')).toEqual({})
    await expect(rateMessage(root, 'missing-chat', 'a1', 'up')).rejects.toThrow()
  })

  it('refuses an unsafe chat id', async () => {
    await expect(saveChat(root, { id: '../escape', title: 'x', createdAt: 1, updatedAt: 1, messages: [] })).rejects.toThrow()
  })

  it('persists edits to existing messages while preserving append-only extensions', async () => {
    const thread: AiChatThread = {
      id: 'edited-chat', title: 'Forest', createdAt: 1, updatedAt: 2,
      messages: [{ role: 'user', content: 'original' }, { role: 'assistant', content: 'answer' }]
    }
    await saveChat(root, thread)
    thread.messages[0] = { role: 'user', content: 'corrected' }
    await saveChat(root, thread)
    expect((await readChat(root, thread.id))?.messages).toEqual(thread.messages)
    thread.messages.push({ role: 'user', content: 'follow-up' })
    await saveChat(root, thread)
    expect((await readChat(root, thread.id))?.messages).toEqual(thread.messages)
    // History is append-only: two messages, the corrected first one, then the follow-up.
    const file = join(root, '.valley', 'plugins', 'data', 'assistant', 'chats', thread.id, 'events.jsonl')
    expect((await fs.readFile(file, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line)).map(event => [event.type, event.index, event.message.content])).toEqual([['message', 0, 'original'], ['message', 1, 'answer'], ['message', 0, 'corrected'], ['message', 2, 'follow-up']])
  })

  it('normalizeCommands slugifies, drops invalid/duplicate, and strips leading slashes', () => {
    const out = normalizeCommands([
      { name: 'Stand Up', prompt: 'do standup' }, // name is not a slug → dropped (no auto-slug here; renderer slugifies)
      { name: '/brief', prompt: 'morning brief' }, // leading slash stripped
      { name: 'brief', prompt: 'second brief' }, // duplicate name → dropped
      { name: 'empty', prompt: '   ' }, // empty prompt → dropped
      { name: 'ok', prompt: 'fine', description: '  a note  ' },
      'garbage',
      null
    ])
    expect(out).toEqual([
      { name: 'brief', prompt: 'morning brief' },
      { name: 'ok', prompt: 'fine', description: 'a note' }
    ])
  })

  it('round-trips overall custom commands through linked Markdown notes', async () => {
    expect(await readCommands(root)).toEqual([])
    await saveCommands(root, [{ name: 'fieldlog', prompt: 'Summarize the habitat survey.', description: 'daily', argument: '<plot>' }], (await readCommandsSnapshot(root)).configurationRevisions)
    expect(await readCommands(root)).toEqual([{ name: 'fieldlog', prompt: 'Summarize the habitat survey.', description: 'daily', argument: '<plot>' }])
    const onDisk = await fs.readFile(join(root, '.valley', 'plugins', 'data', 'assistant', 'commands/fieldlog.md'), 'utf8')
    // One note per command named by its file: description and arguments in the frontmatter, the prompt as the body.
    expect(onDisk).toMatch(/^---\ndescription: daily\narguments: <plot>\nincludes: \[\]\n---\n/)
    expect(onDisk).toContain('Summarize the habitat survey.')
    // The old index note is not read; a command is its note, and removing it from the list removes the note.
    await fs.writeFile(join(root, '.valley', 'plugins', 'data', 'assistant', 'commands.md'), '---\ncommands: [ghost]\n---\n')
    expect((await readCommands(root)).map(command => command.name)).toEqual(['fieldlog'])
    await saveCommands(root, [], (await readCommandsSnapshot(root)).configurationRevisions)
    expect(await readCommands(root)).toEqual([])
  })

  it('persists per-chat custom commands on the thread (settings.json)', async () => {
    const thread: AiChatThread = {
      id: 'chat-cmd',
      title: 'With commands',
      createdAt: 1,
      updatedAt: 2,
      model: null,
      messages: [{ role: 'user', content: 'hi' }],
      commands: [{ name: 'recap', prompt: 'Recap this chat.' }]
    }
    await saveChat(root, thread)
    const read = await readChat(root, 'chat-cmd')
    expect(read?.commands).toEqual([{ name: 'recap', prompt: 'Recap this chat.' }])
    // The summary surfaces the chat-scoped commands too.
    const summary = (await listChats(root)).find((c) => c.id === 'chat-cmd')
    expect(summary?.commands).toEqual([{ name: 'recap', prompt: 'Recap this chat.' }])
  })

  it('exposes a saved personality\'s instructions/routing as realm-relative paths', async () => {
    const cfg = await readConfig(root)
    await savePersonality(root, {
      configurationRevision: (await readPersonality(root, 'default'))!.configurationRevision,
      id: 'default',
      name: 'Default',
      isDefault: true,
      instructions: cfg.instructions,
      routing: cfg.routing
    })
    const [def] = await listPersonalities(root)
    expect(def.id).toBe('default')
    expect(def.instructionsPath).toBe('.valley/plugins/data/assistant/personalities/default.md')
    expect(def.routingPath).toBe(def.instructionsPath)
  })

  it('persists telegram-sourced thread metadata through save → list → read', async () => {
    const thread: AiChatThread = {
      id: 'tg-telegram-test-chat-1001',
      title: 'Telegram · Fern',
      createdAt: 1,
      updatedAt: 2,
      model: null,
      messages: [{ role: 'user', content: 'hi from telegram' }],
      source: 'telegram',
      channelId: 'telegram',
      chatRef: 'test-chat-1001',
      channelName: 'Field bot'
    }
    await saveChat(root, thread)
    // The conversation list carries the source + connection name for sidebar grouping.
    expect(await listChats(root)).toContainEqual({
      id: 'tg-telegram-test-chat-1001',
      title: 'Telegram · Fern',
      updatedAt: 2,
      preview: 'hi from telegram',
      source: 'telegram',
      channelId: 'telegram',
      channelName: 'Field bot'
    })
    const read = await readChat(root, 'tg-telegram-test-chat-1001')
    expect(read).toMatchObject({ source: 'telegram', channelId: 'telegram', chatRef: 'test-chat-1001', channelName: 'Field bot' })
  })
})


it.each(['telegram', 'whatsapp'] as const)('preserves %s identity and last-chat timestamp across rename and save', async source => {
  const original: AiChatThread = { id: 'remote', title: 'Field bot · Fern', source, channelId: source, chatRef: 'fern', channelName: 'Field bot', createdAt: 1, updatedAt: 2, messages: [{ role: 'user', content: 'Hello' }] }
  await saveChat(root, original)
  await renameChat(root, original.id, 'Research')
  const renamed = (await readChat(root, original.id))!
  expect(renamed).toMatchObject({ title: 'Research', channelIdentity: 'Field bot · Fern', updatedAt: 2, messages: original.messages })
  await saveChat(root, renamed)
  await renameChat(root, original.id, 'Moon research')
  expect(await listChats(root)).toContainEqual(expect.objectContaining({ title: 'Moon research', channelIdentity: 'Field bot · Fern', updatedAt: 2 }))
})

it('lists 3,000 chats as bounded summary pages without message bodies', async () => {
  const chats = join(root, '.valley', 'plugins', 'data', 'assistant', 'chats')
  const body = 'Lichen and moss share the north face of the boulder; '.repeat(20)
  const write = async (index: number) => {
    const id = `chat-moss-${String(index).padStart(4, '0')}`, dir = join(chats, id)
    const messages = Array.from({ length: 12 }, (_, turn) => ({ role: turn % 2 ? 'assistant' : 'user', content: `${body}${index}-${turn}` }))
    const empty = index % 997 === 0
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(join(dir, 'chat.json'), JSON.stringify({ id, title: `Moss survey ${index}`, createdAt: index, updatedAt: index, messageCount: empty ? 0 : messages.length, preview: `${messages.at(-1)!.content}`.slice(0, 240).trim() }))
    await fs.writeFile(join(dir, 'events.jsonl'), empty ? '' : messages.map((message, position) => JSON.stringify({ type: 'message', at: index, index: position, message }) + '\n').join(''))
    return empty ? [] : [id]
  }
  const expected: string[] = []
  for (let start = 0; start < 3000; start += 250) expected.push(...(await Promise.all(Array.from({ length: 250 }, (_, offset) => write(start + offset)))).flat())
  const seen: string[] = []
  let cursor: string | undefined, pages = 0, total = 0
  do {
    const page = await listChatPage(root, cursor ? { cursor } : {})
    const bytes = new TextEncoder().encode(JSON.stringify(page)).byteLength
    expect(page.chats.length).toBeLessThanOrEqual(CHAT_PAGE_SIZE)
    expect(bytes).toBeLessThan(128 * 1024)
    for (const chat of page.chats) {
      expect(chat).not.toHaveProperty('messages')
      expect(chat.preview!.length).toBeLessThanOrEqual(240)
    }
    seen.push(...page.chats.map(chat => chat.id))
    total += bytes; pages++; cursor = page.cursor
  } while (cursor)
  expect(pages).toBe(Math.ceil(expected.length / CHAT_PAGE_SIZE))
  expect(total).toBeLessThan(2 * 1024 * 1024)
  expect(seen.sort()).toEqual(expected.sort())
  const all = await listChats(root)
  expect(all.map(chat => chat.id).sort()).toEqual(expected)
  expect(new TextEncoder().encode(JSON.stringify({ chats: all })).byteLength).toBeLessThan(2 * 1024 * 1024)
  expect(all.find(chat => chat.id === 'chat-moss-0500')!.preview).toBe(`${body}500-11`.slice(0, 240).trim())
  // Listing reads chat.json files only, never a history.
  const read = vi.spyOn(fs, 'readFile')
  await listChats(root)
  expect(read.mock.calls.some(([file]) => String(file).endsWith('events.jsonl'))).toBe(false)
}, 120000)
