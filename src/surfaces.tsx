import type { ValleyPluginApi } from './api'
import { PLUGIN_SURFACE_V1, type PluginInspectionSubject, type PluginProperty, type PluginSegmentViewProps } from '@valley/plugin-sdk'
import type { AiPersonality } from './types'
import { api, React } from './runtime'
import { useAssistant } from './hooks'
import { getStore, type AssistantSnapshot } from './store'
import { readConversation } from './commands'
import { ChatDetail } from './Settings'
import { uiText } from './localization'
import { focusedPinnedChat, rememberUnpinnedChat, tabChatSettled } from './tabs'
import { StepInspector } from './trajectory/StepInspector'
import { selectionStore } from './trajectory/selection'
import { ConversationOverview, ConversationUsage, InsightRows, type InsightRow } from './trajectory/ConversationInsights'
import { contextWindowUsage, modelContextWindow } from './contextUsage'
import type { ConversationStatistics } from './trajectory/types'

export function ConversationProperties({ subject, titleField }: { subject?: PluginInspectionSubject; titleField?: boolean }): React.ReactElement {
  const { snap, store } = useAssistant()
  const [personalities, setPersonalities] = React.useState<AiPersonality[]>([])
  React.useEffect(() => { let live = true; void api.assistant.listPersonalities().then((result) => { if (live) setPersonalities(result.data?.personalities ?? []) }); return () => { live = false } }, [])
  const id = subject?.item?.id ?? snap.active?.id
  const summary = snap.threads.find((thread) => thread.id === id) ?? (snap.active?.id === id ? snap.active : undefined)
  if (!id) return <div className="right-panel-body props-info"><dl className="props-info-table"><div className="props-info-row"><dt className="props-info-key">{uiText('assistant.surface.conversations')}</dt><dd className="props-info-value">{snap.threads.length}</dd></div></dl></div>
  if (!summary) return <div className="right-panel-body" role="alert">{uiText('assistant.surface.missing')}</div>
  return <div className="assistant-properties-frame" data-plugin-widget-layout="fill">
    <api.ui.ScrollPanel fill bodyClassName="assistant-properties-scroll">
      <div className="assistant-insights" data-tab="conversation">
        <ChatDetail key={id} summary={summary} personalities={personalities} connections={snap.config?.connections ?? []} embedded titleField={titleField} backTo="" onBack={() => {}} onChanged={() => store.reloadThreads()} />
      </div>
    </api.ui.ScrollPanel>
  </div>
}

function modelSelection(snap: AssistantSnapshot): string {
  const model = snap.active?.model
  const connection = snap.config?.connections.find(value => value.id === model?.connectionId)
  return model ? connection?.models.find(value => value.id === model.model)?.label || model.model : uiText('assistant.footer.auto')
}

function sourceLabel(source: string | undefined): string {
  return source === 'telegram' ? 'Telegram' : source === 'whatsapp' ? 'WhatsApp' : uiText('plugin.assistant.section.chat')
}

/** Identity and state of the conversation: title once, status, source, access and model selection. */
export function identityRows(snap: AssistantSnapshot, id: string): InsightRow[] {
  const summary = snap.threads.find(thread => thread.id === id) ?? (snap.active?.id === id ? snap.active : undefined)
  const active = snap.active?.id === id ? snap.active : undefined
  const unknown = uiText('assistant.trajectory.unknown')
  return [
    { key: 'title', label: uiText('assistant.footer.title'), value: summary?.title || unknown },
    { key: 'status', label: uiText('assistant.footer.status'), value: active ? uiText(`assistant.footer.state.${footerStatus(snap)}`) : unknown },
    { key: 'source', label: uiText('assistant.footer.source'), value: summary ? sourceLabel(summary.source) : unknown },
    { key: 'access', label: uiText('assistant.footer.access'), value: uiText(snap.dangerous?.enabled ? 'assistant.permissions.full' : 'assistant.permissions.realm') },
    { key: 'model', label: uiText('assistant.footer.model'), value: active ? modelSelection(snap) : unknown }
  ]
}

