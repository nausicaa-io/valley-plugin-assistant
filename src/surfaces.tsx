import type { ValleyPluginApi } from './api'
import { METADATA_PANEL_SEGMENT_V1, WORKSPACE_DETAILS_V1, provideBookmarkSurface, type PluginInspectionSubject } from '@valley/plugin-sdk'
import type { AiPersonality } from './types'
import { api, React } from './runtime'
import { useAssistant } from './hooks'
import { getStore, type AssistantSnapshot } from './store'
import { readConversation } from './commands'
import { ChatDetail } from './Settings'
import { uiText } from './localization'
import type { InteropValueSchema } from '@valley/plugin-sdk'
import { focusedPinnedChat, rememberUnpinnedChat } from './tabs'
import { STEP_SEGMENT_ID, StepInspector } from './trajectory/StepInspector'
import { selectionStore } from './trajectory/selection'
import { ConversationOverview, ConversationUsage, InsightRows, type InsightRow } from './trajectory/ConversationInsights'
import { contextWindowUsage, modelContextWindow } from './contextUsage'
import type { ConversationStatistics } from './trajectory/types'

const bookmarkStateSchema = {
  "type": "object",
  "properties": {
    "chatId": {
      "type": "string"
    }
  },
  "required": [],
  "additionalProperties": false
} satisfies InteropValueSchema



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

function StepSegment(): React.ReactElement {
  const { snap } = useAssistant()
  return <StepInspector activeConversationId={snap.active?.id ?? null} />
}

