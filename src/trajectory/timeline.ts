import type { TrajectoryKind, TrajectoryRecord } from './types'

export type TimelineMode = 'sequence' | 'duration'
export type TimelineLane = 0 | 1 | 2

export interface TimelineSpan {
  id: string
  /** Index of the record in the projected list. */
  index: number
  lane: TimelineLane
  kind: TrajectoryKind
  failed: boolean
  start: number
  end: number
}

export interface TimelineModel {
  start: number
  end: number
  spans: TimelineSpan[]
  turnBoundaries: Array<{ turn: number; at: number }>
}

/** Lane 0 is input and context, lane 1 the model, lane 2 tools. */
export function laneOf(kind: TrajectoryKind): TimelineLane {
  return kind === 'tool' ? 2 : kind === 'model' ? 1 : 0
}

/** 1-based turn number of every turn id, in log order. */
export function turnNumbers(records: readonly TrajectoryRecord[]): Map<string, number> {
  const numbers = new Map<string, number>()
  for (const record of records) if (!numbers.has(record.turnId)) numbers.set(record.turnId, numbers.size + 1)
  return numbers
}

const finite = (value: number | undefined): value is number => typeof value === 'number' && Number.isFinite(value)

/**
 * Sequence mode gives every record one equal slot. Duration mode places records at their recorded start with their recorded
 * duration and removes idle gaps between operations; records without a recorded start and rows derived from old messages
 * are left out, and a log without any recorded duration has no duration view.
 */
export function projectTimeline(records: readonly TrajectoryRecord[], mode: TimelineMode = 'sequence'): TimelineModel | null {
  const numbers = turnNumbers(records)
  const span = (record: TrajectoryRecord, index: number, start: number, end: number): TimelineSpan => ({ id: record.id, index, lane: laneOf(record.kind), kind: record.kind, failed: record.state === 'failed', start, end })
  if (mode === 'sequence') {
    if (!records.length) return null
    const turnBoundaries: TimelineModel['turnBoundaries'] = []
    const spans = records.map((record, index) => {
      if (index === 0 || records[index - 1].turnId !== record.turnId) turnBoundaries.push({ turn: numbers.get(record.turnId)!, at: index })
      return span(record, index, index, index + 1)
    })
    return { start: 0, end: records.length, spans, turnBoundaries }
  }
  const timed = records.flatMap((record, index) => !record.derived && finite(record.startedAt) ? [{ record, index, start: record.startedAt, end: Math.max(record.startedAt, finite(record.completedAt) ? record.completedAt : record.startedAt) }] : [])
  if (!timed.some(item => item.end > item.start)) return null
  const removed = new Map<number, number>()
  let idle = 0, covered: number | undefined
  for (const item of [...timed].sort((a, b) => a.start - b.start || a.end - b.end)) {
    if (covered !== undefined && item.start > covered) idle += item.start - covered
    removed.set(item.index, idle)
    covered = covered === undefined ? item.end : Math.max(covered, item.end)
  }
  const spans = timed.map(item => span(item.record, item.index, item.start - removed.get(item.index)!, item.end - removed.get(item.index)!))
  const firsts = new Map<string, number>()
  for (const item of spans) {
    const turnId = records[item.index].turnId
    firsts.set(turnId, Math.min(firsts.get(turnId) ?? Infinity, item.start))
  }
  return {
    start: Math.min(...spans.map(item => item.start)),
    end: Math.max(...spans.map(item => item.end)),
    spans,
    turnBoundaries: [...firsts].map(([turnId, at]) => ({ turn: numbers.get(turnId)!, at })).sort((a, b) => a.at - b.at)
  }
}

/** The visible part of the overview, in timeline units; `null` elsewhere means everything fits. */
export interface TimelineWindow { start: number; end: number }

/** The narrowest window zooming may reach: eight steps in sequence mode, 20 ms of recorded time in duration mode. */
export function minimumWindow(model: TimelineWindow, mode: TimelineMode): number {
  return Math.min(model.end - model.start, mode === 'sequence' ? 8 : 20)
}

/**
 * Scales `current` by `factor` around the point at `anchor` (0–1 across the track), so the step under the pointer stays where it
 * is. Returns `null` once the window covers the whole timeline again.
 */
export function zoomWindow(current: TimelineWindow, full: TimelineWindow, anchor: number, factor: number, minimum: number): TimelineWindow | null {
  const total = full.end - full.start, span = current.end - current.start
  const at = Math.min(1, Math.max(0, anchor))
  const next = Math.min(total, Math.max(Math.min(minimum, total), span * factor))
  if (next >= total * 0.999) return null
  const point = current.start + at * span
  const start = Math.min(Math.max(point - at * next, full.start), full.end - next)
  return { start, end: start + next }
}

/** Moves `current` by `delta` timeline units without leaving the timeline. */
export function panWindow(current: TimelineWindow, full: TimelineWindow, delta: number): TimelineWindow {
  const span = current.end - current.start
  const start = Math.min(Math.max(current.start + delta, full.start), full.end - span)
  return { start, end: start + span }
}

/** The smallest move of `current` that shows `target` (centred when it is wider than the window). */
export function revealWindow(current: TimelineWindow, full: TimelineWindow, target: TimelineWindow): TimelineWindow {
  const span = current.end - current.start
  if (target.start >= current.start && target.end <= current.end) return current
  const delta = target.end - target.start >= span ? (target.start + target.end) / 2 - (current.start + current.end) / 2 : target.start < current.start ? target.start - current.start : target.end - current.end
  return panWindow(current, full, delta)
}
