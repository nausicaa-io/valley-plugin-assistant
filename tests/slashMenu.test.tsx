import * as React from 'react'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { MainWorkspaceViewProps } from '@valley/plugin-sdk'
import { createMockValleyApi } from './mock'
import { PageView, register } from '../src/index'
import { getStore } from '../src/store'

let dispose: (() => unknown) | undefined
afterEach(async () => { cleanup(); await dispose?.(); dispose = undefined })

const menu = { skills: [{ name: 'summarize', description: 'Summarise a note, PDF or attachment', argument: '[note]', source: 'bundled' }], custom: [{ name: 'fieldlog', description: 'Log a field observation', argument: '<species>', prompt: 'Log {args}.' }] }
const connections = [{ id: 'research', provider: 'openai', label: 'Research', providerName: 'OpenAI', providerDescription: '', providerIcon: '', providerCapabilities: ['chat'], requiresKey: true, baseUrl: '', createdAt: 1, configured: true, models: [{ provider: 'openai', id: 'fern-large', label: 'Fern Large', tools: true, reasoningEfforts: ['low', 'high'] }, { provider: 'openai', id: 'moss-small', tools: true }] }]

async function mount() {
  const guard = { defaultWrite: { decision: 'confirm', allowPreApproval: false }, tools: {}, commands: {}, files: { visitMode: 'allow-all-except-blocked', defaultRead: { decision: 'allow' }, defaultWrite: { decision: 'confirm', allowPreApproval: false }, allowedToVisit: ['**/*'], allowedToWrite: ['**/*.md'], blocked: [], readOverrides: {}, writeOverrides: {} }, dangerousMode: { enabled: false, scope: 'off' }, pluginPresets: {} }
  const mock = createMockValleyApi({ aiConnections: connections as never, aiConfig: { instructions: '', rules: [], routing: { auto: false, default: { provider: 'openai', model: 'fern-large' }, rules: [] }, guard, providers: [], connections } as never })
  mock.chatThreads.set('meadow', { id: 'meadow', title: 'Meadow notes', createdAt: 1, updatedAt: 1, messages: [{ id: 'u1', role: 'user', content: 'List the meadow grasses', ts: 1 }, { id: 'a1', role: 'assistant', content: 'Meadow grasses listed.', ts: 2 }] })
  const original = mock.api.backend.call
  const call = vi.fn(async (method: string, payload: unknown) => {
    if (method === 'commands.menu') return menu
    if (method === 'session.compact') return { outcome: 'nothing' }
    if (method === 'chat.export') return { path: '.valley/plugins/data/nausicaa.assistant/chats/meadow/attachments/Meadow notes.md' }
    if (method === 'fences.update') return { changed: true }
    return original(method, payload)
  })
  mock.api.backend.call = call as typeof mock.api.backend.call
  dispose = register(mock.api)
  const store = getStore(mock.api)
  await store.whenReady
  await store.openChat('meadow')
  const Page = PageView as React.ComponentType<MainWorkspaceViewProps>
  const view = render(<Page navigation={{ setController: vi.fn() }} />)
  const input = await view.findByRole('textbox', { name: 'Message Assistant' }) as HTMLTextAreaElement
  const type = (text: string) => fireEvent.change(input, { target: { value: text } })
  const options = () => [...view.container.querySelectorAll<HTMLElement>('.assistant-slash-menu [role="option"]')].map(option => option.querySelector('.assistant-slash-name')!.textContent)
  return { mock, store, view, input, type, options, call }
}

