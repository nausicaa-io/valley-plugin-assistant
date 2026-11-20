import { api, React } from '../runtime'
import type { TrajectoryRecord } from './types'

export type InspectorTab = 'summary' | 'payload' | 'result' | 'schema' | 'output' | 'text' | 'options' | 'usage' | 'timing'

export interface TrajectorySelection {
  conversationId?: string
  recordId?: string
  tab: InspectorTab
  /** Changes on every explicit selection, so a list can scroll to it even when the id repeats. */
  revision: number
}

export interface TrajectorySelectionStore {
  get(): TrajectorySelection
  subscribe(listener: () => void): () => void
  select(conversationId: string, recordId: string, tabs?: readonly InspectorTab[]): void
  setTab(tab: InspectorTab): void
  clear(): void
}

const STORE_KEY = 'assistant.trajectory.selection'

export function createSelectionStore(): TrajectorySelectionStore {
  let state: TrajectorySelection = { tab: 'summary', revision: 0 }
  const listeners = new Set<() => void>()
  // The most recently opened tabs, latest last; a new selection reopens the latest one its kind has.
  const history: InspectorTab[] = ['summary']
  const publish = (next: TrajectorySelection) => { state = next; for (const listener of [...listeners]) listener() }
  return {
    get: () => state,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    select: (conversationId, recordId, tabs) => {
      const tab = tabs ? [...history].reverse().find(value => tabs.includes(value)) ?? tabs[0] ?? 'summary' : state.tab
      publish({ conversationId, recordId, tab, revision: state.revision + 1 })
    },
    setTab: tab => {
      const at = history.indexOf(tab)
      if (at >= 0) history.splice(at, 1)
      history.push(tab)
      if (state.tab !== tab) publish({ ...state, tab })
    },
    clear: () => { if (state.recordId !== undefined || state.conversationId !== undefined) publish({ tab: state.tab, revision: state.revision + 1 }) }
  }
}

/** The selection shared by the main Trajectory view and the right-sidebar step tab, kept in the plugin's session runtime. */
export function selectionStore(): TrajectorySelectionStore {
  const holder = api.runtime.getOrCreate<{ current: TrajectorySelectionStore | null }>(STORE_KEY, () => ({ current: null }))
  holder.current ??= createSelectionStore()
  return holder.current
}

export function useTrajectorySelection(): TrajectorySelection {
  const store = selectionStore()
  return React.useSyncExternalStore(store.subscribe, store.get)
}

/** Tabs of the step details, per record kind. Schema exists only once the call's definition was recorded. */
export function inspectorTabs(record: TrajectoryRecord): InspectorTab[] {
  if (record.kind === 'tool') return ['summary', 'payload', 'result', ...(record.schemaId ? ['schema' as const] : []), 'timing']
  if (record.kind === 'model') return ['summary', 'output', ...(record.options ? ['options' as const] : []), 'usage', 'timing']
  return ['summary', 'text']
}

/** 1-based model request number inside the turn: a model record's own, a tool call's requesting model's. */
export function stepNumber(records: readonly TrajectoryRecord[], record: TrajectoryRecord): number | undefined {
  const model = record.kind === 'model' ? record : record.kind === 'tool' ? parentModel(records, record) : undefined
  if (!model) return undefined
  let step = 0
  for (const value of records) {
    if (value.turnId !== model.turnId || value.kind !== 'model') continue
    step++
    if (value.id === model.id) return step
  }
  return undefined
}

/** The model record that requested a tool call: its recorded link, else the closest model record before it in the turn. */
export function parentModel(records: readonly TrajectoryRecord[], record: TrajectoryRecord): TrajectoryRecord | undefined {
  if (record.kind !== 'tool') return undefined
  if (record.modelRecordId) {
    const linked = records.find(value => value.id === record.modelRecordId)
    if (linked) return linked
  }
  if (record.callId) {
    const caller = records.find(value => value.kind === 'model' && value.turnId === record.turnId && value.callIds?.includes(record.callId!))
    if (caller) return caller
  }
  const at = records.indexOf(record)
  for (let index = at - 1; index >= 0; index--) {
    const value = records[index]
    if (value.turnId !== record.turnId) break
    if (value.kind === 'model') return value
  }
  return undefined
}

/** The user message that opened the record's turn. */
export function turnOpener(records: readonly TrajectoryRecord[], record: TrajectoryRecord): TrajectoryRecord | undefined {
  if (record.kind === 'user') return undefined
  return records.find(value => value.turnId === record.turnId && value.kind === 'user')
}

/** One step up: a tool call to its model step, a model step or context to the user message of its turn. */
export function parentOf(records: readonly TrajectoryRecord[], record: TrajectoryRecord): TrajectoryRecord | undefined {
  return record.kind === 'tool' ? parentModel(records, record) ?? turnOpener(records, record) : turnOpener(records, record)
}

/** One step down: a model step's tool calls in log order, a user message's model steps. */
export function childrenOf(records: readonly TrajectoryRecord[], record: TrajectoryRecord): TrajectoryRecord[] {
  if (record.kind === 'model') return records.filter(value => value.kind === 'tool' && value.turnId === record.turnId && parentModel(records, value) === record)
  if (record.kind === 'user') return records.filter(value => value.kind === 'model' && value.turnId === record.turnId)
  return []
}

/** The record `offset` places away in `ids` (the visible order), or undefined at either end. */
export function neighbor(ids: readonly string[], id: string | undefined, offset: number): string | undefined {
  if (!ids.length) return undefined
  if (id === undefined) return offset > 0 ? ids[0] : ids[ids.length - 1]
  const at = ids.indexOf(id)
  if (at < 0) return offset > 0 ? ids[0] : ids[ids.length - 1]
  return ids[at + offset]
}
