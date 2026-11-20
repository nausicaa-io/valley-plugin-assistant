import { api, React } from '../runtime'
import type { FC, ReactNode } from 'react'
import { uiText } from '../localization'
import { Database, Gauge, Sparkle } from '../icons'
import type { ContextBreakdown } from '../contracts/context'
import type { ContextWindowUsage } from '../contextUsage'
import { formatCacheHit, formatCompactDuration, formatExactCount, formatTokenCount, formatTokensPerSecond, messageUsageText } from './format'
import type { UiMenuTarget } from '@valley/plugin-sdk'
import type { ConversationStatistics, TrajectoryModelUsage, TrajectoryTurnUsage } from './types'
import { cacheHit, uncachedInput } from './stats'

type Translate = (key: string, params?: Record<string, string | number>) => string
export interface StatRow { key: string; label: string; value: string; note?: string }
type TokenUsage = Pick<TrajectoryTurnUsage, 'inputTokens' | 'cachedInputTokens' | 'cacheWriteTokens' | 'outputTokens' | 'reasoningTokens' | 'totalTokens'> & { routes?: string[] }

const known = (value: number | undefined): value is number => typeof value === 'number' && Number.isFinite(value)

/**
 * Token rows of a turn or a whole conversation; a value the provider did not report has no row. Input is the whole prompt,
 * so uncached input is input − cached input − cache write and the cache hit is cached input / input; reasoning is part of output.
 */
export function tokenRows(usage: TokenUsage, language: string, t: Translate, cacheDigits = 1): StatRow[] {
  const rows: StatRow[] = []
  const count = (value: number) => t('assistant.stats.tokens', { value: formatExactCount(value, language) })
  if (usage.routes?.length) rows.push({ key: 'model', label: t('assistant.stats.row.model'), value: usage.routes.join(', ') })
  const cached = known(usage.cachedInputTokens) ? usage.cachedInputTokens : undefined
  const hit = cacheHit(usage)
  if (hit !== undefined) rows.push({ key: 'cacheHit', label: t('assistant.stats.row.cacheHit'), value: formatCacheHit(hit, language, cacheDigits) })
  if (known(usage.inputTokens)) rows.push(cached === undefined
    ? { key: 'input', label: t('assistant.stats.row.input'), value: count(usage.inputTokens) }
    : { key: 'uncachedInput', label: t('assistant.stats.row.uncachedInput'), value: count(uncachedInput(usage)!) })
  if (cached !== undefined) rows.push({ key: 'cachedInput', label: t('assistant.stats.row.cachedInput'), value: count(cached) })
  if (known(usage.cacheWriteTokens)) rows.push({ key: 'cacheWrite', label: t('assistant.stats.row.cacheWrite'), value: count(usage.cacheWriteTokens) })
  if (known(usage.outputTokens)) rows.push({ key: 'output', label: t('assistant.stats.row.output'), value: count(usage.outputTokens) })
  if (known(usage.reasoningTokens)) rows.push({ key: 'reasoning', label: t('assistant.stats.row.reasoning'), value: count(usage.reasoningTokens) })
  return rows
}

/** The model name of a route, with its provider only when another route uses the same name. */
export function modelLabel(model: TrajectoryModelUsage, all: readonly TrajectoryModelUsage[]): string {
  return model.provider && all.some(other => other !== model && other.model === model.model) ? model.route : model.model
}

/** "By model" rows: one line per route, most tokens first; only when more than one model ran or a route leaves tokens unattributed. */
export function modelRows(stats: Pick<ConversationStatistics, 'models' | 'totalTokens'>, language: string, t: Translate): StatRow[] {
  const models = stats.models ?? []
  if (!models.length) return []
  const unknown = t('assistant.trajectory.unknown')
  return models.map(model => ({ key: `model:${model.route}`, label: modelLabel(model, models), value: known(model.totalTokens) ? t('assistant.stats.tokens', { value: formatExactCount(model.totalTokens, language) }) : unknown }))
}

/** Time and speed rows of the session statistics; unknown values read "—". */
export function sessionRows(stats: ConversationStatistics, language: string, t: Translate): StatRow[] {
  const unknown = t('assistant.trajectory.unknown')
  const duration = (value: number | undefined) => known(value) ? formatCompactDuration(value, language, t) : unknown
  return [
    { key: 'llm', label: t('assistant.stats.row.llmTime'), value: duration(stats.llmMs) },
    { key: 'tool', label: t('assistant.stats.row.toolTime'), value: duration(stats.toolMs) },
    { key: 'ttft', label: t('assistant.stats.row.ttft'), value: duration(stats.averageTtftMs) },
    { key: 'tps', label: t('assistant.stats.row.tps'), value: known(stats.tokensPerSecond) ? formatTokensPerSecond(stats.tokensPerSecond, language, t) : unknown }
  ]
}

