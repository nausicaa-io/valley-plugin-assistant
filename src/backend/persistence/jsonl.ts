import type { StoreFiles } from './files'

/** What one read of an append-only JSON Lines file found after `offset`. */
export interface JsonlRead<T> {
  records: T[]
  /** Byte offset after the last complete line. */
  end: number
  /** Lines that did not parse: a write cut short by a crash. They are skipped and reported, never fatal. */
  torn: number
  /** The file ends without a newline (its last write was cut short); the next append starts on a new line. */
  unterminated: boolean
}

/**
 * Reads the lines appended after `offset`. Every line is one JSON value; a line that does not parse is counted in `torn`
 * and skipped. Every write the stores make ends with a newline, so a last line without one was cut short: it is kept only
 * when it still parses, and the next append starts after a newline.
 */
export async function readJsonl<T>(files: StoreFiles, file: string, offset = 0): Promise<JsonlRead<T>> {
  const read = await files.readFrom(file, offset)
  if (!read || !read.text) return { records: [], end: read?.end ?? offset, torn: 0, unterminated: false }
  const records: T[] = []
  let torn = 0
  const lines = read.text.split('\n'), unterminated = !read.text.endsWith('\n')
  if (!unterminated) lines.pop()
  for (const line of lines) {
    if (!line.trim()) continue
    try { records.push(JSON.parse(line) as T) } catch { torn++ }
  }
  return { records, end: read.end, torn, unterminated }
}

export const jsonLines = (records: readonly unknown[]): string => records.map(record => JSON.stringify(record)).join('\n') + '\n'
