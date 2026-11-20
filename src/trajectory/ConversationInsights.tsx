import { api, React } from '../runtime'
import type { ReactNode } from 'react'
import { uiText } from '../localization'
import { ChevronRight } from '../icons'
import type { ContextBreakdown } from '../contracts/context'
import type { ContextWindowUsage } from '../contextUsage'
import { ContextSection, modelLabel } from './ConversationStats'
import { useConversationStats, useTimeFormat } from './client'
import { formatCacheHit, formatCompactDuration, formatExactCount, formatRecordTime, formatTokensPerSecond } from './format'
import { uncachedInput } from './stats'
import type { ConversationStatistics } from './types'

type Translate = (key: string, params?: Record<string, string | number>) => string
export interface InsightRow { key: string; label: string; value: string; sub?: boolean; mono?: boolean }
export interface InsightGroup { key: string; title: string; value?: string; rows: InsightRow[] }

const known = (value: number | undefined): value is number => typeof value === 'number' && Number.isFinite(value)
const t = (key: string, params?: Record<string, string | number>) => uiText(`assistant.insights.${key}`, params)

interface Formatters { count(value: number | undefined): string; tokens(value: number | undefined): string; duration(value: number | undefined): string; time(value: number | undefined): string; unknown: string }

export function insightFormatters(language: string, translate: Translate, time: (value: number) => string): Formatters {
  const unknown = translate('assistant.trajectory.unknown')
  return {
    unknown,
    count: value => known(value) ? formatExactCount(value, language) : unknown,
    tokens: value => known(value) ? translate('assistant.stats.tokens', { value: formatExactCount(value, language) }) : unknown,
    duration: value => known(value) ? formatCompactDuration(value, language, translate) : unknown,
    time: value => known(value) ? time(value) || unknown : unknown
  }
}

/** Overview, timing and token rows of a conversation; unknown values read "—", cache rows exist once cached input is reported. */
export function insightSections(stats: ConversationStatistics, conversation: { createdAt?: number; updatedAt?: number }, language: string, translate: Translate, format: Formatters): InsightGroup[] {
  const label = (key: string) => translate(`assistant.insights.${key}`)
  const lastActivity = [conversation.updatedAt, stats.lastAt].filter(known)
  const overview: InsightRow[] = [
    { key: 'created', label: label('created'), value: format.time(conversation.createdAt ?? stats.firstAt) },
    { key: 'lastActivity', label: label('lastActivity'), value: format.time(lastActivity.length ? Math.max(...lastActivity) : undefined) },
    { key: 'messages', label: label('messages'), value: format.count(stats.messages) },
    { key: 'turns', label: label('turns'), value: format.count(stats.turns) },
    { key: 'steps', label: label('steps'), value: format.count(stats.steps) },
    { key: 'toolCalls', label: label('toolCalls'), value: format.count(stats.toolCalls) },
    { key: 'failed', label: label('failedSteps'), value: format.count(stats.failedSteps) },
    { key: 'cancelled', label: label('cancelledSteps'), value: format.count(stats.cancelledSteps) },
    { key: 'attachments', label: label('attachments'), value: format.count(stats.attachments) }
  ]
  const longest = stats.longestStep
  const timing: InsightRow[] = [
    { key: 'llm', label: translate('assistant.stats.row.llmTime'), value: format.duration(stats.llmMs) },
    { key: 'tool', label: translate('assistant.stats.row.toolTime'), value: format.duration(stats.toolMs) },
    { key: 'ttft', label: label('ttft'), value: format.duration(stats.averageTtftMs) },
    { key: 'tps', label: label('tps'), value: known(stats.tokensPerSecond) ? formatTokensPerSecond(stats.tokensPerSecond, language, translate) : format.unknown },
    { key: 'longest', label: label('longestStep'), value: longest ? `${format.duration(longest.ms)}${longest.name ? ` · ${longest.name}` : ''}` : format.unknown }
  ]
  const cached = known(stats.cachedInputTokens)
  const tokens: InsightRow[] = [
    { key: 'total', label: label('totalTokens'), value: format.tokens(stats.totalTokens) },
    { key: 'input', label: translate('assistant.stats.row.input'), value: format.tokens(stats.inputTokens) }
  ]
  if (cached) tokens.push(
    { key: 'uncachedInput', label: translate('assistant.stats.row.uncachedInput'), value: format.tokens(uncachedInput(stats)), sub: true },
    { key: 'cachedInput', label: translate('assistant.stats.row.cachedInput'), value: format.tokens(stats.cachedInputTokens), sub: true }
  )
  if (known(stats.cacheWriteTokens)) tokens.push({ key: 'cacheWrite', label: translate('assistant.stats.row.cacheWrite'), value: format.tokens(stats.cacheWriteTokens), sub: true })
  tokens.push({ key: 'output', label: translate('assistant.stats.row.output'), value: format.tokens(stats.outputTokens) })
  if (known(stats.reasoningTokens)) tokens.push({ key: 'reasoning', label: translate('assistant.stats.row.reasoning'), value: format.tokens(stats.reasoningTokens), sub: true })
  if (known(stats.cacheHitRatio)) tokens.push({ key: 'cacheHit', label: translate('assistant.stats.row.cacheHit'), value: formatCacheHit(stats.cacheHitRatio, language, 1) })
  return [{ key: 'overview', title: label('overview'), rows: overview }, { key: 'timing', title: label('timing'), rows: timing }, { key: 'tokens', title: label('tokens'), rows: tokens }]
}