export function countsText(stats: ConversationStatistics, t: Translate): string {
  return `${t(stats.turns === 1 ? 'assistant.stats.turnOne' : 'assistant.stats.turnMany', { count: stats.turns })} ${t(stats.steps === 1 ? 'assistant.stats.stepOne' : 'assistant.stats.stepMany', { count: stats.steps })}`
}

const StatCard: FC<{ icon?: ReactNode; title: ReactNode; value?: string; className?: string; children?: ReactNode }> = ({ icon, title, value, className, children }) => (
  <div className={`assistant-stat-card${className ? ` ${className}` : ''}`}>
    <StatHead icon={icon} title={title} value={value} />
    <div className="assistant-stat-rule" aria-hidden="true" />
    {children}
  </div>
)

const StatHead: FC<{ icon?: ReactNode; title: ReactNode; value?: string }> = ({ icon, title, value }) => (
  <div className="assistant-stat-head">
    <span className="assistant-stat-title">{icon}{title}</span>
    {value && <span className="assistant-stat-value">{value}</span>}
  </div>
)

const StatRows: FC<{ rows: StatRow[] }> = ({ rows }) => (
  <dl className="assistant-stat-rows">
    {rows.map(row => <React.Fragment key={row.key}><dt>{row.label}</dt><dd data-row={row.key}>{row.value}{row.note && <span className="assistant-stat-note">{row.note}</span>}</dd></React.Fragment>)}
  </dl>
)

const GAP = 6, MARGIN = 8, MIN_SCROLL_HEIGHT = 96

/**
 * One chip that opens its card in Valley's popover; a second click, Escape or an outside press closes it. A sandboxed anchor
 * reaches the host as its bottom-left point only, so the host cannot flip the panel above it: a chip at the bottom of the pane
 * (`above`) renders its card hidden once, measures the panel it needs and places it above itself, right edge on the chip's,
 * scrolling inside when the room above is shorter; with too little room it falls back to the anchor.
 */
const StatChip: FC<{ className?: string; label: string; panelLabel?: string; width: number; card(maxHeight?: number): ReactNode; children: ReactNode; title?: string; above?: boolean }> = ({ className, label, panelLabel, width, card, children, title, above }) => {
  const [open, setOpen] = React.useState(false)
  const [measuring, setMeasuring] = React.useState(false)
  const close = React.useRef<(() => void) | null>(null)
  const pressedWhileOpen = React.useRef(false)
  const button = React.useRef<HTMLButtonElement>(null)
  const probe = React.useRef<HTMLDivElement>(null)
  // Keys and presses inside the chat frame never reach the host document, so Escape and an outside press close the card here.
  React.useEffect(() => {
    const owner = button.current?.ownerDocument
    if (!open || !owner) return
    const onKey = (event: KeyboardEvent): void => { if (event.key === 'Escape') close.current?.() }
    const onPress = (event: PointerEvent): void => { if (!button.current?.contains(event.target as Node)) close.current?.() }
    owner.addEventListener('keydown', onKey, true)
    owner.addEventListener('pointerdown', onPress, true)
    return () => { owner.removeEventListener('keydown', onKey, true); owner.removeEventListener('pointerdown', onPress, true) }
  }, [open])
  const show = (target: UiMenuTarget, panelWidth: number, maxHeight?: number): void => {
    void api.ui.openPopover(context => { close.current = context.close; return card(maxHeight) }, target, { className: 'assistant-stat-popover', ariaLabel: panelLabel ?? label, width: panelWidth })
      .catch(() => {}).finally(() => { close.current = null; setOpen(false) })
  }
  React.useLayoutEffect(() => {
    const anchor = button.current, measured = probe.current
    if (!measuring || !anchor || !measured) return
    const chip = anchor.getBoundingClientRect(), panel = measured.getBoundingClientRect(), content = measured.firstElementChild?.getBoundingClientRect()
    setMeasuring(false)
    const panelWidth = panel.width > 0 ? Math.ceil(panel.width) : width
    const height = Math.ceil(panel.height), chrome = height - Math.floor(content?.height ?? panel.height)
    const room = Math.floor(chip.top - GAP - MARGIN)
    if (height > 0 && height <= room) show({ x: chip.right - panelWidth, y: chip.top - GAP - height }, panelWidth)
    else if (height > 0 && room - chrome >= MIN_SCROLL_HEIGHT) show({ x: chip.right - panelWidth, y: chip.top - GAP - room }, panelWidth, room - chrome)
    else show({ anchor, align: 'end', gap: GAP }, panelWidth)
  }, [measuring])
  const toggle = (event: React.MouseEvent<HTMLButtonElement>): void => {
    const reopen = !pressedWhileOpen.current
    pressedWhileOpen.current = false
    if (close.current) { close.current(); return }
    if (!reopen || open) return
    setOpen(true)
    if (above) setMeasuring(true)
    else show({ anchor: event.currentTarget, align: 'start', gap: GAP }, width)
  }
  return <>
    <button ref={button} type="button" className={`assistant-stat-chip${className ? ` ${className}` : ''}`} aria-label={label} title={open ? undefined : title ?? label} aria-haspopup="dialog" aria-expanded={open}
      onPointerDown={() => { pressedWhileOpen.current = Boolean(close.current) }} onClick={toggle}>{children}</button>
    {measuring && <div ref={probe} className="assistant-stat-measure" aria-hidden="true">{card()}</div>}
  </>
}

