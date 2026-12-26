import * as React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { initRuntime } from '../src/runtime'
import { initLocalization } from '../src/localization'
import { StepInspector, revealTab, summaryTokenRows } from '../src/trajectory/StepInspector'
import { inspectorTabs, selectionStore } from '../src/trajectory/selection'
import type { TrajectoryDetail, TrajectoryRecord } from '../src/trajectory/types'
import { createMockValleyApi } from './mock'

const base = { conversationId: 'fern-chat', state: 'completed' as const }
const log: TrajectoryRecord[] = [
  { ...base, id: 'u1', turnId: 'run-a', turnStartedAt: 1000, position: 0, kind: 'user', text: 'Water the fern', startedAt: 1000, completedAt: 1000 },
  { ...base, id: 'm1', turnId: 'run-a', turnStartedAt: 1000, position: 1, kind: 'model', text: '', model: 'fixture-model', callIds: ['k1'], options: { provider: 'fixture', tools: 1 }, schemaIds: ['s1'], startedAt: 1004, firstTokenAt: 1304, completedAt: 2304, inputTokens: 1200, outputTokens: 50 },
  { ...base, id: 't1', turnId: 'run-a', turnStartedAt: 1000, position: 2, kind: 'tool', text: 'files_write', toolName: 'files_write', callId: 'k1', modelRecordId: 'm1', schemaId: 's1', argumentsPreview: '{"path":"fern.md"}', resultPreview: 'Saved', startedAt: 2304, completedAt: 2404 },
  { ...base, id: 't2', turnId: 'run-a', turnStartedAt: 1000, position: 3, kind: 'tool', text: 'files_list', toolName: 'files_list', derived: true },
  { ...base, id: 'u2', turnId: 'run-b', turnStartedAt: 5000, position: 0, kind: 'user', text: 'Read the moss note', attachments: 1, startedAt: 5000, completedAt: 5000 },
  { ...base, id: 'm2', turnId: 'run-b', turnStartedAt: 5000, position: 1, kind: 'model', text: '', model: 'moss-small', callIds: ['k3'], options: { provider: 'meadow', reasoningEffort: 'high', tools: 2 }, startedAt: 5000, firstTokenAt: 5200, completedAt: 6000, inputTokens: 1000, cachedInputTokens: 600, cacheWriteTokens: 100, outputTokens: 80, reasoningTokens: 30 },
  { ...base, id: 't3', turnId: 'run-b', turnStartedAt: 5000, position: 2, kind: 'tool', state: 'failed', text: 'files_read', toolName: 'files_read', callId: 'k3', modelRecordId: 'm2', resultPreview: 'Error: not found', startedAt: 6000, completedAt: 6500 }
]
let call: ReturnType<typeof vi.fn>
let resolveDetail: ((value: TrajectoryDetail) => void) | undefined
beforeEach(() => {
  const { api } = createMockValleyApi()
  resolveDetail = undefined
  call = vi.fn(async (method: string, input: { id?: string }) => {
    if (method === 'trajectory.read') return { records: log, total: log.length }
    if (method === 'trajectory.detail') {
      if (input.id === 't1') return new Promise<TrajectoryDetail>(resolve => { resolveDetail = resolve })
      if (input.id === 'm1') return { output: '**Writing** the note.', reasoning: 'The fern needs water.', tools: ['files_write'] }
      if (input.id === 'm2') return { output: 'Reading the note.', tools: ['files_read', 'files_write'] }
      if (input.id === 't3') return { input: '{"path":"moss.md"}', output: 'Error: not found', inputChars: 18, outputChars: 16 }
      if (input.id === 'u2') return { input: 'Read the moss note', inputChars: 18 }
      return { input: `input of ${input.id}` }
    }
    throw new Error(`Unexpected ${method}`)
  })
  api.backend.call = call as typeof api.backend.call
  api.backend.on = (() => () => {}) as typeof api.backend.on
  api.getState = (() => ({ dateFormat: 'YYYY-MM-DD', timeFormat: '24h' })) as unknown as typeof api.getState
  api.subscribe = (() => () => {}) as typeof api.subscribe
  initRuntime(api); initLocalization(api)
  selectionStore().clear()
})
afterEach(cleanup)

