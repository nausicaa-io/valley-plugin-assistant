import { ErrorNotice } from './Preferences'
import { MessageAttachments } from './media/MessageAttachments'
import { route } from './router'
import { SlashMenu, slashOptionId } from './composer/SlashMenu'
import { completion, filterMenu, menuEntries, nameMatches, resolveCommand, type MenuEntry } from './commands/registry'
import { CommandNotice, CommandRefused, runAppCommand } from './composer/appCommands'
import { useCommandMenu } from './composer/useCommandMenu'
import { useFenceSync } from './composer/fenceSync'
import { modelValue, parseModelValue, supportedEfforts } from './models'
import { contextWindowUsage, modelContextWindow } from './contextUsage'
import { useToolActivity, ToolActivityRow, toolPresentation, ActivityLabel, WorkDuration, type ActivityStep } from './ToolActivity'
import { formatIsoDateByPattern } from '@valley/plugin-sdk/datePattern'
import { React, api } from './runtime'
import type { FC } from 'react'
import type { MainWorkspaceViewProps, UiMenuItem } from '@valley/plugin-sdk'
import type { AiMessage, AiToolCall, ReasoningEffort } from './types'
import type { PermissionRequest } from '@valley/plugin-sdk/guard/types'
import { assetUrlForRelPath } from '@valley/plugin-sdk/fileTypes'
import { usePluginSetting, useAssistant, useChannels } from './hooks'
import {
  Chat, Steer, Queue, ReadBook, ArrowDown, ReturnKey,
  Pencil,
  Plus,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Folder,
  Hand,
  Stop,
  Telegram,
  ThumbDown,
  ThumbUp,
  Trajectory,
  WhatsApp,
  X,
  Search,
  ChevronUp,
  ChevronDown
} from './icons'
import type { InboundAttachment } from './types'
import { uiText } from './localization'
import { LuSettings } from './settingsIcons'
import { fileOpenHandlers } from './tabs'
import { TrajectoryView } from './trajectory/TrajectoryView'
import { QuestionCard, questionCardStates, type QuestionFocus } from './QuestionCard'
import { STEP_SEGMENT_ID } from './trajectory/StepInspector'
import { ConversationChip, conversationChipShown, TurnUsageChip } from './trajectory/ConversationStats'
import { useConversationStats } from './trajectory/client'
import { messageTurnFor } from './trajectory/stats'
import type { TrajectoryTurnUsage } from './trajectory/types'
import { useMessageRatings, type MessageRating } from './ratings'
import { MessageNavigator, NAVIGATOR_MIN_WIDTH, jumpToMessage, navigatorItems, useReadingIndex } from './MessageNavigator'

/** Unsupported formats remain downloadable file attachments. */
function attachmentKind(file: File): InboundAttachment['kind'] | null {
  if (file.type.startsWith('image/')) return 'image'
  if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) return 'pdf'
  if (file.type.startsWith('audio/')) return 'audio'
  return 'file'
}

/** Where a picked/dropped attachment is written when Chat settings name no folder. */
export const DEFAULT_ATTACH_INBOX = '.valley/plugins/data/assistant/attachment'

/** Read a File's bytes as a base64 string (no data-URL prefix). */
function fileToBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '')
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
}

type ApprovalAction = 'allow-once' | 'skip' | 'always-allow' | 'always-ask' | 'block'

/** The Guard approval card — one prompt, the full button set (C4.4). */
const ApprovalCard: FC<{ request: PermissionRequest; onRespond: (a: ApprovalAction) => void }> = ({ request, onRespond }) => {
  const targetLabel = request.target.path ?? request.target.id ?? request.actionLabel
  let args = ''
  try {
    args = JSON.stringify(request.argsPreview, null, 2)
  } catch {
    args = String(request.argsPreview)
  }
  return (
    <div className="assistant-approval">
      <div className="assistant-approval-text">
        {uiText('auto.3ad0e3698278')}{' '}<code>{request.actionLabel}</code>
        {targetLabel !== request.actionLabel && <span className="assistant-approval-target"> · {targetLabel}</span>}?
      </div>
      <div className="assistant-approval-actions">
        <button className="assistant-btn" onClick={() => onRespond('allow-once')}>
          <Check className="" /> {uiText('auto.c551e6cf17a5')}</button>
        <button className="assistant-btn assistant-btn-ghost" onClick={() => onRespond('skip')}>
          <X className="" /> {uiText('auto.3da474537ac3')}</button>
        {request.canRememberApproval && (
          <button className="assistant-btn assistant-btn-ghost" onClick={() => onRespond('always-allow')}>
            {uiText('auto.611a1cce4ffe')}</button>
        )}
        <button className="assistant-btn assistant-btn-ghost" onClick={() => onRespond('always-ask')}>
          {uiText('auto.065b047a8bc3')}</button>
        <button className="assistant-btn assistant-btn-ghost assistant-btn-danger" onClick={() => onRespond('block')}>
          {uiText('auto.08991ac33209')}</button>
      </div>
      {(args && args !== '{}' && args !== 'undefined') && (
        <details className="assistant-approval-details">
          <summary>{uiText('auto.dc3decbb9384')}</summary>
          <pre className="assistant-approval-args">{args}</pre>
          {request.diffPreview && <pre className="assistant-approval-args">{request.diffPreview}</pre>}
        </details>
      )}
    </div>
  )
}

interface ActivityEntry {
  step?: ActivityStep
  message?: AiMessage
  runId?: string
  call?: AiToolCall
  result?: AiMessage
}

export type RenderItem =
  | { kind: 'message'; message: AiMessage }
  | { kind: 'activity'; entries: ActivityEntry[]; startedAt?: number; endedAt?: number }

export function buildRenderItems(messages: AiMessage[], steps: ActivityStep[] = []): RenderItem[] {
  const items: RenderItem[] = []
  let i = 0
  while (i < messages.length) {
    const message = messages[i]
    if (message.role === 'system') {
      i += 1
      continue
    }

    if (message.role === 'assistant' && message.toolCalls?.length) {
      if (message.content.trim()) {
        items.push({ kind: 'message', message })
      }

      const callIds = new Set(message.toolCalls.map((call) => call.id))
      const results: AiMessage[] = [], asked: AiMessage[] = []
      let j = i + 1
      // A question `ask_user` shows is saved while the call runs, before its result: it follows the call's work row.
      while (j < messages.length && (messages[j].role === 'tool' || (messages[j].role === 'assistant' && messages[j].question && !messages[j].toolCalls?.length))) {
        if (messages[j].role !== 'tool') { asked.push(messages[j]); j += 1; continue }
        const toolCallId = messages[j].toolCallId
        if (toolCallId && !callIds.has(toolCallId)) break
        results.push(messages[j])
        j += 1
      }

      const usedResults = new Set<AiMessage>()
      const entries: ActivityEntry[] = message.toolCalls.map((call) => {
        const result =
          results.find((r) => r.toolCallId === call.id && !usedResults.has(r)) ??
          results.find((r) => r.name === call.name && !usedResults.has(r))
        if (result) usedResults.add(result)
        return { call, result, runId: message.activityRunId }
      })
      results.filter((result) => !usedResults.has(result)).forEach((result) => entries.push({ result }))
      items.push({ kind: 'activity', entries })
      for (const message of asked) items.push({ kind: 'message', message })
      i = j
      continue
    }

    if (message.role === 'tool') {
      items.push({ kind: 'activity', entries: [{ result: message }] })
      i += 1
      continue
    }

    items.push({ kind: 'message', message })
    i += 1
  }
  const grouped: RenderItem[] = []
  let turn: RenderItem[] = []
  const used = new Set<ActivityStep>()
  const flush = (nextTime = Infinity): void => {
    if (!turn.length) return
    const entries: ActivityEntry[] = []
    const final = [...turn].reverse().find(item => item.kind === 'message' && item.message.role === 'assistant' && !item.message.toolCalls?.length)
    // The opening line (text written before the first tool call) stays above the work block; later text between tools stays inside it.
    const first = turn.find(item => item.kind !== 'message' || item.message.role !== 'user')
    const opening = first?.kind === 'message' && first.message.role === 'assistant' && first.message.toolCalls?.length && first !== final ? first : undefined
    const runIds = new Set(turn.flatMap(item => item.kind === 'message' ? [item.message.activityRunId] : item.entries.map(entry => entry.runId ?? entry.result?.activityRunId)).filter(Boolean))
    const firstTime = turn.find(item => item.kind === 'message' && item.message.role === 'user')
    const start = firstTime?.kind === 'message' ? firstTime.message.ts ?? 0 : 0
    for (const item of turn) {
      if (item.kind === 'message' && item.message.role === 'user') grouped.push(item)
      else if (item.kind === 'message' && item !== final && item !== opening) entries.push({ message: item.message })
      else if (item.kind === 'activity') for (const entry of item.entries) {
        const step = steps.find(step => step.callId === (entry.call?.id ?? entry.result?.toolCallId) && (!(entry.runId ?? entry.result?.activityRunId) || step.runId === (entry.runId ?? entry.result?.activityRunId)))
        if (step) used.add(step)
        entries.push({ ...entry, step })
      }
    }
    for (const step of steps) {
      if (used.has(step) || steps.some(parent => parent.runId === step.runId && parent.callId === step.parentCallId) || (step.name === 'turn' && step.state !== 'failed')) continue
      if (runIds.has(step.runId) || (step.startedAt >= start && step.startedAt < nextTime)) {
        used.add(step); entries.push({ step })
      }
    }
    const turnSteps = steps.filter(step => runIds.has(step.runId) || (!runIds.size && step.startedAt >= start && step.startedAt < nextTime))
    const roots = turnSteps.filter(step => step.name === 'turn' && !step.parentCallId)
    const timestamps = turn.flatMap(item => item.kind === 'message' ? [item.message.ts] : item.entries.map(entry => entry.result?.ts)).filter((time): time is number => time != null && Number.isFinite(time))
    const starts = roots.length ? roots.map(step => step.startedAt) : [...timestamps, ...turnSteps.map(step => step.startedAt)]
    const ends = roots.length ? roots.filter(step => step.state !== 'running' && step.state !== 'approval').map(step => step.timestamp) : [...timestamps, ...turnSteps.map(step => step.timestamp)]
    if (opening) grouped.push(opening)
    if (entries.length) grouped.push({ kind: 'activity', entries, startedAt: starts.length ? Math.min(...starts) : undefined, endedAt: ends.length ? Math.max(...ends) : undefined })
    if (final) grouped.push(final)
    turn = []
  }
  for (const item of items) {
    if (item.kind === 'message' && item.message.role === 'user') flush(item.message.ts ?? Infinity)
    turn.push(item)
  }
  flush()
  return grouped
}

