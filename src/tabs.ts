import type { MouseEvent } from 'react'
import type { ValleyPluginApi } from './api'
import type { getStore } from './store'
import { api } from './runtime'

type Store = ReturnType<typeof getStore>

/**
 * Assistant main tabs. The tab without an instance shows the store's active chat, as it always has. A ⌘-click (or middle
 * click) on a conversation opens a tab pinned to it: its instanceId is the conversation id. The store shows one
 * conversation at a time, so a pinned tab makes its conversation the active chat whenever it becomes the focused tab, and
 * the unpinned tab gets back the chat it last showed when it is focused again.
 */
export const opensInNewTab = (event: { metaKey: boolean; ctrlKey: boolean; button?: number }): boolean => api.ui.hasModKey(event) || event.button === 1

/** The conversation of the focused Assistant tab when that tab is pinned to one. */
export function focusedPinnedChat(pluginApi: ValleyPluginApi = api): string | undefined {
  const active = pluginApi.getState().activePluginTab
  return active?.pluginId === pluginApi.pluginId && active.instanceId ? active.instanceId : undefined
}

/** Show a conversation in its own tab: `newTab` always opens one, otherwise its tab is revealed or the active tab takes it. */
export function openChatTab(id: string, title: string, newTab: boolean): void {
  api.workspace.openMainTab({ instanceId: id, title, newTab })
}

/** Open a realm file from a click, in a new tab for ⌘-click or middle click. */
export function openFileFrom(path: string, event: { metaKey: boolean; ctrlKey: boolean; button?: number }): void {
  if (opensInNewTab(event)) api.workspace.openFile(path, undefined, { newTab: true })
  else api.workspace.openFile(path)
}

/** Click and middle-click handlers for a button that opens a realm file. */
export function fileOpenHandlers(path: string): { onClick(event: MouseEvent): void; onAuxClick(event: MouseEvent): void } {
  return {
    onClick: event => openFileFrom(path, event),
    onAuxClick: event => { if (event.button !== 1) return; event.preventDefault(); openFileFrom(path, event) }
  }
}

let unpinned: { remember(id: string): void } | null = null
/** The unpinned tab, restored in the background while a pinned tab is focused, keeps this chat for when it is focused. */
export function rememberUnpinnedChat(id: string): void { unpinned?.remember(id) }

let switching: Promise<void> = Promise.resolve()
/** Resolves once the chat of the tab that was focused last is shown, so a route opened in that tab is not covered by it. */
export const tabChatSettled = (): Promise<void> => switching

export function registerAssistantTabs(pluginApi: ValleyPluginApi, store: Store): () => void {
  let unpinnedChat = store.getSnapshot().active?.id
  let shown = unpinnedChat
  let syncing: string | undefined
  const controller = { remember: (id: string) => { unpinnedChat = id } }
  unpinned = controller
  const sync = (): void => {
    const active = pluginApi.getState().activePluginTab
    if (active?.pluginId !== pluginApi.pluginId) return
    const target = active.instanceId || unpinnedChat
    if (!target || target === store.getSnapshot().active?.id) return
    syncing = target
    switching = store.whenReady.then(() => store.openChat(target, false)).then(() => undefined, () => undefined)
  }
  const offStore = store.subscribe(() => {
    const id = store.getSnapshot().active?.id
    if (id === shown) return
    shown = id
    // A chat that a pinned tab's focus switched to belongs to that tab; any other change of chat is the unpinned tab's.
    if (id && id === syncing) { syncing = undefined; return }
    if (id && id !== focusedPinnedChat(pluginApi)) unpinnedChat = id
  })
  const offState = pluginApi.subscribeState(['activePluginTab'], sync)
  return () => {
    offStore()
    offState()
    if (unpinned === controller) unpinned = null
  }
}
