// Adapted from deepseek-harness packages/client/{ui-chat/src/client/chat/{ChatGroupSeat.tsx,step-process.ts},ui-primitives/src/{DisclosureRow.tsx,TextShimmer.tsx,UserMessageBubble.tsx}} @ce7073d (MIT, Copyright (c) 2026 DeepSeek): the turn structure (input, whole-turn control, process groups, replies outside the fold, turn footer), the 24px disclosure row and the running shimmer.
import { api, React } from '../runtime'
import type { ReactElement, ReactNode } from 'react'
import type { AiMessage } from '../types'
import { uiText } from '../localization'
import { formatIsoDateByPattern } from '@valley/plugin-sdk/datePattern'
import { openFileFrom } from '../tabs'
import { MessageAttachments } from '../media/MessageAttachments'
import { QuestionCard, type QuestionCardState, type QuestionFocus } from '../QuestionCard'
import { TurnUsageChip } from '../trajectory/ConversationStats'
import { messageTurnFor } from '../trajectory/stats'
import type { ConversationStatistics } from '../trajectory/types'
import { Check, ChevronDown, ChevronRight, ClipboardList, Copy, Info, Retry, Shrink, Stop, Trajectory, Warning } from '../icons'
import { cleanErrorMessage } from '../Preferences'
import { formatWorkDuration, type ActivityStep } from '../ToolActivity'
import { MessageMarkdown } from './hostMarkdown'
import { useHeld, useNow } from './hooks'
import { groupCategories, liveRow, toolRunning, type CompactionData, type ErrorData, type ProcessGroupData, type ReasoningRowData, type ReplyData, type ToolRowData, type TranscriptItem, type TurnData } from './model'
import { categoryIcon, countText, listLines, oneLine, parseTerminal, parseToolResult, readLines, readTotal, toolCategory, toolDetail, toolFile, toolRenderer, toolSummary, toolTitle, type ProcessCategory } from './tools'
import { callDiff, diffTotals } from './diff'
import { DeliveryMark, DeliveryNote, type TranscriptDeliveries } from './DeliveryState'
import { deliveryOf, planDelivery, type DeliveryView } from '../delivery'
import { DiffCard, InOutCard, ListCard, ReadCard, TerminalCard, TextCard, useActivityOutput } from './blocks'

/** A model request that failed and is tried again after `until` (attempt of max). */
export type { RetryNotice } from '../contracts/execution'
import type { RetryNotice } from '../contracts/execution'

export interface PlanCardData { id?: string; status: 'review' | 'changes' | 'approved'; directory?: string; revision?: number }

export interface TranscriptProps {
  items: readonly TranscriptItem[]
  /** Every stored message of the conversation, for the per-turn Usage chip. */
  messages: readonly AiMessage[]
  conversationId?: string
  stats?: ConversationStatistics
  busy: boolean
  phase: 'thinking' | 'working'
  retry?: RetryNotice | null
  showTimestamps: boolean
  questionStates: ReadonlyMap<string, QuestionCardState>
  questionFocus?: QuestionFocus
  /** The find-in-chat index (`searchableMessages`) of the message holding the current match. */
  searchCurrent?: number
  searchIndex: ReadonlyMap<AiMessage, number>
  plan?: PlanCardData
  notice?: string
  /** Telegram and WhatsApp conversations: how each message is getting there. */
  deliveries?: TranscriptDeliveries
  onAnswer(questionId: string, option: number): void
  onStop(): void
  onOpenStep?(runId: string | undefined, callId: string): void
  onOpenPlanFile?(path: string, event: React.MouseEvent): void
  onRefinePlan?(): void
  onImplementPlan?(): void
}

// The host injects React when the plugin registers (runtime.ts), so the context is made on first use, never at import.
let context: React.Context<TranscriptProps | null> | undefined
const transcriptContext = (): React.Context<TranscriptProps | null> => (context ??= React.createContext<TranscriptProps | null>(null))
const useTranscript = (): TranscriptProps => React.useContext(transcriptContext())!
/** How a message of the transcript is getting to the conversation's channel chat; undefined for one that does not go there. */
function useDelivery(message: AiMessage | undefined): DeliveryView | undefined {
  const { conversationId, deliveries } = useTranscript()
  const id = deliveries && conversationId && message ? deliveryOf(conversationId, message) : undefined
  return id ? deliveries!.states.get(id) : undefined
}

