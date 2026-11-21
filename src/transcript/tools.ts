// Adapted from deepseek-harness packages/client/ui-chat/src/client/conversation-nodes/process-activity.ts @ce7073d (MIT, Copyright (c) 2026 DeepSeek): tool categories, ranked group titles and the bounded live detail.
import type { FC } from 'react'
import { uiText } from '../localization'
import { ClipboardList, Command, FileText, Lightbulb, Paperclip, Pencil, QuestionCircle, ReadBook, Search, Send, Terminal, Tool } from '../icons'

/** What a process row did, ranked by count in its group's title ("Read files, ran commands"). */
export type ProcessCategory = 'thinking' | 'read' | 'search' | 'edit' | 'write' | 'commands' | 'valley' | 'attachments' | 'skills' | 'questions' | 'plan' | 'channels' | 'tools'

/** How a tool row's details are drawn when it is opened. */
export type ToolRenderer = 'terminal' | 'read' | 'diff' | 'list' | 'valley' | 'text' | 'generic'

const CATEGORY: Record<string, ProcessCategory> = {
  read: 'read', list: 'read', output_read: 'read',
  glob: 'search', grep: 'search',
  edit: 'edit', write: 'write',
  project_command: 'commands',
  command_list: 'valley', command_describe: 'valley', command_execute: 'valley',
  attachment_list: 'attachments', attachment_read: 'attachments', attachment_view: 'attachments', attachment_import: 'attachments',
  skill: 'skills', ask_user: 'questions', present_plan: 'plan',
  channel_send: 'channels', channel_capabilities: 'channels', channel_inspect_sticker: 'channels'
}

const RENDERER: Record<string, ToolRenderer> = {
  project_command: 'terminal', read: 'read', output_read: 'text', attachment_read: 'text', skill: 'text',
  edit: 'diff', write: 'diff', list: 'list', glob: 'list', grep: 'list', attachment_list: 'list',
  command_list: 'valley', command_describe: 'valley', command_execute: 'valley'
}

export function toolCategory(name: string): ProcessCategory {
  return CATEGORY[name] ?? (/command|shell|terminal|exec/.test(name) ? 'commands' : 'tools')
}

export function toolRenderer(name: string): ToolRenderer {
  return RENDERER[name] ?? (toolCategory(name) === 'commands' ? 'terminal' : 'generic')
}

const ICONS: Record<ProcessCategory, FC<{ className?: string }>> = {
  thinking: Lightbulb, read: FileText, search: Search, edit: Pencil, write: Pencil, commands: Terminal, valley: Command,
  attachments: Paperclip, skills: ReadBook, questions: QuestionCircle, plan: ClipboardList, channels: Send, tools: Tool
}

export function categoryIcon(category: ProcessCategory): FC<{ className?: string }> {
  return ICONS[category]
}

/** A count in words: `<key>.one` for 1, else `<key>.many`, both with `{{count}}`. */
export function countText(key: string, count: number): string {
  return uiText(`${key}.${count === 1 ? 'one' : 'many'}`, { count })
}

const DETAIL_MAX = 160
const DETAIL_KEYS = ['file_path', 'path', 'pattern', 'command', 'filter', 'question', 'name', 'query', 'id', 'title', 'url', 'deliveryKey'] as const

/** One line of at most 160 characters, whitespace collapsed, ending in … when cut. */
export function oneLine(text: string, max = DETAIL_MAX): string {
  const value = text.replace(/\s+/g, ' ').trim()
  const characters = [...value]
  return characters.length <= max ? value : `${characters.slice(0, max - 1).join('').trimEnd()}…`
}

/** The argument a row names: the first of the usual detail keys that holds text, else nothing. */
export function toolDetail(name: string, args: Record<string, unknown> = {}): string {
  if (name === 'list' && typeof args.path !== 'string') return '.'
  // A search names what it looks for, not where.
  if ((name === 'grep' || name === 'glob') && typeof args.pattern === 'string' && args.pattern.trim()) return oneLine(args.pattern)
  for (const key of DETAIL_KEYS) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) return oneLine(value)
  }
  return ''
}

/** The file a row is about, when it names one (read, edit, write, attachment import). */
export function toolFile(name: string, args: Record<string, unknown> = {}): string {
  if (!['read', 'edit', 'write', 'attachment_import'].includes(name)) return ''
  const value = typeof args.file_path === 'string' ? args.file_path : typeof args.path === 'string' ? args.path : ''
  return value.trim()
}

/** The verb of a row: "Read", "Reading", "Ran command", … Unknown tools read their own name. */
export function toolTitle(name: string, running: boolean): string {
  const key = `assistant.tool.${name}.${running ? 'active' : 'done'}`
  const text = uiText(key)
  return text === key ? name.replace(/[_-]+/g, ' ').replace(/^./, first => first.toUpperCase()) : text
}

/** A tool result as the model got it: the executor's `{ success, value | error }` envelope, or plain text (a spilled preview). */
export interface ParsedResult { ok: boolean; value: unknown; text: string; error?: { code: string; message: string } }

