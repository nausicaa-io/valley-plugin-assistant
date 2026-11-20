import { api, React } from '../runtime'
import { uiText } from '../localization'
import { Check, ChevronRight, Copy, Tool, Warning, X } from '../icons'
import { InsightSection } from './ConversationInsights'
import { loadTrajectoryDetail, useTimeFormat, useTrajectory } from './client'
import { decodeRate, durationOf, formatDurationMs, formatRecordTime, timeToFirstToken } from './format'
import { childrenOf, inspectorTabs, parentOf, selectionStore, stepNumber, useTrajectorySelection, type InspectorTab } from './selection'
import { turnNumbers } from './timeline'
import { recordTotal, turnTotals, uncachedInput } from './stats'
import type { TrajectoryDetail, TrajectoryRecord } from './types'

export const STEP_SEGMENT_ID = 'assistant.step'

type DetailState = { status: 'loading' } | { status: 'error'; error: string } | { status: 'ready'; value: TrajectoryDetail }

const t = (key: string, params?: Record<string, string | number>) => uiText(`assistant.trajectory.inspector.${key}`, params)

/** The record's full detail, read on demand and again when the record finishes or changes. */
export function useStepDetail(conversationId: string | undefined, record: TrajectoryRecord | undefined): DetailState | undefined {
  const [state, setState] = React.useState<{ key?: string; value?: DetailState }>({})
  const key = conversationId && record ? `${conversationId}\u0000${record.id}\u0000${record.state}\u0000${record.completedAt ?? ''}` : undefined
  React.useEffect(() => {
    if (!key || !conversationId || !record) { setState({}); return }
    let current = true
    setState(previous => ({ key, value: previous.value?.status === 'ready' && previous.key?.startsWith(`${conversationId}\u0000${record.id}\u0000`) ? previous.value : { status: 'loading' } }))
    loadTrajectoryDetail(conversationId, record.id).then(
      value => { if (current) setState({ key, value: { status: 'ready', value: value ?? {} } }) },
      error => { if (current) setState({ key, value: { status: 'error', error: error instanceof Error ? error.message : String(error) } }) }
    )
    return () => { current = false }
  }, [key])
  return key && state.key === key ? state.value : key ? { status: 'loading' } : undefined
}

async function copyText(content: string, owner: Document): Promise<boolean> {
  const focused = owner.activeElement as HTMLElement | null
  const field = owner.createElement('textarea')
  field.value = content
  field.style.cssText = 'position:fixed;opacity:0;pointer-events:none;left:0;top:0'
  owner.body.append(field)
  field.select()
  let copied = false
  try { copied = owner.execCommand('copy') } catch { /* Use the async clipboard when supported. */ }
  field.remove()
  focused?.focus({ preventScroll: true })
  if (copied) return true
  try { await owner.defaultView!.navigator.clipboard.writeText(content); return true } catch { return false }
}

function CopyButton({ text }: { text: string }): React.ReactElement {
  const [state, setState] = React.useState<'idle' | 'copied' | 'failed'>('idle')
  React.useEffect(() => {
    if (state === 'idle') return
    const timer = setTimeout(() => setState('idle'), 1500)
    return () => clearTimeout(timer)
  }, [state])
  const label = t(state === 'copied' ? 'copied' : state === 'failed' ? 'copyFailed' : 'copy')
  return <button type="button" className="assistant-inspector-icon-button" aria-label={label} data-tooltip={label} onClick={event => { void copyText(text, event.currentTarget.ownerDocument).then(ok => setState(ok ? 'copied' : 'failed')) }}>
    {state === 'copied' ? <Check /> : <Copy />}
  </button>
}

function Rows({ rows }: { rows: Array<[string, React.ReactNode, boolean?]> }): React.ReactElement {
  return <dl className="assistant-inspector-rows">
    {rows.map(([label, value, sub]) => <div key={label} className="assistant-inspector-row" data-sub={sub || undefined}><dt title={label}>{label}</dt><dd>{value}</dd></div>)}
  </dl>
}

function stateLabel(record: TrajectoryRecord): string {
  return uiText(`assistant.trajectory.state.${record.state}`)
}

function kindLabel(record: TrajectoryRecord): string {
  return uiText(`assistant.trajectory.kind.${record.kind}`)
}

function relationLabel(record: TrajectoryRecord): string {
  return t(`relation.${record.kind}`)
}

type BlockFormat = 'markdown' | 'code'

