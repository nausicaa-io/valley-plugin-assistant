import * as React from 'react'
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MainWorkspaceNavigation, MarkdownViewProps, UiScrollPanelProps } from '@valley/plugin-sdk'
import { PLUGIN_SURFACE_V1 } from '@valley/plugin-sdk'
import { createMockValleyApi } from './mock'
import config from '../config.json'
import { PageView as Main, PanelView as Panel, SidebarView as Sidebar, register } from '../src/index'
import { getStore, type AssistantSnapshot } from '../src/store'
import { updateConversation } from '../src/commands'

let dispose: (() => void) | undefined
afterEach(() => { cleanup(); dispose?.(); dispose = undefined })

describe('declared Assistant view slots', () => {
  it('navigates chats and both channels entirely inside the right sidebar while retaining drafts', async () => {
    const mock = createMockValleyApi()
    for (const [id, title, source] of [['canopy', 'Canopy survey', undefined], ['river', 'River observations', 'telegram'], ['meadow', 'Meadow observations', 'whatsapp']] as const) {
      mock.chatThreads.set(id, { id, title, source, createdAt: 1, updatedAt: 1, messages: [{ role: 'assistant', content: `${title} summary` }] })
    }
    dispose = register(mock.api)
    const store = getStore(mock.api)
    await store.whenReady
    await store.openChat('canopy')
    const openMain = vi.spyOn(mock.api.workspace, 'openMainTab')
    const view = render(<Sidebar />)
    const sources = () => within(view.getByRole('navigation', { name: 'Chat sources' }))
    fireEvent.change(view.getByRole('textbox', { name: 'Message Assistant' }), { target: { value: 'Compare canopy layers' } })
    fireEvent.click(view.getByRole('button', { name: 'Back to chats' }))
    fireEvent.change(view.getByRole('textbox', { name: 'Search chats' }), { target: { value: 'canopy' } })
    fireEvent.click(await view.findByRole('button', { name: 'Canopy survey' }))
    await waitFor(() => expect(view.getByRole('textbox', { name: 'Message Assistant' })).toHaveValue('Compare canopy layers'))
    fireEvent.click(view.getByRole('button', { name: 'Back to chats' }))
    expect(view.getByRole('textbox', { name: 'Search chats' })).toHaveValue('canopy')
    fireEvent.change(view.getByRole('textbox', { name: 'Search chats' }), { target: { value: '' } })
    for (const [label, id, title] of [['Telegram', 'river', 'River observations'], ['WhatsApp', 'meadow', 'Meadow observations']]) {
      fireEvent.click(sources().getByRole('button', { name: label }))
      fireEvent.click(await view.findByRole('button', { name: new RegExp(`^${title}`) }))
      await waitFor(() => expect(view.container.querySelector('.assistant-page-title')).toHaveTextContent(title))
      expect(store.getSnapshot().active?.id).toBe(id)
      expect(view.getByRole('textbox', { name: 'Message Assistant' })).toHaveValue('')
      await waitFor(() => expect(view.container.querySelector('.assistant-channel-banner')).toHaveTextContent(label))
    }
    fireEvent.click(sources().getByRole('button', { name: 'Chat' }))
    fireEvent.click(view.getAllByRole('button', { name: 'New chat' })[0])
    await waitFor(() => expect(view.getByRole('textbox', { name: 'Message Assistant' })).toHaveValue(''))
    fireEvent.change(view.getByRole('textbox', { name: 'Message Assistant' }), { target: { value: 'A new forest question' } })
    fireEvent.click(view.getByRole('button', { name: 'Back to chats' }))
    fireEvent.click(view.getByRole('button', { name: 'Return to conversation' }))
    expect(view.getByRole('textbox', { name: 'Message Assistant' })).toHaveValue('A new forest question')
    fireEvent.click(sources().getByRole('button', { name: 'Chat' }))
    fireEvent.click(await view.findByRole('button', { name: 'Canopy survey' }))
    await waitFor(() => expect(view.getByRole('textbox', { name: 'Message Assistant' })).toHaveValue('Compare canopy layers'))
    fireEvent.click(view.getByRole('button', { name: 'Conversation settings' }))
    expect(await view.findByText('Access')).toBeVisible()
    expect(view.queryByRole('textbox', { name: 'Message Assistant' })).toBeNull()
    fireEvent.click(view.getByRole('button', { name: 'Return to conversation' }))
    expect(view.getByRole('textbox', { name: 'Message Assistant' })).toHaveValue('Compare canopy layers')
    const send = vi.spyOn(store, 'send').mockResolvedValue(undefined)
    await act(async () => { fireEvent.keyDown(view.getByRole('textbox', { name: 'Message Assistant' }), { key: 'Enter' }) })
    expect(send).toHaveBeenCalledWith('Compare canopy layers', undefined)
    expect(openMain).not.toHaveBeenCalled()
  }, 15000)

  it('has no voice controls and removes disabled channel navigation', async () => {
    const mock = createMockValleyApi({ settings: { showTelegram: false, showWhatsApp: false } })
    dispose = register(mock.api)
    const store = getStore(mock.api)
    await store.whenReady
    const openMain = vi.spyOn(mock.api.workspace, 'openMainTab')
    const view = render(<Sidebar />)
    await act(async () => {})
    expect(view.queryByRole('button', { name: 'Telegram' })).toBeNull()
    expect(view.queryByRole('button', { name: 'WhatsApp' })).toBeNull()
    expect(view.queryByRole('button', { name: /voice/i })).toBeNull()
    expect(view.container.querySelector('.assistant-voice-page, .assistant-voice-panel, .assistant-voice-entry')).toBeNull()
    expect(openMain).not.toHaveBeenCalled()
  })

  it('creates a project chat and edits its draft properties without leaving the sidebar or saving an empty chat', async () => {
    const mock = createMockValleyApi()
    const project = { id: 'forest', name: 'Forest survey', instructions: '', folders: [], createdAt: 1, updatedAt: 1 }
    const call = mock.api.backend.call
    mock.api.backend.call = (async (method: string, payload?: unknown) => {
      if (method === 'projects.request' && (payload as { method?: string })?.method === 'list') return [project]
      if (method === 'activity.request') return { events: [], done: true, nextOffset: 0 }
      return call(method, payload)
    }) as unknown as typeof call
    dispose = register(mock.api)
    const store = getStore(mock.api)
    await store.whenReady
    const openMain = vi.spyOn(mock.api.workspace, 'openMainTab')
    const view = render(<Sidebar />)
    fireEvent.click(view.getByRole('button', { name: 'Back to chats' }))
    fireEvent.click(await view.findByRole('button', { name: 'Forest survey' }))
    fireEvent.click(view.getByRole('button', { name: 'New conversation: Forest survey' }))
    expect(store.getSnapshot().active?.projectId).toBe('forest')
    fireEvent.click(view.getByRole('button', { name: 'Conversation settings' }))
    const title = await view.findByRole('textbox', { name: 'Title' })
    fireEvent.change(title, { target: { value: 'New canopy survey' } })
    fireEvent.blur(title)
    await waitFor(() => expect(store.getSnapshot().active?.title).toBe('New canopy survey'))
    fireEvent.click(view.getByRole('switch', { name: 'Pinned' }))
    await waitFor(() => expect(store.getSnapshot().active?.pinned).toBe(true))
    await act(async () => { fireEvent.click(view.getByRole('button', { name: 'Return to conversation' })) })
    expect(view.container.querySelector('.assistant-page-title')).toHaveTextContent('New canopy survey')
    expect(store.getSnapshot().active?.titleOrigin).toBe('manual')
    expect(mock.chatThreads.size).toBe(0)
    expect(view.queryByRole('alert')).toBeNull()
    expect(openMain).not.toHaveBeenCalled()
  }, 15000)

  it('publishes live footer details for the selected chat and stops with the plugin', async () => {
    const mock = createMockValleyApi()
    mock.chatThreads.set('canopy', { id: 'canopy', title: 'Canopy survey', createdAt: 1, updatedAt: 1, model: { provider: 'forest', model: 'canopy-model' }, messages: [
      { role: 'user', content: 'Describe the canopy.' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'inspect', name: 'inspect', arguments: {} }] },
      { role: 'tool', content: 'Three layers', toolCallId: 'inspect' },
      { role: 'assistant', content: 'The canopy has three layers.' }
    ] })
    dispose = register(mock.api)
    const store = getStore(mock.api)
    await store.whenReady
    await store.openChat('canopy')
    const items = () => (mock.readPublished('footer') as { items: Record<string, { text: string }> }).items
    const shows = (expected: Record<string, { text: string }>) => waitFor(() => expect(items()).toMatchObject(expected))
    await shows({ title: { text: 'Canopy survey' }, status: { text: 'Finished' }, model: { text: 'canopy-model' }, messages: { text: 'Messages: 2' }, queued: { text: 'Queued messages: 0' }, running: { text: 'Running chats: 0' } })
    expect(Object.keys(items())).toEqual(config.ui.footerDetails[0].items.map(item => item.id))
    const base = store.getSnapshot()
    const snapshot = vi.spyOn(store, 'getSnapshot')
    const cases: Array<[Partial<AssistantSnapshot>, string]> = [
      [{ activeBusy: true, sessionState: 'PREPARING' }, 'Preparing'],
      [{ activeBusy: true, sessionState: 'INFERRING' }, 'Thinking'],
      [{ activeBusy: true, sessionState: 'INFERRING', streamingText: 'The canopy' }, 'Writing'],
      [{ activeBusy: true, sessionState: 'EXECUTING_TOOLS', phase: 'working' }, 'Working'],
      [{ sessionState: 'AWAITING_APPROVAL' }, 'Waiting for approval'],
      [{ sessionState: 'AWAITING_QUESTION' }, 'Waiting for you'],
      [{ sessionState: 'QUEUED' }, 'Queued'],
      [{ sessionState: 'COMPACTING' }, 'Compacting context'],
      [{ stopped: true }, 'Stopped'],
      [{ error: 'Provider unavailable' }, 'Error'],
      [{ active: { ...base.active!, messages: [] } }, 'Ready']
    ]
    for (const [patch, label] of cases) {
      snapshot.mockReturnValue({ ...base, ...patch })
      await store.reloadThreads()
      await shows({ status: { text: label } })
    }
    snapshot.mockReturnValue({ ...base, runningChatCount: 2, active: { ...base.active!, source: 'telegram', pendingMessages: [{ id: 'next', text: 'Describe ferns' }] } })
    await store.reloadThreads()
    await shows({ running: { text: 'Running chats: 2' }, queued: { text: 'Queued messages: 1' }, source: { text: 'Telegram' } })
    snapshot.mockRestore()
    store.newChat()
    await shows({ status: { text: 'Ready' }, model: { text: 'Auto' } })
    const published = vi.mocked(mock.api.published.set)
    for (const { value } of published.mock.results) expect(await value).toEqual({ ok: true })
    await dispose?.(); dispose = undefined
    published.mockClear()
    await act(async () => {})
    expect(published).not.toHaveBeenCalled()
  })

  it('publishes the facts of the Properties tabs, the counts once they are read', async () => {
    const mock = createMockValleyApi()
    mock.chatThreads.set('canopy', { id: 'canopy', title: 'Canopy report', createdAt: 1, updatedAt: 1, messages: [{ role: 'user', content: 'Count.' }] })
    const original = mock.api.backend.call
    const call = vi.fn(async (method: string, payload: unknown) => method === 'trajectory.stats' ? { messages: 4, turns: 2, steps: 9, toolCalls: 3, failedSteps: 0, cancelledSteps: 0, attachments: 1 } : original(method, payload))
    mock.api.backend.call = call as typeof mock.api.backend.call
    dispose = register(mock.api)
    const store = getStore(mock.api)
    await store.whenReady
    await store.openChat('canopy')
    const facts = (key: string) => mock.readPublished(key) as Array<{ id: string; value: unknown; readOnly?: boolean }>
    await waitFor(() => expect(facts('info').find(field => field.id === 'messages')).toMatchObject({ value: 4 }))
    expect(facts('info').map(field => field.id)).toEqual(['title', 'status', 'source', 'access', 'model', 'messages', 'turns', 'steps', 'toolCalls', 'failedSteps', 'cancelledSteps', 'attachments'])
    expect(facts('info')[0]).toMatchObject({ value: 'Canopy report', readOnly: true })
    expect(facts('properties')).toEqual(expect.arrayContaining([{ id: 'pinned', label: expect.any(String), value: false, type: 'boolean' }]))
    expect(mock.readPublished('conversation')).toEqual({ title: 'Canopy report', itemId: 'canopy', chatId: 'canopy' })
    await store.reloadThreads(); await store.reloadThreads()
    expect(call.mock.calls.filter(([method]) => method === 'trajectory.stats')).toHaveLength(1)
    for (const { value } of vi.mocked(mock.api.published.set).mock.results) expect(await value).toEqual({ ok: true })
  })

  it('shows a command\'s change of a stored conversation and leaves one it deleted', async () => {
    const mock = createMockValleyApi()
    mock.chatThreads.set('canopy', { id: 'canopy', title: 'Canopy report', createdAt: 1, updatedAt: 1, messages: [] })
    const on = vi.spyOn(mock.api.backend, 'on')
    dispose = register(mock.api)
    const store = getStore(mock.api)
    await store.whenReady
    await store.openChat('canopy')
    const edited = on.mock.calls.find(([name]) => name === 'conversations.edited')![1] as (payload: unknown) => void
    mock.chatThreads.set('canopy', { id: 'canopy', title: 'Canopy 2026', createdAt: 1, updatedAt: 1, messages: [] })
    edited({ id: 'canopy', operation: 'changed' })
    await waitFor(() => expect(store.getSnapshot().active?.title).toBe('Canopy 2026'))
    mock.chatThreads.delete('canopy')
    edited({ id: 'canopy', operation: 'deleted' })
    await waitFor(() => expect(store.getSnapshot().active?.id).not.toBe('canopy'))
    await waitFor(() => expect(store.getSnapshot().threads.map(thread => thread.id)).not.toContain('canopy'))
  })

  it('delegates transcript math, links, embeds and code to the native read-only Markdown view', async () => {
    const mock = createMockValleyApi()
    const value = '# Canopy\n\n$a^2+b^2=c^2$\n\n[[Forest canopy]]\n\n![[Media/fern.png]]\n\n```ts\nconst canopy = 2\n```'
    const NativeMarkdown = mock.api.ui.MarkdownView
    const markdown = vi.fn((props: MarkdownViewProps) => <NativeMarkdown {...props} />)
    Object.assign(mock.api.ui, { MarkdownView: markdown })
    const renderHtml = vi.spyOn(mock.api.markdown, 'render')
    mock.chatThreads.set('canopy', { id: 'canopy', title: 'Canopy', createdAt: 1, updatedAt: 1, messages: [{ role: 'assistant', content: value }], mode: 'plan', plan: { id: 'plan-canopy', revision: 1, status: 'review', text: value, directory: '.valley/plugins/data/nausicaa.assistant/plans/canopy' } })
    dispose = register(mock.api)
    const store = getStore(mock.api)
    await store.whenReady
    await store.openChat('canopy')
    const view = render(<Sidebar />)
    await act(async () => {})
    expect(markdown).toHaveBeenCalledWith(expect.objectContaining({ value, context: {} }), expect.anything())
    expect(markdown.mock.calls[0][0].onChange).toBeUndefined()
    expect(renderHtml).not.toHaveBeenCalled()
    expect(view.getByRole('button', { name: 'Copy message' })).toBeInTheDocument()
    // The plan card belongs to the conversation (21 Nov), not to the composer dock.
    const dock = view.container.querySelector('.assistant-composer-dock')!
    expect(view.container.querySelector('.assistant-message-content .assistant-plan-review')).toBeInTheDocument()
    expect(dock.querySelector('.assistant-plan-review')).toBeNull()
    expect(dock.querySelector('.assistant-voice-entry')).toBeNull()
  })
  it('opens the chat of a search card, bookmark or link through the page route without sending a message', async () => {
    const mock = createMockValleyApi()
    mock.chatThreads.set('canopy', { id: 'canopy', title: 'Canopy report', createdAt: 1, updatedAt: 1, messages: [{ role: 'user', content: 'Rare orchid habitat.' }] })
    mock.chatThreads.set('meadow', { id: 'meadow', title: 'Meadow report', createdAt: 2, updatedAt: 2, messages: [] })
    dispose = register(mock.api)
    const store = getStore(mock.api)
    const send = vi.spyOn(store, 'send')
    expect(config.ui.searchCards).toEqual([{ cardKind: config.searchSources[0].cardKind, route: 'page', state: { chatId: { from: 'record.id' } } }])
    const surface = mock.api.interop.extensions.providers(PLUGIN_SURFACE_V1).find(({ extension }) => extension.surface === 'main_workspace')!.extension
    await surface.restore({ chatId: 'canopy' }, undefined, { route: 'page' })
    expect(store.getSnapshot().active).toMatchObject({ id: 'canopy' })
    await surface.restore({ chatId: 'meadow' }, undefined, { background: true })
    expect(store.getSnapshot().active).toMatchObject({ id: 'canopy' })
    await surface.restore({ chatId: 'meadow' }, undefined, { route: 'page' })
    expect(store.getSnapshot().active).toMatchObject({ id: 'meadow' })
    await expect(surface.restore({ chatId: 'missing' }, undefined, { route: 'page' })).rejects.toThrow()
    expect(store.getSnapshot().active).toMatchObject({ id: 'meadow' })
    // The route alone brings the page to the front and keeps its chat; the "new" route starts one.
    await surface.restore({}, undefined, { route: 'page' })
    expect(store.getSnapshot().active).toMatchObject({ id: 'meadow' })
    await surface.restore({}, undefined, { route: 'new' })
    expect(store.getSnapshot().active).toMatchObject({ messages: [] })
    expect(store.getSnapshot().active?.id).not.toBe('meadow')
    expect(send).not.toHaveBeenCalled()
    await dispose?.()
    dispose = undefined
    expect(mock.api.interop.extensions.providers(PLUGIN_SURFACE_V1)).toEqual([])
  })

  it('starts a new chat from a pinned tab although the page tab it moves to still brings back its own chat', async () => {
    const mock = createMockValleyApi()
    for (const id of ['canopy', 'meadow']) mock.chatThreads.set(id, { id, title: id, createdAt: 1, updatedAt: 1, messages: [{ role: 'user', content: id }] })
    dispose = register(mock.api)
    const store = getStore(mock.api)
    await store.whenReady
    await store.openChat('meadow')
    const focus = (instanceId?: string) => mock.emitState({ activePluginTab: { pluginId: mock.api.pluginId, ...(instanceId ? { instanceId } : {}) } })
    focus('canopy')
    await waitFor(() => expect(store.getSnapshot().active?.id).toBe('canopy'))
    const surface = mock.api.interop.extensions.providers(PLUGIN_SURFACE_V1).find(({ extension }) => extension.surface === 'main_workspace')!.extension
    focus()
    await surface.restore({}, undefined, { route: 'new' })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
    expect(store.getSnapshot().active?.id).not.toBe('meadow')
    expect(store.getSnapshot().active?.messages).toEqual([])
  })

  it('renders the shared chat in the sidebar while only the main view owns navigation', async () => {
    const mock = createMockValleyApi()
    mock.chatThreads.set('canopy', { id: 'canopy', title: 'Canopy report', createdAt: 1, updatedAt: 1, messages: [] })
    mock.chatThreads.set('meadow', { id: 'meadow', title: 'Meadow report', createdAt: 2, updatedAt: 2, messages: [] })
    dispose = register(mock.api)
    const store = getStore(mock.api)
    await store.whenReady
    await store.openChat('canopy')
    await store.openChat('meadow')

    const sidebar = render(<Sidebar />)
    expect(sidebar.container.querySelector('.assistant-page-title')).toHaveTextContent('Meadow report')
    expect(sidebar.container.querySelector('.assistant-messages')).toBeInTheDocument()
    expect(sidebar.container.querySelector('textarea')).toBeInTheDocument()

    const setController = vi.fn<MainWorkspaceNavigation['setController']>()
    const main = render(<Main navigation={{ setController }} />)
    expect(setController).toHaveBeenLastCalledWith(expect.objectContaining({ canGoBack: true, canGoForward: false }))
    await act(async () => { await setController.mock.calls.at(-1)?.[0]?.goBack() })
    expect(main.container.querySelector('.assistant-page-title')).toHaveTextContent('Canopy report')
    expect(sidebar.container.querySelector('.assistant-page-title')).toHaveTextContent('Canopy report')
    expect(setController).toHaveBeenLastCalledWith(expect.objectContaining({ canGoForward: true }))

    const callsBeforeSidebarUnmount = setController.mock.calls.length
    sidebar.unmount()
    expect(setController).toHaveBeenCalledTimes(callsBeforeSidebarUnmount)
    main.unmount()
    expect(setController).toHaveBeenLastCalledWith(null)
  })
  it('saves the exact model connection and rejects a legacy harness edit', async () => {
    const mock = createMockValleyApi()
    mock.chatThreads.set('canopy', { id: 'canopy', title: 'Canopy', createdAt: 1, updatedAt: 1, messages: [] })
    dispose = register(mock.api)
    await getStore(mock.api).whenReady
    await expect(updateConversation(mock.api, 'canopy', { harness: 'deepseek' } as never)).rejects.toThrow()
    await updateConversation(mock.api, 'canopy', { model: { provider: 'openai', model: 'canopy-model', connectionId: 'canopy-connection' } })
    expect(mock.chatThreads.get('canopy')).toMatchObject({ model: { connectionId: 'canopy-connection' } })
  })

  it('greets an empty chat with one centred line and no starters', async () => {
    const mock = createMockValleyApi()
    dispose = register(mock.api)
    const store = getStore(mock.api)
    await store.whenReady
    const view = render(<Sidebar />)
    await act(async () => {})
    expect(view.getByRole('heading', { name: "What's on your mind today?" })).toBeInTheDocument()
    expect(view.queryByRole('button', { name: 'Explore notes' })).toBeNull()
    expect(view.container.querySelector('.assistant-welcome-mark')).toBeNull()
  })

  it('attaches uploads to the selected chat after switching conversations', async () => {
    const mock = createMockValleyApi()
    for (const id of ['canopy', 'meadow']) mock.chatThreads.set(id, { id, title: id, createdAt: 1, updatedAt: 1, messages: [] })
    dispose = register(mock.api)
    const store = getStore(mock.api)
    await store.whenReady
    await store.openChat('canopy')
    const view = render(<Sidebar />)
    await act(async () => { await store.openChat('meadow') })
    const attachment = { kind: 'image', fileName: 'moss.png', path: 'attachments/moss.png', mime: 'image/png' }
    const original = mock.api.backend.call
    mock.api.backend.call = vi.fn(async (method, args) => {
      if (method === 'attachments.begin') return 'upload'
      if (method === 'attachments.finish') return attachment
      return original(method, args)
    }) as unknown as typeof original
    await act(async () => {
      fireEvent.change(view.container.querySelector('input[type="file"]')!, { target: { files: [new File([], 'moss.png', { type: 'image/png' })] } })
    })
    expect(store.getDraft('meadow').attachments).toEqual([attachment])
    expect(store.getDraft('canopy').attachments).toEqual([])
  })

  it('keeps the chosen connection when models share an id', async () => {
    const mock = createMockValleyApi()
    const result = await mock.api.assistant.getConfig()
    const configValue = result.data!
    configValue.connections = ['forest', 'meadow'].map(id => ({
      id, provider: 'openai', label: id, providerName: 'OpenAI', providerDescription: '', providerIcon: '',
      requiresKey: true, providerCapabilities: [], baseUrl: '', configured: true, authMode: 'key' as const,
      models: [{ provider: 'openai', id: 'shared-model', label: `${id} model` }], createdAt: 1
    }))
    mock.chatThreads.set('canopy', { id: 'canopy', title: 'Canopy report', createdAt: 1, updatedAt: 1, messages: [] })
    dispose = register(mock.api)
    const store = getStore(mock.api)
    await store.whenReady
    await store.openChat('canopy')
    const view = render(<Sidebar />)
    await act(async () => {})
    const openMenu = vi.spyOn(mock.api.ui, 'openMenu').mockResolvedValue(null)
    const modelButton = () => view.getByRole('button', { name: /^Select model: / })
    await act(async () => { fireEvent.click(modelButton()) })
    const items = openMenu.mock.calls.at(-1)![0]
    expect((openMenu.mock.calls.at(-1)![1] as { anchor: HTMLElement }).anchor).toBe(modelButton())
    expect(items.filter(item => item.type === 'radio').map(item => item.label)).toEqual(['Auto', 'forest model', 'meadow model'])
    expect(items.some(item => item.description)).toBe(false)
    await act(async () => { items.find(item => item.label === 'meadow model')!.onSelect!({ newTab: false }) })
    expect(store.getSnapshot().active?.model).toEqual({ provider: 'openai', model: 'shared-model', connectionId: 'meadow' })
    expect(modelButton()).toHaveTextContent('meadow model')
    await act(async () => { fireEvent.click(modelButton()) })
    expect(openMenu.mock.calls.at(-1)![0].filter(item => item.checked).map(item => item.label)).toEqual(['meadow model'])
  })

  it('shows the context ring only for metered tokens against a known model window and has no composer microphone', async () => {
    const mock = createMockValleyApi()
    const configValue = (await mock.api.assistant.getConfig()).data!
    configValue.connections = [{
      id: 'forest', provider: 'openai', label: 'forest', providerName: 'OpenAI', providerDescription: '', providerIcon: '',
      requiresKey: true, providerCapabilities: [], baseUrl: '', configured: true, authMode: 'key' as const, createdAt: 1,
      models: [{ provider: 'openai', id: 'fern', label: 'Fern', contextWindow: 200_000 }, { provider: 'openai', id: 'moss', label: 'Moss' }]
    }]
    mock.chatThreads.set('canopy', { id: 'canopy', title: 'Canopy', createdAt: 1, updatedAt: 1, messages: [], model: { provider: 'openai', model: 'fern', connectionId: 'forest' } })
    const call = mock.api.backend.call
    mock.api.backend.call = (async (method: string, payload?: unknown) => method === 'session.snapshot'
      ? { conversationId: 'canopy', revision: 1, state: 'IDLE', runId: null, streamingText: '', queue: [], paused: false, error: null, context: { inputTokens: 50_000, capacity: 200_000, reservedTokens: 40_000, availableTokens: 110_000, usedFraction: 0.25, estimated: true, model: 'fern', compacting: false, breakdown: { systemTokens: 2000, toolsTokens: 8000, messageTokens: 40_000 } } }
      : call(method, payload)) as typeof call
    dispose = register(mock.api)
    const store = getStore(mock.api)
    await store.whenReady
    await store.openChat('canopy')
    const view = render(<Sidebar />)
    await act(async () => {})
    const ring = view.getByRole('button', { name: 'Context window 25% used · 50,000 of 200,000 tokens' })
    expect(ring).toHaveAttribute('title', 'Context window 25% used · 50,000 of 200,000 tokens')
    expect(ring).toHaveTextContent('25%')
    await act(async () => { fireEvent.click(ring) })
    const card = render(<>{mock.popovers.at(-1)!.node}</>).container
    expect([...card.querySelectorAll('[data-section="context"] dd')].map(node => node.textContent)).toEqual(['~2K', '~8K', '~40K'])
    expect(card.querySelector('.assistant-context-figures')).toHaveTextContent('~50K / 200K')
    await act(async () => { mock.popovers.at(-1)!.close() })
    expect(ring.closest('.assistant-composer-meta')).toBeTruthy()
    expect(ring.closest('.assistant-composer')).toBeNull()
    const composer = view.container.querySelector<HTMLElement>('.assistant-composer')!
    expect(within(composer).queryByRole('button', { name: 'Voice is not available yet' })).toBeNull()
    expect(composer.querySelector('.assistant-composer-right')!.lastElementChild).toBe(within(composer).getByRole('button', { name: 'Send' }))
    await act(async () => { store.setModelOverride({ provider: 'openai', model: 'moss', connectionId: 'forest' }) })
    expect(view.queryByRole('button', { name: /Context window/ })).toBeNull()
  })

  it('updates existing message dates when core preferences change', async () => {
    const mock = createMockValleyApi()
    mock.emitState({ dateFormat: 'dd.mm.yyyy', timeFormat: '24h' })
    mock.chatThreads.set('canopy', { id: 'canopy', title: 'Canopy', createdAt: 1, updatedAt: 1, messages: [
      { role: 'user', content: 'Describe the canopy.', ts: new Date(2025, 0, 2, 15, 4).getTime() }
    ] })
    dispose = register(mock.api)
    const store = getStore(mock.api)
    await store.whenReady
    await store.openChat('canopy')
    const view = render(<Sidebar />)
    await act(async () => {})
    expect(view.container.querySelector('time')).toHaveTextContent('02.01.2025 · 15:04')
    act(() => mock.emitState({ dateFormat: 'mm/dd/yyyy', timeFormat: '12h' }))
    expect(view.container.querySelector('time')).toHaveTextContent('01/02/2025 · 3:04 PM')
  })

  it('keeps a file drop overlay across child transitions and attaches once from the transcript', async () => {
    const mock = createMockValleyApi()
    mock.chatThreads.set('canopy', { id: 'canopy', title: 'Canopy', createdAt: 1, updatedAt: 1, messages: [] })
    dispose = register(mock.api)
    const store = getStore(mock.api)
    await store.whenReady
    await store.openChat('canopy')
    const view = render(<Sidebar />)
    await act(async () => {})
    const body = view.container.querySelector('.assistant-chat-body')!
    const input = view.getByRole('textbox', { name: 'Message Assistant' })
    fireEvent.dragEnter(body, { dataTransfer: { types: ['text/plain'] } })
    expect(view.queryByText('Drop to attach')).toBeNull()
    const dataTransfer = { types: ['Files'], files: [new File([], 'moss.png', { type: 'image/png' })] }
    fireEvent.dragEnter(body, { dataTransfer })
    fireEvent.dragEnter(input, { dataTransfer })
    fireEvent.dragLeave(input, { dataTransfer })
    expect(view.getByText('Drop to attach')).toBeInTheDocument()
    fireEvent.dragLeave(body, { dataTransfer })
    expect(view.queryByText('Drop to attach')).toBeNull()
    fireEvent.dragEnter(body, { dataTransfer })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(view.queryByText('Drop to attach')).toBeNull()
    fireEvent.dragEnter(body, { dataTransfer })
    const attachment = { kind: 'image', fileName: 'moss.png', path: 'attachments/moss.png', mime: 'image/png' }
    const original = mock.api.backend.call
    mock.api.backend.call = vi.fn(async (method, args) => {
      if (method === 'attachments.begin') return 'upload'
      if (method === 'attachments.finish') return attachment
      return original(method, args)
    }) as unknown as typeof original
    await act(async () => { fireEvent.drop(view.container.querySelector('.assistant-messages')!, { dataTransfer }) })
    expect(view.queryByText('Drop to attach')).toBeNull()
    expect(store.getDraft('canopy').attachments).toEqual([attachment])
  })

  it('lets the host own transcript scrolling and requests the latest message without stealing reading position', async () => {
    const mock = createMockValleyApi()
    const NativePanel = mock.api.ui.ScrollPanel
    const panel = vi.fn((props: UiScrollPanelProps) => <NativePanel {...props} />)
    mock.api.ui.ScrollPanel = panel
    mock.chatThreads.set('canopy', { id: 'canopy', title: 'Canopy', createdAt: 1, updatedAt: 1, messages: [{ role: 'user', content: 'Describe moss.' }] })
    dispose = register(mock.api)
    const store = getStore(mock.api)
    await store.whenReady
    await store.openChat('canopy')
    const view = render(<Sidebar />)
    await act(async () => {})
    const props = () => panel.mock.calls.at(-1)![0]
    expect(props()).toMatchObject({ fill: true, followEnd: true })
    const original = props().scrollToEndKey
    act(() => props().onAtEndChange?.(false))
    mock.chatThreads.get('canopy')!.messages.push({ role: 'assistant', content: 'Moss retains water.' })
    await act(async () => { await store.openChat('canopy') })
    expect(props().scrollToEndKey).toBe(original)
    fireEvent.click(view.getByRole('button', { name: 'Go to latest message' }))
    expect(props().scrollToEndKey).not.toBe(original)
    act(() => props().onAtEndChange?.(true))
    expect(view.queryByRole('button', { name: 'Go to latest message' })).toBeNull()
    expect(view.getByRole('textbox', { name: 'Message Assistant' })).toHaveFocus()
  })

  it('unmounts the Markdown inside folded process rows and keeps replies outside the fold', async () => {
    const mock = createMockValleyApi()
    mock.chatThreads.set('canopy', { id: 'canopy', title: 'Canopy', createdAt: 1, updatedAt: 1, messages: [
      { role: 'user', content: 'Describe moss.', ts: 1 },
      { role: 'assistant', content: 'Inspecting the canopy.', ts: 2, continuation: { provider: 'fixture', model: 'fixture', reasoningContent: 'Moss holds **water** in its leaves.' }, toolCalls: [{ id: 'look', name: 'read', arguments: { file_path: 'moss.md' } }] },
      { role: 'tool', content: '{"success":true,"value":"<content>\\n1: Moss\\n</content>"}', toolCallId: 'look', name: 'read', ts: 3 },
      { role: 'assistant', content: 'Moss retains water.', ts: 4 }
    ] })
    dispose = register(mock.api)
    const store = getStore(mock.api)
    await store.whenReady
    await store.openChat('canopy')
    const view = render(<Sidebar />)
    expect(view.getByText('Inspecting the canopy.')).toBeInTheDocument()
    expect(view.getByText('Moss retains water.')).toBeInTheDocument()
    const control = view.getByRole('button', { name: /Worked for/ })
    await act(async () => { fireEvent.click(control) })
    await act(async () => { fireEvent.click(view.getByRole('button', { name: 'Thought it through' })) })
    await act(async () => { fireEvent.click(view.getByRole('button', { name: 'Thought' })) })
    expect(view.container.querySelector('.assistant-reasoning-body .markdown-body')).toHaveTextContent('Moss holds water in its leaves.')
    await act(async () => { fireEvent.click(control) })
    expect(view.container.querySelector('.assistant-reasoning-body, .assistant-group')).toBeNull()
    expect(view.getByText('Inspecting the canopy.')).toBeInTheDocument()
    expect(view.getByText('Moss retains water.')).toBeInTheDocument()
  })

  it('renders message prose with the note reading view typography while work details stay compact', async () => {
    const mock = createMockValleyApi()
    const NativeMarkdown = mock.api.ui.MarkdownView
    const markdown = vi.fn((props: MarkdownViewProps) => <NativeMarkdown {...props} />)
    Object.assign(mock.api.ui, { MarkdownView: markdown })
    const reply = '## Mosses\n\nTwo plots hold `Sphagnum`.\n\n- Plot A\n- Plot B\n\n| Plot | Moss |\n| --- | --- |\n| A | Sphagnum |'
    mock.chatThreads.set('canopy', { id: 'canopy', title: 'Canopy', createdAt: 1, updatedAt: 1, messages: [
      { role: 'user', content: 'Which **mosses** grow here?', ts: 1 },
      { role: 'assistant', content: 'Surveying the plots.', ts: 2, toolCalls: [{ id: 'grep', name: 'command', arguments: { command: 'grep -rn moss plots' } }] },
      { role: 'tool', content: '{"hits":2}', toolCallId: 'grep', name: 'command', ts: 3 },
      { role: 'assistant', content: 'Two plots mention moss.', ts: 4 },
      { role: 'assistant', content: reply, ts: 5 }
    ] })
    dispose = register(mock.api)
    const store = getStore(mock.api)
    await store.whenReady
    await store.openChat('canopy')
    for (const view of [render(<Sidebar />), render(<Main navigation={{ setController: vi.fn() }} />)]) {
      await act(async () => {})
      // Every reply, intermediate or final, is prose outside the fold; tool output stays an unrendered card in its group.
      const prose = [...view.container.querySelectorAll('.assistant-msg .markdown-body')]
      expect(prose.map(element => element.textContent)).toEqual(['Which mosses grow here?', 'Surveying the plots.', 'Two plots mention moss.', expect.stringContaining('Two plots hold Sphagnum.')])
      for (const element of prose) expect(element).toHaveClass('assistant-message-markdown')
      await act(async () => { fireEvent.click(within(view.container).getByRole('button', { name: /Worked for/ })) })
      const group = view.container.querySelector<HTMLElement>('.assistant-group')!
      await act(async () => { fireEvent.click(within(group).getByRole('button', { name: 'Ran commands' })) })
      await act(async () => { fireEvent.click(group.querySelector<HTMLElement>('.assistant-tool .assistant-row-head')!) })
      const tool = group.querySelector('.assistant-tool')!
      expect(tool.querySelector('.assistant-card')).toHaveTextContent('{"hits":2}')
      expect(tool.querySelector('.markdown-body')).toBeNull()
      expect(group.querySelector('.assistant-message-markdown')).toBeNull()
      view.unmount()
    }
    const classes = new Map(markdown.mock.calls.map(([props]) => [props.value, props.className]))
    expect(Object.fromEntries(classes)).toEqual({ 'Which **mosses** grow here?': 'assistant-message-markdown', 'Surveying the plots.': 'assistant-message-markdown', 'Two plots mention moss.': 'assistant-message-markdown', [reply]: 'assistant-message-markdown' })

    const sheet = (document.getElementById('assistant-plugin-styles') as HTMLStyleElement).sheet!
    const rules = [...sheet.cssRules].filter((rule): rule is CSSStyleRule => 'selectorText' in rule)
    const declarations = (selector: string) => {
      const { style } = rules.find(rule => rule.selectorText === selector)!
      return Object.fromEntries(Array.from({ length: style.length }, (_, index) => [style[index], style.getPropertyValue(style[index]).trim()]))
    }
    expect(declarations('.assistant-bubble')['white-space']).toBeUndefined()
    expect(declarations('.md-embedded.assistant-message-markdown :is(.md-note, .markdown-body)')).toEqual({
      'white-space': 'normal',
      '--md-note-font': 'var(--markdown-font, var(--body-font))',
      '--md-note-size': 'var(--markdown-size, var(--text-font-size))',
      '--md-note-line': 'var(--markdown-line-height, 1.55)',
      '--md-block-gap': '0.7em',
      '--md-heading-gap': '1.05em',
      '--md-list-gap': '0.28em',
      '--markdown-heading-spacing': '1.05em',
      '--markdown-h1-size': '1.35em',
      '--markdown-h2-size': '1.2em',
      '--markdown-h3-size': '1.08em',
      '--markdown-h4-size': '1em',
      '--markdown-h5-size': '0.95em',
      '--markdown-h6-size': '0.9em',
      '--markdown-mono-size': 'unset',
      '--markdown-inline-code-size': 'unset',
      '--markdown-table-size': 'unset'
    })
    expect(declarations('.md-embedded.assistant-message-markdown .md-reading')).toEqual({ 'font-family': 'var(--md-note-font)', 'font-size': 'var(--md-note-size)', 'line-height': 'var(--md-note-line)', 'white-space': 'normal' })
    expect(declarations('.assistant-bubble.assistant-streaming')).toEqual({ 'white-space': 'pre-wrap', 'font-family': 'var(--markdown-font, var(--body-font))', 'font-size': 'var(--markdown-size, var(--text-font-size))', 'line-height': 'var(--markdown-line-height, 1.55)' })
    expect(rules.filter(rule => rule.selectorText.includes('.md-embedded')).every(rule => /\.assistant-(message|reasoning)-markdown/.test(rule.selectorText))).toBe(true)
  })

  it('switches between project navigation and searchable date groups with saved time mode', async () => {
    const mock = createMockValleyApi()
    const now = new Date(), yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12)
    mock.chatThreads.set('canopy', { id: 'canopy', title: 'Canopy report', createdAt: 1, updatedAt: now.getTime(), messages: [{ role: 'assistant', content: 'Moss stores water.' }] })
    mock.chatThreads.set('meadow', { id: 'meadow', title: 'Meadow report', createdAt: 1, updatedAt: yesterday.getTime(), messages: [{ role: 'assistant', content: 'Flowers attract insects.' }] })
    dispose = register(mock.api)
    await getStore(mock.api).whenReady
    const view = render(<Panel />)
    await act(async () => {})
    expect(view.getByRole('button', { name: 'Projects' })).toBeVisible()
    expect(view.queryByText('Moss stores water.')).toBeNull()
    await act(async () => { fireEvent.click(view.getByRole('button', { name: 'Sort by time' })) })
    expect(mock.api.settings.get().sidebarChronological).toBe(true)
    expect(view.getByRole('heading', { name: 'Today' })).toBeVisible()
    expect(view.getByRole('heading', { name: 'Yesterday' })).toBeVisible()
    expect(view.getByText('Moss stores water.')).toBeVisible()
    fireEvent.change(view.getByRole('textbox', { name: 'Search chats' }), { target: { value: 'insects' } })
    expect(view.queryByRole('button', { name: /Canopy report/ })).toBeNull()
    expect(view.getByText('Flowers attract insects.')).toBeVisible()
    fireEvent.keyDown(view.getByRole('textbox', { name: 'Search chats' }), { key: 'Escape' })
    expect(view.getByText('Moss stores water.')).toBeVisible()
    await act(async () => { fireEvent.click(view.getByRole('button', { name: 'Sort by time' })) })
    expect(view.getByRole('button', { name: 'Projects' })).toBeVisible()
    fireEvent.click(view.getByRole('button', { name: 'Canopy report' }))
    await act(async () => {})
    expect(mock.api.workspace.openMainTab).toHaveBeenCalled()
  })

})
