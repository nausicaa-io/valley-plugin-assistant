// Adapted from deepseek-harness packages/compaction/compaction-tool-result-pruner/src/{index,config}.ts @ce7073d (MIT, Copyright (c) 2026 DeepSeek): an over-budget tool result keeps its head and tail around a fixed marker, counted in code points, with no model call; the trimmed copy is derived again from the full result whenever the request is built, so it is the same on every turn.
import { TRIM_HEAD_CHARS, TRIM_TAIL_CHARS, TRIM_THRESHOLD_CHARS } from './limits'

/** Fixed marker substituted for every removed middle span. */
export const TRIM_MARKER = '\n\n[... older tool result middle trimmed to save context ...]\n\n'

/** Unicode code points of `text` (a retained boundary never splits a surrogate pair). */
export const codePoints = (text: string): number => { let count = 0; for (const _point of text) count++; return count }

/** The trimmed copy of a tool result, or null when it is within the threshold. */
export function trimToolResult(text: string): string | null {
  const points = Array.from(text)
  if (points.length <= TRIM_THRESHOLD_CHARS) return null
  return points.slice(0, TRIM_HEAD_CHARS).join('') + TRIM_MARKER + points.slice(points.length - TRIM_TAIL_CHARS).join('')
}
