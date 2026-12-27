// Adapted from deepseek-harness packages/interaction/commands/src/index.ts @ce7073d (MIT, Copyright (c) 2026 DeepSeek): one registry of named commands with a description and an input hint, a strict `/name` parser (the name ends at whitespace or the end), and handlers that change state without sending the command to the model.
import type { CustomCommand, ReasoningEffort } from '../types'

/** Where a command can be typed: the app's composer, a Telegram chat or a WhatsApp chat. */
export type CommandSurface = 'app' | 'telegram' | 'whatsapp'
export type Translate = (key: string, params?: Record<string, string | number>) => string


/**
 * The built-in commands (20 Nov). A command changes real, persisted state and never becomes a model message; only a prompt
 * command (`/plan <goal>`, a skill, a custom command) sends text to the model. `busy: 'refused'` commands are refused while
 * the conversation runs a turn (in the app; a channel queues every command behind the running turn, except `/stop`).
 */
export const BUILTIN_COMMANDS = [
  { name: 'plan', argument: true, surfaces: ['app', 'telegram', 'whatsapp'], busy: 'refused' },
  { name: 'new', argument: false, surfaces: ['app'], busy: 'allowed' },
  { name: 'clear', argument: false, surfaces: ['app', 'telegram', 'whatsapp'], busy: 'allowed' },
  { name: 'compact', argument: true, surfaces: ['app', 'telegram', 'whatsapp'], busy: 'allowed' },
  { name: 'model', argument: true, surfaces: ['app', 'telegram', 'whatsapp'], busy: 'refused' },
  { name: 'effort', argument: true, surfaces: ['app', 'telegram', 'whatsapp'], busy: 'refused' },
  { name: 'rename', argument: true, surfaces: ['app', 'telegram', 'whatsapp'], busy: 'allowed' },
  { name: 'usage', argument: false, surfaces: ['app', 'telegram', 'whatsapp'], busy: 'allowed' },
  { name: 'stop', argument: false, surfaces: ['app', 'telegram', 'whatsapp'], busy: 'allowed' },
  { name: 'copy', argument: false, surfaces: ['app'], busy: 'allowed' },
  { name: 'export', argument: false, surfaces: ['app'], busy: 'allowed' },
  { name: 'skills', argument: false, surfaces: ['app', 'telegram', 'whatsapp'], busy: 'allowed' },
  { name: 'help', argument: false, surfaces: ['app', 'telegram', 'whatsapp'], busy: 'allowed' },
  { name: 'start', argument: false, surfaces: ['telegram', 'whatsapp'], busy: 'allowed' },
] as const satisfies ReadonlyArray<{ name: string; argument: boolean; surfaces: readonly CommandSurface[]; busy: 'allowed' | 'refused' }>

export type BuiltinCommand = (typeof BUILTIN_COMMANDS)[number]
export type BuiltinName = BuiltinCommand['name']
/** The commands of one surface; a handler table typed with it must handle every one of them. */
export type SurfaceCommandName<S extends CommandSurface> = { [C in BuiltinCommand as S extends C['surfaces'][number] ? C['name'] : never]: true } extends infer M ? keyof M & BuiltinName : never

/** A skill as the menu and the channels list it (the body is loaded only when it runs). */
export interface SkillEntry { name: string; description: string; argument?: string; source: 'bundled' | 'user' }

export const builtinDescription = (name: BuiltinName, text: Translate): string => text(`assistant.command.slash.${name}.description`)
export const builtinArgument = (name: BuiltinName, text: Translate): string | undefined => BUILTIN_COMMANDS.find(command => command.name === name)?.argument ? text(`assistant.command.slash.${name}.argument`) : undefined
export const builtinOn = (name: BuiltinName, surface: CommandSurface): boolean => BUILTIN_COMMANDS.some(command => command.name === name && (command.surfaces as readonly CommandSurface[]).includes(surface))