it('opens the grouped slash menu inside the composer box, opaque and declared as a widget occluder', async () => {
  const { view, type, options } = await mount()
  type('/')
  await waitFor(() => expect(options()).toContain('/summarize [note]'))
  const list = view.getByRole('listbox', { name: 'Commands' })
  // Inside the composer box, so its edges are the box's edges at every pane width (main pane and right sidebar alike).
  // The occluder wraps the menu with 2px on every side so host content cannot paint into its border (21 Nov).
  const occluder = list.parentElement!
  expect(occluder.classList.contains('assistant-slash-occluder')).toBe(true)
  expect(occluder.parentElement!.classList.contains('assistant-composer')).toBe(true)
  expect(occluder.hasAttribute('data-plugin-widget-occluder')).toBe(true)
  expect(list.hasAttribute('data-plugin-widget-occluder')).toBe(false)
  expect([...list.querySelectorAll('.assistant-slash-group')].map(group => group.textContent)).toEqual(['Commands', 'Skills', 'Custom'])
  expect(options()).toEqual(['/plan [goal]', '/new', '/clear', '/compact [focus]', '/model [name]', '/effort <level|default>', '/rename <title>', '/usage', '/stop', '/copy', '/export', '/skills', '/help', '/summarize [note]', '/fieldlog <species>'])
  expect(list.querySelector('[aria-selected="true"]')!.textContent).toContain('Plan first')
  const styles = [...document.querySelectorAll('style')].map(element => element.textContent).join('\n')
  const rule = styles.match(/\.assistant-slash-menu \{[^}]*\}/)![0], frame = styles.match(/\.assistant-slash-occluder \{[^}]*\}/)![0]
  // The menu's edges stay on the composer box's edges: the occluder sits 3px outside them with 2px padding.
  expect(frame).toContain('left:-3px; right:-3px')
  expect(frame).toContain('padding:2px')
  expect(rule).toContain('left:0; right:0')
  expect(styles).toMatch(/\.assistant-jump-latest \{[^}]*border-radius:6px/)
  expect(rule).toContain('background:var(--menu-bg)')
  expect(rule).not.toMatch(/glass-bg|transparent|opacity/)
})

