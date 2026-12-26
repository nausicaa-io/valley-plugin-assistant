// The transcript gallery: one recorded synthetic conversation holding every row type and state of the chat display
// (reasoning, each tool kind including a spilled result and a diff, an error, a stopped turn, a compaction, an answered
// and an open question, attachments, a long Markdown reply with a plugin fence and embeds) plus a live turn with a retry.
// The scripted scenario `Work/lanes/assistant-rethink/scripts/scenarios/s14-gallery.json` produces the same conversation
// in a real app through scripts/fake-provider.mjs. Synthetic biodiversity content only.
import type { AiMessage } from '../../src/types'
import type { ActivityStep } from '../../src/ToolActivity'
import type { CompactionMarker } from '../../src/transcript/model'

const ok = (value: unknown): string => JSON.stringify({ success: true, value })
const failed = (code: string, message: string): string => JSON.stringify({ success: false, error: { code, message, recoverable: true } })
const T0 = Date.UTC(2026, 10, 21, 9, 0, 0)
const at = (seconds: number): number => T0 + seconds * 1000

export const READ_OUTPUT = `<path>beds/north.md</path>\n<type>file</type>\n<content>\n${Array.from({ length: 12 }, (_, index) => `${index + 1}: ${index === 0 ? '# North bed' : `Row ${index}: ${index * 3} ferns, ${index % 4} moss patches`}`).join('\n')}\n\n(Showing lines 1-12 of 40. Use offset=13 to continue.)\n</content>`
export const GREP_OUTPUT = 'Found 5 matches in 2 files\n\nbeds/north.md\n  3: Row 2: 6 ferns\n  7: Row 6: 18 ferns\n\nbeds/south.md\n  2: Row 1: 3 ferns\n  4: Row 3: 9 ferns\n  9: Row 8: 24 ferns'
export const GLOB_OUTPUT = 'beds/north.md\nbeds/south.md\nbeds/east.md\nbeds/summary.md'
export const LIST_OUTPUT = '<path>beds</path>\n<type>directory</type>\n<entries>\narchive/\neast.md\nnorth.md\nsouth.md\n\n(4 entries)\n</entries>'
export const TERMINAL_OK = { text: `${JSON.stringify({ exitCode: 0, durationMs: 420 })}\n[stdout] ${Array.from({ length: 24 }, (_, index) => `bed-${index + 1}.md`).join('\n[stdout] ')}\n` }
export const TERMINAL_FAILED = `Error: ${JSON.stringify({ exitCode: 2, durationMs: 80 })}\n[stderr] grep: beds/west.md: No such file or directory\n`
export const SPILLED_PREVIEW = 'Plot 1 of the synthetic fern survey. Row 0: 4 ferns…\n\n[Output truncated. Full result stored at: outputs/call-out.txt (48213 bytes). Read more with output_read.]\n\n…Row 39: 17 ferns.'

export const REPLY_MARKDOWN = [
  '## Fern survey of the north bed',
  '',
  'The north bed holds **14 species**; the full list is in [[beds/north|North bed]] and the summary in [[summary]].',
  '',
  '> [!note] Shade',
  '> The two rows under the oaks get less than *three hours* of sun.',
  '',
  '| Row | Ferns | Moss |',
  '| --- | ---: | ---: |',
  '| 2 | 6 | 2 |',
  '| 6 | 18 | 2 |',
  '',
  'The density follows $d = n / A$ and grows like',
  '',
  '$$\\sum_{i=1}^{n} f_i = 84$$',
  '',
  '- [x] Counted every row',
  '- [ ] Photograph the east bed',
  '',
  '```grapher',
  'y = sin(x)',
  'y = x^2 / 4 - 2',
  '```',
  '',
  '```python',
  'ferns = [6, 18, 3, 9, 24]',
  'print(sum(ferns))',
  '```',
  '',
  '![[beds/north.md#Row 6]]',
  '',
  '![[media/fern.png]]',
  '',
  '![[docs/survey.pdf#page=2]]',
  '',
  'Tagged #survey. See the method note.[^1]',
  '',
  '[^1]: Counts follow the plot protocol.'
].join('\n')

export const galleryOpenQuestionId = 'q-again'