/** A command name as matched: case-insensitive, and `_` equals `-` (Telegram command names cannot hold a hyphen). */
export const commandKey = (name: string): string => name.trim().toLowerCase().replace(/^\/+/, '').replace(/_/g, '-')
/** The name a Telegram menu can carry: 1 to 32 of a-z, 0-9 and `_`. */
export const telegramName = (name: string): string | null => { const value = commandKey(name).replace(/-/g, '_'); return /^[a-z0-9_]{1,32}$/.test(value) ? value : null }

export interface ParsedCommand { name: string; arg: string }
/**
 * `/name rest`: the name starts the text and ends at whitespace or the end, so `/Users/notes.md` or `/etc/hosts` is an
 * ordinary message, never a command. The argument is the rest, trimmed. In a Telegram group a command chosen from the menu
 * names its bot (`/stop@field_bot`); the name of the bot is not part of the command.
 */
export function parseCommand(text: string): ParsedCommand | null {
  const match = /^\/([a-z][a-z0-9_-]*)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text.trim())
  return match ? { name: commandKey(match[1]), arg: (match[2] ?? '').trim() } : null
}

export type ResolvedCommand =
  | { kind: 'builtin'; command: BuiltinCommand; arg: string }
  | { kind: 'skill'; skill: SkillEntry; arg: string }
  | { kind: 'custom'; command: CustomCommand; arg: string }
  | { kind: 'unavailable'; command: BuiltinCommand; arg: string }
  | { kind: 'unknown'; name: string; arg: string }

/** Custom commands from the narrowest scope that defines the name: the chat, then the connection, then the user's notes. */
export function resolveCustomCommand(name: string, scopes: { chat?: CustomCommand[]; channel?: CustomCommand[]; overall?: CustomCommand[] }): CustomCommand | null {
  const key = commandKey(name), find = (list?: CustomCommand[]) => list?.find(command => commandKey(command.name) === key)
  return find(scopes.chat) ?? find(scopes.channel) ?? find(scopes.overall) ?? null
}

/**
 * The one resolution used by the composer, Telegram and WhatsApp: a built-in of this surface, then a skill, then a custom
 * command. A built-in name can never be shadowed; a built-in of another surface is `unavailable` here.
 */
export function resolveCommand(text: string, context: { surface: CommandSurface; skills?: readonly SkillEntry[]; custom?: { chat?: CustomCommand[]; channel?: CustomCommand[]; overall?: CustomCommand[] } }): ResolvedCommand | null {
  const parsed = parseCommand(text)
  if (!parsed) return null
  const builtin = BUILTIN_COMMANDS.find(command => command.name === parsed.name || (parsed.name === 'reset' && command.name === 'clear'))
  if (builtin) return (builtin.surfaces as readonly CommandSurface[]).includes(context.surface) ? { kind: 'builtin', command: builtin, arg: parsed.arg } : { kind: 'unavailable', command: builtin, arg: parsed.arg }
  const skill = context.skills?.find(entry => commandKey(entry.name) === parsed.name)
  if (skill) return { kind: 'skill', skill, arg: parsed.arg }
  const custom = context.custom ? resolveCustomCommand(parsed.name, context.custom) : null
  if (custom) return { kind: 'custom', command: custom, arg: parsed.arg }
  return { kind: 'unknown', name: parsed.name, arg: parsed.arg }
}

/** A custom command's prompt: `{args}` (or `$ARGUMENTS`) takes the text after the name; without a placeholder it follows on its own paragraph. */
export function expandCommand(command: Pick<CustomCommand, 'prompt'>, arg: string): string {
  const value = arg.trim()
  if (/\{args\}|\$ARGUMENTS/.test(command.prompt)) return command.prompt.replace(/\{args\}|\$ARGUMENTS/g, value)
  return value ? `${command.prompt}\n\n${value}` : command.prompt
}

// ── The slash menu ───────────────────────────────────────────────────────────

export type MenuGroup = 'commands' | 'skills' | 'custom'
export interface MenuEntry { id: string; group: MenuGroup; name: string; description: string; argument?: string }

