import { describe, expect, it } from 'vitest'
import type { AiMessage } from '../../src/types'
import { deriveFromMessages, mergeTrajectory, uncoveredMessages } from '../../src/trajectory/records'
import { cacheHit, conversationStatistics, messageTurnFor, recordTotal, turnTotals, uncachedInput } from '../../src/trajectory/stats'
import { laneOf, projectTimeline, turnNumbers } from '../../src/trajectory/timeline'
import { formatCacheHit, formatCompactDuration, formatRecordTime, messageUsageText } from '../../src/trajectory/format'
import { countsText, modelRows, sessionRows, tokenRows } from '../../src/trajectory/ConversationStats'
import { clearTrajectory, readTrajectory, trajectoryDetail, trajectorySink, trajectoryStatistics } from '../../src/backend/trajectory/store'
import { TrajectoryRecorder } from '../../src/backend/trajectory/recorder'
import type { StoredTrajectoryRecord, TrajectoryRecord } from '../../src/trajectory/types'
import { memoryStore } from '../memoryFiles'

const t = (key: string, params?: Record<string, string | number>) => `${key}${params ? JSON.stringify(params) : ''}`

const legacy: AiMessage[] = [
  { id: 'u1', role: 'user', content: '[Attachment moss.pdf]\n\nSummarize the moss note', displayContent: 'Summarize the moss note', attachmentFiles: [{ fileName: 'moss.pdf', path: 'moss.pdf', kind: 'pdf' }], ts: 100 },
  { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'command_execute', arguments: { command: 'files.read', arguments: { path: 'moss.md' } } }, { id: 'c2', name: 'command_list', arguments: {} }], ts: 110 },
  { role: 'tool', toolCallId: 'c1', name: 'command_execute', content: JSON.stringify({ success: true, value: 'Moss grows in shade.' }), ts: 120 },
  { role: 'tool', toolCallId: 'c2', name: 'command_list', content: JSON.stringify({ success: false, error: { code: 'X', message: 'Catalog unavailable' } }), ts: 121 },
  { role: 'assistant', content: 'Moss grows in shade.', ts: 130 },
  { id: 'u2', role: 'user', content: 'Thanks', ts: 200 },
  { role: 'assistant', content: 'You are welcome.', ts: 210 }
]

function model(turnId: string, position: number, fields: Partial<TrajectoryRecord> = {}): TrajectoryRecord {
  return { id: `${turnId}:${position}`, conversationId: 'fern-chat', turnId, turnStartedAt: turnId === 'run-a' ? 1000 : 5000, position, kind: 'model', state: 'completed', text: 'Reply', ...fields }
}

describe('derived trajectory for conversations recorded earlier', () => {
  it('rebuilds turns, roles, tool calls and results with unknown timings and tokens', () => {
    const records = deriveFromMessages('fern-chat', legacy)
    expect(records.map(record => record.kind)).toEqual(['user', 'model', 'tool', 'tool', 'model', 'user', 'model'])
    expect(records[0]).toMatchObject({ text: 'Summarize the moss note', attachments: 1, messageId: 'u1', startedAt: 100, derived: true })
    expect(records[1]).toMatchObject({ text: '', callIds: ['c1', 'c2'] })
    expect(records[2]).toMatchObject({ toolName: 'command_execute', modelRecordId: records[1].id, resultPreview: 'Moss grows in shade.', state: 'completed', startedAt: 120 })
    expect(records[3]).toMatchObject({ state: 'failed', resultPreview: 'Catalog unavailable' })
    expect(new Set(records.map(record => record.turnId)).size).toBe(2)
    for (const record of records) for (const key of ['completedAt', 'firstTokenAt', 'inputTokens', 'outputTokens', 'cachedInputTokens']) expect(record).not.toHaveProperty(key)
    expect(conversationStatistics(records)).toMatchObject({ turns: 2, steps: 5, messageUsage: {} })
    expect(conversationStatistics(records)).not.toHaveProperty('totalTokens')
  })

  it('derives only the messages before the first recorded turn', () => {
    const recorded = [{ ...model('run-a', 0), kind: 'user' as const, messageId: 'u2' }]
    expect(uncoveredMessages(legacy, recorded).map(message => message.id ?? message.role)).toEqual(['u1', 'assistant', 'tool', 'tool', 'assistant'])
    const byTime = [{ ...model('run-a', 0), turnStartedAt: 150 }]
    expect(uncoveredMessages(legacy, byTime)).toHaveLength(5)
    const merged = mergeTrajectory('fern-chat', [model('run-a', 1), { ...model('run-a', 0), kind: 'user', messageId: 'u2' }], legacy)
    expect(merged.slice(-2).map(record => record.id)).toEqual(['run-a:0', 'run-a:1'])
    expect(merged.filter(record => record.derived)).toHaveLength(5)
  })
})

