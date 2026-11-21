import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { MarkdownViewProps } from '@valley/plugin-sdk'
import { createMockValleyApi } from './mock'
import { initRuntime } from '../src/runtime'
import { initLocalization } from '../src/localization'
import { buildTranscript, groupCategories, liveRow, searchableMessages, type ProcessGroupData, type TurnData } from '../src/transcript/model'
import { Transcript, describeFailure, groupTitle, type TranscriptProps } from '../src/transcript/Transcript'
import { questionCardStates } from '../src/QuestionCard'
import { callDiff, diffRows, diffTotals, lineEdits } from '../src/transcript/diff'
import { headTailCap } from '../src/transcript/blocks'
import { listLines, parseTerminal, parseToolResult, readLines, toolCategory, toolSummary } from '../src/transcript/tools'
import { HOST_STREAMING_MARKDOWN, MessageMarkdown } from '../src/transcript/hostMarkdown'
import { useHeld } from '../src/transcript/hooks'
import en from '../locales/en.json'
import de from '../locales/de.json'
import fr from '../locales/fr.json'
import es from '../locales/es.json'
import zh from '../locales/zh-CN.json'
import { galleryCompactions, galleryLive, galleryMessages, galleryOpenQuestionId, galleryPlan, gallerySteps, REPLY_MARKDOWN } from './fixtures/transcriptGallery'
import type { ConversationStatistics } from '../src/trajectory/types'

let mock: ReturnType<typeof createMockValleyApi>
let markdown: ReturnType<typeof vi.fn>
beforeEach(() => {
  mock = createMockValleyApi()
  const Native = mock.api.ui.MarkdownView
  markdown = vi.fn((props: MarkdownViewProps) => <Native {...props} />)
  Object.assign(mock.api.ui, { MarkdownView: markdown })
  initRuntime(mock.api); initLocalization(mock.api)
})
afterEach(cleanup)

const items = (overrides: Partial<Parameters<typeof buildTranscript>[0]> = {}) => buildTranscript({ messages: galleryMessages, steps: gallerySteps, compactions: galleryCompactions, ...overrides })
const turns = (list = items()) => list.filter((item): item is TurnData => item.kind === 'turn')
const stats: ConversationStatistics = { turns: 6, steps: 12, inputTokens: 1200, outputTokens: 80, totalTokens: 1280, turnUsage: [{ turnId: 'run-1', userMessageId: 'u1', steps: 4, inputTokens: 1200, outputTokens: 80, totalTokens: 1280 }], messageUsage: { u1: 1280 } }

function mount(overrides: Partial<TranscriptProps> = {}, list = items()) {
  const searchable = searchableMessages(list)
  const props: TranscriptProps = {
    items: list, messages: galleryMessages, conversationId: 'gallery', stats, busy: false, phase: 'working', readOnly: false, showTimestamps: true,
    questionStates: questionCardStates(galleryMessages, galleryOpenQuestionId), searchIndex: new Map(searchable.map((message, index) => [message, index])),
    onAnswer: vi.fn(), onStop: vi.fn(), onOpenStep: vi.fn(), ...overrides
  }
  const view = render(<Transcript {...props} />)
  return { view, props }
}
const turnSection = (container: HTMLElement, key: string) => container.querySelector<HTMLElement>(`[data-turn="${key}"]`)!
const head = (scope: HTMLElement, name: string | RegExp) => within(scope).getAllByRole('button').find(button => button.classList.contains('assistant-row-head') && (typeof name === 'string' ? button.textContent?.includes(name) : name.test(button.textContent ?? '')))!

