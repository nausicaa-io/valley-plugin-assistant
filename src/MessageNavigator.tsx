import { React } from './runtime'
import { uiText } from './localization'
import type { AiMessage } from './types'

export interface NavigatorItem {
  /** Position among the user messages, also the `data-nav-turn` of its row. */
  index: number
  prompt: string
  response: string
}

const PROMPT_LIMIT = 120
const RESPONSE_LIMIT = 280
/** Line pitch bounds: lines spread up to the largest pitch, compress down to the smallest, then the column scrolls. */
export const MAX_PITCH = 12
export const MIN_PITCH = 5
const COLUMN_MARGIN = 24
const MAX_COLUMN = 420
/** Narrower message areas hide the navigator rather than cover text. */
export const NAVIGATOR_MIN_WIDTH = 520
const PREVIEW_GAP = 8
const EDGE = 8

/** Plain text of Markdown for a preview: code, links, images, emphasis, headings, lists, tables and math markers removed. */
export function plainText(markdown: string): string {
  return markdown
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/~~~[^\n]*\n?/g, ' ')
    .replace(/<[^>\n]+>/g, ' ')
    .replace(/!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g, '$1')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
    .replace(/^\s{0,3}\[[^\]]+\]:\s.*$/gm, ' ')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/gm, '')
    .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{0,}:?\s*$/gm, ' ')
    .replace(/\|/g, ' ')
    .replace(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/gm, ' ')
    .replace(/\$\$?|\\[()[\]]/g, '')
    .replace(/(\*\*|__|~~|==)(.+?)\1/g, '$2')
    .replace(/(^|[^\w*])[*_]([^*_\n]+)[*_](?=[^\w*]|$)/g, '$1$2')
    .replace(/`+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text
}

/**
 * One item per user message, with the beginning of the turn's final reply: the last assistant message without tool calls
 * before the next user message.
 */
export function navigatorItems(messages: readonly AiMessage[]): NavigatorItem[] {
  const items: NavigatorItem[] = []
  let current: NavigatorItem | undefined
  for (const message of messages) {
    if (message.role === 'user') {
      current = { index: items.length, prompt: clip(plainText(message.displayContent ?? message.content), PROMPT_LIMIT), response: '' }
      items.push(current)
    } else if (current && message.role === 'assistant' && !message.toolCalls?.length && !message.error) {
      const text = plainText(message.displayContent ?? message.content)
      if (text) current.response = clip(text, RESPONSE_LIMIT)
    }
  }
  return items
}

/** Line pitch and column height for `count` lines in `available` pixels: spread evenly, compressed down to MIN_PITCH, then scrolling. */
export function navigatorLayout(count: number, available: number): { pitch: number; height: number; scrolls: boolean } {
  const room = Math.max(MIN_PITCH * 2, Math.min(MAX_COLUMN, available - 2 * COLUMN_MARGIN))
  const pitch = Math.max(MIN_PITCH, Math.min(MAX_PITCH, room / Math.max(1, count)))
  const content = pitch * count
  return { pitch, height: Math.min(content, room), scrolls: content > room + 0.5 }
}

/**
 * The user message being read: the last one whose top is above the reading line, a third into the shown part (at most
 * 120px), or the last message while the conversation is scrolled to its end.
 */
export function readingIndex(anchors: readonly number[], visible: { top: number; bottom: number } | undefined, atEnd: boolean): number {
  if (!anchors.length) return -1
  if (atEnd || !visible) return atEnd ? anchors.length - 1 : 0
  const line = visible.top + Math.min(120, (visible.bottom - visible.top) / 3)
  let index = 0
  for (let at = 0; at < anchors.length; at++) if (anchors[at] <= line) index = at
  return index
}

/** Focus from the keyboard shows the preview; the focus a click leaves behind does not. */
function keyboardFocus(element: HTMLElement): boolean {
  try { return element.matches(':focus-visible') } catch { return true }
}

/**
 * Which user message the conversation shows. A host scroll panel moves the whole content document instead of scrolling
 * inside it, so no scroll event reaches the plugin: observing the actual turn rows (`[data-nav-owner]` / `[data-nav-turn]`)
 * with one IntersectionObserver tracks the active turn without injecting synthetic mark nodes or forcing layout on scroll.
 */
export function useReadingIndex(content: HTMLElement | null, count: number, atEnd: boolean): number {
  const [observed, setObserved] = React.useState(0)
  React.useEffect(() => {
    const view = content?.ownerDocument.defaultView as (Window & typeof globalThis) | null | undefined
    if (!content || !view?.IntersectionObserver || count < 2) return
    const visible = new Map<Element, { turn: number; top: number; iTop: number; iBottom: number }>()
    const pick = (): void => {
      if (!visible.size) return
      let minTop = Infinity
      let maxBottom = -Infinity
      for (const entry of visible.values()) {
        if (entry.iTop < minTop) minTop = entry.iTop
        if (entry.iBottom > maxBottom) maxBottom = entry.iBottom
      }
      const line = minTop + Math.min(120, Math.max(0, maxBottom - minTop) / 3)
      let best = -1
      let lowest = Infinity
      for (const entry of visible.values()) {
        if (entry.turn < lowest) lowest = entry.turn
        if (entry.top <= line && entry.turn > best) best = entry.turn
      }
      const next = best >= 0 ? best : Number.isFinite(lowest) ? lowest : 0
      setObserved(previous => previous === next ? previous : next)
    }
    const observer = new view.IntersectionObserver(entries => {
      for (const entry of entries) {
        const element = entry.target as HTMLElement
        const raw = element.dataset.navOwner ?? element.dataset.navTurn
        const turn = Number(raw)
        if (!Number.isFinite(turn)) continue
        if (entry.isIntersecting) {
          visible.set(element, {
            turn,
            top: entry.boundingClientRect.top,
            iTop: entry.intersectionRect.top,
            iBottom: entry.intersectionRect.bottom
          })
        } else {
          visible.delete(element)
        }
      }
      pick()
    })
    const tracked = new Set<Element>()
    const syncTargets = (): void => {
      const owners = content.querySelectorAll<HTMLElement>('[data-nav-owner]')
      const targets = owners.length ? owners : content.querySelectorAll<HTMLElement>('[data-nav-turn]')
      const present = new Set<Element>(targets)
      for (const element of tracked) {
        if (!present.has(element)) { observer.unobserve(element); visible.delete(element); tracked.delete(element) }
      }
      for (const element of present) {
        if (!tracked.has(element)) { observer.observe(element); tracked.add(element) }
      }
    }
    syncTargets()
    const mutations = view.MutationObserver ? new view.MutationObserver(syncTargets) : null
    mutations?.observe(content, { childList: true })
    return () => { mutations?.disconnect(); observer.disconnect(); visible.clear(); tracked.clear() }
  }, [content, count])
  if (count <= 0) return -1
  if (!content || atEnd) return atEnd ? count - 1 : 0
  return Math.max(0, Math.min(count - 1, observed))
}

/**
 * Self-contained navigator that owns the IntersectionObserver reading index so scroll-driven turn changes
 * re-render only the navigator rail, never the chat transcript or its Markdown widgets.
 */
export function LiveMessageNavigator(props: Omit<React.ComponentProps<typeof MessageNavigator>, 'active'> & { atEnd: boolean }): React.ReactElement | null {
  const active = useReadingIndex(props.content ?? null, props.items.length, props.atEnd)
  return <MessageNavigator {...props} active={active} />
}

/** Scrolls the conversation so the user message is at the top of the view; the host panel scrolls for the frame. */
export function jumpToMessage(content: HTMLElement | null, index: number): boolean {
  const anchor = content?.querySelector<HTMLElement>(`[data-nav-turn="${index}"]`)
  if (!anchor) return false
  const reduced = anchor.ownerDocument.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  anchor.scrollIntoView({ block: 'start', behavior: reduced ? 'auto' : 'smooth' })
  return true
}

/**
 * The message navigator at the left edge of the chat: one line per user message, the one being read longer and brighter.
 * It is one tab stop (arrow keys, Home and End move, Enter or Space jumps); hover or focus shows the message and the
 * beginning of its reply to the right. The column and the preview paint over the host message widgets as widget occluders.
 */
export function MessageNavigator({ items, active, area, content, onJump }: { items: readonly NavigatorItem[]; active: number; area: { width: number; height: number }; content?: HTMLElement | null; onJump(index: number): void }): React.ReactElement | null {
  const [focused, setFocused] = React.useState<number>()
  const [hovered, setHovered] = React.useState<number>()
  const [cursor, setCursor] = React.useState<number>()
  const column = React.useRef<HTMLDivElement>(null)
  const scroller = React.useRef<HTMLDivElement>(null)
  const preview = React.useRef<HTMLDivElement>(null)
  const previewId = React.useId().replace(/:/g, '')
  const layout = navigatorLayout(items.length, area.height)
  const current = cursor !== undefined && cursor < items.length ? cursor : Math.max(0, Math.min(items.length - 1, active))
  const shown = hovered ?? focused
  // A pointer that leaves the column straight onto the host-drawn messages gives this frame no leave event; any move it
  // makes in the message content document or elsewhere in this frame ends the hover instead.
  React.useEffect(() => {
    const own = column.current?.ownerDocument
    if (hovered === undefined || !own) return
    const docs = [...new Set([own, content?.ownerDocument].filter((doc): doc is Document => Boolean(doc)))]
    const end = (event: Event): void => { if (!column.current?.contains(event.target as Node)) setHovered(undefined) }
    const blur = (): void => setHovered(undefined)
    for (const doc of docs) { doc.addEventListener('pointermove', end, true); doc.addEventListener('pointerdown', end, true); doc.defaultView?.addEventListener('blur', blur) }
    return () => { for (const doc of docs) { doc.removeEventListener('pointermove', end, true); doc.removeEventListener('pointerdown', end, true); doc.defaultView?.removeEventListener('blur', blur) } }
  }, [hovered, content])
  // Keep the line being read inside a scrolling column, without scrolling anything outside it.
  React.useLayoutEffect(() => {
    const element = scroller.current
    if (!element || !layout.scrolls || hovered !== undefined) return
    const center = (focused ?? active) * layout.pitch + layout.pitch / 2
    if (center < element.scrollTop + layout.pitch * 2 || center > element.scrollTop + element.clientHeight - layout.pitch * 2) element.scrollTop = Math.max(0, center - element.clientHeight / 2)
  }, [active, focused, hovered, layout.pitch, layout.scrolls])
  // The preview sits right of its line, vertically centred on it and kept inside the pane.
  React.useLayoutEffect(() => {
    const card = preview.current, frame = column.current
    if (!card || !frame || shown === undefined) return
    const line = frame.querySelector<HTMLElement>(`[data-index="${shown}"]`)
    const area = frame.offsetParent as HTMLElement | null
    if (!line || !area) return
    const box = area.getBoundingClientRect(), mark = line.getBoundingClientRect()
    const height = card.offsetHeight
    const top = Math.max(EDGE, Math.min(box.height - height - EDGE, mark.top + mark.height / 2 - box.top - height / 2))
    card.style.top = `${Math.round(top)}px`
    card.style.left = `${Math.round(frame.getBoundingClientRect().right - box.left + PREVIEW_GAP)}px`
  })
  if (items.length < 2 || area.width < NAVIGATOR_MIN_WIDTH) return null
  const move = (index: number) => {
    const next = Math.max(0, Math.min(items.length - 1, index))
    setCursor(next)
    column.current?.querySelector<HTMLElement>(`[data-index="${next}"]`)?.focus({ preventScroll: true })
  }
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const keys: Record<string, number> = { ArrowDown: current + 1, ArrowUp: current - 1, Home: 0, End: items.length - 1 }
    if (!(event.key in keys)) return
    event.preventDefault()
    move(keys[event.key])
  }
  const item = shown === undefined ? undefined : items[shown]
  const fallback = (index: number) => uiText('assistant.navigator.message', { count: index + 1 })
  return <>
    <nav ref={column} className="assistant-navigator" data-plugin-widget-occluder="" aria-label={uiText('assistant.navigator.label')} style={{ height: layout.height }}
      onPointerLeave={() => setHovered(undefined)} onKeyDown={onKeyDown}>
      <div ref={scroller} className="assistant-navigator-lines" data-scrolls={layout.scrolls || undefined}>
        <div style={{ height: layout.pitch * items.length, position: 'relative' }}>
          {items.map(value => <button key={value.index} type="button" data-index={value.index} className="assistant-navigator-line"
            style={{ top: value.index * layout.pitch, height: layout.pitch }}
            tabIndex={value.index === current ? 0 : -1}
            aria-label={value.prompt || fallback(value.index)}
            aria-current={value.index === active ? 'true' : undefined}
            aria-describedby={shown === value.index ? previewId : undefined}
            data-active={value.index === active || undefined}
            data-preview={shown === value.index || undefined}
            onPointerMove={() => { if (hovered !== value.index) setHovered(value.index) }}
            onFocus={event => { setCursor(value.index); if (keyboardFocus(event.currentTarget)) setFocused(value.index) }}
            onBlur={() => setFocused(undefined)}
            onClick={() => { setCursor(value.index); onJump(value.index) }} />)}
        </div>
      </div>
    </nav>
    {item && <div ref={preview} id={previewId} role="tooltip" className="assistant-navigator-preview" data-plugin-widget-occluder="" style={{ width: Math.min(300, area.width - 96) }}>
      <div className="assistant-navigator-prompt">{item.prompt || fallback(item.index)}</div>
      {item.response && <div className="assistant-navigator-response">{item.response}</div>}
    </div>}
  </>
}
