import { ErrorNotice } from './Preferences'
import { route } from './router'
import { SlashMenu, slashOptionId } from './composer/SlashMenu'
import { completion, filterMenu, menuEntries, nameMatches, resolveCommand, type MenuEntry } from './commands/registry'
import { CommandNotice, CommandRefused, runAppCommand } from './composer/appCommands'
import { useCommandMenu } from './composer/useCommandMenu'
import { useFenceSync } from './composer/fenceSync'
import { modelValue, parseModelValue, supportedEfforts } from './models'
import { contextWindowUsage, modelContextWindow } from './contextUsage'
import { useToolActivity } from './ToolActivity'
import { React, api } from './runtime'
import type { FC } from 'react'
import type { MainWorkspaceViewProps, UiMenuItem } from '@valley/plugin-sdk'
import type { AiMessage, ReasoningEffort } from './types'
import { assetUrlForRelPath } from '@valley/plugin-sdk/fileTypes'
import { usePluginSetting, useAssistant, useChannels } from './hooks'
import { Chat, Steer, Queue, ReadBook, ArrowDown, ReturnKey, Pencil, Plus, Check, ChevronLeft, Folder, Hand, Stop, Telegram, Trajectory, WhatsApp, X, Search, ChevronUp, ChevronDown } from './icons'
import type { InboundAttachment } from './types'
import { uiText } from './localization'
import { LuSettings } from './settingsIcons'
import { openFileFrom } from './tabs'
import { TrajectoryView } from './trajectory/TrajectoryView'
import { questionCardStates, useQuestionExpired, type QuestionFocus } from './QuestionCard'
import { STEP_SEGMENT_ID } from './trajectory/StepInspector'
import { ConversationChip } from './trajectory/ConversationStats'
import { useConversationStats } from './trajectory/client'
import { Transcript, copyText } from './transcript/Transcript'
import { buildTranscript, searchableMessages } from './transcript/model'
import { selectToolStep, useCompactions } from './transcript/hooks'
import { useDeliveries } from './transcript/DeliveryState'
import { LiveMessageNavigator, NAVIGATOR_MIN_WIDTH, jumpToMessage, navigatorItems } from './MessageNavigator'
import { refreshUtilitySummary, setAssistantWorkspaceView, useUtilityState } from './workspaceView'
import { McpView } from './views/McpView'
import { UsageView } from './views/UsageView'
import { BudgetView } from './views/BudgetView'

/** Unsupported formats remain downloadable file attachments. */
function attachmentKind(file: File): InboundAttachment['kind'] | null {
  if (file.type.startsWith('image/')) return 'image'
  if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) return 'pdf'
  if (file.type.startsWith('audio/')) return 'audio'
  return 'file'
}

/** Read a File's bytes as a base64 string (no data-URL prefix). */
function fileToBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '')
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
}

export { CHAT_TITLE_MAX } from './types'
export { formatSendTime, plainLines } from './transcript/Transcript'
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
export function searchMatches(messages: readonly AiMessage[], needle: string): Array<{ item: number; occurrence: number }> {
  if (!needle) return []
  const found: Array<{ item: number; occurrence: number }> = []
  messages.forEach((message, index) => {
    if ((message.role !== 'user' && message.role !== 'assistant') || message.failure) return
    const text = readableText(message.displayContent ?? message.content).toLocaleLowerCase()
    for (let at = text.indexOf(needle), occurrence = 0; at >= 0 && found.length < 2000; at = text.indexOf(needle, at + needle.length)) found.push({ item: index, occurrence: occurrence++ })
  })
  return found
}