export function parseToolResult(content: string | undefined): ParsedResult | undefined {
  if (content === undefined) return undefined
  try {
    const parsed = JSON.parse(content) as { success?: unknown; value?: unknown; error?: { code?: unknown; message?: unknown } }
    if (parsed && typeof parsed === 'object' && typeof parsed.success === 'boolean') {
      if (!parsed.success) {
        const code = typeof parsed.error?.code === 'string' ? parsed.error.code : 'FAILED'
        const message = typeof parsed.error?.message === 'string' ? parsed.error.message : ''
        return { ok: false, value: parsed.error, text: message, error: { code, message } }
      }
      return { ok: true, value: parsed.value, text: typeof parsed.value === 'string' ? parsed.value : JSON.stringify(parsed.value, null, 2) ?? '' }
    }
  } catch { /* A preview or other plain text. */ }
  return { ok: true, value: content, text: content }
}

/** The terminal's result: exit status, duration and the captured lines (`[stdout] …`, `[stderr] …`). */
export interface TerminalResult { exitCode?: number; durationMs?: number; cancelled?: boolean; error?: string; lines: Array<{ stream: 'stdout' | 'stderr'; text: string }> }

export function parseTerminal(result: ParsedResult | undefined, stepResult?: unknown): TerminalResult {
  const status = (stepResult && typeof stepResult === 'object' ? stepResult : {}) as { exitCode?: unknown; durationMs?: unknown; cancelled?: unknown; error?: unknown }
  const out: TerminalResult = { lines: [] }
  let text = result ? (typeof result.value === 'object' && result.value && typeof (result.value as { text?: unknown }).text === 'string' ? (result.value as { text: string }).text : result.text) : ''
  const first = text.split('\n', 1)[0]
  const head = first.replace(/^Error:\s*/, '')
  if (head.startsWith('{')) {
    try {
      const line = JSON.parse(head) as Record<string, unknown>
      // Only the process result's own line (exit code, duration, cancelled, error) is a status line; other JSON is output.
      if (line && typeof line === 'object' && ['exitCode', 'durationMs', 'cancelled', 'error'].some(key => key in line)) {
        Object.assign(status, { ...line, ...Object.fromEntries(Object.entries(status).filter(([, value]) => value !== undefined)) })
        text = text.slice(first.length + 1)
      }
    } catch { /* Not a status line. */ }
  }
  if (typeof status.exitCode === 'number') out.exitCode = status.exitCode
  if (typeof status.durationMs === 'number') out.durationMs = status.durationMs
  if (status.cancelled === true) out.cancelled = true
  if (typeof status.error === 'string') out.error = status.error
  let stream: 'stdout' | 'stderr' = 'stdout'
  for (const line of text.replace(/\n$/, '').split('\n')) {
    const marked = /^\[(stdout|stderr)\] ?(.*)$/.exec(line)
    if (marked) { stream = marked[1] as 'stdout' | 'stderr'; out.lines.push({ stream, text: marked[2] }) } else if (line || out.lines.length) out.lines.push({ stream, text: line })
  }
  if (result && !result.ok && !out.lines.length && result.error?.message) out.lines.push({ stream: 'stderr', text: result.error.message })
  return out
}

/** The numbered lines of a `read` result (`<content>` with `N: text`), without the footer. */
export function readLines(text: string): Array<{ number: number; text: string }> {
  const body = /<content>\n?([\s\S]*?)\n?<\/content>/.exec(text)?.[1] ?? text
  const lines: Array<{ number: number; text: string }> = []
  for (const line of body.split('\n')) {
    const numbered = /^(\d+): ?(.*)$/.exec(line)
    if (numbered) lines.push({ number: Number(numbered[1]), text: numbered[2] })
  }
  return lines
}

/** The total line count a `read` result's footer names, else the lines it holds. */
export function readTotal(text: string, shown: number): number {
  const match = /total (\d+) lines|of (\d+)\./.exec(text)
  return match ? Number(match[1] ?? match[2]) : shown
}

/** Lines of a list, glob, grep or attachment list result, with its count line. */
export function listLines(name: string, text: string): { count?: string; lines: string[] } {
  const body = /<entries>\n?([\s\S]*?)\n?<\/entries>/.exec(text)?.[1] ?? text
  const lines = body.split('\n').filter(line => line.trim() !== '')
  const footer = lines.length && /^\(.*\)$/.test(lines.at(-1)!) ? lines.pop()!.slice(1, -1) : undefined
  if (name === 'grep' && lines[0]?.startsWith('Found ')) return { count: lines.shift(), lines }
  return { count: footer, lines }
}

/** A short summary after the row's title: line counts, entries, files or matches; a failure names its code. */
export function toolSummary(name: string, result: ParsedResult | undefined): string {
  if (!result) return ''
  if (!result.ok) return result.error?.code ?? ''
  if (name === 'read') { const lines = readLines(result.text); return lines.length ? countText('assistant.tool.lines', readTotal(result.text, lines.length)) : '' }
  if (name === 'list') { const { lines } = listLines(name, result.text); return countText('assistant.tool.entries', lines.length) }
  if (name === 'glob') { const { lines } = listLines(name, result.text); return lines[0] === 'No files found' ? uiText('assistant.tool.noFiles') : countText('assistant.tool.files', lines.length) }
  if (name === 'grep') { const { count } = listLines(name, result.text); return count ? oneLine(count.replace(/^Found /, ''), 60) : uiText('assistant.tool.noMatches') }
  return ''
}
