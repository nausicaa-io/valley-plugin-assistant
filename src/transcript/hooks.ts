import { api, React } from '../runtime'
import type { TrajectoryPage, TrajectoryRecord } from '../trajectory/types'
import { inspectorTabs, selectionStore } from '../trajectory/selection'
import type { CompactionMarker } from './model'

/** Every second while `running` and the document is visible; the timer lives in the element's own window. */
export function useNow(element: React.RefObject<HTMLElement | null>, running: boolean): number {
  const [now, setNow] = React.useState(Date.now)
  React.useEffect(() => {
    const owner = element.current?.ownerDocument, view = owner?.defaultView
    if (!running || !owner || !view) return
    let timer: number | undefined
    const update = () => setNow(Date.now())
    const sync = () => {
      view.clearInterval(timer)
      timer = undefined
      if (owner.visibilityState !== 'hidden') { update(); timer = view.setInterval(update, 1000) }
    }
    sync()
    owner.addEventListener('visibilitychange', sync)
    return () => { view.clearInterval(timer); owner.removeEventListener('visibilitychange', sync) }
  }, [element, running])
  return now
}

/** A live title changes at most every `ms` (150 by default), so a fast run of tools does not flicker its group title. */
export function useHeld<T>(value: T, ms = 150): T {
  const [held, setHeld] = React.useState(value)
  const since = React.useRef(Date.now())
  React.useEffect(() => {
    if (Object.is(value, held)) return
    const wait = ms - (Date.now() - since.current)
    if (wait <= 0) { since.current = Date.now(); setHeld(value); return }
    const timer = setTimeout(() => { since.current = Date.now(); setHeld(value) }, wait)
    return () => clearTimeout(timer)
  }, [value, held, ms])
  return held
}

/** The conversation's compactions for the marker rows, re-read when the backend reports one. */
export function useCompactions(conversationId: string | undefined): CompactionMarker[] {
  const [state, setState] = React.useState<{ id?: string; records: CompactionMarker[] }>({ records: [] })
  React.useEffect(() => {
    let current = true
    setState({ id: conversationId, records: [] })
    if (!conversationId) return
    const read = () => { void api.backend.call<CompactionMarker[]>('session.compactions', { conversationId }).then(records => { if (current) setState({ id: conversationId, records: Array.isArray(records) ? records : [] }) }).catch(() => {}) }
    const off = api.backend.on('compaction', value => { if ((value as { conversationId?: string } | null)?.conversationId === conversationId) read() })
    read()
    return () => { current = false; off() }
  }, [conversationId])
  return state.id === conversationId ? state.records : []
}

/** The trajectory record of one tool call, read page by page until it is found. */
export async function findToolRecord(conversationId: string, runId: string | undefined, callId: string): Promise<TrajectoryRecord | undefined> {
  for (let offset: number | undefined = 0; offset !== undefined;) {
    const page: TrajectoryPage = await api.backend.call<TrajectoryPage>('trajectory.read', { conversationId, offset })
    const found = page.records.find(record => record.kind === 'tool' && record.callId === callId && (!runId || record.turnId === runId))
    if (found) return found
    offset = page.nextOffset
  }
  return undefined
}

/** Selects a tool call's step in the shared trajectory selection (the Step tab follows it); false when it was never recorded. */
export async function selectToolStep(conversationId: string, runId: string | undefined, callId: string): Promise<boolean> {
  const record = await findToolRecord(conversationId, runId, callId)
  if (!record) return false
  selectionStore().select(conversationId, record.id, inspectorTabs(record))
  return true
}
