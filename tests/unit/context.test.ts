import { describe, expect, it, vi } from 'vitest'
import { memoryFiles, memoryStore } from '../memoryFiles'
import { COMPACTION_INSTRUCTION, ContextEngine, SUMMARY_OPEN_TAG, compactedView, planCompaction, runtimeContextMessage, type Summarize } from '../../src/backend/context/compaction'
import { contextBreakdown, contextUsage, estimateTokens, meteredTokens } from '../../src/backend/context/tokenMeter'
import { readSpilled, spillToolResult, fitBytes } from '../../src/backend/context/spill'
import { TRIM_MARKER, trimToolResult } from '../../src/backend/context/pruner'
import { ASSUMED_WINDOW, OUTPUT_READ_BYTES, SPILL_HEAD_BYTES, SPILL_INLINE_BYTES, SPILL_TAIL_BYTES, TRIM_HEAD_CHARS, TRIM_KEEP_RECENT_TURNS, TRIM_TAIL_CHARS, TRIM_THRESHOLD_CHARS, compactionThreshold, retainedTokens, summaryMaxTokens } from '../../src/backend/context/limits'
import type { AiChatRequest, AiMessage } from '../../src/types'

const encoder = new TextEncoder()
const bytes = (text: string) => encoder.encode(text).length
const SYSTEM: AiMessage = { role: 'system', content: 'Preserve every specimen.' }
const TOOLS = [{ name: 'files_read', description: 'Read a realm file.', parameters: { type: 'object', properties: { path: { type: 'string' } } } }]

/** A synthetic conversation: `turns` user turns, each with one tool call whose result has `result` characters. */
function history(turns: number, result = 200): AiMessage[] {
  return Array.from({ length: turns }, (_, index) => [
    { id: `u${index}`, role: 'user' as const, content: `Inspect fern plot ${index}` },
    { id: `a${index}`, role: 'assistant' as const, content: 'Reading the plot.', toolCalls: [{ id: `k${index}`, name: 'files_read', arguments: { path: `plot-${index}.md` } }] },
    { id: `t${index}`, role: 'tool' as const, toolCallId: `k${index}`, name: 'files_read', content: `Plot ${index}: ` + 'fern '.repeat(Math.ceil(result / 5)).slice(0, result) },
    { id: `r${index}`, role: 'assistant' as const, content: `Plot ${index} holds ${index + 3} ferns.` }
  ]).flat()
}
const request = (messages: AiMessage[], chat = 'moss'): AiChatRequest => ({ requestId: 'request', conversationId: chat, provider: 'fixture', model: 'forest', messages: [SYSTEM, ...messages], tools: TOOLS })
const summary = (text = '## Primary Request and Intent\n- Count ferns per plot.'): Summarize => vi.fn(async () => ({ text, inputTokens: 900, outputTokens: 60 }))

describe('limits', () => {
  it('derive the threshold, the retained tail and the summary budget from the window', () => {
    expect(compactionThreshold(100_000)).toBe(80_000)
    expect(retainedTokens(100_000)).toBe(12_800)
    expect(summaryMaxTokens(200_000)).toBe(8192)
    expect(summaryMaxTokens(8_000)).toBe(800)
    expect(summaryMaxTokens(null)).toBe(8192)
  })
})

