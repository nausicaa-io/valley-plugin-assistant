import { api, React } from '../runtime'
import { uiText } from '../localization'
import { Clock, Info, Search, Sparkle, Tool, User } from '../icons'
import { useTrajectory } from './client'
import { inspectorTabs, neighbor, selectionStore, useTrajectorySelection } from './selection'
import { minimumWindow, panWindow, projectTimeline, revealWindow, turnNumbers, zoomWindow, type TimelineMode, type TimelineModel, type TimelineWindow } from './timeline'
import type { TrajectoryKind, TrajectoryRecord } from './types'

type Row = { type: 'turn'; key: string; turn: number } | { type: 'record'; key: string; record: TrajectoryRecord }

const RECORD_HEIGHT = 28
const TURN_HEIGHT = 28
const WINDOW_FROM = 120
const OVERSCAN = 1200
const MARK_STEP = 200
const MAX_MARKS = 1500

function matches(record: TrajectoryRecord, query: string): boolean {
  if (!query) return true
  return [record.text, record.toolName, record.argumentsPreview, record.resultPreview, record.model].some(value => value?.toLocaleLowerCase().includes(query))
}

function scrollParent(element: HTMLElement): HTMLElement | null {
  for (let current = element.parentElement; current; current = current.parentElement) {
    const view = current.ownerDocument.defaultView
    if (view && /(auto|scroll)/.test(view.getComputedStyle(current).overflowY)) return current
  }
  return null
}

/** Renders only the rows near the viewport of the nearest scrolling ancestor once the list is long. */
function useWindow(rows: readonly Row[]) {
  const listRef = React.useRef<HTMLDivElement>(null)
  const [viewport, setViewport] = React.useState({ top: 0, height: 800 })
  const enabled = rows.length > WINDOW_FROM
  const offsets = React.useMemo(() => {
    const starts: number[] = []
    let total = 0
    for (const row of rows) { starts.push(total); total += row.type === 'turn' ? TURN_HEIGHT : RECORD_HEIGHT }
    return { starts, total }
  }, [rows])
  const step = Math.max(MARK_STEP, Math.ceil(offsets.total / MAX_MARKS))
  const marks = React.useMemo(() => {
    const list: number[] = []
    if (enabled) for (let top = 0; top < offsets.total; top += step) list.push(top)
    return list
  }, [enabled, offsets.total, step])
  React.useEffect(() => {
    const list = listRef.current
    if (!enabled || !list) return
    const parent = scrollParent(list), view = list.ownerDocument.defaultView
    if (!view) return
    // A host scroll panel moves this whole document instead of scrolling inside it, so no scroll event arrives here:
    // marks along the list report which part the panel shows.
    if (!parent && view.IntersectionObserver) {
      const shown = new Set<number>()
      const observer = new view.IntersectionObserver(entries => {
        for (const entry of entries) {
          const top = Number((entry.target as HTMLElement).dataset.top)
          if (entry.isIntersecting) shown.add(top); else shown.delete(top)
        }
        if (!shown.size) return
        const first = Math.min(...shown), last = Math.max(...shown)
        const top = Math.max(0, first - step), height = last - top + step
        setViewport(previous => previous.top === top && previous.height === height ? previous : { top, height })
      })
      list.querySelectorAll<HTMLElement>('.assistant-trajectory-mark').forEach(mark => observer.observe(mark))
      return () => observer.disconnect()
    }
    let frame: number | undefined
    const read = () => {
      frame = undefined
      const box = list.getBoundingClientRect()
      const top = parent ? parent.getBoundingClientRect().top - box.top : -box.top
      const height = parent ? parent.clientHeight : view.innerHeight
      setViewport(previous => previous.top === top && previous.height === height ? previous : { top, height: height || 800 })
    }
    const schedule = () => { if (frame === undefined) frame = view.requestAnimationFrame(read) }
    read()
    const target: HTMLElement | Window = parent ?? view
    target.addEventListener('scroll', schedule, { passive: true })
    view.addEventListener('resize', schedule)
    return () => { target.removeEventListener('scroll', schedule); view.removeEventListener('resize', schedule); if (frame !== undefined) view.cancelAnimationFrame(frame) }
  }, [enabled, marks, step])
  let start = 0, end = rows.length
  if (enabled) {
    const lower = viewport.top - OVERSCAN, upper = viewport.top + viewport.height + OVERSCAN
    while (start < rows.length && (offsets.starts[start + 1] ?? offsets.total) < lower) start++
    end = start
    while (end < rows.length && offsets.starts[end] <= upper) end++
  }
  const scrollTo = React.useCallback((index: number) => {
    const list = listRef.current
    if (!list) return
    const parent = scrollParent(list), scroller = parent ?? list.ownerDocument.scrollingElement
    const listTop = list.getBoundingClientRect().top - (parent?.getBoundingClientRect().top ?? 0)
    if (scroller) scroller.scrollTop += offsets.starts[index] + listTop - 48
  }, [offsets])
  return { listRef, marks, start, end, before: enabled ? offsets.starts[start] ?? 0 : 0, after: enabled ? offsets.total - (offsets.starts[end] ?? offsets.total) : 0, scrollTo }
}