const ActivityBlock: FC<{ entries: ActivityEntry[] }> = ({ entries }) => <>{entries.map((entry, index) => {
  const name = entry.call?.name ?? entry.result?.name ?? 'tool'
  const { Icon } = toolPresentation(name)
  return <details className="assistant-activity" key={entry.call?.id ?? index}>
    <summary><Icon /><ActivityLabel name={name} args={entry.call?.arguments} running={!entry.result} /><ChevronRight className="assistant-activity-caret" /></summary>
    <div className="assistant-activity-body">
      {entry.call?.arguments && <pre className="assistant-activity-args">{JSON.stringify(entry.call.arguments, null, 2)}</pre>}
      {entry.result?.content && <pre className="assistant-activity-output">{entry.result.content}</pre>}
    </div>
  </details>
})}</>

async function copyMessageText(content: string, owner: Document): Promise<boolean> {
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

const WorkDisclosure: FC<{ summary: React.ReactNode; children: React.ReactNode }> = ({ summary, children }) => {
  const [open, setOpen] = React.useState(false)
  return <details className="assistant-activity-group" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{summary}</summary>
    {open && children}
  </details>
}

/** A sent message of plain lines (no block or inline Markdown that renders wider than its source), whose bubble can hug its text. */
export const plainLines = (content: string): boolean => !/[`$|<]|!\[|\[\[|^\s*(#{1,6}\s|>|[-*+]\s|\d+[.)]\s|-{3,}\s*$|={3,}\s*$)|^( {4}|\t)/m.test(content)

const BubbleContent: FC<{ content: string; className?: string }> = ({ content, className }) => (
  <div className="assistant-bubble-md">
    <api.ui.MarkdownView value={content} context={{}} className={className} />
  </div>
)

export { CHAT_TITLE_MAX } from './types'
import { CHAT_TITLE_MAX, clampChatTitle } from './types'

/** The centred chat title; a click, Enter or F2 renames it in place (Enter or blur saves, Escape or an empty field cancels). */
export const HeaderTitle: FC<{ title: string; editable: boolean; onRename(title: string): Promise<void> | void }> = ({ title, editable, onRename }) => {
  const [editing, setEditing] = React.useState(false)
  const [value, setValue] = React.useState(title)
  const done = React.useRef(false)
  const buttonRef = React.useRef<HTMLButtonElement | null>(null)
  const refocus = React.useRef(false)
  React.useEffect(() => { if (!editing && refocus.current) { refocus.current = false; buttonRef.current?.focus({ preventScroll: true }) } }, [editing])
  if (!editable) return <div className="assistant-page-title">{title}</div>
  const start = () => { done.current = false; setValue(title); setEditing(true) }
  const finish = (save: boolean, focus: boolean) => {
    if (done.current) return
    done.current = true
    refocus.current = focus
    setEditing(false)
    const next = clampChatTitle(value)
    if (save && next && next !== title) void Promise.resolve(onRename(next)).catch(() => {})
  }
  if (editing) return <input className="assistant-page-title assistant-page-title-input" autoFocus aria-label={uiText('assistant.header.rename')} value={value} maxLength={CHAT_TITLE_MAX} spellCheck={false}
    onFocus={event => event.currentTarget.select()}
    onChange={event => setValue(event.target.value)}
    onBlur={() => finish(true, false)}
    onKeyDown={event => {
      if (event.key === 'Enter') { event.preventDefault(); finish(true, true) }
      else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(false, true) }
    }} />
  return <button ref={buttonRef} type="button" className="assistant-page-title assistant-page-title-button" aria-label={uiText('assistant.header.rename')} data-tooltip={title} onClick={start} onKeyDown={event => { if (event.key === 'F2') { event.preventDefault(); start() } }}>{title}</button>
}

export function formatSendTime(ts: number, dateFormat: string, timeFormat: '24h' | '12h', now = new Date()): { label: string; full: string } {
  const date = new Date(ts)
  if (!Number.isFinite(date.getTime())) return { label: '', full: '' }
  const iso = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  const formattedDate = formatIsoDateByPattern(iso, dateFormat)
  const time = new Intl.DateTimeFormat(api.ui.language(), { hour: timeFormat === '12h' ? 'numeric' : '2-digit', minute: '2-digit', hour12: timeFormat === '12h' }).format(date)
  const full = `${formattedDate} · ${time}`
  return { label: date.toDateString() === now.toDateString() ? time : full, full }
}

export interface MessageRatingControl { value?: MessageRating; onRate(value: MessageRating | null): void }

/** Copy, rating and turn usage under the reply that ends a turn (copy only under the user's own), then the send time revealed on hover. */
const MessageMeta: FC<{ content: string; ts?: number; showTime: boolean; turn?: TrajectoryTurnUsage; rating?: MessageRatingControl }> = ({ content, ts, showTime, turn, rating }) => {
  const [copied, setCopied] = React.useState(false)
  const copy = React.useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    void copyMessageText(content, event.currentTarget.ownerDocument).then((copied) => {
      if (!copied) return
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    })
  }, [content])
  const dateFormat = React.useSyncExternalStore(api.subscribe, () => api.getState().dateFormat)
  const timeFormat = React.useSyncExternalStore(api.subscribe, () => api.getState().timeFormat)
  const formatted = ts == null ? null : formatSendTime(ts, dateFormat, timeFormat)
  return (
    <div className="assistant-msg-meta">
      <button
        type="button"
        className="assistant-copy-btn"
        onClick={copy}
        title={uiText('auto.26902efda37d')}
        aria-label={uiText('auto.26902efda37d')}
      >
        {copied ? <Check className="assistant-copy-icon" /> : <Copy className="assistant-copy-icon" />}
      </button>
      {rating && (['up', 'down'] as const).map(value => {
        const label = uiText(`assistant.rating.${value}`)
        const pressed = rating.value === value
        return <button key={value} type="button" className="assistant-copy-btn assistant-rate-btn" aria-pressed={pressed} title={label} aria-label={label} onClick={() => rating.onRate(pressed ? null : value)}>
          {value === 'up' ? <ThumbUp className="assistant-copy-icon" /> : <ThumbDown className="assistant-copy-icon" />}
        </button>
      })}
      <TurnUsageChip turn={turn} />
      {showTime && ts != null && formatted?.full && <time className="assistant-msg-time" dateTime={new Date(ts).toISOString()} title={formatted?.full}>{formatted?.label}</time>}
    </div>
  )
}

/** One message row: user / assistant text. */
const MessageRow: FC<{ message: AiMessage; showMeta?: boolean; copyText?: string; showTime: boolean; turn?: TrajectoryTurnUsage; rating?: MessageRatingControl; navTurn?: number; renderIndex?: number; searchCurrent?: boolean; questionCard?: React.ReactNode }> = ({
  questionCard,
  renderIndex,
  searchCurrent,
  message,
  showMeta,
  copyText,
  showTime,
  turn,
  rating,
  navTurn
}) => {
  if (message.role === 'tool') return <ActivityBlock entries={[{ result: message }]} />
  if (message.role === 'system') return null
  const mine = message.role === 'user'
  const content = message.displayContent ?? message.content
  return (
    <div className={`assistant-msg ${mine ? 'mine' : 'theirs'}${searchCurrent ? ' is-search-current' : ''}`} data-nav-turn={navTurn} data-render-index={renderIndex}>
      <MessageAttachments files={message.attachmentFiles} />
      {content && (message.error ? <ErrorNotice error={content} /> : <div className={`assistant-bubble${mine && plainLines(content) ? ' is-fit' : ''}`}>{mine && plainLines(content) && <span className="assistant-bubble-sizer" aria-hidden="true">{content}</span>}<BubbleContent content={content} className="assistant-message-markdown" /></div>)}
      {questionCard}
      {showMeta && <MessageMeta content={copyText ?? content} ts={message.ts} showTime={showTime} turn={mine ? undefined : turn} rating={mine ? undefined : rating} />}
    </div>
  )
}

/**
 * The copy + timestamp row belongs only at the *end of each assistant turn* —
 * one per response, not after every interim message. A turn ends at the last
 * assistant message before the next user message (or the conversation end); its
 * copy yields the whole turn's text. Returns, per render-item index, the joined
 * turn text (or undefined when that item is not a turn end).
 */
function turnEndCopyText(items: RenderItem[]): (string | undefined)[] {
  const out: (string | undefined)[] = items.map(() => undefined)
  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    if (it.kind !== 'message' || it.message.role !== 'assistant') continue
    let isEnd = true
    for (let j = i + 1; j < items.length; j++) {
      const nx = items[j]
      if (nx.kind === 'message' && nx.message.role === 'user') break
      if (nx.kind === 'message' && nx.message.role === 'assistant') {
        isEnd = false
        break
      }
    }
    if (!isEnd) continue
    // Gather this turn's assistant text: walk back to the previous user message.
    const parts: string[] = []
    for (let k = i; k >= 0; k--) {
      const m = items[k]
      if (m.kind === 'message' && m.message.role === 'user') break
      if (m.kind === 'message' && m.message.role === 'assistant' && (m.message.displayContent ?? m.message.content)) parts.unshift(m.message.displayContent ?? m.message.content)
    }
    if (parts.length) out[i] = parts.join('\n\n')
  }
  return out
}

/** Claude-style "the model is responding" indicator (pure-CSS, no rAF). */
const ThinkingIndicator: FC<{ phase: 'thinking' | 'working' }> = ({ phase }) => (
  <div className="assistant-run-status" role="status">
    <span className="assistant-run-label">
      {phase === 'working' ? uiText('auto.3b4dfc971393') : uiText('auto.d08d8da0b3e1')}
      <span className="assistant-think-dots" aria-hidden="true" />
    </span>
  </div>
)

function QueuedMessage({ item, onEdit, onRemove, onSteer, store }: { store: ReturnType<typeof useAssistant>['store']; item: import('./types').PendingMessage; onEdit(text: string): Promise<void>; onRemove(): Promise<void>; onSteer(): Promise<void> }): React.ReactElement {
  const [editing, setEditing] = React.useState(false)
  const [text, setText] = React.useState(item.text)
  const [error, setError] = React.useState('')
  const act = (work: Promise<void>): void => { void work.catch(error => setError(String(error))) }
  React.useEffect(() => () => store.setQueueEditing(item.id, false), [store, item.id])
  const finish = (): void => { setEditing(false); store.setQueueEditing(item.id, false) }
  const save = (): void => act(onEdit(text).then(finish))
  return <div className="assistant-queued-message">
    {editing ? <form onSubmit={event => { event.preventDefault(); save() }}>
      <textarea autoFocus aria-label={uiText('assistant.queue.edit')} value={text} onChange={event => setText(event.target.value)} />
      <button type="button" className="assistant-iconbtn" aria-label={uiText('assistant.queue.save')} onClick={save}><Check /></button>
      <button type="button" className="assistant-iconbtn" aria-label={uiText('assistant.project.cancel')} onClick={finish}><X /></button>
    </form> : <><span className="assistant-queued-text">{item.text || item.attachments?.map(attachment => attachment.fileName).join(', ')}</span>
      <button className="assistant-iconbtn" aria-label={uiText('assistant.queue.edit')} title={uiText('assistant.queue.edit')} onClick={() => { store.setQueueEditing(item.id, true); setText(item.text); setEditing(true) }}><Pencil /></button>
      <button className="assistant-iconbtn" aria-label={uiText('assistant.queue.steer')} title={uiText('assistant.queue.steer')} onClick={() => act(onSteer())}><Steer /></button>
      <button className="assistant-iconbtn" aria-label={uiText('assistant.queue.remove')} title={uiText('assistant.queue.remove')} onClick={() => act(onRemove())}><X /></button></>}
    {error && <span role="alert">{error}</span>}
  </div>
}

export const PermissionControl: FC<{ disabled?: boolean; onChanged(): void }> = ({ disabled, onChanged }) => {
  const wrapper = React.useRef<HTMLDivElement>(null)
  const [iconOnly, setIconOnly] = React.useState(false)
  React.useLayoutEffect(() => {
    const page = wrapper.current?.closest('.assistant-page')
    const Observer = page?.ownerDocument.defaultView?.ResizeObserver
    if (!page || !Observer) return
    const update = (): void => setIconOnly(page.getBoundingClientRect().width <= 460)
    update()
    const observer = new Observer(update)
    observer.observe(page)
    return () => observer.disconnect()
  }, [])
  // The host draws the access control over this wrapper and re-reads its place only when an ancestor resizes or changes
  // style; a neighbour appearing or changing width moves it without either, so the moved position is written as a style.
  React.useLayoutEffect(() => {
    const own = wrapper.current, line = own?.parentElement, View = own?.ownerDocument.defaultView
    if (!own || !line || !View?.ResizeObserver || !View.MutationObserver) return
    let left = Math.round(own.getBoundingClientRect().left)
    const follow = (): void => {
      const next = Math.round(own.getBoundingClientRect().left)
      if (next !== left) { left = next; own.style.setProperty('--assistant-perm-left', String(next)) }
    }
    const resize = new View.ResizeObserver(follow)
    const watch = (): void => { for (const child of line.children) resize.observe(child) }
    const children = new View.MutationObserver(() => { watch(); follow() })
    watch(); resize.observe(line)
    children.observe(line, { childList: true })
    return () => { resize.disconnect(); children.disconnect() }
  }, [])
  return <div className={`assistant-perm${iconOnly ? ' is-icon-only' : ''}`} ref={wrapper} onMouseDown={event => event.stopPropagation()}>
    <api.ui.AccessControl variant="compact" iconOnly={iconOnly} disabled={disabled} onChange={onChanged} />
  </div>
}

export interface ModelMenuOption { value: string; label: string }

export function modelMenuItems({ options, value, efforts, effort, onModel, onEffort, primaryCount = 6 }: {
  options: ModelMenuOption[]
  value: string
  efforts: ReasoningEffort[]
  effort?: ReasoningEffort
  onModel(value: string): void
  onEffort(value?: ReasoningEffort): void
  primaryCount?: number
}): UiMenuItem[] {
  const inline = options.length <= primaryCount + 1 ? options : options.filter((option, index) => index < primaryCount || option.value === value)
  const more = options.filter(option => !inline.includes(option))
  const model = (option: ModelMenuOption): UiMenuItem => ({ id: `model:${option.value}`, label: option.label, type: 'radio', checked: option.value === value, onSelect: () => onModel(option.value) })
  const items = inline.map(model)
  if (efforts.length) items.push({ type: 'separator' }, {
    id: 'effort', label: uiText('assistant.effort.label'),
    submenu: [undefined, ...efforts].map((level): UiMenuItem => ({ id: `effort:${level ?? 'default'}`, label: uiText(level ? `assistant.effort.${level}` : 'assistant.effort.default'), type: 'radio', checked: level === effort, onSelect: () => onEffort(level) }))
  })
  if (more.length) items.push({ type: 'separator' }, { id: 'more-models', label: uiText('assistant.composer.moreModels'), submenu: more.map(model) })
  return items
}

/** Valley's in-app menu, measured in the running app: 28px rows, 4px padding inside a 1px border, separators of 1px plus 4px above and below, at least 178px wide; a row is 8px padding, a 16px check slot and an 8px gap before its label, 8px after it, plus 22px for a submenu caret. */
const MENU = { row: 28, inset: 5, separator: 9, minWidth: 178, rowChrome: 40, caret: 22, gap: 6, margin: 8 }

/**
 * Where a host menu opens above `rect`, right edge on its right edge. A sandboxed anchor reaches the host as its bottom-left
 * point only, so the host would open the menu downward over the composer; without room above, the anchor is used after all.
 */
export function menuAboveTarget(items: UiMenuItem[], rect: { top: number; right: number }, textWidth: (text: string) => number): { x: number; y: number } | undefined {
  const rows = items.filter(item => item.type !== 'separator')
  const height = 2 * MENU.inset + rows.length * MENU.row + (items.length - rows.length) * MENU.separator
  const width = Math.max(MENU.minWidth, 2 * MENU.inset + Math.max(0, ...rows.map(item => MENU.rowChrome + Math.ceil(textWidth(item.label ?? '')) + (item.submenu?.length ? MENU.caret : 0))))
  const y = rect.top - MENU.gap - height
  return y >= MENU.margin ? { x: rect.right - width, y } : undefined
}

/** Where the menu of `items` opens above `anchor`, its labels measured in the host menu's font in the anchor's document. */
function menuAbove(items: UiMenuItem[], anchor: HTMLElement): { x: number; y: number } | undefined {
  const probe = anchor.ownerDocument.createElement('span')
  probe.style.cssText = 'position:fixed;left:0;top:0;visibility:hidden;white-space:nowrap;font-family:var(--interface-font);font-size:var(--small-font-size)'
  anchor.ownerDocument.body.appendChild(probe)
  try { return menuAboveTarget(items, anchor.getBoundingClientRect(), text => { probe.textContent = text; return probe.getBoundingClientRect().width }) } finally { probe.remove() }
}

/** Eight lines of composer text, then it scrolls. */
const COMPOSER_MAX_HEIGHT = 172

/** What Enter does in the composer: send (or queue while a turn runs), with the other key for a new line. */
export function composerHint(busy: boolean, sendOnEnter: boolean): string {
  const mod = api.ui.hasModKey({ metaKey: true, ctrlKey: false }) ? '⌘' : 'Ctrl+'
  return uiText(`assistant.composer.hint.${busy ? 'queue' : 'send'}${sendOnEnter ? 'Enter' : 'Mod'}`, { mod })
}

type SearchMark = { key: string; left: number; top: number; width: number; height: number; current: boolean }

/** Message text as it reads once rendered: Markdown markers, link targets and HTML tags dropped, so matches count what the reader sees. */
export function readableText(source: string): string {
  return source
    .replace(/```[^\n]*\n?/g, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gm, '')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/(^|[^\w*])\*(?=\S)([^*\n]+?)\*(?!\w)/g, '$1$2')
}