function footerStatus(snap: AssistantSnapshot): string {
  if (snap.error || snap.sessionState === 'FAILED') return 'error'
  if (snap.stopped) return 'stopped'
  if (snap.pending || snap.sessionState === 'AWAITING_APPROVAL') return 'approval'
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

export function registerAssistantSurfaces(pluginApi: ValleyPluginApi): () => void {
  const store = getStore(pluginApi)
  const surfaces = ['main_workspace', 'left_sidebar', 'right_sidebar'] as const
  const offs = surfaces.map((surface) => provideBookmarkSurface(pluginApi, {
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
      if (state.chatId === undefined || (context?.background && surface !== 'main_workspace')) return
      if (context?.background && store.hasUserSelection) return
      if (surface === 'main_workspace' && context?.background && typeof state.chatId === 'string' && state.chatId && focusedPinnedChat(pluginApi)) { rememberUnpinnedChat(state.chatId); return }
      if (typeof state.chatId !== 'string' || !state.chatId) throw new Error('Invalid conversation bookmark. Choose another conversation.')
      await readConversation(pluginApi, state.chatId)
      await store.openChat(state.chatId)
    }
  }, { stateSchema: bookmarkStateSchema, itemStateSchema: { ...bookmarkStateSchema, required: [...bookmarkStateSchema.required, "chatId"] }, description: (snapshot, item) => typeof snapshot.view.path === 'string' && snapshot.view.path ? snapshot.view.path : uiText(item ? 'bookmark.item' : 'bookmark.view') }))
  offs.push(pluginApi.interop.extensions.provide(WORKSPACE_DETAILS_V1, {
    id: 'assistant.details', label: 'Assistant', labelKey: 'manifest.name', pluginViews: true,
    items: ['title', 'status', 'model', 'messages', 'queued', 'running', 'access', 'source'].map(id => ({ id, label: uiText(`assistant.footer.${id}`), labelKey: `assistant.footer.${id}`, kind: 'text' as const })),
    defaultItems: ['title', 'status'], subscribe: store.subscribe,
    getSnapshot: () => {
      const snap = store.getSnapshot(), chat = snap.active
      const messages = chat?.messages.filter(message => ['user', 'assistant'].includes(message.role) && !message.toolCalls?.length && !message.error && message.content.trim()).length ?? 0
      return { items: {
        title: { text: chat?.title || uiText('manifest.name') },
        status: { text: uiText(`assistant.footer.state.${footerStatus(snap)}`) },
        model: { text: modelSelection(snap) },
        messages: { text: `${uiText('assistant.footer.messages')}: ${messages}` },
        queued: { text: `${uiText('assistant.footer.queued')}: ${chat?.pendingMessages?.length ?? 0}` },
        running: { text: `${uiText('assistant.footer.running')}: ${snap.runningChatCount ?? 0}` },
        access: { text: uiText(snap.dangerous?.enabled ? 'assistant.permissions.full' : 'assistant.permissions.realm') },
        source: { text: sourceLabel(chat?.source) }
      } }
    }
  }))
  offs.push(pluginApi.interop.extensions.provide(METADATA_PANEL_SEGMENT_V1, {
    id: 'assistant.info', label: 'Info', labelKey: 'assistant.surface.info', icon: 'info', pluginSurfaces: ['main_workspace'],
    inspect: async ({ subject }) => {
      const snap = store.getSnapshot()
      if (!subject?.item) return [{ id: 'count', label: uiText('assistant.surface.conversations'), value: snap.threads.length, readOnly: true }]
      const stats = await pluginApi.backend.call<ConversationStatistics>('trajectory.stats', { conversationId: subject.item.id }).catch(() => undefined)
      const counts = (['messages', 'turns', 'steps', 'toolCalls', 'failedSteps', 'cancelledSteps', 'attachments'] as const).map(key => ({ id: key, label: uiText(`assistant.insights.${key}`), value: stats?.[key] ?? null, readOnly: true, type: 'number' as const }))
      return [...identityRows(snap, subject.item.id).map(row => ({ id: row.key, label: row.label, value: row.value, readOnly: true, type: 'text' as const })), ...counts]
    },
    render: ({ subject }) => <ConversationInfo subject={subject} />
  }))
  offs.push(pluginApi.interop.extensions.provide(METADATA_PANEL_SEGMENT_V1, {
    id: 'assistant.properties', label: 'Conversation', labelKey: 'assistant.surface.conversation', icon: 'chat', pluginSurfaces: ['main_workspace'], editCommand: 'update-properties',
    inspect: async ({ subject }) => {
      if (!subject?.item) return [{ id: 'count', label: uiText('assistant.surface.conversations'), value: store.getSnapshot().threads.length, readOnly: true }]
      const thread = await readConversation(pluginApi, subject.item.id)
      return [
        { id: 'title', label: uiText('assistant.surface.title'), value: thread.title, type: 'text' },
        { id: 'pinned', label: uiText('assistant.surface.pinned'), value: thread.pinned === true, type: 'boolean' },
        { id: 'model', label: uiText('auto.6dcf16e1c5d3'), value: thread.model ? { ...thread.model } : null, type: 'json' },
        { id: 'profileId', label: uiText('auto.ed58f29743f8'), value: thread.profileId ?? '', type: 'text' },
        { id: 'attachmentParser', label: uiText('auto.909447ccca66'), value: thread.attachmentParser ?? '', type: 'text' },
        { id: 'commands', label: uiText('auto.633cad38d705'), value: (thread.commands ?? []).map((command) => ({ ...command })), type: 'json' }
      ]
    },
    render: ({ subject }) => <ConversationProperties subject={subject} />
  }))
  offs.push(pluginApi.interop.extensions.provide(METADATA_PANEL_SEGMENT_V1, {
    id: 'assistant.usage', label: 'Usage', labelKey: 'assistant.surface.usage', icon: 'layers', pluginSurfaces: ['main_workspace'],
    inspect: () => {
      const snap = store.getSnapshot()
      return [
        { id: 'contextTokens', label: uiText('assistant.insights.context'), value: snap.contextUsage?.inputTokens ?? null, readOnly: true, type: 'number' },
        { id: 'contextWindow', label: uiText('assistant.insights.contextWindow'), value: snap.active?.model ? modelContextWindow(snap.active.model, snap.config) : snap.contextUsage?.capacity ?? null, readOnly: true, type: 'number' }
      ]
    },
    render: ({ subject }) => <UsageProperties subject={subject} />
  }))
  offs.push(pluginApi.interop.extensions.provide(METADATA_PANEL_SEGMENT_V1, {
    id: STEP_SEGMENT_ID, label: 'Step', labelKey: 'assistant.trajectory.inspector.segment', icon: 'workflow', pluginSurfaces: ['main_workspace'],
    inspect: () => {
      const selection = selectionStore().get()
      const active = store.getSnapshot().active?.id
      const shown = selection.conversationId && selection.conversationId === active ? selection : undefined
      return [
        { id: 'conversationId', label: uiText('assistant.surface.conversation'), value: shown?.conversationId ?? null, readOnly: true, type: 'text' },
        { id: 'stepId', label: uiText('assistant.trajectory.inspector.segment'), value: shown?.recordId ?? null, readOnly: true, type: 'text' },
        { id: 'tab', label: uiText('assistant.trajectory.inspector.tabs'), value: shown ? shown.tab : null, readOnly: true, type: 'text' }
      ]
    },
    render: () => <StepSegment />
  }))
  return () => { offs.forEach((off) => off()) }
}