/** One group per model route, most tokens first: steps, tokens and time. */
export function modelGroups(stats: ConversationStatistics, language: string, translate: Translate, format: Formatters): InsightGroup[] {
  const models = stats.models ?? []
  return models.map(model => {
    const rows: InsightRow[] = [
      { key: 'steps', label: translate('assistant.insights.steps'), value: format.count(model.steps) },
      { key: 'input', label: translate('assistant.stats.row.input'), value: format.tokens(model.inputTokens) }
    ]
    if (known(model.cachedInputTokens)) rows.push({ key: 'cachedInput', label: translate('assistant.stats.row.cachedInput'), value: format.tokens(model.cachedInputTokens), sub: true })
    if (known(model.cacheWriteTokens)) rows.push({ key: 'cacheWrite', label: translate('assistant.stats.row.cacheWrite'), value: format.tokens(model.cacheWriteTokens), sub: true })
    rows.push({ key: 'output', label: translate('assistant.stats.row.output'), value: format.tokens(model.outputTokens) })
    if (known(model.reasoningTokens)) rows.push({ key: 'reasoning', label: translate('assistant.stats.row.reasoning'), value: format.tokens(model.reasoningTokens), sub: true })
    rows.push(
      { key: 'total', label: translate('assistant.insights.totalTokens'), value: format.tokens(model.totalTokens) },
      { key: 'time', label: translate('assistant.stats.row.llmTime'), value: format.duration(model.llmMs) },
      { key: 'tps', label: translate('assistant.insights.tps'), value: known(model.tokensPerSecond) ? formatTokensPerSecond(model.tokensPerSecond, language, translate) : format.unknown }
    )
    return { key: model.route, title: modelLabel(model, models), value: known(model.totalTokens) ? format.tokens(model.totalTokens) : undefined, rows }
  })
}

/** One row per tool, most calls first: calls, failures and total time. */
export function toolRows(stats: ConversationStatistics, translate: Translate, format: Formatters): InsightRow[] {
  return (stats.tools ?? []).map(tool => ({
    key: tool.name, label: tool.name, mono: true,
    value: [translate(tool.calls === 1 ? 'assistant.insights.callOne' : 'assistant.insights.callMany', { count: tool.calls }), ...(tool.failures ? [translate('assistant.insights.failures', { count: tool.failures })] : []), format.duration(tool.totalMs)].join(' · ')
  }))
}