export function menuEntries(surface: CommandSurface, skills: readonly SkillEntry[], custom: readonly CustomCommand[], text: Translate): MenuEntry[] {
  const builtins = BUILTIN_COMMANDS.filter(command => (command.surfaces as readonly CommandSurface[]).includes(surface)).map(command => ({ id: `command:${command.name}`, group: 'commands' as const, name: command.name, description: builtinDescription(command.name, text), argument: builtinArgument(command.name, text) }))
  const taken = new Set<string>(BUILTIN_COMMANDS.map(command => command.name))
  const skillEntries = skills.filter(skill => !taken.has(commandKey(skill.name))).map(skill => { taken.add(commandKey(skill.name)); return { id: `skill:${skill.name}`, group: 'skills' as const, name: skill.name, description: skill.description, argument: skill.argument } })
  const customEntries = custom.filter(command => !taken.has(commandKey(command.name))).map(command => ({ id: `custom:${command.name}`, group: 'custom' as const, name: command.name, description: command.description ?? '', argument: command.argument }))
  return [...builtins, ...skillEntries, ...customEntries]
}

/** How well `query` matches `value`: 0 for none; a prefix beats a word start, which beats letters in order. */
function score(value: string, query: string): number {
  const target = value.toLowerCase()
  if (!query) return 1
  // Equal kinds of match keep the registry's order (the caller's tie-break), so the menu never reshuffles by name length.
  if (target.startsWith(query)) return 400
  const word = target.search(new RegExp(`(?:^|[\\s_-])${query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  if (word >= 0) return 300
  if (target.includes(query)) return 200 - target.indexOf(query)
  let at = 0, gaps = 0
  for (const char of query) { const next = target.indexOf(char, at); if (next < 0) return 0; gaps += next - at; at = next + 1 }
  return Math.max(1, 100 - gaps)
}

/** The menu for what was typed after `/`: name matches first (prefix, word, letters in order), then description words; groups keep their order. */
export function filterMenu(entries: readonly MenuEntry[], query: string): MenuEntry[] {
  const needle = commandKey(query)
  const order: MenuGroup[] = ['commands', 'skills', 'custom']
  return entries.map((entry, index) => {
    const name = score(commandKey(entry.name), needle)
    // A description counts from three letters on and only at a word start, so short prefixes stay about names.
    const description = needle.length >= 3 && new RegExp(`(?:^|[^\\p{L}\\p{N}])${needle.replace(/-/g, ' ').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'u').test(entry.description.toLowerCase()) ? 50 : 0
    return { entry, index, value: name ? 1000 + name : description }
  }).filter(item => item.value > 0)
    .sort((a, b) => order.indexOf(a.entry.group) - order.indexOf(b.entry.group) || b.value - a.value || a.index - b.index)
    .map(item => item.entry)
}

/** Whether the entry's own name matches what was typed (not only its description). */
export const nameMatches = (entry: Pick<MenuEntry, 'name'>, query: string): boolean => score(commandKey(entry.name), commandKey(query)) > 0

/** The text a chosen menu entry puts in the composer: the command and, when it takes input, a space for it. */
export const completion = (entry: MenuEntry): string => `/${entry.name}${entry.argument ? ' ' : ''}`

// ── Channels ─────────────────────────────────────────────────────────────────

/** Telegram's native command menu (setMyCommands): every channel command, then skills and custom commands whose names Telegram accepts. */
export function telegramMenu(skills: readonly SkillEntry[], custom: readonly CustomCommand[], text: Translate): Array<{ command: string; description: string }> {
  const seen = new Set<string>(), menu: Array<{ command: string; description: string }> = []
  for (const entry of menuEntries('telegram', skills, custom, text)) {
    const command = telegramName(entry.name)
    if (!command || seen.has(command)) continue
    seen.add(command)
    menu.push({ command, description: ([...(entry.description || entry.name)].slice(0, 256).join('').trim() || entry.name) })
    if (menu.length === 100) break
  }
  return menu
}