describe('transcript model', () => {
  it('builds one turn per user message with groups, replies outside the fold, errors and states', () => {
    const list = items()
    expect(list.map(item => item.kind === 'turn' ? item.user?.id : `compaction:${item.record.id}`)).toEqual(['u1', 'u2', 'u3', 'compaction:cmp-1', 'u4', 'u5', 'u6'])
    const [first, second, third, fourth, fifth, sixth] = turns(list)
    expect(first.blocks.map(block => block.kind === 'group' ? `group(${block.rows.map(row => row.kind === 'tool' ? row.name : 'reasoning').join(',')})` : block.kind === 'reply' ? `reply:${block.message.id}` : 'error')).toEqual([
      'group(reasoning)', 'reply:a1', 'group(read,grep,glob,list,project_command,project_command)', 'reply:a3',
      'group(edit,write,command_list,command_execute,attachment_read,skill,output_read,map_lookup)', 'reply:a5'
    ])
    const commands = (first.blocks[2] as ProcessGroupData).rows.filter(row => row.kind === 'tool' && row.name === 'project_command')
    expect(commands.map(row => row.kind === 'tool' && row.step?.outputRef)).toEqual(['out-ls', 'out-count'])
    expect(commands[1].kind === 'tool' && commands[1].children.map(child => child.name)).toEqual(['Guard approval'])
    expect(first).toMatchObject({ navIndex: 0, hasProcess: true, running: false, stopped: false, failed: false, end: { id: 'a5' } })
    expect(first.endedAt! - first.startedAt!).toBe(72000)
    expect(first.copyText).toBe(["I'll look at the bed notes first.", 'The north bed lists 14 fern species; updating the counts.', REPLY_MARKDOWN].join('\n\n'))
    expect(second).toMatchObject({ failed: true, stopped: false, end: { id: 'failure:run-2' } })
    expect(second.blocks.at(-1)).toMatchObject({ kind: 'error' })
    expect(third).toMatchObject({ stopped: true, failed: false, hasProcess: false, copyText: '# The Unfurling\n\nThe fern had been alive for a hundred and forty years' })
    expect(fourth.blocks.map(block => block.kind)).toEqual(['group', 'reply'])
    expect(fourth.blocks[1]).toMatchObject({ kind: 'reply', message: { question: { id: 'q-beds' } } })
    expect(fifth.user?.answer).toEqual({ questionId: 'q-beds', option: 1 })
    expect(sixth.navIndex).toBe(5)
    expect(searchableMessages(list).map(message => message.id)).toEqual(['u1', 'a1', 'a3', 'a5', 'u2', 'a6', 'u3', 'a7', 'u4', 'question:q-beds', 'u5', 'a9', 'u6', 'question:q-again'])
  })

  it('keeps a running turn open: live group, streaming reply, no footer', () => {
    const list = buildTranscript({ messages: [...galleryMessages, ...galleryLive.messages], steps: [...gallerySteps, ...galleryLive.steps], busy: true, streamingText: '' })
    const live = turns(list).at(-1)!
    expect(live).toMatchObject({ running: true, stopped: false })
    const group = live.blocks.at(-1) as ProcessGroupData
    expect(group).toMatchObject({ kind: 'group', closed: false })
    expect(liveRow(group, true)?.name).toBe('project_command')
    const streaming = turns(buildTranscript({ messages: [...galleryMessages, ...galleryLive.messages], steps: galleryLive.steps, busy: true, streamingText: 'The east bed has' })).at(-1)!
    expect(streaming.blocks.at(-1)).toMatchObject({ kind: 'reply', live: true, message: { content: 'The east bed has' } })
    expect((streaming.blocks.at(-2) as ProcessGroupData).closed).toBe(true)
    // A run whose user message is not recorded yet (or a compaction run) gets a live turn of its own; the finished turn stays as it was.
    const waiting = turns(buildTranscript({ messages: galleryMessages, busy: true, liveTurnId: 'u-new' }))
    expect(waiting.at(-2)).toMatchObject({ key: 'u6', running: false })
    expect(waiting.at(-1)).toMatchObject({ running: true, user: undefined, blocks: [] })
    expect(turns(buildTranscript({ messages: galleryMessages, busy: true, liveTurnId: 'u6' })).at(-1)).toMatchObject({ key: 'u6', running: true })
    // A stopped run marks its last turn stopped even before the stored messages say so.
    expect(turns(buildTranscript({ messages: galleryMessages.slice(0, 2), stopped: true }))[0].stopped).toBe(true)
  })

  it('titles groups by their top three categories and names the live category with its detail', () => {
    const first = turns()[0]
    expect(groupTitle(groupCategories((first.blocks[2] as ProcessGroupData).rows))).toBe('Read files, searched files, ran commands')
    expect(groupTitle(groupCategories((first.blocks[4] as ProcessGroupData).rows))).toBe('Used Valley commands, edited files, wrote files, etc.')
    expect(groupTitle([])).toBe('Thought it through')
    expect(groupTitle([{ category: 'commands' }])).toBe('Ran commands')
    expect(['read', 'list', 'glob', 'grep', 'edit', 'write', 'project_command', 'command_execute', 'attachment_read', 'skill', 'ask_user', 'present_plan', 'channel_send', 'map_lookup'].map(toolCategory))
      .toEqual(['read', 'read', 'search', 'search', 'edit', 'write', 'commands', 'valley', 'attachments', 'skills', 'questions', 'plan', 'channels', 'tools'])
  })

  it('reads tool results: envelopes, terminal status and lines, read lines, list counts, diffs', () => {
    expect(parseToolResult('{"success":false,"error":{"code":"NOT_FOUND","message":"gone"}}')).toMatchObject({ ok: false, error: { code: 'NOT_FOUND', message: 'gone' } })
    expect(parseToolResult('plain preview')).toMatchObject({ ok: true, text: 'plain preview' })
    const terminal = parseTerminal(parseToolResult(galleryMessages.find(message => message.id === 't-count')!.content))
    expect(terminal).toMatchObject({ exitCode: 2, durationMs: 80, lines: [{ stream: 'stderr', text: 'grep: beds/west.md: No such file or directory' }] })
    expect(parseTerminal(parseToolResult(galleryMessages.find(message => message.id === 't-ls')!.content)).lines).toHaveLength(24)
    const read = parseToolResult(galleryMessages.find(message => message.id === 't-read')!.content)!
    expect(readLines(read.text).slice(0, 2)).toEqual([{ number: 1, text: '# North bed' }, { number: 2, text: 'Row 1: 3 ferns, 1 moss patches' }])
    expect(toolSummary('read', read)).toBe('40 lines')
    expect(toolSummary('grep', parseToolResult(galleryMessages.find(message => message.id === 't-grep')!.content))).toBe('5 matches in 2 files')
    expect(toolSummary('glob', parseToolResult(galleryMessages.find(message => message.id === 't-glob')!.content))).toBe('4 files')
    expect(toolSummary('list', parseToolResult(galleryMessages.find(message => message.id === 't-list')!.content))).toBe('4 entries')
    expect(listLines('list', parseToolResult(galleryMessages.find(message => message.id === 't-list')!.content)!.text)).toEqual({ count: '4 entries', lines: ['archive/', 'east.md', 'north.md', 'south.md'] })
    expect(lineEdits('a\nb\nc', 'a\nB\nc\nd').map(edit => `${edit.kind[0]}${edit.text}`)).toEqual(['ca', 'db', 'aB', 'cc', 'ad'])
    const rows = callDiff('edit', galleryMessages.find(message => message.id === 'a3')!.toolCalls![0].arguments)!
    expect(rows[0]).toEqual({ kind: 'path', text: 'beds/north.md' })
    expect(diffTotals(rows)).toEqual({ added: 2, removed: 1 })
    expect(diffTotals(callDiff('write', { file_path: 'x.md', content: 'a\nb' })!)).toEqual({ added: 2, removed: 0 })
    const far = diffRows('f', Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n'), Array.from({ length: 20 }, (_, i) => i === 2 || i === 17 ? `L${i}` : `l${i}`).join('\n'))
    expect(far.filter(row => row.kind === 'gap')).toHaveLength(1)
    expect(headTailCap(30, 16, false)).toEqual({ hidden: 14, capped: true, headLines: 8, tailLines: 8 })
    expect(headTailCap(30, 16, true).capped).toBe(false)
    expect(describeFailure({ role: 'assistant', content: 'x', failure: 'Error: INVALID_INPUT: The path is wrong' })).toMatchObject({ code: 'INVALID_INPUT', text: 'The path is wrong' })
  })
})

describe('transcript display', () => {
  it('shows a finished turn as the user bubble, the folded turn control, replies outside the fold and the footer', () => {
    const { view } = mount()
    const first = turnSection(view.container, 'u1')
    const control = within(first).getByRole('button', { name: 'Worked for 1m 12s' })
    expect(control).toHaveAttribute('aria-expanded', 'false')
    expect(first.querySelector('.assistant-group')).toBeNull()
    expect([...first.querySelectorAll('.assistant-reply .markdown-body')].map(element => element.textContent?.slice(0, 20))).toEqual(["I'll look at the bed", 'The north bed lists ', expect.stringContaining('Fern survey of th')])
    // The reply is handed to the host MarkdownView unchanged, read-only, with the reading-view class.
    expect(markdown).toHaveBeenCalledWith(expect.objectContaining({ value: REPLY_MARKDOWN, context: {}, className: 'assistant-message-markdown' }), expect.anything())
    expect(markdown.mock.calls.every(([props]) => props.onChange === undefined)).toBe(true)
    // User bubble and its attachments: a file card and an image tile above it.
    const user = first.querySelector('.assistant-msg.mine')!
    expect(user).toHaveAttribute('data-nav-turn', '0')
    expect([...user.querySelectorAll('.assistant-media-card')].map(card => card.className.match(/is-\w+/)?.[0])).toEqual(['is-file', 'is-image'])
    expect(user.querySelector('.assistant-bubble.is-fit')).toBeTruthy()
    const footer = first.querySelector('.assistant-turn-footer')!
    expect([...footer.children].map(child => child.className.split(' ')[0])).toEqual(['assistant-copy-btn', 'assistant-stat-chip', 'assistant-msg-time'])
    expect(footer.querySelector('.assistant-usage-chip')?.textContent).toBe('Usage 1.3K tok')
    expect(footer.classList.contains('is-latest')).toBe(false)
    expect(turnSection(view.container, 'u6').querySelector('.assistant-turn-footer')!.classList.contains('is-latest')).toBe(true)
  })

  it('opens the process, then a group, then a tool card, and unmounts each when folded again', () => {
    const { view } = mount()
    const first = turnSection(view.container, 'u1')
    fireEvent.click(within(first).getByRole('button', { name: 'Worked for 1m 12s' }))
    const groups = [...first.querySelectorAll<HTMLElement>(':scope > .assistant-group')]
    expect(groups.map(group => group.querySelector('.assistant-row-title')?.textContent)).toEqual(['Thought it through', 'Read files, searched files, ran commands', 'Used Valley commands, edited files, wrote files, etc.'])
    expect(groups.every(group => !group.querySelector('.assistant-row-body'))).toBe(true)
    // Reasoning: its Markdown widget exists only while its row is open.
    fireEvent.click(head(groups[0], 'Thought it through'))
    const reasoning = head(groups[0], /^Thought · /)
    expect(reasoning.textContent).toContain('Plan: read the north bed')
    const reasoningValue = galleryMessages[1].continuation!.reasoningContent
    expect(markdown.mock.calls.some(([props]) => props.value === reasoningValue)).toBe(false)
    fireEvent.click(reasoning)
    expect(within(groups[0]).getByText(/The user wants the beds surveyed/)).toBeInTheDocument()
    fireEvent.click(reasoning)
    expect(within(groups[0]).queryByText(/The user wants the beds surveyed/)).toBeNull()
    // Tool rows with their summaries.
    fireEvent.click(head(groups[1], 'Read files'))
    const rows = [...groups[1].querySelectorAll<HTMLElement>('.assistant-tool > .assistant-row-header > .assistant-row-head')].map(row => row.textContent)
    expect(rows).toEqual(['Read north.md · 40 lines', 'Searched ferns · 5 matches in 2 files', 'Found files beds/*.md · 4 files', 'Listed beds · 4 entries', 'Ran ls beds | wc -l', 'Ran grep -c ferns beds/west.md'])
    // Read card: the first eight numbered lines, the toggle, then how much more the file has.
    fireEvent.click(head(groups[1], 'Read north.md'))
    const readCard = groups[1].querySelector('.assistant-card-read')!
    expect([...readCard.querySelectorAll('.assistant-card-gutter')].map(cell => cell.textContent)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8'])
    fireEvent.click(within(readCard as HTMLElement).getByRole('button', { name: '4 more lines' }))
    expect(readCard.querySelectorAll('.assistant-card-gutter')).toHaveLength(12)
    expect(readCard.textContent).toContain('The file has 28 more lines')
    // Terminal: head and tail of 24 lines, exit badges.
    fireEvent.click(head(groups[1], 'Ran ls beds'))
    const terminal = groups[1].querySelector('.assistant-card-terminal')!
    expect(terminal.querySelector('.assistant-card-command')?.textContent).toBe('ls beds | wc -l')
    expect([...terminal.querySelectorAll('.assistant-card-line')].map(line => line.textContent)).toEqual([...Array.from({ length: 8 }, (_, i) => `bed-${i + 1}.md`), ...Array.from({ length: 8 }, (_, i) => `bed-${i + 17}.md`)])
    expect(within(terminal as HTMLElement).getByRole('button', { name: '8 more lines' })).toBeTruthy()
    expect(terminal.querySelector('.assistant-badge')?.textContent).toBe('Exit 0')
    fireEvent.click(head(groups[1], 'Ran grep'))
    const failedTerminal = groups[1].querySelectorAll('.assistant-card-terminal')[1]
    expect(failedTerminal.querySelector('.assistant-badge.is-error')?.textContent).toBe('Exit 2')
    expect(failedTerminal.querySelector('.assistant-card-line.is-stderr')?.textContent).toContain('No such file')
    expect(within(groups[1]).getByText('Guard approval')).toBeInTheDocument()
    // Folding the whole turn unmounts every group and card.
    fireEvent.click(within(first).getByRole('button', { name: 'Worked for 1m 12s' }))
    expect(first.querySelector('.assistant-group, .assistant-card')).toBeNull()
    expect(first.querySelectorAll('.assistant-reply')).toHaveLength(3)
  })

  it('draws edits as diffs with totals, Valley commands and attachments as cards and unknown tools as IN/OUT', () => {
    const { view } = mount()
    const first = turnSection(view.container, 'u1')
    fireEvent.click(within(first).getByRole('button', { name: 'Worked for 1m 12s' }))
    const group = [...first.querySelectorAll<HTMLElement>(':scope > .assistant-group')][2]
    fireEvent.click(head(group, 'Used Valley commands'))
    const titles = [...group.querySelectorAll<HTMLElement>('.assistant-tool > .assistant-row-header > .assistant-row-head')].map(row => row.textContent)
    expect(titles).toEqual(['Edited north.md+2−1', 'Created summary.md+4−0'.replace('Created', 'Wrote'), 'Looked up commands calendar event', 'Ran Valley command calendar:event.create', 'Read attachment 7d8c3c0e-2a9f-4c55-9a51-8b3b0d6f1e21', 'Loaded skill realm-notes', 'Read stored output', 'Map lookup · NOT_FOUND'])
    fireEvent.click(head(group, 'Edited north.md'))
    const diff = group.querySelector('.assistant-card-diff')!
    expect([...diff.querySelectorAll('.assistant-card-line')].map(line => `${line.className.match(/is-(\w+)/)?.[1]}:${line.textContent}`)).toEqual(['context:# North bed', 'del:−Row 1: 3 ferns', 'add:+Row 1: 4 ferns', 'context:Row 2: 6 ferns', 'add:+Row 3: 9 ferns'])
    fireEvent.click(head(group, 'Ran Valley command'))
    expect(group.querySelector('.assistant-card-inout')?.textContent).toContain('"title": "Fern survey"')
    fireEvent.click(head(group, 'Read stored output'))
    expect(group.querySelector('.assistant-card-text')?.textContent).toContain('Full result stored at: outputs/call-out.txt')
    fireEvent.click(head(group, 'Map lookup'))
    const failed = group.querySelector('.assistant-tool.is-failed')!
    expect(failed.querySelector('.assistant-card-section.is-error')?.textContent).toContain('NOT_FOUND: No place named North bed.')
  })

  it('opens a tool call in Trajectory from its row and opens a file named by a row', () => {
    const { view, props } = mount()
    const first = turnSection(view.container, 'u1')
    fireEvent.click(within(first).getByRole('button', { name: 'Worked for 1m 12s' }))
    const group = [...first.querySelectorAll<HTMLElement>(':scope > .assistant-group')][1]
    fireEvent.click(head(group, 'Read files'))
    const read = group.querySelector<HTMLElement>('.assistant-tool')!
    fireEvent.click(within(read).getByRole('button', { name: 'Open in Trajectory' }))
    expect(props.onOpenStep).toHaveBeenCalledWith('run-1', 'call-read')
    fireEvent.click(within(read).getByRole('link', { name: 'north.md' }))
    expect(mock.api.workspace.openFile).toHaveBeenCalledWith('beds/north.md')
    expect(read.querySelector('.assistant-row-body')).toBeNull()
  })

  it('toggles rows from the keyboard and keeps the file link out of the toggle', () => {
    const { view } = mount()
    const first = turnSection(view.container, 'u1')
    const control = within(first).getByRole('button', { name: 'Worked for 1m 12s' })
    expect(control.tagName).toBe('BUTTON')
    fireEvent.click(control)
    const group = [...first.querySelectorAll<HTMLElement>(':scope > .assistant-group')][1]
    const groupHead = head(group, 'Read files')
    expect(groupHead).toHaveAttribute('tabindex', '0')
    fireEvent.keyDown(groupHead, { key: 'Enter' })
    expect(groupHead).toHaveAttribute('aria-expanded', 'true')
    const readHead = head(group, 'Read north.md')
    fireEvent.keyDown(readHead, { key: ' ' })
    expect(readHead).toHaveAttribute('aria-expanded', 'true')
    fireEvent.keyDown(within(readHead).getByRole('link', { name: 'north.md' }), { key: 'Enter' })
    expect(readHead).toHaveAttribute('aria-expanded', 'true')
    expect(mock.api.workspace.openFile).toHaveBeenCalledWith('beds/north.md')
    fireEvent.keyDown(groupHead, { key: ' ' })
    expect(groupHead).toHaveAttribute('aria-expanded', 'false')
  })

  it('shows the error card, the stopped tag, the compaction marker and the question cards', () => {
    const { view, props } = mount()
    const failed = turnSection(view.container, 'u2')
    const card = failed.querySelector<HTMLElement>('.assistant-error-card')!
    expect(card).toHaveAttribute('role', 'alert')
    expect(card.querySelector('strong')?.textContent).toBe('Step limit reached')
    expect(card.querySelector('.assistant-badge.is-error')?.textContent).toBe('TURN_STEP_LIMIT')
    expect(card.querySelector('p')?.textContent).toContain('40 model steps')
    expect(within(failed).getByRole('button', { name: 'Worked for 1m 0s' })).toHaveAttribute('aria-expanded', 'true')
    // Stopped: the partial text is an ordinary reply, Stopped is a quiet tag in its footer, nothing red.
    const stopped = turnSection(view.container, 'u3')
    expect(stopped.querySelector('.assistant-reply .markdown-body')?.textContent).toContain('The Unfurling')
    expect(stopped.querySelector('.assistant-turn-footer .assistant-stopped-tag')?.textContent).toBe('Stopped')
    expect(stopped.querySelector('[role="alert"], .assistant-error-card')).toBeNull()
    // Compaction between turns 3 and 4, its summary behind the chevron.
    const marker = view.container.querySelector<HTMLElement>('.assistant-compaction')!
    expect(marker.previousElementSibling).toBe(stopped)
    expect(marker.textContent).toBe('Context compacted · summarized 42 messages · trimmed 6 tool results · 18K → 6.1K tokens')
    fireEvent.click(head(marker, 'Context compacted'))
    expect(within(marker).getByText(/Survey every synthetic fern bed/)).toBeInTheDocument()
    // Questions: answered keeps only the choice, the open one answers on click.
    const answered = turnSection(view.container, 'u4').querySelector<HTMLElement>('.assistant-question')!
    expect(answered.classList.contains('is-answered')).toBe(true)
    expect(within(answered).getAllByRole('button').map(button => button.textContent)).toEqual(['✓SouthRecommended'])
    const open = turnSection(view.container, 'u6').querySelector<HTMLElement>('.assistant-question')!
    fireEvent.click(within(open).getByRole('button', { name: /Autumn/ }))
    expect(props.onAnswer).toHaveBeenCalledWith('q-again', 1)
  })

  it('shows a running turn without a control: shimmering live group title, retry row, tail row and plain streaming text', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
    try {
      vi.setSystemTime(galleryLive.retry.until - 3000)
      const messages = [...galleryMessages, ...galleryLive.messages]
      const list = buildTranscript({ messages, steps: [...gallerySteps, ...galleryLive.steps], busy: true, streamingText: '' })
      const { view } = mount({ items: list, messages, busy: true, retry: galleryLive.retry })
      const live = turnSection(view.container, 'u7')
      expect(within(live).queryByRole('button', { name: /Worked for/ })).toBeNull()
      const group = live.querySelector<HTMLElement>('.assistant-group')!
      expect(group.querySelector('.assistant-row-title')?.textContent).toBe('Running commands · npm run count -- east')
      expect(group.querySelector('.assistant-shimmer.is-active')).toBeTruthy()
      expect(live.querySelector('.assistant-retry-row')?.textContent).toBe('Retrying model request (1/2) · 3 s')
      expect(live.querySelector('.assistant-tail')?.textContent).toBe('Working for 9s···')
      expect(live.querySelector('.assistant-turn-footer')).toBeNull()
      act(() => { vi.advanceTimersByTime(2000) })
      expect(live.querySelector('.assistant-tail')?.textContent).toBe('Working for 11s···')
      expect(live.querySelector('.assistant-retry-row')?.textContent).toBe('Retrying model request (1/2) · 1 s')
    } finally { vi.useRealTimers() }
    const messages = [...galleryMessages, ...galleryLive.messages]
    const streaming = buildTranscript({ messages, steps: galleryLive.steps, busy: true, streamingText: '## East bed\n\n```grapher\ny = x' })
    cleanup()
    const { view } = mount({ items: streaming, messages, busy: true })
    const reply = [...turnSection(view.container, 'u7').querySelectorAll('.assistant-reply .assistant-streaming')].at(-1)
    expect(HOST_STREAMING_MARKDOWN).toBe(false)
    expect(reply?.textContent).toBe('## East bed\n\n```grapher\ny = x')
    expect(markdown.mock.calls.some(([props]) => props.value.startsWith('## East bed'))).toBe(false)
    expect(view.container.querySelector('.assistant-stream-caret')).toBeNull()
  })

  it('shows the plan card with its files and review buttons, and the quiet command notice', () => {
    const refine = vi.fn(), implement = vi.fn(), openPlanFile = vi.fn()
    const { view } = mount({ plan: galleryPlan, notice: 'Nothing older to compact yet.', onRefinePlan: refine, onImplementPlan: implement, onOpenPlanFile: openPlanFile })
    const plan = view.container.querySelector<HTMLElement>('.assistant-plan-review')!
    expect(plan).toHaveAttribute('aria-label', 'Review this plan')
    fireEvent.click(within(plan).getByRole('button', { name: 'tasks.md' }))
    expect(openPlanFile).toHaveBeenCalledWith(`${galleryPlan.directory}/tasks.md`, expect.anything())
    fireEvent.click(within(plan).getByRole('button', { name: 'Refine plan' }))
    fireEvent.click(within(plan).getByRole('button', { name: 'Yes, implement it' }))
    expect(refine).toHaveBeenCalledOnce(); expect(implement).toHaveBeenCalledOnce()
    const notice = screen.getByText('Nothing older to compact yet.')
    expect(notice.closest('.assistant-command-notice')).toHaveAttribute('role', 'status')
    expect(notice.closest('[role="alert"]')).toBeNull()
    cleanup()
    const busy = mount({ plan: galleryPlan, busy: true })
    expect(within(busy.view.container.querySelector<HTMLElement>('.assistant-plan-review')!).queryByRole('button', { name: 'Yes, implement it' })).toBeNull()
  })

  it('renders channel mirrors read-only: same Markdown, question buttons disabled', () => {
    const { view } = mount({ readOnly: true })
    const open = turnSection(view.container, 'u6').querySelector<HTMLElement>('.assistant-question')!
    expect(within(open).getAllByRole('button').every(button => (button as HTMLButtonElement).disabled)).toBe(true)
    expect(markdown).toHaveBeenCalledWith(expect.objectContaining({ value: REPLY_MARKDOWN }), expect.anything())
  })

  it('has no rating controls anywhere and no rating strings in any locale', () => {
    const call = vi.spyOn(mock.api.backend, 'call')
    const { view } = mount()
    expect(view.container.querySelector('.assistant-rate-btn, [aria-label="Good response"], [aria-label="Bad response"]')).toBeNull()
    for (const catalog of [en, de, fr, es, zh]) expect(Object.keys(catalog).filter(key => key.startsWith('assistant.rating.'))).toEqual([])
    expect(call.mock.calls.filter(([method]) => String(method).startsWith('ratings.'))).toEqual([])
  })

  it('keeps every new transcript string in all five locales with the same placeholders', () => {
    const keys = Object.keys(en).filter(key => /^assistant\.(tool|process|failure|compaction)\./.test(key) || ['assistant.run.retrying', 'assistant.run.thinkingFor', 'assistant.plan.approved', 'assistant.plan.changesRequested'].includes(key))
    expect(keys.length).toBeGreaterThan(100)
    for (const catalog of [de, fr, es, zh]) for (const key of keys) {
      const value = (catalog as Record<string, string>)[key]
      expect(value, key).toBeTruthy()
      expect(value.match(/\{\{\w+\}\}/g)?.sort() ?? []).toEqual((en as Record<string, string>)[key].match(/\{\{\w+\}\}/g)?.sort() ?? [])
    }
    expect((de as Record<string, string>)['assistant.tool.entries.many']).toBe('{{count}} Einträge')
  })
})

describe('host Markdown and live titles', () => {
  it('passes Markdown through unchanged and renders a still-streaming reply as plain text until the host streams', () => {
    const value = '**What it is:** [[ferns]] `code` $x$'
    render(<MessageMarkdown value={value} className="assistant-message-markdown" />)
    expect(markdown).toHaveBeenLastCalledWith({ value, context: {}, className: 'assistant-message-markdown' }, expect.anything())
    render(<MessageMarkdown value="half a fence ```py" live />)
    expect(markdown).toHaveBeenCalledTimes(1)
  })

  it('holds a live title at least 150 ms before showing the next one', () => {
    vi.useFakeTimers()
    try {
      function Title({ value }: { value: string }) { return <span>{useHeld(value)}</span> }
      const view = render(<Title value="Reading files" />)
      view.rerender(<Title value="Running commands" />)
      expect(view.container.textContent).toBe('Reading files')
      act(() => { vi.advanceTimersByTime(160) })
      expect(view.container.textContent).toBe('Running commands')
    } finally { vi.useRealTimers() }
  })
})

it('follows the gallery through the chat page: open in Trajectory selects the step and shows the Trajectory view', async () => {
  const { register } = await import('../src/index')
  const { getStore } = await import('../src/store')
  const config = (await import('../config.json')).default
  const { selectionStore } = await import('../src/trajectory/selection')
  const page = createMockValleyApi({ manifest: { id: 'assistant' } })
  page.chatThreads.set('gallery', { id: 'gallery', title: 'Fern survey', createdAt: 1, updatedAt: 1, messages: galleryMessages.slice(0, 22) })
  const original = page.api.backend.call
  const record = { id: 'gallery:run-1:3', conversationId: 'gallery', turnId: 'run-1', turnStartedAt: 1, position: 3, kind: 'tool', state: 'completed', text: 'read', callId: 'call-read', toolName: 'read' }
  page.api.backend.call = vi.fn(async (method: string, payload: unknown) => method === 'trajectory.read' ? { records: [record], total: 1 } : method === 'trajectory.stats' ? stats : method === 'session.compactions' ? galleryCompactions : method === 'activity.request' ? { events: gallerySteps, nextOffset: gallerySteps.length, done: true } : original(method, payload)) as typeof page.api.backend.call
  const dispose = register(page.api)
  try {
    const store = getStore(page.api)
    await store.whenReady
    await store.openChat('gallery')
    const Page = new Map(vi.mocked(page.api.registerView).mock.calls).get(config.uiSlots.main_workspace) as React.ComponentType<{ navigation: { setController(): void } }>
    const view = render(<Page navigation={{ setController: vi.fn() }} />)
    const control = await view.findByRole('button', { name: 'Worked for 1m 12s' })
    fireEvent.click(control)
    const group = [...view.container.querySelectorAll<HTMLElement>('.assistant-group')][1]
    fireEvent.click(head(group, 'Read files'))
    fireEvent.click(within(group.querySelector<HTMLElement>('.assistant-tool')!).getByRole('button', { name: 'Open in Trajectory' }))
    await waitFor(() => expect(selectionStore().get()).toMatchObject({ conversationId: 'gallery', recordId: 'gallery:run-1:3' }))
    await waitFor(() => expect(view.getByRole('tab', { name: 'Trajectory' })).toHaveAttribute('aria-selected', 'true'))
    expect(page.api.workspace.showProperties).toHaveBeenCalledWith(undefined, { segmentId: 'assistant.step' })
    expect(page.api.backend.call).toHaveBeenCalledWith('session.compactions', { conversationId: 'gallery' })
  } finally { cleanup(); await dispose?.() }
})
