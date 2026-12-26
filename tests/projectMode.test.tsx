import * as React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ProjectMode, projectSelection } from '../src/ProjectMode'
import { ProjectsPane } from '../src/Settings'
import { initRuntime } from '../src/runtime'
import { initLocalization } from '../src/localization'
import { createMockValleyApi } from './mock'

afterEach(() => { cleanup(); projectSelection.select() })
it('refreshes project choices when another surface selects a newly created project', async () => {
  const { api } = createMockValleyApi()
  const project = { id: 'new-project', name: 'Meadow code', instructions: '', folders: [], createdAt: 1, updatedAt: 1 }
  let projects: typeof project[] = []
  const call = vi.fn(async (_method, { method }) => method === 'list' ? projects : { project, roots: [] })
  api.backend.call = call as unknown as typeof api.backend.call
  initRuntime(api); initLocalization(api)
  const props = { chats: [], busy: false, onSelect: async () => {}, onNewChat: () => {}, onOpen: () => {} }
  const { rerender } = render(<ProjectMode {...props} />)
  await waitFor(() => expect(call).toHaveBeenCalledOnce())
  projects = [project]
  rerender(<ProjectMode {...props} projectId={project.id} />)
  await waitFor(() => expect(screen.getByRole('button', { name: 'Meadow code' })).toBeTruthy())
})

it('cancels a project draft with Escape without creating it', async () => {
  const { api } = createMockValleyApi()
  const call = vi.fn(async () => [])
  api.backend.call = call as unknown as typeof api.backend.call
  initRuntime(api); initLocalization(api)
  render(<ProjectMode chats={[]} busy={false} onSelect={async () => {}} onNewChat={() => {}} onOpen={() => {}} />)
  await waitFor(() => expect(call).toHaveBeenCalledOnce())
  fireEvent.click(screen.getByRole('button', { name: 'New project' }))
  const input = screen.getByRole('textbox', { name: 'Project name' })
  fireEvent.change(input, { target: { value: 'Meadow survey' } })
  fireEvent.keyDown(input, { key: 'Escape' })
  expect(screen.queryByRole('textbox', { name: 'Project name' })).toBeNull()
  expect(call).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByRole('button', { name: 'New project' }))
  expect(screen.getByRole('textbox', { name: 'Project name' })).toHaveValue('')
})