it('re-announces its bounds when it opens, when the filter changes its rows and when it changes size', async () => {
  const observed: Array<{ callback: () => void; target?: Element }> = []
  const Native = window.ResizeObserver
  window.ResizeObserver = class { constructor(private callback: () => void) { observed.push({ callback }) } observe(target: Element) { observed.at(-1)!.target = target } unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
  try {
    const { view, type } = await mount()
    type('/')
    const list = (await view.findByRole('listbox', { name: 'Commands' })).parentElement!
    const first = list.dataset.occluderRevision
    expect(first).toBeTruthy()
    type('/co')
    await waitFor(() => expect(list.dataset.occluderRevision).not.toBe(first))
    const afterFilter = list.dataset.occluderRevision
    act(() => { observed.filter(entry => entry.target === list).at(-1)!.callback() })
    expect(list.dataset.occluderRevision).not.toBe(afterFilter)
  } finally { window.ResizeObserver = Native }
})

it('filters by prefix and letters, moves with the arrows, completes with Tab and closes with Escape', async () => {
  const { view, type, input, options } = await mount()
  type('/co')
  await waitFor(() => expect(options()).toEqual(['/compact [focus]', '/copy']))
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  expect(view.getByRole('option', { selected: true }).textContent).toContain('/copy')
  expect(input.getAttribute('aria-activedescendant')).toBe('assistant-slash-command-copy')
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  expect(view.getByRole('option', { selected: true }).textContent).toContain('/compact')
  fireEvent.keyDown(input, { key: 'Tab' })
  expect(input.value).toBe('/compact ')
  expect(view.queryByRole('listbox')).toBeNull()
  type('/fld')
  await waitFor(() => expect(options()).toEqual(['/fieldlog <species>']))
  fireEvent.keyDown(input, { key: 'Escape' })
  expect(view.queryByRole('listbox')).toBeNull()
  expect(input.value).toBe('/fld')
})

it('reads the skills and custom commands again when one of their notes changes', async () => {
  const { mock, type, options, call } = await mount()
  const onChanged = vi.spyOn(mock.api.data.files, 'onChanged')
  type('/')
  await waitFor(() => expect(options()).toContain('/summarize [note]'))
  const reads = () => call.mock.calls.filter(([method]) => method === 'commands.menu').length, before = reads()
  const changed = (path: string) => act(async () => { for (const [listener] of onChanged.mock.calls) listener(path) })
  await changed('chats/meadow/chat.json')
  expect(reads()).toBe(before)
  await changed('skills/fieldwork/SKILL.md')
  expect(reads()).toBeGreaterThan(before)
  const again = reads()
  await changed('commands/fieldlog.md')
  expect(reads()).toBeGreaterThan(again)
})

it('runs built-ins in place, keeps refused ones in the composer with the reason, and sends skills as turns', async () => {
  const { view, type, input, store, call } = await mount()
  const send = vi.spyOn(store, 'send')
  type('/model fern'); fireEvent.keyDown(input, { key: 'Enter' })
  await waitFor(() => expect(store.getSnapshot().active?.model).toMatchObject({ connectionId: 'research', model: 'fern-large' }))
  expect(input.value).toBe('')
  type('/effort max'); fireEvent.keyDown(input, { key: 'Enter' })
  expect(await view.findByText(/does not support "max"/)).toBeTruthy()
  expect(input.value).toBe('/effort max')
  type('/effort high'); fireEvent.keyDown(input, { key: 'Enter' })
  await waitFor(() => expect(store.getSnapshot().active?.reasoningEffort).toBe('high'))
  type('/model nothing-like-it'); fireEvent.keyDown(input, { key: 'Enter' })
  expect(await view.findByText(/No usable model matches "nothing-like-it"/)).toBeTruthy()
  type('/compact'); fireEvent.keyDown(input, { key: 'Enter' })
  // A harmless outcome is a quiet notice row, not an error box; the command left the composer.
  const nothing = await view.findByText('Nothing older to compact yet.')
  expect(nothing.closest('.assistant-command-notice')?.getAttribute('role')).toBe('status')
  expect(nothing.closest('[role="alert"]')).toBeNull()
  expect(input.value).toBe('')
  expect(call).toHaveBeenCalledWith('session.compact', { conversationId: 'meadow' })
  type('/start'); fireEvent.keyDown(input, { key: 'Enter' })
  expect(await view.findByText('/start is a Telegram and WhatsApp command.')).toBeTruthy()
  type('/nothing'); fireEvent.keyDown(input, { key: 'Enter' })
  expect(await view.findByText(/Unknown command \/nothing/)).toBeTruthy()
  // Enter on a command that needs its argument puts the name in the composer and waits for it.
  type('/rename'); fireEvent.keyDown(input, { key: 'Enter' })
  expect(input.value).toBe('/rename ')
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(await view.findByText('Add the new title after /rename.')).toBeTruthy()
  expect(send).not.toHaveBeenCalled()
  type('/summarize the fern note'); fireEvent.keyDown(input, { key: 'Enter' })
  await waitFor(() => expect(send).toHaveBeenCalledWith('/summarize the fern note', undefined))
  type('/etc/hosts is wrong'); fireEvent.keyDown(input, { key: 'Enter' })
  await waitFor(() => expect(send).toHaveBeenLastCalledWith('/etc/hosts is wrong', undefined))
})

it('refuses state changes while the chat runs, and exports, copies and renames the conversation', async () => {
  const { view, type, input, store, mock } = await mount()
  type('/rename Grass survey'); fireEvent.keyDown(input, { key: 'Enter' })
  await waitFor(() => expect(store.getSnapshot().active?.title).toBe('Grass survey'))
  type('/export'); fireEvent.keyDown(input, { key: 'Enter' })
  await waitFor(() => expect(mock.api.workspace.openFile).toHaveBeenCalledWith('.valley/plugins/data/nausicaa.assistant/chats/meadow/attachments/Meadow notes.md'))
  const exec = vi.fn(() => true)
  Object.defineProperty(document, 'execCommand', { configurable: true, value: exec })
  type('/copy'); fireEvent.keyDown(input, { key: 'Enter' })
  await waitFor(() => expect(exec).toHaveBeenCalledWith('copy'))
  expect((await view.findByText('Copied the conversation as Markdown.')).closest('.assistant-command-notice')?.getAttribute('role')).toBe('status')
  type('/stop'); fireEvent.keyDown(input, { key: 'Enter' })
  expect((await view.findByText('Nothing is running in this chat.')).closest('.assistant-command-notice')).toBeTruthy()
  const snapshot = store.getSnapshot()
  vi.spyOn(store, 'getSnapshot').mockReturnValue({ ...snapshot, activeBusy: true, busy: true })
  act(() => { (store as unknown as { notify(): void }).notify() })
  type('/model fern'); fireEvent.keyDown(input, { key: 'Enter' })
  expect(await view.findByText(/Wait until this chat's turn finishes/)).toBeTruthy()
})