/** Every occurrence of the search, counted in the message text itself: host-rendered Markdown is not in the plugin's DOM. */
export function searchMatches(items: RenderItem[], needle: string): Array<{ item: number; occurrence: number }> {
  if (!needle) return []
  const found: Array<{ item: number; occurrence: number }> = []
  items.forEach((item, index) => {
    if (item.kind !== 'message' || (item.message.role !== 'user' && item.message.role !== 'assistant') || item.message.error) return
    const text = readableText(item.message.displayContent ?? item.message.content).toLocaleLowerCase()
    for (let at = text.indexOf(needle), occurrence = 0; at >= 0 && found.length < 2000; at = text.indexOf(needle, at + needle.length)) found.push({ item: index, occurrence: occurrence++ })
  })
  return found
}

/** Ranges of the search in text the plugin itself renders inside one element (the bubble sizer and host widgets are skipped). */
function textRanges(scope: Element, needle: string): Range[] {
  const ranges: Range[] = []
  const owner = scope.ownerDocument
  const walker = owner.createTreeWalker(scope, NodeFilter.SHOW_TEXT, { acceptNode: node => node.parentElement?.closest('[aria-hidden="true"], .assistant-msg-meta') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT })
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.nodeValue?.toLocaleLowerCase() ?? ''
    for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) {
      const range = owner.createRange()
      range.setStart(node, at); range.setEnd(node, at + needle.length)
      ranges.push(range)
    }
  }
  return ranges
}