/** `/help` in a channel: the commands of that surface, then its skills and custom commands, each with its argument hint. */
export function helpText(surface: CommandSurface, skills: readonly SkillEntry[], custom: readonly CustomCommand[], text: Translate): string {
  const entries = menuEntries(surface, skills, custom, text)
  const line = (entry: MenuEntry) => `/${entry.name}${entry.argument ? ` ${entry.argument}` : ''}${entry.description ? ` — ${entry.description}` : ''}`
  const block = (group: MenuGroup, title: string) => { const list = entries.filter(entry => entry.group === group); return list.length ? [`${title}:`, ...list.map(line)].join('\n') : '' }
  return [block('commands', text('assistant.command.slash.group.commands')), block('skills', text('assistant.command.slash.group.skills')), block('custom', text('assistant.command.slash.group.custom'))].filter(Boolean).join('\n\n')
}

export function skillsText(skills: readonly SkillEntry[], text: Translate): string {
  return skills.length ? [`${text('assistant.command.slash.group.skills')}:`, ...skills.map(skill => `/${skill.name}${skill.argument ? ` ${skill.argument}` : ''} — ${skill.description}`)].join('\n') : text('assistant.command.reply.noSkills')
}

// ── Arguments shared by every surface ───────────────────────────────────────

/** Words that mean "back to Auto" or "back to the provider's default". */
export const DEFAULT_WORDS = /^(auto|default|reset|off|clear|none)$/i

export type EffortChoice = { kind: 'default' } | { kind: 'set'; effort: ReasoningEffort } | { kind: 'unsupported'; levels: ReasoningEffort[] } | { kind: 'missing'; levels: ReasoningEffort[] }
/** `/effort <level>`: only a level the conversation's model supports, or `default`. */
export function effortChoice(arg: string, levels: readonly ReasoningEffort[]): EffortChoice {
  const value = arg.trim().toLowerCase()
  if (!value) return { kind: 'missing', levels: [...levels] }
  if (DEFAULT_WORDS.test(value)) return { kind: 'default' }
  const effort = levels.find(level => level === value)
  return effort ? { kind: 'set', effort } : { kind: 'unsupported', levels: [...levels] }
}

export interface ModelOption { connectionId: string; provider: string; model: string; label: string }
export type ModelChoice = { kind: 'auto' } | { kind: 'set'; option: ModelOption } | { kind: 'ambiguous'; options: ModelOption[] } | { kind: 'unknown'; query: string }
/**
 * `/model <name>` among the usable models (configured connections, discovered models): `connection:model` or an exact id or
 * name first, then the best fuzzy match on the id and the name; several equally good matches are listed, never guessed.
 */
export function matchModel(arg: string, options: readonly ModelOption[]): ModelChoice {
  const query = arg.trim()
  if (DEFAULT_WORDS.test(query)) return { kind: 'auto' }
  const lower = query.toLowerCase(), colon = lower.indexOf(':')
  if (colon > 0) {
    const scope = lower.slice(0, colon), rest = lower.slice(colon + 1)
    const scoped = options.filter(option => option.connectionId.toLowerCase() === scope || option.provider.toLowerCase() === scope)
    if (scoped.length) { const choice = matchModel(rest, scoped); return choice.kind === 'unknown' ? { kind: 'unknown', query } : choice }
  }
  const exact = options.filter(option => option.model.toLowerCase() === lower || option.label.toLowerCase() === lower)
  const pick = (list: readonly ModelOption[]): ModelChoice => list.length === 1 ? { kind: 'set', option: list[0] } : list.length ? { kind: 'ambiguous', options: [...list] } : { kind: 'unknown', query }
  if (exact.length) return pick(exact)
  const scored = options.map(option => ({ option, value: Math.max(score(option.model, lower), score(option.label, lower)) })).filter(item => item.value > 0)
  const best = Math.max(0, ...scored.map(item => item.value))
  return pick(scored.filter(item => item.value === best).map(item => item.option))
}