describe('conversation statistics', () => {
  it('sums reported tokens, derives cache hits and decode throughput, and keeps unknowns undefined', () => {
    const records: TrajectoryRecord[] = [
      { ...model('run-a', 0), kind: 'user', messageId: 'u1' },
      model('run-a', 1, { inputTokens: 1000, cachedInputTokens: 900, outputTokens: 100, startedAt: 0, firstTokenAt: 500, completedAt: 1500 }),
      { ...model('run-a', 2), kind: 'tool' },
      model('run-a', 3, { inputTokens: 2000, outputTokens: 50 }),
      { ...model('run-b', 0), kind: 'user', messageId: 'u2' },
      model('run-b', 1)
    ]
    const stats = conversationStatistics(records)
    expect(stats).toMatchObject({ turns: 2, steps: 4, inputTokens: 3000, outputTokens: 150, cachedInputTokens: 900, totalTokens: 3150, cacheHitRatio: 0.3, tokensPerSecond: 100, messageUsage: { u1: 3150 } })
    expect(stats.messageUsage).not.toHaveProperty('u2')
    expect(stats.turnUsage[1]).toEqual({ turnId: 'run-b', userMessageId: 'u2', steps: 1 })
    expect(messageTurnFor(stats, [{ id: 'u1', role: 'user' }, { role: 'assistant' }, { role: 'tool' }, { role: 'assistant' }], 3)?.totalTokens).toBe(3150)
    expect(messageTurnFor(stats, [{ id: 'u2', role: 'user' }, { role: 'assistant' }], 1)?.totalTokens).toBeUndefined()
    expect(messageTurnFor(stats, [{ id: 'u9', role: 'user' }, { role: 'assistant' }], 1)).toBeUndefined()
  })

  it('sums model and tool time, averages time to first token and keeps every unknown undefined', () => {
    const records: TrajectoryRecord[] = [
      { ...model('run-a', 0), kind: 'user', messageId: 'u1' },
      model('run-a', 1, { model: 'fern-large', options: { provider: 'forest' }, inputTokens: 4_221_400 - 5230, cachedInputTokens: 4_207_655, cacheWriteTokens: 8499, outputTokens: 5230, reasoningTokens: 120, startedAt: 0, firstTokenAt: 4000, completedAt: 9000 }),
      { ...model('run-a', 2), kind: 'tool', startedAt: 9000, completedAt: 12_000 },
      model('run-a', 3, { model: 'fern-large', options: { provider: 'forest' }, startedAt: 12_000, firstTokenAt: 17_400, completedAt: 20_000 }),
      { ...model('run-a', 4), kind: 'tool' },
      model('run-a', 5, { model: 'moss-small' })
    ]
    const stats = conversationStatistics(records)
    expect(stats).toMatchObject({ llmMs: 17_000, toolMs: 3000, averageTtftMs: 4700, cacheWriteTokens: 8499, reasoningTokens: 120 })
    expect(stats.turnUsage[0]).toMatchObject({ routes: ['forest/fern-large', 'moss-small'], cacheWriteTokens: 8499, totalTokens: 4_221_400 })
    const untimed = conversationStatistics(deriveFromMessages('fern-chat', legacy))
    for (const key of ['llmMs', 'toolMs', 'averageTtftMs', 'tokensPerSecond', 'totalTokens', 'cacheWriteTokens']) expect(untimed).not.toHaveProperty(key)
  })

  it('follows the usage convention: input is the whole prompt, output includes reasoning', () => {
    const usage = { inputTokens: 141_545_508, cachedInputTokens: 138_026_310, cacheWriteTokens: 3_518_512, outputTokens: 303_079, reasoningTokens: 1200 }
    expect(uncachedInput(usage)).toBe(686)
    expect(recordTotal(usage)).toBe(141_848_587)
    expect(cacheHit(usage)).toBeCloseTo(0.9751, 4)
    expect(cacheHit({ inputTokens: 10 })).toBeUndefined()
    expect(uncachedInput({ inputTokens: 10, cachedInputTokens: 9, cacheWriteTokens: 5 })).toBe(0)
    const rows = tokenRows({ ...usage, totalTokens: 141_848_587 }, 'en', t, 0)
    expect(Object.fromEntries(rows.map(row => [row.key, row.value]))).toEqual({
      cacheHit: '98%', uncachedInput: 'assistant.stats.tokens{"value":"686"}', cachedInput: 'assistant.stats.tokens{"value":"138,026,310"}',
      cacheWrite: 'assistant.stats.tokens{"value":"3,518,512"}', output: 'assistant.stats.tokens{"value":"303,079"}', reasoning: 'assistant.stats.tokens{"value":"1,200"}'
    })
  })

  it('breaks usage down per provider/model route, most tokens first, with unknowns left undefined', () => {
    const records: TrajectoryRecord[] = [
      { ...model('run-a', 0), kind: 'user', messageId: 'u1', attachments: 2, startedAt: 900, completedAt: 900 },
      model('run-a', 1, { model: 'fern-large', options: { provider: 'forest' }, inputTokens: 1000, cachedInputTokens: 800, cacheWriteTokens: 100, outputTokens: 50, reasoningTokens: 10, startedAt: 1000, firstTokenAt: 1500, completedAt: 2000 }),
      { ...model('run-a', 2), kind: 'tool', toolName: 'files_read', startedAt: 2000, completedAt: 2600 },
      { ...model('run-a', 3), kind: 'tool', toolName: 'files_read', state: 'failed', startedAt: 2600, completedAt: 2700 },
      { ...model('run-a', 4), kind: 'tool', toolName: 'files_write', state: 'cancelled' },
      model('run-a', 5, { model: 'moss-small', options: { provider: 'meadow' }, inputTokens: 5000, outputTokens: 100, startedAt: 2700, firstTokenAt: 2800, completedAt: 3800 }),
      model('run-a', 6, { model: 'fern-large', options: { provider: 'forest' }, inputTokens: 2000, cachedInputTokens: 1900, outputTokens: 20, startedAt: 3800, completedAt: 4000 }),
      model('run-a', 7, { model: 'fern-large', options: { provider: 'grove' } })
    ]
    const stats = conversationStatistics(records)
    expect(stats.models).toEqual([
      { route: 'meadow/moss-small', provider: 'meadow', model: 'moss-small', steps: 1, inputTokens: 5000, outputTokens: 100, totalTokens: 5100, llmMs: 1100, tokensPerSecond: 100 },
      { route: 'forest/fern-large', provider: 'forest', model: 'fern-large', steps: 2, inputTokens: 3000, cachedInputTokens: 2700, cacheWriteTokens: 100, outputTokens: 70, reasoningTokens: 10, totalTokens: 3070, llmMs: 1200, tokensPerSecond: 100 },
      { route: 'grove/fern-large', provider: 'grove', model: 'fern-large', steps: 1 }
    ])
    expect(stats.tools).toEqual([{ name: 'files_read', calls: 2, failures: 1, totalMs: 700 }, { name: 'files_write', calls: 1, failures: 0 }])
    expect(stats).toMatchObject({ steps: 7, toolCalls: 3, failedSteps: 1, cancelledSteps: 1, attachments: 2, firstAt: 900, lastAt: 4000, longestStep: { id: 'run-a:5', kind: 'model', name: 'moss-small', ms: 1100 }, totalTokens: 8170, inputTokens: 8000, cachedInputTokens: 2700 })
    expect(stats.cacheHitRatio).toBeCloseTo(2700 / 8000)
    expect(modelRows(stats, 'en', t).map(row => [row.label, row.value])).toEqual([
      ['moss-small', 'assistant.stats.tokens{"value":"5,100"}'], ['forest/fern-large', 'assistant.stats.tokens{"value":"3,070"}'], ['grove/fern-large', 'assistant.trajectory.unknown']
    ])
    const single = conversationStatistics(records.slice(0, 2))
    expect(modelRows(single, 'en', t)).toHaveLength(1)
    expect(turnTotals(records, 'run-a')).toEqual({ steps: 7, wallMs: 3100, llmMs: 2300, toolMs: 700, totalTokens: 8170 })
    expect(turnTotals(records, 'missing')).toEqual({ steps: 0 })
  })

  it('shows "—" for unknown session timings and only the token rows the provider reported', () => {
    const unknown = conversationStatistics(deriveFromMessages('fern-chat', legacy))
    expect(countsText(unknown, t)).toBe('assistant.stats.turnMany{"count":2} assistant.stats.stepMany{"count":5}')
    expect(sessionRows(unknown, 'en', t).map(row => [row.key, row.value])).toEqual([['llm', 'assistant.trajectory.unknown'], ['tool', 'assistant.trajectory.unknown'], ['ttft', 'assistant.trajectory.unknown'], ['tps', 'assistant.trajectory.unknown']])
    expect(sessionRows({ ...unknown, llmMs: 3_377_000, toolMs: 4_377_000, averageTtftMs: 4700, tokensPerSecond: 158.4 }, 'en', t).map(row => row.value)).toEqual(['assistant.stats.durationMinutes{"minutes":56,"seconds":17}', 'assistant.stats.durationMinutes{"minutes":72,"seconds":57}', 'assistant.stats.durationSeconds{"value":"4.7"}', 'assistant.stats.tokensPerSecond{"value":"158"}'])
    expect(tokenRows({ inputTokens: 1200, outputTokens: 80 }, 'en', t).map(row => [row.key, row.label, row.value])).toEqual([
      ['input', 'assistant.stats.row.input', 'assistant.stats.tokens{"value":"1,200"}'],
      ['output', 'assistant.stats.row.output', 'assistant.stats.tokens{"value":"80"}']
    ])
    const cached = tokenRows({ routes: ['forest/fern-large'], inputTokens: 4_216_170, cachedInputTokens: 4_207_655, cacheWriteTokens: 8499, outputTokens: 5230, reasoningTokens: 120 }, 'en', t)
    expect(cached.map(row => [row.key, row.value])).toEqual([
      ['model', 'forest/fern-large'], ['cacheHit', '99.8%'], ['uncachedInput', 'assistant.stats.tokens{"value":"16"}'], ['cachedInput', 'assistant.stats.tokens{"value":"4,207,655"}'],
      ['cacheWrite', 'assistant.stats.tokens{"value":"8,499"}'], ['output', 'assistant.stats.tokens{"value":"5,230"}'], ['reasoning', 'assistant.stats.tokens{"value":"120"}']
    ])
    expect(tokenRows({}, 'en', t)).toEqual([])
    expect([formatCacheHit(0.98, 'en'), formatCacheHit(0.9996, 'en'), formatCacheHit(1, 'en')]).toEqual(['98%', '99.96%', '100%'])
    expect(formatCompactDuration(45_240, 'en', t)).toBe('assistant.stats.durationSeconds{"value":"45.2"}')
    expect(messageUsageText(6_600_000, 'en', t)).toBe('assistant.stats.usage{"value":"6.6M"}')
    expect(messageUsageText(undefined, 'en', t)).toBeUndefined()
  })

  it('formats record times with the date pattern and 12/24-hour preference', () => {
    const now = new Date(2026, 10, 13, 18, 0)
    expect(formatRecordTime(new Date(2026, 10, 13, 9, 5, 7).getTime(), 'DD.MM.YYYY', '24h', 'en', now)).toBe('09:05:07')
    expect(formatRecordTime(new Date(2026, 10, 3, 21, 5, 7).getTime(), 'DD.MM.YYYY', '12h', 'en', now)).toMatch(/^03\.11\.2026 · 9:05:07\sPM$/)
    expect(formatRecordTime(undefined, 'DD.MM.YYYY', '24h', 'en', now)).toBe('')
  })
})