/** The Info tab: identity first, then Overview, Timing and Tools from the conversation's statistics. */
export function ConversationInfo({ subject }: { subject?: PluginInspectionSubject }): React.ReactElement {
  const { snap } = useAssistant()
  const id = subject?.item?.id ?? snap.active?.id
  const summary = id ? snap.threads.find(thread => thread.id === id) ?? (snap.active?.id === id ? snap.active : undefined) : undefined
  if (!id) return <div className="right-panel-body props-info"><dl className="props-info-table"><div className="props-info-row"><dt className="props-info-key">{uiText('assistant.surface.conversations')}</dt><dd className="props-info-value">{snap.threads.length}</dd></div></dl></div>
  if (!summary) return <div className="right-panel-body" role="alert">{uiText('assistant.surface.missing')}</div>
  const active = snap.active?.id === id ? snap.active : undefined
  return <div className="assistant-properties-frame" data-plugin-widget-layout="fill">
    <api.ui.ScrollPanel fill bodyClassName="assistant-properties-scroll">
      <div className="assistant-insights" data-tab="info">
        <div className="assistant-insight-identity"><InsightRows rows={identityRows(snap, id)} /></div>
        <ConversationOverview key={`overview:${id}`} conversationId={id} createdAt={active?.createdAt} updatedAt={summary.updatedAt} />
      </div>
    </api.ui.ScrollPanel>
  </div>
}

/** The Usage tab: Context, Tokens and Models of the open conversation. */
export function UsageProperties({ subject }: { subject?: PluginInspectionSubject }): React.ReactElement {
  const { snap } = useAssistant()
  const id = subject?.item?.id ?? snap.active?.id
  const active = id && snap.active?.id === id ? snap.active : undefined
  const usage = active ? contextWindowUsage(snap.contextUsage?.inputTokens, active.model ? modelContextWindow(active.model, snap.config) : snap.contextUsage?.capacity) : null
  const saved = Boolean(id && (snap.threads.some(thread => thread.id === id) || active?.messages.length))
  return <div className="assistant-properties-frame" data-plugin-widget-layout="fill">
    <api.ui.ScrollPanel fill bodyClassName="assistant-properties-scroll">
      <ConversationUsage key={`usage:${id ?? ''}`} conversationId={saved ? id : undefined} usage={usage ?? undefined} breakdown={active ? snap.contextUsage?.breakdown : undefined} />
    </api.ui.ScrollPanel>
  </div>
}

/** The Properties tabs `ui.propertiesSegments` names; the host hands each the subject of the panel. */
export const InfoView = ({ subject }: PluginSegmentViewProps): React.ReactElement => <ConversationInfo subject={subject.subject} />
export const PropertiesView = ({ subject }: PluginSegmentViewProps): React.ReactElement => <ConversationProperties subject={subject.subject} />
export const UsageView = ({ subject }: PluginSegmentViewProps): React.ReactElement => <UsageProperties subject={subject.subject} />
export function StepView(): React.ReactElement {
  const { snap } = useAssistant()
  return <StepInspector activeConversationId={snap.active?.id ?? null} />
}

function footerStatus(snap: AssistantSnapshot): string {
  if (snap.error || snap.sessionState === 'FAILED') return 'error'
  if (snap.stopped) return 'stopped'
  if (snap.sessionState === 'AWAITING_APPROVAL') return 'approval'
  if (snap.sessionState === 'AWAITING_QUESTION' || !snap.activeBusy && snap.active?.plan?.status === 'review') return 'input'
  if (snap.sessionState === 'QUEUED') return 'queued'
  if (snap.sessionState === 'PREPARING') return 'preparing'
  if (snap.sessionState === 'COMPACTING') return 'compacting'
  if (snap.activeBusy) {
    if (snap.phase === 'working' || snap.sessionState === 'AWAITING_TOOLS') return 'working'
    return snap.streamingText ? 'writing' : 'thinking'
  }
  if (snap.queuePaused && snap.active?.pendingMessages?.length) return 'paused'
  const last = [...(snap.active?.messages ?? [])].reverse().find(message => message.role === 'user' || message.role === 'assistant')
  return last?.error ? 'error' : last?.role === 'assistant' && !last.toolCalls?.length && last.content.trim() ? 'finished' : 'ready'
}

