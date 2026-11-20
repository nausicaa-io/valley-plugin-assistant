// A synthetic two-turn conversation and what the right-sidebar Properties tabs (Info, Usage, Step), the conversation chip
// popover and the Usage chip read from the backend for it: `trajectory.stats`, `trajectory.read`, `trajectory.detail` and
// the session's context usage after a restart. The same scenario runs on the storage before and after the per-chat
// folder layout, so the recorded inputs can be compared value for value.
import type { AiMessage, AiToolDef } from '../src/types'
import type { ContextUsage } from '../src/contracts/context'
import type { TrajectorySink } from '../src/backend/trajectory/recorder'
import { TrajectoryRecorder } from '../src/backend/trajectory/recorder'

export interface PropertiesStorage {
  sink(): TrajectorySink
  stats(conversationId: string, messages: AiMessage[]): Promise<unknown>
  read(conversationId: string, messages: AiMessage[], window: { offset?: number; limit?: number }): Promise<{ records: Array<{ id: string }>; total: number; nextOffset?: number }>
  detail(conversationId: string, id: string, messages: AiMessage[]): Promise<unknown>
  /** Saves the conversation with this context usage through the coordinator, restarts it and returns the context it shows. */
  context(conversationId: string, usage: ContextUsage, messages: AiMessage[]): Promise<ContextUsage | null>
}

export const CONVERSATION = 'synthetic-moss'
const read: AiToolDef = { name: 'files_read', description: 'Read a realm file.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }
const write: AiToolDef = { name: 'files_write', description: 'Write a realm file.', parameters: { type: 'object', properties: { path: { type: 'string' }, text: { type: 'string' } }, required: ['path', 'text'] } }

export const messages: AiMessage[] = [
  { id: 'u1', role: 'user', content: 'Read the moss survey', ts: 1000 },
  { id: 'a1', role: 'assistant', content: 'I will read it.', toolCalls: [{ id: 'k1', name: 'files_read', arguments: { path: 'moss.md' } }], ts: 1400 },
  { id: 't1', role: 'tool', toolCallId: 'k1', name: 'files_read', content: 'Forty plots of moss, six of lichen.', ts: 1600 },
  { id: 'a2', role: 'assistant', content: 'The survey lists forty moss plots.', ts: 2600 },
  { id: 'u2', role: 'user', content: 'Write a summary note', ts: 5000 },
  { id: 'a3', role: 'assistant', content: '', toolCalls: [{ id: 'k2', name: 'files_write', arguments: { path: 'summary.md', text: 'Forty plots.' } }], ts: 5500 },
  { id: 't2', role: 'tool', toolCallId: 'k2', name: 'files_write', content: '{"success":false,"error":{"code":"GUARD_DENIED","message":"Writing is not allowed here"}}', ts: 5700 },
  { id: 'a4', role: 'assistant', content: 'Writing was refused; nothing changed.', ts: 6400 }
]
export const usage: ContextUsage = { inputTokens: 1840, capacity: 64000, reservedTokens: 8000, availableTokens: 54160, usedFraction: 0.02875, estimated: false, model: 'fixture-model', compacting: false, breakdown: { systemTokens: 900, toolsTokens: 420, messageTokens: 520 } }

export async function record(storage: PropertiesStorage) {
  let now = 1000
  const clock = () => now
  const first = new TrajectoryRecorder(CONVERSATION, 'turn-1', storage.sink(), clock)
  first.user({ text: 'Read the moss survey', attachments: 0, messageId: 'u1' })
  first.context({ source: 'instructions', text: 'Be precise about plots.', startedAt: 1000, completedAt: 1010 })
  now = 1020
  const step = first.model('fixture/fixture-model', { messages: [], tools: 2, definitions: [read, write], options: { reasoningEffort: 'high' } as never })
  now = 1180; step.firstToken(); now = 1400
  step.finish({ text: 'I will read it.', callIds: ['k1'], inputTokens: 1200, cachedInputTokens: 800, cacheWriteTokens: 100, outputTokens: 60, reasoningTokens: 20 })
  const tool = first.tool({ id: 'k1', name: 'files_read', arguments: { path: 'moss.md' } })
  now = 1600; tool.finish('Forty plots of moss, six of lichen.')
  const final = first.model('fixture/fixture-model', { messages: [], tools: 2, definitions: [read, write] })
  now = 1700; final.firstToken(); now = 2600
  final.finish({ text: 'The survey lists forty moss plots.', callIds: [], inputTokens: 1500, cachedInputTokens: 1100, outputTokens: 40 })
  first.close('completed')
  await first.flush()
  now = 5000
  const second = new TrajectoryRecorder(CONVERSATION, 'turn-2', storage.sink(), clock)
  second.user({ text: 'Write a summary note', attachments: 0, messageId: 'u2' })
  now = 5020
  const plan = second.model('other/second-model', { messages: [], tools: 1, definitions: [write] })
  now = 5100; plan.firstToken(); now = 5500
  plan.finish({ text: '', callIds: ['k2'], inputTokens: 1700, outputTokens: 30 })
  const denied = second.tool({ id: 'k2', name: 'files_write', arguments: { path: 'summary.md', text: 'Forty plots.' } })
  now = 5700; denied.fail(new Error('GUARD_DENIED: Writing is not allowed here'), false)
  const answer = second.model('other/second-model', { messages: [], tools: 1, definitions: [write] })
  now = 5800; answer.firstToken(); now = 6400
  answer.finish({ text: 'Writing was refused; nothing changed.', callIds: [], inputTokens: 1840, outputTokens: 25 })
  second.close('completed')
  await second.flush()

  const stats = await storage.stats(CONVERSATION, messages)
  const pages: Array<{ records: Array<{ id: string }>; total: number; nextOffset?: number }> = []
  for (let offset: number | undefined = 0; offset !== undefined;) { const page = await storage.read(CONVERSATION, messages, { offset, limit: 4 }); pages.push(page); offset = page.nextOffset }
  const details: Record<string, unknown> = {}
  for (const page of pages) for (const entry of page.records) details[entry.id] = await storage.detail(CONVERSATION, entry.id, messages)
  const context = await storage.context(CONVERSATION, usage, messages)
  return JSON.parse(JSON.stringify({ stats, pages, details, context }))
}
