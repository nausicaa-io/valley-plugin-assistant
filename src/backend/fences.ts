import { z } from 'zod'
import { backendApi } from './runtime'
import { configurationPath } from './configuration/markdown'
import { hostFiles } from './persistence/files'
import type { ConfigurationApi } from './configuration/documents'

/**
 * What the model is told it can write (20 Nov): replies are a Markdown surface like a note's reading view, so the model
 * learns the code-block fences of the installed plugins, the embed forms and the realm's link conventions. The fences
 * come from `api.markdown.listCodeBlocks()` in the Assistant UI (the plugins' own registrations, nothing hard-coded
 * here); the backend keeps them in `cache/fences.json`, so Telegram and WhatsApp turns have them while no UI is open.
 */
export const FENCE_LIMITS = {
  /** Entries kept in the cache (every renderer the UI reported, on or off). */
  cachedEntries: 96,
  /** Fences listed in the prompt. */
  promptFences: 24,
  examplesPerFence: 2,
  /** An example longer than this is not shown (cutting it would teach broken syntax); a shorter one of the same fence is taken. */
  exampleChars: 700,
  /** The whole section, conventions included. */
  sectionChars: 9000
} as const

const example = z.object({ label: z.string().trim().max(200), code: z.string().max(20000), meta: z.string().max(500).optional() }).strict()
export const fenceEntry = z.object({
  language: z.string().trim().min(1).max(128).regex(/^[a-z0-9][a-z0-9_+-]*$/i),
  aliases: z.array(z.string().trim().min(1).max(128)).max(16).default([]),
  /** The owning plugin, or null for a renderer Valley itself provides (such as diagrams). */
  pluginId: z.string().max(256).nullable(),
  pluginName: z.string().max(200),
  /** The user's switch for this renderer, and whether its renderer is currently available. */
  enabled: z.boolean(),
  active: z.boolean(),
  examples: z.array(example).max(8).default([])
}).strict()
export type FenceEntry = z.infer<typeof fenceEntry>
export const fenceUpdate = z.object({ entries: z.array(fenceEntry).max(FENCE_LIMITS.cachedEntries) }).strict()

const CACHE_VERSION = 1
const cacheSchema = z.object({ version: z.literal(CACHE_VERSION), entries: z.array(z.unknown()) }).strict()
export const fenceCachePath = (root: string): string => configurationPath(root, 'cache/fences.json')

/** A canonical order and form, so the same plugins always give the same cache text and the same prompt. */
function canonical(entries: readonly FenceEntry[]): FenceEntry[] {
  const seen = new Set<string>()
  return [...entries].map(entry => ({ ...entry, language: entry.language.toLowerCase(), aliases: [...new Set(entry.aliases.map(alias => alias.toLowerCase()))].sort() }))
    .sort((a, b) => a.language.localeCompare(b.language) || String(a.pluginId).localeCompare(String(b.pluginId)))
    .filter(entry => !seen.has(entry.language) && Boolean(seen.add(entry.language)))
}

/**
 * Reads the cache. A missing, unreadable or older-format file is no cache (the section then lists only Valley's own
 * forms); a single malformed entry is skipped, never the whole list.
 */
export async function readFences(root: string, api: ConfigurationApi = backendApi()): Promise<FenceEntry[] | null> {
  const text = await hostFiles(api).read(fenceCachePath(root)).catch(() => null)
  if (!text) return null
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return null }
  const cache = cacheSchema.safeParse(parsed)
  if (!cache.success) return null
  return canonical(cache.data.entries.flatMap(entry => { const value = fenceEntry.safeParse(entry); return value.success ? [value.data] : [] }))
}

/** A plugin as `api.plugins.list()` reports it: what names a fence's owner and tells whether it is still installed and on. */
export interface InstalledPlugin { id: string; name: string; enabled: boolean }

/**
 * Stores what the UI reported, with each owner's name from the installed plugins; writes only when it differs, so an
 * unchanged plugin set changes no file and no prompt.
 */
export async function updateFences(root: string, input: unknown, api: ConfigurationApi = backendApi(), plugins?: readonly InstalledPlugin[] | null): Promise<{ changed: boolean }> {
  const names = new Map((plugins ?? []).map(plugin => [plugin.id, plugin.name]))
  const entries = canonical(fenceUpdate.parse(input).entries.map(entry => entry.pluginId ? { ...entry, pluginName: (names.get(entry.pluginId) || entry.pluginName || entry.pluginId).slice(0, 200) } : entry))
  const text = `${JSON.stringify({ version: CACHE_VERSION, entries }, null, 2)}\n`
  const files = hostFiles(api), file = fenceCachePath(root)
  if (await files.read(file).catch(() => null) === text) return { changed: false }
  await files.write(file, text)
  return { changed: true }
}

