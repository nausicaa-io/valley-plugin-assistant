// Adapted from deepseek-harness packages/client/ui-primitives/src/{head-tail-cap.ts,TerminalBlock.tsx,ReadBlock.tsx,DiffBlock.tsx,SearchBlock.tsx} @ce7073d (MIT, Copyright (c) 2026 DeepSeek): head/tail capped cards with a "N more lines" toggle, terminal exit badge, numbered read lines and +/- diff rows.
import { api, React } from '../runtime'
import type { ReactElement, ReactNode } from 'react'
import { uiText } from '../localization'
import type { DiffRow } from './diff'
import { countText } from './tools'

/** Head and tail of a capped list: `ceil(max / 2)` rows from the start, the rest from the end, unless expanded. */
export function headTailCap(total: number, maxLines: number, expanded: boolean): { hidden: number; capped: boolean; headLines: number; tailLines: number } {
  const hidden = total - maxLines
  const headLines = Math.ceil(maxLines / 2)
  return { hidden, capped: hidden > 0 && !expanded, headLines, tailLines: maxLines - headLines }
}

/** At most this many lines of an expanded card; the rest stays in Trajectory. */
export const EXPANDED_LINE_LIMIT = 400

/** Rows of a card, capped to head and tail with a toggle between them; never an inner scroll area (no scroll events reach the sandbox). */
export function CappedRows<T>({ rows, max, head = false, render, label }: { rows: readonly T[]; max: number; head?: boolean; render(row: T, index: number): ReactNode; label?: string }): ReactElement {
  const [expanded, setExpanded] = React.useState(false)
  const cap = headTailCap(rows.length, max, expanded)
  const limited = expanded ? rows.slice(0, EXPANDED_LINE_LIMIT) : rows
  const toggle = cap.hidden > 0 ? <button type="button" className="assistant-card-more" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>{expanded ? uiText('assistant.tool.showLess') : countText('assistant.tool.moreLines', cap.hidden)}</button> : null
  if (!cap.capped) return <div className="assistant-card-rows" aria-label={label}>{limited.map((row, index) => render(row, index))}{rows.length > EXPANDED_LINE_LIMIT && <div className="assistant-card-note">{countText('assistant.tool.truncated', rows.length - EXPANDED_LINE_LIMIT)}</div>}{toggle}</div>
  // Head-only lists (read, search results) show their first lines; logs and diffs keep the start and the end.
  if (head) return <div className="assistant-card-rows" aria-label={label}>{rows.slice(0, max).map((row, index) => render(row, index))}{toggle}</div>
  return <div className="assistant-card-rows" aria-label={label}>
    {rows.slice(0, cap.headLines).map((row, index) => render(row, index))}
    {toggle}
    {rows.slice(rows.length - cap.tailLines).map((row, index) => render(row, rows.length - cap.tailLines + index))}
  </div>
}

/** The terminal card: the command, its output (stderr tinted), then the exit badge and duration. */
export function TerminalCard({ command, lines, exitCode, durationMs, cancelled, running, footer }: { command: string; lines: ReadonlyArray<{ stream: 'stdout' | 'stderr'; text: string }>; exitCode?: number; durationMs?: number; cancelled?: boolean; running: boolean; footer?: ReactNode }): ReactElement {
  return <div className="assistant-card assistant-card-terminal">
    <div className="assistant-card-head"><span className="assistant-card-prompt" aria-hidden="true">$</span><code className="assistant-card-command">{command}</code></div>
    {lines.length > 0 && <CappedRows rows={lines} max={16} label={uiText('assistant.tool.output')} render={(line, index) => <div key={index} className={`assistant-card-line${line.stream === 'stderr' ? ' is-stderr' : ''}`}>{line.text || ' '}</div>} />}
    {!lines.length && !running && <div className="assistant-card-note">{uiText('assistant.tool.noOutput')}</div>}
    {(exitCode !== undefined || cancelled || durationMs !== undefined || footer) && <div className="assistant-card-foot">
      {cancelled ? <span className="assistant-badge is-warn">{uiText('assistant.tool.cancelled')}</span> : exitCode !== undefined && <span className={`assistant-badge${exitCode === 0 ? '' : ' is-error'}`}>{uiText('assistant.tool.exit', { code: exitCode })}</span>}
      {durationMs !== undefined && <span className="assistant-card-meta">{uiText('assistant.tool.duration', { seconds: (durationMs / 1000).toFixed(durationMs < 10000 ? 1 : 0) })}</span>}
      {footer}
    </div>}
  </div>
}

