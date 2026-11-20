import { beforeEach, describe, expect, it } from 'vitest'
import { initRuntime } from '../src/runtime'
import { childrenOf, createSelectionStore, inspectorTabs, neighbor, parentOf, selectionStore, stepNumber } from '../src/trajectory/selection'
import type { TrajectoryRecord } from '../src/trajectory/types'
import { createMockValleyApi } from './mock'

const base = { conversationId: 'fern-chat', state: 'completed' as const }
const log: TrajectoryRecord[] = [
  { ...base, id: 'u1', turnId: 'run-a', turnStartedAt: 1000, position: 0, kind: 'user', text: 'Water the fern' },
  { ...base, id: 'c1', turnId: 'run-a', turnStartedAt: 1000, position: 1, kind: 'context', source: 'instructions', text: 'Keep replies short.' },
  { ...base, id: 'm1', turnId: 'run-a', turnStartedAt: 1000, position: 2, kind: 'model', text: '', callIds: ['k1', 'k2'], options: { tools: 2 }, schemaIds: ['s1', 's2'] },
  { ...base, id: 't1', turnId: 'run-a', turnStartedAt: 1000, position: 3, kind: 'tool', text: 'files_read', toolName: 'files_read', callId: 'k1', modelRecordId: 'm1', schemaId: 's1' },
  { ...base, id: 't2', turnId: 'run-a', turnStartedAt: 1000, position: 4, kind: 'tool', text: 'files_write', toolName: 'files_write', callId: 'k2' },
  { ...base, id: 'm2', turnId: 'run-a', turnStartedAt: 1000, position: 5, kind: 'model', text: 'Watered.' },
  { ...base, id: 'u2', turnId: 'run-b', turnStartedAt: 9000, position: 0, kind: 'user', text: 'And the moss?' },
  { ...base, id: 't3', turnId: 'run-b', turnStartedAt: 9000, position: 1, kind: 'tool', text: 'files_list', toolName: 'files_list', derived: true }
]
const byId = (id: string) => log.find(record => record.id === id)!

describe('trajectory selection helpers', () => {
  it('gives each kind the tabs of the reference inspector, with Schema only for recorded definitions', () => {
    expect(inspectorTabs(byId('t1'))).toEqual(['summary', 'payload', 'result', 'schema', 'timing'])
    expect(inspectorTabs(byId('t2'))).toEqual(['summary', 'payload', 'result', 'timing'])
    expect(inspectorTabs(byId('m1'))).toEqual(['summary', 'output', 'options', 'usage', 'timing'])
    expect(inspectorTabs(byId('m2'))).toEqual(['summary', 'output', 'usage', 'timing'])
    expect(inspectorTabs(byId('u1'))).toEqual(['summary', 'text'])
    expect(inspectorTabs(byId('c1'))).toEqual(['summary', 'text'])
  })

  it('numbers model steps per turn and gives tool calls their model step', () => {
    expect(stepNumber(log, byId('m1'))).toBe(1)
    expect(stepNumber(log, byId('m2'))).toBe(2)
    expect(stepNumber(log, byId('t1'))).toBe(1)
    expect(stepNumber(log, byId('t2'))).toBe(1)
    expect(stepNumber(log, byId('u1'))).toBeUndefined()
    expect(stepNumber(log, byId('t3'))).toBeUndefined()
  })

  it('navigates up and down the hierarchy through recorded links, call ids and log order', () => {
    expect(parentOf(log, byId('t1'))).toBe(byId('m1'))
    expect(parentOf(log, byId('t2'))).toBe(byId('m1'))
    expect(parentOf(log, byId('m2'))).toBe(byId('u1'))
    expect(parentOf(log, byId('c1'))).toBe(byId('u1'))
    expect(parentOf(log, byId('u1'))).toBeUndefined()
    expect(parentOf(log, byId('t3'))).toBe(byId('u2'))
    expect(childrenOf(log, byId('m1')).map(record => record.id)).toEqual(['t1', 't2'])
    expect(childrenOf(log, byId('u1')).map(record => record.id)).toEqual(['m1', 'm2'])
    expect(childrenOf(log, byId('t1'))).toEqual([])
  })

  it('moves to the next and previous visible step and stops at the ends', () => {
    const ids = ['u1', 'm1', 't1']
    expect(neighbor(ids, 'm1', 1)).toBe('t1')
    expect(neighbor(ids, 'm1', -1)).toBe('u1')
    expect(neighbor(ids, 't1', 1)).toBeUndefined()
    expect(neighbor(ids, undefined, 1)).toBe('u1')
    expect(neighbor(ids, 'hidden', -1)).toBe('t1')
    expect(neighbor([], 'u1', 1)).toBeUndefined()
  })
})

describe('trajectory selection store', () => {
  beforeEach(() => { initRuntime(createMockValleyApi().api) })

  it('publishes selections, reopens the latest tab the new kind has and clears', () => {
    const store = createSelectionStore()
    const seen: string[] = []
    const off = store.subscribe(() => seen.push(`${store.get().recordId ?? '-'}:${store.get().tab}`))
    store.select('fern-chat', 't1', inspectorTabs(byId('t1')))
    store.setTab('schema')
    store.select('fern-chat', 't2', inspectorTabs(byId('t2')))
    store.setTab('timing')
    store.select('fern-chat', 'm1', inspectorTabs(byId('m1')))
    store.select('fern-chat', 'u1', inspectorTabs(byId('u1')))
    const before = store.get().revision
    store.clear()
    off()
    store.select('fern-chat', 't1', inspectorTabs(byId('t1')))
    expect(seen).toEqual(['t1:summary', 't1:schema', 't2:summary', 't2:timing', 'm1:timing', 'u1:summary', '-:summary'])
    expect(store.get().revision).toBe(before + 2)
    expect(store.get().conversationId).toBe('fern-chat')
  })

  it('is one shared store per plugin session', () => {
    expect(selectionStore()).toBe(selectionStore())
  })
})