/** The running sweep over a title; a no-op with reduced motion (CSS). */
export function Shimmer({ active, children }: { active: boolean; children: ReactNode }): ReactElement {
  return <span className={`assistant-shimmer${active ? ' is-active' : ''}`}>{children}</span>
}

/**
 * The one 24px row of the process: [icon] title · summary. Tertiary at rest, secondary on hover; an expandable row's icon
 * becomes a chevron on hover and while open. The accessory (Open in Trajectory) sits outside the toggle.
 */
export function DisclosureRow({ icon, title, summary, suffix, open, expandable, onToggle, running = false, accessory, className, children, label }: {
  icon: ReactNode; title: ReactNode; summary?: ReactNode; suffix?: ReactNode; open: boolean; expandable: boolean; onToggle?(): void; running?: boolean
  accessory?: ReactNode; className?: string; children?: ReactNode; label?: string
}): ReactElement {
  const leading = <span className="assistant-row-leading" aria-hidden="true">
    <span className="assistant-row-icon">{icon}</span>
    {expandable && <ChevronRight className="assistant-row-chevron" />}
  </span>
  const content = <Shimmer active={running}><span className="assistant-row-title">{title}</span>{summary ? <span className="assistant-row-summary"><span aria-hidden="true"> · </span>{summary}</span> : null}{suffix}</Shimmer>
  return <div className={`assistant-row${open ? ' is-open' : ''}${className ? ` ${className}` : ''}`}>
    <div className="assistant-row-header">
      {expandable
        ? <div role="button" tabIndex={0} className="assistant-row-head" aria-expanded={open} aria-label={label} onClick={onToggle} onKeyDown={event => { if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); onToggle?.() } }}>{leading}{content}</div>
        : <div className="assistant-row-head is-static">{leading}{content}</div>}
      {accessory}
    </div>
    {open && children && <div className="assistant-row-body">{children}</div>}
  </div>
}

/** The send time of a message: the time today, else date and time, in the user's date and clock preferences. */
export function formatSendTime(ts: number, dateFormat: string, timeFormat: '24h' | '12h', now = new Date()): { label: string; full: string } {
  const date = new Date(ts)
  if (!Number.isFinite(date.getTime())) return { label: '', full: '' }
  const iso = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  const formattedDate = formatIsoDateByPattern(iso, dateFormat)
  const time = new Intl.DateTimeFormat(api.ui.language(), { hour: timeFormat === '12h' ? 'numeric' : '2-digit', minute: '2-digit', hour12: timeFormat === '12h' }).format(date)
  const full = `${formattedDate} · ${time}`
  return { label: date.toDateString() === now.toDateString() ? time : full, full }
}