describe('timeline projection', () => {
  const records: TrajectoryRecord[] = [
    { ...model('run-a', 0), kind: 'user', startedAt: 1000, completedAt: 1000 },
    { ...model('run-a', 1), kind: 'context', startedAt: 1000, completedAt: 1010 },
    model('run-a', 2, { startedAt: 1010, completedAt: 1510 }),
    { ...model('run-a', 3), kind: 'tool', state: 'failed', startedAt: 1510, completedAt: 1610 },
    { ...model('run-b', 0), kind: 'user', startedAt: 9000, completedAt: 9000 },
    model('run-b', 1, { startedAt: 9000, completedAt: 9200 }),
    { ...model('run-b', 2), kind: 'tool' }
  ]

  it('assigns input, model and tool lanes and numbers turns in log order', () => {
    expect(['user', 'context', 'model', 'tool'].map(kind => laneOf(kind as TrajectoryRecord['kind']))).toEqual([0, 0, 1, 2])
    expect([...turnNumbers(records)]).toEqual([['run-a', 1], ['run-b', 2]])
  })

  it('gives every record one equal slot in sequence mode with turn boundaries', () => {
    const timeline = projectTimeline(records, 'sequence')!
    expect(timeline.start).toBe(0)
    expect(timeline.end).toBe(7)
    expect(timeline.spans.map(span => [span.start, span.end, span.lane])).toEqual([[0, 1, 0], [1, 2, 0], [2, 3, 1], [3, 4, 2], [4, 5, 0], [5, 6, 1], [6, 7, 2]])
    expect(timeline.spans[3].failed).toBe(true)
    expect(timeline.turnBoundaries).toEqual([{ turn: 1, at: 0 }, { turn: 2, at: 4 }])
  })

  it('uses recorded durations, removes idle gaps and leaves out untimed records in duration mode', () => {
    const timeline = projectTimeline(records, 'duration')!
    expect(timeline.spans.map(span => span.id)).not.toContain('run-b:2')
    const byId = Object.fromEntries(timeline.spans.map(span => [span.id, [span.start, span.end]]))
    expect(byId['run-a:2']).toEqual([1010, 1510])
    expect(byId['run-a:3']).toEqual([1510, 1610])
    expect(byId['run-b:1']).toEqual([1610, 1810])
    expect(timeline.turnBoundaries).toEqual([{ turn: 1, at: 1000 }, { turn: 2, at: 1610 }])
    expect([timeline.start, timeline.end]).toEqual([1000, 1810])
    expect(projectTimeline(deriveFromMessages('fern-chat', [{ role: 'user', content: 'Hello' }]), 'duration')).toBeNull()
    expect(projectTimeline(deriveFromMessages('fern-chat', [{ role: 'user', content: 'Hello', ts: 5 }, { role: 'assistant', content: 'Hi', ts: 9 }]), 'duration')).toBeNull()
    expect(projectTimeline([], 'sequence')).toBeNull()
  })
})