const hasTurns = (stats: ConversationStatistics | undefined): stats is ConversationStatistics => Boolean(stats && (stats.turns || stats.steps))

/** Whether the meta line carries the conversation chip: a known context or at least one turn. */
export const conversationChipShown = (stats?: ConversationStatistics, usage?: ContextWindowUsage): boolean => Boolean(usage) || hasTurns(stats)

const SessionSection: FC<{ stats: ConversationStatistics }> = ({ stats }) => <>
  <StatHead icon={<Gauge />} title={uiText('assistant.stats.sessionTitle')} value={countsText(stats, uiText)} />
  <StatRows rows={sessionRows(stats, api.ui.language(), uiText)} />
</>

const tokenTotal = (stats: ConversationStatistics): string | undefined => known(stats.totalTokens) ? uiText('assistant.stats.tokens', { value: formatExactCount(stats.totalTokens, api.ui.language()) }) : undefined

const TokenSection: FC<{ stats: ConversationStatistics; rows: StatRow[] }> = ({ stats, rows }) => <>
  <StatHead icon={<Database />} title={uiText('assistant.stats.usageTitle')} value={tokenTotal(stats)} />
  <StatRows rows={rows} />
</>

const ModelSection: FC<{ stats: ConversationStatistics; rows: StatRow[] }> = ({ stats, rows }) => <div className="assistant-stat-models" data-part="models">
  <StatHead icon={<Sparkle />} title={uiText('assistant.stats.byModel')} value={tokenTotal(stats)} />
  <StatRows rows={rows} />
</div>

/** Context, session statistics, token usage and the per-model totals in one card; a section without known values is left out. */
export const ConversationCard: FC<{ stats?: ConversationStatistics; usage?: ContextWindowUsage; breakdown?: ContextBreakdown; maxHeight?: number }> = ({ stats, usage, breakdown, maxHeight }) => {
  const sections: { key: string; node: ReactNode }[] = []
  if (usage) sections.push({ key: 'context', node: <ContextSection usage={usage} breakdown={breakdown} /> })
  if (hasTurns(stats)) sections.push({ key: 'session', node: <SessionSection stats={stats} /> })
  const tokens = stats ? tokenRows(stats, api.ui.language(), uiText, 0) : []
  const models = stats ? modelRows(stats, api.ui.language(), uiText) : []
  if (stats && tokens.length) sections.push({ key: 'tokens', node: <TokenSection stats={stats} rows={tokens} /> })
  if (stats && models.length) sections.push({ key: 'models', node: <ModelSection stats={stats} rows={models} /> })
  return <div className="assistant-stat-card assistant-conversation-card" style={maxHeight ? { maxHeight, overflowY: 'auto' } : undefined}>
    {sections.map((section, index) => <section key={section.key} className="assistant-stat-section" data-section={section.key}>{index > 0 && <div className="assistant-stat-rule" aria-hidden="true" />}{section.node}</section>)}
  </div>
}

/**
 * The one chip at the far right of the line under the composer: the context ring with its percentage, or, while the context
 * is unknown, the session counts. It opens the conversation card; nothing before a turn or a context is known.
 */