describe('tool output spill', () => {
  it('keeps a result of exactly the inline limit inline and stores a longer one whole with a head/tail preview', async () => {
    const store = memoryStore()
    const exact = 'a'.repeat(SPILL_INLINE_BYTES)
    expect(await spillToolResult(store, 'moss', 'k1', exact)).toEqual({ content: exact })
    expect(store.memory.tree(store.outputsDir('moss'))).toEqual([])
    const text = 'Fern plots: ' + Array.from({ length: 4000 }, (_, index) => `row ${index} äöü`).join('\n')
    const spilled = await spillToolResult(store, 'moss', 'k2', text)
    expect(spilled.spill).toEqual({ file: 'k2.txt', bytes: bytes(text), chars: text.length })
    expect(store.memory.text(`${store.outputsDir('moss')}/k2.txt`)).toBe(text)
    expect(spilled.content.startsWith(fitBytes(text, SPILL_HEAD_BYTES))).toBe(true)
    expect(spilled.content).toContain(fitBytes(text, SPILL_TAIL_BYTES, true))
    expect(spilled.content).toContain('Full result stored at: .valley/plugins/data/nausicaa.assistant/chats/moss/outputs/k2.txt')
    expect(spilled.content).toContain(`output_read using callId "k2" and offset ${bytes(fitBytes(text, SPILL_HEAD_BYTES))}`)
    expect(bytes(spilled.content)).toBeLessThan(SPILL_HEAD_BYTES + SPILL_TAIL_BYTES + 400)
    // The preview is short enough that trimming under pressure never touches it.
    expect(trimToolResult(spilled.content)).toBeNull()
  })

  it('never splits a code point, gives a repeated call id its own file and reads the whole result back in windows', async () => {
    const store = memoryStore()
    const text = 'ü'.repeat(SPILL_INLINE_BYTES)
    const first = await spillToolResult(store, 'moss', 'ollama_0', text), again = await spillToolResult(store, 'moss', 'ollama_0', text + 'ß')
    expect([first.spill?.file, again.spill?.file]).toEqual(['ollama_0.txt', 'ollama_0-2.txt'])
    expect(first.content).not.toContain('�')
    const odd = await spillToolResult(store, 'moss', '../../escape', text)
    expect(odd.spill?.file).toMatch(/^[0-9a-f]{32}\.txt$/)
    let offset: number | null = 1, read = ''
    while (offset !== null) { const window = await readSpilled(store, 'moss', 'ollama_0.txt', offset); read += window.text; expect(bytes(window.text)).toBeLessThanOrEqual(OUTPUT_READ_BYTES); offset = window.nextOffset }
    // Offset 1 falls inside the first ü: the window starts at the next whole character.
    expect(read).toBe(text.slice(1))
    await expect(readSpilled(store, 'moss', '../x.txt', 0)).rejects.toThrow('Unknown tool output')
  })

  it('keeps the result inline when its file cannot be written', async () => {
    const files = memoryFiles(), store = memoryStore(files), warn = vi.fn()
    vi.spyOn(files, 'write').mockRejectedValueOnce(new Error('Disk full'))
    const text = 'x'.repeat(SPILL_INLINE_BYTES + 1)
    expect(await spillToolResult(store, 'moss', 'k1', text, warn)).toEqual({ content: text })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Disk full'))
  })
})

describe('tool result trimming', () => {
  it('keeps the head and tail of a long result around a fixed marker and leaves short ones alone', () => {
    expect(trimToolResult('x'.repeat(TRIM_THRESHOLD_CHARS))).toBeNull()
    const long = 'a'.repeat(TRIM_HEAD_CHARS) + 'm'.repeat(10_000) + 'z'.repeat(TRIM_TAIL_CHARS)
    expect(trimToolResult(long)).toBe('a'.repeat(TRIM_HEAD_CHARS) + TRIM_MARKER + 'z'.repeat(TRIM_TAIL_CHARS))
    expect(trimToolResult(long)).toBe(trimToolResult(long))
  })

  it('trims only tool results older than the newest turns and before a protected message', () => {
    const messages = history(5, 9000), state = { summary: null, trimmed: new Set<string>(), failedAtTurns: null, records: [] }
    const plan = planCompaction(messages, state, { capacity: 100_000, summarize: false })
    expect(plan.trim).toEqual(['t0', 't1', 't2'].slice(0, 5 - TRIM_KEEP_RECENT_TURNS))
    expect(planCompaction(messages, state, { capacity: 100_000, summarize: false, protectFrom: 'a1' }).trim).toEqual(['t0'])
    expect(planCompaction(messages, { ...state, trimmed: new Set(['t0']) }, { capacity: 100_000, summarize: false }).trim).toEqual(['t1', 't2'])
    const view = compactedView(messages, { ...state, trimmed: new Set(['t0']) })
    expect(view[2].content).toContain(TRIM_MARKER)
    expect(view.slice(3)).toEqual(messages.slice(3))
  })
})