/** One captured text without a box: a head row with an optional label and size and the copy icon at the right, then the text.
 *  Prose renders through the host Markdown view; structured data stays monospace. Copy always takes the original source. */
export function TextBlock({ text, format, label, meta, tone }: { text: string; format: BlockFormat; label?: string; meta?: string; tone?: 'error' }): React.ReactElement {
  return <div className="assistant-inspector-content" data-format={format}>
    <div className="assistant-inspector-content-head">
      {label && <span className="assistant-inspector-content-label">{label}</span>}
      {meta && <span className="assistant-inspector-content-meta">{meta}</span>}
      <CopyButton text={text} />
    </div>
    {format === 'markdown'
      ? <div className="assistant-inspector-markdown"><api.ui.MarkdownView value={text} context={{}} className="assistant-message-markdown assistant-inspector-markdown-view" /></div>
      : <pre className="assistant-inspector-code" data-tone={tone}>{text}</pre>}
  </div>
}

/** Pretty JSON when the text parses, else undefined. */
export function prettyJson(text: string): string | undefined {
  const trimmed = text.trim()
  if (!/^[[{]/.test(trimmed)) return undefined
  try { return JSON.stringify(JSON.parse(trimmed), null, 2) } catch { return undefined }
}

const JSON_TOKEN = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|([{}[\],])/g

/** JSON split into coloured spans: keys, strings, numbers, literals and punctuation. */
export function JsonText({ text }: { text: string }): React.ReactElement {
  const parts: React.ReactNode[] = []
  let last = 0, index = 0
  for (const match of text.matchAll(JSON_TOKEN)) {
    const at = match.index ?? 0
    if (at > last) parts.push(text.slice(last, at))
    const [whole, string, colon, literal, number] = match
    if (string) parts.push(<span key={index++} data-json={colon ? 'key' : 'string'}>{string}</span>, ...(colon ? [<span key={index++} data-json="punctuation">{colon}</span>] : []))
    else if (literal) parts.push(<span key={index++} data-json="literal">{literal}</span>)
    else if (number) parts.push(<span key={index++} data-json="number">{number}</span>)
    else parts.push(<span key={index++} data-json="punctuation">{whole}</span>)
    last = at + whole.length
  }
  if (last < text.length) parts.push(text.slice(last))
  return <>{parts}</>
}

const CODE_FIELDS = { payload: 'input', result: 'output', schema: 'schema' } as const
type CodeSource = { text: string; chars: number; failed: boolean }

/** The captured text of a Payload, Result or Schema tab, once it is loaded. */
function codeSource(tab: InspectorTab, record: TrajectoryRecord, detail: DetailState | undefined): CodeSource | undefined {
  const field = (CODE_FIELDS as Record<string, 'input' | 'output' | 'schema' | undefined>)[tab]
  if (!field || detail?.status !== 'ready' || (tab === 'result' && record.state === 'running')) return undefined
  const text = detail.value[field]
  if (!text) return undefined
  const chars = field === 'input' ? detail.value.inputChars : field === 'output' ? detail.value.outputChars : undefined
  return { text, chars: chars ?? text.length, failed: tab === 'result' && record.state === 'failed' }
}

/** The fixed 38px bar above a code tab: format, a failed mark, the character count and the copy icon at the right. */
function CodeHead({ source }: { source: CodeSource }): React.ReactElement {
  const json = prettyJson(source.text) !== undefined
  return <div className="assistant-inspector-code-head">
    <span className="assistant-inspector-code-format">{json ? 'JSON' : t('tab.text')}</span>
    {source.failed && <span className="assistant-inspector-code-failed">{uiText('assistant.trajectory.state.failed')}</span>}
    <span className="assistant-inspector-code-chars">{t('chars', { value: new Intl.NumberFormat(api.ui.language()).format(source.chars) })}</span>
    <CopyButton text={source.text} />
  </div>
}

/** A note about a tool result kept in the chat's outputs/ folder: its size and where it is (or was). */
function storedOutputText(key: 'outputMissing' | 'outputShortened', detail: { outputChars?: number; outputBytes?: number; outputPath?: string }): string {
  const format = new Intl.NumberFormat(api.ui.language())
  return t(key, { chars: format.format(detail.outputChars ?? 0), bytes: format.format(detail.outputBytes ?? 0), path: detail.outputPath ?? '' })
}

/** Read-only, selectable code: coloured JSON when it parses, else the text as it is. */
function CodeBody({ detail, source, missing }: { detail: DetailState | undefined; source: CodeSource | undefined; missing: string }): React.ReactElement {
  if (!detail || detail.status === 'loading') return <p className="assistant-inspector-note">{uiText('assistant.trajectory.loading')}</p>
  if (detail.status === 'error') return <p className="assistant-inspector-note" data-tone="error">{detail.error}</p>
  if (!source) return <p className="assistant-inspector-note" data-part={detail.value.outputMissing ? 'output-missing' : undefined}>{detail.value.outputMissing ? storedOutputText('outputMissing', detail.value) : missing}</p>
  const pretty = prettyJson(source.text)
  return <>
    <pre className="assistant-inspector-code" data-json={pretty ? '' : undefined} data-tone={!pretty && source.failed ? 'error' : undefined} tabIndex={0}>{pretty ? <JsonText text={pretty} /> : source.text}</pre>
    {detail.value.truncated && <p className="assistant-inspector-note">{detail.value.outputPath ? storedOutputText('outputShortened', detail.value) : uiText('assistant.trajectory.truncated')}</p>}
  </>
}

/** A failed tool's error as code and message when it is structured, else its text. */
export function errorParts(text: string): { code?: string; message: string } {
  try {
    const value = JSON.parse(text.trim()) as { error?: unknown; message?: unknown; code?: unknown }
    const error = typeof value.error === 'object' && value.error ? value.error as { code?: unknown; message?: unknown } : value
    const message = typeof error.message === 'string' ? error.message : typeof value.error === 'string' ? value.error : undefined
    if (message) return { code: typeof error.code === 'string' ? error.code : undefined, message: message.replace(/^Error:\s*/, '') }
  } catch { /* Plain text. */ }
  return { message: text.length > 600 ? `${text.slice(0, 599)}…` : text }
}

function Content({ detail, field, missing, tone, format = 'code', label, size }: { detail: DetailState | undefined; field: 'input' | 'output' | 'reasoning' | 'schema'; missing: string; tone?: 'error'; format?: BlockFormat; label?: string; size?: boolean }): React.ReactElement {
  if (!detail || detail.status === 'loading') return <p className="assistant-inspector-note">{uiText('assistant.trajectory.loading')}</p>
  if (detail.status === 'error') return <p className="assistant-inspector-note" data-tone="error">{detail.error}</p>
  const text = detail.value[field]
  if (!text) return <p className="assistant-inspector-note">{missing}</p>
  const chars = field === 'input' ? detail.value.inputChars : field === 'output' ? detail.value.outputChars : undefined
  const meta = size ? t('chars', { value: new Intl.NumberFormat(api.ui.language()).format(chars ?? text.length) }) : undefined
  return <>
    <TextBlock text={text} format={tone ? 'code' : format} label={label} meta={meta} tone={tone} />
    {detail.value.truncated && <p className="assistant-inspector-note">{uiText('assistant.trajectory.truncated')}</p>}
  </>
}

function useFacts(record: TrajectoryRecord) {
  const { dateFormat, timeFormat } = useTimeFormat()
  const language = api.ui.language()
  const unknown = uiText('assistant.trajectory.unknown')
  const format = (value: number) => new Intl.NumberFormat(language).format(value)
  const number = (value: number | undefined) => value === undefined ? unknown : t('tokens', { value: format(value) })
  const time = (value: number | undefined) => formatRecordTime(value, dateFormat, timeFormat, language) || unknown
  const duration = (from: number | undefined, to: number | undefined) => from === undefined || to === undefined ? unknown : formatDurationMs(Math.max(0, to - from), language, uiText)
  const rate = decodeRate(record)
  return {
    unknown, number, format, time, started: time(record.startedAt), completed: time(record.completedAt),
    ms: (value: number | undefined) => formatDurationMs(value, language, uiText),
    share: (part: number | undefined, whole: number | undefined) => part === undefined || whole === undefined || whole <= 0 ? unknown : new Intl.NumberFormat(language, { style: 'percent', maximumFractionDigits: part / whole < 0.1 ? 1 : 0 }).format(Math.min(1, part / whole)),
    duration: formatDurationMs(durationOf(record), language, uiText),
    firstToken: formatDurationMs(timeToFirstToken(record), language, uiText),
    generation: duration(record.firstTokenAt, record.completedAt),
    rate: rate === undefined ? unknown : t('tokensPerSecond', { value: new Intl.NumberFormat(language, { maximumFractionDigits: 1 }).format(rate) }),
    content: record.outputTokens !== undefined && record.reasoningTokens !== undefined ? Math.max(0, record.outputTokens - record.reasoningTokens) : undefined
  }
}

type Row = [string, React.ReactNode, boolean?]

/** Token rows of a model step: input is the whole prompt (uncached + cached + cache write), output includes reasoning. */
function tokenRows(record: TrajectoryRecord, facts: ReturnType<typeof useFacts>): Row[] {
  const rows: Row[] = [[t('usage.input'), facts.number(record.inputTokens)]]
  if (record.cachedInputTokens !== undefined) rows.push([t('usage.uncached'), facts.number(uncachedInput(record)), true], [t('usage.cached'), facts.number(record.cachedInputTokens), true])
  if (record.cacheWriteTokens !== undefined) rows.push([t('usage.cacheWrite'), facts.number(record.cacheWriteTokens), true])
  rows.push([t('usage.output'), facts.number(record.outputTokens)])
  if (record.reasoningTokens !== undefined) rows.push([t('usage.reasoning'), facts.number(record.reasoningTokens), true])
  if (facts.content !== undefined) rows.push([t('usage.content'), facts.number(facts.content), true])
  return rows
}

const nonZero = (value: number | undefined): value is number => value !== undefined && value > 0

/** The Summary's token rows: input and output, and the cache and reasoning parts only when they are non-zero. */
export function summaryTokenRows(record: TrajectoryRecord, facts: { number(value: number | undefined): string }): Row[] {
  const rows: Row[] = [[t('usage.input'), facts.number(record.inputTokens)]]
  if (nonZero(record.cachedInputTokens) || nonZero(record.cacheWriteTokens)) rows.push([t('usage.uncached'), facts.number(uncachedInput(record)), true])
  if (nonZero(record.cachedInputTokens)) rows.push([t('usage.cached'), facts.number(record.cachedInputTokens), true])
  if (nonZero(record.cacheWriteTokens)) rows.push([t('usage.cacheWrite'), facts.number(record.cacheWriteTokens), true])
  rows.push([t('usage.output'), facts.number(record.outputTokens)])
  if (nonZero(record.reasoningTokens)) rows.push([t('usage.reasoning'), facts.number(record.reasoningTokens), true])
  return rows
}

function Timing({ record, records }: { record: TrajectoryRecord; records: readonly TrajectoryRecord[] }): React.ReactElement {
  const facts = useFacts(record)
  const turn = turnTotals(records, record.turnId)
  if (record.kind === 'model') return <Rows rows={[
    [t('timing.started'), facts.started],
    [t('timing.completed'), facts.completed],
    [t('timing.total'), facts.duration],
    [t('timing.firstToken'), facts.firstToken],
    [t('timing.generation'), facts.generation],
    [t('timing.throughput'), facts.rate],
    [t('share.time'), facts.share(durationOf(record), turn.wallMs)]
  ]} />
  const rows: Row[] = [[t('timing.started'), facts.started], [t('timing.completed'), facts.completed], [t('timing.duration'), facts.duration]]
  if (record.kind === 'tool') rows.push([t('share.toolTime'), facts.share(durationOf(record), turn.toolMs)])
  return <Rows rows={rows} />
}

function Usage({ record, records }: { record: TrajectoryRecord; records: readonly TrajectoryRecord[] }): React.ReactElement {
  const facts = useFacts(record)
  const total = recordTotal(record)
  return <Rows rows={[...tokenRows(record, facts), [t('usage.total'), facts.number(total)], [t('share.tokens'), facts.share(total, turnTotals(records, record.turnId).totalTokens)]]} />
}

function Options({ record, detail }: { record: TrajectoryRecord; detail: DetailState | undefined }): React.ReactElement {
  const facts = useFacts(record)
  const options = record.options ?? {}
  const tools = detail?.status === 'ready' ? detail.value.tools : undefined
  const count = tools?.length ?? options.tools
  return <>
    <Rows rows={[
      [t('options.provider'), options.provider ?? facts.unknown],
      [t('options.model'), record.model ?? facts.unknown],
      [t('options.effort'), options.reasoningEffort ?? facts.unknown],
      [t('options.temperature'), options.temperature === undefined ? facts.unknown : facts.format(options.temperature)],
      [t('options.maxTokens'), options.maxTokens === undefined ? facts.unknown : facts.format(options.maxTokens)]
    ]} />
    <section className="assistant-inspector-group" data-part="tools">
      <h3 className="assistant-inspector-heading">{count === undefined ? t('toolsOfferedHeading') : t('toolsOfferedCount', { count: facts.format(count) })}</h3>
      <p className="assistant-inspector-note">{count === undefined ? facts.unknown : t('toolsOfferedNote')}</p>
      {tools?.length ? <ul className="assistant-inspector-names">{tools.map(name => <li key={name}>{name}</li>)}</ul> : null}
    </section>
  </>
}

function ToolCalls({ calls, onSelect }: { calls: readonly TrajectoryRecord[]; onSelect(id: string): void }): React.ReactElement | null {
  if (!calls.length) return null
  return <ul className="assistant-inspector-calls" aria-label={t('toolCalls')}>
    {calls.map(call => <li key={call.id}>
      <button type="button" className="assistant-inspector-call" onClick={() => onSelect(call.id)}>
        <Tool className="assistant-inspector-call-icon" />
        <span className="assistant-inspector-call-name">{call.toolName ?? call.text}</span>
        {call.argumentsPreview && <span className="assistant-inspector-call-args">{call.argumentsPreview}</span>}
      </button>
    </li>)}
  </ul>
}

/** A short structured overview: identity rows, then collapsible sections (Error, Timing, Tokens, Calls, Turn) like the Usage tab, and one row of links to the other tabs. */
function Summary({ record, records, detail, tabs, onTab, onSelect }: { record: TrajectoryRecord; records: readonly TrajectoryRecord[]; detail: DetailState | undefined; tabs: readonly InspectorTab[]; onTab(tab: InspectorTab): void; onSelect(id: string): void }): React.ReactElement {
  const facts = useFacts(record)
  const parent = parentOf(records, record)
  const turn = turnTotals(records, record.turnId)
  const ready = detail?.status === 'ready' ? detail.value : undefined
  const link = (target: TrajectoryRecord, label: string) => <button type="button" className="assistant-inspector-link" onClick={() => onSelect(target.id)}><span>{label}</span><ChevronRight className="assistant-inspector-chevron" /></button>
  const identity: Row[] = []
  if (parent) identity.push([t('hierarchy'), link(parent, relationLabel(parent))])
  identity.push([t('status'), <span data-state={record.state}>{stateLabel(record)}</span>])
  if (record.kind === 'model') identity.push([t('route'), record.model ? record.options?.provider ? `${record.options.provider}/${record.model}` : record.model : facts.unknown])
  if (record.kind === 'tool') identity.push([t('tool'), record.toolName ?? facts.unknown])
  if (record.kind === 'context') identity.push([t('source'), uiText(`assistant.trajectory.source.${record.source ?? 'instructions'}`)])
  if (record.kind === 'user' || record.kind === 'context') identity.push([t('length'), ready ? t('chars', { value: facts.format(ready.inputChars ?? ready.input?.length ?? 0) }) : facts.unknown])
  if (record.kind === 'user') identity.push([t('attachments'), facts.format(record.attachments ?? 0)])
  const timing: Row[] = record.kind === 'model'
    ? [[t('timing.total'), facts.duration], [t('timing.firstToken'), facts.firstToken], [t('timing.speed'), facts.rate]]
    : record.kind === 'user' ? [[t('timing.started'), facts.started]] : [[t('timing.total'), facts.duration]]
  const calls = record.kind === 'model' ? childrenOf(records, record) : []
  const requester = record.kind === 'tool' && parent?.kind === 'model' ? parent : undefined
  const share: Row[] = record.kind === 'model'
    ? [[t('share.time'), facts.share(durationOf(record), turn.wallMs)], [t('share.tokens'), facts.share(recordTotal(record), turn.totalTokens)]]
    : record.kind === 'tool' ? [[t('share.toolTime'), facts.share(durationOf(record), turn.toolMs)]] : []
  const error = record.kind === 'tool' && record.state === 'failed' ? ready?.output ?? record.resultPreview : undefined
  const failure = error ? errorParts(error) : undefined
  const others = tabs.filter(tab => tab !== 'summary')
  return <>
    <div className="assistant-inspector-identity"><Rows rows={identity} /></div>
    {failure && <InsightSection id="error" title={t('group.error')}><div className="assistant-inspector-error" data-part="error" role="alert">
      <Warning className="assistant-inspector-error-icon" />
      <div className="assistant-inspector-error-text">
        {failure.code && <code className="assistant-inspector-error-code">{failure.code}</code>}
        <p>{failure.message}</p>
        {tabs.includes('result') && <button type="button" className="assistant-inspector-link assistant-inspector-error-open" onClick={() => onTab('result')}><span>{t('openResult')}</span><ChevronRight className="assistant-inspector-chevron" /></button>}
      </div>
    </div></InsightSection>}
    {record.derived && <p className="assistant-inspector-note assistant-inspector-padded">{uiText('assistant.trajectory.derivedNote')}</p>}
    <InsightSection id="timing" title={t('group.timing')}><Rows rows={timing} /></InsightSection>
    {record.kind === 'model' && <InsightSection id="tokens" title={t('group.tokens')}><Rows rows={summaryTokenRows(record, facts)} /></InsightSection>}
    {calls.length > 0 && <InsightSection id="calls" title={t('group.calls')}><ToolCalls calls={calls} onSelect={onSelect} /></InsightSection>}
    {record.kind === 'tool' && <InsightSection id="calls" title={t('group.calls')}><Rows rows={[
      [t('requestedBy'), requester ? link(requester, requester.model ?? relationLabel(requester)) : facts.unknown],
      ...(record.callId ? [[t('callId'), <code className="assistant-inspector-mono">{record.callId}</code>] as Row] : [])
    ]} /></InsightSection>}
    <InsightSection id="turn" title={t('group.turn')}><Rows rows={[...share, [t('turn.steps'), facts.format(turn.steps)], [t('turn.duration'), facts.ms(turn.wallMs)], [t('turn.tokens'), facts.number(turn.totalTokens)]]} /></InsightSection>
    {others.length > 0 && <p className="assistant-inspector-open" data-part="open"><span>{t('open')}</span>{others.map((tab, index) => <React.Fragment key={tab}>{index > 0 && <span aria-hidden="true">·</span>}<button type="button" className="assistant-inspector-link" onClick={() => onTab(tab)}>{t(`tab.${tab}`)}</button></React.Fragment>)}</p>}
  </>
}

function Panel({ tab, record, records, detail, tabs, onTab, onSelect }: { tab: InspectorTab; record: TrajectoryRecord; records: readonly TrajectoryRecord[]; detail: DetailState | undefined; tabs: readonly InspectorTab[]; onTab(tab: InspectorTab): void; onSelect(id: string): void }): React.ReactElement {
  const failed = record.state === 'failed' ? 'error' as const : undefined
  switch (tab) {
    case 'payload': return <CodeBody detail={detail} source={codeSource(tab, record, detail)} missing={t('noPayload')} />
    case 'result': return record.state === 'running' ? <p className="assistant-inspector-note">{uiText('assistant.trajectory.running')}</p> : <CodeBody detail={detail} source={codeSource(tab, record, detail)} missing={t('noResult')} />
    case 'schema': return <CodeBody detail={detail} source={codeSource(tab, record, detail)} missing={t('noSchema')} />
    case 'text': return <Content detail={detail} field="input" missing={t('noContent')} format="markdown" size />
    case 'output': {
      const reasoning = detail?.status === 'ready' && Boolean(detail.value.reasoning)
      return <>
        {reasoning && <Content detail={detail} field="reasoning" missing="" format="markdown" label={t('reasoning')} />}
        <Content detail={detail} field="output" missing={t('noOutput')} tone={failed} format="markdown" label={reasoning ? t('tab.output') : undefined} />
      </>
    }
    case 'options': return <Options record={record} detail={detail} />
    case 'usage': return <Usage record={record} records={records} />
    case 'timing': return <Timing record={record} records={records} />
    default: return <Summary record={record} records={records} detail={detail} tabs={tabs} onTab={onTab} onSelect={onSelect} />
  }
}

/** Scrolls the strip sideways just enough to show the tab, without moving any ancestor. */
export function revealTab(strip: HTMLElement, tab: HTMLElement, inset = 6): void {
  const left = tab.offsetLeft - inset, right = tab.offsetLeft + tab.offsetWidth + inset
  if (left < strip.scrollLeft) strip.scrollLeft = Math.max(0, left)
  else if (right > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = right - strip.clientWidth
}

function Tabs({ tabs, active, panelId, onTab }: { tabs: readonly InspectorTab[]; active: InspectorTab; panelId: string; onTab(tab: InspectorTab): void }): React.ReactElement {
  const ref = React.useRef<HTMLDivElement | null>(null)
  React.useLayoutEffect(() => {
    const strip = ref.current, tab = strip?.querySelector<HTMLElement>(`[data-tab="${active}"]`)
    if (strip && tab) revealTab(strip, tab)
  }, [active, tabs])
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const at = tabs.indexOf(active)
    const next = event.key === 'ArrowRight' ? tabs[(at + 1) % tabs.length] : event.key === 'ArrowLeft' ? tabs[(at - 1 + tabs.length) % tabs.length] : event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs[tabs.length - 1] : undefined
    if (!next) return
    event.preventDefault()
    onTab(next)
    event.currentTarget.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus({ preventScroll: true })
  }
  const onWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    const strip = event.currentTarget
    if (strip.scrollWidth <= strip.clientWidth || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return
    strip.scrollLeft += event.deltaY
  }
  return <div ref={ref} className="assistant-inspector-tabs" role="tablist" aria-label={t('tabs')} onKeyDown={onKeyDown} onWheel={onWheel}>
    {tabs.map(tab => <button key={tab} type="button" role="tab" data-tab={tab} id={`${panelId}-tab-${tab}`} aria-controls={panelId} aria-selected={tab === active} tabIndex={tab === active ? 0 : -1} className="assistant-inspector-tab" onClick={() => onTab(tab)}>{t(`tab.${tab}`)}</button>)}
  </div>
}

/** Details of the step selected in Trajectory, shown in the right sidebar. */
export function StepInspector({ activeConversationId }: { activeConversationId?: string | null }): React.ReactElement {
  const current = useTrajectorySelection()
  const selection = activeConversationId === undefined || current.conversationId === activeConversationId ? current : { ...current, conversationId: undefined, recordId: undefined }
  const store = selectionStore()
  const { records, loading } = useTrajectory(selection.conversationId)
  const record = selection.recordId ? records.find(value => value.id === selection.recordId) : undefined
  const detail = useStepDetail(selection.conversationId, record)
  const panelId = React.useId().replace(/:/g, '')
  const numbers = React.useMemo(() => turnNumbers(records), [records])
  if (!selection.recordId || !selection.conversationId) return <div className="assistant-inspector" data-empty=""><p className="assistant-inspector-empty">{t('empty')}</p></div>
  if (!record) return <div className="assistant-inspector" data-empty=""><p className="assistant-inspector-empty">{loading ? uiText('assistant.trajectory.loading') : t('missing')}</p></div>
  const tabs = inspectorTabs(record)
  const tab = tabs.includes(selection.tab) ? selection.tab : 'summary'
  const step = stepNumber(records, record)
  const turn = numbers.get(record.turnId)
  const location = [turn === undefined ? undefined : uiText('assistant.trajectory.turn', { count: turn }), step === undefined ? t('message') : t('step', { count: step })].filter(Boolean).join(' · ')
  const source = codeSource(tab, record, detail)
  const select = (id: string) => { const target = records.find(value => value.id === id); if (target) store.select(selection.conversationId!, id, inspectorTabs(target)) }
  return <div className="assistant-inspector" data-kind={record.kind} onKeyDown={event => { if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); store.clear() } }}>
    <div className="assistant-inspector-head">
      <span className="assistant-inspector-kind" data-kind={record.kind}>{kindLabel(record)}</span>
      <span className="assistant-inspector-location">{location}</span>
      <button type="button" className="assistant-inspector-icon-button assistant-inspector-close" aria-label={t('close')} data-tooltip={t('close')} onClick={() => store.clear()}><X /></button>
    </div>
    <Tabs tabs={tabs} active={tab} panelId={panelId} onTab={value => store.setTab(value)} />
    <div className="assistant-inspector-body" data-plugin-widget-layout="fill">
      <api.ui.ScrollPanel fill bodyClassName="assistant-properties-scroll" header={source ? <CodeHead source={source} /> : undefined}>
        <div className="assistant-inspector-panel" data-tab={tab} id={panelId} role="tabpanel" aria-labelledby={`${panelId}-tab-${tab}`}>
          <Panel tab={tab} record={record} records={records} detail={detail} tabs={tabs} onTab={value => store.setTab(value)} onSelect={select} />
        </div>
      </api.ui.ScrollPanel>
    </div>
  </div>
}