export const ConversationChip: FC<{ stats?: ConversationStatistics; usage?: ContextWindowUsage; breakdown?: ContextBreakdown }> = ({ stats, usage, breakdown }) => {
  if (!conversationChipShown(stats, usage)) return null
  const language = api.ui.language()
  const card = (maxHeight?: number) => <ConversationCard stats={stats} usage={usage} breakdown={breakdown} maxHeight={maxHeight} />
  const panelLabel = uiText('assistant.stats.label')
  if (!usage) {
    const counts = countsText(stats!, uiText)
    return <StatChip className="assistant-conversation-chip is-activity" label={counts} panelLabel={panelLabel} width={300} above card={card}>
      <Gauge /><span className="assistant-stat-chip-label">{counts}</span>
    </StatChip>
  }
  const number = new Intl.NumberFormat(language)
  const label = uiText('assistant.composer.context', { percent: usage.percent, used: number.format(usage.usedTokens), total: number.format(usage.windowTokens) })
  const circumference = 2 * Math.PI * 6
  return <StatChip className={`assistant-conversation-chip assistant-context-ring${usage.fraction >= 0.8 ? ' is-high' : ''}`} label={label} panelLabel={panelLabel} width={300} above card={card}>
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="6" />
      <circle cx="8" cy="8" r="6" strokeDasharray={circumference} strokeDashoffset={circumference * (1 - usage.fraction)} transform="rotate(-90 8 8)" />
    </svg>
    <span className="assistant-stat-chip-label">{new Intl.NumberFormat(language, { style: 'percent', maximumFractionDigits: 0 }).format(usage.fraction)}</span>
  </StatChip>
}

/** "Usage N tok" under the reply that ends a turn, opening the turn's usage. */
export const TurnUsageChip: FC<{ turn?: TrajectoryTurnUsage }> = ({ turn }) => {
  const language = api.ui.language()
  const text = messageUsageText(turn?.totalTokens, language, uiText)
  if (!turn || !text) return null
  return <StatChip className="assistant-usage-chip" label={text} width={300} card={() => <StatCard icon={<Database />} title={uiText('assistant.stats.turnTitle')} value={uiText('assistant.stats.tokens', { value: formatExactCount(turn.totalTokens!, language) })}><StatRows rows={tokenRows(turn, language, uiText)} /></StatCard>}>
    <Database /><span className="assistant-stat-chip-label">{text}</span>
  </StatChip>
}

const CONTEXT_PARTS = [
  { key: 'systemTokens', label: 'assistant.context.system', tone: 'system' },
  { key: 'toolsTokens', label: 'assistant.context.tools', tone: 'tools' },
  { key: 'messageTokens', label: 'assistant.context.messages', tone: 'messages' }
] as const

/** Bar segments: their overall length is the used share; the estimated parts only divide it. */
export function contextSegments(usage: ContextWindowUsage, breakdown: ContextBreakdown | undefined): { key: string; tone?: string; width: number }[] {
  const percent = usage.fraction * 100
  const total = breakdown ? breakdown.systemTokens + breakdown.toolsTokens + breakdown.messageTokens : 0
  if (!breakdown || total <= 0) return percent > 0 ? [{ key: 'total', width: percent }] : []
  return CONTEXT_PARTS.map(part => ({ key: part.key, tone: part.tone, width: percent * breakdown[part.key] / total })).filter(segment => segment.width > 0)
}

const READING = '\u0000'

export const ContextSection: FC<{ usage: ContextWindowUsage; breakdown?: ContextBreakdown }> = ({ usage, breakdown }) => {
  const language = api.ui.language()
  const percent = new Intl.NumberFormat(language, { style: 'percent', maximumFractionDigits: 0 }).format(usage.fraction)
  const [before = '', after = ''] = uiText('assistant.context.used', { percent: READING }).split(READING).map(part => part.trim())
  return <>
    <div className="assistant-context-head">
      {before && <span className="assistant-context-muted">{before}</span>}
      <span className="assistant-context-percent">{percent}</span>
      {after && <span className="assistant-context-muted">{after}</span>}
      <span className="assistant-context-figures">{`~${formatTokenCount(usage.usedTokens, language)} / ${formatTokenCount(usage.windowTokens, language)}`}</span>
    </div>
    <div className="assistant-context-bar">{contextSegments(usage, breakdown).map(segment => <span key={segment.key} className="assistant-context-segment" data-tone={segment.tone} style={{ width: `${segment.width}%` }} />)}</div>
    {breakdown && <dl className="assistant-stat-rows assistant-context-rows">
      {CONTEXT_PARTS.map(part => <React.Fragment key={part.key}><dt><span className="assistant-context-swatch" data-tone={part.tone} aria-hidden="true" />{uiText(part.label)}</dt><dd>{`~${formatTokenCount(breakdown[part.key], language)}`}</dd></React.Fragment>)}
    </dl>}
  </>
}
