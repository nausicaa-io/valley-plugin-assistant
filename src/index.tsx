import { createAssistantApi, disposeAssistantConfiguration } from './api'
/**
 * Valley Assistant — a multi-provider, agentic AI chat that can both answer and
 * act inside the app through its own host APIs and provider-owned tools. It is
 * conducted by the user via the Markdown files of its data folder ("Mother of
 * the orchestra") and reachable over remote channels (Telegram and WhatsApp via
 * the same adapter layer).
 *
 * What the host shows without this code (commands, routes, bookmarks, Properties
 * tabs, footer details, search cards) is declared in `ui` of config.json. The
 * views it names are the exports below; the commands run in the backend.
 */
import type { ValleyPluginApi as HostApi, ValleyPluginModule } from '@valley/plugin-sdk'
import { initRuntime } from './runtime'
import { injectStyles } from './styles'
import { getStore, disposeStore } from './store'
import { initLocalization } from './localization'
import { registerAssistantSurfaces } from './surfaces'
import { registerAssistantTabs } from './tabs'

export { Panel as PanelView, SidebarPage as SidebarView } from './Panel'
export { Page as PageView } from './Page'
export { Settings as SettingsView } from './Settings'
export { InfoView, PropertiesView, UsageView, StepView } from './surfaces'

export function register(hostApi: HostApi): () => Promise<void> {
  const api = createAssistantApi(hostApi)
  initLocalization(api)
  initRuntime(api)
  const disposeStyles = injectStyles()
  // Instantiate the session-scoped engine eagerly so channels auto-start and
  // config/threads load before any view mounts.
  const store = getStore(api)
  const offBeforeUnload = api.runtime.onBeforeUnload(() => store.prepareUnload(), () => store.resumeAfterUnloadCancellation())
  const offSurfaces = registerAssistantSurfaces(api)
  const offTabs = registerAssistantTabs(api, store)
  // A command changed a stored conversation in the backend: the list and the open chat show it.
  const offEdited = api.backend.on('conversations.edited', payload => {
    const { id, operation } = payload as { id: string; operation: string }
    void store.whenReady.then(async () => {
      if (operation === 'deleted' && store.getSnapshot().active?.id === id) store.newChat(undefined, false)
      await store.reloadThreads()
      if (store.getSnapshot().active?.id === id) await store.openChat(id, false)
    }).catch(() => undefined)
  })
  let disposal: Promise<void> | undefined

  return () => {
    if (disposal) return disposal
    offSurfaces()
    offTabs()
    offEdited()
    offBeforeUnload()
    disposeAssistantConfiguration(api)
    const drained = disposeStore(api, store)
    disposeStyles()
    return disposal = drained
  }
}

const plugin: ValleyPluginModule = { register }
export default plugin