describe('context metering', () => {
  it('keeps capacity unknown, labels estimates and scales later requests from the last provider report', () => {
    const plain = request(history(2))
    expect(contextUsage(plain, null)).toMatchObject({ capacity: null, estimated: true, availableTokens: null })
    expect(contextUsage(plain, 10000, 400)).toMatchObject({ inputTokens: 400, reservedTokens: 2000, estimated: false, availableTokens: 7600 })
    const estimate = estimateTokens(plain)
    expect(meteredTokens(plain, null)).toEqual({ tokens: estimate, estimate })
    expect(meteredTokens(plain, { inputTokens: estimate * 2, estimate })).toEqual({ tokens: estimate * 2, estimate })
  })

  it('estimates the system prompt, tool definitions and messages of the prepared request separately', () => {
    const plain = request(history(2))
    const parts = contextBreakdown(plain)
    expect(parts.systemTokens).toBeGreaterThan(0)
    expect(parts.toolsTokens).toBeGreaterThan(0)
    expect(Math.abs(parts.systemTokens + parts.toolsTokens + parts.messageTokens - estimateTokens(plain))).toBeLessThan(10)
  })

  it('reports the measured context with the anchor later requests are metered from, and nothing when unreported', () => {
    const engine = new ContextEngine(memoryStore(), summary())
    expect(engine.measured(request(history(1)), undefined, 32000)).toBeNull()
    expect(engine.measured(request(history(1)), 0, 32000)).toBeNull()
    const measured = engine.measured(request(history(1)), 1234, 32000)!
    expect(measured.usage).toMatchObject({ inputTokens: 1234, estimated: false, capacity: 32000 })
    expect(measured.anchor).toEqual({ inputTokens: 1234, estimate: estimateTokens(request(history(1))) })
  })
})