/**
 * Find in chat: the count and order come from the message text; up/down scroll to the message that holds the current match.
 * Text the plugin renders gets overlay marks (the current one stronger); a host-rendered reply that holds the current match
 * is tinted instead, since its words are outside the plugin's DOM.
 */
function useSearchMatches(root: HTMLElement | null, items: RenderItem[], needle: string, current: number): { count: number; marks: SearchMark[]; currentItem?: number } {
  const matches = React.useMemo(() => searchMatches(items, needle), [items, needle])
  const index = matches.length ? ((current % matches.length) + matches.length) % matches.length : -1
  const target = index >= 0 ? matches[index] : undefined
  const [marks, setMarks] = React.useState<SearchMark[]>([])
  const [tinted, setTinted] = React.useState<number | undefined>()
  React.useEffect(() => {
    const view = root?.ownerDocument.defaultView
    if (!root || !needle || !view) { setMarks([]); setTinted(undefined); return }
    let frame = 0
    const paint = (): void => {
      frame = 0
      const origin = root.getBoundingClientRect()
      const next: SearchMark[] = []
      let currentDrawn = false
      for (const element of Array.from(root.querySelectorAll<HTMLElement>('.assistant-msg[data-render-index]'))) {
        const item = Number(element.dataset.renderIndex)
        textRanges(element, needle).forEach((range, occurrence) => {
          const current = target?.item === item && target.occurrence === occurrence
          if (current) currentDrawn = true
          Array.from(range.getClientRects?.() ?? []).filter(rect => rect.width > 0).forEach((rect, part) => next.push({ key: `${item}:${occurrence}:${part}`, left: rect.left - origin.left, top: rect.top - origin.top, width: rect.width, height: rect.height, current }))
        })
      }
      setMarks(previous => previous.length === next.length && previous.every((mark, at) => mark.key === next[at].key && mark.left === next[at].left && mark.top === next[at].top && mark.current === next[at].current) ? previous : next)
      setTinted(target && !currentDrawn ? target.item : undefined)
    }
    paint()
    const ownMarks = (node: Node): boolean => (node instanceof view.Element ? node : node.parentElement)?.closest('.assistant-search-marks') != null
    const observer = new ((view as unknown as typeof globalThis).MutationObserver)(records => { if (!frame && records.some(record => !ownMarks(record.target))) frame = view.requestAnimationFrame(paint) })
    observer.observe(root, { childList: true, subtree: true, characterData: true })
    const Resize = (view as unknown as typeof globalThis).ResizeObserver
    const resize = Resize ? new Resize(() => { if (!frame) frame = view.requestAnimationFrame(paint) }) : undefined
    resize?.observe(root)
    return () => { observer.disconnect(); resize?.disconnect(); if (frame) view.cancelAnimationFrame(frame) }
  }, [root, needle, target?.item, target?.occurrence])
  React.useEffect(() => {
    if (!root || !target) return
    root.querySelector<HTMLElement>(`.assistant-msg[data-render-index="${target.item}"]`)?.scrollIntoView?.({ block: 'center', inline: 'nearest' })
  }, [root, target?.item, target?.occurrence])
  return { count: matches.length, marks, currentItem: tinted }
}

/** The full agent chat — main workspace tab. */
/** Chat | Trajectory switch of one conversation; view state only. */
const PaneTabs: FC<{ id: string; view: 'chat' | 'trajectory'; onChange(view: 'chat' | 'trajectory'): void }> = ({ id, view, onChange }) => {
  const views = ['chat', 'trajectory'] as const
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const index = views.indexOf(view)
    const next = event.key === 'ArrowRight' ? views[(index + 1) % views.length] : event.key === 'ArrowLeft' ? views[(index + views.length - 1) % views.length] : event.key === 'Home' ? views[0] : event.key === 'End' ? views[views.length - 1] : undefined
    if (!next) return
    event.preventDefault()
    onChange(next)
    event.currentTarget.querySelector<HTMLElement>(`[data-view="${next}"]`)?.focus()
  }
  return <div className="assistant-pane-tabs" role="tablist" aria-label={uiText('assistant.trajectory.views')} onKeyDown={onKeyDown}>
    {views.map(value => {
      const label = uiText(`assistant.trajectory.tab.${value}`)
      return <button key={value} type="button" role="tab" id={`${id}-tab-${value}`} data-view={value} className="assistant-iconbtn assistant-pane-tab" aria-label={label} data-tooltip={label} aria-selected={view === value} aria-controls={`${id}-panel-${value}`} tabIndex={view === value ? 0 : -1} onClick={() => onChange(value)}>{value === 'chat' ? <Chat /> : <Trajectory />}</button>
    })}
  </div>
}

export const Page: FC<MainWorkspaceViewProps> = ({ navigation, instanceId }) => instanceId ? <PinnedChat id={instanceId} /> : <ChatView navigation={navigation} />

/**
 * A main tab pinned to one conversation (opened with ⌘-click). The store shows one conversation at a time and the tab makes
 * its conversation the active chat whenever it is focused (see tabs.ts); while another chat is active, for example in a
 * split pane that is not focused, it shows only its own title instead of somebody else's conversation.
 */
const PinnedChat: FC<{ id: string }> = ({ id }) => {
  const { snap } = useAssistant()
  const title = snap.threads.find(thread => thread.id === id)?.title ?? (snap.active?.id === id ? snap.active.title : undefined)
  React.useEffect(() => { if (title) api.workspace.setMainTabTitle(title, id) }, [id, title])
  if (snap.active?.id === id) return <ChatView instanceId={id} />
  const missing = snap.ready && !title
  return <div className="assistant-page" aria-busy={!missing}>
    <div className="assistant-page-head"><div className="assistant-page-title-wrap"><div className="assistant-page-title">{title ?? uiText('manifest.name')}</div></div></div>
    {missing && <div className="assistant-empty" role="alert">{uiText('assistant.surface.missing')}</div>}
  </div>
}