const fenceBlock = (language: string, code: string, meta?: string) => {
  const ticks = '`'.repeat(Math.max(3, ...[...code.matchAll(/`{3,}/g)].map(match => match[0].length + 1)))
  return `${ticks}${language}${meta ? ` ${meta}` : ''}\n${code.replace(/\n$/, '')}\n${ticks}`
}

const FENCES_HEAD = '### Code blocks of the installed plugins\n\nWrite a fence with the block\'s language to draw it. Follow the examples\' syntax; if you are unsure of an option, use the owning plugin\'s commands (command_list) or keep to what the example shows.'

const CONVENTIONS = [
  '### Links and embeds',
  '- Link a note with a wikilink: `[[Note name]]` when that file name is unique in the realm, otherwise the full realm-relative path without `.md`: `[[folder/Note name]]`. Never guess a target; search when unsure.',
  '- Display text with an alias `[[Note name|text]]`; a heading `[[Note name#Heading]]`; a block `[[Note name#^block-id]]`.',
  '- Embed a note or a part of it: `![[Note name]]`, `![[Note name#Heading]]`.',
  '- Embed a file by its name or realm-relative path: images `![[photo.png]]` (width `![[photo.png|400]]`), a PDF `![[report.pdf]]` or one page `![[report.pdf#page=3]]`, audio `![[recording.m4a]]`, video `![[clip.mp4]]`. Embed only files that exist.',
  '- Markdown links `[text](https://…)` for the web.',
  '### Formatting',
  '- Headings, lists, task lists `- [ ]`, tables, block quotes, callouts `> [!note] Title`, footnotes `[^1]`, highlights `==text==`, `#tags`, inline and fenced code.',
  '- Math with KaTeX: `$…$` or `\\(…\\)` inline, `$$…$$` or `\\[…\\]` for a block.'
].join('\n')

/**
 * The prompt section. Only fences whose plugin is on and whose renderer is available are offered (and, when the installed
 * plugins are known, whose plugin is still installed and enabled), each with at most two
 * of its own examples; the same entries always give the same text, so the section stays in the cached prefix.
 */
export function writingSection(entries: readonly FenceEntry[] | null, options: { channel?: 'telegram' | 'whatsapp'; plugins?: readonly InstalledPlugin[] | null } = {}): string {
  const head = '## What you can write\n\nYour replies are shown as Markdown in Valley, like a note in reading view: links open notes, embeds show the file, and the code blocks below render as live blocks of the plugin that owns them.'
  const channel = options.channel ? `\n\nThis conversation is a ${options.channel === 'telegram' ? 'Telegram' : 'WhatsApp'} chat: there a code block arrives as plain code and an embed as its file name; both render when the chat is opened in Valley. Use them only when they help in Valley too.` : ''
  // A cache older than the plugin set: a fence whose plugin is no longer installed, or is switched off, is not offered.
  const installed = options.plugins ? new Map(options.plugins.map(plugin => [plugin.id, plugin])) : null
  const offered = canonical(entries ?? []).filter(entry => entry.enabled && entry.active && (!entry.pluginId || !installed || installed.get(entry.pluginId)?.enabled === true)).slice(0, FENCE_LIMITS.promptFences)
  // Exactly what is left for the fence entries once the fixed parts and their separators are counted.
  const room = FENCE_LIMITS.sectionChars - head.length - channel.length - 2 - FENCES_HEAD.length - 2 - 2 - CONVENTIONS.length
  const parts: string[] = []
  let used = 0
  for (const entry of offered) {
    const names = [entry.language, ...entry.aliases.filter(alias => alias !== entry.language)].map(name => `\`${name}\``).join(', ')
    const shown = entry.examples.filter(value => value.code.trim() && value.code.length <= FENCE_LIMITS.exampleChars).slice(0, FENCE_LIMITS.examplesPerFence)
    const examples = shown.map(value => `${value.label ? `${value.label}:\n` : ''}${fenceBlock(entry.language, value.code, value.meta)}`)
    let text = `- ${names} (${entry.pluginName || entry.pluginId || 'Valley'})${examples.length ? `\n\n${examples.join('\n\n')}` : ''}`
    const gap = parts.length ? 2 : 0
    if (used + gap + text.length > room) text = `- ${names} (${entry.pluginName || entry.pluginId || 'Valley'})`
    if (used + gap + text.length > room) break
    parts.push(text); used += gap + text.length
  }
  const fences = parts.length
    ? `${FENCES_HEAD}\n\n${parts.join('\n\n')}`
    : '### Code blocks\n\nNo plugin code blocks are known for this realm yet; ordinary fenced code with a language is highlighted.'
  return `${head}${channel}\n\n${fences}\n\n${CONVENTIONS}`
}

/** The installed plugins as the host reports them, or null when the host cannot say (then no fence is dropped as stale). */
export async function installedPlugins(api: { plugins?: { list(): Promise<Array<{ id: string; name: string; enabled: boolean }>> } }): Promise<InstalledPlugin[] | null> {
  if (typeof api.plugins?.list !== 'function') return null
  try { return (await api.plugins.list()).map(plugin => ({ id: plugin.id, name: plugin.name, enabled: plugin.enabled })) } catch { return null }
}
