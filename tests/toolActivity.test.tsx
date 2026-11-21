import * as React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { formatWorkDuration, useToolActivity, type ActivityStep } from '../src/ToolActivity'
import { useActivityOutput } from '../src/transcript/blocks'
import { buildTranscript, searchableMessages } from '../src/transcript/model'
import { Transcript } from '../src/transcript/Transcript'
import { initRuntime } from '../src/runtime'
import { initLocalization } from '../src/localization'
import { createMockValleyApi } from './mock'

const call = vi.fn()
const step: ActivityStep = { runId: 'run', callId: 'parent', name: 'project_command', state: 'running', timestamp: 1000, startedAt: 1000, arguments: { command: 'npm test', workingDirectory: '/external/project' }, outputRef: 'output' }
beforeEach(() => {
  const { api } = createMockValleyApi()
  call.mockReset().mockImplementation(async (_method, { payload }) => payload.offset === 0
    ? { base64: btoa('[stdout] first output\n'), nextOffset: 22, done: false }
    : { base64: btoa('[stdout] last output\n'), nextOffset: 43, done: true })
  api.backend.call = call
  initRuntime(api); initLocalization(api)
})
afterEach(cleanup)

it('never loads a previous conversation output when switching between conversations', async () => {
  call.mockImplementation(async (_method, { method, payload }) => method === 'list'
    ? { events: [{ ...step, runId: payload.chatId, outputRef: payload.chatId }], nextOffset: 1, done: true }
    : { base64: btoa(`${payload.chatId} output`), nextOffset: 20, done: true })
  function History({ chatId }: { chatId: string }): React.ReactElement {
    const { steps } = useToolActivity(chatId)
    const output = useActivityOutput(chatId, steps[0]?.outputRef, steps[0]?.timestamp ?? 0)
    return <pre>{output.text}</pre>
  }
  const { rerender } = render(<History chatId="first" />)
  await screen.findByText('first output')
  rerender(<History chatId="second" />)
  await screen.findByText('second output')
  const reads = call.mock.calls.map(([, input]) => input).filter(input => input.method === 'readOutput')
  expect(reads).toHaveLength(2)
  expect(reads.every(input => input.payload.chatId === input.payload.outputRef)).toBe(true)
  expect(screen.queryByText('first output')).toBeNull()
})

it('shows a running command\'s live output with Stop and pages the rest on request', async () => {
  const stop = vi.fn()
  const messages = [
    { id: 'u', role: 'user' as const, content: 'Run the tests', ts: 900 },
    { id: 'a', role: 'assistant' as const, content: '', ts: 950, activityRunId: 'run', toolCalls: [{ id: 'parent', name: 'project_command', arguments: { command: 'npm test' } }] }
  ]
  const child: ActivityStep = { ...step, callId: 'approval', parentCallId: 'parent', state: 'approval', name: 'Guard approval', outputRef: undefined }
  const items = buildTranscript({ messages, steps: [step, child], busy: true })
  const searchable = searchableMessages(items)
  const view = render(<Transcript items={items} messages={messages} conversationId="chat" busy phase="working" readOnly={false} showTimestamps questionStates={new Map()} searchIndex={new Map(searchable.map((message, index) => [message, index]))} onAnswer={() => {}} onStop={stop} />)
  const group = view.container.querySelector<HTMLElement>('.assistant-group')!
  fireEvent.click(within(group).getByRole('button', { name: /Running commands/ }))
  const row = group.querySelector<HTMLElement>('.assistant-tool')!
  expect(call).not.toHaveBeenCalled()
  fireEvent.click(within(row).getAllByRole('button').find(button => button.classList.contains('assistant-row-head'))!)
  expect(await within(row).findByText('first output')).toBeTruthy()
  fireEvent.click(within(row).getAllByRole('button', { name: 'Stop' })[0])
  expect(stop).toHaveBeenCalledOnce()
  fireEvent.click(within(row).getByRole('button', { name: 'Load more output' }))
  await waitFor(() => expect(within(row).getByText('last output')).toBeTruthy())
  expect(call).toHaveBeenLastCalledWith('activity.request', { method: 'readOutput', payload: { chatId: 'chat', outputRef: 'output', offset: 22 } })
  expect(within(row).getByText('Guard approval')).toBeTruthy()
  expect(within(row).getByText(/Awaiting approval/)).toBeTruthy()
})

it('shows a finished command from its stored result without reading its output again', () => {
  const messages = [
    { id: 'u', role: 'user' as const, content: 'Run the tests', ts: 900 },
    { id: 'a', role: 'assistant' as const, content: '', ts: 950, activityRunId: 'run', toolCalls: [{ id: 'parent', name: 'project_command', arguments: { command: 'npm test' } }] },
    { id: 't', role: 'tool' as const, toolCallId: 'parent', name: 'project_command', ts: 2400, activityRunId: 'run', content: JSON.stringify({ success: true, value: { text: 'Error: {"exitCode":7,"durationMs":1500}\n[stderr] 1 failing\n' } }) },
    { id: 'r', role: 'assistant' as const, content: 'One test fails.', ts: 2500, activityRunId: 'run' }
  ]
  const finished: ActivityStep = { ...step, state: 'failed', timestamp: 2500, result: { exitCode: 7, durationMs: 1500 }, diffRef: 'diff' }
  const items = buildTranscript({ messages, steps: [finished] })
  const view = render(<Transcript items={items} messages={messages} conversationId="chat" busy={false} phase="working" readOnly={false} showTimestamps questionStates={new Map()} searchIndex={new Map()} onAnswer={() => {}} onStop={() => {}} />)
  fireEvent.click(view.getByRole('button', { name: /Worked for/ }))
  fireEvent.click(view.getByRole('button', { name: /Ran commands/ }))
  fireEvent.click(view.container.querySelector<HTMLElement>('.assistant-tool .assistant-row-head')!)
  expect(view.container.querySelector('.assistant-badge.is-error')?.textContent).toBe('Exit 7')
  expect(view.container.querySelector('.assistant-card-meta')?.textContent).toBe('1.5 s')
  expect(view.container.querySelector('.assistant-card-line.is-stderr')?.textContent).toBe('1 failing')
  expect(call).not.toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
})

it('measures a turn from its run boundaries instead of adding overlapping tool durations', () => {
  const items = buildTranscript({ messages: [
    { role: 'user', content: 'Inspect', ts: 1000 },
    { role: 'assistant', content: 'Done', activityRunId: 'run', ts: 62000 }
  ], steps: [
    { ...step, name: 'turn', callId: 'root', startedAt: 2000, timestamp: 63000, state: 'completed' },
    { ...step, callId: 'one', startedAt: 3000, timestamp: 45000, state: 'completed' },
    { ...step, callId: 'two', startedAt: 4000, timestamp: 61000, state: 'completed' }
  ] })
  expect(items[0]).toMatchObject({ kind: 'turn', startedAt: 2000, endedAt: 63000 })
  expect(formatWorkDuration(61000)).toBe('1m 1s')
  expect(formatWorkDuration(3600000)).toBe('1h 0m 0s')
  expect(formatWorkDuration(-100)).toBe('0s')
})