function footerItems(snap: AssistantSnapshot): Record<string, { text: string }> {
  const chat = snap.active
  const messages = chat?.messages.filter(message => ['user', 'assistant'].includes(message.role) && !message.toolCalls?.length && !message.error && message.content.trim()).length ?? 0
  return {
    title: { text: chat?.title || uiText('manifest.name') },
    status: { text: uiText(`assistant.footer.state.${footerStatus(snap)}`) },
    model: { text: modelSelection(snap) },
    messages: { text: `${uiText('assistant.footer.messages')}: ${messages}` },
    queued: { text: `${uiText('assistant.footer.queued')}: ${chat?.pendingMessages?.length ?? 0}` },
    running: { text: `${uiText('assistant.footer.running')}: ${snap.runningChatCount ?? 0}` },
    access: { text: uiText(snap.dangerous?.enabled ? 'assistant.permissions.full' : 'assistant.permissions.realm') },
    source: { text: sourceLabel(chat?.source) }
  }
}

const counts = ['messages', 'turns', 'steps', 'toolCalls', 'failedSteps', 'cancelledSteps', 'attachments'] as const

/** The values the host reads without this plugin's code (`ui.published`): the open conversation, the footer and the facts of the Properties tabs. */
function publishSurfaces(pluginApi: ValleyPluginApi): () => void {
  const store = getStore(pluginApi), selection = selectionStore(), sent = new Map<string, string>()
  let live = true, statistics: { of: string; value?: ConversationStatistics } | undefined
  const set = (key: string, value: unknown): void => {
    const text = JSON.stringify(value)
    if (sent.get(key) === text) return
    sent.set(key, text)
    const failed = (): void => { if (sent.get(key) === text) sent.delete(key) }
    void pluginApi.published.set(key, value).then(result => { if (!result.ok) failed() }, failed)
  }
  const readStatistics = (id: string, of: string): void => {
    statistics = { of }
    void pluginApi.backend.call<ConversationStatistics>('trajectory.stats', { conversationId: id }).catch(() => undefined).then(value => {
      if (!live || statistics?.of !== of) return
      statistics = { of, value }
      publish()
    })
  }
  const publish = (): void => {
    const snap = store.getSnapshot(), chat = snap.active
    set('conversation', chat ? { title: chat.title || uiText('manifest.name'), itemId: chat.id, chatId: chat.id } : { title: uiText('manifest.name') })
    set('footer', { items: footerItems(snap) })
    const summary = chat && snap.threads.find(thread => thread.id === chat.id)
    const count: PluginProperty[] = [{ id: 'count', label: uiText('assistant.surface.conversations'), value: snap.threads.length, readOnly: true }]
    if (chat && summary) { const of = `${chat.id}\n${summary.updatedAt}`; if (statistics?.of !== of) readStatistics(chat.id, of) } else statistics = undefined
    set('info', chat ? [
      ...identityRows(snap, chat.id).map((row): PluginProperty => ({ id: row.key, label: row.label, value: String(row.value), readOnly: true, type: 'text' })),
      ...counts.map((key): PluginProperty => ({ id: key, label: uiText(`assistant.insights.${key}`), value: statistics?.value?.[key] ?? null, readOnly: true, type: 'number' }))
    ] : count)
    set('properties', chat ? [
      { id: 'title', label: uiText('assistant.surface.title'), value: chat.title, type: 'text' },
      { id: 'pinned', label: uiText('assistant.surface.pinned'), value: (summary ?? chat).pinned === true, type: 'boolean' },
      { id: 'model', label: uiText('auto.6dcf16e1c5d3'), value: chat.model ? { ...chat.model } : null, type: 'json' },
      { id: 'profileId', label: uiText('auto.ed58f29743f8'), value: chat.profileId ?? '', type: 'text' },
      { id: 'commands', label: uiText('auto.633cad38d705'), value: (chat.commands ?? []).map(command => ({ ...command })), type: 'json' }
    ] satisfies PluginProperty[] : count)
    set('usage', [
      { id: 'contextTokens', label: uiText('assistant.insights.context'), value: snap.contextUsage?.inputTokens ?? null, readOnly: true, type: 'number' },
      { id: 'contextWindow', label: uiText('assistant.insights.contextWindow'), value: (chat?.model ? modelContextWindow(chat.model, snap.config) : snap.contextUsage?.capacity) ?? null, readOnly: true, type: 'number' }
    ] satisfies PluginProperty[])
    const step = selection.get(), shown = step.conversationId && step.conversationId === chat?.id ? step : undefined
    set('step', [
      { id: 'conversationId', label: uiText('assistant.surface.conversation'), value: shown?.conversationId ?? null, readOnly: true, type: 'text' },
      { id: 'stepId', label: uiText('assistant.trajectory.inspector.segment'), value: shown?.recordId ?? null, readOnly: true, type: 'text' },
      { id: 'tab', label: uiText('assistant.trajectory.inspector.tabs'), value: shown ? shown.tab : null, readOnly: true, type: 'text' }
    ] satisfies PluginProperty[])
  }
  const offs = [store.subscribe(publish), selection.subscribe(publish)]
  publish()
  return () => { live = false; offs.forEach(off => off()) }
}