function KindIcon({ kind }: { kind: TrajectoryKind }): React.ReactElement {
  const Glyph = kind === 'tool' ? Tool : kind === 'model' ? Sparkle : kind === 'context' ? Info : User
  return <span className="assistant-trajectory-icon" data-kind={kind} aria-hidden="true"><Glyph /></span>
}

function Preview({ record }: { record: TrajectoryRecord }): React.ReactElement {
  if (record.kind === 'tool') return <span className="assistant-trajectory-preview">
    <span className="assistant-trajectory-tool-name">{record.toolName ?? record.text}</span>
    {record.argumentsPreview && <span className="assistant-trajectory-tool-args">{record.argumentsPreview}</span>}
    <span className="assistant-trajectory-arrow" aria-hidden="true">→</span>
    <span className="assistant-trajectory-tool-result">{record.state === 'running' ? uiText('assistant.trajectory.running') : record.resultPreview ?? uiText(`assistant.trajectory.state.${record.state}`)}</span>
  </span>
  if (record.kind === 'context') return <span className="assistant-trajectory-preview"><span className="assistant-trajectory-muted">{uiText(`assistant.trajectory.source.${record.source ?? 'instructions'}`)}</span><span className="assistant-trajectory-text">{record.text}</span></span>
  if (record.kind === 'user') return <span className="assistant-trajectory-preview">{record.attachments ? <span className="assistant-trajectory-muted">{uiText('assistant.trajectory.attachments', { count: record.attachments })}</span> : null}<span className="assistant-trajectory-text">{record.text}</span></span>
  const fallback = record.state === 'running' ? 'assistant.trajectory.running' : record.state !== 'completed' ? `assistant.trajectory.state.${record.state}` : record.callIds?.length ? 'assistant.trajectory.toolCallOnly' : 'assistant.trajectory.emptyReply'
  return <span className="assistant-trajectory-preview">{record.text ? <span className="assistant-trajectory-text">{record.text}</span> : <span className="assistant-trajectory-muted">{uiText(fallback)}</span>}</span>
}

