// Every number that decides what the model still sees of a long conversation. Spill and trim sizes follow the DeepSeek
// Harness defaults (spill-policy, compaction-tool-result-pruner, compaction-basic @ce7073d), adapted to bytes where the
// chat folder stores text.

/** A tool result larger than this many UTF-8 bytes is written to `chats/<id>/outputs/` and the model sees a preview. */
export const SPILL_INLINE_BYTES = 16 * 1024
/** Bytes of a spilled result's beginning and end that stay in the preview. */
export const SPILL_HEAD_BYTES = 4 * 1024
export const SPILL_TAIL_BYTES = 2 * 1024
/** At most this many bytes of a spilled result per `output_read` call. */
export const OUTPUT_READ_BYTES = 16 * 1024

/** Under pressure, an older tool result longer than this many characters keeps only its beginning and end. */
export const TRIM_THRESHOLD_CHARS = 8192
export const TRIM_HEAD_CHARS = 4096
export const TRIM_TAIL_CHARS = 1024
/** Tool results of the newest user turns are never trimmed. */
export const TRIM_KEEP_RECENT_TURNS = 2

/** Share of the model's window kept free for the answer; the rest is what the request may use. */
export const OUTPUT_RESERVE_RATIO = 0.2
/** Compaction starts when the metered context reaches this share of the window (capped by the window minus the reserve). */
export const COMPACTION_THRESHOLD_RATIO = 0.8
/** Share of the request budget (window minus reserve) kept verbatim at the end of the history. */
export const COMPACTION_RETAIN_RATIO = 0.16
/**
 * The window a conversation is compacted for when the model's record names none: below every cloud model Valley offers, so
 * a long chat is summarised before a provider refuses it. It is never shown as the model's size.
 */
export const ASSUMED_WINDOW = 64_000
/** A manual compaction with an unknown window keeps this many of the newest user turns verbatim. */
export const COMPACTION_RETAIN_TURNS = 2
/** The summary request may answer with at most this many tokens, and at most this share of the window. */
export const SUMMARY_MAX_TOKENS = 8192
export const SUMMARY_WINDOW_SHARE = 0.1

/** The token heuristic: UTF-8 bytes per token of JSON text, and the tokens counted for one image or file attachment. */
export const BYTES_PER_TOKEN = 3
export const ATTACHMENT_TOKENS = 4096

/** Tokens above which compaction starts, for a model window of `window` tokens. */
export function compactionThreshold(window: number): number {
  return Math.floor(Math.min(window * COMPACTION_THRESHOLD_RATIO, window - Math.ceil(window * OUTPUT_RESERVE_RATIO)))
}
/** Tokens kept verbatim at the end of the history when a window of `window` tokens is compacted. */
export function retainedTokens(window: number): number {
  return Math.floor((window - Math.ceil(window * OUTPUT_RESERVE_RATIO)) * COMPACTION_RETAIN_RATIO)
}
/** The answer budget of a summary request for a window of `window` tokens (unknown: the plain cap). */
export function summaryMaxTokens(window: number | null): number {
  return window ? Math.max(256, Math.min(SUMMARY_MAX_TOKENS, Math.floor(window * SUMMARY_WINDOW_SHARE))) : SUMMARY_MAX_TOKENS
}