export function registerAssistantSurfaces(pluginApi: ValleyPluginApi): () => void {
  const store = getStore(pluginApi)
  const surfaces = ['main_workspace', 'left_sidebar', 'right_sidebar'] as const
  const offs = surfaces.map((surface) => pluginApi.interop.extensions.provide(PLUGIN_SURFACE_V1, {
    id: `assistant.${surface}`, surface, subscribe: store.subscribe,
    getSnapshot: (instanceId) => {
      const snap = store.getSnapshot()
      // A main tab with an instance is pinned to that conversation, whichever chat is active.
      const pinned = surface === 'main_workspace' && instanceId ? instanceId : undefined
      const selected = pinned ? snap.threads.find(thread => thread.id === pinned) ?? (snap.active?.id === pinned ? snap.active : undefined) : snap.active
      return { title: selected?.title || uiText('manifest.name'), view: {},
        ...(selected ? { item: { id: selected.id, title: selected.title, state: { chatId: selected.id } } } : {}),
        ...(pinned ? {} : { navigation: { canGoBack: snap.canGoBack, canGoForward: snap.canGoForward, goBack: () => store.goBack(), goForward: () => store.goForward() } })
      }
    },
    restore: async (state, instanceId, context) => {
      await store.whenReady
      if (surface === 'main_workspace' && instanceId) {
        if (!context?.background) await store.openChat(instanceId, false)
        return
      }
      if (context?.route === 'new') { await tabChatSettled(); store.newChat(); return }
      if (state.chatId === undefined || (context?.background && surface !== 'main_workspace')) return
      if (context?.background && store.hasUserSelection) return
      if (surface === 'main_workspace' && context?.background && typeof state.chatId === 'string' && state.chatId && focusedPinnedChat(pluginApi)) { rememberUnpinnedChat(state.chatId); return }
      if (typeof state.chatId !== 'string' || !state.chatId) throw new Error('Invalid conversation bookmark. Choose another conversation.')
      await readConversation(pluginApi, state.chatId)
      await tabChatSettled()
      await store.openChat(state.chatId)
    }
  }))
  offs.push(publishSurfaces(pluginApi))
  return () => { offs.forEach((off) => off()) }
}
