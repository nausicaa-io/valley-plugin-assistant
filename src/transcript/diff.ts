// Adapted from deepseek-harness packages/client/ui-primitives/src/DiffBlock.tsx @ce7073d (MIT, Copyright (c) 2026 DeepSeek): local hunks with three context lines, a whole-fragment replacement past the search bound, and the +/- totals.

/** One rendered diff line. */
export interface DiffRow { kind: 'path' | 'add' | 'del' | 'context' | 'gap'; text: string }

/** Lines compared exactly; a longer change is shown as the whole old fragment removed and the new one added. */
export const DIFF_LINE_BOUND = 400
const CONTEXT = 3

const linesOf = (text: string): string[] => text === '' ? [] : text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')

/** The edit script between two texts as removed, added and shared lines, in order. */
export function lineEdits(before: string, after: string): Array<{ kind: 'add' | 'del' | 'context'; text: string }> {
  const a = linesOf(before), b = linesOf(after)
  if (a.length > DIFF_LINE_BOUND || b.length > DIFF_LINE_BOUND) return [...a.map(text => ({ kind: 'del' as const, text })), ...b.map(text => ({ kind: 'add' as const, text }))]
  const width = b.length + 1
  const lcs = new Uint16Array((a.length + 1) * width)
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) lcs[i * width + j] = a[i] === b[j] ? lcs[(i + 1) * width + j + 1] + 1 : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1])
  const out: Array<{ kind: 'add' | 'del' | 'context'; text: string }> = []
  let i = 0, j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push({ kind: 'context', text: a[i] }); i++; j++ } else if (lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) out.push({ kind: 'del', text: a[i++] })
    else out.push({ kind: 'add', text: b[j++] })
  }
  while (i < a.length) out.push({ kind: 'del', text: a[i++] })
  while (j < b.length) out.push({ kind: 'add', text: b[j++] })
  return out
}

/** Diff rows for one file: its path, then each changed region with up to three shared lines around it, `⋯` between regions. */
export function diffRows(path: string, before: string, after: string): DiffRow[] {
  const edits = lineEdits(before, after)
  const keep = edits.map((edit, index) => edit.kind !== 'context' || edits.slice(Math.max(0, index - CONTEXT), index + CONTEXT + 1).some(near => near.kind !== 'context'))
  const rows: DiffRow[] = [{ kind: 'path', text: path }]
  let skipped = false
  edits.forEach((edit, index) => {
    if (!keep[index]) { skipped = true; return }
    if (skipped && rows.length > 1) rows.push({ kind: 'gap', text: '⋯' })
    skipped = false
    rows.push(edit)
  })
  return rows
}

export function diffTotals(rows: readonly DiffRow[]): { added: number; removed: number } {
  let added = 0, removed = 0
  for (const row of rows) { if (row.kind === 'add') added++; else if (row.kind === 'del') removed++ }
  return { added, removed }
}

/** The change an `edit` or `write` call makes, from its own arguments: old and new text of an edit, the whole new file of a write. */
export function callDiff(name: string, args: Record<string, unknown> = {}): DiffRow[] | undefined {
  const path = typeof args.file_path === 'string' ? args.file_path : typeof args.path === 'string' ? args.path : ''
  if (name === 'edit' && typeof args.old_string === 'string' && typeof args.new_string === 'string') return diffRows(path, args.old_string, args.new_string)
  if (name === 'write' && typeof args.content === 'string') return diffRows(path, '', args.content)
  return undefined
}
