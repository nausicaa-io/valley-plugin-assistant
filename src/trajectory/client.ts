import { api, React } from '../runtime'
import { compareRecords } from './records'
import { TRAJECTORY_CHANGED_EVENT, type ConversationStatistics, type TrajectoryDetail, type TrajectoryPage, type TrajectoryRecord } from './types'

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)

/** Inserts or replaces live records; derived rows stay first and recorded rows keep log order. */
export function applyTrajectoryUpdates(records: readonly TrajectoryRecord[], updates: readonly TrajectoryRecord[]): TrajectoryRecord[] {
  if (!updates.length) return records as TrajectoryRecord[]
  const byId = new Map(records.map((record, index) => [record.id, index]))
  const next = [...records]
  let appended = false
  for (const update of updates) {
    const index = byId.get(update.id)
    if (index !== undefined) { next[index] = update; continue }
    byId.set(update.id, next.length)
    next.push(update)
    appended = true
  }
  if (!appended) return next
  const split = next.findIndex(record => !record.derived)
  if (split < 0) return next
  return [...next.slice(0, split), ...next.slice(split).sort(compareRecords)]
}

/** The conversation's complete trajectory, loaded in windows and kept current while a turn runs. */
export function useTrajectory(conversationId: string | undefined): { records: TrajectoryRecord[]; loading: boolean; error: string } {
  const [state, setState] = React.useState<{ conversationId?: string; records: TrajectoryRecord[]; loading: boolean; error: string }>({ conversationId, records: [], loading: Boolean(conversationId), error: '' })
  React.useEffect(() => {
    let current = true, loading = true
    const buffered: TrajectoryRecord[] = []
    let records: TrajectoryRecord[] = []
    setState({ conversationId, records: [], loading: Boolean(conversationId), error: '' })
    if (!conversationId) return
    const off = api.backend.on(TRAJECTORY_CHANGED_EVENT, value => {
      const message = value as { conversationId?: string; record?: TrajectoryRecord }
      if (!current || message?.conversationId !== conversationId || !message.record) return
      if (loading) { buffered.push(message.record); return }
      records = applyTrajectoryUpdates(records, [message.record])
      setState({ conversationId, records, loading: false, error: '' })
    })
    void (async () => {
      try {
        const loaded: TrajectoryRecord[] = []
        for (let offset: number | undefined = 0; offset !== undefined && current;) {
          const page: TrajectoryPage = await api.backend.call<TrajectoryPage>('trajectory.read', { conversationId, offset })
          loaded.push(...page.records)
          offset = page.nextOffset
        }
        if (!current) return
        loading = false
        records = applyTrajectoryUpdates(loaded, buffered.splice(0))
        setState({ conversationId, records, loading: false, error: '' })
      } catch (error) {
        if (!current) return
        loading = false
        setState({ conversationId, records: [], loading: false, error: errorText(error) })
      }
    })()
    return () => { current = false; off() }
  }, [conversationId])
  return state.conversationId === conversationId ? state : { records: [], loading: Boolean(conversationId), error: '' }
}

/** Statistics of a conversation, re-read at most every `throttleMs` while its trajectory changes. */
export function useConversationStats(conversationId: string | undefined, throttleMs = 1500): ConversationStatistics | undefined {
  const [state, setState] = React.useState<{ conversationId?: string; stats?: ConversationStatistics }>({ conversationId })
  React.useEffect(() => {
    let current = true, timer: ReturnType<typeof setTimeout> | undefined, last = 0, inFlight = false, again = false
    setState({ conversationId })
    if (!conversationId) return
    const read = async () => {
      if (inFlight) { again = true; return }
      inFlight = true; last = Date.now()
      try {
        const stats = await api.backend.call<ConversationStatistics>('trajectory.stats', { conversationId })
        if (current) setState({ conversationId, stats })
      } catch { /* the line keeps its last reading */ }
      finally { inFlight = false; if (again && current) { again = false; schedule() } }
    }
    const schedule = () => {
      if (timer !== undefined) return
      timer = setTimeout(() => { timer = undefined; void read() }, Math.max(0, throttleMs - (Date.now() - last)))
    }
    const off = api.backend.on(TRAJECTORY_CHANGED_EVENT, value => {
      if (current && (value as { conversationId?: string } | null)?.conversationId === conversationId) schedule()
    })
    void read()
    return () => { current = false; off(); clearTimeout(timer) }
  }, [conversationId, throttleMs])
  return state.conversationId === conversationId ? state.stats : undefined
}

export function useTimeFormat(): { dateFormat: string; timeFormat: '24h' | '12h' } {
  const dateFormat = React.useSyncExternalStore(api.subscribe, () => api.getState().dateFormat)
  const timeFormat = React.useSyncExternalStore(api.subscribe, () => api.getState().timeFormat)
  return { dateFormat, timeFormat }
}

export function loadTrajectoryDetail(conversationId: string, id: string): Promise<TrajectoryDetail | null> {
  return api.backend.call<TrajectoryDetail | null>('trajectory.detail', { conversationId, id })
}
