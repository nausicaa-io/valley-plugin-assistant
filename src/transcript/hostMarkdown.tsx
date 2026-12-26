import type { MarkdownViewProps } from '@valley/plugin-sdk'
import { api, React } from '../runtime'

/**
 * Set to true once the host's `MarkdownView` takes `streaming` (brief C-R1: an unclosed fence shows as code, unchanged blocks
 * keep their DOM). Until then a reply that is still being written shows as plain text, as it always did, and becomes the
 * Markdown surface when it settles. This is the one switch: the streaming reply is already mounted through `MessageMarkdown`.
 */
export const HOST_STREAMING_MARKDOWN = false

/** One object for every message, so a re-render of the chat hands the host an unchanged context. */
const EMPTY_CONTEXT = Object.freeze({})

/**
 * Every message the chat shows (user messages, replies, reasoning, the compaction summary) reaches the screen here: the text
 * goes to the SDK `MarkdownView` exactly as it was written, never pre-processed, read-only (no `onChange`), so a reply renders
 * everything a note's reading view does (wikilinks, embeds, plugin fences, KaTeX, callouts, footnotes).
 */
export function MessageMarkdown({ value, className, live = false }: { value: string; className?: string; live?: boolean }): React.ReactElement {
  if (live && !HOST_STREAMING_MARKDOWN) return <div className="assistant-bubble assistant-streaming">{value}</div>
  const props = { value, context: EMPTY_CONTEXT,...(className ? { className } : {}), ...(HOST_STREAMING_MARKDOWN ? { streaming: live } : {}) } as MarkdownViewProps
  return <api.ui.MarkdownView {...props} />
}