/** First lines of a file the model read, with their line numbers. */
export function ReadCard({ lines, total }: { lines: ReadonlyArray<{ number: number; text: string }>; total: number }): ReactElement {
  return <div className="assistant-card assistant-card-read">
    <CappedRows rows={lines} max={8} head label={uiText('assistant.tool.output')} render={line => <div key={line.number} className="assistant-card-line has-gutter"><span className="assistant-card-gutter" aria-hidden="true">{line.number}</span><span>{line.text || ' '}</span></div>} />
    {total > lines.length && <div className="assistant-card-note">{countText('assistant.tool.readMore', total - lines.length)}</div>}
  </div>
}

/** An edit or write as a diff: the file, then removed and added lines with three shared lines of context. */
export function DiffCard({ rows }: { rows: readonly DiffRow[] }): ReactElement {
  const [path, ...body] = rows
  return <div className="assistant-card assistant-card-diff">
    {path?.text && <div className="assistant-card-head"><code className="assistant-card-command">{path.text}</code></div>}
    <CappedRows rows={body} max={9} label={uiText('assistant.tool.changes')} render={(row, index) => <div key={index} className={`assistant-card-line is-${row.kind}`}><span className="assistant-card-gutter" aria-hidden="true">{row.kind === 'add' ? '+' : row.kind === 'del' ? '−' : ''}</span><span>{row.text || ' '}</span></div>} />
  </div>
}

/** Results of a list, glob or grep call: the count line, then the first entries. */
export function ListCard({ count, lines }: { count?: string; lines: readonly string[] }): ReactElement {
  return <div className="assistant-card assistant-card-list">
    {count && <div className="assistant-card-head"><span className="assistant-card-meta">{count}</span></div>}
    {lines.length > 0 && <CappedRows rows={lines} max={8} head label={uiText('assistant.tool.output')} render={(line, index) => <div key={index} className="assistant-card-line">{line}</div>} />}
  </div>
}

/** Plain text output (a document page, a skill's instructions, a stored output), first lines. */
export function TextCard({ text }: { text: string }): ReactElement {
  const lines = React.useMemo(() => text.replace(/\n+$/, '').split('\n'), [text])
  return <div className="assistant-card assistant-card-text"><CappedRows rows={lines} max={8} head label={uiText('assistant.tool.output')} render={(line, index) => <div key={index} className="assistant-card-line">{line || ' '}</div>} /></div>
}

/** The fallback card: what went in and what came out, each with its gutter label. */
export function InOutCard({ input, output, failed }: { input?: string; output?: string; failed?: boolean }): ReactElement {
  const section = (label: string, text: string, error = false) => {
    const lines = text.replace(/\n+$/, '').split('\n')
    return <div className={`assistant-card-section${error ? ' is-error' : ''}`}>
      <span className="assistant-card-label">{label}</span>
      <div className="assistant-card-section-body"><CappedRows rows={lines} max={8} head render={(line, index) => <div key={index} className="assistant-card-line">{line || ' '}</div>} /></div>
    </div>
  }
  return <div className="assistant-card assistant-card-inout">
    {input !== undefined && input !== '' && input !== '{}' && section(uiText('assistant.tool.in'), input)}
    {output !== undefined && output !== '' && section(uiText('assistant.tool.out'), output, failed)}
  </div>
}

/** Output a running command writes, read from the backend in chunks as it grows (and on request past the first window). */
export function useActivityOutput(chatId: string, reference: string | undefined, revision: number): { text: string; done: boolean; pending: boolean; error: string; more(): void } {
  const [state, setState] = React.useState({ text: '', offset: 0, done: false, pending: false, error: '' })
  const decoder = React.useRef(new TextDecoder())
  const active = React.useRef(true)
  const seen = React.useRef(-1)
  React.useEffect(() => { active.current = true; return () => { active.current = false } }, [])
  React.useEffect(() => { decoder.current = new TextDecoder(); seen.current = -1; setState({ text: '', offset: 0, done: false, pending: false, error: '' }) }, [chatId, reference])
  const load = React.useCallback((offset: number) => {
    if (!reference) return
    setState(value => ({ ...value, pending: true }))
    void api.backend.call<{ base64: string; done: boolean; nextOffset: number }>('activity.request', { method: 'readOutput', payload: { chatId, outputRef: reference, offset } }).then(result => {
      if (!active.current) return
      const bytes = Uint8Array.from(atob(result.base64), char => char.charCodeAt(0))
      setState(value => ({ text: value.text + decoder.current.decode(bytes, { stream: !result.done }), offset: result.nextOffset, done: result.done, pending: false, error: '' }))
    }).catch(error => { if (active.current) setState(value => ({ ...value, pending: false, error: String(error) })) })
  }, [chatId, reference])
  React.useEffect(() => {
    if (!reference || state.pending || seen.current === revision || !(state.done || state.offset === 0)) return
    seen.current = revision
    load(state.done ? state.offset : 0)
  }, [reference, revision, state.pending, state.done, state.offset, load])
  return { text: state.text, done: state.done, pending: state.pending, error: state.error, more: () => load(state.offset) }
}