export const ChatView: FC<{ navigation?: MainWorkspaceViewProps['navigation']; sidebar?: { onBack(): void; onProperties(): void }; instanceId?: string }> = ({ navigation, sidebar, instanceId }) => {
  const { store, snap } = useAssistant()
  const activity = useToolActivity(snap.active?.id)
  React.useEffect(() => {
    if (!navigation) return
    navigation.setController({
      canGoBack: snap.canGoBack,
      canGoForward: snap.canGoForward,
      goBack: () => store.goBack(),
      goForward: () => store.goForward()
    })
    return () => navigation.setController(null)
  }, [navigation, snap.canGoBack, snap.canGoForward, store])
  // The host's styled dropdown — never a raw `<select>`, whose popup Chromium
  // hands to the OS unthemed and which ignores the native/custom menu setting.
  const [, refreshDraft] = React.useReducer(value => value + 1, 0)
  const draftId = snap.active?.id ?? ''
  const { text: draft, attachments } = store.getDraft(draftId)
  const setDraft = React.useCallback((text: string): void => { store.setDraft(draftId, text, store.getDraft(draftId).attachments); refreshDraft() }, [draftId, store])
  const setAttachments = React.useCallback((value: InboundAttachment[] | ((current: InboundAttachment[]) => InboundAttachment[])): void => {
    const current = store.getDraft(draftId)
    store.setDraft(draftId, current.text, typeof value === 'function' ? value(current.attachments) : value)
    refreshDraft()
  }, [draftId, store])
  const [modelMenuOpen, setModelMenuOpen] = React.useState(false)
  const [scrollRequest, requestScroll] = React.useReducer(value => value + 1, 0)
  const bodyRef = React.useRef<HTMLDivElement | null>(null)
  const [awayFromBottom, setAwayFromBottom] = React.useState(false)
  const inputRef = React.useRef<HTMLTextAreaElement | null>(null)
  // Composer behaviour lives in Settings → Assistant → Chat.
  const sendOnEnter = usePluginSetting('sendOnEnter', true)
  const showTimestamps = usePluginSetting('showTimestamps', true)
  const attachFolder = usePluginSetting('attachmentFolder', '')

  const messages = React.useMemo(() => snap.active?.messages ?? [], [snap.active?.messages])
  const renderItems = React.useMemo(() => buildRenderItems(messages, activity.steps), [messages, activity.steps])
  const turnCopy = React.useMemo(() => turnEndCopyText(renderItems), [renderItems])
  const openQuestionId = snap.active?.question?.id
  const questionStates = React.useMemo(() => questionCardStates(messages, openQuestionId), [messages, openQuestionId])
  const conversationId = snap.active?.id
  const hasTurns = messages.length > 0
  const stats = useConversationStats(conversationId && hasTurns ? conversationId : undefined)
  const { ratings, rate } = useMessageRatings(conversationId && hasTurns ? conversationId : undefined)
  const messageIndex = React.useMemo(() => new Map(messages.map((message, index) => [message, index])), [messages])
  const navItems = React.useMemo(() => navigatorItems(messages), [messages])
  const navTurns = React.useMemo(() => {
    const turns = new Map<number, number>()
    renderItems.forEach((item, index) => { if (item.kind === 'message' && item.message.role === 'user') turns.set(index, turns.size) })
    return turns
  }, [renderItems])
  const [messageContent, setMessageContent] = React.useState<HTMLDivElement | null>(null)
  const messagesRef = React.useRef<HTMLDivElement | null>(null)
  const [messagesArea, setMessagesArea] = React.useState({ width: 0, height: 0 })
  const [paneViews, setPaneViews] = React.useState<Record<string, 'chat' | 'trajectory'>>({})
  const paneView = conversationId && hasTurns ? paneViews[conversationId] ?? 'chat' : 'chat'
  const paneId = `assistant-pane-${React.useId().replace(/:/g, '')}`
  const showPane = (view: 'chat' | 'trajectory'): void => { if (conversationId) setPaneViews(current => ({ ...current, [conversationId]: view })) }
  const stoppedWork = snap.stopped && !snap.activeBusy ? renderItems.reduce((last, item, index) => item.kind === 'activity' ? index : item.message.role === 'user' ? -1 : last, -1) : -1
  const source = snap.active?.source
  const readOnly = Boolean(source)
  const { channels, error: channelError } = useChannels()
  const channel = channels.find(value => value.id === snap.active?.channelId)
  const connected = Boolean(channel?.connected && channel.running && !channel.error && !channelError)
  const connectionLabel = connected ? uiText('assistant.channel.connected') : channelError || channel?.error || uiText('assistant.channel.notConfigured')
  const RemoteIcon = source === 'whatsapp' ? WhatsApp : Telegram
  const remoteLabel = source === 'whatsapp' ? 'WhatsApp' : uiText('auto.edbea9ff1a78')
  const remoteIconClass = source === 'whatsapp' ? 'assistant-wa-ico' : 'assistant-tg-ico'

  const danger = Boolean(snap.dangerous?.enabled)
  const fitInput = React.useCallback((el = inputRef.current): void => {
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, COMPOSER_MAX_HEIGHT)}px`
  }, [])

  React.useLayoutEffect(() => {
    fitInput()
  }, [draft, fitInput])

  const chatShown = paneView === 'chat'
  const [searchOpen, setSearchOpen] = React.useState(false)
  const [search, setSearch] = React.useState('')
  const searchRef = React.useRef<HTMLInputElement | null>(null)
  const needle = searchOpen ? search.trim().toLocaleLowerCase() : ''
  React.useEffect(() => { setSearchOpen(false); setSearch('') }, [conversationId])
  const openSearch = (): void => { showPane('chat'); setSearchOpen(true); window.setTimeout(() => searchRef.current?.focus(), 0) }
  const closeSearch = (): void => { setSearch(''); setSearchOpen(false) }
  const [searchAt, setSearchAt] = React.useState(0)
  React.useEffect(() => setSearchAt(0), [needle])
  const { count: searchHits, marks: searchMarks, currentItem: searchItem } = useSearchMatches(chatShown ? messageContent : null, renderItems, needle, searchAt)
  const searchIndex = searchHits ? ((searchAt % searchHits) + searchHits) % searchHits : -1
  const stepSearch = (by: number): void => { if (searchHits) setSearchAt(current => current + by) }
  React.useLayoutEffect(() => {
    const element = messagesRef.current, Observer = element?.ownerDocument.defaultView?.ResizeObserver
    if (!element || !Observer) return
    const measure = (): void => { const box = element.getBoundingClientRect(); setMessagesArea(previous => previous.width === Math.round(box.width) && previous.height === Math.round(box.height) ? previous : { width: Math.round(box.width), height: Math.round(box.height) }) }
    measure()
    const observer = new Observer(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [chatShown, conversationId])
  const readingIndex = useReadingIndex(chatShown ? messageContent : null, navItems.length, !awayFromBottom)
  const navigatorShown = chatShown && navItems.length >= 2 && messagesArea.width >= NAVIGATOR_MIN_WIDTH

  const jumpToLatest = (): void => {
    requestScroll()
    inputRef.current?.focus({ preventScroll: true })
  }

  const [attachmentError, setAttachmentError] = React.useState('')
  const [commandNotice, setCommandNotice] = React.useState('')
  const questionFocus = React.useRef<QuestionFocus>({})
  questionFocus.current.returnToComposer = () => inputRef.current?.focus()
  // A command's harmless outcome is a quiet notice; a refusal or failure stays an error.
  React.useEffect(() => { if (draft) setCommandNotice('') }, [draft])
  const commandFailed = (error: unknown) => { if (error instanceof CommandNotice) setCommandNotice(error.message); else setAttachmentError(error instanceof CommandRefused ? error.message : String(error)) }
  const [dropping, setDropping] = React.useState(false)
  const dragDepth = React.useRef(0)
  const clearDrop = React.useCallback(() => { dragDepth.current = 0; setDropping(false) }, [])
  React.useEffect(() => {
    clearDrop()
    const doc = bodyRef.current?.ownerDocument
    if (!doc) return
    const cancel = (event: KeyboardEvent): void => { if (event.key === 'Escape') clearDrop() }
    doc.addEventListener('dragend', clearDrop)
    doc.addEventListener('drop', clearDrop, true)
    doc.addEventListener('keydown', cancel)
    return () => {
      doc.removeEventListener('dragend', clearDrop)
      doc.removeEventListener('drop', clearDrop, true)
      doc.removeEventListener('keydown', cancel)
    }
  }, [draftId, clearDrop])
  const [attaching, setAttaching] = React.useState(false)
  const [slashIndex, setSlashIndex] = React.useState(0)
  const [slashDismissed, setSlashDismissed] = React.useState(false)
  const fileInputRef = React.useRef<HTMLInputElement | null>(null)

  const addFiles = React.useCallback(async (files: FileList | File[]): Promise<void> => {
    const list = Array.from(files)
    if (!list.length) return
    setAttachmentError(''); setAttaching(true)
    try {
      for (const file of list) {
        const kind = attachmentKind(file)
        if (!kind) continue // skip unsupported (video)
        if (file.size > Number(api.settings.get().importMaxBytes ?? 32 * 1024 * 1024)) throw new Error(uiText('assistant.attachmentTooLarge'))
        const id = await api.backend.call<string>('attachments.begin', { fileName: file.name, kind, mime: file.type || undefined, folder: attachFolder, ...(draftId ? { chatId: draftId } : {}) })
        try {
          for (let offset = 0; offset < file.size; offset += 1024 * 1024) {
            const base64 = await fileToBase64(file.slice(offset, offset + 1024 * 1024))
            await api.backend.call('attachments.chunk', { id, offset, base64 })
          }
          const attachment = await api.backend.call<InboundAttachment>('attachments.finish', { id, bytes: file.size })
          setAttachments(current => [...current, attachment])
        } catch (error) { await api.backend.call('attachments.abort', { id }).catch(() => undefined); throw error }
      }
    } catch (error) { setAttachmentError(String(error)) } finally {
      setAttaching(false)
    }
  }, [attachFolder, draftId, setAttachments])

  useFenceSync()
  const commandMenu = useCommandMenu(!readOnly && draft.startsWith('/'), snap.active?.projectId, snap.active?.model)
  const [slashGroup, setSlashGroup] = React.useState<'skills'>()
  // Enter takes the highlighted entry once the user moved to it, or when its name matches what was typed; a menu that
  // only matched descriptions (typing `/start` in the app lists `/new`) lets Enter run what was typed.
  const [slashMoved, setSlashMoved] = React.useState(false)
  const modelLabelRef = React.useRef<HTMLButtonElement | null>(null)
  const efforts = React.useRef<readonly import('./types').ReasoningEffort[]>([])
  const commandContext = () => ({
    thread: snap.active, busy: snap.activeBusy, connections: snap.config?.connections ?? [], efforts: efforts.current,
    saved: Boolean(snap.active && snap.threads.some(thread => thread.id === snap.active!.id)),
    store: { startPlanning: () => store.startPlanning(), send: (text: string) => store.send(text), newChat: (projectId?: string) => store.newChat(projectId), stop: (id?: string) => store.stop(id), clearChat: (id: string) => store.clearChat(id), renameChat: (id: string, title: string) => store.renameChat(id, title), setModelOverride: (model: Parameters<typeof store.setModelOverride>[0]) => store.setModelOverride(model), setReasoningEffort: (effort?: import('./types').ReasoningEffort) => store.setReasoningEffort(effort) },
    compact: (conversationId: string, focus?: string) => api.backend.call<{ outcome: string }>('session.compact', { conversationId, ...(focus ? { focus } : {}) }),
    exportChat: (conversationId: string) => api.backend.call<{ path: string }>('chat.export', { conversationId }),
    openFile: (path: string) => api.workspace.openFile(path),
    openModelMenu: () => { if (modelLabelRef.current) openModelMenu(modelLabelRef.current) },
    openUsage: () => { const chip = bodyRef.current?.querySelector<HTMLButtonElement>('.assistant-composer-meta .assistant-conversation-chip'); chip?.click(); return Boolean(chip) },
    copy: (text: string) => copyMessageText(text, inputRef.current?.ownerDocument ?? document),
    showMenu: (group?: 'skills') => { setDraft('/'); setSlashGroup(group); setSlashDismissed(false); setSlashIndex(0); inputRef.current?.focus() }
  })

  /** Runs what the composer holds: a built-in command here, a skill or custom command as a turn, anything else as a message. */
  const submit = (): void => {
    const text = draft.trim()
    if ((!text && attachments.length === 0) || attaching) return
    const typed = attachments.length ? null : resolveCommand(text, { surface: 'app', skills: commandMenu.skills, custom: { chat: snap.active?.commands, overall: commandMenu.custom } })
    if (typed?.kind === 'builtin') {
      const name = typed.command.name as Parameters<typeof runAppCommand>[0]
      setAttachmentError(''); setCommandNotice('')
      void runAppCommand(name, typed.arg, commandContext()).then(done => { if (store.getDraft(draftId).text.trim() === text) setDraft(''); if (done) setCommandNotice(done) })
        .catch(error => { if (error instanceof CommandNotice && store.getDraft(draftId).text.trim() === text) setDraft(''); commandFailed(error) })
      return
    }
    if (typed?.kind === 'unavailable') { setAttachmentError(uiText('assistant.command.reply.channelOnly', { command: typed.command.name })); return }
    if (typed?.kind === 'unknown' && commandMenu.loaded) { setAttachmentError(uiText('assistant.command.reply.unknownHere', { command: typed.name })); return }
    const atts = attachments
    setDraft('')
    setAttachments([])
    void store.send(text, atts.length ? atts : undefined).catch(error => setAttachmentError(String(error)))
  }

  const slashQuery = /^\/[\w-]*$/.test(draft) ? draft.slice(1) : null
  const slashEntries = React.useMemo(() => menuEntries('app', commandMenu.skills, commandMenu.custom.filter(command => !snap.active?.commands?.some(own => own.name === command.name)).concat(snap.active?.commands ?? []), uiText), [commandMenu, snap.active?.commands])
  const slashMatches = slashQuery === null ? [] : filterMenu(slashEntries, slashQuery).filter(entry => !slashGroup || entry.group === slashGroup)
  const slashOpen = !readOnly && !slashDismissed && slashMatches.length > 0
  const slashSelected = Math.min(slashIndex, slashMatches.length - 1)
  // Tab puts the name in the composer; Enter or a click runs it, unless it needs an argument (`<…>`), which it then waits for.
  const completeSlash = (entry: MenuEntry): void => { setDraft(completion(entry)); setSlashGroup(undefined); inputRef.current?.focus() }
  const chooseSlash = (entry: MenuEntry): void => {
    if (entry.argument?.startsWith('<')) { completeSlash(entry); return }
    setSlashDismissed(true); setSlashGroup(undefined)
    const typed = resolveCommand(`/${entry.name}`, { surface: 'app', skills: commandMenu.skills, custom: { chat: snap.active?.commands, overall: commandMenu.custom } })
    if (typed?.kind === 'builtin') {
      setDraft(''); setAttachmentError(''); setCommandNotice('')
      void runAppCommand(typed.command.name as Parameters<typeof runAppCommand>[0], '', commandContext()).then(done => { if (done) setCommandNotice(done) }).catch(commandFailed)
    } else completeSlash(entry)
    inputRef.current?.focus()
  }
  const composerKeyDown = (e: React.KeyboardEvent, send: () => void): void => {
    if (e.nativeEvent.isComposing) return
    // The open question card lives in the host scroll panel's own document: Shift+Tab reaches it from here (QuestionCard.tsx).
    if (!slashOpen && e.key === 'Tab' && e.shiftKey && !e.altKey && !api.ui.hasModKey(e) && questionFocus.current.focusCard?.()) { e.preventDefault(); return }
    if (slashOpen) {
      if (e.key === 'Escape') { e.preventDefault(); setSlashDismissed(true); setSlashGroup(undefined); return }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setSlashMoved(true); setSlashIndex((slashSelected + (e.key === 'ArrowDown' ? 1 : -1) + slashMatches.length) % slashMatches.length); return }
      if (e.key === 'Tab') { e.preventDefault(); completeSlash(slashMatches[slashSelected]); return }
      if (e.key === 'Enter' && !e.shiftKey && (slashMoved || nameMatches(slashMatches[slashSelected], slashQuery ?? ''))) { e.preventDefault(); chooseSlash(slashMatches[slashSelected]); return }
    }
    if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
    const wantsSend = sendOnEnter ? !e.shiftKey && !api.ui.hasModKey(e) : api.ui.hasModKey(e)
    if (!wantsSend) return
    e.preventDefault()
    send()
  }

  const overrideValue = modelValue(snap.active?.model) || 'auto'
  const connections = snap.config?.connections ?? []
  let effortModel = snap.active?.model
  if (!effortModel && snap.config) {
    try { effortModel = route({ text: draft, connections }, snap.config.routing) } catch { /* No eligible model yet. */ }
  }
  const availableEfforts = supportedEfforts(effortModel, connections)
  efforts.current = availableEfforts
  const selectedEffort = snap.active?.reasoningEffort && availableEfforts.includes(snap.active.reasoningEffort) ? snap.active.reasoningEffort : undefined
  const selectedConnection = connections.find(connection => connection.id === (snap.active?.model?.connectionId ?? snap.active?.model?.provider) && connection.provider === snap.active?.model?.provider)
  const selectedModelInfo = selectedConnection?.models.find(model => model.id === snap.active?.model?.model)
  const unavailableModel = Boolean(snap.active?.model && (!selectedConnection?.configured || !selectedModelInfo))
  const modelName = selectedModelInfo?.label || snap.active?.model?.model || uiText('auto.c614ba7c453c')
  const selectedModelLabel = unavailableModel ? `${modelName} · ${uiText('assistant.composer.modelUnavailable')}` : modelName
  const contextWindow = contextWindowUsage(snap.contextUsage?.inputTokens, snap.active?.model ? modelContextWindow(snap.active.model, snap.config) : snap.contextUsage?.capacity)
  const openModelMenu = (anchor: HTMLElement): void => {
    void store.reloadConfig().catch(error => setAttachmentError(String(error)))
    const items = modelMenuItems({
      value: overrideValue,
      options: [
        { value: 'auto', label: uiText('auto.c614ba7c453c') },
        ...connections.filter(connection => connection.configured).flatMap(connection => connection.models.map(model => ({ connection, model })))
          .map(({ connection, model }, _index, all) => {
            const label = model.label || model.id
            return { value: `${connection.id}:${model.id}`, label: all.some(other => other.connection !== connection && (other.model.label || other.model.id) === label) ? `${label} · ${connection.label || connection.providerName || connection.provider}` : label }
          })
      ],
      efforts: availableEfforts,
      effort: selectedEffort,
      onModel: value => {
        if (value === 'auto') store.setModelOverride(null)
        else { const selected = parseModelValue(value, connections); if (selected) store.setModelOverride(selected) }
      },
      onEffort: effort => store.setReasoningEffort(effort)
    })
    setModelMenuOpen(true)
    void api.ui.openMenu(items, menuAbove(items, anchor) ?? { anchor, align: 'end', gap: 6 }).catch(error => setAttachmentError(String(error))).finally(() => setModelMenuOpen(false))
  }

  const dragHandlers = {
    onDragEnter: (event: React.DragEvent<HTMLDivElement>) => {
      if (readOnly || !Array.from(event.dataTransfer.types).includes('Files')) return
      event.preventDefault(); event.stopPropagation()
      dragDepth.current += 1
      setDropping(true)
    },
    onDragOver: (event: React.DragEvent<HTMLDivElement>) => {
      if (readOnly || !Array.from(event.dataTransfer.types).includes('Files')) return
      event.preventDefault(); event.stopPropagation()
      event.dataTransfer.dropEffect = 'copy'
      setDropping(true)
    },
    onDragLeave: (event: React.DragEvent<HTMLDivElement>) => {
      if (!dragDepth.current) return
      event.stopPropagation()
      dragDepth.current = Math.max(0, dragDepth.current - 1)
      if (!dragDepth.current) setDropping(false)
    },
    onDrop: (event: React.DragEvent<HTMLDivElement>) => {
      if (readOnly || !event.dataTransfer.files.length) return
      event.preventDefault(); event.stopPropagation()
      clearDrop()
      void addFiles(event.dataTransfer.files)
    },
  }

  const paneTabs = conversationId && hasTurns ? <PaneTabs id={paneId} view={paneView} onChange={showPane} /> : null
  return (
    <div className="assistant-page" aria-busy={!snap.ready}>
      <div className={`assistant-page-head${sidebar ? ' assistant-mobile-chat-head' : ''}${paneTabs && !sidebar ? ' has-pane-tabs' : ''}${readOnly && !sidebar ? ' has-source-icon' : ''}`}>
        {sidebar && <button className="assistant-iconbtn" aria-label={uiText('assistant.mobile.back')} title={uiText('assistant.mobile.back')} onClick={sidebar.onBack}><ChevronLeft /></button>}
        {readOnly && !sidebar && <RemoteIcon className={`assistant-page-source-icon ${remoteIconClass}`} />}
        {searchOpen && !sidebar ? <div className="assistant-page-search">
          <Search className="assistant-page-search-icon" />
          <input ref={searchRef} className="assistant-page-search-input" value={search} placeholder={uiText('assistant.search.placeholder')} aria-label={uiText('assistant.search.open')} spellCheck={false}
            onChange={event => setSearch(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeSearch() }
              else if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); stepSearch(event.shiftKey ? -1 : 1) }
            }}
            onBlur={() => { if (!search.trim()) setSearchOpen(false) }} />
          {needle && <span className="assistant-page-search-count" role="status" aria-live="polite">{searchHits ? uiText('assistant.search.count', { current: searchIndex + 1, total: searchHits }) : uiText('assistant.search.noResults')}</span>}
          {needle && <button type="button" className="assistant-iconbtn assistant-page-search-step" disabled={!searchHits} aria-label={uiText('assistant.search.previous')} data-tooltip={uiText('assistant.search.previous')} onMouseDown={event => event.preventDefault()} onClick={() => stepSearch(-1)}><ChevronUp /></button>}
          {needle && <button type="button" className="assistant-iconbtn assistant-page-search-step" disabled={!searchHits} aria-label={uiText('assistant.search.next')} data-tooltip={uiText('assistant.search.next')} onMouseDown={event => event.preventDefault()} onClick={() => stepSearch(1)}><ChevronDown /></button>}
        </div> : <div className="assistant-page-title-wrap">
          <HeaderTitle key={conversationId ?? ''} title={snap.active?.title ?? uiText('auto.8010d1f4d069')} editable={Boolean(!sidebar && conversationId && (hasTurns || snap.threads.some(thread => thread.id === conversationId)))} onRename={title => store.renameChat(conversationId!, title).catch(error => setAttachmentError(String(error)))} />
          {readOnly && <div className="assistant-page-subtitle">{remoteLabel} {uiText('auto.ffff80d25a26')}</div>}
        </div>}
        {sidebar ? <div className="assistant-mobile-chat-actions">
          {paneTabs}
          <button className="assistant-iconbtn" aria-label={uiText('assistant.mobile.settings')} title={uiText('assistant.mobile.settings')} onClick={sidebar.onProperties}><LuSettings /></button>
        </div> : <>{readOnly && <span className={`assistant-connection-indicator${connected ? ' is-connected' : ''}`} role="status" aria-label={connectionLabel} title={connectionLabel} />}
          {paneTabs && <div className="assistant-page-actions"><button type="button" className={`assistant-iconbtn assistant-page-search-btn${searchOpen ? ' is-open' : ''}`} aria-label={uiText(searchOpen ? 'assistant.search.close' : 'assistant.search.open')} data-tooltip={uiText(searchOpen ? 'assistant.search.close' : 'assistant.search.open')}
            onMouseDown={event => { if (searchOpen) event.preventDefault() }} onClick={searchOpen ? closeSearch : openSearch}>{searchOpen ? <X /> : <Search />}</button>{paneTabs}</div>}</>}
      </div>

      <div className="assistant-chat-body" ref={bodyRef}
        {...dragHandlers}
      >
      {paneView === 'trajectory' && conversationId ? <div className="assistant-trajectory-pane" id={`${paneId}-panel-trajectory`} role="tabpanel" aria-labelledby={`${paneId}-tab-trajectory`}><TrajectoryView conversationId={conversationId} onReveal={sidebar ? undefined : () => api.workspace.showProperties(instanceId, { segmentId: STEP_SEGMENT_ID })} /></div> : <div className="assistant-messages" ref={messagesRef} data-plugin-widget-layout="fill" {...(hasTurns ? { id: `${paneId}-panel-chat`, role: 'tabpanel', 'aria-labelledby': `${paneId}-tab-chat` } : {})}>
      <api.ui.ScrollPanel fill followEnd scrollToEndKey={`${draftId}:${scrollRequest}`} onAtEndChange={atEnd => setAwayFromBottom(!atEnd)}>
      <div className={`assistant-message-content${navItems.length >= 2 ? ' has-nav-marks' : ''}${navigatorShown ? ' has-navigator' : ''}`} ref={setMessageContent} {...dragHandlers}>
        {activity.error && <ErrorNotice error={activity.error} />}
        {snap.error && !messages.some(message => message.error && (message.content === snap.error || message.failure === snap.error)) && <ErrorNotice error={snap.error} />}
        {searchMarks.length > 0 && <div className="assistant-search-marks" aria-hidden="true">{searchMarks.map(mark => <span key={mark.key} className={`assistant-search-mark${mark.current ? ' is-current' : ''}`} style={{ left: mark.left, top: mark.top, width: mark.width, height: mark.height }} />)}</div>}
        {messages.length === 0 && !snap.streaming && !readOnly && (
          <div className="assistant-welcome">
            <h2>{uiText('assistant.welcome.prompt')}</h2>
          </div>
        )}
        {renderItems.map((item, i) =>
          item.kind === 'message' ? (
            <MessageRow
              key={i}
              message={item.message}
              showMeta={item.message.role === 'user' || (turnCopy[i] != null && (!snap.activeBusy || i < renderItems.length - 1))}
              copyText={turnCopy[i]}
              showTime={showTimestamps}
              turn={turnCopy[i] != null ? messageTurnFor(stats, messages, messageIndex.get(item.message) ?? -1) : undefined}
              rating={turnCopy[i] != null && item.message.id ? { value: ratings[item.message.id], onRate: value => rate(item.message.id!, value) } : undefined}
              navTurn={navTurns.get(i)}
              renderIndex={i}
              searchCurrent={searchItem === i}
              questionCard={item.message.question && questionStates.get(item.message.question.id) ? <QuestionCard question={item.message.question} state={questionStates.get(item.message.question.id)!} readOnly={readOnly || snap.activeBusy} focus={questionFocus.current} onAnswer={option => { void store.answerQuestion(item.message.question!.id, option) }} /> : undefined}
            />
          ) : (
            <WorkDisclosure key={i} summary={<><WorkDuration startedAt={item.startedAt} endedAt={item.endedAt} running={snap.activeBusy && !renderItems.slice(i + 1).some(next => next.kind === 'message' && next.message.role === 'user')} /><ChevronRight className="assistant-activity-caret" />{stoppedWork === i && <span className="assistant-work-stopped" role="status">{uiText('assistant.run.stopped')}</span>}</>}>
              <api.ui.ScrollPanel maxHeight={340} bodyClassName="assistant-activity-group-body"><div tabIndex={0} role="region" aria-label={uiText('assistant.activity.timeline')}><ol className="assistant-work-timeline">{item.entries.map((entry, index) => <li key={entry.step ? `${entry.step.runId}:${entry.step.callId}` : index}>{entry.message
                ? <div className="assistant-activity-commentary" key={index}><BubbleContent content={entry.message.displayContent ?? entry.message.content} /></div>
                : entry.step && snap.active
                  ? <ToolActivityRow key={`${entry.step.runId}:${entry.step.callId}`} step={entry.step} steps={activity.steps} chatId={snap.active.id} expandAll={false} onStop={() => store.stop(snap.active?.id)} />
                  : <ActivityBlock key={index} entries={[entry]} />}</li>)}</ol></div></api.ui.ScrollPanel>
            </WorkDisclosure>
          )
        )}
        {snap.streaming && snap.streamingText && (
          <div className="assistant-msg theirs">
            <div className="assistant-bubble assistant-streaming">
              {snap.streamingText}
              <span className="assistant-stream-caret" aria-hidden="true" />
            </div>
          </div>
        )}
        {snap.streaming && !snap.streamingText && !snap.pending && <ThinkingIndicator phase={snap.phase} />}

        {snap.stopped && !snap.activeBusy && stoppedWork < 0 && <div className="assistant-msg theirs" role="status"><div className="assistant-bubble assistant-stopped">{uiText('assistant.run.stopped')}</div></div>}
        {snap.pending && <div className="assistant-run-status" role="status"><Hand />{uiText('assistant.run.approval')}</div>}
        {snap.pending && (
          <ApprovalCard request={snap.pending} onRespond={(a) => store.respond(snap.pending!.requestId, a)} />
        )}

      </div>
      </api.ui.ScrollPanel>
      {navigatorShown && <MessageNavigator items={navItems} active={readingIndex} area={messagesArea} content={messageContent} onJump={index => { jumpToMessage(messageContent, index) }} />}
      </div>}

      <div className="assistant-composer-dock">
      {!readOnly && snap.active?.mode === 'plan' && snap.active.plan?.status === 'review' && !snap.activeBusy && <div className="assistant-plan-review" role="group" aria-label={uiText('assistant.plan.review')}>
        <span>{uiText('assistant.plan.review')}</span>
        {snap.active.plan.directory && <span>{['plan.md', 'tasks.md', 'acceptance.md', 'decisions.md'].map(name => <button className="assistant-btn assistant-btn-ghost" key={name} {...fileOpenHandlers(`${snap.active!.plan!.directory}/${name}`)}>{name}</button>)}</span>}
        <button className="assistant-btn assistant-btn-ghost" onClick={() => { void store.changePlan(snap.active!.plan!.id).then(() => inputRef.current?.focus()).catch(error => setAttachmentError(String(error))) }}>{uiText('assistant.plan.change')}</button>
        <button className="assistant-btn" onClick={() => { void store.implementPlan(snap.active!.plan!.id).catch(error => setAttachmentError(String(error))) }}>{uiText('assistant.plan.implement')}</button>
      </div>}
      {awayFromBottom && paneView === 'chat' && !slashOpen && <button type="button" className="assistant-jump-latest" data-plugin-widget-occluder="" title={uiText('assistant.scroll.latest')} aria-label={uiText('assistant.scroll.latest')} onClick={jumpToLatest}><ArrowDown /></button>}
      {readOnly ? (
        <div className="assistant-channel-banner" role="status">
          <RemoteIcon className={remoteIconClass} />
          <div><span>{channel?.name || snap.active?.channelName || remoteLabel} · {connectionLabel}</span><span>{uiText('assistant.channel.readOnly', { channel: remoteLabel })}</span></div>
        </div>
      ) : (
        <div
          className={`assistant-composer${snap.streaming ? ' is-streaming' : ''}${danger ? ' is-dangerous' : ''}`}
        >
          {slashOpen && <SlashMenu entries={slashMatches} selected={slashSelected} onSelect={chooseSlash} onHover={setSlashIndex} />}
          {attachmentError && <ErrorNotice error={attachmentError} />}
          {commandNotice && !attachmentError && <div className="assistant-command-notice" role="status">{commandNotice}</div>}
          {attachments.length > 0 && (
            <div className="assistant-attach-cards" role="list">
              {attachments.map((a, i) => (
                <div className={`assistant-attach-card${a.kind === 'image' ? ' is-image' : ''}`} role="listitem" key={a.path} title={a.fileName}>
                  {a.kind === 'image' ? <img src={assetUrlForRelPath(a.path)} alt={a.fileName} /> : <span className="assistant-attach-card-file"><Folder /><span>{a.fileName}</span></span>}
                  <button type="button" className="assistant-attach-card-remove" title={uiText('auto.e963907dac5c')} aria-label={`${uiText('auto.e963907dac5c')}: ${a.fileName}`} onClick={() => { if (a.id) void api.backend.call('attachments.discard', { id: a.id, ...(draftId ? { chatId: draftId } : {}) }).catch(error => setAttachmentError(String(error))); setAttachments((list) => list.filter((_, j) => j !== i)) }}>
                    <X className="" />
                  </button>
                </div>
              ))}
            </div>
          )}
          {Boolean(snap.active?.pendingMessages?.length) && <div className="assistant-queue" aria-label={uiText('assistant.queue.title')}>
            <div className="assistant-queue-heading"><Queue /><span>{uiText(snap.queuePaused ? 'assistant.queue.paused' : 'assistant.queue.title')}</span>
              {snap.queuePaused && <button className="assistant-btn assistant-btn-ghost" onClick={() => void store.resumeQueue()}>{uiText('assistant.queue.resume')}</button>}
            </div>
            {snap.active!.pendingMessages!.map(item => <QueuedMessage key={item.id} store={store} item={item} onEdit={text => store.editQueued(item.id, text)} onRemove={() => store.removeQueued(item.id)} onSteer={() => store.steerQueued(item.id)} />)}
          </div>}
          <div className="assistant-composer-row">
              <button
                type="button"
                className="assistant-attach-btn"
                title={uiText('auto.2d6c04901b6c')}
                aria-label={uiText('auto.ae85e4ee1e6c')}
                disabled={attaching}
                onClick={() => fileInputRef.current?.click()}
              >
                <Plus className="" />
              </button>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                style={{ display: 'none' }}
                onChange={(e) => {
                  if (e.target.files?.length) void addFiles(e.target.files)
                  e.target.value = ''
                }}
              />
          <textarea
            ref={inputRef}
            className="assistant-composer-input"
            aria-label={uiText('assistant.composer.message')}
            placeholder={snap.active?.mode === 'plan' && !snap.activeBusy ? uiText(snap.active.plan?.status === 'changes' ? 'assistant.plan.changesPlaceholder' : 'assistant.plan.placeholder') : composerHint(snap.activeBusy, sendOnEnter)}
            aria-controls={slashOpen ? 'assistant-slash-menu' : undefined}
            aria-activedescendant={slashOpen ? slashOptionId(slashMatches[slashSelected]) : undefined}
            rows={1}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value)
              setSlashDismissed(false); setSlashIndex(0); setSlashMoved(false); if (!e.target.value.startsWith('/')) setSlashGroup(undefined)
              fitInput(e.currentTarget)
            }}
            onPaste={event => { if (event.clipboardData.files.length) { event.preventDefault(); void addFiles(event.clipboardData.files) } }}
            onKeyDown={(e) => composerKeyDown(e, submit)}
          />
            <div className="assistant-composer-right">
              {snap.activeBusy && (
                <button type="button" className="assistant-send-round assistant-send-stop" title={uiText('auto.9e253470c876')} aria-label={uiText('auto.9e253470c876')} onClick={() => store.stop()}>
                  <Stop className="" />
                </button>
              )}
              {snap.activeBusy && (draft.trim() || attachments.length > 0) && <button type="button" className="assistant-send-round assistant-steer" title={uiText('assistant.queue.steer')} aria-label={uiText('assistant.queue.steer')} disabled={attaching} onClick={() => {
                const promise = store.send(draft, attachments.length ? attachments : undefined)
                const item = store.getSnapshot().active?.pendingMessages?.at(-1)
                setDraft(''); setAttachments([])
                if (item) void store.steerQueued(item.id)
                void promise.catch(error => setAttachmentError(String(error)))
              }}><Steer /></button>}
              {(!snap.activeBusy || draft.trim() || attachments.length > 0) && <button
                  type="button"
                  className="assistant-send-round"
                  title={uiText(snap.activeBusy ? 'assistant.queue.add' : 'auto.9bc2575c3930')}
                  aria-label={uiText(snap.activeBusy ? 'assistant.queue.add' : 'auto.9bc2575c3930')}
                  onClick={submit}
                  disabled={(!draft.trim() && attachments.length === 0) || attaching}
                >
                  {snap.activeBusy ? <Queue /> : <ReturnKey />}
                </button>}
            </div>
          </div>
        </div>
      )}
      {readOnly && conversationChipShown(stats, contextWindow ?? undefined) && <div className="assistant-composer-meta is-read-only"><ConversationChip stats={stats} usage={contextWindow ?? undefined} breakdown={snap.contextUsage?.breakdown} /></div>}
      {!readOnly && <div className="assistant-composer-meta">
        {snap.active?.mode === 'plan' && <span className="assistant-plan-mode" title={uiText('assistant.plan.description')}><ReadBook />{uiText('assistant.plan.label')}</span>}
        <button ref={modelLabelRef} type="button" className="assistant-model-label" disabled={snap.activeBusy}
          aria-label={`${uiText('assistant.composer.model')}: ${selectedModelLabel}${selectedEffort ? ` ${uiText(`assistant.effort.${selectedEffort}`)}` : ''}`} aria-haspopup="menu" aria-expanded={modelMenuOpen}
          title={snap.active?.model?.model ?? uiText('auto.c614ba7c453c')}
          onClick={event => openModelMenu(event.currentTarget)}
        ><span className="assistant-model-name">{selectedModelLabel}</span>{selectedEffort && <span className="assistant-model-effort">{uiText(`assistant.effort.${selectedEffort}`)}</span>}</button>
        <PermissionControl disabled={snap.activeBusy} onChanged={() => { void store.reloadConfig().catch(error => setAttachmentError(String(error))) }} />
        <ConversationChip stats={stats} usage={contextWindow ?? undefined} breakdown={snap.contextUsage?.breakdown} />
      </div>}
      </div>
      {dropping && !readOnly && <div className="assistant-drop-overlay" role="status"><span>{uiText('assistant.attachment.drop')}</span></div>}
      </div>
    </div>
  )
}
