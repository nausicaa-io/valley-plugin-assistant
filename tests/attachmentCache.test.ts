// @vitest-environment node
// What Assistant derives from a chat's files lives in cache/ under names made from the chat id: image references survive a
// restart in events.jsonl, and deleting the chat removes its Office readings, model-sized images and turn extractions.
import { beforeEach, expect, it, vi } from 'vitest'
import type { PluginBackendApi } from '@valley/plugin-sdk'
import { initBackend } from '../src/backend/runtime'
import { chatStore } from '../src/backend/persistence/chatStore'
import { cacheKey, extractFile, imagesDir, turnExtractionFile } from '../src/backend/attachments/cacheKeys'
import type { AiImageRef } from '../src/types'
import { memoryFiles } from './memoryFiles'

const shared = vi.hoisted(() => ({ files: undefined as unknown as ReturnType<typeof import('./memoryFiles').memoryFiles> }))
vi.mock('../src/backend/persistence/files', async original => ({ ...await original<typeof import('../src/backend/persistence/files')>(), hostFiles: () => shared.files }))

const api = { rpc: { emit: () => {} } } as unknown as PluginBackendApi
beforeEach(() => { shared.files = memoryFiles(); initBackend(api) })

async function chatWithImage(id: string) {
  const sha = (id === 'chat-a' ? 'a' : 'b').repeat(64), key = cacheKey(id, sha)
  const ref: AiImageRef = { name: 'screen.png', path: `.valley/plugins/data/nausicaa.assistant/chats/${id}/attachments/screen.png`, key: `${key}-model`, mime: 'image/jpeg', width: 2048, height: 1280, bytes: 4 }
  const page: AiImageRef = { ...ref, name: 'scan.pdf page 2', key: `${key}-p2`, page: 2 }
  const store = chatStore(api)
  await store.commit(id, { meta: { id, title: 'Farne', createdAt: 1, updatedAt: 1 }, messages: [{ id: 'u1', role: 'user', content: 'Look', images: [ref, page] }], events: [
    { type: 'attachment', attachment: { id: `${id}-file`, path: ref.path, fileName: 'screen.png', mime: 'image/png', kind: 'image', sha256: sha, createdAt: 1, state: 'ready' } },
    { type: 'extraction', extraction: { id: 't1:file:images', state: 'COMPLETED', result: {} } }
  ] })
  const files = [extractFile(key), `${imagesDir}/${key}-model.jpg`, `${imagesDir}/${key}-model.json`, `${imagesDir}/${key}-p2.jpg`, `${imagesDir}/${key}-p2.json`, turnExtractionFile(id, 't1:file:images')]
  for (const file of files) await shared.files.write(file, 'cached')
  return { ref, page, files }
}

it('keeps image references in the history across a restart', async () => {
  const { ref, page } = await chatWithImage('chat-a')
  const fresh = chatStore({ rpc: { emit: () => {} } } as unknown as PluginBackendApi)
  fresh.invalidate('chat-a')
  expect((await fresh.log('chat-a')).messages[0].images).toEqual([ref, page])
})

it('removes the chat\'s cache entries with the chat and leaves other chats\' entries', async () => {
  const a = await chatWithImage('chat-a'), b = await chatWithImage('chat-b')
  const { deleteChatData } = await import('../src/backend/attachments')
  await deleteChatData('chat-a', api)
  for (const file of a.files) expect(shared.files.files.has(file)).toBe(false)
  for (const file of b.files) expect(shared.files.files.has(file)).toBe(true)
  expect(shared.files.tree('/realm/.valley/plugins/data/nausicaa.assistant/chats').some(name => name.startsWith('chat-a'))).toBe(false)
})