/** Ranges of the search in text the plugin itself renders inside one element (the bubble sizer and host widgets are skipped). */
function textRanges(scope: Element, needle: string): Range[] {
  const ranges: Range[] = []
  const owner = scope.ownerDocument
  const walker = owner.createTreeWalker(scope, NodeFilter.SHOW_TEXT, { acceptNode: node => node.parentElement?.closest('[aria-hidden="true"], .assistant-msg-meta, .assistant-question') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT })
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
function useSearchMatches(root: HTMLElement | null, items: readonly AiMessage[], needle: string, current: number): { count: number; marks: SearchMark[]; currentItem?: number } {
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
      for (const element of Array.from(root.querySelectorAll<HTMLElement>('[data-search-index]'))) {
        const item = Number(element.dataset.searchIndex)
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
    root.querySelector<HTMLElement>(`[data-search-index="${target.item}"]`)?.scrollIntoView?.({ block: 'center', inline: 'nearest' })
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

export const Page: FC<MainWorkspaceViewProps> = ({ navigation, instanceId }) => {
  const utility = useUtilityState()
  const { store } = useAssistant()
  if (instanceId) return <PinnedChat id={instanceId} />
  if (utility.view === 'mcp') return <McpView />
  if (utility.view === 'usage') {
    return (
      <UsageView
        onOpenChat={(id) => {
          setAssistantWorkspaceView('chat')
          void store.openChat(id)
        }}
      />
    )
  }
  if (utility.view === 'budget') return <BudgetView />
  return <ChatView navigation={navigation} />
}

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
  const utility = useUtilityState()
  const activity = useToolActivity(snap.active?.id)
  React.useEffect(() => {
    if (!snap.activeBusy) void refreshUtilitySummary(api)
  }, [snap.activeBusy])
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
  const conversationId = snap.active?.id
  const hasTurns = messages.length > 0
  const compactions = useCompactions(conversationId && hasTurns ? conversationId : undefined)
  const streamingText = snap.streaming ? snap.streamingText : ''
  const transcript = React.useMemo(() => buildTranscript({ messages, steps: activity.steps, compactions, busy: snap.activeBusy, stopped: snap.stopped, streamingText, liveTurnId: snap.currentTurnId }), [messages, activity.steps, compactions, snap.activeBusy, snap.stopped, streamingText, snap.currentTurnId])
  const searchable = React.useMemo(() => searchableMessages(transcript), [transcript])
  const searchPositions = React.useMemo(() => new Map(searchable.map((message, index) => [message, index])), [searchable])
  const openQuestionId = snap.active?.question?.id
  const questionExpired = useQuestionExpired(snap.active?.question)
  const questionStates = React.useMemo(() => questionCardStates(messages, openQuestionId, questionExpired), [messages, openQuestionId, questionExpired])
  const stats = useConversationStats(conversationId && hasTurns ? conversationId : undefined)
  const navItems = React.useMemo(() => navigatorItems(messages), [messages])
  const [messageContent, setMessageContent] = React.useState<HTMLDivElement | null>(null)
  const messagesRef = React.useRef<HTMLDivElement | null>(null)
  const [messagesArea, setMessagesArea] = React.useState({ width: 0, height: 0 })
  const [paneViews, setPaneViews] = React.useState<Record<string, 'chat' | 'trajectory'>>({})
  const paneView = conversationId && hasTurns ? paneViews[conversationId] ?? 'chat' : 'chat'
  const paneId = `assistant-pane-${React.useId().replace(/:/g, '')}`
  const showPane = (view: 'chat' | 'trajectory'): void => { if (conversationId) setPaneViews(current => ({ ...current, [conversationId]: view })) }
  const source = snap.active?.source
  const remote = Boolean(source)
  // The conversation whose composer speaks as the bot, without a turn; another conversation starts with the ordinary one.
  const [messageMode, setMessageMode] = React.useState<string>()
  const asMessage = remote && messageMode === conversationId
  const { channels, error: channelError, loaded: channelsLoaded } = useChannels()
  const channel = channels.find(value => value.id === snap.active?.channelId)
  const connected = Boolean(channel?.connected && channel.running && !channel.error && !channelError)
  const disconnected = remote && !connected && Boolean(channelsLoaded || channelError)
  const connectionLabel = connected ? uiText('assistant.channel.connected') : channelError || channel?.error || uiText('assistant.channel.notConfigured')
  const RemoteIcon = source === 'whatsapp' ? WhatsApp : Telegram
  const remoteLabel = source === 'whatsapp' ? 'WhatsApp' : uiText('auto.edbea9ff1a78')
  const remoteIconClass = source === 'whatsapp' ? 'assistant-wa-ico' : 'assistant-tg-ico'

  const deliveryStates = useDeliveries(remote ? conversationId : undefined)
  const deliveries = React.useMemo(() => remote && conversationId ? { states: deliveryStates, channel: remoteLabel, onResend: async (id: string) => { await api.backend.call('delivery.resend', { conversationId, id }) } } : undefined, [remote, conversationId, deliveryStates, remoteLabel])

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
  const { count: searchHits, marks: searchMarks, currentItem: searchItem } = useSearchMatches(chatShown ? messageContent : null, searchable, needle, searchAt)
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
  const navigatorShown = chatShown && navItems.length >= 2 && messagesArea.width >= NAVIGATOR_MIN_WIDTH
  const handleAtEndChange = React.useCallback((atEnd: boolean) => setAwayFromBottom(!atEnd), [])
  const handleNavigatorJump = React.useCallback((index: number) => { jumpToMessage(messageContent, index) }, [messageContent])

  const jumpToLatest = (): void => {
    requestScroll()
    inputRef.current?.focus({ preventScroll: true })
  }

  /** A tool row's Open in Trajectory: shows the Trajectory view with that call selected; in the main pane the Step tab opens too. */
  const openStep = (runId: string | undefined, callId: string): void => {
    if (!conversationId) return
    void selectToolStep(conversationId, runId, callId).then(found => {
      showPane('trajectory')
      if (found && !sidebar) void api.workspace.showProperties(instanceId, { segmentId: STEP_SEGMENT_ID })
    }).catch(error => setAttachmentError(String(error)))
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
  const [sendingMessage, setSendingMessage] = React.useState(false)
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
  const commandMenu = useCommandMenu(!asMessage && draft.startsWith('/'), snap.active?.projectId, snap.active?.model)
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
    copy: (text: string) => copyText(text, inputRef.current?.ownerDocument ?? document),
    showMenu: (group?: 'skills') => { setDraft('/'); setSlashGroup(group); setSlashDismissed(false); setSlashIndex(0); inputRef.current?.focus() }
  })

  /** Runs what the composer holds: a built-in command here, a skill or custom command as a turn, anything else as a message. */
  const submit = (): void => {
    const text = draft.trim()
    if ((!text && attachments.length === 0) || attaching) return
    if (asMessage) {
      if (!text || attachments.length || sendingMessage) return
      setAttachmentError(''); setSendingMessage(true)
      void store.sendAsChannel(text).then(() => { if (store.getDraft(draftId).text.trim() === text) setDraft('') })
        .catch(error => setAttachmentError(String(error))).finally(() => setSendingMessage(false))
      return
    }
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
    // A reached budget that pauses holds back new turns only; the banner above the composer says so. The backend refuses
    // them too, so the draft stays here; the numbers are read again, in case the month or the budget changed.
    if (utility.budgetExceeded && utility.budgetBehavior === 'pause') { void refreshUtilitySummary(api); return }
    const atts = attachments
    setCommandNotice('')
    setDraft('')
    setAttachments([])
    void store.send(text, atts.length ? atts : undefined).catch(error => setAttachmentError(String(error)))
  }

  const slashQuery = /^\/[\w-]*$/.test(draft) ? draft.slice(1) : null
  const slashEntries = React.useMemo(() => menuEntries('app', commandMenu.skills, commandMenu.custom.filter(command => !snap.active?.commands?.some(own => own.name === command.name)).concat(snap.active?.commands ?? []), uiText), [commandMenu, snap.active?.commands])
  const slashMatches = slashQuery === null ? [] : filterMenu(slashEntries, slashQuery).filter(entry => !slashGroup || entry.group === slashGroup)
  const slashOpen = !asMessage && !slashDismissed && slashMatches.length > 0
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
      if (asMessage || !Array.from(event.dataTransfer.types).includes('Files')) return
      event.preventDefault(); event.stopPropagation()
      dragDepth.current += 1
      setDropping(true)
    },
    onDragOver: (event: React.DragEvent<HTMLDivElement>) => {
      if (asMessage || !Array.from(event.dataTransfer.types).includes('Files')) return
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
      if (asMessage || !event.dataTransfer.files.length) return
      event.preventDefault(); event.stopPropagation()
      clearDrop()
      void addFiles(event.dataTransfer.files)
    },
  }

  const paneTabs = conversationId && hasTurns ? <PaneTabs id={paneId} view={paneView} onChange={showPane} /> : null
  return (
    <div className="assistant-page" aria-busy={!snap.ready}>
      <div className={`assistant-page-head${sidebar ? ' assistant-mobile-chat-head' : ''}${paneTabs && !sidebar ? ' has-pane-tabs' : ''}${remote && !sidebar ? ' has-source-icon' : ''}`}>
        {sidebar && <button className="assistant-iconbtn" aria-label={uiText('assistant.mobile.back')} title={uiText('assistant.mobile.back')} onClick={sidebar.onBack}><ChevronLeft /></button>}
        {remote && !sidebar && <RemoteIcon className={`assistant-page-source-icon ${remoteIconClass}`} />}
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
          {remote && <div className="assistant-page-subtitle">{remoteLabel}</div>}
        </div>}
        {sidebar ? <div className="assistant-mobile-chat-actions">
          {paneTabs}
          <button className="assistant-iconbtn" aria-label={uiText('assistant.mobile.settings')} title={uiText('assistant.mobile.settings')} onClick={sidebar.onProperties}><LuSettings /></button>
        </div> : <>{remote && <span className={`assistant-connection-indicator${connected ? ' is-connected' : ''}`} role="status" aria-label={connectionLabel} title={connectionLabel} />}
          {paneTabs && <div className="assistant-page-actions"><button type="button" className={`assistant-iconbtn assistant-page-search-btn${searchOpen ? ' is-open' : ''}`} aria-label={uiText(searchOpen ? 'assistant.search.close' : 'assistant.search.open')} data-tooltip={uiText(searchOpen ? 'assistant.search.close' : 'assistant.search.open')}
            onMouseDown={event => { if (searchOpen) event.preventDefault() }} onClick={searchOpen ? closeSearch : openSearch}>{searchOpen ? <X /> : <Search />}</button>{paneTabs}</div>}</>}
      </div>

      <div className="assistant-chat-body" ref={bodyRef}
        {...dragHandlers}
      >
      {paneView === 'trajectory' && conversationId ? <div className="assistant-trajectory-pane" id={`${paneId}-panel-trajectory`} role="tabpanel" aria-labelledby={`${paneId}-tab-trajectory`}><TrajectoryView conversationId={conversationId} onReveal={sidebar ? undefined : () => api.workspace.showProperties(instanceId, { segmentId: STEP_SEGMENT_ID })} /></div> : <div className="assistant-messages" ref={messagesRef} data-plugin-widget-layout="fill" {...(hasTurns ? { id: `${paneId}-panel-chat`, role: 'tabpanel', 'aria-labelledby': `${paneId}-tab-chat` } : {})}>
      <api.ui.ScrollPanel fill followEnd scrollToEndKey={`${draftId}:${scrollRequest}`} onAtEndChange={handleAtEndChange}>
      <div className={`assistant-message-content${navigatorShown ? ' has-navigator' : ''}`} ref={setMessageContent} {...dragHandlers}>
        {activity.error && <ErrorNotice error={activity.error} />}
        {snap.error && !messages.some(message => message.error && (message.content === snap.error || message.failure === snap.error)) && <ErrorNotice error={snap.error} />}
        {searchMarks.length > 0 && <div className="assistant-search-marks" aria-hidden="true">{searchMarks.map(mark => <span key={mark.key} className={`assistant-search-mark${mark.current ? ' is-current' : ''}`} style={{ left: mark.left, top: mark.top, width: mark.width, height: mark.height }} />)}</div>}
        {messages.length === 0 && !snap.streaming && !remote && (
          <div className="assistant-welcome">
            <h2>{uiText('assistant.welcome.prompt')}</h2>
            {snap.config && !connections.some((c) => c.configured) && (
              <div className="assistant-onboard">
                <p>{uiText('assistant.utility.noProviderHint')}</p>
                <button
                  type="button"
                  className="assistant-btn"
                  onClick={() => api.workspace.openSettings('ai-providers')}
                >
                  {uiText('assistant.utility.openProviders')}
                </button>
              </div>
            )}
          </div>
        )}
        <Transcript items={transcript} messages={messages} conversationId={conversationId} deliveries={deliveries} stats={stats} busy={snap.activeBusy} phase={snap.phase} retry={snap.retry}
          showTimestamps={showTimestamps} questionStates={questionStates} questionFocus={questionFocus.current} searchCurrent={searchItem} searchIndex={searchPositions}
          plan={snap.active?.mode === 'plan' && snap.active.plan ? snap.active.plan : undefined} notice={commandNotice || undefined}
          onAnswer={(questionId, option) => { setAttachmentError(''); void store.answerQuestion(questionId, option).catch(error => setAttachmentError(error instanceof Error ? error.message : String(error))) }}
          onStop={() => store.stop(snap.active?.id)}
          onOpenStep={hasTurns ? openStep : undefined}
          onOpenPlanFile={(path, event) => openFileFrom(path, event)}
          onRefinePlan={() => { void store.changePlan(snap.active!.plan!.id).then(() => inputRef.current?.focus()).catch(error => setAttachmentError(String(error))) }}
          onImplementPlan={() => { void store.implementPlan(snap.active!.plan!.id).catch(error => setAttachmentError(String(error))) }} />
        {snap.sessionState === 'AWAITING_APPROVAL' && <div className="assistant-run-status" role="status"><Hand />{uiText('assistant.run.approval')}</div>}
      </div>
      </api.ui.ScrollPanel>
      {navigatorShown && <LiveMessageNavigator items={navItems} area={messagesArea} content={messageContent} atEnd={!awayFromBottom} onJump={handleNavigatorJump} />}
      </div>}

      <div className="assistant-composer-dock">
      {/* Outside the scrolling list, so a waiting approval is in view wherever the list stands. */}
      {api.ui.GuardApproval && conversationId && <div className="assistant-dock-approval"><api.ui.GuardApproval conversationId={conversationId} /></div>}
      {utility.budgetExceeded && (
        <div className="assistant-budget-banner" role="status">
          <span>{utility.budgetReason || uiText('assistant.utility.budgetReached')}</span>
          <button type="button" className="assistant-btn assistant-btn-ghost" onClick={() => setAssistantWorkspaceView('budget')}>
            {uiText('assistant.utility.budget')}
          </button>
        </div>
      )}
      {awayFromBottom && paneView === 'chat' && !slashOpen && <button type="button" className="assistant-jump-latest" data-plugin-widget-occluder="" title={uiText('assistant.scroll.latest')} aria-label={uiText('assistant.scroll.latest')} onClick={jumpToLatest}><ArrowDown /></button>}
      {disconnected && (
        <div className="assistant-channel-banner" role="status">
          <RemoteIcon className={remoteIconClass} />
          <div><span>{channel?.name || snap.active?.channelName || remoteLabel} · {connectionLabel}</span><span>{uiText('assistant.channel.notShown', { channel: remoteLabel })}</span></div>
        </div>
      )}
        <div
          className={`assistant-composer${snap.streaming ? ' is-streaming' : ''}${danger ? ' is-dangerous' : ''}`}
        >
          {slashOpen && <SlashMenu entries={slashMatches} selected={slashSelected} onSelect={chooseSlash} onHover={setSlashIndex} />}
          {attachmentError && <ErrorNotice error={attachmentError} />}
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
                disabled={attaching || asMessage}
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
            placeholder={asMessage ? uiText('assistant.channel.sendAsMessageHint', { channel: remoteLabel }) : snap.active?.mode === 'plan' && !snap.activeBusy ? uiText(snap.active.plan?.status === 'changes' ? 'assistant.plan.changesPlaceholder' : 'assistant.plan.placeholder') : composerHint(snap.activeBusy, sendOnEnter)}
            aria-controls={slashOpen ? 'assistant-slash-menu' : undefined}
            aria-activedescendant={slashOpen ? slashOptionId(slashMatches[slashSelected]) : undefined}
            rows={1}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value)
              setSlashDismissed(false); setSlashIndex(0); setSlashMoved(false); if (!e.target.value.startsWith('/')) setSlashGroup(undefined)
              fitInput(e.currentTarget)
            }}
            onPaste={event => { if (!asMessage && event.clipboardData.files.length) { event.preventDefault(); void addFiles(event.clipboardData.files) } }}
            onKeyDown={(e) => composerKeyDown(e, submit)}
          />
            <div className="assistant-composer-right">
              {snap.activeBusy && (
                <button type="button" className="assistant-send-round assistant-send-stop" title={uiText('auto.9e253470c876')} aria-label={uiText('auto.9e253470c876')} onClick={() => store.stop()}>
                  <Stop className="" />
                </button>
              )}
              {snap.activeBusy && !asMessage && (draft.trim() || attachments.length > 0) && <button type="button" className="assistant-send-round assistant-steer" title={uiText('assistant.queue.steer')} aria-label={uiText('assistant.queue.steer')} disabled={attaching} onClick={() => {
                const promise = store.send(draft, attachments.length ? attachments : undefined)
                const item = store.getSnapshot().active?.pendingMessages?.at(-1)
                setDraft(''); setAttachments([])
                if (item) void store.steerQueued(item.id)
                void promise.catch(error => setAttachmentError(String(error)))
              }}><Steer /></button>}
              {(!snap.activeBusy || draft.trim() || attachments.length > 0) && <button
                  type="button"
                  className="assistant-send-round"
                  title={uiText(asMessage ? 'assistant.channel.sendAsMessage' : snap.activeBusy ? 'assistant.queue.add' : 'auto.9bc2575c3930')}
                  aria-label={uiText(asMessage ? 'assistant.channel.sendAsMessage' : snap.activeBusy ? 'assistant.queue.add' : 'auto.9bc2575c3930')}
                  onClick={submit}
                  disabled={asMessage ? !draft.trim() || attachments.length > 0 || sendingMessage || snap.activeBusy : (!draft.trim() && attachments.length === 0) || attaching}
                >
                  {snap.activeBusy && !asMessage ? <Queue /> : <ReturnKey />}
                </button>}
            </div>
          </div>
        </div>
      <div className="assistant-composer-meta">
        {remote && <button type="button" role="switch" className="assistant-as-message" aria-checked={asMessage} title={uiText('assistant.channel.sendAsMessageHint', { channel: remoteLabel })}
          onClick={() => { setMessageMode(asMessage ? undefined : conversationId); setSlashGroup(undefined); inputRef.current?.focus() }}>{asMessage && <Check />}{uiText('assistant.channel.sendAsMessage')}</button>}
        {snap.active?.mode === 'plan' && <span className="assistant-plan-mode" title={uiText('assistant.plan.description')}><ReadBook />{uiText('assistant.plan.label')}</span>}
        <button ref={modelLabelRef} type="button" className="assistant-model-label" disabled={snap.activeBusy}
          aria-label={`${uiText('assistant.composer.model')}: ${selectedModelLabel}${selectedEffort ? ` ${uiText(`assistant.effort.${selectedEffort}`)}` : ''}`} aria-haspopup="menu" aria-expanded={modelMenuOpen}
          title={snap.active?.model?.model ?? uiText('auto.c614ba7c453c')}
          onClick={event => openModelMenu(event.currentTarget)}
        ><span className="assistant-model-name">{selectedModelLabel}</span>{selectedEffort && <span className="assistant-model-effort">{uiText(`assistant.effort.${selectedEffort}`)}</span>}</button>
        <PermissionControl disabled={snap.activeBusy} onChanged={() => { void store.reloadConfig().catch(error => setAttachmentError(String(error))) }} />
        {utility.mcpTotal > 0 && (
          <button
            type="button"
            className="assistant-meta-pill"
            onClick={() => setAssistantWorkspaceView('mcp')}
            title={uiText('assistant.utility.mcp')}
          >
            MCP: {utility.mcpConnected}/{utility.mcpTotal}
          </button>
        )}
        <ConversationChip stats={stats} usage={contextWindow ?? undefined} breakdown={snap.contextUsage?.breakdown} />
      </div>
      </div>
      {dropping && !asMessage && <div className="assistant-drop-overlay" role="status"><span>{uiText('assistant.attachment.drop')}</span></div>}
      </div>
    </div>
  )
}
