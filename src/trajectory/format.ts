import { formatIsoDateByPattern } from '@valley/plugin-sdk/datePattern'
import type { ConversationStatistics, TrajectoryRecord } from './types'

type Translate = (key: string, params?: Record<string, string | number>) => string

const known = (value: number | undefined): value is number => typeof value === 'number' && Number.isFinite(value)

export function formatTokenCount(value: number, language: string): string {
  return new Intl.NumberFormat(language, { notation: 'compact', maximumFractionDigits: 1 }).format(value)
}

export function formatDurationMs(milliseconds: number | undefined, language: string, t: Translate): string {
  if (!known(milliseconds)) return t('assistant.trajectory.unknown')
  if (milliseconds < 1000) return t('assistant.trajectory.milliseconds', { value: new Intl.NumberFormat(language, { maximumFractionDigits: 0 }).format(milliseconds) })
  return t('assistant.trajectory.seconds', { value: new Intl.NumberFormat(language, { maximumFractionDigits: milliseconds < 10000 ? 2 : 1 }).format(milliseconds / 1000) })
}

/** Record time with seconds, using Valley's date pattern and 12/24-hour preference; the date is omitted for today. */
export function formatRecordTime(ts: number | undefined, dateFormat: string, timeFormat: '24h' | '12h', language: string, now = new Date()): string {
  if (!known(ts)) return ''
  const date = new Date(ts)
  if (!Number.isFinite(date.getTime())) return ''
  const time = new Intl.DateTimeFormat(language, { hour: timeFormat === '12h' ? 'numeric' : '2-digit', minute: '2-digit', second: '2-digit', hour12: timeFormat === '12h' }).format(date)
  if (date.toDateString() === now.toDateString()) return time
  const iso = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  return `${formatIsoDateByPattern(iso, dateFormat)} · ${time}`
}

export function durationOf(record: TrajectoryRecord): number | undefined {
  return known(record.startedAt) && known(record.completedAt) ? Math.max(0, record.completedAt - record.startedAt) : undefined
}

export function timeToFirstToken(record: TrajectoryRecord): number | undefined {
  return known(record.startedAt) && known(record.firstTokenAt) ? Math.max(0, record.firstTokenAt - record.startedAt) : undefined
}

export function decodeRate(record: TrajectoryRecord): number | undefined {
  if (!known(record.outputTokens) || !known(record.firstTokenAt) || !known(record.completedAt) || record.completedAt <= record.firstTokenAt) return undefined
  return record.outputTokens / ((record.completedAt - record.firstTokenAt) / 1000)
}

export function formatExactCount(value: number, language: string): string {
  return new Intl.NumberFormat(language, { maximumFractionDigits: 0 }).format(value)
}

/** Compact duration: "4.7s" under a minute, "56m17s" from there on. */
export function formatCompactDuration(milliseconds: number, language: string, t: Translate): string {
  const seconds = milliseconds / 1000
  if (seconds < 59.95) return t('assistant.stats.durationSeconds', { value: new Intl.NumberFormat(language, { maximumFractionDigits: 1 }).format(seconds) })
  const whole = Math.round(seconds)
  return t('assistant.stats.durationMinutes', { minutes: Math.floor(whole / 60), seconds: whole % 60 })
}

/** Cache share as a percentage; a partial hit gets the extra decimals that keep it below 100 %. */
export function formatCacheHit(ratio: number, language: string, digits = 0): string {
  let places = digits
  while (ratio < 1 && places < 4 && Number((ratio * 100).toFixed(places)) >= 100) places++
  return new Intl.NumberFormat(language, { style: 'percent', maximumFractionDigits: places }).format(ratio)
}

export function formatTokensPerSecond(value: number, language: string, t: Translate): string {
  return t('assistant.stats.tokensPerSecond', { value: new Intl.NumberFormat(language, { maximumFractionDigits: value < 10 ? 1 : 0 }).format(value) })
}

/** "Usage N tok" for a message footer, or undefined when the turn's usage is unknown. */
export function messageUsageText(tokens: number | undefined, language: string, t: Translate): string | undefined {
  return known(tokens) ? t('assistant.stats.usage', { value: formatTokenCount(tokens, language) }) : undefined
}