export const galleryMessages: AiMessage[] = [
  // Turn 1: attachments, reasoning, every tool kind, an intermediate reply and the long Markdown reply.
  { id: 'u1', role: 'user', content: 'Survey the fern beds and update the notes [gallery:1]', displayContent: 'Survey the fern beds and update the notes', ts: at(0),
    attachmentFiles: [
      { fileName: 'survey.docx', path: '.valley/plugins/data/nausicaa.assistant/chats/gallery/attachments/survey.docx', kind: 'file', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
      { fileName: 'fern.png', path: '.valley/plugins/data/nausicaa.assistant/chats/gallery/attachments/fern.png', kind: 'image', mime: 'image/png' }
    ] },
  { id: 'a1', role: 'assistant', content: "I'll look at the bed notes first.", ts: at(2), activityRunId: 'run-1',
    continuation: { provider: 'scripted', model: 'scripted-model', reasoningContent: 'The user wants the beds surveyed.\n\n**Plan:** read the north bed, then search every bed for fern counts.' },
    toolCalls: [
      { id: 'call-read', name: 'read', arguments: { file_path: 'beds/north.md' } },
      { id: 'call-grep', name: 'grep', arguments: { pattern: 'ferns', path: 'beds' } },
      { id: 'call-glob', name: 'glob', arguments: { pattern: 'beds/*.md' } },
      { id: 'call-list', name: 'list', arguments: { path: 'beds' } }
    ] },
  { id: 't-read', role: 'tool', toolCallId: 'call-read', name: 'read', content: ok(READ_OUTPUT), ts: at(3), activityRunId: 'run-1' },
  { id: 't-grep', role: 'tool', toolCallId: 'call-grep', name: 'grep', content: ok(GREP_OUTPUT), ts: at(4), activityRunId: 'run-1' },
  { id: 't-glob', role: 'tool', toolCallId: 'call-glob', name: 'glob', content: ok(GLOB_OUTPUT), ts: at(4), activityRunId: 'run-1' },
  { id: 't-list', role: 'tool', toolCallId: 'call-list', name: 'list', content: ok(LIST_OUTPUT), ts: at(5), activityRunId: 'run-1' },
  { id: 'a2', role: 'assistant', content: '', ts: at(6), activityRunId: 'run-1',
    toolCalls: [
      { id: 'call-ls', name: 'project_command', arguments: { command: 'ls beds | wc -l' } },
      { id: 'call-count', name: 'project_command', arguments: { command: 'grep -c ferns beds/west.md' } }
    ] },
  { id: 't-ls', role: 'tool', toolCallId: 'call-ls', name: 'project_command', content: ok(TERMINAL_OK), ts: at(7), activityRunId: 'run-1' },
  { id: 't-count', role: 'tool', toolCallId: 'call-count', name: 'project_command', content: ok({ text: TERMINAL_FAILED }), ts: at(8), activityRunId: 'run-1' },
  { id: 'a3', role: 'assistant', content: 'The north bed lists 14 fern species; updating the counts.', ts: at(9), activityRunId: 'run-1',
    toolCalls: [
      { id: 'call-edit', name: 'edit', arguments: { file_path: 'beds/north.md', old_string: '# North bed\nRow 1: 3 ferns\nRow 2: 6 ferns', new_string: '# North bed\nRow 1: 4 ferns\nRow 2: 6 ferns\nRow 3: 9 ferns' } },
      { id: 'call-write', name: 'write', arguments: { file_path: 'beds/summary.md', content: '# Summary\n\n14 species\n84 ferns' } }
    ] },
  { id: 't-edit', role: 'tool', toolCallId: 'call-edit', name: 'edit', content: ok('The file beds/north.md has been updated successfully.'), ts: at(10), activityRunId: 'run-1' },
  { id: 't-write', role: 'tool', toolCallId: 'call-write', name: 'write', content: ok('<path>beds/summary.md</path>\n<type>file</type>\n<content>\nCreated file\n</content>'), ts: at(10), activityRunId: 'run-1' },
  { id: 'a4', role: 'assistant', content: '', ts: at(11), activityRunId: 'run-1',
    toolCalls: [
      { id: 'call-cmdlist', name: 'command_list', arguments: { filter: 'calendar event' } },
      { id: 'call-cmdexec', name: 'command_execute', arguments: { command: 'calendar:event.create', input: { title: 'Fern survey', date: '2026-11-24' } } },
      { id: 'call-attach', name: 'attachment_read', arguments: { id: '7d8c3c0e-2a9f-4c55-9a51-8b3b0d6f1e21' } },
      { id: 'call-skill', name: 'skill', arguments: { name: 'realm-notes' } },
      { id: 'call-out', name: 'output_read', arguments: { callId: 'call-ls', offset: 0 } },
      { id: 'call-map', name: 'map_lookup', arguments: { place: 'North bed' } }
    ] },
  { id: 't-cmdlist', role: 'tool', toolCallId: 'call-cmdlist', name: 'command_list', content: ok({ commands: [{ id: 'calendar:event.create', effect: 'write' }], nextOffset: null }), ts: at(12), activityRunId: 'run-1' },
  { id: 't-cmdexec', role: 'tool', toolCallId: 'call-cmdexec', name: 'command_execute', content: ok({ id: 'event-3', title: 'Fern survey' }), ts: at(12), activityRunId: 'run-1' },
  { id: 't-attach', role: 'tool', toolCallId: 'call-attach', name: 'attachment_read', content: ok('# Survey protocol\n\nCount every frond cluster once.\nNote the shade per row.'), ts: at(13), activityRunId: 'run-1' },
  { id: 't-skill', role: 'tool', toolCallId: 'call-skill', name: 'skill', content: ok('<skill_content name="realm-notes">\nUse wikilinks by unique filename.\n</skill_content>'), ts: at(13), activityRunId: 'run-1' },
  { id: 't-out', role: 'tool', toolCallId: 'call-out', name: 'output_read', content: SPILLED_PREVIEW, ts: at(14), activityRunId: 'run-1', spill: { file: 'outputs/call-out.txt', bytes: 48213, chars: 48213 } },
  { id: 't-map', role: 'tool', toolCallId: 'call-map', name: 'map_lookup', content: failed('NOT_FOUND', 'No place named North bed.'), ts: at(14), activityRunId: 'run-1' },
  { id: 'a5', role: 'assistant', content: REPLY_MARKDOWN, ts: at(72), activityRunId: 'run-1' },

  // Turn 2: a failure ends the turn (error card with its code).
  { id: 'u2', role: 'user', content: 'Check the soil sensors [gallery:2]', ts: at(100) },
  { id: 'a6', role: 'assistant', content: 'Reading the sensor log.', ts: at(101), activityRunId: 'run-2', toolCalls: [{ id: 'call-sensor', name: 'project_command', arguments: { command: 'tail -n 20 sensors.log' } }] },
  { id: 't-sensor', role: 'tool', toolCallId: 'call-sensor', name: 'project_command', content: ok({ text: `${JSON.stringify({ exitCode: 0, durationMs: 30 })}\n[stdout] moisture 41%\n` }), ts: at(102), activityRunId: 'run-2' },
  { id: 'failure:run-2', role: 'assistant', content: 'This request failed and did not finish: The turn stopped after 40 model steps without a final answer. Send a message to continue.', failure: 'Error: The turn stopped after 40 model steps without a final answer. Send a message to continue.', failureCode: 'TURN_STEP_LIMIT', error: true, ts: at(160) },

  // Turn 3: stopped by the user; the partial text stays an ordinary reply.
  { id: 'u3', role: 'user', content: 'Write a long story about a fern [gallery:3]', ts: at(200), stopped: true },
  { id: 'a7', role: 'assistant', content: '# The Unfurling\n\nThe fern had been alive for a hundred and forty years', ts: at(212), stopped: true },

  // Turn 4: a question, answered by turn 5 with an option.
  { id: 'u4', role: 'user', content: 'Which bed should I start with? [gallery:4]', ts: at(400) },
  { id: 'a8', role: 'assistant', content: '', ts: at(401), activityRunId: 'run-4', toolCalls: [{ id: 'call-ask', name: 'ask_user', arguments: { question: 'Which bed first?', header: 'Beds', options: [{ label: 'North', description: 'Full sun' }, { label: 'South' }, { label: 'East' }], recommended: 1 } }] },
  { id: 'question:q-beds', role: 'assistant', content: 'Which bed first?', ts: at(402), question: { id: 'q-beds', header: 'Beds', options: [{ label: 'North', description: 'Full sun' }, { label: 'South' }, { label: 'East' }], recommended: 1, allowOther: true } },
  { id: 't-ask', role: 'tool', toolCallId: 'call-ask', name: 'ask_user', content: ok({ asked: true }), ts: at(402), activityRunId: 'run-4' },
  { id: 'u5', role: 'user', content: 'South', ts: at(420), answer: { questionId: 'q-beds', option: 1 } },
  { id: 'a9', role: 'assistant', content: 'Starting with the **south** bed.', ts: at(425), activityRunId: 'run-5' },

  // Turn 6: an open question.
  { id: 'u6', role: 'user', content: 'Ask me which season to record [gallery:6]', ts: at(500) },
  { id: 'a10', role: 'assistant', content: '', ts: at(501), activityRunId: 'run-6', toolCalls: [{ id: 'call-ask2', name: 'ask_user', arguments: { question: 'Which season?', options: [{ label: 'Spring' }, { label: 'Autumn' }] } }] },
  { id: `question:${galleryOpenQuestionId}`, role: 'assistant', content: 'Which season should I record?', ts: at(502), question: { id: galleryOpenQuestionId, header: 'Season', options: [{ label: 'Spring' }, { label: 'Autumn' }], recommended: 0, allowOther: true } }
]

const step = (runId: string, callId: string, name: string, startedAt: number, timestamp: number, extra: Partial<ActivityStep> = {}): ActivityStep =>
  ({ runId, callId, name, state: 'completed', startedAt, timestamp, arguments: {}, ...extra })

export const gallerySteps: ActivityStep[] = [
  step('run-1', 'run-1', 'turn', at(1), at(73)),
  step('run-1', 'call-ls', 'project_command', at(6), at(7), { arguments: { command: 'ls beds | wc -l' }, outputRef: 'out-ls', result: { exitCode: 0, durationMs: 420 } }),
  step('run-1', 'call-count', 'project_command', at(7), at(8), { state: 'failed', arguments: { command: 'grep -c ferns beds/west.md' }, outputRef: 'out-count', result: { exitCode: 2, durationMs: 80 } }),
  step('run-1', 'guard-1', 'Guard approval', at(7), at(7), { parentCallId: 'call-count', arguments: { action: 'process.start' } }),
  step('run-2', 'run-2', 'turn', at(100), at(160), { state: 'failed' }),
  step('run-4', 'run-4', 'turn', at(400), at(403))
]

export const galleryCompactions: CompactionMarker[] = [
  { id: 'cmp-1', reason: 'manual', startedAt: at(300), endedAt: at(305), outcome: 'completed', contextBefore: 18400, contextAfter: 6100, trimmed: 6, summarized: 42, summary: '## Primary Request and Intent\n- Survey every synthetic fern bed and keep the counts.\n\n## Current Work\n- Counting the north bed.' }
]

export const galleryPlan = { status: 'review' as const, directory: '.valley/plugins/data/nausicaa.assistant/chats/gallery/plans/r1', revision: 1 }

/** A running turn after the gallery: a group with a live command, streaming text and a retry waiting. */
export const galleryLive = {
  messages: [
    { id: 'u7', role: 'user', content: 'Count the east bed [gallery:7]', ts: at(600) },
    { id: 'a11', role: 'assistant', content: 'Counting the east bed.', ts: at(601), activityRunId: 'run-7', toolCalls: [{ id: 'call-east', name: 'project_command', arguments: { command: 'npm run count -- east' } }] }
  ] satisfies AiMessage[],
  steps: [step('run-7', 'run-7', 'turn', at(600), at(600), { state: 'running' }), step('run-7', 'call-east', 'project_command', at(602), at(603), { state: 'running', arguments: { command: 'npm run count -- east' }, outputRef: 'out-east' })] satisfies ActivityStep[],
  retry: { attempt: 1, max: 2, until: at(612), reason: 'PROVIDER_BUSY' }
}
