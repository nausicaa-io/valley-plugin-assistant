import * as React from 'react'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MainWorkspaceViewProps } from '@valley/plugin-sdk'
import { PLUGIN_SURFACE_V1 } from '@valley/plugin-sdk'
import { createMockValleyApi } from './mock'
import config from '../config.json'
import { register } from '../src/index'
import { getStore } from '../src/store'
import { Transcript } from '../src/transcript/Transcript'
import { buildTranscript } from '../src/transcript/model'

let dispose: (() => unknown) | undefined
afterEach(async () => { cleanup(); await dispose?.(); dispose = undefined })

async function mount() {
  const mock = createMockValleyApi({ manifest: { id: 'assistant' } })
  mock.chatThreads.set('canopy', { id: 'canopy', title: 'Canopy survey', createdAt: 1, updatedAt: 2, messages: [{ role: 'assistant', content: 'Canopy layers counted.' }] })
  mock.chatThreads.set('meadow', { id: 'meadow', title: 'Meadow notes', createdAt: 1, updatedAt: 1, messages: [{ role: 'assistant', content: 'Meadow grasses listed.' }] })
  dispose = register(mock.api)
  const store = getStore(mock.api)
  await store.whenReady
  await store.openChat('meadow')
  const views = new Map(vi.mocked(mock.api.registerView).mock.calls)
  const Panel = views.get(config.uiSlots.left_sidebar) as React.ComponentType
  const Page = views.get(config.uiSlots.main_workspace) as React.ComponentType<MainWorkspaceViewProps>
  const openMain = vi.spyOn(mock.api.workspace, 'openMainTab')
  const focus = (instanceId?: string) => act(() => { mock.emitState({ activePluginTab: { pluginId: 'assistant', ...(instanceId ? { instanceId } : {}) } }) })
  return { mock, store, Panel, Page, openMain, focus }
}

describe('Assistant conversation tabs', () => {
  it('opens a conversation in its own pinned tab on ⌘-click or middle click and keeps the current chat', async () => {
    const { store, Panel, openMain } = await mount()
    const view = render(<Panel />)
    const row = await view.findByRole('button', { name: /^Canopy survey/ })
    fireEvent.click(row, { metaKey: true, ctrlKey: true })
    expect(openMain).toHaveBeenCalledWith({ instanceId: 'canopy', title: 'Canopy survey', newTab: true })
    expect(store.getSnapshot().active?.id).toBe('meadow')
    openMain.mockClear()
    fireEvent(row, new MouseEvent('auxclick', { bubbles: true, button: 1 }))
    expect(openMain).toHaveBeenCalledWith({ instanceId: 'canopy', title: 'Canopy survey', newTab: true })
    expect(store.getSnapshot().active?.id).toBe('meadow')
  })

  it('keeps a plain click in the unpinned tab', async () => {
    const { store, Panel, openMain } = await mount()
    const view = render(<Panel />)
    fireEvent.click(await view.findByRole('button', { name: /^Canopy survey/ }))
    await waitFor(() => expect(store.getSnapshot().active?.id).toBe('canopy'))
    expect(openMain).toHaveBeenCalledWith()
  })

  it('shows and sends in its own conversation while focused and gives the unpinned tab its chat back', async () => {
    const { store, Page, focus } = await mount()
    focus()
    const pinned = render(<Page instanceId="canopy" navigation={{ setController: vi.fn() }} />)
    expect(pinned.container.querySelector('.assistant-page-title')).toHaveTextContent('Canopy survey')
    expect(pinned.queryByRole('textbox', { name: 'Message Assistant' })).toBeNull()
    focus('canopy')
    await waitFor(() => expect(store.getSnapshot().active?.id).toBe('canopy'))
    expect(await pinned.findByText('Canopy layers counted.')).toBeVisible()
    const send = vi.spyOn(store, 'send').mockResolvedValue(undefined)
    fireEvent.change(pinned.getByRole('textbox', { name: 'Message Assistant' }), { target: { value: 'Count the epiphytes' } })
    await act(async () => { fireEvent.keyDown(pinned.getByRole('textbox', { name: 'Message Assistant' }), { key: 'Enter' }) })
    expect(send).toHaveBeenCalledWith('Count the epiphytes', undefined)
    focus()
    await waitFor(() => expect(store.getSnapshot().active?.id).toBe('meadow'))
    expect(pinned.queryByText('Canopy layers counted.')).toBeNull()
    expect(pinned.container.querySelector('.assistant-page-title')).toHaveTextContent('Canopy survey')
  })

  it('moves a focused pinned tab to a plainly clicked conversation and describes each tab by its own chat', async () => {
    const { mock, store, Panel, openMain, focus } = await mount()
    focus('canopy')
    await waitFor(() => expect(store.getSnapshot().active?.id).toBe('canopy'))
    const view = render(<Panel />)
    fireEvent.click(await view.findByRole('button', { name: /^Meadow notes/ }))
    expect(openMain).toHaveBeenCalledWith({ instanceId: 'meadow', title: 'Meadow notes', newTab: false })
    const surface = mock.api.interop.extensions.providers(PLUGIN_SURFACE_V1).find(({ extension }) => extension.surface === 'main_workspace')!.extension
    expect(surface.getSnapshot('meadow')).toMatchObject({ title: 'Meadow notes', item: { id: 'meadow', state: { chatId: 'meadow' } } })
    expect(surface.getSnapshot()).toMatchObject({ item: { id: 'canopy' } })
  })

  it('opens tool-activity files in a new tab on ⌘-click and in place otherwise', async () => {
    const { mock } = await mount()
    const messages = [{ role: 'user' as const, content: 'Read it', ts: 1 }, { role: 'assistant' as const, content: '', ts: 2, toolCalls: [{ id: 'read', name: 'read', arguments: { file_path: 'forest/canopy.md' } }] }, { role: 'tool' as const, toolCallId: 'read', name: 'read', content: 'ok', ts: 3 }, { role: 'assistant' as const, content: 'Read.', ts: 4 }]
    const view = render(<Transcript items={buildTranscript({ messages })} messages={messages} busy={false} phase="working" readOnly={false} showTimestamps={false} questionStates={new Map()} searchIndex={new Map()} onAnswer={() => {}} onStop={() => {}} />)
    fireEvent.click(view.getByRole('button', { name: /Worked for/ }))
    fireEvent.click(view.getByRole('button', { name: 'Read files' }))
    fireEvent.click(view.getByRole('link', { name: 'canopy.md' }), { metaKey: true, ctrlKey: true })
    expect(mock.api.workspace.openFile).toHaveBeenLastCalledWith('forest/canopy.md', undefined, { newTab: true })
    fireEvent.click(view.getByRole('link', { name: 'canopy.md' }))
    expect(mock.api.workspace.openFile).toHaveBeenLastCalledWith('forest/canopy.md')
  })
})