export function InsightRows({ rows }: { rows: InsightRow[] }): React.ReactElement {
  return <dl className="assistant-insight-rows">
    {rows.map(row => <div key={row.key} className="assistant-insight-row" data-row={row.key} data-sub={row.sub || undefined}><dt data-mono={row.mono || undefined} title={row.label}>{row.label}</dt><dd>{row.value}</dd></div>)}
  </dl>
}

export function InsightSection({ id, title, value, children, open: initial = true }: { id: string; title: string; value?: string; children: ReactNode; open?: boolean }): React.ReactElement {
  const [open, setOpen] = React.useState(initial)
  return <section className="assistant-insight-section" data-section={id}>
    <button type="button" className="assistant-insight-heading" aria-expanded={open} onClick={() => setOpen(!open)}>
      <ChevronRight className={open ? 'expanded' : ''} /><span className="assistant-insight-title">{title}</span>{value && <span className="assistant-insight-value">{value}</span>}
    </button>
    {open && <div className="assistant-insight-body">{children}</div>}
  </section>
}

function useInsights(conversationId: string | undefined) {
  const stats = useConversationStats(conversationId)
  const { dateFormat, timeFormat } = useTimeFormat()
  const language = api.ui.language()
  const format = insightFormatters(language, uiText, value => formatRecordTime(value, dateFormat, timeFormat, language))
  return { stats, language, format }
}

/** The Info tab's read-only sections: Overview, Timing and Tools, from one throttled statistics read. */
export function ConversationOverview({ conversationId, createdAt, updatedAt }: { conversationId: string; createdAt?: number; updatedAt?: number }): React.ReactElement | null {
  const { stats, language, format } = useInsights(conversationId)
  if (!stats) return null
  const [overview, timing] = insightSections(stats, { createdAt, updatedAt }, language, uiText, format)
  const tools = toolRows(stats, uiText, format)
  return <>
    <InsightSection id="overview" title={overview.title}><InsightRows rows={overview.rows} /></InsightSection>
    <InsightSection id="timing" title={timing.title}><InsightRows rows={timing.rows} /></InsightSection>
    {tools.length > 0 && <InsightSection id="tools" title={t('tools')}><InsightRows rows={tools} /></InsightSection>}
  </>
}

/** The Usage tab: Context, Tokens and Models of a conversation with turns. */
export function ConversationUsage({ conversationId, usage, breakdown }: { conversationId?: string; usage?: ContextWindowUsage; breakdown?: ContextBreakdown }): React.ReactElement {
  const { stats, language, format } = useInsights(conversationId)
  if (!conversationId || stats && !stats.turns) return <p className="assistant-insight-empty">{t('noTurns')}</p>
  if (!stats) return <p className="assistant-insight-empty">{uiText('assistant.trajectory.loading')}</p>
  const tokens = insightSections(stats, {}, language, uiText, format)[2]
  const models = modelGroups(stats, language, uiText, format)
  return <div className="assistant-insights">
    {usage
      ? <InsightSection id="context" title={t('context')}><div className="assistant-insight-context"><ContextSection usage={usage} breakdown={breakdown} /></div></InsightSection>
      : <p className="assistant-insight-note" data-section="context">{t('contextUnknown')}</p>}
    <InsightSection id="tokens" title={tokens.title}><InsightRows rows={tokens.rows} /></InsightSection>
    {models.length > 0 && <InsightSection id="models" title={t('models')}>
      {models.map(model => <div key={model.key} className="assistant-insight-group" data-model={model.key}>
        <div className="assistant-insight-group-head"><span title={model.key}>{model.title}</span>{model.value && <span>{model.value}</span>}</div>
        <InsightRows rows={model.rows} />
      </div>)}
    </InsightSection>}
  </div>
}