/** Copies through the clicked element's own document (the controller document is hidden and cannot own clipboard focus). */
export async function copyText(content: string, owner: Document): Promise<boolean> {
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

function CopyButton({ text }: { text: string }): ReactElement {
  const [copied, setCopied] = React.useState(false)
  return <button type="button" className="assistant-copy-btn" title={uiText('auto.26902efda37d')} aria-label={uiText('auto.26902efda37d')} onClick={event => {
    void copyText(text, event.currentTarget.ownerDocument).then(done => { if (!done) return; setCopied(true); setTimeout(() => setCopied(false), 1500) })
  }}>{copied ? <Check className="assistant-copy-icon" /> : <Copy className="assistant-copy-icon" />}</button>
}

function SendTime({ ts }: { ts?: number }): ReactElement | null {
  const dateFormat = React.useSyncExternalStore(api.subscribe, () => api.getState().dateFormat)
  const timeFormat = React.useSyncExternalStore(api.subscribe, () => api.getState().timeFormat)
  if (ts == null) return null
  const formatted = formatSendTime(ts, dateFormat, timeFormat)
  if (!formatted.full) return null
  return <time className="assistant-msg-time" dateTime={new Date(ts).toISOString()} title={formatted.full}>{formatted.label}</time>
}

/** A sent message of plain lines (no block or inline Markdown that renders wider than its source), whose bubble can hug its text. */
export const plainLines = (content: string): boolean => !/[`$|<]|!\[|\[\[|^\s*(#{1,6}\s|>|[-*+]\s|\d+[.)]\s|-{3,}\s*$|={3,}\s*$)|^( {4}|\t)/m.test(content)

/** The emoji people put on a message in Telegram or WhatsApp. */
function Reactions({ message }: { message: AiMessage }): ReactElement | null {
  if (!message.reactions?.length) return null
  return <div className="assistant-reactions">{message.reactions.map(reaction => <span key={reaction.by} title={reaction.name ?? reaction.by}>{reaction.emoji}</span>)}</div>
}

/** The user's message: attachments above, the borderless bubble hugging plain text, copy and time on hover. */
function UserRow({ message, navIndex }: { message: AiMessage; navIndex?: number }): ReactElement {
  const { searchIndex, searchCurrent, showTimestamps, deliveries } = useTranscript()
  const delivery = useDelivery(message)
  const content = message.displayContent ?? message.content
  const fit = plainLines(content)
  const index = searchIndex.get(message)
  return <div className={`assistant-msg mine${index !== undefined && index === searchCurrent ? ' is-search-current' : ''}`} data-nav-turn={navIndex} data-search-index={index}>
    <MessageAttachments files={message.attachmentFiles} />
    {content && <div className={`assistant-bubble${fit ? ' is-fit' : ''}`}>{fit && <span className="assistant-bubble-sizer" aria-hidden="true">{content}</span>}<div className="assistant-bubble-md"><MessageMarkdown value={content} className="assistant-message-markdown" /></div></div>}
    <Reactions message={message} />
    <DeliveryNote view={delivery} deliveries={deliveries} />
    {content && <div className="assistant-msg-meta"><CopyButton text={content} />{showTimestamps && <SendTime ts={message.ts} />}{message.edited && <span className="assistant-delivery-mark">{uiText('assistant.message.edited')}</span>}<DeliveryMark view={delivery} /></div>}
  </div>
}

/** A reply of the model, outside the fold, rendered as a Markdown surface; the question card of an asking message follows it. */
function ReplyRow({ block }: { block: ReplyData }): ReactElement {
  const { searchIndex, searchCurrent, questionStates, busy, questionFocus, onAnswer, deliveries } = useTranscript()
  const { message } = block
  const delivery = useDelivery(message)
  const content = message.displayContent ?? message.content
  const index = searchIndex.get(message)
  const question = message.question
  const state = question ? questionStates.get(question.id) : undefined
  return <div className={`assistant-msg theirs assistant-reply${index !== undefined && index === searchCurrent ? ' is-search-current' : ''}`} data-search-index={index}>
    <MessageAttachments files={message.attachmentFiles} />
    {content && <div className="assistant-bubble"><div className="assistant-bubble-md"><MessageMarkdown value={content} className="assistant-message-markdown" live={block.live} /></div></div>}
    {question && state && <QuestionCard question={question} state={state} readOnly={busy} focus={questionFocus} onAnswer={option => onAnswer(question.id, option)} />}
    <Reactions message={message} />
    <DeliveryNote view={delivery} deliveries={deliveries} />
  </div>
}

const ERROR_TITLES: Record<string, string> = {
  TURN_STEP_LIMIT: 'assistant.failure.stepLimit', TURN_TIMEOUT: 'assistant.failure.timeout', TURN_CALL_LIMIT: 'assistant.failure.callLimit',
  AI_REQUEST_TOO_LARGE: 'assistant.failure.tooLarge', PROVIDER_BUSY: 'assistant.failure.busy',
  BUDGET_PAUSED: 'assistant.utility.budgetReached'
}

/** The code and readable message of a failure: `CODE: message` (a refused tool or a turn limit) or plain text. */
export function describeFailure(message: AiMessage): { code?: string; text: string; raw: string } {
  const raw = cleanErrorMessage(message.failure ?? message.content)
  const coded = /^([A-Z][A-Z0-9_]{2,}):\s*([\s\S]*)$/.exec(raw)
  const code = message.failureCode ?? coded?.[1]
  const text = coded ? coded[2] : raw
  return { code, text: text.length > 500 ? `${text.slice(0, 320)}…` : text, raw }
}

/** The failure that ended a turn: red state dot, title, message, code chip, technical details folded. */
function ErrorCard({ block }: { block: ErrorData }): ReactElement {
  const { code, text, raw } = describeFailure(block.message)
  const title = code && ERROR_TITLES[code] ? uiText(ERROR_TITLES[code]) : uiText('assistant.failure.title')
  const { deliveries } = useTranscript(), delivery = useDelivery(block.message)
  return <div className="assistant-error-card" role="alert">
    <span className="assistant-state-dot is-error" aria-hidden="true" />
    <div className="assistant-error-card-body">
      <strong>{title}</strong>
      <p>{text}</p>
      {raw !== text && <details><summary>{uiText('assistant.notice.details')}</summary><pre>{raw}</pre></details>}
      <DeliveryNote view={delivery} deliveries={deliveries} />
    </div>
    {code && <span className="assistant-badge is-error">{code}</span>}
  </div>
}

/** A model request being tried again: attempt, limit and the seconds until the next try. */
function RetryRow({ retry }: { retry: RetryNotice }): ReactElement {
  const ref = React.useRef<HTMLDivElement>(null)
  const now = useNow(ref, true)
  const seconds = Math.max(0, Math.ceil((retry.until - now) / 1000))
  return <div className="assistant-row assistant-retry-row" ref={ref} role="status">
    <div className="assistant-row-header"><div className="assistant-row-head is-static"><span className="assistant-row-leading" aria-hidden="true"><span className="assistant-row-icon"><Retry /></span></span>
      <span className="assistant-row-title">{uiText('assistant.run.retrying', { attempt: retry.attempt, max: retry.max })}</span>
      {seconds > 0 && <span className="assistant-row-summary"><span aria-hidden="true"> · </span>{uiText('assistant.tool.duration', { seconds })}</span>}</div></div>
  </div>
}

/** "Working for 12s ···" under a running turn, until its footer replaces it. */
function TailRow({ startedAt, phase }: { startedAt?: number; phase: 'thinking' | 'working' }): ReactElement {
  const ref = React.useRef<HTMLDivElement>(null)
  const now = useNow(ref, true)
  const duration = startedAt !== undefined ? formatWorkDuration(now - startedAt) : undefined
  const text = duration ? uiText(phase === 'working' ? 'assistant.activity.workingFor' : 'assistant.run.thinkingFor', { duration }) : uiText(phase === 'working' ? 'assistant.activity.working' : 'auto.d08d8da0b3e1')
  return <div className="assistant-tail" ref={ref} role="status"><Shimmer active>{text}</Shimmer><span className="assistant-tail-dots" aria-hidden="true">···</span></div>
}

/** "Worked for 1m 12s" with the chevron that folds every process group of the turn (replies stay). */
function TurnControl({ turn, open, onToggle }: { turn: TurnData; open: boolean; onToggle(): void }): ReactElement {
  const duration = turn.startedAt !== undefined && turn.endedAt !== undefined ? formatWorkDuration(turn.endedAt - turn.startedAt) : undefined
  const label = duration ? uiText('assistant.activity.workedFor', { duration }) : uiText('assistant.activity.worked')
  return <div className={`assistant-turn-control${open ? ' is-open' : ''}`}>
    <button type="button" className="assistant-turn-control-button" aria-expanded={open} onClick={onToggle}>
      <span className="assistant-turn-control-label">{label}</span>
      <ChevronDown className="assistant-turn-control-chevron" />
    </button>
  </div>
}

/** A group's title: its top three categories ("Read files, ran commands and edited files"), or the live category and detail. */
export function groupTitle(categories: ReadonlyArray<{ category: ProcessCategory }>): string {
  const labels = categories.slice(0, 3).map(({ category }) => uiText(`assistant.process.done.${category}`))
  if (!labels.length) return uiText('assistant.process.done.thinking')
  const lower = (label: string) => label.charAt(0).toLocaleLowerCase() + label.slice(1)
  if (labels.length === 1) return labels[0]
  if (labels.length === 2) return uiText('assistant.process.joinTwo', { first: labels[0], second: lower(labels[1]) })
  const title = [labels[0], ...labels.slice(1).map(lower)].join(uiText('assistant.process.comma'))
  return categories.length > 3 ? uiText('assistant.process.more', { title }) : title
}

function ProcessGroup({ group, turn }: { group: ProcessGroupData; turn: TurnData }): ReactElement {
  const [open, setOpen] = React.useState(false)
  const live = liveRow(group, turn.running)
  const running = turn.running && !group.closed
  const categories = React.useMemo(() => groupCategories(group.rows), [group.rows])
  const liveTitle = running ? live ? `${uiText(`assistant.process.active.${toolCategory(live.name)}`)}${toolDetail(live.name, live.call?.arguments ?? live.step?.arguments) ? ` · ${toolDetail(live.name, live.call?.arguments ?? live.step?.arguments)}` : ''}` : uiText('assistant.process.active.thinking') : groupTitle(categories)
  const title = useHeld(liveTitle)
  const Icon = categoryIcon(running && live ? toolCategory(live.name) : categories[0]?.category ?? 'thinking')
  return <DisclosureRow className="assistant-group" icon={<Icon />} title={title} open={open} expandable onToggle={() => setOpen(value => !value)} running={running} label={title}>
    <div className="assistant-group-rows">{group.rows.map(row => row.kind === 'reasoning' ? <ReasoningRow key={row.key} row={row} /> : <ToolRow key={row.key} row={row} turnRunning={turn.running} />)}</div>
  </DisclosureRow>
}

/** The model's reasoning: "Thought" and the first line of its last paragraph; opened, its text as compact Markdown. */
function ReasoningRow({ row }: { row: ReasoningRowData }): ReactElement {
  const [open, setOpen] = React.useState(false)
  const preview = React.useMemo(() => {
    const paragraphs = row.text.split(/\n[\t ]*\n/).map(part => part.replace(/\*\*/g, '').trim()).filter(Boolean)
    return oneLine(paragraphs.at(-1)?.split('\n')[0] ?? '')
  }, [row.text])
  const ThinkingIcon = categoryIcon('thinking')
  return <DisclosureRow className="assistant-reasoning" icon={<ThinkingIcon />} title={uiText('assistant.process.thought')} summary={preview} open={open} expandable onToggle={() => setOpen(value => !value)} label={uiText('assistant.process.thought')}>
    <div className="assistant-reasoning-body"><MessageMarkdown value={row.text} className="assistant-reasoning-markdown" /></div>
  </DisclosureRow>
}

/** One tool call: [icon] verb detail · summary [+N −M]; opened, its own card; nested activity one step in. */
function ToolRow({ row, turnRunning, nested = false }: { row: ToolRowData; turnRunning: boolean; nested?: boolean }): ReactElement {
  const { conversationId, onOpenStep, onStop } = useTranscript()
  const [open, setOpen] = React.useState(false)
  const args = row.call?.arguments ?? row.step?.arguments ?? {}
  const running = toolRunning(row, turnRunning)
  const parsed = React.useMemo(() => parseToolResult(row.result?.content), [row.result?.content])
  const failed = row.step?.state === 'failed' || (parsed !== undefined && !parsed.ok)
  const cancelled = row.step?.state === 'cancelled'
  const diff = React.useMemo(() => callDiff(row.name, args), [row.name, args])
  const totals = diff ? diffTotals(diff) : undefined
  const file = toolFile(row.name, args)
  const detail = toolDetail(row.name, args)
  const category = toolCategory(row.name)
  const Icon = failed ? Warning : categoryIcon(category)
  const canOpenFile = file && !file.startsWith('/') && !file.startsWith('~') && !file.split('/').includes('..') && /\.[^/]+$/.test(file)
  const title = <>
    <span>{toolTitle(row.name, running)}</span>
    {canOpenFile ? <> <span role="link" tabIndex={0} className="assistant-row-file" title={file} onClick={event => { event.preventDefault(); event.stopPropagation(); openFileFrom(file, event) }} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); openFileFrom(file, event) } }}>{file.split('/').at(-1)}</span></>
      : detail ? <> <span className={`assistant-row-detail${category === 'commands' || category === 'search' ? ' is-code' : ''}`} title={detail}>{detail}</span></> : null}
  </>
  const summary = row.step?.state === 'approval' ? uiText('assistant.activity.approval') : cancelled ? uiText('assistant.tool.cancelled') : toolSummary(row.name, parsed) || undefined
  const suffix = totals && (totals.added || totals.removed) ? <span className="assistant-row-totals"><span className="is-add">+{totals.added}</span><span className="is-del">−{totals.removed}</span></span> : null
  const callId = row.call?.id ?? row.step?.callId ?? row.result?.toolCallId
  const accessory = onOpenStep && conversationId && callId && !nested ? <button type="button" className="assistant-row-action" aria-label={uiText('assistant.tool.openTrajectory')} data-tooltip={uiText('assistant.tool.openTrajectory')} onClick={() => onOpenStep(row.runId ?? row.step?.runId, callId)}><Trajectory /><span>{uiText('assistant.tool.openTrajectoryShort')}</span></button> : undefined
  return <DisclosureRow className={`assistant-tool${failed ? ' is-failed' : ''}${nested ? ' is-nested' : ''}`} icon={<Icon />} title={title} summary={summary} suffix={suffix} open={open} expandable onToggle={() => setOpen(value => !value)} running={running} accessory={accessory} label={`${toolTitle(row.name, running)} ${file || detail}`.trim()}>
    <ToolBody row={row} running={running} parsed={parsed} diff={diff} />
    {running && <button type="button" className="assistant-card-stop" onClick={onStop}><Stop />{uiText('assistant.activity.stop')}</button>}
    {row.children.length > 0 && <div className="assistant-tool-children">{row.children.map(child => <ToolRow key={child.key} row={child} turnRunning={turnRunning} nested />)}</div>}
  </DisclosureRow>
}

function ToolBody({ row, running, parsed, diff }: { row: ToolRowData; running: boolean; parsed: ReturnType<typeof parseToolResult>; diff: ReturnType<typeof callDiff> }): ReactElement | null {
  const { conversationId } = useTranscript()
  const args = row.call?.arguments ?? row.step?.arguments ?? {}
  const renderer = toolRenderer(row.name)
  const live = useActivityOutput(conversationId ?? '', running && renderer === 'terminal' ? row.step?.outputRef : undefined, row.step?.timestamp ?? 0)
  if (renderer === 'terminal') {
    const command = String(args.command ?? args.cmd ?? row.name)
    const result = parseTerminal(parsed, row.step?.result)
    const lines = parsed ? result.lines : live.text ? parseTerminal({ ok: true, value: live.text, text: live.text }).lines : []
    return <TerminalCard command={command} lines={lines} exitCode={result.exitCode} durationMs={result.durationMs} cancelled={result.cancelled || row.step?.state === 'cancelled'} running={running}
      footer={running && live.text && !live.done ? <button type="button" className="assistant-card-more" disabled={live.pending} onClick={live.more}>{uiText(live.pending ? 'assistant.activity.loading' : 'assistant.activity.more')}</button> : undefined} />
  }
  if (parsed && !parsed.ok) return <InOutCard input={JSON.stringify(args, null, 2)} output={parsed.error ? `${parsed.error.code}: ${parsed.error.message}` : parsed.text} failed />
  if (renderer === 'diff' && diff) return <DiffCard rows={diff} />
  if (renderer === 'read' && parsed) { const lines = readLines(parsed.text); if (lines.length) return <ReadCard lines={lines} total={readTotal(parsed.text, lines.length)} /> }
  if (renderer === 'list' && parsed) { const { count, lines } = listLines(row.name, parsed.text); return <ListCard count={count} lines={lines} /> }
  if (renderer === 'text' && parsed) return <TextCard text={parsed.text} />
  const output = parsed?.text ?? (row.step?.result !== undefined ? JSON.stringify(row.step.result, null, 2) : undefined)
  const input = renderer === 'valley' && args.input !== undefined ? JSON.stringify(args.input, null, 2) : JSON.stringify(args, null, 2)
  if (!output && (input === '{}' || !input)) return running ? null : <div className="assistant-card-note">{uiText('assistant.tool.noOutput')}</div>
  return <InOutCard input={input} output={output} />
}

/** The meta row of the reply that ends a turn: copy · Usage chip · time, and the quiet Stopped tag of a stopped turn. */
function TurnFooter({ turn, latest }: { turn: TurnData; latest: boolean }): ReactElement | null {
  const { stats, messages, showTimestamps } = useTranscript()
  const delivery = useDelivery(turn.end)
  const index = turn.end ? messages.indexOf(turn.end) : turn.user ? messages.indexOf(turn.user) : -1
  const usage = index >= 0 ? messageTurnFor(stats, messages, index) : undefined
  if (!turn.copyText && !usage && !turn.stopped && !turn.end) return null
  return <div className={`assistant-msg-meta assistant-turn-footer${latest ? ' is-latest' : ''}`}>
    {turn.copyText && <CopyButton text={turn.copyText} />}
    <TurnUsageChip turn={usage} />
    {showTimestamps && <SendTime ts={turn.end?.ts} />}
    <DeliveryMark view={delivery} />
    {turn.stopped && <span className="assistant-stopped-tag" role="status">{uiText('assistant.run.stopped')}</span>}
  </div>
}

function TurnView({ turn, latest }: { turn: TurnData; latest: boolean }): ReactElement {
  const { busy, phase, retry } = useTranscript()
  // A finished turn folds its process; a stopped or failed one keeps it open. A running turn shows its groups and no control.
  const [processOpen, setProcessOpen] = React.useState(turn.stopped || turn.failed)
  const wasRunning = React.useRef(turn.running)
  React.useEffect(() => {
    if (wasRunning.current && !turn.running) setProcessOpen(turn.stopped || turn.failed)
    wasRunning.current = turn.running
  }, [turn.running, turn.stopped, turn.failed])
  const showControl = !turn.running && turn.hasProcess
  const showProcess = turn.running || !showControl || processOpen
  return <section className={`assistant-turn${turn.running ? ' is-running' : ''}`} data-turn={turn.key} data-nav-owner={turn.navIndex}>
    {turn.user && <UserRow message={turn.user} navIndex={turn.navIndex} />}
    {showControl && <TurnControl turn={turn} open={processOpen} onToggle={() => setProcessOpen(value => !value)} />}
    {turn.blocks.map(block => block.kind === 'group' ? (showProcess ? <ProcessGroup key={block.key} group={block} turn={turn} /> : null)
      : block.kind === 'reply' ? <ReplyRow key={block.key} block={block} />
        : <ErrorCard key={block.key} block={block} />)}
    {turn.running && retry && <RetryRow retry={retry} />}
    {turn.running && busy && <TailRow startedAt={turn.startedAt} phase={phase} />}
    {!turn.running && <TurnFooter turn={turn} latest={latest} />}
  </section>
}

function formatTokens(value: number | null | undefined): string | undefined {
  if (value == null) return undefined
  return value >= 1000 ? `${(value / 1000).toFixed(value >= 10000 ? 0 : 1)}K` : String(value)
}

/** "Context compacted · summarized 42 messages · 18K → 6K tokens"; opened, the summary the model now reads instead. */
function CompactionRow({ item }: { item: CompactionData }): ReactElement {
  const [open, setOpen] = React.useState(false)
  const { record } = item
  const running = record.outcome === undefined && record.endedAt === undefined
  const failed = record.outcome === 'failed'
  const title = uiText(running ? 'assistant.compaction.running' : failed ? 'assistant.compaction.failed' : record.outcome === 'cancelled' ? 'assistant.compaction.cancelled' : 'assistant.compaction.done')
  const before = formatTokens(record.contextBefore), after = formatTokens(record.contextAfter)
  const parts = [
    record.summarized ? countText('assistant.compaction.summarized', record.summarized) : '',
    record.trimmed ? countText('assistant.compaction.trimmed', record.trimmed) : '',
    before && after ? uiText('assistant.compaction.tokens', { before, after }) : ''
  ].filter(Boolean)
  const body = failed ? record.error : record.summary
  return <DisclosureRow className={`assistant-compaction${failed ? ' is-failed' : ''}`} icon={failed ? <Warning /> : <Shrink />} title={title} summary={parts.join(' · ') || undefined} open={open} expandable={Boolean(body)} onToggle={() => setOpen(value => !value)} running={running} label={title}>
    {body && (failed ? <div className="assistant-card-note">{body}</div> : <div className="assistant-reasoning-body"><MessageMarkdown value={body} className="assistant-reasoning-markdown" /></div>)}
  </DisclosureRow>
}

/** The plan of a planning conversation: its files, then Refine plan / Yes, implement it while it waits for review. */
function PlanCard({ plan }: { plan: PlanCardData }): ReactElement {
  const { busy, onOpenPlanFile, onRefinePlan, onImplementPlan, conversationId, deliveries } = useTranscript()
  const reviewing = plan.status === 'review' && !busy
  const shown = plan.id && plan.revision && conversationId ? planDelivery(conversationId, plan.id, plan.revision) : undefined
  const delivery = shown && reviewing ? deliveries?.states.get(shown) ?? deliveries?.states.get(`${shown}:valley`) : undefined
  return <div className="assistant-plan-review" role="group" aria-label={uiText('assistant.plan.review')}>
    <div className="assistant-plan-head"><ClipboardList /><span>{uiText(plan.status === 'approved' ? 'assistant.plan.approved' : plan.status === 'changes' ? 'assistant.plan.changesRequested' : 'assistant.plan.review')}</span></div>
    {plan.directory && <div className="assistant-plan-files">{['plan.md', 'tasks.md', 'acceptance.md', 'decisions.md'].map(name => <button type="button" className="assistant-plan-file" key={name} onClick={event => onOpenPlanFile?.(`${plan.directory}/${name}`, event)}>{name}</button>)}</div>}
    {reviewing && <div className="assistant-plan-actions">
      <button type="button" className="assistant-btn assistant-btn-ghost" onClick={onRefinePlan}>{uiText('assistant.plan.change')}</button>
      <button type="button" className="assistant-btn" onClick={onImplementPlan}>{uiText('assistant.plan.implement')}</button>
    </div>}
    <DeliveryNote view={delivery} deliveries={deliveries} />
  </div>
}

/** The quiet line for a harmless command outcome ("Nothing older to compact yet.", "Copied…"): never saved, gone when typing. */
function NoticeRow({ text }: { text: string }): ReactElement {
  return <div className="assistant-command-notice" role="status"><Info />{text}</div>
}

/**
 * The conversation between the header and the composer: one section per turn (user message, turn control, process groups,
 * replies, footer), compaction markers between turns, the plan card and the command notice at the end. Everything is drawn
 * in the host ScrollPanel's content, so text and rows scroll together; folded rows render nothing below their header, which
 * unmounts the Markdown widgets inside them.
 */
export function Transcript(props: TranscriptProps): ReactElement {
  const { items, plan, notice } = props
  let latestTurn = -1
  items.forEach((item, index) => { if (item.kind === 'turn') latestTurn = index })
  const Ctx = transcriptContext()
  return <Ctx.Provider value={props}>
    {items.map((item, index) => item.kind === 'turn' ? <TurnView key={item.key} turn={item} latest={index === latestTurn} /> : <CompactionRow key={item.key} item={item} />)}
    {plan && <PlanCard plan={plan} />}
    {notice && <NoticeRow text={notice} />}
  </Ctx.Provider>
}

export type { ActivityStep }