const select = (id: string) => act(() => { selectionStore().select('fern-chat', id, inspectorTabs(log.find(record => record.id === id)!)) })
const tabNames = () => screen.getAllByRole('tab').map(tab => tab.textContent)

it('shows the empty state until a step is selected and hides a step of another conversation', async () => {
  render(<StepInspector activeConversationId="moss-chat" />)
  expect(screen.getByText('Select a step in Trajectory')).toBeTruthy()
  select('t1')
  expect(screen.getByText('Select a step in Trajectory')).toBeTruthy()
  expect(call).not.toHaveBeenCalled()
})

const code = (container: HTMLElement) => container.querySelector('.assistant-inspector-code')
const markdown = (container: HTMLElement) => container.querySelector('.assistant-inspector-markdown .markdown-body')

it('renders a tool step with its header, tag tabs, hierarchy and loading, then the unboxed payload and schema', async () => {
  const { container } = render(<StepInspector activeConversationId="fern-chat" />)
  select('t1')
  await waitFor(() => expect(container.querySelector('.assistant-inspector-kind')?.textContent).toBe('Tool'))
  expect(container.querySelector('.assistant-inspector-location')?.textContent).toBe('Turn 1 · Step 1')
  expect(tabNames()).toEqual(['Summary', 'Payload', 'Result', 'Schema', 'Timing'])
  expect(screen.getByRole('tablist').className).toBe('assistant-inspector-tabs')
  expect(screen.getAllByRole('tab').every(tab => tab.className === 'assistant-inspector-tab')).toBe(true)
  await waitFor(() => expect(resolveDetail).toBeDefined())
  await act(async () => { resolveDetail!({ input: '{"path":"fern.md"}', output: 'Saved', schema: '{"name":"files_write"}', truncated: true }) })
  expect(code(container)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Payload' }))
  expect(code(container)?.textContent).toBe('{\n  "path": "fern.md"\n}')
  expect(code(container)?.querySelector('[data-json="key"]')?.textContent).toBe('"path"')
  expect(code(container)?.querySelector('[data-json="string"]')?.textContent).toBe('"fern.md"')
  expect(code(container)?.closest('.assistant-inspector-panel')?.querySelector('textarea, [contenteditable]')).toBeNull()
  expect(markdown(container)).toBeNull()
  const head = container.querySelector('.assistant-inspector-code-head')!
  expect(head.closest('.assistant-inspector-panel')).toBeNull()
  expect(head.querySelector('.assistant-inspector-code-format')?.textContent).toBe('JSON')
  expect(head.querySelector('.assistant-inspector-code-chars')?.textContent).toBe('18 chars')
  const copied: string[] = []
  const append = document.body.append.bind(document.body)
  const spy = vi.spyOn(document.body, 'append').mockImplementation((...nodes) => { for (const node of nodes) if (node instanceof HTMLTextAreaElement) copied.push(node.value); append(...nodes) })
  fireEvent.click(head.querySelector<HTMLElement>('[aria-label="Copy"]')!)
  expect(copied.at(-1)).toBe('{"path":"fern.md"}')
  spy.mockRestore()
  const schemaTab = screen.getByRole('tab', { name: 'Schema' })
  fireEvent.click(schemaTab)
  expect(schemaTab.getAttribute('aria-selected')).toBe('true')
  expect(code(container)?.textContent).toBe('{\n  "name": "files_write"\n}')
  expect(screen.getByText('Shortened; the complete content stays in the conversation.')).toBeTruthy()
  expect(container.querySelector('.assistant-inspector-code-head [aria-label="Copy"]')).toBeTruthy()
  fireEvent.keyDown(schemaTab, { key: 'ArrowRight' })
  expect(screen.getByRole('tab', { name: 'Timing' }).getAttribute('aria-selected')).toBe('true')
  expect(container.ownerDocument.activeElement).toBe(screen.getByRole('tab', { name: 'Timing' }))
  fireEvent.keyDown(screen.getByRole('tab', { name: 'Timing' }), { key: 'Home' })
  expect(screen.getByRole('tab', { name: 'Summary' }).getAttribute('aria-selected')).toBe('true')
  fireEvent.click(screen.getByRole('button', { name: 'Assistant message' }))
  expect(selectionStore().get().recordId).toBe('m1')
  await waitFor(() => expect(container.querySelector('.assistant-inspector-kind')?.textContent).toBe('Assistant'))
  await act(async () => { await Promise.resolve() })
})

it('renders prose as Markdown, mounted only on its tab, and copies the original source', async () => {
  const exec = vi.fn(() => true)
  Object.defineProperty(document, 'execCommand', { configurable: true, value: exec })
  const copied: string[] = []
  const append = document.body.append.bind(document.body)
  const spy = vi.spyOn(document.body, 'append').mockImplementation((...nodes) => { for (const node of nodes) if (node instanceof HTMLTextAreaElement) copied.push(node.value); append(...nodes) })
  const { container } = render(<StepInspector activeConversationId="fern-chat" />)
  select('m1')
  await waitFor(() => expect(tabNames()).toEqual(['Summary', 'Output', 'Options', 'Usage', 'Timing']))
  expect(markdown(container)).toBeNull()
  fireEvent.click(screen.getByRole('tab', { name: 'Output' }))
  await waitFor(() => expect(container.querySelectorAll('.assistant-inspector-markdown .markdown-body')).toHaveLength(2))
  expect([...container.querySelectorAll('.assistant-inspector-content-label')].map(node => node.textContent)).toEqual(['Reasoning', 'Output'])
  expect(container.querySelectorAll('.assistant-inspector-content[data-format="markdown"]')).toHaveLength(2)
  expect(code(container)).toBeNull()
  expect(container.querySelectorAll('.assistant-inspector-markdown .markdown-body')[1].textContent).toContain('Writing the note.')
  fireEvent.click(container.querySelectorAll<HTMLElement>('.assistant-inspector-content-head [aria-label="Copy"]')[1])
  expect(copied).toEqual(['**Writing** the note.'])
  fireEvent.click(screen.getByRole('tab', { name: 'Usage' }))
  expect(markdown(container)).toBeNull()
  select('u2')
  await waitFor(() => expect(tabNames()).toEqual(['Summary', 'Text']))
  fireEvent.click(screen.getByRole('tab', { name: 'Text' }))
  await waitFor(() => expect(markdown(container)?.textContent).toContain('Read the moss note'))
  expect(container.querySelector('.assistant-inspector-content-meta')?.textContent).toBe('18 chars')
  act(() => { selectionStore().clear() })
  expect(markdown(container)).toBeNull()
  spy.mockRestore()
})

it('renders a model step with its tool calls, usage, timing and the Options tools heading', async () => {
  const { container } = render(<StepInspector activeConversationId="fern-chat" />)
  select('m1')
  await waitFor(() => expect(tabNames()).toEqual(['Summary', 'Output', 'Options', 'Usage', 'Timing']))
  expect(container.querySelector('.assistant-inspector-kind')?.textContent).toBe('Assistant')
  expect(screen.getByRole('button', { name: 'User message' })).toBeTruthy()
  fireEvent.click(screen.getByRole('tab', { name: 'Usage' }))
  const values = () => [...container.querySelectorAll('.assistant-inspector-row')].map(row => `${row.querySelector('dt')?.textContent}=${row.querySelector('dd')?.textContent}`)
  expect(values()).toEqual(['Input=1,200 tok', 'Output=50 tok', 'Total=1,250 tok', 'Share of turn tokens=100%'])
  fireEvent.click(screen.getByRole('tab', { name: 'Timing' }))
  expect(values().slice(2)).toEqual(['Total duration=1.3 s', 'First token=300 ms', 'Generation=1 s', 'Throughput=50 tok/s', 'Share of turn time=93%'])
  fireEvent.click(screen.getByRole('tab', { name: 'Options' }))
  await waitFor(() => expect(container.querySelector('[data-part="tools"] .assistant-inspector-heading')?.textContent).toBe('Tools offered to the model · 1'))
  expect(values()).toEqual(['Provider=fixture', 'Model=fixture-model', 'Reasoning effort=—', 'Temperature=—', 'Max tokens=—'])
  expect(container.querySelector('[data-part="tools"] .assistant-inspector-note')?.textContent).toBe('The tools the model could call in this step.')
  expect(container.querySelector('[data-part="tools"] .assistant-inspector-names')?.textContent).toBe('files_write')
  fireEvent.click(screen.getByRole('tab', { name: 'Summary' }))
  fireEvent.click(container.querySelector<HTMLElement>('.assistant-inspector-call')!)
  expect(selectionStore().get().recordId).toBe('t1')
  await act(async () => { resolveDetail?.({}) })
})

it('gives an older derived call no Schema tab, shows unknown timing as unknown and clears with Escape and the close button', async () => {
  const { container } = render(<StepInspector activeConversationId="fern-chat" />)
  select('t2')
  await waitFor(() => expect(tabNames()).toEqual(['Summary', 'Payload', 'Result', 'Timing']))
  expect(container.querySelector('.assistant-inspector-location')?.textContent).toBe('Turn 1 · Step 1')
  fireEvent.click(screen.getByRole('tab', { name: 'Timing' }))
  expect([...container.querySelectorAll('.assistant-inspector-row dd')].map(value => value.textContent)).toEqual(['—', '—', '—', '—'])
  fireEvent.keyDown(screen.getByRole('tab', { name: 'Timing' }), { key: 'Escape' })
  expect(screen.getByText('Select a step in Trajectory')).toBeTruthy()
  select('u1')
  await waitFor(() => expect(tabNames()).toEqual(['Summary', 'Text']))
  expect(container.querySelector('.assistant-inspector-location')?.textContent).toBe('Turn 1 · Message')
  fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
  expect(selectionStore().get().recordId).toBeUndefined()
})

const identity = (container: HTMLElement) => Object.fromEntries([...container.querySelectorAll('.assistant-inspector-identity .assistant-inspector-row')].map(row => [row.querySelector('dt')?.textContent, row.querySelector('dd')?.textContent]))
const group = (container: HTMLElement, part: string) => [...container.querySelectorAll(`[data-section="${part}"] .assistant-inspector-row`)].map(row => `${row.querySelector('dt')?.textContent}=${row.querySelector('dd')?.textContent}`)
const groups = (container: HTMLElement) => [...container.querySelectorAll('.assistant-insight-section')].map(node => `${node.getAttribute('data-section')}:${node.querySelector('.assistant-insight-title')?.textContent}`)

it('summarises a model step as identity rows, Timing, Tokens, Calls and Turn groups and one Open row', async () => {
  const { container } = render(<StepInspector activeConversationId="fern-chat" />)
  select('m2')
  await waitFor(() => expect(container.querySelector('[data-section="calls"] .assistant-inspector-call-name')?.textContent).toBe('files_read'))
  expect(identity(container)).toEqual({ Hierarchy: 'User message', Status: 'Completed', 'Provider / model': 'meadow/moss-small' })
  expect(groups(container)).toEqual(['timing:Timing', 'tokens:Tokens', 'calls:Calls', 'turn:Turn'])
  expect(group(container, 'timing')).toEqual(['Total duration=1 s', 'First token=200 ms', 'Speed=100 tok/s'])
  expect(group(container, 'tokens')).toEqual(['Input=1,000 tok', 'Uncached=300 tok', 'Cached=600 tok', 'Cache write=100 tok', 'Output=80 tok', 'Reasoning=30 tok'])
  expect(group(container, 'turn')).toEqual(['Share of turn time=67%', 'Share of turn tokens=100%', 'Steps=2', 'Duration=1.5 s', 'Tokens=1,080 tok'])
  expect(container.querySelector('.assistant-inspector-names')).toBeNull()
  expect(container.querySelector('.assistant-inspector-code, .assistant-inspector-markdown')).toBeNull()
  const open = container.querySelector('[data-part="open"]')!
  expect([...open.querySelectorAll('button')].map(node => node.textContent)).toEqual(['Output', 'Options', 'Usage', 'Timing'])
  fireEvent.click(open.querySelectorAll('button')[2])
  expect(selectionStore().get().tab).toBe('usage')
})

it('shows cache and reasoning token rows in Summary only when they are non-zero', () => {
  const facts = { number: (value: number | undefined) => value === undefined ? '—' : String(value) }
  const rows = (record: Partial<TrajectoryRecord>) => summaryTokenRows({ ...log[1], ...record } as TrajectoryRecord, facts).map(([label, value]) => `${label}=${value}`)
  expect(rows({ inputTokens: 100, outputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 })).toEqual(['Input=100', 'Output=10'])
  expect(rows({ inputTokens: 100, outputTokens: 10, cachedInputTokens: 40, reasoningTokens: 3 })).toEqual(['Input=100', 'Uncached=60', 'Cached=40', 'Output=10', 'Reasoning=3'])
  expect(rows({ inputTokens: 100, outputTokens: 10, cacheWriteTokens: 20 })).toEqual(['Input=100', 'Uncached=80', 'Cache write=20', 'Output=10'])
})

it('summarises a failed tool step with its error, timing, requesting step, call id and share of tool time', async () => {
  const { container } = render(<StepInspector activeConversationId="fern-chat" />)
  select('t3')
  await waitFor(() => expect(container.querySelector('[data-part="error"] p')?.textContent).toBe('Error: not found'))
  expect(identity(container)).toEqual({ Hierarchy: 'Assistant message', Status: 'Failed', Tool: 'files_read' })
  expect(groups(container)).toEqual(['error:Error', 'timing:Timing', 'calls:Calls', 'turn:Turn'])
  const timingHeading = container.querySelector<HTMLElement>('[data-section="timing"] .assistant-insight-heading')!
  fireEvent.click(timingHeading)
  expect(group(container, 'timing')).toEqual([])
  fireEvent.click(timingHeading)
  expect(group(container, 'timing')).toEqual(['Total duration=500 ms'])
  expect(group(container, 'calls')).toEqual(['Requested by=moss-small', 'Call ID=k3'])
  expect(group(container, 'turn')).toEqual(['Share of turn tool time=100%', 'Steps=2', 'Duration=1.5 s', 'Tokens=1,080 tok'])
  fireEvent.click(screen.getByRole('button', { name: 'moss-small' }))
  expect(selectionStore().get().recordId).toBe('m2')
  await waitFor(() => expect(container.querySelector('[data-section="calls"] .assistant-inspector-call-name')?.textContent).toBe('files_read'))
})

it('summarises a user message with its length, attachments, time and turn', async () => {
  const { container } = render(<StepInspector activeConversationId="fern-chat" />)
  select('u2')
  await waitFor(() => expect(identity(container).Length).toBe('18 chars'))
  expect(identity(container)).toEqual({ Status: 'Completed', Length: '18 chars', Attachments: '1' })
  expect(groups(container)).toEqual(['timing:Timing', 'turn:Turn'])
  expect(group(container, 'timing')).toHaveLength(1)
  expect(group(container, 'timing')[0].startsWith('Started=')).toBe(true)
  expect(container.querySelector('.assistant-inspector-location')?.textContent).toBe('Turn 2 · Message')
})

it('reveals the active tab by scrolling only the strip sideways and lets the wheel scroll it', async () => {
  const strip = document.createElement('div'), tab = document.createElement('button')
  Object.defineProperties(strip, { clientWidth: { value: 120 }, scrollWidth: { value: 300 } })
  Object.defineProperties(tab, { offsetLeft: { configurable: true, value: 200 }, offsetWidth: { value: 50 } })
  revealTab(strip, tab)
  expect(strip.scrollLeft).toBe(136)
  Object.defineProperty(tab, 'offsetLeft', { value: 10 })
  revealTab(strip, tab)
  expect(strip.scrollLeft).toBe(4)
  const { container } = render(<StepInspector activeConversationId="fern-chat" />)
  select('m1')
  await waitFor(() => expect(tabNames()).toHaveLength(5))
  const list = screen.getByRole('tablist')
  Object.defineProperties(list, { clientWidth: { configurable: true, value: 100 }, scrollWidth: { configurable: true, value: 260 } })
  fireEvent.wheel(list, { deltaY: 40 })
  expect(list.scrollLeft).toBe(40)
  expect(container.querySelector('.assistant-inspector-tabs')).toBe(list)
})

it('shows a structured tool error as its code and message, and colours JSON results under a fixed bar with the failed mark', async () => {
  const { errorParts, prettyJson } = await import('../src/trajectory/StepInspector')
  expect(errorParts('{"success":false,"error":{"code":"AMBIGUOUS_TARGET","message":"Error: Ambiguous track"}}')).toEqual({ code: 'AMBIGUOUS_TARGET', message: 'Ambiguous track' })
  expect(errorParts('{"error":"Not allowed"}')).toEqual({ code: undefined, message: 'Not allowed' })
  expect(errorParts('plain failure')).toEqual({ message: 'plain failure' })
  expect(prettyJson('[1,true,null]')).toBe('[\n  1,\n  true,\n  null\n]')
  expect(prettyJson('not json')).toBeUndefined()
  const { container } = render(<StepInspector activeConversationId="fern-chat" />)
  select('t3')
  await waitFor(() => expect(container.querySelector('[data-part="error"]')).toBeTruthy())
  fireEvent.click(screen.getByRole('button', { name: 'Open Result' }))
  expect(selectionStore().get().tab).toBe('result')
  await waitFor(() => expect(container.querySelector('.assistant-inspector-code-failed')?.textContent).toBe('Failed'))
  expect(container.querySelector('.assistant-inspector-code-format')?.textContent).toBe('Text')
  expect(code(container)?.getAttribute('data-tone')).toBe('error')
})


it('shows a spilled result with its stored size, and says plainly when its stored file is gone', async () => {
  const spilled: TrajectoryRecord = { ...base, id: 't4', turnId: 'run-b', turnStartedAt: 5000, position: 3, kind: 'tool', text: 'files_read', toolName: 'files_read', callId: 'k4', modelRecordId: 'm2', resultPreview: 'row 0: moss', startedAt: 6500, completedAt: 6600 }
  const records = [...log, spilled], path = '.valley/plugins/data/nausicaa.assistant/chats/fern-chat/outputs/k4.txt'
  let present = true
  call.mockImplementation(async (method: string, input: { id?: string }) => {
    if (method === 'trajectory.read') return { records, total: records.length }
    if (method === 'trajectory.detail' && input.id === 't4') return present
      ? { input: '{"path":"rows.md"}', output: 'row 0: moss\n'.repeat(5461), truncated: true, outputChars: 120000, outputBytes: 120000, outputPath: path }
      : { input: '{"path":"rows.md"}', outputChars: 40812, outputBytes: 40812, outputPath: path, outputMissing: true }
    return { input: `input of ${input.id}` }
  })
  const { container } = render(<StepInspector activeConversationId="fern-chat" />)
  act(() => { selectionStore().select('fern-chat', 't4', inspectorTabs(spilled)); selectionStore().setTab('result') })
  await waitFor(() => expect(container.querySelector('.assistant-inspector-code-chars')?.textContent).toContain('120,000'))
  expect(container.textContent).toContain(`the whole result (120,000 characters, 120,000 bytes) is stored at ${path}`)
  cleanup()
  present = false
  const again = render(<StepInspector activeConversationId="fern-chat" />)
  act(() => { selectionStore().select('fern-chat', 't4', inspectorTabs(spilled)); selectionStore().setTab('result') })
  await waitFor(() => expect(again.container.querySelector('[data-part="output-missing"]')).toBeTruthy())
  expect(again.container.querySelector('[data-part="output-missing"]')?.textContent).toBe(`Output no longer available: the stored result (40,812 characters, 40,812 bytes) was at ${path}, which is gone.`)
  expect(again.container.querySelector('pre.assistant-inspector-code')).toBeNull()
})