describe('compaction', () => {
  it('sends system prompt, tool definitions, history, then the runtime context, and keeps that prefix stable across turns', async () => {
    const store = memoryStore(), engine = new ContextEngine(store, summary())
    const first = await engine.prepare(request(history(2)), { capacity: 1_000_000, runtimeContext: 'Access mode: Realm only' })
    const second = await engine.prepare(request(history(3)), { capacity: 1_000_000, runtimeContext: 'Access mode: Full access' })
    expect(first.request.messages[0]).toEqual(SYSTEM)
    expect(first.request.messages.at(-1)).toMatchObject({ role: 'user', runtimeContext: true, content: expect.stringContaining('Access mode: Realm only') })
    expect(first.request.tools).toEqual(TOOLS)
    // Everything before the runtime context is a prefix of the next turn's request.
    expect(second.request.messages.slice(0, first.request.messages.length - 1)).toEqual(first.request.messages.slice(0, -1))
    expect(store.memory.tree(store.base)).toEqual([])
  })

  it('compacts a long conversation of a model with an unknown window at the assumed one, which it never shows', async () => {
    const store = memoryStore(), engine = new ContextEngine(store, summary())
    const messages = history(12, 30_000)
    expect(estimateTokens(request(messages))).toBeGreaterThan(compactionThreshold(ASSUMED_WINDOW))
    const result = await engine.prepare(request(messages), { capacity: null })
    expect(result.compaction).toMatchObject({ reason: 'threshold', outcome: 'completed' })
    expect(result.usage.capacity).toBeNull()
    expect(result.usage.inputTokens).toBeLessThan(compactionThreshold(ASSUMED_WINDOW))
  })

  it('does nothing below the threshold, with a known window or the assumed one', async () => {
    const store = memoryStore(), summarize = summary(), engine = new ContextEngine(store, summarize)
    const messages = history(6, 3000)
    const estimate = estimateTokens(request(messages))
    expect((await engine.prepare(request(messages), { capacity: Math.ceil(estimate / 0.79) })).compaction).toBeUndefined()
    expect((await engine.prepare(request(messages), { capacity: null })).usage.capacity).toBeNull()
    expect(summarize).not.toHaveBeenCalled()
    expect((await store.log('moss')).compaction.records).toEqual([])
  })

  it('trims older tool results first and stops there when that is enough', async () => {
    const store = memoryStore(), summarize = summary(), engine = new ContextEngine(store, summarize)
    const messages = history(4, 30_000)
    const capacity = Math.ceil(estimateTokens(request(messages)) / 0.85)
    const result = await engine.prepare(request(messages), { capacity })
    expect(summarize).not.toHaveBeenCalled()
    expect(result.compaction).toMatchObject({ reason: 'threshold', outcome: 'completed', trimmed: 2, summarized: 0 })
    expect(result.usage.inputTokens).toBeLessThan(compactionThreshold(capacity))
    const tools = result.request.messages.filter(message => message.role === 'tool')
    expect(tools.map(message => message.content.includes(TRIM_MARKER))).toEqual([true, true, false, false])
    // The history itself is unchanged: only the request is trimmed.
    expect(messages[2].content).not.toContain(TRIM_MARKER)
    const events = store.memory.text(store.file('moss', 'events.jsonl'))!.trim().split('\n').map(line => JSON.parse(line).compaction.stage)
    expect(events).toEqual(['start', 'trim', 'end'])
  })

  it('summarises the older history with the conversation prefix and the fixed template, keeping the recent tail verbatim', async () => {
    const store = memoryStore(), summarize = summary(), engine = new ContextEngine(store, summarize)
    const messages = history(12, 400)
    const capacity = Math.ceil(estimateTokens(request(messages)) / 0.9)
    const result = await engine.prepare(request(messages), { capacity, runtimeContext: 'Access mode: Realm only' })
    expect(summarize).toHaveBeenCalledOnce()
    const [sent] = vi.mocked(summarize).mock.calls[0]
    // Same system prompt and tools as the turn, the history up to the kept tail, the template as the last message.
    expect(sent.messages[0]).toEqual(SYSTEM)
    expect(sent.tools).toEqual(TOOLS)
    expect(sent.messages.at(-1)).toEqual({ role: 'user', content: COMPACTION_INSTRUCTION })
    expect(sent.messages.slice(1, -1)).toEqual(messages.slice(0, sent.messages.length - 2))
    expect(sent.messages.some(message => message.runtimeContext)).toBe(false)
    expect(sent).toMatchObject({ operation: 'assistant.compaction', maxTokens: summaryMaxTokens(capacity) })
    const kept = result.compaction!.keepFromId!
    expect(kept).toMatch(/^u\d+$/)
    const keptAt = messages.findIndex(message => message.id === kept)
    expect(result.request.messages[1]).toMatchObject({ role: 'user', content: expect.stringContaining(SUMMARY_OPEN_TAG) })
    expect(result.request.messages.slice(2, -1)).toEqual(messages.slice(keptAt))
    expect(estimateTokens({ messages: messages.slice(keptAt) })).toBeGreaterThanOrEqual(retainedTokens(capacity))
    expect(result.usage.inputTokens).toBeLessThan(compactionThreshold(capacity))
    expect(result.usage.estimated).toBe(true)
    expect(result.compaction).toMatchObject({ reason: 'threshold', outcome: 'completed', summarized: keptAt })
  })

  it('rebuilds the same request after a restart from events.jsonl alone', async () => {
    const files = memoryFiles(), engine = new ContextEngine(memoryStore(files), summary())
    const messages = history(12, 9000)
    const capacity = Math.ceil(estimateTokens(request(messages)) / 0.95)
    const before = await engine.prepare(request(messages), { capacity })
    expect(before.compaction?.outcome).toBe('completed')
    const restarted = new ContextEngine(memoryStore(files), vi.fn(async () => { throw new Error('not called') }))
    const after = await restarted.prepare(request([...messages]), { capacity: 10_000_000 })
    expect(after.request.messages).toEqual(before.request.messages)
    // The next turn appends after the same prefix.
    const next = await restarted.prepare(request([...messages, { id: 'u99', role: 'user', content: 'Count again' }]), { capacity: 10_000_000 })
    expect(next.request.messages.slice(0, before.request.messages.length)).toEqual(before.request.messages)
  })

  it('never summarises or trims what a pending plan approval or an open question depends on', async () => {
    const store = memoryStore(), summarize = summary(), engine = new ContextEngine(store, summarize)
    const messages = history(10, 9000)
    const capacity = Math.ceil(estimateTokens(request(messages)) / 0.95)
    await engine.prepare(request(messages), { capacity, protectFrom: 'a3' })
    const log = await store.log('moss')
    expect(log.compaction.summary?.keepFromId).toBe('u3')
    expect([...log.compaction.trimmed]).toEqual(['t0', 't1', 't2'])
    // Nothing older than the protected call can be compacted: no work, no events.
    const quiet = new ContextEngine(memoryStore(), summary())
    expect((await quiet.prepare(request(messages), { capacity, protectFrom: 'a0' })).outcome).toBe('nothing')
  })

  it('records a failed or empty summary as an error, keeps the conversation usable and does not try again before the next turn', async () => {
    for (const failure of [async () => { throw new Error('Provider unavailable') }, async () => ({ text: '  ' })] as Summarize[]) {
      const store = memoryStore(), summarize = vi.fn(failure), engine = new ContextEngine(store, summarize)
      const messages = history(12, 400)
      const capacity = Math.ceil(estimateTokens(request(messages)) / 0.9)
      const result = await engine.prepare(request(messages), { capacity })
      expect(result.outcome).toBe('failed')
      expect(result.request.messages.slice(1)).toEqual(messages)
      const log = await store.log('moss')
      expect(log.errors).toEqual([expect.objectContaining({ source: 'compaction', message: expect.any(String) })])
      expect(log.compaction.summary).toBeNull()
      expect(log.messages).toEqual([])
      await engine.prepare(request(messages), { capacity })
      expect(summarize).toHaveBeenCalledOnce()
      await engine.prepare(request([...messages, { id: 'u99', role: 'user', content: 'Next turn' }]), { capacity })
      expect(summarize).toHaveBeenCalledTimes(2)
    }
  })

  it('records a cancelled compaction and lets the cancellation through', async () => {
    const store = memoryStore(), controller = new AbortController()
    const engine = new ContextEngine(store, async () => { controller.abort(); throw new Error('Compaction cancelled') })
    const messages = history(12, 400)
    await expect(engine.prepare(request(messages), { capacity: Math.ceil(estimateTokens(request(messages)) / 0.9), signal: controller.signal })).rejects.toThrow('cancelled')
    expect((await store.log('moss')).compaction.records).toEqual([expect.objectContaining({ outcome: 'cancelled' })])
  })

  it('compacts on request below the threshold and with an unknown window, keeping the newest turns', async () => {
    const store = memoryStore(), summarize = summary(), engine = new ContextEngine(store, summarize)
    const result = await engine.prepare(request(history(5)), { capacity: null, reason: 'manual' })
    expect(summarize).toHaveBeenCalledOnce()
    expect(result.compaction).toMatchObject({ reason: 'manual', outcome: 'completed', keepFromId: 'u3' })
    // A second request has nothing older than the kept turns left.
    expect((await engine.prepare(request(history(5)), { capacity: null, reason: 'manual' })).outcome).toBe('nothing')
    // A later summary merges the earlier one: it is sent as the first message of the summarised span.
    await engine.prepare(request(history(8)), { capacity: null, reason: 'manual' })
    expect(vi.mocked(summarize).mock.calls[1][0].messages[1].content).toContain(SUMMARY_OPEN_TAG)
  })

  it('puts the runtime context after the history only, never into what it stores', async () => {
    const store = memoryStore(), engine = new ContextEngine(store, summary())
    const prepared = await engine.prepare(request(history(1)), { capacity: 1_000_000, runtimeContext: 'Roots: []' })
    expect(prepared.request.messages.filter(message => message.runtimeContext)).toEqual([runtimeContextMessage('Roots: []')])
    // A request that already carries one (a later step) gets one, not two.
    expect((await engine.prepare(prepared.request, { capacity: 1_000_000, runtimeContext: 'Roots: []' })).request.messages.filter(message => message.runtimeContext)).toHaveLength(1)
  })
})
