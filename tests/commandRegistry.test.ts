import { describe, expect, it } from 'vitest'
import { BUILTIN_COMMANDS, commandKey, completion, effortChoice, expandCommand, filterMenu, helpText, matchModel, menuEntries, parseCommand, resolveCommand, resolveCustomCommand, telegramMenu, telegramName, type SkillEntry } from '../src/commands/registry'
import { APP_COMMANDS } from '../src/composer/appCommands'
import { supportedEfforts } from '../src/models'
import type { CustomCommand } from '../src/types'
import { t } from '../src/backend/runtime'
import en from '../locales/en.json'

const skills: SkillEntry[] = [{ name: 'realm-notes', description: 'Find, create and link notes', argument: '[what]', source: 'bundled' }, { name: 'summarize', description: 'Summarise a note or PDF', source: 'bundled' }]
const custom: CustomCommand[] = [{ name: 'fieldlog', description: 'Log a field observation', argument: '<species>', prompt: 'Log {args}.' }]

describe('the command registry', () => {
  it('holds the set of 20 Nov with its surfaces, and every name and hint has English text', () => {
    expect(BUILTIN_COMMANDS.map(command => command.name)).toEqual(['plan', 'new', 'clear', 'compact', 'model', 'effort', 'rename', 'usage', 'stop', 'copy', 'export', 'skills', 'help', 'start'])
    expect(BUILTIN_COMMANDS.filter(command => !(command.surfaces as readonly string[]).includes('telegram')).map(command => command.name)).toEqual(['new', 'copy', 'export'])
    expect(BUILTIN_COMMANDS.filter(command => !(command.surfaces as readonly string[]).includes('app')).map(command => command.name)).toEqual(['start'])
    for (const command of BUILTIN_COMMANDS) {
      expect(en).toHaveProperty([`assistant.command.slash.${command.name}.description`])
      if (command.argument) expect(en).toHaveProperty([`assistant.command.slash.${command.name}.argument`])
    }
  })

  it('has one composer handler for every command the app offers', () => {
    expect(Object.keys(APP_COMMANDS).sort()).toEqual(BUILTIN_COMMANDS.filter(command => (command.surfaces as readonly string[]).includes('app')).map(command => command.name).sort())
  })

  it('parses /name rest with the name ending at whitespace, so paths stay messages', () => {
    expect(parseCommand('/model claude-opus-4-8')).toEqual({ name: 'model', arg: 'claude-opus-4-8' })
    expect(parseCommand('  /Clear  ')).toEqual({ name: 'clear', arg: '' })
    expect(parseCommand('/rename  Fern survey\nsecond line ')).toEqual({ name: 'rename', arg: 'Fern survey\nsecond line' })
    expect(parseCommand('/realm_notes moss')).toEqual({ name: 'realm-notes', arg: 'moss' })
    for (const text of ['hello there', 'what is /etc/hosts', '/', '/Users/notes.md', '/etc/hosts', '/1abc']) expect(parseCommand(text)).toBeNull()
  })

  it('resolves built-ins first (never shadowed), then skills, then the narrowest custom command', () => {
    const shadow = [{ name: 'clear', prompt: 'not a clear' }, { name: 'summarize', prompt: 'not the skill' }]
    expect(resolveCommand('/clear', { surface: 'app', skills, custom: { overall: shadow } })).toMatchObject({ kind: 'builtin', command: { name: 'clear' } })
    expect(resolveCommand('/reset', { surface: 'telegram' })).toMatchObject({ kind: 'builtin', command: { name: 'clear' } })
    expect(resolveCommand('/summarize the PDF', { surface: 'app', skills, custom: { overall: shadow } })).toMatchObject({ kind: 'skill', skill: { name: 'summarize' }, arg: 'the PDF' })
    expect(resolveCommand('/fieldlog fox', { surface: 'whatsapp', skills, custom: { overall: custom } })).toMatchObject({ kind: 'custom', command: { name: 'fieldlog' }, arg: 'fox' })
    expect(resolveCommand('/start', { surface: 'app' })).toMatchObject({ kind: 'unavailable', command: { name: 'start' } })
    expect(resolveCommand('/export', { surface: 'telegram' })).toMatchObject({ kind: 'unavailable' })
    expect(resolveCommand('/nothing here', { surface: 'app', skills })).toEqual({ kind: 'unknown', name: 'nothing', arg: 'here' })
    expect(resolveCommand('plain text', { surface: 'app' })).toBeNull()
  })

  it('resolves custom commands narrowest scope first, case-insensitively and with _ for -', () => {
    const chat = [{ name: 'field-log', prompt: 'chat' }], channel = [{ name: 'field-log', prompt: 'channel' }], overall = [{ name: 'field-log', prompt: 'overall' }, { name: 'brief', prompt: 'overall brief' }]
    expect(resolveCustomCommand('field-log', { chat, channel, overall })?.prompt).toBe('chat')
    expect(resolveCustomCommand('FIELD_LOG', { channel, overall })?.prompt).toBe('channel')
    expect(resolveCustomCommand('brief', { chat, channel, overall })?.prompt).toBe('overall brief')
    expect(resolveCustomCommand('missing', { chat })).toBeNull()
  })

  it('expands {args} and $ARGUMENTS, else appends the text on its own paragraph', () => {
    expect(expandCommand({ prompt: 'Identify {args}.' }, 'Fern')).toBe('Identify Fern.')
    expect(expandCommand({ prompt: 'Track $ARGUMENTS, then {args}.' }, 'Fox')).toBe('Track Fox, then Fox.')
    expect(expandCommand({ prompt: 'Summarize the survey.' }, 'extra detail')).toBe('Summarize the survey.\n\nextra detail')
    expect(expandCommand({ prompt: 'Summarize the survey.' }, '')).toBe('Summarize the survey.')
  })

  it('builds the menu in groups and filters by prefix, by word, by letters in order and by description', () => {
    const entries = menuEntries('app', skills, [...custom, { name: 'help', prompt: 'shadow' }], t)
    expect(entries.filter(entry => entry.group === 'commands').map(entry => entry.name)).not.toContain('start')
    expect(entries.filter(entry => entry.group === 'custom').map(entry => entry.name)).toEqual(['fieldlog'])
    expect(entries.find(entry => entry.name === 'rename')).toMatchObject({ argument: '<title>', description: 'Rename this chat' })
    expect(filterMenu(entries, '').length).toBe(entries.length)
    expect(filterMenu(entries, 'co').map(entry => entry.name)).toEqual(['compact', 'copy'])
    expect(filterMenu(entries, 'notes').map(entry => entry.name)).toEqual(['realm-notes'])
    expect(filterMenu(entries, 'rnts').map(entry => entry.name)).toContain('realm-notes')
    expect(filterMenu(entries, 'observation').map(entry => entry.name)).toEqual(['fieldlog'])
    expect(filterMenu(entries, 'zzz')).toEqual([])
    expect(completion(entries.find(entry => entry.name === 'model')!)).toBe('/model ')
    expect(completion(entries.find(entry => entry.name === 'stop')!)).toBe('/stop')
  })

  it('gives Telegram a native menu of valid names in the menu order, and channels a help text', () => {
    const menu = telegramMenu(skills, [...custom, { name: 'Bad Name!', prompt: 'x' }, { name: 'a'.repeat(40), prompt: 'x' }], t)
    expect(menu.map(entry => entry.command)).toEqual(['plan', 'clear', 'compact', 'model', 'effort', 'rename', 'usage', 'stop', 'skills', 'help', 'start', 'realm_notes', 'summarize', 'fieldlog'])
    for (const entry of menu) { expect(entry.command).toMatch(/^[a-z0-9_]{1,32}$/); expect(entry.description.length).toBeGreaterThan(0); expect(entry.description.length).toBeLessThanOrEqual(256) }
    expect(telegramName('realm-notes')).toBe('realm_notes')
    expect(commandKey('/Realm_Notes')).toBe('realm-notes')
    const help = helpText('whatsapp', skills, custom, t)
    expect(help).toContain('/fieldlog <species> — Log a field observation')
    expect(help).not.toContain('/copy')
  })

  it('matches models by connection:model, exact id or name, then the best fuzzy match, and never guesses a tie', () => {
    const options = [{ connectionId: 'research', provider: 'openai', model: 'gpt-5.5', label: 'GPT 5.5' }, { connectionId: 'local', provider: 'ollama', model: 'qwen2.5', label: 'Qwen 2.5' }, { connectionId: 'work', provider: 'openai', model: 'gpt-5.5', label: 'GPT 5.5' }]
    expect(matchModel('auto', options)).toEqual({ kind: 'auto' })
    expect(matchModel('research:gpt-5.5', options)).toMatchObject({ kind: 'set', option: { connectionId: 'research' } })
    expect(matchModel('ollama:qwen', options)).toMatchObject({ kind: 'set', option: { model: 'qwen2.5' } })
    expect(matchModel('Qwen 2.5', options)).toMatchObject({ kind: 'set', option: { model: 'qwen2.5' } })
    expect(matchModel('qw', options)).toMatchObject({ kind: 'set', option: { model: 'qwen2.5' } })
    expect(matchModel('gpt', options)).toMatchObject({ kind: 'ambiguous', options: [{ connectionId: 'research' }, { connectionId: 'work' }] })
    expect(matchModel('claude', options)).toEqual({ kind: 'unknown', query: 'claude' })
    expect(matchModel('nowhere:gpt-5.5', options)).toEqual({ kind: 'unknown', query: 'nowhere:gpt-5.5' })
  })

  it('takes only an effort the model supports', () => {
    expect(effortChoice('high', ['low', 'high'])).toEqual({ kind: 'set', effort: 'high' })
    expect(effortChoice('MAX', ['low', 'high'])).toEqual({ kind: 'unsupported', levels: ['low', 'high'] })
    expect(effortChoice('default', [])).toEqual({ kind: 'default' })
    expect(effortChoice('', ['low'])).toEqual({ kind: 'missing', levels: ['low'] })
  })

  it('offers and accepts exactly the levels the selected model declares: DeepSeek V4.1 Flash declares low, high and max (21 Nov live test)', () => {
    const connections = [{ id: 'deepseek', provider: 'deepseek', configured: true, models: [{ id: 'deepseek-flash' }] }] as never
    const levels = supportedEfforts({ provider: 'deepseek', model: 'deepseek-flash', connectionId: 'deepseek' }, connections)
    expect(levels).toEqual(['low', 'high', 'max'])
    expect(effortChoice('max', levels)).toEqual({ kind: 'set', effort: 'max' })
    expect(effortChoice('medium', levels)).toEqual({ kind: 'unsupported', levels })
    expect(supportedEfforts({ provider: 'anthropic', model: 'claude-haiku-4-5', connectionId: 'anthropic' }, [{ id: 'anthropic', provider: 'anthropic', configured: true, models: [{ id: 'claude-haiku-4-5' }] }] as never)).toEqual([])
  })
})