it('expands a project without creating a chat and exposes folders only through settings', async () => {
  const { api } = createMockValleyApi()
  const project = { id: 'forest', name: 'Forest', instructions: 'Observe moss.', folders: [], createdAt: 1, updatedAt: 1 }
  api.backend.call = vi.fn(async (operation, { method }) => operation === 'configuration.status' ? { notes: [{ id: 'project', group: 'instructions', path: '.valley/plugins/data/nausicaa.assistant/config/projects/forest.md' }], diagnostics: [] } : method === 'list' ? [project] : { project, roots: [] }) as unknown as typeof api.backend.call
  initRuntime(api); initLocalization(api)
  const select = vi.fn(), newChat = vi.fn(), open = vi.fn()
  render(<ProjectMode chats={[{ id: 'canopy', title: 'Canopy report', projectId: 'forest', updatedAt: 1 }]} busy={false} onSelect={select} onNewChat={newChat} onOpen={open} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Forest' }))
  expect(select).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Canopy report' }))
  expect(open).toHaveBeenCalledWith('canopy')
  fireEvent.click(screen.getByRole('button', { name: 'New conversation: Forest' }))
  expect(newChat).toHaveBeenCalledWith('forest')
  const openMenu = vi.spyOn(api.ui, 'openMenu').mockResolvedValue(null)
  fireEvent.click(screen.getByRole('button', { name: 'Project actions: Forest' }))
  const items = openMenu.mock.calls.at(-1)![0] as Array<{ label?: string; icon?: unknown; onSelect?(): void }>
  expect(items.map(item => item.label)).toEqual(['New conversation', 'Edit project', 'Project settings'])
  expect(items.every(item => item.icon)).toBe(true)
  items[2].onSelect!()
  expect(api.workspace.openSettings).toHaveBeenCalledWith('plugin:nausicaa.assistant#projects')
  expect(screen.queryByDisplayValue('Observe moss.')).toBeNull()
  render(<ProjectsPane />)
  expect(await screen.findByText('Project instructions')).toBeInTheDocument()
  expect(screen.getByRole('textbox', { name: 'Project instructions' })).toHaveValue('Observe moss.')
  expect(screen.queryByRole('button', { name: 'Open' })).toBeNull()
  fireEvent.change(screen.getByRole('textbox', { name: 'Project instructions' }), { target: { value: 'Verify moss observations.' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
  expect(api.backend.call).toHaveBeenCalledWith('projects.request', { method: 'update', payload: { id: 'forest', name: 'Forest', instructions: 'Verify moss observations.' } })
  fireEvent.click(screen.getByRole('button', { name: 'Manage project' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Open' }))
  expect(api.workspace.openFile).toHaveBeenCalledWith('.valley/plugins/data/nausicaa.assistant/config/projects/forest.md')
  expect(screen.getByRole('button', { name: 'Add folder' })).toBeTruthy()
})


it('keeps project search results capped at five until Show more is clicked', async () => {
  const { api } = createMockValleyApi()
  const project = { id: 'forest', name: 'Forest', instructions: '', folders: [], createdAt: 1, updatedAt: 1 }
  api.backend.call = vi.fn(async () => [project]) as unknown as typeof api.backend.call
  initRuntime(api); initLocalization(api)
  const chats = Array.from({ length: 7 }, (_, index) => ({ id: String(index), title: `Forest report ${index}`, projectId: 'forest', updatedAt: index }))
  render(<ProjectMode projectId="forest" query="Forest" chats={chats} busy={false} onSelect={async () => {}} onNewChat={() => {}} onOpen={() => {}} />)
  await screen.findByRole('button', { name: 'Forest' })
  expect(screen.getAllByRole('button', { name: /^Forest report/ })).toHaveLength(5)
  fireEvent.click(screen.getByRole('button', { name: 'Show more' }))
  expect(screen.getAllByRole('button', { name: /^Forest report/ })).toHaveLength(7)
})

it('edits a project in a modal: the name and folder removals apply on Save, an added folder is revoked on Cancel', async () => {
  const { api } = createMockValleyApi()
  const project = { id: '7f1d6f0a-3a55-4c53-9a7e-2f7b6f0f2c11', name: 'Forest', instructions: '', folders: ['a'], configurationRevision: 3, createdAt: 1, updatedAt: 1 }
  let roots = [{ id: 'a', name: 'moss', path: '/fixtures/moss' }]
  const call = vi.fn(async (_operation, { method, payload }: { method: string; payload?: { rootId?: string } }) => {
    if (method === 'list') return [project]
    if (method === 'addFolder') roots = [...roots, { id: 'b', name: 'lichen', path: '/fixtures/lichen' }]
    if (method === 'removeFolder') roots = roots.filter(root => root.id !== payload?.rootId)
    return { project, roots }
  })
  api.backend.call = call as unknown as typeof api.backend.call
  initRuntime(api); initLocalization(api)
  const openMenu = vi.spyOn(api.ui, 'openMenu').mockResolvedValue(null)
  render(<ProjectMode chats={[]} busy={false} onSelect={async () => {}} onNewChat={() => {}} onOpen={() => {}} />)
  const edit = async (): Promise<void> => {
    fireEvent.click(await screen.findByRole('button', { name: 'Project actions: Forest' }))
    await act(async () => { (openMenu.mock.calls.at(-1)![0] as Array<{ onSelect?(): void }>)[1].onSelect!() })
    await screen.findByText('moss')
  }
  await edit()
  expect(screen.getByText('Source folders')).toBeInTheDocument()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add folder' })) })
  expect(await screen.findByText('lichen')).toBeInTheDocument()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })) })
  expect(call).toHaveBeenCalledWith('projects.request', { method: 'removeFolder', payload: { id: project.id, rootId: 'b' } })
  await waitFor(() => expect(screen.queryByText('Source folders')).toBeNull())

  await edit()
  fireEvent.click(screen.getByRole('button', { name: 'Remove access: moss' }))
  expect(screen.queryByText('moss')).toBeNull()
  expect(call).not.toHaveBeenCalledWith('projects.request', { method: 'removeFolder', payload: { id: project.id, rootId: 'a' } })
  fireEvent.change(screen.getByRole('textbox', { name: 'Project name' }), { target: { value: 'Forest floor' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
  expect(call).toHaveBeenCalledWith('projects.request', { method: 'removeFolder', payload: { id: project.id, rootId: 'a' } })
  expect(call).toHaveBeenCalledWith('projects.request', { method: 'update', payload: { id: project.id, name: 'Forest floor', expectedRevision: 3 } })
  await waitFor(() => expect(screen.queryByText('Source folders')).toBeNull())
})
