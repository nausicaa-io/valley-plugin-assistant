import path from 'path-browserify'
import { z } from 'zod'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { redactSecrets } from '@valley/plugin-sdk'
import type { ProjectActivity } from '@valley/plugin-sdk/pluginExecution'
import { backendApi } from './runtime'
import { chatStore } from './persistence/chatStore'
import { assertChatWritable } from './attachments'
import { runExclusive } from './fileQueue'
import * as fs from './filesystem'
const identity = z.string().min(1).max(256)
const eventSchema = z.object({ runId: identity, callId: identity, parentCallId: identity.optional(), name: z.string().min(1).max(256), state: z.enum(['running', 'approval', 'completed', 'failed', 'cancelled']), timestamp: z.number().finite(), arguments: z.record(z.unknown()), result: z.unknown().optional(), outputRef: z.string().regex(/^[a-f0-9]{64}$/).optional(), argumentsRef: z.string().regex(/^[a-f0-9]{64}$/).optional(), resultRef: z.string().regex(/^[a-f0-9]{64}$/).optional(), diffRef: z.string().max(256).optional() }).strict()
const reference = (runId: string, callId: string) => bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([runId, callId]))))

// File and terminal activity of a chat is part of its history (`activity` events in `events.jsonl`); long arguments,
// results and command output are spilled to `outputs/<ref>.txt`. Calls still running when the backend stopped are closed
// as cancelled the first time the chat's activity is read again.
const live = new WeakMap<object, Set<string>>()
const recovered = new WeakMap<object, Set<string>>()
function sessions(map: WeakMap<object, Set<string>>): Set<string> {
  const owner = backendApi(), values = map.get(owner) ?? new Set<string>()
  map.set(owner, values)
  return values
}
async function recoverActivity(chatId: string): Promise<void> {
  const complete = sessions(recovered)
  if (complete.has(chatId)) return
  const store = chatStore(), latest = new Map<string, ProjectActivity>()
  for (const event of (await store.log(chatId)).activity) latest.set(`${event.runId}:${event.callId}`, event)
  const closed = [...latest.entries()].filter(([key, event]) => (event.state === 'running' || event.state === 'approval') && !sessions(live).has(`${chatId}:${key}`))
  if (closed.length) await store.append(chatId, closed.map(([, event]) => ({ type: 'activity' as const, activity: { ...event, state: 'cancelled' as const, timestamp: Date.now(), result: { error: 'Interrupted when Assistant stopped' } } })))
  complete.add(chatId)
}
async function existing(chatId: string): Promise<void> {
  if (!await chatStore().exists(chatId)) throw new Error('Conversation is unavailable')
}
export function* outputChunks(text: string): Generator<string> {
  for (let offset = 0; offset < text.length;) {
    let end = Math.min(text.length, offset + 64000)
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--
    yield text.slice(offset, end)
    offset = end
  }
}
export async function persistActivityText(chatId: string, runId: string, callId: string, value: string): Promise<string> {
  const text = redactSecrets(value)
  let outputRef = ''
  for (const chunk of outputChunks(text || ' ')) outputRef = await activityRequest('output', { chatId, runId, callId, text: chunk, first: !outputRef }) as string
  return outputRef
}
export async function appendActivity(chatId: string, value: ProjectActivity): Promise<void> {
  const event = eventSchema.parse(value)
  for (const field of ['arguments', 'result'] as const) {
    const text = JSON.stringify(event[field])
    if (text && text.length > 16000) {
      const reference = await persistActivityText(chatId, event.runId, event.callId + ':' + field, text)
      if (field === 'arguments') event.argumentsRef = reference
      else event.resultRef = reference
      event[field] = { preview: redactSecrets(text).slice(0, 8000) }
    }
  }
  if (new TextEncoder().encode(JSON.stringify(event)).byteLength > 100000) throw new Error('Activity metadata exceeds its limit')
  await runExclusive(`chat:${chatId}`, async () => {
    await assertChatWritable(chatId)
    await existing(chatId)
    await recoverActivity(chatId)
    const redacted = redactSecrets(JSON.stringify(event))
    await chatStore().append(chatId, [{ type: 'activity', activity: JSON.parse(redacted) as ProjectActivity }])
    const key = `${chatId}:${event.runId}:${event.callId}`
    if (event.state === 'running' || event.state === 'approval') sessions(live).add(key)
    else sessions(live).delete(key)
    backendApi().rpc.emit('activity', { chatId, event: JSON.parse(redacted) })
  })
}
export async function activityRequest(method: string, payload: unknown): Promise<unknown> {
  if (method === 'append') {
    const input = z.object({ chatId: identity, event: eventSchema }).strict().parse(payload)
    await appendActivity(input.chatId, input.event)
    return
  }
  if (method === 'output') {
    const input = z.object({ chatId: identity, runId: identity, callId: identity, text: z.string().max(256000), first: z.boolean() }).strict().parse(payload)
    const outputRef = reference(input.runId, input.callId)
    await runExclusive(`chat:${input.chatId}`, async () => {
      await assertChatWritable(input.chatId)
      await existing(input.chatId)
      const file = path.join(chatStore().outputsDir(input.chatId), outputRef + '.txt')
      if (input.first) await fs.atomicWriteFile(file, redactSecrets(input.text))
      else await fs.appendFile(file, redactSecrets(input.text))
    })
    return outputRef
  }
  const input = z.object({ chatId: identity, offset: z.number().int().nonnegative().default(0), outputRef: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict().parse(payload)
  const exists = await chatStore().exists(input.chatId)
  if (!exists && method === 'list') return { events: [], done: true, nextOffset: 0 }
  if (!exists) throw new Error('Conversation is unavailable')
  if (method === 'readOutput') {
    if (!input.outputRef) throw new Error('Select a tool output')
    return backendApi().storage.readBytes(await fs.storageLocation(path.join(chatStore().outputsDir(input.chatId), input.outputRef + '.txt'), 'read'), { offset: input.offset, maxBytes: 65536 })
  }
  if (method !== 'list') throw new Error('Unknown activity operation')
  if (input.offset === 0) await runExclusive(`chat:${input.chatId}`, () => recoverActivity(input.chatId))
  // Offsets count events; a page is at most 500 of them.
  const all = (await chatStore().log(input.chatId)).activity, events = all.slice(input.offset, input.offset + 500).map(event => eventSchema.parse(event))
  return { events, done: input.offset + events.length >= all.length, nextOffset: input.offset + events.length }
}