function Strip({ timeline, mode, records, selectedId, onSelect }: { timeline: TimelineModel | null; mode: TimelineMode; records: readonly TrajectoryRecord[]; selectedId?: string; onSelect(id: string): void }): React.ReactElement {
  const base = React.useId().replace(/:/g, '')
  const [active, setActive] = React.useState(-1)
  const [zoom, setZoom] = React.useState<TimelineWindow | null>(null)
  const trackRef = React.useRef<HTMLDivElement>(null)
  const spans = timeline?.spans ?? []
  const full = timeline ? { start: timeline.start, end: timeline.end } : null
  const minimum = full ? minimumWindow(full, mode) : 1
  // A zoom that no longer fits a changed timeline is clamped to it.
  const view = full && zoom ? (zoom.end - zoom.start >= full.end - full.start ? null : panWindow(zoom, full, 0)) : null
  const shown = view ?? full ?? { start: 0, end: 1 }
  const width = Math.max(1e-9, shown.end - shown.start)
  const position = (value: number) => `${((value - shown.start) / width) * 100}%`
  const current = active >= 0 && active < spans.length ? active : -1
  const latest = React.useRef({ full, view, minimum })
  latest.current = { full, view, minimum }
  React.useEffect(() => {
    const track = trackRef.current
    if (!track) return
    const onWheel = (event: WheelEvent) => {
      const { full, view, minimum } = latest.current
      if (!full) return
      const rect = track.getBoundingClientRect()
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1
      const deltaX = event.deltaX * scale, deltaY = event.deltaY * scale
      const current = view ?? full
      if (!event.ctrlKey && Math.abs(deltaX) > Math.abs(deltaY)) {
        if (!view) return
        const next = panWindow(view, full, (deltaX / Math.max(1, rect.width)) * (view.end - view.start))
        if (next.start === view.start) return
        event.preventDefault()
        setZoom(next)
        return
      }
      if (!deltaY || (deltaY > 0 && !view)) return
      event.preventDefault()
      if (deltaY < 0 && current.end - current.start <= minimum) return
      setZoom(zoomWindow(current, full, (event.clientX - rect.left) / Math.max(1, rect.width), Math.exp(deltaY * (event.ctrlKey ? 0.01 : 0.0015)), minimum))
    }
    track.addEventListener('wheel', onWheel, { passive: false })
    return () => track.removeEventListener('wheel', onWheel)
  }, [])
  React.useEffect(() => {
    const span = spans[current]
    if (span && full) setZoom(previous => previous && revealWindow(previous, full, span))
  }, [current])
  // The keyboard cursor follows the selection, so only the selected tick is outlined.
  React.useEffect(() => { setActive(selectedId ? spans.findIndex(value => value.id === selectedId) : -1) }, [selectedId])
  const zoomBy = (factor: number) => {
    if (!full) return
    const span = spans[current]
    const anchor = span ? (((span.start + span.end) / 2) - shown.start) / width : 0.5
    setZoom(zoomWindow(shown, full, anchor, factor, minimum))
  }
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === '+' || event.key === '=') { event.preventDefault(); zoomBy(0.5); return }
    if (event.key === '-' || event.key === '_') { event.preventDefault(); zoomBy(2); return }
    if (event.key === '0') { event.preventDefault(); setZoom(null); return }
    if (!spans.length) return
    const move = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0
    if (move) { event.preventDefault(); setActive(Math.min(spans.length - 1, Math.max(0, (current < 0 ? (move > 0 ? -1 : spans.length) : current) + move))) }
    else if (event.key === 'Home') { event.preventDefault(); setActive(0) }
    else if (event.key === 'End') { event.preventDefault(); setActive(spans.length - 1) }
    else if ((event.key === 'Enter' || event.key === ' ') && current >= 0) { event.preventDefault(); onSelect(spans[current].id) }
  }
  return <div className="assistant-trajectory-strip">
    <div className="assistant-trajectory-lanes" aria-hidden="true">
      <span>{uiText('assistant.trajectory.lane.input')}</span><span>{uiText('assistant.trajectory.lane.model')}</span><span>{uiText('assistant.trajectory.lane.tools')}</span>
    </div>
    <div className="assistant-trajectory-track" ref={trackRef} role="listbox" tabIndex={0} aria-label={uiText('assistant.trajectory.overview')} aria-activedescendant={current >= 0 ? `${base}-${current}` : undefined} data-zoomed={view ? '' : undefined} onKeyDown={onKeyDown}>
      {!timeline && <span className="assistant-trajectory-track-empty">{uiText(records.length ? 'assistant.trajectory.noTiming' : 'assistant.trajectory.empty')}</span>}
      {timeline?.turnBoundaries.map(boundary => <span key={`turn-${boundary.turn}`} className="assistant-trajectory-boundary" style={{ left: position(boundary.at) }} />)}
      {spans.map((span, index) => {
        const record = records[span.index]
        return <span
          key={span.id}
          id={`${base}-${index}`}
          role="option"
          aria-selected={index === current}
          aria-label={`${uiText(`assistant.trajectory.kind.${span.kind}`)} ${record?.toolName ?? record?.text ?? ''}`}
          title={`${uiText(`assistant.trajectory.kind.${span.kind}`)} · ${record?.toolName ?? record?.text ?? ''}`}
          className="assistant-trajectory-tick"
          data-lane={span.lane}
          data-kind={span.kind}
          data-failed={span.failed || undefined}
          data-active={index === current || undefined}
          data-selected={span.id === selectedId || undefined}
          style={{ left: position(span.start), width: `${((span.end - span.start) / width) * 100}%` }}
          onMouseDown={event => event.preventDefault()}
          onClick={() => { setActive(index); onSelect(span.id) }}
        />
      })}
    </div>
  </div>
}