describe('trajectory storage', () => {
  it('reads windows of the merged log, statistics and full details, and deletes with the conversation', async () => {
    const store = memoryStore(), events: unknown[] = []
    let now = 300
    const recorder = new TrajectoryRecorder('fern-chat', 'run-a', trajectorySink({ storage: {} as never, rpc: { emit: (_event, payload) => { events.push(payload) } } }, store), () => now)
    recorder.user({ text: 'List the shade plants', attachments: 0, messageId: 'u3' })
    const step = recorder.model('fixture-model', { messages: [], tools: 1 })
    now += 10; step.firstToken(); now += 1000
    step.finish({ text: '', callIds: ['c9'], inputTokens: 800, outputTokens: 40 })
    recorder.tool({ id: 'c9', name: 'command_execute', arguments: { command: 'files.search' } }).finish('x'.repeat(9000))
    recorder.close('completed')
    await recorder.flush()
    const messages: AiMessage[] = [...legacy, { id: 'u3', role: 'user', content: 'List the shade plants', ts: 300 }, { role: 'assistant', content: '', toolCalls: [{ id: 'c9', name: 'command_execute', arguments: { command: 'files.search' } }], ts: 310 }, { role: 'tool', toolCallId: 'c9', content: 'y'.repeat(9000), ts: 320 }]
    const first = await readTrajectory('fern-chat', messages, { limit: 4 }, store)
    expect(first).toMatchObject({ total: 10, nextOffset: 4 })
    const rest = await readTrajectory('fern-chat', messages, { offset: 4 }, store)
    const all = [...first.records, ...rest.records]
    expect(all.map(record => record.kind)).toEqual(['user', 'model', 'tool', 'tool', 'model', 'user', 'model', 'user', 'model', 'tool'])
    expect(all.every(record => !('detail' in record))).toBe(true)
    expect(rest.nextOffset).toBeUndefined()
    const tool = all.at(-1)!
    expect((await trajectoryDetail('fern-chat', tool.id, messages, store))?.output).toHaveLength(9000)
    expect((await trajectoryDetail('fern-chat', all[2].id, messages, store))?.output).toContain('Moss grows in shade.')
    expect(await trajectoryDetail('fern-chat', 'missing', messages, store)).toBeNull()
    expect(await trajectoryStatistics('fern-chat', messages, store)).toMatchObject({ turns: 3, steps: 7, messages: 5, totalTokens: 840, tokensPerSecond: 40, messageUsage: { u3: 840 } })
    expect(await trajectoryDetail('fern-chat', tool.id, messages, store)).toMatchObject({ inputChars: 31, outputChars: 9000 })
    expect(events.length).toBeGreaterThan(0)
    await clearTrajectory('fern-chat', undefined, store)
    expect(store.memory.tree(store.dir('fern-chat'))).toEqual([])
    expect((await readTrajectory('fern-chat', [], {}, store)).total).toBe(0)
  })

  it('reads only the lines appended since the last refresh of a 5,000-record trajectory', async () => {
    const store = memoryStore(), file = store.file('fern-chat', 'trajectory.jsonl')
    const record = (index: number): StoredTrajectoryRecord => ({ id: `fern-chat:run:${index}`, conversationId: 'fern-chat', turnId: 'run', turnStartedAt: 1000, position: index, kind: index % 2 ? 'tool' : 'model', state: 'completed', text: '', startedAt: 1000 + index, completedAt: 1001 + index, ...(index % 2 ? { name: 'files_read', callId: `c${index}` } : { model: 'fixture-model', inputTokens: 10, outputTokens: 2 }) } as StoredTrajectoryRecord)
    await store.memory.write(file, Array.from({ length: 5000 }, (_, index) => JSON.stringify(record(index))).join('\n') + '\n')
    const size = store.memory.files.get(file)!.length
    store.memory.reads.count = 0; store.memory.reads.bytes = 0
    const first = await trajectoryStatistics('fern-chat', [], store)
    expect(first.steps).toBe(5000)
    expect(store.memory.reads).toEqual({ count: 1, bytes: size })
    const sink = trajectorySink({ storage: {} as never, rpc: { emit: () => {} } as never }, store)
    // A throttled refresh after one more record reads that line only; a refresh with nothing new reads nothing.
    store.memory.reads.count = 0; store.memory.reads.bytes = 0
    await sink.write(record(5000))
    const second = await trajectoryStatistics('fern-chat', [], store)
    expect(second.steps).toBe(5001)
    expect(store.memory.reads.bytes).toBe(0)
    await store.memory.append(file, JSON.stringify(record(5001)) + '\n')
    const appended = store.memory.files.get(file)!.length - size - JSON.stringify(record(5000)).length - 1
    const third = await trajectoryStatistics('fern-chat', [], store)
    expect(third.steps).toBe(5002)
    expect(store.memory.reads.bytes).toBe(appended)
    store.memory.reads.count = 0
    await trajectoryStatistics('fern-chat', [], store)
    expect(store.memory.reads.bytes).toBe(appended)
  })
})
