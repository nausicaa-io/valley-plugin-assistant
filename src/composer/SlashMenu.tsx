import { React } from '../runtime'
import { uiText } from '../localization'
import type { MenuEntry, MenuGroup } from '../commands/registry'

export const slashOptionId = (entry: Pick<MenuEntry, 'id'>): string => `assistant-slash-${entry.id.replace(/[^a-z0-9_-]/gi, '-')}`

/**
 * Host widgets (the Markdown of the replies, their meta rows and tooltips) paint above the plugin frame unless an occluder
 * leaves a hole for them. The menu re-announces its bounds when it opens, when the filter changes its rows and whenever it
 * changes size: a changed attribute is what the SDK's occluder watch reacts to.
 */
export function useOccluderBounds(element: React.RefObject<HTMLElement | null>, key: string): void {
  const revision = React.useRef(0)
  React.useLayoutEffect(() => {
    const node = element.current
    if (!node) return
    const announce = (): void => { node.dataset.occluderRevision = String(++revision.current) }
    announce()
    const Observer = node.ownerDocument.defaultView?.ResizeObserver
    if (!Observer) return
    const observer = new Observer(announce)
    observer.observe(node)
    return () => observer.disconnect()
  }, [element, key])
}

const GROUP_TITLE: Record<MenuGroup, string> = { commands: 'assistant.command.slash.group.commands', skills: 'assistant.command.slash.group.skills', custom: 'assistant.command.slash.group.custom' }

/**
 * The slash menu above the composer: exactly as wide as the composer box (its edges on the box's edges), on the opaque
 * menu surface, grouped Commands / Skills / Custom, each row the name, its argument hint and its description.
 */
export function SlashMenu({ entries, selected, onSelect, onHover }: { entries: readonly MenuEntry[]; selected: number; onSelect(entry: MenuEntry): void; onHover(index: number): void }) {
  const menu = React.useRef<HTMLDivElement>(null), occluder = React.useRef<HTMLDivElement>(null)
  useOccluderBounds(occluder, entries.map(entry => entry.id).join('|'))
  React.useLayoutEffect(() => {
    const row = menu.current?.querySelector<HTMLElement>('[aria-selected="true"]')
    row?.scrollIntoView?.({ block: 'nearest' })
  }, [selected, entries])
  let previous: MenuGroup | undefined
  // The occluder is the menu plus 2px on every side (21 Nov): host-drawn replies were painting through its border at
  // the left and right edges, where the host's hole rounds a fractional width inward (brief C-R7).
  return <div ref={occluder} className="assistant-slash-occluder" data-plugin-widget-occluder=""><div ref={menu} className="assistant-slash-menu" id="assistant-slash-menu" role="listbox" aria-label={uiText('assistant.slash.title')}>
    {entries.map((entry, index) => {
      const heading = entry.group !== previous ? <div className="assistant-slash-group" role="presentation" key={`group:${entry.group}`}>{uiText(GROUP_TITLE[entry.group])}</div> : null
      previous = entry.group
      return <React.Fragment key={entry.id}>{heading}<button type="button" role="option" id={slashOptionId(entry)} aria-selected={index === selected}
        onMouseDown={event => event.preventDefault()} onMouseMove={() => { if (index !== selected) onHover(index) }} onClick={() => onSelect(entry)}>
        <span className="assistant-slash-name">/{entry.name}{entry.argument && <span className="assistant-slash-argument"> {entry.argument}</span>}</span>
        {entry.description && <span className="assistant-slash-description">{entry.description}</span>}
      </button></React.Fragment>
    })}
  </div></div>
}