export function TrajectoryView({ conversationId, onReveal }: { conversationId: string; onReveal?(): void }): React.ReactElement {
  const { records, loading, error } = useTrajectory(conversationId)
  const store = selectionStore()
  const selection = useTrajectorySelection()
  const selectedId = selection.conversationId === conversationId ? selection.recordId : undefined
  const [duration, setDuration] = React.useState(false)
  const [showTurns, setShowTurns] = React.useState(true)
  const [showCalls, setShowCalls] = React.useState(true)
  const [query, setQuery] = React.useState('')
  const [focusRequest, setFocusRequest] = React.useState<{ id: string; focus: boolean } | null>(null)
  const scrolledFor = React.useRef<string | null>(null)
  const ownRevision = React.useRef(-1)
  React.useEffect(() => { setQuery('') }, [conversationId])
  const numbers = React.useMemo(() => turnNumbers(records), [records])
  const needle = query.trim().toLocaleLowerCase()
  const rows = React.useMemo(() => {
    const list: Row[] = []
    let turn: string | undefined
    for (const record of records) {
      if ((!showCalls && record.kind === 'tool') || !matches(record, needle)) continue
      if (showTurns && record.turnId !== turn) list.push({ type: 'turn', key: `turn:${record.turnId}`, turn: numbers.get(record.turnId)! })
      turn = record.turnId
      list.push({ type: 'record', key: record.id, record })
    }
    return list
  }, [records, showCalls, showTurns, needle, numbers])
  const visibleIds = React.useMemo(() => rows.flatMap(row => row.type === 'record' ? [row.key] : []), [rows])
  const timed = React.useMemo(() => projectTimeline(records, 'duration') !== null, [records])
  const mode = duration && timed ? 'duration' : 'sequence'
  const timeline = React.useMemo(() => projectTimeline(records, mode), [records, mode])
  const windowed = useWindow(rows)
  const reveal = React.useCallback((id: string, focus: boolean) => {
    const record = records.find(value => value.id === id)
    if (!record) return
    if (record.kind === 'tool' && !showCalls) setShowCalls(true)
    if (!matches(record, needle)) setQuery('')
    setFocusRequest({ id, focus })
  }, [records, showCalls, needle])
  const select = React.useCallback((id: string, options: { focus: boolean; reveal: boolean }) => {
    const record = records.find(value => value.id === id)
    if (!record) return
    store.select(conversationId, id, inspectorTabs(record))
    ownRevision.current = store.get().revision
    reveal(id, options.focus)
    if (options.reveal) { try { onReveal?.() } catch { /* The step tab stays selected; the user can open the sidebar. */ } }
  }, [records, conversationId, store, reveal, onReveal])
  // A selection made in the step tab (a hierarchy link) scrolls the list to it without taking focus from the sidebar.
  React.useEffect(() => {
    if (!selectedId || selection.revision === ownRevision.current) return
    ownRevision.current = selection.revision
    reveal(selectedId, false)
  }, [selection.revision, selectedId, reveal])
  React.useEffect(() => {
    if (!focusRequest) return
    const index = rows.findIndex(row => row.key === focusRequest.id)
    if (index < 0) return
    if (scrolledFor.current !== focusRequest.id) { scrolledFor.current = focusRequest.id; windowed.scrollTo(index) }
    const element = [...(windowed.listRef.current?.querySelectorAll<HTMLElement>('.assistant-trajectory-row') ?? [])].find(value => value.dataset.recordId === focusRequest.id)
    if (!element) return
    if (focusRequest.focus) element.focus()
    else element.scrollIntoView?.({ block: 'nearest' })
    scrolledFor.current = null
    setFocusRequest(null)
  }, [focusRequest, rows, windowed.start, windowed.end])
  const onRowKeyDown = (event: React.KeyboardEvent<HTMLDivElement>, id: string) => {
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(id, { focus: true, reveal: true }); return }
    if (event.key === 'Escape') { if (selectedId) { event.preventDefault(); store.clear() } return }
    const target = event.key === 'ArrowDown' ? neighbor(visibleIds, selectedId ?? id, 1) : event.key === 'ArrowUp' ? neighbor(visibleIds, selectedId ?? id, -1) : event.key === 'Home' ? visibleIds[0] : event.key === 'End' ? visibleIds[visibleIds.length - 1] : undefined
    if (!target) return
    event.preventDefault()
    select(target, { focus: true, reveal: false })
  }
  const toolbarButton = (label: string, pressed: boolean, onClick: () => void, icon?: React.ReactNode, unavailable?: string) => <button type="button" className="assistant-trajectory-toggle" aria-pressed={pressed} aria-disabled={unavailable ? true : undefined} title={unavailable} onClick={unavailable ? undefined : onClick}>{icon}<span>{uiText(label)}</span></button>
  const message = error || (loading ? uiText('assistant.trajectory.loading') : !records.length ? uiText('assistant.trajectory.empty') : !rows.length ? uiText('assistant.trajectory.noMatches') : '')
  const focusable = selectedId && visibleIds.includes(selectedId) ? selectedId : visibleIds[0]
  return <div className="assistant-trajectory">
    <div className="assistant-trajectory-toolbar" role="toolbar" aria-label={uiText('assistant.trajectory.toolbar')}>
      {toolbarButton('assistant.trajectory.duration', mode === 'duration', () => setDuration(value => !value), <Clock className="assistant-trajectory-toggle-icon" />, timed ? undefined : uiText('assistant.trajectory.noTiming'))}
      {toolbarButton('assistant.trajectory.turns', showTurns, () => setShowTurns(value => !value))}
      {toolbarButton('assistant.trajectory.calls', showCalls, () => setShowCalls(value => !value))}
      <div className="assistant-trajectory-search search-field-row">
        <div className="search-field">
          <Search className="search-field-icon" />
          <input className="search-field-input" type="search" placeholder={uiText('assistant.trajectory.search')} aria-label={uiText('assistant.trajectory.search')} value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') setQuery('') }} />
        </div>
      </div>
    </div>
    <Strip key={mode} timeline={timeline} mode={mode} records={records} selectedId={selectedId} onSelect={id => select(id, { focus: true, reveal: true })} />
    <div className="assistant-trajectory-body" data-plugin-widget-layout="fill">
      <api.ui.ScrollPanel fill>
        {message
          ? <p className="assistant-trajectory-empty" data-tone={error ? 'error' : undefined}>{message}</p>
          : <div className="assistant-trajectory-list" role="listbox" aria-label={uiText('assistant.trajectory.steps')} ref={windowed.listRef} style={{ paddingTop: windowed.before, paddingBottom: windowed.after }}>
            {windowed.marks.map(top => <span key={`mark:${top}`} className="assistant-trajectory-mark" data-top={top} style={{ top }} aria-hidden="true" />)}
            {rows.slice(windowed.start, windowed.end).map(row => {
              if (row.type === 'turn') return <div key={row.key} className="assistant-trajectory-turn" role="presentation"><span>{uiText('assistant.trajectory.turn', { count: row.turn })}</span></div>
              const record = row.record, selected = record.id === selectedId
              return <div key={row.key} className="assistant-trajectory-record" data-record-id={record.id} data-state={record.state} data-selected={selected || undefined} role="presentation">
                <div className="assistant-trajectory-row" role="option" data-record-id={record.id} aria-selected={selected} aria-label={`${uiText(`assistant.trajectory.kind.${record.kind}`)}: ${record.toolName ?? record.text}`} tabIndex={record.id === focusable ? 0 : -1} onClick={() => select(record.id, { focus: true, reveal: true })} onKeyDown={event => onRowKeyDown(event, record.id)}>
                  <span className="assistant-trajectory-dot" aria-hidden="true" />
                  <KindIcon kind={record.kind} />
                  <Preview record={record} />
                </div>
              </div>
            })}
          </div>}
      </api.ui.ScrollPanel>
    </div>
  </div>
}
